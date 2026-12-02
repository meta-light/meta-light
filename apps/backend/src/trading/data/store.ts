import { AwsClient } from 'aws4fetch';

export interface KvStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export const DEFAULT_CACHE_DIR = decodeURIComponent(new URL('../../../.cache', import.meta.url).pathname);

export function diskStore(dir: string): KvStore {
  const fs = import('node:fs/promises');
  const path = import('node:path');
  return {
    async get(key) {
      const [{ readFile }, { join }] = await Promise.all([fs, path]);
      try {
        return await readFile(join(dir, `${key}.json`), 'utf8');
      } catch {
        return null;
      }
    },
    async put(key, value) {
      const [{ mkdir, writeFile }, { dirname, join }] = await Promise.all([fs, path]);
      const file = join(dir, `${key}.json`);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, value);
    },
  };
}

export interface R2Config {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export function r2Config(env: Record<string, string | undefined> = process.env): R2Config | null {
  const { CLOUDFLARE_ACCOUNT_ID: accountId, R2_CACHE_BUCKET: bucket, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
  return accountId && bucket && accessKeyId && secretAccessKey ? { accountId, bucket, accessKeyId, secretAccessKey } : null;
}

/** Signed requests against the bucket's S3 API; `path` is everything after the bucket, query included. */
export type R2Fetch = (method: 'GET' | 'PUT', path: string, body?: string) => Promise<Response>;

export function r2Fetch(config: R2Config): R2Fetch {
  const client = new AwsClient({ accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, service: 's3', region: 'auto' });
  const base = `https://${config.accountId}.r2.cloudflarestorage.com/${config.bucket}`;
  return async (method, path, body) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await client.fetch(`${base}/${path}`, { method, body });
        if ((res.status < 500 && res.status !== 429) || attempt === R2_ATTEMPTS) return res;
      } catch (err) {
        if (attempt === R2_ATTEMPTS) throw err;
      }
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  };
}

const R2_ATTEMPTS = 4;

const objectPath = (key: string) => `${key.split('/').map(encodeURIComponent).join('/')}.json`;

/** Same key layout as {@link diskStore}, so `<key>.json` objects and `.cache` files map one to one. */
export function r2Store(r2: R2Fetch): KvStore {
  return {
    async get(key) {
      const res = await r2('GET', objectPath(key));
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`R2 GET ${key} ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return res.text();
    },
    async put(key, value) {
      const res = await r2('PUT', objectPath(key), value);
      if (!res.ok) throw new Error(`R2 PUT ${key} ${res.status}: ${(await res.text()).slice(0, 200)}`);
    },
  };
}

/** Reads `near` first and copies `far`'s hits into it; writes go to both. */
export function layeredStore(near: KvStore, far: KvStore): KvStore {
  return {
    async get(key) {
      const hit = await near.get(key);
      if (hit != null) return hit;
      const value = await far.get(key);
      if (value != null) await near.put(key, value);
      return value;
    },
    async put(key, value) {
      await Promise.all([near.put(key, value), far.put(key, value)]);
    },
  };
}

/** `.cache` backed by R2 when R2 is configured, unless `CACHE_STORE=disk`; plain `.cache` otherwise. */
export function localStore(env: Record<string, string | undefined> = process.env): KvStore {
  const disk = diskStore(DEFAULT_CACHE_DIR);
  const config = env.CACHE_STORE === 'disk' ? null : r2Config(env);
  return config ? layeredStore(disk, r2Store(r2Fetch(config))) : disk;
}

export function prodStore(env: Record<string, string | undefined> = process.env): KvStore {
  const config = r2Config(env);
  if (!config) throw new Error('prod needs the R2 cache: set CLOUDFLARE_ACCOUNT_ID, R2_CACHE_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY');
  return r2Store(r2Fetch(config));
}

let current: KvStore | null = null;

export const getStore = (): KvStore => (current ??= localStore());

export const setStore = (store: KvStore | null): void => {
  current = store;
};

export async function cachedJson<T>(key: string, fetcher: () => Promise<T>, keep: boolean | ((value: T) => boolean) = true): Promise<T> {
  const store = getStore();
  const hit = await store.get(key);
  if (hit != null) {
    try {
      return JSON.parse(hit) as T;
    } catch {}
  }
  const value = await fetcher();
  if (typeof keep === 'function' ? keep(value) : keep) await store.put(key, JSON.stringify(value));
  return value;
}
