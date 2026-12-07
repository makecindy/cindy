/** trustedAppRenderer.test — 高权限 IPC 只接受 Cindy 自有顶层页面。 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

const electronMocks = vi.hoisted(() => ({
  fromWebContents: vi.fn(),
  logWarn: vi.fn(),
  logDebug: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: electronMocks.fromWebContents },
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    warn: electronMocks.logWarn,
    debug: electronMocks.logDebug,
    info: vi.fn(),
    error: vi.fn(),
  }),
}));

import { markAppContentWindow } from '../../windowFocusClassifier';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEventForLocation,
  isTrustedAppRendererEventForLocation,
  isTrustedAppRendererUrl,
  isTrustedAppRendererWindowForLocation,
  isTrustedCindyRendererWindowForLocation,
  isTrustedTopLevelCindyRendererEventForLocation,
  resetTrustedAppRendererIpcOnLogThrottleForTest,
} from '../trustedAppRenderer';

const packagedRendererFile = path.resolve('/Applications/Cindy/resources/app/renderer/index.html');
const packagedOptions = { devServerUrl: null, packagedRendererFile };

function fakeEvent(url: string, options: { child?: boolean } = {}) {
  const mainFrame = { url, parent: null };
  const senderFrame = options.child ? { url, parent: mainFrame } : mainFrame;
  const sender = { mainFrame };
  return { sender, senderFrame } as never;
}

describe('trustedAppRenderer · URL', () => {
  it('正式包只接受精确的 renderer index 文件，可带 query/hash', () => {
    const url = new URL(pathToFileURL(packagedRendererFile));
    url.searchParams.set('secondaryWindow', '1');
    url.hash = '/cc-agent/boot';
    expect(isTrustedAppRendererUrl(url.toString(), packagedOptions)).toBe(true);
    expect(isTrustedAppRendererUrl('file:///etc/passwd', packagedOptions)).toBe(false);
    expect(isTrustedAppRendererUrl('https://attacker.example/index.html', packagedOptions)).toBe(
      false,
    );
  });

  it('开发模式只接受配置的 Vite 同源页面', () => {
    const options = {
      devServerUrl: 'http://127.0.0.1:5173/',
      packagedRendererFile,
    };
    expect(isTrustedAppRendererUrl('http://127.0.0.1:5173/#/plugins', options)).toBe(true);
    expect(isTrustedAppRendererUrl('http://127.0.0.1:5174/#/plugins', options)).toBe(false);
    expect(isTrustedAppRendererUrl('https://127.0.0.1:5173/#/plugins', options)).toBe(false);
  });
});

describe('trustedAppRenderer · sender frame', () => {
  it('URL-only 顶层判据接受同源 utility renderer，但仍拒绝子 frame 与外部地址', () => {
    electronMocks.fromWebContents.mockReturnValue({ isDestroyed: () => false });
    const utilityEvent = fakeEvent(pathToFileURL(packagedRendererFile).toString());

    expect(
      isTrustedTopLevelCindyRendererEventForLocation(utilityEvent, packagedOptions),
    ).toBe(true);
    expect(isTrustedAppRendererEventForLocation(utilityEvent, packagedOptions)).toBe(false);
    expect(
      isTrustedTopLevelCindyRendererEventForLocation(
        fakeEvent(pathToFileURL(packagedRendererFile).toString(), { child: true }),
        packagedOptions,
      ),
    ).toBe(false);
    expect(
      isTrustedTopLevelCindyRendererEventForLocation(
        fakeEvent('https://attacker.example/'),
        packagedOptions,
      ),
    ).toBe(false);
  });

  it('登记过的 Cindy 窗口顶层 frame 才通过', () => {
    const win = { isDestroyed: () => false };
    markAppContentWindow(win as never);
    electronMocks.fromWebContents.mockReturnValue(win);
    const event = fakeEvent(pathToFileURL(packagedRendererFile).toString());

    expect(isTrustedAppRendererEventForLocation(event, packagedOptions)).toBe(true);
    expect(
      isTrustedAppRendererEventForLocation(
        fakeEvent(pathToFileURL(packagedRendererFile).toString(), { child: true }),
        packagedOptions,
      ),
    ).toBe(false);
  });

  it('未登记窗口或已经导航到外部地址时拒绝', () => {
    electronMocks.fromWebContents.mockReturnValue({ isDestroyed: () => false });
    expect(
      isTrustedAppRendererEventForLocation(
        fakeEvent(pathToFileURL(packagedRendererFile).toString()),
        packagedOptions,
      ),
    ).toBe(false);

    const win = { isDestroyed: () => false };
    markAppContentWindow(win as never);
    electronMocks.fromWebContents.mockReturnValue(win);
    expect(
      isTrustedAppRendererEventForLocation(fakeEvent('https://attacker.example/'), packagedOptions),
    ).toBe(false);
  });
});

/**
 * 出站推送(webContents.send)与入站 IPC 是同一道授权边界。载荷带用户私密内容时
 * (如插件未读摘要:工单标题、邮件主题),拿 getAllWindows() 无条件广播就是把它
 * 发给所有窗口,包括已经导航到别处的那些。
 */
