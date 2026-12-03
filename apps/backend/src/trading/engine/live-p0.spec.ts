import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { RECORDER_SQL } from '../../database/recorder';
import type { Sql } from '../../database/sql';
import type { Bank, P0Strategy } from '../strategies/defi/p0-loop';
import { p0Tick, type P0Data } from './live-p0';

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  db.exec(RECORDER_SQL);
  return {
    run: async (q, p = []) => void db.prepare(q).run(...(p as never[])),
    all: async <T>(q: string, p: unknown[] = []) => db.prepare(q).all(...(p as never[])) as T[],
  };
}
const bank = (address: string, deposit: number, borrow: number, price = '1'): Bank => ({
  address, symbol: address, venue: 'P0', price_usd: price, risk_tier: 'Collateral', operational_state: 'Operational',
  rates: { total_deposit_apy_pct: deposit, total_borrow_apy_pct: borrow, deposit_apy_pct: 1, borrow_apy_pct: borrow, lending_emissions_apy_pct: 0, borrowing_emissions_apy_pct: 0, utilization_pct: 80 },
  weights: { asset_weight_maint: 0.9, liability_weight_maint: 1.1 }, emode: null, borrow_premium: null,
});
const strategies: P0Strategy[] = [{ group: 'stablecoins', direction: null, supply: { bank: 'USDX' }, borrow: { bank: 'USDC' }, max_leverage: 3, available_strategy_size_usd: '1000000' }];
const data = (asOf: number, px = '1'): P0Data => ({ asOf, strategies, banks: new Map([bank('USDX', 10, 12, px), bank('USDC', 5, 6), bank('SOL', 5, 6, '100')].map((b) => [b.address, b])) });

const T0 = Date.parse('2026-12-03T10:00:00Z');
const HOUR = 3_600_000;
const loop = async (sql: Sql) => (await sql.all<{ cash: number; cooldown_until: number; position: string | null }>("SELECT * FROM paper_loops WHERE strategy = 'p0-dollar-loop'"))[0]!;

describe('p0Tick', () => {
  it('opens on the hour, stops out, cools down for 7 days, then opens again', async () => {
    const sql = memorySql();
    const tick = (now: number, px?: string) => p0Tick(sql, now, async () => data(now, px));
    expect((await tick(T0 + 5 * 60_000))[0]).toContain('flat');
    expect((await tick(T0 + HOUR))[0]).toContain('opened USDX/USDC');
    expect((await loop(sql)).cash).toBe(0);
    expect((await tick(T0 + HOUR + 10 * 60_000, '0.97'))[0]).toContain('closed on stop');
    const after = await loop(sql);
    expect(after.position).toBeNull();
    expect(after.cooldown_until).toBe(T0 + HOUR + 10 * 60_000 + 7 * 24 * HOUR);
    const [stat] = await sql.all<{ total_return: number }>("SELECT total_return FROM paper_stats WHERE domain = 'p0' AND strategy = 'p0-dollar-loop'");
    expect(stat!.total_return).toBeCloseTo(after.cash / 100_000 - 1);
    expect((await tick(T0 + 2 * HOUR))[0]).toContain('flat');
    expect((await tick(T0 + 8 * 24 * HOUR))[0]).toContain('opened');
    expect(await sql.all("SELECT * FROM paper_fills WHERE domain = 'p0'")).toHaveLength(6);
  });

  it('does nothing on stale data and keeps the position when a bank is missing', async () => {
    const sql = memorySql();
    expect((await p0Tick(sql, T0, async () => data(T0 - 16 * 60_000)))[0]).toContain('stale');
    await p0Tick(sql, T0, async () => data(T0));
    const before = await loop(sql);
    const gone = data(T0 + 300_000);
    const log = await p0Tick(sql, T0 + 300_000, async () => ({ ...gone, banks: new Map([...gone.banks].filter(([a]) => a !== 'USDX')) }));
    expect(log[0]).toContain('FAIL bank USDX missing');
    expect(await loop(sql)).toEqual(before);
  });
});
