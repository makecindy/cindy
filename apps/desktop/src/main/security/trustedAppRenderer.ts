/**
 * trustedAppRenderer — Cindy 自有顶层 Renderer 的 IPC 来源闸。
 *
 * Renderer / WebView / Ghost 都是不可信输入。需要文件、安装或进程权限的 IPC
 * 只能由 Cindy 自己创建并登记过的应用窗口顶层页面调用；子 frame、WebView、
 * Ghost 页面和导航到其它地址的窗口一律失败关闭。
 */

import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';

import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isAppContentWindow } from '../windowFocusClassifier.js';

const log = createLogger('trustedAppRenderer');
const IPC_ON_REJECT_LOG_INTERVAL_MS = 30_000;
const IPC_ON_REJECT_LOG_MAX_KEYS = 64;
const ipcOnRejectLastLogAt = new Map<string, number>();

interface TrustedRendererUrlOptions {
  devServerUrl: string | null;
  packagedRendererFile: string;
}

type MainIpcEvent = IpcMainEvent | IpcMainInvokeEvent;

/** 纯 URL 判定，导出用于锁住 dev / packaged 两条允许路径。 */
export function isTrustedAppRendererUrl(
  rawUrl: string,
  options: TrustedRendererUrlOptions,
): boolean {
  try {
    const actual = new URL(rawUrl);
    if (options.devServerUrl) {
      const expected = new URL(options.devServerUrl);
      if (!['http:', 'https:'].includes(expected.protocol)) return false;
      return actual.origin === expected.origin;
    }
    if (actual.protocol !== 'file:') return false;
    return path.resolve(fileURLToPath(actual)) === path.resolve(options.packagedRendererFile);
  } catch {
    return false;
  }
}

function currentRendererUrlOptions(): TrustedRendererUrlOptions {
  return {
    devServerUrl: MAIN_WINDOW_VITE_DEV_SERVER_URL || null,
    packagedRendererFile: path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
  };
}

/**
 * 判断 IPC 是否来自 Cindy 登记过的应用窗口顶层页面。
 * 身份只取 Electron 持有的 sender / senderFrame，不接受 Renderer 自报字段。
 */
export function isTrustedAppRendererEvent(event: MainIpcEvent): boolean {
  return isTrustedAppRendererEventForLocation(event, currentRendererUrlOptions());
}

/**
 * 判断 IPC 是否来自 Cindy 自有 renderer 地址的顶层页面。
 *
 * 该判据不要求窗口登记为 app-content，只能与具体能力的 Main 侧窗口登记表组合使用。
 * 禁止单独用于文件、进程、凭证、持久化写入或其它特权能力。
 */
export function isTrustedTopLevelCindyRendererEvent(event: MainIpcEvent): boolean {
  return isTrustedTopLevelCindyRendererEventForLocation(event, currentRendererUrlOptions());
}

/** 与生产判定相同，但允许测试显式传入 renderer 地址。 */
export function isTrustedTopLevelCindyRendererEventForLocation(
  event: MainIpcEvent,
  options: TrustedRendererUrlOptions,
): boolean {
  try {
    const sender = event.sender;
    if (!sender || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())) return false;
    const frame = event.senderFrame;
    if (!frame || frame !== sender.mainFrame || frame.parent !== null) return false;
    return isTrustedAppRendererUrl(frame.url, options);
  } catch {
    // Renderer 已退出或窗口销毁期 Electron 的 frame getter 会直接抛错；失效页面一律不可信。
    return false;
  }
}

/** 与生产判定相同，但允许测试显式传入 renderer 地址。 */
export function isTrustedAppRendererEventForLocation(
  event: MainIpcEvent,
  options: TrustedRendererUrlOptions,
): boolean {
  if (!isTrustedTopLevelCindyRendererEventForLocation(event, options)) return false;
  try {
    const sender = event.sender;
    if (!sender || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())) return false;
    const win = BrowserWindow.fromWebContents(sender);
    if (!isAppContentWindow(win)) return false;
    return true;
  } catch {
    // 窗口/WebContents 正在销毁时 Electron 访问器可能抛错；一律失败关闭。
    return false;
  }
}

/**
 * 窗口级判据:这个窗口此刻是否是 Cindy 自有顶层页面。
 *
 * 事件级判据只管**入站** IPC;**出站**推送(webContents.send)同样是授权边界——
 * 拿 BrowserWindow.getAllWindows() 无条件广播,等于把载荷发给所有窗口,包括已经
 * 导航到别处的那些。载荷带用户私密内容(如插件未读摘要:工单标题、邮件主题)时
 * 就是内容泄漏。判据与入站那条同源同口径,免得两边各写一套慢慢漂开。
 */
export function isTrustedAppRendererWindow(win: BrowserWindow | null | undefined): boolean {
  return isTrustedAppRendererWindowForLocation(win, currentRendererUrlOptions());
}

/** 判断窗口当前是否仍加载 Cindy 自有 renderer，不包含 app-content 身份授权。 */
export function isTrustedCindyRendererWindow(win: BrowserWindow | null | undefined): boolean {
  return isTrustedCindyRendererWindowForLocation(win, currentRendererUrlOptions());
}

