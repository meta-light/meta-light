import { insertRows, type Sql, upsert } from '../database/sql';
import { getJson } from '../trading/data/interval';
import type { Job } from './collectors';

export const NOCK_MERGE_MINING_URL = 'https://nockscan.com/api/v1/merge-mining';

interface PearlWindow {
  pearlBlocks: number;
  tagged: number;
  matched: number;
  share: number;
}

interface AiShare {
  totalAi: number;
  declaredAi: number;
  share: number;
}

export interface NockMiner {
  address: string;
  declared24h: number;
  landed24h: number;
  declared7d: number;
  landed7d: number;
}

export interface MergeMining {
  tipHeight: number;
  pearlWindows: { h24: PearlWindow; d7: PearlWindow };
  miners: NockMiner[];
  declared: AiShare;
  window2016: AiShare;
  pearl: { taggedBlocks: number; matchedPairs: number };
}

const SUMMARY_COLS = [
  'day',
  't',
  'tip_height',
  'h24_pearl_blocks',
  'h24_tagged',
  'h24_matched',
  'h24_share',
  'd7_pearl_blocks',
  'd7_tagged',
  'd7_matched',
  'd7_share',
  'declared_total_ai',
  'declared_declared_ai',
  'declared_share',
  'window2016_total_ai',
  'window2016_declared_ai',
  'window2016_share',
  'pearl_tagged_blocks',
  'pearl_matched_pairs',
  'miner_count',
] as const;

const window = (w: PearlWindow) => [w.pearlBlocks, w.tagged, w.matched, w.share];
const ai = (a: AiShare) => [a.totalAi, a.declaredAi, a.share];

export function nockSummary(m: MergeMining, t: number): unknown[] {
  const day = new Date(t).toISOString().slice(0, 10);
  return [
    day,
    t,
    m.tipHeight,
    ...window(m.pearlWindows.h24),
    ...window(m.pearlWindows.d7),
    ...ai(m.declared),
    ...ai(m.window2016),
    m.pearl.taggedBlocks,
    m.pearl.matchedPairs,
    m.miners.length,
  ];
}

export async function saveNock(sql: Sql, m: MergeMining, t: number): Promise<number> {
  return insertRows(sql, 'nock_merge_mining', SUMMARY_COLS, [nockSummary(m, t)], upsert(['day'], SUMMARY_COLS));
}

export const nockMergeMining: Job = async (sql, now) => {
  const m = await getJson<MergeMining>(NOCK_MERGE_MINING_URL);
  if (!Number.isFinite(m.tipHeight) || !m.pearlWindows?.h24 || !Array.isArray(m.miners)) {
    throw new Error(`unexpected merge-mining payload: ${JSON.stringify(m).slice(0, 300)}`);
  }
  return saveNock(sql, m, now);
};
