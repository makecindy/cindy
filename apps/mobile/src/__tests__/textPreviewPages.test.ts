import type { File } from 'expo-file-system';
import { describe, expect, it, vi } from 'vitest';
import {
  createTextPageLineStarts,
  isBinaryPreviewText,
  lowerSearchText,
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

  it('finds a long query across multiple file pages and keeps its start row', async () => {
    const query = 'Q'.repeat(block + 17);
    const body = 'a'.repeat(block - 2) + query + 'x'.repeat(3000) + '\n' + 'z'.repeat(1024 * 1024);
    const { file, read } = fixture(body);
    const pages = await openTextPages(file);
    expect(file.size).toBeGreaterThan(1024 * 1024);
    expect(await searchTextPages(pages, query)).toEqual({
      matches: [{ page: 0, row: 15 }],
      truncated: false,
    });
    expect(read).toHaveBeenCalledTimes(pages.count);
    expect(read.mock.calls.every(([, length]) => length <= block + 2048)).toBe(true);

    const utf8 = await openTextPages(fixture('a'.repeat(block - 2) + '中X' + 'x'.repeat(3000) + '\n').file);
    expect(await searchTextPages(utf8, '中x')).toEqual({
      matches: [{ page: 0, row: 15 }],
      truncated: false,
    });

    const sameRowBody = 'a'.repeat(62_000) + 'needle' +
      'a'.repeat(block - 2 - 62_006) + 'needle' + 'x'.repeat(3000) + '\n';
    const sameRow = await openTextPages(fixture(sameRowBody).file);
    expect(await searchTextPages(sameRow, 'needle', { limit: 1 })).toEqual({
      matches: [{ page: 0, row: 15 }],
      truncated: false,
    });

    const ordered = await openTextPages(fixture(
      'a'.repeat(block - 2) + 'needle' + 'x'.repeat(3000) + '\nneedle\n' + 'z'.repeat(1024 * 1024),
    ).file);
    expect(await searchTextPages(ordered, 'needle', { limit: 1 })).toEqual({
      matches: [{ page: 0, row: 15 }],
      truncated: true,
    });

    const separated = await openTextPages(fixture('a'.repeat(block) + '\nleft\nright').file);
    expect(await searchTextPages(separated, 'leftr')).toEqual({ matches: [], truncated: false });

    const newlineAndBom = await openTextPages(fixture(
      'x'.repeat(block - 4) + '\n\uFEFFneedle' + 'z'.repeat(3000) + '\n',
    ).file);
    expect(await searchTextPages(newlineAndBom, '\uFEFFneedle')).toEqual({
      matches: [{ page: 0, row: 16 }],
      truncated: false,
    });
  });

  it('bounds lookahead reads and stops immediately when that read is cancelled', async () => {
    const body = 'x'.repeat(14000) + 'Σ' + '\u0301'.repeat(120000) + 'Q' + 'z'.repeat(6000);
    const { file, read, close } = fixture(body);
    const pages = await openTextPages(file);
    expect(pages.count).toBeGreaterThan(3);
    expect(await searchTextPages(pages, 'σ')).toEqual({
      matches: [{ page: 0, row: 3 }], truncated: false,
    });
    const offsets = read.mock.calls.map(([offset]) => offset);
    expect(new Set(offsets).size).toBe(pages.count);
    for (const offset of new Set(offsets)) {
      expect(offsets.filter(value => value === offset).length).toBeLessThanOrEqual(2);
    }
    expect(close).toHaveBeenCalledTimes(offsets.length);

    const controller = new AbortController();
    const bytes = new TextEncoder().encode(body);
    read.mockClear();
    close.mockClear();
    read.mockImplementationOnce(async (offset, length) => {
      controller.abort();
      return bytes.subarray(offset, offset + length);
    });
    await expect(searchTextPages(pages, 'σ', { signal: controller.signal })).rejects.toThrow('SEARCH_ABORTED');
    expect(read).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('keeps Greek sigma casing context across a file-page boundary', async () => {
    const body = 'a'.repeat(block - 4) + 'ΟΣΑ' + 'x'.repeat(3000) + '\n';
    const pages = await openTextPages(fixture(body).file);
    expect(await searchTextPages(pages, 'οσ')).toEqual({
      matches: [{ page: 0, row: 15 }],
      truncated: false,
    });
    expect(await searchTextPages(pages, 'ος')).toEqual({ matches: [], truncated: false });
  });

  it('keeps prefix casing context and lone CR characters at a file-page boundary', async () => {
    const sigma = await openTextPages(fixture('a'.repeat(14 * 4096) + 'Σ!' + 'z'.repeat(12500)).file);
    expect(await searchTextPages(sigma, 'ς!')).toEqual({
      matches: [{ page: 0, row: 14 }],
      truncated: false,
    });
    expect(await searchTextPages(sigma, 'σ!')).toEqual({ matches: [], truncated: false });

    const carriageReturn = await openTextPages(fixture('x'.repeat(block - 3) + 'ab\rcd' + 'z'.repeat(8100)).file);
    expect(await searchTextPages(carriageReturn, 'abcd')).toEqual({ matches: [], truncated: false });
    expect(await searchTextPages(carriageReturn, 'ab\rcd')).toEqual({
      matches: [{ page: 0, row: 15 }],
      truncated: false,
    });
  });

  it('keeps cased-prefix context across trimmed combining-mark rows and pages', async () => {
    const marks = '\u0301'.repeat(7 * 4096 - 1);
    const combiningSuffix = '\u0301'.repeat(20000);
    const finalSigma = await openTextPages(fixture('a' + marks + 'Σ' + combiningSuffix + '\n').file);
    expect(await searchTextPages(finalSigma, 'σ')).toEqual({ matches: [], truncated: false });
    expect(await searchTextPages(finalSigma, 'ς')).toEqual({
      matches: [{ page: 0, row: 7 }],
      truncated: false,
    });

    const multiplePages = '\u0301'.repeat(40000);
    const spacedSigma = await openTextPages(fixture('a' + marks + ' Σ' + multiplePages + 'b\n').file);
    expect(spacedSigma.count).toBeGreaterThan(2);
    expect(await searchTextPages(spacedSigma, 'σ')).toEqual({
      matches: [{ page: 0, row: 7 }],
      truncated: false,
    });
    expect(await searchTextPages(spacedSigma, 'ς')).toEqual({ matches: [], truncated: false });

    const surroundedSigma = await openTextPages(fixture('a' + marks + 'Σb' + multiplePages + '\n').file);
    expect(await searchTextPages(surroundedSigma, 'σb')).toEqual({
      matches: [{ page: 0, row: 7 }],
      truncated: false,
    });
    expect(await searchTextPages(surroundedSigma, 'ςb')).toEqual({ matches: [], truncated: false });
  });

  it('looks ahead across long case-ignorable suffixes before committing sigma rows', async () => {
    for (const count of [26000, 41000, 85000]) {
      const pages = await openTextPages(fixture('x'.repeat(14000) + 'Σ' + '\u0301'.repeat(count) + 'X' + 'z'.repeat(6000)).file);
      expect(await searchTextPages(pages, 'σ')).toEqual({
        matches: [{ page: 0, row: 3 }],
        truncated: false,
      });
      expect(await searchTextPages(pages, 'ς')).toEqual({ matches: [], truncated: false });
    }

    for (const terminator of [' ', '!']) {
      const pages = await openTextPages(fixture(
        'x'.repeat(14000) + 'Σ' + '\u0301'.repeat(41000) + terminator + 'z'.repeat(6000),
      ).file);
      expect(await searchTextPages(pages, 'σ')).toEqual({ matches: [], truncated: false });
      expect(await searchTextPages(pages, 'ς')).toEqual({
        matches: [{ page: 0, row: 3 }],
        truncated: false,
      });
    }
  });

  it('retains the lowercased query length and looks ahead for a pending sigma', async () => {
    const query = 'İ'.repeat(16384) + 'Q';
    const expandedQueryText = 'x'.repeat(23000) + query.toLocaleLowerCase() + 'w'.repeat(6000);
    const expanded = await openTextPages(fixture(expandedQueryText).file);
    expect(await searchTextPages(expanded, query)).toEqual({
      matches: [{ page: 0, row: 5 }],
      truncated: false,
    });

    const pendingSigma = await openTextPages(fixture(
      'x'.repeat(13 * 4096) + 'Σ' + '\u0301'.repeat(48000) + 'Q',
    ).file);
    expect(await searchTextPages(pendingSigma, 'xσ')).toEqual({
      matches: [{ page: 0, row: 12 }],
      truncated: false,
    });
    expect(await searchTextPages(pendingSigma, 'xς')).toEqual({ matches: [], truncated: false });
  });

  it.each(['tr', 'az', 'lt'])('keeps context around a combining dot across physical pages in %s', async locale => {
    const original = String.prototype.toLocaleLowerCase;
    const lower = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (this: string, locales?: Intl.LocalesArgument) {
      return original.call(this, locales ?? locale);
    });
    try {
      if (locale !== 'lt') {
        const text = ' '.repeat(23836) + 'I\u0307'.repeat(15400) + 'J' + '='.repeat(4521);
        const pages = await openTextPages(fixture(text).file);
        expect(await searchTextPages(pages, 'i'.repeat(15400) + 'j')).toEqual({
          matches: [{ page: 0, row: 5 }], truncated: false,
        });
      }
      for (const [letter, accent, count] of [['I', '\u0307', 33500], ['I', '\u0307', 77500], ['J', '\u0301', 36200], ['Į', '\u0301', 35000]] as const) {
        const text = ' '.repeat(13536) + letter + '\u0323'.repeat(count) + accent + 'q' + '='.repeat(4521);
        const pages = await openTextPages(fixture(text).file);
        const full = text.toLocaleLowerCase();
        for (const query of ['i\u0323', 'ı\u0323', 'i\u0307\u0323', 'j\u0307\u0323', 'į\u0307\u0323', '\u0323q', '\u0323\u0307q']) {
          const { matches } = await searchTextPages(pages, query);
          expect(matches.length > 0).toBe(full.includes(query.toLocaleLowerCase()));
        }
      }
    } finally {
      lower.mockRestore();
    }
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
      'a'.repeat(4094) + 'ΟΣΑ',
      'a'.repeat(4095) + 'ΟΣ!',
      'a'.repeat(4094) + 'ΟΣ', 'Α',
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

  it.each(['tr', 'az'] as const)(
    'finds dotted-I sequences across rows, pages, and single rows under Apple CFStringLowercase %s quirks',
    async (locale) => {
      const original = String.prototype.toLocaleLowerCase;
      const lowerAppleCoreFoundation = (value: string, locales?: Intl.LocalesArgument): string => {
        if (locales !== undefined) return original.call(value, locales);
        let result = '';
        for (let index = 0; index < value.length;) {
          if (value[index] === 'I' && value[index + 1] === '\u0307') {
            result += 'i';
            index += 2;
            if (index < value.length) {
              const codePoint = value.codePointAt(index)!;
              const width = codePoint > 0xffff ? 2 : 1;
              result += value.slice(index, index + width);
              index += width;
            }
            continue;
          }
          const next = value.indexOf('I\u0307', index);
          const end = next === -1 ? value.length : next;
          result += original.call(value.slice(index, end).replace(/I/g, '\u0131'), locale);
          index = end;
        }
        return result;
      };
      const lower = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (this: string, locales?: Intl.LocalesArgument) {
        return lowerAppleCoreFoundation(this, locales);
      });
      try {
        const wrapped = await openTextPages(fixture(`${'a'.repeat(4095)}I\u0307X\n${'a'.repeat(4095)}I\u0301X\n`).file);
        expect(await searchTextPages(wrapped, 'ix')).toEqual({ matches: [{ page: 0, row: 0 }], truncated: false });
        expect(await searchTextPages(wrapped, 'x')).toEqual({
          matches: [{ page: 0, row: 1 }, { page: 0, row: 3 }],
          truncated: false,
        });
        expect(await searchTextPages(wrapped, 'ı\u0307x')).toEqual({ matches: [], truncated: false });
        expect(await searchTextPages(wrapped, 'ı\u0301x')).toEqual({ matches: [{ page: 0, row: 2 }], truncated: false });

        const singleRow = await openTextPages(fixture('probe: I\u0307X only\nI\u0307I\u0307X\nI\u0307\u0307X\nI\u0307Σ\n').file);
        expect(await searchTextPages(singleRow, 'ix')).toEqual({ matches: [{ page: 0, row: 0 }, { page: 0, row: 1 }], truncated: false });
        expect(await searchTextPages(singleRow, 'I\u0307X')).toEqual({ matches: [{ page: 0, row: 0 }, { page: 0, row: 1 }], truncated: false });
        expect(await searchTextPages(singleRow, 'iix')).toEqual({ matches: [{ page: 0, row: 1 }], truncated: false });
        expect(await searchTextPages(singleRow, 'i\u0307x')).toEqual({ matches: [{ page: 0, row: 2 }], truncated: false });
        expect(await searchTextPages(singleRow, 'iς')).toEqual({ matches: [{ page: 0, row: 3 }], truncated: false });
        expect(await searchTextPages(singleRow, 'ı')).toEqual({ matches: [], truncated: false });

        const crossPage = await openTextPages(fixture(`${'a'.repeat(block - 1)}I\u0307X${'z'.repeat(3000)}\n`).file);
        expect(crossPage.count).toBeGreaterThan(1);
        expect(await searchTextPages(crossPage, 'ix')).toEqual({ matches: [{ page: 0, row: 15 }], truncated: false });
        expect(await searchTextPages(crossPage, 'x')).toEqual({ matches: [{ page: 1, row: 0 }], truncated: false });

        const literalOverlay = await openTextPages(fixture(`${'a'.repeat(4094)}I\u0334\u0307X\n`).file);
        expect(await searchTextPages(literalOverlay, 'i\u0334x')).toEqual({ matches: [{ page: 0, row: 0 }], truncated: false });
        expect(await searchTextPages(literalOverlay, 'x')).toEqual({ matches: [{ page: 0, row: 1 }], truncated: false });
        expect(lowerSearchText('probe: I\u0307X only')).toBe('probe: ix only');
      } finally {
        lower.mockRestore();
      }
    },
  );

  it('keeps combining dots intact when the active locale does not contract I+U+0307', () => {
    const original = String.prototype.toLocaleLowerCase;
    const lower = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (this: string, locales?: Intl.LocalesArgument) {
      return original.call(this, locales ?? 'en');
    });
    try {
      expect(lowerSearchText('I\u0307X')).toBe('i\u0307x');
      expect(lowerSearchText('I\u0334\u0307X')).toBe('i\u0334\u0307x');
    } finally {
      lower.mockRestore();
    }
  });
});
