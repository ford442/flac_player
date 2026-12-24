/**
 * useAudioSettings – persisted EQ, playback-speed, gapless, ReplayGain, latency,
 * and output-device state.
 */

import { useState, useCallback, useEffect, useMemo } from 'react';
import {
  DEFAULT_EQ_BANDS,
} from '../audio/EQChain';
import {
  BEAT_SYNC_BARS,
  DEFAULT_BEAT_SYNC_BARS,
  DEFAULT_CROSSFADE_MS,
  DEFAULT_GAPLESS_MODE,
  GAPLESS_MODES,
  type GaplessMode,
  type GaplessSettings,
} from '../types/gapless';
import {
  DEFAULT_REPLAYGAIN_MODE,
  PREAMP_DB_MAX,
  PREAMP_DB_MIN,
  REPLAYGAIN_MODES,
  type ReplayGainMode,
  type ReplayGainSettings,
} from '../utils/replayGain';
import {
  DEFAULT_LATENCY_MODE,
  DEFAULT_RENDER_SIZE_MODE,
  isLatencyMode,
  isRenderSizeMode,
  type LatencyMode,
  type RenderSizeMode,
} from '../audio/sampleRatePolicy';

const EQ_STORAGE_KEY = 'flac_player_eq_gains';
const SPEED_STORAGE_KEY = 'flac_player_playback_rate';
const PRESERVE_PITCH_KEY = 'flac_player_preserve_pitch';
const CROSSFADE_KEY = 'flac_player_crossfade';
const GAPLESS_MODE_KEY = 'flac_player_gapless_mode';
const CROSSFADE_MS_KEY = 'flac_player_crossfade_ms';
const BEAT_SYNC_BARS_KEY = 'flac_player_beat_sync_bars';
const REPLAYGAIN_MODE_KEY = 'flac_player_replaygain_mode';
const REPLAYGAIN_LIMITER_KEY = 'flac_player_replaygain_limiter';
const REPLAYGAIN_PREAMP_KEY = 'flac_player_replaygain_preamp';
const REPLAYGAIN_UNTAGGED_PREAMP_KEY = 'flac_player_replaygain_untagged_preamp';
const LATENCY_MODE_KEY = 'flac_player_latency_mode';
const OUTPUT_DEVICE_KEY = 'flac_player_output_device';
const RENDER_SIZE_KEY = 'flac_player_render_size';

/** Persisted output sink. `id === ''` is the system default. */
export interface OutputDeviceSetting {
  id: string;
  label: string;
}

export const DEFAULT_OUTPUT_DEVICE: OutputDeviceSetting = { id: '', label: '' };

type MediaDevicesWithOutputPicker = MediaDevices & {
  selectAudioOutput?: (options?: { deviceId?: string }) => Promise<MediaDeviceInfo>;
};

export function isOutputPickerSupported(): boolean {
  const devices = (typeof navigator !== 'undefined'
    ? navigator.mediaDevices
    : undefined) as MediaDevicesWithOutputPicker | undefined;
  return typeof devices?.selectAudioOutput === 'function';
}

function loadStoredEQ(): number[] {
  try {
    const raw = localStorage.getItem(EQ_STORAGE_KEY);
    if (!raw) return DEFAULT_EQ_BANDS.map(() => 0);
    const parsed = JSON.parse(raw) as number[];
    if (Array.isArray(parsed) && parsed.length === DEFAULT_EQ_BANDS.length) return parsed;
  } catch { /* ignore */ }
  return DEFAULT_EQ_BANDS.map(() => 0);
}

function loadStoredRate(): number {
  try {
    const v = parseFloat(localStorage.getItem(SPEED_STORAGE_KEY) || '1');
    return isNaN(v) ? 1 : Math.max(0.25, Math.min(4, v));
  } catch {
    return 1;
  }
}

function loadStoredGaplessMode(): GaplessMode {
  try {
    const stored = localStorage.getItem(GAPLESS_MODE_KEY);
    const known = GAPLESS_MODES.find((mode) => mode === stored);
    if (known) return known;
    const legacy = localStorage.getItem(CROSSFADE_KEY);
    if (legacy === 'true') return 'crossfade';
    if (legacy === 'false') return 'off';
  } catch { /* ignore */ }
  return DEFAULT_GAPLESS_MODE;
}

