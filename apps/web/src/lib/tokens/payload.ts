import type { Channel, Snapshot } from "./schema";

const pick = <T extends object>(o: T, keys: string[]) => {
  const keep = new Set(keys);
  return Object.fromEntries(Object.entries(o).filter(([k, v]) => keep.has(k) && v !== undefined));
};
const antseedDay = ["free_tokens", "settled_micro", "buyers", "sellers"];

export function toPayload(snap: Snapshot) {
  return {
    generated: snap.generated,
    through: snap.through,
    errors: snap.errors,
    marketplaces: snap.marketplaces.map((m) => ({
      ...pick(m, ["id", "name", "url", "kind", "dayBasis", "coverage"]),
      extra:
        m.id === "antseed" ? { sellers: m.extra.sellers, health: pick((m.extra.health ?? {}) as object, ["services", "healthy", "failing", "sellers_reporting", "sellers_failing", "requests_last_hour"]) }
        : m.id === "openrouter" ? { weekly: m.extra.weekly }
        : {},
    })),
    providers: snap.providers.map((p) => ({ id: p.id, name: p.name, tracked: p.tracked, channels: [...new Set(p.aliases.map((a) => a.channel))] })),
    labs: snap.labs,
    models: snap.models.map((m) => pick(m, ["id", "name", "lab", "context", "matched"])),
    listings: snap.listings.map((l) => pick(l, ["channel", "provider", "model", "variant", "price", "priceMax", "context", "status"])),
    usage: snap.usage.map((u) => ({
      ...pick(u, ["channel", "provider", "model", "date", "tokens", "requests"]),
      ...(u.channel === "antseed" && u.extra ? { extra: pick(u.extra, antseedDay) } : {}),
    })),
    totals: snap.totals.filter((t) => t.channel === "antseed").map((t) => ({ ...pick(t, ["channel", "model", "days", "tokens"]), rawModel: t.extra?.rawModel })),
    health: snap.health
      .filter((h) => h.model || h.channel !== "direct")
      .map((h) => pick(h, ["channel", "provider", "model", "variant", "window", "uptime", "p50LatencyMs", "p50TokensPerSec", "ttftMs", "requests"])),
    instruments: snap.instruments,
  } satisfies Partial<Record<keyof Snapshot, unknown>>;
}

export type Payload = Pick<Snapshot, "generated" | "through" | "errors" | "labs" | "instruments"> & {
  marketplaces: Snapshot["marketplaces"];
  providers: Array<Pick<Snapshot["providers"][number], "id" | "name" | "tracked"> & { channels: Channel[] }>;
  models: Array<Pick<Snapshot["models"][number], "id" | "name" | "lab" | "context" | "matched">>;
  listings: Array<Pick<Snapshot["listings"][number], "channel" | "provider" | "model" | "variant" | "price" | "priceMax" | "context" | "status">>;
  usage: Array<Pick<Snapshot["usage"][number], "channel" | "provider" | "model" | "date" | "tokens" | "requests" | "extra">>;
  totals: Array<Pick<Snapshot["totals"][number], "channel" | "model" | "days" | "tokens">>;
  health: Array<Omit<Snapshot["health"][number], "extra">>;
};
