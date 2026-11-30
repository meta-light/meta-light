import { computeCompositeMetrics, fewFoldsWarning, sharpeStandardError } from '../engine/walkforward/sharpe';
import { cscvPbo, type CscvPboResult, selectedTrialRankLogit, walkForwardTopKRankFailureRate } from '../engine/walkforward/overfit';
import { foldSchemeFactory } from '../engine/walkforward/folds';
import { resolveWalkForwardConfig, type WalkForwardScheme } from '../engine/walkforward/config';

export interface WalkForwardOptions {
  scheme?: Exclude<WalkForwardScheme, 'cpcv'>;
  trainMonths?: number;
  testMonths?: number;
  stepMonths?: number;
  purgeDays?: number;
  select?: keyof Stats;
}

export interface Trial {
  label: string;
  returns: readonly number[];
}

export interface Stats {
  total: number;
  cagr: number;
  sharpe: number;
  maxDd: number;
}

export interface FoldPick {
  foldId: number;
  trainStart: string;
  trainEnd: string;
  testStart: string;
  testEnd: string;
  pick: string;
  trainScore: number;
  test: Stats;
  prodTest: Stats;
  holdTest: Stats;
  testRank: number;
}

export interface WalkForwardReport {
  select: keyof Stats;
  folds: FoldPick[];
  testStart: string;
  testEnd: string;
  bars: number;
  stitched: Stats;
  prod: Stats;
  /** The single point with the best full-period `select` value, scored over the same test bars. Chosen with hindsight. */
  stitchedSe: number;
  warning: string | null;
  inSampleBest: Stats & { label: string };
  hold: Stats;
  picks: { label: string; folds: number }[];
  rankFailureRate: number;
  pbo: CscvPboResult | null;
}

function stats(returns: readonly number[], ppy: number): Stats {
  const m = computeCompositeMetrics(returns, 0, ppy);
  return { total: returns.reduce((p, r) => p * (1 + r), 1) - 1, cagr: m.cagr, sharpe: m.sharpe, maxDd: m.maxDd };
}

/**
 * Each fold picks the trial with the best train `select` objective and is scored on the test window after it.
 * Trials are full-period runs sliced by date, which is fair for causal strategies and keeps
 * indicator warm-up out of every fold but the first.
 */
export function walkForward(
  trials: readonly Trial[],
  dates: readonly string[],
  holdReturns: readonly number[],
  prodIndex: number,
  ppy: number,
  o: WalkForwardOptions = {},
): WalkForwardReport {
  if (trials.length < 2) throw new Error('walk-forward needs at least 2 grid points to choose between');
  const trainMonths = o.trainMonths ?? 24;
  if (trainMonths < 2) throw new Error('--train must be at least 2 months');
  // The fold helper counts the minimum train window inclusively, so it has to sit below trainMonths.
  const cfg = resolveWalkForwardConfig({ ...o, trainMonths, minTrainMonths: Math.min(12, trainMonths - 1) });
  if (cfg.stepMonths < cfg.testMonths)
    throw new Error(`--step (${cfg.stepMonths}m) must be at least --test (${cfg.testMonths}m) so test windows don't overlap`);
  // The fold helpers parse YYYY-MM-DD only, so folds are cut on calendar days and bars map onto them.
  const barDays = dates.map((d) => d.slice(0, 10));
  const days = [...new Set(barDays)];
  const folds = foldSchemeFactory(cfg).generateFolds(days[0]!, days.at(-1)!, days);
  if (!folds.length)
    throw new Error(
      `no folds fit ${days[0]} -> ${days.at(-1)} with ${cfg.trainMonths}m train and ${cfg.testMonths}m test; widen the dates or shorten --train`,
    );
  const between = (from: string, to: string): [number, number] => {
    const lo = barDays.findIndex((d) => d >= from);
    let hi = lo;
    while (hi < barDays.length && barDays[hi]! <= to) hi++;
    return [lo, hi];
  };
  const slice = (r: readonly number[], [lo, hi]: [number, number]) => r.slice(lo, hi);

  const select = o.select ?? 'sharpe';
  // maxDd is <= 0, so higher is better for every objective.
  const score = (r: readonly number[]) => stats(r, ppy)[select];
  const argmax = (xs: number[]) => xs.reduce((b, s, i) => (s > xs[b]! ? i : b), 0);
  const ib = argmax(trials.map((t) => score(t.returns)));
  const picks: FoldPick[] = [];
  const stitched: number[] = [];
  const tests: [number, number][] = [];
  const logits: (number | null)[] = [];
  for (const f of folds) {
    const train = between(f.trainStart, f.effectiveIsEnd);
    const test = between(f.oosStart, f.oosEnd);
    const trainScore = trials.map((t) => score(slice(t.returns, train)));
    const best = argmax(trainScore);
    const testScore = trials.map((t) => score(slice(t.returns, test)));
    const pickTest = slice(trials[best]!.returns, test);
    stitched.push(...pickTest);
    tests.push(test);
    logits.push(selectedTrialRankLogit(testScore[best]!, testScore));
    picks.push({
      foldId: f.foldId,
      trainStart: f.trainStart,
      trainEnd: f.effectiveIsEnd,
      testStart: f.oosStart,
      testEnd: f.oosEnd,
      pick: trials[best]!.label,
      trainScore: trainScore[best]!,
      test: stats(pickTest, ppy),
      prodTest: stats(slice(trials[prodIndex]!.returns, test), ppy),
      holdTest: stats(slice(holdReturns, test), ppy),
      testRank: 1 + testScore.filter((s) => s > testScore[best]!).length,
    });
  }

  const overTests = (r: readonly number[]) => stats(tests.flatMap((w) => slice(r, w)), ppy);
  const counts = new Map<string, number>();
  for (const p of picks) counts.set(p.pick, (counts.get(p.pick) ?? 0) + 1);
  return {
    select,
    folds: picks,
    testStart: folds[0]!.oosStart,
    testEnd: folds.at(-1)!.oosEnd,
    bars: stitched.length,
    stitched: stats(stitched, ppy),
    stitchedSe: sharpeStandardError(stitched, ppy),
    warning: fewFoldsWarning(folds.length),
    prod: overTests(trials[prodIndex]!.returns),
    inSampleBest: { label: trials[ib]!.label, ...overTests(trials[ib]!.returns) },
    hold: overTests(holdReturns),
    picks: [...counts].map(([label, folds]) => ({ label, folds })).sort((a, b) => b.folds - a.folds),
    rankFailureRate: walkForwardTopKRankFailureRate(logits),
    pbo: cscvPbo(trials.map((t) => t.returns)),
  };
}
