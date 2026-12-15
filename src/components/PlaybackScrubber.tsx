// The scrubber is one of the two places that subscribe to the clock (#258): it
// re-renders at most 4×/s, its parents not at all.

import React, { createContext, useContext, useMemo } from 'react';
import { useStoredWaveform } from '../analysis/useStoredWaveform';
import { useGpuChoresOverview, type GpuChoresOverviewState } from '../hooks/useGpuChoresOverview';
import { selectIsLoading, useAnalyser, useClock, usePlaybackEngine, useTransport } from '../player/selectors';
import { useActions } from './PlayerActionsContext';
import { WaveformOverview } from './WaveformOverview';

/**
 * Scrubber peaks from gpu-chores when the output has the decoded track, else the
 * track analysis waveform stored in the catalog (empty until either exists).
 */
export type OverviewData = Pick<GpuChoresOverviewState, 'minmax' | 'rms' | 'peak' | 'backend' | 'reason'>;

const EMPTY_OVERVIEW: OverviewData = { minmax: null, rms: null, peak: null, backend: null, reason: null };
const TrackOverviewContext = createContext<OverviewData>(EMPTY_OVERVIEW);

/** Reduces the decoded track to scrubber peaks once per track and shares them. */
export const TrackOverviewProvider: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const engine = usePlaybackEngine();
  const currentTrack = useTransport((t) => t.currentTrack);
  const trackKey = currentTrack?.id ?? currentTrack?.url ?? null;
  const isLoading = useTransport(selectIsLoading);
  const overview = useGpuChoresOverview({ trackKey, isLoading, getDecodedPcm: () => engine.getDecodedPcm() });
  const stored = useStoredWaveform(currentTrack);
  const value = useMemo<OverviewData>(
    () => (overview.minmax || !stored ? overview : { ...overview, minmax: stored }),
    [overview, stored],
  );
  return <TrackOverviewContext.Provider value={value}>{children}</TrackOverviewContext.Provider>;
};

export function useTrackOverview(): OverviewData {
  return useContext(TrackOverviewContext);
}

export const PlaybackScrubber: React.FC<{ className?: string }> = ({ className }) => {
  const { position, duration } = useClock();
  const overview = useTrackOverview();
  const analyser = useAnalyser();
  const { seek } = useActions();
  return (
    <WaveformOverview
      className={className}
      minmax={overview.minmax}
      currentTime={position}
      duration={duration}
      onSeek={seek}
      analyser={analyser}
      rms={overview.rms}
      peak={overview.peak}
      backend={overview.backend}
      reason={overview.reason}
    />
  );
};
