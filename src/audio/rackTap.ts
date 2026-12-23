// The taps on the dsp-chain worklet, for AudioContextManager: the DSP rack's settings and
// impulse response (kept across graph rebuilds and worklet swaps), its status, and the
// analysis ring the worklet writes.

import { isDspWasmDisabledByUrl, isDspWasmSupported, type DspChainNode } from './DspChainNode';
import { setAnalysisTap } from './analysisRing';
import type { DspRackIr, DspRackWire } from './worklets/dspChainMessages';

/** An impulse response prepared for one context rate (src/audio/rack/rackController.ts). */
export interface RackIrAtRate extends DspRackIr {
  sampleRate: number;
}

/**
 * Where the rack (src/engine/dsp_graph.h, in the dsp-chain worklet) stands, for Settings and
 * the rack controller. `ready`: the worklet runs it. `pending`: no graph yet, or the module
 * is loading; settings are kept and applied when it attaches. `unavailable`: the Web Audio
 * fallback plays (it has no rack) and `reason` says why.
 */
export interface RackStatus {
  state: 'ready' | 'pending' | 'unavailable';
  reason: string | null;
  /** Context rate the rack runs at (null before a graph exists). */
  sampleRate: number | null;
  /** The worklet's channel count. */
  channels: number;
  /** IR taps per channel the convolver holds (0 unless ready). */
  maxIrFrames: number;
  /** Id of the impulse response the worklet holds, or null. */
  irLoaded: string | null;
  /** '' = system default output; the per-device preset memory is keyed by it. */
  sinkId: string;
}

/** The live graph, as the rack reads it. */
export interface RackHost {
  context(): AudioContext | null;
  dsp(): DspChainNode | null;
  dspPending(): boolean;
  dspError(): string | null;
  /** The worklet width a graph on `ctx` would get. */
  channels(ctx: AudioContext): number;
  sinkId(): string;
}

export class RackTap {
  private wire: DspRackWire | null = null;
  private ir: RackIrAtRate | null = null;
  private irLoaded: string | null = null;
  private readonly listeners = new Set<() => void>();
  private status: RackStatus | null = null;

  constructor(private readonly host: RackHost) {}

  /** The dsp-chain worklet writes its output here; readers find it through analysisRing.ts. */
  publishAnalysis(dsp: DspChainNode | null): void {
    setAnalysisTap('dsp-chain', dsp?.analysisRing ?? null);
  }

  /** A new worklet carries the signal. It starts without an impulse response. */
  attached(dsp: DspChainNode): void {
    this.irLoaded = null;
    this.notify();
    void this.sendIr(dsp);
  }

  /** The graph is being torn down. */
  detached(): void {
    this.irLoaded = null;
    this.publishAnalysis(null);
  }

  setRack(wire: DspRackWire | null): void {
    this.wire = wire;
    if (wire) this.host.dsp()?.setRack(wire);
    this.notify();
  }

  getRack(): DspRackWire | null {
    return this.wire;
  }

  async setIr(ir: RackIrAtRate | null): Promise<boolean> {
    this.ir = ir;
    if (!ir) {
      this.irLoaded = null;
      this.notify();
      return true;
    }
    return this.sendIr(this.host.dsp());
  }

  private async sendIr(dsp: DspChainNode | null): Promise<boolean> {
    const ir = this.ir;
    const ctx = this.host.context();
    if (!dsp || !ir || !ctx || ir.sampleRate !== ctx.sampleRate) return false;
    const loaded = await dsp.loadRackIr(ir);
    if (this.host.dsp() === dsp && this.ir === ir) {
      this.irLoaded = loaded ? ir.id : null;
      this.notify();
    }
    return loaded;
  }

  /** Seconds the rack delays the output: the convolver's block while it runs (0 otherwise). */
  latency(): number {
    const wire = this.wire;
    const dsp = this.host.dsp();
    if (!dsp || !wire || wire.ab || !wire.enabled[2] || this.irLoaded === null) return 0;
    return dsp.rackConvolverLatency;
  }

  /** Where the rack stands (stable object between changes, for useSyncExternalStore). */
  getStatus(): RackStatus {
    const ctx = this.host.context();
    const dsp = this.host.dsp();
    let state: RackStatus['state'];
    let reason: string | null = null;
    if (isDspWasmDisabledByUrl()) {
      state = 'unavailable';
      reason = 'The DSP rack runs in the WebAssembly chain, which ?dsp=webaudio turns off (the Web Audio fallback has no rack).';
    } else if (ctx && !isDspWasmSupported(ctx)) {
      state = 'unavailable';
      reason = 'This browser has no AudioWorklet or WebAssembly, so the WebAssembly DSP chain (and the rack in it) cannot run.';
    } else if (dsp && dsp.rack) {
      state = 'ready';
    } else if (dsp) {
      state = 'unavailable';
      reason = 'The loaded dsp-chain.wasm has no rack (an outdated cached copy?); reload the page.';
    } else if (this.host.dspPending() || !ctx) {
      state = 'pending';
    } else {
      state = 'unavailable';
      const error = this.host.dspError();
      reason = `The WebAssembly DSP chain failed to load${error ? ` (${error})` : ''}; the Web Audio fallback plays without the rack.`;
    }
    const next: RackStatus = {
      state,
      reason,
      sampleRate: ctx ? ctx.sampleRate : null,
      channels: dsp?.channels ?? (ctx ? this.host.channels(ctx) : 2),
      maxIrFrames: state === 'ready' ? dsp?.rack?.maxIrFrames ?? 0 : 0,
      irLoaded: state === 'ready' ? this.irLoaded : null,
      sinkId: this.host.sinkId(),
    };
    const prev = this.status;
    if (prev && (Object.keys(next) as (keyof RackStatus)[]).every((k) => prev[k] === next[k])) return prev;
    this.status = next;
    return next;
  }

  /** Rack status changes (attach / detach, IR loaded, output device). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.warn('[AudioContextManager] rack listener failed', err);
      }
    }
  }
}
