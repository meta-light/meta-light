import { MiniBars, StackedBars } from "./charts";
import { agg, CHANNEL, color, fmt, pct, rank, slotted, sumSeries, total, whole, type ChannelFilter, type Model } from "./model";
import { left, volumeCells } from "./cells";
import { Chip, Dim, Grid, Multiple, Name, Section, Table } from "./ui";

export function Providers({ m, dates, channel, channelLabel }: { m: Model; dates: string[]; channel: ChannelFilter; channelLabel: string }) {
  const { d, d30 } = m;
  const rows = d.usage.filter(m.inChannel(channel)).filter((u) => m.isTracked(u.provider));
  const byProvider = agg(rows, (u) => u.provider);
  const t30 = (id: string) => total(byProvider.get(id), d30);
  const all30 = m.tracked.reduce((a, p) => a + t30(p.id), 0);
  const order = [...m.tracked].sort((a, b) => t30(b.id) - t30(a.id));
  const modelsOf = (id: string) => new Set(d.listings.filter((l) => l.provider === id).map((l) => l.model)).size;
  const topModel = (id: string) => {
    const top = rank(agg(rows.filter((u) => u.provider === id), (u) => u.model), d30)[0];
    return top ? m.models.get(top)?.name ?? top : "—";
  };
  const orAll = channel === "both" || channel === "openrouter" ? m.orAll : null;
  const perChannel = (id: string) => ["openrouter", "liquid", "direct"]
    .map((c): [string, number] => [c, total(sumSeries(d.usage.filter((u) => u.channel === c && u.provider === id)), d30)])
    .filter(([, v]) => v);

  return (
    <>
      <Section title={`Tokens per day by provider · ${channelLabel}`} note={channel === "direct"
        ? "Direct = the provider's own platform. Chutes publishes daily tokens for all its traffic, which may include requests routed through marketplaces; Engy publishes daily tokens for buyer traffic on its own API; Venice publishes prices but no volume."
        : "OpenRouter: complete UTC days from each provider's page. Liquid: days differenced from rolling hourly windows. Akash is one operator on both (akashml on OpenRouter)."}>
        <StackedBars dates={dates} label="Tokens per day by provider" series={slotted(byProvider, m.providerSlot, (id) => m.providers.get(id)!.name, dates)} />
      </Section>

      <Section title="Comparison" note={`Models = in-scope models the provider lists on any channel. Share is of the selected channel's 30-day total across tracked providers.${orAll ? " OpenRouter, all traffic comes from its weekly rankings: 7d is the last complete week, 30d the last four, and its share is the tracked providers' OpenRouter tokens over those same four weeks." : ""}`}>
        <Table
          head={["Provider", left("Channels"), "Yesterday", "7d", "Δ 7d", "30d", "Δ 30d", "Share 30d", "Models", left("Top model 30d")]}
          rows={[
            ...order.map((p) => ({
              key: p.id,
              cells: [
                <Name key="n" slot={m.providerSlot.get(p.id)}>{p.name}</Name>, p.channels.map((c) => <Chip key={c}>{CHANNEL[c]}</Chip>),
                ...volumeCells(m.windows(byProvider.get(p.id))), all30 ? pct(t30(p.id) / all30) : "—", modelsOf(p.id), topModel(p.id),
              ],
            })),
            { key: "total", strong: true, cells: ["Tracked providers", "", ...volumeCells(m.windows(sumSeries(rows))), all30 ? "100%" : "—", "", ""] },
            ...(orAll ? [{
              key: "or-all", strong: true,
              cells: ["OpenRouter, all traffic", "", ...volumeCells(orAll), <span key="s">{pct(total(sumSeries(rows.filter((u) => u.channel === "openrouter")), m.orAllDates) / orAll.m)} <Dim>tracked</Dim></span>, "", ""],
            }] : []),
          ]}
        />
      </Section>

      <Section title="Each provider on its own scale">
        <Grid>
          {order.map((p) => {
            const split = perChannel(p.id);
            return (
              <Multiple key={p.id} name={<Name slot={m.providerSlot.get(p.id)}>{p.name}</Name>} value={fmt(total(byProvider.get(p.id), dates))}
                foot={split.length ? split.map(([c, v]) => (
                  <div key={c} className="flex justify-between"><span>{CHANNEL[c]}{c === "direct" ? " (all traffic)" : ""}, 30d</span><span className="tabular-nums">{fmt(v)}</span></div>
                )) : "No volume published"}>
                <MiniBars dates={dates} data={byProvider.get(p.id)} color={color(m.providerSlot.get(p.id))} label={p.name} />
              </Multiple>
            );
          })}
        </Grid>
      </Section>

      <details className="mt-10">
        <summary className="cursor-pointer text-green-400">Endpoint health</summary>
        <div className="mt-3">
          <Table
            head={["Provider", left("Channel"), left("Model"), left("Variant"), "Window", "Uptime", "p50 ms", "tok/s", "TTFT ms", "Requests"]}
            rows={d.health.filter((h) => m.isTracked(h.provider))
              .sort((a, b) => a.provider.localeCompare(b.provider) || a.channel.localeCompare(b.channel) || (b.requests ?? 0) - (a.requests ?? 0))
              .map((h, i) => ({
                key: String(i),
                cells: [
                  m.providers.get(h.provider)!.name, CHANNEL[h.channel], m.models.get(h.model ?? "")?.name ?? h.model ?? "—", <Dim key="v">{h.variant ?? ""}</Dim>, h.window,
                  h.uptime == null ? "—" : `${h.uptime.toFixed(1)}%`, whole(h.p50LatencyMs), whole(h.p50TokensPerSec), whole(h.ttftMs), whole(h.requests),
                ],
              }))}
          />
        </div>
        <p className="mt-3 text-xs text-gray-500">OpenRouter: last 30 minutes. Liquid: uptime and p50 over 3 days; throughput, TTFT and jobs over 7 days.</p>
      </details>
    </>
  );
}
