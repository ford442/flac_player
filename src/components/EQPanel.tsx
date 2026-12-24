import React from 'react';
import { DEFAULT_EQ_BANDS } from '../audio/EQChain';
import type { GaplessMode } from '../types/gapless';
import { BEAT_SYNC_BARS, DEFAULT_BEAT_SYNC_BARS, MAX_CROSSFADE_MS, MIN_CROSSFADE_MS } from '../types/gapless';
import { PREAMP_DB_MAX, PREAMP_DB_MIN, type ReplayGainMode } from '../utils/replayGain';
import type { LatencyMode, RenderSizeMode } from '../audio/sampleRatePolicy';
import type { AudioOutputInfo } from '../audio/AudioContextManager';
import type { OutputDeviceOption } from '../hooks/useAudioOutputInfo';
import { formatLufs, useLoudness } from '../hooks/useLoudness';
import { useAudioCapabilities } from './AudioCapabilitiesContext';

/** Output sink picker + read-only graph latency, composed in Player.tsx. */
export interface AudioOutputControls {
  /** '' = system default. */
  deviceId: string;
  deviceLabel: string;
  /** `AudioContext.setSinkId` exists. */
  sinkSupported: boolean;
  /** `navigator.mediaDevices.selectAudioOutput` exists. */
  pickerSupported: boolean;
  devices: OutputDeviceOption[];
  /** Outputs exist but their ids are hidden until a media permission (Chromium). */
  devicesHidden?: boolean;
  onRevealDevices?: () => void;
  onSelectOutputDevice: (deviceId?: string, label?: string) => Promise<void>;
  info: AudioOutputInfo | null;
  /** AudioContext renderSizeHint (callback quantum). Omitted → row hidden. */
  renderSize?: {
    mode: RenderSizeMode;
    /** Browser exposes `renderQuantumSize`; otherwise the hint is never sent. */
    supported: boolean;
    onChange: (mode: RenderSizeMode) => void;
  };
}

function formatMs(seconds: number | null): string {
  return seconds === null ? '—' : `${(seconds * 1000).toFixed(1)} ms`;
}

function formatDspEngine({ info }: AudioOutputControls): string {
  if (!info) return '—';
  return info.dspEngine === 'wasm' ? 'Worklet WASM' : 'Web Audio nodes';
}

function formatPitchHold(info: AudioOutputInfo | null): string {
  if (!info) return '—';
  const { by, unavailable, latency } = info.pitch;
  if (by === 'dsp-chain') return `Worklet WASM (+${Math.round(latency * 1000)} ms)`;
  if (by === 'element') return '<audio> element';
  return unavailable ? 'Unavailable (varispeed)' : 'Off';
}

/**
 * EBU R128 rows of the hi-fi readout, metered from the analysis ring
 * (loudnessMeter.ts). Its own component: only these rows re-render per reading.
 */
const LoudnessRows: React.FC = () => {
  const reading = useLoudness();
  const title = reading
    ? `EBU R128 (BS.1770-4) of the output after DSP, ${reading.channels} ch at ${reading.sampleRate} Hz`
    : 'Needs the dsp-chain worklet and cross-origin isolation (SharedArrayBuffer)';
  return (
    <>
      <dt className="text-gray-400">Momentary</dt>
      <dd className="font-mono text-purple-300" title={title} data-testid="lufs-momentary">
        {formatLufs(reading?.momentary, reading?.live)}
      </dd>
      <dt className="text-gray-400">Short-term</dt>
      <dd className="font-mono text-purple-300" title={title} data-testid="lufs-short-term">
        {formatLufs(reading?.shortTerm, reading?.live)}
      </dd>
    </>
  );
};

