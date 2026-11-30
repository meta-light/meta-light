import type { Grid } from './grid';

export interface MarketRows {
  name: string;
  rows: readonly { flat: Record<string, unknown>; label: string; sharpe: number }[];
}

export interface RobustRow {
  label: string;
  flat: Record<string, unknown>;
  sharpe: number[];
  rank: number[];
  meanRank: number;
  worstSharpe: number;
  neighbourSharpe: number;
  /** Beats its neighbours by more than PEAK_GAP: a lucky setting more likely than a robust one. */
  peak: boolean;
}

export const PEAK_GAP = 0.2;

const key = (flat: Record<string, unknown>): string => JSON.stringify(Object.entries(flat).sort());
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

export function neighbours(flat: Record<string, unknown>, grid: Grid): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const [k, values] of Object.entries(grid)) {
    if (!(k in flat)) return [];
    const i = values.findIndex((v) => JSON.stringify(v) === JSON.stringify(flat[k]));
    for (const j of [i - 1, i + 1]) if (i >= 0 && j >= 0 && j < values.length) out.push({ ...flat, [k]: values[j] });
  }
  return out;
}

export function robustness(markets: readonly MarketRows[], grid: Grid): RobustRow[] {
  const byMarket = markets.map((m) => new Map(m.rows.map((r) => [key(r.flat), r.sharpe] as const)));
  const ranks = markets.map((m) => {
    const sorted = m.rows.map((r) => r.sharpe).filter(Number.isFinite).sort((a, b) => b - a);
    return (s: number) => (Number.isFinite(s) ? 1 + sorted.findIndex((x) => x <= s) : NaN);
  });
  const points = new Map<string, { flat: Record<string, unknown>; label: string }>();
  for (const m of markets) for (const r of m.rows) if (!points.has(key(r.flat))) points.set(key(r.flat), r);

  return [...points.entries()].map(([k, p]) => {
    const sharpe = byMarket.map((m) => m.get(k) ?? NaN);
    const rank = sharpe.map((s, i) => ranks[i]!(s));
    const near = neighbours(p.flat, grid).map(key);
    const perMarket = byMarket
      .map((m) => near.map((n) => m.get(n) ?? NaN).filter(Number.isFinite))
      .filter((xs) => xs.length)
      .map(mean);
    const neighbourSharpe = perMarket.length ? mean(perMarket) : NaN;
    const finite = sharpe.filter(Number.isFinite);
    const own = finite.length ? mean(finite) : NaN;
    return {
      label: p.label,
      flat: p.flat,
      sharpe,
      rank,
      meanRank: mean(rank.map((r) => (Number.isFinite(r) ? r : points.size))),
      worstSharpe: finite.length === sharpe.length ? Math.min(...finite) : -Infinity,
      neighbourSharpe,
      peak: Number.isFinite(neighbourSharpe) && own - neighbourSharpe > PEAK_GAP,
    };
  });
}
