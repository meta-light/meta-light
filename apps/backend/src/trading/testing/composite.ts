/**
 * Phase 3 search: a composite of weights strategies in long-short mode on the Hyperliquid top-N perps at 1h.
 * Each member runs once per period scale; a vector sim of the composite (costs, funding, universe mask) then
 * searches member scales, the pool, weights in {0, ½, 1} and the hysteresis band per rolling walk-forward fold,
 * from that fold's train months only. Each fold's pick is then rerun through the real engine.
 *
 *   bun src/trading/testing/composite.ts [--start 2026-05-28] [--end 2026-11-28] [--universe top:20] [--source hyperliquid|binance] [--run <dir>]
 *     [--candidates registry|survey] [--members id,id,...] [--train 3] [--min 1] [--vol-bars 0] [--objective sharpe|robust] [--bag 1]
 *     [--vol-target 0.2] [--dd 0.05,0.15] [--kelly 0.25] [--kelly-cap 1] [--lev-buffer 3]
 *     [--stops] [--stops-fill close|intrabar] [--atr-bars 24] [--catastrophe 6] [--funding-skip] [--band 0.2]
 *     [--fee taker|maker] [--margin cross|isolated] [--prior-trials 0] [--label name]
 *
 * --prior-trials adds variants already tried elsewhere (earlier runs on overlapping data) to the deflated Sharpe's
 * trial count, so a pre-registered run pays for the search that led to it.
 * --members replaces --candidates with an explicit list. Each fold report's `members` holds every candidate's
 * train and test Sharpe at its train-best scale, for picking such a list.
 * --min: a pick holds at least this many members, and a fold with fewer positive-train members stays in cash.
 * --vol-bars: size positions by 1/EWMA vol over that many bars (0 is 1/N). --objective robust scores a train
 * window by the lower quartile of its two-week Sharpes. --bag averages the books of the top k picks.
 * --vol-target and --dd add a book-level overlay (vol scale-down, drawdown brake); they are fixed, not searched.
 * --vote x skips the search: every candidate at its production scale votes with equal weight, opening past
 * net agreement x and closing inside x/2. Nothing is fitted, so the folds are a clean out-of-sample read.
 * --kelly sizes each test month's book by that fraction of μ/σ² from the fold's train returns, with μ taken one
 * standard error below its estimate so a noisy edge sizes down, capped at --kelly-cap times the book.
 * --lev-buffer k adds per-fold leverage bounds under --kelly-cap from the train window: no asset past its
 * Hyperliquid max leverage, and cross-margin liquidation at least k worst days (24 bars) away. Test months then liquidate
 * on a close-to-close breach of maintenance and stay flat for the rest of the month.
 * --stops searches an ATR stop and target per asset (STOP_GRID x TARGET_GRID, none included) on each fold's
 * train window for the chosen book, and logs that book's train MFE/MAE in ATR. A stopped asset holds flat until
 * its signal leaves that side. --stops-fill intrabar exits at the level, as a resting order would; the default
 * exits at the close, which is what the engine rerun (and a weights strategy in production) can do.
 * --catastrophe k holds a fixed k-ATR stop (6 is the engine's CATASTROPHE_STOP) on the chosen book, filled intrabar as
 * the resting exchange order would be (the engine rerun exits at the close); it is a rule, not fitted, so compare a
 * run with it against one without.
 * --funding-skip flattens an asset while the side it holds has paid more trailing funding (24 bars) than the
 * chosen book's train edge per bar per unit of exposure. It runs before the stops search and is kept only when
 * it raises the train objective.
 * --band x lets each held weight drift with its asset's return and trades it back to target only once it is more than
 * x of target away (or the target flips side or goes flat); --band 0 is per-bar rebalancing with that drift
 * traded every bar, the baseline to compare against. Without the flag the sim holds target exactly and charges no
 * drift turnover. Sim only: the engine rerun still rebalances every bar.
 * --fee maker prices every fill at the maker fee with no slippage, in the sim and the engine rerun: an upper
 * bound, since it assumes resting orders always fill. --margin isolated (with --lev-buffer) bounds each position
 * on its own worst move instead of the book's, and a test-month breach loses only that position's margin, its
 * pro-rata share of equity, rather than liquidating the book.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HYPERLIQUID_MAKER_BPS, skipReason } from '../toolkit/backtest';
import { Frame } from '../core/frame';
import { WeightsStrategy } from '../core/strategy';
import { PARAMS } from '../core/config';
import { intervalMs } from '../data/interval';
import { fundingPerBar, type FundingRate } from '../engine/portfolio/funding';
import { bandHold } from '../engine/portfolio/rebalance';
import { getStrategy, REGISTRY, type StrategyEntry } from '../engine/registry';
import { runStrategy } from '../engine/run';
import { membershipMask } from '../engine/universe';
import { resolveWalkForwardConfig } from '../engine/walkforward/config';
import { foldSchemeFactory } from '../engine/walkforward/folds';
import { cscvPbo } from '../engine/walkforward/overfit';
import { computeCompositeMetrics, deflatedSharpe, fewFoldsWarning, sharpeStandardError } from '../engine/walkforward/sharpe';
import { blendEntry, compositeEntry, ewmVol, overlayEntry, type RiskOverlay, riskMultiplier, sizeRow } from '../strategies/weights/composite';
import { hasModeKnob } from './combo';
import { leverageCap } from '../engine/risk/leverage';
import { edgePerExposure, skipCostlyFunding } from '../engine/risk/funding-skip';
import { applyStops, excursions, ruleLabel, type StopBars, type StopFill, type StopRule } from '../engine/risk/stops';
import { averageTrueRange } from '../core/indicators';
import { fundingSkipEntry } from '../strategies/weights/funding-skip';
import { stopsEntry } from '../strategies/weights/stops';
import { type BarSource, hyperliquidRun, INTERVAL } from './hyperliquid-run';
import { periodKnobs, SCALES, scaledPoints } from './scales';

const SURVEY_CANDIDATES = [
  'intraday-1m-ema-scalp', 'combined-momentum', 'weekly-rsi-reversion', 'bollinger-reversion', 'intraday-rsi-15m',
  'vol-target-trend', 'mean-reversion', 'quarterly-te-cost-gate', 'monthly-drift-etf', 'vol-target-momentum',
  'intraday-1h-sma-trend', 'macd-signal', 'cross-sectional-momentum',
];
const POOL = 6;
const BLOCK = 336;
const CAP = 0.25;
/** The backtester's default cash buffer: it holds 95% of the target weights. */
const INVESTED = 0.95;
/** Charged on turnover in the train objective only, so the search prefers the calmer of two equal books. */
const PENALTY_BPS = 5;
const ENTERS = [0.25, 0.4, 0.55, 0.7];
const BANDS = (enter: number) => [0, enter / 2];
const STOP_GRID = [undefined, 1, 2, 3, 4, 6];
const TARGET_GRID = [undefined, 2, 3, 4, 6, 9];

