// Track analysis ↔ catalog: which rows need analysing, how a result lands in IndexedDB,
// and how it shows up in the library (merged into the row only where the host or the
// folder scan left a field empty). ReplayGain from the file's tags wins over gains
// derived from the measured loudness; the host's values win over both. A tempo the
// listener tapped (`trackOverrides`) wins over everything.

import { albumReplayGain, trackReplayGain } from '../analysis/loudness';
import { effectiveTempo, parseKey, type BeatGrid } from '../analysis/musical';
import { ANALYZER_USABLE_VERSION, ANALYZER_VERSION, type AnalysisLevel, type AnalysisOutput } from '../analysis/protocol';
import type { PlaylistTrack } from '../types/library';
import { parseLocalTrackId, trackSource, type TrackSource } from '../types/track';
import { replayGainTagsToTrackFields } from '../utils/replayGain';
import { albumKey } from './names';
import type { CatalogAnalysis, CatalogAnalysisData, CatalogArtwork, CatalogDb, CatalogTrack, CatalogTrackOverride } from './db';

export type CatalogKey = [TrackSource, string];

export const keyString = (source: string, sourceId: string): string => `${source}\u0000${sourceId}`;
const rowKeyString = (row: Pick<CatalogTrack, 'source' | 'sourceId'>) => keyString(row.source, row.sourceId);

/** The catalog key of a playing / queued track (library and folder tracks only). */
export function catalogKeyOf(track: Pick<PlaylistTrack, 'id' | 'source' | 'local'>): CatalogKey | null {
  const source = trackSource(track);
  if (source === 'library') return ['library', track.id];
  if (source !== 'local') return null;
  const ref = track.local ?? parseLocalTrackId(track.id);
  return ref ? ['local', `${ref.folderId}:${ref.path}`] : null;
}

/** Identity of the bytes behind a row: a different signature means analyse again. */
export function analysisSignature(row: Pick<PlaylistTrack, 'url' | 'size' | 'local'>): string {
  if (row.local) return `local:${row.local.size}:${row.local.mtime}`;
  return `url:${row.url}|${row.size ?? ''}`;
}

/** Results of this version still hold (analysis/protocol.ts). */
export function isUsableVersion(a: Pick<CatalogAnalysis, 'version'>): boolean {
  return a.version >= ANALYZER_USABLE_VERSION && a.version <= ANALYZER_VERSION;
}

/** The analysis applies to this row as it is now. */
export function isUsableAnalysis(row: Pick<PlaylistTrack, 'url' | 'size' | 'local'>, a: CatalogAnalysis | undefined): a is CatalogAnalysis {
  return !!a && isUsableVersion(a) && a.signature === analysisSignature(row);
}

/** The pass `row` needs no more of: an older version's full pass counts as its tags pass. */
export function analysedLevel(row: CatalogTrack, a: CatalogAnalysis | undefined): AnalysisLevel | null {
  if (!isUsableAnalysis(row, a) || a.level === 'none') return null;
  return a.level === 'full' && a.version === ANALYZER_VERSION ? 'full' : 'tags';
}

/** Attempts at one level before it is left alone (until the file or the analyzer changes). */
export const MAX_ANALYSIS_ATTEMPTS = 3;

/** True when `row` should be analysed (again) at `target`. */
export function needsAnalysis(row: CatalogTrack, a: CatalogAnalysis | undefined, target: AnalysisLevel): boolean {
  if (row.trashed) return false;
  if (!isUsableAnalysis(row, a)) return true;
  const have = analysedLevel(row, a);
  if (have === 'full' || have === target) return false;
  const failure = a.failure;
  return !failure || failure.level !== target || failure.attempts < MAX_ANALYSIS_ATTEMPTS;
}

const stripExtension = (name: string) => name.replace(/\.[^/.]+$/, '');

