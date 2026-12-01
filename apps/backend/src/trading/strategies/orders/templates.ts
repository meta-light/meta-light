import { type Bar, type Order, type OrderSide, type StrategyConfig } from '../../core/types';
import { type Frame, isNum } from '../../core/frame';
import { round2 } from '../../core/indicators';
import type { Entry, Protect } from '../../core/config';

export const PER_SHARE: StrategyConfig['commission'] = {
  type: 'per_share',
  costPerShare: 0.005,
  minPerOrder: 1.0,
};
export const bps = (n: number) => ({ type: 'fixed_bps', bps: n }) as const;

export function orderConfig({
  strategyName,
  strategyType,
  instruments = ['SPY', 'QQQ', 'IWM'],
  backtestPeriod = { start: '2001-01-03', end: '2026-01-01' },
  granularity,
  maxPositionSize = 0.25,
  indicators = [],
  slippage,
  commission,
}: Partial<StrategyConfig> &
  Pick<StrategyConfig, 'strategyName' | 'slippage' | 'commission'>): StrategyConfig {
  return {
    strategyName,
    ...(strategyType && { strategyType }),
    initialCapital: 100_000,
    instruments,
    backtestPeriod,
    ...(granularity && { granularity }),
    benchmarkSymbol: 'SPY',
    benchmarkName: 'SPDR S&P 500 ETF Trust',
    source: 'yfinance',
    executionMode: 'orders',
    maxPositionSize,
    indicators,
    slippage,
    commission,
  };
}

export function windowExtreme(
  xs: readonly number[],
  from: number,
  to: number,
  pick: 'max' | 'min',
): number {
  const win = xs.slice(from, to).filter(isNum);
  if (!win.length) return NaN;
  return pick === 'max' ? Math.max(...win) : Math.min(...win);
}

export function cached(build: (px: Frame) => Frame) {
  let src: Frame | null = null;
  let out: Frame | null = null;
  return (px: Frame): Frame => {
    if (src !== px) {
      src = px;
      out = build(px);
    }
    return out!;
  };
}

export function sellMarket(instrument: string, quantity: number): Order {
  return { instrument, side: 'sell', quantity, orderType: 'market' };
}

/** Mirrors a price multiplier for a short, so a 0.97 stop below a long is 1.03 above a short. */
export const mirror = (k: number, long: boolean): number => (long ? k : 2 - k);

export function closeMarket(instrument: string, position: number): Order {
  return { instrument, side: position > 0 ? 'sell' : 'buy', quantity: Math.abs(position), orderType: 'market' };
}

export function entryOrder(instrument: string, quantity: number, close: number, e: Entry, side: OrderSide = 'buy'): Order {
  const base = { instrument, side, quantity } as const;
  const long = side === 'buy';
  switch (e.kind) {
    case 'market':
      return { ...base, orderType: 'market' };
    case 'bracket':
      return {
        ...base,
        orderType: 'bracket',
        bracket: {
          takeProfitPrice: round2(close * mirror(e.takeProfit, long)),
          stopLossPrice: round2(close * mirror(e.stopLoss, long)),
        },
      };
    case 'limit':
      return {
        ...base,
        orderType: 'limit',
        limitPrice: round2(close * mirror(e.at, long)),
        expiresAfterBars: e.expires,
      };
  }
}

export function protectOrder(
  instrument: string,
  position: number,
  bar: Bar,
  entryPrice: number | null,
  p: Protect,
): Order | null {
  const long = position > 0;
  const base = { instrument, side: long ? 'sell' : 'buy', quantity: Math.abs(position) } as const;
  switch (p.kind) {
    case 'none':
      return null;
    case 'stop':
      return entryPrice === null
        ? null
        : { ...base, orderType: 'stop', stopPrice: round2(entryPrice * mirror(p.stop, long)) };
    case 'stop_limit':
      return entryPrice === null
        ? null
        : {
            ...base,
            orderType: 'stop_limit',
            stopPrice: round2(entryPrice * mirror(p.stop, long)),
            limitPrice: round2(entryPrice * mirror(p.limit, long)),
          };
    case 'trail':
      return { ...base, orderType: 'stop_trail', trailPercent: p.percent };
    case 'trail_limit':
      return {
        ...base,
        orderType: 'stop_trail_limit',
        trailAmount: round2(bar.close * p.trail),
        limitOffset: round2(bar.close * p.offset),
      };
  }
}
