import { Frame, pctChange } from '../core/frame';
import { type CommissionScheme, type SlippageModel, type StrategyConfig } from '../core/types';
import { Backtester, type BacktesterOptions, type BacktestResult } from './backtester';
import { BarData, type DataBar } from './data';
import { getContractSpec } from './execution/contract-spec';
import { FixedBpsWeightCostModel } from './portfolio/weight-cost';
import { type FundingRate, fundingPerBar } from './portfolio/funding';
import { intervalMs } from '../data/interval';
import { toMs } from './metrics/series';
import { createFetchSeries, type FetchSeries } from '../cycle/series';
import { overlayOn, overlayRiskModel, parseOverlay } from './risk/overlay';
import { RiskModelChain } from './risk/base';
import { defaultRiskModel } from './risk/factory';
import { AssetLeverageCap } from './risk/max-leverage';
import { deepMerge, PARAMS } from '../core/config';
import { getStrategy, type StrategyEntry } from './registry';
import { membershipMask, type Membership } from './universe';

export interface BarRequest {
  asset: string;
  start: string;
  end: string;
  interval: string;
}

export type FetchBars = (request: BarRequest) => Promise<DataBar[]>;

export interface RunOptions {
  strategy: string;
  entry?: StrategyEntry;
  /** Deep-merged over the strategy's config.params, which paramsFor merges over config.ts. */
  params?: object;
  maxPositionSize?: number;
  assets?: string[];
  start?: string;
  end?: string;
  interval?: string;
  capital?: number;
  bars?: Record<string, readonly DataBar[]>;
  fetchBars?: FetchBars;
  fetchSeries?: FetchSeries;
  costs?: { commission?: CommissionScheme; slippage?: SlippageModel };
  backtester?: BacktesterOptions;
  fetchFunding?: (asset: string, startMs: number, endMs: number) => Promise<readonly FundingRate[]>;
  fetchOpenInterest?: (asset: string, startMs: number, endMs: number) => Promise<OpenInterest>;
  /**
   * Who may be held when, from `rankUniverse`; `assets` should be its `universeAssets`. Assets then join and
   * leave mid-run instead of the start being trimmed to the latest first bar.
   */
  universe?: readonly Membership[];
  maxLeverage?: Readonly<Record<string, number>>;
}

/** `[ms, open interest]` samples, oldest first. */
export type OpenInterest = readonly (readonly [number, number])[];

export interface RunResult {
  strategy: string;
  config: StrategyConfig;
  result: BacktestResult;
}

export async function runStrategy(options: RunOptions): Promise<RunResult> {
  const entry = options.entry ?? getStrategy(options.strategy);
  const assets = resolveAssets(entry, options.assets);
  const config = withOverrides(entry, assets, options);
  const { start, end } = config.backtestPeriod;
  const interval = config.granularity ?? '1d';

  const loaded = await loadBars(assets, { start, end, interval }, options);
  const data = new BarData(loaded.bars, config.indicators);
  await addSeries(data, config, interval, options.fetchSeries);

  const benchmark = data.getFeature('adj_close').col(assets[0]!);
  const funding = options.fetchFunding && (await loadFunding(assets, data.dates, intervalMs(interval), options.fetchFunding));
  if (funding?.feature) data.addFeature('funding', funding.feature);
  const oi = options.fetchOpenInterest && (await loadOpenInterest(assets, data.dates, intervalMs(interval), options.fetchOpenInterest));
  if (oi) data.addFeature('open_interest', oi.feature);
  const backtester = new Backtester(entry.create(config), data, {
    benchmarkReturns: { index: data.dates, values: pctChange(benchmark) },
    periodsPerYear: periodsPerYear(interval, assets),
    ...withLeverageCap(overlayModel(entry, config), config, options.maxLeverage),
    ...weightCost(options.costs),
    ...funding?.options,
    ...(options.universe && { universe: membershipMask(options.universe, data.getFeature('close')) }),
    ...options.backtester,
  });
  const result = backtester.run();
  result.warnings.unshift(
    ...assetClassWarnings(entry, assets),
    ...loaded.warnings,
    ...(funding?.warnings ?? []),
    ...(oi?.warnings ?? []),
    ...warmupWarnings(config, data.dates.length),
  );
  return { strategy: entry.id, config, result };
}

