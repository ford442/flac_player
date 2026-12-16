// Magnitude responses of the rack's filters, for the EQ curve in Settings and the AutoEQ
// check. The parametric EQ designs mirror dsp_biquad.h dsp_rbj_coeffs (RBJ cookbook, Q
// form for every type, the same clamps), so the drawn curve is what the worklet plays.

import {
  PEQ_MAX_GAIN_DB, PEQ_MAX_Q, PEQ_MIN_HZ, PEQ_MIN_Q, peqTypeHasGain, type PeqBand, type PeqBandType,
} from './rackPreset';

export interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

const IDENTITY: BiquadCoeffs = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };

/** dsp_rbj_coeffs: normalized by a0. */
export function rbjCoeffs(type: PeqBandType, freq: number, q: number, gainDb: number, sampleRate: number): BiquadCoeffs {
  if (!(sampleRate > 0) || !(freq > 0) || !Number.isFinite(freq)) return IDENTITY;
  const nyquist = sampleRate * 0.5;
  const f = Math.max(PEQ_MIN_HZ, Math.min(freq, nyquist * 0.999));
  const qq = Number.isFinite(q) ? Math.max(PEQ_MIN_Q, Math.min(PEQ_MAX_Q, q)) : Math.SQRT1_2;
  const g = Number.isFinite(gainDb) ? Math.max(-PEQ_MAX_GAIN_DB, Math.min(PEQ_MAX_GAIN_DB, gainDb)) : 0;
  const A = 10 ** (g / 40);
  const w0 = (2 * Math.PI * f) / sampleRate;
  const cw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * qq);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  switch (type) {
    case 'lowshelf': {
      const k = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) - (A - 1) * cw + k);
      b1 = 2 * A * ((A - 1) - (A + 1) * cw);
      b2 = A * ((A + 1) - (A - 1) * cw - k);
      a0 = (A + 1) + (A - 1) * cw + k;
      a1 = -2 * ((A - 1) + (A + 1) * cw);
      a2 = (A + 1) + (A - 1) * cw - k;
      break;
    }
    case 'highshelf': {
      const k = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) + (A - 1) * cw + k);
      b1 = -2 * A * ((A - 1) + (A + 1) * cw);
      b2 = A * ((A + 1) + (A - 1) * cw - k);
      a0 = (A + 1) - (A - 1) * cw + k;
      a1 = 2 * ((A - 1) - (A + 1) * cw);
      a2 = (A + 1) - (A - 1) * cw - k;
      break;
    }
    case 'lowpass':
      b0 = (1 - cw) / 2;
      b1 = 1 - cw;
      b2 = (1 - cw) / 2;
      a0 = 1 + alpha;
      a1 = -2 * cw;
      a2 = 1 - alpha;
      break;
    case 'highpass':
      b0 = (1 + cw) / 2;
      b1 = -(1 + cw);
      b2 = (1 + cw) / 2;
      a0 = 1 + alpha;
      a1 = -2 * cw;
      a2 = 1 - alpha;
      break;
    case 'notch':
      b0 = 1;
      b1 = -2 * cw;
      b2 = 1;
      a0 = 1 + alpha;
      a1 = -2 * cw;
      a2 = 1 - alpha;
      break;
    default:
      b0 = 1 + alpha * A;
      b1 = -2 * cw;
      b2 = 1 - alpha * A;
      a0 = 1 + alpha / A;
      a1 = -2 * cw;
      a2 = 1 - alpha / A;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/** |H(e^jw)| in dB of one biquad at `freq`. */
export function biquadMagnitudeDb(c: BiquadCoeffs, freq: number, sampleRate: number): number {
  const w = (2 * Math.PI * freq) / sampleRate;
  const c1 = Math.cos(w);
  const s1 = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  const nr = c.b0 + c.b1 * c1 + c.b2 * c2;
  const ni = -(c.b1 * s1 + c.b2 * s2);
  const dr = 1 + c.a1 * c1 + c.a2 * c2;
  const di = -(c.a1 * s1 + c.a2 * s2);
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}

/** True when the band changes the signal (dsp_rbj_active). */
export function peqBandActive(band: PeqBand): boolean {
  return band.enabled && (!peqTypeHasGain(band.type) || Math.abs(band.gainDb) > 1e-3);
}

/** The parametric EQ's response in dB at each frequency (bands only; add the pre-amp yourself). */
export function peqResponseDb(bands: readonly PeqBand[], freqs: ArrayLike<number>, sampleRate: number): Float64Array {
  const out = new Float64Array(freqs.length);
  for (const band of bands) {
    if (!peqBandActive(band)) continue;
    const c = rbjCoeffs(band.type, band.frequency, band.q, band.gainDb, sampleRate);
    for (let i = 0; i < freqs.length; i++) out[i]! += biquadMagnitudeDb(c, freqs[i]!, sampleRate);
  }
  return out;
}

/** `count` log-spaced frequencies from `lo` to `hi` Hz. */
export function logFrequencies(count: number, lo = 20, hi = 20_000): Float64Array {
  const out = new Float64Array(count);
  const ratio = Math.log(hi / lo);
  for (let i = 0; i < count; i++) out[i] = lo * Math.exp((ratio * i) / Math.max(1, count - 1));
  return out;
}
