import { insertRows, type Sql, upsert } from '../database/sql';
import { assetsFor, CRYPTO_COSTS, skipReason, sliceFrom, summarize, UNIVERSE, WARMUP_DAYS } from './backtest';
import { createFetchBars } from './data';
import { hyperliquidPairs, resolvePair } from './data/hyperliquid';
import { REGISTRY } from './engine/registry';
import { type FetchBars, runStrategy } from './engine/run';
import type { DataBar } from './engine/data';
import { enabled } from '../env';
import { paperWeather, type WeatherPaperReport } from './paper-weather';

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

export async function runPaper(sql: Sql, now = Date.now(), log: (msg: string) => void = () => {}): Promise<PaperReport> {
  const start = PAPER_START;
  const day = isoDay(now);
  log(`paper: ${start}..${day}`);
  const crypto = await paperCrypto(sql, start, now, log);
  const weather = enabled('ENABLE_PAPER_WEATHER') ? await paperWeather(sql, start, now, log) : undefined;
  return { start, day, crypto, weather };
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

export const finite = (x: number | null | undefined): number | null => (x != null && Number.isFinite(x) ? x : null);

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

async function paperCrypto(sql: Sql, start: string, now: number, log: (msg: string) => void): Promise<PaperReport['crypto']> {
  const end = isoDay(now);
  const skipped: { strategy: string; reason: string }[] = [];
  const maxLeverage = await perpMaxLeverage(UNIVERSE, log);
  const rows: unknown[][] = [];
  for (const e of REGISTRY.values()) {
    const reason = skipReason(e, UNIVERSE);
    if (reason) {
      skipped.push({ strategy: e.id, reason });
      continue;
    }
    const interval = e.config.granularity ?? '1d';
    const assets = assetsFor(e, UNIVERSE);
    const seen = new Map<string, Map<string, number>>();
    const base = createFetchBars({ source: 'binance' });
    const fetchBars: FetchBars = async (req) => {
      const bars: DataBar[] = await base(req);
      seen.set(req.asset, new Map(bars.map((b) => [b.timestamp, b.close])));
      return bars;
    };
    try {
      const warmup = WARMUP_DAYS[interval] ?? 30;
      const { result } = await runStrategy({
        strategy: e.id,
        assets,
        start: isoDay(Date.parse(start) - warmup * DAY),
        end,
        interval,
        capital: CAPITAL,
        fetchBars,
        costs: CRYPTO_COSTS,
        maxLeverage,
      });
      const sliced = sliceFrom(result, start);
      if (!sliced) {
        skipped.push({ strategy: e.id, reason: 'no bars since start yet' });
        continue;
      }
      const s = summarize(e.id, assets, interval, sliced, (a) => seen.get(a), result.warnings);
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
      log(`  crypto ${e.id} (${interval}): ${(s.totalReturn * 100).toFixed(2)}% vs hold ${(s.holdReturn * 100).toFixed(2)}%`);
    } catch (err) {
      skipped.push({ strategy: e.id, reason: `error: ${(err as Error).message}` });
    }
  }
  await insertRows(sql, 'paper_stats', STAT_COLS, rows, upsert(STAT_KEYS, STAT_COLS));
  return { strategies: rows.length, skipped };
}
