import type { StrategyConfig, WalkForwardConfig, WalkForwardMode } from '../core/types';
import { paramsFor } from '../core/config';
import { sharpeFromNav } from '../engine/walkforward/optimization/grid';
import { crossoverStrategy, etfConfig, rsiReversionStrategy } from './weights/templates';

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function envFlag(name: string): boolean {
  return TRUTHY.has((process.env[name] ?? '').trim().toLowerCase());
}

export function walkForwardMode(): WalkForwardMode {
  const raw = (process.env.QJ_WF_MODE ?? '').trim().toLowerCase();
  if (['per_fold_refit', 'refit', 'true_oos'].includes(raw) || envFlag('QJ_WF_REFIT')) {
    return 'per_fold_refit';
  }
  return 'slice_diagnostics';
}

export interface ConfigOptions {
  strategyName?: string;
  backtestPeriod?: { start: string; end: string };
}

function sectorConfig(
  defaultName: string,
  overrides: Pick<StrategyConfig, 'rebalancePolicy' | 'indicators'>,
  { strategyName = defaultName, backtestPeriod = { start: '2000-01-03', end: '2026-01-01' } }: ConfigOptions = {},
): StrategyConfig {
  return etfConfig({ strategyName, backtestPeriod, ...overrides });
}

const SPLITS = { trainMonths: 24, testMonths: 6, stepMonths: 6, purgeDays: 5, extraPreOosPurgePct: 0.01 };

export const rollingWalkForwardConfig: WalkForwardConfig = { scheme: 'rolling', ...SPLITS };
export const expandingWalkForwardConfig: WalkForwardConfig = { scheme: 'expanding', ...SPLITS };
export const anchoredWalkForwardConfig: WalkForwardConfig = {
  scheme: 'anchored',
  trainMonths: 24,
  testMonths: 6,
  stepMonths: 6,
  purgeDays: 10,
  extraPreOosPurgePct: 0.02,
};

function smaTrendConfig(defaultName: string, options?: ConfigOptions) {
  return sectorConfig(defaultName, {
    rebalancePolicy: { frequency: 'BME' },
    indicators: [{ function: 'SMA', priceCols: ['close'], params: { periods: [50, 200] } }],
  }, options);
}

export const buildRollingConfig = (options?: ConfigOptions) => smaTrendConfig('RollingWalkForward', options);
export const buildExpandingConfig = (options?: ConfigOptions) => smaTrendConfig('ExpandingWalkForward', options);

export function buildAnchoredConfig(options?: ConfigOptions) {
  return sectorConfig('AnchoredPurgeEmbargo', {
    rebalancePolicy: { frequency: 'W', weekday: 4 },
    indicators: [{ function: 'RSI', priceCols: ['close'], params: { periods: [14] } }],
  }, options);
}

export class RollingSMATrendForWF extends crossoverStrategy(buildRollingConfig(), (c) => paramsFor('sma-walkforward', c)) {}
export class ExpandingSMATrendForWF extends crossoverStrategy(buildExpandingConfig(), (c) => paramsFor('sma-walkforward', c)) {}
export class RSIReversionForWF extends rsiReversionStrategy(buildAnchoredConfig(), (c) => paramsFor('weekly-rsi-reversion', c)) {}

export type ParamGrid = Record<string, number[]>;

export interface GridSearchSpec {
  paramGrid: ParamGrid;
  objective: 'sharpe';
}

export const gridSearch: GridSearchSpec = {
  paramGrid: {
    fast: [20, 50, 80],
    slow: [100, 150, 200],
  },
  objective: 'sharpe',
};

export const INVALID_SCORE = -999;

export function buildGridConfig(fast: number, slow: number): StrategyConfig {
  return {
    ...sectorConfig(`SMA_${fast}_${slow}`, {
      rebalancePolicy: { frequency: 'BME' },
      indicators: [{ function: 'SMA', priceCols: ['close'], params: { periods: [fast, slow] } }],
    }),
    params: { fast, slow },
  };
}

export async function evaluate(
  params: { fast: number; slow: number },
  runNav: (fast: number, slow: number) => Promise<number[]>,
): Promise<number> {
  const fast = Math.trunc(params.fast);
  const slow = Math.trunc(params.slow);
  if (fast >= slow) return INVALID_SCORE;
  return sharpeFromNav(await runNav(fast, slow));
}

export class SMACrossoverTunable extends crossoverStrategy(buildGridConfig(50, 200), (c) => paramsFor('sma-walkforward', c)) {}

export type ParamSpace = Record<string, { type: 'int'; low: number; high: number }>;

export type ParamConstraint = {
  type: 'less_than';
  param: string;
  than: string;
};

export interface OptunaSpec {
  paramSpace: ParamSpace;
  nTrials: number;
  sampler: 'tpe';
  pruner: 'median';
  seed: number;
  constraints: ParamConstraint[];
}

export const optunaSearch: OptunaSpec = {
  paramSpace: {
    fast: { type: 'int', low: 10, high: 80 },
    slow: { type: 'int', low: 100, high: 250 },
  },
  nTrials: 30,
  sampler: 'tpe',
  pruner: 'median',
  seed: 42,
  constraints: [{ type: 'less_than', param: 'fast', than: 'slow' }],
};
