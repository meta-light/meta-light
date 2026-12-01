import { describe, expect, it } from 'vitest';
import type { KvStore } from './store';
import {
  type ArchivePage,
  type CoinalyzeGet,
  fetchArchivedOpenInterest,
  fetchCoinalyzeOpenInterest,
  withFallback,
} from './open-interest';

const H = 3_600_000;
const DAY = 24 * H;
const NOW = Date.parse('2026-12-01T12:00:00Z');

function memStore(): KvStore & { keys: () => string[] } {
  const m = new Map<string, string>();
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v), keys: () => [...m.keys()] };
}

// Serves hourly rows for the requested range, split into pages of 24.
function fakePage(calls: string[]): ArchivePage {
  return async (url) => {
    calls.push(url);
    const q = new URL(url).searchParams;
    const from = Number(q.get('cursor') ?? q.get('start'));
    const end = Number(q.get('end'));
    const stop = Math.min(end, from + DAY, NOW);
    const data = [];
    for (let t = from; t < stop; t += H) data.push({ timestamp: new Date(t).toISOString(), open_interest: String(t / H) });
    return { status: 200, body: JSON.stringify({ data, meta: stop < Math.min(end, NOW) ? { next_cursor: String(stop) } : {} }) };
  };
}

describe('fetchArchivedOpenInterest', () => {
  it('pages through a range, caches closed days only, and serves them from the cache after', async () => {
    const calls: string[] = [];
    const store = memStore();
    const f = fetchArchivedOpenInterest({ page: fakePage(calls), store, now: () => NOW });
    const rows = await f('BTC-USD', NOW - 2 * DAY - 12 * H, NOW);
    expect(rows).toHaveLength(60);
    expect(rows[0]![0]).toBe(NOW - 2 * DAY - 12 * H);
    // 11-28 holds 23:00's mean, returned at 11-29 00:00.
    expect(store.keys()).toEqual(['oi/0xarchive/BTC/1h/2026-11-28', 'oi/0xarchive/BTC/1h/2026-11-29', 'oi/0xarchive/BTC/1h/2026-11-30']);
    const before = calls.length;
    expect(await f('BTC-USD', NOW - 2 * DAY - 12 * H, NOW - DAY)).toHaveLength(36);
    expect(calls).toHaveLength(before);
  });

  it("asks only for whole days inside the plan's reach", async () => {
    const calls: string[] = [];
    const f = fetchArchivedOpenInterest({ page: fakePage(calls), store: memStore(), now: () => NOW, depthDays: 2 });
    const rows = await f('BTC-USD', NOW - 10 * DAY, NOW);
    expect(rows[0]![0]).toBe(Date.parse('2026-11-30T01:00:00Z'));
    expect(new URL(calls[0]!).searchParams.get('start')).toBe(String(Date.parse('2026-11-30T00:00:00Z')));
  });
});

// Coinalyze keeps hourly bars from KEPT on; bars are stamped at their open, in seconds.
const KEPT = Date.parse('2026-11-28T06:00:00Z');
function fakeCoinalyze(calls: string[]): CoinalyzeGet {
  return async (path) => {
    calls.push(path);
    if (path === '/exchanges') return { status: 200, body: JSON.stringify([{ name: 'Hyperliquid', code: 'H' }]) };
    if (path === '/future-markets')
      return {
        status: 200,
        body: JSON.stringify([
          { symbol: 'BTC.H', exchange: 'H', symbol_on_exchange: 'BTC', is_perpetual: true, oi_lq_vol_denominated_in: 'BASE_ASSET' },
        ]),
      };
    const q = new URLSearchParams(path.split('?')[1]);
    const history = [];
    for (let t = Math.max(Number(q.get('from')) * 1000, KEPT); t <= Number(q.get('to')) * 1000 && t + H <= NOW; t += H)
      history.push({ t: t / 1000, c: t / H });
    return { status: 200, body: JSON.stringify([{ symbol: q.get('symbols'), history }]) };
  };
}

describe('fetchCoinalyzeOpenInterest', () => {
  it('stamps each hour at its close, caches only whole closed days, and serves them from the cache after', async () => {
    const calls: string[] = [];
    const store = memStore();
    const f = fetchCoinalyzeOpenInterest({ get: fakeCoinalyze(calls), store, now: () => NOW });
    const rows = await f('BTC', Date.parse('2026-11-27T00:00:00Z'), NOW);
    expect(rows[0]).toEqual([KEPT + H, KEPT / H]);
    expect(store.keys()).toEqual(['oi/coinalyze/BTC/1h/2026-11-29', 'oi/coinalyze/BTC/1h/2026-11-30']);
    const before = calls.length;
    await fetchCoinalyzeOpenInterest({ get: fakeCoinalyze(calls), store, now: () => NOW, cacheOnly: true })(
      'BTC',
      Date.parse('2026-11-29T00:00:00Z'),
      Date.parse('2026-12-01T00:00:00Z'),
    );
    expect(calls).toHaveLength(before);
  });

  it('skips coins Coinalyze has no Hyperliquid perp for', async () => {
    const f = fetchCoinalyzeOpenInterest({ get: fakeCoinalyze([]), store: memStore(), now: () => NOW });
    expect(await f('kPEPE', NOW - 2 * DAY, NOW)).toEqual([]);
  });
});

describe('withFallback', () => {
  it('fills only the days the primary has nothing for', async () => {
    const d1 = Date.parse('2026-11-29T00:00:00Z');
    const primary = async () => [[d1 + DAY + H, 1] as const];
    const fallback = async () => [[d1 + H, 2] as const, [d1 + DAY + 2 * H, 3] as const];
    expect(await withFallback(primary, fallback)('BTC', d1, d1 + 2 * DAY)).toEqual([
      [d1 + H, 2],
      [d1 + DAY + H, 1],
    ]);
  });
});
