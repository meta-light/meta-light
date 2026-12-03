// Type-only imports keep this module Worker-safe, so GET /paper reads D1 without waking the container.
import type { Sql } from '../database/sql';

export const PAPER_CAPITAL = 100_000;

export interface PaperStat {
  /** crypto, weather, updown or p0. */
  domain: string;
  strategy: string;
  day: string;
  since: string;
  trades: number;
  nav: number | null;
  /** Return on NAV; ROI on stake for weather and up/down rows from before those books had a NAV. */
  totalReturn: number | null;
  /** P&L over everything staked, fees included; weather and up/down only. */
  roi: number | null;
  holdReturn: number | null;
  /** Share of NAV for crypto and p0, dollars for weather and up/down. */
  maxDrawdown: number | null;
  /** Null until the book has run 30 days. */
  sharpe: number | null;
  updatedAt: number;
}

export interface PaperPosition {
  domain: string;
  strategy: string;
  asset: string;
  weight: number;
  day: string;
}

export interface PaperStrategy {
  domain: string;
  strategy: string;
  enabled: boolean;
  note: string | null;
  params: Record<string, unknown>;
  updatedAt: number;
}

export interface PaperMonitor {
  capital: number;
  latest: PaperStat[];
  history: PaperStat[];
  positions: PaperPosition[];
  /** Empty until the first paper run after the catalog shipped. */
  strategies: PaperStrategy[];
}

export interface PaperTrade {
  t: string;
  /** Crypto: the asset. Weather: `venue:city date bucket`. */
  instrument: string;
  side: string;
  quantity: number;
  price: number;
  fee: number;
  /** Settled P&L; null for crypto fills, which only close through later fills. */
  pnl: number | null;
}

export interface PaperDetail {
  capital: number;
  domain: string;
  strategy: string;
  info: PaperStrategy | null;
  /** The `all` scope, oldest first. */
  history: PaperStat[];
  /** Latest day of every other scope (weather venues and cities). */
  scopes: (PaperStat & { scope: string })[];
  positions: PaperPosition[];
  /** Newest first. */
  trades: PaperTrade[];
}

interface StatRow {
  scope?: string;
  domain: string;
  strategy: string;
  day: string;
  since: string;
  trades: number;
  roi: number | null;
  total_return: number | null;
  hold_return: number | null;
  max_drawdown: number | null;
  sharpe: number | null;
  updated_at: number;
}

const SHARPE_MIN_MS = 30 * 86_400_000;

const toStat = (r: StatRow): PaperStat => ({
  domain: r.domain,
  strategy: r.strategy,
  day: r.day,
  since: r.since,
  trades: r.trades,
  nav: r.total_return == null ? null : PAPER_CAPITAL * (1 + r.total_return),
  totalReturn: r.total_return ?? r.roi,
  roi: r.roi,
  holdReturn: r.hold_return,
  maxDrawdown: r.max_drawdown,
  sharpe: Date.parse(r.day) - Date.parse(r.since) >= SHARPE_MIN_MS ? r.sharpe : null,
  updatedAt: r.updated_at,
});

/** Paper books that are on in the catalog: each strategy's latest stats, the daily history behind them, and the last run's weights. */
export async function paperMonitor(sql: Sql): Promise<PaperMonitor> {
  const strategies = (await sql.all<CatalogRow>(`SELECT ${CATALOG} FROM paper_strategies ORDER BY domain, strategy`)).map(toStrategy);
  const on = new Set(strategies.filter((s) => s.enabled).map((s) => `${s.domain}:${s.strategy}`));
  const shown = (s: { domain: string; strategy: string }) => strategies.length === 0 || on.has(`${s.domain}:${s.strategy}`);
  const rows = (
    await sql.all<StatRow>(
      `SELECT domain, strategy, day, since, trades, roi, total_return, hold_return, max_drawdown, sharpe, updated_at
       FROM paper_stats WHERE scope = 'all' ORDER BY domain, strategy, day`,
    )
  ).filter(shown);
  const latest = new Map<string, PaperStat>();
  for (const s of rows.map(toStat)) latest.set(`${s.domain}:${s.strategy}`, s);
  // Live paper restarts `since`; rows from the replay before it belong to another run.
  const history = rows.map(toStat).filter((s) => s.since === latest.get(`${s.domain}:${s.strategy}`)!.since);
  const positions = (
    await sql.all<PaperPosition>(`SELECT domain, strategy, asset, weight, day FROM paper_positions ORDER BY domain, strategy, asset`)
  ).filter(shown);
  return {
    capital: PAPER_CAPITAL,
    latest: [...latest.values()].sort(
      (a, b) => a.domain.localeCompare(b.domain) || (b.totalReturn ?? -Infinity) - (a.totalReturn ?? -Infinity),
    ),
    history,
    positions,
    strategies,
  };
}

