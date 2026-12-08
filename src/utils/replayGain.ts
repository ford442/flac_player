import type { ICommonTagsResult } from 'music-metadata';
import type { PlaylistTrack } from '../types/library';

/**
 * User-selectable ReplayGain application mode. `auto` uses the album gain while
 * the queue plays an album in order (a neighbouring item shares the current
 * track's album) and the track gain otherwise.
 */
export type ReplayGainMode = 'off' | 'track' | 'album' | 'auto';

export const REPLAYGAIN_MODES: readonly ReplayGainMode[] = ['off', 'track', 'album', 'auto'];
export const REPLAYGAIN_DB_MIN = -12;
export const REPLAYGAIN_DB_MAX = 12;
export const PREAMP_DB_MIN = -12;
export const PREAMP_DB_MAX = 12;
export const DEFAULT_REPLAYGAIN_MODE: ReplayGainMode = 'off';

export interface ReplayGainTags {
  trackDb?: number;
  albumDb?: number;
  trackPeak?: number;
  albumPeak?: number;
}

export interface ReplayGainSettings {
  mode: ReplayGainMode;
  /** The true-peak limiter after the EQ. Peak protection below does not depend on it. */
  limiterEnabled: boolean;
  /** dB added to the tag gain of tracks with ReplayGain tags (default 0). */
  preampDb?: number;
  /** dB applied to tracks without ReplayGain tags (default 0). */
  untaggedPreampDb?: number;
}

/** Where the gain came from: a tag, the untagged pre-amp, or nothing (mode off). */
export type ReplayGainSource = 'album' | 'track' | 'untagged' | 'off';

export interface ResolvedReplayGain {
  source: ReplayGainSource;
  /** Final gain: tag (clamped) + pre-amp, lowered by peak protection. */
  gainDb: number;
  /** The peak tag paired with the chosen gain (same source), when present. */
  peak?: number;
  /** Peak protection lowered the gain. */
  peakLimited: boolean;
}

/** The queue around the track being played (for `auto`). */
export interface ReplayGainQueueContext {
  queue: readonly PlaylistTrack[];
  /** Index of the current track in `queue`; found by id when omitted or stale. */
  index?: number;
}

/** Convert decibels to linear gain (10^(dB/20)). */
export function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

/** Clamp ReplayGain offset to a safe playback range. */
export function clampReplayGainDb(db: number): number {
  return Math.max(REPLAYGAIN_DB_MIN, Math.min(REPLAYGAIN_DB_MAX, db));
}

/** Parse ReplayGain tags from music-metadata `common` fields. */
export function parseReplayGainFromCommon(
  common: Pick<
    ICommonTagsResult,
    'replaygain_track_gain' | 'replaygain_album_gain' | 'replaygain_track_peak' | 'replaygain_album_peak'
  >,
): ReplayGainTags {
  const trackDb = common.replaygain_track_gain?.dB;
  const albumDb = common.replaygain_album_gain?.dB;
  const trackPeak = common.replaygain_track_peak?.ratio;
  const albumPeak = common.replaygain_album_peak?.ratio;

  return {
    trackDb: typeof trackDb === 'number' && Number.isFinite(trackDb) ? trackDb : undefined,
    albumDb: typeof albumDb === 'number' && Number.isFinite(albumDb) ? albumDb : undefined,
    trackPeak: typeof trackPeak === 'number' && Number.isFinite(trackPeak) ? trackPeak : undefined,
    albumPeak: typeof albumPeak === 'number' && Number.isFinite(albumPeak) ? albumPeak : undefined,
  };
}

/** Map parsed tags onto PlaylistTrack optional fields. */
export function replayGainTagsToTrackFields(tags: ReplayGainTags): Partial<PlaylistTrack> {
  const fields: Partial<PlaylistTrack> = {};
  if (tags.trackDb !== undefined) fields.replaygain_track_db = tags.trackDb;
  if (tags.albumDb !== undefined) fields.replaygain_album_db = tags.albumDb;
  if (tags.trackPeak !== undefined) fields.replaygain_track_peak = tags.trackPeak;
  if (tags.albumPeak !== undefined) fields.replaygain_album_peak = tags.albumPeak;
  return fields;
}

