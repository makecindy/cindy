import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApplicationMenuCommand } from '../../shared/applicationMenuCommands.js';
import { resolveNewMakerMenuCommand } from '../../shared/applicationMenuCommands.js';
import { sendApplicationMenuCommand } from '../applicationMenuDispatch.js';
import { APPLICATION_MENU_LABELS } from '../applicationMenuLabels.js';
import { createGhostProductionCallbacks } from '../cindy-brain/__tests__/ghostProductionCallbacksFixture.js';
import {
  isSecondaryAppWindow,
  registerSecondaryAppWindow,
  unregisterSecondaryAppWindow,
} from '../secondaryWindowRegistry.js';

const bind = createGhostProductionCallbacks<{
  installApplicationMenu: (mainWindow: BrowserWindow, locale?: 'en') => void;
}>({
  source: new URL('../bootstrap-electron.ts', import.meta.url),
  functions: ['dispatchApplicationMenuCommand', 'installApplicationMenu'],
});

interface FakeWindowHandle {
  win: BrowserWindow;
  calls: string[];
  commands: ApplicationMenuCommand[];
  destroy: () => void;
  finishLoad: () => void;
}

const registeredWindows: BrowserWindow[] = [];

function createFakeWindow(opts: { visible?: boolean; loading?: boolean } = {}): FakeWindowHandle {
  let visible = opts.visible ?? true;
  let destroyed = false;
  let loading = opts.loading ?? false;
  const calls: string[] = [];
  const commands: ApplicationMenuCommand[] = [];
  const loadListeners: Array<() => void> = [];
  const win = {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => false,
    isFocused: () => false,
    show: () => {
      visible = true;
      calls.push('show');
    },
    focus: () => {
      calls.push('focus');
    },
    restore: () => {
      calls.push('restore');
    },
    on: vi.fn(),
    once: vi.fn(),
    webContents: {
      isLoading: () => loading,
      getURL: () => 'app://renderer/#/cc-agent/session-1',
      on: vi.fn(),
      once: (event: string, listener: () => void) => {
        if (event === 'did-finish-load') loadListeners.push(listener);
      },
      send: (_channel: string, command: ApplicationMenuCommand) => {
        commands.push(command);
      },
    },
  } as unknown as BrowserWindow;

  return {
    win,
    calls,
    commands,
    destroy: () => {
      destroyed = true;
    },
    finishLoad: () => {
      loading = false;
      for (const listener of loadListeners.splice(0)) listener();
    },
  };
}

function registerSecondary(handle: FakeWindowHandle, bootSession: string): void {
  registerSecondaryAppWindow(handle.win, { bootSession, bootDeviceId: null });
  registeredWindows.push(handle.win);
}

function installDarwinMenu(mainWindow: BrowserWindow, getFocusedWindow: () => BrowserWindow | null) {
  let template: MenuItemConstructorOptions[] = [];
  const { installApplicationMenu } = bind({
    process: { ...process, platform: 'darwin' },
    app: { isPackaged: true },
    BrowserWindow: { getFocusedWindow },
    Menu: {
      buildFromTemplate: (items: MenuItemConstructorOptions[]) => {
        template = items;
        return { items };
      },
      setApplicationMenu: vi.fn(),
    },
    APPLICATION_MENU_LABELS,
    BRAND_NAME: 'Cindy',
    CLI_COMMAND_NAME: 'cindy',
    PAGE_ZOOM_FACTOR_STEP: 0.1,
    mainWindowRef: mainWindow,
    isSecondaryAppWindow,
    sendApplicationMenuCommand,
    resolveNewMakerMenuCommand,
    isAppShortcutRecordingActive: () => false,
    menuAcceleratorFor: (id: string) => (id === 'new-maker' ? 'CommandOrControl+N' : 'CommandOrControl+B'),
    persistedZoomMenuItems: () => [],
    createOpenLogsMenuItem: () => ({ label: 'Open Logs' }),
    installCindyCliCommand: vi.fn(),
  });

  installApplicationMenu(mainWindow, 'en');

  const findMenuItem = (label: string): MenuItemConstructorOptions => {
    for (const top of template) {
      const sub = top.submenu;
      if (!Array.isArray(sub)) continue;
      for (const item of sub) {
        if (item.label === label) return item;
      }
    }
    throw new Error(`Menu item not found: ${label}`);
  };

  return {
    newMaker: findMenuItem(APPLICATION_MENU_LABELS.en.newMaker),
    toggleSidebar: findMenuItem(APPLICATION_MENU_LABELS.en.toggleSidebar),
    settings: findMenuItem(APPLICATION_MENU_LABELS.en.settings),
  };
}

