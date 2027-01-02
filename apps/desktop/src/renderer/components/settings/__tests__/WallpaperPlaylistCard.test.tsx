// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EMPTY_PLAYLIST, type PlaylistAction, type WallpaperPlaylist } from '@/../shared/wallpaperPlaylist';
import { appearanceSettings } from '../AppearanceSection.settings-search';
import { WallpaperPlaylistCard } from '../WallpaperPlaylistCard';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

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

it('clears a previous read error after a playlist change refresh succeeds', async () => {
  const loaded: WallpaperPlaylist = {
    ...EMPTY_PLAYLIST, entries: [{ key: 'dune-dawn', name: 'Restored wallpaper' }],
  };
  let notify!: () => void;
  const read = vi.fn()
    .mockRejectedValueOnce(new Error('Playlist temporarily unavailable'))
    .mockResolvedValue(loaded);
  vi.stubGlobal('electronAPI', { appearanceSettings: {
    wallpaperPlaylist: read,
    onWallpaperPlaylistChanged: (listener: () => void) => { notify = listener; return () => {}; },
  } });
  render(<WallpaperPlaylistCard />);
  expect(await screen.findByRole('alert')).toBeTruthy();

  await act(async () => notify());

  expect(read.mock.calls).toEqual([[{ type: 'get' }], [{ type: 'get' }]]);
  expect(screen.getByText('Restored wallpaper')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('does not hide a failed user action when an independent playlist refresh succeeds', async () => {
  let saved: WallpaperPlaylist = {
    ...EMPTY_PLAYLIST, entries: [{ key: 'dune-dawn', name: 'Original wallpaper' }],
  };
  let notify!: () => void;
  const importWallpaper = vi.fn()
    .mockRejectedValueOnce(new Error('Import failed'))
    .mockImplementation(async () => saved);
  vi.stubGlobal('electronAPI', { appearanceSettings: {
    wallpaperPlaylist: (action: PlaylistAction) => action.type === 'import'
      ? importWallpaper()
      : Promise.resolve(saved),
    onWallpaperPlaylistChanged: (listener: () => void) => { notify = listener; return () => {}; },
  } });
  render(<WallpaperPlaylistCard />);
  expect(await screen.findByText('Original wallpaper')).toBeTruthy();
  const importButton = screen.getByRole('button', { name: 'settings.appearance.wallpaper.playlist.import' });
  fireEvent.click(importButton);
  expect(await screen.findByRole('alert')).toBeTruthy();

  saved = { ...saved, entries: [{ key: 'dune-dawn', name: 'Updated wallpaper' }] };
  await act(async () => notify());
  expect(screen.getByText('Updated wallpaper')).toBeTruthy();
  expect(screen.getByRole('alert')).toBeTruthy();

  await act(async () => fireEvent.click(importButton));
  expect(importWallpaper).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
});
