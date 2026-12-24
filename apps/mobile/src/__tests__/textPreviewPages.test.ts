import type { File } from 'expo-file-system';
import { describe, expect, it, vi } from 'vitest';
import { isBinaryPreviewText, openTextPages, readTextPage, textPageLines } from '@/session/textPreviewPages';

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
});
