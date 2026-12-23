// Ring / epoch bookkeeping of the engine on the main thread. Each deck holds one entry per
// load (a new `gen`, a new ring); each seek is a new epoch of that ring, numbered here and
// carried to the worker, so the processor's `pos` / `ended` from before it are dropped.

import { abortError, throwIfAborted } from '../../utils/abort';
import type { PlaybackPathInfo } from '../../utils/playbackPath';
import { postWorker, type EngineInstance } from './engineInstance';
import type { ResolvedSource } from './engineSources';

export interface OpenedInfo {
  channels: number;
  sampleRate: number;
  duration: number | null;
}

export interface DeckEntry {
  deck: number;
  gen: number;
  key: string;
  instance: EngineInstance;
  /** Seconds; 0 when unknown. */
  duration: number;
  path: PlaybackPathInfo;
  /** The worker's epoch for this deck (1 = the load, +1 per seek). */
  epoch: number;
  opened: Promise<OpenedInfo>;
  settleOpened: { resolve(info: OpenedInfo): void; reject(err: Error): void };
  wholeBytes: () => Promise<ArrayBuffer>;
  /** Fading out (or past a boundary): the deck is busy until the mixer releases it. */
  releasing: boolean;
  released: Promise<void>;
  settleReleased: () => void;
}

export class DeckBook {
  private genSeq = 0;

  /** Send `resolved` to the worker in `deck`; `opened` settles when the worker opened it. */
  open(inst: EngineInstance, deck: number, resolved: ResolvedSource, key: string, startAt: number, expectedDuration?: number): DeckEntry {
    const previous = inst.decks[deck];
    if (previous) {
      previous.settleOpened.reject(abortError('Deck reused'));
      postWorker(inst, { type: 'cancel', deck, gen: previous.gen });
    }
    let settle!: DeckEntry['settleOpened'];
    const opened = new Promise<OpenedInfo>((resolve, reject) => { settle = { resolve, reject }; });
    opened.catch(() => { /* surfaced where awaited */ });
    let settleReleased!: () => void;
    const released = new Promise<void>((resolve) => { settleReleased = resolve; });
    const entry: DeckEntry = {
      deck,
      gen: ++this.genSeq,
      key,
      instance: inst,
      duration: expectedDuration && expectedDuration > 0 ? expectedDuration : 0,
      path: resolved.path,
      epoch: 1,
      opened,
      settleOpened: settle,
      wholeBytes: resolved.wholeBytes,
      releasing: false,
      released,
      settleReleased,
    };
    inst.decks[deck] = entry;
    const transfer = resolved.worker.kind === 'pcm' ? [resolved.worker.pcm.buffer] : [];
    postWorker(inst, { type: 'load', deck, gen: entry.gen, source: resolved.worker, startAt }, transfer);
    void opened.then((info) => {
      if (info.duration !== null && info.duration > 0) entry.duration = info.duration;
    }, () => {});
    return entry;
  }
}

/** Free the deck (when `entry` still holds it) and cancel its job. */
export function releaseDeck(inst: EngineInstance, entry: DeckEntry): void {
  if (inst.decks[entry.deck] === entry) inst.decks[entry.deck] = null;
  postWorker(inst, { type: 'cancel', deck: entry.deck, gen: entry.gen });
  entry.settleReleased();
}

/** The instance is going away: end every wait on its decks. */
export function abandonDecks(inst: EngineInstance): void {
  for (const entry of inst.decks) {
    entry?.settleOpened.reject(abortError('Engine replaced'));
    entry?.settleReleased();
  }
  inst.decks = [null, null];
}

/** Wait for the worker to open `entry`; aborting `signal` cancels it. */
export async function awaitOpened(entry: DeckEntry, signal: AbortSignal | undefined): Promise<OpenedInfo> {
  if (!signal) return entry.opened;
  throwIfAborted(signal);
  return new Promise<OpenedInfo>((resolve, reject) => {
    const onAbort = () => {
      const inst = entry.instance;
      if (inst.decks[entry.deck] === entry) releaseDeck(inst, entry);
      reject(abortError('Load superseded'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.opened.then(
      (info) => { signal.removeEventListener('abort', onAbort); resolve(info); },
      (err: unknown) => { signal.removeEventListener('abort', onAbort); reject(err instanceof Error ? err : new Error(String(err))); },
    );
  });
}

/** Start a new epoch of `entry`'s ring at `seconds`. */
export function seekDeck(entry: DeckEntry, seconds: number): void {
  entry.epoch += 1;
  postWorker(entry.instance, { type: 'seek', deck: entry.deck, gen: entry.gen, seconds, epoch: entry.epoch });
}

/** Where a processor `pos` / `ended` report says it comes from. */
export interface DeckStamp {
  deck: number;
  gen: number;
  epoch: number;
}

export interface ClockReport extends DeckStamp {
  position: number;
  contextTime: number;
  started: boolean;
}

/** The report is about `entry`'s ring as it is now: not another load's, not from before a seek. */
export function reportsOn(entry: DeckEntry, stamp: DeckStamp): boolean {
  return stamp.deck === entry.deck && stamp.gen === entry.gen && stamp.epoch >= entry.epoch;
}

/** The current track's position: the processor's last report, extrapolated on the context clock. */
export class Playhead {
  private report: ClockReport | null = null;
  /** Position while no fresh report exists (after a load or seek). */
  private held = 0;

  /** Read `position` until the processor reports again. */
  hold(position: number): void {
    this.held = position;
    this.report = null;
  }

  /** A report that passed `reportsOn`. */
  accept(report: ClockReport): void {
    this.report = report;
  }

  /** Seconds into `entry`'s track (0 with none). */
  position(entry: DeckEntry | null, playing: boolean, rate: number): number {
    if (!entry) return 0;
    const r = this.report;
    let position = this.held;
    if (r && reportsOn(entry, r)) {
      position = r.position;
      if (playing && r.started) {
        const elapsed = Math.max(0, entry.instance.context.currentTime - r.contextTime);
        position += elapsed * rate;
      }
    }
    return entry.duration > 0 ? Math.min(position, entry.duration) : position;
  }
}
