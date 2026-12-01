import { describe, expect, it } from 'vitest';
import { liveUniverse, type MetaAndAssetCtxs, perpContexts } from './hyperliquid-ctx';

const ctx = (dayNtlVlm: string, openInterest = '10') => ({
  funding: '0.0000125',
  openInterest,
  markPx: '100.5',
  oraclePx: '100.4',
  premium: null,
  dayNtlVlm,
});

const payload: MetaAndAssetCtxs = [
  { universe: [{ name: 'BTC' }, { name: 'ETH' }, { name: 'OLD', isDelisted: true }, { name: 'kPEPE' }, { name: 'DEAD' }] },
  [ctx('900'), ctx('500', '7.5'), ctx('5000'), ctx('500'), ctx('0')],
];

describe('perpContexts', () => {
  it('pairs each coin with its context and parses numbers', () => {
    const c = perpContexts(payload);
    expect(c[1]).toEqual({ coin: 'ETH', delisted: false, markPx: 100.5, oraclePx: 100.4, openInterest: 7.5, funding: 0.0000125, premium: null, dayNtlVlm: 500 });
    expect(c[2]!.delisted).toBe(true);
  });

  it('rejects arrays that do not line up', () => {
    expect(() => perpContexts([{ universe: [{ name: 'BTC' }] }, []])).toThrow('unexpected');
  });
});

describe('liveUniverse', () => {
  const c = perpContexts(payload);

  it('ranks live perps by 24h notional, ties by name, skipping delisted and zero volume', () => {
    expect(liveUniverse(c, 10)).toEqual(['BTC-USD', 'ETH-USD', 'kPEPE-USD']);
  });

  it('takes the top n and honours exclude case-insensitively', () => {
    expect(liveUniverse(c, 2, ['btc-usd'])).toEqual(['ETH-USD', 'kPEPE-USD']);
  });
});
