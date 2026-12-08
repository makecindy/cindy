/**
 * doc-tools/htmlScreenshotRenderer.ts —— cindy_browser `action: "render"` 的宿主实现。
 *
 * 复用 offscreenHtmlWindow.ts 的隐藏、即用即毁隔离 BrowserWindow，通过内置
 * `webContents.debugger` 的 CDP `Emulation` + `Page.captureScreenshot` 完成离屏截图。
 * 全程留在当前 Electron 主进程，不启动外部 Chrome，不产生 macOS Dock / Recent Apps 记录，
 * 也不受系统屏幕高度限制或当前 Browser Use 后端（user-browser / rsb-webview / external）影响。
 */

import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import type { BrowserWindow } from 'electron';

import type {
  BrowserRenderScreenshotInput,
  BrowserRenderScreenshotOutput,
  BrowserRenderShotOutput,
  RenderHtmlScreenshotFn,
} from '@cindy/mcps';

import { createLogger } from '../logger.js';
import {
  cleanupOffscreenResources,
  createOffscreenRenderWindow,
  createWindowFailurePromise,
  lockOffscreenNavigation,
  lockOffscreenRequests,
  runSerializedOffscreenRender,
  waitForOffscreenFonts,
  writeTempHtmlSource,
} from './offscreenHtmlWindow.js';

const log = createLogger('doc-tools/html-screenshot');

/** Hard ceiling for full-page CSS height and total captured pixel area (matches Electron §3.1 32M px cap). */
const MAX_FULLPAGE_HEIGHT_CSS = 16_000;
const MAX_CAPTURE_PIXELS = 32_000_000;

/**
 * Main-side loopback URL validation (electron-security §1: Main never trusts caller validation alone).
 * Only `http:` / `https:` on `127.0.0.1`, `localhost`, or `[::1]` without userinfo are accepted.
 */
function parseTrustedLoopbackUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('回环预览 URL 不合法');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`回环预览仅支持 http(s) 协议（收到 ${parsed.protocol}）`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('回环预览 URL 不允许包含账号密码');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    throw new Error(`离屏渲染仅允许本机回环地址（127.0.0.1 / localhost / [::1]），拒绝访问 ${host}`);
  }
  return parsed;
}

async function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitNextPaint(win: BrowserWindow): Promise<void> {
  await win.webContents.executeJavaScript(
    'new Promise((resolve) => { const done = () => resolve(true); const t = setTimeout(done, 250); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); done(); })); })',
  );
}

interface ElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type SelectorMeasureResult = ElementRect | { error: string } | null;

async function measureSelectorRect(win: BrowserWindow, selector: string): Promise<ElementRect> {
  const result = await win.webContents.executeJavaScript(
    `(() => {
      try {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return {
          x: Math.max(0, rect.left + window.scrollX),
          y: Math.max(0, rect.top + window.scrollY),
          width: rect.width,
          height: rect.height,
        };
      } catch (err) {
        return { error: String(err && err.message ? err.message : err) };
      }
    })()`,
  ) as SelectorMeasureResult;
  if (result && 'error' in result) {
    throw new Error(`元素选择器 ${JSON.stringify(selector)} 无效：${result.error}`);
  }
  if (!result || !Number.isFinite(result.width) || !Number.isFinite(result.height) || result.width <= 0 || result.height <= 0) {
    throw new Error(`元素选择器 ${JSON.stringify(selector)} 未匹配到可见元素`);
  }
  return result;
}

interface LayoutMetricsResult {
  cssContentSize?: { width?: number; height?: number };
  contentSize?: { width?: number; height?: number };
}

function clampCaptureRect(
  x: number,
  y: number,
  width: number,
  height: number,
  dpr: number,
  maxCssHeight: number,
): { x: number; y: number; width: number; height: number; truncated: boolean } {
  const safeWidth = Math.max(1, Math.ceil(width));
  const rawHeight = Math.max(1, Math.ceil(height));
  const pixelBudgetHeight = Math.max(1, Math.floor(MAX_CAPTURE_PIXELS / (safeWidth * dpr * dpr)));
  const clampedHeight = Math.min(rawHeight, maxCssHeight, pixelBudgetHeight);
  return {
    x: Math.max(0, x),
    y: Math.max(0, y),
    width: safeWidth,
    height: clampedHeight,
    truncated: clampedHeight < rawHeight,
  };
}

