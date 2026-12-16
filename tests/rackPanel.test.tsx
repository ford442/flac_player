import React from 'react';
import { readFileSync } from 'fs';
import path from 'path';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { RackIrAtRate, RackStatus } from '../src/audio/AudioContextManager';
import { RackController, type RackManagerPort } from '../src/audio/rack/rackController';
import { runRackJob } from '../src/audio/rack/rackJobs';
import { instantiateRackWasm } from '../src/audio/rack/rackWasm';
import type { DspRackWire } from '../src/audio/worklets/dspChainMessages';
import { CatalogDb } from '../src/catalog/db';
import { RackPanel } from '../src/components/rack/RackPanel';

const wasmBytes = readFileSync(path.resolve(__dirname, '../public/dsp-chain.wasm'));
const autoEqText = readFileSync(path.resolve(__dirname, 'fixtures/autoeq/hd650-ParametricEQ.txt'), 'utf8');

function setup(status: Partial<RackStatus> = {}) {
  let current: RackStatus = {
    state: 'ready', reason: null, sampleRate: 48000, channels: 2, maxIrFrames: 65536, irLoaded: null, sinkId: '', ...status,
  };
  const wires: (DspRackWire | null)[] = [];
  const manager: RackManagerPort = {
    getRackStatus: () => current,
    subscribeRackStatus: () => () => {},
    setRack: (w) => { wires.push(w); },
    setRackIr: async (ir: RackIrAtRate | null) => {
      current = { ...current, irLoaded: ir?.id ?? null };
      return true;
    },
  };
  const w = instantiateRackWasm(new WebAssembly.Module(wasmBytes));
  const db = new CatalogDb('rack-panel', { indexedDB: new IDBFactory(), IDBKeyRange });
  const controller = new RackController({
    manager, db: () => db, jobs: () => ({ run: async (job) => runRackJob(w, job) }), saveDelayMs: 0,
  });
  return { controller, wires };
}

afterEach(cleanup);

describe('RackPanel', () => {
  it('names the device the preset is remembered for, and edits modules, order and bands', async () => {
    const { controller, wires } = setup();
    render(<RackPanel deviceLabel="Studio headphones" controller={controller} />);
    expect(screen.getByTestId('rack-device').textContent).toContain('Studio headphones');
    await waitFor(() => expect(controller.getState().loaded).toBe(true));

    fireEvent.click(screen.getByRole('checkbox', { name: /Crossfeed/ }));
    expect(controller.getState().preset.crossfeed.enabled).toBe(true);
    expect(wires.at(-1)!.enabled).toEqual([0, 1, 0]);

    fireEvent.click(screen.getByRole('button', { name: 'Move Convolver earlier' }));
    expect(controller.getState().preset.order).toEqual(['peq', 'convolver', 'crossfeed']);

    fireEvent.click(screen.getByRole('button', { name: /Add band/ }));
    const freq = screen.getByRole('spinbutton', { name: 'Band 1 frequency (Hz)' });
    fireEvent.change(freq, { target: { value: '2500' } });
    // Nothing is sent while typing; the value commits on blur.
    expect(controller.getState().preset.peq.bands[0]!.frequency).toBe(1000);
    fireEvent.blur(freq);
    expect(controller.getState().preset.peq.bands[0]!.frequency).toBe(2500);
    fireEvent.change(screen.getByRole('combobox', { name: 'Band 1 type' }), { target: { value: 'highpass' } });
    expect(controller.getState().preset.peq.bands[0]!.type).toBe('highpass');
    expect(screen.queryByRole('spinbutton', { name: 'Band 1 gain (dB)' })).toBeNull();
  });

  it('imports an AutoEQ file and draws its curve', async () => {
    const { controller } = setup();
    render(<RackPanel deviceLabel="" controller={controller} />);
    expect(screen.getByTestId('rack-device').textContent).toContain('System default output');
    await waitFor(() => expect(controller.getState().loaded).toBe(true));
    const file = new File([autoEqText], 'Sennheiser HD 650 ParametricEQ.txt', { type: 'text/plain' });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('AutoEQ ParametricEQ.txt file'), { target: { files: [file] } });
    });
    await waitFor(() => expect(controller.getState().preset.peq.bands).toHaveLength(10));
    expect(screen.getByRole('img', { name: /10 active bands, pre-amp -6.1 dB/ })).toBeTruthy();
    expect(screen.getAllByRole('spinbutton', { name: /frequency/ })).toHaveLength(10);
  });

  it('A/B switches to the loudness-matched bypass and says so', async () => {
    const { controller, wires } = setup();
    render(<RackPanel deviceLabel="" controller={controller} />);
    await waitFor(() => expect(controller.getState().loaded).toBe(true));
    act(() => controller.update((p) => ({ ...p, peq: { enabled: true, preampDb: -6, bands: [] } })));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'A/B bypass' }));
    });
    await waitFor(() => expect(screen.getByTestId('rack-ab').textContent).toMatch(/Bypassed at -6.0 dB \(loudness matched\)/));
    expect(screen.getByRole('button', { name: 'A/B bypass' }).getAttribute('aria-pressed')).toBe('true');
    expect(wires.at(-1)!.ab).toBe(true);
  });

  it('is disabled with the reason when the WASM chain is not running', async () => {
    const reason = 'The WebAssembly DSP chain failed to load; the Web Audio fallback plays without the rack.';
    const { controller } = setup({ state: 'unavailable', reason, sampleRate: 48000, maxIrFrames: 0 });
    render(<RackPanel deviceLabel="" controller={controller} />);
    expect(screen.getByTestId('rack-unavailable').textContent).toBe(`Rack disabled: ${reason}`);
    // Inside the disabled fieldset.
    expect(screen.getByRole('checkbox', { name: /Parametric EQ/ }).matches(':disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Import WAV…' }).matches(':disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'A/B bypass' }).matches(':disabled')).toBe(true);
  });
});
