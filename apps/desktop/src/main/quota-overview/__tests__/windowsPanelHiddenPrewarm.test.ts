import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const ipcListeners = new Map<string, (...args: unknown[]) => void>();
  let lastWindow: unknown = null;
  return {
    ipcListeners,
    getWindow: () => lastWindow,
    setWindow: (next: unknown) => {
      lastWindow = next;
    },
  };
});

vi.mock('electron', () => ({
  app: {
    commandLine: { hasSwitch: () => true, appendSwitch: vi.fn(), removeSwitch: vi.fn() },
  },
  ipcMain: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      mocks.ipcListeners.set(channel, listener);
    },
    removeListener: (channel: string) => {
      mocks.ipcListeners.delete(channel);
    },
  },
  screen: {
    getCursorScreenPoint: () => ({ x: 1700, y: 950 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1032 } }),
  },
}));
vi.mock('../../deepLink.js', () => ({ focusMainWindow: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  isTrustedAppRendererEvent: () => true,
  isTrustedAppRendererWindow: () => true,
}));
vi.mock('../../menubar/settingsStore.js', () => ({ sanitizeMenubarSettingsPatch: (v: unknown) => v }));
vi.mock('../panelController.js', () => ({
  QuotaPanelController: class {
    settings = { enabled: true };
    view = { sources: [] };
    start() {}
    stop() {}
    handle() {}
    updateSettings() {}
  },
}));

/** In-memory BrowserWindow: visibility changes emit the native show / hide events. */
vi.mock('../../resource-usage-window/window.js', () => ({
  createResourceUsageWindow: () => {
    let visible = false;
    let bounds = { x: 0, y: 0, width: 360, height: 516 };
    const webContents = Object.assign(new EventEmitter(), {
      id: 7,
      send: vi.fn(),
      getZoomFactor: () => 1,
      isDestroyed: () => false,
    });
    const win = Object.assign(new EventEmitter(), {
      webContents,
      isDestroyed: () => false,
      isVisible: () => visible,
      isFocused: () => visible,
      isMinimized: () => false,
      isFullScreen: () => false,
      setSkipTaskbar: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      setResizable: vi.fn(),
      setTitle: vi.fn(),
      setBounds: (next: typeof bounds) => {
        bounds = { ...next };
      },
      getBounds: () => bounds,
      show: vi.fn(() => {
        visible = true;
        win.emit('show');
      }),
      showInactive: vi.fn(() => {
        visible = true;
        win.emit('show');
      }),
      focus: vi.fn(),
      moveTop: vi.fn(),
      hide: vi.fn(() => {
        visible = false;
        win.emit('hide');
      }),
      destroy: vi.fn(),
    });
    mocks.setWindow(win);
    return win;
  },
}));

import { TRAY_EVENT } from '../../../shared/quotaTray.js';
import { WindowsQuotaPanel } from '../windowsPanel.js';

type FakeWindow = EventEmitter & { webContents: unknown; isVisible: () => boolean };

// Review (#14381): on Linux the resource-usage controller treats hidden prewarm as active
// work by default, so a tray card whose renderer sent `ready` but not yet `painted` looked
// "open" and the first tray click dismissed it instead of showing it.
// Production entry: WindowsQuotaPanel with the real ResourceUsageWindowController; only the
// Electron window is in memory. Minimal failing input: prewarm → ready → toggle → painted.
// Tier: unit.
describe('WindowsQuotaPanel hidden prewarm', () => {
  const originalPlatform = process.platform;
  let panel: WindowsQuotaPanel;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    mocks.ipcListeners.clear();
    mocks.setWindow(null);
    const owner = {
      isDestroyed: () => false,
      isMinimized: () => false,
      webContents: { id: 1 },
    } as unknown as Electron.BrowserWindow;
    panel = new WindowsQuotaPanel(() => owner, vi.fn());
  });

  afterEach(() => {
    panel.dispose();
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('shows the card on the first tray click while the prewarmed renderer has not painted yet', () => {
    panel.prewarm();
    const win = mocks.getWindow() as FakeWindow;
    const onTrayEvent = mocks.ipcListeners.get(TRAY_EVENT)!;
    onTrayEvent({ sender: win.webContents }, 'ready');
    expect(win.isVisible()).toBe(false);

    panel.toggle();
    onTrayEvent({ sender: win.webContents }, 'painted');

    expect(win.isVisible()).toBe(true);
  });
});
