// The buffered engine (#294) in real Chromium: worker (fetch / FLAC decode / sinc
// converter) → deck rings → two-deck WASM mixer in the AudioWorklet. Fixtures are
// index-coded (scripts/make-seek-fixtures.mjs), so starts, seeks and splices are
// checked to the sample on the processor's output tap. The vitest server answers
// Range requests, so FLAC URLs take the real ranged streaming path.
//
// Both transports run: SharedArrayBuffer rings (the page is cross-origin isolated)
// and transferred chunks over a MessagePort, the path a page without isolation takes.
import { describe, expect, it } from 'vitest';
import { planBeatSync } from '../../src/audio/engine/beatSync';
import { firstDiscontinuity } from '../helpers/indexCodedPcm';
import {
  UI_TOLERANCE_S,
  blockMainThread,
  fixtureBytes,
  fixtureUrl,
  indexCodedWav,
  sleep,
  waitFor,
  withEngine,
  type OutputTap,
} from '../helpers/engineHarness';

const R44 = 44100;
const seekUrl = fixtureUrl('seek-index-40s.flac');
const gaplessA = fixtureUrl('gapless-a.flac');
const gaplessB = fixtureUrl('gapless-b.flac');
const gapless48k = fixtureUrl('gapless-48k.flac');
const index96k = fixtureUrl('index-96k.flac');

const TRANSPORTS = [
  { label: 'shared rings', sharedRing: true, transport: 'shared' },
  { label: 'MessagePort chunks (no cross-origin isolation)', sharedRing: false, transport: 'port' },
] as const;

/** Exact indices once playback started (the priming silence before the first frame dropped). */
function played(tap: OutputTap): number[] {
  const start = tap.indices.findIndex((n) => n !== -1);
  return start < 0 ? [] : tap.indices.slice(start);
}

function endedEvents(engine: { setOnEndedCallback(cb: (e?: { alreadyPlayingNext?: boolean }) => void): void }) {
  const events: boolean[] = [];
  engine.setOnEndedCallback((e) => events.push(Boolean(e?.alreadyPlayingNext)));
  return events;
}

