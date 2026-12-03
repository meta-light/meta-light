import { StackedBars } from "./charts";
import { agg, orDash, pct, rank, slotted, total, type ChannelFilter, type Model } from "./model";
import { left, volumeCells } from "./cells";
import { Name, Section, Table } from "./ui";

export function Labs({ m, dates, channel }: { m: Model; dates: string[]; channel: ChannelFilter }) {
  const { d, d30 } = m;
  const rows = d.usage.filter(m.inChannel(channel));
  const byLab = agg(rows, m.labOf);
  const t30 = (id: string) => total(byLab.get(id), d30);
  const all30 = [...byLab.keys()].reduce((a, id) => a + t30(id), 0);
  const ant = new Map<string, number>();
  m.antseedByModel.forEach((v, id) => {
    const lab = m.models.get(id)?.lab;
    if (lab) ant.set(lab, (ant.get(lab) ?? 0) + v);
  });
  const ids = d.labs.map((l) => l.id).sort((a, b) => t30(b) - t30(a) || (ant.get(b) ?? 0) - (ant.get(a) ?? 0));
  const name = (id: string) => m.labs.get(id)?.name ?? id;

  return (
    <>
      <Section title="Tokens per day by lab" note={m.attribution(rows)}>
        <StackedBars dates={dates} label="Tokens per day by lab" series={slotted(byLab, m.labSlot, name, dates)} />
      </Section>
      <Section title="Labs" note="AntSeed reports per-model volume only as a 30-day total, so it has its own column and stays out of the daily chart.">
        <Table
          head={["Lab", "Models", "Yesterday", "7d", "Δ 7d", "30d", "Δ 30d", "Share 30d", "AntSeed 30d", left("Top model 30d")]}
          rows={ids.map((id) => {
            const top = rank(agg(rows.filter((u) => m.labOf(u) === id), (u) => u.model), d30)[0];
            return {
              key: id,
              cells: [
                <Name key="n" slot={m.labSlot.get(id)}>{name(id)}</Name>, d.models.filter((x) => x.lab === id).length, ...volumeCells(m.windows(byLab.get(id))),
                all30 ? pct(t30(id) / all30) : "—", orDash(ant.get(id) ?? 0), top ? m.models.get(top)?.name ?? top : "—",
              ],
            };
          })}
        />
      </Section>
    </>
  );
}
