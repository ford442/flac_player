// Audio player using AudioWorkletNode (flac-processor) for buffered and hi-fi
// streaming playback. AudioWorklet is required (there is no ScriptProcessor
// fallback). Under COOP/COEP hi-fi PCM and the projectM tap travel through
// SharedArrayBuffer rings; port messages carry control only. The shared
// AudioContext is never suspended here: pause is a message to the processor.
import { decodeAudio } from '../../audioDecoder';
import { AudioContextManager, isAudioContextSinkSupported, sharedAudioContextManager } from '../../AudioContextManager';
import { ensureContextForBlob, ensureContextForBuffer, ensureContextForUrl } from '../../ensureContextForSource';
import { createStreamResampler, resampleInterleaved, type StreamResampler } from '../../resampler';
import { HifiStreamSession, isFlacBlob, type HifiTrackSource } from '../../hifiStreamPipeline';
import { getOrFetchTrack } from '../../../storage/trackCache';
import { isAbortError, throwIfAborted } from '../../../utils/abort';
import type { PlaybackPathInfo } from '../../../utils/playbackPath';
import { debug } from '../../../utils/debug';
import { describePlaybackPath } from '../../../utils/playbackPath';
import type { AudioBackendCapabilities, AudioPlaybackState, BackendLoadOptions, BlobLoadOptions, DecodedPcmView, UrlLoadOptions } from '../../../types/audio';
import {
  DEFAULT_CROSSFADE_MS,
  DEFAULT_GAPLESS_MODE,
  isGaplessActive,
  type GaplessSettings,
  type PreloadNextOptions,
} from '../../../types/gapless';
import { BaseAudioBackend } from '../BaseAudioBackend';
import {
  FLAC_PROCESSOR_NAME,
  clampPlaybackRate,
  type FlacProcessorInbound,
  type FlacProcessorOptions,
  type FlacProcessorOutbound,
} from '../../worklets/flacProcessorMessages';
import { createPlayRing, sharedPlayRingSupported } from '../../worklets/playRingSAB';
import { HifiStreamFeeder } from './hifiStreamFeeder';
import { PcmTapReader } from './pcmTapReader';

/**
 * Load the processor module. Keep the literal `context.audioWorklet.addModule(new URL(…))`
 * shape: webpack bundles it as a worklet entry (`module.parser.javascript.worker` in
 * webpack.config.js), so the processor can import shared TypeScript; Vite serves it directly.
 */
function addFlacProcessorModule(context: BaseAudioContext): Promise<void> {
  return context.audioWorklet.addModule(new URL('../../worklets/flacProcessor.ts', import.meta.url));
}

const STREAM_RING_SECONDS = 30;

export interface WorkletAudioPlayerOptions {
  /**
   * Use SharedArrayBuffer rings for hi-fi PCM and the projectM tap. Defaults to
   * true when the page is cross-origin isolated; false forces the `chunk` /
   * `projectm-pcm` message fallback.
   */
  sharedRing?: boolean;
}

export class WorkletAudioPlayer extends BaseAudioBackend {
  private audioContext: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private gainNode: GainNode | null = null;
  private audioBuffer: Float32Array | null = null;
  private channels: number = 0;
  private sampleRate: number = 0;
  private fileSampleRate: number = 0;
  private streamResampler: StreamResampler | null = null;
  private isPlaying: boolean = false;
  private isStreaming: boolean = false;
  private duration: number = 0;
  private currentTime: number = 0;
  private playbackRate: number = 1.0;
  private preservePitch = true;
  private reportsSourceRate = true;
  /** addModule failed (or AudioWorklet is missing): every load throws. */
  private workletUnavailable = false;
  private readonly sharedRing: boolean;
  private tapReader: PcmTapReader | null = null;
  private streamFeeder: HifiStreamFeeder | null = null;
  private onPCMBlock?: (buffer: Float32Array, channels: number, sampleRate: number) => void;
  private playbackPath: PlaybackPathInfo | null = null;
  private session: HifiStreamSession | null = null;
  /** Bumped on every stream seek; stale `position` messages are ignored. */
  private streamEpoch = 0;
  /** Durations of spliced tracks, in ring order, until their segmentEnded arrives. */
  private splicedDurations: Array<number | null> = [];
  /** The processor reported `ended`: play() restarts the stream from 0. */
  private streamFinished = false;
  /** Latest preloadNext() request, forwarded to the hi-fi session once it exists. */
  private nextSource: HifiTrackSource | null = null;
  private lastPreloadRequest: HifiTrackSource | null = null;
  private gaplessSettings: GaplessSettings = {
    mode: DEFAULT_GAPLESS_MODE,
    crossfadeMs: DEFAULT_CROSSFADE_MS,
  };
  private prebufferingNext = false;
  private preloadAbort: AbortController | null = null;
  private pendingNextBuffer: Float32Array | null = null;
  private pendingNextChannels = 0;
  private pendingNextDuration = 0;
  private pendingNextSampleRate = 0;
  private readonly unsubscribeGraph: () => void;

