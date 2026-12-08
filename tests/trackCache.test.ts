import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  createTrackCacheWriter,
  onCacheEviction,
  recordCachedTrack,
  MAX_CACHE_BYTES,
} from '../src/storage/trackCache';

describe('trackCache eviction', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();

    const store = new Map<string, unknown>();
    vi.stubGlobal('caches', {
      open: vi.fn(async () => ({
        delete: vi.fn(async (url: string) => store.delete(url)),
        match: vi.fn(async () => undefined),
        put: vi.fn(async (url: string, res: unknown) => { store.set(url, res); }),
      })),
      delete: vi.fn(async () => true),
    });
  });

  it('notifies listeners when recordCachedTrack triggers eviction over quota', async () => {
    const listener = vi.fn();
    const unsubscribe = onCacheEviction(listener);

    // Simulate two large entries exceeding the cap
    const bigSize = Math.floor(MAX_CACHE_BYTES / 2) + 1024;
    recordCachedTrack('https://example.com/a.flac', bigSize);
    recordCachedTrack('https://example.com/b.flac', bigSize);
    // Third entry should evict the oldest
    recordCachedTrack('https://example.com/c.flac', bigSize);

    // runEviction is async – give microtasks a tick
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(listener).toHaveBeenCalled();
    const event = listener.mock.calls[0][0];
    expect(event.evictedUrls.length).toBeGreaterThan(0);
    expect(event.freedBytes).toBeGreaterThan(0);

    unsubscribe();
  });
});

describe('createTrackCacheWriter (the cache tee)', () => {
  const URL = 'https://audio.test/a.flac';
  let stored: Map<string, Response>;
  let puts: Promise<unknown>[];

  beforeEach(() => {
    localStorage.clear();
    stored = new Map();
    puts = [];
    vi.stubGlobal('caches', {
      open: vi.fn(async () => ({
        // Like the real Cache API: reads the whole body, rejects if the body errors.
        put: vi.fn((url: string, res: Response) => {
          const done = res.arrayBuffer().then((buf) => {
            stored.set(url, new Response(buf, { status: res.status, headers: res.headers }));
          });
          puts.push(done);
          return done;
        }),
        delete: vi.fn(async () => true),
        match: vi.fn(async () => undefined),
      })),
      delete: vi.fn(async () => true),
    });
  });

  const piece = (from: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (from + i) & 0xff);

  it('stores the bytes it was given as a complete 200 once finished', async () => {
    const writer = createTrackCacheWriter(URL, { size: 30, contentType: 'audio/flac' })!;
    expect(writer).not.toBeNull();
    writer.write(piece(0, 10));
    writer.write(piece(10, 20));
    writer.finish();
    await new Promise((r) => setTimeout(r, 0)); // the put starts once caches.open resolves
    await Promise.all(puts);

    const response = stored.get(URL)!;
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/flac');
    expect(response.headers.get('content-length')).toBe('30');
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(Array.from(piece(0, 30)));
  });

  it('copies what it is given, so the caller may reuse its buffer', async () => {
    const writer = createTrackCacheWriter(URL, { size: 4, contentType: null })!;
    const buf = Uint8Array.from([1, 2, 3, 4]);
    writer.write(buf);
    buf.fill(9);
    writer.finish();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.all(puts);
    expect(Array.from(new Uint8Array(await stored.get(URL)!.arrayBuffer()))).toEqual([1, 2, 3, 4]);
  });

  it('leaves no entry behind when aborted', async () => {
    const writer = createTrackCacheWriter(URL, { size: 30, contentType: 'audio/flac' })!;
    writer.write(piece(0, 10));
    writer.abort();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.allSettled(puts);
    expect(stored.has(URL)).toBe(false);
    writer.finish(); // a late finish after an abort is a no-op
    expect(stored.has(URL)).toBe(false);
  });

  it('refuses a file over the cap, and stops (without storing) once more arrives than the cap', async () => {
    expect(createTrackCacheWriter(URL, { size: 100, contentType: null, maxBytes: 50 })).toBeNull();

    const writer = createTrackCacheWriter(URL, { size: null, contentType: null, maxBytes: 50 })!;
    writer.write(piece(0, 40));
    writer.write(piece(40, 40)); // 80 > 50: the tee gives up
    writer.finish();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.allSettled(puts);
    expect(stored.has(URL)).toBe(false);
  });

  it('is unavailable without the Cache API', () => {
    vi.stubGlobal('caches', undefined);
    expect(createTrackCacheWriter(URL, { size: 1, contentType: null })).toBeNull();
  });
});
