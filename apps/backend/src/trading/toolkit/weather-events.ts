import type { Venue } from '../data/venues';
import { EventView, type FillParams, type MarketEvent, type Outcome, type Strategy } from '../engine/events';
import { bucketProbs, decisionMs, predictor, residuals, unit, type CityData, type Lead, type ModelParams } from './forecast-model';

/** A daily-high range in °F; open ends are ±Infinity. */
export interface Bucket extends Outcome {
  lo: number;
  hi: number;
}

/** `market` is the city id, which is also what paper rows store in their `city` column. */
export interface WeatherEvent extends MarketEvent<Bucket> {
  settledHigh: number | null;
}

/** An event view with the forecast model's bucket probabilities. */
export class ForecastView extends EventView<WeatherEvent> {
  private probsMemo = new Map<Lead, number[] | null>();
  constructor(
    event: WeatherEvent,
    readonly data: CityData,
    readonly model: ModelParams,
    fills: FillParams,
    private readonly residualMemo: Map<string, number | null>,
  ) {
    super(event, fills);
  }

  decision(lead: Lead): number {
    return decisionMs(this.data.city, this.event.date, lead);
  }

  probs(lead: Lead): number[] | null {
    if (!this.probsMemo.has(lead)) {
      const pred = predictor(this.data, this.event.date, lead);
      const res = pred ? residuals(this.data, this.event.date, lead, this.model, this.residualMemo) : [];
      this.probsMemo.set(
        lead,
        pred && res.length >= this.model.minResiduals ? bucketProbs(this.event.outcomes, pred, res, this.model.bandwidth, unit(pred, this.model)) : null,
      );
    }
    return this.probsMemo.get(lead)!;
  }
}

export type WeatherStrategy = Strategy<ForecastView>;

export interface BrierRow {
  venue: Venue;
  cityId: string;
  lead: Lead;
  events: number;
  model: number;
  market: number;
}

export function brier(views: readonly ForecastView[], lead: Lead): Omit<BrierRow, 'venue' | 'cityId'> {
  let model = 0;
  let market = 0;
  let n = 0;
  for (const v of views) {
    const probs = v.probs(lead);
    if (!probs) continue;
    const t = v.decision(lead);
    const mids = v.event.outcomes.map((b) => v.mid(b, t));
    if (mids.some((m) => m == null)) continue;
    const sum = mids.reduce<number>((a, m) => a + m!, 0);
    if (sum <= 0) continue;
    v.event.outcomes.forEach((b, i) => {
      model += (probs[i]! - b.result) ** 2;
      market += (mids[i]! / sum - b.result) ** 2;
    });
    n++;
  }
  const r = (x: number) => Math.round(x * 10000) / 10000;
  return { lead, events: n, model: n ? r(model / n) : 0, market: n ? r(market / n) : 0 };
}
