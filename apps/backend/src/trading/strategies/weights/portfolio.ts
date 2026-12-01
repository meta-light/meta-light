import { equalWeightActive, equalWeightSigned, Frame, isNum, mean, rolling, rollingCov, std, topN, variance } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { type Mode, paramsFor } from '../../core/config';
import { crossoverStrategy, etfConfig } from './templates';

export interface WarmupParams {
  warmup: number;
}

export interface TopMomentumParams {
  lookback: number;
  topN: number;
  positiveOnly: boolean;
  cap: number;
  mode?: Mode;
}

export interface CrossSectionalParams {
  lookback: number;
  perSide: number;
  longs: 'largest' | 'smallest';
}

export interface PairsParams {
  lookback: number;
  entry: number;
  exit: number;
  hedge: 'ratio' | 'ols';
}

export type VolScaledTrendParams =
  | { trend: 'momentum'; lookback: number; volLookback: number }
  | { trend: 'ma'; fast: number; slow: number; volLookback: number };

type ParamsOf<P> = (config: StrategyConfig) => P;

function lookbackReturn(close: Frame, i: number, lookback: number): number[] {
  return close.values[i]!.map((v, j) => v / close.values[i - lookback]![j]! - 1);
}

export function warmupStrategy(defaults: StrategyConfig, params: ParamsOf<WarmupParams>) {
  return class extends WeightsStrategy {
    static readonly config: StrategyConfig = defaults;

    constructor(cfg: StrategyConfig = defaults) {
      super(cfg);
    }

    computeSignals(): Frame {
      const { warmup } = params(this.config);
      const close = this.data.getFeature('adj_close');
      return Frame.full(close.index, close.columns, 0).map((_, i) => (i >= warmup ? 1 : 0));
    }

    computeWeights(): Frame {
      return equalWeightActive(this.signals);
    }
  };
}

export function topMomentumStrategy(defaults: StrategyConfig, params: ParamsOf<TopMomentumParams>) {
  return class extends WeightsStrategy {
    static readonly config: StrategyConfig = defaults;

    constructor(cfg: StrategyConfig = defaults) {
      super(cfg);
    }

    computeSignals(): Frame {
      const p = params(this.config);
      const close = this.data.getFeature('adj_close');
      const cols = close.columns;
      return Frame.full(close.index, cols, 0).mapRows((row, i) => {
        if (i < p.lookback) return row;
        const ret = lookbackReturn(close, i, p.lookback);
        const picks = new Set(topN(p.positiveOnly ? ret.map((m) => (m > 0 ? m : NaN)) : ret, cols, p.topN));
        const shortable = ret.map((m, j) => (picks.has(cols[j]!) || (p.positiveOnly && !(m < 0)) ? NaN : m));
        const shorts = new Set(p.mode === 'long-short' ? topN(shortable, cols, p.topN, 'smallest') : []);
        return cols.map((c) => (picks.has(c) ? 1 : shorts.has(c) ? -1 : 0));
      });
    }

    computeWeights(): Frame {
      return equalWeightSigned(this.signals, params(this.config).cap);
    }
  };
}

export function longShortWeights(signals: Frame): Frame {
  const longs = signals.map((v) => (v === 1 ? 1 : 0));
  const shorts = signals.map((v) => (v === -1 ? 1 : 0));
  const longW = longs.divRows(longs.rowSum()).fillNaN(0);
  const shortW = shorts.divRows(shorts.rowSum()).fillNaN(0);
  return longW.zip(shortW, (l, s) => l * 0.5 - s * 0.5);
}