function worstLoss(r: readonly number[], bars: number): number {
  let worst = 0;
  for (let i = 0; i + bars <= r.length; i++) {
    let g = 1;
    for (let j = i; j < i + bars; j++) g *= 1 + r[j]!;
    worst = Math.max(worst, 1 - g);
  }
  return worst;
}

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

interface Member {
  entry: StrategyEntry;
  scale: number;
  params: Record<string, unknown>;
  sign: Int8Array;
}

interface Sim {
  r: Float64Array;
  /** Funding P&L per bar as a fraction of NAV, already inside `r` (negative: paid). */
  fund: Float64Array;
  turn: Float64Array;
  trades: Uint16Array;
  maint?: Float64Array;
  tier?: Float64Array;
}

type Window = [number, number];

const stats = (r: readonly number[], ppy: number) => {
  const m = computeCompositeMetrics(r, 0, ppy);
  return { total: r.reduce((p, x) => p * (1 + x), 1) - 1, sharpe: m.sharpe, maxDd: m.maxDd };
};

async function main(): Promise<void> {
  const start = flag('start') ?? '2026-05-28';
  const end = flag('end') ?? '2026-11-28';
  const spec = flag('universe') ?? 'top:20';
  const trainMonths = Number(flag('train') ?? 3);
  const minMembers = Number(flag('min') ?? 1);
  const volBars = Number(flag('vol-bars') ?? 0);
  const objectiveName = flag('objective') ?? 'sharpe';
  const bag = Number(flag('bag') ?? 1);
  const dd = flag('dd')?.split(',').map(Number);
  const label = flag('label') ?? 'base';
  const kelly = flag('kelly') ? Number(flag('kelly')) : null;
  const kellyCap = Number(flag('kelly-cap') ?? 1);
  const levBuffer = flag('lev-buffer') ? Number(flag('lev-buffer')) : null;
  const stops = args.includes('--stops');
  const catastrophe = flag('catastrophe') ? Number(flag('catastrophe')) : null;
  if (catastrophe !== null && stops) throw new Error('--catastrophe is a fixed stop; it cannot be combined with the --stops search');
  const stopsFill = (flag('stops-fill') ?? 'close') as StopFill;
  const atrBars = Number(flag('atr-bars') ?? 24);
  const band = flag('band') !== undefined ? Number(flag('band')) : null;
  if (band !== null && !(band >= 0)) throw new Error('--band must be a number >= 0');
  const fundingSkip = args.includes('--funding-skip');
  const fee = flag('fee') ?? 'taker';
  const margin = flag('margin') ?? 'cross';
  const vote = flag('vote') ? Number(flag('vote')) : null;
  const priorTrials = Number(flag('prior-trials') ?? 0);
  const candidates = flag('members')?.split(',') ?? (flag('candidates') === 'survey'
    ? SURVEY_CANDIDATES
    : [...REGISTRY.values()].filter((e) => e.mode === 'weights' && e.maxAssets === undefined).map((e) => e.id));
  const { runDir, fetchBars, fetchFunding, universe, costs: takerCosts, members: assets, ppy, btcReturns, maintenance, coverage } = await hyperliquidRun({
    start, end, spec, source: (flag('source') ?? 'hyperliquid') as BarSource, ...(flag('run') && { runDir: flag('run') }),
  });
  if (coverage) console.log(`binance bars: ${(coverage.share * 100).toFixed(1)}% of member-hours${coverage.dropped.length ? `, dropped (no bars) ${coverage.dropped.join(' ')}` : ''}`);
  const overlay: RiskOverlay | null = flag('vol-target') || dd
    ? { ppy, ...(flag('vol-target') && { volTarget: Number(flag('vol-target')) }), ...(dd && { ddSoft: dd[0], ddHard: dd[1] }) }
    : null;
  const A = assets.length;
  const t0 = Date.now();
  const log = (msg: string) => console.log(`[${Math.round((Date.now() - t0) / 1000)}s] ${msg}`);

  const cacheDir = join(runDir, 'composite');
  await mkdir(cacheDir, { recursive: true });
  let dates: string[] | null = null;
  const runs = new Map<string, Member[]>();
  for (const id of candidates) {
    const entry = getStrategy(id);
    const reason = skipReason(entry, assets) ?? (entry.mode !== 'weights' || entry.maxAssets !== undefined ? 'not a free-universe weights strategy' : null);
    if (reason) {
      log(`skip ${id}: ${reason}`);
      continue;
    }
    const knobs = periodKnobs((PARAMS as Record<string, object>)[id]);
    const points = knobs.length ? scaledPoints(knobs) : [{ flat: { scale: 1 }, params: {} }];
    const list: Member[] = [];
    for (const point of points) {
      const scale = point.flat.scale as number;
      const file = join(cacheDir, `${id}@${scale}`);
      let sign: Int8Array;
      let runDates: string[];
      try {
        sign = new Int8Array(await readFile(`${file}.bin`));
        runDates = JSON.parse(await readFile(`${file}.json`, 'utf8')) as string[];
      } catch {
        try {
          let raw: Frame | null = null;
          const { result } = await runStrategy({
            strategy: id, entry: capture(entry, (w) => (raw = w)), assets, start, end, interval: INTERVAL, capital: 100_000, fetchBars, fetchFunding, universe,
            params: { ...(hasModeKnob(id) && { mode: 'long-short' }), ...point.params },
          });
          const tw = raw as Frame | null;
          if (!tw || tw.length !== result.dates.length) throw new Error('no weights captured');
          runDates = result.dates;
          sign = new Int8Array(runDates.length * A);
          const cols = assets.map((a) => tw.colIndex(a));
          tw.values.forEach((row, t) => cols.forEach((c, a) => {
            const v = c >= 0 ? row[c]! : 0;
            sign[t * A + a] = v > 1e-9 ? 1 : v < -1e-9 ? -1 : 0;
          }));
          await writeFile(`${file}.bin`, sign);
          await writeFile(`${file}.json`, JSON.stringify(runDates));
        } catch (err) {
          log(`${id}@${scale} failed: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
      }
      dates ??= runDates;
      if (runDates.length !== dates.length || runDates.at(-1) !== dates.at(-1)) throw new Error(`${id}@${scale} ran over different bars`);
      list.push({ entry, scale, params: point.params, sign });
    }
    if (list.length) runs.set(id, list);
    log(`${id}: ${list.length} scales`);
  }
  if (!dates) throw new Error('no member ran');
  const T = dates.length;

  const closeRows = dates.map(() => assets.map(() => NaN));
  const ohlc = (['open', 'high', 'low', 'close'] as const).map(() => dates!.map(() => assets.map(() => NaN)));
  for (const [a, asset] of assets.entries()) {
    const bars = await fetchBars({ asset, start, end, interval: INTERVAL });
    const byTime = new Map(bars.map((b) => [b.timestamp, b]));
    dates.forEach((d, t) => {
      const b = byTime.get(d);
      closeRows[t]![a] = b ? b.adjClose ?? b.close : NaN;
      if (b) [b.open, b.high, b.low, b.close].forEach((x, k) => (ohlc[k]![t]![a] = x));
    });
  }
  const [openF, highF, lowF, rawF] = ohlc.map((rows) => new Frame(dates!, assets, rows)) as [Frame, Frame, Frame, Frame];
  const atrF = averageTrueRange(highF, lowF, rawF, atrBars);
  const colOf = (f: Frame, a: number) => f.values.map((row) => row[a]!);
  const stopBars: StopBars[] = assets.map((_, a) => ({ open: colOf(openF, a), high: colOf(highF, a), low: colOf(lowF, a), close: colOf(rawF, a), atr: colOf(atrF, a) }));
  const ret = new Float64Array(T * A);
  for (let t = 1; t < T; t++)
    for (let a = 0; a < A; a++) {
      const r = closeRows[t]![a]! / closeRows[t - 1]![a]! - 1;
      ret[t * A + a] = Number.isFinite(r) ? r : 0;
    }
  const closeFrame = new Frame(dates, assets, closeRows);
  const vol = new Float64Array(T * A);
  if (volBars) ewmVol(closeFrame, volBars).values.forEach((row, t) => row.forEach((v, a) => (vol[t * A + a] = Number.isFinite(v) ? v : 0)));
  const maskFrame = membershipMask(universe, closeFrame);
  const mask = new Uint8Array(T * A);
  maskFrame.values.forEach((row, t) => row.forEach((v, a) => (mask[t * A + a] = v ? 1 : 0)));
  const step = intervalMs(INTERVAL);
  const rates: Record<string, readonly FundingRate[]> = {};
  for (const asset of assets) {
    const series = await fetchFunding(asset, Date.parse(dates[0]!), Date.parse(dates.at(-1)!) + step + 1);
    if (series.length) rates[asset] = series;
  }
  const fundFrame = fundingPerBar(dates, rates, step);
  const fund = new Float64Array(T * A);
  assets.forEach((asset, a) => {
    const c = fundFrame.colIndex(asset);
    if (c >= 0) for (let t = 0; t < T; t++) fund[t * A + a] = fundFrame.values[t]![c]!;
  });
  const costs: typeof takerCosts = fee === 'maker'
    ? { commission: { type: 'fixed_bps', bps: HYPERLIQUID_MAKER_BPS }, slippage: { type: 'fixed_bps', bps: 0 } }
    : takerCosts;
  const cost = costs as { commission?: { bps?: number }; slippage?: { bps?: number; perAsset?: Record<string, number> } };
  const bps = Float64Array.from(assets, (a) => (cost.commission?.bps ?? 0) + (cost.slippage?.perAsset?.[a] ?? cost.slippage?.bps ?? 0));
  const mmr = Float64Array.from(assets, (a) => maintenance[a] ?? 0);
  log(`market arrays: ${T} bars x ${A} assets`);

  function book(score: Float32Array, enter: number, exit: number, ivol = volBars > 0, end = T): Float32Array {
    const out = new Float32Array(T * A);
    const pos = new Int8Array(A);
    const row = new Float64Array(A);
    for (let t = 0; t < end; t++) {
      for (let a = 0; a < A; a++) {
        const s = score[t * A + a]!;
        const p = pos[a]!;
        let next = p;
        if (s > enter) next = 1;
        else if (s < -enter) next = -1;
        else if (p * s <= exit) next = 0;
        pos[a] = next;
      }
      sizeRow(pos, ivol ? vol.subarray(t * A, (t + 1) * A) : null, CAP, row);
      out.set(row, t * A);
    }
    return out;
  }

  /**
   * The engine's path without drift: the overlay on the book's own returns, the universe mask rescaled back to
   * the pre-mask gross, then held with a one-bar lag under the cash buffer.
   */
  /**
   * `held`, when given, receives each bar's held weights at leverage 1 and `move` the asset return they earn.
   * Bars from `end` on stay zero; every step is causal, so the bars before it match a full run.
   */
  function sim(target: Float32Array, risk: RiskOverlay | null = overlay, exit?: Float64Array, held_?: { held: Float64Array; move: Float64Array }, end = T): Sim {
    let m: Float64Array | null = null;
    if (risk) {
      const own = new Float64Array(T);
      for (let t = 1; t < end; t++) {
        let x = 0;
        for (let a = 0; a < A; a++) x += target[(t - 1) * A + a]! * ret[t * A + a]!;
        own[t] = x;
      }
      m = riskMultiplier(own, risk);
    }
    const r = new Float64Array(T);
    const fundPnl = new Float64Array(T);
    const turn = new Float64Array(T);
    const trades = new Uint16Array(T);
    const maint = levBuffer !== null ? new Float64Array(T) : undefined;
    const tier = levBuffer !== null ? new Float64Array(T) : undefined;
    let held = new Float64Array(A);
    let prev = new Float64Array(A);
    const drifted = band !== null ? new Float64Array(A) : null;
    const move = new Float64Array(A);
    for (let t = 0; t < end; t++) {
      let pnl = 0;
      let tc = 0;
      let to = 0;
      for (let a = 0; a < A; a++) {
        const h = held[a]!;
        const d = Math.abs(h - (drifted ? drifted[a]! : prev[a]!));
        const px = exit ? exit[t * A + a]! : NaN;
        const r = Number.isNaN(px) ? ret[t * A + a]! : px / stopBars[a]!.close[t - 1]! - 1;
        move[a] = r;
        pnl += h * r - prev[a]! * fund[t * A + a]!;
        fundPnl[t]! -= prev[a]! * fund[t * A + a]!;
        if (held_) {
          held_.held[t * A + a] = h;
          held_.move[t * A + a] = r;
        }
        tc += bps[a]! * 1e-4 * d;
        to += d;
        if (Math.sign(h) !== Math.sign(prev[a]!)) trades[t]!++;
      }
      r[t] = pnl - tc;
      turn[t] = to;
      if (drifted) for (let a = 0; a < A; a++) drifted[a] = (held[a]! * (1 + move[a]!)) / (1 + r[t]!);
      if (maint && tier) {
        for (let a = 0; a < A; a++) {
          const h = Math.abs(held[a]!);
          maint[t]! += h * mmr[a]!;
          tier[t] = Math.max(tier[t]!, 2 * h * mmr[a]!);
        }
      }

      const k = m ? m[t]! : 1;
      let gross = 0;
      let left = 0;
      for (let a = 0; a < A; a++) {
        const v = target[t * A + a]! * k;
        gross += Math.abs(v);
        if (mask[t * A + a]) left += Math.abs(v);
      }
      [prev, held] = [held, prev];
      for (let a = 0; a < A; a++) {
        const want = left > 0 && mask[t * A + a] ? (target[t * A + a]! * k * gross * INVESTED) / left : 0;
        held[a] = drifted ? bandHold(drifted[a]!, want, band!) : want;
      }
    }
    return { r, fund: fundPnl, turn, trades, ...(maint && tier && { maint, tier }) };
  }

  function score(members: readonly Member[], weights: readonly number[], end = T): Float32Array {
    const out = new Float32Array(T * A);
    const total = weights.reduce((s, x) => s + x, 0);
    members.forEach((m, k) => {
      const wk = weights[k]! / total;
      if (wk) for (let i = 0; i < end * A; i++) out[i]! += wk * m.sign[i]!;
    });
    return out;
  }

  const barDays = dates.map((d) => d.slice(0, 10));
  const days = [...new Set(barDays)];
  const between = (from: string, to: string): Window => {
    const lo = barDays.findIndex((d) => d >= from);
    let hi = lo;
    while (hi < barDays.length && barDays[hi]! <= to) hi++;
    return [lo, hi];
  };
  const addUp = (x: readonly number[]) => x.reduce((a, b) => a + b, 0);
  const slice = (x: ArrayLike<number>, [lo, hi]: Window) => Array.from({ length: hi - lo }, (_, i) => x[lo + i]!);
  const fastSharpe = (s: Sim, [lo, hi]: Window, penalty: number) => {
    let sum = 0;
    let sq = 0;
    for (let i = lo; i < hi; i++) {
      const x = s.r[i]! - penalty * 1e-4 * s.turn[i]!;
      sum += x;
      sq += x * x;
    }
    const n = hi - lo;
    const m = sum / n;
    const sd = Math.sqrt(Math.max(0, sq / n - m * m) * (n / (n - 1)));
    return sd > 0 ? (m / sd) * Math.sqrt(ppy) : 0;
  };
  const quartileSharpe = (s: Sim, [lo, hi]: Window, penalty: number) => {
    const blocks: number[] = [];
    for (let b = lo; b + BLOCK <= hi; b += BLOCK) blocks.push(fastSharpe(s, [b, b + BLOCK], penalty));
    blocks.sort((x, y) => x - y);
    return blocks.length ? blocks[Math.floor((blocks.length - 1) / 4)]! : fastSharpe(s, [lo, hi], penalty);
  };
  const objective = objectiveName === 'robust' ? quartileSharpe : fastSharpe;
  const countTrades = (s: Sim, [lo, hi]: Window) => {
    let n = 0;
    for (let i = lo; i < hi; i++) n += s.trades[i]!;
    return n;
  };
  const spanDays = ([lo, hi]: Window) => (hi - lo) / 24;

  // {0, ½, 1}^K as {0, 1, 2}, one vector per ratio.
  const weightVectors = (k: number): number[][] => {
    const seen = new Set<string>();
    const out: number[][] = [];
    for (let code = 1; code < 3 ** k; code++) {
      const v = Array.from({ length: k }, (_, i) => Math.floor(code / 3 ** i) % 3);
      const g = v.reduce((x, y) => (y ? gcd(x, y) : x), 0);
      const key = v.map((x) => x / g).join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(v.map((x) => x / 2));
    }
    return out;
  };

  const cfg = resolveWalkForwardConfig({ scheme: 'rolling', trainMonths, testMonths: 1, stepMonths: 1, minTrainMonths: Math.max(1, trainMonths - 1) });
  const folds = foldSchemeFactory(cfg).generateFolds(days[0]!, days.at(-1)!, days);
  if (!folds.length) throw new Error(`no folds fit ${days[0]} -> ${days.at(-1)}`);
  const btc = btcReturns(dates);
  const single = (m: Member) => sim(book(score([m], [1]), 0.5, 0, false), null);
  const singles = new Map<Member, Sim>();
  for (const list of runs.values()) for (const m of list) singles.set(m, single(m));
  log(`${singles.size} single-member sims, ${folds.length} folds, bars ${dates[0]} -> ${dates.at(-1)}`);

  type Pick = { members: Member[]; weights: number[]; enter: number; exit: number };
  const describeOne = (p: Pick) =>
    p.members.map((m, k) => (p.weights[k] ? `${m.entry.id}@${m.scale}*${p.weights[k]}` : null)).filter(Boolean).join(' + ') + ` | ${p.enter}/${p.exit}`;
  const describe = (ps: Pick[]) => (ps.length ? ps.length === 1 ? describeOne(ps[0]!) : `bag of ${ps.length}, top: ${describeOne(ps[0]!)}` : 'cash');
  const flat: Sim = { r: new Float64Array(T), fund: new Float64Array(T), turn: new Float64Array(T), trades: new Uint16Array(T) };
  const stitched = { composite: [] as number[], equal: [] as number[], bestSingle: [] as number[], btc: [] as number[] };
  const funding = { composite: 0, equal: 0, bestSingle: 0 };
  const tradeCount = { composite: 0, equal: 0, bestSingle: 0 };
  const turnover = { composite: 0, equal: 0, bestSingle: 0 };
  let testDays = 0;
  const foldReports: Record<string, unknown>[] = [];
  const picks: { test: Window; picks: Pick[]; sim: Sim; rule: StopRule; edge: number | null }[] = [];
  const monthly = { composite: [] as number[], bestSingle: [] as number[], btc: [] as number[] };

  for (const f of folds) {
    const train = between(f.trainStart, f.effectiveIsEnd);
    const test = between(f.oosStart, f.oosEnd);
    const span: Window = [train[0], test[1]];

    const best = [...runs.values()].map((list) => {
      const scored = list.map((m) => ({ m, sharpe: fastSharpe(singles.get(m)!, train, PENALTY_BPS) }));
      return scored.reduce((b, x) => (x.sharpe > b.sharpe ? x : b));
    }).sort((a, b) => b.sharpe - a.sharpe);
    const pool = best.filter((x) => x.sharpe > 0).slice(0, POOL).map((x) => x.m);
    const need = Math.min(minMembers, POOL);

    const prodMembers = [...runs.values()].map((list) => list.find((m) => m.scale === 1) ?? list[0]!);
    // Each trial keeps only what PBO and deflated Sharpe read; a full Sim per trial runs to gigabytes on long history.
    const trials: { pick: Pick; train: number; sharpe: number; span: number[] }[] = [];
    let bestTrial: { train: number; sim: Sim } | null = null;
    const addTrial = (pick: Pick, res: Sim) => {
      const fit = objective(res, train, PENALTY_BPS);
      trials.push({ pick, train: fit, sharpe: fastSharpe(res, train, PENALTY_BPS), span: slice(res.r, span) });
      if (!bestTrial || fit > bestTrial.train) bestTrial = { train: fit, sim: res };
    };
    if (vote !== null) {
      const pick = { members: prodMembers, weights: prodMembers.map(() => 1), enter: vote, exit: vote / 2 };
      addTrial(pick, sim(book(score(pick.members, pick.weights, test[1]), pick.enter, pick.exit, undefined, test[1]), overlay, undefined, undefined, test[1]));
    } else if (pool.length >= need)
      for (const weights of weightVectors(pool.length).filter((v) => v.filter(Boolean).length >= need)) {
        const s = score(pool, weights, test[1]);
        for (const enter of ENTERS)
          for (const exit of BANDS(enter))
            addTrial({ members: pool, weights, enter, exit }, sim(book(s, enter, exit, undefined, test[1]), overlay, undefined, undefined, test[1]));
      }
    trials.sort((x, y) => y.train - x.train);
    const chosen = trials.slice(0, bag).map((x) => x.pick);
    let cached: Float32Array | null = null;
    const pickBook = () => {
      if (cached) return cached;
      const avg = new Float32Array(T * A);
      for (const p of chosen) {
        const b = book(score(p.members, p.weights), p.enter, p.exit);
        for (let i = 0; i < avg.length; i++) avg[i]! += b[i]! / chosen.length;
      }
      return (cached = avg);
    };
    const isolated = margin === 'isolated' && levBuffer !== null;
    let topSim = flat;
    if (chosen.length === 1 && !stops && !fundingSkip && !isolated) topSim = bestTrial!.sim;
    else if (chosen.length) topSim = sim(pickBook());
    const top = { pick: chosen, sim: topSim, train: chosen.length ? objective(topSim, train, PENALTY_BPS) : 0 };
    const column = (x: ArrayLike<number>, a: number) => Array.from({ length: T }, (_, t) => x[t * A + a]!);
    let topTarget = chosen.length ? pickBook() : null;
    let topExit: Float64Array | undefined;
    let edge: number | null = null;
    let skipped: Float32Array | null = null;
    if (fundingSkip && chosen.length) {
      const target = pickBook();
      const e = edgePerExposure(target, ret, A, train[0], train[1]);
      const adj = new Float32Array(T * A);
      assets.forEach((_, a) => skipCostlyFunding(column(target, a), column(fund, a), e).forEach((w, t) => (adj[t * A + a] = w)));
      const res = sim(adj);
      const fit = objective(res, train, PENALTY_BPS);
      if (fit > top.train) {
        top.sim = res;
        top.train = fit;
        edge = e;
        skipped = adj;
        topTarget = adj;
      }
    }
    let rule: StopRule = {};
    let excursion: Record<string, number> | null = null;
    if (stops && chosen.length) {
      const target = skipped ?? pickBook();
      const trades = assets.flatMap((_, a) => excursions(column(target, a), stopBars[a]!, train[0], train[1]));
      const q = (xs: number[], p: number) => (xs.length ? [...xs].sort((x, y) => x - y)[Math.min(xs.length - 1, Math.floor(p * xs.length))]! : NaN);
      const winners = trades.filter((x) => x.ret > 0);
      excursion = {
        trades: trades.length, winRate: winners.length / (trades.length || 1),
        winnerMaeP75: q(winners.map((x) => x.mae), 0.75), winnerMaeP90: q(winners.map((x) => x.mae), 0.9),
        mfeP50: q(trades.map((x) => x.mfe), 0.5), mfeP75: q(trades.map((x) => x.mfe), 0.75),
      };
      for (const stop of STOP_GRID)
        for (const tgt of TARGET_GRID) {
          if (stop === undefined && tgt === undefined) continue;
          const r: StopRule = { ...(stop !== undefined && { stop }), ...(tgt !== undefined && { target: tgt }) };
          const adj = new Float32Array(T * A);
          const exit = new Float64Array(T * A);
          assets.forEach((_, a) => {
            const res = applyStops(column(target, a), stopBars[a]!, r, stopsFill);
            for (let t = 0; t < T; t++) {
              adj[t * A + a] = res.weights[t]!;
              exit[t * A + a] = res.exit[t]!;
            }
          });
          const res = sim(adj, overlay, stopsFill === 'intrabar' ? exit : undefined);
          const fit = objective(res, train, PENALTY_BPS);
          if (fit > top.train) {
            top.sim = res;
            top.train = fit;
            rule = r;
            topTarget = adj;
            topExit = stopsFill === 'intrabar' ? exit : undefined;
          }
        }
    }

    if (catastrophe !== null && chosen.length) {
      const target = topTarget!;
      const adj = new Float32Array(T * A);
      const exit = new Float64Array(T * A);
      rule = { stop: catastrophe };
      assets.forEach((_, a) => {
        const res = applyStops(column(target, a), stopBars[a]!, rule, 'intrabar');
        for (let t = 0; t < T; t++) {
          adj[t * A + a] = res.weights[t]!;
          exit[t * A + a] = res.exit[t]!;
        }
      });
      top.sim = sim(adj, overlay, exit);
      top.train = objective(top.sim, train, PENALTY_BPS);
      topTarget = adj;
      topExit = exit;
    }

    const eqScore = score(prodMembers, prodMembers.map(() => 1));
    const eq = ENTERS.flatMap((enter) => BANDS(enter).map((exit) => ({ enter, exit, sim: sim(book(eqScore, enter, exit, false), null) })))
      .map((x) => ({ ...x, train: fastSharpe(x.sim, train, PENALTY_BPS) }))
      .reduce((b, x) => (x.train > b.train ? x : b));
    const bestSingle = singles.get(best[0]!.m)!;

    const pbo = trials.length > 1 ? cscvPbo(trials.map((x) => x.span), { nBlocks: 16 }) : null;
    const scaleTrials = [...runs.values()].reduce((n, list) => n + list.length, 0);
    const dsr = trials.length
      ? deflatedSharpe(trials.map((x) => x.sharpe / Math.sqrt(ppy)), trials.length + scaleTrials + priorTrials, { nObs: train[1] - train[0] })
      : null;

    let size = 1;
    let bound: string | null = null;
    if (kelly !== null) {
      const tr = slice(top.sim.r, train);
      const mu = tr.reduce((a, x) => a + x, 0) / tr.length;
      const v = tr.reduce((a, x) => a + (x - mu) ** 2, 0) / (tr.length - 1);
      const lcb = mu - Math.sqrt(v / tr.length);
      size = v > 0 ? Math.max(0, Math.min(kellyCap, (kelly * lcb) / v)) : 0;
    }
    const positions = isolated && topTarget ? { held: new Float64Array(T * A), move: new Float64Array(T * A) } : null;
    if (positions) sim(topTarget!, overlay, topExit, positions);
    const grossAt = (t: number) => {
      let g = 0;
      for (let a = 0; a < A; a++) g += Math.abs(positions!.held[t * A + a]!);
      return g;
    };
    if (levBuffer !== null && top.sim.maint && top.sim.tier) {
      const peak = (x: ArrayLike<number>) => slice(x, train).reduce((m, v) => Math.max(m, v), 0);
      const tierPeak = peak(top.sim.tier);
      const maxLeverage = tierPeak > 0 ? 1 / tierPeak : Infinity;
      let cap = leverageCap({ kelly: size, maxLeverage, buffer: levBuffer, worstMove: worstLoss(slice(top.sim.r, train), 24), maintenance: peak(top.sim.maint) });
      if (positions) {
        // An isolated position runs at the book's leverage times its gross, so scaling both inputs by the gross
        // turns the book bound into that position's.
        let g = 0;
        for (let t = train[0]; t < train[1]; t++) g = Math.max(g, grossAt(t));
        cap = { lev: size, bound: 'kelly' };
        if (g > 0)
          for (let a = 0; a < A; a++) {
            const own = Array.from({ length: train[1] - train[0] }, (_, i) => {
              const t = train[0] + i;
              return positions.held[t * A + a]! ? Math.sign(positions.held[t * A + a]!) * positions.move[t * A + a]! : 0;
            });
            const c = leverageCap({ kelly: cap.lev, maxLeverage, buffer: levBuffer, worstMove: g * worstLoss(own, 24), maintenance: g * mmr[a]! });
            if (c.lev < cap.lev || c.bound !== 'kelly') cap = c;
          }
      }
      size = cap.lev;
      bound = cap.bound;
    }
    // Returns, costs and funding are all linear in the book, so sizing scales the test returns exactly.
    const testR = slice(top.sim.r, test).map((x) => x * size);
    let liquidated: string | null = null;
    let isolatedHits = 0;
    if (positions) {
      for (let i = 0; i < testR.length; i++) {
        const t = test[0] + i;
        const g = grossAt(t);
        for (let a = 0; a < A; a++) {
          const h = positions.held[t * A + a]!;
          const adverse = -Math.sign(h) * positions.move[t * A + a]!;
          if (!h || adverse < 1 / (size * g) - mmr[a]!) continue;
          testR[i]! += size * Math.abs(h) * adverse - Math.abs(h) / g;
          isolatedHits++;
        }
      }
    } else if (levBuffer !== null && top.sim.maint) {
      for (let i = 0; i < testR.length; i++) {
        if (liquidated) testR[i] = 0;
        else if (1 + testR[i]! <= size * top.sim.maint[test[0] + i]!) {
          testR[i] = Math.max(size * top.sim.maint[test[0] + i]! - 1, -1);
          liquidated = dates[test[0] + i]!;
        }
      }
    }
    stitched.composite.push(...testR);
    stitched.equal.push(...slice(eq.sim.r, test));
    stitched.bestSingle.push(...slice(bestSingle.r, test));
    stitched.btc.push(...slice(btc, test));
    const fundingPnl = { composite: addUp(slice(top.sim.fund, test)) * size, equal: addUp(slice(eq.sim.fund, test)), bestSingle: addUp(slice(bestSingle.fund, test)) };
    for (const k of Object.keys(funding) as (keyof typeof funding)[]) funding[k] += fundingPnl[k];
    tradeCount.composite += countTrades(top.sim, test);
    tradeCount.equal += countTrades(eq.sim, test);
    tradeCount.bestSingle += countTrades(bestSingle, test);
    turnover.composite += addUp(slice(top.sim.turn, test)) * size;
    turnover.equal += addUp(slice(eq.sim.turn, test));
    turnover.bestSingle += addUp(slice(bestSingle.turn, test));
    testDays += spanDays(test);
    picks.push({ test, picks: top.pick, sim: top.sim, rule, edge });
    const total = (x: number[]) => x.reduce((p, v) => p * (1 + v), 1) - 1;
    monthly.composite.push(total(testR));
    monthly.bestSingle.push(total(slice(bestSingle.r, test)));
    monthly.btc.push(total(slice(btc, test)));

    const report = {
      fold: f.foldId,
      train: [f.trainStart, f.effectiveIsEnd],
      test: [f.oosStart, f.oosEnd],
      pool: best.slice(0, POOL).map((x) => ({ id: x.m.entry.id, scale: x.m.scale, trainSharpe: x.sharpe })),
      members: Object.fromEntries(best.map((x) => [x.m.entry.id, { scale: x.m.scale, train: x.sharpe, test: fastSharpe(singles.get(x.m)!, test, 0) }])),
      pick: describe(top.pick),
      trainSharpe: top.train,
      size,
      ...(bound && { bound }),
      ...(levBuffer !== null && (isolated ? { isolatedHits } : { liquidated })),
      ...((stops || catastrophe !== null) && { stops: rule, excursion }),
      ...(fundingSkip && { fundingEdge: edge }),
      trials: trials.length,
      testStats: stats(testR, ppy),
      fundingPnl,
      tradesPerDay: countTrades(top.sim, test) / spanDays(test),
      equal: { enter: eq.enter, exit: eq.exit, test: stats(slice(eq.sim.r, test), ppy) },
      bestSingle: { id: `${best[0]!.m.entry.id}@${best[0]!.m.scale}`, test: stats(slice(bestSingle.r, test), ppy) },
      btc: stats(slice(btc, test), ppy),
      pbo: pbo?.pbo ?? null,
      deflatedSharpe: dsr,
    };
    foldReports.push(report);
    log(
      `fold ${f.foldId} ${f.oosStart}..${f.oosEnd}: ${report.pick}\n` +
        `    ${fundingSkip ? `funding ${edge === null ? 'off' : `edge ${(edge * 1e4).toFixed(2)}bp`}  ` : ''}${stops || catastrophe !== null ? `${ruleLabel(rule)}  ${excursion ? `winner MAE p75/p90 ${fmt(excursion.winnerMaeP75)}/${fmt(excursion.winnerMaeP90)} MFE p50/p75 ${fmt(excursion.mfeP50)}/${fmt(excursion.mfeP75)} ATR  ` : ''}` : ''}size ${size.toFixed(2)}${bound ? ` (${bound})` : ''}${liquidated ? ` LIQUIDATED ${liquidated}` : ''}${isolatedHits ? ` ISOLATED HITS ${isolatedHits}` : ''}  test sharpe ${fmt(report.testStats.sharpe)} ${pct(report.testStats.total)}  trades/day ${report.tradesPerDay.toFixed(1)}  ` +
        `pbo ${fmt(report.pbo)}  dsr ${fmt(dsr)}  | equal ${pct(report.equal.test.total)}  ${report.bestSingle.id} ${pct(report.bestSingle.test.total)}  btc ${pct(report.btc.total)}`,
    );
  }

  const confirm: Record<string, unknown>[] = [];
  for (const [i, { test, picks: chosen, sim: s, rule, edge }] of picks.entries()) {
    if (!chosen.length) continue;
    const books = chosen.map((pick) => {
      const used = pick.members.map((m, k) => ({ m, w: pick.weights[k]! })).filter((x) => x.w > 0);
      const entry = compositeEntry({
        members: used.map(({ m, w }) => ({ entry: m.entry, weight: w, params: m.params })), enter: pick.enter, exit: pick.exit, cap: CAP,
        ...(volBars && { volBars }),
      });
      return { entry, weight: 1 };
    });
    const blended = blendEntry(books);
    const gated = edge !== null ? fundingSkipEntry(blended, fundFrame, edge) : blended;
    const stopped = rule.stop !== undefined || rule.target !== undefined ? stopsEntry(gated, rule, atrBars) : gated;
    const entry = overlay ? overlayEntry(stopped, overlay) : stopped;
    const { result } = await runStrategy({
      strategy: entry.id, entry, assets, start, end, interval: INTERVAL, capital: 100_000, fetchBars, costs, fetchFunding, universe,
    });
    if (result.dates.length !== T) throw new Error(`engine ran ${result.dates.length} bars, the sim ${T}`);
    const engineR = result.nav.map((v, j) => (j ? v / result.nav[j - 1]! - 1 : 0));
    const e = slice(engineR, test);
    const m = slice(s.r, test);
    const row = { fold: (foldReports[i] as { fold: number }).fold, engine: stats(e, ppy), sim: stats(m, ppy), corr: corr(e, m) };
    confirm.push(row);
    log(`engine fold ${row.fold}: sharpe ${fmt(row.engine.sharpe)} ${pct(row.engine.total)} vs sim ${fmt(row.sim.sharpe)} ${pct(row.sim.total)}  corr ${row.corr.toFixed(2)}`);
  }

  const downside = (r: readonly number[]) => {
    const daily: number[] = [];
    for (let i = 0; i < r.length; i += 24) daily.push(r.slice(i, i + 24).reduce((p, x) => p * (1 + x), 1) - 1);
    const sorted = [...daily].sort((x, y) => x - y);
    const tail = sorted.slice(0, Math.max(1, Math.floor(sorted.length * 0.05)));
    return { worstDay: sorted[0]!, cvar5: tail.reduce((s, x) => s + x, 0) / tail.length };
  };
  const summary = {
    composite: { ...stats(stitched.composite, ppy), ...downside(stitched.composite), fundingPnl: funding.composite, worstMonth: Math.min(...monthly.composite), months: monthly.composite, tradesPerDay: tradeCount.composite / testDays, turnoverPerDay: turnover.composite / testDays },
    equal: { ...stats(stitched.equal, ppy), ...downside(stitched.equal), fundingPnl: funding.equal, tradesPerDay: tradeCount.equal / testDays, turnoverPerDay: turnover.equal / testDays },
    bestSingle: { ...stats(stitched.bestSingle, ppy), ...downside(stitched.bestSingle), fundingPnl: funding.bestSingle, worstMonth: Math.min(...monthly.bestSingle), months: monthly.bestSingle, tradesPerDay: tradeCount.bestSingle / testDays, turnoverPerDay: turnover.bestSingle / testDays },
    btc: { ...stats(stitched.btc, ppy), ...downside(stitched.btc), worstMonth: Math.min(...monthly.btc), months: monthly.btc },
  };
  const se = Object.fromEntries(Object.keys(summary).map((k) => [k, sharpeStandardError(stitched[k as keyof typeof summary], ppy)]));
  const foldWarning = fewFoldsWarning(folds.length);
  console.log(`\nstitched OOS [${label}]`);
  for (const [k, v] of Object.entries(summary))
    console.log(
      `  ${k.padEnd(11)} sharpe ${fmt(v.sharpe)} ± ${fmt(se[k]!).trim()}  total ${pct(v.total)}  maxDd ${pct(v.maxDd)}  worstDay ${pct(v.worstDay)}  cvar5 ${pct(v.cvar5)}` +
        `${'fundingPnl' in v ? `  funding ${pct(v.fundingPnl)}` : ''}${'months' in v ? `  months ${v.months.map((x) => pct(x).trim()).join(' ')}` : ''}${'tradesPerDay' in v ? `  trades/day ${v.tradesPerDay.toFixed(1)}` : ''}${'turnoverPerDay' in v ? `  turnover/day ${v.turnoverPerDay.toFixed(2)}` : ''}`,
    );
  if (foldWarning) console.log(`  warning: ${foldWarning}`);

  const out = join(process.cwd(), '.cache', 'results', `composite-${start}-${end}${label === 'base' ? '' : `-${label}`}.json`);
  await mkdir(join(out, '..'), { recursive: true });
  const settings = { trainMonths, minMembers, volBars, objective: objectiveName, bag, overlay, kelly, kellyCap, levBuffer, ...(stops && { stops: { fill: stopsFill, atrBars } }), catastrophe, fundingSkip, fee, margin, vote, priorTrials };
  await writeFile(out, JSON.stringify({ start, end, interval: INTERVAL, cap: CAP, penaltyBps: PENALTY_BPS, settings, candidates: [...runs.keys()], summary, sharpeSe: se, foldWarning, folds: foldReports, confirm }, null, 2));
  log(`saved ${out}`);
}

/**
 * Runs the member as the composite does (its own computeWeights, before the universe mask and risk model, which
 * apply to the composite's weights) and hands those over, then trades nothing.
 */
function capture(entry: StrategyEntry, keep: (weights: Frame) => void): StrategyEntry {
  class Capture extends WeightsStrategy {
    computeSignals(): Frame {
      const child = entry.create(this.config);
      if (!(child instanceof WeightsStrategy)) throw new Error(`${entry.id} is not a weights strategy`);
      child.data = this.data;
      child.signals = child.computeSignals();
      const w = child.computeWeights();
      keep(w);
      return w.map(() => 0);
    }

    computeWeights(): Frame {
      return this.signals.map(() => 0);
    }
  }
  return { ...entry, create: (c) => new Capture(c) };
}

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}

function corr(x: readonly number[], y: readonly number[]): number {
  const n = x.length;
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (x[i]! - mx) * (y[i]! - my);
    sxx += (x[i]! - mx) ** 2;
    syy += (y[i]! - my) ** 2;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}

const fmt = (x: number | null | undefined): string => (x == null || !Number.isFinite(x) ? '   -' : x.toFixed(2).padStart(5));
const pct = (x: number | null | undefined): string => (x == null || !Number.isFinite(x) ? '    -' : `${(x * 100).toFixed(1)}%`.padStart(6));

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
