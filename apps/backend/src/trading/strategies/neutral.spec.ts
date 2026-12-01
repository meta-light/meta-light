import { Frame } from '../core/frame';
import type { StrategyConfig } from '../core/types';
import { carryConfig, FundingCarryNeutral, momentumConfig, neutralRow, XSMomentumNeutral } from './weights/neutral';

const H = 3_600_000;
const t0 = Date.parse('2026-01-01T00:00:00Z');
const hours = (n: number) => Array.from({ length: n }, (_, i) => new Date(t0 + i * H).toISOString());
const COLS = ['A', 'B', 'C', 'D'];

function run(
  Cls: typeof XSMomentumNeutral | typeof FundingCarryNeutral,
  close: number[][],
  params: object,
  extra: { volume?: number[][]; funding?: number[][] } = {},
): Frame {
  const index = hours(close.length);
  const columns = COLS.slice(0, close[0]!.length);
  const frame = (v: number[][]) => new Frame(index, columns, v);
  const features: Record<string, Frame> = {
    adj_close: frame(close),
    volume: frame(extra.volume ?? close.map((r) => r.map(() => 1e6))),
    ...(extra.funding && { funding: frame(extra.funding) }),
  };
  const base = Cls === FundingCarryNeutral ? carryConfig : momentumConfig;
  const s = new Cls({ ...base, instruments: columns, params } as StrategyConfig);
  s.data = { getFeature: (name) => features[name] ?? (() => { throw new Error(`Unknown feature ${name}`); })() };
  s.signals = s.computeSignals();
  return s.computeWeights();
}

const P = { lookback: 1, every: 1, perSide: 1, sizing: 'dollar', riskLookback: 1, minDollarVolume: 0, benchmark: 'A' };

describe('neutralRow', () => {
  const risk = { vol: [1, 2, NaN, 1], beta: [0.5, 0.5, NaN, 1.5] };

  it('dollar: half the book each side, equal within it', () => {
    expect(neutralRow(4, [0, 1], [3], 'dollar', risk)).toEqual([0.25, 0.25, 0, -0.5]);
  });

  it('vol: each name ∝ 1/vol, gross 1', () => {
    expect(neutralRow(4, [0, 1], [3], 'vol', risk)).toEqual([0.4, 0.2, 0, -0.4]);
  });

  it('beta: sides scaled so the book nets to zero beta', () => {
    const w = neutralRow(4, [0, 1], [3], 'beta', risk);
    expect(w).toEqual([0.375, 0.375, 0, -0.25]);
    expect(w.reduce((s, x, j) => s + x * (risk.beta[j] || 0), 0)).toBeCloseTo(0);
  });

  it('beta: flat when a side has no positive beta, or a side has no usable name', () => {
    expect(neutralRow(4, [0], [3], 'beta', { vol: risk.vol, beta: [0.5, 0, 0, -1] })).toEqual([0, 0, 0, 0]);
    expect(neutralRow(4, [0], [2], 'beta', risk)).toEqual([0, 0, 0, 0]);
  });
});

describe('neutral long-short strategies', () => {
  const close = [
    [100, 100, 100, 100],
    [101, 102, 99, 110],
  ];

  it('momentum longs the best return and shorts the worst', () => {
    expect(run(XSMomentumNeutral, close, P).values[1]).toEqual([0, 0, -0.5, 0.5]);
  });

  it('skips names under the liquidity floor', () => {
    const volume = close.map(() => [100, 100, 100, 1]);
    const w = run(XSMomentumNeutral, close, { ...P, minDollarVolume: 1e3 }, { volume });
    expect(w.values[1]).toEqual([0, 0.5, -0.5, 0]);
  });

  it('ranks only every `every` bars and holds in between', () => {
    const px = [...close, [101, 102, 98, 120], [130, 102, 99, 90]];
    const w = run(XSMomentumNeutral, px, { ...P, every: 2 });
    expect(w.values[1]).toEqual([0, 0, 0, 0]);
    expect(w.values[3]).toEqual(w.values[2]);
    expect(w.values[2]).toEqual([0, 0, -0.5, 0.5]);
  });

  it('needs the benchmark in the run for beta sizing', () => {
    expect(() => run(XSMomentumNeutral, close, { ...P, sizing: 'beta', benchmark: 'BTC-USD' })).toThrow(/BTC-USD/);
  });

  it('carry shorts the highest funding, longs the lowest, and goes flat under the spread floor', () => {
    const flat = close.map(() => [100, 100, 100, 100]);
    const funding = flat.map(() => [1e-5, 3e-5, 2e-5, 9e-5]);
    const p = { ...P, minSpreadApr: 0 };
    expect(run(FundingCarryNeutral, flat, p, { funding }).values[1]).toEqual([0.5, 0, 0, -0.5]);
    expect(run(FundingCarryNeutral, flat, { ...p, minSpreadApr: 1 }, { funding }).values[1]).toEqual([0, 0, 0, 0]);
  });
});

describe('registry', () => {
  it('flags the strategies that read funding, so paper skips them', async () => {
    const { REGISTRY } = await import('../engine/registry');
    const flagged = [...REGISTRY.values()].filter((e) => e.needsFunding).map((e) => e.id);
    expect(flagged.sort()).toEqual(['cash-carry', 'funding-carry', 'funding-carry-neutral']);
  });
});
