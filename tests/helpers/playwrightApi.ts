import type { Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

export const MOCK_TRACKS = [
  {
    id: 'track-1',
    name: 'Track One.flac',
    title: 'Track One',
    author: 'Test Artist',
    url: '/fixtures/test.flac',
    duration: 1,
  },
  {
    id: 'track-2',
    name: 'Track Two.flac',
    title: 'Track Two',
    author: 'Test Artist',
    url: '/fixtures/test-two.flac',
    duration: 1,
  },
];

/** Mock the library catalog the app syncs on startup (tags and stats are computed locally). */
export async function mockLibraryApi(page: Page, tracks: readonly object[] = MOCK_TRACKS): Promise<void> {
  await page.route('**/api/songs?**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(tracks) })
  );
  await page.route('**/api/songs', route => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(tracks) });
  });
}

/** Serve short FLAC fixtures for the playback tests. */
export async function mockAudioFixtures(page: Page): Promise<void> {
  const flac = await readFile('tests/fixtures/test.flac');
  await page.route('**/fixtures/test.flac**', route =>
    route.fulfill({ status: 200, contentType: 'audio/flac', body: flac })
  );
  await page.route('**/fixtures/test-two.flac**', route =>
    route.fulfill({ status: 200, contentType: 'audio/flac', body: flac })
  );
}

