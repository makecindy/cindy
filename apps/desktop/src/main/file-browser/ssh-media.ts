import { createHash } from 'node:crypto';
import { createReadStream, promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import { createLogger } from '../logger.js';
import { parseRangeHeader } from '../localFileProtocol.js';
import { decodePercentEncodedFallbackPath } from '../percentEncodedPathCore.js';
import { extractMediaPathQuery } from '../../shared/remoteMediaUrl.js';
import { fetchRemoteFileToCache, type FetchExecutor, type FetchProgressFn } from './remote-file-cache.js';
import { getRemoteFileBrowser } from './remote-deps.js';

const log = createLogger('file-browser/ssh-media');

export type SshFsRequest = <T>(
  hostId: string,
  method: 'stat' | 'readFileChunk' | 'statAbs' | 'readFileChunkAbs',
  params: Record<string, unknown>,
) => Promise<T>;

export interface SshMediaDeps {
  request: SshFsRequest;
  fetchToCache: typeof fetchRemoteFileToCache;
}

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

const CHUNK_LENGTH = 1024 * 1024;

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

import { toWorkdirRelPosix } from '../../shared/workdirPath.js';
export { toWorkdirRelPosix };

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

function streamBody(filePath: string, opts?: { start: number; end: number }): ReadableStream {
  return Readable.toWeb(createReadStream(filePath, opts)) as unknown as ReadableStream;
}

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

export async function materializeSshRemoteMedia(
  origin: { remoteHostId: string; workdir: string },
  origUrl: string,
  deps: SshMediaDeps = defaultDeps(),
  limits?: {
    baseDir?: string;
    maxBytes?: number;
    allowOutsideWorkdir?: boolean;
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
  }

  const materializeAbs = async (
    targetAbs: string,
  ): Promise<{ result: MaterializedSshRemoteMedia; retryableMiss: boolean }> => {
    const relPath = toWorkdirRelPosix(origin.workdir, targetAbs);
    if (!relPath && !allowOutside) {
      return {
        result: { ok: false, status: 403, message: '媒体路径不在 SSH 会话工作目录内' },
        retryableMiss: true,
      };
    }
    if (normalizedBaseDir && !isPosixPathInsideBase(targetAbs, normalizedBaseDir)) {
      return {
        result: { ok: false, status: 403, message: '资源不在允许的基目录内' },
        retryableMiss: true,
      };
    }

    const ext = path.posix.extname(targetAbs).toLowerCase();
    const mime = MIME_BY_EXT[ext] ?? (limits?.allowAnyMime ? 'application/octet-stream' : undefined);
    if (!mime) {
      return {
        result: { ok: false, status: 415, message: '该扩展名不是允许的媒体类型' },
        retryableMiss: false,
      };
    }

    const fetchViaAbs = async (): Promise<MaterializedSshRemoteMedia> => {
      try {
        const stat = await deps.request<{
          absPath?: string;
          type: 'file' | 'directory';
          size: number;
          mtimeMs: number;
        }>(origin.remoteHostId, 'statAbs', {
          absPath: targetAbs,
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
        const canonicalAbs = stat.absPath ?? targetAbs;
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
        log.warn('ssh remote abs media fetch failed', { abs: targetAbs, status, error: String(err) });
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
      const result = await fetchViaAbs();
      return {
        result,
        retryableMiss: !result.ok && result.status === 404 && result.reason !== 'directory',
      };
    }

    try {
      const stat = await deps.request<{ type: 'file' | 'directory'; size: number; mtimeMs: number }>(
        origin.remoteHostId,
        'stat',
        { workdir: origin.workdir, relPath },
      );
      if (stat.type !== 'file') {
        return {
          result: { ok: false, status: 404, message: 'SSH 媒体文件不存在', reason: 'directory' },
          retryableMiss: false,
        };
      }
      const maxBytes = limits?.maxBytes;
      if (maxBytes !== undefined && stat.size > maxBytes) {
        return {
          result: {
            ok: false,
            status: 403,
            reason: 'oversize',
            message: `资源超出取件大小上限(${stat.size} > ${maxBytes} 字节)`,
          },
          retryableMiss: false,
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
      const sourceVersion = createHash('sha256')
        .update(
          JSON.stringify(['ssh', origin.remoteHostId, origin.workdir, relPath, stat.size, stat.mtimeMs]),
        )
        .digest('hex');
      return {
        result: { ok: true, cachePath, sourceVersion, size: stat.size, mime, relPath },
        retryableMiss: false,
      };
    } catch (err) {
      if (isSymlinkEscapeError(err)) {
        if (allowOutside) {
          const result = await fetchViaAbs();
          return {
            result,
            retryableMiss: !result.ok && result.status === 404 && result.reason !== 'directory',
          };
        }
        return {
          result: { ok: false, status: 403, message: '媒体路径不在 SSH 会话工作目录内' },
          retryableMiss: false,
        };
      }
      const status = classifySshRpcErrorStatus(err);
      log.warn('ssh remote media fetch failed', { relPath, status, error: String(err) });
      return {
        result: {
          ok: false,
          status,
          message: status === 404 ? 'SSH 媒体文件不存在' : 'SSH 远程媒体取回失败',
        },
        retryableMiss: status === 404,
      };
    }
  };

  const primary = await materializeAbs(abs);
  if (primary.result.ok || !primary.retryableMiss) return primary.result;
  const fallbackAbs = decodePercentEncodedFallbackPath(abs, 'posix');
  if (!fallbackAbs) return primary.result;
  return (await materializeAbs(fallbackAbs)).result;
}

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
