import { StreamingDecoder } from '../utils/streamingDecoder';
import {
  createBlobReader,
  createRangeReader,
  streamBody,
  streamFromReader,
  withHead,
  type RangeByteReader,
  type RangeFetchProgress,
} from '../utils/rangeFetch';
import { abortError, throwIfAborted } from '../utils/abort';
import { createTrackCacheWriter } from '../storage/trackCache';
import { STREAMING_THRESHOLD_BYTES } from '../utils/playbackPath';
import { locateFrame, readFlacHeader, syntheticFlacPrefix, type FlacStreamHeader } from './flacSeek';
import { convertAudioBufferToDecoderResult, decodeFlacNatively } from './audioDecoder';
import { probeMedia } from './mediaProbe';
import type { FlacDecoderResult } from './flacDecoder';

/** Most compressed bytes handed to the decoder at once (matches the old Range chunk size). */
const DECODE_CHUNK_BYTES = 256 * 1024;

/** Frames per onPcmChunk call when feeding a native (fallback) decode. */
const FALLBACK_PUSH_FRAMES = 16384;

export interface HifiTrackSource {
  /** Fetched for remote tracks; for a `blob` source only the identity key (#284). */
  url: string;
  /** Pre-fetched Response (e.g. from track cache) — read lazily as a Blob, never arrayBuffer(). */
  cachedResponse?: Response;
  /** A local file: read in slices through the same range reader as HTTP (#284). */
  blob?: Blob;
  expectedDuration?: number;
  /** Size in bytes from the catalog row: saves the size probe on a host that hides `Content-Range`. */
  size?: number | null;
  /**
   * Tee the one download into the offline cache while it plays (remote files under
   * {@link STREAMING_THRESHOLD_BYTES} only; ignored for a cached or local source).
   */
  cache?: boolean;
}

/** Facts about the network download behind a remote {@link OpenedHifiTrack}. */
export interface RemoteDownload {
  size: number | null;
  /** Range requests work: seeks and dropped connections resume mid-file. */
  ranged: boolean;
  contentType: string | null;
  cache: boolean;
}

/** `fLaC` at byte 0 (else the `.flac` name, for files with a leading ID3 tag). */
export async function isFlacBlob(blob: Blob, name = ''): Promise<boolean> {
  const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  const magic = head.length === 4 && head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43;
  return magic || /\.flac$/i.test(name);
}

/** A track after the HEAD probe + metadata read; reused by every seek. */
export interface OpenedHifiTrack {
  url: string;
  /**
   * Random access for seeks. Null when the server has no usable Range support (or its size is
   * unknown): seek falls back to skip-decode from 0.
   */
  reader: RangeByteReader | null;
  /** Set for a track that streams from the network (not a Blob or a cached Response). */
  remote: RemoteDownload | null;
  header: FlacStreamHeader | null;
  /** Exact duration from STREAMINFO, when the encoder recorded total samples. */
  duration: number | null;
  /**
   * Set once the WASM decoder reports frame errors on this track
   * (@wasm-audio-decoders/flac fails on some valid files). Later runs (seeks,
   * re-splices) skip WASM and use the native decode below.
   */
  wasmUnusable?: boolean;
  /** Cached decodeAudioData result for a `wasmUnusable` track. */
  nativeDecode?: Promise<FlacDecoderResult>;
}

