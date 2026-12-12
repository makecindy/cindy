import { protocol, type CustomScheme } from 'electron';

import * as blobStore from './blobStore.desktop';
import * as ledger from './ledger';
import { buildRangedFileResponse, buildRangedMediaResponse } from './rangeResponse';
import { createLogger } from '../logger';

const log = createLogger('cindyMediaProtocol');

const SCHEME = 'cindy-media';

export const cindyMediaSchemePrivilege: CustomScheme = {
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

export function registerCindyMediaProtocolHandler(): void {
  protocol.handle(SCHEME, handleCindyMediaRequest);
}

export async function handleCindyMediaRequest(request: Request): Promise<Response> {
  try {
    if (blobStore.parseOrgSplashUrl(request.url)) {
      const { buffer, mimeType } = await blobStore.readOrgSplashFile(request.url);
      return buildRangedMediaResponse({
        buffer,
        mimeType,
        rangeHeader: request.headers.get('range'),
        cacheControl: 'public, max-age=31536000, immutable',
      });
    }
    if (blobStore.parseClientWallpaperUrl(request.url)?.ext === '.mp4') {
      return await buildRangedFileResponse({
        ...(await blobStore.openClientWallpaperVideo(request.url)),
        rangeHeader: request.headers.get('range'),
        cacheControl: 'public, max-age=31536000, immutable',
        signal: request.signal,
      });
    }
    const { buffer, mimeType } = blobStore.parseClientWallpaperUrl(request.url)
      ? await blobStore.readClientWallpaperFile(request.url)
      : await blobStore.readFile(request.url);
    const parsed = blobStore.parseBlobUrl(request.url);
    if (parsed) void ledger.touchBlob(parsed.hash);
    return buildRangedMediaResponse({
      buffer,
      mimeType,
      rangeHeader: request.headers.get('range'),
      cacheControl: 'public, max-age=31536000, immutable',
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const msg = (err as Error)?.message ?? '';
    if (msg.includes('cindy-media:')) {
      return new Response(null, { status: 403 });
    }
    if (code === 'ENOENT') {
      return new Response(null, { status: 404 });
    }
    log.error('[cindy-media] handler error:', err);
    return new Response(null, { status: 500 });
  }
}
