import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pinDirectory, replacePinnedSibling } from '../utils/pinnedDirectory.js';
import path from 'node:path';
import { isValidComposerDraftBlobUrl } from '@cindy/device-link';
import {
  DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  DESKTOP_REMOTE_OUTBOX_MAX_DEVICE_ID_LENGTH,
  DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  normalizeDesktopRemoteOutboxId,
} from '../../shared/desktopRemoteOutboxContract.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export const DESKTOP_REMOTE_OUTBOX_MAX_ENTRIES = 200;
export const DESKTOP_REMOTE_OUTBOX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type DesktopRemoteOutboxDeliveryMode = 'queue' | 'steer';

export interface DesktopRemoteOutboxAttachment {
  id: string;
  name: string;
  path: string;
  ext: string;
  size: number;
  category: string;
  mimeType: string;
  url?: string;
  originalName?: string;
  annotated?: boolean;
  baseAnnotated?: boolean;
  annotationSourceUrl?: string;
  annotationStrokes?: unknown[];
  annotationRegions?: unknown[];
  annotationCrop?: unknown;
  cacheUrlShared?: boolean;
  stagedPathShared?: boolean;
  remoteTargetDeviceId?: string;
  remoteMediaUrl?: string;
  remoteStagedPath?: string;
}

export interface DesktopRemoteOutboxMessagePayload {
  clientId: string;
  content: string;
  createdAt: string;
  model?: string;
  effort?: string;
  workingDir?: string;
  attachments?: DesktopRemoteOutboxAttachment[];
  mentions?: unknown[];
  quotesEncoded?: boolean;
  agentReferences?: unknown[];
  pastedTextRanges?: unknown[];
  slashCommandRanges?: unknown[];
  permissionModeAtSend?: string;
  planModeAtSend?: boolean;
  skipQueue?: boolean;
  annotationBurnFailure?: 'abort';
}

export interface DesktopRemoteOutboxMessageRecord {
  kind: 'message';
  id: string;
  deviceId: string;
  companionId?: string;
  sessionId: string;
  clientId: string;
  createdAt: number;
  updatedAt: number;
  localSeq: number;
  deliveryMode: DesktopRemoteOutboxDeliveryMode;
  state: 'queued' | 'sending' | 'confirming' | 'failed';
  queued: DesktopRemoteOutboxMessagePayload;
  expectedClearBoundaryMs?: number | null;
  retrySafe?: boolean;
  needsDeliveryProof?: boolean;
  error?: string;
}

export interface DesktopRemoteOutboxWorktreeIntent {
  enabled: boolean;
  workingDir: string;
  baseRepo?: string;
  sourceBranch?: string;
  name?: string;
  sparseProfile?: string;
  onDemand?: true;
  agentKind?: string;
  recoveryKey: string;
  createdPath?: string;
  createdAt?: number;
  supportsRecoveryKeyDiscard?: boolean;
}

export interface DesktopRemoteOutboxCreationRecord {
  kind: 'creation';
  id: string;
  deviceId: string;
  deviceName: string;
  sessionId: string;
  clientId: string;
  createdAt: number;
  updatedAt: number;
  localSeq: number;
  state: 'queued' | 'creating' | 'failed';
  failureKind?: 'transient' | 'deterministic';
  error?: string;
  title: string;
  createArgs: Record<string, unknown>;
  firstMessage: DesktopRemoteOutboxMessagePayload;
  worktree?: DesktopRemoteOutboxWorktreeIntent;
  pluginEngineSelection?: Record<string, unknown>;
  modelGroupSelection?: Record<string, unknown>;
  collabOptions?: Record<string, unknown>;
  hostCreateStarted?: boolean;
  hostCreated?: boolean;
}

export type DesktopRemoteOutboxRecord =
  | DesktopRemoteOutboxMessageRecord
  | DesktopRemoteOutboxCreationRecord;

export interface DesktopRemoteOutboxStoreDeps {
  withMediaLock?: <T>(task: (beforePublish?: () => void) => Promise<T>) => Promise<T>;
  assertMediaAvailable?: (url: string) => void;
  resolveProfileRoot?: () => string;
  resolveOwnerScope: () => string;
  resolveFilePath: () => string;
  isBoundaryPending?: () => boolean;
  now?: () => number;
}

interface PersistedOutboxFile {
  version: 1;
  nextSeq: number;
  records: DesktopRemoteOutboxRecord[];
}

