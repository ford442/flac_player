// Playback engine (#258): the one owner of the audio backend, the queue cursor,
// load tokens and the playback clock. The UI, Media Session, listening rooms and
// keyboard shortcuts change playback only through its commands; React reads the
// store it writes. Plain TypeScript, no React.
//
// Rules it enforces:
//   1. One audible path: every load stops the current one first.
//   2. Every load gets a token and an AbortController; stale results are dropped
//      and backend loads never overlap.
//   3. An audio-graph rebuild reloads the current track at the clock position.
//   4. 'ended' counts only from the live backend while its track is loaded.
//   5. The clock lives here; persistence and rAF readers sample `clock.now()`.
//   6. Only library tracks reach library endpoints (`recordPlay`).
//
// This class is the façade. Its parts: loadPipeline.ts (rule 2), queueCursor.ts (queue
// edits, next / previous, the preloaded successor) and outputSwitch.ts (the live
// backend, output and listening-room switching).

import type { AudioBackend, AudioBackendCapabilities, AudioOutputMode, AudioPlaybackState, DecodedPcmView, SyncClock } from '../types/audio';
import type { BeatGrid } from '../analysis/musical';
import type { PlaylistTrack } from '../types/library';
import type { RepeatMode } from '../storage/queueStorage';
import { isGaplessActive, type GaplessSettings, type TrackTransitionEvent } from '../types/gapless';
import type { ReplayGainSettings } from '../utils/replayGain';
import { DEFAULT_GAPLESS_MODE, DEFAULT_CROSSFADE_MS } from '../types/gapless';
import { DEFAULT_REPLAYGAIN_MODE } from '../utils/replayGain';
import { isAbortError } from '../utils/abort';
import { applyReplayGainToPlayer } from '../hooks/useReplayGainApplication';
import { hasReplayGainMetadata } from '../utils/replayGain';
import { isLibraryTrack } from '../types/track';
import {
  notify,
  patchClock,
  patchQueue,
  patchSettings,
  patchTransport,
  reportError,
  type PlayerStore,
  type QueueState,
  type TransportState,
} from './playerStore';
import { canTransition, hasLoadedTrack, type TransportStatus } from './transport';
import { LoadPipeline, loadIntoBackend } from './loadPipeline';
import { OutputSwitch, type ListeningSyncMode, type ResumePoint } from './outputSwitch';
import { QueueCursor } from './queueCursor';

export type { ListeningSyncMode };

export interface LoadOptions {
  /** Start playback once loaded (default true). */
  autoplay?: boolean;
  /** Seek here after loading (seconds); wins over `restorePosition`. */
  startAt?: number;
  /** Resume the saved position for this track (default true). */
  restorePosition?: boolean;
  /** Queue slot the track plays from; moves the queue cursor. */
  index?: number;
  /** Internal reload (graph rebuild, engine switch): no toast, no play count. */
  silent?: boolean;
}

export interface EngineAudioSettings {
  eqGains: number[];
  playbackRate: number;
  /** Keep the original pitch at any rate (default); false = varispeed. */
  preservePitch: boolean;
  gapless: GaplessSettings;
  replayGain: ReplayGainSettings;
}

export const DEFAULT_ENGINE_AUDIO: EngineAudioSettings = {
  eqGains: [],
  playbackRate: 1,
  preservePitch: true,
  gapless: { mode: DEFAULT_GAPLESS_MODE, crossfadeMs: DEFAULT_CROSSFADE_MS },
  replayGain: { mode: DEFAULT_REPLAYGAIN_MODE, limiterEnabled: false },
};

/** What play() did: `blocked` means the browser's autoplay policy refused (needs a click). */
export type PlayResult = 'playing' | 'blocked' | 'pending' | 'idle';

