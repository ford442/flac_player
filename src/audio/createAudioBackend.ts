import type { AudioBackend, AudioOutputMode } from '../types/audio';
import { AudioContextManager, sharedAudioContextManager } from './AudioContextManager';
export { outputModeUnavailableReason } from './outputModeSupport';

/** The two outputs (#294); PlaybackEngine builds one per effective mode. */
export async function createAudioBackend(
  mode: AudioOutputMode,
  contextManager: AudioContextManager = sharedAudioContextManager
): Promise<AudioBackend> {
  switch (mode) {
    case 'native': {
      const { NativeStreamingBackend } = await import('./backends/NativeStreamingBackend');
      return new NativeStreamingBackend(contextManager);
    }
    case 'engine': {
      const { EngineBackend } = await import('./engine/EngineBackend');
      return new EngineBackend(contextManager);
    }
  }
}
