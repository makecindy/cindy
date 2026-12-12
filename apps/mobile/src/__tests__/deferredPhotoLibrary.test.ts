import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { pickDeferredLibraryPhotos } from '@/session/deferredPhotoLibrary';
import { preprocessMobileImageForUpload } from '@/session/mobileImagePreprocess';
import { createMobileLocalAttachmentUploadController } from '@/session/mobileLocalAttachmentUpload';
import type { PendingLocalAttachmentUpload } from '@/session/mobileLocalAttachmentUpload';
import type { RemoteSerializedAttachment } from '@/session/types';

const mock = vi.hoisted(() => ({
  available: true,
  native: {
    pick: vi.fn(),
    pickMedia: undefined as undefined | ReturnType<typeof vi.fn>,
    load: vi.fn(),
    loadWithOptions: undefined as undefined | ReturnType<typeof vi.fn>,
    cancel: vi.fn(),
    release: vi.fn(),
  },
  deleteAsync: vi.fn(),
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => mock.available ? mock.native : null }));
vi.mock('expo-file-system/legacy', () => ({ deleteAsync: mock.deleteAsync }));

const selection = (id: string) => ({ id, name: `${id}.jpg`, previewUri: `data:image/jpeg;base64,${id}` });
const file = (id: string) => ({ uri: `file:///cache/${id}.jpg`, fileName: `${id}.jpg`, mimeType: 'image/jpeg', fileSize: 100 });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const initialLanguage = i18n.language;

afterEach(async () => { await i18n.changeLanguage(initialLanguage); });

beforeEach(() => {
  vi.resetAllMocks();
  mock.available = true;
  mock.native.pickMedia = mock.native.pick;
  mock.native.loadWithOptions = undefined;
  mock.native.pick.mockResolvedValue([selection('cloud'), selection('local')]);
  mock.native.load.mockImplementation(async (id: string) => file(id));
  mock.native.cancel.mockResolvedValue(undefined);
  mock.native.release.mockResolvedValue(undefined);
  mock.deleteAsync.mockResolvedValue(undefined);
});

function makeController() {
  let pending: readonly PendingLocalAttachmentUpload[] = [];
  const uploaded = vi.fn();
  const upload = vi.fn(async (candidate: { name: string }) => ({ id: candidate.name, name: candidate.name } as RemoteSerializedAttachment));
  const controller = createMobileLocalAttachmentUploadController({
    preprocess: async (source) => source,
    statSize: async () => 100,
    assertSize: () => {},
    upload,
    discard: vi.fn(),
    onPendingChange: (value) => { pending = value; },
    onUploaded: uploaded,
    onFailed: vi.fn(),
  });
  return { controller, upload, uploaded, pending: () => pending };
}

