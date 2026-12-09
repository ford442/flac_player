// The buffered engine (#294): the `engine` output.
//
//   main thread (this file)      probe, pick the deck, say start / queue / play / rate
//   engine worker                fetch / Blob reads → FLAC decode → sinc resample → deck ring
//   engine processor (worklet)   two deck rings → two-deck WASM mixer → W channels
//                                → AudioContextManager input → dsp-chain → analyser → speakers
//
// The main thread is not in the data path: a ring is a SharedArrayBuffer the worker writes
// and the processor reads, or (without cross-origin isolation) chunks the worker posts to
// the processor over their own MessagePort. A busy page cannot starve playback.
//
// Two decks. A load goes to a free deck and starts there; the successor (preload) goes
// to the other deck and is queued in the mixer, which plays it from the sample after the
// current track's last (gapless, whatever their rates or channel counts: the worker
// resamples to the context rate and the mixer maps channels) or crossfades it in
// (equal-power, in the same render). When the engine then loads the successor, the
// preload is promoted instead of loaded again.
//
// Formats the WASM FLAC decoder does not read are decoded by the browser
// (decodeAudioData) and handed to the worker as PCM, into the same ring and mixer.

import { AudioContextManager, isAudioContextSinkSupported, sharedAudioContextManager } from '../AudioContextManager';
import { loadDspWasm } from '../DspChainNode';
import { probeMedia } from '../mediaProbe';
import { parseAudioHeaderBytes } from '../../utils/audioHeader';
import { abortError, isAbortError, throwIfAborted } from '../../utils/abort';
import { describePlaybackPath, STREAMING_THRESHOLD_BYTES, type PlaybackPathInfo } from '../../utils/playbackPath';
import { getOrFetchTrack, isTrackCached, recordCachedTrack } from '../../storage/trackCache';
import { fetchTrackBytes } from '../../api/trackBytes';
import {
  DEFAULT_CROSSFADE_MS,
  DEFAULT_GAPLESS_MODE,
  isGaplessActive,
  overlapSeconds,
  type GaplessSettings,
} from '../../types/gapless';
import type {
  AudioBackend,
  AudioBackendCapabilities,
  AudioPlaybackState,
  AudioSource,
  BackendLoadOptions,
  DecodedPcmView,
  PreloadOptions,
  PreloadRequest,
  SyncClock,
} from '../../types/audio';
import { BaseAudioBackend } from '../backends/BaseAudioBackend';
import {
  ENGINE_PROCESSOR_NAME,
  type EngineProcessorOptions,
  type EngineWorkerSource,
  type MainToProcessor,
  type MainToWorker,
  type ProcessorToMain,
  type WorkerToMain,
} from './engineMessages';
import { sharedRingSupported } from './engineRing';

/** Seconds a deck buffers before it may start (and before a crossfade may begin). */
const PRIME_SECONDS = 0.25;
/** Processor / worker start-up limit. */
const READY_TIMEOUT_MS = 5000;
/** State reports to the engine while playing (the clock extrapolates between them). */
const STATE_REPORT_MS = 250;
/** Head bytes read from a local file for its format. */
const LOCAL_HEAD_BYTES = 64 * 1024;
/** dsp_chain.h / engine_mixer.h channel limit. */
const MAX_CHANNELS = 8;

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

const ENGINE_UNSUPPORTED = 'The engine needs AudioWorklet, module workers and WebAssembly';

export function engineSupported(): boolean {
  return typeof AudioWorkletNode !== 'undefined'
    && typeof Worker !== 'undefined'
    && typeof WebAssembly !== 'undefined'
    && typeof MessageChannel !== 'undefined';
}

function isDataCloneError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'DataCloneError';
}

function isFlacMagic(head: Uint8Array): boolean {
  return head.length >= 4 && head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43;
}

/** Bytes at the start of an ID3v2-tagged file (some FLAC rips carry one). */
function id3Length(head: Uint8Array): number {
  if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return 0;
  return 10 + (((head[6]! & 0x7f) << 21) | ((head[7]! & 0x7f) << 14) | ((head[8]! & 0x7f) << 7) | (head[9]! & 0x7f));
}

/** `fLaC` at byte 0 or after an ID3v2 tag, else a `.flac` name. */
async function isFlacBlob(blob: Blob, name: string): Promise<boolean> {
  const head = new Uint8Array(await blob.slice(0, 10).arrayBuffer());
  if (isFlacMagic(head)) return true;
  const skip = id3Length(head);
  if (skip > 0) {
    const after = new Uint8Array(await blob.slice(skip, skip + 4).arrayBuffer());
    if (isFlacMagic(after)) return true;
  }
  return /\.flac$/i.test(name);
}

