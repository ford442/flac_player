import { probeTrackMetadata } from '../audio/mediaProbe';
import { isAbortError } from './abort';
import type { ReplayGainTags } from './replayGain';

/**
 * ReplayGain tags of a remote audio file, read from the shared probe's head bytes: no
 * request of their own beyond the one every consumer of the file shares, and never a
 * whole-file read. Undefined when the file has no tags or cannot be read; an aborted
 * `signal` rejects with an AbortError.
 */
export async function fetchReplayGainFromUrl(
  url: string,
  signal?: AbortSignal,
  size?: number
): Promise<ReplayGainTags | undefined> {
  try {
    const meta = await probeTrackMetadata({ url, size }, signal);
    return meta?.replayGain;
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw err;
    return undefined;
  }
}
