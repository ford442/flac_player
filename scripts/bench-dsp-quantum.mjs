// Render-quantum benchmark of public/dsp-chain.wasm builds (the numbers behind build
// flag decisions, e.g. -flto in scripts/wasm-flags.sh):
//
//   node scripts/bench-dsp-quantum.mjs [a.wasm b.wasm ...]     default public/dsp-chain.wasm
//
// Microseconds per 128-frame quantum on this machine's V8, per role of the module: the
// speaker chain, the chain with pitch hold, the full rack, the engine's varispeed mixer and
// its 44.1 -> 48 kHz converter. Builds take turns for ROUNDS rounds and the best round is
// reported, so compare builds from one run, not numbers across machines.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const QUANTUM = 128;
const ROUNDS = Number(process.env.ROUNDS ?? 7);
const QUANTA = 1500;

const paths = process.argv.slice(2);
if (paths.length === 0) paths.push(resolve(import.meta.dirname, '../public/dsp-chain.wasm'));
const modules = paths.map((p) => new WebAssembly.Module(readFileSync(p)));

function instantiate(module) {
  const dsp = new WebAssembly.Instance(module, {}).exports;
  dsp._initialize?.();
  return dsp;
}

/** Deterministic noise in ±0.5. */
function noise(length) {
  let x = 0x12345678;
  return Float32Array.from({ length }, () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 32 - 0.5;
  });
}

const floatsAt = (dsp, ptr, length) => new Float32Array(dsp.memory.buffer, ptr, length);

/** The speaker chain on stereo: EQ and limiter on; `setup` adds to it. */
function chain(module, rate, setup = () => {}) {
  const dsp = instantiate(module);
  for (let b = 0; b < 8; b++) dsp.set_eq_band(b, 1, 60 * 2 ** b, 1, 4);
  dsp.set_replaygain(0.9, 1);
  setup(dsp);
  const input = noise(2 * QUANTUM);
  const scratch = floatsAt(dsp, dsp.scratch_ptr(), input.length);
  return () => {
    scratch.set(input);
    dsp.process(input.length, 2, rate, 0.9);
  };
}

const ROLES = {
  'chain 48 kHz (EQ + limiter)': (m) => chain(m, 48000),
  'chain 48 kHz + pitch hold 1.25x': (m) => chain(m, 48000, (dsp) => {
    dsp.configure_stretch(2, 48000);
    dsp.set_playback_rate(1.25, 1);
  }),
  'chain 96 kHz + full rack (65536-tap IR)': (m) => chain(m, 96000, (dsp) => {
    const frames = dsp.configure_rack(2, 96000);
    for (let i = 0; i < 3; i++) dsp.rack_set_module(i, i, 1);
    dsp.rack_set_peq(16, -3);
    for (let b = 0; b < 16; b++) dsp.rack_set_peq_band(b, 0, 40 * (b + 1), 1, 3, 1);
    dsp.rack_commit();
    const ptr = dsp.rack_ir_stage(2, frames);
    floatsAt(dsp, ptr, 2 * frames).set(noise(2 * frames).map((v) => v / 1000));
    dsp.rack_ir_commit();
    for (let i = 0; dsp.rack_ir_pending() && i < 100_000; i++) dsp.process(2 * QUANTUM, 2, 96000, 1);
  }),
  'engine mixer 1.25x': (m) => {
    const dsp = instantiate(m);
    dsp.mixer_configure(2, 48000, QUANTUM);
    dsp.mixer_deck_reset(0, 2, 0);
    dsp.mixer_set_rate(1.25);
    const pcm = noise(4096);
    const feed = () => {
      const space = Math.min(dsp.mixer_window_space(0), pcm.length / 2);
      if (space > 0) {
        floatsAt(dsp, dsp.mixer_window_ptr(0), 2 * space).set(pcm.subarray(0, 2 * space));
        dsp.mixer_window_commit(0, space);
      }
      dsp.mixer_deck_status(0, 1e9, 0);
    };
    feed();
    dsp.mixer_start(0);
    return () => {
      feed();
      dsp.mixer_render(QUANTUM);
      dsp.mixer_clear_events();
    };
  },
  'sinc converter 44.1 -> 48 kHz': (m) => {
    const dsp = instantiate(m);
    dsp.converter_reset(0, 2, 44100, 48000, 0);
    const pcm = noise(2048);
    return () => {
      // Push until a quantum comes out.
      let out = 0;
      while (out < QUANTUM) {
        const space = Math.min(dsp.converter_space(0), pcm.length / 2);
        if (space > 0) {
          floatsAt(dsp, dsp.converter_write_ptr(0), 2 * space).set(pcm.subarray(0, 2 * space));
          dsp.converter_commit(0, space);
        }
        out += dsp.converter_pull(0, QUANTUM - out);
      }
    };
  },
};

const best = Object.keys(ROLES).map(() => paths.map(() => Infinity));
Object.values(ROLES).forEach((role, r) => {
  const runs = modules.map(role);
  for (let round = 0; round < ROUNDS; round++) {
    runs.forEach((run, b) => {
      const t0 = performance.now();
      for (let q = 0; q < QUANTA; q++) run();
      best[r][b] = Math.min(best[r][b], ((performance.now() - t0) * 1000) / QUANTA);
    });
  }
});

paths.forEach((p, b) => console.log(`[${b}] ${readFileSync(p).length} bytes  ${p}`));
Object.keys(ROLES).forEach((name, r) => {
  const cells = best[r].map((us, b) => `${us.toFixed(2).padStart(8)} us${b ? ` (${((us / best[r][0] - 1) * 100).toFixed(1).padStart(5)}%)` : ''}`);
  console.log(`${name.padEnd(40)} ${cells.join('  ')}`);
});
