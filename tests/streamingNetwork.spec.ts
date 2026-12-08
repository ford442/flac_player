import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { startAudioHost, type AudioHost, type HostedRequest } from './helpers/audioHost';
import { mockLibraryApi, stubWasmBackendImports } from './helpers/playwrightApi';
import {
  captureAnalysers,
  durationSeconds,
  openAdvancedLibrary,
  playTrack,
  positionSeconds,
  readPeak,
  seekSlider,
} from './helpers/playerPage';

/**
 * The default `streaming` output against a real, cross-origin HTTP host.
 *
 * What these pin down is network behaviour that mocked routes cannot show: how many
 * requests a track start costs, that audio plays while the body is still arriving, that
 * choosing another track hangs up the old download, and that a host which hides
 * `Content-Range` from script (as production does) still seeks and shows a duration.
 */

const FIXTURE = 'tests/fixtures/seek-index-40s.flac';
const FIXTURE_SECONDS = 40;
/** Bytes the probe's head read covers (`PROBE_HEAD_BYTES` in src/audio/mediaProbe.ts). */
const PROBE_HEAD_BYTES = 128 * 1024;

let host: AudioHost;
let flac: Buffer;

test.beforeAll(async () => {
  flac = await readFile(FIXTURE);
});

test.afterEach(async () => {
  await host?.close();
});

interface CatalogRow {
  id: string;
  name: string;
  title: string;
  author: string;
  url: string;
  duration?: number;
  size?: number;
}

const row = (id: string, title: string, path: string, extra: Partial<CatalogRow> = {}): CatalogRow => ({
  id,
  name: `${title}.flac`,
  title,
  author: 'Network Fixture',
  url: `${host.origin}${path}`,
  duration: FIXTURE_SECONDS,
  size: flac.length,
  ...extra,
});

async function openApp(page: Page, tracks: CatalogRow[], storage: Record<string, string> = {}): Promise<void> {
  await captureAnalysers(page);
  await stubWasmBackendImports(page);
  if (Object.keys(storage).length > 0) {
    await page.addInitScript((entries) => {
      for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
    }, storage);
  }
  await mockLibraryApi(page, tracks);
  await openAdvancedLibrary(page);
}

/** Playback is audible: the analyser sees signal and the clock has moved. */
async function waitUntilPlaying(page: Page, minSeconds = 0.3): Promise<void> {
  await expect.poll(() => readPeak(page), { message: 'analyser never saw signal', timeout: 20_000 }).toBeGreaterThan(0);
  await expect.poll(() => positionSeconds(page), { message: 'clock never advanced', timeout: 20_000 }).toBeGreaterThan(minSeconds);
}

const isProbe = (r: HostedRequest) => r.method === 'GET' && r.range === `bytes=0-${PROBE_HEAD_BYTES - 1}`;

