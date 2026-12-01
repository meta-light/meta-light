import { Frame } from '../../core/frame';
import { bandHold, RebalanceEngine } from './rebalance';

describe('bandHold', () => {
  it('keeps a weight inside the band and trades one outside it', () => {
    expect(bandHold(0.55, 0.5, 0.2)).toBe(0.55);
    expect(bandHold(0.61, 0.5, 0.2)).toBe(0.5);
    expect(bandHold(-0.45, -0.5, 0.2)).toBe(-0.45);
  });

  it('trades when the target flips side or goes flat', () => {
    expect(bandHold(0.5, -0.5, 10)).toBe(-0.5);
    expect(bandHold(0.01, 0, 10)).toBe(0);
  });

  it('band 0 always trades to target', () => {
    expect(bandHold(0.5000001, 0.5, 0)).toBe(0.5);
  });
});

describe('relative drift band in the weights path', () => {
  const dates = ['2024-01-01', '2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05'];
  const target = new Frame(dates, ['A', 'B'], dates.map(() => [0.5, 0.5]));
  // A +10% leaves it about 5% over target (inside the band); a further +60% leaves it about 28% over.
  const returns = new Frame(dates, ['A', 'B'], [[0, 0], [0.1, 0], [0, 0], [0.6, 0], [0, 0]]);
  const flags = (policy: ConstructorParameters<typeof RebalanceEngine>[0]) =>
    new RebalanceEngine(policy, { warnUnsupported: false }).run(target, returns).rebalanceFlags;

  it('rebalances only after a weight leaves the band', () => {
    const f = flags({ frequency: null, driftThreshold: 0.2, driftType: 'relative' });
    expect(f.slice(1, 4)).toEqual([false, false, false]);
    expect(f[4]).toBe(true);
  });

  it('a wide band never trades after the first bar', () => {
    expect(flags({ frequency: null, driftThreshold: 1, driftType: 'relative' }).slice(1).some(Boolean)).toBe(false);
  });
});
