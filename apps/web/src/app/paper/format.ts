export interface PaperStat {
  domain: string;
  strategy: string;
  day: string;
  since: string;
  trades: number;
  nav: number | null;
  totalReturn: number | null;
  /** ROI on stake; missing until the backend that reports it is deployed. */
  roi?: number | null;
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

export const show = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

/** The first few params on one line, for the overview table. */
export function summary(params: Record<string, unknown>, max = 4): string {
  const entries = Object.entries(params);
  const head = entries.slice(0, max).map(([k, v]) => `${k}=${show(v)}`);
  return head.join(' ') + (entries.length > max ? ` +${entries.length - max}` : '');
}

const PROD_BACKEND_URL = 'https://backend.carpinito.id';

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

export const isStaked = (domain: string) => domain === 'weather' || domain === 'updown';

// Staked rows without a NAV carry ROI on stake in totalReturn.
export const navReturn = (s: PaperStat) => (isStaked(s.domain) && s.nav == null ? null : s.totalReturn);
export const stakeRoi = (s: PaperStat) => s.roi ?? (s.nav == null ? s.totalReturn : null);
export const drawdown = (s: PaperStat) => (isStaked(s.domain) ? usd(s.maxDrawdown) : pct(s.maxDrawdown));
