export interface StopRule {
  stop?: number;
  target?: number;
}

/**
 * 'close' checks the levels at each bar's close and exits there, which a weights strategy reproduces exactly.
 * 'intrabar' exits at the level when the bar's range crosses it (at the open on a gap), as a resting order
 * would. When one bar crosses both, the stop wins.
 */
export type StopFill = 'close' | 'intrabar';

export interface StopBars {
  open: ArrayLike<number>;
  high: ArrayLike<number>;
  low: ArrayLike<number>;
  close: ArrayLike<number>;
  atr: ArrayLike<number>;
}

export interface StoppedTargets {
  weights: Float64Array;
  exit: Float64Array;
}

export const ruleLabel = (r: StopRule): string => `sl ${r.stop ?? '-'} tp ${r.target ?? '-'}`;

/**
 * `target[t]` is decided at close t and held over bar t+1, so a position opened or flipped there enters at
 * close t with that bar's ATR. Resizing on the same side keeps the entry.
 */
export function applyStops(target: ArrayLike<number>, bars: StopBars, rule: StopRule, fill: StopFill = 'close'): StoppedTargets {
  const n = target.length;
  const weights = new Float64Array(n);
  const exit = new Float64Array(n).fill(NaN);
  let side = 0;
  let sl = NaN;
  let tp = NaN;
  let lock = 0;
  for (let t = 0; t < n; t++) {
    if (side !== 0) {
      const px = fill === 'close' ? closeExit(side, bars.close[t]!, sl, tp) : intrabarExit(side, bars, t, sl, tp);
      if (!Number.isNaN(px)) {
        exit[t] = px;
        lock = side;
        side = 0;
      }
    }
    const want = target[t]!;
    if (lock && sgn(want) !== lock) lock = 0;
    const w = lock ? 0 : want;
    weights[t] = w;
    const s = sgn(w);
    if (s !== side) {
      side = s;
      const entry = bars.close[t]!;
      const atr = bars.atr[t]!;
      const ok = atr > 0 && entry > 0;
      sl = ok && rule.stop !== undefined ? entry - s * rule.stop * atr : NaN;
      tp = ok && rule.target !== undefined ? entry + s * rule.target * atr : NaN;
    }
  }
  return { weights, exit };
}

const sgn = (x: number): number => (x > 0 ? 1 : x < 0 ? -1 : 0);

const hit = (side: number, px: number, level: number, adverse: boolean): boolean =>
  !Number.isNaN(level) && Number.isFinite(px) && (adverse ? side * (px - level) <= 0 : side * (px - level) >= 0);

function closeExit(side: number, close: number, sl: number, tp: number): number {
  return hit(side, close, sl, true) || hit(side, close, tp, false) ? close : NaN;
}

function intrabarExit(side: number, b: StopBars, t: number, sl: number, tp: number): number {
  const open = b.open[t]!;
  const worst = side > 0 ? b.low[t]! : b.high[t]!;
  const best = side > 0 ? b.high[t]! : b.low[t]!;
  if (hit(side, open, sl, true)) return open;
  if (hit(side, worst, sl, true)) return sl;
  if (hit(side, open, tp, false)) return open;
  if (hit(side, best, tp, false)) return tp;
  return NaN;
}

/** A trade's best and worst intrabar excursion and its exit, in ATR at entry, signed so favourable is positive. */
export interface Excursion {
  mfe: number;
  mae: number;
  ret: number;
}

export function excursions(target: ArrayLike<number>, bars: StopBars, from = 0, to = target.length): Excursion[] {
  const out: Excursion[] = [];
  let side = 0;
  let entry = NaN;
  let atr = NaN;
  let mfe = 0;
  let mae = 0;
  let open = false;
  const close = (t: number) => {
    if (open) out.push({ mfe, mae, ret: (side * (bars.close[t]! - entry)) / atr });
    open = false;
  };
  for (let t = 0; t < target.length; t++) {
    if (side !== 0 && open) {
      const hi = (bars.high[t]! - entry) / atr;
      const lo = (bars.low[t]! - entry) / atr;
      mfe = Math.max(mfe, side > 0 ? hi : -lo);
      mae = Math.max(mae, side > 0 ? -lo : hi);
    }
    const s = sgn(target[t]!);
    if (s === side) continue;
    close(t);
    side = s;
    if (s !== 0 && t >= from && t < to && bars.atr[t]! > 0) {
      entry = bars.close[t]!;
      atr = bars.atr[t]!;
      mfe = 0;
      mae = 0;
      open = true;
    }
  }
  close(target.length - 1);
  return out;
}
