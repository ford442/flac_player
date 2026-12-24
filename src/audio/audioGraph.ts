// The nodes of one AudioContext, for AudioContextManager: the input fan-in, the speaker
// DSP (the `dsp-chain` worklet once it loads, else the Web Audio fallback chain) and the
// analyser. A new context gets a new AudioGraph; the settings live in the manager.

import { EQChain } from './EQChain';
import {
  DSP_MAX_CHANNELS,
  DspChainNode,
  isDspWasmDisabledByUrl,
  isDspWasmSupported,
  type DspChainSettings,
} from './DspChainNode';
import { applyAnalyserPolicy } from './analyserPolicy';
import { LimiterNode } from './LimiterNode';
import { destinationChannelCount } from './sampleRatePolicy';

/** Longest ensureForTrack waits for the DSP worklet before playing through the fallback. */
const DSP_ATTACH_WAIT_MS = 1500;

/** Graph width for the DSP worklet: the destination's channel count, 2..DSP_MAX_CHANNELS. */
export function dspChannelCount(ctx: AudioContext, trackChannels: number | undefined): number {
  const count = destinationChannelCount(trackChannels, ctx.destination.maxChannelCount) ?? 2;
  return Math.max(2, Math.min(DSP_MAX_CHANNELS, count));
}

export interface AudioGraphHost {
  /** The stored speaker settings, read again whenever a node needs them. */
  settings(): DspChainSettings;
  trackChannels(): number | undefined;
  /** False once another graph replaced this one. */
  isLive(graph: AudioGraph): boolean;
  /** The worklet started or finished loading (rack status may differ). */
  dspStatusChanged(): void;
  /** The worklet was built; its output tap can be published. */
  dspCreated(dsp: DspChainNode): void;
  /** The input now runs through it. */
  dspAttached(dsp: DspChainNode): void;
}

export class AudioGraph {
  /** Unity fan-in for backend sources; routed to the DSP worklet or the fallback chain. */
  readonly inputGain: GainNode;
  readonly analyser: AnalyserNode;
  /** The `dsp-chain` worklet, once it carries the signal. */
  dsp: DspChainNode | null = null;
  /** attach() is loading the module: pitch hold is not known to be missing yet. */
  dspPending = false;
  /** Why the last attempt to load the dsp-chain worklet failed (rack status reason). */
  dspError: string | null = null;
  /** Fallback chain: ReplayGain (with pre-amp) -> EQ -> limiter -> master volume. */
  private readonly replayGain: GainNode;
  private readonly eqChain: EQChain;
  private readonly limiter: LimiterNode;
  private readonly masterGain: GainNode;
  private dspAttach: Promise<void> = Promise.resolve();

  constructor(private readonly context: AudioContext, private readonly host: AudioGraphHost) {
    this.replayGain = context.createGain();
    this.eqChain = new EQChain(context);
    this.limiter = new LimiterNode(context);
    this.masterGain = context.createGain();
    this.analyser = context.createAnalyser();
    applyAnalyserPolicy(this.analyser);
    this.inputGain = context.createGain();

    // Fallback order matches dsp_chain.h: ReplayGain -> EQ -> limiter -> volume.
    this.inputGain.connect(this.replayGain);
    this.replayGain.connect(this.eqChain.input);
    this.eqChain.output.connect(this.limiter.input);
    this.limiter.output.connect(this.masterGain);
    this.masterGain.connect(this.analyser);
    this.analyser.connect(context.destination);

    const settings = host.settings();
    this.masterGain.gain.value = settings.volume;
    this.replayGain.gain.value = settings.replayGainLinear;
    this.limiter.setEnabled(settings.limiter);
    this.eqChain.setAllGains(settings.eqGains);
  }

  setVolume(volume: number): void {
    this.masterGain.gain.value = volume;
    this.dsp?.setVolume(volume);
  }

  setReplayGain(linear: number, limiter: boolean): void {
    this.replayGain.gain.value = linear;
    this.dsp?.setReplayGain(linear, limiter);
  }

  setLimiter(enabled: boolean, replayGainLinear: number): void {
    this.limiter.setEnabled(enabled);
    this.dsp?.setReplayGain(replayGainLinear, enabled);
  }

  setEQGains(gains: number[]): void {
    this.eqChain.setAllGains(gains);
    this.dsp?.setEQGains(gains);
  }

  /** Match destination channels to the track (≥ stereo, ≤ device max). */
  applyDestinationChannels(): void {
    const destination = this.context.destination;
    const count = destinationChannelCount(this.host.trackChannels(), destination.maxChannelCount);
    if (count !== undefined) this.limiter.setChannelCount(count);
    if (count !== undefined && destination.channelCount !== count) {
      try {
        destination.channelCount = count;
        destination.channelCountMode = 'explicit';
        destination.channelInterpretation = 'speakers';
      } catch (err) {
        console.warn('[AudioContextManager] destination.channelCount rejected', { count, err });
      }
    }
    // An attached DSP worklet has a fixed width; rebuild it when the track's differs.
    if (this.dsp && this.dsp.channels !== this.width()) this.attach();
  }

  /** Load the `dsp-chain` worklet and move the input onto it. */
  attach(): void {
    this.dspAttach = this.attachDspChain();
  }

  /** The latest attach, or a timeout: playback does not wait long for the worklet. */
  async waitForDsp(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.dspAttach,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, DSP_ATTACH_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  /** Before the context closes. */
  disconnect(): void {
    this.replayGain.disconnect();
    this.eqChain.disconnect();
    this.limiter.disconnect();
    this.dsp?.disconnect();
    this.dsp = null;
  }

  private width(): number {
    return dspChannelCount(this.context, this.host.trackChannels());
  }

  /** Never rejects: on failure the BiquadFilterNode / compressor graph stays. */
  private async attachDspChain(): Promise<void> {
    const ctx = this.context;
    if (isDspWasmDisabledByUrl() || !isDspWasmSupported(ctx)) return;
    const channels = this.width();
    let dsp: DspChainNode;
    this.dspPending = true;
    this.host.dspStatusChanged();
    try {
      dsp = await DspChainNode.create(ctx, channels, this.host.settings());
      this.dspError = null;
    } catch (err) {
      console.warn('[AudioContextManager] DSP WASM unavailable; using Web Audio EQ / ReplayGain (speed is varispeed)', err);
      this.dspError = err instanceof Error ? err.message : String(err);
      return;
    } finally {
      this.dspPending = false;
      this.host.dspStatusChanged();
    }
    if (!this.host.isLive(this)) {
      dsp.disconnect();
      return;
    }
    const previous = this.dsp;
    this.dsp = dsp;
    this.host.dspCreated(dsp);
    // Settings may have changed while the module loaded; resend (cheap, idempotent).
    const settings = this.host.settings();
    dsp.setReplayGain(settings.replayGainLinear, settings.limiter);
    dsp.setVolume(settings.volume);
    dsp.setEQGains(settings.eqGains);
    dsp.setPlaybackRate(settings.playbackRate, settings.preservePitch);
    if (settings.rack) dsp.setRack(settings.rack);
    dsp.node.connect(this.analyser);
    this.inputGain.disconnect();
    this.inputGain.connect(dsp.node);
    previous?.disconnect();
    this.host.dspAttached(dsp);
    // The track's channel count changed while loading; rebuild at the new width.
    if (dsp.channels !== this.width()) this.attach();
  }
}
