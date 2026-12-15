import { useMemo } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { getCatalogDb } from '../catalog/db';
import { analysisSignature, catalogKeyOf } from '../catalog/trackAnalysis';
import type { PlaylistTrack } from '../types/library';
import { ANALYZER_VERSION } from './protocol';
import { waveformLevel } from './waveform';

/**
 * The track analysis waveform of `track` (min/max pairs, the coarsest pyramid level with
 * at least `minBins` bins), live; null until the track has had a full analysis. The
 * scrubber falls back to it when the playing output has no decoded PCM to reduce
 * (FLAC streams through the engine worker).
 */
export function useStoredWaveform(track: PlaylistTrack | null, minBins = 512): Float32Array | null {
  const key = track ? catalogKeyOf(track) : null;
  // A folder track restored from an id alone has no size / mtime to compare.
  const signature = track && (track.local || !key || key[0] === 'library') ? analysisSignature(track) : null;
  const stored = useLiveQuery(async () => {
    if (!key) return null;
    try {
      const db = getCatalogDb();
      const [analysis, data] = await Promise.all([db.analysis.get(key), db.analysisData.get(key)]);
      if (!analysis || analysis.version !== ANALYZER_VERSION || !data?.waveform) return null;
      if (signature !== null && analysis.signature !== signature) return null;
      return data.waveform;
    } catch {
      return null;
    }
  }, [key?.[0], key?.[1], signature]);
  return useMemo(() => (stored ? waveformLevel(stored, minBins) : null), [stored, minBins]);
}
