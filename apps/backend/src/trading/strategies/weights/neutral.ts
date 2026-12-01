import { Frame, isNum } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { paramsFor } from '../../core/config';
import { toMs } from '../../engine/metrics/series';
import { trailingMean } from './funding-carry';

const YEAR_MS = 365 * 86_400_000;

export type Sizing = 'dollar' | 'vol' | 'beta';

export interface NeutralParams {
  every: number;
  perSide: number;
  sizing: Sizing;
  /** Bars of returns behind each name's vol and beta, and of dollar volume behind the liquidity floor. */
  riskLookback: number;
  /** Mean close × volume per bar over `riskLookback`; names below it are not ranked. */
  minDollarVolume: number;
  /** Beta is measured against this column, which must be in the run for `sizing: 'beta'`. */
  benchmark: string;
}

const base = (strategyName: string): StrategyConfig => ({
  strategyName,
  strategyType: 'Market Neutral',
  initialCapital: 100_000,
  instruments: ['BTC-USD', 'ETH-USD', 'SOL-USD'],
  backtestPeriod: { start: '2023-06-01', end: '2027-01-01' },
  benchmarkSymbol: 'BTC-USD',
  benchmarkName: 'Bitcoin buy and hold',
  source: 'hyperliquid',
  granularity: '1h',
  executionMode: 'weights',
  maxPositionSize: 1,
  rebalancePolicy: { frequency: 'D' },
  indicators: [],
});

export const carryConfig = base('FundingCarryNeutral');
export const momentumConfig = base('XSMomentumNeutral');

function trailingRisk(ret: Frame, i: number, lookback: number, bench: number): { vol: number[]; beta: number[] } {
  const cols = ret.columns.length;
  const vol = new Array<number>(cols).fill(NaN);
  const beta = new Array<number>(cols).fill(NaN);
  if (i < lookback) return { vol, beta };
  const window = ret.values.slice(i - lookback + 1, i + 1);
  const stats = (j: number) => {
    const xs = window.map((row) => row[j]!);
    if (!xs.every(isNum)) return null;
    const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
    return { xs, mean, v: xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (xs.length - 1) };
  };
  const b = bench >= 0 ? stats(bench) : null;
  for (let j = 0; j < cols; j++) {
    const s = stats(j);
    if (!s) continue;
    vol[j] = Math.sqrt(s.v);
    if (b && b.v > 0) beta[j] = s.xs.reduce((acc, x, k) => acc + (x - s.mean) * (b.xs[k]! - b.mean), 0) / ((s.xs.length - 1) * b.v);
  }
  return { vol, beta };
}

/**
 * Gross 1 across `longs` and `shorts` (column indexes). `dollar`: half the book each side, equal within it.
 * `vol`: each name ∝ 1/vol, so each carries the same risk. `beta`: equal within a side, the sides scaled so the
 * book's beta to the benchmark is zero; flat when either side's mean beta isn't positive, since no long-short mix
 * then nets it out. Names without a finite vol (or beta, for `beta`) are dropped first.
 */
export function neutralRow(
  cols: number,
  longs: readonly number[],
  shorts: readonly number[],
  sizing: Sizing,
  risk: { vol: readonly number[]; beta: readonly number[] },
): number[] {
  const out = new Array<number>(cols).fill(0);
  const ok = (j: number) =>
    sizing === 'dollar' || (sizing === 'vol' ? risk.vol[j]! > 0 : isNum(risk.beta[j]!));
  const L = longs.filter(ok);
  const S = shorts.filter(ok);
  if (!L.length || !S.length) return out;
  if (sizing === 'dollar') {
    for (const j of L) out[j] = 0.5 / L.length;
    for (const j of S) out[j] = -0.5 / S.length;
  } else if (sizing === 'vol') {
    const inv = (j: number) => 1 / risk.vol[j]!;
    const total = [...L, ...S].reduce((s, j) => s + inv(j), 0);
    for (const j of L) out[j] = inv(j) / total;
    for (const j of S) out[j] = -inv(j) / total;
  } else {
    const mean = (xs: readonly number[]) => xs.reduce((s, j) => s + risk.beta[j]!, 0) / xs.length;
    const bl = mean(L);
    const bs = mean(S);
    if (!(bl > 0 && bs > 0)) return out;
    const longGross = bs / (bl + bs);
    for (const j of L) out[j] = longGross / L.length;
    for (const j of S) out[j] = -(1 - longGross) / S.length;
  }
  return out;
}

