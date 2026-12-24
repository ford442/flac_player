// Track analysis (#295): catalog merge rules, storage, album gains, the v1 → v2 upgrade
// and the scheduler's planning and pacing (with a fake worker).
import Dexie from 'dexie';
import { describe, expect, it, beforeEach, vi, afterEach } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { CatalogDb, type CatalogAnalysis, type CatalogTrack } from '../src/catalog/db';
import {
  analysisRowFor, analysisSignature, applyAnalysis, catalogKeyOf, keyString, mergeAnalysis, needsAnalysis,
  analysedLevel, readBeatGrid, readMergedRow, refreshAlbumGains, writeAnalysisResults, writeTappedTempo, MAX_ANALYSIS_ATTEMPTS, type AnalysisWrite,
} from '../src/catalog/trackAnalysis';
import { buildAggregates, rebuildAggregates } from '../src/catalog/aggregates';
import { mergeLoudnessHistograms, lufsToEnergy, type LoudnessHistogram } from '../src/analysis/loudness';
import { ANALYZER_VERSION, type AnalysisOutput, type MainToWorker, type WorkerToMain } from '../src/analysis/protocol';
import {
  planAnalysis, TrackAnalysisScheduler, type AnalysisSchedulerDeps, type AnalysisWorkerPort,
} from '../src/analysis/analysisScheduler';
import { track } from './helpers/fakeEngine';
import { createPlayerStore } from '../src/player/playerStore';

const row = (id: string, extra: Partial<CatalogTrack> = {}): CatalogTrack => ({
  id, source: 'library', sourceId: id, name: `${id}.flac`, title: `${id}.flac`, url: `https://h/${id}.flac`, size: 1000, addedAt: 1, ...extra,
});

const analysis = (r: CatalogTrack, extra: Partial<CatalogAnalysis> = {}): CatalogAnalysis => ({
  source: r.source, sourceId: r.sourceId, version: ANALYZER_VERSION, signature: analysisSignature(r),
  level: 'tags', analyzedAt: 1, tags: {}, specs: {}, ...extra,
});

/** A histogram of `n` blocks all at `lufs` (0.1 LU bins from -70). */
function blocksAt(lufs: number, n: number): LoudnessHistogram {
  const bin = Math.floor((lufs + 70) / 0.1);
  return mergeLoudnessHistograms([{
    binLu: 0.1, minLufs: -70, offset: bin, counts: new Uint32Array([n]), energy: new Float64Array([n * lufsToEnergy(lufs)]),
  }]);
}

const fullOutput = (lufs: number, extra: Partial<AnalysisOutput> = {}): AnalysisOutput => ({
  level: 'full', tags: {}, specs: { duration: 100 },
  loudness: { integratedLufs: lufs, rangeLu: 3, truePeak: 0.9, samplePeak: 0.8 },
  histogram: blocksAt(lufs, 1000), waveform: new Int8Array([0, 1, -1, 2]), ...extra,
});

let db: CatalogDb;
beforeEach(() => {
  db = new CatalogDb('analysis-test', { indexedDB: new IDBFactory(), IDBKeyRange });
});

