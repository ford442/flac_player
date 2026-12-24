// The buffered engine (#294): the `engine` output.
//
//   main thread (this file)      probe, pick the deck, say start / queue / play / rate
//   engine worker                fetch / Blob reads → FLAC decode → sinc resample → deck ring
//   engine processor (worklet)   two deck rings → two-deck WASM mixer → W channels
//                                → AudioContextManager input → dsp-chain → analyser → speakers
//
// The main thread is not in the data path: a ring is a SharedArrayBuffer the worker writes
// and the processor reads, or (without cross-origin isolation) chunks the worker posts to
// the processor over their own MessagePort. A busy page cannot starve playback.
//
// Two decks. A load goes to a free deck and starts there; the successor (preload) goes
// to the other deck and is queued in the mixer, which plays it from the sample after the
// current track's last (gapless, whatever their rates or channel counts: the worker
// resamples to the context rate and the mixer maps channels) or crossfades it in
// (equal-power, in the same render). When the engine then loads the successor, the
// preload is promoted instead of loaded again.
//
// Formats the WASM FLAC decoder does not read are decoded by the browser
// (decodeAudioData) and handed to the worker as PCM, into the same ring and mixer.
//
// The main-thread parts: engineSources.ts (what the worker decodes), engineInstance.ts
// (node + worker and their protocol, engineProtocol.ts), deckBook.ts (ring / epoch
// bookkeeping and the playhead), preloadScheduler.ts (the successor). This file is the
// AudioBackend over them.

import { AudioContextManager, isAudioContextSinkSupported, sharedAudioContextManager } from '../AudioContextManager';
import { throwIfAborted } from '../../utils/abort';
import type { PlaybackPathInfo } from '../../utils/playbackPath';
import type { GaplessSettings } from '../../types/gapless';
import type {
  AudioBackend,
  AudioBackendCapabilities,
  AudioPlaybackState,
  AudioSource,
  BackendLoadOptions,
  DecodedPcmView,
  PreloadOptions,
  PreloadRequest,
  SyncClock,
  TransitionBeats,
} from '../../types/audio';
import { BaseAudioBackend } from '../backends/BaseAudioBackend';
import { abandonDecks, awaitOpened, DeckBook, Playhead, releaseDeck, reportsOn, seekDeck, type DeckEntry, type DeckStamp } from './deckBook';
import {
  closeEngineInstance,
  createEngineInstance,
  ENGINE_UNSUPPORTED,
  engineSupported,
  entryFor,
  postProcessor,
  postWorker,
  type EngineInstance,
} from './engineInstance';
import type { ProcessorToMain } from './engineProtocol';
import { sharedRingSupported } from './engineRing';
import { resolveSource } from './engineSources';
import { PreloadScheduler, type PreloadState } from './preloadScheduler';

export { engineSupported };

/** State reports to the engine while playing (the clock extrapolates between them). */
const STATE_REPORT_MS = 250;

export interface EngineBackendOptions {
  /**
   * Worker → processor transport: SharedArrayBuffer rings (default when the page is
   * cross-origin isolated) or transferred chunks over a MessagePort (`false`).
   */
  sharedRing?: boolean;
}

/** Counters exposed for diagnostics and the acceptance tests. */
export interface EngineStats {
  /** Times a primed deck had no frame when the mixer needed one. */
  underruns: number;
  /** Output frames those underruns filled with silence. */
  underrunFrames: number;
  transport: 'shared' | 'port';
}

export class EngineBackend extends BaseAudioBackend implements AudioBackend {
  private inst: EngineInstance | null = null;
  private readonly decks = new DeckBook();
  /** The audible (or loaded) track. */
  private current: DeckEntry | null = null;
  private readonly preloads: PreloadScheduler;
  private playing = false;
  /** The current track's mixer stream ended (nothing followed). */
  private ended = false;
  private loading = false;
  private rate = 1;
  private preservePitch = true;
  private readonly playhead = new Playhead();
  private lastStateReport = 0;
  private stats: EngineStats;
  private tapListener: ((pcm: Float32Array, channels: number) => void) | null = null;
  private readonly unsubscribeGraph: () => void;
  private readonly shared: boolean;