/**
 * Weights mode never reads config.commission/slippage and would charge the backtester's 1 bp default, so
 * `costs` also sets the turnover charge to their summed bps. A per-share commission has no turnover form
 * and leaves the default in place.
 */
function weightCost(costs: RunOptions['costs']): Pick<BacktesterOptions, 'weightCostModel'> {
  const { commission, slippage } = costs ?? {};
  if (!commission && !slippage) return {};
  if (commission && commission.type !== 'fixed_bps') return {};
  const fee = commission?.bps ?? 0;
  const assetBps = Object.fromEntries(Object.entries(slippage?.perAsset ?? {}).map(([a, bps]) => [a, fee + bps]));
  return { weightCostModel: new FixedBpsWeightCostModel(fee + (slippage?.bps ?? 0), 0, assetBps) };
}

async function loadFunding(
  assets: readonly string[],
  dates: readonly string[],
  step: number,
  fetch: NonNullable<RunOptions['fetchFunding']>,
): Promise<{ options: Pick<BacktesterOptions, 'funding'>; feature?: Frame; warnings: string[] } | undefined> {
  if (!dates.length) return undefined;
  const first = toMs(dates[0]!);
  const end = toMs(dates[dates.length - 1]!) + step + 1;
  const warnings: string[] = [];
  const rates: Record<string, readonly FundingRate[]> = {};
  for (const asset of assets) {
    const series = await fetch(asset, first, end);
    if (!series.length) continue;
    rates[asset] = series;
    const from = series.reduce((m, r) => Math.min(m, r[0]), Infinity);
    if (from > first + step + 3_600_000)
      warnings.push(`${asset}: no funding data before ${new Date(from).toISOString().slice(0, 10)}; bars before it pay none`);
  }
  if (!Object.keys(rates).length) return { options: {}, warnings };
  const funding = fundingPerBar(dates, rates, step);
  return { options: { funding }, feature: fundingFeature(funding, rates, step), warnings };
}

/**
 * The charge frame as a strategy feature: rows before an asset's first payment read NaN rather than the 0 the
 * charge uses, so missing history can't pass for neutral funding. Row t holds payments in (t, t + step], all
 * settled by bar t's close, when weights set on row t take effect.
 */
function fundingFeature(funding: Frame, rates: Readonly<Record<string, readonly FundingRate[]>>, step: number): Frame {
  const firstPaid = funding.columns.map((a) => Math.round(rates[a]!.reduce((m, r) => Math.min(m, r[0]), Infinity) / 3_600_000) * 3_600_000);
  const values = funding.values.map((row, i) => {
    const end = toMs(funding.index[i]!) + step;
    return row.map((v, j) => (end < firstPaid[j]! ? NaN : v));
  });
  return new Frame(funding.index, funding.columns, values);
}

async function loadOpenInterest(
  assets: readonly string[],
  dates: readonly string[],
  step: number,
  fetch: NonNullable<RunOptions['fetchOpenInterest']>,
): Promise<{ feature: Frame; warnings: string[] } | undefined> {
  if (!dates.length) return undefined;
  const end = toMs(dates[dates.length - 1]!) + step + 1;
  const series: Record<string, OpenInterest> = {};
  const warnings: string[] = [];
  for (const asset of assets) {
    series[asset] = await fetch(asset, toMs(dates[0]!) - 2 * step, end);
    if (!series[asset]!.length) warnings.push(`${asset}: no open interest recorded in the window`);
  }
  return { feature: openInterestFeature(dates, assets, series, step), warnings };
}

