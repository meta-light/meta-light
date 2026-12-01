import { type Bar, type FillEngine as CoreFillEngine } from '../core/types';
import { type Broker, OrdersStrategy, type Strategy, WeightsStrategy } from '../core/strategy';
import { Frame } from '../core/frame';
import type { BarData } from './data';
import { type CommissionModel, commissionFromConfig } from './execution/commission';
import { ExecutionSimulator, type LedgerLike, type PreTradeCheck, type PreTradeContext, TargetWeightOrderExecutor } from './execution/simulator';
import { type ExecOrder, type Fill } from './execution/order-types';
import { FillEngine, type FillAt } from './execution/fill-engine';
import { type FullContractSpec, getContractSpec } from './execution/contract-spec';
import { type Slippage, slippageFromConfig } from './execution/slippage';
import { Blotter } from './metrics/blotter';
import { type BenchmarkSummary, computeBenchmarkSummary } from './metrics/benchmark';
import { type MetricResults, PortfolioCalculations } from './metrics/performance';
import { type Series, dropNaN } from './metrics/series';
import { ExecutionRebalanceEngine, type PortfolioRebalancePolicy, RebalanceEngine } from './portfolio/rebalance';
import { FixedBpsWeightCostModel, type WeightCostModel } from './portfolio/weight-cost';
import { FundingCostModel } from './portfolio/funding';
import { applyCatastropheStop, type CatastropheStop } from './risk/catastrophe-stop';
import { applyLiquidation } from './risk/liquidation';
import { type LedgerResult, PortfolioLedger, type PortfolioSnapshot, buildWeightLedger } from './portfolio/ledger';
import { type SeriesLike } from './portfolio/frame-utils';
import { ffillFrame, reindexFrame } from './portfolio/frame-utils';
import { type PortfolioSnapshot as RiskSnapshot, type PreTradeOrder, PreTradeRisk } from './risk/pre-trade';
import { type RiskModel, returnsPreserveGaps } from './risk/base';
import { defaultRiskModel } from './risk/factory';
import { maskWeights } from './universe';

export type WeightExecution = 'fast' | 'orders';

export interface BacktesterOptions {
  cashBuffer?: number;
  weightExecution?: WeightExecution;
  weightCostModel?: WeightCostModel;
  /** Per-bar perp funding rate by instrument, from `fundingPerBar`: charged to longs, credited to shorts. */
  funding?: Frame;
  /**
   * 1 where an instrument is in the universe on that bar, from `membershipMask`. Weights on non-members
   * are moved to members; order strategies can't open or add to a non-member and are closed out of one.
   */
  universe?: Frame;
  liquidation?: { maintenance: (instrument: string) => number };
  catastropheStop?: CatastropheStop;
  fillAt?: FillAt;
  maxVolumeParticipation?: number;
  volumeLookback?: number;
  expectedOpenVolumeFraction?: number;
  slippage?: Slippage;
  commission?: CommissionModel;
  preTradeRisk?: PreTradeRisk;
  riskModel?: RiskModel | null;
  rebalancePolicy?: PortfolioRebalancePolicy;
  benchmarkReturns?: SeriesLike;
  periodsPerYear?: number;
  baseCurrency?: string;
  riskFreeRate?: number;
}

export type BacktestMode = 'weights_fast' | 'weights_orders' | 'orders';

export interface BacktestResult {
  mode: BacktestMode;
  dates: string[];
  nav: number[];
  returns: number[];
  returnsForMetrics?: Series;
  weights: Frame;
  positions: Frame;
  transactionCosts: number[];
  /** Perp funding paid per bar, in currency (negative: received); not part of `transactionCosts`. */
  funding: number[];
  rebalanceFlags: boolean[];
  stats: Record<string, unknown>;
  ledger: LedgerResult;
  fills: Fill[];
  blotter: Blotter;
  metrics: MetricResults;
  benchmark: BenchmarkSummary | null;
  warnings: string[];
  signals: Frame | null;
  targetWeights: Frame | null;
}

type SpecResolver = (instrument: string) => FullContractSpec;

function makeSpecResolver(baseCurrency: string): SpecResolver {
  const cache = new Map<string, FullContractSpec>();
  return (instrument) => {
    const key = instrument.toUpperCase();
    let spec = cache.get(key);
    if (!spec) {
      spec = getContractSpec(key);
      cache.set(key, spec);
    }
    spec.validateSettlementCurrency(baseCurrency);
    return spec;
  };
}

