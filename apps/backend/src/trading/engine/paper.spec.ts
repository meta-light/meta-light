import { describe, expect, it } from 'vitest';
import type { Sql } from '../../database/sql';
import { type PaperDomain, runPaper } from './paper';
import { WEATHER_PAPER, weatherStrategies } from './paper-weather';

function recordingSql(): Sql & { calls: [string, unknown[]][] } {
  const calls: [string, unknown[]][] = [];
  return { calls, run: async (q, p = []) => void calls.push([q, p]), all: async <T>() => [] as T[] };
}

const domain = (id: string, on: boolean, positions?: unknown[][]): PaperDomain<string> => ({
  id,
  enabled: () => on,
  catalog: () => [{ strategy: 's', enabled: on, note: on ? null : 'off', params: { k: 1 } }],
  run: async (ctx) => ({
    report: `${id} ${ctx.start}..${ctx.day}`,
    stats: [[id, 's']],
    positions,
    ...(positions && { fills: [[id, 's', '2026-12-01', 'BTC-USD', 'buy', 1, 2, 0]], skipped: [{ strategy: 's', reason: 'no bars' }] }),
  }),
});

describe('runPaper', () => {
  it('runs enabled domains, replaces positions and fills only for domains that report them, and records every catalog', async () => {
    const sql = recordingSql();
    const now = Date.parse('2026-12-01T12:00:00Z');
    const report = await runPaper(sql, now, () => {}, [
      domain('crypto', true, [['crypto', 'x', 'BTC-USD']]),
      domain('weather', true),
      domain('updown', false),
    ]);
    expect(report).toEqual({ start: '2026-11-16', day: '2026-12-01', crypto: 'crypto 2026-11-16..2026-12-01', weather: 'weather 2026-11-16..2026-12-01' });
    expect(sql.calls.map(([q, p]) => `${q.split(' (')[0]} ${JSON.stringify(p)}`)).toEqual([
      'INSERT INTO paper_stats ["crypto","s"]',
      'DELETE FROM paper_positions WHERE domain = ? ["crypto"]',
      'INSERT INTO paper_positions ["crypto","x","BTC-USD"]',
      'DELETE FROM paper_fills WHERE domain = ? ["crypto"]',
      'INSERT INTO paper_fills ["crypto","s","2026-12-01","BTC-USD","buy",1,2,0]',
      'DELETE FROM paper_strategies WHERE domain = ? ["crypto"]',
      `INSERT INTO paper_strategies ["crypto","s",1,"no bars","{\\"k\\":1}",${now}]`,
      'INSERT INTO paper_stats ["weather","s"]',
      'DELETE FROM paper_strategies WHERE domain = ? ["weather"]',
      `INSERT INTO paper_strategies ["weather","s",1,null,"{\\"k\\":1}",${now}]`,
      'DELETE FROM paper_strategies WHERE domain = ? ["updown"]',
      `INSERT INTO paper_strategies ["updown","s",0,"off","{\\"k\\":1}",${now}]`,
    ]);
    expect(sql.calls[0]![0]).toContain('ON CONFLICT (domain, strategy, scope, day)');
  });
});

describe('weatherStrategies', () => {
  it('finds the paper strategies in the v3 and v4 lineups and reports unknown ids', () => {
    expect(weatherStrategies(WEATHER_PAPER).strategies.map((s) => s.name)).toEqual(['v3-d-2@6', 'v3-fav-2', 'v4-d-2-edge-0.06']);
    expect(weatherStrategies(['v3-nope']).skipped).toEqual([{ strategy: 'v3-nope', reason: 'not in the v3 or v4 lineup' }]);
  });
});
