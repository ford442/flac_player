import { vi } from 'vitest';
import {
  DEFAULT_AUDIO_BACKEND_CAPABILITIES,
  type AudioBackend,
  type AudioBackendCapabilities,
  type AudioPlaybackState,
  type AudioSource,
  type BackendLoadOptions,
} from '../../src/types/audio';
import type { TrackTransitionEvent } from '../../src/types/gapless';
import type { PlaylistTrack } from '../../src/types/library';
import { PlaybackEngine, type EngineDeps } from '../../src/player/PlaybackEngine';
import { createPlayerStore } from '../../src/player/playerStore';

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** A source's name in these tests: its URL, or the file's name. */
export const sourceName = (source: AudioSource): string =>
  'url' in source ? source.url : 'blob' in source ? source.name : source.name ?? 'bytes';

/**
 * Backend double for engine tests (the #294 contract). Loads resolve at once unless
 * `holdLoads` is set; then each `load` waits for `releaseLoad(name)`, the source's URL or
 * file name. With `abortable`, a held load also ends (rejecting with an AbortError) as soon
 * as its `signal` aborts, as the real backends do. The `native` mode does not take local
 * files, like NativeStreamingBackend.
 */
export class FakeBackend implements AudioBackend {
  static created: FakeBackend[] = [];
  state: AudioPlaybackState = { isPlaying: false, currentTime: 0, duration: 0, isLoading: false };
  /** The source the last finished load played (URL or file name). */
  loadedUrl: string | null = null;
  holdLoads = false;
  abortable = false;
  capabilities: AudioBackendCapabilities;
  readonly pending = new Map<string, Deferred>();
  private onState?: (state: AudioPlaybackState) => void;
  private onEnded?: (event?: TrackTransitionEvent) => void;

  initialize = vi.fn(async () => {});
  destroy = vi.fn();
  load = vi.fn(async (source: AudioSource, options?: BackendLoadOptions) => {
    const name = sourceName(source);
    if (this.holdLoads) {
      const d = deferred();
      this.pending.set(name, d);
      const { signal } = options ?? {};
      if (this.abortable && signal) {
        const abort = () => d.reject(new DOMException('Aborted', 'AbortError'));
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      }
      await d.promise;
    }
    this.loadedUrl = name;
    this.state = { isPlaying: false, currentTime: options?.startAt ?? 0, duration: 100, isLoading: false };
  });
  preload = vi.fn();
  clearPreload = vi.fn();
  setTransitionBeats = vi.fn();
  play = vi.fn(async () => { this.state = { ...this.state, isPlaying: true }; this.emit(); });
  pause = vi.fn(() => { this.state = { ...this.state, isPlaying: false }; this.emit(); });
  stop = vi.fn(() => { this.state = { ...this.state, isPlaying: false, currentTime: 0 }; this.emit(); });
  seek = vi.fn((t: number) => { this.state = { ...this.state, currentTime: t }; this.emit(); });
  setVolume = vi.fn();
  setPlaybackRate = vi.fn();
  setEQGains = vi.fn();
  setGaplessSettings = vi.fn();
  setReplayGainLinear = vi.fn();
  setReplayGainLimiter = vi.fn();

  constructor(readonly mode: string) {
    this.capabilities = mode === 'native'
      ? { ...DEFAULT_AUDIO_BACKEND_CAPABILITIES, localFiles: false, crossfade: false, beatSync: false }
      : DEFAULT_AUDIO_BACKEND_CAPABILITIES;
    FakeBackend.created.push(this);
  }

  setStateChangeCallback(cb: (state: AudioPlaybackState) => void): void { this.onState = cb; }
  setOnEndedCallback(cb?: (event?: TrackTransitionEvent) => void): void { this.onEnded = cb; }
  getState(): AudioPlaybackState { return { ...this.state }; }
  getCapabilities(): AudioBackendCapabilities { return this.capabilities; }
  getAnalyser() { return null; }
  getPlaybackPath() { return null; }
  getDecodedPcm() { return null; }
  getSyncClock() { return null; }

  /** The names of every source `load` was called with, in order. */
  loads(): string[] { return this.load.mock.calls.map((c) => sourceName(c[0])); }
  emit(): void { this.onState?.(this.getState()); }
  /** Report progress the way timeupdate / worklet position messages do. */
  report(patch: Partial<AudioPlaybackState>): void { this.state = { ...this.state, ...patch }; this.emit(); }
  end(event?: TrackTransitionEvent): void {
    this.state = { ...this.state, isPlaying: false };
    this.emit();
    this.onEnded?.(event);
  }
  releaseLoad(name: string): void { this.pending.get(name)?.resolve(); }
}

export const track = (id: string, overrides: Partial<PlaylistTrack> = {}): PlaylistTrack => ({
  id, source: 'library', name: id, title: id, url: `https://storage.test/${id}.flac`, duration: 100, ...overrides,
});

export function makeEngine(overrides: Partial<EngineDeps> = {}) {
  FakeBackend.created.length = 0;
  const store = createPlayerStore();
  let now = 0;
  const graphListeners = new Set<() => void>();
  const deps: EngineDeps = {
    createBackend: vi.fn(async (mode: string) => new FakeBackend(mode)),
    subscribeGraphRecreated: (listener) => { graphListeners.add(listener); return () => { graphListeners.delete(listener); }; },
    unlockAudio: vi.fn(),
    setPlaybackActive: vi.fn(),
    candidateUrls: (url) => [url],
    recordPlay: vi.fn(),
    enrichReplayGain: async (t) => t,
    readLocalFile: async (file) => ({ id: `local-${file.name}`, source: 'local', file, name: file.name, url: 'blob:x' }),
    resolveLocalFile: async (track) => {
      if (!track.file) throw new Error('This local file is no longer available; add it again.');
      return track.file;
    },
    readSavedPosition: () => null,
    readBeatGrid: async () => null,
    attachVisualizerFeed: () => () => {},
    onTrackChange: () => {},
    now: () => now,
    ...overrides,
  };
  const engine = new PlaybackEngine(store, deps);
  const detach = engine.attach();
  return {
    engine,
    store,
    deps,
    detach,
    /** Advance the engine's monotonic clock (ms). */
    advance: (ms: number) => { now += ms; },
    recreateGraph: () => graphListeners.forEach((listener) => listener()),
    backend: () => FakeBackend.created.at(-1)!,
    /** Let queued promise callbacks run. */
    flush: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
  };
}
