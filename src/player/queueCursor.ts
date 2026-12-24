// The queue cursor of PlaybackEngine: queue edits, which slot plays next or previous,
// and the successor handed to the backend for gapless / crossfade. The queue itself
// lives in the player store.

import type { AudioBackend, AudioSource } from '../types/audio';
import type { PlaylistTrack } from '../types/library';
import type { RepeatMode } from '../storage/queueStorage';
import { trackSource } from '../types/track';
import {
  addTrackToQueue,
  getNextQueueIndex,
  getNextQueueTrack,
  getPreviousQueueIndex,
  insertTrackNextForPlayback,
  playNextTrack,
  queueTrackForPlayback,
  removeFromQueue,
  reorderQueueIndex,
  reorderQueueItem,
} from '../utils/queueUtils';
import { patchQueue, type PlayerStore, type QueueState } from './playerStore';
import type { EngineDeps } from './PlaybackEngine';

export interface QueueEntry {
  index: number;
  track: PlaylistTrack;
}

export class QueueCursor {
  private preloaded: QueueEntry | null = null;
  /** Ends the in-flight preload requests when the successor changes or playback stops. */
  private preloadAbort: AbortController | null = null;
  /** Settles once the backend was given `preloaded` (a local file has to be opened first). */
  private handedOver: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: PlayerStore,
    private readonly deps: Pick<EngineDeps, 'candidateUrls' | 'resolveLocalFile' | 'readBeatGrid'>,
    /** The backend playing now: a preload started on another one is dropped. */
    private readonly liveBackend: () => AudioBackend | null,
  ) {}

  private get queue(): QueueState {
    return this.store.getState().queue;
  }

  // ---------------------------------------------------------------------------
  // Edits
  // ---------------------------------------------------------------------------

  set(tracks: PlaylistTrack[], options: { currentIndex?: number; shuffle?: boolean; repeatMode?: RepeatMode } = {}): void {
    const { shuffle, repeatMode } = this.queue;
    patchQueue(this.store, {
      tracks,
      currentIndex: options.currentIndex ?? -1,
      shuffle: options.shuffle ?? shuffle,
      repeatMode: options.repeatMode ?? repeatMode,
    });
  }

  /** The slot to play `track` from, appending it first when it is not queued (#258 bug 7). */
  queueForPlayback(track: PlaylistTrack): number {
    const { tracks } = this.queue;
    const { queue, index } = queueTrackForPlayback(tracks, track);
    if (queue !== tracks) patchQueue(this.store, { tracks: queue });
    return index;
  }

  /** Like queueForPlayback, but a new track goes right after the current one. */
  insertNextForPlayback(track: PlaylistTrack): number {
    const { tracks, currentIndex } = this.queue;
    const { queue, index } = insertTrackNextForPlayback(tracks, track, currentIndex);
    if (queue !== tracks) patchQueue(this.store, { tracks: queue });
    return index;
  }

  /** Append all of `tracks`; returns the first one's slot. */
  append(tracks: PlaylistTrack[]): number {
    const start = this.queue.tracks.length;
    patchQueue(this.store, { tracks: [...this.queue.tracks, ...tracks] });
    return start;
  }

  /** Append unless already queued; returns whether it was added. */
  enqueue(track: PlaylistTrack): boolean {
    const { tracks } = this.queue;
    const next = addTrackToQueue(tracks, track);
    if (next === tracks) return false;
    patchQueue(this.store, { tracks: next });
    return true;
  }

  /** Append the tracks not already queued; returns how many were added. */
  enqueueAll(tracks: PlaylistTrack[]): number {
    const { tracks: queued } = this.queue;
    const known = new Set(queued.map((t) => t.id));
    const added = tracks.filter((t) => !known.has(t.id));
    if (added.length > 0) patchQueue(this.store, { tracks: [...queued, ...added] });
    return added.length;
  }

  /** Queue right after the current track (no-op when already queued). */
  insertNext(track: PlaylistTrack): number {
    const { tracks, currentIndex } = this.queue;
    const { queue: next, insertAt } = playNextTrack(tracks, track, currentIndex);
    if (insertAt >= 0) patchQueue(this.store, { tracks: next });
    return insertAt;
  }

  remove(index: number): void {
    const { tracks, currentIndex } = this.queue;
    if (index < 0 || index >= tracks.length) return;
    const next = removeFromQueue(tracks, index);
    let cursor = currentIndex;
    if (currentIndex !== -1) {
      if (index < currentIndex) cursor = currentIndex - 1;
      else if (index === currentIndex) cursor = next.length > 0 ? Math.min(currentIndex, next.length - 1) : -1;
    }
    patchQueue(this.store, { tracks: next, currentIndex: cursor });
  }

  reorder(from: number, to: number): void {
    const { tracks, currentIndex } = this.queue;
    if (from === to) return;
    patchQueue(this.store, {
      tracks: reorderQueueItem(tracks, from, to),
      currentIndex: reorderQueueIndex(currentIndex, from, to),
    });
  }

  // ---------------------------------------------------------------------------
  // Where playback goes
  // ---------------------------------------------------------------------------

  /** The cursor's slot, when it holds `track`. */
  slotOf(track: PlaylistTrack): number | undefined {
    const { tracks, currentIndex } = this.queue;
    return tracks[currentIndex]?.id === track.id ? currentIndex : undefined;
  }

  /**
   * What play() loads with nothing loaded: the stopped / failed `current` track, else the
   * queue cursor.
   */
  startPoint(current: PlaylistTrack | null): { track: PlaylistTrack; index: number | undefined } | null {
    const { tracks, currentIndex } = this.queue;
    const index = current
      ? tracks.findIndex((t) => t.id === current.id)
      : Math.max(0, Math.min(currentIndex, tracks.length - 1));
    const track = current ?? tracks[index];
    return track ? { track, index: index >= 0 ? index : undefined } : null;
  }

  /** The slot next() goes to: the preloaded pick, else a fresh one (-1: nowhere). */
  nextIndex(): number {
    const { tracks, currentIndex, shuffle, repeatMode } = this.queue;
    const preloaded = this.validPreload();
    return preloaded ? preloaded.index : getNextQueueIndex(tracks.length, currentIndex, shuffle, repeatMode);
  }

  previousIndex(): number {
    const { tracks, currentIndex, repeatMode } = this.queue;
    return getPreviousQueueIndex(tracks.length, currentIndex, repeatMode);
  }

  /** What follows the current track by itself. */
  nextEntry(): QueueEntry | null {
    const { tracks, currentIndex, shuffle, repeatMode } = this.queue;
    return this.validPreload() ?? getNextQueueTrack(tracks, currentIndex, shuffle, repeatMode);
  }

  // ---------------------------------------------------------------------------
  // The preloaded successor
  // ---------------------------------------------------------------------------

  /** The preloaded successor, if it is still where it was queued. */
  private validPreload(): QueueEntry | null {
    const pre = this.preloaded;
    const { tracks, currentIndex } = this.queue;
    return pre && pre.index !== currentIndex && tracks[pre.index]?.id === pre.track.id ? pre : null;
  }

  /**
   * Hand `backend` the successor for gapless / crossfade. `blocked`: the engine wants none
   * now (gapless off, a room guest, nothing loaded).
   */
  preloadNext(backend: AudioBackend, blocked: boolean): void {
    const { tracks, currentIndex, shuffle, repeatMode } = this.queue;
    // Shuffle picks at random: keep a still-valid pick instead of re-rolling on every edit.
    const usable = blocked || repeatMode === 'one' ? null : (shuffle ? this.validPreload() : null)
      ?? getNextQueueTrack(tracks, currentIndex, shuffle, repeatMode);
    if (!usable) {
      if (this.preloaded) backend.clearPreload();
      this.clearPreloaded();
      return;
    }
    if (this.preloaded?.index === usable.index && this.preloaded.track.url === usable.track.url) return;
    this.clearPreloaded();
    this.preloaded = usable;
    const abort = new AbortController();
    this.preloadAbort = abort;
    const key = usable.track.url;
    const duration = usable.track.duration;
    if (trackSource(usable.track) === 'local') {
      // Gapless into a local track: hand the backend its file (#284).
      if (!backend.getCapabilities().localFiles) return;
      this.handedOver = this.deps.resolveLocalFile(usable.track).then((file) => {
        if (this.preloaded !== usable || this.liveBackend() !== backend || abort.signal.aborted) return;
        backend.preload({ source: { blob: file, name: file.name }, key, duration }, { signal: abort.signal });
      }, () => { /* the track reports why when it is played */ });
      return;
    }
    const size = usable.track.size && usable.track.size > 0 ? usable.track.size : undefined;
    // The fast mirror first, as for the load (the successor plays from the same URL).
    const url = this.deps.candidateUrls(usable.track.url)[0] ?? usable.track.url;
    const source: AudioSource = { url, size };
    backend.preload({ source, key, duration }, { signal: abort.signal });
    this.handedOver = Promise.resolve();
  }

  /**
   * Look up the grids of the playing track and its preloaded successor for a beat-synced
   * transition, and hand them to `backend`. Run again when a tap or a measurement changed
   * one of them. Resolves with the successor when it has no grid (yet).
   */
  async sendBeats(backend: AudioBackend, current: PlaylistTrack | null): Promise<PlaylistTrack | null> {
    const pre = this.preloaded;
    if (!pre || !current || !backend.getCapabilities().beatSync) return null;
    const grids = await Promise.all([
      this.deps.readBeatGrid(current), this.deps.readBeatGrid(pre.track), this.handedOver,
    ]).catch(() => null);
    if (!grids || this.preloaded !== pre || this.liveBackend() !== backend) return null;
    backend.setTransitionBeats(pre.track.url, { current: grids[0], next: grids[1] });
    return grids[1] ? null : pre.track;
  }

  /** Forget the preloaded successor and end its requests. */
  clearPreloaded(): void {
    this.preloaded = null;
    this.preloadAbort?.abort();
    this.preloadAbort = null;
  }

  /** The successor is playing now: forget its preload without cutting its requests. */
  consumePreloaded(): void {
    this.preloaded = null;
    this.preloadAbort = null;
  }
}
