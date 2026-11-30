import type { Bucket, EventView, Order, Strategy } from '../../engine/events';
import { predictor, type Lead } from '../../toolkit/forecast-model';
import { confirmedFade, FittedModel } from './v2';
import { addDays, zonedMs } from '../../utils/time';

/** v3 only sells NO on cheap buckets: the one trade that held up out of sample in v2. */
export interface NoRule {
  lo: number;
  hi: number;
  day: number;
  hour: number;
  favGap: number;
  ratio: number | null;
  minDist: number;
}

export const BASE_RULE: NoRule = { lo: 0.02, hi: 0.2, day: -2, hour: 12, favGap: 0, ratio: null, minDist: 0 };

const MODEL_LEADS: Record<string, Lead> = { '-2@12': 'd-2', '-1@12': 'd-1' };

const distance = (b: Bucket, x: number): number => (x < b.lo ? b.lo - x : x > b.hi ? x - b.hi : 0);

export function noSeller(name: string, rule: NoRule, model: FittedModel): Strategy {
  // The model and forecast are built at a lead's decision time; using them at any other entry would look ahead.
  const lead = MODEL_LEADS[`${rule.day}@${rule.hour}`];
  if ((rule.ratio != null || rule.minDist > 0) && !lead) throw new Error(`${name}: model checks need a d-2 or d-1 12:00 entry`);
  return {
    name,
    decide(v: EventView): Order[] {
      const t = zonedMs(addDays(v.event.date, rule.day), rule.hour, v.data.city.tz);
      const mids = v.event.buckets.map((b) => v.mid(b, t));
      if (mids.every((m) => m == null)) return [];
      const fav = mids.reduce<number>((best, m, i) => ((m ?? -1) > (mids[best] ?? -1) ? i : best), 0);
      const probs = rule.ratio != null ? model.probs(v, lead!) : null;
      if (rule.ratio != null && !probs) return [];
      const x = rule.minDist > 0 ? predictor(v.data, v.event.date, lead!)?.x : undefined;
      if (rule.minDist > 0 && x == null) return [];
      return v.event.buckets.flatMap((b, i) => {
        const m = mids[i];
        if (m == null || m < rule.lo || m > rule.hi) return [];
        if (Math.abs(i - fav) <= rule.favGap) return [];
        if (probs && probs[i]! > rule.ratio! * m) return [];
        if (x != null && distance(b, x) < rule.minDist) return [];
        return [{ bucket: b, side: 'no' as const, t }];
      });
    },
  };
}

export function v3Lineup(model = new FittedModel()): Strategy[] {
  const s = (name: string, r: Partial<NoRule>) => noSeller(`v3-${name}`, { ...BASE_RULE, ...r }, model);
  return [
    confirmedFade(model, 'd-2'),
    s('base', {}),
    s('d-3@12', { day: -3 }),
    s('d-2@6', { hour: 6 }),
    s('d-2@18', { hour: 18 }),
    s('d-1@6', { day: -1, hour: 6 }),
    s('band-0.05-0.2', { lo: 0.05 }),
    s('band-0.02-0.3', { hi: 0.3 }),
    ...[0.25, 0.5, 0.75, 1].map((ratio) => s(`model-${ratio}`, { ratio })),
    ...[1, 2].map((favGap) => s(`fav-${favGap}`, { favGap })),
    ...[2, 4].map((minDist) => s(`dist-${minDist}`, { minDist })),
    s('fav-1-model-0.5', { favGap: 1, ratio: 0.5 }),
    s('fav-1-dist-2', { favGap: 1, minDist: 2 }),
    // Kalshi lists the day before at 11:00 local, so d-1 noon is its earliest entry.
    ...([
      ['base', {}],
      ['model-0.5', { ratio: 0.5 }],
      ['fav-1', { favGap: 1 }],
      ['fav-2', { favGap: 2 }],
      ['fav-1-model-0.5', { favGap: 1, ratio: 0.5 }],
    ] as const).map(([n, r]) => s(`d-1@12-${n}`, { day: -1, ...r })),
  ];
}

/** The weather strategy for paper, Polymarket only: Kalshi lists too late for a d-2 entry and was flat at d-1. */
export const v3Paper = (model = new FittedModel()): Strategy[] => [
  noSeller('v3-d-2@6', { ...BASE_RULE, hour: 6 }, model),
  noSeller('v3-fav-2', { ...BASE_RULE, favGap: 2 }, model),
];
