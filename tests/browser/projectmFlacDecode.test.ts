/**
 * Real-browser playback of the projectM FLACs (https://projectm.1ink.us/songs/) through
 * the engine (#294).
 *
 * These files have frame headers that take sample rate / bit depth from STREAMINFO.
 * @wasm-audio-decoders/flac feeds libFLAC frames without the metadata and reports
 * LOST_SYNC / BAD_HEADER errors, so the engine worker continues from the browser's
 * decodeAudioData of the whole file (engineWorker.ts, `wasmUnusable`) into the same ring.
 *
 * Needs network access; each test skips itself when the host is unreachable.
 */
import { describe, it, expect } from 'vitest';
import { FLACDecoder } from '@wasm-audio-decoders/flac';
import { sleep, waitFor, withEngine } from '../helpers/engineHarness';

const SONGS_BASE = 'https://projectm.1ink.us/songs/';

const SONGS = [
  'Claws of the Angel.flac', // ~80MB, 44.1kHz/24-bit, 5:32 — from the bug report
  'A Chuva.flac',
];

/** STREAMINFO sample rate, channels and total samples (36 bits). */
function readStreamInfo(buf: ArrayBuffer) {
  const b = new Uint8Array(buf, 0, 26);
  const sampleRate = (b[18]! << 12) | (b[19]! << 4) | (b[20]! >> 4);
  const channels = ((b[20]! >> 1) & 0x07) + 1;
  const totalSamples = (b[21]! & 0x0f) * 2 ** 32
    + ((b[22]! << 24) >>> 0) + (b[23]! << 16) + (b[24]! << 8) + b[25]!;
  return { sampleRate, channels, totalSamples };
}

const songUrl = (name: string) => SONGS_BASE + encodeURIComponent(name);

/** STREAMINFO from the head of the file, or null when the host is unreachable (three tries). */
async function headInfo(name: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(songUrl(name), { headers: { Range: 'bytes=0-63' } });
      if (res.ok) return readStreamInfo(await res.arrayBuffer());
    } catch {
      /* the network: try again */
    }
  }
  return null;
}

const isNetworkError = (err: unknown) => err instanceof TypeError && /fetch/i.test(err.message);

/** Load, or skip the test when the network drops the request (not when the engine fails). */
async function loadOrSkip(ctx: { skip(): never }, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (isNetworkError(err)) ctx.skip();
    throw err;
  }
}

describe('projectM FLACs through the engine', () => {
  for (const name of SONGS) {
    it(`plays ${name} from the start and to its end`, async (ctx) => {
      const info = await headInfo(name);
      if (!info) ctx.skip();
      await withEngine({}, async ({ engine, tap }) => {
        const ended: boolean[] = [];
        engine.setOnEndedCallback((e) => ended.push(Boolean(e?.alreadyPlayingNext)));
        await loadOrSkip(ctx, () => engine.load({ url: songUrl(name) }));
        expect(engine.getPlaybackPath()?.strategy).toBe('engine-stream');
        const duration = info!.totalSamples / info!.sampleRate;
        expect(engine.getState().duration).toBeCloseTo(duration, 3);

        await engine.play();
        await waitFor(() => tap.audible.some(Boolean), 60_000, 'audible');
        expect(tap.channels).toBe(info!.channels);

        // Near the end: the stream (WASM or the native continuation) reaches the last frame.
        engine.seek(duration - 1.5);
        await waitFor(() => ended.length > 0, 120_000, 'ended');
        expect(ended).toEqual([false]);
        expect(engine.getEngineStats().underruns).toBe(0);
      });
    }, 300_000);
  }

  it('seeks Claws of the Angel to 100 s and the clock follows', async (ctx) => {
    const info = await headInfo(SONGS[0]!);
    if (!info) ctx.skip();
    await withEngine({}, async ({ engine, tap }) => {
      await loadOrSkip(ctx, () => engine.load({ url: songUrl(SONGS[0]!) }, { startAt: 100 }));
      await engine.play();
      await waitFor(() => tap.audible.some(Boolean), 120_000, 'audible at 100 s');
      await waitFor(() => engine.getState().currentTime > 100.5, 10_000, 'clock moves');
      await sleep(200);
      expect(engine.getState().currentTime).toBeLessThan(105);
    });
  }, 300_000);

  it('WASM-only decode of Claws of the Angel reports errors (upstream bug guard)', async (ctx) => {
    let buf: ArrayBuffer | null = null;
    for (let attempt = 0; attempt < 3 && !buf; attempt++) {
      try {
        const res = await fetch(songUrl(SONGS[0]!), { headers: { Range: 'bytes=0-' } });
        buf = res.ok ? await res.arrayBuffer() : null;
      } catch {
        buf = null;
      }
    }
    if (!buf) ctx.skip();

    const decoder = new FLACDecoder();
    await decoder.ready;
    let errors = 0;
    try {
      const bytes = new Uint8Array(buf!);
      for (let off = 0; off < bytes.length && errors === 0; off += 1 << 20) {
        errors += (await decoder.decode(bytes.subarray(off, off + (1 << 20)))).errors.length;
      }
    } finally {
      decoder.free();
    }
    // If this starts failing, @wasm-audio-decoders/flac was fixed and the native
    // continuation in engineWorker.ts may no longer be needed for these files.
    expect(errors).toBeGreaterThan(0);
  }, 300_000);
});
