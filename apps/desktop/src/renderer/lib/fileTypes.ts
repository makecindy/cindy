import type { AnnotationRegion } from '@cindy/maker-shared/image-annotation';
import type { AnnotationMark } from '@cindy/maker-shared/image-annotation-marks';
import {
  SUPPORTED_TEXT_EXTS,
  COMPOUND_EXTS,
  KNOWN_TEXT_FILENAMES,
} from '../../shared/textFileExts';

export const SUPPORTED_IMAGE_EXTS = new Set([
  '.jpeg', '.jpg', '.png', '.gif', '.webp',
]);

export const SUPPORTED_DOC_EXTS = new Set(['.pdf']);

export const SUPPORTED_OFFICE_EXTS = new Set([
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
]);

export { SUPPORTED_TEXT_EXTS, COMPOUND_EXTS };

export const KNOWN_FILENAME_MAP: Record<string, FileCategory> = Object.fromEntries(
  Array.from(KNOWN_TEXT_FILENAMES, (name) => [name, 'text' as const]),
);

export type FileCategory = 'image' | 'pdf' | 'text' | 'office' | 'file';

export interface AttachedFileInput {
  name: string;
  path: string;
  size: number;
  ext: string;
  category: FileCategory;
  mimeType: string;
}

export interface AttachedFile {
  mcpAppResourceKey?: string;
  id: string;
  name: string;
  path: string;
  ext: string;
  size: number;
  category: FileCategory;
  mimeType: string;
  url?: string;
  originalName?: string;
  base64?: string;
  textContent?: string;
  truncated?: boolean;
  annotated?: boolean;
  baseAnnotated?: boolean;
  annotationSourceUrl?: string;
  annotationStrokes?: ImageAnnotationStroke[];
  annotationImageSize?: { width: number; height: number };
  annotationRegions?: AnnotationRegion[];
  annotationCrop?: AnnotationRegion;
  cacheUrlShared?: boolean;
  stagedPathShared?: boolean;
  sourceDeviceId?: string;
  remoteTargetDeviceId?: string;
  remoteMediaUrl?: string;
  remoteStagedPath?: string;
  remoteMaterializedSourceUrl?: string;
  remoteMaterializedSourcePath?: string;
  thumbnailUrl?: never;
}

export type ImageAnnotationStroke = AnnotationMark;

export interface SerializedAttachedFile {
  id: string;
  name: string;
  path: string;
  ext: string;
  size: number;
  category: FileCategory;
  mimeType: string;
  pathOrigin?: 'desktop-host';
  url?: string;
  originalName?: string;
  base64?: string;
  textContent?: string;
  truncated?: boolean;
  annotated?: boolean;
  annotationRegions?: AnnotationRegion[];
  annotationCrop?: AnnotationRegion;
  cacheUrlShared?: boolean;
  stagedPathShared?: boolean;
  remoteMaterializedOnTarget?: boolean;
  remoteOriginalIfMissing?: boolean;
}

export interface MentionedResource {
  type: 'file' | 'dir' | 'agent';
  name: string;
  path: string;
}

export interface ComposerBotMention {
  id: string;
  name: string;
  description?: string;
}

export interface FileValidationResult {
  valid: AttachedFileInput[];
  errors: { name: string; reason: string }[];
}

export function categorizeFile(ext: string): FileCategory | null {
  const lower = ext.toLowerCase();
  if (!lower) return null;
  if (SUPPORTED_IMAGE_EXTS.has(lower)) return 'image';
  if (SUPPORTED_DOC_EXTS.has(lower)) return 'pdf';
  if (SUPPORTED_OFFICE_EXTS.has(lower)) return 'office';
  if (SUPPORTED_TEXT_EXTS.has(lower)) return 'text';
  return 'file';
}

export function getMimeType(ext: string, category: FileCategory): string {
  if (category === 'pdf') return 'application/pdf';
  if (category === 'text') return 'text/plain';
  if (category === 'file') {
    const lower = ext.toLowerCase();
    if (lower === '.mp3') return 'audio/mpeg';
    if (lower === '.m4a') return 'audio/mp4';
    if (lower === '.wav') return 'audio/wav';
    if (lower === '.flac') return 'audio/flac';
    if (lower === '.ogg') return 'audio/ogg';
    if (lower === '.mp4') return 'video/mp4';
    if (lower === '.mov') return 'video/quicktime';
    if (lower === '.webm') return 'video/webm';
    if (lower === '.mkv') return 'video/x-matroska';
    if (lower === '.avi') return 'video/x-msvideo';
    if (lower === '.zip') return 'application/zip';
    if (lower === '.tar') return 'application/x-tar';
    if (lower === '.gz') return 'application/gzip';
    if (lower === '.tgz') return 'application/gzip';
    if (lower === '.7z') return 'application/x-7z-compressed';
    if (lower === '.rar') return 'application/vnd.rar';
    return 'application/octet-stream';
  }
  if (category === 'office') {
    const lower = ext.toLowerCase();
    if (lower === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (lower === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (lower === '.pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    if (lower === '.doc') return 'application/msword';
    if (lower === '.xls') return 'application/vnd.ms-excel';
    if (lower === '.ppt') return 'application/vnd.ms-powerpoint';
    return 'application/octet-stream';
  }
  const lower = ext.toLowerCase();
  if (lower === '.jpeg' || lower === '.jpg') return 'image/jpeg';
  if (lower === '.png') return 'image/png';
  if (lower === '.gif') return 'image/gif';
  if (lower === '.webp') return 'image/webp';
  return 'application/octet-stream';
}

export function extractExt(name: string): string {
  const lower = name.toLowerCase();

  for (const compound of COMPOUND_EXTS) {
    if (lower.endsWith(compound)) {
      return compound;
    }
  }

  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx < 0) return '';
  if (dotIdx === 0) return lower;

  return lower.slice(dotIdx);
}

export function categorizeByFilename(name: string): FileCategory | null {
  const base = name.replace(/.*[\\/]/, '').toLowerCase();
  return KNOWN_FILENAME_MAP[base] ?? null;
}

export function validateFiles(
  files: { name: string; path: string; size: number }[],
  _currentAttachmentCount: number,
): FileValidationResult {
  const valid: AttachedFileInput[] = files.map((file) => {
    const ext = extractExt(file.name);
    const category = ext
      ? (categorizeFile(ext) ?? 'file')
      : (categorizeByFilename(file.name) ?? 'file');
    const mimeType = getMimeType(ext, category);
    return { name: file.name, path: file.path, size: file.size, ext, category, mimeType };
  });

  return { valid, errors: [] };
}
