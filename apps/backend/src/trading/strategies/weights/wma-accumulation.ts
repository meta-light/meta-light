import { type Frame } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { holdUntil } from '../../cycle/indicators';
import { PARAMS, paramsFor } from '../../core/config';
import { sma } from '../../engine/data';

const { w200: W200, w300: W300, w350: W350 } = PARAMS['wma-accumulation'];

export const config: StrategyConfig = {
  strategyName: 'WMAAccumulation',
  strategyType: 'Long / Cash',
  initialCapital: 100_000,
  instruments: ['BTC-USD'],
  backtestPeriod: { start: '2010-07-01', end: '2027-01-01' },
  benchmarkSymbol: 'BTC-USD',
  benchmarkName: 'Bitcoin buy and hold',
  source: 'coinmetrics',
  executionMode: 'weights',
  maxPositionSize: 1,
  rebalancePolicy: { frequency: 'D' },
  indicators: [{ function: 'SMA', priceCols: ['close'], params: { periods: [W200, W300, W350] } }],
};

/**
 * Scales into BTC as price falls through the long weekly SMAs (half below the 200W, 3/4 below the
 * 300W or 20% under the 200W, all-in below the 350W) and holds until price doubles the 200W.
 */
export class WMAAccumulation extends WeightsStrategy {
  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  computeSignals(): Frame {
    const k = paramsFor('wma-accumulation', this.config);
    const close = this.data.getFeature('adj_close');
    return close.mapCols((px) => {
      const a = sma(px, k.w200);
      const b = sma(px, k.w300);
      const d = sma(px, k.w350);
      const entry = px.map((p, i) =>
        p < d[i]!
          ? k.below350
          : p < b[i]! || p < k.deepDiscount * a[i]!
            ? k.below300
            : p < a[i]!
              ? k.below200
              : 0,
      );
      return holdUntil(entry, px.map((p, i) => p >= k.exitMultiple * a[i]!));
    });
  }

  computeWeights(): Frame {
    return this.signals;
  }
}
