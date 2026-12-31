import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, asc, eq, gt, gte, isNull, like, lt, lte, or, sql } from 'drizzle-orm';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { CONTINUE_AFTER_ERROR_PROMPT, isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';
import { BOT_GROUP_ATTACHMENTS_MAX } from '../../shared/botGroupChat.js';
import type { createBlobStore } from '../cindy-media/blobStore.js';
import { sessionCanRead } from '../cindy-media/ledger.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { isPathWithin } from '../cindy-media/taskImageMarkdown.js';
import { toolResultImageUrls } from '../companion-cloud/replyArtifacts.js';
import { getCurrentDbClientSnapshot, type getDbClient } from '../localDb/client/current.js';
import { botSessionLinks, messages, orcaTeams, orcaWorkers, sessions } from '../localDb/schema.js';
import { fileRefusedHere } from './chatServerErrors.js';
import { CHAT_MEDIA_MAX_BYTES, type ChatUploadAttachment } from './chatServerMediaCore.js';
import {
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

async function sniffLocalFileHeader(
  canonicalSource: string,
  realSource: string,
  expectedDev: bigint,
  expectedIno: bigint,
): Promise<Buffer> {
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
    return offset === toRead ? buffer : buffer.subarray(0, offset);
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

  for (const rawEntry of input.attachments) {
    await checkCurrent();
    const raw = typeof rawEntry === 'string' ? rawEntry.trim() : '';
    if (!raw || raw.length > 4096) {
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
    if (!scope.workingDir || scope.remoteHostId || !root || !lexicalRoot) {
      throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', '当前任务没有可用的本地工作目录，无法附加本地文件。');
    }
    const source = resolveReplyLocalPath(raw, scope.workingDir);
    if (!source) {
      throw new GroupAttachmentError('INVALID_ATTACHMENT', '附件路径无效。');
    }

    let canonicalSource: string;
    if (!isPathWithin(lexicalRoot, source) && !isPathWithin(root, source)) {
      if (
        !isPathWithin(lexicalRoot.toLowerCase(), source.toLowerCase())
        && !isPathWithin(root.toLowerCase(), source.toLowerCase())
      ) {
        throw new GroupAttachmentError(
          'PERMISSION_DENIED',
          '只能发送当前任务工作目录内的文件或当前会话可读的媒体附件。',
        );
      }
      const resolved = await fs.realpath(source).catch(missingReplyFile);
      await checkCurrent();
      if (!resolved || !isPathWithin(root, resolved)) {
        throw new GroupAttachmentError(
          'PERMISSION_DENIED',
          '只能发送当前任务工作目录内的文件或当前会话可读的媒体附件。',
        );
      }
      canonicalSource = resolved;
    } else {
      canonicalSource = isPathWithin(root, source)
        ? source
        : path.resolve(root, path.relative(lexicalRoot, source));
    }

    let realSource: string;
    let targetStat: Awaited<ReturnType<typeof fs.lstat>> & { dev: bigint; ino: bigint; nlink: bigint; size: bigint };
    try {
      const stat = await fs.lstat(canonicalSource, { bigint: true });
      await checkCurrent();
      if (stat.isSymbolicLink()) {
        const candidate = await fs.realpath(canonicalSource);
        await checkCurrent();
        if (!isPathWithin(root, candidate)) {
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
        if (!isPathWithin(root, candidate)) {
          throw new GroupAttachmentError(
            'PERMISSION_DENIED',
            '只能发送当前任务工作目录内的文件或当前会话可读的媒体附件。',
          );
        }
        targetStat = stat;
        realSource = candidate;
      }
    } catch (error) {
      if (error instanceof GroupAttachmentError) throw error;
      if (fileRefusedHere(error)) {
        throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', `附件文件不存在或无法读取：${path.basename(source)}`);
      }
      throw error;
    }

    if (!targetStat.isFile() || targetStat.nlink !== 1n || targetStat.ino === 0n) {
      throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', `附件必须是工作目录内的普通文件：${path.basename(source)}`);
    }
    if (targetStat.size === 0n) {
      throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', `不能发送空文件：${path.basename(source)}`);
    }
    if (targetStat.size > BigInt(CHAT_MEDIA_MAX_BYTES)) {
      throw new GroupAttachmentError('ATTACHMENT_TOO_LARGE', `附件超过 100 MB 上限：${path.basename(source)}`);
    }

    const identity = `file:${targetStat.dev}:${targetStat.ino}`;
    if (seen.has(identity)) continue;
    seen.add(identity);

    let head: Buffer;
    try {
      head = await sniffLocalFileHeader(canonicalSource, realSource, targetStat.dev, targetStat.ino);
    } catch (error) {
      if (error instanceof GroupAttachmentError) throw error;
      if (fileRefusedHere(error)) {
        throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', `无法读取附件文件：${path.basename(source)}`);
      }
      throw error;
    }
    await checkCurrent();

    const fileName = path.basename(source);
    const size = Number(targetStat.size);
    const { mimeType, category } = resolveMimeAndCategory(fileName, head);
    let digest: string | undefined;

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
        const currentRoot = current?.workingDir && !current.remoteHostId
          ? await fs.realpath(current.workingDir).catch(missingReplyFile)
          : null;
        await checkCurrent();
        if (
          !current
          || current.workingDir !== scope.workingDir
          || current.clearedAt !== scope.clearedAt
          || currentRoot !== root
        ) {
          throw new ReplyFileUnavailable();
        }
        const bytes = await readReplyFile(canonicalSource, root, checkCurrentSync, false);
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

export interface DirectGroupAttachmentTarget {
  groupId?: string;
  groupName: string;
  isExternal?: boolean;
  threadRootId?: string;
  threadTitle?: string;
}

export interface DirectGroupAttachmentFileBinding {
  name: string;
  size: number;
  sha256: string;
}

export interface DirectGroupAttachmentBinding {
  sessionId: string;
  groupId?: string;
  threadRootId?: string;
  files: DirectGroupAttachmentFileBinding[];
}

export async function resolveDirectAttachmentDefaultGroupId(
  callerSessionId: string,
  deps: {
    db?: () => { drizzle: ReturnType<typeof getDbClient>['drizzle'] } | null | undefined;
    defaultGroupForSession(sessionId: string): string | undefined;
    authorizeGroupLane?(
      sessionId: string,
      botId: string,
    ): Promise<{ sourceGroup?: { groupId?: string }; assertCurrent(): void }>;
    readLiveGroupSource?(sessionId: string): { groupId?: string } | null | undefined;
  },
): Promise<string | undefined> {
  if (!callerSessionId) return undefined;
  const db = deps.db ? deps.db() : getCurrentDbClientSnapshot()?.client;
  const checkSessionLink = async (sessionId: string): Promise<string | undefined> => {
    if (!db) return undefined;
    const [link] = await db.drizzle
      .select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
      .from(botSessionLinks)
      .where(eq(botSessionLinks.sessionId, sessionId))
      .limit(1);
    if (link?.role === 'group') {
      if (!deps.authorizeGroupLane) {
        throw new GroupAttachmentError('PERMISSION_DENIED', 'Group lane authorization is unavailable.');
      }
      const grant = await deps.authorizeGroupLane(sessionId, link.botId);
      grant.assertCurrent();
      return grant.sourceGroup?.groupId;
    }
    return undefined;
  };

  const directLaneGroup = await checkSessionLink(callerSessionId);
  let defaultGroupId =
    directLaneGroup ??
    deps.readLiveGroupSource?.(callerSessionId)?.groupId ??
    deps.defaultGroupForSession(callerSessionId);

  if (db) {
    const [workerLead] = await db.drizzle
      .select({ leadSessionId: orcaTeams.leadSessionId })
      .from(orcaWorkers)
      .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
      .where(and(eq(orcaWorkers.sessionId, callerSessionId), eq(orcaTeams.status, 'active')))
      .limit(1);
    if (workerLead?.leadSessionId) {
      const leadLaneGroup = await checkSessionLink(workerLead.leadSessionId);
      if (!defaultGroupId) {
        defaultGroupId =
          leadLaneGroup ??
          deps.readLiveGroupSource?.(workerLead.leadSessionId)?.groupId ??
          deps.defaultGroupForSession(workerLead.leadSessionId);
      }
    }
  }

  return defaultGroupId;
}

export async function verifyPreparedExplicitGroupAttachments(
  attachments: readonly ChatUploadAttachment[],
  expectedFiles: readonly DirectGroupAttachmentFileBinding[],
  assertCurrent?: () => Promise<void> | void,
): Promise<ChatUploadAttachment[]> {
  if (attachments.length !== expectedFiles.length) {
    throw new GroupAttachmentError('FILE_CHANGED', '确认后附件文件列表已变更，请重新发送。');
  }
  const verified: ChatUploadAttachment[] = [];
  for (let index = 0; index < attachments.length; index += 1) {
    const item = attachments[index]!;
    const expected = expectedFiles[index]!;
    if (item.name !== expected.name || item.size !== expected.size) {
      throw new GroupAttachmentError('FILE_CHANGED', '确认后附件文件内容已变更，请重新发送。');
    }
    if (!item.readBytes) {
      throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', '无法读取待发送的群附件。');
    }
    await assertCurrent?.();
    const bytes = await item.readBytes();
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== expected.size || sha256 !== expected.sha256) {
      throw new GroupAttachmentError('FILE_CHANGED', '确认后附件文件内容已变更，请重新发送。');
    }
    await assertCurrent?.();
    verified.push({
      ...item,
      readBytes: async () => {
        await assertCurrent?.();
        return bytes;
      },
    });
  }
  return verified;
}

export async function summarizeDirectGroupAttachments(
  sessionId: string,
  thread: boolean,
  args: Record<string, unknown>,
  deps: GroupAttachmentResolverDeps & {
    assertCurrent?: () => void | Promise<void>;
    resolveGroupTarget?: (
      sessionId: string,
      groupSelector?: string,
      targetMessageId?: string,
    ) => Promise<DirectGroupAttachmentTarget | null | undefined>;
  },
): Promise<
  | {
      ok: true;
      summary: AttachmentSummary;
      binding: DirectGroupAttachmentBinding;
      assertCurrent?: () => void | Promise<void>;
    }
  | { ok: false; errorCode: string; message?: string }
> {
  const raw = args.attachments;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > BOT_GROUP_ATTACHMENTS_MAX
    || raw.some(item => typeof item !== 'string' || !item.trim() || item.length > 4096)) {
    return { ok: false, errorCode: 'INVALID_ATTACHMENT', message: '附件列表格式无效。' };
  }
  if (args.group_id !== undefined && (typeof args.group_id !== 'string' || !args.group_id.trim())) {
    return { ok: false, errorCode: 'INVALID_ATTACHMENT', message: '目标群参数无效。' };
  }
  const selector = typeof args.group_id === 'string' ? args.group_id.trim() : undefined;
  if (thread && (typeof args.target_message_id !== 'string' || !args.target_message_id.trim())) {
    return { ok: false, errorCode: 'TARGET_MISMATCH', message: '缺少有效的话题目标消息编号。' };
  }
  const targetMessageId = thread ? (args.target_message_id as string).trim() : undefined;
  const checkCurrent = async () => {
    await deps.assertCurrent?.();
  };
  try {
    await checkCurrent();
  } catch {
    return { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', message: '当前会话或账号上下文已变更。' };
  }
  const target = deps.resolveGroupTarget
    ? await deps.resolveGroupTarget(sessionId, selector, targetMessageId).catch(() => null)
    : null;
  try {
    await checkCurrent();
  } catch {
    return { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', message: '当前会话或账号上下文已变更。' };
  }
  if (!target || target.isExternal !== false || !target.groupName.trim()) {
    return {
      ok: false,
      errorCode: 'EXTERNAL_GROUP',
      message: '带附件的群发送仅支持已明确标记为内部群的群聊。',
    };
  }
  if (thread && (!target.threadTitle || !target.threadTitle.trim())) {
    return {
      ok: false,
      errorCode: 'TARGET_MISMATCH',
      message: '无法解析目标话题标题，请确认目标消息有效。',
    };
  }
  try {
    const prepared = await prepareExplicitGroupAttachments(
      { sessionId, attachments: raw as string[], assertCurrent: checkCurrent },
      deps,
    );
    const boundFiles: DirectGroupAttachmentFileBinding[] = [];
    for (const item of prepared.attachments) {
      if (!item.readBytes) {
        throw new GroupAttachmentError('ATTACHMENT_UNAVAILABLE', '无法读取待发送的群附件。');
      }
      await checkCurrent();
      const bytes = await item.readBytes();
      boundFiles.push({
        name: item.name,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    }
    await checkCurrent();
    const groupName = target.groupName.trim();
    const threadTitle = thread ? target.threadTitle!.trim() : undefined;
    return {
      ok: true,
      summary: {
        groupName,
        isExternal: false,
        ...(threadTitle ? { threadTitle } : {}),
        files: boundFiles.map(({ name, size }) => ({ name, size })),
        totalBytes: boundFiles.reduce((sum, file) => sum + file.size, 0),
      },
      binding: {
        sessionId,
        ...(target.groupId ? { groupId: target.groupId } : {}),
        ...(thread && target.threadRootId ? { threadRootId: target.threadRootId } : {}),
        files: boundFiles,
      },
      ...(deps.assertCurrent ? { assertCurrent: deps.assertCurrent } : {}),
    };
  } catch (error) {
    if (error instanceof GroupAttachmentError) {
      return { ok: false, errorCode: error.errorCode, message: error.message };
    }
    try {
      await checkCurrent();
    } catch {
      return { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', message: '当前会话或账号上下文已变更。' };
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