describe('applyAnalysis', () => {
  it('fills only what the host left empty', () => {
    const r = row('a', { artist: 'Host Artist', genre: 'Host' });
    const merged = applyAnalysis(r, analysis(r, {
      tags: { title: 'Real Title', artist: 'Tag Artist', album: 'LP', albumArtist: 'Various', trackNo: 2, discNo: 1, genre: 'Tag', year: 1999 },
      specs: { duration: 181.5, sampleRate: 44100, channels: 2, bitsPerSample: 16, codec: 'FLAC' },
      artworkHash: 'h1',
    }));
    expect(merged).toMatchObject({
      title: 'Real Title', artist: 'Host Artist', genre: 'Host', album: 'LP', albumArtist: 'Various', trackNo: 2, discNo: 1,
      year: 1999, duration: 181.5, sampleRate: 44100, codec: 'FLAC', artworkHash: 'h1',
    });
  });

  it('replaces a file-name title but keeps a real one, and fills author for the list views', () => {
    const named = row('b', { title: 'b' });
    expect(applyAnalysis(named, analysis(named, { tags: { title: 'Tagged', artist: 'X' } }))).toMatchObject({ title: 'Tagged', artist: 'X', author: 'X' });
    const titled = row('c', { title: 'Chosen' });
    expect(applyAnalysis(titled, analysis(titled, { tags: { title: 'Tagged' } })).title).toBe('Chosen');
  });

  it('ignores an analysis of another file or analyzer version', () => {
    const r = row('d');
    expect(applyAnalysis(r, analysis(r, { signature: 'url:other|1', specs: { duration: 5 } })).duration).toBeUndefined();
    expect(applyAnalysis(r, analysis(r, { version: ANALYZER_VERSION + 1, specs: { duration: 5 } })).duration).toBeUndefined();
  });

  it('prefers host ReplayGain, then file tags, then the measurement', () => {
    const loud = { integratedLufs: -8, rangeLu: 4, truePeak: 1.1, samplePeak: 1 };
    const host = row('e', { replaygain_track_db: -2 });
    expect(applyAnalysis(host, analysis(host, { level: 'full', loudness: loud })).replaygain_track_db).toBe(-2);
    const tagged = row('f');
    expect(applyAnalysis(tagged, analysis(tagged, { level: 'full', loudness: loud, replayGain: { trackDb: -6.5, trackPeak: 0.7 } })))
      .toMatchObject({ replaygain_track_db: -6.5, replaygain_track_peak: 0.7 });
    const plain = row('g', { album: 'A', artist: 'B' });
    const merged = applyAnalysis(plain, analysis(plain, {
      level: 'full', loudness: loud, albumGain: { albumId: 'b|a', gainDb: -9.5, peak: 1.2 },
    }));
    expect(merged).toMatchObject({ replaygain_track_db: -10, replaygain_track_peak: 1.1, replaygain_album_db: -9.5, replaygain_album_peak: 1.2 });
    // An album gain computed for another grouping does not apply.
    const moved = applyAnalysis({ ...plain, album: 'Other' }, analysis(plain, { level: 'full', loudness: loud, albumGain: { albumId: 'b|a', gainDb: -9.5, peak: 1.2 } }));
    expect(moved.replaygain_album_db).toBeUndefined();
  });

  it('adds tempo and key; a tap beats the host, the host beats the measurement', () => {
    const r = row('m');
    const measured = analysis(r, { level: 'full', bpm: 126.02, key: 'Am', camelot: '8A' });
    expect(applyAnalysis(r, measured)).toMatchObject({ bpm: 126.02, key: 'Am', camelot: '8A' });
    const host = row('m', { bpm: 125, key: 'C minor' });
    expect(applyAnalysis(host, measured)).toMatchObject({ bpm: 125, key: 'Cm', camelot: '5A' });
    expect(applyAnalysis(row('m', { bpm: 0, key: 'whatever' }), measured)).toMatchObject({ bpm: 126.02, key: 'Am' });
    const tapped = { source: 'library' as const, sourceId: 'm', bpm: 63.5, updatedAt: 1 };
    // Near half the measured tempo: exactly half of it, not what the finger did.
    expect(applyAnalysis(host, measured, tapped)).toMatchObject({ bpm: 63.01, bpmTapped: true });
    expect(applyAnalysis(r, undefined, tapped)).toMatchObject({ bpm: 63.5, bpmTapped: true });
  });

  it('reads a host key even before anything was analysed', () => {
    const plain = row('plain');
    const merged = mergeAnalysis([row('k', { key: 'A minor' }), plain], []);
    expect(merged[0]).toMatchObject({ key: 'Am', camelot: '8A' });
    expect(merged[1]).toBe(plain);
  });

  it('keeps using a version 1 analysis until the new full pass, but asks for that pass', () => {
    const r = row('old');
    const old = analysis(r, { version: 1, level: 'full', tags: { title: 'Kept' }, loudness: { integratedLufs: -10, rangeLu: 1, truePeak: 1, samplePeak: 1 } });
    expect(applyAnalysis(r, old)).toMatchObject({ title: 'Kept', replaygain_track_db: -8 });
    expect(analysedLevel(r, old)).toBe('tags');
    expect(needsAnalysis(r, old, 'full')).toBe(true);
    expect(needsAnalysis(r, old, 'tags')).toBe(false); // no second walk over the host for tags
    // A failed new pass leaves the old measurement, still due.
    const failed = analysisRowFor({ key: ['library', 'old'], signature: old.signature, level: 'full', error: 'net', output: { level: 'tags', tags: {}, specs: {} } }, old);
    expect(failed).toMatchObject({ level: 'full', version: 1, loudness: { integratedLufs: -10 }, failure: { attempts: 1 } });
    expect(needsAnalysis(r, failed, 'full')).toBe(true);
  });

  it('groups compilations by album artist in the aggregates', () => {
    const rows = mergeAnalysis(
      [row('h', { artist: 'One' }), row('i', { artist: 'Two' })],
      [analysis(row('h'), { tags: { album: 'Hits', albumArtist: 'Various' } }), analysis(row('i'), { tags: { album: 'Hits', albumArtist: 'Various' } })],
    );
    const { albums, artists } = buildAggregates(rows);
    expect(albums).toEqual([expect.objectContaining({ id: 'various|hits', artist: 'Various', trackCount: 2 })]);
    expect(artists.map((a) => a.id).sort()).toEqual(['one', 'two']);
  });
});