function loadStoredCrossfadeMs(): number {
  try {
    const raw = parseInt(localStorage.getItem(CROSSFADE_MS_KEY) || String(DEFAULT_CROSSFADE_MS), 10);
    if (!Number.isFinite(raw)) return DEFAULT_CROSSFADE_MS;
    return Math.max(0, Math.min(12000, raw));
  } catch {
    return DEFAULT_CROSSFADE_MS;
  }
}

function loadStoredBeatSyncBars(): number {
  try {
    const raw = Number(localStorage.getItem(BEAT_SYNC_BARS_KEY));
    return BEAT_SYNC_BARS.find((bars) => bars === raw) ?? DEFAULT_BEAT_SYNC_BARS;
  } catch {
    return DEFAULT_BEAT_SYNC_BARS;
  }
}

function loadStoredReplayGainMode(): ReplayGainMode {
  try {
    const stored = localStorage.getItem(REPLAYGAIN_MODE_KEY);
    if ((REPLAYGAIN_MODES as readonly string[]).includes(stored ?? '')) return stored as ReplayGainMode;
  } catch { /* ignore */ }
  return DEFAULT_REPLAYGAIN_MODE;
}

/** Default on: the speed control changes tempo only; 'false' is the varispeed (chipmunk) toggle. */
function loadStoredPreservePitch(): boolean {
  try {
    return localStorage.getItem(PRESERVE_PITCH_KEY) !== 'false';
  } catch {
    return true;
  }
}

function loadStoredReplayGainLimiter(): boolean {
  try {
    return localStorage.getItem(REPLAYGAIN_LIMITER_KEY) === 'true';
  } catch {
    return true;
  }
}

function clampPreamp(db: number): number {
  return Math.max(PREAMP_DB_MIN, Math.min(PREAMP_DB_MAX, Math.round(db * 2) / 2));
}

function loadStoredPreamp(key: string): number {
  try {
    const raw = Number(localStorage.getItem(key));
    return Number.isFinite(raw) ? clampPreamp(raw) : 0;
  } catch {
    return 0;
  }
}

function loadStoredLatencyMode(): LatencyMode {
  try {
    const stored = localStorage.getItem(LATENCY_MODE_KEY);
    if (isLatencyMode(stored)) return stored;
  } catch { /* ignore */ }
  return DEFAULT_LATENCY_MODE;
}

function loadStoredRenderSizeMode(): RenderSizeMode {
  try {
    const stored = localStorage.getItem(RENDER_SIZE_KEY);
    if (isRenderSizeMode(stored)) return stored;
  } catch { /* ignore */ }
  return DEFAULT_RENDER_SIZE_MODE;
}

function loadStoredOutputDevice(): OutputDeviceSetting {
  try {
    const raw = localStorage.getItem(OUTPUT_DEVICE_KEY);
    if (!raw) return DEFAULT_OUTPUT_DEVICE;
    const parsed = JSON.parse(raw) as Partial<OutputDeviceSetting>;
    if (typeof parsed.id === 'string') {
      return { id: parsed.id, label: typeof parsed.label === 'string' ? parsed.label : '' };
    }
  } catch { /* ignore */ }
  return DEFAULT_OUTPUT_DEVICE;
}

export interface AudioSettingsHook {
  eqGains: number[];
  setEQBandGain: (index: number, gainDb: number) => void;
  resetEQ: () => void;
  playbackRate: number;
  setPlaybackRate: (rate: number) => void;
  /** Keep the original pitch at any speed (default); false = varispeed, pitch follows speed. */
  preservePitch: boolean;
  setPreservePitch: (enabled: boolean) => void;
  /** @deprecated Use gaplessMode — kept for existing call sites during migration */
  crossfadeEnabled: boolean;
  setCrossfadeEnabled: (enabled: boolean) => void;
  gaplessMode: GaplessMode;
  setGaplessMode: (mode: GaplessMode) => void;
  crossfadeMs: number;
  setCrossfadeMs: (ms: number) => void;
  /** Length of a beat-synced fade, bars (BEAT_SYNC_BARS). */
  beatSyncBars: number;
  setBeatSyncBars: (bars: number) => void;
  gaplessSettings: GaplessSettings;
  replayGainMode: ReplayGainMode;
  setReplayGainMode: (mode: ReplayGainMode) => void;
  replayGainLimiter: boolean;
  setReplayGainLimiter: (enabled: boolean) => void;
  /** dB added to tagged tracks' ReplayGain (0.5 dB steps, ±12). */
  replayGainPreampDb: number;
  setReplayGainPreampDb: (db: number) => void;
  /** dB applied to tracks without ReplayGain tags (0.5 dB steps, ±12). */
  replayGainUntaggedPreampDb: number;
  setReplayGainUntaggedPreampDb: (db: number) => void;
  replayGainSettings: ReplayGainSettings;
  latencyMode: LatencyMode;
  setLatencyMode: (mode: LatencyMode) => void;
  /** AudioContext renderSizeHint (Chromium); ignored where unsupported. */
  renderSizeMode: RenderSizeMode;
  setRenderSizeMode: (mode: RenderSizeMode) => void;
  outputDevice: OutputDeviceSetting;
  /**
   * `undefined` opens the browser output picker (`selectAudioOutput`);
   * a device id selects it directly; `''` restores the system default.
   */
  onSelectOutputDevice: (deviceId?: string, label?: string) => Promise<void>;
}

