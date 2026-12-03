export const FRESH_MS = 30 * 60_000;
export const KEEP_MS = 24 * 60 * 60_000;
export const LOCK_MS = 2 * 60_000;

export interface Store {
  get(key: string): Promise<{ body: string; at: number } | undefined>;
  put(key: string, body: string, ttlMs: number): Promise<void>;
}

export function memoryStore(): Store {
  const entries = new Map<string, { body: string; at: number; ttlMs: number }>();
  return {
    get: async (key) => {
      const e = entries.get(key);
      return e && Date.now() - e.at < e.ttlMs ? e : undefined;
    },
    put: async (key, body, ttlMs) => void entries.set(key, { body, at: Date.now(), ttlMs }),
  };
}

export function cacheApiStore(cache: Pick<Cache, "match" | "put">, origin: string): Store {
  const url = (key: string) => `${origin}/__tokens-cache/${key}`;
  return {
    get: async (key) => {
      const res = await cache.match(url(key));
      return res ? { body: await res.text(), at: Number(res.headers.get("x-stored-at")) } : undefined;
    },
    put: (key, body, ttlMs) =>
      cache.put(url(key), new Response(body, {
        headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${Math.round(ttlMs / 1000)}`, "x-stored-at": String(Date.now()) },
      })),
  };
}

export async function cached(
  store: Store,
  build: () => Promise<{ body: string; ok: boolean }>,
  waitUntil: (p: Promise<unknown>) => void,
): Promise<{ body: string; state: "hit" | "stale" | "miss" }> {
  const refresh = async () => {
    const built = await build();
    if (built.ok) await store.put("data", built.body, KEEP_MS);
    return built.body;
  };
  const entry = await store.get("data");
  if (!entry) return { body: await refresh(), state: "miss" };
  if (Date.now() - entry.at < FRESH_MS) return { body: entry.body, state: "hit" };
  if (!(await store.get("lock"))) {
    await store.put("lock", "1", LOCK_MS);
    waitUntil(refresh().catch((e) => console.error("tokens refresh failed", e)));
  }
  return { body: entry.body, state: "stale" };
}
