import { buildAudioContextOptions, openAudioContext } from './contextContract';
import { DEFAULT_EQ_BANDS } from './EQChain';
import { isDspWasmDisabledByUrl, isDspWasmSupported, type DspChainNode, type DspChainSettings } from './DspChainNode';
import { AudioGraph, dspChannelCount } from './audioGraph';
import { ContextLifecycle, IDLE_SUSPEND_MS, type AudioGraphState } from './contextLifecycle';
import { RackTap, type RackIrAtRate, type RackStatus } from './rackTap';
import type { DspRackWire } from './worklets/dspChainMessages';
import { sharedLoudnessMeter, type LoudnessReading } from './loudnessMeter';
import {
  DEFAULT_AUDIO_CONTEXT_POLICY,
  chooseContextSampleRate,
  latencyHintsEqual,
  latencyModeToHint,
  isRenderSizeHintSupported,
  isNativeRateRequestedByUrl,
  isSampleRateAccepted,
  renderSizeModeToHint,
  shouldRecreateContext,
  type AudioContextLatencyHint,
  type AudioContextOptionsWithSink,
  type AudioContextOptionsPolicy,
  type LatencyMode,
  type RenderSizeHint,
  type RenderSizeMode,
} from './sampleRatePolicy';

export { IDLE_SUSPEND_MS };
export type { AudioGraphState, RackIrAtRate, RackStatus };

export interface EnsureTrackAudioOptions {
  sampleRate?: number;
  channels?: number;
}

/** Read-only snapshot of the live graph for Settings (hi-fi readout). */
export interface AudioOutputInfo {
  sampleRate: number;
  /** Seconds of processing latency inside the context (`AudioContext.baseLatency`). */
  baseLatency: number | null;
  /** Seconds from graph to the device (`AudioContext.outputLatency`). */
  outputLatency: number | null;
  latencyHint: AudioContextLatencyHint;
  /** renderSizeHint the live context was built with (undefined = omitted / relaxed away). */
  renderSizeHint: RenderSizeHint | undefined;
  /** `AudioContext.renderQuantumSize` when exposed (frames per callback), else null. */
  renderQuantumSize: number | null;
  channelCount: number;
  /** '' = system default output. */
  sinkId: string;
  state: AudioContextState;
  graphGeneration: number;
  /**
   * Who runs ReplayGain / limiter / volume / EQ for Web Audio backends:
   * 'wasm' = dsp_chain.h in the `dsp-chain` worklet,
   * 'web-audio' = BiquadFilterNode / DynamicsCompressorNode fallback.
   */
  dspEngine: DspEngine;
  /** How the speed control treats pitch right now. */
  pitch: PitchHoldInfo;
  /**
   * Seconds the true-peak limiter delays the output (its look-ahead), while it
   * is on in the dsp-chain worklet; 0 otherwise. {@link AudioContextManager.getDspLatency}
   * adds the pitch-hold latency for clocks, gapless and rooms.
   */
  limiterLatency: number;
  /**
   * EBU R128 momentary / short-term loudness of the chain's output, from the
   * analysis ring (src/audio/loudnessMeter.ts); null while nothing meters it.
   */
  loudness: LoudnessReading | null;
}

export type DspEngine = 'wasm' | 'web-audio';

/**
 * Who changes the source rate: 'graph' = a buffered source playing varispeed
 * into the chain (the engine worklet's mixer), whose
 * pitch the dsp-chain worklet can transpose back; 'element' = an `<audio>`
 * element that holds pitch itself (`preservesPitch`), so the chain leaves it.
 */
export type RateSource = 'graph' | 'element';

export interface PitchHoldInfo {
  /**
   * 'dsp-chain' = dsp_stretch.h in the worklet, 'element' = `<audio>`
   * preservesPitch, 'none' = pitch follows speed (1×, varispeed, or unavailable).
   */
  by: 'dsp-chain' | 'element' | 'none';
  /** Pitch hold was asked for off 1× but this graph cannot provide it (Web Audio fallback, format cap). */
  unavailable: boolean;
  /** Seconds the stretch delays the output while it runs (0 otherwise). */
  latency: number;
}

/** A rate this close to 1 needs no pitch hold (dsp_stretch.h DSP_STRETCH_UNITY_EPSILON). */
const UNITY_RATE_EPSILON = 1e-4;

