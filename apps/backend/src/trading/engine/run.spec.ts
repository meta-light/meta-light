import type { DataBar, SeriesPoint } from './data';
import { REGISTRY, type StrategyEntry } from './registry';
import { type BarRequest, runStrategy } from './run';
import { Frame } from '../core/frame';
import { FixedBpsWeightCostModel, solveRecursiveWeightCosts } from './portfolio/weight-cost';
import { FixedBpsSlippage } from './execution/slippage';
import { FundingCostModel, type FundingRate, fundingPerBar } from './portfolio/funding';

const START = '2022-01-01';
const DAYS = 600;

function syntheticBars(seed: number, days = DAYS): DataBar[] {
  let s = seed;
  const rand = (): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const bars: DataBar[] = [];
  const day0 = Date.parse(`${START}T00:00:00Z`);
  let close = 50 + seed * 10;
  for (let i = 0; i < days; i++) {
    const open = close;
    const drift = Math.sin(i / 60) * 0.004;
    close = open * (1 + drift + (rand() - 0.5) * 0.06);
    bars.push({
      timestamp: new Date(day0 + i * 86_400_000).toISOString().slice(0, 10),
      open,
      high: Math.max(open, close) * (1 + rand() * 0.02),
      low: Math.min(open, close) * (1 - rand() * 0.02),
      close,
      volume: 1_000_000 * (0.5 + rand()),
    });
  }
  return bars;
}

const GENERIC = [
  'BTC-USD',
  'ETH-USD',
  'AAPL',
  'SOL-USD',
  'MSFT',
  'XAU',
  'NVDA',
];

function assetsFor(entry: StrategyEntry): string[] {
  if (entry.fixedUniverse || entry.assetClass) return entry.config.instruments;
  return GENERIC.slice(0, entry.minAssets);
}

// Offline stand-in for every external series: one point a day, cycling through a wide range.
const fetchSeries = async (): Promise<SeriesPoint[]> =>
  syntheticBars(7).map((b, i) => [b.timestamp, 0.5 + (i % 50) / 10]);

const syntheticOpenInterest = async (_asset: string, from: number, to: number): Promise<[number, number][]> => {
  const out: [number, number][] = [];
  for (let t = from; t < to; t += 3_600_000) out.push([t, 1e6 * (1 + 0.1 * Math.sin(t / 36e6))]);
  return out;
};

const syntheticFunding = async (asset: string, from: number, to: number): Promise<FundingRate[]> => {
  const out: FundingRate[] = [];
  const tilt = asset.length % 5;
  for (let t = from + 3_600_000; t < to; t += 3_600_000) out.push([t, 1e-5 * (tilt + Math.sin(t / 864e6))]);
  return out;
};

function barsFor(assets: string[]): Record<string, DataBar[]> {
  return Object.fromEntries(assets.map((a, i) => [a, syntheticBars(i + 1)]));
}

describe('registry', () => {
  it('lists every weights and orders template once', () => {
    const ids = [...REGISTRY.keys()];
    expect(ids).toHaveLength(66);
    expect(
      ids.filter((id) => REGISTRY.get(id)!.mode === 'weights'),
    ).toHaveLength(45);
    for (const id of [
      'sma-crossover',
      'signal-confluence',
      'liquidity-based',
      'sma-daily',
      'market-sma-cross',
    ])
      expect(REGISTRY.has(id), id).toBe(true);
  });

  it('builds strategies of the declared mode', () => {
    for (const entry of REGISTRY.values()) {
      const s = entry.create(entry.config);
      expect(s.constructor.name.length, entry.id).toBeGreaterThan(0);
      expect('computeOrders' in s, entry.id).toBe(entry.mode === 'orders');
    }
  });
});

