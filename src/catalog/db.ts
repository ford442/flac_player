// The library catalog in IndexedDB (Dexie): every source's tracks, derived albums and
// artists, playlists and small app state. The offline source of truth for the library;
// audio bytes stay in trackCache (Cache API).

import Dexie, { type Table } from 'dexie';
import type { PlaylistTrack } from '../types/library';
import type { LocalPlaylist } from '../types/playlist';
import type { TrackSource } from '../types/track';
import type { AnalysisLevel, AnalysisSpecs, AnalysisTags } from '../analysis/protocol';
import type { LoudnessHistogram, LoudnessSummary } from '../analysis/loudness';
import type { MusicalFeatures } from '../analysis/musical';
import type { ReplayGainTags } from '../utils/replayGain';

export const CATALOG_DB_NAME = 'flac_player';

/** A track row. `[source+sourceId]` is the key; library rows use the API id as `sourceId`. */
export interface CatalogTrack extends Omit<PlaylistTrack, 'file' | 'source'> {
  source: TrackSource;
  sourceId: string;
  /** When the track entered the library (created_at, else first seen), epoch ms. */
  addedAt: number;
  album?: string;
  /** From the file's tags (track analysis); groups compilations under one album. */
  albumArtist?: string;
  year?: number;
  trackNo?: number;
  discNo?: number;
  /** `artwork` key of the embedded cover (track analysis). */
  artworkHash?: string;
  sampleRate?: number;
  bitsPerSample?: number;
  channels?: number;
  codec?: string;
  /** Hidden from the library; the host keeps trashed rows. */
  trashed?: boolean;
}

export interface CatalogAlbum {
  /** Normalized `artist|album`. */
  id: string;
  title: string;
  artist: string;
  year?: number;
  trackCount: number;
  sources: TrackSource[];
}

export interface CatalogArtist {
  /** Normalized name. */
  id: string;
  name: string;
  trackCount: number;
  albumCount: number;
}

/** Cover art, keyed by its SHA-256 so identical art is stored once (track analysis). */
export interface CatalogArtwork {
  hash: string;
  blob: Blob;
  mime: string;
  size: number;
  /** Small copy for lists and grids, when the analysis worker could draw one. */
  thumb?: Blob;
}

/**
 * What the track analysis (src/analysis/) learned about one file. Its own table, so a
 * remote sync, which rewrites `tracks` rows, never overwrites it; the library view
 * merges it into the rows (catalog/trackAnalysis.ts). Used while `version` is at least
 * ANALYZER_USABLE_VERSION and `signature` matches the file (`analysisSignature`).
 * Tempo, beat grid and key (`bpm`, `beatGrid`, `key`, `camelot`) come from the full pass.
 */
export interface CatalogAnalysis extends MusicalFeatures {
  source: TrackSource;
  sourceId: string;
  version: number;
  signature: string;
  /** What succeeded; `none` when even the tags pass failed. */
  level: AnalysisLevel | 'none';
  analyzedAt: number;
  /** The last attempt at `failedLevel` failed (`attempts` in a row). */
  failure?: { level: AnalysisLevel; message: string; at: number; attempts: number };
  tags: AnalysisTags;
  specs: AnalysisSpecs;
  /** ReplayGain tags in the file. */
  replayGain?: ReplayGainTags;
  artworkHash?: string;
  /** Full pass only. */
  loudness?: LoudnessSummary;
  /** ReplayGain 2.0 album gain over every analysed track of `albumId` (catalog/trackAnalysis.ts). */
  albumGain?: { albumId: string; gainDb: number; peak: number };
}

/** The bulky part of a full analysis, read one track at a time (scrubber, album gain). */
export interface CatalogAnalysisData {
  source: TrackSource;
  sourceId: string;
  /** Scrubber min/max pairs as signed bytes (analysis/waveform.ts). */
  waveform?: Int8Array;
  /** Gating-block histogram for album loudness. */
  histogram?: LoudnessHistogram;
  /** Tracked beats, seconds (the constant grid is `CatalogAnalysis.beatGrid`). */
  beats?: Float32Array;
}

/** What the listener set for a track on this device; never sent to the host. */
export interface CatalogTrackOverride {
  source: TrackSource;
  sourceId: string;
  /** Tapped tempo, beats per minute (analysis/musical.ts `effectiveTempo`). */
  bpm?: number;
  updatedAt: number;
}

