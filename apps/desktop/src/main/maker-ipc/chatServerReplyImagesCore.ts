import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RichAnswerStream, splitRichAnswer, richString } from '@cindy/maker-shared/rich-answer';
import { BOT_GROUP_ATTACHMENTS_MAX } from '../../shared/botGroupChat.js';
import type { createBlobStore } from '../cindy-media/blobStore.js';
import { sessionCanRead } from '../cindy-media/ledger.js';
import type { createTaskImageDelivery } from '../cindy-media/taskImageDeliveryCore.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { hasLocalTaskImages, localTaskImagePath, taskImageReferences, rewriteTaskImageReferences } from '../cindy-media/taskImageMarkdown.js';
import type { ChatUploadAttachment } from './chatServerMedia.js';
import type { getDbClient } from '../localDb/client/current.js';
import { isNetworkOrDevicePath } from './chatServerReplyAttachments.js';

const imageLabel = (image: { alt: string }) => image.alt.replace(/[\\`*_{}[\]<>#!|]/g, '\\$&');

type ReplyImageReference = { url: string; start: number; identifier?: string; video?: boolean; component?: boolean };

function componentImageSource(src: string): string {
  if (!/^file:/i.test(src)) return src;
  try {
    const url = new URL(src);
    if (!/^file:\//i.test(src) || !['', 'localhost'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash) throw new Error('invalid file URL');
    const local = fileURLToPath(url);
    if (!path.isAbsolute(local) || isNetworkOrDevicePath(local) || local.includes('\0')) throw new Error('invalid local path');
    return local;
  } catch {
    throw new Error('ATTACHMENT_UNAVAILABLE');
  }
}

function replyImageReferences(text: string, parseBlobUrl: ReturnType<typeof createBlobStore>['parseBlobUrl']): ReplyImageReference[] {
  const markdown = taskImageReferences(text);
  return splitRichAnswer(text).flatMap<ReplyImageReference>(part => {
    if (part.kind === 'markdown') return markdown.filter(ref =>
      ref.start >= part.key && ref.start < part.key + part.source.length);
    const doc = new RichAnswerStream().update(part.source, true);
    if (doc.issues) return [];
    const images: ReplyImageReference[] = [];
    const visit = (id: string) => {
      const node = doc.nodes.get(id);
      if (!node) return;
      if (node.kind === 'image') {
        const src = richString(node, 'src');
        if (src) images.push({ url: componentImageSource(src), start: part.key, component: true });
      } else if (node.kind === 'video') {
        const src = richString(node, 'src');
        if (src?.startsWith('cindy-media://') && parseBlobUrl(src)?.ext === '.mp4')
          images.push({ url: src, start: part.key, video: true, component: true });
      }
      node.children.forEach(visit);
    };
    doc.roots.forEach(visit);
    return images;
  });
}

function imageReferenceMarkdown(refs: Array<{ url: string }>): string {
  return refs.map(ref => `![](<${ref.url.replace(/[&<>\\\r\n]/g, char => `&#${char.charCodeAt(0)};`)}>)`).join('\n');
}

export function hasLocalChatReplyImages(text: string): boolean {
  return replyImageReferences(text, () => null).some(ref => localTaskImagePath(ref.url) !== null);
}

export function createChatReplyImagePreparer(ports: {
  blobStore: Pick<ReturnType<typeof createBlobStore>, 'parseBlobUrl' | 'readFile' | 'resolveSafe'>;
  materializeTaskImageTextResult: ReturnType<typeof createTaskImageDelivery>['materializeTaskImageTextResult'];
  db: typeof getDbClient;
}) {
  return async function prepareChatReplyImages(text: string, sessionId: string, assertCurrent: () => void,
    authorizedFiles: ChatUploadAttachment[] = [], beforeMediaRead?: () => Promise<void>, relativeImageUrls: string[] = [],
    options: { omitUnavailable?: boolean; allowLocalImport?: boolean } = {}) {
    assertCurrent();
    const omitUnavailable = options.omitUnavailable === true;
    const allowLocalImport = options.allowLocalImport !== false;
    const fileOnly = new Map(relativeImageUrls.map(url => [url, url]));
    const media = replyImageReferences(text, ports.blobStore.parseBlobUrl);
    if (media.some(ref => ref.component || !fileOnly.has(ref.url)) && beforeMediaRead) {
      await beforeMediaRead();
      assertCurrent();
    }
    const originalImages = media.filter(ref => !ref.video);
    const localSources = new Map<string, string>();
    for (const ref of originalImages) {
      if (!ref.component && fileOnly.has(ref.url)) continue;
      const local = localTaskImagePath(ref.url);
      if (!local) continue;
      if (!allowLocalImport) throw new Error('ATTACHMENT_UNAVAILABLE');
      if (isNetworkOrDevicePath(local) || localSources.has(ref.url)) continue;
      const real = await fs.realpath(local).catch(() => undefined);
      assertCurrent();
      if (real) localSources.set(ref.url, real);
    }
    const fileOnlyAttachments = new Set<ChatUploadAttachment>();
    const inspected = new Set<string>();
    for (const ref of originalImages) {
      if (!ref.identifier || inspected.has(ref.url)) continue;
      const real = localSources.get(ref.url);
      const file = authorizedFiles.find(file => file.sourceUrl === ref.url
        || (real !== undefined && file.sourcePaths?.includes(real)));
      if (!file) continue;
      inspected.add(ref.url);
      if (localTaskImagePath(ref.url)) {
        if (!file.readBytes) throw new Error('ATTACHMENT_UNAVAILABLE');
        const bytes = await file.readBytes();
        assertCurrent();
        if (sniffMediaMime(bytes)?.startsWith('image/')) continue;
      }
      fileOnly.set(ref.url, ref.url);
      fileOnlyAttachments.add(file);
      if (fileOnlyAttachments.size > BOT_GROUP_ATTACHMENTS_MAX) throw new Error('ATTACHMENT_UNAVAILABLE');
    }
    text = rewriteTaskImageReferences(text, fileOnly, imageLabel);
    let refs = originalImages.filter(ref => ref.component || !fileOnly.has(ref.url));
    const imageMarkdown = imageReferenceMarkdown(refs);
    let replacements = new Map<string, string>();
    let unavailableImages = 0;
    if (hasLocalTaskImages(imageMarkdown)) {
      if (!allowLocalImport) throw new Error('ATTACHMENT_UNAVAILABLE');
      if (omitUnavailable) {
        for (const ref of refs) {
          const local = localTaskImagePath(ref.url);
          if (local && isNetworkOrDevicePath(local)) throw new Error('ATTACHMENT_UNAVAILABLE');
        }
      }
      const imported = await ports.materializeTaskImageTextResult(sessionId, imageMarkdown, undefined, { requireWorkingDir: true });
      assertCurrent();
      if (imported.failures.length || hasLocalTaskImages(imported.text)) {
        if (!omitUnavailable) throw new Error('ATTACHMENT_UNAVAILABLE');
        const failed = new Map<string, string>();
        for (const url of imported.failures) failed.set(url, url);
        for (const ref of taskImageReferences(imported.text)) {
          if (localTaskImagePath(ref.url)) failed.set(ref.url, ref.url);
        }
        if (originalImages.some(ref => ref.component && failed.has(ref.url))) throw new Error('ATTACHMENT_UNAVAILABLE');
        unavailableImages += failed.size;
        text = rewriteTaskImageReferences(text, failed, imageLabel);
        refs = taskImageReferences(imported.text).filter(ref => !failed.has(ref.url));
        text = rewriteTaskImageReferences(text, imported.replacements);
        replacements = imported.replacements;
      } else {
        refs = taskImageReferences(imported.text);
        text = rewriteTaskImageReferences(text, imported.replacements);
        replacements = imported.replacements;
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
    const delivered = new Map<string, string>();
    const imageRefs = new Map(refs.map(ref => [ref.url, ref]));
    const strictUrls = new Set(media.filter(source => source.component).map(source => replacements.get(source.url) ?? source.url));
    for (const source of media) {
      const ref = source.video ? source : imageRefs.get(replacements.get(source.url) ?? source.url);
      if (!ref) continue;
      if (!/^(cindy-media|xdt-image):\/\//.test(ref.url) || delivered.has(ref.url)) continue;
      const mayOmit = omitUnavailable && !strictUrls.has(ref.url);
      const blob = ports.blobStore.parseBlobUrl(ref.url);
      if (!blob || attachments.length >= BOT_GROUP_ATTACHMENTS_MAX
        || !await sessionCanRead(blob.hash, sessionId, ports.db().drizzle)) throw new Error('ATTACHMENT_UNAVAILABLE');
      assertCurrent();
      const image = ports.blobStore.resolveSafe(ref.url);
      if (source.video ? image.mimeType !== 'video/mp4' : !image.mimeType.startsWith('image/')) throw new Error('ATTACHMENT_UNAVAILABLE');
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(image.absPath);
      } catch (error) {
        assertCurrent();
        if (mayOmit && (error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          delivered.set(ref.url, ref.url);
          unavailableImages += 1;
          continue;
        }
        throw error;
      }
      assertCurrent();
      if (!stat.isFile() || stat.size <= 0 || stat.size > 100 * 1024 * 1024) {
        if (mayOmit) {
          delivered.set(ref.url, ref.url);
          unavailableImages += 1;
          continue;
        }
        throw new Error('ATTACHMENT_UNAVAILABLE');
      }
      attachments.push({ id: ref.url, sourceOffset: source.start, name: path.basename(image.absPath), category: source.video ? 'file' : 'image',
        ...(source.video && { readBytes: async () => {
          assertCurrent();
          if (!await sessionCanRead(blob.hash, sessionId, ports.db().drizzle)) throw new Error('ATTACHMENT_UNAVAILABLE');
          assertCurrent();
          const { buffer } = await ports.blobStore.readFile(ref.url);
          assertCurrent();
          if (sniffMediaMime(buffer) !== 'video/mp4') throw new Error('ATTACHMENT_UNAVAILABLE');
          return buffer;
        } }),
        sourcePaths: [...sources.get(ref.url) ?? []],
        mimeType: image.mimeType, size: stat.size, url: ref.url, path: null });
      delivered.set(ref.url, ref.url);
    }
    return {
      attachments,
      text: rewriteTaskImageReferences(text, delivered, imageLabel),
      ...(unavailableImages ? { unavailableImages } : {}),
    };
  }
}
