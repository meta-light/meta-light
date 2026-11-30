import { mean, std } from '../../core/frame';
import { seededRandom } from './internal';

const SQRT_PI = Math.sqrt(Math.PI);
const SQRT2 = Math.SQRT2;
const SQRT_2PI = Math.sqrt(2 * Math.PI);

export function erfc(x: number): number {
  if (Number.isNaN(x)) return NaN;
  if (x < 0) return 2 - erfc(-x);
  if (x < 2.5) {
    const x2 = x * x;
    let term = x;
    let total = x;
    for (let n = 1; n < 200; n += 1) {
      term *= (2 * x2) / (2 * n + 1);
      total += term;
      if (term < total * 1e-17) break;
    }
    return 1 - (2 / SQRT_PI) * Math.exp(-x2) * total;
  }
  if (x > 27) return 0;
  const tiny = 1e-300;
  let f = x;
  let c = x;
  let d = 0;
  for (let n = 1; n < 500; n += 1) {
    const a = n / 2;
    d = x + a * d;
    d = d === 0 ? tiny : 1 / d;
    c = x + a / c;
    if (c === 0) c = tiny;
    const delta = c * d;
    f *= delta;
    if (Math.abs(delta - 1) < 1e-16) break;
  }
  return Math.exp(-x * x) / (SQRT_PI * f);
}

export function normCdf(z: number): number {
  return 0.5 * erfc(-z / SQRT2);
}

const A = [
  -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
  1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
];
const B = [
  -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
  6.680131188771972e1, -1.328068155288572e1,
];
const C = [
  -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
  -2.549732539343734, 4.374664141464968, 2.938163982698783,
];
const D = [
  7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
  3.754408661907416,
];
const P_LOW = 0.02425;

function acklam(p: number): number {
  if (p < P_LOW) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((C[0]! * q + C[1]!) * q + C[2]!) * q + C[3]!) * q + C[4]!) * q +
        C[5]!) /
      ((((D[0]! * q + D[1]!) * q + D[2]!) * q + D[3]!) * q + 1)
    );
  }
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((A[0]! * r + A[1]!) * r + A[2]!) * r + A[3]!) * r + A[4]!) * r +
      A[5]!) *
      q) /
    (((((B[0]! * r + B[1]!) * r + B[2]!) * r + B[3]!) * r + B[4]!) * r + 1)
  );
}

export function normPpf(p: number): number {
  if (Number.isNaN(p) || p < 0 || p > 1) return NaN;
  if (p === 0) return -Infinity;
  if (p === 1) return Infinity;
  if (p > 0.5) return -normPpf(1 - p);
  const x = acklam(p);
  const e = normCdf(x) - p;
  const u = e * SQRT_2PI * Math.exp((x * x) / 2);
  return x - u / (1 + (x * u) / 2);
}


const EULER_GAMMA = 0.5772156649015329;

export function expectedMaxSharpe(srStd: number, nTrials: number): number {
  if (!Number.isFinite(nTrials) || nTrials <= 1) return 0;
  const z1 = normPpf(1 - 1 / nTrials);
  const z2 = normPpf(1 - 1 / (nTrials * Math.E));
  return srStd * ((1 - EULER_GAMMA) * z1 + EULER_GAMMA * z2);
}

export interface ProbabilisticSharpeOptions {
  benchmarkSr?: number;
  nObs: number;
  skewness?: number;
  kurtosis?: number;
}

export function probabilisticSharpe(
  observedSr: number,
  options: ProbabilisticSharpeOptions,
): number {
  const { benchmarkSr = 0, nObs, skewness = 0, kurtosis = 3 } = options;
  if (nObs == null || nObs < 2) return 0;
  let denomSq =
    1 - skewness * observedSr + ((kurtosis - 1) / 4) * observedSr ** 2;
  if (denomSq <= 0) denomSq = 1 + 0.5 * observedSr ** 2;
  const z =
    ((observedSr - benchmarkSr) * Math.sqrt(nObs - 1)) / Math.sqrt(denomSq);
  return normCdf(z);
}

/**
 * Standard error of the annualized Sharpe of per-period `returns` (Mertens 2002), with the same skew and
 * kurtosis term as probabilisticSharpe. It treats bars as independent, so it is a floor on the real error.
 */
export function sharpeStandardError(returns: readonly number[], periodsPerYear: number): number {
  const n = returns.length;
  if (n < 4) return NaN;
  const m = mean(returns);
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const r of returns) {
    const d = r - m;
    m2 += d * d;
    m3 += d ** 3;
    m4 += d ** 4;
  }
  m2 /= n;
  if (m2 === 0) return NaN;
  const skew = m3 / n / m2 ** 1.5;
  const kurt = m4 / n / m2 ** 2;
  const sr = m / Math.sqrt(m2);
  let v = 1 - skew * sr + ((kurt - 1) / 4) * sr ** 2;
  if (v <= 0) v = 1 + 0.5 * sr ** 2;
  return Math.sqrt((v / (n - 1)) * periodsPerYear);
}

