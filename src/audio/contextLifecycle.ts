// Lifecycle of the shared AudioContext (#259), for AudioContextManager: gesture unlock,
// resume (suspended, or iOS `interrupted`), idle suspend and the published state. It
// never constructs a context; it asks its owner for the live one.

/**
 * Lifecycle of the shared context as the rest of the app sees it. `interrupted`
 * is WebKit's state while a call / Siri holds the audio session; `none` is
 * before the first graph.
 */
export type AudioGraphState = 'none' | 'running' | 'suspended' | 'interrupted' | 'closed';

/** Paused this long, the context is suspended (stops rendering EQ / analyser, releases the iOS session). */
export const IDLE_SUSPEND_MS = 10_000;

/** Safari's Audio Session API (16.4+). */
type NavigatorWithAudioSession = Navigator & { audioSession?: { type: string } };

/** Events that count as a user activation for `resume()` on WebKit / Chromium. */
const GESTURE_EVENTS = ['pointerdown', 'pointerup', 'keydown', 'touchend'] as const;

export class ContextLifecycle {
  private readonly stateListeners = new Set<(state: AudioGraphState) => void>();
  private lastState: AudioGraphState = 'none';
  /** Something is playing or about to (the engine's transport, not the context's state). */
  private playbackActive = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private installed = false;

  constructor(
    private readonly context: () => AudioContext | null,
    /** Build the graph (and so the context) when there is none. */
    private readonly create: () => void,
    private readonly idleSuspendMs: number,
  ) {}

  /** Follow a new context's `statechange`. */
  watch(ctx: AudioContext): void {
    ctx.addEventListener?.('statechange', () => {
      if (ctx !== this.context()) return;
      this.publishState();
      // An interruption ended (iOS returns to 'suspended') or the OS suspended us: retry.
      if (this.playbackActive && isResumable(ctx.state)) void this.resume();
    });
    this.publishState();
  }

  getState(): AudioGraphState {
    return this.lastState;
  }

  subscribeState(listener: (state: AudioGraphState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private publishState(): void {
    const state = (this.context()?.state as AudioGraphState | undefined) ?? 'none';
    if (state === this.lastState) return;
    this.lastState = state;
    for (const listener of this.stateListeners) {
      try {
        listener(state);
      } catch (err) {
        console.warn('[AudioContextManager] state listener threw', err);
      }
    }
  }

  /**
   * Resume a suspended or interrupted graph. No-op before a graph exists (does
   * not create one). Never rejects: outside a user gesture the browser may refuse,
   * and the gesture listener ({@link install}) retries.
   */
  async resume(): Promise<void> {
    this.cancelIdleSuspend();
    const context = this.context();
    if (!context || !isResumable(context.state)) return;
    try {
      await context.resume();
    } catch (err) {
      console.warn('[AudioContextManager] resume() refused; waiting for a user gesture', err);
    }
  }

  /**
   * Call synchronously inside a user gesture (play / track click): creates the
   * graph if there is none and resumes it, so WebKit starts it `running` instead
   * of after the awaited network probe, outside the gesture.
   */
  unlock(): void {
    this.install();
    if (!this.context()) this.create();
    void this.resume();
  }

  /**
   * Whether the app wants sound (transport playing or loading). Active resumes
   * now; inactive suspends the context after the idle delay so paused playback
   * stops rendering and releases the OS audio session.
   */
  setPlaybackActive(active: boolean): void {
    this.playbackActive = active;
    if (active) {
      void this.resume();
      return;
    }
    this.cancelIdleSuspend();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      const ctx = this.context();
      if (this.playbackActive || !ctx || ctx.state !== 'running') return;
      ctx.suspend().catch(() => { /* closed meanwhile */ });
    }, this.idleSuspendMs);
  }

  isPlaybackActive(): boolean {
    return this.playbackActive;
  }

  /**
   * Install the page-level listeners once: gesture unlock (resume while playback
   * is wanted), `visibilitychange` (resume on return), and
   * `navigator.audioSession.type = 'playback'` (Safari: plays with the ringer
   * switch off, ducks for calls like a media app). Safe to call repeatedly.
   */
  install(): void {
    if (this.installed || typeof window === 'undefined') return;
    this.installed = true;
    const session = (navigator as NavigatorWithAudioSession).audioSession;
    if (session) {
      try {
        session.type = 'playback';
      } catch {
        /* read-only in this engine */
      }
    }
    const onGesture = () => {
      const context = this.context();
      if (this.playbackActive && context && isResumable(context.state)) void this.resume();
    };
    for (const type of GESTURE_EVENTS) {
      window.addEventListener(type, onGesture, { capture: true, passive: true });
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') onGesture();
    });
  }

  private cancelIdleSuspend(): void {
    if (this.idleTimer === null) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

function isResumable(state: AudioContextState | 'interrupted'): boolean {
  return state === 'suspended' || state === 'interrupted';
}
