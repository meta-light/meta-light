import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RECORDER_SQL } from '../../database/recorder';
import type { Sql } from '../../database/sql';

const state = vi.hoisted(() => ({ strategy: '', hour: 3_600_000, price: (_t: number): number => 0, weights: null as [string, number][] | null }));

vi.mock('../data', async (orig) => ({
  ...(await orig<object>()),
  createFetchBars: () => async ({ asset, start, end, interval }: { asset: string; start: string; end: string; interval: string }) => {
    const step = interval === '1h' ? state.hour : 24 * state.hour;
    const bars: unknown[] = [];
    for (let t = Math.ceil(Date.parse(start) / step) * step; t < Date.parse(end); t += step) {
      const p = state.price(t) * (asset === 'BTC-USD' ? 1 : 0.5);
      bars.push({ timestamp: new Date(t).toISOString(), open: p, high: p, low: p, close: p, adj_close: p, volume: 1 });
    }
    return bars;
  },
}));
vi.mock('./paper', async (orig) => {
  const real = await orig<typeof import('./paper')>();
  return {
    ...real,
    paperPlan: (e: { id: string }) => (e.id === state.strategy ? { source: 'hyperliquid', assets: ['BTC-USD', 'ETH-USD', 'SOL-USD'] } : 'not under test'),
    lastWeights: (w: never) => state.weights ?? real.lastWeights(w),
  };
});

const { cryptoTick } = await import('./live-crypto');

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  db.exec(RECORDER_SQL);
  return {
    run: async (q, p = []) => void db.prepare(q).run(...(p as never[])),
    all: async <T>(q: string, p: unknown[] = []) => db.prepare(q).all(...(p as never[])) as T[],
  };
}
const fills = (sql: Sql) => sql.all<{ t: string; asset: string; side: string; quantity: number; price: number }>("SELECT t, asset, side, quantity, price FROM paper_fills ORDER BY t");

const midnight = Date.parse('2026-12-03T00:00:00Z');
const at = (h: number) => midnight + h * state.hour;

beforeEach(() => {
  state.strategy = 'intraday-1h-sma-trend';
  state.price = () => 100;
  state.weights = [['BTC-USD', 0.5]];
});

describe('cryptoTick', () => {
  it('fills a sub-daily book at the close of the last closed bar, not at midnight', async () => {
    state.price = (t) => (t < midnight ? 100 : t < at(13) ? 90 : 80);
    const sql = memorySql();
    expect((await cryptoTick(sql, at(13) + 7 * 60_000)).traded).toEqual(['intraday-1h-sma-trend']);
    const [f] = await fills(sql);
    expect(f).toMatchObject({ t: '2026-12-03T13:00:00.000Z', asset: 'BTC-USD', side: 'buy' });
    expect(f!.price).toBeCloseTo(90 * 1.0005);
  });

  it('skips drift below the minimum, trades above it, and always closes to zero', async () => {
    const sql = memorySql();
    const tick = async (h: number, w: [string, number][]) => {
      state.weights = w;
      await cryptoTick(sql, at(h) + 7 * 60_000);
      return (await fills(sql)).filter((f) => f.t === new Date(at(h)).toISOString()).map((f) => f.side);
    };
    expect(await tick(1, [['BTC-USD', 0.5]])).toEqual(['buy']);
    expect(await tick(2, [['BTC-USD', 0.503]])).toEqual([]);
    expect(await tick(3, [['BTC-USD', 0.51]])).toEqual(['buy']);
    expect(await tick(4, [['BTC-USD', 0.004]])).toEqual(['sell']);
    expect(await tick(5, [])).toEqual(['sell']);
    expect(await sql.all("SELECT asset FROM paper_holdings")).toEqual([{ asset: 'USD' }]);
  });

  it('reports equal-weight hold from the start of the first day', async () => {
    state.price = (t) => (t < midnight ? 100 : 90);
    const sql = memorySql();
    await cryptoTick(sql, at(13) + 7 * 60_000);
    const [s] = await sql.all<{ hold_return: number }>('SELECT hold_return FROM paper_stats');
    expect(s!.hold_return).toBeCloseTo(-0.1);
  });
});
