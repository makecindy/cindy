import { runMobileImageWork } from './mobileImageWorkQueue';
import { i18n } from '@/i18n';
import { extractRemoteFileExt } from '@/session/attachments';
import type { MobileAttachmentUploadCandidate } from '@/session/mobileAttachmentUpload';
import {
  MOBILE_IMAGE_ORIGINAL_JPEG_QUALITY,
  MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
  planMobileImageLongEdgeResize,
  type MobileImageResizeTarget,
} from '@/session/mobileImagePreprocess';

export type MobileImagePickerAssetLike = {
  uri?: string | null;
  fileName?: string | null;
  fileSize?: number | null;
  mimeType?: string | null;
  width?: number | null;
  height?: number | null;
};

export type MobileImageAttachmentCandidate = MobileAttachmentUploadCandidate & {
  uri: string;
  width?: number | null;
  height?: number | null;
  skipPreprocess?: boolean;
  alreadySnapshotted?: boolean;
  resolve?: (signal?: AbortSignal) => Promise<{
    uri: string;
    name: string;
    mimeType: string;
    size: number;
    skipPreprocess?: boolean;
    alreadySnapshotted?: boolean;
  }>;
};

export interface MobileImageJpegConversionOptions {
  resize?: MobileImageResizeTarget | null;
  compress?: number;
}

export type MobileImageJpegConverter = (
  uri: string,
  options?: MobileImageJpegConversionOptions,
) => Promise<string>;

export interface BuildMobileImageAttachmentCandidateDeps {
  convertToJpeg?: MobileImageJpegConverter;
  original?: boolean;
}

const WHITELISTED_IMAGE_EXTS = new Set(['.jpeg', '.jpg', '.png', '.gif', '.webp']);
const HEIC_MIME_TYPES = new Set(['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence']);

export function buildMobileImageAttachmentCandidate(
  asset: MobileImagePickerAssetLike,
  index: number,
  deps: BuildMobileImageAttachmentCandidateDeps = {},
): MobileImageAttachmentCandidate {
  const uri = asset.uri?.trim();
  if (!uri) throw new Error(i18n.t('composer.upload.noImageRead'));
  const mimeType = normalizeImageMimeType(asset.mimeType, uri);
  const name = normalizeImageFileName(asset.fileName, uri, mimeType, index);
  const size = Number(asset.fileSize ?? 0);
  const original = deps.original === true;
  const candidate: MobileImageAttachmentCandidate = {
    uri,
    name,
    size: Number.isFinite(size) && size > 0 ? size : 0,
    mimeType,
    width: asset.width,
    height: asset.height,
    ...(original ? { skipPreprocess: true } : {}),
  };
  if (!needsJpegConversion(name, mimeType)) return candidate;
  const convert = deps.convertToJpeg ?? convertMobileImageToJpegNative;
  const resize = original ? null : planMobileImageLongEdgeResize(asset.width, asset.height);
  return {
    ...candidate,
    resolve: async (signal) => {
      const convertedUri = await runMobileImageWork(uri, signal, () => (
        original
          ? convert(uri, { compress: MOBILE_IMAGE_ORIGINAL_JPEG_QUALITY })
          : resize
            ? convert(uri, { resize })
            : convert(uri)
      ));
      return {
        uri: convertedUri,
        name: replaceImageFileExt(name, 'jpg'),
        mimeType: 'image/jpeg',
        size: 0,
        skipPreprocess: true,
        ...(convertedUri !== uri ? { alreadySnapshotted: true } : {}),
      };
    },
  };
}

export function needsJpegConversion(name: string, mimeType: string | null | undefined): boolean {
  const mime = mimeType?.trim().toLowerCase() ?? '';
  if (HEIC_MIME_TYPES.has(mime)) return true;
  return !WHITELISTED_IMAGE_EXTS.has(extractRemoteFileExt(name));
}

export async function convertMobileImageToJpegNative(
  uri: string,
  options?: MobileImageJpegConversionOptions,
): Promise<string> {
  const { ImageManipulator, SaveFormat } = await import('expo-image-manipulator');
  const context = ImageManipulator.manipulate(uri);
  try {
    if (options?.resize) context.resize(options.resize);
    const image = await context.renderAsync();
    try {
      const saved = await image.saveAsync({
        compress: options?.compress ?? MOBILE_IMAGE_UPLOAD_JPEG_QUALITY,
        format: SaveFormat.JPEG,
      });
      return saved.uri;
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
}

export function assertMobileImageSize(size: number): void {
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(i18n.t('composer.upload.emptyImage'));
  }
}

function normalizeImageMimeType(mimeType: string | null | undefined, uri: string): string {
  const trimmed = mimeType?.trim().toLowerCase();
  if (trimmed?.startsWith('image/')) return trimmed;
  const ext = extractRemoteFileExt(basenameFromUri(uri));
  if (ext === '.jpeg' || ext === '.jpg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

function normalizeImageFileName(
  fileName: string | null | undefined,
  uri: string,
  mimeType: string,
  index: number,
): string {
  const explicit = fileName?.trim();
  if (explicit && extractRemoteFileExt(explicit)) return explicit;
  const uriName = basenameFromUri(uri);
  if (uriName && extractRemoteFileExt(uriName)) return uriName;
  return `mobile-image-${index + 1}.${extForImageMimeType(mimeType)}`;
}

function replaceImageFileExt(name: string, targetExt: string): string {
  const ext = extractRemoteFileExt(name);
  const base = ext ? name.slice(0, name.length - ext.length) : name;
  return `${base}.${targetExt}`;
}

function basenameFromUri(uri: string): string {
  const withoutQuery = uri.split(/[?#]/)[0] ?? uri;
  const slash = Math.max(withoutQuery.lastIndexOf('/'), withoutQuery.lastIndexOf('\\'));
  return slash >= 0 ? withoutQuery.slice(slash + 1) : withoutQuery;
}

function extForImageMimeType(mimeType: string): string {
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/gif') return 'gif';
  if (mimeType === 'image/webp') return 'webp';
  return 'jpg';
}
