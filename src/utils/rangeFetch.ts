/**
 * HTTP Range fetch helpers for chunked audio streaming.
 * Reuses progress callback shape compatible with trackCache offline downloads.
 */

import { abortError, throwIfAborted, toError } from './abort';

export interface RemoteAudioProbe {
  url: string;
  contentLength: number | null;
  acceptsRanges: boolean;
  contentType: string | null;
}

export interface RangeFetchProgress {
  loaded: number;
  total: number | null;
  /** 0–1 when total is known */
  percent: number | null;
}

export interface StreamRemoteAudioOptions {
  chunkSize?: number;
  signal?: AbortSignal;
  onProgress?: (progress: RangeFetchProgress) => void;
}

const DEFAULT_CHUNK_SIZE = 256 * 1024;

function parseContentLength(value: string | null): number | null {
  if (!value) return null;
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function emitProgress(
  loaded: number,
  total: number | null,
  onProgress?: (progress: RangeFetchProgress) => void
): void {
  onProgress?.({
    loaded,
    total,
    percent: total !== null && total > 0 ? loaded / total : null,
  });
}

/** HEAD probe for Content-Length and Accept-Ranges support. */
export async function probeRemoteAudio(url: string, signal?: AbortSignal): Promise<RemoteAudioProbe> {
  const response = await fetch(url, {
    method: 'HEAD',
    mode: 'cors',
    credentials: 'omit',
    signal,
  });

  if (!response.ok) {
    throw new Error(`Probe failed: ${response.status} ${response.statusText}`);
  }

  const acceptRanges = (response.headers.get('accept-ranges') || '').toLowerCase() === 'bytes';
  return {
    url,
    contentLength: parseContentLength(response.headers.get('content-length')),
    acceptsRanges: acceptRanges,
    contentType: response.headers.get('content-type'),
  };
}

/** Fetch a single byte range [start, end] inclusive. */
export async function fetchByteRange(
  url: string,
  start: number,
  end: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const response = await fetch(url, {
    method: 'GET',
    mode: 'cors',
    credentials: 'omit',
    headers: { Range: `bytes=${start}-${end}` },
    signal,
  });

  if (response.status !== 206 && response.status !== 200) {
    throw new Error(`Range fetch failed: ${response.status} ${response.statusText}`);
  }

  return response.arrayBuffer();
}

export interface RangeBytes {
  bytes: Uint8Array;
  /**
   * Full resource size: `Content-Range` when the host exposes it, a 200's `Content-Length`,
   * or, for a head read that came back shorter than asked, that short `Content-Length`.
   * Null when none of those is readable.
   */
  total: number | null;
  /**
   * The reply was `206`, so the host honours Range. Unlike `Accept-Ranges` and
   * `Content-Range`, the status is readable cross-origin without
   * `Access-Control-Expose-Headers`.
   */
  ranged: boolean;
  contentType: string | null;
}

/**
 * Fetch bytes [start, end) without ever pulling more than that over the wire.
 * Unlike `fetchByteRange`, a 200 reply (server ignored `Range`) is read as a stream
 * and cancelled once `end` is reached instead of buffering the whole file.
 */
export async function fetchRangeBytes(
  url: string,
  start: number,
  end: number,
  signal?: AbortSignal
): Promise<RangeBytes> {
  const response = await fetch(url, {
    method: 'GET',
    mode: 'cors',
    credentials: 'omit',
    headers: { Range: `bytes=${start}-${end - 1}` },
    signal,
  });

  if (response.status === 416) {
    const unsatisfied = /\/(\d+)\s*$/.exec(response.headers.get('content-range') || '');
    return {
      bytes: new Uint8Array(0),
      total: unsatisfied ? parseInt(unsatisfied[1]!, 10) : null,
      ranged: true,
      contentType: response.headers.get('content-type'),
    };
  }
  if (response.status !== 206 && response.status !== 200) {
    throw new Error(`Range fetch failed: ${response.status} ${response.statusText}`);
  }

  const contentType = response.headers.get('content-type');
  const contentLength = parseContentLength(response.headers.get('content-length'));
  const rangeTotal = /\/(\d+)\s*$/.exec(response.headers.get('content-range') || '');
  const wholeBody = response.status === 200;
  const ranged = response.status === 206;
  let total: number | null;
  if (rangeTotal) total = parseInt(rangeTotal[1]!, 10);
  else if (wholeBody) total = contentLength;
  // A 206 from byte 0 that is shorter than asked ended at EOF: its length is the file's.
  else total = start === 0 && contentLength !== null && contentLength < end ? contentLength : null;

  const reader = response.body?.getReader();
  if (!reader) {
    const all = new Uint8Array(await response.arrayBuffer());
    return { bytes: wholeBody ? all.subarray(start, end) : all, total, ranged, contentType };
  }

  const wanted = wholeBody ? end : end - start;
  const chunks: Uint8Array[] = [];
  let received = 0;
  while (received < wanted) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
  }
  void reader.cancel().catch(() => {});

  const joined = new Uint8Array(Math.min(received, wanted));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, joined.byteLength - offset);
    if (take <= 0) break;
    joined.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  const bytes = wholeBody ? joined.subarray(Math.min(start, joined.byteLength)) : joined;
  return { bytes, total, ranged, contentType };
}

