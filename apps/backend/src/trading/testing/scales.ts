import { type Point, setPath } from './grid';

export const SCALES = [1, 0.5, 2, 4, 8, 16, 24];
const PERIOD_KEY = /^(fast|slow|signal|period|lookback|window|sma|warmup|hold|expires|every|breakout|kSmooth|dSmooth|w\d+)$|(Window|Lookback|Period)$/;

export function periodKnobs(o: unknown, prefix = ''): [string, number][] {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return [];
  return Object.entries(o).flatMap(([k, v]): [string, number][] => {
    const path = prefix + k;
    if (typeof v === 'number') return PERIOD_KEY.test(k) && Number.isInteger(v) && v > 0 ? [[path, v]] : [];
    return periodKnobs(v, `${path}.`);
  });
}

export function scaledPoints(knobs: [string, number][]): Point[] {
  return SCALES.map((s) => {
    const params: Record<string, unknown> = {};
    if (s !== 1) for (const [path, v] of knobs) setPath(params, path, Math.max(1, Math.round(v * s)));
    return { flat: { scale: s }, params };
  });
}
