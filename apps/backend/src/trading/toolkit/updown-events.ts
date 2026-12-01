import { EventView, type FillParams, type MarketEvent, type Outcome } from '../engine/events';
import { normCdf } from './forecast-model';

/** `[ms, price]` samples of the price the contract settles on, oldest first. */
export type PriceSeries = readonly (readonly [number, number])[];

/**
 * A short-dated "Up or Down" binary (Polymarket 5m/15m): one outcome, `Up`, which pays 1 when the reference price
 * at `closeMs` is at or above its price at `openMs`. Buying `no` on it is buying Down. `strike` is the open price
 * when the venue publishes it; otherwise the view reads it off the reference series.
 */
export interface UpDownEvent extends MarketEvent {
  asset: string;
  openMs: number;
  strike: number | null;
}

export const settleUp = (open: number, close: number): 0 | 1 => (close >= open ? 1 : 0);

export function priceAt(series: PriceSeries, t: number, maxStaleMs: number): number | null {
  let lo = 0;
  let hi = series.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid]![0] <= t) lo = mid + 1;
    else hi = mid;
  }
  const s = series[lo - 1];
  return s && t - s[0] <= maxStaleMs ? s[1] : null;
}

export interface RefParams {
  /** The strategy sees the reference price this late: the edge is latency, so a backtest must not assume zero. */
  latencyMs: number;
  volLookbackMs: number;
  maxStaleMs: number;
}

export const DEFAULT_REF: RefParams = { latencyMs: 2_000, volLookbackMs: 3_600_000, maxStaleMs: 30_000 };

/** An event view with the reference price feed and a driftless lognormal probability that Up wins. */
export class UpDownView extends EventView<UpDownEvent> {
  constructor(
    event: UpDownEvent,
    readonly ref: PriceSeries,
    readonly refParams: RefParams,
    fills: FillParams,
  ) {
    super(event, fills);
  }

  get up(): Outcome {
    return this.event.outcomes[0]!;
  }

  /** The reference price as the strategy sees it at `t`, `latencyMs` behind. */
  spot(t: number): number | null {
    return priceAt(this.ref, t - this.refParams.latencyMs, this.refParams.maxStaleMs);
  }

  strike(): number | null {
    return this.event.strike ?? priceAt(this.ref, this.event.openMs, this.refParams.maxStaleMs);
  }

  /** Realized variance of log returns per ms over the lookback before `t`, from what the strategy could see. */
  variancePerMs(t: number): number | null {
    const end = t - this.refParams.latencyMs;
    const start = end - this.refParams.volLookbackMs;
    let sum = 0;
    let first: number | null = null;
    let last: number | null = null;
    let prev: number | null = null;
    for (const [ms, px] of this.ref) {
      if (ms < start) continue;
      if (ms > end) break;
      if (prev != null) sum += Math.log(px / prev) ** 2;
      first ??= ms;
      last = ms;
      prev = px;
    }
    return first != null && last! > first && sum > 0 ? sum / (last! - first) : null;
  }

  probUp(t: number): number | null {
    const s = this.spot(t);
    const k = this.strike();
    const v = this.variancePerMs(t);
    const tau = this.event.closeMs - t;
    if (s == null || k == null || v == null || tau <= 0) return null;
    return normCdf(Math.log(s / k) / Math.sqrt(v * tau));
  }
}
