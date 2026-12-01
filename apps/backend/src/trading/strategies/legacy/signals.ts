import { LEGACY, type Mode, type Params, PARAMS, SIGNALS } from '../../core/config';
import { ema, rsi, sma } from '../../engine/data';
import type { StrategyConfig } from '../../core/types';

export function legacyConfig(strategyName: string): StrategyConfig {
  return {
    strategyName,
    strategyType: 'Long / Cash',
    initialCapital: 100_000,
    instruments: ['BTC-USD', 'ETH-USD', 'SOL-USD'],
    backtestPeriod: { start: '2020-01-01', end: '2026-01-01' },
    benchmarkSymbol: 'BTC-USD',
    benchmarkName: 'Bitcoin USD',
    source: 'yfinance',
    executionMode: 'weights',
    maxPositionSize: 0.5,
    rebalancePolicy: { frequency: 'D' },
    indicators: [],
  };
}

export interface LegacyScore {
  score: number[];
  strength: number[];
}

export interface LegacySignalSpec {
  name: LegacySignalName;
  threshold: number;
  weight: number;
}

export type LegacySignalName =
  | 'SMA_Crossover'
  | 'EMA_Crossover'
  | 'RSI_Oversold_Overbought'
  | 'MACD_Signal'
  | 'Bollinger_Bands'
  | 'Stochastic_Oscillator'
  | 'ADX_Trend'
  | 'Combined_Momentum'
  | 'Pattern_Recognition'
  | 'Mean_Reversion'
  | 'Liquidity_Based';

export const LEGACY_SIGNALS = Object.fromEntries(
  Object.entries(LEGACY).map(([name, spec]) => [name, { name, ...spec }]),
) as Record<LegacySignalName, LegacySignalSpec>;

const clamp = (v: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, v));

const nanArray = (n: number): number[] => new Array<number>(n).fill(NaN);

function emptyScore(n: number): LegacyScore {
  return { score: nanArray(n), strength: nanArray(n) };
}

function afterLeadingNaN(
  series: readonly (readonly number[])[],
  fn: (...xs: number[][]) => LegacyScore,
): LegacyScore {
  const n = series[0]!.length;
  let start = 0;
  while (start < n && series.some((xs) => Number.isNaN(xs[start]!))) start++;
  if (start === 0) return fn(...series.map((xs) => [...xs]));
  const inner = fn(...series.map((xs) => xs.slice(start)));
  const pad = nanArray(start);
  return {
    score: [...pad, ...inner.score],
    strength: [...pad, ...inner.strength],
  };
}

function crossoverScore(
  close: readonly number[],
  fast: readonly number[],
  slow: readonly number[],
): LegacyScore {
  const out = emptyScore(close.length);
  close.forEach((p, t) => {
    const f = fast[t]!;
    const s = slow[t]!;
    if (Number.isNaN(f) || Number.isNaN(s)) return;
    const d = (p - f) / f;
    if (f > s) out.score[t] = clamp(d * 10, 0, 1);
    else if (f < s) out.score[t] = clamp(d * 10, -1, 0);
    else {
      out.score[t] = 0;
      out.strength[t] = 0;
      return;
    }
    out.strength[t] = Math.min(Math.abs(d) * 10, 1);
  });
  return out;
}

export function smaCrossoverScore(
  close: readonly number[],
  p: typeof SIGNALS.sma = SIGNALS.sma,
): LegacyScore {
  return afterLeadingNaN([close], (c) =>
    crossoverScore(c, sma(c, p.fast), sma(c, p.slow)),
  );
}

export function emaCrossoverScore(
  close: readonly number[],
  p: typeof SIGNALS.ema = SIGNALS.ema,
): LegacyScore {
  return afterLeadingNaN([close], (c) =>
    crossoverScore(c, ema(c, p.fast), ema(c, p.slow)),
  );
}

