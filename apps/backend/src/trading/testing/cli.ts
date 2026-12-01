// bun src/trading/testing/cli.ts --strategy sma-daily --grid "fast=20,50,100;slow=100,200"
// bun src/trading/testing/cli.ts --combo macd-trend,bollinger-reversion,sma-crossover --rule majority --mode long-short
//
//   --strategy <id>      registry id to sweep (or --combo a,b,c with --rule all|any|majority|mean|<k>)
//   --grid <spec>        dotted config.ts knobs: "fast=20,50;entry.takeProfit=1.05,1.1" (omit for prod values)
//                        plus risk overlays for weights strategies and combos (0 = off): overlay.vol (yearly vol
//                        target), overlay.lookback (bars, 30), overlay.every (D|W|M rescale, W), overlay.trend (SMA bars)
//                        and overlay.lev (most the vol target may scale up by, 1; above 1 borrows).
//                        Combos take a member's knobs under its id: "macd-trend.fast=8,12"
//   --mode <m>           long-flat | long-short, for strategies with that switch
//   --asset <sym>        default BTC-USD; comma-separate for several
//   --interval <i>       default 1d     --start / --end  default 2018-01-01 (1d) or a recent window
//   --cap <w>            max weight per asset, default 1 (all in on a single asset)
//   --bps <n>            weights-mode turnover cost, default 15 (orders strategies always pay 10+5 bps)
//   --short-apr <x>      yearly carry on short weights, e.g. 0.1 (charge only: funding a perp short earns is not credited)
//   --borrow-apr <x>     yearly interest on longs beyond NAV (overlay.lev > 1), e.g. 0.08
//   --sort <k>           sharpe | total | cagr | maxdd | 1d | 1m | 6m | 1y (median rolling return); default sharpe
//   --top <n>            rows to print, default 20
//   --source <s>         bar source, default binance
//   --walkforward on     also pick the best point per fold on train data and score it on the test window after
//     --scheme <s>       rolling | expanding | anchored, default rolling
//     --train / --test / --step <months>   default 24 / 6 / same as --test
//     --purge <days>     train days dropped before each test window, default 5
//     --select <k>       sharpe | total | cagr | maxdd, what each fold picks on; default sharpe
//   --markets <spec>     run the same grid on several markets and rank each point on all of them, in place of
//                        --asset / --interval: "BTC-USD:1d;ETH-USD:1d;SOL-USD:1d;BTC-USD:4h" (asset[,asset]:interval)
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WindowStats } from '../toolkit/backtest';
import type { Mode } from '../core/config';
import { createFetchBars, type Source, SOURCES } from '../data';
import { DEFAULT_CACHE_DIR } from '../data/cache';
import { getStrategy } from '../engine/registry';
import { periodsPerYear } from '../engine/run';
import { comboEntry, parseRule } from './combo';
import { type Grid, parseGrid } from './grid';
import { PEAK_GAP, robustness } from './robust';
import { type SweepResult, type SweepRow, sweep, WEIGHT_COST_BPS } from './sweep';
import { type Stats, walkForward, type WalkForwardOptions, type WalkForwardReport } from './walkforward';
import { HORIZONS, type Horizon } from './windows';

const DAY = 86_400_000;
const INTRADAY_DAYS: Record<string, number> = { '1m': 30, '5m': 180, '15m': 365, '30m': 365, '1h': 730, '4h': 1460 };

type Flags = Record<string, string>;

function parseFlags(argv: string[]): Flags {
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`${a} needs a value`);
    flags[a.slice(2)] = next;
    i++;
  }
  return flags;
}

const SORTS = ['sharpe', 'total', 'cagr', 'maxdd', ...Object.keys(HORIZONS)] as const;

