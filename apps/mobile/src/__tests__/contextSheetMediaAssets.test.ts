import { beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ os: 'android' }));
const mediaLibrary = vi.hoisted(() => ({
  getAlbumAsync: vi.fn(),
  getAssetInfoAsync: vi.fn(),
  getAssetsAsync: vi.fn(),
  getPermissionsAsync: vi.fn(),
}));
const imageManipulator = vi.hoisted(() => ({
  manipulate: vi.fn(),
}));

vi.mock('react-native', () => ({
  Linking: { openSettings: vi.fn() },
  Platform: { get OS() { return platform.os; } },
}));
vi.mock('expo-media-library/legacy', () => ({
  getAlbumAsync: mediaLibrary.getAlbumAsync,
  getAssetInfoAsync: mediaLibrary.getAssetInfoAsync,
  getAssetsAsync: mediaLibrary.getAssetsAsync,
  getPermissionsAsync: mediaLibrary.getPermissionsAsync,
  MediaType: { photo: 'photo' },
  SortBy: { creationTime: 'creationTime' },
}));
vi.mock('expo-image-manipulator', () => ({
  ImageManipulator: { manipulate: imageManipulator.manipulate },
  SaveFormat: { JPEG: 'jpeg' },
}));
vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

import { contextSheetMediaUploadCandidates } from '@/session/contextSheetMediaUpload';
import { MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE } from '@/session/mobileImagePreprocess';
import {
  prefetchContextSheetMediaAssets,
  resolveContextSheetMediaAssetForUpload,
  type ContextSheetMediaAsset,
} from '@/session/useContextSheetMediaAssets';

function asset(overrides: Partial<ContextSheetMediaAsset> = {}): ContextSheetMediaAsset {
  return {
    id: 'asset-1',
    filename: 'Screenshot.png',
    uri: 'content://media/external/images/media/1',
    width: 1080,
    height: 2400,
    ...overrides,
  };
}

beforeEach(() => {
  platform.os = 'android';
  mediaLibrary.getAlbumAsync.mockReset();
  mediaLibrary.getAssetInfoAsync.mockReset();
  mediaLibrary.getAssetsAsync.mockReset();
  mediaLibrary.getPermissionsAsync.mockReset();
  imageManipulator.manipulate.mockReset();
});

describe('prefetchContextSheetMediaAssets', () => {
  it('Android 不读取媒体库,由系统照片选择器承担图片选择', async () => {
    platform.os = 'android';

    await prefetchContextSheetMediaAssets('recent');

    expect(mediaLibrary.getPermissionsAsync).not.toHaveBeenCalled();
    expect(mediaLibrary.getAssetsAsync).not.toHaveBeenCalled();
  });

  it('iOS 受限照片权限不在页面预取时读取资产,避免每次冷启动弹系统提醒', async () => {
    platform.os = 'ios';
    mediaLibrary.getPermissionsAsync.mockResolvedValue({
      accessPrivileges: 'limited',
      granted: true,
    });

    await prefetchContextSheetMediaAssets('recent');

    expect(mediaLibrary.getPermissionsAsync).toHaveBeenCalledWith(false, ['photo']);
    expect(mediaLibrary.getAssetsAsync).not.toHaveBeenCalled();
  });

  it('iOS 完全照片权限仍可静默预取资产', async () => {
    platform.os = 'ios';
    mediaLibrary.getPermissionsAsync.mockResolvedValue({
      accessPrivileges: 'all',
      granted: true,
    });
    mediaLibrary.getAssetsAsync.mockResolvedValue({ assets: [] });

    await prefetchContextSheetMediaAssets('screenshots');

    expect(mediaLibrary.getAssetsAsync).toHaveBeenCalledWith(expect.objectContaining({
      first: 60,
      mediaSubtypes: ['screenshot'],
    }));
  });
});

describe('resolveContextSheetMediaAssetForUpload', () => {
  it('Android 缺少媒体位置权限时回退列表 URI 与尺寸,继续图片上传解析', async () => {
    mediaLibrary.getAssetInfoAsync.mockRejectedValue(Object.assign(
      new Error('Unable to load asset'),
      { code: 'ERR_UNABLE_TO_LOAD' },
    ));

    await expect(resolveContextSheetMediaAssetForUpload(asset())).resolves.toEqual({
      filename: 'Screenshot.png',
      uri: 'content://media/external/images/media/1',
      width: 1080,
      height: 2400,
    });
    expect(mediaLibrary.getAssetInfoAsync).toHaveBeenCalledWith('asset-1');
    expect(imageManipulator.manipulate).not.toHaveBeenCalled();
  });

  it('Android 非 ERR_UNABLE_TO_LOAD 错误继续抛出,不延后真实故障', async () => {
    const failure = Object.assign(new Error('Media library internal failure'), {
      code: 'ERR_INTERNAL',
    });
    mediaLibrary.getAssetInfoAsync.mockRejectedValue(failure);

    await expect(resolveContextSheetMediaAssetForUpload(asset())).rejects.toBe(failure);
  });

  it('正常路径优先使用 full info 的 localUri 与尺寸', async () => {
    mediaLibrary.getAssetInfoAsync.mockResolvedValue({
      localUri: 'file:///storage/emulated/0/Pictures/Screenshot.png',
      width: 1440,
      height: 3200,
    });

    await expect(resolveContextSheetMediaAssetForUpload(asset())).resolves.toEqual({
      filename: 'Screenshot.png',
      uri: 'file:///storage/emulated/0/Pictures/Screenshot.png',
      width: 1440,
      height: 3200,
    });
  });

  it('iOS full info 失败时保留原错误,不把 ph:// 交给上传层', async () => {
    platform.os = 'ios';
    const failure = new Error('iCloud asset unavailable');
    mediaLibrary.getAssetInfoAsync.mockRejectedValue(failure);

    await expect(resolveContextSheetMediaAssetForUpload(asset({
      uri: 'ph://asset-1',
    }))).rejects.toBe(failure);
  });
});

