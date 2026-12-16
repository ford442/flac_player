import { DEFAULT_EQ_BANDS } from './EQChain';
import { assetUrl } from '../utils/publicPath';
import { createAnalysisRingBuffer, readerForRingBuffer, type AnalysisRingReader } from './analysisRing';
import {
  DSP_CHAIN_PROCESSOR_NAME,
  DSP_EQ_TYPE_CODES,
  type DspChainEqBand,
  type DspChainInbound,
  type DspChainOptions,
  type DspChainOutbound,
  type DspRackCapacity,
  type DspRackIr,
  type DspRackWire,
} from './worklets/dspChainMessages';

/**
 * Speaker DSP (ReplayGain + pre-amp -> pitch hold -> EQ -> rack -> true-peak limiter ->
 * volume) as one AudioWorkletNode running src/engine/dsp_chain.h compiled to
 * public/dsp-chain.wasm, for every output. AudioContextManager wires it between
 * the backend input and the analyser and keeps a GainNode / EQChain / LimiterNode
 * chain in the same order as the fallback when the module or AudioWorklet is
 * unavailable. The fallback has no pitch hold (the speed control is then
 * varispeed), no rack (parametric EQ, crossfeed, convolution), and its limiter has
 * no true-peak detection.
 *
 * The processor also copies its output into an analysis ring (analysisRing.ts)
 * when the page is cross-origin isolated: the post-DSP PCM tap that meters and
 * the projectM feed read.
 */

const DSP_CHAIN_PROCESSOR_URL = new URL('./worklets/dspChainProcessor.js', import.meta.url);
export const DSP_CHAIN_WASM_URL = assetUrl('dsp-chain.wasm');
/** dsp_chain.h DSP_MAX_CHANNELS. */
export const DSP_MAX_CHANNELS = 8;
const READY_TIMEOUT_MS = 3000;

export interface DspChainSettings {
  /** dB per DEFAULT_EQ_BANDS entry. */
  eqGains: number[];
  /** ReplayGain with pre-amp, linear. */
  replayGainLinear: number;
  /** True-peak limiter after the EQ. */
  limiter: boolean;
  volume: number;
  /** Varispeed rate of the source feeding the chain (1 when an `<audio>` element holds pitch). */
  playbackRate: number;
  /** Transpose by 1/playbackRate in the worklet so only the tempo changes. */
  preservePitch: boolean;
  /** The rack's preset (src/audio/rack/rackPreset.ts encodeRackPreset); null = all modules off. */
  rack: DspRackWire | null;
}

const FLAT_SETTINGS: DspChainSettings = {
  eqGains: DEFAULT_EQ_BANDS.map(() => 0),
  replayGainLinear: 1,
  limiter: false,
  volume: 1,
  playbackRate: 1,
  preservePitch: true,
  rack: null,
};

/** DEFAULT_EQ_BANDS layout with the given gains, in the dsp_chain.h encoding. */
function eqBands(gains: number[]): DspChainEqBand[] {
  return DEFAULT_EQ_BANDS.map((band, index) => ({
    filterType: DSP_EQ_TYPE_CODES[band.type] ?? 1,
    frequency: band.frequency,
    q: band.Q,
    gainDb: gains[index] ?? 0,
  }));
}

interface LoadedDspWasm {
  module: WebAssembly.Module;
  bytes: ArrayBuffer;
}

let wasmPromise: Promise<LoadedDspWasm> | null = null;
const modulesAdded = new WeakMap<BaseAudioContext, Promise<void>>();

/** public/dsp-chain.wasm, fetched and compiled once (also used by wasmFft.ts). */
export function loadDspWasm(): Promise<LoadedDspWasm> {
  if (!wasmPromise) {
    wasmPromise = (async () => {
      const res = await fetch(DSP_CHAIN_WASM_URL);
      if (!res.ok) throw new Error(`${DSP_CHAIN_WASM_URL}: HTTP ${res.status}`);
      const bytes = await res.arrayBuffer();
      return { module: await WebAssembly.compile(bytes), bytes };
    })();
    // A failed load is retried by the next graph rather than cached forever.
    wasmPromise.catch(() => {
      wasmPromise = null;
    });
  }
  return wasmPromise;
}

