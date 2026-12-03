import type { Payload } from "@/lib/tokens/payload";
import type { Price } from "@/lib/tokens/schema";

export type Series = Map<string, number>;
export type Usage = Payload["usage"][number];
export type Listing = Payload["listings"][number];
export type ChannelFilter = "both" | "openrouter" | "liquid" | "surplus" | "orbio" | "direct";
export type Totals = { y: number | null; w: number; wp: number; m: number; mp: number };

export const CHANNEL: Record<string, string> = { openrouter: "OpenRouter", liquid: "Liquid", antseed: "AntSeed", surplus: "Surplus", orbio: "Orbio", direct: "Direct" };
export const COLORS = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#0ca30c", "#9085e9", "#e66767"];
export const OTHER = "#5c5b56";
export const color = (slot = -1) => (slot >= 0 ? COLORS[slot] ?? OTHER : OTHER);

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
export const fmt = (n?: number | null) => (n ? compact.format(n) : "0");
export const pct = (n: number) => `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`;
export const pct1 = (n: number) => `${+(n * 100).toFixed(1)}%`;
export const signed = (r?: number | null) => (r == null ? "—" : `${r > 0 ? "+" : r < 0 ? "−" : ""}${pct(Math.abs(r))}`);
export const usd = (n?: number | null) => (n == null ? "—" : `$${n >= 100 ? Math.round(n).toLocaleString("en") : n >= 1 ? n.toFixed(2) : +n.toFixed(3)}`);
export const whole = (n?: number | null) => (n == null ? "—" : Math.round(n).toLocaleString("en"));
export const orDash = (n: number) => (n ? fmt(n) : "—");
export const priceText = (p?: Price) => (p ? `${usd(p.prompt)} / ${usd(p.completion)}` : "—");
export const blended = (p: Price) => (3 * p.prompt + p.completion) / 4;
export const priced = (l: Pick<Listing, "price">) => !!l.price && l.price.prompt >= 0 && l.price.completion >= 0 && l.price.prompt + l.price.completion > 0;

export function changeOf(now: number, prev: number): { text: string; tone: "up" | "down" | "dim" } {
  if (!prev) return { text: now ? "new" : "—", tone: "dim" };
  const r = now / prev - 1;
  const size = r >= 9 ? `${compact.format(now / prev)}×` : pct(Math.abs(r));
  return { text: `${r >= 0 ? "▲" : "▼"} ${size}`, tone: r >= 0 ? "up" : "down" };
}

const DAY = 864e5;
export const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const lastDays = (through: string, n: number, back = 0) =>
  Array.from({ length: n }, (_, i) => iso(Date.parse(through) - (n * (back + 1) - 1 - i) * DAY));

export function agg<T extends { date: string; tokens: number }>(rows: T[], key: (r: T) => string | undefined): Map<string, Series> {
  const out = new Map<string, Series>();
  for (const r of rows) {
    const k = key(r);
    if (k == null) continue;
    if (!out.has(k)) out.set(k, new Map());
    const s = out.get(k)!;
    s.set(r.date, (s.get(r.date) ?? 0) + r.tokens);
  }
  return out;
}
export const total = (s: Series | undefined, dates: string[]) => (s ? dates.reduce((a, d) => a + (s.get(d) ?? 0), 0) : 0);
export const rank = (m: Map<string, Series>, dates: string[]) => [...m.keys()].sort((a, b) => total(m.get(b), dates) - total(m.get(a), dates));
export const sumSeries = (rows: Usage[]): Series => agg(rows, () => "all").get("all") ?? new Map();

export type ChartSeries = { label: string; color: string; data: Series };