export const MIN_TEST_FOLDS = 24;

export function fewFoldsWarning(folds: number): string | null {
  return folds < MIN_TEST_FOLDS
    ? `only ${folds} test folds (want ${MIN_TEST_FOLDS}+): treat the Sharpe as noise unless it clears about 2 standard errors`
    : null;
}

export interface DeflatedSharpeOptions {
  effectiveNTrials?: number;
  observedSr?: number;
  nObs: number;
  skewness?: number;
  kurtosis?: number;
  benchmarkSr?: number;
}

export function deflatedSharpe(
  trialSharpes: readonly number[],
  nTrials: number | null | undefined,
  options: DeflatedSharpeOptions,
): number {
  const {
    effectiveNTrials,
    nObs,
    skewness = 0,
    kurtosis = 3,
    benchmarkSr = 0,
  } = options;
  const arr = trialSharpes.filter((v) => Number.isFinite(v));
  let observedSr = options.observedSr;
  if (observedSr === undefined) {
    if (arr.length === 0) return 0;
    observedSr = Math.max(...arr);
  }
  const rawN = nTrials != null ? Math.trunc(nTrials) : arr.length;
  if (rawN < 0) throw new Error('nTrials must be >= 0');

  let effectiveN = rawN;
  if (effectiveNTrials !== undefined) {
    effectiveN = effectiveNTrials;
    if (!Number.isFinite(effectiveN) || effectiveN < 1)
      throw new Error('effectiveNTrials must be finite and >= 1');
    if (rawN >= 1 && effectiveN > rawN)
      throw new Error('effectiveNTrials must be <= nTrials');
  }

  let srStd = 0;
  if (arr.length > 1) {
    const m = arr.reduce((s, v) => s + v, 0) / arr.length;
    srStd = Math.sqrt(arr.reduce((s, v) => s + (v - m) ** 2, 0) / arr.length);
  }
  const sr0 =
    effectiveN <= 1 || srStd === 0
      ? benchmarkSr
      : benchmarkSr + expectedMaxSharpe(srStd, effectiveN);
  return probabilisticSharpe(observedSr, {
    benchmarkSr: sr0,
    nObs,
    skewness,
    kurtosis,
  });
}


export interface DatedSeries {
  index: string[];
  values: number[];
}

export function aggregateOosReturns(foldOosReturns: readonly DatedSeries[]): {
  returns: DatedSeries;
  nav: DatedSeries;
} {
  const byDate = new Map<string, number[]>();
  let duplicated = false;
  for (const s of foldOosReturns) {
    s.index.forEach((d, i) => {
      const bucket = byDate.get(d);
      if (bucket) {
        duplicated = true;
        bucket.push(s.values[i]!);
      } else {
        byDate.set(d, [s.values[i]!]);
      }
    });
  }
  if (duplicated) {
    console.warn(
      'Overlapping OOS windows detected (step < test): duplicated dates are averaged across folds. ' +
        'With per-fold refit this blends differently parameterized strategies and biases the composite ' +
        'Sharpe upward; prefer stepMonths >= testMonths for a realized equity curve.',
    );
  }
  const index = [...byDate.keys()].sort();
  const values = index.map((d) => {
    const bucket = byDate.get(d)!;
    return bucket.length === 1 ? bucket[0]! : mean(bucket);
  });
  let level = 1;
  const nav = values.map((r) => (level *= 1 + r));
  return {
    returns: { index, values },
    nav: { index: index.slice(), values: nav },
  };
}

export interface CompositeMetrics {
  sharpe: number;
  cagr: number;
  maxDd: number;
  volatility: number;
}

export function computeCompositeMetrics(
  oosReturns: readonly number[],
  riskFreeRate = 0,
  tradingDays = 252,
): CompositeMetrics {
  const n = oosReturns.length;
  if (n === 0) return { sharpe: 0, cagr: 0, maxDd: 0, volatility: 0 };
  const years = n / tradingDays;
  const growth = oosReturns.reduce((p, r) => p * (1 + r), 1);
  const cagr = growth ** (1 / Math.max(years, 1e-9)) - 1;
  const sd = std(oosReturns);
  const ann = Math.sqrt(tradingDays);
  const excess = mean(oosReturns) - riskFreeRate / tradingDays;
  const sharpe = sd > 0 ? (excess / sd) * ann : 0;
  let nav = 1;
  let peak = -Infinity;
  let maxDd = Infinity;
  for (const r of oosReturns) {
    nav *= 1 + r;
    peak = Math.max(peak, nav);
    maxDd = Math.min(maxDd, (nav - peak) / peak);
  }
  return { sharpe, cagr, maxDd, volatility: sd * ann };
}

