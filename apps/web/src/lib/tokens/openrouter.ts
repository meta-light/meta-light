import { flight, getJson, jsonAfter } from "./http";

const BASE = "https://openrouter.ai";
export const PROVIDERS = ["pearl-research", "phala", "io-net", "akashml", "near-ai", "darkbloom", "venice", "chutes", "ambient", "primeintellect", "inference-net"];

type ProviderPage = {
  provider: Record<string, unknown>;
  description?: unknown;
  isHipaaEligible?: boolean;
  models: Array<{ slug: string; name: string; permaslug: string; author?: string; author_display_name?: string; endpoint: Record<string, any> } & Record<string, unknown>>;
  chartData: Array<{ x: string; ys: Record<string, number> }>;
};

async function providerPage(slug: string): Promise<ProviderPage> {
  return jsonAfter<ProviderPage>(await flight(`${BASE}/provider/${slug}`), `{"providerSlug":"${slug}"`);
}

type Endpoint = {
  provider: string;
  providerName: string;
  tag: string;
  prompt: number;
  completion: number;
  status: number;
  uptime5m: number | null;
  uptime30m: number | null;
  uptime1d: number | null;
  raw: Record<string, unknown>;
};

export async function modelEndpoints(modelSlug: string): Promise<Endpoint[]> {
  const { data } = await getJson(`${BASE}/api/v1/models/${modelSlug}/endpoints`);
  return data.endpoints.map((e: any) => ({
    provider: e.tag.split("/")[0],
    providerName: e.provider_name,
    tag: e.tag,
    prompt: Number(e.pricing.prompt) * 1e6,
    completion: Number(e.pricing.completion) * 1e6,
    status: e.status,
    uptime5m: e.uptime_last_5m,
    uptime30m: e.uptime_last_30m,
    uptime1d: e.uptime_last_1d,
    raw: e,
  }));
}

export const openRouterCatalog = async (): Promise<Array<Record<string, any> & { id: string; name: string }>> => (await getJson(`${BASE}/api/v1/models`)).data;

export async function openRouterWeekly(): Promise<Array<{ week: string; tokens: number }>> {
  const { data } = await getJson(`${BASE}/api/frontend/v1/rankings/model-rankings-chart`);
  return (data.data as Array<{ x: string; ys: Record<string, number> }>).map((p) => ({
    week: p.x.slice(0, 10),
    tokens: Object.values(p.ys).reduce((a, v) => a + v, 0),
  }));
}

async function endpointStats(permaslug: string, variant: string, provider: string) {
  const { data } = await getJson(`${BASE}/api/frontend/v1/stats/endpoint?permaslug=${permaslug}&variant=${variant}`);
  return (data as any[]).filter((e) => e.provider_permaslug === provider).map((e) => ({ tag: e.provider_slug as string, ...e.stats }));
}

export async function scrapeProvider(slug: string, endpointsOf = modelEndpoints) {
  const page = await providerPage(slug);
  const models = await Promise.all(
    page.models.map(async (m) => {
      const [stats, endpoints] = await Promise.all([endpointStats(m.permaslug, m.endpoint.variant, slug), endpointsOf(m.slug)]);
      return { slug: m.slug, name: m.name, permaslug: m.permaslug, meta: m, stats, endpoints };
    }),
  );
  return {
    slug,
    name: page.provider.displayName as string,
    models,
    page: { provider: page.provider, description: page.description, isHipaaEligible: page.isHipaaEligible, chartData: page.chartData ?? [] },
  };
}
