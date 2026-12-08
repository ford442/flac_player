/**
 * Byte threshold above which full-file decode is avoided (32 MB) in the worklet / SDL modes,
 * and the largest file the streaming mode keeps in the offline cache while it plays.
 */
export const STREAMING_THRESHOLD_BYTES = 32 * 1024 * 1024;

export type DecodeStrategy = 'buffered' | 'hifi-stream' | 'native-stream';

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

/**
 * Choose decode strategy from file size and output mode.
 *
 * Streaming mode never downloads a FLAC whole before it plays: every FLAC goes through the
 * hi-fi stream (one download that plays as it arrives) and everything else through `<audio>`.
 * The worklet and SDL modes decode small files whole (best seek) and stream large ones
 * through a bounded PCM ring.
 */
export function selectDecodeStrategy(
  contentLength: number | null,
  options: {
    outputMode: 'streaming' | 'worklet' | 'web-audio' | 'sdl';
    url: string;
    forceStream?: boolean;
  }
): DecodeStrategy {
  const { outputMode, url, forceStream } = options;
  const large = contentLength !== null && contentLength >= STREAMING_THRESHOLD_BYTES;

  if (outputMode === 'streaming') {
    return isFlacUrl(url) ? 'hifi-stream' : 'native-stream';
  }

  if (outputMode === 'worklet' || outputMode === 'sdl') {
    return large || forceStream ? 'hifi-stream' : 'buffered';
  }

  return 'buffered';
}

export function describePlaybackPath(strategy: DecodeStrategy): PlaybackPathInfo {
  switch (strategy) {
    case 'hifi-stream':
      return {
        strategy,
        label: 'Hi-Fi streaming',
        detail: 'WASM FLAC decoder → bounded PCM ring (worklet or the WASM engine). Plays while the file downloads; seek restarts the decoder at the target frame; same-format queue items splice gaplessly.',
      };
    case 'native-stream':
      return {
        strategy,
        label: 'Native streaming',
        detail: 'Browser <audio> element with HTTP range requests',
      };
    case 'buffered':
      return {
        strategy,
        label: 'Buffered decode',
        detail: 'Full-file WASM decode loaded into memory (best seek, small/medium files)',
      };
  }
}
