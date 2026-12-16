// The rack worker's jobs as plain functions over an instance of dsp-chain.wasm, so the
// worker (src/workers/rackWorker.ts), the inline fallback (rackWorkerClient.ts) and the
// tests run the same code.

import { matchRackLoudness } from './loudnessMatch';
import { decodeIrWav, prepareIr } from './rackIr';
import type { RackJob, RackJobResult } from './rackProtocol';
import type { RackWasmExports } from './rackWasm';

export function runRackJob(w: RackWasmExports | null, job: RackJob): RackJobResult {
  switch (job.kind) {
    case 'decode':
      return { kind: 'decode', ir: decodeIrWav(new Uint8Array(job.bytes)) };
    case 'prepare':
      if (!w) throw new Error('No dsp-chain.wasm to resample with');
      return { kind: 'prepare', ir: prepareIr(w, job.ir, job.sampleRate, job.maxChannels, job.maxFrames) };
    case 'match':
      if (!w) throw new Error('No dsp-chain.wasm to measure with');
      return { kind: 'match', result: matchRackLoudness(w, job.wire, job.ir, job.channels, job.sampleRate) };
  }
}
