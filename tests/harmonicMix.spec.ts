import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mockAudioFixtures, mockLibraryApi } from './helpers/playwrightApi';

// Tempo and key in the library (columns, filters, sort), the queue's harmonic
// suggestions and the beat-sync transition setting, in the real page.

const url = '/fixtures/test.flac';
const TRACKS = [
  { id: 'a', name: 'Alpha', title: 'Alpha', url, bpm: 126, key: 'A minor' },
  { id: 'b', name: 'Bravo', title: 'Bravo', url: `${url}?b`, bpm: 124, key: '9A' },
  { id: 'c', name: 'Charlie', title: 'Charlie', url: `${url}?c`, bpm: 174, key: 'F# major' },
  { id: 'd', name: 'Delta', title: 'Delta', url: `${url}?d` },
];

test('BPM and key columns, filters, harmonic next and beat sync', async ({ page }) => {
  await mockLibraryApi(page, TRACKS);
  await mockAudioFixtures(page);
  await page.goto('/?analysis=off');
  await page.getByRole('button', { name: 'Open Advanced Library' }).click();
  await page.getByRole('button', { name: '📚 Library' }).click();
  await page.getByRole('button', { name: '☰ List' }).click();
  const table = page.getByRole('table', { name: 'Library' });
  await expect(table.getByRole('columnheader', { name: 'BPM' })).toBeVisible({ timeout: 15_000 });
  const row = (name: string) => table.getByRole('row').filter({ hasText: name });
  await expect(row('Alpha')).toContainText('126');
  await expect(row('Alpha')).toContainText('8A Am');
  await expect(row('Charlie')).toContainText('2B F#');

  await page.getByLabel('Slowest BPM').fill('125');
  await expect(row('Bravo')).toHaveCount(0);
  await expect(row('Delta')).toHaveCount(0);
  await expect(row('Charlie')).toHaveCount(1);
  await page.getByLabel('Slowest BPM').fill('');
  await page.getByLabel('Key', { exact: true }).selectOption('8A');
  await expect(row('Bravo')).toHaveCount(0);
  await page.getByLabel('And keys that mix with it').check();
  await expect(row('Bravo')).toHaveCount(1);
  await expect(row('Charlie')).toHaveCount(0);

  await row('Alpha').dblclick();
  await page.getByRole('button', { name: /Queue/ }).first().click();
  const next = page.getByRole('region', { name: 'Harmonic next' }).first();
  await expect(next.getByTestId('now-tempo-key')).toHaveText('126 BPM · 8A Am');
  await expect(next.getByRole('listitem')).toHaveCount(1);
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .include('section[aria-label="Harmonic next"]').analyze();
  expect(violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.html.slice(0, 160)).slice(0, 6) }))).toEqual([]);
  await next.getByRole('button', { name: 'Play Bravo next' }).click();
  await expect(next.getByRole('listitem')).toHaveCount(0);

  await page.getByRole('button', { name: '⚙️ Settings' }).click();
  await page.getByRole('button', { name: 'Beat sync' }).click();
  await page.getByRole('button', { name: '8 bars' }).click();
  await expect(page.getByRole('button', { name: '8 bars' })).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await page.getByRole('button', { name: 'Open Advanced Library' }).click();
  await page.getByRole('button', { name: '⚙️ Settings' }).click();
  await expect(page.getByRole('button', { name: 'Beat sync' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: '8 bars' })).toHaveAttribute('aria-pressed', 'true');
});
