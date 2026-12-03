import { flight, getJson, jsonAfter } from "./http";

type Num = string | number;
export type OrbioDay = Record<string, unknown> & { day: string; models: Array<{ model: string; tokens: Num; requests: Num }> };
export type CreditAsk = { orders: number; discountBps: number; creditsMicroUsd: Num };
type Analytics = {
  asOf: string;
  daily: OrbioDay[];
  totals: Record<string, Num>;
  firstUsageDay: string;
  payments: unknown;
  retail: unknown;
  inferenceSales: unknown;
  protocol: { asOf: string; book: { asks: CreditAsk[]; bids: CreditAsk[] }; totals: Record<string, Num>; orbioSupplyWei: Num } & Record<string, unknown>;
} & Record<string, unknown>;

export async function orbio() {
  const [page, models] = await Promise.all([flight("https://www.orbio.so/analytics"), getJson("https://api.orbio.so/api/v1/models")]);
  const a = jsonAfter<Analytics>(page, '"initial":');
  return { ...a, models: models.data as Array<Record<string, any> & { id: string; name: string }> };
}
