import { describe, expect, it } from 'vitest';
import { cityById } from '../data/stations';
import { addDays, dayMs } from '../utils/time';
import { BIN_EDGES, binLabel, binOf, Calibrator } from './calibration';
import { bucketProbs, DEFAULT_MODEL, residuals, type CityData } from './forecast-model';

const H = 3_600_000;

describe('model', () => {
  const buckets = [
    { lo: -Infinity, hi: 69 },
    { lo: 70, hi: 71 },
    { lo: 72, hi: 73 },
    { lo: 74, hi: Infinity },
  ];

  it('gives probabilities that sum to 1 and peak at the predictor', () => {
    const p = bucketProbs(buckets, { x: 72.5, floor: null }, [-1, 0, 1], 1);
    expect(p.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(Math.max(...p)).toBe(p[2]);
  });

  it('zeroes buckets below the observed floor', () => {
    const p = bucketProbs(buckets, { x: 70, floor: 72 }, [-2, 0, 2], 1);
    expect(p[0]).toBe(0);
    expect(p[1]).toBe(0);
    expect(p.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
  });

  it('only uses errors from days already settled and published at the decision time', () => {
    const date = '2026-07-20';
    const start = dayMs(addDays(date, -20));
    const times: number[] = [];
    for (let t = start; t < dayMs(addDays(date, 2)); t += H) times.push(t);
    const flat = times.map(() => 70);
    const actuals = new Map<string, number>();
    for (let k = 1; k <= 20; k++) actuals.set(addDays(date, -k), 72);
    actuals.set(addDays(date, -1), 1000);
    actuals.set(date, 1000);
    const d: CityData = {
      city: cityById('nyc'),
      venue: 'kalshi',
      forecast: { times, byLead: { 1: flat, 2: flat, 3: flat } },
      obs: [],
      actuals,
    };
    const res = residuals(d, date, 'd-1', { ...DEFAULT_MODEL, window: 10 }, new Map());
    expect(res).toHaveLength(10);
    expect(res.every((r) => r === 2)).toBe(true);
  });
});

describe('calibration', () => {
  it('bins mids by upper edge', () => {
    expect(binOf(0)).toBe(0);
    expect(binOf(0.019)).toBe(0);
    expect(binOf(0.02)).toBe(1);
    expect(binOf(0.55)).toBe(BIN_EDGES.indexOf(0.6));
    expect(binOf(1)).toBe(BIN_EDGES.length - 1);
    expect(binLabel(0)).toBe('0-0.02');
  });

  it('only uses events settled settleDays before the queried date', () => {
    const cal = new Calibrator(0, 2, 2);
    cal.observe('kalshi', 'd-1', '2025-03-01', 0.3, 1);
    cal.observe('kalshi', 'd-1', '2025-03-01', 0.3, 1);
    cal.observe('kalshi', 'd-1', '2025-03-02', 0.3, 0);
    expect(cal.prob('kalshi', 'd-1', '2025-03-02', 0.3)).toBeNull();
    expect(cal.prob('kalshi', 'd-1', '2025-03-03', 0.3)).toBe(1);
    expect(cal.prob('kalshi', 'd-1', '2025-03-04', 0.3)).toBeCloseTo(2 / 3);
    expect(cal.prob('kalshi', 'd-1', '2025-03-04', 0.5)).toBeNull();
    expect(cal.prob('polymarket', 'd-1', '2025-03-04', 0.3)).toBeNull();
  });

  it('shrinks toward the bin mean price', () => {
    const cal = new Calibrator(2, 2, 2);
    cal.observe('kalshi', 'd-1', '2025-03-01', 0.25, 1);
    cal.observe('kalshi', 'd-1', '2025-03-01', 0.25, 1);
    expect(cal.prob('kalshi', 'd-1', '2025-03-05', 0.25)).toBeCloseTo((2 + 2 * 0.25) / 4);
  });
});
