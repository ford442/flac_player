import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { parseBuffer } from 'music-metadata';
import { AudioContextManager } from '../src/audio/AudioContextManager';
import { createAudioBackend } from '../src/audio/createAudioBackend';
import { applyReplayGainToPlayer } from '../src/hooks/useReplayGainApplication';
import {
  applyPeakProtection,
  clampReplayGainDb,
  computeReplayGainLinear,
  dbToLinear,
  isPlayedAsAlbum,
  parseReplayGainFromCommon,
  replayGainTagsToTrackFields,
  resolveReplayGain,
  type ReplayGainSettings,
} from '../src/utils/replayGain';
import type { PlaylistTrack } from '../src/types/library';
import {
  RecordingAudioContext,
  installRecordingAudioContext,
} from './helpers/recordingAudioContext';

const loudTrack: PlaylistTrack = {
  id: 'loud',
  name: 'loud.flac',
  url: 'https://example.com/loud.flac',
  replaygain_track_db: -6.5,
  replaygain_track_peak: 0.98,
};

const quietTrack: PlaylistTrack = {
  id: 'quiet',
  name: 'quiet.flac',
  url: 'https://example.com/quiet.flac',
  replaygain_track_db: 4.2,
  replaygain_track_peak: 0.4,
};

describe('replayGain utils', () => {
  it('converts dB to linear gain', () => {
    expect(dbToLinear(0)).toBeCloseTo(1, 5);
    expect(dbToLinear(-6)).toBeCloseTo(0.501, 2);
    expect(dbToLinear(6)).toBeCloseTo(1.995, 2);
  });

  it('clamps gain to ±12 dB', () => {
    expect(clampReplayGainDb(20)).toBe(12);
    expect(clampReplayGainDb(-20)).toBe(-12);
    expect(clampReplayGainDb(3)).toBe(3);
  });

  it('parses music-metadata ReplayGain tags', () => {
    const tags = parseReplayGainFromCommon({
      replaygain_track_gain: { ratio: 0.5, dB: -6 },
      replaygain_album_gain: { ratio: 0.6, dB: -4.4 },
      replaygain_track_peak: { ratio: 0.95, dB: -0.45 },
    });
    expect(tags.trackDb).toBe(-6);
    expect(tags.albumDb).toBe(-4.4);
    expect(tags.trackPeak).toBe(0.95);
  });

  it('resolves track mode gain', () => {
    expect(resolveReplayGain(loudTrack, { mode: 'track', limiterEnabled: true }).gainDb).toBe(-6.5);
    expect(resolveReplayGain(loudTrack, { mode: 'off', limiterEnabled: true })).toMatchObject({ source: 'off', gainDb: 0 });
  });

  it('matches perceived loudness between tagged tracks in track mode', () => {
    const loudLinear = computeReplayGainLinear(loudTrack, { mode: 'track', limiterEnabled: false });
    const quietLinear = computeReplayGainLinear(quietTrack, { mode: 'track', limiterEnabled: false });
    // Loud track is attenuated; quiet track is boosted — relative difference ≈ 10.7 dB
    const relativeDb = 20 * Math.log10(quietLinear / loudLinear);
    expect(relativeDb).toBeCloseTo(10.7, 0);
  });

  it('protects the tagged peak whether or not the limiter is on', () => {
    const hotTrack: PlaylistTrack = { ...quietTrack, replaygain_track_peak: 0.9 };
    const headroom = -20 * Math.log10(0.9);
    for (const limiterEnabled of [true, false]) {
      const resolved = resolveReplayGain(hotTrack, { mode: 'track', limiterEnabled });
      expect(resolved.gainDb).toBeCloseTo(headroom, 9);
      expect(resolved.peakLimited).toBe(true);
    }
    // A cut that still leaves an over-full-scale peak (lossy decode) is lowered too.
    expect(applyPeakProtection(-1, 1.5)).toBeCloseTo(-20 * Math.log10(1.5), 9);
    expect(applyPeakProtection(4.2, undefined)).toBe(4.2);
  });

  it('takes the peak from the same tag as the gain', () => {
    const track: PlaylistTrack = {
      id: 't', name: 't.flac', url: 'https://example.com/t.flac',
      replaygain_track_db: 6, replaygain_track_peak: 0.9, // allows +0.92 dB
      replaygain_album_db: 6, replaygain_album_peak: 0.5, // allows +6.02 dB
    };
    expect(resolveReplayGain(track, { mode: 'track', limiterEnabled: false }).gainDb).toBeCloseTo(-20 * Math.log10(0.9), 9);
    expect(resolveReplayGain(track, { mode: 'album', limiterEnabled: false })).toMatchObject({ source: 'album', gainDb: 6, peak: 0.5 });
    // Album gain without an album peak: no peak to protect (the track peak belongs to another gain).
    const noAlbumPeak = { ...track, replaygain_album_peak: undefined };
    expect(resolveReplayGain(noAlbumPeak, { mode: 'album', limiterEnabled: false })).toMatchObject({ gainDb: 6, peakLimited: false });
  });

  it('adds the pre-amp to tagged tracks and the untagged pre-amp to the rest', () => {
    const settings: ReplayGainSettings = { mode: 'track', limiterEnabled: false, preampDb: 3, untaggedPreampDb: -4 };
    expect(resolveReplayGain(loudTrack, settings)).toMatchObject({ source: 'track', gainDb: -3.5 });
    const untagged: PlaylistTrack = { id: 'u', name: 'u.flac', url: 'https://example.com/u.flac' };
    expect(resolveReplayGain(untagged, settings)).toMatchObject({ source: 'untagged', gainDb: -4 });
    expect(resolveReplayGain(untagged, { mode: 'off', limiterEnabled: false, untaggedPreampDb: -4 }).gainDb).toBe(0);
    // The pre-amp is subject to peak protection like the tag gain.
    const flat: PlaylistTrack = { ...untagged, replaygain_track_db: 0, replaygain_track_peak: 0.9 };
    expect(resolveReplayGain(flat, { ...settings, preampDb: 6 }).gainDb).toBeCloseTo(-20 * Math.log10(0.9), 9);
  });

  describe('album mode', () => {
    const album = (prefix: string, albumDb: number, albumPeak: number, trackDbs: number[]): PlaylistTrack[] =>
      trackDbs.map((trackDb, i) => ({
        id: `${prefix}${i}`,
        name: `${prefix}${i}.flac`,
        url: `https://example.com/${prefix}${i}.flac`,
        replaygain_track_db: trackDb,
        replaygain_track_peak: 0.5,
        replaygain_album_db: albumDb,
        replaygain_album_peak: albumPeak,
      }));
    const first = album('a', -3, 0.95, [-2, -4]);
    const second = album('b', 2.5, 0.6, [3, 1.5]);
    const queue = [...first, ...second];

    it("applies each album's own gain in a two-album queue", () => {
      const applied: number[] = [];
      const player = { setReplayGainLinear: (linear: number) => applied.push(linear), setReplayGainLimiter: () => {} };
      queue.forEach((track, index) => {
        applyReplayGainToPlayer({ player, track, queue, queueIndex: index, settings: { mode: 'album', limiterEnabled: false } });
      });
      expect(applied.map((linear) => 20 * Math.log10(linear))).toEqual([
        expect.closeTo(-3, 9), expect.closeTo(-3, 9), expect.closeTo(2.5, 9), expect.closeTo(2.5, 9),
      ]);
    });

    it('falls back to the track gain when the track has no album gain', () => {
      const single: PlaylistTrack = { ...loudTrack, replaygain_album_db: undefined };
      expect(resolveReplayGain(single, { mode: 'album', limiterEnabled: false })).toMatchObject({ source: 'track', gainDb: -6.5 });
    });

    it('auto: album gain inside an album run, track gain for a track on its own', () => {
      const loose: PlaylistTrack = { ...loudTrack, id: 'loose', replaygain_album_db: -9, replaygain_album_peak: 1 };
      const mixed = [first[0]!, first[1]!, loose, second[0]!];
      const settings: ReplayGainSettings = { mode: 'auto', limiterEnabled: false };
      expect(isPlayedAsAlbum(first[0]!, { queue: mixed, index: 0 })).toBe(true);
      expect(resolveReplayGain(first[1]!, settings, { queue: mixed, index: 1 })).toMatchObject({ source: 'album', gainDb: -3 });
      expect(resolveReplayGain(loose, settings, { queue: mixed, index: 2 })).toMatchObject({ source: 'track', gainDb: -6.5 });
      // A lone album track (neighbours from other albums) plays at its track gain.
      expect(resolveReplayGain(second[0]!, settings, { queue: mixed })).toMatchObject({ source: 'track' });
      // Without a queue there is nothing to compare: track gain.
      expect(resolveReplayGain(first[0]!, settings).source).toBe('track');
    });
  });

  it('applies tagged fixture gain and limiter settings to the real audio graph', async () => {
    const restoreAudioContext = installRecordingAudioContext();
    let player: Awaited<ReturnType<typeof createAudioBackend>> | undefined;

    try {
      const fixturePath = path.join(process.cwd(), 'tests/fixtures/replaygain-loud.flac');
      const fixture = fs.readFileSync(fixturePath);
      const metadata = await parseBuffer(new Uint8Array(fixture), {
        mimeType: 'audio/flac',
        path: fixturePath,
      });
      const tags = parseReplayGainFromCommon(metadata.common);
      const track: PlaylistTrack = {
        id: 'replaygain-fixture',
        name: 'replaygain-loud.flac',
        url: 'https://example.com/replaygain-loud.flac',
        ...replayGainTagsToTrackFields(tags),
      };
      const contextManager = new AudioContextManager();
      player = await createAudioBackend('web-audio', contextManager);

      applyReplayGainToPlayer({
        player,
        track,
        queue: [track],
        settings: { mode: 'track', limiterEnabled: true },
      });

      // Setters store state only; the graph opens at the track rate and applies it.
      expect(RecordingAudioContext.instances).toHaveLength(0);
      await contextManager.ensureForTrack({ sampleRate: 44100, channels: 2 });

      expect(RecordingAudioContext.instances).toHaveLength(1);
      const context = RecordingAudioContext.instances[0];
      const replayGainNode = context.gainNodes[0];
      const limiter = context.compressorNodes[0];
      const expectedLinear = dbToLinear(-6.5);

      expect(tags.trackDb).toBeCloseTo(-6.5, 1);
      expect(contextManager.getReplayGainLinear()).toBeCloseTo(expectedLinear, 6);
      expect(replayGainNode.gain.value).toBeCloseTo(expectedLinear, 6);
      expect(limiter.threshold.value).toBe(-1);
      expect(limiter.knee.value).toBe(0);
      expect(limiter.ratio.value).toBe(20);
      expect(limiter.attack.value).toBeCloseTo(0.003, 6);
      expect(limiter.release.value).toBeCloseTo(0.1, 6);
    } finally {
      player?.destroy();
      restoreAudioContext();
    }
  });
});
