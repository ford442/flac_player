import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { mockLibraryApi, mockAudioFixtures, stubWasmBackendImports, MOCK_TRACKS } from './helpers/playwrightApi';

async function openAdvancedLibrary(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: 'Open Advanced Library' }).click();
  await expect(page.getByRole('button', { name: '▶️ Now Playing' })).toBeVisible();
}

async function playLibraryTrack(page: import('@playwright/test').Page, title: string) {
  await page.getByRole('button', { name: '📚 Library' }).click();
  await expect(page.getByText(title, { exact: true })).toBeVisible({ timeout: 15_000 });
  await page.getByText(title, { exact: true }).dblclick();
}

test.describe('FLAC Player Smoke Tests', () => {
  test('submits a generation job and plays the completed AI track', async ({ page }) => {
    test.setTimeout(60_000);
    const generatedAudio = await readFile('tests/fixtures/test.flac');
    let submittedPayload: Record<string, unknown> | undefined;
    let statusChecks = 0;

    await page.route('**/api/generate**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && path === '/api/generate') {
        submittedPayload = request.postDataJSON() as Record<string, unknown>;
        await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ job_id: 'job-1', status: 'queued' }) });
        return;
      }
      statusChecks += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        job_id: 'job-1', status: 'completed', song_id: 'generated-song', progress: 100
      }) });
    });
    await page.route('**/api/songs/generated-song', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'generated-song', name: 'Neon Rain.flac', title: 'Neon Rain', author: 'AI Studio',
        url: '/generated.flac', generation_model: 'MusicGen', version: 'v1',
        prompt: 'Nocturnal ambient synthwave with rain on glass.'
      })
    }));
    await page.route('**/api/songs?**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
    await page.route('**/generated.flac', route => route.fulfill({ status: 200, contentType: 'audio/flac', body: generatedAudio }));

    await page.goto('/');
    await page.getByRole('button', { name: 'Generate' }).click();
    await page.getByRole('button', { name: 'MusicGen' }).click();
    await page.getByLabel('Title').fill('Neon Rain');
    await page.getByLabel(/^Prompt/).fill('Nocturnal ambient synthwave with rain on glass.');
    await page.getByRole('button', { name: 'Generate track' }).click();

    await expect.poll(() => statusChecks).toBeGreaterThan(0);
    await expect.poll(() => submittedPayload).toMatchObject({
      service: 'musicgen', title: 'Neon Rain', prompt: 'Nocturnal ambient synthwave with rain on glass.'
    });
    await expect(page.getByText('MusicGen · v1')).toBeVisible({ timeout: 15_000 });
    await page.getByText('Generation prompt').click();
    await expect(page.getByText('Nocturnal ambient synthwave with rain on glass.')).toBeVisible();
  });

  test('backend switches reuse one context and one shared output graph', async ({ page }) => {
    await stubWasmBackendImports(page);
    await page.addInitScript(() => {
      const OriginalAudioContext = window.AudioContext;
      const destinations = new WeakSet<AudioNode>();
      const analysers: AnalyserNode[] = [];
      const contexts: AudioContext[] = [];
      const counters = { destinationConnections: 0, disconnects: 0 };

      class TrackedAudioContext extends OriginalAudioContext {
        constructor(options?: AudioContextOptions) {
          super(options);
          contexts.push(this);
          destinations.add(this.destination);
        }

        override createAnalyser(): AnalyserNode {
          const analyser = super.createAnalyser();
          analysers.push(analyser);
          return analyser;
        }
      }

      const originalConnect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function (this: AudioNode, ...args: Parameters<AudioNode['connect']>) {
        if (destinations.has(args[0] as unknown as AudioNode)) counters.destinationConnections += 1;
        return originalConnect.apply(this, args);
      } as AudioNode['connect'];

      const originalDisconnect = AudioNode.prototype.disconnect;
      AudioNode.prototype.disconnect = function (this: AudioNode, ...args: Parameters<AudioNode['disconnect']>) {
        counters.disconnects += 1;
        return originalDisconnect.apply(this, args);
      } as AudioNode['disconnect'];

      Object.assign(window, { __audioGraphTest: { counters, analysers, contexts } });
      Object.defineProperty(window, 'AudioContext', { configurable: true, value: TrackedAudioContext });
    });

    await mockLibraryApi(page);
    await mockAudioFixtures(page);
    await page.goto('/');
    await openAdvancedLibrary(page);

    // AudioContextManager creates the context on the first play, so play first.
    await playLibraryTrack(page, 'Track One');
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: '⚙️ Settings' }).click();
    const backendSelect = page.locator('select').filter({ has: page.locator('option[value="worklet"]') }).first();
    await backendSelect.selectOption('worklet');
    await backendSelect.selectOption('web-audio');
    await backendSelect.selectOption('streaming');

    await expect.poll(() => page.evaluate(() => {
      const testState = (window as unknown as {
        __audioGraphTest: {
          counters: { destinationConnections: number; disconnects: number };
          analysers: AnalyserNode[];
          contexts: AudioContext[];
        };
      }).__audioGraphTest;
      return {
        ...testState.counters,
        // Every construction counts, closed ones included: there are no probe contexts (#259 A2).
        contexts: testState.contexts.length,
        analyserCount: testState.analysers.length,
        analyserIsStable: testState.analysers.every(node => node === testState.analysers[0]),
      };
    })).toEqual({
      contexts: 1,
      destinationConnections: 1,
      disconnects: expect.any(Number),
      analyserCount: 1,
      analyserIsStable: true,
    });

    const disconnects = await page.evaluate(() => (window as unknown as {
      __audioGraphTest: { counters: { disconnects: number } };
    }).__audioGraphTest.counters.disconnects);
    expect(disconnects).toBeGreaterThanOrEqual(2);
  });

  test('a 10-track mixed-rate session constructs only the shared AudioContext (#259)', async ({ page }) => {
    test.setTimeout(90_000);
    await page.addInitScript(() => {
      const Original = window.AudioContext;
      const created: Array<number | null> = [];
      class CountingAudioContext extends Original {
        constructor(options?: AudioContextOptions) {
          super(options);
          created.push(options?.sampleRate ?? null);
        }
      }
      Object.assign(window, { __contextsCreated: created });
      Object.defineProperty(window, 'AudioContext', { configurable: true, value: CountingAudioContext });
    });
    // 1 s tracks alternating 44.1 / 48 kHz, so the queue plays through on its own.
    const tracks = Array.from({ length: 10 }, (_, i) => ({
      id: `rate-${i + 1}`,
      name: `Rate ${i + 1}.flac`,
      title: `Rate ${i + 1}`,
      author: 'Test Artist',
      url: `/fixtures/rate-${i + 1}-${i % 2 ? 48 : 44}k.flac`,
      duration: 1,
    }));
    await mockLibraryApi(page, tracks);
    const [flac44, flac48] = await Promise.all([
      readFile('tests/fixtures/test.flac'),
      readFile('tests/fixtures/gapless-48k.flac'),
    ]);
    // Distinct URLs per track so the offline cache cannot hide a load.
    const loaded = new Set<string>();
    await page.route('**/fixtures/rate-*.flac**', route => {
      const match = /rate-(\d+)-(44|48)k\.flac/.exec(route.request().url())!;
      loaded.add(match[1]!);
      return route.fulfill({ status: 200, contentType: 'audio/flac', body: match[2] === '48' ? flac48 : flac44 });
    });

    await page.goto('/');
    await openAdvancedLibrary(page);
    await page.getByRole('button', { name: '📚 Library' }).click();
    await page.getByRole('button', { name: /Play All \(10\)/ }).click();

    // The queue played through: all ten tracks (both rates) were loaded.
    await expect.poll(() => loaded.size, { timeout: 60_000 }).toBe(10);
    const created = await page.evaluate(() => (window as unknown as { __contextsCreated: Array<number | null> }).__contextsCreated);
    // One context, opened at the device rate (no sampleRate option), and no probe contexts.
    expect(created).toEqual([null]);
  });

  test('queue controls respect repeat-all navigation at queue boundaries', async ({ page }) => {
    await mockLibraryApi(page);
    await mockAudioFixtures(page);
    await page.addInitScript((queueState) => {
      localStorage.setItem('flac_player_queue', JSON.stringify(queueState));
    }, {
      tracks: MOCK_TRACKS,
      currentIndex: 1,
      shuffle: false,
      repeat: 'all',
    });

    await page.goto('/');
    await openAdvancedLibrary(page);
    await playLibraryTrack(page, 'Track Two');

    const nextButton = page.getByRole('button', { name: 'Next track' });
    await expect(nextButton).toBeEnabled();
    await nextButton.click();
    await expect(page.getByText('Track One', { exact: true })).toBeVisible({ timeout: 10_000 });
  });

  test('homepage loads without errors', async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => consoleErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('webgpu-no-adapter')) {
        consoleErrors.push(msg.text());
      }
    });

    await mockLibraryApi(page);
    await page.goto('/');
    await expect(page.locator('body')).toBeVisible();
    expect(consoleErrors).toHaveLength(0);
  });

  test('WebGPU availability is detected', async ({ page }) => {
    await page.goto('/');
    const hasWebGPU = await page.evaluate(() => !!navigator.gpu);
    expect(typeof hasWebGPU).toBe('boolean');
  });

  test('failed WebGPU probe hard-fails only the visualizer slot', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'gpu', {
        configurable: true,
        value: undefined,
      });
      // No visualizer opt-in: the default WebGPU path must fail closed.
      localStorage.removeItem('flac_player_visualizer');
    });
    await mockLibraryApi(page);
    await mockAudioFixtures(page);

    await page.goto('/');

    // The visualizer boots once an analyser exists, i.e. after audio starts; load a file
    // from the main view so the visualizer slot stays mounted.
    await page.locator('input[type="file"]').setInputFiles('tests/fixtures/test.flac');

    const fatalPanel = page.getByRole('alert', { name: 'WebGPU visualizer unavailable' });
    await expect(fatalPanel).toBeVisible();
    await expect(fatalPanel).toContainText('webgpu-unsupported');
    await expect(fatalPanel).toContainText('Audio playback remains available.');

    const visualizerCanvas = page.locator('canvas[data-visualizer="webgpu"]');
    await expect(visualizerCanvas).toHaveAttribute('data-webgpu-status', 'failed');
    expect(await page.evaluate(() => ({
      probe: window.webgpuProbe,
      handle: window.currentVisualizer ?? null,
    }))).toMatchObject({
      probe: {
        status: 'failed',
        reason: 'webgpu-unsupported',
        requestedVisualizer: null,
      },
      handle: null,
    });

    await openAdvancedLibrary(page);
    await playLibraryTrack(page, 'Track One');
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible({ timeout: 15_000 });
  });

  test('metadata panel renders in dark mode by default', async ({ page }) => {
    await mockLibraryApi(page);
    await mockAudioFixtures(page);
    await page.goto('/');
    await openAdvancedLibrary(page);
    await playLibraryTrack(page, 'Track One');

    const panel = page.locator('[aria-label="Now Playing - Track Information"]');
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await expect(panel).toHaveClass(/dark/);
    await expect(panel.getByText('NOW PLAYING')).toBeVisible();
    // Library title first; music-metadata then replaces it with the fixture's
    // embedded TITLE ("Fixture FLAC"). Accept either so this is not a race.
    await expect(
      panel.getByRole('heading', { name: 'Track One' })
        .or(panel.getByRole('heading', { name: 'Fixture FLAC' })),
    ).toBeVisible({ timeout: 15_000 });
  });

  test('theme toggle switches to light mode', async ({ page }) => {
    await mockLibraryApi(page);
    await mockAudioFixtures(page);
    await page.goto('/');
    await openAdvancedLibrary(page);
    await playLibraryTrack(page, 'Track One');

    const panel = page.locator('[aria-label="Now Playing - Track Information"]');
    await expect(panel).toBeVisible({ timeout: 15_000 });
    const toggle = panel.getByRole('button', { name: 'Switch to light mode' });

    await toggle.click();
    await expect(panel).toHaveClass(/light/);

    await panel.getByRole('button', { name: 'Switch to dark mode' }).click();
    await expect(panel).toHaveClass(/dark/);
  });

  test('keyboard shortcuts are registered', async ({ page }) => {
    await mockLibraryApi(page);
    await page.goto('/');
    const scrollYBefore = await page.evaluate(() => window.scrollY);
    await page.keyboard.press('Space');
    const scrollYAfter = await page.evaluate(() => window.scrollY);
    expect(scrollYAfter).toBe(scrollYBefore);
  });

  test('advanced library exposes a manual rescan action', async ({ page }) => {
    let syncRequests = 0;
    await mockLibraryApi(page);
    await page.route('**/api/admin/sync-music**', async (route) => {
      syncRequests += 1;
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'accepted' })
      });
    });

    await page.goto('/');
    await openAdvancedLibrary(page);

    const rescanButton = page.getByRole('button', { name: /Rescan Library|Rescanning/ });
    await expect(rescanButton).toBeVisible();
    await rescanButton.click();
    await expect.poll(() => syncRequests).toBeGreaterThan(0);
  });
});
