// Abort helpers shared by every cancellable load (engine → backend → fetch).

/** The error a superseded or cancelled operation rejects with. */
export function abortError(message = 'Aborted'): DOMException {
  return new DOMException(message, 'AbortError');
}

/** Normalize anything thrown or rejected into an `Error` (strings and plain values keep their text). */
export function toError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === 'string') return new Error(reason);
  try {
    return new Error(JSON.stringify(reason) ?? 'Unknown error');
  } catch {
    return new Error('Unknown error');
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

/** Throw an AbortError when `signal` has already fired. */
export function throwIfAborted(signal: AbortSignal | undefined, message?: string): void {
  if (signal?.aborted) throw abortError(message);
}

/**
 * Reject with an AbortError as soon as `signal` fires, without waiting for `work`.
 * `work` keeps running (it may be shared with other callers); its late result is dropped.
 */
export function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => { /* superseded */ });
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      // The caller's own rejection reason passes through untouched (identity matters for AbortError checks).
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      (err: unknown) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}
