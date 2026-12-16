// The page's side of the rack worker (src/workers/rackWorker.ts): one worker, created on
// first use, fed the compiled dsp-chain.wasm. Without Worker support the same jobs run
// inline (rackJobs.ts) on an instance of the module of their own.

import { loadDspWasm } from '../DspChainNode';
import { runRackJob } from './rackJobs';
import type { RackJob, RackJobResult, RackWorkerInbound, RackWorkerOutbound } from './rackProtocol';
import { instantiateRackWasm, type RackWasmExports } from './rackWasm';

type Pending = { resolve: (r: RackJobResult) => void; reject: (e: Error) => void };

interface WorkerLike {
  onmessage: ((event: MessageEvent<RackWorkerOutbound>) => void) | null;
  postMessage(message: RackWorkerInbound, transfer?: Transferable[]): void;
}

export interface RackWorkerDeps {
  createWorker: () => WorkerLike | null;
  loadWasm: () => Promise<WebAssembly.Module>;
}

const defaultDeps: RackWorkerDeps = {
  createWorker: () => {
    if (typeof Worker === 'undefined') return null;
    try {
      return new Worker(new URL('../../workers/rackWorker.ts', import.meta.url)) as unknown as WorkerLike;
    } catch {
      return null;
    }
  },
  loadWasm: async () => (await loadDspWasm()).module,
};

export class RackWorkerClient {
  private worker: WorkerLike | null | undefined;
  private inline: Promise<RackWasmExports | null> | null = null;
  private ready: Promise<void> | null = null;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly deps: RackWorkerDeps = defaultDeps) {}

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    this.worker = this.deps.createWorker();
    const worker = this.worker;
    if (worker) {
      worker.onmessage = (event) => {
        const msg = event.data;
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.type === 'done') p.resolve(msg.result);
        else p.reject(new Error(msg.message));
      };
      this.ready = this.deps.loadWasm().then(
        (wasm) => worker.postMessage({ type: 'init', wasm }),
        // Decoding still works without the module; the other jobs report it.
        (err) => console.warn('[rack] dsp-chain.wasm unavailable to the rack worker', err),
      );
    } else {
      this.inline = this.deps.loadWasm().then(instantiateRackWasm, () => null);
      this.ready = Promise.resolve();
    }
    return this.ready;
  }

  async run(job: RackJob): Promise<RackJobResult> {
    await this.start();
    if (!this.worker) {
      const wasm = await this.inline;
      return runRackJob(wasm ?? null, job);
    }
    const id = ++this.seq;
    const worker = this.worker;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ type: 'job', id, job }, job.kind === 'decode' ? [job.bytes] : []);
    });
  }
}

let shared: RackWorkerClient | null = null;

export function getRackWorker(): RackWorkerClient {
  shared ??= new RackWorkerClient();
  return shared;
}
