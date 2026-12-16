// Smoke: the committed public/dsp-chain.wasm runs in real Chromium with the engine ABI
// (#294). One module, one compile of dsp_chain.h: the speaker chain, the two-deck mixer
// (the engine processor's instance) and the sinc converters (the engine worker's instance).
// verify:wasm proves the hashes match; this proves the binary runs and keeps its contract.
import { describe, expect, it } from 'vitest';
import { DSP_CHAIN_WASM_URL } from '../../src/audio/DspChainNode';
import { instantiateEngineWasm, MIX_EV_STARTED, type EngineWasmExports } from '../../src/audio/engine/engineWasm';

async function engineWasm(): Promise<EngineWasmExports> {
  const res = await fetch(DSP_CHAIN_WASM_URL);
  expect(res.ok, DSP_CHAIN_WASM_URL).toBe(true);
  return instantiateEngineWasm(await res.arrayBuffer());
}

const f32 = (w: EngineWasmExports) => new Float32Array(w.memory.buffer);

describe('public/dsp-chain.wasm', () => {
  it('instantiates with no imports and a fixed 10 MiB memory', async () => {
    const w = await engineWasm();
    expect(w.memory.buffer.byteLength).toBe(10 * 1024 * 1024);
    expect(() => w.memory.grow(1)).toThrow();
    const exports = w as unknown as Record<string, unknown>;
    for (const name of ['process', 'set_eq_band', 'fft_spectrum', 'loudness_push', 'mixer_render', 'converter_pull']) {
      expect(exports[name], name).toBeTypeOf('function');
    }
  });

  it('the sinc converter turns 1 s at 44.1 kHz into exactly 48000 frames', async () => {
    const w = await engineWasm();
    const ch = 2;
    const input = 44100;
    expect(w.converter_reset(0, ch, 44100, 48000, 0)).toBe(0);
    let fed = 0;
    let out = 0;
    const pull = () => {
      for (let n = w.converter_pull(0, 4096); n > 0; n = w.converter_pull(0, 4096)) out += n;
    };
    while (fed < input) {
      const n = Math.min(w.converter_space(0), input - fed, 4096);
      const at = w.converter_write_ptr(0) >> 2;
      const heap = f32(w);
      for (let i = 0; i < n; i++) {
        const v = Math.sin((2 * Math.PI * 1000 * (fed + i)) / 44100) * 0.5;
        heap[at + i * ch] = v;
        heap[at + i * ch + 1] = -v;
      }
      w.converter_commit(0, n);
      fed += n;
      pull();
    }
    w.converter_end(0);
    pull();
    expect(out).toBe(48000);
  });

  it('the mixer plays a deck bit-exact at 1×', async () => {
    const w = await engineWasm();
    const ch = 2;
    const frames = 1024;
    w.mixer_configure(ch, 48000, 0);
    w.mixer_deck_reset(0, ch, 0);
    const pcm = new Float32Array(frames * ch).map((_, i) => ((i * 7919) % 2001) / 1000 - 1);
    expect(w.mixer_window_space(0)).toBeGreaterThanOrEqual(frames);
    f32(w).set(pcm, w.mixer_window_ptr(0) >> 2);
    w.mixer_window_commit(0, frames);
    w.mixer_deck_status(0, 0, 1);
    w.mixer_start(0);

    const rendered: number[] = [];
    let started = false;
    while (rendered.length < pcm.length) {
      const events = w.mixer_render(128);
      const ev = new Int32Array(w.memory.buffer, w.mixer_events_ptr(), events * 4);
      for (let i = 0; i < events; i++) if (ev[i * 4] === MIX_EV_STARTED) started = true;
      w.mixer_clear_events();
      if (started) rendered.push(...f32(w).subarray(w.mixer_out_ptr() >> 2, (w.mixer_out_ptr() >> 2) + 128 * ch));
    }
    const at = rendered.findIndex((x) => x !== 0);
    expect(Array.from(rendered.slice(at, at + 256))).toEqual(Array.from(pcm.slice(0, 256)));
  });
});
