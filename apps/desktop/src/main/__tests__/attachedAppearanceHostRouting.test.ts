import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIpcError } from '../../shared/ipc-errors';
import { DEFAULT_APPEARANCE_SETTINGS, normalizeAppearanceSettings, type AppearanceSettings } from '../../shared/appearanceSettings';
import type { CompanionWallpaperMap } from '../../shared/companionWallpapers';

const state = vi.hoisted(() => ({
  userData: '',
  appData: '',
  windows: [] as Array<{ isDestroyed: () => boolean; webContents: { isDestroyed: () => boolean; send: ReturnType<typeof vi.fn>; setZoomFactor: ReturnType<typeof vi.fn> } }>,
  trustedReadWindow: vi.fn(() => true),
  pick: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'appData' ? state.appData : state.userData),
    setPath: (name: string, value: string) => { if (name === 'userData') state.userData = value; },
    on: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => state.windows, fromWebContents: vi.fn() },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  dialog: { showOpenDialog: state.pick },
  nativeTheme: { shouldUseDarkColors: false },
}));
vi.mock('../maker-host/logger-adapter.js', () => ({ desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) } }));
vi.mock('../appearance-settings-reader.js', () => ({ isTrustedAppearanceSettingsReadEvent: vi.fn(() => true), isTrustedAppearanceSettingsReadWindow: state.trustedReadWindow }));
vi.mock('../app-icon.js', () => ({ applyDockIcon: vi.fn() }));
vi.mock('../macosDesktopBlur.js', () => ({ refreshMacSidebarGeometry: vi.fn() }));

import { applyAttachedClientElectronPaths, prepareAttachedClientDataDir, resetAttachedClientDataForTest, resolveBusinessUserDataDir } from '../attachedClientDataCore';
import { setHostClientMode } from '../host-client-mode';
import { appearanceService, invalidateAppearanceStoresForHost, readAppearanceSettings, readAppearanceSettingsState, writeAppearanceSettingsPatch } from '../appearance-settings-store';
import { customWallpaperStore, readCustomWallpaperUrl } from '../custom-wallpaper-settings';
import { companionWallpaperStore, readCompanionWallpapers } from '../companion-wallpaper-settings';
import { wallpaperPlaylist } from '../wallpaper-playlist-store';
import { changeWallpaperPlaylist, importCompanionCustomWallpaper, importCustomWallpaper, recycleUnusedWallpapers } from '../custom-wallpaper';
import { resolveThemeAppearance } from '../appearance/themes';
import { publishHostAppearanceChanged, registerAppearanceSettingsIpc } from '../appearance-settings-ipc';
import { markAppContentWindow } from '../windowFocusClassifier';
import { createHostThemeSelectionController, runHostCompanionWallpaperImport, runHostGlobalWallpaperImport, runHostResetAppearanceFields } from '../attachedAppearanceClientCore';

const webp = (tag: number) => Buffer.concat([Buffer.from('5249464618000000574542505650384c0c0000002f00000010071011118888fe', 'hex'), Buffer.from([tag & 0xff, (tag >> 8) & 0xff])]);

