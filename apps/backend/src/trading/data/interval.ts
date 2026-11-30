import type { DataBar } from '../engine/data';

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export function intervalMs(interval: string): number {
  const m = /^(\d+)(m|h|d)$/.exec(interval.trim().toLowerCase());
  if (!m) throw new Error(`Unsupported interval "${interval}" (use e.g. 1m, 15m, 1h, 1d)`);
  return Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
}

export const isDaily = (interval: string): boolean =>
  intervalMs(interval) >= UNIT_MS.d;

export function stamp(openMs: number, interval: string): string {
  const iso = new Date(openMs).toISOString();
  return isDaily(interval) ? iso.slice(0, 10) : `${iso.slice(0, 19)}Z`;
}

export type Row = [number, number, number, number, number, number];

export const toBar = (r: Row, interval: string): DataBar => ({
  timestamp: stamp(r[0], interval),
  open: r[1],
  high: r[2],
  low: r[3],
  close: r[4],
  volume: r[5],
});

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export const USER_AGENT = 'Mozilla/5.0 (compatible; market-data-client/1.0)';

export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * One request with its body read, abandoned after `ms`. Bun's fetch can sit on a stalled connection with no error,
 * and the race (not just the abort signal) is what guarantees the body read gives up too.
 */
export async function fetchText(url: string, init: RequestInit = {}, ms = REQUEST_TIMEOUT_MS): Promise<{ res: Response; text: string }> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expire = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      reject(new TimeoutError(`${init.method ?? 'GET'} ${url} timed out after ${ms / 1000}s`));
    }, ms);
  });
  const get = async () => {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    return { res, text: await res.text() };
  };
  try {
    return await Promise.race([get(), expire]);
  } finally {
    clearTimeout(timer);
  }
}

export class TimeoutError extends Error {}

export async function requestOk(url: string, init: RequestInit, attempts: number): Promise<{ res: Response; text: string }> {
  for (let attempt = 0; ; attempt++) {
    let out: { res: Response; text: string };
    try {
      out = await fetchText(url, init);
    } catch (err) {
      if (!(err instanceof TimeoutError) || attempt >= attempts) throw err;
      await sleep(Math.min(60_000, 1000 * 2 ** attempt));
      continue;
    }
    const { res, text } = out;
    if (res.ok) return out;
    const retryable = res.status === 429 || res.status === 418 || res.status >= 500;
    if (!retryable || attempt >= attempts) throw new Error(`${init.method ?? 'GET'} ${url} -> ${res.status}: ${text.slice(0, 300)}`);
    const after = Number(res.headers.get('retry-after'));
    await sleep(after > 0 ? after * 1000 : Math.min(60_000, 1000 * 2 ** attempt));
  }
}

const getOk = (url: string, headers: Record<string, string>, attempts: number) =>
  requestOk(url, { headers: { 'user-agent': USER_AGENT, ...headers } }, attempts);

export async function getJson<T>(
  url: string,
  headers: Record<string, string> = {},
  onResponse?: (res: Response) => Promise<void> | void,
): Promise<T> {
  const { res, text } = await getOk(url, { accept: 'application/json', ...headers }, 5);
  await onResponse?.(res);
  return JSON.parse(text) as T;
}

export async function getText(url: string, headers: Record<string, string> = {}): Promise<string> {
  return (await getOk(url, headers, 8)).text;
}

/** `getText` parsed as JSON, retrying bodies that aren't JSON: some APIs answer 200 with an HTML error page. */
export async function getJsonText<T>(url: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const text = await getText(url, { accept: 'application/json' });
    try {
      return JSON.parse(text) as T;
    } catch {
      if (attempt >= 4) throw new Error(`GET ${url} -> non-JSON body: ${text.slice(0, 300)}`);
      await sleep(2000 * 2 ** attempt);
    }
  }
}
