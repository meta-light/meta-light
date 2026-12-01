import { equalWeightSigned, type Frame } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { type Mode, type Params, paramsFor, type StrategyId } from '../../core/config';
import {
  adxScore,
  bollingerScore,
  combinedMomentumScore,
  emaCrossoverScore,
  type LegacyScore,
  liquidityScore,
  macdScore,
  meanReversionScore,
  patternScore,
  positions,
  rsiScore,
  smaCrossoverScore,
  legacyConfig,
  stochasticScore,
} from '../legacy/signals';

type ThresholdId = {
  [I in StrategyId]: Params<I> extends { threshold: number; mode: Mode; cap: number } ? I : never;
}[StrategyId];

/** One instrument's columns. The close-only scores read adjClose; the high/low ones read raw close. */
export interface LegacyBars {
  adjClose: readonly number[];
  close: readonly number[];
  high: readonly number[];
  low: readonly number[];
}

export function legacyStrategy<K extends ThresholdId>(
  id: K,
  strategyName: string,
  score: (bars: LegacyBars, p: Params<K>) => LegacyScore,
) {
  const defaults = legacyConfig(strategyName);
  return class extends WeightsStrategy {
    static readonly config: StrategyConfig = defaults;

    constructor(cfg: StrategyConfig = defaults) {
      super(cfg);
    }

    computeSignals(): Frame {
      const p = paramsFor(id, this.config);
      const [adjClose, close, high, low] = (['adj_close', 'close', 'high', 'low'] as const).map((f) =>
        this.data.getFeature(f),
      );
      return adjClose!.mapCols((col, inst) =>
        positions(
          score({ adjClose: col, close: close!.col(inst), high: high!.col(inst), low: low!.col(inst) }, p),
          p.threshold,
          p.mode,
        ),
      );
    }

    computeWeights(): Frame {
      return equalWeightSigned(this.signals, paramsFor(id, this.config).cap);
    }
  };
}

export class SMACrossover extends legacyStrategy('sma-crossover', 'SMACrossover', (b, p) =>
  smaCrossoverScore(b.adjClose, p),
) {}

export class EMACrossover extends legacyStrategy('ema-crossover', 'EMACrossover', (b, p) =>
  emaCrossoverScore(b.adjClose, p),
) {}

export class RSIOversoldOverbought extends legacyStrategy(
  'rsi-oversold-overbought',
  'RSIOversoldOverbought',
  (b, p) => rsiScore(b.adjClose, p),
) {}

export class MACDSignal extends legacyStrategy('macd-signal', 'MACDSignal', (b, p) =>
  macdScore(b.adjClose, p),
) {}

export class BollingerBands extends legacyStrategy('bollinger-bands', 'BollingerBands', (b, p) =>
  bollingerScore(b.adjClose, p),
) {}

export class StochasticOscillator extends legacyStrategy(
  'stochastic-oscillator',
  'StochasticOscillator',
  (b, p) => stochasticScore(b.close, b.high, b.low, p),
) {}

export class ADXTrend extends legacyStrategy('adx-trend', 'ADXTrend', (b, p) =>
  adxScore(b.close, b.high, b.low, p),
) {}

export class CombinedMomentum extends legacyStrategy('combined-momentum', 'CombinedMomentum', (b, p) =>
  combinedMomentumScore(b.close, b.high, b.low, p),
) {}

export class PatternRecognition extends legacyStrategy('pattern-recognition', 'PatternRecognition', (b) =>
  patternScore(b.adjClose),
) {}

export class MeanReversion extends legacyStrategy('mean-reversion', 'MeanReversion', (b, p) =>
  meanReversionScore(b.adjClose, p),
) {}

export class LiquidityBased extends legacyStrategy('liquidity-based', 'LiquidityBased', (b, p) =>
  liquidityScore(b.adjClose, p),
) {}
