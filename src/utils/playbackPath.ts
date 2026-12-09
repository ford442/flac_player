// How the live track reaches the speakers (the transport bar's path badge). Pure: the
// engine worker imports STREAMING_THRESHOLD_BYTES.

/** Largest remote file the engine tees into the offline cache while it plays (32 MB). */
export const STREAMING_THRESHOLD_BYTES = 32 * 1024 * 1024;

/**
 * - `engine-stream`: FLAC through the engine worker (one download that plays as it arrives)
 * - `engine-decoded`: any other format, decoded whole by the browser into the same deck ring
 * - `native-stream`: an `<audio>` element (the native output)
 */
export type DecodeStrategy = 'engine-stream' | 'engine-decoded' | 'native-stream';

export interface PlaybackPathInfo {
  strategy: DecodeStrategy;
  label: string;
  detail: string;
}

export function isFlacUrl(url: string): boolean {
  try {
    const path = new URL(url, 'http://local').pathname.toLowerCase();
    return path.endsWith('.flac');
  } catch {
    return url.toLowerCase().includes('.flac');
  }
}

export function describePlaybackPath(strategy: DecodeStrategy): PlaybackPathInfo {
  switch (strategy) {
    case 'engine-stream':
      return {
        strategy,
        label: 'Engine streaming',
        detail: 'Worker: one download → WASM FLAC decoder → windowed-sinc resampler → deck ring → two-deck WASM mixer (AudioWorklet). Plays while the file downloads; seeks are sample-accurate; gapless and crossfade between decks.',
      };
    case 'engine-decoded':
      return {
        strategy,
        label: 'Engine (browser decode)',
        detail: 'decodeAudioData of the whole file → the same deck ring and mixer as FLAC (formats the WASM decoder does not read).',
      };
    case 'native-stream':
      return {
        strategy,
        label: 'Native streaming',
        detail: 'Browser <audio> element with HTTP range requests',
      };
  }
}
