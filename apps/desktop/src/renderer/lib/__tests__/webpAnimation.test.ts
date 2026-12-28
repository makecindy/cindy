import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { stripAnimatedWebpMetadata } from '../webpAnimation';

const SIZE = 8;
let clean: Buffer;

function chunk(id: string, data: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  return Buffer.concat([Buffer.from(id, 'latin1'), size, data, Buffer.alloc(data.length % 2)]);
}

function exif(orientation: number, little = true): Buffer {
  const data = Buffer.alloc(26);
  data.write(little ? 'II' : 'MM', 'latin1');
  const u16 = (value: number, at: number) => little ? data.writeUInt16LE(value, at) : data.writeUInt16BE(value, at);
  const u32 = (value: number, at: number) => little ? data.writeUInt32LE(value, at) : data.writeUInt32BE(value, at);
  u16(42, 2);
  u32(8, 4);
  u16(1, 8);
  u16(0x0112, 10);
  u16(3, 12);
  u32(1, 14);
  u16(orientation, 18);
  return data;
}

function seal(parts: Buffer[], flags = 0): Buffer {
  const output = Buffer.concat(parts);
  output.writeUInt32LE(output.length - 8, 4);
  output[20] |= flags;
  return output;
}

function split(source: Buffer): Buffer[] {
  const parts = [source.subarray(0, 12)];
  for (let offset = 12; offset < source.length;) {
    const size = source.readUInt32LE(offset + 4);
    const end = offset + 8 + size + size % 2;
    parts.push(source.subarray(offset, end));
    offset = end;
  }
  return parts;
}

const idOf = (part: Buffer) => part.toString('latin1', 0, 4);

async function facts(source: Uint8Array) {
  const image = sharp(source, { animated: true });
  const { pages, delay, loop, hasAlpha, icc, exif: exifData, xmp } = await image.metadata();
  return { pages, delay, loop, hasAlpha, icc, exifData, xmp, pixels: await sharp(source, { animated: true }).raw().toBuffer() };
}

beforeAll(async () => {
  const pixels = Buffer.alloc(SIZE * SIZE * 4 * 2);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels.set(i < pixels.length / 2 ? [200, 40, 10, 128] : [10, 60, 220, 255], i);
  }
  clean = await sharp(pixels, { raw: { width: SIZE, height: SIZE * 2, pageHeight: SIZE, channels: 4 } })
    .withIccProfile('p3').webp({ lossless: true, loop: 3, delay: [70, 130] }).toBuffer();
});

describe('stripAnimatedWebpMetadata', () => {
  it.each([true, false])('removes odd-sized metadata and keeps frames, timing, colour and transparency', async (little) => {
    const dirty = seal([
      clean,
      chunk('EXIF', Buffer.concat([exif(1, little), Buffer.from('SYNTHETIC')])),
      chunk('XMP ', Buffer.from('SYNTHETIC-XMP')),
      chunk('C2PA', Buffer.from('SYNTHETIC-C2PA!')),
    ], 0x0c);
    const original = Buffer.from(dirty);
    const output = stripAnimatedWebpMetadata(dirty)!;
    expect(dirty.equals(original)).toBe(true);
    expect(Buffer.from(output).includes('SYNTHETIC')).toBe(false);
    expect(output[20] & 0x0c).toBe(0);
    expect(output[20] & 0x32).toBe(0x32);
    expect(Buffer.from(output).readUInt32LE(4)).toBe(output.length - 8);
    const [before, after] = await Promise.all([facts(clean), facts(output)]);
    expect(after).toEqual(before);
    expect(after).toMatchObject({ pages: 2, delay: [70, 130], loop: 3, hasAlpha: true });
    expect(after.icc).toBeTruthy();
    expect(after.exifData).toBeUndefined();
    expect(after.xmp).toBeUndefined();
  });

  it('returns the same bytes when there is nothing to remove', () => {
    expect(stripAnimatedWebpMetadata(clean)).toBe(clean);
  });

  it('clears metadata flags that have no matching chunk', () => {
    expect(Buffer.from(stripAnimatedWebpMetadata(seal([clean], 0x0c))!).equals(clean)).toBe(true);
  });

  it.each([
    ['a wrong RIFF size', () => { const bad = Buffer.from(clean); bad.writeUInt32LE(bad.length, 4); return bad; }],
    ['trailing bytes', () => Buffer.concat([clean, Buffer.from('tail')])],
    ['a truncated file', () => seal([clean.subarray(0, -4)])],
    ['a non-zero padding byte', () => { const bad = seal([clean, chunk('XMP ', Buffer.from('odd'))]); bad[bad.length - 1] = 1; return bad; }],
    ['a missing animation flag', () => { const bad = Buffer.from(clean); bad[20] &= ~0x02; return bad; }],
    ['a colour profile without its flag', () => { const bad = Buffer.from(clean); bad[20] &= ~0x20; return bad; }],
    ['a rotated image', () => seal([clean, chunk('EXIF', exif(6))], 0x08)],
    ['unreadable EXIF', () => seal([clean, chunk('EXIF', Buffer.from('broken'))], 0x08)],
    ['a single frame', () => { const parts = split(clean); return seal(parts.filter((part, index) => idOf(part) !== 'ANMF' || index < parts.length - 1)); }],
    ['metadata hidden inside a frame', () => seal(split(clean).map(part => idOf(part) === 'ANMF'
      ? chunk('ANMF', Buffer.concat([part.subarray(8), chunk('XMP ', Buffer.from('hidden'))])) : part))],
  ])('refuses %s', (_label, build) => {
    expect(stripAnimatedWebpMetadata(build())).toBeNull();
  });

  it('refuses a still WebP', async () => {
    const still = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#123456' } }).webp().toBuffer();
    expect(stripAnimatedWebpMetadata(still)).toBeNull();
  });
});
