// The DSP rack's settings as one versioned object. Its C side is DspRackSettings in
// src/engine/dsp_graph.h: the dsp-chain worklet writes a preset with the rack_* setters
// and commits it as one snapshot (encodeRackPreset → dspChainMessages.ts DspRackWire), so
// a preset never applies half-way. Stored presets and the per-output-device memory live
// in the catalog (rackStore.ts); normalizeRackPreset() reads any stored version.
//
// Limits mirror the C headers (which clamp again): dsp_biquad.h, dsp_peq.h,
// dsp_crossfeed.h, dsp_convolver.h and dsp_graph.h.

import type { DspRackWire } from '../worklets/dspChainMessages';

export const RACK_PRESET_VERSION = 1;

export type RackModuleId = 'peq' | 'crossfeed' | 'convolver';
/** Default order; a preset's `order` is always a permutation of these. */
export const RACK_MODULES: readonly RackModuleId[] = ['peq', 'crossfeed', 'convolver'];
/** dsp_graph.h DspRackModule. */
export const RACK_MODULE_CODES: Readonly<Record<RackModuleId, number>> = { peq: 0, crossfeed: 1, convolver: 2 };

export type PeqBandType = 'lowshelf' | 'peak' | 'highshelf' | 'lowpass' | 'highpass' | 'notch';
export const PEQ_BAND_TYPES: readonly PeqBandType[] = ['peak', 'lowshelf', 'highshelf', 'lowpass', 'highpass', 'notch'];
/** dsp_biquad.h DspPeqType. */
export const PEQ_TYPE_CODES: Readonly<Record<PeqBandType, number>> = {
  lowshelf: 0,
  peak: 1,
  highshelf: 2,
  lowpass: 3,
  highpass: 4,
  notch: 5,
};
/** Band types whose gain is ignored (dsp_rbj_coeffs). */
export function peqTypeHasGain(type: PeqBandType): boolean {
  return type === 'peak' || type === 'lowshelf' || type === 'highshelf';
}

/** dsp_peq.h / dsp_biquad.h. */
export const PEQ_MAX_BANDS = 16;
export const PEQ_MIN_Q = 0.025;
export const PEQ_MAX_Q = 40;
export const PEQ_MAX_GAIN_DB = 24;
export const PEQ_MIN_HZ = 5;
/** The C side also clamps to just under Nyquist of the context rate. */
export const PEQ_MAX_HZ = 40_000;
export const PEQ_MAX_PREAMP_DB = 24;
/** dsp_crossfeed.h. */
export const CROSSFEED_MIN_HZ = 300;
export const CROSSFEED_MAX_HZ = 2000;
export const CROSSFEED_MIN_FEED_DB = 1;
export const CROSSFEED_MAX_FEED_DB = 15;
/** dsp_convolver.h DSP_CONV_BLOCK: the latency the convolver adds while it runs. */
export const CONVOLVER_BLOCK_FRAMES = 128;
/** dsp_convolver.h dsp_conv_set_gain. */
export const CONVOLVER_MIN_GAIN_DB = -48;
export const CONVOLVER_MAX_GAIN_DB = 24;
/** dsp_graph.h DSP_RACK_MAX_TRIM_DB. */
export const RACK_MAX_TRIM_DB = 24;

/** bs2b's presets: cut frequency and feed level. */
export const CROSSFEED_PRESETS = [
  { id: 'default', label: 'Default', cutHz: 700, feedDb: 4.5 },
  { id: 'cmoy', label: 'Chu Moy', cutHz: 700, feedDb: 6 },
  { id: 'jmeier', label: 'Jan Meier', cutHz: 650, feedDb: 9.5 },
] as const;

export interface PeqBand {
  type: PeqBandType;
  frequency: number;
  q: number;
  /** dB; ignored by low-pass, high-pass and notch. */
  gainDb: number;
  enabled: boolean;
}

export interface RackPreset {
  version: typeof RACK_PRESET_VERSION;
  /** Processing order (each module once). */
  order: RackModuleId[];
  peq: { enabled: boolean; preampDb: number; bands: PeqBand[] };
  crossfeed: { enabled: boolean; cutHz: number; feedDb: number };
  /** `irId` names a stored impulse response (rackStore.ts); null = none chosen. */
  convolver: { enabled: boolean; irId: string | null; gainDb: number };
}

export function defaultRackPreset(): RackPreset {
  return {
    version: RACK_PRESET_VERSION,
    order: [...RACK_MODULES],
    peq: { enabled: false, preampDb: 0, bands: [] },
    crossfeed: { enabled: false, cutHz: CROSSFEED_PRESETS[0].cutHz, feedDb: CROSSFEED_PRESETS[0].feedDb },
    convolver: { enabled: false, irId: null, gainDb: 0 },
  };
}

