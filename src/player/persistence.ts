// Persistence for the player store (#258): resume position and volume in localStorage,
// the queue in the catalog database.

import { saveQueue as saveQueueToCatalog, type QueueState as SavedQueue } from '../storage/queueStorage';
import { isResolvableTrack, trackSource } from '../types/track';
import type { PlaylistTrack } from '../types/library';
import { DEFAULT_OUTPUT_MODE, type AudioOutputMode } from '../types/audio';
import type { PlayerStore, QueueState } from './playerStore';

/** `{ trackId, time }` of the last saved playback position. */
export const POSITION_STORAGE_KEY = 'flac_position';
export const VOLUME_STORAGE_KEY = 'flac_volume';
export const POSITION_SAVE_INTERVAL_MS = 5000;
/** The user's output choice (`engine` / `native`). */
export const OUTPUT_MODE_STORAGE_KEY = 'flac_player_output_mode';

/**
 * A saved output mode in today's terms. The three buffered engines of before #294
 * (`web-audio`, `worklet`, `sdl`) and the old default `streaming` all became `engine`.
 */
export function normalizeOutputMode(value: unknown): AudioOutputMode | null {
  switch (value) {
    case 'engine':
    case 'native':
      return value;
    case 'streaming':
    case 'web-audio':
    case 'worklet':
    case 'sdl':
      return 'engine';
    default:
      return null;
  }
}

/** The saved output mode, migrated in place when it predates #294. */
export function readStoredOutputMode(storage: Storage | null = safeLocalStorage()): AudioOutputMode {
  try {
    const raw = storage?.getItem(OUTPUT_MODE_STORAGE_KEY) ?? null;
    const mode = normalizeOutputMode(raw);
    if (raw !== null && mode !== raw && storage) {
      if (mode) write(storage, OUTPUT_MODE_STORAGE_KEY, mode);
      else storage.removeItem(OUTPUT_MODE_STORAGE_KEY);
    }
    return mode ?? DEFAULT_OUTPUT_MODE;
  } catch {
    return DEFAULT_OUTPUT_MODE;
  }
}

export function readSavedPosition(trackId: string, storage: Storage | null = safeLocalStorage()): number | null {
  try {
    const saved = JSON.parse(storage?.getItem(POSITION_STORAGE_KEY) ?? 'null') as { trackId?: unknown; time?: unknown } | null;
    if (saved?.trackId !== trackId || typeof saved.time !== 'number' || !(saved.time > 0)) return null;
    return saved.time;
  } catch {
    return null;
  }
}

export function readStoredVolume(storage: Storage | null = safeLocalStorage()): number {
  try {
    const v = parseFloat(storage?.getItem(VOLUME_STORAGE_KEY) ?? '1');
    return Number.isNaN(v) ? 1 : Math.max(0, Math.min(1, v));
  } catch {
    return 1;
  }
}

/**
 * Dropped files cannot survive a reload (their `File` and blob URL die with the page);
 * folder tracks can (#284): they reopen from the granted folder when played.
 */
const survivesReload = (t: PlaylistTrack) => trackSource(t) !== 'local' || isResolvableTrack(t);

export function persistableQueue(queue: QueueState): QueueState {
  if (queue.tracks.every(survivesReload)) return queue;
  const current = queue.tracks[queue.currentIndex];
  const tracks = queue.tracks.filter(survivesReload);
  return { ...queue, tracks, currentIndex: current ? tracks.indexOf(current) : -1 };
}

export interface PersistOptions {
  /** Save the resume position (off for shared playlists and room guests). */
  position: boolean;
  /** Save the queue (off for shared playlists and room guests). */
  queue: boolean;
  storage?: Storage | null;
  /** Where the queue goes (tests capture it). */
  saveQueue?: (queue: SavedQueue) => void;
}

/**
 * Write the store out as it changes. The position comes from the
 * engine clock every 5 s and on pagehide, never from a React render (#258 bug 4).
 */
export function persistPlayerState(
  clock: { now(): number },
  store: PlayerStore,
  { position, queue, storage = safeLocalStorage(), saveQueue = (q) => { void saveQueueToCatalog(q); } }: PersistOptions,
): () => void {
  if (!storage) return () => {};
  const cleanups: Array<() => void> = [];

  if (position) {
    const savePosition = () => {
      const { currentTrack, duration } = store.getState().transport;
      const time = clock.now();
      if (!currentTrack || !(time > 0) || !(duration > 0)) return;
      write(storage, POSITION_STORAGE_KEY, JSON.stringify({ trackId: currentTrack.id, time }));
    };
    const timer = setInterval(savePosition, POSITION_SAVE_INTERVAL_MS);
    window.addEventListener('pagehide', savePosition);
    cleanups.push(() => {
      clearInterval(timer);
      window.removeEventListener('pagehide', savePosition);
    });
  }

  cleanups.push(store.subscribe((state, prev) => {
    if (queue && state.queue !== prev.queue) {
      const { tracks, currentIndex, shuffle, repeatMode } = persistableQueue(state.queue);
      saveQueue({ tracks: tracks.map(withoutFile), currentIndex, shuffle, repeat: repeatMode });
    }
    if (state.settings.volume !== prev.settings.volume) {
      write(storage, VOLUME_STORAGE_KEY, String(state.settings.volume));
    }
    // The user's choice only: a listening room plays natively without changing it.
    if (state.settings.outputMode !== prev.settings.outputMode) {
      write(storage, OUTPUT_MODE_STORAGE_KEY, state.settings.outputMode);
    }
  }));

  return () => cleanups.forEach((fn) => fn());
}

function withoutFile(track: PlaylistTrack): PlaylistTrack {
  if (!track.file) return track;
  const { file: _file, ...rest } = track;
  void _file;
  return rest;
}

function write(storage: Storage, key: string, value: string): void {
  try { storage.setItem(key, value); } catch { /* quota or private mode */ }
}

function safeLocalStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}
