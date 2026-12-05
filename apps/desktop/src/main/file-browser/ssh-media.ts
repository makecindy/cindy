/**
 * ssh-media.ts — SSH 远端会话的聊天媒体取回与服务(cindy-remote-media:// 的 ssh 分支)。
 * ---------------------------------------------------------------------------
 * renderer 把 SSH 会话里 workdir 内的 `xdt-file://?path=` / `xdt-audio://?path=`
 * 媒体 URL 改写成携带 `{k:'ssh',id,wd}` token 的 cindy-remote-media://(见
 * shared/remoteMediaUrl.ts)。本模块负责控制端 main 侧的服务:
 *
 *   1. 从原始 URL 解出绝对路径 → 换算 workdir 相对 POSIX 路径(workdir 外拒绝
 *      —— file-service 的 assertInsideWorkdir 铁律,双保险这里先挡);
 *   2. `stat` 拿 size/mtime → `fetchRemoteFileToCache` 分片拉到本地磁盘缓存
 *      (与侧边栏文件浏览器共享 `ssh:{hostId}|{workdir}` 缓存桶:同一文件两个
 *      入口只拉一次;LRU 4GB、identity 含 size/mtime 天然失效);
 *   3. 从缓存文件流式服务,支持 HTTP Range(206)—— SSH 会话的 <video> seek
 *      靠磁盘 range,不整读进内存(与 device 分支的 OSS range 流对位)。
 *
 * 与 device 分支(OSS 中转 + 内存缓存)的差异是刻意的:SSH 字节走 file-service
 * 直连、不经任何服务器,落盘缓存跨重启复用;两条管线各用各的缓存,互不迁就。
 *
 * 依赖注入:request(file-service RPC)与 fetchToCache 可注入,单测不触 SSH /
 * electron;生产默认走 RemoteFileBrowserManager 单例(getRemoteFileBrowser)。
 */