/**
 * Row t reads the last sample at or before bar t's close (t + step), so weights set on row t see nothing later.
 * A sample older than two bars (two hours at least) reads NaN: the recorder can miss hours.
 */
export function openInterestFeature(
  dates: readonly string[],
  assets: readonly string[],
  series: Readonly<Record<string, OpenInterest>>,
  step: number,
): Frame {
  const maxAge = 2 * Math.max(step, 3_600_000);
  const values = dates.map(() => assets.map(() => NaN));
  assets.forEach((a, j) => {
    const s = series[a] ?? [];
    let k = -1;
    dates.forEach((d, i) => {
      const close = toMs(d) + step;
      while (k + 1 < s.length && s[k + 1]![0] <= close) k++;
      if (k >= 0 && close - s[k]![0] <= maxAge) values[i]![j] = s[k]![1];
    });
  });
  return new Frame(dates, assets, values);
}

function overlayModel(entry: StrategyEntry, config: StrategyConfig): Pick<BacktesterOptions, 'riskModel'> {
  const defaults = (PARAMS as Record<string, { overlay?: object }>)[entry.id]?.overlay;
  const overlay = parseOverlay(deepMerge(defaults, (config.params as { overlay?: object } | undefined)?.overlay));
  if (!overlayOn(overlay)) return {};
  if (entry.mode !== 'weights') throw new Error(`${entry.id} places orders; overlays adjust weights only`);
  return { riskModel: overlayRiskModel(config, overlay) };
}

function withLeverageCap(
  base: Pick<BacktesterOptions, 'riskModel'>,
  config: StrategyConfig,
  max: RunOptions['maxLeverage'],
): Pick<BacktesterOptions, 'riskModel'> {
  if (!max) return base;
  const inner = base.riskModel === undefined ? defaultRiskModel(config) : base.riskModel;
  const cap = new AssetLeverageCap(max);
  return { riskModel: inner ? new RiskModelChain([inner, cap]) : cap };
}

async function addSeries(
  data: BarData,
  config: StrategyConfig,
  interval: string,
  fetchSeries?: FetchSeries,
): Promise<void> {
  if (!config.series?.length) return;
  // Series are stamped by day; on intraday bars an as-of join would leak a value before it was published.
  if (/^\d+(m|h)$/i.test(interval.trim()))
    throw new Error(`Series ${config.series.join(', ')} need daily bars, got ${interval}`);
  const fetch = fetchSeries ?? createFetchSeries();
  for (const name of config.series) data.addSeries(name, await fetch(name));
}

function warmupWarnings(config: StrategyConfig, bars: number): string[] {
  const longest = Math.max(0, ...(config.indicators ?? []).flatMap((s) => s.params.periods));
  return longest >= bars
    ? [`Longest indicator window (${longest}) is not shorter than the ${bars} loaded bars; its signals never form`]
    : [];
}

function resolveAssets(entry: StrategyEntry, requested?: string[]): string[] {
  const assets = requested ?? entry.config.instruments;
  const { id, minAssets, maxAssets, fixedUniverse } = entry;
  if (!assets.length) throw new Error(`${id}: no assets given`);
  if (new Set(assets).size !== assets.length)
    throw new Error(`${id}: duplicate assets in ${assets.join(', ')}`);
  if (fixedUniverse && !sameSet(assets, entry.config.instruments))
    throw new Error(
      `${id} trades a fixed universe (${entry.config.instruments.join(', ')}); it cannot run on other assets`,
    );
  if (assets.length < minAssets)
    throw new Error(
      `${id} needs at least ${minAssets} assets, got ${assets.length}`,
    );
  if (maxAssets !== undefined && assets.length > maxAssets)
    throw new Error(
      `${id} uses at most ${maxAssets} assets, got ${assets.length}`,
    );
  return [...assets];
}

