import path from 'node:path';
import { z } from 'zod';

import {
  assertOutputExtension,
  commitDocsOutput,
  describeOutput,
  DocsPathError,
  prepareOutputPath,
  resolveSessionRoot,
  type PreparedDocsPath,
} from '../cindy-docs/_paths.js';
import {
  assertNoExternalScriptSources,
  prepareHtmlSourceSnapshot,
  RENDER_HTML_MAX_BYTES,
} from '../cindy-docs/htmlSnapshot.js';
import type { DocsMcpSessionCtx } from '../cindy-docs/types.js';
import {
  INLINE_IMAGE_TARGET_BYTES,
  type BrowserMcpDeps,
  type BrowserRenderScreenshotInput,
  type BrowserRenderShotSpec,
  type BrowserRenderSource,
} from '../types.js';
import type { BrowserToolContentBlock, BrowserToolResult } from './tool-registry.js';

export const BROWSER_RENDER_MAX_SHOTS = 3;
export const BROWSER_RENDER_DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;
export const BROWSER_RENDER_MIN_WIDTH = 100;
export const BROWSER_RENDER_MAX_WIDTH = 3840;
export const BROWSER_RENDER_MIN_HEIGHT = 100;
export const BROWSER_RENDER_MAX_HEIGHT = 2400;
export const BROWSER_RENDER_DEFAULT_DPR = 1;
export const BROWSER_RENDER_MIN_DPR = 1;
export const BROWSER_RENDER_MAX_DPR = 3;
export const BROWSER_RENDER_MAX_WAIT_MS = 10_000;
export const BROWSER_RENDER_DEFAULT_TIMEOUT_MS = 30_000;
export const BROWSER_RENDER_MAX_TIMEOUT_MS = 60_000;
export const BROWSER_RENDER_FONT_TIMEOUT_MS = 5_000;
export const BROWSER_RENDER_DEFAULT_JPEG_QUALITY = 85;

export const BrowserRenderViewportSchema = z.strictObject({
  width: z.number().int().min(BROWSER_RENDER_MIN_WIDTH).max(BROWSER_RENDER_MAX_WIDTH),
  height: z.number().int().min(BROWSER_RENDER_MIN_HEIGHT).max(BROWSER_RENDER_MAX_HEIGHT),
});

export const BrowserRenderShotSchema = z.strictObject({
  name: z.string().trim().min(1).max(64).optional().describe('可选截图名称，便于结果中对照'),
  viewport: BrowserRenderViewportSchema.optional().describe('本次截图的 CSS 视口宽高（px）'),
  deviceScaleFactor: z.number().min(BROWSER_RENDER_MIN_DPR).max(BROWSER_RENDER_MAX_DPR).optional().describe('设备像素比（1–3，默认 1）'),
  fullPage: z.boolean().optional().describe('是否整页长截图（受 16000px / 3200 万像素上限保护）'),
  selector: z.string().trim().min(1).max(512).optional().describe('仅截取匹配该 CSS 选择器的首个元素'),
  scrollY: z.number().int().min(0).max(100_000).optional().describe('截图前滚动到的纵向 CSS 像素偏移'),
  colorScheme: z.enum(['light', 'dark']).optional().describe('模拟 prefers-color-scheme（light / dark）'),
  waitMs: z.number().int().min(0).max(BROWSER_RENDER_MAX_WAIT_MS).optional().describe('截图前额外等待毫秒数（0–10000，默认 0）'),
  type: z.enum(['png', 'jpeg']).optional().describe('图片格式（默认 png）'),
  outPath: z.string().trim().min(1).optional().describe('可选落盘路径（工作目录内 .png/.jpg/.jpeg）；保存原分辨率截图'),
});

export interface BrowserRenderArgs {
  htmlPath?: string;
  html?: string;
  url?: string;
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  fullPage?: boolean;
  selector?: string;
  scrollY?: number;
  colorScheme?: 'light' | 'dark';
  waitMs?: number;
  type?: 'png' | 'jpeg';
  timeoutMs?: number;
  outPath?: string;
  overwrite?: boolean;
  shots?: Array<z.infer<typeof BrowserRenderShotSchema>>;
}

export function isLoopbackHttpUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  const host = parsed.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

