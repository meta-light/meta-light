import { equalWeightSigned, type Frame } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { paramsFor } from '../../core/config';
import { confluenceScore, legacyConfig } from '../legacy/signals';

export const config: StrategyConfig = legacyConfig('SignalConfluence');

export class SignalConfluence extends WeightsStrategy {
  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  computeSignals(): Frame {
    const p = paramsFor('signal-confluence', this.config);
    const close = this.data.getFeature('close');
    const high = this.data.getFeature('high');
    const low = this.data.getFeature('low');
    return close.mapCols((col, inst) => {
      const s = confluenceScore(col, high.col(inst), low.col(inst), p);
      const short = p.mode === 'long-short';
      let side = 0;
      return s.score.map((score, t) => {
        const ready =
          s.strength[t]! >= p.minStrength && s.confidence[t]! >= p.minConfidence && s.aligned[t]!;
        if (Number.isNaN(score)) side = 0;
        else if (side !== 1 && score > p.entry && ready) side = 1;
        else if (short && side !== -1 && score < -p.entry && ready) side = -1;
        else if (side === 1 && score < p.exit) side = 0;
        else if (side === -1 && score > -p.exit) side = 0;
        return side;
      });
    });
  }

  computeWeights(): Frame {
    return equalWeightSigned(this.signals, this.config.maxPositionSize ?? 1);
  }
}
