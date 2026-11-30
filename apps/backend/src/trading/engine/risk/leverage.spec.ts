import { leverageCap } from './leverage';

describe('leverageCap', () => {
  it('takes the tightest of Kelly, tier and liquidation distance', () => {
    expect(leverageCap({ kelly: 0.8, maxLeverage: 20, worstMove: 0.01, maintenance: 0.02 })).toEqual({ lev: 0.8, bound: 'kelly' });
    expect(leverageCap({ kelly: 9, maxLeverage: 3, worstMove: 0.01, maintenance: 0.02 })).toEqual({ lev: 3, bound: 'tier' });
    const liq = leverageCap({ kelly: 9, maxLeverage: 20, worstMove: 0.06, maintenance: 0.02 });
    expect(liq.bound).toBe('liquidation');
    expect(liq.lev).toBeCloseTo(1 / 0.2);
  });

  it('keeps a loss of `buffer` worst moves above maintenance', () => {
    const o = { kelly: 99, maxLeverage: 99, worstMove: 0.03, maintenance: 0.025, buffer: 4 };
    const { lev } = leverageCap(o);
    expect(1 - lev * o.buffer * o.worstMove).toBeCloseTo(lev * o.maintenance);
  });

  it('never goes negative', () => {
    expect(leverageCap({ kelly: -1, maxLeverage: 5, worstMove: 0.01, maintenance: 0.02 }).lev).toBe(0);
  });
});
