import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchText, TimeoutError } from './interval';

afterEach(() => vi.unstubAllGlobals());

describe('fetchText', () => {
  it('gives up on a response whose body never arrives', async () => {
    const stalled = new Response(new ReadableStream({ start() {} }));
    vi.stubGlobal('fetch', vi.fn(async () => stalled));
    await expect(fetchText('https://example.test/x', {}, 50)).rejects.toBeInstanceOf(TimeoutError);
  });

  it('gives up on a request that never answers', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    await expect(fetchText('https://example.test/x', {}, 50)).rejects.toThrow('timed out after 0.05s');
  });

  it('returns the body when it arrives in time', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok')));
    await expect(fetchText('https://example.test/x', {}, 50)).resolves.toMatchObject({ text: 'ok' });
  });
});
