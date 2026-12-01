import { describe, expect, it } from 'vitest';
import { listObjects } from '../toolkit/cache-sync';
import { type KvStore, layeredStore, prodStore, type R2Fetch, r2Config, r2Store } from './store';

function memStore(): KvStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k) ?? null, put: async (k, v) => void map.set(k, v) };
}

function fakeR2(objects = new Map<string, string>()): R2Fetch & { objects: Map<string, string>; calls: string[] } {
  const calls: string[] = [];
  const r2 = async (method: 'GET' | 'PUT', path: string, body?: string) => {
    calls.push(`${method} ${path}`);
    if (path.startsWith('?')) {
      const q = new URLSearchParams(path.slice(1));
      const keys = [...objects.keys()].filter((k) => k.startsWith(q.get('prefix') ?? '')).sort();
      const from = Number(q.get('continuation-token') ?? 0);
      const page = keys.slice(from, from + 2);
      const more = from + 2 < keys.length;
      const xml = `<ListBucketResult>${page.map((k) => `<Contents><Key>${k.replace(/&/g, '&amp;')}</Key></Contents>`).join('')}<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ''}</ListBucketResult>`;
      return new Response(xml);
    }
    const name = path.split('/').map(decodeURIComponent).join('/');
    if (method === 'PUT') {
      objects.set(name, body!);
      return new Response('');
    }
    const hit = objects.get(name);
    return hit == null ? new Response('', { status: 404 }) : new Response(hit);
  };
  return Object.assign(r2, { objects, calls });
}

const ENV = { CLOUDFLARE_ACCOUNT_ID: 'a', R2_CACHE_BUCKET: 'b', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' };

describe('r2Store', () => {
  it('stores each key as <key>.json, like the disk cache, and misses as null', async () => {
    const r2 = fakeR2();
    const store = r2Store(r2);
    await store.put('oi/0xarchive/kPEPE/1h/2026-11-02', '[1]');
    expect([...r2.objects.keys()]).toEqual(['oi/0xarchive/kPEPE/1h/2026-11-02.json']);
    expect(await store.get('oi/0xarchive/kPEPE/1h/2026-11-02')).toBe('[1]');
    expect(await store.get('missing')).toBeNull();
  });

  it('throws on errors other than a miss', async () => {
    const store = r2Store(async () => new Response('denied', { status: 403 }));
    await expect(store.get('x')).rejects.toThrow('403');
  });
});

describe('layeredStore', () => {
  it('reads near first, copies far hits into near, and writes both', async () => {
    const near = memStore();
    const far = memStore();
    far.map.set('a', '1');
    const store = layeredStore(near, far);
    expect(await store.get('a')).toBe('1');
    expect(near.map.get('a')).toBe('1');
    far.map.set('a', 'changed');
    expect(await store.get('a')).toBe('1');
    expect(await store.get('b')).toBeNull();
    await store.put('c', '3');
    expect([near.map.get('c'), far.map.get('c')]).toEqual(['3', '3']);
  });
});

describe('store selection', () => {
  it('needs all four R2 settings', () => {
    expect(r2Config(ENV)).toEqual({ accountId: 'a', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's' });
    expect(r2Config({ ...ENV, R2_SECRET_ACCESS_KEY: '' })).toBeNull();
  });

  it('prod falls back to fetch_cache without R2', async () => {
    const queries: string[] = [];
    const sql = { run: async (q: string) => void queries.push(q), all: async <T>(q: string) => (queries.push(q), [] as T[]) };
    expect(await prodStore(sql, {}).get('k')).toBeNull();
    expect(queries[0]).toContain('fetch_cache');
  });
});

describe('listObjects', () => {
  it('follows continuation tokens and unescapes keys', async () => {
    const r2 = fakeR2(new Map(['bars/a&b.json', 'bars/c.json', 'bars/d.json', 'oi/e.json'].map((k) => [k, ''])));
    expect(await listObjects(r2, 'bars/')).toEqual(['bars/a&b.json', 'bars/c.json', 'bars/d.json']);
  });
});