/**
 * Stream a remote audio URL in fixed-size chunks via HTTP Range requests.
 * Falls back to a single full GET when the server does not advertise ranges.
 */
export async function* streamRemoteAudio(
  url: string,
  options: StreamRemoteAudioOptions = {}
): AsyncGenerator<ArrayBuffer, void, undefined> {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const signal = options.signal;

  const probe = await probeRemoteAudio(url, signal);
  const total = probe.contentLength;
  let loaded = 0;

  if (!probe.acceptsRanges || total === null) {
    const response = await fetch(url, { mode: 'cors', credentials: 'omit', signal });
    if (!response.ok) throw new Error(`Fetch failed: ${response.status}`);
    const reader = response.body?.getReader();
    if (!reader) {
      const buf = await response.arrayBuffer();
      emitProgress(buf.byteLength, buf.byteLength, options.onProgress);
      yield buf;
      return;
    }

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const copy = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
      loaded += copy.byteLength;
      emitProgress(loaded, total, options.onProgress);
      yield copy;
    }
    return;
  }

  for (let start = 0; start < total; start += chunkSize) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const end = Math.min(start + chunkSize - 1, total - 1);
    const chunk = await fetchByteRange(url, start, end, signal);
    loaded += chunk.byteLength;
    emitProgress(loaded, total, options.onProgress);
    yield chunk;
  }
}

/**
 * Stream from an existing Response body (e.g. Cache API hit) without loading the full file at once.
 */
export async function* streamResponseBody(
  response: Response,
  options: StreamRemoteAudioOptions = {}
): AsyncGenerator<ArrayBuffer, void, undefined> {
  const total = parseContentLength(response.headers.get('content-length'));
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const reader = response.body?.getReader();

  if (!reader) {
    const buf = await response.arrayBuffer();
    emitProgress(buf.byteLength, total ?? buf.byteLength, options.onProgress);
    yield buf;
    return;
  }

  let loaded = 0;
  let pending = new Uint8Array(0);

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.length === 0) continue;

    const merged = new Uint8Array(pending.length + value.length);
    merged.set(pending);
    merged.set(value, pending.length);
    pending = merged;

    while (pending.length >= chunkSize) {
      const slice = pending.slice(0, chunkSize);
      pending = pending.slice(chunkSize);
      loaded += slice.byteLength;
      emitProgress(loaded, total, options.onProgress);
      yield slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
    }
  }

  if (pending.length > 0) {
    loaded += pending.length;
    emitProgress(loaded, total, options.onProgress);
    yield pending.buffer.slice(pending.byteOffset, pending.byteOffset + pending.byteLength);
  }
}

/** Random-access reader (matches `ByteReader` in audio/flacSeek.ts). */
export interface RangeByteReader {
  readonly size: number | null;
  /** True when arbitrary offsets can be read (Range support or local Blob). */
  readonly seekable: boolean;
  read(start: number, end: number, signal?: AbortSignal): Promise<Uint8Array>;
}

/**
 * Confirm Range support when HEAD did not advertise it (some servers/CDNs omit
 * Accept-Ranges on HEAD, and a cross-origin page cannot read it without
 * `Access-Control-Expose-Headers`): a 1-byte Range GET.
 *
 * A `206` is enough. The total comes from `Content-Range` when the host exposes it;
 * otherwise the HEAD's `Content-Length` (which is not CORS-hidden) stands in. A 206
 * with no size from either is not usable for seeking.
 */
