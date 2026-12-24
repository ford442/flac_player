import type { LocalFileRef, TrackSource } from './track';

export interface PlaylistTrack {
  id: string;
  name: string;
  /** Unset on tracks saved before #258; read it through `trackSource()`. */
  source?: TrackSource;
  /** The file behind a dropped/picked `local` track; never persisted. */
  file?: File;
  /** A file in a granted folder (#284); resolved to a `File` at play time. */
  local?: LocalFileRef;
  title?: string;
  url: string;
  rating?: number;
  description?: string;
  author?: string;
  artist?: string;
  genre?: string;
  cover_url?: string;
  last_played?: string;
  type?: string;
  duration?: number;
  /** File size in bytes, when the library host reports it. */
  size?: number;
  play_count?: number;
  tags?: string[];
  created_at?: string;
  generation_model?: string;
  version?: string;
  prompt?: string;
  /** ReplayGain track gain in dB (from file tags or API). */
  replaygain_track_db?: number;
  /** ReplayGain album gain in dB (from file tags or API). */
  replaygain_album_db?: number;
  /** ReplayGain track peak (linear 0–1+, from file tags or API). */
  replaygain_track_peak?: number;
  /** ReplayGain album peak (linear 0–1+, from file tags or API). */
  replaygain_album_peak?: number;
  /** Beats per minute: tapped by the listener, from the host, or measured. */
  bpm?: number;
  /** `bpm` was tapped by the listener (kept on this device). */
  bpmTapped?: boolean;
  /** Musical key (`Am`, `F#`), and its place on the Camelot wheel (`8A`). */
  key?: string;
  camelot?: string;
}

export interface ShareResponse {
  share_id: string;
  short_url: string;
  full_url: string;
  expires_at?: string;
}

export interface CloudPlaylist {
  id: string;
  title: string;
  description?: string;
  track_ids: string[];
  created_at?: string;
  updated_at?: string;
}

export interface LibraryStats {
  total_tracks: number;
  rated_4plus: number;
  total_duration_hours: number;
  total_play_count: number;
  untagged_count: number;
  trash_count: number;
  unique_tags: number;
  top_tags: { name: string; count: number }[];
}

export interface TagInfo {
  name: string;
  count: number;
}

export type SortBy = 'date' | 'rating' | 'name' | 'last_played' | 'genre' | 'play_count' | 'bpm' | 'key' | 'random';
