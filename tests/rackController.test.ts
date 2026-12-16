import { readFileSync } from 'fs';
import path from 'path';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import type { RackIrAtRate, RackStatus } from '../src/audio/AudioContextManager';
import { RackController, type RackManagerPort } from '../src/audio/rack/rackController';
import { runRackJob } from '../src/audio/rack/rackJobs';
import { defaultRackPreset } from '../src/audio/rack/rackPreset';
import { loadDeviceRack, rackDeviceKey } from '../src/audio/rack/rackStore';
import { instantiateRackWasm } from '../src/audio/rack/rackWasm';
import type { RackJob, RackJobResult } from '../src/audio/rack/rackProtocol';
import type { DspRackWire } from '../src/audio/worklets/dspChainMessages';
import { CatalogDb } from '../src/catalog/db';

const wasmBytes = readFileSync(path.resolve(__dirname, '../public/dsp-chain.wasm'));
const FIXTURES = path.resolve(__dirname, 'fixtures/autoeq');

/** AudioContextManager's rack surface, with a worklet that holds what it is sent. */
class FakeManager implements RackManagerPort {
  status: RackStatus = {
    state: 'ready', reason: null, sampleRate: 48000, channels: 2, maxIrFrames: 65536, irLoaded: null, sinkId: '',
  };
  wires: (DspRackWire | null)[] = [];
  irs: (RackIrAtRate | null)[] = [];
  private readonly listeners = new Set<() => void>();
  getRackStatus = () => this.status;
  subscribeRackStatus = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  setRack = (wire: DspRackWire | null) => {
    this.wires.push(wire);
  };
  setRackIr = async (ir: RackIrAtRate | null) => {
    this.irs.push(ir);
    this.change({ irLoaded: ir ? ir.id : null });
    return true;
  };
  change(patch: Partial<RackStatus>) {
    this.status = { ...this.status, ...patch };
    for (const l of this.listeners) l();
  }
  get lastWire() {
    return this.wires.at(-1)!;
  }
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe('RackController', () => {
  let db: CatalogDb;
  let manager: FakeManager;
  let jobs: RackJob[];
  let rack: RackController;

  beforeEach(() => {
    db = new CatalogDb('rack-test', { indexedDB: new IDBFactory(), IDBKeyRange });
    manager = new FakeManager();
    jobs = [];
    const w = instantiateRackWasm(new WebAssembly.Module(wasmBytes));
    rack = new RackController({
      manager,
      db: () => db,
      jobs: () => ({
        run: async (job: RackJob): Promise<RackJobResult> => {
          jobs.push(job);
          return runRackJob(w, job);
        },
      }),
      saveDelayMs: 0,
    });
  });

  it('starts all off on a device with no memory, and sends the preset to the worklet', async () => {
    await rack.start();
    expect(rack.getState().loaded).toBe(true);
    expect(rack.getState().preset).toEqual(defaultRackPreset());
    expect(manager.lastWire.enabled).toEqual([0, 0, 0]);
  });

  it('remembers a preset per output device (sinkId)', async () => {
    await rack.start();
    rack.update((p) => ({ ...p, crossfeed: { ...p.crossfeed, enabled: true } }));
    expect(manager.lastWire.enabled).toEqual([0, 1, 0]);
    await settle();
    expect((await loadDeviceRack(db, ''))?.preset.crossfeed.enabled).toBe(true);

    // Speakers: nothing remembered → all off.
    manager.change({ sinkId: 'speakers' });
    await settle();
    expect(rack.getState().sinkId).toBe('speakers');
    expect(rack.getState().preset.crossfeed.enabled).toBe(false);
    expect(manager.lastWire.enabled).toEqual([0, 0, 0]);
    rack.importAutoEq(readFileSync(path.join(FIXTURES, 'hd650-ParametricEQ.txt'), 'utf8'));
    await settle();

    // Back to the default output: its crossfeed comes back; the speakers keep their EQ.
    manager.change({ sinkId: '' });
    await settle();
    expect(rack.getState().preset.crossfeed.enabled).toBe(true);
    expect(rack.getState().preset.peq.enabled).toBe(false);
    const speakers = await loadDeviceRack(db, 'speakers');
    expect(speakers?.preset.peq.bands).toHaveLength(10);
    expect(rackDeviceKey('')).toBe('rack:device:default');
  });

  it('saves, loads and deletes named presets', async () => {
    await rack.start();
    rack.update((p) => ({ ...p, peq: { enabled: true, preampDb: -3, bands: [] } }));
    const id = await rack.savePreset('Quiet');
    expect(rack.getState().presets.map((p) => p.name)).toEqual(['Quiet']);
    rack.reset();
    expect(rack.getState().preset.peq.enabled).toBe(false);
    await rack.loadPreset(id!);
    expect(rack.getState().preset.peq.preampDb).toBe(-3);
    expect(rack.getState().presetId).toBe(id);
    // Same name replaces.
    expect(await rack.savePreset('Quiet')).toBe(id);
    await rack.deletePreset(id!);
    expect(rack.getState().presets).toEqual([]);
    expect(rack.getState().presetId).toBeNull();
  });

  it('imports an IR WAV, prepares it for the context rate and loads it into the worklet', async () => {
    manager.change({ sampleRate: 44100 });
    await rack.start();
    const bytes = readFileSync(path.join(FIXTURES, 'hd650-minimum-phase-48000Hz.wav'));
    const entry = await rack.importIr(new Blob([bytes]), 'HD 650.wav');
    await settle();
    expect(entry).toMatchObject({ name: 'HD 650', sampleRate: 48000, channels: 2, frames: 4800 });
    const state = rack.getState();
    expect(state.irs.map((i) => i.id)).toEqual([entry.id]);
    expect(state.preset.convolver).toMatchObject({ enabled: true, irId: entry.id });
    expect(manager.lastWire.enabled[2]).toBe(1);
    const sent = manager.irs.at(-1)!;
    expect(sent.sampleRate).toBe(44100);
    expect(sent.id).toBe(entry.id);
    expect(state.ir.status).toBe('loaded');

    // A new graph at another rate gets it prepared again.
    manager.change({ sampleRate: 96000, irLoaded: null });
    await settle();
    expect(manager.irs.at(-1)!.sampleRate).toBe(96000);
    expect(rack.getState().ir.status).toBe('loaded');

    await rack.deleteIr(entry.id);
    expect(rack.getState().preset.convolver.irId).toBeNull();
    expect(manager.irs.at(-1)).toBeNull();
  });

  it('waits for a graph before preparing an IR, and reports the rack unavailable without it', async () => {
    manager.change({ state: 'pending', sampleRate: null, maxIrFrames: 0 });
    await rack.start();
    const bytes = readFileSync(path.join(FIXTURES, 'hd650-minimum-phase-48000Hz.wav'));
    await rack.importIr(new Blob([bytes]), 'ir.wav');
    await settle();
    expect(rack.getState().ir.status).toBe('waiting');
    await rack.setAb(true);
    expect(rack.getState().ab).toBe(false);
    expect(rack.getState().error).toMatch(/WebAssembly DSP chain/);
    manager.change({ state: 'ready', sampleRate: 48000, maxIrFrames: 65536 });
    await settle();
    expect(rack.getState().ir.status).toBe('loaded');
  });

  it('A/B bypasses at the matched loudness and re-matches after an edit', async () => {
    await rack.start();
    rack.update((p) => ({ ...p, peq: { enabled: true, preampDb: -6, bands: [] } }));
    await rack.setAb(true);
    const state = rack.getState();
    expect(state.ab).toBe(true);
    expect(state.matching).toBe(false);
    expect(state.trim!.trimDb).toBeCloseTo(-6, 2);
    expect(manager.lastWire.ab).toBe(true);
    expect(manager.lastWire.abTrimDb).toBeCloseTo(-6, 2);
    expect(jobs.filter((j) => j.kind === 'match')).toHaveLength(1);

    rack.update((p) => ({ ...p, peq: { ...p.peq, preampDb: -3 } }));
    // The old trim keeps playing until the new one is measured.
    expect(manager.lastWire.ab).toBe(true);
    await settle();
    expect(rack.getState().trim!.trimDb).toBeCloseTo(-3, 2);
    expect(manager.lastWire.abTrimDb).toBeCloseTo(-3, 2);

    await rack.setAb(false);
    expect(manager.lastWire.ab).toBe(false);
  });
});
