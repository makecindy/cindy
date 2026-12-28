// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AnnotationBurnInError,
  annotatedFileName,
  isAnnotationBurnInError,
  materializeAnnotatedAttachmentsForSend,
} from '@/lib/annotationBurnIn';
import type { AttachedFile } from '@/lib/fileTypes';

const strokes = [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }] }];

function imageFile(overrides: Partial<AttachedFile> = {}): AttachedFile {
  return {
    id: 'img-1',
    name: 'shot.png',
    originalName: 'shot.png',
    path: '/Users/sam/shot.png',
    ext: '.png',
    size: 10,
    category: 'image',
    mimeType: 'image/png',
    url: 'cindy-media://blobs/source.png',
    ...overrides,
  };
}

const api = {
  readCachedImageAsBase64: vi.fn(),
  cacheImageFromBuffer: vi.fn(),
  cacheMediaForSession: vi.fn(),
  cleanupCachedImages: vi.fn(),
};

beforeEach(() => {
  api.cleanupCachedImages.mockResolvedValue(undefined);
  api.readCachedImageAsBase64.mockResolvedValue({ base64: 'AAAA', mimeType: 'image/png' });
  api.cacheImageFromBuffer.mockResolvedValue({
    url: 'cindy-media://blobs/burned.png',
    filename: 'burned.png',
  });
  api.cacheMediaForSession.mockResolvedValue({
    url: 'cindy-media://blobs/private.png',
    name: 'private.png',
    ext: '.png',
    mimeType: 'image/png',
    size: 99,
  });
  (window as unknown as { electronAPI: typeof api }).electronAPI = api;
  Object.defineProperty(HTMLImageElement.prototype, 'decode', {
    configurable: true,
    value: () => Promise.resolve(),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () =>
      ({
        drawImage: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        stroke: vi.fn(),
      }) as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function toBlob(
    callback: BlobCallback,
    type?: string,
  ) {
    callback(new Blob(['burned-bytes'], { type: type ?? 'image/png' }));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
});

describe('materializeAnnotatedAttachmentsForSend', () => {
  it('returns a plain copy without any IPC when nothing needs burning', async () => {
    const files = [imageFile()];
    const result = await materializeAnnotatedAttachmentsForSend(files, 's1');
    expect(result).toEqual(files);
    expect(result).not.toBe(files);
    expect(api.readCachedImageAsBase64).not.toHaveBeenCalled();
    await expect(materializeAnnotatedAttachmentsForSend(undefined, 's1')).resolves.toBeUndefined();
  });

  it('burns strokes into a new cached bitmap and keeps the editable source + regions', async () => {
    const [result] =
      (await materializeAnnotatedAttachmentsForSend(
        [imageFile({ annotationStrokes: strokes })],
        's1',
      )) ?? [];

    expect(api.readCachedImageAsBase64).toHaveBeenCalledWith({
      url: 'cindy-media://blobs/source.png',
    });
    expect(api.cacheImageFromBuffer).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      url: 'cindy-media://blobs/burned.png',
      name: 'shot-annotated.png',
      originalName: 'shot-annotated.png',
      ext: '.png',
      mimeType: 'image/png',
      annotated: true,
      annotationSourceUrl: 'cindy-media://blobs/source.png',
      annotationStrokes: strokes,
      annotationRegions: [{ x0: 0.1, y0: 0.2, x1: 0.3, y1: 0.4 }],
    });
    expect(result.path).toBe('/Users/sam/shot.png');
  });

  it('sends only the cropped pixels while keeping the full source editable', async () => {
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(2000);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(1000);
    const translate = vi.fn();
    const drawImage = vi.fn();
    let canvas: HTMLCanvasElement | undefined;
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function getContext(
      this: HTMLCanvasElement,
    ) {
      canvas = this;
      return { drawImage, translate, stroke: vi.fn(), fill: vi.fn() } as never;
    } as never);
    vi.stubGlobal('Path2D', class {});
    const marks = [
      { kind: 'rect' as const, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
      { kind: 'crop' as const, points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
    ];
    try {
      const [result] = (await materializeAnnotatedAttachmentsForSend(
        [imageFile({ annotationStrokes: marks })],
        's1',
      ))!;
      expect([canvas!.width, canvas!.height]).toEqual([800, 600]);
      expect(translate).toHaveBeenCalledWith(-600, -200);
      expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 2000, 1000);
      expect(result).toMatchObject({
        annotated: true,
        annotationSourceUrl: 'cindy-media://blobs/source.png',
        annotationStrokes: marks,
        annotationCrop: { x0: 0.3, y0: 0.2, x1: 0.7, y1: 0.8 },
        annotationRegions: [{ x0: 0.25, y0: 0.33, x1: 0.5, y1: 0.67 }],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('burns new strokes onto a base-annotated image without describing regions', async () => {
    const [result] =
      (await materializeAnnotatedAttachmentsForSend(
        [imageFile({ annotationStrokes: strokes, baseAnnotated: true })],
        's1',
      )) ?? [];
    expect(result).toMatchObject({ annotated: true, baseAnnotated: true });
    expect(result.annotationRegions).toBeUndefined();
  });

  it('is idempotent for already-burned attachments (auth-retry resend)', async () => {
    const burned = imageFile({
      url: 'cindy-media://blobs/burned.png',
      annotated: true,
      annotationSourceUrl: 'cindy-media://blobs/source.png',
      annotationStrokes: strokes,
    });
    const [result] = (await materializeAnnotatedAttachmentsForSend([burned], 's1')) ?? [];
    expect(result).toBe(burned);
    expect(api.readCachedImageAsBase64).not.toHaveBeenCalled();
    expect(api.cacheImageFromBuffer).not.toHaveBeenCalled();
  });

  it('strips controller-local annotation meta for remote sessions but keeps regions', async () => {
    const [result] =
      (await materializeAnnotatedAttachmentsForSend(
        [imageFile({ annotationStrokes: strokes, annotationImageSize: { width: 8192, height: 7934 } })],
        's1',
        { stripAnnotationMeta: true },
      )) ?? [];
    expect(result.annotated).toBe(true);
    expect(result.annotationSourceUrl).toBeUndefined();
    expect(result.annotationStrokes).toBeUndefined();
    expect(result.annotationImageSize).toBeUndefined();
    expect(result.annotationRegions).toEqual([{ x0: 0.1, y0: 0.2, x1: 0.3, y1: 0.4 }]);
  });

  it('burns base64 draft attachments in place', async () => {
    const [result] =
      (await materializeAnnotatedAttachmentsForSend(
        [imageFile({ url: undefined, base64: 'QUJD', annotationStrokes: strokes })],
        's1',
      )) ?? [];
    expect(api.cacheImageFromBuffer).not.toHaveBeenCalled();
    expect(result.annotated).toBe(true);
    expect(result.base64).toBeTruthy();
    expect(result.base64).not.toBe('QUJD');
    expect(result.annotationRegions).toHaveLength(1);
  });

  it('falls back to the original image and notifies once when burning fails (default)', async () => {
    api.readCachedImageAsBase64.mockRejectedValue(new Error('gone'));
    const onFallback = vi.fn();
    const files = [
      imageFile({ id: 'a', annotationStrokes: strokes }),
      imageFile({ id: 'b', annotationStrokes: strokes }),
    ];
    const result = (await materializeAnnotatedAttachmentsForSend(files, 's1', { onFallback })) ?? [];

    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledWith(2);
    for (const file of result) {
      expect(file.url).toBe('cindy-media://blobs/source.png');
      expect(file.annotated).toBeUndefined();
      expect(file.annotationStrokes).toBeUndefined();
      expect(file.annotationSourceUrl).toBeUndefined();
      expect(file.annotationRegions).toBeUndefined();
    }
  });

  it('aborts with AnnotationBurnInError in abort mode and never notifies a fallback', async () => {
    api.readCachedImageAsBase64.mockRejectedValue(new Error('gone'));
    const onFallback = vi.fn();
    const promise = materializeAnnotatedAttachmentsForSend(
      [imageFile({ annotationStrokes: strokes })],
      's1',
      { burnFailure: 'abort', onFallback },
    );
    await expect(promise).rejects.toBeInstanceOf(AnnotationBurnInError);
    await promise.catch((error) => expect(isAnnotationBurnInError(error)).toBe(true));
    expect(onFallback).not.toHaveBeenCalled();
    expect(api.cacheImageFromBuffer).not.toHaveBeenCalled();
  });

  it('abort mode burns the whole batch first: no cache writes or private copies if any burn fails', async () => {
    api.readCachedImageAsBase64.mockImplementation(async ({ url }: { url: string }) => {
      if (url.includes('broken')) throw new Error('decode failed');
      return { base64: 'AAAA', mimeType: 'image/png' };
    });
    const files = [
      imageFile({ id: 'ok', annotationStrokes: strokes }),
      imageFile({ id: 'bad', url: 'cindy-media://blobs/broken.png', annotationStrokes: strokes }),
      imageFile({ id: 'shared', url: 'cindy-media://blobs/history.png', cacheUrlShared: true }),
    ];

    await expect(
      materializeAnnotatedAttachmentsForSend(files, 's1', { burnFailure: 'abort' }),
    ).rejects.toBeInstanceOf(AnnotationBurnInError);
    expect(api.readCachedImageAsBase64).toHaveBeenCalledTimes(2);
    expect(api.cacheImageFromBuffer).not.toHaveBeenCalled();
    expect(api.cacheMediaForSession).not.toHaveBeenCalled();
  });

  it('abort mode cleans up files it already created when a later persist step fails', async () => {
    api.cacheImageFromBuffer
      .mockResolvedValueOnce({ url: 'cindy-media://blobs/burned-a.png', filename: 'a.png' })
      .mockRejectedValueOnce(new Error('disk full'));
    const files = [
      imageFile({ id: 'a', annotationStrokes: strokes }),
      imageFile({ id: 'b', annotationStrokes: strokes }),
    ];

    await expect(
      materializeAnnotatedAttachmentsForSend(files, 's1', { burnFailure: 'abort' }),
    ).rejects.toBeInstanceOf(AnnotationBurnInError);
    await Promise.resolve();
    await Promise.resolve();
    expect(api.cleanupCachedImages).toHaveBeenCalledWith(['cindy-media://blobs/burned-a.png']);
  });

  it('abort mode succeeds like fallback mode when every image burns', async () => {
    const result =
      (await materializeAnnotatedAttachmentsForSend(
        [
          imageFile({ id: 'a', annotationStrokes: strokes }),
          imageFile({ id: 'shared', url: 'cindy-media://blobs/history.png', cacheUrlShared: true }),
        ],
        's1',
        { burnFailure: 'abort' },
      )) ?? [];
    expect(result[0]).toMatchObject({ annotated: true, url: 'cindy-media://blobs/burned.png' });
    expect(result[1]).toMatchObject({ url: 'cindy-media://blobs/private.png' });
    expect(api.cleanupCachedImages).not.toHaveBeenCalled();
  });

  it('privatizes a shared history image whose strokes were all removed', async () => {
    const [result] =
      (await materializeAnnotatedAttachmentsForSend(
        [imageFile({ url: 'cindy-media://blobs/history.png', cacheUrlShared: true })],
        's1',
      )) ?? [];
    expect(api.cacheMediaForSession).toHaveBeenCalledWith({
      url: 'cindy-media://blobs/history.png',
      sessionId: 's1',
    });
    expect(result).toMatchObject({ url: 'cindy-media://blobs/private.png', size: 99 });
    expect(result.cacheUrlShared).toBeUndefined();
  });

  it('privatizes the unannotated fallback of a shared history image', async () => {
    api.readCachedImageAsBase64.mockRejectedValue(new Error('decode failed'));
    const onFallback = vi.fn();
    const [result] =
      (await materializeAnnotatedAttachmentsForSend(
        [
          imageFile({
            url: 'cindy-media://blobs/history.png',
            cacheUrlShared: true,
            annotationStrokes: strokes,
          }),
        ],
        's1',
        { onFallback },
      )) ?? [];
    expect(onFallback).toHaveBeenCalledWith(1);
    expect(result).toMatchObject({ url: 'cindy-media://blobs/private.png' });
    expect(result.cacheUrlShared).toBeUndefined();
    expect(result.annotated).toBeUndefined();
  });

  it('aborts instead of falling back when a cropped attachment fails to read, decode, encode, or has invalid bounds', async () => {
    const croppedMarks = [
      { kind: 'rect' as const, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
      { kind: 'crop' as const, points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
    ];
    const onFallback = vi.fn();

    api.readCachedImageAsBase64.mockRejectedValueOnce(new Error('read failed'));
    await expect(
      materializeAnnotatedAttachmentsForSend([imageFile({ annotationStrokes: croppedMarks })], 's1', {
        burnFailure: 'fallback',
        onFallback,
      }),
    ).rejects.toBeInstanceOf(AnnotationBurnInError);
    expect(onFallback).not.toHaveBeenCalled();
    expect(api.cacheImageFromBuffer).not.toHaveBeenCalled();

    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      value: () => Promise.reject(new Error('decode failed')),
    });
    await expect(
      materializeAnnotatedAttachmentsForSend([imageFile({ annotationStrokes: croppedMarks })], 's1', { onFallback }),
    ).rejects.toBeInstanceOf(AnnotationBurnInError);
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      value: () => Promise.resolve(),
    });

    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(2000);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(1000);
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(
      () => ({ drawImage: vi.fn(), translate: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), fill: vi.fn() }) as never,
    );
    vi.stubGlobal('Path2D', class {});
    try {
      vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValueOnce(null);
      await expect(
        materializeAnnotatedAttachmentsForSend([imageFile({ annotationStrokes: croppedMarks })], 's1', { onFallback }),
      ).rejects.toMatchObject({ name: 'AnnotationBurnInError', cause: expect.objectContaining({ message: 'canvas unavailable' }) });

      vi.mocked(HTMLCanvasElement.prototype.toBlob).mockImplementationOnce((callback: BlobCallback) => callback(null));
      await expect(
        materializeAnnotatedAttachmentsForSend([imageFile({ annotationStrokes: croppedMarks })], 's1', { onFallback }),
      ).rejects.toMatchObject({ name: 'AnnotationBurnInError', cause: expect.objectContaining({ message: 'encode failed' }) });

      const zeroAreaCrop = [
        { kind: 'rect' as const, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
        { kind: 'crop' as const, points: [{ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }] },
      ];
      await expect(
        materializeAnnotatedAttachmentsForSend([imageFile({ annotationStrokes: zeroAreaCrop })], 's1', { onFallback }),
      ).rejects.toMatchObject({ name: 'AnnotationBurnInError', cause: expect.objectContaining({ message: 'invalid crop area' }) });

      const orphanCrop = [
        { kind: 'crop' as const, points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
      ];
      await expect(
        materializeAnnotatedAttachmentsForSend([imageFile({ annotationStrokes: orphanCrop })], 's1', { onFallback }),
      ).rejects.toMatchObject({ name: 'AnnotationBurnInError', cause: expect.objectContaining({ message: 'invalid crop area' }) });

      vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(0);
      vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(0);
      await expect(
        materializeAnnotatedAttachmentsForSend([imageFile({ annotationStrokes: croppedMarks })], 's1', { onFallback }),
      ).rejects.toMatchObject({ name: 'AnnotationBurnInError', cause: expect.objectContaining({ message: 'invalid image dimensions' }) });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('aborts when a cropped mark has zero area at fractional pixel coordinates', async () => {
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(1001);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(1001);
    const degenerateCrop = [
      { kind: 'rect' as const, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
      { kind: 'crop' as const, points: [{ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }] },
    ];
    await expect(
      materializeAnnotatedAttachmentsForSend(
        [imageFile({ annotationStrokes: degenerateCrop })],
        's1',
      ),
    ).rejects.toBeInstanceOf(AnnotationBurnInError);

    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(1);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(1);
    await expect(
      materializeAnnotatedAttachmentsForSend(
        [imageFile({ annotationStrokes: degenerateCrop })],
        's1',
      ),
    ).rejects.toBeInstanceOf(AnnotationBurnInError);
  });

  it('aborts when an attachment needing burn-in has no readable url or base64 source', async () => {
    const croppedMarks = [
      { kind: 'rect' as const, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
      { kind: 'crop' as const, points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
    ];
    const pathOnlyCropped = imageFile({ url: undefined, base64: undefined, annotationStrokes: croppedMarks });
    await expect(
      materializeAnnotatedAttachmentsForSend([pathOnlyCropped], 's1'),
    ).rejects.toBeInstanceOf(AnnotationBurnInError);

    const pathOnlyUncropped = imageFile({ url: undefined, base64: undefined, annotationStrokes: strokes });
    await expect(
      materializeAnnotatedAttachmentsForSend([pathOnlyUncropped], 's1', { burnFailure: 'abort' }),
    ).rejects.toBeInstanceOf(AnnotationBurnInError);
  });

  it('cleans up sibling cached files when persisting a cropped attachment fails in fallback mode', async () => {
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(2000);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(1000);
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(
      () => ({ drawImage: vi.fn(), translate: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), fill: vi.fn() }) as never,
    );
    vi.stubGlobal('Path2D', class {});
    const croppedMarks = [
      { kind: 'rect' as const, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
      { kind: 'crop' as const, points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
    ];
    const onFallback = vi.fn();
    api.cacheImageFromBuffer
      .mockResolvedValueOnce({ url: 'cindy-media://blobs/burned-sibling.png', filename: 'a.png' })
      .mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(
        materializeAnnotatedAttachmentsForSend(
          [
            imageFile({ id: 'a', annotationStrokes: strokes }),
            imageFile({ id: 'b', annotationStrokes: croppedMarks }),
          ],
          's1',
          { burnFailure: 'fallback', onFallback },
        ),
      ).rejects.toBeInstanceOf(AnnotationBurnInError);
      await Promise.resolve();
      await Promise.resolve();
      expect(api.cleanupCachedImages).toHaveBeenCalledWith(['cindy-media://blobs/burned-sibling.png']);
      expect(onFallback).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('annotatedFileName', () => {
  it('keeps the user base name and never stacks the suffix', () => {
    expect(annotatedFileName('截图.png', '.png', 1)).toBe('截图-annotated.png');
    expect(annotatedFileName('photo.jpeg', '.jpg', 1)).toBe('photo-annotated.jpg');
    expect(annotatedFileName('photo-annotated.png', '.png', 1)).toBe('photo-annotated.png');
    expect(annotatedFileName('C:\\\\shots\\\\a.webp', '.png', 1)).toBe('a-annotated.png');
  });

  it('falls back to the implementation name for synthetic or missing names', () => {
    expect(annotatedFileName('annotated-1753.png', '.png', 42)).toBe('annotated-42.png');
    expect(annotatedFileName(undefined, '.png', 42)).toBe('annotated-42.png');
    expect(annotatedFileName('.png', '.jpg', 42)).toBe('annotated-42.jpg');
  });
});
