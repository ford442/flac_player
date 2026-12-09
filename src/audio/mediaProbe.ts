// One ranged head read per URL, shared by everything that needs to know about a file
// before (or while) it plays: the engine, the context rebuild policy, the
// Settings readout, ReplayGain, the metadata overlay and gapless preload.
//
//   probeMedia({ url, size? }) ──► GET Range: bytes=0-131071 ──► MediaProbe
//        │                          (+ one HEAD, only when a 206 hides its
//        │                           Content-Range and the catalog has no size)
//        ├─ memoized per URL (bounded, expires), in-flight requests shared
//        ├─ a caller that aborts only cancels the request when nobody else waits
//        └─ readProbeMetadata(probe): tags + ReplayGain parsed from the same bytes
//
// The head bytes stay on the probe, so a consumer that reads the first 128 KiB
// again (FLAC STREAMINFO for a seek, the tag window of the metadata overlay) is
// served from memory instead of issuing another request.

import { abortError } from '../utils/abort';
import { parseAudioHeaderBytes } from '../utils/audioHeader';
import { canonicalStorageKey } from '../utils/audioUtils';
import { createHeadReader, fetchRangeBytes, probeRemoteAudio } from '../utils/rangeFetch';
import type { TrackMetadata } from '../utils/trackMetadata';
import { id3v2Length, readFlacHeader, type FlacStreamHeader } from './flacSeek';

/** Bytes read from the start of the file: STREAMINFO, tags, small ID3/RIFF headers. */
export const PROBE_HEAD_BYTES = 128 * 1024;
/** Probes kept (each holds its head). */
export const PROBE_CACHE_MAX = 48;
/** A probe older than this is re-read (the file behind a URL can be replaced). */
export const PROBE_TTL_MS = 10 * 60 * 1000;

export type MediaContainer = 'flac' | 'wav' | 'mp3' | 'ogg' | 'mp4' | 'unknown';

export interface ProbeSource {
  url: string;
  /** Size in bytes from the catalog row: saves the HEAD a host without exposed `Content-Range` needs. */
  size?: number | null;
}

export interface MediaProbe {
  url: string;
  /** Bytes in the file; null when neither `Content-Range`, `Content-Length` nor the catalog gave it. */
  size: number | null;
  /**
   * A Range GET was answered `206`. Read from the status, which a cross-origin page can see
   * even when the host does not expose `Accept-Ranges` / `Content-Range`.
   */
  ranged: boolean;
  /** Ranged reads can address any byte: `ranged` and the size is known. */
  seekable: boolean;
  contentType: string | null;
  container: MediaContainer;
  sampleRate: number | null;
  channels: number | null;
  bitDepth: number | null;
  /** Seconds, from the FLAC STREAMINFO / WAV header; null for other containers or an unknown length. */
  duration: number | null;
  /** STREAMINFO + SEEKTABLE, for FLAC. */
  flacHeader: FlacStreamHeader | null;
  /** The file's first bytes (≤ {@link PROBE_HEAD_BYTES}); the whole file when `headIsWholeFile`. */
  head: Uint8Array;
  headIsWholeFile: boolean;
}

// ---------------------------------------------------------------------------
// Shared, abort-aware tasks
// ---------------------------------------------------------------------------

/**
 * One piece of work many callers wait on. Each caller can stop waiting with its own
 * signal; the work itself is cancelled only when the last waiter has left.
 */
class SharedTask<T> {
  readonly at = Date.now();
  settled = false;
  private readonly controller = new AbortController();
  private waiters = 0;
  private readonly promise: Promise<T>;

  constructor(run: (signal: AbortSignal) => Promise<T>, private readonly onAbandon: () => void) {
    this.promise = run(this.controller.signal).then(
      (value) => { this.settled = true; return value; },
      (err: unknown) => { this.settled = true; throw err; },
    );
    this.promise.catch(() => { /* surfaced to each waiter */ });
  }

  join(signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError());
    this.waiters++;
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      this.waiters--;
      if (this.waiters === 0 && !this.settled) {
        this.controller.abort();
        this.onAbandon();
      }
    };
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => { leave(); reject(abortError()); };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.promise.then(
        (value) => { signal?.removeEventListener('abort', onAbort); leave(); resolve(value); },
        // The shared probe's own rejection reason passes through untouched.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        (err: unknown) => { signal?.removeEventListener('abort', onAbort); leave(); reject(err); },
      );
    });
  }
}

const tasks = new Map<string, SharedTask<MediaProbe>>();
const metadataTasks = new WeakMap<MediaProbe, SharedTask<TrackMetadata | null>>();

/** Forget every memoized probe (tests; a user-initiated library refresh). */
export function resetMediaProbeCache(): void {
  tasks.clear();
}

function evictOverflow(): void {
  while (tasks.size > PROBE_CACHE_MAX) {
    const oldest = tasks.keys().next().value;
    if (oldest === undefined) return;
    tasks.delete(oldest);
  }
}

// ---------------------------------------------------------------------------
// Probing
// ---------------------------------------------------------------------------