/** The host titles untagged uploads with their file name; a tag title is better. */
function titleIsFileName(row: CatalogTrack): boolean {
  return !row.title || row.title === row.name || row.title === stripExtension(row.name);
}

const hasReplayGain = (t: Pick<PlaylistTrack, 'replaygain_track_db' | 'replaygain_album_db'>) =>
  t.replaygain_track_db !== undefined || t.replaygain_album_db !== undefined;

/** The album a merged row belongs to (aggregates.ts groups by the same key). */
export function rowAlbumId(row: Pick<CatalogTrack, 'album' | 'albumArtist' | 'artist' | 'author'>): string | null {
  if (!row.album?.trim()) return null;
  return albumKey((row.albumArtist || row.artist || row.author || '').trim(), row.album);
}

/** The listener's tap, the host's value or the measurement, in that order. */
function applyMusical(out: CatalogTrack, a: CatalogAnalysis | undefined, override: CatalogTrackOverride | undefined): CatalogTrack {
  if (override?.bpm) {
    out.bpm = effectiveTempo(a, override.bpm).bpm;
    out.bpmTapped = true;
  } else {
    out.bpm = out.bpm && out.bpm > 0 ? out.bpm : a?.bpm;
  }
  const host = parseKey(out.key) ?? parseKey(out.camelot);
  out.key = host?.key ?? a?.key;
  out.camelot = host?.camelot ?? a?.camelot;
  return out;
}

/** `row` with the analysis filled into the fields the host / scan left empty. */
export function applyAnalysis(row: CatalogTrack, a: CatalogAnalysis | undefined, override?: CatalogTrackOverride): CatalogTrack {
  if (!isUsableAnalysis(row, a) || a.level === 'none') {
    return override || row.key || row.camelot ? applyMusical({ ...row }, undefined, override) : row;
  }
  const { tags, specs } = a;
  const out: CatalogTrack = { ...row };
  if (tags.title && titleIsFileName(row)) out.title = tags.title;
  if (tags.artist && !row.artist && !row.author) {
    out.artist = tags.artist;
    out.author = tags.artist;
  }
  out.album ??= tags.album;
  out.albumArtist ??= tags.albumArtist;
  out.year ??= tags.year;
  out.genre ??= tags.genre;
  out.trackNo ??= tags.trackNo;
  out.discNo ??= tags.discNo;
  out.duration ??= specs.duration;
  out.sampleRate ??= specs.sampleRate;
  out.channels ??= specs.channels;
  out.bitsPerSample ??= specs.bitsPerSample;
  out.codec ??= specs.codec;
  out.artworkHash ??= a.artworkHash;
  if (!hasReplayGain(row)) {
    if (a.replayGain && (a.replayGain.trackDb !== undefined || a.replayGain.albumDb !== undefined)) {
      Object.assign(out, replayGainTagsToTrackFields(a.replayGain));
    } else {
      const track = trackReplayGain(a.loudness);
      if (track) {
        out.replaygain_track_db = track.gainDb;
        out.replaygain_track_peak = track.peak;
      }
      if (a.albumGain && a.albumGain.albumId === rowAlbumId(out)) {
        out.replaygain_album_db = a.albumGain.gainDb;
        out.replaygain_album_peak = a.albumGain.peak;
      }
    }
  }
  return applyMusical(out, a, override);
}

/** Every row with its analysis (and what the listener set) applied. */
export function mergeAnalysis(
  rows: readonly CatalogTrack[],
  analyses: readonly CatalogAnalysis[],
  overrides: readonly CatalogTrackOverride[] = [],
): CatalogTrack[] {
  const byKey = new Map(analyses.map((a) => [rowKeyString(a), a]));
  const overrideByKey = new Map(overrides.map((o) => [rowKeyString(o), o]));
  return rows.map((row) => applyAnalysis(row, byKey.get(rowKeyString(row)), overrideByKey.get(rowKeyString(row))));
}

