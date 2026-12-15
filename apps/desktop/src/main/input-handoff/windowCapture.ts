import { nativeImage, screen, systemPreferences, type NativeImage } from 'electron';
import { photographMacWindow } from '../remote-desktop/nativeCapture.js';
import { INPUT_HANDOFF_PICTURE_MAX_BYTES } from '@cindy/device-link';
import type { FoundQr, WindowCapture, WindowCaptureError } from './types.js';

const MAX_SIDE = 1400;
const QUALITIES = [72, 60, 48, 38];

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function fitJpeg(image: NativeImage): { jpeg: Buffer; width: number; height: number } | null {
  let current = image;
  const size = current.getSize();
  if (Math.max(size.width, size.height) > MAX_SIDE) {
    current = size.width >= size.height
      ? current.resize({ width: MAX_SIDE, quality: 'good' })
      : current.resize({ height: MAX_SIDE, quality: 'good' });
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const quality of QUALITIES) {
      const jpeg = current.toJPEG(quality);
      if (jpeg.length <= INPUT_HANDOFF_PICTURE_MAX_BYTES) {
        const { width, height } = current.getSize();
        return { jpeg, width, height };
      }
      jpeg.fill(0);
    }
    const { width } = current.getSize();
    current = current.resize({ width: Math.max(320, Math.round(width * 0.7)), quality: 'good' });
  }
  return null;
}

async function photographWindow(
  frame: number[],
  windowId: number,
): Promise<{ image: NativeImage; area: number[] } | { error: WindowCaptureError }> {
  if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted')
    return { error: 'permission' };
  const [x, y, w, h] = frame;
  if (!(w >= 8 && h >= 8)) return { error: 'unavailable' };
  const display = screen.getDisplayMatching({ x, y, width: w, height: h });
  const jpeg = await photographMacWindow(String(display.id), windowId).catch(() => null);
  if (!jpeg) return { error: 'unavailable' };
  const image = nativeImage.createFromBuffer(jpeg);
  jpeg.fill(0);
  if (image.isEmpty()) return { error: 'unavailable' };
  return { image, area: [...frame] };
}

export async function captureWindowArea(
  frame: number[],
  windowId: number,
): Promise<WindowCapture | { error: WindowCaptureError }> {
  const shot = await photographWindow(frame, windowId);
  if ('error' in shot) return shot;
  const fitted = fitJpeg(shot.image);
  if (!fitted) return { error: 'unavailable' };
  return { ...fitted, area: shot.area, windowFrame: [...frame] };
}

export interface DetectedQr {
  text: string;
  box: number[];
}

const QR_MAX_SIDE = 720;

export function qrCrop(box: number[], size: { width: number; height: number }): Rect | null {
  const [bx, by, bw, bh] = box;
  if (![bx, by, bw, bh].every((n) => Number.isFinite(n)) || bw <= 0 || bh <= 0) return null;
  const margin = Math.max(bw * size.width, bh * size.height) * 0.12;
  const left = Math.max(0, Math.floor(bx * size.width - margin));
  const top = Math.max(0, Math.floor(by * size.height - margin));
  const right = Math.min(size.width, Math.ceil((bx + bw) * size.width + margin));
  const bottom = Math.min(size.height, Math.ceil((by + bh) * size.height + margin));
  if (right - left < 16 || bottom - top < 16) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function pickQr(codes: DetectedQr[]): DetectedQr | null {
  let best: DetectedQr | null = null;
  for (const code of codes) {
    if (!best || code.box[2] * code.box[3] > best.box[2] * best.box[3]) best = code;
  }
  return best;
}

export async function cutQrFromImage(
  image: NativeImage,
  detect: (jpeg: Buffer) => Promise<DetectedQr[] | null>,
): Promise<{ text: string; jpeg: Buffer; width: number; height: number; cut: Rect; size: { width: number; height: number } } | null | { error: WindowCaptureError }> {
  const scan = image.toJPEG(90);
  let codes: DetectedQr[] | null;
  try {
    codes = await detect(scan);
  } finally {
    scan.fill(0);
  }
  if (!codes) return { error: 'unavailable' };
  const code = pickQr(codes);
  if (!code) return null;
  const size = image.getSize();
  const cut = qrCrop(code.box, size);
  if (!cut) return null;
  let cropped = image.crop(cut);
  if (Math.max(cut.width, cut.height) > QR_MAX_SIDE) cropped = cropped.resize({ width: QR_MAX_SIDE, quality: 'good' });
  const fitted = fitJpeg(cropped);
  if (!fitted) return null;
  return { text: code.text, ...fitted, cut, size };
}

export async function captureWindowQr(
  frame: number[],
  windowId: number,
  detect: (jpeg: Buffer) => Promise<DetectedQr[] | null>,
): Promise<FoundQr | null | { error: WindowCaptureError }> {
  const shot = await photographWindow(frame, windowId);
  if ('error' in shot) return shot;
  const found = await cutQrFromImage(shot.image, detect);
  if (!found || 'error' in found) return found;
  const { cut, size } = found;
  const [x, y, w, h] = shot.area;
  return {
    text: found.text,
    capture: {
      jpeg: found.jpeg,
      width: found.width,
      height: found.height,
      area: [x + (cut.x / size.width) * w, y + (cut.y / size.height) * h, (cut.width / size.width) * w, (cut.height / size.height) * h],
      windowFrame: [...frame],
    },
  };
}
