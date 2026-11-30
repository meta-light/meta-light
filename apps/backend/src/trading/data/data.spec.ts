import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { binanceSymbol } from './binance';
import { binancePerpSymbol, parseKlines, unzipFirst } from './binance-perp';
import { monthsBetween, withMonthCache } from './cache';
import { aggregate } from './coinbase';
import { coingeckoId } from './coingecko';
import { bookSlippageBps, pairsFromMeta, type PerpMeta, resolvePair, type SpotMeta } from './hyperliquid';
import { createFetchBars, fillGaps } from './index';
import { intervalMs, type Row, stamp } from './interval';

const MIN = 60_000;
const DAY = 86_400_000;
const row = (t: number, c: number): Row => [t, c, c + 1, c - 1, c, 10];

describe('intervals', () => {
  it('parses bar sizes and stamps daily vs intraday', () => {
    expect(intervalMs('15m')).toBe(15 * MIN);
    expect(intervalMs('1d')).toBe(DAY);
    expect(() => intervalMs('1wk')).toThrow();
    const t = Date.UTC(2024, 0, 2, 13, 30);
    expect(stamp(t, '1d')).toBe('2024-01-02');
    expect(stamp(t, '30m')).toBe('2024-01-02T13:30:00Z');
  });
});

describe('symbols', () => {
  it('maps to each source', () => {
    expect(binanceSymbol('BTC-USD')).toBe('BTCUSDT');
    expect(binanceSymbol('eth-usdc')).toBe('ETHUSDC');
    expect(coingeckoId('SOL-USD')).toBe('solana');
    expect(() => coingeckoId('HYPE-USD')).toThrow();
  });
});

describe('fillGaps', () => {
  it('carries the prior close across missing bars and drops duplicates', () => {
    const { rows, filled } = fillGaps([row(0, 10), row(3 * MIN, 13), row(0, 99), row(MIN, 11)], MIN);
    expect(rows.map((r) => r[0])).toEqual([0, MIN, 2 * MIN, 3 * MIN]);
    expect(rows[2]).toEqual([2 * MIN, 11, 11, 11, 11, 0]);
    expect(rows[0]![4]).toBe(10);
    expect(filled).toBe(1);
  });
});

describe('aggregate', () => {
  it('builds 30m bars from 15m', () => {
    const step = 30 * MIN;
    const out = aggregate(
      [
        [0, 1, 5, 0.5, 2, 1],
        [15 * MIN, 2, 6, 1, 3, 2],
        [30 * MIN, 3, 4, 2, 4, 3],
      ],
      step,
    );
    expect(out).toEqual([
      [0, 1, 6, 0.5, 3, 3],
      [step, 3, 4, 2, 4, 3],
    ]);
  });
});

describe('month cache', () => {
  it('splits ranges into UTC months', () => {
    const months = monthsBetween(Date.UTC(2024, 0, 15), Date.UTC(2024, 2, 1));
    expect(months).toEqual([Date.UTC(2024, 0, 1), Date.UTC(2024, 1, 1)]);
  });

  it('caches closed months only and filters to the request', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bars-'));
    const now = Date.UTC(2024, 1, 10);
    const fetchRange = vi.fn(async (_a: string, _i: string, s: number, e: number) => {
      const rows: Row[] = [];
      for (let t = s; t < e; t += DAY) rows.push(row(t, t / DAY));
      return rows;
    });
    const cached = withMonthCache('test', fetchRange, dir, () => now);
    const start = Date.UTC(2024, 0, 20);
    const end = Date.UTC(2024, 1, 5);
    const first = await cached('BTC-USD', '1d', start, end);
    expect(first[0]![0]).toBe(start);
    expect(first[first.length - 1]![0]).toBe(end - DAY);
    expect(fetchRange).toHaveBeenCalledTimes(2);
    expect(await readdir(join(dir, 'bars/test/BTC-USD/1d'))).toEqual(['2024-01.json']);
    await cached('BTC-USD', '1d', start, end);
    expect(fetchRange).toHaveBeenCalledTimes(3);
  });
});

describe('createFetchBars', () => {
  it('returns gap-filled DataBars and reports fills', async () => {
    const notes: unknown[] = [];
    const fetchBars = createFetchBars({
      fetchRange: async () => [row(Date.UTC(2024, 0, 1), 1), row(Date.UTC(2024, 0, 3), 3)],
      onFetch: (n) => notes.push(n),
    });
    const bars = await fetchBars({ asset: 'BTC-USD', start: '2024-01-01', end: '2024-01-04', interval: '1d' });
    expect(bars.map((b) => [b.timestamp, b.close])).toEqual([
      ['2024-01-01', 1],
      ['2024-01-02', 1],
      ['2024-01-03', 3],
    ]);
    expect(notes).toEqual([expect.objectContaining({ asset: 'BTC-USD', filled: 1, bars: 3 })]);
  });
});