for (const { label, sharedRing, transport } of TRANSPORTS) {
  describe(`engine over ${label}`, () => {
    it('streams a FLAC URL bit-exact and seeks to the sample', async () => {
      await withEngine({ rate: R44, sharedRing }, async ({ engine, tap }) => {
        // A wrong hint: 40 s must come from STREAMINFO.
        await engine.load({ url: seekUrl }, { expectedDuration: 39 });
        expect(engine.getEngineStats().transport).toBe(transport);
        expect(engine.getState().duration).toBeCloseTo(40, 6);
        expect(engine.getPlaybackPath()?.strategy).toBe('engine-stream');
        await engine.play();
        await waitFor(() => (tap.lastExact() ?? 0) > R44 / 2, 8000, 'half a second played');
        const run = played(tap);
        expect(run[0]).toBe(0);
        expect(firstDiscontinuity(run)).toBe(-1);

        for (const target of [30, 39.5, 0, 12.345]) {
          tap.clear();
          engine.seek(target);
          expect(engine.getState().currentTime).toBeCloseTo(target, 6);
          if (!engine.getState().isPlaying) await engine.play();
          const sample = Math.round(target * R44);
          const first = await waitFor(() => tap.firstIn(sample - R44 / 20, sample + R44), 8000, `seek ${target}`);
          expect(first).toBe(sample);
          await waitFor(() => engine.getState().currentTime > target + 0.2, 8000, `clock after ${target}`);
          const audible = tap.lastExact()! / R44;
          expect(Math.abs(audible - engine.getState().currentTime)).toBeLessThan(UI_TOLERANCE_S);
        }
        expect(engine.getEngineStats().underruns).toBe(0);
      });
    });

    it('back-to-back seeks while paused start at the last target, and the clock follows', async () => {
      await withEngine({ rate: R44, sharedRing }, async ({ engine, tap }) => {
        await engine.load({ url: seekUrl });
        engine.seek(10);
        engine.seek(20); // the first restart is aborted before it publishes
        expect(engine.getState().isPlaying).toBe(false);
        await engine.play();
        const first = await waitFor(() => tap.firstIn(9 * R44, 21 * R44), 8000, 'restart');
        expect(first).toBe(20 * R44);
        expect(tap.firstIn(9 * R44, 19 * R44)).toBeNull();
        await waitFor(() => engine.getState().currentTime > 20.3, 8000, 'clock moves');
        const audible = tap.lastExact()! / R44;
        expect(Math.abs(audible - engine.getState().currentTime)).toBeLessThan(UI_TOLERANCE_S);
      });
    });

    it('gapless: the next track follows on the very next sample', async () => {
      await withEngine({ rate: R44, sharedRing }, async ({ engine, tap }) => {
        const events = endedEvents(engine);
        engine.setGaplessSettings({ mode: 'gapless', crossfadeMs: 0 });
        await engine.load({ url: gaplessA }, { key: 'a', startAt: 2.5, expectedDuration: 3 });
        engine.preload({ source: { url: gaplessB }, key: 'b', duration: 3 });
        await engine.play();
        await waitFor(() => events.length > 0, 10_000, 'transition');
        expect(events[0]).toBe(true);
        await waitFor(() => (tap.lastExact() ?? 0) > 3 * R44 + R44 / 4, 8000, 'into B');

        // B's first index continues A's: one contiguous run across the boundary.
        const run = played(tap);
        expect(run[0]).toBe(2.5 * R44);
        const boundary = run.indexOf(3 * R44);
        expect(boundary).toBeGreaterThan(0);
        expect(run[boundary - 1]).toBe(3 * R44 - 1);
        expect(firstDiscontinuity(run)).toBe(-1);
        // B is the current track now, and the clock restarted with it.
        expect(engine.getState().duration).toBeCloseTo(3, 6);
        expect(engine.getState().currentTime).toBeLessThan(0.6);
        expect(engine.getEngineStats().underruns).toBe(0);
      });
    });

    it('beat sync: the next track comes in on its bar at our tempo and is bit-exact again after the glide', async () => {
      await withEngine({ rate: R44, sharedRing }, async ({ engine, tap }) => {
        const events = endedEvents(engine);
        const grid = (bpm: number, firstDownbeat: number) => ({
          period: 60 / bpm, firstBeat: firstDownbeat, firstDownbeat, lastBeat: 39.9, confidence: 0.9, drift: false,
        });
        const a = grid(120, 0.25);
        const b = grid(122, 0.1);
        const plan = planBeatSync({ grid: a, duration: 40 }, { grid: b, duration: 40 }, 2, R44)!;
        engine.setGaplessSettings({ mode: 'beat-sync', crossfadeMs: 500, beatSyncBars: 2 });
        await engine.load({ url: seekUrl }, { key: 'a', startAt: 34, expectedDuration: 40 });
        engine.preload({ source: { url: seekUrl }, key: 'b', duration: 40 });
        engine.setTransitionBeats('b', { current: a, next: b });
        await waitFor(() => !engine.getState().prebufferingNext, 8000, 'preloaded');
        await engine.play();
        await waitFor(() => events.length > 0, 10_000, 'beat fade');
        expect(events[0]).toBe(true);
        const after = (plan.fadeFrames + plan.glideFrames) / R44;
        await waitFor(() => engine.getState().currentTime > after + 0.5, 12_000, 'past the glide');
        // A alone, exact, up to the planned frame (read late: tap blocks trail the event).
        const whole = played(tap);
        expect(whole[0]).toBe(34 * R44);
        const aEnd = firstDiscontinuity(whole);
        expect(Math.abs(34 * R44 + aEnd - Math.ceil(plan.startAt))).toBeLessThanOrEqual(2);
        const from = aEnd + plan.fadeFrames + plan.glideFrames + 2;
        const exact = whole.slice(from);
        expect(exact.length).toBeGreaterThan(R44 / 4);
        expect(firstDiscontinuity(exact)).toBe(-1);
        // B read `rate` frames per output frame through the fade, half the bend over the glide.
        const read = plan.rate * plan.fadeFrames + plan.glideFrames * (1 + (plan.rate - 1) / 2) + 2;
        expect(Math.abs(exact[0]! - read)).toBeLessThanOrEqual(3);
        const audible = tap.lastExact()! / R44;
        expect(Math.abs(audible - engine.getState().currentTime)).toBeLessThan(UI_TOLERANCE_S);
        expect(engine.getEngineStats().underruns).toBe(0);
      });
    });

    it('stays fed while the main thread is blocked for 2 s', async () => {
      await withEngine({ rate: R44, sharedRing }, async ({ engine, tap }) => {
        await engine.load({ url: seekUrl });
        await engine.play();
        await waitFor(() => (tap.lastExact() ?? 0) > R44 / 2, 8000, 'playing');
        blockMainThread(2000);
        await sleep(400); // tap blocks and stats queued during the block arrive
        expect(engine.getEngineStats().underruns).toBe(0);
        const run = played(tap);
        expect(firstDiscontinuity(run)).toBe(-1);
        expect(run.at(-1)!).toBeGreaterThan(2.4 * R44);
      });
    });
  });
}

