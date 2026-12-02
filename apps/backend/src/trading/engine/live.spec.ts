import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { RECORDER_SQL } from '../../database/recorder';
import type { Sql } from '../../database/sql';
import type { MarketEvent, Order } from './events';
import { recordOrders, settleOrders, writeOrderStats } from './live';

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  db.exec(RECORDER_SQL);
  return {
    run: async (q, p = []) => void db.prepare(q).run(...(p as never[])),
    all: async <T>(q: string, p: unknown[] = []) => db.prepare(q).all(...(p as never[])) as T[],
  };
}

const FILLS = { stake: 10, maxStaleMs: 60_000, halfSpread: 0 };
const yes = { id: 'up', label: 'Up', result: 0 as const, quotes: [{ t: 1_000, bid: 0.39, ask: 0.4 }] };
const ev: MarketEvent = { venue: 'polymarket', market: 'BTC-USD-15m', date: '2026-12-02', closeMs: 10_000, outcomes: [yes], fee: { venue: 'polymarket', rate: 0 } };
const buy = (t: number): Order => ({ outcome: yes, side: 'yes', t, edge: 0.1 });

describe('live orders', () => {
  it('keeps only the first order per strategy, market and outcome', async () => {
    const sql = memorySql();
    expect(await recordOrders(sql, 'updown', 's', ev, 'slug', [buy(1_000)], FILLS)).toBe(1);
    await recordOrders(sql, 'updown', 's', ev, 'slug', [buy(2_000)], FILLS);
    const rows = await sql.all<{ t: number; price: number; contracts: number }>('SELECT t, price, contracts FROM paper_orders');
    expect(rows).toEqual([{ t: 1_000, price: 0.4, contracts: 25 }]);
  });

  it('settles closed orders the resolver answers and leaves the rest open', async () => {
    const sql = memorySql();
    await recordOrders(sql, 'updown', 's', ev, 'slug', [buy(1_000)], FILLS);
    expect(await settleOrders(sql, 'updown', 5_000, async () => ({ up: 1 }))).toBe(0);
    expect(await settleOrders(sql, 'updown', 10_000, async () => null)).toBe(0);
    expect(await settleOrders(sql, 'updown', 10_000, async () => ({ up: 1 }))).toBe(1);
    const [o] = await sql.all<{ result: number; pnl: number }>('SELECT result, pnl FROM paper_orders');
    expect(o).toEqual({ result: 1, pnl: 15 });
  });

  it('writes a stats row per strategy, counting only settled orders', async () => {
    const sql = memorySql();
    await recordOrders(sql, 'updown', 'a', ev, 'slug', [buy(1_000)], FILLS);
    await recordOrders(sql, 'updown', 'b', ev, 'slug', [buy(1_000)], FILLS);
    await settleOrders(sql, 'updown', 10_000, async () => ({ up: 0 }));
    await recordOrders(sql, 'updown', 'c', { ...ev, closeMs: 99_000 }, 'later', [buy(1_000)], FILLS);
    await writeOrderStats(sql, 'updown', Date.parse('2026-12-02T12:00:00Z'));
    const rows = await sql.all<{ strategy: string; trades: number; pnl: number | null }>('SELECT strategy, trades, pnl FROM paper_stats ORDER BY strategy');
    expect(rows).toEqual([
      { strategy: 'a', trades: 1, pnl: -10 },
      { strategy: 'b', trades: 1, pnl: -10 },
      { strategy: 'c', trades: 0, pnl: 0 },
    ]);
  });
});
