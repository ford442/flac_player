// Turns an AudioSource into what the engine worker decodes: a FLAC URL (streamed), a
// FLAC Blob (read in slices), or PCM the browser decoded here (every other format).

import type { AudioContextManager } from '../AudioContextManager';
import { probeMedia } from '../mediaProbe';
import { parseAudioHeaderBytes } from '../../utils/audioHeader';
import { isAbortError, throwIfAborted } from '../../utils/abort';
import { describePlaybackPath, STREAMING_THRESHOLD_BYTES, type PlaybackPathInfo } from '../../utils/playbackPath';
import { getOrFetchTrack, isTrackCached } from '../../storage/trackCache';
import { fetchTrackBytes } from '../../api/trackBytes';
import type { AudioSource } from '../../types/audio';
import type { EngineWorkerSource } from './engineProtocol';

/** Head bytes read from a local file for its format. */
const LOCAL_HEAD_BYTES = 64 * 1024;
/** dsp_chain.h / engine_mixer.h channel limit. */
const MAX_CHANNELS = 8;

/** A source resolved for the worker, with how to get its whole bytes (native decode). */
export interface ResolvedSource {
  worker: EngineWorkerSource;
  channels: number | null;
  sampleRate: number | null;
  path: PlaybackPathInfo;
  wholeBytes: () => Promise<ArrayBuffer>;
}

function isFlacMagic(head: Uint8Array): boolean {
  return head.length >= 4 && head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43;
}

/** Bytes at the start of an ID3v2-tagged file (some FLAC rips carry one). */
function id3Length(head: Uint8Array): number {
  if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return 0;
  return 10 + (((head[6]! & 0x7f) << 21) | ((head[7]! & 0x7f) << 14) | ((head[8]! & 0x7f) << 7) | (head[9]! & 0x7f));
}

/** `fLaC` at byte 0 or after an ID3v2 tag, else a `.flac` name. */
async function isFlacBlob(blob: Blob, name: string): Promise<boolean> {
  const head = new Uint8Array(await blob.slice(0, 10).arrayBuffer());
  if (isFlacMagic(head)) return true;
  const skip = id3Length(head);
  if (skip > 0) {
    const after = new Uint8Array(await blob.slice(skip, skip + 4).arrayBuffer());
    if (isFlacMagic(after)) return true;
  }
  return /\.flac$/i.test(name);
}

/** decodeAudioData's output, interleaved (≤ 8 channels). */
export function interleaveBuffer(buffer: AudioBuffer): { channels: number; sampleRate: number; pcm: Float32Array } {
  const channels = Math.min(MAX_CHANNELS, buffer.numberOfChannels);
  const frames = buffer.length;
  const pcm = new Float32Array(frames * channels);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0, j = c; i < frames; i++, j += channels) pcm[j] = data[i]!;
  }
  return { channels, sampleRate: buffer.sampleRate, pcm };
}

export async function resolveSource(
  manager: AudioContextManager,
  source: AudioSource,
  signal: AbortSignal | undefined,
): Promise<ResolvedSource> {
  if ('url' in source) return resolveUrl(manager, source.url, source.size, signal);
  const name = 'blob' in source ? source.name : source.name ?? '';
  const blob = 'blob' in source ? source.blob : new Blob([source.bytes]);
  return resolveBlob(manager, blob, name, signal);
}

async function resolveUrl(
  manager: AudioContextManager,
  url: string,
  size: number | undefined,
  signal: AbortSignal | undefined,
): Promise<ResolvedSource> {
  // A cached track plays from the Cache API (slices of its Blob, no network).
  if (await isTrackCached(url)) {
    throwIfAborted(signal);
    try {
      const blob = await (await getOrFetchTrack(url, signal)).blob();
      throwIfAborted(signal);
      return await resolveBlob(manager, blob, url, signal);
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      console.warn('[EngineBackend] cached copy unreadable; streaming instead', err);
    }
  }
  const probe = await probeMedia({ url, size }, signal);
  throwIfAborted(signal);
  const wholeBytes = () => fetchTrackBytes(url);
  if (probe.container === 'flac') {
    return {
      worker: {
        kind: 'flac-url',
        url,
        size: probe.size,
        ranged: probe.ranged,
        contentType: probe.contentType,
        head: probe.head,
        header: probe.flacHeader,
        cache: probe.size === null || probe.size < STREAMING_THRESHOLD_BYTES,
      },
      channels: probe.channels,
      sampleRate: probe.sampleRate,
      path: describePlaybackPath('engine-stream'),
      wholeBytes,
    };
  }
  // Not FLAC: the browser decodes the whole file (offline cache first).
  const bytes = await fetchTrackBytes(url, signal);
  throwIfAborted(signal);
  return decodeWhole(manager, bytes, { channels: probe.channels, sampleRate: probe.sampleRate }, signal, wholeBytes);
}

async function resolveBlob(
  manager: AudioContextManager,
  blob: Blob,
  name: string,
  signal: AbortSignal | undefined,
): Promise<ResolvedSource> {
  const wholeBytes = () => blob.arrayBuffer();
  if (await isFlacBlob(blob, name)) {
    const header = parseAudioHeaderBytes(new Uint8Array(await blob.slice(0, LOCAL_HEAD_BYTES).arrayBuffer()));
    return {
      worker: { kind: 'flac-blob', blob },
      channels: header?.channels ?? null,
      sampleRate: header?.sampleRate ?? null,
      path: describePlaybackPath('engine-stream'),
      wholeBytes,
    };
  }
  const bytes = await blob.arrayBuffer();
  throwIfAborted(signal);
  const header = parseAudioHeaderBytes(new Uint8Array(bytes, 0, Math.min(bytes.byteLength, LOCAL_HEAD_BYTES)));
  return decodeWhole(manager, bytes, { channels: header?.channels ?? null, sampleRate: header?.sampleRate ?? null }, signal, wholeBytes);
}

/** decodeAudioData at the context rate → a PCM source for the worker. */
async function decodeWhole(
  manager: AudioContextManager,
  bytes: ArrayBuffer,
  format: { channels: number | null; sampleRate: number | null },
  signal: AbortSignal | undefined,
  wholeBytes: () => Promise<ArrayBuffer>,
): Promise<ResolvedSource> {
  // Size the graph first when the header says how (so the decode targets the final context).
  if (format.channels || format.sampleRate) {
    await manager.ensureForTrack({ channels: format.channels ?? undefined, sampleRate: format.sampleRate ?? undefined });
  }
  const context = manager.getContext();
  const decoded = interleaveBuffer(await context.decodeAudioData(bytes));
  throwIfAborted(signal);
  return {
    worker: { kind: 'pcm', ...decoded },
    channels: decoded.channels,
    sampleRate: format.sampleRate ?? decoded.sampleRate,
    path: describePlaybackPath('engine-decoded'),
    wholeBytes,
  };
}
