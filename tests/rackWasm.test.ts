import { readFileSync } from 'fs';
import path from 'path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { matchRackLoudness, pinkNoise } from '../src/audio/rack/loudnessMatch';
import { decodeIrWav, fitIr, irChannel, prepareIr, resampleIr, type PlanarIr } from '../src/audio/rack/rackIr';
import { runRackJob } from '../src/audio/rack/rackJobs';
import { defaultRackPreset, encodeRackPreset, type RackPreset } from '../src/audio/rack/rackPreset';
import { instantiateRackWasm } from '../src/audio/rack/rackWasm';
import type { DspChainOptions, DspRackWire } from '../src/audio/worklets/dspChainMessages';

// The rack's main-thread / worker side against the real public/dsp-chain.wasm: impulse
// response import and resampling (rackIr.ts), the A/B loudness match (loudnessMatch.ts),
// and the dsp-chain worklet's rack messages (dspChainProcessor.js).

const RATE = 48000;
const wasmBytes = readFileSync(path.resolve(__dirname, '../public/dsp-chain.wasm'));
const FIXTURES = path.resolve(__dirname, 'fixtures/autoeq');
const irWav = new Uint8Array(readFileSync(path.join(FIXTURES, 'hd650-minimum-phase-48000Hz.wav')));

const wasm = () => instantiateRackWasm(new WebAssembly.Module(wasmBytes));

/** |DFT| in dB of an IR channel at `freq`. */
function responseDb(h: Float32Array, freq: number, rate: number): number {
  let re = 0;
  let im = 0;
  const w = (2 * Math.PI * freq) / rate;
  for (let n = 0; n < h.length; n++) {
    re += h[n]! * Math.cos(w * n);
    im -= h[n]! * Math.sin(w * n);
  }
  return 10 * Math.log10(re * re + im * im);
}

