import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A real, cross-origin audio host for network-level browser tests.
 *
 * `page.route` fulfils a response in one piece, so it cannot show a body that is still
 * arriving, a download the browser cancelled, or a host that hides `Content-Range` from
 * script. This is an ordinary Node HTTP server: it paces the body, notices when the
 * client hangs up, and logs exactly what the page asked for.
 */

export interface HostedFile {
  body: Buffer;
  /** Body rate in bytes per second; omit for as fast as the socket takes it. */
  bytesPerSecond?: number;
}

export interface HostedRequest {
  method: string;
  path: string;
  /** Raw `Range` request header. */
  range: string | null;
  /** First byte the response carries. */
  start: number;
  /** Bytes written to the socket so far. */
  bytesSent: number;
  /** Bytes the response would carry in full. */
  bytesTotal: number;
  /** The whole body was written. */
  finished: boolean;
  /** The client went away before the body was complete. */
  cancelled: boolean;
  /** Milliseconds since the host started, when the request arrived. */
  at: number;
}

export interface AudioHostOptions {
  /**
   * Send `Access-Control-Expose-Headers: Content-Range, Accept-Ranges`. The production
   * host does not, so page script cannot read either header across origins.
   */
  exposeRangeHeaders?: boolean;
}

export interface AudioHost {
  /** `http://127.0.0.1:<port>` */
  origin: string;
  requests: HostedRequest[];
  /** Replace or add a file while the host runs. */
  setFile(path: string, file: HostedFile): void;
  /** Requests for one path, oldest first. */
  forPath(path: string): HostedRequest[];
  close(): Promise<void>;
}

const CHUNK_BYTES = 16 * 1024;

function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const match = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!match) return null;
  const [, from, to] = match;
  if (from === '' && to === '') return null;
  let start: number;
  let end: number;
  if (from === '') {
    start = Math.max(0, size - Number(to));
    end = size - 1;
  } else {
    start = Number(from);
    end = to === '' ? size - 1 : Math.min(Number(to), size - 1);
  }
  return start >= size || start > end ? 'unsatisfiable' : { start, end };
}

export async function startAudioHost(
  initialFiles: Record<string, HostedFile>,
  options: AudioHostOptions = {}
): Promise<AudioHost> {
  const files = new Map(Object.entries(initialFiles));
  const requests: HostedRequest[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const sockets = new Set<import('node:net').Socket>();
  const t0 = Date.now();

  const cors: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Range',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    // Cross-origin isolation (COEP) also demands this for no-cors loads such as <audio src>.
    'Cross-Origin-Resource-Policy': 'cross-origin',
  };
  if (options.exposeRangeHeaders) cors['Access-Control-Expose-Headers'] = 'Content-Range, Accept-Ranges';

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const path = new URL(req.url ?? '/', 'http://host').pathname;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors).end();
      return;
    }
    const file = files.get(path);
    if (!file || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, cors).end();
      return;
    }

    const size = file.body.length;
    const range = parseRange(req.headers.range, size);
    if (range === 'unsatisfiable') {
      res.writeHead(416, { ...cors, 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const length = end - start + 1;

    const entry: HostedRequest = {
      method: req.method ?? 'GET',
      path,
      range: req.headers.range ?? null,
      start,
      bytesSent: 0,
      bytesTotal: req.method === 'HEAD' ? 0 : length,
      finished: false,
      cancelled: false,
      at: Date.now() - t0,
    };
    requests.push(entry);

    res.writeHead(range ? 206 : 200, {
      ...cors,
      'Content-Type': 'audio/flac',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(length),
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    });
    if (req.method === 'HEAD') {
      res.end();
      entry.finished = true;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    res.on('close', () => {
      if (timer) {
        clearTimeout(timer);
        timers.delete(timer);
      }
      if (!entry.finished) entry.cancelled = true;
    });

    const pace = file.bytesPerSecond ? (CHUNK_BYTES / file.bytesPerSecond) * 1000 : 0;
    let offset = start;
    const pump = (): void => {
      timer = undefined;
      if (res.destroyed) return;
      const next = Math.min(end + 1, offset + CHUNK_BYTES);
      const slice = file.body.subarray(offset, next);
      offset = next;
      entry.bytesSent += slice.length;
      if (offset > end) {
        res.end(slice, () => { entry.finished = true; });
        return;
      }
      res.write(slice);
      timer = setTimeout(pump, pace);
      timers.add(timer);
    };
    if (pace > 0) {
      timer = setTimeout(pump, 0);
      timers.add(timer);
    } else {
      // Unthrottled: one write, the socket does the pacing.
      entry.bytesSent = length;
      res.end(file.body.subarray(start, end + 1), () => { entry.finished = true; });
    }
  }

  const server: Server = createServer(handle);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    setFile: (path, file) => { files.set(path, file); },
    forPath: (path) => requests.filter((r) => r.path === path),
    async close() {
      for (const timer of timers) clearTimeout(timer);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
