import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createFetchBars, type FetchNote, type Source, SOURCES } from '../data';
import { fetchHyperliquidFunding, hyperliquidDailyBars, hyperliquidPairs, hyperliquidSlippageBps, resolvePair } from '../data/hyperliquid';
import { type DailyBar, DEFAULT_UNIVERSE, type Membership, rankUniverse, type UniverseRule, universeAssets } from '../engine/universe';
import { blockworksMarketCaps } from '../data/blockworks';
import { DEFAULT_CACHE_DIR } from '../data/cache';
import {
  blendNav,
  type ComboScore,
  combinations,
  monthStarts,
  type Objective,
  paretoFrontier,
  scoreCombo,
  yearsBetween,
} from './combine';
import { REGISTRY, type StrategyEntry } from '../engine/registry';
import { type FetchBars, periodsPerYear, type RunOptions, runStrategy } from '../engine/run';
import type { BacktestResult } from '../engine/backtester';
import type { DataBar } from '../engine/data';
import { defaultRiskModel } from '../engine/risk/factory';
import { MaRegimeGate } from '../engine/risk/ma-regime';
import { RiskModelChain } from '../engine/risk/base';
import { toMs } from '../engine/metrics/series';

export const UNIVERSE = ['BTC-USD', 'ETH-USD', 'SOL-USD'];

export const CRYPTO_COSTS: NonNullable<RunOptions['costs']> = {
  commission: { type: 'fixed_bps', bps: 10 },
  slippage: { type: 'fixed_bps', bps: 5 },
};

/** Hyperliquid perps, tier 0 (under $5M of 14-day volume): taker 4.5 bps, maker 1.5 bps. Fills here are market orders. */
export const HYPERLIQUID_TAKER_BPS = 4.5;
export const HYPERLIQUID_MAKER_BPS = 1.5;

const slippageMemo = new Map<string, Promise<number | null>>();

export async function hyperliquidCosts(assets: string[], notional: number): Promise<{ costs: NonNullable<RunOptions['costs']>; warnings: string[] }> {
  const perAsset: Record<string, number> = {};
  const warnings: string[] = [];
  for (const a of assets) {
    const key = `${a}|${notional}`;
    if (!slippageMemo.has(key)) slippageMemo.set(key, hyperliquidSlippageBps(a, notional).catch(() => null));
    const bps = await slippageMemo.get(key)!;
    if (bps === null) warnings.push(`No usable Hyperliquid book for ${a} at $${notional}; slippage falls back to ${CRYPTO_COSTS.slippage!.bps} bps`);
    else perAsset[a] = bps;
  }
  return {
    costs: {
      commission: { type: 'fixed_bps', bps: HYPERLIQUID_TAKER_BPS },
      slippage: { type: 'fixed_bps', bps: CRYPTO_COSTS.slippage!.bps, perAsset },
    },
    warnings,
  };
}

/**
 * Hyperliquid funding for bars from any source. An asset with no Hyperliquid perp pays none and gets a warning
 * instead of failing the run; fetch errors still throw.
 */
export function perpFunding(
  warnings: string[],
  fetch: NonNullable<RunOptions['fetchFunding']> = fetchHyperliquidFunding,
  pairs = hyperliquidPairs,
): NonNullable<RunOptions['fetchFunding']> {
  return async (asset, startMs, endMs) => {
    try {
      resolvePair(asset, await pairs(), { delisted: true });
    } catch (err) {
      warnings.push(`${asset} pays no funding: ${(err as Error).message}`);
      return [];
    }
    return fetch(asset, startMs, endMs);
  };
}

function costLabel(flags: Flags): string {
  if (flags['template-costs']) return 'template';
  return source(flags) === 'hyperliquid'
    ? `${HYPERLIQUID_TAKER_BPS}bps taker + book slippage + funding`
    : '10bps commission + 5bps slippage + Hyperliquid funding';
}

const WINDOW_DAYS: Record<string, number> = { '1m': 30, '5m': 180, '15m': 180, '30m': 180, '1h': 365 };
const DAILY_START = '2020-09-01';
const DAY = 86_400_000;
export const WARMUP_DAYS: Record<string, number> = { '1d': 400, '1h': 60, '30m': 30, '15m': 30, '5m': 30, '1m': 7 };

type Flags = Record<string, string | true>;

function parseArgs(argv: string[]): { cmd: string; pos: string[]; flags: Flags } {
  const pos: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[a.slice(2)] = next;
        i++;
      } else flags[a.slice(2)] = true;
    } else pos.push(a);
  }
  return { cmd: pos.shift() ?? 'help', pos, flags };
}

const str = (f: Flags, k: string): string | undefined => (typeof f[k] === 'string' ? (f[k] as string) : undefined);
const list = (f: Flags, k: string): string[] | undefined => str(f, k)?.split(',').map((s) => s.trim().toUpperCase());
const today = (): string => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number): string => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);

