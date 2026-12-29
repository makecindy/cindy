import { readFileSync } from 'node:fs';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, describe, it, expect, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import sharp from 'sharp';
import { setSharpForTest, setSharpLoaderForTest, type SharpModule } from '../../utils/lazySharp';
import {
  OUTBOUND_IMAGE_HARD_MAX_LONG_EDGE,
  OUTBOUND_IMAGE_JPEG_QUALITY,
  OUTBOUND_IMAGE_MAX_EDGE,
  OUTBOUND_IMAGE_MAX_PIXELS,
  OUTBOUND_IMAGE_MIN_SHORT_EDGE,
  OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES,
  OUTBOUND_IMAGE_RECOMPRESS_MIN_BYTES,
  compressOutboundImage,
  planOutboundImageCompression,
  type OutboundImageTransform,
} from '../outboundImageCompress';

describe('planOutboundImageCompression', () => {
  it('png 与 jpeg 按体积门槛决定是否免缩边重编码', () => {
    expect(
      planOutboundImageCompression('image/png', OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES + 1),
    ).toEqual({
      format: 'png',
      skipWithoutResize: false,
      convertOpaquePngToJpeg: true,
    });
    expect(
      planOutboundImageCompression('image/png', OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES),
    ).toEqual({
      format: 'png',
      skipWithoutResize: true,
      convertOpaquePngToJpeg: true,
    });
    expect(
      planOutboundImageCompression('image/jpeg', OUTBOUND_IMAGE_RECOMPRESS_MIN_BYTES + 1),
    ).toEqual({ format: 'jpeg', skipWithoutResize: false });
    expect(planOutboundImageCompression('image/jpeg', OUTBOUND_IMAGE_RECOMPRESS_MIN_BYTES)).toEqual(
      { format: 'jpeg', skipWithoutResize: true },
    );
  });

  it('gif / webp / 非图片 / 未知 mime 直通不压', () => {
    expect(planOutboundImageCompression('image/gif', 100)).toBeNull();
    expect(planOutboundImageCompression('image/webp', 100)).toBeNull();
    expect(planOutboundImageCompression('application/pdf', 100)).toBeNull();
    expect(planOutboundImageCompression(undefined, 100)).toBeNull();
  });
});

