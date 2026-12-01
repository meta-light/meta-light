import { Frame } from '../core/frame';
import type { StrategyConfig } from '../core/types';
import { openInterestFeature } from '../engine/run';
import { config, OiFlush } from './weights/oi-flush';

const H = 3_600_000;
const t0 = Date.parse('2026-12-01T00:00:00Z');
const COLS = ['BTC-USD', 'ETH-USD'];
const P = { window: 1, oiDrop: 0.05, priceDrop: 0.03, hold: 2, size: 0.5, fadeSqueezes: true };

function run(close: number[][], oi: number[][], params: object = P): Frame {
  const index = close.map((_, i) => new Date(t0 + i * H).toISOString());
  const features: Record<string, Frame> = {
    adj_close: new Frame(index, COLS, close),
    open_interest: new Frame(index, COLS, oi),
  };
  const s = new OiFlush({ ...config, instruments: COLS, params } as StrategyConfig);
  s.data = { getFeature: (name) => features[name]! };
  s.signals = s.computeSignals();
  return s.computeWeights();
}

describe('OiFlush', () => {
  it('buys a long flush and holds it `hold` bars', () => {
    const w = run(
      [[100, 10], [95, 10], [95, 10], [95, 10], [95, 10]],
      [[1000, 50], [900, 50], [900, 50], [900, 50], [900, 50]],
    );
    expect(w.values.map((r) => r[0])).toEqual([0, 0.5, 0.5, 0, 0]);
  });

  it('shorts a squeeze only with fadeSqueezes, and ignores price moves without an OI drop', () => {
    const close = [[100, 10], [105, 9]];
    const oi = [[1000, 50], [900, 50]];
    expect(run(close, oi).values[1]).toEqual([-0.5, 0]);
    expect(run(close, oi, { ...P, fadeSqueezes: false }).values[1]).toEqual([0, 0]);
  });

  it('scales down to gross 1 and reads missing OI as no signal', () => {
    const w = run([[100, 10], [90, 9]], [[1000, 50], [900, 40]], { ...P, size: 0.8 });
    expect(w.values[1]).toEqual([0.5, 0.5]);
    expect(run([[100, 10], [90, 9]], [[NaN, 50], [900, 50]]).values[1]).toEqual([0, 0]);
  });
});

describe('openInterestFeature', () => {
  it("reads the last sample at or before each bar's close and drops stale ones", () => {
    const dates = [0, 1, 2, 3, 4].map((i) => new Date(t0 + i * H).toISOString());
    const at = (h: number, m = 0) => t0 + h * H + m * 60_000;
    const f = openInterestFeature(dates, ['BTC-USD'], { 'BTC-USD': [[at(0, 7), 1], [at(1, 7), 2]] }, H);
    // Bar 0 closes 01:00 and sees 00:07; bar 1 closes 02:00 and sees 01:07; 01:07 is over 2h old by bar 3's 04:00.
    expect(f.values.map((r) => r[0])).toEqual([1, 2, 2, NaN, NaN]);
  });
});
