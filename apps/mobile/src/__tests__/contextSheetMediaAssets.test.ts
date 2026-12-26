import { beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ os: 'android' }));
const mediaLibrary = vi.hoisted(() => ({
  getAlbumAsync: vi.fn(),
  getAssetInfoAsync: vi.fn(),
  getPermissionsAsync: vi.fn(),
}));
const photoQuery = vi.hoisted(() => ({
  contains: vi.fn(),
  eq: vi.fn(),
  exeForMetadata: vi.fn(),
  limit: vi.fn(),
  orderBy: vi.fn(),
}));
const imageManipulator = vi.hoisted(() => ({
  manipulate: vi.fn(),
}));
const fileSystem = vi.hoisted(() => ({
  getInfoAsync: vi.fn(),
  deleteAsync: vi.fn(),
}));
const asyncStorage = vi.hoisted(() => ({
  getItem: vi.fn<() => Promise<string | null>>(async () => null),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: () => asyncStorage.getItem(),
    setItem: vi.fn(async () => undefined),
  },
}));

vi.mock('react-native', () => ({
  Linking: { openSettings: vi.fn() },
  Platform: { get OS() { return platform.os; } },
}));
vi.mock('expo-media-library', () => ({
  AssetField: { CREATION_TIME: 'creationTime', MEDIA_SUBTYPES: 'mediaSubtypes', MEDIA_TYPE: 'mediaType' },
  MediaSubtype: { SCREENSHOT: 'screenshot' },
  MediaType: { IMAGE: 'image' },
  Query: class {
    contains(...args: unknown[]) { photoQuery.contains(...args); return this; }
    eq(...args: unknown[]) { photoQuery.eq(...args); return this; }
    limit(...args: unknown[]) { photoQuery.limit(...args); return this; }
    orderBy(...args: unknown[]) { photoQuery.orderBy(...args); return this; }
    exeForMetadata() { return photoQuery.exeForMetadata(); }
  },
}));
vi.mock('expo-media-library/legacy', () => ({
  getAlbumAsync: mediaLibrary.getAlbumAsync,
  getAssetInfoAsync: mediaLibrary.getAssetInfoAsync,
  getPermissionsAsync: mediaLibrary.getPermissionsAsync,
}));
vi.mock('expo-image-manipulator', () => ({
  ImageManipulator: { manipulate: imageManipulator.manipulate },
  SaveFormat: { JPEG: 'jpeg' },
}));
vi.mock('expo-file-system/legacy', () => ({
  getInfoAsync: fileSystem.getInfoAsync,
  deleteAsync: fileSystem.deleteAsync,
}));
vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

import { contextSheetMediaUploadCandidates } from '@/session/contextSheetMediaUpload';
import {
  MOBILE_IMAGE_PREPROCESS_MAX_BYTES,
  MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE,
} from '@/session/mobileImagePreprocess';
import { resetSendOriginalImagesPreferenceForTests } from '@/session/originalImagePreference';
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
  for (const call of Object.values(photoQuery)) call.mockReset();
  mediaLibrary.getPermissionsAsync.mockReset();
  imageManipulator.manipulate.mockReset();
  fileSystem.getInfoAsync.mockReset();
  fileSystem.getInfoAsync.mockResolvedValue({ exists: true, size: 1_000_000 });
  fileSystem.deleteAsync.mockReset();
  fileSystem.deleteAsync.mockResolvedValue(undefined);
  resetSendOriginalImagesPreferenceForTests();
  asyncStorage.getItem.mockReset().mockResolvedValue(null);
});

