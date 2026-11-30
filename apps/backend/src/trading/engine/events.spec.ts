import { describe, expect, it } from 'vitest';
import { buyPrice, fill, kalshiFee, midAt, polymarketFee, quoteAt, stats, type Bucket, type MarketEvent, type Quote, type Trade } from './events';

const H = 3_600_000;

describe('fees', () => {
  it('rounds the Kalshi fee up to the cent', () => {
    expect(kalshiFee(10, 0.5)).toBe(0.18);
    expect(kalshiFee(1, 0.5)).toBe(0.02);
    expect(kalshiFee(100, 0.5)).toBe(1.75);
  });
  it('charges Polymarket rate × p × (1 − p) per contract', () => {
    expect(polymarketFee(10, 0.5, 0.02)).toBeCloseTo(0.05);
    expect(polymarketFee(10, 0.5, 0)).toBe(0);
  });
});

describe('fills', () => {
  const quotes: Quote[] = [
    { t: 0, bid: 0.3, ask: 0.34 },
    { t: 10 * H, bid: null, ask: 0.04 },
  ];

  it('takes the latest quote at or before t, unless stale', () => {
    expect(quoteAt(quotes, 5 * H, 6 * H)).toBe(quotes[0]);
    expect(quoteAt(quotes, 7 * H, 6 * H)).toBeNull();
    expect(quoteAt(quotes, -1, 6 * H)).toBeNull();
    expect(quoteAt(quotes, 10 * H, 6 * H)).toBe(quotes[1]);
  });

  it('buys YES at the ask and NO at 1 − bid, with a half-spread only on Polymarket', () => {
    const q = quotes[0]!;
    expect(buyPrice(q, 'yes', 'kalshi', 0.01)).toBe(0.34);
    expect(buyPrice(q, 'no', 'kalshi', 0.01)).toBe(0.7);
    expect(buyPrice(q, 'yes', 'polymarket', 0.01)).toBe(0.35);
    expect(buyPrice(q, 'no', 'polymarket', 0.01)).toBe(0.71);
    expect(buyPrice(quotes[1]!, 'no', 'kalshi', 0)).toBeNull();
    expect(buyPrice({ t: 0, bid: 0.995, ask: 0.995 }, 'yes', 'kalshi', 0)).toBeNull();
  });

  it('treats an empty side as 0 or 1 for the mid', () => {
    expect(midAt(quotes, 0, H)).toBeCloseTo(0.32);
    expect(midAt(quotes, 10 * H, H)).toBeCloseTo(0.02);
    expect(midAt([{ t: 0, bid: null, ask: null }], 0, H)).toBeNull();
  });

  it('sizes, charges and settles a Kalshi trade, and refuses after close', () => {
    const bucket: Bucket = { id: 'b', label: '72-73', lo: 72, hi: 73, result: 1, quotes: [{ t: 0, bid: 0.38, ask: 0.4 }] };
    const ev: MarketEvent = {
      venue: 'kalshi', cityId: 'nyc', date: '2026-07-01', closeMs: 2 * H, buckets: [bucket], fee: { venue: 'kalshi', rate: 0.07 }, settledHigh: 72,
    };
    const p = { stake: 10, maxStaleMs: 6 * H, halfSpread: 0.01 };
    const t = fill('s', ev, { bucket, side: 'yes', t: H }, p)!;
    expect(t.contracts).toBe(25);
    expect(t.fee).toBe(0.42);
    expect(t.pnl).toBeCloseTo(25 - 10 - 0.42);
    expect(fill('s', ev, { bucket, side: 'no', t: H }, p)!.pnl).toBeCloseTo(-Math.floor(10 / 0.62) * 0.62 - kalshiFee(16, 0.62));
    expect(fill('s', ev, { bucket, side: 'yes', t: 2 * H }, p)).toBeNull();
  });
});

describe('stats', () => {
  const trade = (date: string, pnl: number): Trade => ({
    strategy: 's', venue: 'kalshi', cityId: 'nyc', date, bucket: 'b', side: 'yes', t: 0, price: 0.5, contracts: 20, fee: 0, pnl, won: pnl > 0,
  });

  it('measures drawdown on cumulative daily P&L', () => {
    const s = stats([trade('2026-01-04', 10), trade('2026-01-01', 5), trade('2026-01-02', -3), trade('2026-01-03', -4)]);
    expect(s.pnl).toBe(8);
    expect(s.maxDrawdown).toBe(7);
    expect(s.staked).toBe(40);
    expect(s.roi).toBe(0.2);
    expect(s.winRate).toBe(0.5);
    expect(s.days).toBe(4);
  });
});
