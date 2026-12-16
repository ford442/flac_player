// The page's DSP rack: the preset in use, remembered per output device, sent to the
// dsp-chain worklet through AudioContextManager; impulse responses loaded from the
// catalog and prepared for the context rate by the rack worker; loudness-matched A/B.
//
//   edit / load preset ─► encodeRackPreset ─► manager.setRack ─► worklet (one snapshot)
//   preset.convolver.irId ─► catalog IR ─► worker: resample + fit ─► manager.setRackIr
//   A/B on ─► worker: matchRackLoudness ─► trim ─► manager.setRack({ ab, trimDb })
//   output device changes ─► save the old device's preset, load the new one's (none: all off)
//
// Settings renders it through useRack() (useSyncExternalStore over getState/subscribe).

import { sharedAudioContextManager, type RackIrAtRate, type RackStatus } from '../AudioContextManager';
import { getCatalogDb, type CatalogDb } from '../../catalog/db';
import { parseAutoEq } from './autoEq';
import type { LoudnessMatchResult } from './loudnessMatch';
import type { PlanarIr } from './rackIr';
import type { RackJob, RackJobResult } from './rackProtocol';
import {
  defaultRackPreset, encodeRackPreset, isRackPresetActive, normalizeRackPreset, type RackPreset,
} from './rackPreset';
import {
  deleteImpulseResponse, deleteRackPreset, getImpulseResponse, getRackPreset, listImpulseResponses,
  listRackPresets, loadDeviceRack, saveDeviceRack, saveImpulseResponse, saveRackPreset,
  type ImpulseResponseEntry, type RackPresetEntry,
} from './rackStore';
import { getRackWorker } from './rackWorkerClient';
import type { DspRackWire } from '../worklets/dspChainMessages';

export interface RackManagerPort {
  getRackStatus(): RackStatus;
  subscribeRackStatus(listener: () => void): () => void;
  setRack(wire: DspRackWire | null): void;
  setRackIr(ir: RackIrAtRate | null): Promise<boolean>;
}

export interface RackJobRunner {
  run(job: RackJob): Promise<RackJobResult>;
}

export interface RackIrState {
  /** The IR the preset names (null: none chosen). */
  id: string | null;
  /** waiting: no graph at a known rate yet; preparing: resampling / loading into the worklet. */
  status: 'none' | 'waiting' | 'preparing' | 'loaded' | 'failed';
  /** Cut to the convolver's capacity at this rate. */
  truncated: boolean;
  /** Seconds the convolver holds at the context rate. */
  seconds: number | null;
  message: string | null;
}

export interface RackState {
  /** The device's preset has been read from the catalog. */
  loaded: boolean;
  sinkId: string;
  preset: RackPreset;
  /** The saved preset last loaded or saved on this device (edits keep it until another is chosen). */
  presetId: string | null;
  presets: RackPresetEntry[];
  irs: ImpulseResponseEntry[];
  /** A/B: the rack is bypassed and the trim plays instead. */
  ab: boolean;
  matching: boolean;
  trim: LoudnessMatchResult | null;
  ir: RackIrState;
  status: RackStatus;
  error: string | null;
}

export interface RackControllerDeps {
  manager: RackManagerPort;
  db: () => CatalogDb | null;
  jobs: () => RackJobRunner;
  /** Debounce of the per-device save, ms. */
  saveDelayMs?: number;
}

const NO_IR: RackIrState = { id: null, status: 'none', truncated: false, seconds: null, message: null };

interface PreparedIr {
  key: string;
  ir: RackIrAtRate;
  truncated: boolean;
}

export class RackController {
  private state: RackState;
  private readonly listeners = new Set<() => void>();
  private unsubscribe: (() => void) | null = null;
  private started: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private savePending: { sinkId: string; preset: RackPreset; presetId: string | null } | null = null;
  private prepared: PreparedIr | null = null;
  private preparing: { key: string; promise: Promise<PreparedIr | null> } | null = null;
  private matchToken = 0;
  private deviceToken = 0;
  private readonly sources = new Map<string, PlanarIr>();

