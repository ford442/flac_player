/**
 * The cache tee on its own (no localStorage, no window), so the engine worker can write
 * a download it is playing into the offline cache (#294). trackCache.ts wraps it with
 * the LRU manifest, which lives in localStorage on the page.
 */

export const TRACK_CACHE_NAME = 'flac-player-tracks-v1';

/** Maximum total cache size in bytes (default 500 MB). */
export const MAX_CACHE_BYTES = 500 * 1024 * 1024;

/** Feeds bytes that are being downloaded for playback into the offline cache as they arrive. */
export interface TrackCacheWriter {
  /** Append the next bytes of the file (copied; the caller keeps ownership). */
  write(chunk: Uint8Array): void;
  /** The whole file was written: commit the entry. Never throws; a failed commit stores nothing. */
  finish(): void;
  /** The download stopped short (skip, seek, error): store nothing. */
  abort(reason?: unknown): void;
}

export interface TrackCacheWriterOptions {
  /** Expected size in bytes; a file over `maxBytes` is not cached. */
  size: number | null;
  contentType?: string | null;
  /** Largest file worth caching (the engine leaves bigger ones to ranged streaming). */
  maxBytes?: number;
}

export interface CacheTeeOptions extends TrackCacheWriterOptions {
  /** The entry was committed (`size` bytes): record it in the LRU manifest. */
  onStored(url: string, size: number): void;
}

/**
 * Tee for a download that is already playing: the player reads the network once and
 * hands every chunk to the decoder *and* to this writer, so the track is cached
 * without a second request. Backpressure stays with the player: bytes are only
 * written as fast as it consumes them, so nothing buffers ahead of playback.
 *
 * Returns null when there is nothing to do: no Cache API, or a file too big to keep.
 * An aborted writer errors the cache body, so `Cache.put` rejects and no partial
 * entry is ever visible.
 */
export function createCacheTee(url: string, options: CacheTeeOptions): TrackCacheWriter | null {
  if (typeof caches === 'undefined') return null;
  const { size, contentType, maxBytes = MAX_CACHE_BYTES, onStored } = options;
  if (size !== null && size > maxBytes) return null;

  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const headers = new Headers();
  if (contentType) headers.set('content-type', contentType);
  if (size !== null) headers.set('content-length', String(size));

  let written = 0;
  let ended = false;
  const stored = caches.open(TRACK_CACHE_NAME).then((cache) => cache.put(url, new Response(body, { status: 200, headers })));
  stored.catch(() => { ended = true; /* storage full, or aborted */ });

  const writer: TrackCacheWriter = {
    write(chunk) {
      if (ended) return;
      try {
        controller.enqueue(chunk.slice());
        written += chunk.byteLength;
        if (written > maxBytes) writer.abort();
      } catch {
        ended = true;
      }
    },
    finish() {
      if (ended) return;
      ended = true;
      try { controller.close(); } catch { return; }
      void stored.then(() => onStored(url, written)).catch(() => { /* not cached */ });
    },
    abort(reason) {
      if (ended) return;
      ended = true;
      try { controller.error(reason ?? new DOMException('Download stopped', 'AbortError')); } catch { /* closed */ }
    },
  };
  return writer;
}
