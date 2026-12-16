/// <reference lib="webworker" />
// The rack worker: impulse-response import and preparation, and the A/B loudness match,
// off the main thread (src/audio/rack/rackProtocol.ts). One job at a time, in order.

import { runRackJob } from '../audio/rack/rackJobs';
import type { RackWorkerInbound, RackWorkerOutbound } from '../audio/rack/rackProtocol';
import { instantiateRackWasm, type RackWasmExports } from '../audio/rack/rackWasm';

interface RackWorkerScope {
  onmessage: ((event: MessageEvent<RackWorkerInbound>) => void) | null;
  postMessage(message: RackWorkerOutbound, transfer?: Transferable[]): void;
}

const ctx = self as unknown as RackWorkerScope;
let wasm: RackWasmExports | null = null;

ctx.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === 'init') {
    try {
      wasm = instantiateRackWasm(msg.wasm);
    } catch (err) {
      console.warn('[rackWorker] dsp-chain.wasm unusable', err);
    }
    return;
  }
  try {
    const result = runRackJob(wasm, msg.job);
    const transfer = result.kind === 'match' ? [] : [result.ir.data.buffer];
    ctx.postMessage({ type: 'done', id: msg.id, result }, transfer);
  } catch (err) {
    ctx.postMessage({ type: 'failed', id: msg.id, message: err instanceof Error ? err.message : String(err) });
  }
};
