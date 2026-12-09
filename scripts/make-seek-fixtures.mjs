#!/usr/bin/env node
// Regenerate the index-coded FLAC fixtures used by the seek / gapless tests.
// Stereo 16-bit 44.1 kHz (one 48 kHz and one 96 kHz file); every frame encodes its absolute sample index n:
//   ch0 = (n mod 4096) × 16 − 32768     ch1 = (floor(n / 4096) mod 1024) × 64 − 32768
// so any decoded frame reveals its exact position (see tests/helpers/indexCodedPcm.ts).
//
//   node scripts/make-seek-fixtures.mjs   (needs ffmpeg on PATH)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const RATE = 44100;
const OUT = resolve(import.meta.dirname, '../tests/fixtures');

function pcm(startIndex, frames) {
  const buf = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const n = startIndex + i;
    buf.writeInt16LE((n % 4096) * 16 - 32768, i * 4);
    buf.writeInt16LE((Math.floor(n / 4096) % 1024) * 64 - 32768, i * 4 + 2);
  }
  return buf;
}

function encode(name, startIndex, seconds, rate = RATE) {
  const dir = mkdtempSync(join(tmpdir(), 'seekfx-'));
  const raw = join(dir, 'in.raw');
  writeFileSync(raw, pcm(startIndex, Math.round(seconds * rate)));
  execFileSync('ffmpeg', [
    '-v', 'error', '-y', '-f', 's16le', '-ar', String(rate), '-ac', '2', '-i', raw,
    '-map_metadata', '-1', '-c:a', 'flac', '-compression_level', '5', join(OUT, name),
  ]);
  rmSync(dir, { recursive: true, force: true });
}

encode('seek-index-40s.flac', 0, 40);
// Gapless pair: B continues A's index, so a gap-free handoff reads n, n+1, …
encode('gapless-a.flac', 0, 3);
encode('gapless-b.flac', 3 * RATE, 3);
// Rate change: a → gapless-48k is still sample-exact (the engine converts each deck to the
// context rate before its ring, tests/browser/engine.test.ts).
encode('gapless-48k.flac', 0, 1, 48000);
// High rate: bit-exact in a 96 kHz context, sinc-converted in a 48 kHz one.
encode('index-96k.flac', 0, 2, 96000);

// 5.1 at 48 kHz, 4 s: channel c holds the constant (c + 1) / 8 (int16 (c + 1) × 4096),
// so a channel that moved shows up as the wrong level (tests/browser/engine.test.ts).
function encodeChannelLevels(name, channels, seconds, rate) {
  const dir = mkdtempSync(join(tmpdir(), 'seekfx-'));
  const raw = join(dir, 'in.raw');
  const frames = Math.round(seconds * rate);
  const buf = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) buf.writeInt16LE((c + 1) * 4096, (i * channels + c) * 2);
  }
  writeFileSync(raw, buf);
  execFileSync('ffmpeg', [
    '-v', 'error', '-y', '-f', 's16le', '-ar', String(rate), '-ac', String(channels), '-i', raw,
    '-map_metadata', '-1', '-c:a', 'flac', '-compression_level', '5', join(OUT, name),
  ]);
  rmSync(dir, { recursive: true, force: true });
}
encodeChannelLevels('channel-levels-6ch.flac', 6, 4, 48000);
console.log('Wrote seek-index-40s.flac, gapless-a.flac, gapless-b.flac, gapless-48k.flac, index-96k.flac, channel-levels-6ch.flac');
