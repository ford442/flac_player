/**
 * Message protocol between DspChainNode (main thread) and the `dsp-chain`
 * AudioWorkletProcessor (dspChainProcessor.js), which runs src/engine/dsp_chain.h
 * (with the dsp_stretch.h pitch-hold stage) compiled to public/dsp-chain.wasm.
 * The processor imports these via JSDoc so `npm run typecheck` covers both sides.
 */

export const DSP_CHAIN_PROCESSOR_NAME = 'dsp-chain';

export interface DspChainEqBand {
  filterType: number;
  frequency: number;
  q: number;
  gainDb: number;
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
  | { type: 'reset' };

/** Processor → main thread. Exactly one of these after construction. */
export type DspChainOutbound =
  /**
   * `stretchLatencyFrames`: delay the pitch-hold stage adds while engaged, at the
   * processor's fixed format (sized in the constructor, never on the audio
   * callback); 0 = pitch hold unavailable at this channel count × rate.
   * `limiterLatencyFrames`: delay the true-peak limiter adds while it is on
   * (look-ahead + detector lag at the context rate); 0 while it is off.
   */
  | { type: 'ready'; stretchLatencyFrames: number; limiterLatencyFrames: number }
  | { type: 'error'; message: string };