export function crossSectionalStrategy(defaults: StrategyConfig, params: ParamsOf<CrossSectionalParams>) {
  return class extends WeightsStrategy {
    static readonly config: StrategyConfig = defaults;

    constructor(cfg: StrategyConfig = defaults) {
      super(cfg);
    }

    computeSignals(): Frame {
      const p = params(this.config);
      const shortEnd = p.longs === 'largest' ? 'smallest' : 'largest';
      const close = this.data.getFeature('adj_close');
      const cols = close.columns;
      return Frame.full(close.index, cols, 0).mapRows((row, i) => {
        if (i < p.lookback) return row;
        const ret = lookbackReturn(close, i, p.lookback);
        if (ret.filter(isNum).length < 2 * p.perSide) return row;
        const longs = topN(ret, cols, p.perSide, p.longs);
        const shorts = topN(ret, cols, p.perSide, shortEnd);
        return cols.map((c) => (shorts.includes(c) ? -1 : longs.includes(c) ? 1 : 0));
      });
    }

    computeWeights(): Frame {
      return longShortWeights(this.signals);
    }
  };
}

export function pairsStrategy(defaults: StrategyConfig, params: ParamsOf<PairsParams>) {
  return class extends WeightsStrategy {
    static readonly config: StrategyConfig = defaults;

    constructor(cfg: StrategyConfig = defaults) {
      super(cfg);
    }

    computeSignals(): Frame {
      const p = params(this.config);
      const close = this.data.getFeature('adj_close');
      const [a, b] = [this.instruments[0]!, this.instruments[1]!];
      const la = close.col(a).map(Math.log);
      const lb = close.col(b).map(Math.log);
      let spread: number[];
      if (p.hedge === 'ols') {
        const cov = rollingCov(la, lb, p.lookback);
        const varB = rolling(lb, p.lookback, variance);
        spread = la.map((x, i) => x - (cov[i]! / varB[i]!) * lb[i]!);
      } else {
        spread = la.map((x, i) => x - lb[i]!);
      }
      const mu = rolling(spread, p.lookback, mean);
      const sd = rolling(spread, p.lookback, std);

      const ia = close.colIndex(a);
      const ib = close.colIndex(b);
      let state = 0;
      return Frame.full(close.index, close.columns, 0).mapRows((row, i) => {
        const zi = (spread[i]! - mu[i]!) / sd[i]!;
        if (Number.isNaN(zi)) state = 0;
        else if (state === 0) {
          if (zi > p.entry) state = -1;
          else if (zi < -p.entry) state = 1;
        } else if (Math.abs(zi) < p.exit) state = 0;
        row[ia] = state;
        row[ib] = -state;
        return row;
      });
    }

    computeWeights(): Frame {
      return this.signals.map((v) => v * 0.5);
    }
  };
}

export function unitGross(raw: Frame): Frame {
  const gross = raw
    .map(Math.abs)
    .rowSum()
    .map((g) => (g === 0 ? NaN : g));
  return raw.divRows(gross).fillNaN(0);
}

export function volScaledTrendStrategy(defaults: StrategyConfig, params: ParamsOf<VolScaledTrendParams>) {
  return class extends WeightsStrategy {
    static readonly config: StrategyConfig = defaults;

    constructor(cfg: StrategyConfig = defaults) {
      super(cfg);
    }

    computeSignals(): Frame {
      const p = params(this.config);
      const close = this.data.getFeature('adj_close');
      if (p.trend === 'momentum') return close.pctChange(p.lookback).map((m) => (isNum(m) ? Math.sign(m) : 0));
      return close
        .rollingMean(p.fast)
        .zip(close.rollingMean(p.slow), (f, s) => (isNum(f) && isNum(s) ? Math.sign(f - s) : 0));
    }

    computeWeights(): Frame {
      const vol = this.data
        .getFeature('adj_close')
        .pctChange()
        .rollingStd(params(this.config).volLookback)
        .map((v) => v * Math.sqrt(252));
      return unitGross(this.signals.zip(vol, (s, v) => s / (v === 0 ? NaN : v)));
    }
  };
}

const MULTI_ASSET = ['SPY', 'EFA', 'EEM', 'TLT', 'IEF', 'GLD', 'DBC', 'VNQ'];
const SINCE_2007 = { start: '2007-01-03', end: '2026-01-01' };
const SMA_50_200: StrategyConfig['indicators'] = [{ function: 'SMA', priceCols: ['close'], params: { periods: [50, 200] } }];

