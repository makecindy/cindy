import { isCanonicalBase64, parseBase64DataUrl } from '@cindy/maker-shared';
import { getSharp } from '../utils/lazySharp.js';
import { desktopAnthropicImageCodec } from '../maker-host/anthropic-image-codec.js';
import { EvaluationError } from './errors.js';

export const MAX_BYTES = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface EvaluationContext {
  sessionId?: string;
  signal?: AbortSignal;
  readImage(ref: string): Promise<Buffer>;
  assertCurrent(): void;
}
export async function prepareState(state: unknown, context: EvaluationContext, model: string): Promise<unknown> {
  if (!Array.isArray(state)) return state;
  const requiresMinEdge = model.startsWith('typesafe/');
  let count = 0;
  let total = 0;
  const result: unknown[] = [];
  for (const item of state) {
    if (!item || typeof item !== 'object' || item.type !== 'image_url') { result.push(item); continue; }
    if (++count > 16 || typeof item.image_url?.url !== 'string') throw new EvaluationError('INVALID_INPUT', '单次最多 16 张图片，图片必须提供地址');
    context.assertCurrent();
    const bytes = await context.readImage(item.image_url.url);
    total += bytes.length;
    if (total > MAX_BYTES) throw new EvaluationError('INVALID_INPUT', '图片总大小超过 32 MiB');
    const sharp = getSharp();
    const metadata = await sharp(bytes, { limitInputPixels: 100_000_000 }).metadata();
    if (!metadata.width || !metadata.height) throw new EvaluationError('INVALID_INPUT', '图片尺寸无效');
    if (requiresMinEdge && Math.min(metadata.width, metadata.height) < 256) {
      throw new EvaluationError('INVALID_INPUT', '此模型要求图片的每边至少为 256 像素');
    }
    const image = await desktopAnthropicImageCodec.normalize({ data: bytes.toString('base64'), mediaType: '',
      maxEdge: 1568, qualities: [85, 70, 55, 40], hardCap: 8 * 1024 * 1024,
      allowedMediaTypes: ['image/png', 'image/jpeg'] });
    if (!image) throw new EvaluationError('INVALID_INPUT', '图片无法解码');
    if (requiresMinEdge) {
      const normalized = await sharp(Buffer.from(image.data, 'base64')).metadata();
      if (Math.min(normalized.width ?? 0, normalized.height ?? 0) < 256) throw new EvaluationError('INVALID_INPUT', '图片缩放后短边不足 256 像素，请裁剪后重试');
    }
    result.push({ ...item, image_url: { ...item.image_url, url: `data:${image.mediaType};base64,${image.data}` } });
  }
  return result;
}
export async function responseJson(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new Error('Response too large'); }
      chunks.push(next.value);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    let value: unknown;
    try { value = JSON.parse(text); }
    catch { if (!response.ok) return { error: { message: text.slice(0, 1000) } }; throw new Error('Invalid response'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid response');
    return value as Record<string, unknown>;
  } finally { reader.releaseLock(); }
}
export async function readInlineDecisionImage(ref: string): Promise<Buffer> {
  const parsed = parseBase64DataUrl(ref, /^data:image\/(?:png|jpeg);base64$/);
  if (!parsed || !isCanonicalBase64(parsed.payload)) {
    throw new EvaluationError('INVALID_INPUT', '远程图片必须提供有效的内嵌 PNG 或 JPEG');
  }
  return Buffer.from(parsed.payload, 'base64');
}