afterEach(() => {
  while (registeredWindows.length > 0) {
    unregisterSecondaryAppWindow(registeredWindows.pop()!);
  }
});

describe('macOS application menu secondary window dispatch', () => {
  it('routes Cmd+N and File > New Maker to the focused secondary window without showing a hidden main window', () => {
    const main = createFakeWindow({ visible: false });
    const secondary = createFakeWindow({ visible: true });
    registerSecondary(secondary, 'session-a');

    const menu = installDarwinMenu(main.win, () => secondary.win);

    menu.newMaker.click?.({} as never, secondary.win as never, { triggeredByAccelerator: true } as never);
    menu.newMaker.click?.({} as never, undefined as never, { triggeredByAccelerator: false } as never);

    expect(secondary.commands).toEqual(['new-maker-shortcut', 'new-maker']);
    expect(main.commands).toEqual([]);
    expect(main.calls).toEqual([]);
    expect(main.win.isVisible()).toBe(false);

    menu.settings.click?.({} as never, secondary.win as never, { triggeredByAccelerator: false } as never);
    expect(main.commands).toEqual(['open-settings']);
    expect(secondary.commands).toEqual(['new-maker-shortcut', 'new-maker']);
  });

  it('routes Toggle Sidebar only to the currently focused secondary window after focus moves A -> B without registering a menu accelerator', () => {
    const main = createFakeWindow({ visible: true });
    const secondaryA = createFakeWindow({ visible: true });
    const secondaryB = createFakeWindow({ visible: true });
    registerSecondary(secondaryA, 'session-a');
    registerSecondary(secondaryB, 'session-b');

    let focused: BrowserWindow = secondaryA.win;
    const menu = installDarwinMenu(main.win, () => focused);

    expect(menu.toggleSidebar.registerAccelerator).toBe(false);

    focused = secondaryB.win;
    menu.toggleSidebar.click?.({} as never, secondaryB.win as never, { triggeredByAccelerator: false } as never);

    expect(secondaryB.commands).toEqual(['toggle-sidebar']);
    expect(secondaryA.commands).toEqual([]);
    expect(main.commands).toEqual([]);
  });

  it('drops late did-finish-load delivery when the loading secondary window is destroyed and replaced before load finishes', () => {
    const main = createFakeWindow({ visible: false });
    const loadingSecondary = createFakeWindow({ visible: true, loading: true });
    const replacementSecondary = createFakeWindow({ visible: true, loading: false });
    registerSecondary(loadingSecondary, 'session-loading');
    registerSecondary(replacementSecondary, 'session-replacement');

    let focused: BrowserWindow = loadingSecondary.win;
    const menu = installDarwinMenu(main.win, () => focused);

    menu.newMaker.click?.({} as never, loadingSecondary.win as never, { triggeredByAccelerator: true } as never);
    expect(loadingSecondary.commands).toEqual([]);

    loadingSecondary.destroy();
    unregisterSecondaryAppWindow(loadingSecondary.win);
    focused = replacementSecondary.win;
    loadingSecondary.finishLoad();

    expect(loadingSecondary.commands).toEqual([]);
    expect(replacementSecondary.commands).toEqual([]);
    expect(main.commands).toEqual([]);
    expect(main.calls).toEqual([]);
  });
});
