import { parseRangeHeader } from './httpRange.js';
export { parseRangeHeader, type RangeParseResult } from './httpRange.js';

import { protocol, type CustomScheme } from 'electron';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { getSensitiveMediaBlocklist, isPathAllowedAgainst } from './filePathPolicy';
import { createLogger } from './logger';
import { isUnkeyedNetworkFile } from './networkFileKey';
import { localMediaUrlPaths } from '../shared/localMediaUrl';
import { resolveRealpathWithPercentFallback } from './percentEncodedPathCore.js';

const log = createLogger('audioFileProtocol');

const SCHEME = 'xdt-audio';

const AUDIO_EXT_WHITELIST = new Set([
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.flac',
  '.aac',
]);

const MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
};

const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;

export const audioFileSchemePrivilege: CustomScheme = {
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

export function registerAudioFileProtocolHandler(): void {
  protocol.handle(SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== 'local') return new Response(null, { status: 403 });

      const [decodedPath, conflicting] = localMediaUrlPaths(request.url);
      if (!decodedPath || conflicting) return new Response(null, { status: 400 });

      const isAbsolute =
        decodedPath.startsWith('/') || WIN_ABS_RE.test(decodedPath);
      if (!isAbsolute || isUnkeyedNetworkFile(url, decodedPath)) {
        return new Response(null, { status: 403 });
      }

      const resolved = path.resolve(decodedPath);
      let ext = path.extname(resolved).toLowerCase();
      if (!AUDIO_EXT_WHITELIST.has(ext)) {
        return new Response(null, { status: 415 });
      }

      const blocklist = getSensitiveMediaBlocklist();
      const target = await resolveRealpathWithPercentFallback(resolved, {
        isAllowed: (candidate) => isPathAllowedAgainst(candidate, blocklist),
        validateFallback: (candidate) => AUDIO_EXT_WHITELIST.has(path.extname(candidate).toLowerCase()),
        realpathFn: fs.realpath,
      });
      if (!target.ok) {
        if (target.reason === 'denied') {
          log.warn(`[xdt-audio] blocked sensitive path: ${resolved}`);
          return new Response(null, { status: 403 });
        }
        if (target.reason === 'invalid') return new Response(null, { status: 415 });
        const code = (target.error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return new Response(null, { status: 404 });
        if (code === 'EACCES' || code === 'EPERM') return new Response(null, { status: 403 });
        throw target.error;
      }
      const realPath = target.realPath;
      ext = path.extname(target.absPath).toLowerCase();
      if (!isPathAllowedAgainst(realPath, blocklist)) {
        log.warn(`[xdt-audio] blocked sensitive realpath: ${resolved}`);
        return new Response(null, { status: 403 });
      }

      const stat = await fs.stat(realPath);
      if (!stat.isFile()) return new Response(null, { status: 404 });

      const buffer = await fs.readFile(realPath);
      const totalSize = buffer.byteLength;
      const mimeType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
      const range = parseRangeHeader(
        request.headers.get('range'),
        totalSize,
      );

      if (range && range.kind === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Type': mimeType,
            'Content-Range': `bytes */${totalSize}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-cache',
          },
        });
      }

      if (range && range.kind === 'range') {
        const slice = buffer.slice(range.start, range.end + 1);
        const body = slice.buffer.slice(
          slice.byteOffset,
          slice.byteOffset + slice.byteLength,
        ) as ArrayBuffer;
        return new Response(body, {
          status: 206,
          headers: {
            'Content-Type': mimeType,
            'Content-Length': String(slice.byteLength),
            'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-cache',
          },
        });
      }

      const body = buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength,
      ) as ArrayBuffer;
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': mimeType,
          'Content-Length': String(totalSize),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-cache',
        },
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ELOOP') {
        return new Response(null, { status: 404 });
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return new Response(null, { status: 403 });
      }
      log.error('[xdt-audio] handler error:', err);
      return new Response(null, { status: 500 });
    }
  });
}
