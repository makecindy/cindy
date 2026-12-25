import type { File } from 'expo-file-system';
import { describe, expect, it, vi } from 'vitest';
import {
  createTextPageLineStarts,
  isBinaryPreviewText,
  openTextPages,
  readTextPage,
  searchTextPages,
  textPageLines,
  textPageRows,
} from '@/session/textPreviewPages';

vi.mock('expo-file-system', () => ({ FileMode: { ReadOnly: 'read' } }));

const block = 64 * 1024;
function fixture(value: string) {
  const bytes = new TextEncoder().encode(value);
  const close = vi.fn();
  const read = vi.fn(async (offset: number, length: number) => bytes.subarray(offset, offset + length));
  const open = vi.fn(() => ({
    offset: 0, close,
    readBytes(length: number) { return read(this.offset, length); },
  }));
  return { file: { size: bytes.length, open } as unknown as File, close, read, open };
}

describe('on-demand text preview', () => {
  it.each([1, 2, 3, 4, 2047, 2048, 2049, block - 1, block, block + 2])(
    'reads UTF-8 and CRLF across boundaries with a tail of %d bytes', async tail => {
      const original = 'a'.repeat(block - 1) + '🚀' + '中'.repeat(26000) + '\r\n' +
        'b'.repeat(3 * block - block + 1 - 4 - 78000 - 2) + 'c'.repeat(tail);
      const { file, read, close } = fixture(original);
      const pages = await openTextPages(file);
      expect(read).toHaveBeenCalledExactlyOnceWith(0, block + 2048);
      const texts = [pages.first];
      for (let index = 1; index < pages.count; index++) texts.push(await readTextPage(file, index));
      expect(texts.every(text => text.length > 0)).toBe(true);
      expect(texts.join('') === original).toBe(true);
      expect(close).toHaveBeenCalledTimes(pages.count);
      expect(read.mock.calls.every(([, length]) => length <= block + 2048)).toBe(true);
    },
  );

  it('can jump straight to the end of a large document without reading prior pages', async () => {
    const { file, read, close } = fixture('\uFEFF' + '中文\n'.repeat(1_600_000) + '最后一行');
    const pages = await openTextPages(file);
    expect(pages.first.startsWith('中文')).toBe(true);
    expect(pages.first.endsWith('\n')).toBe(true);
    expect(await readTextPage(file, pages.count - 1)).toMatch(/最后一行$/);
    expect(read).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('keeps a BOM inside the document and a newline on the edge of the lookahead', async () => {
    const body = 'x'.repeat(block + 2047) + '\n\uFEFF' + 'c'.repeat(block);
    const { file } = fixture('\uFEFF' + body.slice(3));
    const pages = await openTextPages(file);
    expect(pages.first.endsWith('\n')).toBe(true);
    const second = await readTextPage(file, 1);
    expect(second.startsWith('\uFEFF')).toBe(true);
    expect(pages.first + second + await readTextPage(file, 2) === body.slice(3)).toBe(true);
  });

  it('refuses invalid positions, short reads and failed reads, and always closes handles', async () => {
    const { file, read, close, open } = fixture('content');
    for (const index of [-1, 0.5, Number.NaN, 200]) await expect(readTextPage(file, index)).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
    read.mockResolvedValueOnce(new Uint8Array(2));
    await expect(openTextPages(file)).rejects.toThrow('PREVIEW_CHANGED');
    read.mockRejectedValueOnce(new Error('evicted'));
    await expect(openTextPages(file)).rejects.toThrow('evicted');
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('wraps very long lines without losing characters or splitting surrogate pairs', () => {
    const original = 'a'.repeat(4095) + '😃' + 'b'.repeat(24000);
    const lines = textPageLines(original);
    expect(lines.every(line => line.length <= 4096 && !/[\uD800-\uDBFF]$/.test(line))).toBe(true);
    expect(lines.join('')).toBe(original);
    expect(textPageLines('one\r\ntwo\n')).toEqual(['one', 'two', '']);
    expect(isBinaryPreviewText('中文\n\r\t\f')).toBe(false);
    expect(isBinaryPreviewText('text\x00binary')).toBe(true);
  });

  it('marks rows that continue an overlong line instead of starting a new file line', () => {
    const rows = textPageRows('x'.repeat(4097) + '\nnext');
    expect(rows).toEqual([
      { text: 'x'.repeat(4096), continued: false },
      { text: 'x', continued: true },
      { text: 'next', continued: false },
    ]);
    expect(textPageLines('one\r\ntwo\n')).toEqual(['one', 'two', '']);
  });

  it('reports the real file line number each page starts on', async () => {
    const lines = Array.from({ length: 3000 }, (_, index) => `${String(index + 1).padStart(5, '0')} ${'y'.repeat(65)}`);
    const { file } = fixture(lines.join('\n') + '\n');
    const pages = await openTextPages(file);
    expect(pages.count).toBeGreaterThan(2);
    const starts = createTextPageLineStarts(pages);
    const texts = [pages.first];
    for (let index = 1; index < pages.count; index++) texts.push(await readTextPage(file, index));
    for (let index = 0; index < pages.count; index++) {
      const firstLine = await starts.firstLine(index);
      const firstRow = textPageLines(texts[index]!)[0]!;
      expect(firstRow.slice(0, 5)).toBe(String(firstLine).padStart(5, '0'));
    }
    await expect(starts.firstLine(-1)).rejects.toThrow('INVALID_DOCUMENT_PAGE');
    await expect(starts.firstLine(pages.count)).rejects.toThrow('INVALID_DOCUMENT_PAGE');
  });

  it('searches every page and reports the page and row of each match', async () => {
    const lines = Array.from({ length: 3000 }, (_, index) => `${String(index + 1).padStart(5, '0')} ${'z'.repeat(65)}`);
    lines[1900] = '01901 UNIQUE-P3-TOKEN-4W8N1C ' + 'z'.repeat(40);
    const { file } = fixture(lines.join('\n') + '\n');
    const pages = await openTextPages(file);
    const result = await searchTextPages(pages, 'unique-p3-token-4w8n1c');
    expect(result).toEqual({ matches: [{ page: expect.any(Number), row: expect.any(Number) }], truncated: false });
    const match = result.matches[0]!;
    expect(match.page).toBeGreaterThan(0);
    const text = match.page === 0 ? pages.first : await readTextPage(file, match.page);
    expect(textPageLines(text)[match.row]).toContain('UNIQUE-P3-TOKEN-4W8N1C');
    expect(await searchTextPages(pages, 'missing-token')).toEqual({ matches: [], truncated: false });
    expect(await searchTextPages(pages, '')).toEqual({ matches: [], truncated: false });
    const capped = await searchTextPages(pages, '000', { limit: 2 });
    expect(capped).toEqual({ matches: capped.matches, truncated: true });
    expect(capped.matches).toHaveLength(2);
    const abort = new AbortController();
    abort.abort();
    await expect(searchTextPages(pages, 'z', { signal: abort.signal })).rejects.toThrow('SEARCH_ABORTED');
  });

  it('matches searches that cross wrapped row boundaries and maps each hit to the row holding its start', async () => {
    const line = 'A'.repeat(4095) + 'XY' + 'b'.repeat(4096) + 'XY';
    const { file } = fixture(line + '\n');
    const pages = await openTextPages(file);
    expect(textPageRows(pages.first).map(row => row.text.length)).toEqual([4096, 4096, 3, 0]);
    expect(await searchTextPages(pages, 'xy')).toEqual({
      matches: [{ page: 0, row: 0 }, { page: 0, row: 2 }],
      truncated: false,
    });
    expect(await searchTextPages(pages, 'Y')).toEqual({
      matches: [{ page: 0, row: 1 }, { page: 0, row: 2 }],
      truncated: false,
    });
    expect(await searchTextPages(pages, 'AX')).toEqual({ matches: [{ page: 0, row: 0 }], truncated: false });
    expect(await searchTextPages(pages, 'xy', { limit: 1 })).toEqual({
      matches: [{ page: 0, row: 0 }],
      truncated: true,
    });
  });

  it('accounts for the earlier split point when a high surrogate sits on the row boundary', async () => {
    const line = 'A'.repeat(4095) + '😃XY';
    const { file } = fixture(line + '\n');
    const pages = await openTextPages(file);
    expect(textPageRows(pages.first).map(row => row.text.length)).toEqual([4095, 4, 0]);
    expect(await searchTextPages(pages, '😃X')).toEqual({ matches: [{ page: 0, row: 1 }], truncated: false });
    expect(await searchTextPages(pages, 'A😃')).toEqual({ matches: [{ page: 0, row: 0 }], truncated: false });
  });

  it('keeps casing context on both sides of a soft row boundary', async () => {
    const rows = [
      'a'.repeat(4094) + 'ΟΣΑ',  // Σ is medial although it ends a display row.
      'a'.repeat(4095) + 'ΟΣ!',  // Σ is final although it starts the next row.
      'a'.repeat(4094) + 'ΟΣ', 'Α', // A real line break must still separate the words.
    ];
    const pages = await openTextPages(fixture(rows.join('\r\n')).file);
    expect(await searchTextPages(pages, 'ΟΣΑ')).toEqual({ matches: [{ page: 0, row: 0 }], truncated: false });
    expect(await searchTextPages(pages, 'ς!')).toEqual({ matches: [{ page: 0, row: 3 }], truncated: false });
    expect(await searchTextPages(pages, 'οςα')).toEqual({ matches: [], truncated: false });
  });

  it('preserves literal combining overlays on either side of a soft row boundary', async () => {
    const pages = await openTextPages(fixture('a'.repeat(4093) + 'Ο\u0334Σ\u0334Α').file);
    expect(await searchTextPages(pages, 'ο\u0334σ\u0334α')).toEqual({
      matches: [{ page: 0, row: 0 }], truncated: false,
    });
    expect(await searchTextPages(pages, '\u0334α')).toEqual({ matches: [{ page: 0, row: 1 }], truncated: false });
    expect(await searchTextPages(pages, 'οσα')).toEqual({ matches: [], truncated: false });
  });

  it.each(['tr', 'az'])('preserves dotted-I context and the next-row hit position in %s', async (locale) => {
    const original = String.prototype.toLocaleLowerCase;
    const lower = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (this: string, locales?: Intl.LocalesArgument) {
      return original.call(this, locales ?? locale);
    });
    try {
      const pages = await openTextPages(fixture('a'.repeat(4095) + 'I\u0307X').file);
      expect(await searchTextPages(pages, 'ix')).toEqual({ matches: [{ page: 0, row: 0 }], truncated: false });
      expect(await searchTextPages(pages, 'x')).toEqual({ matches: [{ page: 0, row: 1 }], truncated: false });
      expect(await searchTextPages(pages, 'ı\u0307x')).toEqual({ matches: [], truncated: false });
    } finally {
      lower.mockRestore();
    }
  });

  it('maps the next-row hit after Lithuanian dotted-I expansion', async () => {
    const original = String.prototype.toLocaleLowerCase;
    const lower = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (this: string, locales?: Intl.LocalesArgument) {
      return original.call(this, locales ?? 'lt');
    });
    try {
      const pages = await openTextPages(fixture('a'.repeat(4095) + 'I\u0301X').file);
      expect(await searchTextPages(pages, 'i\u0307\u0301x')).toEqual({ matches: [{ page: 0, row: 0 }], truncated: false });
      expect(await searchTextPages(pages, '\u0301x')).toEqual({ matches: [{ page: 0, row: 1 }], truncated: false });
      expect(await searchTextPages(pages, 'i\u0301x')).toEqual({ matches: [], truncated: false });
    } finally {
      lower.mockRestore();
    }
  });
});
