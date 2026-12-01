import { queryObjects } from '../../database/client';
import type { OpenInterest } from '../engine/run';
import { getStore, type KvStore } from './store';
import { fetchText } from './interval';

/**
 * Recorded Hyperliquid open interest (coins) from D1's `hl_perp_ctx`. The CLI upper-cases assets and some
 * Hyperliquid coins aren't (`kPEPE`), hence NOCASE.
 */
type Rows = (query: string, params: unknown[]) => Promise<{ t: number; oi: number }[]>;

export const recordedOpenInterest =
  (all: Rows) =>
  async (asset: string, startMs: number, endMs: number): Promise<OpenInterest> => {
    const coin = asset.replace(/-USDC?$/i, '');
    const rows = await all(
      'SELECT t, open_interest AS oi FROM hl_perp_ctx WHERE coin = ? COLLATE NOCASE AND t >= ? AND t < ? ORDER BY t',
      [coin, startMs, endMs],
    );
    return rows.map((r) => [r.t, r.oi] as const);
  };

export const fetchRecordedOpenInterest = recordedOpenInterest(queryObjects);

const DAY = 86_400_000;
const H = 3_600_000;
const ARCHIVE = 'https://api.0xarchive.io/v1/hyperliquid/openinterest';

/** One page of `GET /openinterest/{symbol}`: rows of `{timestamp, open_interest}` and `meta.next_cursor`. */
export type ArchivePage = (url: string) => Promise<{ status: number; body: string }>;

const archivePage: ArchivePage = async (url) => {
  const key = process.env['0XARCHIVE_API_KEY'] ?? process.env.OXARCHIVE_API_KEY;
  if (!key) throw new Error('0XARCHIVE_API_KEY is not set (apps/backend/.env)');
  const { res, text } = await fetchText(url, { headers: { 'X-API-Key': key, '0xArchive-Version': '2026-10-01' } });
  return { status: res.status, body: text };
};

export interface ArchiveOptions {
  page?: ArchivePage;
  store?: KvStore;
  now?: () => number;
  /** How far back the key's plan reaches; the free plan serves only the most recent 30 days. */
  depthDays?: number;
}

/**
 * Hyperliquid open interest from 0xArchive, hourly, cached a UTC day at a time so every pull, even the free plan's
 * last 30 days, adds to the history. Values are hourly means of Hyperliquid's own `openInterest`, the field the
 * recorder stores. Days the plan can't reach come back empty, not as an error. The API stamps a row at its hour's
 * start; it is returned at the hour's end, when the mean is known (the cache keeps the API's stamps).
 */
export function fetchArchivedOpenInterest(options: ArchiveOptions = {}) {
  const page = options.page ?? archivePage;
  const now = options.now ?? Date.now;
  const depthDays = options.depthDays ?? Number(process.env.OXARCHIVE_DEPTH_DAYS ?? 30);
  return async (asset: string, startMs: number, endMs: number): Promise<OpenInterest> => {
    const store = options.store ?? getStore();
    const coin = asset.replace(/-USDC?$/i, '');
    const today = Math.floor(now() / DAY) * DAY;
    // The plan's window is rolling, so its first day is partial; start at the first whole day.
    const reach = today - (depthDays - 1) * DAY;
    const key = (day: number) => `oi/0xarchive/${coin}/1h/${new Date(day).toISOString().slice(0, 10)}`;
    const out: [number, number][] = [];
    let missing: number[] = [];
    const flush = async () => {
      const days = missing.filter((d) => d >= reach);
      missing = [];
      // Free plans cap one request's span at 30 days.
      for (let i = 0; i < days.length; i += 30) {
        const chunk = days.slice(i, i + 30);
        const rows = await fetchRange(page, coin, chunk[0]!, chunk[chunk.length - 1]! + DAY);
        for (const day of chunk) {
          const dayRows = rows.filter(([t]) => t >= day && t < day + DAY);
          if (day < today && dayRows.length) await store.put(key(day), JSON.stringify(dayRows));
          out.push(...dayRows);
        }
      }
    };
    for (let day = Math.floor((startMs - H) / DAY) * DAY; day < endMs; day += DAY) {
      const hit = await store.get(key(day));
      if (hit) {
        await flush();
        out.push(...(JSON.parse(hit) as [number, number][]));
      } else missing.push(day);
    }
    await flush();
    return out
      .map(([t, v]): [number, number] => [t + H, v])
      .filter(([t]) => t >= startMs && t < endMs)
      .sort((a, b) => a[0] - b[0]);
  };
}

async function fetchRange(page: ArchivePage, coin: string, startMs: number, endMs: number): Promise<[number, number][]> {
  const rows: [number, number][] = [];
  let cursor: string | undefined;
  do {
    const q = new URLSearchParams({ start: String(startMs), end: String(endMs), interval: '1h', limit: '1000' });
    if (cursor) q.set('cursor', cursor);
    const { status, body } = await page(`${ARCHIVE}/${encodeURIComponent(coin)}?${q}`);
    if (status === 400 && body.includes('range_before_coverage')) return rows;
    if (status !== 200) throw new Error(`0xArchive ${coin} ${status}: ${body.slice(0, 200)}`);
    const json = JSON.parse(body) as {
      data: { timestamp: string; open_interest: string }[];
      meta: { next_cursor?: string };
    };
    for (const r of json.data) rows.push([Date.parse(r.timestamp), Number(r.open_interest)]);
    cursor = json.meta.next_cursor;
  } while (cursor);
  return rows;
}

const COINALYZE = 'https://api.coinalyze.net/v1';

/** One GET against the Coinalyze API, path and query included. */
export type CoinalyzeGet = (path: string) => Promise<{ status: number; body: string; retryAfter?: number }>;

