import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { DEFAULT_CACHE_DIR, type R2Fetch, r2Config, r2Fetch, r2Store } from '../data/store';

/**
 * Copies the fetch cache between `apps/backend/.cache` and the R2 bucket backtests and prod share.
 *   bun src/trading/toolkit/cache-sync.ts push [prefix]          upload local files R2 doesn't have
 *   bun src/trading/toolkit/cache-sync.ts pull [prefix] [--force] download objects missing locally (--force: all)
 * Needs CLOUDFLARE_ACCOUNT_ID, R2_CACHE_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY.
 */

const CONCURRENCY = 16;

const unescapeXml = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export async function listObjects(r2: R2Fetch, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  let token: string | undefined;
  do {
    const q = new URLSearchParams({ 'list-type': '2', prefix, 'max-keys': '1000' });
    if (token) q.set('continuation-token', token);
    const res = await r2('GET', `?${q}`);
    const xml = await res.text();
    if (!res.ok) throw new Error(`R2 list ${res.status}: ${xml.slice(0, 200)}`);
    for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) out.push(unescapeXml(m[1]!));
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? unescapeXml(/<NextContinuationToken>([^<]*)</.exec(xml)?.[1] ?? '') : undefined;
  } while (token);
  return out;
}

async function localFiles(dir: string, prefix: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith('.json')) out.push(relative(dir, p).split('\\').join('/'));
    }
  };
  await walk(dir);
  return out.filter((f) => f.startsWith(prefix));
}

async function pool<T>(items: T[], work: (item: T) => Promise<void>, label: string): Promise<void> {
  let next = 0;
  let done = 0;
  const run = async () => {
    while (next < items.length) {
      await work(items[next++]!);
      if (++done % 1000 === 0) console.log(`${label} ${done}/${items.length}`);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, run));
}

const keyOf = (file: string) => file.slice(0, -'.json'.length);

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const force = rest.includes('--force');
  const prefix = rest.find((a) => !a.startsWith('--')) ?? '';
  const config = r2Config();
  if (!config) throw new Error('R2 is not configured: set CLOUDFLARE_ACCOUNT_ID, R2_CACHE_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY');
  const r2 = r2Fetch(config);
  const store = r2Store(r2);
  const remote = await listObjects(r2, prefix);
  const local = await localFiles(DEFAULT_CACHE_DIR, prefix);

  if (cmd === 'push') {
    const have = new Set(remote);
    const todo = local.filter((f) => !have.has(f));
    console.log(`push: ${todo.length} of ${local.length} local files are not in R2`);
    await pool(todo, async (f) => store.put(keyOf(f), await readFile(join(DEFAULT_CACHE_DIR, f), 'utf8')), 'pushed');
  } else if (cmd === 'pull') {
    const have = new Set(local);
    const todo = force ? remote : remote.filter((f) => !have.has(f));
    console.log(`pull: ${todo.length} of ${remote.length} objects to download`);
    await pool(todo, async (f) => {
      const value = await store.get(keyOf(f));
      if (value == null) return;
      const file = join(DEFAULT_CACHE_DIR, f);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, value);
    }, 'pulled');
  } else {
    throw new Error('usage: cache-sync.ts push|pull [prefix] [--force]');
  }
  console.log('done');
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