/** Every catalog row, merged. */
export async function readMergedRows(db: CatalogDb): Promise<CatalogTrack[]> {
  const [rows, analyses, overrides] = await Promise.all([db.tracks.toArray(), db.analysis.toArray(), db.trackOverrides.toArray()]);
  return mergeAnalysis(rows, analyses, overrides);
}

/** One track merged, live from the catalog; undefined when it has no row. */
export async function readMergedRow(db: CatalogDb, key: CatalogKey): Promise<CatalogTrack | undefined> {
  const [row, analysis, override] = await Promise.all([db.tracks.get(key), db.analysis.get(key), db.trackOverrides.get(key)]);
  return row && applyAnalysis(row, analysis, override);
}

/** The beat grid to mix `key` by, with a tapped tempo applied; null when there is none. */
export async function readBeatGrid(db: CatalogDb, key: CatalogKey): Promise<BeatGrid | null> {
  const [row, analysis, override] = await Promise.all([db.tracks.get(key), db.analysis.get(key), db.trackOverrides.get(key)]);
  if (!row || !isUsableAnalysis(row, analysis)) return null;
  return effectiveTempo(analysis, override?.bpm).beatGrid ?? null;
}

/** Keep a tapped tempo for `key` on this device; null goes back to the measured one. */
export async function writeTappedTempo(db: CatalogDb, key: CatalogKey, bpm: number | null, now = Date.now()): Promise<void> {
  if (bpm === null) await db.trackOverrides.delete(key);
  else await db.trackOverrides.put({ source: key[0], sourceId: key[1], bpm, updatedAt: now });
}

export interface AnalysisWrite {
  key: CatalogKey;
  signature: string;
  level: AnalysisLevel;
  output?: AnalysisOutput;
  error?: string;
}

/** The analysis row a job's outcome leaves (keeps a better earlier result when a retry fails). */
export function analysisRowFor(write: AnalysisWrite, previous: CatalogAnalysis | undefined, now = Date.now()): CatalogAnalysis {
  const [source, sourceId] = write.key;
  const prev = previous && isUsableVersion(previous) && previous.signature === write.signature ? previous : undefined;
  const output = write.output;
  const base: CatalogAnalysis = output
    ? {
      source,
      sourceId,
      version: ANALYZER_VERSION,
      signature: write.signature,
      level: output.level,
      analyzedAt: now,
      tags: output.tags,
      specs: output.specs,
      ...(output.replayGain ? { replayGain: output.replayGain } : {}),
      ...(output.artwork ? { artworkHash: output.artwork.hash } : {}),
      ...(output.loudness ? { loudness: output.loudness } : {}),
      ...output.musical,
      ...(output.loudness && prev?.albumGain ? { albumGain: prev.albumGain } : {}),
    }
    : prev ?? {
      source, sourceId, version: ANALYZER_VERSION, signature: write.signature, level: 'none', analyzedAt: now, tags: {}, specs: {},
    };
  if (prev?.level === 'full' && base.level !== 'full') {
    // A failed full retry that only re-read tags keeps the earlier full result.
    const { bpm, bpmConfidence, beatGrid, key, camelot, keyConfidence } = prev;
    Object.assign(base, {
      level: 'full', version: prev.version, loudness: prev.loudness, albumGain: prev.albumGain,
      specs: { ...base.specs, duration: prev.specs.duration }, bpm, bpmConfidence, beatGrid, key, camelot, keyConfidence,
    });
  }
  if (write.error) {
    const attempts = prev?.failure?.level === write.level ? prev.failure.attempts + 1 : 1;
    base.failure = { level: write.level, message: write.error.slice(0, 300), at: now, attempts };
  } else {
    delete base.failure;
  }
  return base;
}