describe('needsAnalysis / analysisRowFor', () => {
  it('asks again for missing, stale and lower levels; stops after repeated failures', () => {
    const r = row('a');
    expect(needsAnalysis(r, undefined, 'tags')).toBe(true);
    expect(needsAnalysis(r, analysis(r), 'tags')).toBe(false);
    expect(needsAnalysis(r, analysis(r), 'full')).toBe(true);
    expect(needsAnalysis({ ...r, size: 2000 }, analysis(r), 'tags')).toBe(true);
    expect(needsAnalysis({ ...r, trashed: true }, undefined, 'tags')).toBe(false);
    const failing = analysis(r, { failure: { level: 'full', message: 'x', at: 1, attempts: MAX_ANALYSIS_ATTEMPTS } });
    expect(needsAnalysis(r, failing, 'full')).toBe(false);
    expect(needsAnalysis(r, { ...failing, failure: { ...failing.failure!, attempts: 1 } }, 'full')).toBe(true);
  });

  it('keeps a full result when a later full retry fails, and counts failures', () => {
    const r = row('a');
    const write: AnalysisWrite = { key: ['library', 'a'], signature: analysisSignature(r), level: 'full', output: fullOutput(-14) };
    const first = analysisRowFor(write, undefined, 10);
    expect(first).toMatchObject({ level: 'full', loudness: { integratedLufs: -14 }, specs: { duration: 100 } });
    expect(first.failure).toBeUndefined();
    const failed = analysisRowFor({ ...write, output: { level: 'tags', tags: { title: 'T' }, specs: {} }, error: 'boom' }, first, 20);
    expect(failed).toMatchObject({ level: 'full', loudness: { integratedLufs: -14 }, tags: { title: 'T' }, failure: { level: 'full', attempts: 1 } });
    const again = analysisRowFor({ ...write, output: undefined, error: 'boom' }, failed, 30);
    expect(again.failure?.attempts).toBe(2);
    const none = analysisRowFor({ ...write, level: 'tags', output: undefined, error: 'offline' }, undefined, 5);
    expect(none).toMatchObject({ level: 'none', failure: { level: 'tags', attempts: 1 } });
  });

  it('finds the catalog key of library and folder tracks', () => {
    expect(catalogKeyOf({ id: 'x', source: 'library' })).toEqual(['library', 'x']);
    expect(catalogKeyOf({ id: 'local-f1:a/b.flac', source: 'local' })).toEqual(['local', 'f1:a/b.flac']);
    expect(catalogKeyOf({ id: 'url:https://x', source: 'url' })).toBeNull();
  });
});

