import type { File } from 'expo-file-system';

export const localTextPages = Symbol('localTextPages');

export const INLINE_TEXT_PREVIEW_BYTES = 1024 * 1024;
const PAGE_BYTES = 64 * 1024;
const LINE_LOOKAHEAD = 2048;
const MAX_ROW_CHARACTERS = 4096;
const MAX_SEARCH_MATCHES = 200;

export type TextPreviewPages = {
  file: File;
  count: number;
  first: string;
};

export type TextPageRow = {
  text: string;
  continued: boolean;
};

export type TextPageMatch = {
  page: number;
  row: number;
};

export type TextPageSearchResult = {
  matches: TextPageMatch[];
  truncated: boolean;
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

export function textPageRows(text: string): TextPageRow[] {
  const rows: TextPageRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    let rest = line;
    let continued = false;
    while (rest.length > MAX_ROW_CHARACTERS) {
      const end = /[\uD800-\uDBFF]/.test(rest[MAX_ROW_CHARACTERS - 1]!) ? MAX_ROW_CHARACTERS - 1 : MAX_ROW_CHARACTERS;
      rows.push({ text: rest.slice(0, end), continued });
      rest = rest.slice(end);
      continued = true;
    }
    rows.push({ text: rest, continued });
  }
  return rows;
}

export function textPageLines(text: string): string[] {
  return textPageRows(text).map(row => row.text);
}

export type TextPageLineStarts = {
  firstLine(index: number): Promise<number>;
};

export type TextPageLinePosition = {
  page: number;
  line: number;
  row: number;
};

export async function locateTextPageLine(
  pages: TextPreviewPages,
  targetLine: number,
  signal?: AbortSignal,
): Promise<(TextPageLinePosition & { text: string; firstLine: number }) | null> {
  if (!Number.isSafeInteger(targetLine) || targetLine <= 0) return null;
  let firstLine = 1;
  for (let page = 0; page < pages.count; page++) {
    if (signal?.aborted) return null;
    const text = page === 0 ? pages.first : await readTextPage(pages.file, page);
    if (signal?.aborted) return null;
    const rows = textPageRows(text);
    let line = firstLine;
    for (let row = 0; row < rows.length; row++) {
      const current = rows[row]!;
      const phantomTail = row === rows.length - 1 && current.text === '' && text.endsWith('\n');
      if (current.continued) continue;
      if (phantomTail) {
        if (page === pages.count - 1 && line === targetLine) {
          return { page, text, firstLine, line: targetLine - firstLine + 1, row };
        }
        continue;
      }
      if (line === targetLine) return { page, text, firstLine, line: targetLine - firstLine + 1, row };
      line += 1;
    }
    let newlineCount = 0;
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) newlineCount += 1;
    firstLine += newlineCount;
  }
  return null;
}

export function createTextPageLineStarts(pages: TextPreviewPages): TextPageLineStarts {
  const newlineCounts: number[] = [];
  let queued: Promise<void> = Promise.resolve();
  const collect = (index: number) => {
    const run = queued.then(async () => {
      while (newlineCounts.length < index) {
        const page = newlineCounts.length;
        const text = page === 0 ? pages.first : await readTextPage(pages.file, page);
        let count = 0;
        for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count += 1;
        newlineCounts.push(count);
      }
    });
    queued = run.catch(() => undefined);
    return run;
  };
  return {
    async firstLine(index: number) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= pages.count) throw new Error('INVALID_DOCUMENT_PAGE');
      await collect(index);
      let line = 1;
      for (let page = 0; page < index; page++) line += newlineCounts[page]!;
      return line;
    },
  };
}

function lowerSearchParts(parts: string[]): string[] {
  const folded = parts.map(part => part.toLocaleLowerCase());
  if (parts.length === 1 || parts.every((part, i) => part === folded[i])) return folded;
  if (parts.every(part => !/[^\x00-\x7f]/.test(part))) return folded;
  const marker = '\u0334';
  const marked = parts.join(marker).toLocaleLowerCase();
  let start = 0;
  return parts.map((part, i) => {
    if (i === parts.length - 1) return marked.slice(start);
    let cut = marked.indexOf(marker, start);
    for (let at = part.indexOf(marker); at !== -1; at = part.indexOf(marker, at + 1)) {
      cut = marked.indexOf(marker, cut + 1);
    }
    const result = marked.slice(start, cut);
    start = cut + 1;
    return result;
  });
}

export async function searchTextPages(
  pages: TextPreviewPages,
  query: string,
  options: { signal?: AbortSignal; limit?: number } = {},
): Promise<TextPageSearchResult> {
  const needle = query.toLocaleLowerCase();
  if (!needle) return { matches: [], truncated: false };
  const limit = options.limit ?? MAX_SEARCH_MATCHES;
  const matches: TextPageMatch[] = [];
  for (let page = 0; page < pages.count; page++) {
    if (options.signal?.aborted) throw new Error('SEARCH_ABORTED');
    const text = page === 0 ? pages.first : await readTextPage(pages.file, page);
    if (options.signal?.aborted) throw new Error('SEARCH_ABORTED');
    const rows = textPageRows(text);
    for (let row = 0; row < rows.length; row++) {
      const first = row;
      while (row + 1 < rows.length && rows[row + 1]!.continued) row += 1;
      const lowered = lowerSearchParts(rows.slice(first, row + 1).map(part => part.text));
      const joined = lowered.join('');
      let start = 0;
      for (let segment = 0; segment < lowered.length; segment++) {
        const hit = joined.indexOf(needle, start);
        if (hit === -1) break;
        if (hit < start + lowered[segment]!.length) {
          if (matches.length >= limit) return { matches, truncated: true };
          matches.push({ page, row: first + segment });
        }
        start += lowered[segment]!.length;
      }
    }
  }
  return { matches, truncated: false };
}
