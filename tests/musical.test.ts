// Keys, the Camelot wheel, what mixes with what, tap tempo, and the beat-sync planner.
import { describe, expect, it } from 'vitest';
import {
  addTap, CAMELOT_KEYS, camelotCode, camelotDistance, effectiveTempo, formatBpm, harmonicMatches, keyName, parseKey,
  TAP_RESET_MS, tappedTempo, tempoDistance, type BeatGrid,
} from '../src/analysis/musical';
import { MAX_BEND, planBeatSync } from '../src/audio/engine/beatSync';

const grid = (bpm: number, extra: Partial<BeatGrid> = {}): BeatGrid => ({
  period: 60 / bpm, firstBeat: 0.1, firstDownbeat: 0.1, lastBeat: 238, confidence: 0.9, drift: false, ...extra,
});

describe('keys and the Camelot wheel', () => {
  it('maps the published wheel', () => {
    const wheel: Record<string, string> = {
      C: '8B', Am: '8A', G: '9B', Em: '9A', D: '10B', Bm: '10A', A: '11B', 'F#m': '11A', E: '12B', 'C#m': '12A', B: '1B', 'G#m': '1A',
      'F#': '2B', Ebm: '2A', Db: '3B', Bbm: '3A', Ab: '4B', Fm: '4A', Eb: '5B', Cm: '5A', Bb: '6B', Gm: '6A', F: '7B', Dm: '7A',
    };
    for (let tonic = 0; tonic < 12; tonic++) {
      for (const minor of [false, true]) expect(camelotCode(tonic, minor)).toBe(wheel[keyName(tonic, minor)]);
    }
    expect(CAMELOT_KEYS.map((k) => k.camelot).slice(0, 4)).toEqual(['1A', '1B', '2A', '2B']);
    expect(new Set(CAMELOT_KEYS.map((k) => k.camelot)).size).toBe(24);
  });

  it('reads keys as other people write them', () => {
    for (const text of ['Am', 'a minor', 'A min', '8A', '08a', ' 8 A ']) expect(parseKey(text)).toMatchObject({ key: 'Am', camelot: '8A' });
    expect(parseKey('B♭')).toMatchObject({ key: 'Bb', camelot: '6B' });
    expect(parseKey('A#m')).toMatchObject({ key: 'Bbm' });
    expect(parseKey('Cb major')).toMatchObject({ key: 'B' });
    for (const text of ['', undefined, 'H', '13A', '0A', 'unknown']) expect(parseKey(text)).toBeNull();
  });

  it('knows neighbours, the relative key and the wrap-around', () => {
    expect(camelotDistance('8A', '8A')).toBe(0);
    for (const near of ['7A', '9A', '8B']) expect(camelotDistance('8A', near)).toBe(1);
    for (const far of ['9B', '7B', '10A', '2A', '']) expect(camelotDistance('8A', far)).toBeNull();
    expect(camelotDistance('12B', '1B')).toBe(1);
    expect(camelotDistance('1A', '12A')).toBe(1);
  });
});

describe('harmonic next', () => {
  it('takes one key step and 6 % tempo, half and double time included, the closest first', () => {
    const t = (id: string, bpm?: number, camelot?: string) => ({ id, bpm, camelot });
    const library = [
      t('step', 128, '9A'), t('same', 129, '8A'), t('half', 64, '8A'), t('fast', 135.6, '8B'), t('too-fast', 136.5, '8A'),
      t('wrong-key', 128, '3A'), t('no-bpm', undefined, '8A'), t('no-key', 128),
    ];
    expect(harmonicMatches({ bpm: 128, camelot: '8A' }, library, 9).map((x) => x.id)).toEqual(['half', 'same', 'step', 'fast']);
    expect(harmonicMatches({ bpm: 128, camelot: '8A' }, library, 1)).toHaveLength(1);
    expect(harmonicMatches({ bpm: 128 }, library, 9)).toEqual([]);
    expect(tempoDistance(87, 174)).toBeCloseTo(0, 9);
  });
});

