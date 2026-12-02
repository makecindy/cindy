/**
 * 测试价值
 * - 生产入口与可观察结果：startAwayGuard 在遮罩期间先尝试自带助手（`--owner-prompt-app`），
 *   助手先报到 `ready owner-prompt`、随后才回报 `fallback`（这台 macOS 不接受内嵌控件）时，
 *   守卫改挂系统自带验证框；观察这第二次启动是否仍被当成「进行中的启动」。
 * - 规则依据：docs/product-rules/privacy-screen.md「远程控制 / Computer Use」——验证框不得进入
 *   Computer Use 的取帧或遥控端画面；会话开始时必须能立刻取消还在启动中的验证框。
 * - 现有覆盖缺口：awayGuardOwnerPrompt.test.ts 的假助手在 fallback 之前从不结束第一次启动
 *   （promise 永不 resolve），所以没有覆盖真实顺序：`ready` 让第一次启动收尾、再发 `fallback`。
 * - 最小失败输入：遮罩盖着、自带助手已 `ready` 后回报 `fallback`、系统验证框仍在解析二进制时
 *   打开 Computer Use。
 * - tier：unit，假 Electron / 假助手，无原生进程。
 *
 * 单独成文件的原因：awayGuardService 是模块级单例（`if (controller || hostPolicy) return`），
 * 一个模块注册表只有一次守卫生命周期；不能在同一文件里再起一个，也不在 beforeEach 里 resetModules。
 */
import { EventEmitter } from 'node:events';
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
// The real order: the bundled helper reports `ready owner-prompt` first (this promise
// resolves) and only a later stdout line says this macOS refuses an embedded control.
vi.mock('../ownerPrompt', () => ({
  watchEmbeddedOwnerPrompt: (onAnswer: (answer: string) => void) => {
    prompt.embedded();
    setTimeout(() => onAnswer('fallback'), 0);
    return Promise.resolve({ stop: prompt.stop });
  },
  // The system sheet is still resolving its binary: it never comes up by itself.
  watchOwnerPrompt: (_onAnswer: (answer: string) => void, _reason: string, ...rest: unknown[]) => {
    prompt.watch();
    prompt.signals.push(
      rest.find((value) => value instanceof AbortSignal) as AbortSignal,
    );
    return new Promise(() => {});
  },
}));
vi.mock('electron', () => ({
  app: { focus: vi.fn() },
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
  // Keep process methods: vitest reports errors through process.listeners.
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
  // The covered tick tries the bundled helper first; its `ready`, then `fallback`, make the
  // guard start the system sheet.
  await vi.advanceTimersByTimeAsync(2_000);
  // The fallback line arrives in a later tick than `ready owner-prompt`.
  await vi.advanceTimersByTimeAsync(1);
  await settle();
  expect(prompt.embedded).toHaveBeenCalledOnce();
  expect(prompt.watch).toHaveBeenCalledOnce();
  const sheetSignal = prompt.signals.at(-1)!;
  expect(sheetSignal.aborted).toBe(false);

  // The Agent takes the desktop while that sheet is still resolving its helper: the retry
  // is a start in flight, so taking the prompt down must cancel it at once — a sheet that
  // appears later would sit in the first Computer Use frame.
  computerInUse = true;
  for (const listener of sessionChanges) listener();
  await settle();
  expect(sheetSignal.aborted).toBe(true);
});
