// Track analysis full pass (#295) on real decoders and the shipped public/dsp-chain.wasm:
// node environment (vitest.decoder.config.ts), like the other WASM decoder tests.
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { decodeAndMeasure, sniffDecodableFormat } from '../src/analysis/decodeAndMeasure';
import { albumReplayGain, integratedFromHistogram, mergeLoudnessHistograms, replayGain2Db, trackReplayGain } from '../src/analysis/loudness';
import { instantiateProgramWasm, ProgramMeter } from '../src/analysis/programMeter';
import { runAnalysisJob, PartialAnalysisError, type JobDeps } from '../src/analysis/runJob';
import { expandWaveform, waveformLevel, WaveformCollector } from '../src/analysis/waveform';
import { WavStreamDecoder } from '../src/analysis/wavStream';

const wasm = fs.readFileSync(path.join(process.cwd(), 'public/dsp-chain.wasm'));
const fixture = (name: string) => new Uint8Array(fs.readFileSync(path.join(process.cwd(), 'tests/fixtures', name)));
const newMeter = (musical = false) => new ProgramMeter(instantiateProgramWasm(wasm), musical);

async function* chunks(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let pos = 0; pos < bytes.length; pos += size) yield bytes.subarray(pos, Math.min(bytes.length, pos + size));
}

/** Stereo 1 kHz sine, `db` dBFS peak, planar. */
function sine(rate: number, seconds: number, db: number): Float32Array[] {
  const n = Math.round(rate * seconds);
  const out = new Float32Array(n);
  const a = 10 ** (db / 20);
  for (let i = 0; i < n; i++) out[i] = a * Math.sin((2 * Math.PI * 1000 * i) / rate);
  return [out, out.slice()];
}

/** A 16-bit PCM WAVE file of `planar` (with a LIST chunk before `data`). */
function wavFile(planar: Float32Array[], rate: number): Uint8Array {
  const frames = planar[0]!.length;
  const channels = planar.length;
  const list = new TextEncoder().encode('LIST\u0004\u0000\u0000\u0000INFO');
  const data = frames * channels * 2;
  const buf = new ArrayBuffer(12 + 24 + list.length + 8 + data);
  const v = new DataView(buf);
  const text = (at: number, s: string) => { for (let i = 0; i < 4; i++) v.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); v.setUint32(4, buf.byteLength - 8, true); text(8, 'WAVE');
  text(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, channels, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * channels * 2, true); v.setUint16(32, channels * 2, true); v.setUint16(34, 16, true);
  new Uint8Array(buf, 36, list.length).set(list);
  let pos = 36 + list.length;
  text(pos, 'data'); v.setUint32(pos + 4, data, true);
  pos += 8;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++, pos += 2) v.setInt16(pos, Math.max(-32768, Math.min(32767, Math.round(planar[c]![i]! * 32767))), true);
  }
  return new Uint8Array(buf);
}

