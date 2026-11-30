import { Frame } from '../core/frame';
import type { DataBar } from '../engine/data';
import { getStrategy } from '../engine/registry';
import { type FetchBars, runStrategy } from '../engine/run';
import { CarryCostModel } from './costs';
import { FixedBpsWeightCostModel } from '../engine/portfolio/weight-cost';
import { comboEntry, hasModeKnob, meanVote, parseRule, vote, votesNeeded } from './combo';
import { parseOverlay, TrendFilter } from '../engine/risk/overlay';
import { cscvPbo } from '../engine/walkforward/overfit';
import { computeCompositeMetrics, fewFoldsWarning, sharpeStandardError } from '../engine/walkforward/sharpe';
import { expand, isProd, knownKnob, label, parseGrid, setPath, withProd } from './grid';
import { neighbours, robustness } from './robust';
import { sweep } from './sweep';
import { walkForward } from './walkforward';

function bars(days = 900): DataBar[] {
  const day0 = Date.parse('2021-01-01T00:00:00Z');
  return Array.from({ length: days }, (_, i) => {
    const close = 100 * (1 + 0.5 * Math.sin(i / 40)) * (1 + i / 2000);
    return {
      timestamp: new Date(day0 + i * 86_400_000).toISOString().slice(0, 10),
      open: close,
      high: close * 1.01,
      low: close * 0.99,
      close,
      volume: 1_000_000,
    };
  });
}

const fetchBars: FetchBars = async () => bars();
const PERIOD = { assets: ['BTC-USD'], interval: '1d', start: '2021-01-01', end: '2023-06-01', fetchBars };

describe('grid', () => {
  it('parses keys, values and their types', () => {
    expect(parseGrid('fast=20,50; fn=SMA,EMA ;entry.kind=market;on=true;x=null')).toEqual({
      fast: [20, 50],
      fn: ['SMA', 'EMA'],
      'entry.kind': ['market'],
      on: [true],
      x: [null],
    });
  });

  it('rejects a malformed term and a repeated key', () => {
    expect(() => parseGrid('fast')).toThrow(/path=v1,v2/);
    expect(() => parseGrid('fast=1;fast=2')).toThrow(/twice/);
  });

  it('expands the cartesian product with nested params', () => {
    const points = expand({ fast: [20, 50], 'entry.kind': ['market', 'limit'] });
    expect(points).toHaveLength(4);
    expect(points[3]).toEqual({
      flat: { fast: 50, 'entry.kind': 'limit' },
      params: { fast: 50, entry: { kind: 'limit' } },
    });
  });

  it('gives one prod point for an empty grid', () => {
    const points = expand({});
    expect(points).toEqual([{ flat: {}, params: {} }]);
    expect(label(points[0]!.flat)).toBe('prod');
  });

  it('sets dotted paths, creating objects on the way', () => {
    const t: Record<string, unknown> = { a: 1 };
    setPath(t, 'b.c.d', 2);
    expect(t).toEqual({ a: 1, b: { c: { d: 2 } } });
  });

  it('accepts a knob by its top segment only', () => {
    const defaults = { fast: 1, entry: { kind: 'market' } };
    expect(knownKnob(defaults, 'entry.takeProfit')).toBe(true);
    expect(knownKnob(defaults, 'fats')).toBe(false);
  });
});

describe('prod baseline', () => {
  const defaults = { fast: 50, slow: 200, entry: { kind: 'market' } };

  it('matches a point against config.ts values by path', () => {
    expect(isProd({ fast: 50, 'entry.kind': 'market' }, defaults)).toBe(true);
    expect(isProd({ fast: 20 }, defaults)).toBe(false);
  });

  it('moves the prod point first or adds one', () => {
    const points = expand({ fast: [20, 50], slow: [200] });
    expect(withProd(points, defaults).map((p) => p.flat.fast)).toEqual([50, 20]);
    expect(withProd(expand({ fast: [10, 20] }), defaults)[0]).toEqual({ flat: {}, params: {} });
    expect(withProd(expand({}), defaults)).toHaveLength(1);
  });
});

function noise(n: number, seed: number, sd = 0.01, drift = 0): number[] {
  let a = seed >>> 0;
  const u = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) + 1) / 4_294_967_297;
  };
  return Array.from({ length: n }, () => drift + sd * Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u()));
}

