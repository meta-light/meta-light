import { MiniBars, StackedBars } from "./charts";
import { color, fmt, OTHER, sumSeries, total, usd, type Model } from "./model";
import { left, volumeCells } from "./cells";
import { Delta, Dim, Grid, Multiple, Name, Section, Stats, Table } from "./ui";

export function Marketplaces({ m, dates }: { m: Model; dates: string[] }) {
  const { d } = m;
  const series = new Map(d.marketplaces.map((x) => [x.id, sumSeries(d.usage.filter((u) => u.channel === x.id))]));
  const listed = (id: string) => new Set(d.listings.filter((l) => l.channel === id).map((l) => l.model)).size;
  const seen = (id: string) => new Set([...d.usage, ...d.listings].filter((r) => r.channel === id && r.provider).map((r) => r.provider)).size;
  const ant = d.usage.filter((u) => u.channel === "antseed");
  const antDay: any = ant.at(-1);
  const antExtra: any = m.markets.get("antseed")?.extra ?? {};
  const h = antExtra.health ?? {};
  const in30 = new Set(m.d30);
  const settled = ant.filter((u) => in30.has(u.date)).reduce((a, u: any) => a + (u.extra?.settled_micro ?? 0), 0) / 1e6;
  const micro = (n?: number) => usd((n ?? 0) / 1e6);
  const sellers = [...(antExtra.sellers ?? [])].sort((a, b) => (b.revenue_30d_micro ?? 0) - (a.revenue_30d_micro ?? 0)).slice(0, 15);

  return (
    <>
      <Section title="Marketplaces" note="OpenRouter counts only the tracked providers (from their provider pages); the all-traffic row comes from OpenRouter's weekly rankings, so 7d is the last complete week and 30d the last four. Liquid, AntSeed, Surplus and Orbio report all traffic. Yesterday is the latest complete day; Δ compares each window with the one before it. Models in scope = in-scope models with a listing on that marketplace.">
        <Table
          head={["Marketplace", left("Type"), left("Coverage"), "Yesterday", "7d", "Δ 7d", "30d", "Δ 30d", "Providers", "Models in scope"]}
          rows={d.marketplaces.flatMap((x, i) => [
            {
              key: x.id,
              cells: [
                <Name key="n" slot={i}><a href={x.url} target="_blank" rel="noreferrer" className="hover:text-green-400">{x.name}</a></Name>,
                x.kind, x.coverage === "all" ? "All traffic" : "Tracked providers", ...volumeCells(m.windows(series.get(x.id))),
                x.id === "antseed" ? <>{antDay?.extra?.sellers ?? "—"} <Dim>sellers</Dim></> : seen(x.id) || "—", listed(x.id),
              ],
            },
            ...(x.id === "openrouter" && m.orAll
              ? [{ key: "or-all", cells: [<Name key="n" fill="transparent">OpenRouter, all traffic</Name>, x.kind, "All traffic (weekly)", ...volumeCells(m.orAll), "—", "—"] }]
              : []),
          ])}
        />
      </Section>

      <Section title="Tokens per day, each marketplace on its own scale">
        <Grid>
          {d.marketplaces.map((x, i) => (
            <Multiple key={x.id} name={<Name slot={i}>{x.name}</Name>} value={fmt(total(series.get(x.id), dates))} foot={x.dayBasis}>
              <MiniBars dates={dates} data={series.get(x.id)} color={color(i)} label={x.name} />
            </Multiple>
          ))}
        </Grid>
      </Section>

      <Section title="AntSeed" note="Paid tokens are settled requests (input + output); free tokens are served without payment.">
        <Stats items={[
          [usd(settled), "settled, 30d"],
          [fmt(antDay?.extra?.buyers), `buyers on ${antDay?.date ?? "—"}`],
          [fmt(antDay?.extra?.sellers), "sellers that day"],
          [`${h.healthy ?? "—"}/${h.services ?? "—"}`, "services healthy now"],
          [fmt(h.requests_last_hour), "requests last hour"],
        ]} />
        <StackedBars dates={dates} label="AntSeed paid and free tokens per day" series={[
          { label: "Paid", color: color(d.marketplaces.findIndex((x) => x.id === "antseed")), data: series.get("antseed") ?? new Map() },
          { label: "Free", color: OTHER, data: new Map(ant.map((u: any) => [u.date, u.extra?.free_tokens ?? 0])) },
        ]} />
      </Section>

      <Section title="Top sellers by 30-day revenue" note="Organic = not in AntSeed's wash-trading registry.">
        <Table
          head={["Seller", "Live", "Organic", "Reputation", "Models", "Rev 24h", "Rev 30d", "Δ 30d", "Tokens 30d"]}
          rows={sellers.map((s: any) => ({
            key: s.address,
            cells: [
              s.name ?? `${s.address.slice(0, 8)}…`, s.live ? "✓" : "", s.organic ? "✓" : <Dim key="o">wash</Dim>, Math.round(s.reputation ?? 0), s.models ?? "—",
              micro(s.revenue_24h_micro), micro(s.revenue_30d_micro), <Delta key="d" now={s.revenue_30d_micro} prev={s.revenue_prev_30d_micro} />, fmt(s.tokens_30d),
            ],
          }))}
        />
      </Section>
    </>
  );
}