export function useAudioSettings(): AudioSettingsHook {
  const [eqGains, setEqGains] = useState<number[]>(loadStoredEQ);
  const [playbackRate, setPlaybackRateState] = useState<number>(loadStoredRate);
  const [preservePitch, setPreservePitch] = useState<boolean>(loadStoredPreservePitch);
  const [gaplessMode, setGaplessModeState] = useState<GaplessMode>(loadStoredGaplessMode);
  const [crossfadeMs, setCrossfadeMsState] = useState<number>(loadStoredCrossfadeMs);
  const [beatSyncBars, setBeatSyncBars] = useState<number>(loadStoredBeatSyncBars);
  const [replayGainMode, setReplayGainModeState] = useState<ReplayGainMode>(loadStoredReplayGainMode);
  const [replayGainLimiter, setReplayGainLimiterState] = useState<boolean>(loadStoredReplayGainLimiter);
  const [replayGainPreampDb, setPreampState] = useState<number>(() => loadStoredPreamp(REPLAYGAIN_PREAMP_KEY));
  const [replayGainUntaggedPreampDb, setUntaggedPreampState] = useState<number>(
    () => loadStoredPreamp(REPLAYGAIN_UNTAGGED_PREAMP_KEY),
  );
  const [latencyMode, setLatencyModeState] = useState<LatencyMode>(loadStoredLatencyMode);
  const [renderSizeMode, setRenderSizeMode] = useState<RenderSizeMode>(loadStoredRenderSizeMode);
  const [outputDevice, setOutputDevice] = useState<OutputDeviceSetting>(loadStoredOutputDevice);

  useEffect(() => {
    try { localStorage.setItem(EQ_STORAGE_KEY, JSON.stringify(eqGains)); } catch { /* quota */ }
  }, [eqGains]);

  useEffect(() => {
    try { localStorage.setItem(SPEED_STORAGE_KEY, String(playbackRate)); } catch { /* quota */ }
  }, [playbackRate]);

  useEffect(() => {
    try { localStorage.setItem(PRESERVE_PITCH_KEY, String(preservePitch)); } catch { /* quota */ }
  }, [preservePitch]);

  useEffect(() => {
    try {
      localStorage.setItem(GAPLESS_MODE_KEY, gaplessMode);
      localStorage.setItem(CROSSFADE_KEY, String(gaplessMode === 'crossfade'));
    } catch { /* quota */ }
  }, [gaplessMode]);

  useEffect(() => {
    try { localStorage.setItem(CROSSFADE_MS_KEY, String(crossfadeMs)); } catch { /* quota */ }
  }, [crossfadeMs]);

  useEffect(() => {
    try { localStorage.setItem(BEAT_SYNC_BARS_KEY, String(beatSyncBars)); } catch { /* quota */ }
  }, [beatSyncBars]);

  useEffect(() => {
    try { localStorage.setItem(REPLAYGAIN_MODE_KEY, replayGainMode); } catch { /* quota */ }
  }, [replayGainMode]);

  useEffect(() => {
    try { localStorage.setItem(REPLAYGAIN_LIMITER_KEY, String(replayGainLimiter)); } catch { /* quota */ }
  }, [replayGainLimiter]);

  useEffect(() => {
    try { localStorage.setItem(REPLAYGAIN_PREAMP_KEY, String(replayGainPreampDb)); } catch { /* quota */ }
  }, [replayGainPreampDb]);

  useEffect(() => {
    try { localStorage.setItem(REPLAYGAIN_UNTAGGED_PREAMP_KEY, String(replayGainUntaggedPreampDb)); } catch { /* quota */ }
  }, [replayGainUntaggedPreampDb]);

  useEffect(() => {
    try { localStorage.setItem(LATENCY_MODE_KEY, latencyMode); } catch { /* quota */ }
  }, [latencyMode]);

  useEffect(() => {
    try { localStorage.setItem(RENDER_SIZE_KEY, renderSizeMode); } catch { /* quota */ }
  }, [renderSizeMode]);

  useEffect(() => {
    try { localStorage.setItem(OUTPUT_DEVICE_KEY, JSON.stringify(outputDevice)); } catch { /* quota */ }
  }, [outputDevice]);

  const setEQBandGain = useCallback((index: number, gainDb: number) => {
    setEqGains(prev => {
      const next = [...prev];
      next[index] = Math.max(-12, Math.min(12, gainDb));
      return next;
    });
  }, []);

  const resetEQ = useCallback(() => {
    setEqGains(DEFAULT_EQ_BANDS.map(() => 0));
  }, []);

  const setPlaybackRate = useCallback((rate: number) => {
    setPlaybackRateState(Math.max(0.25, Math.min(4.0, rate)));
  }, []);

  const setGaplessMode = useCallback((mode: GaplessMode) => {
    setGaplessModeState(mode);
  }, []);

  const setCrossfadeMs = useCallback((ms: number) => {
    setCrossfadeMsState(Math.max(0, Math.min(12000, ms)));
  }, []);

  const setCrossfadeEnabled = useCallback((enabled: boolean) => {
    setGaplessModeState(enabled ? 'crossfade' : 'off');
  }, []);

  const setReplayGainMode = useCallback((mode: ReplayGainMode) => {
    setReplayGainModeState(mode);
  }, []);

  const setReplayGainLimiter = useCallback((enabled: boolean) => {
    setReplayGainLimiterState(enabled);
  }, []);

  const setReplayGainPreampDb = useCallback((db: number) => {
    setPreampState(clampPreamp(db));
  }, []);

  const setReplayGainUntaggedPreampDb = useCallback((db: number) => {
    setUntaggedPreampState(clampPreamp(db));
  }, []);

  const setLatencyMode = useCallback((mode: LatencyMode) => {
    setLatencyModeState(mode);
  }, []);

  const onSelectOutputDevice = useCallback(async (deviceId?: string, label?: string) => {
    if (deviceId !== undefined) {
      setOutputDevice(deviceId === '' ? DEFAULT_OUTPUT_DEVICE : { id: deviceId, label: label ?? '' });
      return;
    }
    const devices = navigator.mediaDevices as MediaDevicesWithOutputPicker | undefined;
    if (typeof devices?.selectAudioOutput !== 'function') return;
    try {
      const picked = await devices.selectAudioOutput();
      setOutputDevice({ id: picked.deviceId, label: picked.label });
    } catch (err) {
      // NotAllowedError when the user dismisses the picker: keep the current sink.
      console.warn('[useAudioSettings] selectAudioOutput failed', err);
    }
  }, []);

  // Stable objects: the engine receives them in an effect keyed on identity.
  const gaplessSettings = useMemo<GaplessSettings>(
    () => ({ mode: gaplessMode, crossfadeMs, beatSyncBars }),
    [gaplessMode, crossfadeMs, beatSyncBars],
  );
  const replayGainSettings = useMemo<ReplayGainSettings>(
    () => ({
      mode: replayGainMode,
      limiterEnabled: replayGainLimiter,
      preampDb: replayGainPreampDb,
      untaggedPreampDb: replayGainUntaggedPreampDb,
    }),
    [replayGainMode, replayGainLimiter, replayGainPreampDb, replayGainUntaggedPreampDb],
  );

  return {
    eqGains,
    setEQBandGain,
    resetEQ,
    playbackRate,
    setPlaybackRate,
    preservePitch,
    setPreservePitch,
    crossfadeEnabled: gaplessMode === 'crossfade',
    setCrossfadeEnabled,
    gaplessMode,
    setGaplessMode,
    crossfadeMs,
    setCrossfadeMs,
    beatSyncBars,
    setBeatSyncBars,
    gaplessSettings,
    replayGainMode,
    setReplayGainMode,
    replayGainLimiter,
    setReplayGainLimiter,
    replayGainPreampDb,
    setReplayGainPreampDb,
    replayGainUntaggedPreampDb,
    setReplayGainUntaggedPreampDb,
    replayGainSettings,
    latencyMode,
    setLatencyMode,
    renderSizeMode,
    setRenderSizeMode,
    outputDevice,
    onSelectOutputDevice,
  };
}
