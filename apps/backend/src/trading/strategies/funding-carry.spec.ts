import { Frame } from '../core/frame';
import type { StrategyConfig } from '../core/types';
import { config, FundingCarry, trailingMean } from './weights/funding-carry';

const H = 3_600_000;
const t0 = Date.parse('2026-01-01T00:00:00Z');
const hours = (n: number) => Array.from({ length: n }, (_, i) => new Date(t0 + i * H).toISOString());

function carry(rates: number[][], params: object, close?: number[][]): Frame {
  const index = hours(rates.length);
  const columns = ['A', 'B', 'C', 'D'].slice(0, rates[0]!.length);
  const features: Record<string, Frame> = {
    adj_close: new Frame(index, columns, close ?? rates.map((r) => r.map(() => 100))),
    funding: new Frame(index, columns, rates),
  };
  const s = new FundingCarry({ ...config, instruments: columns, params } as StrategyConfig);
  s.data = { getFeature: (name) => features[name] ?? (() => { throw new Error(`Unknown feature ${name}`); })() };
  s.signals = s.computeSignals();
  return s.computeWeights();
}

const P = { lookback: 2, every: 1, perSide: 1, minSpreadApr: 0 };

describe('funding carry', () => {
  it('averages the trailing window and stays NaN until it holds no NaN', () => {
    const f = new Frame(['a', 'b', 'c', 'd'], ['X'], [[NaN], [1], [3], [5]]);
    expect(trailingMean(f, 2).col('X')).toEqual([NaN, NaN, 2, 4]);
  });

  it('shorts the highest trailing funding and longs the lowest, half the book each side', () => {
    const w = carry(Array.from({ length: 4 }, () => [1e-5, 3e-5, 2e-5, 9e-5]), P);
    expect(w.values[0]).toEqual([0, 0, 0, 0]);
    expect(w.values[3]).toEqual([0.5, 0, 0, -0.5]);
  });

  it('ranks only every `every` bars and holds in between', () => {
    const rates = Array.from({ length: 8 }, (_, i) => (i < 2 ? [1e-5, 9e-5] : [9e-5, 1e-5]));
    const one = { ...P, lookback: 1 };
    expect(carry(rates, { ...one, every: 4 }).col('A')).toEqual([0.5, 0.5, 0.5, 0.5, -0.5, -0.5, -0.5, -0.5]);
    expect(carry(rates, one).col('A')).toEqual([0.5, 0.5, -0.5, -0.5, -0.5, -0.5, -0.5, -0.5]);
  });

  it('stays flat when the spread is no more than minSpreadApr', () => {
    const rates = Array.from({ length: 4 }, () => [1e-5, 2e-5]);
    const apr = 1e-5 * 24 * 365;
    expect(carry(rates, { ...P, minSpreadApr: apr * 1.01 }).values[3]).toEqual([0, 0]);
    expect(carry(rates, { ...P, minSpreadApr: apr * 0.99 }).values[3]).toEqual([0.5, -0.5]);
  });

  it('leaves out names without full funding history or a price, and trades fewer per side when short of names', () => {
    const rates = Array.from({ length: 4 }, (_, i) => [1e-5, i < 2 ? NaN : 5e-5, 3e-5, 9e-5]);
    const close = rates.map(() => [100, 100, 100, NaN]);
    const w = carry(rates, { ...P, perSide: 2 }, close);
    expect(w.values[2]).toEqual([0.5, 0, -0.5, 0]);
    expect(w.values[3]).toEqual([0.5, -0.5, 0, 0]);
  });

  it('fails without the funding feature', () => {
    const s = new FundingCarry(config);
    s.data = { getFeature: (name) => { throw new Error(`Unknown feature ${name}`); } };
    expect(() => s.computeSignals()).toThrow('Unknown feature');
  });
});