describe('CSCV PBO', () => {
  it('is near a coin flip when every trial is noise', () => {
    const r = cscvPbo(Array.from({ length: 20 }, (_, i) => noise(2_000, i + 1)), { nBlocks: 10 })!;
    expect(r.splits).toBe(252);
    expect(r.pbo).toBeGreaterThan(0.25);
    expect(r.pbo).toBeLessThan(0.75);
  });

  it('is low when one trial has a real edge', () => {
    const trials = Array.from({ length: 20 }, (_, i) => noise(2_000, i + 1, 0.01, i === 7 ? 0.002 : 0));
    expect(cscvPbo(trials, { nBlocks: 10 })!.pbo).toBeLessThan(0.05);
  });

  it('needs two trials and an even block count', () => {
    expect(cscvPbo([noise(100, 1)])).toBeNull();
    expect(cscvPbo([noise(100, 1), noise(100, 2)], { nBlocks: 5 })).toBeNull();
  });
});

describe('Sharpe standard error', () => {
  it('matches the spread of Sharpe estimates across samples', () => {
    const ppy = 365;
    const srs = Array.from({ length: 400 }, (_, i) => computeCompositeMetrics(noise(500, i + 1, 0.01, 0.0005), 0, ppy).sharpe);
    const m = srs.reduce((s, x) => s + x, 0) / srs.length;
    const spread = Math.sqrt(srs.reduce((s, x) => s + (x - m) ** 2, 0) / (srs.length - 1));
    const se = sharpeStandardError(noise(500, 1, 0.01, 0.0005), ppy);
    expect(se).toBeGreaterThan(spread * 0.85);
    expect(se).toBeLessThan(spread * 1.15);
  });

  it('flags fewer than 24 test folds', () => {
    expect(fewFoldsWarning(4)).toMatch(/only 4 test folds/);
    expect(fewFoldsWarning(24)).toBeNull();
  });
});

describe('walkForward', () => {
  const day0 = Date.parse('2018-01-01T00:00:00Z');
  const dates = Array.from({ length: 1_500 }, (_, i) => new Date(day0 + i * 86_400_000).toISOString());
  const n = dates.length;

  it('picks the trial that leads on train and stitches its test returns', () => {
    const trials = [
      { label: 'prod', returns: noise(n, 1) },
      { label: 'edge', returns: noise(n, 2, 0.01, 0.003) },
      { label: 'flat', returns: noise(n, 3) },
    ];
    const wf = walkForward(trials, dates, noise(n, 4), 0, 365, { trainMonths: 12, testMonths: 6 });
    expect(wf.folds.length).toBeGreaterThanOrEqual(5);
    expect(wf.picks).toEqual([{ label: 'edge', folds: wf.folds.length }]);
    expect(wf.stitched.total).toBeCloseTo(wf.inSampleBest.total, 10);
    expect(wf.rankFailureRate).toBe(0);
    for (const [a, b] of wf.folds.slice(1).map((f, i) => [wf.folds[i]!, f] as const)) {
      expect(a.testEnd < b.testStart).toBe(true);
      expect(a.trainEnd < a.testStart).toBe(true);
    }
  });

  it('switches picks after a regime change, one fold late', () => {
    const half = Math.floor(n / 2);
    const early = noise(n, 5, 0.01).map((r, i) => r + (i < half ? 0.003 : -0.003));
    const late = noise(n, 6, 0.01).map((r, i) => r + (i < half ? -0.001 : 0.003));
    const wf = walkForward(
      [
        { label: 'prod', returns: noise(n, 7) },
        { label: 'early', returns: early },
        { label: 'late', returns: late },
      ],
      dates,
      noise(n, 8),
      0,
      365,
      { trainMonths: 12, testMonths: 6 },
    );
    expect(wf.picks.map((p) => p.label).sort()).toEqual(['early', 'late']);
    const switched = dates[half]!.slice(0, 10);
    const lagging = wf.folds.find((f) => f.testStart <= switched && switched <= f.testEnd)!;
    expect(lagging.pick).toBe('early');
    expect(wf.folds.at(-1)!.pick).toBe('late');
  });

  it('picks on the --select objective', () => {
    const trials = [
      { label: 'steady', returns: noise(n, 2, 0.002, 0.001) },
      { label: 'wild', returns: noise(n, 3, 0.03, 0.006) },
    ];
    const run = (select?: 'sharpe' | 'total' | 'maxDd') =>
      walkForward(trials, dates, noise(n, 4), 0, 365, { trainMonths: 12, testMonths: 6, ...(select && { select }) });
    expect(run().picks).toEqual([{ label: 'steady', folds: run().folds.length }]);
    expect(run('maxDd').picks.map((p) => p.label)).toEqual(['steady']);
    const total = run('total');
    expect(total.select).toBe('total');
    expect(total.picks.map((p) => p.label)).toEqual(['wild']);
    expect(total.inSampleBest.label).toBe('wild');
  });

  it('refuses overlapping test windows and too little data', () => {
    const trials = [
      { label: 'a', returns: noise(n, 1) },
      { label: 'b', returns: noise(n, 2) },
    ];
    expect(() => walkForward(trials, dates, noise(n, 3), 0, 365, { testMonths: 6, stepMonths: 3 })).toThrow(/overlap/);
    expect(() => walkForward(trials, dates.slice(0, 200), noise(200, 3), 0, 365)).toThrow(/no folds fit/);
    expect(() => walkForward(trials.slice(0, 1), dates, noise(n, 3), 0, 365)).toThrow(/at least 2/);
  });
});

