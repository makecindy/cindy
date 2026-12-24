import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createAppIconController, macAppBundlePath } from '../app-icon.js';

const state = vi.hoisted(() => ({
  packaged: true,
  icon: 'cat',
  mode: 'light',
  setIcon: vi.fn(),
  load: vi.fn(),
  setBundleIcon: vi.fn(),
  lstat: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { get isPackaged() { return state.packaged; }, dock: { setIcon: state.setIcon } },
  nativeTheme: { shouldUseDarkColors: false },
}));
vi.mock('node:module', () => ({ createRequire: () => state.load }));
vi.mock('node:fs/promises', () => ({ lstat: state.lstat }));
vi.mock('../appearance-settings-store.js', () => ({ readAppearanceSettings: () => ({ appIcon: state.icon }) }));
vi.mock('../window-theme-mode-store.js', () => ({ readWindowThemeSnapshot: () => ({ mode: state.mode }) }));

const bundle = '/Applications/Cindy Beta.app';
const execPath = bundle + '/Contents/MacOS/Cindy';
const resourcesPath = bundle + '/Contents/Resources';
const artwork = (name: string) => path.join(resourcesPath, 'app-icons', name + '.png');

beforeEach(() => {
  vi.stubGlobal('process', { ...process, platform: 'darwin', resourcesPath, execPath });
  state.packaged = true;
  state.icon = 'cat';
  state.mode = 'light';
  state.load.mockReturnValue({ setBundleIcon: state.setBundleIcon });
  state.setBundleIcon.mockResolvedValue(true);
  state.lstat.mockResolvedValue({ isFile: () => true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('accepts only an absolute canonical app executable', () => {
  expect(macAppBundlePath(execPath)).toBe(bundle);
  for (const invalid of [
    'Cindy.app/Contents/MacOS/Cindy', '/Applications/.app/Contents/MacOS/Cindy',
    '/Applications/Cindy/Contents/MacOS/Cindy', bundle + '/Contents/MacOS/',
    bundle + '/Contents/Resources/Cindy', execPath + '/helper', execPath + '/..',
    '/Applications/../Cindy.app/Contents/MacOS/Cindy',
  ]) expect(macAppBundlePath(invalid)).toBeNull();
});

it.each([
  ['linux', true, execPath],
  ['darwin', false, '/Applications/Electron.app/Contents/MacOS/Electron'],
  ['darwin', true, '/usr/bin/node'],
] as const)('guards bundle access on %s packaged=%s for %s', async (platform, packaged, executable) => {
  vi.stubGlobal('process', { ...process, platform, execPath: executable });
  state.packaged = packaged;
  const { applyDockIcon } = createAppIconController();
  await applyDockIcon();
  expect(state.load).not.toHaveBeenCalled();
  expect(state.setIcon).toHaveBeenCalledTimes(platform === 'darwin' ? 1 : 0);
});

it('leaves the default bundle untouched across repeated events', async () => {
  state.icon = 'default';
  state.lstat.mockRejectedValue(new Error('ENOENT'));
  const { applyDockIcon, restoreDockIconAfterShow } = createAppIconController();
  await applyDockIcon();
  restoreDockIconAfterShow();
  expect(state.lstat).toHaveBeenCalledWith(path.join(bundle, 'Icon\r'));
  expect(state.lstat).toHaveBeenCalledOnce();
  expect(state.load).not.toHaveBeenCalled();
  expect(state.setIcon).not.toHaveBeenCalled();
});

it.each(['wordmark', 'mark'])('restores the saved theme and follows live changes for %s', async icon => {
  state.icon = icon;
  state.mode = 'dark';
  const { applyDockIcon, restoreDockIconAfterShow } = createAppIconController();
  const writing = applyDockIcon();
  expect(state.setIcon).toHaveBeenCalledWith(artwork(icon + '-dark'));
  await writing;
  expect(state.setBundleIcon).toHaveBeenCalledWith(bundle, artwork(icon + '-dark'));
  restoreDockIconAfterShow();
  await applyDockIcon(undefined, false);
  expect(state.setIcon).toHaveBeenLastCalledWith(artwork(icon + '-light'));
  expect(state.setBundleIcon).toHaveBeenLastCalledWith(bundle, artwork(icon + '-light'));
  expect(state.setBundleIcon).toHaveBeenCalledTimes(2);
});

it('serializes a reset behind the in-flight write and skips superseded artwork', async () => {
  const writing = Promise.withResolvers<boolean>();
  const { applyDockIcon } = createAppIconController();
  const started = Promise.withResolvers<void>();
  state.setBundleIcon.mockImplementationOnce(() => {
    started.resolve();
    return writing.promise;
  });
  void applyDockIcon();
  await started.promise;
  expect(state.setBundleIcon).toHaveBeenCalledWith(bundle, artwork('cat'));
  state.icon = 'mark';
  applyDockIcon();
  state.icon = 'default';
  const reset = applyDockIcon();
  expect(state.setIcon).toHaveBeenLastCalledWith(path.join(resourcesPath, 'icon-dock.png'));
  expect(state.setBundleIcon).toHaveBeenCalledOnce();
  writing.resolve(true);
  await reset;
  expect(state.setBundleIcon).toHaveBeenLastCalledWith(bundle, null);
  expect(state.setBundleIcon).toHaveBeenCalledTimes(2);
});

it('reconciles a replacement bundle on each fresh launch', async () => {
  state.lstat.mockRejectedValue(new Error('ENOENT'));
  for (const count of [1, 2]) {
    const { applyDockIcon } = createAppIconController();
    void applyDockIcon();
    await applyDockIcon();
    expect(state.setBundleIcon).toHaveBeenCalledTimes(count);
    expect(state.setBundleIcon).toHaveBeenLastCalledWith(bundle, artwork('cat'));
  }
});

it('keeps the Dock responsive after missing and read-only native operations', async () => {
  state.load.mockImplementationOnce(() => { throw new Error('MODULE_NOT_FOUND'); });
  state.setBundleIcon.mockResolvedValue(false);
  const { applyDockIcon } = createAppIconController();
  await applyDockIcon();
  expect(state.load).toHaveBeenCalledOnce();
  state.icon = 'mark';
  await applyDockIcon();
  expect(state.setBundleIcon).toHaveBeenCalledOnce();
  expect(state.setIcon).toHaveBeenCalledWith(artwork('cat'));
  expect(state.setIcon).toHaveBeenLastCalledWith(artwork('mark-light'));
});
