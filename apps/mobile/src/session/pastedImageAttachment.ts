import { runMobileImageWork } from './mobileImageWorkQueue';
import { extractRemoteFileExt } from '@/session/attachments';
import {
  convertMobileImageToJpegNative,
  type MobileImageJpegConversionOptions,
} from '@/session/mobileImageAttachment';
import { MOBILE_IMAGE_ORIGINAL_JPEG_QUALITY } from '@/session/mobileImagePreprocess';

export const COMPOSER_PASTED_IMAGE_FILE_PREFIX = 'cindy-composer-paste-';

const WHITELISTED_IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp'] as const;

export type PastedImageExt = (typeof WHITELISTED_IMAGE_EXTS)[number];

export interface PastedImageClassification {
  ext: PastedImageExt;
  needsJpegConversion: boolean;
}

export interface PastedImageAsset {
  uri: string;
  fileName: string;
  mimeType: string;
}

export function mimeTypeForPastedImageExt(ext: PastedImageExt): string {
  if (ext === 'png') return 'image/png';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  return 'image/jpeg';
}

export type PastedImageJpegConverter = (
  uri: string,
  options?: MobileImageJpegConversionOptions,
) => Promise<string>;

export function classifyPastedImageUri(uri: string): PastedImageClassification {
  const ext = extractRemoteFileExt(basenameFromUri(uri)).replace(/^\./, '');
  if ((WHITELISTED_IMAGE_EXTS as readonly string[]).includes(ext)) {
    return { ext: ext as PastedImageExt, needsJpegConversion: false };
  }
  return { ext: 'jpg', needsJpegConversion: true };
}

export function buildPastedImageFileName(index: number, ext: string): string {
  return `pasted-image-${index + 1}.${ext}`;
}

export function isComposerPastedImageUri(uri: string): boolean {
  return basenameFromUri(uri).startsWith(COMPOSER_PASTED_IMAGE_FILE_PREFIX);
}

export async function resolvePastedImageAsset(
  uri: string,
  index: number,
  deps: { convertToJpeg?: PastedImageJpegConverter; original?: boolean; signal?: AbortSignal } = {},
): Promise<PastedImageAsset> {
  const classified = classifyPastedImageUri(uri);
  if (!classified.needsJpegConversion) {
    return {
      uri,
      fileName: buildPastedImageFileName(index, classified.ext),
      mimeType: mimeTypeForPastedImageExt(classified.ext),
    };
  }
  const convert = deps.convertToJpeg ?? convertMobileImageToJpegNative;
  const convertedUri = await runMobileImageWork(uri, deps.signal, () => (
    deps.original
      ? convert(uri, { compress: MOBILE_IMAGE_ORIGINAL_JPEG_QUALITY })
      : convert(uri)
  ));
  return {
    uri: convertedUri,
    fileName: buildPastedImageFileName(index, 'jpg'),
    mimeType: 'image/jpeg',
  };
}

function basenameFromUri(uri: string): string {
  const withoutQuery = uri.split(/[?#]/)[0] ?? uri;
  const slash = Math.max(withoutQuery.lastIndexOf('/'), withoutQuery.lastIndexOf('\\'));
  return slash >= 0 ? withoutQuery.slice(slash + 1) : withoutQuery;
}
