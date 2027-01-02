import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { release } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import { getTrackedIsolatedRendererDescription } from '../../isolatedRendererRegistry';
import sharp from 'sharp';

const state = vi.hoisted(() => ({
  windows: [] as any[],
  displays: [] as any[],
  confirm: vi.fn(),
  pickImage: vi.fn(),
  userDataDir: '',
  loadFails: false,
  createFails: false,
}));
const excludeMask = vi.hoisted(() => vi.fn((_handle: Buffer) => true));
const configureMacMask = vi.hoisted(() => vi.fn((_win: unknown, _lowered: boolean) => true));
vi.mock('../../windowsTaskbarNative', () => ({
  loadWindowsTaskbarNative: async () => ({ excludePrivacyMaskFromCapture: excludeMask }),
}));
vi.mock('../../macosDesktopBlur', () => ({
  configureMacPrivacyMask: configureMacMask,
}));
const away = vi.hoisted(() => ({
  permission: vi.fn<() => Promise<'missing' | 'unknown' | 'granted'>>(),
  ended: (_locked: boolean, _failure?: string) => {},
  quit: () => {},
  lock: vi.fn<() => Promise<void>>(),
  helperLock: vi.fn<() => Promise<boolean>>(),
  verifyOwner: vi.fn(() => new Promise<void>(() => {})),
  shortcut: async () => {},
  shortcutEnabled: (() => false) as () => boolean,
}));
vi.mock('../awayGuardShortcut', () => ({
  installAwayGuardShortcut: (enabled: () => boolean, activate: () => Promise<void>) => {
    away.shortcutEnabled = enabled;
    away.shortcut = activate;
    return { sync: () => {}, stop: () => {} };
  },
}));
vi.mock('../awayGuardLockKeys', () => ({ installAwayGuardLockKeys: () => ({ sync: () => {}, stop: () => {} }) }));
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), release: vi.fn(() => '24.0.0') }));
vi.mock('../../app-icon.js', () => ({ restoreDockIconAfterShow: vi.fn() }));
vi.mock('../../i18n.desktop', () => ({ t: (key: string) => key }));
const { logWarn, logInfo } = vi.hoisted(() => ({ logWarn: vi.fn(), logInfo: vi.fn() }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), warn: logWarn, info: logInfo, error: vi.fn() }),
}));
vi.mock('../../lifecycle', () => ({
  onQuit: (_key: string, quit: () => void) => { away.quit = quit; },
}));
vi.mock('node:child_process', () => ({
  execFile: (
    _file: string, _args: string[], _options: unknown,
    done: (error: null, stdout: string, stderr: string) => void,
  ) => done(null, '', ''),
}));
vi.mock('../../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../inputHost', () => ({
  readDesktopInputPermission: away.permission,
  requestDesktopInputPermission: async () => {},
  lockDesktopScreen: away.lock,
  verifyDesktopOwner: away.verifyOwner,
}));
vi.mock('../privacyInput', () => ({
  watchPrivacyInput: vi.fn(),
  watchAwayGuardInput: async (ended: (locked: boolean, failure?: string) => void) => {
    away.ended = ended;
    return { stop: async () => {}, lock: away.helperLock, lockOnExit: () => {} };
  },
}));
vi.mock('electron', () => ({
  app: {
    focus: vi.fn(),
    getPath: () => state.userDataDir,
    setActivationPolicy: vi.fn(),
    dock: { isVisible: vi.fn(() => false), show: vi.fn(async () => {}) },
  },
  nativeTheme: { shouldUseDarkColors: false },
  powerMonitor: new EventEmitter(),
  powerSaveBlocker: { start: () => 1, stop: vi.fn(), isStarted: () => true },
  ipcMain: { handle: vi.fn() },
  dialog: { showMessageBox: state.confirm, showOpenDialog: state.pickImage },
  BrowserWindow: class extends EventEmitter {
    static getFocusedWindow() { return null; }
    getNativeWindowHandle() { return Buffer.from([this.id, 0, 0, 0, 0, 0, 0, 0]); }
    id = state.windows.length + 1;
    destroyed = false;
    options: any;
    bounds = { x: 0, y: 25, width: 1440, height: 875 };
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      focus: vi.fn(),
      insertCSS: vi.fn(async (_css: string) => `css-${this.id}-${++this.cssSeq}`),
      removeInsertedCSS: vi.fn(async (_key: string) => {}),
    });
    private cssSeq = 0;
    constructor(options: any) {
      super();
      if (state.createFails) throw new Error('window unavailable');
      this.options = options;
      state.windows.push(this);
    }
    setMenuBarVisibility() {}
    page = '';
    async loadURL(url: string) {
      if (state.loadFails) throw new Error('ERR_FAILED');
      this.page = decodeURIComponent(url);
    }
    setContentProtection() {}
    setIgnoreMouseEvents = vi.fn();
    setOpacity = vi.fn();
    setFocusable = vi.fn();
    setVisibleOnAllWorkspaces() {}
    setAlwaysOnTop() {}
    getMediaSourceId() {
      return `window:${this.id}:0`;
    }
    getBounds() {
      return this.bounds;
    }
    setBounds(bounds: typeof this.bounds) {
      this.bounds = bounds;
    }
    showInactive = vi.fn();
    focus = vi.fn();
    isVisible() {
      return true;
    }
    isFocused() {
      return true;
    }
    isAlwaysOnTop() {
      return true;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
  },
  screen: Object.assign(new EventEmitter(), {
    getAllDisplays: () => state.displays,
    getDisplayMatching: () => ({ bounds: { x: 0, y: 0, width: 1440, height: 900 } }),
  }),
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
  session: {
    fromPartition: () => ({
      setPermissionCheckHandler() {},
      setPermissionRequestHandler() {},
      webRequest: { onBeforeRequest() {} },
    }),
  },
}));

import {
  PRIVACY_CONFIRM_TIMEOUT_MS,
  PRIVACY_REARM_INTERVAL_MS,
  PrivacyScreen,
} from '../privacyScreen';
import {
  PRIVACY_SCREEN_DRIFT_INTERVAL_MS,
  privacyScreenDriftCss,
  privacyScreenHtml,
} from '../privacyScreenHtml';
import {
  isLocalPrivacyScreenActive,
  onLocalPrivacyScreenChange,
  resetLocalPrivacyScreenPresenceForTests,
} from '../privacyScreenPresence';
import {
  AWAY_GUARD_CHOOSE_CUSTOM_IMAGE_CHANNEL,
  AWAY_GUARD_CLEAR_CUSTOM_IMAGE_CHANNEL,
  AWAY_GUARD_CUSTOM_IMAGE_FILE,
  AWAY_GUARD_GET_STATE_CHANNEL,
  AWAY_GUARD_PREVIEW_CHANNEL,
  AWAY_GUARD_SET_APPEARANCE_CHANNEL,
  AWAY_GUARD_SET_ENABLED_CHANNEL,
  type AwayGuardAppearance,
} from '../../../shared/awayGuard';
import { resolveAwayGuardCover } from '../../awayGuardImage';
import { keepAwakeController } from '../../device-link/power-blocker';
import { setSharpForTest } from '../../utils/lazySharp';
import {
  coverRemoteDesktopExit,
  isAwayCoverUp,
  notifyLinuxAwayFailure,
  registerAwayGuardIpc,
  setLinuxAwayBackgroundFailure,
  setLinuxPrivacyAvailable,
  startAwayGuard,
} from '../awayGuardService';
import { LinuxPrivacyScreen } from '../linuxPrivacy';
import { app, BrowserWindow, ipcMain, powerMonitor, screen } from 'electron';
beforeEach(() => {
  resetLocalPrivacyScreenPresenceForTests();
  screen.removeAllListeners();
  state.displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } }];
  state.windows.length = 0;
  state.pickImage.mockReset();
  state.userDataDir = '';
  state.loadFails = false;
  state.createFails = false;
  state.confirm.mockReset().mockResolvedValue({ response: 1 });
  away.verifyOwner.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

function usePlatform(platform: NodeJS.Platform): void {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
}

it('relayouts the non-captured display and releases its listeners on stop', async () => {
  state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } });
  const h = fixture();
  await h.masks.set(true, () => true);
  const second = state.windows[1];
  const bounds = { x: -2000, y: -100, width: 2000, height: 1400 };
  screen.emit('display-metrics-changed', {}, { id: 2, bounds }, [
    'bounds',
    'rotation',
    'scaleFactor',
  ]);
  expect(second.getBounds()).toEqual(bounds);
  expect(state.windows[0].getBounds()).toEqual(state.displays[0].bounds);
  expect(h.stopped).not.toHaveBeenCalled();
  h.stopped.mockReturnValue(new Promise(() => {}));
  h.failed();
  const lockingBounds = { ...bounds, x: 2000 };
  screen.emit('display-metrics-changed', {}, { id: 2, bounds: lockingBounds }, ['bounds']);
  expect(second.getBounds()).toEqual(lockingBounds);
  h.masks.stop();
  expect(screen.listenerCount('display-metrics-changed')).toBe(0);
});

it('passes native mask window IDs to the privacy input watcher for X11 z-order enforcement', async () => {
  state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } });
  const h = fixture();
  await h.masks.set(true, () => true);
  expect(h.watch).toHaveBeenCalledWith(
    expect.any(Function),
    expect.any(Function),
    expect.any(Function),
    [1, 2],
  );
  h.masks.stop();
});

function windowsFixture() {
  usePlatform('win32');
  const failed = vi.fn();
  const stopped = vi.fn();
  let gone!: (recoverable?: boolean) => void;
  let acknowledge!: (verified: boolean) => void;
  const monitor = {
    verifyCoverage: vi.fn((_handles: Buffer[]) => new Promise<boolean>((done) => { acknowledge = done; })),
    confirm: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
  const watch = vi.fn(async (_local: () => void, failure: typeof gone) => {
    gone = failure;
    return monitor;
  });
  const masks = new PrivacyScreen(vi.fn(), stopped, async () => async () => {}, watch, { failed });
  return { masks, failed, stopped, watch, monitor, lose: () => gone(true), ack: (ok: boolean) => acknowledge(ok) };
}

it.each(['hidden', 'lowered', 'bounds', 'replaced'] as const)(
  'Windows rechecks local mask state after a positive reply (%s)', async (change) => {
    const f = windowsFixture();
    const run = f.masks.set(true, () => true);
    await settle();
    const win = state.windows[0];
    if (change === 'hidden') win.isVisible = () => false;
    if (change === 'lowered') win.isAlwaysOnTop = () => false;
    if (change === 'bounds') win.bounds = { ...win.bounds, width: 1 };
    if (change === 'replaced') win.getNativeWindowHandle = () => Buffer.alloc(8);
    f.ack(true);
    await expect(run).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(f.masks.active).toBe(false);
    expect(f.monitor.stop).toHaveBeenCalledOnce();
  },
);

it('arms independent lock cleanup for each macOS away mask including added displays only', async () => {
  usePlatform('darwin');
  const watchLock = vi.fn(() => true);
  const monitor = { confirm: vi.fn(), resume: vi.fn(), stop: vi.fn(async () => {}), watchLock };
  const watch = async () => monitor;
  const masks = new PrivacyScreen(vi.fn(), vi.fn(), async () => async () => {}, watch, { nonActivating: true });
  const remote = new PrivacyScreen(vi.fn(), vi.fn(), async () => async () => {}, watch);
  try {
    await masks.set(true, () => true);
    state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } });
    await masks.extend();
    expect(state.windows).toHaveLength(2);
    expect(watchLock).toHaveBeenCalledTimes(2);
    for (const win of state.windows) expect(watchLock).toHaveBeenCalledWith(win.getNativeWindowHandle());
    await masks.releaseInput();
    watchLock.mockClear();
    await masks.rearmInput();
    expect(watchLock).toHaveBeenCalledTimes(2);
    for (const win of state.windows) expect(watchLock).toHaveBeenCalledWith(win.getNativeWindowHandle());
    watchLock.mockClear();
    await remote.set(true, () => true);
    expect(watchLock).not.toHaveBeenCalled();
  } finally {
    remote.stop();
    masks.stop();
  }
});

it('keeps the Windows away guard on its dedicated input monitor', async () => {
  usePlatform('win32');
  const monitor = { confirm: vi.fn(), resume: vi.fn(), stop: vi.fn(async () => {}) };
  const masks = new PrivacyScreen(vi.fn(), vi.fn(), async () => async () => {},
    async () => monitor, { nonActivating: true });
  await masks.set(true, () => true);
  expect(masks.active).toBe(true);
  masks.stop();
  expect(monitor.stop).toHaveBeenCalledOnce();
});

