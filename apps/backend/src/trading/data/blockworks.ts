import { getStore, type KvStore } from './store';
import { fetchText } from './interval';
import { BW_API_KEY } from '../../env';

const BASE = 'https://api.blockworks.com/query';
const DAY = 86_400_000;
/** The API returns at most 10,000 points a request; 10 series × 900 days stays under it. */
const SPAN_DAYS = 900;
const BATCH = 10;

/** One GET against the Blockworks Data API, path and query after `/query/`. */
export type BlockworksGet = (path: string) => Promise<{ status: number; body: string }>;

const blockworksGet: BlockworksGet = async (path) => {
  const key = BW_API_KEY;
  if (!key) throw new Error('BW_API_KEY is not set (apps/backend/.env)');
  const { res, text } = await fetchText(`${BASE}/${path}`, { headers: { 'X-Blockworks-API-Key': key } });
  return { status: res.status, body: text };
};

async function getData<T>(get: BlockworksGet, path: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const { status, body } = await get(path);
    if (status === 429 && attempt < 5) {
      await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
      continue;
    }
    if (status !== 200) throw new Error(`Blockworks ${path.split('?')[0]} ${status}: ${body.slice(0, 200)}`);
    const json = JSON.parse(body) as { error: unknown; data: T };
    if (json.error) throw new Error(`Blockworks ${path.split('?')[0]}: ${JSON.stringify(json.error).slice(0, 200)}`);
    return json.data;
  }
}

export interface BlockworksOptions {
  get?: BlockworksGet;
  store?: KvStore;
  now?: () => number;
}

/**
 * Blockworks asset id per symbol, cached. Symbols aren't unique (bridged copies share them), so each takes the
 * asset with today's largest circulating market cap; a symbol reused by a later chain (LUNA) maps to the current one.
 */
export async function blockworksAssetIds(symbols: readonly string[], options: BlockworksOptions = {}): Promise<Map<string, string>> {
  const get = options.get ?? blockworksGet;
  const store = options.store ?? getStore();
  const key = (s: string) => `blockworks/asset-id/${s}`;
  const out = new Map<string, string>();
  const missing: string[] = [];
  for (const s of new Set(symbols.map((x) => x.toUpperCase()))) {
    const hit = await store.get(key(s));
    if (hit === null) missing.push(s);
    else if (hit) out.set(s, hit);
  }
  for (let i = 0; i < missing.length; i += 50) {
    const chunk = missing.slice(i, i + 50);
    const found = new Map<string, string>();
    for (let page = 1, pages = 1; page <= pages; page++) {
      const q = new URLSearchParams({
        symbolIsOneOf: chunk.join(','),
        sortBy: 'circulatingMarketcap',
        sortDirection: 'desc',
        pageSize: '100',
        page: String(page),
        selections: 'assetID,symbol,circulatingMarketcap',
      });
      const { status, body } = await get(`tabular/assets?${q}`);
      if (status !== 200) throw new Error(`Blockworks tabular/assets ${status}: ${body.slice(0, 200)}`);
      const json = JSON.parse(body) as {
        data: { assetID: string; symbol: string; circulatingMarketcap: number | null }[];
        metadata?: { totalPages?: number };
      };
      pages = json.metadata?.totalPages ?? 1;
      for (const a of json.data) {
        const s = a.symbol.toUpperCase();
        if (a.circulatingMarketcap != null && !found.has(s)) found.set(s, a.assetID);
      }
    }
    for (const s of chunk) {
      const id = found.get(s);
      await store.put(key(s), id ?? '');
      if (id) out.set(s, id);
    }
  }
  return out;
}

const monthKey = (ms: number) => new Date(ms).toISOString().slice(0, 7);
const nextMonth = (ms: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

/**
 * Daily circulating market cap per symbol, `[dayStartMs, usd]`, from `startMs` to `endMs`. A point covers the
 * day it is stamped with, so it is known only once that day has closed. Cached a calendar month per asset once
 * the month is over. Symbols Blockworks doesn't list are left out.
 */
export async function blockworksMarketCaps(
  symbols: readonly string[],
  startMs: number,
  endMs: number,
  options: BlockworksOptions = {},
): Promise<Record<string, [number, number][]>> {
  const get = options.get ?? blockworksGet;
  const store = options.store ?? getStore();
  const today = Math.floor((options.now ?? Date.now)() / DAY) * DAY;
  const ids = await blockworksAssetIds(symbols, { ...options, get, store });
  const months: number[] = [];
  for (let m = Date.UTC(new Date(startMs).getUTCFullYear(), new Date(startMs).getUTCMonth(), 1); m < endMs; m = nextMonth(m)) months.push(m);
  const key = (id: string, month: number) => `mcap/blockworks/${id}/1d/${monthKey(month)}`;

  const rows = new Map<string, [number, number][]>();
  const missing = new Map<string, number[]>();
  for (const id of new Set(ids.values())) {
    const have: [number, number][] = [];
    for (const m of months) {
      const hit = await store.get(key(id, m));
      if (hit) have.push(...(JSON.parse(hit) as [number, number][]));
      else missing.set(id, [...(missing.get(id) ?? []), m]);
    }
    rows.set(id, have);
  }

  const pending = [...missing.keys()];
  for (let i = 0; i < pending.length; i += BATCH) {
    const batch = pending.slice(i, i + BATCH);
    const from = Math.min(...batch.map((id) => missing.get(id)![0]!));
    const to = Math.min(Math.max(...batch.map((id) => nextMonth(missing.get(id)!.at(-1)!))), today + DAY);
    const fetched = new Map<string, [number, number][]>(batch.map((id) => [id, []]));
    for (let t = from; t < to; t += SPAN_DAYS * DAY) {
      const q = new URLSearchParams({
        series: batch.join(','),
        start: String(t / 1000),
        end: String(Math.min(t + SPAN_DAYS * DAY, to) / 1000),
        selections: 'circulating-marketcap',
      });
      const data = await getData<{ series: { key: string; points: [number, number | null][] }[] }>(get, `timeseries/asset-marketcap/1d?${q}`);
      for (const s of data.series)
        for (const [sec, usd] of s.points) if (usd != null && Number.isFinite(usd)) fetched.get(s.key)?.push([sec * 1000, usd]);
    }
    for (const id of batch) {
      const got = fetched.get(id)!;
      for (const m of missing.get(id)!) {
        const inMonth = got.filter(([t]) => t >= m && t < nextMonth(m));
        if (nextMonth(m) <= today) await store.put(key(id, m), JSON.stringify(inMonth));
        rows.get(id)!.push(...inMonth);
      }
    }
  }

  const out: Record<string, [number, number][]> = {};
  for (const [symbol, id] of ids) {
    const r = rows.get(id)!.filter(([t]) => t >= startMs && t < endMs).sort((a, b) => a[0] - b[0]);
    if (r.length) out[symbol] = r;
  }
  return out;
}
