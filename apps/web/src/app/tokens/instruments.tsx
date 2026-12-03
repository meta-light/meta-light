import { CreditBook, PriceLine } from "./charts";
import { fmt, pct, pct1, priceText, signed, usd, type Model } from "./model";
import { left } from "./cells";
import { Chip, Dim, Section, Stats, Table } from "./ui";

const CLASS = { spot: "Spot", quantity: "Quantity", dollar: "Dollar", access: "Access" };

export function Instruments({ m, dates }: { m: Model; dates: string[] }) {
  const inst = m.d.instruments;
  const order = Object.keys(CLASS);
  const ostr = inst.find((i) => i.menu);
  const credit: any = inst.find((i) => i.id === "orbio-credit");
  const diem: any = inst.find((i) => i.id === "venice-diem");
  const inRange = new Set(dates);

  return (
    <>
      <Section title="Instruments by class" note="Spot buys a request now. Quantity is a fixed amount of tokens delivered later. Dollar is a claim on dollars of inference at list price. Access is a stake that admits a seller to a network. Discount is against retail; for Liquid, retail is the median OpenRouter endpoint for the same model.">
        <Table
          head={["Instrument", left("Class"), left("Claim"), "Price", "Face", "Discount", "Yield", "Size", "Expiry", left("Source")]}
          rows={[...inst].sort((a, b) => order.indexOf(a.class) - order.indexOf(b.class)).map((i) => {
            const range = (i.extra as any)?.discountRange;
            return {
              key: i.id,
              cells: [
                <div key="n">{i.url ? <a href={i.url} target="_blank" rel="noreferrer" className="hover:text-green-400">{i.name}</a> : i.name}<div className="text-gray-500">{i.issuer}</div></div>,
                <Chip key="c">{CLASS[i.class]}</Chip>,
                <div key="l" className="min-w-56 whitespace-normal">{i.claim}{i.notes && <div className="text-gray-500">{i.notes}</div>}</div>,
                usd(i.price), usd(i.face), range ? `${pct(range[0])}–${pct(range[1])}` : i.discount == null ? "—" : pct1(i.discount), i.yield == null ? "—" : pct(i.yield),
                i.size ? <div key="s">{i.size.unit === "usd" ? usd(i.size.value) : fmt(i.size.value)}<div className="text-gray-500">{i.size.label}</div></div>
                  : i.supply ? <div key="s">{fmt(i.supply)}<div className="text-gray-500">supply</div></div> : "—",
                i.expiry ?? "—", i.source === "live" ? "Live" : <Dim key="r">Report<br />{i.asOf}</Dim>,
              ],
            };
          })}
        />
      </Section>

      <Section title={`Mercatus ${ostr?.name ?? "OSTR"} menu vs OpenRouter`} note="$ per million tokens. Blend = 3:1 input:output. Peak and off-peak are the dearest and cheapest time-of-day tiers. The OpenRouter median is across that model's endpoints; the cheapest is often one promotional or quantized host.">
        <Table
          head={["Model", "Peak in / out", "Off-peak in / out", "Peak blend", "Off-peak blend", "OpenRouter median", "Peak vs median", "OpenRouter cheapest"]}
          rows={(ostr?.menu ?? []).map((l: any, i) => {
            const r = l.extra.ref;
            return {
              key: String(i),
              cells: [m.models.get(l.model)?.name ?? l.rawModel ?? l.model, priceText(l.price), priceText(l.extra.offPeak), usd(r.blend), usd(r.offPeakBlend), usd(r.median), r.median ? signed(r.blend / r.median - 1) : "—", usd(r.cheapest)],
            };
          })}
        />
      </Section>

      {credit && (
        <Section title="Orbio CREDIT order book" note="Bars are dollars of credit offered at each discount. Each CREDIT redeems for $1 of Orbio inference, so an ask at 40% sells $1 of inference for $0.60.">
          <Stats items={[
            [credit.discount == null ? "—" : pct1(credit.discount), "best ask discount"], [usd(credit.price), "price per $1 credit"], [usd(credit.size?.value), "total ask depth"],
            [credit.extra.bids.length ? usd(credit.extra.bids.reduce((a: number, b: any) => a + b.usd, 0)) : "None", "bid depth"], [fmt(credit.extra.stakers), "stakers"],
          ]} />
          <CreditBook asks={credit.extra.asks} bids={credit.extra.bids} />
        </Section>
      )}

      {diem && (
        <Section title="Venice DIEM" note="Source: venicestats.com. One staked DIEM pays $1 of Venice inference a day with no expiry, so yield = 365 ÷ price.">
          <Stats items={[
            [usd(diem.price), "price"], [diem.yield == null ? "—" : pct(diem.yield), "inference yield"], [`${fmt(diem.supply)} / ${fmt(diem.extra.targetSupply)}`, "supply / target"], [fmt(diem.extra.staked), "staked"],
            [diem.extra.utilization?.avg7d ? `${diem.extra.utilization.avg7d.utilizationPct.toFixed(0)}%` : "—", "staked credit used, 7d avg"],
          ]} />
          <PriceLine points={(diem.history?.[0]?.points ?? []).filter((p: any) => inRange.has(p.date))} label="DIEM price per day" />
        </Section>
      )}

      <Section title="Context" note="Ornn publishes the OCPI and OTPI price indices. Figures in this card and the rows marked Report come from the Inference Bonds report, not live sources.">
        <Stats items={[["5.5%", "OpenRouter take rate"], ["500B+", "Venice tokens a day"], ["$150M+", "Venice ARR"], ["Jan 8, 2027", "CFTC decision on CME / ICE inference futures"]]} />
      </Section>
    </>
  );
}