function source(f: Flags): Source {
  const s = (str(f, 'source') ?? 'binance') as Source;
  if (!SOURCES.includes(s)) throw new Error(`--source must be one of ${SOURCES.join(', ')}`);
  return s;
}

export function skipReason(e: StrategyEntry, assets: string[]): string | null {
  if (e.assetClass) return `built for ${e.assetClass}`;
  if (e.fixedUniverse) return `fixed universe (${e.config.instruments.join(', ')})`;
  if (assets.length < e.minAssets) return `needs ${e.minAssets}+ assets`;
  if (e.needsOpenInterest) return 'needs recorded open interest; run it alone';
  return null;
}

export const assetsFor = (e: StrategyEntry, assets: string[]): string[] =>
  e.maxAssets !== undefined ? assets.slice(0, e.maxAssets) : assets;

function defaultWindow(interval: string, flags: Flags, src: Source): { start: string; end: string } {
  const end = str(flags, 'end') ?? today();
  const fallback =
    src === 'coingecko' ? daysAgo(364) : interval === '1d' ? DAILY_START : daysAgo(WINDOW_DAYS[interval] ?? 180);
  return { start: str(flags, 'start') ?? fallback, end };
}

export interface Summary {
  strategy: string;
  assets: string[];
  interval: string;
  start: string;
  end: string;
  bars: number;
  totalReturn: number;
  cagr: number;
  sharpe: number;
  maxDrawdown: number;
  trades: number;
  costs: number;
  /** Funding P&L over the run as a fraction of starting NAV (negative: paid). Not part of `costs`. */
  funding: number;
  holdReturn: number;
  btcHoldReturn: number | null;
  benchmark: string | null;
  benchReturn: number | null;
  warnings: string[];
}

export type RunSlice = Pick<BacktestResult, 'mode' | 'dates' | 'nav' | 'fills' | 'transactionCosts' | 'funding' | 'warnings'> & {
  weights: { values: readonly (readonly number[])[] };
};

export function sliceFrom(result: RunSlice, start: string): RunSlice | null {
  const i = result.dates.findIndex((d) => d >= start);
  if (i < 0 || result.dates.length - i < 2) return null;
  const from = result.dates[i]!;
  return {
    mode: result.mode,
    dates: result.dates.slice(i),
    nav: result.nav.slice(i),
    fills: result.fills.filter((f) => f.timestamp >= from),
    weights: { values: result.weights.values.slice(i) },
    transactionCosts: result.transactionCosts.slice(i),
    funding: result.funding.slice(i),
    warnings: result.warnings,
  };
}

function recordingFetch(fetchBars: FetchBars, seen: Map<string, Map<string, number>>): FetchBars {
  return async (req) => {
    const bars: DataBar[] = await fetchBars(req);
    const closes = new Map(bars.map((b) => [b.timestamp, b.close]));
    seen.set(`${req.asset}|${req.interval}`, closes);
    return bars;
  };
}

export function summarize(
  strategy: string,
  assets: string[],
  interval: string,
  result: Pick<BacktestResult, 'dates' | 'nav' | 'fills' | 'transactionCosts' | 'funding' | 'mode'> & {
    weights: { values: readonly (readonly number[])[] };
  },
  closes: (asset: string) => Map<string, number> | undefined,
  warnings: string[],
  benchmark: string | null = null,
): Summary {
  const { dates, nav } = result;
  const first = dates[0]!;
  const last = dates[dates.length - 1]!;
  const total = nav[nav.length - 1]! / nav[0]! - 1;
  const years = (toMs(last) - toMs(first)) / (365.25 * DAY);
  const rets: number[] = [];
  let peak = nav[0]!;
  let maxDd = 0;
  for (let i = 1; i < nav.length; i++) {
    rets.push(nav[i]! / nav[i - 1]! - 1);
    peak = Math.max(peak, nav[i]!);
    maxDd = Math.min(maxDd, nav[i]! / peak - 1);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / (rets.length || 1);
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1));
  const hold = (a: string): number => {
    const c = closes(a);
    const p0 = c?.get(first);
    const p1 = c?.get(last);
    return p0 && p1 ? p1 / p0 - 1 : NaN;
  };
  const holds = assets.map(hold);
  return {
    strategy,
    assets,
    interval,
    start: first,
    end: last,
    bars: dates.length,
    totalReturn: total,
    cagr: years > 0 ? (1 + total) ** (1 / years) - 1 : NaN,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(periodsPerYear(interval, assets)) : NaN,
    maxDrawdown: maxDd,
    trades: result.mode === 'orders' ? result.fills.length : entriesAndExits(result.weights.values),
    costs: result.transactionCosts.reduce((a, b) => a + b, 0) / nav[0]!,
    funding: -result.funding.reduce((a, b) => a + b, 0) / nav[0]!,
    holdReturn: holds.reduce((a, b) => a + b, 0) / holds.length,
    btcHoldReturn: assets.includes('BTC-USD') ? hold('BTC-USD') : null,
    benchmark,
    benchReturn: benchmark ? hold(benchmark) : null,
    warnings: openAtStart(result) ? [...warnings, 'position open at the first bar; trades counts only changes after it'] : warnings,
  };
}

