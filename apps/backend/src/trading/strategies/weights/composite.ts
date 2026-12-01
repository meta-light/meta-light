import { ewmMean, Frame } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { deepMerge, PARAMS } from '../../core/config';
import type { StrategyEntry } from '../../engine/registry';

export interface CompositeMember {
  entry: StrategyEntry;
  weight: number;
  /** Deep-merged over the member's config.ts block; `mode` is forced to long-short where it has one. */
  params?: object;
}

export interface CompositeSpec {
  members: CompositeMember[];
  enter: number;
  exit: number;
  cap: number;
  volBars?: number;
}

export function sizeRow(pos: ArrayLike<number>, vol: ArrayLike<number> | null, cap: number, out: { [i: number]: number; length: number }): void {
  let gross = 0;
  for (let a = 0; a < out.length; a++) {
    const v = vol ? vol[a]! : 1;
    out[a] = pos[a] && v > 0 ? pos[a]! / v : 0;
    gross += Math.abs(out[a]!);
  }
  for (let a = 0; a < out.length; a++) out[a] = gross > 0 ? Math.max(-cap, Math.min(cap, out[a]! / gross)) : 0;
}

export function ewmVol(close: Frame, bars: number): Frame {
  return close.pctChange().map((r) => r * r).mapCols((col) => ewmMean(col, bars).map(Math.sqrt));
}

export interface RiskOverlay {
  volTarget?: number;
  volBars?: number;
  ppy: number;
  ddSoft?: number;
  ddHard?: number;
}

/**
 * The exposure multiplier for each bar, from the book's own returns up to and including that bar. The drawdown is
 * the unscaled book's, so the brake lets go as the signals recover instead of waiting on a flat book that can't.
 */
export function riskMultiplier(returns: ArrayLike<number>, o: RiskOverlay): Float64Array {
  const out = new Float64Array(returns.length);
  const alpha = 2 / ((o.volBars ?? 168) + 1);
  let num = 0;
  let den = 0;
  let nav = 1;
  let peak = 1;
  for (let t = 0; t < returns.length; t++) {
    const r = returns[t]!;
    num = num * (1 - alpha) + r * r;
    den = den * (1 - alpha) + 1;
    nav *= 1 + r;
    peak = Math.max(peak, nav);
    let m = 1;
    const vol = Math.sqrt((num / den) * o.ppy);
    if (o.volTarget && t >= 24 && vol > o.volTarget) m = o.volTarget / vol;
    if (o.ddHard !== undefined) {
      const soft = o.ddSoft ?? 0;
      const dd = 1 - nav / peak;
      m *= Math.max(0, Math.min(1, (o.ddHard - dd) / (o.ddHard - soft)));
    }
    out[t] = m;
  }
  return out;
}

export function bookReturns(weights: Frame, close: Frame): number[] {
  const ret = close.pctChange();
  return weights.values.map((_, t) =>
    t ? weights.values[t - 1]!.reduce((s, w, j) => { const r = ret.values[t]![j]!; return s + (Number.isFinite(r) ? w * r : 0); }, 0) : 0,
  );
}

export function compositeScore(memberWeights: readonly Frame[], weights: readonly number[]): Frame {
  const [first] = memberWeights;
  if (!first) throw new Error('a composite needs at least one member');
  const total = weights.reduce((s, w) => s + w, 0);
  if (!(total > 0)) throw new Error('composite weights must sum to more than 0');
  return first.map((_, i, j) => {
    let s = 0;
    memberWeights.forEach((f, k) => {
      const v = f.values[i]![j]!;
      if (v > 1e-9) s += weights[k]!;
      else if (v < -1e-9) s -= weights[k]!;
    });
    return s / total;
  });
}

export function hysteresis(score: Frame, enter: number, exit: number): Frame {
  if (!(exit < enter)) throw new Error(`composite exit (${exit}) must be below enter (${enter})`);
  const pos = score.columns.map(() => 0);
  return score.mapRows((row) =>
    row.map((raw, j) => {
      const s = Number.isNaN(raw) ? 0 : raw;
      const p = pos[j]!;
      let next = p;
      if (s > enter) next = 1;
      else if (s < -enter) next = -1;
      else if (p * s <= exit) next = 0;
      pos[j] = next;
      return next;
    }),
  );
}

/**
 * A registry-shaped entry (not registered) that runs each member's own signals and weights on the same bars,
 * scores their weighted long-short vote and trades it through the hysteresis band. Order strategies can't join.
 */