it('Windows refuses an old monitor, even after its listener became ready', async () => {
  const f = windowsFixture();
  Reflect.deleteProperty(f.monitor, 'verifyCoverage');
  await expect(f.masks.set(true, () => true)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  expect(f.masks.active).toBe(false);
  expect(f.monitor.stop).toHaveBeenCalledOnce();
});

it('Windows cannot publish a late success after the guard was lost while opening', async () => {
  const f = windowsFixture();
  const run = f.masks.set(true, () => true);
  await settle();
  f.lose();
  f.ack(true);
  await expect(run).rejects.toThrow();
  expect(f.failed).toHaveBeenCalledOnce();
  expect(f.masks.active).toBe(false);
  expect(f.stopped).not.toHaveBeenCalled();
});

it('Windows waits for native coverage after showing every mask and rejects a partial result', async () => {
  const f = windowsFixture();
  state.displays.push({ id: 2, bounds: { x: -800, y: 0, width: 800, height: 600 } });
  let opened = false;
  const run = f.masks.set(true, () => true).then(() => { opened = true; });
  await settle();
  expect(opened).toBe(false);
  expect(f.monitor.verifyCoverage).toHaveBeenCalledExactlyOnceWith(state.windows.map(w => w.getNativeWindowHandle()));
  for (const w of state.windows) expect(w.showInactive).toHaveBeenCalledBefore(f.monitor.verifyCoverage);
  f.ack(false);
  await expect(run).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  expect(f.masks.active).toBe(false);
  expect(f.monitor.stop).toHaveBeenCalledOnce();
});

it.each(['watcher', 'renderer', 'closed', 'hide', 'minimize', 'unresponsive', 'lowered', 'display'] as const)(
  'Windows terminates without locking or repairing a lost mask (%s)', async reason => {
    const f = windowsFixture();
    const run = f.masks.set(true, () => true);
    await settle();
    f.ack(true);
    await run;
    f.monitor.stop.mockReturnValue(new Promise(() => {}));
    const win = state.windows[0];
    expect(
      getTrackedIsolatedRendererDescription(win.webContents as unknown as WebContents),
    ).toBe('Remote desktop privacy screen');
    if (reason === 'watcher') f.lose();
    else if (reason === 'renderer') win.webContents.emit('render-process-gone');
    else if (reason === 'display') void f.masks.extend();
    else if (reason === 'closed') win.destroy();
    else if (reason === 'lowered') win.emit('always-on-top-changed', {}, false);
    else win.emit(reason);
    expect(f.failed).toHaveBeenCalledOnce();
    await settle();
    expect(f.masks.active).toBe(false);
    expect(f.stopped).not.toHaveBeenCalled();
    expect(f.watch).toHaveBeenCalledOnce();
    expect(state.windows).toHaveLength(1);
  },
);

it('Windows rejects a positive reply after losing the guard during preparation', async () => {
  const f = windowsFixture();
  const opening = f.masks.set(true, () => true);
  await settle();
  f.lose();
  f.ack(true);
  await expect(opening).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(f.failed).toHaveBeenCalledOnce();
  expect(f.stopped).not.toHaveBeenCalled();
  expect(f.masks.active).toBe(false);
});

it('Windows keeps the replacement monitor after a delayed local exit', async () => {
  usePlatform('win32');
  const f = fixture();
  let unhook!: () => void;
  f.monitor.stop.mockReturnValueOnce(new Promise<void>((resolve) => { unhook = resolve; }));
  await f.masks.set(true, () => true);
  f.local();
  await settle();
  expect(f.monitor.stop).toHaveBeenCalledOnce();
  f.masks.stop();
  await f.masks.set(true, () => true);
  unhook();
  await settle();
  expect(f.stopped).not.toHaveBeenCalled();
  f.monitor.stop.mockClear();
  f.masks.stop();
  expect(f.monitor.stop).toHaveBeenCalledOnce();
});

it('Windows ignores an old confirmation and loss after a replacement lease', async () => {
  const f = windowsFixture();
  const old = f.masks.set(true, () => true);
  await settle();
  const lost = f.watch.mock.calls[0][1];
  f.masks.stop();
  f.ack(true);
  await expect(old).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  const next = f.masks.set(true, () => true);
  await settle();
  f.ack(true);
  await next;
  lost(true);
  expect(f.failed).not.toHaveBeenCalled();
  expect(f.masks.active).toBe(true);
  f.masks.stop();
});

it('rejects Windows privacy activation when one monitor cannot exclude its mask', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  try {
    state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } });
    excludeMask.mockImplementation(handle => handle[0] === 1);
    const h = fixture();
    const preparing = h.masks.set(true, () => true);
    expect(h.masks.active).toBe(true);
    await expect(preparing).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(excludeMask).toHaveBeenCalledWith(state.windows[1].getNativeWindowHandle());
    expect(state.windows.every(window => window.destroyed)).toBe(true);
    expect(h.monitor.stop).toHaveBeenCalled();
    expect(h.masks.active).toBe(false);
  } finally {
    excludeMask.mockImplementation(() => true);
    vi.unstubAllGlobals();
  }
});

function fixture(heldInput?: () => void) {
  const stopped = vi.fn();
  const excluded = vi.fn();
  const resume = vi.fn(async () => {});
  const suspend = vi.fn(async () => resume);
  const monitor = {
    verifyCoverage: vi.fn(async () => true),
    confirm: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
  let local!: () => void;
  let failed!: () => void;
  const watch = vi.fn(async (onLocal: () => void, onFailed: () => void) => {
    local = onLocal;
    failed = onFailed;
    return monitor;
  });
  const masks = new PrivacyScreen(excluded, stopped, suspend, watch, { heldInput, failed: stopped });
  return {
    masks,
    watch,
    stopped,
    excluded,
    suspend,
    resume,
    monitor,
    local: () => local(),
    failed: () => failed(),
  };
}
const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

it.each(['10.0.22000', '10.0.22631', '10.0.26100', '10.0.26200', '10.0.26300'])(
  'keeps the Windows 11 %s taskbar-compatible mask opaque and capture-excluded',
  async (windowsRelease) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    vi.mocked(release).mockReturnValueOnce(windowsRelease);
    excludeMask.mockClear();
    const f = fixture();
    try {
      await f.masks.set(true, () => true);
      const window = state.windows[0];
      expect(window.options).toMatchObject({ transparent: true, backgroundColor: '#000000' });
      expect(window.setOpacity).toHaveBeenCalledWith(1);
      expect(window.setOpacity).toHaveBeenCalledBefore(excludeMask);
      expect(excludeMask).toHaveBeenCalledWith(window.getNativeWindowHandle());
      expect(window.getBounds()).toEqual(state.displays[0].bounds);
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true);
    } finally {
      f.masks.stop();
      vi.unstubAllGlobals();
    }
  },
);

it('keeps the Windows 10 mask on its default opaque surface', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  vi.mocked(release).mockReturnValueOnce('10.0.19045');
  excludeMask.mockClear();
  const f = fixture();
  try {
    await f.masks.set(true, () => true);
    const window = state.windows[0];
    expect(window.options).not.toHaveProperty('transparent');
    expect(window.setOpacity).not.toHaveBeenCalled();
    expect(excludeMask).toHaveBeenCalledWith(window.getNativeWindowHandle());
  } finally {
    f.masks.stop();
    vi.unstubAllGlobals();
  }
});

it('keeps the full-display mask passive so injected input reaches underlying apps', async () => {
  const f = fixture();
  expect(f.masks.active).toBe(false);
  const preparing = f.masks.set(true, () => true);
  expect(f.masks.active).toBe(true);
  await preparing;
  expect(f.masks.active).toBe(true);
  const window = state.windows[0];
  expect(window.options).toMatchObject({
    enableLargerThanScreen: true,
    roundedCorners: false,
    focusable: false,
  });
  expect(window.getBounds()).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true);
  expect(window.focus).not.toHaveBeenCalled();
  window.webContents.emit('before-mouse-event', {}, { type: 'mouseDown' });
  window.webContents.emit('before-input-event', {}, { type: 'keyDown' });
  expect(state.confirm).not.toHaveBeenCalled();
  f.masks.stop();
  expect(f.masks.active).toBe(false);
  expect(f.monitor.stop).toHaveBeenCalledOnce();
});

it('drains remote input and fences late injection before showing one local confirmation', async () => {
  const f = fixture();
  let drained!: () => void;
  f.suspend.mockImplementation(
    () =>
      new Promise((resolve) => {
        drained = () => resolve(f.resume);
      }),
  );
  await f.masks.set(true, () => true);
  f.local();
  f.local();
  expect(f.suspend).toHaveBeenCalledOnce();
  expect(state.confirm).not.toHaveBeenCalled();
  drained();
  await settle();
  expect(f.monitor.confirm.mock.invocationCallOrder[0]).toBeLessThan(
    state.confirm.mock.invocationCallOrder[0],
  );
  expect(state.confirm).toHaveBeenCalledOnce();
  expect(f.stopped).toHaveBeenCalledOnce();
  expect(state.windows[0].destroyed).toBe(true);
  expect(f.excluded).toHaveBeenLastCalledWith([]);
});

it('restores passive masking and input on cancel, but ignores an old dialog after replacement', async () => {
  const f = fixture();
  await f.masks.set(true, () => true);
  state.confirm.mockResolvedValueOnce({ response: 0 });
  f.local();
  await settle();
  expect(f.stopped).not.toHaveBeenCalled();
  expect(state.windows[0].setFocusable).toHaveBeenLastCalledWith(false);
  expect(state.windows[0].setIgnoreMouseEvents).toHaveBeenLastCalledWith(true);
  expect(f.monitor.resume).toHaveBeenCalledOnce();
  expect(f.resume).toHaveBeenCalledOnce();
  let finish!: (result: { response: number }) => void;
  state.confirm.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  f.local();
  await settle();
  f.masks.stop();
  await f.masks.set(true, () => true);
  finish({ response: 1 });
  await settle();
  expect(f.stopped).not.toHaveBeenCalled();
  expect(state.windows[1].destroyed).toBe(false);
  expect(f.monitor.resume).toHaveBeenCalledOnce();
  f.masks.stop();
});

it('restores remote input and accepts another local confirmation after replacing its parent mask', async () => {
  usePlatform('darwin');
  const fixtureState = fixture();
  await fixtureState.masks.set(true, () => true);
  const original = state.windows[0];
  let cancel!: (result: { response: number }) => void;
  state.confirm.mockImplementationOnce(() => new Promise((resolve) => {
    cancel = resolve;
  }));
  original.setIgnoreMouseEvents.mockImplementation(() => {
    if (original.isDestroyed()) throw new Error('Object has been destroyed');
  });
  try {
    fixtureState.local();
    await settle();
    expect(state.confirm.mock.calls[0]?.[0]).toBe(original);

    vi.spyOn(original, 'loadURL').mockRejectedValueOnce(new Error('ERR_FAILED'));
    original.webContents.emit('render-process-gone');
    await settle();
    const replacement = state.windows[1];
    expect(original.isDestroyed()).toBe(true);
    expect(fixtureState.excluded).toHaveBeenLastCalledWith([replacement.id]);

    cancel({ response: 0 });
    await settle();
    expect(fixtureState.resume).toHaveBeenCalledBefore(fixtureState.monitor.resume);
    expect(state.confirm.mock.calls[0]?.[1].signal.aborted).toBe(true);
    expect(fixtureState.stopped).not.toHaveBeenCalled();

    state.confirm.mockResolvedValueOnce({ response: 0 });
    fixtureState.local();
    await settle();
    expect(state.confirm.mock.calls[1]?.[0]).toBe(replacement);
  } finally {
    fixtureState.masks.stop();
  }
});

it('does not open a stale dialog if disconnected while input is draining', async () => {
  const f = fixture();
  let drained!: () => void;
  f.suspend.mockImplementation(
    () =>
      new Promise((resolve) => {
        drained = () => resolve(f.resume);
      }),
  );
  await f.masks.set(true, () => true);
  f.local();
  f.masks.stop();
  drained();
  await settle();
  expect(state.confirm).not.toHaveBeenCalled();
  expect(f.monitor.confirm).not.toHaveBeenCalled();
});

it('ends the lease instead of leaving an inescapable mask when its native watcher fails', async () => {
  const f = fixture();
  await f.masks.set(true, () => true);
  f.failed();
  await settle();
  expect(f.stopped).toHaveBeenCalledOnce();
  expect(state.windows[0].destroyed).toBe(true);
});

it('holds masks without click-through, releases input quietly and re-arms the watcher', async () => {
  usePlatform('darwin');
  const f = fixture();
  f.stopped.mockResolvedValue(false);
  await f.masks.set(true, () => true);
  const window = state.windows[0];
  f.failed();
  await settle();
  expect(f.stopped).toHaveBeenCalledOnce();
  expect(window.destroyed).toBe(false);
  f.masks.holdInput();
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
  await f.masks.rearmInput();
  await f.masks.releaseInput();
  expect(f.monitor.stop).toHaveBeenCalled();
  f.failed();
  await settle();
  expect(f.stopped).toHaveBeenCalledOnce();
  await f.masks.rearmInput();
  f.failed();
  await settle();
  expect(f.stopped).toHaveBeenCalledTimes(2);
  expect(window.destroyed).toBe(false);
});