  constructor(private readonly deps: RackControllerDeps) {
    const status = deps.manager.getRackStatus();
    this.state = {
      loaded: false,
      sinkId: status.sinkId,
      preset: defaultRackPreset(),
      presetId: null,
      presets: [],
      irs: [],
      ab: false,
      matching: false,
      trim: null,
      ir: NO_IR,
      status,
      error: null,
    };
  }

  getState = (): RackState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Read the lists and this device's preset, and follow the manager (idempotent). */
  start(): Promise<void> {
    if (this.started) return this.started;
    this.unsubscribe = this.deps.manager.subscribeRackStatus(() => this.onStatus());
    this.set({ status: this.deps.manager.getRackStatus() });
    this.started = (async () => {
      await this.refreshLists();
      await this.switchDevice(this.deps.manager.getRackStatus().sinkId);
    })();
    return this.started;
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    void this.flushSave();
  }

  private set(patch: Partial<RackState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private onStatus(): void {
    const status = this.deps.manager.getRackStatus();
    const deviceChanged = status.sinkId !== this.state.sinkId;
    this.set({ status });
    if (deviceChanged && this.state.loaded) {
      void this.switchDevice(status.sinkId);
      return;
    }
    void this.syncIr();
  }

  private async switchDevice(sinkId: string): Promise<void> {
    const token = ++this.deviceToken;
    await this.flushSave();
    const db = this.deps.db();
    let remembered = null;
    try {
      remembered = db ? await loadDeviceRack(db, sinkId) : null;
    } catch (err) {
      console.warn('[rack] could not read the device preset', err);
    }
    if (token !== this.deviceToken) return;
    this.set({ sinkId, loaded: true, ab: false, matching: false });
    this.apply(remembered?.preset ?? defaultRackPreset(), remembered?.presetId ?? null, false);
  }

  /** Make `preset` current: send it, remember it for this device, (re)load its IR. */
  private apply(preset: RackPreset, presetId: string | null, persist = true): void {
    const next = normalizeRackPreset(preset);
    this.matchToken += 1;
    // While A/B is on, the old trim keeps playing until the new one is measured.
    this.set({ preset: next, presetId, trim: this.state.ab ? this.state.trim : null, matching: false, error: null });
    this.push();
    if (persist) this.scheduleSave();
    void this.syncIr();
    if (this.state.ab) void this.setAb(true);
  }

  private push(): void {
    const { preset, ab, trim } = this.state;
    this.deps.manager.setRack(encodeRackPreset(preset, { ab: ab && trim !== null, trimDb: trim?.trimDb ?? 0 }));
  }

  /** Replace the preset (edits from the panel). Keeps the saved-preset label. */
  update(edit: (preset: RackPreset) => RackPreset): void {
    this.apply(edit(structuredCloneSafe(this.state.preset)), this.state.presetId);
  }

  private scheduleSave(): void {
    this.savePending = { sinkId: this.state.sinkId, preset: this.state.preset, presetId: this.state.presetId };
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.flushSave(), this.deps.saveDelayMs ?? 300);
  }

  private async flushSave(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const pending = this.savePending;
    this.savePending = null;
    const db = this.deps.db();
    if (!pending || !db) return;
    try {
      await saveDeviceRack(db, pending.sinkId, { preset: pending.preset, presetId: pending.presetId });
    } catch (err) {
      console.warn('[rack] could not save the device preset', err);
    }
  }

  // --- impulse responses ---------------------------------------------------------

  private irKey(id: string, status: RackStatus): string | null {
    if (status.state !== 'ready' || !status.sampleRate || status.maxIrFrames <= 0) return null;
    return `${id}@${status.sampleRate}x${status.channels}/${status.maxIrFrames}`;
  }

  private async sourceIr(id: string): Promise<PlanarIr | null> {
    const cached = this.sources.get(id);
    if (cached) return cached;
    const db = this.deps.db();
    const row = db ? await getImpulseResponse(db, id) : null;
    if (!row) return null;
    const ir: PlanarIr = { sampleRate: row.sampleRate, channels: row.channels, frames: row.frames, data: row.data };
    this.sources.set(id, ir);
    return ir;
  }

