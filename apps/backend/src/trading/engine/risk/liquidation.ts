import { Frame } from '../../core/frame';
import type { LeverageTier } from '../../data/hyperliquid';

/** Hyperliquid's maintenance margin is half the initial margin at the tier's max leverage. */
export function maintenanceRate(tiers: readonly LeverageTier[], notional: number): number {
  const tier = tiers.find((t) => notional >= t.notionalFrom && (t.notionalTo === null || notional < t.notionalTo)) ?? tiers.at(-1);
  return tier ? 1 / (2 * tier.maxLeverage) : 0;
}

export interface LiquidationInput {
  /** Weights held over bar i, earning close[i-1] -> close[i]. */
  returnWeights: Frame;
  actualWeights: Frame;
  portfolioReturns: readonly number[];
  rebalanceFlags: readonly boolean[];
  open: Frame;
  high: Frame;
  low: Frame;
  close: Frame;
  maintenance: (instrument: string) => number;
}

export interface LiquidationResult {
  actualWeights: Frame;
  portfolioReturns: number[];
  rebalanceFlags: boolean[];
  at: number | null;
}

/**
 * Cross margin: the account is liquidated on the first bar whose worst intrabar mark (each long at its low,
 * each short at its high, all at once) leaves equity below the summed maintenance margin. It closes at that
 * threshold, or at the open when the bar gaps through it, and stays flat after. Equity can't go below zero,
 * so a gap past bankruptcy keeps a sliver of NAV to keep the cost ledger finite; read that as -100%.
 */
export function applyLiquidation(input: LiquidationInput): LiquidationResult {
  const { returnWeights: rw, close } = input;
  const cols = rw.columns;
  const rates = cols.map((c) => input.maintenance(c));
  const returns = input.portfolioReturns.slice();
  const flags = input.rebalanceFlags.slice();
  const move = (f: Frame, i: number, j: number): number => {
    const p0 = close.values[i - 1]![j]!;
    const p = f.values[i]![j]!;
    return p0 > 0 && Number.isFinite(p) ? p / p0 - 1 : 0;
  };
  let at: number | null = null;
  for (let i = 1; i < rw.index.length && at === null; i++) {
    const w = rw.values[i]!;
    let worst = 0;
    let gap = 0;
    let maint = 0;
    w.forEach((x, j) => {
      if (!x) return;
      worst += x * move(x > 0 ? input.low : input.high, i, j);
      gap += x * move(input.open, i, j);
      maint += Math.abs(x) * rates[j]!;
    });
    if (1 + worst > maint) continue;
    at = i;
    returns[i] = Math.max(1 + gap <= maint ? gap : maint - 1, 1e-9 - 1);
    flags[i] = true;
  }
  if (at === null) return { actualWeights: input.actualWeights, portfolioReturns: returns, rebalanceFlags: flags, at };
  const flat = input.actualWeights.values.map((row, i) => (i >= at! ? row.map(() => 0) : row));
  for (let i = at + 1; i < returns.length; i++) returns[i] = 0;
  return { actualWeights: new Frame(input.actualWeights.index, cols, flat), portfolioReturns: returns, rebalanceFlags: flags, at };
}
