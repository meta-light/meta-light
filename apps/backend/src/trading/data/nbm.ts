import { cachedJson } from './store';
import { getText } from './interval';
import { rateLimiter } from '../utils/async';
import { addDays, isoDate, monthEnd, monthsBetween } from '../utils/time';

const IEM = 'https://mesonet.agron.iastate.edu';
const limit = rateLimiter(250);

/** One NBM text-bulletin (NBS) run: 3-hourly temps plus `txn`, the max (valid 00Z) or min (valid 12Z), and `xnd`, its spread. */
export interface NbmRun {
  run: number;
  rows: { t: number; tmp: number | null; txn: number | null; xnd: number | null }[];
}

const num = (s: string | undefined): number | null => (s == null || s === '' ? null : Number(s));
// IEM prints midnight runtimes as a bare date.
const utc = (s: string): number => Date.parse(s.length === 10 ? `${s}T00:00:00Z` : `${s.replace(' ', 'T')}Z`);

export async function nbmRuns(icao: string, from: string, to: string): Promise<NbmRun[]> {
  const out: NbmRun[] = [];
  for (const month of monthsBetween(from, to)) {
    const end = monthEnd(month);
    const rows = await cachedJson(
      `weather/iem/nbs/${icao}-${month.slice(0, 7)}`,
      async () => {
        await limit();
        const csv = await getText(
          `${IEM}/cgi-bin/request/mos.py?station=${icao}&model=NBS&sts=${month}T00:00Z&ets=${addDays(end, 1)}T00:00Z&format=csv`,
        );
        const lines = csv.trim().split('\n');
        const head = lines[0]!.split(',');
        const col = (k: string) => head.indexOf(k);
        const [ri, fi, ti, xi, si] = ['runtime', 'ftime', 'tmp', 'txn', 'xnd'].map(col) as [number, number, number, number, number];
        return lines.slice(1).map((l) => {
          const c = l.split(',');
          return [utc(c[ri]!), utc(c[fi]!), num(c[ti]), num(c[xi]), num(c[si])] as const;
        });
      },
      () => end < addDays(isoDate(Date.now()), -2),
    );
    let cur: NbmRun | undefined;
    for (const [run, t, tmp, txn, xnd] of rows) {
      if (cur?.run !== run) out.push((cur = { run, rows: [] }));
      cur.rows.push({ t, tmp, txn, xnd });
    }
  }
  return out.sort((a, b) => a.run - b.run);
}

const HOUR = 3_600_000;
// NBM text bulletins post about an hour after the run time.
const NBM_LAG = 2 * HOUR;

/**
 * Daily max over [from, to) from the latest run out by `t`: its `txn` max (valid at the 00Z that closes the local
 * afternoon) and its 3-hourly temps after `t`. `spread` is that `txn`'s `xnd`.
 */
export function nbmMax(runs: readonly NbmRun[], from: number, to: number, t: number): { x: number; spread: number | null } | null {
  let lo = 0;
  let hi = runs.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (runs[m]!.run + NBM_LAG <= t) lo = m + 1;
    else hi = m;
  }
  const run = runs[lo - 1];
  if (!run || t - run.run > 36 * HOUR) return null;
  let x: number | null = null;
  let spread: number | null = null;
  for (const r of run.rows) {
    if (r.txn != null && r.t > from + 12 * HOUR && r.t <= to + 12 * HOUR && new Date(r.t).getUTCHours() === 0) {
      x = Math.max(x ?? -Infinity, r.txn);
      spread = r.xnd;
    }
    if (r.tmp != null && r.t >= Math.max(from, t) && r.t < to) x = Math.max(x ?? -Infinity, r.tmp);
  }
  return x == null ? null : { x, spread };
}
