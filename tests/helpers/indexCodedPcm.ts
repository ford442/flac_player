/**
 * Decode the sample index embedded by scripts/make-seek-fixtures.mjs:
 *   ch0 = (n mod 4096) × 16 − 32768     ch1 = (floor(n / 4096) mod 1024) × 64 − 32768
 * (16-bit PCM, decoded to float as int / 32768).
 */
export function sampleIndexAt(left: number, right: number): number {
  const lo = Math.round((left * 32768 + 32768) / 16);
  const hi = Math.round((right * 32768 + 32768) / 64);
  return (hi * 4096 + lo) | 0;
}

/** Index of interleaved stereo frame `frame` in `pcm`. */
export function frameIndex(pcm: Float32Array, frame = 0): number {
  return sampleIndexAt(pcm[frame * 2], pcm[frame * 2 + 1]);
}

/** First frame (≥ `from`) whose index is not previous + 1, or -1 when contiguous. */
export function firstDiscontinuity(indices: ArrayLike<number>, from = 1): number {
  for (let i = Math.max(1, from); i < indices.length; i++) {
    if (indices[i] !== indices[i - 1] + 1) return i;
  }
  return -1;
}

/** The int16 pair scripts/make-seek-fixtures.mjs writes for sample index `n`. */
export function indexCodedFrame(n: number): [number, number] {
  return [(n % 4096) * 16 - 32768, (Math.floor(n / 4096) % 1024) * 64 - 32768];
}

/**
 * Decoders turn int16 into float by 1/32768 (decodeAudioData's negatives) or 1/32767 (its
 * positives; @wasm-audio-decoders/flac throughout). Near full scale the two land within a
 * float32 ulp of each other one integer apart, so a value is matched against both scales
 * and only grid points of the fixture's code count (multiples of 16 on the left, 64 on the
 * right): unmodified decoded PCM sits within float32 rounding of one; resampled or mixed
 * PCM misses by far more.
 */
const DECODER_SCALES = [32768, 32767];
const EXACT_EPSILON = 1.2e-7;

function gridInt16(x: number, step: number): number | null {
  for (const scale of DECODER_SCALES) {
    const near = Math.round(x * scale);
    for (let v = near - 1; v <= near + 1; v++) {
      if (v < -32768 || v > 32767 || (v + 32768) % step !== 0) continue;
      if (Math.abs(v / scale - x) <= EXACT_EPSILON) return v;
    }
  }
  return null;
}

/**
 * The index a frame carries when it is unmodified fixture PCM; -1 for digital silence,
 * -2 for anything else (resampled, mixed in a crossfade, scaled).
 */
export function exactIndexAt(left: number, right: number): number {
  if (left === 0 && right === 0) return -1;
  const l = gridInt16(left, 16);
  const r = gridInt16(right, 64);
  if (l === null || r === null) return -2;
  return ((r + 32768) / 64) * 4096 + (l + 32768) / 16;
}
