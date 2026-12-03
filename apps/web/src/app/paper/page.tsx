import Link from 'next/link';
import { drawdown, href, isStaked, key, load, navReturn, pct, stakeRoi, summary, tone, usd, type PaperPosition, type PaperStat, type PaperStrategy } from './format';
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

const MARKETS: Record<string, string> = { crypto: 'Crypto', weather: 'Weather', updown: 'Up/Down', p0: 'P0 loops' };
const marketName = (domain: string) => MARKETS[domain] ?? domain;

const cell = 'px-3 py-2.5';
const num = `${cell} text-right tabular-nums`;

function Dot({ info }: { info: PaperStrategy | undefined }) {
  const color = !info ? 'bg-gray-700' : info.enabled ? 'bg-green-400' : 'bg-yellow-500';
  const label = !info ? 'status unknown' : info.enabled ? 'on' : `off${info.note ? `: ${info.note}` : ''}`;
  return <span className={`mr-2 inline-block h-1.5 w-1.5 shrink-0 rounded-full ${color}`} title={label} aria-label={label} />;
}

function Book({ s, info, curve, staked }: { s: PaperStat; info: PaperStrategy | undefined; curve: number[]; staked: boolean }) {
  const ret = navReturn(s);
  return (
    <tr className="border-t border-gray-900 hover:bg-gray-950">
      <td className={cell}>
        <div className="flex items-center">
          <Dot info={info} />
          <Link href={href(s)} className="whitespace-nowrap hover:text-green-400">
            {s.strategy}
          </Link>
        </div>
        {info && <div className="mt-0.5 max-w-xs truncate pl-3.5 text-xs text-gray-600">{summary(info.params, 3)}</div>}
      </td>
      <td className={num}>{usd(s.nav)}</td>
      <td className={`${num} ${tone(ret)}`}>{pct(ret)}</td>
      <td className={`${num} text-gray-500`}>{pct(staked ? stakeRoi(s) : s.holdReturn)}</td>
      <td className={num}>{drawdown(s)}</td>
      <td className={num}>{s.sharpe?.toFixed(2) ?? '–'}</td>
      <td className={num}>{s.trades}</td>
      <td className={`${cell} w-32`}>
        <Spark points={curve} width={112} height={24} />
      </td>
    </tr>
  );
}

function Market({ domain, books, info, curves }: { domain: string; books: PaperStat[]; info: Map<string, PaperStrategy>; curves: Map<string, number[]> }) {
  const staked = isStaked(domain);
  const th = 'px-3 py-2 font-normal';
  return (
    <section className="mt-10">
      <h2 className="mb-2 flex items-baseline gap-3 px-3">
        <span className="text-green-400">{marketName(domain)}</span>
        <span className="text-xs text-gray-600">
          {books.length} {books.length === 1 ? 'book' : 'books'} · {staked ? 'return on NAV, ROI on stake' : domain === 'crypto' ? 'return on NAV vs buy & hold' : 'return on NAV'}
        </span>
      </h2>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse">
          <thead className="text-xs text-gray-500">
            <tr>
              <th className={`${th} text-left`}>Strategy</th>
              <th className={`${th} text-right`}>NAV</th>
              <th className={`${th} text-right`}>Return</th>
              <th className={`${th} text-right`}>{staked ? 'ROI' : 'Hold'}</th>
              <th className={`${th} text-right`}>Max DD</th>
              <th className={`${th} text-right`}>Sharpe</th>
              <th className={`${th} text-right`}>Trades</th>
              <th className={`${th} text-left`}>Since start</th>
            </tr>
          </thead>
          <tbody>
            {books.map((s) => (
              <Book key={key(s)} s={s} info={info.get(key(s))} curve={curves.get(key(s)) ?? []} staked={staked} />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Idle({ title, idle }: { title: string; idle: PaperStrategy[] }) {
  return (
    <section className="mt-12">
      <h2 className="mb-2 px-3 text-gray-400">{title}</h2>
      <ul>
        {idle.map((s) => (
          <li key={key(s)} className="flex flex-wrap items-baseline gap-x-3 border-t border-gray-900 px-3 py-2">
            <span className="w-16 text-xs text-gray-600">{marketName(s.domain)}</span>
            <Link href={href(s)} className="whitespace-nowrap hover:text-green-400">
              {s.strategy}
            </Link>
            <span className="text-xs">
              <Status info={s} />
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default async function PaperPage() {
  const data = await load<PaperMonitor>('/paper');
  if (typeof data === 'string') {
    return <main className="min-h-screen bg-black p-6 font-mono text-red-400">{data}</main>;
  }
  const curves = new Map<string, number[]>();
  for (const s of data.history) {
    const ret = navReturn(s);
    if (ret != null) curves.set(key(s), [...(curves.get(key(s)) ?? []), ret]);
  }
  const info = new Map((data.strategies ?? []).map((s) => [key(s), s]));
  const ran = new Set(data.latest.map(key));
  const idle = (data.strategies ?? []).filter((s) => !ran.has(key(s)));
  const waiting = idle.filter((s) => s.enabled);
  const off = idle.filter((s) => !s.enabled);
  const asOf = data.latest.reduce((d, s) => (s.day > d ? s.day : d), '');
  const markets = new Map<string, PaperStat[]>();
  for (const s of data.latest) markets.set(s.domain, [...(markets.get(s.domain) ?? []), s]);

  return (
    <main className="min-h-screen bg-black px-4 py-10 font-mono text-sm text-gray-200">
      <div className="mx-auto max-w-5xl">
        <header className="px-3">
          <h1 className="text-xl text-green-400">Paper books</h1>
          <p className="mt-2 max-w-2xl text-gray-500">
            Each book starts with ${data.capital.toLocaleString()}. Returns are since each book&apos;s start
            {asOf && `, as of ${asOf}`}. Open a strategy for its params, positions, history and trades.
          </p>
        </header>
        {markets.size === 0 ? (
          <p className="mt-10 px-3 text-gray-500">No paper runs recorded yet.</p>
        ) : (
          [...markets].map(([domain, books]) => <Market key={domain} domain={domain} books={books} info={info} curves={curves} />)
        )}
        {waiting.length > 0 && <Idle title="No results yet" idle={waiting} />}
        {off.length > 0 && <Idle title="Off" idle={off} />}
      </div>
    </main>
  );
}