import { createHash } from 'node:crypto';
import { createReadStream, promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import { createLogger } from '../logger.js';
import { parseRangeHeader } from '../localFileProtocol.js';
import { extractMediaPathQuery } from '../../shared/remoteMediaUrl.js';
import { fetchRemoteFileToCache, type FetchExecutor, type FetchProgressFn } from './remote-file-cache.js';
import { getRemoteFileBrowser } from './remote-deps.js';

const log = createLogger('file-browser/ssh-media');

/** file-service RPC 请求形态(RemoteFileBrowserManager.request 的窄化投影)。 */
export type SshFsRequest = <T>(
  hostId: string,
  method: 'stat' | 'readFileChunk' | 'statAbs' | 'readFileChunkAbs',
  params: Record<string, unknown>,
) => Promise<T>;

/** 可注入依赖(单测替换;生产用默认值)。 */
export interface SshMediaDeps {
  request: SshFsRequest;
  fetchToCache: typeof fetchRemoteFileToCache;
}

/** SSH 媒体取回的本地缓存结果；供协议响应与 device-link 上传共用。 */
export type MaterializedSshRemoteMedia =
  | {
      ok: true;
      cachePath: string;
      sourceVersion: string;
      size: number;
      mime: string;
      relPath: string;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 415 | 502;
      message: string;
      reason?: 'directory' | 'oversize';
    };

function defaultDeps(): SshMediaDeps {
  return {
    request: <T>(
      hostId: string,
      method: 'stat' | 'readFileChunk' | 'statAbs' | 'readFileChunkAbs',
      params: Record<string, unknown>,
    ) => getRemoteFileBrowser().request(hostId, method, params as never) as Promise<T>,
    fetchToCache: fetchRemoteFileToCache,
  };
}

/** file-service 单片上限(与 fetchRemoteBigFile 的 SSH 分支同值)。 */
const CHUNK_LENGTH = 1024 * 1024;

/**
 * SSH 分片取回执行体:readFileChunk 循环写 destPath。从 fetchRemoteBigFile 的
 * SSH 分支抽出成共享实现——大文件浏览器取回与聊天媒体取回必须是同一条管线
 * (同缓存、同容错语义),不许各自漂移。
 */
export function makeSshChunkExecutor(
  request: SshFsRequest,
  hostId: string,
  workdir: string,
  relPath: string,
): FetchExecutor {
  return async (destPath, progress, signal) => {
    const handle = await fsPromises.open(destPath, 'w');
    try {
      let offset = 0;
      for (;;) {
        if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
        const chunk = await request<{ dataBase64: string; eof: boolean; size: number; mtimeMs: number }>(
          hostId,
          'readFileChunk',
          { workdir, relPath, offset, length: CHUNK_LENGTH },
        );
        const buf = Buffer.from(chunk.dataBase64, 'base64');
        if (buf.length > 0) {
          await handle.write(buf, 0, buf.length, offset);
          offset += buf.length;
        }
        progress(Math.min(offset, chunk.size), chunk.size, 'download');
        if (chunk.eof) break;
        if (buf.length === 0) throw new Error('empty chunk before eof');
      }
    } finally {
      await handle.close();
    }
  };
}

/**
 * SSH 只读绝对路径分片取回执行体:readFileChunkAbs 循环写 destPath。
 * 供 workdir 外聊天文件、SSH 媒体与 HTML 预览复用(daemon 侧强制敏感目录黑名单、
 * 可选 baseDir 同目录约束与 maxBytes 上限)。
 */
export function makeSshAbsChunkExecutor(
  request: SshFsRequest,
  hostId: string,
  absPath: string,
  opts?: { baseDir?: string; maxBytes?: number },
): FetchExecutor {
  return async (destPath, progress, signal) => {
    const handle = await fsPromises.open(destPath, 'w');
    try {
      let offset = 0;
      for (;;) {
        if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
        const chunk = await request<{ dataBase64: string; eof: boolean; size: number; mtimeMs: number }>(
          hostId,
          'readFileChunkAbs',
          {
            absPath,
            offset,
            length: CHUNK_LENGTH,
            ...(opts?.baseDir ? { baseDir: opts.baseDir } : {}),
            ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
          },
        );
        const buf = Buffer.from(chunk.dataBase64, 'base64');
        if (buf.length > 0) {
          await handle.write(buf, 0, buf.length, offset);
          offset += buf.length;
        }
        progress(Math.min(offset, chunk.size), chunk.size, 'download');
        if (chunk.eof) break;
        if (buf.length === 0) throw new Error('empty chunk before eof');
      }
    } finally {
      await handle.close();
    }
  };
}

// 绝对路径 → workdir 相对 POSIX 路径:实现已抽到 shared/workdirPath(renderer
// 的目录 chip 定位也要用),这里保留 re-export 维持既有引用面。
import { toWorkdirRelPosix } from '../../shared/workdirPath.js';
export { toWorkdirRelPosix };

/**
 * 媒体扩展名 → MIME。与 localFileProtocol 的白名单同族并补音频(xdt-audio://
 * 会被改写进本管线);名单外一律 415 —— 本协议只服务渲染层媒体,不做任意
 * 二进制下载通道(文件打开走 chat-file:fetch,另一条 IPC)。
 */
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.drawio': 'application/xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  // HTML 预览:入口文档与同目录资源都走这条 SSH 媒体管线。只放宽类型,不放宽范围。
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xhtml': 'application/xhtml+xml',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.opus': 'audio/ogg',
};

/** createReadStream → fetch Response 可用的 web ReadableStream。 */
function streamBody(filePath: string, opts?: { start: number; end: number }): ReadableStream {
  return Readable.toWeb(createReadStream(filePath, opts)) as unknown as ReadableStream;
}

