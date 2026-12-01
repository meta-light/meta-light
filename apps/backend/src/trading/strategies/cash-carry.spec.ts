import { Frame } from '../core/frame';
import type { StrategyConfig } from '../core/types';
import { carryPairs, CashCarry, config } from './weights/cash-carry';

const H = 3_600_000;
const t0 = Date.parse('2026-01-01T00:00:00Z');
const COLS = ['BTC-USD', 'spot:BTC-USDC', 'ETH-USD', 'spot:ETH-USDC'];

function run(funding: number[][], params: object, close?: number[][]): Frame {
  const index = funding.map((_, i) => new Date(t0 + i * H).toISOString());
  const px = close ?? funding.map(() => [100, 100, 10, 10]);
  const features: Record<string, Frame> = {
    adj_close: new Frame(index, COLS, px),
    funding: new Frame(index, ['BTC-USD', 'ETH-USD'], funding),
  };
  const s = new CashCarry({ ...config, instruments: COLS, params } as StrategyConfig);
  s.data = { getFeature: (name) => features[name]! };
  s.signals = s.computeSignals();
  return s.computeWeights();
}

// 1e-4 per hour is about 88% a year.
const P = { lookback: 1, entryApr: 0.5, exitApr: 0.1, gross: 1 };

describe('CashCarry', () => {
  it('pairs each perp with the spot column of the same base', () => {
    expect(carryPairs(['BTC-USD', 'ETH-USD', 'spot:BTC-USDC', 'SOL/USDC', 'SOL-USD'])).toEqual([[0, 2], [4, 3]]);
    expect(carryPairs(['BTC-USD', 'SPOT:BTC-USDC'])).toEqual([[0, 1]]);
  });

  it('longs spot and shorts the perp while funding clears entry, splitting gross across open pairs', () => {
    const w = run([[1e-4, 0], [1e-4, 1e-4]], P);
    expect(w.values[0]).toEqual([-0.5, 0.5, 0, 0]);
    expect(w.values[1]).toEqual([-0.25, 0.25, -0.25, 0.25]);
  });

  it('holds between exit and entry, and closes under exit', () => {
    const w = run([[1e-4, 0], [3e-5, 0], [5e-6, 0]], P);
    expect(w.values.map((r) => r[0])).toEqual([-0.5, -0.5, 0]);
  });

  it('stays flat on negative funding or a missing spot price', () => {
    expect(run([[-1e-4, -1e-4]], P).values[0]).toEqual([0, 0, 0, 0]);
    expect(run([[1e-4, 0]], P, [[100, NaN, 10, 10]]).values[0]).toEqual([0, 0, 0, 0]);
  });
});
