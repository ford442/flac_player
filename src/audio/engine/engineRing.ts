// One deck's PCM ring between the engine worker (the only writer) and the engine
// processor (the only reader), #294. Imported by both, so the layout is written once.
//
//   SharedArrayBuffer (cross-origin isolated pages):
//     Int32 header (RING_*) | Float64 origin | Float32 interleaved frames (capacity × channels)
//     The worker blocks on RING_READ with Atomics.waitAsync when the ring is full; the
//     processor notifies after it reads. Neither side needs the main thread.
//
//   MessagePort (no isolation): the worker posts transferable chunks straight to the
//     processor; the processor posts back what it consumed, which is the writer's credit.
//
// Positions are frame counters from 0 per ring (one ring per loaded track; a seek
// is a new epoch in the same ring). A seek never moves the reader backwards over
// frames it can see: the writer publishes the epoch, its origin and `readFrom`
// before the first frame of the new epoch, and the reader re-checks the epoch
// after loading the write position (see SharedRingReader.sync).

export const RING_WRITE = 0;
export const RING_READ = 1;
export const RING_CAPACITY = 2;
export const RING_CHANNELS = 3;
/** 1 once the writer finished the current epoch. */
export const RING_ENDED = 4;
export const RING_EPOCH = 5;
/** First frame of the current epoch; the reader jumps here on an epoch change. */
export const RING_READ_FROM = 6;
/** 1 while the writer is parked on RING_READ. */
export const RING_WAITING = 7;
export const RING_HEADER_WORDS = 16;
const ORIGIN_BYTE_OFFSET = RING_HEADER_WORDS * 4;
const DATA_BYTE_OFFSET = ORIGIN_BYTE_OFFSET + 16;

/** Seconds a ring holds at most (MAX_CROSSFADE_MS fits, so a fade can start on time). */
export const RING_SECONDS = 16;
/** Bytes a ring may take (8-channel tracks get fewer seconds). */
export const RING_MAX_BYTES = 16 * 1024 * 1024;

export function ringCapacityFrames(sampleRate: number, channels: number): number {
  const ch = Math.max(1, channels | 0);
  const bySeconds = Math.ceil(Math.max(8000, sampleRate) * RING_SECONDS);
  const byBytes = Math.floor(RING_MAX_BYTES / (4 * ch));
  return Math.max(4096, Math.min(bySeconds, byBytes));
}

export function sharedRingSupported(): boolean {
  return typeof SharedArrayBuffer !== 'undefined'
    && (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
}

export function createSharedRing(capacityFrames: number, channels: number): SharedArrayBuffer {
  const ch = Math.max(1, channels | 0);
  const sab = new SharedArrayBuffer(DATA_BYTE_OFFSET + capacityFrames * ch * 4);
  const header = new Int32Array(sab, 0, RING_HEADER_WORDS);
  header[RING_CAPACITY] = capacityFrames;
  header[RING_CHANNELS] = ch;
  return sab;
}

interface RingViews {
  header: Int32Array;
  origin: Float64Array;
  data: Float32Array;
  capacity: number;
  channels: number;
}

function views(sab: SharedArrayBuffer): RingViews {
  const header = new Int32Array(sab, 0, RING_HEADER_WORDS);
  const capacity = header[RING_CAPACITY]!;
  const channels = header[RING_CHANNELS]!;
  return {
    header,
    origin: new Float64Array(sab, ORIGIN_BYTE_OFFSET, 1),
    data: new Float32Array(sab, DATA_BYTE_OFFSET, capacity * channels),
    capacity,
    channels,
  };
}

// ---------------------------------------------------------------------------
// Messages that carry the port transport (worker ↔ processor)
// ---------------------------------------------------------------------------

/** Worker → processor: frames of one deck's epoch (transferred). */
export interface RingChunkMessage {
  type: 'ring-chunk';
  deck: number;
  gen: number;
  epoch: number;
  pcm: Float32Array;
}

/** Worker → processor: a new epoch (seek) starts; frames before it are dropped. */
export interface RingEpochMessage {
  type: 'ring-epoch';
  deck: number;
  gen: number;
  epoch: number;
  origin: number;
}

/** Worker → processor: the epoch's last frame was sent. */
export interface RingEndMessage {
  type: 'ring-end';
  deck: number;
  gen: number;
  epoch: number;
}

/** Processor → worker: frames read (or dropped) from a port ring. */
export interface RingConsumedMessage {
  type: 'ring-consumed';
  deck: number;
  gen: number;
  epoch: number;
  frames: number;
}

export type PortRingMessage = RingChunkMessage | RingEpochMessage | RingEndMessage;

// ---------------------------------------------------------------------------
// Writer (engine worker)
// ---------------------------------------------------------------------------

export interface RingWriter {
  readonly channels: number;
  readonly capacity: number;
  /** Frames written in the current epoch. */
  readonly written: number;
  /**
   * Start epoch `epoch` (greater than the last) at deck-local frame `origin`; the reader
   * drops what it has not read.
   */
  beginEpoch(origin: number, epoch: number): void;
  /** Write as many whole frames of `pcm` (interleaved) as fit; returns frames written. */
  write(pcm: Float32Array): number;
  /** Resolves when some space frees up (or after a short timeout); rejects on abort. */
  waitForSpace(signal: AbortSignal): Promise<void>;
  /** The epoch's last frame is written. */
  end(): void;
  /** Frames the reader has not consumed yet. */
  pending(): number;
  close(): void;
}

const WAIT_TIMEOUT_MS = 100;

function abortReason(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortReason()); return; }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(abortReason()); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

