// Streaming audio player — hi-fi WASM FLAC streaming (primary) with native <audio> fallback.
//
// Hi-Fi path:  one streaming GET → StreamingDecoder → AudioWorklet ring buffer → Analyser
//              (every FLAC, whatever its size: playback starts while the file downloads, and
//               the same download is teed into the offline cache; seeks re-request by Range)
// Native path: <audio> element (WAV/MP3/… ; also every format in a listening room)
//
// Gapless / crossfade is implemented on the native <audio> path (dual elements).
// Listening rooms force the native path (setNativeOnly) and read its SyncClock.

import { AudioContextManager, isAudioContextSinkSupported, sharedAudioContextManager } from '../AudioContextManager';
import { ensureContextForUrl, hasReadableHeader } from '../ensureContextForSource';
import { WorkletAudioPlayer } from './worklet/WorkletAudioPlayer';
import { isFlacBlob } from '../hifiStreamPipeline';
import { probeMedia } from '../mediaProbe';
import { throwIfAborted } from '../../utils/abort';
import {
  describePlaybackPath,
  isFlacUrl,
  type PlaybackPathInfo,
} from '../../utils/playbackPath';
import { isTrackCached, getOrFetchTrack } from '../../storage/trackCache';
import type { AudioBackendCapabilities, AudioPlaybackState, BlobLoadOptions, DecodedPcmView, SyncClock, UrlLoadOptions } from '../../types/audio';
import {
  DEFAULT_GAPLESS_MODE,
  DEFAULT_CROSSFADE_MS,
  PRELOAD_AHEAD_S,
  isGaplessActive,
  overlapSeconds,
  type GaplessSettings,
  type PreloadNextOptions,
} from '../../types/gapless';
import { BaseAudioBackend } from './BaseAudioBackend';

/** Lead time (seconds) to start the next native element before the measured end. */
const GAPLESS_SCHEDULE_LEAD_S = 0.05;

/** `buffered` = a local non-FLAC file, decoded whole by the worklet (#284). Remote tracks are `native` or `hifi`. */
type ActivePath = 'native' | 'hifi' | 'buffered';

function normalizePreloadOptions(options: PreloadNextOptions | string): PreloadNextOptions {
  return typeof options === 'string' ? { url: options } : options;
}

/** Stop an element and drop its media, so it can neither keep playing nor fire 'ended'. */
function releaseElement(el: HTMLAudioElement): void {
  el.pause();
  if (!el.hasAttribute('src')) return;
  el.removeAttribute('src');
  el.load();
}

export class StreamingAudioPlayer extends BaseAudioBackend {
  private audioContext: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private workletPlayer: WorkletAudioPlayer | null = null;
  private playbackRate = 1;
  private preservePitch = true;
  private activePath: ActivePath | null = null;

  // Native <audio> path
  private audioElement: HTMLAudioElement;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private nextAudioElement: HTMLAudioElement | null = null;
  private nextSourceNode: MediaElementAudioSourceNode | null = null;
  private nextGainNode: GainNode | null = null;
  private transitionTimer: ReturnType<typeof setTimeout> | null = null;
  private transitionActive = false;
  private gaplessSettings: GaplessSettings = {
    mode: DEFAULT_GAPLESS_MODE,
    crossfadeMs: DEFAULT_CROSSFADE_MS,
  };
  private nextTrackUrl: string | null = null;
  private nextTrackDuration: number | null = null;
  private currentTrackDuration: number | null = null;
  private prebufferingNext = false;
  private headerProbeAbort: AbortController | null = null;
  private preloadAbort: AbortController | null = null;
  private nativeOnly = false;
  /** Rejects the in-flight native load when a newer load or a path switch supersedes it. */
  private abortNativeLoad: (() => void) | null = null;
  private readonly unsubscribeGraph: () => void;

  private onPCMBlock?: (buffer: Float32Array, channels: number, sampleRate: number) => void;

  constructor(private contextManager: AudioContextManager = sharedAudioContextManager) {
    super();
    this.audioElement = this._makeAudioElement();
    this.unsubscribeGraph = contextManager.subscribeGraphRecreated(() => {
      // The old elements feed the closed context: unload them, or they keep
      // running silently and their 'ended' advances the queue (#258).
      this._cancelTransition();
      this.abortNativeLoad?.();
      releaseElement(this.audioElement);
      this.sourceNode = null;
      this.nextSourceNode = null;
      this.nextGainNode = null;
      this.gainNode = null;
      this.audioContext = null;
      this.audioElement = this._makeAudioElement();
      this.nextAudioElement = null;
    });
  }

