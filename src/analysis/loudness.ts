// Loudness results of the track analysis and what they turn into: ReplayGain 2.0
// track / album gains for files without ReplayGain tags. The album value merges the
// tracks' gating-block histograms (the BS.1770 way to measure several files as one
// programme, as libebur128's ebur128_loudness_global_multiple does), so it is not an
// average of track loudnesses.

/** ReplayGain 2.0 reference loudness. */
export const REPLAYGAIN2_REFERENCE_LUFS = -18;
/** dsp_loudness.h DSP_PROGRAM_MIN_LUFS / DSP_PROGRAM_BIN_LU. */
export const PROGRAM_MIN_LUFS = -70;
export const PROGRAM_BIN_LU = 0.02;

export interface LoudnessSummary {
  /** BS.1770-4 gated integrated loudness; null when nothing passes the -70 LUFS gate. */
  integratedLufs: number | null;
  /** EBU Tech 3342 loudness range, LU. */
  rangeLu: number;
  /** Linear, 4x (2x at 96 kHz+) oversampled. */
  truePeak: number;
  /** Linear. */
  samplePeak: number;
}

/**
 * Gating blocks (400 ms, every 100 ms) that passed the absolute gate, binned by
 * loudness: bin `offset + i` covers `minLufs + (offset + i) * binLu`. Each bin keeps the
 * exact energy sum of its blocks, so merged means are exact.
 */
export interface LoudnessHistogram {
  binLu: number;
  minLufs: number;
  offset: number;
  counts: Uint32Array;
  energy: Float64Array;
}

export const energyToLufs = (energy: number): number => (energy > 0 ? 10 * Math.log10(energy) - 0.691 : -Infinity);
export const lufsToEnergy = (lufs: number): number => 10 ** ((lufs + 0.691) / 10);

/** Sum histograms of the same binning, trimmed to the non-empty span. */
export function mergeLoudnessHistograms(histograms: readonly LoudnessHistogram[]): LoudnessHistogram {
  const first = histograms[0];
  const binLu = first?.binLu ?? PROGRAM_BIN_LU * 5;
  const minLufs = first?.minLufs ?? PROGRAM_MIN_LUFS;
  let lo = Infinity;
  let hi = -Infinity;
  for (const h of histograms) {
    if (h.binLu !== binLu || h.minLufs !== minLufs) throw new Error('mergeLoudnessHistograms: different binning');
    for (let i = 0; i < h.counts.length; i++) {
      if (h.counts[i] === 0) continue;
      lo = Math.min(lo, h.offset + i);
      hi = Math.max(hi, h.offset + i);
    }
  }
  if (!(hi >= lo)) return { binLu, minLufs, offset: 0, counts: new Uint32Array(0), energy: new Float64Array(0) };
  const counts = new Uint32Array(hi - lo + 1);
  const energy = new Float64Array(hi - lo + 1);
  for (const h of histograms) {
    for (let i = 0; i < h.counts.length; i++) {
      const n = h.counts[i]!;
      if (n === 0) continue;
      counts[h.offset + i - lo]! += n;
      energy[h.offset + i - lo]! += h.energy[i]!;
    }
  }
  return { binLu, minLufs, offset: lo, counts, energy };
}

/**
 * BS.1770-4 gated loudness of a block histogram (the same gate as dsp_loudness.h:
 * exact means, a bin is in when its mean energy reaches the relative threshold).
 * Null when no block passed the absolute gate.
 */
export function integratedFromHistogram(h: LoudnessHistogram): number | null {
  let total = 0;
  let totalEnergy = 0;
  for (let i = 0; i < h.counts.length; i++) {
    total += h.counts[i]!;
    totalEnergy += h.energy[i]!;
  }
  if (total === 0) return null;
  const threshold = (totalEnergy / total) * 0.1;
  let n = 0;
  let energy = 0;
  for (let i = 0; i < h.counts.length; i++) {
    const count = h.counts[i]!;
    if (count === 0 || h.energy[i]! / count < threshold) continue;
    n += count;
    energy += h.energy[i]!;
  }
  return n > 0 ? energyToLufs(energy / n) : null;
}

/** ReplayGain 2.0 gain (dB) for a programme of this loudness. */
export function replayGain2Db(integratedLufs: number): number {
  return Math.round((REPLAYGAIN2_REFERENCE_LUFS - integratedLufs) * 100) / 100;
}

export interface DerivedReplayGain {
  gainDb: number;
  /** Linear true peak. */
  peak: number;
}

export function trackReplayGain(summary: LoudnessSummary | undefined): DerivedReplayGain | undefined {
  if (!summary || summary.integratedLufs === null) return undefined;
  return { gainDb: replayGain2Db(summary.integratedLufs), peak: summary.truePeak };
}

/** Album gain over every track's histogram; the peak is the loudest track's true peak. */
export function albumReplayGain(tracks: readonly { histogram: LoudnessHistogram; truePeak: number }[]): DerivedReplayGain | undefined {
  if (tracks.length === 0) return undefined;
  const lufs = integratedFromHistogram(mergeLoudnessHistograms(tracks.map((t) => t.histogram)));
  if (lufs === null) return undefined;
  return { gainDb: replayGain2Db(lufs), peak: Math.max(...tracks.map((t) => t.truePeak)) };
}

/** dBTP of a linear peak, for display. */
export function peakToDb(peak: number): number {
  return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
}

