"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { Payload } from "@/lib/tokens/payload";
import { Instruments } from "./instruments";
import { Labs } from "./labs";
import { Marketplaces } from "./marketplaces";
import { buildModel, type ChannelFilter } from "./model";
import { Models } from "./models";
import { Providers } from "./providers";
import { Segmented } from "./ui";

const TABS = { marketplaces: "Marketplaces", providers: "Providers", labs: "Labs", models: "Models", instruments: "Instruments" };
type Tab = keyof typeof TABS;
const MARKET_CHANNELS: Array<[ChannelFilter, string]> = [["both", "OpenRouter + Liquid"], ["openrouter", "OpenRouter"], ["liquid", "Liquid"]];
const MODEL_CHANNELS: typeof MARKET_CHANNELS = [...MARKET_CHANNELS, ["surplus", "Surplus"], ["orbio", "Orbio"]];
const CHANNELS: Partial<Record<Tab, typeof MARKET_CHANNELS>> = { providers: [...MARKET_CHANNELS, ["direct", "Direct"]], labs: MODEL_CHANNELS, models: MODEL_CHANNELS };

async function load(): Promise<{ data: Payload; stale: boolean }> {
  const res = await fetch("/api/tokens");
  if (!res.ok) throw new Error(`The data service returned ${res.status}`);
  return { data: await res.json(), stale: res.headers.get("X-Tokens-Cache") === "stale" };
}

function Panel({ tab, m, dates, channel }: { tab: Tab; m: ReturnType<typeof buildModel>; dates: string[]; channel: ChannelFilter }) {
  switch (tab) {
    case "marketplaces":
      return <Marketplaces m={m} dates={dates} />;
    case "providers":
      return <Providers m={m} dates={dates} channel={channel} channelLabel={CHANNELS.providers?.find(([v]) => v === channel)?.[1] ?? ""} />;
    case "labs":
      return <Labs m={m} dates={dates} channel={channel} />;
    case "models":
      return <Models m={m} dates={dates} channel={channel} />;
    case "instruments":
      return <Instruments m={m} dates={dates} />;
  }
}

export default function TokensPage() {
  const { data: result, error, refetch, isFetching } = useQuery({
    queryKey: ["tokens"],
    queryFn: load,
    retry: 1,
    refetchOnWindowFocus: false,
    // A stale answer means the server is collecting in the background; ask again, up to six times, until it lands.
    refetchInterval: (query) => (query.state.data?.stale && query.state.dataUpdateCount < 7 ? 10_000 : false),
  });
  const [tab, setTab] = useState<Tab>("marketplaces");
  const [range, setRange] = useState(30);
  const [picked, setPicked] = useState<ChannelFilter>("both");
  const m = useMemo(() => (result ? buildModel(result.data) : null), [result]);
  const dates = useMemo(() => m?.last(range) ?? [], [m, range]);

  useEffect(() => {
    const fromHash = window.location.hash.slice(1);
    if (fromHash in TABS) setTab(fromHash as Tab);
  }, []);

  const options = CHANNELS[tab];
  const channel = options?.some(([v]) => v === picked) ? picked : "both";
  const pickTab = (t: Tab) => {
    setTab(t);
    if (!CHANNELS[t]?.some(([v]) => v === picked) && CHANNELS[t]) setPicked("both");
    window.history.replaceState(null, "", `#${t}`);
  };

  return (
    <main className="min-h-screen bg-black px-4 py-10 font-mono text-sm text-gray-200">
      <div className="mx-auto max-w-7xl">
        <h1 className="text-xl text-green-400">Inference token volume</h1>
        {m && (
          <p className="mt-2 text-xs text-gray-500">
            {m.d.marketplaces.length} marketplaces, {m.tracked.length} tracked providers, {m.d.labs.length} labs and {m.d.models.length} models. Complete days through {m.d.through} (UTC); generated{" "}
            {m.d.generated.slice(0, 16).replace("T", " ")} UTC.{result?.stale && " Updating…"}
          </p>
        )}
        {m && m.d.errors.length > 0 && <p className="mt-2 break-words text-xs text-yellow-500">Some sources failed: {m.d.errors.join("; ")}</p>}

        <div className="z-10 -mx-4 mt-6 border-b sm:sticky sm:top-0 border-gray-900 bg-black px-4 pb-3 pt-2">
          <div role="tablist" className="flex gap-5 overflow-x-auto">
            {(Object.keys(TABS) as Tab[]).map((t) => (
              <button key={t} type="button" role="tab" id={`tab-${t}`} aria-selected={t === tab} aria-controls="tokens-panel" onClick={() => pickTab(t)}
                className={`border-b-2 py-2 ${t === tab ? "border-green-400 text-green-400" : "border-transparent text-gray-500 hover:text-gray-200"}`}>
                {TABS[t]}
              </button>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap gap-x-6 gap-y-2">
            <Segmented<number> label="Range" options={[[30, "30d"], [60, "60d"], [90, "90d"]]} value={range} onChange={setRange} />
            {options && <Segmented<ChannelFilter> label="Channel" options={options} value={channel} onChange={setPicked} />}
          </div>
        </div>

        <div role="tabpanel" id="tokens-panel" aria-labelledby={`tab-${tab}`}>
          {m ? (
            <Panel tab={tab} m={m} dates={dates} channel={channel} />
          ) : error && !isFetching ? (
            <p className="mt-10 text-red-400">
              Could not load the numbers. {(error as Error).message}.{" "}
              <button type="button" onClick={() => refetch()} className="underline">Try again</button>
            </p>
          ) : (
            <p className="mt-10 text-gray-500" role="status">Collecting live numbers from every marketplace. The first load can take up to 30 seconds…</p>
          )}
        </div>
      </div>
    </main>
  );
}