it('resumes drift on retained masks after disconnect without reloading the page', async () => {
  usePlatform('darwin');
  vi.useFakeTimers();
  const f = fixture();
  try {
    let finishDisconnect!: (result: false) => void;
    f.stopped.mockImplementation(() => new Promise<false>((resolve) => {
      finishDisconnect = resolve;
    }));
    await f.masks.set(true, () => true);
    const window = state.windows[0];
    const reload = vi.spyOn(window, 'loadURL');
    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS);
    expect(window.webContents.insertCSS).toHaveBeenCalledExactlyOnceWith(privacyScreenDriftCss(1));

    f.failed();
    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS);
    expect(f.stopped).toHaveBeenCalledOnce();
    expect(window.webContents.insertCSS).toHaveBeenCalledTimes(1);
    finishDisconnect(false);
    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS);

    expect(window.webContents.insertCSS).toHaveBeenCalledTimes(2);
    expect(window.webContents.insertCSS).toHaveBeenLastCalledWith(privacyScreenDriftCss(2));
    expect(reload).not.toHaveBeenCalled();
    expect(window.destroyed).toBe(false);
  } finally {
    f.masks.stop();
    vi.useRealTimers();
  }
});

it.each(['confirmed', 'watcher', 'renderer'] as const)(
  'retains masks and capture exclusions while %s disconnect waits for locking',
  async (reason) => {
    const f = fixture();
    let finish!: () => void;
    f.stopped.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await f.masks.set(true, () => true);
    const window = state.windows[0];
    if (reason === 'confirmed') f.local();
    else if (reason === 'watcher') f.failed();
    else {
      state.loadFails = true;
      window.webContents.emit('render-process-gone');
    }
    await settle();
    expect(f.stopped).toHaveBeenCalledOnce();
    expect(window.destroyed).toBe(false);
    expect(f.excluded).toHaveBeenLastCalledWith([window.id]);
    expect(f.resume).not.toHaveBeenCalled();
    f.failed();
    expect(f.stopped).toHaveBeenCalledOnce();
    finish();
    await settle();
    expect(window.destroyed).toBe(true);
    expect(f.excluded).toHaveBeenLastCalledWith([]);
    expect(f.resume).not.toHaveBeenCalled();
  },
);

it('does not clear replacement masks when an old disconnect rejects late', async () => {
  const f = fixture();
  let reject!: (error: Error) => void;
  f.stopped.mockImplementation(
    () =>
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
  );
  await f.masks.set(true, () => true);
  f.local();
  await settle();
  f.masks.stop();
  await f.masks.set(true, () => true);
  const replacement = state.windows[1];
  reject(new Error('lock failed'));
  await settle();
  expect(replacement.destroyed).toBe(false);
  expect(f.excluded).toHaveBeenLastCalledWith([replacement.id]);
  f.masks.stop();
});

it('does not expose the confirmation if the native injection fence fails', async () => {
  const f = fixture();
  await f.masks.set(true, () => true);
  f.monitor.confirm.mockRejectedValueOnce(new Error('unavailable'));
  f.local();
  await settle();
  expect(state.confirm).not.toHaveBeenCalled();
  expect(f.stopped).toHaveBeenCalledOnce();
});

it.each(['confirmed', 'watcher', 'renderer'] as const)(
  'waits for hook exit before locking, with masks retained: %s',
  async (reason) => {
    usePlatform('darwin');
    const f = fixture();
    let unhook!: () => void;
    f.monitor.stop.mockReturnValue(
      new Promise<void>((resolve) => {
        unhook = resolve;
      }),
    );
    await f.masks.set(true, () => true);
    const window = state.windows[0];
    if (reason === 'confirmed') f.local();
    else if (reason === 'watcher') f.failed();
    else {
      state.loadFails = true;
      window.webContents.emit('render-process-gone');
    }
    await settle();
    expect(f.monitor.stop).toHaveBeenCalledOnce();
    expect(f.stopped).not.toHaveBeenCalled();
    expect(window.destroyed).toBe(false);
    expect(f.excluded).toHaveBeenLastCalledWith([window.id]);
    unhook();
    await settle();
    expect(f.stopped).toHaveBeenCalledOnce();
    expect(window.destroyed).toBe(true);
  },
);

it('does not lock a replacement lease after delayed old hook teardown', async () => {
  usePlatform('darwin');
  const f = fixture();
  let unhook!: () => void;
  f.monitor.stop.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      unhook = resolve;
    }),
  );
  await f.masks.set(true, () => true);
  f.failed();
  f.masks.stop();
  await f.masks.set(true, () => true);
  unhook();
  await settle();
  expect(f.stopped).not.toHaveBeenCalled();
  expect(state.windows[1].destroyed).toBe(false);
  f.masks.stop();
});

it.each(['closed', 'render-process-gone'] as const)(
  'restores a mask on %s after verification releases and rearms input, ending only when it cannot',
  async (event) => {
    usePlatform('darwin');
    const f = fixture();
    await f.masks.set(true, () => true);
    await f.masks.releaseInput();
    await f.masks.rearmInput();
    const window = state.windows[0];
    if (event === 'closed') window.destroy();
    else window.webContents.emit(event);
    await settle();
    expect(f.stopped).not.toHaveBeenCalled();
    const restored = state.windows.at(-1);
    expect(restored === window).toBe(event === 'render-process-gone');
    expect(restored.destroyed).toBe(false);
    expect(restored.page).toContain('privacyExit.status');
    expect(f.excluded).toHaveBeenLastCalledWith([restored.id]);
    expect(f.masks.active).toBe(true);
    state.loadFails = true;
    if (event === 'closed') restored.destroy();
    else restored.webContents.emit(event);
    await settle();
    expect(f.stopped).toHaveBeenCalledOnce();
    expect(f.masks.active).toBe(false);
  },
);

it('repositions a reconnected Mac display without a metrics event and leaves healthy masks alone', async () => {
  usePlatform('darwin');
  const f = fixture();
  state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } });
  await f.masks.set(true, () => true);
  try {
    const [first, second] = state.windows;
    state.displays.pop();
    await f.masks.extend();
    state.displays.push({ id: 2, bounds: { x: -900, y: -100, width: 900, height: 1200 } });
    await f.masks.extend();
    expect(second.getBounds()).toEqual(state.displays[1].bounds);
    expect(first.showInactive).toHaveBeenCalledOnce();
    expect(state.windows).toHaveLength(2);
    expect(f.excluded).toHaveBeenCalledExactlyOnceWith([first.id, second.id]);
    expect(f.watch).toHaveBeenCalledOnce();
    expect(f.stopped).not.toHaveBeenCalled();
  } finally {
    f.masks.stop();
  }
});

it('moves the surviving Mac mask to the new origin when the main display is removed', async () => {
  usePlatform('darwin');
  const f = fixture();
  state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } });
  await f.masks.set(true, () => true);
  try {
    state.displays = [{ id: 2, bounds: { x: 0, y: 0, width: 900, height: 1200 } }];
    await f.masks.recheckCoverage();
    expect(state.windows[1].getBounds()).toEqual(state.displays[0].bounds);
    expect(f.stopped).not.toHaveBeenCalled();
  } finally {
    f.masks.stop();
  }
});

it.each([true, false])('covers a second hotplug while a Mac mask loads (first stays=%s)', async (stays) => {
  usePlatform('darwin');
  const f = fixture();
  await f.masks.set(true, () => true);
  let loaded!: () => void;
  const load = vi.spyOn(BrowserWindow.prototype, 'loadURL').mockImplementationOnce(
    () => new Promise<void>((resolve) => { loaded = resolve; }),
  );
  try {
    state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } });
    const first = f.masks.recheckCoverage();
    await settle();
    if (!stays) state.displays.pop();
    state.displays.push({ id: 3, bounds: { x: -900, y: 0, width: 900, height: 1200 } });
    const second = f.masks.recheckCoverage();
    loaded();
    await Promise.all([first, second]);
    expect(state.windows).toHaveLength(3);
    expect(state.windows[1].isDestroyed()).toBe(!stays);
    expect(state.windows[1].showInactive).toHaveBeenCalledTimes(stays ? 1 : 0);
    expect(state.windows[2].getBounds()).toEqual(state.displays.at(-1).bounds);
    expect(f.excluded).toHaveBeenLastCalledWith(stays ? [1, 2, 3] : [1, 3]);
    expect(f.stopped).not.toHaveBeenCalled();
  } finally {
    load.mockRestore();
    f.masks.stop();
  }
});

it('restores a hidden Mac mask on repeat enable without raising it above authentication', async () => {
  usePlatform('darwin');
  const f = fixture();
  await f.masks.set(true, () => true);
  try {
    const win = state.windows[0];
    f.masks.lowerForSystemPrompt(true);
    configureMacMask.mockClear();
    let visible = false;
    win.isVisible = () => visible;
    win.showInactive.mockImplementation(() => { visible = true; });
    await f.masks.set(true, () => true);
    expect(visible).toBe(true);
    expect(configureMacMask).toHaveBeenCalledExactlyOnceWith(win, true);
    expect(win.focus).not.toHaveBeenCalled();
    expect(f.watch).toHaveBeenCalledOnce();
    expect(f.monitor.stop).not.toHaveBeenCalled();
  } finally {
    f.masks.stop();
  }
});

it.each(['hidden', 'bounds', 'level', 'empty'] as const)(
  'ends Mac privacy if coverage cannot be confirmed after repair (%s)', async (failure) => {
    usePlatform('darwin');
    const f = fixture();
    await f.masks.set(true, () => true);
    const win = state.windows[0];
    if (failure === 'hidden') win.isVisible = () => false;
    if (failure === 'bounds') win.getBounds = () => ({ ...win.bounds, x: 1 });
    if (failure === 'level') win.isAlwaysOnTop = () => false;
    if (failure === 'empty') state.displays = [];
    await expect(f.masks.set(true, () => true)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(f.stopped).toHaveBeenCalledOnce();
    expect(f.masks.active).toBe(false);
    expect(f.excluded).toHaveBeenLastCalledWith([]);
    expect(win.destroyed).toBe(true);
  },
);

it.each([
  { replace: false, rejectLoad: false },
  { replace: true, rejectLoad: false },
  { replace: false, rejectLoad: true },
  { replace: true, rejectLoad: true },
])('discards late Mac mask loading after stop ($replace, $rejectLoad)', async ({ replace, rejectLoad }) => {
  usePlatform('darwin');
  const f = fixture();
  await f.masks.set(true, () => true);
  let finish!: () => void;
  const load = vi.spyOn(BrowserWindow.prototype, 'loadURL').mockImplementationOnce(
    () => new Promise<void>((resolve, reject) => {
      finish = () => rejectLoad ? reject(new Error('ERR_FAILED')) : resolve();
    }),
  );
  try {
    state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } });
    const pending = f.masks.set(true, () => true);
    await settle();
    const late = state.windows[1];
    f.masks.stop();
    if (replace) await f.masks.set(true, () => true);
    finish();
    await expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(late.isDestroyed()).toBe(true);
    expect(late.showInactive).not.toHaveBeenCalled();
    expect(f.stopped).not.toHaveBeenCalled();
    expect(f.masks.active).toBe(replace);
    expect(f.excluded).toHaveBeenLastCalledWith(replace ? [3, 4] : []);
    expect(state.windows.filter((win) => !win.isDestroyed())).toHaveLength(replace ? 2 : 0);
  } finally {
    load.mockRestore();
    f.masks.stop();
  }
});

it('covers an added display and replaces a dead mask before removing it', async () => {
  usePlatform('darwin');
  const f = fixture();
  await f.masks.set(true, () => true);
  const first = state.windows[0];
  state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } });
  await f.masks.extend();
  const second = state.windows[1];
  expect(second.getBounds()).toEqual(state.displays[1].bounds);
  expect(second.page).toBe(first.page);
  expect(f.excluded).toHaveBeenLastCalledWith([first.id, second.id]);
  await f.masks.extend();
  expect(state.windows).toHaveLength(2);
  vi.spyOn(second, 'loadURL').mockRejectedValueOnce(new Error('ERR_FAILED'));
  second.webContents.emit('render-process-gone');
  await settle();
  const replacement = state.windows[2];
  expect(second.destroyed).toBe(true);
  expect(replacement.destroyed).toBe(false);
  expect(replacement.getBounds()).toEqual(state.displays[1].bounds);
  expect(f.excluded).toHaveBeenLastCalledWith([first.id, replacement.id]);
  expect(f.stopped).not.toHaveBeenCalled();
  state.displays.push({ id: 3, bounds: { x: -900, y: 0, width: 900, height: 1200 } });
  state.createFails = true;
  await expect(f.masks.extend()).rejects.toThrow('window unavailable');
  expect(f.masks.active).toBe(true);
  expect(f.excluded).toHaveBeenLastCalledWith([first.id, replacement.id]);
  expect(f.stopped).not.toHaveBeenCalled();
  f.masks.stop();
  state.createFails = false;
  await f.masks.extend();
  expect(state.windows).toHaveLength(3);
});

