// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EMPTY_PLAYLIST, type PlaylistAction, type WallpaperPlaylist } from '@/../shared/wallpaperPlaylist';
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

// An import publishes before recycling finishes. Another window may stop playback in between.
it('keeps the stopped snapshot when an older import reply arrives after its refresh', async () => {
  const playing = { ...EMPTY_PLAYLIST, entries: [{ key: 'dune-dawn', name: '' }], current: 'dune-dawn' };
  let saved: WallpaperPlaylist = playing;
  let notify!: () => void;
  let finish!: (value: WallpaperPlaylist) => void;
  vi.stubGlobal('electronAPI', { appearanceSettings: {
    wallpaperPlaylist: (action: PlaylistAction) => action.type === 'import'
      ? new Promise<WallpaperPlaylist>(resolve => { finish = resolve; }) : Promise.resolve(saved),
    onWallpaperPlaylistChanged: (listener: () => void) => { notify = listener; return () => {}; },
  } });
  render(<WallpaperPlaylistCard />);
  const stop = () => screen.queryByRole('button', { name: 'settings.appearance.wallpaper.playlist.stop' });
  await waitFor(() => expect(stop()).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: 'settings.appearance.wallpaper.playlist.import' }));
  saved = { ...playing, current: null };
  await act(async () => notify());
  expect(stop()).toBeNull();
  await act(async () => finish(playing));
  expect(stop()).toBeNull();
});