describe('runStrategy on synthetic bars', () => {
  it.each([...REGISTRY.keys()])('%s runs end to end', async (id) => {
    const entry = REGISTRY.get(id)!;
    const assets = assetsFor(entry);
    const { config, result } = await runStrategy({
      strategy: id,
      assets,
      start: START,
      end: '2030-01-01',
      capital: 50_000,
      bars: barsFor(assets),
      fetchSeries,
      ...(entry.needsFunding && { fetchFunding: syntheticFunding }),
      ...(entry.needsOpenInterest && { fetchOpenInterest: syntheticOpenInterest }),
    });

    expect(config.instruments).toEqual(assets);
    expect(config.initialCapital).toBe(50_000);
    expect(config.benchmarkSymbol).toBe(assets[0]);
    expect(result.dates).toHaveLength(DAYS);
    expect(result.nav).toHaveLength(DAYS);
    expect(result.nav.every(Number.isFinite), 'finite NAV').toBe(true);
    expect(result.nav[0]).toBeCloseTo(50_000, 0);
    expect(result.benchmark).not.toBeNull();
    expect(result.mode.startsWith(entry.mode)).toBe(true);
  });

  it('runs a single-asset template on any ticker', async () => {
    const { result } = await runStrategy({
      strategy: 'sma-crossover',
      assets: ['DOGE-USD'],
      bars: { 'DOGE-USD': syntheticBars(9) },
      start: START,
      end: '2030-01-01',
    });
    expect(result.positions.columns).toEqual(['DOGE-USD']);
    const traded = result.positions.values.some((row) =>
      row.some((v) => v !== 0),
    );
    expect(traded, 'took a position').toBe(true);
  });

  it('charges weights strategies the passed costs as turnover bps', async () => {
    const run = (costs?: Parameters<typeof runStrategy>[0]['costs']) =>
      runStrategy({
        strategy: 'sma-crossover',
        assets: ['DOGE-USD'],
        bars: { 'DOGE-USD': syntheticBars(9) },
        start: START,
        end: '2030-01-01',
        ...(costs && { costs }),
      }).then((r) => r.result.transactionCosts.reduce((a, b) => a + b, 0));
    const oneBp = await run();
    const fifteen = await run({
      commission: { type: 'fixed_bps', bps: 10 },
      slippage: { type: 'fixed_bps', bps: 5 },
    });
    expect(oneBp).toBeGreaterThan(0);
    // Costs shrink NAV, which shrinks later trades, so it lands just under 15x.
    expect(fifteen / oneBp).toBeGreaterThan(13);
    expect(fifteen / oneBp).toBeLessThan(15.01);
  });

  it('trims bars to the period (end exclusive)', async () => {
    const { result } = await runStrategy({
      strategy: 'sma-daily',
      assets: ['AAPL'],
      bars: { AAPL: syntheticBars(1) },
      start: '2022-03-01',
      end: '2022-04-01',
    });
    expect(result.dates[0]).toBe('2022-03-01');
    expect(result.dates.at(-1)).toBe('2022-03-31');
  });

  it('asks fetchBars for each asset with the period and interval', async () => {
    const requests: BarRequest[] = [];
    await runStrategy({
      strategy: 'intraday-1h-sma-trend',
      assets: ['ETH-USD', 'BTC-USD'],
      start: START,
      end: '2023-01-01',
      fetchBars: async (req) => {
        requests.push(req);
        return syntheticBars(requests.length);
      },
    });
    expect(requests).toEqual([
      { asset: 'ETH-USD', start: START, end: '2023-01-01', interval: '1h' },
      { asset: 'BTC-USD', start: START, end: '2023-01-01', interval: '1h' },
    ]);
  });

  it('warns when an FX or futures template gets other symbols', async () => {
    const { result } = await runStrategy({
      strategy: 'fx-time-series-momentum',
      assets: ['EURUSD=X', 'AAPL'],
      bars: barsFor(['EURUSD=X', 'AAPL']),
    });
    expect(result.warnings[0]).toMatch(/fx symbols.*AAPL/);
  });
});

describe('runStrategy rejects bad requests', () => {
  const bars = barsFor(GENERIC);

  it.each([
    [{ strategy: 'nope' }, /Unknown strategy "nope"/],
    [
      { strategy: 'cross-sectional-momentum', assets: GENERIC.slice(0, 5) },
      /needs at least 6 assets, got 5/,
    ],
    [
      { strategy: 'pairs-ratio-zscore', assets: GENERIC.slice(0, 3) },
      /at most 2 assets, got 3/,
    ],
    [
      { strategy: 'signal-change-defensive', assets: ['SPY', 'TLT'] },
      /fixed universe/,
    ],
    [{ strategy: 'sma-crossover', assets: [] }, /no assets given/],
    [
      { strategy: 'sma-crossover', assets: ['AAPL', 'AAPL'] },
      /duplicate assets/,
    ],
    [{ strategy: 'sma-crossover', assets: ['ZZZ'] }, /No bars given for ZZZ/],
    [
      {
        strategy: 'sma-crossover',
        assets: ['AAPL'],
        start: '2030-01-01',
        end: '2031-01-01',
      },
      /No bars for AAPL between/,
    ],
  ])('%o', async (opts, error) => {
    await expect(runStrategy({ bars, ...opts })).rejects.toThrow(error);
  });

  it('needs a data source', async () => {
    await expect(
      runStrategy({ strategy: 'sma-crossover', assets: ['AAPL'] }),
    ).rejects.toThrow(/pass either bars or fetchBars/);
  });
});

