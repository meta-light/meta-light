import type { Order } from '../../engine/events';
import type { Bucket, ForecastView, WeatherStrategy } from '../../toolkit/weather-events';
import { dayWindow, LEAD_NAMES, type Lead } from '../../toolkit/forecast-model';

const WEIGHTS = [0, 0.25, 0.5, 0.75, 1];
const WINDOW = 60;
const MIN_HISTORY = 30;
// Settlement highs post the morning after; a day's outcome only counts once the next morning has passed.
const SETTLE_LAG = 12 * 3_600_000;

interface Entry {
  known: number;
  model: number[];
  market: number[];
  won: number;
}

export interface Blend {
  /** Model weight: 0 means the model has not beaten the market lately and `p` is the market. */
  w: number;
  p: number[];
  mids: number[];
}

/**
 * Shrinks the model toward the normalized market mids by the weight that gave the lowest Brier score over the last
 * {@link WINDOW} settled events for the same venue, city and lead. Fewer than {@link MIN_HISTORY} means weight 0.
 * Events must be shown in date order, as the backtest does, and results are only used once they would be known.
 */
export class SkillBlend {
  private history = new Map<string, Entry[]>();
  private memo = new Map<string, Blend | null>();

  blend(v: ForecastView, lead: Lead): Blend | null {
    const id = `${v.event.venue}|${v.event.market}|${v.event.date}|${lead}`;
    if (this.memo.has(id)) return this.memo.get(id)!;
    const out = this.compute(v, lead);
    this.memo.set(id, out);
    return out;
  }

  private compute(v: ForecastView, lead: Lead): Blend | null {
    const t = v.decision(lead);
    const model = v.probs(lead);
    const raw = v.event.outcomes.map((b) => v.mid(b, t));
    if (!model || raw.some((m) => m == null)) return null;
    const sum = raw.reduce<number>((a, m) => a + m!, 0);
    if (sum <= 0) return null;
    const market = raw.map((m) => m! / sum);

    const key = `${v.event.venue}|${v.data.city.id}|${lead}`;
    const hist = this.history.get(key) ?? [];
    this.history.set(key, hist);
    const won = v.event.outcomes.findIndex((b) => b.result === 1);
    if (won >= 0) hist.push({ known: dayWindow(v.data, v.event.date)[1] + SETTLE_LAG, model, market, won });

    const past = hist.filter((e) => e.known <= t).slice(-WINDOW);
    let w = 0;
    if (past.length >= MIN_HISTORY) {
      let best = Infinity;
      for (const c of WEIGHTS) {
        let s = 0;
        for (const e of past) e.model.forEach((m, i) => (s += (c * m + (1 - c) * e.market[i]! - (i === e.won ? 1 : 0)) ** 2));
        if (s < best - 1e-12) [best, w] = [s, c];
      }
    }
    return { w, p: model.map((m, i) => w * m + (1 - w) * market[i]!), mids: raw as number[] };
  }
}

/** Buys whichever side the blended probability prices above its cost plus fees by `minEdge`. */
export function skillTrader(name: string, blend: SkillBlend, lead: Lead, minEdge: number): WeatherStrategy {
  return {
    name,
    decide(v: ForecastView): Order<Bucket>[] {
      const b = blend.blend(v, lead);
      if (!b || b.w === 0) return [];
      const t = v.decision(lead);
      return v.event.outcomes.flatMap((o, i) => {
        const orders: Order<Bucket>[] = [];
        for (const [side, p] of [['yes', b.p[i]!], ['no', 1 - b.p[i]!]] as const) {
          const price = v.price(o, side, t);
          if (price == null) continue;
          const edge = p - price - v.feePer(price);
          if (edge > minEdge) orders.push({ outcome: o, side, t, edge });
        }
        return orders;
      });
    },
  };
}

/** v3's cheap-bucket NO seller, kept only where the blended probability is below `ratio` times the mid. */
export function gatedNoSeller(name: string, blend: SkillBlend, lead: Lead, ratio: number): WeatherStrategy {
  return {
    name,
    decide(v: ForecastView): Order<Bucket>[] {
      const b = blend.blend(v, lead);
      if (!b || b.w === 0) return [];
      const t = v.decision(lead);
      return v.event.outcomes.flatMap((o, i) => {
        const m = b.mids[i]!;
        if (m < 0.02 || m > 0.2 || b.p[i]! >= ratio * m) return [];
        return [{ outcome: o, side: 'no' as const, t, edge: m - b.p[i]! }];
      });
    },
  };
}

export function v4Lineup(blend = new SkillBlend()): WeatherStrategy[] {
  return [
    ...LEAD_NAMES.flatMap((lead) => [0.03, 0.06, 0.1].map((e) => skillTrader(`v4-${lead}-edge-${e}`, blend, lead, e))),
    ...(['d-2', 'd-1'] as const).flatMap((lead) => [1, 0.75].map((r) => gatedNoSeller(`v4-${lead}-no-${r}`, blend, lead, r))),
  ];
}