function ascii(bytes: Uint8Array, at: number, length: number): string {
  let out = '';
  for (let i = at; i < at + length && i < bytes.length; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

export function detectContainer(head: Uint8Array): MediaContainer {
  const id3 = ascii(head, 0, 3) === 'ID3';
  if (ascii(head, id3 ? id3v2Length(head) : 0, 4) === 'fLaC') return 'flac';
  if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WAVE') return 'wav';
  if (ascii(head, 0, 4) === 'OggS') return 'ogg';
  if (ascii(head, 4, 4) === 'ftyp') return 'mp4';
  if (id3 || (head.length > 1 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0)) return 'mp3';
  return 'unknown';
}

async function runProbe(source: ProbeSource, signal: AbortSignal): Promise<MediaProbe> {
  const { url } = source;
  const head = await fetchRangeBytes(url, 0, PROBE_HEAD_BYTES, signal);

  // Content-Range when the host exposes it, else the catalog's size, else a HEAD's
  // Content-Length (the one size header a cross-origin page can always read).
  let size = head.total ?? source.size ?? null;
  if (size === null && head.ranged) {
    try {
      size = (await probeRemoteAudio(url, signal)).contentLength;
    } catch (err) {
      if (signal.aborted) throw err; // otherwise: no HEAD size, the probe is still usable
    }
  }

  const bytes = head.bytes;
  const container = detectContainer(bytes);
  const headIsWholeFile = size !== null ? bytes.length >= size : bytes.length < PROBE_HEAD_BYTES && !head.ranged;

  let flacHeader: FlacStreamHeader | null = null;
  let sampleRate: number | null = null;
  let channels: number | null = null;
  let bitDepth: number | null = null;
  let duration: number | null = null;

  if (container === 'flac') {
    try {
      flacHeader = await readFlacHeader(createHeadReader(bytes, size), signal);
    } catch (err) {
      if (signal.aborted) throw err;
    }
    const info = flacHeader?.streamInfo;
    if (info) {
      sampleRate = info.sampleRate;
      channels = info.channels;
      bitDepth = info.bitsPerSample;
      if (info.totalSamples > 0 && info.sampleRate > 0) duration = info.totalSamples / info.sampleRate;
    }
  } else if (container === 'wav') {
    const parsed = parseAudioHeaderBytes(bytes);
    if (parsed) {
      sampleRate = parsed.sampleRate;
      channels = parsed.channels;
      bitDepth = parsed.bitsPerSample ?? null;
      duration = parsed.durationSeconds > 0 ? parsed.durationSeconds : null;
    }
  }

  return {
    url,
    size,
    ranged: head.ranged,
    seekable: head.ranged && size !== null,
    contentType: head.contentType,
    container,
    sampleRate,
    channels,
    bitDepth,
    duration,
    flacHeader,
    head: bytes,
    headIsWholeFile,
  };
}

/**
 * Everything one ranged head read says about `source.url`. Memoized per URL with
 * in-flight requests shared; `signal` only ends this caller's wait (the request is
 * cancelled when no caller is left). Rejects when the host is unreachable or returns
 * an error status.
 */
export function probeMedia(source: ProbeSource, signal?: AbortSignal): Promise<MediaProbe> {
  if (signal?.aborted) return Promise.reject(abortError());
  // The mirror and the primary host serve the same files: one probe answers for both.
  const key = canonicalStorageKey(source.url);
  let task = tasks.get(key);
  if (task && task.settled && Date.now() - task.at > PROBE_TTL_MS) {
    tasks.delete(key);
    task = undefined;
  }
  if (!task) {
    const forget = () => { if (tasks.get(key) === created) tasks.delete(key); };
    const created: SharedTask<MediaProbe> = new SharedTask(
      // A failed probe is not remembered: the next caller tries again.
      (taskSignal) => runProbe(source, taskSignal).catch((err: unknown) => { forget(); throw err; }),
      forget,
    );
    tasks.set(key, created);
    evictOverflow();
    task = created;
  }
  return task.join(signal);
}

/**
 * Tags, specs, cover art and ReplayGain parsed from the probe's head bytes (more
 * ranged reads only when a tag block lies beyond them). Shared per probe.
 */
export function readProbeMetadata(probe: MediaProbe, signal?: AbortSignal): Promise<TrackMetadata | null> {
  if (signal?.aborted) return Promise.reject(abortError());
  let task = metadataTasks.get(probe);
  if (!task) {
    const created: SharedTask<TrackMetadata | null> = new SharedTask(
      async (taskSignal) => {
        // Loaded on demand: music-metadata stays out of a start that needs no tags.
        const { loadRemoteTrackMetadata } = await import(/* webpackChunkName: "tag-parser" */ '../utils/trackMetadata');
        return loadRemoteTrackMetadata(probe.url, taskSignal, { bytes: probe.head, total: probe.size });
      },
      () => { if (metadataTasks.get(probe) === created) metadataTasks.delete(probe); },
    );
    metadataTasks.set(probe, created);
    task = created;
  }
  return task.join(signal);
}

/** Probe + parse in one call (the metadata overlay, ReplayGain). */
export async function probeTrackMetadata(source: ProbeSource, signal?: AbortSignal): Promise<TrackMetadata | null> {
  return readProbeMetadata(await probeMedia(source, signal), signal);
}