/** decodeAudioData's output, interleaved (≤ 8 channels). */
function interleaveBuffer(buffer: AudioBuffer): { channels: number; sampleRate: number; pcm: Float32Array } {
  const channels = Math.min(MAX_CHANNELS, buffer.numberOfChannels);
  const frames = buffer.length;
  const pcm = new Float32Array(frames * channels);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0, j = c; i < frames; i++, j += channels) pcm[j] = data[i]!;
  }
  return { channels, sampleRate: buffer.sampleRate, pcm };
}

/** A source resolved for the worker, with how to get its whole bytes (native decode). */
interface ResolvedSource {
  worker: EngineWorkerSource;
  channels: number | null;
  sampleRate: number | null;
  path: PlaybackPathInfo;
  wholeBytes: () => Promise<ArrayBuffer>;
}

interface OpenedInfo {
  channels: number;
  sampleRate: number;
  duration: number | null;
}

interface DeckEntry {
  deck: number;
  gen: number;
  key: string;
  instance: EngineInstance;
  /** Seconds; 0 when unknown. */
  duration: number;
  path: PlaybackPathInfo;
  /** The worker's epoch for this deck (1 = the load, +1 per seek). */
  epoch: number;
  opened: Promise<OpenedInfo>;
  settleOpened: { resolve(info: OpenedInfo): void; reject(err: Error): void };
  wholeBytes: () => Promise<ArrayBuffer>;
  /** Fading out (or past a boundary): the deck is busy until the mixer releases it. */
  releasing: boolean;
  released: Promise<void>;
  settleReleased: () => void;
}

interface EngineInstance {
  context: AudioContext;
  width: number;
  node: AudioWorkletNode | null;
  worker: Worker | null;
  ready: Promise<void>;
  dead: boolean;
  /** What each deck holds. */
  decks: [DeckEntry | null, DeckEntry | null];
}

interface PreloadState {
  request: PreloadRequest;
  abort: AbortController;
  entry: DeckEntry | null;
  /** Queued in the mixer. */
  queued: boolean;
  /** startPreload is running. */
  running: boolean;
  /** It could not be opened: the engine's load of that track reports why. */
  failed: boolean;
}

interface ClockReport {
  deck: number;
  gen: number;
  epoch: number;
  position: number;
  contextTime: number;
  started: boolean;
}

export interface EngineBackendOptions {
  /**
   * Worker → processor transport: SharedArrayBuffer rings (default when the page is
   * cross-origin isolated) or transferred chunks over a MessagePort (`false`).
   */
  sharedRing?: boolean;
}

/** Counters exposed for diagnostics and the acceptance tests. */
export interface EngineStats {
  /** Times a primed deck had no frame when the mixer needed one. */
  underruns: number;
  /** Output frames those underruns filled with silence. */
  underrunFrames: number;
  transport: 'shared' | 'port';
}

export class EngineBackend extends BaseAudioBackend implements AudioBackend {
  private inst: EngineInstance | null = null;
  private genSeq = 0;
  /** The audible (or loaded) track. */
  private current: DeckEntry | null = null;
  private preloadState: PreloadState | null = null;
  private playing = false;
  /** The current track's mixer stream ended (nothing followed). */
  private ended = false;
  private loading = false;
  private rate = 1;
  private preservePitch = true;
  private gapless: GaplessSettings = { mode: DEFAULT_GAPLESS_MODE, crossfadeMs: DEFAULT_CROSSFADE_MS };
  private report: ClockReport | null = null;
  /** Position while no fresh report exists (after a load or seek). */
  private heldPosition = 0;
  private lastStateReport = 0;
  private stats: EngineStats;
  private tapListener: ((pcm: Float32Array, channels: number) => void) | null = null;
  private readonly unsubscribeGraph: () => void;
  private readonly shared: boolean;

  constructor(
    private readonly manager: AudioContextManager = sharedAudioContextManager,
    options: EngineBackendOptions = {},
  ) {
    super();
    this.shared = (options.sharedRing ?? true) && sharedRingSupported();
    this.stats = { underruns: 0, underrunFrames: 0, transport: this.shared ? 'shared' : 'port' };
    // The old context is closed: its node and decks are gone. The engine reloads the
    // current track at its clock (#258 rule 3); a preload is issued again after that load.
    this.unsubscribeGraph = manager.subscribeGraphRecreated(() => {
      this.dropInstance();
      this.current = null;
      this.playing = false;
    });
  }

  async initialize(): Promise<void> {
    /* the graph and the engine start with the first load */
  }

  // ---------------------------------------------------------------------------
  // Instance (worklet node + worker), one per context and graph width
  // ---------------------------------------------------------------------------

