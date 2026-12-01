import { validateBotAvatarBuffer } from './botAvatarBytes.js';
export { decodeBotAvatarImage, validateBotAvatarBuffer } from './botAvatarBytes.js';
import path from 'node:path';
import { app } from 'electron';
import { writeBlob } from '../../cindy-media/blobStore.desktop.js';
import { recordBlob, type LedgerDb } from '../../cindy-media/ledger.js';
import { toSdrAvatarImage } from '../../hdrAvatarToSdr.js';

import { BOT_AVATAR_MAX_BYTES } from '../../../shared/botAvatarValue.js';
export { BOT_AVATAR_MAX_BYTES };
/**
 * Shared upload/migration ingress; the caller atomically attaches the returned blob to the profile.
 * HDR uploads (local picker, phone, import) are stored as real SDR bytes; SDR bytes are unchanged.
 */
export async function storeTeammateAvatarImage(
  image: { buffer: Buffer; mimeType: string },
  db: LedgerDb,
  assertCurrent: () => void,
) {
  assertCurrent();
  validateBotAvatarBuffer(image.buffer);
  const sdr = await toSdrAvatarImage(image);
  assertCurrent();
  const written = await writeBlob({ buffer: sdr.buffer, mimeType: validateBotAvatarBuffer(sdr.buffer) });
  assertCurrent();
  await recordBlob({ hash: written.hash, ext: written.ext, mimeType: written.mimeType, bytes: written.bytes, isCache: false }, db);
  assertCurrent();
  return written;
}

/** The same bundled gallery used by the picker; no model or renderer is needed. */
export async function readDefaultTeammatePortrait(index: number): Promise<{ buffer: Buffer; mimeType: string }> {
  const { default: sharp } = await import('sharp');
  const root = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
  const image = sharp(path.join(root, 'teammate-portrait-gallery.png'));
  const { width, height } = await image.metadata();
  if (!width || !height || width < 5 || height < 5) throw new Error('Invalid buddy portrait gallery');
  const cell = Math.abs(Math.trunc(index)) % 25;
  const column = cell % 5;
  const row = Math.floor(cell / 5);
  const left = Math.floor(column * width / 5);
  const top = Math.floor(row * height / 5);
  const buffer = await image.extract({
    left, top,
    width: Math.floor((column + 1) * width / 5) - left,
    height: Math.floor((row + 1) * height / 5) - top,
  }).resize(256, 256).png().toBuffer();
  return { buffer, mimeType: validateBotAvatarBuffer(buffer) };
}
