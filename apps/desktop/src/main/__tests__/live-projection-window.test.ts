import { EventEmitter } from 'node:events';

import type { BrowserWindow, HandlerDetails } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerLiveProjection, restoreHiddenProjectionSource } from '../live-projection-window.js';

const screen = vi.hoisted(() => ({
  getDisplayMatching: vi.fn(() => ({ scaleFactor: 1.5 })),
  on: vi.fn(),
  off: vi.fn(),
}));

vi.mock('electron', () => ({ screen }));

const request: HandlerDetails = {
  frameName: 'CindyLiveProjection',
  url: 'about:blank',
  referrer: { url: '', policy: 'default' },
  disposition: 'new-window',
  features: 'popup,width=1920,height=1080',
};

function setup() {
  const owner = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, moveTop: vi.fn(), getBounds: () => ({}), webContents: new EventEmitter() };
  const trusted = vi.fn(() => true);
  const active = vi.fn();
  const open = registerLiveProjection(owner as unknown as BrowserWindow, trusted, active);
  const child = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn(), setBackgroundThrottling: vi.fn() }),
    isDestroyed: () => false,
    destroy: vi.fn(),
    restore: vi.fn(),
    isMinimized: vi.fn(() => true),
    blur: vi.fn(),
    showInactive: vi.fn(),
    getBounds: () => ({}),
    getContentSize: () => [1280, 722],
    setContentSize: vi.fn(),
    setMenu: vi.fn(),
  });
  return { owner, child, open, trusted, active };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('live projection', () => {
  it.each([
    [false, false, 'visible', true, 1],
    [true, true, 'visible', true, 1],
    [true, false, 'visible', true, 0],
    [false, false, 'hidden', true, 0],
    [false, false, 'visible', false, 0],
  ] as const)('refreshes stale visibility only after throttling resumes (%s, %s, %s, %s)',
    (visible, minimized, visibilityState, allowed, captures) => {
      const capturePage = vi.fn().mockResolvedValue(undefined);
      const owner = {
        isVisible: () => visible,
        isMinimized: () => minimized,
        webContents: { mainFrame: { visibilityState }, getBackgroundThrottling: () => allowed, capturePage },
      };
      restoreHiddenProjectionSource(owner as unknown as BrowserWindow);
      expect(capturePage).toHaveBeenCalledTimes(captures);
      if (captures) expect(capturePage).toHaveBeenCalledWith({ x: 0, y: 0, width: 1, height: 1 });
    },
  );

  it('keeps the source rendering until the last projection closes', () => {
    vi.useFakeTimers();
    const { owner, child, active } = setup();
    const second = setup().child;
    owner.webContents.emit('did-create-window', child, request);
    owner.webContents.emit('did-create-window', second, request);
    child.emit('closed');
    expect(child.webContents.setBackgroundThrottling).toHaveBeenCalledWith(false);
    expect(active.mock.calls).toEqual([[true]]);
    second.emit('closed');
    expect(active.mock.calls).toEqual([[true], [false]]);
  });

  it.runIf(process.platform === 'win32')('restores minimized capture behind the owner', () => {
    vi.useFakeTimers();
    const { owner, child } = setup();
    owner.webContents.emit('did-create-window', child, request);
    child.emit('minimize');
    vi.advanceTimersByTime(1);
    expect(child.restore).toHaveBeenCalledOnce();
    expect(child.blur).toHaveBeenCalledOnce();
    expect(owner.moveTop).toHaveBeenCalledOnce();
    child.emit('minimize');
    child.isMinimized.mockReturnValue(false);
    vi.advanceTimersByTime(1);
    expect(child.restore).toHaveBeenCalledOnce();
    child.emit('closed');
  });

  it('only handles the reserved name and requires a trusted opener and the exact blank URL', () => {
    const { open, trusted } = setup();
    expect(open({ ...request, frameName: '_blank' })).toBeUndefined();
    expect(open({ ...request, frameName: 'cindyliveprojection' })).toBeUndefined();
    for (const url of ['about:blank#other', 'file:///bad.html', 'https://example.com']) {
      expect(open({ ...request, url })).toEqual({ action: 'deny' });
    }
    trusted.mockReturnValue(false);
    expect(open(request)).toEqual({ action: 'deny' });
  });

  it('overrides feature requests and keeps the projection sandboxed without a preload', () => {
    const { open } = setup();
    const response = open({ ...request, features: 'show=yes,nodeIntegration=yes,webviewTag=yes' });
    expect(response).toMatchObject({
      action: 'allow',
      outlivesOpener: false,
      overrideBrowserWindowOptions: {
        show: false, title: 'Cindy Live', width: 1280, height: 720, resizable: false,
        useContentSize: true,
        webPreferences: {
          preload: undefined, sandbox: true, contextIsolation: true, webSecurity: true,
          nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false,
        },
      },
    });
  });

  it.each([true, false])('reveals only after both readiness events (title first: %s)', titleFirst => {
    vi.useFakeTimers();
    const { owner, child } = setup();
    owner.webContents.emit('did-create-window', child, request);
    const event = { preventDefault: vi.fn() };
    const title = () => child.emit('page-title-updated', event, 'Cindy Live');
    const paint = () => child.emit('ready-to-show');
    child.emit('page-title-updated', event, 'other');
    expect(event.preventDefault).toHaveBeenCalledOnce();
    if (titleFirst) title();
    else paint();
    expect(child.showInactive).not.toHaveBeenCalled();
    if (titleFirst) paint();
    else title();
    title();
    expect(child.showInactive).toHaveBeenCalledOnce();
    expect(child.setContentSize).toHaveBeenCalledWith(1280, 720);
    screen.getDisplayMatching.mockReturnValueOnce({ scaleFactor: 2 });
    child.emit('moved');
    expect(child.setContentSize).toHaveBeenLastCalledWith(960, 540);
    vi.advanceTimersByTime(16_000);
    expect(child.destroy).not.toHaveBeenCalled();
    child.emit('closed');
    expect(screen.off).toHaveBeenCalledWith('display-metrics-changed', screen.on.mock.calls[0][1]);
  });

  it('leaves ordinary windows alone and blocks popups, navigation and webviews in the projection', () => {
    vi.useFakeTimers();
    const { owner, child } = setup();
    owner.webContents.emit('did-create-window', child, { ...request, frameName: 'other' });
    expect(child.setMenu).not.toHaveBeenCalled();
    owner.webContents.emit('did-create-window', child, request);
    const { webContents } = child;
    expect(webContents.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: 'deny' });
    for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
      const event = { preventDefault: vi.fn() };
      webContents.emit(name, event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
    }
    child.emit('ready-to-show');
    vi.advanceTimersByTime(16_000);
    expect(child.destroy).toHaveBeenCalledOnce();
    expect(child.showInactive).not.toHaveBeenCalled();
  });
});
