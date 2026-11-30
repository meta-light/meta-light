import { Frame } from '../core/frame';
import { toMs } from './metrics/series';

const DAY = 86_400_000;

export type DailyBar = readonly [time: number, close: number, volume: number];

export interface UniverseRule {
  top: number;
  lookbackDays: number;
  minAgeDays: number;
  every: 'month' | 'week' | 'day';
  exclude?: readonly string[];
}

export interface Membership {
  from: string;
  members: string[];
}

export const DEFAULT_UNIVERSE: UniverseRule = { top: 20, lookbackDays: 30, minAgeDays: 90, every: 'month', exclude: [] };

function rebalanceDays(startMs: number, endMs: number, every: UniverseRule['every']): number[] {
  const first = Math.floor(startMs / DAY) * DAY;
  const out = [first];
  for (let t = first + DAY; t < endMs; t += DAY) {
    const d = new Date(t);
    if (every === 'day' || (every === 'week' && d.getUTCDay() === 1) || (every === 'month' && d.getUTCDate() === 1))
      out.push(t);
  }
  return out;
}

/**
 * The top `rule.top` assets by notional volume (volume × close) over the `lookbackDays` daily bars that
 * closed before each rebalance day, so membership uses only what was known then. An asset must have a
 * daily bar from `minAgeDays` before and one closing in the last two days, which drops delisted assets once
 * they stop trading.
 */
export function rankUniverse(
  daily: Readonly<Record<string, readonly DailyBar[]>>,
  rule: UniverseRule,
  startMs: number,
  endMs: number,
): Membership[] {
  const exclude = new Set((rule.exclude ?? []).map((a) => a.toUpperCase()));
  const assets = Object.keys(daily).filter((a) => !exclude.has(a.toUpperCase()));
  return rebalanceDays(startMs, endMs, rule.every).map((at) => {
    const scored: [string, number][] = [];
    for (const asset of assets) {
      const bars = daily[asset]!;
      if (!bars.length || bars[0]![0] > at - rule.minAgeDays * DAY) continue;
      let notional = 0;
      let recent = false;
      for (const [t, close, volume] of bars) {
        if (t + DAY > at) break;
        if (t + DAY >= at - DAY) recent = true;
        if (t >= at - rule.lookbackDays * DAY && Number.isFinite(close * volume)) notional += close * volume;
      }
      if (recent && notional > 0) scored.push([asset, notional]);
    }
    scored.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return { from: new Date(at).toISOString().slice(0, 10), members: scored.slice(0, rule.top).map(([a]) => a) };
  });
}

export function universeAssets(schedule: readonly Membership[]): string[] {
  return [...new Set(schedule.flatMap((m) => m.members))];
}

/**
 * 1 where an instrument is a member on that bar and has a close on it and on the next bar, else 0. A weight
 * set on a bar is held over the next one, so a position can't be opened into a bar that does not exist.
 * Knowing the last bar one bar early stands in for Hyperliquid's delisting notice.
 */
export function membershipMask(schedule: readonly Membership[], close: Frame): Frame {
  const sorted = [...schedule].sort((a, b) => a.from.localeCompare(b.from));
  const starts = sorted.map((m) => toMs(m.from));
  const sets = sorted.map((m) => new Set(m.members));
  let k = -1;
  const values = close.index.map((date, r) => {
    const t = toMs(date);
    while (k + 1 < starts.length && starts[k + 1]! <= t) k++;
    const members = k >= 0 ? sets[k]! : null;
    return close.columns.map((inst, c) => {
      if (!members?.has(inst)) return 0;
      const now = close.values[r]![c]!;
      const next = r + 1 < close.index.length ? close.values[r + 1]![c]! : now;
      return Number.isFinite(now) && Number.isFinite(next) ? 1 : 0;
    });
  });
  return new Frame(close.index, close.columns, values);
}

/**
 * Zeroes non-members' weights and scales each row back to the gross exposure it had before, spreading it
 * over the members the strategy holds. A row with only non-members goes to cash.
 */
export function maskWeights(weights: Frame, mask: Frame): Frame {
  const values = weights.values.map((row, r) => {
    const gross = row.reduce((s, w) => s + Math.abs(w), 0);
    const kept = row.map((w, c) => (mask.values[r]![c]! ? w : 0));
    const left = kept.reduce((s, w) => s + Math.abs(w), 0);
    return left > 0 ? kept.map((w) => (w * gross) / left) : kept;
  });
  return new Frame(weights.index, weights.columns, values);
}