export function meanReversionScore(
  close: readonly number[],
  opts: typeof SIGNALS.meanReversion = SIGNALS.meanReversion,
): LegacyScore {
  const { period, band } = opts;
  return afterLeadingNaN([close], (c) => {
    const mid = sma(c, period);
    const out = emptyScore(c.length);
    c.forEach((p, t) => {
      const m = mid[t]!;
      if (Number.isNaN(m)) return;
      const dev = (p - m) / m;
      if (dev < -band) {
        out.score[t] = clamp(Math.abs(dev) * 10, 0, 1);
        out.strength[t] = Math.min(Math.abs(dev) * 10, 1);
      } else if (dev > band) {
        out.score[t] = clamp(-dev * 10, -1, 0);
        out.strength[t] = Math.min(dev * 10, 1);
      } else {
        out.score[t] = 0;
        out.strength[t] = 0;
      }
    });
    return out;
  });
}

export function rsiScore(
  close: readonly number[],
  p: typeof SIGNALS.rsi = SIGNALS.rsi,
): LegacyScore {
  const { oversold: lo, overbought: hi } = p;
  return afterLeadingNaN([close], (c) => {
    const r = rsi(c, p.period);
    const out = emptyScore(c.length);
    r.forEach((v, t) => {
      if (Number.isNaN(v) || v === 0) {
        if (v === 0) {
          out.score[t] = 0;
          out.strength[t] = 0;
        }
        return;
      }
      if (v < lo) {
        out.score[t] = clamp((lo - v) / lo, 0, 1);
        out.strength[t] = (lo - v) / lo;
      } else if (v > hi) {
        out.score[t] = clamp(-(v - hi) / (100 - hi), -1, 0);
        out.strength[t] = (v - hi) / (100 - hi);
      } else {
        const n = (v - 50) / 50;
        out.score[t] = clamp(n, -0.3, 0.3);
        out.strength[t] = Math.abs(n) * 0.5;
      }
    });
    return out;
  });
}

export function stochasticScore(
  close: readonly number[],
  high: readonly number[] = close,
  low: readonly number[] = close,
  p: typeof SIGNALS.stochastic = SIGNALS.stochastic,
): LegacyScore {
  const { period, oversold: lo, overbought: hi } = p;
  return afterLeadingNaN([close, high, low], (c, h, l) => {
    const rawK = nanArray(c.length);
    for (let t = period - 1; t < c.length; t++) {
      let hi = -Infinity;
      let lo = Infinity;
      for (let k = t - period + 1; k <= t; k++) {
        hi = Math.max(hi, h[k]!);
        lo = Math.min(lo, l[k]!);
      }
      rawK[t] = hi === lo ? 50 : (100 * (c[t]! - lo)) / (hi - lo);
    }
    const kLine = sma(rawK, p.kSmooth);
    const dLine = sma(kLine, p.dSmooth);
    const out = emptyScore(c.length);
    c.forEach((_, t) => {
      const k = kLine[t]!;
      const d = dLine[t]!;
      if (Number.isNaN(k) || Number.isNaN(d)) return;
      if (k < lo && d < lo && k > d) {
        out.score[t] = clamp((lo - k) / lo, 0, 1);
        out.strength[t] = (lo - k) / lo;
      } else if (k > hi && d > hi && k < d) {
        out.score[t] = clamp(-(k - hi) / (100 - hi), -1, 0);
        out.strength[t] = (k - hi) / (100 - hi);
      } else {
        const avg = ((k - 50) / 50 + (d - 50) / 50) / 2;
        out.score[t] = clamp(avg, -0.3, 0.3);
        out.strength[t] = Math.abs(avg) * 0.5;
      }
    });
    return out;
  });
}

