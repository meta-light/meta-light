import { Frame } from '../core/frame';
import type { DataBar } from '../engine/data';
import { getStrategy } from '../engine/registry';
import { runStrategy } from '../engine/run';
import { blendEntry, compositeEntry, compositeScore, hysteresis, overlayEntry, riskMultiplier, sizeRow } from './weights/composite';

const DAY = 86_400_000;
const T0 = Date.UTC(2025, 0, 1);
const col = (xs: number[]) => new Frame(xs.map((_, i) => String(i)), ['A'], xs.map((x) => [x]));

function bars(n: number): DataBar[] {
  return Array.from({ length: n }, (_, i) => {
    const p = 100 * (1 + 0.3 * Math.sin(i / 15));
    return { timestamp: new Date(T0 + i * DAY).toISOString().slice(0, 10), open: p, high: p, low: p, close: p, volume: 1e6 };
  });
}

describe('composite', () => {
  it('scores the weighted share of members long minus short', () => {
    const s = compositeScore([col([0.2, -0.1, 0]), col([0.3, 0.3, -0.5])], [1, 0.5]);
    expect(s.col('A')).toEqual([1, -1 / 3, -1 / 3]);
  });

  it('opens past enter, holds inside the band and closes inside exit', () => {
    const p = hysteresis(col([0.1, 0.6, 0.3, 0.1, -0.7, -0.3, 0.2, NaN, 0.9, -0.8]), 0.5, 0.2);
    expect(p.col('A')).toEqual([0, 1, 1, 0, -1, -1, 0, 0, 1, -1]);
  });

  it('with one member trades the sign of its long-short weights', async () => {
    const data = { A: bars(300) };
    const opts = { assets: ['A'], bars: data, start: '2025-01-01', end: '2025-10-28' };
    const member = await runStrategy({ strategy: 'weekly-rsi-reversion', ...opts, params: { mode: 'long-short' } });
    const entry = compositeEntry({ members: [{ entry: getStrategy('weekly-rsi-reversion'), weight: 1 }], enter: 0.5, exit: 0, cap: 1 });
    const comp = await runStrategy({ strategy: entry.id, entry, ...opts });
    const sign = (w: number) => Math.sign(Math.abs(w) < 1e-9 ? 0 : w);
    const want = member.result.targetWeights!.col('A').map(sign);
    expect(want.some((w) => w < 0)).toBe(true);
    expect(comp.result.targetWeights!.col('A')).toEqual(want);
  });

  it('sizes 1/N or by inverse vol, then caps', () => {
    const out = [0, 0, 0];
    sizeRow([1, -1, 0], null, 1, out);
    expect(out).toEqual([0.5, -0.5, 0]);
    sizeRow([1, -1, 1], [0.01, 0.02, 0], 1, out);
    expect(out).toEqual([2 / 3, -1 / 3, 0]);
    sizeRow([1, -1, 0], [0.01, 0.02, 0], 0.5, out);
    expect(out).toEqual([0.5, -1 / 3, 0]);
  });

  it('brakes linearly between the soft and hard drawdown and lets go on recovery', () => {
    const m = riskMultiplier([0, -0.1, 0, -0.1, 0.25], { ppy: 8760, ddSoft: 0.05, ddHard: 0.15 });
    expect(m[0]).toBe(1);
    expect(m[1]).toBeCloseTo(0.5);
    expect(m[3]).toBe(0);
    expect(m[4]).toBeCloseTo(1);
  });

  it('a blend of one book and an overlay with nothing set leave the book alone', async () => {
    const data = { A: bars(300), B: bars(300).map((b, i) => ({ ...b, close: b.close * (1 + 0.1 * Math.cos(i / 9)) })) };
    const opts = { assets: ['A', 'B'], bars: data, start: '2025-01-01', end: '2025-10-28' };
    const inner = compositeEntry({ members: [{ entry: getStrategy('weekly-rsi-reversion'), weight: 1 }], enter: 0.5, exit: 0, cap: 1, volBars: 20 });
    const base = await runStrategy({ strategy: inner.id, entry: inner, ...opts });
    const blend = blendEntry([{ entry: inner, weight: 1 }, { entry: inner, weight: 3 }]);
    const wrapped = overlayEntry(blend, { ppy: 365 });
    const res = await runStrategy({ strategy: wrapped.id, entry: wrapped, ...opts });
    const w = base.result.targetWeights!;
    expect(w.values.some((r) => r.some((x) => Math.abs(x) > 0))).toBe(true);
    res.result.targetWeights!.values.forEach((row, t) => row.forEach((x, j) => expect(x).toBeCloseTo(w.values[t]![j]!, 12)));
  });

  it('rejects order strategies', () => {
    expect(() => compositeEntry({ members: [{ entry: getStrategy('bracket-trend'), weight: 1 }], enter: 0.5, exit: 0, cap: 1 })).toThrow(/bracket-trend/);
  });
});
