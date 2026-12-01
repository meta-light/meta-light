import { type Bar, type StrategyConfig } from '../../core/types';
import { OrdersStrategy } from '../../core/strategy';
import { round2 } from '../../core/indicators';
import { paramsFor } from '../../core/config';
import { bps, orderConfig, PER_SHARE, sellMarket, windowExtreme } from './templates';

export interface BreakoutOrderParams {
  lookback: number;
  stopBuffer: number;
  limitBuffer: number | null;
  size: number;
  expires: number;
  hold: number;
}

export function breakoutOrders(
  defaults: StrategyConfig,
  params: (config: StrategyConfig) => BreakoutOrderParams,
) {
  return class extends OrdersStrategy {
    static readonly config: StrategyConfig = defaults;

    private barCount: Record<string, number> = {};
    private entryBar: Record<string, number> = {};

    constructor(cfg: StrategyConfig = defaults) {
      super(cfg);
    }

    computeOrders(
      date: string,
      bars: Record<string, Bar>,
      positions: Record<string, number>,
      nav: number,
    ): void {
      const p = params(this.config);
      const close = this.data.getFeature('adj_close');
      const idx = close.rowIndex(date);
      if (idx < 0 || idx < p.lookback + 1) return;

      for (const inst of this.instruments) {
        this.barCount[inst] = (this.barCount[inst] ?? 0) + 1;
        const bar = bars[inst]!;
        const pos = positions[inst] ?? 0;

        if (pos > 0 && !(inst in this.entryBar)) this.entryBar[inst] = this.barCount[inst]!;
        if (pos === 0) delete this.entryBar[inst];

        if (pos > 0 && this.barCount[inst]! - (this.entryBar[inst] ?? 0) >= p.hold) {
          this.cancelAll(inst);
          this.submit(sellMarket(inst, pos));
          delete this.entryBar[inst];
          continue;
        }

        if (pos === 0 && !this.hasPending(inst)) {
          const priorHigh = windowExtreme(close.col(inst), idx - p.lookback, idx, 'max');
          if (Number.isNaN(priorHigh)) continue;
          const stopPrice = round2(priorHigh * (1 + p.stopBuffer));
          const shares = this.unitsFor(inst, nav * p.size, bar.close);
          if (shares > 0) {
            const base = { instrument: inst, side: 'buy', quantity: shares } as const;
            this.submit(
              p.limitBuffer === null
                ? { ...base, orderType: 'stop', stopPrice, expiresAfterBars: p.expires }
                : {
                    ...base,
                    orderType: 'stop_limit',
                    stopPrice,
                    limitPrice: round2(stopPrice * (1 + p.limitBuffer)),
                    expiresAfterBars: p.expires,
                  },
            );
          }
        }
      }
    }
  };
}

export class StopBreakoutEntry extends breakoutOrders(
  orderConfig({
    strategyName: 'StopBreakoutEntry',
    maxPositionSize: 0.2,
    slippage: bps(5.0),
    commission: PER_SHARE,
  }),
  (c) => paramsFor('stop-breakout-entry', c),
) {}

export class StopLimitBreakout extends breakoutOrders(
  orderConfig({
    strategyName: 'StopLimitBreakout',
    maxPositionSize: 0.2,
    slippage: bps(4.0),
    commission: bps(1.0),
  }),
  (c) => paramsFor('stop-limit-breakout', c),
) {}