/** A device id, or Chromium's `{ type: 'none' }` ("render, but play nowhere"). */
type SinkTarget = string | { type: 'none' };

type SinkAudioContext = AudioContext & {
  sinkId?: string | { type: string };
  setSinkId?: (sinkId: SinkTarget) => Promise<void>;
};

/** True when `AudioContext.setSinkId` exists (Chromium 110+). */
export function isAudioContextSinkSupported(): boolean {
  const Ctor = globalThis.AudioContext as { prototype?: SinkAudioContext } | undefined;
  return typeof Ctor?.prototype?.setSinkId === 'function';
}

/**
 * Owns the application-lifetime Web Audio graph.
 *
 * Web Audio backends connect disposable source/input nodes via {@link connectInput};
 * the speaker DSP -> Analyser -> destination chain is rebuilt when sample rate or
 * latency hint changes. Speaker DSP is the `dsp-chain` worklet (dsp_chain.h in
 * WASM) once it loads, else the same stage order as Web Audio
 * nodes: ReplayGain Gain -> EQ -> limiter (DynamicsCompressorNode, no look-ahead
 * or true-peak detection) -> master Gain.
 *
 * The parts: audioGraph.ts (those nodes, one set per context), contextLifecycle.ts
 * (unlock, resume, idle suspend, state) and rackTap.ts (DSP rack and analysis ring).
 * This class owns the context, the stored settings and the rebuild policy.
 *
 * The context is created lazily at the device rate by {@link ensureForTrack} (or
 * {@link unlock}, inside a user gesture) and kept for the page's lifetime; latency,
 * render-size or (opt-in) file-rate changes rebuild it. Setters (volume, EQ,
 * ReplayGain, sink) only store state until a graph exists.
 *
 * Lifecycle: {@link getState} / {@link subscribeState} follow the context's
 * `statechange`. The owner reports whether playback is wanted via
 * {@link setPlaybackActive}; while it is, a suspended or interrupted context is
 * resumed on the next gesture or when the page becomes visible, and while it is
 * not, the context is suspended after {@link IDLE_SUSPEND_MS}.
 */
export class AudioContextManager {
  private context: AudioContext | null = null;
  /** The nodes on `context` (null until they are built). */
  private graph: AudioGraph | null = null;
  private replayGainLinear = 1;
  private limiterEnabled = false;
  private volume = 1;
  private sourceRate = 1;
  private preservePitch = true;
  private rateSource: RateSource = 'graph';
  private eqGains: number[] = DEFAULT_EQ_BANDS.map(() => 0);
  private readonly rack = new RackTap({
    context: () => this.context,
    dsp: () => this.dsp,
    dspPending: () => this.graph?.dspPending ?? false,
    dspError: () => this.graph?.dspError ?? null,
    channels: (ctx) => dspChannelCount(ctx, this.lastTrackChannels),
    sinkId: () => this.sinkId,
  });
  private policy: AudioContextOptionsPolicy = { ...DEFAULT_AUDIO_CONTEXT_POLICY };
  private appliedLatencyHint: AudioContextLatencyHint = this.policy.latencyHint;
  private appliedRenderSizeHint: RenderSizeHint | undefined = undefined;
  /** Set when the constructor rejected renderSizeHint; not retried until the mode changes. */
  private renderSizeHintRejected = false;
  private graphGeneration = 0;
  private readonly graphListeners = new Set<() => void>();
  private lastTrackChannels: number | undefined;
  private sinkId = '';
  /** Rates whose constructor threw; skipped so each track does not retry them. */
  private readonly rejectedSampleRates = new Set<number>();
  private readonly lifecycle: ContextLifecycle;

  constructor(idleSuspendMs = IDLE_SUSPEND_MS) {
    this.lifecycle = new ContextLifecycle(() => this.context, () => { this.initialize(); }, idleSuspendMs);
    if (isNativeRateRequestedByUrl()) this.policy.recreateOnSampleRateMismatch = true;
  }

  subscribeGraphRecreated(listener: () => void): () => void {
    this.graphListeners.add(listener);
    return () => {
      this.graphListeners.delete(listener);
    };
  }

  getGraphGeneration(): number {
    return this.graphGeneration;
  }

