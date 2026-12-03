import { request } from "./http";

const API = "https://antseedstats.com/api/v1";
const DAY = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function get<T>(path: string): Promise<T> {
  const res = await request(API + path);
  return ((await res.json()) as { data: T }).data;
}

export type Day = {
  day: string;
  settled_micro: number;
  fees_micro: number;
  tokens_in: number;
  tokens_out: number;
  free_tokens: number;
  requests: number;
  free_requests: number;
  buyers: number;
  sellers: number;
  new_users: number;
};

type Seller = {
  name: string | null;
  address: string;
  live: boolean;
  verified: boolean;
  organic: boolean;
  reputation: number;
  models: number;
  revenue_24h_micro: number;
  revenue_prev_24h_micro: number;
  revenue_7d_micro: number;
  revenue_30d_micro: number;
  revenue_prev_30d_micro: number;
  tokens_30d: number;
};

type ModelUsage = Record<string, unknown> & { settled_micro: number; tokens: number; buyers: number; requests?: number; sellers?: number };

export type AntseedModel = Record<string, unknown> & {
  model: string;
  display: string;
  sellers: number;
  min_input_usd_per_m: number | null;
  min_output_usd_per_m: number | null;
  max_input_usd_per_m?: number | null;
  max_output_usd_per_m?: number | null;
  usage?: ModelUsage;
  usage_all?: ModelUsage;
  usage_period: ModelUsage;
};
type Model = AntseedModel;

type Health = {
  services: number;
  healthy: number;
  failing: number;
  sellers_reporting: number;
  sellers_failing: number;
  requests_last_hour: number;
  by_seller: Array<{ name: string | null; address: string; proven: boolean; reputation: number; services: number; healthy: number; failing: number; top_reason_label: string | null; requests_last_hour: number }>;
};

export async function scrape() {
  const today = Date.parse(isoDay(Date.now()));
  const [daily, sellers, models, health] = await Promise.all([
    get<{ days: Day[] }>(`/network/daily?from=${isoDay(today - 60 * DAY)}&to=${isoDay(today - DAY)}`),
    get<{ sellers: Seller[] }>("/sellers?sort=revenue_30d&limit=15"),
    get<{ models: Model[] }>("/models?period=30d&sort=tokens&limit=20"),
    get<Health>("/network/health"),
  ]);
  return { daily: daily.days, sellers: sellers.sellers, models: models.models, health };
}
