import { CRYPTO_COSTS, holdFn, summarize, type Summary, type WindowStats } from '../toolkit/backtest';
import { deepMerge, type Mode, PARAMS } from '../core/config';
import type { StrategyEntry } from '../engine/registry';
import { type FetchBars, periodsPerYear, type RunOptions, runStrategy } from '../engine/run';
import type { DataBar } from '../engine/data';
import { FixedBpsWeightCostModel } from '../engine/portfolio/weight-cost';
import { OVERLAY_OFF } from '../engine/risk/overlay';
import type { Membership } from '../engine/universe';
import { deflatedSharpe } from '../engine/walkforward/sharpe';
import { hasModeKnob, isCombo } from './combo';
import { CarryCostModel } from './costs';
import { expand, type Grid, knownKnob, label, type Point, withProd } from './grid';
import { type Horizon, HORIZONS, horizonStats } from './windows';

/** Weights-mode runs ignore config.commission and charge this on turnover; the engine default is 1 bp. */
export const WEIGHT_COST_BPS = 15;

export interface SweepOptions {
  entry: StrategyEntry;
  grid: Grid;
  assets: string[];
  interval: string;
  start: string;
  end: string;
  fetchBars: FetchBars;
  mode?: Mode;
  cap?: number;
  capital?: number;
  costBps?: number;
  shortApr?: number;
  borrowApr?: number;
  points?: Point[];
  universe?: readonly Membership[];
  costs?: RunOptions['costs'];
  fetchFunding?: RunOptions['fetchFunding'];
  liquidation?: NonNullable<RunOptions['backtester']>['liquidation'];
}

export interface SweepRow {
  label: string;
  prod: boolean;
  flat: Record<string, unknown>;
  summary: Summary;
  horizons: Record<Horizon, WindowStats | null>;
  returns: number[];
}

export interface SweepResult {
  dates: string[];
  holdReturns: number[];
  rows: SweepRow[];
  failed: { label: string; error: string }[];
  /** Points whose NAV reached zero, which the engine throws on. They stay in `rows`, scored by `ruinedRow`. */
  ruined: { label: string; error: string }[];
  deflatedSharpe: number | null;
}

export function memoFetch(fetchBars: FetchBars): FetchBars {
  const seen = new Map<string, Promise<DataBar[]>>();
  return (req) => {
    const key = `${req.asset}|${req.interval}|${req.start}|${req.end}`;
    if (!seen.has(key)) seen.set(key, fetchBars(req));
    return seen.get(key)!;
  };
}

const defaultsFor = (e: StrategyEntry): object | undefined =>
  isCombo(e) ? e.memberParams : (PARAMS as Record<string, object>)[e.id];
const isOverlayKey = (k: string): boolean => k.startsWith('overlay.');

function unknownKnobs(e: StrategyEntry, defaults: object, keys: string[]): string[] {
  if (!isCombo(e)) return keys.filter((k) => !knownKnob(defaults, k));
  return keys.filter((k) => {
    const [member, ...rest] = k.split('.');
    const own = e.memberParams[member!];
    return !own || !rest.length || !knownKnob(own, rest.join('.'));
  });
}

function overrides(o: SweepOptions): object {
  const defaults = defaultsFor(o.entry);
  const combo = isCombo(o.entry);
  if (Object.keys(o.grid).some(isOverlayKey) && o.entry.mode !== 'weights')
    throw new Error(`${o.entry.id} places orders; overlays adjust weights only`);
  const keys = Object.keys(o.grid).filter((k) => !isOverlayKey(k));
  if (keys.length && !defaults)
    throw new Error(`${o.entry.id} has no block in config.ts, so it has no knobs to sweep`);
  const unknown = unknownKnobs(o.entry, defaults!, keys);
  if (unknown.length)
    throw new Error(
      combo
        ? `${o.entry.id} has no knob ${unknown.join(', ')}; prefix a member's config.ts knob with its id, one of ${Object.keys(defaults!).join(', ')}`
        : `${o.entry.id} has no knob ${unknown.join(', ')}; it has ${Object.keys(defaults!).join(', ')}`,
    );
  if (o.mode && !combo && !hasModeKnob(o.entry.id))
    throw new Error(`${o.entry.id} has no long-flat / long-short switch yet (see trading/todo.md)`);
  return {
    ...(o.mode && !combo && { mode: o.mode }),
    ...(o.cap !== undefined && defaults && 'cap' in defaults && { cap: o.cap }),
  };
}