const side = (w: number) => (w > 1e-9 ? 1 : w < -1e-9 ? -1 : 0);

const openAtStart = (result: { mode: string; weights: { values: readonly (readonly number[])[] } }): boolean =>
  result.mode !== 'orders' && (result.weights.values[0]?.some((w) => side(w || 0) !== 0) ?? false);

/** A long-to-short flip counts twice: an exit and an entry. */
function entriesAndExits(weights: readonly (readonly number[])[]): number {
  let n = 0;
  for (let i = 1; i < weights.length; i++)
    weights[i]!.forEach((w, c) => {
      n += Math.abs(side(w || 0) - side(weights[i - 1]![c]! || 0));
    });
  return n;
}

export interface WindowStats {
  horizonDays: number;
  windows: number;
  median: number;
  mean: number;
  up: number;
  beatHold: number;
  medianExcess: number;
  worst: number;
  best: number;
  last: number;
  lastHold: number;
  hold: { median: number; up: number; worst: number };
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function windowStats(
  dates: readonly string[],
  nav: readonly number[],
  hold: (from: string, to: string) => number,
  horizonDays: number,
  stepDays = 7,
): WindowStats | null {
  const ms = dates.map(toMs);
  const horizon = horizonDays * DAY;
  const rets: number[] = [];
  const excess: number[] = [];
  const holds: number[] = [];
  let lastHold = NaN;
  let start = dates.length - 1;
  let nextEnd = ms[ms.length - 1]!;
  for (let j = dates.length - 1; j >= 0 && ms[j]! - horizon >= ms[0]!; j--) {
    if (ms[j]! > nextEnd) continue;
    nextEnd = ms[j]! - stepDays * DAY;
    start = Math.min(start, j);
    while (start > 0 && ms[start - 1]! >= ms[j]! - horizon) start--;
    while (ms[start]! < ms[j]! - horizon) start++;
    const r = nav[j]! / nav[start]! - 1;
    const h = hold(dates[start]!, dates[j]!);
    if (!rets.length) lastHold = h;
    rets.push(r);
    holds.push(h);
    excess.push(r - h);
  }
  if (!rets.length) return null;
  return {
    horizonDays,
    windows: rets.length,
    median: median(rets),
    mean: rets.reduce((a, b) => a + b, 0) / rets.length,
    up: rets.filter((r) => r > 0).length / rets.length,
    beatHold: excess.filter((x) => x > 0).length / excess.length,
    medianExcess: median(excess),
    worst: Math.min(...rets),
    best: Math.max(...rets),
    last: rets[0]!,
    lastHold,
    hold: { median: median(holds), up: holds.filter((h) => h > 0).length / holds.length, worst: Math.min(...holds) },
  };
}

export function holdFn(assets: string[], closes: (asset: string) => Map<string, number> | undefined) {
  return (from: string, to: string): number => {
    const rs = assets.map((a) => {
      const c = closes(a);
      const p0 = c?.get(from);
      const p1 = c?.get(to);
      return p0 && p1 ? p1 / p0 - 1 : NaN;
    }).filter(Number.isFinite);
    return rs.length ? rs.reduce((x, y) => x + y, 0) / rs.length : NaN;
  };
}

async function runOne(
  e: StrategyEntry,
  assets: string[],
  flags: Flags,
  notes: FetchNote[],
): Promise<Summary> {
  return (await runFull(e, assets, flags, notes)).summary;
}

async function openInterestSource(flag = '0xarchive') {
  const m = await import('../data/open-interest');
  if (flag === 'recorded') return m.fetchRecordedOpenInterest;
  if (flag === '0xarchive')
    return m.withFallback(m.fetchArchivedOpenInterest(), m.fetchCoinalyzeOpenInterest({ cacheOnly: true }));
  throw new Error(`--oi must be 0xarchive or recorded, got ${flag}`);
}

async function runFull(
  e: StrategyEntry,
  assets: string[],
  flags: Flags,
  notes: FetchNote[],
): Promise<{ summary: Summary; result: RunSlice; closes: (a: string) => Map<string, number> | undefined }> {
  // Strategies pinned to a bar source (the long-history coinmetrics ones) default to it and to their own start.
  const own = str(flags, 'source') === undefined && SOURCES.includes(e.config.source as Source);
  const src = own ? (e.config.source as Source) : source(flags);
  const interval = str(flags, 'interval') ?? e.config.granularity ?? '1d';
  const window = defaultWindow(interval, flags, src);
  const start = own && str(flags, 'start') === undefined ? e.config.backtestPeriod.start : window.start;
  const end = window.end;
  const warmup = warmupDays(flags, src, interval);
  const loadFrom = warmup ? isoDay(Date.parse(start) - warmup * DAY) : start;
  const universe = e.maxAssets === undefined ? await universeSchedule(flags, src, loadFrom, end) : null;
  if (universe) assets = universeAssets(universe);
  const seen = new Map<string, Map<string, number>>();
  const fetchBars = recordingFetch(
    createFetchBars({ source: src, onFetch: (n) => notes.push(n) }),
    seen,
  );
  const capital = Number(str(flags, 'capital') ?? 100_000);
  const priced = flags['template-costs']
    ? null
    : src === 'hyperliquid'
      ? await hyperliquidCosts(assets, capital)
      : { costs: CRYPTO_COSTS, warnings: [] as string[] };
  const { result: full } = await runStrategy({
    strategy: e.id,
    assets,
    start: loadFrom,
    end,
    interval,
    capital,
    fetchBars,
    ...(priced && { costs: priced.costs }),
    ...(priced && { fetchFunding: perpFunding(priced.warnings) }),
    ...regimeGate(e, flags),
    ...(universe && { universe }),
    ...(str(flags, 'params') && { params: JSON.parse(str(flags, 'params')!) as object }),
    ...(e.needsOpenInterest && {
      fetchOpenInterest: await openInterestSource(str(flags, 'oi')),
    }),
  });
  full.warnings.push(...(priced?.warnings ?? []));
  const result = warmup ? sliceFrom(full, start) : full;
  if (!result) throw new Error(`fewer than 2 bars from ${start} to ${end}`);
  if (warmup && full.dates[0]! > isoDay(Date.parse(loadFrom) + DAY))
    result.warnings.push(`Warmup asked for ${warmup} days before ${start} but bars start ${full.dates[0]}`);
  const benchmark = str(flags, 'benchmark')?.trim() ?? null;
  if (benchmark) await fetchBars({ asset: benchmark, start, end, interval });
  const closes = (a: string) => seen.get(`${a}|${interval}`);
  return { summary: summarize(e.id, assets, interval, result, closes, result.warnings, benchmark), result, closes };
}

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const UNIVERSE_EXCLUDE = ['PAXG-USD', 'USTC-USD'];
let dailyBars: ReturnType<typeof hyperliquidDailyBars> | null = null;

/**
 * `--universe top:20[:month|week|day]` trades the top perps by 30-day notional volume (`mcap:20` by market cap),
 * re-ranked on that schedule, in place of `--assets`. Strategies capped by maxAssets keep their fixed assets. The
 * pool is always Hyperliquid's perps; with `--source binance` only the bars change, for history before Hyperliquid's.
 */
async function universeSchedule(flags: Flags, src: Source, start: string, end: string): Promise<Membership[] | null> {
  const spec = str(flags, 'universe');
  if (spec === undefined) return null;
  if (src !== 'hyperliquid' && src !== 'binance') throw new Error('--universe needs --source hyperliquid or binance');
  const universe = await hyperliquidUniverse(spec, start, end);
  if (src === 'hyperliquid') return universe;
  const fetchBars = createFetchBars({ source: src });
  const dropped: string[] = [];
  for (const asset of universeAssets(universe)) {
    const bars = await fetchBars({ asset, start, end, interval: '1d' }).catch((err: Error) => {
      if (/Invalid symbol/.test(err.message)) return [];
      throw err;
    });
    if (!bars.length) dropped.push(asset);
  }
  if (dropped.length) console.log(`not on ${src}, dropped from the universe: ${dropped.join(' ')}`);
  return universe.map((m) => ({ ...m, members: m.members.filter((a) => !dropped.includes(a)) }));
}

/**
 * `top:<n>` ranks Hyperliquid perps on their own notional volume. `mcap:<n>` ranks the same perps, delisted ones
 * included, on Blockworks circulating market cap as of the day before each rebalance, so it can reach back before
 * a coin listed on Hyperliquid.
 */
export async function hyperliquidUniverse(spec: string, start: string, end: string): Promise<Membership[]> {
  const [kind, n, every = DEFAULT_UNIVERSE.every] = spec.split(':');
  if ((kind !== 'top' && kind !== 'mcap') || !Number.isInteger(Number(n)) || Number(n) < 1 || !['month', 'week', 'day'].includes(every))
    throw new Error('--universe takes top:<n> or mcap:<n>, then optionally :month|week|day, e.g. top:20');
  const rule: UniverseRule = { ...DEFAULT_UNIVERSE, top: Number(n), every: every as UniverseRule['every'], exclude: UNIVERSE_EXCLUDE };
  dailyBars ??= hyperliquidDailyBars();
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (kind === 'top') return rankUniverse(await dailyBars, rule, startMs, endMs);
  return rankUniverse(await marketCapBars(Object.keys(await dailyBars), startMs - (rule.minAgeDays + 1) * DAY, endMs), { ...rule, lookbackDays: 1 }, startMs, endMs);
}

/** Market caps as daily bars of volume 1, so `rankUniverse` with a one-day lookback ranks on the latest closed day. */
async function marketCapBars(assets: readonly string[], startMs: number, endMs: number): Promise<Record<string, DailyBar[]>> {
  // Hyperliquid's k-prefixed perps (kPEPE) are 1000 units of the coin; the market cap is the coin's.
  const symbol = (a: string) => a.replace(/-USD$/, '').replace(/^k(?=[A-Z])/, '');
  const caps = await blockworksMarketCaps(assets.map(symbol), startMs, endMs);
  const out: Record<string, DailyBar[]> = {};
  for (const a of assets) {
    const rows = caps[symbol(a).toUpperCase()];
    if (rows) out[a] = rows.map(([t, usd]) => [t, usd, 1] as const);
  }
  return out;
}

/** `--warmup <days>` loads bars before `--start` so lookbacks are formed when scoring begins. Default: on for Hyperliquid only. */
function warmupDays(flags: Flags, src: Source, interval: string): number {
  const raw = str(flags, 'warmup');
  if (raw !== undefined) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error('--warmup takes a number of days');
    return n;
  }
  return src === 'hyperliquid' ? (WARMUP_DAYS[interval] ?? 30) : 0;
}

