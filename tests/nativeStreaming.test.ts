import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AudioContextManager } from '../src/audio/AudioContextManager';

// The `native` output (#294): one <audio> per track, a second for gapless / crossfade.
// An element that was replaced (graph rebuild, newer load, handoff) must never advance the
// queue with its 'ended' (#258), and a pending load must be cancellable.

vi.mock('../src/audio/ensureContextForSource', () => ({
  ensureContextForUrl: async () => {},
  hasReadableHeader: () => false,
}));
vi.mock('../src/audio/mediaProbe', () => ({
  probeMedia: async (source: { url: string }) => ({ url: source.url, size: 1000, duration: null }),
}));

/** Enough of HTMLAudioElement for the native path; `canplay` follows `load()` with a src. */
class FakeAudio extends EventTarget {
  static instances: FakeAudio[] = [];
  paused = true;
  ended = false;
  currentTime = 0;
  duration = NaN;
  playbackRate = 1;
  preservesPitch = true;
  seeking = false;
  readyState = 0;
  crossOrigin: string | null = null;
  preload = '';
  play = vi.fn(() => { this.paused = false; return Promise.resolve(); });
  private attrs = new Map<string, string>();
  constructor() { super(); FakeAudio.instances.push(this); }
  get src(): string { return this.attrs.get('src') ?? ''; }
  set src(value: string) { this.attrs.set('src', value); }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  removeAttribute(name: string): void { this.attrs.delete(name); }
  load(): void {
    this.readyState = 0;
    if (!this.src) return;
    setTimeout(() => {
      if (!this.src) return;
      this.readyState = 4;
      this.duration = 3;
      this.dispatchEvent(new Event('canplay'));
    }, 0);
  }
  pause(): void { this.paused = true; }
}

function fakeContextManager() {
  const listeners = new Set<() => void>();
  const param = () => ({
    value: 1,
    setValueAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
    setValueCurveAtTime: vi.fn(),
  });
  const ctx = {
    state: 'running',
    currentTime: 0,
    createGain: () => ({ gain: param(), connect() {}, disconnect() {} }),
    createMediaElementSource: () => ({ connect() {}, disconnect() {} }),
  };
  const manager = {
    subscribeGraphRecreated: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    getContext: () => ctx,
    connectInput: () => {},
    resume: async () => {},
    setVolume: () => {},
    setSourceRate: vi.fn(),
  };
  return {
    manager: manager as unknown as AudioContextManager,
    setSourceRate: manager.setSourceRate,
    recreateGraph: () => listeners.forEach((fn) => fn()),
  };
}

const { NativeStreamingBackend } = await import('../src/audio/backends/NativeStreamingBackend');

