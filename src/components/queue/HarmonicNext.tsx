import React from 'react';
import { formatBpm } from '../../analysis/musical';
import { getCatalogDb } from '../../catalog/db';
import { catalogKeyOf, writeTappedTempo } from '../../catalog/trackAnalysis';
import { usePlaybackEngine, useQueue, useTransport } from '../../player/selectors';
import { useActions } from '../PlayerActionsContext';
import { formatTempoKey } from '../library/trackFormat';
import { TapTempo } from './TapTempo';
import { useHarmonicNext } from './useHarmonicNext';

/**
 * Under the queue: tempo and key of the playing track (with a tap-tempo correction) and
 * the library tracks that mix out of it, one click away from playing next.
 */
export const HarmonicNext: React.FC = () => {
  const engine = usePlaybackEngine();
  const current = useTransport((t) => t.currentTrack);
  const queued = useQueue((q) => q.tracks);
  const { enqueueNext } = useActions();
  const state = useHarmonicNext(current, queued);
  if (!current || !state?.row) return null;
  const { row, matches } = state;

  const saveTempo = (bpm: number | null) => {
    const key = catalogKeyOf(row);
    if (!key) return;
    void writeTappedTempo(getCatalogDb(), key, bpm)
      .then(() => engine.refreshBeats(), (err: unknown) => console.warn('[tap tempo] not saved', err));
  };

  return (
    <section aria-label="Harmonic next" className="p-3 border-t border-white/10 space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-gray-400">
          Harmonic next
          <span className="ml-2 normal-case font-mono text-purple-300" data-testid="now-tempo-key">
            {formatTempoKey(row) || 'not measured yet'}
          </span>
        </h4>
        <TapTempo
          key={row.id}
          bpm={row.bpm}
          tapped={row.bpmTapped}
          playbackRate={() => engine.getPlaybackRate()}
          onTempo={saveTempo}
        />
      </div>
      {matches.length > 0 ? (
        <ul className="space-y-1">
          {matches.map((track) => (
            <li key={track.id} className="flex items-center gap-2 text-sm">
              <span className="flex-1 min-w-0">
                <span className="block truncate text-white">{track.title || track.name}</span>
                <span className="block truncate text-xs text-gray-400">
                  {track.author || 'Unknown'} • {formatBpm(track.bpm!)} BPM • {track.camelot} {track.key}
                </span>
              </span>
              <button
                type="button"
                onClick={() => enqueueNext(track)}
                aria-label={`Play ${track.title || track.name} next`}
                className="px-2 py-1 text-xs bg-white/10 text-gray-300 rounded hover:bg-white/20 transition-colors"
              >
                ⏭ Next
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-gray-400">
          {row.bpm && row.camelot
            ? 'No other measured track in the library is within one key step and 6 % tempo.'
            : 'Suggestions need the tempo and key of this track; the track analysis measures them in the background.'}
        </p>
      )}
    </section>
  );
};
