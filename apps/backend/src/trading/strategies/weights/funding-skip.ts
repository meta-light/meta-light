import { Frame } from '../../core/frame';
import { WeightsStrategy } from '../../core/strategy';
import type { StrategyConfig } from '../../core/types';
import type { StrategyEntry } from '../../engine/registry';
import { skipCostlyFunding } from '../../engine/risk/funding-skip';
import { runChild } from './composite';

export function fundingSkipEntry(inner: StrategyEntry, funding: Frame, edge: number, bars = 24): StrategyEntry {
  const id = `${inner.id}|funding(${edge.toExponential(2)}@${bars})`;
  const config: StrategyConfig = { ...inner.config, strategyName: id };

  class FundingSkip extends WeightsStrategy {
    computeSignals(): Frame {
      const book = runChild(inner, this);
      const rows = new Map(funding.index.map((d, i) => [d, i]));
      const out = book.values.map((row) => row.slice());
      book.columns.forEach((name, j) => {
        const c = funding.colIndex(name);
        if (c < 0) return;
        const rate = book.index.map((d) => funding.values[rows.get(d) ?? -1]?.[c] ?? 0);
        skipCostlyFunding(book.values.map((row) => row[j]!), rate, edge, bars).forEach((w, t) => (out[t]![j] = w));
      });
      return new Frame(book.index, book.columns, out);
    }

    computeWeights(): Frame {
      return this.signals;
    }
  }
  return { ...inner, id, config, create: (c) => new FundingSkip(c) };
}