async function readWholeTrack(opened: OpenedHifiTrack, signal?: AbortSignal): Promise<ArrayBuffer> {
  const reader = opened.reader;
  if (reader && reader.size !== null) {
    const bytes = await reader.read(0, reader.size, signal);
    return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer as ArrayBuffer
      : bytes.slice().buffer;
  }
  const response = await fetch(opened.url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${opened.url}`);
  return response.arrayBuffer();
}

/**
 * Whole-file decodeAudioData for a track the WASM decoder cannot handle,
 * cached on `opened` so seeks do not refetch/re-decode. A failed or aborted
 * attempt is not cached.
 */
function nativeDecodeFor(opened: OpenedHifiTrack, signal?: AbortSignal): Promise<FlacDecoderResult> {
  if (!opened.nativeDecode) {
    const pending = readWholeTrack(opened, signal)
      .then((bytes) => decodeFlacNatively(bytes))
      .then(convertAudioBufferToDecoderResult);
    opened.nativeDecode = pending;
    pending.catch(() => {
      if (opened.nativeDecode === pending) opened.nativeDecode = undefined;
    });
  }
  return opened.nativeDecode;
}


export async function openHifiTrack(source: HifiTrackSource, signal?: AbortSignal): Promise<OpenedHifiTrack> {
  let reader: RangeByteReader | null = null;
  let remote: RemoteDownload | null = null;
  let header: FlacStreamHeader | null = null;
  if (source.blob) {
    reader = createBlobReader(source.blob);
  } else if (source.cachedResponse) {
    reader = createBlobReader(await source.cachedResponse.blob());
  } else {
    // The shared probe: size, Range support and the header bytes in one request.
    const probe = await probeMedia({ url: source.url, size: source.size }, signal);
    remote = {
      size: probe.size,
      ranged: probe.seekable,
      contentType: probe.contentType,
      cache: Boolean(source.cache) && (probe.size === null || probe.size < STREAMING_THRESHOLD_BYTES),
    };
    if (probe.seekable) {
      reader = withHead(createRangeReader({
        url: source.url,
        contentLength: probe.size,
        acceptsRanges: true,
        contentType: probe.contentType,
      }), probe.head);
    }
    // Duration works without Range support too: STREAMINFO is inside the probe's head.
    header = probe.flacHeader;
  }

  if (!header && reader) {
    try {
      header = await readFlacHeader(reader, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      console.warn('[hifiStream] FLAC header unreadable; seek will skip-decode:', err);
    }
  }
  const info = header?.streamInfo;
  const duration = info && info.totalSamples > 0 && info.sampleRate > 0
    ? info.totalSamples / info.sampleRate
    : null;
  return { url: source.url, reader, remote, header, duration };
}

/**
 * The compressed bytes of an opened track from `startByte` to EOF.
 *
 * Local and cached tracks read slices of their Blob. A remote track is one streaming
 * GET (`Range: bytes=N-` for a seek), resumed if the connection drops; when the
 * source asked for it, the same bytes are written into the offline cache as they pass
 * (only a download that runs from byte 0 to EOF is kept).
 */
async function* streamOpenedTrack(
  opened: OpenedHifiTrack,
  startByte: number,
  options: { signal?: AbortSignal; onProgress?: (progress: RangeFetchProgress) => void }
): AsyncGenerator<ArrayBuffer, void, undefined> {
  const { signal, onProgress } = options;
  const { remote } = opened;
  if (!remote) {
    if (!opened.reader) throw new Error('No byte source for this track');
    yield* streamFromReader(opened.reader, startByte, { signal, onProgress });
    return;
  }

  const writer = remote.cache && startByte === 0
    ? createTrackCacheWriter(opened.url, { size: remote.size, contentType: remote.contentType, maxBytes: STREAMING_THRESHOLD_BYTES })
    : null;
  let finished = false;
  let loaded = startByte;
  try {
    for await (const chunk of streamBody(opened.url, { start: startByte, size: remote.size, ranged: remote.ranged, signal })) {
      writer?.write(chunk);
      loaded += chunk.byteLength;
      onProgress?.({ loaded, total: remote.size, percent: remote.size ? loaded / remote.size : null });
      // Bounded pieces: a network read can be megabytes, and the PCM decoded from one piece
      // must fit under the ring's high-water mark or backpressure cannot hold the decoder.
      // The decoder worker takes ownership of what it is given, hence the copies.
      for (let at = 0; at < chunk.byteLength; at += DECODE_CHUNK_BYTES) {
        const end = Math.min(chunk.byteLength, at + DECODE_CHUNK_BYTES);
        yield chunk.buffer.slice(chunk.byteOffset + at, chunk.byteOffset + end) as ArrayBuffer;
      }
    }
    finished = true;
  } finally {
    if (finished) writer?.finish();
    else writer?.abort();
  }
}

export interface HifiStreamPipelineOptions {
  url: string;
  /** Pre-fetched Response (e.g. from track cache) — streams without full arrayBuffer(). */
  cachedResponse?: Response;
  /** Already-opened track (seek restarts, gapless splice). Skips the probe. */
  opened?: OpenedHifiTrack;
  /** Start decoding at this media time (sample-accurate when the file is seekable). */
  startSeconds?: number;
  /** Pre-initialized decoder (consumed: destroyed when the run ends). */
  decoder?: Promise<StreamingDecoder>;
  expectedDuration?: number;
  signal?: AbortSignal;
  onProgress?: (progress: RangeFetchProgress) => void;
  onMetadata?: (meta: { channels: number; sampleRate: number }) => void | Promise<void>;
  onPcmChunk: (interleaved: Float32Array) => void | Promise<void>;
  onEnded: () => void;
  onError: (error: Error) => void;
}

/**
 * Fetch FLAC in HTTP Range chunks → WASM decodeChunk → PCM callbacks.
 * Never materializes the full compressed file in memory — except on fallback:
 * when the WASM decoder reports frame errors, streaming stops and the rest of
 * the track comes from a whole-file decodeAudioData, resuming at the first
 * sample not yet delivered.
 *
 * With `startSeconds`, the decoder starts at the frame located by flacSeek.ts
 * (behind a synthetic `fLaC` + STREAMINFO prefix) and the leading
 * `target - frameStart` frames are dropped, so the first PCM delivered is the
 * target sample. Without Range support it skip-decodes from the start.
 */
export async function runHifiStreamPipeline(options: HifiStreamPipelineOptions): Promise<void> {
  const signal = options.signal;
  let decoder: StreamingDecoder | null = null;

  try {
    if (options.decoder) {
      decoder = await options.decoder;
    } else {
      decoder = new StreamingDecoder();
      await decoder.init();
    }
    const dec = decoder;

    const opened = options.opened ?? await openHifiTrack(
      { url: options.url, cachedResponse: options.cachedResponse },
      signal
    );
    if (signal?.aborted) return;

    const startSeconds = Math.max(0, options.startSeconds ?? 0);
    let startByte = 0;
    let prefix: ArrayBuffer | null = null;
    /** Leading frames to drop; null = derive from `startSeconds` once the rate is known. */
    let skipFrames: number | null = startSeconds > 0 ? null : 0;

    const header = opened.header;
    if (startSeconds > 0 && header && opened.reader?.seekable) {
      const info = header.streamInfo;
      let target = Math.round(startSeconds * info.sampleRate);
      if (info.totalSamples > 0) target = Math.min(target, info.totalSamples);
      const pos = await locateFrame(opened.reader, header, target, signal);
      if (signal?.aborted) return;
      if (pos) {
        startByte = pos.offset;
        skipFrames = target - pos.sample;
        if (startByte > 0) prefix = syntheticFlacPrefix(header);
      } else {
        skipFrames = target;
      }
    }

    let metadataSent = false;
    const sendMetadata = async (channels: number, sampleRate: number) => {
      if (metadataSent || !(sampleRate > 0) || !(channels > 0)) return;
      metadataSent = true;
      await options.onMetadata?.({ channels, sampleRate });
    };
    /** WASM decode is broken for this track → finish via decodeAudioData. */
    let wasmFailed = opened.wasmUnusable === true;
    /** Frames handed to onPcmChunk (all at or after the start position). */
    let deliveredFrames = 0;

    dec.onChunkDecoded(async (chunk) => {
      if (signal?.aborted || wasmFailed) return;
      if (chunk.errors > 0) {
        // The chunk's PCM is missing frames: drop it and resume natively from
        // `deliveredFrames`.
        wasmFailed = true;
        opened.wasmUnusable = true;
        console.warn('[hifiStream] WASM FLAC decode errors; falling back to decodeAudioData', {
          url: opened.url,
          errors: chunk.errors,
          deliveredFrames,
        });
        return;
      }
      await sendMetadata(chunk.channels, chunk.sampleRate);
      let pcm = chunk.interleavedBuffer;
      const channels = Math.max(1, chunk.channels);
      if (skipFrames === null) skipFrames = Math.round(startSeconds * chunk.sampleRate);
      if (skipFrames > 0) {
        const frames = Math.floor(pcm.length / channels);
        if (skipFrames >= frames) {
          skipFrames -= frames;
          return;
        }
        pcm = pcm.subarray(skipFrames * channels);
        skipFrames = 0;
      }
      if (pcm.length > 0) {
        deliveredFrames += Math.floor(pcm.length / channels);
        await options.onPcmChunk(pcm);
      }
    });

    dec.onEnded(() => {
      if (!wasmFailed) options.onEnded();
    });
    dec.onError((err) => options.onError(err));

    const streamOptions = {
      signal,
      onProgress: options.onProgress,
    };

    if (!wasmFailed) {
      if (prefix) await dec.appendChunk(prefix);

      const chunks = streamOpenedTrack(opened, startByte, streamOptions);
      for await (const raw of chunks) {
        if (signal?.aborted) return;
        await dec.appendChunk(raw);
        if (wasmFailed) break;
      }
      if (signal?.aborted) return;

      if (!wasmFailed) await dec.flush();
    }
    if (!wasmFailed || signal?.aborted) return;

    const native = await nativeDecodeFor(opened, signal);
    if (signal?.aborted) return;
    const ch = native.channels;
    await sendMetadata(ch, native.sampleRate);
    const totalFrames = Math.floor(native.interleavedBuffer.length / ch);
    const from = Math.min(totalFrames, Math.round(startSeconds * native.sampleRate) + deliveredFrames);
    for (let f = from; f < totalFrames; f += FALLBACK_PUSH_FRAMES) {
      if (signal?.aborted) return;
      const end = Math.min(totalFrames, f + FALLBACK_PUSH_FRAMES);
      // Copy: sinks may keep or transfer what they are given; the cached decode is reused.
      await options.onPcmChunk(native.interleavedBuffer.slice(f * ch, end * ch));
    }
    if (signal?.aborted) return;
    options.onEnded();
  } catch (err) {
    if (signal?.aborted) return;
    options.onError(err instanceof Error ? err : new Error(String(err)));
  } finally {
    decoder?.destroy();
  }
}

export interface HifiStreamFormat {
  channels: number;
  sampleRate: number;
}

/** Backend side of a {@link HifiStreamSession}: the worklet ring or the SDL play ring. */
export interface HifiStreamSink {
  /** First decoded format of a `load()` (not repeated on seek or splice). */
  onFormat(format: HifiStreamFormat): Promise<void>;
  /** Must stop pushing (and return) once `signal` aborts. */
  pushPcm(pcm: Float32Array, signal: AbortSignal): Promise<void>;
  /**
   * Every sample of the audible track is pushed; the next track's PCM follows
   * back-to-back in the same ring. The backend records the boundary and calls
   * {@link HifiStreamSession.crossBoundary} when playback reaches it.
   */
  onSplice(next: { duration: number | null; format: HifiStreamFormat }): void;
  /** Decode finished and nothing was spliced: drain the ring, then end. */
  onDecodeEnded(): void;
  onError(error: Error): void;
}

interface SessionTrack {
  source: HifiTrackSource;
  opened: Promise<OpenedHifiTrack>;
  format: HifiStreamFormat | null;
}

function openTrack(source: HifiTrackSource, signal: AbortSignal): SessionTrack {
  const opened = openHifiTrack(source, signal);
  opened.catch(() => { /* surfaced where awaited */ });
  return { source, opened, format: null };
}

/**
 * One hi-fi stream = the audible track plus an optional gapless successor.
 *
 *   load(A)            → decode A into the sink
 *   setNext(B)         → probe B's header ahead of time
 *   A decode ends      → same channels/rate? onSplice, decode B into the same ring
 *                        (≤ one render quantum of extra silence); else onDecodeEnded
 *   crossBoundary()    → backend heard B start; B is now the audible track
 *   seek(t)            → abort the decode, restart the audible track at t
 *
 * Only one decoder runs at a time and memory stays bounded by the sink's ring —
 * nothing holds a whole decoded track.
 */
export class HifiStreamSession {
  private audible: SessionTrack | null = null;
  /** Spliced into the ring but not yet heard. */
  private pending: SessionTrack | null = null;
  private next: SessionTrack | null = null;
  private run: AbortController | null = null;
  private trackAbort: AbortController | null = null;
  private nextAbort: AbortController | null = null;
  /** Warm decoder (worker + WASM compiled) so a seek does not pay ~0.3–0.5 s startup. */
  private spare: Promise<StreamingDecoder> | null = null;

  constructor(private readonly sink: HifiStreamSink) {}

  private takeDecoder(): Promise<StreamingDecoder> {
    const warm = () => {
      const d = new StreamingDecoder();
      const ready = d.init().then(() => d);
      ready.catch(() => d.destroy());
      return ready;
    };
    const taken = this.spare ?? warm();
    this.spare = warm();
    return taken;
  }

  get audibleDuration(): Promise<number | null> {
    return this.audible ? this.audible.opened.then((o) => o.duration, () => null) : Promise.resolve(null);
  }

  get isActive(): boolean {
    return this.audible !== null;
  }

  get hasPendingSplice(): boolean {
    return this.pending !== null;
  }

  /**
   * Start a new stream; resolves once the first PCM format is configured. `signal` covers
   * that loading phase only: aborting it stops the download and rejects with an AbortError,
   * while a stream that already started is ended by `cancel()` / the next `load()`.
   */
  load(
    source: HifiTrackSource,
    options: { onProgress?: (p: RangeFetchProgress) => void; signal?: AbortSignal } = {}
  ): Promise<void> {
    const { signal } = options;
    throwIfAborted(signal);
    // Keeps `next`: the backend may queue the successor before loading.
    this.run?.abort();
    this.trackAbort?.abort();
    this.pending = null;
    this.trackAbort = new AbortController();
    this.audible = openTrack(source, this.trackAbort.signal);
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        this.run?.abort();
        this.trackAbort?.abort();
        settle(abortError('Load superseded'));
      };
      const settle = (err?: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err instanceof Error ? err : new Error(String(err)));
        else resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.startRun(0, { onFirstFormat: () => settle(), onFail: settle, onProgress: options.onProgress });
    });
  }

  /** Restart the audible track at `seconds`. Returns false when nothing is loaded. */
  seek(seconds: number): boolean {
    if (!this.audible) return false;
    if (this.pending) {
      // The successor was spliced but not heard: it will be spliced again at the new end.
      this.next = this.pending;
      this.pending = null;
    }
    this.startRun(Math.max(0, seconds), {});
    return true;
  }

  /**
   * Queue (or clear) the gapless successor. Its header is probed immediately.
   * `signal` drops the successor again when it fires (the engine changed its mind).
   */
  setNext(source: HifiTrackSource | null, signal?: AbortSignal): void {
    if (source && (this.pending?.source.url === source.url || this.next?.source.url === source.url)) return;
    this.nextAbort?.abort();
    this.nextAbort = null;
    this.next = null;
    if (!source || signal?.aborted) return;
    const abort = new AbortController();
    this.nextAbort = abort;
    const next = openTrack(source, abort.signal);
    this.next = next;
    signal?.addEventListener('abort', () => {
      abort.abort();
      if (this.next === next) this.next = null;
    }, { once: true });
  }

  /** Playback reached the splice point: the pending track is now audible. */
  crossBoundary(): void {
    if (!this.pending) return;
    this.audible = this.pending;
    this.pending = null;
  }

  cancel(): void {
    this.run?.abort();
    this.run = null;
    this.trackAbort?.abort();
    this.trackAbort = null;
    this.nextAbort?.abort();
    this.nextAbort = null;
    this.audible = null;
    this.pending = null;
    this.next = null;
    const spare = this.spare;
    this.spare = null;
    spare?.then((d) => d.destroy(), () => {});
  }

  private startRun(
    startSeconds: number,
    hooks: {
      onFirstFormat?: () => void;
      onFail?: (err: unknown) => void;
      onProgress?: (p: RangeFetchProgress) => void;
    }
  ): void {
    this.run?.abort();
    const run = new AbortController();
    this.run = run;
    const task = this.runChain(this.audible!, startSeconds, run.signal, hooks);
    task.catch((err) => {
      if (run.signal.aborted) return;
      hooks.onFail?.(err);
      this.sink.onError(err instanceof Error ? err : new Error(String(err)));
    });
  }

  private async runChain(
    first: SessionTrack,
    startSeconds: number,
    signal: AbortSignal,
    hooks: { onFirstFormat?: () => void; onFail?: (err: unknown) => void; onProgress?: (p: RangeFetchProgress) => void }
  ): Promise<void> {
    let track = first;
    let start = startSeconds;
    let isFirst = true;

    for (;;) {
      const opened = await track.opened;
      if (signal.aborted) return;

      let ended = false;
      let failure: Error | null = null;
      const current = track;
      const reportFormat = isFirst ? hooks.onFirstFormat : undefined;
      await runHifiStreamPipeline({
        url: opened.url,
        opened,
        startSeconds: start,
        decoder: this.takeDecoder(),
        signal,
        onProgress: isFirst ? hooks.onProgress : undefined,
        onMetadata: async (format) => {
          const known = current.format;
          current.format = format;
          if (reportFormat && !known) {
            await this.sink.onFormat(format);
            reportFormat();
          }
        },
        onPcmChunk: (pcm) => this.sink.pushPcm(pcm, signal),
        onEnded: () => { ended = true; },
        onError: (err) => { failure ??= err; },
      });
      if (signal.aborted) return;
      if (failure || !ended) {
        throw failure ?? new Error('Hi-fi stream ended unexpectedly');
      }

      const successor = await this.spliceCandidate(current, signal);
      if (signal.aborted) return;
      if (!successor) {
        this.sink.onDecodeEnded();
        return;
      }
      const nextOpened = await successor.opened;
      this.next = null;
      this.pending = successor;
      this.sink.onSplice({ duration: nextOpened.duration, format: successor.format! });
      track = successor;
      start = 0;
      isFirst = false;
    }
  }

  /** The queued successor, when its format matches the ring (else the backend must reload). */
  private async spliceCandidate(current: SessionTrack, signal: AbortSignal): Promise<SessionTrack | null> {
    const next = this.next;
    if (!next || !current.format) return null;
    let opened: OpenedHifiTrack;
    try {
      opened = await next.opened;
    } catch {
      return null;
    }
    if (signal.aborted || this.next !== next) return null;
    const info = opened.header?.streamInfo;
    if (!info || info.channels !== current.format.channels || info.sampleRate !== current.format.sampleRate) {
      return null; // rate/channel change → ensureForTrack via a normal reload
    }
    next.format = { channels: info.channels, sampleRate: info.sampleRate };
    return next;
  }
}
