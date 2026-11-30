import { Frame } from '../core/frame';
import type { WeightCostBreakdown, WeightCostInput, WeightCostModel } from '../engine/portfolio/weight-cost';

export interface CarryRates {
  short?: number;
  borrow?: number;
}

/**
 * Adds carry charges to another model's turnover costs. The engine rejects negative costs, so funding a
 * perp short receives can't be credited, and short proceeds don't offset the long borrow: 0 is the best
 * case either rate can express.
 */
export class CarryCostModel implements WeightCostModel {
  readonly short: number;
  readonly borrow: number;

  constructor(
    readonly inner: WeightCostModel,
    rates: CarryRates,
    readonly periodsPerYear: number,
  ) {
    this.short = rates.short ?? 0;
    this.borrow = rates.borrow ?? 0;
    if (!(this.short >= 0)) throw new Error(`short carry must be >= 0, got ${this.short}`);
    if (!(this.borrow >= 0)) throw new Error(`borrow rate must be >= 0, got ${this.borrow}`);
  }

  compute(input: WeightCostInput): WeightCostBreakdown {
    const base = this.inner.compute(input);
    if (this.short === 0 && this.borrow === 0) return base;
    const { actualWeights, nav } = input;
    const shortRate = this.short / this.periodsPerYear;
    const borrowRate = this.borrow / this.periodsPerYear;
    let lastNav = 0;
    const navAligned = actualWeights.index.map((_, i) => {
      const v = nav[i];
      if (v !== undefined && Number.isFinite(v)) lastNav = v;
      return lastNav;
    });
    const costs = base.transactionCosts.values.map((row, i) => {
      const w = row.map((_, j) => {
        const v = actualWeights.values[i]?.[j] ?? 0;
        return Number.isFinite(v) ? v : 0;
      });
      const longs = w.reduce((s, v) => s + Math.max(0, v), 0);
      const borrowed = Math.max(0, longs - 1);
      return row.map((c, j) => {
        const v = w[j]!;
        if (v < 0) return c - v * navAligned[i]! * shortRate;
        if (v > 0 && borrowed > 0) return c + (v / longs) * borrowed * navAligned[i]! * borrowRate;
        return c;
      });
    });
    const totalCost = costs.map((row) => row.reduce((s, v) => s + v, 0));
    return {
      ...base,
      transactionCosts: new Frame(base.transactionCosts.index, base.transactionCosts.columns, costs),
      totalCost,
      totalCostPct: totalCost.map((c, i) => (navAligned[i] ? c / navAligned[i]! : 0)),
    };
  }
}
