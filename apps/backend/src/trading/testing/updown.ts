import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_CACHE_DIR } from '../data/cache';
import { binance1s, type Period, updownEvents } from '../data/updown';
import { fill, midAt, stats, type FillParams, type Trade } from '../engine/events';
import { DEFAULT_REF, meanBetween, priceAt, type PriceSeries, type RefParams, UpDownView } from '../toolkit/updown-events';
import { updownLineup } from '../strategies/binaries/updown';
import { addDays, isoDate } from '../utils/time';

type Flags = Record<string, string>;

function parseArgs(argv: string[]): Flags {
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) flags[a.slice(2)] = argv[i + 1]?.startsWith('--') ? '' : (argv[++i] ?? '');
  }
  return flags;
}

const num = (f: Flags, k: string, d: number): number => (f[k] ? Number(f[k]) : d);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

function slice(series: PriceSeries, from: number, to: number): PriceSeries {
  const at = (t: number) => {
    let lo = 0;
    let hi = series.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (series[m]![0] < t) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
  return series.slice(at(from), at(to + 1));
}

const flags = parseArgs(process.argv.slice(2));
const asset = flags.asset ?? 'BTC-USD';
const period = (flags.period ?? '15m') as Period;
const since = flags.since ?? addDays(isoDate(Date.now()), -8);
const until = flags.until ?? addDays(isoDate(Date.now()), -1);
const ref: RefParams = {
  ...DEFAULT_REF,
  latencyMs: num(flags, 'latency', DEFAULT_REF.latencyMs),
  ...(flags['vol-hl-min'] && { volHalfLifeMs: num(flags, 'vol-hl-min', 0) * 60_000 }),
};
const fills: FillParams = {
  stake: 10,
  maxStaleMs: num(flags, 'stale-s', 60) * 1000,
  halfSpread: num(flags, 'half-spread', 0.01),
  ...('prints' in flags && { prints: { windowMs: num(flags, 'print-window-s', 30) * 1000, maxSlip: num(flags, 'max-slip', 0.02) } }),
};

console.error(`loading ${asset} ${period} ${since}..${until}`);
const events = (await updownEvents({ asset, period, since, until, onProgress: (m) => console.error(m) })).sort((a, b) => a.openMs - b.openMs);
if (!events.length) throw new Error('no events');
const series = await binance1s(asset, events[0]!.openMs - ref.volLookbackMs - 60_000, events.at(-1)!.closeMs + 1000);
console.error(`${events.length} events, ${series.length} reference seconds`);
const views = events.map((e) => new UpDownView(e, slice(series, e.openMs - ref.volLookbackMs - 60_000, e.closeMs), ref, fills));

// Settlement: our reference vs what Polymarket paid.
let twapHit = 0;
let closeHit = 0;
let checked = 0;
const misses: number[] = [];
for (const v of views) {
  const e = v.event;
  const k = v.strike();
  const avg = e.twapMs ? meanBetween(v.ref, e.closeMs - e.twapMs, e.closeMs) : priceAt(v.ref, e.closeMs, 5_000);
  const open = priceAt(v.ref, e.openMs, 5_000);
  const last = priceAt(v.ref, e.closeMs, 5_000);
  if (k == null || avg == null || open == null || last == null) continue;
  checked++;
  const won = e.outcomes[0]!.result;
  if ((avg >= k ? 1 : 0) === won) twapHit++;
  else misses.push(Math.abs(avg / k - 1) * 1e4);
  if ((last >= open ? 1 : 0) === won) closeHit++;
}
misses.sort((a, b) => a - b);
console.log(`\nSettlement vs Polymarket (${checked} events, ${events.filter((e) => e.twapMs).length} on a 60s TWAP)`);
console.log(`  Binance 1s, venue rule: ${pct(twapHit / checked)}   plain close vs open: ${pct(closeHit / checked)}`);
if (misses.length) console.log(`  misses, |close - open| in bps: median ${misses[misses.length >> 1]!.toFixed(2)}, max ${misses.at(-1)!.toFixed(2)}`);
console.log(`  Up won ${pct(events.filter((e) => e.outcomes[0]!.result === 1).length / events.length)}`);

// Brier of the model and the last trade, each scored on Up.
const checks = period === '5m' ? [240, 120, 60, 30] : period === '15m' ? [600, 300, 120, 60, 30] : [1800, 900, 300, 60];
console.log(`\nBrier on Up (latency ${ref.latencyMs}ms; market = last trade within ${fills.maxStaleMs / 1000}s)`);
console.log('  secs left      n   model  market   blend  |model-mkt|');
for (const secs of checks) {
  let n = 0;
  let bm = 0;
  let bk = 0;
  let bb = 0;
  let gap = 0;
  for (const v of views) {
    const t = v.event.closeMs - secs * 1000;
    const p = v.probUp(t);
    const m = midAt(v.up.quotes, t, fills.maxStaleMs);
    if (p == null || m == null) continue;
    const y = v.up.result;
    n++;
    bm += (p - y) ** 2;
    bk += (m - y) ** 2;
    bb += ((p + m) / 2 - y) ** 2;
    gap += Math.abs(p - m);
  }
  if (n) console.log(`  ${String(secs).padStart(9)}  ${String(n).padStart(5)}  ${(bm / n).toFixed(4)}  ${(bk / n).toFixed(4)}  ${(bb / n).toFixed(4)}  ${(gap / n).toFixed(3)}`);
}

/** Logistic regression by Newton's method with a small ridge so separable folds still converge. */
function logistic(x: number[][], y: number[]): number[] {
  const k = x[0]!.length;
  let w = new Array<number>(k).fill(0);
  for (let it = 0; it < 50; it++) {
    const g = new Array<number>(k).fill(0);
    const h = Array.from({ length: k }, (_, i) => Array.from({ length: k }, (_, j) => (i === j ? 1e-3 : 0)));
    x.forEach((r, n) => {
      const p = 1 / (1 + Math.exp(-r.reduce((s, v, i) => s + v * w[i]!, 0)));
      for (let i = 0; i < k; i++) {
        g[i]! += (y[n]! - p) * r[i]!;
        for (let j = 0; j < k; j++) h[i]![j]! += p * (1 - p) * r[i]! * r[j]!;
      }
    });
    const step = solve(h, g);
    w = w.map((v, i) => v + step[i]!);
    if (Math.max(...step.map(Math.abs)) < 1e-8) break;
  }
  return w;
}

function solve(a: number[][], b: number[]): number[] {
  const n = b.length;
  const m = a.map((r, i) => [...r, b[i]!]);
  for (let c = 0; c < n; c++) {
    const p = m.reduce((best, r, i) => (i >= c && Math.abs(r[c]!) > Math.abs(m[best]![c]!) ? i : best), c);
    [m[c], m[p]] = [m[p]!, m[c]!];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r]![c]! / m[c]![c]!;
      for (let j = c; j <= n; j++) m[r]![j]! -= f * m[c]![j]!;
    }
  }
  return m.map((r, i) => r[n]! / r[i]!);
}

