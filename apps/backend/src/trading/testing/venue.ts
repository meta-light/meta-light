/**
 * Venue check: do members say the same thing on Binance bars as on Hyperliquid bars over the hours both cover?
 *
 *   bun src/trading/testing/venue.ts --hl-run <dir> --binance-run <dir> [--start 2026-05-28] [--end 2026-11-28] [--universe top:20]
 *
 * Reads the member signs `composite.ts` cached in each run dir (`composite/<id>@<scale>.bin`), so run the composite
 * once per source first. For each member it reports how often the two venues' signs agree and a plain book's Sharpe
 * three ways: Hyperliquid signs on Hyperliquid prices (what we'd trade), Binance signs on Binance prices (what
 * Binance history shows), and Binance signs on Hyperliquid prices (splits a gap into signal and price).
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Frame } from '../core/frame';
import { PARAMS } from '../core/config';
import { membershipMask } from '../engine/universe';
import { computeCompositeMetrics } from '../engine/walkforward/sharpe';
import { hyperliquidRun, INTERVAL } from './hyperliquid-run';
import { periodKnobs } from './scales';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const CAP = 0.25;
const BUCKETS: [string, number][] = [['<=6', 6], ['7-24', 24], ['25-168', 168], ['>168', Infinity]];

async function main(): Promise<void> {
  const start = flag('start') ?? '2026-05-28';
  const end = flag('end') ?? '2026-11-28';
  const spec = flag('universe') ?? 'top:20';
  const hlDir = flag('hl-run');
  const bnDir = flag('binance-run');
  if (!hlDir || !bnDir) throw new Error('pass --hl-run and --binance-run (survey run dirs with composite/ sign caches)');
  const hl = await hyperliquidRun({ start, end, spec, runDir: hlDir });
  const bn = await hyperliquidRun({ start, end, spec, runDir: bnDir, source: 'binance' });
  // Sign files are laid out over the universe's assets in this order; Binance may drop members, which shifts it.
  if (bn.coverage?.dropped.length) throw new Error(`binance dropped ${bn.coverage.dropped.join(' ')}; sign columns no longer line up`);
  const assets = hl.members;
  const A = assets.length;

  const files = async (dir: string) => new Set((await readdir(join(dir, 'composite'))).filter((f) => f.endsWith('.bin')).map((f) => f.slice(0, -4)));
  const [hlKeys, bnKeys] = await Promise.all([files(hlDir), files(bnDir)]);
  const keys = [...hlKeys].filter((k) => bnKeys.has(k)).sort();
  if (!keys.length) throw new Error('no member has cached signs in both run dirs');
  const load = async (dir: string, key: string) => ({
    sign: new Int8Array(await readFile(join(dir, 'composite', `${key}.bin`))),
    dates: JSON.parse(await readFile(join(dir, 'composite', `${key}.json`), 'utf8')) as string[],
  });

  const first = [await load(hlDir, keys[0]!), await load(bnDir, keys[0]!)];
  const bnRow = new Map(first[1]!.dates.map((d, t) => [d, t]));
  const dates = first[0]!.dates.filter((d) => bnRow.has(d));
  const T = dates.length;
  const hlRow = new Map(first[0]!.dates.map((d, t) => [d, t]));

  const closes = async (run: typeof hl) => {
    const rows = dates.map(() => assets.map(() => NaN));
    for (const [a, asset] of assets.entries()) {
      const byTime = new Map((await run.fetchBars({ asset, start, end, interval: INTERVAL })).map((b) => [b.timestamp, b.adjClose ?? b.close]));
      dates.forEach((d, t) => (rows[t]![a] = byTime.get(d) ?? NaN));
    }
    return rows;
  };
  const returns = (rows: number[][]) => {
    const r = new Float64Array(T * A);
    for (let t = 1; t < T; t++)
      for (let a = 0; a < A; a++) {
        const x = rows[t]![a]! / rows[t - 1]![a]! - 1;
        r[t * A + a] = Number.isFinite(x) ? x : 0;
      }
    return r;
  };
  const hlClose = await closes(hl);
  const hlRet = returns(hlClose);
  const bnRet = returns(await closes(bn));
  const mask = new Uint8Array(T * A);
  membershipMask(hl.universe, new Frame(dates, assets, hlClose)).values.forEach((row, t) => row.forEach((v, a) => (mask[t * A + a] = v ? 1 : 0)));
  const cost = hl.costs as { commission?: { bps?: number }; slippage?: { bps?: number; perAsset?: Record<string, number> } };
  const bps = Float64Array.from(assets, (a) => ((cost.commission?.bps ?? 0) + (cost.slippage?.perAsset?.[a] ?? cost.slippage?.bps ?? 0)) / 1e4);

  // Equal weight across the members' live signs, capped per name, held one bar, charged on turnover. No funding:
  // both venues' books would pay Hyperliquid's, so it cancels out of the comparison.
  const book = (sign: Int8Array, ret: Float64Array) => {
    const out: number[] = [];
    let prev = new Float64Array(A);
    for (let t = 0; t < T; t++) {
      let n = 0;
      for (let a = 0; a < A; a++) if (mask[t * A + a] && sign[t * A + a]) n++;
      const w = new Float64Array(A);
      for (let a = 0; a < A; a++) if (mask[t * A + a]) w[a] = sign[t * A + a]! * Math.min(CAP, 1 / Math.max(n, 1));
      let r = 0;
      for (let a = 0; a < A; a++) r += prev[a]! * ret[t * A + a]! - bps[a]! * Math.abs(w[a]! - prev[a]!);
      out.push(r);
      prev = w;
    }
    return out;
  };
  const sharpe = (r: number[]) => computeCompositeMetrics(r, 0, hl.ppy).sharpe;
  const corr = (x: number[], y: number[]) => {
    const mx = x.reduce((s, v) => s + v, 0) / x.length;
    const my = y.reduce((s, v) => s + v, 0) / y.length;
    let sxy = 0;
    let sxx = 0;
    let syy = 0;
    for (let i = 0; i < x.length; i++) {
      sxy += (x[i]! - mx) * (y[i]! - my);
      sxx += (x[i]! - mx) ** 2;
      syy += (y[i]! - my) ** 2;
    }
    return sxx && syy ? sxy / Math.sqrt(sxx * syy) : NaN;
  };

  const rows = [];
  for (const key of keys) {
    const [id, scaleText] = key.split('@') as [string, string];
    const scale = Number(scaleText);
    const knobs = periodKnobs((PARAMS as Record<string, object>)[id]);
    const lookback = knobs.length ? Math.min(...knobs.map(([, v]) => Math.max(1, Math.round(v * scale)))) : null;
    const [h, b] = [await load(hlDir, key), await load(bnDir, key)];
    if (h.sign.length !== h.dates.length * A || b.sign.length !== b.dates.length * A) throw new Error(`${key}: sign width is not ${A} assets`);
    const hs = new Int8Array(T * A);
    const bs = new Int8Array(T * A);
    dates.forEach((d, t) => {
      hs.set(h.sign.subarray(hlRow.get(d)! * A, hlRow.get(d)! * A + A), t * A);
      bs.set(b.sign.subarray(bnRow.get(d)! * A, bnRow.get(d)! * A + A), t * A);
    });
    let live = 0;
    let same = 0;
    for (let i = 0; i < T * A; i++)
      if (mask[i] && (hs[i] || bs[i])) {
        live++;
        if (hs[i] === bs[i]) same++;
      }
    if (!live) continue;
    const hlBook = book(hs, hlRet);
    const bnBook = book(bs, bnRet);
    rows.push({
      key, lookback, agree: same / live,
      hl: sharpe(hlBook), bn: sharpe(bnBook), bnOnHl: sharpe(book(bs, hlRet)), corr: corr(hlBook, bnBook),
    });
  }

  const median = (xs: number[]) => {
    const s = xs.filter(Number.isFinite).sort((x, y) => x - y);
    return s.length ? (s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2) : NaN;
  };
  const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '-').padStart(6);
  const pct = (x: number) => `${(x * 100).toFixed(0)}%`.padStart(5);
  console.log(`${rows.length} of ${keys.length} members ever hold a position, ${T} shared bars ${dates[0]} -> ${dates.at(-1)}\n`);
  console.log('lookback  members  agree  return corr  |hl-bn| Sharpe  sign flips  hl>0, bn<=0  bn>0, hl<=0');
  const summary = [];
  let lo = 0;
  for (const [name, hi] of [...BUCKETS, ['no knobs', NaN] as [string, number]]) {
    const inBucket = rows.filter((r) => (Number.isNaN(hi) ? r.lookback === null : r.lookback !== null && r.lookback > lo && r.lookback <= hi));
    if (!Number.isNaN(hi)) lo = hi;
    if (!inBucket.length) continue;
    const s = {
      bucket: name,
      members: inBucket.length,
      agree: median(inBucket.map((r) => r.agree)),
      corr: median(inBucket.map((r) => r.corr)),
      gap: median(inBucket.map((r) => Math.abs(r.hl - r.bn))),
      flips: inBucket.filter((r) => Math.sign(r.hl) !== Math.sign(r.bn)).length / inBucket.length,
      onlyHl: inBucket.filter((r) => r.hl > 0 && r.bn <= 0).length,
      onlyBn: inBucket.filter((r) => r.bn > 0 && r.hl <= 0).length,
    };
    summary.push(s);
    console.log(`${name.padEnd(9)} ${String(s.members).padStart(7)}  ${pct(s.agree)}  ${f2(s.corr)}       ${f2(s.gap)}         ${pct(s.flips)}       ${String(s.onlyHl).padStart(5)}        ${String(s.onlyBn).padStart(5)}`);
  }
  const worst = rows.filter((r) => r.lookback !== null && r.lookback <= 6).sort((x, y) => x.corr - y.corr).slice(0, 15);
  if (worst.length) {
    console.log('\nleast alike, lookback <= 6 (hl = HL signs on HL prices, bn = Binance on Binance, bn@hl = Binance signs on HL prices)');
    for (const r of worst)
      console.log(`  ${r.key.padEnd(36)} lookback ${String(r.lookback).padStart(3)}  agree ${pct(r.agree)}  corr ${f2(r.corr)}  hl ${f2(r.hl)}  bn ${f2(r.bn)}  bn@hl ${f2(r.bnOnHl)}`);
  }
  const out = join(process.cwd(), '.cache', 'results', `venue-${start}-${end}.json`);
  await mkdir(join(out, '..'), { recursive: true });
  await writeFile(out, JSON.stringify({ start, end, bars: T, summary, members: rows }, null, 2));
  console.log(`\nsaved ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