/** Everything the engine touches outside itself; `engineDeps.ts` has the browser wiring. */
export interface EngineDeps {
  createBackend(mode: AudioOutputMode): Promise<AudioBackend>;
  subscribeGraphRecreated(listener: () => void): () => void;
  /**
   * Called synchronously from user-initiated play commands, before any await, so
   * the audio context is created / resumed inside the gesture (WebKit).
   */
  unlockAudio(): void;
  /** Transport is playing or loading: keep the audio context running (else it idles out). */
  setPlaybackActive(active: boolean): void;
  /** URLs to try in order (fast mirror first). */
  candidateUrls(url: string): string[];
  recordPlay(trackId: string): void;
  /**
   * Fill in ReplayGain fields the catalog lacks (reads the file's tags through the shared
   * probe). Only called when ReplayGain is on; a load never waits for it.
   */
  enrichReplayGain(track: PlaylistTrack, signal?: AbortSignal): Promise<PlaylistTrack>;
  /** Build a `local` track from a dropped or picked file. */
  readLocalFile(file: File): Promise<PlaylistTrack>;
  /** The `File` behind a `local` track: a dropped file, or one reopened from a granted folder (#284). */
  resolveLocalFile(track: PlaylistTrack): Promise<File>;
  readSavedPosition(trackId: string): number | null;
  /** The track's measured beat grid (with a tapped tempo applied), when the catalog has one. */
  readBeatGrid(track: PlaylistTrack): Promise<BeatGrid | null>;
  /** projectM PCM feed (reads the post-DSP analysis ring); returns its detach function. */
  attachVisualizerFeed(): () => void;
  onTrackChange(): void;
  /** Monotonic milliseconds. */
  now(): number;
}

/** Store clock updates at most this often (React readers); rAF reads `clock.now()`. */
export const CLOCK_PUBLISH_MS = 250;
/** A position change this far from the extrapolated clock is a seek, not drift. */
const CLOCK_JUMP_S = 1;

interface ClockSample {
  position: number;
  duration: number;
  playing: boolean;
  /** `deps.now()` when sampled. */
  at: number;
}

export { isAbortError };

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** Statuses during which the audio graph must keep running. */
function isAudible(status: TransportStatus): boolean {
  return status === 'playing' || status === 'loading';
}

function sameGapless(a: GaplessSettings, b: GaplessSettings): boolean {
  return a.mode === b.mode && a.crossfadeMs === b.crossfadeMs && a.beatSyncBars === b.beatSyncBars;
}

function sameReplayGain(a: ReplayGainSettings, b: ReplayGainSettings): boolean {
  return a.mode === b.mode
    && a.limiterEnabled === b.limiterEnabled
    && (a.preampDb ?? 0) === (b.preampDb ?? 0)
    && (a.untaggedPreampDb ?? 0) === (b.untaggedPreampDb ?? 0);
}

/** Only the ReplayGain fields of a track (what an enrichment adds). */
function replayGainFieldsOf(track: PlaylistTrack): Partial<PlaylistTrack> {
  const fields: Partial<PlaylistTrack> = {};
  if (track.replaygain_track_db !== undefined) fields.replaygain_track_db = track.replaygain_track_db;
  if (track.replaygain_album_db !== undefined) fields.replaygain_album_db = track.replaygain_album_db;
  if (track.replaygain_track_peak !== undefined) fields.replaygain_track_peak = track.replaygain_track_peak;
  if (track.replaygain_album_peak !== undefined) fields.replaygain_album_peak = track.replaygain_album_peak;
  return fields;
}

export class PlaybackEngine {
  /** Honest position: the last backend report, extrapolated while playing. */
  readonly clock = { now: (): number => this.clockNow() };

  /** Last analyser handed out; a new node bumps `graphGeneration` so readers re-fetch. */
  private analyser: AnalyserNode | null = null;
  private readonly pipeline = new LoadPipeline();
  private autoplayPending = false;

  private readonly output: OutputSwitch;
  private readonly cursor: QueueCursor;

  private sample: ClockSample = { position: 0, duration: 0, playing: false, at: 0 };
  private lastClockPublish = -Infinity;
  /** Rate the backend is running at (user rate, or a room's drift nudge). */
  private rate = 1;

  private audio: EngineAudioSettings = DEFAULT_ENGINE_AUDIO;
  private requestBeatGrid: ((track: PlaylistTrack) => void) | null = null;
  private restoreVolume = 1;

  private attachments = 0;
  private running = false;
  private cleanups: Array<() => void> = [];
  private readonly trackStartedListeners = new Set<(track: PlaylistTrack) => void>();