it('leaves the existing X11 mask in place when a new display cannot be covered', async () => {
  usePlatform('linux');
  const fixtureState = fixture();
  await fixtureState.masks.set(true, () => true);
  try {
    const original = state.windows[0];
    state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } });
    await expect(fixtureState.masks.extend()).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(state.windows).toEqual([original]);
    expect(original.isDestroyed()).toBe(false);
    expect(fixtureState.excluded).toHaveBeenLastCalledWith([original.id]);
  } finally {
    fixtureState.masks.stop();
  }
});

it('keeps masks added while lowered for verification below the prompt', async () => {
  usePlatform('darwin');
  const f = fixture();
  await f.masks.set(true, () => true);
  f.masks.lowerForSystemPrompt(true);
  configureMacMask.mockClear();
  state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } });
  await f.masks.extend();
  const added = state.windows[1];
  expect(configureMacMask).toHaveBeenCalledWith(added, true);
  expect(configureMacMask).not.toHaveBeenCalledWith(added, false);
  f.masks.lowerForSystemPrompt(false);
  expect(configureMacMask).toHaveBeenLastCalledWith(added, false);
  f.masks.stop();
});

it('restarts an input guard that went away, and ends through failed when it keeps going', async () => {
  usePlatform('darwin');
  vi.useFakeTimers();
  try {
    const stopped = vi.fn();
    const failedCover = vi.fn();
    const monitors: { stop: ReturnType<typeof vi.fn>; gone: (recoverable?: boolean) => void }[] = [];
    const watch = vi.fn(async (_local: () => void, gone: (recoverable?: boolean) => void) => {
      const monitor = { confirm: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
      monitors.push({ stop: monitor.stop, gone });
      return monitor;
    });
    const masks = new PrivacyScreen(vi.fn(), stopped, async () => async () => {}, watch, { failed: failedCover });
    await masks.set(true, () => true);
    monitors[0].gone(true);
    await settle();
    expect(watch).toHaveBeenCalledTimes(2);
    expect(monitors[0].stop).toHaveBeenCalled();
    expect(failedCover).not.toHaveBeenCalled();
    monitors[0].gone(true);
    await settle();
    expect(watch).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(PRIVACY_REARM_INTERVAL_MS - 1);
    monitors[1].gone(true);
    await settle();
    expect(failedCover).toHaveBeenCalledOnce();
    expect(stopped).not.toHaveBeenCalled();
    expect(masks.active).toBe(false);

    failedCover.mockClear();
    await masks.set(true, () => true);
    monitors.at(-1)!.gone(true);
    await settle();
    expect(watch).toHaveBeenCalledTimes(4);
    expect(failedCover).not.toHaveBeenCalled();
    vi.advanceTimersByTime(PRIVACY_REARM_INTERVAL_MS);
    watch.mockRejectedValueOnce(new Error('DESKTOP_ACCESSIBILITY_REQUIRED'));
    monitors.at(-1)!.gone(true);
    await settle();
    expect(failedCover).toHaveBeenCalledOnce();
    expect(stopped).not.toHaveBeenCalled();
    expect(masks.active).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('does not let a restarting input guard take input released for verification', async () => {
  usePlatform('darwin');
  const f = fixture();
  await f.masks.set(true, () => true);
  let started!: (monitor: typeof f.monitor) => void;
  const late = { ...f.monitor, stop: vi.fn(async () => {}) };
  f.watch.mockImplementationOnce(() => new Promise((resolve) => { started = resolve; }));
  const gone = f.watch.mock.calls[0][1] as (recoverable?: boolean) => void;
  gone(true);
  await settle();
  expect(f.watch).toHaveBeenCalledTimes(2);
  await f.masks.releaseInput();
  started(late);
  await settle();
  expect(late.stop).toHaveBeenCalledOnce();
  await f.masks.rearmInput();
  expect(f.watch).toHaveBeenCalledTimes(3);
  expect(f.stopped).not.toHaveBeenCalled();
  f.masks.stop();
});

it('retries from a held mask click when the native watcher cannot re-arm', async () => {
  const retry = vi.fn();
  const f = fixture(retry);
  await f.masks.set(true, () => true);
  const window = state.windows[0];
  f.masks.holdInput();
  await f.masks.releaseInput();
  f.watch.mockRejectedValueOnce(new Error('ACCESSIBILITY_DENIED'));
  await expect(f.masks.rearmInput()).rejects.toThrow('ACCESSIBILITY_DENIED');
  window.webContents.emit('before-mouse-event', {}, { type: 'mouseMove' });
  expect(retry).not.toHaveBeenCalled();
  window.webContents.emit('before-mouse-event', {}, { type: 'mouseDown' });
  expect(retry).toHaveBeenCalledOnce();
  f.masks.stop();
  window.webContents.emit('before-mouse-event', {}, { type: 'mouseDown' });
  expect(retry).toHaveBeenCalledOnce();
});

it('ties the shortcut to the toggle, reports refused access, and recovers failure masks after OS unlock, including late lock failures', async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'process',
    Object.create(process, {
      platform: { value: 'darwin' },
      getSystemVersion: { value: () => '15.0' },
      execPath: { value: '/Applications/Cindy Personal.app/Contents/MacOS/Cindy' },
    }),
  );
  let enabled = true;
  const notifyFailure = vi.fn();
  away.lock.mockRejectedValue(new Error('DESKTOP_LOCK_FAILED'));
  away.helperLock.mockResolvedValue(false);
  try {
    startAwayGuard({
      excludedWindows: () => {},
      notifyFailure,
      needsDisplay: () => false,
      enabled: () => enabled,
      delaySeconds: () => 30,
      cover: () => ({ appearance: 'default', customImageDataUrl: null }),
      screenLocked: () => false,
      seedScreenLocked: () => {},
      msSinceOwnerInput: () => Infinity,
    });
    registerAwayGuardIpc({
      read: () => ({ enabled, delaySeconds: 30, appearance: 'default' }),
      writeEnabled: (next) => { enabled = next; },
      writeDelay: vi.fn(),
      writeAppearance: vi.fn(),
      writeCustomImage: vi.fn(),
    });
    const preview = vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === AWAY_GUARD_PREVIEW_CHANNEL)![1];
    const setEnabled = vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === AWAY_GUARD_SET_ENABLED_CHANNEL)![1];
    const event = {} as Electron.IpcMainInvokeEvent;
    const readState = vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === AWAY_GUARD_GET_STATE_CHANNEL)![1];
    expect(away.shortcutEnabled()).toBe(true);
    enabled = false;
    expect(away.shortcutEnabled()).toBe(false);
    await expect(coverRemoteDesktopExit()).rejects.toThrow('DESKTOP_PRIVACY_DISABLED');
    const lockBeforeDisable = away.lock.mock.calls.length;
    await setEnabled(event, false);
    await settle();
    expect(away.lock).toHaveBeenCalledTimes(lockBeforeDisable);
    enabled = true;
    away.permission.mockResolvedValue('missing');
    await away.shortcut();
    expect(notifyFailure.mock.calls).toEqual([['permission']]);
    expect(state.windows.filter((window) => !window.destroyed)).toHaveLength(0);
    away.permission.mockResolvedValue('unknown');
    await expect(readState(event)).resolves.toMatchObject({
      permission: 'unknown', permissionAppPath: '/Applications/Cindy Personal.app',
    });
    expect(await preview(event)).toEqual({ ok: false, reason: 'checkFailed' });
    away.permission.mockResolvedValue('missing');
    expect(await preview(event)).toEqual({ ok: false, reason: 'permission' });
    away.permission.mockResolvedValue('granted');
    const displays = state.displays;
    state.displays = [];
    const result = preview(event);
    expect(await result).toEqual({ ok: false, reason: 'unavailable' });
    state.displays = displays;
    await vi.advanceTimersByTimeAsync(30_000);
    const held = state.windows.at(-1);
    expect(held).toBeDefined();
    const calls = away.lock.mock.calls.length;
    const before = away.ended;
    before(false);
    await settle();
    expect(away.ended).not.toBe(before);
    expect(held.destroyed).toBe(false);
    expect(held.page).not.toContain('awayGuard.lockFailed.status');
    expect(away.lock).toHaveBeenCalledTimes(calls);
    away.ended(false, 'timeout');
    await settle();
    expect(held.destroyed).toBe(false);
    expect(held.page).toContain('awayGuard.lockFailed.status');
    powerMonitor.emit('unlock-screen');
    await settle();
    expect.soft(held.destroyed).toBe(true);
    powerMonitor.emit('lock-screen');

    const addUncoverableDisplay = () => {
      state.displays = [...displays, { id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } }];
      state.createFails = true;
      screen.emit('display-added');
    };
    const restoreDisplays = () => {
      state.displays = displays;
      state.createFails = false;
    };
    for (const trigger of ['helper', 'display'] as const) {
      enabled = true;
      await vi.advanceTimersByTimeAsync(32_000);
      const pending = state.windows.at(-1);
      expect(pending.destroyed).toBe(false);
      let failLock!: (error: Error) => void;
      away.lock.mockImplementationOnce(() => new Promise((_, reject) => { failLock = reject; }));
      if (trigger === 'helper') away.ended(false, 'timeout');
      else addUncoverableDisplay();
      await settle();
      restoreDisplays();
      expect(failLock).toBeDefined();
      powerMonitor.emit('lock-screen');
      powerMonitor.emit('unlock-screen');
      failLock(new Error('DESKTOP_LOCK_FAILED'));
      await settle();
      expect.soft(pending.destroyed).toBe(true);
      expect.soft(pending.page).not.toContain('awayGuard.lockFailed.status');
      powerMonitor.emit('lock-screen');
    }

    enabled = true;
    await vi.advanceTimersByTimeAsync(32_000);
    const late = state.windows.at(-1);
    const lateCalls = away.lock.mock.calls.length;
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    away.ended(false, 'timeout');
    await settle();
    expect(late.destroyed).toBe(true);
    expect(away.lock).toHaveBeenCalledTimes(lateCalls);

    await vi.advanceTimersByTimeAsync(32_000);
    const slow = state.windows.at(-1);
    let finishHelper!: (locked: boolean) => void;
    away.helperLock.mockImplementationOnce(() => new Promise(resolve => { finishHelper = resolve; }));
    addUncoverableDisplay();
    await settle();
    restoreDisplays();
    expect(finishHelper).toBeDefined();
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    finishHelper(false);
    await settle();
    expect(slow.destroyed).toBe(true);
    expect(away.lock).toHaveBeenCalledTimes(lateCalls);

    enabled = true;
    await coverRemoteDesktopExit();
    const previousCover = state.windows.at(-1);
    const previousHelper = away.ended;
    previousHelper(true);
    await settle();
    await coverRemoteDesktopExit();
    const replacement = state.windows.at(-1);
    expect.soft(replacement.id).not.toBe(previousCover.id);
    expect.soft(away.ended).not.toBe(previousHelper);
    previousHelper(true);
    await vi.advanceTimersByTimeAsync(1600);
    expect.soft(replacement.destroyed).toBe(false);
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    await settle();

    await coverRemoteDesktopExit();
    let finishOldLock!: () => void;
    away.lock.mockImplementationOnce(() => new Promise<void>(resolve => { finishOldLock = resolve; }));
    away.ended(false, 'timeout');
    await settle();
    expect(finishOldLock).toBeDefined();
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    await coverRemoteDesktopExit();
    const afterUnlock = state.windows.at(-1);
    expect(isAwayCoverUp()).toBe(true);
    finishOldLock();
    await settle();
    expect.soft(isAwayCoverUp()).toBe(true);
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    await settle();
    expect.soft(afterUnlock.destroyed).toBe(true);

    await coverRemoteDesktopExit();
    const covered = state.windows.at(-1);
    expect(covered.destroyed).toBe(false);
    away.helperLock.mockResolvedValueOnce(true);
    await setEnabled(event, false);
    await settle();
    expect(enabled).toBe(false);
    expect(away.helperLock).toHaveBeenCalled();
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    await settle();
    expect(covered.destroyed).toBe(true);
  } finally {
    away.quit();
    powerMonitor.removeAllListeners();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('configures macOS stationary shielding behavior and publishes local privacy presence across overlapping covers', async () => {
  configureMacMask.mockClear();
  const changes: boolean[] = [];
  const unsub = onLocalPrivacyScreenChange((active) => changes.push(active));
  const first = fixture();
  const second = fixture();
  try {
    expect(isLocalPrivacyScreenActive()).toBe(false);
    await first.masks.set(true, () => true);
    expect(isLocalPrivacyScreenActive()).toBe(true);
    expect(changes).toEqual([true]);
    expect(configureMacMask).toHaveBeenCalledWith(state.windows[0], false);

    first.masks.lowerForSystemPrompt(true);
    expect(configureMacMask).toHaveBeenLastCalledWith(state.windows[0], true);
    first.masks.lowerForSystemPrompt(false);
    expect(configureMacMask).toHaveBeenLastCalledWith(state.windows[0], false);

    await second.masks.set(true, () => true);
    expect(changes).toEqual([true]);
    first.masks.stop();
    expect(isLocalPrivacyScreenActive()).toBe(true);
    expect(changes).toEqual([true]);
    second.masks.stop();
    expect(isLocalPrivacyScreenActive()).toBe(false);
    expect(changes).toEqual([true, false]);
  } finally {
    first.masks.stop();
    second.masks.stop();
    unsub();
  }
});

it('logs and keeps the Linux cover up without unhandled rejections when disabling privacy screen fails to lock', async () => {
  const realProcess = process;
  vi.useFakeTimers();
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
  const lockError = new Error('HYPRCTL_LOCK_FAILED');
  const native = {
    prepare: vi.fn(async () => {}),
    call: vi.fn(async (request: Record<string, unknown>) => {
      if (request.op === 'lock') throw lockError;
      return 'active';
    }),
    labels: () => ['status'],
  };
  const linuxPrivacy = new LinuxPrivacyScreen(
    vi.fn(),
    async () => async () => {},
    native,
  );
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  realProcess.on('unhandledRejection', onUnhandled);
  let enabled = true;
  try {
    await linuxPrivacy.coverOnExit(() => true);
    expect(linuxPrivacy.inputShielded).toBe(true);
    setLinuxPrivacyAvailable(true, () => linuxPrivacy.lockOnExit());
    vi.mocked(ipcMain.handle).mockClear();
    logWarn.mockClear();
    registerAwayGuardIpc({
      read: () => ({ enabled, delaySeconds: 30, appearance: 'default' }),
      writeEnabled: (next) => {
        enabled = next;
      },
      writeDelay: vi.fn(),
      writeAppearance: vi.fn(),
      writeCustomImage: vi.fn(),
    });
    const setEnabled = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([key]) => key === AWAY_GUARD_SET_ENABLED_CHANNEL)![1];
    await setEnabled({} as Electron.IpcMainInvokeEvent, false);
    await settle();
    expect(enabled).toBe(false);
    expect(unhandled).toEqual([]);
    expect(logWarn).toHaveBeenCalledWith('privacy disable lock failed', lockError);
    expect(linuxPrivacy.inputShielded).toBe(true);
    expect(native.call).toHaveBeenCalledWith(expect.objectContaining({ op: 'lock' }));
    expect(native.call).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'stop' }));
  } finally {
    realProcess.off('unhandledRejection', onUnhandled);
    setLinuxPrivacyAvailable(false);
    linuxPrivacy.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('surfaces Linux lockerUnavailable background failure through away guard IPC and clears it on disable', async () => {
  usePlatform('linux');
  let enabled = false;
  const checkAvailable = vi.fn(async () => {
    notifyLinuxAwayFailure('lockerUnavailable');
  });
  try {
    setLinuxPrivacyAvailable(true, null, checkAvailable);
    vi.mocked(ipcMain.handle).mockClear();
    registerAwayGuardIpc({
      read: () => ({ enabled, delaySeconds: 30, appearance: 'default' }),
      writeEnabled: (next) => {
        enabled = next;
      },
      writeDelay: vi.fn(),
      writeAppearance: vi.fn(),
      writeCustomImage: vi.fn(),
    });
    const setEnabled = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([key]) => key === AWAY_GUARD_SET_ENABLED_CHANNEL)![1];
    const getState = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([key]) => key === AWAY_GUARD_GET_STATE_CHANNEL)![1];
    const enabledState = await setEnabled({} as Electron.IpcMainInvokeEvent, true);
    expect(checkAvailable).toHaveBeenCalledTimes(1);
    expect(enabledState.backgroundFailure).toBe('lockerUnavailable');
    const readBack = await getState({} as Electron.IpcMainInvokeEvent);
    expect(readBack.backgroundFailure).toBe('lockerUnavailable');
    const disabledState = await setEnabled({} as Electron.IpcMainInvokeEvent, false);
    expect(disabledState.backgroundFailure).toBeUndefined();
  } finally {
    setLinuxAwayBackgroundFailure(undefined);
    setLinuxPrivacyAvailable(false);
    vi.unstubAllGlobals();
  }
});

