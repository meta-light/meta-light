import { insertRows, type Sql } from '../database/sql';
import { nockMergeMining } from './nock';

const MIN = 60_000;

export type Job = (sql: Sql, now: number) => Promise<number>;

export const FAST_JOBS: Record<string, Job> = {};

export const HOURLY_JOBS: Record<string, Job> = {};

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

export async function runJobs(sql: Sql, jobs: Record<string, Job>, now = Date.now()): Promise<JobResult[]> {
  const results = await Promise.all(
    Object.entries(jobs).map(async ([job, run]): Promise<JobResult> => {
      const start = Date.now();
      try {
        return { job, ok: true, rows: await run(sql, now), ms: Date.now() - start };
      } catch (e) {
        return { job, ok: false, rows: 0, ms: Date.now() - start, error: String(e instanceof Error ? e.message : e).slice(0, 1000) };
      }
    }),
  );
  await insertRows(
    sql,
    'collector_runs',
    ['job', 't', 'ok', 'rows', 'ms', 'error'],
    results.map((r) => [r.job, now, r.ok ? 1 : 0, r.rows, r.ms, r.error ?? null]),
    'ON CONFLICT (job, t) DO NOTHING',
  );
  return results;
}