  constructor(readonly store: PlayerStore, private readonly deps: EngineDeps) {
    this.restoreVolume = store.getState().settings.volume || 1;
    this.cursor = new QueueCursor(store, deps, () => this.backend);
    this.output = new OutputSwitch(store, {
      createBackend: (mode) => deps.createBackend(mode),
      isRunning: () => this.running,
      wire: (backend) => this.wireBackend(backend),
      wired: (backend) => {
        patchTransport(store, { capabilities: backend.getCapabilities() });
        this.refreshAnalyser(true);
      },
      unwire: () => this.cursor.clearPreloaded(),
      resumePoint: () => this.resumePoint(),
      halt: () => {
        this.pipeline.cancel();
        this.forceStatus('idle', { loadingTrackId: undefined, playbackPath: null });
      },
      resume: (point) => { void this.load(point.track, { ...point, restorePosition: false, silent: true }); },
      addLocalFiles: (files) => { void this.addLocalFiles(files); },
    });
  }

  /** The live backend (null while one is being created). */
  private get backend(): AudioBackend | null {
    return this.output.backend;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Start the engine (creates the backend) and return a detach function. The
   * last detach disposes it a microtask later, so StrictMode's detach → attach
   * keeps the backend.
   */
  attach(): () => void {
    this.attachments += 1;
    if (!this.running) this.start();
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.attachments -= 1;
      queueMicrotask(() => {
        if (this.attachments === 0) this.dispose();
      });
    };
  }

  private start(): void {
    this.running = true;
    this.cleanups.push(
      this.deps.subscribeGraphRecreated(() => this.onGraphRecreated()),
      this.store.subscribe((state, prev) => {
        if (state.queue !== prev.queue) this.onQueueChanged(prev.queue);
        if (state.transport.status !== prev.transport.status) {
          this.deps.setPlaybackActive(isAudible(state.transport.status));
        }
      }),
      this.deps.attachVisualizerFeed(),
    );
    this.output.create();
  }

  dispose(): void {
    if (!this.running) return;
    this.running = false;
    this.cleanups.forEach((fn) => fn());
    this.cleanups = [];
    this.pipeline.cancel();
    this.output.release();
    patchTransport(this.store, { status: 'idle', loadingTrackId: undefined });
    this.deps.setPlaybackActive(false);
  }

  /** Called once per track that starts (not on silent reloads). */
  onTrackStarted(listener: (track: PlaylistTrack) => void): () => void {
    this.trackStartedListeners.add(listener);
    return () => { this.trackStartedListeners.delete(listener); };
  }

  // ---------------------------------------------------------------------------
  // Backend
  // ---------------------------------------------------------------------------

  private wireBackend(backend: AudioBackend): void {
    backend.setStateChangeCallback((state) => this.onBackendState(backend, state));
    backend.setOnEndedCallback((event) => this.onBackendEnded(backend, event));
    const { volume, muted } = this.store.getState().settings;
    backend.setVolume(muted ? 0 : volume);
    backend.setEQGains(this.audio.eqGains);
    backend.setPlaybackRate(this.audio.playbackRate, this.audio.preservePitch);
    this.rate = this.audio.playbackRate;
    backend.setGaplessSettings(this.audio.gapless);
  }

  /** The graph (and its analyser) is created lazily by the first load and rebuilt on rate/latency changes. */
  private refreshAnalyser(force = false): void {
    const analyser = this.backend?.getAnalyser() ?? null;
    if (!force && analyser === this.analyser) return;
    this.analyser = analyser;
    const { graphGeneration } = this.store.getState().transport;
    patchTransport(this.store, { graphGeneration: graphGeneration + 1 });
  }

  private onBackendState(backend: AudioBackend, state: AudioPlaybackState): void {
    if (backend !== this.backend) return;
    const { transport } = this.store.getState();
    // Mid-load reports describe the track being replaced (or a half-loaded one); load() re-samples.
    if (transport.status === 'loading') return;
    const wasPlaying = this.sample.playing;
    const jumped = Math.abs(state.currentTime - this.clockNow()) > CLOCK_JUMP_S;
    this.sample = { position: state.currentTime, duration: state.duration, playing: state.isPlaying, at: this.deps.now() };

    const patch: Partial<TransportState> = {
      prebufferingNext: Boolean(state.prebufferingNext),
      capabilities: backend.getCapabilities(),
    };
    if (state.duration > 0) patch.duration = state.duration;
    if (hasLoadedTrack(transport.status)) {
      if (state.isPlaying) patch.status = 'playing';
      else if (transport.status === 'playing') patch.status = 'paused';
    }
    this.patchTransportChecked(patch);
    this.publishClock(state.isPlaying !== wasPlaying || jumped);
  }

