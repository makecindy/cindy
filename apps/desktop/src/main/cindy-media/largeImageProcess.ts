import sharp from 'sharp';
import {
  COMPOSER_IMAGE_PREVIEW_LONG_EDGE, LARGE_IMAGE_FIT_EDGE, LARGE_IMAGE_MAX_PIXELS,
  LARGE_IMAGE_THUMB_EDGE, detailRegion, type ImageDetail,
} from '../../shared/composerImagePreview.js';
import { fullDecodeBytes, progressiveDetailBytes, RENDER_OVERHEAD } from './largeImageMemory.js';
import { isProgressive444, progressiveJpegPreview } from './progressiveJpeg.js';

class InsufficientMemory extends Error {
  constructor() {
    super('Insufficient image decode budget');
  }
}

export interface LargeImageRequest {
  bytes: Uint8Array;
  detail?: ImageDetail;
  memoryLimit: number;
}

export interface LargeImageResult {
  fit: Uint8Array;
  hover?: Uint8Array;
  thumb?: Uint8Array;
}

export async function renderLargeImage({ bytes, detail, memoryLimit }: LargeImageRequest): Promise<LargeImageResult> {
  const input = sharp(bytes, { limitInputPixels: LARGE_IMAGE_MAX_PIXELS, sequentialRead: true });
  const metadata = await input.metadata();
  if (!['jpeg', 'png', 'webp'].includes(metadata.format) || (metadata.pages ?? 1) > 1) {
    throw new Error('Unsupported large image');
  }
  if (memoryLimit < RENDER_OVERHEAD) throw new InsufficientMemory();
  const fullLimit = fullDecodeBytes(metadata.width * metadata.height, detail);
  const image = input.autoOrient();
  if (detail) {
    const { width, height } = metadata.autoOrient;
    const region = detailRegion(detail, width, height);
    if (!region) throw new Error('Empty image region');
    const required = isProgressive444(metadata)
      ? Math.min(fullLimit, progressiveDetailBytes(width, height, region)) : fullLimit;
    if (memoryLimit < required) throw new InsufficientMemory();
    const step = 2 ** detail.level;
    const fit = await image.extract(region).resize({
      width: Math.ceil(region.width / step), height: Math.ceil(region.height / step), fit: 'fill',
    }).webp({ quality: 90 }).toBuffer();
    return { fit };
  }
  function inside(edge: number) {
    return { width: edge, height: edge, fit: 'inside' as const, withoutEnlargement: true };
  }
  const blocks = progressiveJpegPreview(bytes, metadata);
  if (!blocks && memoryLimit < fullLimit) throw new InsufficientMemory();
  const source = blocks ? sharp(blocks.data, { raw: blocks.raw }) : image;
  const { data, info } = await source.resize(inside(LARGE_IMAGE_FIT_EDGE)).raw().toBuffer({ resolveWithObject: true });
  const reduced = () => sharp(data, { raw: info });
  return {
    fit: await reduced().webp({ quality: 86 }).toBuffer(),
    hover: await reduced().resize(inside(COMPOSER_IMAGE_PREVIEW_LONG_EDGE)).webp().toBuffer(),
    thumb: await reduced().resize(inside(LARGE_IMAGE_THUMB_EDGE)).webp().toBuffer(),
  };
}

const port = process.parentPort;
if (port) {
  sharp.cache(false);
  sharp.concurrency(1);
  port.once('message', ({ data }: { data: LargeImageRequest }) => {
    const watch = setInterval(() => {
      if (process.memoryUsage.rss() > data.memoryLimit) process.kill(process.pid, 'SIGKILL');
    }, 75);
    void renderLargeImage(data).then(
      result => port.postMessage(result),
      error => port.postMessage(error instanceof InsufficientMemory ? 'insufficient-memory' : null),
    ).finally(() => clearInterval(watch));
  });
}