  private async ensureInstance(): Promise<EngineInstance> {
    if (!engineSupported()) throw new Error(ENGINE_UNSUPPORTED);
    const context = this.manager.getContext();
    const width = this.manager.getGraphWidth();
    let inst = this.inst;
    if (inst && (inst.dead || inst.context !== context || inst.width !== width)) {
      this.dropInstance();
      inst = null;
    }
    if (!inst) {
      inst = this.createInstance(context, width);
      this.inst = inst;
    }
    try {
      await inst.ready;
    } catch (err) {
      if (this.inst === inst) this.dropInstance();
      throw err;
    }
    return inst;
  }

  private createInstance(context: AudioContext, width: number): EngineInstance {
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
      const processorReady = this.waitFor<ProcessorToMain>(node.port, 'engine processor', (msg) => {
        if (msg.type === 'ready') return true;
        if (msg.type === 'failed') throw new Error(`engine processor: ${msg.message}`);
        return false;
      });
      node.port.start();

      const worker = new Worker(new URL('../../workers/engineWorker.ts', import.meta.url), { type: 'module' });
      inst.worker = worker;
      const workerReady = this.waitFor<WorkerToMain>(worker, 'engine worker', (msg) => {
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
        shared: this.shared,
      } satisfies MainToWorker, [channel.port1]);
      try {
        init(wasm.module);
      } catch (err) {
        if (!isDataCloneError(err)) throw err;
        init(wasm.bytes.slice(0));
      }

      await Promise.all([processorReady, workerReady]);
      if (inst.dead) throw abortError('Engine replaced');
      node.port.onmessage = (e: MessageEvent<ProcessorToMain>) => this.onProcessor(inst, e.data);
      worker.onmessage = (e: MessageEvent<WorkerToMain>) => this.onWorker(inst, e.data);
      this.manager.connectInput(node);
      this.postProcessor(inst, { type: 'rate', rate: this.rate });
      if (this.tapListener) this.postProcessor(inst, { type: 'tap', enabled: true });
    })();
    inst.ready.catch(() => { /* surfaced by ensureInstance */ });
    return inst;
  }

  /** Resolve once `accept` returns true for a message on `target` (or reject on timeout / throw). */
  private waitFor<T>(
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

  private dropInstance(): void {
    const inst = this.inst;
    this.inst = null;
    if (!inst) return;
    inst.dead = true;
    for (const entry of inst.decks) {
      entry?.settleOpened.reject(abortError('Engine replaced'));
      entry?.settleReleased();
    }
    inst.decks = [null, null];
    if (inst.node) {
      try { inst.node.disconnect(); } catch { /* already */ }
      inst.node.port.onmessage = null;
      inst.node.port.close();
    }
    inst.worker?.terminate();
    if (this.current?.instance === inst) this.current = null;
    if (this.preloadState?.entry?.instance === inst) {
      this.preloadState.entry = null;
      this.preloadState.queued = false;
    }
  }

  private postProcessor(inst: EngineInstance, msg: MainToProcessor): void {
    if (!inst.dead) inst.node?.port.postMessage(msg);
  }

  private postWorker(inst: EngineInstance, msg: MainToWorker, transfer: Transferable[] = []): void {
    if (!inst.dead) inst.worker?.postMessage(msg, transfer);
  }

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------

  private entryFor(inst: EngineInstance, deck: number, gen: number): DeckEntry | null {
    const entry = inst.decks[deck];
    return entry && entry.gen === gen ? entry : null;
  }

  private onWorker(inst: EngineInstance, msg: WorkerToMain): void {
    if (inst.dead) return;
    switch (msg.type) {
      case 'opened': {
        const entry = this.entryFor(inst, msg.deck, msg.gen);
        entry?.settleOpened.resolve({ channels: msg.channels, sampleRate: msg.sampleRate, duration: msg.duration });
        break;
      }
      case 'error': {
        const entry = this.entryFor(inst, msg.deck, msg.gen);
        if (!entry) break;
        entry.settleOpened.reject(new Error(msg.message));
        // Mid-track: the worker ended the ring there, so the track ends and the queue moves on.
        if (entry === this.current) console.warn('[EngineBackend] decode stopped early:', msg.message);
        break;
      }
      case 'needNative': {
        const entry = this.entryFor(inst, msg.deck, msg.gen);
        if (entry) void this.answerNative(inst, entry);
        break;
      }
      case 'cached':
        recordCachedTrack(msg.url, msg.size);
        break;
      case 'ready':
        break;
    }
  }

  /** The worker's WASM decoder failed on this track: decode it with the browser instead. */
  private async answerNative(inst: EngineInstance, entry: DeckEntry): Promise<void> {
    const { deck, gen } = entry;
    try {
      const bytes = await entry.wholeBytes();
      const decoded = interleaveBuffer(await inst.context.decodeAudioData(bytes));
      if (inst.decks[deck] !== entry) return;
      this.postWorker(inst, { type: 'native', deck, gen, ...decoded }, [decoded.pcm.buffer]);
    } catch (err) {
      this.postWorker(inst, { type: 'native-failed', deck, gen, message: err instanceof Error ? err.message : String(err) });
    }
  }

  private onProcessor(inst: EngineInstance, msg: ProcessorToMain): void {
    if (inst.dead) return;
    switch (msg.type) {
      case 'pos': {
        const cur = this.current;
        if (!cur || cur.instance !== inst || msg.deck !== cur.deck || msg.gen !== cur.gen || msg.epoch < cur.epoch) return;
        this.report = { deck: msg.deck, gen: msg.gen, epoch: msg.epoch, position: msg.position, contextTime: msg.contextTime, started: msg.started };
        const now = performance.now();
        if (now - this.lastStateReport >= STATE_REPORT_MS) {
          this.lastStateReport = now;
          this.notifyStateChange();
        }
        break;
      }
      case 'started':
        this.notifyStateChange();
        break;
      case 'transition':
        this.onTransition(inst, msg.deck, msg.gen);
        break;
      case 'released': {
        // The previous deck is silent: let its job go.
        const entry = this.entryFor(inst, msg.deck, msg.gen);
        if (entry && entry !== this.current && entry !== this.preloadState?.entry) this.releaseDeck(inst, entry);
        break;
      }
      case 'ended': {
        const cur = this.current;
        if (!cur || cur.instance !== inst || cur.deck !== msg.deck || cur.gen !== msg.gen) return;
        // The end of the epoch before a seek: the deck is already restarting elsewhere.
        if (msg.epoch < cur.epoch) return;
        this.ended = true;
        this.playing = false;
        this.postProcessor(inst, { type: 'playing', playing: false });
        this.heldPosition = cur.duration || this.positionNow();
        this.report = null;
        this.notifyStateChange();
        this.onEndedCallback?.();
        break;
      }
      case 'underrun':
        this.stats = { ...this.stats, underruns: msg.count, underrunFrames: msg.frames };
        break;
      case 'tap':
        this.tapListener?.(msg.pcm, msg.channels);
        break;
      case 'ready':
      case 'failed':
        break;
    }
  }

  /** The mixer's playhead entered the queued deck. */
  private onTransition(inst: EngineInstance, deck: number, gen: number): void {
    const pre = this.preloadState;
    const entry = this.entryFor(inst, deck, gen);
    if (!entry || !pre || pre.entry !== entry) {
      // The successor was withdrawn after the mixer had already read into it: end the
      // previous track here instead, so the engine loads what the queue says now.
      this.postProcessor(inst, { type: 'stop' });
      if (entry) this.releaseDeck(inst, entry);
      this.ended = true;
      this.playing = false;
      this.notifyStateChange();
      this.onEndedCallback?.();
      return;
    }
    const previous = this.current;
    this.preloadState = null;
    this.current = entry;
    this.ended = false;
    this.report = null;
    this.heldPosition = 0;
    if (previous && previous !== entry && previous.instance === inst) {
      // Its frames are all in its ring already (the mixer saw its end), so the job can go.
      // The deck stays busy until 'released': a crossfade still reads the ring.
      previous.releasing = true;
      this.postWorker(inst, { type: 'cancel', deck: previous.deck, gen: previous.gen });
    }
    this.notifyStateChange();
    this.onEndedCallback?.({ alreadyPlayingNext: true });
  }

  private releaseDeck(inst: EngineInstance, entry: DeckEntry): void {
    if (inst.decks[entry.deck] === entry) inst.decks[entry.deck] = null;
    this.postWorker(inst, { type: 'cancel', deck: entry.deck, gen: entry.gen });
    entry.settleReleased();
  }

  // ---------------------------------------------------------------------------
  // Sources
  // ---------------------------------------------------------------------------

  private async resolveSource(source: AudioSource, signal: AbortSignal | undefined): Promise<ResolvedSource> {
    if ('url' in source) return this.resolveUrl(source.url, source.size, signal);
    const name = 'blob' in source ? source.name : source.name ?? '';
    const blob = 'blob' in source ? source.blob : new Blob([source.bytes]);
    return this.resolveBlob(blob, name, signal);
  }

  private async resolveUrl(url: string, size: number | undefined, signal: AbortSignal | undefined): Promise<ResolvedSource> {
    // A cached track plays from the Cache API (slices of its Blob, no network).
    if (await isTrackCached(url)) {
      throwIfAborted(signal);
      try {
        const blob = await (await getOrFetchTrack(url, signal)).blob();
        throwIfAborted(signal);
        return await this.resolveBlob(blob, url, signal);
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) throw err;
        console.warn('[EngineBackend] cached copy unreadable; streaming instead', err);
      }
    }
    const probe = await probeMedia({ url, size }, signal);
    throwIfAborted(signal);
    const wholeBytes = () => fetchTrackBytes(url);
    if (probe.container === 'flac') {
      return {
        worker: {
          kind: 'flac-url',
          url,
          size: probe.size,
          ranged: probe.ranged,
          contentType: probe.contentType,
          head: probe.head,
          header: probe.flacHeader,
          cache: probe.size === null || probe.size < STREAMING_THRESHOLD_BYTES,
        },
        channels: probe.channels,
        sampleRate: probe.sampleRate,
        path: describePlaybackPath('engine-stream'),
        wholeBytes,
      };
    }
    // Not FLAC: the browser decodes the whole file (offline cache first).
    const bytes = await fetchTrackBytes(url, signal);
    throwIfAborted(signal);
    return this.decodeWhole(bytes, { channels: probe.channels, sampleRate: probe.sampleRate }, signal, wholeBytes);
  }

  private async resolveBlob(blob: Blob, name: string, signal: AbortSignal | undefined): Promise<ResolvedSource> {
    const wholeBytes = () => blob.arrayBuffer();
    if (await isFlacBlob(blob, name)) {
      const header = parseAudioHeaderBytes(new Uint8Array(await blob.slice(0, LOCAL_HEAD_BYTES).arrayBuffer()));
      return {
        worker: { kind: 'flac-blob', blob },
        channels: header?.channels ?? null,
        sampleRate: header?.sampleRate ?? null,
        path: describePlaybackPath('engine-stream'),
        wholeBytes,
      };
    }
    const bytes = await blob.arrayBuffer();
    throwIfAborted(signal);
    const header = parseAudioHeaderBytes(new Uint8Array(bytes, 0, Math.min(bytes.byteLength, LOCAL_HEAD_BYTES)));
    return this.decodeWhole(bytes, { channels: header?.channels ?? null, sampleRate: header?.sampleRate ?? null }, signal, wholeBytes);
  }

  /** decodeAudioData at the context rate → a PCM source for the worker. */
  private async decodeWhole(
    bytes: ArrayBuffer,
    format: { channels: number | null; sampleRate: number | null },
    signal: AbortSignal | undefined,
    wholeBytes: () => Promise<ArrayBuffer>,
  ): Promise<ResolvedSource> {
    // Size the graph first when the header says how (so the decode targets the final context).
    if (format.channels || format.sampleRate) {
      await this.manager.ensureForTrack({ channels: format.channels ?? undefined, sampleRate: format.sampleRate ?? undefined });
    }
    const context = this.manager.getContext();
    const decoded = interleaveBuffer(await context.decodeAudioData(bytes));
    throwIfAborted(signal);
    return {
      worker: { kind: 'pcm', ...decoded },
      channels: decoded.channels,
      sampleRate: format.sampleRate ?? decoded.sampleRate,
      path: describePlaybackPath('engine-decoded'),
      wholeBytes,
    };
  }

  /** Send `resolved` to the worker in `deck`; resolves when the worker opened it. */
  private openDeck(inst: EngineInstance, deck: number, resolved: ResolvedSource, key: string, startAt: number, expectedDuration?: number): DeckEntry {
    const previous = inst.decks[deck];
    if (previous) {
      previous.settleOpened.reject(abortError('Deck reused'));
      this.postWorker(inst, { type: 'cancel', deck, gen: previous.gen });
    }
    let settle!: DeckEntry['settleOpened'];
    const opened = new Promise<OpenedInfo>((resolve, reject) => { settle = { resolve, reject }; });
    opened.catch(() => { /* surfaced where awaited */ });
    let settleReleased!: () => void;
    const released = new Promise<void>((resolve) => { settleReleased = resolve; });
    const entry: DeckEntry = {
      deck,
      gen: ++this.genSeq,
      key,
      instance: inst,
      duration: expectedDuration && expectedDuration > 0 ? expectedDuration : 0,
      path: resolved.path,
      epoch: 1,
      opened,
      settleOpened: settle,
      wholeBytes: resolved.wholeBytes,
      releasing: false,
      released,
      settleReleased,
    };
    inst.decks[deck] = entry;
    const transfer = resolved.worker.kind === 'pcm' ? [resolved.worker.pcm.buffer] : [];
    this.postWorker(inst, { type: 'load', deck, gen: entry.gen, source: resolved.worker, startAt }, transfer);
    void opened.then((info) => {
      if (info.duration !== null && info.duration > 0) entry.duration = info.duration;
    }, () => {});
    return entry;
  }

  /** Wait for the worker to open `entry`; aborting `signal` cancels it. */
  private async awaitOpened(entry: DeckEntry, signal: AbortSignal | undefined): Promise<OpenedInfo> {
    if (!signal) return entry.opened;
    throwIfAborted(signal);
    return new Promise<OpenedInfo>((resolve, reject) => {
      const onAbort = () => {
        const inst = entry.instance;
        if (inst.decks[entry.deck] === entry) this.releaseDeck(inst, entry);
        reject(abortError('Load superseded'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.opened.then(
        (info) => { signal.removeEventListener('abort', onAbort); resolve(info); },
        (err: unknown) => { signal.removeEventListener('abort', onAbort); reject(err instanceof Error ? err : new Error(String(err))); },
      );
    });
  }

  private freeDeck(inst: EngineInstance): number {
    const keep = this.preloadState?.entry;
    if (keep && keep.instance === inst) return 1 - keep.deck;
    const cur = this.current;
    if (cur && cur.instance === inst) return 1 - cur.deck;
    return 0;
  }

  // ---------------------------------------------------------------------------
  // AudioBackend: loading
  // ---------------------------------------------------------------------------

  async load(source: AudioSource, options: BackendLoadOptions = {}): Promise<void> {
    const { signal } = options;
    throwIfAborted(signal);
    // Fail closed before any fetch or context: there is no main-thread fallback.
    if (!engineSupported()) throw new Error(ENGINE_UNSUPPORTED);
    const key = options.key ?? ('url' in source ? source.url : 'blob' in source ? source.name : source.name ?? '');
    const startAt = Math.max(0, options.startAt ?? 0);
    this.loading = true;
    try {
      const pre = this.preloadState;
      if (pre?.entry && pre.request.key === key && !pre.entry.instance.dead && pre.entry.instance === this.inst) {
        await this.promote(pre, startAt, signal);
        return;
      }
      const resolved = await this.resolveSource(source, signal);
      throwIfAborted(signal);
      await this.manager.ensureForTrack({
        channels: resolved.channels ?? undefined,
        sampleRate: resolved.sampleRate ?? undefined,
      });
      throwIfAborted(signal);
      const inst = await this.ensureInstance();
      throwIfAborted(signal);
      const entry = this.openDeck(inst, this.freeDeck(inst), resolved, key, startAt, options.expectedDuration);
      await this.awaitOpened(entry, signal);
      this.becomeCurrent(inst, entry, startAt);
    } finally {
      this.loading = false;
    }
    this.requeuePreload();
  }

  /** The successor is already in a deck: start it there (and seek when asked). */
  private async promote(pre: PreloadState, startAt: number, signal: AbortSignal | undefined): Promise<void> {
    const entry = pre.entry!;
    const inst = entry.instance;
    this.preloadState = null;
    pre.queued = false;
    this.postProcessor(inst, { type: 'unqueue' });
    await this.awaitOpened(entry, signal);
    if (startAt > 0) {
      entry.epoch += 1;
      this.postWorker(inst, { type: 'seek', deck: entry.deck, gen: entry.gen, seconds: startAt, epoch: entry.epoch });
    }
    this.becomeCurrent(inst, entry, startAt);
  }

  private becomeCurrent(inst: EngineInstance, entry: DeckEntry, startAt: number): void {
    const previous = this.current;
    if (previous && previous !== entry && previous.instance === inst && inst.decks[previous.deck] === previous) {
      this.releaseDeck(inst, previous);
    }
    this.current = entry;
    this.ended = false;
    this.report = null;
    this.heldPosition = startAt;
    this.postProcessor(inst, { type: 'start', deck: entry.deck, gen: entry.gen });
    this.postProcessor(inst, { type: 'playing', playing: this.playing });
    this.reportRate();
    this.notifyStateChange();
  }

  preload(request: PreloadRequest, options: PreloadOptions = {}): void {
    const { signal } = options;
    if (signal?.aborted) return;
    if (this.preloadState?.request.key === request.key) return;
    this.clearPreload();
    const abort = new AbortController();
    signal?.addEventListener('abort', () => {
      if (this.preloadState?.abort === abort) this.clearPreload();
    }, { once: true });
    const state: PreloadState = { request, abort, entry: null, queued: false, running: false, failed: false };
    this.preloadState = state;
    this.runPreload(state);
  }

  private runPreload(state: PreloadState): void {
    state.running = true;
    this.setPrebuffering(true);
    void this.startPreload(state).catch((err) => {
      if (isAbortError(err) || state.abort.signal.aborted) return;
      console.warn('[EngineBackend] preload failed:', err);
      state.failed = true;
      const entry = state.entry;
      state.entry = null;
      if (entry && !entry.instance.dead && entry !== this.current) this.releaseDeck(entry.instance, entry);
    }).finally(() => {
      state.running = false;
      if (this.preloadState === state || !this.preloadState) this.setPrebuffering(false);
    });
  }

  private async startPreload(state: PreloadState): Promise<void> {
    const signal = state.abort.signal;
    const resolved = await this.resolveSource(state.request.source, signal);
    throwIfAborted(signal);
    // Into the playing instance only: a preload never resizes the graph under the playing
    // track. With none yet (a load in flight), requeuePreload runs it again afterwards.
    const inst = this.inst;
    if (!inst || inst.dead || this.loading || !this.current) return;
    await inst.ready;
    const deck = this.freeDeck(inst);
    const occupant = inst.decks[deck];
    if (occupant?.releasing) await occupant.released; // a crossfade still reads it
    throwIfAborted(signal);
    if (this.preloadState !== state || inst.dead || this.inst !== inst) throw abortError('Preload superseded');
    const entry = this.openDeck(inst, deck, resolved, state.request.key, 0, state.request.duration);
    state.entry = entry;
    await this.awaitOpened(entry, signal);
    this.requeuePreload();
  }

  /** Queue the preloaded deck behind the current one (again, after a reload or a settings change). */
  private requeuePreload(): void {
    const pre = this.preloadState;
    if (!pre) return;
    if (!pre.entry) {
      // Never placed, or its instance was replaced (graph rebuild, width change): go again.
      if (!pre.running && !pre.failed && !pre.abort.signal.aborted && this.current && !this.loading) this.runPreload(pre);
      return;
    }
    const entry = pre.entry;
    const cur = this.current;
    if (!cur || entry.instance !== cur.instance || entry.deck === cur.deck) return;
    if (!isGaplessActive(this.gapless)) {
      if (pre.queued) this.postProcessor(entry.instance, { type: 'unqueue' });
      pre.queued = false;
      return;
    }
    const fadeFrames = Math.round(overlapSeconds(this.gapless) * entry.instance.context.sampleRate);
    this.postProcessor(entry.instance, { type: 'queue', deck: entry.deck, gen: entry.gen, fadeFrames });
    pre.queued = true;
  }

  clearPreload(): void {
    const pre = this.preloadState;
    if (!pre) return;
    this.preloadState = null;
    pre.abort.abort();
    const entry = pre.entry;
    if (entry && !entry.instance.dead) {
      if (pre.queued) this.postProcessor(entry.instance, { type: 'unqueue' });
      if (entry !== this.current) this.releaseDeck(entry.instance, entry);
    }
    this.setPrebuffering(false);
  }

  setGaplessSettings(settings: GaplessSettings): void {
    this.gapless = settings;
    if (!isGaplessActive(settings)) this.clearPreload();
    else this.requeuePreload();
  }

  private prebufferingNext = false;

  private setPrebuffering(active: boolean): void {
    if (this.prebufferingNext === active) return;
    this.prebufferingNext = active;
    this.notifyStateChange();
  }

  // ---------------------------------------------------------------------------
  // AudioBackend: transport
  // ---------------------------------------------------------------------------

  async play(): Promise<void> {
    const cur = this.current;
    if (!cur) return;
    await this.manager.resume(); // suspended (idle / autoplay) or interrupted (iOS)
    if (this.current !== cur) return;
    if (this.ended) {
      // Replay from the start (repeat one).
      this.seek(0);
    }
    this.heldPosition = this.positionNow();
    this.report = null;
    this.playing = true;
    this.postProcessor(cur.instance, { type: 'playing', playing: true });
    this.notifyStateChange();
  }

  pause(): void {
    const cur = this.current;
    if (!cur || !this.playing) return;
    this.heldPosition = this.positionNow();
    this.report = null;
    this.playing = false;
    this.postProcessor(cur.instance, { type: 'playing', playing: false });
    this.notifyStateChange();
  }

  /** Silence and forget the current track. A preloaded successor stays (load() may promote it). */
  stop(): void {
    this.playing = false;
    this.current = null;
    this.ended = false;
    this.report = null;
    this.heldPosition = 0;
    const inst = this.inst;
    if (inst && !inst.dead) {
      this.postProcessor(inst, { type: 'playing', playing: false });
      this.postProcessor(inst, { type: 'stop' });
      if (this.preloadState) this.preloadState.queued = false;
      const keep = this.preloadState?.entry;
      for (const entry of inst.decks) {
        if (entry && entry !== keep) this.releaseDeck(inst, entry);
      }
    }
    this.notifyStateChange();
  }

  seek(seconds: number): void {
    const cur = this.current;
    if (!cur || cur.instance.dead) return;
    const target = Math.max(0, cur.duration > 0 ? Math.min(seconds, cur.duration) : seconds);
    cur.epoch += 1;
    this.ended = false;
    this.report = null;
    this.heldPosition = target;
    this.postWorker(cur.instance, { type: 'seek', deck: cur.deck, gen: cur.gen, seconds: target, epoch: cur.epoch });
    // The mixer restarts the deck at the new epoch; re-queue the successor behind it.
    this.requeuePreload();
    this.notifyStateChange();
  }

  setVolume(volume: number): void {
    this.manager.setVolume(volume);
  }

  /** Varispeed in the mixer (windowed sinc); with pitch hold the dsp-chain transposes back. */
  setPlaybackRate(rate: number, preservePitch = true): void {
    const clamped = Number.isFinite(rate) && rate > 0 ? Math.max(0.25, Math.min(4, rate)) : 1;
    this.heldPosition = this.positionNow();
    this.report = null;
    this.rate = clamped;
    this.preservePitch = preservePitch;
    if (this.inst) this.postProcessor(this.inst, { type: 'rate', rate: clamped });
    this.reportRate();
  }

  private reportRate(): void {
    this.manager.setSourceRate(this.rate, this.preservePitch, 'graph');
  }

  setEQGains(gains: number[]): void {
    this.manager.setEQGains(gains);
  }

  setReplayGainLinear(linear: number): void {
    this.manager.setReplayGainLinear(linear);
  }

  setReplayGainLimiter(enabled: boolean): void {
    this.manager.setReplayGainLimiter(enabled);
  }

  getAnalyser(): AnalyserNode | null {
    return this.manager.getAnalyser();
  }

  // ---------------------------------------------------------------------------
  // AudioBackend: state
  // ---------------------------------------------------------------------------

  /** Seconds into the current track: the processor's last report, extrapolated on the context clock. */
  private positionNow(): number {
    const cur = this.current;
    if (!cur) return 0;
    const r = this.report;
    let position = this.heldPosition;
    if (r && r.deck === cur.deck && r.gen === cur.gen && r.epoch >= cur.epoch) {
      position = r.position;
      if (this.playing && r.started) {
        const elapsed = Math.max(0, cur.instance.context.currentTime - r.contextTime);
        position += elapsed * this.rate;
      }
    }
    return cur.duration > 0 ? Math.min(position, cur.duration) : position;
  }

  getState(): AudioPlaybackState {
    const cur = this.current;
    return {
      isPlaying: Boolean(cur) && this.playing && !this.ended,
      currentTime: this.positionNow(),
      duration: cur?.duration ?? 0,
      isLoading: this.loading,
      prebufferingNext: this.prebufferingNext,
    };
  }

  getCapabilities(): AudioBackendCapabilities {
    const playable = engineSupported();
    return {
      playable,
      seek: playable,
      playbackRate: playable,
      pitchHold: this.manager.pitchHoldAvailable(),
      gapless: playable,
      crossfade: playable,
      sinkId: isAudioContextSinkSupported(),
      localFiles: playable,
    };
  }

  getPlaybackPath(): PlaybackPathInfo | null {
    return this.current?.path ?? null;
  }

  getDecodedPcm(): DecodedPcmView | null {
    return null;
  }

  getSyncClock(): SyncClock | null {
    return null;
  }

  protected override notifyStateChange(override?: AudioPlaybackState): void {
    if (this.guardDestroyed() || !this.onStateChange) return;
    this.lastStateReport = performance.now();
    this.onStateChange(override ?? this.getState());
  }

  // ---------------------------------------------------------------------------
  // Diagnostics
  // ---------------------------------------------------------------------------

  getEngineStats(): EngineStats {
    return { ...this.stats };
  }

  /** Every rendered block of the processor's output (pre-DSP), W-interleaved; null stops it. */
  setOutputTap(listener: ((pcm: Float32Array, channels: number) => void) | null): void {
    this.tapListener = listener;
    if (this.inst && !this.inst.dead) this.postProcessor(this.inst, { type: 'tap', enabled: Boolean(listener) });
  }

  /** The engine instance's graph width and transport (tests). */
  getEngineInfo(): { width: number; sampleRate: number } | null {
    const inst = this.inst;
    return inst && !inst.dead ? { width: inst.width, sampleRate: inst.context.sampleRate } : null;
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubscribeGraph();
    this.clearPreload();
    this.dropInstance();
    this.current = null;
  }
}