export function compositeEntry({ members, enter, exit, cap, volBars }: CompositeSpec): StrategyEntry {
  if (!members.length) throw new Error('a composite needs at least one member');
  const off = members.filter((m) => m.entry.mode !== 'weights' || m.entry.fixedUniverse).map((m) => m.entry.id);
  if (off.length) throw new Error(`composites take free-universe weights strategies only; not ${off.join(', ')}`);
  const id = `composite(${members.map((m) => `${m.entry.id}*${m.weight}`).join('+')}|${enter}/${exit}${volBars ? `|ivol${volBars}` : ''})`;
  const base = members[0]!.entry.config;
  const config: StrategyConfig = {
    ...base,
    strategyName: id,
    strategyType: 'Long / Short',
    maxPositionSize: cap,
    rebalancePolicy: { frequency: null, rebalanceOnSignalChange: true },
    indicators: members.flatMap((m) => m.entry.config.indicators ?? []),
    series: [...new Set(members.flatMap((m) => m.entry.config.series ?? []))],
  };
  delete config.params;
  delete config.riskModel;

  class Composite extends WeightsStrategy {
    computeSignals(): Frame {
      const weights = members.map(({ entry, params }) => {
        const own = 'mode' in ((PARAMS as Record<string, object>)[entry.id] ?? {}) ? { mode: 'long-short' } : {};
        const child = entry.create({
          ...entry.config,
          instruments: this.config.instruments,
          backtestPeriod: this.config.backtestPeriod,
          ...(this.config.granularity && { granularity: this.config.granularity }),
          params: deepMerge(deepMerge(entry.config.params ?? {}, own), params ?? {}),
        });
        if (!(child instanceof WeightsStrategy)) throw new Error(`${entry.id} is not a weights strategy`);
        child.data = this.data;
        child.signals = child.computeSignals();
        return child.computeWeights();
      });
      return hysteresis(compositeScore(weights, members.map((m) => m.weight)), enter, exit);
    }

    computeWeights(): Frame {
      const vol = volBars ? ewmVol(this.data.getFeature('adj_close'), volBars) : null;
      return this.signals.mapRows((pos, t) => {
        const out = pos.map(() => 0);
        sizeRow(pos, vol?.values[t] ?? null, this.config.maxPositionSize ?? cap, out);
        return out;
      });
    }
  }

  return {
    id,
    mode: 'weights',
    config,
    minAssets: Math.max(...members.map((m) => m.entry.minAssets)),
    create: (c) => new Composite(c),
  };
}

export function blendEntry(children: readonly { entry: StrategyEntry; weight: number }[]): StrategyEntry {
  if (!children.length) throw new Error('a blend needs at least one child');
  const total = children.reduce((s, c) => s + c.weight, 0);
  const first = children[0]!.entry;
  if (children.length === 1) return first;
  const config: StrategyConfig = { ...first.config, strategyName: `blend(${children.length})` };

  class Blend extends WeightsStrategy {
    computeSignals(): Frame {
      const books = children.map(({ entry }) => runChild(entry, this));
      return books[0]!.map((_, i, j) => books.reduce((s, b, k) => s + (children[k]!.weight / total) * b.values[i]![j]!, 0));
    }

    computeWeights(): Frame {
      return this.signals;
    }
  }
  return { ...first, id: config.strategyName, config, create: (c) => new Blend(c) };
}

export function overlayEntry(inner: StrategyEntry, o: RiskOverlay): StrategyEntry {
  const id = `${inner.id}|risk(${o.volTarget ?? '-'}/${o.ddSoft ?? '-'}-${o.ddHard ?? '-'})`;
  const config: StrategyConfig = { ...inner.config, strategyName: id };

  class Overlay extends WeightsStrategy {
    computeSignals(): Frame {
      const book = runChild(inner, this);
      const m = riskMultiplier(bookReturns(book, this.data.getFeature('adj_close')), o);
      return book.mapRows((row, t) => row.map((w) => w * m[t]!));
    }

    computeWeights(): Frame {
      return this.signals;
    }
  }
  return { ...inner, id, config, create: (c) => new Overlay(c) };
}

export function runChild(entry: StrategyEntry, parent: WeightsStrategy): Frame {
  const c = parent.config;
  const child = entry.create({
    ...entry.config, instruments: c.instruments, backtestPeriod: c.backtestPeriod, ...(c.granularity && { granularity: c.granularity }),
  });
  if (!(child instanceof WeightsStrategy)) throw new Error(`${entry.id} is not a weights strategy`);
  child.data = parent.data;
  child.signals = child.computeSignals();
  return child.computeWeights();
}
