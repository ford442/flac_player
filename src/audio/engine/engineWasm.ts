// Typed view of the engine exports of public/dsp-chain.wasm (src/dsp/dsp_wasm_entry.cpp:
// mixer_* from src/engine/engine_mixer.h, converter_* from src/engine/dsp_sinc.h). The module is
// STANDALONE_WASM with an empty import object, so the processor and the worker instantiate
// it synchronously from a compiled Module (or its bytes). Keep in sync with
// scripts/build-dsp-wasm.sh EXPORTS.

export interface EngineWasmExports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  scratch_ptr(): number;
  scratch_floats(): number;

  mixer_configure(width: number, sampleRate: number, primeFrames: number): void;
  mixer_deck_reset(deck: number, channels: number, origin: number): void;
  mixer_window_space(deck: number): number;
  mixer_window_ptr(deck: number): number;
  mixer_window_commit(deck: number, frames: number): void;
  mixer_deck_status(deck: number, ringFrames: number, ended: number): void;
  mixer_start(deck: number): void;
  mixer_stop(): void;
  mixer_queue(deck: number, fadeFrames: number): void;
  mixer_queue_beats(
    deck: number, fallbackFade: number, startAt: number, barFrames: number, lastStartAt: number,
    fadeFrames: number, glideFrames: number, rate: number,
  ): void;
  mixer_unqueue(): void;
  mixer_set_rate(rate: number): void;
  mixer_render(frames: number): number;
  mixer_out_ptr(): number;
  mixer_max_render(): number;
  mixer_events_ptr(): number;
  mixer_clear_events(): void;
  mixer_position(): number;
  mixer_play_deck(): number;
  mixer_started(): number;
  mixer_underruns(): number;
  mixer_underrun_frames(): number;

  converter_reset(slot: number, channels: number, inRate: number, outRate: number, preroll: number): number;
  converter_half_taps(slot: number): number;
  converter_space(slot: number): number;
  converter_write_ptr(slot: number): number;
  converter_commit(slot: number, frames: number): void;
  converter_end(slot: number): void;
  converter_pull(slot: number, maxFrames: number): number;
}

/** engine_mixer.h EngineMixEvent. */
export const MIX_EV_BOUNDARY = 1;
export const MIX_EV_CROSSFADE = 2;
export const MIX_EV_RELEASED = 3;
export const MIX_EV_ENDED = 4;
export const MIX_EV_STARTED = 5;
export const MIX_EV_UNDERRUN = 6;
export const MIX_EV_BEAT_FADE = 7;

/** Instantiate synchronously (worklet / worker): a compiled Module, or bytes compiled here. */
export function instantiateEngineWasm(wasm: WebAssembly.Module | ArrayBuffer): EngineWasmExports {
  const module = wasm instanceof WebAssembly.Module ? wasm : new WebAssembly.Module(wasm);
  const instance = new WebAssembly.Instance(module, {});
  const exports = instance.exports as unknown as EngineWasmExports;
  exports._initialize?.();
  if (typeof exports.mixer_queue_beats !== 'function' || typeof exports.converter_pull !== 'function') {
    throw new Error('dsp-chain.wasm has no engine exports (rebuild with npm run build:wasm:dsp)');
  }
  return exports;
}
