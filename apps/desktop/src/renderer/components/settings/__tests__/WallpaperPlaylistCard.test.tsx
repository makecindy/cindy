// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EMPTY_PLAYLIST, type WallpaperPlaylist } from '@/../shared/wallpaperPlaylist';
import { appearanceSettings } from '../AppearanceSection.settings-search';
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

// #15799: conditional settings need a mounted destination even before the first import. Tier: unit.
it.each(['empty', 'manual', 'interval'] as const)('provides search destinations in %s mode', async mode => {
  const state: WallpaperPlaylist = {
    ...EMPTY_PLAYLIST, trigger: mode === 'interval' ? mode : 'manual',
    entries: mode === 'empty' ? [] : [{ key: 'dune-dawn', name: '' }],
  };
  const get = vi.fn(async () => state);
  vi.stubGlobal('electronAPI', { appearanceSettings: {
    wallpaperPlaylist: get, onWallpaperPlaylistChanged: () => () => {},
  } });
  await act(async () => { render(<WallpaperPlaylistCard />); });
  for (const [setting, visible] of [
    [appearanceSettings.playlist, true],
    [appearanceSettings.playlistOrder, mode !== 'empty'],
    [appearanceSettings.playlistTrigger, mode !== 'empty'],
    [appearanceSettings.playlistMinutes, mode === 'interval'],
  ] as const) {
    const target = document.getElementById(setting.targetId);
    expect(Boolean(target)).toBe(visible);
    expect(document.getElementById(visible ? setting.targetId : setting.fallbackTargetId)).toBeTruthy();
    expect(Boolean(document.querySelector('[data-setting-id="' + setting.id + '"]'))).toBe(visible);
  }
});
