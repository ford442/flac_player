// Impulse responses for the rack's convolver (src/engine/dsp_convolver.h): WAV import,
// and preparation for the context rate and the convolver's capacity. Runs in the rack
// worker (src/workers/rackWorker.ts), or inline where workers are missing.
//
//   import   WAV (PCM 8/16/24/32-bit, float 32/64, WAVE_FORMAT_EXTENSIBLE, RF64) →
//            planar f32 at the file's rate, ≤ IR_MAX_CHANNELS, ≤ IR_MAX_STORED_FRAMES
//   prepare  resample to the context rate with the engine's sinc converter (dsp_sinc.h,
//            converter_*), scaled by inRate / outRate so the response keeps its level
//            (and with the interpolator's pre-ringing kept, see resampleIr),
//            then fit the worklet: channels (1, or up to the graph's; channel c of the
//            graph plays IR channel c mod irChannels) and length (the convolver's
//            maxIrFrames; a longer IR is cut with a short fade-out)

import { WavStreamDecoder } from '../../analysis/wavStream';
import type { RackWasmExports } from './rackWasm';

/** Planar f32: channel c is data[c·frames, (c+1)·frames). */
export interface PlanarIr {
  sampleRate: number;
  channels: number;
  frames: number;
  data: Float32Array;
}

export const IR_MAX_CHANNELS = 8;
/** Longest IR kept at import (about 11 s at 48 kHz); the convolver holds far less. */
export const IR_MAX_STORED_FRAMES = 1 << 19;
/** Fade-out over the end of an IR cut to fit (at most this long, at most 1/8 of the IR). */
export const IR_TRUNCATE_FADE_S = 0.01;

export interface DecodedIr extends PlanarIr {
  /** Frames past IR_MAX_STORED_FRAMES that were dropped. */
  truncatedFrames: number;
}

/** A WAV file → planar IR at its own rate. Throws on anything else. */
export function decodeIrWav(bytes: Uint8Array): DecodedIr {
  const decoder = new WavStreamDecoder();
  const chunk = decoder.push(bytes);
  const format = decoder.format;
  if (!format) throw new Error('Not a complete WAVE file');
  if (format.channels > IR_MAX_CHANNELS) throw new Error(`Impulse responses have at most ${IR_MAX_CHANNELS} channels (this one has ${format.channels})`);
  const total = chunk?.frames ?? 0;
  if (total === 0) throw new Error('The WAVE file holds no samples');
  const frames = Math.min(total, IR_MAX_STORED_FRAMES);
  const data = new Float32Array(format.channels * frames);
  chunk!.channelData.forEach((ch, c) => data.set(ch.subarray(0, frames), c * frames));
  return { sampleRate: format.sampleRate, channels: format.channels, frames, data, truncatedFrames: total - frames };
}

/** Channel `c` of a planar IR (a view). */
export function irChannel(ir: PlanarIr, c: number): Float32Array {
  return ir.data.subarray(c * ir.frames, (c + 1) * ir.frames);
}

/**
 * Resample with the dsp-chain sinc converter (slot 0 of `w`), scaled by in / out so a
 * filter keeps its frequency response. The interpolator's reach (converter_half_taps
 * input frames, under 1 ms) of silence goes in first, so the band-limited IR keeps the
 * pre-ringing ahead of its first tap: without it a minimum-phase IR loses ~0.1 dB across
 * the band; with it the magnitude response is kept to < 0.001 dB, for that much delay.
 */
export function resampleIr(w: RackWasmExports, ir: PlanarIr, outRate: number): PlanarIr {
  if (ir.sampleRate === outRate) return ir;
  const ch = ir.channels;
  w.converter_reset(0, ch, ir.sampleRate, outRate, 0);
  const lead = Math.max(0, w.converter_half_taps(0));
  const inFrames = lead + ir.frames;
  const outFrames = Math.ceil((inFrames * outRate) / ir.sampleRate);
  const out = new Float32Array(ch * outFrames);
  const scale = ir.sampleRate / outRate;
  const heap = new Float32Array(w.memory.buffer); // fixed memory: never detaches
  let fed = 0;
  let produced = 0;
  const pull = () => {
    for (;;) {
      const n = w.converter_pull(0, 4096);
      if (n <= 0) return;
      const at = w.scratch_ptr() >> 2;
      const take = Math.min(n, outFrames - produced);
      for (let i = 0; i < take; i++) {
        for (let c = 0; c < ch; c++) out[c * outFrames + produced + i] = heap[at + i * ch + c]! * scale;
      }
      produced += take;
    }
  };
  while (fed < inFrames) {
    const space = w.converter_space(0);
    if (space > 0) {
      const n = Math.min(space, inFrames - fed);
      const at = w.converter_write_ptr(0) >> 2;
      for (let i = 0; i < n; i++) {
        const src = fed + i - lead;
        for (let c = 0; c < ch; c++) heap[at + i * ch + c] = src >= 0 ? ir.data[c * ir.frames + src]! : 0;
      }
      w.converter_commit(0, n);
      fed += n;
    }
    pull();
  }
  w.converter_end(0);
  pull();
  return { sampleRate: outRate, channels: ch, frames: outFrames, data: out };
}

export interface FittedIr extends PlanarIr {
  /** The IR was longer than the convolver holds and was cut (with a fade-out). */
  truncated: boolean;
}

/**
 * Fit the worklet: at most `maxChannels` channels (1 stays 1), at most `maxFrames`
 * frames (cut with a fade-out over IR_TRUNCATE_FADE_S, at most 1/8 of what is kept).
 */
export function fitIr(ir: PlanarIr, maxChannels: number, maxFrames: number): FittedIr {
  const channels = Math.max(1, Math.min(ir.channels, maxChannels));
  const frames = Math.max(1, Math.min(ir.frames, maxFrames));
  const truncated = frames < ir.frames;
  const data = new Float32Array(channels * frames);
  for (let c = 0; c < channels; c++) data.set(irChannel(ir, c).subarray(0, frames), c * frames);
  if (truncated) {
    const fade = Math.max(1, Math.min(Math.floor(frames / 8), Math.round(IR_TRUNCATE_FADE_S * ir.sampleRate)));
    for (let c = 0; c < channels; c++) {
      const base = c * frames + frames - fade;
      for (let i = 0; i < fade; i++) data[base + i]! *= 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fade));
    }
  }
  return { sampleRate: ir.sampleRate, channels, frames, data, truncated };
}

/** Resample to `outRate` and fit the worklet's capacity (only the frames that can be kept are resampled). */
export function prepareIr(w: RackWasmExports, ir: PlanarIr, outRate: number, maxChannels: number, maxFrames: number): FittedIr {
  const channels = Math.max(1, Math.min(ir.channels, maxChannels));
  // Input frames that cover maxFrames output frames, plus the converter's reach.
  const keepIn = Math.min(ir.frames, Math.ceil((maxFrames * ir.sampleRate) / outRate) + 256);
  const trimmed = keepIn < ir.frames || channels < ir.channels;
  let source: PlanarIr = ir;
  if (trimmed) {
    const data = new Float32Array(channels * keepIn);
    for (let c = 0; c < channels; c++) data.set(irChannel(ir, c).subarray(0, keepIn), c * keepIn);
    source = { sampleRate: ir.sampleRate, channels, frames: keepIn, data };
  }
  const fitted = fitIr(resampleIr(w, source, outRate), maxChannels, maxFrames);
  return { ...fitted, truncated: fitted.truncated || keepIn < ir.frames };
}
