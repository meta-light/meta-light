import { VENUE_SPECS, type Venue } from '../data/venues';

export { kalshiFee, polymarketFee } from '../data/venues';

export type Side = 'yes' | 'no';

export interface FillParams {
  stake: number;
  maxStaleMs: number;
  halfSpread: number;
}

export const DEFAULT_FILL: FillParams = { stake: 10, maxStaleMs: 6 * 3_600_000, halfSpread: 0.01 };

export function fee(model: FeeModel, contracts: number, price: number): number {
  return VENUE_SPECS[model.venue].fee(contracts, price, model.rate);
}

export function quoteAt(quotes: readonly Quote[], t: number, maxStaleMs: number): Quote | null {
  let lo = 0;
  let hi = quotes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (quotes[mid]!.t <= t) lo = mid + 1;
    else hi = mid;
  }
  const q = quotes[lo - 1];
  return q && t - q.t <= maxStaleMs ? q : null;
}

export function buyPrice(q: Quote | null, side: Side, venue: Venue, halfSpread: number): number | null {
  if (!q) return null;
  const hs = VENUE_SPECS[venue].crossesSpread ? halfSpread : 0;
  const p = side === 'yes' ? (q.ask == null ? null : q.ask + hs) : q.bid == null ? null : 1 - (q.bid - hs);
  if (p == null || p <= 0.01 || p >= 0.99) return null;
  return Math.round(p * 1000) / 1000;
}

export function midAt(quotes: readonly Quote[], t: number, maxStaleMs: number): number | null {
  const q = quoteAt(quotes, t, maxStaleMs);
  if (!q || (q.bid == null && q.ask == null)) return null;
  return ((q.bid ?? 0) + (q.ask ?? 1)) / 2;
}

export interface Order<O extends Outcome = Outcome> {
  outcome: O;
  side: Side;
  t: number;
  edge?: number;
}

export interface Trade {
  strategy: string;
  venue: Venue;
  market: string;
  date: string;
  outcome: string;
  side: Side;
  t: number;
  price: number;
  contracts: number;
  fee: number;
  pnl: number;
  won: boolean;
  edge?: number;
}

export function fill(strategy: string, ev: MarketEvent, o: Order, p: FillParams): Trade | null {
  const price = buyPrice(quoteAt(o.outcome.quotes, o.t, p.maxStaleMs), o.side, ev.venue, p.halfSpread);
  if (price == null || o.t >= ev.closeMs) return null;
  const contracts = VENUE_SPECS[ev.venue].contracts(p.stake, price);
  const f = fee(ev.fee, contracts, price);
  const won = (o.side === 'yes') === (o.outcome.result === 1);
  const pnl = (won ? contracts : 0) - contracts * price - f;
  return {
    strategy,
    venue: ev.venue,
    market: ev.market,
    date: ev.date,
    outcome: o.outcome.label,
    side: o.side,
    t: o.t,
    price,
    contracts: Math.round(contracts * 100) / 100,
    fee: Math.round(f * 10000) / 10000,
    pnl: Math.round(pnl * 10000) / 10000,
    won,
    ...(o.edge == null ? {} : { edge: Math.round(o.edge * 1000) / 1000 }),
  };
}

/** What a strategy sees of one event: executable prices, mids and fees. Models extend it with their own views. */
export class EventView<E extends MarketEvent = MarketEvent> {
  constructor(
    readonly event: E,
    readonly fills: FillParams,
  ) {}

  price(o: Outcome, side: Side, t: number): number | null {
    return buyPrice(quoteAt(o.quotes, t, this.fills.maxStaleMs), side, this.event.venue, this.fills.halfSpread);
  }

  mid(o: Outcome, t: number): number | null {
    return midAt(o.quotes, t, this.fills.maxStaleMs);
  }

  feePer(price: number): number {
    const c = VENUE_SPECS[this.event.venue].contracts(this.fills.stake, price);
    return fee(this.event.fee, c, price) / c;
  }
}

export interface Strategy<V extends EventView<any> = EventView> {
  name: string;
  decide(view: V): Order<V['event']['outcomes'][number]>[];
}

export interface Stats {
  trades: number;
  winRate: number;
  staked: number;
  pnl: number;
  roi: number;
  maxDrawdown: number;
  sharpe: number;
  days: number;
}

export function stats(trades: readonly Trade[]): Stats {
  const staked = trades.reduce((a, t) => a + t.contracts * t.price, 0);
  const pnl = trades.reduce((a, t) => a + t.pnl, 0);
  const byDay = new Map<string, number>();
  for (const t of trades) byDay.set(t.date, (byDay.get(t.date) ?? 0) + t.pnl);
  const daily = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v);
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const v of daily) {
    cum += v;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
  }
  const mean = daily.length ? daily.reduce((a, b) => a + b, 0) / daily.length : 0;
  const sd = daily.length > 1 ? Math.sqrt(daily.reduce((a, b) => a + (b - mean) ** 2, 0) / (daily.length - 1)) : 0;
  const r = (x: number, k = 2) => Math.round(x * 10 ** k) / 10 ** k;
  return {
    trades: trades.length,
    winRate: r(trades.length ? trades.filter((t) => t.won).length / trades.length : 0, 3),
    staked: r(staked),
    pnl: r(pnl),
    roi: r(staked ? pnl / staked : 0, 4),
    maxDrawdown: r(dd),
    sharpe: r(sd > 0 ? (mean / sd) * Math.sqrt(365) : 0),
    days: daily.length,
  };
}

export interface Quote {
  t: number;
  bid: number | null;
  ask: number | null;
}

/** One way the event can resolve; exactly one outcome of an event has `result` 1. */
export interface Outcome {
  id: string;
  label: string;
  result: 0 | 1;
  quotes: Quote[];
}

export interface FeeModel {
  venue: Venue;
  rate: number;
}

/** `market` names the series the event belongs to (a city for weather); `date` is the day it settles on. */
export interface MarketEvent<O extends Outcome = Outcome> {
  venue: Venue;
  market: string;
  date: string;
  closeMs: number;
  outcomes: O[];
  fee: FeeModel;
}
