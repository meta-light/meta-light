import { mean } from '../../core/frame';
import { sampleWithoutReplacement, seededRandom, warnOnce } from './internal';

export function overfitRatio(isSharpe: number, oosSharpe: number): number {
  if (oosSharpe <= 0) return isSharpe > 0 ? Infinity : 0;
  return isSharpe / oosSharpe;
}

export function efficiency(isCagr: number, oosCagr: number): number {
  if (isCagr <= 0) return 0;
  return oosCagr / isCagr;
}

export function sharpeDecay(oosSharpes: readonly number[]): number {
  const n = oosSharpes.length;
  if (n < 2) return 0;
  const xMean = (n - 1) / 2;
  const yMean = mean(oosSharpes);
  let num = 0;
  let denom = 0;
  for (let i = 0; i < n; i += 1) {
    num += (i - xMean) * (oosSharpes[i]! - yMean);
    denom += (i - xMean) ** 2;
  }
  return denom === 0 ? 0 : num / denom;
}

export function aggregateOverfitRatio(
  isSharpes: readonly number[],
  oosSharpes: readonly number[],
): number {
  return overfitRatio(mean(isSharpes), mean(oosSharpes));
}

export function aggregateEfficiency(
  isCagrs: readonly number[],
  oosCagrs: readonly number[],
): number {
  return efficiency(mean(isCagrs), mean(oosCagrs));
}


export function selectedTrialRankLogit(
  selectedValue: number,
  candidateValues: readonly number[],
): number | null {
  const vals = candidateValues.filter((v) => Number.isFinite(v));
  if (vals.length < 2 || !Number.isFinite(selectedValue)) return null;
  const below = vals.filter((v) => v < selectedValue).length;
  const ties = vals.filter((v) => v === selectedValue).length;
  const rank = below + (ties + 1) / 2;
  const omega = rank / (vals.length + 1);
  if (!(omega > 0 && omega < 1)) return null;
  return Math.log(omega / (1 - omega));
}

export function walkForwardTopKRankFailureRate(
  logits: ReadonlyArray<number | null | undefined>,
): number {
  const finite = logits.filter(
    (l): l is number => l != null && Number.isFinite(l),
  );
  if (finite.length === 0) return NaN;
  return finite.filter((l) => l <= 0).length / finite.length;
}

export function selectedTrialLogit(
  selectedValue: number,
  candidateValues: readonly number[],
): number | null {
  warnOnce(
    'selectedTrialLogit is deprecated; use selectedTrialRankLogit. The rolling top-K diagnostic is not canonical CSCV PBO.',
  );
  return selectedTrialRankLogit(selectedValue, candidateValues);
}

export function pboFromSelectedRanks(
  logits: ReadonlyArray<number | null | undefined>,
): number {
  warnOnce(
    'pboFromSelectedRanks is deprecated; use walkForwardTopKRankFailureRate. The result is not canonical CSCV PBO.',
  );
  return walkForwardTopKRankFailureRate(logits);
}

export function probabilityOfBacktestOverfitting(
  isSharpes: readonly number[],
  oosSharpes: readonly number[],
  _options: {
    nPartitions?: number;
    maxCombinations?: number;
    seed?: number;
  } = {},
): number {
  if (isSharpes.length !== oosSharpes.length)
    throw new Error('isSharpes and oosSharpes must have equal length');
  warnOnce(
    'probabilityOfBacktestOverfitting(isSharpes, oosSharpes) is deprecated: fold-level Sharpes cannot yield the ' +
      'CSCV PBO. It now returns NaN. Enable rankStabilityTrials for the rolling top-K rank-failure diagnostic.',
  );
  return NaN;
}

function nChooseK(n: number, k: number): number {
  let r = 1;
  for (let i = 1; i <= k; i += 1) r = (r * (n - k + i)) / i;
  return Math.round(r);
}

function combinations(n: number, k: number): number[][] {
  const out: number[][] = [];
  const idx = Array.from({ length: k }, (_, i) => i);
  for (;;) {
    out.push(idx.slice());
    let i = k - 1;
    while (i >= 0 && idx[i] === n - k + i) i -= 1;
    if (i < 0) return out;
    idx[i]! += 1;
    for (let j = i + 1; j < k; j += 1) idx[j] = idx[j - 1]! + 1;
  }
}

