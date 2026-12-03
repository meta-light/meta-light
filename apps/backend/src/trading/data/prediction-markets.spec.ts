import { describe, expect, it } from 'vitest';
import { bucketRow, metarTempC, toMarketEvent, type EventRow } from './market-records';
import { forecastMax, issuedBy, type ForecastSeries } from './open-meteo';
import { eventDate, parseTitle, strikeRange } from './prediction-markets';

const H = 3_600_000;
const D = 24 * H;
const utc = (s: string) => Date.parse(s);

describe('venue parsing', () => {
  it('reads Kalshi event dates and strikes', () => {
    expect(eventDate('KXHIGHNY-25NOV15')).toBe('2025-11-15');
    expect(eventDate('KXHIGHNY-25XYZ15')).toBeNull();
    expect(strikeRange({ strike_type: 'greater', floor_strike: 77, cap_strike: null })).toEqual([78, Infinity]);
    expect(strikeRange({ strike_type: 'less', floor_strike: null, cap_strike: 49 })).toEqual([-Infinity, 48]);
    expect(strikeRange({ strike_type: 'between', floor_strike: 55, cap_strike: 56 })).toEqual([55, 56]);
    expect(strikeRange({ strike_type: 'between', floor_strike: 55, cap_strike: null })).toBeNull();
  });

  it('reads Polymarket bucket titles', () => {
    expect(parseTitle('39°F or below')).toEqual([-Infinity, 39]);
    expect(parseTitle('92°F or higher')).toEqual([92, Infinity]);
    expect(parseTitle('82-83°F')).toEqual([82, 83]);
    expect(parseTitle('75°F')).toEqual([75, 75]);
    expect(parseTitle('24°C')).toBeNull();
  });
});

describe('forecasts without look-ahead', () => {
  it('waits for the 00Z run to be out before an early-hour forecast counts', () => {
    const h = utc('2026-07-02T02:00:00Z');
    expect(issuedBy(h, 1)).toBe(h - D + 4 * H);
    const noon = utc('2026-07-02T12:00:00Z');
    expect(issuedBy(noon, 2)).toBe(noon - 2 * D);
  });

  it('uses the shortest lead published by asOf and never a later one', () => {
    const t = utc('2026-07-02T12:00:00Z');
    const f: ForecastSeries = { times: [t], byLead: { 1: [80], 2: [75], 3: [70] } };
    expect(forecastMax(f, t, t + H, t - D)).toBe(80);
    expect(forecastMax(f, t, t + H, t - D - 1)).toBe(75);
    expect(forecastMax(f, t, t + H, t - 3 * D - 1)).toBeNull();
    const gap: ForecastSeries = { times: [t], byLead: { 1: [null], 2: [75], 3: [70] } };
    expect(forecastMax(gap, t, t + H, t)).toBe(75);
  });
});

describe('toMarketEvent', () => {
  const row = (results: Record<string, 0 | 1> | null): EventRow => ({
    venue: 'kalshi',
    event_id: 'KXHIGHNY-26NOV15',
    city: 'nyc',
    date: '2026-11-15',
    close_ms: 1_700_000_000_000,
    fee: 0.07,
    buckets: JSON.stringify([
      bucketRow('B2', '52-53', 52, 53),
      bucketRow('T1', '51 or below', -Infinity, 51),
      bucketRow('T3', '54 or above', 54, Infinity),
    ]),
    results: results && JSON.stringify(results),
    settled_high: 53,
  });
  const snaps = [
    { event_id: 'x', t: 2000, quotes: JSON.stringify({ T1: [0.1, 0.12, 5, 5], B2: [0.6, 0.65, 1, 1], T3: [0, 1, null, null] }) },
    { event_id: 'x', t: 1000, quotes: JSON.stringify({ T1: [0.2, 0.22, 5, 5], B2: [null, 0.5, null, 3] }) },
  ];

  it('rebuilds buckets in strike order with time-sorted quotes', () => {
    const ev = toMarketEvent(row({ T1: 0, B2: 1, T3: 0 }), snaps)!;
    expect(ev.outcomes.map((b) => [b.id, b.lo, b.hi, b.result])).toEqual([
      ['T1', -Infinity, 51, 0],
      ['B2', 52, 53, 1],
      ['T3', 54, Infinity, 0],
    ]);
    expect(ev.outcomes[0]!.quotes).toEqual([
      { t: 1000, bid: 0.2, ask: 0.22, bidSize: 5, askSize: 5 },
      { t: 2000, bid: 0.1, ask: 0.12, bidSize: 5, askSize: 5 },
    ]);
    expect(ev.outcomes[2]!.quotes).toEqual([{ t: 2000, bid: null, ask: null, bidSize: null, askSize: null }]);
    expect(ev.fee).toEqual({ venue: 'kalshi', rate: 0.07 });
    expect(ev.settledHigh).toBe(53);
  });

  it('rejects unsettled, partial or ambiguous results', () => {
    expect(toMarketEvent(row(null), snaps)).toBeNull();
    expect(toMarketEvent(row({ T1: 0, B2: 1 }), snaps)).toBeNull();
    expect(toMarketEvent(row({ T1: 1, B2: 1, T3: 0 }), snaps)).toBeNull();
    expect(toMarketEvent(row({ T1: 0, B2: 0, T3: 0 }), snaps)).toBeNull();
  });
});

describe('metarTempC', () => {
  it('prefers the tenths T-group', () => {
    expect(metarTempC('KNYC 151751Z 27008KT 10SM CLR 12/02 A3012 RMK AO2 T01220017', 12)).toBe(12.2);
    expect(metarTempC('KORD 151751Z 27008KT 10SM CLR M03/M08 A3012 RMK AO2 T10331078', -3)).toBe(-3.3);
    expect(metarTempC('KMIA 151812Z 09012KT 10SM FEW030 28/22 A3001 RMK AO2 T0283', 28)).toBe(28.3);
  });

  it('falls back to the whole-degree temp', () => {
    expect(metarTempC('KLAX 151753Z 25010KT 10SM CLR 21/12 A2995 RMK AO2', 21)).toBe(21);
    expect(metarTempC('KLAX 151753Z AUTO', null)).toBeNull();
  });
});
