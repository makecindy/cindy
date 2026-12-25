import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

import {
  AWAY_GUARD_CUSTOM_IMAGE_FILE,
  isAwayGuardCustomImageFileName,
  type AwayGuardAppearance,
  type AwayGuardCover,
} from '../shared/awayGuard.js';
import { prepareWallpaperImage } from './appearance/wallpaperImageCore.js';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { getSharp } from './utils/lazySharp.js';
import { readBoundedFileNoFollow, readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

export const AWAY_GUARD_IMAGE_MAX_FILE_BYTES = 20 * 1024 * 1024;
const AWAY_GUARD_IMAGE_MAX_PIXELS = 40_000_000;
const AWAY_GUARD_IMAGE_MAX_SIDE = 8192;
const AWAY_GUARD_COVER_MAX_URL_LENGTH = 2 * 1024 * 1024 - 4096;
const AWAY_GUARD_COVER_SHRINK_STEPS = [
  { side: 3840, quality: 80 },
  { side: 2560, quality: 75 },
  { side: 1920, quality: 70 },
  { side: 1280, quality: 60 },
] as const;
const AWAY_GUARD_IMAGE_DIR = 'away-guard';
let validatedImage: { digest: string; dataUrl: string } | null = null;

function awayGuardImagePath(): string {
  return path.join(
    resolveBusinessUserDataDir(app.getPath('userData')),
    AWAY_GUARD_IMAGE_DIR,
    AWAY_GUARD_CUSTOM_IMAGE_FILE,
  );
}

const coverDataUrl = (bytes: Buffer): string => `data:image/webp;base64,${bytes.toString('base64')}`;

const fitsCoverPage = (dataUrl: string): boolean =>
  dataUrl.length <= AWAY_GUARD_COVER_MAX_URL_LENGTH &&
  encodeURIComponent(dataUrl).length <= AWAY_GUARD_COVER_MAX_URL_LENGTH;

async function prepareCoverImage(source: Buffer): Promise<Buffer> {
  const prepared = await prepareWallpaperImage(source);
  if (fitsCoverPage(coverDataUrl(prepared))) return prepared;
  for (const { side, quality } of AWAY_GUARD_COVER_SHRINK_STEPS) {
    const smaller = await getSharp()(prepared)
      .flatten({ background: '#000' })
      .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
      .webp({ quality })
      .toBuffer();
    if (fitsCoverPage(coverDataUrl(smaller))) return smaller;
  }
  throw new Error('Privacy screen image cannot be reduced enough');
}

export async function importAwayGuardCustomImage(sourcePath: string): Promise<void> {
  let source: Buffer | null = null;
  try {
    source = await readBoundedFileNoFollow(sourcePath, AWAY_GUARD_IMAGE_MAX_FILE_BYTES, {
      nonBlocking: true,
    });
  } catch {
    source = null;
  }
  if (!source) {
    throwIpcError(
      'INVALID_PARAMS',
      'Choose a PNG, JPEG, or WebP image up to 20 MB and 40 megapixels',
    );
  }
  let prepared: Buffer;
  try {
    prepared = await prepareCoverImage(source);
  } catch {
    throwIpcError(
      'INVALID_PARAMS',
      'Choose a valid PNG, JPEG, or WebP image up to 20 MB and 40 megapixels',
    );
  }
  const target = awayGuardImagePath();
  try {
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  } catch {
    throwIpcError('INTERNAL', 'Could not save the privacy screen image');
  }
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, prepared, { mode: 0o600 });
    await fs.promises.rename(temporary, target);
  } catch {
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
    throwIpcError('INTERNAL', 'Could not save the privacy screen image');
  }
}

export function removeAwayGuardCustomImage(): void {
  const target = awayGuardImagePath();
  try {
    fs.unlinkSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
}

function webpDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 20 || bytes.length > AWAY_GUARD_IMAGE_MAX_FILE_BYTES) return null;
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) return null;
  let firstChunk: { fourcc: string; size: number } | null = null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const fourcc = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const next = offset + 8 + size + (size & 1);
    if (size < 0 || next > bytes.length) return null;
    firstChunk ??= { fourcc, size };
    offset = next;
  }
  if (offset !== bytes.length || !firstChunk) return null;
  const { fourcc, size } = firstChunk;
  const data = 20;
  if (fourcc === 'VP8X') {
    if (size < 10 || data + 10 > bytes.length) return null;
    return {
      width: 1 + bytes.readUIntLE(data + 4, 3),
      height: 1 + bytes.readUIntLE(data + 7, 3),
    };
  }
  if (fourcc === 'VP8L') {
    if (size < 5 || data + 5 > bytes.length || bytes[data] !== 0x2f) return null;
    const bits = bytes.readUInt32LE(data + 1);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (fourcc === 'VP8 ') {
    if (
      size < 10 ||
      data + 10 > bytes.length ||
      bytes[data + 3] !== 0x9d ||
      bytes[data + 4] !== 0x01 ||
      bytes[data + 5] !== 0x2a
    ) {
      return null;
    }
    return {
      width: bytes.readUInt16LE(data + 6) & 0x3fff,
      height: bytes.readUInt16LE(data + 8) & 0x3fff,
    };
  }
  return null;
}

export async function readAwayGuardCustomImageDataUrl(
  fileName: string | null | undefined,
): Promise<string | null> {
  if (!isAwayGuardCustomImageFileName(fileName)) return null;
  let bytes: Buffer | null = null;
  try {
    bytes = readBoundedFileNoFollowSync(awayGuardImagePath(), AWAY_GUARD_IMAGE_MAX_FILE_BYTES);
  } catch {
    return null;
  }
  if (!bytes) return null;
  const dimensions = webpDimensions(bytes);
  if (
    !dimensions ||
    dimensions.width < 1 ||
    dimensions.height < 1 ||
    dimensions.width > AWAY_GUARD_IMAGE_MAX_SIDE ||
    dimensions.height > AWAY_GUARD_IMAGE_MAX_SIDE ||
    dimensions.width * dimensions.height > AWAY_GUARD_IMAGE_MAX_PIXELS
  ) {
    return null;
  }
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  if (validatedImage?.digest === digest) return validatedImage.dataUrl;
  const dataUrl = coverDataUrl(bytes);
  if (!fitsCoverPage(dataUrl)) return null;
  try {
    await getSharp()(bytes, {
      limitInputPixels: AWAY_GUARD_IMAGE_MAX_PIXELS,
      animated: false,
    })
      .raw()
      .toBuffer();
  } catch {
    return null;
  }
  validatedImage = { digest, dataUrl };
  return dataUrl;
}

export async function resolveAwayGuardCover(settings: {
  awayGuardAppearance: AwayGuardAppearance;
  awayGuardCustomImage?: string | null;
}): Promise<AwayGuardCover> {
  const customImageDataUrl = await readAwayGuardCustomImageDataUrl(settings.awayGuardCustomImage ?? null);
  if (settings.awayGuardAppearance === 'custom') {
    return customImageDataUrl
      ? { appearance: 'custom', customImageDataUrl }
      : { appearance: 'default', customImageDataUrl: null };
  }
  return { appearance: settings.awayGuardAppearance, customImageDataUrl };
}
