import { insertRows, type Sql, upsert } from '../../database/sql';
import { CRYPTO_COSTS, perpFunding, WARMUP_DAYS } from '../toolkit/backtest';
import { createFetchBars } from '../data';
import { intervalMs } from '../data/interval';
import { recordedOpenInterest } from '../data/open-interest';
import { toMs } from './metrics/series';
import { REGISTRY } from './registry';
import { type FetchBars, runStrategy } from './run';
import { finite, isoDay, STAT_COLS, STAT_KEYS } from './live';
import { FILL_COLS, lastWeights, paperPlan, POSITION_COLS } from './paper';

const DAY = 86_400_000;
export const CAPITAL = 100_000;
const CASH = 'USD';
// CRYPTO_COSTS, which the backtest charges on each fill.
const COMMISSION_BPS = 10;
const SLIPPAGE_BPS = 5;
const HOLDING_COLS = ['domain', 'strategy', 'asset', 'quantity', 'updated_at'] as const;

/**
 * Runs hourly. For each strategy with a bar closed since it last traded, runs it over its warm-up up to that bar,
 * takes its weights on the bar and trades the book to them at the bar's close. Strategies on bars shorter than an hour
 * rebalance only on the hourly tick, and funding is not charged.
 */
export async function cryptoTick(sql: Sql, now: number, log: (msg: string) => void = () => {}): Promise<{ traded: string[]; skipped: { strategy: string; reason: string }[] }> {
  const fetchOpenInterest = recordedOpenInterest((q, p) => sql.all(q, p));
  const traded: string[] = [];
  const skipped: { strategy: string; reason: string }[] = [];
  const day = isoDay(now);
  for (const e of REGISTRY.values()) {
    const plan = paperPlan(e);
    if (typeof plan === 'string') {
      skipped.push({ strategy: e.id, reason: plan });
      continue;
    }
    const interval = e.config.granularity ?? '1d';
    const step = intervalMs(interval);
    const barClose = Math.floor(now / step) * step;
    const [last] = await sql.all<{ at: number | null }>("SELECT MAX(updated_at) AS at FROM paper_holdings WHERE domain = 'crypto' AND strategy = ?", [e.id]);
    if (last?.at != null && last.at >= barClose) continue;

    const prices = new Map<string, number>();
    const base = createFetchBars({ source: plan.source });
    const fetchBars: FetchBars = async (req) => {
      // A bar still forming would let the strategy see a close that has not happened yet.
      const bars = (await base(req)).filter((b) => toMs(b.timestamp) + step <= now);
      const lastBar = bars.at(-1);
      if (lastBar) prices.set(req.asset, lastBar.close);
      return bars;
    };
    const warnings: string[] = [];
    try {
      const { result } = await runStrategy({
        strategy: e.id,
        assets: plan.assets,
        start: plan.from ?? isoDay(now - (WARMUP_DAYS[interval] ?? 30) * DAY),
        end: day,
        interval,
        capital: CAPITAL,
        fetchBars,
        costs: CRYPTO_COSTS,
        ...(e.needsFunding && { fetchFunding: perpFunding(warnings) }),
        ...(e.needsOpenInterest && { fetchOpenInterest }),
      });
      await rebalance(sql, e.id, lastWeights(result.weights), prices, barClose, now);
      traded.push(e.id);
      log(`  crypto ${e.id} (${interval}) rebalanced at ${new Date(barClose).toISOString()}`);
    } catch (err) {
      skipped.push({ strategy: e.id, reason: `error: ${(err as Error).message}` });
    }
  }
  return { traded, skipped };
}

