// Tempo, beat grid and key of a track: what the analysis stores (measured by
// src/engine/dsp_features.h), key names and the Camelot wheel, and which tracks mix
// with which. No DOM, no storage: the worker, the catalog and the views share it.

/** A constant beat grid, seconds into the file. */
export interface BeatGrid {
  /** Seconds per beat. */
  period: number;
  /** First grid beat at or after 0 (the grid runs through intros without a beat). */
  firstBeat: number;
  /** First downbeat, assuming 4 beats to the bar. */
  firstDownbeat: number;
  /** Last beat that is really there; an outro without a beat may follow. */
  lastBeat: number;
  /** 0..1: how surely every beat of the track is on the grid. */
  confidence: number;
  /** The tempo moves or changes: the grid holds for parts of the track at best. */
  drift: boolean;
}

/** What one full pass finds out; each part only when there is one. */
export interface MusicalFeatures {
  bpm?: number;
  /** 0..1: how clearly this metrical level beats half, double and the rest. */
  bpmConfidence?: number;
  beatGrid?: BeatGrid;
  /** `Am`, `F#`, `Bb`… */
  key?: string;
  /** Camelot wheel code of `key`: `8A`. */
  camelot?: string;
  keyConfidence?: number;
}

const MAJOR = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'] as const;
const MINOR = ['Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'Bbm', 'Bm'] as const;

/** `tonic` 0 = C … 11 = B. */
export function keyName(tonic: number, minor: boolean): string {
  return (minor ? MINOR : MAJOR)[((tonic % 12) + 12) % 12]!;
}

/** The wheel: fifths clockwise from 8B = C / 8A = Am (as dsp_key_camelot in dsp_key.h). */
export function camelotCode(tonic: number, minor: boolean): string {
  const major = minor ? tonic + 3 : tonic;
  return `${((major * 7 + 7) % 12) + 1}${minor ? 'A' : 'B'}`;
}

/** Every key in wheel order (1A, 1B, 2A…), for pickers. */
export const CAMELOT_KEYS: readonly { camelot: string; key: string }[] = Array.from({ length: 24 }, (_, i) => {
  const tonic = i % 12;
  const minor = i < 12;
  return { camelot: camelotCode(tonic, minor), key: keyName(tonic, minor) };
}).sort((a, b) => parseInt(a.camelot, 10) - parseInt(b.camelot, 10) || a.camelot.localeCompare(b.camelot));

const NATURALS: Readonly<Record<string, number>> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };

