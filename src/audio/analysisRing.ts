/**
 * Analysis ring — one shared-memory tap of the post-DSP PCM the user hears,
 * read by every analysis consumer (gpu-chores `fft_spectrum`, the dsp_fft.h
 * WASM golden, and later projectM / the ShaderGUI spectrum) without a
 * postMessage hop and without any analysis work on the audio thread.
 *
 * Header layout (8 × u32), mirrored by the writer in dspChainProcessor.js:
 *   [0] writePos    floats written since the last reset (wraps at 2^32)
 *   [1] generation  bumped on reset / format change; readers resync
 *   [2] capacity    floats, power of two
 *   [3] channels    interleave
 *   [4] sampleRate  Hz
 *   [5..7]          reserved
 *
 * Writer: the `dsp-chain` AudioWorklet (dspChainProcessor.js, into a
 * SharedArrayBuffer from {@link createAnalysisRingBuffer}). Every output's PCM
 * passes through it, so one ring carries what the user hears (meters and the
 * projectM feed read it). The ring is broadcast: readers never
 * consume, they snapshot the newest frames ({@link AnalysisRingReader.readLatest})
 * or follow a cursor ({@link AnalysisRingReader.readSince}, for meters that must
 * see every frame), and detect torn copies by re-checking writePos / generation
 * afterwards. Writers copy data before publishing writePos, at most
 * {@link analysisRingBlock} floats at a time, so readers stay that far behind
 * the published position.
 */

export const ANALYSIS_RING_HEADER_WORDS = 8;
export const ANALYSIS_RING_HEADER_BYTES = ANALYSIS_RING_HEADER_WORDS * 4;
/** Ring size: 512 KiB of f32. */
export const ANALYSIS_RING_CAPACITY = 1 << 17;
/** Most floats a writer appends before publishing writePos. */
export const ANALYSIS_RING_MAX_BLOCK = 8192;

export const ANALYSIS_RING_WRITE_POS = 0;
export const ANALYSIS_RING_GENERATION = 1;
export const ANALYSIS_RING_CAPACITY_WORD = 2;
export const ANALYSIS_RING_CHANNELS = 3;
export const ANALYSIS_RING_SAMPLE_RATE = 4;

/** Copies that race a writer lapping the window are retried this many times, then dropped. */
const READ_ATTEMPTS = 3;

/** Unpublished-write margin for a ring of `capacity` floats. */
export function analysisRingBlock(capacity: number): number {
  return Math.max(1, Math.min(ANALYSIS_RING_MAX_BLOCK, capacity >>> 1));
}

export interface AnalysisSnapshot {
  /** Interleaved PCM, `frames * channels` floats, oldest first. */
  pcm: Float32Array;
  frames: number;
  channels: number;
  sampleRate: number;
  generation: number;
}

/** Where a {@link AnalysisRingReader.readSince} reader stopped. */
export interface AnalysisRingCursor {
  writePos: number;
  generation: number;
}

export interface AnalysisRead extends AnalysisSnapshot {
  /** Pass to the next readSince() call. */
  next: AnalysisRingCursor;
  /**
   * Frames between the cursor and this read were lost (the writer lapped the
   * reader, or reset / changed format): restart any running measurement.
   */
  gap: boolean;
}

export class AnalysisRingReader {
  private readonly header: Uint32Array;
  private readonly data: Float32Array;

  /**
   * `buffer` is the writer's SharedArrayBuffer (from createAnalysisRingBuffer).
   * Shared memory never detaches, so the views stay valid.
   */
  constructor(buffer: ArrayBufferLike, headerOffset: number, dataOffset: number) {
    this.header = new Uint32Array(buffer, headerOffset, ANALYSIS_RING_HEADER_WORDS);
    const capacity = this.header[ANALYSIS_RING_CAPACITY_WORD];
    this.data = new Float32Array(buffer, dataOffset, capacity);
  }

  get capacity(): number {
    return this.data.length;
  }

  get channels(): number {
    return Atomics.load(this.header, ANALYSIS_RING_CHANNELS);
  }

  get sampleRate(): number {
    return Atomics.load(this.header, ANALYSIS_RING_SAMPLE_RATE);
  }

  get generation(): number {
    return Atomics.load(this.header, ANALYSIS_RING_GENERATION);
  }

