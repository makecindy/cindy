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

function foldLocaleText(text: string, contractsI: boolean): string {
  if (contractsI && text.includes('I') && text.includes('\u0307')) {
    return text.replace(/I(\u0334*)\u0307/g, 'i$1').toLocaleLowerCase();
  }
  return text.toLocaleLowerCase();
}

export function lowerSearchText(text: string): string {
  if (!text.includes('I') || !text.includes('\u0307')) return text.toLocaleLowerCase();
  return foldLocaleText(text, 'I\u0307'.toLocaleLowerCase() === 'i');
}

function lowerSearchParts(parts: string[], contractsI: boolean): string[] {
  const folded = parts.map(part => foldLocaleText(part, contractsI));
  if (parts.length === 1 || parts.every((part, i) => part === folded[i])) return folded;
  if (parts.every(part => !/[^\x00-\x7f]/.test(part))) return folded;
  const marker = '\u0334';
  const marked = foldLocaleText(parts.join(marker), contractsI);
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
  const contractsI = 'I\u0307'.toLocaleLowerCase() === 'i';
  const needle = foldLocaleText(query, contractsI);
  if (!needle) return { matches: [], truncated: false };
  const limit = options.limit ?? MAX_SEARCH_MATCHES;
  const matches: TextPageMatch[] = [];
  const matchedRows = new Set<string>();
  type SearchPart = { text: string; page: number; row: number };
  let pending: SearchPart[] = [];
  let pendingContext: SearchPart | undefined;
  const addsDot = 'J\u0301'.toLocaleLowerCase() === 'j\u0307\u0301';
  const pendingCharacters = Math.max(query.length, needle.length) * (contractsI ? 2 : 1) + MAX_ROW_CHARACTERS;
  const checkSigma = needle.includes('σ') || needle.includes('ς');
  const triggers = (checkSigma ? 'Σ' : '') + (contractsI ? 'I' : addsDot ? 'IJĮ' : '');
  let pendingPrefix = ' ';
  let lookahead: { key: string; marker: string } | undefined;

  const appendMatch = (part: SearchPart) => {
    const key = `${part.page}:${part.row}`;
    if (matchedRows.has(key)) return false;
    if (matches.length >= limit) return true;
    matchedRows.add(key);
    matches.push({ page: part.page, row: part.row });
    return false;
  };

  const searchParts = (
    parts: SearchPart[],
    endParts = parts.length,
    startParts = 0,
    prefix = ' ',
    marker = '',
  ): boolean => {
    if (parts.length === 0) return false;
    const searchText = parts.map(part => part.text);
    if (startParts > 0) searchText[0] = prefix + searchText[0];
    if (marker) searchText.push(marker);
    const lowered = lowerSearchParts(searchText, contractsI);
    if (marker) lowered.pop();
    const joined = lowered.join('');
    let start = 0;
    for (let index = 0; index < startParts; index++) start += lowered[index]!.length;
    for (let index = startParts; index < endParts; index++) {
      const end = start + lowered[index]!.length;
      if (end > start) {
        const hit = joined.indexOf(needle, start);
        if (hit !== -1 && hit < end && appendMatch(parts[index]!)) return true;
      }
      start = end;
    }
    return false;
  };

  const decide = (letter: string, suffix: string): string | undefined => {
    if (letter === 'Σ') {
      if (('AΣ' + suffix).toLocaleLowerCase()[1] === 'σ') return 'A';
      return ('AΣ' + suffix + 'A').toLocaleLowerCase()[1] === 'σ' ? undefined : '';
    }
    if (contractsI) {
      if (foldLocaleText('I' + suffix + '。', true)[0] === 'i') return '\u0307';
      return foldLocaleText('I' + suffix + '\u0307', true)[0] === 'i' ? undefined : '';
    }
    if (('I' + suffix).toLocaleLowerCase()[1] === '\u0307') return '\u0301';
    return ('I' + suffix + '\u0301').toLocaleLowerCase()[1] === '\u0307' ? undefined : '';
  };

  const advancePrefix = (prefix: string, parts: SearchPart[], endParts: number): string => {
    if (endParts === 0) return prefix;
    const text = prefix + parts.slice(0, endParts).map(part => part.text).join('');
    if (contractsI) {
      const lastI = text.lastIndexOf('I');
      if (lastI !== -1 && decide('I', text.slice(lastI + 1)) === undefined) return 'I';
    }
    return checkSigma && (text + 'Σ').toLocaleLowerCase().endsWith('ς') ? 'A' : ' ';
  };

  const followingMarker = async (parts: SearchPart[], start: number, page: number): Promise<string> => {
    if (!triggers) return '';
    for (let index = parts.length - 1; index >= start; index--) {
      const part = parts[index]!;
      let offset = -1;
      for (const letter of triggers) offset = Math.max(offset, part.text.lastIndexOf(letter));
      if (offset < 0) continue;
      const key = [part.page, part.row, offset].join(':');
      if (lookahead?.key === key) return lookahead.marker;
      const letter = part.text[offset]!;
      const suffix = parts.slice(index).map(item => item.text).join('').slice(offset + 1);
      let marker = decide(letter, suffix);
      for (let next = page + 1; next < pages.count && marker === undefined; next++) {
        if (options.signal?.aborted) throw new Error('SEARCH_ABORTED');
        const text = await readTextPage(pages.file, next);
        if (options.signal?.aborted) throw new Error('SEARCH_ABORTED');
        const newline = text.indexOf('\n');
        marker = decide(letter, newline === -1 ? text : text.slice(0, newline));
        if (newline !== -1) break;
      }
      lookahead = { key, marker: marker ?? '' };
      return lookahead.marker;
    }
    return '';
  };

  const finishIncompleteLine = async (parts: SearchPart[], startParts: number, prefix: string, page: number) => {
    let tailStart = parts.length;
    let tailCharacters = 0;
    while (tailStart > 0 && tailCharacters < pendingCharacters) {
      tailStart -= 1;
      tailCharacters += parts[tailStart]!.text.length;
    }
    if (tailStart > startParts) {
      const marker = await followingMarker(parts, startParts, page);
      if (searchParts(parts, tailStart, startParts, prefix, marker)) return true;
    }
    if (tailStart > 0) {
      pendingContext = parts[tailStart - 1];
      pending = parts.slice(tailStart);
      pendingPrefix = advancePrefix(prefix, parts, tailStart - 1);
    } else if (startParts > 0) {
      pendingContext = parts[0];
      pending = parts.slice(1);
      pendingPrefix = prefix;
    } else {
      pendingContext = undefined;
      pending = parts;
      pendingPrefix = prefix;
    }
    return false;
  };

  for (let page = 0; page < pages.count; page++) {
    if (options.signal?.aborted) throw new Error('SEARCH_ABORTED');
    const text = page === 0 ? pages.first : await readTextPage(pages.file, page);
    if (options.signal?.aborted) throw new Error('SEARCH_ABORTED');
    const rows = textPageRows(text);
    let lineParts: SearchPart[] = [];
    let lineStartParts = 0;
    let linePrefix = ' ';
    for (let row = 0; row < rows.length; row++) {
      const part = { text: rows[row]!.text, page, row };
      if (!rows[row]!.continued && lineParts.length > 0) {
        if (searchParts(lineParts, lineParts.length, lineStartParts, linePrefix)) return { matches, truncated: true };
        lineParts = [];
        lineStartParts = 0;
        linePrefix = ' ';
        pending = [];
        pendingContext = undefined;
        pendingPrefix = ' ';
      }
      if (row === 0 && pending.length > 0) {
        lineParts = [...(pendingContext ? [pendingContext] : []), ...pending];
        lineStartParts = pendingContext ? 1 : 0;
        linePrefix = pendingPrefix;
        pending = [];
        pendingContext = undefined;
        pendingPrefix = ' ';
      }
      lineParts.push(part);
    }
    if (lineParts.length > 0) {
      const complete = text.endsWith('\n') || page === pages.count - 1;
      if (complete) {
        if (searchParts(lineParts, lineParts.length, lineStartParts, linePrefix)) return { matches, truncated: true };
        pending = [];
        pendingContext = undefined;
        pendingPrefix = ' ';
      } else if (await finishIncompleteLine(lineParts, lineStartParts, linePrefix, page)) {
        return { matches, truncated: true };
      }
    }
  }
  return { matches, truncated: false };
}