  getPolicy(): AudioContextOptionsPolicy {
    return { ...this.policy };
  }

  setPolicy(partial: Partial<AudioContextOptionsPolicy>): void {
    this.policy = { ...this.policy, ...partial };
  }

  async setLatencyMode(mode: LatencyMode): Promise<void> {
    const hint = latencyModeToHint(mode);
    this.policy.latencyHint = hint;
    if (!this.context) return;
    if (latencyHintsEqual(this.appliedLatencyHint, hint)) return;
    await this.recreateGraph(this.context.sampleRate);
  }

  /**
   * Render quantum hint. Ignored (omitted) where the browser has no
   * `renderQuantumSize`; a rejected value is relaxed away at construct time.
   */
  async setRenderSizeMode(mode: RenderSizeMode): Promise<void> {
    const hint = renderSizeModeToHint(mode);
    if (hint === this.policy.renderSizeHint) return;
    this.policy.renderSizeHint = hint;
    this.renderSizeHintRejected = false;
    if (!this.context) return;
    if (this.requestedRenderSizeHint() === this.appliedRenderSizeHint) return;
    await this.recreateGraph(this.context.sampleRate);
  }

  private requestedRenderSizeHint(): RenderSizeHint | undefined {
    if (this.renderSizeHintRejected || !isRenderSizeHintSupported()) return undefined;
    return this.policy.renderSizeHint;
  }

  /**
   * Create the graph at the device default rate and current latency hint.
   * Does not lock 44.1 kHz. Prefer {@link ensureForTrack} before playback.
   */
  initialize(): AudioContext {
    if (this.context) return this.context;
    return this.buildGraph(undefined);
  }

  async ensureForTrack(options: EnsureTrackAudioOptions = {}): Promise<AudioContext> {
    if (options.channels && options.channels > 0) {
      this.lastTrackChannels = options.channels;
      this.graph?.applyDestinationChannels();
    }
    // Device rate unless the (opt-in) native-rate policy asks for the file's.
    const targetRate = this.policy.recreateOnSampleRateMismatch
      ? chooseContextSampleRate(
        options.sampleRate,
        (rate) => !this.rejectedSampleRates.has(rate) && isSampleRateAccepted(rate)
      )
      : this.policy.sampleRate;
    const nextHint = this.policy.latencyHint;

    let context: AudioContext;
    if (!this.context) {
      context = this.buildGraph(targetRate);
    } else if (shouldRecreateContext({
      liveRate: this.context.sampleRate,
      targetRate,
      liveHint: this.appliedLatencyHint,
      nextHint,
      liveRenderSize: this.appliedRenderSizeHint,
      nextRenderSize: this.requestedRenderSizeHint(),
      recreateOnMismatch: this.policy.recreateOnSampleRateMismatch,
    })) {
      context = await this.recreateGraph(targetRate ?? this.context.sampleRate);
    } else {
      context = this.context;
    }
    await this.graph?.waitForDsp();
    return context;
  }

  /**
   * Live context, creating one at the device default rate if none exists.
   * Call {@link ensureForTrack} first on playback paths to avoid a recreate.
   */
  getContext(): AudioContext {
    return this.initialize();
  }

  hasContext(): boolean {
    return this.context !== null;
  }

  getLastTrackChannels(): number | undefined {
    return this.lastTrackChannels;
  }

  /** Analyser of the live graph, or null before the first track opens one. */
  getAnalyser(): AnalyserNode | null {
    return this.graph?.analyser ?? null;
  }

  /**
   * Channels the graph input carries: the dsp-chain width (the destination's channel
   * count, 2..8). A source that renders its own channel layout (the engine) outputs this many.
   */
  getGraphWidth(): number {
    return dspChannelCount(this.getContext(), this.lastTrackChannels);
  }

  connectInput(node: AudioNode): void {
    this.getContext();
    node.connect(this.graph!.inputGain);
  }

  /** Which engine runs speaker DSP for Web Audio backends right now. */
  getDspEngine(): DspEngine {
    return this.dsp ? 'wasm' : 'web-audio';
  }

  getSinkId(): string {
    return this.sinkId;
  }