export function isOosTransferDistribution(
  isSharpes: readonly number[],
  oosSharpes: readonly number[],
  options: { maxCombinations?: number; seed?: number } = {},
): number[] {
  const { maxCombinations = 10_000, seed = 42 } = options;
  const n = isSharpes.length;
  if (n < 4) return [];
  const half = Math.floor(n / 2);

  let splits: number[][];
  if (nChooseK(n, half) <= maxCombinations) {
    splits = combinations(n, half);
  } else {
    const rand = seededRandom(seed);
    const all = indices(n);
    const seen = new Map<string, number[]>();
    while (seen.size < maxCombinations) {
      const pick = sampleWithoutReplacement(all, half, rand).sort(
        (a, b) => a - b,
      );
      seen.set(pick.join(','), pick);
    }
    splits = [...seen.values()];
  }

  return splits.map((j) => {
    const inJ = new Set(j);
    const isMean = j.reduce((s, i) => s + isSharpes[i]!, 0) / j.length;
    const jBar = indices(n).filter((i) => !inJ.has(i));
    const oosMean = jBar.reduce((s, i) => s + oosSharpes[i]!, 0) / jBar.length;
    if (isMean > 0) return oosMean / isMean;
    if (isMean === 0) return oosMean <= 0 ? 0 : 1;
    return oosMean >= 0 ? 1 : 0;
  });
}

function indices(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i);
}

export function pboLogitDistribution(
  isSharpes: readonly number[],
  oosSharpes: readonly number[],
  options: { maxCombinations?: number; seed?: number } = {},
): number[] {
  warnOnce(
    'pboLogitDistribution is deprecated; use isOosTransferDistribution. It is not a CSCV PBO logit distribution.',
  );
  return isOosTransferDistribution(isSharpes, oosSharpes, options);
}

export interface CscvPboResult {
  pbo: number;
  logits: number[];
  splits: number;
}

/**
 * Probability of backtest overfitting by combinatorially symmetric cross-validation (Bailey et al.).
 * `trialReturns[k]` is trial k's per-bar return series; every trial must cover the same bars.
 * The bars are cut into `nBlocks` contiguous blocks, and each half of the blocks serves once as
 * in-sample with the rest as out-of-sample.
 */
export function cscvPbo(
  trialReturns: readonly (readonly number[])[],
  options: { nBlocks?: number; maxCombinations?: number; seed?: number } = {},
): CscvPboResult | null {
  const { nBlocks = 16, maxCombinations = 20_000, seed = 42 } = options;
  const nTrials = trialReturns.length;
  const t = trialReturns[0]?.length ?? 0;
  if (nTrials < 2 || nBlocks < 2 || nBlocks % 2 !== 0 || t < nBlocks * 2) return null;
  if (trialReturns.some((r) => r.length !== t))
    throw new Error('every trial needs the same number of bars');

  const edges = Array.from({ length: nBlocks + 1 }, (_, b) => Math.round((b * t) / nBlocks));
  const stats = trialReturns.map((r) =>
    Array.from({ length: nBlocks }, (_, b) => {
      let n = 0;
      let s = 0;
      let ss = 0;
      for (let i = edges[b]!; i < edges[b + 1]!; i += 1) {
        const v = r[i]!;
        if (!Number.isFinite(v)) continue;
        n += 1;
        s += v;
        ss += v * v;
      }
      return [n, s, ss] as const;
    }),
  );
  const sharpe = (k: number, blocks: readonly number[]): number => {
    let n = 0;
    let s = 0;
    let ss = 0;
    for (const b of blocks) {
      const [bn, bs, bss] = stats[k]![b]!;
      n += bn;
      s += bs;
      ss += bss;
    }
    if (n < 2) return 0;
    const m = s / n;
    const variance = (ss - n * m * m) / (n - 1);
    return variance > 1e-18 ? m / Math.sqrt(variance) : 0;
  };

  const half = nBlocks / 2;
  let splits: number[][];
  if (nChooseK(nBlocks, half) <= maxCombinations) splits = combinations(nBlocks, half);
  else {
    const rand = seededRandom(seed);
    const all = indices(nBlocks);
    const seen = new Map<string, number[]>();
    while (seen.size < maxCombinations) {
      const pick = sampleWithoutReplacement(all, half, rand).sort((a, b) => a - b);
      seen.set(pick.join(','), pick);
    }
    splits = [...seen.values()];
  }

  const logits: number[] = [];
  for (const is of splits) {
    const inIs = new Set(is);
    const oos = indices(nBlocks).filter((b) => !inIs.has(b));
    const isSharpes = indices(nTrials).map((k) => sharpe(k, is));
    const best = isSharpes.indexOf(Math.max(...isSharpes));
    const oosSharpes = indices(nTrials).map((k) => sharpe(k, oos));
    const logit = selectedTrialRankLogit(oosSharpes[best]!, oosSharpes);
    if (logit !== null) logits.push(logit);
  }
  if (!logits.length) return null;
  return { pbo: logits.filter((l) => l <= 0).length / logits.length, logits, splits: splits.length };
}