export function slotted(m: Map<string, Series>, slotOf: Map<string, number>, name: (id: string) => string, dates: string[]): ChartSeries[] {
  const slot = (k: string) => slotOf.get(k) ?? -1;
  const active = [...m.keys()].filter((k) => total(m.get(k), dates) > 0);
  const named = active.filter((k) => slot(k) >= 0).sort((a, b) => slot(a) - slot(b));
  const rest = active.filter((k) => slot(k) < 0);
  const series = named.map((k) => ({ label: name(k), color: color(slot(k)), data: m.get(k)! }));
  const other: Series = new Map();
  for (const k of rest) m.get(k)!.forEach((v, d) => other.set(d, (other.get(d) ?? 0) + v));
  if (rest.length) series.push({ label: rest.length === 1 ? name(rest[0]) : `Other (${rest.length})`, color: OTHER, data: other });
  return series;
}

const byId = <T extends { id: string }>(xs: T[]) => new Map(xs.map((x) => [x.id, x]));
const slots = (ids: string[], n: number) => new Map(ids.map((id, i) => [id, i < n ? i : -1]));

export function buildModel(d: Payload) {
  const last = (n: number, back = 0) => lastDays(d.through, n, back);
  const models = byId(d.models), labs = byId(d.labs), providers = byId(d.providers), markets = byId(d.marketplaces);
  const tracked = d.providers.filter((p) => p.tracked);
  const isTracked = (id?: string) => !!id && !!providers.get(id)?.tracked;
  const labOf = (u: Usage) => (u.model ? models.get(u.model)?.lab : undefined);
  const d1 = last(1), d7 = last(7), p7 = last(7, 1), d30 = last(30), p30 = last(30, 1);

  const market = d.usage.filter((u) => u.channel === "openrouter" || u.channel === "liquid");
  const providerSlot = slots(rank(agg(market.filter((u) => isTracked(u.provider)), (u) => u.provider), d30), 8);
  const labSlot = slots(rank(agg(market, labOf), d30), 7);
  const modelSlot = slots(rank(agg(market, (u) => u.model), d30), 7);

  const weekly = ((markets.get("openrouter")?.extra as any)?.weekly ?? []) as Array<{ week: string; tokens: number }>;
  const weekSum = (n: number, back = 0) => weekly.slice(-n * (back + 1), weekly.length - n * back).reduce((a, w) => a + w.tokens, 0);
  const orAll: Totals | null = weekly.length >= 8 ? { y: null, w: weekSum(1), wp: weekSum(1, 1), m: weekSum(4), mp: weekSum(4, 1) } : null;
  const orAllDates = weekly.slice(-4).flatMap((w) => Array.from({ length: 7 }, (_, i) => iso(Date.parse(w.week) + i * DAY)));

  const antseedByModel = new Map<string, number>();
  for (const t of d.totals) if (t.model) antseedByModel.set(t.model, (antseedByModel.get(t.model) ?? 0) + t.tokens);
  const listingsBy = new Map<string, Listing[]>();
  for (const l of d.listings) {
    if (!l.model) continue;
    if (!listingsBy.has(l.model)) listingsBy.set(l.model, []);
    listingsBy.get(l.model)!.push(l);
  }

  return {
    d, last, d30, models, labs, providers, markets, tracked, isTracked, labOf,
    providerSlot, labSlot, modelSlot, orAll, orAllDates, antseedByModel, listingsBy,
    windows: (s?: Series): Totals => ({ y: total(s, d1), w: total(s, d7), wp: total(s, p7), m: total(s, d30), mp: total(s, p30) }),
    inChannel: (c: ChannelFilter) => (u: Usage) => (c === "both" ? u.channel === "openrouter" || u.channel === "liquid" : u.channel === c),
    where: (l: Listing) => (l.provider ? `${providers.get(l.provider)?.name ?? l.provider}${l.channel === "openrouter" ? "" : ` (${CHANNEL[l.channel]})`}` : CHANNEL[l.channel]),
    attribution: (rows: Usage[]) => {
      const in30 = new Set(d30);
      let all = 0, known = 0;
      for (const u of rows) if (in30.has(u.date)) { all += u.tokens; if (u.model) known += u.tokens; }
      return `${pct(all ? known / all : 0)} of the channel's 30-day tokens are attributed to an in-scope model. OpenRouter charts only each provider's top models (the rest is "Others"), and Liquid models outside the scope are left out.`;
    },
  };
}
export type Model = ReturnType<typeof buildModel>;
