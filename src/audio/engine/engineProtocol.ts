// The message protocol of the buffered engine (#294): EngineBackend (main thread), the
// engine worker (src/workers/engineWorker.ts) and the engine processor
// (src/audio/worklets/engineProcessor.ts). Two decks, 0 and 1; every load of a deck
// is a new `gen`, and a message for an older gen is dropped.
//
//   main ──load/seek/cancel──► worker ──attach + ring frames──► processor
//   main ──start/queue/play/rate──────────────────────────────► processor
//   main ◄──opened/error/cached/needNative── worker
//   main ◄──ready/pos/started/transition/ended/underrun──────── processor
//
// Every receiver switches on `type` and ends with `default: … satisfies never`, so a
// new message does not typecheck until each end that gets it has a case for it.
// (The frames between worker and processor without isolation: engineRing.ts.)

import type { FlacStreamHeader } from '../flacSeek';
import type { BeatSyncPlan } from './beatSync';
import type { PortRingMessage, RingConsumedMessage } from './engineRing';

export const ENGINE_PROCESSOR_NAME = 'engine-processor';

/** What the worker decodes for a deck. */
export type EngineWorkerSource =
  | {
      kind: 'flac-url';
      url: string;
      size: number | null;
      /** Range requests work (seek, resume). */
      ranged: boolean;
      contentType: string | null;
      /** The probe's head bytes (STREAMINFO, SEEKTABLE). */
      head: Uint8Array;
      header: FlacStreamHeader | null;
      /** Tee the download into the offline cache (remote files under the cache cap). */
      cache: boolean;
    }
  | { kind: 'flac-blob'; blob: Blob }
  | {
      /** Decoded on the main thread (decodeAudioData) at the context rate. */
      kind: 'pcm';
      channels: number;
      sampleRate: number;
      /** Interleaved. */
      pcm: Float32Array;
    };

export interface EngineWorkerInit {
  type: 'init';
  /** Worker ↔ processor channel. */
  port: MessagePort;
  wasm: WebAssembly.Module | ArrayBuffer;
  sampleRate: number;
  shared: boolean;
}

export type MainToWorker =
  | EngineWorkerInit
  | {
      type: 'load';
      deck: number;
      gen: number;
      source: EngineWorkerSource;
      /** Seconds into the track to start at. */
      startAt: number;
    }
  /** `epoch`: the main thread's count for this deck (1 = the load, +1 per seek). */
  | { type: 'seek'; deck: number; gen: number; seconds: number; epoch: number }
  | { type: 'cancel'; deck: number; gen: number }
  /** Answer to 'needNative': the whole track decoded by the browser. */
  | { type: 'native'; deck: number; gen: number; channels: number; sampleRate: number; pcm: Float32Array }
  | { type: 'native-failed'; deck: number; gen: number; message: string };

export type WorkerToMain =
  | { type: 'ready' }
  | {
      type: 'opened';
      deck: number;
      gen: number;
      channels: number;
      sampleRate: number;
      bitsPerSample: number | null;
      /** Seconds; null when the stream does not say. */
      duration: number | null;
      seekable: boolean;
    }
  | { type: 'error'; deck: number; gen: number; message: string }
  /** The WASM FLAC decoder failed on this track: decode it natively and answer 'native'. */
  | { type: 'needNative'; deck: number; gen: number }
  /** A tee'd download reached the Cache API (the LRU lives in localStorage, on the main thread). */
  | { type: 'cached'; url: string; size: number };

/** Worker → processor (besides the port-ring messages). */
export type WorkerToProcessor =
  | {
      type: 'attach';
      deck: number;
      gen: number;
      channels: number;
      /** SharedArrayBuffer ring, or null for the port transport. */
      sab: SharedArrayBuffer | null;
    }
  | PortRingMessage;

export type ProcessorToWorker = RingConsumedMessage;

export type MainToProcessor =
  /** The worker's end of the worker ↔ processor channel (sent once, transferred). */
  | { type: 'worker-port'; port: MessagePort }
  /** Make `deck` (at `gen`) the playing deck: a cut, from its ring's first frame. */
  | { type: 'start'; deck: number; gen: number }
  /**
   * `deck` follows the playing deck: gapless (fadeFrames 0), crossfaded over the playing
   * deck's last `fadeFrames`, or by `beats` (then `fadeFrames` is what is left when the
   * planned entry passes).
   */
  | { type: 'queue'; deck: number; gen: number; fadeFrames: number; beats: BeatSyncPlan | null }
  | { type: 'unqueue' }
  /** Nothing plays; both decks are forgotten. */
  | { type: 'stop' }
  | { type: 'playing'; playing: boolean }
  | { type: 'rate'; rate: number }
  /** Diagnostics / tests: post every rendered block back as 'tap'. */
  | { type: 'tap'; enabled: boolean };

export type ProcessorToMain =
  | { type: 'ready' }
  | { type: 'failed'; message: string }
  | {
      type: 'pos';
      deck: number;
      gen: number;
      /** The deck ring's epoch (1 = the load, +1 per seek): older reports predate a seek. */
      epoch: number;
      /** Seconds into the deck's track at the end of the last render. */
      position: number;
      /** AudioContext time of that render's end. */
      contextTime: number;
      started: boolean;
    }
  | { type: 'started'; deck: number; gen: number }
  /**
   * The playhead entered the queued deck. After a `gapless` boundary or a `crossfade` the
   * previous deck's frames are all in its ring; a `beat-sync` starts before that deck's
   * end, so its job has to go on until 'released'.
   */
  | { type: 'transition'; deck: number; gen: number; kind: 'gapless' | 'crossfade' | 'beat-sync' }
  /** `deck` is not read any more (its fade ended, or a seek cut it off). */
  | { type: 'released'; deck: number; gen: number }
  /** The deck played out the epoch it was on (a seek after this starts a new one). */
  | { type: 'ended'; deck: number; gen: number; epoch: number }
  | { type: 'underrun'; count: number; frames: number }
  | { type: 'tap'; pcm: Float32Array; channels: number };

/** processorOptions of the engine AudioWorkletNode. */
export interface EngineProcessorOptions {
  wasm: WebAssembly.Module | ArrayBuffer;
  channels: number;
  /** Frames a deck buffers before it may start. */
  primeFrames: number;
}