/** A key someone else wrote down (`A minor`, `Am`, `Bb`, `8A`) as ours; null when it is none. */
export function parseKey(text: string | undefined): { key: string; camelot: string } | null {
  const s = text?.trim();
  if (!s) return null;
  const wheel = /^0?(1[0-2]|[1-9])\s*([AB])$/i.exec(s);
  if (wheel) {
    const code = `${wheel[1]}${wheel[2]!.toUpperCase()}`;
    return CAMELOT_KEYS.find((k) => k.camelot === code) ?? null;
  }
  const named = /^([A-Ga-g])([#♯b♭]?)\s*(maj(?:or)?|min(?:or)?|m)?$/.exec(s);
  if (!named) return null;
  const accidental = !named[2] ? 0 : '#♯'.includes(named[2]) ? 1 : -1;
  const tonic = (NATURALS[named[1]!.toLowerCase()]! + accidental + 12) % 12;
  const minor = !!named[3] && !named[3].toLowerCase().startsWith('maj');
  return { key: keyName(tonic, minor), camelot: camelotCode(tonic, minor) };
}

/**
 * How well two keys mix: 0 the same, 1 a neighbour on the wheel (±1 with the same letter)
 * or the relative key (same number, other letter); null for anything further.
 */
export function camelotDistance(a: string, b: string): 0 | 1 | null {
  if (a === b) return 0;
  const na = parseInt(a, 10);
  const nb = parseInt(b, 10);
  if (!(na >= 1 && nb >= 1)) return null;
  const sameLetter = a.slice(-1) === b.slice(-1);
  if (na === nb) return 1;
  const step = Math.abs(na - nb);
  return sameLetter && (step === 1 || step === 11) ? 1 : null;
}

/**
 * How far `b` has to be sped up or slowed down to beat with `a` (|ratio - 1|), counting
 * half and double time as the same tempo: 87 and 174 BPM mix as they are.
 */
export function tempoDistance(a: number, b: number): number {
  let best = Infinity;
  for (const m of [0.5, 1, 2]) best = Math.min(best, Math.abs(a / (b * m) - 1));
  return best;
}

/** "Harmonic next" takes tempi this far apart at most. */
export const HARMONIC_BPM_RANGE = 0.06;

export interface Mixable {
  bpm?: number;
  camelot?: string;
}

/**
 * Tracks that mix out of `current`, the closest first: a key at most one step away on the
 * Camelot wheel and a tempo within ±6 %. Empty when `current` has no key or tempo.
 */
export function harmonicMatches<T extends Mixable>(current: Mixable, candidates: Iterable<T>, limit: number): T[] {
  if (!current.camelot || !current.bpm) return [];
  const found: { track: T; cost: number }[] = [];
  for (const track of candidates) {
    if (!track.camelot || !track.bpm) continue;
    const key = camelotDistance(current.camelot, track.camelot);
    const tempo = tempoDistance(current.bpm, track.bpm);
    if (key === null || tempo > HARMONIC_BPM_RANGE) continue;
    // One key step weighs as much as 3 % of tempo.
    found.push({ track, cost: key * 0.03 + tempo });
  }
  return found.sort((x, y) => x.cost - y.cost).slice(0, limit).map((f) => f.track);
}

/** `128` / `92.5`. */
export function formatBpm(bpm: number): string {
  return (Math.round(bpm * 10) / 10).toString();
}

// --- tap tempo ---------------------------------------------------------------------

/** A tapped tempo this close to the measured one (or half / double it) means that one. */
const TAP_SNAP = 0.04;

/**
 * The tempo and grid that apply to a track: the measurement, or what the listener tapped.
 * A tap names the metrical level (the usual mistake of a detector) but is no match for the
 * measurement's precision, so near the measured tempo, or half or double it, the measured
 * grid stays, re-divided. Any other tap replaces the tempo, and no grid is known then.
 */
export function effectiveTempo(
  measured: Pick<MusicalFeatures, 'bpm' | 'beatGrid'> | undefined,
  tappedBpm: number | undefined,
): { bpm?: number; beatGrid?: BeatGrid } {
  const { bpm, beatGrid } = measured ?? {};
  if (!tappedBpm) return { ...(bpm ? { bpm } : {}), ...(beatGrid ? { beatGrid } : {}) };
  if (bpm) {
    for (const m of [1, 2, 0.5]) {
      if (Math.abs(tappedBpm / (bpm * m) - 1) > TAP_SNAP) continue;
      return { bpm: bpm * m, ...(beatGrid ? { beatGrid: rescaleGrid(beatGrid, m) } : {}) };
    }
  }
  return { bpm: tappedBpm };
}

/** The grid with `m` times the beats per minute; the downbeat stays one. */
function rescaleGrid(grid: BeatGrid, m: number): BeatGrid {
  if (m === 1) return grid;
  const period = grid.period / m;
  const toDownbeat = Math.floor(grid.firstDownbeat / period + 1e-6);
  return { ...grid, period, firstBeat: Math.max(0, grid.firstDownbeat - toDownbeat * period) };
}

/** Taps further apart than this start over. */
export const TAP_RESET_MS = 2500;
/** Taps before there is a tempo to show. */
export const MIN_TAPS = 4;
const MAX_TAPS = 32;

/** `taps` (ms) with a new one: a long pause starts over, old ones drop off. */
export function addTap(taps: readonly number[], at: number): number[] {
  const last = taps[taps.length - 1];
  if (last !== undefined && (at - last > TAP_RESET_MS || at < last)) return [at];
  return [...taps.slice(1 - MAX_TAPS), at];
}

/** Beats per minute of a run of taps (least-squares line through them); null for too few. */
export function tappedTempo(taps: readonly number[]): number | null {
  const n = taps.length;
  if (n < MIN_TAPS) return null;
  const meanI = (n - 1) / 2;
  const meanT = taps.reduce((sum, t) => sum + t, 0) / n;
  let num = 0;
  let den = 0;
  taps.forEach((t, i) => { num += (i - meanI) * (t - meanT); den += (i - meanI) ** 2; });
  const period = num / den;
  return period > 0 ? 60000 / period : null;
}
