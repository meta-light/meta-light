import { equalWeightSigned, type Frame, isNum } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { ema, rsi, sma } from '../../engine/data';
import { type MaFn, type Mode, PARAMS, paramsFor } from '../../core/config';

export interface CrossoverParams {
  fn: MaFn;
  fast: number;
  slow: number;
  cap: number;
  mode?: Mode;
}

export interface RsiReversionParams {
  period: number;
  entry: number;
  exit: number;
  cap: number;
  mode?: Mode;
}

// Computed inline rather than read from the declared indicator features, so tuned periods need
// no matching declaration. Same values: BarData also runs these kernels on adj_close for 'close'.
const MA = { SMA: sma, EMA: ema };

export function crossoverStrategy(
  defaults: StrategyConfig,
  params: (config: StrategyConfig) => CrossoverParams,
) {
  return class extends WeightsStrategy {
    static readonly config: StrategyConfig = defaults;

    constructor(cfg: StrategyConfig = defaults) {
      super(cfg);
    }

    computeSignals(): Frame {
      const p = params(this.config);
      const px = this.data.getFeature('adj_close');
      const ma = MA[p.fn];
      const below = p.mode === 'long-short' ? -1 : 0;
      return px
        .mapCols((col) => ma(col, p.fast))
        .zip(px.mapCols((col) => ma(col, p.slow)), (f, s) => (!isNum(f) || !isNum(s) ? 0 : f > s ? 1 : f < s ? below : 0));
    }

    computeWeights(): Frame {
      return equalWeightSigned(this.signals, params(this.config).cap);
    }
  };
}

/** Long from RSI < entry until RSI > exit; in long-short, also short from RSI > 100 - entry until RSI < 100 - exit. */
export function rsiReversionStrategy(
  defaults: StrategyConfig,
  params: (config: StrategyConfig) => RsiReversionParams,
) {
  return class extends WeightsStrategy {
    static readonly config: StrategyConfig = defaults;

    constructor(cfg: StrategyConfig = defaults) {
      super(cfg);
    }

    computeSignals(): Frame {
      const p = params(this.config);
      const short = p.mode === 'long-short';
      return this.data.getFeature('adj_close').mapCols((col) => {
        let side = 0;
        return rsi(col, p.period).map((v) => {
          if (Number.isNaN(v)) side = 0;
          else if (side === 0 && v < p.entry) side = 1;
          else if (side === 0 && short && v > 100 - p.entry) side = -1;
          else if ((side === 1 && v > p.exit) || (side === -1 && v < 100 - p.exit)) side = 0;
          return side;
        });
      });
    }

    computeWeights(): Frame {
      return equalWeightSigned(this.signals, params(this.config).cap);
    }
  };
}

const SECTORS = ['XLB', 'XLE', 'XLF', 'XLI', 'XLK', 'XLP', 'XLU', 'XLV', 'XLY'];
const BROAD = ['SPY', 'QQQ', 'IWM'];
const ON_SIGNAL_CHANGE = { frequency: null, rebalanceOnSignalChange: true };

export function etfConfig({
  strategyName,
  instruments = SECTORS,
  backtestPeriod = { start: '2000-01-03', end: '2026-01-01' },
  granularity,
  ...rest
}: Partial<StrategyConfig> & Pick<StrategyConfig, 'strategyName' | 'rebalancePolicy' | 'indicators'>): StrategyConfig {
  return {
    strategyName,
    strategyType: 'Long / Cash',
    initialCapital: 100_000,
    instruments,
    backtestPeriod,
    ...(granularity && { granularity }),
    benchmarkSymbol: 'SPY',
    benchmarkName: 'SPDR S&P 500 ETF Trust',
    source: 'yfinance',
    executionMode: 'weights',
    maxPositionSize: 0.25,
    ...rest,
  };
}

export class DailySMATrend extends crossoverStrategy(
  etfConfig({
    strategyName: 'DailySMATrend',
    // The risk model clips at maxPositionSize after the signal's cap, so the two have to move together.
    maxPositionSize: PARAMS['sma-daily'].cap,
    rebalancePolicy: { frequency: 'D' },
    indicators: [{ function: 'EMA', priceCols: ['close'], params: { periods: [10, 100] } }],
  }),
  (c) => paramsFor('sma-daily', c),
) {}

export class IntradaySMATrend1h extends crossoverStrategy(
  etfConfig({
    strategyName: 'IntradaySMATrend1h',
    instruments: BROAD,
    backtestPeriod: { start: '2026-05-11', end: '2026-07-11' },
    granularity: '1h',
    rebalancePolicy: ON_SIGNAL_CHANGE,
    indicators: [{ function: 'SMA', priceCols: ['close'], params: { periods: [10, 30] } }],
  }),
  (c) => paramsFor('intraday-1h-sma-trend', c),
) {}

export class IntradayEMAScalp1m extends crossoverStrategy(
  etfConfig({
    strategyName: 'IntradayEMAScalp1m',
    instruments: BROAD,
    backtestPeriod: { start: '2026-07-05', end: '2026-07-11' },
    granularity: '1m',
    maxPositionSize: 0.34,
    rebalancePolicy: ON_SIGNAL_CHANGE,
    indicators: [{ function: 'EMA', priceCols: ['close'], params: { periods: [9, 21] } }],
  }),
  (c) => paramsFor('intraday-1m-ema-scalp', c),
) {}

export class IntradayRSI15m extends rsiReversionStrategy(
  etfConfig({
    strategyName: 'IntradayRSI15m',
    instruments: BROAD,
    backtestPeriod: { start: '2026-06-19', end: '2026-07-11' },
    granularity: '15m',
    rebalancePolicy: ON_SIGNAL_CHANGE,
    indicators: [{ function: 'RSI', priceCols: ['close'], params: { periods: [14] } }],
  }),
  (c) => paramsFor('intraday-rsi-15m', c),
) {}

export class WeeklyRSIReversion extends rsiReversionStrategy(
  etfConfig({
    strategyName: 'WeeklyRSIReversion',
    rebalancePolicy: { frequency: 'W', weekday: 4 },
    indicators: [{ function: 'RSI', priceCols: ['close'], params: { periods: [14] } }],
  }),
  (c) => paramsFor('weekly-rsi-reversion', c),
) {}
