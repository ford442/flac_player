// Main thread ↔ track analysis worker (src/workers/trackAnalysisWorker.ts).

import type { TrackSource } from '../types/track';
import type { ReplayGainTags } from '../utils/replayGain';
import type { LoudnessHistogram, LoudnessSummary } from './loudness';
import type { MusicalFeatures } from './musical';

/**
 * Bump when the analysis changes what it would store (a new field, a fix to a
 * measurement): every row of an older version is analysed again.
 */
export const ANALYZER_VERSION = 2;

/**
 * The oldest version whose results still hold as far as they go. Version 2 added tempo,
 * beat grid and key to the full pass and changed nothing else, so a version 1 row keeps
 * its tags pass, and its loudness and waveform stay in use until a new full pass.
 */
export const ANALYZER_USABLE_VERSION = 1;

/** `tags`: ranged tag reads only. `full`: the whole file decoded (loudness, waveform, tempo, key, exact length). */
export type AnalysisLevel = 'tags' | 'full';

export type AnalysisSource =
  | { kind: 'url'; url: string; size?: number | null }
  | { kind: 'blob'; blob: Blob; name: string };

export interface AnalysisJob {
  id: number;
  key: [TrackSource, string];
  source: AnalysisSource;
  level: AnalysisLevel;
}

/**
 * How hard the worker may work: `hold` waits (a track is loading or seeking),
 * `background` keeps to half a core and 4x real time (something
 * plays), `idle` runs flat out between short yields.
 */
export type AnalysisPace = 'hold' | 'background' | 'idle';

export interface AnalysisTags {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  year?: number;
  trackNo?: number;
  discNo?: number;
  genre?: string;
}

export interface AnalysisSpecs {
  /** Seconds: exact (decoded frames / rate) after a full pass, else from the header. */
  duration?: number;
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  codec?: string;
  container?: string;
}

export interface AnalysisArtwork {
  /** SHA-256 of the image bytes, hex. */
  hash: string;
  mime: string;
  data: Uint8Array;
  /** Small WebP/PNG for lists and grids, when the worker can draw (OffscreenCanvas). */
  thumb?: Blob;
}

export interface AnalysisOutput {
  level: AnalysisLevel;
  tags: AnalysisTags;
  specs: AnalysisSpecs;
  /** ReplayGain tags found in the file. */
  replayGain?: ReplayGainTags;
  artwork?: AnalysisArtwork;
  /** Full pass only. */
  loudness?: LoudnessSummary;
  histogram?: LoudnessHistogram;
  /** Full pass only: min/max pairs as signed bytes (waveform.ts). */
  waveform?: Int8Array;
  /** Full pass only: tempo, beat grid and key. */
  musical?: MusicalFeatures;
  /** Full pass only: tracked beats, seconds. */
  beats?: Float32Array;
}

export type MainToWorker =
  /** public/dsp-chain.wasm, compiled (or its bytes where a Module does not clone). */
  | { type: 'init'; wasm: WebAssembly.Module | ArrayBuffer }
  | { type: 'job'; job: AnalysisJob }
  | { type: 'cancel'; id: number }
  | { type: 'pace'; pace: AnalysisPace };

export type WorkerToMain =
  | { type: 'result'; id: number; output: AnalysisOutput }
  /** `partial`: what the tags pass found before the full pass failed. */
  | { type: 'error'; id: number; message: string; partial?: AnalysisOutput };
