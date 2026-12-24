// AudioWorkletProcessor of the buffered engine (#294): two deck rings in, the
// two-deck mixer (src/engine/engine_mixer.h, compiled into public/dsp-chain.wasm)
// in the middle, W channels out to the shared graph (AudioContextManager input →
// dsp-chain worklet → analyser → speakers).
//
// Per render slice (≤ mixer_max_render frames): sync each deck's ring (a new
// epoch = a seek or a new track: reset that deck, restart it when it plays), top
// the deck windows up from the rings, report what is left, render, deinterleave,
// turn the mixer's events into messages. The rings are filled by the engine
// worker (SharedArrayBuffer, or chunks over a MessagePort without isolation), so
// nothing on the main thread is in this path: a blocked page does not starve it.
//
// Bundled as its own worklet entry (webpack `module.parser.javascript.worker`;
// Vite serves it directly), so it imports the shared ring and message modules.
import {
  ENGINE_PROCESSOR_NAME,
  type EngineProcessorOptions,
  type MainToProcessor,
  type ProcessorToMain,
  type WorkerToProcessor,
} from '../engine/engineProtocol';
import type { BeatSyncPlan } from '../engine/beatSync';
import { PortRingReader, SharedRingReader, type RingReader } from '../engine/engineRing';
import {
  MIX_EV_BEAT_FADE,
  MIX_EV_BOUNDARY,
  MIX_EV_CROSSFADE,
  MIX_EV_ENDED,
  MIX_EV_RELEASED,
  MIX_EV_STARTED,
  MIX_EV_UNDERRUN,
  instantiateEngineWasm,
  type EngineWasmExports,
} from '../engine/engineWasm';

/** Position reports per second of rendered audio (the engine's clock extrapolates between). */
const POSITION_REPORTS_PER_SECOND = 20;
/** Diagnostics tap: frames per posted block. */
const TAP_BLOCK_FRAMES = 2048;

interface DeckSlot {
  gen: number;
  channels: number;
  reader: RingReader | null;
  /** The ring published its first epoch (the deck has an origin). */
  live: boolean;
}

interface DeckRef {
  deck: number;
  gen: number;
}

interface QueuedRef extends DeckRef {
  fadeFrames: number;
  /** A new plan is a new object (it arrived in a new message). */
  beats: BeatSyncPlan | null;
}

const TRANSITION_KINDS = {
  [MIX_EV_BOUNDARY]: 'gapless',
  [MIX_EV_CROSSFADE]: 'crossfade',
  [MIX_EV_BEAT_FADE]: 'beat-sync',
} as const;

function sameRef(a: DeckRef | null, b: DeckRef | null): boolean {
  return a === b || (!!a && !!b && a.deck === b.deck && a.gen === b.gen);
}

class EngineProcessor extends AudioWorkletProcessor {
  private wasm: EngineWasmExports | null = null;
  private heap: Float32Array = new Float32Array(0);
  private events: Int32Array = new Int32Array(0);
  private readonly width: number;
  private maxRender = 128;
  private readonly decks: DeckSlot[] = [
    { gen: -1, channels: 2, reader: null, live: false },
    { gen: -1, channels: 2, reader: null, live: false },
  ];
  private workerPort: MessagePort | null = null;
  /** What the main thread asked for. */
  private want: DeckRef | null = null;
  private wantNext: QueuedRef | null = null;
  /** What the mixer is doing. */
  private current: DeckRef | null = null;
  private queued: QueuedRef | null = null;
  /** The deck fading out under `current`. */
  private fading: DeckRef | null = null;
  private playing = false;
  private framesSinceReport = 0;
  private readonly reportEvery: number;
  private lastUnderruns = 0;
  private tap: Float32Array | null = null;
  private tapFill = 0;

  constructor(options: AudioWorkletNodeOptions) {
    super(options);
    const opts = options.processorOptions as EngineProcessorOptions;
    this.width = Math.max(1, Math.min(8, opts.channels | 0));
    this.reportEvery = Math.round(sampleRate / POSITION_REPORTS_PER_SECOND);
    this.port.onmessage = (e: MessageEvent<MainToProcessor>) => this.onMain(e.data);
    try {
      const wasm = instantiateEngineWasm(opts.wasm);
      wasm.mixer_configure(this.width, sampleRate, Math.max(1, opts.primeFrames | 0));
      this.wasm = wasm;
      this.heap = new Float32Array(wasm.memory.buffer);
      this.events = new Int32Array(wasm.memory.buffer);
      this.maxRender = Math.max(1, wasm.mixer_max_render());
      this.post({ type: 'ready' });
    } catch (err) {
      this.post({ type: 'failed', message: err instanceof Error ? err.message : String(err) });
    }
  }

  private post(msg: ProcessorToMain, transfer: Transferable[] = []): void {
    this.port.postMessage(msg, transfer);
  }