async function rebalance(sql: Sql, strategy: string, weights: [string, number][], prices: Map<string, number>, barClose: number, now: number): Promise<void> {
  const rows = await sql.all<{ asset: string; quantity: number }>("SELECT asset, quantity FROM paper_holdings WHERE domain = 'crypto' AND strategy = ?", [strategy]);
  const held = new Map(rows.map((r) => [r.asset, r.quantity]));
  const first = !held.has(CASH);
  if (first) held.set(CASH, CAPITAL);
  let cash = held.get(CASH)!;
  const px = (a: string): number => {
    const p = prices.get(a);
    if (p == null) throw new Error(`no closed bar for ${a}`);
    return p;
  };
  const nav = [...held].reduce((s, [a, q]) => s + (a === CASH ? q : q * px(a)), 0);
  const target = new Map(weights.map(([a, w]) => [a, (w * nav) / px(a)]));
  const t = new Date(barClose).toISOString();
  const fills: unknown[][] = [];
  for (const a of new Set([...held.keys(), ...target.keys()])) {
    if (a === CASH) continue;
    const delta = (target.get(a) ?? 0) - (held.get(a) ?? 0);
    if (Math.abs(delta * px(a)) < 1e-6) continue;
    const side = delta > 0 ? 'buy' : 'sell';
    const price = px(a) * (1 + ((side === 'buy' ? 1 : -1) * SLIPPAGE_BPS) / 10_000);
    const commission = (Math.abs(delta) * price * COMMISSION_BPS) / 10_000;
    cash -= delta * price + commission;
    held.set(a, target.get(a) ?? 0);
    fills.push(['crypto', strategy, t, a, side, Math.abs(delta), price, commission]);
  }
  held.set(CASH, cash);

  await insertRows(
    sql,
    'paper_holdings',
    HOLDING_COLS,
    [...held].filter(([a, q]) => a === CASH || Math.abs(q) > 1e-12).map(([a, q]) => ['crypto', strategy, a, q, barClose]),
    upsert(['domain', 'strategy', 'asset'], HOLDING_COLS),
  );
  await sql.run("DELETE FROM paper_holdings WHERE domain = 'crypto' AND strategy = ? AND updated_at < ?", [strategy, barClose]);
  await insertRows(sql, 'paper_fills', FILL_COLS, fills, upsert(['domain', 'strategy', 't', 'asset', 'side'], FILL_COLS));
  await sql.run("DELETE FROM paper_positions WHERE domain = 'crypto' AND strategy = ?", [strategy]);
  await insertRows(sql, 'paper_positions', POSITION_COLS, weights.map(([a, w]) => ['crypto', strategy, a, isoDay(barClose), w, now]));
  await writeNavStats(sql, strategy, first, [...held].reduce((s, [a, q]) => s + (a === CASH ? q : q * px(a)), 0), now);
}

// `since` starts on the first live rebalance, so the replay rows from before live paper drop out of the monitor's history.
async function writeNavStats(sql: Sql, strategy: string, first: boolean, nav: number, now: number): Promise<void> {
  const day = isoDay(now);
  const [latest] = first
    ? []
    : await sql.all<{ since: string }>("SELECT since FROM paper_stats WHERE domain = 'crypto' AND strategy = ? AND scope = 'all' ORDER BY day DESC LIMIT 1", [strategy]);
  const since = latest?.since ?? day;
  const prior = await sql.all<{ total_return: number | null }>(
    "SELECT total_return FROM paper_stats WHERE domain = 'crypto' AND strategy = ? AND scope = 'all' AND since = ? AND day < ? ORDER BY day",
    [strategy, since, day],
  );
  const navs = [...prior.flatMap((r) => (r.total_return == null ? [] : [CAPITAL * (1 + r.total_return)])), nav];
  let peak = CAPITAL;
  let maxDrawdown = 0;
  for (const n of [CAPITAL, ...navs]) {
    peak = Math.max(peak, n);
    maxDrawdown = Math.min(maxDrawdown, n / peak - 1);
  }
  const rets = [CAPITAL, ...navs].slice(1).map((n, i) => n / [CAPITAL, ...navs][i]! - 1);
  const mean = rets.reduce((s, r) => s + r, 0) / (rets.length || 1);
  const sd = Math.sqrt(rets.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(rets.length - 1, 1));
  const sharpe = rets.length > 1 && sd > 0 ? (mean / sd) * Math.sqrt(365) : null;
  const [{ n } = { n: 0 }] = await sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM paper_fills WHERE domain = 'crypto' AND strategy = ? AND t >= ?", [strategy, since]);
  const totalReturn = nav / CAPITAL - 1;
  await insertRows(
    sql,
    'paper_stats',
    STAT_COLS,
    [['crypto', strategy, 'all', day, since, n, finite(nav - CAPITAL), null, finite(totalReturn), null, null, finite(maxDrawdown), finite(sharpe), now]],
    upsert(STAT_KEYS, STAT_COLS),
  );
}
