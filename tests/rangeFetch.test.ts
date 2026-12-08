import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  confirmRangeSupport,
  createHeadReader,
  fetchRangeBytes,
  streamBody,
  withHead,
  type RemoteAudioProbe,
} from '../src/utils/rangeFetch';
import { isAbortError } from '../src/utils/abort';
import { installFakeHost, type FakeHost } from './helpers/fakeHost';

const FILE = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 7) & 0xff);
const URL = 'https://audio.test/a.bin';
const files = { '/a.bin': FILE };

let host: FakeHost;
afterEach(() => host?.restore());

async function collect(gen: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const part of gen) parts.push(part);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

describe('fetchRangeBytes', () => {
  it('reports a 206 as ranged and reads the total from Content-Range when exposed', async () => {
    host = installFakeHost(files, { exposeContentRange: true });
    const got = await fetchRangeBytes(URL, 0, 1000);
    expect(got).toMatchObject({ ranged: true, total: FILE.length, contentType: 'audio/flac' });
    expect(Array.from(got.bytes)).toEqual(Array.from(FILE.subarray(0, 1000)));
  });

  it('still reports ranged, with an unknown total, when the host hides Content-Range', async () => {
    host = installFakeHost(files);
    const got = await fetchRangeBytes(URL, 0, 1000);
    expect(got).toMatchObject({ ranged: true, total: null });
    expect(got.bytes.length).toBe(1000);
  });

  it('takes a short 206 from byte 0 as the whole file (its Content-Length is the size)', async () => {
    host = installFakeHost({ '/a.bin': FILE.subarray(0, 300) });
    const got = await fetchRangeBytes(URL, 0, 1000);
    expect(got).toMatchObject({ ranged: true, total: 300 });
    expect(got.bytes.length).toBe(300);
  });

  it('reads only what it asked for when the host ignores Range', async () => {
    host = installFakeHost(files, { ignoreRange: true });
    const got = await fetchRangeBytes(URL, 0, 1000);
    expect(got).toMatchObject({ ranged: false, total: FILE.length });
    expect(got.bytes.length).toBe(1000);
    expect(host.requests[0]!.cancelled).toBe(true);
  });
});

describe('confirmRangeSupport', () => {
  const probe = (contentLength: number | null): RemoteAudioProbe => ({
    url: URL,
    contentLength,
    acceptsRanges: false,
    contentType: null,
  });

  it('accepts a 206 plus the HEAD Content-Length when Content-Range is not exposed', async () => {
    host = installFakeHost(files);
    await expect(confirmRangeSupport(probe(FILE.length))).resolves.toMatchObject({ acceptsRanges: true, contentLength: FILE.length });
  });

  it('takes the total from Content-Range when it is exposed', async () => {
    host = installFakeHost(files, { exposeContentRange: true });
    await expect(confirmRangeSupport(probe(null))).resolves.toMatchObject({ acceptsRanges: true, contentLength: FILE.length });
  });

  it('refuses a 206 that gives no size at all', async () => {
    host = installFakeHost(files);
    await expect(confirmRangeSupport(probe(null))).resolves.toMatchObject({ acceptsRanges: false });
  });

  it('refuses a host that answers a Range request with 200', async () => {
    host = installFakeHost(files, { ignoreRange: true });
    await expect(confirmRangeSupport(probe(FILE.length))).resolves.toMatchObject({ acceptsRanges: false });
  });
});

describe('head readers', () => {
  it('serves reads inside the head from memory and the rest from the reader', async () => {
    const read = vi.fn(async (start: number, end: number) => FILE.subarray(start, end));
    const reader = withHead({ size: FILE.length, seekable: true, read }, FILE.subarray(0, 1000));
    expect(Array.from(await reader.read(10, 20))).toEqual(Array.from(FILE.subarray(10, 20)));
    expect(read).not.toHaveBeenCalled();
    await reader.read(900, 1100);
    expect(read).toHaveBeenCalledWith(900, 1100, undefined);
  });

  it('reads short at the end of the head, as at EOF', async () => {
    const reader = createHeadReader(FILE.subarray(0, 100), 5000);
    expect((await reader.read(90, 200)).length).toBe(10);
    expect((await reader.read(500, 600)).length).toBe(0);
    expect(reader.seekable).toBe(false);
  });
});