interface CatalogRow {
  domain: string;
  strategy: string;
  enabled: number;
  note: string | null;
  params: string;
  updated_at: number;
}

const CATALOG = 'domain, strategy, enabled, note, params, updated_at';

const toStrategy = (r: CatalogRow): PaperStrategy => ({
  domain: r.domain,
  strategy: r.strategy,
  enabled: r.enabled === 1,
  note: r.note,
  params: JSON.parse(r.params) as Record<string, unknown>,
  updatedAt: r.updated_at,
});

const MAX_TRADES = 500;

/** One strategy's settings, daily history, per-scope breakdown, positions and recent trades. */
export async function paperDetail(sql: Sql, domain: string, strategy: string): Promise<PaperDetail> {
  const key = [domain, strategy];
  const [info] = (await sql.all<CatalogRow>(`SELECT ${CATALOG} FROM paper_strategies WHERE domain = ? AND strategy = ?`, key)).map(toStrategy);
  const rows = await sql.all<StatRow>(
    `SELECT scope, domain, strategy, day, since, trades, roi, total_return, hold_return, max_drawdown, sharpe, updated_at
     FROM paper_stats WHERE domain = ? AND strategy = ? ORDER BY day`,
    key,
  );
  const since = rows.findLast((r) => r.scope === 'all')?.since;
  const last = new Map<string, StatRow>();
  for (const r of rows) if (r.scope !== 'all' && r.since === since) last.set(r.scope!, r);
  const positions = await sql.all<PaperPosition>(
    `SELECT domain, strategy, asset, weight, day FROM paper_positions WHERE domain = ? AND strategy = ? ORDER BY asset`,
    key,
  );
  return {
    capital: PAPER_CAPITAL,
    domain,
    strategy,
    info: info ?? null,
    history: rows.filter((r) => r.scope === 'all' && r.since === since).map(toStat),
    scopes: [...last.values()].map((r) => ({ ...toStat(r), scope: r.scope! })).sort((a, b) => a.scope.localeCompare(b.scope)),
    positions,
    trades: await trades(sql, domain, strategy),
  };
}

async function trades(sql: Sql, domain: string, strategy: string): Promise<PaperTrade[]> {
  if (domain === 'weather' || domain === 'updown') {
    const rows = await sql.all<{ t: number; label: string; side: string; price: number; contracts: number; fee: number; pnl: number | null }>(
      `SELECT t, label, side, price, contracts, fee, pnl FROM paper_orders WHERE domain = ? AND strategy = ? ORDER BY t DESC LIMIT ${MAX_TRADES}`,
      [domain, strategy],
    );
    return rows.map((r) => ({
      t: new Date(r.t).toISOString(),
      instrument: r.label,
      side: r.side,
      quantity: r.contracts,
      price: r.price,
      fee: r.fee,
      pnl: r.pnl,
    }));
  }
  const rows = await sql.all<{ t: string; asset: string; side: string; quantity: number; price: number; commission: number }>(
    `SELECT t, asset, side, quantity, price, commission FROM paper_fills WHERE domain = ? AND strategy = ? ORDER BY t DESC LIMIT ${MAX_TRADES}`,
    [domain, strategy],
  );
  return rows.map((r) => ({ t: r.t, instrument: r.asset, side: r.side, quantity: r.quantity, price: r.price, fee: r.commission, pnl: null }));
}
