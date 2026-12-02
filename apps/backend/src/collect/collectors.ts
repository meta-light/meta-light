import type { Sql } from '../database/sql';
import { hyperliquidOpenInterest } from './hyperliquid';
import { nockMergeMining } from './nock';
import { updownBooks } from './updown';

const MIN = 60_000;

export type Job = (sql: Sql, now: number) => Promise<number>;

export const FAST_JOBS: Record<string, Job> = {
  'polymarket:updown-books': updownBooks,
};

export const HOURLY_JOBS: Record<string, Job> = {
  'hyperliquid:open-interest': hyperliquidOpenInterest,
};

export const DAILY_JOBS: Record<string, Job> = {
  'nock:merge-mining': nockMergeMining,
};

export interface JobResult {
  job: string;
  ok: boolean;
  rows: number;
  ms: number;
  error?: string;
}

export function runJobs(sql: Sql, jobs: Record<string, Job>, now = Date.now()): Promise<JobResult[]> {
  return Promise.all(
    Object.entries(jobs).map(async ([job, run]): Promise<JobResult> => {
      const start = Date.now();
      try {
        return { job, ok: true, rows: await run(sql, now), ms: Date.now() - start };
      } catch (e) {
        return { job, ok: false, rows: 0, ms: Date.now() - start, error: String(e instanceof Error ? e.message : e).slice(0, 1000) };
      }
    }),
  );
}