describe('trustedAppRenderer · 窗口级判据(出站推送用)', () => {
  const fakeWindow = (url: string) =>
    ({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, mainFrame: { url } },
    }) as never;

  it('URL-only 判据允许 Cindy utility 窗口，但不把它视为 app-content', () => {
    const utility = fakeWindow(pathToFileURL(packagedRendererFile).toString());
    expect(isTrustedCindyRendererWindowForLocation(utility, packagedOptions)).toBe(true);
    expect(isTrustedAppRendererWindowForLocation(utility, packagedOptions)).toBe(false);
  });

  it('登记过且停在 renderer 页的窗口才可收推送', () => {
    const win = fakeWindow(pathToFileURL(packagedRendererFile).toString());
    markAppContentWindow(win);
    expect(isTrustedAppRendererWindowForLocation(win, packagedOptions)).toBe(true);
  });

  it('已导航到别处的窗口不可收 —— 这正是内容泄漏面', () => {
    const win = fakeWindow('https://attacker.example/index.html');
    markAppContentWindow(win);
    expect(isTrustedAppRendererWindowForLocation(win, packagedOptions)).toBe(false);
  });

  it('未登记的窗口、已销毁的窗口、null 一律不可收', () => {
    const unregistered = fakeWindow(pathToFileURL(packagedRendererFile).toString());
    expect(isTrustedAppRendererWindowForLocation(unregistered, packagedOptions)).toBe(false);

    const destroyed = {
      isDestroyed: () => true,
      webContents: {
        isDestroyed: () => false,
        mainFrame: { url: pathToFileURL(packagedRendererFile).toString() },
      },
    } as never;
    markAppContentWindow(destroyed);
    expect(isTrustedAppRendererWindowForLocation(destroyed, packagedOptions)).toBe(false);

    expect(isTrustedAppRendererWindowForLocation(null, packagedOptions)).toBe(false);
    expect(isTrustedAppRendererWindowForLocation(undefined, packagedOptions)).toBe(false);
  });

  // NZWG-9FC9：renderer 被系统 kill 后窗口与 WebContents 都还没销毁，读取 mainFrame
  // 抛错；聚焦触发的权限广播把它变成主进程 uncaughtException。
  it('renderer 已退出、读取 frame 抛错时判为不可信，不向外抛', () => {
    const disposed = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        get mainFrame(): never {
          throw new Error('Render frame was disposed before WebFrameMain could be accessed');
        },
      },
    } as never;
    markAppContentWindow(disposed);
    expect(isTrustedCindyRendererWindowForLocation(disposed, packagedOptions)).toBe(false);
    expect(isTrustedAppRendererWindowForLocation(disposed, packagedOptions)).toBe(false);

    const disposedEvent = {
      get senderFrame(): never {
        throw new Error('Render frame was disposed before WebFrameMain could be accessed');
      },
      sender: {},
    } as never;
    expect(
      isTrustedTopLevelCindyRendererEventForLocation(disposedEvent, packagedOptions),
    ).toBe(false);
  });
});

/*
 * 测试价值
 * - 生产入口与可观察结果：guardTrustedAppRendererIpcOnEventForLocation 与 assertTrustedAppRendererEvent；
 *   验证 ipcMain.on 路径在非可信来源和窗口销毁/forceQuit 竞态下返回 false 且不抛出 uncaughtException，
 *   日志按 channel 节流且区分销毁期(debug)与存活非可信源(warn)，同时 ipcMain.handle 的断言仍抛 PERMISSION_DENIED。
 * - Bug／规则依据：生产跨三端 FATAL uncaughtException（GLOBAL-3K6S-Y9MR、CN-82N8-MHME、CN-BJP4-3VAV、CN-5C2Q-K2ZC）；
 *   docs/dev-rules/electron-security-and-process-boundaries.md §5。
 * - 现有覆盖缺口：既有测试仅覆盖 isTrusted* 布尔判据，未覆盖 ipcMain.on 非抛错守卫、销毁期竞态、节流防风暴与 handle 差异。
 * - 最小失败输入：已销毁主窗/已释放 senderFrame 或外部页面事件触发 guardTrustedAppRendererIpcOnEventForLocation。
 * - tier：unit（纯内存 fake，无外部资源）。
 */
