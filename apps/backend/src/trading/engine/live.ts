import { insertRows, type Sql, upsert } from '../../database/sql';
import { PAPER_CAPITAL } from '../../paper/monitor';
import { fee, fill, type FillParams, type MarketEvent, type Order, quoteAt, stats, type Trade } from './events';

export const STAT_COLS = [
  'domain',
  'strategy',
  'scope',
  'day',
  'since',
  'trades',
  'pnl',
  'roi',
  'total_return',
  'hold_return',
  'win_rate',
  'max_drawdown',
  'sharpe',
  'updated_at',
] as const;
export const STAT_KEYS = ['domain', 'strategy', 'scope', 'day'];

export const finite = (x: number | null | undefined): number | null => (x != null && Number.isFinite(x) ? x : null);

export const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const ORDER_COLS = ['domain', 'strategy', 'market', 'outcome', 'label', 'side', 't', 'close_ms', 'price', 'contracts', 'fee', 'edge'] as const;

/** `kelly` is full Kelly on the order's edge; a number is a flat share of NAV. */
export type Sizing = 'kelly' | number;

/** A book's NAV and free cash, with open orders held at cost. */
async function orderBook(sql: Sql, domain: string, strategy: string): Promise<{ nav: number; cash: number }> {
  const [r] = await sql.all<{ pnl: number; open: number }>(
    `SELECT COALESCE(SUM(pnl), 0) AS pnl, COALESCE(SUM(CASE WHEN result IS NULL THEN contracts * price + fee END), 0) AS open
     FROM paper_orders WHERE domain = ? AND strategy = ?`,
    [domain, strategy],
  );
  const nav = PAPER_CAPITAL + r!.pnl;
  return { nav, cash: nav - r!.open };
}

function sized(t: Trade, o: Order, ev: MarketEvent, p: FillParams, sizing: Sizing, book: { nav: number; cash: number }): Trade | null {
  const q = quoteAt(o.outcome.quotes, o.t, p.maxStaleMs);
  const available = (o.side === 'yes' ? q?.askSize : q?.bidSize) ?? 0;
  const cost = t.price + t.fee / t.contracts;
  const fraction = sizing === 'kelly' ? (o.edge ?? 0) / (1 - cost) : sizing;
  const stake = Math.min(Math.max(fraction, 0) * book.nav, book.cash);
  const contracts = Math.floor(Math.min(stake / cost, available) * 100) / 100;
  return contracts > 0 ? { ...t, contracts, fee: Math.round(fee(ev.fee, contracts, t.price) * 10000) / 10000 } : null;
}

/**
 * Prices each order at the quote the strategy saw and records it. With `sizing`, the book's NAV sets the stake, capped by
 * its free cash and the size resting at the quote. The key is one order per strategy, event and outcome,
 * so an order a later check repeats is dropped, as the backtest only fills a strategy's first qualifying check.
 */
export async function recordOrders(
  sql: Sql,
  domain: string,
  strategy: string,
  ev: MarketEvent,
  marketId: string,
  orders: readonly Order[],
  fills: FillParams,
  sizing?: Sizing,
): Promise<number> {
  if (!orders.length) return 0;
  const book = sizing == null ? null : await orderBook(sql, domain, strategy);
  const seen = new Set(
    (await sql.all<{ outcome: string }>('SELECT outcome FROM paper_orders WHERE domain = ? AND strategy = ? AND market = ?', [domain, strategy, marketId])).map((r) => r.outcome),
  );
  const rows = orders.flatMap((o) => {
    if (seen.has(o.outcome.id)) return [];
    // fill() also settles; the outcome's result is a placeholder until the event resolves, so only its pricing is kept.
    const priced = fill(strategy, ev, o, fills);
    const t = priced && book ? sized(priced, o, ev, fills, sizing!, book) : priced;
    if (!t) return [];
    seen.add(o.outcome.id);
    if (book) book.cash -= t.contracts * t.price + t.fee;
    return [[domain, strategy, marketId, o.outcome.id, `${ev.market} ${ev.date} ${o.outcome.label}`, o.side, o.t, ev.closeMs, t.price, t.contracts, t.fee, t.edge ?? null]];
  });
  return insertRows(sql, 'paper_orders', ORDER_COLS, rows, 'ON CONFLICT (domain, strategy, market, outcome) DO NOTHING');
}

interface OpenOrder {
  strategy: string;
  market: string;
  outcome: string;
  side: string;
  price: number;
  contracts: number;
  fee: number;
}

/** Settles the domain's closed orders whose market `resolve` can answer; a market it returns null for stays open. */
export async function settleOrders(
  sql: Sql,
  domain: string,
  now: number,
  resolve: (market: string) => Promise<Record<string, 0 | 1> | null>,
): Promise<number> {
  const open = await sql.all<OpenOrder>(
    'SELECT strategy, market, outcome, side, price, contracts, fee FROM paper_orders WHERE domain = ? AND result IS NULL AND close_ms <= ?',
    [domain, now],
  );
  const results = new Map<string, Record<string, 0 | 1> | null>();
  let settled = 0;
  for (const o of open) {
    if (!results.has(o.market)) results.set(o.market, await resolve(o.market).catch(() => null));
    const result = results.get(o.market)?.[o.outcome];
    if (result == null) continue;
    const won = (o.side === 'yes') === (result === 1);
    const pnl = Math.round(((won ? o.contracts : 0) - o.contracts * o.price - o.fee) * 10000) / 10000;
    await sql.run(
      'UPDATE paper_orders SET result = ?, pnl = ?, settled_at = ? WHERE domain = ? AND strategy = ? AND market = ? AND outcome = ?',
      [result, pnl, now, domain, o.strategy, o.market, o.outcome],
    );
    settled++;
  }
  return settled;
}