describe('NativeStreamingBackend', () => {
  beforeEach(() => {
    FakeAudio.instances.length = 0;
    vi.stubGlobal('Audio', FakeAudio);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  function setup() {
    const { manager, recreateGraph, setSourceRate } = fakeContextManager();
    const player = new NativeStreamingBackend(manager);
    const element = () => FakeAudio.instances.at(-1)!;
    return { player, element, recreateGraph, setSourceRate };
  }

  it('pitch hold: the element keeps pitch itself and the dsp chain stays at 1× (#283)', async () => {
    const { player, element, setSourceRate } = setup();
    await player.load({ url: 'https://music.test/a.mp3' });
    player.setPlaybackRate(1.25, true);
    expect(element().preservesPitch).toBe(true);
    expect(element().playbackRate).toBe(1.25);
    expect(setSourceRate).toHaveBeenLastCalledWith(1.25, true, 'element');
    player.setPlaybackRate(1.5, false);
    expect(element().preservesPitch).toBe(false);
    expect(setSourceRate).toHaveBeenLastCalledWith(1.5, false, 'element');
    player.destroy();
  });

  it('refuses local files (they play in the engine)', async () => {
    const { player } = setup();
    await expect(player.load({ blob: new Blob([]), name: 'a.flac' })).rejects.toThrow(/Engine output/);
    expect(player.getCapabilities().localFiles).toBe(false);
    player.destroy();
  });

  it('a superseded load rejects with AbortError and its element is released', async () => {
    const { player } = setup();
    const first = player.load({ url: 'https://music.test/a.mp3' });
    const outcome = first.then(() => 'resolved', (err: unknown) => (err as DOMException).name);
    await player.load({ url: 'https://music.test/b.mp3' });
    expect(await outcome).toBe('AbortError');
    expect(FakeAudio.instances[0].hasAttribute('src')).toBe(false);
    player.destroy();
  });

  it('stop() cancels a load that is waiting for canplay', async () => {
    const { player, element } = setup();
    const load = player.load({ url: 'https://music.test/a.mp3' });
    const outcome = load.then(() => 'resolved', (err: unknown) => (err as DOMException).name);
    // Microtasks only: the element has its src, its canplay timer has not fired yet.
    for (let i = 0; i < 20 && FakeAudio.instances.length === 0; i++) await Promise.resolve();
    expect(element().src).toBe('https://music.test/a.mp3');
    player.stop();
    expect(element().hasAttribute('src')).toBe(false);
    expect(await outcome).toBe('AbortError');
    await player.play();
    expect(element().play).not.toHaveBeenCalled();
    player.destroy();
  });

  it("a replaced element's 'ended' does not advance the queue after a graph rebuild", async () => {
    const { player, element, recreateGraph } = setup();
    const onEnded = vi.fn();
    player.setOnEndedCallback(onEnded);

    await player.load({ url: 'https://music.test/a.mp3' });
    await player.play();
    const old = element();
    recreateGraph();

    expect(old.paused).toBe(true);
    expect(old.hasAttribute('src')).toBe(false);
    old.dispatchEvent(new Event('ended'));
    expect(onEnded).not.toHaveBeenCalled();

    // The live element still reports its own end.
    await player.load({ url: 'https://music.test/b.mp3' });
    element().dispatchEvent(new Event('ended'));
    expect(onEnded).toHaveBeenCalledTimes(1);
    player.destroy();
  });

  it('a preloaded element with the same key becomes the track (no second request)', async () => {
    const { player } = setup();
    await player.load({ url: 'https://music.test/a.mp3' });
    player.preload({ source: { url: 'https://music.test/b.mp3' }, key: 'b', duration: 3 });
    expect(FakeAudio.instances).toHaveLength(2);
    await player.load({ url: 'https://music.test/b.mp3' }, { key: 'b' });
    expect(FakeAudio.instances).toHaveLength(2);
    expect(FakeAudio.instances[0].hasAttribute('src')).toBe(false);
    expect(player.getState().duration).toBe(3);
    player.destroy();
  });

  it('gapless: the successor starts before the end and the old element cannot end the new track', async () => {
    const { player } = setup();
    player.setGaplessSettings({ mode: 'gapless', crossfadeMs: 0 });
    const onEnded = vi.fn();
    player.setOnEndedCallback(onEnded);
    await player.load({ url: 'https://music.test/a.mp3' }, { key: 'a', expectedDuration: 3 });
    await player.play();
    player.preload({ source: { url: 'https://music.test/b.mp3' }, key: 'b', duration: 3 });
    const [a, b] = FakeAudio.instances;

    a.currentTime = 2.97; // 30 ms left: inside the 50 ms lead
    a.dispatchEvent(new Event('timeupdate'));
    expect(b.play).toHaveBeenCalled();
    expect(onEnded).toHaveBeenCalledWith({ alreadyPlayingNext: true });

    a.dispatchEvent(new Event('ended'));
    expect(onEnded).toHaveBeenCalledTimes(1);
    expect(player.getSyncClock()?.getSyncPosition()).toBe(b.currentTime);
    player.destroy();
  });
});
