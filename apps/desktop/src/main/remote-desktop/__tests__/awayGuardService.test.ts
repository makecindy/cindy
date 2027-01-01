import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  windows: [] as any[],
  displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } }],
  createFails: false,
  execHandlers: [] as Array<(file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>>,
  execCalls: [] as Array<{ file: string; args: string[]; options: unknown }>,
  defaultIoregStdout: '',
  configureMacMask: vi.fn((_win: unknown, _lowered: boolean) => true),
  powerSaveStart: vi.fn(() => 1),
  powerSaveStop: vi.fn(),
  lockDesktopScreen: vi.fn<() => Promise<void>>(async () => {}),
  verifyDesktopOwner: vi.fn<() => Promise<'verified' | 'cancelled' | 'failed'>>(() => new Promise(() => {})),
  readDesktopLockState: vi.fn(async () => 'unlocked' as const),
  readDesktopInputPermission: vi.fn(async () => 'granted' as const),
  helperLock: vi.fn<() => Promise<boolean>>(async () => true),
  monitorStop: vi.fn(async () => {}),
  monitorLockOnExit: vi.fn(),
  ended: (_locked: boolean, _failure?: string) => {},
  lockingBecause: (_reason: string) => {},
  quit: null as (() => void) | null,
  holdShortcutRelease: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}));

