import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  let cursor = { x: 1700, y: 950 };
  let win: (EventEmitter & {
    visible: boolean;
    bounds: { x: number; y: number; width: number; height: number };
    webContents: EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      getZoomFactor: () => number;
    };
    isDestroyed: () => boolean;
    isVisible: () => boolean;
    isFocused: () => boolean;
    setSkipTaskbar: ReturnType<typeof vi.fn>;
    setAlwaysOnTop: ReturnType<typeof vi.fn>;
    setResizable: ReturnType<typeof vi.fn>;
    setBounds: ReturnType<typeof vi.fn>;
    getBounds: () => { x: number; y: number; width: number; height: number };
    show: ReturnType<typeof vi.fn>;
    showInactive: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    moveTop: ReturnType<typeof vi.fn>;
    hide: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }) | null = null;
  let publishCallback: ((view: unknown) => void) | null = null;

  return {
    listeners,
    getCursor: () => cursor,
    setCursor: (next: { x: number; y: number }) => {
      cursor = next;
    },
    getWin: () => win,
    setWin: (next: typeof win) => {
      win = next;
    },
    getPublish: () => publishCallback,
    setPublish: (cb: typeof publishCallback) => {
      publishCallback = cb;
    },
    ipcOn: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      listeners.set(channel, listener);
    }),
    ipcRemoveListener: vi.fn((channel: string) => {
      listeners.delete(channel);
    }),
    hasSwitch: vi.fn(() => true),
    handle: vi.fn(),
    trackIsolatedRenderer: vi.fn(),
  };
});

vi.mock('electron', () => ({
  app: {
    commandLine: {
      hasSwitch: mocks.hasSwitch,
      appendSwitch: vi.fn(),
      removeSwitch: vi.fn(),
    },
  },
  ipcMain: {
    on: mocks.ipcOn,
    removeListener: mocks.ipcRemoveListener,
  },
  screen: {
    getCursorScreenPoint: () => mocks.getCursor(),
    getDisplayNearestPoint: () => ({
      workArea: { x: 0, y: 0, width: 1920, height: 1032 },
    }),
  },
}));

vi.mock('../../deepLink.js', () => ({ focusMainWindow: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  isTrustedAppRendererEvent: () => true,
  isTrustedAppRendererWindow: () => true,
}));
vi.mock('../../lifecycle.js', () => ({ trackIsolatedRenderer: mocks.trackIsolatedRenderer }));
vi.mock('../../menubar/settingsStore.js', () => ({
  sanitizeMenubarSettingsPatch: (v: unknown) => v,
}));

vi.mock('../../resource-usage-window/window.js', () => ({
  createResourceUsageWindow: () => {
    const emitter = new EventEmitter();
    const webContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      getZoomFactor: () => 1,
    });
    const w = Object.assign(emitter, {
      visible: false,
      bounds: { x: 0, y: 0, width: 360, height: 516 },
      webContents,
      isDestroyed: () => false,
      isVisible: () => w.visible,
      isFocused: () => w.visible,
      setSkipTaskbar: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      setResizable: vi.fn(),
      setBounds: vi.fn((next: { x: number; y: number; width: number; height: number }) => {
        w.bounds = { ...next };
      }),
      getBounds: () => w.bounds,
      show: vi.fn(() => {
        w.visible = true;
      }),
      showInactive: vi.fn(() => {
        w.visible = true;
      }),
      focus: vi.fn(),
      moveTop: vi.fn(),
      hide: vi.fn(() => {
        w.visible = false;
        w.emit('hide');
      }),
      destroy: vi.fn(),
    });
    mocks.setWin(w);
    return w;
  },
}));

