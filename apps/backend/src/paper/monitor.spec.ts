import { describe, expect, it } from 'vitest';
import type { Sql } from '../database/sql';
import { BASKET, lastWeights, paperPlan } from '../trading/engine/paper';
import { REGISTRY } from '../trading/engine/registry';
import { paperMonitor } from './monitor';

const stat = (strategy: string, day: string, total_return: number) => ({
  domain: 'crypto', strategy, day, since: '2026-11-16', trades: 3, roi: null, total_return, hold_return: 0.01, max_drawdown: -0.02, sharpe: 1, updated_at: 0,
});

function fakeSql(stats: unknown[], positions: unknown[]): Sql {
  return {
    run: async () => {},
    all: async <T>(q: string) => (q.includes('paper_positions') ? positions : stats) as T[],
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
    expect(plan('funding-carry')).toMatchObject({ source: 'binance' });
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
        'xs-momentum-neutral',
        ...skipped.filter((id) => id.startsWith('fx-')),
      ].sort(),
    );
    expect(skipped).toHaveLength(12);
  });
});