export class RiskParityCapped extends warmupStrategy(
  etfConfig({
    strategyName: 'RiskParityCapped',
    strategyType: 'Long Only',
    maxPositionSize: 1.0,
    rebalancePolicy: { frequency: 'BME' },
    riskModel: {
      type: 'chain',
      models: [
        { type: 'risk_parity', lookback: 126 },
        { type: 'position_limit', maxWeight: 0.25 },
      ],
    },
    indicators: [],
  }),
  (c) => paramsFor('risk-parity-capped', c),
) {}

export class RiskParityMultiAsset extends warmupStrategy(
  etfConfig({
    strategyName: 'RiskParityMultiAsset',
    strategyType: 'Long Only',
    instruments: MULTI_ASSET,
    backtestPeriod: SINCE_2007,
    maxPositionSize: 1.0,
    rebalancePolicy: { frequency: 'BME' },
    riskModel: { type: 'risk_parity', lookback: 63 },
    indicators: [],
  }),
  (c) => paramsFor('risk-parity-multiasset', c),
) {}

export class VolTargetTrend extends crossoverStrategy(
  etfConfig({
    strategyName: 'VolTargetTrend',
    instruments: MULTI_ASSET,
    backtestPeriod: SINCE_2007,
    maxPositionSize: 0.34,
    rebalancePolicy: { frequency: 'BME' },
    riskModel: { type: 'vol_target', targetVol: 0.1, lookback: 63, maxLeverage: 1.5 },
    indicators: SMA_50_200,
  }),
  (c) => paramsFor('vol-target-trend', c),
) {}

export class MonthlyDriftETFTrend extends crossoverStrategy(
  etfConfig({
    strategyName: 'MonthlyDriftETF',
    instruments: MULTI_ASSET,
    backtestPeriod: SINCE_2007,
    maxPositionSize: 0.3,
    rebalancePolicy: { frequency: 'BME', driftThreshold: 0.05 },
    indicators: SMA_50_200,
  }),
  (c) => paramsFor('monthly-drift-etf', c),
) {}

export class MonthlyCircuitBreaker extends crossoverStrategy(
  etfConfig({
    strategyName: 'MonthlyCircuitBreaker',
    instruments: MULTI_ASSET,
    backtestPeriod: SINCE_2007,
    maxPositionSize: 0.3,
    rebalancePolicy: {
      frequency: 'BME',
      maxDrawdownTrigger: 0.15,
      maxDrawdownAction: 'flatten',
      circuitBreakerCooldownDays: 10,
    },
    indicators: SMA_50_200,
  }),
  (c) => paramsFor('monthly-circuit-breaker', c),
) {}

export class VolTargetMomentum extends topMomentumStrategy(
  etfConfig({
    strategyName: 'VolTargetMomentum',
    instruments: MULTI_ASSET,
    backtestPeriod: SINCE_2007,
    maxPositionSize: 0.4,
    rebalancePolicy: { frequency: 'BME' },
    riskModel: { type: 'vol_target', targetVol: 0.15, lookback: 42, maxLeverage: 2.0 },
    indicators: [],
  }),
  (c) => paramsFor('vol-target-momentum', c),
) {}

export class QuarterlyDualMomentum extends topMomentumStrategy(
  etfConfig({
    strategyName: 'QuarterlyDualMomentum',
    instruments: MULTI_ASSET,
    backtestPeriod: SINCE_2007,
    maxPositionSize: 0.5,
    rebalancePolicy: { frequency: 'BQE' },
    indicators: [],
  }),
  (c) => paramsFor('quarterly-dual-momentum', c),
) {}

export class QuarterlyTECostGate extends topMomentumStrategy(
  etfConfig({
    strategyName: 'QuarterlyTECostGate',
    strategyType: 'Long Only',
    instruments: MULTI_ASSET,
    backtestPeriod: SINCE_2007,
    maxPositionSize: 0.4,
    rebalancePolicy: {
      frequency: 'BQE',
      trackingErrorThreshold: 0.06,
      trackingErrorWindow: 63,
      maxAnnualTurnover: 4.0,
    },
    indicators: [],
  }),
  (c) => paramsFor('quarterly-te-cost-gate', c),
) {}

