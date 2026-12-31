import { protocol, type CustomScheme } from 'electron';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Readable } from 'node:stream';

import { isSvgPreviewUrl } from '../shared/svgPreviewUrl';
import { isVideoCoverUrl } from '../shared/videoCoverUrl';
import { svgPreviewResponder } from './cindy-media/svgPreview.desktop';
import { videoCoverResponse } from './cindy-media/videoCover';
import { loadVideoCover } from './cindy-media/videoCover.desktop';
import { getSensitiveMediaBlocklist, isPathAllowedAgainst } from './filePathPolicy';
import { createLogger } from './logger';
import { isUnkeyedNetworkFile } from './networkFileKey';
import { localMediaUrlPaths } from '../shared/localMediaUrl';
import { resolveRealpathWithPercentFallback } from './percentEncodedPathCore.js';

const log = createLogger('localFileProtocol');

const SCHEME = 'xdt-file';

const MEDIA_EXT_WHITELIST = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.ico',
  '.pdf',
  '.drawio',
  '.glb',
  '.gltf',
  '.mp4',
  '.m4v',
  '.mov',
  '.webm',
]);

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
};

const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;

export function parseRangeHeader(
  headerValue: string | null,
  size: number,
): { kind: 'range'; start: number; end: number } | { kind: 'unsatisfiable' } | null {
  if (!headerValue) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(headerValue.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === '' && rawEnd === '') return null;
  if (rawStart === '') {
    const n = parseInt(rawEnd, 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    if (size === 0) return { kind: 'unsatisfiable' };
    return { kind: 'range', start: Math.max(0, size - n), end: size - 1 };
  }
  const start = parseInt(rawStart, 10);
  const end = rawEnd === '' ? size - 1 : Math.min(parseInt(rawEnd, 10), size - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start >= size || start > end) return { kind: 'unsatisfiable' };
  return { kind: 'range', start, end };
}

function streamBody(filePath: string, opts?: { start: number; end: number }): ReadableStream {
  return Readable.toWeb(createReadStream(filePath, opts)) as unknown as ReadableStream;
}

export const localFileSchemePrivilege: CustomScheme = {
  scheme: SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    bypassCSP: false,
    stream: false,
    corsEnabled: false,
  },
};

export function registerLocalFileProtocolHandler(svgPreviews = svgPreviewResponder): void {
  protocol.handle(SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      const [decoded, conflicting] = localMediaUrlPaths(request.url);
      if (!decoded || conflicting) return new Response(null, { status: 400 });

      const isAbsolute =
        decoded.startsWith('/') || WIN_ABS_RE.test(decoded);
      if (!isAbsolute || isUnkeyedNetworkFile(url, decoded)) return new Response(null, { status: 403 });

      const resolved = path.resolve(decoded);
      const normalizedInput = path.normalize(decoded);
      if (resolved !== normalizedInput) {
        const eq =
          process.platform === 'win32'
            ? resolved.toLowerCase() === normalizedInput.toLowerCase()
            : resolved === normalizedInput;
        if (!eq) return new Response(null, { status: 403 });
      }

      let ext = path.extname(resolved).toLowerCase();
      if (!MEDIA_EXT_WHITELIST.has(ext)) {
        return new Response(null, { status: 415 });
      }

      const blocklist = getSensitiveMediaBlocklist();
      const target = await resolveRealpathWithPercentFallback(resolved, {
        isAllowed: (candidate) => isPathAllowedAgainst(candidate, blocklist),
        validateFallback: (candidate) => MEDIA_EXT_WHITELIST.has(path.extname(candidate).toLowerCase()),
        realpathFn: fs.realpath,
      });
      if (!target.ok) {
        if (target.reason === 'denied') return new Response(null, { status: 403 });
        if (target.reason === 'invalid') return new Response(null, { status: 415 });
        const code = (target.error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
          return new Response(null, { status: 404 });
        }
        if (code === 'EACCES' || code === 'EPERM') return new Response(null, { status: 403 });
        throw target.error;
      }
      const realPath = target.realPath;
      ext = path.extname(target.absPath).toLowerCase();
      if (!isPathAllowedAgainst(realPath, blocklist)) {
        return new Response(null, { status: 403 });
      }

      const stat = await fs.stat(realPath);
      if (!stat.isFile()) return new Response(null, { status: 404 });

      if (ext === '.svg' && isSvgPreviewUrl(request.url)) {
        return await svgPreviews.fromFile(realPath, `${stat.mtimeMs}:${stat.size}`);
      }

      if (isVideoCoverUrl(request.url)) {
        return await videoCoverResponse(() => loadVideoCover(realPath));
      }

      const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream';
      const range = parseRangeHeader(request.headers.get('Range'), stat.size);

      if (range?.kind === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Type': mime,
            'Content-Range': `bytes */${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-cache',
          },
        });
      }
      if (range) {
        return new Response(streamBody(realPath, { start: range.start, end: range.end }), {
          status: 206,
          headers: {
            'Content-Type': mime,
            'Content-Length': String(range.end - range.start + 1),
            'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-cache',
          },
        });
      }

      return new Response(stat.size === 0 ? null : streamBody(realPath), {
        status: 200,
        headers: {
          'Content-Type': mime,
          'Content-Length': String(stat.size),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-cache',
        },
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return new Response(null, { status: 404 });
      if (code === 'EACCES') return new Response(null, { status: 403 });
      log.error('[xdt-file] handler error:', err);
      return new Response(null, { status: 500 });
    }
  });
}