const execFileMock = vi.hoisted(() => {
  const run = async (file: string, args: string[], options: unknown) => {
    state.execCalls.push({ file, args, options });
    const next = state.execHandlers.shift();
    if (next) return next(file, args);
    if (file === '/usr/sbin/ioreg') return { stdout: state.defaultIoregStdout, stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const fn = (
    file: string,
    args: string[],
    options: unknown,
    done: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    void run(file, args, options).then(
      ({ stdout, stderr }) => done(null, stdout, stderr),
      (error) => done(error instanceof Error ? error : new Error(String(error)), '', ''),
    );
  };
  return Object.assign(fn, {
    [Symbol.for('nodejs.util.promisify.custom')]: run,
  });
});

vi.mock('node:child_process', () => ({
  execFile: execFileMock,
}));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  release: vi.fn(() => '24.0.0'),
}));
vi.mock('../../macosDesktopBlur', () => ({
  configureMacPrivacyMask: state.configureMacMask,
}));
vi.mock('../../windowsTaskbarNative', () => ({
  loadWindowsTaskbarNative: async () => ({ excludePrivacyMaskFromCapture: () => true }),
}));
vi.mock('../../i18n.desktop', () => ({ t: (key: string) => key }));
vi.mock('../../logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: state.logInfo,
    warn: state.logWarn,
    error: state.logError,
  }),
}));
vi.mock('../../lifecycle', () => ({
  onQuit: (_key: string, quit: () => void) => {
    state.quit = quit;
  },
}));
vi.mock('../../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../awayGuardShortcut', () => ({
  installAwayGuardShortcut: () => ({ sync: () => {}, stop: () => {} }),
}));
vi.mock('../awayGuardLockKeys', () => ({
  answerLockKey: vi.fn(async () => 'locked'),
  installAwayGuardLockKeys: () => ({ sync: () => {}, stop: () => {} }),
}));
vi.mock('../systemLockShortcut', () => ({
  holdSystemLockShortcut: () => state.holdShortcutRelease,
}));
vi.mock('../inputHost', () => ({
  verifyDesktopOwner: state.verifyDesktopOwner,
  lockDesktopScreen: state.lockDesktopScreen,
  readDesktopLockState: state.readDesktopLockState,
  readDesktopInputPermission: state.readDesktopInputPermission,
  requestDesktopInputPermission: async () => {},
}));
vi.mock('../privacyInput', () => ({
  watchPrivacyInput: vi.fn(),
  watchAwayGuardInput: async (
    ended: (locked: boolean, failure?: string) => void,
    lockingBecause: (reason: string) => void,
  ) => {
    state.ended = ended;
    state.lockingBecause = lockingBecause;
    return {
      confirm: async () => {},
      resume: async () => {},
      stop: state.monitorStop,
      lock: state.helperLock,
      lockOnExit: state.monitorLockOnExit,
    };
  },
}));
vi.mock('electron', () => ({
  app: { focus: vi.fn() },
  nativeTheme: { shouldUseDarkColors: false },
  powerMonitor: new EventEmitter(),
  powerSaveBlocker: {
    start: state.powerSaveStart,
    stop: state.powerSaveStop,
    isStarted: () => true,
  },
  ipcMain: { handle: vi.fn() },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
  BrowserWindow: class extends EventEmitter {
    static getFocusedWindow() {
      return null;
    }
    getNativeWindowHandle() {
      return Buffer.from([this.id]);
    }
    id = state.windows.length + 1;
    destroyed = false;
    bounds = { x: 0, y: 0, width: 1440, height: 900 };
    page = '';
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      focus: vi.fn(),
    });
    constructor() {
      super();
      if (state.createFails) throw new Error('window unavailable');
      state.windows.push(this);
    }
    setMenuBarVisibility() {}
    async loadURL(url: string) {
      this.page = decodeURIComponent(url);
    }
    setContentProtection() {}
    setIgnoreMouseEvents = vi.fn();
    setOpacity = vi.fn();
    setFocusable = vi.fn();
    setVisibleOnAllWorkspaces() {}
    setAlwaysOnTop = vi.fn();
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
      return false;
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

import { ipcMain, powerMonitor, screen } from 'electron';
import {
  coverRemoteDesktopExit,
  isAwayCoverUp,
  registerAwayGuardIpc,
  startAwayGuard,
  type AwayGuardServiceDeps,
} from '../awayGuardService';
import { AWAY_GUARD_PREVIEW_CHANNEL } from '../../../shared/awayGuard';
import { resetLocalPrivacyScreenPresenceForTests } from '../privacyScreenPresence';

const UID = 501;
const IOREG_UNLOCKED =
  `"IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionUserIDKey"=${UID},"kCGSSessionUserNameKey"="alice"})`;
const IOREG_LOCKED =
  `"IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"CGSSessionScreenLockedTime"=1797192008,"CGSSessionScreenIsLocked"=Yes,"kCGSSessionUserIDKey"=${UID}})`;

const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

const ioregCallCount = () =>
  state.execCalls.filter((call) => call.file === '/usr/sbin/ioreg').length;

function stubDarwinProcess() {
  vi.stubGlobal(
    'process',
    Object.create(process, {
      platform: { value: 'darwin' },
      getuid: { value: () => UID },
      getSystemVersion: { value: () => '15.0' },
      execPath: { value: '/Applications/Cindy.app/Contents/MacOS/Cindy' },
    }),
  );
}

function startService(overrides: Partial<AwayGuardServiceDeps> = {}) {
  const notifyFailure = vi.fn();
  const seedScreenLocked = vi.fn();
  let enabled = true;
  let appearance: 'default' | 'black' = 'default';
  let screenLocked = false;
  let msSinceOwnerInput: number | null = Infinity;
  let needsDisplay = true;

  startAwayGuard({
    excludedWindows: () => {},
    notifyFailure,
    enabled: () => enabled,
    delaySeconds: () => 30,
    cover: () => ({ appearance, customImageDataUrl: null }),
    screenLocked: () => screenLocked,
    seedScreenLocked,
    msSinceOwnerInput: () => msSinceOwnerInput,
    needsDisplay: () => needsDisplay,
    ...overrides,
  });

  return {
    notifyFailure,
    seedScreenLocked,
    setEnabled: (value: boolean) => {
      enabled = value;
    },
    setAppearance: (value: 'default' | 'black') => {
      appearance = value;
    },
    setScreenLocked: (value: boolean) => {
      screenLocked = value;
    },
    setMsSinceOwnerInput: (value: number | null) => {
      msSinceOwnerInput = value;
    },
    setNeedsDisplay: (value: boolean) => {
      needsDisplay = value;
    },
  };
}

describe('awayGuardService macOS lock fallback and lowering', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stubDarwinProcess();
    resetLocalPrivacyScreenPresenceForTests();
    screen.removeAllListeners();
    powerMonitor.removeAllListeners();
    vi.mocked(ipcMain.handle).mockClear();
    state.windows.length = 0;
    state.displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } }];
    state.createFails = false;
    state.execHandlers.length = 0;
    state.execCalls.length = 0;
    state.defaultIoregStdout = IOREG_UNLOCKED;
    state.configureMacMask.mockReset().mockReturnValue(true);
    state.powerSaveStart.mockReset().mockReturnValue(1);
    state.powerSaveStop.mockReset();
    state.lockDesktopScreen.mockReset().mockResolvedValue(undefined);
    state.verifyDesktopOwner.mockReset().mockImplementation(() => new Promise(() => {}));
    state.readDesktopLockState.mockReset().mockResolvedValue('unlocked');
    state.readDesktopInputPermission.mockReset().mockResolvedValue('granted');
    state.helperLock.mockReset().mockResolvedValue(true);
    state.monitorStop.mockReset().mockResolvedValue(undefined);
    state.monitorLockOnExit.mockReset();
    state.holdShortcutRelease.mockReset();
    state.logInfo.mockReset();
    state.logWarn.mockReset();
    state.logError.mockReset();
    state.quit = null;
  });

  afterEach(() => {
    state.quit?.();
    state.quit = null;
    powerMonitor.removeAllListeners();
    screen.removeAllListeners();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('polls ioreg while masked and immediately lowers then tears down masks when powerMonitor misses lock-screen', async () => {
    const svc = startService();
    await settle();
    expect(svc.seedScreenLocked).toHaveBeenCalledWith(false);
    expect(ioregCallCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(isAwayCoverUp()).toBe(true);
    const mask = state.windows[0];
    expect(mask).toBeDefined();
    expect(mask.destroyed).toBe(false);
    expect(state.configureMacMask).toHaveBeenLastCalledWith(mask, false);

    state.configureMacMask.mockClear();
    state.monitorStop.mockClear();
    state.powerSaveStop.mockClear();
    state.defaultIoregStdout = IOREG_LOCKED;

    await vi.advanceTimersByTimeAsync(2_000);
    await settle();

    expect(isAwayCoverUp()).toBe(false);
    expect(state.configureMacMask).toHaveBeenCalledWith(mask, true);
    expect(mask.setAlwaysOnTop).toHaveBeenLastCalledWith(true, 'pop-up-menu', 1);
    expect(state.monitorStop).toHaveBeenCalledOnce();
    expect(state.powerSaveStop).toHaveBeenCalled();
    expect(mask.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(1_500);
    await settle();
    expect(mask.destroyed).toBe(true);

    const callsAfterTeardown = ioregCallCount();
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(ioregCallCount()).toBe(callsAfterTeardown);

    await vi.advanceTimersByTimeAsync(24_000);
    await settle();
    expect(state.windows).toHaveLength(1);
    expect(svc.notifyFailure).not.toHaveBeenCalled();

    state.defaultIoregStdout = IOREG_UNLOCKED;
    await vi.advanceTimersByTimeAsync(32_000);
    await settle();
    expect(state.windows).toHaveLength(2);
    const recovered = state.windows[1];
    expect(recovered.destroyed).toBe(false);
    expect(state.configureMacMask).toHaveBeenLastCalledWith(recovered, false);
  });

  it('tears down a held lock-failed mask via ioreg when powerMonitor misses lock-screen', async () => {
    state.lockDesktopScreen.mockRejectedValue(new Error('DESKTOP_LOCK_FAILED'));
    let resolveVerify!: (result: 'verified' | 'cancelled' | 'failed') => void;
    state.verifyDesktopOwner.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveVerify = resolve;
      }),
    );

    startService();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    const mask = state.windows[0];

    state.ended(false, 'timeout');
    await settle();
    expect(mask.page).toContain('awayGuard.lockFailed.status');
    resolveVerify('cancelled');
    await settle();
    expect(state.configureMacMask).toHaveBeenLastCalledWith(mask, false);

    state.configureMacMask.mockClear();
    state.holdShortcutRelease.mockClear();
    state.defaultIoregStdout = IOREG_LOCKED;

    await vi.advanceTimersByTimeAsync(2_000);
    await settle();

    expect(state.holdShortcutRelease).toHaveBeenCalledOnce();
    expect(state.configureMacMask).toHaveBeenCalledWith(mask, true);
    expect(mask.setAlwaysOnTop).toHaveBeenLastCalledWith(true, 'pop-up-menu', 1);
    expect(mask.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(1_500);
    await settle();
    expect(mask.destroyed).toBe(true);

    const pollsAfterRelease = ioregCallCount();
    await vi.advanceTimersByTimeAsync(8_000);
    await settle();
    expect(ioregCallCount()).toBe(pollsAfterRelease);
  });

  it('immediately lowers masks on direct lock transition before LOCK_SCREEN_SETTLE_MS expires and keeps them lowered across owner-verify cancellation', async () => {
    startService();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    const first = state.windows[0];
    state.configureMacMask.mockClear();
    state.monitorStop.mockClear();

    powerMonitor.emit('lock-screen');
    expect(state.configureMacMask).toHaveBeenCalledWith(first, true);
    expect(first.setAlwaysOnTop).toHaveBeenLastCalledWith(true, 'pop-up-menu', 1);
    expect(state.monitorStop).toHaveBeenCalledOnce();
    expect(first.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(1_499);
    expect(first.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.destroyed).toBe(true);

    powerMonitor.emit('unlock-screen');
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    const second = state.windows[1];
    state.configureMacMask.mockClear();

    state.lockingBecause('key');
    expect(state.configureMacMask).toHaveBeenLastCalledWith(second, true);
    state.ended(true);
    await settle();
    expect(second.destroyed).toBe(false);
    expect(state.configureMacMask).not.toHaveBeenCalledWith(second, false);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(second.destroyed).toBe(true);

    powerMonitor.emit('unlock-screen');
    state.lockDesktopScreen.mockRejectedValueOnce(new Error('DESKTOP_LOCK_FAILED'));
    let resolveVerify!: (result: 'verified' | 'cancelled' | 'failed') => void;
    state.verifyDesktopOwner.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveVerify = resolve;
      }),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    const third = state.windows[2];
    state.ended(false, 'timeout');
    await settle();
    state.configureMacMask.mockClear();

    powerMonitor.emit('lock-screen');
    expect(state.configureMacMask).toHaveBeenLastCalledWith(third, true);
    resolveVerify('cancelled');
    await settle();
    expect(state.configureMacMask).not.toHaveBeenCalledWith(third, false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(third.destroyed).toBe(true);
  });

  it('restores shielding level if helper dies recoverably after lockingBecause without locking', async () => {
    startService();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    const mask = state.windows[0];
    state.configureMacMask.mockClear();

    state.lockingBecause('key');
    expect(state.configureMacMask).toHaveBeenLastCalledWith(mask, true);

    state.ended(false);
    await settle();
    expect(mask.destroyed).toBe(false);
    expect(state.configureMacMask).toHaveBeenLastCalledWith(mask, false);
  });

  it('immediately lowers and tears down masks when lock is detected while lockAndHideMasks is awaiting helperLock', async () => {
    let finishHelperLock!: (locked: boolean) => void;
    state.helperLock.mockImplementationOnce(
      () => new Promise((resolve) => {
        finishHelperLock = resolve;
      }),
    );

    startService();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    const mask = state.windows[0];
    state.configureMacMask.mockClear();

    state.displays = [
      { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } },
      { id: 2, bounds: { x: 1440, y: 0, width: 1440, height: 900 } },
    ];
    state.createFails = true;
    screen.emit('display-added');
    await settle();
    state.createFails = false;
    state.displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } }];
    expect(finishHelperLock).toBeDefined();
    expect(state.configureMacMask).toHaveBeenLastCalledWith(mask, true);

    state.defaultIoregStdout = IOREG_LOCKED;
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();

    await vi.advanceTimersByTimeAsync(1_500);
    expect(mask.destroyed).toBe(true);

    finishHelperLock(false);
    await settle();
    expect(state.lockDesktopScreen).not.toHaveBeenCalled();
  });

  it('keeps ioreg polling strictly bounded, non-overlapping, zero when unmasked, and ignores stale or post-quit results', async () => {
    const svc = startService();
    svc.setMsSinceOwnerInput(0);
    await settle();
    expect(ioregCallCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(20_000);
    await settle();
    expect(ioregCallCount()).toBe(1);

    let resolveHangingProbe!: (res: { stdout: string; stderr: string }) => void;
    let rejectSecondProbe!: (error: Error) => void;
    state.execHandlers.push(
      () => new Promise((resolve) => {
        resolveHangingProbe = resolve;
      }),
      () => new Promise((_resolve, reject) => {
        rejectSecondProbe = reject;
      }),
    );

    await coverRemoteDesktopExit();
    await settle();
    const first = state.windows[0];
    expect(first.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(ioregCallCount()).toBe(2);

    powerMonitor.emit('lock-screen');
    powerMonitor.emit('unlock-screen');
    await settle();
    expect(first.destroyed).toBe(true);

    await coverRemoteDesktopExit();
    await settle();
    const second = state.windows[1];
    expect(second.destroyed).toBe(false);
    state.configureMacMask.mockClear();

    resolveHangingProbe({ stdout: IOREG_LOCKED, stderr: '' });
    await settle();
    expect(second.destroyed).toBe(false);
    expect(state.configureMacMask).not.toHaveBeenCalledWith(second, true);

    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(ioregCallCount()).toBe(3);

    rejectSecondProbe(new Error('ETIMEDOUT'));
    await settle();
    expect(second.destroyed).toBe(false);

    let resolvePostQuitProbe!: (res: { stdout: string; stderr: string }) => void;
    state.execHandlers.push(
      () => new Promise((resolve) => {
        resolvePostQuitProbe = resolve;
      }),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(ioregCallCount()).toBe(4);

    state.quit?.();
    state.quit = null;
    state.configureMacMask.mockClear();

    resolvePostQuitProbe({ stdout: IOREG_LOCKED, stderr: '' });
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();

    expect(ioregCallCount()).toBe(4);
    expect(state.configureMacMask).not.toHaveBeenCalled();
  });

  it('does not clear lock state or create masks when lock-screen arrives during ioreg recovery recheck', async () => {
    const svc = startService();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(state.windows).toHaveLength(1);

    state.defaultIoregStdout = IOREG_LOCKED;
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    await vi.advanceTimersByTimeAsync(1_500);
    await settle();
    expect(state.windows[0].destroyed).toBe(true);

    let resolveRecoveryProbe!: (res: { stdout: string; stderr: string }) => void;
    state.execHandlers.push(
      () => new Promise((resolve) => {
        resolveRecoveryProbe = resolve;
      }),
    );

    const coverAttempt = coverRemoteDesktopExit().catch((error: unknown) => error);
    await settle();
    expect(resolveRecoveryProbe).toBeDefined();
    expect(state.windows).toHaveLength(1);

    powerMonitor.emit('lock-screen');
    resolveRecoveryProbe({ stdout: IOREG_UNLOCKED, stderr: '' });
    await settle();
    await coverAttempt;

    expect(state.windows).toHaveLength(1);
    expect(isAwayCoverUp()).toBe(false);
    expect(svc.notifyFailure).not.toHaveBeenCalled();

    state.defaultIoregStdout = IOREG_UNLOCKED;
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(state.windows).toHaveLength(1);

    powerMonitor.emit('unlock-screen');
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(state.windows).toHaveLength(2);
    expect(state.windows[1].destroyed).toBe(false);
    expect(isAwayCoverUp()).toBe(true);
  });

  it('aborts timer-driven ioreg recovery when lock-screen arrives mid-probe without spawning duplicate probes', async () => {
    const svc = startService();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(state.windows).toHaveLength(1);

    state.defaultIoregStdout = IOREG_LOCKED;
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    await vi.advanceTimersByTimeAsync(1_500);
    await settle();
    expect(state.windows[0].destroyed).toBe(true);

    const callsBeforeRecovery = ioregCallCount();
    let resolveRecoveryProbe!: (res: { stdout: string; stderr: string }) => void;
    state.defaultIoregStdout = IOREG_UNLOCKED;
    state.execHandlers.push(
      () => new Promise((resolve) => {
        resolveRecoveryProbe = resolve;
      }),
    );

    await vi.advanceTimersByTimeAsync(28_500);
    await settle();
    expect(ioregCallCount()).toBe(callsBeforeRecovery + 1);
    expect(resolveRecoveryProbe).toBeDefined();
    expect(state.windows).toHaveLength(1);

    powerMonitor.emit('lock-screen');
    resolveRecoveryProbe({ stdout: IOREG_UNLOCKED, stderr: '' });
    await settle();

    expect(state.windows).toHaveLength(1);
    expect(isAwayCoverUp()).toBe(false);
    expect(svc.notifyFailure).not.toHaveBeenCalled();
  });

  it('ignores a stale locked ioreg recovery result when unlock-screen arrives mid-probe', async () => {
    startService();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(state.windows).toHaveLength(1);

    state.defaultIoregStdout = IOREG_LOCKED;
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    await vi.advanceTimersByTimeAsync(1_500);
    await settle();
    expect(state.windows[0].destroyed).toBe(true);

    let resolveRecoveryProbe!: (res: { stdout: string; stderr: string }) => void;
    state.execHandlers.push(
      () => new Promise((resolve) => {
        resolveRecoveryProbe = resolve;
      }),
    );

    const coverAttempt = coverRemoteDesktopExit();
    await settle();
    expect(resolveRecoveryProbe).toBeDefined();

    powerMonitor.emit('unlock-screen');
    resolveRecoveryProbe({ stdout: IOREG_LOCKED, stderr: '' });
    await settle();
    await coverAttempt;

    expect(state.windows).toHaveLength(2);
    expect(state.windows[1].destroyed).toBe(false);
    expect(isAwayCoverUp()).toBe(true);
  });

  it('invalidates pending ioreg probes when a preview cover ends before a replacement cover enters show()', async () => {
    const svc = startService();
    svc.setMsSinceOwnerInput(0);
    let enabled = true;
    registerAwayGuardIpc({
      read: () => ({ enabled, delaySeconds: 30, appearance: 'default' }),
      writeEnabled: (next) => {
        enabled = next;
      },
      writeDelay: vi.fn(),
      writeAppearance: vi.fn(),
      writeCustomImage: vi.fn(),
    });
    const preview = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([channel]) => channel === AWAY_GUARD_PREVIEW_CHANNEL)![1];
    await settle();

    let resolveStaleProbe!: (res: { stdout: string; stderr: string }) => void;
    state.execHandlers.push(
      () => new Promise((resolve) => {
        resolveStaleProbe = resolve;
      }),
    );

    expect(await preview({} as Electron.IpcMainInvokeEvent)).toEqual({ ok: true });
    await settle();
    expect(isAwayCoverUp()).toBe(true);
    const previewMask = state.windows[0];
    expect(previewMask.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(resolveStaleProbe).toBeDefined();

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await settle();
    expect(previewMask.destroyed).toBe(true);
    expect(isAwayCoverUp()).toBe(false);

    state.defaultIoregStdout = IOREG_UNLOCKED;
    state.configureMacMask.mockClear();
    resolveStaleProbe({ stdout: IOREG_LOCKED, stderr: '' });
    await Promise.resolve();
    await Promise.resolve();
    const replacement = coverRemoteDesktopExit();
    await settle();
    await expect(replacement).resolves.toBeUndefined();

    expect(isAwayCoverUp()).toBe(true);
    expect(state.windows).toHaveLength(2);
    const replacementMask = state.windows[1];
    expect(replacementMask.destroyed).toBe(false);
    expect(state.configureMacMask).toHaveBeenLastCalledWith(replacementMask, false);

    state.configureMacMask.mockClear();
    state.defaultIoregStdout = IOREG_LOCKED;
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(isAwayCoverUp()).toBe(false);
    expect(state.configureMacMask).toHaveBeenCalledWith(replacementMask, true);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(replacementMask.destroyed).toBe(true);
  });

  it('invalidates pending ioreg probes when owner verification ends a held lock-failed cover', async () => {
    state.lockDesktopScreen.mockRejectedValue(new Error('DESKTOP_LOCK_FAILED'));
    let resolveVerify!: (result: 'verified' | 'cancelled' | 'failed') => void;
    state.verifyDesktopOwner.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveVerify = resolve;
      }),
    );

    const svc = startService();
    svc.setMsSinceOwnerInput(0);
    await settle();

    await coverRemoteDesktopExit();
    await settle();
    const heldMask = state.windows[0];

    state.ended(false, 'timeout');
    await settle();
    expect(heldMask.page).toContain('awayGuard.lockFailed.status');

    let resolveStaleProbe!: (res: { stdout: string; stderr: string }) => void;
    state.execHandlers.push(
      () => new Promise((resolve) => {
        resolveStaleProbe = resolve;
      }),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(resolveStaleProbe).toBeDefined();

    resolveVerify('verified');
    await settle();
    expect(heldMask.destroyed).toBe(true);
    expect(isAwayCoverUp()).toBe(false);

    state.defaultIoregStdout = IOREG_UNLOCKED;
    resolveStaleProbe({ stdout: IOREG_LOCKED, stderr: '' });
    await Promise.resolve();
    await Promise.resolve();
    const replacement = coverRemoteDesktopExit();
    await settle();
    await expect(replacement).resolves.toBeUndefined();

    expect(isAwayCoverUp()).toBe(true);
    expect(state.windows).toHaveLength(2);
    expect(state.windows[1].destroyed).toBe(false);
  });

  it('does not create an orphaned mask when lock-screen cancels a queued cover before showMasks starts', async () => {
    const svc = startService();
    svc.setMsSinceOwnerInput(0);
    await settle();

    const cover = coverRemoteDesktopExit().catch((error: unknown) => error);
    powerMonitor.emit('lock-screen');
    await settle();
    await cover;

    expect(state.windows).toHaveLength(0);
    expect(isAwayCoverUp()).toBe(false);
  });

  it('never spawns ioreg on non-macOS platforms', async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    startService();
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(ioregCallCount()).toBe(0);

    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    startService();
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(ioregCallCount()).toBe(0);
  });
});