describe('combo voting', () => {
  it('mean vote holds the net share of members that agree', () => {
    const f = (v: number[]) => new Frame(['d0', 'd1', 'd2'], ['A'], v.map((x) => [x]));
    const members = [f([1, 1, -1]), f([1, 0, -1]), f([0, -1, 1])];
    expect(meanVote(members, 'long-flat').values.flat()).toEqual([2 / 3, 0, 0]);
    expect(meanVote(members, 'long-short').values.flat()).toEqual([2 / 3, 0, -1 / 3]);
    expect(parseRule('mean')).toBe('mean');
  });

  it('counts votes per rule', () => {
    expect(votesNeeded('all', 3)).toBe(3);
    expect(votesNeeded('any', 3)).toBe(1);
    expect(votesNeeded('majority', 3)).toBe(2);
    expect(votesNeeded('majority', 4)).toBe(3);
    expect(votesNeeded(2, 3)).toBe(2);
    expect(() => votesNeeded(4, 3)).toThrow(/needs 4 votes/);
  });

  it('parses rules', () => {
    expect(parseRule('majority')).toBe('majority');
    expect(parseRule('2')).toBe(2);
    expect(() => parseRule('0')).toThrow();
    expect(() => parseRule('most')).toThrow();
  });

  it('goes long or short on agreement and flat otherwise', () => {
    const f = (row: number[]) => new Frame(['d'], ['A', 'B', 'C', 'D'], [row]);
    const members = [f([0.5, -0.5, 0.5, 0]), f([0.3, -0.3, -0.3, 0]), f([0, -1, 0, 0])];
    expect(vote(members, 2, 'long-short').values[0]).toEqual([1, -1, 0, 0]);
    expect(vote(members, 2, 'long-flat').values[0]).toEqual([1, 0, 0, 0]);
  });

  it('knows which strategies have a mode switch', () => {
    expect(hasModeKnob('macd-trend')).toBe(true);
    expect(hasModeKnob('sma-daily')).toBe(true);
    expect(hasModeKnob('risk-parity-capped')).toBe(false);
  });

  it('runs a long-short combo of weights strategies', async () => {
    const entry = comboEntry({
      members: [getStrategy('macd-trend'), getStrategy('sma-crossover')],
      rule: 'any',
      mode: 'long-short',
      cap: 1,
    });
    const { result } = await runStrategy({ strategy: entry.id, entry, ...PERIOD, capital: 100_000 });
    const w = result.weights.values.map((r) => r[0]!);
    expect(Math.max(...w)).toBeGreaterThan(0.9);
    expect(Math.min(...w)).toBeLessThan(-0.9);
  });

  it('refuses order strategies as members', () => {
    expect(() =>
      comboEntry({ members: [getStrategy('market-sma-cross')], rule: 'any', mode: 'long-flat', cap: 1 }),
    ).toThrow(/weights strategies only/);
  });
});

