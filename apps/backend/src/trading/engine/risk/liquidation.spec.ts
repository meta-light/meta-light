import { Frame } from '../../core/frame';
import { applyLiquidation, maintenanceRate } from './liquidation';

const f = (xs: number[]) => new Frame(xs.map((_, i) => String(i)), ['A'], xs.map((x) => [x]));

describe('liquidation', () => {
  const tiers = [{ notionalFrom: 0, notionalTo: 1e6, maxLeverage: 20 }, { notionalFrom: 1e6, notionalTo: null, maxLeverage: 10 }];

  it('reads maintenance as half the initial margin at the notional tier', () => {
    expect(maintenanceRate(tiers, 5e5)).toBeCloseTo(0.025);
    expect(maintenanceRate(tiers, 2e6)).toBeCloseTo(0.05);
  });

  const base = (low: number[], open: number[]) => {
    const close = f([100, 100, 100, 100]);
    const w = f([10, 10, 10, 10]);
    return applyLiquidation({
      returnWeights: w, actualWeights: w, portfolioReturns: [0, 0, 0, 0], rebalanceFlags: [true, false, false, false],
      open: f(open), high: close, low: f(low), close, maintenance: () => 0.025,
    });
  };

  it('leaves a run alone that never touches maintenance', () => {
    const r = base([100, 95, 95, 95], [100, 100, 100, 100]);
    expect(r.at).toBeNull();
  });

  it('closes at the threshold when an intrabar low crosses it, then stays flat', () => {
    const r = base([100, 100, 90, 100], [100, 100, 100, 100]);
    expect(r.at).toBe(2);
    expect(r.portfolioReturns[2]).toBeCloseTo(-0.75);
    expect(r.portfolioReturns[3]).toBe(0);
    expect(r.actualWeights.values[2]).toEqual([0]);
    expect(r.rebalanceFlags[2]).toBe(true);
  });

  it('closes at the open on a gap through the threshold, never below zero', () => {
    expect(base([100, 85, 85, 85], [100, 85, 85, 85]).portfolioReturns[1]).toBeCloseTo(-1 + 1e-9);
    expect(base([100, 90, 90, 90], [100, 90.5, 90, 90]).portfolioReturns[1]).toBeCloseTo(-0.95);
  });
});
