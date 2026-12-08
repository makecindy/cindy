/**
 * doc-tools/htmlPdfRenderer.ts —— cindy_docs `render_pdf` 的宿主实现。
 *
 * 复用 offscreenHtmlWindow.ts 的隐藏、即用即毁隔离 BrowserWindow，
 * 在完成加载与字体就绪等待后调用 `webContents.printToPDF` 输出 PDF 字节。
 */

import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import type { BrowserWindow } from 'electron';

import type { DocsPdfRenderInput, DocsPdfRenderOutput, RenderHtmlToPdfFn } from '@cindy/mcps';

import { createLogger } from '../logger.js';
import {
  __getActiveOffscreenRenderCount,
  cleanupOffscreenResources,
  createOffscreenRenderWindow,
  createWindowFailurePromise,
  lockOffscreenNavigation,
  lockOffscreenRequests,
  runSerializedOffscreenRender,
  waitForOffscreenFonts,
  writeTempHtmlSource,
} from './offscreenHtmlWindow.js';

const log = createLogger('doc-tools/html-pdf');

const RENDER_VIEWPORT = { width: 1024, height: 1440 };

export function __getActiveRenderCount(): number {
  return __getActiveOffscreenRenderCount();
}

interface RenderAttemptResult {
  buffer: Buffer;
  fontsReady: boolean;
}

async function renderOnce(input: DocsPdfRenderInput): Promise<RenderAttemptResult> {
  const sourceHtml = input.htmlBytes
    ? Buffer.from(input.htmlBytes).toString('utf8')
    : (input.html ?? '');
  const source = await writeTempHtmlSource('cindy-docs-html-', sourceHtml);
  let win: BrowserWindow | null = null;
  let timer: NodeJS.Timeout | undefined;

  try {
    win = createOffscreenRenderWindow(`temp:cindy-docs-${randomUUID()}`, RENDER_VIEWPORT);
    const target = win;
    lockOffscreenNavigation(target);
    lockOffscreenRequests(target, { entryFileUrl: pathToFileURL(source.filePath).href });

    const work = (async (): Promise<RenderAttemptResult> => {
      const failure = createWindowFailurePromise(target);

      await Promise.race([target.loadFile(source.filePath), failure]);
      const fontsReady = await Promise.race([
        waitForOffscreenFonts(target, input.fontTimeoutMs, log),
        failure,
      ]);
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
    await cleanupOffscreenResources(win, source.cleanupDir, log);
  }
}

export const renderHtmlToPdf: RenderHtmlToPdfFn = (input) =>
  runSerializedOffscreenRender<DocsPdfRenderOutput>(() => renderOnce(input));