interface SettledOrder {
  strategy: string;
  market: string;
  label: string;
  side: 'yes' | 'no';
  t: number;
  close_ms: number;
  price: number;
  contracts: number;
  fee: number;
  result: 0 | 1;
  pnl: number;
}

/** Today's `paper_stats` row per strategy from its settled orders, with open orders at cost; `since` is the day of its first order. */
export async function writeOrderStats(sql: Sql, domain: string, now: number): Promise<number> {
  const rows = await sql.all<SettledOrder>(
    'SELECT strategy, market, label, side, t, close_ms, price, contracts, fee, result, pnl FROM paper_orders WHERE domain = ? AND result IS NOT NULL',
    [domain],
  );
  const firsts = await sql.all<{ strategy: string; first: number }>('SELECT strategy, MIN(t) AS first FROM paper_orders WHERE domain = ? GROUP BY strategy', [domain]);
  const byStrategy = new Map<string, Trade[]>(firsts.map((f) => [f.strategy, []]));
  for (const r of rows) {
    byStrategy.get(r.strategy)?.push({
      strategy: r.strategy,
      venue: 'polymarket',
      market: r.market,
      date: isoDay(r.close_ms),
      outcome: r.label,
      side: r.side,
      t: r.t,
      price: r.price,
      contracts: r.contracts,
      fee: r.fee,
      pnl: r.pnl,
      won: (r.side === 'yes') === (r.result === 1),
    });
  }
  const day = isoDay(now);
  const stat = firsts.map((f) => {
    const trades = byStrategy.get(f.strategy)!;
    const s = stats(trades);
    // `s.pnl` is rounded to cents, which puts a total loss on a small stake past -100%.
    const pnl = trades.reduce((sum, t) => sum + t.pnl, 0);
    const staked = trades.reduce((sum, t) => sum + t.contracts * t.price + t.fee, 0);
    return [domain, f.strategy, 'all', day, isoDay(f.first), s.trades, finite(s.pnl), finite(pnl / staked), finite(pnl / PAPER_CAPITAL), null, finite(s.winRate), finite(s.maxDrawdown), finite(s.sharpe), now];
  });
  return insertRows(sql, 'paper_stats', STAT_COLS, stat, upsert(STAT_KEYS, STAT_COLS));
}

/** Settles closed weather orders from the recorder's settled results, which `weather:settle` fills in hourly. */
export const settleWeather = (sql: Sql, now: number): Promise<number> =>
  settleOrders(sql, 'weather', now, async (eventId) => {
    const [row] = await sql.all<{ results: string | null }>("SELECT results FROM weather_events WHERE venue = 'polymarket' AND event_id = ?", [eventId]);
    return row?.results ? (JSON.parse(row.results) as Record<string, 0 | 1>) : null;
  });

// `since` starts on the first live rebalance, so the replay rows from before live paper drop out of the monitor's history.
export async function writeNavStats(
  sql: Sql,
  domain: string,
  strategy: string,
  first: boolean,
  nav: number,
  now: number,
  holdSince: (since: string) => Promise<number | null> = async () => null,
): Promise<void> {
  const day = isoDay(now);
  const [latest] = first
    ? []
    : await sql.all<{ since: string }>("SELECT since FROM paper_stats WHERE domain = ? AND strategy = ? AND scope = 'all' ORDER BY day DESC LIMIT 1", [domain, strategy]);
  const since = latest?.since ?? day;
  const prior = await sql.all<{ total_return: number | null }>(
    "SELECT total_return FROM paper_stats WHERE domain = ? AND strategy = ? AND scope = 'all' AND since = ? AND day < ? ORDER BY day",
    [domain, strategy, since, day],
  );
  const navs = [...prior.flatMap((r) => (r.total_return == null ? [] : [PAPER_CAPITAL * (1 + r.total_return)])), nav];
  let peak = PAPER_CAPITAL;
  let maxDrawdown = 0;
  for (const n of [PAPER_CAPITAL, ...navs]) {
    peak = Math.max(peak, n);
    maxDrawdown = Math.min(maxDrawdown, n / peak - 1);
  }
  const rets = [PAPER_CAPITAL, ...navs].slice(1).map((n, i) => n / [PAPER_CAPITAL, ...navs][i]! - 1);
  const mean = rets.reduce((s, r) => s + r, 0) / (rets.length || 1);
  const sd = Math.sqrt(rets.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(rets.length - 1, 1));
  const sharpe = rets.length > 1 && sd > 0 ? (mean / sd) * Math.sqrt(365) : null;
  const [{ n } = { n: 0 }] = await sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM paper_fills WHERE domain = ? AND strategy = ? AND t >= ?", [domain, strategy, since]);
  const totalReturn = nav / PAPER_CAPITAL - 1;
  await insertRows(
    sql,
    'paper_stats',
    STAT_COLS,
    [[domain, strategy, 'all', day, since, n, finite(nav - PAPER_CAPITAL), null, finite(totalReturn), finite(await holdSince(since)), null, finite(maxDrawdown), finite(sharpe), now]],
    upsert(STAT_KEYS, STAT_COLS),
  );
}