function publishedEqualization(): { freqs: number[]; db: number[] } {
  const rows = readFileSync(path.join(FIXTURES, 'hd650.csv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split(',').map(Number));
  return { freqs: rows.map((r) => r[0]!), db: rows.map((r) => r[1]!) };
}

function withPeq(preampDb: number): RackPreset {
  return { ...defaultRackPreset(), peq: { enabled: true, preampDb, bands: [] } };
}

describe('impulse responses (rackIr.ts)', () => {
  it("decodes AutoEq's HD 650 minimum-phase IR and it implements the published equalization curve", () => {
    const ir = decodeIrWav(irWav);
    expect([ir.sampleRate, ir.channels, ir.frames, ir.truncatedFrames]).toEqual([48000, 2, 4800, 0]);
    const { freqs, db } = publishedEqualization();
    const devs: number[] = [];
    freqs.forEach((f, i) => {
      if (f <= 19000) devs.push(responseDb(irChannel(ir, 0), f, RATE) - db[i]!);
    });
    // The IR carries AutoEq's pre-amp: a constant offset (≈ -6.2 dB), then the same curve.
    const offset = devs.reduce((a, b) => a + b, 0) / devs.length;
    expect(offset).toBeGreaterThan(-6.5);
    expect(offset).toBeLessThan(-5.9);
    expect(Math.max(...devs.map((d) => Math.abs(d - offset)))).toBeLessThan(0.3);
  });

  it('refuses what is not a WAVE file', () => {
    expect(() => decodeIrWav(new TextEncoder().encode('not a wave file at all'))).toThrow(/WAVE/);
  });

  it('resamples with the sinc converter and keeps the frequency response (level included)', () => {
    const ir = decodeIrWav(irWav);
    const w = wasm();
    const at441 = resampleIr(w, ir, 44100);
    // The interpolator's reach goes in ahead of the IR (its pre-ringing is kept).
    const lead = at441.frames - Math.ceil((4800 * 44100) / 48000);
    expect(lead).toBeGreaterThan(0);
    expect(lead).toBeLessThan(44);
    expect(at441.channels).toBe(2);
    let worst = 0;
    for (let f = 20; f <= 18000; f *= 1.07) {
      worst = Math.max(worst, Math.abs(responseDb(irChannel(at441, 1), f, 44100) - responseDb(irChannel(ir, 1), f, 48000)));
    }
    expect(worst).toBeLessThan(0.01);
    const at96 = resampleIr(w, ir, 96000);
    expect(Math.abs(responseDb(irChannel(at96, 0), 1000, 96000) - responseDb(irChannel(ir, 0), 1000, 48000))).toBeLessThan(0.02);
  });

  it('fits the convolver: fewer channels, and a cut with a fade-out', () => {
    const ir: PlanarIr = { sampleRate: RATE, channels: 2, frames: 4000, data: new Float32Array(8000).fill(0.5) };
    const fitted = fitIr(ir, 1, 1000);
    expect([fitted.channels, fitted.frames, fitted.truncated]).toEqual([1, 1000, true]);
    expect(fitted.data[0]).toBe(0.5);
    expect(fitted.data[999]).toBeCloseTo(0, 6);
    expect(fitIr(ir, 2, 8000).truncated).toBe(false);
    const prepared = prepareIr(wasm(), ir, 44100, 2, 2000);
    expect([prepared.channels, prepared.frames, prepared.truncated, prepared.sampleRate]).toEqual([2, 2000, true, 44100]);
  });
});

describe('loudness-matched A/B (loudnessMatch.ts)', () => {
  it('pink noise is deterministic and about -3 dB per octave', () => {
    expect(pinkNoise(64, 7)).toEqual(pinkNoise(64, 7));
    const x = pinkNoise(1 << 16, 1);
    const band = (lo: number, hi: number) => {
      let p = 0;
      for (let f = lo; f < hi; f *= 1.02) p += 10 ** (responseDb(x.subarray(0, 8192), f, RATE) / 10) * f;
      return 10 * Math.log10(p);
    };
    // Equal energy per octave (within the noise of one short window).
    expect(Math.abs(band(250, 500) - band(2000, 4000))).toBeLessThan(2);
  });

  it('a -6 dB pre-amp needs a -6 dB trim; an empty rack needs none', () => {
    const w = wasm();
    const six = matchRackLoudness(w, encodeRackPreset(withPeq(-6)), null, 2, RATE);
    expect(six.trimDb).toBeCloseTo(-6, 2);
    expect(six.dryLufs).not.toBeNull();
    const none = matchRackLoudness(w, encodeRackPreset(defaultRackPreset()), null, 2, RATE);
    expect(none.trimDb).toBe(0);
  }, 30_000);

  it('measures through the convolver (a 0.5 impulse is -6.02 dB) at the graph format', () => {
    const w = wasm();
    const delta: PlanarIr = { sampleRate: 44100, channels: 1, frames: 64, data: new Float32Array(64) };
    delta.data[10] = 0.5;
    const preset: RackPreset = { ...defaultRackPreset(), convolver: { enabled: true, irId: 'delta', gainDb: 0 } };
    const result = matchRackLoudness(w, encodeRackPreset(preset), delta, 6, 44100);
    expect(result.trimDb).toBeCloseTo(-6.02, 1);
  }, 30_000);

  it('runs the HD 650 correction end to end through the worker jobs', () => {
    const w = wasm();
    const decoded = runRackJob(null, { kind: 'decode', bytes: irWav.slice().buffer });
    if (decoded.kind !== 'decode') throw new Error('decode');
    const prepared = runRackJob(w, { kind: 'prepare', ir: decoded.ir, sampleRate: 44100, maxChannels: 2, maxFrames: 65536 });
    if (prepared.kind !== 'prepare') throw new Error('prepare');
    expect(prepared.ir.truncated).toBe(false);
    const preset: RackPreset = { ...defaultRackPreset(), convolver: { enabled: true, irId: 'hd650', gainDb: 0 } };
    const matched = runRackJob(w, { kind: 'match', wire: encodeRackPreset(preset), ir: prepared.ir, channels: 2, sampleRate: 44100 });
    if (matched.kind !== 'match') throw new Error('match');
    const { trimDb, dryLufs, processedLufs } = matched.result;
    expect(trimDb).toBeCloseTo(processedLufs! - dryLufs!, 9);
    // The IR carries a -6.2 dB pre-amp and boosts the bass and air: quieter overall.
    expect(trimDb).toBeLessThan(-1);
    expect(trimDb).toBeGreaterThan(-8);
  }, 30_000);
});

interface ProcessorInstance {
  port: { onmessage: ((e: { data: unknown }) => void) | null };
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}
type ProcessorCtor = new (options: { processorOptions: DspChainOptions }) => ProcessorInstance;

describe('dsp-chain worklet rack messages (dspChainProcessor.js)', () => {
  let DspChainProcessor: ProcessorCtor;
  const posted: unknown[] = [];

  beforeAll(async () => {
    class FakeProcessor {
      port = { onmessage: null, postMessage: (msg: unknown) => { posted.push(msg); } };
    }
    vi.stubGlobal('AudioWorkletProcessor', FakeProcessor);
    vi.stubGlobal('sampleRate', RATE);
    vi.stubGlobal('registerProcessor', (_name: string, ctor: ProcessorCtor) => {
      DspChainProcessor = ctor;
    });
    // @ts-expect-error -- a script, not a module: it only calls registerProcessor()
    await import('../src/audio/worklets/dspChainProcessor.js');
  });

  function processor(rack: DspRackWire | null): ProcessorInstance {
    return new DspChainProcessor({
      processorOptions: {
        wasm: new WebAssembly.Module(wasmBytes),
        channels: 2,
        initial: { eqBands: [], replayGain: 1, limiter: false, volume: 1, playbackRate: 1, preservePitch: true, rack },
        analysisRing: null,
      },
    });
  }

  /** `quanta` quanta of a constant 0.25 on both channels; returns the last output sample of channel 0. */
  function run(p: ProcessorInstance, quanta: number): number {
    const out = [new Float32Array(128), new Float32Array(128)];
    for (let q = 0; q < quanta; q++) p.process([[new Float32Array(128).fill(0.25), new Float32Array(128).fill(0.25)]], [out]);
    return out[0]![127]!;
  }

  it('reports the rack capacity, applies the initial preset, swaps presets and A/B', () => {
    posted.length = 0;
    const p = processor(encodeRackPreset(withPeq(-6)));
    expect(posted[0]).toEqual({
      type: 'ready',
      stretchLatencyFrames: expect.any(Number),
      limiterLatencyFrames: expect.any(Number),
      rack: { maxIrFrames: 65536, blockFrames: 128 },
    });
    expect(run(p, 20)).toBeCloseTo(0.25 * 10 ** (-6 / 20), 5);
    // A/B at +3 dB trim: the rack fades out, the trim plays.
    p.port.onmessage!({ data: { type: 'rack', rack: encodeRackPreset(withPeq(-6), { ab: true, trimDb: 3 }) } });
    expect(run(p, 20)).toBeCloseTo(0.25 * 10 ** (3 / 20), 5);
    p.port.onmessage!({ data: { type: 'rack', rack: encodeRackPreset(defaultRackPreset()) } });
    expect(run(p, 20)).toBe(0.25);
  });

  it('loads an impulse response, answers whether it fit, and convolves', () => {
    posted.length = 0;
    const preset: RackPreset = { ...defaultRackPreset(), convolver: { enabled: true, irId: 'half', gainDb: 0 } };
    const p = processor(encodeRackPreset(preset));
    const ir = { id: 'half', channels: 1, frames: 1, data: new Float32Array([0.5]) };
    p.port.onmessage!({ data: { type: 'rackIr', ir } });
    expect(posted.at(-1)).toEqual({ type: 'rackIr', id: 'half', loaded: true });
    expect(run(p, 40)).toBeCloseTo(0.125, 5);
    const tooLong = { id: 'long', channels: 2, frames: 65537, data: new Float32Array(2 * 65537) };
    p.port.onmessage!({ data: { type: 'rackIr', ir: tooLong } });
    expect(posted.at(-1)).toEqual({ type: 'rackIr', id: 'long', loaded: false });
    const tooWide = { id: 'wide', channels: 3, frames: 16, data: new Float32Array(48) };
    p.port.onmessage!({ data: { type: 'rackIr', ir: tooWide } });
    expect(posted.at(-1)).toEqual({ type: 'rackIr', id: 'wide', loaded: false });
  });
});