describe('storage', () => {
  it('writes rows, data and de-duplicated artwork, and survives a sync rewriting the track', async () => {
    const a = row('a', { album: 'LP', artist: 'Band' });
    const b = row('b', { album: 'LP', artist: 'Band' });
    await db.tracks.bulkPut([a, b]);
    const art = { hash: 'cafe', mime: 'image/png', data: new Uint8Array([1, 2, 3]) };
    await writeAnalysisResults(db, [
      { key: ['library', 'a'], signature: analysisSignature(a), level: 'full', output: fullOutput(-10, { artwork: art }) },
      { key: ['library', 'b'], signature: analysisSignature(b), level: 'full', output: fullOutput(-20, { artwork: art }) },
    ]);
    expect(await db.artwork.count()).toBe(1);
    // (fake-indexeddb clones into another realm's Int8Array: compare the values.)
    expect(Array.from((await db.analysisData.get(['library', 'a']))!.waveform!)).toEqual([0, 1, -1, 2]);
    // A sync rewrites the track row; the analysis is untouched.
    await db.tracks.put({ ...a, rating: 5 });
    expect((await db.analysis.get(['library', 'a']))?.artworkHash).toBe('cafe');

    expect(await refreshAlbumGains(db)).toBe(2);
    const gain = (await db.analysis.get(['library', 'a']))!.albumGain!;
    expect(gain.albumId).toBe('band|lp');
    // Equal block counts at -10 and -20 LUFS: the energy mean is -12.6 LUFS, so the
    // relative gate (-22.6) keeps both, and the album reads -12.6 (not the -15 average).
    expect(gain.gainDb).toBeCloseTo(-18 + 12.6, 1);
    expect(gain.peak).toBe(0.9);
    expect(await refreshAlbumGains(db)).toBe(0);

    // A new, unanalysed track on the album withdraws the album gain.
    await db.tracks.put(row('c', { album: 'LP', artist: 'Band' }));
    await refreshAlbumGains(db);
    expect((await db.analysis.get(['library', 'a']))!.albumGain).toBeUndefined();
  });

  it('stores the grid and beats, and gives the mix the grid with a tapped tempo applied', async () => {
    const a = row('a');
    const grid = { period: 0.5, firstBeat: 0.1, firstDownbeat: 1.1, lastBeat: 95.1, confidence: 0.8, drift: false };
    await db.tracks.put(a);
    await writeAnalysisResults(db, [{
      key: ['library', 'a'], signature: analysisSignature(a), level: 'full',
      output: fullOutput(-14, { musical: { bpm: 120, bpmConfidence: 0.9, beatGrid: grid, key: 'Am', camelot: '8A', keyConfidence: 0.7 }, beats: new Float32Array([0.1, 0.6]) }),
    }]);
    expect(await db.analysis.get(['library', 'a'])).toMatchObject({ version: ANALYZER_VERSION, bpm: 120, beatGrid: grid, key: 'Am', camelot: '8A' });
    expect(Array.from((await db.analysisData.get(['library', 'a']))!.beats!)).toHaveLength(2);
    expect(await readBeatGrid(db, ['library', 'a'])).toEqual(grid);

    await writeTappedTempo(db, ['library', 'a'], 61);
    expect(await readMergedRow(db, ['library', 'a'])).toMatchObject({ bpm: 60, bpmTapped: true });
    const halved = (await readBeatGrid(db, ['library', 'a']))!;
    expect(halved.period).toBe(1);
    expect(halved.firstBeat).toBeCloseTo(0.1, 9);
    await writeTappedTempo(db, ['library', 'a'], 97); // nothing to do with the grid
    expect(await readMergedRow(db, ['library', 'a'])).toMatchObject({ bpm: 97 });
    expect(await readBeatGrid(db, ['library', 'a'])).toBeNull();
    // The override outlives a sync and a new analysis; taking it back restores the measurement.
    await writeTappedTempo(db, ['library', 'a'], null);
    expect(await readBeatGrid(db, ['library', 'a'])).toEqual(grid);
    await db.tracks.put({ ...a, size: 1 }); // another file now
    expect(await readBeatGrid(db, ['library', 'a'])).toBeNull();
  });

  it('rebuilds albums from merged tags', async () => {
    const a = row('a');
    await db.tracks.put(a);
    await db.analysis.put(analysis(a, { tags: { album: 'Tagged LP', artist: 'Tagged' } }));
    await rebuildAggregates(db);
    expect(await db.albums.toArray()).toEqual([expect.objectContaining({ title: 'Tagged LP', artist: 'Tagged' })]);
  });

  it('upgrades a version 1 catalog in place', async () => {
    const factory = new IDBFactory();
    const v1 = new Dexie('upgrade-test', { indexedDB: factory, IDBKeyRange });
    v1.version(1).stores({
      tracks: '[source+sourceId], album, artist, year, sampleRate, bitsPerSample, channels, rating, *tags, addedAt',
      albums: 'id, artist, year', artists: 'id', artwork: 'hash', sources: 'id', scanState: 'sourceId', playlists: 'id, updatedAt', state: 'key',
    });
    await v1.table('tracks').put(row('kept'));
    v1.close();
    const v2 = new CatalogDb('upgrade-test', { indexedDB: factory, IDBKeyRange });
    expect(await v2.tracks.get(['library', 'kept'])).toBeTruthy();
    expect(await v2.analysis.count()).toBe(0);
    // Version 3 (DSP rack presets and impulse responses) comes along in the same upgrade.
    expect(await v2.rackPresets.count()).toBe(0);
    expect(await v2.impulseResponses.count()).toBe(0);
    // Version 4: tap-tempo overrides.
    expect(await v2.trackOverrides.count()).toBe(0);
    expect(v2.verno).toBe(4);
    v2.close();
  });
});

