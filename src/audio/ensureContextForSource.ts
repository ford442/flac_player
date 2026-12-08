import { parseAudioHeader, HEADER_PROBE_BYTES } from '../utils/audioHeader';
import { isAbortError, throwIfAborted } from '../utils/abort';
import type { AudioContextManager } from './AudioContextManager';
import { probeMedia } from './mediaProbe';

/** Only FLAC and WAV carry a header the context policy reads; anything else costs no request. */
export function hasReadableHeader(url: string): boolean {
  try {
    return /\.(flac|wav)$/i.test(new URL(url, 'http://local').pathname);
  } catch {
    return /\.(flac|wav)(\?|#|$)/i.test(url);
  }
}

/**
 * Size the shared context for a remote track from the shared probe (the same request the
 * hi-fi session and ReplayGain reuse). The default device-rate policy needs only the
 * channel count; `?ctxrate=native` also uses the sample rate.
 */
export async function ensureContextForUrl(
  manager: AudioContextManager,
  url: string,
  signal?: AbortSignal,
  size?: number | null
): Promise<void> {
  throwIfAborted(signal);
  let sampleRate: number | undefined;
  let channels: number | undefined;
  if (hasReadableHeader(url)) {
    try {
      const probe = await probeMedia({ url, size }, signal);
      sampleRate = probe.sampleRate ?? undefined;
      channels = probe.channels ?? undefined;
    } catch (err) {
      // An unreachable host fails the load itself with a better message.
      if (isAbortError(err) || signal?.aborted) throw err;
    }
  }
  throwIfAborted(signal);
  await manager.ensureForTrack({ sampleRate, channels });
}

export async function ensureContextForBuffer(
  manager: AudioContextManager,
  buffer: ArrayBuffer
): Promise<void> {
  const header = parseAudioHeader(buffer);
  await manager.ensureForTrack({
    sampleRate: header?.sampleRate,
    channels: header?.channels,
  });
}

/** A local file (#284): only the header bytes are read. */
export async function ensureContextForBlob(
  manager: AudioContextManager,
  blob: Blob
): Promise<void> {
  await ensureContextForBuffer(manager, await blob.slice(0, HEADER_PROBE_BYTES).arrayBuffer());
}