// Calibration: fit on events before the split, score after it. Market price is a feature, so a fit that only
// copies the market ties it.
if ('fit' in flags) {
  const lg = (p: number) => Math.log(Math.min(Math.max(p, 0.005), 0.995) / (1 - Math.min(Math.max(p, 0.005), 0.995)));
  const mid = flags.split ?? events[Math.floor(events.length / 2)]!.date;
  const feats: Record<string, (p: number, m: number) => number[]> = {
    model: (p) => [1, lg(p)],
    market: (_, m) => [1, lg(m)],
    both: (p, m) => [1, lg(p), lg(m)],
  };
  console.log(`\nFitted Brier on Up, test from ${mid} (train before)`);
  console.log(`  secs left  train   test   market  ${Object.keys(feats).map((f) => f.padStart(7)).join(' ')}`);
  for (const secs of checks) {
    const rows = views.flatMap((v) => {
      const t = v.event.closeMs - secs * 1000;
      const p = v.probUp(t);
      const m = midAt(v.up.quotes, t, fills.maxStaleMs);
      return p == null || m == null ? [] : [{ test: v.event.date >= mid, p, m, y: v.up.result as number }];
    });
    const train = rows.filter((r) => !r.test);
    const test = rows.filter((r) => r.test);
    if (train.length < 50 || test.length < 50) continue;
    const brier = (f: (r: (typeof rows)[number]) => number) => test.reduce((s, r) => s + (f(r) - r.y) ** 2, 0) / test.length;
    const scores = Object.values(feats).map((fx) => {
      const w = logistic(train.map((r) => fx(r.p, r.m)), train.map((r) => r.y));
      return brier((r) => 1 / (1 + Math.exp(-fx(r.p, r.m).reduce((s, v, i) => s + v * w[i]!, 0))));
    });
    console.log(`  ${String(secs).padStart(9)}  ${String(train.length).padStart(5)}  ${String(test.length).padStart(5)}   ${brier((r) => r.m).toFixed(4)}  ${scores.map((b) => b.toFixed(4).padStart(7)).join(' ')}`);
  }
}

// Backtest the fair-value lineup.
const split = flags.split ?? events[Math.floor(events.length / 2)]!.date;
const trades: Trade[] = [];
for (const s of updownLineup()) {
  for (const v of views) {
    for (const o of s.decide(v)) {
      const t = fill(s.name, v.event, o, fills);
      if (t) trades.push(t);
    }
  }
}
console.log(`\nBacktest (${'prints' in flags ? 'print fills' : 'last trade + half spread'}; split ${split})`);
console.log('  strategy              trades   win     pnl      roi   | test trades   pnl     roi');
const out: Record<string, unknown> = {};
for (const s of updownLineup()) {
  const mine = trades.filter((t) => t.strategy === s.name);
  const all = stats(mine);
  const test = stats(mine.filter((t) => t.date >= split));
  out[s.name] = { all, train: stats(mine.filter((t) => t.date < split)), test };
  console.log(
    `  ${s.name.padEnd(20)} ${String(all.trades).padStart(6)}  ${pct(all.winRate).padStart(5)}  ${all.pnl.toFixed(0).padStart(6)}  ${pct(all.roi).padStart(6)}   | ${String(test.trades).padStart(6)}  ${test.pnl.toFixed(0).padStart(6)}  ${pct(test.roi).padStart(6)}`,
  );
}
const dir = join(DEFAULT_CACHE_DIR, 'results');
await mkdir(dir, { recursive: true });
const file = join(dir, `updown-${asset}-${period}-${since}-${until}${'prints' in flags ? '-prints' : ''}-l${ref.latencyMs}.json`);
await writeFile(file, JSON.stringify({ asset, period, since, until, ref, fills, split, strategies: out }, null, 2));
console.error(`wrote ${file}`);