export function macdScore(
  close: readonly number[],
  p: typeof SIGNALS.macd = SIGNALS.macd,
): LegacyScore {
  const { signal: n } = p;
  return afterLeadingNaN([close], (c) => {
    const fast = ema(c, p.fast);
    const slow = ema(c, p.slow);
    const line = c.map((_, t) => fast[t]! - slow[t]!);
    const k = 2 / (n + 1);
    const out = emptyScore(c.length);
    for (let t = Math.max(p.fast, p.slow) + n - 1; t < c.length; t++) {
      let seed = 0;
      for (let j = t - n; j < t; j++) seed += line[j]!;
      seed /= n;
      const m = line[t]!;
      const signal = m * k + seed * (1 - k);
      const hist = m - signal;
      const denom = Math.max(Math.abs(m), 0.001);
      const rel = (m - signal) / denom;
      const histRel = Math.abs(hist) / denom;
      if (m > signal && hist > 0) {
        out.score[t] = clamp(rel * 50, 0, 1);
        out.strength[t] = Math.min(histRel * 10, 1);
      } else if (m < signal && hist < 0) {
        out.score[t] = clamp(rel * 50, -1, 0);
        out.strength[t] = Math.min(histRel * 10, 1);
      } else {
        out.score[t] = clamp(rel * 20, -0.4, 0.4);
        out.strength[t] = Math.min(histRel * 5, 0.5);
      }
    }
    return out;
  });
}

export function bollingerScore(
  close: readonly number[],
  p: typeof SIGNALS.bollinger = SIGNALS.bollinger,
): LegacyScore {
  const { period, nStd } = p;
  return afterLeadingNaN([close], (c) => {
    const out = emptyScore(c.length);
    for (let t = period - 1; t < c.length; t++) {
      const win = c.slice(t - period + 1, t + 1);
      const mid = win.reduce((s, v) => s + v, 0) / period;
      const sd = Math.sqrt(win.reduce((s, v) => s + (v - mid) ** 2, 0) / period);
      const upper = mid + nStd * sd;
      const lower = mid - nStd * sd;
      const p = c[t]!;
      const pb = (p - lower) / (upper - lower);
      if (p < lower && pb < 0) {
        out.score[t] = clamp(Math.abs(pb), 0, 1);
        out.strength[t] = Math.min(Math.abs(pb), 1);
      } else if (p > upper && pb > 1) {
        out.score[t] = clamp(-(pb - 1), -1, 0);
        out.strength[t] = Math.min(pb - 1, 1);
      } else {
        const bp = (pb - 0.5) * 2;
        out.score[t] = clamp(bp, -0.3, 0.3);
        out.strength[t] = Math.abs(bp) * 0.5;
      }
    }
    return out;
  });
}

export function adxScore(
  close: readonly number[],
  high: readonly number[] = close,
  low: readonly number[] = close,
  p: typeof SIGNALS.adx = SIGNALS.adx,
): LegacyScore {
  const { period } = p;
  return afterLeadingNaN([close, high, low], (c, h, l) => {
    const n = c.length;
    const out = emptyScore(n);
    if (n < 2 * period) return out;
    let sTR = 0;
    let sPlus = 0;
    let sMinus = 0;
    let dxSum = 0;
    let adx = NaN;
    for (let t = 1; t < n; t++) {
      const tr = Math.max(
        h[t]! - l[t]!,
        Math.abs(h[t]! - c[t - 1]!),
        Math.abs(l[t]! - c[t - 1]!),
      );
      const up = h[t]! - h[t - 1]!;
      const down = l[t - 1]! - l[t]!;
      const dmPlus = up > down && up > 0 ? up : 0;
      const dmMinus = down > up && down > 0 ? down : 0;
      if (t <= period) {
        sTR += tr;
        sPlus += dmPlus;
        sMinus += dmMinus;
        if (t < period) continue;
      } else {
        sTR = sTR - sTR / period + tr;
        sPlus = sPlus - sPlus / period + dmPlus;
        sMinus = sMinus - sMinus / period + dmMinus;
      }
      const diPlus = sTR > 0 ? (100 * sPlus) / sTR : 0;
      const diMinus = sTR > 0 ? (100 * sMinus) / sTR : 0;
      const diSum = diPlus + diMinus;
      const dx = diSum > 0 ? (100 * Math.abs(diPlus - diMinus)) / diSum : 0;
      const k = t - period + 1;
      if (k < period) {
        dxSum += dx;
        continue;
      }
      adx = k === period ? (dxSum + dx) / period : (adx * (period - 1) + dx) / period;

      const trendStrength = Math.min(adx / 50, 1);
      const diff = diPlus - diMinus;
      if (adx > p.trendLevel) {
        if (diPlus > diMinus) {
          out.score[t] = clamp(trendStrength * (diff / 100), 0, 1);
          out.strength[t] = trendStrength;
        } else if (diMinus > diPlus) {
          out.score[t] = clamp(-trendStrength * (Math.abs(diff) / 100), -1, 0);
          out.strength[t] = trendStrength;
        } else {
          out.score[t] = 0;
          out.strength[t] = trendStrength * 0.5;
        }
      } else {
        const weak = diff / 100;
        out.score[t] = clamp(weak * 0.3, -0.3, 0.3);
        out.strength[t] = Math.abs(weak) * 0.3;
      }
    }
    return out;
  });
}

