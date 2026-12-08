import { vi } from 'vitest';

/**
 * A stand-in for `fetch` that behaves like an audio host: Range requests, a body that
 * arrives in pieces, connections that drop, responses that hang until the caller aborts,
 * and a host that hides `Content-Range` from cross-origin script.
 */

export interface FakeHostOptions {
  /** Expose `Content-Range` to script. Off by default, like production. */
  exposeContentRange?: boolean;
  /** Answer every request with the whole file and status 200, ignoring `Range`. */
  ignoreRange?: boolean;
  /** Bytes per body piece. */
  chunkBytes?: number;
  /** The first N connections to this host error after that many body bytes. */
  dropAfter?: number[];
  /** Never answer until the request is aborted. */
  hang?: boolean;
  /** Answer with this status instead of serving the file. */
  status?: number;
  /** Answer HEAD requests with this status (default 200). */
  headStatus?: number;
}

export interface FakeRequest {
  method: string;
  url: string;
  range: string | null;
  /** The request's own abort signal. */
  signal: AbortSignal | null;
  /** The response body was cancelled by the reader before it ended. */
  cancelled: boolean;
}

export interface FakeHost {
  requests: FakeRequest[];
  options: FakeHostOptions;
  /** Same files, new behaviour. */
  configure(next: FakeHostOptions): void;
  restore(): void;
}

function parseRange(header: string | null, size: number): { start: number; end: number } | null {
  const match = header ? /^bytes=(\d+)-(\d*)$/.exec(header) : null;
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return { start, end };
}

export function installFakeHost(files: Record<string, Uint8Array>, initial: FakeHostOptions = {}): FakeHost {
  let options = { ...initial };
  let connections = 0;
  const requests: FakeRequest[] = [];

  const fake = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    const entry: FakeRequest = {
      method,
      url,
      range: headers.get('range'),
      signal: init.signal ?? null,
      cancelled: false,
    };
    requests.push(entry);

    if (options.hang) {
      await new Promise<never>((_, reject) => {
        const abort = () => reject(new DOMException('Aborted', 'AbortError'));
        if (init.signal?.aborted) abort();
        else init.signal?.addEventListener('abort', abort, { once: true });
      });
    }
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const path = new URL(url).pathname;
    const file = files[path];
    if (!file) return new Response(null, { status: 404 });
    if (options.status && options.status !== 200) return new Response(null, { status: options.status });

    const size = file.length;
    const common: Record<string, string> = { 'content-type': 'audio/flac' };

    if (method === 'HEAD') {
      const status = options.headStatus ?? 200;
      return new Response(null, { status, headers: status === 200 ? { ...common, 'content-length': String(size) } : undefined });
    }

    const range = options.ignoreRange ? null : parseRange(headers.get('range'), size);
    if (range && range.start >= size) {
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    const slice = file.subarray(start, end + 1);
    const dropAt = options.dropAfter?.[connections];
    connections++;

    const chunk = options.chunkBytes ?? 16 * 1024;
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (init.signal?.aborted) {
          controller.error(new DOMException('Aborted', 'AbortError'));
          return;
        }
        if (dropAt !== undefined && offset >= dropAt) {
          controller.error(new TypeError('network error'));
          return;
        }
        if (offset >= slice.length) {
          controller.close();
          return;
        }
        const limit = dropAt !== undefined ? Math.min(slice.length, dropAt) : slice.length;
        const next = Math.min(limit, offset + chunk);
        controller.enqueue(slice.slice(offset, next));
        offset = next;
      },
      cancel() {
        if (offset < slice.length) entry.cancelled = true;
      },
    });

    const responseHeaders: Record<string, string> = { ...common, 'content-length': String(slice.length) };
    if (range && options.exposeContentRange) responseHeaders['content-range'] = `bytes ${start}-${end}/${size}`;
    return new Response(body, { status: range ? 206 : 200, headers: responseHeaders });
  };

  vi.stubGlobal('fetch', vi.fn(fake));
  return {
    requests,
    get options() { return options; },
    configure(next) { options = { ...options, ...next }; },
    restore() { vi.unstubAllGlobals(); },
  };
}