/** `--regime 1400:1` drops long exposure while price is more than 100% above its 1400-bar SMA. */
function regimeGate(e: StrategyEntry, flags: Flags): Pick<RunOptions, 'backtester'> {
  const spec = str(flags, 'regime');
  if (spec === undefined) return {};
  const [period, premium] = spec.split(':').map(Number);
  if (!Number.isInteger(period) || !Number.isFinite(premium))
    throw new Error('--regime takes <period>:<premium>, e.g. 1400:1');
  const gate = new MaRegimeGate({ period: period!, maxPremium: premium! });
  const base = defaultRiskModel(e.config);
  return { backtester: { riskModel: base ? new RiskModelChain([base, gate]) : gate } };
}

const pct = (x: number | null): string => (x === null || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(1)}%`);
const num = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : '—');

function table(rows: Summary[]): string {
  const bench = rows.find((r) => r.benchmark)?.benchmark;
  const head = ['#', 'strategy', 'int', 'assets', 'from', 'total', 'CAGR', 'Sharpe', 'maxDD', 'trades', 'costs', 'funding', 'hold(EW)', 'vs hold'];
  if (bench) head.push(bench, `vs ${bench}`);
  const body = rows.map((r, i) => [
    String(i + 1),
    r.strategy,
    r.interval,
    r.assets.map((a) => a.split('-')[0]).join(','),
    r.start.slice(0, 10),
    pct(r.totalReturn),
    pct(r.cagr),
    num(r.sharpe),
    pct(r.maxDrawdown),
    String(r.trades),
    pct(r.costs),
    pct(r.funding),
    pct(r.holdReturn),
    pct(r.totalReturn - r.holdReturn),
    ...(bench ? [pct(r.benchReturn), pct(r.benchReturn === null ? null : r.totalReturn - r.benchReturn)] : []),
  ]);
  const widths = head.map((h, c) => Math.max(h.length, ...body.map((r) => r[c]!.length)));
  const line = (cells: string[]): string =>
    cells.map((v, c) => (c === 1 || c === 3 ? v.padEnd(widths[c]!) : v.padStart(widths[c]!))).join('  ');
  return [line(head), widths.map((w) => '-'.repeat(w)).join('  '), ...body.map(line)].join('\n');
}

function fetchSummary(notes: FetchNote[]): string[] {
  const byKey = new Map<string, FetchNote>();
  for (const n of notes) byKey.set(`${n.asset}|${n.interval}`, n);
  return [...byKey.values()]
    .filter((n) => n.filled > 0 || n.synthesizedOhlc)
    .map(
      (n) =>
        `${n.source} ${n.asset} ${n.interval}: ${n.bars} bars` +
        (n.filled ? `, ${n.filled} gaps filled at prior close` : '') +
        (n.synthesizedOhlc ? ', OHLC synthesized from closes' : ''),
    );
}

async function cmdRun(pos: string[], flags: Flags): Promise<void> {
  const id = pos[0];
  if (!id) throw new Error('usage: run <strategy> [--assets ...]');
  const e = REGISTRY.get(id);
  if (!e) throw new Error(`Unknown strategy ${id}; try "list"`);
  const assets = assetsFor(e, list(flags, 'assets') ?? UNIVERSE);
  const notes: FetchNote[] = [];
  const s = await runOne(e, assets, flags, notes);
  console.log(table([s]));
  for (const w of [...s.warnings, ...fetchSummary(notes)]) console.log(`  ! ${w}`);
}

async function cmdAll(flags: Flags): Promise<void> {
  const universe = list(flags, 'assets') ?? UNIVERSE;
  const only = str(flags, 'only')?.split(',');
  const results: Summary[] = [];
  const skipped: { strategy: string; reason: string }[] = [];
  const notes: FetchNote[] = [];
  for (const e of REGISTRY.values()) {
    if (only && !only.includes(e.id)) continue;
    const reason = skipReason(e, universe);
    if (reason) {
      skipped.push({ strategy: e.id, reason });
      continue;
    }
    const interval = str(flags, 'interval') ?? e.config.granularity ?? '1d';
    if (source(flags) === 'coingecko' && interval !== '1d') {
      skipped.push({ strategy: e.id, reason: `coingecko has no ${interval} bars` });
      continue;
    }
    process.stderr.write(`running ${e.id} (${interval})... `);
    const t0 = Date.now();
    try {
      results.push(await runOne(e, assetsFor(e, universe), flags, notes));
      process.stderr.write(`${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
    } catch (err) {
      process.stderr.write('failed\n');
      skipped.push({ strategy: e.id, reason: `error: ${(err as Error).message}` });
    }
  }
  results.sort((a, b) => (Number.isFinite(b.sharpe) ? b.sharpe : -Infinity) - (Number.isFinite(a.sharpe) ? a.sharpe : -Infinity));
  console.log(`\nSource: ${source(flags)}  costs: ${costLabel(flags)}  ranked by Sharpe\n`);
  console.log(table(results));
  if (skipped.length) {
    console.log('\nSkipped:');
    for (const s of skipped) console.log(`  ${s.strategy}: ${s.reason}`);
  }
  const data = fetchSummary(notes);
  if (data.length) {
    console.log('\nData:');
    for (const d of data) console.log(`  ${d}`);
  }
  const dir = join(DEFAULT_CACHE_DIR, 'results');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await writeFile(file, JSON.stringify({ source: source(flags), universe, results, skipped, data }, null, 2));
  console.log(`\nWrote ${file}`);
}

