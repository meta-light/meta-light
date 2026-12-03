import { ENABLED } from '../core/config';
import { type DomainResult, finite, type PaperContext, type PaperDomain, type StrategyInfo } from './paper';
import { fill, stats, type FillParams, type Trade } from './events';
import { UPDOWN_SIZING } from './live-updown';
import { binance1s, updownEvents } from '../data/updown';
import { DEFAULT_REF, type RefParams, UpDownView } from '../toolkit/updown-events';
import { updownLineup } from '../strategies/binaries/updown';
import { addDays } from '../utils/time';

const ASSET = 'BTC-USD';
const PERIOD = '15m';
const REF: RefParams = { ...DEFAULT_REF, latencyMs: 2_000 };
const PAPER_FILLS: FillParams = { stake: 10, maxStaleMs: 60_000, halfSpread: 0, prints: { windowMs: 30_000, maxSlip: 0.02 } };

/** Observation only: no Up/Down model beat the market's Brier in round 2 (plan.md, Up/Down round 2). */
export const UPDOWN_PAPER = ['updown-base', 'updown-late'];

export interface UpDownPaperReport {
  events: number;
  trades: number;
  warnings: string[];
}

export const updownDomain: PaperDomain<UpDownPaperReport> = {
  id: 'updown',
  enabled: () => ENABLED.paperUpdown,
  catalog: updownCatalog,
  run: paperUpdown,
};

const paperStrategies = () => updownLineup().filter((s) => UPDOWN_PAPER.includes(s.name));

function updownCatalog(): StrategyInfo[] {
  const on = ENABLED.paperUpdown;
  const shared = { asset: ASSET, period: PERIOD, ref: REF, sizing: UPDOWN_SIZING };
  return paperStrategies().map((s) => ({ strategy: s.name, enabled: on, note: on ? null : 'ENABLED.paperUpdown is off in config.ts', params: shared }));
}

// A day at a time so only one day of 1s reference prices is held; both sources are cached, so later runs only fetch the new day.
async function paperUpdown({ start, day: today, now, log }: PaperContext): Promise<DomainResult<UpDownPaperReport>> {
  const strategies = paperStrategies();
  const trades: Trade[] = [];
  const warnings: string[] = [];
  let events = 0;
  for (let d = start; d < today; d = addDays(d, 1)) {
    try {
      const evs = await updownEvents({ asset: ASSET, period: PERIOD, since: d, until: d });
      if (!evs.length) continue;
      const from = Math.min(...evs.map((e) => e.openMs)) - REF.volLookbackMs - 60_000;
      const series = await binance1s(ASSET, from, Math.max(...evs.map((e) => e.closeMs)) + 1000);
      for (const e of evs) {
        const lo = e.openMs - REF.volLookbackMs - 60_000;
        const v = new UpDownView(e, series.filter(([t]) => t >= lo && t <= e.closeMs), REF, PAPER_FILLS);
        for (const s of strategies) {
          for (const o of s.decide(v)) {
            const t = fill(s.name, e, o, PAPER_FILLS);
            if (t) trades.push(t);
          }
        }
      }
      events += evs.length;
      log(`  updown:${d}: ${evs.length} events`);
    } catch (e) {
      warnings.push(`updown:${d}: ${(e as Error).message}`);
    }
  }
  const rows = strategies.map((s) => {
    const st = stats(trades.filter((t) => t.strategy === s.name));
    return ['updown', s.name, 'all', today, start, st.trades, finite(st.pnl), finite(st.roi), null, null, finite(st.winRate), finite(st.maxDrawdown), finite(st.sharpe), now];
  });
  return { report: { events, trades: trades.length, warnings }, stats: rows };
}