  /** The preset's IR, prepared for the live graph (null: none, or no graph yet). */
  private async ensureIr(): Promise<PreparedIr | null> {
    const id = this.state.preset.convolver.irId;
    const status = this.state.status;
    if (!id) return null;
    const key = this.irKey(id, status);
    if (!key) return null;
    if (this.prepared?.key === key) return this.prepared;
    if (this.preparing?.key === key) return this.preparing.promise;
    const promise = (async (): Promise<PreparedIr | null> => {
      const source = await this.sourceIr(id);
      if (!source) throw new Error('The impulse response is no longer stored');
      const result = await this.deps.jobs().run({
        kind: 'prepare',
        ir: source,
        sampleRate: status.sampleRate!,
        maxChannels: status.channels,
        maxFrames: status.maxIrFrames,
      });
      if (result.kind !== 'prepare') throw new Error('Unexpected rack worker answer');
      const { truncated, ...ir } = result.ir;
      return { key, ir: { ...ir, id }, truncated };
    })();
    this.preparing = { key, promise };
    try {
      const prepared = await promise;
      if (this.preparing?.key === key) this.prepared = prepared;
      return prepared;
    } finally {
      if (this.preparing?.key === key) this.preparing = null;
    }
  }

  private async syncIr(): Promise<void> {
    const id = this.state.preset.convolver.irId;
    const status = this.state.status;
    if (!id) {
      if (this.state.ir.id !== null || this.prepared) {
        this.prepared = null;
        this.set({ ir: NO_IR });
        await this.deps.manager.setRackIr(null);
      }
      return;
    }
    const key = this.irKey(id, status);
    if (!key) {
      this.set({ ir: { ...NO_IR, id, status: 'waiting' } });
      return;
    }
    if (this.prepared?.key === key && status.irLoaded === id) {
      if (this.state.ir.status !== 'loaded' || this.state.ir.id !== id) {
        this.set({ ir: this.loadedState(this.prepared) });
      }
      return;
    }
    if (this.preparing?.key === key) return;
    this.set({ ir: { ...NO_IR, id, status: 'preparing' } });
    try {
      const prepared = await this.ensureIr();
      if (!prepared || this.state.preset.convolver.irId !== id) return;
      const loaded = await this.deps.manager.setRackIr(prepared.ir);
      if (this.state.preset.convolver.irId !== id) return;
      this.set({
        ir: loaded
          ? this.loadedState(prepared)
          : { ...NO_IR, id, status: 'failed', message: 'The convolver could not take this impulse response.' },
      });
    } catch (err) {
      if (this.state.preset.convolver.irId !== id) return;
      this.set({ ir: { ...NO_IR, id, status: 'failed', message: err instanceof Error ? err.message : String(err) } });
    }
  }

  private loadedState(prepared: PreparedIr): RackIrState {
    return {
      id: prepared.ir.id,
      status: 'loaded',
      truncated: prepared.truncated,
      seconds: prepared.ir.frames / prepared.ir.sampleRate,
      message: null,
    };
  }

  /** Decode a WAV impulse response, store it and select it in the convolver (switched on). */
  async importIr(file: Blob, name: string): Promise<ImpulseResponseEntry> {
    const db = this.deps.db();
    if (!db) throw new Error('No storage for impulse responses (IndexedDB unavailable)');
    const result = await this.deps.jobs().run({ kind: 'decode', bytes: await file.arrayBuffer() });
    if (result.kind !== 'decode') throw new Error('Unexpected rack worker answer');
    const entry = await saveImpulseResponse(db, name.replace(/\.wav$/i, ''), result.ir);
    this.sources.set(entry.id, { sampleRate: result.ir.sampleRate, channels: result.ir.channels, frames: result.ir.frames, data: result.ir.data });
    await this.refreshLists();
    this.update((p) => ({ ...p, convolver: { ...p.convolver, enabled: true, irId: entry.id } }));
    return entry;
  }

  async deleteIr(id: string): Promise<void> {
    const db = this.deps.db();
    if (db) await deleteImpulseResponse(db, id);
    this.sources.delete(id);
    if (this.prepared?.ir.id === id) this.prepared = null;
    if (this.state.preset.convolver.irId === id) {
      this.update((p) => ({ ...p, convolver: { ...p.convolver, irId: null } }));
    }
    await this.refreshLists();
  }