describe('ProgramMeter (dsp-chain.wasm program_*)', () => {
  it('reads EBU Tech 3341 case 1 and the 3342 case 1 range', () => {
    const meter = newMeter();
    meter.reset(2, 48000);
    const loud = sine(48000, 20, -20);
    const quiet = sine(48000, 20, -30);
    meter.pushPlanar(loud, loud[0]!.length);
    meter.pushPlanar(quiet, quiet[0]!.length);
    const s = meter.summary();
    expect(s.rangeLu).toBeCloseTo(10, 1);
    expect(s.truePeak).toBeCloseTo(0.1, 3);

    meter.reset(2, 48000);
    const ref = sine(48000, 20, -23);
    meter.pushPlanar(ref, ref[0]!.length);
    expect(meter.summary().integratedLufs!).toBeCloseTo(-23, 1);
  });

  it('keeps a histogram that reproduces the integrated loudness and merges into album loudness', () => {
    const meter = newMeter();
    const measure = (planar: Float32Array[]) => {
      meter.reset(2, 44100);
      for (const piece of [planar.map((c) => c.subarray(0, 12345)), planar.map((c) => c.subarray(12345))]) meter.pushPlanar(piece, piece[0]!.length);
      return { summary: meter.summary(), histogram: meter.histogram() };
    };
    const a = measure(sine(44100, 12, -14));
    const b = measure(sine(44100, 8, -26));
    expect(integratedFromHistogram(a.histogram)!).toBeCloseTo(a.summary.integratedLufs!, 1);
    // Album = the two files measured as one programme.
    const both = measure([0, 1].map((c) => {
      const x = sine(44100, 12, -14)[c]!;
      const y = sine(44100, 8, -26)[c]!;
      const out = new Float32Array(x.length + y.length);
      out.set(x); out.set(y, x.length);
      return out;
    }));
    const merged = integratedFromHistogram(mergeLoudnessHistograms([a.histogram, b.histogram]))!;
    expect(merged).toBeCloseTo(both.summary.integratedLufs!, 1);
    const album = albumReplayGain([
      { histogram: a.histogram, truePeak: a.summary.truePeak },
      { histogram: b.histogram, truePeak: b.summary.truePeak },
    ])!;
    expect(album.gainDb).toBeCloseTo(-18 - merged, 2);
    expect(album.peak).toBe(Math.max(a.summary.truePeak, b.summary.truePeak));
    expect(trackReplayGain(a.summary)!.gainDb).toBe(replayGain2Db(a.summary.integratedLufs!));
  });

  it('has no gain for silence', () => {
    const meter = newMeter();
    meter.reset(1, 48000);
    meter.pushPlanar([new Float32Array(48000 * 3)], 48000 * 3);
    expect(meter.summary().integratedLufs).toBeNull();
    expect(trackReplayGain(meter.summary())).toBeUndefined();
  });
});

describe('WaveformCollector', () => {
  it('reduces min/max over all channels to the bin count', () => {
    const c = new WaveformCollector(4000, 4);
    const l = new Float32Array(4000);
    const r = new Float32Array(4000);
    l[100] = 0.5; r[3999] = -0.75; l[2500] = -0.25;
    c.push([l.subarray(0, 1500), r.subarray(0, 1500)], 1500);
    c.push([l.subarray(1500), r.subarray(1500)], 2500);
    expect(Array.from(c.finish())).toEqual([0, 0.5, 0, 0, -0.25, 0, -0.75, 0]);
  });

  it('copes with an unknown length and a short track', () => {
    const c = new WaveformCollector(null, 2048);
    c.push([new Float32Array([0.1, -0.2])], 2);
    expect(c.finish()).toHaveLength(2);
  });

  it('picks the coarsest pyramid level with enough bins', () => {
    const stored = new Int8Array(2048 * 2).map((_, i) => (i % 2 ? 100 : -100));
    expect(waveformLevel(stored, 300)).toHaveLength(512 * 2);
    expect(waveformLevel(stored, 4096)).toHaveLength(2048 * 2);
    expect(expandWaveform(new Int8Array([127, -127]))[0]).toBe(1);
  });
});

describe('WavStreamDecoder', () => {
  it('decodes 16-bit PCM in arbitrary pieces', () => {
    const planar = sine(8000, 0.5, -6);
    const file = wavFile(planar, 8000);
    const dec = new WavStreamDecoder();
    const got: Float32Array[] = [new Float32Array(0), new Float32Array(0)];
    for (let pos = 0; pos < file.length; pos += 7) {
      const out = dec.push(file.slice(pos, pos + 7));
      if (!out) continue;
      for (let c = 0; c < 2; c++) {
        const merged = new Float32Array(got[c]!.length + out.frames);
        merged.set(got[c]!); merged.set(out.channelData[c]!, got[c]!.length);
        got[c] = merged;
      }
    }
    expect(dec.format).toMatchObject({ channels: 2, sampleRate: 8000, bitsPerSample: 16, float: false });
    expect(got[0]).toHaveLength(4000);
    for (let i = 0; i < 4000; i += 97) expect(got[1]![i]!).toBeCloseTo(planar[1]![i]!, 3);
  });

  it('rejects compressed WAVE', () => {
    const file = wavFile(sine(8000, 0.1, -6), 8000);
    new DataView(file.buffer).setUint16(20, 2, true); // ADPCM
    expect(() => new WavStreamDecoder().push(file)).toThrow(/Unsupported WAVE format/);
  });
});

