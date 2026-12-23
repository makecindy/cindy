import { describe, expect, it, vi } from 'vitest';
import { decodeWindowsCursorFrame, isStrictBase64Frame } from '../windowsCursorFrame';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  'base64',
);
const cursor = {
  visible: true,
  x: 0.25,
  y: 0.75,
  width: 4,
  height: 6,
  hotX: 2,
  hotY: 4,
  bgra: Buffer.alloc(4 * 6 * 4).toString('base64'),
};
const frame = (value: unknown = cursor) => JSON.stringify({ jpeg: 'anBlZw==', cursor: value });

describe('Windows local cursor frames', () => {
  it('preserves optional native shape hints without requiring them from older helpers', () => {
    expect(
      decodeWindowsCursorFrame(frame({ ...cursor, shape: 'text' }), 2, () => png),
    ).toMatchObject({ cursor: { shape: 'text' } });
    expect(
      decodeWindowsCursorFrame(frame({ ...cursor, shape: 'future-shape' }), 2, () => png),
    ).toMatchObject({ cursor: { shape: 'future-shape' } });
    expect(
      decodeWindowsCursorFrame(frame({ ...cursor, shape: 'x'.repeat(33) }), 2, () => png),
    ).toMatchObject({ cursor: { png: png.toString('base64') } });
  });
  it('passes the negotiated PNG through with live positions and rejects mismatched dimensions', () => {
    const encode = vi.fn(() => png);
    const raster = {
      ...cursor,
      width: 1,
      height: 1,
      hotX: 0,
      hotY: 0,
      bgra: undefined,
      png: png.toString('base64'),
    };
    for (const x of [0.25, 0.75]) {
      expect(decodeWindowsCursorFrame(frame({ ...raster, x }), 2, encode)).toMatchObject({
        jpeg: 'anBlZw==',
        cursor: { x, width: 0.5, height: 0.5, png: raster.png },
      });
    }
    expect(decodeWindowsCursorFrame(frame({ ...raster, width: 2 }), 1, encode)).toEqual({
      jpeg: 'anBlZw==',
      cursor: null,
    });
    expect(encode).not.toHaveBeenCalled();
  });
  it.each([1, 1.25, 1.5, 2])(
    'preserves raster and position while converting %s DPI geometry to points',
    (scale) => {
      const encode = vi.fn(() => png);
      expect(decodeWindowsCursorFrame(frame(), scale, encode)).toEqual({
        jpeg: 'anBlZw==',
        cursor: {
          visible: true,
          x: 0.25,
          y: 0.75,
          width: 4 / scale,
          height: 6 / scale,
          hotX: 2 / scale,
          hotY: 4 / scale,
          png: png.toString('base64'),
        },
      });
      expect(encode).toHaveBeenCalledWith(Buffer.alloc(96), { width: 4, height: 6 });
    },
  );
  it('keeps the old helper JPEG path and hidden cursor state', () => {
    expect(decodeWindowsCursorFrame('anBlZw==', 1, () => png)).toBe('anBlZw==');
    expect(
      decodeWindowsCursorFrame(frame({ ...cursor, visible: false }), 1, () => png),
    ).toMatchObject({ cursor: { visible: false } });
  });
  it.each([
    null,
    {},
    { ...cursor, width: 257 },
    { ...cursor, height: 0 },
    { ...cursor, x: 2 },
    { ...cursor, hotX: -1 },
    { ...cursor, visible: 'true' },
    { ...cursor, bgra: 'YQ==' },
    { ...cursor, bgra: '!'.repeat(128) },
  ])('drops an invalid or missing cursor without losing the picture: %j', (value) => {
    const encode = vi.fn(() => png);
    expect(decodeWindowsCursorFrame(frame(value), 1, encode)).toEqual({
      jpeg: 'anBlZw==',
      cursor: null,
    });
    expect(encode).not.toHaveBeenCalled();
  });
  it.each([
    () => Buffer.alloc(49153),
    () => Buffer.from('not png'),
    () => {
      throw new Error('encode');
    },
  ])('retains video when cursor encoding fails', (encode) => {
    expect(decodeWindowsCursorFrame(frame(), 1, encode)).toEqual({
      jpeg: 'anBlZw==',
      cursor: null,
    });
  });
  it('decodes unchanged frames and optional change ratios without requiring a JPEG payload', () => {
    const encode = vi.fn(() => png);
    const raster = {
      ...cursor,
      width: 1,
      height: 1,
      hotX: 0,
      hotY: 0,
      bgra: undefined,
      png: png.toString('base64'),
    };
    expect(
      decodeWindowsCursorFrame(JSON.stringify({ same: true, cursor: raster }), 2, encode),
    ).toEqual({
      unchanged: true,
      cursor: {
        visible: true,
        x: 0.25,
        y: 0.75,
        width: 0.5,
        height: 0.5,
        hotX: 0,
        hotY: 0,
        png: raster.png,
      },
    });
    expect(
      decodeWindowsCursorFrame(
        JSON.stringify({ jpeg: 'anBlZw==', cursor: null, change: 0.125 }),
        1,
        encode,
      ),
    ).toEqual({ jpeg: 'anBlZw==', cursor: null, change: 0.125 });
    expect(
      decodeWindowsCursorFrame(
        JSON.stringify({ jpeg: 'anBlZw==', cursor: null, change: 2 }),
        1,
        encode,
      ),
    ).toEqual({ jpeg: 'anBlZw==', cursor: null });
    expect(encode).not.toHaveBeenCalled();
  });
  it.each([
    '[]',
    '{}',
    '{"jpeg":false}',
    '{"jpeg":"data:foo"}',
    'x'.repeat(1_750_001),
    JSON.stringify({ jpeg: 'x'.repeat(1_333_337) }),
    JSON.stringify({ jpeg: '' }),
    JSON.stringify({ jpeg: '====' }),
    JSON.stringify({ jpeg: 'A===' }),
    JSON.stringify({ jpeg: 'anBlZw=' }),
    JSON.stringify({ jpeg: 'anBlZw' }),
    JSON.stringify({ jpeg: 'AB==' }),
    JSON.stringify({ jpeg: 'AAB=' }),
    JSON.stringify({ jpeg: 'AA=A' }),
    JSON.stringify({ jpeg: 'AA==AAAA' }),
    JSON.stringify({ jpeg: 'AAAA    ' }),
    JSON.stringify({ jpeg: 'AA  AA==' }),
    JSON.stringify({ jpeg: 'AA\nAA' }),
    JSON.stringify({ jpeg: 'AA\r\nAA==' }),
    JSON.stringify({ jpeg: 'AA\tAA==' }),
    JSON.stringify({ jpeg: '----' }),
    JSON.stringify({ jpeg: '____' }),
    JSON.stringify({ jpeg: `${'A'.repeat(65_530)}==AAAA` }),
    JSON.stringify({ jpeg: `${'A'.repeat(65_528)}    AAAA` }),
    JSON.stringify({ jpeg: `${'A'.repeat(65_532)}AA!A` }),
  ])('bounds malformed frame payloads', (text) => {
    expect(() => decodeWindowsCursorFrame(text, 1, () => png)).toThrow();
  });

  it('validates large canonical JPEG base64 frames across chunk boundaries and rejects bad bgra padding', () => {
    const raw = Buffer.allocUnsafe(999_999);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 29 + 5) & 0xff;
    const largeJpeg = raw.toString('base64');
    expect(largeJpeg.length).toBeLessThanOrEqual(1_333_336);
    expect(isStrictBase64Frame(largeJpeg)).toBe(true);
    expect(
      decodeWindowsCursorFrame(JSON.stringify({ jpeg: largeJpeg, cursor: null }), 1, () => png),
    ).toEqual({ jpeg: largeJpeg, cursor: null });

    const padOne = Buffer.from([1, 2]).toString('base64');
    const padTwo = Buffer.from([1]).toString('base64');
    expect(decodeWindowsCursorFrame(padOne, 1, () => png)).toBe(padOne);
    expect(decodeWindowsCursorFrame(padTwo, 1, () => png)).toBe(padTwo);

    const badBgraSpace = `${cursor.bgra.slice(0, -4)}    `;
    const badBgraUrl = `${cursor.bgra.slice(0, -4)}----`;
    const encode = vi.fn(() => png);
    for (const bgra of [badBgraSpace, badBgraUrl]) {
      expect(decodeWindowsCursorFrame(frame({ ...cursor, bgra }), 1, encode)).toEqual({
        jpeg: 'anBlZw==',
        cursor: null,
      });
    }
    expect(encode).not.toHaveBeenCalled();
  });
});
