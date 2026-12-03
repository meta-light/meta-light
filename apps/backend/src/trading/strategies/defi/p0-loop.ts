export interface Bank {
  address: string;
  symbol: string;
  venue: string;
  price_usd: string;
  risk_tier: string;
  operational_state: string;
  rates: {
    total_deposit_apy_pct: number;
    total_borrow_apy_pct: number;
    deposit_apy_pct: number;
    borrow_apy_pct: number;
    lending_emissions_apy_pct: number;
    borrowing_emissions_apy_pct: number;
    utilization_pct: number;
  };
  weights: { asset_weight_maint: number; liability_weight_maint: number };
  emode: { tag: number; entries: { collateral_bank_emode_tag: number; asset_weight_maint: number }[] } | null;
  borrow_premium: { active: boolean; max_apy_pct: number } | null;
}

export interface P0Strategy {
  group: string;
  direction: string | null;
  supply: { bank: string };
  borrow: { bank: string };
  max_leverage: number;
  available_strategy_size_usd: string;
}

export interface LoopParams {
  group: string;
  leverage: number;
  minSpreadPct: number;
  maxUtilizationPct: number;
  /** Room the API reports for the pair, as a multiple of our collateral. */
  roomMultiple: number;
  minEquity: number;
  minLiquidationDrop: number;
  takeProfit: number;
  stopLoss: number;
  negativeCarryHours: number;
  cooldownDays: number;
  /** Front-end fee plus slippage, on the collateral swapped at entry and exit. */
  swapBps: number;
  orderFeeSol: number;
  /** Closing cost of a TP or SL order as a share of its level, when that is more than the swap cost. */
  triggerCloseCost: number;
  liquidationLoss: number;
}

const SHARED = {
  minSpreadPct: 1,
  maxUtilizationPct: 95,
  roomMultiple: 2,
  minEquity: 25_000,
  minLiquidationDrop: 0.25,
  takeProfit: 0.05,
  stopLoss: 0.03,
  negativeCarryHours: 24,
  cooldownDays: 7,
  swapBps: 10,
  orderFeeSol: 0.004,
  triggerCloseCost: 0.005,
  liquidationLoss: 0.1,
};

export const P0_LOOPS: Record<string, LoopParams> = {
  'p0-dollar-loop': { group: 'stablecoins', leverage: 1.5, ...SHARED },
  'p0-sol-loop': { group: 'sol_lst', leverage: 2, ...SHARED },
};

export interface Position {
  supplyBank: string;
  borrowBank: string;
  supplySymbol: string;
  borrowSymbol: string;
  supplyQty: number;
  borrowQty: number;
  leverage: number;
  entryValue: number;
  takeProfit: number;
  stopLoss: number;
  openedAt: number;
  accruedAt: number;
  negativeSince: number | null;
}

export interface Candidate {
  supply: Bank;
  borrow: Bank;
  leverage: number;
  equity: number;
  netApyPct: number;
  liquidationDrop: number;
  score: number;
}

export type ExitReason = 'liquidation' | 'stop' | 'profit' | 'negative-carry';

const YEAR = 365 * 86_400_000;
const HOUR = 3_600_000;

export const price = (b: Bank): number => {
  const p = Number(b.price_usd);
  if (!(p > 0)) throw new Error(`no price for ${b.symbol}`);
  return p;
};

const premium = (b: Bank): number => (b.borrow_premium?.active ? b.borrow_premium.max_apy_pct : 0);

export const borrowApyPct = (b: Bank): number => b.rates.total_borrow_apy_pct + premium(b);

// Native yield (staking, PT discount) already shows up in the price, so a held position must not accrue it again.
export const supplyAccrualPct = (b: Bank): number => b.rates.deposit_apy_pct + b.rates.lending_emissions_apy_pct;
export const borrowAccrualPct = (b: Bank): number => b.rates.borrow_apy_pct - b.rates.borrowing_emissions_apy_pct + premium(b);

export const netApyPct = (supply: Bank, borrow: Bank, leverage: number): number =>
  leverage * supply.rates.total_deposit_apy_pct - (leverage - 1) * borrowApyPct(borrow);

export function maintWeight(supply: Bank, borrow: Bank): number {
  const tag = supply.emode?.tag;
  const entry = tag ? borrow.emode?.entries.find((e) => e.collateral_bank_emode_tag === tag) : undefined;
  return Math.max(supply.weights.asset_weight_maint, entry?.asset_weight_maint ?? 0);
}

/** How far the collateral can fall against the debt before liquidation. */
export const liquidationDrop = (supply: Bank, borrow: Bank, leverage: number): number =>
  1 - (((leverage - 1) / leverage) * borrow.weights.liability_weight_maint) / maintWeight(supply, borrow);