class LedgerAdapter implements LedgerLike<PortfolioSnapshot, LedgerResult> {
  constructor(
    readonly inner: PortfolioLedger,
    private readonly spec: SpecResolver,
  ) {}
  get initialCash(): number {
    return this.inner.initialCash;
  }
  get instruments(): readonly string[] {
    return this.inner.instruments;
  }
  get positions(): Readonly<Record<string, number>> {
    return this.inner.positions;
  }
  get averageEntryPrice(): Readonly<Record<string, number | null>> {
    return this.inner.averageEntryPrice;
  }
  reset(): void {
    this.inner.reset();
  }
  prepareHistory(dates: readonly string[]): void {
    this.inner.prepareHistory(dates);
  }
  observeMark(instrument: string, price: number): void {
    this.inner.observeMark(instrument, price);
  }
  isValidPrice(value: number, instrument: string): boolean {
    return this.inner.isValidPrice(value, instrument);
  }
  adjustCash(amount: number): void {
    this.inner.cash += amount;
  }
  applyFill(fill: Fill): { tradeNotional: number } {
    const { instrument, side, quantity, fillPrice, commission } = fill;
    return this.inner.applyFill({
      instrument,
      side,
      quantity,
      fillPrice,
      commission,
    });
  }
  markToMarket(
    prices: Readonly<Record<string, number>>,
  ): [number, Record<string, number>] {
    const r = this.inner.markToMarket(prices);
    return [r.nav, r.positionValues];
  }
  snapshot(args: {
    prices: Readonly<Record<string, number>>;
    nav: number;
  }): PortfolioSnapshot {
    return this.inner.snapshot(args);
  }
  record(args: {
    date: string;
    nav: number;
    positionValues: Record<string, number>;
    prices: Readonly<Record<string, number>>;
  }): void {
    this.inner.record(args);
  }
  contractSpec(instrument: string): FullContractSpec {
    return this.spec(instrument);
  }
  exposureWeights(args: {
    prices: Readonly<Record<string, number>>;
    nav: number;
  }): Record<string, number> {
    return this.inner.exposureWeights(args);
  }
  result(): LedgerResult {
    return this.inner.result();
  }
}

class PreTradeAdapter implements PreTradeCheck<PortfolioSnapshot> {
  constructor(
    private readonly risk: PreTradeRisk,
    private readonly spec: SpecResolver,
  ) {}
  evaluate(order: ExecOrder, ctx: PreTradeContext<PortfolioSnapshot>) {
    return this.risk.evaluate(
      order as unknown as PreTradeOrder,
      ctx.portfolio as unknown as RiskSnapshot,
      this.spec,
      ctx.pendingOrders as unknown as PreTradeOrder[],
    );
  }
  evaluateBatch(
    orders: readonly ExecOrder[],
    ctx: PreTradeContext<PortfolioSnapshot> & {
      allowCrossInstrumentNetting: boolean;
    },
  ) {
    return this.risk.evaluateBatch(
      orders as unknown as PreTradeOrder[],
      ctx.portfolio as unknown as RiskSnapshot,
      this.spec,
      ctx.pendingOrders as unknown as PreTradeOrder[],
      ctx.allowCrossInstrumentNetting,
    );
  }
}

interface PathResult {
  nav: number[];
  returns: number[];
  returnsForMetrics?: Series;
  weights: Frame;
  positions: Frame;
  transactionCosts: number[];
  /** Perp funding paid per bar, in currency (negative: received); not part of `transactionCosts`. */
  funding: number[];
  rebalanceFlags: boolean[];
  stats: Record<string, unknown>;
  ledger: LedgerResult;
  fills: Fill[];
}

export class Backtester {
  readonly instruments: string[];
  readonly dates: string[];
  readonly periodsPerYear: number;
  readonly baseCurrency: string;
  readonly cashBuffer: number;
  readonly weightExecution: WeightExecution;
  readonly rebalancePolicy: PortfolioRebalancePolicy;
  readonly riskModel: RiskModel | null;
  readonly blotter = new Blotter();
  readonly warnings: string[] = [];
  private readonly spec: SpecResolver;