  /**
   * Route the graph to an output device ('' = system default). Applied live via
   * `AudioContext.setSinkId` and passed to future constructors. Resolves false
   * (and falls back to the default sink) when the device is rejected.
   */
  async setSinkId(sinkId: string): Promise<boolean> {
    this.sinkId = sinkId;
    this.rack.notify();
    const ctx = this.context as SinkAudioContext | null;
    if (!ctx || typeof ctx.setSinkId !== 'function') return true;
    if (this.currentContextSinkId(ctx) === sinkId && !isSilentSink(ctx.sinkId)) return true;
    try {
      await ctx.setSinkId(sinkId);
      return true;
    } catch (err) {
      console.warn('[AudioContextManager] setSinkId rejected; using default output', err);
      this.sinkId = '';
      this.rack.notify();
      try {
        await ctx.setSinkId('');
      } catch {
        /* already on default */
      }
      return false;
    }
  }

  getOutputInfo(): AudioOutputInfo | null {
    const ctx = this.context as SinkAudioContext | null;
    if (!ctx) return null;
    const finite = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? v : null;
    return {
      sampleRate: ctx.sampleRate,
      baseLatency: finite(ctx.baseLatency),
      outputLatency: finite(ctx.outputLatency),
      latencyHint: this.appliedLatencyHint,
      renderSizeHint: this.appliedRenderSizeHint,
      renderQuantumSize: finite((ctx as { renderQuantumSize?: unknown }).renderQuantumSize),
      channelCount: ctx.destination.channelCount,
      sinkId: this.currentContextSinkId(ctx),
      state: ctx.state,
      graphGeneration: this.graphGeneration,
      dspEngine: this.getDspEngine(),
      pitch: this.getPitchHold(),
      limiterLatency: this.getLimiterLatency(),
      loudness: sharedLoudnessMeter.latest(),
    };
  }

  /** Seconds the dsp-chain limiter delays the output while it is on (0 off, or on the fallback). */
  getLimiterLatency(): number {
    return this.limiterEnabled && this.dsp ? this.dsp.limiterLatency : 0;
  }

  /**
   * Seconds the speaker DSP delays what reaches the destination beyond the
   * context's own latency: the limiter's look-ahead plus the pitch hold while
   * it runs. Clocks, gapless and rooms add it to `outputLatency`.
   */
  getDspLatency(): number {
    return this.getLimiterLatency() + this.getPitchHold().latency + this.getRackLatency();
  }

  /** Seconds the rack delays the output: the convolver's block while it runs (0 otherwise). */
  getRackLatency(): number {
    return this.rack.latency();
  }

  /**
   * The rack's preset in the worklet's form (src/audio/rack/rackPreset.ts encodeRackPreset).
   * Kept across graph rebuilds and sent to every new dsp-chain worklet; null = all off.
   */
  setRack(wire: DspRackWire | null): void {
    this.rack.setRack(wire);
  }

  getRack(): DspRackWire | null {
    return this.rack.getRack();
  }

  /**
   * The convolver's impulse response, prepared for `ir.sampleRate` (the context rate; a
   * new graph at another rate needs it prepared again: {@link getRackStatus} reports the
   * rate). Resolves whether the worklet holds it; null clears the stored IR.
   */
  async setRackIr(ir: RackIrAtRate | null): Promise<boolean> {
    return this.rack.setIr(ir);
  }

  /** Where the rack stands (stable object between changes, for useSyncExternalStore). */
  getRackStatus(): RackStatus {
    return this.rack.getStatus();
  }

  /** Rack status changes (attach / detach, IR loaded, output device). */
  subscribeRackStatus(listener: () => void): () => void {
    return this.rack.subscribe(listener);
  }

  /** Who holds pitch at the current source rate (see {@link setSourceRate}). */
  getPitchHold(): PitchHoldInfo {
    const offUnity = Math.abs(this.sourceRate - 1) > UNITY_RATE_EPSILON;
    if (!this.preservePitch || !offUnity) return { by: 'none', unavailable: false, latency: 0 };
    if (this.rateSource === 'element') return { by: 'element', unavailable: false, latency: 0 };
    const dsp = this.dsp;
    if (dsp?.canHoldPitch) return { by: 'dsp-chain', unavailable: false, latency: dsp.stretchLatency };
    return { by: 'none', unavailable: !dsp && this.graph?.dspPending ? false : !this.pitchHoldAvailable(), latency: 0 };
  }

