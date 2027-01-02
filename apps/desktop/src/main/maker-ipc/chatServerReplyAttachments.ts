import { RichAnswerStream, richEvaluate, splitRichAnswer } from '@cindy/maker-shared/rich-answer';
import {
  buildBotGroupAttachmentLinkHref,
  stripDanglingBotGroupAttachmentLinkTail,
} from '../../shared/botGroupChat.js';
import { rewriteTaskImageReferences, taskImageReferences } from '../cindy-media/taskImageMarkdown.js';
import { fileRefusedHere } from './chatServerErrors.js';
import type { ChatUploadAttachment } from './chatServerMedia.js';

export const INLINE_REPLY_REF_PROTOCOL = 'cindy-reply-ref:';

const INLINE_REPLY_REF_TARGET_RE = /^\(cindy-reply-ref:\/\/([0-9a-f-]{36})\)/i;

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

function isPrivateMediaLiteral(source: string): boolean {
  return isNetworkOrDevicePath(source)
    || /^(?:file:|sandbox:|xdt-(?:file|image|audio|video):|cindy-(?:remote-)?media:|[a-z]:[\\/])/i.test(source)
    || (/^https?:\/\/[^/]/i.test(source) && !isPublicMediaSource(source));
}

function hasPrivateMediaLiteral(value: unknown): boolean {
  if (typeof value === 'string') return isPrivateMediaLiteral(value.trim());
  return value !== null && typeof value === 'object' && Object.values(value).some(hasPrivateMediaLiteral);
}

