import type { DataBar } from '../engine/data';
import { runStrategy } from '../engine/run';

const DAY = 86_400_000;
const T0 = Date.UTC(2025, 0, 1);

function bars(n: number): DataBar[] {
  const out: DataBar[] = [];
  for (let i = 0; i < n; i++) {
    const p = 100 * (1 + 0.3 * Math.sin(i / 15));
    out.push({ timestamp: new Date(T0 + i * DAY).toISOString().slice(0, 10), open: p, high: p, low: p, close: p, volume: 1e6 });
  }
  return out;
}

const data = { A: bars(300) };
const run = (strategy: string, mode: string, params: object = {}, assets: Record<string, DataBar[]> = data) =>
  runStrategy({
    strategy, assets: Object.keys(assets), bars: assets, params: { mode, ...params }, start: '2025-01-01', end: '2025-10-28',
  });
const targets = async (strategy: string, mode: string) =>
  (await run(strategy, mode)).result.targetWeights!.values.map((r) => r[0]!);

describe.each(['sma-daily', 'weekly-rsi-reversion'])('%s mode', (strategy) => {
  it('stays long-flat by default and goes short in long-short', async () => {
    const flat = await targets(strategy, 'long-flat');
    const ls = await targets(strategy, 'long-short');
    expect(flat.every((w) => w >= 0)).toBe(true);
    expect(ls.some((w) => w < 0)).toBe(true);
    flat.forEach((w, i) => {
      if (w > 0) expect(ls[i]).toBeCloseTo(w);
    });
  });
});

describe('top momentum long-short', () => {
  // UP rises and DOWN falls, so with topN 1 long-flat holds UP and long-short also shorts DOWN.
  const trend = (drift: number): DataBar[] =>
    bars(300).map((b, i) => {
      const p = 100 * (1 + drift) ** i;
      return { ...b, open: p, high: p, low: p, close: p };
    });
  const assets = { UP: trend(0.002), DOWN: trend(-0.002) };
  const last = async (mode: string) => {
    const w = (await run('vol-target-momentum', mode, { lookback: 20, topN: 1, cap: 1 }, assets)).result.targetWeights!;
    return w.columns.map((c) => w.values.at(-1)![w.colIndex(c)]!);
  };

  it('shorts the weakest name only in long-short', async () => {
    expect(await last('long-flat')).toEqual([1, 0]);
    expect(await last('long-short')).toEqual([0.5, -0.5]);
  });
});

describe.each(['market-sma-cross', 'stop-loss-protection', 'bracket-trend', 'market-rsi-reversion', 'limit-rsi-dip'])('%s orders mode', (strategy) => {
  const positions = async (mode: string) => {
    const { result } = await run(strategy, mode);
    return result.positions.values.map((r) => r[0]!);
  };

  it('only goes short in long-short', async () => {
    const flat = await positions('long-flat');
    const ls = await positions('long-short');
    expect(flat.every((q) => q >= 0)).toBe(true);
    expect(flat.some((q) => q > 0)).toBe(true);
    expect(ls.some((q) => q < 0)).toBe(true);
  });
});
