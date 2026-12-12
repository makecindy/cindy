import { i18n } from '@/i18n';
import { planUploadImageResize } from '@cindy/maker-shared/upload-image-resize';
import {
  MOBILE_IMAGE_TRANSCODE_JPEG_QUALITY,
  buildMobileImageAttachmentCandidate,
  type MobileImagePickerAssetLike,
} from './mobileImageAttachment';
import {
  MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
  MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE,
  MOBILE_IMAGE_UPLOAD_MAX_PIXELS,
  MOBILE_IMAGE_UPLOAD_MIN_SHORT_EDGE,
} from './mobileImagePreprocess';
import type { MobileLocalAttachmentUploadCandidate } from './mobileLocalAttachmentUpload';

interface PhotoSelection {
  id: string;
  name: string;
  previewUri: string;
  mediaType?: 'image' | 'video';
  width?: number;
  height?: number;
}

export interface DeferredPhotoLoadOptions {
  maxLongEdge?: number;
  minShortEdge?: number;
  maxPixels?: number;
  jpegQuality?: number;
  transcodeJpegQuality?: number;
}

export interface PickDeferredLibraryPhotosOptions {
  original?: boolean;
}

interface DeferredLoadedPhotoAsset extends MobileImagePickerAssetLike {
  optimized?: boolean;
}

interface DeferredPhotoPicker {
  pick(limit: number): Promise<PhotoSelection[]>;
  pickMedia?: (limit: number) => Promise<PhotoSelection[]>;
  load(id: string): Promise<DeferredLoadedPhotoAsset>;
  loadWithOptions?: (id: string, options: DeferredPhotoLoadOptions) => Promise<DeferredLoadedPhotoAsset>;
  cancel(id: string): Promise<void>;
  release(id: string): Promise<void>;
}

function buildNativePhotoLoadOptions(
  photo: PhotoSelection,
  options?: PickDeferredLibraryPhotosOptions,
): DeferredPhotoLoadOptions | undefined {
  if (options?.original) return undefined;
  const resizeTarget = planUploadImageResize(photo.width, photo.height);
  return {
    maxLongEdge: resizeTarget?.longEdge ?? MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE,
    minShortEdge: MOBILE_IMAGE_UPLOAD_MIN_SHORT_EDGE,
    maxPixels: MOBILE_IMAGE_UPLOAD_MAX_PIXELS,
    jpegQuality: MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
    transcodeJpegQuality: MOBILE_IMAGE_TRANSCODE_JPEG_QUALITY,
  };
}

function throwLocalizedPhotoError(error: unknown, isVideo = false): never {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  throw new Error(i18n.t(code === 'ERR_PHOTO_CANCELLED'
    ? 'composer.upload.cancelled'
    : isVideo ? 'composer.upload.noFileRead' : 'composer.upload.noImageRead'), { cause: error });
}

async function cleanupLocalUris(uris: readonly string[]): Promise<void> {
  const files = uris.filter((uri) => uri.startsWith('file://'));
  if (files.length === 0) return;
  const { deleteAsync } = await import('expo-file-system/legacy');
  await Promise.all(files.map((uri) => deleteAsync(uri, { idempotent: true })));
}

export async function pickDeferredLibraryPhotos(
  limit: number,
  options?: PickDeferredLibraryPhotosOptions,
): Promise<MobileLocalAttachmentUploadCandidate[] | null> {
  const { requireOptionalNativeModule } = await import('expo-modules-core');
  const native = requireOptionalNativeModule<DeferredPhotoPicker>('CindyPhotoPicker');
  if (!native?.pickMedia) return null;
  const selected = await native.pickMedia(limit).catch((error) => throwLocalizedPhotoError(error));
  return selected.map((photo, index) => {
    const isVideo = photo.mediaType === 'video';
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      void native.release(photo.id).catch(() => undefined);
    };
    return {
      kind: isVideo ? 'file' : 'image',
      uri: isVideo ? '' : photo.previewUri,
      name: photo.name,
      size: 0,
      width: photo.width,
      height: photo.height,
      onAbandoned: release,
      onConsumed: release,
      cleanupLocalUris,
      resolve: async (signal?: AbortSignal) => {
        if (signal?.aborted || released) throw new Error(i18n.t('composer.upload.cancelled'));
        const cancel = () => { void native.cancel(photo.id).catch(() => undefined); };
        const loadOptions = !isVideo ? buildNativePhotoLoadOptions(photo, options) : undefined;
        const loaded = (typeof native.loadWithOptions === 'function' && loadOptions
          ? native.loadWithOptions(photo.id, loadOptions)
          : native.load(photo.id)
        ).catch((error) => throwLocalizedPhotoError(error, isVideo));
        signal?.addEventListener('abort', cancel, { once: true });
        let uri: string | undefined;
        try {
          const asset = await loaded;
          uri = asset.uri ?? undefined;
          if (signal?.aborted || released) throw new Error(i18n.t('composer.upload.cancelled'));
          if (isVideo) {
            if (!uri) throw new Error(i18n.t('composer.upload.noFileRead'));
            return { uri, name: asset.fileName?.trim() || photo.name,
              size: asset.fileSize ?? 0, mimeType: asset.mimeType || undefined };
          }
          const candidate = buildMobileImageAttachmentCandidate({ ...photo, ...asset }, index);
          if (!candidate.resolve) {
            return asset.optimized === true ? { ...candidate, skipPreprocess: true } : candidate;
          }
          const converted = await candidate.resolve();
          if (uri && converted.uri !== uri) void cleanupLocalUris([uri]).catch(() => undefined);
          return { ...candidate, ...converted };
        } catch (error) {
          if (uri) void cleanupLocalUris([uri]).catch(() => undefined);
          throw error;
        } finally {
          signal?.removeEventListener('abort', cancel);
        }
      },
    };
  });
}
