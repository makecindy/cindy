import { COMPOSER_DRAFT_MAX_ATTACHMENTS, isValidComposerDraftBlobUrl } from '@cindy/device-link';
import { isCanonicalBase64 } from '@cindy/maker-shared';
import { isAbsolutePathShape } from '@/session/chatPathCandidate';
import type { RemoteSerializedAttachment } from '@/session/types';

export function isRewindAttachmentId(id: unknown): id is string {
  return typeof id === 'string' && id.startsWith('rewind:');
}

export function isRewindFilePath(path: string): boolean {
  if (!isAbsolutePathShape(path)) return isValidComposerDraftBlobUrl(path);
  return !path.startsWith('//') && !/[\0\r\n]/.test(path) && !path.split(/[\\/]/).includes('..');
}

export function isRewindImageRef(uri: string, sessionId: string): boolean {
  const prefix = `xdt-image://${sessionId}/`;
  if (!uri.startsWith(prefix)) return isValidComposerDraftBlobUrl(uri);
  const name = uri.slice(prefix.length);
  return !!name && !name.includes('..') && !/[/\\%?#\s\0]/.test(name);
}

export function rewindImageUrl(
  file: { id: string; category: string; path?: string; url?: string },
  sessionId?: string,
): string | undefined {
  return sessionId && isRewindAttachmentId(file.id) && file.category === 'image'
    && file.url && file.url === file.path && isRewindImageRef(file.url, sessionId) ? file.url : undefined;
}

export function isRewindImageMimeType(mimeType: string): boolean {
  return /^image\/(png|jpeg|gif|webp)$/.test(mimeType);
}

export function isInlineRewindImage(file: RemoteSerializedAttachment): boolean {
  return isRewindAttachmentId(file.id) && file.category === 'image' && file.url === undefined
    && file.path.startsWith('clipboard://') && isRewindImageMimeType(file.mimeType)
    && typeof file.base64 === 'string' && file.base64.length > 0;
}

export function readCachedRewindAttachments(raw: unknown, sessionId: string): RemoteSerializedAttachment[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.slice(0, COMPOSER_DRAFT_MAX_ATTACHMENTS).filter(file => {
    if (!file || !isRewindAttachmentId(file.id) || seen.has(file.id)
      || typeof file.name !== 'string' || typeof file.path !== 'string' || typeof file.ext !== 'string'
      || !['image', 'pdf', 'text', 'office', 'file'].includes(file.category)
      || typeof file.mimeType !== 'string' || file.size !== 0) return false;
    seen.add(file.id);
    if (file.base64 !== undefined) {
      return isInlineRewindImage(file) && isCanonicalBase64(file.base64);
    }
    if (file.url !== undefined) return !!rewindImageUrl(file, sessionId);
    return isRewindFilePath(file.path);
  });
}