interface EQPanelProps {
  eqGains: number[];
  onBandChange: (index: number, gainDb: number) => void;
  onReset: () => void;
  playbackRate: number;
  onPlaybackRateChange: (rate: number) => void;
  /** Keep pitch at any speed (default on); off = varispeed. Omitted → no toggle. */
  preservePitch?: boolean;
  onPreservePitchChange?: (enabled: boolean) => void;
  gaplessMode: GaplessMode;
  onGaplessModeChange: (mode: GaplessMode) => void;
  crossfadeMs: number;
  onCrossfadeMsChange: (ms: number) => void;
  /** Bars a beat-synced fade lasts. Omitted → no picker. */
  beatSyncBars?: number;
  onBeatSyncBarsChange?: (bars: number) => void;
  replayGainMode: ReplayGainMode;
  onReplayGainModeChange: (mode: ReplayGainMode) => void;
  replayGainLimiter: boolean;
  onReplayGainLimiterChange: (enabled: boolean) => void;
  /** Pre-amp (dB) for tagged tracks. Omitted → no slider. */
  replayGainPreampDb?: number;
  onReplayGainPreampChange?: (db: number) => void;
  /** Gain (dB) for tracks without ReplayGain tags. Omitted → no slider. */
  replayGainUntaggedPreampDb?: number;
  onReplayGainUntaggedPreampChange?: (db: number) => void;
  latencyMode: LatencyMode;
  onLatencyModeChange: (mode: LatencyMode) => void;
  audioOutput?: AudioOutputControls;
  /** @deprecated kept for callers still passing the legacy toggle */
  crossfadeEnabled?: boolean;
  onCrossfadeChange?: (enabled: boolean) => void;
}

const SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];

const GAPLESS_OPTIONS: { mode: GaplessMode; label: string; hint: string }[] = [
  { mode: 'gapless', label: 'Gapless', hint: 'Sample-accurate handoff between tracks' },
  { mode: 'crossfade', label: 'Crossfade', hint: 'Equal-power overlap between tracks' },
  { mode: 'beat-sync', label: 'Beat sync', hint: 'Match the next track’s tempo and mix it in bar on bar' },
  { mode: 'off', label: 'Off', hint: 'Stop at track end, then load next' },
];

const REPLAYGAIN_OPTIONS: { mode: ReplayGainMode; label: string; hint: string }[] = [
  { mode: 'off', label: 'Off', hint: 'Play files at their original level' },
  { mode: 'track', label: 'Track', hint: 'Normalize each track to reference loudness' },
  { mode: 'album', label: 'Album', hint: "Use each track's own album gain (track gain when it has none)" },
  { mode: 'auto', label: 'Auto', hint: 'Album gain while the queue plays an album in order, track gain otherwise' },
];

