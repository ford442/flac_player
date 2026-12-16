// Loudness-matched A/B for the rack. Bypassing the rack ("B") plays the trim gain
// instead (dsp_graph.h `ab`, `abTrimDb`), so the comparison is not won by whichever
// side is louder. The trim is measured offline, in an instance of dsp-chain.wasm
// of its own (the rack worker): pink noise goes through a rack configured like the
// worklet's (same preset, impulse response, rate and channel count; limiter off, tone EQ
// flat), and the integrated loudness of both sides is read with the BS.1770-4 program
// meter of #295 (dsp_loudness.h DspLoudnessProgram, program_*).
//
//   trimDb = L(processed) - L(dry)
//
// The noise: two pink-noise generators (Paul Kellet's filter over a seeded LCG) as mid
// and side, side 6 dB down, so left and right correlate at 0.6 like typical music
// rather than not at all (crossfeed changes uncorrelated noise more than it changes music).
// Other channels of a wider graph stay silent, as stereo music does there. The first
// MATCH_WARMUP_S of output (module fade-ins, the IR's preparation and crossfade) are not
// measured.

import type { DspRackWire } from '../worklets/dspChainMessages';
import { RACK_MAX_TRIM_DB } from './rackPreset';
import type { PlanarIr } from './rackIr';
import { writeRack, type RackWasmExports } from './rackWasm';

export const MATCH_SECONDS = 6;
export const MATCH_WARMUP_S = 0.5;
/** The worklet's render quantum; the rack sees the same call sizes. */
const QUANTUM = 128;

export interface LoudnessMatchResult {
  /** Gain (dB) for the bypassed side; 0 when either side could not be measured. */
  trimDb: number;
  dryLufs: number | null;
  processedLufs: number | null;
}

/** Pink noise (Paul Kellet's refined filter) from a seeded LCG; deterministic. */
export function pinkNoise(frames: number, seed: number): Float32Array {
  const out = new Float32Array(frames);
  let s = seed >>> 0;
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < frames; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const white = s / 2 ** 31 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.05;
    b6 = white * 0.115926;
  }
  return out;
}

/** Interleaved test signal: mid ± side/2 in channels 0 and 1, silence in the rest. */
export function matchSignal(frames: number, channels: number): Float32Array {
  const mid = pinkNoise(frames, 0x5eed);
  const side = pinkNoise(frames, 0xc0ffee);
  const out = new Float32Array(frames * channels);
  for (let i = 0; i < frames; i++) {
    const m = mid[i]!;
    const s = 0.5 * side[i]!;
    if (channels === 1) out[i] = m;
    else {
      out[i * channels] = m + s;
      out[i * channels + 1] = m - s;
    }
  }
  return out;
}

const finiteOrNull = (v: number): number | null => (Number.isFinite(v) ? v : null);

/**
 * Measure the trim for `wire` (its A/B fields are ignored) on a rack of
 * `channels` × `sampleRate`, with `ir` (already at `sampleRate`) in the convolver.
 * Configures `w`'s rack; use an instance of its own.
 */
export function matchRackLoudness(
  w: RackWasmExports,
  wire: DspRackWire,
  ir: PlanarIr | null,
  channels: number,
  sampleRate: number,
  seconds = MATCH_SECONDS,
): LoudnessMatchResult {
  w.configure_rack(channels, sampleRate);
  w.set_replaygain(1, 0);
  writeRack(w, { ...wire, ab: false, abTrimDb: 0 });
  w.request_reset();
  const heap = () => new Float32Array(w.memory.buffer);
  const scratch = w.scratch_ptr() >> 2;
  if (ir) {
    const ptr = w.rack_ir_stage(ir.channels, ir.frames);
    if (ptr) {
      heap().set(ir.data.subarray(0, ir.channels * ir.frames), ptr >> 2);
      w.rack_ir_commit();
      // The audio thread prepares it a few partitions per block; run silence until it is in.
      heap().fill(0, scratch, scratch + QUANTUM * channels);
      for (let guard = 0; w.rack_ir_pending() && guard < 100_000; guard++) {
        w.process(QUANTUM * channels, channels, sampleRate, 1);
      }
      w.request_reset();
    }
  }

  const frames = Math.round(seconds * sampleRate);
  const warmup = Math.min(frames, Math.round(MATCH_WARMUP_S * sampleRate));
  const signal = matchSignal(frames, channels);

  const measure = (processed: boolean): number | null => {
    w.program_reset(channels, sampleRate);
    for (let start = 0; start < frames; start += QUANTUM) {
      const n = Math.min(QUANTUM, frames - start) * channels;
      const mem = heap();
      mem.set(signal.subarray(start * channels, start * channels + n), scratch);
      if (processed) w.process(n, channels, sampleRate, 1);
      if (start >= warmup) w.program_push(n);
    }
    return finiteOrNull(w.program_integrated());
  };

  const dryLufs = measure(false);
  const processedLufs = measure(true);
  const trimDb = dryLufs !== null && processedLufs !== null
    ? Math.max(-RACK_MAX_TRIM_DB, Math.min(RACK_MAX_TRIM_DB, processedLufs - dryLufs))
    : 0;
  return { trimDb, dryLufs, processedLufs };
}
