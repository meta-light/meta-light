import { describe, expect, it } from 'vitest';
import type { Bucket, ForecastView } from '../../toolkit/weather-events';
import { addDays } from '../../utils/time';
import { bestFit, DEFAULT_FILTERS, DEFAULT_FIT, filteredOrders, FIT_GRID, fitProbs, type Sample } from './v2';

describe('strategies v2', () => {
  const loss = (best: number) => FIT_GRID.map((_, g) => (g === best ? 0.5 : 1));

  it('fits only on samples settled settleDays before the date, else the default', () => {
    const samples: Sample[] = Array.from({ length: 30 }, (_, i) => ({ date: addDays('2026-01-01', i), loss: loss(2) }));
    expect(bestFit(samples, '2026-01-10', 60, 20, 2)).toEqual(DEFAULT_FIT);
    expect(bestFit(samples, '2026-02-01', 60, 20, 2)).toEqual(FIT_GRID[2]);
  });

  it('narrows the distribution when the scale shrinks', () => {
    const buckets = [{ lo: -Infinity, hi: 59 }, { lo: 60, hi: 61 }, { lo: 62, hi: Infinity }];
    const res = [-4, -2, 0, 2, 4];
    const wide = fitProbs(buckets, { x: 60.5, floor: null }, res, DEFAULT_FIT);
    const narrow = fitProbs(buckets, { x: 60.5, floor: null }, res, { scale: 0.6, bandwidth: 0.5 });
    expect(narrow[1]!).toBeGreaterThan(wide[1]!);
  });

  it('never buys a side priced under minPrice and skips big model-market gaps', () => {
    const b = (label: string): Bucket => ({ id: label, label, lo: 0, hi: 0, result: 0, quotes: [] });
    const buckets = [b('cheap'), b('gap'), b('ok')];
    const prices: Record<string, number> = { 'cheap|yes': 0.05, 'cheap|no': 0.95, 'gap|yes': 0.3, 'gap|no': 0.7, 'ok|yes': 0.3, 'ok|no': 0.7 };
    const v = { event: { outcomes: buckets }, price: (x: Bucket, s: string) => prices[`${x.label}|${s}`]!, feePer: () => 0 } as unknown as ForecastView;
    const f = { ...DEFAULT_FILTERS, maxPerEvent: 5 };
    const orders = filteredOrders(v, 0, [0.4, 0.9, 0.45], [0.3, 0.3, 0.3], f);
    expect(orders.map((o) => `${o.outcome.label}|${o.side}`)).toEqual(['ok|yes']);
  });
});
