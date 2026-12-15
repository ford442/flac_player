// The small, always-loaded side of the track analysis: the handle the lazily loaded
// scheduler (analysis/instance.ts, its own chunk) registers, and the React hook the
// Settings panel reads progress through.

import { useSyncExternalStore } from 'react';
import type { AnalysisProgress } from './analysisScheduler';

export interface TrackAnalysisHandle {
  getProgress(): AnalysisProgress;
  subscribe(listener: (p: AnalysisProgress) => void): () => void;
  setFullLibrary(on: boolean): Promise<void>;
  setPaused(paused: boolean): Promise<void>;
  stop(): void;
}

let handle: TrackAnalysisHandle | null = null;
const swaps = new Set<() => void>();

export function setTrackAnalysisHandle(next: TrackAnalysisHandle | null): void {
  handle = next;
  for (const swap of swaps) swap();
}

export function getTrackAnalysis(): TrackAnalysisHandle | null {
  return handle;
}

/** `?analysis=off` keeps the track analysis from starting (tests, slow devices). */
export function analysisDisabledByUrl(search = typeof location !== 'undefined' ? location.search : ''): boolean {
  return new URLSearchParams(search).get('analysis') === 'off';
}

/** Stop the running analysis, if any. */
export function stopTrackAnalysis(): void {
  const current = handle;
  setTrackAnalysisHandle(null);
  current?.stop();
}

function subscribe(listener: () => void): () => void {
  let current = handle;
  let off = current?.subscribe(listener) ?? null;
  const swap = () => {
    if (handle === current) return;
    off?.();
    current = handle;
    off = current?.subscribe(listener) ?? null;
    listener();
  };
  swaps.add(swap);
  return () => {
    swaps.delete(swap);
    off?.();
  };
}

/** Progress of the page's track analysis; null when it is not running. */
export function useTrackAnalysisProgress(): AnalysisProgress | null {
  return useSyncExternalStore(subscribe, () => handle?.getProgress() ?? null, () => null);
}