describe('runStrategy overrides', () => {
  it('merges params and maxPositionSize over the entry config', async () => {
    const entry = getStrategy('sma-daily');
    const run = (extra: object) =>
      runStrategy({ strategy: entry.id, ...PERIOD, capital: 100_000, ...extra }).then((r) => r.result);
    const prod = await run({});
    const tuned = await run({ params: { fast: 10, slow: 30 } });
    const capped = await run({ maxPositionSize: 0.1, params: { cap: 0.1 } });
    expect(tuned.nav.at(-1)).not.toBeCloseTo(prod.nav.at(-1)!, 0);
    expect(Math.max(...capped.weights.values.map((r) => r[0]!))).toBeLessThanOrEqual(0.1 + 1e-9);
  });
});

describe('sweep', () => {
  it('runs one row per point and scores the deflated Sharpe', async () => {
    const { rows, dates, holdReturns, deflatedSharpe } = await sweep({
      entry: getStrategy('sma-daily'),
      grid: { fast: [10, 20], slow: [60] },
      ...PERIOD,
    });
    expect(rows.map((r) => r.label)).toEqual(['prod', 'fast=10 slow=60', 'fast=20 slow=60']);
    expect(rows.map((r) => r.prod)).toEqual([true, false, false]);
    expect(rows[1]!.summary.totalReturn).not.toBeCloseTo(rows[2]!.summary.totalReturn, 4);
    expect(rows[1]!.horizons['1m']?.windows).toBeGreaterThan(0);
    expect(deflatedSharpe).not.toBeNull();
    for (const r of rows) {
      expect(r.returns).toHaveLength(dates.length);
      expect(r.returns.reduce((p, x) => p * (1 + x), 1) - 1).toBeCloseTo(r.summary.totalReturn, 6);
    }
    expect(holdReturns).toHaveLength(dates.length);
  });

  it('labels a grid point that matches config.ts as prod', async () => {
    const { rows } = await sweep({ entry: getStrategy('sma-daily'), grid: { fast: [5, 10], slow: [100] }, ...PERIOD });
    expect(rows.map((r) => r.label)).toEqual(['fast=10 slow=100 (prod)', 'fast=5 slow=100']);
  });

  it('scores a point whose NAV hits zero as a -100% loss on that bar, and keeps other errors as failed', async () => {
    const base = getStrategy('sma-daily');
    const entry = {
      ...base,
      create(config: Parameters<typeof base.create>[0]) {
        const params = (config.params ?? {}) as { fast?: number };
        if (params.fast === 11) throw new Error('target-weight execution requires positive finite NAV; got -3 at 2022-03-01T00:00:00.000Z');
        if (params.fast === 12) throw new Error('some other bug');
        return base.create(config);
      },
    };
    const { rows, dates, failed, ruined } = await sweep({ entry, grid: { fast: [10, 11, 12] }, ...PERIOD });
    expect(rows.map((r) => r.label)).toEqual(['fast=10 (prod)', 'fast=11']);
    expect(ruined.map((p) => p.label)).toEqual(['fast=11']);
    expect(failed.map((p) => p.label)).toEqual(['fast=12']);
    const r = rows[1]!;
    expect(r.summary.totalReturn).toBe(-1);
    expect(r.returns).toHaveLength(dates.length);
    expect(r.returns.filter((x) => x !== 0)).toEqual([-1]);
    expect(dates[r.returns.indexOf(-1)]!.slice(0, 10)).toBe('2022-03-01');
  });

  it('rejects unknown knobs and a mode switch the strategy lacks', async () => {
    const entry = getStrategy('sma-daily');
    await expect(sweep({ entry, grid: { fats: [1] }, ...PERIOD })).rejects.toThrow(/no knob fats/);
    await expect(
      sweep({ entry: getStrategy('risk-parity-capped'), grid: {}, mode: 'long-short', ...PERIOD }),
    ).rejects.toThrow(/long-short/);
  });
});