  // --- AutoEQ, presets -------------------------------------------------------------

  /** Replace the parametric EQ with an AutoEQ ParametricEQ.txt (switched on). Returns the skipped lines. */
  importAutoEq(text: string): string[] {
    const parsed = parseAutoEq(text);
    this.update((p) => ({ ...p, peq: { enabled: true, preampDb: parsed.preampDb, bands: parsed.bands } }));
    return parsed.skipped;
  }

  async savePreset(name: string): Promise<string | null> {
    const db = this.deps.db();
    if (!db) return null;
    const id = await saveRackPreset(db, name, this.state.preset);
    this.set({ presetId: id });
    this.scheduleSave();
    await this.refreshLists();
    return id;
  }

  async loadPreset(id: string): Promise<void> {
    const db = this.deps.db();
    const entry = db ? await getRackPreset(db, id) : null;
    if (entry) this.apply(entry.preset, entry.id);
  }

  async deletePreset(id: string): Promise<void> {
    const db = this.deps.db();
    if (db) await deleteRackPreset(db, id);
    if (this.state.presetId === id) {
      this.set({ presetId: null });
      this.scheduleSave();
    }
    await this.refreshLists();
  }

  /** Every module off (the preset is kept for the device as all-off). */
  reset(): void {
    this.apply(defaultRackPreset(), null);
  }

  private async refreshLists(): Promise<void> {
    const db = this.deps.db();
    if (!db) return;
    try {
      const [presets, irs] = await Promise.all([listRackPresets(db), listImpulseResponses(db)]);
      this.set({ presets, irs });
    } catch (err) {
      console.warn('[rack] could not read presets', err);
    }
  }

  // --- A/B -------------------------------------------------------------------------

  /**
   * Bypass the rack at the processed side's loudness. The trim is measured first (rack
   * worker, a few hundred ms); the switch happens when it is known.
   */
  async setAb(on: boolean): Promise<void> {
    const token = ++this.matchToken;
    if (!on) {
      this.set({ ab: false, matching: false });
      this.push();
      return;
    }
    const status = this.state.status;
    if (status.state !== 'ready' || !status.sampleRate) {
      this.set({ ab: false, matching: false, error: 'A/B needs the WebAssembly DSP chain to be running (start playback first).' });
      return;
    }
    if (!isRackPresetActive(this.state.preset)) {
      this.set({ ab: true, matching: false, trim: { trimDb: 0, dryLufs: null, processedLufs: null }, error: null });
      this.push();
      return;
    }
    this.set({ ab: true, matching: true, error: null });
    try {
      const wire = encodeRackPreset(this.state.preset);
      const usesIr = wire.enabled[2] === 1;
      const prepared = usesIr ? await this.ensureIr() : null;
      const result = await this.deps.jobs().run({
        kind: 'match',
        wire,
        ir: prepared ? prepared.ir : null,
        channels: status.channels,
        sampleRate: status.sampleRate,
      });
      if (token !== this.matchToken) return;
      if (result.kind !== 'match') throw new Error('Unexpected rack worker answer');
      this.set({ trim: result.result, matching: false });
      this.push();
    } catch (err) {
      if (token !== this.matchToken) return;
      this.set({ ab: false, matching: false, error: `Loudness match failed: ${err instanceof Error ? err.message : String(err)}` });
      this.push();
    }
  }
}

function structuredCloneSafe<T>(value: T): T {
  return typeof structuredClone === 'function' ? structuredClone(value) : (JSON.parse(JSON.stringify(value)) as T);
}

let shared: RackController | null = null;

/** The page's rack, on the shared manager, catalog and rack worker. */
export function getRackController(): RackController {
  shared ??= new RackController({
    manager: sharedAudioContextManager,
    db: () => (typeof indexedDB === 'undefined' ? null : getCatalogDb()),
    jobs: getRackWorker,
  });
  return shared;
}

/** Start the page's rack (idempotent): Player calls it on mount so a remembered preset plays. */
export function startRack(): Promise<void> {
  return getRackController().start();
}
