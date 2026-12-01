import type { StrategyConfig } from '../core/types';
import { Backtester } from '../engine/backtester';
import { BarData } from '../engine/data';
import { ZeroCommission } from '../engine/execution/commission';
import { NoSlippage } from '../engine/execution/slippage';
import { config, findSweep, LiquiditySweepReversal } from './orders/liquidity-sweep';

type Row = [open: number, high: number, low: number, close: number];
const hist = (rows: Row[]) => ({
  open: rows.map((r) => r[0]),
  high: rows.map((r) => r[1]),
  low: rows.map((r) => r[2]),
  close: rows.map((r) => r[3]),
});
const flat: Row = [100, 101, 99, 100];
const P = { swingLookback: 3, snapbackBars: 2, reclaim: 'level' as const };

describe('findSweep', () => {
  it('finds a long when a wick takes out the swing low and closes back above it', () => {
    expect(findSweep(hist([flat, flat, flat, [100, 100, 97, 99.5]]), P)).toEqual({ long: true, stop: 97 });
  });

  it('allows the reclaim a few bars after the sweep, stop at the lowest low since', () => {
    const rows: Row[] = [flat, flat, flat, [100, 100, 97, 98], [98, 98.5, 96.5, 98], [98, 100, 98, 99.5]];
    expect(findSweep(hist(rows), P)).toEqual({ long: true, stop: 96.5 });
  });

  it('only fires on the first reclaim close', () => {
    const rows: Row[] = [flat, flat, flat, [100, 100, 97, 99.5], [99.5, 100, 99.2, 99.6]];
    expect(findSweep(hist(rows), P)).toBeNull();
  });

  it('sweep-open needs the close back above the sweep bar open', () => {
    const rows: Row[] = [flat, flat, flat, [100, 100, 97, 99.5]];
    expect(findSweep(hist(rows), { ...P, reclaim: 'sweep-open' })).toBeNull();
    rows.push([99.5, 100.5, 99.4, 100.2]);
    expect(findSweep(hist(rows), { ...P, reclaim: 'sweep-open' })).toEqual({ long: true, stop: 97 });
  });

  it('mirrors for a short', () => {
    expect(findSweep(hist([flat, flat, flat, [100, 103, 100, 100.5]]), P)).toEqual({ long: false, stop: 103 });
  });

  it('ignores a break that is not reclaimed', () => {
    expect(findSweep(hist([flat, flat, flat, [100, 100, 97, 98]]), P)).toBeNull();
  });
});

describe('LiquiditySweepReversal', () => {
  const run = (rows: Row[], params: object) => {
    const t0 = Date.parse('2026-01-05T13:30:00Z');
    const bars = rows.map(([open, high, low, close], i) => ({
      timestamp: new Date(t0 + i * 300_000).toISOString(), open, high, low, close, volume: 1e9,
    }));
    const cfg = { ...config, instruments: ['A'], benchmarkSymbol: 'A', initialCapital: 10_000, params } as StrategyConfig;
    return new Backtester(new LiquiditySweepReversal(cfg), new BarData({ A: bars }), {
      commission: new ZeroCommission(), slippage: new NoSlippage(), riskModel: null,
    }).run();
  };
  const base = { swingLookback: 3, snapbackBars: 2, stopBuffer: 0, targetR: 1, maxBars: null, mode: 'long-short' };
  const sweep: Row[] = [flat, flat, flat, [100, 100, 97, 99.5], [99.5, 100, 99, 99.8]];

  it('enters long at the next open and exits at the 1R target', () => {
    const r = run([...sweep, [99.8, 102.5, 99.5, 102]], base);
    expect(r.fills[0]?.side).toBe('buy');
    expect(r.fills.map((f) => f.fillPrice)).toEqual([99.5, 102]);
  });

  it('exits at the stop under the wick', () => {
    const r = run([...sweep, [99, 99, 96, 96.5]], base);
    expect(r.fills.map((f) => f.fillPrice)).toEqual([99.5, 97]);
  });

  it('closes after maxBars', () => {
    const r = run([...sweep, flat, flat, flat], { ...base, targetR: 10, maxBars: 2 });
    expect(r.fills).toHaveLength(2);
    expect(r.positions.values.at(-1)).toEqual([0]);
  });

  it('placebo enters without a sweep, with the same bracket construction', () => {
    const quiet: Row[] = [flat, flat, flat, flat, flat];
    expect(run(quiet, base).fills).toHaveLength(0);
    const r = run(quiet, { ...base, mode: 'long-flat', placebo: { rate: 1, seed: 1 } });
    expect(r.fills[0]?.side).toBe('buy');
  });

  it('skips sweeps outside the session', () => {
    expect(run([...sweep, flat], { ...base, session: { start: 0, end: 60 } }).fills).toHaveLength(0);
  });
});
