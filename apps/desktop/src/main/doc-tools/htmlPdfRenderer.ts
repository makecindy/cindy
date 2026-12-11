import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { BrowserWindow, app } from 'electron';

import type { DocsPdfRenderInput, DocsPdfRenderOutput, RenderHtmlToPdfFn } from '@cindy/mcps';

import { createLogger } from '../logger.js';

const log = createLogger('doc-tools/html-pdf');

const RENDER_VIEWPORT = { width: 1024, height: 1440 };

let renderChain: Promise<unknown> = Promise.resolve();

let activeRenders = 0;

export function __getActiveRenderCount(): number {
  return activeRenders;
}

function tempRoot(): string {
  try {
    return app.getPath('temp');
  } catch {
    return os.tmpdir();
  }
}

interface PreparedSource {
  fileUrlPath: string;
  cleanupDir?: string;
}

async function prepareSource(input: DocsPdfRenderInput): Promise<PreparedSource> {
  const dir = await fs.mkdtemp(path.join(tempRoot(), 'cindy-docs-html-'));
  const file = path.join(dir, 'source.html');
  const sourceHtml = input.htmlBytes
    ? Buffer.from(input.htmlBytes).toString('utf8')
    : (input.html ?? '');
  await fs.writeFile(file, sourceHtml, 'utf-8');
  return {
    fileUrlPath: file,
    cleanupDir: dir,
  };
}

function createRenderWindow(partition: string): BrowserWindow {
  return new BrowserWindow({
    show: false,
    width: RENDER_VIEWPORT.width,
    height: RENDER_VIEWPORT.height,
    skipTaskbar: true,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      partition,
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
      backgroundThrottling: false,
    },
  });
}

async function isAllowedResourceUrl(
  requestUrl: string,
  entryUrl: string,
  resourceType?: string,
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.protocol === 'about:') {
    return true;
  }
  if (resourceType === 'mainFrame' && requestUrl === entryUrl) return true;
  if (parsed.protocol === 'file:') return false;
  return false;
}

function lockRequests(win: BrowserWindow, entryUrl: string): void {
  const session = win.webContents.session;
  session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
  session.on('will-download', (event) => event.preventDefault());
  session.webRequest.onBeforeRequest((details, callback) => {
    void isAllowedResourceUrl(details.url, entryUrl, details.resourceType)
      .then((allowed) => callback({ cancel: !allowed }))
      .catch(() => callback({ cancel: true }));
  });
}

function lockNavigation(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event: { preventDefault: () => void }) => {
    event.preventDefault();
  });
}

async function waitForFonts(win: BrowserWindow, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const ready = win.webContents.executeJavaScript('document.fonts.ready.then(() => true)');
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    return (await Promise.race([ready, timeout])) === true;
  } catch (err) {
    log.warn('font readiness probe failed', err);
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface RenderAttemptResult {
  buffer: Buffer;
  fontsReady: boolean;
}

async function renderOnce(input: DocsPdfRenderInput): Promise<RenderAttemptResult> {
  const source = await prepareSource(input);
  let win: BrowserWindow | null = null;
  let timer: NodeJS.Timeout | undefined;

  try {
    win = createRenderWindow(`temp:cindy-docs-${randomUUID()}`);
    const target = win;
    lockNavigation(target);
    lockRequests(target, pathToFileURL(source.fileUrlPath).href);

    const work = (async (): Promise<RenderAttemptResult> => {
      const failure = new Promise<never>((_resolve, reject) => {
        target.webContents.once(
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
        target.webContents.once(
          'render-process-gone',
          (_event: unknown, details: { reason?: string }) => {
            reject(new Error(`渲染进程异常退出(${details?.reason ?? 'unknown'})`));
          },
        );
      });

      await Promise.race([target.loadFile(source.fileUrlPath), failure]);
      const fontsReady = await Promise.race([waitForFonts(target, input.fontTimeoutMs), failure]);
      const pdf = await Promise.race([
        target.webContents.printToPDF({
          landscape: input.landscape,
          printBackground: input.printBackground,
          pageSize: input.pageSize,
          margins: {
            top: input.margins.top,
            bottom: input.margins.bottom,
            left: input.margins.left,
            right: input.margins.right,
          },
        }),
        failure,
      ]);
      return {
        buffer: Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf as Uint8Array),
        fontsReady,
      };
    })();

    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`HTML 渲染超时(${input.timeoutMs}ms timeout)`));
      }, input.timeoutMs);
    });

    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch (err) {
        log.warn('destroy render window failed', err);
      }
    }
    if (source.cleanupDir) {
      await fs.rm(source.cleanupDir, { recursive: true, force: true }).catch(() => {
      });
    }
  }
}

export const renderHtmlToPdf: RenderHtmlToPdfFn = (input) => {
  const start = async (): Promise<DocsPdfRenderOutput> => {
    activeRenders += 1;
    try {
      return await renderOnce(input);
    } finally {
      activeRenders -= 1;
    }
  };
  const run = renderChain.then(start, start);
  renderChain = run.catch(() => undefined);
  return run;
};
