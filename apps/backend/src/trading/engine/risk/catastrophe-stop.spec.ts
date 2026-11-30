import { Frame } from '../../core/frame';
import { applyCatastropheStop } from './catastrophe-stop';

const f = (xs: number[]) => new Frame(xs.map((_, i) => String(i)), ['A'], xs.map((x) => [x]));
const rets = (w: number[], close: number[]) => w.map((x, i) => (i ? x * (close[i]! / close[i - 1]! - 1) : 0));

// ATR over 3 bars is 2 (high - low on a flat close), so a 6 ATR stop sits 12 from a 100 entry.
function run(w: number[], bar5: { open: number; low: number; high?: number; close: number }) {
  const close = [100, 100, 100, 100, 100, bar5.close, 95, 95];
  const open = close.map((c, i) => (i === 5 ? bar5.open : c));
  const low = close.map((c, i) => (i === 5 ? bar5.low : c - 1));
  const high = close.map((c, i) => (i === 5 ? (bar5.high ?? Math.max(bar5.open, bar5.close)) : c + 1));
  const actual = w.map((_, i) => w[i + 1] ?? w[i]!);
  return applyCatastropheStop({
    returnWeights: f(w), actualWeights: f(actual), portfolioReturns: rets(w, close), rebalanceFlags: w.map(() => false),
    open: f(open), high: f(high), low: f(low), close: f(close), stop: { atrMultiple: 6, atrBars: 3 },
  });
}

describe('catastrophe stop', () => {
  const long = [0, 0, 0, 1, 1, 1, 1, 1];

  it('exits at the open when a bar gaps through the stop, then stays flat while the signal holds', () => {
    const r = run(long, { open: 85, low: 84, close: 90 });
    expect(r.hits).toEqual([{ at: 5, instrument: 'A' }]);
    expect(r.portfolioReturns[5]).toBeCloseTo(-0.15);
    expect(r.portfolioReturns.slice(6)).toEqual([0, 0]);
    expect(r.actualWeights.col('A').slice(5)).toEqual([0, 0, 0]);
    expect(r.rebalanceFlags[5]).toBe(true);
  });

  it('exits at the stop when the low touches it intrabar', () => {
    expect(run(long, { open: 95, low: 87, close: 90 }).portfolioReturns[5]).toBeCloseTo(-0.12);
  });

  it('never fires inside the band', () => {
    const r = run(long, { open: 95, low: 88.5, close: 90 });
    expect(r.hits).toEqual([]);
    expect(r.portfolioReturns).toEqual(rets(long, [100, 100, 100, 100, 100, 90, 95, 95]));
    expect(r.actualWeights.col('A')).toEqual([0, 0, 1, 1, 1, 1, 1, 1]);
    expect(r.rebalanceFlags.every((x) => !x)).toBe(true);
  });

  it('mirrors for shorts', () => {
    const short = long.map((x) => -x);
    expect(run(short, { open: 115, low: 95, high: 116, close: 110 }).portfolioReturns[5]).toBeCloseTo(-0.15);
    expect(run(short, { open: 105, low: 95, high: 111.5, close: 110 }).hits).toEqual([]);
  });

  it('re-enters with a fresh stop once the signal leaves that side', () => {
    const r = run([0, 0, 0, 1, 1, 1, 0, 1], { open: 85, low: 84, close: 90 });
    expect(r.actualWeights.col('A').slice(5)).toEqual([0, 1, 1]);
    expect(r.portfolioReturns[7]).toBeCloseTo(0);
    expect(r.returnWeights.col('A').slice(5)).toEqual([1, 0, 1]);
  });
});
