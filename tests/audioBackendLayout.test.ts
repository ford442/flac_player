import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

// #294: one buffered engine and one native output behind one contract; the old engines
// are gone and dsp_chain.h is compiled into exactly one module.
const root = (path: string) => resolve(__dirname, '..', path);
const read = (path: string) => readFileSync(root(path), 'utf8');

describe('audio backend package layout (#294)', () => {
  it('has the two outputs and none of the old engines', () => {
    expect(existsSync(root('src/audio/engine/EngineBackend.ts'))).toBe(true);
    expect(existsSync(root('src/audio/backends/NativeStreamingBackend.ts'))).toBe(true);
    for (const gone of [
      'src/audio/backends/WebAudioPlayer.ts',
      'src/audio/backends/WorkletAudioPlayer.ts',
      'src/audio/backends/Sdl3AudioPlayer.ts',
      'src/audio/backends/StreamingAudioPlayer.ts',
      'src/audio/worklets/flacProcessor.ts',
      'src/audio/worklets/playRingSAB.ts',
      'src/audio/worklets/sdlEngineProcessor.js',
      'src/sdl',
      'public/sdl-audio.wasm',
      'public/speex-resampler.wasm',
    ]) {
      expect(existsSync(root(gone)), gone).toBe(false);
    }
    expect(readdirSync(root('src/audio/backends')).sort()).toEqual(['BaseAudioBackend.ts', 'NativeStreamingBackend.ts']);
  });

  it('routes createAudioBackend to the two outputs by dynamic import', () => {
    const factory = read('src/audio/createAudioBackend.ts');
    expect(factory).toMatch(/import\('\.\/backends\/NativeStreamingBackend'\)/);
    expect(factory).toMatch(/import\('\.\/engine\/EngineBackend'\)/);
    expect(factory).not.toMatch(/WebAudioPlayer|WorkletAudioPlayer|Sdl3AudioPlayer|StreamingAudioPlayer/);
  });

  it('offers exactly Engine and Native streaming in the output picker', () => {
    const types = read('src/components/player-fallback/types.ts');
    const labels = types.slice(types.indexOf('OUTPUT_MODE_LABELS'), types.indexOf('};', types.indexOf('OUTPUT_MODE_LABELS')));
    expect([...labels.matchAll(/^\s+(\w+):/gm)].map((m) => m[1]).sort()).toEqual(['engine', 'native']);
    expect(read('src/components/player-fallback/OutputModeOptions.tsx')).toMatch(/Object\.entries\(OUTPUT_MODE_LABELS\)/);
    expect(read('src/components/player-fallback/PlayerFallbackTransportBar.tsx')).toMatch(/<OutputModeOptions \/>/);
    expect(read('src/components/player-fallback/PlayerFallbackSettingsTab.tsx')).toMatch(/<OutputModeOptions \/>/);
  });

  it('bundles the processor and the worker through literal new URL(…) imports', () => {
    const backend = read('src/audio/engine/engineInstance.ts');
    // The chunk name is what webpack.config.js keeps out of splitChunks (a worklet scope has no importScripts).
    expect(backend).toMatch(/audioWorklet\.addModule\(\/\* webpackChunkName: "engine-processor" \*\/ new URL\('\.\.\/worklets\/engineProcessor\.ts', import\.meta\.url\)\)/);
    expect(read('webpack.config.js')).toMatch(/chunk\.name !== 'engine-processor'/);
    expect(backend).toMatch(/new Worker\(new URL\('\.\.\/\.\.\/workers\/engineWorker\.ts', import\.meta\.url\), \{ type: 'module' \}\)/);
  });

  it('compiles dsp_chain.h in one module: the dsp-chain build, with the mixer and converters', () => {
    const scripts = readdirSync(root('scripts')).filter((f) => f.endsWith('.sh'));
    const compilers = scripts.filter((f) => /^\s*em\+\+[\s\S]*?dsp_wasm_entry\.cpp/m.test(read(`scripts/${f}`)));
    expect(compilers).toEqual(['build-dsp-wasm.sh']);
    const entry = read('src/dsp/dsp_wasm_entry.cpp');
    expect(entry).toMatch(/#include "\.\.\/engine\/dsp_chain\.h"/);
    expect(entry).toMatch(/#include "\.\.\/engine\/engine_mixer\.h"/);
    expect(read('src/engine/engine_mixer.h')).toMatch(/#include "dsp_sinc\.h"/);
    const build = read('scripts/build-dsp-wasm.sh');
    for (const sym of ['_process', '_mixer_render', '_mixer_queue', '_mixer_set_rate', '_converter_pull']) {
      expect(build).toContain(`"${sym}"`);
    }
  });

  it('has no main-thread ScriptProcessor fallback', () => {
    const files = (dir: string): string[] => readdirSync(root(dir), { withFileTypes: true }).flatMap((d) =>
      d.isDirectory() ? files(`${dir}/${d.name}`) : /\.(ts|tsx|js)$/.test(d.name) ? [`${dir}/${d.name}`] : []);
    for (const file of files('src/audio')) {
      expect(read(file), file).not.toMatch(/createScriptProcessor|ScriptProcessorNode/);
    }
  });

  it('caches the engine WASM in the service worker under its new name', () => {
    const sw = read('src/sw/service-worker.ts');
    expect(sw).toMatch(/dsp-chain/);
    expect(sw).not.toMatch(/sdl-audio|speex/);
  });
});