  constructor(
    private readonly manager: AudioContextManager = sharedAudioContextManager,
    options: EngineBackendOptions = {},
  ) {
    super();
    this.shared = (options.sharedRing ?? true) && sharedRingSupported();
    this.stats = { underruns: 0, underrunFrames: 0, transport: this.shared ? 'shared' : 'port' };
    this.preloads = new PreloadScheduler({
      decks: this.decks,
      instance: () => this.inst,
      current: () => this.current,
      loading: () => this.loading,
      resolve: (source, signal) => resolveSource(manager, source, signal),
      changed: () => this.notifyStateChange(),
    });
    // The old context is closed: its node and decks are gone. The engine reloads the
    // current track at its clock (#258 rule 3); a preload is issued again after that load.
    this.unsubscribeGraph = manager.subscribeGraphRecreated(() => {
      this.dropInstance();
      this.current = null;
      this.playing = false;
    });
  }

  async initialize(): Promise<void> {
    /* the graph and the engine start with the first load */
  }

  // ---------------------------------------------------------------------------
  // Instance (worklet node + worker), one per context and graph width
  // ---------------------------------------------------------------------------

  private async ensureInstance(): Promise<EngineInstance> {
    if (!engineSupported()) throw new Error(ENGINE_UNSUPPORTED);
    const context = this.manager.getContext();
    const width = this.manager.getGraphWidth();
    let inst = this.inst;
    if (inst && (inst.dead || inst.context !== context || inst.width !== width)) {
      this.dropInstance();
      inst = null;
    }
    if (!inst) {
      inst = this.createInstance(context, width);
      this.inst = inst;
    }
    try {
      await inst.ready;
    } catch (err) {
      if (this.inst === inst) this.dropInstance();
      throw err;
    }
    return inst;
  }

  private createInstance(context: AudioContext, width: number): EngineInstance {
    return createEngineInstance({
      manager: this.manager,
      context,
      width,
      shared: this.shared,
      isCurrent: (entry) => entry === this.current,
      onProcessor: (inst, msg) => this.onProcessor(inst, msg),
      onConnected: (inst) => {
        postProcessor(inst, { type: 'rate', rate: this.rate });
        if (this.tapListener) postProcessor(inst, { type: 'tap', enabled: true });
      },
    });
  }

  private dropInstance(): void {
    const inst = this.inst;
    this.inst = null;
    if (!inst) return;
    inst.dead = true;
    abandonDecks(inst);
    closeEngineInstance(inst);
    if (this.current?.instance === inst) this.current = null;
    this.preloads.forgetInstance(inst);
  }

  // ---------------------------------------------------------------------------
  // Processor reports
  // ---------------------------------------------------------------------------

  /** A `pos` / `ended` about the current track as it is now; else null. */
  private reportedEntry(inst: EngineInstance, stamp: DeckStamp): DeckEntry | null {
    const cur = this.current;
    return cur && cur.instance === inst && reportsOn(cur, stamp) ? cur : null;
  }

  private onProcessor(inst: EngineInstance, msg: ProcessorToMain): void {
    if (inst.dead) return;
    switch (msg.type) {
      case 'pos': {
        if (!this.reportedEntry(inst, msg)) return;
        this.playhead.accept({ deck: msg.deck, gen: msg.gen, epoch: msg.epoch, position: msg.position, contextTime: msg.contextTime, started: msg.started });
        const now = performance.now();
        if (now - this.lastStateReport >= STATE_REPORT_MS) {
          this.lastStateReport = now;
          this.notifyStateChange();
        }
        break;
      }
      case 'started':
        this.notifyStateChange();
        break;
      case 'transition':
        this.onTransition(inst, msg.deck, msg.gen, msg.kind === 'beat-sync');
        break;
      case 'released': {
        // The previous deck is silent: let its job go.
        const entry = entryFor(inst, msg.deck, msg.gen);
        if (entry && entry !== this.current && !this.preloads.holds(entry)) releaseDeck(inst, entry);
        break;
      }
      case 'ended': {
        // The end of the epoch before a seek is dropped: the deck is already restarting elsewhere.
        const cur = this.reportedEntry(inst, msg);
        if (!cur) return;
        this.ended = true;
        this.playing = false;
        postProcessor(inst, { type: 'playing', playing: false });
        this.playhead.hold(cur.duration || this.positionNow());
        this.notifyStateChange();
        this.onEndedCallback?.();
        break;
      }
      case 'underrun':
        this.stats = { ...this.stats, underruns: msg.count, underrunFrames: msg.frames };
        break;
      case 'tap':
        this.tapListener?.(msg.pcm, msg.channels);
        break;
      case 'ready':
      case 'failed':
        break;
      default:
        return msg satisfies never;
    }
  }

