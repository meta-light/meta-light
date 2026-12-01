import type { Strategy } from '../core/strategy';
import type { StrategyConfig } from '../core/types';
import * as bollingerReversion from '../strategies/weights/bollinger-reversion';
import * as cycleConfluence from '../strategies/weights/cycle-confluence';
import * as dailyPartialDrift from '../strategies/weights/daily-partial-drift';
import * as cashCarry from '../strategies/weights/cash-carry';
import * as fundingCarry from '../strategies/weights/funding-carry';
import * as macdTrend from '../strategies/weights/macd-trend';
import * as neutral from '../strategies/weights/neutral';
import * as oiFlush from '../strategies/weights/oi-flush';
import * as mvrvAccumulation from '../strategies/weights/mvrv-accumulation';
import * as monthlyInverseVol from '../strategies/weights/monthly-inverse-vol';
import * as signalChangeDefensive from '../strategies/weights/signal-change-defensive';
import * as signalConfluence from '../strategies/weights/signal-confluence';
import * as wmaAccumulation from '../strategies/weights/wma-accumulation';
import * as legacy from '../strategies/weights/legacy';
import * as portfolio from '../strategies/weights/portfolio';
import * as templates from '../strategies/weights/templates';
import * as atrTarget from '../strategies/orders/atr-target';
import * as breakout from '../strategies/orders/breakout';
import * as crossover from '../strategies/orders/crossover';
import * as rsi from '../strategies/orders/rsi';
import * as intraday30mStopBreakout from '../strategies/orders/intraday-30m-stop-breakout';
import * as limitTrendPullback from '../strategies/orders/limit-trend-pullback';
import * as liquiditySweep from '../strategies/orders/liquidity-sweep';
import * as monthlyRotationOrders from '../strategies/orders/monthly-rotation-orders';
import * as ocoDipOrBreakout from '../strategies/orders/oco-dip-or-breakout';

export type StrategyMode = 'weights' | 'orders';

export interface StrategyEntry {
  id: string;
  mode: StrategyMode;
  config: StrategyConfig;
  minAssets: number;
  maxAssets?: number;
  fixedUniverse?: boolean;
  assetClass?: 'fx' | 'futures';
  /** Reads `getFeature('funding')`, so it only runs where the caller passes `fetchFunding`. */
  needsFunding?: boolean;
  /** Reads `getFeature('open_interest')`, so it only runs where the caller passes `fetchOpenInterest`. */
  needsOpenInterest?: boolean;
  create(config: StrategyConfig): Strategy;
}

type Options = Pick<
  StrategyEntry,
  'minAssets' | 'maxAssets' | 'fixedUniverse' | 'assetClass' | 'needsFunding' | 'needsOpenInterest'
>;

function def(
  id: string,
  mode: StrategyMode,
  mod: { config: StrategyConfig },
  Cls: new (config: StrategyConfig) => Strategy,
  options: Partial<Options> = {},
): StrategyEntry {
  return {
    id,
    mode,
    config: mod.config,
    minAssets: 1,
    ...options,
    create: (config) => new Cls(config),
  };
}

const PAIR = { minAssets: 2, maxAssets: 2 };
const PORTFOLIO = { minAssets: 2 };
const BTC_ONLY = { fixedUniverse: true, maxAssets: 1 };

