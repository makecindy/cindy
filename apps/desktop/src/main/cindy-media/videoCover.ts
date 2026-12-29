import { stat } from 'node:fs/promises';

import { withThumbnailRenderTimeout } from '../device-link/chatThumbnail.js';
import { buildRangedMediaResponse } from './rangeResponse.js';
import { takeTurnsNewestFirst } from './svgPreviewResponse.js';

const MAX_ACTIVE = 2;
const MAX_COVERS = 64;

export const VIDEO_COVER_MIME = 'image/jpeg';

type LoadCover = (absPath: string) => Promise<Buffer | null>;

export function createVideoCoverLoader(render: LoadCover): LoadCover {
  const covers = new Map<string, Promise<Buffer | null>>();
  const inTurn = takeTurnsNewestFirst(MAX_ACTIVE);
  return async (absPath) => {
    const { mtimeMs, size } = await stat(absPath);
    const key = JSON.stringify([absPath, mtimeMs, size]);
    const known = covers.get(key);
    const cover = known ?? inTurn(() => withThumbnailRenderTimeout(render(absPath)));
    covers.delete(key);
    covers.set(key, cover);
    if (covers.size > MAX_COVERS) covers.delete(covers.keys().next().value!);
    if (!known) cover.catch(() => { if (covers.get(key) === cover) covers.delete(key); });
    return cover;
  };
}

export async function videoCoverResponse(load: () => Promise<Buffer | null>): Promise<Response> {
  const cover = await load().catch(() => null);
  if (!cover) return new Response(null, { status: 422 });
  return buildRangedMediaResponse({ buffer: cover, mimeType: VIDEO_COVER_MIME, rangeHeader: null, cacheControl: 'no-cache' });
}
