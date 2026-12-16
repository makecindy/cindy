import {
  avatarCropDrawRect,
  avatarOutputSize,
  type AvatarCrop,
  type AvatarImageSize,
} from './avatarCropGeometry';

export interface AvatarSource {
  bitmap: ImageBitmap;
  size: AvatarImageSize;
  animatedWebp?: { dataUrl: string; byteLength: number };
}

export interface AvatarExport {
  blob: Blob;
  bytes: Uint8Array;
  mimeType: AvatarExportMime;
}

export type AvatarExportMime = 'image/png' | 'image/jpeg';

export const AVATAR_SOURCE_MAX_EDGE = 4096;
const JPEG_QUALITY = 0.92;

function decodeAvatarDataUrl(dataUrl: string) {
  const comma = dataUrl.indexOf(',');
  const header = dataUrl.slice(0, comma);
  const mime = /^data:([^;,]+)/.exec(header)?.[1] ?? 'application/octet-stream';
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const webpBytes = binary.startsWith('RIFF') && binary.startsWith('WEBP', 8) ? bytes : undefined;
  return { blob: new Blob([bytes], { type: mime }), webpBytes };
}

export function fitAvatarSourceSize(size: AvatarImageSize, maxEdge = AVATAR_SOURCE_MAX_EDGE) {
  const longEdge = Math.max(size.width, size.height);
  if (longEdge <= maxEdge) return size;
  const ratio = maxEdge / longEdge;
  return {
    width: Math.max(1, Math.round(size.width * ratio)),
    height: Math.max(1, Math.round(size.height * ratio)),
  };
}

function probeAvatarImageSize(blob: Blob): Promise<AvatarImageSize> {
  const url = URL.createObjectURL(blob);
  return new Promise<AvatarImageSize>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error('avatar image is not decodable'));
    img.src = url;
  }).finally(() => URL.revokeObjectURL(url));
}

async function hasWebpAnimation(bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  if (typeof ImageDecoder === 'undefined') return false;
  const decoder = new ImageDecoder({ data: bytes, type: 'image/webp' });
  try {
    await decoder.tracks.ready;
    return (decoder.tracks.selectedTrack?.frameCount ?? 0) > 1;
  } finally {
    decoder.close();
  }
}

export async function loadAvatarSource(
  dataUrl: string,
  options?: { detectAnimation?: boolean },
): Promise<AvatarSource> {
  const { blob, webpBytes } = decodeAvatarDataUrl(dataUrl);
  const animatedWebp = options?.detectAnimation && webpBytes && await hasWebpAnimation(webpBytes)
    ? { dataUrl: dataUrl.replace(/^data:[^;,]+/, 'data:image/webp'), byteLength: webpBytes.byteLength }
    : undefined;
  const bitmap = await decodeResizedImage(blob, AVATAR_SOURCE_MAX_EDGE);
  return { bitmap, size: { width: bitmap.width, height: bitmap.height }, animatedWebp };
}

export async function decodeResizedImage(blob: Blob, maxEdge: number): Promise<ImageBitmap> {
  const natural = await probeAvatarImageSize(blob);
  if (natural.width === 0 || natural.height === 0) {
    throw new Error('avatar image has no pixels');
  }
  const fitted = fitAvatarSourceSize(natural, maxEdge);
  return createImageBitmap(
    blob,
    fitted === natural
      ? { imageOrientation: 'from-image' }
      : {
          imageOrientation: 'from-image',
          resizeWidth: fitted.width,
          resizeHeight: fitted.height,
          resizeQuality: 'high',
        },
  );
}

export function drawAvatarCrop(
  ctx: CanvasRenderingContext2D,
  source: AvatarSource,
  crop: AvatarCrop,
  outSize: number,
) {
  const { sx, sy, sw, sh } = avatarCropDrawRect(crop);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.clearRect(0, 0, outSize, outSize);
  ctx.drawImage(source.bitmap, sx, sy, sw, sh, 0, 0, outSize, outSize);
}

export function hasTransparentPixel(rgba: Uint8ClampedArray) {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) return true;
  }
  return false;
}

export function avatarExportMime(rgba: Uint8ClampedArray): AvatarExportMime {
  return hasTransparentPixel(rgba) ? 'image/png' : 'image/jpeg';
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: AvatarExportMime): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('avatar encode failed'))),
      mime,
      mime === 'image/jpeg' ? JPEG_QUALITY : undefined,
    );
  });
}

export async function exportAvatarCrop(
  source: AvatarSource,
  crop: AvatarCrop,
): Promise<AvatarExport> {
  const outSize = avatarOutputSize(crop);
  const canvas = document.createElement('canvas');
  canvas.width = outSize;
  canvas.height = outSize;
  const ctx = canvas.getContext('2d', { colorSpace: 'srgb' });
  if (!ctx) throw new Error('avatar canvas unavailable');
  drawAvatarCrop(ctx, source, crop, outSize);
  const mimeType = avatarExportMime(ctx.getImageData(0, 0, outSize, outSize).data);
  const blob = await canvasToBlob(canvas, mimeType);
  return { blob, bytes: new Uint8Array(await blob.arrayBuffer()), mimeType };
}