describe('planAnalysis', () => {
  it('orders offline full passes, tags, played, then the rest; skips the current track', () => {
    const local: CatalogTrack = {
      ...row('l'), source: 'local', sourceId: 'f:l.flac', url: 'local:f/l.flac', local: { folderId: 'f', path: 'l.flac', size: 5, mtime: 6 },
    };
    const cached = row('cached');
    const played = row('played', { play_count: 2, last_played: '2026-01-01' });
    const fresh = row('fresh', { addedAt: 5 });
    const done = row('done');
    const current = row('current');
    const rows = [fresh, played, local, cached, done, current, row('trash', { trashed: true })];
    const analyses = new Map([[keyString('library', 'done'), analysis(done)]]);
    const plan = planAnalysis(rows, analyses, {
      cached: new Set([cached.url]), fullLibrary: false, online: true, skip: new Set([keyString('library', 'current')]),
    });
    expect(plan.jobs.map((j) => `${j.row.id}:${j.level}`)).toEqual(['l:full', 'cached:full', 'fresh:tags', 'played:full']);
    expect(plan).toMatchObject({ total: 6, tagged: 1, measured: 0 });

    const all = planAnalysis(rows, analyses, { cached: new Set(), fullLibrary: true, online: true, skip: new Set() });
    expect(all.jobs.map((j) => `${j.row.id}:${j.level}`)).toEqual(['l:full', 'played:full', 'fresh:full', 'cached:full', 'done:full', 'current:full']);

    const offline = planAnalysis(rows, analyses, { cached: new Set([cached.url]), fullLibrary: true, online: false, skip: new Set() });
    expect(offline.jobs.map((j) => j.row.id)).toEqual(['l', 'cached']);

    // The track somebody waits for goes first, downloaded or not; offline only if it is here.
    const wanted = (id: string, online: boolean) => planAnalysis(rows, analyses, {
      cached: new Set([cached.url]), fullLibrary: false, online, skip: new Set(), wanted: keyString('library', id),
    }).jobs.map((j) => `${j.row.id}:${j.level}`);
    expect(wanted('fresh', true)).toEqual(['fresh:full', 'l:full', 'cached:full', 'current:tags', 'played:full']);
    expect(wanted('fresh', false)).toEqual(['l:full', 'cached:full']);
    expect(wanted('cached', false)).toEqual(['cached:full', 'l:full']);
  });
});

