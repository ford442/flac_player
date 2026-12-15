// Keys for artist and album names, shared by the aggregates and the track analysis.

/** Case-, width- and whitespace-insensitive key for names. */
export function normalizeName(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function albumKey(artist: string, album: string): string {
  return `${normalizeName(artist)}|${normalizeName(album)}`;
}
