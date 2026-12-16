import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_EQ_BANDS } from '../src/audio/EQChain';
import { DSP_EQ_TYPE_CODES } from '../src/audio/worklets/dspChainMessages';

// Golden checks for public/dsp-chain.wasm (src/engine/dsp_chain.h via
// src/dsp/dsp_wasm_entry.cpp), instantiated exactly like dspChainProcessor.js:
// empty import object, _initialize(), fixed scratch view.

interface DspExports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  scratch_ptr(): number;
  scratch_floats(): number;
  set_eq_band(index: number, type: number, freq: number, q: number, gainDb: number): void;
  set_replaygain(linear: number, limiterEnabled: number): void;
  request_reset(): void;
  process(numFloats: number, channels: number, sampleRate: number, volume: number): void;
  set_playback_rate(rate: number, preservePitch: number): void;
  configure_stretch(channels: number, sampleRate: number): number;
  limiter_latency_frames(sampleRate: number): number;
  stretch_engaged(): number;
  loudness_reset(channels: number, sampleRate: number): void;
  loudness_push(numFloats: number): void;
  loudness_momentary(): number;
  loudness_short_term(): number;
  configure_rack(channels: number, sampleRate: number): number;
  rack_set_module(position: number, module: number, enabled: number): void;
  rack_set_peq(count: number, preampDb: number): void;
  rack_set_peq_band(index: number, type: number, freq: number, q: number, gainDb: number, enabled: number): void;
  rack_set_crossfeed(cutHz: number, feedDb: number): void;
  rack_set_convolver(gainDb: number): void;
  rack_set_ab(bypass: number, trimDb: number): void;
  rack_commit(): void;
  rack_ir_stage(channels: number, frames: number): number;
  rack_ir_commit(): void;
  rack_ir_pending(): number;
  rack_ir_loaded(): number;
  rack_latency_frames(): number;
}

const wasmBytes = readFileSync(path.resolve(__dirname, '../public/dsp-chain.wasm'));
const RATE = 48000;
const TOLERANCE_DB = 0.01;

function instantiate(): { dsp: DspExports; scratch: Float32Array } {
  const module = new WebAssembly.Module(wasmBytes);
  const dsp = new WebAssembly.Instance(module, {}).exports as unknown as DspExports;
  dsp._initialize?.();
  return { dsp, scratch: new Float32Array(dsp.memory.buffer, dsp.scratch_ptr(), dsp.scratch_floats()) };
}

function setGains(dsp: DspExports, gains: number[]): void {
  DEFAULT_EQ_BANDS.forEach((band, i) => {
    dsp.set_eq_band(i, DSP_EQ_TYPE_CODES[band.type] ?? 1, band.frequency, band.Q, gains[i] ?? 0);
  });
}

/** Interleaved stereo sine, both channels identical. */
function stereoSine(freq: number, seconds: number, amplitude: number): Float32Array {
  const frames = Math.round(seconds * RATE);
  const out = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const v = amplitude * Math.sin((2 * Math.PI * freq * i) / RATE);
    out[2 * i] = v;
    out[2 * i + 1] = v;
  }
  return out;
}

/** Run interleaved PCM through the module in worklet-sized blocks. */
function run(
  { dsp, scratch }: { dsp: DspExports; scratch: Float32Array },
  input: Float32Array,
  { channels = 2, volume = 1, blockFrames = 128 } = {}
): Float32Array {
  const out = new Float32Array(input.length);
  const block = blockFrames * channels;
  for (let start = 0; start < input.length; start += block) {
    const n = Math.min(block, input.length - start);
    scratch.set(input.subarray(start, start + n));
    dsp.process(n, channels, RATE, volume);
    out.set(scratch.subarray(0, n), start);
  }
  return out;
}

function rmsDb(samples: Float32Array, from: number): number {
  let sum = 0;
  for (let i = from; i < samples.length; i++) sum += samples[i] * samples[i];
  return 10 * Math.log10(sum / (samples.length - from));
}