describe('deferred photo library', () => {
  it('resolves a mixed selection as an image and a video file without converting the video', async () => {
    mock.native.pick.mockResolvedValue([selection('still'), {
      id: 'movie', name: 'clip', previewUri: '', mediaType: 'video',
    }]);
    mock.native.load.mockImplementation(async (id: string) => id === 'movie'
      ? { uri: 'file:///cache/clip.mov', fileName: 'clip.mov', mimeType: 'video/quicktime', fileSize: 500 }
      : file(id));
    const candidates = (await pickDeferredLibraryPhotos(2))!;
    expect(candidates.map(item => item.kind)).toEqual(['image', 'file']);
    expect(mock.native.load).not.toHaveBeenCalled();
    const { controller, upload } = makeController();
    controller.enqueue(candidates, { token: 'token' });
    expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({
      name: 'clip.mov', mimeType: 'video/quicktime', size: 500,
    }), 'file:///cache/clip.mov', expect.anything());
    expect(mock.native.release).toHaveBeenCalledWith('movie');
    controller.dispose();
  });

  it('retains a failed video for retry and cleans a late cancelled movie', async () => {
    mock.native.pick.mockResolvedValue([{ id: 'movie', name: 'clip', previewUri: '', mediaType: 'video' }]);
    const movie = { uri: 'file:///cache/clip.mov', fileName: 'clip.mov', mimeType: 'video/quicktime', fileSize: 500 };
    mock.native.load.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(movie);
    const { controller, pending, upload } = makeController();
    controller.enqueue((await pickDeferredLibraryPhotos(1))!, { token: 'token' });
    expect(await controller.waitForIdle()).toEqual({ failedCount: 1 });
    expect(mock.native.release).not.toHaveBeenCalled();
    controller.retry(pending()[0].localId, { token: 'token' });
    expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(mock.native.release).toHaveBeenCalledExactlyOnceWith('movie');
    controller.dispose();

    let finish!: (value: typeof movie) => void;
    mock.native.load.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const cancelled = makeController();
    cancelled.controller.enqueue((await pickDeferredLibraryPhotos(1))!, { token: 'token' });
    await flush();
    cancelled.controller.remove(cancelled.pending()[0].localId);
    finish(movie);
    await flush();
    expect(cancelled.upload).not.toHaveBeenCalled();
    expect(mock.native.cancel).toHaveBeenCalledWith('movie');
    await vi.waitFor(() => expect(mock.deleteAsync).toHaveBeenCalledWith(movie.uri, { idempotent: true }));
    expect(upload).toHaveBeenCalledOnce();
    cancelled.controller.dispose();
  });

  it.each([
    ['zh-CN', '没有读取到可上传的图片。', '附件上传已取消。'],
    ['en', 'No uploadable image was read.', 'Attachment upload cancelled.'],
  ])('localizes native failures using the current %s app language', async (locale, failed, cancelled) => {
    const candidates = (await pickDeferredLibraryPhotos(1))!;
    await i18n.changeLanguage(locale);
    for (const code of ['ERR_PHOTO_PICKER_BUSY', 'ERR_PHOTO_PICKER_PRESENTER']) {
      mock.native.pick.mockRejectedValueOnce(Object.assign(new Error('Native English message'), { code }));
      await expect(pickDeferredLibraryPhotos(1)).rejects.toThrow(failed);
    }
    for (const code of ['ERR_PHOTO_LOAD', 'ERR_PHOTO_LOAD_BUSY', 'ERR_PHOTO_SELECTION_RELEASED', 'ERR_PHOTO_CANCELLED', undefined]) {
      mock.native.load.mockRejectedValueOnce(Object.assign(new Error('Provider failure at /private/photo.jpg'), { code }));
      await expect(candidates[0].resolve!()).rejects.toThrow(code === 'ERR_PHOTO_CANCELLED' ? cancelled : failed);
    }
    expect(mock.native.release).not.toHaveBeenCalled();
    await expect(candidates[0].resolve!()).resolves.toMatchObject({ uri: file('cloud').uri });
  });

  it('returns every preview before downloading, and a local image completes while iCloud is pending', async () => {
    let finishCloud!: (value: ReturnType<typeof file>) => void;
    mock.native.load.mockImplementation((id: string) => id === 'cloud'
      ? new Promise((resolve) => { finishCloud = resolve; }) : Promise.resolve(file(id)));
    const candidates = (await pickDeferredLibraryPhotos(8))!;
    expect(mock.native.pick).toHaveBeenCalledWith(8);
    expect(mock.native.load).not.toHaveBeenCalled();
    const { controller, pending, upload } = makeController();
    controller.enqueue(candidates, { token: 'token' });
    expect(pending().map((item) => item.previewUri)).toEqual(candidates.map((item) => item.uri));
    await flush();
    expect(upload.mock.calls.map(([item]) => item.name)).toEqual(['local.jpg']);
    expect(mock.native.release).toHaveBeenCalledWith('local');
    expect(mock.native.release).not.toHaveBeenCalledWith('cloud');
    finishCloud(file('cloud'));
    expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(mock.native.release).toHaveBeenCalledWith('cloud');
    controller.dispose();
  });

  it('keeps a failed selection for retry and releases it only after successful delivery', async () => {
    mock.native.pick.mockResolvedValue([selection('cloud')]);
    mock.native.load.mockRejectedValueOnce(new Error('network down')).mockResolvedValue(file('cloud'));
    const { controller, pending } = makeController();
    controller.enqueue((await pickDeferredLibraryPhotos(1))!, { token: 'token' });
    expect(await controller.waitForIdle()).toEqual({ failedCount: 1 });
    expect(pending()[0]).toMatchObject({ failed: true, previewUri: selection('cloud').previewUri });
    expect(mock.native.release).not.toHaveBeenCalled();
    controller.retry(pending()[0].localId, { token: 'token' });
    expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(mock.native.release).toHaveBeenCalledExactlyOnceWith('cloud');
    controller.dispose();
  });

  it('cancels the native download on removal and cleans a late file without uploading it', async () => {
    mock.native.pick.mockResolvedValue([selection('cloud')]);
    let finish!: (value: ReturnType<typeof file>) => void;
    mock.native.load.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const { controller, pending, upload } = makeController();
    controller.enqueue((await pickDeferredLibraryPhotos(1))!, { token: 'token' });
    await flush();
    controller.remove(pending()[0].localId);
    await flush();
    expect(mock.native.cancel).toHaveBeenCalledWith('cloud');
    expect(mock.native.release).toHaveBeenCalledExactlyOnceWith('cloud');
    finish(file('cloud'));
    await flush();
    expect(upload).not.toHaveBeenCalled();
    expect(mock.deleteAsync).toHaveBeenCalledWith(file('cloud').uri, { idempotent: true });
    expect(mock.deleteAsync).not.toHaveBeenCalledWith(selection('cloud').previewUri, expect.anything());
    controller.dispose();
  });

  it('keeps the native selection when staging fails after upload, so retry can read the original again', async () => {
    mock.native.pick.mockResolvedValue([selection('cloud')]);
    const { controller, uploaded, pending } = makeController();
    uploaded.mockRejectedValueOnce(new Error('disk full'));
    controller.enqueue((await pickDeferredLibraryPhotos(1))!, { token: 'token' });
    expect(await controller.waitForIdle()).toEqual({ failedCount: 1 });
    expect(mock.native.release).not.toHaveBeenCalled();
    controller.retry(pending()[0].localId, { token: 'token' });
    expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(mock.native.load).toHaveBeenCalledTimes(2);
    expect(mock.native.release).toHaveBeenCalledExactlyOnceWith('cloud');
    controller.dispose();
  });

  it('cancels a timed-out native read without losing the selection needed by retry', async () => {
    vi.useFakeTimers();
    const { controller, pending } = makeController();
    try {
      mock.native.pick.mockResolvedValue([selection('cloud')]);
      let rejectLoad!: (error: Error) => void;
      mock.native.load.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectLoad = reject; }));
      mock.native.cancel.mockImplementation(async () => { rejectLoad(new Error('cancelled')); });
      controller.enqueue((await pickDeferredLibraryPhotos(1))!, { token: 'token' });
      await vi.advanceTimersByTimeAsync(180_000);
      expect(await controller.waitForIdle()).toEqual({ failedCount: 1 });
      expect(mock.native.cancel).toHaveBeenCalledWith('cloud');
      expect(mock.native.release).not.toHaveBeenCalled();
      controller.retry(pending()[0].localId, { token: 'token' });
      await vi.advanceTimersByTimeAsync(0);
      expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
      expect(mock.native.release).toHaveBeenCalledExactlyOnceWith('cloud');
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it('hands downloaded bytes to the durable outbox before releasing the native selection', async () => {
    mock.native.pick.mockResolvedValue([selection('cloud')]);
    const { controller } = makeController();
    controller.enqueue((await pickDeferredLibraryPhotos(1))!, { token: new Promise(() => {}) });
    const handoff = controller.beginHandoff();
    const prepared = await handoff.prepare();
    expect(prepared[0].source.uri).toBe(file('cloud').uri);
    expect(mock.native.release).not.toHaveBeenCalled();
    handoff.release(true);
    await flush();
    expect(mock.native.release).toHaveBeenCalledExactlyOnceWith('cloud');
    controller.dispose();
  });

  it('preserves selected slots without a local thumbnail and never uploads the placeholder', async () => {
    mock.native.pick.mockResolvedValue([{ ...selection('limited'), previewUri: '' }]);
    const { controller, pending, upload } = makeController();
    controller.enqueue((await pickDeferredLibraryPhotos(1))!, { token: 'token' });
    expect(pending()).toHaveLength(1);
    await controller.waitForIdle();
    expect(upload).toHaveBeenCalledWith(expect.anything(), file('limited').uri, expect.anything());
    controller.dispose();
  });

  it('returns null only when the native module is absent; cancellation stays an empty selection', async () => {
    mock.available = false;
    expect(await pickDeferredLibraryPhotos(1)).toBeNull();
    mock.available = true;
    mock.native.pickMedia = undefined;
    expect(await pickDeferredLibraryPhotos(1)).toBeNull();
    mock.native.pickMedia = mock.native.pick;
    mock.native.pick.mockResolvedValue([]);
    expect(await pickDeferredLibraryPhotos(1)).toEqual([]);
    expect(mock.native.load).not.toHaveBeenCalled();
  });

  it('uses native loadWithOptions for non-original photos and skips preprocess when native optimized', async () => {
    const loadWithOptions = vi.fn(async (id: string) => ({
      uri: `file:///cache/${id}-opt.jpg`,
      fileName: `${id}.jpg`,
      mimeType: 'image/jpeg',
      fileSize: 180_000,
      width: 2048,
      height: 1536,
      optimized: true,
    }));
    mock.native.loadWithOptions = loadWithOptions;
    mock.native.pick.mockResolvedValue([
      { ...selection('camera'), width: 4032, height: 3024 },
      { ...selection('pano'), width: 1080, height: 10000 },
      { id: 'movie', name: 'clip', previewUri: '', mediaType: 'video' },
    ]);
    mock.native.load.mockImplementation(async (id: string) => ({
      uri: `file:///cache/${id}.mov`, fileName: 'clip.mov', mimeType: 'video/quicktime', fileSize: 500,
    }));

    const preprocess = vi.fn(async (source) => source);
    const upload = vi.fn(async (candidate: { name: string }) => ({ id: candidate.name, name: candidate.name } as RemoteSerializedAttachment));
    const controller = createMobileLocalAttachmentUploadController({
      preprocess,
      statSize: async () => 180_000,
      assertSize: () => {},
      upload,
      discard: vi.fn(),
      onPendingChange: () => {},
      onUploaded: vi.fn(),
      onFailed: vi.fn(),
    });
    try {
      const candidates = (await pickDeferredLibraryPhotos(3))!;
      controller.enqueue(candidates, { token: 'token' });
      expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
      expect(loadWithOptions).toHaveBeenCalledTimes(2);
      expect(loadWithOptions).toHaveBeenNthCalledWith(1, 'camera', {
        maxLongEdge: 2048,
        minShortEdge: 800,
        maxPixels: 12_000_000,
        jpegQuality: 0.8,
        transcodeJpegQuality: 0.9,
      });
      expect(loadWithOptions).toHaveBeenNthCalledWith(2, 'pano', {
        maxLongEdge: 7407,
        minShortEdge: 800,
        maxPixels: 12_000_000,
        jpegQuality: 0.8,
        transcodeJpegQuality: 0.9,
      });
      expect(mock.native.load).toHaveBeenCalledExactlyOnceWith('movie');
      expect(preprocess).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it('keeps transparent PNG preprocessing, original mode passthrough, and old-binary load(id) fallback', async () => {
    const loadWithOptions = vi.fn(async () => ({
      uri: 'file:///cache/transparent.png',
      fileName: 'transparent.png',
      mimeType: 'image/png',
      fileSize: 600_000,
      width: 3000,
      height: 2000,
    }));
    mock.native.loadWithOptions = loadWithOptions;
    mock.native.pick.mockResolvedValue([{ ...selection('transparent'), width: 3000, height: 2000 }]);

    const preprocess = vi.fn(async (source) => source);
    const controller = createMobileLocalAttachmentUploadController({
      preprocess,
      statSize: async () => 600_000,
      assertSize: () => {},
      upload: vi.fn(async (c: { name: string }) => ({ id: c.name, name: c.name } as RemoteSerializedAttachment)),
      discard: vi.fn(),
      onPendingChange: () => {},
      onUploaded: vi.fn(),
      onFailed: vi.fn(),
    });
    try {
      controller.enqueue((await pickDeferredLibraryPhotos(1))!, { token: 'token' });
      expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
      expect(loadWithOptions).toHaveBeenCalledOnce();
      expect(preprocess).toHaveBeenCalledOnce();
    } finally {
      controller.dispose();
    }

    mock.native.pick.mockResolvedValue([{ ...selection('orig'), width: 4032, height: 3024 }]);
    const origCandidates = (await pickDeferredLibraryPhotos(1, { original: true }))!;
    await origCandidates[0].resolve!();
    expect(mock.native.load).toHaveBeenCalledWith('orig');
    expect(loadWithOptions).toHaveBeenCalledOnce();

    mock.native.loadWithOptions = undefined;
    mock.native.load.mockClear();
    mock.native.pick.mockResolvedValue([{ ...selection('legacy'), width: 4032, height: 3024 }]);
    const legacyCandidates = (await pickDeferredLibraryPhotos(1))!;
    await legacyCandidates[0].resolve!();
    expect(mock.native.load).toHaveBeenCalledExactlyOnceWith('legacy');
  });

  it('preserves the original JPEG when native export declines a larger output and preprocess also produces a larger JPEG', async () => {
    const originalUri = 'file:///cache/compact-3000x2000.jpg';
    const largerUri = 'file:///cache/reencoded-larger.jpg';
    const loadWithOptions = vi.fn(async () => ({
      uri: originalUri,
      fileName: 'compact.jpg',
      mimeType: 'image/jpeg',
      fileSize: 1_271_817,
      width: 3000,
      height: 2000,
    }));
    mock.native.loadWithOptions = loadWithOptions;
    mock.native.pick.mockResolvedValue([{ ...selection('compact'), width: 3000, height: 2000 }]);

    const upload = vi.fn(async (c: { name: string }) => ({ id: c.name, name: c.name } as RemoteSerializedAttachment));
    const controller = createMobileLocalAttachmentUploadController({
      preprocess: (img) => preprocessMobileImageForUpload(img, {
        run: async () => ({ uri: largerUri }),
        statSize: async () => 2_072_155,
      }),
      statSize: async () => 1_271_817,
      assertSize: () => {},
      upload,
      discard: vi.fn(),
      onPendingChange: () => {},
      onUploaded: vi.fn(),
      onFailed: vi.fn(),
    });
    try {
      controller.enqueue((await pickDeferredLibraryPhotos(1))!, { token: 'token' });
      expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
      expect(upload).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'compact.jpg', size: 1_271_817, mimeType: 'image/jpeg' }),
        originalUri,
        expect.anything(),
      );
      expect(mock.deleteAsync).toHaveBeenCalledWith(largerUri, { idempotent: true });
    } finally {
      controller.dispose();
    }
  });
});