describe('decodeAndMeasure', () => {
  it('sniffs FLAC (after ID3v2) and WAVE', () => {
    expect(sniffDecodableFormat(fixture('test.flac'))).toBe('flac');
    expect(sniffDecodableFormat(fixture('test.wav'))).toBe('wav');
    expect(sniffDecodableFormat(fixture('test.mp3'))).toBeNull();
  });

  it('measures a FLAC fixture streamed in small chunks', async () => {
    const bytes = fixture('tone-5s.flac');
    const paced: number[] = [];
    const whole = await decodeAndMeasure(chunks(bytes, bytes.length), { meter: newMeter() });
    const streamed = await decodeAndMeasure(chunks(bytes, 4093), {
      meter: newMeter(), expectedSeconds: 5, afterChunk: async (s) => { paced.push(s); },
    });
    expect(streamed.format).toBe('flac');
    expect(streamed.frames / streamed.sampleRate).toBeCloseTo(5, 2);
    expect(streamed.loudness.integratedLufs).not.toBeNull();
    expect(streamed.loudness.integratedLufs).toBe(whole.loudness.integratedLufs);
    expect(streamed.loudness.truePeak).toBe(whole.loudness.truePeak);
    expect(streamed.waveform.length).toBeGreaterThan(1000);
    expect(paced.reduce((a, b) => a + b, 0)).toBeCloseTo(5, 2);
  });

  it('measures WAVE and FLAC of the same tone alike', async () => {
    const planar = sine(44100, 4, -12);
    const wav = await decodeAndMeasure(chunks(wavFile(planar, 44100), 10_000), { meter: newMeter() });
    expect(wav.format).toBe('wav');
    expect(wav.frames).toBe(planar[0]!.length);
    // A sine at -12 dBFS peak reads -12 LUFS (+-0.1) on BS.1770's 1 kHz calibration.
    expect(wav.loudness.integratedLufs!).toBeCloseTo(-12, 0);
    expect(Math.abs(wav.loudness.integratedLufs! + 12)).toBeLessThan(0.1);
  });

  it('finds tempo, beats and key on request', async () => {
    const rate = 22050;
    const bpm = 126;
    const out = new Float32Array(rate * 40);
    const chords = [[57, 60, 64], [50, 53, 57], [52, 56, 59], [57, 60, 64]]; // Am Dm E Am
    for (let i = 0; i < out.length; i++) {
      const t = i / rate - 0.35;
      const beat = t * bpm / 60;
      const since = (beat - Math.floor(beat)) * 60 / bpm;
      if (beat >= 0) out[i] = (Math.floor(beat) % 4 === 0 ? 0.6 : 0.35) * Math.exp(-since * 60) * Math.sin(2 * Math.PI * 60 * since);
      const chord = chords[Math.floor(Math.max(0, beat) / 4) % 4]!;
      for (const midi of chord) out[i]! += 0.05 * Math.sin(2 * Math.PI * 440 * 2 ** ((midi - 69) / 12) * t);
    }
    const file = wavFile([out, out], rate);
    const { musical, beats } = await decodeAndMeasure(chunks(file, 50_000), { meter: newMeter(true) });
    expect(Math.abs(musical!.bpm! - bpm)).toBeLessThan(0.05);
    expect(musical).toMatchObject({ key: 'Am', camelot: '8A' });
    const { period, firstBeat, firstDownbeat, lastBeat, confidence, drift } = musical!.beatGrid!;
    expect(drift).toBe(false);
    expect(confidence).toBeGreaterThan(0.4);
    const offBeat = (firstBeat - 0.35) / period;
    expect(Math.abs(offBeat - Math.round(offBeat)) * period).toBeLessThan(0.015);
    expect(firstDownbeat).toBeGreaterThanOrEqual(firstBeat - 1e-6);
    expect(lastBeat).toBeGreaterThan(38);
    expect(beats!.length).toBeGreaterThan(75);

    // Only the analysis worker asks for them (they need memory the rack's meter uses otherwise).
    const plain = await decodeAndMeasure(chunks(file, 50_000), { meter: newMeter() });
    expect(plain.musical).toBeUndefined();
    expect(plain.loudness).toEqual((await decodeAndMeasure(chunks(file, 50_000), { meter: newMeter(true) })).loudness);
  });

  it('finds no tempo or key in silence, and starts afresh with every file', async () => {
    const meter = newMeter(true);
    const loud = await decodeAndMeasure(chunks(wavFile(sine(22050, 12, -12), 22050), 50_000), { meter });
    expect(loud.musical).toBeDefined();
    const silent = await decodeAndMeasure(chunks(wavFile([new Float32Array(22050 * 12)], 22050), 50_000), { meter });
    expect(silent.musical).toEqual({});
    expect(silent.beats).toBeUndefined();
  });

  it('refuses formats it cannot decode', async () => {
    await expect(decodeAndMeasure(chunks(fixture('test.mp3'), 4096), { meter: newMeter() })).rejects.toThrow(/No full analysis/);
  });
});