  private onMain(msg: MainToProcessor): void {
    switch (msg.type) {
      case 'worker-port':
        this.workerPort = msg.port;
        this.workerPort.onmessage = (e: MessageEvent<WorkerToProcessor>) => this.onWorker(e.data);
        break;
      case 'start':
        this.want = { deck: msg.deck, gen: msg.gen };
        if (this.wantNext && this.wantNext.deck === msg.deck) this.wantNext = null;
        break;
      case 'queue':
        this.wantNext = { deck: msg.deck, gen: msg.gen, fadeFrames: Math.max(0, msg.fadeFrames | 0), beats: msg.beats };
        break;
      case 'unqueue':
        this.wantNext = null;
        break;
      case 'stop':
        this.want = null;
        this.wantNext = null;
        break;
      case 'playing':
        this.playing = msg.playing;
        this.framesSinceReport = this.reportEvery; // the main thread's clock stops / starts here
        break;
      case 'rate':
        this.wasm?.mixer_set_rate(msg.rate);
        break;
      case 'tap':
        this.tap = msg.enabled ? new Float32Array(TAP_BLOCK_FRAMES * this.width) : null;
        this.tapFill = 0;
        break;
      default:
        return msg satisfies never;
    }
    this.reconcile();
  }

  private onWorker(msg: WorkerToProcessor): void {
    switch (msg.type) {
      case 'attach': {
        const slot = this.decks[msg.deck];
        if (!slot) return;
        // A new track in this deck: whatever the mixer held there is gone.
        if (this.current?.deck === msg.deck && this.current.gen !== msg.gen) {
          this.wasm?.mixer_stop();
          this.current = null;
          this.queued = null;
        }
        if (this.queued?.deck === msg.deck && this.queued.gen !== msg.gen) {
          this.wasm?.mixer_unqueue();
          this.queued = null;
        }
        slot.gen = msg.gen;
        slot.channels = Math.max(1, Math.min(8, msg.channels | 0));
        slot.live = false;
        slot.reader = msg.sab
          ? new SharedRingReader(msg.sab)
          : new PortRingReader(msg.deck, msg.gen, slot.channels, (reply) => this.workerPort?.postMessage(reply));
        this.wasm?.mixer_deck_reset(msg.deck, slot.channels, 0);
        break;
      }
      case 'ring-chunk':
      case 'ring-epoch':
      case 'ring-end': {
        const slot = this.decks[msg.deck];
        if (slot?.reader instanceof PortRingReader && slot.gen === msg.gen) slot.reader.onMessage(msg);
        break;
      }
      default:
        return msg satisfies never;
    }
  }

  /** A cut (seek, load, stop) drops the deck that was fading out without a mixer event: say so. */
  private dropFading(): void {
    const gone = this.fading;
    this.fading = null;
    if (gone) this.post({ type: 'released', ...gone });
  }

  /** Bring the mixer to what the main thread asked for, as far as the rings allow. */
  private reconcile(): void {
    const wasm = this.wasm;
    if (!wasm) return;
    if (!this.want) {
      if (this.current || this.queued) {
        wasm.mixer_stop();
        this.current = null;
        this.queued = null;
        this.dropFading();
      }
      return;
    }
    if (!sameRef(this.want, this.current)) {
      const slot = this.decks[this.want.deck]!;
      if (slot.gen === this.want.gen && slot.live) {
        wasm.mixer_start(this.want.deck);
        this.current = { ...this.want };
        this.queued = null;
        this.dropFading();
        this.framesSinceReport = this.reportEvery; // report the new position at once
      }
    }
    const next = this.wantNext;
    if (!next) {
      if (this.queued) {
        wasm.mixer_unqueue();
        this.queued = null;
      }
    } else if (this.current && (!sameRef(next, this.queued)
      || next.fadeFrames !== this.queued?.fadeFrames || next.beats !== this.queued.beats)) {
      const slot = this.decks[next.deck]!;
      if (slot.gen === next.gen && slot.live && next.deck !== this.current.deck) {
        const plan = next.beats;
        if (plan) {
          wasm.mixer_queue_beats(
            next.deck, next.fadeFrames, plan.startAt, plan.barFrames, plan.lastStartAt, plan.fadeFrames, plan.glideFrames, plan.rate,
          );
        } else {
          wasm.mixer_queue(next.deck, next.fadeFrames);
        }
        this.queued = { ...next };
      }
    }
  }

