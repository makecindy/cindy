import { deleteAsync } from 'expo-file-system/legacy';
import { MobileImageWorkCancelledError } from '@/session/mobileImageWorkQueue';
import { describe, expect, it, vi } from 'vitest';
import {
  MOBILE_IMAGE_PREPROCESS_MAX_BYTES,
  MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
  MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE,
  MOBILE_IMAGE_UPLOAD_SKIP_BYTES,
  detectPngAlphaFromBytes,
  detectPngHeaderFromBytes,
  planMobileImageUploadPreprocess,
  preprocessMobileImageForUpload,
  probePngHasAlpha,
  probePngHeader,
  renameForMobileImagePreprocess,
} from '@/session/mobileImagePreprocess';

vi.mock('expo-file-system/legacy', () => ({ deleteAsync: vi.fn() }));

const BIG = MOBILE_IMAGE_UPLOAD_SKIP_BYTES + 1;
const SMALL = MOBILE_IMAGE_UPLOAD_SKIP_BYTES - 1;
const LONG = MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE;

describe('planMobileImageUploadPreprocess', () => {
  it('gif 一律跳过(重编码会毁动画)', () => {
    expect(planMobileImageUploadPreprocess({
      mimeType: 'image/gif', size: 10_000_000, width: 4000, height: 3000,
    })).toBeNull();
  });

  it('超大文件不在手机上解码,原样上传(避免整图解码占满内存)', () => {
    for (const mimeType of ['image/jpeg', 'image/png']) {
      expect(planMobileImageUploadPreprocess({
        mimeType, size: MOBILE_IMAGE_PREPROCESS_MAX_BYTES + 1, width: 12000, height: 9000,
      })).toBeNull();
    }
    expect(planMobileImageUploadPreprocess({
      mimeType: 'image/jpeg', size: MOBILE_IMAGE_PREPROCESS_MAX_BYTES, width: 12000, height: 9000,
    })).not.toBeNull();
  });

  it('小尺寸小体积 jpeg 原样上传', () => {
    expect(planMobileImageUploadPreprocess({
      mimeType: 'image/jpeg', size: SMALL, width: 1200, height: 900,
    })).toBeNull();
  });

  it('大体积 jpeg 长边超限时缩到上限并压 0.8', () => {
    const plan = planMobileImageUploadPreprocess({
      mimeType: 'image/jpeg', size: 8_000_000, width: 4032, height: 3024,
    });
    expect(plan).toEqual({
      resize: { width: LONG },
      format: 'jpeg',
      compress: MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
    });
  });

  it('竖图按 height 缩长边', () => {
    const plan = planMobileImageUploadPreprocess({
      mimeType: 'image/jpeg', size: 8_000_000, width: 3024, height: 4032,
    });
    expect(plan?.resize).toEqual({ height: LONG });
  });

  it('大体积但尺寸未知的 jpeg 只重编码不缩尺寸(避免放大)', () => {
    const plan = planMobileImageUploadPreprocess({
      mimeType: 'image/jpeg', size: BIG, width: null, height: null,
    });
    expect(plan).toEqual({ resize: null, format: 'jpeg', compress: MOBILE_IMAGE_UPLOAD_JPEG_QUALITY });
  });

  it('尺寸超限但体积小的 jpeg 仍缩尺寸', () => {
    const plan = planMobileImageUploadPreprocess({
      mimeType: 'image/jpeg', size: SMALL, width: LONG + 1000, height: 2000,
    });
    expect(plan?.resize).toEqual({ width: LONG });
  });

  it('超长截图(如 1080×20000)保留短边可读性,不压到 2048 导致宽仅 ~100px', () => {
    const pngPlan = planMobileImageUploadPreprocess({
      mimeType: 'image/png', size: BIG, width: 1080, height: 20000,
    });
    expect(pngPlan).toEqual({ resize: { height: 14815 }, format: 'png', compress: 1 });

    const jpgPlan = planMobileImageUploadPreprocess({
      mimeType: 'image/jpeg', size: BIG, width: 1080, height: 20000,
    });
    expect(jpgPlan).toEqual({
      resize: { height: 14815 },
      format: 'jpeg',
      compress: MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
    });

    expect(planMobileImageUploadPreprocess({
      mimeType: 'image/png', size: BIG, width: 720, height: 12000,
    })).toBeNull();
    expect(planMobileImageUploadPreprocess({
      mimeType: 'image/jpeg', size: BIG, width: 720, height: 12000,
    })).toEqual({
      resize: null,
      format: 'jpeg',
      compress: MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
    });
  });

  it('png 只在超尺寸时处理并保持 png(不毁透明)', () => {
    expect(planMobileImageUploadPreprocess({
      mimeType: 'image/png', size: 9_000_000, width: 2000, height: 1500,
    })).toBeNull();
    const plan = planMobileImageUploadPreprocess({
      mimeType: 'image/png', size: 9_000_000, width: 1179, height: 2556,
    });
    expect(plan).toEqual({ resize: { height: LONG }, format: 'png', compress: 1 });
  });

  it('webp 与 png 同待遇:只在超尺寸时缩边并输出 png,绝不进 JPEG 分支拍平透明', () => {
    expect(planMobileImageUploadPreprocess({
      mimeType: 'image/webp', size: BIG, width: 2000, height: 1500,
    })).toBeNull();
    const plan = planMobileImageUploadPreprocess({
      mimeType: 'image/webp', size: BIG, width: 3000, height: 2000,
    });
    expect(plan).toEqual({ resize: { width: LONG }, format: 'png', compress: 1 });
  });

  it('mimeType 缺失时按 jpeg 处理', () => {
    const plan = planMobileImageUploadPreprocess({
      size: BIG, width: 4000, height: 3000,
    });
    expect(plan?.format).toBe('jpeg');
  });
});

