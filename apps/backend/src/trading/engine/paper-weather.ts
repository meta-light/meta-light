import { insertRows, upsert } from '../../database/sql';
import { ENABLED } from '../core/config';
import { type DomainResult, finite, type PaperContext, type PaperDomain, type StrategyInfo } from './paper';
import { CITIES, type Venue } from '../data/stations';
import { stats, type FillParams, type Stats, type Trade } from './events';
import { kalshiEvents } from '../data/kalshi';
import { DEFAULT_MODEL } from '../toolkit/forecast-model';
import { polymarketEvents } from '../data/polymarket';
import { backtest, cityData } from './event-run';
import type { Sizing } from './live';
import { v3Lineup } from '../strategies/weather/v3';
import { v4Lineup } from '../strategies/weather/v4';
import type { WeatherStrategy } from '../toolkit/weather-events';
import { addDays } from '../utils/time';

const WEATHER_WARMUP_DAYS = 120;
const PAPER_FILLS: FillParams = { stake: 10, maxStaleMs: 3_600_000, halfSpread: 0 };

/**
 * Polymarket only: Kalshi lists too late for a d-2 entry and was flat at d-1 (plan.md, Weather v3). The v4 d-2 trader
 * is a shadow: its model still loses to the market on Brier (plan.md, Weather round 2).
 */
export const WEATHER_PAPER = ['v3-d-2@6', 'v3-fav-2', 'v4-d-2-edge-0.06'];
// v3 has no probability to size from, so its bets are a flat share of NAV.
export const WEATHER_SIZING: Record<string, Sizing> = { 'v3-d-2@6': 0.005, 'v3-fav-2': 0.005, 'v4-d-2-edge-0.06': 'kelly' };

export interface WeatherPaperReport {
  events: number;
  trades: number;
  strategies: number;
  skipped: { strategy: string; reason: string }[];
  warnings: string[];
}

export const weatherDomain: PaperDomain<WeatherPaperReport> = {
  id: 'weather',
  enabled: () => ENABLED.paperWeather,
  catalog: weatherCatalog,
  run: paperWeather,
};

function weatherCatalog(): StrategyInfo[] {
  const on = ENABLED.paperWeather;
  const { strategies, skipped } = weatherStrategies(WEATHER_PAPER);
  const shared = { venues: ['polymarket'], model: DEFAULT_MODEL, warmupDays: WEATHER_WARMUP_DAYS };
  return [
    ...strategies.map((s) => ({
      strategy: s.name,
      enabled: on,
      note: on ? null : 'ENABLED.paperWeather is off in config.ts',
      params: { sizing: WEATHER_SIZING[s.name], ...s.params, ...shared },
    })),
    ...skipped.map((s) => ({ strategy: s.strategy, enabled: false, note: s.reason, params: shared })),
  ];
}

/** Paper strategies by id from the v3 and v4 lineups, sharing one model as the lineups do. */
export function weatherStrategies(ids: readonly string[]): { strategies: WeatherStrategy[]; skipped: { strategy: string; reason: string }[] } {
  const lineup = new Map([...v3Lineup(), ...v4Lineup()].map((s) => [s.name, s]));
  const strategies = ids.flatMap((id) => lineup.get(id) ?? []);
  const skipped = ids.filter((id) => !lineup.has(id)).map((strategy) => ({ strategy, reason: 'not in the v3 or v4 lineup' }));
  return { strategies, skipped };
}

// One city at a time: holding every city's quotes, forecasts and observations at once ran the
// lite container out of memory. Model state is keyed by venue and city, so splitting changes nothing.
async function paperWeather({ sql, start, day: today, now, log }: PaperContext): Promise<DomainResult<WeatherPaperReport>> {
  const warmFrom = addDays(start, -WEATHER_WARMUP_DAYS);
  const warnings: string[] = [];
  const { strategies, skipped } = weatherStrategies(WEATHER_PAPER);
  const trades: Trade[] = [];
  let paperEvents = 0;
  for (const city of CITIES) {
    for (const venue of ['polymarket'] as Venue[]) {
      try {
        const opts = { since: warmFrom, until: today };
        const { series } = city[venue];
        const events = venue === 'kalshi' ? await kalshiEvents(city.id, series, opts) : await polymarketEvents(city.id, series, opts);
        const mine = events.filter((e) => e.date >= start).length;
        if (!mine) continue;
        const data = await cityData(venue, city, warmFrom, today);
        const res = backtest([{ venue, city, events, data }], strategies, DEFAULT_MODEL, PAPER_FILLS, start);
        trades.push(...res.trades.filter((t) => t.date >= start));
        paperEvents += mine;
        log(`  ${venue}:${city.id}: ${events.length - mine} warm-up + ${mine} paper events`);
      } catch (e) {
        warnings.push(`${venue}:${city.id}: ${(e as Error).message}`);
      }
    }
  }

  await insertRows(
    sql,
    'paper_weather_trades',
    TRADE_COLS,
    trades.map((t) => [t.strategy, t.venue, t.market, t.date, t.outcome, t.side, t.t, t.price, t.contracts, t.fee, t.pnl, t.won ? 1 : 0]),
    upsert(['strategy', 'venue', 'bucket', 'side', 't'], TRADE_COLS),
  );

  const rows: unknown[][] = [];
  for (const s of strategies) {
    const mine = trades.filter((t) => t.strategy === s.name);
    const scopes = new Map<string, Trade[]>([['all', mine]]);
    for (const t of mine) {
      for (const key of [t.venue, `${t.venue}:${t.market}`]) scopes.set(key, [...(scopes.get(key) ?? []), t]);
    }
    for (const [scope, ts] of scopes) rows.push(weatherStatsRow(s.name, scope, today, start, stats(ts), now));
  }
  return { report: { events: paperEvents, trades: trades.length, strategies: strategies.length, skipped, warnings }, stats: rows, skipped };
}

const TRADE_COLS = ['strategy', 'venue', 'city', 'date', 'bucket', 'side', 't', 'price', 'contracts', 'fee', 'pnl', 'won'] as const;

const weatherStatsRow = (strategy: string, scope: string, day: string, since: string, s: Stats, now: number): unknown[] => [
  'weather',
  strategy,
  scope,
  day,
  since,
  s.trades,
  finite(s.pnl),
  finite(s.roi),
  null,
  null,
  finite(s.winRate),
  finite(s.maxDrawdown),
  finite(s.sharpe),
  now,
];
