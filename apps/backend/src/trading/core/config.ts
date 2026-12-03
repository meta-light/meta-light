// Every tunable knob for the strategies wired to read params, at the values prod runs today.
// A strategy reads its block through paramsFor(id, config); StrategyConfig.params overrides any
// subset of it. Changing a value here changes prod. To try a value, override it (see trading/testing).
// Knobs of strategies not yet wired are listed in trading/todo.md, not here, since editing them
// here would do nothing.

import type { Sizing } from '../strategies/weights/neutral';

export type Mode = 'long-flat' | 'long-short';
export type MaFn = 'SMA' | 'EMA';

export const ENABLED: Record<'telegram' | 'paperCrypto' | 'paperWeather' | 'paperUpdown' | 'paperP0', boolean> = {
  telegram: false,
  paperCrypto: true,
  paperWeather: true,
  paperUpdown: true,
  paperP0: true,
};

const LONG_FLAT = 'long-flat' as Mode;
type RankEnd = 'largest' | 'smallest';
type Hedge = 'ratio' | 'ols';

/** Multipliers are on the bar close, except stop/stop_limit protection, which are on the entry price. */
export type Entry =
  | { kind: 'market' }
  | { kind: 'bracket'; takeProfit: number; stopLoss: number }
  | { kind: 'limit'; at: number; expires: number };

export type Protect =
  | { kind: 'none' }
  | { kind: 'stop'; stop: number }
  | { kind: 'stop_limit'; stop: number; limit: number }
  | { kind: 'trail'; percent: number }
  | { kind: 'trail_limit'; trail: number; offset: number };

type EntryGuard = 'pending' | 'flag';

const MARKET = { kind: 'market' } as Entry;
const NO_PROTECT = { kind: 'none' } as Protect;
const SMA_CROSS = {
  mode: LONG_FLAT,
  fast: 20,
  slow: 50,
  skipIfPending: false,
  cancelOnExit: true,
};
const RSI_ENTRY = {
  mode: LONG_FLAT,
  period: 14,
  takeProfit: null as { at: number; expires: number } | null,
};
const BREAKOUT = { lookback: 20, stopBuffer: 0.002, size: 0.1, expires: 5 };

export const SIGNALS = {
  sma: { fast: 20, slow: 50 },
  ema: { fast: 12, slow: 26 },
  rsi: { period: 14, oversold: 30, overbought: 70 },
  stochastic: {
    period: 14,
    kSmooth: 3,
    dSmooth: 3,
    oversold: 20,
    overbought: 80,
  },
  macd: { fast: 12, slow: 26, signal: 9 },
  bollinger: { period: 20, nStd: 2 },
  adx: { period: 14, trendLevel: 25 },
  meanReversion: { period: 20, band: 0.05 },
  liquidity: { window: 9, low: 30, high: 70 },
  combinedMomentum: { cut: 0.1, minAgree: 2 },
};

export const LEGACY = {
  SMA_Crossover: { threshold: 0.5, weight: 1.0 },
  EMA_Crossover: { threshold: 0.5, weight: 1.1 },
  RSI_Oversold_Overbought: { threshold: 0.55, weight: 1.2 },
  MACD_Signal: { threshold: 0.5, weight: 1.2 },
  Bollinger_Bands: { threshold: 0.55, weight: 1.0 },
  Stochastic_Oscillator: { threshold: 0.6, weight: 0.9 },
  ADX_Trend: { threshold: 0.55, weight: 1.1 },
  Combined_Momentum: { threshold: 0.55, weight: 1.2 },
  Pattern_Recognition: { threshold: 0.5, weight: 0.8 },
  Mean_Reversion: { threshold: 0.45, weight: 0.9 },
  Liquidity_Based: { threshold: 0.5, weight: 1.4 },
};

