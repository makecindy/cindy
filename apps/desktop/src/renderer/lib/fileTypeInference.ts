import { isAudioOnlyWebm } from '@cindy/maker-shared/webm-audio';
import type { FileCategory } from './fileTypes';

export interface InferredType {
  ext: string;
  category: FileCategory;
  mimeType: string;
}

export const PEEK_BYTES = 8192;

const MAGIC_HEAD_BYTES = 12;

const UTF8_SNIFF_LIMIT = 8192;

interface MagicEntry {
  matcher: (head: Uint8Array) => boolean;
  ext: string;
  category: FileCategory;
  mimeType: string;
}

function bytesEqualAt(buf: Uint8Array, offset: number, expected: number[]): boolean {
  if (buf.length < offset + expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (buf[offset + i] !== expected[i]) return false;
  }
  return true;
}

const MAGIC_BYTES_TABLE: MagicEntry[] = [
  {
    matcher: (h) => bytesEqualAt(h, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ext: '.png',
    category: 'image',
    mimeType: 'image/png',
  },
  {
    matcher: (h) => bytesEqualAt(h, 0, [0xff, 0xd8, 0xff]),
    ext: '.jpg',
    category: 'image',
    mimeType: 'image/jpeg',
  },
  {
    matcher: (h) =>
      bytesEqualAt(h, 0, [0x47, 0x49, 0x46, 0x38]) &&
      (h[4] === 0x37 || h[4] === 0x39) &&
      h[5] === 0x61,
    ext: '.gif',
    category: 'image',
    mimeType: 'image/gif',
  },
  {
    matcher: (h) =>
      bytesEqualAt(h, 0, [0x52, 0x49, 0x46, 0x46]) &&
      bytesEqualAt(h, 8, [0x57, 0x45, 0x42, 0x50]),
    ext: '.webp',
    category: 'image',
    mimeType: 'image/webp',
  },
  {
    matcher: (h) => bytesEqualAt(h, 0, [0x25, 0x50, 0x44, 0x46, 0x2d]),
    ext: '.pdf',
    category: 'pdf',
    mimeType: 'application/pdf',
  },
];

export function detectByMagicBytes(buffer: Uint8Array): InferredType | null {
  if (buffer.length < MAGIC_HEAD_BYTES) return null;
  const head = buffer.subarray(0, MAGIC_HEAD_BYTES);
  for (const entry of MAGIC_BYTES_TABLE) {
    if (entry.matcher(head)) {
      return { ext: entry.ext, category: entry.category, mimeType: entry.mimeType };
    }
  }
  return null;
}

export function isProbablyUtf8(buffer: Uint8Array): boolean {
  if (buffer.length === 0) return false;
  const sniffLen = Math.min(buffer.length, UTF8_SNIFF_LIMIT);
  const sniff = buffer.subarray(0, sniffLen);

  for (let i = 0; i < sniff.length; i++) {
    if (sniff[i] === 0x00) return false;
  }

  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sniff);
    return true;
  } catch {
    return false;
  }
}

export function inferFileType(buffer: Uint8Array): InferredType | null {
  if (buffer.length === 0) return null;

  const byMagic = detectByMagicBytes(buffer);
  if (byMagic) return byMagic;

  if (isAudioOnlyWebm(buffer, { allowPartialSegment: true })) {
    return { ext: '.webm', category: 'file', mimeType: 'audio/webm' };
  }

  if (isProbablyUtf8(buffer)) {
    return { ext: '.txt', category: 'text', mimeType: 'text/plain' };
  }

  return null;
}

export function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}
