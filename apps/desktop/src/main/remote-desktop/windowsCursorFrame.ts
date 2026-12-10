import { isRemoteDesktopCursor, type RemoteDesktopCursor } from '@cindy/device-link';
import { isStrictBase64Chars } from '@cindy/maker-shared';
import type { NativeCaptureFrame, NativeUnchangedFrame } from '../../shared/remoteDesktop';

type EncodeCursor = (bgra: Buffer, size: { width: number; height: number }) => Buffer;
const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

function cursorPng(
  raw: Record<string, unknown>,
  width: number,
  height: number,
  encode: EncodeCursor,
) {
  if (typeof raw.png === 'string') {
    if (raw.png.length < 44 || raw.png.length > 65536 || raw.png.length % 4 !== 0) return null;
    const header = Buffer.from(raw.png.slice(0, 32), 'base64');
    return header.length === 24 &&
      header.subarray(0, 16).equals(pngHeader) &&
      header.readUInt32BE(16) === width &&
      header.readUInt32BE(20) === height
      ? raw.png
      : null;
  }
  const { bgra } = raw;
  const bytes = width * height * 4;
  if (
    typeof bgra !== 'string' ||
    bgra.length !== Math.ceil(bytes / 3) * 4 ||
    !isStrictBase64Chars(bgra)
  )
    return null;
  const pixels = Buffer.from(bgra, 'base64');
  if (pixels.length !== bytes) return null;
  const png = encode(pixels, { width, height });
  return png.length <= 49152 ? png.toString('base64') : null;
}

function decodeCursor(
  frame: Record<string, unknown>,
  scaleFactor: number,
  encode: EncodeCursor,
): RemoteDesktopCursor | null {
  if (!('cursor' in frame) || !frame.cursor || typeof frame.cursor !== 'object') return null;
  const raw = frame.cursor as Record<string, unknown>;
  const { width, height } = raw;
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    width > 256 ||
    height < 1 ||
    height > 256
  )
    return null;
  const geometry = [raw.x, raw.y, raw.hotX, raw.hotY];
  if (
    !geometry.every((value) => typeof value === 'number' && Number.isFinite(value)) ||
    typeof raw.visible !== 'boolean'
  )
    return null;
  const x = raw.x as number,
    y = raw.y as number,
    hotX = raw.hotX as number,
    hotY = raw.hotY as number;
  if (x < 0 || x > 1 || y < 0 || y > 1 || hotX < 0 || hotX > width || hotY < 0 || hotY > height)
    return null;
  try {
    const png = cursorPng(raw, width, height, encode);
    if (!png) return null;
    const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
    const cursor = {
      visible: raw.visible,
      x,
      y,
      width: width / scale,
      height: height / scale,
      hotX: hotX / scale,
      hotY: hotY / scale,
      png,
      ...(typeof raw.shape === 'string' && raw.shape.length <= 32 ? { shape: raw.shape } : {}),
    };
    return isRemoteDesktopCursor(cursor) ? cursor : null;
  } catch {
    return null;
  }
}

export function decodeWindowsCursorFrame(
  text: string,
  scaleFactor: number,
  encode: EncodeCursor,
): string | NativeCaptureFrame | NativeUnchangedFrame {
  if (text.length <= 240000 && isStrictBase64Chars(text)) return text;
  if (text.length > 1_750_000) throw new Error('INVALID_CURSOR_FRAME');
  const frame: unknown = JSON.parse(text);
  if (!frame || typeof frame !== 'object' || Array.isArray(frame))
    throw new Error('INVALID_CURSOR_FRAME');
  const record = frame as Record<string, unknown>;
  if (record.same === true) {
    return { unchanged: true, cursor: decodeCursor(record, scaleFactor, encode) };
  }
  if (
    typeof record.jpeg !== 'string' ||
    record.jpeg.length > 1_333_336 ||
    !isStrictBase64Chars(record.jpeg)
  )
    throw new Error('INVALID_CURSOR_FRAME');
  const cursor = decodeCursor(record, scaleFactor, encode);
  const change = record.change;
  return typeof change === 'number' && Number.isFinite(change) && change >= 0 && change <= 1
    ? { jpeg: record.jpeg, cursor, change }
    : { jpeg: record.jpeg, cursor };
}
