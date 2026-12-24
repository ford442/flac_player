import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { makeEngine, track } from './helpers/fakeEngine';
import { TAP_RESET_MS } from '../src/analysis/musical';
import { getCatalogDb } from '../src/catalog/db';
import { toCatalogTrack } from '../src/catalog/remoteSync';
import { PlayerActionsProvider, type AppActions } from '../src/components/PlayerActionsContext';
import { HarmonicNext } from '../src/components/queue/HarmonicNext';
import { TapTempo } from '../src/components/queue/TapTempo';
import { PlayerProvider } from '../src/player/PlayerContext';
import type { PlaylistTrack } from '../src/types/library';

// The queue's "harmonic next" section and the tap-tempo correction.

afterEach(cleanup);

describe('HarmonicNext', () => {
  const library = [
    track('now', { title: 'Now', bpm: 128, key: 'Am' }),
    track('close', { title: 'Close', bpm: 127, key: 'Em' }),
    track('queued', { title: 'Queued', bpm: 128, key: 'Am' }),
    track('far', { title: 'Far', bpm: 128, key: 'F#' }),
    track('slow', { title: 'Slow', bpm: 100, key: 'Am' }),
  ];

  async function open(current: PlaylistTrack) {
    const env = makeEngine();
    env.engine.setQueue([current, library[2]!], { currentIndex: 0 });
    await env.engine.load(current, { index: 0 });
    const enqueueNext = vi.fn();
    const refreshBeats = vi.spyOn(env.engine, 'refreshBeats');
    render(
      <PlayerProvider player={{ engine: env.engine, store: env.engine.store }}>
        <PlayerActionsProvider value={{ enqueueNext } as unknown as AppActions}><HarmonicNext /></PlayerActionsProvider>
      </PlayerProvider>,
    );
    return { ...env, enqueueNext, refreshBeats };
  }

  beforeEach(async () => {
    await getCatalogDb().tracks.bulkPut(library.map((t) => toCatalogTrack(t)));
  });

  it('offers what mixes out of the playing track and is not queued yet', async () => {
    const { enqueueNext } = await open(library[0]!);
    const section = await screen.findByRole('region', { name: 'Harmonic next' });
    expect(within(section).getByTestId('now-tempo-key').textContent).toBe('128 BPM · 8A Am');
    expect(within(section).getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(within(section).getByRole('button', { name: 'Play Close next' }));
    expect(enqueueNext).toHaveBeenCalledWith(expect.objectContaining({ id: 'close' }));
  });

  it('a tapped tempo is stored, changes the suggestions and can be taken back', async () => {
    const { refreshBeats } = await open(library[0]!);
    await screen.findByRole('region', { name: 'Harmonic next' });
    const button = screen.getByRole('button', { name: 'Tap tempo' });
    const clock = vi.spyOn(performance, 'now');
    for (let i = 0; i < 5; i++) {
      clock.mockReturnValue(1000 + i * 600); // 100 BPM
      fireEvent.click(button);
    }
    clock.mockRestore();
    await waitFor(() => expect(screen.getByTestId('now-tempo-key').textContent).toBe('100 BPM · 8A Am'), { timeout: TAP_RESET_MS + 2000 });
    expect(screen.getByRole('button', { name: 'Play Slow next' })).toBeTruthy();
    await waitFor(() => expect(refreshBeats).toHaveBeenCalledTimes(1));
    expect(await getCatalogDb().trackOverrides.count()).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(screen.getByTestId('now-tempo-key').textContent).toBe('128 BPM · 8A Am'));
    expect(await getCatalogDb().trackOverrides.count()).toBe(0);
  });

  it('shows nothing for a track the catalog does not know', async () => {
    await open(track('elsewhere'));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByRole('region', { name: 'Harmonic next' })).toBeNull();
  });
});

describe('TapTempo', () => {
  afterEach(() => vi.useRealTimers());

  const tapAlong = (count: number, interval: number) => {
    for (let i = 0; i < count; i++) {
      fireEvent.click(screen.getByRole('button', { name: 'Tap tempo' }));
      if (i < count - 1) act(() => { vi.advanceTimersByTime(interval); });
    }
  };

  it('reports the tempo of the file, not of the varied playback', () => {
    vi.useFakeTimers();
    const onTempo = vi.fn();
    render(<TapTempo playbackRate={() => 1.25} onTempo={onTempo} />);
    tapAlong(6, 400); // 150 BPM heard
    expect(screen.getByRole('status').textContent).toBe('Tapped 120 BPM');
    act(() => { vi.advanceTimersByTime(TAP_RESET_MS); });
    expect(onTempo).toHaveBeenCalledTimes(1);
    expect(onTempo.mock.calls[0]![0]).toBeCloseTo(120, 6);
  });

  it('two stray taps change nothing', () => {
    vi.useFakeTimers();
    const onTempo = vi.fn();
    render(<TapTempo playbackRate={() => 1} onTempo={onTempo} />);
    tapAlong(2, 400);
    expect(screen.getByRole('status').textContent).toBe('Keep tapping (2 of 4)');
    act(() => { vi.advanceTimersByTime(TAP_RESET_MS); });
    expect(onTempo).not.toHaveBeenCalled();
  });
});
