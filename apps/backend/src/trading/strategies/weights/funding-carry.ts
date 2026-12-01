import { Frame, isNum } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { paramsFor } from '../../core/config';
import { toMs } from '../../engine/metrics/series';
import { longShortWeights } from './portfolio';

const YEAR_MS = 365 * 86_400_000;

/** Needs the engine's `funding` feature, which only runs given `fetchFunding` (Hyperliquid) have. */
export const config: StrategyConfig = {
  strategyName: 'FundingCarry',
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
};

export function trailingMean(frame: Frame, lookback: number): Frame {
  const out = frame.values.map((row) => row.map(() => NaN));
  frame.columns.forEach((_, j) => {
    let sum = 0;
    let missing = 0;
    for (let i = 0; i < frame.index.length; i++) {
      const v = frame.values[i]![j]!;
      if (isNum(v)) sum += v;
      else missing++;
      if (i >= lookback) {
        const old = frame.values[i - lookback]![j]!;
        if (isNum(old)) sum -= old;
        else missing--;
      }
      if (i >= lookback - 1 && !missing) out[i]![j] = sum / lookback;
    }
  });
  return new Frame(frame.index, frame.columns, out);
}

/**
 * Every `every` bars, ranks the perps by mean funding over the last `lookback` bars: short the `perSide`
 * highest payers, long as many of the lowest, and hold until the next rank. Flat when fewer than two names
 * have full history, or when the short side's trailing funding beats the long side's by no more than
 * `minSpreadApr` a year. Dollar neutral (half the book each side); not beta neutral.
 */
export class FundingCarry extends WeightsStrategy {
  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  computeSignals(): Frame {
    const p = paramsFor('funding-carry', this.config);
    const close = this.data.getFeature('adj_close');
    const rate = trailingMean(this.data.getFeature('funding'), p.lookback);
    const { index, columns } = close;
    const step = index.length > 1 ? toMs(index[1]!) - toMs(index[0]!) : 0;
    const barsPerYear = step > 0 ? YEAR_MS / step : 0;

    let held = columns.map(() => 0);
    const values = index.map((_, i) => {
      if (i % p.every === 0) held = this.rank(i, rate, close, p.perSide, p.minSpreadApr / (barsPerYear || 1));
      return held.slice();
    });
    return new Frame(index, columns, values);
  }

  private rank(i: number, rate: Frame, close: Frame, perSide: number, minSpread: number): number[] {
    const flat = close.columns.map(() => 0);
    const live = close.columns
      .map((c, j) => ({ j, r: rate.values[i]?.[rate.colIndex(c)] ?? NaN, px: close.values[i]![j]! }))
      .filter((x) => isNum(x.r) && isNum(x.px))
      .sort((a, b) => a.r - b.r);
    const n = Math.min(perSide, Math.floor(live.length / 2));
    if (n < 1) return flat;
    const longs = live.slice(0, n);
    const shorts = live.slice(-n);
    const avg = (xs: typeof live) => xs.reduce((s, x) => s + x.r, 0) / xs.length;
    if (avg(shorts) - avg(longs) <= minSpread) return flat;
    for (const x of longs) flat[x.j] = 1;
    for (const x of shorts) flat[x.j] = -1;
    return flat;
  }

  computeWeights(): Frame {
    return longShortWeights(this.signals);
  }
}
