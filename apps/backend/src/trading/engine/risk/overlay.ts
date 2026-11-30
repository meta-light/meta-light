import type { Frame } from '../../core/frame';
import type { StrategyConfig } from '../../core/types';
import { RiskModel, RiskModelChain } from './base';
import { defaultRiskModel } from './factory';
import { cloneFrame } from './util';
import { VolTargetModel } from './vol-target';

export interface Overlay {
  /** Yearly vol to scale the book to, as if fully invested; positions scale by at most `lev`. */
  vol: number;
  lookback: number;
  every: 'D' | 'W' | 'M';
  /** Bars in the SMA a long needs price above (a short, below). Counts bars, so 200 on 4h is ~33 days. */
  trend: number;
  /** Most the vol target may scale a position up by. Above 1 borrows; gross weight can reach cap × lev. */
  lev: number;
}

export const OVERLAY_OFF: Overlay = { vol: 0, lookback: 30, every: 'W', trend: 0, lev: 1 };

const RESCORE = { D: 'D', W: 'W-MON', M: 'BMS' } as const;

export function parseOverlay(raw: unknown): Overlay {
  const given = (raw ?? {}) as Partial<Overlay>;
  const unknown = Object.keys(given).filter((k) => !Object.hasOwn(OVERLAY_OFF, k));
  if (unknown.length) throw new Error(`no overlay knob ${unknown.join(', ')}; there are ${Object.keys(OVERLAY_OFF).join(', ')}`);
  const o = { ...OVERLAY_OFF, ...given };
  if (!(o.vol >= 0)) throw new Error(`overlay.vol must be >= 0, got ${o.vol}`);
  if (!(Number.isInteger(o.lookback) && o.lookback > 1)) throw new Error(`overlay.lookback must be an integer > 1`);
  if (!Object.hasOwn(RESCORE, o.every)) throw new Error(`overlay.every must be D, W or M, got ${o.every}`);
  if (!(o.trend === 0 || (Number.isInteger(o.trend) && o.trend > 1)))
    throw new Error(`overlay.trend must be 0 or an integer > 1, got ${o.trend}`);
  if (!(o.lev >= 1)) throw new Error(`overlay.lev must be >= 1, got ${o.lev}`);
  return o;
}

export class TrendFilter extends RiskModel {
  constructor(readonly period: number) {
    super();
  }

  // Risk models only see returns, so the price path is rebuilt as a growth index; its ratio to its SMA is unchanged.
  adjust(weights: Frame, returns: Frame): Frame {
    const out = cloneFrame(weights);
    weights.columns.forEach((c, j) => {
      const r = returns.colIndex(c);
      if (r < 0) return;
      let level = 1;
      let sum = 0;
      const window: number[] = [];
      for (let i = 0; i < weights.length; i++) {
        const ret = returns.values[i]?.[r] ?? NaN;
        if (Number.isFinite(ret)) level *= 1 + ret;
        window.push(level);
        sum += level;
        if (window.length > this.period) sum -= window.shift()!;
        const w = out.values[i]![j]!;
        // Until the SMA forms there is no regime to read, so the position stays out.
        const above = window.length < this.period ? null : level > sum / this.period;
        if ((w > 0 && above !== true) || (w < 0 && above !== false)) out.values[i]![j] = 0;
      }
    });
    return out;
  }
}

export const overlayOn = (o: Overlay): boolean => o.vol > 0 || o.trend > 0;

export function overlayRiskModel(config: StrategyConfig, o: Overlay): RiskModel {
  const models = [
    defaultRiskModel(config),
    o.trend ? new TrendFilter(o.trend) : null,
    o.vol ? new VolTargetModel({ targetVol: o.vol, lookback: o.lookback, maxLeverage: o.lev, rebalanceFreq: RESCORE[o.every] }) : null,
  ].filter((m): m is RiskModel => m !== null);
  return new RiskModelChain(models);
}
