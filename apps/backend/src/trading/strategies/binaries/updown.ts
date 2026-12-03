import type { Order, Side, Strategy } from '../../engine/events';
import type { UpDownView } from '../../toolkit/updown-events';

export type UpDownStrategy = Strategy<UpDownView>;

export interface FairValueRule {
  /** Seconds before close at which to check, earliest first; the first check with an edge trades. */
  checks: readonly number[];
  /** Model probability minus price minus fee, per contract. */
  minEdge: number;
  minPrice: number;
  maxPrice: number;
}

export const BASE_FAIR: FairValueRule = { checks: [240, 180, 120, 60, 30], minEdge: 0.05, minPrice: 0.05, maxPrice: 0.95 };

/**
 * Buys whichever side of an Up/Down binary is cheap against the view's lognormal fair value: Up when
 * P(up) − ask − fee clears `minEdge`, Down likewise. One trade per event. What edge it finds in a backtest is
 * mostly the venue's quotes lagging the reference feed, so it only counts with a realistic `latencyMs`.
 */
export function fairValue(name: string, rule: FairValueRule): UpDownStrategy {
  return {
    name,
    params: rule,
    decide(v: UpDownView): Order[] {
      for (const secs of rule.checks) {
        const t = v.event.closeMs - secs * 1000;
        if (t <= v.event.openMs) continue;
        const p = v.probUp(t);
        if (p == null) continue;
        const best = (['yes', 'no'] as const)
          .map((side: Side) => {
            const price = v.price(v.up, side, t);
            if (price == null || price < rule.minPrice || price > rule.maxPrice) return null;
            return { side, edge: (side === 'yes' ? p : 1 - p) - price - v.feePer(price) };
          })
          .filter((c) => c != null && c.edge >= rule.minEdge)
          .sort((a, b) => b!.edge - a!.edge)[0];
        if (best) return [{ outcome: v.up, side: best.side, t, edge: best.edge }];
      }
      return [];
    },
  };
}

export function updownLineup(): UpDownStrategy[] {
  const s = (n: string, r: Partial<FairValueRule>) => fairValue(`updown-${n}`, { ...BASE_FAIR, ...r });
  return [
    s('base', {}),
    s('edge-0.03', { minEdge: 0.03 }),
    s('edge-0.1', { minEdge: 0.1 }),
    s('late', { checks: [60, 30, 15] }),
    s('early', { checks: [240, 180] }),
    s('mid-band', { minPrice: 0.2, maxPrice: 0.8 }),
  ];
}