export function hasReplayGainMetadata(track: PlaylistTrack): boolean {
  return track.replaygain_track_db !== undefined || track.replaygain_album_db !== undefined;
}

function clampPreampDb(db: number | undefined): number {
  if (db === undefined || !Number.isFinite(db)) return 0;
  return Math.max(PREAMP_DB_MIN, Math.min(PREAMP_DB_MAX, db));
}

/**
 * Two queue items belong to the same album when both carry the same album gain
 * and album peak: those tags are computed over the whole album, so tracks of
 * one album share them and tracks of different albums practically never do.
 */
export function sharesAlbum(a: PlaylistTrack | undefined, b: PlaylistTrack | undefined): boolean {
  if (!a || !b || a.id === b.id) return false;
  if (a.replaygain_album_db === undefined || b.replaygain_album_db === undefined) return false;
  return a.replaygain_album_db === b.replaygain_album_db && a.replaygain_album_peak === b.replaygain_album_peak;
}

/** `auto`: is the track played as part of its album (a queue neighbour shares the album)? */
export function isPlayedAsAlbum(track: PlaylistTrack, context?: ReplayGainQueueContext): boolean {
  if (!context || context.queue.length < 2) return false;
  const { queue } = context;
  let index = context.index ?? -1;
  if (queue[index]?.id !== track.id) index = queue.findIndex((t) => t.id === track.id);
  if (index < 0) return false;
  return sharesAlbum(track, queue[index - 1]) || sharesAlbum(track, queue[index + 1]);
}

/** Which tag the mode reads for this track: the preferred one, else the other one. */
function chooseTag(
  track: PlaylistTrack,
  mode: Exclude<ReplayGainMode, 'off'>,
  context?: ReplayGainQueueContext
): 'album' | 'track' | null {
  const hasAlbum = track.replaygain_album_db !== undefined;
  const hasTrack = track.replaygain_track_db !== undefined;
  const preferAlbum = mode === 'album' || (mode === 'auto' && isPlayedAsAlbum(track, context));
  if (preferAlbum) return hasAlbum ? 'album' : hasTrack ? 'track' : null;
  return hasTrack ? 'track' : hasAlbum ? 'album' : null;
}

/**
 * The gain for `track`. Album mode uses the track's own album gain, then its
 * track gain. The peak always comes from the same tag as the gain, and peak
 * protection (gain x peak <= 0 dBFS) applies whether or not the limiter is on.
 * The pre-amp is added for tagged tracks; untagged tracks get the untagged pre-amp.
 */
export function resolveReplayGain(
  track: PlaylistTrack,
  settings: ReplayGainSettings,
  context?: ReplayGainQueueContext
): ResolvedReplayGain {
  if (settings.mode === 'off') return { source: 'off', gainDb: 0, peakLimited: false };
  const tag = chooseTag(track, settings.mode, context);
  if (!tag) return { source: 'untagged', gainDb: clampPreampDb(settings.untaggedPreampDb), peakLimited: false };

  const tagDb = tag === 'album' ? track.replaygain_album_db! : track.replaygain_track_db!;
  const peak = tag === 'album' ? track.replaygain_album_peak : track.replaygain_track_peak;
  const gainDb = clampReplayGainDb(tagDb) + clampPreampDb(settings.preampDb);
  const limited = applyPeakProtection(gainDb, peak);
  return {
    source: tag,
    gainDb: limited,
    ...(peak !== undefined ? { peak } : {}),
    peakLimited: limited < gainDb,
  };
}

/**
 * Lower `gainDb` so that `peak` (linear, the tag paired with the gain) stays at
 * or below full scale. Never raises the gain; no peak, no change.
 */
export function applyPeakProtection(gainDb: number, peak: number | undefined): number {
  if (peak === undefined || !Number.isFinite(peak) || peak <= 0) return gainDb;
  return Math.min(gainDb, -20 * Math.log10(peak));
}

export function computeReplayGainLinear(
  track: PlaylistTrack,
  settings: ReplayGainSettings,
  context?: ReplayGainQueueContext
): number {
  return dbToLinear(resolveReplayGain(track, settings, context).gainDb);
}