// Regression: recent photos strip only converted HEIC inside resolveContextSheetMediaAssetForUpload
// and dropped buildMobileImageAttachmentCandidate's resolve hook for other non-whitelisted formats
// (TIFF / DNG / AVIF / BMP), passing raw files with non-whitelisted extensions downstream.
// Gap: earlier tests only covered resolveContextSheetMediaAssetForUpload or mocked candidate build.
// Minimal failing input: a recent photo asset with filename scan.tiff; unit tier via real entry.
describe('contextSheetMediaUploadCandidates', () => {
  function mockManipulatorResult(savedUri: string, savedSize = { width: 2048, height: 1536 }) {
    const resize = vi.fn();
    const releaseImage = vi.fn();
    const releaseContext = vi.fn();
    const saveAsync = vi.fn().mockResolvedValue({ uri: savedUri, ...savedSize });
    const renderAsync = vi.fn().mockResolvedValue({ saveAsync, release: releaseImage });
    const context = { resize, renderAsync, release: releaseContext };
    imageManipulator.manipulate.mockReturnValue(context);
    return { resize, saveAsync, releaseImage, releaseContext };
  }

  it.each([
    ['超长边 DNG 一次转 JPEG 并按宽缩边', 'RAW_001.dng', 'RAW_001.jpg', 4032, 3024, { width: MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE }],
    ['未超长边 TIFF 转 JPEG 且不放大', 'scan.tiff', 'scan.jpg', 1200, 900, null],
    ['AVIF 转 JPEG', 'photo.avif', 'photo.jpg', 800, 600, null],
  ] as const)('非白名单非 HEIC 图片经 candidate.resolve 转成 JPEG(%s)', async (_label, filename, expectedName, width, height, expectedResize) => {
    const localUri = `file:///photos/${filename}`;
    mediaLibrary.getAssetInfoAsync.mockResolvedValue({ localUri, width, height });
    const mock = mockManipulatorResult('file:///cache/converted.jpg');

    const [candidate] = contextSheetMediaUploadCandidates([
      asset({ filename, uri: `ph://${filename}`, width, height }),
    ]);
    await expect(candidate.resolve!()).resolves.toEqual({
      uri: 'file:///cache/converted.jpg',
      name: expectedName,
      mimeType: 'image/jpeg',
      size: 0,
      skipPreprocess: true,
    });

    expect(imageManipulator.manipulate).toHaveBeenCalledTimes(1);
    expect(imageManipulator.manipulate).toHaveBeenCalledWith(localUri);
    if (expectedResize) {
      expect(mock.resize).toHaveBeenCalledWith(expectedResize);
    } else {
      expect(mock.resize).not.toHaveBeenCalled();
    }
    expect(mock.releaseImage).toHaveBeenCalledTimes(1);
    expect(mock.releaseContext).toHaveBeenCalledTimes(1);
  });

  it('HEIC 已在资产解析阶段转码后不再二次转换,白名单 PNG 直接放行', async () => {
    mediaLibrary.getAssetInfoAsync
      .mockResolvedValueOnce({ localUri: 'file:///photos/IMG_001.HEIC', width: 4032, height: 3024 })
      .mockResolvedValueOnce({ localUri: 'file:///photos/Screenshot.png', width: 1080, height: 2400 });
    mockManipulatorResult('file:///cache/heic-once.jpg', { width: 2048, height: 1536 });

    const [heicCandidate, pngCandidate] = contextSheetMediaUploadCandidates([
      asset({ id: 'heic-1', filename: 'IMG_001.HEIC', uri: 'ph://heic-1', width: 4032, height: 3024 }),
      asset({ id: 'png-1', filename: 'Screenshot.png', uri: 'ph://png-1', width: 1080, height: 2400 }),
    ]);

    await expect(heicCandidate.resolve!()).resolves.toEqual({
      uri: 'file:///cache/heic-once.jpg',
      name: 'IMG_001.jpg',
      mimeType: 'image/jpeg',
      width: 2048,
      height: 1536,
      skipPreprocess: true,
    });
    expect(imageManipulator.manipulate).toHaveBeenCalledTimes(1);

    await expect(pngCandidate.resolve!()).resolves.toEqual({
      uri: 'file:///photos/Screenshot.png',
      name: 'Screenshot.png',
      mimeType: 'image/png',
      width: 1080,
      height: 2400,
      skipPreprocess: false,
    });
    expect(imageManipulator.manipulate).toHaveBeenCalledTimes(1);
  });
});
