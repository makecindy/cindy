import { createLogger } from '../logger.js';

const log = createLogger('inlineImageCompressor');

type SharpModule = (typeof import('sharp'))['default'];
let sharpInstance: SharpModule | null = null;
let sharpLoadAttempted = false;

function loadSharp(): SharpModule | null {
  if (sharpLoadAttempted) return sharpInstance;
  sharpLoadAttempted = true;
  try {
    const req: NodeJS.Require =
      typeof require !== 'undefined' ? require : (eval('require') as NodeJS.Require);
    sharpInstance = req('sharp') as SharpModule;
  } catch (err) {
    log.warn('sharp unavailable, inline image compression disabled', {
      error: err instanceof Error ? err.message : String(err),
    });
    sharpInstance = null;
  }
  return sharpInstance;
}

export type ImageCompressionStep = { maxEdgePx: number; webpQuality: number };

const LADDER: ReadonlyArray<ImageCompressionStep> = [
  { maxEdgePx: 1280, webpQuality: 78 },
  { maxEdgePx: 1024, webpQuality: 65 },
  { maxEdgePx: 800, webpQuality: 55 },
  { maxEdgePx: 640, webpQuality: 45 },
];

const TIMEOUT_MS = 5_000;

export async function isDecodableInlineImage(buffer: Buffer): Promise<boolean> {
  const sharp = loadSharp();
  if (!sharp) return false;
  try {
    await sharp(buffer, { failOn: 'warning' }).resize(1, 1).raw().toBuffer();
    return true;
  } catch {
    return false;
  }
}

export async function compressInlineImage(
  buffer: Buffer,
  mime: string,
  opts: { targetBytes: number; ladder?: ReadonlyArray<ImageCompressionStep>; timeoutMs?: number },
): Promise<{ buffer: Buffer; mime: string } | null> {
  if (buffer.byteLength <= opts.targetBytes) return null;

  const sharp = loadSharp();
  if (!sharp) return null;

  const work = (async (): Promise<{ buffer: Buffer; mime: string } | null> => {
    let smallest: Buffer | null = null;
    for (const step of opts.ladder ?? LADDER) {
      const out = await sharp(buffer, { failOn: 'none' })
        .rotate()
        .resize({
          width: step.maxEdgePx,
          height: step.maxEdgePx,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: step.webpQuality })
        .toBuffer();
      if (out.byteLength <= opts.targetBytes) {
        return { buffer: out, mime: 'image/webp' };
      }
      if (!smallest || out.byteLength < smallest.byteLength) smallest = out;
    }
    if (smallest && smallest.byteLength < buffer.byteLength) {
      log.warn('inline image still over target after full ladder, using smallest', {
        originalBytes: buffer.byteLength,
        smallestBytes: smallest.byteLength,
        targetBytes: opts.targetBytes,
      });
      return { buffer: smallest, mime: 'image/webp' };
    }
    return null;
  })();

  const timeout = new Promise<'timeout'>((resolve) => {
    setTimeout(() => resolve('timeout'), opts.timeoutMs ?? TIMEOUT_MS).unref?.();
  });

  try {
    const result = await Promise.race([work, timeout]);
    if (result === 'timeout') {
      log.warn('inline image compression timeout, inlining original', {
        bytes: buffer.byteLength,
        mime,
        timeoutMs: TIMEOUT_MS,
      });
      return null;
    }
    return result;
  } catch (err) {
    log.warn('inline image compression failed, inlining original', {
      bytes: buffer.byteLength,
      mime,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
