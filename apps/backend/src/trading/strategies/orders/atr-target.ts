import { averageTrueRange } from '../../core/indicators';
import { type Bar, type StrategyConfig } from '../../core/types';
import { type Frame } from '../../core/frame';
import { OrdersStrategy } from '../../core/strategy';
import { paramsFor } from '../../core/config';
import { windowExtreme } from './templates';

const positiveFinite = (v: number): boolean => Number.isFinite(v) && v > 0;

export function sizeFuturesContracts({
  nav,
  price,
  atr,
  multiplier,
  margin,
  riskFraction = 0.005,
  notionalCap = 0.25,
  marginCap = 0.15,
}: {
  nav: number;
  price: number;
  atr: number;
  multiplier: number;
  margin: number;
  riskFraction?: number;
  notionalCap?: number;
  marginCap?: number;
}): number {
  if (![nav, price, atr, multiplier].every(positiveFinite)) return 0;
  const limits = [
    Math.floor((nav * riskFraction) / (atr * multiplier)),
    Math.floor((nav * notionalCap) / (price * multiplier)),
  ];
  if (positiveFinite(margin)) limits.push(Math.floor((nav * marginCap) / margin));
  return Math.max(0, Math.min(...limits));
}

export function sizeStandardLots({
  nav,
  price,
  atr,
  multiplier,
  lotSize,
  riskFraction = 0.005,
  notionalCap = 0.2,
}: {
  nav: number;
  price: number;
  atr: number;
  multiplier: number;
  lotSize: number;
  riskFraction?: number;
  notionalCap?: number;
}): number {
  if (![nav, price, atr, multiplier, lotSize].every(positiveFinite)) return 0;
  const byRisk = Math.floor((nav * riskFraction) / (atr * multiplier * lotSize));
  const byNotional = Math.floor((nav * notionalCap) / (price * multiplier * lotSize));
  return Math.max(0, Math.min(byRisk, byNotional));
}

abstract class AtrTargetStrategy extends OrdersStrategy {
  private atrCache: Frame | null = null;

  protected abstract readonly warmup: number;
  protected abstract readonly atrWindow: number;
  protected abstract readonly tag: string;
  protected abstract direction(inst: string, index: number, price: number, current: number): number | null;
  protected abstract size(inst: string, nav: number, price: number, atr: number): number;

  computeOrders(
    date: string,
    bars: Record<string, Bar>,
    positions: Record<string, number>,
    nav: number,
  ): void {
    const close = this.data.getFeature('adj_close');
    const index = close.rowIndex(date);
    if (index < this.warmup) return;

    if (this.atrCache?.index !== close.index) {
      this.atrCache = averageTrueRange(
        this.data.getFeature('high'),
        this.data.getFeature('low'),
        close,
        this.atrWindow,
      );
    }
    const atr = this.atrCache;

    for (const inst of this.instruments) {
      if (this.hasPending(inst)) continue;
      const current = positions[inst] ?? 0;
      const price = bars[inst]!.close;
      const currentAtr = atr.at(date, inst);
      if (Number.isNaN(currentAtr)) continue;
      const direction = this.direction(inst, index, price, current);
      if (direction === null) continue;

      const delta = direction * this.size(inst, nav, price, currentAtr) - current;
      if (Math.abs(delta) > 1e-12) this.orderMarket(inst, delta, this.tag);
    }
  }
}

const FUTURES_CONFIG: StrategyConfig = {
  strategyName: 'FuturesDonchianContracts',
  strategyType: 'Long / Short Futures',
  initialCapital: 2_000_000,
  instruments: ['MES=F', 'MNQ=F', 'CL=F', 'GC=F'],
  backtestPeriod: { start: '2019-05-06', end: '2026-01-01' },
  benchmarkSymbol: 'SPY',
  benchmarkName: 'SPDR S&P 500 ETF Trust',
  source: 'yfinance',
  executionMode: 'orders',
  indicators: [],
  slippage: { type: 'fixed_bps', bps: 1.0 },
  commission: { type: 'per_share', costPerShare: 2.5, minPerOrder: 2.5, maxPct: 0.0 },
};

export class FuturesDonchianContracts extends AtrTargetStrategy {
  static readonly config = FUTURES_CONFIG;
  private readonly p = paramsFor('futures-donchian-contracts', this.config);
  protected readonly warmup = this.p.breakout;
  protected readonly atrWindow = this.p.atrWindow;
  protected readonly tag = 'futures_donchian_target';

  constructor(cfg: StrategyConfig = FUTURES_CONFIG) {
    super(cfg);
  }

  protected direction(inst: string, index: number, price: number, current: number): number | null {
    const n = this.p.breakout;
    const priorHigh = windowExtreme(this.data.getFeature('high').col(inst), index - n, index, 'max');
    const priorLow = windowExtreme(this.data.getFeature('low').col(inst), index - n, index, 'min');
    if (Number.isNaN(priorHigh) || Number.isNaN(priorLow)) return null;
    if (price > priorHigh) return 1;
    if (price < priorLow) return -1;
    return Math.sign(current);
  }

  protected size(inst: string, nav: number, price: number, atr: number): number {
    const spec = this.broker.contractSpec(inst);
    return sizeFuturesContracts({
      nav,
      price,
      atr,
      multiplier: spec.multiplier,
      margin: spec.margin ?? NaN,
      riskFraction: this.p.riskFraction,
      notionalCap: this.p.notionalCap,
      marginCap: this.p.marginCap,
    });
  }
}

const FX_CONFIG: StrategyConfig = {
  strategyName: 'FXMomentumLots',
  strategyType: 'Long / Short FX',
  initialCapital: 1_000_000,
  instruments: ['EURUSD=X', 'GBPUSD=X', 'AUDUSD=X', 'NZDUSD=X'],
  backtestPeriod: { start: '2010-01-04', end: '2026-01-01' },
  benchmarkSymbol: 'DX-Y.NYB',
  benchmarkName: 'US Dollar Index',
  source: 'yfinance',
  executionMode: 'orders',
  indicators: [],
  slippage: { type: 'fixed_bps', bps: 0.5 },
  commission: { type: 'fixed_bps', bps: 0.1 },
};

export class FXMomentumLots extends AtrTargetStrategy {
  static readonly config = FX_CONFIG;
  private readonly p = paramsFor('fx-momentum-lots', this.config);
  protected readonly warmup = this.p.lookback;
  protected readonly atrWindow = this.p.atrWindow;
  protected readonly tag = 'fx_momentum_target';

  constructor(cfg: StrategyConfig = FX_CONFIG) {
    super(cfg);
  }

  protected direction(inst: string, index: number, price: number): number | null {
    const past = this.data.getFeature('adj_close').iat(index - this.p.lookback, inst);
    if (Number.isNaN(past) || past <= 0) return null;
    return price > past ? 1 : -1;
  }

  protected size(inst: string, nav: number, price: number, atr: number): number {
    const spec = this.broker.contractSpec(inst);
    return sizeStandardLots({
      nav,
      price,
      atr,
      multiplier: spec.multiplier,
      lotSize: spec.lotSize ?? NaN,
      riskFraction: this.p.riskFraction,
      notionalCap: this.p.notionalCap,
    });
  }
}