/** Store a batch of job outcomes: rows, the bulky data and new artwork. */
export async function writeAnalysisResults(db: CatalogDb, writes: readonly AnalysisWrite[], now = Date.now()): Promise<void> {
  if (writes.length === 0) return;
  await db.transaction('rw', db.analysis, db.analysisData, db.artwork, async () => {
    const previous = await db.analysis.bulkGet(writes.map((w) => w.key));
    const rows = writes.map((w, i) => analysisRowFor(w, previous[i], now));
    await db.analysis.bulkPut(rows);
    const data: CatalogAnalysisData[] = writes
      .filter((w) => w.output?.level === 'full')
      .map((w) => ({
        source: w.key[0], sourceId: w.key[1], waveform: w.output!.waveform, histogram: w.output!.histogram,
        ...(w.output!.beats ? { beats: w.output!.beats } : {}),
      }));
    if (data.length > 0) await db.analysisData.bulkPut(data);
    const art = new Map<string, CatalogArtwork>();
    for (const w of writes) {
      const a = w.output?.artwork;
      if (!a || art.has(a.hash)) continue;
      art.set(a.hash, {
        hash: a.hash, blob: new Blob([new Uint8Array(a.data)], { type: a.mime }), mime: a.mime, size: a.data.byteLength,
        ...(a.thumb ? { thumb: a.thumb } : {}),
      });
    }
    if (art.size > 0) {
      const known = await db.artwork.bulkGet([...art.keys()]);
      const fresh = [...art.values()].filter((_, i) => !known[i]);
      if (fresh.length > 0) await db.artwork.bulkPut(fresh);
    }
  });
}

/**
 * Derive ReplayGain 2.0 album gains for `albumIds` (all albums when omitted): an album
 * gets one when every track on it has a full analysis and none has ReplayGain from the
 * host or its tags. Writes only rows whose value changed.
 */
export async function refreshAlbumGains(db: CatalogDb, albumIds?: ReadonlySet<string>): Promise<number> {
  const [rows, analyses] = await Promise.all([db.tracks.toArray(), db.analysis.toArray()]);
  const byKey = new Map(analyses.map((a) => [rowKeyString(a), a]));
  const albums = new Map<string, { row: CatalogTrack; analysis: CatalogAnalysis | undefined }[]>();
  for (const row of rows) {
    if (row.trashed) continue;
    const analysis = byKey.get(rowKeyString(row));
    const id = rowAlbumId(applyAnalysis(row, analysis));
    if (!id || (albumIds && !albumIds.has(id))) continue;
    const list = albums.get(id) ?? [];
    list.push({ row, analysis });
    albums.set(id, list);
  }

  const changed: CatalogAnalysis[] = [];
  for (const [albumId, tracks] of albums) {
    const eligible = tracks.every(({ row, analysis }) => isUsableAnalysis(row, analysis) && analysis.level === 'full'
      && analysis.loudness?.integratedLufs != null && !hasReplayGain(row)
      && analysis.replayGain?.trackDb === undefined && analysis.replayGain?.albumDb === undefined);
    let gain: CatalogAnalysis['albumGain'];
    if (eligible) {
      const data = await db.analysisData.bulkGet(tracks.map(({ row }) => [row.source, row.sourceId] as CatalogKey));
      if (data.every((d) => d?.histogram)) {
        const derived = albumReplayGain(tracks.map(({ analysis }, i) => ({ histogram: data[i]!.histogram!, truePeak: analysis!.loudness!.truePeak })));
        if (derived) gain = { albumId, gainDb: derived.gainDb, peak: derived.peak };
      }
    }
    for (const { analysis } of tracks) {
      if (!analysis) continue;
      const same = gain
        ? analysis.albumGain?.albumId === gain.albumId && analysis.albumGain.gainDb === gain.gainDb && analysis.albumGain.peak === gain.peak
        : analysis.albumGain === undefined;
      if (same) continue;
      const next = { ...analysis };
      if (gain) next.albumGain = gain;
      else delete next.albumGain;
      changed.push(next);
    }
  }
  if (changed.length > 0) await db.analysis.bulkPut(changed);
  return changed.length;
}
