import { describe, expect, it } from 'vitest';
import { Frame } from '../../core/frame';
import { AssetLeverageCap } from './max-leverage';

describe('AssetLeverageCap', () => {
  it('clips longs and shorts to each asset max and leaves unlisted assets alone', () => {
    const w = new Frame(['d1', 'd2'], ['BTC', 'ETH', 'DOGE'], [
      [5, -4, 9],
      [1, 2.5, NaN],
    ]);
    const out = new AssetLeverageCap({ BTC: 3, ETH: 2 }).adjust(w);
    expect(out.values).toEqual([
      [3, -2, 9],
      [1, 2, NaN],
    ]);
    expect(w.values[0]).toEqual([5, -4, 9]);
  });
});
