// Albums and artists derived from every source's tracks, with the track analysis
// merged in (tags the host does not have). Rebuilt after a sync, a scan or a batch of
// analysis results; cheap next to the work that precedes it.

import type { TrackSource } from '../types/track';
import type { CatalogAlbum, CatalogArtist, CatalogDb, CatalogTrack } from './db';
import { albumKey, normalizeName } from './names';
import { mergeAnalysis } from './trackAnalysis';

export { albumKey, normalizeName } from './names';

const trackArtist = (t: Pick<CatalogTrack, 'artist' | 'author'>) => (t.artist || t.author || '').trim();

export function buildAggregates(tracks: Iterable<CatalogTrack>): { albums: CatalogAlbum[]; artists: CatalogArtist[] } {
  const albums = new Map<string, CatalogAlbum & { sourceSet: Set<TrackSource> }>();
  const artists = new Map<string, CatalogArtist & { albumIds: Set<string> }>();

  for (const track of tracks) {
    if (track.trashed) continue;
    const artist = trackArtist(track);
    const artistId = artist ? normalizeName(artist) : '';
    if (artistId) {
      const entry = artists.get(artistId) ?? { id: artistId, name: artist, trackCount: 0, albumCount: 0, albumIds: new Set() };
      entry.trackCount++;
      artists.set(artistId, entry);
    }
    if (!track.album?.trim()) continue;
    // A compilation's tracks share their album artist, not their artists.
    const albumArtist = track.albumArtist?.trim() || artist;
    const id = albumKey(albumArtist, track.album);
    const album = albums.get(id) ?? {
      id, title: track.album.trim(), artist: albumArtist, trackCount: 0, sources: [], sourceSet: new Set<TrackSource>(),
    };
    album.trackCount++;
    album.sourceSet.add(track.source);
    album.year ??= track.year;
    albums.set(id, album);
    artists.get(artistId)?.albumIds.add(id);
  }

  return {
    albums: [...albums.values()].map(({ sourceSet, ...a }) => ({ ...a, sources: [...sourceSet].sort() })),
    artists: [...artists.values()].map(({ albumIds, ...a }) => ({ ...a, albumCount: albumIds.size })),
  };
}

export async function rebuildAggregates(db: CatalogDb): Promise<void> {
  await db.transaction('rw', [db.tracks, db.analysis, db.albums, db.artists], async () => {
    const [rows, analyses] = await Promise.all([db.tracks.toArray(), db.analysis.toArray()]);
    const { albums, artists } = buildAggregates(mergeAnalysis(rows, analyses));
    await db.albums.clear();
    await db.artists.clear();
    await db.albums.bulkPut(albums);
    await db.artists.bulkPut(artists);
  });
}
