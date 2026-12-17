import type { IpcMainInvokeEvent, NativeImage } from 'electron';

import {
  MAX_CLIPBOARD_PNG_BYTES,
  MAX_CLIPBOARD_PNG_EDGE,
  MAX_CLIPBOARD_PNG_PIXELS,
  type ReadImageFromClipboardResult,
} from '../shared/pngClipboard.js';
import { createLogger } from './logger.js';
import { requireObject, throwIpcError } from './utils/ipcValidate.js';

const log = createLogger('clipboard');

function safeClipboardErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]{1,48}$/.test(code)) {
      return code;
    }
  }
  return 'NATIVE_READ_FAILED';
}

interface PngClipboardDependencies {
  assertTrustedSender: (event: IpcMainInvokeEvent) => void;
  decode: (bytes: Buffer) => NativeImage;
  write: (data: { image: NativeImage; text?: string }) => void;
}

interface ReadClipboardImageDependencies {
  assertTrustedSender: (event: IpcMainInvokeEvent) => void;
  assertFocusedSender: (event: IpcMainInvokeEvent) => void;
  readPng: () => Uint8Array | null | Promise<Uint8Array | null>;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  onReadError?: (error: unknown) => void;
}

const DEFAULT_READ_RETRY_DELAYS_MS: readonly number[] = [40, 80];

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readImageFromClipboard(
  event: IpcMainInvokeEvent,
  input: unknown,
  deps: ReadClipboardImageDependencies,
): Promise<ReadImageFromClipboardResult | null> {
  deps.assertTrustedSender(event);
  deps.assertFocusedSender(event);
  if (input !== undefined) {
    throwIpcError('INVALID_PARAMS', 'Unexpected clipboard read arguments');
  }
  const retryDelays = deps.retryDelaysMs ?? DEFAULT_READ_RETRY_DELAYS_MS;
  const sleep = deps.sleep ?? defaultSleep;
  let lastError: unknown;
  let hadError = false;

  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    if (attempt > 0) {
      await sleep(retryDelays[attempt - 1]!);
      deps.assertTrustedSender(event);
      deps.assertFocusedSender(event);
    }
    let raw: Uint8Array | null;
    try {
      raw = await deps.readPng();
      hadError = false;
    } catch (error) {
      hadError = true;
      lastError = error;
      continue;
    }
    if (raw && raw.byteLength > 0) {
      if (raw.byteLength > MAX_CLIPBOARD_PNG_BYTES) {
        throwIpcError('INVALID_PARAMS', 'Clipboard image exceeds size limit');
      }
      const buffer = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      return { buffer, mimeType: 'image/png' };
    }
  }

  if (hadError) {
    if (deps.onReadError) {
      deps.onReadError(lastError);
    } else {
      log.warn(`clipboard:read-image stage=read code=${safeClipboardErrorCode(lastError)}`);
    }
    throwIpcError('INTERNAL', 'Unable to read image from clipboard');
  }
  return null;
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
  if (
    !width ||
    !height ||
    width > MAX_CLIPBOARD_PNG_EDGE ||
    height > MAX_CLIPBOARD_PNG_EDGE ||
    width * height > MAX_CLIPBOARD_PNG_PIXELS
  ) {
    throwIpcError('INVALID_PARAMS', 'Clipboard PNG dimensions exceed export limits');
  }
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
