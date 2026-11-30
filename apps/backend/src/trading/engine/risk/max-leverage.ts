import type { Frame } from '../../core/frame';
import { RiskModel } from './base';
import { cloneFrame } from './util';

export class AssetLeverageCap extends RiskModel {
  constructor(readonly max: Readonly<Record<string, number>>) {
    super();
  }

  adjust(weights: Frame): Frame {
    const out = cloneFrame(weights);
    weights.columns.forEach((c, j) => {
      const m = this.max[c];
      if (m == null) return;
      for (const row of out.values) if (Math.abs(row[j]!) > m) row[j] = Math.sign(row[j]!) * m;
    });
    return out;
  }
}
