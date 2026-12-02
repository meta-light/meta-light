import { insertRows, type Sql, upsert } from '../../database/sql';
import { assetsFor, CRYPTO_COSTS, perpFunding, sliceFrom, summarize, UNIVERSE, WARMUP_DAYS } from '../toolkit/backtest';
import { createFetchBars, type Source, SOURCES } from '../data';
import { hyperliquidPairs, resolvePair } from '../data/hyperliquid';
import { recordedOpenInterest } from '../data/open-interest';
import { REGISTRY, type StrategyEntry } from './registry';
import { type FetchBars, runStrategy } from './run';
import type { DataBar } from './data';
import { weatherDomain, type WeatherPaperReport } from './paper-weather';

const DAY = 86_400_000;
const CAPITAL = 100_000;

export const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export interface PaperReport {
  start: string;
  day: string;
  crypto: { strategies: number; skipped: { strategy: string; reason: string }[] };
  weather?: WeatherPaperReport;
}

export const PAPER_START = '2026-11-16';

export interface PaperContext {
  sql: Sql;
  start: string;
  day: string;
  now: number;
  log: (msg: string) => void;
}

export interface DomainResult<R> {
  report: R;
  /** `paper_stats` rows in {@link STAT_COLS} order. */
  stats: unknown[][];
  /** Replaces the domain's `paper_positions` rows when set; domains without positions leave the table alone. */
  positions?: unknown[][];
}

export interface PaperDomain<R = unknown> {
  id: string;
  enabled(): boolean;
  run(ctx: PaperContext): Promise<DomainResult<R>>;
}

// Built per call: paper-weather imports from this module, so a top-level list could see weatherDomain uninitialized.
const paperDomains = (): PaperDomain[] => [cryptoDomain, weatherDomain];

export async function runPaper(
  sql: Sql,
  now = Date.now(),
  log: (msg: string) => void = () => {},
  domains: PaperDomain[] = paperDomains(),
): Promise<PaperReport> {
  const ctx: PaperContext = { sql, start: PAPER_START, day: isoDay(now), now, log };
  log(`paper: ${ctx.start}..${ctx.day}`);
  const reports: Record<string, unknown> = {};
  for (const d of domains) {
    if (!d.enabled()) continue;
    const { report, stats, positions } = await d.run(ctx);
    await insertRows(sql, 'paper_stats', STAT_COLS, stats, upsert(STAT_KEYS, STAT_COLS));
    if (positions) {
      await sql.run('DELETE FROM paper_positions WHERE domain = ?', [d.id]);
      await insertRows(sql, 'paper_positions', POSITION_COLS, positions);
    }
    reports[d.id] = report;
  }
  return { start: ctx.start, day: ctx.day, ...reports } as PaperReport;
}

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

export const POSITION_COLS = ['domain', 'strategy', 'asset', 'day', 'weight', 'updated_at'] as const;

/** Non-zero weights (fraction of NAV, negative = short) on the run's last bar. */
export function lastWeights(weights: { columns: readonly string[]; values: readonly (readonly number[])[] }): [string, number][] {
  const row = weights.values.at(-1) ?? [];
  return weights.columns.flatMap((a, i): [string, number][] => {
    const w = row[i];
    return w != null && Number.isFinite(w) && Math.abs(w) > 1e-9 ? [[a, w]] : [];
  });
}

export const finite = (x: number | null | undefined): number | null => (x != null && Number.isFinite(x) ? x : null);

/** Top 10 by market cap that list on Binance and Hyperliquid, for strategies that rank across more coins than UNIVERSE. */
export const BASKET = ['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD', 'BNB-USD', 'DOGE-USD', 'ADA-USD', 'TRX-USD', 'AVAX-USD', 'LINK-USD'];

interface PaperPlan {
  assets: string[];
  source: Source;
  /** First bar to load; pinned strategies need their whole history for indicators like the 350-week SMA. */
  from?: string;
}

/** Strategies kept for backtests but left out of paper, with the reason paper reports. */
const PAPER_OFF: Record<string, string> = {
  'oi-flush': 'no edge once the open-interest lookahead was fixed (plan.md, 2026-12-01)',
  'liquidity-sweep-reversal': 'no edge over random entries on 3.5 years of 5m bars (plan.md, 2026-12-01)',
  'pairs-hedge-ratio': 'no edge on daily bars since 2020 (plan.md, 2026-12-01)',
  'pairs-ratio-zscore': 'no edge on daily bars since 2020 (plan.md, 2026-12-01)',
  'intraday-30m-stop-breakout': 'lost 99.7% out of sample in the survey (plan.md, 2026-12-01)',
  'xs-momentum-neutral': 'no edge at 30, 90 or 180 day lookbacks on Binance since 2023-06 (plan.md, 2026-12-01)',
  'intraday-1m-ema-scalp':
    'its 1m replay since PAPER_START grows every day and alone took the run past 256 MiB; -83% in its first 16 days (plan.md, Paper RAM 2026-12-02)',
};

