// One analysis job, independent of the worker globals so tests can run it: the tags
// pass (ranged reads of the tag region for a remote file, lazy slices of a local one),
// then for a `full` job one decode of the whole file (decodeAndMeasure.ts).

import type { TrackMetadata } from '../utils/trackMetadata';
import { decodeAndMeasure } from './decodeAndMeasure';
import type { ProgramMeter } from './programMeter';
import type { AnalysisArtwork, AnalysisJob, AnalysisOutput, AnalysisSource } from './protocol';

export interface TagRead {
  metadata: TrackMetadata | null;
  /** Seconds from the stream header (FLAC STREAMINFO / WAVE), when the parser had none. */
  headerSeconds?: number | null;
}

export interface JobDeps {
  meter: ProgramMeter;
  readTags(source: AnalysisSource, signal: AbortSignal): Promise<TagRead>;
  /** The whole file, in order: the offline cache or a local file before the network. */
  openBytes(source: AnalysisSource, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
  /** Hash (and thumbnail) embedded art; undefined drops it. */
  makeArtwork(picture: { mime: string; data: Uint8Array }): Promise<AnalysisArtwork | undefined>;
  afterChunk?: (seconds: number) => Promise<void>;
}

export class PartialAnalysisError extends Error {
  constructor(message: string, readonly partial: AnalysisOutput) {
    super(message);
    this.name = 'PartialAnalysisError';
  }
}

const finite = (n: number | undefined | null) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined);

export async function runAnalysisJob(job: AnalysisJob, deps: JobDeps, signal: AbortSignal): Promise<AnalysisOutput> {
  const { metadata, headerSeconds } = await deps.readTags(job.source, signal);
  const tags = metadata?.tags ?? {};
  const specs = metadata?.specs ?? {};
  const output: AnalysisOutput = {
    level: 'tags',
    tags: {
      title: tags.title || undefined,
      artist: tags.artist || undefined,
      album: tags.album || undefined,
      albumArtist: tags.albumArtist || undefined,
      year: finite(tags.year),
      trackNo: finite(tags.trackNo),
      discNo: finite(tags.discNo),
      genre: tags.genre || undefined,
    },
    specs: {
      duration: finite(specs.duration) ?? finite(headerSeconds),
      sampleRate: finite(specs.sampleRate),
      channels: finite(specs.channels),
      bitsPerSample: finite(specs.bitsPerSample),
      codec: specs.codec || undefined,
      container: specs.container || undefined,
    },
    ...(metadata?.replayGain ? { replayGain: metadata.replayGain } : {}),
  };
  if (metadata?.picture && metadata.picture.data.byteLength > 0) {
    const artwork = await deps.makeArtwork(metadata.picture).catch(() => undefined);
    if (artwork) output.artwork = artwork;
  }
  if (job.level === 'tags') return output;

  try {
    const bytes = await deps.openBytes(job.source, signal);
    const measured = await decodeAndMeasure(bytes, {
      meter: deps.meter,
      expectedSeconds: output.specs.duration ?? null,
      signal,
      afterChunk: deps.afterChunk,
    });
    return {
      ...output,
      level: 'full',
      specs: {
        ...output.specs,
        duration: measured.frames / measured.sampleRate,
        sampleRate: measured.sampleRate,
        channels: measured.channels,
      },
      loudness: measured.loudness,
      histogram: measured.histogram,
      waveform: measured.waveform,
      ...(measured.musical ? { musical: measured.musical } : {}),
      ...(measured.beats ? { beats: measured.beats } : {}),
    };
  } catch (err) {
    if (signal.aborted) throw err;
    throw new PartialAnalysisError(err instanceof Error ? err.message : String(err), output);
  }
}