type WaitAsync = (typed: Int32Array, index: number, value: number, timeout?: number) => { async: boolean; value: Promise<string> | string };

export class SharedRingWriter implements RingWriter {
  readonly channels: number;
  readonly capacity: number;
  private readonly v: RingViews;
  private epochStart = 0;

  constructor(readonly sab: SharedArrayBuffer) {
    this.v = views(sab);
    this.channels = this.v.channels;
    this.capacity = this.v.capacity;
  }

  get written(): number {
    return (Atomics.load(this.v.header, RING_WRITE) - this.epochStart) | 0;
  }

  beginEpoch(origin: number, epoch: number): void {
    const h = this.v.header;
    const write = Atomics.load(h, RING_WRITE);
    this.epochStart = write;
    this.v.origin[0] = origin;
    Atomics.store(h, RING_ENDED, 0);
    Atomics.store(h, RING_READ_FROM, write);
    // Last: the reader takes the epoch as the signal that origin / readFrom are valid.
    Atomics.store(h, RING_EPOCH, epoch);
  }

  pending(): number {
    const h = this.v.header;
    return (Atomics.load(h, RING_WRITE) - Atomics.load(h, RING_READ)) | 0;
  }

  write(pcm: Float32Array): number {
    const h = this.v.header;
    const ch = this.channels;
    const frames = Math.floor(pcm.length / ch);
    const write = Atomics.load(h, RING_WRITE);
    const space = this.capacity - ((write - Atomics.load(h, RING_READ)) | 0);
    const n = Math.max(0, Math.min(frames, space));
    if (n === 0) return 0;
    const at = write % this.capacity;
    const first = Math.min(n, this.capacity - at);
    this.v.data.set(pcm.subarray(0, first * ch), at * ch);
    if (n > first) this.v.data.set(pcm.subarray(first * ch, n * ch), 0);
    Atomics.store(h, RING_WRITE, (write + n) | 0);
    return n;
  }

  async waitForSpace(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw abortReason();
    const h = this.v.header;
    const read = Atomics.load(h, RING_READ);
    Atomics.store(h, RING_WAITING, 1);
    if (this.pending() < this.capacity) {
      Atomics.store(h, RING_WAITING, 0);
      return;
    }
    const waitAsync = (Atomics as unknown as { waitAsync?: WaitAsync }).waitAsync;
    if (waitAsync) {
      const result = waitAsync(h, RING_READ, read, WAIT_TIMEOUT_MS);
      if (result.async) {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(abortReason());
          signal.addEventListener('abort', onAbort, { once: true });
          void (result.value as Promise<string>).then(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      }
    } else {
      // No waitAsync (older engines): poll; Atomics.wait would block seek / cancel messages.
      await delay(10, signal);
    }
    Atomics.store(h, RING_WAITING, 0);
  }

  end(): void {
    Atomics.store(this.v.header, RING_ENDED, 1);
  }

  close(): void {
    /* the processor drops its reference on the next attach */
  }
}

export class PortRingWriter implements RingWriter {
  readonly capacity: number;
  private epoch = 0;
  private sent = 0;
  private consumed = 0;
  private waiters: Array<() => void> = [];