vi.mock('../../resource-usage-window/controller.js', () => ({
  ResourceUsageWindowController: class {
    private win: ReturnType<typeof mocks.getWin> = null;
    constructor(
      private readonly opts: {
        createWindow: () => ReturnType<typeof mocks.getWin>;
        onBeforeShow: (win: NonNullable<ReturnType<typeof mocks.getWin>>) => void;
        showWindow: (win: NonNullable<ReturnType<typeof mocks.getWin>>) => void;
        hideWindow: (win: NonNullable<ReturnType<typeof mocks.getWin>>) => void;
        onActivityChanged: (
          win: NonNullable<ReturnType<typeof mocks.getWin>>,
          active: boolean,
        ) => void;
      },
    ) {}
    prewarm() {
      this.win ??= this.opts.createWindow();
    }
    open() {
      this.win ??= this.opts.createWindow();
      const w = this.win!;
      this.opts.onBeforeShow(w);
      this.opts.showWindow(w);
      this.opts.onActivityChanged(w, true);
    }
    hideWithOwner() {
      if (!this.win) return;
      this.opts.hideWindow(this.win);
      this.opts.onActivityChanged(this.win, false);
    }
    markRendererReady() {}
    markPresentationReady() {}
    resetPresentation() {}
    destroyWindow() {
      this.hideWithOwner();
      this.win?.emit('closed');
      this.win = null;
    }
    dispose() {}
  },
}));

vi.mock('../panelController.js', () => ({
  QuotaPanelController: class {
    settings = { enabled: true };
    view = { sources: [] };
    constructor(hooks: { publish: (view: unknown) => void }) {
      mocks.setPublish(hooks.publish);
    }
    start() {}
    stop() {}
    handle(command: unknown) { mocks.handle(command); }
    updateSettings(patch: { enabled?: boolean }) {
      if (typeof patch.enabled === 'boolean') this.settings.enabled = patch.enabled;
    }
  },
}));

import { TRAY_EVENT, TRAY_VIEW } from '../../../shared/quotaTray.js';
import type { MenubarView } from '../../../shared/menubarQuota.js';
import { WindowsQuotaPanel, widestQuotaPanelTubes } from '../windowsPanel.js';

