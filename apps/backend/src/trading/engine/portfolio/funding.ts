import { Frame } from '../../core/frame';
import { toMs } from '../metrics/series';
import { reindexFrame } from './frame-utils';
import type { WeightCostBreakdown, WeightCostInput, WeightCostModel } from './weight-cost';

/** A funding payment: its time in ms and the rate a long pays on its notional (negative: shorts pay). */
export type FundingRate = readonly [time: number, rate: number];

const HOUR = 3_600_000;

/**
 * Sums each asset's funding into the bars it is paid in. Bars are stamped at their open, so a bar at t
 * collects the payments at (t, t + interval]: the hour-H payment settles the hour that ends at H. Payment
 * times carry a few ms of jitter, so they are rounded to the hour first.
 */
export function fundingPerBar(
  dates: readonly string[],
  funding: Readonly<Record<string, readonly FundingRate[]>>,
  interval: number,
): Frame {
  const columns = Object.keys(funding);
  const starts = dates.map(toMs);
  const values = dates.map(() => columns.map(() => 0));
  columns.forEach((asset, j) => {
    const rates = [...funding[asset]!].sort((a, b) => a[0] - b[0]);
    let i = 0;
    for (const [time, rate] of rates) {
      const paid = Math.round(time / HOUR) * HOUR;
      while (i < starts.length && starts[i]! + interval < paid) i++;
      if (i >= starts.length) break;
      if (paid > starts[i]!) values[i]![j]! += rate;
    }
  });
  return new Frame(dates, columns, values);
}

/**
 * Adds perp funding to another model's costs. A bar's return comes from the weights set on the bar before,
 * so row i charges row i-1's weights on row i-1's NAV. Longs pay a positive rate and shorts receive it, so
 * a cost can be negative (a credit).
 */
export class FundingCostModel implements WeightCostModel {
  constructor(
    readonly inner: WeightCostModel,
    readonly rates: Frame,
  ) {}

  compute(input: WeightCostInput): WeightCostBreakdown {
    const base = this.inner.compute(input);
    const { actualWeights, nav } = input;
    const rates = reindexFrame(this.rates, actualWeights.index, actualWeights.columns);
    const funding = base.transactionCosts.values.map(() => 0);
    const costs = base.transactionCosts.values.map((row, i) => {
      if (i === 0) return row;
      const held = actualWeights.values[i - 1]!;
      const v = nav[i - 1];
      const basis = v !== undefined && Number.isFinite(v) ? v : 0;
      return row.map((c, j) => {
        const w = held[j]!;
        const r = rates.values[i]![j]!;
        if (!Number.isFinite(w) || !Number.isFinite(r)) return c;
        funding[i]! += w * basis * r;
        return c + w * basis * r;
      });
    });
    const totalCost = costs.map((row) => row.reduce((s, v) => s + v, 0));
    return {
      ...base,
      transactionCosts: new Frame(base.transactionCosts.index, base.transactionCosts.columns, costs),
      totalCost,
      funding: base.funding ? funding.map((f, i) => f + base.funding![i]!) : funding,
      totalCostPct: totalCost.map((c, i) => {
        const v = nav[i];
        return v ? c / v : 0;
      }),
    };
  }
}
