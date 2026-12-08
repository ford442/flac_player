import { expect, type Page } from '@playwright/test';

/** Capture every AnalyserNode the app creates so tests can read spectrum data. */
export async function captureAnalysers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const OriginalAudioContext = window.AudioContext;
    const analysers: AnalyserNode[] = [];

    class TrackedAudioContext extends OriginalAudioContext {
      override createAnalyser(): AnalyserNode {
        const analyser = super.createAnalyser();
        analysers.push(analyser);
        return analyser;
      }
    }

    Object.assign(window, {
      __analyserProbe: {
        analysers,
        /** Peak byte magnitude across the most recent analyser's spectrum. */
        peak() {
          const analyser = analysers[analysers.length - 1];
          if (!analyser) return -1;
          const bins = new Uint8Array(analyser.frequencyBinCount);
          analyser.getByteFrequencyData(bins);
          return bins.reduce((max, value) => (value > max ? value : max), 0);
        },
      },
    });
    Object.defineProperty(window, 'AudioContext', { configurable: true, value: TrackedAudioContext });
  });
}

export const readPeak = (page: Page) =>
  page.evaluate(() => (window as unknown as { __analyserProbe: { peak(): number } }).__analyserProbe.peak());

/** The waveform seek bar (a role="slider" div); ShaderGUI may render a second one. */
export const seekSlider = (page: Page) =>
  page.getByRole('slider', { name: 'Seek position' }).filter({ visible: true }).first();

/**
 * Current playback position in seconds.
 *
 * Read from the seek slider rather than the elapsed-time label: the label is
 * formatted to whole seconds, so it cannot show sub-second progress.
 */
export async function positionSeconds(page: Page): Promise<number> {
  return Number(await seekSlider(page).getAttribute('aria-valuenow'));
}

/** Track length the seek slider currently advertises (0 until known). */
export async function durationSeconds(page: Page): Promise<number> {
  return Number(await seekSlider(page).getAttribute('aria-valuemax'));
}

/** Open the advanced (HTML) layout, which exposes the transport controls these tests drive. */
export async function openAdvancedLibrary(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('button', { name: 'Open Advanced Library' }).click();
  await page.getByRole('button', { name: '📚 Library' }).click();
}

/** Double-click a library row by its title to start it. */
export async function playTrack(page: Page, title: string): Promise<void> {
  const row = page.getByText(title, { exact: true });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.dblclick();
}