let nextCallAt = 0;
const coinalyzeGet: CoinalyzeGet = async (path) => {
  const key = process.env.COINALYZE_API_KEY;
  if (!key) throw new Error('COINALYZE_API_KEY is not set (apps/backend/.env)');
  // 40 calls a minute per key, and every symbol in a request counts as one.
  const wait = nextCallAt - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  nextCallAt = Date.now() + 1_600;
  const { res, text } = await fetchText(`${COINALYZE}${path}`, { headers: { api_key: key } });
  return { status: res.status, body: text, retryAfter: Number(res.headers.get('retry-after')) || undefined };
};

async function getJson<T>(get: CoinalyzeGet, path: string): Promise<T> {
  for (;;) {
    const { status, body, retryAfter } = await get(path);
    if (status === 429) {
      await new Promise((r) => setTimeout(r, (retryAfter ?? 10) * 1000));
      continue;
    }
    if (status !== 200) throw new Error(`Coinalyze ${path.split('?')[0]} ${status}: ${body.slice(0, 200)}`);
    return JSON.parse(body) as T;
  }
}

interface CoinalyzeMarket {
  symbol: string;
  exchange: string;
  symbol_on_exchange: string;
  base_asset: string;
  is_perpetual: boolean;
  oi_lq_vol_denominated_in: string;
}

/** Hyperliquid coin → Coinalyze symbol, for perps whose open interest is quoted in coins like the recorder's. */
async function hyperliquidSymbols(get: CoinalyzeGet): Promise<Map<string, string>> {
  const exchanges = await getJson<{ name: string; code: string }[]>(get, '/exchanges');
  const code = exchanges.find((e) => /hyperliquid/i.test(e.name))?.code;
  if (!code) throw new Error('Coinalyze lists no Hyperliquid exchange');
  const markets = await getJson<CoinalyzeMarket[]>(get, '/future-markets');
  const out = new Map<string, string>();
  for (const m of markets)
    if (m.exchange === code && m.is_perpetual && m.oi_lq_vol_denominated_in === 'BASE_ASSET')
      out.set(m.symbol_on_exchange.toUpperCase(), m.symbol);
  return out;
}

export interface CoinalyzeOptions {
  get?: CoinalyzeGet;
  store?: KvStore;
  now?: () => number;
  /** Serve cached days only; backtests use this so they don't need a key. */
  cacheOnly?: boolean;
}

/**
 * Hyperliquid open interest from Coinalyze, hourly, cached a UTC day at a time like {@link fetchArchivedOpenInterest}.
 * Coinalyze keeps a rolling window of intraday bars (about 110 days of hours as of 2026-12), so this only helps if pulled regularly.
 * Values are the hour's close, stamped at the hour's end so a bar never sees the hour it closes on.
 */
export function fetchCoinalyzeOpenInterest(options: CoinalyzeOptions = {}) {
  const get = options.get ?? coinalyzeGet;
  const now = options.now ?? Date.now;
  let symbols: Promise<Map<string, string>> | undefined;
  return async (asset: string, startMs: number, endMs: number): Promise<OpenInterest> => {
    const store = options.store ?? getStore();
    const coin = asset.replace(/-USDC?$/i, '');
    const today = Math.floor(now() / DAY) * DAY;
    const key = (day: number) => `oi/coinalyze/${coin}/1h/${new Date(day).toISOString().slice(0, 10)}`;
    const out: [number, number][] = [];
    const missing: number[] = [];
    for (let day = Math.floor(startMs / DAY) * DAY; day < endMs; day += DAY) {
      const hit = await store.get(key(day));
      if (hit) out.push(...(JSON.parse(hit) as [number, number][]));
      else missing.push(day);
    }
    if (missing.length && !options.cacheOnly) {
      symbols ??= hyperliquidSymbols(get);
      const symbol = (await symbols).get(coin.toUpperCase());
      // Chunks keep each response under the ~2000 bars Coinalyze returns at once.
      for (let i = 0; symbol && i < missing.length; i += 60) {
        const chunk = missing.slice(i, i + 60);
        const from = chunk[0]! / 1000;
        const to = Math.min(chunk[chunk.length - 1]! + DAY, today) / 1000 - 1;
        const q = new URLSearchParams({ symbols: symbol, interval: '1hour', from: String(from), to: String(to) });
        const [res] = await getJson<{ history: { t: number; c: number }[] }[]>(get, `/open-interest-history?${q}`);
        const rows = (res?.history ?? []).map((b) => [b.t * 1000 + H, b.c] as [number, number]);
        for (const day of chunk) {
          const dayRows = rows.filter(([t]) => t > day && t <= day + DAY);
          if (day + DAY <= today && dayRows.length === 24) await store.put(key(day), JSON.stringify(dayRows));
          out.push(...dayRows);
        }
      }
    }
    return out.filter(([t]) => t >= startMs && t < endMs).sort((a, b) => a[0] - b[0]);
  };
}

type OpenInterestSource = (asset: string, startMs: number, endMs: number) => Promise<OpenInterest>;

/** `primary`, with any UTC day it has no rows for filled from `fallback`. */
export function withFallback(primary: OpenInterestSource, fallback: OpenInterestSource): OpenInterestSource {
  return async (asset, startMs, endMs) => {
    const [a, b] = await Promise.all([primary(asset, startMs, endMs), fallback(asset, startMs, endMs)]);
    const covered = new Set(a.map(([t]) => Math.floor(t / DAY)));
    return [...a, ...b.filter(([t]) => !covered.has(Math.floor(t / DAY)))].sort((x, y) => x[0] - y[0]);
  };
}
