// Track analysis off the main thread: tags, artwork, exact length, loudness
// (integrated, range, true peak), tempo, beat grid, key and the scrubber waveform of
// library and local-folder tracks. src/analysis/analysisScheduler.ts picks the jobs and writes the results;
// this thread only reads files and measures them, one job at a time, at the pace the
// scheduler sets (it holds while a track loads and keeps to a share of a core while
// one plays).

import { probeMedia, readProbeMetadata } from '../audio/mediaProbe';
import { instantiateProgramWasm, ProgramMeter } from '../analysis/programMeter';
import { PartialAnalysisError, runAnalysisJob, type JobDeps } from '../analysis/runJob';
import type {
  AnalysisArtwork, AnalysisJob, AnalysisPace, AnalysisSource, MainToWorker, WorkerToMain,
} from '../analysis/protocol';
import { TRACK_CACHE_NAME } from '../storage/trackCacheTee';
import { abortError, isAbortError } from '../utils/abort';
import { streamBody } from '../utils/rangeFetch';
import { loadLocalTrackMetadata } from '../utils/trackMetadata';

const ctx = self as unknown as {
  postMessage(message: WorkerToMain): void;
  onmessage: ((event: MessageEvent<MainToWorker>) => void) | null;
};

/** `background`: at most this share of one core… */
const BACKGROUND_DUTY = 0.5;
/** …and at most this many seconds of audio per second (also caps the download rate). */
const BACKGROUND_MAX_SPEED = 4;
/** `idle`: yield to the event loop (pace / cancel messages) this often. */
const IDLE_SLICE_MS = 20;
const THUMB_SIZE = 256;

let meter: ProgramMeter | null = null;
let pace: AnalysisPace = 'idle';
let paceChanged: (() => void) | null = null;
const queue: AnalysisJob[] = [];
const running = new Map<number, AbortController>();
let busy = false;

function setPace(next: AnalysisPace): void {
  pace = next;
  paceChanged?.();
}

/** Resolves after `ms`, or as soon as the pace changes. */
function nap(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (paceChanged === done) paceChanged = null;
      resolve();
    };
    const onAbort = () => { done(); reject(abortError()); };
    const timer = setTimeout(done, Math.max(0, ms));
    paceChanged = done;
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function pacer(signal: AbortSignal): (seconds: number) => Promise<void> {
  let resumedAt = performance.now();
  let markAt = resumedAt;
  let markPace = pace;
  let audioMs = 0;
  return async (seconds) => {
    const now = performance.now();
    const busyMs = now - resumedAt;
    if (pace !== markPace) { markAt = now; audioMs = 0; markPace = pace; }
    audioMs += seconds * 1000;
    while (pace === 'hold') {
      await nap(60_000, signal);
      markAt = performance.now();
      audioMs = 0;
      markPace = pace;
    }
    if (pace === 'background') {
      const dutyWait = busyMs * (1 / BACKGROUND_DUTY - 1);
      const speedWait = audioMs / BACKGROUND_MAX_SPEED - (now - markAt);
      await nap(Math.max(dutyWait, speedWait), signal);
    } else if (busyMs > IDLE_SLICE_MS) {
      await nap(0, signal);
    }
    resumedAt = performance.now();
  };
}

async function* readableChunks(stream: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw abortError();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

const deps = (signal: AbortSignal): JobDeps => ({
  meter: meter!,
  async readTags(source: AnalysisSource) {
    if (source.kind === 'blob') return { metadata: await loadLocalTrackMetadata(source.blob) };
    const probe = await probeMedia({ url: source.url, size: source.size }, signal);
    return { metadata: await readProbeMetadata(probe, signal), headerSeconds: probe.duration };
  },
  async openBytes(source: AnalysisSource) {
    if (source.kind === 'blob') return readableChunks(source.blob.stream(), signal);
    try {
      const cached = await (await caches.open(TRACK_CACHE_NAME)).match(source.url);
      if (cached?.body) return readableChunks(cached.body, signal);
    } catch {
      // No Cache API here (opaque origin, private mode): the network it is.
    }
    const probe = await probeMedia({ url: source.url, size: source.size }, signal);
    return streamBody(source.url, { size: probe.size, ranged: probe.ranged, signal, priority: 'low' });
  },
  makeArtwork,
  afterChunk: pacer(signal),
});

async function makeArtwork(picture: { mime: string; data: Uint8Array }): Promise<AnalysisArtwork> {
  const bytes = new Uint8Array(picture.data);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hash = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  let thumb: Blob | undefined;
  try {
    if (typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(new Blob([bytes], { type: picture.mime }));
      const scale = Math.min(1, THUMB_SIZE / Math.max(bitmap.width, bitmap.height));
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
      const g = canvas.getContext('2d');
      if (g) {
        g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        thumb = await canvas.convertToBlob({ type: 'image/webp', quality: 0.82 });
      }
      bitmap.close();
    }
  } catch {
    // Undecodable art keeps its bytes; lists fall back to them.
  }
  return { hash, mime: picture.mime, data: bytes, ...(thumb ? { thumb } : {}) };
}

async function drain(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const controller = new AbortController();
      running.set(job.id, controller);
      try {
        if (!meter) throw new Error('Analysis worker has no dsp-chain.wasm');
        const output = await runAnalysisJob(job, deps(controller.signal), controller.signal);
        ctx.postMessage({ type: 'result', id: job.id, output });
      } catch (err) {
        if (controller.signal.aborted || isAbortError(err)) continue;
        ctx.postMessage({
          type: 'error',
          id: job.id,
          message: err instanceof Error ? err.message : String(err),
          ...(err instanceof PartialAnalysisError ? { partial: err.partial } : {}),
        });
      } finally {
        running.delete(job.id);
      }
    }
  } finally {
    busy = false;
  }
}

ctx.onmessage = (event) => {
  const msg = event.data;
  switch (msg.type) {
    case 'init':
      try {
        meter = new ProgramMeter(instantiateProgramWasm(msg.wasm), true);
      } catch (err) {
        console.warn('[trackAnalysisWorker] dsp-chain.wasm unusable', err);
      }
      break;
    case 'job':
      queue.push(msg.job);
      void drain();
      break;
    case 'cancel': {
      running.get(msg.id)?.abort();
      const at = queue.findIndex((j) => j.id === msg.id);
      if (at >= 0) queue.splice(at, 1);
      break;
    }
    case 'pace':
      setPace(msg.pace);
      break;
  }
};