export function patternScore(close: readonly number[]): LegacyScore {
  return afterLeadingNaN([close], (c) => {
    const out = emptyScore(c.length);
    for (let t = 0; t < c.length; t++) {
      if (t < 4) {
        out.score[t] = 0;
        out.strength[t] = 0;
        continue;
      }
      const r = c.slice(t - 4, t + 1);
      const last = r[4]!;
      const prev = r[3]!;
      const prev2 = r[2]!;
      let bull = 0;
      let bear = 0;
      if (
        prev < prev2 &&
        last > prev &&
        last > prev2 &&
        last - prev > prev2 - prev
      )
        bull++;
      if (
        prev > prev2 &&
        last < prev &&
        last < prev2 &&
        prev - last > prev - prev2
      )
        bear++;
      if (r[0]! > r[1]! && r[1]! > r[2]! && r[2]! < r[3]! && r[3]! < r[4]!)
        bull++;
      if (r[0]! < r[1]! && r[1]! < r[2]! && r[2]! > r[3]! && r[3]! > r[4]!)
        bear++;
      if (Math.abs(last - prev) / prev < 0.001) {
        if (prev < prev2) bull++;
        else bear++;
      }
      const total = bull + bear;
      out.score[t] = total === 0 ? 0 : ((bull - bear) / total) * 0.6;
      out.strength[t] = total === 0 ? 0 : Math.min(total / 5, 1) * 0.6;
    }
    return out;
  });
}

export function liquidityScore(
  close: readonly number[],
  p: typeof SIGNALS.liquidity = SIGNALS.liquidity,
): LegacyScore {
  const { window: w } = p;
  return afterLeadingNaN([close], (c) => {
    const out = emptyScore(c.length);
    for (let t = w; t < c.length; t++) {
      let total = 0;
      for (let k = t - w + 1; k <= t; k++) total += Math.abs((c[k]! - c[k - 1]!) / c[k - 1]!);
      const vol = total / w;
      const liq = clamp(100 - vol * 1000, 0, 100);
      if (liq < p.low) {
        out.score[t] = -0.6;
        out.strength[t] = 0.6;
      } else if (liq > p.high) {
        out.score[t] = 0.5;
        out.strength[t] = 0.5;
      } else {
        out.score[t] = 0;
        out.strength[t] = 0;
      }
    }
    return out;
  });
}

const orZero = (v: number): number => (Number.isNaN(v) ? 0 : v);

export type CombinedMomentumParams = Omit<Params<'combined-momentum'>, 'mode' | 'threshold' | 'cap'>;

export function combinedMomentumScore(
  close: readonly number[],
  high: readonly number[] = close,
  low: readonly number[] = close,
  opts: CombinedMomentumParams = PARAMS['combined-momentum'],
): LegacyScore {
  const { cut, minAgree } = opts;
  const parts = [
    rsiScore(close, opts.rsi),
    macdScore(close, opts.macd),
    stochasticScore(close, high, low, opts.stochastic),
  ];
  const out = emptyScore(close.length);
  close.forEach((p, t) => {
    if (Number.isNaN(p)) return;
    const sigs = parts.map((s) => ({
      score: orZero(s.score[t]!),
      strength: orZero(s.strength[t]!),
    }));
    const avg = (xs: typeof sigs, key: 'score' | 'strength') =>
      xs.reduce((s, x) => s + x[key], 0) / xs.length;
    const buys = sigs.filter((s) => s.score > cut);
    const sells = sigs.filter((s) => s.score < -cut);
    if (buys.length >= minAgree) {
      out.score[t] = clamp(avg(buys, 'score'), 0, 1);
      out.strength[t] = avg(buys, 'strength');
    } else if (sells.length >= minAgree) {
      out.score[t] = clamp(avg(sells, 'score'), -1, 0);
      out.strength[t] = avg(sells, 'strength');
    } else {
      out.score[t] = clamp(avg(sigs, 'score') * 0.5, -0.3, 0.3);
      out.strength[t] = avg(sigs, 'strength') * 0.5;
    }
  });
  return out;
}

