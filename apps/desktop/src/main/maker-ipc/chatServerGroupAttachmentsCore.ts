import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, asc, desc, eq, gt, gte, isNull, like, lt, lte, or, sql } from 'drizzle-orm';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { CONTINUE_AFTER_ERROR_PROMPT, isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';
import { BOT_GROUP_ATTACHMENTS_MAX } from '../../shared/botGroupChat.js';
import { isSerializedUserContentEnvelope } from '../../shared/messageContentShape.js';
import type { createBlobStore } from '../cindy-media/blobStore.js';
import { sessionCanRead } from '../cindy-media/ledger.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { isPathWithin } from '../cindy-media/taskImageMarkdown.js';
import { toolResultImageUrls } from '../companion-cloud/replyArtifacts.js';
import { getCurrentDbClientSnapshot, type getDbClient } from '../localDb/client/current.js';
import type { GroupToolOutcome } from '@cindy/mcps';
import type { GroupChatToolCallbackDeps } from '../mcp-integrations/groupChatToolCallbacks.js';
import { botSessionLinks, messages, orcaTeams, orcaWorkers, sessions } from '../localDb/schema.js';
import { fileRefusedHere } from './chatServerErrors.js';
import { CHAT_MEDIA_MAX_BYTES, type ChatUploadAttachment } from './chatServerMediaCore.js';
import {
  isNetworkOrDevicePath,
  mergeChatReplyAttachments,
  missingReplyFile,
  ReplyFileUnavailable,
} from './chatServerReplyAttachments.js';
import {
  prepareChatReplyFiles,
  readReplyFile,
  resolveReplyLocalPath,
} from './chatServerReplyFiles.js';
import type { prepareChatReplyImages } from './chatServerReplyImages.js';
import type { AttachmentSummary } from './teammateAttachmentRefs.js';

const HEADER_SNIFF_BYTES = 4096;
const MANAGED_MEDIA_URL_RE = /^(?:cindy-media|xdt-image):\/\//i;
const UNKNOWN_URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const SUPPORTED_LOCAL_SCHEME_RE = /^(?:file|xdt-file|sandbox):/i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const USER_ATTACHMENT_SCAN_PAGE_SIZE = 50;
const CASE_INSENSITIVE_PATHS = process.platform === 'darwin' || process.platform === 'win32';
const UNSAFE_DISPLAY_NAME_RE = /[\\/\u0000-\u001f\u007f]/;
const rowidColumn = sql<number>`rowid`;

export class GroupAttachmentError extends Error {
  constructor(
    readonly errorCode: string,
    message: string,
  ) {
    super(message);
  }
}

export interface GroupAttachmentResolverDeps {
  blobStore: Pick<ReturnType<typeof createBlobStore>, 'parseBlobUrl' | 'readFile' | 'resolveSafe'>;
  db?: () => { drizzle: ReturnType<typeof getDbClient>['drizzle'] } | null | undefined;
}

export interface PreparedExplicitGroupAttachments {
  attachments: ChatUploadAttachment[];
  summary: {
    files: Array<{ name: string; size: number }>;
    totalBytes: number;
  };
}

export interface ScheduledGroupTurnContext {
  sessionId: string;
  workingDir?: string | null;
  inputClientId?: string;
  turnStartedAt?: number;
  turnEndedAt?: number;
}

export interface PreparedScheduledGroupReply {
  text: string;
  attachments: ChatUploadAttachment[];
  omittedFiles: number;
  unavailableFiles: number;
  unavailableMedia: boolean;
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function isExcludedToolResultRow(metaRaw: string | null): boolean {
  const meta = parseJsonRecord(metaRaw);
  if (!meta) return false;
  return Boolean(
    meta.parentToolUseId
    || meta.parent_tool_use_id
    || meta.failedSamplingAttempt
    || meta.botPrivateReply
    || (typeof meta.parentUuid === 'string' && isSubagentParentToolUseId(meta.parentUuid)),
  );
}

interface SessionUserAttachmentRecord {
  messageId: string;
  recordedPath: string;
  displayName: string;
}

interface ExpectedLocalFileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

function sameLocalPath(left: string, right: string): boolean {
  return CASE_INSENSITIVE_PATHS ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isExcludedUserAttachmentRow(metaRaw: string | null): boolean {
  if (!metaRaw) return false;
  const meta = parseJsonRecord(metaRaw);
  if (!meta) return true;
  if (
    meta.parentToolUseId
    || meta.parent_tool_use_id
    || meta.botPrivateReply
    || meta.channelGuestInput === true
    || meta.feishuGuestScope
    || meta.peerInbox
    || meta.silentInput === true
    || meta.sharedTaskAuthor
    || meta.sourcePlugin
    || meta.botTaskCoordination
    || meta.botTaskCoordinationInput
    || (typeof meta.parentUuid === 'string' && isSubagentParentToolUseId(meta.parentUuid))
  ) {
    return true;
  }
  if (meta.origin !== undefined && meta.origin !== null) {
    const origin = typeof meta.origin === 'object' && !Array.isArray(meta.origin)
      ? meta.origin as Record<string, unknown>
      : null;
    if (!origin || (origin.kind !== 'desktop' && origin.kind !== 'user')) {
      return true;
    }
  }
  return false;
}

function resolveUserAttachmentDisplayName(entry: Record<string, unknown>, fallbackPath: string): string {
  for (const candidate of [entry.originalName, entry.name]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (trimmed && trimmed !== '.' && trimmed !== '..' && !UNSAFE_DISPLAY_NAME_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return path.basename(fallbackPath);
}

function hasDotPathSegment(filePath: string): boolean {
  const segments = process.platform === 'win32' ? filePath.split(/[\\/]/) : filePath.split('/');
  return segments.some(segment => segment === '.' || segment === '..');
}

function hasTrailingPathSeparator(filePath: string): boolean {
  return filePath.endsWith('/') || (process.platform === 'win32' && filePath.endsWith('\\'));
}

function extractUserMessageFileRecords(contentRaw: string, messageId: string): SessionUserAttachmentRecord[] {
  const parsed = parseJsonRecord(contentRaw);
  if (!parsed || !isSerializedUserContentEnvelope(parsed) || !Array.isArray(parsed.files)) {
    return [];
  }
  const records: SessionUserAttachmentRecord[] = [];
  for (const entry of parsed.files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const rawPath = typeof record.path === 'string' ? record.path : '';
    if (
      !rawPath
      || !rawPath.trim()
      || rawPath.length > 4096
      || rawPath.includes('\0')
      || isNetworkOrDevicePath(rawPath)
      || !path.isAbsolute(rawPath)
      || hasDotPathSegment(rawPath)
      || hasTrailingPathSeparator(rawPath)
      || (process.platform === 'win32' && !WINDOWS_DRIVE_RE.test(rawPath))
    ) {
      continue;
    }
    const recordedPath = path.resolve(rawPath);
    records.push({
      messageId,
      recordedPath,
      displayName: resolveUserAttachmentDisplayName(record, recordedPath),
    });
  }
  return records;
}

function resolveLiteralBareLocalPath(raw: string, workingDir: string | null): string | null {
  if (SUPPORTED_LOCAL_SCHEME_RE.test(raw)) return null;
  if (isNetworkOrDevicePath(raw) || raw.includes('\0')) return null;
  if (WINDOWS_DRIVE_RE.test(raw) && process.platform !== 'win32') return null;
  if (workingDir) return path.resolve(workingDir, raw);
  if (!path.isAbsolute(raw)) return null;
  if (process.platform === 'win32' && !WINDOWS_DRIVE_RE.test(raw)) return null;
  return path.resolve(raw);
}

function resolveAbsoluteLocalPathWithoutWorkDir(raw: string): string | null {
  const probeA = process.platform === 'win32' ? 'C:\\__cindy_abs_probe_a__' : '/__cindy_abs_probe_a__';
  const probeB = process.platform === 'win32' ? 'D:\\__cindy_abs_probe_b__' : '/__cindy_abs_probe_b__';
  const first = resolveReplyLocalPath(raw, probeA);
  const second = resolveReplyLocalPath(raw, probeB);
  if (!first || first !== second) return null;
  return first;
}

async function sniffLocalFileHeader(
  canonicalSource: string,
  realSource: string,
  expectedDev: bigint,
  expectedIno: bigint,
): Promise<{ head: Buffer; stat: ExpectedLocalFileIdentity }> {
  const handle = await fs.open(
    realSource,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat({ bigint: true });
    const checked = await fs.realpath(canonicalSource);
    if (
      !stat.isFile()
      || stat.nlink !== 1n
      || stat.ino === 0n
      || stat.dev !== expectedDev
      || stat.ino !== expectedIno
      || checked !== realSource
    ) {
      throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', '附件文件在读取时发生变化或不可访问。');
    }
    const toRead = Math.min(HEADER_SNIFF_BYTES, Number(stat.size));
    const buffer = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buffer, offset, toRead - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (
      after.nlink !== 1n
      || after.size !== stat.size
      || after.mtimeNs !== stat.mtimeNs
      || after.ctimeNs !== stat.ctimeNs
    ) {
      throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', '附件文件在读取时发生变化或不可访问。');
    }
    return {
      head: offset === toRead ? buffer : buffer.subarray(0, offset),
      stat: {
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeNs: stat.mtimeNs,
        ctimeNs: stat.ctimeNs,
      },
    };
  } finally {
    await handle.close();
  }
}

async function readSessionUserAttachmentFile(
  canonicalSource: string,
  realSource: string,
  expected: ExpectedLocalFileIdentity,
  expectedHead: Buffer,
  assertCurrent: () => void,
): Promise<Buffer> {
  assertCurrent();
  const refuseRead = (error: unknown): never => {
    assertCurrent();
    if (fileRefusedHere(error)) throw new ReplyFileUnavailable();
    throw error;
  };
  const linkStat = await fs.lstat(canonicalSource, { bigint: true }).catch(refuseRead);
  assertCurrent();
  if (linkStat.isSymbolicLink() || !linkStat.isFile() || linkStat.nlink !== 1n || linkStat.ino === 0n) {
    throw new ReplyFileUnavailable();
  }
  const resolved = await fs.realpath(canonicalSource).catch(refuseRead);
  assertCurrent();
  if (resolved !== realSource) throw new ReplyFileUnavailable();
  const handle = await fs.open(
    realSource,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch(refuseRead);
  try {
    const before = await handle.stat({ bigint: true });
    const checked = await fs.realpath(canonicalSource).catch(refuseRead);
    if (
      !before.isFile()
      || before.nlink !== 1n
      || before.size <= 0n
      || before.size > BigInt(CHAT_MEDIA_MAX_BYTES)
      || before.ino === 0n
      || before.dev !== expected.dev
      || before.ino !== expected.ino
      || before.size !== expected.size
      || before.mtimeNs !== expected.mtimeNs
      || before.ctimeNs !== expected.ctimeNs
      || checked !== realSource
    ) {
      throw new ReplyFileUnavailable();
    }
    assertCurrent();
    const buffer = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    const checkedAfter = await fs.realpath(canonicalSource).catch(refuseRead);
    if (
      offset !== buffer.length
      || after.nlink !== 1n
      || after.size !== before.size
      || after.mtimeNs !== before.mtimeNs
      || after.ctimeNs !== before.ctimeNs
      || checkedAfter !== realSource
    ) {
      throw new ReplyFileUnavailable();
    }
    if (expectedHead.length > 0 && !buffer.subarray(0, expectedHead.length).equals(expectedHead)) {
      throw new ReplyFileUnavailable();
    }
    assertCurrent();
    return buffer;
  } finally {
    await handle.close();
  }
}

function resolveMimeAndCategory(fileName: string, head: Buffer): { mimeType: string; category: 'image' | 'file' } {
  const sniffed = sniffMediaMime(head);
  if (sniffed?.startsWith('image/')) {
    return { mimeType: sniffed, category: 'image' };
  }
  const ext = path.extname(fileName).toLowerCase();
  if (sniffed === 'video/mp4' && ext === '.mp4') {
    return { mimeType: 'video/mp4', category: 'file' };
  }
  if (ext === '.pdf') {
    return { mimeType: 'application/pdf', category: 'file' };
  }
  return { mimeType: 'application/octet-stream', category: 'file' };
}

export async function prepareExplicitGroupAttachments(
  input: {
    sessionId: string;
    attachments: readonly string[];
    assertCurrent?: () => void | Promise<void>;
  },
  deps: GroupAttachmentResolverDeps,
): Promise<PreparedExplicitGroupAttachments> {
  if (!input.sessionId) {
    throw new GroupAttachmentError('PERMISSION_DENIED', '无法识别调用方任务身份，不能读取附件。');
  }
  if (!input.attachments.length || input.attachments.length > BOT_GROUP_ATTACHMENTS_MAX) {
    throw new GroupAttachmentError(
      'INVALID_ATTACHMENT',
      `附件数量必须在 1 到 ${BOT_GROUP_ATTACHMENTS_MAX} 之间。`,
    );
  }
  const initialSnapshot = deps.db ? null : getCurrentDbClientSnapshot();
  const initialDb = deps.db ? deps.db() : initialSnapshot?.client;
  if (!initialDb) {
    throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', '当前无法访问本地会话数据。');
  }
  const checkCurrent = async () => {
    await input.assertCurrent?.();
    if (deps.db) {
      if (deps.db() !== initialDb) throw new Error('OWNER_CHANGED');
    } else if (getCurrentDbClientSnapshot() !== initialSnapshot) {
      throw new Error('OWNER_CHANGED');
    }
  };
  const checkCurrentSync = () => {
    if (deps.db) {
      if (deps.db() !== initialDb) throw new Error('OWNER_CHANGED');
    } else if (getCurrentDbClientSnapshot() !== initialSnapshot) {
      throw new Error('OWNER_CHANGED');
    }
  };
  await checkCurrent();

  const readSession = async () => {
    const [row] = await initialDb.drizzle
      .select({
        workingDir: sessions.workingDir,
        remoteHostId: sessions.remoteHostId,
        status: sessions.status,
        clearedAt: sessions.clearedAt,
      })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .limit(1);
    await checkCurrent();
    if (!row || row.status === 'deleted') return null;
    return row;
  };

  const scope = await readSession();
  if (!scope) {
    throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', '当前任务不可用，无法读取附件。');
  }
  const root = scope.workingDir && !scope.remoteHostId
    ? await fs.realpath(scope.workingDir).catch(missingReplyFile)
    : null;
  await checkCurrent();
  const lexicalRoot = scope.workingDir ? path.resolve(scope.workingDir) : null;

  const attachments: ChatUploadAttachment[] = [];
  const summaryFiles: Array<{ name: string; size: number }> = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  const scannedUserAttachments: SessionUserAttachmentRecord[] = [];
  const seenScannedPaths = new Set<string>();
  let userAttachmentScanExhausted = false;
  let userAttachmentCursorAt = 0;
  let userAttachmentCursorRowid = 0;
  let userAttachmentHasCursor = false;
  const parentRealCache = new Map<string, string | null>();

  const getParentReal = async (dirPath: string): Promise<string | null> => {
    if (parentRealCache.has(dirPath)) return parentRealCache.get(dirPath) ?? null;
    const resolved = await fs.realpath(dirPath).catch(missingReplyFile);
    await checkCurrent();
    parentRealCache.set(dirPath, resolved);
    return resolved;
  };

  const queryUserAttachmentRows = async (
    clearedAt: number | null,
    cursor: { at: number; rowid: number } | null,
  ) => {
    const conditions = [
      eq(messages.sessionId, input.sessionId),
      eq(messages.role, 'user'),
      isNull(messages.rewindAt),
      like(messages.content, '%"files"%'),
      like(messages.content, '%"path"%'),
    ];
    if (typeof clearedAt === 'number' && Number.isFinite(clearedAt)) {
      conditions.push(gt(messages.createdAt, clearedAt));
    }
    if (cursor) {
      conditions.push(and(
        lte(messages.createdAt, cursor.at),
        or(
          lt(messages.createdAt, cursor.at),
          and(eq(messages.createdAt, cursor.at), lt(rowidColumn, cursor.rowid)),
        ),
      )!);
    }
    const rows = await initialDb.drizzle
      .select({
        id: messages.id,
        content: messages.content,
        meta: messages.agentMeta,
        at: messages.createdAt,
        rowid: rowidColumn,
      })
      .from(messages)
      .where(and(...conditions))
      .orderBy(desc(messages.createdAt), desc(rowidColumn))
      .limit(USER_ATTACHMENT_SCAN_PAGE_SIZE);
    await checkCurrent();
    return rows;
  };

  const loadNextUserAttachmentPage = async (): Promise<SessionUserAttachmentRecord[]> => {
    if (userAttachmentScanExhausted) return [];
    const rows = await queryUserAttachmentRows(
      scope.clearedAt,
      userAttachmentHasCursor ? { at: userAttachmentCursorAt, rowid: userAttachmentCursorRowid } : null,
    );
    const added: SessionUserAttachmentRecord[] = [];
    for (const row of rows) {
      if (isExcludedUserAttachmentRow(row.meta)) continue;
      for (const item of extractUserMessageFileRecords(row.content, row.id)) {
        if (!seenScannedPaths.has(item.recordedPath)) {
          seenScannedPaths.add(item.recordedPath);
          scannedUserAttachments.push(item);
          added.push(item);
        }
      }
    }
    if (rows.length < USER_ATTACHMENT_SCAN_PAGE_SIZE) {
      userAttachmentScanExhausted = true;
    } else {
      const tail = rows[rows.length - 1]!;
      userAttachmentCursorAt = tail.at;
      userAttachmentCursorRowid = tail.rowid;
      userAttachmentHasCursor = true;
    }
    return added;
  };

  const isSessionUserAttachmentStillActive = async (
    clearedAt: number | null,
    messageId: string,
    recordedPath: string,
  ): Promise<boolean> => {
    const fastConditions = [
      eq(messages.id, messageId),
      eq(messages.sessionId, input.sessionId),
      eq(messages.role, 'user'),
      isNull(messages.rewindAt),
    ];
    if (typeof clearedAt === 'number' && Number.isFinite(clearedAt)) {
      fastConditions.push(gt(messages.createdAt, clearedAt));
    }
    const [direct] = await initialDb.drizzle
      .select({ content: messages.content, meta: messages.agentMeta })
      .from(messages)
      .where(and(...fastConditions))
      .limit(1);
    await checkCurrent();
    if (
      direct
      && !isExcludedUserAttachmentRow(direct.meta)
      && extractUserMessageFileRecords(direct.content, messageId).some(item => item.recordedPath === recordedPath)
    ) {
      return true;
    }

    let cursor: { at: number; rowid: number } | null = null;
    while (true) {
      const rows = await queryUserAttachmentRows(clearedAt, cursor);
      for (const row of rows) {
        if (isExcludedUserAttachmentRow(row.meta)) continue;
        if (extractUserMessageFileRecords(row.content, row.id).some(item => item.recordedPath === recordedPath)) {
          return true;
        }
      }
      if (rows.length < USER_ATTACHMENT_SCAN_PAGE_SIZE) return false;
      const tail = rows[rows.length - 1]!;
      cursor = { at: tail.at, rowid: tail.rowid };
    }
  };

  const matchInUserAttachmentRecords = async (
    records: readonly SessionUserAttachmentRecord[],
    source: string,
  ): Promise<{ record: SessionUserAttachmentRecord; recordedParentReal: string | null } | null> => {
    if (!records.length) return null;
    const normalizedSource = path.resolve(source);

    for (const record of records) {
      if (record.recordedPath === normalizedSource) {
        const recordedParentReal = await getParentReal(path.dirname(record.recordedPath));
        return { record, recordedParentReal };
      }
    }

    const sourceBase = path.basename(normalizedSource);
    const sourceDir = path.dirname(normalizedSource);
    let sourceParentReal: string | null | undefined;
    for (const record of records) {
      const recordedBase = path.basename(record.recordedPath);
      if (!sameLocalPath(recordedBase, sourceBase)) continue;
      const recordedParentReal = await getParentReal(path.dirname(record.recordedPath));
      if (!recordedParentReal) continue;
      if (path.join(recordedParentReal, recordedBase) === normalizedSource) {
        return { record, recordedParentReal };
      }
      if (sourceParentReal === undefined) {
        sourceParentReal = await getParentReal(sourceDir);
      }
      if (!sourceParentReal || sourceParentReal !== recordedParentReal) continue;
      if (recordedBase === sourceBase) {
        return { record, recordedParentReal };
      }
      if (CASE_INSENSITIVE_PATHS) {
        const sourceCandidate = path.join(recordedParentReal, sourceBase);
        const recordedCandidate = path.join(recordedParentReal, recordedBase);
        const sourceLinkStat = await fs.lstat(sourceCandidate, { bigint: true }).catch(missingReplyFile);
        const recordedLinkStat = await fs.lstat(recordedCandidate, { bigint: true }).catch(missingReplyFile);
        await checkCurrent();
        if (
          !sourceLinkStat
          || !recordedLinkStat
          || sourceLinkStat.isSymbolicLink()
          || recordedLinkStat.isSymbolicLink()
        ) {
          continue;
        }
        const sourceReal = await fs.realpath(sourceCandidate).catch(missingReplyFile);
        const recordedReal = await fs.realpath(recordedCandidate).catch(missingReplyFile);
        await checkCurrent();
        if (sourceReal && recordedReal && sourceReal === recordedReal) {
          return { record, recordedParentReal };
        }
      }
    }
    return null;
  };

  const matchSessionUserAttachment = async (
    candidates: readonly string[],
  ): Promise<{ record: SessionUserAttachmentRecord; recordedParentReal: string | null } | null> => {
    for (const candidate of candidates) {
      const cachedHit = await matchInUserAttachmentRecords(scannedUserAttachments, candidate);
      if (cachedHit) return cachedHit;
      while (!userAttachmentScanExhausted) {
        const added = await loadNextUserAttachmentPage();
        if (!added.length) continue;
        const pageHit = await matchInUserAttachmentRecords(added, candidate);
        if (pageHit) return pageHit;
      }
    }
    return null;
  };

  for (const rawEntry of input.attachments) {
    await checkCurrent();
    const rawString = typeof rawEntry === 'string' ? rawEntry : '';
    const raw = rawString.trim();
    if (!raw || rawString.length > 4096) {
      throw new GroupAttachmentError('INVALID_ATTACHMENT', '附件路径或媒体地址无效。');
    }

    if (MANAGED_MEDIA_URL_RE.test(raw)) {
      const blob = deps.blobStore.parseBlobUrl(raw);
      if (!blob) {
        throw new GroupAttachmentError('INVALID_ATTACHMENT', '受管媒体地址格式无效。');
      }
      const readable = await sessionCanRead(blob.hash, input.sessionId, initialDb.drizzle);
      await checkCurrent();
      if (!readable) {
        throw new GroupAttachmentError('PERMISSION_DENIED', '当前会话无权读取指定的媒体附件。');
      }
      const resolved = deps.blobStore.resolveSafe(raw);
      const stat = await fs.stat(resolved.absPath, { bigint: true }).catch(missingReplyFile);
      await checkCurrent();
      if (!stat?.isFile() || stat.size <= 0n) {
        throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', '指定的媒体附件不存在或不可读。');
      }
      if (stat.size > BigInt(CHAT_MEDIA_MAX_BYTES)) {
        throw new GroupAttachmentError('ATTACHMENT_TOO_LARGE', '单个附件不能超过 100 MB。');
      }
      const identity = `blob:${blob.hash}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const name = path.basename(resolved.absPath);
      const size = Number(stat.size);
      const category = resolved.mimeType.startsWith('image/') ? 'image' : 'file';
      attachments.push({
        id: raw,
        name,
        category,
        mimeType: resolved.mimeType,
        size,
        url: raw,
        path: null,
        assertCurrent: checkCurrentSync,
        readBytes: async () => {
          await checkCurrent();
          const stillReadable = await sessionCanRead(blob.hash, input.sessionId, initialDb.drizzle);
          await checkCurrent();
          if (!stillReadable) throw new ReplyFileUnavailable();
          const { buffer } = await deps.blobStore.readFile(raw).catch(error => {
            checkCurrentSync();
            if (fileRefusedHere(error)) throw new ReplyFileUnavailable();
            throw error;
          });
          await checkCurrent();
          if (!buffer.length || buffer.length > CHAT_MEDIA_MAX_BYTES) throw new ReplyFileUnavailable();
          if (createHash('sha256').update(buffer).digest('hex') !== blob.hash) {
            throw new ReplyFileUnavailable();
          }
          return buffer;
        },
      });
      summaryFiles.push({ name, size });
      totalBytes += size;
      continue;
    }

    if (
      !SUPPORTED_LOCAL_SCHEME_RE.test(raw)
      && !WINDOWS_DRIVE_RE.test(raw)
      && UNKNOWN_URI_SCHEME_RE.test(raw)
    ) {
      throw new GroupAttachmentError('INVALID_ATTACHMENT', '不支持的附件地址协议，请传本地工作目录路径或 cindy-media:// 地址。');
    }
    if (scope.remoteHostId) {
      throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', '当前任务没有可用的本地工作目录，无法附加本地文件。');
    }
    const localInput = !SUPPORTED_LOCAL_SCHEME_RE.test(raw) && rawString.trimStart() === rawString
      ? rawString
      : raw;
    const hasWorkspace = Boolean(scope.workingDir && root && lexicalRoot);
    const decodedSource = hasWorkspace
      ? resolveReplyLocalPath(localInput, scope.workingDir!)
      : resolveAbsoluteLocalPathWithoutWorkDir(localInput);
    const literalSource = resolveLiteralBareLocalPath(localInput, hasWorkspace ? scope.workingDir! : null);
    const source = decodedSource ?? literalSource;
    if (!source) {
      if (!hasWorkspace) {
        throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', '当前任务没有可用的本地工作目录，无法附加本地文件。');
      }
      throw new GroupAttachmentError('INVALID_ATTACHMENT', '附件路径无效。');
    }

    let workspaceCanonicalSource: string | null = null;
    if (decodedSource && hasWorkspace && root && lexicalRoot) {
      if (isPathWithin(lexicalRoot, decodedSource) || isPathWithin(root, decodedSource)) {
        workspaceCanonicalSource = isPathWithin(root, decodedSource)
          ? decodedSource
          : path.resolve(root, path.relative(lexicalRoot, decodedSource));
      } else if (
        isPathWithin(lexicalRoot.toLowerCase(), decodedSource.toLowerCase())
        || isPathWithin(root.toLowerCase(), decodedSource.toLowerCase())
      ) {
        const resolved = await fs.realpath(decodedSource).catch(missingReplyFile);
        await checkCurrent();
        if (resolved && isPathWithin(root, resolved)) {
          workspaceCanonicalSource = resolved;
        }
      }
    }

    let matchedSessionAttachment: { record: SessionUserAttachmentRecord; recordedParentReal: string | null } | null = null;
    if (!workspaceCanonicalSource) {
      const lookupCandidates = [
        ...(literalSource ? [literalSource] : []),
        ...(decodedSource && decodedSource !== literalSource ? [decodedSource] : []),
      ];
      matchedSessionAttachment = await matchSessionUserAttachment(lookupCandidates);
      if (!matchedSessionAttachment) {
        if (!hasWorkspace) {
          throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', '当前任务没有可用的本地工作目录，无法附加本地文件。');
        }
        throw new GroupAttachmentError(
          'PERMISSION_DENIED',
          '只能发送当前任务工作目录内的文件、当前会话用户发送的附件或当前会话可读的媒体附件。',
        );
      }
    }

    let canonicalSource: string;
    let realSource: string;
    let targetStat: Awaited<ReturnType<typeof fs.lstat>> & { dev: bigint; ino: bigint; nlink: bigint; size: bigint };
    try {
      if (workspaceCanonicalSource) {
        canonicalSource = workspaceCanonicalSource;
        const stat = await fs.lstat(canonicalSource, { bigint: true });
        await checkCurrent();
        if (stat.isSymbolicLink()) {
          const candidate = await fs.realpath(canonicalSource);
          await checkCurrent();
          if (!isPathWithin(root!, candidate)) {
            throw new GroupAttachmentError(
              'PERMISSION_DENIED',
              '只能发送当前任务工作目录内的文件或当前会话可读的媒体附件。',
            );
          }
          targetStat = await fs.lstat(candidate, { bigint: true });
          await checkCurrent();
          realSource = candidate;
        } else {
          const candidate = await fs.realpath(canonicalSource);
          await checkCurrent();
          if (!isPathWithin(root!, candidate)) {
            throw new GroupAttachmentError(
              'PERMISSION_DENIED',
              '只能发送当前任务工作目录内的文件或当前会话可读的媒体附件。',
            );
          }
          targetStat = stat;
          realSource = candidate;
        }
      } else {
        const { record, recordedParentReal } = matchedSessionAttachment!;
        if (!recordedParentReal) {
          throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', `附件文件不存在或无法读取：${record.displayName}`);
        }
        const lexicalCandidate = path.join(recordedParentReal, path.basename(record.recordedPath));
        const stat = await fs.lstat(lexicalCandidate, { bigint: true });
        await checkCurrent();
        if (stat.isSymbolicLink()) {
          throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', `附件不能是符号链接：${record.displayName}`);
        }
        const candidate = await fs.realpath(lexicalCandidate);
        await checkCurrent();
        if (
          path.dirname(candidate) !== recordedParentReal
          || !sameLocalPath(path.basename(candidate), path.basename(record.recordedPath))
        ) {
          throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', `附件路径无效或已发生变化：${record.displayName}`);
        }
        canonicalSource = candidate;
        realSource = candidate;
        targetStat = stat;
      }
    } catch (error) {
      if (error instanceof GroupAttachmentError) throw error;
      if (fileRefusedHere(error)) {
        const displayName = matchedSessionAttachment?.record.displayName ?? path.basename(source);
        throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', `附件文件不存在或无法读取：${displayName}`);
      }
      throw error;
    }

    const fileName = matchedSessionAttachment?.record.displayName ?? path.basename(source);
    if (!targetStat.isFile() || targetStat.nlink !== 1n || targetStat.ino === 0n) {
      throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', `附件必须是普通文件：${fileName}`);
    }
    if (targetStat.size === 0n) {
      throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', `不能发送空文件：${fileName}`);
    }
    if (targetStat.size > BigInt(CHAT_MEDIA_MAX_BYTES)) {
      throw new GroupAttachmentError('ATTACHMENT_TOO_LARGE', `附件超过 100 MB 上限：${fileName}`);
    }

    const identity = `file:${targetStat.dev}:${targetStat.ino}`;
    if (seen.has(identity)) continue;
    seen.add(identity);

    let head: Buffer;
    let sniffedStat: ExpectedLocalFileIdentity;
    try {
      const sniffed = await sniffLocalFileHeader(canonicalSource, realSource, targetStat.dev, targetStat.ino);
      head = sniffed.head;
      sniffedStat = sniffed.stat;
    } catch (error) {
      if (error instanceof GroupAttachmentError) throw error;
      if (fileRefusedHere(error)) {
        throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', `无法读取附件文件：${fileName}`);
      }
      throw error;
    }
    await checkCurrent();

    const size = Number(sniffedStat.size);
    const mimeLookupName = matchedSessionAttachment && !path.extname(fileName)
      ? path.basename(realSource)
      : fileName;
    const { mimeType, category } = resolveMimeAndCategory(mimeLookupName, head);
    let digest: string | undefined;
    const sessionAttachmentBinding = matchedSessionAttachment && matchedSessionAttachment.recordedParentReal
      ? {
          record: matchedSessionAttachment.record,
          recordedParentReal: matchedSessionAttachment.recordedParentReal,
        }
      : null;

    attachments.push({
      id: canonicalSource,
      name: fileName,
      category,
      mimeType,
      size,
      path: null,
      url: null,
      sourcePaths: [realSource],
      assertCurrent: checkCurrentSync,
      readBytes: async () => {
        await checkCurrent();
        const current = await readSession();
        if (!current || current.remoteHostId || current.clearedAt !== scope.clearedAt) {
          throw new ReplyFileUnavailable();
        }
        let bytes: Buffer;
        if (sessionAttachmentBinding) {
          const active = await isSessionUserAttachmentStillActive(
            current.clearedAt,
            sessionAttachmentBinding.record.messageId,
            sessionAttachmentBinding.record.recordedPath,
          );
          if (!active) throw new ReplyFileUnavailable();
          const currentParentReal = await fs
            .realpath(path.dirname(sessionAttachmentBinding.record.recordedPath))
            .catch(missingReplyFile);
          await checkCurrent();
          if (currentParentReal !== sessionAttachmentBinding.recordedParentReal) {
            throw new ReplyFileUnavailable();
          }
          bytes = await readSessionUserAttachmentFile(
            canonicalSource,
            realSource,
            sniffedStat,
            head,
            checkCurrentSync,
          );
        } else {
          const currentRoot = current.workingDir
            ? await fs.realpath(current.workingDir).catch(missingReplyFile)
            : null;
          await checkCurrent();
          if (current.workingDir !== scope.workingDir || currentRoot !== root || !root) {
            throw new ReplyFileUnavailable();
          }
          bytes = await readReplyFile(canonicalSource, root, checkCurrentSync, false);
        }
        await checkCurrent();
        if (category === 'image' && sniffMediaMime(bytes) !== mimeType) {
          throw new ReplyFileUnavailable();
        }
        const next = createHash('sha256').update(bytes).digest('hex');
        if (digest && digest !== next) throw new ReplyFileUnavailable();
        digest = next;
        return bytes;
      },
    });
    summaryFiles.push({ name: fileName, size });
    totalBytes += size;
  }

  return {
    attachments,
    summary: {
      files: summaryFiles,
      totalBytes,
    },
  };
}

export function directAttachmentTargetResolver(deps: GroupChatToolCallbackDeps) {
  return (sessionId: string, groupId?: string, targetMessageId?: string) =>
    deps.withAccountDataAccess(sessionId, async assertCurrent => {
      const service = deps.getService();
      if (!service?.resolveDirectAttachmentTarget) return undefined;
      const db = getCurrentDbClientSnapshot()?.client;
      const guards: Array<() => void> = [];
      const sessionGroup = async (id: string) => {
        const [link] = db ? await db.drizzle.select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
          .from(botSessionLinks).where(eq(botSessionLinks.sessionId, id)).limit(1) : [];
        if (link?.role === 'group') {
          const grant = await deps.authorizeGroupLane?.(id, link.botId);
          if (!grant) throw new GroupAttachmentError('PERMISSION_DENIED', '群聊访问校验未通过。');
          grant.assertCurrent();
          guards.push(() => grant.assertCurrent());
          if (grant.sourceGroup?.groupId) return grant.sourceGroup.groupId;
        }
        return deps.readLiveGroupSource?.(id)?.groupId ?? service.defaultGroupForSession(id);
      };
      let defaultGroupId = await sessionGroup(sessionId);
      if (db) {
        const [lead] = await db.drizzle.select({ leadSessionId: orcaTeams.leadSessionId })
          .from(orcaWorkers).innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
          .where(and(eq(orcaWorkers.sessionId, sessionId), eq(orcaTeams.status, 'active'))).limit(1);
        if (lead?.leadSessionId) {
          const leadGroup = await sessionGroup(lead.leadSessionId);
          defaultGroupId ??= leadGroup;
        }
      }
      await assertCurrent();
      const result = await service.resolveDirectAttachmentTarget({ groupId, defaultGroupId, targetMessageId });
      await assertCurrent();
      for (const check of guards) check();
      return result;
    });
}

export async function summarizeDirectGroupAttachments(
  sessionId: string,
  thread: boolean,
  args: Record<string, unknown>,
  deps: GroupAttachmentResolverDeps & {
    resolveTarget?: (sessionId: string, groupSelector?: string, targetMessageId?: string) => Promise<GroupToolOutcome | undefined>;
  },
): Promise<{ ok: true; summary: AttachmentSummary } | { ok: false; errorCode: string; message?: string }> {
  const raw = args.attachments;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > BOT_GROUP_ATTACHMENTS_MAX
    || raw.some(item => typeof item !== 'string' || !item.trim() || item.length > 4096)) {
    return { ok: false, errorCode: 'INVALID_ATTACHMENT', message: '附件列表格式无效。' };
  }
  try {
    const prepared = await prepareExplicitGroupAttachments(
      { sessionId, attachments: raw as string[] },
      deps,
    );
    const selector = typeof args.group_id === 'string' && args.group_id.trim() ? args.group_id.trim() : undefined;
    const targetMessageId = thread && typeof args.target_message_id === 'string' && args.target_message_id.trim()
      ? args.target_message_id.trim()
      : undefined;
    const result = await deps.resolveTarget?.(sessionId, selector, targetMessageId).catch(error => {
      if (error instanceof GroupAttachmentError) throw error;
      return undefined;
    });
    if (result && !result.ok && !['SERVICE_ERROR', 'CHAT_UNAVAILABLE', 'CHAT_ERROR', 'REQUEST_TIMEOUT', 'RATE_LIMITED', 'HOST_NOT_READY'].includes(result.errorCode)) {
      return result;
    }
    const target = result?.ok ? result : undefined;
    const groupName = typeof target?.groupName === 'string' && target.groupName.trim() || selector || 'current';
    const title = typeof target?.threadTitle === 'string' ? target.threadTitle.trim() : '';
    return {
      ok: true,
      summary: {
        groupName,
        isExternal: target?.isExternal !== false,
        ...(targetMessageId && title && title !== targetMessageId ? { threadTitle: title } : {}),
        files: prepared.summary.files,
        totalBytes: prepared.summary.totalBytes,
      },
    };
  } catch (error) {
    if (error instanceof GroupAttachmentError) {
      return { ok: false, errorCode: error.errorCode, message: error.message };
    }
    return { ok: false, errorCode: 'ATTACHMENT_UNAVAILABLE', message: '无法读取待发送的群附件。' };
  }
}

const SCHEDULED_TURN_SCAN_PAGE_SIZE = 50;
const SCHEDULED_TURN_IMAGE_MAX_PAGES = 40;
const SCHEDULED_TURN_BOUNDARY_MAX_PAGES = 20;

interface ScheduledTurnWindowBounds {
  windowStart: number;
  startRowid: number | null;
  endAt: number;
  endRowid: number | null;
}

function isScheduledTurnContinuationUserRow(contentRaw: string | null, metaRaw: string | null): boolean {
  const meta = parseJsonRecord(metaRaw);
  if (meta) {
    if (
      (meta.autoResume !== undefined && meta.autoResume !== null && meta.autoResume !== false)
      || (meta.botTaskCoordination !== undefined && meta.botTaskCoordination !== null && meta.botTaskCoordination !== false)
      || meta.delivery === 'steer'
    ) {
      return true;
    }
  }
  let parsedContent: unknown = contentRaw;
  if (contentRaw) {
    try {
      parsedContent = JSON.parse(contentRaw);
    } catch {
      parsedContent = contentRaw;
    }
  }
  if (isContinuationMessage({ role: 'user', content: parsedContent, agentMeta: meta })) return true;
  const text = typeof parsedContent === 'string'
    ? parsedContent
    : (parsedContent && typeof parsedContent === 'object' ? (parsedContent as { text?: unknown }).text : undefined);
  return typeof text === 'string' && text.startsWith(CONTINUE_AFTER_ERROR_PROMPT);
}

async function resolveScheduledTurnWindow(
  sessionId: string,
  turn: ScheduledGroupTurnContext,
  rawEndAt: number,
  assertCurrent: () => void,
  deps: GroupAttachmentResolverDeps,
): Promise<ScheduledTurnWindowBounds | null> {
  const snapshot = deps.db ? null : getCurrentDbClientSnapshot();
  const db = deps.db ? deps.db() : snapshot?.client;
  assertCurrent();
  if (!db) {
    if (turn.inputClientId === undefined && turn.turnStartedAt === undefined) return null;
    const fallbackStart = turn.turnStartedAt ?? 0;
    if (fallbackStart > rawEndAt) return null;
    return { windowStart: fallbackStart, startRowid: null, endAt: rawEndAt, endRowid: null };
  }

  let windowStart = turn.turnStartedAt;
  let startRowid: number | null = null;
  if (turn.inputClientId) {
    const [anchor] = await db.drizzle
      .select({ at: messages.createdAt, rowid: rowidColumn })
      .from(messages)
      .where(and(
        eq(messages.sessionId, sessionId),
        eq(messages.clientId, turn.inputClientId),
        eq(messages.role, 'user'),
        isNull(messages.rewindAt),
      ))
      .limit(1);
    assertCurrent();
    if (!deps.db && getCurrentDbClientSnapshot() !== snapshot) throw new Error('OWNER_CHANGED');
    if (anchor) {
      windowStart = anchor.at;
      startRowid = anchor.rowid;
    }
  }
  if (windowStart === undefined || windowStart > rawEndAt) return null;

  let endAt = rawEndAt;
  let endRowid: number | null = null;
  if (startRowid !== null) {
    let cursorAt = windowStart;
    let cursorRowid = startRowid;
    let foundBoundary = false;
    for (let page = 0; page < SCHEDULED_TURN_BOUNDARY_MAX_PAGES && !foundBoundary; page += 1) {
      const userRows = await db.drizzle
        .select({
          content: messages.content,
          meta: messages.agentMeta,
          at: messages.createdAt,
          rowid: rowidColumn,
        })
        .from(messages)
        .where(and(
          eq(messages.sessionId, sessionId),
          isNull(messages.rewindAt),
          eq(messages.role, 'user'),
          gte(messages.createdAt, cursorAt),
          or(
            gt(messages.createdAt, cursorAt),
            and(eq(messages.createdAt, cursorAt), gt(rowidColumn, cursorRowid)),
          ),
          lte(messages.createdAt, rawEndAt),
        ))
        .orderBy(asc(messages.createdAt), rowidColumn)
        .limit(SCHEDULED_TURN_SCAN_PAGE_SIZE);
      assertCurrent();
      if (!deps.db && getCurrentDbClientSnapshot() !== snapshot) throw new Error('OWNER_CHANGED');
      for (const row of userRows) {
        if (!isScheduledTurnContinuationUserRow(row.content, row.meta)) {
          endAt = row.at;
          endRowid = row.rowid - 1;
          foundBoundary = true;
          break;
        }
      }
      if (userRows.length < SCHEDULED_TURN_SCAN_PAGE_SIZE) break;
      const tail = userRows[userRows.length - 1]!;
      cursorAt = tail.at;
      cursorRowid = tail.rowid;
    }
  }

  return { windowStart, startRowid, endAt, endRowid };
}

async function readScheduledTurnImages(
  sessionId: string,
  bounds: ScheduledTurnWindowBounds | null,
  assertCurrent: () => void,
  deps: GroupAttachmentResolverDeps,
  existingUrls: ReadonlySet<string>,
): Promise<{ attachments: ChatUploadAttachment[]; unavailableImages: number }> {
  if (!bounds) return { attachments: [], unavailableImages: 0 };
  const snapshot = deps.db ? null : getCurrentDbClientSnapshot();
  const db = deps.db ? deps.db() : snapshot?.client;
  assertCurrent();
  if (!db) return { attachments: [], unavailableImages: 0 };

  const upToEnd = bounds.endRowid === null
    ? lte(messages.createdAt, bounds.endAt)
    : and(
        lte(messages.createdAt, bounds.endAt),
        or(
          lt(messages.createdAt, bounds.endAt),
          and(eq(messages.createdAt, bounds.endAt), lte(rowidColumn, bounds.endRowid)),
        ),
      );

  const urls: string[] = [];
  const seen = new Set<string>(existingUrls);
  let cursorAt = bounds.windowStart;
  let cursorRowid = bounds.startRowid;
  let hasCursorRowid = cursorRowid !== null;
  let scanCapped = false;

  for (let page = 0; page < SCHEDULED_TURN_IMAGE_MAX_PAGES; page += 1) {
    const afterCursor = !hasCursorRowid
      ? gte(messages.createdAt, cursorAt)
      : and(
          gte(messages.createdAt, cursorAt),
          or(
            gt(messages.createdAt, cursorAt),
            and(eq(messages.createdAt, cursorAt), gt(rowidColumn, cursorRowid!)),
          ),
        );
    const rows = await db.drizzle
      .select({
        content: messages.content,
        meta: messages.agentMeta,
        at: messages.createdAt,
        rowid: rowidColumn,
      })
      .from(messages)
      .where(and(
        eq(messages.sessionId, sessionId),
        isNull(messages.rewindAt),
        eq(messages.role, 'tool_result'),
        like(messages.content, '%cindy-media:%'),
        afterCursor,
        upToEnd,
      ))
      .orderBy(asc(messages.createdAt), rowidColumn)
      .limit(SCHEDULED_TURN_SCAN_PAGE_SIZE);
    assertCurrent();
    if (!deps.db && getCurrentDbClientSnapshot() !== snapshot) throw new Error('OWNER_CHANGED');
    for (const row of rows) {
      if (isExcludedToolResultRow(row.meta)) continue;
      for (const url of toolResultImageUrls(row.content)) {
        if (!seen.has(url)) {
          seen.add(url);
          urls.push(url);
        }
      }
    }
    if (rows.length < SCHEDULED_TURN_SCAN_PAGE_SIZE) break;
    if (page === SCHEDULED_TURN_IMAGE_MAX_PAGES - 1) {
      scanCapped = true;
      break;
    }
    const tail = rows[rows.length - 1]!;
    cursorAt = tail.at;
    cursorRowid = tail.rowid;
    hasCursorRowid = true;
  }

  if (!urls.length) return { attachments: [], unavailableImages: scanCapped ? 1 : 0 };

  const attachments: ChatUploadAttachment[] = [];
  let unavailableImages = scanCapped ? 1 : 0;
  for (let index = 0; index < urls.length; index += 1) {
    const url = urls[index]!;
    const blob = deps.blobStore.parseBlobUrl(url);
    if (!blob) {
      unavailableImages += 1;
      continue;
    }
    const readable = await sessionCanRead(blob.hash, sessionId, db.drizzle);
    assertCurrent();
    if (!deps.db && getCurrentDbClientSnapshot() !== snapshot) throw new Error('OWNER_CHANGED');
    if (!readable) {
      unavailableImages += 1;
      continue;
    }
    const image = deps.blobStore.resolveSafe(url);
    if (!image.mimeType.startsWith('image/')) {
      unavailableImages += 1;
      continue;
    }
    const stat = await fs.stat(image.absPath, { bigint: true }).catch(missingReplyFile);
    assertCurrent();
    if (!stat?.isFile() || stat.size <= 0n || stat.size > BigInt(CHAT_MEDIA_MAX_BYTES)) {
      unavailableImages += 1;
      continue;
    }
    attachments.push({
      id: url,
      sourceOffset: -urls.length + index,
      name: path.basename(image.absPath),
      category: 'image',
      omitIfUnavailable: true,
      mimeType: image.mimeType,
      size: Number(stat.size),
      url,
      path: null,
      assertCurrent,
    });
    if (attachments.length > BOT_GROUP_ATTACHMENTS_MAX) break;
  }
  return { attachments, unavailableImages };
}

export async function prepareScheduledGroupReply(
  input: {
    text: string;
    turn: ScheduledGroupTurnContext;
    assertCurrent: () => void;
    endAt?: number;
  },
  deps: GroupAttachmentResolverDeps & {
    prepareReplyFiles?: typeof prepareChatReplyFiles;
    prepareReplyImages: typeof prepareChatReplyImages;
  },
): Promise<PreparedScheduledGroupReply> {
  const rawEndAt = input.endAt ?? input.turn.turnEndedAt ?? Date.now();
  const bounds = await resolveScheduledTurnWindow(
    input.turn.sessionId,
    input.turn,
    rawEndAt,
    input.assertCurrent,
    deps,
  );
  const prepareFiles = deps.prepareReplyFiles ?? prepareChatReplyFiles;
  const fileReply = await prepareFiles(
    input.text,
    input.turn.sessionId,
    input.assertCurrent,
    undefined,
    true,
    input.turn.workingDir ?? null,
    bounds
      ? {
          ...(input.turn.inputClientId ? { input: input.turn.inputClientId } : {}),
          ...(input.turn.turnStartedAt !== undefined ? { startedAt: input.turn.turnStartedAt } : {}),
          endAt: bounds.endAt,
          ...(bounds.endRowid !== null ? { endRowid: bounds.endRowid } : {}),
        }
      : undefined,
  );
  const imageReply = await deps.prepareReplyImages(
    fileReply.inlineLinkedText ?? fileReply.text,
    input.turn.sessionId,
    input.assertCurrent,
    fileReply.attachments,
    undefined,
    fileReply.relativeImageUrls,
    true,
    fileReply.allowLocalImageImport !== false,
  );
  const existingImageUrls = new Set(
    imageReply.attachments.flatMap(item => (item.url ? [item.url] : [])),
  );
  const turnImages = await readScheduledTurnImages(
    input.turn.sessionId,
    bounds,
    input.assertCurrent,
    deps,
    existingImageUrls,
  );
  const allImages = [...turnImages.attachments, ...imageReply.attachments];
  const merged = mergeChatReplyAttachments(allImages, fileReply.attachments);
  const truncated = merged.length > BOT_GROUP_ATTACHMENTS_MAX;
  return {
    text: imageReply.text,
    attachments: merged.slice(0, BOT_GROUP_ATTACHMENTS_MAX),
    omittedFiles: fileReply.omittedFiles ?? 0,
    unavailableFiles: fileReply.unavailableFiles ?? 0,
    unavailableMedia: Boolean(imageReply.unavailableImages || turnImages.unavailableImages || truncated),
  };
}
