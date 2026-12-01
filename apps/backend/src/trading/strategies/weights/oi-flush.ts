import { Frame, isNum } from '../../core/frame';
import { type StrategyConfig } from '../../core/types';
import { WeightsStrategy } from '../../core/strategy';
import { paramsFor } from '../../core/config';

/**
 * Needs the engine's `open_interest` feature, which only runs given `fetchOpenInterest`. Hyperliquid serves no
 * OI history, so the backtest reads what the recorder wrote to `hl_perp_ctx`, from 2026-12 on.
 */
export const config: StrategyConfig = {
  strategyName: 'OiFlush',
  strategyType: 'Mean Reversion',
  initialCapital: 100_000,
  instruments: ['BTC-USD', 'ETH-USD', 'SOL-USD'],
  backtestPeriod: { start: '2026-12-01', end: '2027-12-01' },
  benchmarkSymbol: 'BTC-USD',
  benchmarkName: 'Bitcoin buy and hold',
  source: 'hyperliquid',
  granularity: '1h',
  executionMode: 'weights',
  maxPositionSize: 1,
  indicators: [],
};

/**
 * Hyperliquid has no market-wide liquidation feed, so a sharp drop in open interest stands in for one. When OI
 * falls `oiDrop` or more over `window` bars while price falls `priceDrop` or more, longs were flushed: buy the
 * dip and hold `hold` bars. With `fadeSqueezes`, the mirror case (OI down, price up: shorts squeezed) goes short.
 * Each live position is `size` of the book, scaled down together when they'd sum past gross 1.
 */
export class OiFlush extends WeightsStrategy {
  constructor(cfg: StrategyConfig = config) {
    super(cfg);
  }

  computeSignals(): Frame {
    const p = paramsFor('oi-flush', this.config);
    const close = this.data.getFeature('adj_close');
    const oi = this.data.getFeature('open_interest');
    const { index, columns } = close;
    const values = index.map(() => columns.map(() => 0));
    columns.forEach((c, j) => {
      const o = oi.colIndex(c);
      let side = 0;
      let left = 0;
      for (let i = 0; i < index.length; i++) {
        if (i >= p.window) {
          const oiChg = ratio(oi.values[i]![o]!, oi.values[i - p.window]![o]!);
          const pxChg = ratio(close.values[i]![j]!, close.values[i - p.window]![j]!);
          if (isNum(oiChg) && isNum(pxChg) && oiChg <= -p.oiDrop) {
            if (pxChg <= -p.priceDrop) [side, left] = [1, p.hold];
            else if (p.fadeSqueezes && pxChg >= p.priceDrop) [side, left] = [-1, p.hold];
          }
        }
        values[i]![j] = left > 0 ? side : 0;
        if (left > 0) left--;
      }
    });
    return new Frame(index, columns, values);
  }

  computeWeights(): Frame {
    const size = paramsFor('oi-flush', this.config).size;
    const raw = this.signals.map((v) => v * size);
    const gross = raw.map(Math.abs).rowSum();
    return raw.divRows(gross.map((g) => Math.max(1, g)));
  }
}

const ratio = (now: number, then: number): number => (isNum(now) && isNum(then) && then > 0 ? now / then - 1 : NaN);