describe('costs', () => {
  it('charges carry on short weights only, on top of turnover', () => {
    const index = ['d0', 'd1', 'd2'];
    const input = {
      actualWeights: new Frame(index, ['A', 'B'], [[0.5, -0.5], [0.5, -0.5], [0, 0]]),
      prices: new Frame(index, ['A', 'B'], [[10, 10], [10, 10], [10, 10]]),
      nav: [1000, 1000, 1000],
      rebalanceFlags: [true, false, true],
    };
    const turnover = new FixedBpsWeightCostModel(10);
    const base = turnover.compute(input);
    const carried = new CarryCostModel(turnover, { short: 0.365 }, 365).compute(input);
    expect(carried.totalCost.map((c, i) => c - base.totalCost[i]!)).toEqual([0.5, 0.5, 0]);
    expect(carried.transactionCosts.values.map((r) => r[0])).toEqual(base.transactionCosts.values.map((r) => r[0]));
    expect(carried.totalCostPct[0]).toBeCloseTo(base.totalCostPct[0]! + 0.0005, 12);
    expect(() => new CarryCostModel(turnover, { short: -0.1 }, 365)).toThrow(/>= 0/);
  });

  it('charges borrow interest on longs beyond NAV only, split by weight', () => {
    const index = ['d0', 'd1'];
    const input = {
      actualWeights: new Frame(index, ['A', 'B'], [[1.5, 0.5], [0.6, 0.3]]),
      prices: new Frame(index, ['A', 'B'], [[10, 10], [10, 10]]),
      nav: [1000, 1000],
      rebalanceFlags: [false, false],
    };
    const turnover = new FixedBpsWeightCostModel(10);
    const base = turnover.compute(input);
    const carried = new CarryCostModel(turnover, { borrow: 0.365 }, 365).compute(input);
    // d0 borrows 1 × NAV at 0.1%/day = 1, split 3:1; d1 holds 0.9 and borrows nothing.
    const extra = carried.transactionCosts.values.map((r, i) => r.map((c, j) => c - base.transactionCosts.values[i]![j]!));
    expect(extra[0]![0]).toBeCloseTo(0.75, 12);
    expect(extra[0]![1]).toBeCloseTo(0.25, 12);
    expect(extra[1]).toEqual([0, 0]);
    expect(() => new CarryCostModel(turnover, { borrow: -1 }, 365)).toThrow(/borrow/);
  });

  it('flows through sweep: higher bps and short carry lower returns, long-flat ignores carry', async () => {
    const entry = getStrategy('macd-trend');
    const total = async (o: { costBps?: number; shortApr?: number; mode?: 'long-flat' | 'long-short' }) =>
      (await sweep({ entry, grid: {}, ...PERIOD, mode: 'long-short', ...o })).rows[0]!.summary.totalReturn;
    expect(await total({ costBps: 0 })).toBeGreaterThan(await total({ costBps: 50 }));
    expect(await total({ shortApr: 0.5 })).toBeLessThan(await total({}));
    expect(await total({ mode: 'long-flat', shortApr: 0.5 })).toBeCloseTo(await total({ mode: 'long-flat' }), 10);
  });
});

