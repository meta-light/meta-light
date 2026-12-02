export interface PaperStat {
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

export interface PaperPosition {
  domain: string;
  strategy: string;
  asset: string;
  weight: number;
  day: string;
}

export interface PaperStrategy {
  domain: string;
  strategy: string;
  enabled: boolean;
  note: string | null;
  params: Record<string, unknown>;
  updatedAt: number;
}

export const pct = (x: number | null | undefined) => (x == null ? '–' : `${(x * 100).toFixed(2)}%`);
export const usd = (x: number | null | undefined) => (x == null ? '–' : `$${Math.round(x).toLocaleString()}`);
export const key = (s: { domain: string; strategy: string }) => `${s.domain}:${s.strategy}`;
export const tone = (x: number | null | undefined) => (x == null || x === 0 ? '' : x > 0 ? 'text-green-400' : 'text-red-400');
export const href = (s: { domain: string; strategy: string }) => `/paper/${encodeURIComponent(s.domain)}/${encodeURIComponent(s.strategy)}`;

export function Spark({ points, width = 120, height = 30 }: { points: number[]; width?: number; height?: number }) {
  if (points.length < 2) return null;
  const lo = Math.min(0, ...points);
  const hi = Math.max(0, ...points);
  const span = hi - lo || 1;
  const y = (p: number) => height - ((p - lo) / span) * height;
  const xy = points.map((p, i) => `${(i / (points.length - 1)) * width},${y(p)}`).join(' ');
  return (
    <svg width={width} height={height} className="overflow-visible">
      <line x1={0} x2={width} y1={y(0)} y2={y(0)} className="stroke-gray-700" />
      <polyline points={xy} fill="none" className={points.at(-1)! >= 0 ? 'stroke-green-400' : 'stroke-red-400'} strokeWidth={1.5} />
    </svg>
  );
}

export function Status({ info }: { info: PaperStrategy | undefined | null }) {
  if (!info) return <span className="text-gray-600">unknown</span>;
  return (
    <span className={info.enabled ? 'text-green-400' : 'text-yellow-500'} title={info.note ?? undefined}>
      {info.enabled ? 'on' : 'off'}
      {info.note && <span className="ml-2 text-gray-500">{info.note}</span>}
    </span>
  );
}

export const show = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

/** The first few params on one line, for the overview table. */
export function summary(params: Record<string, unknown>, max = 4): string {
  const entries = Object.entries(params);
  const head = entries.slice(0, max).map(([k, v]) => `${k}=${show(v)}`);
  return head.join(' ') + (entries.length > max ? ` +${entries.length - max}` : '');
}

const PROD_BACKEND_URL = 'https://meta-light-backend.nick-8d3.workers.dev';

export async function load<T>(path: string): Promise<T | string> {
  const base = process.env.BACKEND_URL || PROD_BACKEND_URL;
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}${path}`, { cache: 'no-store' });
    if (!res.ok) return `Backend answered ${res.status}.`;
    return (await res.json()) as T;
  } catch (e) {
    return `Could not reach the backend: ${(e as Error).message}`;
  }
}
