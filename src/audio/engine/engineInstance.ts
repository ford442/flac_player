// The engine's worker protocol on the main thread: one EngineInstance (processor node +
// worker + the channel between them) per context and graph width, its start-up
// handshake, what is posted to either end and what the worker answers. What the
// processor reports drives the transport and is handled by EngineBackend.

import type { AudioContextManager } from '../AudioContextManager';
import { loadDspWasm } from '../DspChainNode';
import { abortError } from '../../utils/abort';
import { recordCachedTrack } from '../../storage/trackCache';
import {
  ENGINE_PROCESSOR_NAME,
  type EngineProcessorOptions,
  type MainToProcessor,
  type MainToWorker,
  type ProcessorToMain,
  type WorkerToMain,
} from './engineProtocol';
import { interleaveBuffer } from './engineSources';
import type { DeckEntry } from './deckBook';

/** Seconds a deck buffers before it may start (and before a crossfade may begin). */
const PRIME_SECONDS = 0.25;
/** Processor / worker start-up limit. */
const READY_TIMEOUT_MS = 5000;

/**
 * Load the processor module. Keep the literal `context.audioWorklet.addModule(new URL(…))`
 * shape: webpack bundles it as a worklet entry (`module.parser.javascript.worker` in
 * webpack.config.js), so the processor imports the shared ring / message modules; Vite
 * serves it directly. The chunk name keeps it out of split chunks: AudioWorkletGlobalScope
 * has no importScripts, so the processor's chunk must hold everything it imports.
 */
function addEngineProcessorModule(context: BaseAudioContext): Promise<void> {
  return context.audioWorklet.addModule(/* webpackChunkName: "engine-processor" */ new URL('../worklets/engineProcessor.ts', import.meta.url));
}

const processorModules = new WeakMap<BaseAudioContext, Promise<void>>();

function ensureProcessorModule(context: BaseAudioContext): Promise<void> {
  let added = processorModules.get(context);
  if (!added) {
    added = addEngineProcessorModule(context);
    processorModules.set(context, added);
    added.catch(() => processorModules.delete(context));
  }
  return added;
}

export const ENGINE_UNSUPPORTED = 'The engine needs AudioWorklet, module workers and WebAssembly';

export function engineSupported(): boolean {
  return typeof AudioWorkletNode !== 'undefined'
    && typeof Worker !== 'undefined'
    && typeof WebAssembly !== 'undefined'
    && typeof MessageChannel !== 'undefined';
}

export interface EngineInstance {
  context: AudioContext;
  width: number;
  node: AudioWorkletNode | null;
  worker: Worker | null;
  ready: Promise<void>;
  dead: boolean;
  /** What each deck holds (deckBook.ts). */
  decks: [DeckEntry | null, DeckEntry | null];
}

export interface EngineInstanceOptions {
  manager: AudioContextManager;
  context: AudioContext;
  width: number;
  /** Deck rings are SharedArrayBuffers, else chunks over the worker ↔ processor port. */
  shared: boolean;
  /** The entry is the current track's. */
  isCurrent(entry: DeckEntry): boolean;
  /** A report from the processor, once both ends are up. */
  onProcessor(inst: EngineInstance, msg: ProcessorToMain): void;
  /** The node is on the graph: send it the current settings. */
  onConnected(inst: EngineInstance): void;
}

export function postProcessor(inst: EngineInstance, msg: MainToProcessor): void {
  if (!inst.dead) inst.node?.port.postMessage(msg);
}

export function postWorker(inst: EngineInstance, msg: MainToWorker, transfer: Transferable[] = []): void {
  if (!inst.dead) inst.worker?.postMessage(msg, transfer);
}

/** The deck's entry, unless a later load took the deck (messages for an old gen are dropped). */
export function entryFor(inst: EngineInstance, deck: number, gen: number): DeckEntry | null {
  const entry = inst.decks[deck];
  return entry && entry.gen === gen ? entry : null;
}

