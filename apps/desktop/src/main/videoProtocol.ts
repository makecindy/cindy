import { protocol, type CustomScheme } from 'electron';
import * as videoCacheStore from './videoCacheStore';
import { buildRangedFileResponse } from './cindy-media/rangeResponse';
import { stripMediaReloadMark } from '../shared/mediaReload';

import { createLogger } from './logger';

const log = createLogger('videoProtocol');

const SCHEME = 'xdt-video';

export const videoSchemePrivilege: CustomScheme = {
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

export function parseRangeHeader(
  headerValue: string | null,
  totalSize: number,
): { start: number; end: number } | null {
  if (!headerValue) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(headerValue.trim());
  if (!m) return null;
  const startStr = m[1];
  const endStr = m[2];
  let start: number;
  let end: number;
  if (startStr === '' && endStr !== '') {
    const suffix = parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else if (startStr !== '') {
    start = parseInt(startStr, 10);
    end = endStr === '' ? totalSize - 1 : parseInt(endStr, 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  } else {
    return null;
  }
  if (start < 0 || end >= totalSize || start > end) return null;
  return { start, end };
}

export function registerVideoProtocolHandler(): void {
  protocol.handle(SCHEME, async (request) => {
    try {
      const rangeHeader = request.headers.get('range');
      const signal = request.signal;
      const opened = await videoCacheStore.openVideoFile(stripMediaReloadMark(request.url));
      return await buildRangedFileResponse({
        ...opened,
        rangeHeader,
        cacheControl: 'no-cache',
        signal,
        headOnly: request.method === 'HEAD',
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = (err as Error)?.message ?? '';
      if (
        msg.includes('path out of bounds') ||
        msg.includes('invalid url') ||
        msg.includes('malformed url') ||
        msg.includes('unknown host')
      ) {
        return new Response(null, { status: 403 });
      }
      if (code === 'ENOENT') {
        return new Response(null, { status: 404 });
      }
      log.error('[xdt-video] handler error:', err);
      return new Response(null, { status: 500 });
    }
  });
}