describe('attached appearance client routing and read-only isolation', () => {
  let tmpRoot = '';
  let businessDir = '';

  beforeEach(() => {
    tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'attached-appearance-')));
    state.appData = path.join(tmpRoot, 'AppData');
    businessDir = path.join(tmpRoot, 'BusinessProfile');
    fs.mkdirSync(state.appData, { recursive: true, mode: 0o700 });
    fs.mkdirSync(businessDir, { recursive: true, mode: 0o700 });
    state.userData = businessDir;
    state.windows.length = 0;
    state.trustedReadWindow.mockReset().mockReturnValue(true);
    resetAttachedClientDataForTest();
    setHostClientMode(false);
    appearanceService.setClientThemeProjection(undefined);
  });

  afterEach(() => {
    setHostClientMode(false);
    resetAttachedClientDataForTest();
    appearanceService.setClientThemeProjection(undefined);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('reads businessDir on reopen in attached mode, keeps CindyClient isolated, and blocks direct Desktop writes', async () => {
    const layout = prepareAttachedClientDataDir({ appDataDir: state.appData, profileDir: businessDir, region: 'global', platform: 'darwin', sameDirectoryCutover: true });
    expect(layout).not.toBeNull();
    applyAttachedClientElectronPaths({ setPath: (k, v) => { if (k === 'userData') state.userData = v; } }, layout!);
    setHostClientMode(true);
    expect(state.userData).toBe(layout!.root);
    expect(resolveBusinessUserDataDir(state.userData)).toBe(businessDir);

    const url = `cindy-media://client-wallpaper/${'a'.repeat(64)}.webp`;
    const buddyUrl = `cindy-media://client-wallpaper/${'b'.repeat(64)}.webp`;
    const blobDir = path.join(businessDir, 'cindy-media', 'client-wallpaper');
    fs.mkdirSync(blobDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(blobDir, `${'a'.repeat(64)}.webp`), webp(1));
    fs.writeFileSync(path.join(blobDir, `${'b'.repeat(64)}.webp`), webp(2));
    fs.writeFileSync(path.join(businessDir, 'appearance-settings.json'), JSON.stringify({ uiSize: 19, wallpaperId: 'custom' }));
    fs.writeFileSync(path.join(businessDir, 'custom-wallpaper.json'), JSON.stringify({ url }));
    fs.writeFileSync(path.join(businessDir, 'companion-wallpapers.json'), JSON.stringify({ entries: { 'group:room-1': { wallpaperId: 'custom', customWallpaperUrl: buddyUrl } } }));

    expect(readAppearanceSettings()).toMatchObject({ uiSize: 19, wallpaperId: 'custom', customWallpaperUrl: url });
    expect(readAppearanceSettingsState().value.customWallpaperUrl).toBe(url);
    expect(readCustomWallpaperUrl()).toBe(url);
    expect(readCompanionWallpapers()).toEqual({ 'group:room-1': { wallpaperId: 'custom', wallpaperOverlay: DEFAULT_APPEARANCE_SETTINGS.wallpaperOverlay, wallpaperMotion: 'static', customWallpaperUrl: buddyUrl } });

    await expect(writeAppearanceSettingsPatch({ uiSize: 15 })).rejects.toThrow('Host owns appearance settings');
    await expect(customWallpaperStore.writePatchAtomic({ url: '' })).rejects.toThrow('Host owns custom wallpaper settings');
    await expect(companionWallpaperStore.resetAtomic()).rejects.toThrow('Host owns companion wallpaper settings');
    await expect(wallpaperPlaylist.resetAtomic()).rejects.toThrow('Host owns wallpaper playlist settings');
    await expect(importCustomWallpaper({} as never)).rejects.toThrow('Host owns custom wallpaper storage');
    await expect(importCompanionCustomWallpaper({} as never, 'bot-1')).rejects.toThrow('Host owns companion wallpaper storage');
    await expect(resolveThemeAppearance({ mode: 'dark', familyId: 'paper-local' }, () => {})).rejects.toThrow('Host owns theme wallpaper storage');

    await recycleUnusedWallpapers();
    expect(fs.existsSync(path.join(blobDir, `${'a'.repeat(64)}.webp`))).toBe(true);
    expect(fs.existsSync(path.join(blobDir, `${'b'.repeat(64)}.webp`))).toBe(true);
    for (const file of ['appearance-settings.json', 'custom-wallpaper.json', 'companion-wallpapers.json', 'wallpaper-playlist.json']) {
      expect(fs.existsSync(path.join(layout!.root, file))).toBe(false);
    }
  });

  it('refuses playlist changes before choosing or storing files, and never advances the Host playlist by timer', async () => {
    const layout = prepareAttachedClientDataDir({ appDataDir: state.appData, profileDir: businessDir, region: 'global', platform: 'darwin', sameDirectoryCutover: true });
    applyAttachedClientElectronPaths({ setPath: (k, v) => { if (k === 'userData') state.userData = v; } }, layout!);
    const picked = path.join(tmpRoot, 'picked.webp');
    fs.writeFileSync(picked, await sharp({ create: { width: 8, height: 4, channels: 3, background: 'blue' } }).webp().toBuffer());
    state.pick.mockReset().mockResolvedValue({ canceled: false, filePaths: [picked] });
    const file = path.join(businessDir, 'wallpaper-playlist.json');
    const entries = ['dune-dawn', 'dune-sphere'].map(key => ({ key, name: '' }));
    const saved = JSON.stringify({ entries, current: 'dune-dawn', trigger: 'interval', order: 'sequence', minutes: 1 });
    fs.writeFileSync(file, saved);
    const files = () => (fs.readdirSync(businessDir, { recursive: true }) as string[]).sort();
    const before = files();
    setHostClientMode(true);
    invalidateAppearanceStoresForHost();

    await expect(changeWallpaperPlaylist({ type: 'import' }, {} as never)).rejects.toThrow('Host owns wallpaper playlist storage');
    await expect(changeWallpaperPlaylist({ type: 'next' })).rejects.toThrow('Host owns wallpaper playlist storage');
    expect(state.pick).not.toHaveBeenCalled();
    expect((await changeWallpaperPlaylist({ type: 'get' })).entries).toEqual(entries);

    vi.useFakeTimers();
    try {
      registerAppearanceSettingsIpc();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(saved);
    expect(files()).toEqual(before);
  });

  it('keeps ordinary mode local writes and Linux standalone layout intact', async () => {
    await writeAppearanceSettingsPatch({ uiSize: 17 });
    expect(JSON.parse(fs.readFileSync(path.join(businessDir, 'appearance-settings.json'), 'utf8'))).toEqual({ uiSize: 17 });
    expect(prepareAttachedClientDataDir({ appDataDir: state.appData, profileDir: businessDir, region: 'global', platform: 'linux', sameDirectoryCutover: true })).toBeNull();
    expect(resolveBusinessUserDataDir(businessDir)).toBe(businessDir);
    setHostClientMode(true);
    invalidateAppearanceStoresForHost();
    expect(readAppearanceSettings().uiSize).toBe(17);
    await expect(writeAppearanceSettingsPatch({ uiSize: 20 })).rejects.toThrow('Host owns appearance settings');
  });

  it('handles cancel, invalid inputs, host failure, and account switch across global/companion imports and reset-fields', async () => {
    const noop = () => {};
    const invokeGlobal = vi.fn<(_: unknown) => Promise<AppearanceSettings>>();
    const publish = vi.fn();
    expect(await runHostGlobalWallpaperImport({ check: noop, checkDelivery: noop, pickAndPrepare: async () => null, invoke: invokeGlobal, publish })).toBeNull();
    expect(invokeGlobal).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();

    let switched = false;
    await expect(runHostGlobalWallpaperImport({
      check: () => { if (switched) throw createIpcError('OWNER_CHANGED', 'switched'); },
      checkDelivery: noop, pickAndPrepare: async () => { switched = true; return { buffer: webp(1), mimeType: 'image/webp' }; },
      invoke: invokeGlobal, publish,
    })).rejects.toThrow('switched');
    expect(invokeGlobal).not.toHaveBeenCalled();

    const returned = normalizeAppearanceSettings({ wallpaperId: 'custom', customWallpaperUrl: `cindy-media://client-wallpaper/${'c'.repeat(64)}.webp` });
    invokeGlobal.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', 'held'));
    await expect(runHostGlobalWallpaperImport({ check: noop, checkDelivery: noop, pickAndPrepare: async () => ({ buffer: webp(2), mimeType: 'image/webp' }), invoke: invokeGlobal, publish })).rejects.toThrow('held');
    expect(publish).not.toHaveBeenCalled();

    invokeGlobal.mockResolvedValueOnce(returned);
    await expect(runHostGlobalWallpaperImport({ check: noop, checkDelivery: noop, pickAndPrepare: async () => ({ buffer: webp(2), mimeType: 'image/webp' }), invoke: invokeGlobal, publish })).resolves.toEqual(returned);
    expect(publish).toHaveBeenCalledExactlyOnceWith(returned);

    const pickCompanion = vi.fn(async () => ({ buffer: webp(3), mimeType: 'image/webp' as const }));
    const invokeCompanion = vi.fn<(_: string, __: unknown) => Promise<CompanionWallpaperMap>>();
    await expect(runHostCompanionWallpaperImport('../bad', { check: noop, checkDelivery: noop, pickAndPrepare: pickCompanion, invoke: invokeCompanion })).rejects.toThrow('Invalid buddy wallpaper key');
    expect(pickCompanion).not.toHaveBeenCalled();

    const buddyMap: CompanionWallpaperMap = { 'group:team-1': { wallpaperId: 'custom', customWallpaperUrl: `cindy-media://client-wallpaper/${'d'.repeat(64)}.webp` } };
    invokeCompanion.mockResolvedValueOnce(buddyMap);
    await expect(runHostCompanionWallpaperImport('group:team-1', { check: noop, checkDelivery: noop, pickAndPrepare: pickCompanion, invoke: invokeCompanion })).resolves.toEqual(buddyMap);

    const invokeReset = vi.fn<(_: string[]) => Promise<AppearanceSettings>>();
    await expect(runHostResetAppearanceFields(['themeSelection'], { check: noop, checkDelivery: noop, invoke: invokeReset, publish })).rejects.toThrow('Invalid appearance reset');
    expect(invokeReset).not.toHaveBeenCalled();
    invokeReset.mockResolvedValueOnce(DEFAULT_APPEARANCE_SETTINGS);
    await expect(runHostResetAppearanceFields(['wallpaper', 'desktopVisibility'], { check: noop, checkDelivery: noop, invoke: invokeReset, publish })).resolves.toEqual(DEFAULT_APPEARANCE_SETTINGS);
    expect(invokeReset).toHaveBeenCalledExactlyOnceWith(['wallpaper', 'desktopVisibility']);
  });

  it('orders concurrent select-theme calls, preserves previous projection on failure, and resets on attach switch', async () => {
    const noop = () => {};
    const controller = createHostThemeSelectionController();
    const invoke = vi.fn<(_: unknown) => Promise<AppearanceSettings>>();
    const commitProjection = vi.fn();
    const publish = vi.fn();
    const base = { check: noop, checkDelivery: noop, invoke, commitProjection, readCurrent: () => DEFAULT_APPEARANCE_SETTINGS, publish };

    await expect(controller.select({ mode: 'dark', familyId: 'cindy' }, { ...base, prepareTheme: async () => ({ defaults: {} }) })).rejects.toThrow('Invalid theme package selection');
    expect(invoke).not.toHaveBeenCalled();

    const slowPrep = Promise.withResolvers<{ defaults: Partial<AppearanceSettings>; wallpaper: { buffer: Buffer; mimeType: 'image/webp' } }>();
    const older = controller.select({ mode: 'light', familyId: 'old-local' }, { ...base, prepareTheme: () => slowPrep.promise });
    const newerSettings = normalizeAppearanceSettings({ uiFamily: 'Helvetica', uiSize: 20 });
    invoke.mockResolvedValueOnce(newerSettings);
    expect(await controller.select({ mode: 'dark', familyId: 'new-local' }, { ...base, prepareTheme: async () => ({ defaults: { uiFamily: 'Helvetica', uiSize: 20 } }), readCurrent: () => newerSettings })).toEqual(newerSettings);
    expect(commitProjection).toHaveBeenCalledOnce();

    slowPrep.resolve({ defaults: { uiFamily: 'Old' }, wallpaper: { buffer: webp(9), mimeType: 'image/webp' } });
    await older;
    expect(invoke).toHaveBeenCalledOnce();
    expect(commitProjection).toHaveBeenCalledOnce();

    invoke.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', 'host held'));
    await expect(controller.select({ mode: 'dark', familyId: 'fail-local' }, { ...base, prepareTheme: async () => ({ defaults: { uiFamily: 'Broken' } }), readCurrent: () => newerSettings })).rejects.toThrow('host held');
    expect(commitProjection).toHaveBeenCalledOnce();

    const switchPrep = Promise.withResolvers<{ defaults: Partial<AppearanceSettings> }>();
    const acrossAttach = controller.select({ mode: 'dark', familyId: 'switch-local' }, { ...base, prepareTheme: () => switchPrep.promise });
    controller.reset();
    switchPrep.resolve({ defaults: { uiFamily: 'StaleInstance' } });
    await acrossAttach;
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(commitProjection).toHaveBeenCalledOnce();
  });

  it('filters private wallpaper URLs out of utility windows when publishing Host appearance changes', () => {
    const mkWin = () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn(), setZoomFactor: vi.fn() } });
    const utility = mkWin();
    const content = mkWin();
    markAppContentWindow(content as never);
    state.windows.push(utility, content);
    const payload = normalizeAppearanceSettings({ wallpaperId: 'custom', windowZoom: 1.2, customWallpaperUrl: `cindy-media://client-wallpaper/${'e'.repeat(64)}.webp` });
    publishHostAppearanceChanged(payload);
    expect(content.webContents.setZoomFactor).toHaveBeenCalledWith(1.2);
    expect(content.webContents.send).toHaveBeenCalledWith('appearance-settings:changed', payload);
    expect(utility.webContents.send).toHaveBeenCalledOnce();
    expect(utility.webContents.send.mock.calls[0][1]).not.toHaveProperty('customWallpaperUrl');
    expect(utility.webContents.send.mock.calls[0][1].wallpaperId).toBe('none');
  });
});
