import { test, expect, type Page, type Route } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { mockLibraryApi } from './helpers/playwrightApi';

// Background track analysis (#295) in a real browser: the worker bundle, dsp-chain.wasm,
// the FLAC decoder, IndexedDB and the library's merged view. A host row titled with its
// file name gains the file's tags; a played track gets a full pass (exact length,
// loudness, waveform).

const TRACKS = [
  { id: 'tagged', name: 'test.flac', title: 'test.flac', url: '/fixtures/test.flac' },
  { id: 'played', name: 'tone-5s.flac', title: 'tone-5s', url: '/fixtures/tone-5s.flac', play_count: 1, last_played: '2026-12-01T00:00:00Z' },
];

/** Serve a fixture with Range support, as the library host does. */
async function serve(route: Route, body: Buffer): Promise<void> {
  const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers()['range'] ?? '');
  if (!range) {
    await route.fulfill({ status: 200, contentType: 'audio/flac', body, headers: { 'Content-Length': String(body.length) } });
    return;
  }
  const start = Number(range[1]);
  const end = Math.min(body.length - 1, range[2] ? Number(range[2]) : body.length - 1);
  await route.fulfill({
    status: 206, contentType: 'audio/flac', body: body.subarray(start, end + 1),
    headers: { 'Content-Range': `bytes ${start}-${end}/${body.length}` },
  });
}

interface StoredAnalysis {
  sourceId: string;
  level: string;
  loudness?: { integratedLufs: number | null; truePeak: number };
  specs: { duration?: number };
}

/** The catalog's analysis rows by track id, read straight from IndexedDB. */
async function analysisRows(page: Page): Promise<Record<string, StoredAnalysis>> {
  const rows = await page.evaluate(() => new Promise<StoredAnalysis[]>((resolve, reject) => {
    const open = indexedDB.open('flac_player');
    open.onerror = () => reject(new Error(String(open.error)));
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('analysis')) { resolve([]); return; }
      const all = db.transaction('analysis').objectStore('analysis').getAll();
      all.onsuccess = () => resolve(all.result as StoredAnalysis[]);
      all.onerror = () => reject(new Error(String(all.error)));
    };
  }));
  return Object.fromEntries(rows.map((r) => [r.sourceId, r]));
}

test('reads tags for the library and measures played tracks in the background', async ({ page, context }) => {
  test.setTimeout(60_000);
  await mockLibraryApi(page, TRACKS);
  const fixtures = {
    'test.flac': await readFile('tests/fixtures/test.flac'),
    'tone-5s.flac': await readFile('tests/fixtures/tone-5s.flac'),
  };
  // context.route also covers the analysis worker's requests.
  await context.route('**/fixtures/*.flac*', (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop() as keyof typeof fixtures;
    return fixtures[name] ? serve(route, fixtures[name]) : route.fulfill({ status: 404 });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Open Advanced Library' }).click();
  await page.getByRole('button', { name: '📚 Library' }).click();
  await expect(page.getByText('tone-5s', { exact: true })).toBeVisible({ timeout: 15_000 });

  // The tags pass renames the file-named row and fills its artist and length.
  await expect(page.getByText('Fixture FLAC', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Fixture Artist').first()).toBeVisible();
  await expect.poll(async () => (await analysisRows(page)).played?.level, { timeout: 30_000 }).toBe('full');

  const rows = await analysisRows(page);
  expect(rows.tagged).toMatchObject({ level: 'tags', specs: { duration: 1 } });
  expect(rows.played!.specs.duration).toBeCloseTo(5, 2);
  expect(rows.played!.loudness!.integratedLufs).toEqual(expect.any(Number));
  expect(rows.played!.loudness!.truePeak).toBeGreaterThan(0);
  await expect(page.getByText('0:05').first()).toBeVisible();

  await page.getByRole('button', { name: '⚙️ Settings' }).click();
  await expect(page.getByText('2 of 2 tracks read · 1 measured')).toBeVisible({ timeout: 10_000 });
});

test('beat sync has the next track measured before it plays', async ({ page, context }) => {
  test.setTimeout(60_000);
  await mockLibraryApi(page, [
    { id: 'now', name: 'Now', title: 'Now', url: '/fixtures/seek-index-40s.flac' },
    { id: 'next', name: 'Next', title: 'Next', url: '/fixtures/tone-5s.flac' },
    { id: 'other', name: 'Other', title: 'Other', url: '/fixtures/test.flac' },
  ]);
  await context.route('**/fixtures/*.flac*', async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop()!;
    await serve(route, await readFile(`tests/fixtures/${name}`));
  });
  await page.addInitScript(() => {
    localStorage.setItem('flac_player_gapless_mode', 'beat-sync');
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open Advanced Library' }).click();
  await page.getByRole('button', { name: '📚 Library' }).click();
  await page.getByRole('button', { name: '☰ List' }).click();
  const row = (name: string) => page.getByRole('table', { name: 'Library' }).getByRole('row', { name: new RegExp(`^${name} by`) });
  await expect(row('Now')).toBeVisible({ timeout: 15_000 });
  await row('Now').dblclick();
  await row('Next').getByRole('button', { name: 'Play Next' }).click();
  // Nobody played it and it is not downloaded: without beat sync only its tags would be read.
  await expect.poll(async () => (await analysisRows(page)).next?.level, { timeout: 30_000 }).toBe('full');
  await expect.poll(async () => (await analysisRows(page)).other?.level, { timeout: 15_000 }).toBe('tags');
});
