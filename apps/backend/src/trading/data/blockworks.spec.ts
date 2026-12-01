import { describe, expect, it } from 'vitest';
import type { KvStore } from './store';
import { type BlockworksGet, blockworksMarketCaps } from './blockworks';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-10T12:00:00Z');

function memStore(): KvStore & { keys: () => string[] } {
  const m = new Map<string, string>();
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v), keys: () => [...m.keys()] };
}

const ASSETS = [
  { assetID: 'eth-bridged', symbol: 'ETH', circulatingMarketcap: null },
  { assetID: 'btc', symbol: 'BTC', circulatingMarketcap: 2e12 },
  { assetID: 'eth', symbol: 'ETH', circulatingMarketcap: 4e11 },
  { assetID: 'eth-clone', symbol: 'ETH', circulatingMarketcap: 1e6 },
];

// Serves a point a day up to the day before NOW; each asset's cap is its index in ASSETS plus the day number.
function fakeGet(calls: string[]): BlockworksGet {
  return async (path) => {
    calls.push(path);
    const [route, query] = path.split('?');
    const q = new URLSearchParams(query);
    if (route === 'tabular/assets') {
      const want = q.get('symbolIsOneOf')!.split(',');
      const data = ASSETS.filter((a) => want.includes(a.symbol)).sort((a, b) => (b.circulatingMarketcap ?? -1) - (a.circulatingMarketcap ?? -1));
      return { status: 200, body: JSON.stringify({ error: null, data, metadata: { totalPages: 1 } }) };
    }
    const start = Number(q.get('start')) * 1000;
    const end = Math.min(Number(q.get('end')) * 1000, Math.floor(NOW / DAY) * DAY);
    const series = q.get('series')!.split(',').map((key) => {
      const points: [number, number][] = [];
      for (let t = start; t < end; t += DAY) points.push([t / 1000, ASSETS.findIndex((a) => a.assetID === key) + t / DAY]);
      return { key, points };
    });
    return { status: 200, body: JSON.stringify({ error: null, data: { series } }) };
  };
}

describe('blockworksMarketCaps', () => {
  it('maps each symbol to its largest asset, skips unknown ones, and caches only finished months', async () => {
    const calls: string[] = [];
    const store = memStore();
    const opts = { get: fakeGet(calls), store, now: () => NOW };
    const start = Date.parse('2026-11-28');
    const end = Date.parse('2026-12-05');
    const caps = await blockworksMarketCaps(['btc', 'ETH', 'NOPE'], start, end, opts);
    expect(Object.keys(caps).sort()).toEqual(['BTC', 'ETH']);
    expect(caps.ETH!.map(([t]) => t)).toEqual(Array.from({ length: 7 }, (_, i) => start + i * DAY));
    expect(caps.ETH![0]![1]).toBe(2 + start / DAY);
    expect(store.keys().filter((k) => k.startsWith('mcap/')).sort()).toEqual(['mcap/blockworks/btc/1d/2026-11', 'mcap/blockworks/eth/1d/2026-11']);
    expect(await store.get('blockworks/asset-id/NOPE')).toBe('');

    calls.length = 0;
    await blockworksMarketCaps(['BTC', 'ETH', 'NOPE'], start, Date.parse('2026-12-01'), opts);
    expect(calls).toEqual([]);
  });

  it('splits long ranges so one request stays under the point cap', async () => {
    const calls: string[] = [];
    const caps = await blockworksMarketCaps(['BTC'], Date.parse('2023-01-01'), Date.parse('2026-01-01'), { get: fakeGet(calls), store: memStore(), now: () => NOW });
    expect(calls.filter((c) => c.startsWith('timeseries/'))).toHaveLength(2);
    expect(caps.BTC).toHaveLength(1096);
  });
});
