import { edgePerExposure, skipCostlyFunding } from './funding-skip';

describe('funding skip', () => {
  it('drops the side paying more trailing funding than the edge, keeps the side receiving it', () => {
    const funding = [0.001, 0.001, 0.001, 0.001];
    expect(Array.from(skipCostlyFunding([1, 1, -1, 0], funding, 0.0005, 2))).toEqual([0, 0, -1, 0]);
    expect(Array.from(skipCostlyFunding([1, 1, 1, 1], funding, 0.002, 2))).toEqual([1, 1, 1, 1]);
  });

  it('measures the edge per unit of gross exposure, one bar lagged', () => {
    const target = [0.5, -0.5, 0.5, -0.5];
    const ret = [0, 0, 0.02, -0.02];
    expect(edgePerExposure(target, ret, 2, 0, 2)).toBeCloseTo(0.02);
  });
});
