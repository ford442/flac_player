import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { makeEngine, track } from './helpers/fakeEngine';
import type { PlaylistTrack } from '../src/types/library';

// #258 React-side acceptance: Player does not re-render on clock ticks, library
// filters run over the synced catalog, share links hold library ids only, and
// failures surface as toasts or the error boundary.

const keyboardShortcuts = vi.hoisted(() => vi.fn());
vi.mock('../src/hooks/useKeyboardShortcuts', () => ({ useKeyboardShortcuts: keyboardShortcuts }));
vi.mock('../src/components/VisualizerShell', () => ({ VisualizerShell: () => null }));
vi.mock('../src/audio/AudioContextManager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/audio/AudioContextManager')>();
  return {
    ...actual,
    isAudioContextSinkSupported: () => false,
    sharedAudioContextManager: {
      setLatencyMode: async () => {},
      setRenderSizeMode: async () => {},
      setSinkId: async () => true,
      hasContext: () => false,
      subscribeGraphRecreated: () => () => {},
      getOutputInfo: () => null,
    },
  };
});

const songApi = vi.hoisted(() => ({
  fetchSongs: vi.fn(),
  fetchSongPage: vi.fn(),
  createShare: vi.fn(),
}));
vi.mock('../src/api/songApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/api/songApi')>()),
  fetchSongs: songApi.fetchSongs,
  fetchSongPage: songApi.fetchSongPage,
  createShare: songApi.createShare,
}));

const { Player } = await import('../src/components/Player');
const { PlayerProvider } = await import('../src/player/PlayerContext');
const { PlayerToasts } = await import('../src/components/Toast');
const { ErrorBoundary } = await import('../src/components/ErrorBoundary');
const { reportError } = await import('../src/player/playerStore');
const { useLibraryCatalog, DEFAULT_LIBRARY_FILTERS } = await import('../src/api/library');
/** Untagged rows in the fixture (the view used to page at 200; it is windowed now, #284). */
const UNTAGGED = 200;
const { useQueueActions } = await import('../src/hooks/useQueueActions');
const { trackFromUrl } = await import('../src/utils/remoteTracks');

const page = (prefix: string, n: number): PlaylistTrack[] =>
  Array.from({ length: n }, (_, i) => track(`${prefix}${i}`));

/**
 * First sync = open IndexedDB, migrate, walk the pages, write rows. Two of those in a row took
 * ~1.3 s on a loaded runner, past vi.waitFor's 1 s default ('checking' !== 'down').
 */
const WAIT_MS = 10_000;

function queryWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
}

beforeEach(() => {
  keyboardShortcuts.mockClear();
  songApi.fetchSongs.mockReset();
  songApi.fetchSongs.mockResolvedValue({ tracks: [], total: 0 });
  songApi.fetchSongPage.mockReset();
  songApi.fetchSongPage.mockResolvedValue([]);
  songApi.createShare.mockReset();
});
afterEach(() => cleanup());

describe('Player render isolation', () => {
  it('does not re-render while the clock ticks', async () => {
    const env = makeEngine();
    const Wrapper = queryWrapper();
    render(
      <Wrapper>
        <PlayerProvider player={{ engine: env.engine, store: env.store }}>
          <Player />
        </PlayerProvider>
      </Wrapper>,
    );
    await act(async () => {
      env.engine.playQueue([track('a'), track('b')], 0);
      await env.flush();
    });
    const rendersBefore = keyboardShortcuts.mock.calls.length;

    // One commit per tick, like timeupdate events arriving ~4×/s.
    for (let i = 1; i <= 20; i++) {
      act(() => {
        env.advance(300);
        env.backend().report({ currentTime: i * 0.3, duration: 100, isPlaying: true });
      });
    }

    // The clock moved (scrubbers saw it) but Player itself rendered no more.
    expect(env.store.getState().clock.position).toBeGreaterThan(5);
    expect(keyboardShortcuts.mock.calls.length).toBe(rendersBefore);
    env.detach();
  });
});