  /**
   * Whether graph sources can keep their pitch off 1×: the dsp-chain worklet is
   * attached and sized its stretcher (true before the graph exists or while the
   * module loads, so the UI does not flash a fallback notice at startup).
   */
  pitchHoldAvailable(): boolean {
    if (this.dsp) return this.dsp.canHoldPitch;
    if (isDspWasmDisabledByUrl()) return false;
    if (!this.context) return true;
    return (this.graph?.dspPending ?? false) && isDspWasmSupported(this.context);
  }

  /** Resume a suspended or interrupted graph; never creates one, never rejects. */
  async resume(): Promise<void> {
    return this.lifecycle.resume();
  }

  /**
   * Call synchronously inside a user gesture (play / track click): creates the
   * graph if there is none and resumes it, so WebKit starts it `running` instead
   * of after the awaited network probe, outside the gesture.
   */
  unlock(): void {
    this.lifecycle.unlock();
  }

  getState(): AudioGraphState {
    return this.lifecycle.getState();
  }

  subscribeState(listener: (state: AudioGraphState) => void): () => void {
    return this.lifecycle.subscribeState(listener);
  }

  /**
   * Whether the app wants sound (transport playing or loading). Active resumes
   * now; inactive suspends the context after {@link IDLE_SUSPEND_MS} so paused
   * playback stops rendering and releases the OS audio session.
   */
  setPlaybackActive(active: boolean): void {
    this.lifecycle.setPlaybackActive(active);
  }

  isPlaybackActive(): boolean {
    return this.lifecycle.isPlaybackActive();
  }

  /** Page-level gesture / visibility listeners (once). */
  installLifecycle(): void {
    this.lifecycle.install();
  }

  private watchContext(ctx: AudioContext): void {
    // Chromium: the sink went away (device unplugged) — fall back to the system default.
    ctx.addEventListener?.('error', (event) => {
      if (ctx !== this.context) return;
      console.warn('[AudioContextManager] output device error; using the system default', event);
      if (this.sinkId) void this.setSinkId('');
    });
    ctx.addEventListener?.('sinkchange', () => {
      if (ctx === this.context) this.notifyGraphListeners();
    });
    this.lifecycle.watch(ctx);
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
    this.graph?.setVolume(this.volume);
  }

  getVolume(): number {
    return this.volume;
  }

  /** ReplayGain with pre-amp, linear (src/utils/replayGain.ts computes it). */
  setReplayGainLinear(linear: number): void {
    this.replayGainLinear = Math.max(0, linear);
    this.graph?.setReplayGain(this.replayGainLinear, this.limiterEnabled);
  }

  getReplayGainLinear(): number {
    return this.replayGainLinear;
  }

  /** The limiter after the EQ (true-peak in the worklet, DynamicsCompressorNode on the fallback). */
  setReplayGainLimiter(enabled: boolean): void {
    this.limiterEnabled = enabled;
    this.graph?.setLimiter(enabled, this.replayGainLinear);
  }

  setEQGains(gains: number[]): void {
    this.eqGains = DEFAULT_EQ_BANDS.map((_, i) => gains[i] ?? 0);
    this.graph?.setEQGains(this.eqGains);
  }

  /**
   * The rate the active source plays at, and whether the user wants its pitch
   * kept. Buffered sources ('graph') play varispeed; with `preservePitch` the
   * dsp-chain worklet transposes by 1/rate so only the tempo changes. An
   * `<audio>` element ('element') holds pitch itself, so the chain is told 1×
   * and listening-room nudges never touch the stretcher. Without the worklet
   * (Web Audio fallback) the rate stays varispeed; getPitchHold() reports it.
   */
  setSourceRate(rate: number, preservePitch: boolean, source: RateSource = 'graph'): void {
    this.sourceRate = Number.isFinite(rate) && rate > 0 ? Math.max(0.25, Math.min(4, rate)) : 1;
    this.preservePitch = preservePitch;
    this.rateSource = source;
    const { playbackRate, preservePitch: hold } = this.dspSettings();
    this.dsp?.setPlaybackRate(playbackRate, hold);
  }

  getEQGains(): number[] {
    return [...this.eqGains];
  }

