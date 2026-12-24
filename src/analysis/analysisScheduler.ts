// Main-thread side of the track analysis (#295): decides what to analyse next, hands one
// job at a time to the worker (src/workers/trackAnalysisWorker.ts), sets its pace from
// the transport and writes the results into the catalog in batches.
//
// The queue is derived from IndexedDB every time it runs dry (rows without a current
// analysis), so it is resumable for free: a reload picks up where the last session
// stopped, and nothing is analysed twice while its file and ANALYZER_VERSION stay put.
//
// What gets analysed, in order:
//   0. full pass for the track request() asked for (the next one, when beat sync needs
//      its beat grid), downloaded if it has to be
//   1. full pass, no network: local-folder tracks and tracks in the offline cache
//   2. tags pass (ranged reads of the tag region) for every other library track
//   3. full pass for library tracks that have been played
//   4. full pass for the rest, only after the user asks ("Analyze library")
//
// Playback comes first: the worker holds while a track loads, keeps to half a core and
// 4x real time while one plays, and holds for a while after the engine reports an
// underrun. The current track is never analysed while it is current (its bytes are on
// their way to the speakers; it is analysed from the cache afterwards).

import { liveQuery, type Subscription } from 'dexie';
import { readState, writeState, type CatalogAnalysis, type CatalogDb, type CatalogTrack } from '../catalog/db';
import { rebuildAggregates } from '../catalog/aggregates';
import {
  analysedLevel, applyAnalysis, analysisSignature, catalogKeyOf, keyString, needsAnalysis,
  refreshAlbumGains, rowAlbumId, writeAnalysisResults, type AnalysisWrite, type CatalogKey,
} from '../catalog/trackAnalysis';
import type { PlayerStore } from '../player/playerStore';
import type { PlaylistTrack } from '../types/library';
import type {
  AnalysisJob, AnalysisLevel, AnalysisPace, AnalysisSource, MainToWorker, WorkerToMain,
} from './protocol';