it('releases and restores global keep-awake privacy blocker on Linux lockerUnavailable while preserving explicit keep-awake', async () => {
  usePlatform('linux');
  let enabled = false;
  let lockerAvailable = false;
  const checkAvailable = vi.fn(async () => {
    if (!lockerAvailable) notifyLinuxAwayFailure('lockerUnavailable');
    else setLinuxAwayBackgroundFailure(undefined);
  });
  try {
    keepAwakeController.apply(false, false);
    startAwayGuard({
      excludedWindows: vi.fn(),
      notifyFailure: vi.fn(),
      enabled: () => enabled,
      delaySeconds: () => 30,
      cover: () => ({ appearance: 'default', customImageDataUrl: null }),
      screenLocked: () => false,
      seedScreenLocked: vi.fn(),
      msSinceOwnerInput: () => 0,
      needsDisplay: () => true,
    });
    setLinuxPrivacyAvailable(true, null, checkAvailable);
    vi.mocked(ipcMain.handle).mockClear();
    registerAwayGuardIpc({
      read: () => ({ enabled, delaySeconds: 30, appearance: 'default' }),
      writeEnabled: (next) => {
        enabled = next;
      },
      writeDelay: vi.fn(),
      writeAppearance: vi.fn(),
      writeCustomImage: vi.fn(),
    });
    const setEnabled = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([key]) => key === AWAY_GUARD_SET_ENABLED_CHANNEL)![1];

    await setEnabled({} as Electron.IpcMainInvokeEvent, true);
    expect(keepAwakeController.active).toBe(false);

    lockerAvailable = true;
    setLinuxAwayBackgroundFailure(undefined);
    expect(keepAwakeController.active).toBe(true);

    notifyLinuxAwayFailure('lockerUnavailable');
    expect(keepAwakeController.active).toBe(false);

    keepAwakeController.apply(true, true);
    expect(keepAwakeController.active).toBe(true);
    notifyLinuxAwayFailure('lockerUnavailable');
    expect(keepAwakeController.active).toBe(true);
  } finally {
    keepAwakeController.apply(false, false);
    setLinuxAwayBackgroundFailure(undefined);
    setLinuxPrivacyAvailable(false);
    away.quit();
    vi.unstubAllGlobals();
  }
});

it('publishes excluded mask IDs only after the input watcher is ready and waits for in-flight prepare on concurrent set', async () => {
  usePlatform('darwin');
  const f = fixture();
  let resolveWatch!: (monitor: typeof f.monitor) => void;
  f.watch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveWatch = resolve;
      }),
  );
  const first = f.masks.set(true, () => true);
  await settle();
  expect(state.windows).toHaveLength(1);
  const mask = state.windows[0];
  expect(mask.showInactive).not.toHaveBeenCalled();
  expect(f.excluded).not.toHaveBeenCalled();

  let secondResolved = false;
  const second = f.masks.set(true, () => true).then(() => {
    secondResolved = true;
  });
  await settle();
  expect(secondResolved).toBe(false);

  resolveWatch(f.monitor);
  await Promise.all([first, second]);
  expect(secondResolved).toBe(true);
  expect(f.excluded).toHaveBeenCalledExactlyOnceWith([mask.id]);
  expect(f.excluded).toHaveBeenCalledBefore(mask.showInactive);
  f.masks.stop();
});

it('does not restart privacy after explicit stop or real prepare failure while a concurrent set is waiting', async () => {
  usePlatform('darwin');
  const f = fixture();
  let resolveWatch!: (monitor: typeof f.monitor) => void;
  f.watch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveWatch = resolve;
      }),
  );
  const first = f.masks.set(true, () => true);
  await settle();
  const second = f.masks.set(true, () => true);
  await settle();
  await f.masks.set(false, () => true);
  resolveWatch(f.monitor);
  await expect(first).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  await expect(second).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(f.masks.active).toBe(false);
  expect(f.watch).toHaveBeenCalledOnce();

  let rejectWatch!: (error: Error) => void;
  f.watch.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectWatch = reject;
      }),
  );
  const failedFirst = f.masks.set(true, () => true);
  await settle();
  const failedSecond = f.masks.set(true, () => true);
  await settle();
  rejectWatch(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
  await expect(failedFirst).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  await expect(failedSecond).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  expect(f.masks.active).toBe(false);
  expect(f.watch).toHaveBeenCalledTimes(2);

  let leaseOneAlive = true;
  let resolveExpiredWatch!: (monitor: typeof f.monitor) => void;
  f.watch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveExpiredWatch = resolve;
      }),
  );
  const expiredFirst = f.masks.set(true, () => leaseOneAlive);
  await settle();
  const replacementSecond = f.masks.set(true, () => true);
  await settle();
  leaseOneAlive = false;
  resolveExpiredWatch(f.monitor);
  await expect(expiredFirst).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  await expect(replacementSecond).resolves.toBeUndefined();
  expect(f.masks.active).toBe(true);
  f.masks.stop();
});

it.each(['resolve', 'reject'] as const)(
  'aborts an unanswered exit confirmation after timeout and resumes passive privacy input (%s)',
  async (abortOutcome) => {
    vi.useFakeTimers();
    const stopped = vi.fn();
    const excluded = vi.fn();
    const resume = vi.fn(async () => {});
    const suspend = vi.fn(async () => resume);
    const monitor = {
      verifyCoverage: vi.fn(async () => true),
      confirm: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };
    let local!: () => void;
    const watch = vi.fn(async (onLocal: () => void) => {
      local = onLocal;
      return monitor;
    });
    const masks = new PrivacyScreen(excluded, stopped, suspend, watch, {
      confirmTimeoutMs: PRIVACY_CONFIRM_TIMEOUT_MS,
    });
    let observedSignal!: AbortSignal;
    state.confirm.mockImplementationOnce(
      (_win: unknown, opts: { signal: AbortSignal }) =>
        new Promise((resolve, reject) => {
          observedSignal = opts.signal;
          opts.signal.addEventListener(
            'abort',
            () => {
              if (abortOutcome === 'reject') reject(new Error('AbortError'));
              else resolve({ response: 0 });
            },
            { once: true },
          );
        }),
    );
    try {
      await masks.set(true, () => true);
      const window = state.windows[0];
      local();
      await settle();
      expect(state.confirm).toHaveBeenCalledOnce();
      expect(observedSignal.aborted).toBe(false);
      expect(resume).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(PRIVACY_CONFIRM_TIMEOUT_MS);
      await settle();

      expect(observedSignal.aborted).toBe(true);
      expect(stopped).not.toHaveBeenCalled();
      expect(masks.active).toBe(true);
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true);
      expect(window.setFocusable).toHaveBeenLastCalledWith(false);
      expect(resume).toHaveBeenCalledOnce();
      expect(monitor.resume).toHaveBeenCalledOnce();

      state.confirm.mockResolvedValueOnce({ response: 0 });
      local();
      await settle();
      expect(state.confirm).toHaveBeenCalledTimes(2);
      expect(resume).toHaveBeenCalledTimes(2);
    } finally {
      masks.stop();
      vi.useRealTimers();
    }
  },
);

it('still disconnects when exit confirmation fails without an intentional abort', async () => {
  const f = fixture();
  state.confirm.mockRejectedValueOnce(new Error('dialog crashed'));
  await f.masks.set(true, () => true);
  f.local();
  await settle();
  expect(f.stopped).toHaveBeenCalledOnce();
  expect(f.masks.active).toBe(false);
});

it('does not abort a settled confirmation dialog when disconnect tears down the parent mask', async () => {
  const f = fixture();
  let observedSignal!: AbortSignal;
  state.confirm.mockImplementationOnce((_win: unknown, opts: { signal: AbortSignal }) => {
    observedSignal = opts.signal;
    return Promise.resolve({ response: 1 });
  });
  await f.masks.set(true, () => true);
  f.local();
  await settle();
  expect(f.stopped).toHaveBeenCalledOnce();
  expect(f.masks.active).toBe(false);
  expect(observedSignal.aborted).toBe(false);
});

it('renders privacy screen HTML without infinite CSS animations while preserving zero-script CSP and reduced motion', () => {
  const html = privacyScreenHtml('Locked', 'Move pointer');
  expect(html).toContain(`content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"`);
  expect(html).not.toContain('infinite');
  expect(html).toContain('.dim{animation:dim 1500ms ease-in-out 10s forwards}');
  expect(html).toContain('@media(prefers-reduced-motion:reduce){.drift{transition:none}}');
});

