import { request } from "./http";

const API = "https://router.inference.ai.exchange/v1/exchange";
const PROVIDERS = ["73449c7f-17dd-4dd7-a03b-3e7ba923ce2d", "2249261a-b9e8-449c-8c79-abf2dc02dd91"];
const HEALTH_DAYS = 3;

async function get<T>(path: string, attempt = 0): Promise<T> {
  const res = await request(API + path, [429]);
  if (res.status === 429) {
    await res.body?.cancel();
    if (attempt >= 4) throw new Error(`429 ${path}`);
    const wait = Number(res.headers.get("retry-after")) * 1000 || 1000 * 2 ** attempt;
    await new Promise((done) => setTimeout(done, Math.min(wait, 10_000)));
    return get(path, attempt + 1);
  }
  return res.json() as Promise<T>;
}

export type BookOffer = Record<string, unknown> & {
  offer_id: string;
  provider_id: string;
  provider_slug: string;
  display_name: string | null;
  served_model: string;
  model_deployment: string;
  creator?: string;
  precision?: string;
  region?: string;
  reid_verified: boolean;
  billing_schema: { rate_uncached_input: number | null; rate_generation: number | null };
};

export type Usage = Record<string, unknown> & {
  provider_id: string;
  slug: string;
  served_model: string;
  tokens: number;
  jobs: number;
  median_tokens_per_sec: number | null;
  median_first_event_ms: number | null;
};

export type Deployment = Record<string, unknown> & {
  model_deployment: string;
  precision: string;
  region: string;
  status: string;
  buckets: Array<{ start: string; uptime: number; p50_ms?: number }>;
};

export async function scrapeProvider(id: string) {
  const [info, health] = await Promise.all([
    get<{ provider_id: string; slug: string; display_name: string; admitted_at: string }>(`/providers/${id}`),
    get<{ deployments: Deployment[] }>(`/health/series?provider_id=${id}&days=${HEALTH_DAYS}`),
  ]);
  return { id, slug: info.slug, name: info.display_name, admittedAt: info.admitted_at, deployments: health.deployments };
}

const DAY = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function liquidDaily(days: number) {
  const h0 = new Date().getUTCHours();
  const today = Date.parse(isoDay(Date.now()));
  const hours = Array.from({ length: days + 1 }, (_, k) => h0 + 24 * k);
  const windows: Usage[][] = [];
  for (let i = 0; i < hours.length; i += 10)
    windows.push(...(await Promise.all(hours.slice(i, i + 10).map((h) => (h ? get<Usage[]>(`/throughput?hours=${h}`) : [])))));
  const indexed = windows.map((rows) => {
    const byKey = new Map<string, Usage>();
    for (const u of rows) if (!byKey.has(`${u.provider_id}|${u.served_model}`)) byKey.set(`${u.provider_id}|${u.served_model}`, u);
    return byKey;
  });
  const keys = new Map<string, { providerId: string; slug: string; servedModel: string }>();
  for (const u of windows.flat()) keys.set(`${u.provider_id}|${u.served_model}`, { providerId: u.provider_id, slug: u.slug, servedModel: u.served_model });
  return [...keys].map(([key, k]) => {
    const at = (w: number) => indexed[w]!.get(key) ?? { tokens: 0, jobs: 0 };
    const series = Array.from({ length: days }, (_, j) => {
      const [now, prev] = [at(days - j), at(days - j - 1)];
      return { date: isoDay(today - (days - j) * DAY), tokens: Math.max(0, now.tokens - prev.tokens), jobs: Math.max(0, now.jobs - prev.jobs) };
    });
    return { ...k, series };
  });
}

export const liquidBook = () => get<BookOffer[]>("/book");
export const LIQUID_TRACKED = PROVIDERS;

const WINDOWS = [1, 2, 7, 14, 30, 60];

export async function usageWindows(): Promise<Map<number, Usage[]>> {
  const rows = await Promise.all(WINDOWS.map((d) => get<Usage[]>(`/throughput?days=${d}`)));
  return new Map(WINDOWS.map((d, i) => [d, rows[i]!]));
}
