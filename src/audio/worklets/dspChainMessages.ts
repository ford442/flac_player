/**
 * Message protocol between DspChainNode (main thread) and the `dsp-chain`
 * AudioWorkletProcessor (dspChainProcessor.js), which runs src/engine/dsp_chain.h
 * (with the dsp_stretch.h pitch-hold stage and the dsp_graph.h rack) compiled to
 * public/dsp-chain.wasm.
 * The processor imports these via JSDoc so `npm run typecheck` covers both sides.
 */

export const DSP_CHAIN_PROCESSOR_NAME = 'dsp-chain';

export interface DspChainEqBand {
  filterType: number;
  frequency: number;
  q: number;
  gainDb: number;
}

/**
 * The rack's settings (dsp_graph.h DspRackSettings) in module codes: the worklet writes
 * them with the rack_* setters and commits them as one snapshot. Built by
 * src/audio/rack/rackPreset.ts encodeRackPreset.
 */
export interface DspRackWire {
  /** Module codes (DspRackModule) in processing order. */
  order: number[];
  /** 0 / 1 per module code. */
  enabled: number[];
  peqPreampDb: number;
  /** DspPeqType codes; at most 16. */
  peq: { type: number; frequency: number; q: number; gainDb: number; enabled: boolean }[];
  crossfeedHz: number;
  crossfeedFeedDb: number;
  convolverGainDb: number;
  /** A/B: bypass every module and play the trim gain instead. */
  ab: boolean;
  abTrimDb: number;
}

/** An impulse response at the context rate: planar, `channels` × `frames` (1 or ≤ the node's channels). */
export interface DspRackIr {
  id: string;
  channels: number;
  frames: number;
  data: Float32Array;
}

/** Settings applied before the first render quantum (later changes are messages). */
export interface DspChainInitialState {
  eqBands: DspChainEqBand[];
  /** ReplayGain with pre-amp, linear. */
  replayGain: number;
  /** True-peak limiter after the EQ (dsp_limiter.h). */
  limiter: boolean;
  volume: number;
  /** Varispeed rate of the source feeding the chain (1 when an `<audio>` element holds pitch itself). */
  playbackRate: number;
  /** Transpose by 1/playbackRate so only the tempo changes (dsp_stretch.h). */
  preservePitch: boolean;
  /** The rack (dsp_graph.h); its impulse response follows as a `rackIr` message. Absent = all off. */
  rack?: DspRackWire | null;
}

/** processorOptions for the `dsp-chain` processor. */
export interface DspChainOptions {
  /** Compiled module (preferred) or the raw bytes when Module cloning is unavailable. */
  wasm: WebAssembly.Module | ArrayBuffer;
  channels: number;
  initial: DspChainInitialState;
  /**
   * Analysis ring (src/audio/analysisRing.ts layout, header at 0) the processor
   * fills with its output each quantum; null when not cross-origin isolated.
   */
  analysisRing: SharedArrayBuffer | null;
}

/**
 * EQ type codes shared with dsp_chain.h (DspEqType). Keyed by BiquadFilterType names,
 * typed as strings because this file is also compiled for AudioWorkletGlobalScope,
 * which has no DOM lib to supply that type.
 */
export const DSP_EQ_TYPE_CODES: Readonly<Partial<Record<string, number>>> = {
  lowshelf: 0,
  peaking: 1,
  highshelf: 2,
};

/** Main thread → processor. */
export type DspChainInbound =
  | ({ type: 'eqBand'; index: number } & DspChainEqBand)
  /** ReplayGain with pre-amp (ramped over a quantum) and the limiter switch (crossfaded). */
  | { type: 'replayGain'; linear: number; limiter: boolean }
  | { type: 'volume'; volume: number }
  /** Source rate / pitch hold; retunes the stretcher, never resets its window. */
  | { type: 'playbackRate'; rate: number; preservePitch: boolean }
  /** Clear filter / limiter history (seek, new stream). */
  | { type: 'reset' }
  /** A whole rack preset, applied at the next quantum as one snapshot. */
  | { type: 'rack'; rack: DspRackWire }
  /** Load an impulse response into the convolver (prepared over the next blocks, then crossfaded). */
  | { type: 'rackIr'; ir: DspRackIr };

/** What the processor's rack can hold (null: the module has no rack). */
export interface DspRackCapacity {
  /** IR taps per channel (dsp_convolver.h DSP_CONV_MAX_CHANNEL_TAPS / channels). */
  maxIrFrames: number;
  /** The convolver's block: the latency it adds while it runs. */
  blockFrames: number;
}

/**
 * Processor → main thread. Exactly one `ready` or `error` after construction; then a
 * `rackIr` answer per impulse response sent.
 */
export type DspChainOutbound =
  /**
   * `stretchLatencyFrames`: delay the pitch-hold stage adds while engaged, at the
   * processor's fixed format (sized in the constructor, never on the audio
   * callback); 0 = pitch hold unavailable at this channel count × rate.
   * `limiterLatencyFrames`: delay the true-peak limiter adds while it is on
   * (look-ahead + detector lag at the context rate); 0 while it is off.
   */
  | { type: 'ready'; stretchLatencyFrames: number; limiterLatencyFrames: number; rack: DspRackCapacity | null }
  | { type: 'error'; message: string }
  /** `loaded` false: the IR did not fit (channels or length past the capacity). */
  | { type: 'rackIr'; id: string; loaded: boolean };