function renderError(
  errorCode: string,
  message: string,
  extra?: Record<string, unknown>,
): BrowserToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          action: 'render',
          errorCode,
          message,
          ...extra,
        }),
      },
    ],
    isError: true,
  };
}

function assertShotOutputExtension(outPath: string, type: 'png' | 'jpeg'): void {
  if (type === 'png') {
    assertOutputExtension(outPath, '.png');
    return;
  }
  const ext = path.extname(outPath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return;
  throw new DocsPathError(
    'INVALID_EXTENSION',
    `JPEG 输出文件必须使用 .jpg 或 .jpeg 扩展名，当前是 "${ext || '(无扩展名)'}"`,
    '请把 outPath 改成 .jpg / .jpeg 结尾，或把 type 设为 "png"。',
  );
}

interface NormalizedRenderShot {
  spec: BrowserRenderShotSpec;
  outPath?: string;
}

function validateAndNormalizeRenderArgs(
  args: BrowserRenderArgs,
): { ok: true; sourceKind: 'htmlPath' | 'html' | 'url'; shots: NormalizedRenderShot[]; timeoutMs: number } | { ok: false; error: BrowserToolResult } {
  const hasHtmlPath = typeof args.htmlPath === 'string' && args.htmlPath.trim().length > 0;
  const hasHtml = typeof args.html === 'string' && args.html.length > 0;
  const hasUrl = typeof args.url === 'string' && args.url.trim().length > 0;
  const sourceCount = Number(hasHtmlPath) + Number(hasHtml) + Number(hasUrl);
  if (sourceCount !== 1) {
    return {
      ok: false,
      error: renderError(
        'BROWSER_RUNTIME_INVALID_REQUEST',
        sourceCount === 0
          ? 'action="render" 需要且仅需要 htmlPath、html 或本机回环 url 之一。'
          : 'htmlPath、html、url 只能提供其中一个。',
      ),
    };
  }
  if (hasUrl) {
    const rawUrl = args.url!.trim();
    if (/^file:/i.test(rawUrl)) {
      return {
        ok: false,
        error: renderError(
          'BROWSER_RUNTIME_INVALID_REQUEST',
          'render 不接受 file:// URL；请直接传工作目录内的 htmlPath 路径。',
        ),
      };
    }
    if (!isLoopbackHttpUrl(rawUrl)) {
      return {
        ok: false,
        error: renderError(
          'BROWSER_RUNTIME_INVALID_REQUEST',
          `render 的 url 仅支持本机回环地址（http://127.0.0.1 / localhost / [::1]，且不得包含账号密码）；外部网页请用 open / read / screenshot（收到 "${rawUrl}"）。`,
        ),
      };
    }
  }
  if (args.shots !== undefined && args.outPath !== undefined) {
    return {
      ok: false,
      error: renderError(
        'BROWSER_RUNTIME_INVALID_REQUEST',
        '同时传 shots 时请把 outPath 写在具体的 shot 对象里，不要同时传顶层 outPath。',
      ),
    };
  }

  const rawShots = args.shots ?? [{}];
  if (rawShots.length === 0 || rawShots.length > BROWSER_RENDER_MAX_SHOTS) {
    return {
      ok: false,
      error: renderError(
        'BROWSER_RUNTIME_INVALID_REQUEST',
        `shots 数量须在 1–${BROWSER_RENDER_MAX_SHOTS} 之间（收到 ${rawShots.length}）。`,
      ),
    };
  }

  const shots: NormalizedRenderShot[] = [];
  for (const [index, raw] of rawShots.entries()) {
    const viewport = raw.viewport ?? args.viewport ?? { ...BROWSER_RENDER_DEFAULT_VIEWPORT };
    const deviceScaleFactor = raw.deviceScaleFactor ?? args.deviceScaleFactor ?? BROWSER_RENDER_DEFAULT_DPR;
    const selector = raw.selector ?? args.selector;
    const fullPage = raw.fullPage ?? args.fullPage ?? false;
    if (selector && fullPage) {
      return {
        ok: false,
        error: renderError(
          'BROWSER_RUNTIME_INVALID_REQUEST',
          `shots[${index}] 不能同时指定 selector 与 fullPage:true；截取单个元素时请省略 fullPage。`,
        ),
      };
    }
    const scrollY = raw.scrollY ?? args.scrollY;
    const colorScheme = raw.colorScheme ?? args.colorScheme;
    const waitMs = raw.waitMs ?? args.waitMs ?? 0;
    const type = raw.type ?? args.type ?? 'png';
    const outPath = args.shots ? raw.outPath : args.outPath;
    shots.push({
      spec: {
        ...(raw.name ? { name: raw.name } : {}),
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor,
        fullPage,
        ...(selector ? { selector } : {}),
        ...(scrollY !== undefined ? { scrollY } : {}),
        ...(colorScheme ? { colorScheme } : {}),
        waitMs,
        type,
        ...(type === 'jpeg' ? { quality: BROWSER_RENDER_DEFAULT_JPEG_QUALITY } : {}),
      },
      ...(outPath ? { outPath } : {}),
    });
  }

  const timeoutMs = Math.max(
    1_000,
    Math.min(args.timeoutMs ?? BROWSER_RENDER_DEFAULT_TIMEOUT_MS, BROWSER_RENDER_MAX_TIMEOUT_MS),
  );
  const sourceKind = hasHtmlPath ? 'htmlPath' : hasHtml ? 'html' : 'url';
  return { ok: true, sourceKind, shots, timeoutMs };
}

function getDocsSessionCtx(deps: BrowserMcpDeps): DocsMcpSessionCtx | undefined {
  if (!deps.getSessionContext) return undefined;
  return {
    agentKind: 'claude-code',
    workingDir: '',
    getSessionContext: () => deps.getSessionContext?.(),
  };
}

function resolveOptionalLocalRoot(sessionCtx: DocsMcpSessionCtx | undefined): string | undefined {
  if (!sessionCtx) return undefined;
  try {
    return resolveSessionRoot(sessionCtx);
  } catch {
    return undefined;
  }
}

export async function handleBrowserRenderAction(
  args: BrowserRenderArgs,
  deps: BrowserMcpDeps,
  checkOnly = false,
): Promise<BrowserToolResult> {
  const normalized = validateAndNormalizeRenderArgs(args);
  if (!normalized.ok) return normalized.error;
  if (!deps.renderHtmlScreenshot) {
    return renderError(
      'BROWSER_RENDER_UNAVAILABLE',
      '当前宿主不支持离屏 HTML 渲染截图（需要桌面端内置渲染器）。',
    );
  }
  const hasAnyOutPath = normalized.shots.some((shot) => shot.outPath !== undefined);
  if (hasAnyOutPath && !deps.writeRenderOutput) {
    return renderError(
      'BROWSER_RENDER_UNAVAILABLE',
      '当前宿主不支持将离屏截图写入磁盘；请省略 outPath 以直接返回内联截图。',
    );
  }
  if (checkOnly) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'render', checked: true }) }],
    };
  }

  const sessionCtx = getDocsSessionCtx(deps);
  const overwrite = args.overwrite === true;

  try {
    let outputRoot: string | undefined;
    const preparedOutputs: Array<PreparedDocsPath | undefined> = normalized.shots.map(() => undefined);
    if (hasAnyOutPath) {
      if (!sessionCtx) {
        return renderError(
          'NO_SESSION_CONTEXT',
          '本次调用没有绑定会话工作目录，无法保存截图到磁盘。请省略 outPath 或在已打开工作目录的任务里重试。',
        );
      }
      outputRoot = resolveSessionRoot(sessionCtx);
      const seenTargets = new Set<string>();
      for (const [index, shot] of normalized.shots.entries()) {
        if (!shot.outPath) continue;
        assertShotOutputExtension(shot.outPath, shot.spec.type);
        const prepared = await prepareOutputPath(
          outputRoot,
          shot.outPath,
          overwrite,
          sessionCtx,
          'browser_render',
        );
        const targetKey = process.platform === 'win32' ? prepared.abs.toLowerCase() : prepared.abs;
        if (seenTargets.has(targetKey)) {
          return renderError(
            'BROWSER_RUNTIME_INVALID_REQUEST',
            `shots[${index}].outPath 与同批次另一张截图指向同一目标文件，请使用不同文件名。`,
          );
        }
        seenTargets.add(targetKey);
        preparedOutputs[index] = prepared;
      }
    }

    let source: BrowserRenderSource;
    if (normalized.sourceKind === 'url') {
      source = { kind: 'loopback-url', url: args.url!.trim() };
    } else if (normalized.sourceKind === 'htmlPath') {
      if (!sessionCtx) {
        return renderError(
          'NO_SESSION_CONTEXT',
          '本次调用没有绑定会话工作目录，无法读取 htmlPath。',
        );
      }
      const root = outputRoot ?? resolveSessionRoot(sessionCtx);
      const { snapshotHtml } = await prepareHtmlSourceSnapshot({
        root,
        htmlPath: args.htmlPath!.trim(),
        sessionCtx,
        toolName: 'browser_render',
        rejectRemoteUrls: false,
        rejectExternalScripts: true,
        maxHtmlBytes: RENDER_HTML_MAX_BYTES,
        limitLabel: '离屏渲染',
      });
      source = { kind: 'html', htmlBytes: Buffer.from(snapshotHtml, 'utf8') };
    } else {
      const rawHtml = args.html!;
      const localRoot = outputRoot ?? resolveOptionalLocalRoot(sessionCtx);
      if (localRoot) {
        const { snapshotHtml } = await prepareHtmlSourceSnapshot({
          root: localRoot,
          html: rawHtml,
          sessionCtx,
          toolName: 'browser_render',
          rejectRemoteUrls: false,
          rejectExternalScripts: true,
          maxHtmlBytes: RENDER_HTML_MAX_BYTES,
          limitLabel: '离屏渲染',
        });
        source = { kind: 'html', htmlBytes: Buffer.from(snapshotHtml, 'utf8') };
      } else {
        const bytes = Buffer.byteLength(rawHtml, 'utf8');
        if (bytes > RENDER_HTML_MAX_BYTES) {
          throw new DocsPathError(
            'FILE_TOO_LARGE',
            `HTML 过大: ${bytes} 字节`,
            `这份 HTML 有 ${(bytes / 1024 / 1024).toFixed(1)} MB,超出离屏渲染上限(16 MB)。请压缩内联图片/字体后重试。`,
          );
        }
        await assertNoExternalScriptSources(rawHtml);
        if (/file:\/\//i.test(rawHtml)) {
          throw new DocsPathError(
            'PATH_NOT_ALLOWED',
            'HTML 不允许显式 file: URL',
            '请改用 data URI 或提供带工作目录的 htmlPath。',
          );
        }
        source = { kind: 'html', htmlBytes: Buffer.from(rawHtml, 'utf8') };
      }
    }

    const renderInput: BrowserRenderScreenshotInput = {
      source,
      shots: normalized.shots.map((s) => s.spec),
      timeoutMs: normalized.timeoutMs,
      fontTimeoutMs: BROWSER_RENDER_FONT_TIMEOUT_MS,
    };
    const rendered = await deps.renderHtmlScreenshot(renderInput);

    const preparedInlineShots: Array<{
      index: number;
      shot: (typeof rendered.shots)[number];
      originalBytes: number;
      inlineBuffer: Buffer;
      inlineMimeType: string;
    }> = [];

    for (const [index, shot] of rendered.shots.entries()) {
      const originalBytes = shot.buffer.byteLength;
      let inlineBuffer = shot.buffer;
      let inlineMimeType: string = shot.mimeType;

      if (inlineBuffer.byteLength > INLINE_IMAGE_TARGET_BYTES) {
        let compressed: Awaited<ReturnType<NonNullable<BrowserMcpDeps['compressInlineImage']>>> = null;
        try {
          compressed = (await deps.compressInlineImage?.(inlineBuffer, inlineMimeType, {
            targetBytes: INLINE_IMAGE_TARGET_BYTES,
          })) ?? null;
        } catch (err) {
          deps.logger?.warn('browser render inline image compression threw, treating as unavailable', {
            error: err instanceof Error ? err.message : String(err),
          });
          compressed = null;
        }
        if (!compressed) {
          return renderError(
            'BROWSER_SCREENSHOT_COMPRESSION_UNAVAILABLE',
            '离屏截图超过模型内联传输上限，且当前主机图片压缩不可用，无法安全内联。',
          );
        }
        if (compressed.buffer.byteLength > INLINE_IMAGE_TARGET_BYTES) {
          return renderError(
            'BROWSER_SCREENSHOT_TOO_LARGE',
            '离屏截图压缩后仍超过模型内联传输上限。请缩小视口或使用 selector / 分段 scrollY 后重试。',
          );
        }
        inlineBuffer = compressed.buffer;
        inlineMimeType = compressed.mime;
      }

      if (!['image/png', 'image/jpeg', 'image/webp'].includes(inlineMimeType) || inlineBuffer.byteLength === 0) {
        return renderError(
          'BROWSER_SCREENSHOT_INVALID',
          '离屏截图没有返回受支持的有效图片。',
        );
      }

      preparedInlineShots.push({
        index,
        shot,
        originalBytes,
        inlineBuffer,
        inlineMimeType,
      });
    }

    const shotSummaries: Array<Record<string, unknown>> = [];
    const imageBlocks: BrowserToolContentBlock[] = [];
    const warnings: string[] = [];
    const committedOutputs: Array<{ index: number; saved: Record<string, unknown> }> = [];

    try {
      for (const { index, shot, originalBytes, inlineBuffer, inlineMimeType } of preparedInlineShots) {
        const preparedOut = preparedOutputs[index];
        let saved: Record<string, unknown> | undefined;
        if (preparedOut && outputRoot && deps.writeRenderOutput) {
          await commitDocsOutput(
            deps.writeRenderOutput,
            outputRoot,
            preparedOut,
            shot.buffer,
            overwrite,
          );
          saved = describeOutput(outputRoot, preparedOut.abs, shot.buffer.byteLength);
          committedOutputs.push({ index, saved });
        }

        shotSummaries.push({
          index,
          ...(shot.name ? { name: shot.name } : {}),
          mimeType: inlineMimeType,
          bytes: inlineBuffer.byteLength,
          ...(inlineBuffer.byteLength !== originalBytes ? { originalBytes } : {}),
          width: shot.width,
          height: shot.height,
          deviceScaleFactor: shot.deviceScaleFactor,
          ...(shot.truncated ? { truncated: true } : {}),
          ...(shot.contentSize ? { contentSize: shot.contentSize } : {}),
          ...(saved ? { saved } : {}),
        });
        imageBlocks.push({
          type: 'image',
          data: inlineBuffer.toString('base64'),
          mimeType: inlineMimeType,
        });
        if (shot.truncated) {
          warnings.push(`shots[${index}] 页面高度超出单图上限，已按上限裁切；可用 scrollY 或 selector 分段截取。`);
        }
      }
    } catch (writeErr) {
      const savedMeta = committedOutputs.length > 0 ? { savedShots: committedOutputs } : undefined;
      if (writeErr instanceof DocsPathError) {
        return renderError(writeErr.code, writeErr.hint, { detail: writeErr.message, ...savedMeta });
      }
      const message = writeErr instanceof Error ? writeErr.message : String(writeErr);
      return renderError('BROWSER_RENDER_FAILED', `离屏渲染写盘失败：${message}`, savedMeta);
    }

    if (!rendered.fontsReady) {
      warnings.push('等待网页字体超时，部分文字可能已回退到系统字体。');
    }
    if (rendered.blockedRequests > 0) {
      warnings.push(`渲染窗拦截了 ${rendered.blockedRequests} 条外部/非同源请求（隔离沙箱默认阻断外网探测）。`);
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            action: 'render',
            fontsReady: rendered.fontsReady,
            ...(rendered.blockedRequests > 0 ? { blockedRequests: rendered.blockedRequests } : {}),
            shots: shotSummaries,
            ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
          }),
        },
        ...imageBlocks,
      ],
      isError: false,
    };
  } catch (err) {
    if (err instanceof DocsPathError) {
      return renderError(err.code, err.hint, { detail: err.message });
    }
    const message = err instanceof Error ? err.message : String(err);
    const timedOut = /timeout|超时/i.test(message);
    return renderError(
      timedOut ? 'BROWSER_RENDER_TIMEOUT' : 'BROWSER_RENDER_FAILED',
      timedOut
        ? `离屏渲染超过 ${Math.round(normalized.timeoutMs / 1000)} 秒被中止。请检查页面是否存在阻塞脚本或等待超时。`
        : `离屏渲染失败：${message}`,
    );
  }
}