  private onBackendEnded(backend: AudioBackend, event?: TrackTransitionEvent): void {
    // A replaced backend, or a track a newer load superseded, cannot advance the queue.
    if (backend !== this.backend) return;
    const { status } = this.store.getState().transport;
    if (!hasLoadedTrack(status)) return;
    if (event?.alreadyPlayingNext) {
      this.advanceToNextInPlace();
      return;
    }
    this.sample = { ...this.sample, playing: false, position: this.sample.duration || this.sample.position, at: this.deps.now() };
    this.setStatus('ended');
    this.publishClock(true);
    if (this.output.syncMode === 'guest') return;
    if (this.store.getState().queue.repeatMode === 'one') {
      void this.play();
      return;
    }
    const next = this.cursor.nextEntry();
    if (next) void this.load(next.track, { index: next.index, restorePosition: false });
  }

  /** The backend already plays the preloaded successor (gapless / crossfade): move the cursor only. */
  private advanceToNextInPlace(): void {
    const next = this.cursor.nextEntry();
    this.cursor.consumePreloaded();
    if (!next) return;
    const duration = next.track.duration ?? 0;
    this.sample = { position: 0, duration, playing: true, at: this.deps.now() };
    patchTransport(this.store, { currentTrack: next.track, duration });
    patchQueue(this.store, { currentIndex: next.index });
    this.deps.onTrackChange();
    this.applyReplayGain(next.track);
    this.enrichReplayGainLater(next.track);
    this.trackStarted(next.track, false);
    this.publishClock(true);
  }

  private onGraphRecreated(): void {
    this.refreshAnalyser(true);
    const { transport } = this.store.getState();
    // A load in flight attaches to the new graph itself (ensureForTrack rebuilds mid-load).
    const track = transport.currentTrack;
    if (!track || !hasLoadedTrack(transport.status)) return;
    // The old graph is closed: re-attach by reloading at the clock position (#258 rule 3).
    void this.load(track, {
      index: this.cursor.slotOf(track),
      startAt: this.clockNow(),
      autoplay: transport.status === 'playing',
      restorePosition: false,
      silent: true,
    });
  }

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  /** Load `track` into the backend; resolves true once it is loaded (and playing, with autoplay). */
  async load(track: PlaylistTrack, options: LoadOptions = {}): Promise<boolean> {
    const { autoplay = true, startAt, restorePosition = true, index, silent = false } = options;
    if (autoplay) this.deps.unlockAudio();
    const ticket = this.pipeline.begin();
    const { signal } = ticket;
    this.autoplayPending = autoplay;

    if (index !== undefined) patchQueue(this.store, { currentIndex: index });
    const duration = track.duration && track.duration > 0 ? track.duration : 0;
    this.sample = { position: startAt ?? 0, duration, playing: false, at: this.deps.now() };
    this.forceStatus('loading', { currentTrack: track, loadingTrackId: track.id, duration });
    this.publishClock(true);
    if (!silent) this.deps.onTrackChange();
    // Rule 1: silence the current track before the next one loads.
    this.backend?.stop();

    try {
      const backend = await this.output.ready;
      ticket.assertCurrent();
      if (!backend) throw new Error('No audio output is available');

      // The catalog's gain applies at once. Tags it lacks are read in the background
      // (only when ReplayGain is on) and applied when they arrive; nothing waits for them.
      this.applyReplayGain(track);
      this.enrichReplayGainLater(track, signal);

      const position = startAt ?? (restorePosition ? this.deps.readSavedPosition(track.id) : null);
      const from = position !== null && position > 0 ? position : 0;
      await ticket.exclusive(() => loadIntoBackend(this.deps, backend, track, from, signal));
      ticket.assertCurrent();

      const loaded = backend.getState();
      this.sample = {
        position: from > 0 ? from : loaded.currentTime,
        duration: loaded.duration > 0 ? loaded.duration : duration,
        playing: loaded.isPlaying,
        at: this.deps.now(),
      };
      this.forceStatus('ready', {
        loadingTrackId: undefined,
        duration: this.sample.duration,
        capabilities: backend.getCapabilities(),
        playbackPath: backend.getPlaybackPath(),
      });
      this.publishClock(true);
      this.refreshAnalyser();
      if (this.autoplayPending) {
        if (await this.startBackend(backend) === 'blocked') notify(this.store, 'Press play to start playback', 'info');
      } else if (loaded.isPlaying) {
        this.setStatus('playing');
      }
      ticket.assertCurrent();
      if (!silent) this.trackStarted(this.currentTrackOr(track), true);
      this.preloadNext();
      return true;
    } catch (err) {
      if (!ticket.isCurrent() || isAbortError(err)) return false;
      console.error('Failed to play track:', err);
      this.forceStatus('error', { loadingTrackId: undefined });
      reportError(this.store, `Playback failed: ${errorMessage(err, 'Failed to play track')}`);
      return false;
    }
  }

