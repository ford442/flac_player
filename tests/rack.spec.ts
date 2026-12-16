import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mockAudioFixtures, mockLibraryApi } from './helpers/playwrightApi';
import { openAdvancedLibrary, playTrack } from './helpers/playerPage';

// The DSP rack in a real browser: the dsp-chain AudioWorklet sizes it, Settings imports an
// AutoEQ file and an impulse response (rack worker: decode, resample, load), A/B measures the
// loudness trim, and the output device remembers the preset across a reload.

test('the rack runs in the dsp-chain worklet: AutoEQ, an impulse response, A/B, per-device memory', async ({ page }) => {
  test.setTimeout(90_000);
  await mockLibraryApi(page);
  await mockAudioFixtures(page);
  await openAdvancedLibrary(page);
  await playTrack(page, 'Track One');
  await page.getByRole('button', { name: '⚙️ Settings' }).click();

  const ab = page.getByRole('button', { name: 'A/B bypass' });
  await expect(ab).toBeEnabled({ timeout: 20_000 });
  await expect(page.getByTestId('rack-unavailable')).toHaveCount(0);
  await expect(page.getByTestId('rack-device')).toContainText('System default output');

  await page.getByLabel('AutoEQ ParametricEQ.txt file').setInputFiles('tests/fixtures/autoeq/hd650-ParametricEQ.txt');
  await expect(page.getByRole('img', { name: /10 active bands, pre-amp -6\.1 dB/ })).toBeVisible();

  await page.getByLabel('Impulse response WAV file').setInputFiles('tests/fixtures/autoeq/hd650-minimum-phase-48000Hz.wav');
  await expect(page.getByTestId('rack-ir')).toContainText('Loaded:', { timeout: 20_000 });

  await ab.click();
  await expect(page.getByTestId('rack-ab')).toContainText(/Bypassed at [-+]\d+\.\d dB \(loudness matched\)/, { timeout: 20_000 });
  await expect(ab).toHaveAttribute('aria-pressed', 'true');

  // The panel itself (the playback toasts behind it are covered by tests/a11y.spec.ts).
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .include('[data-testid="rack-panel"]')
    .analyze();
  expect(violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)).toEqual([]);

  // The default output remembers the preset (A/B is not remembered).
  await page.reload();
  await page.getByRole('button', { name: 'Open Advanced Library' }).click();
  await page.getByRole('button', { name: '⚙️ Settings' }).click();
  await expect(page.getByRole('img', { name: /10 active bands, pre-amp -6\.1 dB/ })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('combobox', { name: 'Impulse response' })).toContainText('hd650-minimum-phase-48000Hz');
  await expect(page.getByTestId('rack-ab')).toHaveText('Rack on');
});