describe('TrackAnalysisScheduler', () => {
  class FakeWorker implements AnalysisWorkerPort {
    onmessage: ((event: MessageEvent<WorkerToMain>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    readonly messages: MainToWorker[] = [];
    respond = (msg: Extract<MainToWorker, { type: 'job' }>): WorkerToMain => ({
      type: 'result', id: msg.job.id, output: msg.job.level === 'full' ? fullOutput(-15) : { level: 'tags', tags: { title: `T-${msg.job.key[1]}` }, specs: { duration: 42 } },
    });
    postMessage(message: MainToWorker): void {
      this.messages.push(message);
      if (message.type === 'job') {
        const reply = this.respond(message);
        queueMicrotask(() => this.onmessage?.({ data: reply } as MessageEvent<WorkerToMain>));
      }
    }
    terminate(): void {}
    paces(): string[] { return this.messages.flatMap((m) => (m.type === 'pace' ? [m.pace] : [])); }
  }

  let worker: FakeWorker;
  let scheduler: TrackAnalysisScheduler | null = null;
  const make = (overrides: Partial<AnalysisSchedulerDeps> = {}) => {
    worker = new FakeWorker();
    const store = createPlayerStore();
    scheduler = new TrackAnalysisScheduler({
      db, store,
      createWorker: () => worker,
      loadWasm: async () => new ArrayBuffer(8),
      resolveLocal: async () => new Blob([]),
      cachedUrls: () => new Set(),
      isOnline: () => true,
      getUnderruns: () => null,
      ...overrides,
    });
    return { store, scheduler };
  };
  afterEach(() => { scheduler?.stop(); scheduler = null; });

  const until = async (check: () => Promise<boolean> | boolean) => {
    await vi.waitFor(async () => { expect(await check()).toBe(true); }, { timeout: 4000, interval: 20 });
  };

  it('analyses every library row and stores the results', async () => {
    await db.tracks.bulkPut([row('a'), row('b', { play_count: 1 })]);
    const { scheduler: s } = make();
    await s.start();
    await until(async () => (await db.analysis.count()) === 2);
    expect(await db.analysis.get(['library', 'a'])).toMatchObject({ level: 'tags', tags: { title: 'T-a' }, specs: { duration: 42 } });
    expect(await db.analysis.get(['library', 'b'])).toMatchObject({ level: 'full' });
    expect(await db.analysisData.get(['library', 'b'])).toBeTruthy();
    await until(() => s.getProgress().state === 'idle');
    expect(s.getProgress()).toMatchObject({ total: 2, tagged: 2, measured: 1, pending: 0 });
    const init = worker.messages[0]!;
    expect(init.type).toBe('init');
  });

  it('holds while a track loads and runs in the background while one plays', async () => {
    await db.tracks.bulkPut([row('a')]);
    const { store, scheduler: s } = make();
    store.setState((st) => ({ transport: { ...st.transport, status: 'loading' } }));
    await s.start();
    await until(() => s.getProgress().state === 'waiting');
    expect(await db.analysis.count()).toBe(0);
    store.setState((st) => ({ transport: { ...st.transport, status: 'playing' } }));
    await until(async () => (await db.analysis.count()) === 1);
    expect(worker.paces()).toContain('background');
  });

  it('measures a requested track at once, and once', async () => {
    await db.tracks.bulkPut([row('a'), row('b', { addedAt: 1 })]);
    const measured = vi.fn();
    const { scheduler: s } = make({ onMeasured: measured });
    await s.start();
    await until(async () => (await db.analysis.count()) === 2);
    expect(measured).not.toHaveBeenCalled(); // tags only: no grid in there
    s.request(track('b'));
    await until(async () => (await db.analysis.get(['library', 'b']))?.level === 'full');
    await until(() => measured.mock.calls.length === 1);
    s.request(track('b'));
    s.request(track('pasted', { source: 'url' }));
    await until(() => s.getProgress().state === 'idle');
    expect(worker.messages.flatMap((m) => (m.type === 'job' ? [`${m.job.key[1]}:${m.job.level}`] : []))).toEqual(['a:tags', 'b:tags', 'b:full']);
  });

  it('remembers "analyze library" and pausing', async () => {
    await db.tracks.bulkPut([row('a')]);
    const { scheduler: s } = make();
    await s.start();
    await until(async () => (await db.analysis.get(['library', 'a']))?.level === 'tags');
    await s.setFullLibrary(true);
    await until(async () => (await db.analysis.get(['library', 'a']))?.level === 'full');
    await s.setPaused(true);
    await until(() => s.getProgress().state === 'paused');
    s.stop();
    const { scheduler: again } = make();
    await again.start();
    expect(again.getProgress()).toMatchObject({ fullLibrary: true });
    await until(() => again.getProgress().state === 'paused');
  });

  it('records failures and keeps going', async () => {
    await db.tracks.bulkPut([row('bad'), row('good')]);
    const { scheduler: s } = make();
    worker.respond = (msg) => (msg.job.key[1] === 'bad'
      ? { type: 'error', id: msg.job.id, message: 'HTTP 404' }
      : { type: 'result', id: msg.job.id, output: { level: 'tags', tags: {}, specs: {} } });
    await s.start();
    await until(async () => (await db.analysis.count()) === 2);
    expect(await db.analysis.get(['library', 'bad'])).toMatchObject({ level: 'none', failure: { message: 'HTTP 404', attempts: 1 } });
  });

  it('backs off after an engine underrun', async () => {
    await db.tracks.bulkPut([row('a'), row('b'), row('c')]);
    let underruns = 0;
    const { scheduler: s } = make({ getUnderruns: () => underruns });
    worker.respond = (msg) => {
      underruns++;
      return { type: 'result', id: msg.job.id, output: { level: 'tags', tags: {}, specs: {} } };
    };
    await s.start();
    await until(() => s.getProgress().state === 'waiting');
    expect(worker.paces()).toContain('hold');
    expect(await db.analysis.count()).toBeLessThan(3);
  });
});
