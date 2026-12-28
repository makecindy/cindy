import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const ipcListeners = new Map<string, (...args: unknown[]) => void>();
  let lastWindow: unknown = null;
  let cursor = { x: 1700, y: 950 };
  return {
    ipcListeners,
    ipcOn: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      ipcListeners.set(channel, listener);
    }),
    handle: vi.fn(),
    created: vi.fn(),
    focusMainWindow: vi.fn(),
    getCursor: () => cursor,
    setCursor: (next: { x: number; y: number }) => {
      cursor = next;
    },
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
    on: mocks.ipcOn,
    removeListener: (channel: string) => {
      mocks.ipcListeners.delete(channel);
    },
  },
  screen: {
    getCursorScreenPoint: () => mocks.getCursor(),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1032 } }),
  },
}));
vi.mock('../../deepLink.js', () => ({ focusMainWindow: mocks.focusMainWindow }));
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
    handle = mocks.handle;
    updateSettings(patch: { enabled: boolean }) { this.settings.enabled = patch.enabled; }
  },
}));

vi.mock('../../resource-usage-window/window.js', () => ({
  createResourceUsageWindow: () => {
    let visible = false;
    let destroyed = false;
    let bounds = { x: 0, y: 0, width: 360, height: 516 };
    const webContents = Object.assign(new EventEmitter(), {
      id: 7,
      send: vi.fn(),
      getZoomFactor: () => 1,
      isDestroyed: () => destroyed,
    });
    const win = Object.assign(new EventEmitter(), {
      webContents,
      isDestroyed: () => destroyed,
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
      destroy: vi.fn(() => {
        destroyed = true;
        visible = false;
        win.emit('closed');
      }),
    });
    mocks.created();
    mocks.setWindow(win);
    return win;
  },
}));

import { TRAY_EVENT } from '../../../shared/quotaTray.js';
import { WindowsQuotaPanel } from '../windowsPanel.js';

type FakeWindow = EventEmitter & {
  webContents: EventEmitter & { isDestroyed: () => boolean };
  show: ReturnType<typeof vi.fn>;
  showInactive: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  isVisible: () => boolean;
  isDestroyed: () => boolean;
  destroy: ReturnType<typeof vi.fn>;
};