function sortKey(sort: string): (r: SweepRow) => number {
  if (sort === 'sharpe') return (r) => r.summary.sharpe;
  if (sort === 'total') return (r) => r.summary.totalReturn;
  if (sort === 'cagr') return (r) => r.summary.cagr;
  if (sort === 'maxdd') return (r) => r.summary.maxDrawdown;
  if (sort in HORIZONS) return (r) => r.horizons[sort as Horizon]?.median ?? NaN;
  throw new Error(`--sort must be one of ${SORTS.join(', ')}`);
}

const pct = (x: number | undefined): string => (x === undefined || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(1)}%`);
const num = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : '—');
const horizonCell = (w: WindowStats | null): string =>
  w ? `${pct(w.last)} / ${pct(w.median)} / ${Math.round(w.beatHold * 100)}%` : '—';

function columns(head: string[], body: string[][], left: number[]): string {
  const widths = head.map((h, c) => Math.max(h.length, ...body.map((row) => row[c]!.length)));
  const line = (cells: string[]): string =>
    cells.map((v, c) => (left.includes(c) ? v.padEnd(widths[c]!) : v.padStart(widths[c]!))).join('  ');
  return [line(head), widths.map((w) => '-'.repeat(w)).join('  '), ...body.map(line)].join('\n');
}

function table(rows: SweepRow[]): string {
  const hs = Object.keys(HORIZONS) as Horizon[];
  const head = ['#', 'params', 'total', 'CAGR', 'Sharpe', 'maxDD', 'trades', 'costs', ...hs];
  const body = rows.map((r, i) => [
    String(i + 1),
    r.label,
    pct(r.summary.totalReturn),
    pct(r.summary.cagr),
    num(r.summary.sharpe),
    pct(r.summary.maxDrawdown),
    String(r.summary.trades),
    pct(r.summary.costs),
    ...hs.map((h) => horizonCell(r.horizons[h])),
  ]);
  return columns(head, body, [1]);
}

function holdLine(rows: SweepRow[]): string {
  const r = rows[0]!;
  const hs = (Object.keys(HORIZONS) as Horizon[]).map((h) => {
    const w = r.horizons[h];
    return `${h} ${w ? `${pct(w.lastHold)} / ${pct(w.hold.median)}` : '—'}`;
  });
  return `Buy and hold: total ${pct(r.summary.holdReturn)}   ${hs.join('   ')}`;
}

const SELECT_NAME: Record<keyof Stats, string> = { sharpe: 'Sharpe', total: 'total', cagr: 'CAGR', maxDd: 'maxDD' };
const SELECTS: Record<string, keyof Stats> = { sharpe: 'sharpe', total: 'total', cagr: 'cagr', maxdd: 'maxDd' };

const statCells = (s: Stats): string[] => [pct(s.total), pct(s.cagr), num(s.sharpe), pct(s.maxDd)];

function walkForwardReport(wf: WalkForwardReport, trials: number): string {
  const folds = columns(
    ['fold', 'train', 'test', 'pick', `train ${SELECT_NAME[wf.select]}`, 'test', 'Sharpe', 'rank', 'prod', 'hold'],
    wf.folds.map((f) => [
      String(f.foldId + 1),
      `${f.trainStart} -> ${f.trainEnd}`,
      `${f.testStart} -> ${f.testEnd}`,
      f.pick,
      wf.select === 'sharpe' ? num(f.trainScore) : pct(f.trainScore),
      pct(f.test.total),
      num(f.test.sharpe),
      `${f.testRank}/${trials}`,
      pct(f.prodTest.total),
      pct(f.holdTest.total),
    ]),
    [1, 2, 3],
  );
  const summary = columns(
    ['over the test windows', 'total', 'CAGR', 'Sharpe', 'maxDD'],
    [
      ['walk-forward (picked on train only)', ...statCells(wf.stitched)],
      ['prod params', ...statCells(wf.prod)],
      [`full-period best: ${wf.inSampleBest.label} (look-ahead)`, ...statCells(wf.inSampleBest)],
      ['buy and hold', ...statCells(wf.hold)],
    ],
    [0],
  );
  const picks = wf.picks.map((p) => `${p.label} ×${p.folds}`).join(', ');
  return [
    `\nWalk-forward: ${wf.folds.length} folds, ${wf.testStart} -> ${wf.testEnd}, ${wf.bars} test bars, picked on ${SELECT_NAME[wf.select]}`,
    folds,
    '',
    summary,
    '',
    `Walk-forward Sharpe ${num(wf.stitched.sharpe)} ± ${num(wf.stitchedSe)} (1 standard error)${wf.warning ? `; ${wf.warning}` : ''}`,
    `Picks: ${picks}`,
    `Rank failure: ${pct(wf.rankFailureRate)} of folds the pick landed in the bottom half on test ${SELECT_NAME[wf.select]} (50% is a coin flip)`,
    wf.pbo
      ? `PBO (CSCV, ${wf.pbo.splits} splits): ${pct(wf.pbo.pbo)} chance the in-sample best Sharpe is below the median out of sample`
      : 'PBO: not enough bars or points',
  ].join('\n');
}

interface Market {
  assets: string[];
  interval: string;
  name: string;
}

const parseAssets = (s: string): string[] => s.split(',').map((a) => a.trim().toUpperCase());

function parseMarkets(spec: string): Market[] {
  const markets = spec.split(';').map((part) => {
    const [a, interval, extra] = part.trim().split(':');
    if (!a || !interval || extra !== undefined) throw new Error(`--markets entry "${part}" must look like BTC-USD:1d`);
    const assets = parseAssets(a);
    return { assets, interval, name: `${assets.join(',')} ${interval}` };
  });
  if (markets.length < 2) throw new Error('--markets needs at least 2 markets; use --asset / --interval for one');
  return markets;
}

const defaultStart = (interval: string): string =>
  interval === '1d'
    ? '2018-01-01'
    : new Date(Date.now() - (INTRADAY_DAYS[interval] ?? 180) * DAY).toISOString().slice(0, 10);

function robustReport(markets: Market[], results: SweepResult[], grid: Grid, top: number): string {
  const rows = robustness(
    markets.map((m, i) => ({ name: m.name, rows: results[i]!.rows.map((r) => ({ ...r, sharpe: r.summary.sharpe })) })),
    grid,
  ).sort((a, b) => a.meanRank - b.meanRank);
  const n = results.map((r) => r.rows.length);
  const body = rows.slice(0, top).map((r, i) => [
    String(i + 1),
    r.label,
    ...r.sharpe.map((s, m) => (Number.isFinite(s) ? `${num(s)} (${r.rank[m]}/${n[m]})` : 'failed')),
    r.meanRank.toFixed(1),
    num(r.worstSharpe),
    num(r.neighbourSharpe),
    r.peak ? 'peak' : '',
  ]);
  return [
    columns(['#', 'params', ...markets.map((m) => m.name), 'mean rank', 'worst', 'neighbours', ''], body, [1, body[0]!.length - 1]),
    '',
    'Cells: Sharpe (rank on that market). neighbours: mean Sharpe of the points one grid step away on a single knob.',
    `peak: beats its neighbours by more than ${PEAK_GAP} Sharpe, so a small change in the setting loses most of the edge.`,
  ].join('\n');
}

async function main(): Promise<void> {
  const f = parseFlags(process.argv.slice(2));
  if (f.markets && (f.asset || f.interval)) throw new Error('--markets replaces --asset and --interval');
  const interval = f.interval ?? '1d';
  const assets = parseAssets(f.asset ?? 'BTC-USD');
  const end = f.end ?? new Date().toISOString().slice(0, 10);
  const start = f.start ?? defaultStart(interval);
  const mode = f.mode as Mode | undefined;
  if (mode && mode !== 'long-flat' && mode !== 'long-short') throw new Error('--mode must be long-flat or long-short');
  const source = (f.source ?? 'binance') as Source;
  if (!SOURCES.includes(source)) throw new Error(`--source must be one of ${SOURCES.join(', ')}`);
  const cap = Number(f.cap ?? 1);
  const costBps = Number(f.bps ?? WEIGHT_COST_BPS);
  const shortApr = Number(f['short-apr'] ?? 0);
  const borrowApr = Number(f['borrow-apr'] ?? 0);
  if (!Number.isFinite(costBps) || costBps < 0) throw new Error('--bps must be a number >= 0');
  if (!Number.isFinite(shortApr) || shortApr < 0) throw new Error('--short-apr must be a number >= 0');
  if (!Number.isFinite(borrowApr) || borrowApr < 0) throw new Error('--borrow-apr must be a number >= 0');
  const costs = `${costBps} bps turnover (weights) / 10+5 bps (orders)${shortApr ? `  short carry ${pct(shortApr)}/yr` : ''}${borrowApr ? `  borrow ${pct(borrowApr)}/yr` : ''}`;
  const sort = f.sort ?? 'sharpe';
  const key = sortKey(sort);

  if (!f.strategy === !f.combo) throw new Error('pass exactly one of --strategy or --combo');
  const entry = f.combo
    ? comboEntry({
        members: f.combo.split(',').map((id) => getStrategy(id.trim())),
        rule: parseRule(f.rule ?? 'majority'),
        mode: mode ?? 'long-flat',
        cap,
      })
    : getStrategy(f.strategy!);
  const grid = parseGrid(f.grid ?? '');

  const wfOn = f.walkforward !== undefined;
  if (wfOn && f.walkforward !== 'on') throw new Error('--walkforward takes "on"');
  const wfScheme = f.scheme ?? 'rolling';
  if (!['rolling', 'expanding', 'anchored'].includes(wfScheme))
    throw new Error('--scheme must be rolling, expanding or anchored');
  const select = SELECTS[f.select ?? 'sharpe'];
  if (!select) throw new Error(`--select must be one of ${Object.keys(SELECTS).join(', ')}`);
  const months = (k: string): number | undefined => (f[k] === undefined ? undefined : Number(f[k]));
  const wfOptions: WalkForwardOptions = {
    scheme: wfScheme as NonNullable<WalkForwardOptions['scheme']>,
    select,
    ...(months('train') !== undefined && { trainMonths: months('train') }),
    ...(months('test') !== undefined && { testMonths: months('test') }),
    ...(months('step') !== undefined && { stepMonths: months('step') }),
    ...(months('purge') !== undefined && { purgeDays: months('purge') }),
  };

  const fetchBars = createFetchBars({ source });
  const run = (assets: string[], interval: string, start: string): Promise<SweepResult> =>
    sweep({ entry, grid, assets, interval, start, end, fetchBars, ...(mode && { mode }), cap, costBps, shortApr, borrowApr });
  const top = Number(f.top ?? 20);
  const dir = join(DEFAULT_CACHE_DIR, 'results');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `sweep-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);

  if (f.markets) {
    const markets = parseMarkets(f.markets);
    console.log(`\n${entry.id}  ${markets.length} markets  cap ${cap}  ${costs}`);
    const results: SweepResult[] = [];
    const wfs: (WalkForwardReport | undefined)[] = [];
    for (const m of markets) {
      const t0 = Date.now();
      const r = await run(m.assets, m.interval, f.start ?? defaultStart(m.interval));
      const wf = wfOn
        ? walkForward(r.rows, r.dates, r.holdReturns, 0, periodsPerYear(m.interval, m.assets), wfOptions)
        : undefined;
      results.push(r);
      wfs.push(wf);
      const s = r.rows[0]!.summary;
      const best = r.rows.reduce((b, x) => (x.summary.sharpe > b.summary.sharpe ? x : b));
      console.log(
        `  ${m.name.padEnd(14)} ${s.start.slice(0, 10)} -> ${s.end.slice(0, 10)}  ${r.rows.length} pts ` +
          `${((Date.now() - t0) / 1000).toFixed(1)}s  prod Sharpe ${num(s.sharpe)}  best ${best.label} ${num(best.summary.sharpe)}  ` +
          `hold ${pct(s.holdReturn)}` +
          (wf ? `  walk-forward ${num(wf.stitched.sharpe)} ± ${num(wf.stitchedSe)} vs prod ${num(wf.prod.sharpe)} (PBO ${pct(wf.pbo?.pbo)})` : '') +
          (r.failed.length ? `  ${r.failed.length} failed` : '') +
          (r.ruined.length ? `  ${r.ruined.length} ruined` : ''),
      );
    }
    console.log(`\n${robustReport(markets, results, grid, top)}`);
    await writeFile(
      file,
      JSON.stringify(
        {
          strategy: entry.id,
          markets: markets.map((m, i) => ({
            ...m,
            start: f.start ?? defaultStart(m.interval),
            deflatedSharpe: results[i]!.deflatedSharpe,
            rows: results[i]!.rows.map(({ returns: _, ...r }) => r),
            failed: results[i]!.failed,
            ruined: results[i]!.ruined,
            ...(wfs[i] && { walkForward: { options: wfOptions, ...wfs[i] } }),
          })),
          end,
          mode,
          cap,
          costBps,
          shortApr,
          borrowApr,
          grid,
        },
        null,
        2,
      ),
    );
    console.log(`\nWrote ${file}`);
    return;
  }

  const t0 = Date.now();
  const result = await run(assets, interval, start);
  const ranked = [...result.rows].sort(
    (a, b) => (Number.isFinite(key(b)) ? key(b) : -Infinity) - (Number.isFinite(key(a)) ? key(a) : -Infinity),
  );
  const shown = ranked.slice(0, top);
  const first = result.rows[0]!.summary;

  console.log(
    `\n${entry.id}  ${assets.join(',')} ${interval}  ${first.start.slice(0, 10)} -> ${first.end.slice(0, 10)}  ` +
      `${result.rows.length} point(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s  cap ${cap}  ` +
      `costs: ${costs}  sorted by ${sort}`,
  );
  console.log(`Horizon columns: latest window / median rolling window / % of windows beating hold`);
  console.log(holdLine(result.rows));
  console.log(`\n${table(shown)}`);
  if (result.deflatedSharpe !== null)
    console.log(
      `\nDeflated Sharpe of the best point over ${result.rows.length} trials: ${pct(result.deflatedSharpe)} ` +
        `(below ~95% the best Sharpe is within what luck alone would give)`,
    );
  const wf = wfOn
    ? walkForward(result.rows, result.dates, result.holdReturns, 0, periodsPerYear(interval, assets), wfOptions)
    : undefined;
  if (wf) console.log(walkForwardReport(wf, result.rows.length));
  if (result.failed.length) {
    console.log(`\n${result.failed.length} point(s) failed and are left out of every table and statistic above:`);
    for (const p of result.failed) console.log(`  ${p.label}: ${p.error}`);
    if (wf) console.log('  The walk-forward could have picked them, so its result is optimistic by their omission.');
  }
  if (result.ruined.length) {
    console.log(`\n${result.ruined.length} point(s) took NAV to zero; they are scored as a -100% loss, flat until then:`);
    for (const p of result.ruined) console.log(`  ${p.label}: ${p.error}`);
  }
  const warnings = [...new Set(result.rows.flatMap((r) => r.summary.warnings))];
  for (const w of warnings) console.log(`  ! ${w}`);

  await writeFile(file, JSON.stringify(
      {
        strategy: entry.id,
        assets,
        interval,
        start,
        end,
        mode,
        cap,
        costBps,
        shortApr,
        borrowApr,
        grid,
        deflatedSharpe: result.deflatedSharpe,
        rows: result.rows.map(({ returns: _, ...r }) => r),
        failed: result.failed,
        ruined: result.ruined,
        ...(wf && { walkForward: { options: wfOptions, ...wf } }),
      },
      null,
      2,
    ));
  console.log(`\nWrote ${file}`);
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
