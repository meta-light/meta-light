import { getCloudflareContext } from "@opennextjs/cloudflare";
import { cached, cacheApiStore, memoryStore } from "@/lib/tokens/cache";
import { collect } from "@/lib/tokens/collect";
import { toPayload } from "@/lib/tokens/payload";

export const dynamic = "force-dynamic";

const DAYS = 90;
const memory = memoryStore();

async function build() {
  const payload = toPayload(await collect(DAYS));
  // A run that lost OpenRouter or most of its sources must not replace a good cached copy.
  const ok = payload.errors.length <= 20 && payload.usage.some((u: any) => u.channel === "openrouter");
  return { body: JSON.stringify(payload), ok };
}

export async function GET(request: Request) {
  const edge = (globalThis as any).caches?.default as Cache | undefined;
  const store = edge ? cacheApiStore(edge, new URL(request.url).origin) : memory;
  try {
    const { ctx } = getCloudflareContext();
    const { body, state } = await cached(store, build, (p) => ctx.waitUntil(p));
    return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Tokens-Cache": state } });
  } catch (e) {
    console.error("tokens collection failed", e);
    return Response.json({ error: "Could not load token data" }, { status: 502 });
  }
}
