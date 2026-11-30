import type { FoldWindow } from '../../core/types';
import type { ResolvedWalkForwardConfig } from './config';
import { addDays, addMonths, datesBetween, lastDateBefore } from './internal';

export interface Fold extends FoldWindow {
  scheme: string;
  effectiveIsEnd: string;
  purgeStart: string | null;
  purgeEnd: string | null;
}

export interface FoldScheme {
  generateFolds(
    start: string,
    end: string,
    tradingDates: readonly string[],
  ): Fold[];
}

function generateWindowFolds(
  cfg: ResolvedWalkForwardConfig,
  scheme: 'rolling' | 'expanding' | 'anchored',
  start: string,
  end: string,
  tradingDates: readonly string[],
): Fold[] {
  const folds: Fold[] = [];
  const rolling = scheme === 'rolling';
  let foldId = 0;
  for (
    let oosCursor = addMonths(start, cfg.trainMonths);
    oosCursor <= end;
    oosCursor = addMonths(oosCursor, cfg.stepMonths)
  ) {
    const trainStartDt = rolling
      ? addMonths(oosCursor, -cfg.trainMonths)
      : start;
    const trainEndDt = addDays(oosCursor, -1);
    const oosEndCandidate = addDays(addMonths(oosCursor, cfg.testMonths), -1);
    const oosEndDt = oosEndCandidate < end ? oosEndCandidate : end;

    const trainDates = datesBetween(tradingDates, trainStartDt, trainEndDt);
    const oosDates = datesBetween(tradingDates, oosCursor, oosEndDt);
    const minTrain = datesBetween(
      tradingDates,
      trainStartDt,
      addMonths(trainStartDt, cfg.minTrainMonths),
    ).length;
    const tooShort = rolling
      ? trainDates.length < minTrain || trainDates.length === 0
      : trainDates.length < Math.max(1, minTrain);
    if (tooShort || oosDates.length === 0) continue;

    const trainStart = trainDates[0]!;
    const trainEnd = trainDates[trainDates.length - 1]!;
    const oosStart = oosDates[0]!;
    const [effectiveIsEnd, purgeStart, purgeEnd] = computePreOosPurge({
      isStart: trainStart,
      isEnd: trainEnd,
      oosStart,
      purgeDays: cfg.purgeDays,
      extraPreOosPurgePct: cfg.resolvedExtraPreOosPurgePct,
      tradingDates,
      maxHoldingPeriodDays: cfg.maxHoldingPeriodDays,
    });
    folds.push({
      foldId,
      scheme,
      trainStart,
      trainEnd,
      oosStart,
      oosEnd: oosDates[oosDates.length - 1]!,
      effectiveIsEnd,
      purgeStart,
      purgeEnd,
    });
    foldId += 1;
  }
  return folds;
}


export type PurgeResult = [
  effectiveIsEnd: string,
  purgeStart: string | null,
  purgeEnd: string | null,
];

export interface PreOosPurgeArgs {
  isStart: string;
  isEnd: string;
  oosStart: string;
  purgeDays: number;
  extraPreOosPurgePct: number;
  tradingDates: readonly string[];
  maxHoldingPeriodDays?: number | null;
}

export function computePreOosPurge(args: PreOosPurgeArgs): PurgeResult {
  const {
    isStart,
    isEnd,
    oosStart,
    purgeDays,
    extraPreOosPurgePct,
    tradingDates,
    maxHoldingPeriodDays,
  } = args;
  const isDates = datesBetween(tradingDates, isStart, isEnd);
  const isLength = isDates.length;
  if (isLength === 0) return [isEnd, isEnd, isEnd];

  const effectivePurge =
    maxHoldingPeriodDays != null
      ? Math.max(purgeDays, maxHoldingPeriodDays)
      : purgeDays;
  const percentageExtensionDays = Math.max(
    0,
    Math.trunc(extraPreOosPurgePct * isLength),
  );
  const totalRemove = effectivePurge + percentageExtensionDays;

  if (totalRemove === 0) return [isDates[isLength - 1]!, null, null];

  let effectiveIsEnd: string;
  let purgeStart: string;
  if (totalRemove >= isLength) {
    effectiveIsEnd = isDates[0]!;
    purgeStart = isDates[0]!;
  } else {
    effectiveIsEnd = isDates[isLength - totalRemove - 1]!;
    purgeStart = isDates[isLength - totalRemove]!;
  }
  const purgeEnd = lastDateBefore(tradingDates, oosStart) ?? oosStart;
  return [effectiveIsEnd, purgeStart, purgeEnd];
}

const SCHEMES = ['rolling', 'expanding', 'anchored'] as const;

export function foldSchemeFactory(config: ResolvedWalkForwardConfig): FoldScheme {
  const scheme = SCHEMES.find((s) => s === config.scheme);
  if (!scheme) {
    throw new Error(
      `Unknown fold scheme ${JSON.stringify(config.scheme)}. Available: ${SCHEMES.join(', ')}`,
    );
  }
  return {
    generateFolds: (start, end, tradingDates) =>
      generateWindowFolds(config, scheme, start, end, tradingDates),
  };
}
