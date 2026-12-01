import { type Bar, type StrategyConfig } from '../../core/types';
import { OrdersStrategy } from '../../core/strategy';
import { sma } from '../../engine/data';
import { type Entry, type Mode, paramsFor, type Protect } from '../../core/config';
import { bps, cached, closeMarket, entryOrder, orderConfig, PER_SHARE, protectOrder } from './templates';

export interface CrossoverOrderParams {
  fast: number;
  slow: number;
  size: number;
  entry: Entry;
  protect: Protect;
  skipIfPending: boolean;
  cancelOnExit: boolean;
  mode?: Mode;
}

export function crossoverOrders(
  defaults: StrategyConfig,
  params: (config: StrategyConfig) => CrossoverOrderParams,
) {
  return class extends OrdersStrategy {
    static readonly config: StrategyConfig = defaults;

    private prevSignal: Record<string, number> = {};
    private protected_: Record<string, boolean> = {};
    private fastMa = cached((px) => px.mapCols((c) => sma(c, params(this.config).fast)));
    private slowMa = cached((px) => px.mapCols((c) => sma(c, params(this.config).slow)));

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
      const px = this.data.getFeature('adj_close');
      const fastMa = this.fastMa(px);
      const slowMa = this.slowMa(px);
      if (!fastMa.has(date)) return;

      for (const inst of this.instruments) {
        const fast = fastMa.at(date, inst);
        const slow = slowMa.at(date, inst);
        if (Number.isNaN(fast) || Number.isNaN(slow)) continue;

        const bar = bars[inst]!;
        const pos = positions[inst] ?? 0;
        const signal = fast > slow ? 1 : p.mode === 'long-short' && fast < slow ? -1 : 0;
        const prev = this.prevSignal[inst] ?? 0;
        const enter = (): void => {
          const shares = this.unitsFor(inst, nav * p.size, bar.close);
          if (shares > 0) this.submit(entryOrder(inst, shares, bar.close, p.entry, signal > 0 ? 'buy' : 'sell'));
        };

        if (pos === 0) this.protected_[inst] = false;

        if (signal !== 0 && prev !== signal && pos === 0 && !(p.skipIfPending && this.hasPending(inst))) {
          enter();
        } else if (p.protect.kind !== 'none' && pos !== 0 && !this.protected_[inst]) {
          const order = protectOrder(inst, pos, bar, this.broker.getAverageEntryPrice(inst), p.protect);
          if (order) {
            this.submit(order);
            this.protected_[inst] = true;
          }
        } else if (pos !== 0 && prev !== signal && prev === Math.sign(pos)) {
          if (p.cancelOnExit) this.cancelAll(inst);
          this.submit(closeMarket(inst, pos));
          this.protected_[inst] = false;
          if (signal !== 0) enter();
        }

        this.prevSignal[inst] = signal;
      }
    }
  };
}

const SMA_20_50: StrategyConfig['indicators'] = [
  { function: 'SMA', priceCols: ['close'], params: { periods: [20, 50] } },
];

export class MarketSMACrossover extends crossoverOrders(
  orderConfig({
    strategyName: 'MarketSMACross',
    indicators: SMA_20_50,
    slippage: bps(5.0),
    commission: PER_SHARE,
  }),
  (c) => paramsFor('market-sma-cross', c),
) {}

export class SignalChangeRotationOrders extends crossoverOrders(
  orderConfig({
    strategyName: 'SignalChangeRotationOrders',
    strategyType: 'Long / Cash',
    maxPositionSize: 0.2,
    indicators: SMA_20_50,
    slippage: bps(3.0),
    commission: PER_SHARE,
  }),
  (c) => paramsFor('signal-change-rotation-orders', c),
) {}

export class BracketTrend extends crossoverOrders(
  orderConfig({
    strategyName: 'BracketTrend',
    indicators: SMA_20_50,
    slippage: bps(5.0),
    commission: PER_SHARE,
  }),
  (c) => paramsFor('bracket-trend', c),
) {}

export class ProtectiveStopLoss extends crossoverOrders(
  orderConfig({
    strategyName: 'ProtectiveStopLoss',
    indicators: SMA_20_50,
    slippage: bps(5.0),
    commission: PER_SHARE,
  }),
  (c) => paramsFor('stop-loss-protection', c),
) {}

export class StopLimitProtection extends crossoverOrders(
  orderConfig({
    strategyName: 'StopLimitProtection',
    indicators: SMA_20_50,
    slippage: bps(5.0),
    commission: PER_SHARE,
  }),
  (c) => paramsFor('stop-limit-protection', c),
) {}

export class TrailingStopLimitTrend extends crossoverOrders(
  orderConfig({
    strategyName: 'TrailingStopLimit',
    indicators: SMA_20_50,
    slippage: bps(5.0),
    commission: bps(1.0),
  }),
  (c) => paramsFor('trailing-stop-limit', c),
) {}

export class TrailingStopTrend extends crossoverOrders(
  orderConfig({
    strategyName: 'TrailingStopTrend',
    indicators: SMA_20_50,
    slippage: bps(5.0),
    commission: PER_SHARE,
  }),
  (c) => paramsFor('trailing-stop-trend', c),
) {}