/** Start the processor and the worker; `ready` settles when both said so. */
export function createEngineInstance(options: EngineInstanceOptions): EngineInstance {
  const { context, width, shared } = options;
  const inst: EngineInstance = {
    context,
    width,
    node: null,
    worker: null,
    ready: Promise.resolve(),
    dead: false,
    decks: [null, null],
  };
  inst.ready = (async () => {
    const [wasm] = await Promise.all([loadDspWasm(), ensureProcessorModule(context)]);
    if (inst.dead) throw abortError('Engine replaced');
    const primeFrames = Math.round(context.sampleRate * PRIME_SECONDS);
    const construct = (payload: WebAssembly.Module | ArrayBuffer) => new AudioWorkletNode(context, ENGINE_PROCESSOR_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [width],
      processorOptions: { wasm: payload, channels: width, primeFrames } satisfies EngineProcessorOptions,
    });
    let node: AudioWorkletNode;
    try {
      node = construct(wasm.module);
    } catch (err) {
      // WebAssembly.Module is not cloneable into the worklet here; it compiles the bytes.
      if (!isDataCloneError(err)) throw err;
      node = construct(wasm.bytes.slice(0));
    }
    inst.node = node;
    const processorReady = waitFor<ProcessorToMain>(node.port, 'engine processor', (msg) => {
      if (msg.type === 'ready') return true;
      if (msg.type === 'failed') throw new Error(`engine processor: ${msg.message}`);
      return false;
    });
    node.port.start();

    const worker = new Worker(new URL('../../workers/engineWorker.ts', import.meta.url), { type: 'module' });
    inst.worker = worker;
    const workerReady = waitFor<WorkerToMain>(worker, 'engine worker', (msg) => {
      if (msg.type === 'ready') return true;
      if (msg.type === 'error' && msg.deck < 0) throw new Error(`engine worker: ${msg.message}`);
      return false;
    });
    worker.onerror = (e) => console.error('[EngineBackend] worker error', e.message);

    const channel = new MessageChannel();
    node.port.postMessage({ type: 'worker-port', port: channel.port2 } satisfies MainToProcessor, [channel.port2]);
    const init = (payload: WebAssembly.Module | ArrayBuffer) => worker.postMessage({
      type: 'init',
      port: channel.port1,
      wasm: payload,
      sampleRate: context.sampleRate,
      shared,
    } satisfies MainToWorker, [channel.port1]);
    try {
      init(wasm.module);
    } catch (err) {
      if (!isDataCloneError(err)) throw err;
      init(wasm.bytes.slice(0));
    }

    await Promise.all([processorReady, workerReady]);
    if (inst.dead) throw abortError('Engine replaced');
    node.port.onmessage = (e: MessageEvent<ProcessorToMain>) => options.onProcessor(inst, e.data);
    worker.onmessage = (e: MessageEvent<WorkerToMain>) => onWorker(inst, e.data, options.isCurrent);
    options.manager.connectInput(node);
    options.onConnected(inst);
  })();
  inst.ready.catch(() => { /* surfaced by whoever awaits it */ });
  return inst;
}

/** Take both ends down. The caller settles the decks first (deckBook.abandonDecks). */
export function closeEngineInstance(inst: EngineInstance): void {
  if (inst.node) {
    try { inst.node.disconnect(); } catch { /* already */ }
    inst.node.port.onmessage = null;
    inst.node.port.close();
  }
  inst.worker?.terminate();
}

function onWorker(inst: EngineInstance, msg: WorkerToMain, isCurrent: (entry: DeckEntry) => boolean): void {
  if (inst.dead) return;
  switch (msg.type) {
    case 'opened': {
      const entry = entryFor(inst, msg.deck, msg.gen);
      entry?.settleOpened.resolve({ channels: msg.channels, sampleRate: msg.sampleRate, duration: msg.duration });
      break;
    }
    case 'error': {
      const entry = entryFor(inst, msg.deck, msg.gen);
      if (!entry) break;
      entry.settleOpened.reject(new Error(msg.message));
      // Mid-track: the worker ended the ring there, so the track ends and the queue moves on.
      if (isCurrent(entry)) console.warn('[EngineBackend] decode stopped early:', msg.message);
      break;
    }
    case 'needNative': {
      const entry = entryFor(inst, msg.deck, msg.gen);
      if (entry) void answerNative(inst, entry);
      break;
    }
    case 'cached':
      recordCachedTrack(msg.url, msg.size);
      break;
    case 'ready':
      break;
    default:
      return msg satisfies never;
  }
}

/** The worker's WASM decoder failed on this track: decode it with the browser instead. */
async function answerNative(inst: EngineInstance, entry: DeckEntry): Promise<void> {
  const { deck, gen } = entry;
  try {
    const bytes = await entry.wholeBytes();
    const decoded = interleaveBuffer(await inst.context.decodeAudioData(bytes));
    if (inst.decks[deck] !== entry) return;
    postWorker(inst, { type: 'native', deck, gen, ...decoded }, [decoded.pcm.buffer]);
  } catch (err) {
    postWorker(inst, { type: 'native-failed', deck, gen, message: err instanceof Error ? err.message : String(err) });
  }
}

function isDataCloneError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'DataCloneError';
}

/** Resolve once `accept` returns true for a message on `target` (or reject on timeout / throw). */
function waitFor<T>(
  target: MessagePort | Worker,
  what: string,
  accept: (msg: T) => boolean,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      target.removeEventListener('message', onMessage as EventListener);
      reject(new Error(`${what} not ready after ${READY_TIMEOUT_MS} ms`));
    }, READY_TIMEOUT_MS);
    const onMessage = (e: MessageEvent<T>) => {
      let done = false;
      try {
        done = accept(e.data);
      } catch (err) {
        clearTimeout(timer);
        target.removeEventListener('message', onMessage as EventListener);
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (!done) return;
      clearTimeout(timer);
      target.removeEventListener('message', onMessage as EventListener);
      resolve();
    };
    target.addEventListener('message', onMessage as EventListener);
  });
}