describe('renameForMobileImagePreprocess', () => {
  it('替换扩展名并保留主名', () => {
    expect(renameForMobileImagePreprocess('IMG_0001.HEIC', 'jpeg')).toBe('IMG_0001.jpg');
    expect(renameForMobileImagePreprocess('shot.png', 'png')).toBe('shot.png');
    expect(renameForMobileImagePreprocess('noext', 'jpeg')).toBe('noext.jpg');
  });
});

describe('preprocessMobileImageForUpload', () => {
  const bigJpeg = {
    uri: 'file:///tmp/a.jpg',
    name: 'a.jpg',
    mimeType: 'image/jpeg',
    size: 8_000_000,
    width: 4032,
    height: 3024,
  };

  it('plan 为 null 时不调 manipulator,原样返回', async () => {
    const run = vi.fn();
    const out = await preprocessMobileImageForUpload({
      uri: 'file:///tmp/s.jpg', name: 's.jpg', mimeType: 'image/jpeg', size: SMALL, width: 800, height: 600,
    }, { run, statSize: vi.fn() });
    expect(out.uri).toBe('file:///tmp/s.jpg');
    expect(run).not.toHaveBeenCalled();
  });

  it('处理成功时返回新 uri / 新 size / 重命名后的文件名', async () => {
    vi.mocked(deleteAsync).mockClear();
    const out = await preprocessMobileImageForUpload(bigJpeg, {
      run: vi.fn().mockResolvedValue({ uri: 'file:///tmp/a-resized.jpg' }),
      statSize: vi.fn().mockResolvedValue(500_000),
    });
    expect(out).toEqual({
      uri: 'file:///tmp/a-resized.jpg',
      name: 'a.jpg',
      mimeType: 'image/jpeg',
      size: 500_000,
    });
    expect(deleteAsync).not.toHaveBeenCalled();
  });

  it('manipulator 抛错时回退原图(压缩失败不能挡发图)', async () => {
    const out = await preprocessMobileImageForUpload(bigJpeg, {
      run: vi.fn().mockRejectedValue(new Error('native boom')),
      statSize: vi.fn(),
    });
    expect(out.uri).toBe(bigJpeg.uri);
    expect(out.size).toBe(bigJpeg.size);
  });

  it.each([
    ['压缩后变大', async (): Promise<number> => bigJpeg.size + 1],
    ['大小未知', async (): Promise<number> => 0],
    ['读取失败', async (): Promise<number> => { throw new Error('stat failed'); }],
  ] as const)('%s 时只清理副本，即使清理失败也能返回原图', async (_, statSize) => {
    const copyUri = 'file:///tmp/a-resized.jpg';
    vi.mocked(deleteAsync).mockReset().mockRejectedValueOnce(new Error('cleanup failed'));
    const out = await preprocessMobileImageForUpload(bigJpeg, {
      run: async () => ({ uri: copyUri }),
      statSize,
    });
    expect(out.uri).toBe(bigJpeg.uri);
    expect(vi.mocked(deleteAsync).mock.calls).toEqual([[copyUri, { idempotent: true }]]);
  });

  it('Android 取消后回收迟到的压缩副本，不回退成可上传的原图', async () => {
    vi.stubEnv('EXPO_OS', 'android');
    try {
      vi.mocked(deleteAsync).mockReset();
      const abort = new AbortController();
      const statSize = vi.fn();
      const output = preprocessMobileImageForUpload(bigJpeg, {
        signal: abort.signal,
        run: async () => {
          abort.abort();
          return { uri: 'file:///tmp/late.jpg' };
        },
        statSize,
      });
      await expect(output).rejects.toBeInstanceOf(MobileImageWorkCancelledError);
      expect(statSize).not.toHaveBeenCalled();
      expect(vi.mocked(deleteAsync).mock.calls).toEqual([['file:///tmp/late.jpg', { idempotent: true }]]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('处理器返回原图 URI 时保留原图', async () => {
    vi.mocked(deleteAsync).mockReset();
    const out = await preprocessMobileImageForUpload(bigJpeg, {
      run: async () => ({ uri: bigJpeg.uri }),
      statSize: async () => 0,
    });
    expect(out.uri).toBe(bigJpeg.uri);
    expect(deleteAsync).not.toHaveBeenCalled();
  });

  it('不透明大 PNG 自动转 JPEG 并改名,含透明或未知透明性 PNG 保守保留 PNG', async () => {
    const pngRun = vi.fn().mockResolvedValue({ uri: 'file:///cache/shot.jpg' });
    const opaqueOut = await preprocessMobileImageForUpload({
      uri: 'file:///photos/Screenshot.png',
      name: 'Screenshot.png',
      mimeType: 'image/png',
      size: 2_500_000,
      width: 1179,
      height: 2000,
    }, {
      probePngHasAlpha: async () => false,
      run: pngRun,
      statSize: async () => 380_000,
    });
    expect(pngRun).toHaveBeenCalledWith('file:///photos/Screenshot.png', {
      resize: null,
      format: 'jpeg',
      compress: MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
    });
    expect(opaqueOut).toEqual({
      uri: 'file:///cache/shot.jpg',
      name: 'Screenshot.jpg',
      mimeType: 'image/jpeg',
      size: 380_000,
    });

    const alphaRun = vi.fn();
    const alphaOut = await preprocessMobileImageForUpload({
      uri: 'file:///photos/Sticker.png',
      name: 'Sticker.png',
      mimeType: 'image/png',
      size: 2_500_000,
      width: 1179,
      height: 2000,
    }, {
      probePngHasAlpha: async () => true,
      run: alphaRun,
      statSize: vi.fn(),
    });
    expect(alphaRun).not.toHaveBeenCalled();
    expect(alphaOut.uri).toBe('file:///photos/Sticker.png');

    const unknownRun = vi.fn().mockResolvedValue({ uri: 'file:///cache/resized.png' });
    const unknownOut = await preprocessMobileImageForUpload({
      uri: 'file:///photos/Tall.png',
      name: 'Tall.png',
      mimeType: 'image/png',
      size: 3_000_000,
      width: 1179,
      height: 2556,
    }, {
      probePngHasAlpha: async () => null,
      run: unknownRun,
      statSize: async () => 1_200_000,
    });
    expect(unknownRun).toHaveBeenCalledWith('file:///photos/Tall.png', {
      resize: { height: LONG },
      format: 'png',
      compress: 1,
    });
    expect(unknownOut).toEqual({
      uri: 'file:///cache/resized.png',
      name: 'Tall.png',
      mimeType: 'image/png',
      size: 1_200_000,
    });
  });

  it('小尺寸小体积 PNG 跳过探测与压缩;不透明 PNG 转 JPEG 反而变大时回退原 PNG 并清理副本', async () => {
    const probe = vi.fn();
    const smallOut = await preprocessMobileImageForUpload({
      uri: 'file:///photos/icon.png',
      name: 'icon.png',
      mimeType: 'image/png',
      size: SMALL,
      width: 800,
      height: 600,
    }, { probePngHasAlpha: probe, run: vi.fn(), statSize: vi.fn() });
    expect(probe).not.toHaveBeenCalled();
    expect(smallOut.uri).toBe('file:///photos/icon.png');

    vi.mocked(deleteAsync).mockReset();
    const biggerOut = await preprocessMobileImageForUpload({
      uri: 'file:///photos/flat-ui.png',
      name: 'flat-ui.png',
      mimeType: 'image/png',
      size: 450_000,
      width: 1000,
      height: 1000,
    }, {
      probePngHasAlpha: async () => false,
      run: async () => ({ uri: 'file:///cache/flat-ui.jpg' }),
      statSize: async () => 600_000,
    });
    expect(biggerOut).toEqual({
      uri: 'file:///photos/flat-ui.png',
      name: 'flat-ui.png',
      mimeType: 'image/png',
      size: 450_000,
    });
    expect(vi.mocked(deleteAsync)).toHaveBeenCalledWith('file:///cache/flat-ui.jpg', { idempotent: true });
  });
});

function buildPngChunk(type: string, dataLength: number, fillByte = 0): Uint8Array {
  const chunk = new Uint8Array(12 + dataLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, dataLength, false);
  for (let i = 0; i < 4; i += 1) chunk[4 + i] = type.charCodeAt(i);
  chunk.fill(fillByte, 8, 8 + dataLength);
  return chunk;
}

function buildTestPng(colorType: number, extraChunks: ReadonlyArray<{ type: string; length: number }>): Uint8Array {
  const signature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = buildPngChunk('IHDR', 13);
  ihdr[8 + 9] = colorType;
  const chunks = [signature, ihdr, ...extraChunks.map((c) => buildPngChunk(c.type, c.length))];
  const total = chunks.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

describe('detectPngAlphaFromBytes & probePngHasAlpha', () => {
  it('准确区分不透明灰度/真彩 PNG、带 tRNS/Alpha PNG、调色板与非法字节', () => {
    expect(detectPngAlphaFromBytes(buildTestPng(2, [{ type: 'sRGB', length: 1 }, { type: 'IDAT', length: 4 }]))).toBe(false);
    expect(detectPngAlphaFromBytes(buildTestPng(0, [{ type: 'IDAT', length: 4 }]))).toBe(false);
    expect(detectPngAlphaFromBytes(buildTestPng(2, [{ type: 'tRNS', length: 6 }, { type: 'IDAT', length: 4 }]))).toBe(true);
    expect(detectPngAlphaFromBytes(buildTestPng(0, [{ type: 'tRNS', length: 2 }, { type: 'IDAT', length: 4 }]))).toBe(true);
    expect(detectPngAlphaFromBytes(buildTestPng(6, [{ type: 'IDAT', length: 4 }]))).toBe(true);
    expect(detectPngAlphaFromBytes(buildTestPng(4, [{ type: 'IDAT', length: 4 }]))).toBe(true);
    expect(detectPngAlphaFromBytes(buildTestPng(3, [{ type: 'IDAT', length: 4 }]))).toBeNull();
    expect(detectPngAlphaFromBytes(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBeNull();
    expect(detectPngAlphaFromBytes(new Uint8Array(10))).toBeNull();
  });

  it('probePngHasAlpha 越过超过 4 KiB 的 iCCP 元数据块仍能定位 IDAT/tRNS 并关闭句柄', async () => {
    const makeHandle = (data: Uint8Array) => {
      const close = vi.fn();
      let offset = 0;
      const handle = {
        get offset() { return offset; },
        set offset(next: number | null) { offset = next ?? 0; },
        readBytes: vi.fn(async (length: number) => data.slice(offset, offset + length)),
        close,
      };
      return handle;
    };

    const opaqueBytes = buildTestPng(2, [{ type: 'iCCP', length: 8192 }, { type: 'IDAT', length: 4 }]);
    const opaqueHandle = makeHandle(opaqueBytes);
    await expect(probePngHasAlpha('file:///photos/icc-opaque.png', { openFile: () => opaqueHandle })).resolves.toBe(false);
    expect(opaqueHandle.close).toHaveBeenCalledOnce();

    const trnsBytes = buildTestPng(2, [{ type: 'iCCP', length: 8192 }, { type: 'tRNS', length: 6 }, { type: 'IDAT', length: 4 }]);
    const trnsHandle = makeHandle(trnsBytes);
    await expect(probePngHasAlpha('file:///photos/icc-trns.png', { openFile: () => trnsHandle })).resolves.toBe(true);
    expect(trnsHandle.close).toHaveBeenCalledOnce();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(probePngHasAlpha('file:///photos/unreadable.png', {
        openFile: () => { throw Object.assign(new Error('secret /photos/unreadable.png permission denied'), { code: 'EACCES' }); },
      })).resolves.toBeNull();
      await expect(probePngHasAlpha('file:///photos/unreadable-2.png', {
        openFile: () => { throw Object.assign(new Error('secret /photos/unreadable-2.png permission denied'), { code: 'EACCES' }); },
      })).resolves.toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith('[mobile-image-preprocess]', {
        operation: 'probePngHeader',
        phase: 'open',
        code: 'EACCES',
      });
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('unreadable');
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('secret');

      await expect(probePngHeader('content://photos/prefix-fail.png', {
        readPrefixBytes: async () => { throw Object.assign(new Error('content resolver crash'), { code: 'EIO' }); },
      })).resolves.toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenLastCalledWith('[mobile-image-preprocess]', {
        operation: 'probePngHeader',
        phase: 'readPrefix',
        code: 'EIO',
      });

      await expect(probePngHeader('content://photos/not-a-png.jpg', {
        readPrefixBytes: async () => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]),
      })).resolves.toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('大块 PNG 首段成功但后续块头连续读取失败时仅记录一次诊断，成功恢复后再失败才重新记录', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const largeIccpBytes = buildTestPng(2, [{ type: 'iCCP', length: 8192 }, { type: 'IDAT', length: 4 }]);
      const makeFailingSeekHandle = () => {
        const close = vi.fn();
        let offset = 0;
        let calls = 0;
        return {
          get offset() { return offset; },
          set offset(next: number | null) { offset = next ?? 0; },
          readBytes: vi.fn(async (length: number) => {
            calls += 1;
            if (calls === 1) return largeIccpBytes.slice(offset, offset + length);
            throw Object.assign(new Error('seek read EIO /photos/secret.png'), { code: 'EIO' });
          }),
          close,
        };
      };

      const firstHandle = makeFailingSeekHandle();
      const secondHandle = makeFailingSeekHandle();
      await expect(probePngHeader('file:///photos/icc-fail-1.png', { openFile: () => firstHandle })).resolves.toBeNull();
      await expect(probePngHeader('file:///photos/icc-fail-2.png', { openFile: () => secondHandle })).resolves.toBeNull();
      expect(firstHandle.close).toHaveBeenCalledOnce();
      expect(secondHandle.close).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith('[mobile-image-preprocess]', {
        operation: 'probePngHeader',
        phase: 'read',
        code: 'EIO',
      });

      const okHandle = {
        offset: 0 as number | null,
        readBytes: vi.fn(async (length: number) => largeIccpBytes.slice(okHandle.offset ?? 0, (okHandle.offset ?? 0) + length)),
        close: vi.fn(),
      };
      await expect(probePngHeader('file:///photos/icc-ok.png', { openFile: () => okHandle })).resolves.toEqual({
        animated: false,
        hasAlpha: false,
      });
      expect(okHandle.close).toHaveBeenCalledOnce();

      const thirdHandle = makeFailingSeekHandle();
      await expect(probePngHeader('file:///photos/icc-fail-3.png', { openFile: () => thirdHandle })).resolves.toBeNull();
      expect(thirdHandle.close).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('handle.close() 抛错时保留探测结果并按阶段独立节流记录 close 诊断，不与 read 故障互相冲掉', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const opaqueBytes = buildTestPng(2, [{ type: 'IDAT', length: 4 }]);
      const makeCloseFailHandle = (failRead: boolean) => {
        let offset = 0;
        return {
          get offset() { return offset; },
          set offset(next: number | null) { offset = next ?? 0; },
          readBytes: vi.fn(async (length: number) => {
            if (failRead) throw Object.assign(new Error('read EIO /photos/secret.png'), { code: 'EIO' });
            return opaqueBytes.slice(offset, offset + length);
          }),
          close: vi.fn(() => {
            throw Object.assign(new Error('close EBADF /photos/secret.png'), { code: 'EBADF' });
          }),
        };
      };

      await expect(probePngHeader('file:///photos/close-fail-1.png', { openFile: () => makeCloseFailHandle(false) })).resolves.toEqual({
        animated: false,
        hasAlpha: false,
      });
      await expect(probePngHeader('file:///photos/close-fail-2.png', { openFile: () => makeCloseFailHandle(false) })).resolves.toEqual({
        animated: false,
        hasAlpha: false,
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith('[mobile-image-preprocess]', {
        operation: 'probePngHeader',
        phase: 'close',
        code: 'EBADF',
      });
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('secret');

      await expect(probePngHeader('file:///photos/both-fail-1.png', { openFile: () => makeCloseFailHandle(true) })).resolves.toBeNull();
      await expect(probePngHeader('file:///photos/both-fail-2.png', { openFile: () => makeCloseFailHandle(true) })).resolves.toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenLastCalledWith('[mobile-image-preprocess]', {
        operation: 'probePngHeader',
        phase: 'read',
        code: 'EIO',
      });

      const healthyHandle = {
        offset: 0 as number | null,
        readBytes: vi.fn(async (length: number) => opaqueBytes.slice(healthyHandle.offset ?? 0, (healthyHandle.offset ?? 0) + length)),
        close: vi.fn(),
      };
      await expect(probePngHeader('file:///photos/healthy.png', { openFile: () => healthyHandle })).resolves.toEqual({
        animated: false,
        hasAlpha: false,
      });
      await expect(probePngHeader('file:///photos/close-fail-3.png', { openFile: () => makeCloseFailHandle(false) })).resolves.toEqual({
        animated: false,
        hasAlpha: false,
      });
      expect(warnSpy).toHaveBeenCalledTimes(3);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('含 acTL 的动态 PNG(APNG)在前缀探测与大块寻址探测两条路径均识别为动画并跳过重编码', async () => {
    const rgbApng = buildTestPng(2, [{ type: 'acTL', length: 8 }, { type: 'fcTL', length: 26 }, { type: 'IDAT', length: 4 }]);
    const rgbaApng = buildTestPng(6, [{ type: 'acTL', length: 8 }, { type: 'IDAT', length: 4 }]);
    const trnsThenApng = buildTestPng(2, [{ type: 'tRNS', length: 6 }, { type: 'acTL', length: 8 }, { type: 'IDAT', length: 4 }]);
    expect(detectPngHeaderFromBytes(rgbApng)).toEqual({ animated: true, hasAlpha: null });
    expect(detectPngHeaderFromBytes(rgbaApng)).toEqual({ animated: true, hasAlpha: null });
    expect(detectPngHeaderFromBytes(trnsThenApng)).toEqual({ animated: true, hasAlpha: null });

    const iccApng = buildTestPng(2, [{ type: 'iCCP', length: 8192 }, { type: 'acTL', length: 8 }, { type: 'IDAT', length: 4 }]);
    const close = vi.fn();
    let offset = 0;
    const seekHandle = {
      get offset() { return offset; },
      set offset(next: number | null) { offset = next ?? 0; },
      readBytes: vi.fn(async (length: number) => iccApng.slice(offset, offset + length)),
      close,
    };
    await expect(probePngHeader('file:///photos/icc-apng.png', { openFile: () => seekHandle })).resolves.toEqual({
      animated: true,
      hasAlpha: null,
    });
    expect(close).toHaveBeenCalledOnce();

    const run = vi.fn();
    const out = await preprocessMobileImageForUpload({
      uri: 'file:///photos/anim.png',
      name: 'anim.png',
      mimeType: 'image/png',
      size: 2_500_000,
      width: 1200,
      height: 1200,
    }, {
      probePngHeader: async () => detectPngHeaderFromBytes(rgbApng),
      run,
      statSize: vi.fn(),
    });
    expect(run).not.toHaveBeenCalled();
    expect(out).toEqual({
      uri: 'file:///photos/anim.png',
      name: 'anim.png',
      mimeType: 'image/png',
      size: 2_500_000,
    });

    const oversizedOut = await preprocessMobileImageForUpload({
      uri: 'file:///photos/anim-big.png',
      name: 'anim-big.png',
      mimeType: 'image/png',
      size: 3_000_000,
      width: 3000,
      height: 2000,
    }, {
      probePngHeader: async () => detectPngHeaderFromBytes(rgbaApng),
      run,
      statSize: vi.fn(),
    });
    expect(run).not.toHaveBeenCalled();
    expect(oversizedOut.uri).toBe('file:///photos/anim-big.png');
  });
});
