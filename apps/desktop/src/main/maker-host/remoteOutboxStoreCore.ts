import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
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
}

export interface DesktopRemoteOutboxMessageRecord {
  kind: 'message';
  id: string;
  deviceId: string;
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

export function cleanupDraftStagedFile(stagedPath: string | undefined, ownerDirectory: string): void {
  if (!stagedPath) return;
  const drafts = path.join(ownerDirectory, 'chat-attachments', 'drafts');
  if (path.dirname(path.resolve(stagedPath)) !== drafts) return;
  const physicalOwner = fs.realpathSync(ownerDirectory);
  if (fs.realpathSync(drafts) !== path.join(physicalOwner, 'chat-attachments', 'drafts')) return;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ownerDirectory, 'desktop-remote-outbox.json'), 'utf8'));
    for (const record of parseOutbox(raw).records) {
      const input = record.kind === 'message' ? record.queued : record.firstMessage;
      if (input.attachments?.some(file => file.path && path.resolve(file.path) === path.resolve(stagedPath))) return;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  fs.rmSync(stagedPath, { force: true });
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

async function atomicWriteJson(filePath: string, payload: PersistedOutboxFile, assertCurrent: () => void): Promise<void> {
  const dir = path.dirname(filePath);
  await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await fsPromises.writeFile(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    assertCurrent();
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    await fsPromises.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export function createDesktopRemoteOutboxStore(deps: DesktopRemoteOutboxStoreDeps) {
  const now = deps.now ?? Date.now;

  let serialChain: Promise<unknown> = Promise.resolve();

  function currentScope(): { scope: string; filePath: string } {
    if (deps.isBoundaryPending?.()) {
      throwIpcError('PRECONDITION_FAILED', 'Account boundary is changing');
    }
    return {
      scope: deps.resolveOwnerScope(),
      filePath: deps.resolveFilePath(),
    };
  }

  function assertScopeCurrent(expected: { scope: string; filePath: string }): void {
    const active = currentScope();
    if (active.scope !== expected.scope || active.filePath !== expected.filePath) {
      throwIpcError('PRECONDITION_FAILED', 'Account boundary changed during remote outbox operation');
    }
  }

  function runSerial<T>(target: ReturnType<typeof currentScope>, fn: (beforePublish?: () => void) => Promise<T>): Promise<T> {
    const run = () => deps.withMediaLock ? deps.withMediaLock(fn) : fn();
    const next = serialChain.then(run, run);
    serialChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next.then(value => {
      assertScopeCurrent(target);
      return value;
    });
  }

  async function loadLocked(target: { scope: string; filePath: string }) {
    let raw: PersistedOutboxFile;
    try {
      raw = parseOutbox(JSON.parse(await fsPromises.readFile(target.filePath, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      raw = emptyFile();
    }
    assertScopeCurrent(target);
    return normalizeFile(raw, now());
  }

  function publish(target: ReturnType<typeof currentScope>, state: PersistedOutboxFile, beforePublish?: () => void) {
    return atomicWriteJson(target.filePath, state, () => {
      assertScopeCurrent(target);
      beforePublish?.();
    });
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
      return [...outboxMediaUrls(JSON.parse(fs.readFileSync(target.filePath, 'utf8')))];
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
