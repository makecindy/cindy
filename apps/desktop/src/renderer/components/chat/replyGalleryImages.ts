import {
  RichAnswerStream,
  richMarkdown,
  richString,
  splitRichAnswer,
  type RichDocument,
} from '@cindy/maker-shared/rich-answer';
import { rewriteToRemoteMediaOrigin } from '../../../shared/remoteMediaUrl';
import { replySectionId, type GalleryImage } from './ImageGalleryContext';
import { markdownImageAddress, type MarkdownImageAddressOptions } from './MarkdownRenderer';
import {
  assignMarkdownGalleryOccurrences,
  extractMarkdownGalleryImages,
} from './markdownImageTargets';
import { isInvalidRichImageSource } from './RichAnswer';
import { peekWorkspaceMediaSrc, usesWorkspaceLookup } from './useWorkspaceMediaPath';

export interface ReplyImageRef {
  target: string;
  section: string;
  occurrence: number;
  caption?: string;
}

export type ReplyImageCache = Map<string, { content: string; images: ReplyImageRef[] }>;

export interface ReplyGalleryOptions extends MarkdownImageAddressOptions {
  cache: ReplyImageCache;
  resolveInWorkspace: boolean;
}

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_ABSOLUTE_RE = /^[A-Za-z]:[\\/]/;
const RENDERED_SCHEME_RE =
  /^(?:https?:|data:|file:|xdt-(?:image|video|file|audio):|cindy-media:|cindy-remote-media:)/i;

function rendersAsImage(target: string): boolean {
  return !SCHEME_RE.test(target) || WINDOWS_ABSOLUTE_RE.test(target) || RENDERED_SCHEME_RE.test(target);
}

function richImageMarkdown(doc: RichDocument): { id: string; markdown: string; caption?: string }[] {
  const out: { id: string; markdown: string; caption?: string }[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    const node = doc.nodes.get(id);
    if (!node || seen.has(id)) return;
    seen.add(id);
    const invalidImage = node.kind === 'image' && isInvalidRichImageSource(richString(node, 'src').trim());
    if ((node.kind === 'image' && !invalidImage) || node.kind === 'markdown') {
      const markdown = richMarkdown(node);
      if (markdown) {
        const caption = node.kind === 'image' ? richString(node, 'caption').trim() : undefined;
        out.push({ id, markdown, caption });
      }
    }
    for (const child of node.children) visit(child);
  };
  for (const root of doc.roots) visit(root);
  return out;
}

function sectionImages(markdown: string, section: string, caption?: string): ReplyImageRef[] {
  const images = assignMarkdownGalleryOccurrences(extractMarkdownGalleryImages(markdown), section);
  return caption === undefined ? images : images.map((image) => ({ ...image, caption }));
}

export function replyImages(content: string, messageKey: string): ReplyImageRef[] {
  if (!content.includes('![') && !/<img/i.test(content) && !content.includes('cindy-ui')) return [];
  const images: ReplyImageRef[] = [];
  for (const part of splitRichAnswer(content)) {
    if (part.kind === 'markdown') {
      images.push(...sectionImages(part.source, replySectionId(messageKey, part.key)));
      continue;
    }
    const doc = new RichAnswerStream().update(part.source, true);
    for (const { id, markdown, caption } of richImageMarkdown(doc))
      images.push(...sectionImages(markdown, replySectionId(messageKey, part.key, id), caption));
  }
  return images;
}

const EMPTY_REPLY_IMAGES: readonly ReplyImageRef[] = Object.freeze([]);

function cachedReplyImages(
  content: string,
  cache: ReplyImageCache,
  messageKey: string,
): readonly ReplyImageRef[] {
  if (!content.includes('![') && !/<img/i.test(content) && !content.includes('cindy-ui')) {
    if (cache.has(messageKey)) cache.delete(messageKey);
    return EMPTY_REPLY_IMAGES;
  }
  const cached = cache.get(messageKey);
  if (cached?.content === content) {
    return cached.images;
  }
  const images = replyImages(content, messageKey);
  cache.set(messageKey, { content, images });
  return images;
}

export function replyGalleryImages(
  content: string,
  messageKey: string,
  scope: string,
  options: ReplyGalleryOptions,
): GalleryImage[] {
  const address = (local: string | undefined): string | undefined => {
    const { normalized, mediaOrigin } = markdownImageAddress(local, options);
    return normalized ? rewriteToRemoteMediaOrigin(normalized, mediaOrigin) : undefined;
  };
  const images: GalleryImage[] = [];
  for (const { target, section, occurrence, caption } of cachedReplyImages(content, options.cache, messageKey)) {
    if (!rendersAsImage(target)) continue;
    const src = address(peekWorkspaceMediaSrc(target, options.workingDir, options.resolveInWorkspace));
    if (!src) continue;
    images.push({
      src,
      target,
      occurrence: { section, index: occurrence },
      scope,
      caption,
      ...(usesWorkspaceLookup(target, options.workingDir, options.resolveInWorkspace)
        ? { workspace: { path: target, workingDir: options.workingDir, address } }
        : {}),
    });
  }
  return images;
}
