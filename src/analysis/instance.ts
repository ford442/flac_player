// The app's track analysis scheduler, wired to the real worker, dsp-chain.wasm, the
// catalog, the offline cache and the playback engine. Loaded on demand (its own chunk)
// a few seconds after the player opens; the page talks to it through analysisHandle.ts.

import { loadDspWasm } from '../audio/DspChainNode';
import { getCatalogDb } from '../catalog/db';
import { fromCatalogTrack } from '../catalog/libraryQuery';
import type { PlaybackEngine } from '../player/PlaybackEngine';
import { resolveLocalFile } from '../storage/localLibrary';
import { getCachedTrackList } from '../storage/trackCache';
import { getTrackAnalysis, setTrackAnalysisHandle } from './analysisHandle';
import { TrackAnalysisScheduler, type AnalysisWorkerPort } from './analysisScheduler';

function createWorker(): AnalysisWorkerPort | null {
  if (typeof Worker === 'undefined') return null;
  try {
    return new Worker(new URL('../workers/trackAnalysisWorker.ts', import.meta.url)) as unknown as AnalysisWorkerPort;
  } catch {
    return null;
  }
}

/** Start the page's scheduler (idempotent). */
export function startTrackAnalysis(engine: PlaybackEngine): void {
  if (getTrackAnalysis() || typeof indexedDB === 'undefined') return;
  const db = getCatalogDb();
  const scheduler = new TrackAnalysisScheduler({
    db,
    store: engine.store,
    createWorker,
    loadWasm: async () => (await loadDspWasm()).module,
    resolveLocal: (row) => resolveLocalFile(fromCatalogTrack(row), db),
    cachedUrls: () => new Set(getCachedTrackList().map((e) => e.url)),
    isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
    getUnderruns: () => engine.getUnderruns(),
    onMeasured: () => engine.refreshBeats(),
  });
  const onOnline = () => scheduler.markDirty();
  window.addEventListener('online', onOnline);
  // Beat sync: the next track's grid has to be there before the transition.
  engine.setBeatGridRequester((track) => scheduler.request(track));
  setTrackAnalysisHandle({
    getProgress: () => scheduler.getProgress(),
    subscribe: (listener) => scheduler.subscribe(listener),
    setFullLibrary: (on) => scheduler.setFullLibrary(on),
    setPaused: (paused) => scheduler.setPaused(paused),
    stop: () => {
      window.removeEventListener('online', onOnline);
      engine.setBeatGridRequester(null);
      scheduler.stop();
    },
  });
  void scheduler.start();
}