function windowTable(rows: { strategy: string; interval: string; w: WindowStats }[]): string {
  const head = ['#', 'strategy', 'int', 'windows', 'median', 'mean', '% up', '% > hold', 'med vs hold', 'worst', 'best', 'latest', 'latest hold'];
  const body = rows.map(({ strategy, interval, w }, i) => [
    String(i + 1),
    strategy,
    interval,
    String(w.windows),
    pct(w.median),
    pct(w.mean),
    `${Math.round(w.up * 100)}%`,
    `${Math.round(w.beatHold * 100)}%`,
    pct(w.medianExcess),
    pct(w.worst),
    pct(w.best),
    pct(w.last),
    pct(w.lastHold),
  ]);
  const widths = head.map((h, c) => Math.max(h.length, ...body.map((r) => r[c]!.length)));
  const line = (cells: string[]): string =>
    cells.map((v, c) => (c === 1 ? v.padEnd(widths[c]!) : v.padStart(widths[c]!))).join('  ');
  return [line(head), widths.map((w) => '-'.repeat(w)).join('  '), ...body.map(line)].join('\n');
}

async function cmdWindows(flags: Flags): Promise<void> {
  const universe = list(flags, 'assets') ?? UNIVERSE;
  const only = str(flags, 'only')?.split(',');
  const horizons = (str(flags, 'horizons') ?? '91,7').split(',').map(Number);
  const step = Number(str(flags, 'step') ?? 7);
  const rows: { strategy: string; interval: string; assets: number; stats: WindowStats[] }[] = [];
  const notes: FetchNote[] = [];
  for (const e of REGISTRY.values()) {
    if (only && !only.includes(e.id)) continue;
    if (skipReason(e, universe)) continue;
    const interval = str(flags, 'interval') ?? e.config.granularity ?? '1d';
    if (source(flags) === 'coingecko' && interval !== '1d') continue;
    process.stderr.write(`running ${e.id} (${interval})... `);
    try {
      const assets = assetsFor(e, universe);
      const { result, closes } = await runFull(e, assets, flags, notes);
      const hold = holdFn(assets, closes);
      const stats = horizons.map((h) => windowStats(result.dates, result.nav, hold, h, step)).filter((s) => s !== null);
      rows.push({ strategy: e.id, interval, assets: assets.length, stats });
      process.stderr.write('ok\n');
    } catch (err) {
      process.stderr.write(`failed: ${(err as Error).message}\n`);
    }
  }
  console.log(`\nSource: ${source(flags)}  costs: ${costLabel(flags)}  new window every ${step} days`);
  for (const h of horizons) {
    const ranked = rows
      .flatMap((r) => r.stats.filter((s) => s.horizonDays === h).map((w) => ({ strategy: r.strategy, interval: r.interval, w })))
      .sort((a, b) => b.w.median - a.w.median);
    const base = rows
      .find((r) => r.interval === '1d' && r.assets === universe.length)
      ?.stats.find((s) => s.horizonDays === h);
    console.log(`\n=== ${h}-day windows, ranked by median return ===`);
    if (base)
      console.log(
        `EW buy and hold, same daily windows: median ${pct(base.hold.median)}, ${Math.round(base.hold.up * 100)}% up, ` +
          `worst ${pct(base.hold.worst)}, latest ${pct(base.lastHold)}`,
      );
    console.log(windowTable(ranked));
  }
  const dir = join(DEFAULT_CACHE_DIR, 'results');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `windows-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await writeFile(file, JSON.stringify({ source: source(flags), universe, step, horizons, rows }, null, 2));
  console.log(`\nWrote ${file}`);
}

async function cmdCombine(flags: Flags): Promise<void> {
  const universe = list(flags, 'assets') ?? UNIVERSE;
  const only = str(flags, 'only')?.split(',');
  const exclude = new Set(str(flags, 'exclude')?.split(',') ?? []);
  const split = str(flags, 'split') ?? '2024-07-01';
  const maxSize = Number(str(flags, 'max-size') ?? 4);
  const objective = (str(flags, 'objective') ?? 'calmar') as Objective;
  if (objective !== 'calmar' && objective !== 'sortino') throw new Error('--objective must be calmar or sortino');
  const runFlags: Flags = { ...flags };
  delete runFlags.interval;

  const navs: { id: string; byDate: Map<string, number> }[] = [];
  const notes: FetchNote[] = [];
  for (const e of REGISTRY.values()) {
    if ((only && !only.includes(e.id)) || exclude.has(e.id)) continue;
    if (skipReason(e, universe) || (e.config.granularity ?? '1d') !== '1d') continue;
    process.stderr.write(`running ${e.id}... `);
    try {
      const assets = assetsFor(e, universe);
      const { result, closes } = await runFull(e, assets, runFlags, notes);
      navs.push({ id: e.id, byDate: new Map(result.dates.map((d, i) => [d, result.nav[i]!])) });
      if (!navs.some((n) => n.id === 'buy-and-hold') && assets.length === universe.length) {
        const hold = holdFn(assets, closes);
        let v = 1;
        const byDate = new Map<string, number>([[result.dates[0]!, 1]]);
        for (let t = 1; t < result.dates.length; t++) {
          v *= 1 + hold(result.dates[t - 1]!, result.dates[t]!);
          byDate.set(result.dates[t]!, v);
        }
        navs.push({ id: 'buy-and-hold', byDate });
      }
      process.stderr.write('ok\n');
    } catch (err) {
      process.stderr.write(`failed: ${(err as Error).message}\n`);
    }
  }

  navs.push({ id: 'cash', byDate: new Map([...navs[0]!.byDate.keys()].map((d) => [d, 1])) });

  const dates = [...navs[0]!.byDate.keys()].filter((d) => navs.every((n) => n.byDate.has(d))).sort();
  const ids: string[] = [];
  const rets: Float64Array[] = [];
  const dropped: string[] = [];
  for (const n of navs) {
    const r = new Float64Array(dates.length);
    for (let t = 1; t < dates.length; t++) r[t] = n.byDate.get(dates[t]!)! / n.byDate.get(dates[t - 1]!)! - 1;
    if (n.id !== 'cash' && r.every((x) => Math.abs(x) < 1e-12)) {
      dropped.push(`${n.id} (never invested)`);
      continue;
    }
    const twin = rets.findIndex((o) => o.every((x, t) => Math.abs(x - r[t]!) < 1e-12));
    if (twin >= 0 && n.id !== 'cash') {
      dropped.push(`${n.id} (same returns as ${ids[twin]})`);
      continue;
    }
    ids.push(n.id);
    rets.push(r);
  }
  const s = dates.findIndex((d) => d >= split);
  if (s < 92 || dates.length - s < 92) throw new Error(`--split ${split} leaves less than 3 months on one side`);
  const last = dates.length - 1;
  const rebal = monthStarts(dates);
  const trainYears = yearsBetween(dates[0]!, dates[s - 1]!);
  const testYears = yearsBetween(dates[s - 1]!, dates[last]!);

  const t0 = Date.now();
  const scored: ComboScore[] = [];
  for (const c of combinations(ids.length, maxSize)) scored.push(scoreCombo(rets, c, rebal, 0, s - 1, trainYears));
  process.stderr.write(`scored ${scored.length} combos in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
  const key = (x: ComboScore): number => (Number.isFinite(x[objective]) ? x[objective] : -Infinity);
  scored.sort((a, b) => key(b) - key(a));

  const name = (idx: number[]): string => idx.map((i) => ids[i]).join(' + ');
  const evaluate = (train: ComboScore) => {
    const test = scoreCombo(rets, train.idx, rebal, s - 1, last, testYears);
    const nav = blendNav(rets, train.idx, rebal, s - 1, last);
    const q = windowStats(dates.slice(s - 1), [...nav], () => 0, 91);
    return { combo: name(train.idx), train, test, testWorstQ: q?.worst ?? NaN, testMedianQ: q?.median ?? NaN };
  };
  const top = scored.slice(0, Number(str(flags, 'top') ?? 15)).map(evaluate);
  const frontier = paretoFrontier(scored).map(evaluate);
  const singles = scored.filter((x) => x.idx.length === 1);
  const holdIdx = ids.indexOf('buy-and-hold');
  const baselines = [
    ...(holdIdx >= 0 ? [evaluate(singles.find((x) => x.idx[0] === holdIdx)!)] : []),
    evaluate(singles[0]!),
  ];

  const head = ['#', 'combo', 'train CAGR', 'train maxDD', `train ${objective}`, 'test CAGR', 'test maxDD', `test ${objective}`, 'test worst 3mo', 'test median 3mo'];
  const tbl = (rows: ReturnType<typeof evaluate>[]): string => {
    const body = rows.map((r, i) => [
      String(i + 1),
      r.combo,
      pct(r.train.cagr),
      pct(r.train.maxDrawdown),
      num(r.train[objective]),
      pct(r.test.cagr),
      pct(r.test.maxDrawdown),
      num(r.test[objective]),
      pct(r.testWorstQ),
      pct(r.testMedianQ),
    ]);
    const widths = head.map((h, c) => Math.max(h.length, ...body.map((r) => r[c]!.length)));
    const line = (cells: string[]): string =>
      cells.map((v, c) => (c === 1 ? v.padEnd(widths[c]!) : v.padStart(widths[c]!))).join('  ');
    return [line(head), widths.map((w) => '-'.repeat(w)).join('  '), ...body.map(line)].join('\n');
  };

  console.log(
    `\nSource: ${source(flags)}  costs: ${costLabel(flags)}  ` +
      `${ids.length} candidates, combos of 1-${maxSize}, equal-weight sleeves rebalanced monthly`,
  );
  console.log(`Train ${dates[0]} -> ${dates[s - 1]} (picks made here)   Test ${dates[s - 1]} -> ${dates[last]} (unseen)`);
  if (dropped.length) console.log(`Dropped: ${dropped.join('; ')}`);
  console.log('\n=== Baselines: buy and hold, and the best single strategy in training ===');
  console.log(tbl(baselines));
  console.log(`\n=== Top ${top.length} blends by training ${objective} ===`);
  console.log(tbl(top));
  console.log('\n=== Training frontier: no other blend had both higher CAGR and a shallower drawdown ===');
  console.log(tbl(frontier));

  const dir = join(DEFAULT_CACHE_DIR, 'results');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `combine-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await writeFile(file, JSON.stringify({ source: source(flags), universe, split, maxSize, objective, ids, dropped, baselines, top, frontier }, null, 2));
  console.log(`\nWrote ${file}`);
}

async function cmdCheck(flags: Flags): Promise<void> {
  const assets = list(flags, 'assets') ?? UNIVERSE;
  const start = str(flags, 'start') ?? daysAgo(364);
  const end = str(flags, 'end') ?? today();
  for (const asset of assets) {
    const series = new Map<Source, Map<string, number>>();
    for (const src of SOURCES) {
      try {
        const bars = await createFetchBars({ source: src })({ asset, start, end, interval: '1d' });
        series.set(src, new Map(bars.map((b) => [b.timestamp, b.close])));
      } catch (err) {
        console.log(`${asset} ${src}: ${(err as Error).message}`);
      }
    }
    const [ref, ...others] = [...series.keys()];
    if (!ref) continue;
    for (const o of others) {
      const a = series.get(ref)!;
      const b = series.get(o)!;
      const diffs: { date: string; bps: number }[] = [];
      for (const [date, pa] of a) {
        const pb = b.get(date);
        if (pb) diffs.push({ date, bps: (pb / pa - 1) * 10_000 });
      }
      if (!diffs.length) {
        console.log(`${asset} ${ref} vs ${o}: no shared dates`);
        continue;
      }
      const abs = diffs.map((d) => Math.abs(d.bps)).sort((x, y) => x - y);
      const worst = diffs.reduce((w, d) => (Math.abs(d.bps) > Math.abs(w.bps) ? d : w));
      console.log(
        `${asset} ${ref} vs ${o}: ${diffs.length} days, median |diff| ${abs[abs.length >> 1]!.toFixed(1)} bps, ` +
          `p95 ${abs[Math.floor(abs.length * 0.95)]!.toFixed(1)} bps, worst ${worst.bps.toFixed(1)} bps on ${worst.date}`,
      );
    }
  }
}

function cmdList(): void {
  for (const e of REGISTRY.values()) {
    const reason = skipReason(e, UNIVERSE);
    console.log(`${e.id.padEnd(32)} ${e.mode.padEnd(8)} ${(e.config.granularity ?? '1d').padEnd(4)} ${reason ? `(skip: ${reason})` : ''}`);
  }
}

async function main(): Promise<void> {
  const { cmd, pos, flags } = parseArgs(process.argv.slice(2));
  if (cmd === 'run') return cmdRun(pos, flags);
  if (cmd === 'all') return cmdAll(flags);
  if (cmd === 'check') return cmdCheck(flags);
  if (cmd === 'windows') return cmdWindows(flags);
  if (cmd === 'combine') return cmdCombine(flags);
  if (cmd === 'list') return cmdList();
  console.log('usage: bun src/trading/toolkit/backtest.ts <list|run|all|check> [flags]; see the header of this file');
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
