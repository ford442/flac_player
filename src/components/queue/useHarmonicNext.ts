import { useMemo } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { harmonicMatches } from '../../analysis/musical';
import { getCatalogDb, type CatalogTrack } from '../../catalog/db';
import { fromCatalogTrack } from '../../catalog/libraryQuery';
import { catalogKeyOf, readMergedRows } from '../../catalog/trackAnalysis';
import type { PlaylistTrack } from '../../types/library';

export interface HarmonicNextState {
  /** The track as the catalog has it now (tempo and key merged in); null when it has no row. */
  row: CatalogTrack | null;
  /** What mixes out of it, the closest first; nothing already in `queued`. */
  matches: PlaylistTrack[];
}

/** Library tracks that follow `track` harmonically (Camelot ±1, tempo ±6 %), live. */
export function useHarmonicNext(track: PlaylistTrack | null, queued: readonly PlaylistTrack[], limit = 5): HarmonicNextState | null {
  const rows = useLiveQuery(() => readMergedRows(getCatalogDb()).catch(() => []), []);
  const key = track ? catalogKeyOf(track) : null;
  const source = key?.[0];
  const sourceId = key?.[1];
  return useMemo(() => {
    if (!rows) return null;
    const row = rows.find((r) => r.source === source && r.sourceId === sourceId) ?? null;
    if (!row) return { row, matches: [] };
    const taken = new Set([row.id, ...queued.map((t) => t.id)]);
    const candidates = rows.filter((r) => !r.trashed && !taken.has(r.id));
    return { row, matches: harmonicMatches(row, candidates, limit).map(fromCatalogTrack) };
  }, [rows, source, sourceId, queued, limit]);
}