export function paperPlan(e: StrategyEntry): PaperPlan | string {
  if (PAPER_OFF[e.id]) return PAPER_OFF[e.id];
  if (e.assetClass) return `built for ${e.assetClass}`;
  if (e.fixedUniverse) {
    const source = e.config.source as Source;
    if (!SOURCES.includes(source)) return `fixed universe (${e.config.instruments.join(', ')}) with no bar source`;
    return { assets: e.config.instruments, source, from: e.config.backtestPeriod.start };
  }
  const universe = e.minAssets > UNIVERSE.length ? BASKET : UNIVERSE;
  if (universe.length < e.minAssets) return `needs ${e.minAssets}+ assets`;
  return { assets: assetsFor(e, universe), source: 'binance' };
}

/** Hyperliquid max leverage per asset. Paper still runs uncapped if the meta call fails, since at 1x the cap never binds. */
async function perpMaxLeverage(assets: readonly string[], log: (msg: string) => void): Promise<Record<string, number> | undefined> {
  try {
    const pairs = await hyperliquidPairs('perp');
    return Object.fromEntries(assets.map((a) => [a, resolvePair(a, pairs).maxLeverage!]));
  } catch (err) {
    log(`paper: no Hyperliquid max leverage (${(err as Error).message}); running uncapped`);
    return undefined;
  }
}

const cryptoDomain: PaperDomain<PaperReport['crypto']> = { id: 'crypto', enabled: () => true, run: paperCrypto };

async function paperCrypto({ sql, start, day: end, now, log }: PaperContext): Promise<DomainResult<PaperReport['crypto']>> {
  const skipped: { strategy: string; reason: string }[] = [];
  const maxLeverage = await perpMaxLeverage([...new Set([...UNIVERSE, ...BASKET])], log);
  const fetchOpenInterest = recordedOpenInterest((q, p) => sql.all(q, p));
  const rows: unknown[][] = [];
  const positions: unknown[][] = [];
  for (const e of REGISTRY.values()) {
    const plan = paperPlan(e);
    if (typeof plan === 'string') {
      skipped.push({ strategy: e.id, reason: plan });
      continue;
    }
    const interval = e.config.granularity ?? '1d';
    const { assets } = plan;
    const seen = new Map<string, Map<string, number>>();
    const base = createFetchBars({ source: plan.source });
    const fetchBars: FetchBars = async (req) => {
      const bars: DataBar[] = await base(req);
      seen.set(req.asset, new Map(bars.map((b) => [b.timestamp, b.close])));
      return bars;
    };
    const warnings: string[] = [];
    try {
      const warmup = WARMUP_DAYS[interval] ?? 30;
      const { result } = await runStrategy({
        strategy: e.id,
        assets,
        start: plan.from ?? isoDay(Date.parse(start) - warmup * DAY),
        end,
        interval,
        capital: CAPITAL,
        fetchBars,
        costs: CRYPTO_COSTS,
        maxLeverage,
        ...(e.needsFunding && { fetchFunding: perpFunding(warnings) }),
        ...(e.needsOpenInterest && { fetchOpenInterest }),
      });
      const sliced = sliceFrom(result, start);
      if (!sliced) {
        skipped.push({ strategy: e.id, reason: 'no bars since start yet' });
        continue;
      }
      const s = summarize(e.id, assets, interval, sliced, (a) => seen.get(a), [...result.warnings, ...warnings]);
      rows.push([
        'crypto',
        e.id,
        'all',
        end,
        start,
        s.trades,
        finite(CAPITAL * s.totalReturn),
        null,
        finite(s.totalReturn),
        finite(s.holdReturn),
        null,
        finite(s.maxDrawdown),
        finite(s.sharpe),
        now,
      ]);
      for (const [asset, w] of lastWeights(result.weights)) positions.push(['crypto', e.id, asset, end, w, now]);
      log(`  crypto ${e.id} (${interval}): ${(s.totalReturn * 100).toFixed(2)}% vs hold ${(s.holdReturn * 100).toFixed(2)}%`);
      for (const w of warnings) log(`    ${w}`);
    } catch (err) {
      skipped.push({ strategy: e.id, reason: `error: ${(err as Error).message}` });
    }
  }
  return { report: { strategies: rows.length, skipped }, stats: rows, positions };
}
