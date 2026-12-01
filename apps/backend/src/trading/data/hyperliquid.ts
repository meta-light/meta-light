import { intervalMs, requestOk, type Row, sleep, USER_AGENT } from './interval';
import { getStore, type KvStore } from './store';
import { monthsBetween } from './cache';
import { liveUniverse, type MetaAndAssetCtxs, perpContexts } from './hyperliquid-ctx';

const INFO = 'https://api.hyperliquid.xyz/info';
const CANDLE_CAP = 5000;
const INTERVALS = new Set(['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '12h', '1d', '3d']);
const SPOT_ALIAS: Record<string, string> = { BTC: 'UBTC', ETH: 'UETH', SOL: 'USOL' };

export type HyperliquidMarket = 'perp' | 'spot';
export type HyperliquidMargin = 'cross' | 'isolated' | 'strictIsolated';

export interface LeverageTier {
  notionalFrom: number;
  notionalTo: number | null;
  maxLeverage: number;
}

export interface HyperliquidPair {
  market: HyperliquidMarket;
  symbol: string;
  coin: string;
  base: string;
  quote: string;
  szDecimals: number;
  maxLeverage: number | null;
  leverage: LeverageTier[];
  margin: HyperliquidMargin | null;
  delisted: boolean;
  canonical: boolean;
}

export interface PerpMeta {
  universe: {
    name: string;
    szDecimals: number;
    maxLeverage: number;
    marginTableId?: number;
    onlyIsolated?: boolean;
    isDelisted?: boolean;
    marginMode?: 'strictIsolated' | 'noCross';
  }[];
  marginTables: [number, { marginTiers: { lowerBound: string; maxLeverage: number }[] }][];
}

export interface SpotMeta {
  universe: { tokens: [number, number]; name: string; index: number; isCanonical: boolean }[];
  tokens: { name: string; szDecimals: number; index: number }[];
}

interface Candle {
  t: number;
  T: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
}

export function parseHyperliquidAsset(asset: string): { market: HyperliquidMarket; base: string; quote: string } {
  const raw = asset.trim();
  const prefixed = /^(perp|spot):/i.exec(raw);
  const market: HyperliquidMarket = prefixed?.[1]?.toLowerCase() === 'spot' || raw.includes('/') ? 'spot' : 'perp';
  const body = prefixed ? raw.slice(prefixed[0].length) : raw;
  const [base, quote] = body.split(/[-/]/);
  if (!base) throw new Error(`Hyperliquid: expected BASE-QUOTE, got ${asset}`);
  return { market, base, quote: quote ?? 'USDC' };
}

function tiers(table: { marginTiers: { lowerBound: string; maxLeverage: number }[] } | undefined, fallback: number): LeverageTier[] {
  const raw = (table?.marginTiers.length ? table.marginTiers : [{ lowerBound: '0', maxLeverage: fallback }])
    .map((t) => ({ from: Number(t.lowerBound), max: t.maxLeverage }))
    .sort((a, b) => a.from - b.from);
  return raw.map((t, i) => ({ notionalFrom: t.from, notionalTo: raw[i + 1]?.from ?? null, maxLeverage: t.max }));
}

function marginOf(a: { onlyIsolated?: boolean; marginMode?: 'strictIsolated' | 'noCross' }): HyperliquidMargin {
  if (a.marginMode === 'strictIsolated') return 'strictIsolated';
  if (a.marginMode === 'noCross' || a.onlyIsolated) return 'isolated';
  return 'cross';
}

export function pairsFromMeta(perp: PerpMeta, spot: SpotMeta): HyperliquidPair[] {
  const tables = new Map(perp.marginTables);
  const perps: HyperliquidPair[] = perp.universe.map((a) => ({
    market: 'perp',
    symbol: `${a.name}-USDC`,
    coin: a.name,
    base: a.name,
    quote: 'USDC',
    szDecimals: a.szDecimals,
    maxLeverage: a.maxLeverage,
    leverage: tiers(a.marginTableId == null ? undefined : tables.get(a.marginTableId), a.maxLeverage),
    margin: marginOf(a),
    delisted: a.isDelisted === true,
    canonical: true,
  }));
  const tokens = new Map(spot.tokens.map((t) => [t.index, t]));
  const spots: HyperliquidPair[] = [];
  for (const u of spot.universe) {
    const base = tokens.get(u.tokens[0]);
    const quote = tokens.get(u.tokens[1]);
    if (!base || !quote) continue;
    spots.push({
      market: 'spot',
      symbol: `${base.name}-${quote.name}`,
      coin: u.name,
      base: base.name,
      quote: quote.name,
      szDecimals: base.szDecimals,
      maxLeverage: null,
      leverage: [],
      margin: null,
      delisted: false,
      canonical: u.isCanonical,
    });
  }
  return [...perps, ...spots];
}

const same = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase();

/** `delisted` lets a delisted perp resolve, for history; trading and quoting paths leave it off. */
export function resolvePair(asset: string, pairs: readonly HyperliquidPair[], { delisted = false } = {}): HyperliquidPair {
  const spec = parseHyperliquidAsset(asset);
  const quote = same(spec.quote, 'USD') ? 'USDC' : spec.quote;
  if (spec.market === 'perp' && !same(quote, 'USDC'))
    throw new Error(`Hyperliquid perps are USDC-margined, got ${asset}`);
  const pool = pairs.filter((p) => p.market === spec.market);
  const live = pool.filter((p) => !p.delisted);
  if (spec.market === 'perp') {
    const hit = live.find((p) => same(p.base, spec.base));
    if (hit) return hit;
    const gone = pool.find((p) => p.delisted && same(p.base, spec.base));
    if (gone && delisted) return gone;
    if (gone) throw new Error(`Hyperliquid: ${spec.base} is delisted`);
    throw new Error(`Hyperliquid: no perp ${spec.base}`);
  }
  const alias = SPOT_ALIAS[spec.base.toUpperCase()];
  const hits = live.filter((p) => same(p.quote, quote) && (same(p.base, spec.base) || (alias != null && same(p.base, alias))));
  const hit = hits.find((p) => same(p.base, spec.base)) ?? hits.find((p) => p.canonical) ?? hits[0];
  if (!hit) throw new Error(`Hyperliquid: no spot pair ${spec.base}-${quote}`);
  return hit;
}

let spent = 0;
let resetAt = 0;
let gate: Promise<void> = Promise.resolve();

function take(weight: number): Promise<void> {
  const run = gate.then(async () => {
    const now = Date.now();
    if (now >= resetAt) {
      spent = 0;
      resetAt = now + 60_000;
    }
    if (spent + weight > 1000) {
      await sleep(resetAt - Date.now() + 50);
      spent = 0;
      resetAt = Date.now() + 60_000;
    }
    spent += weight;
  });
  gate = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function postInfo<T>(body: unknown): Promise<T> {
  await take(20);
  const init = {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': USER_AGENT },
    body: JSON.stringify(body),
  };
  return JSON.parse((await requestOk(INFO, init, 5)).text) as T;
}

let catalog: Promise<HyperliquidPair[]> | null = null;

function loadPairs(): Promise<HyperliquidPair[]> {
  catalog ??= Promise.all([postInfo<PerpMeta>({ type: 'meta' }), postInfo<SpotMeta>({ type: 'spotMeta' })])
    .then(([perp, spot]) => pairsFromMeta(perp, spot))
    .catch((err) => {
      catalog = null;
      throw err;
    });
  return catalog;
}

export async function hyperliquidPairs(market?: HyperliquidMarket): Promise<HyperliquidPair[]> {
  const all = await loadPairs();
  return market ? all.filter((p) => p.market === market) : all;
}

export async function hyperliquidLeverage(asset: string): Promise<LeverageTier[]> {
  const pair = resolvePair(asset, await loadPairs());
  if (pair.market !== 'perp') throw new Error(`Hyperliquid: ${asset} is spot and has no leverage`);
  return pair.leverage;
}

const candles = new Map<string, Promise<Row[]>>();

// The API only serves the latest 5000 candles per coin and interval, so one request covers everything.
async function pullCandles(coin: string, interval: string): Promise<Row[]> {
  const now = Date.now();
  const rows = await postInfo<Candle[]>({
    type: 'candleSnapshot',
    req: { coin, interval, startTime: now - CANDLE_CAP * intervalMs(interval), endTime: now },
  });
  if (!Array.isArray(rows)) return [];
  await take(Math.ceil(rows.length / 60));
  return rows
    .filter((c) => c.T < now)
    .map((c): Row => [c.t, +c.o, +c.h, +c.l, +c.c, +c.v])
    .sort((a, b) => a[0] - b[0]);
}

function loadCandles(coin: string, interval: string): Promise<Row[]> {
  const key = `${coin}|${interval}`;
  let hit = candles.get(key);
  if (!hit) {
    hit = pullCandles(coin, interval).catch((err) => {
      candles.delete(key);
      throw err;
    });
    candles.set(key, hit);
  }
  return hit;
}

export async function fetchHyperliquid(asset: string, interval: string, startMs: number, endMs: number): Promise<Row[]> {
  if (!INTERVALS.has(interval))
    throw new Error(`Hyperliquid has no ${interval} candles (${[...INTERVALS].join(', ')})`);
  const pair = resolvePair(asset, await loadPairs(), { delisted: true });
  const rows = await loadCandles(pair.coin, interval);
  return rows.filter((r) => r[0] >= startMs && r[0] < endMs);
}

interface BookLevel {
  px: string;
  sz: string;
}

export function bookSlippageBps(levels: readonly [readonly BookLevel[], readonly BookLevel[]], notional: number): number | null {
  const [bids, asks] = levels;
  const bestBid = Number(bids[0]?.px);
  const bestAsk = Number(asks[0]?.px);
  if (!(bestBid > 0 && bestAsk > 0)) return null;
  const mid = (bestBid + bestAsk) / 2;
  const walk = (side: readonly BookLevel[]): number | null => {
    let left = notional;
    let qty = 0;
    for (const l of side) {
      const px = Number(l.px);
      const take = Math.min(left, px * Number(l.sz));
      qty += take / px;
      left -= take;
      if (left <= 0) return notional / qty;
    }
    return null;
  };
  const buy = walk(asks);
  const sell = walk(bids);
  if (buy === null || sell === null) return null;
  return ((buy / mid - 1 + (1 - sell / mid)) / 2) * 10_000;
}

/**
 * From today's book: Hyperliquid serves no depth history, so this is a current snapshot applied to the whole
 * backtest. `l2Book` returns 20 levels a side, so when an order walks past them the book is re-read with
 * coarser price buckets, which reach deeper at the cost of a slightly wider apparent spread.
 */
export async function hyperliquidSlippageBps(asset: string, notional: number): Promise<number | null> {
  const pair = resolvePair(asset, await loadPairs());
  for (const nSigFigs of [null, 4, 3, 2]) {
    const book = await postInfo<{ levels: [BookLevel[], BookLevel[]] }>({
      type: 'l2Book',
      coin: pair.coin,
      ...(nSigFigs && { nSigFigs }),
    });
    const bps = bookSlippageBps(book.levels, notional);
    if (bps !== null) return bps;
  }
  return null;
}

const FUNDING_PAGE = 500;
const fundingMonths = new Map<string, Promise<[number, number][]>>();

async function pullFunding(coin: string, startMs: number, endMs: number): Promise<[number, number][]> {
  const out: [number, number][] = [];
  for (let from = startMs; from < endMs; ) {
    const page = await postInfo<{ fundingRate: string; time: number }[]>({ type: 'fundingHistory', coin, startTime: from, endTime: endMs - 1 });
    if (!Array.isArray(page) || !page.length) break;
    for (const p of page) if (p.time >= startMs && p.time < endMs) out.push([p.time, Number(p.fundingRate)]);
    if (page.length < FUNDING_PAGE) break;
    from = page[page.length - 1]!.time + 1;
  }
  return out;
}

/**
 * Hourly funding rates for a perp as [time ms, rate], a long paying the rate on its notional. Spot pairs pay
 * none. History starts 2023-05-12. Closed months are cached in the store.
 */
export async function fetchHyperliquidFunding(
  asset: string,
  startMs: number,
  endMs: number,
  now = Date.now(),
  store: KvStore = getStore(),
): Promise<[number, number][]> {
  const pair = resolvePair(asset, await loadPairs(), { delisted: true });
  if (pair.market !== 'perp') return [];
  const out: [number, number][] = [];
  for (const month of monthsBetween(startMs, endMs)) {
    const next = new Date(month);
    const end = Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 1);
    const key = `funding/hyperliquid/${pair.coin}/${new Date(month).toISOString().slice(0, 7)}`;
    let load = fundingMonths.get(key);
    if (!load) {
      load = (async () => {
        const hit = await store.get(key);
        if (hit) return JSON.parse(hit) as [number, number][];
        const rows = await pullFunding(pair.coin, month, Math.min(end, now));
        if (end <= now && rows.length) await store.put(key, JSON.stringify(rows));
        return rows;
      })().catch((err) => {
        fundingMonths.delete(key);
        throw err;
      });
      fundingMonths.set(key, load);
    }
    for (const r of await load) if (r[0] >= startMs && r[0] < endMs) out.push(r);
  }
  return out;
}

/**
 * Daily [open ms, close, base volume] for every perp, delisted ones included so a universe built from them has
 * no survivorship bias. One request per coin; a delisted coin's bars are cached for good, a live one's per day.
 */
export async function hyperliquidDailyBars(now = Date.now()): Promise<Record<string, [number, number, number][]>> {
  const store = getStore();
  const today = new Date(now).toISOString().slice(0, 10);
  const out: Record<string, [number, number, number][]> = {};
  const perps = (await loadPairs()).filter((p) => p.market === 'perp');
  const live = new Set(perps.filter((p) => !p.delisted).map((p) => p.base));
  for (const pair of perps) {
    if (pair.delisted && live.has(pair.base)) continue;
    const key = pair.delisted ? `universe/hyperliquid/1d/delisted/${pair.coin}` : `universe/hyperliquid/1d/${today}/${pair.coin}`;
    const hit = await store.get(key);
    const rows = hit ? (JSON.parse(hit) as [number, number, number][]) : (await pullCandles(pair.coin, '1d')).map((r): [number, number, number] => [r[0], r[4], r[5]]);
    if (!hit) await store.put(key, JSON.stringify(rows));
    if (rows.length) out[`${pair.base}-USD`] = rows;
  }
  return out;
}

/** One request, in place of a daily candle pull per perp, for the paper run's universe. */
export async function hyperliquidLiveUniverse(top: number, exclude: readonly string[] = []): Promise<string[]> {
  return liveUniverse(perpContexts(await postInfo<MetaAndAssetCtxs>({ type: 'metaAndAssetCtxs' })), top, exclude);
}
