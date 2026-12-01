import { type Bar, type StrategyConfig } from '../../core/types';
import { OrdersStrategy } from '../../core/strategy';
import { round2 } from '../../core/indicators';
import { rsi } from '../../engine/data';
import { type Entry, type Mode, paramsFor, type Protect } from '../../core/config';
import { bps, cached, closeMarket, entryOrder, mirror, orderConfig, PER_SHARE, protectOrder } from './templates';

export interface RsiOrderParams {
  period: number;
  entryBelow: number;
  exitAbove: number | null;
  size: number;
  entry: Entry;
  protect: Protect;
  takeProfit: { at: number; expires: number } | null;
  entryGuard: 'pending' | 'flag';
  mode?: Mode;
}

/**
 * Enter below an RSI level, then guard, take profit, or exit above a higher level. In long-short, also short
 * above 100 - entryBelow and cover below 100 - exitAbove.
 */
export function rsiOrders(defaults: StrategyConfig, params: (config: StrategyConfig) => RsiOrderParams) {
  return class extends OrdersStrategy {
    static readonly config: StrategyConfig = defaults;

    private flag: Record<string, boolean> = {};
    private rsi = cached((px) => px.mapCols((c) => rsi(c, params(this.config).period)));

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
      const rsiFrame = this.rsi(this.data.getFeature('adj_close'));
      if (!rsiFrame.has(date)) return;

      for (const inst of this.instruments) {
        const value = rsiFrame.at(date, inst);
        if (Number.isNaN(value)) continue;

        const bar = bars[inst]!;
        const pos = positions[inst] ?? 0;

        if (pos === 0) this.flag[inst] = false;
        const clear = p.entryGuard === 'pending' ? !this.hasPending(inst) : !this.flag[inst];

        const side = value < p.entryBelow ? 1 : p.mode === 'long-short' && value > 100 - p.entryBelow ? -1 : 0;
        const long = pos > 0;

        if (pos === 0 && side !== 0 && clear) {
          const shares = this.unitsFor(inst, nav * p.size, bar.close);
          if (shares > 0) {
            this.submit(entryOrder(inst, shares, bar.close, p.entry, side > 0 ? 'buy' : 'sell'));
            if (p.entryGuard === 'flag') this.flag[inst] = true;
          }
        } else if (p.protect.kind !== 'none' && pos !== 0 && !this.flag[inst]) {
          const order = protectOrder(inst, pos, bar, this.broker.getAverageEntryPrice(inst), p.protect);
          if (order) {
            this.submit(order);
            this.flag[inst] = true;
          }
        } else if (p.takeProfit && pos !== 0 && !this.hasPending(inst)) {
          const entry = this.broker.getAverageEntryPrice(inst) || bar.close;
          this.submit({
            instrument: inst,
            side: long ? 'sell' : 'buy',
            quantity: Math.abs(pos),
            orderType: 'limit',
            limitPrice: round2(entry * mirror(p.takeProfit.at, long)),
            expiresAfterBars: p.takeProfit.expires,
          });
        } else if (p.exitAbove !== null && pos !== 0 && (long ? value > p.exitAbove : value < 100 - p.exitAbove)) {
          this.cancelAll(inst);
          this.submit(closeMarket(inst, pos));
          this.flag[inst] = false;
        }
      }
    }
  };
}

const RSI_14: StrategyConfig['indicators'] = [
  { function: 'RSI', priceCols: ['close'], params: { periods: [14] } },
];

export class MarketRSIReversion extends rsiOrders(
  orderConfig({
    strategyName: 'MarketRSIReversion',
    maxPositionSize: 0.2,
    indicators: RSI_14,
    slippage: bps(5.0),
    commission: bps(1.0),
  }),
  (c) => paramsFor('market-rsi-reversion', c),
) {}

export class BracketRSIReversion extends rsiOrders(
  orderConfig({
    strategyName: 'BracketRSIReversion',
    indicators: RSI_14,
    slippage: bps(5.0),
    commission: bps(1.0),
  }),
  (c) => paramsFor('bracket-rsi-reversion', c),
) {}

export class TrailingStopRSI extends rsiOrders(
  orderConfig({
    strategyName: 'TrailingStopRSI',
    indicators: RSI_14,
    slippage: bps(5.0),
    commission: bps(1.0),
  }),
  (c) => paramsFor('trailing-stop-rsi', c),
) {}

export class LimitRSIDipBuyer extends rsiOrders(
  orderConfig({
    strategyName: 'LimitRSIDip',
    indicators: RSI_14,
    slippage: bps(3.0),
    commission: bps(1.0),
  }),
  (c) => paramsFor('limit-rsi-dip', c),
) {}

export class IntradayBracketReversion5m extends rsiOrders(
  orderConfig({
    strategyName: 'IntradayBracketReversion5m',
    strategyType: 'Intraday Mean Reversion',
    backtestPeriod: { start: '2026-06-10', end: '2026-07-11' },
    granularity: '5m',
    indicators: RSI_14,
    slippage: bps(2.0),
    commission: PER_SHARE,
  }),
  (c) => paramsFor('intraday-5m-bracket-reversion', c),
) {}