describe('library catalog (#258 bug 10, phase 1)', () => {
  const library = [
    ...page('all-', UNTAGGED),
    ...Array.from({ length: 30 }, (_, i) => track(`bass-${i}`, { tags: ['bass'], rating: 4, duration: 3600 })),
  ];

  it('syncs once; every match comes back and filters run over the catalog without refetching', async () => {
    songApi.fetchSongPage.mockImplementation(async (offset: number) => (offset === 0 ? library : []));
    const { result, rerender } = renderHook(
      ({ search }) => useLibraryCatalog({ ...DEFAULT_LIBRARY_FILTERS, search }),
      { wrapper: queryWrapper(), initialProps: { search: '' } },
    );
    await vi.waitFor(() => expect(result.current.tracks).toHaveLength(library.length), { timeout: WAIT_MS });

    rerender({ search: 'bass' });
    await vi.waitFor(() => expect(result.current.tracks).toHaveLength(30), { timeout: WAIT_MS });
    expect(result.current.tracks.every((t) => t.id.startsWith('bass-'))).toBe(true);
    expect(result.current.tags).toEqual([{ name: 'bass', count: 30 }]);
    expect(result.current.stats).toMatchObject({ total_tracks: library.length, rated_4plus: 30, untagged_count: UNTAGGED });

    // One short page ends the walk; the filter change never hits the host.
    expect(songApi.fetchSongPage.mock.calls.map(([offset]) => offset)).toEqual([0]);
  });

  it('serves the synced catalog, with real tags and stats, when the host is down (bug 12)', async () => {
    songApi.fetchSongPage.mockImplementation(async (offset: number) => (offset === 0 ? library : []));
    const first = renderHook(() => useLibraryCatalog(DEFAULT_LIBRARY_FILTERS), { wrapper: queryWrapper() });
    await vi.waitFor(() => expect(first.result.current.backendStatus).toBe('up'), { timeout: WAIT_MS });
    first.unmount();

    songApi.fetchSongPage.mockRejectedValue(new TypeError('Failed to fetch'));
    const onOffline = vi.fn();
    const { result } = renderHook(
      () => useLibraryCatalog(DEFAULT_LIBRARY_FILTERS, { onOffline }),
      { wrapper: queryWrapper() },
    );
    await vi.waitFor(() => expect(result.current.backendStatus).toBe('down'), { timeout: WAIT_MS });
    expect(result.current.offline).toBe(true);
    expect(onOffline).toHaveBeenCalledTimes(1);
    expect(result.current.tracks).toHaveLength(library.length);
    expect(result.current.stats.total_tracks).toBe(library.length);
    expect(result.current.tags).toEqual([{ name: 'bass', count: 30 }]);
  });
});

describe('share links (#258 bug 11)', () => {
  it('hold library ids only', async () => {
    const env = makeEngine();
    songApi.createShare.mockResolvedValue({ share_id: 's', short_url: 'https://s.test/s', full_url: 'https://s.test/full' });
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    env.engine.setQueue([track('a'), trackFromUrl('https://example.test/x.mp3')!, track('b')], { currentIndex: 0 });

    const { result } = renderHook(() => useQueueActions(env.engine, env.store));
    await act(() => result.current.shareQueue());

    expect(songApi.createShare).toHaveBeenCalledWith(['a', 'b'], 'Shared Playlist', 30);
    expect(writeText).toHaveBeenCalledWith('https://s.test/s');
    expect(env.store.getState().errors.toasts.map((t) => t.message)).toContain(
      'Left out 1 non-library track (links or local files)',
    );
    vi.unstubAllGlobals();
    env.detach();
  });
});

describe('errors are visible (#258 bug 8)', () => {
  it('an engine error shows as an alert toast', () => {
    const env = makeEngine();
    render(
      <PlayerProvider player={{ engine: env.engine, store: env.store }}>
        <PlayerToasts />
      </PlayerProvider>,
    );
    act(() => reportError(env.store, 'Playback failed: decode error'));
    expect(screen.getByRole('alert').textContent).toBe('Playback failed: decode error');
    env.detach();
  });

  it('a render error shows the error boundary instead of a blank page', () => {
    const Broken: React.FC = () => { throw new Error('boom'); };
    // React rethrows render errors through window 'error' in development; keep the log quiet.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const swallow = (e: ErrorEvent) => e.preventDefault();
    window.addEventListener('error', swallow);
    render(<ErrorBoundary><Broken /></ErrorBoundary>);
    expect(screen.getByRole('alert').textContent).toContain('boom');
    window.removeEventListener('error', swallow);
    consoleError.mockRestore();
  });
});