export class CrossSectionalMomentum extends crossSectionalStrategy(
  etfConfig({
    strategyName: 'CrossSectionalMomentum',
    strategyType: 'Market Neutral',
    maxPositionSize: 1.0,
    rebalancePolicy: { frequency: 'BME' },
    indicators: [],
  }),
  (c) => paramsFor('cross-sectional-momentum', c),
) {}

export class CrossSectionalReversal extends crossSectionalStrategy(
  etfConfig({
    strategyName: 'CrossSectionalReversal',
    strategyType: 'Market Neutral',
    maxPositionSize: 1.0,
    rebalancePolicy: { frequency: 'W', weekday: 4 },
    indicators: [],
  }),
  (c) => paramsFor('cross-sectional-reversal', c),
) {}

export class FXCrossSectionalMomentum extends crossSectionalStrategy(
  {
    strategyName: 'FXCrossSectionalMomentum',
    strategyType: 'Market Neutral FX Proxy',
    initialCapital: 500_000,
    instruments: ['EURUSD=X', 'GBPUSD=X', 'AUDUSD=X', 'NZDUSD=X'],
    backtestPeriod: { start: '2010-01-04', end: '2026-01-01' },
    benchmarkSymbol: 'DX-Y.NYB',
    benchmarkName: 'US Dollar Index',
    source: 'yfinance',
    executionMode: 'weights',
    rebalancePolicy: { frequency: 'BME' },
    indicators: [],
  },
  (c) => paramsFor('fx-cross-sectional-momentum', c),
) {}

const pairConfig = (strategyName: string, instruments: string[]) =>
  etfConfig({
    strategyName,
    strategyType: 'Market Neutral',
    instruments,
    maxPositionSize: 1.0,
    rebalancePolicy: { frequency: 'D' },
    indicators: [],
  });

export class PairsRatioZScore extends pairsStrategy(pairConfig('PairsRatioZScore', ['KO', 'PEP']), (c) =>
  paramsFor('pairs-ratio-zscore', c),
) {}

export class PairsHedgeRatio extends pairsStrategy(pairConfig('PairsHedgeRatio', ['EWA', 'EWC']), (c) =>
  paramsFor('pairs-hedge-ratio', c),
) {}

export class FXTimeSeriesMomentum extends volScaledTrendStrategy(
  {
    strategyName: 'FXTimeSeriesMomentum',
    strategyType: 'Long / Short FX Proxy',
    initialCapital: 500_000,
    instruments: ['EURUSD=X', 'GBPUSD=X', 'AUDUSD=X', 'NZDUSD=X'],
    backtestPeriod: { start: '2010-01-04', end: '2026-01-01' },
    benchmarkSymbol: 'DX-Y.NYB',
    benchmarkName: 'US Dollar Index',
    source: 'yfinance',
    executionMode: 'weights',
    rebalancePolicy: { frequency: 'BME' },
    indicators: [],
  },
  (c) => paramsFor('fx-time-series-momentum', c),
) {}

export class ContinuousFuturesTrend extends volScaledTrendStrategy(
  {
    strategyName: 'ContinuousFuturesTrend',
    strategyType: 'Long / Short Futures Proxy',
    initialCapital: 1_000_000,
    instruments: ['MES=F', 'MNQ=F', 'ZN=F', 'CL=F', 'GC=F', 'ZC=F'],
    backtestPeriod: { start: '2019-05-06', end: '2026-01-01' },
    benchmarkSymbol: 'SPY',
    benchmarkName: 'SPDR S&P 500 ETF Trust',
    source: 'yfinance',
    executionMode: 'weights',
    rebalancePolicy: { frequency: 'BME' },
    indicators: [],
  },
  (c) => paramsFor('continuous-futures-trend', c),
) {}