  constructor(
    readonly strategy: Strategy,
    readonly data: BarData,
    readonly options: BacktesterOptions = {},
  ) {
    const cfg = strategy.config;
    this.instruments = cfg.instruments.slice();
    this.dates = data.dates.slice();
    this.periodsPerYear = Math.max(
      Math.trunc(options.periodsPerYear ?? 252),
      1,
    );
    this.baseCurrency = (options.baseCurrency ?? 'USD').toUpperCase();
    this.cashBuffer = options.cashBuffer ?? 0.05;
    this.weightExecution = options.weightExecution ?? 'fast';
    this.rebalancePolicy =
      options.rebalancePolicy ??
      (cfg.rebalancePolicy as PortfolioRebalancePolicy | undefined) ??
      {};
    this.riskModel =
      options.riskModel === undefined
        ? defaultRiskModel(cfg)
        : options.riskModel;
    this.spec = makeSpecResolver(this.baseCurrency);
    for (const inst of this.instruments) this.spec(inst);
    strategy.data = data;
  }

  get initialCapital(): number {
    return this.strategy.config.initialCapital;
  }

  run(): BacktestResult {
    this.blotter.reset();
    this.warnings.length = 0;
    const strategy = this.strategy;
    let signals: Frame | null = null;
    let targetWeights: Frame | null = null;
    let mode: BacktestMode;
    let path: PathResult;

    if (strategy instanceof OrdersStrategy) {
      mode = 'orders';
      path = this.runOrders(strategy);
    } else if (strategy instanceof WeightsStrategy) {
      signals = this.validate(strategy.computeSignals(), 'signals');
      strategy.signals = signals;
      let weights = this.validate(strategy.computeWeights(), 'weights');
      const mask = this.universeMask();
      if (mask) weights = maskWeights(weights, mask);
      if (this.riskModel) {
        const returns = returnsPreserveGaps(this.feature('adj_close'));
        weights = this.validate(
          this.riskModel.adjust(weights, returns, {
            periodsPerYear: this.periodsPerYear,
          }),
          'weights',
        );
      }
      targetWeights = weights;
      if (this.weightExecution === 'orders') {
        mode = 'weights_orders';
        path = this.runWeightOrders(weights);
      } else {
        mode = 'weights_fast';
        path = this.runWeightsFast(weights);
      }
    } else {
      throw new Error('strategy must extend WeightsStrategy or OrdersStrategy');
    }

    const returnsSeries: Series = {
      index: this.dates.slice(),
      values: path.returns.slice(),
    };
    const metrics = new PortfolioCalculations({
      returns: returnsSeries,
      returnsForMetrics: path.returnsForMetrics,
      weights: path.weights,
      periodsPerYear: this.periodsPerYear,
    }).computeMetricResults({
      strategyType: this.strategy.config.strategyType,
      baseCurrency: this.baseCurrency,
      riskFreeRate: this.options.riskFreeRate,
      executionContext: {
        data_start: this.dates[0],
        data_end: this.dates[this.dates.length - 1],
        initial_capital: this.initialCapital,
      },
    });
    const bench = this.options.benchmarkReturns;
    const benchmark = bench
      ? computeBenchmarkSummary(
          { index: [...bench.index], values: [...bench.values] },
          this.periodsPerYear,
        )
      : null;

    return {
      mode,
      dates: this.dates.slice(),
      ...path,
      blotter: this.blotter,
      metrics,
      benchmark,
      warnings: this.warnings.slice(),
      signals,
      targetWeights,
    };
  }

  private universeMask(): Frame | null {
    const u = this.options.universe;
    return u ? reindexFrame(u, this.dates, this.instruments).fillNaN(0) : null;
  }

  private feature(name: string): Frame {
    return reindexFrame(
      this.data.getFeature(name),
      this.dates,
      this.instruments,
    );
  }

  private validate(frame: Frame, name: string): Frame {
    const label = name[0]!.toUpperCase() + name.slice(1);
    if (!frame.index.length || !frame.columns.length)
      throw new Error(`${label} must not be empty`);
    if (new Set(frame.index).size !== frame.index.length)
      throw new Error(`${label} index contains duplicate timestamps`);
    if (new Set(frame.columns).size !== frame.columns.length)
      throw new Error(`${label} columns contain duplicate instruments`);
    const sameIndex =
      frame.index.length === this.dates.length &&
      frame.index.every((d, i) => d === this.dates[i]);
    if (!sameIndex) {
      throw new Error(
        `${label} index must exactly match the market-data index (${this.dates.length} rows expected, got ${frame.index.length})`,
      );
    }
    const missing = this.instruments.filter((c) => !frame.columns.includes(c));
    const unexpected = frame.columns.filter(
      (c) => !this.instruments.includes(c),
    );
    if (missing.length || unexpected.length) {
      throw new Error(
        `${label} columns must exactly match the strategy universe; missing=${JSON.stringify(missing)}, unexpected=${JSON.stringify(unexpected)}`,
      );
    }
    const out = reindexFrame(frame, this.dates, this.instruments);
    if (!out.values.every((row) => row.every(Number.isFinite)))
      throw new Error(`${label} must contain only finite numeric values`);
    return out;
  }