describe('tap tempo', () => {
  it('averages a jittery run and starts over after a pause', () => {
    const jitter = [0, 12, -9, 4, -14, 8, 2, -6];
    let taps: number[] = [];
    jitter.forEach((j, i) => { taps = addTap(taps, 1000 + i * 500 + j); });
    expect(tappedTempo(taps)!).toBeCloseTo(120, 0);
    expect(tappedTempo(taps.slice(0, 3))).toBeNull();
    expect(addTap(taps, taps.at(-1)! + TAP_RESET_MS + 1)).toHaveLength(1);
    expect(formatBpm(127.96)).toBe('128');
  });

  it('picks the metrical level of the measured tempo, or replaces it', () => {
    const g = grid(174, { firstBeat: 0.2, firstDownbeat: 0.2 + 60 / 174 });
    expect(effectiveTempo({ bpm: 174, beatGrid: g }, undefined)).toEqual({ bpm: 174, beatGrid: g });
    expect(effectiveTempo({ bpm: 174, beatGrid: g }, 171)).toEqual({ bpm: 174, beatGrid: g });
    const half = effectiveTempo({ bpm: 174, beatGrid: g }, 88);
    expect(half.bpm).toBe(87);
    // The downbeat is still on the grid, which starts within its first beat.
    const beats = (half.beatGrid!.firstDownbeat - half.beatGrid!.firstBeat) / half.beatGrid!.period;
    expect(beats).toBeCloseTo(Math.round(beats), 6);
    expect(half.beatGrid!.firstBeat).toBeLessThan(half.beatGrid!.period);
    expect(effectiveTempo({ bpm: 174, beatGrid: g }, 130)).toEqual({ bpm: 130 });
    expect(effectiveTempo(undefined, 100)).toEqual({ bpm: 100 });
  });
});

describe('planBeatSync', () => {
  const from = { grid: grid(120), duration: 240 };
  const to = { grid: grid(124, { firstDownbeat: 0.7 }), duration: 300 };
  const rate = 48000;

  it('puts bars on bars and ends with the last beat', () => {
    const plan = planBeatSync(from, to, 4, rate)!;
    expect(plan.rate).toBeCloseTo(120 / 124, 9);
    expect(plan.fadeFrames).toBe(8 * rate);
    // The successor's first downbeat falls on one of ours.
    const downbeat = plan.startAt / rate + 0.7 / plan.rate;
    const bars = (downbeat - 0.1) / 2;
    expect(bars).toBeCloseTo(Math.round(bars), 6);
    // As late as the last beat (238 s + one) allows.
    const end = (plan.startAt + plan.fadeFrames) / rate;
    expect(end).toBeLessThanOrEqual(238.5 + 1e-6);
    expect(end).toBeGreaterThan(238.5 - 2);
    expect(plan.lastStartAt).toBeGreaterThan(plan.startAt);
  });

  it('locks half and double time at the smaller bend', () => {
    expect(planBeatSync({ grid: grid(174), duration: 240 }, { grid: grid(86), duration: 300 }, 4, rate)!.rate).toBeCloseTo(87 / 86, 9);
    expect(planBeatSync({ grid: grid(86), duration: 240 }, { grid: grid(174), duration: 300 }, 4, rate)!.rate).toBeCloseTo(86 / 87, 9);
  });

  it('is the plain crossfade when a grid is missing, unsure or drifting, or the tempi are too far apart', () => {
    const no = (a: BeatGrid | null, b: BeatGrid | null) => expect(planBeatSync({ grid: a, duration: 240 }, { grid: b, duration: 300 }, 4, rate)).toBeNull();
    no(null, grid(120));
    no(grid(120), null);
    no(grid(120, { confidence: 0.39 }), grid(120));
    no(grid(120), grid(120, { confidence: 0.39 }));
    no(grid(120, { drift: true }), grid(120));
    no(grid(120), grid(120 * (1 + MAX_BEND) + 1));
    no(grid(120, { lastBeat: 200 }), grid(120)); // 40 s of outro without a beat
  });

  it('does not eat up short tracks', () => {
    expect(planBeatSync({ grid: grid(120, { lastBeat: 14 }), duration: 15 }, to, 4, rate)).toBeNull();
    expect(planBeatSync(from, { grid: to.grid, duration: 12 }, 4, rate)).toBeNull();
  });
});
