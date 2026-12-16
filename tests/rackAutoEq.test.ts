import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { bandwidthToQ, formatAutoEq, parseAutoEq } from '../src/audio/rack/autoEq';
import { peqResponseDb, rbjCoeffs, biquadMagnitudeDb } from '../src/audio/rack/rackResponse';
import {
  defaultRackPreset, encodeRackPreset, normalizeRackPreset, PEQ_MAX_BANDS, type RackPreset,
} from '../src/audio/rack/rackPreset';

const FIXTURES = path.resolve(__dirname, 'fixtures/autoeq');
const hd650Text = readFileSync(path.join(FIXTURES, 'hd650-ParametricEQ.txt'), 'utf8');

/** tests/fixtures/autoeq/hd650.csv: frequency, equalization, parametric_eq. */
function publishedCurve(): { freqs: number[]; parametric: number[]; equalization: number[] } {
  const lines = readFileSync(path.join(FIXTURES, 'hd650.csv'), 'utf8').trim().split('\n').slice(1);
  const rows = lines.map((l) => l.split(',').map(Number));
  return { freqs: rows.map((r) => r[0]!), equalization: rows.map((r) => r[1]!), parametric: rows.map((r) => r[2]!) };
}

describe('AutoEQ ParametricEQ.txt import', () => {
  it('reads the published HD 650 file: pre-amp and ten filters', () => {
    const parsed = parseAutoEq(hd650Text);
    expect(parsed.preampDb).toBeCloseTo(-6.1, 6);
    expect(parsed.skipped).toEqual([]);
    expect(parsed.bands).toHaveLength(10);
    expect(parsed.bands[0]).toEqual({ type: 'lowshelf', frequency: 105, q: 0.7, gainDb: 6.4, enabled: true });
    expect(parsed.bands[1]).toEqual({ type: 'peak', frequency: 8800, q: 1.42, gainDb: 5.1, enabled: true });
    expect(parsed.bands[5]).toEqual({ type: 'highshelf', frequency: 10000, q: 0.7, gainDb: -2.1, enabled: true });
  });

  it("matches AutoEq's published parametric_eq curve (44.1 kHz) within the file's rounding", () => {
    const { bands } = parseAutoEq(hd650Text);
    const { freqs, parametric } = publishedCurve();
    const ours = peqResponseDb(bands, freqs, 44100);
    let worst = 0;
    freqs.forEach((_, i) => {
      worst = Math.max(worst, Math.abs(ours[i]! - parametric[i]!));
    });
    // The text rounds Fc to 1 Hz, gain to 0.1 dB and Q to 0.01 (AutoEq optimizes unrounded
    // values and prints the CSV at 0.01 dB): 10 filters × ≤ 0.05 dB of gain rounding.
    expect(worst).toBeLessThan(0.15);
    // And the shape is the same everywhere: mean error ~0.
    const mean = freqs.reduce((sum, _, i) => sum + (ours[i]! - parametric[i]!), 0) / freqs.length;
    expect(Math.abs(mean)).toBeLessThan(0.03);
  });

  it('reads Equalizer APO variants: OFF, BW Oct, shelves without Q, comma decimals, unknown types', () => {
    const parsed = parseAutoEq([
      '# comment line',
      'Preamp: -3,5 dB',
      'Filter 1: OFF PK Fc 1000 Hz Gain -2 dB Q 1',
      'Filter 2: ON PK Fc 200 Hz Gain 3 dB BW Oct 1',
      'Filter 3: ON LS Fc 80 Hz Gain 4 dB',
      'Filter 4: ON HPQ Fc 20 Hz Q 0.5',
      'Filter 5: ON LP Fc 18000 Hz',
      'Filter 6: ON NO Fc 60 Hz Q 30',
      'Filter 7: ON AP Fc 100 Hz Q 1',
      'Filter: ON PK Fc 3000 Hz Gain 1 dB Q 2',
    ].join('\r\n'));
    expect(parsed.preampDb).toBeCloseTo(-3.5, 6);
    expect(parsed.bands.map((b) => b.type)).toEqual(['peak', 'peak', 'lowshelf', 'highpass', 'lowpass', 'notch', 'peak']);
    expect(parsed.bands[0]!.enabled).toBe(false);
    expect(parsed.bands[1]!.q).toBeCloseTo(bandwidthToQ(1), 9);
    expect(bandwidthToQ(1)).toBeCloseTo(Math.SQRT2, 9);
    expect(parsed.bands[2]!.q).toBeCloseTo(Math.SQRT1_2, 9);
    expect(parsed.skipped).toEqual(['Filter 7: ON AP Fc 100 Hz Q 1']);
  });

  it('keeps at most 16 bands and reports the rest', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `Filter ${i + 1}: ON PK Fc ${100 + i} Hz Gain 1 dB Q 1`);
    const parsed = parseAutoEq(lines.join('\n'));
    expect(parsed.bands).toHaveLength(PEQ_MAX_BANDS);
    expect(parsed.skipped).toHaveLength(4);
  });

  it('rejects text with no filters', () => {
    expect(() => parseAutoEq('hello\nworld')).toThrow(/No parametric EQ filters/);
  });

  it('formats back to the same filters', () => {
    const parsed = parseAutoEq(hd650Text);
    const again = parseAutoEq(formatAutoEq(parsed.preampDb, parsed.bands));
    expect(again.preampDb).toBeCloseTo(parsed.preampDb, 6);
    expect(again.bands).toEqual(parsed.bands);
  });
});

