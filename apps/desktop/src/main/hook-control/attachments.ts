import { isSupportedImageMime, type TaskAttachment } from '@cindy/slack-hook-protocol';

import { truncateAttachmentFileName } from '../maker-ipc/chatAttachmentName.js';

const MAX_NAME_CHARS = 120;
const UUID_PREFIX_BYTES = 37;
const MAX_NAME_BYTES = 255 - UUID_PREFIX_BYTES;

export interface DecodedImage {
  bytes: Buffer;
  mimeType: string;
  name: string | null;
}

export interface DecodedFile {
  bytes: Buffer;
  mimeType: string;
  name: string | null;
}

export function isImageMime(mime: string): boolean {
  return isSupportedImageMime(mime);
}

export function decodeAttachments(
  attachments: TaskAttachment[],
  log: { warn(msg: string): void },
): { images: DecodedImage[]; files: DecodedFile[]; skipped: number } {
  const images: DecodedImage[] = [];
  const files: DecodedFile[] = [];
  let skipped = 0;
  for (const att of attachments) {
    const bytes = Buffer.from(att.dataBase64, 'base64');
    if (bytes.length === 0) {
      skipped += 1;
      log.warn(`hook attachment skipped (empty bytes, mime ${att.mimeType})`);
      continue;
    }
    if (isImageMime(att.mimeType)) {
      const m = att.mimeType.trim().toLowerCase();
      const mimeType = m === 'image/jpg' ? 'image/jpeg' : m;
      images.push({ bytes, mimeType, name: att.name });
    } else {
      files.push({ bytes, mimeType: att.mimeType, name: att.name });
    }
  }
  return { images, files, skipped };
}

export function sanitizeAttachmentName(name: string | null): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  const stripped = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f<>:"|?*]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  const cleaned = truncateAttachmentFileName(stripped, MAX_NAME_CHARS, MAX_NAME_BYTES);
  if (cleaned.length === 0) return 'attachment';
  const stem = cleaned.split('.', 1)[0]?.toUpperCase() ?? '';
  const windowsReserved = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem);
  return windowsReserved ? truncateAttachmentFileName(`_${cleaned}`, MAX_NAME_CHARS, MAX_NAME_BYTES) : cleaned;
}
