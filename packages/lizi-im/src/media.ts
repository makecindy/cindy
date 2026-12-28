import path from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import { boxHeader, mp4Metadata } from './mp4Metadata.js';

export { mp4Metadata };
export { telegramKind } from './telegramMedia.js';

export const MEDIA_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.opus': 'audio/opus',
  '.wav': 'audio/wav', '.aac': 'audio/aac', '.flac': 'audio/flac',
};

const MAX_DISPLAY_NAME_CHARS = 200;
const MAX_DISPLAY_NAME_BYTES = 255;
const PRESERVED_EXTENSION_RE = /\.[a-z0-9]{1,16}$/i;

function fitDisplayName(stem: string, suffix: string): string {
  let name = '';
  let bytes = Buffer.byteLength(suffix);
  for (const char of stem) {
    bytes += Buffer.byteLength(char);
    if (name.length + char.length + suffix.length > MAX_DISPLAY_NAME_CHARS || bytes > MAX_DISPLAY_NAME_BYTES) break;
    name += char;
  }
  return (name.replace(/[. ]+$/, '') || 'attachment') + suffix;
}

export function mediaDisplayName(source: string, display: string): string {
  const ext = path.extname(source);
  if (!MEDIA_MIME[ext.toLowerCase()]) {
    if (display.length <= MAX_DISPLAY_NAME_CHARS && Buffer.byteLength(display) <= MAX_DISPLAY_NAME_BYTES) {
      return display;
    }
    const matchedExt = PRESERVED_EXTENSION_RE.exec(display)?.[0] ?? '';
    const suffix = matchedExt.length < display.length ? matchedExt : '';
    const stem = suffix ? display.slice(0, -suffix.length) : display;
    return fitDisplayName(stem, suffix);
  }
  const hasExt = path.extname(display).toLowerCase() === ext.toLowerCase();
  const suffix = hasExt ? display.slice(-ext.length) : ext;
  const stem = hasExt ? display.slice(0, -ext.length) : display;
  return fitDisplayName(stem, suffix);
}

export async function readMovieMetadata(handle: FileHandle, size: number, check?: () => void) {
  const head = Buffer.alloc(16);
  let offset = 0;
  for (let count = 0; count < 128 && offset + 8 <= size; count++) {
    check?.();
    const { bytesRead } = await handle.read(head, 0, 16, offset);
    const box = boxHeader(new DataView(head.buffer, head.byteOffset, bytesRead), 0, size - offset);
    if (!box) return;
    if (box.type === 'moov') {
      if (box.size > 4 * 1024 * 1024) return;
      const metadata = Buffer.alloc(box.size);
      const result = await handle.read(metadata, 0, box.size, offset);
      check?.();
      return result.bytesRead === box.size ? mp4Metadata(metadata) : undefined;
    }
    offset += box.size;
  }
}