describe('compressOutboundImage', () => {
  const bigJpeg = Buffer.alloc(OUTBOUND_IMAGE_RECOMPRESS_MIN_BYTES + 1, 7);

  it('需要缩边的双帧 APNG 保留原图，避免重编码只剩首帧', async () => {
    const uint32 = (value: number) => {
      const bytes = Buffer.alloc(4);
      bytes.writeUInt32BE(value);
      return bytes;
    };
    const chunk = (type: string, ...parts: Buffer[]) => {
      const body = Buffer.concat([Buffer.from(type), ...parts]);
      return Buffer.concat([uint32(body.length - 4), body, uint32(crc32(body))]);
    };
    const width = 2400;
    const height = 1200;
    const dimensions = Buffer.concat([uint32(width), uint32(height)]);
    const frame = (sequence: number) => chunk(
      'fcTL', uint32(sequence), dimensions, Buffer.alloc(8), Buffer.from([0, 1, 0, 2, 0, 0]),
    );
    const pixels = Buffer.alloc((width + 1) * height);
    const black = deflateSync(pixels);
    pixels.fill(255);
    for (let row = 0; row < height; row++) pixels[row * (width + 1)] = 0;
    const apng = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', dimensions, Buffer.from([8, 0, 0, 0, 0])),
      chunk('acTL', uint32(2), uint32(0)),
      frame(0), chunk('IDAT', black),
      frame(1), chunk('fdAT', uint32(2), deflateSync(pixels)),
      chunk('IEND'),
    ]);
    expect((await sharp(apng).metadata()).width).toBe(width);
    const result = await compressOutboundImage(apng, 'image/png');
    expect((result?.bytes ?? apng).includes('acTL')).toBe(true);
    expect(result).toBeNull();
  });

  it('直通格式不调 transform', async () => {
    const transform = vi.fn<OutboundImageTransform>();
    expect(await compressOutboundImage(Buffer.from([1]), 'image/gif', { transform })).toBeNull();
    expect(transform).not.toHaveBeenCalled();
  });

  it('按 plan 组装 transform 入参,产物更小则采纳', async () => {
    const out = Buffer.alloc(100 * 1024, 1);
    const transform = vi.fn<OutboundImageTransform>().mockResolvedValue(out);
    const result = await compressOutboundImage(bigJpeg, 'image/jpeg', { transform });
    expect(transform).toHaveBeenCalledTimes(1);
    expect(transform).toHaveBeenCalledTimes(1);
    const transformInput = transform.mock.calls[0]?.[0];
    expect(transformInput?.bytes).toBe(bigJpeg);
    expect(transformInput).toMatchObject({
      maxEdge: OUTBOUND_IMAGE_MAX_EDGE,
      minShortEdge: OUTBOUND_IMAGE_MIN_SHORT_EDGE,
      maxPixels: OUTBOUND_IMAGE_MAX_PIXELS,
      hardMaxLongEdge: OUTBOUND_IMAGE_HARD_MAX_LONG_EDGE,
      format: 'jpeg',
      quality: OUTBOUND_IMAGE_JPEG_QUALITY,
      skipWithoutResize: false,
    });
    expect(result?.bytes).toBe(out);
    expect(result).toMatchObject({ contentType: 'image/jpeg', ext: 'jpg' });
  }, 15_000);

  it('png 产物保持 png 类型标注', async () => {
    const out = Buffer.alloc(10, 1);
    const result = await compressOutboundImage(Buffer.alloc(100, 2), 'image/png', {
      transform: vi.fn<OutboundImageTransform>().mockResolvedValue(out),
    });
    expect(result).toEqual({ bytes: out, contentType: 'image/png', ext: 'png' });
  });

  it('transform 放弃(skip 规则)/ 产物不更小 / 抛错 → 一律回退原字节(null)', async () => {
    expect(
      await compressOutboundImage(bigJpeg, 'image/jpeg', {
        transform: vi.fn<OutboundImageTransform>().mockResolvedValue(null),
      }),
    ).toBeNull();
    expect(
      await compressOutboundImage(bigJpeg, 'image/jpeg', {
        transform: vi
          .fn<OutboundImageTransform>()
          .mockResolvedValue(Buffer.alloc(bigJpeg.byteLength, 1)),
      }),
    ).toBeNull();
    expect(
      await compressOutboundImage(bigJpeg, 'image/jpeg', {
        transform: vi.fn<OutboundImageTransform>().mockRejectedValue(new Error('sharp boom')),
      }),
    ).toBeNull();
  });
  it('真实 sharp 压缩：1080×20000 超长截图保住 800px 短边，普通 2400×1800 仍压到 2048 长边', async () => {
    const makeStripedJpeg = async (w: number, h: number) => {
      const row = Buffer.alloc(w * 3);
      for (let x = 0; x < w; x++) {
        const v = (x % 17) < 8 ? 30 : 230;
        row[x * 3] = v;
        row[x * 3 + 1] = (x * 5) & 255;
        row[x * 3 + 2] = 255 - v;
      }
      const raw = Buffer.allocUnsafe(w * h * 3);
      for (let y = 0; y < h; y++) row.copy(raw, y * w * 3);
      return sharp(raw, { raw: { width: w, height: h, channels: 3 } })
        .jpeg({ quality: 95 })
        .toBuffer();
    };

    const longShot = await makeStripedJpeg(1080, 20000);
    const longOut = await compressOutboundImage(longShot, 'image/jpeg');
    expect(longOut).not.toBeNull();
    const longMeta = await sharp(longOut!.bytes).metadata();
    expect(longMeta.width).toBe(800);
    expect(longMeta.height).toBe(14815);
    expect(longOut!.bytes.byteLength).toBeLessThan(longShot.byteLength);

    const normalPhoto = await makeStripedJpeg(2400, 1800);
    const normalOut = await compressOutboundImage(normalPhoto, 'image/jpeg');
    expect(normalOut).not.toBeNull();
    const normalMeta = await sharp(normalOut!.bytes).metadata();
    expect(normalMeta.width).toBe(OUTBOUND_IMAGE_MAX_EDGE);
    expect(normalMeta.height).toBe(1536);
  });

  it('真实 sharp：无透明通道与全 255 alpha 大 PNG 转 JPEG，含透明像素与小 PNG 保留 PNG，变大时回退', async () => {
    const makeNoisyPng = async (w: number, h: number, channels: 3 | 4, transparentPixel = false) => {
      const raw = Buffer.allocUnsafe(w * h * channels);
      let seed = 0x12345678;
      for (let i = 0; i < w * h; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const base = i * channels;
        raw[base] = (seed >>> 24) & 255;
        raw[base + 1] = (seed >>> 16) & 255;
        raw[base + 2] = (seed >>> 8) & 255;
        if (channels === 4) {
          raw[base + 3] = transparentPixel && i === 0 ? 128 : 255;
        }
      }
      return sharp(raw, { raw: { width: w, height: h, channels } })
        .png({ compressionLevel: 1 })
        .toBuffer();
    };

    const opaqueRgbPng = await makeNoisyPng(420, 420, 3);
    expect(opaqueRgbPng.byteLength).toBeGreaterThan(OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES);
    const rgbResult = await compressOutboundImage(opaqueRgbPng, 'image/png');
    expect(rgbResult).not.toBeNull();
    expect(rgbResult).toMatchObject({ contentType: 'image/jpeg', ext: 'jpg' });
    expect(rgbResult!.bytes.byteLength).toBeLessThan(opaqueRgbPng.byteLength);
    expect((await sharp(rgbResult!.bytes).metadata()).format).toBe('jpeg');

    const ihdrLength = opaqueRgbPng.readUInt32BE(8);
    const afterIhdr = 8 + 4 + 4 + ihdrLength + 4;
    const acTlChunk = Buffer.from([
      0, 0, 0, 8,
      0x61, 0x63, 0x54, 0x4c,
      0, 0, 0, 2,
      0, 0, 0, 0,
      0xf5, 0x99, 0x5e, 0x64,
    ]);
    const opaqueApng = Buffer.concat([
      opaqueRgbPng.subarray(0, afterIhdr),
      acTlChunk,
      opaqueRgbPng.subarray(afterIhdr),
    ]);
    expect(opaqueApng.byteLength).toBeGreaterThan(OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES);
    expect(await compressOutboundImage(opaqueApng, 'image/png')).toBeNull();

    const opaqueRgbaPng = await makeNoisyPng(420, 420, 4, false);
    expect(opaqueRgbaPng.byteLength).toBeGreaterThan(OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES);
    expect((await sharp(opaqueRgbaPng).metadata()).hasAlpha).toBe(true);
    const rgbaResult = await compressOutboundImage(opaqueRgbaPng, 'image/png');
    expect(rgbaResult).not.toBeNull();
    expect(rgbaResult).toMatchObject({ contentType: 'image/jpeg', ext: 'jpg' });
    expect(rgbaResult!.bytes.byteLength).toBeLessThan(opaqueRgbaPng.byteLength);

    const transparentPng = await makeNoisyPng(420, 420, 4, true);
    expect(transparentPng.byteLength).toBeGreaterThan(OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES);
    expect(await compressOutboundImage(transparentPng, 'image/png')).toBeNull();

    const raw16 = new Uint16Array(320 * 320 * 4);
    let seed16 = 0x12345678;
    for (let i = 0; i < 320 * 320; i++) {
      seed16 = (Math.imul(seed16, 1664525) + 1013904223) >>> 0;
      const base = i * 4;
      raw16[base] = (seed16 >>> 16) & 65535;
      raw16[base + 1] = seed16 & 65535;
      raw16[base + 2] = ((seed16 >>> 8) ^ seed16) & 65535;
      raw16[base + 3] = 255;
    }
    const semiTransparent16BitPng = await sharp(raw16, {
      raw: { width: 320, height: 320, channels: 4 },
    })
      .toColourspace('rgb16')
      .png({ compressionLevel: 1 })
      .toBuffer();
    expect(semiTransparent16BitPng.byteLength).toBeGreaterThan(OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES);
    expect(await compressOutboundImage(semiTransparent16BitPng, 'image/png')).toBeNull();

    const oversizedTransparentPng = await makeNoisyPng(2400, 1200, 4, true);
    const resizedTransparent = await compressOutboundImage(oversizedTransparentPng, 'image/png');
    expect(resizedTransparent).not.toBeNull();
    expect(resizedTransparent).toMatchObject({ contentType: 'image/png', ext: 'png' });
    const resizedTransparentMeta = await sharp(resizedTransparent!.bytes).metadata();
    expect(resizedTransparentMeta.format).toBe('png');
    expect(resizedTransparentMeta.hasAlpha).toBe(true);
    expect(resizedTransparentMeta.width).toBe(OUTBOUND_IMAGE_MAX_EDGE);

    const smallOpaquePng = await makeNoisyPng(100, 100, 3);
    expect(smallOpaquePng.byteLength).toBeLessThanOrEqual(OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES);
    expect(await compressOutboundImage(smallOpaquePng, 'image/png')).toBeNull();

    const largerOutput = await compressOutboundImage(opaqueRgbPng, 'image/png', {
      transform: vi.fn<OutboundImageTransform>().mockResolvedValue({
        bytes: Buffer.alloc(opaqueRgbPng.byteLength + 16, 1),
        format: 'jpeg',
      }),
    });
    expect(largerOutput).toBeNull();
  });

  it('真实 sharp：HDR（cICP / ICC cicp / cLLI）、非 sRGB cICP 与 16 位不透明 PNG 保持原样，SDR Display P3 PNG 转 JPEG 并保留 ICC', async () => {
    const crcTable = Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c >>> 0;
    });
    const pngChunk = (type: string, data: Buffer): Buffer => {
      const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
      let crc = 0xffffffff;
      for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
      const out = Buffer.alloc(body.length + 8);
      out.writeUInt32BE(data.length, 0);
      body.copy(out, 4);
      out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
      return out;
    };
    const insertAfterIhdr = (png: Buffer, chunk: Buffer): Buffer => {
      const afterIhdr = 8 + 4 + 4 + png.readUInt32BE(8) + 4;
      return Buffer.concat([png.subarray(0, afterIhdr), chunk, png.subarray(afterIhdr)]);
    };

    const raw = Buffer.alloc(420 * 420 * 3);
    let seed = 0x51525354;
    for (let i = 0; i < 420 * 420; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const base = i * 3;
      raw[base] = (seed >>> 24) & 255;
      raw[base + 1] = (seed >>> 16) & 255;
      raw[base + 2] = (seed >>> 8) & 255;
    }
    const opaqueRgbPng = await sharp(raw, { raw: { width: 420, height: 420, channels: 3 } })
      .png({ compressionLevel: 1 })
      .toBuffer();
    expect(opaqueRgbPng.byteLength).toBeGreaterThan(OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES);

    const pqCicpPng = insertAfterIhdr(opaqueRgbPng, pngChunk('cICP', Buffer.from([9, 16, 0, 1])));
    expect(await compressOutboundImage(pqCicpPng, 'image/png')).toBeNull();

    const hlgCicpPng = insertAfterIhdr(opaqueRgbPng, pngChunk('cICP', Buffer.from([9, 18, 0, 1])));
    expect(await compressOutboundImage(hlgCicpPng, 'image/png')).toBeNull();

    const p3CicpOnlyPng = insertAfterIhdr(opaqueRgbPng, pngChunk('cICP', Buffer.from([12, 13, 0, 1])));
    expect(await compressOutboundImage(p3CicpOnlyPng, 'image/png')).toBeNull();

    const clliData = Buffer.alloc(8);
    clliData.writeUInt32BE(1000 * 10_000, 0);
    const clliPng = insertAfterIhdr(opaqueRgbPng, pngChunk('cLLI', clliData));
    expect(await compressOutboundImage(clliPng, 'image/png')).toBeNull();

    const pqFixture = readFileSync(
      path.join(__dirname, '..', '..', '__tests__', 'fixtures', 'hdr-avatar', 'pq-bt2100.png'),
    );
    const pqIcc = (await sharp(pqFixture).metadata()).icc!;
    const iccPqPng = insertAfterIhdr(
      opaqueRgbPng,
      pngChunk('iCCP', Buffer.concat([Buffer.from('pq\0\0', 'latin1'), deflateSync(pqIcc)])),
    );
    expect((await sharp(iccPqPng).metadata()).icc?.byteLength).toBe(pqIcc.byteLength);
    expect(await compressOutboundImage(iccPqPng, 'image/png')).toBeNull();

    const raw16 = new Uint16Array(320 * 320 * 3);
    for (let i = 0; i < raw16.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw16[i] = seed & 65535;
    }
    const opaque16BitPng = await sharp(raw16, { raw: { width: 320, height: 320, channels: 3 } })
      .toColourspace('rgb16')
      .png({ compressionLevel: 1 })
      .toBuffer();
    expect(opaque16BitPng.byteLength).toBeGreaterThan(OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES);
    expect(await compressOutboundImage(opaque16BitPng, 'image/png')).toBeNull();

    const sdrP3Png = await sharp(raw, { raw: { width: 420, height: 420, channels: 3 } })
      .withIccProfile('p3')
      .png({ compressionLevel: 1 })
      .toBuffer();
    const sdrP3Meta = await sharp(sdrP3Png).metadata();
    expect(sdrP3Png.byteLength).toBeGreaterThan(OUTBOUND_IMAGE_PNG_TO_JPEG_MIN_BYTES);
    expect(sdrP3Meta.icc?.byteLength).toBeGreaterThan(0);
    const sdrP3Result = await compressOutboundImage(sdrP3Png, 'image/png');
    expect(sdrP3Result).not.toBeNull();
    expect(sdrP3Result).toMatchObject({ contentType: 'image/jpeg', ext: 'jpg' });
    expect(sdrP3Result!.bytes.byteLength).toBeLessThan(sdrP3Png.byteLength);
    const sdrP3OutMeta = await sharp(sdrP3Result!.bytes).metadata();
    expect(sdrP3OutMeta.format).toBe('jpeg');
    expect(sdrP3OutMeta.icc?.byteLength).toBe(sdrP3Meta.icc?.byteLength);
  });
});