test.describe('streaming mode on a real host', () => {
  test('a track start costs at most one probe request plus its media request', async ({ page }) => {
    host = await startAudioHost({ '/one.flac': { body: flac } });
    await openApp(page, [row('one', 'One', '/one.flac')]);

    await playTrack(page, 'One');
    await waitUntilPlaying(page);
    await page.waitForTimeout(750); // late arrivals: tag reads, size lookups, preloads

    const requests = host.forPath('/one.flac');
    expect(requests.filter(isProbe).length, JSON.stringify(requests)).toBeLessThanOrEqual(1);
    expect(requests.filter((r) => r.method === 'HEAD'), 'no HEAD size lookup').toHaveLength(0);
    // The probe (head read) and one streaming GET for the audio itself; nothing else.
    expect(requests.length, JSON.stringify(requests)).toBeLessThanOrEqual(2);
    // The audio request is a plain GET from byte 0, not a series of ranged chunks.
    const media = requests.filter((r) => !isProbe(r));
    expect(media).toHaveLength(1);
    expect(media[0]!.start).toBe(0);
    expect(media[0]!.bytesTotal).toBe(flac.length);
  });

  test('ReplayGain off reads no tags; track mode adds no request either', async ({ page, browser }) => {
    host = await startAudioHost({ '/rg.flac': { body: flac } });
    await openApp(page, [row('rg', 'Gain', '/rg.flac')]);
    await playTrack(page, 'Gain');
    await waitUntilPlaying(page);
    await page.waitForTimeout(750);
    const off = host.forPath('/rg.flac').length;
    expect(off).toBeLessThanOrEqual(2);
    // Nothing reaches past the probe's head: no separate tag walk.
    expect(host.forPath('/rg.flac').some((r) => r.start >= PROBE_HEAD_BYTES && r.bytesTotal < flac.length)).toBe(false);

    const context = await browser.newContext();
    const second = await context.newPage();
    try {
      await openApp(second, [row('rg', 'Gain', '/rg.flac')], { flac_player_replaygain_mode: 'track' });
      const before = host.requests.length;
      await playTrack(second, 'Gain');
      await waitUntilPlaying(second);
      await second.waitForTimeout(750);
      // Same probe and media request as with ReplayGain off; the tags came from the probe.
      expect(host.requests.length - before).toBeLessThanOrEqual(2);
    } finally {
      await context.close();
    }
  });

  test('audio plays while the response is still arriving', async ({ page }) => {
    host = await startAudioHost({ '/slow.flac': { body: flac, bytesPerSecond: 60 * 1024 } });
    await openApp(page, [row('slow', 'Slow', '/slow.flac')]);

    await playTrack(page, 'Slow');
    await waitUntilPlaying(page, 0.5);

    const media = host.forPath('/slow.flac').find((r) => !isProbe(r))!;
    expect(media, 'a streaming GET was made').toBeDefined();
    expect(media.finished, 'the body is still downloading').toBe(false);
    expect(media.bytesSent).toBeLessThan(flac.length / 2);
  });

  test('choosing another track hangs up the old download and starts the new one within a second', async ({ page }) => {
    host = await startAudioHost({
      '/slow.flac': { body: flac, bytesPerSecond: 40 * 1024 },
      '/fast.flac': { body: flac },
    });
    await openApp(page, [row('slow', 'Slow', '/slow.flac'), row('fast', 'Fast', '/fast.flac')]);

    await playTrack(page, 'Slow');
    await waitUntilPlaying(page, 1.5);
    const slow = host.forPath('/slow.flac').find((r) => !isProbe(r))!;
    expect(slow.finished).toBe(false);

    const clicked = Date.now();
    await playTrack(page, 'Fast');
    // The new track is audible from its own start: the clock restarted and is moving.
    await expect.poll(async () => {
      const position = await positionSeconds(page);
      return position > 0.05 && position < 1.5 && host.forPath('/fast.flac').length > 0;
    }, { message: 'new track never started', timeout: 5_000, intervals: [25] }).toBe(true);
    const startedIn = Date.now() - clicked;
    expect(startedIn, `new track took ${startedIn} ms`).toBeLessThan(1_000);

    // The superseded response was cancelled, not left to run to the end.
    await expect.poll(() => slow.cancelled, { message: 'old download was not cancelled', timeout: 1_000 }).toBe(true);
    expect(slow.finished).toBe(false);
    expect(slow.bytesSent).toBeLessThan(flac.length);
  });

  test('a host that hides Content-Range still seeks with ranged requests and shows a duration', async ({ page }) => {
    // exposeRangeHeaders is off: script sees neither Content-Range nor Accept-Ranges.
    host = await startAudioHost({ '/hidden.flac': { body: flac } }, { exposeRangeHeaders: false });
    // No catalog duration or size: both must come from the file and the 206 reply.
    await openApp(page, [row('hidden', 'Hidden', '/hidden.flac', { duration: undefined, size: undefined })]);

    await playTrack(page, 'Hidden');
    await waitUntilPlaying(page);
    await expect.poll(() => durationSeconds(page), { message: 'no duration shown', timeout: 10_000 }).toBeGreaterThan(FIXTURE_SECONDS - 1);

    const slider = seekSlider(page);
    const box = await slider.boundingBox();
    if (!box) throw new Error('seek slider has no layout box');
    await slider.click({ position: { x: box.width * 0.6, y: box.height / 2 } });

    await expect.poll(() => positionSeconds(page), { message: 'seek did not land', timeout: 10_000 }).toBeGreaterThan(20);
    const seeked = host.forPath('/hidden.flac').filter((r) => r.start > 0 && r.range?.startsWith('bytes='));
    expect(seeked.length, 'a Range: bytes=N- request after the seek').toBeGreaterThan(0);
    // The seek reads from the target onward; it does not refetch the head of the file.
    expect(seeked.some((r) => r.bytesTotal < flac.length)).toBe(true);
  });
});
