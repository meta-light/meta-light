import { describe, expect, it } from 'vitest';
import { accrue, type Bank, candidates, closeCost, exitReason, liquidationDrop, netApyPct, netValue, open, P0_LOOPS, type P0Strategy } from './p0-loop';

const P = P0_LOOPS['p0-dollar-loop']!;
const DAY = 86_400_000;

function bank(address: string, deposit: number, borrow: number, over: Partial<Bank> = {}): Bank {
  return {
    address, symbol: address, venue: 'P0', price_usd: '1', risk_tier: 'Collateral', operational_state: 'Operational',
    rates: {
      total_deposit_apy_pct: deposit, total_borrow_apy_pct: borrow, deposit_apy_pct: 1, borrow_apy_pct: borrow,
      lending_emissions_apy_pct: 0, borrowing_emissions_apy_pct: 0, utilization_pct: 80,
    },
    weights: { asset_weight_maint: 0.9, liability_weight_maint: 1.1 },
    emode: { tag: 0, entries: [] },
    borrow_premium: null,
    ...over,
  };
}
const supply = bank('S', 10, 12);
const borrow = bank('B', 5, 6);
const pair = (size: number, over: Partial<P0Strategy> = {}): P0Strategy => ({
  group: 'stablecoins', direction: null, supply: { bank: 'S' }, borrow: { bank: 'B' }, max_leverage: 3, available_strategy_size_usd: String(size), ...over,
});
const pick = (s: P0Strategy, b: Bank[] = [supply, borrow]) => candidates([s], new Map(b.map((x) => [x.address, x])), P, 100_000);
const opened = () => open(pick(pair(1e6))[0]!, P, 100, 0);

describe('selection', () => {
  it('computes net APY and liquidation distance', () => {
    expect(netApyPct(supply, borrow, 1.5)).toBeCloseTo(12);
    expect(liquidationDrop(supply, borrow, 1.5)).toBeCloseTo(1 - (0.5 / 1.5) * (1.1 / 0.9));
  });
  it('uses at most half the available room', () => {
    expect(pick(pair(1e6))[0]!.equity).toBe(100_000);
    expect(pick(pair(150_000))[0]!.equity).toBe(50_000);
    expect(pick(pair(60_000))).toEqual([]);
  });
  it('rejects the wrong group, a thin spread, high utilization, paused and non-P0 banks', () => {
    expect(pick(pair(1e6, { group: 'sol_lst' }))).toEqual([]);
    expect(pick(pair(1e6), [bank('S', 6.5, 12), borrow])).toEqual([]);
    expect(pick(pair(1e6), [supply, bank('B', 5, 6, { rates: { ...borrow.rates, utilization_pct: 96 } })])).toEqual([]);
    expect(pick(pair(1e6), [bank('S', 10, 12, { operational_state: 'Paused' }), borrow])).toEqual([]);
    expect(pick(pair(1e6), [bank('S', 10, 12, { venue: 'Kamino' }), borrow])).toEqual([]);
  });
  it('counts an active borrow premium', () => {
    expect(pick(pair(1e6), [supply, bank('B', 5, 6, { borrow_premium: { active: true, max_apy_pct: 4 } })])).toEqual([]);
  });
});

describe('position', () => {
  it('starts at equity minus cost with levels around it', () => {
    const { position, cost } = opened();
    expect(cost).toBeCloseTo(150 + 0.4);
    expect(netValue(position, supply, borrow)).toBeCloseTo(100_000 - cost);
    expect(position.takeProfit).toBeCloseTo(position.entryValue * 1.05);
    expect(position.stopLoss).toBeCloseTo(position.entryValue * 0.97);
    expect(exitReason(position, supply, borrow, P, 0)).toBeNull();
  });
  it('accrues lending rates over the gap and leaves native yield to the price', () => {
    const { position } = opened();
    const later = accrue(position, supply, borrow, 365 * DAY);
    expect(later.supplyQty).toBeCloseTo(position.supplyQty * 1.01);
    expect(later.borrowQty).toBeCloseTo(position.borrowQty * 1.06);
  });
  it('exits on stop, profit and liquidation', () => {
    const { position } = opened();
    const at = (p: string) => bank('S', 10, 12, { price_usd: p });
    expect(exitReason(position, at('0.97'), borrow, P, 0)).toBe('stop');
    expect(exitReason(position, at('1.05'), borrow, P, 0)).toBe('profit');
    expect(exitReason(position, at('0.4'), borrow, P, 0)).toBe('liquidation');
    expect(closeCost(position, 'stop', at('0.97'), borrow, P, 100)).toBeCloseTo(position.stopLoss * 0.005);
  });
  it('exits after 24 hours of negative carry and resets when it recovers', () => {
    const { position } = opened();
    const dear = bank('B', 5, 40);
    const bad = accrue(position, supply, dear, 1);
    expect(exitReason(bad, supply, dear, P, DAY)).toBeNull();
    expect(exitReason(bad, supply, dear, P, DAY + 1)).toBe('negative-carry');
    expect(accrue(bad, supply, borrow, 2).negativeSince).toBeNull();
  });
});