it('renders a pure black privacy screen without illustration, wordmark, or text from the first frame', () => {
  const html = privacyScreenHtml('Cindy is working', 'Press any key', 'black');
  expect(html).toContain(`content="default-src 'none'; style-src 'unsafe-inline'"`);
  expect(html).toContain('background:#000');
  expect(html).toContain('<body></body>');
  expect(html).not.toContain('<img');
  expect(html).not.toContain('data:image');
  expect(html).not.toContain('Cindy');
  expect(html).not.toContain('Press any key');
  expect(html).not.toContain('<h1');
  expect(html).not.toContain('<p');
  const original = privacyScreenHtml('Cindy is working', 'Press any key');
  expect(original).toContain('Cindy is working');
  expect(original).toContain('Press any key');
  expect(original).toContain('<img');
});

it('shows pure black on every display for preview and idle covers in black appearance, restores the default screen, and keeps the lock-failure hint', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'darwin' },
    getSystemVersion: { value: () => '15.0' },
    execPath: { value: '/Applications/Cindy.app/Contents/MacOS/Cindy' },
  }));
  state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 1280, height: 800 } });
  away.permission.mockResolvedValue('granted');
  away.lock.mockRejectedValue(new Error('DESKTOP_LOCK_FAILED'));
  away.helperLock.mockResolvedValue(true);
  let enabled = true;
  let appearance: AwayGuardAppearance = 'default';
  let idleSince: number | null = 0;
  const pureBlack = (page: string) => {
    expect(page).toContain('background:#000');
    expect(page).toContain('<body></body>');
    expect(page).not.toContain('<img');
    expect(page).not.toContain('data:image');
    expect(page).not.toContain('awayGuard.status');
    expect(page).not.toContain('awayGuard.hint');
  };
  try {
    vi.mocked(ipcMain.handle).mockClear();
    startAwayGuard({
      excludedWindows: () => {},
      notifyFailure: vi.fn(),
      needsDisplay: () => false,
      enabled: () => enabled,
      delaySeconds: () => 30,
      cover: () => ({ appearance, customImageDataUrl: null }),
      screenLocked: () => false,
      seedScreenLocked: () => {},
      msSinceOwnerInput: () => idleSince,
    });
    registerAwayGuardIpc({
      read: () => ({ enabled, delaySeconds: 30, appearance }),
      writeEnabled: (next) => { enabled = next; },
      writeDelay: vi.fn(),
      writeAppearance: (next) => { appearance = next; },
      writeCustomImage: vi.fn(),
    });
    const handler = (channel: string) =>
      vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === channel)![1];
    const event = {} as Electron.IpcMainInvokeEvent;
    const setAppearance = handler(AWAY_GUARD_SET_APPEARANCE_CHANNEL);
    const preview = handler(AWAY_GUARD_PREVIEW_CHANNEL);
    await settle();

    await expect(setAppearance(event, 'invalid')).rejects.toThrow('INVALID_PARAMS');
    expect(await setAppearance(event, 'black')).toMatchObject({ appearance: 'black' });
    expect(await preview(event)).toEqual({ ok: true });
    await settle();
    expect(state.windows).toHaveLength(2);
    for (const window of state.windows) pureBlack(window.page);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await settle();
    expect(state.windows.every((window) => window.destroyed)).toBe(true);

    expect(await setAppearance(event, 'default')).toMatchObject({ appearance: 'default' });
    expect(await preview(event)).toEqual({ ok: true });
    await settle();
    const defaultWindows = state.windows.slice(-2);
    expect(defaultWindows).toHaveLength(2);
    for (const window of defaultWindows) {
      expect(window.page).toContain('awayGuard.status');
      expect(window.page).toContain('awayGuard.hint');
      expect(window.page).toContain('<img');
    }
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await settle();
    expect(defaultWindows.every((window) => window.destroyed)).toBe(true);

    await setAppearance(event, 'black');
    idleSince = Infinity;
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    const idleWindows = state.windows.filter((window) => !window.destroyed);
    expect(idleWindows).toHaveLength(2);
    for (const window of idleWindows) pureBlack(window.page);

    away.ended(false, 'timeout');
    await settle();
    expect(away.verifyOwner).toHaveBeenCalledWith('awayGuard.verifyReason', expect.anything());
    for (const window of idleWindows) {
      expect(window.page).toContain('awayGuard.lockFailed.status');
      expect(window.page).toContain('awayGuard.lockFailed.hint');
      expect(window.page).toContain('<img');
    }
  } finally {
    away.quit();
    powerMonitor.removeAllListeners();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('renders a custom cover image as the only full-screen content with zero-script CSP', () => {
  const dataUrl = 'data:image/webp;base64,UklGRgAAAAA=';
  const html = privacyScreenHtml('Cindy is working', 'Press any key', 'custom', dataUrl);
  expect(html).toContain(`content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"`);
  expect(html).toContain(`<img src="${dataUrl}" alt="">`);
  expect(html).not.toContain('Cindy');
  expect(html).not.toContain('Press any key');
  expect(html).not.toContain('awayGuard.status');
  expect(html).not.toContain('class="hero"');
  expect(html).not.toContain('class="wordmark"');
  expect(html).not.toContain('<h1');
  expect(html).not.toContain('<p');
  expect(html).not.toContain('animation');
  const fallback = privacyScreenHtml('Cindy is working', 'Press any key', 'custom');
  expect(fallback).toContain('Cindy is working');
  expect(fallback).toContain('Press any key');
});

it('lets the user pick a custom cover image, shows it on every display for preview and idle covers, and keeps the lock-failure hint', async () => {
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'darwin' },
    getSystemVersion: { value: () => '15.0' },
    execPath: { value: '/Applications/Cindy.app/Contents/MacOS/Cindy' },
  }));
  setSharpForTest(sharp);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-away-cover-'));
  const source = path.join(userDataDir, 'source.png');
  await sharp({ create: { width: 64, height: 36, channels: 3, background: { r: 210, g: 70, b: 40 } } })
    .png()
    .toFile(source);
  state.userDataDir = userDataDir;
  state.pickImage.mockResolvedValueOnce({ canceled: false, filePaths: [source] });
  state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 1280, height: 800 } });
  away.permission.mockResolvedValue('granted');
  away.lock.mockRejectedValue(new Error('DESKTOP_LOCK_FAILED'));
  away.helperLock.mockResolvedValue(true);
  const settings: {
    enabled: boolean;
    delaySeconds: 30;
    appearance: AwayGuardAppearance;
    customImage: string | null;
  } = { enabled: true, delaySeconds: 30, appearance: 'default', customImage: null };
  let idleSince: number | null = 0;
  try {
    vi.useFakeTimers();
    vi.mocked(ipcMain.handle).mockClear();
    startAwayGuard({
      excludedWindows: () => {},
      notifyFailure: vi.fn(),
      needsDisplay: () => false,
      enabled: () => settings.enabled,
      delaySeconds: () => settings.delaySeconds,
      cover: () => resolveAwayGuardCover({
        awayGuardAppearance: settings.appearance,
        awayGuardCustomImage: settings.customImage,
      }),
      screenLocked: () => false,
      seedScreenLocked: () => {},
      msSinceOwnerInput: () => idleSince,
    });
    registerAwayGuardIpc({
      read: () => settings,
      writeEnabled: (next) => { settings.enabled = next; },
      writeDelay: vi.fn(),
      writeAppearance: (next) => { settings.appearance = next; },
      writeCustomImage: (next, appearance) => {
        settings.customImage = next;
        settings.appearance = appearance;
      },
    });
    const handler = (channel: string) =>
      vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === channel)![1];
    const event = {} as Electron.IpcMainInvokeEvent;
    const choose = handler(AWAY_GUARD_CHOOSE_CUSTOM_IMAGE_CHANNEL);
    const preview = handler(AWAY_GUARD_PREVIEW_CHANNEL);
    await settle();

    const picked = await choose(event);
    expect(state.pickImage).toHaveBeenCalledWith(expect.objectContaining({ properties: ['openFile'] }));
    expect(picked.appearance).toBe('custom');
    expect(picked.customImageDataUrl).toMatch(/^data:image\/webp;base64,/);
    expect(settings).toMatchObject({ appearance: 'custom', customImage: AWAY_GUARD_CUSTOM_IMAGE_FILE });
    const stored = path.join(userDataDir, 'away-guard', AWAY_GUARD_CUSTOM_IMAGE_FILE);
    expect(fs.statSync(stored).size).toBeGreaterThan(0);
    fs.rmSync(source);

    expect(await preview(event)).toEqual({ ok: true });
    await settle();
    const previewWindows = state.windows.slice(-2);
    expect(previewWindows).toHaveLength(2);
    for (const window of previewWindows) {
      expect(window.page).toContain(picked.customImageDataUrl);
      expect(window.page).not.toContain('awayGuard.status');
      expect(window.page).not.toContain('awayGuard.hint');
      expect(window.page).not.toContain('class="hero"');
      expect(window.page).not.toContain('class="wordmark"');
      expect(window.page).not.toContain('<h1');
      expect(window.page).not.toContain('<p');
    }
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await settle();
    expect(previewWindows.every((window) => window.destroyed)).toBe(true);

    idleSince = Infinity;
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    const idleWindows = state.windows.filter((window) => !window.destroyed);
    expect(idleWindows).toHaveLength(2);
    for (const window of idleWindows) {
      expect(window.page).toContain(picked.customImageDataUrl);
      expect(window.page).not.toContain('awayGuard.status');
      expect(window.page).not.toContain('class="wordmark"');
    }

    away.ended(false, 'timeout');
    await settle();
    expect(away.verifyOwner).toHaveBeenCalledWith('awayGuard.verifyReason', expect.anything());
    for (const window of idleWindows) {
      expect(window.page).toContain('awayGuard.lockFailed.status');
      expect(window.page).toContain('awayGuard.lockFailed.hint');
      expect(window.page).not.toContain(picked.customImageDataUrl);
      expect(window.page).toContain('<img');
    }
  } finally {
    away.quit();
    powerMonitor.removeAllListeners();
    screen.removeAllListeners();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setSharpForTest(null);
    fs.rmSync(userDataDir, { recursive: true, force: true });
    state.userDataDir = '';
  }
});

it('falls back to the default screen when the chosen custom image is missing or damaged and removes it on clear', async () => {
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'darwin' },
    getSystemVersion: { value: () => '15.0' },
    execPath: { value: '/Applications/Cindy.app/Contents/MacOS/Cindy' },
  }));
  setSharpForTest(sharp);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-away-cover-'));
  const source = path.join(userDataDir, 'source.png');
  await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 10, g: 200, b: 90 } } })
    .png()
    .toFile(source);
  state.userDataDir = userDataDir;
  state.pickImage.mockResolvedValue({ canceled: false, filePaths: [source] });
  state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 1280, height: 800 } });
  away.permission.mockResolvedValue('granted');
  const settings: {
    enabled: boolean;
    delaySeconds: 30;
    appearance: AwayGuardAppearance;
    customImage: string | null;
  } = { enabled: true, delaySeconds: 30, appearance: 'default', customImage: null };
  try {
    vi.useFakeTimers();
    vi.mocked(ipcMain.handle).mockClear();
    startAwayGuard({
      excludedWindows: () => {},
      notifyFailure: vi.fn(),
      needsDisplay: () => false,
      enabled: () => settings.enabled,
      delaySeconds: () => settings.delaySeconds,
      cover: () => resolveAwayGuardCover({
        awayGuardAppearance: settings.appearance,
        awayGuardCustomImage: settings.customImage,
      }),
      screenLocked: () => false,
      seedScreenLocked: () => {},
      msSinceOwnerInput: () => 0,
    });
    registerAwayGuardIpc({
      read: () => settings,
      writeEnabled: (next) => { settings.enabled = next; },
      writeDelay: vi.fn(),
      writeAppearance: (next) => { settings.appearance = next; },
      writeCustomImage: (next, appearance) => {
        settings.customImage = next;
        settings.appearance = appearance;
      },
    });
    const handler = (channel: string) =>
      vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === channel)![1];
    const event = {} as Electron.IpcMainInvokeEvent;
    const choose = handler(AWAY_GUARD_CHOOSE_CUSTOM_IMAGE_CHANNEL);
    const clear = handler(AWAY_GUARD_CLEAR_CUSTOM_IMAGE_CHANNEL);
    const preview = handler(AWAY_GUARD_PREVIEW_CHANNEL);
    const getState = handler(AWAY_GUARD_GET_STATE_CHANNEL);
    const setAppearance = handler(AWAY_GUARD_SET_APPEARANCE_CHANNEL);
    await settle();
    const stored = path.join(userDataDir, 'away-guard', AWAY_GUARD_CUSTOM_IMAGE_FILE);

    const picked = await choose(event);
    expect(picked.appearance).toBe('custom');
    expect(fs.existsSync(stored)).toBe(true);

    const original = fs.readFileSync(stored);
    expect(original.length).toBeGreaterThan(30);
    const damaged = Buffer.alloc(original.length, 0xff);
    original.copy(damaged, 0, 0, 30);
    fs.writeFileSync(stored, damaged);
    await expect(sharp(damaged).raw().toBuffer()).rejects.toThrow();
    const damagedState = await getState(event);
    expect(damagedState).toMatchObject({ appearance: 'default' });
    expect(damagedState.customImageDataUrl).toBeUndefined();
    expect(await preview(event)).toEqual({ ok: true });
    await settle();
    const damagedWindows = state.windows.slice(-2);
    expect(damagedWindows).toHaveLength(2);
    for (const window of damagedWindows) {
      expect(window.page).toContain('awayGuard.status');
      expect(window.page).toContain('awayGuard.hint');
      expect(window.page).not.toContain(picked.customImageDataUrl);
    }
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await settle();

    const restored = await choose(event);
    expect(restored.appearance).toBe('custom');
    fs.rmSync(stored);
    const missing = await getState(event);
    expect(missing).toMatchObject({ appearance: 'default' });
    expect(missing.customImageDataUrl).toBeUndefined();

    const repicked = await choose(event);
    expect(repicked.appearance).toBe('custom');
    expect(fs.existsSync(stored)).toBe(true);
    const cleared = await clear(event);
    expect(cleared).toMatchObject({ appearance: 'default' });
    expect(cleared.customImageDataUrl).toBeUndefined();
    expect(fs.existsSync(stored)).toBe(false);
    expect(settings).toMatchObject({ appearance: 'default', customImage: null });

    expect(await setAppearance(event, 'black')).toMatchObject({ appearance: 'black' });
    expect(await preview(event)).toEqual({ ok: true });
    await settle();
    const blackWindows = state.windows.slice(-2);
    expect(blackWindows).toHaveLength(2);
    for (const window of blackWindows) {
      expect(window.page).toContain('<body></body>');
      expect(window.page).not.toContain('<img');
      expect(window.page).not.toContain('data:image');
    }
  } finally {
    away.quit();
    powerMonitor.removeAllListeners();
    screen.removeAllListeners();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setSharpForTest(null);
    fs.rmSync(userDataDir, { recursive: true, force: true });
    state.userDataDir = '';
  }
});

