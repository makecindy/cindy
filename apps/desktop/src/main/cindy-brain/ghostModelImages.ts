import { isStrictBase64Chars } from '@cindy/maker-shared';
import type { GhostModelImage } from '../../shared/ghost.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { isDecodableInlineImage } from '../mcp-integrations/inlineImageCompressor.js';

export const GHOST_MODEL_IMAGE_MAX_COUNT = 2;
export const GHOST_MODEL_IMAGE_MAX_BYTES = 6 * 1024 * 1024;
export const GHOST_MODEL_IMAGE_BUDGET_BYTES = 140_000;

const MODEL_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_BASE64_LENGTH = Math.ceil(GHOST_MODEL_IMAGE_MAX_BYTES / 3) * 4;

export function normalizeGhostModelImages(raw: unknown): { images: GhostModelImage[]; dropped: number } {
  if (raw === undefined || raw === null) return { images: [], dropped: 0 };
  if (!Array.isArray(raw)) return { images: [], dropped: 1 };
  const images: GhostModelImage[] = [];
  let dropped = 0;
  for (const item of raw) {
    const data = (item as { data?: unknown } | null)?.data;
    if (images.length >= GHOST_MODEL_IMAGE_MAX_COUNT || typeof data !== 'string' || data.length === 0
      || data.length > MAX_BASE64_LENGTH || !isStrictBase64Chars(data)) {
      dropped++;
      continue;
    }
    const bytes = Buffer.from(data, 'base64');
    const mimeType = sniffMediaMime(bytes);
    if (!bytes.byteLength || bytes.byteLength > GHOST_MODEL_IMAGE_MAX_BYTES || !mimeType || !MODEL_IMAGE_MIMES.has(mimeType)) {
      dropped++;
      continue;
    }
    images.push({ data: bytes.toString('base64'), mimeType });
  }
  return { images, dropped };
}

export type CompressModelImage = (
  buffer: Buffer,
  mime: string,
  opts: { targetBytes: number },
) => Promise<{ buffer: Buffer; mime: string } | null>;

export async function fitGhostModelImages(
  images: GhostModelImage[],
  compress: CompressModelImage,
  budget = GHOST_MODEL_IMAGE_BUDGET_BYTES,
): Promise<{ images: GhostModelImage[]; omitted: number }> {
  if (!images.length) return { images: [], omitted: 0 };
  const share = Math.floor(budget / images.length);
  const out: GhostModelImage[] = [];
  let omitted = 0;
  for (const image of images) {
    const buffer = Buffer.from(image.data, 'base64');
    if (!(await isDecodableInlineImage(buffer))) {
      omitted++;
      continue;
    }
    if (buffer.byteLength <= share) {
      out.push(image);
      continue;
    }
    const smaller = await compress(buffer, image.mimeType, { targetBytes: share }).catch(() => null);
    if (smaller && smaller.buffer.byteLength <= share) {
      out.push({ data: smaller.buffer.toString('base64'), mimeType: smaller.mime });
    } else {
      omitted++;
    }
  }
  return { images: out, omitted };
}
