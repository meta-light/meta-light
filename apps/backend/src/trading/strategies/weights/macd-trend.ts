import { equalWeightSigned, type Frame, isNum } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { paramsFor } from '../../core/config';

export const config: StrategyConfig = {
  strategyName: 'MACDTrend',
  strategyType: 'Long / Cash',
  initialCapital: 100_000,
  instruments: ['XLB', 'XLE', 'XLF', 'XLI', 'XLK', 'XLP', 'XLU', 'XLV', 'XLY'],
  backtestPeriod: { start: '2000-01-03', end: '2026-01-01' },
  benchmarkSymbol: 'SPY',
  benchmarkName: 'SPDR S&P 500 ETF Trust',
  source: 'yfinance',
  executionMode: 'weights',
  maxPositionSize: 0.25,
  rebalancePolicy: { frequency: 'D' },
  indicators: [],
};

export class MACDTrend extends WeightsStrategy {
  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  computeSignals(): Frame {
    const p = paramsFor('macd-trend', this.config);
    const below = p.mode === 'long-short' ? -1 : 0;
    const close = this.data.getFeature('adj_close');
    const emaFast = close.ewmMean(p.fast, false);
    const emaSlow = close.ewmMean(p.slow, false);
    const macd = emaFast.zip(emaSlow, (f, s) => f - s);
    const signalLine = macd.ewmMean(p.signal, false);
    return macd.zip(signalLine, (m, s, i, j) =>
      !isNum(close.values[i]![j]!) ? 0 : m > s ? 1 : m < s ? below : 0,
    );
  }

  computeWeights(): Frame {
    return equalWeightSigned(this.signals, paramsFor('macd-trend', this.config).cap);
  }
}
