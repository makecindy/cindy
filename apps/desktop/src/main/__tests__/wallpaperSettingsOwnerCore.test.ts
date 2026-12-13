import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_APPEARANCE_SETTINGS, normalizeAppearanceSettings } from '../../shared/appearanceSettings.js';
import { createBlobStore } from '../cindy-media/blobStore.js';
import { createCompanionWallpaperCommands, createProfileWallpaperLock } from '../companionWallpaperCommandsCore.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { createCompanionWallpaperStore, createWallpaperSettingsOwner } from '../wallpaperSettingsOwnerCore.js';

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g4-owner-')));
});
afterEach(() => fs.rmSync(dir, { force: true, recursive: true }));

const url = (digit: string) => 'cindy-media://client-wallpaper/' + digit.repeat(64) + '.webp';
const file = (name: string) => path.join(dir, name + '.json');
const write = (name: string, value: unknown) => fs.writeFileSync(file(name), JSON.stringify(value));
const check = () => expect(fs.existsSync(dir)).toBe(true);

function setup() {
  const store = createOverrideSettingsFile({
    filePath: () => file('appearance-settings'),
    defaults: DEFAULT_APPEARANCE_SETTINGS,
    normalize: normalizeAppearanceSettings,
    label: 'appearance', log: { info: vi.fn(), warn: vi.fn() },
  });
  const blobs = createBlobStore({ getUserDataDir: () => dir });
  const owner = createWallpaperSettingsOwner(dir, {
    read: store.readStrict, updateAtomic: store.updateAtomic, referencedWallpapers: () => [url('4')],
  }, blobs.blobUrl);
  return { owner, store, blobs };
}

it('projects fallback, playlist, buddy, theme and CDN references without deleting unreferenced files', async () => {
  const { owner, blobs } = setup();
  write('custom-wallpaper', { url: url('1'), fallbackUrl: url('2') });
  write('companion-wallpapers', { entries: { buddy: { wallpaperId: 'custom', customWallpaperUrl: url('3') } } });
  write('wallpaper-playlist', { entries: [{ name: 'one', key: url('5') }], current: url('5') });
  const item = await blobs.writeBlob({ buffer: Buffer.from('untouched'), mimeType: 'image/webp', scope: 'client-wallpaper' });
  expect(owner.references()).toEqual(expect.arrayContaining(['1', '2', '3', '4', '5'].map(url)));
  expect(owner.references().some(ref => ref.endsWith('.mp4'))).toBe(true);
  expect(await owner.companion('remove-wallpaper', 'buddy', undefined, check, check)).toEqual({});
  expect(owner.references()).not.toContain(url('3'));
  expect(fs.existsSync(blobs.resolveHashRef(item.hash, item.ext, 'client-wallpaper').absPath)).toBe(true);
  write('custom-wallpaper', { url: '../invalid' });
  expect(() => owner.references()).toThrow();
});

it.each([true, false])('removes the custom setting without stopping an active playlist (%s)', async active => {
  const { owner, store } = setup();
  await store.writePatchAtomic({ wallpaperId: 'custom', uiSize: 16 });
  write('custom-wallpaper', { url: url('1') });
  if (active) write('wallpaper-playlist', { entries: [{ key: url('2'), name: 'two' }], current: url('2') });
  const value = await owner.remove(check, check);
  expect(value.wallpaperId).toBe(active ? 'custom' : 'none');
  expect(value.uiSize).toBe(16);
  expect(fs.existsSync(file('custom-wallpaper'))).toBe(false);
  expect(owner.references()).not.toContain(url('1'));
  if (active) expect(owner.references()).toContain(url('2'));
});

it('preserves unrelated entries when concurrent writers acquire the same profile lock', async () => {
  const { owner } = setup();
  const other = createCompanionWallpaperStore(() => dir, createProfileWallpaperLock(() => dir));
  await Promise.all([
    owner.companion('set-patch', 'a', { wallpaperId: 'cindy-window' }, check, check),
    other.patchCompanionWallpaper('b', { wallpaperId: 'dune-dawn' }),
  ]);
  expect(Object.keys(other.readCompanionWallpapers()).sort()).toEqual(['a', 'b']);
  const map = await owner.companion('reset', 'a', undefined, check, check);
  expect(Object.keys(map)).toEqual(['b']);
  await expect(owner.companion('set-patch', 'b', { customWallpaperUrl: url('1') }, check, check)).rejects.toThrow('INVALID_PARAMS');
  expect(other.readCompanionWallpapers()).toEqual(map);
});

it('checks write admission before recycling and separates a committed reply from cleanup', async () => {
  const lock = createProfileWallpaperLock(() => dir);
  const buddy = createCompanionWallpaperStore(() => dir, lock);
  const recycle = vi.fn(async () => undefined);
  const command = createCompanionWallpaperCommands({
    lock, patch: buddy.patchCompanionWallpaper, clear: buddy.clearCompanionCustomWallpaperUrl,
    drop: buddy.deleteCompanionWallpaperEntry, recycle,
  });
  let held = false;
  const writable = () => { if (held) throw new Error('held'); };
  await buddy.patchCompanionWallpaper('one', { wallpaperId: 'dune-dawn' });
  const stop = buddy.companionWallpaperStore.onChanged(() => { held = true; });
  try {
    expect(await command('delete-entry', 'one', undefined, writable, check)).toEqual({});
    expect(recycle).not.toHaveBeenCalled();
    expect(buddy.readCompanionWallpapers()).toEqual({});
  } finally { stop(); }
  held = false;
  await command('delete-entry', 'one', undefined, writable, check);
  expect(recycle).toHaveBeenCalledOnce();
});
