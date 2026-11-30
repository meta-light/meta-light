import type { SlippageModel as SlippageConfig } from '../../core/types';
import type { BarData, OrderSide } from './order-types';

export interface Slippage {
  compute(
    price: number,
    quantity: number,
    side: OrderSide,
    bar: BarData,
    instrument?: string,
  ): number;
}

const adjust = (price: number, spread: number, side: OrderSide): number =>
  side === 'buy' ? price + spread : price - spread;

export class NoSlippage implements Slippage {
  compute(price: number): number {
    return price;
  }
}

export class FixedBpsSlippage implements Slippage {
  constructor(
    readonly bps = 5.0,
    readonly perAsset: Readonly<Record<string, number>> = {},
  ) {}

  compute(price: number, _quantity: number, side: OrderSide, _bar?: BarData, instrument?: string): number {
    const bps = (instrument !== undefined ? this.perAsset[instrument] : undefined) ?? this.bps;
    return adjust(price, (Math.abs(price) * bps) / 10_000, side);
  }
}

export class VolatilitySlippage implements Slippage {
  constructor(readonly volFactor = 0.1) {}

  compute(
    price: number,
    _quantity: number,
    side: OrderSide,
    bar: BarData,
  ): number {
    if (bar.close === 0) return price;
    const range = Math.abs(bar.high - bar.low) / Math.abs(bar.close);
    return adjust(price, Math.abs(price) * this.volFactor * range, side);
  }
}

export class MarketImpactSlippage implements Slippage {
  constructor(
    readonly sigmaDaily = 0.02,
    readonly adv = 1_000_000,
    readonly eta = 0.1,
  ) {}

  compute(price: number, quantity: number, side: OrderSide): number {
    const participation = Math.abs(quantity) / Math.max(this.adv, 1);
    return adjust(
      price,
      Math.abs(price) * this.eta * this.sigmaDaily * Math.sqrt(participation),
      side,
    );
  }
}

export function slippageFromConfig(cfg: SlippageConfig | undefined): Slippage {
  if (!cfg) return new NoSlippage();
  return new FixedBpsSlippage(cfg.bps, cfg.perAsset);
}
