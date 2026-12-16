// Main thread ↔ rack worker (src/workers/rackWorker.ts). The worker owns an instance of
// dsp-chain.wasm of its own: it decodes impulse-response WAV files, resamples them for
// the context rate (rackIr.ts) and measures the A/B loudness trim (loudnessMatch.ts).

import type { DspRackWire } from '../worklets/dspChainMessages';
import type { DecodedIr, FittedIr, PlanarIr } from './rackIr';
import type { LoudnessMatchResult } from './loudnessMatch';

export type RackJob =
  | { kind: 'decode'; bytes: ArrayBuffer }
  | { kind: 'prepare'; ir: PlanarIr; sampleRate: number; maxChannels: number; maxFrames: number }
  | { kind: 'match'; wire: DspRackWire; ir: PlanarIr | null; channels: number; sampleRate: number };

export type RackJobResult =
  | { kind: 'decode'; ir: DecodedIr }
  | { kind: 'prepare'; ir: FittedIr }
  | { kind: 'match'; result: LoudnessMatchResult };

export type RackWorkerInbound =
  | { type: 'init'; wasm: WebAssembly.Module }
  | { type: 'job'; id: number; job: RackJob };

export type RackWorkerOutbound =
  | { type: 'done'; id: number; result: RackJobResult }
  | { type: 'failed'; id: number; message: string };
