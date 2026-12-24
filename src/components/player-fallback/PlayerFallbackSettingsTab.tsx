import React, { useEffect, useId, useState } from 'react';
import type { AudioOutputMode } from '../../types/audio';
import { EQPanel, type AudioOutputControls } from '../EQPanel';
import { CacheStatsPanel, StorageStatusPanel } from '../OfflineCachePanels';
import type { GaplessMode } from '../../types/gapless';
import type { ReplayGainMode } from '../../utils/replayGain';
import type { LatencyMode } from '../../audio/sampleRatePolicy';
import { useActions } from '../PlayerActionsContext';
import { useSettings, useTransport } from '../../player/selectors';
import { OutputModeOptions } from './OutputModeOptions';
import { TrackAnalysisPanel } from '../TrackAnalysisPanel';
import { RackPanel } from '../rack/RackPanel';
import {
  isCompatibilityVisualizerEnabled,
  setCompatibilityVisualizer,
  subscribeVisualizerPreference,
} from '../../visuals/rendererSelection';

export interface PlayerFallbackSettingsTabProps {
  eqGains: number[];
  setEQBandGain: (i: number, g: number) => void;
  resetEQ: () => void;
  playbackRate: number;
  setPlaybackRate: (r: number) => void;
  preservePitch: boolean;
  setPreservePitch: (enabled: boolean) => void;
  gaplessMode: GaplessMode;
  setGaplessMode: (mode: GaplessMode) => void;
  crossfadeMs: number;
  setCrossfadeMs: (ms: number) => void;
  beatSyncBars: number;
  setBeatSyncBars: (bars: number) => void;
  replayGainMode: ReplayGainMode;
  setReplayGainMode: (mode: ReplayGainMode) => void;
  replayGainLimiter: boolean;
  setReplayGainLimiter: (enabled: boolean) => void;
  replayGainPreampDb?: number;
  setReplayGainPreampDb?: (db: number) => void;
  replayGainUntaggedPreampDb?: number;
  setReplayGainUntaggedPreampDb?: (db: number) => void;
  latencyMode: LatencyMode;
  setLatencyMode: (mode: LatencyMode) => void;
  audioOutput: AudioOutputControls;
  onClearCache: () => void;
}