  /** The track now in the store (it may carry ReplayGain tags read after the load began), else `track`. */
  private currentTrackOr(track: PlaylistTrack): PlaylistTrack {
    const current = this.store.getState().transport.currentTrack;
    return current && current.id === track.id ? current : track;
  }

  /**
   * Read the ReplayGain tags the catalog lacks and apply them when they arrive. Only when
   * ReplayGain is on: with it off the gain is unity and no request is made.
   */
  private enrichReplayGainLater(track: PlaylistTrack, signal: AbortSignal | undefined = this.pipeline.signal): void {
    if (this.audio.replayGain.mode === 'off' || hasReplayGainMetadata(track)) return;
    void this.deps.enrichReplayGain(track, signal).then((enriched) => {
      if (signal?.aborted) return;
      const current = this.store.getState().transport.currentTrack;
      if (!current || current.id !== track.id || hasReplayGainMetadata(current)) return;
      if (!hasReplayGainMetadata(enriched)) return;
      patchTransport(this.store, { currentTrack: { ...current, ...replayGainFieldsOf(enriched) } });
      this.applyReplayGain();
    }, () => { /* no tags: the track plays at unity gain */ });
  }

  private async startBackend(backend: AudioBackend): Promise<PlayResult> {
    try {
      await backend.play();
    } catch (err) {
      // Autoplay policy: the track stays loaded; the next click on play starts it.
      if (err instanceof DOMException && err.name === 'NotAllowedError') return 'blocked';
      throw err;
    }
    if (backend !== this.backend) return 'idle';
    const state = backend.getState();
    if (!state.isPlaying) return 'idle';
    this.sample = { position: state.currentTime, duration: state.duration || this.sample.duration, playing: true, at: this.deps.now() };
    this.setStatus('playing');
    this.publishClock(true);
    return 'playing';
  }

  private trackStarted(track: PlaylistTrack, toast: boolean): void {
    if (isLibraryTrack(track)) this.deps.recordPlay(track.id);
    if (toast) notify(this.store, `Playing: ${track.title || track.name}`, 'info');
    this.trackStartedListeners.forEach((listener) => listener(track));
  }

  // ---------------------------------------------------------------------------
  // Transport commands
  // ---------------------------------------------------------------------------

  async play(): Promise<PlayResult> {
    this.deps.unlockAudio();
    const { transport } = this.store.getState();
    switch (transport.status) {
      case 'loading':
        this.autoplayPending = true;
        return 'pending';
      case 'idle':
      case 'error': {
        // Nothing loaded: replay the stopped/failed track, else start the queue cursor.
        const current = transport.currentTrack;
        const start = this.cursor.startPoint(current);
        if (!start) return 'idle';
        const ok = await this.load(start.track, { index: start.index, restorePosition: !current });
        return ok && this.store.getState().transport.status === 'playing' ? 'playing' : 'idle';
      }
      default: {
        const backend = this.backend;
        if (!backend) return 'idle';
        try {
          return await this.startBackend(backend);
        } catch (err) {
          reportError(this.store, `Playback failed: ${errorMessage(err, 'could not start')}`);
          return 'idle';
        }
      }
    }
  }

  pause(): void {
    const { status } = this.store.getState().transport;
    if (status === 'loading') {
      this.autoplayPending = false;
      return;
    }
    if (!this.backend || !hasLoadedTrack(status)) return;
    this.backend.pause();
    this.sample = { ...this.sample, position: this.clockNow(), playing: false, at: this.deps.now() };
    if (status === 'playing') this.setStatus('paused');
    this.publishClock(true);
  }

