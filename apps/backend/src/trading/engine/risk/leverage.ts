export interface LeverageCapInput {
  kelly: number;
  maxLeverage: number;
  /** Worst loss of the book at leverage 1 over the horizon it can go unrebalanced, as a positive fraction. */
  worstMove: number;
  maintenance: number;
  buffer?: number;
}

/**
 * Cross margin liquidates when equity 1 − L·loss falls to L·maintenance, so a loss of `buffer` worst moves
 * stays clear of it while L ≤ 1 / (buffer·worstMove + maintenance).
 */
export function leverageCap(o: LeverageCapInput): { lev: number; bound: 'kelly' | 'tier' | 'liquidation' } {
  const liq = 1 / ((o.buffer ?? 3) * o.worstMove + o.maintenance);
  const lev = Math.max(0, Math.min(o.kelly, o.maxLeverage, liq));
  return { lev, bound: lev === liq ? 'liquidation' : lev === o.maxLeverage ? 'tier' : 'kelly' };
}
