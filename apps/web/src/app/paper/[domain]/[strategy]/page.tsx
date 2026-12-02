import Link from 'next/link';
import { load, pct, show, Spark, Status, tone, usd, type PaperPosition, type PaperStat, type PaperStrategy } from '../../shared';

export const dynamic = 'force-dynamic';

interface PaperTrade {
  t: string;
  instrument: string;
  side: string;
  quantity: number;
  price: number;
  fee: number;
  pnl: number | null;
}

interface PaperDetail {
  capital: number;
  domain: string;
  strategy: string;
  info: PaperStrategy | null;
  history: PaperStat[];
  scopes: (PaperStat & { scope: string })[];
  positions: PaperPosition[];
  trades: PaperTrade[];
}

function Card({ label, value, className = '' }: { label: string; value: string; className?: string }) {
  return (
    <div className="border border-gray-800 px-4 py-3">
      <div className="text-xs text-gray-500">{label}</div>
      <div className={`text-lg tabular-nums ${className}`}>{value}</div>
    </div>
  );
}

const th = 'pr-4 py-2 font-normal';

export default async function StrategyPage({ params }: { params: Promise<{ domain: string; strategy: string }> }) {
  const { domain, strategy } = await params;
  const data = await load<PaperDetail>(`/paper/${domain}/${strategy}`);
  const back = (
    <Link href="/paper" className="text-gray-500 hover:text-green-400">
      ← Paper books
    </Link>
  );
  if (typeof data === 'string') {
    return (
      <main className="min-h-screen bg-black p-6 font-mono text-sm">
        {back}
        <p className="mt-4 text-red-400">{data}</p>
      </main>
    );
  }
  const last = data.history.at(-1);
  const staked = data.domain !== 'crypto';
  const settled = data.trades.filter((t) => t.pnl != null);
  const pnl = settled.reduce((a, t) => a + t.pnl!, 0);
  const settings = Object.entries(data.info?.params ?? {});

  return (
    <main className="min-h-screen bg-black p-6 font-mono text-sm text-gray-200">
      {back}
      <h1 className="mt-3 text-lg text-green-400">
        {data.strategy} <span className="text-gray-500">· {data.domain}</span>
      </h1>
      <p className="mb-6">
        <Status info={data.info} />
        {last && <span className="ml-4 text-gray-500">since {last.since}, last run {last.day}</span>}
      </p>

      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-6">
        {staked ? <Card label="Settled P&L" value={settled.length ? `$${pnl.toFixed(2)}` : '–'} className={tone(pnl)} /> : <Card label="NAV" value={usd(last?.nav)} />}
        <Card label={staked ? 'ROI on stake' : 'Return'} value={pct(last?.totalReturn)} className={tone(last?.totalReturn)} />
        {!staked && <Card label="Buy & hold" value={pct(last?.holdReturn)} className={tone(last?.holdReturn)} />}
        <Card label="Max drawdown" value={pct(last?.maxDrawdown)} />
        <Card label="Sharpe" value={last?.sharpe?.toFixed(2) ?? '–'} />
        <Card label="Trades" value={String(last?.trades ?? 0)} />
      </div>

      {data.history.length > 1 && (
        <section className="mb-8">
          <h2 className="mb-2 text-gray-400">{staked ? 'ROI' : 'Return'} since start</h2>
          <Spark points={data.history.map((s) => s.totalReturn ?? 0)} width={720} height={140} />
        </section>
      )}

      <div className="grid gap-8 lg:grid-cols-2">
        <section>
          <h2 className="mb-2 text-gray-400">Params</h2>
          {settings.length === 0 ? (
            <p className="text-gray-600">Not recorded yet; they appear after the next paper run.</p>
          ) : (
            <table className="border-collapse">
              <tbody>
                {settings.map(([k, v]) => (
                  <tr key={k} className="border-b border-gray-900 align-top">
                    <td className="py-1 pr-6 text-gray-500">{k}</td>
                    <td className="break-all">{show(v)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section>
          <h2 className="mb-2 text-gray-400">Positions</h2>
          {data.positions.length === 0 ? (
            <p className="text-gray-600">Flat.</p>
          ) : (
            <table className="border-collapse">
              <tbody>
                {data.positions.map((p) => (
                  <tr key={p.asset} className="border-b border-gray-900">
                    <td className="py-1 pr-6">{p.asset}</td>
                    <td className={`pr-6 text-right tabular-nums ${tone(p.weight)}`}>{pct(p.weight)}</td>
                    <td className="text-gray-500">{p.day}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>

      {data.scopes.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-2 text-gray-400">By venue and city</h2>
          <table className="border-collapse">
            <thead className="text-left text-gray-500">
              <tr className="border-b border-gray-800">
                <th className={th}>Scope</th>
                <th className={`${th} text-right`}>Trades</th>
                <th className={`${th} text-right`}>ROI</th>
                <th className={`${th} text-right`}>Max DD</th>
              </tr>
            </thead>
            <tbody>
              {data.scopes.map((s) => (
                <tr key={s.scope} className="border-b border-gray-900">
                  <td className="py-1 pr-4">{s.scope}</td>
                  <td className="pr-4 text-right tabular-nums">{s.trades}</td>
                  <td className={`pr-4 text-right tabular-nums ${tone(s.totalReturn)}`}>{pct(s.totalReturn)}</td>
                  <td className="pr-4 text-right tabular-nums">{pct(s.maxDrawdown)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="mt-8">
        <h2 className="mb-2 text-gray-400">Daily history</h2>
        {data.history.length === 0 ? (
          <p className="text-gray-600">No runs recorded.</p>
        ) : (
          <table className="border-collapse">
            <thead className="text-left text-gray-500">
              <tr className="border-b border-gray-800">
                <th className={th}>Day</th>
                {!staked && <th className={`${th} text-right`}>NAV</th>}
                <th className={`${th} text-right`}>{staked ? 'ROI' : 'Return'}</th>
                {!staked && <th className={`${th} text-right`}>Hold</th>}
                <th className={`${th} text-right`}>Max DD</th>
                <th className={`${th} text-right`}>Sharpe</th>
                <th className={`${th} text-right`}>Trades</th>
              </tr>
            </thead>
            <tbody>
              {[...data.history].reverse().map((s) => (
                <tr key={s.day} className="border-b border-gray-900">
                  <td className="py-1 pr-4">{s.day}</td>
                  {!staked && <td className="pr-4 text-right tabular-nums">{usd(s.nav)}</td>}
                  <td className={`pr-4 text-right tabular-nums ${tone(s.totalReturn)}`}>{pct(s.totalReturn)}</td>
                  {!staked && <td className={`pr-4 text-right tabular-nums ${tone(s.holdReturn)}`}>{pct(s.holdReturn)}</td>}
                  <td className="pr-4 text-right tabular-nums">{pct(s.maxDrawdown)}</td>
                  <td className="pr-4 text-right tabular-nums">{s.sharpe?.toFixed(2) ?? '–'}</td>
                  <td className="pr-4 text-right tabular-nums">{s.trades}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="mt-8">
        <h2 className="mb-2 text-gray-400">{staked ? 'Trades' : 'Fills'} (newest first)</h2>
        {data.trades.length === 0 ? (
          <p className="text-gray-600">None recorded yet.</p>
        ) : (
          <table className="border-collapse">
            <thead className="text-left text-gray-500">
              <tr className="border-b border-gray-800">
                <th className={th}>Time</th>
                <th className={th}>Instrument</th>
                <th className={th}>Side</th>
                <th className={`${th} text-right`}>Qty</th>
                <th className={`${th} text-right`}>Price</th>
                <th className={`${th} text-right`}>Fee</th>
                {staked && <th className={`${th} text-right`}>P&amp;L</th>}
              </tr>
            </thead>
            <tbody>
              {data.trades.map((t, i) => (
                <tr key={i} className="border-b border-gray-900">
                  <td className="py-1 pr-4 text-gray-400">{t.t.replace('T', ' ').replace(/\.\d+Z$|Z$/, '')}</td>
                  <td className="pr-4">{t.instrument}</td>
                  <td className={`pr-4 ${t.side === 'sell' || t.side === 'no' ? 'text-red-400' : 'text-green-400'}`}>{t.side}</td>
                  <td className="pr-4 text-right tabular-nums">{+t.quantity.toFixed(6)}</td>
                  <td className="pr-4 text-right tabular-nums">{+t.price.toFixed(4)}</td>
                  <td className="pr-4 text-right tabular-nums">{t.fee.toFixed(2)}</td>
                  {staked && <td className={`pr-4 text-right tabular-nums ${tone(t.pnl)}`}>{t.pnl == null ? '–' : t.pnl.toFixed(2)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