/**
 * Every `every` bars, ranks the names that pass the liquidity floor by `score`, longs `perSide` from the
 * `longEnd` and shorts as many from the other end, sizes them with `neutralRow`, and holds those weights until
 * the next rank.
 */
abstract class NeutralLongShort extends WeightsStrategy {
  private sized: Frame | null = null;

  protected abstract params(): NeutralParams;
  /** Score per column at bar `i` (NaN: unranked), and whether to skip this rank (flat). */
  protected abstract score(i: number, close: Frame): { score: number[]; flat?: (longs: number[], shorts: number[]) => boolean };
  protected abstract readonly longEnd: 'low' | 'high';

  computeSignals(): Frame {
    const p = this.params();
    const close = this.data.getFeature('adj_close');
    const { index, columns } = close;
    const bench = columns.indexOf(p.benchmark);
    if (p.sizing === 'beta' && bench < 0) throw new Error(`sizing 'beta' needs ${p.benchmark} in the run`);
    const ret = close.pctChange(1);
    const dollarVol = trailingMean(close.zip(this.data.getFeature('volume'), (c, v) => c * v), p.riskLookback);

    let held = columns.map(() => 0);
    const values = index.map((_, i) => {
      if (i % p.every === 0) {
        held = columns.map(() => 0);
        const { score, flat } = this.score(i, close);
        const live = columns
          .map((_, j) => ({ j, s: score[j]! }))
          .filter(({ j, s }) => isNum(s) && isNum(close.values[i]![j]!) && dollarVol.values[i]![j]! >= p.minDollarVolume)
          .sort((a, b) => a.s - b.s);
        const n = Math.min(p.perSide, Math.floor(live.length / 2));
        if (n >= 1) {
          const low = live.slice(0, n).map((x) => x.j);
          const high = live.slice(-n).map((x) => x.j);
          const [longs, shorts] = this.longEnd === 'low' ? [low, high] : [high, low];
          if (!flat?.(longs, shorts)) held = neutralRow(columns.length, longs, shorts, p.sizing, trailingRisk(ret, i, p.riskLookback, bench));
        }
      }
      return held.slice();
    });
    this.sized = new Frame(index, columns, values);
    return this.sized.map(Math.sign);
  }

  computeWeights(): Frame {
    if (!this.sized) throw new Error('computeSignals must run first');
    return this.sized;
  }
}

/**
 * `funding-carry` with neutral sizing and a liquidity floor: shorts the highest trailing funding (mean over
 * `lookback`), longs the lowest, flat unless the short side out-earns the long side by `minSpreadApr`.
 * Needs the engine's `funding` feature.
 */
export class FundingCarryNeutral extends NeutralLongShort {
  protected readonly longEnd = 'low';
  private rate: Frame | null = null;

  constructor(cfg: StrategyConfig = carryConfig) {
    super(cfg);
  }

  protected params() {
    return paramsFor('funding-carry-neutral', this.config);
  }

  protected score(i: number, close: Frame) {
    const p = this.params();
    this.rate ??= trailingMean(this.data.getFeature('funding'), p.lookback);
    const rate = this.rate;
    const step = close.index.length > 1 ? toMs(close.index[1]!) - toMs(close.index[0]!) : 0;
    const minSpread = p.minSpreadApr / (step > 0 ? YEAR_MS / step : 1);
    const at = (j: number) => rate.values[i]?.[rate.colIndex(close.columns[j]!)] ?? NaN;
    const avg = (js: number[]) => js.reduce((s, j) => s + at(j), 0) / js.length;
    return {
      score: close.columns.map((_, j) => at(j)),
      flat: (longs: number[], shorts: number[]) => avg(shorts) - avg(longs) <= minSpread,
    };
  }

  computeSignals(): Frame {
    this.rate = null;
    return super.computeSignals();
  }
}

/** Cross-sectional momentum: longs the best `lookback`-bar return, shorts the worst. */
export class XSMomentumNeutral extends NeutralLongShort {
  protected readonly longEnd = 'high';

  constructor(cfg: StrategyConfig = momentumConfig) {
    super(cfg);
  }

  protected params() {
    return paramsFor('xs-momentum-neutral', this.config);
  }

  protected score(i: number, close: Frame) {
    const { lookback } = this.params();
    const row = close.values[i]!;
    const past = i >= lookback ? close.values[i - lookback]! : null;
    return { score: row.map((px, j) => (past && past[j]! > 0 ? px / past[j]! - 1 : NaN)) };
  }
}
