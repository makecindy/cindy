import { describe, expect, it } from 'vitest';
import { textFilePreviewResult, TEXT_PREVIEW_MAX_BYTES } from '../text-file-preview';

describe('text preview response', () => {
  it.each(['', 'A中文😀\r\nB'])('decodes BOM-marked UTF-16 in either byte order: %j', (text) => {
    const le = Buffer.from('\uFEFF' + text, 'utf16le');
    for (const bytes of [le, Buffer.from(le).swap16()]) {
      const original = Buffer.from(bytes);
      expect(textFilePreviewResult(bytes, true)).toEqual({
        success: true,
        data: text,
        size: bytes.length,
        limitMb: 10,
      });
      expect(bytes).toEqual(original);
    }
  });

  it('preserves UTF-8 BOMs and does not guess UTF-16 from embedded zeros', () => {
    for (const text of ['\uFEFFhello', 'A\0B\0']) {
      expect(textFilePreviewResult(Buffer.from(text), false)).toMatchObject({ data: text });
    }
  });

  it.each([
    Buffer.alloc(4 * 1024 * 1024, 97),
    Buffer.alloc(TEXT_PREVIEW_MAX_BYTES, 97),
    Buffer.from('中'.repeat(1_400_000)),
    Buffer.from('\uFEFF' + '中'.repeat(1_400_000), 'utf16le'),
    Buffer.from('"\\'.repeat(1_050_000)),
  ])('offers file transfer for oversized encoded responses', (bytes) => {
    const result = textFilePreviewResult(bytes, true);
    expect('transferRequired' in result).toBe(true);
    expect(result).toEqual({
      success: true,
      transferRequired: true,
      size: bytes.length,
      limitMb: 10,
    });
  });
  it('keeps small and empty texts inline', () => {
    for (const text of ['', '中文 " \\ hello', 'a'.repeat(4 * 1024 * 1024 - 128 * 1024)]) {
      const bytes = Buffer.from(text);
      expect(textFilePreviewResult(bytes, true)).toEqual({
        success: true,
        data: text,
        size: bytes.length,
        limitMb: 10,
      });
    }
  });
  it('preserves local and older callers that did not opt into file transfer', () => {
    const bytes = Buffer.alloc(4 * 1024 * 1024, 97);
    expect(textFilePreviewResult(bytes, false)).toEqual({
      success: true,
      data: bytes.toString(),
      size: bytes.length,
      limitMb: 10,
    });
  });
  it('rejects files that grew past the preview limit after stat', () => {
    expect(textFilePreviewResult(Buffer.alloc(TEXT_PREVIEW_MAX_BYTES + 1), true)).toEqual({
      success: false,
      reason: 'oversize',
      size: TEXT_PREVIEW_MAX_BYTES + 1,
      limitMb: 10,
    });
  });
});
