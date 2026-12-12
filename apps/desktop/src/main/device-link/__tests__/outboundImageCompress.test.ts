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
  OUTBOUND_IMAGE_RECOMPRESS_MIN_BYTES,
  compressOutboundImage,
  planOutboundImageCompression,
  type OutboundImageTransform,
} from '../outboundImageCompress';

describe('planOutboundImageCompression', () => {
  it('png 只降采样(skipWithoutResize),jpeg 按体积决定是否必重编码', () => {
    expect(planOutboundImageCompression('image/png', 10 * 1024 * 1024)).toEqual({
      format: 'png',
      skipWithoutResize: true,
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
