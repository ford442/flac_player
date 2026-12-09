// Display helpers for track metadata. Kept apart from trackMetadata.ts, which pulls in the tag
// parser: the entry chunk needs these, not that.
import type { TrackSpecs } from './trackMetadata';

export function formatChannelCount(channels: number): string {
  if (channels === 1) return 'Mono';
  if (channels === 2) return 'Stereo';
  return `${channels}ch`;
}

export function formatDuration(seconds?: number): string | undefined {
  if (!seconds || !isFinite(seconds) || seconds <= 0) return undefined;
  const rounded = Math.floor(seconds);
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/** Short badge labels, e.g. ['FLAC', '44.1 kHz', '16-bit', 'Stereo', '987 kbps']. */
export function formatSpecBadges(specs: TrackSpecs | null | undefined): string[] {
  if (!specs) return [];
  const out: string[] = [];
  const format = specs.container ?? specs.codec;
  if (format) out.push(format);
  if (specs.sampleRate) out.push(`${(specs.sampleRate / 1000).toFixed(1)} kHz`);
  if (specs.bitsPerSample) out.push(`${specs.bitsPerSample}-bit`);
  if (specs.channels) out.push(formatChannelCount(specs.channels));
  if (specs.bitrate) out.push(`${Math.round(specs.bitrate / 1000)} kbps`);
  return out;
}