  /** Sync both rings, top up the deck windows, report what is left. */
  private feed(): void {
    const wasm = this.wasm!;
    for (let d = 0; d < 2; d++) {
      const slot = this.decks[d]!;
      const reader = slot.reader;
      if (!reader) continue;
      const sync = reader.sync();
      if (sync.epochChanged) {
        slot.live = true;
        wasm.mixer_deck_reset(d, slot.channels, sync.origin);
        // A seek on the playing deck restarts the stream there.
        if (this.current?.deck === d && this.current.gen === slot.gen) {
          wasm.mixer_start(d);
          this.queued = null;
          this.dropFading();
          this.framesSinceReport = this.reportEvery;
        }
        this.reconcile();
      }
      let left = sync.available;
      const space = wasm.mixer_window_space(d);
      const take = Math.min(space, left);
      if (take > 0) {
        const got = reader.read(this.heap, wasm.mixer_window_ptr(d) >> 2, take);
        wasm.mixer_window_commit(d, got);
        left -= got;
      }
      wasm.mixer_deck_status(d, left, sync.ended ? 1 : 0);
    }
  }

  private handleEvents(count: number): void {
    const wasm = this.wasm!;
    if (count <= 0) return;
    const base = wasm.mixer_events_ptr() >> 2;
    const ev = this.events;
    for (let i = 0; i < count; i++) {
      const type = ev[base + i * 4]!;
      const deck = ev[base + i * 4 + 1]!;
      const gen = this.decks[deck]?.gen ?? -1;
      switch (type) {
        case MIX_EV_STARTED:
          this.post({ type: 'started', deck, gen });
          break;
        case MIX_EV_BOUNDARY:
        case MIX_EV_CROSSFADE:
        case MIX_EV_BEAT_FADE:
          this.fading = type === MIX_EV_BOUNDARY ? null : this.current;
          this.current = { deck, gen };
          this.queued = null;
          this.want = { deck, gen };
          this.wantNext = null;
          this.post({ type: 'transition', deck, gen, kind: TRANSITION_KINDS[type] });
          this.framesSinceReport = this.reportEvery;
          break;
        case MIX_EV_RELEASED:
          if (this.fading?.deck === deck) this.fading = null;
          this.post({ type: 'released', deck, gen });
          break;
        case MIX_EV_ENDED:
          this.post({ type: 'ended', deck, gen, epoch: this.decks[deck]?.reader?.epoch ?? 0 });
          break;
        case MIX_EV_UNDERRUN:
          break; // summed below
      }
    }
    wasm.mixer_clear_events();
  }

  private reportPosition(frames: number, force: boolean): void {
    const wasm = this.wasm!;
    this.framesSinceReport += frames;
    if (!force && this.framesSinceReport < this.reportEvery) return;
    this.framesSinceReport = 0;
    const deck = wasm.mixer_play_deck();
    const slot = this.decks[deck];
    if (!slot) return;
    this.post({
      type: 'pos',
      deck,
      gen: slot.gen,
      epoch: slot.reader?.epoch ?? 0,
      position: wasm.mixer_position() / sampleRate,
      contextTime: currentTime + frames / sampleRate,
      started: wasm.mixer_started() === 1,
    });
  }

  private writeTap(out: Float32Array[], frames: number): void {
    const tap = this.tap;
    if (!tap) return;
    const w = this.width;
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < w; c++) tap[this.tapFill * w + c] = out[c]?.[i] ?? 0;
      if (++this.tapFill === TAP_BLOCK_FRAMES) this.flushTap();
    }
  }

  /** Post what the tap holds: a full block, or the rest once playback stops. */
  private flushTap(): void {
    if (!this.tap || this.tapFill === 0) return;
    const block = this.tap.slice(0, this.tapFill * this.width);
    this.post({ type: 'tap', pcm: block, channels: this.width }, [block.buffer]);
    this.tapFill = 0;
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const frames = out[0]!.length;
    const wasm = this.wasm;
    if (!wasm) {
      for (const ch of out) ch.fill(0);
      return true;
    }
    this.feed();
    this.reconcile();
    if (!this.playing || !this.current) {
      for (const ch of out) ch.fill(0);
      this.flushTap();
      if (this.current) this.reportPosition(0, false);
      return true;
    }
    const w = this.width;
    const outBase = wasm.mixer_out_ptr() >> 2;
    let done = 0;
    while (done < frames) {
      const n = Math.min(this.maxRender, frames - done);
      if (done > 0) this.feed();
      const count = wasm.mixer_render(n);
      const heap = this.heap;
      for (let c = 0; c < out.length; c++) {
        const dst = out[c]!;
        if (c >= w) {
          dst.fill(0, done, done + n);
          continue;
        }
        for (let i = 0; i < n; i++) dst[done + i] = heap[outBase + i * w + c]!;
      }
      this.handleEvents(count);
      done += n;
    }
    const underruns = wasm.mixer_underruns();
    if (underruns !== this.lastUnderruns) {
      this.lastUnderruns = underruns;
      this.post({ type: 'underrun', count: underruns, frames: wasm.mixer_underrun_frames() });
    }
    this.writeTap(out, frames);
    this.reportPosition(frames, false);
    return true;
  }
}

registerProcessor(ENGINE_PROCESSOR_NAME, EngineProcessor);
