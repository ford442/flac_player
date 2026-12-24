import type { BeatGrid } from '../analysis/musical';
import type { PlaybackPathInfo } from '../utils/playbackPath';
import type { GaplessSettings, TrackTransitionEvent } from './gapless';

/**
 * Selectable output (#294):
 *   - `engine`: the buffered engine. A worker reads, decodes and resamples into a deck ring,
 *     and a two-deck WASM mixer in an AudioWorklet plays it (gapless, crossfade, varispeed).
 *     It plays every format, local files included.
 *   - `native`: one `<audio>` element per track through the same speaker DSP. Listening
 *     rooms use it for its media clock.
 */
export type AudioOutputMode = 'native' | 'engine';

export const DEFAULT_OUTPUT_MODE: AudioOutputMode = 'engine';

/**
 * What a backend plays. A remote file by URL (the catalog's `size` saves a request), or
 * a file already in hand: a local file (`blob`) or bytes (`bytes`), named for format detection.
 */
export type AudioSource =
  | { url: string; size?: number }
  | { blob: Blob; name: string }
  | { bytes: ArrayBuffer; name?: string };

export interface AudioPlaybackState {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  isLoading: boolean;
  /** True while the next queue track is being fetched/decoded for gapless playback. */
  prebufferingNext?: boolean;
}

/** Zero-copy view of decoded PCM for display chores (not the audio callback). */
export interface DecodedPcmView {
  pcm: Float32Array;
  channels: number;
  sampleRate: number;
}

/**
 * What the live backend can honor right now. May change per track (e.g. pitch hold
 * above the stretch cap). UI reads this instead of inferring from output mode or
 * playback path.
 */
export interface AudioBackendCapabilities {
  /**
   * False when this backend cannot make sound in this browser: the engine needs
   * AudioWorklet and module workers. Loads then reject; nothing falls back to a
   * main-thread ScriptProcessor.
   */
  playable: boolean;
  seek: boolean;
  playbackRate: boolean;
  /**
   * The speed control can keep the original pitch: the dsp-chain worklet's
   * pitch-hold stage (src/engine/dsp_stretch.h) for graph sources, `<audio>`
   * preservesPitch for the native streaming path. False when only varispeed is
   * possible (the Web Audio DSP fallback, or a format above the stretch cap).
   */
  pitchHold: boolean;
  gapless: boolean;
  crossfade: boolean;
  /** Transitions can match tempo and bars; without it `beat-sync` is a crossfade. */
  beatSync: boolean;
  /** Output device selection (AudioContext.setSinkId). */
  sinkId: boolean;
  /** Local files (`blob` / `bytes` sources) play here. */
  localFiles: boolean;
}

/** Permissive default for callers that have no backend yet. */
export const DEFAULT_AUDIO_BACKEND_CAPABILITIES: AudioBackendCapabilities = {
  playable: true,
  seek: true,
  playbackRate: true,
  pitchHold: true,
  gapless: true,
  crossfade: true,
  beatSync: true,
  sinkId: false,
  localFiles: true,
};

/**
 * Playback clock for listening rooms (#209). Same semantics as
 * HTMLMediaElement.currentTime; only the native backend provides one.
 */
export interface SyncClock {
  /** Seconds into the current track. */
  getSyncPosition(): number;
  isSyncPlaying(): boolean;
  /** True once the current track played to its end. */
  isSyncEnded(): boolean;
  /** True while seeking or buffering, when the position is not advancing reliably. */
  isSyncSeeking(): boolean;
  getSyncRate(): number;
}

/**
 * Options of a load. `signal` covers the loading phase: aborting it stops the requests
 * and rejects the load with an `AbortError`. A track that is already playing is ended
 * by `stop()` or the next load, not by the signal.
 */
export interface BackendLoadOptions {
  signal?: AbortSignal;
  /**
   * The track's identity (its catalog `url`). A preloaded source with the same key is
   * promoted instead of loaded again. Defaults to the source's URL.
   */
  key?: string;
  /** Library metadata duration (seconds); the file header refines it where it can. */
  expectedDuration?: number;
  /** Start here (seconds) instead of at 0. */
  startAt?: number;
}

/** The queued successor (gapless / crossfade). */
export interface PreloadRequest {
  source: AudioSource;
  /** Identity: the successor's catalog `url` (matched against the next load's `key`). */
  key: string;
  /** Library metadata duration (seconds). */
  duration?: number;
}

export interface PreloadOptions {
  /** Ends the preload: its requests stop. The engine aborts it when the successor changes. */
  signal?: AbortSignal;
}

/** The beat grids around a transition: the playing track's and its successor's. */
export interface TransitionBeats {
  current: BeatGrid | null;
  next: BeatGrid | null;
}

/** The one contract of both outputs; PlaybackEngine never branches on the mode. */
export interface AudioBackend {
  initialize(): Promise<void>;
  destroy(): void;
  load(source: AudioSource, options?: BackendLoadOptions): Promise<void>;
  /** Get the successor ready so it follows without a gap (or crossfades in). */
  preload(request: PreloadRequest, options?: PreloadOptions): void;
  clearPreload(): void;
  /**
   * The grids to mix the preloaded `key` in by, once they are known (`beat-sync` mode); they
   * may change while it waits. Outputs without beat sync ignore them.
   */
  setTransitionBeats(key: string, beats: TransitionBeats): void;
  setGaplessSettings(settings: GaplessSettings): void;
  play(): void | Promise<void>;
  pause(): void;
  stop(): void;
  seek(seconds: number): void;
  setVolume(volume: number): void;
  /**
   * Tempo `rate` (0.25–4). `preservePitch` (default true) keeps the original
   * pitch — time ratio 1/rate at pitch ratio 1; false is varispeed (tempo and
   * pitch move together, the frequency-ratio behaviour). Where pitch hold is
   * unavailable (capabilities.pitchHold false) the rate is varispeed regardless.
   */
  setPlaybackRate(rate: number, preservePitch?: boolean): void;
  setEQGains(gains: number[]): void;
  /** Apply ReplayGain loudness offset as a linear gain multiplier. */
  setReplayGainLinear(linear: number): void;
  setReplayGainLimiter(enabled: boolean): void;
  getAnalyser(): AnalyserNode | null;
  /**
   * `alreadyPlayingNext`: the preloaded successor is playing (at a gapless boundary, or
   * from the start of a crossfade); otherwise the track ended and nothing follows.
   */
  setOnEndedCallback(callback?: (event?: TrackTransitionEvent) => void): void;
  setStateChangeCallback(callback: (state: AudioPlaybackState) => void): void;
  getState(): AudioPlaybackState;
  getCapabilities(): AudioBackendCapabilities;
  getPlaybackPath(): PlaybackPathInfo | null;
  /**
   * Full-file decoded PCM for display chores (scrubber peaks / RMS). Both outputs
   * stream, so this is null unless a backend already holds a whole decode.
   */
  getDecodedPcm(): DecodedPcmView | null;
  /** Room sync clock; null when the backend has none (rooms use the native output). */
  getSyncClock(): SyncClock | null;
}

/** The URL a source is fetched from, or null for a file in hand. */
export function sourceUrl(source: AudioSource): string | null {
  return 'url' in source ? source.url : null;
}
