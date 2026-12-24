// The load pipeline of PlaybackEngine (#258 rule 2): every load gets a token and an
// AbortController, a newer one cancels the older, and backend loads never overlap.

import type { AudioBackend } from '../types/audio';
import type { PlaylistTrack } from '../types/library';
import { trackSource } from '../types/track';
import { abortError, isAbortError } from '../utils/abort';
import type { EngineDeps } from './PlaybackEngine';

const superseded = () => abortError('Superseded by a newer load');

/** One load's claim on the player. */
export interface LoadTicket {
  /** Aborts when a newer load (or a stop) takes over. */
  readonly signal: AbortSignal;
  /** No newer load or cancellation since this one began. */
  isCurrent(): boolean;
  /** Throws an AbortError once superseded. */
  assertCurrent(): void;
  /** Run a backend load after the ones before it; superseded while queued, it never starts. */
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
}

export class LoadPipeline {
  private token = 0;
  private abort: AbortController | null = null;
  /** Serializes backend loads so a slow, superseded load cannot finish last. */
  private queue: Promise<unknown> = Promise.resolve();

  /** The signal of the newest load or cancellation; undefined before the first. */
  get signal(): AbortSignal | undefined {
    return this.abort?.signal;
  }

  /** Bump the load token and abort the previous load's fetches. */
  cancel(): void {
    this.token += 1;
    this.abort?.abort();
    this.abort = new AbortController();
  }

  /** Cancel whatever is in flight and claim the next load. */
  begin(): LoadTicket {
    this.cancel();
    const token = this.token;
    const isCurrent = () => token === this.token;
    const assertCurrent = () => {
      if (!isCurrent()) throw superseded();
    };
    return {
      signal: this.abort!.signal,
      isCurrent,
      assertCurrent,
      exclusive: <T>(fn: () => Promise<T>) => {
        const run = this.queue.then(() => {
          assertCurrent();
          return fn();
        });
        this.queue = run.catch(() => undefined);
        return run;
      },
    };
  }
}

/** One contract for both outputs: the source and where to start; no branch on the mode. */
export async function loadIntoBackend(
  deps: Pick<EngineDeps, 'candidateUrls' | 'resolveLocalFile'>,
  backend: AudioBackend,
  track: PlaylistTrack,
  startAt: number,
  signal: AbortSignal,
): Promise<void> {
  const expectedDuration = track.duration && track.duration > 0 ? track.duration : undefined;
  const options = { key: track.url, expectedDuration, startAt, signal };
  if (trackSource(track) === 'local') {
    // Dropped files and folder tracks (#284): the engine reads the Blob in slices (FLAC)
    // or decodes it whole (other formats), so seek never needs the whole file in memory.
    if (!backend.getCapabilities().localFiles) {
      throw new Error('Local files play in the Engine output, not in native streaming or a listening room.');
    }
    const file = await deps.resolveLocalFile(track);
    if (signal.aborted) throw superseded();
    await backend.load({ blob: file, name: file.name }, options);
    return;
  }

  const size = track.size && track.size > 0 ? track.size : undefined;
  const candidates = deps.candidateUrls(track.url);
  let lastError: unknown;
  for (const url of candidates) {
    try {
      await backend.load({ url, size }, options);
      return;
    } catch (err) {
      if (signal.aborted || isAbortError(err)) throw superseded();
      lastError = err;
    }
  }
  const message = `Failed to load audio from any source: ${candidates.join(', ')}`;
  throw new Error(lastError instanceof Error && lastError.message ? `${message} (${lastError.message})` : message);
}
