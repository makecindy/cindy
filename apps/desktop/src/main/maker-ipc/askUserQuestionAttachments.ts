import type { AskUserQuestionImageAttachment } from '@cindy/maker-core';
import {
  persistAnnotationMarks,
  readPersistedAnnotationMarks,
  sanitizeAnnotationCrop,
} from '@cindy/maker-shared/image-annotation-marks';
import { throwIpcError } from '../utils/ipcValidate.js';

export const MAX_ASK_USER_QUESTION_ATTACHMENTS = 20;

export interface AskUserQuestionImageIngestDeps {
  ingestChatImageBuffer(params: { buffer: Uint8Array; mimeType: string }): Promise<{ url: string }>;
  ingestChatImageFromPath(params: { sourcePath: string; originalName?: string }): Promise<{ url: string }>;
  onPersistFailure?: (info: { name: string; error: string }) => void;
}

export function sanitizeAskUserDecisionForBroadcast(decision: unknown): unknown {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return decision;
  const record = decision as Record<string, unknown>;
  if (record.kind !== 'ask_user_question') return decision;
  const { attachments, images: _ignoredCallerImages, ...rest } = record;
  if (!Array.isArray(attachments)) return rest;
  const images = attachments.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const item = entry as Record<string, unknown>;
    const url = typeof item.url === 'string' && item.url ? item.url : '';
    const mimeType = typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : '';
    if (!url || !mimeType) return [];
    const originalName = typeof item.originalName === 'string' && item.originalName
      ? item.originalName
      : typeof item.name === 'string' && item.name
        ? item.name
        : undefined;
    const annotationSourceUrl = typeof item.annotationSourceUrl === 'string' && item.annotationSourceUrl
      ? item.annotationSourceUrl
      : undefined;
    const annotationMarks = annotationSourceUrl ? readPersistedAnnotationMarks(item) : null;
    return [{
      url,
      mimeType,
      ...(originalName ? { originalName } : {}),
      ...(annotationSourceUrl && annotationMarks
        ? { annotationSourceUrl, ...persistAnnotationMarks(annotationMarks) }
        : {}),
    }];
  });
  return images.length ? { ...rest, images } : rest;
}

export function validateAskUserQuestionAttachments(raw: unknown): AskUserQuestionImageAttachment[] {
  if (!Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'invalid question attachments');
  if (raw.length > MAX_ASK_USER_QUESTION_ATTACHMENTS) {
    throwIpcError('INVALID_PARAMS', 'too many question attachments');
  }
  return raw.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throwIpcError('INVALID_PARAMS', 'invalid question attachment');
    }
    const item = entry as Record<string, unknown>;
    if (
      item.category !== 'image' ||
      typeof item.id !== 'string' || !item.id ||
      typeof item.name !== 'string' || !item.name ||
      typeof item.path !== 'string' || !item.path ||
      typeof item.ext !== 'string' ||
      typeof item.mimeType !== 'string' || !item.mimeType.startsWith('image/') ||
      typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0
    ) {
      throwIpcError('INVALID_PARAMS', 'question attachments must be valid images');
    }
    const url = typeof item.url === 'string' && item.url ? item.url : undefined;
    if (url && !url.startsWith('cindy-media://') && !url.startsWith('xdt-image://')) {
      throwIpcError('INVALID_PARAMS', 'unsupported question image url');
    }
    const annotationCrop = sanitizeAnnotationCrop(item.annotationCrop);
    const base64 = typeof item.base64 === 'string' && item.base64 ? item.base64 : undefined;
    if (!url && !base64 && item.path.startsWith('clipboard://')) {
      throwIpcError('INVALID_PARAMS', 'question image missing backing data');
    }
    return {
      id: item.id,
      name: item.name,
      path: item.path,
      ext: item.ext,
      size: item.size,
      category: 'image',
      mimeType: item.mimeType,
      ...(item.pathOrigin === 'desktop-host' ? { pathOrigin: 'desktop-host' as const } : {}),
      ...(url ? { url } : {}),
      ...(typeof item.originalName === 'string' && item.originalName ? { originalName: item.originalName } : {}),
      ...(base64 ? { base64 } : {}),
      ...(item.annotated === true ? { annotated: true } : {}),
      ...(typeof item.annotationSourceUrl === 'string' && item.annotationSourceUrl
        && (item.annotationSourceUrl.startsWith('cindy-media://') || item.annotationSourceUrl.startsWith('xdt-image://'))
        ? { annotationSourceUrl: item.annotationSourceUrl }
        : {}),
      ...persistAnnotationMarks(readPersistedAnnotationMarks(item) ?? undefined),
      ...(Array.isArray(item.annotationRegions) ? { annotationRegions: item.annotationRegions as AskUserQuestionImageAttachment['annotationRegions'] } : {}),
      ...(annotationCrop ? { annotationCrop } : {}),
    };
  });
}

export async function persistAskUserQuestionAttachments(
  attachments: AskUserQuestionImageAttachment[],
  deps: AskUserQuestionImageIngestDeps,
): Promise<AskUserQuestionImageAttachment[]> {
  const persisted: AskUserQuestionImageAttachment[] = [];
  for (const item of attachments) {
    if (item.url) {
      const { base64: _dropBase64, ...withoutBase64 } = item;
      persisted.push(withoutBase64);
      continue;
    }
    try {
      let ingested: { url: string } | null = null;
      if (item.base64) {
        const buffer = Buffer.from(item.base64, 'base64');
        if (buffer.byteLength === 0) {
          throw new Error('empty base64 image payload');
        }
        ingested = await deps.ingestChatImageBuffer({
          buffer,
          mimeType: item.mimeType,
        });
      } else if (item.path && !item.path.startsWith('clipboard://')) {
        ingested = await deps.ingestChatImageFromPath({
          sourcePath: item.path,
          originalName: item.originalName ?? item.name,
        });
      }
      if (!ingested?.url) {
        throw new Error('missing persisted image url');
      }
      const { base64: _dropBase64, ...withoutBase64 } = item;
      persisted.push({ ...withoutBase64, url: ingested.url });
    } catch (error) {
      deps.onPersistFailure?.({
        name: item.name,
        error: error instanceof Error ? error.message : String(error),
      });
      throwIpcError('INTERNAL', 'failed to persist question image attachment');
    }
  }
  return persisted;
}
