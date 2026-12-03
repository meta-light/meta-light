import { insertRows, type Sql, upsert } from '../../database/sql';
import { ENABLED } from '../core/config';
import { PAPER_CAPITAL } from '../../paper/monitor';
import { getJsonText } from '../data/interval';
import {
  accrue,
  type Bank,
  borrowAccrualPct,
  borrowApyPct,
  candidates,
  closeCost,
  exitReason,
  type LoopParams,
  maintWeight,
  netValue,
  open,
  P0_LOOPS,
  type P0Strategy,
  type Position,
  price,
  supplyAccrualPct,
} from '../strategies/defi/p0-loop';
import { isoDay, writeNavStats } from './live';
import type { StrategyInfo } from './paper';

const API = 'https://ai.0.xyz/v1';
const MAX_STALE_MS = 15 * 60_000;
const DAY = 86_400_000;

const LOOP_COLS = ['strategy', 'cash', 'cooldown_until', 'position', 'updated_at'] as const;
const FILL_COLS = ['domain', 'strategy', 't', 'asset', 'side', 'quantity', 'price', 'commission'] as const;
const POSITION_COLS = ['domain', 'strategy', 'asset', 'day', 'weight', 'updated_at'] as const;
const RATE_COLS = [
  't', 'supply_bank', 'borrow_bank', 'grp', 'supply_symbol', 'borrow_symbol', 'supply_apy', 'borrow_apy', 'supply_accrual', 'borrow_accrual',
  'supply_price', 'borrow_price', 'utilization', 'asset_maint', 'liability_maint', 'max_leverage', 'size_usd',
] as const;

export interface P0Data {
  asOf: number;
  banks: ReadonlyMap<string, Bank>;
  strategies: P0Strategy[];
}

interface Meta {
  _meta: { cached_at: number };
}

interface Loop {
  cash: number;
  cooldownUntil: number;
  position: Position | null;
}

export const p0Catalog = {
  id: 'p0',
  catalog(): StrategyInfo[] {
    const on = ENABLED.paperP0;
    return Object.entries(P0_LOOPS).map(([strategy, params]) => ({ strategy, enabled: on, note: on ? null : 'ENABLED.paperP0 is off in config.ts', params }));
  },
};

export async function fetchP0(): Promise<P0Data> {
  const [b, s] = await Promise.all([
    getJsonText<Meta & { banks: Bank[] }>(`${API}/banks`),
    getJsonText<Meta & { strategies: P0Strategy[] }>(`${API}/strategies?limit=100`),
  ]);
  return {
    asOf: Math.min(b._meta.cached_at, s._meta.cached_at),
    banks: new Map(b.banks.map((x) => [x.address, x])),
    strategies: s.strategies,
  };
}

/** Runs every 5 minutes: accrues and checks exits each time, opens positions and records rates on the hour's first run. */
export async function p0Tick(sql: Sql, now: number, fetchData: () => Promise<P0Data> = fetchP0): Promise<string[]> {
  const data = await fetchData();
  // Skipping a stale run loses nothing: the next accrual covers the gap.
  if (now - data.asOf > MAX_STALE_MS) return [`stale data from ${new Date(data.asOf).toISOString()}`];
  const onHour = new Date(now).getUTCMinutes() < 5;
  if (onHour) await recordRates(sql, data, now);
  const log: string[] = [];
  for (const [strategy, params] of Object.entries(P0_LOOPS)) {
    try {
      log.push(`${strategy}: ${await runLoop(sql, strategy, params, data, onHour, now)}`);
    } catch (e) {
      log.push(`${strategy}: FAIL ${(e as Error).message}`);
    }
  }
  return log;
}

