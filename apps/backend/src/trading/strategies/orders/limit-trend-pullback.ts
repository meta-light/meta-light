import { type Bar, type StrategyConfig } from '../../core/types';
import { OrdersStrategy } from '../../core/strategy';
import { round2 } from '../../core/indicators';
import { paramsFor } from '../../core/config';
import { sma } from '../../engine/data';

export const config: StrategyConfig = {
  strategyName: 'LimitTrendPullback',
  initialCapital: 100_000,
  instruments: ['SPY', 'QQQ', 'IWM'],
  backtestPeriod: { start: '2001-01-03', end: '2026-01-01' },
  benchmarkSymbol: 'SPY',
  benchmarkName: 'SPDR S&P 500 ETF Trust',
  source: 'yfinance',
  executionMode: 'orders',
  maxPositionSize: 0.2,
  indicators: [
    { function: 'SMA', priceCols: ['close'], params: { periods: [50] } },
  ],
  slippage: { type: 'fixed_bps', bps: 3.0 },
  commission: { type: 'fixed_bps', bps: 1.0 },
};

export class LimitTrendPullback extends OrdersStrategy {
  private trends = new WeakMap<object, Record<string, number[]>>();

  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  private trend(inst: string, period: number): number[] {
    // Keyed on the data so a reused instance doesn't keep the previous backtest's SMA.
    let byInst = this.trends.get(this.data);
    if (!byInst) this.trends.set(this.data, (byInst = {}));
    return (byInst[inst] ??= sma(this.data.getFeature('adj_close').col(inst), period));
  }

  computeOrders(
    date: string,
    bars: Record<string, Bar>,
    positions: Record<string, number>,
    nav: number,
  ): void {
    const p = paramsFor('limit-trend-pullback', this.config);
    const close = this.data.getFeature('adj_close');
    const row = close.rowIndex(date);
    if (row < 0) return;

    for (const inst of this.instruments) {
      const trend = this.trend(inst, p.sma)[row]!;
      if (Number.isNaN(trend)) continue;

      const bar = bars[inst]!;
      const pos = positions[inst] ?? 0;
      const pending = this.hasPending(inst);

      if (pos === 0 && !pending && bar.close > trend) {
        const shares = this.unitsFor(inst, nav * p.size, bar.close);
        if (shares > 0) {
          this.submit({
            instrument: inst,
            side: 'buy',
            quantity: shares,
            orderType: 'limit',
            limitPrice: round2(bar.close * p.entry.at),
            expiresAfterBars: p.entry.expires,
          });
        }
      } else if (pos > 0 && bar.close < trend) {
        this.cancelAll(inst);
        this.submit({
          instrument: inst,
          side: 'sell',
          quantity: pos,
          orderType: 'market',
        });
      } else if (pos > 0 && !pending) {
        const entry = this.broker.getAverageEntryPrice(inst) || bar.close;
        this.submit({
          instrument: inst,
          side: 'sell',
          quantity: pos,
          orderType: 'limit',
          limitPrice: round2(entry * p.takeProfit.at),
          expiresAfterBars: p.takeProfit.expires,
        });
      }
    }
  }
}