type Regime = 'trending' | 'sideways' | 'volatile';

function marketCondition(
  c: readonly number[],
  t: number,
  volatileAbove: number,
  trendAbove: number,
): { type: Regime; volatility: number } {
  if (t < 19) return { type: 'sideways', volatility: 0.5 };
  let sq = 0;
  for (let k = t - 18; k <= t; k++) sq += ((c[k]! - c[k - 1]!) / c[k - 1]!) ** 2;
  const volatility = Math.sqrt(sq / 19);
  let recent = 0;
  let older = 0;
  for (let k = t - 9; k <= t; k++) recent += c[k]!;
  for (let k = t - 19; k <= t - 10; k++) older += c[k]!;
  const trend = (recent / 10 - older / 10) / (older / 10);
  if (volatility > volatileAbove) return { type: 'volatile', volatility };
  if (Math.abs(trend) > trendAbove) return { type: 'trending', volatility };
  return { type: 'sideways', volatility };
}

function regimeWeight(type: Regime, s: string): number {
  if (type === 'trending') {
    if (/ADX|EMA|MACD|Momentum/.test(s)) return 1.4;
    if (s.includes('SMA')) return 1.2;
    if (/Bollinger|Mean_Reversion/.test(s)) return 0.7;
    return 1.0;
  }
  if (type === 'sideways') {
    if (/Mean_Reversion|Bollinger/.test(s)) return 1.4;
    if (/Momentum|ADX/.test(s)) return 0.7;
    return 1.0;
  }
  return /Liquidity|RSI|Stochastic/.test(s) ? 1.2 : 0.9;
}

function weightedMedian(xs: { value: number; weight: number }[]): number {
  const sorted = xs
    .filter((v) => Number.isFinite(v.value) && Number.isFinite(v.weight) && v.weight > 0)
    .sort((a, b) => a.value - b.value);
  const total = sorted.reduce((s, v) => s + v.weight, 0);
  if (total <= 0) return 0;
  let cum = 0;
  for (const v of sorted) {
    cum += v.weight;
    if (cum >= total / 2) return v.value;
  }
  return sorted[sorted.length - 1]!.value;
}

export interface ConfluenceScore extends LegacyScore {
  confidence: number[];
  aligned: boolean[];
}

export type ConfluenceParams = Omit<Params<'signal-confluence'>, 'mode' | 'entry' | 'exit' | 'minStrength' | 'minConfidence'>;