  constructor(
    private contextManager: AudioContextManager = sharedAudioContextManager,
    options: WorkletAudioPlayerOptions = {}
  ) {
    super();
    this.sharedRing = options.sharedRing ?? sharedPlayRingSupported();
    this.unsubscribeGraph = contextManager.subscribeGraphRecreated(() => {
      this.stopNode();
      this.gainNode = null;
      this.audioContext = null;
    });
  }

  private post(msg: FlacProcessorInbound, transfer?: Transferable[]): void {
    if (!this.workletNode) return;
    const port = this.workletNode.port;
    if (transfer) port.postMessage(msg, transfer);
    else port.postMessage(msg);
  }

  /** New processor node wired to the gain stage, with the current rate and tap state. */
  private createFlacNode(ctx: AudioContext, options: FlacProcessorOptions): AudioWorkletNode {
    this.tapReader = this.sharedRing ? new PcmTapReader(options.channels) : null;
    const node = new AudioWorkletNode(ctx, FLAC_PROCESSOR_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [options.channels],
      processorOptions: { ...options, tapRing: this.tapReader?.buffer },
    });
    this.workletNode = node;
    node.connect(this.gainNode!);
    this.attachWorkletPort(node);
    this.post({ type: 'setPlaybackRate', rate: this.playbackRate });
    this.post({ type: 'setTap', enabled: Boolean(this.onPCMBlock) });
    return node;
  }

  private get workletSupported(): boolean {
    return !this.workletUnavailable && typeof AudioWorkletNode !== 'undefined';
  }

  getCapabilities(): AudioBackendCapabilities {
    return {
      playable: this.workletSupported,
      // Hi-fi streams restart the decoder at the target frame (hifiStreamPipeline.ts).
      seek: true,
      // Varispeed in the processor (tempo + pitch, like SDL); honest when AudioWorklet is missing.
      playbackRate: this.workletSupported,
      // The dsp-chain worklet transposes the varispeed output back (dsp_stretch.h).
      pitchHold: this.workletSupported && this.contextManager.pitchHoldAvailable(),
      // Hi-fi streams splice same-format successors into the ring; crossfade mode
      // is treated as gapless here (overlap stays native-streaming / web-audio).
      gapless: this.workletSupported,
      crossfade: false,
      sinkId: isAudioContextSinkSupported(),
    };
  }

  async initialize(): Promise<void> {
    /* AudioContext is created on first load at the track native rate. */
  }

  private async ensureWorkletGraph(sampleRate?: number, channels?: number): Promise<AudioContext> {
    if (!this.workletSupported) {
      this.workletUnavailable = true;
      this.notifyStateChange();
      throw new Error('The Worklet output needs AudioWorklet (a secure context). Switch to Streaming or Web Audio output.');
    }
    await this.contextManager.ensureForTrack({ sampleRate, channels });
    const ctx = this.contextManager.getContext();
    if (this.audioContext === ctx && this.gainNode) return ctx;

    if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') {
      this.workletUnavailable = true;
      this.notifyStateChange();
      throw new Error('The Worklet output needs AudioWorklet (a secure context). Switch to Streaming or Web Audio output.');
    }
    try {
      await addFlacProcessorModule(ctx);
    } catch (err) {
      this.workletUnavailable = true;
      this.notifyStateChange();
      throw new Error(`AudioWorklet processor failed to load: ${err instanceof Error ? err.message : String(err)}`);
    }

    this.audioContext = ctx;
    this.gainNode = ctx.createGain();
    this.contextManager.connectInput(this.gainNode);
    debug.log('AudioWorkletPlayer', `Using AudioWorklet (${this.sharedRing ? 'SharedArrayBuffer rings' : 'message transport'})`);
    return ctx;
  }

  /** No-op when chooseContextSampleRate matched the file rate. */
  private async pcmForContext(interleaved: Float32Array, channels: number, fileRate: number): Promise<Float32Array> {
    const contextRate = this.audioContext?.sampleRate ?? fileRate;
    if (!fileRate || contextRate === fileRate) return interleaved;
    return resampleInterleaved(interleaved, channels, fileRate, contextRate);
  }

  /**
   * Register a callback that receives interleaved PCM blocks (512 frames) of the
   * samples the processor sends to the output — audio-clock synchronized, for
   * projectM. Read from the shared tap ring when available (no PCM in messages).
   *
   * Pass `undefined` to unregister (the processor stops tapping).
   */
  setPCMCallback(
    callback: ((buffer: Float32Array, channels: number, sampleRate: number) => void) | undefined
  ): void {
    this.onPCMBlock = callback;
    this.post({ type: 'setTap', enabled: Boolean(callback) });
  }

  private setPrebuffering(active: boolean): void {
    if (this.prebufferingNext === active) return;
    this.prebufferingNext = active;
    this.notifyStateChange();
  }

  setGaplessSettings(settings: GaplessSettings): void {
    this.gaplessSettings = settings;
    if (!isGaplessActive(settings)) this.clearPreload();
  }

  setCrossfadeEnabled(enabled: boolean): void {
    this.setGaplessSettings({
      mode: enabled ? 'crossfade' : 'off',
      crossfadeMs: this.gaplessSettings.crossfadeMs,
    });
  }

  preloadNext(options: PreloadNextOptions | string): void {
    if (!isGaplessActive(this.gaplessSettings)) return;
    const { url, duration, blob, size, cache, signal } = typeof options === 'string'
      ? { url: options, duration: undefined, blob: undefined, size: undefined, cache: undefined, signal: undefined }
      : options;
    const source: HifiTrackSource = { url, expectedDuration: duration, blob, size, cache };
    this.lastPreloadRequest = source;
    if (this.playbackPath?.strategy === 'hifi-stream') {
      // Decode-ahead happens in the session once the current decode finishes.
      this.nextSource = source;
      this.session?.setNext(source, signal);
      return;
    }
    this.preloadAbort?.abort();
    const controller = new AbortController();
    this.preloadAbort = controller;
    signal?.addEventListener('abort', () => controller.abort(), { once: true });
    this.setPrebuffering(true);

    void (async () => {
      try {
        const arrayBuffer = blob ? await blob.arrayBuffer() : await (await getOrFetchTrack(url, controller.signal)).arrayBuffer();
        if (controller.signal.aborted) return;
        if (!this.audioContext) await this.ensureWorkletGraph();
        const decoded = await decodeAudio(arrayBuffer, this.audioContext!, undefined);
        if (controller.signal.aborted) return;

        this.pendingNextBuffer = decoded.interleavedBuffer;
        this.pendingNextChannels = decoded.channels;
        this.pendingNextDuration = decoded.duration;
        this.pendingNextSampleRate = decoded.sampleRate;
        this._sendQueuedBufferToWorklet();
      } catch (err) {
        if (!controller.signal.aborted) {
          console.warn('[AudioWorkletPlayer] preloadNext failed:', err);
        }
      } finally {
        if (!controller.signal.aborted) this.setPrebuffering(false);
      }
    })();
  }

  clearPreload(): void {
    this.preloadAbort?.abort();
    this.preloadAbort = null;
    this.pendingNextBuffer = null;
    this.pendingNextChannels = 0;
    this.pendingNextDuration = 0;
    this.pendingNextSampleRate = 0;
    this.setPrebuffering(false);
    this.nextSource = null;
    this.lastPreloadRequest = null;
    this.session?.setNext(null);
    this.post({ type: 'clearQueue' });
  }

  private _sendQueuedBufferToWorklet(): void {
    if (!this.pendingNextBuffer || !this.workletNode || this.isStreaming) {
      return;
    }
    this.post({
      type: 'queueBuffer',
      buffer: this.pendingNextBuffer,
      channels: this.pendingNextChannels,
    });
    // Keep a reference until segmentEnded swaps track metadata on the main thread.
  }

  private _handleSegmentEnded(): void {
    if (this.pendingNextBuffer) {
      this.audioBuffer = this.pendingNextBuffer;
      this.channels = this.pendingNextChannels;
      this.duration = this.pendingNextDuration;
      this.sampleRate = this.pendingNextSampleRate;
      this.fileSampleRate = this.pendingNextSampleRate;
      this.currentTime = 0;
      this.pendingNextBuffer = null;
      this.pendingNextChannels = 0;
      this.pendingNextDuration = 0;
      this.notifyStateChange();
      if (this.onEndedCallback) {
        try { this.onEndedCallback({ alreadyPlayingNext: true }); } catch (err) { console.warn('onEnded threw', err); }
      }
      return;
    }
    this.isPlaying = false;
    this.currentTime = 0;
    this.notifyStateChange();
    if (this.onEndedCallback) {
      try { this.onEndedCallback(); } catch (err) { console.warn('onEnded threw', err); }
    }
  }

  /** Streaming: the read head crossed a gapless splice. */
  private handleStreamSegmentEnded(): void {
    this.session?.crossBoundary();
    const duration = this.splicedDurations.shift();
    this.duration = duration ?? 0;
    this.currentTime = 0;
    this.notifyStateChange();
    if (this.onEndedCallback) {
      try { this.onEndedCallback({ alreadyPlayingNext: true }); } catch (err) { console.warn('onEnded threw', err); }
    }
  }

  private attachWorkletPort(node: AudioWorkletNode): void {
    node.port.onmessage = (e: MessageEvent<FlacProcessorOutbound>) => {
      if (e.data.type === 'ended') {
        if (this.isStreaming && e.data.epoch !== this.streamEpoch) return;
        this.isPlaying = false;
        if (this.isStreaming) {
          // Keep the node and session: seek (or play → restart) works after the end.
          this.streamFinished = true;
          this.currentTime = this.duration;
        } else {
          this.currentTime = 0;
        }
        this.notifyStateChange();
        if (this.onEndedCallback) {
          try { this.onEndedCallback(); } catch (err) { console.warn('onEnded threw', err); }
        }
      } else if (e.data.type === 'segmentEnded') {
        if (!this.isStreaming) this._handleSegmentEnded();
        else if (e.data.epoch === this.streamEpoch) this.handleStreamSegmentEnded();
      } else if (e.data.type === 'position') {
        if (this.isStreaming) {
          if (e.data.epoch !== this.streamEpoch) return;
          this.streamFeeder?.noteConsumed(e.data.consumed);
        }
        this.currentTime = e.data.position;
        // The UI only learns about playback progress through state callbacks.
        this.notifyStateChange();
      } else if (e.data.type === 'pcmTap') {
        const onBlock = this.onPCMBlock;
        const reader = this.tapReader;
        if (onBlock && reader && this.workletNode === node) {
          reader.drain((block) => onBlock(block, reader.channels, this.sampleRate));
        }
      } else if (e.data.type === 'projectm-pcm') {
        if (this.onPCMBlock) {
          this.onPCMBlock(e.data.buffer, e.data.channels, e.data.sampleRate);
        }
      }
    };
  }

  async loadAudio(arrayBuffer: ArrayBuffer, filename?: string, options: BackendLoadOptions = {}): Promise<void> {
    const { signal } = options;
    throwIfAborted(signal);
    if (!this.workletSupported) {
      this.workletUnavailable = true;
      throw new Error('The Worklet output needs AudioWorklet (a secure context). Switch to Streaming or Web Audio output.');
    }
    await ensureContextForBuffer(this.contextManager, arrayBuffer);
    throwIfAborted(signal);
    const audioContext = await this.ensureWorkletGraph();
    if (!audioContext) throw new Error('AudioWorklet context failed to initialize');
    throwIfAborted(signal);

    this.notifyStateChange();

    try {
      this.stop();
      this.clearPreload();

      const decodedData = await decodeAudio(arrayBuffer, audioContext, filename);
      // A newer load or stop() superseded this decode: leave its state alone.
      throwIfAborted(signal);
      await this.contextManager.ensureForTrack({
        sampleRate: decodedData.sampleRate,
        channels: decodedData.channels,
      });
      await this.ensureWorkletGraph(decodedData.sampleRate, decodedData.channels);
      throwIfAborted(signal);

      this.channels = decodedData.channels;
      this.fileSampleRate = decodedData.sampleRate;
      this.sampleRate = this.audioContext?.sampleRate ?? decodedData.sampleRate;
      this.duration = decodedData.duration;
      this.currentTime = 0;
      this.isStreaming = false;
      this.playbackPath = describePlaybackPath('buffered');

      this.audioBuffer = await this.pcmForContext(
        decodedData.interleavedBuffer,
        decodedData.channels,
        decodedData.sampleRate
      );

      debug.log('AudioWorkletPlayer:loaded', {
        channels: this.channels,
        sampleRate: this.sampleRate,
        duration: this.duration,
        samples: this.audioBuffer.length
      });

      this.notifyStateChange();
    } catch (error) {
      if (!isAbortError(error)) console.error('[AudioWorkletPlayer] Error loading audio:', error);
      throw error;
    }
  }

  loadFromArrayBuffer(arrayBuffer: ArrayBuffer, filename?: string, options?: BackendLoadOptions): Promise<void> {
    this.playbackPath = describePlaybackPath('buffered');
    return this.loadAudio(arrayBuffer, filename, options);
  }

  getPlaybackPath(): PlaybackPathInfo | null {
    return this.playbackPath;
  }

  /**
   * Stream-decode a remote FLAC URL via HTTP Range → WASM chunks → worklet ring buffer.
   * Memory stays bounded; no full-file ArrayBuffer is retained. Seek restarts the
   * decoder at the target frame; a queued same-format successor is spliced in gaplessly.
   */
  async loadFromURLStreaming(
    url: string,
    options: UrlLoadOptions & {
      cachedResponse?: Response;
      /** Tee the download into the offline cache while it plays (remote files only). */
      cache?: boolean;
      /** A local file (#284); `url` is then only its identity key. */
      blob?: Blob;
      onProgress?: (loaded: number, total: number | null) => void;
    } = {}
  ): Promise<void> {
    const { signal } = options;
    throwIfAborted(signal);
    if (!this.workletSupported) {
      this.workletUnavailable = true;
      throw new Error('The Worklet output needs AudioWorklet (a secure context). Switch to Streaming or Web Audio output.');
    }
    // Set before any await: a preloadNext() racing this load goes to the session.
    this.playbackPath = describePlaybackPath('hifi-stream');
    this.adoptPreloadForStream(url);
    if (options.blob) await ensureContextForBlob(this.contextManager, options.blob);
    else await ensureContextForUrl(this.contextManager, url, signal, options.size);
    throwIfAborted(signal);
    await this.ensureWorkletGraph();
    throwIfAborted(signal);

    this.cancelStream();
    this.stopNode();
    this.isPlaying = false;
    this.isStreaming = false;

    const session = new HifiStreamSession({
      onFormat: async ({ channels, sampleRate }) => {
        this.channels = channels;
        this.fileSampleRate = sampleRate;
        await this.startStreaming(channels, sampleRate);
        const audible = (await session.audibleDuration) ?? options.expectedDuration ?? 0;
        if (this.session === session) this.duration = audible;
      },
      pushPcm: async (pcm, runSignal) => {
        // Backpressure: hold the decoder while paused or while the ring is near full.
        await this.streamFeeder?.waitForSpace(pcm.length, runSignal);
        if (!runSignal.aborted && this.session === session) this.appendChunk(pcm);
      },
      onSplice: ({ duration }) => {
        // Same rate on both sides: the resampler keeps running across the join
        // (the marker lands within the filter latency, < 3 ms, of the true boundary).
        this.splicedDurations.push(duration);
        this.post({ type: 'markSegment', at: this.streamFeeder?.writePos });
      },
      onDecodeEnded: () => {
        this.drainResampler();
        this.endStreaming();
      },
      onError: (err) => console.error('[AudioWorkletPlayer] Stream error:', err),
    });
    this.session = session;
    session.setNext(this.nextSource);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Streaming playback did not start in time')), 30_000);
    });
    try {
      await Promise.race([
        session.load(
          {
            url,
            cachedResponse: options.cachedResponse,
            blob: options.blob,
            expectedDuration: options.expectedDuration,
            size: options.size,
            cache: options.cache,
          },
          { onProgress: (p) => options.onProgress?.(p.loaded, p.total), signal }
        ),
        timeout,
      ]);
    } catch (err) {
      // Superseded while loading: drop the half-started stream so nothing keeps downloading.
      if (isAbortError(err) && this.session === session) {
        this.cancelStream();
        this.stopNode();
        this.isPlaying = false;
        this.isStreaming = false;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Local file (#284): FLAC streams from the Blob through the hi-fi session; WAV decodes whole. */
  async loadFromBlob(blob: Blob, { key, name, expectedDuration, signal }: BlobLoadOptions): Promise<void> {
    if (await isFlacBlob(blob, name)) return this.loadFromURLStreaming(key, { blob, expectedDuration, signal });
    return this.loadFromArrayBuffer(await blob.arrayBuffer(), name, { signal });
  }

  /** A buffered preload requested before this stream load becomes the session's successor. */
  private adoptPreloadForStream(url: string): void {
    const request = this.lastPreloadRequest;
    if (this.preloadAbort) {
      this.preloadAbort.abort();
      this.preloadAbort = null;
      this.pendingNextBuffer = null;
      this.setPrebuffering(false);
      this.post({ type: 'clearQueue' });
    }
    if (!this.nextSource && request && request.url !== url && isGaplessActive(this.gaplessSettings)) {
      this.nextSource = request;
    }
    if (this.nextSource?.url === url) this.nextSource = null;
  }

  /** Bumped whenever a stream is torn down, so a `startStreaming` still awaiting can tell it was superseded. */
  private streamGen = 0;

  private cancelStream(): void {
    this.streamGen++;
    this.streamFeeder?.release();
    this.session?.cancel();
    this.session = null;
    this.splicedDurations = [];
    this.streamFinished = false;
    this.streamResampler?.destroy();
    this.streamResampler = null;
  }

  // ---------------------------------------------------------------------------
  // Streaming mode (Phase 2)
  // ---------------------------------------------------------------------------

  async startStreaming(channels: number, sampleRate: number): Promise<void> {
    // A load that is aborted while this awaits may be followed at once by the next load, which
    // builds its own node and feeder: a superseded start must not touch either.
    const gen = this.streamGen;
    await this.ensureWorkletGraph(sampleRate, channels);
    if (gen !== this.streamGen) return;

    // Tear down playback nodes only — do not abort an in-flight stream pipeline.
    this.stopNode();
    this.isPlaying = false;

    this.channels = channels;
    this.fileSampleRate = sampleRate;
    this.sampleRate = this.audioContext?.sampleRate ?? sampleRate;
    this.streamResampler?.destroy();
    this.streamResampler = null;
    const resampler = this.sampleRate !== sampleRate
      ? await createStreamResampler(channels, sampleRate, this.sampleRate)
      : null;
    if (gen !== this.streamGen) {
      resampler?.destroy();
      return;
    }
    this.streamResampler = resampler;
    if (this.streamResampler) {
      debug.log('AudioWorkletPlayer', `Resampling ${sampleRate} → ${this.sampleRate} Hz (${this.streamResampler.kind})`);
    }
    this.currentTime = 0;
    this.duration = 0;
    this.audioBuffer = null;
    this.isStreaming = true;
    this.streamEpoch = 0;
    this.streamFinished = false;
    this.splicedDurations = [];

    await this.contextManager.resume();
    if (gen !== this.streamGen) return;

    this.createFlacNode(this.audioContext!, {
      sampleRate: this.sampleRate,
      channels,
      ringBufferSeconds: STREAM_RING_SECONDS,
    });
    this.streamFeeder?.release();
    // Whole frames, so a frame never straddles the ring wrap.
    const capacity = Math.floor(STREAM_RING_SECONDS * this.sampleRate) * channels;
    const ring = this.sharedRing ? createPlayRing(capacity, true) : null;
    this.streamFeeder = new HifiStreamFeeder(capacity, ring);
    this.post({
      type: 'startStreaming',
      channels,
      sampleRate: this.sampleRate,
      ring: ring?.buffer as SharedArrayBuffer | undefined,
    });

    this.isPlaying = true;
    this.notifyStateChange();
  }

  private writePcm(pcm: Float32Array): void {
    const feeder = this.streamFeeder;
    if (pcm.length === 0 || !feeder) return;
    if (feeder.ring) {
      const stored = feeder.push(pcm);
      if (stored < pcm.length) {
        console.warn(`[AudioWorkletPlayer] Play ring full: dropped ${pcm.length - stored} samples`);
      }
      return;
    }
    // Chunk fallback. A subarray view would transfer (and detach) its whole parent buffer.
    const owned = pcm.byteOffset === 0 && pcm.byteLength === pcm.buffer.byteLength ? pcm : pcm.slice();
    feeder.noteWritten(owned.length);
    this.post({ type: 'chunk', buffer: owned }, [owned.buffer]);
  }

  appendChunk(interleavedBuffer: Float32Array): void {
    if (!this.workletNode || !this.isStreaming) return;
    this.writePcm(this.streamResampler ? this.streamResampler.process(interleavedBuffer) : interleavedBuffer);
  }

  /** Emit the resampler's filter tail (end of a track's samples). */
  private drainResampler(): void {
    if (!this.streamResampler || !this.isStreaming) return;
    const tail = this.streamResampler.flush();
    this.streamResampler.reset();
    this.writePcm(tail);
  }

  endStreaming(): void {
    if (!this.workletNode || !this.isStreaming) return;
    if (!this.streamFeeder?.markEnded()) this.post({ type: 'endStreaming' });
  }

  // ---------------------------------------------------------------------------
  // Playback controls
  // ---------------------------------------------------------------------------

  play(): void {
    if (!this.audioContext || !this.gainNode) {
      console.error('[AudioWorkletPlayer] Not ready to play');
      return;
    }

    if (this.isPlaying) {
      return;
    }

    void this.contextManager.resume(); // suspended (idle / autoplay) or interrupted (iOS)

    if (this.isStreaming) {
      if (this.streamFinished) {
        // Ring drained at end of stream: restart from the top.
        this.isPlaying = true;
        this.seek(0);
      }
      this.post({ type: 'resume' });
      this.streamFeeder?.setPaused(false);
      this.isPlaying = true;
      this.notifyStateChange();
      return;
    }

    this.createWorkletNode(Math.floor(this.currentTime * this.sampleRate) * this.channels);
    this.isPlaying = true;
    this.notifyStateChange();
  }

  private createWorkletNode(startSample: number): void {
    if (!this.audioContext || !this.gainNode || !this.audioBuffer) return;

    this.createFlacNode(this.audioContext, {
      sampleRate: this.sampleRate,
      channels: this.channels,
    });
    this.post({ type: 'buffer', buffer: this.audioBuffer, channels: this.channels });
    this._sendQueuedBufferToWorklet();

    if (startSample > 0) {
      this.post({ type: 'seek', position: this.currentTime });
    }
  }

  pause(): void {
    if (!this.isPlaying) return;

    if (this.isStreaming) {
      // The backend never suspends the shared AudioContext; AudioContextManager does
      // after IDLE_SUSPEND_MS of paused transport. The processor holds its ring
      // position; the feeder stops the decoder.
      this.post({ type: 'pause' });
      this.streamFeeder?.setPaused(true);
      this.isPlaying = false;
      this.notifyStateChange();
      return;
    }

    this.stopNode();
    this.isPlaying = false;
    this.notifyStateChange();
  }

  stop(): void {
    this.cancelStream();
    this.clearPreload();
    if (this.isStreaming) {
      this.isStreaming = false;
    }
    this.stopNode();
    this.isPlaying = false;
    this.currentTime = 0;
    this.notifyStateChange();
  }

  private stopNode(): void {
    if (this.workletNode) {
      this.post({ type: 'stop' });
      this.workletNode.port.onmessage = null;
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    this.tapReader = null;
  }

  seek(time: number): void {
    if (this.isStreaming) {
      this.seekStream(time);
      return;
    }

    if (!this.audioBuffer) return;

    const wasPlaying = this.isPlaying;

    if (this.isPlaying) {
      this.pause();
    }

    this.currentTime = Math.max(0, Math.min(time, this.duration));

    if (wasPlaying) {
      this.play();
    }

    this.notifyStateChange();
  }

  /**
   * Hi-fi stream seek: empty the processor ring (epoch-tagged so late position
   * messages are dropped), then restart the decoder at the target frame.
   * The shared AudioContext keeps running throughout.
   */
  private seekStream(time: number): void {
    if (!this.session?.isActive || !this.workletNode) return;
    const target = Math.max(0, this.duration > 0 ? Math.min(time, this.duration) : time);
    this.streamEpoch++;
    this.splicedDurations = [];
    this.streamFinished = false;
    this.streamResampler?.reset();
    // Shared ring: the processor skips to the write position at this instant, so
    // samples the restarted decoder writes before it sees the message survive.
    const readFrom = this.streamFeeder?.reset();
    this.post({ type: 'seekStream', position: target, epoch: this.streamEpoch, readFrom });
    if (!this.isPlaying) {
      // After `ended` the processor is not paused; hold it until play().
      this.post({ type: 'pause' });
      this.streamFeeder?.setPaused(true);
    }
    this.currentTime = target;
    this.session.seek(target);
    this.notifyStateChange();
  }

  getCurrentTime(): number {
    return this.currentTime;
  }

  getDuration(): number {
    return this.duration;
  }

  getState(): AudioPlaybackState {
    return {
      isPlaying: this.isPlaying,
      currentTime: this.currentTime,
      duration: this.duration,
      isLoading: false,
      prebufferingNext: this.prebufferingNext,
    };
  }

  setVolume(volume: number): void {
    this.contextManager.setVolume(volume);
  }

  /**
   * Varispeed in the processor: tempo and pitch move together (as SDL /
   * `preservesPitch = false`); with `preservePitch` the dsp-chain worklet
   * transposes by 1/rate. Position and duration stay in media seconds.
   */
  setPlaybackRate(rate: number, preservePitch = true): void {
    this.playbackRate = clampPlaybackRate(rate);
    this.preservePitch = preservePitch;
    this.post({ type: 'setPlaybackRate', rate: this.playbackRate });
    if (this.reportsSourceRate) this.contextManager.setSourceRate(this.playbackRate, preservePitch, 'graph');
  }

  /** Whether this player tells the graph its rate (the streaming facade does that for its paths). */
  setReportsSourceRate(reports: boolean): void {
    this.reportsSourceRate = reports;
    if (reports) this.contextManager.setSourceRate(this.playbackRate, this.preservePitch, 'graph');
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

  getDecodedPcm(): DecodedPcmView | null {
    if (!this.audioBuffer || this.isStreaming) return null;
    return {
      pcm: this.audioBuffer,
      channels: this.channels,
      sampleRate: this.fileSampleRate || this.sampleRate,
    };
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubscribeGraph();
    this.cancelStream();
    this.stop();
    if (this.gainNode) this.gainNode.disconnect();
    this.gainNode = null;
    this.audioContext = null;
  }
}
