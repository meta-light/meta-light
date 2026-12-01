import { type Frame } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { holdUntil, puellMultiple } from '../../cycle/indicators';
import { PARAMS, paramsFor } from '../../core/config';
import { sma } from '../../engine/data';

export const config: StrategyConfig = {
  strategyName: 'CycleConfluence',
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
  indicators: [{ function: 'SMA', priceCols: ['close'], params: { periods: [PARAMS['cycle-confluence'].w200] } }],
  series: ['mvrv', 'fear_greed', 'miner_revenue'],
};

/** [value, isBottomish] per signal; NaN values are left out of the score rather than counted as "no". */
type Flag = (i: number) => [number, boolean];

/**
 * Exposure ratchets up to the share of bottom signals firing (price under the 200W SMA, MVRV < 1,
 * Puell < 0.5, Fear & Greed < 20) and is held until price doubles the 200W or MVRV tops 2.5.
 */
export class CycleConfluence extends WeightsStrategy {
  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  computeSignals(): Frame {
    const k = paramsFor('cycle-confluence', this.config);
    const f = (name: string) => this.data.getFeature(name);
    const close = f('adj_close');
    return close.mapCols((px, c) => {
      const w200 = sma(px, k.w200);
      const mvrv = f('mvrv').col(c);
      const fg = f('fear_greed').col(c);
      const puell = puellMultiple(f('miner_revenue').col(c), k.puellWindow);
      const flags: Flag[] = [
        (i) => [w200[i]!, px[i]! < w200[i]!],
        (i) => [mvrv[i]!, mvrv[i]! < k.mvrvBelow],
        (i) => [puell[i]!, puell[i]! < k.puellBelow],
        (i) => [fg[i]!, fg[i]! < k.fearGreedBelow],
      ];
      const score = px.map((_, i) => {
        const live = flags.map((g) => g(i)).filter(([v]) => Number.isFinite(v));
        return live.length ? live.filter(([, hit]) => hit).length / live.length : 0;
      });
      return holdUntil(
        score,
        px.map((p, i) => p >= k.exitMultiple * w200[i]! || mvrv[i]! > k.exitMvrvAbove),
      );
    });
  }

  computeWeights(): Frame {
    return this.signals;
  }
}
