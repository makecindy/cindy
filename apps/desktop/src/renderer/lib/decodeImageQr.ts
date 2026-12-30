import { resolveImageQrCode, type ImageQrResolution } from '@cindy/maker-shared/image-qr-code';
import { createOwnerScopedLruCache } from './ownerScopedCache';
import { isImageBytesReachable, loadImageSourceBase64 } from './annotationBurnIn';

const cache = createOwnerScopedLruCache<string, Promise<ImageQrResolution | null>>(128);
const MAX_CACHE_KEY_LENGTH = 64 * 1024;

async function decodeInWorker(pixels: ImageData): Promise<string | null> {
  const worker = new Worker(new URL('./imageQr.worker.ts', import.meta.url), { type: 'module' });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string | null>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('QR_WORKER_TIMEOUT')), 5000);
      worker.onmessage = (event: MessageEvent<string | null>) => resolve(event.data);
      worker.onerror = reject;
      worker.onmessageerror = reject;
      worker.postMessage(pixels);
    });
  } finally {
    clearTimeout(timeout);
    worker.terminate();
  }
}

async function decodePixels(pixels: ImageData): Promise<string | null> {
  try {
    return await decodeInWorker(pixels);
  } catch {
    const { default: jsQR } = await import('jsqr');
    return jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'attemptBoth' })?.data ?? null;
  }
}

async function readImage(src: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

function drawPixels(image: HTMLImageElement, scale: number): ImageData {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('CANVAS_UNAVAILABLE');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

function initialScale(image: HTMLImageElement): number {
  return Math.min(1, 1400 / Math.max(image.naturalWidth, image.naturalHeight));
}

async function scan(src: string): Promise<ImageQrResolution | null> {
  let image: HTMLImageElement;
  let pixels: ImageData;
  try {
    image = await readImage(src);
    pixels = drawPixels(image, initialScale(image));
  } catch (error) {
    if (!isImageBytesReachable(src) || src.startsWith('data:')) throw error;
    const { base64, mimeType } = await loadImageSourceBase64(src);
    image = await readImage(`data:${mimeType};base64,${base64}`);
    pixels = drawPixels(image, initialScale(image));
  }
  const result = resolveImageQrCode(await decodePixels(pixels), 'desktop');
  if (result || initialScale(image) === 1) return result;
  const { naturalWidth: width, naturalHeight: height } = image;
  const scale = Math.min(1, 8192 / Math.max(width, height), Math.sqrt(4_000_000 / (width * height)));
  return resolveImageQrCode(await decodePixels(drawPixels(image, scale)), 'desktop');
}

export function decodeImageQr(src: string): Promise<ImageQrResolution | null> {
  const cached = cache.get(src);
  if (cached) return cached;
  const pending = scan(src).catch(() => {
    if (cache.get(src) === pending) cache.delete(src);
    return null;
  });
  if (src.length <= MAX_CACHE_KEY_LENGTH) cache.set(src, pending);
  return pending;
}
