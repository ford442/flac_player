/**
 * In-app projectM host registry + PCM routing.
 *
 * PCM comes from one place for every output: {@link createProjectMPCMFeed} reads the
 * post-DSP analysis ring. When an in-app ProjectMEngine is registered it gets the PCM;
 * otherwise external embed / popup hosts do (postMessage / BroadcastChannel).
 */
import { debug } from './debug';
import { getAnalysisTap, type AnalysisRingCursor, type AnalysisRingReader } from '../audio/analysisRing';

export interface InAppProjectMHost {
  addPCM(buffer: Float32Array, channels: number): void;
  onTrackChange?: () => void;
}

let inAppHost: InAppProjectMHost | null = null;

export function registerInAppProjectMHost(host: InAppProjectMHost): void {
  inAppHost = host;
}

export function unregisterInAppProjectMHost(host: InAppProjectMHost): void {
  if (inAppHost === host) {
    inAppHost = null;
  }
}

export function getInAppProjectMHost(): InAppProjectMHost | null {
  return inAppHost;
}

export function feedInAppProjectMPCM(buffer: Float32Array, channels: number): boolean {
  if (!inAppHost) return false;
  inAppHost.addPCM(buffer, channels);
  return true;
}

export function notifyInAppProjectMTrackChange(): void {
  inAppHost?.onTrackChange?.();
}

// Module-level BroadcastChannel used by sendProjectMPCM.
let _pcmChannel: BroadcastChannel | null | undefined;

function getPCMChannel(): BroadcastChannel | null {
  if (_pcmChannel === undefined) {
    try {
      _pcmChannel = new BroadcastChannel('projectm-audio');
    } catch {
      _pcmChannel = null;
    }
  }
  return _pcmChannel;
}

/** Close the module-level BroadcastChannel created by sendProjectMPCM. */
export function closeProjectMBridgeChannel(): void {
  if (_pcmChannel) {
    _pcmChannel.close();
  }
  _pcmChannel = undefined;
}

/** Send PCM to external projectM hosts (popup / iframe / BroadcastChannel). */
export function sendProjectMPCM(float32Array: Float32Array, channels = 1, sampleRate?: number): void {
  if (feedInAppProjectMPCM(float32Array, channels)) {
    return;
  }

  const msg = { type: 'pcm', buffer: float32Array, channels, sampleRate };

  try {
    const opener = window.opener as Window | null;
    if (opener) {
      opener.postMessage(msg, '*');
    } else if (window.parent && window.parent !== window) {
      window.parent.postMessage(msg, '*');
    }
  } catch (ex) {
    debug.log('[projectMBridge] postMessage failed (non-fatal):', ex);
  }

  const ch = getPCMChannel();
  if (ch) {
    try {
      ch.postMessage(msg);
    } catch (ex) {
      debug.log('[projectMBridge] BroadcastChannel.postMessage failed (non-fatal):', ex);
    }
  }
}

(window as unknown as Record<string, unknown>)['__projectM_sendPCM'] = sendProjectMPCM;

/** Most frames handed to projectM per animation frame (the newest; older ones are stale). */
const FEED_MAX_FRAMES = 2048;

/**
 * projectM PCM for every output (#294): the post-DSP analysis ring the dsp-chain worklet
 * writes (readSince on each animation frame, so nothing is sent twice), or — without
 * cross-origin isolation or with the Web Audio DSP fallback — the analyser's time-domain
 * data. No backend callback: the feed does not change with the output.
 */
export function createProjectMPCMFeed(getAnalyser: () => AnalyserNode | null = () => null): () => void {
  if (typeof requestAnimationFrame !== 'function') return () => {};
  let reader: AnalysisRingReader | null = null;
  let cursor: AnalysisRingCursor | null = null;
  let scratch: Float32Array | undefined;
  let timeDomain: Float32Array<ArrayBuffer> | null = null;
  let rafId = 0;

  const tick = () => {
    rafId = requestAnimationFrame(tick);
    const tap = getAnalysisTap();
    if (tap) {
      if (tap.reader !== reader) {
        reader = tap.reader;
        cursor = null;
      }
      const read = reader.readSince(cursor, scratch);
      if (!read) return;
      cursor = read.next;
      // Keep the whole buffer readSince filled, so the next read reuses it.
      if (read.pcm.buffer !== scratch?.buffer) scratch = new Float32Array(read.pcm.buffer);
      if (read.frames === 0 || read.channels === 0) return;
      const frames = Math.min(read.frames, FEED_MAX_FRAMES);
      // A copy: projectM hosts may keep what they are given; `scratch` is reused.
      const pcm = read.pcm.slice((read.frames - frames) * read.channels);
      sendProjectMPCM(pcm, read.channels, read.sampleRate);
      return;
    }
    const analyser = getAnalyser();
    if (!analyser) return;
    if (!timeDomain || timeDomain.length !== analyser.fftSize) timeDomain = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(timeDomain);
    sendProjectMPCM(timeDomain.slice(), 1, analyser.context.sampleRate);
  };
  rafId = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(rafId);
    closeProjectMBridgeChannel();
  };
}