/** 与生产判定相同，但允许测试显式传入 renderer 地址。 */
export function isTrustedCindyRendererWindowForLocation(
  win: BrowserWindow | null | undefined,
  options: TrustedRendererUrlOptions,
): boolean {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false;
  try {
    const frame = win.webContents.mainFrame;
    if (!frame) return false;
    return isTrustedAppRendererUrl(frame.url, options);
  } catch {
    // Renderer 进程退出后窗口与 WebContents 仍未销毁，但读取 mainFrame / url 会抛
    // "Render frame was disposed"。广播与退出清理都会走到这里，必须失败关闭而不是抛出。
    return false;
  }
}

/** 与生产判定相同，但允许测试显式传入 renderer 地址。 */
export function isTrustedAppRendererWindowForLocation(
  win: BrowserWindow | null | undefined,
  options: TrustedRendererUrlOptions,
): boolean {
  if (!isAppContentWindow(win)) return false;
  return isTrustedCindyRendererWindowForLocation(win, options);
}

function isDisposedOrDestroyedIpcOnEvent(event: IpcMainEvent): boolean {
  try {
    const sender = event.sender;
    if (!sender) return true;
    if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return true;
    const frame = event.senderFrame;
    if (!frame) return true;
    // 读取 mainFrame 与 url 探测已销毁/已卸载的 render frame（销毁期会抛 Render frame was disposed）。
    void sender.mainFrame;
    void frame.url;
    const win = BrowserWindow.fromWebContents(sender);
    if (win && win.isDestroyed()) return true;
    return false;
  } catch {
    return true;
  }
}

function logRejectedIpcOnEvent(channel: string, disposed: boolean): void {
  const now = Date.now();
  const key = `${disposed ? 'disposed' : 'untrusted'}:${channel}`;
  const lastAt = ipcOnRejectLastLogAt.get(key);
  if (lastAt !== undefined && now - lastAt < IPC_ON_REJECT_LOG_INTERVAL_MS) return;
  if (ipcOnRejectLastLogAt.size >= IPC_ON_REJECT_LOG_MAX_KEYS && !ipcOnRejectLastLogAt.has(key)) {
    const oldestKey = ipcOnRejectLastLogAt.keys().next().value;
    if (oldestKey !== undefined) ipcOnRejectLastLogAt.delete(oldestKey);
  }
  ipcOnRejectLastLogAt.set(key, now);
  if (disposed) {
    log.debug('Dropped ipcMain.on event from destroyed/disposed renderer', { channel });
  } else {
    log.warn('Blocked ipcMain.on event from untrusted renderer', { channel });
  }
}

/** 与生产判定相同，但允许测试显式传入 renderer 地址。 */
export function guardTrustedAppRendererIpcOnEventForLocation(
  event: IpcMainEvent,
  channel: string,
  options: TrustedRendererUrlOptions,
): boolean {
  if (isTrustedAppRendererEventForLocation(event, options)) return true;
  logRejectedIpcOnEvent(channel, isDisposedOrDestroyedIpcOnEvent(event));
  return false;
}

/**
 * `ipcMain.on`（单向 `send` / 同步 `sendSync`）专用的非抛错来源闸。
 *
 * `ipcMain.handle` 抛错会被 Electron 包装成 rejected Promise 返回给渲染进程；
 * 但 `ipcMain.on` 在 Electron 的 EventEmitter 回调里同步执行，直接抛错会冒泡成
 * 主进程 `FATAL uncaughtException`（例如 `forceQuit()` / 关窗销毁期在途 IPC 到达，
 * 或非主页面向受保护通道发消息）。
 *
 * 返回 `false` 时调用方必须立即返回、不得执行任何受保护副作用；若对应
 * `ipcRenderer.sendSync`，返回前必须显式设置安全的 `event.returnValue`（例如 `null`），
 * 避免渲染进程永久阻塞。
 */
export function guardTrustedAppRendererIpcOnEvent(
  event: IpcMainEvent,
  channel: string,
): boolean {
  return guardTrustedAppRendererIpcOnEventForLocation(event, channel, currentRendererUrlOptions());
}

/** 仅供单测重置节流状态，避免跨用例串扰。 */
export function resetTrustedAppRendererIpcOnLogThrottleForTest(): void {
  ipcOnRejectLastLogAt.clear();
}

/**
 * 高权限 `ipcMain.handle` 的统一断言；失败时不泄露真实允许地址。
 *
 * 禁止在 `ipcMain.on` / `once` / `addListener` 中未捕获直接调用：同步抛错会变成
 * 主进程 `uncaughtException`。单向或同步 `ipcMain.on` 请使用 `guardTrustedAppRendererIpcOnEvent`。
 */
export function assertTrustedAppRendererEvent(event: MainIpcEvent): void {
  if (!isTrustedAppRendererEvent(event)) {
    throwIpcError('PERMISSION_DENIED', '此操作只能从 Cindy 主页面发起');
  }
}
