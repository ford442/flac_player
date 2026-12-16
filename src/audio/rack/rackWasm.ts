// Typed view of the exports of public/dsp-chain.wasm the rack worker uses
// (src/dsp/dsp_wasm_entry.cpp): the chain with its rack (rack_*, process), the
// converters (converter_*, to resample impulse responses) and the program meter
// (program_*, to loudness-match A/B). Keep in sync with scripts/build-dsp-wasm.sh EXPORTS.

import type { DspRackWire } from '../worklets/dspChainMessages';

export interface RackWasmExports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  scratch_ptr(): number;
  scratch_floats(): number;

  set_replaygain(linear: number, limiterEnabled: number): void;
  request_reset(): void;
  process(numFloats: number, channels: number, sampleRate: number, volume: number): void;

  configure_rack(channels: number, sampleRate: number): number;
  rack_block_frames(): number;
  rack_latency_frames(): number;
  rack_active(): number;
  rack_set_module(position: number, module: number, enabled: number): void;
  rack_set_peq(count: number, preampDb: number): void;
  rack_set_peq_band(index: number, type: number, freq: number, q: number, gainDb: number, enabled: number): void;
  rack_set_crossfeed(cutHz: number, feedDb: number): void;
  rack_set_convolver(gainDb: number): void;
  rack_set_ab(bypass: number, trimDb: number): void;
  rack_commit(): void;
  rack_ir_stage(channels: number, frames: number): number;
  rack_ir_commit(): void;
  rack_ir_pending(): number;
  rack_ir_loaded(): number;
  rack_ir_max_frames(): number;

  converter_reset(slot: number, channels: number, inRate: number, outRate: number, preroll: number): number;
  converter_half_taps(slot: number): number;
  converter_space(slot: number): number;
  converter_write_ptr(slot: number): number;
  converter_commit(slot: number, frames: number): void;
  converter_end(slot: number): void;
  converter_pull(slot: number, maxFrames: number): number;

  program_reset(channels: number, sampleRate: number): void;
  program_push(numFloats: number): void;
  program_integrated(): number;
}

/** dsp_graph.h DSP_RACK_MODULES. */
const RACK_MODULES = 3;
/** dsp_peq.h DSP_PEQ_MAX_BANDS. */
const RACK_PEQ_MAX_BANDS = 16;

/** Instantiate synchronously (worker / tests): a compiled Module, or bytes compiled here. */
export function instantiateRackWasm(wasm: WebAssembly.Module | BufferSource): RackWasmExports {
  const module = wasm instanceof WebAssembly.Module ? wasm : new WebAssembly.Module(wasm);
  const exports = new WebAssembly.Instance(module, {}).exports as unknown as RackWasmExports;
  exports._initialize?.();
  if (typeof exports.configure_rack !== 'function' || typeof exports.program_push !== 'function') {
    throw new Error('dsp-chain.wasm has no rack exports (rebuild with npm run build:wasm:dsp)');
  }
  return exports;
}

/**
 * Write a whole preset and commit it (the worklet's applyRack in dspChainProcessor.js
 * does the same; that static module cannot import this one).
 */
export function writeRack(w: RackWasmExports, rack: DspRackWire): void {
  for (let position = 0; position < RACK_MODULES; position++) {
    const module = rack.order[position] ?? position;
    w.rack_set_module(position, module, rack.enabled[module] ? 1 : 0);
  }
  const count = Math.min(RACK_PEQ_MAX_BANDS, rack.peq.length);
  w.rack_set_peq(count, rack.peqPreampDb);
  for (let i = 0; i < count; i++) {
    const b = rack.peq[i]!;
    w.rack_set_peq_band(i, b.type, b.frequency, b.q, b.gainDb, b.enabled ? 1 : 0);
  }
  w.rack_set_crossfeed(rack.crossfeedHz, rack.crossfeedFeedDb);
  w.rack_set_convolver(rack.convolverGainDb);
  w.rack_set_ab(rack.ab ? 1 : 0, rack.abTrimDb);
  w.rack_commit();
}