  togglePlay(): void {
    const { status } = this.store.getState().transport;
    if (status === 'playing' || (status === 'loading' && this.autoplayPending)) {
      this.pause();
      return;
    }
    void this.play().then((result) => {
      if (result === 'blocked') notify(this.store, 'Press play to start playback', 'info');
    });
  }

  /** Stop and rewind; the track stays current and play() reloads it from the start. */
  stop(): void {
    this.pipeline.cancel();
    this.backend?.stop();
    this.cursor.clearPreloaded();
    this.sample = { position: 0, duration: this.sample.duration, playing: false, at: this.deps.now() };
    this.forceStatus('idle', { loadingTrackId: undefined });
    this.publishClock(true);
  }

  seek(time: number): void {
    const backend = this.backend;
    const { status, duration, seekCount } = this.store.getState().transport;
    if (!backend || !hasLoadedTrack(status)) return;
    const target = Math.max(0, duration > 0 ? Math.min(time, duration) : time);
    backend.seek(target);
    this.sample = { ...this.sample, position: target, at: this.deps.now() };
    patchTransport(this.store, { seekCount: seekCount + 1 });
    if (status === 'ended') this.setStatus('paused');
    this.publishClock(true);
  }

  seekBy(deltaSeconds: number): void {
    this.seek(this.clockNow() + deltaSeconds);
  }

  next(): void {
    this.playSlot(this.cursor.nextIndex());
  }

  prev(): void {
    this.playSlot(this.cursor.previousIndex());
  }

  private playSlot(index: number): void {
    const track = this.store.getState().queue.tracks[index];
    if (track) void this.load(track, { index });
  }

  // ---------------------------------------------------------------------------
  // Output
  // ---------------------------------------------------------------------------

  /** The user's output choice. Outside a room it recreates the backend; a loaded track resumes there. */
  setOutputMode(mode: AudioOutputMode): void {
    this.output.setOutputMode(mode);
  }

  /** The loaded (or loading) track, as a new backend should take it over. */
  private resumePoint(): ResumePoint | null {
    const { transport } = this.store.getState();
    const track = transport.currentTrack;
    if (!track || !(hasLoadedTrack(transport.status) || transport.status === 'loading')) return null;
    return {
      track,
      index: this.cursor.slotOf(track),
      startAt: this.clockNow(),
      autoplay: transport.status === 'playing' || (transport.status === 'loading' && this.autoplayPending),
    };
  }

