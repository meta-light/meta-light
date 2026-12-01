import { OrdersStrategy } from '../core/strategy';
import type { Bar, StrategyConfig } from '../core/types';
import { Backtester } from './backtester';
import { BarData } from './data';
import { ZeroCommission } from './execution/commission';
import { NoSlippage } from './execution/slippage';

/** Buys 10x NAV whenever flat, so a run that keeps going after liquidation would show re-entry. */
class TenX extends OrdersStrategy {
  computeOrders(_date: string, bars: Record<string, Bar>, positions: Record<string, number>, nav: number): void {
    const quantity = Math.round((10 * nav) / bars.A!.close);
    if (positions.A || this.hasPending('A') || !quantity) return;
    this.submit({ instrument: 'A', side: 'buy', quantity, orderType: 'market' });
  }
}

const run = (rows: [open: number, low: number][], liquidation = true) => {
  const bars = rows.map(([open, low], i) => ({
    timestamp: `2024-01-0${i + 1}`, open, high: Math.max(open, 100), low, close: 100, volume: 1e9,
  }));
  const config = {
    strategyName: 'tenx', initialCapital: 1000, instruments: ['A'], backtestPeriod: { start: '2024-01-01', end: '2024-01-09' },
    benchmarkSymbol: 'A', benchmarkName: 'A', source: 'test', executionMode: 'orders', indicators: [],
  } as StrategyConfig;
  return new Backtester(new TenX(config), new BarData({ A: bars }), {
    commission: new ZeroCommission(), slippage: new NoSlippage(), riskModel: null,
    ...(liquidation && { liquidation: { maintenance: () => 0.025 } }),
  }).run();
};

describe('order-mode liquidation', () => {
  it('leaves a run alone that never touches maintenance', () => {
    const r = run([[100, 100], [100, 100], [100, 95], [100, 100]]);
    expect(r.warnings.some((w) => w.startsWith('liquidated'))).toBe(false);
    expect(r.nav.at(-1)).toBeCloseTo(1000);
  });

  it('closes at the threshold when the low crosses it, then stays flat and rejects new orders', () => {
    const r = run([[100, 100], [100, 100], [100, 90], [100, 100], [100, 100]]);
    expect(r.warnings).toContain('liquidated on 2024-01-03; flat after');
    expect(r.returns[2]).toBeCloseTo(-0.75);
    expect(r.nav.slice(3)).toEqual([r.nav[2], r.nav[2]]);
    expect(r.positions.values.at(-1)).toEqual([0]);
    expect(r.fills.at(-1)?.fillPrice).toBeCloseTo(92.5);
  });

  it('closes at the open on a gap through bankruptcy, keeping a sliver of NAV', () => {
    const r = run([[100, 100], [100, 100], [85, 85], [100, 100]]);
    expect(r.fills.at(-1)?.fillPrice).toBe(85);
    expect(r.returns[2]).toBeCloseTo(-1);
    expect(r.nav[2]).toBeGreaterThan(0);
  });

  it('is off without the option', () => {
    const r = run([[100, 100], [100, 100], [100, 90], [100, 100]], false);
    expect(r.fills.length).toBe(1);
    expect(r.nav.at(-1)).toBeCloseTo(1000);
  });
});
