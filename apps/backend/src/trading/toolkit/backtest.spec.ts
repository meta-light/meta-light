import { describe, expect, it } from 'vitest';
import { perpFunding, sliceFrom, summarize, windowStats } from './backtest';

const days = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => new Date(Date.UTC(2024, 0, 1) + i * 86_400_000).toISOString().slice(0, 10));

describe('windowStats', () => {
  it('scores full rolling windows counted back from the last bar', () => {
    const dates = days(22);
    const nav = dates.map((_, i) => 100 * 1.01 ** i);
    const s = windowStats(dates, nav, () => 0, 7, 7)!;
    expect(s.windows).toBe(3);
    expect(s.median).toBeCloseTo(1.01 ** 7 - 1, 10);
    expect(s.up).toBe(1);
    expect(s.beatHold).toBe(1);
    expect(s.last).toBeCloseTo(1.01 ** 7 - 1, 10);
  });

  it('compares each window to buy and hold over the same dates', () => {
    const dates = days(15);
    const nav = dates.map(() => 100);
    const hold = (from: string, to: string): number => (to > '2024-01-10' && from < '2024-01-10' ? 0.05 : -0.05);
    const s = windowStats(dates, nav, hold, 7, 7)!;
    expect(s.windows).toBe(2);
    expect(s.beatHold).toBe(0.5);
    expect(s.lastHold).toBe(0.05);
  });

  it('returns null when history is shorter than the horizon', () => {
    expect(windowStats(days(30), Array(30).fill(1), () => 0, 91)).toBeNull();
  });
});

describe('perpFunding', () => {
  const pairs = async () => [{ name: 'BTC', base: 'BTC', quote: 'USDC', market: 'perp' as const, delisted: false }];
  const rates: [number, number][] = [[0, 0.0001]];

  it('fetches funding for an asset with a Hyperliquid perp', async () => {
    const warnings: string[] = [];
    expect(await perpFunding(warnings, async () => rates, pairs as never)('BTC-USD', 0, 1)).toEqual(rates);
    expect(warnings).toEqual([]);
  });

  it('charges none and warns for an asset Hyperliquid does not list', async () => {
    const warnings: string[] = [];
    expect(await perpFunding(warnings, async () => rates, pairs as never)('PEPE-USD', 0, 1)).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/^PEPE-USD pays no funding/)]);
  });
});

describe('summarize', () => {
  const dates = days(3);
  const result = {
    mode: 'weights_fast' as const,
    dates,
    nav: [1000, 1010, 1005],
    fills: [],
    weights: { values: [[1], [1], [1]] },
    transactionCosts: [2, 0, 0],
    funding: [0, 3, -1],
    warnings: [],
  };

  it('reports funding P&L apart from costs, negative when paid', () => {
    const s = summarize('x', ['BTC-USD'], '1d', result, () => undefined, []);
    expect(s.costs).toBeCloseTo(0.002);
    expect(s.funding).toBeCloseTo(-0.002);
  });

  it('keeps only the funding from the slice start', () => {
    const s = summarize('x', ['BTC-USD'], '1d', sliceFrom(result, dates[1]!)!, () => undefined, []);
    expect(s.funding).toBeCloseTo(-2 / 1010);
  });
});
