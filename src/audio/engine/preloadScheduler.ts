// Deck / gapless scheduling: the successor. It opens on the deck the current track is not
// on and is queued in the mixer behind it (gapless, or a crossfade); a load of the same
// key promotes it, a settings change or a new queue pick withdraws it.

import { abortError, isAbortError, throwIfAborted } from '../../utils/abort';
import {
  DEFAULT_CROSSFADE_MS,
  DEFAULT_GAPLESS_MODE,
  isGaplessActive,
  overlapSeconds,
  type GaplessSettings,
} from '../../types/gapless';
import type { AudioSource, PreloadOptions, PreloadRequest } from '../../types/audio';
import { awaitOpened, releaseDeck, type DeckBook, type DeckEntry } from './deckBook';
import { postProcessor, type EngineInstance } from './engineInstance';
import type { ResolvedSource } from './engineSources';

export interface PreloadState {
  request: PreloadRequest;
  abort: AbortController;
  entry: DeckEntry | null;
  /** Queued in the mixer. */
  queued: boolean;
  /** startPreload is running. */
  running: boolean;
  /** It could not be opened: the engine's load of that track reports why. */
  failed: boolean;
}

/** What the scheduler reads from (and tells) the backend. */
export interface PreloadHost {
  readonly decks: DeckBook;
  instance(): EngineInstance | null;
  current(): DeckEntry | null;
  loading(): boolean;
  resolve(source: AudioSource, signal: AbortSignal): Promise<ResolvedSource>;
  /** `prebuffering` changed. */
  changed(): void;
}

export class PreloadScheduler {
  private state: PreloadState | null = null;
  private gapless: GaplessSettings = { mode: DEFAULT_GAPLESS_MODE, crossfadeMs: DEFAULT_CROSSFADE_MS };
  private active = false;

  constructor(private readonly host: PreloadHost) {}

  get prebuffering(): boolean {
    return this.active;
  }

  preload(request: PreloadRequest, options: PreloadOptions = {}): void {
    const { signal } = options;
    if (signal?.aborted) return;
    if (this.state?.request.key === request.key) return;
    this.clear();
    const abort = new AbortController();
    signal?.addEventListener('abort', () => {
      if (this.state?.abort === abort) this.clear();
    }, { once: true });
    const state: PreloadState = { request, abort, entry: null, queued: false, running: false, failed: false };
    this.state = state;
    this.run(state);
  }

  /** Withdraw the successor and free its deck. */
  clear(): void {
    const pre = this.state;
    if (!pre) return;
    this.state = null;
    pre.abort.abort();
    const entry = pre.entry;
    if (entry && !entry.instance.dead) {
      if (pre.queued) postProcessor(entry.instance, { type: 'unqueue' });
      if (entry !== this.host.current()) releaseDeck(entry.instance, entry);
    }
    this.setPrebuffering(false);
  }

  setGapless(settings: GaplessSettings): void {
    this.gapless = settings;
    if (!isGaplessActive(settings)) this.clear();
    else this.requeue();
  }

  /** The deck a new load takes: never the kept successor's, else not the current track's. */
  freeDeck(inst: EngineInstance): number {
    const keep = this.state?.entry;
    if (keep && keep.instance === inst) return 1 - keep.deck;
    const cur = this.host.current();
    if (cur && cur.instance === inst) return 1 - cur.deck;
    return 0;
  }

  /** The successor, when it is `key` and already in a deck of `inst`. */
  openedFor(key: string, inst: EngineInstance | null): PreloadState | null {
    const pre = this.state;
    return pre?.entry && pre.request.key === key && !pre.entry.instance.dead && pre.entry.instance === inst
      ? pre
      : null;
  }

  /** A load takes over `pre` (from openedFor): it leaves the mixer's queue. */
  promote(pre: PreloadState): DeckEntry {
    const entry = pre.entry!;
    this.state = null;
    pre.queued = false;
    postProcessor(entry.instance, { type: 'unqueue' });
    return entry;
  }

  /** The mixer moved on to `entry`: true when it is still the successor (now consumed). */
  consume(entry: DeckEntry): boolean {
    if (this.state?.entry !== entry) return false;
    this.state = null;
    return true;
  }

  holds(entry: DeckEntry): boolean {
    return this.state?.entry === entry;
  }

  /** The mixer stopped (its queue is gone): returns the deck to keep for the successor. */
  stopped(): DeckEntry | null {
    if (this.state) this.state.queued = false;
    return this.state?.entry ?? null;
  }

  /** `inst` was torn down: the successor goes again on the next requeue. */
  forgetInstance(inst: EngineInstance): void {
    if (this.state?.entry?.instance === inst) {
      this.state.entry = null;
      this.state.queued = false;
    }
  }

  /** Queue the preloaded deck behind the current one (again, after a reload or a settings change). */
  requeue(): void {
    const pre = this.state;
    if (!pre) return;
    const cur = this.host.current();
    if (!pre.entry) {
      // Never placed, or its instance was replaced (graph rebuild, width change): go again.
      if (!pre.running && !pre.failed && !pre.abort.signal.aborted && cur && !this.host.loading()) this.run(pre);
      return;
    }
    const entry = pre.entry;
    if (!cur || entry.instance !== cur.instance || entry.deck === cur.deck) return;
    if (!isGaplessActive(this.gapless)) {
      if (pre.queued) postProcessor(entry.instance, { type: 'unqueue' });
      pre.queued = false;
      return;
    }
    const fadeFrames = Math.round(overlapSeconds(this.gapless) * entry.instance.context.sampleRate);
    postProcessor(entry.instance, { type: 'queue', deck: entry.deck, gen: entry.gen, fadeFrames });
    pre.queued = true;
  }

  private run(state: PreloadState): void {
    state.running = true;
    this.setPrebuffering(true);
    void this.start(state).catch((err) => {
      if (isAbortError(err) || state.abort.signal.aborted) return;
      console.warn('[EngineBackend] preload failed:', err);
      state.failed = true;
      const entry = state.entry;
      state.entry = null;
      if (entry && !entry.instance.dead && entry !== this.host.current()) releaseDeck(entry.instance, entry);
    }).finally(() => {
      state.running = false;
      if (this.state === state || !this.state) this.setPrebuffering(false);
    });
  }

  private async start(state: PreloadState): Promise<void> {
    const signal = state.abort.signal;
    const resolved = await this.host.resolve(state.request.source, signal);
    throwIfAborted(signal);
    // Into the playing instance only: a preload never resizes the graph under the playing
    // track. With none yet (a load in flight), requeue runs it again afterwards.
    const inst = this.host.instance();
    if (!inst || inst.dead || this.host.loading() || !this.host.current()) return;
    await inst.ready;
    const deck = this.freeDeck(inst);
    const occupant = inst.decks[deck];
    if (occupant?.releasing) await occupant.released; // a crossfade still reads it
    throwIfAborted(signal);
    if (this.state !== state || inst.dead || this.host.instance() !== inst) throw abortError('Preload superseded');
    const entry = this.host.decks.open(inst, deck, resolved, state.request.key, 0, state.request.duration);
    state.entry = entry;
    await awaitOpened(entry, signal);
    this.requeue();
  }

  private setPrebuffering(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    this.host.changed();
  }
}
