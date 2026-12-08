/**
 * doc-tools/offscreenHtmlWindow.ts —— 离屏不可见渲染窗的共享安全基线（供 PDF 与离屏截图共用）。
 *
 * 与 electron-security-and-process-boundaries §3 / §3.1 对账：
 * - 显式硬编码全部 11 项安全 webPreferences，无 preload，永不 show()，skipTaskbar: true，
 *   每次渲染独占 ephemeral `temp:` partition，即用即毁（跨任务零残留）。
 * - 导航与弹窗按 §6 fail closed：setWindowOpenHandler 一律 deny；HTML 模式拒绝全部
 *   will-navigate / will-redirect 及外部请求，回环预览模式仅允许同 origin（同协议+主机+端口）。
 * - 全局串行队列（同刻并发 1）：PDF 排版与离屏截图共享同一并发配额，避免压垮主进程。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BrowserWindow, app } from 'electron';

export interface OffscreenRequestPolicy {
  /** Exact top-level entry file:// URL allowed for `resourceType === 'mainFrame'`. */
  entryFileUrl?: string;
  /** Exact loopback origin (protocol + host + port) allowed in loopback-url mode. */
  allowedOrigin?: string;
  /** Optional counter callback for blocked requests (no URLs logged or exposed). */
  onBlocked?: () => void;
}

export interface OffscreenLoggerLike {
  warn(message: string, ...args: unknown[]): void;
}

let renderChain: Promise<unknown> = Promise.resolve();
let activeRenders = 0;

export function __getActiveOffscreenRenderCount(): number {
  return activeRenders;
}

export function runSerializedOffscreenRender<T>(fn: () => Promise<T>): Promise<T> {
  const start = async (): Promise<T> => {
    activeRenders += 1;
    try {
      return await fn();
    } finally {
      activeRenders -= 1;
    }
  };
  // Both success and failure continue into the next queued job so one failed render never stalls the queue.
  const run = renderChain.then(start, start);
  renderChain = run.catch(() => undefined);
  return run;
}

export function getOffscreenTempRoot(): string {
  try {
    return app.getPath('temp');
  } catch {
    return os.tmpdir();
  }
}

export async function writeTempHtmlSource(
  prefix: string,
  htmlBytes: Uint8Array | string,
): Promise<{ filePath: string; cleanupDir: string }> {
  const dir = await fs.mkdtemp(path.join(getOffscreenTempRoot(), prefix));
  const filePath = path.join(dir, 'source.html');
  const content = typeof htmlBytes === 'string' ? htmlBytes : Buffer.from(htmlBytes).toString('utf8');
  await fs.writeFile(filePath, content, 'utf-8');
  return { filePath, cleanupDir: dir };
}

export function createOffscreenRenderWindow(
  partition: string,
  viewport: { width: number; height: number },
): BrowserWindow {
  return new BrowserWindow({
    show: false,
    width: viewport.width,
    height: viewport.height,
    // 永不进入用户视野：不上任务栏、不抢焦点、不参与窗口切换。
    skipTaskbar: true,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      // 每次渲染独占非持久 partition，不与主窗口/OAuth/浏览器共享 Cookie、缓存或 localStorage。
      partition,
      // ── electron-security §3: 全部安全字段显式写死 ──
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      plugins: false,
      navigateOnDragDrop: false,
      webviewTag: false,
      spellcheck: false,
      // 有意不设 preload，不设 enableBlinkFeatures。
      backgroundThrottling: false,
    },
  });
}

export function isAllowedOffscreenResourceUrl(
  requestUrl: string,
  policy: OffscreenRequestPolicy,
  resourceType?: string,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.protocol === 'about:') {
    return true;
  }
  if (policy.entryFileUrl && resourceType === 'mainFrame' && requestUrl === policy.entryFileUrl) {
    return true;
  }
  if (parsed.protocol === 'file:') {
    return false;
  }
  if (
    policy.allowedOrigin
    && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    && parsed.username === ''
    && parsed.password === ''
    && parsed.origin === policy.allowedOrigin
  ) {
    return true;
  }
  return false;
}

export function lockOffscreenRequests(
  win: BrowserWindow,
  policy: OffscreenRequestPolicy,
): void {
  const session = win.webContents.session;
  session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
  session.on('will-download', (event) => event.preventDefault());
  session.webRequest.onBeforeRequest((details, callback) => {
    let allowed = false;
    try {
      allowed = isAllowedOffscreenResourceUrl(details.url, policy, details.resourceType);
    } catch {
      allowed = false;
    }
    if (!allowed) policy.onBlocked?.();
    callback({ cancel: !allowed });
  });
}

export function lockOffscreenNavigation(
  win: BrowserWindow,
  allowedOrigin?: string,
): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const guard = (event: { preventDefault: () => void }, url?: string) => {
    if (!allowedOrigin || typeof url !== 'string') {
      event.preventDefault();
      return;
    }
    try {
      const parsed = new URL(url);
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        || parsed.username !== ''
        || parsed.password !== ''
        || parsed.origin !== allowedOrigin
      ) {
        event.preventDefault();
      }
    } catch {
      event.preventDefault();
    }
  };
  win.webContents.on('will-navigate', guard);
  win.webContents.on('will-redirect', guard);
}

export function createWindowFailurePromise(win: BrowserWindow): Promise<never> {
  const failure = new Promise<never>((_resolve, reject) => {
    win.webContents.once(
      'did-fail-load',
      (
        _event: unknown,
        errorCode: number,
        errorDescription: string,
        _validatedUrl: string,
        isMainFrame: boolean,
      ) => {
        if (!isMainFrame) return;
        reject(new Error(`HTML 加载失败(${errorCode} ${errorDescription})`));
      },
    );
    win.webContents.once(
      'render-process-gone',
      (_event: unknown, details: { reason?: string }) => {
        reject(new Error(`渲染进程异常退出(${details?.reason ?? 'unknown'})`));
      },
    );
  });
  // Prevent unhandledRejection when timeout or cleanup wins before a late event fires.
  failure.catch(() => undefined);
  return failure;
}

export async function waitForOffscreenFonts(
  win: BrowserWindow,
  timeoutMs: number,
  log?: OffscreenLoggerLike,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const ready = win.webContents.executeJavaScript('document.fonts.ready.then(() => true)');
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    return (await Promise.race([ready, timeout])) === true;
  } catch (err) {
    log?.warn('font readiness probe failed', err);
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function cleanupOffscreenResources(
  win: BrowserWindow | null,
  cleanupDir: string | undefined,
  log?: OffscreenLoggerLike,
): Promise<void> {
  if (win && !win.isDestroyed()) {
    try {
      if (win.webContents.debugger?.isAttached?.()) {
        win.webContents.debugger.detach();
      }
    } catch (err) {
      log?.warn('detach render window debugger failed', err);
    }
    try {
      win.destroy();
    } catch (err) {
      log?.warn('destroy render window failed', err);
    }
  }
  if (cleanupDir) {
    await fs.rm(cleanupDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