async function runLoop(sql: Sql, strategy: string, p: LoopParams, data: P0Data, onHour: boolean, now: number): Promise<string> {
  const [row] = await sql.all<{ cash: number; cooldown_until: number; position: string | null }>(
    'SELECT cash, cooldown_until, position FROM paper_loops WHERE strategy = ?',
    [strategy],
  );
  const loop: Loop = row
    ? { cash: row.cash, cooldownUntil: row.cooldown_until, position: row.position ? (JSON.parse(row.position) as Position) : null }
    : { cash: PAPER_CAPITAL, cooldownUntil: 0, position: null };
  const bank = (address: string): Bank => {
    const b = data.banks.get(address);
    if (!b) throw new Error(`bank ${address} missing`);
    return b;
  };
  const solPrice = (): number => {
    const b = [...data.banks.values()].find((x) => x.symbol === 'SOL' && x.venue === 'P0');
    if (!b) throw new Error('no SOL bank');
    return price(b);
  };
  const fills: unknown[][] = [];
  const t = new Date(now).toISOString();
  const addFill = (asset: string, side: 'buy' | 'sell', quantity: number, px: number, commission: number) =>
    fills.push(['p0', strategy, t, asset, side, quantity, px, commission]);

  let action = 'flat';
  if (loop.position) {
    const supply = bank(loop.position.supplyBank);
    const borrow = bank(loop.position.borrowBank);
    const pos = accrue(loop.position, supply, borrow, now);
    loop.position = pos;
    const reason = exitReason(pos, supply, borrow, p, now);
    action = `holding ${pos.supplySymbol}/${pos.borrowSymbol}`;
    if (reason) {
      const cost = closeCost(pos, reason, supply, borrow, p, solPrice());
      loop.cash += Math.max(0, netValue(pos, supply, borrow) - cost);
      addFill(pos.supplySymbol, 'sell', pos.supplyQty, price(supply), cost);
      addFill(pos.borrowSymbol, 'buy', pos.borrowQty, price(borrow), 0);
      loop.position = null;
      if (reason === 'stop' || reason === 'liquidation') loop.cooldownUntil = now + p.cooldownDays * DAY;
      action = `closed on ${reason}`;
    }
  } else if (onHour && now >= loop.cooldownUntil) {
    const best = candidates(data.strategies, data.banks, p, loop.cash)[0];
    if (best) {
      const { position, cost } = open(best, p, solPrice(), now);
      loop.cash -= best.equity;
      loop.position = position;
      addFill(position.supplySymbol, 'buy', position.supplyQty, price(best.supply), cost);
      addFill(position.borrowSymbol, 'sell', position.borrowQty, price(best.borrow), 0);
      action = `opened ${position.supplySymbol}/${position.borrowSymbol}`;
    }
  }

  await insertRows(
    sql,
    'paper_loops',
    LOOP_COLS,
    [[strategy, loop.cash, loop.cooldownUntil, loop.position ? JSON.stringify(loop.position) : null, now]],
    upsert(['strategy'], LOOP_COLS),
  );
  if (fills.length) await insertRows(sql, 'paper_fills', FILL_COLS, fills, 'ON CONFLICT (domain, strategy, t, asset, side) DO NOTHING');
  if (fills.length || onHour) {
    const { nav, weights } = valuation(loop, bank);
    await sql.run("DELETE FROM paper_positions WHERE domain = 'p0' AND strategy = ?", [strategy]);
    await insertRows(sql, 'paper_positions', POSITION_COLS, weights.map(([a, w]) => ['p0', strategy, a, isoDay(now), w, now]));
    await writeNavStats(sql, 'p0', strategy, false, nav, now);
  }
  return action;
}

function valuation(loop: Loop, bank: (address: string) => Bank): { nav: number; weights: [string, number][] } {
  const pos = loop.position;
  if (!pos) return { nav: loop.cash, weights: [] };
  const supply = bank(pos.supplyBank);
  const borrow = bank(pos.borrowBank);
  const nav = loop.cash + netValue(pos, supply, borrow);
  return {
    nav,
    weights: [
      [pos.supplySymbol, (pos.supplyQty * price(supply)) / nav],
      [pos.borrowSymbol, (-pos.borrowQty * price(borrow)) / nav],
    ],
  };
}

async function recordRates(sql: Sql, data: P0Data, now: number): Promise<void> {
  const groups = new Set(Object.values(P0_LOOPS).map((p) => p.group));
  const rows = data.strategies.flatMap((s) => {
    const supply = data.banks.get(s.supply.bank);
    const borrow = data.banks.get(s.borrow.bank);
    if (!groups.has(s.group) || !supply || !borrow) return [];
    return [[
      now, supply.address, borrow.address, s.group, supply.symbol, borrow.symbol, supply.rates.total_deposit_apy_pct, borrowApyPct(borrow),
      supplyAccrualPct(supply), borrowAccrualPct(borrow), price(supply), price(borrow), borrow.rates.utilization_pct, maintWeight(supply, borrow),
      borrow.weights.liability_weight_maint, s.max_leverage, Number(s.available_strategy_size_usd),
    ]];
  });
  await insertRows(sql, 'p0_rates', RATE_COLS, rows, 'ON CONFLICT (t, supply_bank, borrow_bank) DO NOTHING');
}
