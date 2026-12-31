import { EventEmitter } from 'node:events';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { broadcastWindowHiddenState } from '../windowHiddenBroadcast.js';
import { applyDockIcon } from '../app-icon.js';
import { ensureMainAppPresence, installDockCloseBehavior, restoreDockAfterClose, scheduleMainAppPresenceRestore } from '../appPresence.js';

const state = vi.hoisted(() => ({
  policy: vi.fn(),
  windows: vi.fn(),
  hide: vi.fn(),
  icon: 'cat',
  dark: false,
  visible: false,
  setIcon: vi.fn(),
  show: vi.fn<() => Promise<void>>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: state.windows },
  app: {
    on: vi.fn(),
    isPackaged: true,
    setActivationPolicy: state.policy,
    dock: { hide: state.hide, isVisible: () => state.visible, show: state.show, setIcon: state.setIcon },
  },
  nativeTheme: { get shouldUseDarkColors() { return state.dark; } },
}));
vi.mock('../appearance-settings-store.js', () => ({ readAppearanceSettings: () => ({ appIcon: state.icon }) }));
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

beforeEach(() => {
  vi.stubGlobal('process', { ...process, platform: 'darwin', resourcesPath: '/resources' });
  state.visible = false;
  state.dark = false;
  state.show.mockResolvedValue(undefined);
});

afterEach(() => {
  restoreDockAfterClose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('reapplies the same icon only after Dock show completes and caches it again', async () => {
  state.icon = 'cat';
  applyDockIcon();
  expect(state.setIcon).toHaveBeenCalledTimes(1);
  const shown = Promise.withResolvers<void>();
  state.show.mockReturnValueOnce(shown.promise);
  const pending = ensureMainAppPresence('restore');
  expect(state.setIcon).toHaveBeenCalledTimes(1);
  shown.resolve();
  await pending;
  expect(state.setIcon).toHaveBeenCalledTimes(2);
  expect(state.setIcon.mock.calls[1]).toEqual(state.setIcon.mock.calls[0]);
  state.visible = true;
  await ensureMainAppPresence('delayed');
  applyDockIcon();
  expect(state.show).toHaveBeenCalledTimes(1);
  expect(state.setIcon).toHaveBeenCalledTimes(2);
});

it('reads the current theme when the Dock returns', async () => {
  state.icon = 'mark';
  applyDockIcon();
  expect(state.setIcon).toHaveBeenLastCalledWith(path.join('/resources', 'app-icons', 'mark-light.png'));
  state.dark = true;
  await ensureMainAppPresence('restore');
  expect(state.setIcon).toHaveBeenLastCalledWith(path.join('/resources', 'app-icons', 'mark-dark.png'));
});

it('leaves the packaged default Dock tile to macOS', async () => {
  state.icon = 'wordmark';
  applyDockIcon();
  state.setIcon.mockClear();
  state.icon = 'default';
  await ensureMainAppPresence('restore');
  applyDockIcon();
  expect(state.show).toHaveBeenCalledOnce();
  expect(state.setIcon).not.toHaveBeenCalled();
});

function dockFixture() {
  const window = (visible: boolean) => Object.assign(new EventEmitter(), {
    webContents: { isDestroyed: () => false, send: vi.fn() },
    isVisible: vi.fn(() => visible),
    isMinimized: vi.fn(() => false),
    isDestroyed: vi.fn(() => false),
  });
  const main = window(false);
  const secondary = window(false);
  const voice = window(true);
  state.windows.mockReturnValue([main, secondary, voice]);
  const enabled = vi.fn(() => true);
  const reachable = vi.fn(() => true);
  const quitting = vi.fn(() => false);
  const close = installDockCloseBehavior({
    main: () => main as unknown as Electron.BrowserWindow,
    enabled, reachable, quitting,
    transient: win => Object.is(win, voice),
  });
  return { main, secondary, voice, enabled, reachable, quitting, close };
}

it('requires opt-in, a reachable menu bar and a completed main window close', () => {
  const f = dockFixture();
  f.enabled.mockReturnValueOnce(false);
  f.close();
  f.reachable.mockReturnValueOnce(false);
  f.close();
  f.main.isVisible.mockReturnValueOnce(true);
  f.close();
  f.quitting.mockReturnValueOnce(true);
  f.close();
  expect(state.hide).not.toHaveBeenCalled();
});

it('waits for secondary windows and restores on reopening without hiding on ordinary minimization', () => {
  const f = dockFixture();
  f.secondary.isVisible.mockReturnValue(true);
  f.close();
  expect(state.hide).not.toHaveBeenCalled();
  f.secondary.isVisible.mockReturnValue(false);
  f.secondary.isMinimized.mockReturnValueOnce(true);
  f.secondary.emit('hide');
  expect(state.hide).not.toHaveBeenCalled();
  f.secondary.emit('closed');
  expect(state.hide).toHaveBeenCalledOnce();
  f.main.emit('show');
  expect(state.show).toHaveBeenCalledOnce();
  f.main.emit('hide');
  expect(state.hide).toHaveBeenCalledOnce();
});

it('keeps the Dock hidden through delayed voice restores and recovers on menu bar loss', async () => {
  vi.useFakeTimers();
  const f = dockFixture();
  f.close();
  expect(state.hide).toHaveBeenCalledOnce();
  f.voice.emit('show');
  scheduleMainAppPresenceRestore('voice');
  await vi.advanceTimersByTimeAsync(300);
  expect(state.show).not.toHaveBeenCalled();
  f.reachable.mockReturnValue(false);
  restoreDockAfterClose();
  expect(state.show).toHaveBeenCalledOnce();
});

it('reasserts hiding when a previous asynchronous Dock show finishes late', async () => {
  const shown = Promise.withResolvers<void>();
  state.show.mockReturnValueOnce(shown.promise);
  const pending = ensureMainAppPresence('prior-show');
  dockFixture().close();
  shown.resolve();
  await pending;
  expect(state.hide).toHaveBeenCalledTimes(2);
});

it('syncs the Dock on explicit sidebar visibility changes without native events', () => {
  const f = dockFixture();
  f.close();
  expect(state.hide).toHaveBeenCalledOnce();
  const sidebar = f.secondary as unknown as Electron.BrowserWindow;
  f.secondary.isVisible.mockReturnValue(true);
  broadcastWindowHiddenState(sidebar);
  expect(state.show).toHaveBeenCalledOnce();
  f.secondary.isVisible.mockReturnValue(false);
  broadcastWindowHiddenState(sidebar);
  expect(state.hide).toHaveBeenCalledTimes(2);
});

it('falls back to accessory mode if macOS ignores a quick Dock hide after showing a sidebar', () => {
  const f = dockFixture();
  f.secondary.isVisible.mockReturnValue(true);
  f.close();
  state.visible = true;
  f.secondary.isVisible.mockReturnValue(false);
  broadcastWindowHiddenState(f.secondary as unknown as Electron.BrowserWindow);
  expect(state.hide).toHaveBeenCalledOnce();
  expect(state.policy).toHaveBeenCalledWith('accessory');
  state.visible = false;
  f.main.emit('show');
  expect(state.policy).toHaveBeenLastCalledWith('regular');
  expect(state.show).toHaveBeenCalledOnce();
});
