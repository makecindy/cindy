import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import {
  assertMobileImageSize,
  buildMobileImageAttachmentCandidate,
  convertMobileImageToJpegNative,
  needsJpegConversion,
} from '@/session/mobileImageAttachment';
import {
  MOBILE_IMAGE_ORIGINAL_JPEG_QUALITY,
  MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
  MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE,
} from '@/session/mobileImagePreprocess';
import { createMobileLocalAttachmentUploadController } from '@/session/mobileLocalAttachmentUpload';
import type { RemoteSerializedAttachment } from '@/session/types';

const manipulatorMock = vi.hoisted(() => ({
  manipulate: vi.fn(),
}));

vi.mock('expo-image-manipulator', () => ({
  ImageManipulator: { manipulate: manipulatorMock.manipulate },
  SaveFormat: { JPEG: 'jpeg' },
}));

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

beforeEach(() => {
  manipulatorMock.manipulate.mockReset();
});

describe('mobileImageAttachment', () => {
  it('uses the picker filename, mime type, and size when available', () => {
    expect(buildMobileImageAttachmentCandidate({
      uri: 'file:///tmp/photo.png',
      fileName: 'camera.png',
      fileSize: 1234,
      mimeType: 'image/png',
    }, 0)).toEqual({
      uri: 'file:///tmp/photo.png',
      name: 'camera.png',
      size: 1234,
      mimeType: 'image/png',
    });
  });

  it('falls back to uri basename and inferred mime type', () => {
    expect(buildMobileImageAttachmentCandidate({
      uri: 'file:///tmp/library/photo.webp?cache=1',
      fileName: null,
      fileSize: null,
      mimeType: null,
    }, 0)).toEqual({
      uri: 'file:///tmp/library/photo.webp?cache=1',
      name: 'photo.webp',
      size: 0,
      mimeType: 'image/webp',
    });
  });

  it('generates a stable filename when native picker does not provide one', () => {
    expect(buildMobileImageAttachmentCandidate({
      uri: 'ph://asset-id-without-extension',
      mimeType: 'image/jpeg',
    }, 2)).toMatchObject({
      name: 'mobile-image-3.jpg',
      mimeType: 'image/jpeg',
    });
  });

  it('rejects missing uri and invalid sizes with user-facing errors', () => {
    expect(() => buildMobileImageAttachmentCandidate({ uri: '' }, 0)).toThrow('没有读取到可上传的图片');
    expect(() => assertMobileImageSize(0)).toThrow('图片为空');
    expect(() => assertMobileImageSize(3 * 1024 ** 3)).not.toThrow();
  });
});