  private attachNativeGraph(): { context: AudioContext; gain: GainNode } {
    const ctx = this.contextManager.getContext();
    if (this.audioContext !== ctx || !this.gainNode) {
      this.audioContext = ctx;
      this.gainNode = ctx.createGain();
      this.contextManager.connectInput(this.gainNode);
    }
    return { context: this.audioContext, gain: this.gainNode };
  }

  async initialize(): Promise<void> {
    if (!this.workletPlayer) {
      this.workletPlayer = new WorkletAudioPlayer(this.contextManager);
      // The facade reports the rate for whichever path is active (reportRate()).
      this.workletPlayer.setReportsSourceRate(false);
      this.workletPlayer.setPlaybackRate(this.playbackRate, this.preservePitch);
      // Only the active path reports: a stopped worklet must not overwrite native state.
      this.workletPlayer.setStateChangeCallback((state) => {
        if (this.activePath !== 'native') this.notifyStateChange(state);
      });
      this.workletPlayer.setOnEndedCallback((event) => {
        if (this.activePath !== 'native') this.onEndedCallback?.(event);
      });
      if (this.onPCMBlock) {
        this.workletPlayer.setPCMCallback(this.onPCMBlock);
      }
    }
  }

  getPlaybackPath(): PlaybackPathInfo | null {
    if (this.activePath === 'native') return describePlaybackPath('native-stream');
    if (this.activePath === 'hifi') return this.workletPlayer?.getPlaybackPath() ?? describePlaybackPath('hifi-stream');
    if (this.activePath === 'buffered') return describePlaybackPath('buffered');
    return null;
  }

  setPCMCallback(
    callback: ((buffer: Float32Array, channels: number, sampleRate: number) => void) | undefined
  ): void {
    this.onPCMBlock = callback;
    this.workletPlayer?.setPCMCallback(callback);
  }

  async loadFromArrayBuffer(_buffer: ArrayBuffer, _filename?: string): Promise<void> {
    void _buffer;
    void _filename;
    throw new Error('Streaming mode requires a URL; switch to a buffered backend for local files.');
  }

  private _makeAudioElement(): HTMLAudioElement {
    const el = new Audio();
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.preservesPitch = this.preservePitch;

    el.addEventListener('timeupdate', () => {
      this.notifyStateChange();
      this._maybeTriggerTransition();
    });
    el.addEventListener('play', () => this.notifyStateChange());
    el.addEventListener('pause', () => this.notifyStateChange());
    el.addEventListener('durationchange', () => this.notifyStateChange());
    el.addEventListener('loadedmetadata', () => this.notifyStateChange());
    el.addEventListener('ended', () => {
      // A released or replaced element must not advance the queue (#258).
      if (el !== this.audioElement || this.activePath !== 'native') return;
      this.notifyStateChange();
      if (!this.transitionActive) {
        try { this.onEndedCallback?.(); } catch { /* noop */ }
      }
    });
    return el;
  }

  private setPrebuffering(active: boolean): void {
    if (this.prebufferingNext === active) return;
    this.prebufferingNext = active;
    this.notifyStateChange();
  }

  protected override notifyStateChange(override?: AudioPlaybackState): void {
    if (this.guardDestroyed() || !this.onStateChange) return;
    const base = override ?? this.getState();
    this.onStateChange({
      ...base,
      prebufferingNext: this.prebufferingNext,
    });
  }

  private effectiveDuration(el: HTMLAudioElement): number {
    if (this.currentTrackDuration && this.currentTrackDuration > 0) {
      return this.currentTrackDuration;
    }
    return isFinite(el.duration) ? el.duration : 0;
  }

  async loadFromURL(url: string, options: UrlLoadOptions = {}): Promise<void> {
    const { signal, size } = options;
    throwIfAborted(signal);
    await this.initialize();
    // FLAC probes its header here (the probe the hi-fi session reuses); other formats cost no request.
    await ensureContextForUrl(this.contextManager, url, signal, size);
    throwIfAborted(signal);
    this._cancelTransition();
    this.currentTrackDuration = options.expectedDuration && options.expectedDuration > 0
      ? options.expectedDuration
      : null;

    // FLAC always goes through the hi-fi stream (any size); everything else, and every
    // format in a listening room, plays through <audio>.
    if (this.nativeOnly || !isFlacUrl(url)) {
      if (isGaplessActive(this.gaplessSettings)) void this._refineDurationFromHeader(url, size, signal);
      this.switchPath('native');
      return this._loadNative(url, signal);
    }

    this.switchPath('hifi');
    return this._loadHifi(url, options);
  }

