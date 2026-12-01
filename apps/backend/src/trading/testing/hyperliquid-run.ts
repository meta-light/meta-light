import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hyperliquidCosts, hyperliquidUniverse } from '../toolkit/backtest';
import { createFetchBars } from '../data';
import { fetchBinancePerp } from '../data/binance-perp';
import { type RangeFetcher, withMonthCache } from '../data/cache';
import { fetchHyperliquid, fetchHyperliquidFunding, hyperliquidPairs, resolvePair } from '../data/hyperliquid';
import { maintenanceRate } from '../engine/risk/liquidation';
import { diskStore, getStore, type KvStore } from '../data/store';
import { type FetchBars, periodsPerYear } from '../engine/run';
import { type Membership, universeAssets } from '../engine/universe';

export const BENCHMARK = 'spot:BTC-USDC';
export const INTERVAL = '1h';
const HOUR = 3_600_000;

export type BarSource = 'hyperliquid' | 'binance';

function runStore(dir: string): KvStore {
  const run = diskStore(dir);
  const shared = getStore();
  return { get: async (k) => (await run.get(k)) ?? shared.get(k), put: (k, v) => run.put(k, v) };
}

type Costs = Awaited<ReturnType<typeof hyperliquidCosts>>['costs'];

export interface HyperliquidRun {
  runDir: string;
  fetchBars: FetchBars;
  fetchFunding: (asset: string, start: number, end: number) => ReturnType<typeof fetchHyperliquidFunding>;
  universe: Membership[];
  costs: Costs;
  costWarnings: string[];
  members: string[];
  ppy: number;
  maintenance: Record<string, number>;
  btcReturns(dates: readonly string[]): number[];
  coverage?: { dropped: string[]; share: number };
}

/** Months with no rows get a placeholder (filtered out on read) so withMonthCache stores them instead of refetching. */
const markEmpty = (f: RangeFetcher): RangeFetcher => async (...a) => {
  const rows = await f(...a);
  return rows.length ? rows : [[-1, 0, 0, 0, 0, 0]];
};

/**
 * Bars, funding, universe and costs for a Hyperliquid top-N run. Keyed by the hour by default, so a rerun
 * soon after reuses the open month instead of waiting out the rate limit again; pass `runDir` to share one.
 *
 * `source: 'binance'` swaps only the bars (and the BTC benchmark) for Binance's, for history past Hyperliquid's
 * 5000-candle window. Universe, funding, fees and maintenance stay Hyperliquid's, so funding starts 2023-05-12.
 */
export async function hyperliquidRun(o: { start: string; end: string; spec: string; runDir?: string; source?: BarSource }): Promise<HyperliquidRun> {
  const source = o.source ?? 'hyperliquid';
  const tag = source === 'hyperliquid' ? 'survey' : `survey-${source}`;
  const runDir = o.runDir ?? join(tmpdir(), `${tag}-${o.start}-${o.end}-${o.spec.replace(/:/g, '_')}-${new Date().toISOString().slice(0, 13)}`);
  const store = runStore(runDir);
  // Infinity marks every month closed, so the open month lands in the run layer and never in the shared cache.
  // Months before a perp's history (Hyperliquid's 5000-candle window, a Binance listing) come back empty, so
  // markEmpty keeps every process from pulling them again.
  const fetchRange = source === 'hyperliquid'
    ? withMonthCache('hyperliquid', markEmpty(fetchHyperliquid), store, () => Infinity)
    // The inner cache keeps closed Binance months in the shared store across runs; the outer one pins the open month.
    : withMonthCache('binance-perp', withMonthCache('binance-perp', markEmpty(fetchBinancePerp), getStore()), store, () => Infinity);
  const fetchBars = createFetchBars({ source, fetchRange });
  const benchmark = source === 'hyperliquid' ? { asset: BENCHMARK, fetch: fetchBars } : { asset: 'BTC-USD', fetch: createFetchBars({ source: 'binance' }) };
  const fetchFunding = (asset: string, s: number, e: number) => fetchHyperliquidFunding(asset, s, e, Infinity, store);

  type Context = { universe: Membership[]; costs: Costs; costWarnings: string[]; maintenance?: Record<string, number> };
  const saved = await store.get('context');
  let ctx: Context;
  if (saved) ctx = JSON.parse(saved) as Context;
  else {
    const universe = await hyperliquidUniverse(o.spec, o.start, o.end);
    const { costs, warnings } = await hyperliquidCosts(universeAssets(universe), 100_000);
    ctx = { universe, costs, costWarnings: warnings };
    await store.put('context', JSON.stringify(ctx));
  }
  let universe = ctx.universe;
  let coverage: HyperliquidRun['coverage'];
  if (source !== 'hyperliquid') {
    const s0 = Date.parse(o.start);
    const s1 = Date.parse(o.end);
    const hours = new Map<string, Set<number>>();
    for (const asset of universeAssets(ctx.universe)) {
      const bars = await fetchBars({ asset, start: o.start, end: o.end, interval: INTERVAL });
      hours.set(asset, new Set(bars.map((b) => Date.parse(b.timestamp))));
    }
    let want = 0;
    let have = 0;
    ctx.universe.forEach((m, i) => {
      const from = Math.max(s0, Date.parse(m.from));
      const to = Math.min(s1, i + 1 < ctx.universe.length ? Date.parse(ctx.universe[i + 1]!.from) : s1);
      for (const a of m.members)
        for (let t = from; t < to; t += HOUR) {
          want++;
          if (hours.get(a)!.has(t)) have++;
        }
    });
    const dropped = [...hours].filter(([, h]) => !h.size).map(([a]) => a);
    universe = ctx.universe.map((m) => ({ ...m, members: m.members.filter((a) => !dropped.includes(a)) }));
    coverage = { dropped, share: want ? have / want : 1 };
  }
  const members = universeAssets(universe);
  if (!ctx.maintenance) {
    const pairs = await hyperliquidPairs('perp');
    ctx.maintenance = Object.fromEntries(universeAssets(ctx.universe).map((a) => [a, maintenanceRate(resolvePair(a, pairs, { delisted: true }).leverage, 100_000)]));
    await store.put('context', JSON.stringify(ctx));
  }

  const btcBars = await benchmark.fetch({ asset: benchmark.asset, start: o.start, end: o.end, interval: INTERVAL });
  const btcClose = new Map(btcBars.map((b) => [b.timestamp, b.close]));
  const btcReturns = (dates: readonly string[]) =>
    dates.map((t, j) => (j && btcClose.has(t) && btcClose.has(dates[j - 1]!) ? btcClose.get(t)! / btcClose.get(dates[j - 1]!)! - 1 : 0));

  return { runDir, fetchBars, fetchFunding, ...ctx, universe, maintenance: ctx.maintenance, members, ppy: periodsPerYear(INTERVAL, members), btcReturns, ...(coverage && { coverage }) };
}
