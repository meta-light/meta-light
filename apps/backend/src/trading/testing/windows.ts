import { windowStats, type WindowStats } from '../toolkit/backtest';

export const HORIZONS = { '1d': 1, '1m': 30, '6m': 182, '1y': 365 } as const;
export type Horizon = keyof typeof HORIZONS;

export function horizonStats(
  dates: readonly string[],
  nav: readonly number[],
  hold: (from: string, to: string) => number,
): Record<Horizon, WindowStats | null> {
  const out = {} as Record<Horizon, WindowStats | null>;
  for (const [h, days] of Object.entries(HORIZONS) as [Horizon, number][])
    out[h] = windowStats(dates, nav, hold, days, days === 1 ? 1 : 7);
  return out;
}