export interface AnalysisWorkerPort {
  postMessage(message: MainToWorker): void;
  onmessage: ((event: MessageEvent<WorkerToMain>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  terminate(): void;
}

export interface AnalysisSchedulerDeps {
  db: CatalogDb;
  store: PlayerStore;
  createWorker(): AnalysisWorkerPort | null;
  loadWasm(): Promise<WebAssembly.Module | ArrayBuffer>;
  /** The `File` of a local-folder row, without prompting (rejects when access lapsed). */
  resolveLocal(row: CatalogTrack): Promise<Blob>;
  /** URLs in the offline cache. */
  cachedUrls(): ReadonlySet<string>;
  isOnline(): boolean;
  /** Engine underrun counter, when the engine output plays. */
  getUnderruns(): number | null;
  /** Full-pass results were written to the catalog. */
  onMeasured?(): void;
}

export type AnalysisState = 'starting' | 'running' | 'waiting' | 'idle' | 'paused' | 'unavailable' | 'stopped';

export interface AnalysisProgress {
  state: AnalysisState;
  /** Library and folder tracks (not trashed). */
  total: number;
  /** Tracks with current tags (or better). */
  tagged: number;
  /** Tracks with a current full pass (loudness, waveform). */
  measured: number;
  /** Jobs left in this round. */
  pending: number;
  /** "Analyze library": full pass for every track, downloads included. */
  fullLibrary: boolean;
  /** Name of the track being analysed. */
  current: string | null;
}

export interface AnalysisSettings {
  fullLibrary: boolean;
  paused: boolean;
}

export const ANALYSIS_SETTINGS_KEY = 'analysis.settings';
/** Results written per batch (each write re-runs the library's live query). */
const FLUSH_COUNT = 25;
const FLUSH_MS = 3000;
/** Least time between two reads of the whole catalog to plan a round. */
const REPLAN_MS = 30_000;
/** Pause after the engine reports an underrun while analysis ran. */
const UNDERRUN_HOLD_MS = 30_000;
const AGGREGATES_MS = 30_000;

interface PlannedJob {
  key: CatalogKey;
  row: CatalogTrack;
  level: AnalysisLevel;
}

export interface AnalysisPlan {
  jobs: PlannedJob[];
  total: number;
  tagged: number;
  measured: number;
}

/** The round's jobs, in priority order (see the header). */
export function planAnalysis(
  rows: readonly CatalogTrack[],
  analyses: ReadonlyMap<string, CatalogAnalysis>,
  opts: {
    cached: ReadonlySet<string>; fullLibrary: boolean; online: boolean; skip: ReadonlySet<string>;
    /** Key of the track somebody waits for: a full pass before anything else. */
    wanted?: string | null;
  },
): AnalysisPlan {
  const wantedFull: PlannedJob[] = [];
  const offlineFull: PlannedJob[] = [];
  const tags: PlannedJob[] = [];
  const played: PlannedJob[] = [];
  const rest: PlannedJob[] = [];
  let total = 0;
  let tagged = 0;
  let measured = 0;
  for (const row of rows) {
    if (row.trashed || (row.source !== 'library' && row.source !== 'local')) continue;
    total++;
    const k = keyString(row.source, row.sourceId);
    const a = analyses.get(k);
    const level = analysedLevel(row, a);
    if (level) tagged++;
    if (level === 'full') measured++;
    if (opts.skip.has(k)) continue;
    const key: CatalogKey = [row.source, row.sourceId];
    const local = row.source === 'local';
    const cached = !local && opts.cached.has(row.url);
    const wasPlayed = (row.play_count ?? 0) > 0 || !!row.last_played;
    if (k === opts.wanted && (local || cached || opts.online) && needsAnalysis(row, a, 'full')) {
      wantedFull.push({ key, row, level: 'full' });
      continue;
    }
    if (local || cached) {
      if (needsAnalysis(row, a, 'full')) offlineFull.push({ key, row, level: 'full' });
      continue;
    }
    if (!opts.online) continue;
    if (wasPlayed || opts.fullLibrary) {
      if (needsAnalysis(row, a, 'full')) (wasPlayed ? played : rest).push({ key, row, level: 'full' });
      continue;
    }
    if (needsAnalysis(row, a, 'tags')) tags.push({ key, row, level: 'tags' });
  }
  played.sort((x, y) => (y.row.last_played ?? '').localeCompare(x.row.last_played ?? ''));
  // The whole-library pass goes in catalog order (newest first, like the default sort).
  rest.sort((x, y) => y.row.addedAt - x.row.addedAt);
  return { jobs: [...wantedFull, ...offlineFull, ...tags, ...played, ...rest], total, tagged, measured };
}

export class TrackAnalysisScheduler {
  private worker: AnalysisWorkerPort | null = null;
  private workerFailures = 0;
  private running = false;
  private settings: AnalysisSettings = { fullLibrary: false, paused: false };
  private jobs: PlannedJob[] = [];
  private plannedAt = -Infinity;
  private dirty = true;
  /** Rows that failed in a way a retry this session will not fix (folder access). */
  private readonly skip = new Set<string>();
  private wakeUp: (() => void) | null = null;
  private nextJobId = 1;
  private readonly pending = new Map<number, { resolve: (msg: WorkerToMain) => void; reject: (err: Error) => void }>();
  private buffer: AnalysisWrite[] = [];
  private bufferSince = 0;
  private lastAggregates = 0;
  private aggregatesDue = false;
  private pace: AnalysisPace = 'idle';
  private holdUntil = 0;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private lastUnderruns: number | null = null;
  private progress: AnalysisProgress = {
    state: 'starting', total: 0, tagged: 0, measured: 0, pending: 0, fullLibrary: false, current: null,
  };
  private readonly listeners = new Set<(p: AnalysisProgress) => void>();
  private unsubscribers: (() => void)[] = [];
  private currentKey: string | null = null;
  private wanted: string | null = null;

  constructor(private readonly deps: AnalysisSchedulerDeps) {}

  /** Begin (idempotent). Resolves once the loop is running. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const saved = await readState<Partial<AnalysisSettings>>(this.deps.db, ANALYSIS_SETTINGS_KEY).catch(() => undefined);
    this.settings = { fullLibrary: !!saved?.fullLibrary, paused: !!saved?.paused };
    this.publish({ fullLibrary: this.settings.fullLibrary });

    const { store } = this.deps;
    this.unsubscribers.push(store.subscribe((state, prev) => {
      if (state.transport.status !== prev.transport.status) this.updatePace();
      if (state.transport.currentTrack !== prev.transport.currentTrack) {
        const key = state.transport.currentTrack ? catalogKeyOf(state.transport.currentTrack) : null;
        const next = key ? keyString(...key) : null;
        if (next !== this.currentKey) {
          // The track that stopped being current may be in the cache now: plan again.
          if (this.currentKey) this.markDirty();
          this.currentKey = next;
        }
      }
    }));
    const initial = store.getState().transport.currentTrack;
    const initialKey = initial ? catalogKeyOf(initial) : null;
    this.currentKey = initialKey ? keyString(...initialKey) : null;

    // A sync or a folder scan finishing rewrites `sources`: plan again.
    let first = true;
    const sub: Subscription = liveQuery(() => this.deps.db.sources.toArray()).subscribe({
      next: () => { if (first) { first = false; return; } this.markDirty(); },
      error: () => {},
    });
    this.unsubscribers.push(() => sub.unsubscribe());
    this.updatePace();
    void this.loop();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    for (const off of this.unsubscribers) off();
    this.unsubscribers = [];
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.failPending(new Error('Analysis stopped'));
    this.worker?.terminate();
    this.worker = null;
    this.wake();
    void this.flush();
    this.publish({ state: 'stopped', current: null });
  }

  getProgress(): AnalysisProgress {
    return this.progress;
  }

  subscribe(listener: (p: AnalysisProgress) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** "Analyze library": full pass for every track (downloads every file once). */
  async setFullLibrary(on: boolean): Promise<void> {
    await this.saveSettings({ ...this.settings, fullLibrary: on });
    this.markDirty();
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.saveSettings({ ...this.settings, paused });
    this.updatePace();
    this.wake();
  }

  /** Measure `track` next (once: asking again for the same one changes nothing). */
  request(track: PlaylistTrack): void {
    const key = catalogKeyOf(track);
    const wanted = key && keyString(...key);
    if (!wanted || wanted === this.wanted) return;
    this.wanted = wanted;
    this.markDirty();
  }

  /** Plan again at the next chance (new rows, a played track, a changed setting). */
  markDirty(): void {
    this.dirty = true;
    this.jobs = [];
    this.wake();
  }

  private async saveSettings(next: AnalysisSettings): Promise<void> {
    this.settings = next;
    this.publish({ fullLibrary: next.fullLibrary });
    await writeState(this.deps.db, ANALYSIS_SETTINGS_KEY, next).catch(() => {});
  }

  private publish(patch: Partial<AnalysisProgress>): void {
    this.progress = { ...this.progress, ...patch };
    for (const listener of this.listeners) listener(this.progress);
  }

  private wake(): void {
    const wake = this.wakeUp;
    this.wakeUp = null;
    wake?.();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { if (this.wakeUp === done) this.wakeUp = null; resolve(); }, ms);
      const done = () => { clearTimeout(timer); resolve(); };
      this.wakeUp = done;
    });
  }

  // ---- pace -------------------------------------------------------------------------

  private computePace(): AnalysisPace {
    if (this.settings.paused) return 'hold';
    if (Date.now() < this.holdUntil) return 'hold';
    const status = this.deps.store.getState().transport.status;
    if (status === 'loading') return 'hold';
    if (status === 'playing') return 'background';
    return 'idle';
  }

  private updatePace(): void {
    const pace = this.computePace();
    if (pace !== this.pace) {
      this.pace = pace;
      this.worker?.postMessage({ type: 'pace', pace });
    }
    if (pace !== 'hold') this.wake();
  }

  /** The engine dropped frames while analysis ran: back off for a while. */
  private checkUnderruns(): void {
    const now = this.deps.getUnderruns();
    const before = this.lastUnderruns;
    this.lastUnderruns = now;
    if (now === null || before === null || now <= before) return;
    this.holdUntil = Date.now() + UNDERRUN_HOLD_MS;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => { this.holdTimer = null; this.updatePace(); }, UNDERRUN_HOLD_MS + 10);
    this.updatePace();
  }

  // ---- worker -----------------------------------------------------------------------

  private async ensureWorker(): Promise<AnalysisWorkerPort | null> {
    if (this.worker) return this.worker;
    if (this.workerFailures >= 3) return null;
    let wasm: WebAssembly.Module | ArrayBuffer;
    try {
      wasm = await this.deps.loadWasm();
    } catch {
      this.workerFailures++;
      return null;
    }
    const worker = this.deps.createWorker();
    if (!worker) { this.workerFailures = Infinity; return null; }
    worker.onmessage = (event) => {
      const msg = event.data;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      waiter.resolve(msg);
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      this.workerFailures++;
      worker.terminate();
      if (this.worker === worker) this.worker = null;
      this.failPending(new Error(event.message || 'Analysis worker failed'));
    };
    worker.postMessage({ type: 'init', wasm });
    worker.postMessage({ type: 'pace', pace: this.pace });
    this.worker = worker;
    return worker;
  }

  private failPending(err: Error): void {
    const waiters = [...this.pending.values()];
    this.pending.clear();
    for (const w of waiters) w.reject(err);
  }

  private run(job: AnalysisJob): Promise<WorkerToMain> {
    return new Promise((resolve, reject) => {
      this.pending.set(job.id, { resolve, reject });
      this.worker!.postMessage({ type: 'job', job });
    });
  }

  // ---- loop -------------------------------------------------------------------------

  private async replan(): Promise<void> {
    const { db } = this.deps;
    const [rows, analyses] = await Promise.all([db.tracks.toArray(), db.analysis.toArray()]);
    const byKey = new Map(analyses.map((a) => [keyString(a.source, a.sourceId), a]));
    const skip = new Set(this.skip);
    if (this.currentKey) skip.add(this.currentKey);
    const plan = planAnalysis(rows, byKey, {
      cached: this.deps.cachedUrls(),
      fullLibrary: this.settings.fullLibrary,
      online: this.deps.isOnline(),
      skip,
      wanted: this.wanted,
    });
    this.jobs = plan.jobs;
    this.plannedAt = Date.now();
    this.dirty = false;
    this.publish({ total: plan.total, tagged: plan.tagged, measured: plan.measured, pending: plan.jobs.length });
  }

  private async sourceFor(job: PlannedJob): Promise<AnalysisSource | null> {
    if (job.row.source === 'local') {
      try {
        const blob = await this.deps.resolveLocal(job.row);
        return { kind: 'blob', blob, name: job.row.name };
      } catch {
        // Folder access lapsed (needs a click to grant again): not a failure of the file.
        this.skip.add(keyString(...job.key));
        return null;
      }
    }
    return { kind: 'url', url: job.row.url, size: job.row.size ?? null };
  }

  private async loop(): Promise<void> {
    try {
      while (this.running) {
        if (this.pace === 'hold') {
          if (this.buffer.length > 0) await this.flush();
          this.publish({ state: this.settings.paused ? 'paused' : 'waiting', current: null });
          await this.sleep(60_000);
          continue;
        }
        if (this.jobs.length === 0) {
          if (this.buffer.length > 0) await this.flush();
          if (this.aggregatesDue) await this.rebuildAggregates();
          const wait = this.plannedAt + REPLAN_MS - Date.now();
          if (!this.dirty && wait > 0) {
            this.publish({ state: 'idle', current: null, pending: 0 });
            await this.sleep(wait);
            if (!this.dirty) continue;
          }
          await this.replan();
          if (this.jobs.length === 0) {
            this.publish({ state: 'idle', current: null });
            await this.sleep(REPLAN_MS * 10);
            continue;
          }
        }
        const worker = await this.ensureWorker();
        if (!worker) {
          this.publish({ state: 'unavailable', current: null });
          return;
        }
        const job = this.jobs.shift()!;
        const source = await this.sourceFor(job);
        if (!source) continue;
        this.publish({ state: 'running', current: job.row.title || job.row.name, pending: this.jobs.length + 1 });
        this.checkUnderruns();
        await this.analyse(job, source);
        this.checkUnderruns();
        this.publish({ pending: this.jobs.length });
        // Whoever asked for it is waiting; the rest is written in batches.
        const awaited = keyString(...job.key) === this.wanted;
        if (awaited || this.buffer.length >= FLUSH_COUNT || Date.now() - this.bufferSince >= FLUSH_MS) await this.flush();
      }
    } catch (err) {
      console.warn('[trackAnalysis] stopped', err);
      this.publish({ state: 'unavailable', current: null });
    }
  }

  private async analyse(job: PlannedJob, source: AnalysisSource): Promise<void> {
    const id = this.nextJobId++;
    const write: AnalysisWrite = { key: job.key, signature: analysisSignature(job.row), level: job.level };
    try {
      const msg = await this.run({ id, key: job.key, source, level: job.level });
      if (msg.type === 'result') write.output = msg.output;
      else {
        write.error = msg.message;
        if (msg.partial) write.output = msg.partial;
      }
    } catch (err) {
      // The worker died mid-job; the job may have been the cause.
      write.error = err instanceof Error ? err.message : String(err);
      if (!this.running) return;
    }
    if (this.buffer.length === 0) this.bufferSince = Date.now();
    this.buffer.push(write);
    if (write.output) {
      const level = write.output.level;
      this.publish({
        tagged: this.progress.tagged + 1,
        measured: this.progress.measured + (level === 'full' ? 1 : 0),
      });
    }
  }

  private async flush(): Promise<void> {
    const writes = this.buffer;
    this.buffer = [];
    if (writes.length === 0) return;
    const { db } = this.deps;
    try {
      await writeAnalysisResults(db, writes);
      if (writes.some((w) => w.output?.level === 'full')) this.deps.onMeasured?.();
      // Albums whose tracks gained a full analysis (or new album tags) may now have a gain.
      const keys = writes.map((w) => w.key);
      const [rows, analyses] = await Promise.all([db.tracks.bulkGet(keys), db.analysis.bulkGet(keys)]);
      const albums = new Set<string>();
      rows.forEach((row, i) => {
        if (!row) return;
        const id = rowAlbumId(applyAnalysis(row, analyses[i]));
        if (id) albums.add(id);
      });
      if (albums.size > 0) await refreshAlbumGains(db, albums);
      this.aggregatesDue = true;
      if (Date.now() - this.lastAggregates >= AGGREGATES_MS) await this.rebuildAggregates();
    } catch (err) {
      console.warn('[trackAnalysis] could not store results', err);
    }
  }

  private async rebuildAggregates(): Promise<void> {
    this.aggregatesDue = false;
    this.lastAggregates = Date.now();
    await rebuildAggregates(this.deps.db).catch(() => {});
  }
}
