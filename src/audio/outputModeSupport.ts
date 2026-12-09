import type { AudioOutputMode } from '../types/audio';

/**
 * Why `mode` cannot run on this page, or null when it can. The engine needs AudioWorklet
 * and module workers; it runs with or without cross-origin isolation (without it the
 * worker hands the processor transferred chunks instead of a shared ring).
 */
export function outputModeUnavailableReason(mode: AudioOutputMode): string | null {
  if (mode === 'engine' && (typeof AudioWorkletNode === 'undefined' || typeof Worker === 'undefined')) {
    return 'needs AudioWorklet and module workers';
  }
  return null;
}
