import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { splitRichAnswer } from '@cindy/maker-shared/rich-answer';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { visit } from 'unist-util-visit';
import type { Definition } from 'mdast';
import { readTurnDeliveries } from '../companion-cloud/turnImages.js';
import { messages, sessions } from '../localDb/schema.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { visibleMessageText } from '../localDb/conversationSearch.pure.js';
import { safeDecodeHrefForLookup } from '../pathResolver.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { TASK_IMAGE_MAX_BYTES } from '../cindy-media/taskImageDeliveryCore.js';
import { isPathWithin, localTaskImagePath, taskImageReferences } from '../cindy-media/taskImageMarkdown.js';
import { fileRefusedHere } from './chatServerErrors.js';
import {
  INLINE_REPLY_REF_PROTOCOL,
  isNetworkOrDevicePath,
  missingReplyFile,
  ReplyFileUnavailable,
} from './chatServerReplyAttachments.js';
import { BOT_GROUP_ATTACHMENTS_MAX } from '../../shared/botGroupChat.js';
import type { ChatUploadAttachment } from './chatServerMedia.js';
import { hasLocalChatReplyImages } from './chatServerReplyImagesCore.js';
import { disableGfmAutolinkLiterals } from '../../shared/markdownPreviewText.js';

const parser = unified().use(remarkParse).use(remarkGfm).use(disableGfmAutolinkLiterals);
const MAX_BYTES = 100 * 1024 * 1024;
const LINE_LOCATOR = /(?::\d+(?::\d+|-\d+)?|#L\d+(?:-L\d+)?)$/;
const CODE_REFERENCE_EXT = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.pyi', '.go', '.rs', '.java', '.kt', '.kts', '.swift',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.cs',
  '.rb', '.php', '.scala', '.lua', '.dart', '.vue', '.svelte', '.astro',
  '.css', '.scss', '.sass', '.less', '.sh', '.bash', '.zsh', '.fish',
  '.ps1', '.bat', '.cmd', '.sql', '.proto', '.graphql', '.gql', '.prisma',
  '.tf', '.hcl', '.gradle', '.cmake', '.ex', '.exs', '.erl', '.zig',
  '.nim', '.ml', '.mli', '.hs', '.clj', '.cljs', '.m', '.mm', '.pl', '.pm',
]);
const RELATIVE_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const unavailable = () => new ReplyFileUnavailable();

function withoutLineLocator(value: string): string {
  return value.includes('?') ? value : value.replace(LINE_LOCATOR, '');
}

function isExplicitFileScheme(value: string): boolean {
  return /^(?:xdt-file|sandbox):/i.test(value);
}

