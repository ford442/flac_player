// Both outputs (#294) reach the shared analyser in real Chromium, and the projectM feed
// reads the post-DSP analysis ring whichever output plays.
import { describe, expect, it } from 'vitest';
import { AudioContextManager } from '../../src/audio/AudioContextManager';
import { createAudioBackend } from '../../src/audio/createAudioBackend';
import type { AudioBackend, AudioOutputMode } from '../../src/types/audio';
import {
  createProjectMPCMFeed,
  registerInAppProjectMHost,
  unregisterInAppProjectMHost,
  type InAppProjectMHost,
} from '../../src/utils/projectMBridge';

const FIXTURE_DURATION_SECONDS = 1;
const ACTIVITY_TIMEOUT_MS = 1_500;
const fixtureUrl = new URL('/tests/fixtures/test.flac', window.location.origin).href;

interface AnalyserActivity {
  waveformPeak: number;
  frequencyPeakDb: number;
}

async function waitForAnalyserActivity(
  analyser: AnalyserNode,
  timeoutMs = ACTIVITY_TIMEOUT_MS
): Promise<AnalyserActivity> {
  const waveform = new Float32Array(analyser.fftSize);
  const frequency = new Float32Array(analyser.frequencyBinCount);
  const deadline = performance.now() + timeoutMs;
  let latest: AnalyserActivity = {
    waveformPeak: 0,
    frequencyPeakDb: Number.NEGATIVE_INFINITY,
  };

  while (performance.now() < deadline) {
    analyser.getFloatTimeDomainData(waveform);
    analyser.getFloatFrequencyData(frequency);
    latest = {
      waveformPeak: waveform.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0),
      frequencyPeakDb: frequency.reduce((peak, db) => Math.max(peak, db), Number.NEGATIVE_INFINITY),
    };

    if (
      latest.waveformPeak > 0.0001
      && latest.frequencyPeakDb > analyser.minDecibels + 3
    ) {
      return latest;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 20));
  }

  throw new Error(
    `Analyser remained silent for ${timeoutMs}ms `
    + `(waveform peak ${latest.waveformPeak}, frequency peak ${latest.frequencyPeakDb} dB)`
  );
}

async function waitForNonSilentPcm(
  readPeak: () => number,
  timeoutMs = ACTIVITY_TIMEOUT_MS
): Promise<number> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const peak = readPeak();
    if (peak > 0.0001) return peak;
    await new Promise((resolve) => window.setTimeout(resolve, 20));
  }
  throw new Error(`PCM callback remained silent for ${timeoutMs}ms`);
}

async function withBackend(
  mode: AudioOutputMode,
  run: (backend: AudioBackend, manager: AudioContextManager) => Promise<void>
): Promise<void> {
  const manager = new AudioContextManager();
  const backend = await createAudioBackend(mode, manager);

  try {
    await backend.initialize();
    await run(backend, manager);
  } finally {
    backend.destroy();
    if (manager.hasContext()) {
      const context = manager.getContext();
      if (context.state !== 'closed') await context.close();
    }
  }
}

/** The in-app projectM host's PCM, fed from the analysis ring (createProjectMPCMFeed). */
function captureProjectMFeed() {
  let calls = 0;
  let peak = 0;
  let channels = 0;
  const host: InAppProjectMHost = {
    addPCM(buffer, ch) {
      calls += 1;
      channels = ch;
      for (const sample of buffer) peak = Math.max(peak, Math.abs(sample));
    },
  };
  registerInAppProjectMHost(host);
  const detach = createProjectMPCMFeed();
  return {
    peak: () => peak,
    calls: () => calls,
    channels: () => channels,
    stop: () => { detach(); unregisterInAppProjectMHost(host); },
  };
}

describe('real browser audio pipeline', () => {
  for (const mode of ['engine', 'native'] as const) {
    it(`plays a FLAC URL through the ${mode} output into the analyser and the projectM feed`, async () => {
      await withBackend(mode, async (backend, manager) => {
        const feed = captureProjectMFeed();
        try {
          await backend.load({ url: fixtureUrl }, { expectedDuration: FIXTURE_DURATION_SECONDS });
          expect(backend.getPlaybackPath()?.strategy).toBe(mode === 'engine' ? 'engine-stream' : 'native-stream');
          expect(backend.getState().duration).toBeCloseTo(FIXTURE_DURATION_SECONDS, 2);
          await manager.resume();
          await backend.play();

          const [activity, pcmPeak] = await Promise.all([
            waitForAnalyserActivity(backend.getAnalyser()!),
            waitForNonSilentPcm(feed.peak),
          ]);
          expect(activity.waveformPeak).toBeGreaterThan(0.0001);
          expect(activity.frequencyPeakDb).toBeGreaterThan(backend.getAnalyser()!.minDecibels + 3);
          expect(feed.calls()).toBeGreaterThan(0);
          expect(feed.channels()).toBe(2);
          expect(pcmPeak).toBeGreaterThan(0.0001);

          // Pause is a message to the output; the shared AudioContext keeps running.
          backend.pause();
          expect(backend.getState().isPlaying).toBe(false);
          await new Promise((resolve) => window.setTimeout(resolve, 50));
          expect(manager.getContext().state).toBe('running');
          await backend.play();
          expect(manager.getContext().state).toBe('running');
          expect(backend.getState().isPlaying).toBe(true);
        } finally {
          feed.stop();
        }
      });
    });
  }
});
