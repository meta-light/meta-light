import { afterEach, describe, expect, it, vi } from "vitest";
import { changeOf, lastDays, pct, slotted, usd } from "../../app/tokens/model";
import { cached, FRESH_MS, KEEP_MS, memoryStore } from "../../lib/tokens/cache";

afterEach(() => void vi.useRealTimers());

describe("tokens helpers", () => {
  it("formats changes", () => {
    expect(changeOf(5, 0).text).toBe("new");
    expect(changeOf(0, 0).text).toBe("—");
    expect(changeOf(50, 100)).toEqual({ text: "▼ 50%", tone: "down" });
    expect(changeOf(1500, 100).text).toBe("▲ 15×");
  });
  it("formats money and percents", () => {
    expect([usd(1234.4), usd(2), usd(0.5), usd(undefined), pct(0.05), pct(0.5)]).toEqual(["$1,234", "$2.00", "$0.5", "—", "5.0%", "50%"]);
  });
  it("builds windows ending on the last complete day", () => {
    expect(lastDays("2026-03-02", 3)).toEqual(["2026-02-28", "2026-03-01", "2026-03-02"]);
    expect(lastDays("2026-03-02", 3, 1).at(-1)).toBe("2026-02-27");
  });
  it("folds ids without a slot into Other and drops empty ones", () => {
    const s = (v: number) => new Map([["d", v]]);
    const out = slotted(new Map([["a", s(1)], ["b", s(2)], ["c", s(3)], ["z", s(0)]]), new Map([["a", 0], ["z", 1]]), (id) => id, ["d"]);
    expect(out.map((x) => [x.label, x.data.get("d")])).toEqual([["a", 1], ["Other (2)", 5]]);
  });
});

describe("tokens cache", () => {
  const setup = () => {
    vi.useFakeTimers();
    let n = 0;
    const state = { ok: true };
    const pending: Promise<unknown>[] = [];
    const store = memoryStore();
    const get = () => cached(store, async () => ({ body: String(++n), ok: state.ok }), (p) => void pending.push(p));
    return { get, state, pending, builds: () => n };
  };
  it("serves fresh for 30 minutes, then stale while one refresh runs", async () => {
    const t = setup();
    expect(await t.get()).toEqual({ body: "1", state: "miss" });
    vi.advanceTimersByTime(FRESH_MS - 1);
    expect(await t.get()).toEqual({ body: "1", state: "hit" });
    vi.advanceTimersByTime(1);
    expect((await t.get()).state).toBe("stale");
    await t.get();
    await Promise.all(t.pending);
    expect(t.builds()).toBe(2);
    expect(await t.get()).toEqual({ body: "2", state: "hit" });
  });
  it("keeps the last good copy when a refresh is bad", async () => {
    const t = setup();
    await t.get();
    vi.advanceTimersByTime(FRESH_MS);
    t.state.ok = false;
    await t.get();
    await Promise.all(t.pending);
    expect(await t.get()).toEqual({ body: "1", state: "stale" });
    vi.advanceTimersByTime(KEEP_MS);
    expect((await t.get()).state).toBe("miss");
  });
});