export const PARAMS = {
  'sma-daily': {
    mode: LONG_FLAT,
    fn: 'EMA' as MaFn,
    fast: 10,
    slow: 100,
    cap: 1 / 3,
    overlay: {
      vol: 0.3,
      lookback: 60,
      every: 'W' as 'D' | 'W' | 'M',
      trend: 0,
      lev: 1,
    },
  },
  'sma-walkforward': { fn: 'SMA' as MaFn, fast: 50, slow: 200, cap: 0.25 },
  'intraday-1h-sma-trend': {
    mode: LONG_FLAT,
    fn: 'SMA' as MaFn,
    fast: 10,
    slow: 30,
    cap: 0.25,
  },
  'intraday-1m-ema-scalp': {
    mode: LONG_FLAT,
    fn: 'EMA' as MaFn,
    fast: 9,
    slow: 21,
    cap: 0.34,
  },
  'intraday-rsi-15m': {
    mode: LONG_FLAT,
    period: 14,
    entry: 35,
    exit: 55,
    cap: 0.25,
  },
  'weekly-rsi-reversion': {
    mode: LONG_FLAT,
    period: 14,
    entry: 35,
    exit: 60,
    cap: 0.25,
  },
  'sma-crossover': {
    mode: LONG_FLAT,
    threshold: LEGACY.SMA_Crossover.threshold,
    cap: 0.5,
    ...SIGNALS.sma,
  },
  'ema-crossover': {
    mode: LONG_FLAT,
    threshold: LEGACY.EMA_Crossover.threshold,
    cap: 0.5,
    ...SIGNALS.ema,
  },
  'rsi-oversold-overbought': {
    mode: LONG_FLAT,
    threshold: LEGACY.RSI_Oversold_Overbought.threshold,
    cap: 0.5,
    ...SIGNALS.rsi,
  },
  'macd-signal': {
    mode: LONG_FLAT,
    threshold: LEGACY.MACD_Signal.threshold,
    cap: 0.5,
    ...SIGNALS.macd,
  },
  'bollinger-bands': {
    mode: LONG_FLAT,
    threshold: LEGACY.Bollinger_Bands.threshold,
    cap: 0.5,
    ...SIGNALS.bollinger,
  },
  'stochastic-oscillator': {
    mode: LONG_FLAT,
    threshold: LEGACY.Stochastic_Oscillator.threshold,
    cap: 0.5,
    ...SIGNALS.stochastic,
  },
  'adx-trend': {
    mode: LONG_FLAT,
    threshold: LEGACY.ADX_Trend.threshold,
    cap: 0.5,
    ...SIGNALS.adx,
  },
  'combined-momentum': {
    mode: LONG_FLAT,
    threshold: LEGACY.Combined_Momentum.threshold,
    cap: 0.5,
    ...SIGNALS.combinedMomentum,
    rsi: SIGNALS.rsi,
    macd: SIGNALS.macd,
    stochastic: SIGNALS.stochastic,
  },
  'pattern-recognition': {
    mode: LONG_FLAT,
    threshold: LEGACY.Pattern_Recognition.threshold,
    cap: 0.5,
  },
  'mean-reversion': {
    mode: LONG_FLAT,
    threshold: LEGACY.Mean_Reversion.threshold,
    cap: 0.5,
    ...SIGNALS.meanReversion,
  },
  'liquidity-based': {
    mode: LONG_FLAT,
    threshold: LEGACY.Liquidity_Based.threshold,
    cap: 0.5,
    ...SIGNALS.liquidity,
  },
  'signal-confluence': {
    mode: LONG_FLAT,
    entry: 0.1,
    exit: -0.1,
    minStrength: 0.25,
    minConfidence: 0.25,
    volatilityPenalty: 0.5,
    liquidityBonus: 0.1,
    alignmentBonus: 0.1,
    minConfluence: 2,
    defaultLiquidity: 0.5,
    volatileAbove: 0.05,
    trendAbove: 0.02,
    signals: SIGNALS,
    legacy: LEGACY,
  },
  'macd-trend': { mode: LONG_FLAT, ...SIGNALS.macd, cap: 0.25 },
  'bollinger-reversion': { mode: LONG_FLAT, period: 20, nStd: 2, cap: 0.25 },
  // Daily bars, so 1400/2100/2450 days stand in for the 200/300/350-week SMAs.
  'wma-accumulation': {
    w200: 1400,
    w300: 2100,
    w350: 2450,
    deepDiscount: 0.8,
    exitMultiple: 2,
    below350: 1,
    below300: 0.75,
    below200: 0.5,
  },
  'mvrv-accumulation': { allInBelow: 1, halfInBelow: 1.2, exitAbove: 2.5 },
  'risk-parity-capped': { warmup: 126 },
  'risk-parity-multiasset': { warmup: 63 },
  'vol-target-trend': {
    mode: LONG_FLAT,
    fn: 'SMA' as MaFn,
    fast: 50,
    slow: 200,
    cap: 0.34,
  },
  'monthly-drift-etf': {
    mode: LONG_FLAT,
    fn: 'SMA' as MaFn,
    fast: 50,
    slow: 200,
    cap: 0.3,
  },
  'monthly-circuit-breaker': {
    mode: LONG_FLAT,
    fn: 'SMA' as MaFn,
    fast: 50,
    slow: 200,
    cap: 0.3,
  },
  'vol-target-momentum': {
    mode: LONG_FLAT,
    lookback: 126,
    topN: 3,
    positiveOnly: true,
    cap: 0.4,
  },
  'quarterly-dual-momentum': {
    mode: LONG_FLAT,
    lookback: 252,
    topN: 2,
    positiveOnly: true,
    cap: 0.5,
  },
  'quarterly-te-cost-gate': {
    mode: LONG_FLAT,
    lookback: 126,
    topN: 3,
    positiveOnly: false,
    cap: 0.4,
  },
  'cross-sectional-momentum': {
    lookback: 252,
    perSide: 3,
    longs: 'largest' as RankEnd,
  },
  'cross-sectional-reversal': {
    lookback: 21,
    perSide: 3,
    longs: 'smallest' as RankEnd,
  },
  'fx-cross-sectional-momentum': {
    lookback: 63,
    perSide: 1,
    longs: 'largest' as RankEnd,
  },
  'pairs-ratio-zscore': {
    lookback: 60,
    entry: 2.0,
    exit: 0.5,
    hedge: 'ratio' as Hedge,
  },
  'pairs-hedge-ratio': {
    lookback: 60,
    entry: 2.0,
    exit: 0.5,
    hedge: 'ols' as Hedge,
  },
  'fx-time-series-momentum': {
    trend: 'momentum' as const,
    lookback: 126,
    volLookback: 63,
  },
  'continuous-futures-trend': {
    trend: 'ma' as const,
    fast: 63,
    slow: 252,
    volLookback: 63,
  },
  'daily-partial-drift': { lookback: 63, cap: 0.35 },
  'monthly-inverse-vol': { lookback: 63, cap: 0.35 },
  'signal-change-defensive': { sma: 200, cap: 0.5 },
  'market-sma-cross': {
    ...SMA_CROSS,
    size: 0.18,
    entry: MARKET,
    protect: NO_PROTECT,
    skipIfPending: true,
  },
  'signal-change-rotation-orders': {
    ...SMA_CROSS,
    size: 0.18,
    entry: MARKET,
    protect: NO_PROTECT,
    cancelOnExit: false,
  },
  'bracket-trend': {
    ...SMA_CROSS,
    size: 0.15,
    entry: { kind: 'bracket', takeProfit: 1.06, stopLoss: 0.97 } as Entry,
    protect: NO_PROTECT,
  },
  'stop-loss-protection': {
    ...SMA_CROSS,
    size: 0.15,
    entry: MARKET,
    protect: { kind: 'stop', stop: 0.95 } as Protect,
  },
  'stop-limit-protection': {
    ...SMA_CROSS,
    size: 0.15,
    entry: MARKET,
    protect: { kind: 'stop_limit', stop: 0.96, limit: 0.955 } as Protect,
  },
  'trailing-stop-limit': {
    ...SMA_CROSS,
    size: 0.15,
    entry: MARKET,
    protect: { kind: 'trail_limit', trail: 0.04, offset: 0.005 } as Protect,
  },
  'trailing-stop-trend': {
    ...SMA_CROSS,
    size: 0.15,
    entry: MARKET,
    protect: { kind: 'trail', percent: 0.04 } as Protect,
  },
  // entryGuard 'pending' skips entry while any order is live; 'flag' only until the entry order
  // has been placed. exitAbove null means no RSI exit.
  'market-rsi-reversion': {
    ...RSI_ENTRY,
    entryBelow: 35,
    exitAbove: 60 as number | null,
    size: 0.12,
    entry: MARKET,
    protect: NO_PROTECT,
    entryGuard: 'pending' as EntryGuard,
  },
  'bracket-rsi-reversion': {
    ...RSI_ENTRY,
    entryBelow: 35,
    exitAbove: 70 as number | null,
    size: 0.15,
    entry: { kind: 'bracket', takeProfit: 1.04, stopLoss: 0.98 } as Entry,
    protect: NO_PROTECT,
    entryGuard: 'pending' as EntryGuard,
  },
  'trailing-stop-rsi': {
    ...RSI_ENTRY,
    entryBelow: 38,
    exitAbove: 65 as number | null,
    size: 0.15,
    entry: MARKET,
    protect: { kind: 'trail', percent: 0.05 } as Protect,
    entryGuard: 'pending' as EntryGuard,
  },
  'limit-rsi-dip': {
    ...RSI_ENTRY,
    entryBelow: 40,
    exitAbove: null as number | null,
    size: 0.15,
    entry: { kind: 'limit', at: 0.985, expires: 3 } as Entry,
    protect: NO_PROTECT,
    takeProfit: { at: 1.03, expires: 3 } as {
      at: number;
      expires: number;
    } | null,
    entryGuard: 'pending' as EntryGuard,
  },
  'intraday-5m-bracket-reversion': {
    ...RSI_ENTRY,
    entryBelow: 30,
    exitAbove: null as number | null,
    size: 0.2,
    entry: { kind: 'bracket', takeProfit: 1.006, stopLoss: 0.996 } as Entry,
    protect: NO_PROTECT,
    entryGuard: 'flag' as EntryGuard,
  },
  // limitBuffer null enters with a plain stop; otherwise a stop-limit capped that far above the stop.
  'stop-breakout-entry': {
    ...BREAKOUT,
    hold: 10,
    limitBuffer: null as number | null,
  },
  // Session is UTC minutes [start, end); 13:30–15:00 is the US open. placebo swaps sweeps for random entries.
  'liquidity-sweep-reversal': {
    mode: 'long-short' as Mode,
    swingLookback: 36,
    snapbackBars: 3,
    reclaim: 'level' as 'level' | 'sweep-open',
    session: { start: 810, end: 900 } as { start: number; end: number } | null,
    stopBuffer: 0.0005,
    targetR: 2,
    maxBars: 24 as number | null,
    size: 0.2,
    placebo: null as { rate: number; seed: number } | null,
  },
  'stop-limit-breakout': {
    ...BREAKOUT,
    hold: 12,
    limitBuffer: 0.004 as number | null,
  },
  'futures-donchian-contracts': {
    breakout: 55,
    atrWindow: 20,
    riskFraction: 0.005,
    notionalCap: 0.25,
    marginCap: 0.15,
  },
  'fx-momentum-lots': {
    lookback: 126,
    atrWindow: 20,
    riskFraction: 0.005,
    notionalCap: 0.2,
  },
  // Prices here are multiples of the reference: stopAt 1.001 is 0.1% above the prior high.
  'intraday-30m-stop-breakout': {
    lookback: 12,
    stopAt: 1.001,
    size: 0.2,
    expires: 3,
    hold: 8,
  },
  'limit-trend-pullback': {
    sma: 50,
    size: 0.12,
    entry: { at: 0.99, expires: 2 },
    takeProfit: { at: 1.04, expires: 5 },
  },
  'monthly-rotation-orders': { lookback: 126, topN: 3 },
  'oco-dip-or-breakout': {
    every: 5,
    size: 0.1,
    dip: 0.98,
    breakout: 1.02,
    expires: 5,
    hold: 10,
  },
  'funding-carry': { lookback: 168, every: 24, perSide: 3, minSpreadApr: 0.1 },
  // APRs are annualized trailing funding; entry has to cover fees and spread on both legs, both ways.
  'cash-carry': { lookback: 168, entryApr: 0.15, exitApr: 0.05, gross: 1 },
  'funding-carry-neutral': {
    lookback: 168, every: 24, perSide: 3, minSpreadApr: 0.1,
    sizing: 'beta' as Sizing, riskLookback: 720, minDollarVolume: 1e6, benchmark: 'BTC-USD',
  },
  // A 5% OI drop in 4h with a 3% price move is a large flush on majors; hold half a day.
  'oi-flush': { window: 4, oiDrop: 0.05, priceDrop: 0.03, hold: 12, size: 0.25, fadeSqueezes: true },
  'xs-momentum-neutral': {
    lookback: 720, every: 24, perSide: 3,
    sizing: 'beta' as Sizing, riskLookback: 720, minDollarVolume: 1e6, benchmark: 'BTC-USD',
  },
  'cycle-confluence': {
    w200: 1400,
    mvrvBelow: 1,
    puellBelow: 0.5,
    puellWindow: 365,
    fearGreedBelow: 20,
    exitMultiple: 2,
    exitMvrvAbove: 2.5,
  },
};

export type StrategyId = keyof typeof PARAMS;
export type Params<K extends StrategyId> = (typeof PARAMS)[K];
export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

export function deepMerge<T>(base: T, over: unknown): T {
  if (over === undefined) return base;
  if (
    typeof base !== 'object' ||
    base === null ||
    typeof over !== 'object' ||
    over === null
  )
    return over as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(out[k], v);
  return out as T;
}

export function paramsFor<K extends StrategyId>(
  id: K,
  config: { params?: object },
): Params<K> {
  return deepMerge(PARAMS[id], config.params);
}