  /**
   * Local file (#284): always the worklet (hi-fi FLAC from Blob slices, else a whole-file
   * decode), never `<audio>` with a blob: URL, so local tracks share the remote FLAC path.
   */
  async loadFromBlob(blob: Blob, options: BlobLoadOptions): Promise<void> {
    if (this.nativeOnly) {
      throw new Error('Local files cannot play in a listening room; leave the room to play them.');
    }
    await this.initialize();
    this._cancelTransition();
    this.currentTrackDuration = options.expectedDuration && options.expectedDuration > 0
      ? options.expectedDuration
      : null;
    this.switchPath(await isFlacBlob(blob, options.name) ? 'hifi' : 'buffered');
    await this.workletPlayer!.loadFromBlob(blob, options);
    this.workletPlayer?.setGaplessSettings(this.gaplessSettings);
    this.notifyStateChange();
  }

  /**
   * Make `next` the only path that can sound. FLAC goes through the worklet and
   * everything else through `<audio>`, so a FLAC ↔ MP3 queue used to leave the
   * previous track playing under the new one (#258).
   */
  private switchPath(next: ActivePath): void {
    this.activePath = next;
    this.reportRate();
    if (next === 'native') {
      this.workletPlayer?.stop();
    } else {
      this.abortNativeLoad?.();
      releaseElement(this.audioElement);
    }
  }

  /** Exact duration of a native-path FLAC/WAV from the shared probe (gapless needs it). */
  private async _refineDurationFromHeader(url: string, size?: number, loadSignal?: AbortSignal): Promise<void> {
    this.headerProbeAbort?.abort();
    if (!hasReadableHeader(url)) return;
    const controller = new AbortController();
    this.headerProbeAbort = controller;
    loadSignal?.addEventListener('abort', () => controller.abort(), { once: true });
    try {
      const probe = await probeMedia({ url, size }, controller.signal);
      if (controller.signal.aborted) return;
      if (probe.duration !== null && probe.duration > 0) {
        this.currentTrackDuration = probe.duration;
        this.notifyStateChange();
      }
    } catch {
      /* the header only refines the catalog's duration */
    }
  }

  private async _loadHifi(url: string, options: UrlLoadOptions): Promise<void> {
    const { signal, size, expectedDuration } = options;
    // A cached file streams from the Cache API; otherwise this one download both
    // plays and fills the cache (no second request for the same bytes).
    let cachedResponse: Response | undefined;
    if (await isTrackCached(url)) {
      throwIfAborted(signal);
      cachedResponse = await getOrFetchTrack(url, signal);
    }
    throwIfAborted(signal);

    await this.workletPlayer!.loadFromURLStreaming(url, {
      expectedDuration,
      cachedResponse,
      cache: !cachedResponse,
      size,
      signal,
    });
    this.workletPlayer?.setGaplessSettings(this.gaplessSettings);
    this.notifyStateChange();
  }

