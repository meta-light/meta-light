import { applyStops, excursions, type StopBars } from './stops';

const bars = (close: number[], low = close, high = close, open = close): StopBars => ({ open, high, low, close, atr: close.map(() => 1) });

describe('applyStops', () => {
  it('flattens on a close past the stop and stays flat until the signal leaves that side', () => {
    const b = bars([100, 100, 98, 97, 97, 97, 97]);
    const r = applyStops([1, 1, 1, 1, 0, -1, -1], b, { stop: 1.5 });
    expect(Array.from(r.weights)).toEqual([1, 1, 0, 0, 0, -1, -1]);
    expect(r.exit[2]).toBe(98);
  });

  it('takes the target, and keeps the entry while the position only resizes', () => {
    const r = applyStops([0.5, 1, 1, 1], bars([100, 101, 102, 103]), { target: 2 });
    expect(Array.from(r.weights)).toEqual([0.5, 1, 0, 0]);
  });

  it('fills intrabar at the level, at the open on a gap, stop first', () => {
    const close = [100, 100, 100];
    expect(applyStops([1, 1, 1], bars(close, [100, 97, 100]), { stop: 2 }, 'intrabar').exit[1]).toBe(98);
    expect(applyStops([1, 1, 1], bars(close, [100, 95, 100], close, [100, 96, 100]), { stop: 2 }, 'intrabar').exit[1]).toBe(96);
    expect(applyStops([1, 1, 1], bars(close, [100, 97, 100], [100, 104, 100]), { stop: 2, target: 3 }, 'intrabar').exit[1]).toBe(98);
    expect(applyStops([-1, -1, -1], bars(close, close, [100, 103, 100]), { stop: 2 }, 'intrabar').exit[1]).toBe(102);
  });

  it('leaves the targets alone without a rule', () => {
    const t = [1, -1, 0, 1];
    expect(Array.from(applyStops(t, bars([100, 90, 120, 80]), {}).weights)).toEqual(t);
  });
});

describe('excursions', () => {
  it('measures each trade in entry ATR, favourable positive', () => {
    const b = bars([100, 100, 101, 100, 98], [100, 99, 100, 99, 97], [100, 102, 103, 100, 101]);
    expect(excursions([1, 1, 1, -1, 0], b)).toEqual([{ mfe: 3, mae: 1, ret: 0 }, { mfe: 3, mae: 1, ret: 2 }]);
  });
});