describe('solveRecursiveWeightCosts', () => {
  it('converges when costs leave net NAV far below gross NAV', () => {
    const n = 200;
    const index = Array.from({ length: n }, (_, i) => `t${i}`);
    const price = index.map((_, i) => 100 * 1.01 ** i);
    const weight = index.map((_, i) => (i % 2 ? 0.5 : 1));
    const { nav } = solveRecursiveWeightCosts({
      actualWeights: new Frame(index, ['A'], weight.map((w) => [w])),
      prices: new Frame(index, ['A'], price.map((p) => [p])),
      grossReturns: index.map((_, i) => (i ? weight[i - 1]! * 0.01 : 0)),
      initialCapital: 1,
      rebalanceFlags: index.map(() => true),
      costModel: new FixedBpsWeightCostModel(300),
    });
    const gross = index.reduce((g, _, i) => g * (1 + (i ? weight[i - 1]! * 0.01 : 0)), 1);
    expect(nav.at(-1)! / gross).toBeLessThan(0.1);
    expect(Math.min(...nav)).toBeGreaterThan(0);
  });
});

describe('per-asset costs', () => {
  it('charges each column its own bps and the default elsewhere', () => {
    const index = ['t0', 't1'];
    const { transactionCosts } = new FixedBpsWeightCostModel(10, 0, { A: 2 }).compute({
      actualWeights: new Frame(index, ['A', 'B'], [[0.5, 0.5], [0.5, 0.5]]),
      prices: new Frame(index, ['A', 'B'], [[100, 100], [100, 100]]),
      nav: [1000, 1000],
      rebalanceFlags: [true, true],
    });
    expect(transactionCosts.values[0]![0]).toBeCloseTo(500 * 0.0002);
    expect(transactionCosts.values[0]![1]).toBeCloseTo(500 * 0.001);
  });

  it('slips each instrument by its own bps', () => {
    const slip = new FixedBpsSlippage(5, { A: 1 });
    const bar = { timestamp: 't', open: 100, high: 100, low: 100, close: 100, volume: 1 };
    expect(slip.compute(100, 1, 'buy', bar, 'A')).toBeCloseTo(100.01);
    expect(slip.compute(100, 1, 'sell', bar, 'B')).toBeCloseTo(99.95);
  });
});

