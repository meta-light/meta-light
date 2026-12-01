/**
 * Fills the open interest cache (`.cache/oi/<source>/`) for every listed Hyperliquid perp. Days already cached are
 * skipped, so a daily run only fetches yesterday, and a rerun fills any gaps the source can still reach. 0xArchive's
 * free plan reaches 30 days back; Coinalyze keeps ~110 days of hourly bars, so it backfills the 80 days before that.
 *
 *   bun src/trading/toolkit/oi-pull.ts                       # every perp, as far back as the plan reaches
 *   bun src/trading/toolkit/oi-pull.ts --coins BTC,kPEPE --start 2026-11-01
 *   bun src/trading/toolkit/oi-pull.ts --source coinalyze    # needs COINALYZE_API_KEY; two requests per coin, 40 a minute
 */
import { parseArgs } from 'node:util';
import { fetchArchivedOpenInterest, fetchCoinalyzeOpenInterest } from '../data/open-interest';

const DAY = 86_400_000;
const { values } = parseArgs({ options: { coins: { type: 'string' }, start: { type: 'string' }, source: { type: 'string', default: '0xarchive' } } });

async function listedPerps(): Promise<string[]> {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'meta' }),
  });
  const meta = (await res.json()) as { universe: { name: string; isDelisted?: boolean }[] };
  return meta.universe.filter((u) => !u.isDelisted).map((u) => u.name);
}

const coins = values.coins?.split(',') ?? (await listedPerps());
const coinalyze = values.source === 'coinalyze';
if (!coinalyze && values.source !== '0xarchive') throw new Error(`--source must be 0xarchive or coinalyze`);
const depthDays = coinalyze ? 120 : Number(process.env.OXARCHIVE_DEPTH_DAYS ?? 30);
const end = Math.floor(Date.now() / DAY) * DAY;
const start = values.start ? Date.parse(values.start) : end - depthDays * DAY;
const fetchOi = coinalyze ? fetchCoinalyzeOpenInterest() : fetchArchivedOpenInterest();

let empty = 0;
const failed: string[] = [];
for (const coin of coins) {
  try {
    const rows = await fetchOi(coin, start, end);
    if (!rows.length) empty++;
  } catch (err) {
    failed.push(`${coin}: ${(err as Error).message.slice(0, 120)}`);
  }
}
console.log(
  `${new Date().toISOString()} ${values.source} open interest ${new Date(start).toISOString().slice(0, 10)}..${new Date(end - DAY).toISOString().slice(0, 10)}: ${coins.length} coins, ${empty} empty, ${failed.length} failed`,
);
for (const f of failed) console.log(`  ${f}`);
if (failed.length === coins.length) process.exit(1);
