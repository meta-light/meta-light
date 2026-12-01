import type { Bar, StrategyConfig } from '../../core/types';
import { OrdersStrategy } from '../../core/strategy';
import { type Params as ParamsOf, paramsFor } from '../../core/config';
import { bps, closeMarket, orderConfig } from './templates';

export const config: StrategyConfig = orderConfig({
  strategyName: 'LiquiditySweepReversal',
  strategyType: 'Intraday Reversal',
  instruments: ['BTC-USD', 'ETH-USD', 'SOL-USD'],
  backtestPeriod: { start: '2023-06-01', end: '2026-11-28' },
  granularity: '5m',
  slippage: bps(2.0),
  commission: bps(4.5),
});

interface Sweep {
  long: boolean;
  stop: number;
}

/** Seeded so placebo runs are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const minuteOfDay = (date: string): number => {
  const d = new Date(date);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};

/**
 * Price takes out the extreme of the prior `swingLookback` bars, then within `snapbackBars` closes back through
 * the reclaim level: the swept level itself, or with `reclaim: 'sweep-open'` the sweep bar's open (the gap it
 * left on the way through). Enter on that close with a bracket: stop just past the sweep wick, target at
 * `targetR` times that risk, and a market exit after `maxBars` when set. Shorts mirror longs in long-short.
 *
 * With `placebo` set, sweeps are ignored and entries are drawn at random in the same session with the same
 * stop and target construction, as the control for the real signal.
 */
export class LiquiditySweepReversal extends OrdersStrategy {
  private hist: Record<string, { open: number[]; high: number[]; low: number[]; close: number[] }> = {};
  private held: Record<string, number> = {};
  private rand: (() => number) | null = null;

  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  computeOrders(date: string, bars: Record<string, Bar>, positions: Record<string, number>, nav: number): void {
    const p = paramsFor('liquidity-sweep-reversal', this.config);
    if (p.placebo && !this.rand) this.rand = mulberry32(p.placebo.seed);
    const minute = minuteOfDay(date);
    const inSession = !p.session || (minute >= p.session.start && minute < p.session.end);
    const keep = p.swingLookback + p.snapbackBars + 1;

    for (const inst of this.instruments) {
      const bar = bars[inst];
      if (!bar || !(bar.close > 0)) continue;
      const h = (this.hist[inst] ??= { open: [], high: [], low: [], close: [] });
      h.open.push(bar.open);
      h.high.push(bar.high);
      h.low.push(bar.low);
      h.close.push(bar.close);
      if (h.close.length > keep) for (const xs of Object.values(h)) xs.shift();

      const pos = positions[inst] ?? 0;
      if (pos !== 0) {
        this.held[inst] = (this.held[inst] ?? 0) + 1;
        if (p.maxBars !== null && this.held[inst]! >= p.maxBars) {
          this.cancelAll(inst);
          this.submit(closeMarket(inst, pos));
        }
        continue;
      }
      this.held[inst] = 0;
      if (!inSession || this.hasPending(inst) || h.close.length <= p.swingLookback) continue;

      const sweep = this.rand ? placeboSweep(h, p, this.rand) : findSweep(h, p);
      if (!sweep || (!sweep.long && p.mode !== 'long-short')) continue;
      const close = bar.close;
      const stop = sweep.long ? sweep.stop * (1 - p.stopBuffer) : sweep.stop * (1 + p.stopBuffer);
      const risk = Math.abs(close - stop);
      if (!(risk > 0) || (sweep.long ? stop >= close : stop <= close)) continue;

      const quantity = this.unitsFor(inst, nav * p.size, close);
      if (quantity <= 0) continue;
      this.submit({
        instrument: inst,
        side: sweep.long ? 'buy' : 'sell',
        quantity,
        orderType: 'bracket',
        bracket: {
          takeProfitPrice: sweep.long ? close + p.targetR * risk : close - p.targetR * risk,
          stopLossPrice: stop,
        },
      });
    }
  }
}

type Params = ParamsOf<'liquidity-sweep-reversal'>;
type Hist = { open: number[]; high: number[]; low: number[]; close: number[] };

/** The newest sweep in the snapback window whose reclaim happens on the last bar and not before it. */
export function findSweep(h: Hist, p: Pick<Params, 'swingLookback' | 'snapbackBars' | 'reclaim'>): Sweep | null {
  const i = h.close.length - 1;
  for (let j = i; j >= Math.max(p.swingLookback, i - p.snapbackBars); j--) {
    const swingLow = Math.min(...h.low.slice(j - p.swingLookback, j));
    const swingHigh = Math.max(...h.high.slice(j - p.swingLookback, j));
    for (const long of [true, false]) {
      const swept = long ? h.low[j]! < swingLow : h.high[j]! > swingHigh;
      if (!swept) continue;
      const level = long ? swingLow : swingHigh;
      const reclaim = p.reclaim === 'sweep-open' ? (long ? Math.max(level, h.open[j]!) : Math.min(level, h.open[j]!)) : level;
      const back = (k: number) => (long ? h.close[k]! > reclaim : h.close[k]! < reclaim);
      if (!back(i)) continue;
      let first = true;
      for (let k = j; k < i; k++) if (back(k)) first = false;
      if (!first) continue;
      const wick = long ? Math.min(...h.low.slice(j, i + 1)) : Math.max(...h.high.slice(j, i + 1));
      return { long, stop: wick };
    }
  }
  return null;
}

function placeboSweep(h: Hist, p: Params, rand: () => number): Sweep | null {
  if (rand() >= p.placebo!.rate) return null;
  const long = p.mode !== 'long-short' || rand() < 0.5;
  const from = Math.max(0, h.close.length - 1 - p.snapbackBars);
  return { long, stop: long ? Math.min(...h.low.slice(from)) : Math.max(...h.high.slice(from)) };
}
