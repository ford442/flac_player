// The engine worker (#294): every byte → PCM step of the buffered engine, off the main thread.
//
//   flac-url   one streaming GET (Range: bytes=N- for a seek, resumed when it drops),
//              teed into the offline cache when asked
//   flac-blob  slices of a local file / cached Response
//   pcm        frames the page decoded with decodeAudioData (formats the WASM decoder
//              does not read), handed over once
//        ↓
//   FLAC decode (@wasm-audio-decoders/flac, in this thread)
//        ↓
//   fixed-ratio windowed-sinc converter (src/engine/dsp_sinc.h in dsp-chain.wasm) when the
//   file's rate is not the context's; bit-exact pass-through when it is
//        ↓
//   the deck's ring (engineRing.ts): a SharedArrayBuffer the processor reads directly,
//   or transferred chunks over the worker ↔ processor MessagePort. The worker waits on
//   the ring (Atomics.waitAsync / the port's credit), so a blocked page never stalls it
//   and a full ring holds the download back through TCP.
//
// Two decks (0, 1), one job per deck. A load is a new ring; a seek is a new epoch in the
// same ring, starting at a frame where the converter's output grid meets the input
// grid, so the frames after a seek are the frames the continuous stream would have had.

import { FLACDecoder } from '@wasm-audio-decoders/flac';
import {
  createBlobReader,
  createRangeReader,
  streamBody,
  streamFromReader,
  withHead,
  type RangeByteReader,
} from '../utils/rangeFetch';
import { locateFrame, readFlacHeader, syntheticFlacPrefix, type FlacStreamHeader } from '../audio/flacSeek';
import {
  PortRingWriter,
  SharedRingWriter,
  createSharedRing,
  ringCapacityFrames,
  type RingConsumedMessage,
  type RingWriter,
} from '../audio/engine/engineRing';
import type {
  EngineWorkerSource,
  MainToWorker,
  WorkerToMain,
  WorkerToProcessor,
} from '../audio/engine/engineProtocol';
import { instantiateEngineWasm, type EngineWasmExports } from '../audio/engine/engineWasm';
import { createCacheTee } from '../storage/trackCacheTee';
import { STREAMING_THRESHOLD_BYTES } from '../utils/playbackPath';

/** Compressed bytes handed to the decoder at once: one piece's PCM fits well under a ring. */
const DECODE_CHUNK_BYTES = 256 * 1024;
/** Frames copied per step from a whole-track PCM source. */
const PCM_PUSH_FRAMES = 8192;
/** Most frames pulled from the converter at once (dsp_wasm_entry.cpp scratch: 4096 × 8). */
const CONVERTER_PULL_FRAMES = 4096;

interface Pcm {
  channels: number;
  sampleRate: number;
  /** Interleaved. */
  pcm: Float32Array;
}

interface Job {
  deck: number;
  gen: number;
  source: EngineWorkerSource;
  /** The whole load: cancel / a new load of this deck aborts it. */
  abort: AbortController;
  /** Random access (seek). Null for a remote file without Range support. */
  reader: RangeByteReader | null;
  header: FlacStreamHeader | null;
  channels: number;
  /** The file's rate (the ring holds frames at the context rate). */
  fileRate: number;
  writer: RingWriter | null;
  /** The current epoch's decode (a seek aborts it and starts the next). */
  run: AbortController | null;
  running: Promise<void>;
  /** The WASM decoder failed on this track: the rest comes from a native decode. */
  wasmUnusable: boolean;
  native: Promise<Pcm> | null;
  nativeSettle: { resolve(p: Pcm): void; reject(err: Error): void } | null;
  /** Per-job interleave buffer. */
  scratch: Float32Array;
}

let wasm: EngineWasmExports | null = null;
let heap = new Float32Array(0);
let contextRate = 48000;
let shared = false;
let processorPort: MessagePort | null = null;
const jobs: Array<Job | null> = [null, null];

function post(msg: WorkerToMain, transfer: Transferable[] = []): void {
  self.postMessage(msg, transfer);
}

function postProcessor(msg: WorkerToProcessor): void {
  processorPort?.postMessage(msg);
}

