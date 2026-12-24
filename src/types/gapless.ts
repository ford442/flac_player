/**
 * Queue transition between tracks: `crossfade` is equal-power over a set time; `beat-sync`
 * matches the next track's tempo and lines up its bars first, and is a `crossfade` where a
 * beat grid is missing or unsure, or on an output without the mixer (native streaming).
 */
export type GaplessMode = 'off' | 'gapless' | 'crossfade' | 'beat-sync';

export const GAPLESS_MODES: readonly GaplessMode[] = ['off', 'gapless', 'crossfade', 'beat-sync'];

export const DEFAULT_GAPLESS_MODE: GaplessMode = 'gapless';
export const DEFAULT_CROSSFADE_MS = 3000;
export const MIN_CROSSFADE_MS = 0;
export const MAX_CROSSFADE_MS = 12000;
export const PRELOAD_AHEAD_S = 8;

/** Bars a beat-synced fade lasts. */
export const BEAT_SYNC_BARS = [2, 4, 8, 16] as const;
export const DEFAULT_BEAT_SYNC_BARS = 4;

export interface GaplessSettings {
  mode: GaplessMode;
  /** Length of a `crossfade`, and of the one `beat-sync` falls back to. */
  crossfadeMs: number;
  /** Length of a `beat-sync` fade (default DEFAULT_BEAT_SYNC_BARS). */
  beatSyncBars?: number;
}

export interface TrackTransitionEvent {
  /**
   * The preloaded successor is playing — the engine advances the queue cursor without a
   * reload. A crossfade reports it when the fade starts (the successor's clock starts at
   * 0 there), a gapless transition at the boundary.
   */
  alreadyPlayingNext: boolean;
}

export function overlapSeconds(settings: GaplessSettings): number {
  if (settings.mode !== 'crossfade' && settings.mode !== 'beat-sync') return 0;
  return Math.max(0, settings.crossfadeMs) / 1000;
}

export function isGaplessActive(settings: GaplessSettings): boolean {
  return settings.mode !== 'off';
}
