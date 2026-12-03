import { request } from "./http";

const API = "https://api.venice.ai/api/v1/models?type=text";

export type VeniceModel = {
  id: string;
  name: string;
  source: string | null;
  prompt: number;
  completion: number;
  cacheRead: number | null;
  context: number;
  privacy: string;
  offline: boolean;
  raw: Record<string, unknown>;
};

export async function veniceModels(): Promise<VeniceModel[]> {
  const { data } = (await (await request(API)).json()) as { data: any[] };
  return data.map((m) => {
    const s = m.model_spec;
    return {
      id: m.id,
      name: s.name,
      source: s.modelSource ?? null,
      prompt: s.pricing.input.usd,
      completion: s.pricing.output.usd,
      cacheRead: s.pricing.cache_input?.usd ?? null,
      context: s.availableContextTokens,
      privacy: s.privacy,
      offline: s.offline,
      raw: m,
    };
  });
}