describe('WindowsQuotaPanel hidden prewarm', () => {
  const originalPlatform = process.platform;
  let panel: WindowsQuotaPanel;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    mocks.ipcListeners.clear();
    mocks.ipcOn.mockClear();
    mocks.created.mockClear();
    mocks.handle.mockClear();
    mocks.focusMainWindow.mockClear();
    mocks.setCursor({ x: 1700, y: 950 });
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
    vi.useRealTimers();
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

  it('cancels an in-flight hover on leave and reuses its window for the next hover', () => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const ipc = mocks.ipcListeners.get(TRAY_EVENT)!;
    const bounds = { x: 1690, y: 940, width: 20, height: 20 };
    const position = { x: 1700, y: 950 };
    panel.start();
    panel.hover(bounds, position);
    panel.hover(bounds, position);
    expect(mocks.created).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    const win = mocks.getWindow() as FakeWindow;
    panel.hover(bounds, position);
    panel.leaveTray();
    ipc({ sender: win.webContents }, 'ready');
    ipc({ sender: win.webContents }, 'painted');
    vi.advanceTimersByTime(5_000);
    expect(win.isVisible()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    panel.hover(bounds, position);
    vi.advanceTimersByTime(100);
    expect(win.isVisible()).toBe(true);
    panel.leaveTray();
    expect(win.isVisible()).toBe(true);
    panel.dismiss();
    panel.hover(bounds, position);
    vi.advanceTimersByTime(100);
    ipc({ sender: win.webContents }, 'painted');
    expect(win.isVisible()).toBe(true);
    expect(mocks.created).toHaveBeenCalledTimes(1);
  });

  describe.each(['did-fail-load', 'ready timeout'])('cold recovery after %s', failure => {
    function hover() {
      panel.hover({ x: 1690, y: 940, width: 20, height: 20 }, { x: 1700, y: 950 });
      vi.advanceTimersByTime(100);
    }

    function replaceFirstWindow() {
      const first = mocks.getWindow() as FakeWindow;
      if (failure === 'ready timeout') vi.advanceTimersByTime(5000);
      else first.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', '', true);
      expect(first.isDestroyed()).toBe(true);
      expect(mocks.created).toHaveBeenCalledTimes(2);
      return mocks.getWindow() as FakeWindow;
    }

    function finishLoading(win: FakeWindow) {
      const ipc = mocks.ipcListeners.get(TRAY_EVENT)!;
      ipc({ sender: win.webContents }, 'ready');
      ipc({ sender: win.webContents }, 'painted');
    }

    beforeEach(() => {
      vi.useFakeTimers();
      Object.defineProperty(process, 'platform', { value: 'win32' });
      panel.start();
    });

    it('cancels the replacement on tray leave and allows a later hover', () => {
      hover();
      const replacement = replaceFirstWindow();
      panel.leaveTray();
      finishLoading(replacement);
      expect(replacement.show).not.toHaveBeenCalled();
      expect(replacement.showInactive).not.toHaveBeenCalled();
      expect(replacement.focus).not.toHaveBeenCalled();
      hover();
      expect(replacement.showInactive).toHaveBeenCalledOnce();
      expect(replacement.focus).not.toHaveBeenCalled();
    });

    it('shows the replacement without focus while the hover continues', () => {
      hover();
      const replacement = replaceFirstWindow();
      finishLoading(replacement);
      expect(replacement.showInactive).toHaveBeenCalledOnce();
      expect(replacement.show).not.toHaveBeenCalled();
      expect(replacement.focus).not.toHaveBeenCalled();
    });

    it('shows and focuses the replacement for an explicit open', () => {
      panel.open();
      const replacement = replaceFirstWindow();
      panel.leaveTray();
      finishLoading(replacement);
      expect(replacement.show).toHaveBeenCalledOnce();
      expect(replacement.focus).toHaveBeenCalledOnce();
      expect(replacement.showInactive).not.toHaveBeenCalled();
    });
  });

  it('destroys hidden, hovering and visible cards and rebuilds without accumulating timers or IPC listeners', () => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const ipc = mocks.ipcListeners.get(TRAY_EVENT)!;
    const bounds = { x: 1690, y: 940, width: 20, height: 20 };
    const position = { x: 1700, y: 950 };
    panel.start();
    panel.hover(bounds, position);
    panel.setEnabled(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.created).not.toHaveBeenCalled();
    panel.setEnabled(true);
    for (let cycle = 0; cycle < 10; cycle++) {
      panel.hover(bounds, position);
      vi.advanceTimersByTime(100);
      const win = mocks.getWindow() as FakeWindow;
      expect(win.isDestroyed()).toBe(false);
      panel.hover(bounds, position);
      if (cycle % 2) {
        vi.advanceTimersByTime(100);
        ipc({ sender: win.webContents }, 'ready');
        ipc({ sender: win.webContents }, 'painted');
        expect(win.isVisible()).toBe(true);
        ipc({ sender: win.webContents }, 'refresh');
        expect(mocks.handle).toHaveBeenLastCalledWith({ type: 'refresh' });
      }
      expect(panel.setEnabled(false).enabled).toBe(false);
      panel.setEnabled(false);
      expect(win.destroy).toHaveBeenCalledTimes(1);
      expect(win.isDestroyed()).toBe(true);
      expect(win.webContents.isDestroyed()).toBe(true);
      panel.hover(bounds, position);
      panel.toggle(bounds);
      expect(vi.getTimerCount()).toBe(0);
      expect(mocks.getWindow()).toBe(win);
      expect(panel.setEnabled(true).enabled).toBe(true);
      expect(mocks.getWindow()).toBe(win);
      panel.toggle(bounds);
      const replacement = mocks.getWindow() as FakeWindow;
      expect(replacement).not.toBe(win);
      expect(mocks.created).toHaveBeenCalledTimes(cycle + 2);
      ipc({ sender: win.webContents }, 'painted');
      expect(replacement.isVisible()).toBe(false);
      ipc({ sender: replacement.webContents }, 'painted');
      expect(replacement.isVisible()).toBe(true);
      panel.dismiss();
      expect(mocks.ipcListeners.get(TRAY_EVENT)).toBe(ipc);
    }
    expect(mocks.ipcOn).toHaveBeenCalledTimes(1);
    panel.dispose();
    expect(mocks.ipcListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('Windows renderer disconnect boundary', () => {
    const anchor = { x: 1690, y: 940, width: 20, height: 20 };

    beforeEach(() => {
      vi.useFakeTimers();
      Object.defineProperty(process, 'platform', { value: 'win32' });
      panel.start();
    });

    function finishLoading(win: FakeWindow) {
      const ipc = mocks.ipcListeners.get(TRAY_EVENT)!;
      ipc({ sender: win.webContents }, 'ready');
      ipc({ sender: win.webContents }, 'painted');
    }

    function openAndUnpin(): FakeWindow {
      panel.open(anchor);
      const win = mocks.getWindow() as FakeWindow;
      finishLoading(win);
      const ipc = mocks.ipcListeners.get(TRAY_EVENT)!;
      ipc({ sender: win.webContents }, 'set-pinned', true);
      ipc({ sender: win.webContents }, 'set-pinned', false);
      return win;
    }

    it('clears unpinned hover-watch timer on render-process-gone so replacement recovery is not aborted', () => {
      const first = openAndUnpin();
      mocks.setCursor({ x: 100, y: 100 });
      first.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
      const replacement = mocks.getWindow() as FakeWindow;
      expect(replacement).not.toBe(first);
      expect(first.isDestroyed()).toBe(true);

      vi.advanceTimersByTime(600);
      finishLoading(replacement);

      expect(replacement.show).toHaveBeenCalledOnce();
      expect(replacement.isVisible()).toBe(true);
    });

    it('stops unpinned hover-watch timer when recovery is exhausted and does not orphan timers on next hover', () => {
      const first = openAndUnpin();
      first.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
      const second = mocks.getWindow() as FakeWindow;
      second.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
      const third = mocks.getWindow() as FakeWindow;
      third.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });

      expect(mocks.focusMainWindow).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);

      mocks.setCursor({ x: 1700, y: 950 });
      panel.hover(anchor, mocks.getCursor());
      vi.advanceTimersByTime(100);
      panel.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('notifies QuotaPanelController open:false when an active panel window closes externally', () => {
      panel.open(anchor);
      const win = mocks.getWindow() as FakeWindow;
      finishLoading(win);
      mocks.handle.mockClear();

      win.emit('closed');

      expect(mocks.handle).toHaveBeenCalledWith({ type: 'panel', open: false });
      expect(vi.getTimerCount()).toBe(0);

      panel.open(anchor);
      const replacement = mocks.getWindow() as FakeWindow;
      expect(replacement).not.toBe(win);
      finishLoading(replacement);
      expect(replacement.isVisible()).toBe(true);
    });

    it('clears preview state and avoids starting hover-watch when owner window is absent or destroyed', () => {
      panel.dispose();
      let owner: Electron.BrowserWindow | null = null;
      panel = new WindowsQuotaPanel(() => owner, vi.fn());
      panel.start();

      panel.hover(anchor, mocks.getCursor());
      vi.advanceTimersByTime(100);

      expect(mocks.focusMainWindow).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);

      owner = {
        isDestroyed: () => false,
        isMinimized: () => false,
        webContents: { id: 1 },
      } as unknown as Electron.BrowserWindow;
      panel.hover(anchor, mocks.getCursor());
      vi.advanceTimersByTime(100);
      const win = mocks.getWindow() as FakeWindow;
      finishLoading(win);
      expect(win.isVisible()).toBe(true);
    });

    it('guards destroyed windows in hover-watch, leaveTray, and toggle without throwing', () => {
      panel.hover(anchor, mocks.getCursor());
      vi.advanceTimersByTime(100);
      const win = mocks.getWindow() as FakeWindow;
      finishLoading(win);

      win.isDestroyed = () => true;
      win.isVisible = () => {
        throw new Error('Object has been destroyed');
      };
      (win as unknown as { getBounds: () => never }).getBounds = () => {
        throw new Error('Object has been destroyed');
      };

      mocks.setCursor({ x: 0, y: 0 });
      expect(() => vi.advanceTimersByTime(600)).not.toThrow();
      expect(() => panel.leaveTray()).not.toThrow();
      expect(() => panel.toggle(anchor)).not.toThrow();
    });
  });
});
