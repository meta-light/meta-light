/**
 * Rebalancing vs holding: an equal-weight long basket of the universe, rebalanced every hour, day or week, against
 * the same basket bought and held, net of fees.
 *
 *   bun src/trading/testing/rebalance.ts [--source binance|hyperliquid] [--start 2023-06-01] [--end 2026-11-28] [--universe top:20] [--run <dir>]
 *
 * Every book resets to equal weight at each universe change (monthly) and pays for it, so the books differ only
 * in what they do between resets. Without serial correlation their expected returns match; rebalancing wins
 * when recent losers outrun recent winners (cross-sectional reversal) and loses under momentum. Funding is left
 * out: every book is long the same names at about the same weights, so it barely separates them.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { computeCompositeMetrics, sharpeStandardError } from '../engine/walkforward/sharpe';
import { type BarSource, hyperliquidRun, INTERVAL } from './hyperliquid-run';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const HOUR = 3_600_000;
const BOOKS = ['hold', 'week', 'day', 'hour'] as const;
type Book = (typeof BOOKS)[number];
const rebalancesAt = (book: Book, t: number): boolean =>
  book === 'hour' || (book === 'day' && t % (24 * HOUR) === 0) || (book === 'week' && new Date(t).getUTCDay() === 1 && t % (24 * HOUR) === 0);

async function main(): Promise<void> {
  const start = flag('start') ?? '2023-06-01';
  const end = flag('end') ?? '2026-11-28';
  const spec = flag('universe') ?? 'top:20';
  const source = (flag('source') ?? 'binance') as BarSource;
  const run = await hyperliquidRun({ start, end, spec, source, ...(flag('run') && { runDir: flag('run') }) });
  if (run.coverage) console.log(`binance bars: ${(run.coverage.share * 100).toFixed(1)}% of member-hours${run.coverage.dropped.length ? `, dropped ${run.coverage.dropped.join(' ')}` : ''}`);
  const assets = run.members;
  const A = assets.length;

  const s0 = Date.parse(start);
  const s1 = Date.parse(end);
  const T = Math.floor((s1 - s0) / HOUR);
  const close = new Float64Array(T * A).fill(NaN);
  for (const [a, asset] of assets.entries())
    for (const b of await run.fetchBars({ asset, start, end, interval: INTERVAL })) {
      const t = (Date.parse(b.timestamp) - s0) / HOUR;
      if (t >= 0 && t < T) close[t * A + a] = b.adjClose ?? b.close;
    }
  for (let a = 0; a < A; a++) for (let t = 1; t < T; t++) if (Number.isNaN(close[t * A + a]!)) close[t * A + a] = close[(t - 1) * A + a]!;

  const index = new Map(assets.map((x, a) => [x, a]));
  const periods = run.universe
    .map((m, i) => ({
      from: Math.max(0, Math.ceil((Date.parse(m.from) - s0) / HOUR)),
      to: Math.min(T, i + 1 < run.universe.length ? Math.ceil((Date.parse(run.universe[i + 1]!.from) - s0) / HOUR) : T),
      members: m.members.filter((x) => index.has(x)).map((x) => index.get(x)!),
    }))
    .filter((p) => p.to - p.from > 1);
  const cost = run.costs as { commission?: { bps?: number }; slippage?: { bps?: number; perAsset?: Record<string, number> } };
  const takerBps = Float64Array.from(assets, (x) => (cost.commission?.bps ?? 0) + (cost.slippage?.perAsset?.[x] ?? cost.slippage?.bps ?? 0));

  const simulate = (book: Book, bps: Float64Array) => {
    const r = new Array<number>(T).fill(0);
    let turnover = 0;
    let w = new Float64Array(A);
    const monthly: number[] = [];
    for (const p of periods) {
      const live = p.members.filter((a) => Number.isFinite(close[p.from * A + a]!));
      const target = new Float64Array(A);
      for (const a of live) target[a] = 1 / live.length;
      let growth = 1;
      for (let t = p.from; t < p.to; t++) {
        if (t === p.from || rebalancesAt(book, s0 + t * HOUR)) {
          let c = 0;
          for (let a = 0; a < A; a++) {
            const d = Math.abs(target[a]! - w[a]!);
            turnover += d;
            c += d * bps[a]! / 1e4;
          }
          r[t] -= c;
          w = Float64Array.from(target);
        }
        if (t + 1 >= T) break;
        let g = 0;
        const next = new Float64Array(A);
        for (let a = 0; a < A; a++) {
          if (!w[a]) continue;
          const x = close[(t + 1) * A + a]! / close[t * A + a]! - 1;
          const ret = Number.isFinite(x) ? x : 0;
          g += w[a]! * ret;
          next[a] = w[a]! * (1 + ret);
        }
        r[t + 1] += g;
        const total = next.reduce((s, x) => s + x, 0) || 1;
        w = next.map((x) => x / total);
      }
      for (let t = p.from; t < p.to; t++) growth *= 1 + r[t]!;
      monthly.push(growth - 1);
    }
    return { r, monthly, turnoverPerYear: turnover / (T / (24 * 365)) };
  };

  const ppy = 24 * 365;
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`.padStart(9);
  const f2 = (x: number) => x.toFixed(2).padStart(6);
  const tStat = (xs: number[]) => {
    const m = xs.reduce((s, x) => s + x, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
    return { mean: m, t: sd ? m / (sd / Math.sqrt(xs.length)) : NaN, wins: xs.filter((x) => x > 0).length };
  };

  console.log(`${A} assets ever members, ${periods.length} universe periods, ${T} hours ${start} -> ${end}\n`);
  const result: Record<string, unknown> = { start, end, source, spec, assets: A, periods: periods.length };
  for (const [name, bps] of [['gross', new Float64Array(A)], ['taker', takerBps]] as const) {
    const sims = Object.fromEntries(BOOKS.map((b) => [b, simulate(b, bps)])) as Record<Book, ReturnType<typeof simulate>>;
    console.log(`${name}:  book    total     cagr  sharpe ± se    maxDd  turnover/yr`);
    for (const b of BOOKS) {
      const m = computeCompositeMetrics(sims[b].r, 0, ppy);
      const total = sims[b].r.reduce((g, x) => g * (1 + x), 1) - 1;
      const cagr = (1 + total) ** (ppy / T) - 1;
      console.log(`        ${b.padEnd(5)} ${pct(total)} ${pct(cagr)}  ${f2(m.sharpe)} ± ${sharpeStandardError(sims[b].r, ppy).toFixed(2)} ${pct(m.maxDd)}  ${sims[b].turnoverPerYear.toFixed(1).padStart(8)}x`);
    }
    const vsHold: Record<string, unknown> = {};
    for (const b of BOOKS.filter((x) => x !== 'hold')) {
      const diff = sims[b].monthly.map((x, i) => Math.log1p(x) - Math.log1p(sims.hold.monthly[i]!));
      const s = tStat(diff);
      vsHold[b] = { meanMonthlyLog: s.mean, t: s.t, monthsAhead: s.wins, months: diff.length };
      console.log(`        ${b} - hold, per period: mean ${pct(s.mean)}  t ${f2(s.t)}  ahead in ${s.wins}/${diff.length}`);
    }
    result[name] = { books: Object.fromEntries(BOOKS.map((b) => [b, { monthly: sims[b].monthly, turnoverPerYear: sims[b].turnoverPerYear }])), vsHold };
    console.log('');
  }
  const out = join(process.cwd(), '.cache', 'results', `rebalance-${source}-${start}-${end}.json`);
  await mkdir(join(out, '..'), { recursive: true });
  await writeFile(out, JSON.stringify(result, null, 2));
  console.log(`saved ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
