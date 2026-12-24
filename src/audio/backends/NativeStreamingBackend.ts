// The `native` output (#294): one `<audio>` element per track (HTTP range requests,
// the browser's decoders) → MediaElementSource → AudioContextManager → speakers, through
// the same dsp-chain as the engine. Listening rooms play here for the element's clock
// (getSyncClock).
//
// Gapless / crossfade use a second element: it starts just before the current one ends
// (gapless, ≤ 50 ms early — the element API has no sample-accurate start), or
// `crossfadeMs` before with equal-power gains. Either way the successor becomes the
// current track when it starts, and the old element is released once it is silent.

import { AudioContextManager, isAudioContextSinkSupported, sharedAudioContextManager } from '../AudioContextManager';
import { ensureContextForUrl, hasReadableHeader } from '../ensureContextForSource';
import { probeMedia } from '../mediaProbe';
import { abortError, throwIfAborted } from '../../utils/abort';
import { describePlaybackPath, type PlaybackPathInfo } from '../../utils/playbackPath';
import type {
  AudioBackend,
  AudioBackendCapabilities,
  AudioPlaybackState,
  AudioSource,
  BackendLoadOptions,
  DecodedPcmView,
  PreloadOptions,
  PreloadRequest,
  SyncClock,
} from '../../types/audio';
import {
  DEFAULT_CROSSFADE_MS,
  DEFAULT_GAPLESS_MODE,
  PRELOAD_AHEAD_S,
  isGaplessActive,
  overlapSeconds,
  type GaplessSettings,
} from '../../types/gapless';
import { BaseAudioBackend } from './BaseAudioBackend';

/** Lead time (seconds) to start the next element before the measured end. */
const GAPLESS_SCHEDULE_LEAD_S = 0.05;
/** Points of the equal-power fade curves. */
const FADE_CURVE_POINTS = 64;

/** Stop an element and drop its media, so it can neither keep playing nor fire 'ended'. */
function releaseElement(el: HTMLAudioElement): void {
  el.pause();
  if (!el.hasAttribute('src')) return;
  el.removeAttribute('src');
  el.load();
}

function fadeCurve(rising: boolean, from = 1): Float32Array {
  const curve = new Float32Array(FADE_CURVE_POINTS);
  for (let i = 0; i < FADE_CURVE_POINTS; i++) {
    const x = (0.5 * Math.PI * i) / (FADE_CURVE_POINTS - 1);
    curve[i] = rising ? Math.sin(x) : from * Math.cos(x);
  }
  return curve;
}

/** One element and its branch of the graph. */
interface Voice {
  el: HTMLAudioElement;
  source: MediaElementAudioSourceNode | null;
  gain: GainNode | null;
  context: AudioContext | null;
  key: string;
  url: string;
  /** Seconds (catalog or header); 0 = use the element's. */
  duration: number;
}

export class NativeStreamingBackend extends BaseAudioBackend implements AudioBackend {
  private current: Voice | null = null;
  private next: Voice | null = null;
  /** The previous track after a handoff, until it is silent. */
  private outgoing: Voice | null = null;
  private outgoingTimer: ReturnType<typeof setTimeout> | null = null;
  private preloadAbort: AbortController | null = null;
  private headerAbort: AbortController | null = null;
  private abortLoad: (() => void) | null = null;
  private gapless: GaplessSettings = { mode: DEFAULT_GAPLESS_MODE, crossfadeMs: DEFAULT_CROSSFADE_MS };
  private playbackRate = 1;
  private preservePitch = true;
  private prebufferingNext = false;
  private readonly unsubscribeGraph: () => void;

  constructor(private readonly manager: AudioContextManager = sharedAudioContextManager) {
    super();
    this.unsubscribeGraph = manager.subscribeGraphRecreated(() => {
      // The elements feed the closed context: unload them, or they keep running
      // silently and their 'ended' advances the queue (#258).
      this.abortLoad?.();
      this.dropVoice(this.current);
      this.dropVoice(this.next);
      this.dropOutgoing();
      this.current = null;
      this.next = null;
      this.setPrebuffering(false);
    });
  }

  async initialize(): Promise<void> {
    /* elements are made per load */
  }