  constructor(
    private readonly port: MessagePort,
    readonly deck: number,
    readonly gen: number,
    readonly channels: number,
    capacityFrames: number,
  ) {
    this.capacity = capacityFrames;
  }

  get written(): number {
    return this.sent;
  }

  /** The worker routes the processor's 'ring-consumed' messages here. */
  onConsumed(msg: RingConsumedMessage): void {
    if (msg.gen !== this.gen || msg.epoch !== this.epoch) return;
    this.consumed += msg.frames;
    const waiters = this.waiters;
    this.waiters = [];
    waiters.forEach((wake) => wake());
  }

  beginEpoch(origin: number, epoch: number): void {
    this.epoch = epoch;
    this.sent = 0;
    this.consumed = 0;
    this.port.postMessage({ type: 'ring-epoch', deck: this.deck, gen: this.gen, epoch: this.epoch, origin } satisfies RingEpochMessage);
    const waiters = this.waiters;
    this.waiters = [];
    waiters.forEach((wake) => wake());
  }

  pending(): number {
    return this.sent - this.consumed;
  }

  write(pcm: Float32Array): number {
    const ch = this.channels;
    const frames = Math.floor(pcm.length / ch);
    const n = Math.max(0, Math.min(frames, this.capacity - this.pending()));
    if (n === 0) return 0;
    // A copy the processor owns (the caller may reuse `pcm`).
    const chunk = pcm.slice(0, n * ch);
    this.port.postMessage(
      { type: 'ring-chunk', deck: this.deck, gen: this.gen, epoch: this.epoch, pcm: chunk } satisfies RingChunkMessage,
      [chunk.buffer],
    );
    this.sent += n;
    return n;
  }

  waitForSpace(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortReason());
    if (this.pending() < this.capacity) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(done, WAIT_TIMEOUT_MS * 5);
      const onAbort = () => { clearTimeout(timer); reject(abortReason()); };
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve();
      }
      this.waiters.push(done);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  end(): void {
    this.port.postMessage({ type: 'ring-end', deck: this.deck, gen: this.gen, epoch: this.epoch } satisfies RingEndMessage);
  }

  close(): void {
    const waiters = this.waiters;
    this.waiters = [];
    waiters.forEach((wake) => wake());
  }
}

// ---------------------------------------------------------------------------
// Reader (engine processor)
// ---------------------------------------------------------------------------

export interface RingSync {
  /** A new epoch started since the last sync: the deck restarts at `origin`. */
  epochChanged: boolean;
  origin: number;
  /** Frames readable now. */
  available: number;
  /** The writer finished this epoch (available is all there will be). */
  ended: boolean;
}

export interface RingReader {
  readonly channels: number;
  /** The writer's epoch the reader is in (1 = the load, +1 per seek); 0 before the first. */
  readonly epoch: number;
  /** Call once per render slice before read(). */
  sync(): RingSync;
  /**
   * Copy up to `frames` frames into `dst` from float `offset` (interleaved); returns
   * frames copied. Allocation-free: the processor calls it every render slice.
   */
  read(dst: Float32Array, offset: number, frames: number): number;
}

function copyFloats(src: Float32Array, from: number, dst: Float32Array, to: number, count: number): void {
  for (let i = 0; i < count; i++) dst[to + i] = src[from + i]!;
}

export class SharedRingReader implements RingReader {
  readonly channels: number;
  private readonly v: RingViews;
  private epochSeen = 0;
  /** No epoch was ever published: nothing to read yet. */
  private live = false;

  constructor(sab: SharedArrayBuffer) {
    this.v = views(sab);
    this.channels = this.v.channels;
  }

  sync(): RingSync {
    const h = this.v.header;
    let epochChanged = false;
    let epoch = Atomics.load(h, RING_EPOCH);
    if (epoch !== this.epochSeen) {
      this.epochSeen = epoch;
      this.live = true;
      epochChanged = true;
      Atomics.store(h, RING_READ, Atomics.load(h, RING_READ_FROM));
      this.wakeWriter();
    }
    const ended = Atomics.load(h, RING_ENDED) === 1;
    const write = Atomics.load(h, RING_WRITE);
    epoch = Atomics.load(h, RING_EPOCH);
    // An epoch published after we loaded the old one: frames past it belong to the
    // new epoch. Read nothing now; the next sync jumps to it.
    const stale = epoch !== this.epochSeen;
    const available = !this.live || stale ? 0 : (write - Atomics.load(h, RING_READ)) | 0;
    return { epochChanged, origin: this.v.origin[0]!, available: Math.max(0, available), ended: ended && !stale && this.live };
  }

