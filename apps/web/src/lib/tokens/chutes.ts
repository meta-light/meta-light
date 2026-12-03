import { request } from "./http";

const API = "https://chutes.ai/api/research";

async function get<T>(path: string): Promise<T> {
  return (await request(API + path)).json() as Promise<T>;
}

type Utilization = {
  name: string;
  utilization_1h: number;
  total_requests_1h: number;
  rate_limited_requests_1h: number;
  active_instance_count: number;
  action_taken: string;
};

export async function chutesPlatform() {
  const [overview, llm, users, utilization] = await Promise.all([
    get<{ total_gpus: number; gpu_types: number; total_chutes: number; requests_last_hour: number; active_instances: number }>("/overview"),
    get<{ daily_data: Array<{ date: string; tokens: number; count: number }> }>("/stats?type=llm&period=year"),
    get<Array<{ date: string; daily_count: number; cumulative_count: number }>>("/stats?type=users"),
    get<Utilization[]>("/utilization"),
  ]);
  return { overview, daily: llm.daily_data, users, utilization };
}
