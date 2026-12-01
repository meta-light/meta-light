// Type-only imports keep this module Worker-safe, so GET /paper reads D1 without waking the container.
import type { Sql } from '../database/sql';

export const PAPER_CAPITAL = 100_000;

export interface PaperStat {
  /** crypto, weather or updown. */
  domain: string;
  strategy: string;
  day: string;
  since: string;
  trades: number;
  nav: number | null;
  /** Return on NAV for crypto books; weather and up/down books stake per trade, so theirs is ROI on stake. */
  totalReturn: number | null;
  holdReturn: number | null;
  maxDrawdown: number | null;
  sharpe: number | null;
  updatedAt: number;
}

export interface PaperPosition {
  domain: string;
  strategy: string;
  asset: string;
  weight: number;
  day: string;
}

export interface PaperMonitor {
  capital: number;
  latest: PaperStat[];
  history: PaperStat[];
  positions: PaperPosition[];
}

interface StatRow {
  domain: string;
  strategy: string;
  day: string;
  since: string;
  trades: number;
  roi: number | null;
  total_return: number | null;
  hold_return: number | null;
  max_drawdown: number | null;
  sharpe: number | null;
  updated_at: number;
}

const toStat = (r: StatRow): PaperStat => ({
  domain: r.domain,
  strategy: r.strategy,
  day: r.day,
  since: r.since,
  trades: r.trades,
  nav: r.total_return == null ? null : PAPER_CAPITAL * (1 + r.total_return),
  totalReturn: r.total_return ?? r.roi,
  holdReturn: r.hold_return,
  maxDrawdown: r.max_drawdown,
  sharpe: r.sharpe,
  updatedAt: r.updated_at,
});

/** Paper books of every market: each strategy's latest stats, the daily history behind them, and the last run's weights. */
export async function paperMonitor(sql: Sql): Promise<PaperMonitor> {
  const rows = await sql.all<StatRow>(
    `SELECT domain, strategy, day, since, trades, roi, total_return, hold_return, max_drawdown, sharpe, updated_at
     FROM paper_stats WHERE scope = 'all' ORDER BY domain, strategy, day`,
  );
  const history = rows.map(toStat);
  const latest = new Map<string, PaperStat>();
  for (const s of history) latest.set(`${s.domain}:${s.strategy}`, s);
  const positions = await sql.all<PaperPosition>(
    `SELECT domain, strategy, asset, weight, day FROM paper_positions ORDER BY domain, strategy, asset`,
  );
  return {
    capital: PAPER_CAPITAL,
    latest: [...latest.values()].sort(
      (a, b) => a.domain.localeCompare(b.domain) || (b.totalReturn ?? -Infinity) - (a.totalReturn ?? -Infinity),
    ),
    history,
    positions,
  };
}
