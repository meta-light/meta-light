import { Frame } from '../core/frame';
import type { DataBar } from './data';
import { runStrategy } from './run';
import { type DailyBar, maskWeights, type Membership, membershipMask, rankUniverse, universeAssets } from './universe';

const DAY = 86_400_000;
const T0 = Date.UTC(2025, 0, 1);
const day = (i: number): string => new Date(T0 + i * DAY).toISOString().slice(0, 10);

function daily(from: number, to: number, notional: number): DailyBar[] {
  const out: DailyBar[] = [];
  for (let i = from; i < to; i++) out.push([T0 + i * DAY, 10, notional / 10]);
  return out;
}

describe('rankUniverse', () => {
  const rule = { top: 2, lookbackDays: 30, minAgeDays: 90, every: 'month' as const };

  it('ranks by trailing notional and re-ranks each month', () => {
    const bars = { A: daily(0, 400, 100), B: daily(0, 400, 50), C: daily(0, 400, 10) };
    const s = rankUniverse(bars, rule, T0 + 120 * DAY, T0 + 200 * DAY);
    expect(s.map((m) => m.from)).toEqual([day(120), '2025-06-01', '2025-07-01']);
    expect(s[0]!.members).toEqual(['A', 'B']);
  });

  it('only uses bars that closed before the rebalance day', () => {
    // C spikes on the rebalance day itself, which is not known at 00:00.
    const c = daily(0, 400, 10).map((b, i): DailyBar => (i === 150 ? [b[0], 10, 1e9] : b));
    const s = rankUniverse({ A: daily(0, 400, 100), B: daily(0, 400, 50), C: c }, rule, T0 + 150 * DAY, T0 + 151 * DAY);
    expect(s[0]!.members).toEqual(['A', 'B']);
  });

  it('needs minAgeDays of history and a bar in the last two days', () => {
    const bars = { NEW: daily(100, 400, 1e6), GONE: daily(0, 118, 1e6), A: daily(0, 400, 1) };
    const s = rankUniverse(bars, rule, T0 + 120 * DAY, T0 + 121 * DAY);
    expect(s[0]!.members).toEqual(['A']);
  });

  it('honours exclude', () => {
    const bars = { A: daily(0, 400, 100), B: daily(0, 400, 50), C: daily(0, 400, 10) };
    const s = rankUniverse(bars, { ...rule, exclude: ['a'] }, T0 + 120 * DAY, T0 + 121 * DAY);
    expect(s[0]!.members).toEqual(['B', 'C']);
  });
});

describe('membershipMask and maskWeights', () => {
  const schedule: Membership[] = [
    { from: day(0), members: ['A'] },
    { from: day(2), members: ['A', 'B'] },
  ];
  const close = new Frame(
    [0, 1, 2, 3, 4].map(day),
    ['A', 'B'],
    [[1, NaN], [1, 1], [1, 1], [1, 1], [NaN, 1]],
  );

  it('is 1 for members with a close now and next bar', () => {
    expect(membershipMask(schedule, close).values).toEqual([[1, 0], [1, 0], [1, 1], [0, 1], [0, 1]]);
    expect(universeAssets(schedule)).toEqual(['A', 'B']);
  });

  it('moves non-member weight onto members and keeps gross', () => {
    const mask = membershipMask(schedule, close);
    const w = new Frame(close.index, close.columns, [[0.5, 0.5], [0, 0.5], [0.3, -0.3], [0.5, 0.5], [0, 0]]);
    expect(maskWeights(w, mask).values).toEqual([[1, 0], [0, 0], [0.3, -0.3], [0, 1], [0, 0]]);
  });
});

function bars(n: number, from = 0, drift = 0.01): DataBar[] {
  const out: DataBar[] = [];
  let p = 100;
  for (let i = from; i < n; i++) {
    p *= 1 + drift * Math.sin(i / 7);
    out.push({ timestamp: day(i), open: p, high: p * 1.01, low: p * 0.99, close: p, volume: 1e6 });
  }
  return out;
}

describe('runStrategy with a universe', () => {
  // LATE lists on day 100 and is a member from day 150 to day 250 only.
  const data = { BTC: bars(400), LATE: bars(400, 100, 0.03) };
  const universe: Membership[] = [
    { from: day(0), members: ['BTC'] },
    { from: day(150), members: ['BTC', 'LATE'] },
    { from: day(250), members: ['BTC'] },
  ];
  const outside = (dates: readonly string[], i: number): boolean => dates[i]! < day(150) || dates[i]! >= day(250);

  it('keeps bars before an asset lists and holds weights only in members', async () => {
    const { result } = await runStrategy({
      strategy: 'sma-crossover', assets: ['BTC', 'LATE'], bars: data, universe, start: day(0), end: day(400),
    });
    expect(result.dates[0]).toBe(day(0));
    const target = result.targetWeights!;
    const c = target.colIndex('LATE');
    const held = target.values.map((r) => r[c]!);
    expect(held.some((w, i) => !outside(result.dates, i) && w !== 0), 'trades LATE while a member').toBe(true);
    expect(held.every((w, i) => !outside(result.dates, i) || w === 0)).toBe(true);
    expect(result.nav.every(Number.isFinite)).toBe(true);
  });

  it('blocks order entries into non-members and closes them on exit', async () => {
    const { result } = await runStrategy({
      strategy: 'market-sma-cross', assets: ['BTC', 'LATE'], bars: data, universe, start: day(0), end: day(400),
    });
    const c = result.positions.colIndex('LATE');
    const pos = result.positions.values.map((r) => r[c]!);
    // A position from a fill on bar i shows from bar i + 1; the exit fills on the first non-member bar.
    expect(pos.some((q) => q !== 0), 'trades LATE while a member').toBe(true);
    pos.forEach((q, i) => {
      if (q !== 0) expect(result.dates[i]! > day(150) && result.dates[i]! <= day(250), result.dates[i]).toBe(true);
    });
    expect(result.nav.every(Number.isFinite)).toBe(true);
  });
});