  private makeVoice(url: string, key: string, duration: number): Voice {
    const el = new Audio();
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.preservesPitch = this.preservePitch;
    el.playbackRate = this.playbackRate;
    const voice: Voice = { el, source: null, gain: null, context: null, key, url, duration };
    el.addEventListener('timeupdate', () => {
      if (voice !== this.current) return;
      this.notifyStateChange();
      this.maybeStartTransition();
    });
    for (const type of ['play', 'pause', 'durationchange', 'loadedmetadata', 'seeked']) {
      el.addEventListener(type, () => { if (voice === this.current) this.notifyStateChange(); });
    }
    el.addEventListener('ended', () => {
      // A released, replaced or outgoing element must not advance the queue (#258).
      if (voice !== this.current) return;
      this.notifyStateChange();
      this.onEndedCallback?.();
    });
    el.src = url;
    el.load();
    return voice;
  }

  /** Route the voice into the live graph (once per context). */
  private connectVoice(voice: Voice, gain: number): void {
    const context = this.manager.getContext();
    if (voice.context !== context || !voice.source || !voice.gain) {
      voice.context = context;
      voice.gain = context.createGain();
      voice.gain.gain.value = gain;
      this.manager.connectInput(voice.gain);
      voice.source = context.createMediaElementSource(voice.el);
      voice.source.connect(voice.gain);
    }
  }

  private dropVoice(voice: Voice | null): void {
    if (!voice) return;
    releaseElement(voice.el);
    try { voice.source?.disconnect(); } catch { /* closed */ }
    try { voice.gain?.disconnect(); } catch { /* closed */ }
  }

  private dropOutgoing(): void {
    if (this.outgoingTimer !== null) clearTimeout(this.outgoingTimer);
    this.outgoingTimer = null;
    this.dropVoice(this.outgoing);
    this.outgoing = null;
  }

  private effectiveDuration(voice: Voice): number {
    if (voice.duration > 0) return voice.duration;
    return Number.isFinite(voice.el.duration) ? voice.el.duration : 0;
  }

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  async load(source: AudioSource, options: BackendLoadOptions = {}): Promise<void> {
    if (!('url' in source)) {
      throw new Error('Native streaming plays remote files; local files play in the Engine output.');
    }
    const { signal } = options;
    throwIfAborted(signal);
    const url = source.url;
    const key = options.key ?? url;
    const duration = options.expectedDuration && options.expectedDuration > 0 ? options.expectedDuration : 0;
    // FLAC / WAV size the graph from the shared probe; other formats cost no request.
    await ensureContextForUrl(this.manager, url, signal, source.size);
    throwIfAborted(signal);
    this.abortLoad?.();
    this.dropOutgoing();

    let voice: Voice;
    const pre = this.next;
    if (pre && pre.key === key) {
      // The preloaded element has been buffering: it becomes the track.
      this.next = null;
      this.preloadAbort?.abort();
      this.preloadAbort = null;
      this.setPrebuffering(false);
      voice = pre;
      if (duration > 0 && !(voice.duration > 0)) voice.duration = duration;
    } else {
      voice = this.makeVoice(url, key, duration);
    }
    this.dropVoice(this.current);
    this.current = voice;
    this.connectVoice(voice, 1);
    voice.gain!.gain.cancelScheduledValues(0);
    voice.gain!.gain.value = 1;
    this.reportRate();
    if (isGaplessActive(this.gapless)) void this.refineDuration(voice, source.size);

    await this.whenPlayable(voice, signal);
    const startAt = Math.max(0, options.startAt ?? 0);
    if (startAt > 0) voice.el.currentTime = startAt;
    this.notifyStateChange();
  }