  private async _loadNative(url: string, signal?: AbortSignal): Promise<void> {
    const { gain } = this.attachNativeGraph();
    if (!this.sourceNode) {
      this.sourceNode = this.audioContext!.createMediaElementSource(this.audioElement);
      this.sourceNode.connect(gain);
    }

    this.abortNativeLoad?.();
    const el = this.audioElement;
    el.src = url;
    el.load();

    return new Promise<void>((resolve, reject) => {
      const onCanPlay = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error(`Failed to load audio: ${url}`)); };
      const abort = () => { cleanup(); reject(new DOMException(`Load superseded: ${url}`, 'AbortError')); };
      // The engine's signal: drop the media request too, not only the promise.
      const onSignal = () => {
        if (el === this.audioElement) releaseElement(el);
        abort();
      };
      const cleanup = () => {
        el.removeEventListener('canplay', onCanPlay);
        el.removeEventListener('error', onError);
        signal?.removeEventListener('abort', onSignal);
        if (this.abortNativeLoad === abort) this.abortNativeLoad = null;
      };
      if (signal?.aborted) { onSignal(); return; }
      el.addEventListener('canplay', onCanPlay);
      el.addEventListener('error', onError);
      signal?.addEventListener('abort', onSignal, { once: true });
      this.abortNativeLoad = abort;
    });
  }

  preloadNext(options: PreloadNextOptions | string): void {
    const { url, duration, blob, size, signal } = normalizePreloadOptions(options);
    if (this.activePath === 'native') {
      // `<audio>` never plays local files; the worklet path loads them when they start.
      if (!blob) this._preloadNativeNext(url, duration, size, signal);
      return;
    }
    // A successor that plays through the hi-fi stream tees its download into the offline cache too.
    this.workletPlayer?.preloadNext({ url, duration, blob, size, signal, cache: true });
  }

  private _preloadNativeNext(url: string, duration?: number, size?: number, signal?: AbortSignal): void {
    this.nextTrackUrl = url;
    this.nextTrackDuration = duration && duration > 0 ? duration : null;
    this.setPrebuffering(true);

    if (!this.nextAudioElement) {
      this.nextAudioElement = this._makeAudioElement();
    }
    if (this.nextAudioElement.src !== url) {
      this.nextAudioElement.src = url;
      this.nextAudioElement.load();
    }

    this.preloadAbort?.abort();
    const controller = new AbortController();
    this.preloadAbort = controller;
    signal?.addEventListener('abort', () => controller.abort(), { once: true });
    if (!hasReadableHeader(url)) {
      this.setPrebuffering(false);
      return;
    }
    probeMedia({ url, size }, controller.signal).then((probe) => {
      if (this.nextTrackUrl !== url) return;
      if (probe.duration !== null && probe.duration > 0) this.nextTrackDuration = probe.duration;
      this.setPrebuffering(false);
    }).catch(() => {
      if (this.nextTrackUrl === url && !controller.signal.aborted) this.setPrebuffering(false);
    });
  }

  clearPreload(): void {
    this.preloadAbort?.abort();
    this.preloadAbort = null;
    this.nextTrackUrl = null;
    this.nextTrackDuration = null;
    this.setPrebuffering(false);
    if (this.nextAudioElement) {
      this.nextAudioElement.pause();
      this.nextAudioElement.src = '';
      this.nextAudioElement = null;
    }
    if (this.nextSourceNode) {
      try { this.nextSourceNode.disconnect(); } catch { /**/ }
      this.nextSourceNode = null;
    }
    if (this.nextGainNode) {
      try { this.nextGainNode.disconnect(); } catch { /**/ }
      this.nextGainNode = null;
    }
    this.workletPlayer?.clearPreload?.();
  }

  setGaplessSettings(settings: GaplessSettings): void {
    this.gaplessSettings = settings;
    this.workletPlayer?.setGaplessSettings(settings);
    if (!isGaplessActive(settings)) this._cancelTransition();
  }

  setCrossfadeEnabled(enabled: boolean): void {
    this.setGaplessSettings({
      mode: enabled ? 'crossfade' : 'off',
      crossfadeMs: this.gaplessSettings.crossfadeMs,
    });
  }

  private _maybeTriggerTransition(): void {
    if (this.activePath !== 'native') return;
    if (!isGaplessActive(this.gaplessSettings) || this.transitionActive || !this.nextTrackUrl) return;

    const el = this.audioElement;
    const duration = this.effectiveDuration(el);
    if (duration <= 0) return;

    const overlap = overlapSeconds(this.gaplessSettings);
    const scheduleLead = overlap > 0 ? overlap : GAPLESS_SCHEDULE_LEAD_S;
    const remaining = duration - el.currentTime;

    if (!isFinite(remaining) || remaining > PRELOAD_AHEAD_S) return;
    if (remaining <= scheduleLead && remaining > 0) {
      if (overlap > 0) {
        this._startCrossfade(overlap);
      } else {
        this._startGaplessHandoff();
      }
    }
  }

  private _ensureNextGraph(): void {
    if (!this.nextAudioElement || !this.nextTrackUrl) return;

    const { context } = this.attachNativeGraph();
    if (!this.nextSourceNode) {
      this.nextGainNode = context.createGain();
      this.nextGainNode.gain.value = 0;
      this.contextManager.connectInput(this.nextGainNode);
      this.nextSourceNode = context.createMediaElementSource(this.nextAudioElement);
      this.nextSourceNode.connect(this.nextGainNode);
    }

    if (this.nextAudioElement.src !== this.nextTrackUrl) {
      this.nextAudioElement.src = this.nextTrackUrl;
    }
  }

  private _startGaplessHandoff(): void {
    if (this.transitionActive || !this.nextTrackUrl) return;
    this.transitionActive = true;
    this._ensureNextGraph();

    const nextGain = this.nextGainNode!;
    const now = this.attachNativeGraph().context.currentTime;
    nextGain.gain.setValueAtTime(1, now);

    const playPromise = this.nextAudioElement!.play();
    if (playPromise) playPromise.catch(() => { /* autoplay policy */ });

    const duration = this.effectiveDuration(this.audioElement);
    const remainingMs = Math.max(0, (duration - this.audioElement.currentTime) * 1000);
    this.transitionTimer = setTimeout(() => this._completeTransition('gapless'), remainingMs + 20);
  }

  private _startCrossfade(fadeDuration: number): void {
    if (this.transitionActive || !this.nextTrackUrl) return;
    this.transitionActive = true;
    this._ensureNextGraph();

    const ctx = this.attachNativeGraph().context;
    const fade = Math.min(fadeDuration, this.effectiveDuration(this.audioElement) - this.audioElement.currentTime);
    if (fade <= 0) {
      this._startGaplessHandoff();
      return;
    }

    const playPromise = this.nextAudioElement!.play();
    if (playPromise) playPromise.catch(() => { /* autoplay policy */ });

    const startTime = ctx.currentTime;
    const endTime = startTime + fade;

    this.gainNode!.gain.setValueAtTime(this.gainNode!.gain.value, startTime);
    this.gainNode!.gain.linearRampToValueAtTime(0, endTime);
    this.nextGainNode!.gain.setValueAtTime(0, startTime);
    this.nextGainNode!.gain.linearRampToValueAtTime(1, endTime);

    this.transitionTimer = setTimeout(() => this._completeTransition('crossfade'), fade * 1000 + 100);
  }

  private _completeTransition(kind: 'gapless' | 'crossfade'): void {
    if (!this.nextAudioElement || !this.nextGainNode || !this.nextSourceNode) {
      this.transitionActive = false;
      return;
    }

    this.audioElement.pause();
    this.audioElement.src = '';
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }

    this.audioElement = this.nextAudioElement;
    this.sourceNode = this.nextSourceNode;
    this.nextSourceNode.disconnect();
    this.nextSourceNode.connect(this.gainNode!);

    this.nextGainNode.disconnect();
    const now = this.attachNativeGraph().context.currentTime;
    this.gainNode!.gain.cancelScheduledValues(now);
    this.gainNode!.gain.setValueAtTime(1, now);

    this.currentTrackDuration = this.nextTrackDuration;
    this.nextAudioElement = null;
    this.nextSourceNode = null;
    this.nextGainNode = null;
    this.nextTrackUrl = null;
    this.nextTrackDuration = null;
    this.transitionActive = false;
    this.setPrebuffering(false);

    this.notifyStateChange();
    try {
      this.onEndedCallback?.({ alreadyPlayingNext: true });
    } catch { /* noop */ }
    void kind;
  }

  private _cancelTransition(): void {
    if (this.transitionTimer !== null) {
      clearTimeout(this.transitionTimer);
      this.transitionTimer = null;
    }
    this.transitionActive = false;
    this.clearPreload();
    if (this.gainNode && this.audioContext) {
      const now = this.audioContext.currentTime;
      this.gainNode.gain.cancelScheduledValues(now);
      this.gainNode.gain.setValueAtTime(this.gainNode.gain.value, now);
    }
  }

  async play(): Promise<void> {
    if (this.activePath === 'native') {
      await this.contextManager.resume(); // suspended (idle / autoplay) or interrupted (iOS)
      await this.audioElement.play();
      this.notifyStateChange();
      return;
    }
    this.workletPlayer?.play();
  }

  pause(): void {
    if (this.activePath === 'native') {
      this.audioElement.pause();
      this.notifyStateChange();
      return;
    }
    this.workletPlayer?.pause();
  }

  stop(): void {
    this._cancelTransition();
    // A stop while a native load is pending cancels it: nothing keeps loading after stop.
    if (this.abortNativeLoad) {
      this.abortNativeLoad();
      releaseElement(this.audioElement);
    }
    if (this.activePath === 'native') {
      this.audioElement.pause();
      this.audioElement.currentTime = 0;
      this.notifyStateChange();
      return;
    }
    this.workletPlayer?.stop();
  }

  seek(time: number): void {
    if (this.activePath === 'native') {
      const duration = this.effectiveDuration(this.audioElement);
      this.audioElement.currentTime = Math.max(0, Math.min(time, duration > 0 ? duration : 0));
      this.notifyStateChange();
      return;
    }
    this.workletPlayer?.seek(time);
  }

  setVolume(volume: number): void {
    this.contextManager.setVolume(volume);
  }

  /**
   * Native path: `<audio>` playbackRate with `preservesPitch` (the browser holds
   * pitch; the dsp-chain worklet is told 1×, so listening-room nudges never
   * touch its stretcher). Hi-fi / buffered paths: the flac worklet plays
   * varispeed and the dsp-chain worklet transposes it back.
   */
  setPlaybackRate(rate: number, preservePitch = true): void {
    const clamped = Math.max(0.25, Math.min(4.0, rate));
    this.playbackRate = clamped;
    this.preservePitch = preservePitch;
    for (const el of [this.audioElement, this.nextAudioElement]) {
      if (!el) continue;
      el.preservesPitch = preservePitch;
      el.playbackRate = clamped;
    }
    // Also when native is active: the worklet keeps it for a later hi-fi / buffered load.
    this.workletPlayer?.setPlaybackRate(clamped, preservePitch);
    this.reportRate();
  }

  /** Tell the graph who changes the rate: the element (holds pitch itself) or the worklet. */
  private reportRate(): void {
    if (this.activePath === null) return;
    const source = this.activePath === 'native' ? 'element' : 'graph';
    this.contextManager.setSourceRate(this.playbackRate, this.preservePitch, source);
  }

  setEQBandGain(bandIndex: number, gainDb: number): void {
    const gains = this.contextManager.getEQGains();
    gains[bandIndex] = gainDb;
    this.contextManager.setEQGains(gains);
  }

  getEQGains(): number[] {
    return this.contextManager.getEQGains();
  }

  setEQGains(gains: number[]): void {
    this.contextManager.setEQGains(gains);
  }

  setReplayGainLinear(linear: number): void {
    this.contextManager.setReplayGainLinear(linear);
  }

  setReplayGainLimiter(enabled: boolean): void {
    this.contextManager.setReplayGainLimiter(enabled);
  }

  getAnalyser(): AnalyserNode | null {
    return this.contextManager.getAnalyser();
  }

  getCapabilities(): AudioBackendCapabilities {
    if ((this.activePath === 'hifi' || this.activePath === 'buffered') && this.workletPlayer) {
      return this.workletPlayer.getCapabilities();
    }
    return {
      playable: true,
      seek: true,
      playbackRate: true,
      // `<audio>` preservesPitch.
      pitchHold: true,
      gapless: true,
      crossfade: true,
      sinkId: isAudioContextSinkSupported(),
    };
  }

  getState(): AudioPlaybackState {
    if (this.activePath === 'native') {
      const el = this.audioElement;
      const duration = this.effectiveDuration(el);
      return {
        isPlaying: !el.paused && !el.ended,
        currentTime: el.currentTime,
        duration,
        isLoading: false,
        prebufferingNext: this.prebufferingNext,
      };
    }
    const workletState = this.workletPlayer?.getState();
    return workletState ?? {
      isPlaying: false,
      currentTime: 0,
      duration: 0,
      isLoading: false,
      prebufferingNext: this.prebufferingNext,
    };
  }

  setNativeOnly(enabled: boolean): void {
    this.nativeOnly = enabled;
  }

  getSyncClock(): SyncClock | null {
    if (this.activePath !== 'native' || !this.audioElement.src) return null;
    // Read through `this` so a gapless handoff (element swap) keeps the clock valid.
    return {
      getSyncPosition: () => this.audioElement.currentTime,
      isSyncPlaying: () => !this.audioElement.paused && !this.audioElement.ended,
      isSyncEnded: () => this.audioElement.ended,
      isSyncSeeking: () =>
        this.audioElement.seeking || this.audioElement.readyState < HTMLMediaElement.HAVE_FUTURE_DATA,
      getSyncRate: () => this.audioElement.playbackRate,
    };
  }

  getDecodedPcm(): DecodedPcmView | null {
    if (this.activePath === 'native') return null;
    return this.workletPlayer?.getDecodedPcm() ?? null;
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubscribeGraph();
    this.headerProbeAbort?.abort();
    this.preloadAbort?.abort();
    this._cancelTransition();
    this.abortNativeLoad?.();
    releaseElement(this.audioElement);
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    this.gainNode?.disconnect();
    this.workletPlayer?.destroy();
    this.workletPlayer = null;
  }
}

// Re-export for tests / diagnostics
export { isFlacUrl };
