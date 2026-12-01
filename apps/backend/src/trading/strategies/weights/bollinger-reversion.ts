import { equalWeightSigned, type Frame } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { paramsFor } from '../../core/config';

export const config: StrategyConfig = {
  strategyName: 'BollingerReversion',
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

export class BollingerReversion extends WeightsStrategy {
  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  computeSignals(): Frame {
    const p = paramsFor('bollinger-reversion', this.config);
    const short = p.mode === 'long-short';
    const close = this.data.getFeature('adj_close');
    const mid = close.rollingMean(p.period);
    const std = close.rollingStd(p.period);
    const lower = mid.zip(std, (m, s) => m - p.nStd * s);
    const upper = mid.zip(std, (m, s) => m + p.nStd * s);
    return close.mapCols((col, inst) => {
      const lo = lower.col(inst);
      const hi = upper.col(inst);
      const mi = mid.col(inst);
      let side = 0;
      return col.map((c, t) => {
        if (Number.isNaN(lo[t]!) || Number.isNaN(mi[t]!)) side = 0;
        else if (side === 0 && c < lo[t]!) side = 1;
        else if (short && side === 0 && c > hi[t]!) side = -1;
        else if (side === 1 && c > mi[t]!) side = 0;
        else if (side === -1 && c < mi[t]!) side = 0;
        return side;
      });
    });
  }

  computeWeights(): Frame {
    return equalWeightSigned(this.signals, paramsFor('bollinger-reversion', this.config).cap);
  }
}