export function confluenceScore(
  close: readonly number[],
  high: readonly number[] = close,
  low: readonly number[] = close,
  p: ConfluenceParams = PARAMS['signal-confluence'],
): ConfluenceScore {
  const sig = p.signals;
  const scores: Record<LegacySignalName, LegacyScore> = {
    SMA_Crossover: smaCrossoverScore(close, sig.sma),
    EMA_Crossover: emaCrossoverScore(close, sig.ema),
    RSI_Oversold_Overbought: rsiScore(close, sig.rsi),
    MACD_Signal: macdScore(close, sig.macd),
    Bollinger_Bands: bollingerScore(close, sig.bollinger),
    Stochastic_Oscillator: stochasticScore(close, high, low, sig.stochastic),
    ADX_Trend: adxScore(close, high, low, sig.adx),
    Combined_Momentum: combinedMomentumScore(close, high, low, {
      ...sig.combinedMomentum,
      rsi: sig.rsi,
      macd: sig.macd,
      stochastic: sig.stochastic,
    }),
    Pattern_Recognition: patternScore(close),
    Mean_Reversion: meanReversionScore(close, sig.meanReversion),
    Liquidity_Based: liquidityScore(close, sig.liquidity),
  };
  const parts = (Object.keys(scores) as LegacySignalName[]).map(
    (name): [LegacySignalSpec, LegacyScore] => [{ name, ...p.legacy[name] }, scores[name]],
  );
  const n = close.length;
  const out: ConfluenceScore = {
    ...emptyScore(n),
    confidence: nanArray(n),
    aligned: new Array<boolean>(n).fill(false),
  };
  let first = 0;
  while (first < n && Number.isNaN(close[first]!)) first++;
  const c = close.slice(first);

  for (let t = first; t < n; t++) {
    if (Number.isNaN(close[t]!)) continue;
    const market = marketCondition(c, t - first, p.volatileAbove, p.trendAbove);
    const volPenalty = market.volatility * p.volatilityPenalty;
    const liqBonus = (p.defaultLiquidity * p.liquidityBonus) / 100;
    const rows = parts.map(([spec, s]) => {
      const score = orZero(s.score[t]!);
      const strength = orZero(s.strength[t]!);
      const aligned = spec.name !== 'Liquidity_Based' && Math.abs(score) > 0.1;
      const weight = Math.max(
        0,
        spec.weight * regimeWeight(market.type, spec.name) +
          (aligned ? p.alignmentBonus : 0) +
          clamp(strength, 0, 1) * 0.1,
      );
      const riskAdjusted = clamp(score * weight - volPenalty + liqBonus, -1, 1);
      return { score, met: strength >= spec.threshold, weight, riskAdjusted, aligned };
    });

    const total = rows.length;
    const met = rows.filter((r) => r.met).length;
    const pos = rows.filter((r) => r.riskAdjusted > 0).length;
    const neg = rows.filter((r) => r.riskAdjusted < 0).length;
    const disagreement = Math.min(1, Math.abs(pos - neg) / total);
    const disagreementPenalty = pos > 0 && neg > 0 ? 0.15 * (1 - disagreement) : 0;

    const agg = rows
      .map((r) => ({ value: r.score, weight: Math.max(0.0001, r.weight) }))
      .sort((a, b) => a.value - b.value);
    const med = weightedMedian(agg);
    const trimN = Math.floor(agg.length * 0.1);
    const trimmed = agg.slice(trimN, agg.length - trimN);
    const mean =
      trimmed.reduce((s, v) => s + v.value * v.weight, 0) /
      trimmed.reduce((s, v) => s + v.weight, 0);
    let score = clamp(0.6 * med + 0.4 * mean, -1, 1);
    const confidence = met / total;
    let strength = clamp(Math.abs(score) * (0.5 + 0.5 * confidence), 0, 1);
    if (met < p.minConfluence) {
      score *= 0.4;
      strength *= 0.6;
    }
    out.score[t] = clamp(score - disagreementPenalty, -1, 1);
    out.strength[t] = strength;
    out.confidence[t] = confidence;
    out.aligned[t] = rows.some((r) => r.aligned);
  }
  return out;
}

export function longFlat(s: LegacyScore, threshold: number): number[] {
  let holding = false;
  return s.score.map((score, t) => {
    const strength = s.strength[t]!;
    if (Number.isNaN(score) || Number.isNaN(strength)) holding = false;
    else if (!holding && score > 0 && strength >= threshold) holding = true;
    else if (holding && score < 0 && strength >= threshold) holding = false;
    return holding ? 1 : 0;
  });
}

export function longShort(s: LegacyScore, threshold: number): number[] {
  let side = 0;
  return s.score.map((score, t) => {
    const strength = s.strength[t]!;
    if (Number.isNaN(score) || Number.isNaN(strength)) side = 0;
    else if (strength >= threshold && score > 0) side = 1;
    else if (strength >= threshold && score < 0) side = -1;
    return side;
  });
}

export function positions(s: LegacyScore, threshold: number, mode: Mode): number[] {
  return mode === 'long-short' ? longShort(s, threshold) : longFlat(s, threshold);
}
