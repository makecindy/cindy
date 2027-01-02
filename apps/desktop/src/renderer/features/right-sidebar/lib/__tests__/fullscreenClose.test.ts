// @vitest-environment jsdom
import type { BrowserWindow } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { RsbWindowController } from '../../../../../main/right-sidebar-window/controller.js';
import { openUrlInSidebarBrowser } from '../openInSidebarBrowser';
import { onRequestRightSidebarVisibility } from '../sidebarCommands';

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

function windowEvents() {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  return {
    on: (name: string, handler: (...args: unknown[]) => void) => handlers.set(name, handler),
    emit: (name: string, ...args: unknown[]) => handlers.get(name)?.(...args),
  };
}

afterEach(() => {
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  'passive', 'route-only', 'reload', 'active',
  'ready-passive', 'ready-route-only', 'ready-idle', 'ready-timeout',
])('honors fullscreen close through sidebar browser routing (%s)', async mode => {
  vi.useFakeTimers();
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  setDataOwnerGeneration('owner-a', 1);
  let visible = false;
  const show = () => { visible = true; };
  const win = Object.assign(windowEvents(), {
    webContents: Object.assign(windowEvents(), {
      id: 1, setBackgroundThrottling: vi.fn(), send: vi.fn(), isDestroyed: () => false,
    }),
    isDestroyed: () => false, isMinimized: () => false, isFullScreen: () => true,
    setFullScreen: vi.fn(), isVisible: () => visible, focus: vi.fn(), destroy: vi.fn(),
    show, showInactive: show, hide: vi.fn(() => { visible = false; }),
  });
  const browser = win as unknown as BrowserWindow;
  const settings = { detached: true, lastOpen: false };
  const writePatch = vi.fn((patch: Partial<typeof settings>) => { Object.assign(settings, patch); });
  const controller = new RsbWindowController({
    settings: { read: () => ({ ...settings }), writePatch },
    createWindow: () => browser, getMainWindow: () => null, isQuitting: () => false,
    broadcastState: vi.fn(), sendToWindow: vi.fn(), contextChannel: 'ctx', commandChannel: 'command',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  const ready = () => {
    expect(controller.markRendererReady(browser.webContents)).toBe(true);
    expect(controller.markPresentationReady(browser.webContents)).toBe(true);
  };
  const sessionId = 's1';
  const open = vi.fn(controller.open.bind(controller));
  vi.stubGlobal('electronAPI', { rightSidebarWindow: { sendCommand: controller.routeCommand.bind(controller), open } });
  const unsubscribe = onRequestRightSidebarVisibility((visibility, opts) => {
    if (visibility === 'open' && !mode.endsWith('route-only')) {
      open({ sessionId: opts.sessionId ?? sessionId, userInitiated: opts.userInitiated !== false });
    }
  });
  try {
    controller.setContext({ sessionId, workdir: '/w', remoteHostId: null, available: true });
    controller.open();
    ready();
    win.emit('enter-full-screen');
    win.emit('close', { preventDefault: vi.fn() });
    expect(win.setFullScreen).toHaveBeenCalledWith(false);
    if (mode === 'reload' || mode.startsWith('ready-')) {
      win.webContents.emit('did-start-navigation', {}, 'app://cindy/sidebar-window', false, true);
      if (mode !== 'reload') ready();
    }
    writePatch.mockClear();
    const active = mode === 'active';
    if (mode !== 'ready-idle') {
      const pluginPreview = { instanceId: 'preview', ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 } };
      const result = await openUrlInSidebarBrowser(sessionId, 'https://example.test/', active
        ? { userInitiated: true }
        : { userInitiated: false, pluginPreview });
      expect(result).toBe(mode === 'reload' ? 'queued' : 'routed');
    }
    if (mode.endsWith('passive') || mode === 'ready-timeout') {
      expect(open).toHaveBeenCalledExactlyOnceWith({ sessionId, userInitiated: false });
      expect.soft(writePatch).not.toHaveBeenCalledWith(expect.objectContaining({ lastOpen: true }));
    }
    if (mode !== 'ready-timeout') win.emit('leave-full-screen');
    if (mode === 'reload') ready();
    if (mode === 'ready-timeout') {
      await vi.advanceTimersByTimeAsync(1999);
      expect(win.hide).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(win.hide).toHaveBeenCalledTimes(active ? 0 : 1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(visible).toBe(active);
    expect(settings.lastOpen).toBe(active);
  } finally {
    unsubscribe();
    controller.dispose();
  }
});
