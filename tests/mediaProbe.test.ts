import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROBE_HEAD_BYTES, PROBE_TTL_MS, probeMedia, probeTrackMetadata, resetMediaProbeCache } from '../src/audio/mediaProbe';
import { isAbortError } from '../src/utils/abort';
import { installFakeHost, type FakeHost } from './helpers/fakeHost';

const bytes = (name: string) => new Uint8Array(readFileSync(`tests/fixtures/${name}`));
const FLAC = bytes('test.flac');
const BIG_FLAC = bytes('seek-index-40s.flac');
const URL_A = 'https://audio.test/files/a.flac';

let host: FakeHost;
afterEach(() => host?.restore());
beforeEach(() => resetMediaProbeCache());

describe('probeMedia', () => {
  it('reads the format, duration and size from one ranged GET', async () => {
    host = installFakeHost({ '/files/a.flac': BIG_FLAC }, { exposeContentRange: true });
    const probe = await probeMedia({ url: URL_A });

    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]).toMatchObject({ method: 'GET', range: `bytes=0-${PROBE_HEAD_BYTES - 1}` });
    expect(probe).toMatchObject({ container: 'flac', size: BIG_FLAC.length, ranged: true, seekable: true, headIsWholeFile: false });
    expect(probe.sampleRate).toBeGreaterThan(0);
    expect(probe.channels).toBeGreaterThan(0);
    expect(probe.bitDepth).toBeGreaterThan(0);
    expect(probe.duration).toBeCloseTo(40, 0);
    expect(probe.flacHeader?.streamInfo.sampleRate).toBe(probe.sampleRate);
    expect(probe.head.length).toBe(PROBE_HEAD_BYTES);
  });

  it('keeps the head read instead of fetching a small file again', async () => {
    host = installFakeHost({ '/files/a.flac': FLAC }, { exposeContentRange: true });
    const probe = await probeMedia({ url: URL_A });
    expect(probe.headIsWholeFile).toBe(true);
    expect(probe.head.length).toBe(FLAC.length);
  });

  it('is memoized, and callers that arrive together share one request', async () => {
    host = installFakeHost({ '/files/a.flac': FLAC }, { exposeContentRange: true });
    const [first, second] = await Promise.all([probeMedia({ url: URL_A }), probeMedia({ url: URL_A })]);
    const third = await probeMedia({ url: URL_A });
    expect(host.requests).toHaveLength(1);
    expect(second).toBe(first);
    expect(third).toBe(first);
  });

  it('answers for the mirror and the primary host with one request', async () => {
    host = installFakeHost({ '/files/audio/music/a.flac': FLAC }, { exposeContentRange: true });
    await probeMedia({ url: 'https://storage.1ink.us/files/audio/music/a.flac' });
    await probeMedia({ url: 'https://storage.noahcohn.com/files/audio/music/a.flac' });
    expect(host.requests).toHaveLength(1);
  });

  it('re-reads a probe after it expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      host = installFakeHost({ '/files/a.flac': FLAC }, { exposeContentRange: true });
      await probeMedia({ url: URL_A });
      vi.setSystemTime(Date.now() + PROBE_TTL_MS + 1000);
      await probeMedia({ url: URL_A });
      expect(host.requests).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not remember a failure', async () => {
    host = installFakeHost({ '/files/a.flac': FLAC }, { exposeContentRange: true, status: 503 });
    await expect(probeMedia({ url: URL_A })).rejects.toThrow(/503/);
    host.configure({ status: 200 });
    await expect(probeMedia({ url: URL_A })).resolves.toMatchObject({ container: 'flac' });
    expect(host.requests).toHaveLength(2);
  });

  describe('when the host hides Content-Range (production)', () => {
    it('takes the size from the catalog and sends no HEAD', async () => {
      host = installFakeHost({ '/files/a.flac': BIG_FLAC });
      const probe = await probeMedia({ url: URL_A, size: BIG_FLAC.length });
      expect(host.requests.map((r) => r.method)).toEqual(['GET']);
      expect(probe).toMatchObject({ size: BIG_FLAC.length, ranged: true, seekable: true });
    });

    it('asks for Content-Length with one HEAD when the catalog has no size', async () => {
      host = installFakeHost({ '/files/a.flac': BIG_FLAC });
      const probe = await probeMedia({ url: URL_A });
      expect(host.requests.map((r) => r.method)).toEqual(['GET', 'HEAD']);
      expect(probe).toMatchObject({ size: BIG_FLAC.length, ranged: true, seekable: true });
      expect(probe.duration).toBeCloseTo(40, 0);
    });

    it('still reports the duration (but not seekable) when no size can be found', async () => {
      host = installFakeHost({ '/files/a.flac': BIG_FLAC }, { headStatus: 405 });
      const probe = await probeMedia({ url: URL_A });
      expect(probe).toMatchObject({ size: null, ranged: true, seekable: false });
      expect(probe.duration).toBeCloseTo(40, 0);
    });
  });

  it('treats a host that ignores Range as not seekable, and reads only the head of a large file', async () => {
    host = installFakeHost({ '/files/a.flac': BIG_FLAC }, { ignoreRange: true });
    const probe = await probeMedia({ url: URL_A });
    expect(probe).toMatchObject({ ranged: false, seekable: false, size: BIG_FLAC.length, container: 'flac' });
    expect(probe.head.length).toBe(PROBE_HEAD_BYTES);
    expect(host.requests[0]!.cancelled).toBe(true); // the rest of the body was never pulled
  });

  it('recognises WAV and reads its format', async () => {
    host = installFakeHost({ '/files/a.wav': bytes('test.wav') }, { exposeContentRange: true });
    const probe = await probeMedia({ url: 'https://audio.test/files/a.wav' });
    expect(probe).toMatchObject({ container: 'wav', bitDepth: 16 });
    expect(probe.sampleRate).toBeGreaterThan(0);
    expect(probe.duration).toBeGreaterThan(0);
  });

  it('classifies MP3 without a format (the native decoder reports it)', async () => {
    host = installFakeHost({ '/files/a.mp3': bytes('test.mp3') }, { exposeContentRange: true });
    const probe = await probeMedia({ url: 'https://audio.test/files/a.mp3' });
    expect(probe).toMatchObject({ container: 'mp3', sampleRate: null, duration: null });
  });

  describe('abort', () => {
    it('lets one caller leave without cancelling the request another still waits on', async () => {
      host = installFakeHost({ '/files/a.flac': FLAC }, { hang: true });
      const a = new AbortController();
      const b = new AbortController();
      const first = probeMedia({ url: URL_A }, a.signal);
      const second = probeMedia({ url: URL_A }, b.signal);
      await Promise.resolve();

      a.abort();
      await expect(first).rejects.toSatisfy(isAbortError);
      expect(host.requests).toHaveLength(1);
      expect(host.requests[0]!.signal!.aborted).toBe(false);

      b.abort();
      await expect(second).rejects.toSatisfy(isAbortError);
      expect(host.requests[0]!.signal!.aborted).toBe(true);
    });

    it('starts over for the next caller once everyone gave up', async () => {
      host = installFakeHost({ '/files/a.flac': FLAC }, { hang: true });
      const gone = new AbortController();
      const abandoned = probeMedia({ url: URL_A }, gone.signal);
      gone.abort();
      await expect(abandoned).rejects.toSatisfy(isAbortError);

      host.configure({ hang: false, exposeContentRange: true });
      await expect(probeMedia({ url: URL_A })).resolves.toMatchObject({ container: 'flac' });
      expect(host.requests).toHaveLength(2);
    });

    it('rejects at once for a signal that is already aborted, without a request', async () => {
      host = installFakeHost({ '/files/a.flac': FLAC });
      await expect(probeMedia({ url: URL_A }, AbortSignal.abort())).rejects.toSatisfy(isAbortError);
      expect(host.requests).toHaveLength(0);
    });
  });
});

describe('probeTrackMetadata', () => {
  it('reads tags and ReplayGain from the probe bytes without another request', async () => {
    host = installFakeHost({ '/files/loud.flac': bytes('replaygain-loud.flac') }, { exposeContentRange: true });
    const meta = await probeTrackMetadata({ url: 'https://audio.test/files/loud.flac' });
    expect(meta?.replayGain).toBeDefined();
    expect(host.requests).toHaveLength(1);
  });
});
