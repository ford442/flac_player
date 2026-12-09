import { describe, it, expect, afterEach, vi } from 'vitest';
import { outputModeUnavailableReason } from '../src/audio/outputModeSupport';

// #294: the engine needs AudioWorklet and module workers, not cross-origin isolation
// (without it the rings travel as transferred chunks over a MessagePort).
describe('outputModeUnavailableReason', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('offers both outputs on a page without cross-origin isolation', () => {
    vi.stubGlobal('crossOriginIsolated', false);
    vi.stubGlobal('AudioWorkletNode', class {});
    vi.stubGlobal('Worker', class {});
    expect(outputModeUnavailableReason('engine')).toBeNull();
    expect(outputModeUnavailableReason('native')).toBeNull();
  });

  it('disables the engine without AudioWorklet or workers; native streaming stays', () => {
    vi.stubGlobal('AudioWorkletNode', undefined);
    vi.stubGlobal('Worker', class {});
    expect(outputModeUnavailableReason('engine')).toMatch(/AudioWorklet/);
    vi.stubGlobal('AudioWorkletNode', class {});
    vi.stubGlobal('Worker', undefined);
    expect(outputModeUnavailableReason('engine')).toMatch(/workers/);
    expect(outputModeUnavailableReason('native')).toBeNull();
  });
});