describe('streamBody', () => {
  it('makes one plain GET from byte 0 and yields the file in order', async () => {
    host = installFakeHost(files);
    const got = await collect(streamBody(URL, { size: FILE.length, ranged: true }));
    expect(got).toEqual(FILE);
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]!.range).toBeNull();
  });

  it('starts at an offset with Range: bytes=N-', async () => {
    host = installFakeHost(files);
    const got = await collect(streamBody(URL, { start: 40_000, size: FILE.length, ranged: true }));
    expect(got).toEqual(FILE.subarray(40_000));
    expect(host.requests[0]!.range).toBe('bytes=40000-');
  });

  it('drops the bytes before the offset when the host answers a ranged request with 200', async () => {
    host = installFakeHost(files, { ignoreRange: true });
    const got = await collect(streamBody(URL, { start: 40_000, size: FILE.length, ranged: true }));
    expect(got).toEqual(FILE.subarray(40_000));
  });

  it('refuses an offset on a host without Range support', async () => {
    host = installFakeHost(files);
    await expect(collect(streamBody(URL, { start: 10 }))).rejects.toThrow(/Range/);
  });

  it('resumes from the next unread byte when the connection drops', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      host = installFakeHost(files, { dropAfter: [20_000, 30_000], chunkBytes: 5_000 });
      const pending = collect(streamBody(URL, { size: FILE.length, ranged: true }));
      await vi.runAllTimersAsync();
      expect(await pending).toEqual(FILE);
      expect(host.requests.map((r) => r.range)).toEqual([null, 'bytes=20000-', 'bytes=50000-']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after repeated drops without progress', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      host = installFakeHost(files, { dropAfter: [0, 0, 0, 0, 0], chunkBytes: 5_000 });
      const pending = collect(streamBody(URL, { size: FILE.length, ranged: true, maxResumes: 2 }));
      const settled = pending.then(() => 'ok', (err: Error) => err.message);
      await vi.runAllTimersAsync();
      await expect(settled).resolves.toMatch(/network error/);
      expect(host.requests).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not resume without Range support: a drop is an error', async () => {
    host = installFakeHost(files, { dropAfter: [10_000], chunkBytes: 5_000 });
    await expect(collect(streamBody(URL, { size: FILE.length, ranged: false }))).rejects.toThrow(/network error/);
    expect(host.requests).toHaveLength(1);
  });

  it('cancels the request when the consumer stops early', async () => {
    host = installFakeHost(files, { chunkBytes: 1_000 });
    for await (const part of streamBody(URL, { size: FILE.length, ranged: true })) {
      expect(part.length).toBeGreaterThan(0);
      break;
    }
    await vi.waitFor(() => expect(host.requests[0]!.cancelled).toBe(true));
  });

  it('rejects with an AbortError when the signal aborts mid-body', async () => {
    host = installFakeHost(files, { chunkBytes: 1_000 });
    const controller = new AbortController();
    await expect((async () => {
      for await (const part of streamBody(URL, { size: FILE.length, ranged: true, signal: controller.signal })) {
        expect(part.length).toBeGreaterThan(0);
        controller.abort();
      }
    })()).rejects.toSatisfy(isAbortError);
    // The request carried the caller's signal, so aborting it is what hangs up the connection.
    expect(host.requests[0]!.signal!.aborted).toBe(true);
    expect(host.requests).toHaveLength(1); // an abort is not a dropped connection: no resume
  });

  it('stops on an HTTP error status', async () => {
    host = installFakeHost(files, { status: 503 });
    await expect(collect(streamBody(URL, { size: FILE.length, ranged: true }))).rejects.toThrow(/503/);
  });
});