function abortErr(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function check(signal: AbortSignal): void {
  if (signal.aborted) throw abortErr();
}

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Ring + converter
// ---------------------------------------------------------------------------

/**
 * Write all of `pcm` (interleaved, context rate) into the job's ring, waiting for space.
 * `pcm` may live in WASM scratch that another deck reuses while this one waits, so what
 * does not fit at once is copied before the first wait.
 */
async function writeRing(job: Job, pcm: Float32Array, signal: AbortSignal): Promise<void> {
  const writer = job.writer!;
  const ch = writer.channels;
  let data = pcm;
  let off = 0;
  let copied = false;
  while (off < data.length) {
    check(signal);
    off += writer.write(off === 0 ? data : data.subarray(off)) * ch;
    if (off >= data.length) return;
    if (!copied) {
      data = data.slice(off);
      off = 0;
      copied = true;
    }
    await writer.waitForSpace(signal);
  }
}

/** Pull everything the converter can produce now into the ring. */
async function drainConverter(job: Job, signal: AbortSignal): Promise<void> {
  const w = wasm!;
  const ch = job.channels;
  for (;;) {
    check(signal);
    const n = w.converter_pull(job.deck, CONVERTER_PULL_FRAMES);
    if (n <= 0) return;
    const at = w.scratch_ptr() >> 2;
    await writeRing(job, heap.subarray(at, at + n * ch), signal);
  }
}

/** Frames at the file's rate → (converter →) ring. */
async function pushPcm(job: Job, pcm: Float32Array, convert: boolean, signal: AbortSignal): Promise<void> {
  if (!convert) {
    await writeRing(job, pcm, signal);
    return;
  }
  const w = wasm!;
  const ch = job.channels;
  let off = 0;
  while (off < pcm.length) {
    check(signal);
    const space = w.converter_space(job.deck);
    if (space > 0) {
      const n = Math.min(space, (pcm.length - off) / ch);
      heap.set(pcm.subarray(off, off + n * ch), w.converter_write_ptr(job.deck) >> 2);
      w.converter_commit(job.deck, n);
      off += n * ch;
    }
    await drainConverter(job, signal);
  }
}

async function finishPcm(job: Job, convert: boolean, signal: AbortSignal): Promise<void> {
  if (convert) {
    wasm!.converter_end(job.deck);
    await drainConverter(job, signal);
  }
  check(signal);
  job.writer!.end();
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y) [x, y] = [y, x % y];
  return x || 1;
}

interface EpochPlan {
  /** First output (context-rate) frame of the epoch. */
  origin: number;
  /** First input (file-rate) frame to feed: the target minus the converter's pre-roll. */
  decodeFrom: number;
  convert: boolean;
}

/**
 * Where an epoch starting near `seconds` begins. Without conversion it is the frame at
 * `seconds`. With conversion the start snaps down to the nearest point where an output
 * frame sits exactly on an input frame (a multiple of outRate/gcd output frames — 160
 * frames, 3.3 ms, for 44.1 → 48 kHz), and the converter gets its taps' worth of input
 * before it: the frames that follow are bit-identical to an unbroken run from 0.
 */
