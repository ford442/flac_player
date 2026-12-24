// The outputs of PlaybackEngine: which backend is live, and switching it when the user
// picks another output or a listening room takes over (rooms play through the native
// output, for its `<audio>` clock). A switch resumes the loaded track where it was.

import type { AudioBackend, AudioOutputMode } from '../types/audio';
import type { PlaylistTrack } from '../types/library';
import { trackSource } from '../types/track';
import { notify, patchSettings, reportError, type PlayerStore } from './playerStore';

/** Listening-room role: any role plays through the native output (its clock); a guest never advances on its own. */
export type ListeningSyncMode = 'off' | 'host' | 'guest';

/** The loaded track, to carry over to the next backend. */
export interface ResumePoint {
  track: PlaylistTrack;
  index: number | undefined;
  startAt: number;
  autoplay: boolean;
}

/** What switching needs from the engine. */
export interface OutputHost {
  createBackend(mode: AudioOutputMode): Promise<AudioBackend>;
  isRunning(): boolean;
  /** Callbacks and current settings for a backend about to go live. */
  wire(backend: AudioBackend): void;
  /** `backend` is the live one now. */
  wired(backend: AudioBackend): void;
  /** The live backend is about to go: forget what it was handed. */
  unwire(): void;
  resumePoint(): ResumePoint | null;
  /** Cancel the load in flight and go idle. */
  halt(): void;
  resume(point: ResumePoint): void;
  addLocalFiles(files: File[]): void;
}

export class OutputSwitch {
  private live: AudioBackend | null = null;
  /** The mode of the backend being created (or live). */
  private requestedMode: AudioOutputMode | null = null;
  private readyBackend: Promise<AudioBackend | null> = Promise.resolve(null);
  private seq = 0;
  private sync: ListeningSyncMode = 'off';
  /** Local files waiting for an output that can play them. */
  private pendingLocalFiles: File[] = [];

  constructor(private readonly store: PlayerStore, private readonly host: OutputHost) {}

  get backend(): AudioBackend | null {
    return this.live;
  }

  /** The backend being created (or live), once initialized; null when there is none. */
  get ready(): Promise<AudioBackend | null> {
    return this.readyBackend;
  }

  get syncMode(): ListeningSyncMode {
    return this.sync;
  }

  /** The user's output, except in a listening room: rooms play natively for the `<audio>` clock. */
  private effectiveMode(): AudioOutputMode {
    return this.sync === 'off' ? this.store.getState().settings.outputMode : 'native';
  }

  /** Create the backend for the effective mode: the only path that constructs one. */
  create(): void {
    const mode = this.effectiveMode();
    const seq = ++this.seq;
    this.requestedMode = mode;
    this.teardown();
    this.readyBackend = this.host.createBackend(mode).then(async (backend) => {
      if (seq !== this.seq) {
        backend.destroy();
        return null;
      }
      this.host.wire(backend);
      this.live = backend;
      this.host.wired(backend);
      try {
        await backend.initialize();
      } catch (err) {
        if (seq === this.seq) reportError(this.store, initError(mode, err));
      }
      return seq === this.seq ? backend : null;
    }, (err: unknown) => {
      if (seq === this.seq) reportError(this.store, initError(mode, err));
      return null;
    });
  }

  /** Drop the backend (engine dispose); one still being created is destroyed on arrival. */
  release(): void {
    this.seq += 1;
    this.readyBackend = Promise.resolve(null);
    this.teardown();
  }

  private teardown(): void {
    const backend = this.live;
    this.live = null;
    this.host.unwire();
    if (!backend) return;
    backend.setOnEndedCallback(undefined);
    backend.destroy();
  }

  /** The user's output choice. Outside a room it recreates the backend; a loaded track resumes there. */
  setOutputMode(mode: AudioOutputMode): void {
    if (mode === this.store.getState().settings.outputMode) return;
    patchSettings(this.store, { outputMode: mode });
    this.apply();
  }

  /** Enter or leave a listening room; false when `mode` was already set. */
  setSyncMode(mode: ListeningSyncMode): boolean {
    if (mode === this.sync) return false;
    const wasNative = this.effectiveMode() === 'native';
    this.sync = mode;
    if (mode !== 'off' && !wasNative && this.host.isRunning()) {
      notify(this.store, 'Listening rooms play through native streaming', 'info');
    }
    this.apply();
    return true;
  }

  /** The live output cannot play `files`: queue them on the engine output once it is up. */
  playOnEngine(files: File[]): void {
    this.pendingLocalFiles = files;
    notify(this.store, 'Switched to the Engine output for local files', 'info');
    this.setOutputMode('engine');
  }

  /** Recreate the backend when the effective mode changed (output choice or room role). */
  private apply(): void {
    if (this.effectiveMode() === this.requestedMode || !this.host.isRunning()) return;
    const resume = this.host.resumePoint();
    this.host.halt();
    this.create();

    const files = this.pendingLocalFiles;
    this.pendingLocalFiles = [];
    void this.readyBackend.then((backend) => {
      if (!backend) return;
      if (files.length > 0) {
        this.host.addLocalFiles(files);
      } else if (resume && (trackSource(resume.track) !== 'local' || backend.getCapabilities().localFiles)) {
        this.host.resume(resume);
      }
    });
  }
}

function initError(mode: AudioOutputMode, err: unknown): string {
  return err instanceof Error && err.message ? err.message : `${mode} initialization failed`;
}