export function defaultPeqBand(frequency = 1000): PeqBand {
  return { type: 'peak', frequency, q: Math.SQRT1_2, gainDb: 0, enabled: true };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function normalizeBand(value: unknown): PeqBand | null {
  if (!isObject(value)) return null;
  const type = PEQ_BAND_TYPES.includes(value.type as PeqBandType) ? (value.type as PeqBandType) : 'peak';
  return {
    type,
    frequency: num(value.frequency, 1000, PEQ_MIN_HZ, PEQ_MAX_HZ),
    q: num(value.q, Math.SQRT1_2, PEQ_MIN_Q, PEQ_MAX_Q),
    gainDb: num(value.gainDb, 0, -PEQ_MAX_GAIN_DB, PEQ_MAX_GAIN_DB),
    enabled: value.enabled !== false,
  };
}

function normalizeOrder(value: unknown): RackModuleId[] {
  const order: RackModuleId[] = [];
  if (Array.isArray(value)) {
    for (const id of value) {
      if (RACK_MODULES.includes(id as RackModuleId) && !order.includes(id as RackModuleId)) order.push(id as RackModuleId);
    }
  }
  for (const id of RACK_MODULES) if (!order.includes(id)) order.push(id);
  return order;
}

/**
 * Any stored or imported value → a valid current preset (clamped, versioned). A preset
 * written by a newer version than this one is read field by field like any other: the
 * fields this version knows keep their meaning.
 */
export function normalizeRackPreset(value: unknown): RackPreset {
  const base = defaultRackPreset();
  if (!isObject(value)) return base;
  const peq = isObject(value.peq) ? value.peq : {};
  const crossfeed = isObject(value.crossfeed) ? value.crossfeed : {};
  const convolver = isObject(value.convolver) ? value.convolver : {};
  const bands = Array.isArray(peq.bands)
    ? peq.bands.map(normalizeBand).filter((b): b is PeqBand => b !== null).slice(0, PEQ_MAX_BANDS)
    : [];
  return {
    version: RACK_PRESET_VERSION,
    order: normalizeOrder(value.order),
    peq: {
      enabled: peq.enabled === true,
      preampDb: num(peq.preampDb, 0, -PEQ_MAX_PREAMP_DB, PEQ_MAX_PREAMP_DB),
      bands,
    },
    crossfeed: {
      enabled: crossfeed.enabled === true,
      cutHz: num(crossfeed.cutHz, base.crossfeed.cutHz, CROSSFEED_MIN_HZ, CROSSFEED_MAX_HZ),
      feedDb: num(crossfeed.feedDb, base.crossfeed.feedDb, CROSSFEED_MIN_FEED_DB, CROSSFEED_MAX_FEED_DB),
    },
    convolver: {
      enabled: convolver.enabled === true,
      irId: typeof convolver.irId === 'string' && convolver.irId ? convolver.irId : null,
      gainDb: num(convolver.gainDb, 0, CONVOLVER_MIN_GAIN_DB, CONVOLVER_MAX_GAIN_DB),
    },
  };
}

/** True when some module would change the signal (A/B has something to compare). */
export function isRackPresetActive(preset: RackPreset): boolean {
  return (preset.peq.enabled && (preset.peq.bands.some((b) => b.enabled) || preset.peq.preampDb !== 0))
    || preset.crossfeed.enabled
    || (preset.convolver.enabled && preset.convolver.irId !== null);
}

export interface RackRuntime {
  /** A/B: bypass every module and play `trimDb` instead (loudness matched). */
  ab: boolean;
  trimDb: number;
}

/** The worklet's form of a preset (dsp_graph.h DspRackSettings). */
export function encodeRackPreset(preset: RackPreset, runtime: RackRuntime = { ab: false, trimDb: 0 }): DspRackWire {
  const p = normalizeRackPreset(preset);
  const enabled = [0, 0, 0];
  enabled[RACK_MODULE_CODES.peq] = p.peq.enabled ? 1 : 0;
  enabled[RACK_MODULE_CODES.crossfeed] = p.crossfeed.enabled ? 1 : 0;
  enabled[RACK_MODULE_CODES.convolver] = p.convolver.enabled && p.convolver.irId !== null ? 1 : 0;
  return {
    order: p.order.map((id) => RACK_MODULE_CODES[id]),
    enabled,
    peqPreampDb: p.peq.preampDb,
    peq: p.peq.bands.map((b) => ({
      type: PEQ_TYPE_CODES[b.type],
      frequency: b.frequency,
      q: b.q,
      gainDb: b.gainDb,
      enabled: b.enabled,
    })),
    crossfeedHz: p.crossfeed.cutHz,
    crossfeedFeedDb: p.crossfeed.feedDb,
    convolverGainDb: p.convolver.gainDb,
    ab: runtime.ab,
    abTrimDb: Math.max(-RACK_MAX_TRIM_DB, Math.min(RACK_MAX_TRIM_DB, runtime.trimDb)),
  };
}