describe('buildMobileImageAttachmentCandidate · HEIC / HEIF 归一(#3889)', () => {
  it('白名单格式(png / jpg / webp)不带 resolve 钩子,候选形状不变', () => {
    for (const [fileName, mimeType] of [['a.png', 'image/png'], ['b.JPG', null], ['c.webp', 'image/webp']] as const) {
      const candidate = buildMobileImageAttachmentCandidate({ uri: `file:///tmp/${fileName}`, fileName, mimeType }, 0);
      expect(candidate).not.toHaveProperty('resolve');
    }
  });

  it('文件名为 .heic / .HEIF 时带 resolve:预览仍用原始 uri,就位时转 JPEG 并改名', async () => {
    const convertToJpeg = vi.fn().mockResolvedValue('file:///tmp/converted.jpg');
    const candidate = buildMobileImageAttachmentCandidate({
      uri: 'file:///tmp/IMG_0001.HEIF',
      fileName: 'IMG_0001.HEIF',
      fileSize: 321,
      mimeType: null,
    }, 0, { convertToJpeg });
    expect(candidate).toMatchObject({ uri: 'file:///tmp/IMG_0001.HEIF', name: 'IMG_0001.HEIF', size: 321 });
    expect(convertToJpeg).not.toHaveBeenCalled();
    await expect(candidate.resolve!()).resolves.toEqual({
      uri: 'file:///tmp/converted.jpg',
      name: 'IMG_0001.jpg',
      mimeType: 'image/jpeg',
      size: 0,
      skipPreprocess: true,
      alreadySnapshotted: true,
    });
    expect(convertToJpeg).toHaveBeenCalledWith('file:///tmp/IMG_0001.HEIF');
  });

  it('MIME 明示 image/heic 即使文件名扩展名像白名单也转 JPEG(MIME 为准)', async () => {
    const convertToJpeg = vi.fn().mockResolvedValue('file:///tmp/shot.jpg');
    const candidate = buildMobileImageAttachmentCandidate({
      uri: 'file:///tmp/screenshot.png',
      fileName: 'screenshot.png',
      mimeType: 'image/heic',
    }, 3, { convertToJpeg });
    await expect(candidate.resolve!()).resolves.toEqual({
      uri: 'file:///tmp/shot.jpg',
      name: 'screenshot.jpg',
      mimeType: 'image/jpeg',
      size: 0,
      skipPreprocess: true,
      alreadySnapshotted: true,
    });
  });

  it.each([
    ['横图超长边按 width 缩边', 4032, 3024, { width: MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE }],
    ['竖图超长边按 height 缩边', 1179, 2556, { height: MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE }],
    ['方图超长边按 width 缩边', 3000, 3000, { width: MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE }],
  ] as const)('大尺寸 HEIC 一次转码并缩边(%s), 跳过 preprocess 避免二次有损压缩', async (_label, width, height, expectedResize) => {
    const convertToJpeg = vi.fn().mockResolvedValue('file:///tmp/resized.jpg');
    const candidate = buildMobileImageAttachmentCandidate({
      uri: 'file:///tmp/IMG_4032.HEIC',
      fileName: 'IMG_4032.HEIC',
      fileSize: 4_200_000,
      mimeType: 'image/heic',
      width,
      height,
    }, 0, { convertToJpeg });
    await expect(candidate.resolve!()).resolves.toEqual({
      uri: 'file:///tmp/resized.jpg',
      name: 'IMG_4032.jpg',
      mimeType: 'image/jpeg',
      size: 0,
      skipPreprocess: true,
      alreadySnapshotted: true,
    });
    expect(convertToJpeg).toHaveBeenCalledWith('file:///tmp/IMG_4032.HEIC', { resize: expectedResize });
  });

  it.each([
    ['未超长边', 1600, 1200],
    ['恰好等于长边上限', MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE, 1536],
    ['尺寸未知', null, null],
  ] as const)('无需缩边的 HEIC(%s)不传 resize(避免放大), 仍跳过二次重编码', async (_label, width, height) => {
    const convertToJpeg = vi.fn().mockResolvedValue('file:///tmp/small.jpg');
    const candidate = buildMobileImageAttachmentCandidate({
      uri: 'file:///tmp/IMG_SMALL.HEIC',
      fileName: 'IMG_SMALL.HEIC',
      mimeType: 'image/heic',
      width,
      height,
    }, 0, { convertToJpeg });
    await expect(candidate.resolve!()).resolves.toMatchObject({
      uri: 'file:///tmp/small.jpg',
      skipPreprocess: true,
    });
    expect(convertToJpeg).toHaveBeenCalledWith('file:///tmp/IMG_SMALL.HEIC');
  });

  it('经上传控制器流转时, 超长边 HEIC 只走一次转码缩边, 不再触发 preprocess', async () => {
    const convertToJpeg = vi.fn().mockResolvedValue('file:///tmp/single-pass.jpg');
    const preprocess = vi.fn();
    const upload = vi.fn(async (candidate: { name: string; size: number; mimeType?: string }, fileUri: string) => ({
      id: 'att-1',
      name: candidate.name,
      path: fileUri,
      ext: '.jpg',
      size: candidate.size,
      category: 'image',
      mimeType: candidate.mimeType ?? 'image/jpeg',
    } as RemoteSerializedAttachment));
    const controller = createMobileLocalAttachmentUploadController({
      preprocess,
      statSize: async () => 520_000,
      assertSize: () => {},
      upload,
      discard: vi.fn(),
      onPendingChange: vi.fn(),
      onUploaded: vi.fn(),
      onFailed: vi.fn(),
    });
    const candidate = buildMobileImageAttachmentCandidate({
      uri: 'file:///tmp/IMG_12MP.HEIC',
      fileName: 'IMG_12MP.HEIC',
      fileSize: 3_500_000,
      mimeType: 'image/heic',
      width: 4032,
      height: 3024,
    }, 0, { convertToJpeg });
    controller.enqueue([{ kind: 'image', ...candidate }], { token: 'token' });
    await expect(controller.waitForIdle()).resolves.toEqual({ failedCount: 0 });
    expect(convertToJpeg).toHaveBeenCalledOnce();
    expect(convertToJpeg).toHaveBeenCalledWith('file:///tmp/IMG_12MP.HEIC', {
      resize: { width: MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE },
    });
    expect(preprocess).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'IMG_12MP.jpg', size: 520_000, mimeType: 'image/jpeg' }),
      'file:///tmp/single-pass.jpg',
      expect.anything(),
    );
    controller.dispose();
  });

  it('convertMobileImageToJpegNative 按需执行 resize 并始终释放原生纹理与上下文', async () => {
    const makeHandle = () => {
      const imageRelease = vi.fn();
      const contextRelease = vi.fn();
      const resize = vi.fn();
      const saveAsync = vi.fn().mockResolvedValue({ uri: 'file:///tmp/out.jpg' });
      const renderAsync = vi.fn().mockResolvedValue({ saveAsync, release: imageRelease });
      manipulatorMock.manipulate.mockReturnValueOnce({ resize, renderAsync, release: contextRelease });
      return { resize, saveAsync, imageRelease, contextRelease };
    };

    const withResize = makeHandle();
    await expect(convertMobileImageToJpegNative('file:///tmp/a.heic', {
      resize: { height: MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE },
    })).resolves.toBe('file:///tmp/out.jpg');
    expect(withResize.resize).toHaveBeenCalledWith({ height: MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE });
    expect(withResize.saveAsync).toHaveBeenCalledWith({ compress: MOBILE_IMAGE_UPLOAD_JPEG_QUALITY, format: 'jpeg' });
    expect(withResize.imageRelease).toHaveBeenCalledOnce();
    expect(withResize.contextRelease).toHaveBeenCalledOnce();

    const withoutResize = makeHandle();
    await expect(convertMobileImageToJpegNative('file:///tmp/b.heic')).resolves.toBe('file:///tmp/out.jpg');
    expect(withoutResize.resize).not.toHaveBeenCalled();
    expect(withoutResize.saveAsync).toHaveBeenCalledWith({ compress: MOBILE_IMAGE_UPLOAD_JPEG_QUALITY, format: 'jpeg' });
    expect(withoutResize.imageRelease).toHaveBeenCalledOnce();
    expect(withoutResize.contextRelease).toHaveBeenCalledOnce();

    const highQuality = makeHandle();
    await expect(convertMobileImageToJpegNative('file:///tmp/c.heic', { compress: MOBILE_IMAGE_ORIGINAL_JPEG_QUALITY })).resolves.toBe('file:///tmp/out.jpg');
    expect(highQuality.resize).not.toHaveBeenCalled();
    expect(highQuality.saveAsync).toHaveBeenCalledWith({ compress: MOBILE_IMAGE_ORIGINAL_JPEG_QUALITY, format: 'jpeg' });
  });

  it('原图模式:白名单图直接 skipPreprocess;超长边 HEIC 不缩边且以 0.95 质量转 JPEG', async () => {
    const pngCandidate = buildMobileImageAttachmentCandidate({
      uri: 'file:///photos/big.png',
      fileName: 'big.png',
      fileSize: 5_000_000,
      mimeType: 'image/png',
      width: 3000,
      height: 2000,
    }, 0, { original: true });
    expect(pngCandidate).toMatchObject({ skipPreprocess: true });
    expect(pngCandidate.resolve).toBeUndefined();

    const convertToJpeg = vi.fn().mockResolvedValue('file:///cache/original.jpg');
    const heicCandidate = buildMobileImageAttachmentCandidate({
      uri: 'file:///photos/IMG_4032.HEIC',
      fileName: 'IMG_4032.HEIC',
      fileSize: 4_200_000,
      mimeType: 'image/heic',
      width: 4032,
      height: 3024,
    }, 0, { convertToJpeg, original: true });
    await expect(heicCandidate.resolve!()).resolves.toEqual({
      uri: 'file:///cache/original.jpg',
      name: 'IMG_4032.jpg',
      mimeType: 'image/jpeg',
      size: 0,
      skipPreprocess: true,
      alreadySnapshotted: true,
    });
    expect(convertToJpeg).toHaveBeenCalledWith('file:///photos/IMG_4032.HEIC', {
      compress: MOBILE_IMAGE_ORIGINAL_JPEG_QUALITY,
    });
  });

  it('未知扩展名(如 .tiff)同样归一;无扩展名但 MIME 为 jpeg 的 ph:// 资产不转', () => {
    expect(buildMobileImageAttachmentCandidate({ uri: 'file:///tmp/x.tiff', fileName: 'x.tiff', mimeType: 'image/tiff' }, 0))
      .toHaveProperty('resolve');
    expect(buildMobileImageAttachmentCandidate({ uri: 'ph://asset-no-ext', mimeType: 'image/jpeg' }, 0))
      .not.toHaveProperty('resolve');
  });

  it('needsJpegConversion 判定与粘贴链路口径一致', () => {
    expect(needsJpegConversion('a.heic', null)).toBe(true);
    expect(needsJpegConversion('a.jpg', 'image/heif')).toBe(true);
    expect(needsJpegConversion('a.jpg', 'image/jpeg')).toBe(false);
    expect(needsJpegConversion('a.GIF', undefined)).toBe(false);
  });
});

it('releases the native image context when render fails before a texture exists', async () => {
  const release = vi.fn();
  manipulatorMock.manipulate.mockReturnValueOnce({
    renderAsync: vi.fn().mockRejectedValue(new Error('render')),
    release,
  });
  await expect(convertMobileImageToJpegNative('file:///fixture/image.heic')).rejects.toThrow('render');
  expect(release).toHaveBeenCalledTimes(1);
});
