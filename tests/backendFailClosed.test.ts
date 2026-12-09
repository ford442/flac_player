// #268 / #294: the engine has no main-thread fallback. Without AudioWorklet (jsdom has
// none) it reports `playable: false` and every load rejects before a fetch or a context.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioContextManager } from '../src/audio/AudioContextManager';
import { EngineBackend, engineSupported } from '../src/audio/engine/EngineBackend';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('engine fails closed without AudioWorklet', () => {
  it('is not playable, and loads reject before a fetch or a context', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(engineSupported()).toBe(false);
    const manager = new AudioContextManager();
    const engine = new EngineBackend(manager);
    expect(engine.getCapabilities().playable).toBe(false);
    expect(engine.getCapabilities().localFiles).toBe(false);
    await expect(engine.load({ url: 'https://example.test/a.flac' })).rejects.toThrow(/needs AudioWorklet/);
    await expect(engine.load({ bytes: new ArrayBuffer(8), name: 'a.flac' })).rejects.toThrow(/needs AudioWorklet/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(manager.hasContext()).toBe(false);
    engine.destroy();
  });

  it('needs a module Worker too, but not cross-origin isolation', () => {
    vi.stubGlobal('AudioWorkletNode', class {});
    vi.stubGlobal('crossOriginIsolated', false);
    vi.stubGlobal('Worker', undefined);
    expect(engineSupported()).toBe(false);
    vi.stubGlobal('Worker', class {});
    expect(engineSupported()).toBe(true);
  });
});
