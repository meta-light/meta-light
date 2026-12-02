import { insertRows, MAX_PARAMS, type Sql, upsert } from '../database/sql';
import { recorderStatements } from '../database/recorder';
import { sqlStore } from '../trading/data/store';
import { runJobs } from './collectors';
import { type MergeMining, saveNock } from './nock';
import { summarize } from './updown';

function fakeSql(answers: Record<string, unknown[]> = {}): Sql & { calls: { query: string; params: unknown[] }[] } {
  const calls: { query: string; params: unknown[] }[] = [];
  return {
    calls,
    async run(query, params = []) {
      calls.push({ query, params });
    },
    async all<T>(query: string, params: unknown[] = []): Promise<T[]> {
      calls.push({ query, params });
      const hit = Object.keys(answers).find((k) => query.startsWith(k));
      return (hit ? answers[hit] : []) as T[];
    },
  };
}

describe('insertRows', () => {
  it('chunks under the D1 parameter cap', async () => {
    const sql = fakeSql();
    const rows = Array.from({ length: 25 }, (_, i) => [i, `a${i}`, i * 2, null, 'x', 'y', 'z', 'w', 'v']);
    const n = await insertRows(sql, 't', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'], rows, 'ON CONFLICT DO NOTHING');
    expect(n).toBe(25);
    expect(sql.calls.map((c) => c.params.length)).toEqual([99, 99, 27]);
    for (const c of sql.calls) {
      expect(c.params.length).toBeLessThanOrEqual(MAX_PARAMS);
      expect(c.query.match(/\?/g)!.length).toBe(c.params.length);
      expect(c.query).toMatch(/^INSERT INTO t \(a, b, c, d, e, f, g, h, i\) VALUES \(.+\) ON CONFLICT DO NOTHING$/);
    }
    expect(sql.calls.flatMap((c) => c.params)).toEqual(rows.flat());
  });

  it('writes nothing for no rows', async () => {
    const sql = fakeSql();
    expect(await insertRows(sql, 't', ['a'], [])).toBe(0);
    expect(sql.calls).toEqual([]);
  });

  it('builds upsert clauses', () => {
    expect(upsert(['a', 'b'], ['a', 'b', 'c', 'd'])).toBe('ON CONFLICT (a, b) DO UPDATE SET c = excluded.c, d = excluded.d');
    expect(upsert(['a'], ['a'])).toBe('ON CONFLICT (a) DO NOTHING');
  });
});

describe('recorder schema', () => {
  it('splits into idempotent statements', () => {
    const s = recorderStatements();
    expect(s.length).toBe(10);
    for (const q of s) expect(q).toMatch(/^CREATE (TABLE|INDEX) IF NOT EXISTS/);
  });
});

describe('updown book summary', () => {
  it('finds the best quotes whatever the level order and sums the size near them', () => {
    const lv = (price: string, size: string) => ({ price, size });
    expect(summarize({ bids: [lv('0.01', '1000'), lv('0.68', '300'), lv('0.69', '35'), lv('0.6', '9')], asks: [lv('0.99', '1000'), lv('0.71', '500'), lv('0.7', '373')] })).toEqual({
      bestBid: 0.69,
      bestAsk: 0.7,
      bidSize: 35,
      askSize: 373,
      bidDepth: 335,
      askDepth: 873,
    });
    expect(summarize({ bids: [], asks: [] })).toEqual({ bestBid: null, bestAsk: null, bidSize: 0, askSize: 0, bidDepth: 0, askDepth: 0 });
  });
});

describe('sqlStore', () => {
  it('splits large values into parts and reassembles them', async () => {
    const sql = fakeSql();
    const value = 'x'.repeat(1_200_000);
    await sqlStore(sql).put('k', value);
    const inserts = sql.calls.filter((c) => c.query.startsWith('INSERT'));
    expect(sql.calls[0]!.query).toMatch(/^DELETE FROM fetch_cache/);
    expect(inserts.map((c) => [c.params[1], c.params[2]])).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
    ]);
    const rows = inserts.map((c) => ({ part: c.params[1], parts: c.params[2], value: c.params[3] }));
    expect(await sqlStore(fakeSql({ SELECT: rows })).get('k')).toBe(value);
  });

  it('treats a partial write as a miss', async () => {
    const rows = [{ part: 0, parts: 2, value: 'a' }];
    expect(await sqlStore(fakeSql({ SELECT: rows })).get('k')).toBeNull();
    expect(await sqlStore(fakeSql()).get('k')).toBeNull();
  });
});

describe('saveNock', () => {
  const payload: MergeMining = {
    tipHeight: 188161,
    pearlWindows: {
      h24: { pearlBlocks: 424, tagged: 174, matched: 48, share: 0.41 },
      d7: { pearlBlocks: 3219, tagged: 1379, matched: 433, share: 0.428 },
    },
    miners: [
      { address: 'A', declared24h: 188, landed24h: 0, declared7d: 1124, landed7d: 2 },
      { address: 'B', declared24h: 99, landed24h: 24, declared7d: 706, landed7d: 215 },
    ],
    declared: { totalAi: 6987, declaredAi: 6987, share: 1 },
    window2016: { totalAi: 1410, declaredAi: 1410, share: 1 },
    pearl: { taggedBlocks: 19718, matchedPairs: 11028 },
  };

  it('upserts the day summary only', async () => {
    const sql = fakeSql();
    const t = Date.parse('2026-11-23T14:00:00Z');
    expect(await saveNock(sql, payload, t)).toBe(1);
    expect(sql.calls).toHaveLength(1);
    const [summary] = sql.calls;
    expect(summary!.query).toMatch(/^INSERT INTO nock_merge_mining .* ON CONFLICT \(day\) DO UPDATE SET t = excluded\.t/);
    expect(summary!.params).toEqual([
      '2026-11-23', t, 188161, 424, 174, 48, 0.41, 3219, 1379, 433, 0.428, 6987, 6987, 1, 1410, 1410, 1, 19718, 11028, 2,
    ]);
  });
});

describe('runJobs', () => {
  it('isolates failures', async () => {
    const sql = fakeSql();
    const results = await runJobs(
      sql,
      {
        good: async () => 3,
        bad: async () => {
          throw new Error('boom');
        },
      },
      5000,
    );
    expect(results.map((r) => [r.job, r.ok, r.rows, r.error])).toEqual([
      ['good', true, 3, undefined],
      ['bad', false, 0, 'boom'],
    ]);
    expect(sql.calls).toHaveLength(0);
  });
});
