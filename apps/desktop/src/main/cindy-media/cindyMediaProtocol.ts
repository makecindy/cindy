import { protocol, type CustomScheme } from 'electron';
import { planUploadImageResize } from '@cindy/maker-shared/upload-image-resize';
import { USER_IMAGE_TILE_HEIGHTS, USER_IMAGE_TILE_MIN_RATIO } from '@cindy/maker-shared/user-image-strip';

import { COMPOSER_IMAGE_PREVIEW_LONG_EDGE, isLargeImage, parseComposerImagePreview, LONG_IMAGE_RATIO, type PreviewKind } from '../../shared/composerImagePreview';
import { stripMediaReloadMark } from '../../shared/mediaReload';
import { probeImageSize } from '../cindy-brain/imageProbe';
import { createImagePreviewCache, THUMB_INPUT_MAX_BYTES, type ChatThumbnailRenderer } from '../device-link/chatThumbnail';
import { createLargeImagePreviews, type LargeImageRenderer } from './largeImagePreview';
import { createComposerPreviewRenderer } from './composerPreviewClient';
import { hdrTransferOf, readPngHdrChunks } from '../hdrAvatarToSdr';
import * as blobStore from './blobStore.desktop';
import * as ledger from './ledger';
import { buildRangedFileResponse, buildRangedMediaResponse } from './rangeResponse';
import { restrictSvg } from './svgDocument';
import { createLogger } from '../logger';

const log = createLogger('cindyMediaProtocol');

const SCHEME = 'cindy-media';
const MAX_ACTIVE_PREVIEWS = 2;

async function readComposerPreview(
  source: string,
  stale: () => boolean,
  render: ChatThumbnailRenderer<Buffer>,
  cache: ReturnType<typeof createImagePreviewCache>,
  cacheKey: string,
  large: ReturnType<typeof createLargeImagePreviews>,
  kind: PreviewKind,
  signal: AbortSignal,
) {
  const cached = large.get(cacheKey, kind) ?? (kind === 'fit' ? undefined : cache.get(cacheKey));
  if (cached) {
    const { file } = await blobStore.openBlobFile(source);
    await file.close();
    return { buffer: cached, mimeType: 'image/webp' };
  }
  const original = await blobStore.readFile(source);
  if (stale()) return null;
  const { buffer, mimeType } = original;
  const size = probeImageSize(buffer);
  if (size && isLargeImage(size)) {
    return { mimeType, deferred: large.request(cacheKey, kind, buffer, size.width * size.height, stale, signal) };
  }
  if (!size || typeof kind !== 'string') return null;
  if (kind === 'fit' || buffer.length > THUMB_INPUT_MAX_BYTES) return original;
  const target = planUploadImageResize(size.width, size.height, {
    maxLongEdge: COMPOSER_IMAGE_PREVIEW_LONG_EDGE,
    minShortEdge: USER_IMAGE_TILE_HEIGHTS.one * 2,
    maxPixels: 1024 * 1024,
    hardMaxLongEdge: 8192,
  });
  if (!target) return original;
  if (mimeType === 'image/png') {
    const { animated, cicp } = readPngHdrChunks(buffer);
    if (animated || hdrTransferOf(cicp)) return original;
  }
  const ratio = Math.min(size.width, size.height) / Math.max(size.width, size.height);
  const previewRatio = Math.min(target.width, target.height) / target.longEdge;
  const losesCrop = ratio < USER_IMAGE_TILE_MIN_RATIO && previewRatio >= USER_IMAGE_TILE_MIN_RATIO;
  const losesHint = ratio < 1 / LONG_IMAGE_RATIO && previewRatio >= 1 / LONG_IMAGE_RATIO;
  const maxEdge = losesCrop || losesHint ? target.longEdge + 1 : target.longEdge;
  try {
    const preview = await render(buffer, { maxEdge, mimeType, skipHdr: true });
    if (stale()) return null;
    if (preview) {
      cache.set(cacheKey, preview);
      return { buffer: preview, mimeType: 'image/webp' };
    }
  } catch {
    log.warn('Composer image preview unavailable, using original image');
  }
  if (stale()) return null;
  return buffer.byteLength ? original : blobStore.readFile(source);
}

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

export function registerCindyMediaProtocolHandler(
  render = createComposerPreviewRenderer(),
  renderLarge?: LargeImageRenderer,
): void {
  const large = createLargeImagePreviews(renderLarge);
  const cache = createImagePreviewCache();
  let activePreviews = 0;
  const waiting: Array<() => void> = [];
  protocol.handle(SCHEME, async (request) => {
    const url = stripMediaReloadMark(request.url);
    try {
      const previewRequest = parseComposerImagePreview(url);
      if (previewRequest) {
        const { source, kind } = previewRequest;
        const blob = blobStore.parseBlobUrl(source);
        if (!blob) return new Response(null, { status: 403 });
        const root = blobStore.getBlobsRoot();
        if (activePreviews < MAX_ACTIVE_PREVIEWS) activePreviews++;
        else await new Promise<void>((resolve) => waiting.push(resolve));
        const stale = () => request.signal.aborted || blobStore.getBlobsRoot() !== root;
        let result;
        try {
          if (stale()) return new Response(null, { status: 403 });
          const key = root + '\0' + (typeof kind === 'string' ? source : url);
          result = await readComposerPreview(source, stale, render, cache, key, large, kind, request.signal);
        } finally {
          const next = waiting.shift();
          if (next) next();
          else activePreviews--;
        }
        if (!result || stale()) return new Response(null, { status: 403 });
        const data = 'deferred' in result ? await result.deferred : result.buffer;
        if (stale()) return new Response(null, { status: 403 });
        if (!data) return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
        void ledger.touchBlob(blob.hash);
        return buildRangedMediaResponse({
          buffer: Buffer.isBuffer(data) ? data : data.original,
          mimeType: 'deferred' in result && Buffer.isBuffer(data) ? 'image/webp' : result.mimeType,
          rangeHeader: request.headers.get('range'),
          cacheControl: typeof kind === 'string' ? 'public, max-age=31536000, immutable' : 'no-store',
        });
      }
      if (blobStore.parseOrgSplashUrl(url)) {
        const { buffer, mimeType } = await blobStore.readOrgSplashFile(url);
        return buildRangedMediaResponse({
          buffer,
          mimeType,
          rangeHeader: request.headers.get('range'),
          cacheControl: 'public, max-age=31536000, immutable',
        });
      }
      const wallpaper = blobStore.parseClientWallpaperUrl(url);
      const parsed = blobStore.parseBlobUrl(url);
      const blobMime = parsed && blobStore.mimeForExt(parsed.ext);
      if (wallpaper?.ext === '.mp4' || blobMime?.startsWith('video/') || blobMime?.startsWith('audio/')) {
        const opened = parsed
          ? await blobStore.openBlobFile(url)
          : await blobStore.openClientWallpaperVideo(url);
        if (parsed) void ledger.touchBlob(parsed.hash);
        return await buildRangedFileResponse({
          ...opened,
          rangeHeader: request.headers.get('range'),
          cacheControl: 'public, max-age=31536000, immutable',
          signal: request.signal,
        });
      }
      const { buffer, mimeType } = wallpaper
        ? await blobStore.readClientWallpaperFile(url)
        : await blobStore.readFile(url);
      if (parsed) void ledger.touchBlob(parsed.hash);
      return restrictSvg(buildRangedMediaResponse({
        buffer,
        mimeType,
        rangeHeader: request.headers.get('range'),
        cacheControl: 'public, max-age=31536000, immutable',
      }));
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
  });
}
