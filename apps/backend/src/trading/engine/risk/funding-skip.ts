/**
 * Flattens one asset's target wherever the side it holds has paid more trailing funding per bar than `edge`,
 * the book's expected return per bar per unit of exposure before costs. `funding[t]` is the per-bar rate a
 * long pays over bar t (a short receives it), known by close t.
 */
export function skipCostlyFunding(target: ArrayLike<number>, funding: ArrayLike<number>, edge: number, bars = 24): Float64Array {
  const out = Float64Array.from(target);
  let sum = 0;
  for (let t = 0; t < out.length; t++) {
    sum += funding[t] || 0;
    if (t >= bars) sum -= funding[t - bars] || 0;
    const w = out[t]!;
    if (w && Math.sign(w) * (sum / Math.min(t + 1, bars)) > edge) out[t] = 0;
  }
  return out;
}

export function edgePerExposure(target: ArrayLike<number>, ret: ArrayLike<number>, assets: number, from: number, to: number): number {
  let pnl = 0;
  let gross = 0;
  for (let t = Math.max(1, from); t < to; t++)
    for (let a = 0; a < assets; a++) {
      const w = target[(t - 1) * assets + a]!;
      pnl += w * ret[t * assets + a]!;
      gross += Math.abs(w);
    }
  return gross > 0 ? pnl / gross : 0;
}
