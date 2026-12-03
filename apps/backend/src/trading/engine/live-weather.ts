import type { Sql } from '../../database/sql';
import { CITIES } from '../data/stations';
import { type EventRow, type SnapshotRow, toMarketEvent } from '../data/market-records';
import { polymarketEvents } from '../data/polymarket';
import { DEFAULT_MODEL } from '../toolkit/forecast-model';
import { ForecastView, type WeatherEvent } from '../toolkit/weather-events';
import { addDays } from '../utils/time';
import { cityData } from './event-run';
import type { FillParams } from './events';
import { isoDay, recordOrders } from './live';
import { WEATHER_PAPER, WEATHER_SIZING, weatherStrategies } from './paper-weather';

const WARMUP_DAYS = 120;
const LIVE_FILLS: FillParams = { stake: 10, maxStaleMs: 3_600_000, halfSpread: 0 };
// Two ticks' worth, so one missed hourly run still records its decisions; the order key drops repeats.
const WINDOW_MS = 2 * 3_600_000;

/**
 * Runs hourly. For each city, replays the settled warm-up events so the strategies' fitted models are where the
 * backtest would have them, then lets them decide on the open events from the recorder's own snapshots, and records
 * the orders whose decision time has just passed.
 */
export async function weatherTick(sql: Sql, now: number, log: (msg: string) => void = () => {}): Promise<{ recorded: number; warnings: string[] }> {
  const today = isoDay(now);
  const warmFrom = addDays(today, -WARMUP_DAYS);
  const { strategies } = weatherStrategies(WEATHER_PAPER);
  const warnings: string[] = [];
  const views: ForecastView[] = [];
  const openIds = new Map<WeatherEvent, string>();
  for (const city of CITIES) {
    try {
      const rows = await sql.all<EventRow>(
        "SELECT venue, event_id, city, date, close_ms, fee, buckets, results, settled_high FROM weather_events WHERE venue = 'polymarket' AND city = ? AND results IS NULL AND close_ms > ?",
        [city.id, now],
      );
      if (!rows.length) continue;
      const settled = await polymarketEvents(city.id, city.polymarket.series, { since: warmFrom, until: today });
      const data = await cityData('polymarket', city, warmFrom, today);
      const memo = new Map<string, number | null>();
      for (const ev of settled) views.push(new ForecastView(ev, data, DEFAULT_MODEL, LIVE_FILLS, memo));
      for (const row of rows) {
        const snaps = await sql.all<SnapshotRow>("SELECT event_id, t, quotes FROM weather_snapshots WHERE venue = 'polymarket' AND event_id = ? AND t <= ?", [
          row.event_id,
          now,
        ]);
        const ev = toMarketEvent(row, snaps, true);
        if (!ev) continue;
        openIds.set(ev, row.event_id);
        views.push(new ForecastView(ev, data, DEFAULT_MODEL, LIVE_FILLS, memo));
      }
      log(`  weather ${city.id}: ${settled.length} settled + ${rows.length} open`);
    } catch (e) {
      warnings.push(`${city.id}: ${(e as Error).message}`);
    }
  }

  let recorded = 0;
  // The fitted models learn from each settled event in date order, so every view runs, not only the open ones.
  for (const view of views.sort((a, b) => a.event.date.localeCompare(b.event.date))) {
    const id = openIds.get(view.event);
    for (const s of strategies) {
      const orders = s.decide(view);
      if (!id) continue;
      const due = orders.filter((o) => o.t > now - WINDOW_MS && o.t <= now);
      recorded += await recordOrders(sql, 'weather', s.name, view.event, id, due, LIVE_FILLS, WEATHER_SIZING[s.name]);
    }
  }
  return { recorded, warnings };
}