function addProcessorModule(context: BaseAudioContext): Promise<void> {
  let added = modulesAdded.get(context);
  if (!added) {
    added = context.audioWorklet.addModule(DSP_CHAIN_PROCESSOR_URL.href);
    modulesAdded.set(context, added);
    added.catch(() => modulesAdded.delete(context));
  }
  return added;
}

/** `?dsp=webaudio` forces the BiquadFilterNode / DynamicsCompressorNode graph (A/B, debugging). */
export function isDspWasmDisabledByUrl(): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  try {
    return new URLSearchParams(window.location.search).get('dsp') === 'webaudio';
  } catch {
    return false;
  }
}

export function isDspWasmSupported(context: BaseAudioContext): boolean {
  return typeof AudioWorkletNode !== 'undefined'
    && typeof WebAssembly !== 'undefined'
    && typeof fetch === 'function'
    && !!context.audioWorklet;
}

interface DspReady {
  stretchLatencyFrames: number;
  limiterLatencyFrames: number;
  rack: DspRackCapacity | null;
}

function waitForReady(node: AudioWorkletNode): Promise<DspReady> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      node.port.onmessage = null;
      reject(new Error(`dsp-chain processor not ready after ${READY_TIMEOUT_MS} ms`));
    }, READY_TIMEOUT_MS);
    node.port.onmessage = (e: MessageEvent<DspChainOutbound>) => {
      const msg = e.data;
      if (msg.type !== 'ready' && msg.type !== 'error') return;
      clearTimeout(timer);
      node.port.onmessage = null;
      if (msg.type === 'ready') {
        resolve({
          stretchLatencyFrames: msg.stretchLatencyFrames,
          // An older cached module may not report them.
          limiterLatencyFrames: msg.limiterLatencyFrames ?? 0,
          rack: msg.rack ?? null,
        });
      }
      else reject(new Error(`dsp-chain processor: ${msg.message}`));
    };
  });
}

