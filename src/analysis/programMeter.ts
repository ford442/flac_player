// Whole-file loudness of decoded PCM: gated integrated loudness (BS.1770-4), loudness
// range (EBU Tech 3342), sample and true peak, measured by src/engine/dsp_loudness.h
// (DspLoudnessProgram) in an instance of public/dsp-chain.wasm owned by the track
// analysis worker. Same blocks, gates and interpolator as libebur128 1.2.6; see the
// header for how the fixed-size histograms stay exact.

import {
  mergeLoudnessHistograms, PROGRAM_BIN_LU, PROGRAM_MIN_LUFS, type LoudnessHistogram, type LoudnessSummary,
} from './loudness';

/** The program_* exports of dsp-chain.wasm (src/dsp/dsp_wasm_entry.cpp). */
export interface ProgramWasmExports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  scratch_ptr(): number;
  scratch_floats(): number;
  program_reset(channels: number, sampleRate: number): void;
  program_push(numFloats: number): void;
  program_integrated(): number;
  program_range(): number;
  program_true_peak(): number;
  program_sample_peak(): number;
  program_bins(): number;
  program_block_counts_ptr(): number;
  program_block_energy_ptr(): number;
}

/** Instantiate synchronously from a compiled module or its bytes (worker / tests). */
export function instantiateProgramWasm(wasm: WebAssembly.Module | BufferSource): ProgramWasmExports {
  const module = wasm instanceof WebAssembly.Module ? wasm : new WebAssembly.Module(wasm);
  const exports = new WebAssembly.Instance(module, {}).exports as unknown as ProgramWasmExports;
  exports._initialize?.();
  if (typeof exports.program_push !== 'function') {
    throw new Error('dsp-chain.wasm has no program_* exports (rebuild with npm run build:wasm:dsp)');
  }
  return exports;
}

/** Histogram bins merged into one stored bin (0.02 LU → 0.1 LU). */
const STORED_BIN_FACTOR = 5;

export class ProgramMeter {
  private channels = 0;
  private scratch: Float32Array;

  constructor(private readonly wasm: ProgramWasmExports) {
    this.scratch = new Float32Array(wasm.memory.buffer, wasm.scratch_ptr(), wasm.scratch_floats());
  }

  reset(channels: number, sampleRate: number): void {
    this.channels = channels;
    this.wasm.program_reset(channels, sampleRate);
  }

  /** Planar PCM (one array per channel, `frames` each). */
  pushPlanar(channelData: readonly Float32Array[], frames: number): void {
    const channels = this.channels;
    if (channels <= 0 || frames <= 0) return;
    if (this.scratch.buffer !== this.wasm.memory.buffer) {
      this.scratch = new Float32Array(this.wasm.memory.buffer, this.wasm.scratch_ptr(), this.wasm.scratch_floats());
    }
    const scratch = this.scratch;
    const step = Math.floor(scratch.length / channels);
    for (let start = 0; start < frames; start += step) {
      const n = Math.min(step, frames - start);
      for (let c = 0; c < channels; c++) {
        const src = channelData[c]!;
        for (let i = 0, o = c; i < n; i++, o += channels) scratch[o] = src[start + i]!;
      }
      this.wasm.program_push(n * channels);
    }
  }

  summary(): LoudnessSummary {
    const integrated = this.wasm.program_integrated();
    return {
      integratedLufs: Number.isFinite(integrated) ? integrated : null,
      rangeLu: this.wasm.program_range(),
      truePeak: this.wasm.program_true_peak(),
      samplePeak: this.wasm.program_sample_peak(),
    };
  }

  /** The gating-block histogram at 0.1 LU, trimmed to its non-empty span (album loudness). */
  histogram(): LoudnessHistogram {
    const bins = this.wasm.program_bins();
    const buffer = this.wasm.memory.buffer;
    const counts = new Uint32Array(buffer, this.wasm.program_block_counts_ptr(), bins);
    const energy = new Float64Array(buffer, this.wasm.program_block_energy_ptr(), bins);
    const out = bins / STORED_BIN_FACTOR;
    const c = new Uint32Array(out);
    const e = new Float64Array(out);
    for (let b = 0; b < bins; b++) {
      const k = Math.floor(b / STORED_BIN_FACTOR);
      c[k]! += counts[b]!;
      e[k]! += energy[b]!;
    }
    return mergeLoudnessHistograms([{ binLu: PROGRAM_BIN_LU * STORED_BIN_FACTOR, minLufs: PROGRAM_MIN_LUFS, offset: 0, counts: c, energy: e }]);
  }
}
