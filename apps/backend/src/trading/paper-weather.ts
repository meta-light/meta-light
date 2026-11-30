import { insertRows, type Sql, upsert } from '../database/sql';
import { finite, isoDay, STAT_COLS, STAT_KEYS } from './paper';
import { CITIES, type Venue } from './data/stations';
import { stats, type FillParams, type Stats, type Trade } from './engine/events';
import { kalshiEvents } from './data/kalshi';
import { DEFAULT_MODEL } from './toolkit/forecast-model';
import { polymarketEvents } from './data/polymarket';
import { backtest, cityData } from './engine/event-run';
import { v3Paper } from './strategies/weather/v3';
import { addDays } from './utils/time';

const WEATHER_WARMUP_DAYS = 120;
const PAPER_FILLS: FillParams = { stake: 10, maxStaleMs: 3_600_000, halfSpread: 0 };

export interface WeatherPaperReport {
  events: number;
  trades: number;
  strategies: number;
  warnings: string[];
}

// One city at a time: holding every city's quotes, forecasts and observations at once ran the
// lite container out of memory. Model state is keyed by venue and city, so splitting changes nothing.
export async function paperWeather(sql: Sql, start: string, now: number, log: (msg: string) => void): Promise<WeatherPaperReport> {
  const today = isoDay(now);
  const warmFrom = addDays(start, -WEATHER_WARMUP_DAYS);
  const warnings: string[] = [];
  const strategies = v3Paper();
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
    trades.map((t) => [t.strategy, t.venue, t.cityId, t.date, t.bucket, t.side, t.t, t.price, t.contracts, t.fee, t.pnl, t.won ? 1 : 0]),
    upsert(['strategy', 'venue', 'bucket', 'side', 't'], TRADE_COLS),
  );

  const rows: unknown[][] = [];
  for (const s of strategies) {
    const mine = trades.filter((t) => t.strategy === s.name);
    const scopes = new Map<string, Trade[]>([['all', mine]]);
    for (const t of mine) {
      for (const key of [t.venue, `${t.venue}:${t.cityId}`]) scopes.set(key, [...(scopes.get(key) ?? []), t]);
    }
    for (const [scope, ts] of scopes) rows.push(weatherStatsRow(s.name, scope, today, start, stats(ts), now));
  }
  await insertRows(sql, 'paper_stats', STAT_COLS, rows, upsert(STAT_KEYS, STAT_COLS));
  return { events: paperEvents, trades: trades.length, strategies: strategies.length, warnings };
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
