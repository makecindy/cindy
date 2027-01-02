import type { OneShotPart } from '@cindy/maker-core';
import { GHOST_ONESHOT_TEXT_MAX_PROMPT_CHARS } from '../../shared/ghost.js';
import { MAX_BYTES, readInlineDecisionImage } from '../cindy-evaluate/decisionInput.js';
import { desktopAnthropicImageCodec } from '../maker-host/anthropic-image-codec.js';

export function parseOneshotParts(value: unknown[]): OneShotPart[] | null {
  if (value.length > 64) return null;
  const parts: OneShotPart[] = [];
  let textLength = 0;
  let images = 0;
  let size = 0;
  for (const item of value) {
    if (!item || typeof item !== 'object' || !('type' in item)) return null;
    if (item.type === 'text' && 'text' in item && typeof item.text === 'string') {
      textLength += item.text.length;
      if (textLength > GHOST_ONESHOT_TEXT_MAX_PROMPT_CHARS || !item.text.trim()) return null;
      parts.push({ type: 'text', text: item.text });
    } else if (item.type === 'image_url' && 'image_url' in item) {
      const ref = item.image_url;
      if (!ref || typeof ref !== 'object' || !('url' in ref) || typeof ref.url !== 'string') return null;
      size += ref.url.length;
      if (++images > 16 || size > MAX_BYTES || !/^data:image\/(png|jpeg);base64,/.test(ref.url)) return null;
      parts.push({ type: 'image', url: ref.url });
    } else return null;
  }
  return images && textLength ? parts : null;
}

export async function normalizeOneshotImages(parts: OneShotPart[], current: () => boolean): Promise<boolean> {
  let size = 0;
  for (const part of parts) {
    if (part.type !== 'image') continue;
    if (!current()) return false;
    const bytes = await readInlineDecisionImage(part.url);
    const png = part.url.startsWith('data:image/png;');
    if (png ? bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' : bytes.toString('hex', 0, 3) !== 'ffd8ff') return false;
    const image = await desktopAnthropicImageCodec.normalize({
      data: bytes.toString('base64'), mediaType: '', maxEdge: 1568,
      qualities: [85, 70, 55, 40], hardCap: 5 * 1024 * 1024, allowedMediaTypes: ['image/png', 'image/jpeg'],
    });
    if (!image) return false;
    part.url = `data:${image.mediaType};base64,${image.data}`;
    size += part.url.length;
    if (size > MAX_BYTES) return false;
  }
  return true;
}