export class DspChainNode {
  /**
   * Load the module (cached), register the processor on `context`, and resolve
   * once the processor has instantiated the WASM. Rejects on any failure; the
   * caller keeps the Web Audio fallback graph. `settings` are applied before
   * the first render quantum; use the setters for later changes.
   */
  static async create(
    context: BaseAudioContext,
    channels: number,
    settings: Partial<DspChainSettings> = {}
  ): Promise<DspChainNode> {
    const s = { ...FLAT_SETTINGS, ...settings };
    const initial = {
      eqBands: eqBands(s.eqGains),
      replayGain: Math.max(0, s.replayGainLinear),
      limiter: s.limiter,
      volume: s.volume,
      playbackRate: s.playbackRate,
      preservePitch: s.preservePitch,
      rack: s.rack,
    };
    const count = Math.max(1, Math.min(DSP_MAX_CHANNELS, Math.floor(channels)));
    const [wasm] = await Promise.all([loadDspWasm(), addProcessorModule(context)]);
    const analysisRing = createAnalysisRingBuffer();
    const construct = (payload: DspChainOptions['wasm']) => new AudioWorkletNode(context, DSP_CHAIN_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [count],
      // Fixed width: Web Audio up/down-mixes the input ('speakers') before the processor.
      channelCount: count,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { wasm: payload, channels: count, initial, analysisRing } satisfies DspChainOptions,
    });
    let node: AudioWorkletNode;
    try {
      node = construct(wasm.module);
    } catch (err) {
      // WebAssembly.Module is not cloneable into the worklet here; compile there instead.
      if (!(err instanceof DOMException && err.name === 'DataCloneError')) throw err;
      node = construct(wasm.bytes.slice(0));
    }
    let ready: DspReady;
    try {
      ready = await waitForReady(node);
    } catch (err) {
      node.disconnect();
      node.port.close();
      throw err;
    }
    const reader = analysisRing ? readerForRingBuffer(analysisRing) : null;
    return new DspChainNode(
      node,
      count,
      reader,
      Math.max(0, ready.stretchLatencyFrames | 0),
      Math.max(0, ready.limiterLatencyFrames | 0),
      ready.rack,
      context.sampleRate,
    );
  }

  private readonly irWaiters = new Map<string, Array<(loaded: boolean) => void>>();

  private constructor(
    readonly node: AudioWorkletNode,
    readonly channels: number,
    /** The processor's output tap; null when SharedArrayBuffer is unavailable. */
    readonly analysisRing: AnalysisRingReader | null,
    /** Delay the pitch-hold stage adds while engaged; 0 = no pitch hold at this format. */
    readonly stretchLatencyFrames: number,
    /** Delay the true-peak limiter adds while it is on (look-ahead + detector lag). */
    readonly limiterLatencyFrames: number,
    /** What the rack holds; null when the module has no rack. */
    readonly rack: DspRackCapacity | null,
    private readonly sampleRate: number,
  ) {
    node.port.onmessage = (e: MessageEvent<DspChainOutbound>) => {
      if (e.data.type !== 'rackIr') return;
      const waiters = this.irWaiters.get(e.data.id);
      const resolve = waiters?.shift();
      if (waiters && waiters.length === 0) this.irWaiters.delete(e.data.id);
      resolve?.(e.data.loaded);
    };
  }

  /** True when the worklet can hold pitch at this node's channel count × context rate. */
  get canHoldPitch(): boolean {
    return this.stretchLatencyFrames > 0;
  }

  /** Pitch-hold latency in seconds (0 when unavailable). */
  get stretchLatency(): number {
    return this.sampleRate > 0 ? this.stretchLatencyFrames / this.sampleRate : 0;
  }

  /** Limiter latency in seconds while the limiter is on. */
  get limiterLatency(): number {
    return this.sampleRate > 0 ? this.limiterLatencyFrames / this.sampleRate : 0;
  }

  private post(msg: DspChainInbound): void {
    this.node.port.postMessage(msg);
  }

  /** Gains (dB) per DEFAULT_EQ_BANDS entry; band layout is pushed with them. */
  setEQGains(gains: number[]): void {
    eqBands(gains).forEach((band, index) => this.post({ type: 'eqBand', index, ...band }));
  }

  /** ReplayGain with pre-amp (linear) and the limiter switch. The worklet ramps / crossfades both. */
  setReplayGain(linear: number, limiter: boolean): void {
    this.post({ type: 'replayGain', linear: Math.max(0, linear), limiter });
  }

  setVolume(volume: number): void {
    this.post({ type: 'volume', volume });
  }

  /** The source plays at `rate` (varispeed); with `preservePitch` the worklet transposes back. */
  setPlaybackRate(rate: number, preservePitch: boolean): void {
    this.post({ type: 'playbackRate', rate, preservePitch });
  }

  reset(): void {
    this.post({ type: 'reset' });
  }

  /** A whole rack preset; the worklet applies it at the next quantum as one snapshot. */
  setRack(rack: DspRackWire): void {
    if (this.rack) this.post({ type: 'rack', rack });
  }

  /**
   * Load an impulse response (context rate, planar). Resolves whether it fit; the
   * worklet then prepares it over the next blocks and crossfades from the previous one.
   */
  loadRackIr(ir: DspRackIr): Promise<boolean> {
    if (!this.rack) return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiters = this.irWaiters.get(ir.id) ?? [];
      waiters.push(resolve);
      this.irWaiters.set(ir.id, waiters);
      this.post({ type: 'rackIr', ir });
    });
  }

  /** Seconds the convolver delays the output while it runs (its block). */
  get rackConvolverLatency(): number {
    return this.rack && this.sampleRate > 0 ? this.rack.blockFrames / this.sampleRate : 0;
  }

  disconnect(): void {
    for (const waiters of this.irWaiters.values()) for (const resolve of waiters) resolve(false);
    this.irWaiters.clear();
    try {
      this.node.disconnect();
    } catch {
      /* already disconnected */
    }
    this.node.port.close();
  }
}