  /**
   * Add dropped/picked files to the queue and play the first. An output that cannot play
   * local files (native streaming) switches to the engine first; a room cannot.
   */
  async addLocalFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;
    const backend = await this.output.ready;
    if (backend && !backend.getCapabilities().localFiles) {
      if (this.output.syncMode !== 'off') {
        reportError(this.store, 'Local files cannot play in a listening room; leave the room to play them.');
        return;
      }
      this.output.playOnEngine(files);
      return;
    }
    const tracks = await Promise.all(files.map((file) => this.deps.readLocalFile(file)));
    const first = tracks[0];
    if (!first) return;
    const start = this.cursor.append(tracks);
    await this.load(first, { index: start, restorePosition: false });
  }

  // ---------------------------------------------------------------------------
  // Queue commands
  // ---------------------------------------------------------------------------

  setQueue(tracks: PlaylistTrack[], options: { currentIndex?: number; shuffle?: boolean; repeatMode?: RepeatMode } = {}): void {
    this.cursor.set(tracks, options);
  }

  /** Replace the queue and start at `startIndex`. */
  playQueue(tracks: PlaylistTrack[], startIndex = 0): void {
    const track = tracks[startIndex];
    if (!track) return;
    this.setQueue(tracks, { currentIndex: startIndex });
    void this.load(track, { index: startIndex });
  }

  /** Play from its queue slot, appending it first when it is not queued (#258 bug 7). */
  playTrack(track: PlaylistTrack): void {
    void this.load(track, { index: this.cursor.queueForPlayback(track) });
  }

  /** Insert after the current track (or reuse its slot) and play it; the rest of the queue stays. */
  playNextNow(track: PlaylistTrack): void {
    void this.load(track, { index: this.cursor.insertNextForPlayback(track) });
  }

  playAt(index: number): void {
    this.playSlot(index);
  }

  /** Append unless already queued; returns whether it was added. */
  enqueue(track: PlaylistTrack): boolean {
    return this.cursor.enqueue(track);
  }

  /** Append the tracks not already queued; returns how many were added. */
  enqueueAll(tracks: PlaylistTrack[]): number {
    return this.cursor.enqueueAll(tracks);
  }

  /** Queue right after the current track (no-op when already queued). */
  insertNext(track: PlaylistTrack): number {
    return this.cursor.insertNext(track);
  }

  removeFromQueue(index: number): void {
    this.cursor.remove(index);
  }

  reorderQueue(from: number, to: number): void {
    this.cursor.reorder(from, to);
  }

  clearQueue(): void {
    patchQueue(this.store, { tracks: [], currentIndex: -1 });
  }

  setShuffle(shuffle: boolean): void {
    patchQueue(this.store, { shuffle });
  }

  setRepeatMode(repeatMode: RepeatMode): void {
    patchQueue(this.store, { repeatMode });
  }

  private onQueueChanged(prev: QueueState): void {
    // `auto` ReplayGain depends on the queue around the current track.
    if (this.store.getState().queue.tracks !== prev.tracks) this.applyReplayGain();
    this.preloadNext();
  }

  /** Hand the backend the successor for gapless / crossfade (once a track is loaded). */
  private preloadNext(): void {
    const backend = this.backend;
    if (!backend) return;
    const { status } = this.store.getState().transport;
    const blocked = !isGaplessActive(this.audio.gapless)
      || this.output.syncMode === 'guest'
      || !hasLoadedTrack(status);
    this.cursor.preloadNext(backend, blocked);
    if (!blocked) this.refreshBeats();
  }

  /** (Re)read the beat grids around the next transition: a new successor, or a tapped tempo. */
  refreshBeats(): void {
    const backend = this.backend;
    if (!backend || this.audio.gapless.mode !== 'beat-sync') return;
    void this.cursor.sendBeats(backend, this.store.getState().transport.currentTrack)
      .then((missing) => { if (missing) this.requestBeatGrid?.(missing); });
  }

  /** Who measures a successor that has no beat grid (the track analysis, once it runs). */
  setBeatGridRequester(request: ((track: PlaylistTrack) => void) | null): void {
    this.requestBeatGrid = request;
    if (request) this.refreshBeats();
  }

  /** Apply catalog edits (rating, tags…) to the loaded track and its queue entries. */
  patchTrack(id: string, updates: Partial<PlaylistTrack>): void {
    const { transport, queue } = this.store.getState();
    if (transport.currentTrack?.id === id) {
      patchTransport(this.store, { currentTrack: { ...transport.currentTrack, ...updates } });
    }
    if (queue.tracks.some((t) => t.id === id)) {
      patchQueue(this.store, { tracks: queue.tracks.map((t) => (t.id === id ? { ...t, ...updates } : t)) });
    }
  }

  // ---------------------------------------------------------------------------
  // Volume and audio settings
  // ---------------------------------------------------------------------------

  setVolume(volume: number): void {
    const v = Math.max(0, Math.min(1, volume));
    if (v > 0) this.restoreVolume = v;
    patchSettings(this.store, { volume: v, muted: false });
    this.backend?.setVolume(v);
  }

  toggleMute(): void {
    const { muted, volume } = this.store.getState().settings;
    if (!muted) {
      if (volume > 0) this.restoreVolume = volume;
      patchSettings(this.store, { muted: true });
      this.backend?.setVolume(0);
      return;
    }
    patchSettings(this.store, { muted: false, volume: this.restoreVolume });
    this.backend?.setVolume(this.restoreVolume);
  }

  /** EQ, rate, gapless and ReplayGain come from `useAudioSettings`; unchanged values are ignored. */
  setAudioSettings(patch: Partial<EngineAudioSettings>): void {
    const prev = this.audio;
    const next = { ...prev, ...patch };
    this.audio = next;
    const backend = this.backend;
    if (next.eqGains !== prev.eqGains) backend?.setEQGains(next.eqGains);
    if (next.playbackRate !== prev.playbackRate || next.preservePitch !== prev.preservePitch) {
      this.setBackendRate(next.playbackRate);
    }
    if (!sameGapless(next.gapless, prev.gapless)) {
      backend?.setGaplessSettings(next.gapless);
      if (!isGaplessActive(next.gapless)) this.cursor.clearPreloaded();
      this.preloadNext();
    }
    if (!sameReplayGain(next.replayGain, prev.replayGain)) {
      this.applyReplayGain();
      // Turned on mid-track: read the tags the catalog lacks now.
      const current = this.store.getState().transport.currentTrack;
      if (current && hasLoadedTrack(this.store.getState().transport.status)) this.enrichReplayGainLater(current);
    }
  }

  private setBackendRate(rate: number): void {
    // Re-base the clock so extrapolation switches rate at this instant.
    this.sample = { ...this.sample, position: this.clockNow(), at: this.deps.now() };
    this.rate = rate;
    this.backend?.setPlaybackRate(rate, this.audio.preservePitch);
  }

  private applyReplayGain(track: PlaylistTrack | null = this.store.getState().transport.currentTrack): void {
    if (!track) return;
    const { tracks, currentIndex } = this.store.getState().queue;
    applyReplayGainToPlayer({
      player: this.backend,
      track,
      queue: tracks,
      queueIndex: currentIndex,
      settings: this.audio.replayGain,
    });
  }

  // ---------------------------------------------------------------------------
  // Listening rooms
  // ---------------------------------------------------------------------------

  /** Rooms play through the native output (its `<audio>` clock); leaving restores the user's output. */
  setSyncMode(mode: ListeningSyncMode): void {
    if (this.output.setSyncMode(mode)) this.preloadNext();
  }

  getSyncClock(): SyncClock | null {
    return this.backend?.getSyncClock() ?? null;
  }

  /**
   * A room guest's drift correction; the user's rate setting is untouched.
   * Rooms run the native output, whose element changes rate itself, so the
   * dsp-chain pitch-hold stage stays at 1× and a nudge never engages or resets
   * its stretch window (#283).
   */
  nudgeRate(rate: number): void {
    this.setBackendRate(rate);
  }

  // ---------------------------------------------------------------------------
  // Read-only access
  // ---------------------------------------------------------------------------

  getAnalyser(): AnalyserNode | null {
    return this.backend?.getAnalyser() ?? null;
  }

  getDecodedPcm(): DecodedPcmView | null {
    return this.backend?.getDecodedPcm() ?? null;
  }

  getCapabilities(): AudioBackendCapabilities {
    return this.store.getState().transport.capabilities;
  }

  /** Speed the listener hears now (the user's setting, or a room's nudge). */
  getPlaybackRate(): number {
    return this.rate;
  }

  /** Backend state for code that needs the raw numbers (listening rooms). */
  getBackendState(): AudioPlaybackState | null {
    return this.backend?.getState() ?? null;
  }

  /** The engine output's underrun counter (the track analysis backs off on it); null for other outputs. */
  getUnderruns(): number | null {
    const backend = this.backend as (AudioBackend & { getEngineStats?: () => { underruns: number } }) | null;
    return backend?.getEngineStats?.().underruns ?? null;
  }

  // ---------------------------------------------------------------------------
  // Clock and status
  // ---------------------------------------------------------------------------

  private clockNow(): number {
    const { position, duration, playing, at } = this.sample;
    if (!playing) return position;
    const t = position + ((this.deps.now() - at) / 1000) * this.rate;
    return duration > 0 ? Math.min(t, duration) : t;
  }

  private publishClock(force = false): void {
    const now = this.deps.now();
    if (!force && now - this.lastClockPublish < CLOCK_PUBLISH_MS) return;
    this.lastClockPublish = now;
    patchClock(this.store, { position: this.clockNow(), duration: this.store.getState().transport.duration });
  }

  private setStatus(status: TransportStatus): void {
    this.patchTransportChecked({ status });
  }

  /** Patch transport, dropping a status change the state machine does not allow. */
  private patchTransportChecked(patch: Partial<TransportState>): void {
    const from = this.store.getState().transport.status;
    if (patch.status && !canTransition(from, patch.status)) {
      const { status: _rejected, ...rest } = patch;
      void _rejected;
      patchTransport(this.store, rest);
      return;
    }
    patchTransport(this.store, patch);
  }

  /** Engine-initiated transitions (load, stop, error) are always legal from any state. */
  private forceStatus(status: TransportStatus, patch: Partial<TransportState> = {}): void {
    patchTransport(this.store, { ...patch, status });
  }
}
