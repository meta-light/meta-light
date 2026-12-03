import { describe, expect, it } from 'vitest';
import { DEFAULT_FILL, fill } from '../engine/events';
import { DEFAULT_REF, settleUp, UpDownView, type PriceSeries, type UpDownEvent } from '../toolkit/updown-events';
import { UPDOWN_LIVE, updownChecks } from '../engine/live-updown';
import { BASE_FAIR, fairValue, updownLineup } from './binaries/updown';

const S = 1000;
const CLOSE = 300 * S;

// One sample a second for the hour before open, flipping ±0.05% for vol, then a 1% jump at 170s.
const ref: PriceSeries = Array.from({ length: 3600 + 300 }, (_, i) => {
  const ms = (i - 3600) * S;
  return [ms, ms >= 170 * S ? 101 : 100 * Math.exp(i % 2 ? 0.0005 : -0.0005)] as const;
});

const event = (quote = { t: 0, bid: 0.45, ask: 0.55 }): UpDownEvent => ({
  venue: 'polymarket',
  market: 'BTC-5m',
  date: '2026-12-01',
  asset: 'BTC-USD',
  openMs: 0,
  closeMs: CLOSE,
  strike: 100,
  outcomes: [{ id: 'up', label: 'Up', result: 1, quotes: [quote] }],
  fee: { venue: 'polymarket', rate: 0 },
});

const view = (latencyMs: number, ev = event()) => new UpDownView(ev, ref, { ...DEFAULT_REF, latencyMs }, DEFAULT_FILL);

describe('UpDownView', () => {
  it('prices at-the-money near 0.5 and a 1% move with 60s left near 0.9', () => {
    const v = view(0);
    expect(v.probUp(60 * S)).toBeGreaterThan(0.4);
    expect(v.probUp(60 * S)).toBeLessThan(0.6);
    expect(v.probUp(240 * S)).toBeCloseTo(0.9, 2);
    expect(v.probUp(CLOSE)).toBeNull();
  });

  it('reads the strike off the reference when the venue gives none', () => {
    expect(view(0, { ...event(), strike: null }).strike()).toBeCloseTo(100 * Math.exp(-0.0005));
  });

  it('settles Up on a tie', () => {
    expect(settleUp(100, 100)).toBe(1);
    expect(settleUp(100, 99.9)).toBe(0);
  });
});

describe('fairValue', () => {
  const s = fairValue('t', BASE_FAIR);

  it('buys Up at the first check that sees the jump, and later when the feed is slower', () => {
    expect(s.decide(view(2 * S))).toMatchObject([{ side: 'yes', t: 180 * S }]);
    expect(s.decide(view(15 * S))).toMatchObject([{ side: 'yes', t: 240 * S }]);
  });

  it('passes when the market already prices the move, and the fill wins at settlement', () => {
    expect(s.decide(view(2 * S, event({ t: 0, bid: 0.97, ask: 0.98 })))).toEqual([]);
    const [o] = s.decide(view(2 * S));
    const trade = fill('t', event(), o!, DEFAULT_FILL)!;
    expect(trade.price).toBe(0.56);
    expect(trade.won).toBe(true);
  });

  it('gives every live strategy the check times the minute tick schedules from', () => {
    for (const name of UPDOWN_LIVE) {
      expect(updownLineup().find((s) => s.name === name)?.params).toHaveProperty('checks.0');
    }
  });
});

it('every live check time falls in exactly one minute of the event', () => {
  const open = Date.parse('2026-12-03T15:15:00Z');
  const perMinute = Array.from({ length: 15 }, (_, i) => updownChecks(open + i * 60_000));
  const wanted = updownLineup()
    .filter((s) => UPDOWN_LIVE.includes(s.name))
    .flatMap((s) => (s.params as { checks: number[] }).checks.map((c) => open + 900_000 - c * 1000));
  expect(perMinute.flat()).toEqual([...new Set(wanted)].sort((a, b) => a - b));
  perMinute.forEach((ts, i) => ts.forEach((t) => expect(Math.floor((t - open) / 60_000)).toBe(i)));
});
