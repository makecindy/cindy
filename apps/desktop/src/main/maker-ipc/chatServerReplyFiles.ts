import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { visit } from 'unist-util-visit';
import type { Definition } from 'mdast';
import { messages, sessions } from '../localDb/schema.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { visibleMessageText } from '../localDb/conversationSearch.pure.js';
import { safeDecodeHrefForLookup } from '../pathResolver.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { TASK_IMAGE_MAX_BYTES } from '../cindy-media/taskImageDeliveryCore.js';
import { isPathWithin, localTaskImagePath, taskImageReferences } from '../cindy-media/taskImageMarkdown.js';
import { isNetworkOrDevicePath, ReplyFileUnavailable } from './chatServerReplyAttachments.js';
import { hasLocalChatReplyImages } from './chatServerReplyImagesCore.js';
import { BOT_GROUP_ATTACHMENTS_MAX } from '../../shared/botGroupChat.js';
import type { ChatUploadAttachment } from './chatServerMedia.js';

const parser = unified().use(remarkParse).use(remarkGfm);
const MAX_BYTES = 100 * 1024 * 1024;
const unavailable = () => new Error('ATTACHMENT_UNAVAILABLE');

function withoutLineLocator(value: string): string {
  return value.includes('?') ? value : value.replace(/(?::\d+(?::\d+|-\d+)?|#L\d+(?:-L\d+)?)$/, '');
}

function isChatOnlyStrippedImageUrl(value: string): boolean {
  if (!value || /^[#?]/.test(value)) return false;
  if (/^cindy-media:/i.test(value)) return false;
  if (localTaskImagePath(value) !== null) return true;
  if (/^(?:file|xdt-file|sandbox):/i.test(value) || /^[A-Za-z]:[\\/]/.test(value)) return true;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return false;
  return true;
}

function isFileTarget(value: string): boolean {
  if (!value || /^[#?]/.test(value)) return false;
  value = withoutLineLocator(value);
  if (/^(?:file|xdt-file|sandbox):/i.test(value) || /^[A-Za-z]:[\\/]/.test(value)) return true;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return false;
  return /[\\/]/.test(value) || /\.[a-z0-9]{1,10}(\?.*)?$/i.test(value);
}

export function replyFileLinks(text: string) {
  const escaped: Array<{ start: number; end: number; text: string }> = [];
  visit(parser.parse(text), 'text', node => {
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    const raw = text.slice(start, end);
    const normalized = raw.replace(/(\]\(|(?:^|\n)[ \t]{0,3}\[[^\]\n]+\]:[ \t]*)&lt;([^\n]*?)&gt;/g,
      (match, before, target) => isFileTarget(target) ? `${before}<${target}>` : match);
    if (normalized !== raw) escaped.push({ start, end, text: normalized });
  });
  for (const edit of escaped.sort((a, b) => b.start - a.start))
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  const tree = parser.parse(text);
  const definitions = new Map<string, Definition>();
  visit(tree, 'definition', node => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
  });
  const links: Array<{ url: string; start: number; end: number; label: string }> = [];
  const usedDefinitions = new Set<string>();
  const imageDefinitions = new Set<string>();
  visit(tree, 'imageReference', node => { imageDefinitions.add(node.identifier); });
  visit(tree, node => {
    if (node.type !== 'link' && node.type !== 'linkReference') return;
    const target = node.type === 'link' ? node : definitions.get(node.identifier);
    if (!target || !isFileTarget(target.url)) return;
    const start = node.position?.start.offset, end = node.position?.end.offset;
    const first = node.children[0]?.position?.start.offset, last = node.children.at(-1)?.position?.end.offset;
    if (start === undefined || end === undefined || first === undefined || last === undefined) return;
    links.push({ url: target.url, start, end, label: text.slice(first, last) });
    if (node.type === 'linkReference') usedDefinitions.add(node.identifier);
  });
  const edits = links.map(link => ({ start: link.start, end: link.end, text: link.label }));
  for (const identifier of usedDefinitions) {
    if (imageDefinitions.has(identifier)) continue;
    const node = definitions.get(identifier)!;
    if (node.position?.start.offset !== undefined && node.position.end.offset !== undefined)
      edits.push({ start: node.position.start.offset, end: node.position.end.offset, text: '' });
  }
  let deliveredText = text;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    deliveredText = deliveredText.slice(0, edit.start) + edit.text + deliveredText.slice(edit.end);
  const positionedLinks = links.map(link => ({ ...link, outputStart: link.start + edits
    .filter(edit => edit.end <= link.start)
    .reduce((delta, edit) => delta + edit.text.length - (edit.end - edit.start), 0) }));
  return { links: positionedLinks, text: deliveredText };
}

function localPath(url: string, workDir: string): string {
  url = withoutLineLocator(url);
  let value = url;
  try {
    if (/^sandbox:/i.test(url)) {
      const match = /^sandbox:\/*(?:([a-z]:[\\/][^\n]*)|(\/[^\n]*))$/i.exec(url);
      if (!match) throw unavailable();
      value = match[1] ?? match[2]!;
      if (/%(?:2f|5c)/i.test(value)) throw unavailable();
      const decoded = safeDecodeHrefForLookup(value);
      if (decoded === null) throw unavailable();
      value = decoded;
    } else if (/^xdt-file:/i.test(url)) {
      const parsed = new URL(url);
      if (parsed.searchParams.has('remoteHostId') || parsed.username || parsed.password) throw unavailable();
      if (parsed.searchParams.has('path')) {
        if (!['', 'local', 'open'].includes(parsed.hostname)) throw unavailable();
        value = parsed.searchParams.get('path')!;
        if (!path.isAbsolute(value) && !/^[A-Za-z]:[\\/]/.test(value)) throw unavailable();
      } else {
        try { value = fileURLToPath(url.replace(/^xdt-file:/i, 'file:')); }
        catch (error) {
          if (!(error instanceof URIError) || !/^xdt-file:\/\/\//i.test(url)) throw error;
          value = url.slice('xdt-file://'.length).split(/[?#]/, 1)[0]!;
          if (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(value)) value = value.slice(1);
        }
      }
    } else if (/^file:/i.test(url)) {
      try { value = fileURLToPath(url); }
      catch (error) {
        if (!(error instanceof URIError) || !['', 'localhost'].includes(new URL(url).hostname)) throw error;
        const literal = /^file:(?:\/\/(?:localhost)?)?(\/[^?#]*)/i.exec(url)?.[1];
        if (!literal) throw error;
        value = literal;
        if (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(value)) value = value.slice(1);
      }
    } else {
      const decoded = safeDecodeHrefForLookup(url);
      if (decoded === null) throw unavailable();
      value = decoded;
    }
  } catch { throw unavailable(); }
  if (isNetworkOrDevicePath(value) || value.includes('\0')) throw unavailable();
  if (/^[A-Za-z]:/.test(value) && process.platform !== 'win32') throw unavailable();
  return path.resolve(workDir, value);
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function withinCanonicalRoot(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

async function verifyUnavailablePath(source: string, root: string, within = isPathWithin) {
  let entry = source;
  while (within(root, entry)) {
    try {
      const stat = await fs.lstat(entry);
      if (entry === source && stat.isSymbolicLink()) throw unavailable();
    } catch (error) {
      if (!isMissingPath(error) || entry === root) throw error;
      entry = path.dirname(entry);
      continue;
    }
    if (!within(root, await fs.realpath(entry))) throw unavailable();
    return;
  }
  throw unavailable();
}

export async function readReplyFile(source: string, root: string, assertCurrent: () => void, relativeImage = false): Promise<Buffer> {
  const within = relativeImage ? withinCanonicalRoot : isPathWithin;
  assertCurrent();
  if (!within(root, source)) throw unavailable();
  const real = await fs.realpath(source);
  if (!within(root, real)) throw unavailable();
  const expected = await fs.stat(real, { bigint: true });
  const maxBytes = BigInt(relativeImage ? TASK_IMAGE_MAX_BYTES : MAX_BYTES);
  if (expected.isDirectory() || (expected.isFile() && expected.nlink === 1n && (expected.size === 0n || expected.size > maxBytes))) throw new ReplyFileUnavailable();
  if (expected.nlink !== 1n) throw unavailable();
  const handle = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat({ bigint: true });
    const checked = await fs.realpath(source);
    if (!before.isFile() || before.nlink !== 1n) throw unavailable();
    if (before.ino === 0n || expected.ino !== before.ino || expected.dev !== before.dev || checked !== real) throw unavailable();
    assertCurrent();
    if (before.size === 0n || before.size > maxBytes) throw new ReplyFileUnavailable();
    const buffer = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (after.nlink === 0n || (after.nlink === 1n && after.size === 0n)) {
      assertCurrent();
      const named = await fs.lstat(source, { bigint: true }).catch(error => {
        if (isMissingPath(error)) throw new ReplyFileUnavailable();
        throw error;
      });
      if (named.isFile() && named.nlink === 1n && named.dev === before.dev && named.ino === before.ino
        && named.size === 0n && await fs.realpath(source) === real) throw new ReplyFileUnavailable();
      throw unavailable();
    }
    if (offset !== buffer.length || after.nlink !== 1n || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw unavailable();
    assertCurrent();
    return buffer;
  } finally { await handle.close(); }
}

export interface PreparedChatReplyFiles {
  text: string;
  attachments: ChatUploadAttachment[];
  relativeImageUrls?: string[];
  allowLocalImageImport?: false;
  omittedFiles?: number;
  unavailableFiles?: number;
}

export async function prepareChatReplyFiles(text: string, sessionId: string, assertExecution: () => void,
  fallbackMessageClientId?: string | null, omitOutsideWorkingDir = false, originalWorkingDir?: string | null): Promise<PreparedChatReplyFiles> {
  const snapshot = getCurrentDbClientSnapshot();
  let markdown = text;
  if (fallbackMessageClientId) {
    if (!snapshot) throw unavailable();
    const [row] = await snapshot.client.drizzle.select({ content: messages.content }).from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, fallbackMessageClientId),
        eq(messages.role, 'assistant'), isNull(messages.rewindAt))).limit(1);
    if (getCurrentDbClientSnapshot() !== snapshot) throw new Error('OWNER_CHANGED');
    markdown = row ? visibleMessageText('assistant', row.content, { preserveWhitespace: true }) : text;
  }
  const parsed = replyFileLinks(markdown);
  const strippedLocalImages = () => [...new Set(taskImageReferences(parsed.text)
    .filter(ref => isChatOnlyStrippedImageUrl(ref.url))
    .map(ref => ref.url))];
  if (originalWorkingDir === null) {
    const strippedImages = strippedLocalImages();
    return {
      text: parsed.links.length ? parsed.text : text,
      attachments: [] as ChatUploadAttachment[],
      allowLocalImageImport: false,
      ...(strippedImages.length ? { relativeImageUrls: strippedImages } : {}),
    };
  }
  const references = originalWorkingDir !== undefined ? taskImageReferences(parsed.text).flatMap(ref => {
    const name = safeDecodeHrefForLookup(ref.url);
    if (!name || /[:?#\0]/.test(name) || /^[\\/]/.test(name) || !/\.(?:jpe?g|png)$/i.test(name)) return [];
    if (originalWorkingDir && process.platform === 'win32' && name.split(/[\\/]/).some(part =>
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(part))) throw unavailable();
    return [{ url: ref.url, outputStart: ref.start, mime: /\.png$/i.test(name) ? 'image/png' : 'image/jpeg' }];
  }) : [];
  const handledImages = references.length ? { relativeImageUrls: [...new Set(references.map(ref => ref.url))] } : {};
  const relativeImages = originalWorkingDir ? references : [];
  if (!parsed.links.length && !relativeImages.length && !hasLocalChatReplyImages(parsed.text))
    return { text, attachments: [] as ChatUploadAttachment[], ...handledImages };
  if (!snapshot) throw unavailable();
  const assertCurrent = () => {
    assertExecution();
    if (getCurrentDbClientSnapshot() !== snapshot) throw new Error('OWNER_CHANGED');
  };
  const readSession = async () => {
    const [row] = await snapshot.client.drizzle.select({ workingDir: sessions.workingDir,
      remoteHostId: sessions.remoteHostId, status: sessions.status, clearedAt: sessions.clearedAt })
      .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    assertCurrent();
    if (!row || row.status === 'deleted') throw unavailable();
    return row;
  };
  const scope = await readSession();
  if (!scope.workingDir || scope.remoteHostId) {
    if (!omitOutsideWorkingDir) throw unavailable();
    const strippedImages = strippedLocalImages();
    return {
      text: parsed.links.length ? parsed.text : text,
      attachments: [] as ChatUploadAttachment[],
      allowLocalImageImport: false,
      ...(strippedImages.length ? { relativeImageUrls: strippedImages } : {}),
      unavailableFiles: parsed.links.length + strippedImages.length,
    };
  }
  if (!parsed.links.length && !relativeImages.length) return { text, attachments: [], ...handledImages };
  if (relativeImages.length && (!originalWorkingDir || scope.workingDir !== originalWorkingDir
    || !path.isAbsolute(originalWorkingDir) || isNetworkOrDevicePath(originalWorkingDir))) throw unavailable();
  const root = await fs.realpath(scope.workingDir!);
  assertCurrent();
  const attachments: ChatUploadAttachment[] = [];
  const seen = new Map<string, ChatUploadAttachment>();
  const imageSources = new Set<string>();
  if (parsed.links.length > BOT_GROUP_ATTACHMENTS_MAX) {
    const inspected = new Set<string>();
    for (const ref of taskImageReferences(parsed.text)) {
      const local = localTaskImagePath(ref.url);
      if (!local || isNetworkOrDevicePath(local) || inspected.has(ref.url)) continue;
      inspected.add(ref.url);
      const real = await fs.realpath(local).catch(() => undefined);
      assertCurrent();
      if (real && isPathWithin(root, real)) imageSources.add(real);
    }
  }
  let fileCount = 0;
  let omittedFiles = 0;
  let unavailableFiles = 0;
  const imagesByUrl = new Map(relativeImages.map(image => [image.url, image.mime]));
  for (const link of [...relativeImages, ...parsed.links]) {
    const imageMime = imagesByUrl.get(link.url);
    const within = imageMime ? withinCanonicalRoot : isPathWithin;
    const source = localPath(link.url, imageMime ? root : scope.workingDir!);
    const lexicalRoot = path.resolve(scope.workingDir!);
    let canonicalSource: string;
    if (imageMime) {
      if (!within(root, source)) {
        if (!omitOutsideWorkingDir) throw unavailable();
        omittedFiles++;
        continue;
      }
      canonicalSource = source;
    } else if (!isPathWithin(lexicalRoot, source) && !isPathWithin(root, source)) {
      if (!isPathWithin(lexicalRoot.toLowerCase(), source.toLowerCase())
        && !isPathWithin(root.toLowerCase(), source.toLowerCase())) {
        if (!omitOutsideWorkingDir) throw unavailable();
        assertCurrent();
        omittedFiles++;
        continue;
      }
      canonicalSource = await fs.realpath(source).catch(() => { throw unavailable(); });
      assertCurrent();
      if (!isPathWithin(root, canonicalSource)) throw unavailable();
    } else canonicalSource = isPathWithin(root, source) ? source : path.resolve(root, path.relative(lexicalRoot, source));
    let identity = canonicalSource;
    let singleFile = false;
    let symbolic = false;
    let unusable = false;
    try {
      const stat = await fs.lstat(canonicalSource, { bigint: true });
      if (stat.isFile() && stat.ino !== 0n) identity = `${stat.dev}:${stat.ino}`;
      singleFile = stat.isFile() && stat.nlink === 1n && stat.ino !== 0n;
      symbolic = stat.isSymbolicLink();
      unusable = stat.isDirectory() || (singleFile && (stat.size === 0n || stat.size > BigInt(imageMime ? TASK_IMAGE_MAX_BYTES : MAX_BYTES)));
    } catch (error) {
      if (!isMissingPath(error)) throw error;
      unusable = true;
    }
    assertCurrent();
    if (omitOutsideWorkingDir && unusable) {
      await verifyUnavailablePath(canonicalSource, root, within);
      assertCurrent();
      unavailableFiles++;
      continue;
    }
    let candidate: string | undefined;
    if (singleFile || symbolic) {
      try { candidate = await fs.realpath(canonicalSource); }
      catch (error) {
        if (omitOutsideWorkingDir && singleFile && isMissingPath(error)) {
          await verifyUnavailablePath(canonicalSource, root, within);
          assertCurrent();
          unavailableFiles++;
          continue;
        }
      }
    }
    assertCurrent();
    if (imageMime && candidate && !within(root, candidate)) throw unavailable();
    if (symbolic && candidate && within(root, candidate)) {
      const target = await fs.lstat(candidate, { bigint: true }).catch(() => undefined);
      assertCurrent();
      singleFile = !!target?.isFile() && target.nlink === 1n && target.ino !== 0n;
      if (singleFile) identity = `${target!.dev}:${target!.ino}`;
    }
    const previous = seen.get(identity);
    if (previous) {
      previous.sourceOffset = Math.min(previous.sourceOffset!, link.outputStart);
      continue;
    }
    const realSource = singleFile && candidate && within(root, candidate) ? candidate : undefined;
    if (!realSource || !imageSources.has(realSource)) {
      if (fileCount >= BOT_GROUP_ATTACHMENTS_MAX) throw unavailable();
      fileCount++;
    }
    let digest: string | undefined;
    const attachment: ChatUploadAttachment = { id: canonicalSource, sourceOffset: link.outputStart, name: path.basename(source), category: imageMime ? 'image' : 'file',
      sourceUrl: link.url, omitIfUnavailable: omitOutsideWorkingDir && !symbolic && !!realSource,
      sourcePaths: realSource ? [realSource] : [],
      mimeType: imageMime ?? (path.extname(source).toLowerCase() === '.pdf' ? 'application/pdf' : 'application/octet-stream'),
      size: 0, path: null, url: null, assertCurrent,
      readBytes: async () => {
        const current = await readSession();
        if (!current.workingDir || current.remoteHostId || current.workingDir !== scope.workingDir || current.clearedAt !== scope.clearedAt
          || await fs.realpath(current.workingDir) !== root) throw unavailable();
        const bytes = await readReplyFile(canonicalSource, root, assertCurrent, !!imageMime).catch(async error => {
          if (!omitOutsideWorkingDir || symbolic || !realSource) throw error;
          if (!(error instanceof ReplyFileUnavailable) && !isMissingPath(error)) throw error;
          await verifyUnavailablePath(canonicalSource, root, within);
          assertCurrent();
          throw new ReplyFileUnavailable();
        });
        if (imageMime && sniffMediaMime(bytes) !== imageMime) throw unavailable();
        const next = createHash('sha256').update(bytes).digest('hex');
        if (digest && digest !== next) throw unavailable();
        digest = next;
        return bytes;
      } };
    attachments.push(attachment);
    seen.set(identity, attachment);
  }
  return { text: parsed.text, attachments, ...handledImages,
    ...(omittedFiles ? { omittedFiles } : {}), ...(unavailableFiles ? { unavailableFiles } : {}) };
}
