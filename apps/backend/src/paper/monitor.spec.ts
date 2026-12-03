import { describe, expect, it } from 'vitest';
import type { Sql } from '../database/sql';
import { BASKET, lastWeights, paperPlan } from '../trading/engine/paper';
import { REGISTRY } from '../trading/engine/registry';
import { paperDetail, paperMonitor } from './monitor';

const stat = (strategy: string, day: string, total_return: number) => ({
  domain: 'crypto', strategy, day, since: '2026-11-16', trades: 3, roi: null, total_return, hold_return: 0.01, max_drawdown: -0.02, sharpe: 1, updated_at: 0,
});

function fakeSql(stats: unknown[], positions: unknown[], tables: Record<string, unknown[]> = {}): Sql {
  return {
    run: async () => {},
    all: async <T>(q: string) => {
      const table = q.match(/FROM (\w+)/)![1]!;
      return (table === 'paper_stats' ? stats : table === 'paper_positions' ? positions : (tables[table] ?? [])) as T[];
    },
  } as unknown as Sql;
}

describe('paperMonitor', () => {
  it('keeps each strategy last day as latest, ranked by return, with NAV on 100k', async () => {
    const m = await paperMonitor(
      fakeSql(
        [stat('a', '2026-11-30', 0.01), stat('a', '2026-12-01', 0.02), stat('b', '2026-12-01', 0.05)],
        [{ strategy: 'a', asset: 'BTC-USD', weight: -0.5, day: '2026-12-01' }],
      ),
    );
    expect(m.latest.map((s) => [s.strategy, s.day])).toEqual([['b', '2026-12-01'], ['a', '2026-12-01']]);
    expect(m.latest[1]!.nav).toBeCloseTo(102_000);
    expect(m.history).toHaveLength(3);
    expect(m.positions).toHaveLength(1);
  });

  it('lists every domain, keeps same-named strategies apart, and shows ROI without NAV for staked books', async () => {
    const weather = { ...stat('a', '2026-12-01', 0), domain: 'weather', roi: -0.3, total_return: null, hold_return: null };
    const m = await paperMonitor(fakeSql([stat('a', '2026-12-01', 0.02), weather], []));
    expect(m.latest.map((s) => [s.domain, s.strategy])).toEqual([['crypto', 'a'], ['weather', 'a']]);
    expect(m.latest[1]).toMatchObject({ totalReturn: -0.3, nav: null });
  });
});

describe('paperMonitor books', () => {
  const on = (strategy: string, enabled: number) => ({ domain: 'crypto', strategy, enabled, note: null, params: '{}', updated_at: 1 });

  it('hides books that are off or missing from the catalog', async () => {
    const m = await paperMonitor(
      fakeSql(['a', 'off', 'gone'].map((s) => stat(s, '2026-12-01', 0.01)), [{ domain: 'crypto', strategy: 'off', asset: 'BTC-USD', weight: 1, day: '2026-12-01' }], {
        paper_strategies: [on('a', 1), on('off', 0)],
      }),
    );
    expect(m.latest.map((s) => s.strategy)).toEqual(['a']);
    expect(m.history.map((s) => s.strategy)).toEqual(['a']);
    expect(m.positions).toEqual([]);
    expect(m.strategies).toHaveLength(2);
  });

  it('shows Sharpe only from 30 days on', async () => {
    const m = await paperMonitor(fakeSql([stat('a', '2026-12-15', 0), stat('a', '2026-12-16', 0)], []));
    expect(m.history.map((s) => s.sharpe)).toEqual([null, 1]);
  });
});

describe('paperDetail', () => {
  const catalog = { domain: 'weather', strategy: 'a', enabled: 0, note: 'off', params: '{"lo":0.02}', updated_at: 1 };

  it('splits the all scope from per-venue scopes, parses params and reads weather orders', async () => {
    const all = (day: string) => ({ ...stat('a', day, 0), domain: 'weather', scope: 'all', roi: 0.1, total_return: null });
    const d = await paperDetail(
      fakeSql([all('2026-11-30'), all('2026-12-01'), { ...all('2026-11-30'), scope: 'polymarket' }, { ...all('2026-12-01'), scope: 'polymarket' }], [], {
        paper_strategies: [catalog],
        paper_orders: [{ label: 'nyc 2026-12-01 40-41', side: 'no', t: 0, price: 0.9, contracts: 11, fee: 0, pnl: 1.1 }],
      }),
      'weather',
      'a',
    );
    expect(d.info).toMatchObject({ enabled: false, note: 'off', params: { lo: 0.02 } });
    expect(d.history.map((s) => s.day)).toEqual(['2026-11-30', '2026-12-01']);
    expect(d.scopes).toMatchObject([{ scope: 'polymarket', day: '2026-12-01' }]);
    expect(d.trades[0]).toMatchObject({ instrument: 'nyc 2026-12-01 40-41', side: 'no', quantity: 11, pnl: 1.1 });
  });

  it('returns no weather trades before any order, and crypto fills without P&L', async () => {
    expect((await paperDetail(fakeSql([], []), 'weather', 'a')).trades).toEqual([]);
    const fill = { t: '2026-12-01', asset: 'BTC-USD', side: 'buy', quantity: 0.1, price: 90_000, commission: 9 };
    const d = await paperDetail(fakeSql([], [], { paper_fills: [fill] }), 'crypto', 'a');
    expect(d.info).toBeNull();
    expect(d.trades).toEqual([{ t: '2026-12-01', instrument: 'BTC-USD', side: 'buy', quantity: 0.1, price: 90_000, fee: 9, pnl: null }]);
  });
});

describe('lastWeights', () => {
  it('returns the non-zero weights on the last row', () => {
    const w = { columns: ['BTC', 'ETH', 'SOL'], values: [[1, 0, 0], [0.5, 0, -0.25]] };
    expect(lastWeights(w)).toEqual([['BTC', 0.5], ['SOL', -0.25]]);
  });
});

describe('paperPlan', () => {
  const plan = (id: string) => paperPlan(REGISTRY.get(id)!);

  it('runs pinned strategies on their own source and history, and cross-sectional ones on the basket', () => {
    expect(plan('wma-accumulation')).toEqual({ assets: ['BTC-USD'], source: 'coinmetrics', from: '2010-07-01' });
    expect(plan('cross-sectional-momentum')).toMatchObject({ assets: BASKET, source: 'binance' });
    expect(plan('funding-carry')).toMatchObject({ assets: BASKET, source: 'binance' });
    expect(plan('cash-carry')).toMatchObject({ assets: REGISTRY.get('cash-carry')!.config.instruments, source: 'hyperliquid' });
  });

  it('skips what has no data source or no edge', () => {
    const skipped = [...REGISTRY.values()].filter((e) => typeof paperPlan(e) === 'string').map((e) => e.id);
    expect(skipped.sort()).toEqual(
      [
        'continuous-futures-trend',
        'futures-donchian-contracts',
        'signal-change-defensive',
        'oi-flush',
        'liquidity-sweep-reversal',
        'pairs-hedge-ratio',
        'pairs-ratio-zscore',
        'intraday-30m-stop-breakout',
        'intraday-1m-ema-scalp',
        'quarterly-te-cost-gate',
        'xs-momentum-neutral',
        ...skipped.filter((id) => id.startsWith('fx-')),
      ].sort(),
    );
    expect(skipped).toHaveLength(14);
  });
});