  private static accountingReturns(prices: Frame): Frame {
    const filled = ffillFrame(prices).pctChange();
    return filled.map((v, r, c) => {
      const p = prices.values[r]![c]!;
      if (Number.isNaN(p)) return NaN;
      return r === 0 ? 0 : v;
    });
  }

  private makeFillEngine(fillAt: FillAt): FillEngine {
    const o = this.options;
    const cfg = this.strategy.config;
    return new FillEngine({
      slippage:
        o.slippage ??
        slippageFromConfig(
          cfg.slippage as Parameters<typeof slippageFromConfig>[0],
        ),
      commission:
        o.commission ??
        commissionFromConfig(
          cfg.commission as Parameters<typeof commissionFromConfig>[0],
        ),
      fillAt,
      maxVolumeParticipation: o.maxVolumeParticipation,
      volumeLookback: o.volumeLookback,
      expectedOpenVolumeFraction: o.expectedOpenVolumeFraction,
      notionalFn: (instrument, price, quantity) =>
        this.spec(instrument).notional(quantity, price),
    });
  }

  private makeSimulator(fillEngine: FillEngine, preTradeRisk: PreTradeRisk) {
    const ledger = new LedgerAdapter(
      new PortfolioLedger({
        initialCash: this.initialCapital,
        instruments: this.instruments,
        contractSpecResolver: this.spec,
        settlementCurrency: this.baseCurrency,
      }),
      this.spec,
    );
    const simulator = new ExecutionSimulator<PortfolioSnapshot, LedgerResult>({
      fillEngine,
      ledger,
      preTradeRisk: new PreTradeAdapter(preTradeRisk, this.spec),
    });
    return { ledger, simulator };
  }

  private withFunding(model: WeightCostModel): WeightCostModel {
    return this.options.funding ? new FundingCostModel(model, this.options.funding) : model;
  }

  private simulatorFrames() {
    const close = this.feature('close');
    const pick = (name: string): Frame => {
      const f = this.feature(name);
      return f.map((v, r, c) => (Number.isNaN(v) ? close.values[r]![c]! : v));
    };
    return {
      close,
      open: pick('open'),
      high: pick('high'),
      low: pick('low'),
      volume: this.feature('volume'),
    };
  }

  private costsFromFills(fills: readonly Fill[]): number[] {
    const pos = new Map(this.dates.map((d, i) => [d, i]));
    const out = new Array<number>(this.dates.length).fill(0);
    for (const f of fills) {
      const i = pos.get(f.timestamp);
      if (i === undefined) continue;
      let cost = f.commission;
      if (f.theoreticalPrice != null)
        cost += Math.abs(
          this.spec(f.instrument).pnl(
            f.quantity,
            f.theoreticalPrice,
            f.fillPrice,
          ),
        );
      out[i]! += cost;
    }
    return out;
  }

  private recordFill(fill: Fill, tradeNotional: number): void {
    this.blotter.recordTrade({
      orderId: fill.orderId,
      instrument: fill.instrument,
      side: fill.side,
      quantity: fill.quantity,
      price: fill.fillPrice,
      tradeValue: tradeNotional,
      timestamp: fill.timestamp,
      transactionCost: fill.commission,
      slippage: fill.slippage,
      theoreticalPrice: fill.theoreticalPrice,
      fillStatus: fill.orderStatus,
    });
  }

  private ordersPathResult(
    result: LedgerResult,
    fillEngine: FillEngine,
    funding: number[],
    extra: Pick<PathResult, 'rebalanceFlags' | 'stats'>,
  ): PathResult {
    const nav = result.nav;
    const navReturns: Series = {
      index: this.dates.slice(),
      values: nav.map((v, i) => (i === 0 ? NaN : v / nav[i - 1]! - 1)),
    };
    const fills = fillEngine.fillHistory.slice();
    this.blotter.recordEngineOrders(fillEngine.orderHistory);
    return {
      nav,
      returns: result.returns,
      returnsForMetrics: dropNaN(navReturns),
      weights: result.exposureWeights,
      positions: result.positions,
      transactionCosts: this.costsFromFills(fills),
      funding,
      ledger: result,
      fills,
      ...extra,
    };
  }