describe('WindowsQuotaPanel anchor pinning', () => {
  let panel: WindowsQuotaPanel;

  beforeEach(() => {
    mocks.listeners.clear();
    mocks.setWin(null);
    mocks.setCursor({ x: 1700, y: 950 });
    const owner = {
      isDestroyed: () => false,
      webContents: {},
    } as unknown as Electron.BrowserWindow;
    panel = new WindowsQuotaPanel(() => owner, vi.fn());
  });

  afterEach(() => {
    panel.dispose();
  });

  describe('Windows hover card', () => {
    const platform = process.platform;
    const anchor = { x: 1690, y: 940, width: 20, height: 20 };

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      vi.useFakeTimers();
      panel.hover(anchor, mocks.getCursor());
      vi.advanceTimersByTime(100);
    });

    afterEach(() => {
      vi.useRealTimers();
      Object.defineProperty(process, 'platform', { value: platform });
    });

    it('keeps a pinned card visible and updates it at the dragged position until unpinned', () => {
      const win = mocks.getWin()!;
      const ipc = mocks.listeners.get(TRAY_EVENT)!;
      const event = { sender: win.webContents };
      ipc(event, 'set-pinned', true);
      panel.leaveTray();
      mocks.setCursor({ x: 0, y: 0 });
      vi.advanceTimersByTime(1000);
      expect(win.visible).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      win.emit('focus');
      win.isFocused = () => false;
      win.emit('blur');
      expect(win.visible).toBe(true);

      win.bounds = { ...win.bounds, x: 150, y: 200 };
      const updated = { sources: [], tasks: [], activities: [{ attention: true }] };
      mocks.getPublish()?.(updated);
      expect(win.webContents.send).toHaveBeenLastCalledWith(TRAY_VIEW, updated, true);
      expect(win.bounds).toMatchObject({ x: 150, y: 200 });
      ipc(event, 'resize', 420);
      expect(win.bounds).toMatchObject({ x: 150, y: 200, height: 420 });
      win.bounds = { ...win.bounds, x: -40, y: 900 };
      ipc(event, 'resize', 400);
      expect(win.bounds).toMatchObject({ x: 0, y: 632 });
      ipc(event, 'set-pinned', false);
      vi.advanceTimersByTime(1000);
      expect(win.visible).toBe(false);
    });

    it('ignores other senders and malformed pin requests', () => {
      const win = mocks.getWin()!;
      const ipc = mocks.listeners.get(TRAY_EVENT)!;
      ipc({ sender: {} }, 'set-pinned', true);
      ipc({ sender: win.webContents }, 'set-pinned', 'true');
      mocks.setCursor({ x: 0, y: 0 });
      vi.advanceTimersByTime(1000);
      expect(win.visible).toBe(false);
    });

    it('forwards single source changes and drops malformed ones', () => {
      const ipc = mocks.listeners.get(TRAY_EVENT)!;
      const event = { sender: mocks.getWin()!.webContents };
      mocks.handle.mockClear();
      ipc(event, 'source-visibility', 'a', false);
      ipc(event, 'source-move', 'b', -1);
      ipc(event, 'source-visibility', 'a', 'false');
      ipc(event, 'source-move', 'b', 2);
      ipc(event, 'source-move', 1, 1);
      expect(mocks.handle.mock.calls).toEqual([
        [{ type: 'source-visibility', id: 'a', visible: false }],
        [{ type: 'source-move', id: 'b', offset: -1 }],
      ]);
    });

    it('drops the pin when disabled and hides on blur after reopening', () => {
      const win = mocks.getWin()!;
      mocks.listeners.get(TRAY_EVENT)!({ sender: win.webContents }, 'set-pinned', true);
      panel.setEnabled(false);
      expect(win.visible).toBe(false);
      panel.setEnabled(true);
      panel.hover(anchor, mocks.getCursor());
      vi.advanceTimersByTime(100);
      const reopened = mocks.getWin()!;
      expect(reopened.visible).toBe(true);
      reopened.isFocused = () => false;
      reopened.emit('blur');
      expect(reopened.visible).toBe(false);
    });
  });

  it('pins the cursor anchor on open without anchor and refreshes it only after dismiss', () => {
    panel.toggle();
    const win = mocks.getWin()!;
    const openedBounds = { ...win.getBounds() };
    expect(openedBounds.x).toBeGreaterThan(1000);

    mocks.setCursor({ x: 200, y: 150 });
    const onEvent = mocks.listeners.get(TRAY_EVENT)!;
    onEvent({ sender: win.webContents }, 'resize', 420);
    mocks.getPublish()?.({ sources: [] });

    expect(win.getBounds().x).toBe(openedBounds.x);

    panel.dismiss();
    mocks.setCursor({ x: 200, y: 150 });
    panel.toggle();
    expect(win.getBounds().x).toBeLessThan(400);
  });

  it('tracks the quota panel renderer as isolated', () => {
    panel.prewarm();
    const win = mocks.getWin()!;

    expect(mocks.trackIsolatedRenderer).toHaveBeenCalledWith(win.webContents, 'Windows quota panel');
  });
});

describe('widestQuotaPanelTubes', () => {
  it('uses the widest routing layer and reserves full width when All models tab is present', () => {
    const cell = (fill: number | null) => ({ fill });
    const routingOnly = {
      sources: [cell(0.5), cell(0.6), cell(0.7), cell(0.8), cell(0.9), cell(0.4)],
      routing: {
        defaultScope: 'merged',
        scopes: [{ id: 'merged', label: 'Providers', nodeIds: ['a', 'b'] }],
        nodes: {
          a: { id: 'a', cell: cell(0.5), childIds: ['c1', 'c2', 'c3', 'c4'] },
          b: { id: 'b', cell: cell(0.8), childIds: [] },
          c1: { id: 'c1', cell: cell(0.2), childIds: [] },
          c2: { id: 'c2', cell: cell(0.4), childIds: [] },
          c3: { id: 'c3', cell: cell(0.6), childIds: [] },
          c4: { id: 'c4', cell: cell(0.9), childIds: [] },
        },
      },
    } as unknown as MenubarView;

    expect(widestQuotaPanelTubes(routingOnly)).toBe(4);
    expect(widestQuotaPanelTubes({
      ...routingOnly,
      routing: { ...routingOnly.routing!, allModels: { label: 'All models' } },
    } as unknown as MenubarView)).toBe(5);
    expect(widestQuotaPanelTubes({ ...routingOnly, gate: 'sign-in' } as unknown as MenubarView)).toBe(0);
  });
});
