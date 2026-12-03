import type { Venue } from './stations';
import type { Quote } from '../engine/events';
import type { Bucket, WeatherEvent } from '../toolkit/weather-events';

export interface BucketRow {
  id: string;
  label: string;
  lo: number | null;
  hi: number | null;
}

export const bucketRow = (id: string, label: string, lo: number, hi: number): BucketRow => ({
  id,
  label,
  lo: Number.isFinite(lo) ? lo : null,
  hi: Number.isFinite(hi) ? hi : null,
});

export type BookTop = [number | null, number | null, number | null, number | null];

export interface EventRow {
  venue: Venue;
  event_id: string;
  city: string;
  date: string;
  close_ms: number;
  fee: number;
  buckets: string;
  results: string | null;
  settled_high: number | null;
}

export interface SnapshotRow {
  event_id: string;
  t: number;
  quotes: string;
}

/** With `open`, builds an unsettled event too, every bucket's result 0 until it settles. */
export function toMarketEvent(e: EventRow, snapshots: readonly SnapshotRow[], open = false): WeatherEvent | null {
  if (!e.results && !open) return null;
  const results = e.results ? (JSON.parse(e.results) as Record<string, 0 | 1>) : null;
  const quotes = new Map<string, Quote[]>();
  for (const s of [...snapshots].sort((a, b) => a.t - b.t)) {
    for (const [id, [bid, ask, bidSize, askSize]] of Object.entries(JSON.parse(s.quotes) as Record<string, BookTop>)) {
      const list = quotes.get(id) ?? [];
      list.push({ t: s.t, bid: bid != null && bid > 0 ? bid : null, ask: ask != null && ask < 1 ? ask : null, bidSize, askSize });
      quotes.set(id, list);
    }
  }
  const buckets: Bucket[] = [];
  for (const b of JSON.parse(e.buckets) as BucketRow[]) {
    const result = results ? results[b.id] : 0;
    if (result == null) return null;
    buckets.push({
      id: b.id,
      label: b.label,
      lo: b.lo ?? -Infinity,
      hi: b.hi ?? Infinity,
      result,
      quotes: quotes.get(b.id) ?? [],
    });
  }
  if (buckets.length < 2 || (results && buckets.filter((b) => b.result === 1).length !== 1)) return null;
  return {
    venue: e.venue,
    market: e.city,
    date: e.date,
    closeMs: e.close_ms,
    outcomes: buckets.sort((a, b) => a.lo - b.lo),
    fee: { venue: e.venue, rate: e.fee },
    settledHigh: e.settled_high,
  };
}

export function metarTempC(raw: string, temp: number | null | undefined): number | null {
  const m = /\bT([01])(\d{3})(?:[01]\d{3})?\b/.exec(raw);
  if (m) return ((m[1] === '1' ? -1 : 1) * Number(m[2])) / 10;
  return temp ?? null;
}