export async function sweep(o: SweepOptions): Promise<SweepResult> {
  const base = overrides(o);
  const fetchBars = memoFetch(o.fetchBars);
  const closes = new Map<string, Map<string, number>>();
  for (const asset of o.assets) {
    const bars = await fetchBars({ asset, start: o.start, end: o.end, interval: o.interval });
    closes.set(asset, new Map(bars.map((b) => [b.timestamp, b.close])));
  }
  const close = (a: string) => closes.get(a);
  const hold = holdFn(o.assets, close);
  const turnover = new FixedBpsWeightCostModel(o.costBps ?? WEIGHT_COST_BPS);
  const weightCostModel =
    o.shortApr || o.borrowApr
      ? new CarryCostModel(turnover, { short: o.shortApr, borrow: o.borrowApr }, periodsPerYear(o.interval, o.assets))
      : turnover;

  // runStrategy resolves each point's overlay over config.ts's, so a strategy without one compares against off.
  const prodDefaults = deepMerge({ overlay: OVERLAY_OFF }, defaultsFor(o.entry));

  const rows: SweepRow[] = [];
  const failed: SweepResult['failed'] = [];
  const ruined: SweepResult['ruined'] = [];
  let dates: string[] | null = null;
  for (const [i, point] of (o.points ?? withProd(expand(o.grid), prodDefaults)).entries()) {
    let result: Awaited<ReturnType<typeof runStrategy>>['result'];
    try {
      ({ result } = await runStrategy({
        strategy: o.entry.id,
        entry: o.entry,
        assets: o.assets,
        start: o.start,
        end: o.end,
        interval: o.interval,
        capital: o.capital ?? 100_000,
        fetchBars,
        costs: o.costs ?? CRYPTO_COSTS,
        params: { ...base, ...point.params },
        ...(o.cap !== undefined && { maxPositionSize: o.cap }),
        ...(o.fetchFunding && { fetchFunding: o.fetchFunding }),
        ...(o.universe && { universe: o.universe }),
        backtester: {
          ...((!o.costs || o.shortApr || o.borrowApr) && { weightCostModel }),
          ...(o.liquidation && { liquidation: o.liquidation }),
        },
      }));
    } catch (err) {
      if (i === 0) throw err;
      const error = err instanceof Error ? err.message : String(err);
      if (dates && NAV_RUIN.test(error)) {
        rows.push(ruinedRow(o, label(point.flat), point.flat, dates, error, rows[0]!.summary));
        ruined.push({ label: label(point.flat), error });
      } else failed.push({ label: label(point.flat), error });
      continue;
    }
    dates ??= result.dates;
    if (result.dates.length !== dates.length || result.dates.at(-1) !== dates.at(-1))
      throw new Error(`point ${label(point.flat)} ran over different bars than the first point`);
    rows.push({
      label: i === 0 && Object.keys(point.flat).length ? `${label(point.flat)} (prod)` : label(point.flat),
      prod: i === 0,
      flat: point.flat,
      summary: summarize(o.entry.id, o.assets, o.interval, result, close, result.warnings),
      horizons: horizonStats(result.dates, result.nav, hold),
      returns: result.nav.map((v, j) => (j ? v / result.nav[j - 1]! - 1 : 0)),
    });
  }
  const d = dates ?? [];
  const holdReturns = d.map((t, j) => (j ? hold(d[j - 1]!, t) : 0));
  return { dates: d, holdReturns, rows, failed, ruined, deflatedSharpe: deflated(rows, failed.length, o) };
}

const NAV_RUIN = /requires positive finite NAV|NAV became non-positive/;

/**
 * A point the engine stopped at zero NAV, scored as a -100% loss rather than dropped, so a walk-forward over the
 * rows sees it lose instead of never seeing it. The path up to the ruin is lost with the throw, so it reads as flat
 * until the bar the error names (order mode) or the first bar when it names none (weights mode).
 */
function ruinedRow(o: SweepOptions, name: string, flat: Record<string, unknown>, dates: readonly string[], error: string, prod: Summary): SweepRow {
  const at = Date.parse(error.match(/ at (\S+)$/)?.[1] ?? '');
  const hit = Number.isNaN(at) ? 1 : dates.findIndex((d) => Date.parse(d) >= at);
  const bar = hit < 0 ? dates.length - 1 : Math.max(1, hit);
  const returns = dates.map((_, j): number => (j === bar ? -1 : 0));
  const rets = returns.slice(1);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1));
  return {
    label: name,
    prod: false,
    flat,
    summary: {
      ...prod,
      bars: dates.length,
      totalReturn: -1,
      cagr: -1,
      sharpe: (mean / sd) * Math.sqrt(periodsPerYear(o.interval, o.assets)),
      maxDrawdown: -1,
      trades: NaN,
      costs: NaN,
      warnings: [error],
    },
    horizons: Object.fromEntries(Object.keys(HORIZONS).map((h) => [h, null])) as SweepRow['horizons'],
    returns,
  };
}

/** Failed points were tried too, so they count toward the trials the best Sharpe is deflated over. */
export function deflated(rows: SweepRow[], failed: number, o: Pick<SweepOptions, 'interval' | 'assets'>): number | null {
  const scale = Math.sqrt(periodsPerYear(o.interval, o.assets));
  const perBar = rows.map((r) => r.summary.sharpe / scale).filter(Number.isFinite);
  const nObs = rows[0]?.summary.bars ?? 0;
  return perBar.length > 1 ? deflatedSharpe(perBar, perBar.length + failed, { nObs }) : null;
}