export const PlayerFallbackSettingsTab: React.FC<PlayerFallbackSettingsTabProps> = ({
  eqGains, setEQBandGain, resetEQ, playbackRate, setPlaybackRate, preservePitch, setPreservePitch,
  gaplessMode, setGaplessMode, crossfadeMs, setCrossfadeMs, beatSyncBars, setBeatSyncBars,
  replayGainMode, setReplayGainMode, replayGainLimiter, setReplayGainLimiter,
  replayGainPreampDb, setReplayGainPreampDb, replayGainUntaggedPreampDb, setReplayGainUntaggedPreampDb,
  latencyMode, setLatencyMode, audioOutput,
  onClearCache,
}) => {
  const id = useId();
  const outputMode = useSettings((st) => st.outputMode);
  const playbackPath = useTransport((t) => t.playbackPath);
  const { setOutputMode } = useActions();
  const [compatibilityVisualizer, setCompatibilityVisualizerState] = useState(
    () => isCompatibilityVisualizerEnabled(),
  );

  useEffect(() => subscribeVisualizerPreference(() => {
    setCompatibilityVisualizerState(isCompatibilityVisualizerEnabled());
  }), []);

  return (
    <div className="flex-1 overflow-auto p-6">
      <div className="max-w-lg mx-auto space-y-8">
        <h2 className="text-xl font-semibold">Audio Settings</h2>
        <div className="bg-white/5 rounded-xl p-5 border border-white/10">
          <EQPanel eqGains={eqGains} onBandChange={setEQBandGain} onReset={resetEQ}
            playbackRate={playbackRate} onPlaybackRateChange={setPlaybackRate}
            preservePitch={preservePitch} onPreservePitchChange={setPreservePitch}
            gaplessMode={gaplessMode} onGaplessModeChange={setGaplessMode}
            crossfadeMs={crossfadeMs} onCrossfadeMsChange={setCrossfadeMs}
            beatSyncBars={beatSyncBars} onBeatSyncBarsChange={setBeatSyncBars}
            replayGainMode={replayGainMode} onReplayGainModeChange={setReplayGainMode}
            replayGainLimiter={replayGainLimiter} onReplayGainLimiterChange={setReplayGainLimiter}
            replayGainPreampDb={replayGainPreampDb} onReplayGainPreampChange={setReplayGainPreampDb}
            replayGainUntaggedPreampDb={replayGainUntaggedPreampDb}
            onReplayGainUntaggedPreampChange={setReplayGainUntaggedPreampDb}
            latencyMode={latencyMode} onLatencyModeChange={setLatencyMode}
            audioOutput={audioOutput} />
        </div>
        <div className="bg-white/5 rounded-xl p-5 border border-white/10">
          <RackPanel deviceLabel={audioOutput.deviceId ? audioOutput.deviceLabel : ''} />
        </div>
        <div className="bg-white/5 rounded-xl p-5 border border-white/10 space-y-3">
          <label htmlFor={`${id}-engine`} className="block text-xs font-semibold uppercase tracking-wider text-gray-400">Audio Engine</label>
          <select id={`${id}-engine`} value={outputMode} onChange={(e) => setOutputMode(e.target.value as AudioOutputMode)}
            className="w-full px-3 py-2 bg-white/10 border border-white/20 rounded-lg text-sm text-white">
            <OutputModeOptions />
          </select>
          {playbackPath && (
            <div className="text-xs text-cyan-300/90 bg-cyan-950/30 border border-cyan-500/20 rounded-lg px-3 py-2" role="status">
              <span className="font-semibold">{playbackPath.label}</span>
              <span className="text-gray-400"> — {playbackPath.detail}</span>
            </div>
          )}
          <p className="text-xs text-gray-400">
            Engine: every track is decoded and resampled in a worker and played by a two-deck
            mixer — FLAC streams as it downloads, gapless (sample-exact) and crossfades work for
            every format, local files included. Native streaming plays remote files through the
            browser&apos;s own &lt;audio&gt; element. Listening rooms always use native streaming.
          </p>
        </div>
        <div className="bg-white/5 rounded-xl p-5 border border-white/10 space-y-3">
          <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">Visualizer</span>
          <label className="flex items-start gap-3 text-sm text-white cursor-pointer">
            <input
              type="checkbox"
              className="mt-1"
              checked={compatibilityVisualizer}
              onChange={(e) => setCompatibilityVisualizer(e.target.checked)}
            />
            <span>
              <span className="font-medium">Compatibility visualizer</span>
              <span className="block text-xs text-gray-400 mt-1">
                Use WebGL2 ShaderGUI when WebGPU is missing (Safari / some Firefox).
                Default remains WebGPU or a fatal visualizer panel — this does not auto-fall through.
                While active, the visualizer shows a “WebGL2 compatibility renderer — not WebGPU” badge. Also available as <code>?webgl2=1</code>.
              </span>
            </span>
          </label>
        </div>
        <div className="bg-white/5 rounded-xl p-5 border border-white/10 space-y-3">
          <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">Track analysis</span>
          <p className="text-xs text-gray-400">
            In the background, the player reads each track&apos;s tags and cover art and measures
            its length, loudness (EBU R128), waveform, tempo, beat grid and key. Tracks without ReplayGain tags get
            ReplayGain 2.0 gains from the measurement. Playback always comes first.
          </p>
          <TrackAnalysisPanel />
        </div>
        <div className="bg-white/5 rounded-xl p-5 border border-white/10 space-y-3">
          <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">Offline</span>
          <p className="text-xs text-gray-400">
            The library catalog is kept on this device, so it browses and filters offline.
            Recently played tracks are cached automatically (up to 500 MB, LRU eviction);
            you can also download individual tracks from the library.
          </p>
          <CacheStatsPanel onClearAll={onClearCache} />
          <StorageStatusPanel />
        </div>
      </div>
    </div>
  );
};
