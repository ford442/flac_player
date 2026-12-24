// Beat-synced transitions: from the beat grids of the playing track and its successor,
// where in the playing one the successor comes in, how fast it runs, and for how long.
// The mixer (engine_mix_queue_beats in src/engine/engine_mixer.h) carries it out; without
// a plan the transition is the equal-power crossfade.

import type { BeatGrid } from '../../analysis/musical';

/** Both grids have to be at least this sure. About 4 in 5 steady electronic tracks are. */
export const MIN_GRID_CONFIDENCE = 0.4;
/** The successor's tempo is bent by at most this (engine_mixer.h ENGINE_MIX_MAX_BEND). */
export const MAX_BEND = 0.08;
/** An outro without a beat longer than this is not skipped for the sake of the mix. */
const MAX_OUTRO_S = 16;
const BEATS_PER_BAR = 4;
/** Seconds the successor takes back to its own tempo, per percent of bend. */
const GLIDE_S_PER_PERCENT = 1.5;
const MIN_GLIDE_S = 2;

/** Everything in frames at the context rate; positions count from the start of the playing track. */
export interface BeatSyncPlan {
  /** The successor's first frame goes here… */
  startAt: number;
  /** …or whole bars later, when it is not ready yet, up to `lastStartAt`. */
  barFrames: number;
  lastStartAt: number;
  fadeFrames: number;
  glideFrames: number;
  /** Speed of the successor during the fade (1.03: 3 % faster than it was recorded). */
  rate: number;
}

export interface BeatTrack {
  grid: BeatGrid | null | undefined;
  /** Seconds. */
  duration: number;
}

const trusted = (grid: BeatGrid | null | undefined): grid is BeatGrid =>
  !!grid && !grid.drift && grid.confidence >= MIN_GRID_CONFIDENCE && grid.period > 0;

/** The plan for `from` → `to` over `bars` bars of `from`; null: crossfade as usual. */
export function planBeatSync(from: BeatTrack, to: BeatTrack, bars: number, sampleRate: number): BeatSyncPlan | null {
  const a = from.grid;
  const b = to.grid;
  if (!trusted(a) || !trusted(b) || !(from.duration > 0) || !(sampleRate > 0)) return null;

  // One beat of the successor lasts one of ours; or half or two, which locks as well.
  const rate = [1, 2, 0.5]
    .map((beats) => b.period / (a.period * beats))
    .reduce((best, r) => (Math.abs(r - 1) < Math.abs(best - 1) ? r : best));
  if (Math.abs(rate - 1) > MAX_BEND) return null;

  const bar = a.period * BEATS_PER_BAR;
  const fade = bars * bar;
  const glide = Math.max(MIN_GLIDE_S, Math.abs(rate - 1) * 100 * GLIDE_S_PER_PERCENT);
  // The mix ends with our last beat, not over an outro nobody can beat-match.
  const end = Math.min(from.duration, a.lastBeat + a.period);
  if (from.duration - end > MAX_OUTRO_S) return null;
  if (to.duration > 0 && to.duration < 2 * fade + glide) return null;

  // Our downbeats are at a.firstDownbeat + k bars. The successor's first downbeat, read at
  // `rate`, comes b.firstDownbeat / rate after it enters.
  const phase = a.firstDownbeat - b.firstDownbeat / rate;
  const start = phase + Math.floor((end - fade - phase) / bar + 1e-6) * bar;
  if (start < from.duration / 2) return null; // too short a track for a mix this long
  return {
    startAt: start * sampleRate,
    barFrames: bar * sampleRate,
    lastStartAt: (end - bar) * sampleRate,
    fadeFrames: Math.round(fade * sampleRate),
    glideFrames: Math.round(glide * sampleRate),
    rate,
  };
}
