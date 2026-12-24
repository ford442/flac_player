// The full pass of the track analysis: compressed bytes in, one decode, and every
// decoded chunk fed to the loudness, rhythm and key meter (programMeter.ts) and the waveform
// collector (waveform.ts). Nothing keeps the PCM; memory stays flat whatever the
// track length. FLAC decodes with @wasm-audio-decoders/flac (as the engine worker
// does), WAVE with wavStream.ts; anything else has no full pass here.

import { FLACDecoder } from '@wasm-audio-decoders/flac';
import { id3v2Length } from '../audio/flacSeek';
import { abortError } from '../utils/abort';
import type { LoudnessHistogram, LoudnessSummary } from './loudness';
import type { MusicalFeatures } from './musical';
import type { ProgramMeter } from './programMeter';
import { quantizeWaveform, WaveformCollector } from './waveform';
import { WavStreamDecoder } from './wavStream';

export type DecodableFormat = 'flac' | 'wav';

/** Sniff the container from the first bytes (FLAC may follow an ID3v2 tag). */
export function sniffDecodableFormat(head: Uint8Array): DecodableFormat | null {
  const at = (pos: number, text: string) => text.split('').every((ch, i) => head[pos + i] === ch.charCodeAt(0));
  if (at(0, 'RIFF') || at(0, 'RF64')) return at(8, 'WAVE') ? 'wav' : null;
  const skip = id3v2Length(head);
  if (at(skip, 'fLaC')) return 'flac';
  return null;
}

export interface MeasureResult {
  format: DecodableFormat;
  sampleRate: number;
  channels: number;
  frames: number;
  loudness: LoudnessSummary;
  histogram: LoudnessHistogram;
  waveform: Int8Array;
  /** Tempo, beat grid and key, when the meter measures them. */
  musical?: MusicalFeatures;
  /** Tracked beats, seconds. */
  beats?: Float32Array;
}

export interface MeasureOptions {
  meter: ProgramMeter;
  /** Seconds the header promises, to size the waveform hops (null: unknown). */
  expectedSeconds?: number | null;
  signal?: AbortSignal;
  /** Awaited after every decoded chunk with its length in seconds: pacing and yields. */
  afterChunk?: (seconds: number) => Promise<void>;
}

interface Sink {
  push(channelData: readonly Float32Array[], frames: number, sampleRate: number): Promise<void>;
}

/** Decode `bytes` (the whole file, in order) and measure it. */
export async function decodeAndMeasure(bytes: AsyncIterable<Uint8Array>, options: MeasureOptions): Promise<MeasureResult> {
  const { meter, signal, afterChunk } = options;
  let channels = 0;
  let sampleRate = 0;
  let frames = 0;
  let waveform: WaveformCollector | null = null;

  const sink: Sink = {
    async push(channelData, n, rate) {
      if (signal?.aborted) throw abortError();
      if (n <= 0 || channelData.length === 0) return;
      if (channels === 0) {
        channels = channelData.length;
        sampleRate = rate;
        meter.reset(channels, sampleRate);
        const expected = options.expectedSeconds ? Math.round(options.expectedSeconds * sampleRate) : null;
        waveform = new WaveformCollector(expected);
      } else if (channelData.length !== channels || rate !== sampleRate) {
        throw new Error('Stream format changed mid-file');
      }
      meter.pushPlanar(channelData, n);
      waveform!.push(channelData, n);
      frames += n;
      await afterChunk?.(n / sampleRate);
    },
  };

  const iterator = bytes[Symbol.asyncIterator]();
  const first = await nextNonEmpty(iterator);
  if (!first) throw new Error('Empty file');
  const format = sniffDecodableFormat(first);
  if (!format) {
    await iterator.return?.();
    throw new Error('No full analysis for this format');
  }
  const rest = { [Symbol.asyncIterator]: () => iterator };

  if (format === 'flac') await decodeFlac(first, rest, sink, signal);
  else await decodeWav(first, rest, sink, signal);

  if (channels === 0) throw new Error('No audio decoded');
  const collector = waveform as WaveformCollector | null;
  const measured = meter.features();
  return {
    format,
    sampleRate,
    channels,
    frames,
    loudness: meter.summary(),
    histogram: meter.histogram(),
    waveform: quantizeWaveform(collector!.finish()),
    ...(measured ? { musical: measured.features } : {}),
    ...(measured?.beats ? { beats: measured.beats } : {}),
  };
}

async function nextNonEmpty(iterator: AsyncIterator<Uint8Array, unknown>): Promise<Uint8Array | null> {
  for (;;) {
    const step = await iterator.next();
    if (step.done) return null;
    if (step.value.byteLength > 0) return step.value;
  }
}

/** Compressed bytes handed to the decoder at once (keeps each PCM chunk small). */
const DECODE_PIECE_BYTES = 256 * 1024;

function* pieces(bytes: Uint8Array): Generator<Uint8Array> {
  for (let pos = 0; pos < bytes.length; pos += DECODE_PIECE_BYTES) {
    yield bytes.subarray(pos, Math.min(bytes.length, pos + DECODE_PIECE_BYTES));
  }
}

async function decodeFlac(first: Uint8Array, rest: AsyncIterable<Uint8Array>, sink: Sink, signal?: AbortSignal): Promise<void> {
  const decoder = new FLACDecoder();
  try {
    await decoder.ready;
    const take = async (decoded: { channelData: Float32Array[]; samplesDecoded: number; sampleRate: number; errors: unknown[] }) => {
      if (decoded.errors.length > 0) throw new Error('FLAC decode error');
      await sink.push(decoded.channelData, decoded.samplesDecoded, decoded.sampleRate);
    };
    for (const piece of pieces(first)) await take(await decoder.decode(piece));
    for await (const chunk of rest) {
      if (signal?.aborted) throw abortError();
      for (const piece of pieces(chunk)) await take(await decoder.decode(piece));
    }
    await take(await decoder.flush());
  } finally {
    decoder.free();
  }
}

async function decodeWav(first: Uint8Array, rest: AsyncIterable<Uint8Array>, sink: Sink, signal?: AbortSignal): Promise<void> {
  const decoder = new WavStreamDecoder();
  const take = async (chunk: Uint8Array) => {
    for (const piece of pieces(chunk)) {
      const pcm = decoder.push(piece);
      if (pcm) await sink.push(pcm.channelData, pcm.frames, decoder.format!.sampleRate);
    }
  };
  await take(first);
  for await (const chunk of rest) {
    if (signal?.aborted) throw abortError();
    await take(chunk);
  }
}
