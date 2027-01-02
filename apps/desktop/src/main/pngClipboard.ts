import type { IpcMainInvokeEvent, NativeImage } from 'electron';

import {
  MAX_CLIPBOARD_PNG_BYTES,
  MAX_CLIPBOARD_PNG_EDGE,
  MAX_CLIPBOARD_PNG_PIXELS,
} from '../shared/pngClipboard.js';
import { createLogger } from './logger.js';
import { requireObject, throwIpcError } from './utils/ipcValidate.js';

interface PngClipboardDependencies {
  assertTrustedSender: (event: IpcMainInvokeEvent) => void;
  decode: (bytes: Buffer) => NativeImage;
  write: (data: { image: NativeImage; text?: string }) => void;
}

const log = createLogger('clipboard');

function validatePngDimensions(width: number, height: number) {
  if (
    !width ||
    !height ||
    width > MAX_CLIPBOARD_PNG_EDGE ||
    height > MAX_CLIPBOARD_PNG_EDGE ||
    width * height > MAX_CLIPBOARD_PNG_PIXELS
  ) {
    throwIpcError('INVALID_PARAMS', 'Clipboard PNG dimensions exceed export limits');
  }
}

export function readImageFromClipboard(
  event: IpcMainInvokeEvent,
  args: readonly unknown[],
  deps: {
    assertTrustedSender: (event: IpcMainInvokeEvent) => void;
    isFocusedSender: (event: IpcMainInvokeEvent) => boolean;
    readImage: () => NativeImage;
  },
): ArrayBuffer | null {
  deps.assertTrustedSender(event);
  if (!deps.isFocusedSender(event)) throwIpcError('PERMISSION_DENIED', 'Window is not focused');
  if (args.length) throwIpcError('INVALID_PARAMS', 'Unexpected clipboard read arguments');
  try {
    const image = deps.readImage();
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize(1);
    validatePngDimensions(width, height);
    const png = image.toPNG({ scaleFactor: 1 });
    if (!png.byteLength || png.byteLength > MAX_CLIPBOARD_PNG_BYTES) return null;
    return Uint8Array.from(png).buffer;
  } catch {
    log.warn('clipboard:read-image stage=read code=NATIVE_READ_FAILED');
    return null;
  }
}

export function copyPngToClipboard(
  event: IpcMainInvokeEvent,
  input: unknown,
  deps: PngClipboardDependencies,
): void {
  deps.assertTrustedSender(event);
  const { png, plainText } = requireObject(input);
  if (
    !(png instanceof ArrayBuffer) ||
    png.byteLength < 33 ||
    png.byteLength > MAX_CLIPBOARD_PNG_BYTES
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid clipboard PNG size');
  }
  if (
    plainText !== undefined &&
    (typeof plainText !== 'string' || plainText.length > 4 * 1024 * 1024)
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid clipboard text');
  }
  const bytes = Buffer.from(png);
  if (
    bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('ascii', 12, 16) !== 'IHDR'
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid clipboard PNG');
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  validatePngDimensions(width, height);
  let image: NativeImage;
  try {
    image = deps.decode(bytes);
  } catch {
    throwIpcError('INVALID_PARAMS', 'Invalid clipboard PNG data');
  }
  if (image.isEmpty()) throwIpcError('INVALID_PARAMS', 'Invalid clipboard PNG data');
  const size = image.getSize();
  if (size.width !== width || size.height !== height) {
    throwIpcError('INVALID_PARAMS', 'Unexpected clipboard PNG dimensions');
  }
  try {
    deps.write({ image, ...(plainText ? { text: plainText } : {}) });
  } catch {
    throwIpcError('INTERNAL', 'Unable to write PNG to clipboard');
  }
}