function planEpoch(job: Job, seconds: number, totalFrames: number | null): EpochPlan {
  const inRate = job.fileRate;
  const outRate = contextRate;
  if (inRate === outRate) {
    let target = Math.max(0, Math.round(seconds * inRate));
    if (totalFrames !== null) target = Math.min(target, totalFrames);
    return { origin: target, decodeFrom: target, convert: false };
  }
  const g = gcd(inRate, outRate);
  const inStep = inRate / g;
  const outStep = outRate / g;
  let steps = Math.floor(Math.max(0, Math.round(seconds * outRate)) / outStep);
  if (totalFrames !== null) steps = Math.min(steps, Math.floor(totalFrames / inStep));
  const target = steps * inStep;
  const preroll = wasm!.converter_reset(job.deck, job.channels, inRate, outRate, target);
  return { origin: steps * outStep, decodeFrom: target - preroll, convert: true };
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

function interleave(job: Job, channelData: Float32Array[], frames: number): Float32Array {
  const ch = channelData.length;
  const need = frames * ch;
  if (job.scratch.length < need) job.scratch = new Float32Array(need);
  const out = job.scratch.subarray(0, need);
  for (let c = 0; c < ch; c++) {
    const src = channelData[c]!;
    for (let i = 0, j = c; i < frames; i++, j += ch) out[j] = src[i]!;
  }
  return out;
}

/** Compressed bytes from `startByte` to EOF, in decoder-sized pieces. */
async function* compressedBytes(job: Job, startByte: number, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const source = job.source;
  if (source.kind === 'flac-url') {
    const tee = source.cache && startByte === 0
      ? createCacheTee(source.url, {
        size: source.size,
        contentType: source.contentType,
        maxBytes: STREAMING_THRESHOLD_BYTES,
        onStored: (url, size) => post({ type: 'cached', url, size }),
      })
      : null;
    let finished = false;
    try {
      for await (const chunk of streamBody(source.url, { start: startByte, size: source.size, ranged: source.ranged, signal })) {
        tee?.write(chunk);
        for (let at = 0; at < chunk.byteLength; at += DECODE_CHUNK_BYTES) {
          yield chunk.subarray(at, Math.min(chunk.byteLength, at + DECODE_CHUNK_BYTES));
        }
      }
      finished = true;
    } finally {
      if (finished) tee?.finish();
      else tee?.abort();
    }
    return;
  }
  if (!job.reader) throw new Error('No byte source for this track');
  for await (const chunk of streamFromReader(job.reader, startByte, { signal, chunkSize: DECODE_CHUNK_BYTES })) {
    yield new Uint8Array(chunk);
  }
}

/** Ask the page for a decodeAudioData of the whole track (once per job). */
function nativePcm(job: Job): Promise<Pcm> {
  if (!job.native) {
    job.native = new Promise<Pcm>((resolve, reject) => {
      job.nativeSettle = { resolve, reject };
    });
    job.native.catch(() => { /* surfaced where awaited */ });
    post({ type: 'needNative', deck: job.deck, gen: job.gen });
  }
  return job.native;
}

/** Copy frames [from, end) of a whole-track PCM into the epoch. */
async function pushWholePcm(job: Job, pcm: Pcm, from: number, convert: boolean, signal: AbortSignal): Promise<void> {
  const ch = pcm.channels;
  const total = Math.floor(pcm.pcm.length / ch);
  for (let f = Math.max(0, from); f < total; f += PCM_PUSH_FRAMES) {
    check(signal);
    const end = Math.min(total, f + PCM_PUSH_FRAMES);
    await pushPcm(job, pcm.pcm.subarray(f * ch, end * ch), convert, signal);
  }
}

/** One epoch of a whole-track PCM source (main-thread decodes, the native fallback). */
async function runPcmEpoch(job: Job, pcm: Pcm, seconds: number, epoch: number, signal: AbortSignal): Promise<void> {
  const total = Math.floor(pcm.pcm.length / pcm.channels);
  const plan = planEpoch(job, seconds, total);
  job.writer!.beginEpoch(plan.origin, epoch);
  await pushWholePcm(job, pcm, plan.decodeFrom, plan.convert, signal);
  await finishPcm(job, plan.convert, signal);
}

/** One epoch of a FLAC source: locate the frame, stream, decode, skip to the target. */
async function runFlacEpoch(job: Job, seconds: number, epoch: number, signal: AbortSignal): Promise<void> {
  const header = job.header!;
  const info = header.streamInfo;
  const total = info.totalSamples > 0 ? info.totalSamples : null;
  const plan = planEpoch(job, seconds, total);
  job.writer!.beginEpoch(plan.origin, epoch);

  if (job.wasmUnusable) {
    const pcm = await nativeResult(job, signal);
    await pushWholePcm(job, pcm, Math.round((plan.origin / contextRate) * pcm.sampleRate), false, signal);
    await finishPcm(job, false, signal);
    return;
  }

  let startByte = 0;
  let prefix: Uint8Array | null = null;
  let skip = plan.decodeFrom;
  if (plan.decodeFrom > 0 && job.reader?.seekable) {
    const pos = await locateFrame(job.reader, header, plan.decodeFrom, signal);
    check(signal);
    if (pos) {
      startByte = pos.offset;
      skip = plan.decodeFrom - pos.sample;
      if (startByte > 0) prefix = new Uint8Array(syntheticFlacPrefix(header));
    }
  }

  const decoder = new FLACDecoder();
  try {
    await decoder.ready;
    check(signal);
    const take = async (decoded: { channelData: Float32Array[]; samplesDecoded: number; errors: unknown[] }): Promise<boolean> => {
      check(signal);
      if (decoded.errors.length > 0) return false;
      let frames = decoded.samplesDecoded;
      if (frames <= 0 || decoded.channelData.length === 0) return true;
      if (decoded.channelData.length !== job.channels) throw new Error('FLAC channel count changed mid-stream');
      let pcm = interleave(job, decoded.channelData, frames);
      if (skip > 0) {
        const drop = Math.min(skip, frames);
        skip -= drop;
        frames -= drop;
        if (frames === 0) return true;
        pcm = pcm.subarray(drop * job.channels);
      }
      await pushPcm(job, pcm, plan.convert, signal);
      return true;
    };

    let ok = true;
    if (prefix) ok = await take(await decoder.decode(prefix));
    if (ok) {
      for await (const piece of compressedBytes(job, startByte, signal)) {
        check(signal);
        ok = await take(await decoder.decode(piece));
        if (!ok) break;
      }
    }
    if (ok) ok = await take(await decoder.flush());
    if (ok) {
      await finishPcm(job, plan.convert, signal);
      return;
    }
  } finally {
    decoder.free();
  }

  // @wasm-audio-decoders/flac fails on some valid files: the rest of the epoch comes from
  // the browser's decode (at the context rate), from the first frame not yet written.
  job.wasmUnusable = true;
  console.warn('[engineWorker] WASM FLAC decode errors; continuing from a native decode', { deck: job.deck });
  const pcm = await nativeResult(job, signal);
  const from = Math.round(((plan.origin + job.writer!.written) / contextRate) * pcm.sampleRate);
  // The converter's pending output is dropped: the native PCM is already at the context rate.
  await pushWholePcm(job, pcm, from, false, signal);
  await finishPcm(job, false, signal);
}

async function nativeResult(job: Job, signal: AbortSignal): Promise<Pcm> {
  const pcm = await nativePcm(job);
  check(signal);
  if (pcm.sampleRate !== contextRate || pcm.channels !== job.channels) {
    throw new Error(`native decode returned ${pcm.channels} ch @ ${pcm.sampleRate} Hz, expected ${job.channels} ch @ ${contextRate} Hz`);
  }
  return pcm;
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

/** Open the source: header, format, random access. */
async function openJob(job: Job, signal: AbortSignal): Promise<{ duration: number | null; bits: number | null }> {
  const source = job.source;
  if (source.kind === 'pcm') {
    job.channels = source.channels;
    job.fileRate = source.sampleRate;
    const frames = Math.floor(source.pcm.length / Math.max(1, source.channels));
    return { duration: source.sampleRate > 0 ? frames / source.sampleRate : null, bits: null };
  }
  if (source.kind === 'flac-blob') {
    job.reader = createBlobReader(source.blob);
  } else if (source.ranged && source.size !== null) {
    job.reader = withHead(createRangeReader({
      url: source.url,
      contentLength: source.size,
      acceptsRanges: true,
      contentType: source.contentType,
    }), source.head);
  }
  let header = source.kind === 'flac-url' ? source.header : null;
  if (!header && job.reader) header = await readFlacHeader(job.reader, signal);
  check(signal);
  if (!header) throw new Error('FLAC header unreadable (no STREAMINFO in the first bytes)');
  const info = header.streamInfo;
  if (!(info.channels >= 1 && info.channels <= 8) || !(info.sampleRate > 0)) {
    throw new Error(`Unsupported FLAC format: ${info.channels} ch @ ${info.sampleRate} Hz`);
  }
  job.header = header;
  job.channels = info.channels;
  job.fileRate = info.sampleRate;
  return {
    duration: info.totalSamples > 0 ? info.totalSamples / info.sampleRate : null,
    bits: info.bitsPerSample || null,
  };
}

function createWriter(job: Job): RingWriter {
  const capacity = ringCapacityFrames(contextRate, job.channels);
  if (shared) {
    const sab = createSharedRing(capacity, job.channels);
    postProcessor({ type: 'attach', deck: job.deck, gen: job.gen, channels: job.channels, sab });
    return new SharedRingWriter(sab);
  }
  postProcessor({ type: 'attach', deck: job.deck, gen: job.gen, channels: job.channels, sab: null });
  return new PortRingWriter(processorPort!, job.deck, job.gen, job.channels, capacity);
}

/** Start (or restart, for a seek) the job's decode at `seconds`. */
/**
 * Start epoch `epoch` (1 = the load, the main thread's count after that) at `seconds`. A
 * seek that a later one aborts never publishes, so the number comes from the main thread:
 * its position reports and 'ended' are matched against the same count.
 */
function startEpoch(job: Job, seconds: number, epoch: number): void {
  job.run?.abort();
  const run = new AbortController();
  job.run = run;
  const onLoadAbort = () => run.abort();
  job.abort.signal.addEventListener('abort', onLoadAbort, { once: true });
  const previous = job.running;
  job.running = (async () => {
    // One decode per deck at a time: the old epoch lets go of the converter and the
    // ring before the new one resets them.
    await previous.catch(() => {});
    check(run.signal);
    const source = job.source;
    if (source.kind === 'pcm') await runPcmEpoch(job, source, seconds, epoch, run.signal);
    else await runFlacEpoch(job, seconds, epoch, run.signal);
  })().catch((err) => {
    if (isAbort(err) || run.signal.aborted) return;
    // Mid-track (a network drop, a corrupt frame): what was decoded plays out, then the
    // deck ends like a short file, so the queue moves on instead of stalling.
    job.writer?.end();
    post({ type: 'error', deck: job.deck, gen: job.gen, message: messageOf(err) });
  }).finally(() => {
    job.abort.signal.removeEventListener('abort', onLoadAbort);
  });
}

function cancelJob(deck: number): void {
  const job = jobs[deck];
  if (!job) return;
  jobs[deck] = null;
  job.abort.abort();
  job.writer?.close();
  job.nativeSettle?.reject(abortErr());
}

async function load(deck: number, gen: number, source: EngineWorkerSource, startAt: number): Promise<void> {
  cancelJob(deck);
  const job: Job = {
    deck,
    gen,
    source,
    abort: new AbortController(),
    reader: null,
    header: null,
    channels: 2,
    fileRate: contextRate,
    writer: null,
    run: null,
    running: Promise.resolve(),
    wasmUnusable: false,
    native: null,
    nativeSettle: null,
    scratch: new Float32Array(0),
  };
  jobs[deck] = job;
  const signal = job.abort.signal;
  try {
    const { duration, bits } = await openJob(job, signal);
    check(signal);
    job.writer = createWriter(job);
    post({
      type: 'opened',
      deck,
      gen,
      channels: job.channels,
      sampleRate: job.fileRate,
      bitsPerSample: bits,
      duration,
      seekable: true,
    });
    startEpoch(job, Math.max(0, startAt), 1);
  } catch (err) {
    if (isAbort(err) || signal.aborted) return;
    if (jobs[deck] === job) jobs[deck] = null;
    post({ type: 'error', deck, gen, message: messageOf(err) });
  }
}

function jobFor(deck: number, gen: number): Job | null {
  const job = jobs[deck];
  return job && job.gen === gen ? job : null;
}

function onProcessorMessage(msg: RingConsumedMessage): void {
  if (msg.type !== 'ring-consumed') return;
  const writer = jobFor(msg.deck, msg.gen)?.writer;
  if (writer instanceof PortRingWriter) writer.onConsumed(msg);
}

self.onmessage = (e: MessageEvent<MainToWorker>) => {
  const msg = e.data;
  switch (msg.type) {
    case 'init':
      try {
        wasm = instantiateEngineWasm(msg.wasm);
        heap = new Float32Array(wasm.memory.buffer);
        contextRate = msg.sampleRate;
        shared = msg.shared;
        processorPort = msg.port;
        processorPort.onmessage = (ev: MessageEvent<RingConsumedMessage>) => onProcessorMessage(ev.data);
        post({ type: 'ready' });
      } catch (err) {
        post({ type: 'error', deck: -1, gen: -1, message: messageOf(err) });
      }
      break;
    case 'load':
      void load(msg.deck, msg.gen, msg.source, msg.startAt);
      break;
    case 'seek': {
      const job = jobFor(msg.deck, msg.gen);
      if (job?.writer) startEpoch(job, Math.max(0, msg.seconds), msg.epoch);
      break;
    }
    case 'cancel':
      if (jobFor(msg.deck, msg.gen)) cancelJob(msg.deck);
      break;
    case 'native': {
      const job = jobFor(msg.deck, msg.gen);
      job?.nativeSettle?.resolve({ channels: msg.channels, sampleRate: msg.sampleRate, pcm: msg.pcm });
      break;
    }
    case 'native-failed': {
      const job = jobFor(msg.deck, msg.gen);
      if (job) {
        job.nativeSettle?.reject(new Error(msg.message));
        job.native = null;
      }
      break;
    }
    default:
      return msg satisfies never;
  }
};

export {};