export interface CatalogSource {
  /** `library` for the remote host; local folders get their own ids (Phase 2). */
  id: string;
  kind: 'remote' | 'folder' | 'files';
  label: string;
  trackCount: number;
  lastSyncAt?: number;
}

/** Resumable scanner progress per source (Phase 2). */
export interface CatalogScanState {
  sourceId: string;
  cursor?: string;
  scanned: number;
  total?: number;
  updatedAt: number;
}

export interface CatalogStateRow {
  key: string;
  value: unknown;
}

/** A named DSP rack preset (src/audio/rack/rackPreset.ts; `preset` is normalized on read). */
export interface CatalogRackPreset {
  id: string;
  name: string;
  preset: unknown;
  createdAt: number;
  updatedAt: number;
}

/**
 * An imported impulse response at its own rate: planar f32, `channels` × `frames`
 * (src/audio/rack/rackIr.ts). The rack controller prepares it for the context rate.
 */
export interface CatalogImpulseResponse {
  id: string;
  name: string;
  sampleRate: number;
  channels: number;
  frames: number;
  data: ArrayBuffer;
  /** Frames dropped at import (longer than the stored cap). */
  truncatedFrames: number;
  createdAt: number;
}

export class CatalogDb extends Dexie {
  tracks!: Table<CatalogTrack, [string, string]>;
  albums!: Table<CatalogAlbum, string>;
  artists!: Table<CatalogArtist, string>;
  artwork!: Table<CatalogArtwork, string>;
  sources!: Table<CatalogSource, string>;
  scanState!: Table<CatalogScanState, string>;
  playlists!: Table<LocalPlaylist, string>;
  state!: Table<CatalogStateRow, string>;
  analysis!: Table<CatalogAnalysis, [string, string]>;
  analysisData!: Table<CatalogAnalysisData, [string, string]>;
  rackPresets!: Table<CatalogRackPreset, string>;
  impulseResponses!: Table<CatalogImpulseResponse, string>;
  trackOverrides!: Table<CatalogTrackOverride, [string, string]>;

  /** The IndexedDB factory this catalog opens on (legacy imports read other databases from it). */
  readonly factory: IDBFactory | undefined;

  constructor(name = CATALOG_DB_NAME, deps?: { indexedDB: IDBFactory; IDBKeyRange: typeof IDBKeyRange }) {
    super(name, deps);
    this.factory = deps ? deps.indexedDB : globalThis.indexedDB;
    // Add a new version() for schema changes; never edit a shipped one.
    this.version(1).stores({
      tracks: '[source+sourceId], album, artist, year, sampleRate, bitsPerSample, channels, rating, *tags, addedAt',
      albums: 'id, artist, year',
      artists: 'id',
      artwork: 'hash',
      sources: 'id',
      scanState: 'sourceId',
      playlists: 'id, updatedAt',
      state: 'key',
    });
    // Track analysis (#295): kept apart from `tracks` so a sync cannot overwrite it.
    this.version(2).stores({
      analysis: '[source+sourceId]',
      analysisData: '[source+sourceId]',
    });
    // DSP rack: named presets and imported impulse responses. The per-output-device
    // preset lives in `state` (`rack:device:<sinkId>`).
    this.version(3).stores({
      rackPresets: 'id, name, updatedAt',
      impulseResponses: 'id, name, createdAt',
    });
    // Tap-tempo overrides: neither a sync nor a new analysis touches them.
    this.version(4).stores({
      trackOverrides: '[source+sourceId]',
    });
  }
}

let shared: CatalogDb | null = null;

/** The app's catalog, opened on first use against the current global IndexedDB. */
export function getCatalogDb(): CatalogDb {
  if (!shared) {
    shared = new CatalogDb(CATALOG_DB_NAME, { indexedDB: globalThis.indexedDB, IDBKeyRange: globalThis.IDBKeyRange });
  }
  return shared;
}

/** Close and forget the shared catalog (tests swap the IndexedDB factory between cases). */
export function closeCatalogDb(): void {
  shared?.close();
  shared = null;
}

export async function readState<T>(db: CatalogDb, key: string): Promise<T | undefined> {
  return (await db.state.get(key))?.value as T | undefined;
}

export async function writeState(db: CatalogDb, key: string, value: unknown): Promise<void> {
  await db.state.put({ key, value });
}

/** Library-source rows: the `[source+sourceId]` range for one source. */
export function sourceRange(db: CatalogDb, source: TrackSource) {
  return db.tracks.where('[source+sourceId]').between([source, Dexie.minKey], [source, Dexie.maxKey]);
}
