// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EMPTY_PLAYLIST, type WallpaperPlaylist } from '@/../shared/wallpaperPlaylist';
import { WallpaperPlaylistCard } from '../WallpaperPlaylistCard';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// #15799: an appearance notification storm previously started one read per event.
// Through the mounted settings card, hold the first read and invalidate repeatedly. Tier: unit.
it('coalesces playlist changes and exposes the three shared choice controls', async () => {
  const state = { ...EMPTY_PLAYLIST, entries: [{ key: 'dune-dawn', name: '' }] };
  let invalidate!: () => void;
  let finish!: (state: WallpaperPlaylist) => void;
  const get = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(state);
  const unsubscribe = vi.fn();
  const unrelated = vi.fn();
  vi.stubGlobal('electronAPI', { appearanceSettings: {
    wallpaperPlaylist: get, onChanged: unrelated,
    onWallpaperPlaylistChanged: (listener: () => void) => { invalidate = listener; return unsubscribe; },
  } });
  const view = render(<WallpaperPlaylistCard />);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  act(() => { invalidate(); invalidate(); invalidate(); });
  expect(get).toHaveBeenCalledTimes(1);
  await act(async () => finish(state));
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  expect(unrelated).not.toHaveBeenCalled();
  expect(screen.getAllByRole('combobox')).toHaveLength(3);
  view.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
