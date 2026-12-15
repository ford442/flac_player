// Scrubber waveform of a whole track, built while it decodes: min/max per hop of
// frames (all channels), reduced at the end to `bins` min/max pairs (gpu-chores'
// layout: [min0, max0, min1, max1, …]) and stored as signed bytes. Readers expand it
// and take the gpu-chores peak pyramid (`pyramidFromMinMax`) for narrower views.

import { DEFAULT_SCRUBBER_BINS } from '../gpu-chores/constants';
import { pyramidFromMinMax } from '../gpu-chores/reduce';

export const WAVEFORM_BINS = DEFAULT_SCRUBBER_BINS;
/** Hops per output bin when the length is known up front (finer when it is not). */
const HOPS_PER_BIN = 4;
const UNKNOWN_LENGTH_HOP = 1024;

export class WaveformCollector {
  private mins: Float32Array;
  private maxs: Float32Array;
  private hops = 0;
  /** Frames already folded into the hop being filled. */
  private inHop = 0;
  private curMin = Infinity;
  private curMax = -Infinity;
  readonly hopFrames: number;

  constructor(expectedFrames: number | null, private readonly bins = WAVEFORM_BINS) {
    this.hopFrames = expectedFrames && expectedFrames > 0
      ? Math.max(1, Math.floor(expectedFrames / (bins * HOPS_PER_BIN)))
      : UNKNOWN_LENGTH_HOP;
    const initial = expectedFrames && expectedFrames > 0 ? Math.ceil(expectedFrames / this.hopFrames) + 1 : 4096;
    this.mins = new Float32Array(initial);
    this.maxs = new Float32Array(initial);
  }

  /** Planar PCM, `frames` per channel. */
  push(channelData: readonly Float32Array[], frames: number): void {
    const hop = this.hopFrames;
    let i = 0;
    while (i < frames) {
      const n = Math.min(hop - this.inHop, frames - i);
      let lo = this.curMin;
      let hi = this.curMax;
      for (const ch of channelData) {
        for (let k = i; k < i + n; k++) {
          const s = ch[k]!;
          if (s < lo) lo = s;
          if (s > hi) hi = s;
        }
      }
      this.curMin = lo;
      this.curMax = hi;
      this.inHop += n;
      i += n;
      if (this.inHop === hop) this.closeHop();
    }
  }

  private closeHop(): void {
    if (this.hops === this.mins.length) {
      const grow = (a: Float32Array) => { const b = new Float32Array(a.length * 2); b.set(a); return b; };
      this.mins = grow(this.mins);
      this.maxs = grow(this.maxs);
    }
    this.mins[this.hops] = this.curMin;
    this.maxs[this.hops] = this.curMax;
    this.hops++;
    this.inHop = 0;
    this.curMin = Infinity;
    this.curMax = -Infinity;
  }

  /** `bins` min/max pairs over everything pushed (fewer bins for a very short track). */
  finish(): Float32Array {
    if (this.inHop > 0) this.closeHop();
    const hops = this.hops;
    const bins = Math.max(1, Math.min(this.bins, hops));
    const out = new Float32Array(bins * 2);
    if (hops === 0) return out;
    for (let b = 0; b < bins; b++) {
      const from = Math.floor((b * hops) / bins);
      const to = Math.max(from + 1, Math.floor(((b + 1) * hops) / bins));
      let lo = Infinity;
      let hi = -Infinity;
      for (let h = from; h < to; h++) {
        if (this.mins[h]! < lo) lo = this.mins[h]!;
        if (this.maxs[h]! > hi) hi = this.maxs[h]!;
      }
      out[b * 2] = Number.isFinite(lo) ? lo : 0;
      out[b * 2 + 1] = Number.isFinite(hi) ? hi : 0;
    }
    return out;
  }
}

/** Min/max pairs → signed bytes (full scale 127, clipped). */
export function quantizeWaveform(minmax: Float32Array): Int8Array {
  const out = new Int8Array(minmax.length);
  for (let i = 0; i < minmax.length; i++) {
    out[i] = Math.max(-127, Math.min(127, Math.round(minmax[i]! * 127)));
  }
  return out;
}

export function expandWaveform(stored: Int8Array): Float32Array {
  const out = new Float32Array(stored.length);
  for (let i = 0; i < stored.length; i++) out[i] = stored[i]! / 127;
  return out;
}

/** The pyramid level with the fewest bins that still has at least `minBins` (level 0 when none). */
export function waveformLevel(stored: Int8Array, minBins: number): Float32Array {
  const levels = pyramidFromMinMax(expandWaveform(stored));
  for (let i = levels.length - 1; i >= 0; i--) {
    if (levels[i]!.length / 2 >= minBins) return levels[i]!;
  }
  return levels[0]!;
}