describe('overlay', () => {
  it('trend filter keeps longs only above the SMA and shorts only below it, flat until it forms', () => {
    const index = ['d0', 'd1', 'd2', 'd3', 'd4'];
    // Growth index 1, 1.1, 1.21, 0.968, 0.871; SMA(2) from d1: 1.05, 1.155, 1.089, 0.92.
    const returns = new Frame(index, ['A'], [[NaN], [0.1], [0.1], [-0.2], [-0.1]]);
    const long = new Frame(index, ['A'], index.map(() => [1]));
    const short = new Frame(index, ['A'], index.map(() => [-1]));
    const f = new TrendFilter(2);
    expect(f.adjust(long, returns).values.flat()).toEqual([0, 1, 1, 0, 0]);
    expect(f.adjust(short, returns).values.flat()).toEqual([0, 0, 0, -1, -1]);
  });

  it('rejects unknown knobs and bad values', () => {
    expect(parseOverlay(undefined)).toEqual({ vol: 0, lookback: 30, every: 'W', trend: 0, lev: 1 });
    expect(() => parseOverlay({ lev: 0.5 })).toThrow(/lev/);
    expect(() => parseOverlay({ vl: 0.4 })).toThrow(/no overlay knob vl/);
    expect(() => parseOverlay({ every: 'toString' })).toThrow(/D, W or M/);
    expect(() => parseOverlay({ trend: 1 })).toThrow(/trend/);
  });

  it("sweeps as grid knobs; prod runs config.ts's overlay, and turning it off raises exposure", async () => {
    // The sine bars are too smooth to register any vol, so the vol target needs noise to act on.
    const rets = noise(900, 7, 0.03);
    const noisy: FetchBars = async () => bars().map((b, i) => ({ ...b, close: b.close * (1 + rets[i]!) }));
    const run = { ...PERIOD, fetchBars: noisy };
    const entry = getStrategy('sma-daily');
    const plain = await sweep({ entry, grid: {}, ...run });
    const r = await sweep({ entry, grid: { 'overlay.vol': [0, 0.3], 'overlay.trend': [0, 50] }, ...run });
    expect(r.rows[0]!.label).toBe('overlay.vol=0.3 overlay.trend=0 (prod)');
    expect(r.rows[0]!.returns).toEqual(plain.rows[0]!.returns);
    const off = r.rows.find((x) => x.flat['overlay.vol'] === 0 && x.flat['overlay.trend'] === 0)!;
    const absSum = (xs: number[]) => xs.reduce((a, b) => a + Math.abs(b), 0);
    expect(absSum(off.returns)).toBeGreaterThan(absSum(r.rows[0]!.returns));
    expect(r.rows).toHaveLength(4);
  });

  it('works on combos and refuses orders strategies', async () => {
    const entry = comboEntry({ members: [getStrategy('sma-daily'), getStrategy('macd-trend')], rule: 'mean', mode: 'long-flat', cap: 1 });
    const r = await sweep({ entry, grid: { 'overlay.vol': [0.05] }, ...PERIOD });
    expect(r.rows.map((x) => x.label)).toEqual(['prod', 'overlay.vol=0.05']);
    const member = await sweep({ entry, grid: { 'macd-trend.fast': [8, 12] }, ...PERIOD });
    expect(member.rows.map((x) => x.label)).toEqual(['macd-trend.fast=12 (prod)', 'macd-trend.fast=8']);
    expect(member.rows[0]!.returns).toEqual(r.rows[0]!.returns);
    expect(member.rows[1]!.returns).not.toEqual(member.rows[0]!.returns);
    await expect(sweep({ entry, grid: { fast: [8] }, ...PERIOD })).rejects.toThrow(/prefix a member's config.ts knob/);
    await expect(sweep({ entry, grid: { 'macd-trend.nope': [8] }, ...PERIOD })).rejects.toThrow(/no knob macd-trend.nope/);
    const orders = getStrategy('monthly-rotation-orders');
    await expect(sweep({ entry: orders, grid: { 'overlay.vol': [0.3] }, ...PERIOD })).rejects.toThrow(/overlays adjust weights only/);
  });
});

describe('robustness', () => {
  const grid = { fast: [10, 20, 30], slow: [100, 200] };
  const row = (fast: number, slow: number, sharpe: number) => ({ flat: { fast, slow }, label: `${fast}/${slow}`, sharpe });

  it('finds points one grid step away on a single knob', () => {
    expect(neighbours({ fast: 20, slow: 100 }, grid)).toEqual([
      { fast: 10, slow: 100 },
      { fast: 30, slow: 100 },
      { fast: 20, slow: 200 },
    ]);
    expect(neighbours({}, grid)).toEqual([]);
  });

  it('ranks per market, averages ranks and flags a lone peak', () => {
    const plateau = [row(10, 100, 1.0), row(20, 100, 1.1), row(30, 100, 1.0), row(10, 200, 0.1), row(20, 200, 2.0), row(30, 200, 0.1)];
    const other = plateau.map((r) => ({ ...r, sharpe: r.sharpe - 0.2 }));
    const out = robustness(
      [
        { name: 'a', rows: [{ flat: {}, label: 'prod', sharpe: 0.5 }, ...plateau] },
        { name: 'b', rows: other },
      ],
      grid,
    );
    const by = (l: string) => out.find((r) => r.label === l)!;
    expect(by('20/200').rank).toEqual([1, 1]);
    expect(by('20/200').peak).toBe(true);
    expect(by('20/100').rank).toEqual([2, 2]);
    expect(by('20/100').peak).toBe(false);
    expect(by('20/100').neighbourSharpe).toBeCloseTo((1 + 1 + 2 + 0.8 + 0.8 + 1.8) / 6);
    expect(by('prod').sharpe[1]).toBeNaN();
    expect(by('prod').worstSharpe).toBe(-Infinity);
    expect(Number.isNaN(by('prod').neighbourSharpe)).toBe(true);
    expect(by('prod').meanRank).toBe((5 + 7) / 2);
  });
});