const ENTRIES: StrategyEntry[] = [
  def('wma-accumulation', 'weights', wmaAccumulation, wmaAccumulation.WMAAccumulation, BTC_ONLY),
  def('mvrv-accumulation', 'weights', mvrvAccumulation, mvrvAccumulation.MVRVAccumulation, BTC_ONLY),
  def('cycle-confluence', 'weights', cycleConfluence, cycleConfluence.CycleConfluence, BTC_ONLY),
  def('adx-trend', 'weights', legacy.ADXTrend, legacy.ADXTrend),
  def(
    'bollinger-bands',
    'weights',
    legacy.BollingerBands,
    legacy.BollingerBands,
  ),
  def(
    'bollinger-reversion',
    'weights',
    bollingerReversion,
    bollingerReversion.BollingerReversion,
  ),
  def(
    'combined-momentum',
    'weights',
    legacy.CombinedMomentum,
    legacy.CombinedMomentum,
  ),
  def(
    'continuous-futures-trend',
    'weights',
    portfolio.ContinuousFuturesTrend,
    portfolio.ContinuousFuturesTrend,
    { assetClass: 'futures' },
  ),
  def(
    'cross-sectional-momentum',
    'weights',
    portfolio.CrossSectionalMomentum,
    portfolio.CrossSectionalMomentum,
    { minAssets: 6 },
  ),
  def(
    'cross-sectional-reversal',
    'weights',
    portfolio.CrossSectionalReversal,
    portfolio.CrossSectionalReversal,
    { minAssets: 6 },
  ),
  def(
    'daily-partial-drift',
    'weights',
    dailyPartialDrift,
    dailyPartialDrift.DailyPartialDrift,
  ),
  def('ema-crossover', 'weights', legacy.EMACrossover, legacy.EMACrossover),
  def(
    'fx-cross-sectional-momentum',
    'weights',
    portfolio.FXCrossSectionalMomentum,
    portfolio.FXCrossSectionalMomentum,
    { minAssets: 2, assetClass: 'fx' },
  ),
  def(
    'fx-time-series-momentum',
    'weights',
    portfolio.FXTimeSeriesMomentum,
    portfolio.FXTimeSeriesMomentum,
    { assetClass: 'fx' },
  ),
  def(
    'intraday-1h-sma-trend',
    'weights',
    templates.IntradaySMATrend1h,
    templates.IntradaySMATrend1h,
  ),
  def(
    'intraday-1m-ema-scalp',
    'weights',
    templates.IntradayEMAScalp1m,
    templates.IntradayEMAScalp1m,
  ),
  def(
    'intraday-rsi-15m',
    'weights',
    templates.IntradayRSI15m,
    templates.IntradayRSI15m,
  ),
  def(
    'liquidity-based',
    'weights',
    legacy.LiquidityBased,
    legacy.LiquidityBased,
  ),
  def('macd-signal', 'weights', legacy.MACDSignal, legacy.MACDSignal),
  def('macd-trend', 'weights', macdTrend, macdTrend.MACDTrend),
  def('funding-carry', 'weights', fundingCarry, fundingCarry.FundingCarry, { ...PORTFOLIO, needsFunding: true }),
  def('cash-carry', 'weights', cashCarry, cashCarry.CashCarry, { ...PORTFOLIO, needsFunding: true }),
  def('oi-flush', 'weights', oiFlush, oiFlush.OiFlush, { needsOpenInterest: true }),
  def('funding-carry-neutral', 'weights', { config: neutral.carryConfig }, neutral.FundingCarryNeutral, { ...PORTFOLIO, needsFunding: true }),
  def('xs-momentum-neutral', 'weights', { config: neutral.momentumConfig }, neutral.XSMomentumNeutral, PORTFOLIO),
  def('mean-reversion', 'weights', legacy.MeanReversion, legacy.MeanReversion),
  def(
    'monthly-circuit-breaker',
    'weights',
    portfolio.MonthlyCircuitBreaker,
    portfolio.MonthlyCircuitBreaker,
  ),
  def(
    'monthly-drift-etf',
    'weights',
    portfolio.MonthlyDriftETFTrend,
    portfolio.MonthlyDriftETFTrend,
  ),
  def(
    'monthly-inverse-vol',
    'weights',
    monthlyInverseVol,
    monthlyInverseVol.MonthlyInverseVol,
    PORTFOLIO,
  ),
  def(
    'pairs-hedge-ratio',
    'weights',
    portfolio.PairsHedgeRatio,
    portfolio.PairsHedgeRatio,
    PAIR,
  ),
  def(
    'pairs-ratio-zscore',
    'weights',
    portfolio.PairsRatioZScore,
    portfolio.PairsRatioZScore,
    PAIR,
  ),
  def(
    'pattern-recognition',
    'weights',
    legacy.PatternRecognition,
    legacy.PatternRecognition,
  ),
  def(
    'quarterly-dual-momentum',
    'weights',
    portfolio.QuarterlyDualMomentum,
    portfolio.QuarterlyDualMomentum,
    PORTFOLIO,
  ),
  def(
    'quarterly-te-cost-gate',
    'weights',
    portfolio.QuarterlyTECostGate,
    portfolio.QuarterlyTECostGate,
    PORTFOLIO,
  ),
  def(
    'risk-parity-capped',
    'weights',
    portfolio.RiskParityCapped,
    portfolio.RiskParityCapped,
    PORTFOLIO,
  ),
  def(
    'risk-parity-multiasset',
    'weights',
    portfolio.RiskParityMultiAsset,
    portfolio.RiskParityMultiAsset,
    PORTFOLIO,
  ),
  def(
    'rsi-oversold-overbought',
    'weights',
    legacy.RSIOversoldOverbought,
    legacy.RSIOversoldOverbought,
  ),
  def(
    'signal-change-defensive',
    'weights',
    signalChangeDefensive,
    signalChangeDefensive.SignalChangeDefensiveRotation,
    { fixedUniverse: true },
  ),
  def(
    'signal-confluence',
    'weights',
    signalConfluence,
    signalConfluence.SignalConfluence,
  ),
  def('sma-crossover', 'weights', legacy.SMACrossover, legacy.SMACrossover),
  def('sma-daily', 'weights', templates.DailySMATrend, templates.DailySMATrend),
  def(
    'stochastic-oscillator',
    'weights',
    legacy.StochasticOscillator,
    legacy.StochasticOscillator,
  ),
  def(
    'vol-target-momentum',
    'weights',
    portfolio.VolTargetMomentum,
    portfolio.VolTargetMomentum,
    PORTFOLIO,
  ),
  def(
    'vol-target-trend',
    'weights',
    portfolio.VolTargetTrend,
    portfolio.VolTargetTrend,
  ),
  def(
    'weekly-rsi-reversion',
    'weights',
    templates.WeeklyRSIReversion,
    templates.WeeklyRSIReversion,
  ),
  def(
    'bracket-rsi-reversion',
    'orders',
    rsi.BracketRSIReversion,
    rsi.BracketRSIReversion,
  ),
  def('bracket-trend', 'orders', crossover.BracketTrend, crossover.BracketTrend),
  def(
    'futures-donchian-contracts',
    'orders',
    atrTarget.FuturesDonchianContracts,
    atrTarget.FuturesDonchianContracts,
    { assetClass: 'futures' },
  ),
  def(
    'fx-momentum-lots',
    'orders',
    atrTarget.FXMomentumLots,
    atrTarget.FXMomentumLots,
    { assetClass: 'fx' },
  ),
  def(
    'intraday-30m-stop-breakout',
    'orders',
    intraday30mStopBreakout,
    intraday30mStopBreakout.IntradayStopBreakout30m,
  ),
  def(
    'intraday-5m-bracket-reversion',
    'orders',
    rsi.IntradayBracketReversion5m,
    rsi.IntradayBracketReversion5m,
  ),
  def('limit-rsi-dip', 'orders', rsi.LimitRSIDipBuyer, rsi.LimitRSIDipBuyer),
  def(
    'limit-trend-pullback',
    'orders',
    limitTrendPullback,
    limitTrendPullback.LimitTrendPullback,
  ),
  def(
    'market-rsi-reversion',
    'orders',
    rsi.MarketRSIReversion,
    rsi.MarketRSIReversion,
  ),
  def(
    'market-sma-cross',
    'orders',
    crossover.MarketSMACrossover,
    crossover.MarketSMACrossover,
  ),
  def(
    'monthly-rotation-orders',
    'orders',
    monthlyRotationOrders,
    monthlyRotationOrders.MonthlyRotationOrders,
    PORTFOLIO,
  ),
  def(
    'oco-dip-or-breakout',
    'orders',
    ocoDipOrBreakout,
    ocoDipOrBreakout.OCODipOrBreakout,
  ),
  def(
    'signal-change-rotation-orders',
    'orders',
    crossover.SignalChangeRotationOrders,
    crossover.SignalChangeRotationOrders,
  ),
  def('liquidity-sweep-reversal', 'orders', liquiditySweep, liquiditySweep.LiquiditySweepReversal),
  def(
    'stop-breakout-entry',
    'orders',
    breakout.StopBreakoutEntry,
    breakout.StopBreakoutEntry,
  ),
  def(
    'stop-limit-breakout',
    'orders',
    breakout.StopLimitBreakout,
    breakout.StopLimitBreakout,
  ),
  def(
    'stop-limit-protection',
    'orders',
    crossover.StopLimitProtection,
    crossover.StopLimitProtection,
  ),
  def(
    'stop-loss-protection',
    'orders',
    crossover.ProtectiveStopLoss,
    crossover.ProtectiveStopLoss,
  ),
  def(
    'trailing-stop-limit',
    'orders',
    crossover.TrailingStopLimitTrend,
    crossover.TrailingStopLimitTrend,
  ),
  def(
    'trailing-stop-rsi',
    'orders',
    rsi.TrailingStopRSI,
    rsi.TrailingStopRSI,
  ),
  def(
    'trailing-stop-trend',
    'orders',
    crossover.TrailingStopTrend,
    crossover.TrailingStopTrend,
  ),
];

export const REGISTRY: ReadonlyMap<string, StrategyEntry> = new Map(
  ENTRIES.map((e) => [e.id, e]),
);

export function getStrategy(id: string): StrategyEntry {
  const entry = REGISTRY.get(id);
  if (!entry)
    throw new Error(
      `Unknown strategy "${id}". Known: ${[...REGISTRY.keys()].join(', ')}`,
    );
  return entry;
}
