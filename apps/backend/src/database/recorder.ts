import { ENABLED } from '../trading/core/config';
import type { Sql } from './sql';

export const RECORDER_SQL = `
CREATE TABLE IF NOT EXISTS hl_perp_ctx (
  coin text NOT NULL,
  t integer NOT NULL,
  mark_px real NOT NULL,
  oracle_px real NOT NULL,
  open_interest real NOT NULL,
  funding real NOT NULL,
  premium real,
  day_ntl_vlm real NOT NULL,
  PRIMARY KEY (coin, t)
);

CREATE TABLE IF NOT EXISTS nock_merge_mining (
  day text PRIMARY KEY,
  t integer NOT NULL,
  tip_height integer NOT NULL,
  h24_pearl_blocks integer NOT NULL,
  h24_tagged integer NOT NULL,
  h24_matched integer NOT NULL,
  h24_share real NOT NULL,
  d7_pearl_blocks integer NOT NULL,
  d7_tagged integer NOT NULL,
  d7_matched integer NOT NULL,
  d7_share real NOT NULL,
  declared_total_ai integer NOT NULL,
  declared_declared_ai integer NOT NULL,
  declared_share real NOT NULL,
  window2016_total_ai integer NOT NULL,
  window2016_declared_ai integer NOT NULL,
  window2016_share real NOT NULL,
  pearl_tagged_blocks integer NOT NULL,
  pearl_matched_pairs integer NOT NULL,
  miner_count integer NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_stats (
  domain text NOT NULL,
  strategy text NOT NULL,
  scope text NOT NULL,
  day text NOT NULL,
  since text NOT NULL,
  trades integer NOT NULL,
  pnl real,
  roi real,
  total_return real,
  hold_return real,
  win_rate real,
  max_drawdown real,
  sharpe real,
  updated_at integer NOT NULL,
  PRIMARY KEY (domain, strategy, scope, day)
);

CREATE TABLE IF NOT EXISTS paper_positions (
  domain text NOT NULL,
  strategy text NOT NULL,
  asset text NOT NULL,
  day text NOT NULL,
  weight real NOT NULL,
  updated_at integer NOT NULL,
  PRIMARY KEY (domain, strategy, asset)
);

CREATE TABLE IF NOT EXISTS paper_strategies (
  domain text NOT NULL,
  strategy text NOT NULL,
  enabled integer NOT NULL,
  note text,
  params text NOT NULL,
  updated_at integer NOT NULL,
  PRIMARY KEY (domain, strategy)
);

CREATE TABLE IF NOT EXISTS paper_fills (
  domain text NOT NULL,
  strategy text NOT NULL,
  t text NOT NULL,
  asset text NOT NULL,
  side text NOT NULL,
  quantity real NOT NULL,
  price real NOT NULL,
  commission real NOT NULL,
  PRIMARY KEY (domain, strategy, t, asset, side)
);

CREATE TABLE IF NOT EXISTS paper_orders (
  domain text NOT NULL,
  strategy text NOT NULL,
  market text NOT NULL,
  outcome text NOT NULL,
  label text NOT NULL,
  side text NOT NULL,
  t integer NOT NULL,
  close_ms integer NOT NULL,
  price real NOT NULL,
  contracts real NOT NULL,
  fee real NOT NULL,
  edge real,
  result integer,
  pnl real,
  settled_at integer,
  PRIMARY KEY (domain, strategy, market, outcome)
);

CREATE TABLE IF NOT EXISTS paper_holdings (
  domain text NOT NULL,
  strategy text NOT NULL,
  asset text NOT NULL,
  quantity real NOT NULL,
  updated_at integer NOT NULL,
  PRIMARY KEY (domain, strategy, asset)
);

CREATE TABLE IF NOT EXISTS paper_loops (
  strategy text PRIMARY KEY,
  cash real NOT NULL,
  cooldown_until integer NOT NULL,
  position text,
  updated_at integer NOT NULL
);

CREATE TABLE IF NOT EXISTS p0_rates (
  t integer NOT NULL,
  supply_bank text NOT NULL,
  borrow_bank text NOT NULL,
  grp text NOT NULL,
  supply_symbol text NOT NULL,
  borrow_symbol text NOT NULL,
  supply_apy real NOT NULL,
  borrow_apy real NOT NULL,
  supply_accrual real NOT NULL,
  borrow_accrual real NOT NULL,
  supply_price real NOT NULL,
  borrow_price real NOT NULL,
  utilization real NOT NULL,
  asset_maint real NOT NULL,
  liability_maint real NOT NULL,
  max_leverage real NOT NULL,
  size_usd real NOT NULL,
  PRIMARY KEY (t, supply_bank, borrow_bank)
);

CREATE TABLE IF NOT EXISTS updown_books (
  asset text NOT NULL,
  open_ms integer NOT NULL,
  t integer NOT NULL,
  best_bid real,
  best_ask real,
  bid_size real NOT NULL,
  ask_size real NOT NULL,
  bid_depth real NOT NULL,
  ask_depth real NOT NULL,
  last real,
  PRIMARY KEY (asset, open_ms, t)
);
`;

const WEATHER_SQL = `
CREATE TABLE IF NOT EXISTS weather_events (
  venue text NOT NULL,
  event_id text NOT NULL,
  city text NOT NULL,
  date text NOT NULL,
  close_ms integer NOT NULL,
  fee real NOT NULL,
  buckets text NOT NULL,
  results text,
  settled_high real,
  updated_at integer NOT NULL,
  PRIMARY KEY (venue, event_id)
);
CREATE INDEX IF NOT EXISTS weather_events_date_idx ON weather_events (date);

CREATE TABLE IF NOT EXISTS weather_snapshots (
  venue text NOT NULL,
  event_id text NOT NULL,
  t integer NOT NULL,
  quotes text NOT NULL,
  PRIMARY KEY (venue, event_id, t)
);

CREATE TABLE IF NOT EXISTS weather_forecasts (
  station text NOT NULL,
  t integer NOT NULL,
  hourly text NOT NULL,
  PRIMARY KEY (station, t)
);

CREATE TABLE IF NOT EXISTS weather_obs (
  station text NOT NULL,
  t integer NOT NULL,
  temp_c real,
  raw text NOT NULL,
  PRIMARY KEY (station, t)
);

CREATE TABLE IF NOT EXISTS paper_weather_trades (
  strategy text NOT NULL,
  venue text NOT NULL,
  city text NOT NULL,
  date text NOT NULL,
  bucket text NOT NULL,
  side text NOT NULL,
  t integer NOT NULL,
  price real NOT NULL,
  contracts real NOT NULL,
  fee real NOT NULL,
  pnl real NOT NULL,
  won integer NOT NULL,
  PRIMARY KEY (strategy, venue, bucket, side, t)
);
`;

export const recorderStatements = (): string[] =>
  (ENABLED.paperWeather ? RECORDER_SQL + WEATHER_SQL : RECORDER_SQL).split(/;\s*\n/)
    .map((s) => s.trim())
    .filter(Boolean);

let ensured: Promise<void> | null = null;

export function ensureRecorder(sql: Sql): Promise<void> {
  ensured ??= (async () => {
    for (const s of recorderStatements()) await sql.run(s);
  })().catch((e) => {
    ensured = null;
    throw e;
  });
  return ensured;
}