describe('trustedAppRenderer · ipcMain.on 非抛错来源闸', () => {
  afterEach(() => {
    vi.useRealTimers();
    electronMocks.logWarn.mockReset();
    electronMocks.logDebug.mockReset();
    electronMocks.fromWebContents.mockReset();
    resetTrustedAppRendererIpcOnLogThrottleForTest();
  });

  it('已登记主页面顶层 frame 正常放行且不打告警日志', () => {
    const win = { isDestroyed: () => false };
    markAppContentWindow(win as never);
    electronMocks.fromWebContents.mockReturnValue(win);
    const event = fakeEvent(pathToFileURL(packagedRendererFile).toString());

    expect(
      guardTrustedAppRendererIpcOnEventForLocation(event, 'theme:apply-vibrancy', packagedOptions),
    ).toBe(true);
    expect(electronMocks.logWarn).not.toHaveBeenCalled();
    expect(electronMocks.logDebug).not.toHaveBeenCalled();
  });

  it('非可信存活渲染进程（外部页/子 frame/未登记窗/webview guest）安全返回 false 并按通道节流记 warn', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));

    // 未登记窗口或 webview guest（fromWebContents 返回 null）
    electronMocks.fromWebContents.mockReturnValue(null);
    const guestEvent = fakeEvent('https://attacker.example/');

    expect(
      guardTrustedAppRendererIpcOnEventForLocation(guestEvent, 'update-relaunch', packagedOptions),
    ).toBe(false);
    expect(
      guardTrustedAppRendererIpcOnEventForLocation(guestEvent, 'update-relaunch', packagedOptions),
    ).toBe(false);
    expect(electronMocks.logWarn).toHaveBeenCalledTimes(1);
    expect(electronMocks.logWarn).toHaveBeenCalledWith(
      'Blocked ipcMain.on event from untrusted renderer',
      { channel: 'update-relaunch' },
    );
    expect(electronMocks.logDebug).not.toHaveBeenCalled();

    // 超过 30 秒节流窗口后可再次记录
    vi.advanceTimersByTime(30_000);
    expect(
      guardTrustedAppRendererIpcOnEventForLocation(guestEvent, 'update-relaunch', packagedOptions),
    ).toBe(false);
    expect(electronMocks.logWarn).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      '主窗口已销毁（forceQuit 竞态）',
      () => {
        const win = { isDestroyed: () => true };
        markAppContentWindow(win as never);
        electronMocks.fromWebContents.mockReturnValue(win);
        return fakeEvent(pathToFileURL(packagedRendererFile).toString());
      },
    ],
    [
      'sender WebContents 已销毁',
      () => {
        const win = { isDestroyed: () => false };
        markAppContentWindow(win as never);
        electronMocks.fromWebContents.mockReturnValue(win);
        const mainFrame = { url: pathToFileURL(packagedRendererFile).toString(), parent: null };
        return { sender: { mainFrame, isDestroyed: () => true }, senderFrame: mainFrame } as never;
      },
    ],
    [
      'senderFrame 为 null（帧已释放）',
      () => {
        electronMocks.fromWebContents.mockReturnValue(null);
        return { sender: { mainFrame: null, isDestroyed: () => false }, senderFrame: null } as never;
      },
    ],
    [
      'senderFrame getter 抛 Render frame was disposed',
      () => {
        electronMocks.fromWebContents.mockReturnValue(null);
        return {
          sender: { isDestroyed: () => false },
          get senderFrame(): never {
            throw new Error('Render frame was disposed before WebFrameMain could be accessed');
          },
        } as never;
      },
    ],
    [
      'BrowserWindow.fromWebContents 在销毁期抛错',
      () => {
        electronMocks.fromWebContents.mockImplementation(() => {
          throw new Error('Object has been destroyed');
        });
        return fakeEvent(pathToFileURL(packagedRendererFile).toString());
      },
    ],
  ])('关窗/销毁竞态（%s）下返回 false、不抛异常、仅节流记 debug 不记 warn', (_label, makeEvent) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));

    const event = makeEvent();
    expect(
      guardTrustedAppRendererIpcOnEventForLocation(event, 'ghosts:session-focused', packagedOptions),
    ).toBe(false);
    expect(
      guardTrustedAppRendererIpcOnEventForLocation(event, 'ghosts:session-focused', packagedOptions),
    ).toBe(false);
    expect(electronMocks.logWarn).not.toHaveBeenCalled();
    expect(electronMocks.logDebug).toHaveBeenCalledTimes(1);
    expect(electronMocks.logDebug).toHaveBeenCalledWith(
      'Dropped ipcMain.on event from destroyed/disposed renderer',
      { channel: 'ghosts:session-focused' },
    );
  });

  it('ipcMain.handle 路径使用的 assertTrustedAppRendererEvent 仍抛出 PERMISSION_DENIED', () => {
    (globalThis as Record<string, unknown>).MAIN_WINDOW_VITE_DEV_SERVER_URL = '';
    (globalThis as Record<string, unknown>).MAIN_WINDOW_VITE_NAME = 'main_window';
    electronMocks.fromWebContents.mockReturnValue(null);
    const untrusted = fakeEvent('https://attacker.example/');

    expect(() => assertTrustedAppRendererEvent(untrusted)).toThrow('[PERMISSION_DENIED]');
  });
});
