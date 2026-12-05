import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ dir: '', owner: 'a', pending: false }));
vi.mock('electron', () => ({ app: { getPath: () => h.dir } }));
vi.mock('../appSessionState.js', () => ({
  getActiveAppSession: () => ({ dataOwnerId: h.owner }),
  isAppSessionBoundaryPending: () => h.pending,
  ownerScopedUserDataPath: (name: string) => path.join(h.dir, h.owner, name),
}));
vi.mock('../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock('../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));
vi.mock('../device-link/crossProcessLock.js', () => ({
  withCrossProcessLock: async (
    _path: string,
    _options: unknown,
    action: (lease: { held: boolean }) => unknown,
  ) => action({ held: true }),
}));
import { wallpaperPlaylist } from '../wallpaper-playlist-store';
import { customWallpaperStore, readCustomWallpaperUrl } from '../custom-wallpaper-settings';
import {
  updateAppearanceSettingsAtomic,
  readAppearanceSettings,
  resetAppearanceSettings,
  writeAppearanceSettingsPatch,
} from '../appearance-settings-store';

const urlA = `cindy-media://client-wallpaper/${'a'.repeat(64)}.webp`;
const urlB = `cindy-media://client-wallpaper/${'b'.repeat(64)}.webp`;
beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallpaper-shared-'));
  h.owner = 'a';
  h.pending = false;
});
afterEach(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('profile-wide wallpaper preference', () => {
  // #15799: plugin media updates and app-settings reset share the persisted appearance owner.
  // Exercise the real profile stores with a selected playlist item. Tier: unit.
  it('returns explicit wallpaper selection and reset to single mode while retaining adjustments', async () => {
    const active = { entries: [{ key: 'dune-dawn', name: '' }], current: 'dune-dawn', trigger: 'interval' as const };
    await wallpaperPlaylist.writePatchAtomic(active);
    await writeAppearanceSettingsPatch({ wallpaperVisibility: 0.64, wallpaperBlur: 7 });
    expect(readAppearanceSettings()).toMatchObject({ wallpaperId: 'dune-dawn', singleWallpaperUrlDuringPlaylist: '' });
    await customWallpaperStore.writePatchAtomic({ url: urlA });
    expect(readAppearanceSettings().singleWallpaperUrlDuringPlaylist).toBe(urlA);
    const selected = await updateAppearanceSettingsAtomic(() => ({ wallpaperId: 'custom' }));
    expect(selected).toMatchObject({ wallpaperId: 'custom', customWallpaperUrl: urlA });
    expect(wallpaperPlaylist.readStrict()).toMatchObject({ entries: active.entries, current: null, trigger: 'manual' });
    await wallpaperPlaylist.writePatchAtomic(active);
    expect((await resetAppearanceSettings()).wallpaperId).toBe('none');
    expect(wallpaperPlaylist.readStrict().current).toBeNull();
  });
  // Unit persistence regression: upgrade reads must leave the old file untouched;
  // a desktop opt-in survives reread without rewriting artwork or other settings.
  it('persists desktop visibility separately and removes only its override on reset', async () => {
    const file = path.join(h.dir, 'appearance-settings.json');
    const original = JSON.stringify({ wallpaperVisibility: 0.8, wallpaperBlur: 12, uiSize: 18 });
    fs.writeFileSync(file, original);
    expect(readAppearanceSettings()).not.toHaveProperty('desktopVisibility');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    for (const desktopVisibility of [0.6, 0]) {
      await writeAppearanceSettingsPatch({ desktopVisibility });
      expect(readAppearanceSettings()).toMatchObject({ desktopVisibility, wallpaperVisibility: 0.8, wallpaperBlur: 12 });
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).desktopVisibility).toBe(desktopVisibility);
    }
    await writeAppearanceSettingsPatch({ desktopVisibility: null });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(JSON.parse(original));
  });

  it('keeps blur opt-in, preserves explicit zero and deletes only its override on reset', async () => {
    const file = path.join(h.dir, 'appearance-settings.json');
    const original = JSON.stringify({ uiSize: 18, wallpaperVisibility: 0.5 });
    fs.writeFileSync(file, original);
    expect(readAppearanceSettings()).not.toHaveProperty('wallpaperBlur');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    await writeAppearanceSettingsPatch({ wallpaperBlur: 12 });
    h.owner = 'b';
    expect(readAppearanceSettings().wallpaperBlur).toBe(12);
    await writeAppearanceSettingsPatch({ wallpaperBlur: 0 });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).wallpaperBlur).toBe(0);
    await writeAppearanceSettingsPatch({ wallpaperBlur: null });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(JSON.parse(original));
  });
  it('keeps old preferences untouched, persists zero visibility, and removes its override on reset', async () => {
    const file = path.join(h.dir, 'appearance-settings.json');
    const original = JSON.stringify({ wallpaperOverlay: 0.35, uiSize: 18 });
    fs.writeFileSync(file, original);
    expect(readAppearanceSettings()).toMatchObject({ wallpaperOverlay: 0.35, uiSize: 18 });
    expect(readAppearanceSettings()).not.toHaveProperty('wallpaperVisibility');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    await writeAppearanceSettingsPatch({ wallpaperVisibility: 0 });
    expect(readAppearanceSettings().wallpaperVisibility).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).wallpaperVisibility).toBe(0);
    await writeAppearanceSettingsPatch({ wallpaperVisibility: 1 });
    expect(readAppearanceSettings().wallpaperVisibility).toBe(1);
    await writeAppearanceSettingsPatch({ wallpaperVisibility: null, wallpaperOverlay: 0.2 });
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved).not.toHaveProperty('wallpaperVisibility');
    expect(saved).not.toHaveProperty('wallpaperOverlay');
    expect(saved.uiSize).toBe(18);
  });
  it('shares selection, replacement and reset across accounts, including sign-out', async () => {
    await customWallpaperStore.writePatchAtomic({ url: urlA });
    await writeAppearanceSettingsPatch({ wallpaperId: 'custom' });
    for (const owner of ['b', '']) {
      h.owner = owner;
      h.pending = true;
      expect(readAppearanceSettings()).toMatchObject({
        wallpaperId: 'custom',
        customWallpaperUrl: urlA,
      });
    }
    h.owner = 'b';
    h.pending = false;
    await customWallpaperStore.writePatchAtomic({ url: urlB });
    h.owner = 'a';
    expect(readAppearanceSettings()).toMatchObject({
      wallpaperId: 'custom',
      customWallpaperUrl: urlB,
    });
    await resetAppearanceSettings();
    h.owner = 'b';
    expect(readAppearanceSettings()).toMatchObject({
      wallpaperId: 'none',
      customWallpaperUrl: urlB,
    });
    await writeAppearanceSettingsPatch({ wallpaperId: 'cindy-dream' });
    h.owner = 'a';
    expect(readAppearanceSettings().wallpaperId).toBe('cindy-dream');
  });

  it('preserves unreadable shared settings until an explicit reset', async () => {
    const target = path.join(h.dir, 'custom-wallpaper.json');
    fs.writeFileSync(target, '{broken');
    expect(readCustomWallpaperUrl()).toBe('');
    await expect(customWallpaperStore.writePatchAtomic({ url: urlB })).rejects.toThrow(
      'unreadable',
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('{broken');
  });
});
