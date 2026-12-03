import { DurableObject } from 'cloudflare:workers';
import { DAILY_JOBS, FAST_JOBS, HOURLY_JOBS, runJobs } from './src/collect/collectors';
import { WEATHER_FAST_JOBS, WEATHER_HOURLY_JOBS } from './src/collect/weather';
import { ENABLED } from './src/trading/core/config';
import { settleWeather, writeOrderStats } from './src/trading/engine/live';
import { p0Tick } from './src/trading/engine/live-p0';
import { settleUpdown, updownChecks } from './src/trading/engine/live-updown';
import { ensureRecorder } from './src/database/recorder';
import type { Sql } from './src/database/sql';
import { paperDetail, paperMonitor } from './src/paper/monitor';

const PORT = 3000;
const SLEEP_AFTER_MS = 60_000;

interface Env {
  BACKEND: DurableObjectNamespace<BackendContainer>;
  DB: D1Database;
  [key: string]: unknown;
}

const FAST_CRON = '*/5 * * * *';
const HOURLY_CRON = '7 * * * *';
const MINUTE_CRON = '* * * * *';
const DAILY_CRON = '0 14 * * *';

function cronJobs(cron: string) {
  const weather = ENABLED.paperWeather;
  if (cron === FAST_CRON) return { ...FAST_JOBS, ...(weather && WEATHER_FAST_JOBS) };
  if (cron === HOURLY_CRON) return { ...HOURLY_JOBS, ...(weather && WEATHER_HOURLY_JOBS) };
  if (cron === DAILY_CRON) return DAILY_JOBS;
  return {};
}

function d1Sql(db: D1Database): Sql {
  return {
    async run(query, params = []) {
      await db.prepare(query).bind(...params).run();
    },
    async all<T>(query: string, params: unknown[] = []): Promise<T[]> {
      return (await db.prepare(query).bind(...params).all<T>()).results;
    },
  };
}

function containerEnv(env: Env): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') vars[key] = value;
  }
  vars.PORT = String(PORT);
  return vars;
}

export class BackendContainer extends DurableObject<Env> {
  private starting: Promise<void> | undefined;

  async fetch(request: Request): Promise<Response> {
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    await this.starting;
    const url = new URL(request.url);
    url.protocol = 'http:';
    url.host = 'container';
    const forwarded = new Request(url, request);
    forwarded.headers.delete('host');
    return this.ctx.container!.getTcpPort(PORT).fetch(forwarded);
  }

  private async start(): Promise<void> {
    const container = this.ctx.container!;
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: 'basic',
        enableInternet: true,
        env: containerEnv(this.env),
      });
    }
    await container.setInactivityTimeout(SLEEP_AFTER_MS);
    const port = container.getTcpPort(PORT);
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const response = await port.fetch('http://container/', {
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (response.ok) return;
      } catch {
        // Nest is still booting.
      }
      await scheduler.wait(200);
    }
    throw new Error('Backend container did not become ready');
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/internal/')) return new Response('Not found', { status: 404 });
    if (path.startsWith('/paper') && request.method === 'GET') {
      const detail = path.match(/^\/paper\/([^/]+)\/([^/]+)$/);
      if (path !== '/paper' && !detail) return new Response('Not found', { status: 404 });
      const sql = d1Sql(env.DB);
      await ensureRecorder(sql);
      const body = detail
        ? await paperDetail(sql, decodeURIComponent(detail[1]!), decodeURIComponent(detail[2]!))
        : await paperMonitor(sql);
      return Response.json(body, { headers: { 'Access-Control-Allow-Origin': '*' } });
    }
    return env.BACKEND.getByName('backend').fetch(request);
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const sql = d1Sql(env.DB);
    await ensureRecorder(sql);
    const now = controller.scheduledTime;
    if (controller.cron === MINUTE_CRON) {
      // A minute ahead, so a cold container is up before the check time. Floored because the cron can fire mid-minute.
      const minute = Math.floor(now / 60_000) * 60_000 + 60_000;
      if (!ENABLED.paperUpdown || !updownChecks(minute).length) return;
      const res = await env.BACKEND.getByName('backend').fetch(`http://container/internal/updown?minute=${minute}`, { method: 'POST' });
      const text = await res.text();
      if (!res.ok) throw new Error(`updown run failed: ${res.status} ${text.slice(0, 500)}`);
      console.log(`updown ${text} orders`);
      return;
    }
    const results = await runJobs(sql, cronJobs(controller.cron), now);
    for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.job} ${r.rows} rows ${r.ms}ms ${r.error ?? ''}`);
    if (controller.cron === FAST_CRON && ENABLED.paperP0) {
      console.log(`p0 ${await p0Tick(sql, now).then((l) => l.join('; '), (e: Error) => `FAIL ${e.message}`)}`);
    }
    if (controller.cron !== HOURLY_CRON) return;
    for (const [domain, settle] of [['updown', settleUpdown], ['weather', settleWeather]] as const) {
      console.log(`${domain} settled ${await settle(sql, now)}, stats ${await writeOrderStats(sql, domain, now)}`);
    }
    // Runs after the collectors so the weather tick sees this hour's snapshots and settlements.
    const res = await env.BACKEND.getByName('backend').fetch('http://container/internal/paper', { method: 'POST' });
    console.log(`paper ${res.status}: ${(await res.text()).slice(0, 2000)}`);
    if (!res.ok) throw new Error(`paper run failed: ${res.status}`);
  },
};