function emptyFile(): PersistedOutboxFile {
  return {
    version: 1,
    nextSeq: 1,
    records: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function readNonEmptyString(value: unknown, maxLen = 256): string | null {
  return normalizeDesktopRemoteOutboxId(value, maxLen);
}

function readFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function sanitizeAttachment(raw: unknown): DesktopRemoteOutboxAttachment | null {
  if (!isRecord(raw)) return null;
  const id = readNonEmptyString(raw.id, 128);
  const name = readNonEmptyString(raw.name, 512);
  const category = readNonEmptyString(raw.category, 32);
  const mimeType = readNonEmptyString(raw.mimeType, 160) ?? 'application/octet-stream';
  const size = readFiniteNumber(raw.size) ?? 0;
  const ext = typeof raw.ext === 'string' && raw.ext.length <= 32 ? raw.ext : '';
  const filePath = typeof raw.path === 'string' && raw.path.length <= 2048 ? raw.path : '';
  if (!id || !name || !category) return null;
  return {
    id,
    name,
    path: filePath,
    ext,
    size,
    category,
    mimeType,
    ...(typeof raw.url === 'string' && raw.url.length <= 2048 ? { url: raw.url } : {}),
    ...(typeof raw.originalName === 'string' && raw.originalName.length <= 512
      ? { originalName: raw.originalName }
      : {}),
    ...(raw.annotated === true ? { annotated: true } : {}),
    ...(raw.baseAnnotated === true ? { baseAnnotated: true } : {}),
    ...(typeof raw.annotationSourceUrl === 'string' && raw.annotationSourceUrl.length <= 2048
      ? { annotationSourceUrl: raw.annotationSourceUrl }
      : {}),
    ...(Array.isArray(raw.annotationStrokes) ? { annotationStrokes: raw.annotationStrokes } : {}),
    ...(Array.isArray(raw.annotationRegions) ? { annotationRegions: raw.annotationRegions } : {}),
    ...(isRecord(raw.annotationCrop) ? { annotationCrop: raw.annotationCrop } : {}),
    ...(raw.cacheUrlShared === true ? { cacheUrlShared: true } : {}),
    ...(raw.stagedPathShared === true ? { stagedPathShared: true } : {}),
    ...(typeof raw.remoteTargetDeviceId === 'string'
      ? { remoteTargetDeviceId: raw.remoteTargetDeviceId }
      : {}),
    ...(typeof raw.remoteMediaUrl === 'string' ? { remoteMediaUrl: raw.remoteMediaUrl } : {}),
    ...(typeof raw.remoteStagedPath === 'string' ? { remoteStagedPath: raw.remoteStagedPath } : {}),
  };
}

function sanitizeMessagePayload(raw: unknown): DesktopRemoteOutboxMessagePayload | null {
  if (!isRecord(raw)) return null;
  const clientId = readNonEmptyString(raw.clientId, DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH);
  const content = typeof raw.content === 'string' ? raw.content : null;
  const createdAt = readNonEmptyString(raw.createdAt, 64);
  if (!clientId || content === null || !createdAt) return null;
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments
        .map(sanitizeAttachment)
        .filter((item): item is DesktopRemoteOutboxAttachment => item !== null)
    : undefined;
  return {
    clientId,
    content,
    createdAt,
    ...(typeof raw.model === 'string' && raw.model.length <= 256 ? { model: raw.model } : {}),
    ...(typeof raw.effort === 'string' && raw.effort.length <= 64 ? { effort: raw.effort } : {}),
    ...(typeof raw.workingDir === 'string' && raw.workingDir.length <= 2048
      ? { workingDir: raw.workingDir }
      : {}),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(Array.isArray(raw.mentions) ? { mentions: raw.mentions } : {}),
    ...(raw.quotesEncoded === true ? { quotesEncoded: true } : {}),
    ...(Array.isArray(raw.agentReferences) ? { agentReferences: raw.agentReferences } : {}),
    ...(Array.isArray(raw.pastedTextRanges) ? { pastedTextRanges: raw.pastedTextRanges } : {}),
    ...(Array.isArray(raw.slashCommandRanges) ? { slashCommandRanges: raw.slashCommandRanges } : {}),
    ...(typeof raw.permissionModeAtSend === 'string'
      ? { permissionModeAtSend: raw.permissionModeAtSend }
      : {}),
    ...(typeof raw.planModeAtSend === 'boolean' ? { planModeAtSend: raw.planModeAtSend } : {}),
    ...(raw.skipQueue === true ? { skipQueue: true } : {}),
    ...(raw.annotationBurnFailure === 'abort' ? { annotationBurnFailure: 'abort' as const } : {}),
  };
}

export function parseDesktopRemoteOutboxRecord(raw: unknown): DesktopRemoteOutboxRecord | null {
  if (!isRecord(raw)) return null;
  const kind = raw.kind;
  const deviceId = readNonEmptyString(raw.deviceId, DESKTOP_REMOTE_OUTBOX_MAX_DEVICE_ID_LENGTH);
  const sessionId = readNonEmptyString(raw.sessionId, DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH);
  const clientId = readNonEmptyString(raw.clientId, DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH);
  const createdAt = readFiniteNumber(raw.createdAt);
  const updatedAt = readFiniteNumber(raw.updatedAt) ?? createdAt;
  const localSeq = readFiniteNumber(raw.localSeq) ?? 0;
  if (!deviceId || !sessionId || !clientId || createdAt === null || updatedAt === null) return null;
  const id = readNonEmptyString(raw.id, 256) ?? `${kind}:${sessionId}:${clientId}`;

  if (kind === 'message') {
    const queued = sanitizeMessagePayload(raw.queued);
    if (!queued) return null;
    const companionId = readNonEmptyString(raw.companionId);
    const deliveryMode: DesktopRemoteOutboxDeliveryMode =
      raw.deliveryMode === 'steer' ? 'steer' : 'queue';
    const state =
      raw.state === 'sending' || raw.state === 'confirming' || raw.state === 'failed'
        ? raw.state
        : 'queued';
    return {
      kind: 'message',
      id,
      deviceId,
      ...(companionId && companionId === raw.companionId ? { companionId } : {}),
      sessionId,
      clientId,
      createdAt,
      updatedAt,
      localSeq,
      deliveryMode,
      state,
      queued,
      ...(raw.expectedClearBoundaryMs === null || typeof raw.expectedClearBoundaryMs === 'number'
        ? { expectedClearBoundaryMs: raw.expectedClearBoundaryMs }
        : {}),
      ...(typeof raw.retrySafe === 'boolean' ? { retrySafe: raw.retrySafe } : {}),
      ...(typeof raw.needsDeliveryProof === 'boolean'
        ? { needsDeliveryProof: raw.needsDeliveryProof }
        : {}),
      ...(typeof raw.error === 'string' && raw.error.length <= 2000 ? { error: raw.error } : {}),
    };
  }

  if (kind === 'creation') {
    const firstMessage = sanitizeMessagePayload(raw.firstMessage);
    if (!firstMessage || !isRecord(raw.createArgs)) return null;
    const deviceName = typeof raw.deviceName === 'string' ? raw.deviceName.slice(0, 200) : '';
    const title = typeof raw.title === 'string' ? raw.title.slice(0, 300) : '';
    const state = raw.state === 'creating' || raw.state === 'failed' ? raw.state : 'queued';
    const failureKind =
      raw.failureKind === 'transient' || raw.failureKind === 'deterministic'
        ? raw.failureKind
        : undefined;
    let worktree: DesktopRemoteOutboxWorktreeIntent | undefined;
    if (isRecord(raw.worktree) && raw.worktree.enabled === true) {
      const workingDir = readNonEmptyString(raw.worktree.workingDir, 2048);
      const recoveryKey = readNonEmptyString(raw.worktree.recoveryKey, 128);
      if (workingDir && recoveryKey) {
        worktree = {
          enabled: true,
          workingDir,
          recoveryKey,
          ...(typeof raw.worktree.baseRepo === 'string'
            ? { baseRepo: raw.worktree.baseRepo }
            : {}),
          ...(raw.worktree.onDemand === true ? { onDemand: true as const } : {}),
          ...(typeof raw.worktree.agentKind === 'string' ? { agentKind: raw.worktree.agentKind } : {}),
          ...(typeof raw.worktree.sourceBranch === 'string'
            ? { sourceBranch: raw.worktree.sourceBranch }
            : {}),
          ...(typeof raw.worktree.name === 'string' && raw.worktree.name.length <= 256
            ? { name: raw.worktree.name }
            : {}),
          ...(typeof raw.worktree.sparseProfile === 'string' && raw.worktree.sparseProfile.length <= 64
            ? { sparseProfile: raw.worktree.sparseProfile }
            : {}),
          ...(typeof raw.worktree.createdPath === 'string'
            ? { createdPath: raw.worktree.createdPath }
            : {}),
          ...(typeof raw.worktree.createdAt === 'number' && Number.isFinite(raw.worktree.createdAt)
            ? { createdAt: raw.worktree.createdAt }
            : {}),
          ...(raw.worktree.supportsRecoveryKeyDiscard === true
            ? { supportsRecoveryKeyDiscard: true }
            : {}),
        };
      }
    }
    return {
      kind: 'creation',
      id,
      deviceId,
      deviceName,
      sessionId,
      clientId,
      createdAt,
      updatedAt,
      localSeq,
      state,
      ...(failureKind ? { failureKind } : {}),
      ...(typeof raw.error === 'string' && raw.error.length <= 2000 ? { error: raw.error } : {}),
      title,
      createArgs: structuredClone(raw.createArgs),
      firstMessage,
      ...(worktree ? { worktree } : {}),
      ...(isRecord(raw.pluginEngineSelection)
        ? { pluginEngineSelection: structuredClone(raw.pluginEngineSelection) }
        : {}),
      ...(isRecord(raw.modelGroupSelection)
        ? { modelGroupSelection: structuredClone(raw.modelGroupSelection) }
        : {}),
      ...(isRecord(raw.collabOptions)
        ? { collabOptions: structuredClone(raw.collabOptions) }
        : {}),
      ...(raw.hostCreateStarted === true ? { hostCreateStarted: true } : {}),
      ...(raw.hostCreated === true ? { hostCreated: true } : {}),
    };
  }

  return null;
}

function recordKey(record: Pick<DesktopRemoteOutboxRecord, 'kind' | 'sessionId' | 'clientId'>): string {
  return `${record.kind}\u0000${record.sessionId}\u0000${record.clientId}`;
}

function parseOutbox(raw: unknown): PersistedOutboxFile {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.records) ||
      typeof raw.nextSeq !== 'number' || !Number.isSafeInteger(raw.nextSeq) || raw.nextSeq < 1)
    throw new Error('Invalid desktop remote outbox');
  const records = raw.records.map(item => {
    const record = parseDesktopRemoteOutboxRecord(item);
    if (!record) throw new Error('Invalid stored outbox record');
    const payload = item.kind === 'message' ? item.queued : item.firstMessage;
    if (payload.attachments !== undefined && (!Array.isArray(payload.attachments) ||
      !payload.attachments.every((att: unknown) => sanitizeAttachment(att) && isRecord(att) &&
        [att.url, att.annotationSourceUrl].every(url => url === undefined || (typeof url === 'string' && url.length <= 2048)))))
      throw new Error('Invalid stored outbox attachments');
    return record;
  });
  return { version: 1, nextSeq: raw.nextSeq, records };
}