/** 从本地缓存副本按 Range 语义组装 Response(三态与 localFileProtocol 对齐)。 */
export function serveCachedFile(
  cachePath: string,
  size: number,
  mime: string,
  rangeHeader: string | null,
): Response {
  const range = parseRangeHeader(rangeHeader, size);
  if (range?.kind === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: {
        'Content-Type': mime,
        'Content-Range': `bytes */${size}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
      },
    });
  }
  if (range) {
    return new Response(streamBody(cachePath, { start: range.start, end: range.end }), {
      status: 206,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(range.end - range.start + 1),
        'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
      },
    });
  }
  return new Response(size === 0 ? null : streamBody(cachePath), {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Content-Length': String(size),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
    },
  });
}

const noopProgress: FetchProgressFn = () => undefined;

function classifySshRpcErrorStatus(err: unknown): 403 | 404 | 502 {
  const code = (err as { code?: string })?.code ?? '';
  const msg = `${code} ${String(err)}`;
  if (code === 'FORBIDDEN' || /FORBIDDEN|path is not allowed|escapes baseDir|baseDir is not allowed/i.test(msg)) {
    return 403;
  }
  if (/ENOENT|NOT_FOUND|NO_SUCH|no such file/i.test(msg)) {
    return 404;
  }
  return 502;
}

function isSymlinkEscapeError(err: unknown): boolean {
  return /PATH_OUTSIDE_WORKDIR|escapes workdir|symlink outside/i.test(String(err));
}

function isPosixPathInsideBase(absPath: string, baseDir: string): boolean {
  const normBase = path.posix.resolve(baseDir);
  const normTarget = path.posix.resolve(absPath);
  if (normTarget === normBase) return true;
  const prefix = normBase === '/' ? '/' : `${normBase}/`;
  return normTarget.startsWith(prefix);
}

/**
 * 把 SSH 远端文件/媒体取回到本地磁盘缓存。
 *  - workdir 内优先走 file-service `stat` + `readFileChunk`（共享侧边栏缓存桶）；
 *  - workdir 外（或 workdir 内指向外部的软链）在 `allowOutsideWorkdir !== false` 时走
 *    `statAbs` + `readFileChunkAbs`（daemon 强制敏感目录黑名单 + 可选 baseDir realpath）。
 *  - 共享任务访客必须传 `allowOutsideWorkdir: false`，保持严格 workdir 限界。
 * 失败语义与 device 分支对齐:上游(SSH / file-service)失败 → 502;路径非法/受限/超限 → 4xx。
 */
export async function materializeSshRemoteMedia(
  origin: { remoteHostId: string; workdir: string },
  origUrl: string,
  deps: SshMediaDeps = defaultDeps(),
  limits?: {
    baseDir?: string;
    maxBytes?: number;
    /** 显式为 false 时仅允许 workdir 内（共享任务访客强制约束）；默认 true。 */
    allowOutsideWorkdir?: boolean;
    /**
     * Device-Link `media:fetch` 取件（含文档/文本/压缩包）设为 true，允许非媒体扩展名
     * 以 `application/octet-stream` 透传；`cindy-remote-media://` 协议保持 false（仅白名单媒体）。
     */
    allowAnyMime?: boolean;
  },
): Promise<MaterializedSshRemoteMedia> {
  const rawAbs = extractMediaPathQuery(origUrl);
  if (!rawAbs) return { ok: false, status: 400, message: '媒体 URL 缺少路径语义' };
  if (!rawAbs.startsWith('/') || rawAbs.includes('\0')) {
    return { ok: false, status: 403, message: '媒体路径不是合法的 POSIX 绝对路径' };
  }
  const abs = path.posix.resolve(rawAbs);
  const allowOutside = limits?.allowOutsideWorkdir !== false;
  const relPath = toWorkdirRelPosix(origin.workdir, abs);
  if (!relPath && !allowOutside) {
    return { ok: false, status: 403, message: '媒体路径不在 SSH 会话工作目录内' };
  }

  const baseDir = limits?.baseDir;
  let normalizedBaseDir: string | undefined;
  if (baseDir) {
    if (!baseDir.startsWith('/') || baseDir.includes('\0')) {
      return { ok: false, status: 403, message: '资源基目录不是合法的 POSIX 绝对路径' };
    }
    normalizedBaseDir = path.posix.resolve(baseDir);
    if (!allowOutside) {
      const normWorkdir = path.posix.resolve(origin.workdir);
      if (normalizedBaseDir !== normWorkdir && !toWorkdirRelPosix(origin.workdir, normalizedBaseDir)) {
        return { ok: false, status: 403, message: '资源基目录不在 SSH 会话工作目录内' };
      }
    }
    if (!isPosixPathInsideBase(abs, normalizedBaseDir)) {
      return { ok: false, status: 403, message: '资源不在允许的基目录内' };
    }
  }

  const ext = path.posix.extname(abs).toLowerCase();
  const mime = MIME_BY_EXT[ext] ?? (limits?.allowAnyMime ? 'application/octet-stream' : undefined);
  if (!mime) return { ok: false, status: 415, message: '该扩展名不是允许的媒体类型' };

  const fetchViaAbs = async (): Promise<MaterializedSshRemoteMedia> => {
    try {
      const stat = await deps.request<{
        absPath?: string;
        type: 'file' | 'directory';
        size: number;
        mtimeMs: number;
      }>(origin.remoteHostId, 'statAbs', {
        absPath: abs,
        ...(normalizedBaseDir ? { baseDir: normalizedBaseDir } : {}),
      });
      if (stat.type !== 'file') return { ok: false, status: 404, message: 'SSH 媒体文件不存在', reason: 'directory' };
      const maxBytes = limits?.maxBytes;
      if (maxBytes !== undefined && stat.size > maxBytes) {
        return {
          ok: false,
          status: 403,
          reason: 'oversize',
          message: `资源超出取件大小上限(${stat.size} > ${maxBytes} 字节)`,
        };
      }
      const canonicalAbs = stat.absPath ?? abs;
      const cachePath = await deps.fetchToCache(
        {
          transport: 'ssh',
          endpointId: origin.remoteHostId,
          workdir: '',
          relPath: canonicalAbs,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        },
        makeSshAbsChunkExecutor(deps.request, origin.remoteHostId, canonicalAbs, {
          ...(normalizedBaseDir ? { baseDir: normalizedBaseDir } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        }),
        noopProgress,
      );
      const sourceVersion = createHash('sha256')
        .update(
          JSON.stringify(['ssh-abs', origin.remoteHostId, canonicalAbs, stat.size, stat.mtimeMs]),
        )
        .digest('hex');
      return { ok: true, cachePath, sourceVersion, size: stat.size, mime, relPath: canonicalAbs };
    } catch (err) {
      const status = classifySshRpcErrorStatus(err);
      log.warn('ssh remote abs media fetch failed', { abs, status, error: String(err) });
      const message =
        status === 403
          ? '该路径受限，已阻止远程读取'
          : status === 404
            ? 'SSH 媒体文件不存在'
            : 'SSH 远程媒体取回失败';
      return { ok: false, status, message };
    }
  };

  if (!relPath) {
    return fetchViaAbs();
  }

  try {
    const stat = await deps.request<{ type: 'file' | 'directory'; size: number; mtimeMs: number }>(
      origin.remoteHostId,
      'stat',
      { workdir: origin.workdir, relPath },
    );
    if (stat.type !== 'file') return { ok: false, status: 404, message: 'SSH 媒体文件不存在', reason: 'directory' };
    const maxBytes = limits?.maxBytes;
    if (maxBytes !== undefined && stat.size > maxBytes) {
      return {
        ok: false,
        status: 403,
        reason: 'oversize',
        message: `资源超出取件大小上限(${stat.size} > ${maxBytes} 字节)`,
      };
    }

    const cachePath = await deps.fetchToCache(
      {
        transport: 'ssh',
        endpointId: origin.remoteHostId,
        workdir: origin.workdir,
        relPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      },
      makeSshChunkExecutor(deps.request, origin.remoteHostId, origin.workdir, relPath),
      noopProgress,
    );
    // Source identity belongs to the remote file, not the generation-scoped local copy.
    // Consumers already isolate their persistent cache by stable account and device.
    const sourceVersion = createHash('sha256')
      .update(
        JSON.stringify(['ssh', origin.remoteHostId, origin.workdir, relPath, stat.size, stat.mtimeMs]),
      )
      .digest('hex');
    return { ok: true, cachePath, sourceVersion, size: stat.size, mime, relPath };
  } catch (err) {
    // workdir 内的软链指向外部:同账号允许回落 statAbs(受敏感目录黑名单约束);
    // 共享任务访客(allowOutside=false)明确拒绝并返回 403。
    if (isSymlinkEscapeError(err)) {
      if (allowOutside) return fetchViaAbs();
      return { ok: false, status: 403, message: '媒体路径不在 SSH 会话工作目录内' };
    }
    const status = classifySshRpcErrorStatus(err);
    log.warn('ssh remote media fetch failed', { relPath, status, error: String(err) });
    return {
      ok: false,
      status,
      message: status === 404 ? 'SSH 媒体文件不存在' : 'SSH 远程媒体取回失败',
    };
  }
}

/** 处理一个 ssh 来源的 cindy-remote-media 请求。 */
export async function serveSshRemoteMedia(
  origin: { remoteHostId: string; workdir: string },
  origUrl: string,
  rangeHeader: string | null,
  deps: SshMediaDeps = defaultDeps(),
): Promise<Response> {
  const materialized = await materializeSshRemoteMedia(origin, origUrl, deps);
  if (!materialized.ok) return new Response(null, { status: materialized.status });
  return serveCachedFile(materialized.cachePath, materialized.size, materialized.mime, rangeHeader);
}
