// Browser wiring for the PlaybackEngine (tests pass fakes instead).

import { createAudioBackend } from '../audio/createAudioBackend';
import { sharedAudioContextManager } from '../audio/AudioContextManager';
import { recordPlay } from '../api/songApi';
import { recordLibraryPlay } from '../catalog/libraryRows';
import { fetchTrackBytes } from '../api/trackBytes';
import { enrichTrackReplayGain } from '../hooks/useReplayGainApplication';
import { getPreferredStorageUrls } from '../utils/audioUtils';
import { createProjectMPCMFeed, notifyInAppProjectMTrackChange } from '../utils/projectMBridge';
import { probeMedia } from '../audio/mediaProbe';
import type { EngineDeps } from './PlaybackEngine';
import { readLocalTrack } from './localTracks';
import { resolveLocalFile } from '../storage/localLibrary';
import { readSavedPosition } from './persistence';

export function browserEngineDeps(): EngineDeps {
  return {
    createBackend: (mode) => createAudioBackend(mode, sharedAudioContextManager),
    subscribeGraphRecreated: (listener) => sharedAudioContextManager.subscribeGraphRecreated(listener),
    unlockAudio: () => sharedAudioContextManager.unlock(),
    setPlaybackActive: (active) => sharedAudioContextManager.setPlaybackActive(active),
    candidateUrls: getPreferredStorageUrls,
    fetchTrackBytes,
    probeContentLength: async (url, signal, knownSize) => knownSize ?? (await probeMedia({ url }, signal)).size,
    recordPlay: (id) => {
      void recordPlay(id);
      recordLibraryPlay(id).catch(() => { /* the next sync brings the host's count */ });
    },
    enrichReplayGain: enrichTrackReplayGain,
    readLocalFile: readLocalTrack,
    resolveLocalFile: (track) => resolveLocalFile(track),
    readSavedPosition: (id) => readSavedPosition(id),
    attachVisualizerFeed: createProjectMPCMFeed,
    onTrackChange: notifyInAppProjectMTrackChange,
    now: () => performance.now(),
  };
}