it('keeps the current appearance without persisting custom when the custom image is absent or damaged', async () => {
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'darwin' },
    getSystemVersion: { value: () => '15.0' },
    execPath: { value: '/Applications/Cindy.app/Contents/MacOS/Cindy' },
  }));
  setSharpForTest(sharp);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-away-cover-'));
  const source = path.join(userDataDir, 'source.png');
  await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 80, b: 160 } } })
    .png()
    .toFile(source);
  state.userDataDir = userDataDir;
  state.pickImage.mockResolvedValue({ canceled: false, filePaths: [source] });
  away.permission.mockResolvedValue('granted');
  const settings: {
    enabled: boolean;
    delaySeconds: 30;
    appearance: AwayGuardAppearance;
    customImage: string | null;
  } = { enabled: true, delaySeconds: 30, appearance: 'black', customImage: null };
  try {
    vi.mocked(ipcMain.handle).mockClear();
    registerAwayGuardIpc({
      read: () => settings,
      writeEnabled: (next) => { settings.enabled = next; },
      writeDelay: vi.fn(),
      writeAppearance: (next) => { settings.appearance = next; },
      writeCustomImage: (next, appearance) => {
        settings.customImage = next;
        settings.appearance = appearance;
      },
    });
    const handler = (channel: string) =>
      vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === channel)![1];
    const event = {} as Electron.IpcMainInvokeEvent;
    const setAppearance = handler(AWAY_GUARD_SET_APPEARANCE_CHANNEL);
    const choose = handler(AWAY_GUARD_CHOOSE_CUSTOM_IMAGE_CHANNEL);

    const noImage = await setAppearance(event, 'custom');
    expect(noImage).toMatchObject({ appearance: 'black' });
    expect(noImage.customImageDataUrl).toBeUndefined();
    expect(settings.appearance).toBe('black');

    const picked = await choose(event);
    expect(picked.appearance).toBe('custom');
    expect(await setAppearance(event, 'black')).toMatchObject({ appearance: 'black' });
    const stored = path.join(userDataDir, 'away-guard', AWAY_GUARD_CUSTOM_IMAGE_FILE);

    fs.rmSync(stored);
    const missing = await setAppearance(event, 'custom');
    expect(missing).toMatchObject({ appearance: 'black' });
    expect(missing.customImageDataUrl).toBeUndefined();
    expect(settings.appearance).toBe('black');

    fs.writeFileSync(stored, 'broken');
    const damaged = await setAppearance(event, 'custom');
    expect(damaged).toMatchObject({ appearance: 'black' });
    expect(damaged.customImageDataUrl).toBeUndefined();
    expect(settings.appearance).toBe('black');

    await choose(event);
    await setAppearance(event, 'black');
    const reused = await setAppearance(event, 'custom');
    expect(reused.appearance).toBe('custom');
    expect(reused.customImageDataUrl).toMatch(/^data:image\/webp;base64,/);
    expect(settings.appearance).toBe('custom');
  } finally {
    setSharpForTest(null);
    fs.rmSync(userDataDir, { recursive: true, force: true });
    state.userDataDir = '';
    vi.unstubAllGlobals();
  }
});

it('does not let an earlier custom appearance validation overwrite a later appearance change or clear', async () => {
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'darwin' },
    getSystemVersion: { value: () => '15.0' },
    execPath: { value: '/Applications/Cindy.app/Contents/MacOS/Cindy' },
  }));
  setSharpForTest(sharp);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-away-cover-'));
  const source = path.join(userDataDir, 'source.png');
  await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 80, b: 160 } } })
    .png()
    .toFile(source);
  state.userDataDir = userDataDir;
  state.pickImage.mockResolvedValue({ canceled: false, filePaths: [source] });
  away.permission.mockResolvedValue('granted');
  const settings: {
    enabled: boolean;
    delaySeconds: 30;
    appearance: AwayGuardAppearance;
    customImage: string | null;
  } = { enabled: true, delaySeconds: 30, appearance: 'black', customImage: null };
  try {
    vi.mocked(ipcMain.handle).mockClear();
    registerAwayGuardIpc({
      read: () => settings,
      writeEnabled: (next) => { settings.enabled = next; },
      writeDelay: vi.fn(),
      writeAppearance: (next) => { settings.appearance = next; },
      writeCustomImage: (next, appearance) => {
        settings.customImage = next;
        settings.appearance = appearance;
      },
    });
    const handler = (channel: string) =>
      vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === channel)![1];
    const event = {} as Electron.IpcMainInvokeEvent;
    const setAppearance = handler(AWAY_GUARD_SET_APPEARANCE_CHANNEL);
    const choose = handler(AWAY_GUARD_CHOOSE_CUSTOM_IMAGE_CHANNEL);
    const clear = handler(AWAY_GUARD_CLEAR_CUSTOM_IMAGE_CHANNEL);
    const stored = path.join(userDataDir, 'away-guard', AWAY_GUARD_CUSTOM_IMAGE_FILE);

    await choose(event);
    await setAppearance(event, 'black');

    let step = 0;
    const replaceWithUncachedWebp = async () => {
      step += 1;
      const webp = await sharp({
        create: { width: 32, height: 32, channels: 3, background: { r: step * 40, g: 80, b: 160 } },
      })
        .webp()
        .toBuffer();
      fs.writeFileSync(stored, webp);
    };

    await replaceWithUncachedWebp();
    const customBeforeDefault = setAppearance(event, 'custom');
    const defaultAfterCustom = setAppearance(event, 'default');
    const [staleCustomForDefault, latestDefault] = await Promise.all([customBeforeDefault, defaultAfterCustom]);
    expect(latestDefault).toMatchObject({ appearance: 'default' });
    expect(staleCustomForDefault).toMatchObject({ appearance: 'default' });
    expect(settings.appearance).toBe('default');

    await replaceWithUncachedWebp();
    const customBeforeBlack = setAppearance(event, 'custom');
    const blackAfterCustom = setAppearance(event, 'black');
    const [staleCustomForBlack, latestBlack] = await Promise.all([customBeforeBlack, blackAfterCustom]);
    expect(latestBlack).toMatchObject({ appearance: 'black' });
    expect(staleCustomForBlack).toMatchObject({ appearance: 'black' });
    expect(settings.appearance).toBe('black');

    await replaceWithUncachedWebp();
    const customBeforeMissing = setAppearance(event, 'custom');
    fs.rmSync(stored);
    const missingAfterCustom = setAppearance(event, 'custom');
    const [staleCustomForMissing, latestMissing] = await Promise.all([customBeforeMissing, missingAfterCustom]);
    expect(latestMissing).toMatchObject({ appearance: 'black' });
    expect(staleCustomForMissing).toMatchObject({ appearance: 'black' });
    expect(settings.appearance).toBe('black');

    await replaceWithUncachedWebp();
    const customBeforeClear = setAppearance(event, 'custom');
    const clearAfterCustom = clear(event);
    const [staleCustomForClear, cleared] = await Promise.all([customBeforeClear, clearAfterCustom]);
    expect(cleared).toMatchObject({ appearance: 'default' });
    expect(staleCustomForClear).toMatchObject({ appearance: 'default' });
    expect(settings).toMatchObject({ appearance: 'default', customImage: null });
  } finally {
    setSharpForTest(null);
    fs.rmSync(userDataDir, { recursive: true, force: true });
    state.userDataDir = '';
    vi.unstubAllGlobals();
  }
});

it('steps privacy mask drift from main process every interval, removes previous CSS keys, syncs new displays, and resets on replacePage and stop', async () => {
  usePlatform('darwin');
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.masks.set(true, () => true);
    const first = state.windows[0];
    expect(first.webContents.insertCSS).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS);
    expect(first.webContents.insertCSS).toHaveBeenCalledTimes(1);
    expect(first.webContents.insertCSS).toHaveBeenLastCalledWith(privacyScreenDriftCss(1));
    expect(first.webContents.removeInsertedCSS).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS);
    expect(first.webContents.insertCSS).toHaveBeenCalledTimes(2);
    expect(first.webContents.insertCSS).toHaveBeenLastCalledWith(privacyScreenDriftCss(2));
    expect(first.webContents.removeInsertedCSS).toHaveBeenCalledWith('css-1-1');

    state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 1280, height: 800 } });
    await f.masks.extend();
    const added = state.windows[1];
    expect(added.webContents.insertCSS).toHaveBeenCalledWith(privacyScreenDriftCss(2));

    await f.masks.replacePage(privacyScreenHtml('Awake', 'Hint'));
    first.webContents.insertCSS.mockClear();
    first.webContents.removeInsertedCSS.mockClear();
    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS);
    expect(first.webContents.insertCSS).toHaveBeenCalledTimes(1);
    expect(first.webContents.insertCSS).toHaveBeenLastCalledWith(privacyScreenDriftCss(1));
    expect(first.webContents.removeInsertedCSS).not.toHaveBeenCalled();

    f.masks.stop();
    first.webContents.insertCSS.mockClear();
    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS * 3);
    expect(first.webContents.insertCSS).not.toHaveBeenCalled();
  } finally {
    f.masks.stop();
    vi.useRealTimers();
  }
});

it('resumes drift on all displays after one mask fails to reload on wake and recovers', async () => {
  usePlatform('darwin');
  vi.useFakeTimers();
  const f = fixture();
  try {
    state.displays.push({ id: 2, bounds: { x: 1440, y: 0, width: 1280, height: 800 } });
    await f.masks.set(true, () => true);
    const [first, second] = state.windows;
    const reload = vi.spyOn(second, 'loadURL').mockRejectedValueOnce(new Error('ERR_FAILED'));

    f.masks.wake();
    second.webContents.emit('render-process-gone');
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).toHaveBeenCalledTimes(2);
    expect(second.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS);
    expect(first.webContents.insertCSS).toHaveBeenCalledExactlyOnceWith(privacyScreenDriftCss(1));
    expect(second.webContents.insertCSS).toHaveBeenCalledExactlyOnceWith(privacyScreenDriftCss(1));
  } finally {
    f.masks.stop();
    vi.useRealTimers();
  }
});