describe('mayCompressOutboundImage', () => {
  afterEach(() => {
    setSharpForTest(null);
    setSharpLoaderForTest(null);
  });

  it('png/jpeg 可能压,gif/webp/未知 mime 恒直通(调用方据此决定是否读盘)', async () => {
    const { mayCompressOutboundImage } = await import('../outboundImageCompress');
    expect(mayCompressOutboundImage('image/png')).toBe(true);
    expect(mayCompressOutboundImage('image/jpeg')).toBe(true);
    expect(mayCompressOutboundImage('image/gif')).toBe(false);
    expect(mayCompressOutboundImage('image/webp')).toBe(false);
    expect(mayCompressOutboundImage(undefined)).toBe(false);
  });

  it('reuses lazySharp and degrades cleanly when sharp is unavailable', async () => {
    const compressed = Buffer.alloc(64, 3);
    const toBuffer = vi.fn().mockResolvedValue(compressed);
    const jpeg = vi.fn(() => ({ toBuffer }));
    const resize = vi.fn(() => ({ jpeg }));
    const metadata = vi.fn().mockResolvedValue({ width: 4000, height: 3000 });
    const rotate = vi.fn(() => ({ metadata, resize, jpeg }));
    const mockSharp = vi.fn(() => ({ rotate })) as unknown as SharpModule;
    setSharpForTest(mockSharp);

    const bigJpeg = Buffer.alloc(OUTBOUND_IMAGE_RECOMPRESS_MIN_BYTES + 1, 7);
    const result = await compressOutboundImage(bigJpeg, 'image/jpeg');
    expect(mockSharp).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ bytes: compressed, contentType: 'image/jpeg', ext: 'jpg' });

    setSharpForTest(null);
    setSharpLoaderForTest(() => {
      throw new Error('sharp missing');
    });
    expect(await compressOutboundImage(bigJpeg, 'image/jpeg')).toBeNull();
  });
});