const tradable = (b: Bank | undefined): b is Bank =>
  b != null && b.venue === 'P0' && b.operational_state === 'Operational' && b.risk_tier === 'Collateral' && Number(b.price_usd) > 0;

/** Pairs that pass every rule, best first. */
export function candidates(strategies: readonly P0Strategy[], banks: ReadonlyMap<string, Bank>, p: LoopParams, cash: number): Candidate[] {
  const out: Candidate[] = [];
  for (const s of strategies) {
    const supply = banks.get(s.supply.bank);
    const borrow = banks.get(s.borrow.bank);
    if (s.group !== p.group || !tradable(supply) || !tradable(borrow)) continue;
    if (supply.rates.total_deposit_apy_pct - borrowApyPct(borrow) < p.minSpreadPct) continue;
    if (borrow.rates.utilization_pct > p.maxUtilizationPct) continue;
    const leverage = Math.min(p.leverage, s.max_leverage * 0.9);
    if (leverage <= 1) continue;
    const equity = Math.min(cash, Number(s.available_strategy_size_usd) / (p.roomMultiple * leverage));
    if (!(equity >= p.minEquity)) continue;
    const drop = liquidationDrop(supply, borrow, leverage);
    if (!(drop >= p.minLiquidationDrop)) continue;
    const valueAtLiquidation = leverage * (1 - drop) - (leverage - 1);
    if (valueAtLiquidation >= 1 - p.stopLoss) continue;
    const apy = netApyPct(supply, borrow, leverage);
    // Scaled by the equity it can take, so a small pool's high rate does not beat a deep pool's larger income.
    out.push({ supply, borrow, leverage, equity, netApyPct: apy, liquidationDrop: drop, score: apy * drop * equity });
  }
  return out.sort((a, b) => b.score - a.score);
}

export function open(c: Candidate, p: LoopParams, solPrice: number, now: number): { position: Position; cost: number } {
  const gross = c.leverage * c.equity;
  const cost = (gross * p.swapBps) / 10_000 + p.orderFeeSol * solPrice;
  const entryValue = c.equity - cost;
  return {
    cost,
    position: {
      supplyBank: c.supply.address,
      borrowBank: c.borrow.address,
      supplySymbol: c.supply.symbol,
      borrowSymbol: c.borrow.symbol,
      supplyQty: (gross - cost) / price(c.supply),
      borrowQty: (gross - c.equity) / price(c.borrow),
      leverage: c.leverage,
      entryValue,
      takeProfit: entryValue * (1 + p.takeProfit),
      stopLoss: entryValue * (1 - p.stopLoss),
      openedAt: now,
      accruedAt: now,
      negativeSince: null,
    },
  };
}

export const netValue = (pos: Position, supply: Bank, borrow: Bank): number => pos.supplyQty * price(supply) - pos.borrowQty * price(borrow);

export function accrue(pos: Position, supply: Bank, borrow: Bank, now: number): Position {
  const years = Math.max(0, now - pos.accruedAt) / YEAR;
  const value = netValue(pos, supply, borrow);
  const leverage = (pos.supplyQty * price(supply)) / value;
  const negative = value > 0 && netApyPct(supply, borrow, leverage) < 0;
  return {
    ...pos,
    supplyQty: pos.supplyQty * (1 + supplyAccrualPct(supply) / 100) ** years,
    borrowQty: pos.borrowQty * (1 + borrowAccrualPct(borrow) / 100) ** years,
    accruedAt: now,
    negativeSince: negative ? (pos.negativeSince ?? now) : null,
  };
}

export function exitReason(pos: Position, supply: Bank, borrow: Bank, p: LoopParams, now: number): ExitReason | null {
  const health =
    pos.supplyQty * price(supply) * maintWeight(supply, borrow) - pos.borrowQty * price(borrow) * borrow.weights.liability_weight_maint;
  if (health <= 0) return 'liquidation';
  const value = netValue(pos, supply, borrow);
  if (value <= pos.stopLoss) return 'stop';
  if (value >= pos.takeProfit) return 'profit';
  if (pos.negativeSince != null && now - pos.negativeSince >= p.negativeCarryHours * HOUR) return 'negative-carry';
  return null;
}

export function closeCost(pos: Position, reason: ExitReason, supply: Bank, borrow: Bank, p: LoopParams, solPrice: number): number {
  const value = netValue(pos, supply, borrow);
  const swap = (pos.supplyQty * price(supply) * p.swapBps) / 10_000 + p.orderFeeSol * solPrice;
  if (reason === 'liquidation') return swap + Math.max(0, value) * p.liquidationLoss;
  if (reason === 'stop') return Math.max(swap, pos.stopLoss * p.triggerCloseCost);
  if (reason === 'profit') return Math.max(swap, pos.takeProfit * p.triggerCloseCost);
  return swap;
}
