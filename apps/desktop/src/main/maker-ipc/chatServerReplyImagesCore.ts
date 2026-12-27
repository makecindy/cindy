import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RichAnswerStream, splitRichAnswer, richString } from '@cindy/maker-shared/rich-answer';
import { BOT_GROUP_ATTACHMENTS_MAX } from '../../shared/botGroupChat.js';
import type { createBlobStore } from '../cindy-media/blobStore.js';
import { sessionCanRead } from '../cindy-media/ledger.js';
import type { createTaskImageDelivery } from '../cindy-media/taskImageDeliveryCore.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { hasLocalTaskImages, localTaskImagePath, taskImageReferences } from '../cindy-media/taskImageMarkdown.js';
import type { ChatUploadAttachment } from './chatServerMedia.js';
import type { getDbClient } from '../localDb/client/current.js';
import { fileRefusedHere } from './chatServerErrors.js';
import { isNetworkOrDevicePath, missingReplyFile, ReplyFileUnavailable, replyImageLabel, rewriteReplyTaskImageReferences, stripReplyImageLinks } from './chatServerReplyAttachments.js';

const isManagedMediaUrl = (url: string) => /^(cindy-media|xdt-image):\/\//.test(url);

type ReplyImageReference = { url: string; start: number; identifier?: string; video?: boolean };

