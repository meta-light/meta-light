/**
 * Every strategy on the Hyperliquid top-N perp universe in each mode it supports, with its period knobs
 * scaled together and picked by walk-forward. Ranked by stitched out-of-sample Sharpe after costs and funding.
 *
 *   bun src/trading/testing/survey.ts [--start 2026-05-28] [--end 2026-11-28] [--universe top:20] [--source hyperliquid|binance] [--only id,id] [--jobs 4]
 *
 * --jobs splits the strategies across that many processes. They share one run cache, so the open month is
 * fetched once and every process sees the same bars, funding and costs.
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assetsFor, skipReason, WARMUP_DAYS } from '../toolkit/backtest';
import { type Mode, PARAMS } from '../core/config';
import { computeCompositeMetrics, fewFoldsWarning } from '../engine/walkforward/sharpe';
import { REGISTRY, type StrategyEntry } from '../engine/registry';
import { hasModeKnob } from './combo';
import { type BarSource, hyperliquidRun, INTERVAL } from './hyperliquid-run';
import { periodKnobs, SCALES, scaledPoints } from './scales';
import { deflated, sweep } from './sweep';
import { walkForward } from './walkforward';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const stats = (r: readonly number[], ppy: number) => {
  const m = computeCompositeMetrics(r, 0, ppy);
  return { total: r.reduce((p, x) => p * (1 + x), 1) - 1, sharpe: m.sharpe, maxDd: m.maxDd };
};

async function main(): Promise<void> {
  const start = flag('start') ?? '2026-05-28';
  const end = flag('end') ?? '2026-11-28';
  const only = flag('only')?.split(',');
  const jobs = Math.max(1, Number(flag('jobs') ?? 1));
  const shard = flag('shard')?.split('/').map(Number);
  const spec = flag('universe') ?? 'top:20';
  const { runDir, fetchBars, fetchFunding, universe, costs, costWarnings, members, maintenance, ppy, btcReturns, coverage } = await hyperliquidRun({
    start, end, spec, source: (flag('source') ?? 'hyperliquid') as BarSource, ...(flag('run') && { runDir: flag('run') }),
  });
  if (coverage) console.log(`binance bars: ${(coverage.share * 100).toFixed(1)}% of member-hours${coverage.dropped.length ? `, dropped (no bars) ${coverage.dropped.join(' ')}` : ''}`);

  let rows: Record<string, unknown>[] = [];
  let skipped: { id: string; reason: string }[] = [];
  const entries = [...REGISTRY.values()].filter((e) => !only || only.includes(e.id));
  const out = shard ? join(runDir, `shard-${shard[0]}.json`) : join(process.cwd(), '.cache', 'results', `survey-${start}-${end}.json`);

  if (jobs > 1 && !shard) {
    const warmFrom = new Date(Date.parse(start) - WARMUP_DAYS[INTERVAL]! * 86_400_000).toISOString().slice(0, 10);
    for (const asset of members) {
      await fetchBars({ asset, start: warmFrom, end, interval: INTERVAL });
      await fetchFunding(asset, Date.parse(warmFrom), Date.parse(end));
    }
    const rest = args.filter((a, i) => a !== '--jobs' && args[i - 1] !== '--jobs');
    const codes = await Promise.all(
      Array.from({ length: jobs }, (_, k) =>
        new Promise<number | null>((done) =>
          spawn(process.execPath, [process.argv[1]!, ...rest, '--shard', `${k}/${jobs}`, '--run', runDir], { stdio: 'inherit' }).on('exit', done),
        ),
      ),
    );
    if (codes.some((c) => c !== 0)) throw new Error(`survey shards exited with ${codes.join(', ')}; partial results in ${runDir}`);
    const parts = await Promise.all(codes.map(async (_, k) => JSON.parse(await readFile(join(runDir, `shard-${k}.json`), 'utf8')) as { rows: typeof rows; skipped: typeof skipped }));
    const order = new Map(entries.map((e, i) => [e.id, i]));
    rows = parts.flatMap((p) => p.rows).sort((a, b) => order.get(a.id as string)! - order.get(b.id as string)!);
    skipped = parts.flatMap((p) => p.skipped).sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    await save();
    report();
    return;
  }

  for (const e of shard ? entries.filter((_, i) => i % shard[1]! === shard[0]) : entries) {
    const reason = skipReason(e, members);
    if (reason) {
      skipped.push({ id: e.id, reason });
      continue;
    }
    const knobs = periodKnobs((PARAMS as Record<string, object>)[e.id]);
    const modes: (Mode | undefined)[] = hasModeKnob(e.id) ? ['long-flat', 'long-short'] : [undefined];
    for (const mode of modes) rows.push(await surveyOne(e, mode, knobs));
    await save();
  }

  async function surveyOne(e: StrategyEntry, mode: Mode | undefined, knobs: [string, number][]) {
    const t0 = Date.now();
    const fixed = e.maxAssets !== undefined;
    const assets = fixed ? assetsFor(e, members) : members;
    const base = { id: e.id, kind: e.mode, mode: mode ?? 'native', knobs: knobs.map(([k]) => k) };
    try {
      const res = await sweep({
        entry: e,
        grid: {},
        points: knobs.length ? scaledPoints(knobs) : [{ flat: {}, params: {} }],
        assets,
        interval: INTERVAL,
        start,
        end,
        fetchBars,
        ...(mode && { mode }),
        costs,
        fetchFunding,
        ...(!fixed && { universe }),
        liquidation: { maintenance: (a) => maintenance[a] ?? 0 },
      });
      // Weights runs liquidate at maintenance margin; order runs don't, so their NAV can cross zero. Score
      // those as -100% on the bar it happens and flat after, rather than dropping them and flattering the pick.
      const ruined = res.rows.filter((r) => minNav(r.returns) <= 0).map((r) => r.label);
      const rows = res.rows.map((r) => (ruined.includes(r.label) ? { ...r, returns: ruin(r.returns) } : r));
      const prod = rows[0]!;
      const btc = btcReturns(res.dates);
      const wf = rows.length > 1
        ? walkForward(rows.map((r) => ({ label: r.label, returns: r.returns })), res.dates, res.holdReturns, 0, ppy, {
            scheme: 'rolling', trainMonths: 3, testMonths: 1, stepMonths: 1,
          })
        : null;
      const last = wf?.folds.at(-1);
      const lastDays = last ? res.dates.map((d, i) => [d.slice(0, 10), i] as const).filter(([d]) => d >= last.testStart && d <= last.testEnd).map(([, i]) => i) : [];
      const row = {
        ...base,
        points: res.rows.length,
        failed: res.failed.length,
        ruined,
        trades: prod.summary.trades,
        full: { prod: stats(prod.returns, ppy), btc: stats(btc, ppy), hold: stats(res.holdReturns, ppy) },
        oos: wf && {
          from: wf.testStart,
          to: wf.testEnd,
          stitched: wf.stitched,
          se: wf.stitchedSe,
          folds: wf.folds.length,
          prod: wf.prod,
          btc: stats(btc.filter((_, i) => res.dates[i]!.slice(0, 10) >= wf.testStart && res.dates[i]!.slice(0, 10) <= wf.testEnd), ppy),
          picks: wf.picks,
          pbo: wf.pbo?.pbo ?? null,
        },
        last30: last && {
          from: last.testStart,
          to: last.testEnd,
          pick: last.pick,
          test: last.test,
          prod: last.prodTest,
          btc: stats(lastDays.map((i) => btc[i]!), ppy),
        },
        deflatedSharpe: deflated(rows, res.failed.length, { interval: INTERVAL, assets }),
        warnings: [...new Set(prod.summary.warnings)].slice(0, 5),
        secs: Math.round((Date.now() - t0) / 1000),
      };
      const o = row.oos;
      console.log(
        `${e.id.padEnd(32)} ${(mode ?? 'native').padEnd(10)} oos ${fmt(o?.stitched.sharpe)}±${fmt(o?.se).trim()} ${pct(o?.stitched.total)}  ` +
          `last30 ${pct(row.last30?.test.total)} vs btc ${pct(row.last30?.btc.total)}  pbo ${fmt(o?.pbo)}  ` +
          `${ruined.length ? `ruined ${ruined.join(',')}  ` : ''}${row.secs}s`,
      );
      return row;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.log(`${e.id.padEnd(32)} ${(mode ?? 'native').padEnd(10)} ERROR ${error.slice(0, 120)}`);
      return { ...base, error };
    }
  }

  async function save(): Promise<void> {
    await mkdir(join(out, '..'), { recursive: true });
    await writeFile(out, JSON.stringify({ start, end, interval: INTERVAL, scales: SCALES, universe, costWarnings, skipped, rows }, null, 2));
  }
  await save();
  if (!shard) report();

  function report(): void {
    console.log(`\nskipped: ${skipped.map((s) => `${s.id} (${s.reason})`).join(', ')}`);
    const folds = (rows.find((r) => r.oos)?.oos as { folds: number } | undefined)?.folds;
    const warning = folds == null ? null : fewFoldsWarning(folds);
    if (warning) console.log(`warning: ${warning}`);
  }
}

function ruin(returns: readonly number[]): number[] {
  let nav = 1;
  let gone = false;
  return returns.map((r) => {
    if (gone) return 0;
    if ((nav *= 1 + r) > 0) return r;
    gone = true;
    return -1;
  });
}

function minNav(returns: readonly number[]): number {
  let nav = 1;
  let min = 1;
  for (const r of returns) min = Math.min(min, (nav *= 1 + r));
  return min;
}

const fmt = (x: number | null | undefined): string => (x == null || !Number.isFinite(x) ? '   -' : x.toFixed(2).padStart(5));
const pct = (x: number | null | undefined): string => (x == null || !Number.isFinite(x) ? '    -' : `${(x * 100).toFixed(1)}%`.padStart(6));

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
