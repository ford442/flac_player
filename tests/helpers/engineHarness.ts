// Shared harness for the engine browser tests (tests/browser/engine*.test.ts).
// Fixtures are index-coded (scripts/make-seek-fixtures.mjs): every frame carries its
// absolute sample index, so positions and splices are checked exactly, not by ear.
// The tap is the engine processor's output (before the dsp-chain), at the context rate.
import { AudioContextManager } from '../../src/audio/AudioContextManager';
import { EngineBackend, type EngineBackendOptions } from '../../src/audio/engine/EngineBackend';
import { exactIndexAt, indexCodedFrame } from './indexCodedPcm';

/** Acceptance bound for the UI clock against audible output (docs/AUDIO_BACKENDS.md). */
export const UI_TOLERANCE_S = 0.1;

export const fixtureUrl = (name: string) => new URL(`/tests/fixtures/${name}`, window.location.origin).href;

export const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

/** Polls until the probe returns something other than null / undefined / false (0 counts: a sample index). */
export async function waitFor<T>(probe: () => T | null | undefined | false, timeoutMs = 8000, what = 'condition'): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const v = probe();
    if (v !== null && v !== undefined && v !== false) return v;
    if (performance.now() > deadline) throw new Error(`waitFor timed out: ${what}`);
    await sleep(20);
  }
}

export async function fixtureBytes(name: string): Promise<ArrayBuffer> {
  const res = await fetch(fixtureUrl(name));
  if (!res.ok) throw new Error(`fixture ${name}: ${res.status}`);
  return res.arrayBuffer();
}

/** Every frame the processor rendered while playing, as exact fixture indices (see exactIndexAt). */
export class OutputTap {
  /** Stereo index per frame: n, -1 silence, -2 not bit-exact fixture PCM. */
  readonly indices: number[] = [];
  /** Sum of squares per channel. */
  energy: number[] = [];
  channels = 0;
  frames = 0;
  /** Per frame: is any channel non-zero. */
  readonly audible: boolean[] = [];

  push(pcm: Float32Array, channels: number): void {
    if (channels !== this.channels) {
      this.channels = channels;
      this.energy = new Array(channels).fill(0);
    }
    for (let i = 0; i + channels <= pcm.length; i += channels) {
      let any = false;
      for (let c = 0; c < channels; c++) {
        const x = pcm[i + c]!;
        this.energy[c]! += x * x;
        if (x !== 0) any = true;
      }
      this.audible.push(any);
      this.indices.push(channels >= 2 ? exactIndexAt(pcm[i]!, pcm[i + 1]!) : -2);
      this.frames++;
    }
  }

  clear(): void {
    this.indices.length = 0;
    this.audible.length = 0;
    this.energy = new Array(this.channels).fill(0);
    this.frames = 0;
  }

  /** Tap position of the first exact frame carrying `n`. */
  positionOf(n: number, from = 0): number {
    return this.indices.indexOf(n, from);
  }

  /** First exact index in [lo, hi] (frames before a seek are outside it; silence never matches). */
  firstIn(lo: number, hi: number): number | null {
    for (const n of this.indices) if (n >= 0 && n >= lo && n <= hi) return n;
    return null;
  }

  lastExact(): number | null {
    for (let i = this.indices.length - 1; i >= 0; i--) if (this.indices[i]! >= 0) return this.indices[i]!;
    return null;
  }
}

export interface EngineRig {
  engine: EngineBackend;
  manager: AudioContextManager;
  tap: OutputTap;
}

/** An engine on its own manager, with the context at `rate` and the output tap on. */
export async function withEngine(
  options: { rate?: number } & EngineBackendOptions,
  run: (rig: EngineRig) => Promise<void>,
): Promise<void> {
  const manager = new AudioContextManager();
  if (options.rate) manager.setPolicy({ sampleRate: options.rate });
  const engine = new EngineBackend(manager, { sharedRing: options.sharedRing });
  const tap = new OutputTap();
  engine.setOutputTap((pcm, channels) => tap.push(pcm, channels));
  try {
    await engine.initialize();
    await run({ engine, manager, tap });
  } finally {
    engine.destroy();
    if (manager.hasContext()) {
      const context = manager.getContext();
      if (context.state !== 'closed') await context.close();
    }
  }
}

/** Busy-wait the main thread (no event loop turns) for `ms`. */
export function blockMainThread(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* spin */ }
}

/** A 16-bit stereo WAV of index-coded frames [start, start + frames) (as make-seek-fixtures.mjs). */
export function indexCodedWav(rate: number, frames: number, start = 0): ArrayBuffer {
  const data = frames * 4;
  const buf = new ArrayBuffer(44 + data);
  const v = new DataView(buf);
  const ascii = (at: number, text: string) => { for (let i = 0; i < text.length; i++) v.setUint8(at + i, text.charCodeAt(i)); };
  ascii(0, 'RIFF'); v.setUint32(4, 36 + data, true); ascii(8, 'WAVE');
  ascii(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  ascii(36, 'data'); v.setUint32(40, data, true);
  for (let i = 0; i < frames; i++) {
    const [l, r] = indexCodedFrame(start + i);
    v.setInt16(44 + i * 4, l, true);
    v.setInt16(46 + i * 4, r, true);
  }
  return buf;
}