export interface FileSystemIdentity {
  dev: bigint;
  ino: bigint;
}

export interface StagedFileIdentity {
  draftsDirectory?: FileSystemIdentity;
  file?: FileSystemIdentity;
}

export interface CleanupDraftStagedFileOptions {
  profileRoot?: string;
  expectedOwnerDirectory?: FileSystemIdentity;
  expectedDraftsDirectory?: FileSystemIdentity;
  expectedStagedFile?: FileSystemIdentity;
}

/**
 * Comparison key for staged draft paths. Uses the same rules as the ownership
 * check (`sameResolvedPath`) so reference tracking and cleanup eligibility agree
 * on Windows, where paths are case-insensitive.
 */
export function draftStagedPathKey(
  stagedPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = path.resolve(stagedPath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sameResolvedPath(left: string, right: string): boolean {
  return draftStagedPathKey(left) === draftStagedPathKey(right);
}

function sameStatDeviceInode(
  a: Pick<fs.BigIntStats, 'dev' | 'ino'>,
  b: Pick<fs.BigIntStats, 'dev' | 'ino'>,
): boolean {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

export function isDraftStagedPathInOwner(
  stagedPath: string | undefined,
  ownerDirectory: string,
): boolean {
  if (!stagedPath) return false;
  const drafts = path.join(path.resolve(ownerDirectory), 'chat-attachments', 'drafts');
  return sameResolvedPath(path.dirname(path.resolve(stagedPath)), drafts);
}

export function captureDraftStagedFileIdentity(
  stagedPath: string | undefined,
  ownerDirectory: string,
): StagedFileIdentity | undefined {
  if (!stagedPath || !isDraftStagedPathInOwner(stagedPath, ownerDirectory)) return undefined;
  const resolvedOwner = path.resolve(ownerDirectory);
  const resolvedStaged = path.resolve(stagedPath);
  const chatAttachmentsStat = fs.lstatSync(path.join(resolvedOwner, 'chat-attachments'), {
    bigint: true,
    throwIfNoEntry: false,
  });
  const draftsStat = fs.lstatSync(path.join(resolvedOwner, 'chat-attachments', 'drafts'), {
    bigint: true,
    throwIfNoEntry: false,
  });
  const fileStat = fs.lstatSync(resolvedStaged, { bigint: true, throwIfNoEntry: false });
  if (
    !chatAttachmentsStat?.isDirectory() ||
    !chatAttachmentsStat.ino ||
    !draftsStat?.isDirectory() ||
    !draftsStat.ino ||
    !fileStat?.isFile() ||
    !fileStat.ino
  ) {
    return undefined;
  }
  return {
    draftsDirectory: { dev: draftsStat.dev, ino: draftsStat.ino },
    file: { dev: fileStat.dev, ino: fileStat.ino },
  };
}

export async function copyDraftStagedFile(params: {
  sourceFile: string;
  ownerDirectory: string;
  profileRoot?: string;
  fileName: string;
  assertScopeCurrent: () => void;
}): Promise<{ stagedPath: string; stagedIdentity: StagedFileIdentity }> {
  const resolvedOwner = path.resolve(params.ownerDirectory);
  const chatAttachmentsDir = path.join(resolvedOwner, 'chat-attachments');
  const draftsDir = path.join(chatAttachmentsDir, 'drafts');
  const destPath = path.join(draftsDir, params.fileName);
  if (
    !params.fileName ||
    params.fileName === '.' ||
    params.fileName === '..' ||
    path.basename(params.fileName) !== params.fileName ||
    !isDraftStagedPathInOwner(destPath, resolvedOwner)
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Draft attachments directory changed');
  }
  const existingChatStat = fs.lstatSync(chatAttachmentsDir, { bigint: true, throwIfNoEntry: false });
  if (existingChatStat && !existingChatStat.isDirectory()) {
    throwIpcError('PRECONDITION_FAILED', 'Draft attachments directory changed');
  }
  const existingDraftsStat = fs.lstatSync(draftsDir, { bigint: true, throwIfNoEntry: false });
  if (existingDraftsStat && !existingDraftsStat.isDirectory()) {
    throwIpcError('PRECONDITION_FAILED', 'Draft attachments directory changed');
  }
  await fsPromises.mkdir(draftsDir, { recursive: true, mode: 0o700 });
  params.assertScopeCurrent();
  const ownerStat = fs.lstatSync(resolvedOwner, { bigint: true, throwIfNoEntry: false });
  const chatStat = fs.lstatSync(chatAttachmentsDir, { bigint: true, throwIfNoEntry: false });
  const draftsStatBefore = fs.lstatSync(draftsDir, { bigint: true, throwIfNoEntry: false });
  if (
    !ownerStat?.isDirectory() ||
    !ownerStat.ino ||
    !chatStat?.isDirectory() ||
    !chatStat.ino ||
    !draftsStatBefore?.isDirectory() ||
    !draftsStatBefore.ino
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Draft attachments directory changed');
  }
  const pinRoot = params.profileRoot ? path.resolve(params.profileRoot) : resolvedOwner;
  let draftsPin: ReturnType<typeof pinDirectory>;
  try {
    draftsPin = pinDirectory(pinRoot, draftsDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'PRECONDITION_FAILED') {
      throwIpcError('PRECONDITION_FAILED', 'Draft attachments directory changed');
    }
    throw error;
  }
  let pinOpen = true;
  const closePin = () => {
    if (!pinOpen) return;
    pinOpen = false;
    draftsPin.close();
  };
  const pinnedDestPath = path.join(draftsPin.path, params.fileName);
  const isDestinationCurrent = (expectedFile: FileSystemIdentity): boolean => {
    const pinnedDestStat = fs.lstatSync(pinnedDestPath, { bigint: true, throwIfNoEntry: false });
    const ownerStatNow = fs.lstatSync(resolvedOwner, { bigint: true, throwIfNoEntry: false });
    const chatStatNow = fs.lstatSync(chatAttachmentsDir, { bigint: true, throwIfNoEntry: false });
    const draftsStatNow = fs.lstatSync(draftsDir, { bigint: true, throwIfNoEntry: false });
    const destStatNow = fs.lstatSync(destPath, { bigint: true, throwIfNoEntry: false });
    return Boolean(
      ownerStatNow?.isDirectory() &&
        sameStatDeviceInode(ownerStatNow, ownerStat) &&
        chatStatNow?.isDirectory() &&
        sameStatDeviceInode(chatStatNow, chatStat) &&
        draftsStatNow?.isDirectory() &&
        sameStatDeviceInode(draftsStatNow, draftsStatBefore) &&
        pinnedDestStat?.isFile() &&
        sameStatDeviceInode(pinnedDestStat, expectedFile) &&
        destStatNow?.isFile() &&
        sameStatDeviceInode(destStatNow, expectedFile),
    );
  };
  let fileIdentity: FileSystemIdentity | undefined;
  let sourceHandle: fsPromises.FileHandle | null = null;
  let destHandle: fsPromises.FileHandle | null = null;
  try {
    if (!sameStatDeviceInode(draftsPin.stat, draftsStatBefore)) {
      throwIpcError('PRECONDITION_FAILED', 'Draft attachments directory changed');
    }
    const openFlags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_WRONLY |
      (fs.constants.O_NOFOLLOW ?? 0);
    sourceHandle = await fsPromises.open(params.sourceFile, fs.constants.O_RDONLY);
    destHandle = await fsPromises.open(pinnedDestPath, openFlags, 0o600);
    const createdStat = fs.fstatSync(destHandle.fd, { bigint: true });
    if (!createdStat.isFile() || !createdStat.ino) {
      throwIpcError('PRECONDITION_FAILED', 'Draft attachments directory changed');
    }
    fileIdentity = { dev: createdStat.dev, ino: createdStat.ino };
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await destHandle.write(buffer, offset, bytesRead - offset);
        if (bytesWritten === 0) {
          throw new Error('Failed to write staged draft attachment');
        }
        offset += bytesWritten;
      }
    }
    if (process.platform !== 'win32') {
      await destHandle.chmod(0o600).catch(() => undefined);
    }
    params.assertScopeCurrent();
    if (!isDestinationCurrent(fileIdentity)) {
      throwIpcError('PRECONDITION_FAILED', 'Draft attachments directory changed');
    }
    const handleToClose = destHandle;
    destHandle = null;
    await handleToClose.close();
    const sourceToClose = sourceHandle;
    sourceHandle = null;
    await sourceToClose.close();
    closePin();
    return {
      stagedPath: destPath,
      stagedIdentity: {
        draftsDirectory: { dev: draftsStatBefore.dev, ino: draftsStatBefore.ino },
        file: fileIdentity,
      },
    };
  } catch (err) {
    if (destHandle) {
      await destHandle.close().catch(() => undefined);
      destHandle = null;
    }
    if (sourceHandle) {
      await sourceHandle.close().catch(() => undefined);
      sourceHandle = null;
    }
    if (fileIdentity) {
      try {
        const pinnedTargetStat = fs.lstatSync(pinnedDestPath, {
          bigint: true,
          throwIfNoEntry: false,
        });
        if (
          pinnedTargetStat?.isFile() &&
          sameStatDeviceInode(pinnedTargetStat, fileIdentity)
        ) {
          fs.unlinkSync(pinnedDestPath);
        }
      } catch {
      }
    }
    closePin();
    throw err;
  } finally {
    if (destHandle) {
      await destHandle.close().catch(() => undefined);
    }
    if (sourceHandle) {
      await sourceHandle.close().catch(() => undefined);
    }
    closePin();
  }
}

function readPinnedOutboxText(ownerPinPath: string): string | null {
  const outboxPath = path.join(ownerPinPath, 'desktop-remote-outbox.json');
  const stat = fs.lstatSync(outboxPath, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Invalid desktop remote outbox');
  let fd: number;
  try {
    fd = fs.openSync(outboxPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const openedStat = fs.fstatSync(fd, { bigint: true });
    if (!openedStat.isFile() || !sameStatDeviceInode(openedStat, stat)) {
      throw new Error('Invalid desktop remote outbox');
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function cleanupDraftStagedFile(
  stagedPath: string | undefined,
  ownerDirectory: string,
  options?: CleanupDraftStagedFileOptions,
): void {
  if (!stagedPath) return;
  const resolvedOwner = path.resolve(ownerDirectory);
  const resolvedStaged = path.resolve(stagedPath);
  const drafts = path.join(resolvedOwner, 'chat-attachments', 'drafts');
  if (!isDraftStagedPathInOwner(resolvedStaged, resolvedOwner)) return;
  const ownerStat = fs.lstatSync(resolvedOwner, { bigint: true, throwIfNoEntry: false });
  if (!ownerStat || !ownerStat.isDirectory() || !ownerStat.ino) return;
  if (
    options?.expectedOwnerDirectory &&
    !sameStatDeviceInode(ownerStat, options.expectedOwnerDirectory)
  ) {
    return;
  }
  const chatAttachmentsStat = fs.lstatSync(path.join(resolvedOwner, 'chat-attachments'), {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (!chatAttachmentsStat || !chatAttachmentsStat.isDirectory() || !chatAttachmentsStat.ino) return;
  const draftsStat = fs.lstatSync(drafts, { bigint: true, throwIfNoEntry: false });
  if (!draftsStat || !draftsStat.isDirectory() || !draftsStat.ino) return;
  if (
    options?.expectedDraftsDirectory &&
    !sameStatDeviceInode(draftsStat, options.expectedDraftsDirectory)
  ) {
    return;
  }

  const pinRoot = options?.profileRoot ? path.resolve(options.profileRoot) : resolvedOwner;
  let ownerPin: ReturnType<typeof pinDirectory>;
  try {
    ownerPin = pinDirectory(pinRoot, resolvedOwner);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'PRECONDITION_FAILED') return;
    throw error;
  }
  let draftsPin: ReturnType<typeof pinDirectory> | null = null;
  try {
    if (!sameStatDeviceInode(ownerPin.stat, ownerStat)) return;
    if (
      options?.expectedOwnerDirectory &&
      !sameStatDeviceInode(ownerPin.stat, options.expectedOwnerDirectory)
    ) {
      return;
    }
    const pinnedChatStat = fs.lstatSync(path.join(ownerPin.path, 'chat-attachments'), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!pinnedChatStat || !pinnedChatStat.isDirectory() || !pinnedChatStat.ino) return;
    const pinnedDraftsStat = fs.lstatSync(path.join(ownerPin.path, 'chat-attachments', 'drafts'), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!pinnedDraftsStat || !pinnedDraftsStat.isDirectory() || !pinnedDraftsStat.ino) return;
    if (
      options?.expectedDraftsDirectory &&
      !sameStatDeviceInode(pinnedDraftsStat, options.expectedDraftsDirectory)
    ) {
      return;
    }

    let physicalDrafts: string;
    try {
      physicalDrafts = fs.realpathSync.native(drafts);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const stagedBaseName = path.basename(resolvedStaged);
    const physicalStaged = path.join(physicalDrafts, stagedBaseName);

    const outboxText = readPinnedOutboxText(ownerPin.path);
    if (outboxText !== null) {
      const raw = JSON.parse(outboxText);
      for (const record of parseOutbox(raw).records) {
        const input = record.kind === 'message' ? record.queued : record.firstMessage;
        if (
          input.attachments?.some(
            file =>
              file.path &&
              (sameResolvedPath(file.path, resolvedStaged) ||
                sameResolvedPath(file.path, physicalStaged)),
          )
        ) {
          return;
        }
      }
    }

    try {
      draftsPin = pinDirectory(pinRoot, drafts);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'PRECONDITION_FAILED') return;
      throw error;
    }
    if (!sameStatDeviceInode(draftsPin.stat, pinnedDraftsStat)) return;
    if (
      options?.expectedDraftsDirectory &&
      !sameStatDeviceInode(draftsPin.stat, options.expectedDraftsDirectory)
    ) {
      return;
    }
    const pinnedStaged = path.join(draftsPin.path, stagedBaseName);
    const targetStat = fs.lstatSync(pinnedStaged, { bigint: true, throwIfNoEntry: false });
    if (!targetStat || !targetStat.isFile()) return;
    if (
      options?.expectedStagedFile &&
      !sameStatDeviceInode(targetStat, options.expectedStagedFile)
    ) {
      return;
    }
    try {
      fs.unlinkSync(pinnedStaged);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  } finally {
    draftsPin?.close();
    ownerPin.close();
  }
}

export function outboxMediaUrls(raw: unknown): Set<string> {
  const urls = new Set<string>();
  for (const rec of parseOutbox(raw).records)
    collectMediaUrlsFromPayload(rec.kind === 'message' ? rec.queued : rec.firstMessage, urls);
  return urls;
}

function normalizeFile(raw: PersistedOutboxFile, nowMs: number): { state: PersistedOutboxFile; dirty: boolean } {
  let dirty = false;
  let maxSeq = 0;
  const dedup = new Map<string, DesktopRemoteOutboxRecord>();
  for (const parsed of raw.records) {
    if (nowMs - parsed.updatedAt > DESKTOP_REMOTE_OUTBOX_TTL_MS) {
      dirty = true;
      continue;
    }
    if (parsed.localSeq > maxSeq) maxSeq = parsed.localSeq;
    dedup.set(recordKey(parsed), parsed);
  }
  const records = [...dedup.values()].sort((a, b) => a.localSeq - b.localSeq);
  const rawNextSeq = readFiniteNumber(raw.nextSeq) ?? 1;
  const nextSeq = Math.max(rawNextSeq, maxSeq + 1, 1);
  if (nextSeq !== rawNextSeq) dirty = true;
  return { state: { version: 1, nextSeq, records }, dirty };
}

function collectMediaUrlsFromPayload(
  payload: DesktopRemoteOutboxMessagePayload,
  target: Set<string>,
): void {
  for (const att of payload.attachments ?? []) {
    if (att.url && isValidComposerDraftBlobUrl(att.url)) target.add(att.url);
    if (att.annotationSourceUrl && isValidComposerDraftBlobUrl(att.annotationSourceUrl)) {
      target.add(att.annotationSourceUrl);
    }
  }
}

function changed(): never { return throwIpcError('PRECONDITION_FAILED', 'Outbox identity changed'); }
function same(a: fs.BigIntStats, b: fs.BigIntStats) {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}
function version(stat: fs.BigIntStats | undefined) {
  return stat && [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}
function accountRoot(dir: string) {
  const stat = fs.lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || !stat.ino || path.relative(dir, fs.realpathSync.native(dir)) !== '' ||
      !path.isAbsolute(dir) || path.normalize(dir) !== dir) changed();
  return stat;
}
function fileAt(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || !stat.ino || stat.nlink !== 1n)) changed();
  return stat;
}
function checkedOpen(file: string, flags: number) {
  const noFollow = fs.constants.O_NOFOLLOW;
  if (!noFollow && process.platform !== 'win32') changed();
  return fs.openSync(file, flags | (noFollow ?? 0), 0o600);
}
export function bindOutboxFile(filePath: string) {
  const dir = path.dirname(filePath), root = accountRoot(dir);
  const checkRoot = () => { if (!same(root, accountRoot(dir))) changed(); };
  function withDisk<T>(operation: (disk: ReturnType<typeof openPinnedQueue>) => T) {
    checkRoot();
    const pin = pinDirectory(dir, dir);
    try {
      if (!same(pin.stat, root)) changed();
      return operation(openPinnedQueue(path.join(pin.path, path.basename(filePath)), checkRoot));
    } finally { pin.close(); }
  }
  return {
    checkRoot,
    async readAsync() {
      checkRoot();
      const pin = pinDirectory(dir, dir);
      try {
        if (!same(pin.stat, root)) changed();
        const file = path.join(pin.path, path.basename(filePath));
        const expected = version(fileAt(file));
        if (!expected) return { expected, raw: emptyFile() };
        const handle = await fsPromises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        try {
          if (version(await handle.stat({ bigint: true })) !== expected) changed();
          const bytes = await fsPromises.readFile(handle, 'utf8');
          checkRoot();
          if (version(fileAt(file)) !== expected || version(await handle.stat({ bigint: true })) !== expected) changed();
          return { expected, raw: JSON.parse(bytes) as PersistedOutboxFile };
        } finally { await handle.close(); }
      } finally { pin.close(); }
    },
    read: () => withDisk(disk => disk.read()),
    publish: (expected: string | undefined, state: PersistedOutboxFile, check: () => void) =>
      withDisk(disk => disk.publish(expected, state, check)),
  };
}
function openPinnedQueue(file: string, checkRoot: () => void) {
  function checkFile(expected: string | undefined) {
    checkRoot();
    if (version(fileAt(file)) !== expected) changed();
  }
  function read(): { expected: string | undefined; raw: PersistedOutboxFile } {
    checkRoot();
    const expected = version(fileAt(file));
    if (expected === undefined) return { expected, raw: { version: 1, nextSeq: 1, records: [] } };
    const fd = checkedOpen(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      if (version(fs.fstatSync(fd, { bigint: true })) !== expected) changed();
      checkFile(expected);
      const bytes = fs.readFileSync(fd, 'utf8');
      checkFile(expected);
      return { expected, raw: JSON.parse(bytes) as PersistedOutboxFile };
    } finally { fs.closeSync(fd); }
  }
  function publish(expected: string | undefined, state: PersistedOutboxFile, checkWrite: () => void) {
    const payload = JSON.stringify(state);
    const tmp = file + '.' + randomUUID() + '.tmp';
    const check = () => { checkWrite(); checkFile(expected); };
    check();
    const fd = checkedOpen(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
    let owned: fs.BigIntStats | undefined;
    function checkTemp() {
      const current = fileAt(tmp);
      if (!owned || !current || !same(owned, current)) changed();
    }
    try {
      try {
        owned = fs.fstatSync(fd, { bigint: true });
        check(); checkTemp();
        fs.writeFileSync(fd, payload);
      } finally { fs.closeSync(fd); }
      check(); checkTemp();
      replacePinnedSibling(tmp, file, owned!.ino, true);
      checkRoot();
      const installed = fileAt(file);
      if (!installed || !same(owned, installed)) changed();
    } catch (primary) {
      try {
        checkRoot();
        if (fileAt(tmp)) { checkTemp(); fs.unlinkSync(tmp); }
      } catch (cleanup) {
        throw new AggregateError([primary, cleanup], primary instanceof Error ? primary.message : 'Outbox publish failed', { cause: primary });
      }
      throw primary;
    }
  }
  return { read, publish, checkRoot };
}

const pendingOutboxOperations = new Map<string, Promise<void>>();

export function serializeOutboxOperation<T>(file: string, work: () => Promise<T>) {
  const previous = pendingOutboxOperations.get(file) ?? Promise.resolve();
  const result = previous.then(work);
  const settled = result.then(() => {}, () => {});
  pendingOutboxOperations.set(file, settled);
  return result.finally(() => {
    if (pendingOutboxOperations.get(file) === settled) pendingOutboxOperations.delete(file);
  });
}

export function createDesktopRemoteOutboxStore(deps: DesktopRemoteOutboxStoreDeps) {
  const now = deps.now ?? Date.now;

  type Target = {
    scope: string; filePath: string; logicalPath: string; logicalRoot: string; physicalRoot: string; ancestor: string; identity: fs.BigIntStats;
    disk?: ReturnType<typeof bindOutboxFile>; expected?: string;
  };

  function currentScope(): Target {
    if (deps.isBoundaryPending?.()) throwIpcError('PRECONDITION_FAILED', 'Account boundary is changing');
    const logicalPath = deps.resolveFilePath();
    const dir = path.dirname(logicalPath);
    let root = deps.resolveProfileRoot?.() ?? path.dirname(dir);
    if (!deps.resolveProfileRoot) {
      while (!fs.lstatSync(root, { bigint: true, throwIfNoEntry: false })) {
        const parent = path.dirname(root);
        if (parent === root) changed();
        root = parent;
      }
    }
    const relative = path.relative(root, dir);
    if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) changed();
    const physical = fs.realpathSync.native(root);
    const filePath = path.join(physical, relative, path.basename(logicalPath));
    let ancestor = path.dirname(filePath);
    while (!fs.lstatSync(ancestor, { bigint: true, throwIfNoEntry: false })) ancestor = path.dirname(ancestor);
    return { scope: deps.resolveOwnerScope(), filePath, logicalPath, logicalRoot: root, physicalRoot: physical, ancestor, identity: accountRoot(ancestor),
      disk: ancestor === path.dirname(filePath) ? bindOutboxFile(filePath) : undefined };
  }

  function assertScopeCurrent(target: Target): void {
    if (deps.isBoundaryPending?.() || deps.resolveOwnerScope() !== target.scope || deps.resolveFilePath() !== target.logicalPath)
      throwIpcError('PRECONDITION_FAILED', 'Account boundary changed during remote outbox operation');
    if (fs.realpathSync.native(target.logicalRoot) !== target.physicalRoot || !same(target.identity, accountRoot(target.ancestor))) changed();
    target.disk?.checkRoot();
  }

  function runSerial<T>(target: ReturnType<typeof currentScope>, fn: (beforePublish?: () => void) => Promise<T>): Promise<T> {
    const run = () => deps.withMediaLock ? deps.withMediaLock(fn) : fn();
    const next = serializeOutboxOperation(target.filePath, run);
    return next.then(value => {
      assertScopeCurrent(target);
      return value;
    });
  }

  async function loadLocked(target: Target) {
    assertScopeCurrent(target);
    if (!target.disk && fs.existsSync(path.dirname(target.filePath))) target.disk = bindOutboxFile(target.filePath);
    const snapshot = await target.disk?.readAsync();
    target.expected = snapshot?.expected;
    return normalizeFile(snapshot ? parseOutbox(snapshot.raw) : emptyFile(), now());
  }

  function publish(target: Target, state: PersistedOutboxFile, beforePublish?: () => void) {
    const check = () => assertScopeCurrent(target);
    check();
    beforePublish?.();
    check();
    if (!target.disk) {
      let current = target.ancestor;
      let identity = target.identity;
      for (const segment of path.relative(current, path.dirname(target.filePath)).split(path.sep)) {
        check();
        const parent = pinDirectory(target.ancestor, current);
        try {
          if (!same(parent.stat, identity)) changed();
          const child = path.join(parent.path, segment);
          try { fs.mkdirSync(child, { mode: 0o700 }); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          }
          identity = fs.lstatSync(child, { bigint: true });
        } finally { parent.close(); }
        current = path.join(current, segment);
        if (!same(identity, accountRoot(current))) changed();
      }
      target.disk = bindOutboxFile(target.filePath);
    }
    target.disk.publish(target.expected, state, check);
  }

  async function list(): Promise<DesktopRemoteOutboxRecord[]> {
    const target = currentScope();
    return runSerial(target, async beforePublish => {
      assertScopeCurrent(target);
      const { state, dirty } = await loadLocked(target);
      assertScopeCurrent(target);
      if (dirty) await publish(target, state, beforePublish);
      return state.records.map((rec) => structuredClone(rec));
    });
  }

  async function upsert(rawRecord: unknown): Promise<DesktopRemoteOutboxRecord> {
    const parsed = parseDesktopRemoteOutboxRecord(rawRecord);
    if (!parsed) throwIpcError('INVALID_PARAMS', 'invalid desktop remote outbox record');
    const target = currentScope();
    return runSerial(target, async beforePublish => {
      assertScopeCurrent(target);
      const { state } = await loadLocked(target);
      assertScopeCurrent(target);
      const urls = new Set<string>();
      collectMediaUrlsFromPayload(parsed.kind === 'message' ? parsed.queued : parsed.firstMessage, urls);
      for (const url of urls) deps.assertMediaAvailable?.(url);
      const key = recordKey(parsed);
      const idx = state.records.findIndex((rec) => recordKey(rec) === key);
      const localSeq =
        idx >= 0
          ? state.records[idx]!.localSeq
          : parsed.localSeq > 0
            ? parsed.localSeq
            : state.nextSeq++;
      if (localSeq >= state.nextSeq) state.nextSeq = localSeq + 1;
      const stored: DesktopRemoteOutboxRecord = {
        ...parsed,
        localSeq,
        updatedAt: now(),
      };
      if (idx >= 0) state.records[idx] = stored;
      else state.records.push(stored);
      state.records.sort((a, b) => a.localSeq - b.localSeq);
      await publish(target, state, beforePublish);
      return structuredClone(stored);
    });
  }

  async function remove(params: {
    sessionId: string;
    clientId: string;
    kind?: 'message' | 'creation';
  }): Promise<boolean> {
    const sessionId = readNonEmptyString(
      params?.sessionId,
      DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
    );
    const clientId = readNonEmptyString(
      params?.clientId,
      DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
    );
    if (!sessionId || !clientId) throwIpcError('INVALID_PARAMS', 'sessionId and clientId required');
    const target = currentScope();
    return runSerial(target, async beforePublish => {
      assertScopeCurrent(target);
      const { state, dirty } = await loadLocked(target);
      assertScopeCurrent(target);
      const before = state.records.length;
      state.records = state.records.filter((rec) => {
        if (rec.sessionId !== sessionId || rec.clientId !== clientId) return true;
        if (params.kind && rec.kind !== params.kind) return true;
        return false;
      });
      const removed = state.records.length !== before;
      if (removed || dirty) await publish(target, state, beforePublish);
      return removed;
    });
  }

  async function removeSession(sessionIdRaw: unknown): Promise<number> {
    const sessionId = readNonEmptyString(
      sessionIdRaw,
      DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
    );
    if (!sessionId) throwIpcError('INVALID_PARAMS', 'sessionId required');
    const target = currentScope();
    return runSerial(target, async beforePublish => {
      assertScopeCurrent(target);
      const { state, dirty } = await loadLocked(target);
      assertScopeCurrent(target);
      const before = state.records.length;
      state.records = state.records.filter((rec) => rec.sessionId !== sessionId);
      const removed = before - state.records.length;
      if (removed > 0 || dirty) await publish(target, state, beforePublish);
      return removed;
    });
  }

  function getAllProtectedMediaUrlsSync(): string[] {
    const target = currentScope();
    try {
      return target.disk ? [...outboxMediaUrls(target.disk.read().raw)] : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  return {
    list,
    upsert,
    remove,
    removeSession,
    getAllProtectedMediaUrlsSync,
  };
}

export type DesktopRemoteOutboxStoreService = ReturnType<typeof createDesktopRemoteOutboxStore>;
