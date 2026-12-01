import { type Bar, type StrategyConfig } from '../../core/types';
import { compactDate, round2 } from '../../core/indicators';
import { OrdersStrategy } from '../../core/strategy';
import { paramsFor } from '../../core/config';

export const config: StrategyConfig = {
  strategyName: 'OCODipOrBreakout',
  initialCapital: 100_000,
  instruments: ['SPY', 'QQQ', 'IWM'],
  backtestPeriod: { start: '2001-01-03', end: '2026-01-01' },
  benchmarkSymbol: 'SPY',
  benchmarkName: 'SPDR S&P 500 ETF Trust',
  source: 'yfinance',
  executionMode: 'orders',
  maxPositionSize: 0.2,
  indicators: [],
  slippage: { type: 'fixed_bps', bps: 5.0 },
  commission: { type: 'per_share', costPerShare: 0.005, minPerOrder: 1.0 },
};

export class OCODipOrBreakout extends OrdersStrategy {
  private barCount: Record<string, number> = {};
  private entryBar: Record<string, number> = {};
  private ocoLive: Record<string, boolean> = {};

  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  computeOrders(
    date: string,
    bars: Record<string, Bar>,
    positions: Record<string, number>,
    nav: number,
  ): void {
    const p = paramsFor('oco-dip-or-breakout', this.config);
    for (const inst of this.instruments) {
      const count = (this.barCount[inst] = (this.barCount[inst] ?? 0) + 1);
      const bar = bars[inst]!;
      const pos = positions[inst] ?? 0;

      if (pos > 0 && this.ocoLive[inst]) {
        this.ocoLive[inst] = false;
        this.entryBar[inst] = count;
      }

      if (pos === 0) {
        delete this.entryBar[inst];
        if (this.ocoLive[inst] && !this.hasPending(inst))
          this.ocoLive[inst] = false;
      }

      if (pos > 0 && count - (this.entryBar[inst] ?? 0) >= p.hold) {
        this.cancelAll(inst);
        this.submit({
          instrument: inst,
          side: 'sell',
          quantity: pos,
          orderType: 'market',
        });
        delete this.entryBar[inst];
        continue;
      }

      if (pos === 0 && !this.ocoLive[inst]) {
        if (count % p.every !== 0) continue;

        const shares = this.unitsFor(inst, nav * p.size, bar.close);
        if (shares <= 0) continue;

        const ocoPairId = `${inst}_${compactDate(date)}_dip_or_breakout`;
        this.submit({
          instrument: inst,
          side: 'buy',
          quantity: shares,
          orderType: 'oco',
          limitPrice: round2(bar.close * p.dip),
          ocoPairId,
          expiresAfterBars: p.expires,
        });
        this.submit({
          instrument: inst,
          side: 'buy',
          quantity: shares,
          orderType: 'oco',
          stopPrice: round2(bar.close * p.breakout),
          ocoPairId,
          expiresAfterBars: p.expires,
        });
        this.ocoLive[inst] = true;
      }
    }
  }
}