it.each([
  ['insertion', 'insertCSS', 'DRIFT_CSS_INSERT_FAILED', 'recovered-css'],
  ['removal', 'removeInsertedCSS', 'DRIFT_CSS_REMOVE_FAILED', undefined],
] as const)('logs unexpected drift %s failures once until recovery', async (operation, method, code, result) => {
  usePlatform('darwin');
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.masks.set(true, () => true);
    const window = state.windows[0];
    if (operation === 'removal') await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS);
    const unexpected = new Error('internal renderer details');
    window.webContents[method]
      .mockRejectedValueOnce(Object.assign(new Error('navigation cancelled'), { code: 'ERR_ABORTED' }))
      .mockRejectedValueOnce(unexpected)
      .mockRejectedValueOnce(unexpected)
      .mockResolvedValueOnce(result)
      .mockRejectedValueOnce(unexpected);
    logWarn.mockClear();
    logInfo.mockClear();

    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS);
    expect(logWarn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS * 2);
    const diagnostic = [`privacy mask drift CSS ${operation} failed`, { code }];
    expect(logWarn.mock.calls).toEqual([diagnostic]);

    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS);
    expect(logInfo).toHaveBeenCalledExactlyOnceWith(`privacy mask drift CSS ${operation} recovered`);

    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS);
    expect(logWarn.mock.calls).toEqual([diagnostic, diagnostic]);
    expect(f.masks.active).toBe(true);
  } finally {
    f.masks.stop();
    vi.useRealTimers();
  }
});

it.each(['reload', 'stop'] as const)('ignores drift cleanup failures after mask %s', async (action) => {
  usePlatform('darwin');
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.masks.set(true, () => true);
    const window = state.windows[0];
    let rejectCleanup!: (error: Error) => void;
    window.webContents.removeInsertedCSS.mockImplementationOnce(() => new Promise<void>((_, reject) => {
      rejectCleanup = reject;
    }));
    await vi.advanceTimersByTimeAsync(PRIVACY_SCREEN_DRIFT_INTERVAL_MS * 2);
    expect(window.webContents.removeInsertedCSS).toHaveBeenCalledExactlyOnceWith('css-1-1');
    logWarn.mockClear();
    if (action === 'reload') await f.masks.replacePage(privacyScreenHtml('Awake', 'Hint'));
    else f.masks.stop();

    rejectCleanup(new Error('old renderer details'));
    await vi.advanceTimersByTimeAsync(0);
    expect(logWarn).not.toHaveBeenCalledWith('privacy mask drift CSS removal failed', expect.anything());
  } finally {
    f.masks.stop();
    vi.useRealTimers();
  }
});

it('covers a Mac display added while initial masks load', async () => {
  usePlatform('darwin');
  const f = fixture();
  let loaded!: () => void;
  const load = vi.spyOn(BrowserWindow.prototype, 'loadURL').mockImplementationOnce(
    () => new Promise<void>((resolve) => { loaded = resolve; }),
  );
  try {
    const pending = f.masks.set(true, () => true);
    await settle();
    state.displays = [
      ...state.displays,
      { id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } },
    ];
    loaded();
    await pending;
    expect(state.windows).toHaveLength(2);
    for (const window of state.windows) {
      expect(window.isDestroyed()).toBe(false);
      expect(window.showInactive).toHaveBeenCalledOnce();
    }
    expect(f.excluded).toHaveBeenLastCalledWith([1, 2]);
    expect(f.stopped).not.toHaveBeenCalled();
    expect(f.masks.active).toBe(true);
  } finally {
    load.mockRestore();
    f.masks.stop();
  }
});

it('covers a Mac display added while initial input guarding starts', async () => {
  usePlatform('darwin');
  const f = fixture();
  let ready!: () => void;
  f.watch.mockImplementationOnce(
    () => new Promise((resolve) => { ready = () => resolve(f.monitor); }),
  );
  try {
    const pending = f.masks.set(true, () => true);
    await settle();
    state.displays = [
      ...state.displays,
      { id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } },
    ];
    ready();
    await pending;
    expect(state.windows).toHaveLength(2);
    expect(state.windows.every((window) => !window.isDestroyed())).toBe(true);
    expect(f.excluded).toHaveBeenLastCalledWith([1, 2]);
    expect(f.stopped).not.toHaveBeenCalled();
  } finally {
    f.masks.stop();
  }
});

it.each(['before-load', 'after-load'] as const)(
  'keeps the replacement Mac input guard when the first guard fails during startup mask loading (%s)',
  async (order) => {
    usePlatform('darwin');
    const stopped = vi.fn();
    const monitor1 = { confirm: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    const monitor2 = { confirm: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    let failed1!: (recoverable?: boolean) => void;
    let releaseWatch2!: () => void;
    let watchCalls = 0;
    const watch = vi.fn(async (
      _onLocal: () => void,
      onFailed: (recoverable?: boolean) => void,
      _onPointer: () => void,
    ) => {
      watchCalls++;
      if (watchCalls === 1) {
        failed1 = onFailed;
        state.displays = [
          ...state.displays,
          { id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } },
        ];
        return monitor1;
      }
      if (order === 'after-load') {
        await new Promise<void>((resolve) => { releaseWatch2 = resolve; });
      }
      return monitor2;
    });
    const masks = new PrivacyScreen(vi.fn(), stopped, async () => async () => {}, watch);
    let releaseLoad!: () => void;
    let loads = 0;
    const originalLoad = BrowserWindow.prototype.loadURL;
    const load = vi.spyOn(BrowserWindow.prototype, 'loadURL').mockImplementation(function (
      this: BrowserWindow,
      url: string,
    ) {
      loads++;
      if (loads === 2) return new Promise<void>((resolve) => { releaseLoad = resolve; });
      return originalLoad.call(this, url);
    });
    try {
      const pending = masks.set(true, () => true);
      await settle();
      expect(loads).toBe(2);
      failed1(true);
      await settle();
      releaseLoad();
      await settle();
      expect(watch).toHaveBeenCalledTimes(2);
      if (order === 'after-load') releaseWatch2();
      await pending;
      expect(masks.active).toBe(true);
      expect(monitor2.stop).not.toHaveBeenCalled();
      expect(stopped).not.toHaveBeenCalled();
      masks.stop();
      expect(monitor2.stop).toHaveBeenCalledOnce();
    } finally {
      load.mockRestore();
      masks.stop();
    }
  },
);

it('ignores local input from a discarded Mac guard while a startup mask is still loading', async () => {
  usePlatform('darwin');
  const stopped = vi.fn();
  const resume = vi.fn(async () => {});
  const suspend = vi.fn(async () => resume);
  const monitor1 = { confirm: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  const monitor2 = { confirm: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  let local1!: () => void;
  let watchCalls = 0;
  const watch = vi.fn(async (onLocal: () => void) => {
    watchCalls++;
    if (watchCalls === 1) {
      local1 = onLocal;
      state.displays = [
        ...state.displays,
        { id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } },
      ];
      return monitor1;
    }
    return monitor2;
  });
  const masks = new PrivacyScreen(vi.fn(), stopped, suspend, watch);
  let releaseLoad!: () => void;
  let loads = 0;
  const originalLoad = BrowserWindow.prototype.loadURL;
  const load = vi.spyOn(BrowserWindow.prototype, 'loadURL').mockImplementation(function (
    this: BrowserWindow,
    url: string,
  ) {
    loads++;
    if (loads === 2) return new Promise<void>((resolve) => { releaseLoad = resolve; });
    return originalLoad.call(this, url);
  });
  try {
    const pending = masks.set(true, () => true);
    await settle();
    expect(loads).toBe(2);
    local1();
    await settle();
    releaseLoad();
    await pending;
    expect(suspend).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(state.confirm).not.toHaveBeenCalled();
    expect(masks.active).toBe(true);
  } finally {
    load.mockRestore();
    masks.stop();
  }
});

it('ignores pointer wakes from a discarded Mac guard while a startup mask is still loading', async () => {
  usePlatform('darwin');
  const stopped = vi.fn();
  const monitor1 = { confirm: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  const monitor2 = { confirm: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  let pointer1!: () => void;
  let watchCalls = 0;
  const watch = vi.fn(async (
    _onLocal: () => void,
    _onFailed: (recoverable?: boolean) => void,
    onPointer: () => void,
  ) => {
    watchCalls++;
    if (watchCalls === 1) {
      pointer1 = onPointer;
      state.displays = [
        ...state.displays,
        { id: 2, bounds: { x: 1440, y: 0, width: 900, height: 1200 } },
      ];
      return monitor1;
    }
    return monitor2;
  });
  const masks = new PrivacyScreen(vi.fn(), stopped, async () => async () => {}, watch);
  let releaseLoad!: () => void;
  let loads = 0;
  const windowLoads = new Map<number, number>();
  const originalLoad = BrowserWindow.prototype.loadURL;
  const load = vi.spyOn(BrowserWindow.prototype, 'loadURL').mockImplementation(function (
    this: BrowserWindow,
    url: string,
  ) {
    loads++;
    windowLoads.set(this.id, (windowLoads.get(this.id) ?? 0) + 1);
    if (loads === 2) return new Promise<void>((resolve) => { releaseLoad = resolve; });
    return originalLoad.call(this, url);
  });
  try {
    const pending = masks.set(true, () => true);
    await settle();
    expect(loads).toBe(2);
    pointer1();
    await settle();
    releaseLoad();
    await pending;
    expect(windowLoads.get(2)).toBe(1);
    expect(masks.active).toBe(true);
  } finally {
    load.mockRestore();
    masks.stop();
  }
});

it.each(['linux', 'mac-away'] as const)(
  'reports privacy unavailable when a mask is destroyed while input guarding starts (%s)',
  async (mode) => {
    usePlatform(mode === 'linux' ? 'linux' : 'darwin');
    const monitor = { confirm: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    const watch = vi.fn(async () => {
      state.windows[0].destroy();
      return monitor;
    });
    const masks = new PrivacyScreen(
      vi.fn(),
      vi.fn(),
      async () => async () => {},
      watch,
      mode === 'mac-away' ? { nonActivating: true } : {},
    );
    const mediaSourceId = vi.spyOn(BrowserWindow.prototype, 'getMediaSourceId').mockImplementation(function (
      this: BrowserWindow,
    ) {
      if (this.isDestroyed()) throw new TypeError('Object has been destroyed');
      return `window:${this.id}:0`;
    });
    try {
      await expect(masks.set(true, () => true)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
      expect(monitor.stop).toHaveBeenCalledOnce();
      expect(masks.active).toBe(false);
    } finally {
      mediaSourceId.mockRestore();
      masks.stop();
    }
  },
);

it('keeps Windows multi-monitor masks non-click-through until input guard resumes, skips app.focus, and restores opacity on cancel', async () => {
  usePlatform('win32');
  vi.mocked(release).mockReturnValue('10.0.22631');
  try {
    state.displays = [
      { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
      { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
    ];
    let resolveConfirm!: (value: { response: number }) => void;
    state.confirm.mockImplementationOnce(
      () => new Promise<{ response: number }>((resolve) => { resolveConfirm = resolve; }),
    );
    let resolveInputResume!: () => void;
    const resumeInput = vi.fn(
      () => new Promise<void>((resolve) => { resolveInputResume = resolve; }),
    );
    let resolveMonitorResume!: () => void;
    vi.mocked(app.focus).mockClear();
    const f = fixture();
    const failed = vi.fn();
    let local = () => {};
    const monitor = {
      confirm: vi.fn(async () => {}),
      resume: vi.fn(() => new Promise<void>((resolve) => { resolveMonitorResume = resolve; })),
      stop: vi.fn(async () => {}),
      verifyCoverage: vi.fn(async () => true),
    };
    const masks = new PrivacyScreen(
      f.excluded,
      f.stopped,
      async () => resumeInput,
      async (onLocal) => {
        local = onLocal;
        return monitor;
      },
      { failed },
    );

    await masks.set(true, () => true);
    const [primary, secondary] = state.windows;
    primary.setOpacity.mockClear();
    secondary.setOpacity.mockClear();

    local();
    await settle();

    expect(monitor.confirm).toHaveBeenCalledOnce();
    expect(app.focus).not.toHaveBeenCalled();
    expect(primary.focus).toHaveBeenCalledOnce();
    expect(primary.setFocusable).toHaveBeenLastCalledWith(true);
    expect(secondary.setFocusable).not.toHaveBeenCalledWith(true);
    expect(primary.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    expect(secondary.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    expect(state.confirm).toHaveBeenCalledWith(primary, expect.any(Object));

    resolveConfirm({ response: 0 });
    await settle();

    expect(primary.setFocusable).toHaveBeenLastCalledWith(false);
    expect(resumeInput).toHaveBeenCalledOnce();
    expect(monitor.resume).not.toHaveBeenCalled();
    expect(primary.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    expect(secondary.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    expect(primary.setOpacity).not.toHaveBeenCalled();
    expect(secondary.setOpacity).not.toHaveBeenCalled();

    resolveInputResume();
    await settle();

    expect(monitor.resume).toHaveBeenCalledOnce();
    expect(primary.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    expect(secondary.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);

    resolveMonitorResume();
    await settle();

    expect(primary.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true);
    expect(secondary.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true);
    expect(primary.setOpacity).toHaveBeenCalledWith(1);
    expect(secondary.setOpacity).toHaveBeenCalledWith(1);
    expect(failed).not.toHaveBeenCalled();
    expect(f.stopped).not.toHaveBeenCalled();
    expect(masks.active).toBe(true);
    masks.stop();
  } finally {
    vi.mocked(release).mockReturnValue('24.0.0');
  }
});
