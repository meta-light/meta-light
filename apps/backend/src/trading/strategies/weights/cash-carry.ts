import { Frame, isNum } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { paramsFor } from '../../core/config';
import { toMs } from '../../engine/metrics/series';
import { trailingMean } from './funding-carry';

const YEAR_MS = 365 * 86_400_000;

/** Spot columns use the `spot:` prefix; BTC, ETH and SOL resolve to Hyperliquid's UBTC, UETH and USOL. */
export const config: StrategyConfig = {
  strategyName: 'CashCarry',
  strategyType: 'Market Neutral',
  initialCapital: 100_000,
  instruments: ['BTC-USD', 'spot:BTC-USDC', 'ETH-USD', 'spot:ETH-USDC', 'SOL-USD', 'spot:SOL-USDC', 'HYPE-USD', 'spot:HYPE-USDC'],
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

// The CLI upper-cases asset lists, so `spot:` can arrive as `SPOT:`.
const isSpot = (col: string): boolean => /^spot:/i.test(col) || col.includes('/');
const baseOf = (col: string): string => col.replace(/^spot:/i, '').split(/[-/]/)[0]!.toUpperCase();

/** [perp column, spot column] for each base that has both in the run. */
export function carryPairs(columns: readonly string[]): [number, number][] {
  const out: [number, number][] = [];
  columns.forEach((c, perp) => {
    if (isSpot(c)) return;
    const spot = columns.findIndex((s) => isSpot(s) && baseOf(s) === baseOf(c));
    if (spot >= 0) out.push([perp, spot]);
  });
  return out;
}

/**
 * Cash-and-carry: long spot against the same perp short, so price cancels and the book earns the funding the
 * short collects. A pair opens when its trailing mean funding (over `lookback` bars, annualized) clears
 * `entryApr`, which has to cover the round trip on both legs, and closes when it falls under `exitApr`. Open pairs
 * split `gross` equally, half on each leg. Needs the engine's `funding` feature on the perp columns; spot pays none.
 */
export class CashCarry extends WeightsStrategy {
  private sized: Frame | null = null;

  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  computeSignals(): Frame {
    const p = paramsFor('cash-carry', this.config);
    const close = this.data.getFeature('adj_close');
    const rate = trailingMean(this.data.getFeature('funding'), p.lookback);
    const { index, columns } = close;
    const step = index.length > 1 ? toMs(index[1]!) - toMs(index[0]!) : 0;
    const perYear = step > 0 ? YEAR_MS / step : 0;
    const pairs = carryPairs(columns);

    const open = pairs.map(() => false);
    const values = index.map((_, i) => {
      pairs.forEach(([perp, spot], k) => {
        const apr = (rate.values[i]?.[rate.colIndex(columns[perp]!)] ?? NaN) * perYear;
        const priced = isNum(close.values[i]![perp]!) && isNum(close.values[i]![spot]!);
        if (!priced || !isNum(apr)) open[k] = false;
        else if (apr >= p.entryApr) open[k] = true;
        else if (apr < p.exitApr) open[k] = false;
      });
      const row = columns.map(() => 0);
      const n = open.filter(Boolean).length;
      pairs.forEach(([perp, spot], k) => {
        if (!open[k]) return;
        row[spot] = p.gross / (2 * n);
        row[perp] = -p.gross / (2 * n);
      });
      return row;
    });
    this.sized = new Frame(index, columns, values);
    return this.sized.map(Math.sign);
  }

  computeWeights(): Frame {
    if (!this.sized) throw new Error('computeSignals must run first');
    return this.sized;
  }
}
