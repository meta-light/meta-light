import type { Gate } from './gates';

export class EntryMemory<K = string> {
  private last = new Map<K, { step: number; score: number }>();

  constructor(
    readonly cooldownSteps: number,
    readonly hysteresis: number,
  ) {}

  record(key: K, step: number, score: number): void {
    this.last.set(key, { step, score });
  }

  gates<T>(key: (c: T) => K, step: (c: T) => number, score: (c: T) => number): Gate<T>[] {
    return [
      ['cooldown', (c) => {
        const prev = this.last.get(key(c));
        return !prev || step(c) - prev.step >= this.cooldownSteps;
      }],
      ['hysteresis', (c) => {
        const prev = this.last.get(key(c));
        return !prev || score(c) - prev.score >= this.hysteresis;
      }],
    ];
  }
}

export function topK<T>(candidates: readonly T[], score: (c: T) => number, k: number, open: number, maxOpen: number): T[] {
  const slots = Math.max(0, Math.min(k, maxOpen - open));
  return [...candidates].sort((a, b) => score(b) - score(a)).slice(0, slots);
}

export function topKPerGroup<T>(
  candidates: readonly T[],
  score: (c: T) => number,
  group: (c: T) => string,
  perGroup: number,
): T[] {
  const taken = new Map<string, number>();
  return [...candidates]
    .sort((a, b) => score(b) - score(a))
    .filter((c) => {
      const g = group(c);
      const n = taken.get(g) ?? 0;
      if (n >= perGroup) return false;
      taken.set(g, n + 1);
      return true;
    });
}

export interface Entry {
  /** Win probability. */
  p: number;
  /** Dollars received on a win. */
  payout: number;
  /** Dollars paid to enter, fees included. */
  cost: number;
  /** Expected time the capital stays locked, in any unit shared by the candidates being compared. */
  hold: number;
}

/** Expected profit per dollar per unit of hold, `(p × payout − cost) / (cost × hold)`. */
export function edgePerTime(e: Entry): number {
  if (!(e.cost > 0) || !(e.hold > 0)) return NaN;
  return (e.p * e.payout - e.cost) / (e.cost * e.hold);
}

/** Candidates with positive edge per unit of time, best first; for strategies competing for one account. */
export function rankByEdgePerTime<T>(candidates: readonly T[], entry: (c: T) => Entry): T[] {
  return candidates
    .map((c) => ({ c, s: edgePerTime(entry(c)) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.c);
}