export async function confirmRangeSupport(probe: RemoteAudioProbe, signal?: AbortSignal): Promise<RemoteAudioProbe> {
  if (probe.acceptsRanges && probe.contentLength !== null) return probe;
  try {
    const response = await fetch(probe.url, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      headers: { Range: 'bytes=0-0' },
      signal,
    });
    const match = /\/(\d+)\s*$/.exec(response.headers.get('content-range') || '');
    void response.body?.cancel();
    if (response.status === 206) {
      const total = match ? parseInt(match[1]!, 10) : probe.contentLength;
      if (total !== null) return { ...probe, acceptsRanges: true, contentLength: total };
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  return probe;
}

/** HTTP Range reader. `size` comes from the HEAD probe. */
export function createRangeReader(probe: RemoteAudioProbe): RangeByteReader {
  const size = probe.contentLength;
  return {
    size,
    seekable: probe.acceptsRanges && size !== null,
    async read(start, end, signal) {
      const last = (size !== null ? Math.min(end, size) : end) - 1;
      if (last < start) return new Uint8Array(0);
      return new Uint8Array(await fetchByteRange(probe.url, start, last, signal));
    },
  };
}

/** Reader over a Blob (e.g. a Cache API hit) — slices stay lazy. */
export function createBlobReader(blob: Blob): RangeByteReader {
  return {
    size: blob.size,
    seekable: true,
    async read(start, end) {
      return new Uint8Array(await blob.slice(start, Math.min(end, blob.size)).arrayBuffer());
    },
  };
}

/** Stream `reader` from `startByte` to EOF in `chunkSize` pieces. */
export async function* streamFromReader(
  reader: RangeByteReader,
  startByte: number,
  options: StreamRemoteAudioOptions = {}
): AsyncGenerator<ArrayBuffer, void, undefined> {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const total = reader.size;
  if (total === null) throw new Error('streamFromReader requires a known size');
  let loaded = startByte;
  for (let start = startByte; start < total; start += chunkSize) {
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const bytes = await reader.read(start, Math.min(start + chunkSize, total), options.signal);
    loaded += bytes.byteLength;
    emitProgress(loaded, total, options.onProgress);
    yield bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
}

/** Reads that fall inside `head` (the file's first bytes, already fetched) are served from memory. */
export function withHead(reader: RangeByteReader, head: Uint8Array): RangeByteReader {
  return {
    size: reader.size,
    seekable: reader.seekable,
    read(start, end, signal) {
      if (start >= 0 && end <= head.length) return Promise.resolve(head.subarray(start, end));
      return reader.read(start, end, signal);
    },
  };
}

/**
 * Reader over just the first bytes of a file. Enough to parse a header on a host
 * with no Range support; reads past the head come back short, as at EOF.
 */
export function createHeadReader(head: Uint8Array, size: number | null): RangeByteReader {
  return {
    size,
    seekable: false,
    async read(start, end) {
      return head.subarray(Math.min(start, head.length), Math.min(end, head.length));
    },
  };
}

export interface StreamBodyOptions {
  /** First byte to read (default 0). Past 0 needs `ranged`. */
  start?: number;
  /** Full size when known: a stream that ends short of it is resumed instead of treated as EOF. */
  size?: number | null;
  /** The host honours Range: required for `start > 0` and for resuming after a dropped connection. */
  ranged?: boolean;
  signal?: AbortSignal;
  /** Consecutive reconnects tolerated without progress (default 3). */
  maxResumes?: number;
  /** Called with the response of every connection, e.g. to read its headers. */
  onResponse?: (response: Response) => void;
  /** Fetch priority hint: background work (track analysis) passes `low`. */
  priority?: RequestPriority;
}

const RESUME_BACKOFF_MS = 250;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * One streaming GET from `start` to EOF, yielded as the body arrives. Consumers
 * that read slowly (a full PCM ring) simply stop pulling, which holds the
 * connection back through TCP — nothing buffers the file.
 *
 * With `ranged` and a known `size`, a connection that drops (a server's idle
 * `send_timeout` while playback is paused, a flaky network) or ends short is
 * resumed from the next unread byte with `Range: bytes=N-`, so the consumer never
 * sees the gap. Closing the generator (`break`, `return()`) cancels the request.
 */
export async function* streamBody(
  url: string,
  options: StreamBodyOptions = {}
): AsyncGenerator<Uint8Array, void, undefined> {
  const { signal, onResponse } = options;
  const size = options.size ?? null;
  const ranged = options.ranged ?? false;
  const maxResumes = options.maxResumes ?? 3;
  let pos = options.start ?? 0;
  if (pos > 0 && !ranged) throw new Error('streamBody: a start offset needs Range support');
  let failures = 0;

  for (;;) {
    throwIfAborted(signal);
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        headers: pos > 0 ? { Range: `bytes=${pos}-` } : undefined,
        signal,
        ...(options.priority ? { priority: options.priority } : {}),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (ranged && size !== null && failures < maxResumes) {
        failures++;
        await sleep(RESUME_BACKOFF_MS * failures, signal);
        continue;
      }
      throw err;
    }
    if (response.status === 416 && size !== null && pos >= size) return;
    if (response.status !== 200 && response.status !== 206) {
      void response.body?.cancel();
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }
    onResponse?.(response);

    // A 200 to a ranged request means the host ignored Range: drop the bytes before `pos`.
    let skip = pos > 0 && response.status === 200 ? pos : 0;
    const reader = response.body?.getReader();
    if (!reader) {
      const all = new Uint8Array(await response.arrayBuffer());
      if (all.length > skip) yield skip > 0 ? all.subarray(skip) : all;
      return;
    }

    let broke: unknown = null;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let chunk = value;
        if (skip > 0) {
          if (chunk.byteLength <= skip) { skip -= chunk.byteLength; continue; }
          chunk = chunk.subarray(skip);
          skip = 0;
        }
        failures = 0;
        pos += chunk.byteLength;
        yield chunk;
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      broke = err;
    } finally {
      // Also runs when the consumer stops early: cancelling drops the connection.
      void reader.cancel().catch(() => {});
    }

    const truncated = size !== null && pos < size;
    if (!broke && !truncated) return;
    if (!ranged || size === null || failures >= maxResumes) {
      if (broke) throw toError(broke);
      throw new Error(`Download ended at ${pos} of ${size} bytes`);
    }
    failures++;
    await sleep(RESUME_BACKOFF_MS * failures, signal);
  }
}