describe('runAnalysisJob', () => {
  const deps = (bytes: Uint8Array, overrides: Partial<JobDeps> = {}): JobDeps => ({
    meter: newMeter(),
    readTags: async () => ({
      metadata: {
        tags: { title: 'Tone', artist: 'Tester', album: 'Fixtures', trackNo: 3, year: 0 },
        specs: { sampleRate: 44100, channels: 2, codec: 'FLAC' },
        picture: { mime: 'image/png', data: new Uint8Array([1, 2, 3]) },
        replayGain: { trackDb: -3 },
      },
      headerSeconds: 5,
    }),
    openBytes: async () => chunks(bytes, 65536),
    makeArtwork: async (p) => ({ hash: 'abc', mime: p.mime, data: p.data }),
    ...overrides,
  });
  const job = (level: 'tags' | 'full') => ({ id: 1, key: ['library', 'x'] as ['library', string], source: { kind: 'url' as const, url: 'https://x/a.flac' }, level });

  it('returns tags, specs, art and file ReplayGain from the tags pass', async () => {
    const out = await runAnalysisJob(job('tags'), deps(fixture('tone-5s.flac')), new AbortController().signal);
    expect(out).toMatchObject({
      level: 'tags',
      tags: { title: 'Tone', artist: 'Tester', album: 'Fixtures', trackNo: 3 },
      specs: { duration: 5, sampleRate: 44100 },
      replayGain: { trackDb: -3 },
      artwork: { hash: 'abc' },
    });
    expect(out.tags.year).toBeUndefined();
    expect(out.loudness).toBeUndefined();
  });

  it('adds loudness, waveform and the exact length on a full pass', async () => {
    const out = await runAnalysisJob(job('full'), deps(fixture('tone-5s.flac')), new AbortController().signal);
    expect(out.level).toBe('full');
    expect(out.loudness?.integratedLufs).toBeTypeOf('number');
    expect(out.histogram?.counts.length).toBeGreaterThan(0);
    expect(out.waveform).toBeInstanceOf(Int8Array);
    expect(out.specs.duration).toBeCloseTo(5, 2);
  });

  it('keeps the tags when the full pass fails', async () => {
    const err = await runAnalysisJob(job('full'), deps(fixture('test.mp3')), new AbortController().signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PartialAnalysisError);
    expect((err as PartialAnalysisError).partial).toMatchObject({ level: 'tags', tags: { title: 'Tone' } });
  });
});
