import type { BrowserWindow } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import { createGhostProductionCallbacks } from '../cindy-brain/__tests__/ghostProductionCallbacksFixture.js';
import {
  isPrewarmedSecondaryWindow,
  markPrewarmedSecondaryWindow,
} from '../secondaryWindowRegistry.js';
import { isAppContentWindow, markAppContentWindow } from '../windowFocusClassifier.js';

const bind = createGhostProductionCallbacks<{
  activate: (event: unknown, hasVisibleWindows?: boolean) => void;
}>({
  source: new URL('../bootstrap-electron.ts', import.meta.url),
  callbacks: { activate: ['app.on', 'activate'] },
});

interface FakeWindow {
  win: BrowserWindow;
  showCalls: number;
  focusCalls: number;
  setVisible: (next: boolean) => void;
  setMinimized: (next: boolean) => void;
  destroy: () => void;
}

function createFakeWindow(opts: {
  visible?: boolean;
  minimized?: boolean;
  destroyed?: boolean;
  appContent?: boolean;
  prewarmed?: boolean;
} = {}): FakeWindow {
  let visible = opts.visible ?? false;
  let minimized = opts.minimized ?? false;
  let destroyed = opts.destroyed ?? false;
  const handle: FakeWindow = {
    win: null as unknown as BrowserWindow,
    showCalls: 0,
    focusCalls: 0,
    setVisible: (next) => {
      visible = next;
    },
    setMinimized: (next) => {
      minimized = next;
    },
    destroy: () => {
      destroyed = true;
    },
  };
  const win = {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    show: () => {
      visible = true;
      handle.showCalls += 1;
    },
    focus: () => {
      handle.focusCalls += 1;
    },
    webContents: {},
  } as unknown as BrowserWindow;
  handle.win = win;
  if (opts.appContent) markAppContentWindow(win);
  if (opts.prewarmed) markPrewarmedSecondaryWindow(win);
  return handle;
}

describe('macOS app activate visible window handling', () => {
  it('keeps the main window hidden and does not steal focus when a standalone task window is visible', () => {
    const main = createFakeWindow({ visible: false, appContent: true });
    const standalone = createFakeWindow({ visible: true, appContent: true });
    const allWindows = [main.win, standalone.win];
    const focusMainWindow = vi.fn(() => {
      main.win.show();
      main.win.focus();
      return true;
    });
    const createWindow = vi.fn();

    const { activate } = bind({
      BrowserWindow: { getAllWindows: () => allWindows },
      isAppContentWindow,
      isPrewarmedSecondaryWindow,
      startupGate: { canRunPrimaryLifecycle: true },
      isGlobalVoiceInputOverlayVisible: () => false,
      startupWindowCreationAllowed: true,
      focusMainWindow,
      createWindow,
    });

    activate({}, true);

    expect(focusMainWindow).not.toHaveBeenCalled();
    expect(createWindow).not.toHaveBeenCalled();
    expect(main.win.isVisible()).toBe(false);
    expect(main.showCalls).toBe(0);
    expect(main.focusCalls).toBe(0);
  });

  it('restores a hidden main window once or creates one window when only a prewarmed spare window remains', () => {
    const main = createFakeWindow({ visible: false, appContent: true });
    const prewarmed = createFakeWindow({ visible: true, appContent: true, prewarmed: true });
    const allWindows = [main.win, prewarmed.win];
    const createdWindows: FakeWindow[] = [];
    const state: { currentMain: FakeWindow | null } = { currentMain: main };
    const focusMainWindow = vi.fn(() => {
      if (!state.currentMain || state.currentMain.win.isDestroyed()) return false;
      state.currentMain.win.show();
      state.currentMain.win.focus();
      return true;
    });
    const createWindow = vi.fn(() => {
      const created = createFakeWindow({ visible: false, appContent: true });
      createdWindows.push(created);
      state.currentMain = created;
      allWindows.push(created.win);
    });

    const { activate } = bind({
      BrowserWindow: { getAllWindows: () => allWindows },
      isAppContentWindow,
      isPrewarmedSecondaryWindow,
      startupGate: { canRunPrimaryLifecycle: true },
      isGlobalVoiceInputOverlayVisible: () => false,
      startupWindowCreationAllowed: true,
      focusMainWindow,
      createWindow,
    });

    activate({}, true);
    activate({}, true);

    expect(focusMainWindow).toHaveBeenCalledOnce();
    expect(createWindow).not.toHaveBeenCalled();
    expect(main.showCalls).toBe(1);
    expect(main.focusCalls).toBe(1);

    main.destroy();
    state.currentMain = null;
    focusMainWindow.mockClear();

    activate({}, true);
    activate({}, true);

    expect(createWindow).toHaveBeenCalledOnce();
    expect(focusMainWindow).toHaveBeenCalledTimes(2);
    expect(createdWindows).toHaveLength(1);
    expect(createdWindows[0]!.win.isVisible()).toBe(true);
  });

  it('blocks activation while startup is gated or voice overlay is visible, then evaluates current visible windows once lifted', () => {
    const main = createFakeWindow({ visible: false, appContent: true });
    const standalone = createFakeWindow({ visible: true, appContent: true });
    const allWindows = [main.win, standalone.win];
    const startupGate = { canRunPrimaryLifecycle: false };
    let overlayVisible = false;
    let windowCreationAllowed = false;
    const focusMainWindow = vi.fn(() => {
      main.win.show();
      main.win.focus();
      return true;
    });
    const createWindow = vi.fn();

    const makeActivate = () =>
      bind({
        BrowserWindow: { getAllWindows: () => allWindows },
        isAppContentWindow,
        isPrewarmedSecondaryWindow,
        startupGate,
        isGlobalVoiceInputOverlayVisible: () => overlayVisible,
        startupWindowCreationAllowed: windowCreationAllowed,
        focusMainWindow,
        createWindow,
      }).activate;

    makeActivate()({}, false);
    startupGate.canRunPrimaryLifecycle = true;
    makeActivate()({}, false);
    windowCreationAllowed = true;
    overlayVisible = true;
    makeActivate()({}, false);

    expect(focusMainWindow).not.toHaveBeenCalled();
    expect(createWindow).not.toHaveBeenCalled();

    overlayVisible = false;
    makeActivate()({}, true);
    expect(focusMainWindow).not.toHaveBeenCalled();
    expect(createWindow).not.toHaveBeenCalled();

    standalone.setVisible(false);
    makeActivate()({}, false);
    expect(focusMainWindow).toHaveBeenCalledOnce();
    expect(main.win.isVisible()).toBe(true);
  });
});