async function renderScreenshotOnce(
  input: BrowserRenderScreenshotInput,
): Promise<BrowserRenderScreenshotOutput> {
  if (!input.shots.length) {
    throw new Error('至少需要一张截图配置');
  }
  const firstShot = input.shots[0]!;
  let cleanupDir: string | undefined;
  let entryFilePath: string | undefined;
  let loopbackUrl: URL | undefined;

  if (input.source.kind === 'html') {
    const temp = await writeTempHtmlSource('cindy-browser-render-', input.source.htmlBytes);
    entryFilePath = temp.filePath;
    cleanupDir = temp.cleanupDir;
  } else {
    loopbackUrl = parseTrustedLoopbackUrl(input.source.url);
  }

  let win: BrowserWindow | null = null;
  let timer: NodeJS.Timeout | undefined;
  const abortController = new AbortController();
  let blockedRequests = 0;

  try {
    win = createOffscreenRenderWindow(`temp:cindy-render-${randomUUID()}`, firstShot.viewport);
    const target = win;
    const allowedOrigin = loopbackUrl?.origin;
    lockOffscreenNavigation(target, allowedOrigin);
    lockOffscreenRequests(target, {
      ...(entryFilePath ? { entryFileUrl: pathToFileURL(entryFilePath).href } : {}),
      ...(allowedOrigin ? { allowedOrigin } : {}),
      onBlocked: () => {
        blockedRequests += 1;
      },
    });

    const work = (async (): Promise<BrowserRenderScreenshotOutput> => {
      const failure = createWindowFailurePromise(target);

      // Load the entry document BEFORE attaching webContents.debugger or calling
      // Emulation.setDeviceMetricsOverride: on Electron 42, issuing
      // Emulation.setDeviceMetricsOverride on a hidden BrowserWindow before the
      // initial navigation creates a RenderWidgetHostView segfaults the main process.
      if (entryFilePath) {
        await Promise.race([target.loadFile(entryFilePath), failure]);
      } else {
        await Promise.race([target.loadURL(loopbackUrl!.href), failure]);
      }

      const dbg = target.webContents.debugger;
      if (!dbg.isAttached()) {
        dbg.attach('1.3');
      }

      let currentViewportKey = '';
      let currentColorScheme: 'light' | 'dark' | undefined;

      const applyEmulation = async (
        viewport: { width: number; height: number },
        dpr: number,
        colorScheme: 'light' | 'dark' | undefined,
      ) => {
        const nextViewportKey = `${viewport.width}x${viewport.height}@${dpr}`;
        if (nextViewportKey !== currentViewportKey) {
          await Promise.race([
            dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
              width: viewport.width,
              height: viewport.height,
              deviceScaleFactor: dpr,
              mobile: false,
            }),
            failure,
          ]);
          currentViewportKey = nextViewportKey;
        }
        if (colorScheme !== currentColorScheme) {
          await Promise.race([
            dbg.sendCommand('Emulation.setEmulatedMedia', {
              features: colorScheme
                ? [{ name: 'prefers-color-scheme', value: colorScheme }]
                : [],
            }),
            failure,
          ]);
          currentColorScheme = colorScheme;
        }
      };

      const fontsReady = await Promise.race([
        waitForOffscreenFonts(target, input.fontTimeoutMs, log),
        failure,
      ]);

      const outputs: BrowserRenderShotOutput[] = [];
      for (const shot of input.shots) {
        if (abortController.signal.aborted) {
          throw new Error(`离屏渲染超时(${input.timeoutMs}ms timeout)`);
        }
        await applyEmulation(shot.viewport, shot.deviceScaleFactor, shot.colorScheme);

        if (shot.scrollY !== undefined) {
          await Promise.race([
            target.webContents.executeJavaScript(`window.scrollTo(0, ${Math.max(0, Math.round(shot.scrollY))})`),
            failure,
          ]);
        } else if (outputs.length > 0) {
          await Promise.race([
            target.webContents.executeJavaScript('window.scrollTo(0, 0)'),
            failure,
          ]);
        }

        if (shot.waitMs > 0) {
          await Promise.race([waitAbortable(shot.waitMs, abortController.signal), failure]);
        }

        await Promise.race([waitNextPaint(target), failure]);

        const captureParams: Record<string, unknown> = {
          format: shot.type,
          fromSurface: true,
          ...(shot.type === 'jpeg' ? { quality: shot.quality ?? 85 } : {}),
        };
        let outputWidth = shot.viewport.width;
        let outputHeight = shot.viewport.height;
        let truncated = false;
        let contentSize: { width: number; height: number } | undefined;

        if (shot.selector) {
          const rect = await Promise.race([measureSelectorRect(target, shot.selector), failure]);
          const clamped = clampCaptureRect(
            rect.x,
            rect.y,
            rect.width,
            rect.height,
            shot.deviceScaleFactor,
            MAX_FULLPAGE_HEIGHT_CSS,
          );
          captureParams.clip = {
            x: clamped.x,
            y: clamped.y,
            width: clamped.width,
            height: clamped.height,
            scale: 1,
          };
          captureParams.captureBeyondViewport = true;
          outputWidth = clamped.width;
          outputHeight = clamped.height;
          truncated = clamped.truncated;
        } else if (shot.fullPage) {
          const metrics = (await Promise.race([
            dbg.sendCommand('Page.getLayoutMetrics'),
            failure,
          ])) as LayoutMetricsResult;
          const rawSize = metrics?.cssContentSize ?? metrics?.contentSize;
          const contentW = Math.max(shot.viewport.width, Math.ceil(rawSize?.width ?? shot.viewport.width));
          const contentH = Math.max(shot.viewport.height, Math.ceil(rawSize?.height ?? shot.viewport.height));
          contentSize = { width: contentW, height: contentH };
          const clamped = clampCaptureRect(
            0,
            0,
            shot.viewport.width,
            contentH,
            shot.deviceScaleFactor,
            MAX_FULLPAGE_HEIGHT_CSS,
          );
          captureParams.clip = {
            x: 0,
            y: 0,
            width: clamped.width,
            height: clamped.height,
            scale: 1,
          };
          captureParams.captureBeyondViewport = true;
          outputWidth = clamped.width;
          outputHeight = clamped.height;
          truncated = clamped.truncated;
        }

        const captured = (await Promise.race([
          dbg.sendCommand('Page.captureScreenshot', captureParams),
          failure,
        ])) as { data?: string };
        if (typeof captured?.data !== 'string' || captured.data.length === 0) {
          throw new Error('离屏截图未返回有效图像数据');
        }
        const buffer = Buffer.from(captured.data, 'base64');
        outputs.push({
          ...(shot.name ? { name: shot.name } : {}),
          buffer,
          mimeType: shot.type === 'jpeg' ? 'image/jpeg' : 'image/png',
          width: Math.round(outputWidth * shot.deviceScaleFactor),
          height: Math.round(outputHeight * shot.deviceScaleFactor),
          deviceScaleFactor: shot.deviceScaleFactor,
          ...(truncated ? { truncated: true } : {}),
          ...(contentSize ? { contentSize } : {}),
        });
      }

      return {
        shots: outputs,
        fontsReady,
        blockedRequests,
      };
    })();

    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        abortController.abort();
        reject(new Error(`离屏渲染超时(${input.timeoutMs}ms timeout)`));
      }, input.timeoutMs);
    });

    return await Promise.race([work, timeout]);
  } finally {
    abortController.abort();
    if (timer) clearTimeout(timer);
    await cleanupOffscreenResources(win, cleanupDir, log);
  }
}

export const renderHtmlScreenshot: RenderHtmlScreenshotFn = (input) =>
  runSerializedOffscreenRender<BrowserRenderScreenshotOutput>(() => renderScreenshotOnce(input));