  get epoch(): number {
    return this.epochSeen;
  }

  read(dst: Float32Array, offset: number, frames: number): number {
    const h = this.v.header;
    const ch = this.channels;
    const read = Atomics.load(h, RING_READ);
    const available = (Atomics.load(h, RING_WRITE) - read) | 0;
    const n = Math.max(0, Math.min(frames, available, Math.floor((dst.length - offset) / ch)));
    if (n === 0) return 0;
    const cap = this.v.capacity;
    const at = read % cap;
    const first = Math.min(n, cap - at);
    copyFloats(this.v.data, at * ch, dst, offset, first * ch);
    if (n > first) copyFloats(this.v.data, 0, dst, offset + first * ch, (n - first) * ch);
    Atomics.store(h, RING_READ, (read + n) | 0);
    this.wakeWriter();
    return n;
  }

  private wakeWriter(): void {
    const h = this.v.header;
    if (Atomics.load(h, RING_WAITING) === 1) {
      Atomics.store(h, RING_WAITING, 0);
      Atomics.notify(h, RING_READ);
    }
  }
}

/** Credit returned to the writer at least every this many frames. */
const CONSUMED_REPORT_FRAMES = 4096;

export class PortRingReader implements RingReader {
  private chunks: Float32Array[] = [];
  private offset = 0; // floats into chunks[0]
  private queued = 0; // frames
  private epochSeen = 0;
  private origin = 0;
  private ended = false;
  private epochChanged = false;
  private unreported = 0;

  constructor(
    readonly deck: number,
    readonly gen: number,
    readonly channels: number,
    private readonly reply: (msg: RingConsumedMessage) => void,
  ) {}

  /** The processor routes this deck's ring messages here. */
  onMessage(msg: PortRingMessage): void {
    if (msg.gen !== this.gen) return;
    if (msg.type === 'ring-epoch') {
      if (msg.epoch <= this.epochSeen) return;
      this.flushReport();
      this.epochSeen = msg.epoch;
      this.origin = msg.origin;
      this.chunks = [];
      this.offset = 0;
      this.queued = 0;
      this.ended = false;
      this.epochChanged = true;
      return;
    }
    if (msg.epoch !== this.epochSeen) {
      // From a superseded epoch: return the credit so the writer's count stays right.
      if (msg.type === 'ring-chunk') {
        this.reply({ type: 'ring-consumed', deck: this.deck, gen: this.gen, epoch: msg.epoch, frames: msg.pcm.length / this.channels });
      }
      return;
    }
    if (msg.type === 'ring-end') {
      this.ended = true;
      return;
    }
    this.chunks.push(msg.pcm);
    this.queued += msg.pcm.length / this.channels;
  }

  sync(): RingSync {
    const changed = this.epochChanged;
    this.epochChanged = false;
    return { epochChanged: changed, origin: this.origin, available: this.queued, ended: this.ended && this.epochSeen > 0 };
  }

  get epoch(): number {
    return this.epochSeen;
  }

  read(dst: Float32Array, offset: number, frames: number): number {
    const ch = this.channels;
    let want = Math.max(0, Math.min(frames, this.queued, Math.floor((dst.length - offset) / ch))) * ch;
    let at = 0;
    while (want > 0 && this.chunks.length > 0) {
      const head = this.chunks[0]!;
      const take = Math.min(want, head.length - this.offset);
      copyFloats(head, this.offset, dst, offset + at, take);
      at += take;
      want -= take;
      this.offset += take;
      if (this.offset >= head.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    const n = at / ch;
    this.queued -= n;
    this.unreported += n;
    if (this.unreported >= CONSUMED_REPORT_FRAMES || this.queued === 0) this.flushReport();
    return n;
  }

  private flushReport(): void {
    if (this.unreported <= 0) return;
    this.reply({ type: 'ring-consumed', deck: this.deck, gen: this.gen, epoch: this.epochSeen, frames: this.unreported });
    this.unreported = 0;
  }
}