describe('rack response (dsp_rbj_coeffs in TS)', () => {
  it('a shelf at Q 1/sqrt(2) is the Web Audio shelf (S = 1), and band types behave', () => {
    const rate = 48000;
    const shelf = rbjCoeffs('lowshelf', 100, Math.SQRT1_2, 6, rate);
    expect(biquadMagnitudeDb(shelf, 10, rate)).toBeCloseTo(6, 1);
    expect(biquadMagnitudeDb(shelf, 100, rate)).toBeCloseTo(3, 1);
    expect(biquadMagnitudeDb(shelf, 10000, rate)).toBeCloseTo(0, 2);
    const peak = rbjCoeffs('peak', 1000, 2, -6, rate);
    expect(biquadMagnitudeDb(peak, 1000, rate)).toBeCloseTo(-6, 6);
    const hp = rbjCoeffs('highpass', 100, Math.SQRT1_2, 0, rate);
    expect(biquadMagnitudeDb(hp, 100, rate)).toBeCloseTo(-3.01, 1);
    expect(biquadMagnitudeDb(hp, 10, rate)).toBeLessThan(-39);
    const notch = rbjCoeffs('notch', 60, 10, 0, rate);
    expect(biquadMagnitudeDb(notch, 60, rate)).toBeLessThan(-60);
  });
});

describe('rack preset object', () => {
  it('normalizes anything into a valid, clamped, versioned preset', () => {
    const p = normalizeRackPreset({
      version: 99,
      order: ['convolver', 'nope', 'convolver'],
      peq: { enabled: true, preampDb: 99, bands: [{ type: 'weird', frequency: 1, q: 0, gainDb: -99 }, null] },
      crossfeed: { enabled: true, cutHz: 10, feedDb: 'x' },
      convolver: { enabled: true, irId: '', gainDb: -100 },
    });
    expect(p.version).toBe(1);
    expect(p.order).toEqual(['convolver', 'peq', 'crossfeed']);
    expect(p.peq.preampDb).toBe(24);
    expect(p.peq.bands).toEqual([{ type: 'peak', frequency: 5, q: 0.025, gainDb: -24, enabled: true }]);
    expect(p.crossfeed).toEqual({ enabled: true, cutHz: 300, feedDb: 4.5 });
    expect(p.convolver).toEqual({ enabled: true, irId: null, gainDb: -48 });
    expect(normalizeRackPreset(null)).toEqual(defaultRackPreset());
  });

  it('encodes module and band codes for the worklet; a convolver without an IR stays off', () => {
    const preset: RackPreset = {
      ...defaultRackPreset(),
      order: ['convolver', 'peq', 'crossfeed'],
      peq: { enabled: true, preampDb: -2, bands: [{ type: 'highpass', frequency: 25, q: 0.5, gainDb: 0, enabled: true }] },
      crossfeed: { enabled: true, cutHz: 650, feedDb: 9.5 },
      convolver: { enabled: true, irId: null, gainDb: -3 },
    };
    const wire = encodeRackPreset(preset, { ab: true, trimDb: 40 });
    expect(wire.order).toEqual([2, 0, 1]);
    expect(wire.enabled).toEqual([1, 1, 0]);
    expect(wire.peq).toEqual([{ type: 4, frequency: 25, q: 0.5, gainDb: 0, enabled: true }]);
    expect(wire.ab).toBe(true);
    expect(wire.abTrimDb).toBe(24);
  });
});