describe('prefetchContextSheetMediaAssets', () => {
  it('Android 不读取媒体库,由系统照片选择器承担图片选择', async () => {
    platform.os = 'android';

    await prefetchContextSheetMediaAssets('recent');

    expect(mediaLibrary.getPermissionsAsync).not.toHaveBeenCalled();
    expect(photoQuery.exeForMetadata).not.toHaveBeenCalled();
  });

  it('iOS 受限照片权限不在页面预取时读取资产,避免每次冷启动弹系统提醒', async () => {
    platform.os = 'ios';
    mediaLibrary.getPermissionsAsync.mockResolvedValue({
      accessPrivileges: 'limited',
      granted: true,
    });

    await prefetchContextSheetMediaAssets('recent');

    expect(mediaLibrary.getPermissionsAsync).toHaveBeenCalledWith(false, ['photo']);
    expect(photoQuery.exeForMetadata).not.toHaveBeenCalled();
  });

  it.each([
    ['recent', 24],
    ['screenshots', 60],
  ] as const)('iOS 完全照片权限静默预取 %s 时把 %i 张的上限交给系统查询', async (kind, limit) => {
    platform.os = 'ios';
    mediaLibrary.getPermissionsAsync.mockResolvedValue({
      accessPrivileges: 'all',
      granted: true,
    });
    photoQuery.exeForMetadata.mockResolvedValue([]);

    await prefetchContextSheetMediaAssets(kind);

    expect(photoQuery.eq).toHaveBeenCalledWith('mediaType', 'image');
    expect(photoQuery.orderBy).toHaveBeenCalledWith({ key: 'creationTime', ascending: false });
    expect(photoQuery.limit).toHaveBeenCalledWith(limit);
    expect(photoQuery.contains.mock.calls).toEqual(kind === 'screenshots' ? [['mediaSubtypes', 'screenshot']] : []);
    expect(photoQuery.exeForMetadata).toHaveBeenCalledOnce();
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
      alreadySnapshotted: true,
    });

    expect(imageManipulator.manipulate).toHaveBeenCalledTimes(1);
    expect(imageManipulator.manipulate).toHaveBeenCalledWith(localUri);
    if (expectedResize) {
      expect(mock.resize).toHaveBeenCalledWith(expectedResize);
    } else {
      expect(mock.resize).not.toHaveBeenCalled();
    }
    expect(mock.saveAsync).toHaveBeenCalledWith({ compress: 0.8, format: 'jpeg' });
    expect(mock.releaseImage).toHaveBeenCalledTimes(1);
    expect(mock.releaseContext).toHaveBeenCalledTimes(1);
  });

  it('Android 最近照片 HEIC 渲染失败释放上下文，下一张继续转换', async () => {
    vi.stubEnv('EXPO_OS', 'android');
    try {
      mediaLibrary.getAssetInfoAsync.mockImplementation(async (id: string) => ({ localUri: `file:///photos/${id}.heic` }));
      const release = vi.fn();
      let fail!: (error: Error) => void;
      const rendering = new Promise<never>((_, reject) => { fail = reject; });
      imageManipulator.manipulate.mockReturnValueOnce({
        release, resize: vi.fn(), renderAsync: () => rendering,
      });
      mockManipulatorResult('file:///cache/next.jpg');
      const [first, second] = contextSheetMediaUploadCandidates([
        asset({ id: 'first', filename: 'first.heic' }), asset({ id: 'second', filename: 'second.heic' }),
      ]);
      const firstResult = first.resolve!();
      await vi.waitFor(() => expect(imageManipulator.manipulate).toHaveBeenCalledOnce());
      const settled = Promise.allSettled([firstResult, second.resolve!()]);
      await vi.waitFor(() => expect(fileSystem.getInfoAsync).toHaveBeenCalledTimes(2));
      expect(imageManipulator.manipulate).toHaveBeenCalledOnce();
      fail(new Error('decode'));
      const results = await settled;
      expect(results[0]).toMatchObject({ status: 'rejected', reason: new Error('decode') });
      expect(release).toHaveBeenCalledOnce();
      expect(results[1]).toMatchObject({ status: 'fulfilled', value: { uri: 'file:///cache/next.jpg', skipPreprocess: true } });
      expect(release.mock.invocationCallOrder[0]).toBeLessThan(imageManipulator.manipulate.mock.invocationCallOrder[1]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('HEIC 已在资产解析阶段转码后不再二次转换,白名单 PNG 直接放行', async () => {
    mediaLibrary.getAssetInfoAsync
      .mockResolvedValueOnce({ localUri: 'file:///photos/IMG_001.HEIC', width: 4032, height: 3024 })
      .mockResolvedValueOnce({ localUri: 'file:///photos/Screenshot.png', width: 1080, height: 2400 });
    const mock = mockManipulatorResult('file:///cache/heic-once.jpg', { width: 2048, height: 1536 });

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
      alreadySnapshotted: true,
    });
    expect(mock.saveAsync).toHaveBeenCalledWith({ compress: 0.8, format: 'jpeg' });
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

  it('原图模式下 HEIC 不缩边并用 0.95 质量转 JPEG,白名单 PNG 跳过 preprocess 且不标 alreadySnapshotted', async () => {
    mediaLibrary.getAssetInfoAsync
      .mockResolvedValueOnce({ localUri: 'file:///photos/IMG_ORIG.HEIC', width: 4032, height: 3024 })
      .mockResolvedValueOnce({ localUri: 'file:///photos/Shot.png', width: 1179, height: 2556 });
    const mock = mockManipulatorResult('file:///cache/heic-orig.jpg', { width: 4032, height: 3024 });

    const [heicCandidate, pngCandidate] = contextSheetMediaUploadCandidates([
      asset({ id: 'heic-orig', filename: 'IMG_ORIG.HEIC', uri: 'ph://heic-orig', width: 4032, height: 3024 }),
      asset({ id: 'png-orig', filename: 'Shot.png', uri: 'ph://png-orig', width: 1179, height: 2556 }),
    ], { original: true });

    await expect(heicCandidate.resolve!()).resolves.toEqual({
      uri: 'file:///cache/heic-orig.jpg',
      name: 'IMG_ORIG.jpg',
      mimeType: 'image/jpeg',
      width: 4032,
      height: 3024,
      skipPreprocess: true,
      alreadySnapshotted: true,
    });
    expect(mock.resize).not.toHaveBeenCalled();
    expect(mock.saveAsync).toHaveBeenCalledWith({ compress: 0.95, format: 'jpeg' });

    await expect(pngCandidate.resolve!()).resolves.toEqual({
      uri: 'file:///photos/Shot.png',
      name: 'Shot.png',
      mimeType: 'image/png',
      width: 1179,
      height: 2556,
      skipPreprocess: true,
    });
  });

  it('偏好尚未从存储加载完成时选最近照片,resolve 等待加载完成并遵循已保存的原图设置', async () => {
    let resolvePref!: (value: string | null) => void;
    asyncStorage.getItem.mockReturnValueOnce(new Promise((resolve) => { resolvePref = resolve; }));
    mediaLibrary.getAssetInfoAsync
      .mockResolvedValueOnce({ localUri: 'file:///photos/IMG_COLD.HEIC', width: 4032, height: 3024 })
      .mockResolvedValueOnce({ localUri: 'file:///photos/ShotCold.png', width: 1179, height: 2556 });
    const mock = mockManipulatorResult('file:///cache/heic-cold.jpg', { width: 4032, height: 3024 });

    const [heicCandidate, pngCandidate] = contextSheetMediaUploadCandidates([
      asset({ id: 'heic-cold', filename: 'IMG_COLD.HEIC', uri: 'ph://heic-cold', width: 4032, height: 3024 }),
      asset({ id: 'png-cold', filename: 'ShotCold.png', uri: 'ph://png-cold', width: 1179, height: 2556 }),
    ]);

    const heicPromise = heicCandidate.resolve!();
    const pngPromise = pngCandidate.resolve!();
    expect(mediaLibrary.getAssetInfoAsync).not.toHaveBeenCalled();

    resolvePref('1');
    await expect(heicPromise).resolves.toMatchObject({
      uri: 'file:///cache/heic-cold.jpg',
      name: 'IMG_COLD.jpg',
      skipPreprocess: true,
      alreadySnapshotted: true,
    });
    expect(mock.resize).not.toHaveBeenCalled();
    expect(mock.saveAsync).toHaveBeenCalledWith({ compress: 0.95, format: 'jpeg' });

    await expect(pngPromise).resolves.toMatchObject({
      uri: 'file:///photos/ShotCold.png',
      name: 'ShotCold.png',
      skipPreprocess: true,
    });
  });

  it.each([
    ['超大 RAW/DNG', 'RAW_HUGE.dng'],
    ['超大 HEIC', 'IMG_HUGE.HEIC'],
  ] as const)('超过 30 MiB 整图解码上限时跳过 ImageManipulator 转码(%s)', async (_label, filename) => {
    const oversizedBytes = MOBILE_IMAGE_PREPROCESS_MAX_BYTES + 1;
    const localUri = `file:///photos/${filename}`;
    mediaLibrary.getAssetInfoAsync.mockResolvedValue({ localUri, width: 8064, height: 6048 });
    fileSystem.getInfoAsync.mockResolvedValue({ exists: true, size: oversizedBytes });

    const [candidate] = contextSheetMediaUploadCandidates([
      asset({ filename, uri: `ph://${filename}`, width: 8064, height: 6048 }),
    ]);
    await expect(candidate.resolve!()).resolves.toEqual({
      uri: localUri,
      name: filename,
      mimeType: 'application/octet-stream',
      size: oversizedBytes,
      width: 8064,
      height: 6048,
      skipPreprocess: true,
    });
    expect(imageManipulator.manipulate).not.toHaveBeenCalled();
  });

  it.each([
    ['DNG 缺失 size 字段', 'RAW_UNKNOWN.dng', () => fileSystem.getInfoAsync.mockResolvedValue({ exists: true })],
    ['HEIC stat 抛错', 'IMG_UNKNOWN.HEIC', () => fileSystem.getInfoAsync.mockRejectedValue(new Error('stat failed'))],
  ] as const)('无法确认文件体积时按不安全 fail-closed 跳过 ImageManipulator(%s)', async (_label, filename, setupStat) => {
    const localUri = `file:///photos/${filename}`;
    mediaLibrary.getAssetInfoAsync.mockResolvedValue({ localUri, width: 4032, height: 3024 });
    setupStat();

    const [candidate] = contextSheetMediaUploadCandidates([
      asset({ filename, uri: `ph://${filename}`, width: 4032, height: 3024 }),
    ]);
    await expect(candidate.resolve!()).resolves.toEqual({
      uri: localUri,
      name: filename,
      mimeType: 'application/octet-stream',
      size: 0,
      width: 4032,
      height: 3024,
      skipPreprocess: true,
    });
    expect(imageManipulator.manipulate).not.toHaveBeenCalled();
    expect(fileSystem.getInfoAsync).toHaveBeenCalledTimes(1);
  });

  it('cleanupLocalUris 仅清理转码生成的缓存 JPEG,绝不删除相册原图', async () => {
    mediaLibrary.getAssetInfoAsync
      .mockResolvedValueOnce({ localUri: 'file:///photos/RAW_001.dng', width: 4032, height: 3024 })
      .mockResolvedValueOnce({ localUri: 'file:///photos/IMG_001.HEIC', width: 4032, height: 3024 })
      .mockResolvedValueOnce({ localUri: 'file:///photos/Screenshot.png', width: 1080, height: 2400 });
    mockManipulatorResult('file:///cache/converted-dng.jpg');

    const [dngCandidate, heicCandidate, pngCandidate] = contextSheetMediaUploadCandidates([
      asset({ id: 'dng-1', filename: 'RAW_001.dng', uri: 'ph://dng-1', width: 4032, height: 3024 }),
      asset({ id: 'heic-1', filename: 'IMG_001.HEIC', uri: 'ph://heic-1', width: 4032, height: 3024 }),
      asset({ id: 'png-1', filename: 'Screenshot.png', uri: 'file:///photos/Screenshot.png', width: 1080, height: 2400 }),
    ]);

    await dngCandidate.resolve!();
    mockManipulatorResult('file:///cache/converted-heic.jpg', { width: 2048, height: 1536 });
    await heicCandidate.resolve!();
    await pngCandidate.resolve!();

    await dngCandidate.cleanupLocalUris!(['ph://dng-1', 'file:///photos/RAW_001.dng', 'file:///cache/converted-dng.jpg']);
    await heicCandidate.cleanupLocalUris!(['ph://heic-1', 'file:///photos/IMG_001.HEIC', 'file:///cache/converted-heic.jpg']);
    await pngCandidate.cleanupLocalUris!(['file:///photos/Screenshot.png']);
    await dngCandidate.cleanupLocalUris!(['file:///cache/converted-dng.jpg']);

    expect(fileSystem.deleteAsync).toHaveBeenCalledTimes(2);
    expect(fileSystem.deleteAsync).toHaveBeenNthCalledWith(1, 'file:///cache/converted-dng.jpg', { idempotent: true });
    expect(fileSystem.deleteAsync).toHaveBeenNthCalledWith(2, 'file:///cache/converted-heic.jpg', { idempotent: true });
  });
});