describe('perp funding', () => {
  const H = 3_600_000;
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const hours = (n: number) => Array.from({ length: n }, (_, i) => new Date(t0 + i * H).toISOString());

  it('books each payment in the bar whose hour it settles', () => {
    const dates = hours(3);
    const frame = fundingPerBar(dates, { A: [[t0 + H + 51, 0.001], [t0 + 2 * H - 3, 0.002], [t0, 0.5]] }, H);
    expect(frame.values.map((r) => r[0])).toEqual([0.001, 0.002, 0]);
  });

  it('charges a long and credits a short on the prior bar weights and NAV', () => {
    const index = ['t0', 't1'];
    const { totalCost, transactionCosts, funding } = new FundingCostModel(
      new FixedBpsWeightCostModel(0),
      new Frame(index, ['A', 'B'], [[0, 0], [0.001, 0.001]]),
    ).compute({
      actualWeights: new Frame(index, ['A', 'B'], [[1, -0.5], [1, -0.5]]),
      prices: new Frame(index, ['A', 'B'], [[1, 1], [1, 1]]),
      nav: [1000, 1100],
      rebalanceFlags: [false, false],
    });
    expect(transactionCosts.values[1]![0]).toBeCloseTo(1);
    expect(transactionCosts.values[1]![1]).toBeCloseTo(-0.5);
    expect(totalCost).toEqual([0, 0.5]);
    expect(funding).toEqual([0, 0.5]);
  });

  it('lets a funding credit raise NAV', () => {
    const index = ['t0', 't1'];
    const { nav } = solveRecursiveWeightCosts({
      actualWeights: new Frame(index, ['A'], [[-1], [-1]]),
      prices: new Frame(index, ['A'], [[1], [1]]),
      grossReturns: [0, 0],
      initialCapital: 1000,
      rebalanceFlags: [false, false],
      costModel: new FundingCostModel(new FixedBpsWeightCostModel(0), new Frame(index, ['A'], [[0], [0.01]])),
    });
    expect(nav[1]).toBeCloseTo(1010);
  });

  describe('as a strategy feature', () => {
    const DAY = 86_400_000;
    const day0 = Date.parse(`${START}T00:00:00Z`);
    const historyFrom = day0 + 10 * DAY;
    const fetchFunding = async (asset: string, from: number, to: number): Promise<FundingRate[]> => {
      if (asset !== 'BTC-USD') return [];
      const out: FundingRate[] = [];
      for (let t = Math.max(from, historyFrom); t < to; t += H) out.push([t, 0.0001 * (1 + (t % 7))]);
      return out;
    };
    const run = async (withFunding: boolean) => {
      const base = REGISTRY.get('sma-crossover')!;
      let strategy: { data: { getFeature(name: string): Frame } } | undefined;
      const entry: StrategyEntry = { ...base, create: (config) => (strategy = base.create(config)) };
      const assets = ['BTC-USD', 'ETH-USD'];
      const out = await runStrategy({
        strategy: base.id,
        entry,
        assets,
        bars: barsFor(assets),
        start: START,
        end: '2030-01-01',
        ...(withFunding && { fetchFunding }),
      });
      return { out, data: strategy!.data };
    };

    it('holds the payments in (t, t + bar] on row t, the numbers the backtest charges', async () => {
      const { data } = await run(true);
      const feature = data.getFeature('funding');
      const dates = feature.index;
      const rates = await fetchFunding('BTC-USD', day0, day0 + DAYS * DAY + 1);
      const charged = fundingPerBar(dates, { 'BTC-USD': rates }, DAY);
      const btc = feature.col('BTC-USD');
      const i = dates.indexOf('2022-01-10');
      const due = (k: number) =>
        rates.filter(([t]) => t > Date.parse(`${dates[k]}T00:00:00Z`) && t <= Date.parse(`${dates[k]}T00:00:00Z`) + DAY).reduce((s, r) => s + r[1], 0);
      expect(due(i)).toBeGreaterThan(0);
      expect(btc[i]).toBeCloseTo(due(i), 12);
      expect(btc[i + 1]).toBeCloseTo(due(i + 1), 12);
      for (let k = i; k < dates.length; k++) expect(btc[k]).toBeCloseTo(charged.values[k]![0]!, 12);
    });

    it('reads NaN before an asset\'s first payment and for an asset with no funding', async () => {
      const { data } = await run(true);
      const feature = data.getFeature('funding');
      const i = feature.index.indexOf('2022-01-10');
      expect(feature.col('BTC-USD').slice(0, i).every(Number.isNaN)).toBe(true);
      expect(Number.isNaN(feature.col('BTC-USD')[i])).toBe(false);
      expect(feature.col('ETH-USD').every(Number.isNaN)).toBe(true);
    });

    it('is absent without fetchFunding', async () => {
      const { data } = await run(false);
      expect(() => data.getFeature('funding')).toThrow('Unknown feature funding');
    });

    it('keeps charging 0, not NaN, where the feature reads NaN', async () => {
      const [unpaid, paid] = await Promise.all([run(false), run(true)]);
      const i = paid.data.getFeature('funding').index.indexOf('2022-01-10');
      expect(paid.out.result.nav.every(Number.isFinite)).toBe(true);
      expect(paid.out.result.nav.slice(0, i + 1)).toEqual(unpaid.out.result.nav.slice(0, i + 1));
    });
  });

  it.each(['sma-crossover', 'market-sma-cross'])('%s pays positive funding while long', async (id) => {
    const run = (rate: number) =>
      runStrategy({
        strategy: id,
        assets: ['BTC-USD'],
        bars: { 'BTC-USD': syntheticBars(3) },
        start: START,
        end: '2030-01-01',
        ...(rate && { fetchFunding: async (_a: string, from: number, to: number) => {
          const out: FundingRate[] = [];
          for (let t = from + H; t < to; t += H) out.push([t, rate]);
          return out;
        } }),
      });
    const [base, paid, credited] = await Promise.all([run(0), run(0.0001), run(-0.0001)]);
    const long = base.result.positions.values.some((r) => r[0]! > 0);
    expect(long, 'took a long').toBe(true);
    expect(paid.result.nav.at(-1)!).toBeLessThan(base.result.nav.at(-1)!);
    const sum = (x: number[]) => x.reduce((a, b) => a + b, 0);
    expect(base.result.funding.every((f) => f === 0)).toBe(true);
    expect(sum(paid.result.funding)).toBeGreaterThan(0);
    expect(sum(credited.result.funding)).toBeLessThan(0);
    expect(credited.result.transactionCosts.every((c) => c >= 0), 'a credit stays out of costs').toBe(true);
    expect(paid.result.warnings.some((w) => w.includes('funding'))).toBe(false);
  });
});