  private buildGraph(sampleRate: number | undefined): AudioContext {
    let sinkId: AudioContextOptionsWithSink['sinkId'];
    if (isAudioContextSinkSupported()) {
      if (this.sinkId) sinkId = this.sinkId;
    }
    const options = buildAudioContextOptions({
      latencyHint: this.policy.latencyHint,
      sampleRate,
      sinkId,
      renderSizeHint: this.requestedRenderSizeHint(),
    });

    const { context, options: applied } = this.constructContext(options);
    this.context = context;
    this.watchContext(context);
    this.appliedLatencyHint = applied.latencyHint ?? this.policy.latencyHint;
    this.appliedRenderSizeHint = applied.renderSizeHint;
    const graph = this.createGraph(context);
    this.graph = graph;
    graph.applyDestinationChannels();
    if (options.sinkId !== undefined && applied.sinkId === undefined) {
      // Constructor relaxation dropped the sink (e.g. it was the rate that failed); retry live.
      void this.setSinkId(this.sinkId);
    }
    graph.attach();
    return context;
  }

  private createGraph(context: AudioContext): AudioGraph {
    return new AudioGraph(context, {
      settings: () => this.dspSettings(),
      trackChannels: () => this.lastTrackChannels,
      isLive: (graph) => this.graph === graph,
      dspStatusChanged: () => this.rack.notify(),
      dspCreated: (dsp) => this.rack.publishAnalysis(dsp),
      dspAttached: (dsp) => this.rack.attached(dsp),
    });
  }

  private get dsp(): DspChainNode | null {
    return this.graph?.dsp ?? null;
  }

  private dspSettings(): DspChainSettings {
    return {
      eqGains: this.eqGains,
      replayGainLinear: this.replayGainLinear,
      limiter: this.limiterEnabled,
      volume: this.volume,
      // An element that holds pitch itself reaches the chain at its own pitch.
      playbackRate: this.rateSource === 'element' ? 1 : this.sourceRate,
      preservePitch: this.preservePitch,
      rack: this.rack.getRack(),
    };
  }

  /**
   * Construct with progressively relaxed options (see {@link relaxContextOptions}).
   * A dropped numeric hint updates the policy; a dropped rate is remembered so
   * later tracks at that rate do not retry the failing constructor.
   */
  private constructContext(
    options: AudioContextOptionsWithSink
  ): { context: AudioContext; options: AudioContextOptionsWithSink } {
    return openAudioContext(options, (rejected, retry, err) => {
      console.warn('[AudioContextManager] AudioContext options rejected; retrying', {
        rejected,
        retry,
        err,
      });
      if (typeof rejected.latencyHint === 'number' && retry.latencyHint !== rejected.latencyHint) {
        this.policy.latencyHint = retry.latencyHint ?? 'interactive';
      }
      if (rejected.renderSizeHint !== undefined && retry.renderSizeHint === undefined) {
        this.renderSizeHintRejected = true;
      }
      if (rejected.sampleRate !== undefined && retry.sampleRate === undefined) {
        this.rejectedSampleRates.add(rejected.sampleRate);
      }
    });
  }

  private currentContextSinkId(ctx: SinkAudioContext): string {
    return typeof ctx.sinkId === 'string' ? ctx.sinkId : '';
  }

  private async recreateGraph(sampleRate: number | undefined): Promise<AudioContext> {
    const previous = this.context;
    this.graph?.disconnect();
    this.rack.detached();
    this.graph = null;
    this.context = null;

    const next = this.buildGraph(sampleRate);
    this.graphGeneration += 1;
    if (!this.isPlaybackActive()) this.setPlaybackActive(false); // re-arm the idle suspend for the new context
    if (previous && previous.state !== 'closed') {
      try {
        await previous.close();
      } catch {
        /* already closed */
      }
    }
    this.notifyGraphListeners();
    this.rack.notify();
    return next;
  }

  private notifyGraphListeners(): void {
    for (const listener of this.graphListeners) {
      try {
        listener();
      } catch (err) {
        console.warn('[AudioContextManager] graph listener threw', err);
      }
    }
  }
}

function isSilentSink(sinkId: unknown): boolean {
  return typeof sinkId === 'object' && sinkId !== null && (sinkId as { type?: unknown }).type === 'none';
}

export const sharedAudioContextManager = new AudioContextManager();
