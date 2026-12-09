import { EventEmitter } from 'node:events';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

interface MaskLike {
  level: string;
  [key: string]: unknown;
}
const state = vi.hoisted(() => ({
  windows: [] as unknown[],
  displays: [] as Array<{ id: number; bounds: Record<string, number> }>,
}));
const prompt = vi.hoisted(() => ({
  embedded: vi.fn(),
  watch: vi.fn(),
  stop: vi.fn(async () => {}),
  signals: [] as AbortSignal[],
}));

vi.mock('../../i18n.desktop', () => ({ t: (key: string) => key }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../lifecycle', () => ({ onQuit: () => {} }));
vi.mock('node:child_process', () => ({
  execFile: (
    _file: string,
    _args: string[],
    _options: unknown,
    done: (error: null, stdout: string, stderr: string) => void,
  ) => done(null, '', ''),
}));
vi.mock('../inputHost', () => ({
  lockDesktopScreen: vi.fn(async () => {}),
  verifyDesktopOwner: () => new Promise(() => {}),
  readDesktopLockState: async () => 'unlocked',
  readDesktopInputPermission: async () => 'granted',
  requestDesktopInputPermission: async () => 'granted',
  resolveDesktopInputBinary: async () => '/helper',
  readDesktopBiometry: async () => 'touchid',
}));
vi.mock('../privacyInput', () => ({
  watchPrivacyInput: vi.fn(),
  watchAwayGuardInput: async () => ({
    stop: async () => {},
    lock: async () => true,
    lockOnExit: () => {},
  }),
}));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  release: () => '24.0.0',
}));
vi.mock('../awayGuardShortcut', () => ({ installAwayGuardShortcut: () => () => {} }));
vi.mock('../ownerPrompt', () => ({
  watchEmbeddedOwnerPrompt: (onAnswer: (answer: string) => void) => {
    prompt.embedded();
    setTimeout(() => onAnswer('fallback'), 0);
    return Promise.resolve({ stop: prompt.stop });
  },
  watchOwnerPrompt: (_onAnswer: (answer: string) => void, _reason: string, ...rest: unknown[]) => {
    prompt.watch();
    prompt.signals.push(
      rest.find((value) => value instanceof AbortSignal) as AbortSignal,
    );
    return new Promise(() => {});
  },
}));
vi.mock('electron', () => ({
  app: { focus: vi.fn(), getPath: () => os.tmpdir() },
  powerMonitor: new EventEmitter(),
  powerSaveBlocker: { start: () => 1, stop: vi.fn() },
  ipcMain: { handle: vi.fn() },
  dialog: { showMessageBox: vi.fn() },
  BrowserWindow: class extends EventEmitter {
    static getFocusedWindow() {
      return null;
    }
    id = state.windows.length + 1;
    destroyed = false;
    level = '';
    bounds = { x: 0, y: 0, width: 1440, height: 900 };
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      focus: vi.fn(),
    });
    constructor(public options: Record<string, unknown>) {
      super();
      state.windows.push(this);
    }
    setMenuBarVisibility() {}
    async loadURL() {}
    setContentProtection() {}
    setIgnoreMouseEvents() {}
    setFocusable() {}
    setVisibleOnAllWorkspaces() {}
    setAlwaysOnTop(_flag: boolean, level: string) {
      this.level = level;
    }
    getMediaSourceId() {
      return `window:${this.id}:0`;
    }
    getNativeWindowHandle() {
      return Buffer.alloc(8);
    }
    getBounds() {
      return this.bounds;
    }
    setBounds(bounds: typeof this.bounds) {
      this.bounds = bounds;
    }
    showInactive() {}
    focus() {}
    isVisible() {
      return false;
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
  globalShortcut: { register: () => true, unregister: vi.fn() },
  session: {
    fromPartition: () => ({
      setPermissionCheckHandler() {},
      setPermissionRequestHandler() {},
      webRequest: { onBeforeRequest() {} },
    }),
  },
}));

import { startAwayGuard } from '../awayGuardService';

const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  state.windows.length = 0;
  state.displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } }];
  prompt.watch.mockReset();
  prompt.embedded.mockReset();
  prompt.stop.mockClear();
  prompt.signals.length = 0;
  vi.stubGlobal(
    'process',
    Object.create(process, {
      platform: { value: 'darwin' },
      getSystemVersion: { value: () => '15.0' },
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps a fallback system sheet cancellable while it resolves its helper', async () => {
  let computerInUse = false;
  const sessionChanges: Array<() => void> = [];
  startAwayGuard({
    excludedWindows: () => {},
    notifyFailure: () => {},
    needsDisplay: () => true,
    enabled: () => true,
    delaySeconds: () => 30,
    screenLocked: () => false,
    computerInUse: () => computerInUse,
    onComputerInUseChange: (listener) => {
      sessionChanges.push(listener);
      return () => {};
    },
    remoteInUse: () => false,
    closeTransientOverlays: () => {},
    seedScreenLocked: () => {},
    msSinceOwnerInput: () => Infinity,
  });
  await vi.advanceTimersByTimeAsync(30_000);
  const mask = state.windows.at(-1) as MaskLike;
  expect(mask).toBeDefined();
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.advanceTimersByTimeAsync(1);
  await settle();
  expect(prompt.embedded).toHaveBeenCalledOnce();
  expect(prompt.watch).toHaveBeenCalledOnce();
  const sheetSignal = prompt.signals.at(-1)!;
  expect(sheetSignal.aborted).toBe(false);

  computerInUse = true;
  for (const listener of sessionChanges) listener();
  await settle();
  expect(sheetSignal.aborted).toBe(true);
});
