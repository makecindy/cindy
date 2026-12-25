import { promises as fsp } from 'node:fs';

import { createLogger } from '../logger.js';

const log = createLogger('file-browser/thumbnail');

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
    log.warn('sharp unavailable, file thumbnails disabled', {
      error: err instanceof Error ? err.message : String(err),
    });
    sharpInstance = null;
  }
  return sharpInstance;
}

const THUMB_MAX_INPUT_BYTES = 48 * 1024 * 1024;
const THUMB_MAX_EDGE_PX = 256;
const THUMB_WEBP_QUALITY = 70;
const TIMEOUT_MS = 5_000;

export type FileThumbnailResult =
  | { ok: true; dataBase64: string; mimeType: 'image/webp'; width: number; height: number }
  | { ok: false; code: 'THUMB_UNSUPPORTED' | 'THUMB_TOO_LARGE' | 'THUMB_FAILED'; message?: string };

export async function generateFileThumbnail(absPath: string): Promise<FileThumbnailResult> {
  const sharp = loadSharp();
  if (!sharp) return { ok: false, code: 'THUMB_UNSUPPORTED', message: 'sharp unavailable' };

  let input: Buffer;
  try {
    const st = await fsp.stat(absPath);
    if (!st.isFile()) return { ok: false, code: 'THUMB_FAILED', message: 'not a file' };
    if (st.size > THUMB_MAX_INPUT_BYTES) {
      return { ok: false, code: 'THUMB_TOO_LARGE', message: `input ${st.size} bytes` };
    }
    input = await fsp.readFile(absPath);
  } catch (err) {
    return { ok: false, code: 'THUMB_FAILED', message: String(err) };
  }

  const work = (async (): Promise<FileThumbnailResult> => {
    const out = await sharp(input, { failOn: 'none' })
      .rotate()
      .resize({
        width: THUMB_MAX_EDGE_PX,
        height: THUMB_MAX_EDGE_PX,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: THUMB_WEBP_QUALITY })
      .toBuffer({ resolveWithObject: true });
    return {
      ok: true,
      dataBase64: out.data.toString('base64'),
      mimeType: 'image/webp',
      width: out.info.width,
      height: out.info.height,
    };
  })().catch((err): FileThumbnailResult => ({
    ok: false,
    code: 'THUMB_FAILED',
    message: err instanceof Error ? err.message : String(err),
  }));

  const timeout = new Promise<'timeout'>((resolve) => {
    setTimeout(() => resolve('timeout'), TIMEOUT_MS).unref?.();
  });

  const result = await Promise.race([work, timeout]);
  if (result === 'timeout') {
    log.warn('file thumbnail timeout', { absPath, timeoutMs: TIMEOUT_MS });
    return { ok: false, code: 'THUMB_FAILED', message: 'timeout' };
  }
  return result;
}
