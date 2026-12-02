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
  /**
   * Both ends are a trailing average of this length rather than a print: Polymarket since 2026-08 settles on
   * Chainlink's 60s TWAP stream at the close against the same stream at the open.
   */
  twapMs?: number;
}

export const settleUp = (open: number, close: number): 0 | 1 => (close >= open ? 1 : 0);

/** Equal-weighted mean of the samples in (from, to]; the series is sampled evenly, so that is the TWAP. */
export function meanBetween(series: PriceSeries, from: number, to: number): number | null {
  let sum = 0;
  let n = 0;
  for (const [ms, px] of series) {
    if (ms <= from) continue;
    if (ms > to) break;
    sum += px;
    n++;
  }
  return n ? sum / n : null;
}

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
  /** Weight squared returns by age with this half-life instead of equally across the lookback. */
  volHalfLifeMs?: number;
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
    const { strike, openMs, twapMs } = this.event;
    if (strike != null) return strike;
    return twapMs ? meanBetween(this.ref, openMs - twapMs, openMs) : priceAt(this.ref, openMs, this.refParams.maxStaleMs);
  }

  /** Realized variance of log returns per ms over the lookback before `t`, from what the strategy could see. */
  variancePerMs(t: number): number | null {
    const end = t - this.refParams.latencyMs;
    const start = end - this.refParams.volLookbackMs;
    const hl = this.refParams.volHalfLifeMs;
    let sum = 0;
    let span = 0;
    let prev: [number, number] | null = null;
    for (const [ms, px] of this.ref) {
      if (ms < start) continue;
      if (ms > end) break;
      if (prev) {
        const w = hl ? 0.5 ** ((end - ms) / hl) : 1;
        sum += w * Math.log(px / prev[1]) ** 2;
        span += w * (ms - prev[0]);
      }
      prev = [ms, px];
    }
    return span > 0 && sum > 0 ? sum / span : null;
  }

  probUp(t: number): number | null {
    const s = this.spot(t);
    const k = this.strike();
    const v = this.variancePerMs(t);
    const tau = this.event.closeMs - t;
    if (s == null || k == null || v == null || tau <= 0) return null;
    const w = this.event.twapMs;
    if (!w) return normCdf(Math.log(s / k) / Math.sqrt(v * tau));
    // The closing average is the part of its window already seen plus the mean of the path still to come. That
    // future mean centres on spot, with variance growing over the gap before the window and a third of the rest.
    const seen = t - this.refParams.latencyMs;
    if (seen <= this.event.openMs) return null;
    const from = this.event.closeMs - w;
    const at = Math.max(seen, from);
    const known = at > from ? meanBetween(this.ref, from, at) : 0;
    if (known == null) return null;
    const left = this.event.closeMs - at;
    const avg = ((at - from) * known + left * s) / w;
    const sd = (left / w) * s * Math.sqrt(v * (at - seen + left / 3));
    return normCdf((avg - k) / sd);
  }
}
