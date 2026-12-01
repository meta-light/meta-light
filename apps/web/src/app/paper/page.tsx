export const dynamic = 'force-dynamic';

interface PaperStat {
  domain: string;
  strategy: string;
  day: string;
  since: string;
  trades: number;
  nav: number | null;
  totalReturn: number | null;
  holdReturn: number | null;
  maxDrawdown: number | null;
  sharpe: number | null;
}

interface PaperMonitor {
  capital: number;
  latest: PaperStat[];
  history: PaperStat[];
  positions: { domain: string; strategy: string; asset: string; weight: number; day: string }[];
}

const pct = (x: number | null) => (x == null ? '–' : `${(x * 100).toFixed(2)}%`);
const key = (s: { domain: string; strategy: string }) => `${s.domain}:${s.strategy}`;
const tone = (x: number | null) => (x == null || x === 0 ? '' : x > 0 ? 'text-green-400' : 'text-red-400');

function Spark({ points }: { points: number[] }) {
  if (points.length < 2) return null;
  const lo = Math.min(0, ...points);
  const hi = Math.max(0, ...points);
  const span = hi - lo || 1;
  const xy = points.map((p, i) => `${(i / (points.length - 1)) * 120},${30 - ((p - lo) / span) * 30}`).join(' ');
  const zero = 30 - ((0 - lo) / span) * 30;
  return (
    <svg width={120} height={30} className="overflow-visible">
      <line x1={0} x2={120} y1={zero} y2={zero} className="stroke-gray-700" />
      <polyline points={xy} fill="none" className={points.at(-1)! >= 0 ? 'stroke-green-400' : 'stroke-red-400'} strokeWidth={1.5} />
    </svg>
  );
}

const PROD_BACKEND_URL = 'https://meta-light-backend.nick-8d3.workers.dev';

async function load(): Promise<PaperMonitor | string> {
  const base = process.env.BACKEND_URL || PROD_BACKEND_URL;
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/paper`, { cache: 'no-store' });
    if (!res.ok) return `Backend answered ${res.status}.`;
    return (await res.json()) as PaperMonitor;
  } catch (e) {
    return `Could not reach the backend: ${(e as Error).message}`;
  }
}

export default async function PaperPage() {
  const data = await load();
  if (typeof data === 'string') {
    return <main className="min-h-screen bg-black p-6 font-mono text-red-400">{data}</main>;
  }
  const curves = new Map<string, number[]>();
  for (const s of data.history) if (s.totalReturn != null) curves.set(key(s), [...(curves.get(key(s)) ?? []), s.totalReturn]);
  const held = new Map<string, PaperMonitor['positions']>();
  for (const p of data.positions) held.set(key(p), [...(held.get(key(p)) ?? []), p]);
  const asOf = data.latest.reduce((d, s) => (s.day > d ? s.day : d), '');

  return (
    <main className="min-h-screen bg-black p-6 font-mono text-sm text-gray-200">
      <h1 className="text-lg text-green-400">Paper books</h1>
      <p className="mb-4 text-gray-500">
        Crypto books on ${data.capital.toLocaleString()} each; staked books (weather, up/down) show ROI on stake{asOf && `, as of ${asOf}`}. Returns are since each book&apos;s start.
      </p>
      {data.latest.length === 0 ? (
        <p className="text-gray-500">No paper runs recorded yet.</p>
      ) : (
        <table className="w-full border-collapse">
          <thead className="text-left text-gray-500">
            <tr className="border-b border-gray-800">
              <th className="py-2 pr-4">Market</th>
              <th className="pr-4">Strategy</th>
              <th className="pr-4 text-right">NAV</th>
              <th className="pr-4 text-right">Return</th>
              <th className="pr-4 text-right">Hold</th>
              <th className="pr-4 text-right">Max DD</th>
              <th className="pr-4 text-right">Sharpe</th>
              <th className="pr-4 text-right">Trades</th>
              <th className="pr-4">Since start</th>
              <th>Positions</th>
            </tr>
          </thead>
          <tbody>
            {data.latest.map((s) => (
              <tr key={key(s)} className="border-b border-gray-900 align-top">
                <td className="py-2 pr-4 text-gray-400">{s.domain}</td>
                <td className="pr-4">{s.strategy}</td>
                <td className="pr-4 text-right tabular-nums">{s.nav == null ? '–' : `$${Math.round(s.nav).toLocaleString()}`}</td>
                <td className={`pr-4 text-right tabular-nums ${tone(s.totalReturn)}`}>{pct(s.totalReturn)}</td>
                <td className={`pr-4 text-right tabular-nums ${tone(s.holdReturn)}`}>{pct(s.holdReturn)}</td>
                <td className="pr-4 text-right tabular-nums">{pct(s.maxDrawdown)}</td>
                <td className="pr-4 text-right tabular-nums">{s.sharpe?.toFixed(2) ?? '–'}</td>
                <td className="pr-4 text-right tabular-nums">{s.trades}</td>
                <td className="pr-4 py-1">
                  <Spark points={curves.get(key(s)) ?? []} />
                </td>
                <td className="text-gray-400">
                  {(held.get(key(s)) ?? []).map((p) => (
                    <span key={p.asset} className={`mr-3 whitespace-nowrap ${tone(p.weight)}`}>
                      {p.asset} {pct(p.weight)}
                    </span>
                  ))}
                  {!held.has(key(s)) && <span className="text-gray-600">flat</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