/** |H(f)| in dB for the Web Audio BiquadFilterNode formulas (shelves: S = 1, Q ignored). */
function biquadMagnitudeDb(type: BiquadFilterType, f0: number, q: number, gainDb: number, f: number): number {
  const A = 10 ** (gainDb / 40);
  const w0 = (2 * Math.PI * f0) / RATE;
  const cw = Math.cos(w0);
  const sw = Math.sin(w0);
  let b: number[];
  let a: number[];
  if (type === 'peaking') {
    const alpha = sw / (2 * q);
    b = [1 + alpha * A, -2 * cw, 1 - alpha * A];
    a = [1 + alpha / A, -2 * cw, 1 - alpha / A];
  } else {
    const k = 2 * Math.sqrt(A) * (sw / 2) * Math.SQRT2;
    if (type === 'lowshelf') {
      b = [A * ((A + 1) - (A - 1) * cw + k), 2 * A * ((A - 1) - (A + 1) * cw), A * ((A + 1) - (A - 1) * cw - k)];
      a = [(A + 1) + (A - 1) * cw + k, -2 * ((A - 1) + (A + 1) * cw), (A + 1) + (A - 1) * cw - k];
    } else {
      b = [A * ((A + 1) + (A - 1) * cw + k), -2 * A * ((A - 1) + (A + 1) * cw), A * ((A + 1) + (A - 1) * cw - k)];
      a = [(A + 1) - (A - 1) * cw + k, 2 * ((A - 1) - (A + 1) * cw), (A + 1) - (A - 1) * cw - k];
    }
  }
  const w = (2 * Math.PI * f) / RATE;
  const mag = (c: number[]) => Math.hypot(
    c[0] + c[1] * Math.cos(-w) + c[2] * Math.cos(-2 * w),
    c[1] * Math.sin(-w) + c[2] * Math.sin(-2 * w)
  );
  return 20 * Math.log10(mag(b) / mag(a));
}