  private runWeightsFast(weights: Frame): PathResult {
    const close = this.feature('adj_close');
    const target = weights
      .shift(1)
      .fillNaN(0)
      .map((v) => v * (1 - this.cashBuffer));
    const accRet = Backtester.accountingReturns(close);
    const engine = new RebalanceEngine(this.rebalancePolicy, {
      periodsPerYear: this.periodsPerYear,
    });
    const reb = engine.run(target, accRet, this.options.benchmarkReturns);
    this.warnings.push(...engine.warnings);
    let portfolioReturns = reb.portfolioReturns;
    if (!portfolioReturns.length) {
      portfolioReturns = reb.returnWeights.values.map((row, r) =>
        row.reduce((s, w, c) => {
          const a = accRet.values[r]![c]!;
          return s + w * (Number.isNaN(a) ? 0 : a);
        }, 0),
      );
    }
    let { actualWeights, rebalanceFlags, returnWeights } = reb;
    if (this.options.catastropheStop) {
      const { open, high, low, close: raw } = this.simulatorFrames();
      const cs = applyCatastropheStop({
        returnWeights, actualWeights, portfolioReturns, rebalanceFlags,
        open, high, low, close: raw, stop: this.options.catastropheStop,
      });
      ({ returnWeights, actualWeights, portfolioReturns, rebalanceFlags } = cs);
      if (cs.hits.length) this.warnings.push(`catastrophe stop hit ${cs.hits.length} time(s)`);
    }
    if (this.options.liquidation) {
      const { open, high, low, close: raw } = this.simulatorFrames();
      const liq = applyLiquidation({
        returnWeights, actualWeights, portfolioReturns, rebalanceFlags,
        open, high, low, close: raw, maintenance: this.options.liquidation.maintenance,
      });
      ({ actualWeights, portfolioReturns, rebalanceFlags } = liq);
      if (liq.at !== null) this.warnings.push(`liquidated on ${this.dates[liq.at]}; flat after`);
    }
    const built = buildWeightLedger({
      actualWeights,
      portfolioReturns,
      prices: close,
      initialCapital: this.initialCapital,
      rebalanceFlags,
      costModel: this.withFunding(this.options.weightCostModel ?? new FixedBpsWeightCostModel(1)),
      contractSpecResolver: this.spec,
      settlementCurrency: this.baseCurrency,
    });
    this.recordWeightTrades(
      built.positionChanges,
      close,
      built.costBreakdown.transactionCosts,
    );
    const ledger = built.ledger;
    const funding = built.costBreakdown.funding ?? built.costBreakdown.totalCost.map(() => 0);
    return {
      nav: ledger.nav,
      returns: ledger.returns,
      weights: ledger.weights,
      positions: ledger.positions,
      transactionCosts: built.costBreakdown.totalCost.map((c, i) => c - funding[i]!),
      funding,
      rebalanceFlags,
      stats: { ...reb.stats },
      ledger,
      fills: [],
    };
  }

  private recordWeightTrades(changes: Frame, close: Frame, costs: Frame): void {
    const rows: Parameters<Blotter['recordTradesBulk']>[0][number][] = [];
    for (const inst of changes.columns) {
      const c = changes.colIndex(inst);
      changes.index.forEach((date, r) => {
        const dq = changes.values[r]![c]!;
        if (!dq || Number.isNaN(dq)) return;
        const price = close.at(date, inst);
        const cost =
          costs.has(date) && costs.colIndex(inst) >= 0
            ? costs.at(date, inst)
            : NaN;
        rows.push({
          timestamp: date,
          instrument: inst,
          side: dq > 0 ? 'buy' : 'sell',
          quantity: Math.abs(dq),
          price,
          tradeValue: Math.abs(dq * price),
          transactionCost: Number.isNaN(cost) ? 0 : cost,
        });
      });
    }
    rows.forEach((row, i) => {
      row.orderId = `order_${i}`;
      row.tradeId = `trade_${i}`;
    });
    const pos = new Map(this.dates.map((d, i) => [d, i]));
    rows.sort((a, b) => pos.get(a.timestamp)! - pos.get(b.timestamp)!);
    if (rows.length) this.blotter.recordTradesBulk(rows);
  }

