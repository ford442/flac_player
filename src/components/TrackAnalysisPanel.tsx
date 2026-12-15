import React, { useId } from 'react';
import { getTrackAnalysis, useTrackAnalysisProgress } from '../analysis/analysisHandle';
import type { AnalysisProgress } from '../analysis/analysisScheduler';

function statusText(p: AnalysisProgress): string {
  switch (p.state) {
    case 'running': return p.current ? `Analysing “${p.current}”` : 'Analysing…';
    case 'waiting': return 'Waiting for playback (a track is loading)';
    case 'paused': return 'Paused';
    case 'idle': return 'Up to date';
    case 'unavailable': return 'Unavailable in this browser';
    case 'stopped': return 'Stopped';
    default: return 'Starting…';
  }
}

/**
 * Settings readout and controls for the background track analysis (#295): how much of
 * the library has tags and loudness, what runs now, "analyse everything", pause.
 */
export const TrackAnalysisPanel: React.FC = () => {
  const id = useId();
  const progress = useTrackAnalysisProgress();
  if (!progress) {
    return <p className="text-xs text-gray-400">Track analysis starts shortly after the player opens.</p>;
  }
  const scheduler = getTrackAnalysis();
  const paused = progress.state === 'paused';
  return (
    <div className="space-y-3">
      <p className="text-sm text-white" role="status" aria-live="polite">{statusText(progress)}</p>
      <div className="space-y-1">
        <label htmlFor={`${id}-measured`} className="block text-xs text-gray-400">
          {progress.tagged} of {progress.total} tracks read · {progress.measured} measured
          {progress.pending > 0 ? ` · ${progress.pending} queued` : ''}
        </label>
        <progress id={`${id}-measured`} className="w-full h-1.5 accent-cyan-400"
          max={Math.max(1, progress.total)} value={progress.measured} />
      </div>
      <label className="flex items-start gap-3 text-sm text-white cursor-pointer">
        <input type="checkbox" className="mt-1" checked={progress.fullLibrary}
          onChange={(e) => void scheduler?.setFullLibrary(e.target.checked)} />
        <span>
          <span className="font-medium">Analyze whole library</span>
          <span className="block text-xs text-gray-400 mt-1">
            Measures every track, which downloads each file once. Without it, played,
            downloaded and local-folder tracks are measured and the rest only have their tags read.
          </span>
        </span>
      </label>
      <button type="button" className="px-3 py-1.5 text-xs rounded-lg bg-white/10 hover:bg-white/20 text-white"
        onClick={() => void scheduler?.setPaused(!paused)}>
        {paused ? 'Resume analysis' : 'Pause analysis'}
      </button>
    </div>
  );
};