  /** The mixer's playhead entered the queued deck; `midTrack`: the previous one has not ended yet. */
  private onTransition(inst: EngineInstance, deck: number, gen: number, midTrack: boolean): void {
    const entry = entryFor(inst, deck, gen);
    if (!entry || !this.preloads.consume(entry)) {
      // The successor was withdrawn after the mixer had already read into it: end the
      // previous track here instead, so the engine loads what the queue says now.
      postProcessor(inst, { type: 'stop' });
      if (entry) releaseDeck(inst, entry);
      this.ended = true;
      this.playing = false;
      this.notifyStateChange();
      this.onEndedCallback?.();
      return;
    }
    const previous = this.current;
    this.current = entry;
    this.ended = false;
    this.playhead.hold(0);
    if (previous && previous !== entry && previous.instance === inst) {
      // The deck stays busy until 'released': a crossfade still reads the ring. Its frames
      // are all in there already when the mixer saw its end, so the job can go; a fade on
      // the beat starts earlier, and the job goes with the deck.
      previous.releasing = true;
      if (!midTrack) postWorker(inst, { type: 'cancel', deck: previous.deck, gen: previous.gen });
    }
    this.notifyStateChange();
    this.onEndedCallback?.({ alreadyPlayingNext: true });
  }

  // ---------------------------------------------------------------------------
  // AudioBackend: loading
  // ---------------------------------------------------------------------------

  async load(source: AudioSource, options: BackendLoadOptions = {}): Promise<void> {
    const { signal } = options;
    throwIfAborted(signal);
    // Fail closed before any fetch or context: there is no main-thread fallback.
    if (!engineSupported()) throw new Error(ENGINE_UNSUPPORTED);
    const key = options.key ?? ('url' in source ? source.url : 'blob' in source ? source.name : source.name ?? '');
    const startAt = Math.max(0, options.startAt ?? 0);
    this.loading = true;
    try {
      const pre = this.preloads.openedFor(key, this.inst);
      if (pre) {
        await this.promote(pre, startAt, signal);
        return;
      }
      const resolved = await resolveSource(this.manager, source, signal);
      throwIfAborted(signal);
      await this.manager.ensureForTrack({
        channels: resolved.channels ?? undefined,
        sampleRate: resolved.sampleRate ?? undefined,
      });
      throwIfAborted(signal);
      const inst = await this.ensureInstance();
      throwIfAborted(signal);
      const entry = this.decks.open(inst, this.preloads.freeDeck(inst), resolved, key, startAt, options.expectedDuration);
      await awaitOpened(entry, signal);
      this.becomeCurrent(inst, entry, startAt);
    } finally {
      this.loading = false;
    }
    this.preloads.requeue();
  }

  /** The successor is already in a deck: start it there (and seek when asked). */
  private async promote(pre: PreloadState, startAt: number, signal: AbortSignal | undefined): Promise<void> {
    const entry = this.preloads.promote(pre);
    await awaitOpened(entry, signal);
    if (startAt > 0) seekDeck(entry, startAt);
    this.becomeCurrent(entry.instance, entry, startAt);
  }

  private becomeCurrent(inst: EngineInstance, entry: DeckEntry, startAt: number): void {
    const previous = this.current;
    if (previous && previous !== entry && previous.instance === inst && inst.decks[previous.deck] === previous) {
      releaseDeck(inst, previous);
    }
    this.current = entry;
    this.ended = false;
    this.playhead.hold(startAt);
    postProcessor(inst, { type: 'start', deck: entry.deck, gen: entry.gen });
    postProcessor(inst, { type: 'playing', playing: this.playing });
    this.reportRate();
    this.notifyStateChange();
  }

  preload(request: PreloadRequest, options: PreloadOptions = {}): void {
    this.preloads.preload(request, options);
  }

  clearPreload(): void {
    this.preloads.clear();
  }

  override setTransitionBeats(key: string, beats: TransitionBeats): void {
    this.preloads.setBeats(key, beats);
  }

  setGaplessSettings(settings: GaplessSettings): void {
    this.preloads.setGapless(settings);
  }

  // ---------------------------------------------------------------------------
  // AudioBackend: transport
  // ---------------------------------------------------------------------------

  async play(): Promise<void> {
    const cur = this.current;
    if (!cur) return;
    await this.manager.resume(); // suspended (idle / autoplay) or interrupted (iOS)
    if (this.current !== cur) return;
    if (this.ended) {
      // Replay from the start (repeat one).
      this.seek(0);
    }
    this.playhead.hold(this.positionNow());
    this.playing = true;
    postProcessor(cur.instance, { type: 'playing', playing: true });
    this.notifyStateChange();
  }

  pause(): void {
    const cur = this.current;
    if (!cur || !this.playing) return;
    this.playhead.hold(this.positionNow());
    this.playing = false;
    postProcessor(cur.instance, { type: 'playing', playing: false });
    this.notifyStateChange();
  }