const PERP: PerpMeta = {
  universe: [
    { name: 'BTC', szDecimals: 5, maxLeverage: 40, marginTableId: 56 },
    { name: 'LOOM', szDecimals: 1, maxLeverage: 3, isDelisted: true, onlyIsolated: true },
    { name: 'HPOS', szDecimals: 0, maxLeverage: 3, onlyIsolated: true, marginMode: 'strictIsolated' },
  ],
  marginTables: [
    [56, { marginTiers: [{ lowerBound: '0.0', maxLeverage: 40 }, { lowerBound: '150000000.0', maxLeverage: 20 }] }],
  ],
};

const SPOT: SpotMeta = {
  tokens: [
    { name: 'USDC', szDecimals: 8, index: 0 },
    { name: 'PURR', szDecimals: 0, index: 1 },
    { name: 'HYPE', szDecimals: 2, index: 150 },
    { name: 'UBTC', szDecimals: 5, index: 197 },
  ],
  universe: [
    { tokens: [1, 0], name: 'PURR/USDC', index: 0, isCanonical: true },
    { tokens: [150, 0], name: '@107', index: 107, isCanonical: false },
    { tokens: [197, 0], name: '@142', index: 142, isCanonical: false },
  ],
};

describe('hyperliquid', () => {
  const pairs = pairsFromMeta(PERP, SPOT);

  it('prices a market order from book depth, and gives up past the visible book', () => {
    const lv = (px: number, sz: number) => ({ px: String(px), sz: String(sz) });
    const book = [
      [lv(99, 1), lv(98, 10)],
      [lv(101, 1), lv(102, 10)],
    ] as const;
    expect(bookSlippageBps(book, 50)).toBeCloseTo(100);
    // Buy fills 101 for $101 then 102 for $99: VWAP 200 / (1 + 99/102).
    const buy = 200 / (1 + 99 / 102);
    const sell = 200 / (1 + 101 / 98);
    expect(bookSlippageBps(book, 200)).toBeCloseTo(((buy / 100 - 1 + 1 - sell / 100) / 2) * 10_000);
    expect(bookSlippageBps(book, 1e6)).toBeNull();
  });

  it('builds leverage ranges and resolves perp, spot, and aliases', () => {
    expect(pairs.find((p) => p.coin === 'BTC')!.leverage).toEqual([
      { notionalFrom: 0, notionalTo: 150_000_000, maxLeverage: 40 },
      { notionalFrom: 150_000_000, notionalTo: null, maxLeverage: 20 },
    ]);
    expect(pairs.find((p) => p.coin === 'HPOS')!.margin).toBe('strictIsolated');
    expect(resolvePair('BTC-USD', pairs)).toMatchObject({ market: 'perp', coin: 'BTC' });
    expect(resolvePair('spot:BTC-USD', pairs)).toMatchObject({ market: 'spot', coin: '@142', base: 'UBTC' });
    expect(resolvePair('HYPE/USDC', pairs)).toMatchObject({ coin: '@107', symbol: 'HYPE-USDC' });
    expect(pairs.find((p) => p.coin === 'HPOS')!.leverage).toEqual([
      { notionalFrom: 0, notionalTo: null, maxLeverage: 3 },
    ]);
    expect(resolvePair('spot:PURR-USDC', pairs).coin).toBe('PURR/USDC');
    expect(() => resolvePair('PURR-USDC', pairs)).toThrow(/no perp/);
    expect(() => resolvePair('LOOM-USD', pairs)).toThrow(/delisted/);
    expect(resolvePair('LOOM-USD', pairs, { delisted: true }).coin).toBe('LOOM');
    expect(() => resolvePair('BTC-USDT', pairs)).toThrow(/USDC-margined/);
  });
});

function zipOf(name: string, text: string): Uint8Array {
  const data = deflateRawSync(Buffer.from(text));
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(n.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(data.length, 20);
  cd.writeUInt32LE(text.length, 24);
  cd.writeUInt16LE(n.length, 28);
  const cdAt = local.length + n.length + data.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length + n.length, 12);
  eocd.writeUInt32LE(cdAt, 16);
  return new Uint8Array(Buffer.concat([local, n, data, cd, n, eocd]));
}

describe('binance perp archive', () => {
  it('maps assets to USDT-M symbols, with k as 1000', () => {
    expect(binancePerpSymbol('BTC-USD')).toBe('BTCUSDT');
    expect(binancePerpSymbol('perp:ETH-USDC')).toBe('ETHUSDT');
    expect(binancePerpSymbol('kPEPE-USD')).toBe('1000PEPEUSDT');
    expect(binancePerpSymbol('KAITO-USD')).toBe('KAITOUSDT');
    expect(() => binancePerpSymbol('ETH-BTC')).toThrow(/USD-quoted/);
  });

  it('unzips the archive file and parses klines with or without a header', () => {
    const csv = 'open_time,open,high,low,close,volume,close_time,quote_volume\n0,1,2,0.5,1.5,10,3599999,15\n3600000,1.5,3,1,2,20,7199999,40\n';
    const text = unzipFirst(zipOf('X-1h-2024-01.csv', csv));
    expect(text).toBe(csv);
    expect(parseKlines(text, Infinity)).toEqual([[0, 1, 2, 0.5, 1.5, 10], [3600000, 1.5, 3, 1, 2, 20]]);
    expect(parseKlines(text, 7_000_000)).toHaveLength(1);
  });
});