  private runOrders(strategy: OrdersStrategy): PathResult {
    const fillEngine = this.makeFillEngine(this.options.fillAt ?? 'open');
    const { ledger, simulator } = this.makeSimulator(
      fillEngine,
      this.options.preTradeRisk ?? new PreTradeRisk(),
    );
    const broker: Broker = {
      fillEngine: fillEngine as unknown as CoreFillEngine,
      getAverageEntryPrice: (inst) => ledger.averageEntryPrice[inst] ?? null,
      contractSpec: (inst) => this.spec(inst),
    };
    strategy.broker = broker;
    const mask = this.universeMask();
    const rows = new Map(this.dates.map((d, i) => [d, i]));
    let row = -1;
    const member = (inst: string): boolean => row < 0 || mask!.values[row]![mask!.colIndex(inst)]! > 0;
    if (mask)
      fillEngine.preSubmitCheck = (order) => {
        if (member(order.instrument)) return null;
        const held = ledger.positions[order.instrument] ?? 0;
        const after = held + (order.side === 'buy' ? order.quantity : -order.quantity);
        return Math.abs(after) > Math.abs(held) ? `${order.instrument} is not in the universe` : null;
      };
    const result = simulator.run({
      ...this.simulatorFrames(),
      ...(this.options.funding && { funding: this.options.funding }),
      ...(this.options.liquidation && { liquidation: this.options.liquidation }),
      onBar: (date, bars, positions, nav) => {
        row = rows.get(date) ?? -1;
        strategy.computeOrders(
          date,
          bars as unknown as Record<string, Bar>,
          positions,
          nav,
        );
        if (!mask) return;
        for (const [inst, qty] of Object.entries(ledger.positions)) {
          if (!qty || member(inst) || !Number.isFinite(bars[inst]?.close ?? NaN)) continue;
          fillEngine.cancelAll({ instrument: inst });
          fillEngine.submit({ instrument: inst, side: qty > 0 ? 'sell' : 'buy', quantity: Math.abs(qty), orderType: 'market', tag: 'universe exit' });
        }
      },
      onFill: (fill, notional) => this.recordFill(fill, notional),
    });
    if (simulator.liquidatedAt !== null) this.warnings.push(`liquidated on ${simulator.liquidatedAt}; flat after`);
    return this.ordersPathResult(result, fillEngine, simulator.fundingPaid, {
      rebalanceFlags: new Array<boolean>(this.dates.length).fill(false),
      stats: {},
    });
  }

  private runWeightOrders(weights: Frame): PathResult {
    const close = this.feature('close');
    const target = weights.map((v) => v * (1 - this.cashBuffer));
    const planner = new ExecutionRebalanceEngine(this.rebalancePolicy, {
      dates: close.index,
      instruments: this.instruments,
      periodsPerYear: this.periodsPerYear,
      benchmarkReturns: this.options.benchmarkReturns,
    });
    const fillAt =
      this.options.fillAt ?? (planner.policy.rebalanceAt as FillAt);
    const fillEngine = this.makeFillEngine(fillAt);
    const preTrade =
      this.options.preTradeRisk ??
      new PreTradeRisk({ maxMarginUtilization: 1.0 });
    const { simulator } = this.makeSimulator(fillEngine, preTrade);
    const executor = new TargetWeightOrderExecutor({
      targetWeights: target,
      simulator: simulator as unknown as ExecutionSimulator,
      rebalanceEngine: planner,
    });
    const result = simulator.run({
      ...this.simulatorFrames(),
      ...(this.options.funding && { funding: this.options.funding }),
      ...(this.options.liquidation && { liquidation: this.options.liquidation }),
      onBar: (date, bars, positions, nav) => {
        executor.onBar(date, bars, positions, nav);
      },
      onFill: (fill, notional) => {
        executor.onFill(fill, notional);
        this.recordFill(fill, notional);
      },
    });
    if (simulator.liquidatedAt !== null) this.warnings.push(`liquidated on ${simulator.liquidatedAt}; flat after`);
    return this.ordersPathResult(result, fillEngine, simulator.fundingPaid, {
      rebalanceFlags: planner.plannedExecutionFlags.slice(),
      stats: {
        ...planner.stats,
        decisionFlags: planner.decisionFlags.slice(),
        submissionFlags: planner.submissionFlags.slice(),
        fillFlags: planner.fillFlags.slice(),
      },
    });
  }
}
