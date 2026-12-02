import Link from 'next/link';
import { href, key, load, pct, summary, tone, usd, type PaperPosition, type PaperStat, type PaperStrategy } from './format';
import { Spark, Status } from './shared';

export const dynamic = 'force-dynamic';

interface PaperMonitor {
  capital: number;
  latest: PaperStat[];
  history: PaperStat[];
  positions: PaperPosition[];
  /** Missing until the backend that records the catalog has run once. */
  strategies?: PaperStrategy[];
}

export default async function PaperPage() {
  const data = await load<PaperMonitor>('/paper');
  if (typeof data === 'string') {
    return <main className="min-h-screen bg-black p-6 font-mono text-red-400">{data}</main>;
  }
  const curves = new Map<string, number[]>();
  for (const s of data.history) if (s.totalReturn != null) curves.set(key(s), [...(curves.get(key(s)) ?? []), s.totalReturn]);
  const held = new Map<string, PaperPosition[]>();
  for (const p of data.positions) held.set(key(p), [...(held.get(key(p)) ?? []), p]);
  const info = new Map((data.strategies ?? []).map((s) => [key(s), s]));
  const ran = new Set(data.latest.map(key));
  const idle = (data.strategies ?? []).filter((s) => !ran.has(key(s)));
  const asOf = data.latest.reduce((d, s) => (s.day > d ? s.day : d), '');

  return (
    <main className="min-h-screen bg-black p-6 font-mono text-sm text-gray-200">
      <h1 className="text-lg text-green-400">Paper books</h1>
      <p className="mb-4 text-gray-500">
        Crypto books on ${data.capital.toLocaleString()} each; staked books (weather, up/down) show ROI on stake{asOf && `, as of ${asOf}`}. Returns are since each book&apos;s start. Click a strategy for its params, positions, history and trades.
      </p>
      {data.latest.length === 0 ? (
        <p className="text-gray-500">No paper runs recorded yet.</p>
      ) : (
        <table className="w-full border-collapse">
          <thead className="text-left text-gray-500">
            <tr className="border-b border-gray-800">
              <th className="py-2 pr-4">Market</th>
              <th className="pr-4">Strategy</th>
              <th className="pr-4">Status</th>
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
            {data.latest.map((s) => {
              const i = info.get(key(s));
              return (
                <tr key={key(s)} className="border-b border-gray-900 align-top hover:bg-gray-950">
                  <td className="py-2 pr-4 text-gray-400">{s.domain}</td>
                  <td className="pr-4">
                    <Link href={href(s)} className="underline decoration-gray-700 hover:text-green-400">
                      {s.strategy}
                    </Link>
                    {i && <div className="max-w-md truncate text-xs text-gray-600">{summary(i.params)}</div>}
                  </td>
                  <td className="pr-4 whitespace-nowrap">{i ? (i.enabled ? <span className="text-green-400">on</span> : <span className="text-yellow-500">off</span>) : <span className="text-gray-600">–</span>}</td>
                  <td className="pr-4 text-right tabular-nums">{usd(s.nav)}</td>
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
              );
            })}
          </tbody>
        </table>
      )}
      {idle.length > 0 && (
        <>
          <h2 className="mt-8 mb-2 text-gray-400">Not running</h2>
          <table className="w-full border-collapse">
            <tbody>
              {idle.map((s) => (
                <tr key={key(s)} className="border-b border-gray-900 align-top">
                  <td className="py-2 pr-4 text-gray-400">{s.domain}</td>
                  <td className="pr-4">
                    <Link href={href(s)} className="underline decoration-gray-700 hover:text-green-400">
                      {s.strategy}
                    </Link>
                  </td>
                  <td className="pr-4">
                    <Status info={s} />
                  </td>
                  <td className="text-xs text-gray-600">{summary(s.params)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </main>
  );
}