  /** Silence and forget the current track. A preloaded successor stays (load() may promote it). */
  stop(): void {
    this.playing = false;
    this.current = null;
    this.ended = false;
    this.playhead.hold(0);
    const inst = this.inst;
    if (inst && !inst.dead) {
      postProcessor(inst, { type: 'playing', playing: false });
      postProcessor(inst, { type: 'stop' });
      const keep = this.preloads.stopped();
      for (const entry of inst.decks) {
        if (entry && entry !== keep) releaseDeck(inst, entry);
      }
    }
    this.notifyStateChange();
  }

  seek(seconds: number): void {
    const cur = this.current;
    if (!cur || cur.instance.dead) return;
    const target = Math.max(0, cur.duration > 0 ? Math.min(seconds, cur.duration) : seconds);
    this.ended = false;
    this.playhead.hold(target);
    seekDeck(cur, target);
    // The mixer restarts the deck at the new epoch; re-queue the successor behind it.
    this.preloads.requeue();
    this.notifyStateChange();
  }

  setVolume(volume: number): void {
    this.manager.setVolume(volume);
  }

  /** Varispeed in the mixer (windowed sinc); with pitch hold the dsp-chain transposes back. */
  setPlaybackRate(rate: number, preservePitch = true): void {
    const clamped = Number.isFinite(rate) && rate > 0 ? Math.max(0.25, Math.min(4, rate)) : 1;
    this.playhead.hold(this.positionNow());
    this.rate = clamped;
    this.preservePitch = preservePitch;
    if (this.inst) postProcessor(this.inst, { type: 'rate', rate: clamped });
    this.reportRate();
  }

  private reportRate(): void {
    this.manager.setSourceRate(this.rate, this.preservePitch, 'graph');
  }

  setEQGains(gains: number[]): void {
    this.manager.setEQGains(gains);
  }

  setReplayGainLinear(linear: number): void {
    this.manager.setReplayGainLinear(linear);
  }

  setReplayGainLimiter(enabled: boolean): void {
    this.manager.setReplayGainLimiter(enabled);
  }

  getAnalyser(): AnalyserNode | null {
    return this.manager.getAnalyser();
  }

  // ---------------------------------------------------------------------------
  // AudioBackend: state
  // ---------------------------------------------------------------------------

  /** Seconds into the current track. */
  private positionNow(): number {
    return this.playhead.position(this.current, this.playing, this.rate);
  }

  getState(): AudioPlaybackState {
    const cur = this.current;
    return {
      isPlaying: Boolean(cur) && this.playing && !this.ended,
      currentTime: this.positionNow(),
      duration: cur?.duration ?? 0,
      isLoading: this.loading,
      prebufferingNext: this.preloads.prebuffering,
    };
  }

  getCapabilities(): AudioBackendCapabilities {
    const playable = engineSupported();
    return {
      playable,
      seek: playable,
      playbackRate: playable,
      pitchHold: this.manager.pitchHoldAvailable(),
      gapless: playable,
      crossfade: playable,
      beatSync: playable,
      sinkId: isAudioContextSinkSupported(),
      localFiles: playable,
    };
  }

  getPlaybackPath(): PlaybackPathInfo | null {
    return this.current?.path ?? null;
  }

  getDecodedPcm(): DecodedPcmView | null {
    return null;
  }

  getSyncClock(): SyncClock | null {
    return null;
  }

  protected override notifyStateChange(override?: AudioPlaybackState): void {
    if (this.guardDestroyed() || !this.onStateChange) return;
    this.lastStateReport = performance.now();
    this.onStateChange(override ?? this.getState());
  }

  // ---------------------------------------------------------------------------
  // Diagnostics
  // ---------------------------------------------------------------------------

  getEngineStats(): EngineStats {
    return { ...this.stats };
  }

  /** Every rendered block of the processor's output (pre-DSP), W-interleaved; null stops it. */
  setOutputTap(listener: ((pcm: Float32Array, channels: number) => void) | null): void {
    this.tapListener = listener;
    if (this.inst && !this.inst.dead) postProcessor(this.inst, { type: 'tap', enabled: Boolean(listener) });
  }

  /** The engine instance's graph width and transport (tests). */
  getEngineInfo(): { width: number; sampleRate: number } | null {
    const inst = this.inst;
    return inst && !inst.dead ? { width: inst.width, sampleRate: inst.context.sampleRate } : null;
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubscribeGraph();
    this.clearPreload();
    this.dropInstance();
    this.current = null;
  }
}
