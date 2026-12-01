import type { Order, Side } from '../../engine/events';
import type { Bucket, ForecastView, WeatherStrategy } from '../../toolkit/weather-events';
import { bucketProbs, predictor, residuals, type CityData, type Lead, type Predictor } from '../../toolkit/forecast-model';
import { marketProbs } from './v1';
import { addDays } from '../../utils/time';

/** Residuals are scaled around their mean, so the bias correction stays and only the spread changes. */
export interface Fit {
  scale: number;
  bandwidth: number;
}

export const DEFAULT_FIT: Fit = { scale: 1, bandwidth: 1 };
export const FIT_GRID: readonly Fit[] = [0.6, 0.8, 1, 1.2].flatMap((scale) => [0.5, 1].map((bandwidth) => ({ scale, bandwidth })));

export interface Sample {
  date: string;
  loss: number[];
}

export function fitProbs(buckets: readonly { lo: number; hi: number }[], pred: Predictor, res: readonly number[], fit: Fit): number[] {
  const mean = res.reduce((a, b) => a + b, 0) / res.length;
  return bucketProbs(buckets, pred, res.map((r) => mean + fit.scale * (r - mean)), fit.bandwidth);
}

export function bestFit(samples: readonly Sample[], date: string, lookback: number, minSamples: number, settleDays: number): Fit {
  const cutoff = addDays(date, -settleDays);
  const usable = samples.filter((s) => s.date <= cutoff).slice(-lookback);
  if (usable.length < minSamples) return DEFAULT_FIT;
  let best = 0;
  let bestLoss = Infinity;
  FIT_GRID.forEach((_, g) => {
    const loss = usable.reduce((a, s) => a + s.loss[g]!, 0);
    if (loss < bestLoss) [best, bestLoss] = [g, loss];
  });
  return FIT_GRID[best]!;
}

/**
 * The default model with its spread fitted walk-forward per venue, city and lead. Each event is scored after its
 * own decision, so a fit only ever sees events that settled before it. Share one instance across a lineup.
 */
export class FittedModel {
  private samples = new Map<string, Sample[]>();
  private seen = new Set<string>();
  private memo = new WeakMap<ForecastView, Map<Lead, number[] | null>>();
  private residualMemo = new WeakMap<CityData, Map<string, number | null>>();

  constructor(
    readonly lookback = 60,
    readonly minSamples = 20,
    readonly settleDays = 2,
  ) {}

  probs(v: ForecastView, lead: Lead): number[] | null {
    let byLead = this.memo.get(v);
    if (!byLead) this.memo.set(v, (byLead = new Map()));
    if (!byLead.has(lead)) byLead.set(lead, this.compute(v, lead));
    return byLead.get(lead)!;
  }

  private compute(v: ForecastView, lead: Lead): number[] | null {
    const { venue, market: cityId, date, outcomes: buckets } = v.event;
    const pred = predictor(v.data, date, lead);
    if (!pred) return null;
    let rm = this.residualMemo.get(v.data);
    if (!rm) this.residualMemo.set(v.data, (rm = new Map()));
    const res = residuals(v.data, date, lead, v.model, rm);
    if (res.length < v.model.minResiduals) return null;

    const key = `${venue}|${cityId}|${lead}`;
    const list = this.samples.get(key) ?? [];
    this.samples.set(key, list);
    const out = fitProbs(buckets, pred, res, bestFit(list, date, this.lookback, this.minSamples, this.settleDays));

    const winner = buckets.findIndex((b) => b.result === 1);
    if (winner >= 0 && !this.seen.has(`${key}|${date}`)) {
      this.seen.add(`${key}|${date}`);
      list.push({ date, loss: FIT_GRID.map((f) => -Math.log(Math.max(1e-4, fitProbs(buckets, pred, res, f)[winner]!))) });
    }
    return out;
  }
}

export interface Filters {
  minEdge: number;
  /** Never buy either side below this price: cheap contracts lost almost every time in prod. */
  minPrice: number;
  /** Skip a bucket where the model and the market disagree by more than this; the market was right. */
  maxGap: number;
  maxPerEvent: number;
}

export const DEFAULT_FILTERS: Filters = { minEdge: 0.05, minPrice: 0.15, maxGap: 0.25, maxPerEvent: 1 };

export function filteredOrders(v: ForecastView, t: number, probs: readonly number[], market: readonly number[], f: Filters): Order<Bucket>[] {
  const out: Order<Bucket>[] = [];
  v.event.outcomes.forEach((b, i) => {
    const p = probs[i]!;
    if (Math.abs(p - market[i]!) > f.maxGap) return;
    for (const side of ['yes', 'no'] as Side[]) {
      const price = v.price(b, side, t);
      if (price == null || price < f.minPrice) continue;
      const edge = (side === 'yes' ? p : 1 - p) - price - v.feePer(price);
      if (edge > f.minEdge) out.push({ outcome: b, side, t, edge });
    }
  });
  return out.sort((a, b) => b.edge! - a.edge!).slice(0, f.maxPerEvent);
}

type ProbSource = (v: ForecastView, lead: Lead) => number[] | null;

function filtered(name: string, lead: Lead, source: ProbSource, f: Filters, w = 1): WeatherStrategy {
  const clip = (p: number) => Math.min(0.995, Math.max(0.005, p));
  const logit = (p: number) => Math.log(clip(p) / (1 - clip(p)));
  return {
    name,
    decide(v) {
      const model = source(v, lead);
      const t = v.decision(lead);
      const market = model && marketProbs(v, t);
      if (!model || !market) return [];
      let probs = model;
      if (w < 1) {
        const pooled = model.map((m, i) => 1 / (1 + Math.exp(-(w * logit(m) + (1 - w) * logit(market[i]!)))));
        const sum = pooled.reduce((a, b) => a + b, 0);
        probs = pooled.map((p) => p / sum);
      }
      return filteredOrders(v, t, probs, market, f);
    },
  };
}

export function confirmedFade(model: FittedModel, lead: Lead, lo = 0.05, hi = 0.2, ratio = 0.5): WeatherStrategy {
  return {
    name: `v2-fade-${lead}`,
    decide(v) {
      const probs = model.probs(v, lead);
      if (!probs) return [];
      const t = v.decision(lead);
      return v.event.outcomes.flatMap((b, i) => {
        const m = v.mid(b, t);
        return m != null && m >= lo && m <= hi && probs[i]! <= ratio * m ? [{ outcome: b, side: 'no' as const, t }] : [];
      });
    },
  };
}

export function v2Lineup(model = new FittedModel()): WeatherStrategy[] {
  const fitted: ProbSource = (v, lead) => model.probs(v, lead);
  const raw: ProbSource = (v, lead) => v.probs(lead);
  const out: WeatherStrategy[] = [];
  for (const lead of ['d-2', 'd-1', 'd0-am'] as Lead[]) {
    out.push(filtered(`v2-raw-${lead}@0.06`, lead, raw, { ...DEFAULT_FILTERS, minEdge: 0.06 }));
    for (const e of [0.03, 0.06, 0.1]) out.push(filtered(`v2-edge-${lead}@${e}`, lead, fitted, { ...DEFAULT_FILTERS, minEdge: e }));
    for (const e of [0.03, 0.06]) out.push(filtered(`v2-blend-${lead}-w0.3@${e}`, lead, fitted, { ...DEFAULT_FILTERS, minEdge: e }, 0.3));
    out.push(confirmedFade(model, lead));
  }
  return out;
}
