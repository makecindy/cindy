import type { File } from 'expo-file-system';

export const localTextPages = Symbol('localTextPages');

export const INLINE_TEXT_PREVIEW_BYTES = 1024 * 1024;
const PAGE_BYTES = 64 * 1024;
const LINE_LOOKAHEAD = 2048;

export type TextPreviewPages = {
  file: File;
  count: number;
  first: string;
};

export function isBinaryPreviewText(text: string): boolean {
  return /[\x00-\x08\x0B\x0E-\x1F]/.test(text);
}

function pageBoundary(bytes: Uint8Array, offset: number): number {
  if (offset >= bytes.length) return bytes.length;
  const end = Math.min(bytes.length, offset + LINE_LOOKAHEAD);
  for (let i = offset; i < end; i++) {
    if (bytes[i] === 10) return i + 1;
  }
  const start = offset;
  while (offset < start + 3 && (bytes[offset]! & 0xc0) === 0x80) offset++;
  return offset;
}

function pageCount(size: number) {
  return Math.max(1, Math.ceil((size - LINE_LOOKAHEAD) / PAGE_BYTES));
}

export async function readTextPage(file: File, index: number): Promise<string> {
  const position = index * PAGE_BYTES;
  const size = file.size;
  if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(size) || size <= 0 || index >= pageCount(size))
    throw new Error('INVALID_DOCUMENT_PAGE');
  const length = Math.min(size - position, PAGE_BYTES + LINE_LOOKAHEAD);
  const { FileMode } = await import('expo-file-system');
  const handle = file.open(FileMode.ReadOnly);
  try {
    handle.offset = position;
    const bytes = await handle.readBytes(length);
    if (bytes.length !== length) throw new Error('PREVIEW_CHANGED');
    const start = index === 0 ? 0 : pageBoundary(bytes, 0);
    const end = size - position <= PAGE_BYTES + LINE_LOOKAHEAD ? length : pageBoundary(bytes, PAGE_BYTES);
    return new TextDecoder('utf-8', { ignoreBOM: index !== 0 }).decode(bytes.subarray(start, end));
  } finally {
    handle.close();
  }
}

export async function openTextPages(file: File): Promise<TextPreviewPages> {
  const first = await readTextPage(file, 0);
  return { file, first, count: pageCount(file.size) };
}

export function textPageLines(text: string): string[] {
  const lines: string[] = [];
  for (let line of text.split(/\r?\n/)) {
    while (line.length > 4096) {
      const end = /[\uD800-\uDBFF]/.test(line[4095]!) ? 4095 : 4096;
      lines.push(line.slice(0, end));
      line = line.slice(end);
    }
    lines.push(line);
  }
  return lines;
}