function formatDb(db: number): string {
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

const LATENCY_OPTIONS: { mode: LatencyMode; label: string; hint: string }[] = [
  { mode: 'playback', label: 'Playback', hint: 'Higher buffering — library listening and streaming' },
  { mode: 'interactive', label: 'Interactive', hint: 'Lower latency — scrubbing, worklet, projectM' },
  { mode: 'balanced', label: 'Balanced', hint: 'Numeric hint (~30 ms) when the browser supports it' },
];

const RENDER_SIZE_OPTIONS: { mode: RenderSizeMode; label: string; hint: string }[] = [
  { mode: 'default', label: '128', hint: 'Web Audio default render quantum (option omitted)' },
  { mode: 'hardware', label: 'Hardware', hint: 'Match the device callback size — fewer worklet wakeups' },
  { mode: '256', label: '256', hint: '256-frame quantum' },
  { mode: '512', label: '512', hint: '512-frame quantum — most headroom for the worklet ring' },
];

export const EQPanel: React.FC<EQPanelProps> = ({
  eqGains,
  onBandChange,
  onReset,
  playbackRate,
  onPlaybackRateChange,
  preservePitch = true,
  onPreservePitchChange,
  gaplessMode,
  onGaplessModeChange,
  crossfadeMs,
  onCrossfadeMsChange,
  beatSyncBars = DEFAULT_BEAT_SYNC_BARS,
  onBeatSyncBarsChange,
  replayGainMode,
  onReplayGainModeChange,
  replayGainLimiter,
  onReplayGainLimiterChange,
  replayGainPreampDb,
  onReplayGainPreampChange,
  replayGainUntaggedPreampDb,
  onReplayGainUntaggedPreampChange,
  latencyMode,
  onLatencyModeChange,
  audioOutput,
}) => {
  const capabilities = useAudioCapabilities();
  const rateDisabled = !capabilities.playbackRate;
  // The backend (or the graph it plays into) cannot keep pitch: speed is varispeed here.
  const pitchHoldUnavailable = !capabilities.pitchHold || Boolean(audioOutput?.info?.pitch.unavailable);
  const pitchHeld = preservePitch && !pitchHoldUnavailable;
  const speedLabel = pitchHeld ? 'Speed' : 'Varispeed';
  const keepPitchLabelId = React.useId();
  return (
    <div className="eq-panel space-y-4 text-sm text-white">
      {/* EQ Section */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">
            Equalizer
          </span>
          <button
            onClick={onReset}
            className="text-xs text-purple-400 hover:text-purple-200 transition-colors"
            title="Reset all bands to 0 dB"
          >
            Reset
          </button>
        </div>

        <div className="flex gap-3 items-end justify-between">
          {DEFAULT_EQ_BANDS.map((band, i) => {
            const gain = eqGains[i] ?? 0;
            return (
              <div key={band.label} className="flex flex-col items-center gap-1 flex-1">
                <div className="relative flex flex-col items-center" style={{ height: 100 }}>
                  <input
                    type="range"
                    min={-12}
                    max={12}
                    step={0.5}
                    value={gain}
                    onChange={(e) => onBandChange(i, parseFloat(e.target.value))}
                    className="eq-slider"
                    style={{
                      writingMode: 'vertical-lr',
                      direction: 'rtl',
                      WebkitAppearance: 'slider-vertical',
                      width: 24,
                      height: 100,
                      cursor: 'pointer',
                      accentColor: gain >= 0 ? '#a78bfa' : '#f87171',
                    }}
                    title={`${band.label}: ${gain >= 0 ? '+' : ''}${gain.toFixed(1)} dB`}
                    aria-label={`${band.label} EQ band`}
                  />
                </div>
                <span
                  className="text-xs text-gray-400 text-center w-full truncate"
                  title={`${band.frequency >= 1000 ? (band.frequency / 1000) + 'k' : band.frequency} Hz`}
                >
                  {band.label}
                </span>
                <span className={`text-xs font-mono ${gain > 0 ? 'text-purple-300' : gain < 0 ? 'text-red-400' : 'text-gray-400'}`}>
                  {gain >= 0 ? '+' : ''}{gain.toFixed(1)}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Playback Speed */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-gray-400" data-testid="speed-label">
            {speedLabel}
          </span>
          <span className="text-xs font-mono text-purple-300">{playbackRate.toFixed(2)}×</span>
        </div>

        <input
          type="range"
          min={0.25}
          max={2.5}
          step={0.05}
          value={playbackRate}
          onChange={(e) => onPlaybackRateChange(parseFloat(e.target.value))}
          disabled={rateDisabled}
          className="w-full disabled:opacity-40"
          style={{ accentColor: '#a78bfa' }}
          aria-label={pitchHeld ? 'Playback speed' : 'Playback varispeed'}
          title={rateDisabled ? 'Speed control is unavailable in this output mode' : undefined}
        />

        <div className="flex gap-1 mt-1 flex-wrap">
          {SPEED_PRESETS.map(speed => (
            <button
              key={speed}
              onClick={() => onPlaybackRateChange(speed)}
              disabled={rateDisabled}
              className={`disabled:opacity-40 disabled:cursor-not-allowed px-2 py-0.5 rounded text-xs transition-colors ${
                Math.abs(playbackRate - speed) < 0.01
                  ? 'bg-purple-600 text-white'
                  : 'bg-white/10 text-gray-400 hover:bg-white/20 hover:text-white'
              }`}
            >
              {speed}×
            </button>
          ))}
        </div>

        {onPreservePitchChange && (
          <div className="flex items-center justify-between mt-2">
            <span id={keepPitchLabelId} className="text-xs text-gray-400">
              Keep pitch
              <span className="text-gray-400"> — off is varispeed (chipmunk)</span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={preservePitch}
              aria-labelledby={keepPitchLabelId}
              onClick={() => onPreservePitchChange(!preservePitch)}
              disabled={rateDisabled}
              className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                preservePitch ? 'bg-purple-600' : 'bg-white/20'
              }`}
            >
              <span
                aria-hidden="true"
                className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white transition-transform ${
                  preservePitch ? 'translate-x-4' : ''
                }`}
              />
            </button>
          </div>
        )}
        {preservePitch && pitchHoldUnavailable && !rateDisabled && (
          <p className="text-xs text-amber-300/90 mt-1" role="status">
            Pitch hold needs the DSP worklet (dsp-chain.wasm), which is not running here; speed changes pitch too.
          </p>
        )}
      </div>

      {/* ReplayGain / Loudness */}
      <div>
        <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">
          Loudness (ReplayGain)
        </span>
        <div className="flex gap-1 mt-2 flex-wrap">
          {REPLAYGAIN_OPTIONS.map(({ mode, label, hint }) => (
            <button
              key={mode}
              onClick={() => onReplayGainModeChange(mode)}
              className={`px-2 py-1 rounded text-xs transition-colors ${
                replayGainMode === mode
                  ? 'bg-purple-600 text-white'
                  : 'bg-white/10 text-gray-400 hover:bg-white/20 hover:text-white'
              }`}
              title={hint}
            >
              {label}
            </button>
          ))}
        </div>
        {replayGainMode !== 'off' && replayGainPreampDb !== undefined && onReplayGainPreampChange && (
          <div className="mt-3">
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs text-gray-400">Pre-amp (tagged tracks)</span>
              <span className="text-xs font-mono text-purple-300">{formatDb(replayGainPreampDb)}</span>
            </div>
            <input
              type="range"
              min={PREAMP_DB_MIN}
              max={PREAMP_DB_MAX}
              step={0.5}
              value={replayGainPreampDb}
              onChange={(e) => onReplayGainPreampChange(parseFloat(e.target.value))}
              className="w-full"
              style={{ accentColor: '#a78bfa' }}
              aria-label="ReplayGain pre-amp for tagged tracks in decibels"
              aria-valuetext={formatDb(replayGainPreampDb)}
            />
          </div>
        )}
        {replayGainMode !== 'off' && replayGainUntaggedPreampDb !== undefined && onReplayGainUntaggedPreampChange && (
          <div className="mt-3">
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs text-gray-400">Untagged tracks</span>
              <span className="text-xs font-mono text-purple-300">{formatDb(replayGainUntaggedPreampDb)}</span>
            </div>
            <input
              type="range"
              min={PREAMP_DB_MIN}
              max={PREAMP_DB_MAX}
              step={0.5}
              value={replayGainUntaggedPreampDb}
              onChange={(e) => onReplayGainUntaggedPreampChange(parseFloat(e.target.value))}
              className="w-full"
              style={{ accentColor: '#a78bfa' }}
              aria-label="Gain for tracks without ReplayGain tags in decibels"
              aria-valuetext={formatDb(replayGainUntaggedPreampDb)}
            />
          </div>
        )}
        <label className="flex items-center gap-2 mt-3 text-xs text-gray-400 cursor-pointer">
          <input
            type="checkbox"
            checked={replayGainLimiter}
            onChange={(e) => onReplayGainLimiterChange(e.target.checked)}
            className="accent-purple-500"
          />
          True-peak limiter (−1 dBTP, after EQ)
        </label>
        <p className="text-xs text-gray-400 mt-2">
          Order: ReplayGain + pre-amp → EQ → limiter → volume. Tag gain is clamped to ±12 dB, and a
          gain that would push the tagged peak past full scale is lowered, limiter or not.
          Crossfade overlap may briefly mismatch levels.
        </p>
      </div>

      {/* AudioContext latency */}
      <div>
        <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">
          Output latency
        </span>
        <div className="flex gap-1 mt-2 flex-wrap">
          {LATENCY_OPTIONS.map(({ mode, label, hint }) => (
            <button
              key={mode}
              onClick={() => onLatencyModeChange(mode)}
              className={`px-2 py-1 rounded text-xs transition-colors ${
                latencyMode === mode
                  ? 'bg-purple-600 text-white'
                  : 'bg-white/10 text-gray-400 hover:bg-white/20 hover:text-white'
              }`}
              title={hint}
            >
              {label}
            </button>
          ))}
        </div>
        {audioOutput?.renderSize && (
          <div className="mt-3">
            <span className="text-xs text-gray-400">Render quantum</span>
            <div className="flex gap-1 mt-1 flex-wrap">
              {RENDER_SIZE_OPTIONS.map(({ mode, label, hint }) => (
                <button
                  key={mode}
                  onClick={() => audioOutput.renderSize!.onChange(mode)}
                  disabled={!audioOutput.renderSize!.supported}
                  className={`px-2 py-1 rounded text-xs transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                    audioOutput.renderSize!.mode === mode
                      ? 'bg-purple-600 text-white'
                      : 'bg-white/10 text-gray-400 hover:bg-white/20 hover:text-white'
                  }`}
                  title={hint}
                >
                  {label}
                </button>
              ))}
            </div>
            {!audioOutput.renderSize.supported && (
              <p className="text-xs text-gray-400 mt-1">
                This browser has no <code>renderSizeHint</code>; the graph always runs 128-frame quanta.
              </p>
            )}
          </div>
        )}
        <p className="text-xs text-gray-400 mt-2">
          Recreates the shared AudioContext. Same-rate albums stay gapless; a rate, latency or
          render-quantum change may produce a brief audible gap. The WASM engine uses this shared
          AudioContext and output device too.
        </p>
        {audioOutput && (
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 mt-3 text-xs">
            <dt className="text-gray-400">Context rate</dt>
            <dd className="font-mono text-purple-300">
              {audioOutput.info ? `${audioOutput.info.sampleRate} Hz` : 'not open'}
            </dd>
            <dt className="text-gray-400">Base latency</dt>
            <dd className="font-mono text-purple-300">{formatMs(audioOutput.info?.baseLatency ?? null)}</dd>
            <dt className="text-gray-400">Output latency</dt>
            <dd className="font-mono text-purple-300">{formatMs(audioOutput.info?.outputLatency ?? null)}</dd>
            <dt className="text-gray-400">Render quantum</dt>
            <dd className="font-mono text-purple-300">
              {audioOutput.info?.renderQuantumSize != null
                ? `${audioOutput.info.renderQuantumSize} frames`
                : '128 frames'}
            </dd>
            <dt className="text-gray-400">Channels</dt>
            <dd className="font-mono text-purple-300">{audioOutput.info?.channelCount ?? '—'}</dd>
            <dt className="text-gray-400">EQ / limiter</dt>
            <dd
              className="font-mono text-purple-300"
              title="Who runs EQ, ReplayGain and the limiter. WASM = dsp_chain.h in the dsp-chain worklet; Web Audio = the node fallback."
            >
              {formatDspEngine(audioOutput)}
            </dd>
            <dt className="text-gray-400">Limiter look-ahead</dt>
            <dd
              className="font-mono text-purple-300"
              title="Delay the true-peak limiter adds while it is on (dsp_limiter.h); the Web Audio fallback has none."
            >
              {audioOutput.info?.limiterLatency ? formatMs(audioOutput.info.limiterLatency) : '—'}
            </dd>
            <dt className="text-gray-400">Pitch hold</dt>
            <dd
              className="font-mono text-purple-300"
              title="Who keeps the pitch at the current speed: dsp_stretch.h in the dsp-chain worklet, or the <audio> element."
            >
              {formatPitchHold(audioOutput.info)}
            </dd>
            <LoudnessRows />
          </dl>
        )}
      </div>

      {audioOutput && (
        <div>
          <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">
            Output device
          </span>
          {audioOutput.sinkSupported ? (
            <div className="flex gap-1 mt-2 flex-wrap items-center">
              {audioOutput.devices.length > 0 && (
                <select
                  value={audioOutput.deviceId}
                  onChange={(e) => {
                    const option = audioOutput.devices.find((d) => d.deviceId === e.target.value);
                    void audioOutput.onSelectOutputDevice(e.target.value, option?.label);
                  }}
                  className="flex-1 min-w-0 px-2 py-1 bg-white/10 border border-white/20 rounded text-xs text-white"
                >
                  <option value="">System default</option>
                  {audioOutput.devices.map((d) => (
                    <option key={d.deviceId} value={d.deviceId}>{d.label}</option>
                  ))}
                  {audioOutput.deviceId && !audioOutput.devices.some((d) => d.deviceId === audioOutput.deviceId) && (
                    <option value={audioOutput.deviceId}>{audioOutput.deviceLabel || 'Selected device'}</option>
                  )}
                </select>
              )}
              {audioOutput.pickerSupported && (
                <button
                  onClick={() => void audioOutput.onSelectOutputDevice()}
                  className="px-2 py-1 rounded text-xs bg-white/10 text-gray-300 hover:bg-white/20 hover:text-white"
                >
                  Choose…
                </button>
              )}
              {audioOutput.devicesHidden && audioOutput.devices.length === 0 && audioOutput.onRevealDevices && (
                <button
                  onClick={audioOutput.onRevealDevices}
                  className="px-2 py-1 rounded text-xs bg-white/10 text-gray-300 hover:bg-white/20 hover:text-white"
                  title="This browser lists output devices only after a microphone permission. The microphone is released at once; nothing is recorded."
                >
                  Show devices…
                </button>
              )}
              {audioOutput.devices.length === 0 && (
                <>
                  <span className="text-xs text-gray-300 truncate">
                    {audioOutput.deviceId ? audioOutput.deviceLabel || 'Selected device' : 'System default'}
                  </span>
                  {audioOutput.deviceId && (
                    <button
                      onClick={() => void audioOutput.onSelectOutputDevice('')}
                      className="px-2 py-1 rounded text-xs bg-white/10 text-gray-400 hover:bg-white/20 hover:text-white"
                    >
                      Reset
                    </button>
                  )}
                </>
              )}
            </div>
          ) : (
            <p className="text-xs text-gray-400 mt-2">
              This browser cannot route Web Audio to another device; the system default is used.
            </p>
          )}
        </div>
      )}

      {/* Gapless / Crossfade */}
      <div>
        <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">
          Queue transitions
        </span>
        <div className="flex gap-1 mt-2 flex-wrap">
          {GAPLESS_OPTIONS.map(({ mode, label, hint }) => (
            <button
              key={mode}
              onClick={() => onGaplessModeChange(mode)}
              disabled={
                (mode === 'gapless' && !capabilities.gapless) ||
                (mode === 'crossfade' && !capabilities.crossfade) ||
                (mode === 'beat-sync' && !capabilities.beatSync)
              }
              aria-pressed={gaplessMode === mode}
              className={`disabled:opacity-40 disabled:cursor-not-allowed px-2 py-1 rounded text-xs transition-colors ${
                gaplessMode === mode
                  ? 'bg-purple-600 text-white'
                  : 'bg-white/10 text-gray-400 hover:bg-white/20 hover:text-white'
              }`}
              title={hint}
            >
              {label}
            </button>
          ))}
        </div>
        {gaplessMode === 'beat-sync' && onBeatSyncBarsChange && (
          <div className="mt-3 flex items-center gap-2" role="group" aria-label="Beat-synced fade length">
            <span className="text-xs text-gray-400">Mix over</span>
            {BEAT_SYNC_BARS.map((bars) => (
              <button
                key={bars}
                onClick={() => onBeatSyncBarsChange(bars)}
                aria-pressed={beatSyncBars === bars}
                className={`px-2 py-1 rounded text-xs transition-colors ${
                  beatSyncBars === bars
                    ? 'bg-purple-600 text-white'
                    : 'bg-white/10 text-gray-400 hover:bg-white/20 hover:text-white'
                }`}
              >
                {bars} bars
              </button>
            ))}
          </div>
        )}
        {(gaplessMode === 'crossfade' || gaplessMode === 'beat-sync') && (
          <div className="mt-3">
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs text-gray-400">
                {gaplessMode === 'beat-sync' ? 'Fade duration without a beat match' : 'Fade duration'}
              </span>
              <span className="text-xs font-mono text-purple-300">{(crossfadeMs / 1000).toFixed(1)}s</span>
            </div>
            <input
              type="range"
              min={MIN_CROSSFADE_MS}
              max={MAX_CROSSFADE_MS}
              step={250}
              value={crossfadeMs}
              onChange={(e) => onCrossfadeMsChange(parseInt(e.target.value, 10))}
              className="w-full"
              style={{ accentColor: '#a78bfa' }}
              aria-label="Crossfade duration in milliseconds"
            />
          </div>
        )}
        <p className="text-xs text-gray-400 mt-2">
          {gaplessMode === 'gapless'
            ? 'Pre-buffers the next track: sample-exact on the Engine, within ~50 ms on Native streaming.'
            : gaplessMode === 'crossfade'
              ? 'Equal-power crossfade into the next track on both outputs.'
              : gaplessMode === 'beat-sync'
                ? capabilities.beatSync
                  ? 'Brings the next track to this one’s tempo (up to 8 %, its pitch moves with it), bar on bar, then lets it return to its own. Needs a steady beat in both tracks; otherwise it crossfades. The next track is downloaded ahead once to measure it.'
                  : 'Native streaming cannot match beats; it crossfades instead. Switch to the Engine output for beat sync.'
              : 'Tracks stop at the end before the next loads.'}
        </p>
      </div>
    </div>
  );
};

export default EQPanel;