function withOverrides(
  entry: StrategyEntry,
  assets: string[],
  options: RunOptions,
): StrategyConfig {
  const base = entry.config;
  const interval = options.interval ?? base.granularity;
  return {
    ...base,
    instruments: assets,
    backtestPeriod: {
      start: options.start ?? base.backtestPeriod.start,
      end: options.end ?? base.backtestPeriod.end,
    },
    ...(interval === undefined ? {} : { granularity: interval }),
    initialCapital: options.capital ?? base.initialCapital,
    benchmarkSymbol: assets[0]!,
    benchmarkName: `${assets[0]} buy and hold`,
    ...(options.costs?.commission && { commission: options.costs.commission }),
    ...(options.costs?.slippage && { slippage: options.costs.slippage }),
    ...(options.params && { params: deepMerge(base.params ?? {}, options.params) }),
    ...(options.maxPositionSize !== undefined && { maxPositionSize: options.maxPositionSize }),
  };
}

async function loadBars(
  assets: string[],
  period: Omit<BarRequest, 'asset'>,
  options: RunOptions,
): Promise<{ bars: Record<string, DataBar[]>; warnings: string[] }> {
  const { bars, fetchBars } = options;
  if (!bars && !fetchBars)
    throw new Error(`${options.strategy}: pass either bars or fetchBars`);
  const lists = await Promise.all(
    assets.map(async (asset) => {
      if (bars) {
        const list = bars[asset];
        if (!list) throw new Error(`No bars given for ${asset}`);
        return list;
      }
      return fetchBars!({ asset, ...period });
    }),
  );
  const from = toMs(period.start);
  const to = toMs(period.end);
  const inPeriod = assets.map((asset, i) => {
    const list = lists[i]!.filter((b) => {
      const t = toMs(b.timestamp);
      return t >= from && t < to;
    });
    if (!list.length)
      throw new Error(
        `No bars for ${asset} between ${period.start} and ${period.end}`,
      );
    return list;
  });

  if (options.universe) return { bars: Object.fromEntries(assets.map((a, i) => [a, inPeriod[i]!])), warnings: [] };
  const firsts = inPeriod.map((list) => toMs(list[0]!.timestamp));
  const common = Math.max(...firsts);
  const warnings: string[] = [];
  if (firsts.some((t) => t < common)) {
    const late = assets.filter((_, i) => firsts[i] === common);
    warnings.push(
      `Trimmed start to ${inPeriod[firsts.indexOf(common)]![0]!.timestamp}, when ${late.join(', ')} first has data`,
    );
  }
  return {
    bars: Object.fromEntries(
      assets.map((asset, i) => [
        asset,
        inPeriod[i]!.filter((b) => toMs(b.timestamp) >= common),
      ]),
    ),
    warnings,
  };
}

const MINUTES = { m: 1, h: 60, d: 1440 } as const;

export function periodsPerYear(interval: string, assets: string[]): number {
  const m = /^(\d+)(m|h|d|wk?|mo)$/.exec(interval.trim().toLowerCase());
  if (!m) return 252;
  const n = Number(m[1]);
  const unit = m[2]!;
  if (unit === 'mo') return Math.max(1, Math.round(12 / n));
  if (unit === 'w' || unit === 'wk') return Math.max(1, Math.round(52 / n));
  const minutes = n * MINUTES[unit as keyof typeof MINUTES];
  const crypto = assets.every((a) => getContractSpec(a).assetClass === 'crypto');
  const [days, minutesPerDay] = crypto ? [365, 1440] : [252, 390];
  return Math.max(1, Math.round(days * Math.max(1, minutesPerDay / minutes)));
}

const SYMBOL_SUFFIX = { fx: '=X', futures: '=F' } as const;

function assetClassWarnings(entry: StrategyEntry, assets: string[]): string[] {
  if (!entry.assetClass) return [];
  const suffix = SYMBOL_SUFFIX[entry.assetClass];
  const off = assets.filter((a) => !a.toUpperCase().endsWith(suffix));
  return off.length
    ? [
        `${entry.id} is built for ${entry.assetClass} symbols (*${suffix}); ${off.join(', ')} will be treated as equities`,
      ]
    : [];
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}
