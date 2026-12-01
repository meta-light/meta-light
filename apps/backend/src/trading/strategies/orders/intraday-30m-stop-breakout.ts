import { type Bar, type StrategyConfig } from '../../core/types';
import { isNum } from '../../core/frame';
import { OrdersStrategy } from '../../core/strategy';
import { round2 } from '../../core/indicators';
import { paramsFor } from '../../core/config';

export const config: StrategyConfig = {
  strategyName: 'IntradayStopBreakout30m',
  strategyType: 'Intraday Breakout',
  initialCapital: 100_000,
  instruments: ['SPY', 'QQQ', 'IWM'],
  backtestPeriod: { start: '2026-05-16', end: '2026-07-11' },
  granularity: '30m',
  benchmarkSymbol: 'SPY',
  benchmarkName: 'SPDR S&P 500 ETF Trust',
  source: 'yfinance',
  executionMode: 'orders',
  maxPositionSize: 0.25,
  indicators: [],
  slippage: { type: 'fixed_bps', bps: 2.0 },
  commission: { type: 'per_share', costPerShare: 0.005, minPerOrder: 1.0 },
};

export class IntradayStopBreakout30m extends OrdersStrategy {
  private barCount: Record<string, number> = {};
  private entryBar: Record<string, number> = {};

  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  computeOrders(
    date: string,
    bars: Record<string, Bar>,
    positions: Record<string, number>,
    nav: number,
  ): void {
    const p = paramsFor('intraday-30m-stop-breakout', this.config);
    if (Number.isNaN(nav) || nav <= 0) return;

    const high = this.data.getFeature('high');
    const posIdx = high.rowIndex(date);
    if (posIdx < 0 || posIdx < p.lookback) return;

    for (const inst of this.instruments) {
      this.barCount[inst] = (this.barCount[inst] ?? 0) + 1;
      const close = bars[inst]!.close;
      if (Number.isNaN(close) || close <= 0) continue;

      const pos = positions[inst] ?? 0;

      if (pos > 0) {
        const held = this.barCount[inst]! - (this.entryBar[inst] ?? 0);
        if (held >= p.hold) {
          this.cancelAll(inst);
          this.submit({
            instrument: inst,
            side: 'sell',
            quantity: pos,
            orderType: 'market',
          });
          delete this.entryBar[inst];
        }
        continue;
      }

      const window = high
        .col(inst)
        .slice(posIdx - p.lookback, posIdx)
        .filter(isNum);
      const priorHigh = window.length ? Math.max(...window) : NaN;
      if (Number.isNaN(priorHigh) || priorHigh <= 0) continue;

      const shares = this.unitsFor(inst, nav * p.size, close);
      if (shares > 0) {
        this.submit({
          instrument: inst,
          side: 'buy',
          quantity: shares,
          orderType: 'stop',
          stopPrice: round2(priorHigh * p.stopAt),
          expiresAfterBars: p.expires,
        });
        this.entryBar[inst] = this.barCount[inst]!;
      }
    }
  }
}
