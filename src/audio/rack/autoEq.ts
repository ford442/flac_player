// AutoEQ / Equalizer APO parametric EQ text → the rack's parametric EQ.
//
//   Preamp: -6.1 dB
//   Filter 1: ON LSC Fc 105 Hz Gain 6.4 dB Q 0.70
//   Filter 2: ON PK Fc 8800 Hz Gain 5.1 dB Q 1.42
//
// That is AutoEQ's `ParametricEQ.txt` (github.com/jaakkopasanen/AutoEq) and the filter
// lines of an Equalizer APO config. Types: PK / PEQ (peaking), LSC / HSC (shelves with
// Q), LS / HS (read as LSC / HSC; without a Q they get 1/sqrt(2), the shelf slope S = 1),
// LP / LPQ, HP / HPQ, NO (notch); `BW Oct` widths convert to Q. A filter that is OFF is
// imported disabled. Unknown types are skipped and reported.

import {
  PEQ_MAX_BANDS, PEQ_MAX_GAIN_DB, PEQ_MAX_HZ, PEQ_MAX_PREAMP_DB, PEQ_MAX_Q, PEQ_MIN_HZ, PEQ_MIN_Q,
  type PeqBand, type PeqBandType,
} from './rackPreset';

export interface AutoEqImport {
  preampDb: number;
  bands: PeqBand[];
  /** Lines that looked like filters but could not be used (type, or past 16 bands). */
  skipped: string[];
}

const TYPES: Record<string, PeqBandType> = {
  PK: 'peak',
  PEQ: 'peak',
  MODAL: 'peak',
  LSC: 'lowshelf',
  LS: 'lowshelf',
  HSC: 'highshelf',
  HS: 'highshelf',
  LP: 'lowpass',
  LPQ: 'lowpass',
  HP: 'highpass',
  HPQ: 'highpass',
  NO: 'notch',
};

const NUMBER = '([-+]?\\d+(?:[.,]\\d+)?)';
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const parseNum = (s: string) => Number(s.replace(',', '.'));

/** Q of a bandwidth in octaves (RBJ cookbook). */
export function bandwidthToQ(octaves: number): number {
  const n = 2 ** octaves;
  return Math.sqrt(n) / (n - 1);
}

/** Parse the text; throws when it holds no filter and no pre-amp. */
export function parseAutoEq(text: string): AutoEqImport {
  let preampDb = 0;
  let sawPreamp = false;
  const bands: PeqBand[] = [];
  const skipped: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const pre = new RegExp(`^preamp\\s*:\\s*${NUMBER}\\s*db`, 'i').exec(line);
    if (pre) {
      preampDb += parseNum(pre[1]!);
      sawPreamp = true;
      continue;
    }
    const filter = /^filter(?:\s*\d+)?\s*:\s*(ON|OFF)\s+([A-Z]+)\b(.*)$/i.exec(line);
    if (!filter) continue;
    const enabled = filter[1]!.toUpperCase() === 'ON';
    const code = filter[2]!.toUpperCase();
    const rest = filter[3]!;
    const type = TYPES[code];
    if (code === 'NONE') continue;
    if (!type) {
      skipped.push(raw.trim());
      continue;
    }
    const fc = new RegExp(`Fc\\s*${NUMBER}\\s*Hz`, 'i').exec(rest);
    if (!fc) {
      skipped.push(raw.trim());
      continue;
    }
    const gain = new RegExp(`Gain\\s*${NUMBER}\\s*dB`, 'i').exec(rest);
    const q = new RegExp(`\\bQ\\s*${NUMBER}`, 'i').exec(rest);
    const bw = new RegExp(`BW\\s*Oct\\s*${NUMBER}`, 'i').exec(rest);
    let qValue = Math.SQRT1_2;
    if (q) qValue = parseNum(q[1]!);
    else if (bw) qValue = bandwidthToQ(parseNum(bw[1]!));
    if (bands.length >= PEQ_MAX_BANDS) {
      skipped.push(raw.trim());
      continue;
    }
    bands.push({
      type,
      frequency: clamp(parseNum(fc[1]!), PEQ_MIN_HZ, PEQ_MAX_HZ),
      q: clamp(Number.isFinite(qValue) ? qValue : Math.SQRT1_2, PEQ_MIN_Q, PEQ_MAX_Q),
      gainDb: gain ? clamp(parseNum(gain[1]!), -PEQ_MAX_GAIN_DB, PEQ_MAX_GAIN_DB) : 0,
      enabled,
    });
  }
  if (bands.length === 0 && !sawPreamp) {
    throw new Error('No parametric EQ filters found (expected AutoEQ ParametricEQ.txt lines like "Filter 1: ON PK Fc 100 Hz Gain -3 dB Q 1.4")');
  }
  return { preampDb: clamp(preampDb, -PEQ_MAX_PREAMP_DB, PEQ_MAX_PREAMP_DB), bands, skipped };
}

const CODES: Record<PeqBandType, string> = {
  peak: 'PK',
  lowshelf: 'LSC',
  highshelf: 'HSC',
  lowpass: 'LPQ',
  highpass: 'HPQ',
  notch: 'NO',
};

/** The bands in the same format (export / copy), readable by Equalizer APO and AutoEQ tools. */
export function formatAutoEq(preampDb: number, bands: readonly PeqBand[]): string {
  const lines = [`Preamp: ${preampDb.toFixed(1)} dB`];
  bands.forEach((b, i) => {
    const gain = b.type === 'peak' || b.type === 'lowshelf' || b.type === 'highshelf' ? ` Gain ${b.gainDb.toFixed(1)} dB` : '';
    lines.push(`Filter ${i + 1}: ${b.enabled ? 'ON' : 'OFF'} ${CODES[b.type]} Fc ${Math.round(b.frequency)} Hz${gain} Q ${b.q.toFixed(2)}`);
  });
  return `${lines.join('\n')}\n`;
}