function componentImageSource(src: string): string | null {
  if (!/^file:/i.test(src)) return src;
  try {
    const url = new URL(src);
    if (!/^file:\//i.test(src) || !['', 'localhost'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash) return null;
    const local = fileURLToPath(url);
    if (!path.isAbsolute(local) || isNetworkOrDevicePath(local) || local.includes('\0')) return null;
    return local;
  } catch {
    return null;
  }
}

function replyImageReferences(text: string, parseBlobUrl: ReturnType<typeof createBlobStore>['parseBlobUrl']): {
  refs: ReplyImageReference[];
  invalidComponentCount: number;
} {
  const markdown = taskImageReferences(text);
  let invalidComponentCount = 0;
  const parts = splitRichAnswer(text);
  const refs = parts.flatMap<ReplyImageReference>((part, index) => {
    if (part.kind === 'markdown') {
      const end = parts[index + 1]?.key ?? text.length;
      return markdown.filter(ref => ref.start >= part.key && ref.start < end);
    }
    if (part.kind === 'draft') {
      const baseOffset = part.bodyStart ?? part.key;
      return taskImageReferences(part.source).map(ref => ({ ...ref, start: baseOffset + ref.start }));
    }
    const doc = new RichAnswerStream().update(part.source, true);
    if (doc.issues) return [];
    const images: ReplyImageReference[] = [];
    const visit = (id: string) => {
      const node = doc.nodes.get(id);
      if (!node) return;
      if (node.kind === 'image') {
        const src = richString(node, 'src');
        if (src) {
          const normalized = componentImageSource(src);
          if (normalized) images.push({ url: normalized, start: part.key });
          else invalidComponentCount++;
        }
      } else if (node.kind === 'video') {
        const src = richString(node, 'src');
        if (src?.startsWith('cindy-media://') && parseBlobUrl(src)?.ext === '.mp4')
          images.push({ url: src, start: part.key, video: true });
      }
      node.children.forEach(visit);
    };
    doc.roots.forEach(visit);
    return images;
  });
  return { refs, invalidComponentCount };
}

function imageReferenceMarkdown(refs: Array<{ url: string }>): string {
  return refs.map(ref => `![](<${ref.url.replace(/[&<>\\\r\n]/g, char => `&#${char.charCodeAt(0)};`)}>)`).join('\n');
}

export function hasLocalChatReplyImages(text: string): boolean {
  return replyImageReferences(text, () => null).refs.some(ref => localTaskImagePath(ref.url) !== null);
}

export function createChatReplyImagePreparer(ports: {
  blobStore: Pick<ReturnType<typeof createBlobStore>, 'parseBlobUrl' | 'readFile' | 'resolveSafe'>;
  materializeTaskImageTextResult: ReturnType<typeof createTaskImageDelivery>['materializeTaskImageTextResult'];
  db: typeof getDbClient;
}) {
  return async function prepareChatReplyImages(text: string, sessionId: string, assertCurrent: () => void,
    authorizedFiles: ChatUploadAttachment[] = [], beforeMediaRead?: () => Promise<void>,
    relativeImageUrls: string[] = [], allowLocalImages = true, allowLocalImport = true) {
    assertCurrent();
    if (!allowLocalImages) {
      return { attachments: [] as ChatUploadAttachment[], text: stripReplyImageLinks(text) };
    }
    const { refs: media, invalidComponentCount } = replyImageReferences(text, ports.blobStore.parseBlobUrl);
    if (media.length && beforeMediaRead) {
      await beforeMediaRead();
      assertCurrent();
    }
    const blockedLocalImages = new Set(allowLocalImport ? [] : media.filter(ref => !ref.video && localTaskImagePath(ref.url)).map(ref => ref.url));
    let unavailableImages = invalidComponentCount + blockedLocalImages.size;
    const originalImages = media.filter(ref => !ref.video && !blockedLocalImages.has(ref.url));
    const localSources = new Map<string, string>();
    for (const ref of originalImages) {
      const local = localTaskImagePath(ref.url);
      if (!local || isNetworkOrDevicePath(local) || localSources.has(ref.url)) continue;
      const real = await fs.realpath(local).catch(missingReplyFile);
      assertCurrent();
      if (real) localSources.set(ref.url, real);
    }
    const fileOnly = new Map(relativeImageUrls.map(url => [url, url]));
    const inspected = new Set<string>();
    for (const ref of originalImages) {
      if (!ref.identifier || inspected.has(ref.url)) continue;
      const real = localSources.get(ref.url);
      const file = authorizedFiles.find(file => file.sourceUrl === ref.url
        || (real !== undefined && file.sourcePaths?.includes(real)));
      if (!file) continue;
      inspected.add(ref.url);
      if (localTaskImagePath(ref.url)) {
        if (!file.readBytes) {
          fileOnly.set(ref.url, ref.url);
          unavailableImages++;
          continue;
        }
        try {
          const bytes = await file.readBytes();
          assertCurrent();
          if (sniffMediaMime(bytes)?.startsWith('image/')) continue;
        } catch (error) {
          assertCurrent();
          if (!fileRefusedHere(error)) throw error;
          unavailableImages++;
        }
      }
      fileOnly.set(ref.url, ref.url);
    }
    text = rewriteReplyTaskImageReferences(text, fileOnly, replyImageLabel);
    let refs = originalImages.filter(ref => !fileOnly.has(ref.url));
    const imageMarkdown = imageReferenceMarkdown(refs);
    let replacements = new Map<string, string>();
    const stripped = new Map<string, string>();
    if (hasLocalTaskImages(imageMarkdown)) {
      const imported = await ports.materializeTaskImageTextResult(sessionId, imageMarkdown, undefined, { requireWorkingDir: true });
      assertCurrent();
      replacements = imported.replacements;
      if (replacements.size) text = rewriteReplyTaskImageReferences(text, replacements);
      for (const failedUrl of imported.failures) {
        stripped.set(failedUrl, failedUrl);
        unavailableImages++;
      }
      refs = taskImageReferences(imported.text);
      for (const ref of refs) {
        if (localTaskImagePath(ref.url)) {
          if (!stripped.has(ref.url)) unavailableImages++;
          stripped.set(ref.url, ref.url);
        }
      }
    }
    const sources = new Map<string, Set<string>>();
    for (const ref of originalImages) {
      const url = replacements.get(ref.url) ?? ref.url;
      const source = localSources.get(ref.url);
      if (source) {
        if (!sources.has(url)) sources.set(url, new Set());
        sources.get(url)!.add(source);
      }
    }
    const attachments: ChatUploadAttachment[] = [];
    const seen = new Set<string>();
    const imageRefs = new Map(refs.map(ref => [ref.url, ref]));
    for (const source of media) {
      const ref = source.video ? source : imageRefs.get(replacements.get(source.url) ?? source.url);
      if (!ref || !isManagedMediaUrl(ref.url) || seen.has(ref.url) || stripped.has(ref.url)) continue;
      seen.add(ref.url);
      stripped.set(ref.url, ref.url);
      const blob = ports.blobStore.parseBlobUrl(ref.url);
      if (!blob || attachments.length >= BOT_GROUP_ATTACHMENTS_MAX) {
        unavailableImages++;
        continue;
      }
      const readable = await sessionCanRead(blob.hash, sessionId, ports.db().drizzle);
      assertCurrent();
      if (!readable) {
        unavailableImages++;
        continue;
      }
      const image = ports.blobStore.resolveSafe(ref.url);
      if (source.video ? image.mimeType !== 'video/mp4' : !image.mimeType.startsWith('image/')) {
        unavailableImages++;
        continue;
      }
      const stat = await fs.stat(image.absPath).catch(missingReplyFile);
      assertCurrent();
      if (!stat?.isFile() || stat.size <= 0 || stat.size > 100 * 1024 * 1024) {
        unavailableImages++;
        continue;
      }
      attachments.push({ id: ref.url, sourceOffset: source.start, name: path.basename(image.absPath), category: source.video ? 'file' : 'image',
        omitIfUnavailable: true,
        ...(source.video && { readBytes: async () => {
          assertCurrent();
          if (!await sessionCanRead(blob.hash, sessionId, ports.db().drizzle)) throw new ReplyFileUnavailable();
          assertCurrent();
          const { buffer } = await ports.blobStore.readFile(ref.url).catch(error => {
            assertCurrent();
            if (fileRefusedHere(error)) throw new ReplyFileUnavailable();
            throw error;
          });
          assertCurrent();
          if (sniffMediaMime(buffer) !== 'video/mp4') throw new ReplyFileUnavailable();
          return buffer;
        } }),
        sourcePaths: [...sources.get(ref.url) ?? []],
        mimeType: image.mimeType, size: stat.size, url: ref.url, path: null });
    }
    return {
      attachments,
      text: stripReplyImageLinks(text, stripped),
      ...(unavailableImages ? { unavailableImages } : {}),
    };
  };
}
