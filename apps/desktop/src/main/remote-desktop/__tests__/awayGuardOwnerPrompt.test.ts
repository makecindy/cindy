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
  panels: [] as Array<(windowId: number | null) => void>,
  resolve: (() => {}) as (value: unknown) => void,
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
    queueMicrotask(() => onAnswer('fallback'));
    return new Promise(() => {});
  },
  watchOwnerPrompt: (onAnswer: (answer: string) => void, reason: string, ...rest: unknown[]) => {
    prompt.signals.push(
      rest[0] instanceof AbortSignal ? rest[0] : (rest[1] as AbortSignal),
    );
    const callbacks = rest.filter((value) => typeof value === 'function') as Array<
      (...args: never[]) => void
    >;
    const onPanel = callbacks[0] as ((windowId: number | null) => void) | undefined;
    const onHelperClosed = callbacks[1] as ((closed: Promise<void>) => void) | undefined;
    if (onPanel) prompt.panels.push(onPanel);
    let helperClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      helperClosed = resolve;
    });
    onHelperClosed?.(closed);
    prompt.watch(onAnswer, reason);
    return new Promise<{ stop: () => Promise<void> }>((resolve) => {
      prompt.resolve = (value) => resolve(value as { stop: () => Promise<void> });
    }).then((value) => ({
      stop: async () => {
        await value.stop();
        helperClosed();
      },
    }));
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

import { powerMonitor } from 'electron';
import { ownerPromptTeardownSettled, startAwayGuard } from '../awayGuardService';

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
  prompt.panels.length = 0;
  vi.stubGlobal(
    'process',
    Object.create(process, {
      platform: { value: 'darwin' },
      getSystemVersion: { value: () => '15.0' },
    }),
  );
});
afterEach(() => {
  powerMonitor.removeAllListeners();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps the prompt armed while the cover holds the display, and cancels a still-starting Touch ID prompt when a session takes it down', async () => {
  let needsDisplay = true;
  let computerInUse = false;
  let remoteInUse = false;
  const excluded: number[][] = [];
  const sessionChanges: Array<() => void> = [];
  let transientOverlaysClosed = 0;
  startAwayGuard({
    excludedWindows: (ids: number[]) => {
      excluded.push([...ids]);
    },
    notifyFailure: () => {},
    needsDisplay: () => needsDisplay,
    enabled: () => true,
    delaySeconds: () => 30,
    screenLocked: () => false,
    computerInUse: () => computerInUse,
    onComputerInUseChange: (listener) => {
      sessionChanges.push(listener);
      return () => {};
    },
    remoteInUse: () => remoteInUse,
    closeTransientOverlays: () => {
      transientOverlaysClosed++;
    },
    seedScreenLocked: () => {},
    msSinceOwnerInput: () => Infinity,
  });
  await vi.advanceTimersByTimeAsync(30_000);
  const mask = state.windows.at(-1) as MaskLike;
  expect(mask).toBeDefined();
  expect(transientOverlaysClosed).toBe(1);
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(prompt.watch).toHaveBeenCalledOnce();
  expect(mask.level).toBe('screen-saver');
  const [signal] = prompt.signals;
  expect(signal.aborted).toBe(false);

  needsDisplay = false;
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(mask.level).toBe('screen-saver');
  expect(signal.aborted).toBe(false);

  needsDisplay = true;
  computerInUse = true;
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(prompt.watch).toHaveBeenCalledOnce();
  expect(mask.level).toBe('screen-saver');
  expect(signal.aborted).toBe(true);

  prompt.resolve({ stop: prompt.stop });
  await settle();

  computerInUse = false;
  for (const listener of sessionChanges) listener();
  await settle();
  expect(prompt.watch).toHaveBeenCalledTimes(2);
  expect(mask.level).toBe('screen-saver');
  prompt.resolve({ stop: prompt.stop });
  await settle();

  computerInUse = true;
  for (const listener of sessionChanges) listener();
  await settle();
  expect(prompt.stop).toHaveBeenCalledTimes(2);
  expect(mask.level).toBe('screen-saver');

  computerInUse = false;
  remoteInUse = true;
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(prompt.watch).toHaveBeenCalledTimes(2);
  expect(mask.level).toBe('screen-saver');

  remoteInUse = false;
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(prompt.watch).toHaveBeenCalledTimes(3);
  expect(mask.level).toBe('screen-saver');
  prompt.resolve({ stop: prompt.stop });
  await settle();

  const onPanel = prompt.panels.at(-1);
  expect(onPanel).toBeTypeOf('function');
  onPanel?.(4242);
  expect(excluded.at(-1)).toContain(4242);

  let releaseStop: (() => void) | undefined;
  prompt.stop.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        releaseStop = resolve;
      }),
  );
  remoteInUse = true;
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(prompt.stop).toHaveBeenCalledTimes(3);
  expect(mask.level).toBe('screen-saver');
  expect(excluded.at(-1)).toContain(4242);
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(excluded.at(-1)).toContain(4242);
  let barrierSettled = false;
  void ownerPromptTeardownSettled().then(() => {
    barrierSettled = true;
  });
  await settle();
  expect(barrierSettled).toBe(false);
  remoteInUse = false;
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(prompt.watch).toHaveBeenCalledTimes(4);
  prompt.panels.at(-1)?.(7777);
  expect(excluded.at(-1)).toContain(4242);
  expect(excluded.at(-1)).toContain(7777);
  releaseStop?.();
  await settle();
  expect(barrierSettled).toBe(true);
  expect(excluded.at(-1)).not.toContain(4242);
  expect(excluded.at(-1)).toContain(7777);
});
