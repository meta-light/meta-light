import { useDeferredValue, useMemo, useState } from "react";
import { StackedBars } from "./charts";
import { agg, blended, CHANNEL, fmt, orDash, priced, priceText, slotted, total, usd, type ChannelFilter, type Model } from "./model";
import { left } from "./cells";
import { Chip, Dim, Name, Section, Table } from "./ui";

export function Models({ m, dates, channel }: { m: Model; dates: string[]; channel: ChannelFilter }) {
  const rows = m.d.usage.filter(m.inChannel(channel));
  return (
    <>
      <Section title="Tokens per day by model" note={m.attribution(rows)}>
        <StackedBars dates={dates} label="Tokens per day by model" series={slotted(agg(rows, (u) => u.model), m.modelSlot, (id) => m.models.get(id)?.name ?? id, dates)} />
      </Section>
      <ModelTable m={m} />
    </>
  );
}

function ModelTable({ m }: { m: Model }) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const q = useDeferredValue(query).trim().toLowerCase();
  const list = useMemo(() => {
    const [or, lq, sp, ob] = ["openrouter", "liquid", "surplus", "orbio"].map((c) => agg(m.d.usage.filter((u) => u.channel === c), (u) => u.model));
    return m.d.models.map((x) => {
      const ls = m.listingsBy.get(x.id) ?? [];
      const trackedHere = [...new Set(ls.filter((l) => m.isTracked(l.provider)).map((l) => m.providers.get(l.provider!)!.name))];
      const best = ls.filter(priced).sort((a, b) => blended(a.price!) - blended(b.price!))[0];
      const volumes = [total(or.get(x.id), m.d30), total(lq.get(x.id), m.d30), m.antseedByModel.get(x.id) ?? 0, total(sp.get(x.id), m.d30), total(ob.get(x.id), m.d30)];
      return { x, ls, trackedHere, best, volumes, sum: volumes.reduce((a, v) => a + v, 0) };
    }).sort((a, b) => b.sum - a.sum || a.x.name.localeCompare(b.x.name));
  }, [m]);
  const shown = list.filter(({ x, trackedHere }) => !q || [x.name, x.id, m.labs.get(x.lab)?.name, ...trackedHere].some((s) => (s ?? "").toLowerCase().includes(q)));
  const toggle = (id: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <Section title="Models" note="Prices are $ per million tokens, input / output. Cheapest is by 3:1 blended price across every paid listing. Click a row for all its listings.">
      <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search models, labs, providers" aria-label="Search models"
        className="mb-3 w-full max-w-sm border border-gray-800 bg-black px-3 py-2 text-xs text-gray-200 placeholder:text-gray-600 focus:border-green-400/60 focus:outline-none" />
      <Table
        head={["Model", left("Lab"), "Context", "Listings", "Cheapest in / out", left("Cheapest at"), left("Tracked providers"), "OpenRouter 30d", "Liquid 30d", "AntSeed 30d", "Surplus 30d", "Orbio 30d"]}
        rows={shown.map(({ x, ls, trackedHere, best, volumes }) => ({
          key: x.id,
          onToggle: () => toggle(x.id),
          detail: open.has(x.id) ? <Listings m={m} id={x.id} /> : undefined,
          cells: [
            <div key="n">{(m.modelSlot.get(x.id) ?? -1) >= 0 ? <Name slot={m.modelSlot.get(x.id)}>{x.name}</Name> : x.name}<div className="text-gray-600">{x.id}</div></div>,
            m.labs.get(x.lab)?.name ?? x.lab, x.context ? fmt(x.context) : "—", ls.length, best ? priceText(best.price) : "—", best ? m.where(best) : "—",
            <div key="t" className="flex max-w-xs flex-wrap gap-y-1">{trackedHere.map((n) => <Chip key={n}>{n}</Chip>)}</div>, ...volumes.map(orDash),
          ],
        }))}
      />
    </Section>
  );
}

function Listings({ m, id }: { m: Model; id: string }) {
  const ls = [...(m.listingsBy.get(id) ?? [])].sort((a, b) => Number(priced(b)) - Number(priced(a)) || (priced(a) ? blended(a.price!) - blended(b.price!) : 0));
  return (
    <>
      <Table
        head={["Provider", left("Channel"), left("Variant"), "In", "Out", "Cache read", "Max in / out", "Context", left("Status")]}
        rows={ls.map((l, i) => ({
          key: String(i),
          cells: [
            `${l.provider ? m.providers.get(l.provider)?.name ?? l.provider : "Cheapest seller"}${m.isTracked(l.provider) ? " ●" : ""}`, CHANNEL[l.channel], <Dim key="v">{l.variant ?? ""}</Dim>,
            usd(l.price?.prompt), usd(l.price?.completion), usd(l.price?.cacheRead), l.priceMax ? priceText(l.priceMax) : "—", l.context ? fmt(l.context) : "—", <Dim key="s">{l.status ?? ""}</Dim>,
          ],
        }))}
      />
      <p className="mt-2 text-xs text-gray-500">● tracked provider. AntSeed quotes the cheapest and dearest seller rather than one provider.</p>
    </>
  );
}
