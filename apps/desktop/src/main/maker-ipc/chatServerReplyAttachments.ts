import { compactRichAnswer, richEvaluate } from '@cindy/maker-shared/rich-answer';
import { fileRefusedHere } from './chatServerErrors.js';
import type { ChatUploadAttachment } from './chatServerMedia.js';

export class ReplyFileUnavailable extends Error {
  constructor() { super('ATTACHMENT_UNAVAILABLE'); }
}

export function isNetworkOrDevicePath(value: string): boolean {
  return /^[\\/]{2}|^[\\/]\?\?[\\/]/.test(value);
}

export function missingReplyFile(error: unknown): null {
  if (!fileRefusedHere(error)) throw error;
  return null;
}

function isPublicMediaSource(value: unknown): boolean {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return !!url && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
}

function hasPrivateMediaLiteral(value: unknown): boolean {
  if (typeof value === 'string') {
    const source = value.trim();
    return /^(?:file:|sandbox:|xdt-(?:file|image|audio|video):|cindy-(?:remote-)?media:|[a-z]:[\\/]|\\\\)/i.test(source)
      || (/^https?:\/\/[^/]/i.test(source) && !isPublicMediaSource(source));
  }
  return value !== null && typeof value === 'object' && Object.values(value).some(hasPrivateMediaLiteral);
}

function canShareMediaSource(source: unknown): boolean {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return isPublicMediaSource(source);
  if (!('ref' in source && typeof source.ref === 'string') && !('args' in source && Array.isArray(source.args))) return false;
  if (hasPrivateMediaLiteral(source)) return false;
  const constant = richEvaluate(source, {});
  return constant === undefined || isPublicMediaSource(constant);
}

export function stripReplyComponentMediaSources(text: string): string {
  return compactRichAnswer(text, ({ kind, props }) => {
    if (kind !== 'image' && kind !== 'video' && kind !== 'audio') return props;
    const { src, ...description } = props;
    return canShareMediaSource(src) ? props : description;
  });
}

export function mergeChatReplyAttachments(images: ChatUploadAttachment[], files: ChatUploadAttachment[]): ChatUploadAttachment[] {
  const imageSources = new Map<string, ChatUploadAttachment>();
  const merged = images.map(image => ({ ...image }));
  for (const image of merged) for (const source of image.sourcePaths ?? []) imageSources.set(source, image);
  for (const file of files) {
    const image = file.sourcePaths?.map(source => imageSources.get(source)).find(Boolean);
    if (image) {
      if (file.sourceOffset !== undefined) image.sourceOffset = Math.min(image.sourceOffset ?? Infinity, file.sourceOffset);
    } else merged.push(file);
  }
  return merged.sort((a, b) => {
    const position = (a.sourceOffset ?? Infinity) - (b.sourceOffset ?? Infinity);
    return position || (a.sourceOffset !== undefined && b.sourceOffset !== undefined
      ? Number(a.category === 'image') - Number(b.category === 'image') : 0);
  });
}
