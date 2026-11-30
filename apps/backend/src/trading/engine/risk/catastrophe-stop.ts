import { Frame } from '../../core/frame';
import { averageTrueRange } from '../../core/indicators';
import { applyStops } from './stops';

export interface CatastropheStop {
  atrMultiple: number;
  atrBars: number;
}

/** Tail protection chosen by rule, not tuned on returns. 24 bars matches the composite's 1h ATR. */
export const CATASTROPHE_STOP: CatastropheStop = { atrMultiple: 6, atrBars: 24 };

export interface CatastropheStopInput {
  returnWeights: Frame;
  actualWeights: Frame;
  portfolioReturns: readonly number[];
  rebalanceFlags: readonly boolean[];
  open: Frame;
  high: Frame;
  low: Frame;
  close: Frame;
  stop: CatastropheStop;
}

export interface CatastropheStopResult {
  returnWeights: Frame;
  actualWeights: Frame;
  portfolioReturns: number[];
  rebalanceFlags: boolean[];
  hits: { at: number; instrument: string }[];
}

/**
 * `applyStops` with intrabar fills on the weights fast path: each position's stop sits `atrMultiple` ATRs from its
 * entry close, fills at the level or at a gapped open, and the instrument then stays flat (its weight in cash) until
 * the strategy's weight leaves that side. The rest of the book is untouched.
 */
export function applyCatastropheStop(input: CatastropheStopInput): CatastropheStopResult {
  const { returnWeights: rw, close, stop } = input;
  const n = rw.index.length;
  const atr = averageTrueRange(input.high, input.low, close, stop.atrBars);
  const col = (f: Frame, j: number) => f.values.map((row) => row[j]!);
  const returns = input.portfolioReturns.slice();
  const flags = input.rebalanceFlags.slice();
  const held = rw.values.map((row) => row.slice());
  const actual = input.actualWeights.values.map((row) => row.slice());
  const hits: CatastropheStopResult['hits'] = [];

  rw.columns.forEach((instrument, j) => {
    // applyStops wants the weight decided at close t, which is the weight held over bar t + 1.
    const target = Array.from({ length: n }, (_, t) => (t + 1 < n ? rw.values[t + 1]![j]! : input.actualWeights.values[t]![j]!));
    const px = col(close, j);
    const { weights, exit } = applyStops(target, { open: col(input.open, j), high: col(input.high, j), low: col(input.low, j), close: px, atr: col(atr, j) }, { stop: stop.atrMultiple }, 'intrabar');
    const ret = (p: number, i: number) => (px[i - 1]! > 0 && Number.isFinite(p) ? p / px[i - 1]! - 1 : 0);
    let wasLocked = false;
    for (let t = 0; t < n; t++) {
      const locked = weights[t] !== target[t];
      if (t > 0) {
        const w = weights[t - 1]!;
        returns[t]! += w * ret(Number.isNaN(exit[t]!) ? px[t]! : exit[t]!, t) - rw.values[t]![j]! * ret(px[t]!, t);
        held[t]![j] = w;
      }
      if (locked) actual[t]![j] = 0;
      if (!Number.isNaN(exit[t]!)) hits.push({ at: t, instrument });
      if (!Number.isNaN(exit[t]!) || locked !== wasLocked) flags[t] = true;
      wasLocked = locked;
    }
  });

  return {
    returnWeights: new Frame(rw.index, rw.columns, held),
    actualWeights: new Frame(input.actualWeights.index, rw.columns, actual),
    portfolioReturns: returns,
    rebalanceFlags: flags,
    hits,
  };
}