  /** Resolve when the element can play; reject on error, abort or a newer load. */
  private whenPlayable(voice: Voice, signal: AbortSignal | undefined): Promise<void> {
    const el = voice.el;
    if (el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onCanPlay = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error(`Failed to load audio: ${voice.url}`)); };
      // The engine's signal, stop(), a newer load or a graph rebuild: drop the media
      // request too, not only the promise, so the element can never start later.
      const abort = () => {
        if (voice === this.current) {
          releaseElement(el);
          this.current = null;
        }
        cleanup();
        reject(abortError(`Load superseded: ${voice.url}`));
      };
      const cleanup = () => {
        el.removeEventListener('canplay', onCanPlay);
        el.removeEventListener('error', onError);
        signal?.removeEventListener('abort', abort);
        if (this.abortLoad === abort) this.abortLoad = null;
      };
      if (signal?.aborted) { abort(); return; }
      el.addEventListener('canplay', onCanPlay);
      el.addEventListener('error', onError);
      signal?.addEventListener('abort', abort, { once: true });
      this.abortLoad = abort;
    });
  }

  /** Exact duration of a FLAC / WAV from the shared probe (the handoff is timed from it). */
  private async refineDuration(voice: Voice, size: number | undefined, signal?: AbortSignal): Promise<void> {
    if (!hasReadableHeader(voice.url)) return;
    const controller = new AbortController();
    if (voice === this.current) {
      this.headerAbort?.abort();
      this.headerAbort = controller;
    }
    signal?.addEventListener('abort', () => controller.abort(), { once: true });
    try {
      const probe = await probeMedia({ url: voice.url, size }, controller.signal);
      if (probe.duration !== null && probe.duration > 0) {
        voice.duration = probe.duration;
        if (voice === this.current) this.notifyStateChange();
      }
    } catch {
      /* the header only refines the catalog's duration */
    }
  }

  preload(request: PreloadRequest, options: PreloadOptions = {}): void {
    const { source, key } = request;
    if (!('url' in source) || options.signal?.aborted) return; // `<audio>` never plays local files
    if (this.next?.key === key) return;
    this.clearPreload();
    const voice = this.makeVoice(source.url, key, request.duration && request.duration > 0 ? request.duration : 0);
    this.next = voice;
    const controller = new AbortController();
    this.preloadAbort = controller;
    options.signal?.addEventListener('abort', () => {
      if (this.next === voice) this.clearPreload();
    }, { once: true });
    this.setPrebuffering(true);
    void this.refineDuration(voice, source.size, controller.signal).finally(() => {
      if (this.next === voice) this.setPrebuffering(false);
    });
  }

  clearPreload(): void {
    this.preloadAbort?.abort();
    this.preloadAbort = null;
    const voice = this.next;
    this.next = null;
    this.dropVoice(voice);
    this.setPrebuffering(false);
  }

  setGaplessSettings(settings: GaplessSettings): void {
    this.gapless = settings;
  }

  private setPrebuffering(active: boolean): void {
    if (this.prebufferingNext === active) return;
    this.prebufferingNext = active;
    this.notifyStateChange();
  }

  // ---------------------------------------------------------------------------
  // Gapless / crossfade handoff
  // ---------------------------------------------------------------------------

  private maybeStartTransition(): void {
    const cur = this.current;
    const next = this.next;
    if (!cur || !next || !isGaplessActive(this.gapless) || cur.el.paused) return;
    const duration = this.effectiveDuration(cur);
    if (duration <= 0) return;
    const remaining = (duration - cur.el.currentTime) / Math.max(0.25, cur.el.playbackRate);
    if (!Number.isFinite(remaining) || remaining > PRELOAD_AHEAD_S || remaining <= 0) return;
    const overlap = overlapSeconds(this.gapless);
    if (remaining > (overlap > 0 ? overlap : GAPLESS_SCHEDULE_LEAD_S)) return;
    this.handoff(cur, next, overlap > 0 ? Math.min(overlap, remaining) : 0, remaining);
  }

  /** `next` starts now and is the current track from here; `cur` fades out (or plays out its tail). */
  private handoff(cur: Voice, next: Voice, fade: number, remaining: number): void {
    this.next = null;
    this.preloadAbort = null;
    this.setPrebuffering(false);
    this.connectVoice(next, fade > 0 ? 0 : 1);
    const context = next.context!;
    const now = context.currentTime;
    if (fade > 0) {
      const outGain = cur.gain!.gain;
      const from = outGain.value;
      outGain.cancelScheduledValues(now);
      outGain.setValueCurveAtTime(fadeCurve(false, from), now, fade);
      next.gain!.gain.cancelScheduledValues(now);
      next.gain!.gain.setValueCurveAtTime(fadeCurve(true), now, fade);
    } else {
      next.gain!.gain.setValueAtTime(1, now);
    }
    next.el.playbackRate = this.playbackRate;
    next.el.preservesPitch = this.preservePitch;
    void next.el.play().catch(() => { /* autoplay policy: the engine's play() retries */ });

    this.dropOutgoing();
    this.outgoing = cur;
    this.outgoingTimer = setTimeout(() => this.dropOutgoing(), (Math.max(fade, remaining) + 0.25) * 1000);
    this.current = next;
    this.reportRate();
    this.notifyStateChange();
    this.onEndedCallback?.({ alreadyPlayingNext: true });
  }

  // ---------------------------------------------------------------------------
  // Transport
  // ---------------------------------------------------------------------------

  async play(): Promise<void> {
    const cur = this.current;
    if (!cur) return;
    await this.manager.resume(); // suspended (idle / autoplay) or interrupted (iOS)
    await cur.el.play();
    if (this.outgoing) void this.outgoing.el.play().catch(() => {});
    this.notifyStateChange();
  }

  pause(): void {
    this.current?.el.pause();
    this.outgoing?.el.pause();
    this.notifyStateChange();
  }

  stop(): void {
    this.abortLoad?.();
    this.headerAbort?.abort();
    this.dropOutgoing();
    const cur = this.current;
    if (cur) {
      cur.el.pause();
      cur.el.currentTime = 0;
    }
    this.notifyStateChange();
  }

  seek(seconds: number): void {
    const cur = this.current;
    if (!cur) return;
    this.dropOutgoing();
    const duration = this.effectiveDuration(cur);
    cur.el.currentTime = Math.max(0, duration > 0 ? Math.min(seconds, duration) : seconds);
    this.notifyStateChange();
  }

  setVolume(volume: number): void {
    this.manager.setVolume(volume);
  }

  /**
   * `<audio>` playbackRate with `preservesPitch`: the browser holds pitch, so the
   * dsp-chain is told 1× and listening-room nudges never touch its stretcher (#283).
   */
  setPlaybackRate(rate: number, preservePitch = true): void {
    const clamped = Math.max(0.25, Math.min(4.0, rate));
    this.playbackRate = clamped;
    this.preservePitch = preservePitch;
    for (const voice of [this.current, this.next, this.outgoing]) {
      if (!voice) continue;
      voice.el.preservesPitch = preservePitch;
      voice.el.playbackRate = clamped;
    }
    this.reportRate();
  }

  private reportRate(): void {
    this.manager.setSourceRate(this.playbackRate, this.preservePitch, 'element');
  }

  setEQGains(gains: number[]): void {
    this.manager.setEQGains(gains);
  }

  setReplayGainLinear(linear: number): void {
    this.manager.setReplayGainLinear(linear);
  }

  setReplayGainLimiter(enabled: boolean): void {
    this.manager.setReplayGainLimiter(enabled);
  }

  getAnalyser(): AnalyserNode | null {
    return this.manager.getAnalyser();
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  getState(): AudioPlaybackState {
    const cur = this.current;
    if (!cur) {
      return { isPlaying: false, currentTime: 0, duration: 0, isLoading: false, prebufferingNext: this.prebufferingNext };
    }
    return {
      isPlaying: !cur.el.paused && !cur.el.ended,
      currentTime: cur.el.currentTime,
      duration: this.effectiveDuration(cur),
      isLoading: false,
      prebufferingNext: this.prebufferingNext,
    };
  }

  protected override notifyStateChange(override?: AudioPlaybackState): void {
    if (this.guardDestroyed() || !this.onStateChange) return;
    this.onStateChange(override ?? this.getState());
  }

  getCapabilities(): AudioBackendCapabilities {
    return {
      playable: true,
      seek: true,
      playbackRate: true,
      // `<audio>` preservesPitch.
      pitchHold: true,
      gapless: true,
      crossfade: true,
      beatSync: false,
      sinkId: isAudioContextSinkSupported(),
      localFiles: false,
    };
  }

  getPlaybackPath(): PlaybackPathInfo | null {
    return this.current ? describePlaybackPath('native-stream') : null;
  }

  getDecodedPcm(): DecodedPcmView | null {
    return null;
  }

  getSyncClock(): SyncClock | null {
    if (!this.current || !this.current.el.src) return null;
    // Read through `this` so a handoff (element swap) keeps the clock valid.
    const el = () => this.current?.el ?? null;
    return {
      getSyncPosition: () => el()?.currentTime ?? 0,
      isSyncPlaying: () => { const e = el(); return !!e && !e.paused && !e.ended; },
      isSyncEnded: () => el()?.ended ?? false,
      isSyncSeeking: () => { const e = el(); return !e || e.seeking || e.readyState < HTMLMediaElement.HAVE_FUTURE_DATA; },
      getSyncRate: () => el()?.playbackRate ?? 1,
    };
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubscribeGraph();
    this.headerAbort?.abort();
    this.preloadAbort?.abort();
    this.abortLoad?.();
    this.dropVoice(this.current);
    this.dropVoice(this.next);
    this.dropOutgoing();
    this.current = null;
    this.next = null;
  }
}
