import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { applyDockIcon } from '../app-icon.js';
import { ensureMainAppPresence } from '../appPresence.js';

const state = vi.hoisted(() => ({
  icon: 'cat',
  dark: false,
  visible: false,
  setIcon: vi.fn(),
  show: vi.fn<() => Promise<void>>(),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    setActivationPolicy: vi.fn(),
    dock: { isVisible: () => state.visible, show: state.show, setIcon: state.setIcon },
  },
  nativeTheme: { get shouldUseDarkColors() { return state.dark; } },
}));
vi.mock('../appearance-settings-store.js', () => ({ readAppearanceSettings: () => ({ appIcon: state.icon }) }));
vi.mock('../window-theme-mode-store.js', () => ({ readWindowThemeSnapshot: () => ({ mode: 'system' }) }));
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

beforeEach(() => {
  vi.stubGlobal('process', { ...process, platform: 'darwin', resourcesPath: '/resources' });
  state.visible = false;
  state.dark = false;
  state.show.mockResolvedValue(undefined);
});

afterEach(() => {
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
