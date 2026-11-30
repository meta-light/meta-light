import { Frame } from '../../core/frame';
import { averageTrueRange } from '../../core/indicators';
import { WeightsStrategy } from '../../core/strategy';
import type { StrategyConfig } from '../../core/types';
import type { StrategyEntry } from '../../engine/registry';
import { applyStops, type StopRule } from '../../engine/risk/stops';
import { runChild } from './composite';

export function stopsEntry(inner: StrategyEntry, rule: StopRule, atrBars = 24): StrategyEntry {
  const id = `${inner.id}|stops(${rule.stop ?? '-'}/${rule.target ?? '-'}@${atrBars})`;
  const config: StrategyConfig = { ...inner.config, strategyName: id };

  class Stops extends WeightsStrategy {
    computeSignals(): Frame {
      const book = runChild(inner, this);
      const [open, high, low, close] = (['open', 'high', 'low', 'close'] as const).map((f) => this.data.getFeature(f));
      const atr = averageTrueRange(high, low, close, atrBars);
      const out = book.values.map((row) => row.slice());
      book.columns.forEach((name, j) => {
        const c = close.colIndex(name);
        if (c < 0) return;
        const col = (f: Frame) => f.values.map((row) => row[c]!);
        const { weights } = applyStops(book.values.map((row) => row[j]!), { open: col(open), high: col(high), low: col(low), close: col(close), atr: col(atr) }, rule);
        weights.forEach((w, t) => (out[t]![j] = w));
      });
      return new Frame(book.index, book.columns, out);
    }

    computeWeights(): Frame {
      return this.signals;
    }
  }
  return { ...inner, id, config, create: (c) => new Stops(c) };
}