function canShareMediaSource(source: unknown): boolean {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return isPublicMediaSource(source);
  if (!('ref' in source && typeof source.ref === 'string') && !('args' in source && Array.isArray(source.args))) return false;
  if (hasPrivateMediaLiteral(source)) return false;
  const constant = richEvaluate(source, {});
  return constant === undefined || isPublicMediaSource(constant);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function stripMediaFromOperation(operation: Record<string, unknown>): boolean {
  const props = asRecord(operation.props);
  const patch = operation.op === 'patch';
  let changed = false;
  if (props && 'src' in props && (patch || ['image', 'video', 'audio', 'annotate'].includes(String(operation.kind)))
    && !canShareMediaSource(props.src)) {
    if (patch) props.src = '';
    else delete props.src;
    changed = true;
  }
  for (const children of [operation.children, props?.children]) {
    if (!Array.isArray(children)) continue;
    for (const child of children) {
      const draft = asRecord(child);
      if (draft && stripMediaFromOperation(draft)) changed = true;
    }
  }
  return changed;
}

function stripMediaFromRichBody(body: string): string {
  const edited = body.replace(/[^\n]+/g, line => {
    if (!line.trim()) return line;
    const ending = line.endsWith('\r') ? '\r' : '';
    try {
      const operation = asRecord(JSON.parse(line));
      return operation && stripMediaFromOperation(operation) ? JSON.stringify(operation) + ending : line;
    } catch {
      return '{}' + ending;
    }
  });
  if (edited === body || !new RichAnswerStream().update(body, true).issues
    || new RichAnswerStream().update(edited, true).issues) return edited;
  return edited.endsWith('\n') ? edited + '?\n' : edited + '\n?\n';
}

function stripReplyComponentMediaSources(text: string): string {
  const parts = splitRichAnswer(text);
  return parts.map((part, index) => {
    const end = parts[index + 1]?.key ?? text.length;
    if (part.kind !== 'rich' || part.bodyStart === undefined) return text.slice(part.key, end);
    return text.slice(part.key, part.bodyStart) + stripMediaFromRichBody(part.source)
      + text.slice(part.bodyStart + part.source.length, end);
  }).join('');
}

export const replyImageLabel = (image: { alt: string }) => image.alt.replace(/[\\`*_{}[\]<>#!|]/g, '\\$&');

export function rewriteReplyTaskImageReferences(
  text: string,
  replacements: ReadonlyMap<string, string>,
  format?: (image: { alt: string; url: string }) => string,
): string {
  if (replacements.size === 0) return text;
  const rewrittenOuter = rewriteTaskImageReferences(text, replacements, format);
  const parts = splitRichAnswer(rewrittenOuter);
  if (!parts.some(part => part.kind === 'draft' && part.bodyStart !== undefined)) {
    return rewrittenOuter;
  }
  return parts.map((part, index) => {
    const end = parts[index + 1]?.key ?? rewrittenOuter.length;
    if (part.kind !== 'draft' || part.bodyStart === undefined) {
      return rewrittenOuter.slice(part.key, end);
    }
    const rewrittenBody = rewriteTaskImageReferences(part.source, replacements, format);
    return rewrittenOuter.slice(part.key, part.bodyStart)
      + rewrittenBody
      + rewrittenOuter.slice(part.bodyStart + part.source.length, end);
  }).join('');
}

function collectPrivateImageUrls(markdown: string, stripped: Map<string, string>): void {
  for (const { url } of taskImageReferences(markdown)) {
    const target = url.trim();
    if (isPrivateMediaLiteral(target) || (target && !/^(?:[a-z][a-z0-9+.-]*:|[#?])/i.test(target))) {
      stripped.set(url, url);
    }
  }
}

export function stripReplyImageLinks(text: string, stripped = new Map<string, string>()): string {
  collectPrivateImageUrls(text, stripped);
  for (const part of splitRichAnswer(text)) {
    if (part.kind === 'draft') collectPrivateImageUrls(part.source, stripped);
  }
  return stripReplyComponentMediaSources(rewriteReplyTaskImageReferences(text, stripped, replyImageLabel));
}

function findClosingLinkBracket(text: string, openBracket: number): number {
  let depth = 1;
  let index = openBracket + 1;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === '\\' && index + 1 < text.length) {
      index += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (text[index + ticks] === '`') ticks += 1;
      const closeTicks = text.indexOf('`'.repeat(ticks), index + ticks);
      if (closeTicks < 0) return -1;
      index = closeTicks + ticks;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return -1;
}

export function finalizeInlineAttachmentLinks(
  text: string,
  mediaIdByRefKey: ReadonlyMap<string, string>,
): string {
  if (!text.includes(`${INLINE_REPLY_REF_PROTOCOL}//`)) return text;
  let out = '';
  let index = 0;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === '\\' && index + 1 < text.length) {
      out += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (ch === '!' && text[index + 1] === '[') {
      out += '![';
      index += 2;
      continue;
    }
    if (ch === '[') {
      const closeBracket = findClosingLinkBracket(text, index);
      if (closeBracket > index + 1) {
        const match = INLINE_REPLY_REF_TARGET_RE.exec(text.slice(closeBracket + 1));
        if (match) {
          const label = text.slice(index + 1, closeBracket);
          const mediaId = mediaIdByRefKey.get(match[1]!);
          const href = mediaId ? buildBotGroupAttachmentLinkHref(mediaId) : null;
          out += href ? `[${label}](${href})` : label;
          index = closeBracket + 1 + match[0].length;
          continue;
        }
      }
    }
    out += ch;
    index += 1;
  }
  return out;
}

export function trimGroupReplyText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const parts = splitRichAnswer(text);
  const cut = parts.find((part, index) => part.kind === 'rich' && part.bodyStart !== undefined
    && part.key < limit && (parts[index + 1]?.key ?? text.length) > limit);
  if (cut?.bodyStart === undefined) return stripDanglingBotGroupAttachmentLinkTail(text.slice(0, limit));
  const bodyEnd = cut.bodyStart + cut.source.trimEnd().length;
  if (cut.complete && bodyEnd <= limit) return text.slice(0, bodyEnd);
  const lastWholeLine = text.lastIndexOf('\n', limit - 2);
  return lastWholeLine >= cut.bodyStart
    ? text.slice(0, lastWholeLine + 1) + '?'
    : stripDanglingBotGroupAttachmentLinkTail(text.slice(0, cut.key));
}

export function mergeChatReplyAttachments(images: ChatUploadAttachment[], files: ChatUploadAttachment[]): ChatUploadAttachment[] {
  const imageSources = new Map<string, ChatUploadAttachment>();
  const merged = images.map(image => ({
    ...image,
    ...(image.inlineRefKeys?.length ? { inlineRefKeys: [...image.inlineRefKeys] } : {}),
  }));
  for (const image of merged) for (const source of image.sourcePaths ?? []) imageSources.set(source, image);
  for (const file of files) {
    const image = file.sourcePaths?.map(source => imageSources.get(source)).find(Boolean);
    if (image) {
      if (file.sourceOffset !== undefined) image.sourceOffset = Math.min(image.sourceOffset ?? Infinity, file.sourceOffset);
      if (file.inlineRefKeys?.length) {
        image.inlineRefKeys = [...new Set([...(image.inlineRefKeys ?? []), ...file.inlineRefKeys])];
      }
    } else merged.push(file);
  }
  return merged.sort((a, b) => {
    const position = (a.sourceOffset ?? Infinity) - (b.sourceOffset ?? Infinity);
    return position || (a.sourceOffset !== undefined && b.sourceOffset !== undefined
      ? Number(a.category === 'image') - Number(b.category === 'image') : 0);
  });
}
