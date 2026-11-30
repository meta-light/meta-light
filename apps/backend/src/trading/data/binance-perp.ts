import { inflateRawSync } from 'node:zlib';
import { monthsBetween } from './cache';
import { type Row, sleep, USER_AGENT } from './interval';

// The archive, not fapi.binance.com: the API answers 451 from US addresses, the archive doesn't.
const ARCHIVE = 'https://data.binance.vision/data/futures/um';
const DAY = 86_400_000;

/** `BTC-USD` → `BTCUSDT`. Hyperliquid's `k` prefix (1000 units) is Binance's `1000`, so prices match. */
export function binancePerpSymbol(asset: string): string {
  const body = asset.trim().replace(/^perp:/i, '');
  const [base, quote = 'USD'] = body.split(/[-/]/);
  if (!base) throw new Error(`Binance perp: expected BASE-QUOTE, got ${asset}`);
  if (!['USD', 'USDC', 'USDT'].includes(quote.toUpperCase())) throw new Error(`Binance perp: ${asset} is not USD-quoted`);
  const coin = /^k[A-Z]/.test(base) ? `1000${base.slice(1)}` : base;
  return `${coin.toUpperCase()}USDT`;
}

export function unzipFirst(zip: Uint8Array): string {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = zip.length - 22;
  while (eocd >= 0 && view.getUint32(eocd, true) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('zip: no end of central directory');
  const cd = view.getUint32(eocd + 16, true);
  if (view.getUint32(cd, true) !== 0x02014b50) throw new Error('zip: bad central directory');
  const method = view.getUint16(cd + 10, true);
  // Sizes come from the central directory because the local header leaves them 0 when streamed.
  const size = view.getUint32(cd + 20, true);
  const local = view.getUint32(cd + 42, true);
  const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
  const body = zip.subarray(start, start + size);
  if (method === 0) return Buffer.from(body).toString('utf8');
  if (method === 8) return inflateRawSync(body).toString('utf8');
  throw new Error(`zip: compression method ${method}`);
}

/** One request, body included, abandoned after `ms`. Bun's fetch can sit on a stalled archive connection for 15 minutes. */
async function getOnce(url: string, ms: number): Promise<{ status: number; body?: Uint8Array }> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expire = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      reject(new Error(`GET ${url} timed out after ${ms / 1000}s`));
    }, ms);
  });
  const get = async () => {
    const res = await fetch(url, { headers: { 'user-agent': USER_AGENT }, signal: ctl.signal });
    return { status: res.status, ...(res.ok && { body: new Uint8Array(await res.arrayBuffer()) }) };
  };
  try {
    return await Promise.race([get(), expire]);
  } finally {
    clearTimeout(timer);
  }
}

async function getArchive(path: string): Promise<string | null> {
  const url = `${ARCHIVE}/${path}`;
  for (let attempt = 0; ; attempt++) {
    const res = await getOnce(url, 30_000).catch((e: unknown) => {
      if (attempt >= 5) throw e;
      return null;
    });
    if (res?.body) return unzipFirst(res.body);
    if (res?.status === 404) return null;
    if (res && (attempt >= 5 || !(res.status === 429 || res.status >= 500))) throw new Error(`GET ${url} -> ${res.status}`);
    await sleep(1000 * 2 ** attempt);
  }
}

/** Kline CSV rows (newer files carry a header, older ones don't) as [open ms, o, h, l, c, base volume]. */
export function parseKlines(csv: string, now: number): Row[] {
  const out: Row[] = [];
  for (const line of csv.split('\n')) {
    const f = line.split(',');
    const open = Number(f[0]);
    if (!line || !Number.isFinite(open) || Number(f[6]) >= now) continue;
    out.push([open, +f[1]!, +f[2]!, +f[3]!, +f[4]!, +f[5]!]);
  }
  return out;
}

/**
 * Binance USDⓈ-M perp bars from the public archive. A month is published a few days after it closes, so a
 * missing month that ended less than 40 days ago is read from the daily files instead; an older missing month
 * means the perp didn't trade then.
 */
export async function fetchBinancePerp(asset: string, interval: string, startMs: number, endMs: number, now = Date.now()): Promise<Row[]> {
  const symbol = binancePerpSymbol(asset);
  const out: Row[] = [];
  for (const month of monthsBetween(startMs, endMs)) {
    const ym = new Date(month).toISOString().slice(0, 7);
    const d = new Date(month);
    const monthEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    let rows: Row[] = [];
    const csv = monthEnd <= now ? await getArchive(`monthly/klines/${symbol}/${interval}/${symbol}-${interval}-${ym}.zip`) : null;
    if (csv !== null) rows = parseKlines(csv, now);
    else if (monthEnd > now - 40 * DAY)
      for (let day = Math.max(month, startMs - (startMs % DAY)); day < Math.min(monthEnd, endMs, now); day += DAY) {
        const file = await getArchive(`daily/klines/${symbol}/${interval}/${symbol}-${interval}-${new Date(day).toISOString().slice(0, 10)}.zip`);
        if (file !== null) rows.push(...parseKlines(file, now));
      }
    for (const r of rows) if (r[0] >= startMs && r[0] < endMs) out.push(r);
  }
  return out;
}