  /**
   * The newest `frames` frames (fewer right after a reset; null when empty or
   * when every attempt raced the writer). Pass `out` to reuse a buffer; the
   * snapshot's `pcm` is a subarray of it.
   */
  readLatest(frames: number, out?: Float32Array): AnalysisSnapshot | null {
    const capacity = this.data.length;
    if (capacity === 0 || !(frames > 0)) return null;
    // Floats behind writePos that no in-flight (unpublished) write can reach.
    const safe = capacity - analysisRingBlock(capacity);
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      const generation = Atomics.load(this.header, ANALYSIS_RING_GENERATION);
      const writePos = Atomics.load(this.header, ANALYSIS_RING_WRITE_POS);
      const channels = Atomics.load(this.header, ANALYSIS_RING_CHANNELS);
      const sampleRate = Atomics.load(this.header, ANALYSIS_RING_SAMPLE_RATE);
      if (channels === 0) return null;

      // Whole frames only. writePos counts floats since the last reset (tracks
      // reset it), so the 2^32 wrap never splits a frame in practice.
      const end = writePos - (writePos % channels);
      const maxFrames = Math.floor(safe / channels);
      const take = Math.min(Math.floor(frames), maxFrames, end / channels);
      if (take <= 0) return null;
      const count = take * channels;
      const target = out && out.length >= count ? out : new Float32Array(count);

      const start = (end - count) >>> 0;
      const idx = start & (capacity - 1);
      const first = Math.min(count, capacity - idx);
      target.set(this.data.subarray(idx, idx + first), 0);
      if (count > first) target.set(this.data.subarray(0, count - first), first);

      // Torn if the writer reset, or (counting its unpublished block) reached
      // into [start, start + count) mid-copy.
      if (Atomics.load(this.header, ANALYSIS_RING_GENERATION) !== generation) continue;
      const after = Atomics.load(this.header, ANALYSIS_RING_WRITE_POS);
      if (((after - start) >>> 0) > safe) continue;

      return { pcm: target.subarray(0, count), frames: take, channels, sampleRate, generation };
    }
    return null;
  }

  /**
   * Every whole frame written since `cursor` (null: the backlog still in the
   * ring), oldest first. `gap` is set when frames were lost in between; the read
   * then starts at the oldest safe frame. `out` is reused when it holds the
   * result. Null before the writer published a format, or when every attempt was torn.
   */
  readSince(cursor: AnalysisRingCursor | null, out?: Float32Array): AnalysisRead | null {
    const capacity = this.data.length;
    if (capacity === 0) return null;
    const safe = capacity - analysisRingBlock(capacity);
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      const generation = Atomics.load(this.header, ANALYSIS_RING_GENERATION);
      const writePos = Atomics.load(this.header, ANALYSIS_RING_WRITE_POS);
      const channels = Atomics.load(this.header, ANALYSIS_RING_CHANNELS);
      const sampleRate = Atomics.load(this.header, ANALYSIS_RING_SAMPLE_RATE);
      if (channels === 0) return null;

      const end = writePos - (writePos % channels);
      const maxBacklog = Math.min(end, safe - (safe % channels));
      let start: number;
      let gap = false;
      if (!cursor) {
        start = end - maxBacklog;
      } else if (cursor.generation !== generation) {
        start = end - maxBacklog;
        gap = true;
      } else {
        const pending = (end - cursor.writePos) >>> 0;
        if (pending > maxBacklog) {
          start = end - maxBacklog;
          gap = true;
        } else {
          start = cursor.writePos;
        }
      }
      const count = (end - start) >>> 0;
      const target = out && out.length >= count ? out : new Float32Array(count);
      if (count > 0) {
        const idx = start & (capacity - 1);
        const first = Math.min(count, capacity - idx);
        target.set(this.data.subarray(idx, idx + first), 0);
        if (count > first) target.set(this.data.subarray(0, count - first), first);
      }

      if (Atomics.load(this.header, ANALYSIS_RING_GENERATION) !== generation) continue;
      const after = Atomics.load(this.header, ANALYSIS_RING_WRITE_POS);
      if (count > 0 && ((after - start) >>> 0) > safe) continue;

      return {
        pcm: target.subarray(0, count),
        frames: count / channels,
        channels,
        sampleRate,
        generation,
        next: { writePos: end >>> 0, generation },
        gap,
      };
    }
    return null;
  }
}

/**
 * A SharedArrayBuffer holding a ring for a JS writer (header at 0, data after
 * it), or null when the page is not cross-origin isolated.
 */
export function createAnalysisRingBuffer(capacity = ANALYSIS_RING_CAPACITY): SharedArrayBuffer | null {
  if (typeof SharedArrayBuffer === 'undefined') return null;
  if (typeof crossOriginIsolated !== 'undefined' && !crossOriginIsolated) return null;
  if (capacity <= 0 || (capacity & (capacity - 1)) !== 0) {
    throw new RangeError(`analysis ring capacity must be a power of two, got ${capacity}`);
  }
  const buffer = new SharedArrayBuffer(ANALYSIS_RING_HEADER_BYTES + capacity * 4);
  new Uint32Array(buffer, 0, ANALYSIS_RING_HEADER_WORDS)[ANALYSIS_RING_CAPACITY_WORD] = capacity;
  return buffer;
}

/** Reader over a buffer from {@link createAnalysisRingBuffer}. */
export function readerForRingBuffer(buffer: SharedArrayBuffer): AnalysisRingReader {
  return new AnalysisRingReader(buffer, 0, ANALYSIS_RING_HEADER_BYTES);
}

/** Which writer a tap comes from (shown in the ShaderGUI readout). */
export type AnalysisTapSource = 'dsp-chain';

const taps = new Map<AnalysisTapSource, AnalysisRingReader>();

/** Publish (or clear with null) the ring a backend writes. */
export function setAnalysisTap(source: AnalysisTapSource, reader: AnalysisRingReader | null): void {
  if (reader) taps.set(source, reader);
  else taps.delete(source);
}

/** The ring carrying what the user hears: the dsp-chain worklet's output. */
export function getAnalysisTap(): { source: AnalysisTapSource; reader: AnalysisRingReader } | null {
  const dsp = taps.get('dsp-chain');
  if (dsp) return { source: 'dsp-chain', reader: dsp };
  return null;
}