describe('engine', () => {
  it('gapless across a rate change (44.1 → 48 kHz) is sample-exact', async () => {
    await withEngine({ rate: 48000 }, async ({ engine, tap }) => {
      const events = endedEvents(engine);
      engine.setGaplessSettings({ mode: 'gapless', crossfadeMs: 0 });
      // A is converted to the 48 kHz context; from 2 s it is exactly 1 s = 48000 frames long.
      await engine.load({ url: gaplessA }, { key: 'a', startAt: 2, expectedDuration: 3 });
      engine.preload({ source: { url: gapless48k }, key: 'b', duration: 1 });
      await engine.play();
      await waitFor(() => events.length > 0, 10_000, 'transition');
      expect(events[0]).toBe(true);
      // A's converted frames are not fixture PCM (bar the odd phase-aligned one), so B's
      // index 0 is the first frame that decodes to 0.
      const aStart = tap.audible.indexOf(true);
      const b0 = await waitFor(() => {
        const at = tap.positionOf(0, aStart);
        return at >= 0 && tap.frames > at + 24000 ? at : false;
      }, 8000, 'into B');
      expect(b0 - aStart).toBe(48000);
      // No gap: every frame of A's converted tail is there, then B bit-exact from index 0.
      expect(tap.audible.slice(aStart, b0).every(Boolean)).toBe(true);
      expect(tap.indices[b0 - 1]).toBe(-2);
      expect(firstDiscontinuity(tap.indices.slice(b0, b0 + 24000))).toBe(-1);
      expect(engine.getState().duration).toBeCloseTo(1, 6);
    });
  });

  it('crossfades FLAC → FLAC with an equal-power overlap', async () => {
    await withEngine({ rate: R44 }, async ({ engine, tap }) => {
      const events = endedEvents(engine);
      const fade = R44 / 2;
      engine.setGaplessSettings({ mode: 'crossfade', crossfadeMs: 500 });
      await engine.load({ url: gaplessA }, { key: 'a', startAt: 1.5, expectedDuration: 3 });
      engine.preload({ source: { url: gaplessB }, key: 'b', duration: 3 });
      await engine.play();
      await waitFor(() => events.length > 0, 10_000, 'crossfade start');
      expect(events[0]).toBe(true);
      // B started with the fade: 0.5 s in, the overlap is over and B is bit-exact.
      await waitFor(() => (tap.lastExact() ?? 0) > 3 * R44 + fade + R44 / 4, 8000, 'past the fade');

      const run = played(tap);
      expect(run[0]).toBe(1.5 * R44);
      const aEnd = firstDiscontinuity(run); // A alone, exact, up to the fade
      expect(aEnd).toBeGreaterThan(0);
      expect(Math.abs(run[aEnd - 1]! - (3 * R44 - fade))).toBeLessThanOrEqual(2);
      const bStart = run.findIndex((n, i) => i >= aEnd && n > 3 * R44 && run[i + 1] === n + 1 && run[i + 100] === n + 100);
      expect(bStart).toBeGreaterThan(aEnd);
      // The overlap is `fade` frames long, B advanced through all of it, and the mix in
      // between is neither track alone (both play) and never silent.
      expect(Math.abs(bStart - aEnd - fade)).toBeLessThanOrEqual(2);
      expect(Math.abs(run[bStart]! - (3 * R44 + fade))).toBeLessThanOrEqual(2);
      const middle = run.slice(aEnd + 100, bStart - 100);
      expect(middle.every((n) => n === -2)).toBe(true);
      expect(firstDiscontinuity(run.slice(bStart))).toBe(-1);
    });
  });

  it('a beat fade longer than the ring keeps reading the outgoing track; a seek inside it frees the deck', async () => {
    await withEngine({ rate: R44 }, async ({ engine }) => {
      const events = endedEvents(engine);
      const grid = { period: 60 / 110, firstBeat: 0, firstDownbeat: 0, lastBeat: 39.6, confidence: 0.9, drift: false };
      engine.setGaplessSettings({ mode: 'beat-sync', crossfadeMs: 500, beatSyncBars: 8 }); // 17.5 s, the ring holds 16
      engine.setPlaybackRate(4, false);
      await engine.load({ url: seekUrl }, { key: 'a', startAt: 20, expectedDuration: 40 });
      engine.preload({ source: { url: seekUrl }, key: 'b', duration: 40 });
      engine.setTransitionBeats('b', { current: grid, next: grid });
      await engine.play();
      await waitFor(() => events.length > 0, 10_000, 'beat fade');
      await waitFor(() => engine.getState().currentTime > 18.5, 12_000, 'past the fade');
      expect(engine.getEngineStats().underruns).toBe(0);

      engine.preload({ source: { url: seekUrl }, key: 'c', duration: 40 });
      engine.setTransitionBeats('c', { current: grid, next: grid });
      await waitFor(() => events.length > 1, 12_000, 'the next beat fade');
      engine.preload({ source: { url: gaplessA }, key: 'd', duration: 3 });
      await sleep(200);
      expect(engine.getState().prebufferingNext).toBe(true); // both decks are playing
      engine.seek(5);
      await waitFor(() => !engine.getState().prebufferingNext, 5000, 'a free deck after the seek');
      expect(engine.getState().currentTime).toBeLessThan(12);
    });
  }, 45_000);

  it('plays 96 kHz bit-exact in a 96 kHz context', async () => {
    await withEngine({ rate: 96000 }, async ({ engine, tap }) => {
      await engine.load({ url: index96k });
      expect(engine.getState().duration).toBeCloseTo(2, 6);
      await engine.play();
      await waitFor(() => (tap.lastExact() ?? 0) > 48000, 8000, 'half a second');
      const run = played(tap);
      expect(run[0]).toBe(0);
      expect(firstDiscontinuity(run)).toBe(-1);
      engine.seek(1.5);
      tap.clear();
      const first = await waitFor(() => tap.firstIn(140000, 192000), 8000, 'seek');
      expect(first).toBe(144000);
    });
  });

  it('converts 96 kHz to a 48 kHz context: exactly 2 s of output, then the end', async () => {
    await withEngine({ rate: 48000 }, async ({ engine, tap }) => {
      const events = endedEvents(engine);
      await engine.load({ url: index96k });
      await engine.play();
      await waitFor(() => events.length > 0, 8000, 'ended');
      expect(events[0]).toBe(false);
      await sleep(100);
      // The tap stops with playback at the end, so the last audible frame closes the track.
      const start = tap.audible.indexOf(true);
      const end = tap.audible.lastIndexOf(true) + 1;
      expect(end - start).toBe(96000);
      expect(tap.audible.slice(start, end).every(Boolean)).toBe(true);
      expect(engine.getEngineStats().underruns).toBe(0);
    });
  });

  it('plays a local FLAC Blob through the same range reader and seeks', async () => {
    await withEngine({ rate: R44 }, async ({ engine, tap }) => {
      const blob = new Blob([await fixtureBytes('seek-index-40s.flac')], { type: 'audio/flac' });
      await engine.load({ blob, name: 'seek-index-40s.flac' });
      expect(engine.getState().duration).toBeCloseTo(40, 6);
      expect(engine.getPlaybackPath()?.strategy).toBe('engine-stream');
      engine.seek(20);
      tap.clear();
      await engine.play();
      const first = await waitFor(() => tap.firstIn(19 * R44, 21 * R44), 8000, 'blob seek');
      expect(first).toBe(20 * R44);
    });
  });

  it('decodes formats the WASM decoder does not read into the same ring (MP3, WAV)', async () => {
    await withEngine({}, async ({ engine, tap }) => {
      await engine.load({ url: fixtureUrl('test.mp3') });
      expect(engine.getPlaybackPath()?.strategy).toBe('engine-decoded');
      expect(engine.getState().duration).toBeGreaterThan(0.9);
      await engine.play();
      await waitFor(() => tap.audible.some(Boolean), 8000, 'mp3 audible');
    });
    // decodeAudioData output goes into the ring untouched: an index-coded WAV stays exact.
    const wav = indexCodedWav(R44, R44, 1000);
    for (const source of [{ bytes: wav, name: 'index.wav' }, { blob: new Blob([wav], { type: 'audio/wav' }), name: 'index.wav' }]) {
      await withEngine({ rate: R44 }, async ({ engine, tap }) => {
        await engine.load(source);
        expect(engine.getPlaybackPath()?.strategy).toBe('engine-decoded');
        expect(engine.getState().duration).toBeCloseTo(1, 6);
        await engine.play();
        await waitFor(() => (tap.lastExact() ?? 0) > 1000 + R44 / 2, 8000, 'wav played');
        const run = played(tap);
        expect(run[0]).toBe(1000);
        expect(firstDiscontinuity(run)).toBe(-1);
      });
    }
  });

  it('a superseded load rejects with AbortError; the newer one plays', async () => {
    await withEngine({ rate: R44 }, async ({ engine, tap }) => {
      const controller = new AbortController();
      const first = engine.load({ url: seekUrl }, { signal: controller.signal });
      controller.abort();
      await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      await engine.load({ url: gaplessA }, { startAt: 1 });
      expect(engine.getState().duration).toBeCloseTo(3, 6);
      await engine.play();
      const start = await waitFor(() => tap.firstIn(0, 3 * R44), 8000, 'newer load');
      expect(start).toBe(R44);
    });
  });

  it('varispeed: 2× without pitch hold advances the clock twice as fast, 1× is bit-exact again', async () => {
    await withEngine({ rate: R44 }, async ({ engine, tap, manager }) => {
      await engine.load({ url: seekUrl });
      await engine.play();
      await waitFor(() => (tap.lastExact() ?? 0) > R44 / 4, 8000, 'playing');
      engine.setPlaybackRate(2, false);
      const context = manager.getContext();
      await sleep(100);
      const t0 = engine.getState().currentTime;
      const c0 = context.currentTime;
      await sleep(600);
      const speed = (engine.getState().currentTime - t0) / (context.currentTime - c0);
      expect(speed).toBeGreaterThan(1.9);
      expect(speed).toBeLessThan(2.1);
      engine.setPlaybackRate(1, false);
      tap.clear();
      await waitFor(() => {
        const run = played(tap).filter((n) => n >= 0);
        return run.length > 4096 && firstDiscontinuity(run.slice(-4096)) === -1;
      }, 8000, 'exact again at 1×');
    });
  });
});