function isCodeReferenceTarget(value: string): boolean {
  if (isExplicitFileScheme(value)) return false;
  if (!value.includes('?') && LINE_LOCATOR.test(value)) return true;
  const bare = value.split(/[?#]/, 1)[0] ?? '';
  return CODE_REFERENCE_EXT.has(path.extname(bare).toLowerCase());
}

function isFileTarget(value: string): boolean {
  if (!value || /^[#?]/.test(value)) return false;
  value = withoutLineLocator(value);
  if (/^(?:file|xdt-file|sandbox):/i.test(value) || /^[A-Za-z]:[\\/]/.test(value)) return true;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return false;
  return /[\\/]/.test(value) || /\.[a-z0-9]{1,10}(\?.*)?$/i.test(value);
}

type ParsedReplyFileLink = {
  url: string;
  start: number;
  end: number;
  label: string;
  codeReference: boolean;
  outputStart: number;
  inRichComponent: boolean;
};

function parseReplyFileLinks(text: string) {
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
  const parts = splitRichAnswer(text);
  const richRanges = parts.flatMap(part => part.bodyStart !== undefined
    ? [{ start: part.bodyStart, end: part.bodyStart + part.source.length }]
    : []);
  const inRichRange = (offset: number) => richRanges.some(range => offset >= range.start && offset < range.end);
  const tree = parser.parse(text);
  const definitions = new Map<string, Definition>();
  visit(tree, 'definition', node => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
  });
  const links: Array<Omit<ParsedReplyFileLink, 'outputStart'>> = [];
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
    links.push({
      url: target.url,
      start,
      end,
      label: text.slice(first, last),
      codeReference: isCodeReferenceTarget(target.url),
      inRichComponent: inRichRange(start),
    });
    if (node.type === 'linkReference') usedDefinitions.add(node.identifier);
  });
  const definitionEdits: Array<{ start: number; end: number; text: string }> = [];
  for (const identifier of usedDefinitions) {
    if (imageDefinitions.has(identifier)) continue;
    const node = definitions.get(identifier)!;
    if (node.position?.start.offset !== undefined && node.position.end.offset !== undefined)
      definitionEdits.push({ start: node.position.start.offset, end: node.position.end.offset, text: '' });
  }
  const renderWithRefs = (refKeyByLink?: ReadonlyMap<ParsedReplyFileLink, string>): string => {
    const edits = [
      ...positionedLinks.map(link => {
        const refKey = refKeyByLink?.get(link);
        return {
          start: link.start,
          end: link.end,
          text: refKey ? `[${link.label}](${INLINE_REPLY_REF_PROTOCOL}//${refKey})` : link.label,
        };
      }),
      ...definitionEdits,
    ];
    let rendered = text;
    for (const edit of edits.sort((a, b) => b.start - a.start))
      rendered = rendered.slice(0, edit.start) + edit.text + rendered.slice(edit.end);
    return rendered;
  };
  const plainEdits = [
    ...links.map(link => ({ start: link.start, end: link.end, text: link.label })),
    ...definitionEdits,
  ];
  let deliveredText = text;
  for (const edit of plainEdits.sort((a, b) => b.start - a.start))
    deliveredText = deliveredText.slice(0, edit.start) + edit.text + deliveredText.slice(edit.end);
  const positionedLinks: ParsedReplyFileLink[] = links.map(link => ({ ...link, outputStart: link.start + plainEdits
    .filter(edit => edit.end <= link.start)
    .reduce((delta, edit) => delta + edit.text.length - (edit.end - edit.start), 0) }));
  return { links: positionedLinks, text: deliveredText, renderWithRefs };
}

export function replyFileLinks(text: string) {
  const parsed = parseReplyFileLinks(text);
  return { links: parsed.links, text: parsed.text };
}

export function resolveReplyLocalPath(url: string, workDir: string): string | null {
  url = withoutLineLocator(url);
  let value = url;
  try {
    if (/^sandbox:/i.test(url)) {
      const match = /^sandbox:\/*(?:([a-z]:[\\/][^\n]*)|(\/[^\n]*))$/i.exec(url);
      if (!match) return null;
      value = match[1] ?? match[2]!;
      if (/%(?:2f|5c)/i.test(value)) return null;
      const decoded = safeDecodeHrefForLookup(value);
      if (decoded === null) return null;
      value = decoded;
    } else if (/^xdt-file:/i.test(url)) {
      const parsed = new URL(url);
      if (parsed.searchParams.has('remoteHostId') || parsed.username || parsed.password) return null;
      if (parsed.searchParams.has('path')) {
        if (!['', 'local', 'open'].includes(parsed.hostname)) return null;
        value = parsed.searchParams.get('path')!;
        if (!path.isAbsolute(value) && !/^[A-Za-z]:[\\/]/.test(value)) return null;
      } else {
        try { value = fileURLToPath(url.replace(/^xdt-file:/i, 'file:')); }
        catch (error) {
          if (!(error instanceof URIError) || !/^xdt-file:\/\/\//i.test(url)) return null;
          value = url.slice('xdt-file://'.length).split(/[?#]/, 1)[0]!;
          if (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(value)) value = value.slice(1);
        }
      }
    } else if (/^file:/i.test(url)) {
      try { value = fileURLToPath(url); }
      catch (error) {
        if (!(error instanceof URIError) || !['', 'localhost'].includes(new URL(url).hostname)) return null;
        const literal = /^file:(?:\/\/(?:localhost)?)?(\/[^?#]*)/i.exec(url)?.[1];
        if (!literal) return null;
        value = literal;
        if (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(value)) value = value.slice(1);
      }
    } else {
      const decoded = safeDecodeHrefForLookup(url);
      if (decoded === null) return null;
      value = decoded;
    }
  } catch { return null; }
  if (isNetworkOrDevicePath(value) || value.includes('\0')) return null;
  if (/^[A-Za-z]:/.test(value) && process.platform !== 'win32') return null;
  return path.resolve(workDir, value);
}

function withinCanonicalRoot(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

export async function readReplyFile(source: string, root: string, assertCurrent: () => void, relativeImage = false): Promise<Buffer> {
  const within = relativeImage ? withinCanonicalRoot : isPathWithin;
  assertCurrent();
  if (!within(root, source)) throw unavailable();
  const refuseRead = (error: unknown): never => {
    assertCurrent();
    if (fileRefusedHere(error)) throw unavailable();
    throw error;
  };
  const real = await fs.realpath(source).catch(refuseRead);
  if (!within(root, real)) throw unavailable();
  const expected = await fs.stat(real, { bigint: true }).catch(refuseRead);
  if (expected.isDirectory() || expected.nlink !== 1n || expected.size === 0n) throw unavailable();
  const handle = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(refuseRead);
  try {
    const before = await handle.stat({ bigint: true });
    const checked = await fs.realpath(source).catch(refuseRead);
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(relativeImage ? TASK_IMAGE_MAX_BYTES : MAX_BYTES)) throw unavailable();
    if (before.ino === 0n || expected.ino !== before.ino || expected.dev !== before.dev || checked !== real) throw unavailable();
    assertCurrent();
    const buffer = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (offset !== buffer.length || after.nlink !== 1n || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw unavailable();
    assertCurrent();
    return buffer;
  } finally { await handle.close(); }
}

interface PreparedChatReplyFiles {
  text: string;
  inlineLinkedText?: string;
  attachments: ChatUploadAttachment[];
  relativeImageUrls?: string[];
  allowLocalImageImport?: false;
  omittedFiles?: number;
  unavailableFiles?: number;
}

export type ChatReplyTurnWindow =
  | { input: string; reply: string }
  | { input?: string; startedAt?: number; endAt: number; endRowid?: number | null };

export async function prepareChatReplyFiles(text: string, sessionId: string, assertExecution: () => void,
  fallbackMessageClientId?: string | null, allowUploads = true, originalWorkingDir?: string | null,
  turn?: ChatReplyTurnWindow): Promise<PreparedChatReplyFiles> {
  const snapshot = getCurrentDbClientSnapshot();
  let markdown = text;
  if (fallbackMessageClientId && snapshot) {
    const [row] = await snapshot.client.drizzle.select({ content: messages.content }).from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, fallbackMessageClientId),
        eq(messages.role, 'assistant'), isNull(messages.rewindAt))).limit(1);
    if (getCurrentDbClientSnapshot() !== snapshot) throw new Error('OWNER_CHANGED');
    markdown = row ? visibleMessageText('assistant', row.content, { preserveWhitespace: true }) : text;
  }
  const parsed = parseReplyFileLinks(markdown);
  const attachmentLinks = parsed.links.filter(link => !link.codeReference);
  let invalidRelativeImages = 0;
  const references = originalWorkingDir !== undefined ? taskImageReferences(parsed.text).flatMap<{
    url: string;
    outputStart: number;
    mime: string;
    invalid: boolean;
  }>(ref => {
    const name = safeDecodeHrefForLookup(ref.url);
    if (!name || /[:?#\0]/.test(name) || /^[\\/]/.test(name)) return [];
    const mime = RELATIVE_IMAGE_MIME[path.extname(name).toLowerCase()];
    if (!mime) return [];
    if (originalWorkingDir && process.platform === 'win32' && name.split(/[\\/]/).some(part =>
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(part))) {
      invalidRelativeImages++;
      return [{ url: ref.url, outputStart: ref.start, mime, invalid: true }];
    }
    return [{ url: ref.url, outputStart: ref.start, mime, invalid: false }];
  }) : [];
  const handledImages = references.length ? { relativeImageUrls: [...new Set(references.map(ref => ref.url))] } : {};
  const relativeImages = allowUploads && originalWorkingDir ? references.filter(ref => !ref.invalid) : [];
  if (!allowUploads) {
    assertExecution();
    return { text: parsed.links.length ? parsed.text : text, attachments: [] as ChatUploadAttachment[], ...handledImages };
  }
  const delivered: { url: string; outputStart: number }[] = [];
  if (turn && snapshot && originalWorkingDir) {
    const db = snapshot.client.drizzle;
    const anchor = async (role: 'user' | 'assistant', id: string) => {
      const [row] = await db.select({ at: messages.createdAt, rowid: sql<number>`rowid` }).from(messages).where(and(
        eq(messages.sessionId, sessionId), eq(messages.clientId, id), eq(messages.role, role), isNull(messages.rewindAt),
      )).limit(1);
      assertExecution();
      if (getCurrentDbClientSnapshot() !== snapshot) throw new Error('OWNER_CHANGED');
      return row;
    };
    const startRow = turn.input ? await anchor('user', turn.input) : undefined;
    if ('reply' in turn) {
      const endRow = await anchor('assistant', turn.reply);
      if (startRow && endRow && startRow.at < endRow.at) {
        const urls = await readTurnDeliveries(db, sessionId, startRow.at, endRow.at);
        delivered.push(...urls.map((url, index) => ({ url, outputStart: index - urls.length })));
      }
    } else {
      const windowStart = startRow?.at ?? (turn.startedAt !== undefined ? turn.startedAt - 1 : undefined);
      if (windowStart !== undefined && windowStart <= turn.endAt) {
        const bounds = startRow || turn.endRowid !== undefined
          ? {
              ...(startRow ? { startRowid: startRow.rowid } : {}),
              ...(turn.endRowid !== undefined ? { endRowid: turn.endRowid } : {}),
            }
          : undefined;
        const urls = await readTurnDeliveries(
          db,
          sessionId,
          windowStart,
          turn.endAt,
          bounds,
        );
        delivered.push(...urls.map((url, index) => ({ url, outputStart: index - urls.length })));
      }
    }
  }
  const localImages = hasLocalChatReplyImages(parsed.text);
  if (!delivered.length && !attachmentLinks.length && !relativeImages.length && !localImages) {
    return {
      text: parsed.links.length ? parsed.text : text,
      attachments: [] as ChatUploadAttachment[],
      ...handledImages,
      ...(invalidRelativeImages ? { unavailableFiles: invalidRelativeImages } : {}),
    };
  }
  const assertCurrent = () => {
    assertExecution();
    if (getCurrentDbClientSnapshot() !== snapshot) throw new Error('OWNER_CHANGED');
  };
  assertCurrent();
  if (!snapshot) {
    return {
      text: parsed.text,
      attachments: [] as ChatUploadAttachment[],
      ...handledImages,
      allowLocalImageImport: false,
      unavailableFiles: delivered.length + attachmentLinks.length + relativeImages.length + invalidRelativeImages,
    };
  }
  const readSession = async () => {
    const [row] = await snapshot.client.drizzle.select({ workingDir: sessions.workingDir,
      remoteHostId: sessions.remoteHostId, status: sessions.status, clearedAt: sessions.clearedAt })
      .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    assertCurrent();
    if (!row?.workingDir || row.remoteHostId || row.status === 'deleted') return null;
    return row;
  };
  const scope = await readSession();
  const root = scope?.workingDir ? await fs.realpath(scope.workingDir).catch(missingReplyFile) : null;
  assertCurrent();
  if (!scope || !root || (delivered.length && scope.workingDir !== originalWorkingDir)) {
    return {
      text: parsed.text,
      attachments: [] as ChatUploadAttachment[],
      ...handledImages,
      allowLocalImageImport: false,
      unavailableFiles: delivered.length + attachmentLinks.length + relativeImages.length + invalidRelativeImages,
    };
  }
  let unavailableFiles = invalidRelativeImages;
  const relativeScopeValid = !relativeImages.length || (Boolean(originalWorkingDir)
    && scope.workingDir === originalWorkingDir
    && path.isAbsolute(originalWorkingDir!)
    && !isNetworkOrDevicePath(originalWorkingDir!));
  const activeRelativeImages = relativeScopeValid ? relativeImages : [];
  if (!relativeScopeValid) unavailableFiles += relativeImages.length;

  const attachments: ChatUploadAttachment[] = [];
  const seen = new Map<string, ChatUploadAttachment>();
  const refKeyByLink = new Map<ParsedReplyFileLink, string>();
  const attachmentLinkSet = new Set<ParsedReplyFileLink>(attachmentLinks);
  const attachInlineRef = (candidate: ParsedReplyFileLink, target: ChatUploadAttachment) => {
    if (candidate.inRichComponent || !candidate.label.trim() || /[\r\n]/.test(candidate.label)) return;
    let refKey = target.inlineRefKeys?.[0];
    if (!refKey) {
      refKey = randomUUID();
      target.inlineRefKeys = [refKey];
    }
    refKeyByLink.set(candidate, refKey);
  };
  const imageSources = new Set<string>();
  if (attachmentLinks.length > BOT_GROUP_ATTACHMENTS_MAX) {
    const inspected = new Set<string>();
    for (const ref of taskImageReferences(parsed.text)) {
      const local = localTaskImagePath(ref.url);
      if (!local || isNetworkOrDevicePath(local) || inspected.has(ref.url)) continue;
      inspected.add(ref.url);
      const real = await fs.realpath(local).catch(missingReplyFile);
      assertCurrent();
      if (real && isPathWithin(root, real)) imageSources.add(real);
    }
  }
  let fileCount = 0;
  let omittedFiles = 0;
  const imagesByUrl = new Map(activeRelativeImages.map(image => [image.url, image.mime]));
  const lexicalRoot = path.resolve(scope.workingDir!);
  for (const link of [...delivered, ...activeRelativeImages, ...attachmentLinks]) {
    const imageMime = imagesByUrl.get(link.url);
    const within = imageMime ? withinCanonicalRoot : isPathWithin;
    const source = resolveReplyLocalPath(link.url, imageMime ? root : scope.workingDir!);
    if (!source) {
      unavailableFiles++;
      continue;
    }
    let canonicalSource: string;
    if (imageMime) {
      if (!within(root, source)) {
        omittedFiles++;
        continue;
      }
      canonicalSource = source;
    } else if (!isPathWithin(lexicalRoot, source) && !isPathWithin(root, source)) {
      if (!isPathWithin(lexicalRoot.toLowerCase(), source.toLowerCase())
        && !isPathWithin(root.toLowerCase(), source.toLowerCase())) {
        assertCurrent();
        omittedFiles++;
        continue;
      }
      const resolved = await fs.realpath(source).catch(missingReplyFile);
      assertCurrent();
      if (!resolved || !isPathWithin(root, resolved)) {
        omittedFiles++;
        continue;
      }
      canonicalSource = resolved;
    } else canonicalSource = isPathWithin(root, source) ? source : path.resolve(root, path.relative(lexicalRoot, source));

    let identity = canonicalSource;
    let realSource: string | undefined;
    try {
      const stat = await fs.lstat(canonicalSource, { bigint: true });
      assertCurrent();
      if (stat.isSymbolicLink()) {
        const candidate = await fs.realpath(canonicalSource);
        assertCurrent();
        if (!within(root, candidate)) {
          omittedFiles++;
          continue;
        }
        const target = await fs.lstat(candidate, { bigint: true });
        assertCurrent();
        if (!target.isFile() || target.nlink !== 1n || target.ino === 0n || target.size === 0n) {
          unavailableFiles++;
          continue;
        }
        identity = `${target.dev}:${target.ino}`;
        realSource = candidate;
      } else {
        if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n || stat.size === 0n) {
          unavailableFiles++;
          continue;
        }
        const candidate = await fs.realpath(canonicalSource);
        assertCurrent();
        if (!within(root, candidate)) {
          omittedFiles++;
          continue;
        }
        identity = `${stat.dev}:${stat.ino}`;
        realSource = candidate;
      }
    } catch (error) {
      assertCurrent();
      if (fileRefusedHere(error)) {
        unavailableFiles++;
        continue;
      }
      throw error;
    }

    const inlineLink = attachmentLinkSet.has(link as ParsedReplyFileLink) ? link as ParsedReplyFileLink : undefined;
    const previous = seen.get(identity);
    if (previous) {
      previous.sourceOffset = Math.min(previous.sourceOffset!, link.outputStart);
      if (inlineLink) attachInlineRef(inlineLink, previous);
      continue;
    }
    if (!realSource || !imageSources.has(realSource)) {
      if (fileCount >= BOT_GROUP_ATTACHMENTS_MAX) {
        unavailableFiles++;
        continue;
      }
      fileCount++;
    }
    let digest: string | undefined;
    const attachment: ChatUploadAttachment = { id: canonicalSource, sourceOffset: link.outputStart, name: path.basename(source), category: imageMime ? 'image' : 'file',
      sourceUrl: link.url, omitIfUnavailable: true,
      sourcePaths: realSource ? [realSource] : [],
      mimeType: imageMime ?? (path.extname(source).toLowerCase() === '.pdf' ? 'application/pdf' : 'application/octet-stream'),
      size: 0, path: null, url: null, assertCurrent,
      readBytes: async () => {
        const current = await readSession();
        const currentRoot = current?.workingDir ? await fs.realpath(current.workingDir).catch(missingReplyFile) : null;
        assertCurrent();
        if (!current || current.workingDir !== scope.workingDir || current.clearedAt !== scope.clearedAt || currentRoot !== root) throw unavailable();
        const bytes = await readReplyFile(canonicalSource, root, assertCurrent, !!imageMime);
        if (imageMime && sniffMediaMime(bytes) !== imageMime) throw unavailable();
        const next = createHash('sha256').update(bytes).digest('hex');
        if (digest && digest !== next) throw unavailable();
        digest = next;
        return bytes;
      } };
    if (inlineLink) attachInlineRef(inlineLink, attachment);
    attachments.push(attachment);
    seen.set(identity, attachment);
  }
  const inlineLinkedText = refKeyByLink.size > 0 ? parsed.renderWithRefs(refKeyByLink) : undefined;
  return { text: parsed.text, ...(inlineLinkedText ? { inlineLinkedText } : {}), attachments, ...handledImages,
    ...(omittedFiles ? { omittedFiles } : {}), ...(unavailableFiles ? { unavailableFiles } : {}) };
}
