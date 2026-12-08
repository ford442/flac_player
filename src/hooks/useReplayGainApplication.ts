import type { ConfigurableAudioBackend } from '../types/audio';
import type { PlaylistTrack } from '../types/library';
import { fetchReplayGainFromUrl } from '../utils/fetchReplayGain';
import { LOCAL_URL_SCHEME } from '../types/track';
import {
  computeReplayGainLinear,
  replayGainTagsToTrackFields,
  type ReplayGainSettings,
} from '../utils/replayGain';

/** A backend or the PlaybackEngine (which re-applies it to each new backend). */
export type ReplayGainTarget = Pick<ConfigurableAudioBackend, 'setReplayGainLinear' | 'setReplayGainLimiter'>;

export interface ReplayGainApplicationOptions {
  player: ReplayGainTarget | null;
  track: PlaylistTrack;
  /** The queue around `track` (`auto` mode looks at its neighbours). */
  queue: readonly PlaylistTrack[];
  /** Index of `track` in `queue`, when known (the engine's cursor). */
  queueIndex?: number;
  settings: ReplayGainSettings;
}

/**
 * Merge fetched ReplayGain tags into a track when API metadata is missing. The tags come from
 * the shared probe (one ranged head read per file); callers apply them when they arrive.
 */
export async function enrichTrackReplayGain(track: PlaylistTrack, signal?: AbortSignal): Promise<PlaylistTrack> {
  if (track.replaygain_track_db !== undefined || track.replaygain_album_db !== undefined) {
    return track;
  }
  // Local tracks carry their tags from the drop or the folder scan; nothing to fetch.
  if (!track.url || track.url.startsWith('blob:') || track.url.startsWith(LOCAL_URL_SCHEME)) return track;

  const tags = await fetchReplayGainFromUrl(track.url, signal, track.size);
  if (!tags) return track;
  return { ...track, ...replayGainTagsToTrackFields(tags) };
}

export function applyReplayGainToPlayer({
  player,
  track,
  queue,
  queueIndex,
  settings,
}: ReplayGainApplicationOptions): void {
  if (!player?.setReplayGainLinear) return;

  const linear = computeReplayGainLinear(track, settings, { queue, index: queueIndex });
  player.setReplayGainLinear(linear);
  player.setReplayGainLimiter?.(settings.limiterEnabled);
}