/** FNV-1a over the little-endian bytes of each float (matches tests/native/dsp_simd_golden.cpp). */
function fnv1a(samples: Float32Array): number {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let h = 2166136261;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

// `npm run test:dsp-golden` prints these for the native (host) build of dsp_chain.h.
const NATIVE_GOLDEN_FNV1A = { limiterOff: 0x8da9a21d, limiterOn: 0xb4d8d9ea };
// ...and these from tests/native/dsp_stretch_golden.cpp (pitch hold).
const STRETCH_GOLDEN_FNV1A = { unityHold: 0x811867b3, held125: 0x815f2789 };
// ...and this from tests/native/dsp_rack_golden.cpp abi_scenario() (the rack, through the C ABI).
const RACK_GOLDEN_FNV1A = 0xc1c63211;

/** dsp_rack_golden.cpp Lcg: uniform in [-0.5, 0.5), as float. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return Math.fround((s >>> 8) / 16777216 - 0.5);
  };
}

/** dsp_rack_golden.cpp lcg_ir(): planar, exponentially decaying noise. */
function lcgIr(channels: number, frames: number, seed: number, decay: number): Float32Array {
  const next = lcg(seed);
  const out = new Float32Array(channels * frames);
  const k = Math.fround(decay);
  for (let c = 0; c < channels; c++) {
    let d = 1;
    for (let i = 0; i < frames; i++) {
      out[c * frames + i] = Math.fround(next() * d);
      d = Math.fround(d * k);
    }
  }
  return out;
}

/** dsp_rack_golden.cpp abi_scenario(), through public/dsp-chain.wasm's rack_* exports. */
function runRackAbiScenario(): Float32Array {
  const inst = instantiate();
  const { dsp } = inst;
  for (let b = 0; b < 8; b++) dsp.set_eq_band(b, 1, 1000, 1, 0);
  dsp.set_replaygain(1, 0);
  dsp.set_playback_rate(1, 0);
  dsp.configure_rack(2, RATE);
  dsp.request_reset();
  dsp.set_replaygain(1.5, 1);
  dsp.rack_set_module(0, 2, 1);
  dsp.rack_set_module(1, 0, 1);
  dsp.rack_set_module(2, 1, 1);
  dsp.rack_set_peq(3, -2.5);
  dsp.rack_set_peq_band(0, 0, 105, 0.7, 5.5, 1);
  dsp.rack_set_peq_band(1, 1, 2200, 1.8, -4, 1);
  dsp.rack_set_peq_band(2, 4, 25, 0.5, 0, 1);
  dsp.rack_set_crossfeed(650, 9.5);
  dsp.rack_set_convolver(-3);
  dsp.rack_commit();
  const ir = lcgIr(2, 3000, 1234, 0.998);
  const ptr = dsp.rack_ir_stage(2, 3000);
  expect(ptr).toBeGreaterThan(0);
  new Float32Array(dsp.memory.buffer, ptr, ir.length).set(ir);
  dsp.rack_ir_commit();
  for (let guard = 0; dsp.rack_ir_pending() && guard < 100_000; guard++) {
    inst.scratch.fill(0, 0, 256);
    dsp.process(256, 2, RATE, 1);
  }
  dsp.request_reset();
  const next = lcg(42);
  const data = new Float32Array(24000 * 2);
  for (let i = 0; i < data.length; i++) data[i] = next();
  for (let pos = 0; pos < data.length; pos += 256) {
    const n = Math.min(256, data.length - pos);
    inst.scratch.set(data.subarray(pos, pos + n));
    dsp.process(n, 2, RATE, 0.9);
    data.set(inst.scratch.subarray(0, n), pos);
  }
  return data;
}

/** dsp_stretch_golden.cpp fresh_chain(): flat EQ, unity gain, stretcher sized for stereo 48 kHz. */
function freshStretchChain(rate: number, hold: boolean): { dsp: DspExports; scratch: Float32Array } {
  const inst = instantiate();
  for (let b = 0; b < 8; b++) inst.dsp.set_eq_band(b, 1, 1000, 1, 0);
  inst.dsp.set_replaygain(1, 0);
  expect(inst.dsp.configure_stretch(2, RATE)).toBe(7200);
  inst.dsp.set_playback_rate(rate, hold ? 1 : 0);
  inst.dsp.request_reset();
  return inst;
}

/** Bit equality of two long buffers (toEqual is slow at this size). */
function sameSamples(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  const x = new Uint32Array(a.buffer, a.byteOffset, a.length);
  const y = new Uint32Array(b.buffer, b.byteOffset, b.length);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

/** Least-squares amplitude of a `freq` sinusoid in channel 0, frames [from, to). */
function toneAmplitude(x: Float32Array, freq: number, from: number, to: number): number {
  let ss = 0, cc = 0, sc = 0, xs = 0, xc = 0;
  for (let i = from; i < to; i++) {
    const w = (2 * Math.PI * freq * i) / RATE;
    const sn = Math.sin(w), cs = Math.cos(w), v = x[2 * i];
    ss += sn * sn; cc += cs * cs; sc += sn * cs; xs += v * sn; xc += v * cs;
  }
  const det = ss * cc - sc * sc;
  return Math.hypot((xs * cc - xc * sc) / det, (xc * ss - xs * sc) / det);
}

/** tests/native/dsp_simd_golden.cpp run(): 8 bands, 1 kHz / 440 Hz stereo, odd chunks. */
function runNativeGoldenVectors(limiter: boolean): Float32Array {
  const inst = instantiate();
  const freqs = [32, 64, 125, 250, 500, 1000, 2000, 4000];
  const gains = [6, -3, 4, 0, -6, 2, 9, -12];
  for (let b = 0; b < 8; b++) {
    const type = b === 0 ? 0 : b === 7 ? 2 : 1;
    inst.dsp.set_eq_band(b, type, freqs[b], 1.4, gains[b]);
  }
  inst.dsp.set_replaygain(limiter ? 2.5 : 1, limiter ? 1 : 0);
  const data = new Float32Array(RATE * 2 + 1);
  for (let i = 0; i < data.length; i++) {
    const t = Math.floor(i / 2) / RATE;
    data[i] = 0.9 * Math.sin(2 * Math.PI * (i % 2 ? 440 : 1000) * t);
  }
  const chunks = [1, 7, 256, 3, 1024, 513];
  for (let pos = 0, k = 0; pos < data.length; k++) {
    const n = Math.min(chunks[k % 6], data.length - pos);
    inst.scratch.set(data.subarray(pos, pos + n));
    inst.dsp.process(n, 2, RATE, 0.8);
    data.set(inst.scratch.subarray(0, n), pos);
    pos += n;
  }
  return data;
}

describe('dsp-chain.wasm (dsp_chain.h for the AudioWorklet)', () => {
  it('is bit-identical to the native build on the golden vectors', () => {
    expect(fnv1a(runNativeGoldenVectors(false)).toString(16)).toBe(NATIVE_GOLDEN_FNV1A.limiterOff.toString(16));
    expect(fnv1a(runNativeGoldenVectors(true)).toString(16)).toBe(NATIVE_GOLDEN_FNV1A.limiterOn.toString(16));
  });

  it('exports the pitch-hold and loudness entry points, with fixed memory', () => {
    const module = new WebAssembly.Module(wasmBytes);
    const names = WebAssembly.Module.exports(module).map((e) => e.name);
    for (const name of [
      'set_playback_rate', 'configure_stretch', 'stretch_engaged', 'limiter_latency_frames',
      'loudness_reset', 'loudness_push', 'loudness_momentary', 'loudness_short_term',
    ]) {
      expect(names).toContain(name);
    }
    // standalone-dsp: 10 MiB, growth off (scripts/wasm-flags.sh documents the budget).
    const { dsp } = instantiate();
    expect(dsp.memory.buffer.byteLength).toBe(10 * 1024 * 1024);
    expect(() => dsp.memory.grow(1)).toThrow();
  });

  it('runs the rack through its C ABI bit-identically to the native golden', () => {
    expect(fnv1a(runRackAbiScenario()).toString(16)).toBe(RACK_GOLDEN_FNV1A.toString(16));
  }, 30_000);

  it('fits the largest stretcher and the rack in one instance, and runs both', () => {
    for (const [channels, rate] of [[2, 192000], [8, 48000], [8, 96000], [1, 384000]] as const) {
      const inst = instantiate();
      const { dsp } = inst;
      const stretch = dsp.configure_stretch(channels, rate);
      // The stretcher's two largest formats (2 ch x 192 kHz, 8 ch x 48 kHz) must still be sized next to the rack.
      expect(stretch > 0, `stretch at ${channels} ch ${rate} Hz`).toBe(channels * rate <= 384000 && rate <= 192000);
      const maxIr = dsp.configure_rack(channels, rate);
      expect(maxIr, `${channels} ch ${rate} Hz`).toBe(Math.floor(131072 / channels / 128) * 128);
      for (let m = 0; m < 3; m++) dsp.rack_set_module(m, m, 1);
      dsp.rack_set_peq(16, -3);
      for (let b = 0; b < 16; b++) dsp.rack_set_peq_band(b, b % 6, 40 * (b + 1), 1, 3, 1);
      dsp.rack_commit();
      const ptr = dsp.rack_ir_stage(channels, maxIr);
      expect(ptr).toBeGreaterThan(0);
      new Float32Array(dsp.memory.buffer, ptr, channels * maxIr).fill(1 / maxIr);
      dsp.rack_ir_commit();
      expect(dsp.rack_ir_stage(channels, maxIr + 1)).toBe(0);
      if (stretch > 0) dsp.set_playback_rate(1.25, 1);
      const n = 128 * channels;
      for (let q = 0; q < 600; q++) {
        inst.scratch.fill(0.1, 0, n);
        dsp.process(n, channels, rate, 1);
      }
      expect(dsp.rack_ir_loaded()).toBe(1);
      expect(dsp.rack_latency_frames()).toBe(128);
      expect(Number.isFinite(inst.scratch[0])).toBe(true);
    }
  }, 60_000);

  it('pitch hold at 1.0x is bit-identical to bypass, and matches the native stretch golden', () => {
    const input = stereoSine(1250, 3, 0.5);
    const bypass = run(freshStretchChain(1.25, false), input);
    expect(sameSamples(bypass, input), 'varispeed 1.25x is a bypass').toBe(true);
    const unity = run(freshStretchChain(1, true), input);
    expect(sameSamples(unity, input), '1.0x with pitch hold is a bypass').toBe(true);

    const inst = freshStretchChain(1.25, true);
    const held = run(inst, input);
    expect(inst.dsp.stretch_engaged()).toBe(1);
    expect(fnv1a(held).toString(16)).toBe(STRETCH_GOLDEN_FNV1A.held125.toString(16));
    // A 1 kHz tone played varispeed at 1.25x comes back at 1 kHz.
    const from = RATE / 2, to = held.length / 2 - RATE / 4;
    expect(toneAmplitude(held, 1000, from, to)).toBeCloseTo(0.5, 1);
    expect(toneAmplitude(held, 1250, from, to)).toBeLessThan(0.005);
  }, 30_000);

  it('pitch hold is unavailable above the format cap (the speed control stays varispeed)', () => {
    const { dsp } = instantiate();
    expect(dsp.configure_stretch(8, 96000)).toBe(0);
    expect(dsp.configure_stretch(2, 384000)).toBe(0);
    expect(dsp.configure_stretch(2, 192000)).toBeGreaterThan(0);
    expect(dsp.configure_stretch(8, 48000)).toBeGreaterThan(0);
  });

  it('meters EBU Tech 3341 case 1 (-23 dBFS stereo sine reads -23 LUFS)', () => {
    const { dsp, scratch } = instantiate();
    dsp.loudness_reset(2, RATE);
    expect(Number.isNaN(dsp.loudness_momentary())).toBe(true);
    const amplitude = 10 ** (-23 / 20);
    const input = stereoSine(1000, 4, amplitude);
    for (let pos = 0; pos < input.length; pos += 4096) {
      const piece = input.subarray(pos, Math.min(input.length, pos + 4096));
      scratch.set(piece);
      dsp.loudness_push(piece.length);
    }
    expect(dsp.loudness_momentary()).toBeCloseTo(-23, 1);
    expect(dsp.loudness_short_term()).toBeCloseTo(-23, 1);
  });

  it('needs no imports, so the worklet can instantiate it synchronously', () => {
    const module = new WebAssembly.Module(wasmBytes);
    expect(WebAssembly.Module.imports(module)).toEqual([]);
    const names = WebAssembly.Module.exports(module).map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining([
      'memory', 'scratch_ptr', 'scratch_floats', 'set_eq_band', 'set_replaygain', 'request_reset', 'process',
    ]));
  });

  it('is bit-exact identity with flat EQ, unity ReplayGain and volume', () => {
    const inst = instantiate();
    setGains(inst.dsp, [0, 0, 0, 0, 0]);
    const input = stereoSine(1000, 0.1, 0.8);
    expect(run(inst, input)).toEqual(input);
  });

  it('matches the BiquadFilterNode magnitude response on steady tones', () => {
    const gains = [6, -3, 4, -6, 9];
    for (const freq of [60, 250, 1000, 4000, 12000]) {
      const inst = instantiate();
      setGains(inst.dsp, gains);
      const input = stereoSine(freq, 1, 0.25);
      const out = run(inst, input);
      const half = input.length / 2;
      const measured = rmsDb(out, half) - rmsDb(input, half);
      const expected = DEFAULT_EQ_BANDS.reduce(
        (db, band, i) => db + biquadMagnitudeDb(band.type, band.frequency, band.Q, gains[i], freq),
        0
      );
      expect(Math.abs(measured - expected), `${freq} Hz: ${measured} vs ${expected} dB`).toBeLessThan(TOLERANCE_DB);
    }
  });

  it('applies ReplayGain and volume', () => {
    const inst = instantiate();
    setGains(inst.dsp, [0, 0, 0, 0, 0]);
    inst.dsp.set_replaygain(0.5, 0);
    const input = stereoSine(1000, 0.5, 0.5);
    const out = run(inst, input, { volume: 0.5 });
    expect(rmsDb(out, 0) - rmsDb(input, 0)).toBeCloseTo(20 * Math.log10(0.25), 3);
  });

  it('limits hot ReplayGain below 0 dBFS', () => {
    const inst = instantiate();
    setGains(inst.dsp, [0, 0, 0, 0, 0]);
    inst.dsp.set_replaygain(2.5, 1);
    const out = run(inst, stereoSine(1000, 1, 0.9));
    let peak = 0;
    for (let i = out.length / 2; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
    expect(peak).toBeLessThan(1);
    expect(peak).toBeGreaterThan(0.8);
  });

  it('limits after the EQ: a +12 dB low shelf under a 50 Hz sine stays at the ceiling', () => {
    // Issue scenario: the limiter used to run before the EQ and let this out at +11 dBFS.
    const inst = instantiate();
    inst.dsp.set_eq_band(0, 0, 250, 1, 12);
    for (let b = 1; b < 5; b++) inst.dsp.set_eq_band(b, 1, 1000, 1, 0);
    inst.dsp.set_replaygain(1, 1);
    const out = run(inst, stereoSine(50, 1, 0.89));
    let peak = 0;
    for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
    expect(20 * Math.log10(peak)).toBeLessThanOrEqual(-1);
    expect(20 * Math.log10(peak)).toBeGreaterThan(-1.2);
  });

  it('reports the limiter latency (5 ms look-ahead + detector lag) and delays only while on', () => {
    const { dsp } = instantiate();
    expect(dsp.limiter_latency_frames(48000)).toBe(240 + 17);
    expect(dsp.limiter_latency_frames(44100)).toBe(Math.round(0.005 * 44100) + 17);
    const impulse = new Float32Array(2 * 1024);
    impulse[2 * 100] = impulse[2 * 100 + 1] = 0.5;
    const first = (x: Float32Array) => x.findIndex((v) => v !== 0) / 2;
    const off = instantiate();
    setGains(off.dsp, [0, 0, 0, 0, 0]);
    expect(first(run(off, impulse))).toBe(100);
    const on = instantiate();
    setGains(on.dsp, [0, 0, 0, 0, 0]);
    on.dsp.set_replaygain(1, 1);
    expect(first(run(on, impulse))).toBe(100 + 257);
  });

  it('does not depend on the render quantum size', () => {
    const gains = [3, 0, -4, 2, 6];
    const input = stereoSine(440, 0.5, 0.6);
    const a = instantiate();
    setGains(a.dsp, gains);
    const b = instantiate();
    setGains(b.dsp, gains);
    expect(run(a, input, { blockFrames: 128 })).toEqual(run(b, input, { blockFrames: 1000 }));
  });

  it('request_reset clears filter history', () => {
    const inst = instantiate();
    setGains(inst.dsp, [0, 0, 12, 0, 0]);
    const input = stereoSine(1000, 0.05, 0.5);
    const first = run(inst, input);
    run(inst, stereoSine(250, 0.05, 0.9));
    inst.dsp.request_reset();
    expect(run(inst, input)).toEqual(first);
  });
});