function percentile(sorted: readonly number[], q: number): number {
  const pos = (q / 100) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export function bootstrapSharpeCi(
  returns: readonly number[],
  options: {
    nResamples?: number;
    seed?: number;
    riskFreeRate?: number;
    tradingDays?: number;
  } = {},
): [number, number] | null {
  const {
    nResamples = 1000,
    seed = 42,
    riskFreeRate = 0,
    tradingDays = 252,
  } = options;
  const t = returns.length;
  if (t < 20 || !returns.every(Number.isFinite) || std(returns) === 0)
    return null;
  const rand = seededRandom(seed);
  const pRestart = 1 / Math.max(1, Math.round(Math.sqrt(t)));
  const rfrDaily = riskFreeRate / tradingDays;
  const ann = Math.sqrt(tradingDays);
  const sample = new Array<number>(t);
  const sharpes: number[] = [];
  for (let i = 0; i < nResamples; i += 1) {
    let idx = 0;
    for (let p = 0; p < t; p += 1) {
      idx =
        p === 0 || rand() < pRestart ? Math.floor(rand() * t) : (idx + 1) % t;
      sample[p] = returns[idx]!;
    }
    const sd = std(sample);
    sharpes.push(sd > 0 ? ((mean(sample) - rfrDaily) / sd) * ann : 0);
  }
  sharpes.sort((a, b) => a - b);
  return [percentile(sharpes, 5), percentile(sharpes, 95)];
}

export type Signal = 'green' | 'yellow' | 'red';

export interface MetricVerdict {
  name: string;
  value: number;
  signal: Signal;
  description: string;
}

interface Threshold {
  green: (v: number) => boolean;
  yellow: (v: number) => boolean;
  greenDesc: string;
  yellowDesc: string;
  redDesc: string;
}

const THRESHOLDS: Record<string, Threshold> = {
  overfit_ratio: {
    green: (v) => v < 1.5,
    yellow: (v) => v >= 1.5 && v <= 2.5,
    greenDesc: '< 1.5: robust',
    yellowDesc: '1.5 to 2.5: caution',
    redDesc: '> 2.5: likely overfit',
  },
  efficiency: {
    green: (v) => v > 0.7,
    yellow: (v) => v >= 0.4 && v <= 0.7,
    greenDesc: '> 0.7: robust transfer',
    yellowDesc: '0.4 to 0.7: moderate degradation',
    redDesc: '< 0.4: poor transfer',
  },
  sharpe_decay: {
    green: (v) => v > -0.01,
    yellow: (v) => v >= -0.05 && v <= -0.01,
    greenDesc: '> -0.01/fold: stable',
    yellowDesc: '-0.01 to -0.05/fold: moderate decay',
    redDesc: '< -0.05/fold: alpha decaying',
  },
  deflated_sharpe: {
    green: (v) => v >= 0.95,
    yellow: (v) => v >= 0.8 && v < 0.95,
    greenDesc: '>= 0.95: robust vs multiple testing',
    yellowDesc: '0.80 to 0.95: marginal',
    redDesc: '< 0.80: likely false positive',
  },
  breakeven_bps: {
    green: (v) => v > 20,
    yellow: (v) => v >= 10 && v <= 20,
    greenDesc: '> 20 bps: cost-robust',
    yellowDesc: '10 to 20 bps: marginal',
    redDesc: '< 10 bps: cost-fragile',
  },
};

const GATED_ON_OOS_SHARPE = new Set(['overfit_ratio', 'sharpe_decay']);
const MIN_FOLDS_FOR_VERDICT = 6;
const LOW_FOLD_METRICS = new Set(['sharpe_decay']);

function classify(name: string, value: number): [Signal, string] {
  const t = THRESHOLDS[name];
  if (!t) return ['yellow', 'no threshold defined'];
  if (t.green(value)) return ['green', t.greenDesc];
  if (t.yellow(value)) return ['yellow', t.yellowDesc];
  return ['red', t.redDesc];
}

export function interpretMetrics(
  metrics: Record<string, number | null | undefined>,
): MetricVerdict[] {
  const oosSr =
    'composite_sharpe' in metrics
      ? metrics.composite_sharpe
      : metrics.oos_sharpe;
  const losing = oosSr != null && !Number.isNaN(oosSr) && oosSr <= 0;
  const nFolds = metrics.n_folds;
  const lowFolds = nFolds != null && nFolds < MIN_FOLDS_FOR_VERDICT;

  const verdicts: MetricVerdict[] = [];
  for (const [name, value] of Object.entries(metrics)) {
    if (!(name in THRESHOLDS) || value == null || Number.isNaN(value)) continue;
    let signal: Signal;
    let description: string;
    if (GATED_ON_OOS_SHARPE.has(name) && losing) {
      signal = 'red';
      description = `OOS Sharpe <= 0: strategy loses out-of-sample; ${name} verdict suppressed (never green on a losing strategy)`;
    } else if (name === 'overfit_ratio' && value < 0) {
      signal = 'yellow';
      description =
        'ratio < 0: IS Sharpe negative; overfit ratio not interpretable';
    } else {
      [signal, description] = classify(name, value);
    }
    if (lowFolds && LOW_FOLD_METRICS.has(name))
      description = `${description} (low fold count, indicative only)`;
    verdicts.push({ name, value, signal, description });
  }
  return verdicts;
}
