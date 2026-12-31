import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type {
  DesktopRemoteOutboxAttachment,
  DesktopRemoteOutboxCreationRecord,
  DesktopRemoteOutboxDeliveryMode,
  DesktopRemoteOutboxMessagePayload,
  DesktopRemoteOutboxMessageRecord,
  DesktopRemoteOutboxRecord,
} from '../../main/maker-host/remoteOutboxStoreCore';
import {
  DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  DESKTOP_REMOTE_OUTBOX_MAX_DEVICE_ID_LENGTH,
  DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  isValidDesktopRemoteOutboxClientId,
  isValidDesktopRemoteOutboxSessionId,
  normalizeDesktopRemoteOutboxId,
  stopDesktopRemoteOutboxMessage,
} from '../../shared/desktopRemoteOutboxContract';
import type { AttachedFile, FileCategory } from '@/lib/fileTypes';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';

const log = createLogger('desktopRemoteOutbox');

export interface DesktopRemoteOutboxHandlers {
  onCreationCompleted?: (sessionId: string) => void;
  onRehydrateCreation?: (record: DesktopRemoteOutboxCreationRecord) => void;
  onRehydrateMessage?: (record: DesktopRemoteOutboxMessageRecord) => void;
  onMessageMaybeDelivered?: (sessionId: string, clientId: string) => void;
}

interface PendingRemovalState {
  token: number;
  status: 'in-flight' | 'failed';
  retryRequested: boolean;
}

interface PendingSessionRemovalState extends PendingRemovalState {
  removedMessageKeys: Set<string>;
}

const pendingCreations = new Map<string, DesktopRemoteOutboxCreationRecord>();
const failedCreationRemovals = new Map<string, { clientId: string; deviceId: string }>();
const replacementWrites = new Set<DesktopRemoteOutboxCreationRecord>();
const creationWaiters = new Map<string, Set<() => void>>();
const persistedMessagesByKey = new Map<string, DesktopRemoteOutboxMessageRecord>();
const pendingMessageRemovals = new Map<string, PendingRemovalState>();
const pendingSessionRemovals = new Map<string, PendingSessionRemovalState>();
const sessionsStoppedBeforeHydration = new Map<string, Set<string>>();
const savedStoppedMessages = new WeakSet<DesktopRemoteOutboxMessageRecord>();
const stoppedMessageWrites = new Map<string, Promise<void>>();
let handlers: DesktopRemoteOutboxHandlers = {};
let nextLocalSeq = 1;
let nextRemovalToken = 1;
let hydratedOwnerId: string | null | undefined;
let hydrationState: 'idle' | 'hydrating' | 'hydrated' = 'idle';
let hydrationEpoch = 0;
let removedCreationsDuringHydration: Map<string, Set<string>> | null = null;
let removedMessagesDuringHydration: Set<string> | null = null;
let removedSessionsDuringHydration: Set<string> | null = null;

export function isRemoteOutboxPersistenceAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.electronAPI?.remoteOutbox);
}

export function toOutboxAttachments(
  files?: readonly AttachedFile[],
): DesktopRemoteOutboxAttachment[] | undefined {
  if (!files || files.length === 0) return undefined;
  return files.map((file) => ({
    id: file.id,
    name: file.name,
    path: file.path,
    ext: file.ext,
    size: file.size,
    category: file.category,
    mimeType: file.mimeType,
    ...(file.url ? { url: file.url } : {}),
    ...(file.originalName ? { originalName: file.originalName } : {}),
    ...(file.annotated ? { annotated: true } : {}),
    ...(file.baseAnnotated ? { baseAnnotated: true } : {}),
    ...(file.annotationSourceUrl ? { annotationSourceUrl: file.annotationSourceUrl } : {}),
    ...(file.annotationStrokes ? { annotationStrokes: [...file.annotationStrokes] } : {}),
    ...(file.annotationRegions ? { annotationRegions: [...file.annotationRegions] } : {}),
    ...(file.annotationCrop ? { annotationCrop: file.annotationCrop } : {}),
    ...(file.cacheUrlShared ? { cacheUrlShared: true } : {}),
    ...(file.stagedPathShared ? { stagedPathShared: true } : {}),
    ...(file.remoteTargetDeviceId ? { remoteTargetDeviceId: file.remoteTargetDeviceId } : {}),
    ...(file.remoteMediaUrl ? { remoteMediaUrl: file.remoteMediaUrl } : {}),
    ...(file.remoteStagedPath ? { remoteStagedPath: file.remoteStagedPath } : {}),
  }));
}

export function fromOutboxAttachments(
  attachments?: readonly DesktopRemoteOutboxAttachment[],
): AttachedFile[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map((att) => {
    const category: FileCategory =
      att.category === 'image' ||
      att.category === 'pdf' ||
      att.category === 'text' ||
      att.category === 'office'
        ? att.category
        : 'file';
    return {
      id: att.id,
      name: att.name,
      path: att.path,
      ext: att.ext,
      size: att.size,
      category,
      mimeType: att.mimeType,
      ...(att.url ? { url: att.url } : {}),
      ...(att.originalName ? { originalName: att.originalName } : {}),
      ...(att.annotated ? { annotated: true } : {}),
      ...(att.baseAnnotated ? { baseAnnotated: true } : {}),
      ...(att.annotationSourceUrl ? { annotationSourceUrl: att.annotationSourceUrl } : {}),
      ...(att.annotationStrokes
        ? { annotationStrokes: att.annotationStrokes as AttachedFile['annotationStrokes'] }
        : {}),
      ...(att.annotationRegions
        ? { annotationRegions: att.annotationRegions as AttachedFile['annotationRegions'] }
        : {}),
      ...(att.annotationCrop
        ? { annotationCrop: att.annotationCrop as AttachedFile['annotationCrop'] }
        : {}),
      ...(att.cacheUrlShared ? { cacheUrlShared: true } : {}),
      ...(att.stagedPathShared ? { stagedPathShared: true } : {}),
      ...(att.remoteTargetDeviceId ? { remoteTargetDeviceId: att.remoteTargetDeviceId } : {}),
      ...(att.remoteMediaUrl ? { remoteMediaUrl: att.remoteMediaUrl } : {}),
      ...(att.remoteStagedPath ? { remoteStagedPath: att.remoteStagedPath } : {}),
    };
  });
}

function allocSeq(): number {
  const seq = nextLocalSeq;
  nextLocalSeq += 1;
  return seq;
}

function creationRecordId(sessionId: string): string {
  return `creation:${sessionId}`;
}

function messageRecordId(clientId: string): string {
  return `message:${clientId}`;
}

function messageRecordKey(sessionId: string, clientId: string): string {
  return `${sessionId}\u0000${clientId}`;
}

export function isDesktopRemoteOutboxHydrated(): boolean {
  return hydrationState === 'hydrated';
}

function hasPendingMessageRemovalForSession(sessionId: string): boolean {
  const sessionKeyPrefix = `${sessionId}\u0000`;
  for (const key of pendingMessageRemovals.keys()) {
    if (key.startsWith(sessionKeyPrefix)) return true;
  }
  return false;
}

export function hasPersistedRemoteOutboxMessage(sessionId: string, clientId: string): boolean {
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  const normalizedClientId = normalizeDesktopRemoteOutboxId(
    clientId,
    DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  );
  if (!normalizedSessionId || !normalizedClientId) return false;
  const key = messageRecordKey(normalizedSessionId, normalizedClientId);
  return persistedMessagesByKey.has(key) || pendingMessageRemovals.has(key);
}

export function hasPersistedRemoteOutboxSession(sessionId: string): boolean {
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  if (!normalizedSessionId) return false;
  if (
    pendingCreations.has(normalizedSessionId) ||
    pendingCreations.has(sessionId) ||
    pendingSessionRemovals.has(normalizedSessionId)
  ) {
    return true;
  }
  const sessionKeyPrefix = `${normalizedSessionId}\u0000`;
  for (const key of persistedMessagesByKey.keys()) {
    if (key.startsWith(sessionKeyPrefix)) return true;
  }
  return hasPendingMessageRemovalForSession(normalizedSessionId);
}

export function trackPersistedRemoteOutboxMessage(record: DesktopRemoteOutboxMessageRecord): void {
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    record.sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  const normalizedClientId = normalizeDesktopRemoteOutboxId(
    record.clientId,
    DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  );
  if (!normalizedSessionId || !normalizedClientId) return;
  const key = messageRecordKey(normalizedSessionId, normalizedClientId);
  if (!persistedMessagesByKey.has(key)) {
    persistedMessagesByKey.set(key, record);
  }
}

function wakeWaitersForSession(sessionId: string): void {
  const set = creationWaiters.get(sessionId);
  if (!set) return;
  creationWaiters.delete(sessionId);
  for (const wake of set) {
    try {
      wake();
    } catch {
    }
  }
}

export function registerDesktopRemoteOutboxHandlers(
  next: Partial<DesktopRemoteOutboxHandlers>,
): void {
  handlers = { ...handlers, ...next };
}

export function isRemoteCreationBlockingSend(sessionId: string): boolean {
  return pendingCreations.has(sessionId);
}

export function hasPendingRemoteCreation(sessionId: string): boolean {
  return getPendingRemoteCreation(sessionId) !== undefined;
}

export function getPendingRemoteCreation(
  sessionId: string,
): DesktopRemoteOutboxCreationRecord | undefined {
  const record = pendingCreations.get(sessionId);
  return record?.state === 'failed' ? undefined : record;
}

export async function recordPendingRemoteCreation(input: {
  deviceId: string;
  deviceName: string;
  sessionId: string;
  clientId: string;
  title: string;
  createArgs: Record<string, unknown>;
  firstMessage: DesktopRemoteOutboxMessagePayload;
  worktree?: DesktopRemoteOutboxCreationRecord['worktree'];
  collabOptions?: Record<string, unknown>;
  hostCreateStarted?: boolean;
}): Promise<DesktopRemoteOutboxCreationRecord> {
  const now = Date.now();
  const existing = pendingCreations.get(input.sessionId);
  const record: DesktopRemoteOutboxCreationRecord = {
    kind: 'creation',
    id: creationRecordId(input.sessionId),
    deviceId: input.deviceId,
    deviceName: input.deviceName,
    sessionId: input.sessionId,
    clientId: input.clientId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    localSeq: existing?.localSeq ?? allocSeq(),
    state: 'queued',
    title: input.title,
    createArgs: input.createArgs,
    firstMessage: input.firstMessage,
    ...(input.worktree ? { worktree: input.worktree } : {}),
    ...(input.collabOptions ? { collabOptions: input.collabOptions } : {}),
    ...(input.hostCreateStarted || existing?.hostCreateStarted ? { hostCreateStarted: true } : {}),
  };
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    input.sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  if (normalizedSessionId) {
    const pendingSession = pendingSessionRemovals.get(normalizedSessionId);
    if (pendingSession) {
      pendingSession.retryRequested = false;
    }
  }
  if (!isRemoteOutboxPersistenceAvailable() ||
      !isValidDesktopRemoteOutboxSessionId(input.sessionId) ||
      !isValidDesktopRemoteOutboxClientId(input.clientId)) {
    throw new Error('Remote outbox persistence unavailable');
  }
  const epoch = hydrationEpoch;
  const owner = getDataOwnerGeneration();
  const removal = failedCreationRemovals.get(input.sessionId);
  if (removal && removal.deviceId === input.deviceId) {
    await window.electronAPI!.remoteOutbox!.remove({
      sessionId: input.sessionId, clientId: removal.clientId, kind: 'creation',
    });
    if (epoch !== hydrationEpoch || !isDataOwnerGenerationCurrent(owner)) throw new Error('Remote outbox owner changed');
    if (failedCreationRemovals.get(input.sessionId) === removal) failedCreationRemovals.delete(input.sessionId);
  }
  if (existing?.state === 'failed') replacementWrites.add(record);
  try {
    await window.electronAPI!.remoteOutbox!.upsert(record);
    if (epoch !== hydrationEpoch || !isDataOwnerGenerationCurrent(owner)) throw new Error('Remote outbox owner changed');
    pendingCreations.set(input.sessionId, record);
    return record;
  } finally {
    replacementWrites.delete(record);
  }
}

export function updatePendingRemoteCreationAttachments(
  sessionId: string,
  files: readonly AttachedFile[],
): void {
  const existing = pendingCreations.get(sessionId);
  if (!existing) return;
  const updated: DesktopRemoteOutboxCreationRecord = {
    ...existing,
    updatedAt: Date.now(),
    firstMessage: {
      ...existing.firstMessage,
      attachments: toOutboxAttachments(files),
    },
  };
  pendingCreations.set(sessionId, updated);
  if (updated.state === 'failed') {
    persistFailedCreation(updated);
  } else if (isRemoteOutboxPersistenceAvailable()) {
    void window.electronAPI!.remoteOutbox!.upsert(updated).catch((err) => {
      log.warn('remote outbox update creation attachments failed', err);
    });
  }
}

export function updatePendingRemoteCreationWorktree(
  sessionId: string,
  update: {
    createdPath: string;
    recoveryKey: string;
    createdAt?: number;
    createArgs?: Record<string, unknown>;
  },
): void {
  const existing = getPendingRemoteCreation(sessionId);
  if (!existing) return;
  const nextCreateArgs = update.createArgs
    ? { ...update.createArgs, workingDir: update.createdPath }
    : { ...existing.createArgs, workingDir: update.createdPath };
  const updated: DesktopRemoteOutboxCreationRecord = {
    ...existing,
    updatedAt: Date.now(),
    createArgs: nextCreateArgs,
    firstMessage: {
      ...existing.firstMessage,
      workingDir: update.createdPath,
    },
    worktree: {
      enabled: true,
      workingDir: existing.worktree?.workingDir ?? update.createdPath,
      ...(existing.worktree?.baseRepo ? { baseRepo: existing.worktree.baseRepo } : {}),
      ...(existing.worktree?.sourceBranch ? { sourceBranch: existing.worktree.sourceBranch } : {}),
      ...(existing.worktree?.name ? { name: existing.worktree.name } : {}),
      ...(existing.worktree?.supportsRecoveryKeyDiscard
        ? { supportsRecoveryKeyDiscard: true }
        : {}),
      recoveryKey: update.recoveryKey,
      createdPath: update.createdPath,
      ...(update.createdAt !== undefined ? { createdAt: update.createdAt } : {}),
    },
  };
  pendingCreations.set(sessionId, updated);
  if (isRemoteOutboxPersistenceAvailable()) {
    void window.electronAPI!.remoteOutbox!.upsert(updated).catch((err) => {
      log.warn('remote outbox update creation worktree failed', err);
    });
  }
}

export function markPendingRemoteCreationHostStarted(sessionId: string): void {
  const existing = getPendingRemoteCreation(sessionId);
  if (!existing) return;
  if (existing.hostCreateStarted && existing.state === 'queued') return;
  const updated: DesktopRemoteOutboxCreationRecord = {
    ...existing,
    hostCreateStarted: true,
    state: 'queued',
    updatedAt: Date.now(),
  };
  pendingCreations.set(sessionId, updated);
  if (isRemoteOutboxPersistenceAvailable()) {
    void window.electronAPI!.remoteOutbox!.upsert(updated).catch((err) => {
      log.warn('remote outbox mark host started failed', err);
    });
  }
}

function ensureTombstonedCreationSetDuringHydration(
  normalizedSessionId: string,
): Set<string> | null {
  if (hydrationState !== 'hydrating' || !removedCreationsDuringHydration) return null;
  let succeeded = removedCreationsDuringHydration.get(normalizedSessionId);
  if (!succeeded) {
    succeeded = new Set<string>();
    removedCreationsDuringHydration.set(normalizedSessionId, succeeded);
  }
  return succeeded;
}

export function completePendingRemoteCreation(sessionId: string): void {
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  const existing =
    pendingCreations.get(sessionId) ??
    (normalizedSessionId ? pendingCreations.get(normalizedSessionId) : undefined);
  let existed = pendingCreations.delete(sessionId);
  if (normalizedSessionId && normalizedSessionId !== sessionId && pendingCreations.delete(normalizedSessionId)) {
    existed = true;
  }
  wakeWaitersForSession(sessionId);
  if (normalizedSessionId && normalizedSessionId !== sessionId) {
    wakeWaitersForSession(normalizedSessionId);
  }
  const normalizedClientId = normalizeDesktopRemoteOutboxId(
    existing?.clientId,
    DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  );
  const succeededDuringHydration = normalizedSessionId
    ? ensureTombstonedCreationSetDuringHydration(normalizedSessionId)
    : null;
  const epoch = hydrationEpoch;
  if (isRemoteOutboxPersistenceAvailable() && normalizedSessionId && normalizedClientId) {
    const removal = existing?.state === 'failed'
      ? { clientId: normalizedClientId, deviceId: existing.deviceId }
      : undefined;
    if (removal) failedCreationRemovals.set(normalizedSessionId, removal);
    void window.electronAPI!.remoteOutbox!
      .remove({ sessionId: normalizedSessionId, clientId: normalizedClientId, kind: 'creation' })
      .then(() => {
        if (removal && failedCreationRemovals.get(normalizedSessionId) === removal) {
          failedCreationRemovals.delete(normalizedSessionId);
        }
        if (epoch === hydrationEpoch && succeededDuringHydration) {
          succeededDuringHydration.add(normalizedClientId);
        }
      })
      .catch((err) => {
        log.warn('remote outbox remove creation failed', err);
      });
  }
  if (existed && existing?.state !== 'failed') {
    handlers.onCreationCompleted?.(sessionId);
  }
}

export function captureFailedCreationRemoval(sessionId: string, deviceId: string, clientId: string) {
  const record = pendingCreations.get(sessionId);
  if (record?.state !== 'failed' || record.deviceId !== deviceId || record.clientId !== clientId) return;
  const owner = getDataOwnerGeneration();
  const epoch = hydrationEpoch;
  const current = () => epoch === hydrationEpoch && isDataOwnerGenerationCurrent(owner) &&
    pendingCreations.get(sessionId) === record &&
    !Array.from(replacementWrites).some(write => write.sessionId === sessionId);
  return async (previewCurrent: () => boolean): Promise<boolean> => {
    const outbox = window.electronAPI?.remoteOutbox;
    if (!outbox || !current() || !previewCurrent()) return false;
    try {
      const stored = await outbox.list();
      if (!current() || !previewCurrent() || !stored.some(row => row.kind === 'creation' &&
        row.sessionId === sessionId && row.deviceId === deviceId && row.clientId === clientId && row.state === 'failed')) return false;
      const removed = await outbox.remove({ sessionId, clientId, kind: 'creation' });
      if (!removed || !current()) return false;
      pendingCreations.delete(sessionId);
      return true;
    } catch (err) {
      log.warn('remote outbox could not discard failed creation', err);
      return false;
    }
  };
}

export function retainFailedRemoteCreation(sessionId: string, clientId: string): void {
  const existing = getPendingRemoteCreation(sessionId);
  if (!existing || existing.clientId !== clientId) return;
  const failed: DesktopRemoteOutboxCreationRecord = { ...existing, state: 'failed', updatedAt: Date.now() };
  pendingCreations.set(sessionId, failed);
  wakeWaitersForSession(sessionId);
  persistFailedCreation(failed);
}

function persistFailedCreation(failed: DesktopRemoteOutboxCreationRecord): void {
  if (!isRemoteOutboxPersistenceAvailable()) return;
  const owner = getDataOwnerGeneration();
  const outbox = window.electronAPI!.remoteOutbox!;
  void outbox.upsert(failed).catch(() => {
    if (pendingCreations.get(failed.sessionId) !== failed || !isDataOwnerGenerationCurrent(owner)) return;
    return outbox.upsert(failed);
  }).catch(() => {
    log.warn('remote outbox failed creation status not saved');
  });
}

export function failPendingRemoteCreation(sessionId: string): void {
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  const existing =
    pendingCreations.get(sessionId) ??
    (normalizedSessionId ? pendingCreations.get(normalizedSessionId) : undefined);
  pendingCreations.delete(sessionId);
  if (normalizedSessionId && normalizedSessionId !== sessionId) {
    pendingCreations.delete(normalizedSessionId);
  }
  wakeWaitersForSession(sessionId);
  if (normalizedSessionId && normalizedSessionId !== sessionId) {
    wakeWaitersForSession(normalizedSessionId);
  }
  const normalizedClientId = normalizeDesktopRemoteOutboxId(
    existing?.clientId,
    DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  );
  const succeededDuringHydration = normalizedSessionId
    ? ensureTombstonedCreationSetDuringHydration(normalizedSessionId)
    : null;
  const epoch = hydrationEpoch;
  if (isRemoteOutboxPersistenceAvailable() && normalizedSessionId && normalizedClientId) {
    void window.electronAPI!.remoteOutbox!
      .remove({ sessionId: normalizedSessionId, clientId: normalizedClientId, kind: 'creation' })
      .then(() => {
        if (epoch === hydrationEpoch && succeededDuringHydration) {
          succeededDuringHydration.add(normalizedClientId);
        }
      })
      .catch((err) => {
        log.warn('remote outbox fail creation remove failed', err);
      });
  }
}

export function waitForRemoteCreationReconnect(
  sessionId: string,
  _deviceId: string,
  delayMs: number,
): Promise<'retry' | 'cancelled'> {
  if (!hasPendingRemoteCreation(sessionId)) return Promise.resolve('cancelled');
  return new Promise<'retry' | 'cancelled'>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const set = creationWaiters.get(sessionId);
      set?.delete(finish);
      if (set && set.size === 0) creationWaiters.delete(sessionId);
      resolve(hasPendingRemoteCreation(sessionId) ? 'retry' : 'cancelled');
    };
    let set = creationWaiters.get(sessionId);
    if (!set) {
      set = new Set();
      creationWaiters.set(sessionId, set);
    }
    set.add(finish);
    const timer = setTimeout(finish, Math.max(250, delayMs));
  });
}

export async function persistRemoteOutboxMessage(input: {
  deviceId: string;
  companionId?: string;
  sessionId: string;
  clientId: string;
  deliveryMode: DesktopRemoteOutboxDeliveryMode;
  queued: DesktopRemoteOutboxMessagePayload;
  expectedClearBoundaryMs?: number | null;
}): Promise<boolean> {
  if (!isRemoteOutboxPersistenceAvailable()) return false;
  const deviceId = normalizeDesktopRemoteOutboxId(
    input.deviceId,
    DESKTOP_REMOTE_OUTBOX_MAX_DEVICE_ID_LENGTH,
  );
  const sessionId = normalizeDesktopRemoteOutboxId(
    input.sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  const clientId = normalizeDesktopRemoteOutboxId(
    input.clientId,
    DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  );
  if (!deviceId || !sessionId || !clientId) return false;
  const now = Date.now();
  const key = messageRecordKey(sessionId, clientId);
  const existing = persistedMessagesByKey.get(key);
  const creation = pendingCreations.get(sessionId);
  const firstMessageSeq = creation?.deviceId === deviceId && creation.clientId === clientId
    ? creation.localSeq : undefined;
  const record: DesktopRemoteOutboxMessageRecord = {
    kind: 'message',
    id: existing?.id ?? messageRecordId(clientId),
    deviceId,
    ...(input.companionId ? { companionId: input.companionId } : {}),
    sessionId,
    clientId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    localSeq: existing?.localSeq ?? firstMessageSeq ?? allocSeq(),
    deliveryMode: input.deliveryMode,
    state: 'queued',
    queued: input.queued,
    ...(input.expectedClearBoundaryMs !== undefined
      ? { expectedClearBoundaryMs: input.expectedClearBoundaryMs }
      : {}),
  };
  pendingMessageRemovals.delete(key);
  const pendingSession = pendingSessionRemovals.get(sessionId);
  if (pendingSession) {
    pendingSession.retryRequested = false;
    pendingSession.removedMessageKeys.delete(key);
  }
  persistedMessagesByKey.set(key, record);
  const epoch = hydrationEpoch;
  try {
    adoptSavedMessage(record, await window.electronAPI!.remoteOutbox!.upsert(record));
    return epoch === hydrationEpoch && persistedMessagesByKey.get(key) === record;
  } catch (err) {
    if (epoch === hydrationEpoch && persistedMessagesByKey.get(key) === record) {
      if (existing) persistedMessagesByKey.set(key, existing);
      else persistedMessagesByKey.delete(key);
    }
    log.warn('remote outbox upsert message failed', err);
    return false;
  }
}

export async function persistRemoteDispatchState(
  sessionId: string, clientId: string, deviceId: string, expectedClearBoundaryMs: number | null | undefined,
  state: 'queued' | 'confirming',
): Promise<boolean> {
  const key = messageRecordKey(sessionId, clientId);
  if (stoppedMessageWrites.has(key)) await stoppedMessageWrites.get(key);
  const existing = persistedMessagesByKey.get(key);
  if (!existing || existing.deviceId !== deviceId || !isRemoteOutboxPersistenceAvailable()) return false;
  const updated: DesktopRemoteOutboxMessageRecord = {
    ...existing, deliveryMode: 'queue', state, needsDeliveryProof: state === 'confirming',
    expectedClearBoundaryMs,
  };
  const owner = getDataOwnerGeneration();
  let saved: DesktopRemoteOutboxRecord | undefined;
  try {
    saved = await window.electronAPI!.remoteOutbox!.upsert(updated);
  } catch {
    log.warn('remote outbox dispatch state not saved');
    return false;
  }
  if (persistedMessagesByKey.get(key) !== existing || !isDataOwnerGenerationCurrent(owner)) return false;
  if (saved?.kind === 'message') {
    if (saved.state !== state) {
      if (saved.state === 'failed') {
        savedStoppedMessages.add(saved);
        persistedMessagesByKey.set(key, saved);
      }
      return false;
    }
    updated.updatedAt = saved.updatedAt;
  }
  persistedMessagesByKey.set(key, updated);
  return true;
}

async function saveStoppedMessage(
  key: string,
  stopped: DesktopRemoteOutboxMessageRecord,
  neverSent: boolean,
): Promise<void> {
  const epoch = hydrationEpoch;
  const isCurrent = () => epoch === hydrationEpoch && persistedMessagesByKey.get(key) === stopped;
  const request = { ...stopped, state: 'failed' as const, needsDeliveryProof: !neverSent };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const saved = await window.electronAPI!.remoteOutbox!.upsert(request);
      if (isCurrent()) {
        savedStoppedMessages.add(stopped);
        if (saved.kind === 'message') stopped.updatedAt = saved.updatedAt;
        adoptSavedMessage(stopped, saved);
      }
      return;
    } catch (err) {
      if (!isCurrent() || extractIpcError(err)?.code === 'NOT_FOUND') return;
      if (attempt > 0) log.warn('remote outbox stopped message not saved', err);
    }
  }
}

function adoptSavedMessage(
  message: DesktopRemoteOutboxMessageRecord,
  saved: DesktopRemoteOutboxRecord | undefined,
): void {
  if (saved?.kind !== 'message') return;
  if (saved.state === message.state) message.updatedAt = saved.updatedAt;
  if (message.state !== 'failed' || saved.state !== 'confirming') return;
  message.updatedAt = saved.updatedAt;
  message.state = 'confirming';
  handlers.onMessageMaybeDelivered?.(message.sessionId, message.clientId);
}

export function stopRemoteOutboxMessage(sessionId: string, clientId: string, neverSent = false): void {
  const key = messageRecordKey(sessionId, clientId);
  const existing = persistedMessagesByKey.get(key);
  if (!existing || !isRemoteOutboxPersistenceAvailable()
    || savedStoppedMessages.has(existing) || stoppedMessageWrites.has(key)) return;
  const stopped = stopDesktopRemoteOutboxMessage(
    existing, neverSent ? { deliveryMode: 'queue', state: 'queued' } : existing,
  );
  persistedMessagesByKey.set(key, stopped);
  const write = saveStoppedMessage(key, stopped, neverSent).finally(() => {
    if (stoppedMessageWrites.get(key) === write) stoppedMessageWrites.delete(key);
  });
  stoppedMessageWrites.set(key, write);
}

export function stopRemoteOutboxMessageBeingSaved(sessionId: string, clientId: string): void {
  const saving = persistedMessagesByKey.get(messageRecordKey(sessionId, clientId));
  if (!saving || !isRemoteOutboxPersistenceAvailable()) return;
  void window.electronAPI!.remoteOutbox!.upsert({ ...saving, state: 'failed', needsDeliveryProof: true }).catch(() => {
    log.warn('remote outbox message stopped while saving not saved');
  });
}

async function stopSavedMessagesBeforeHydration(sessionId: string, deviceId: string): Promise<void> {
  if (!isRemoteOutboxPersistenceAvailable()) return;
  const owner = getDataOwnerGeneration();
  try {
    for (const row of await window.electronAPI!.remoteOutbox!.list()) {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (row.kind !== 'message' || row.sessionId !== sessionId || row.deviceId !== deviceId || row.state === 'failed'
        || persistedMessagesByKey.has(messageRecordKey(row.sessionId, row.clientId))) continue;
      await window.electronAPI!.remoteOutbox!.upsert({ ...row, state: 'failed', needsDeliveryProof: true });
    }
  } catch {
    log.warn('remote outbox messages not stopped before loading');
  }
}

export function stopRemoteOutboxMessagesOnceLoaded(sessionId: string, deviceId: string): void {
  const ownerId = getDataOwnerGeneration().dataOwnerId;
  if (hydrationState === 'hydrated' || !ownerId) return;
  const stopped = sessionsStoppedBeforeHydration.get(ownerId) ?? new Set();
  sessionsStoppedBeforeHydration.set(ownerId, stopped.add(messageRecordKey(deviceId, sessionId)));
  void stopSavedMessagesBeforeHydration(sessionId, deviceId);
}

export function isRemoteOutboxMessageStopped(sessionId: string, clientId: string): boolean {
  return persistedMessagesByKey.get(messageRecordKey(sessionId, clientId))?.state === 'failed';
}

export async function mayRemoteOutboxMessageBeSentElsewhere(sessionId: string, clientId: string): Promise<boolean> {
  await stoppedMessageWrites.get(messageRecordKey(sessionId, clientId));
  try {
    const saved = (await window.electronAPI!.remoteOutbox!.list())
      .find(row => row.kind === 'message' && row.sessionId === sessionId && row.clientId === clientId);
    return saved?.kind !== 'message' || stopDesktopRemoteOutboxMessage(saved).state !== 'failed';
  } catch {
    log.warn('remote outbox message state not read');
    return true;
  }
}

export function updateRemoteOutboxMessageAttachments(
  sessionId: string,
  clientId: string,
  files?: readonly AttachedFile[],
): void {
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  const normalizedClientId = normalizeDesktopRemoteOutboxId(
    clientId,
    DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  );
  if (!normalizedSessionId || !normalizedClientId) return;
  const key = messageRecordKey(normalizedSessionId, normalizedClientId);
  const existing = persistedMessagesByKey.get(key);
  if (!existing) return;
  const attachments = toOutboxAttachments(files);
  const nextQueued: DesktopRemoteOutboxMessagePayload = {
    ...existing.queued,
  };
  if (attachments) {
    nextQueued.attachments = attachments;
  } else {
    delete nextQueued.attachments;
  }
  const updated: DesktopRemoteOutboxMessageRecord = {
    ...existing,
    queued: nextQueued,
  };
  persistedMessagesByKey.set(key, updated);
  if (savedStoppedMessages.has(existing)) savedStoppedMessages.add(updated);
  if (!isRemoteOutboxPersistenceAvailable()) return;
  const epoch = hydrationEpoch;
  void window.electronAPI!.remoteOutbox!.upsert({ ...updated }).then((saved) => {
    if (epoch === hydrationEpoch && persistedMessagesByKey.get(key) === updated) adoptSavedMessage(updated, saved);
  }).catch((err) => {
    log.warn('remote outbox update message attachments failed', err);
  });
}

function dispatchRemoteOutboxMessageRemoval(
  normalizedSessionId: string,
  normalizedClientId: string,
  key: string,
): void {
  const epoch = hydrationEpoch;
  const token = nextRemovalToken++;
  const state: PendingRemovalState = { token, status: 'in-flight', retryRequested: false };
  pendingMessageRemovals.set(key, state);
  void window.electronAPI!.remoteOutbox!
    .remove({ sessionId: normalizedSessionId, clientId: normalizedClientId, kind: 'message' })
    .then(() => {
      if (epoch === hydrationEpoch && pendingMessageRemovals.get(key)?.token === token) {
        pendingMessageRemovals.delete(key);
        pendingSessionRemovals.get(normalizedSessionId)?.removedMessageKeys.delete(key);
      }
    })
    .catch((err) => {
      log.warn('remote outbox remove message failed', err);
      const current = pendingMessageRemovals.get(key);
      if (epoch !== hydrationEpoch || current?.token !== token) return;
      if (current.retryRequested && isRemoteOutboxPersistenceAvailable() && hydratedOwnerId !== null) {
        dispatchRemoteOutboxMessageRemoval(normalizedSessionId, normalizedClientId, key);
        return;
      }
      current.status = 'failed';
    });
}

function dispatchRemoteOutboxSessionRemoval(
  normalizedSessionId: string,
  sessionKeyPrefix: string,
  removedMessageKeys: Set<string>,
): void {
  const epoch = hydrationEpoch;
  const token = nextRemovalToken++;
  const state: PendingSessionRemovalState = {
    token,
    status: 'in-flight',
    retryRequested: false,
    removedMessageKeys,
  };
  pendingSessionRemovals.set(normalizedSessionId, state);
  void window.electronAPI!.remoteOutbox!
    .removeSession(normalizedSessionId)
    .then(() => {
      if (epoch !== hydrationEpoch) return;
      if (pendingSessionRemovals.get(normalizedSessionId)?.token === token) {
        pendingSessionRemovals.delete(normalizedSessionId);
      }
      for (const [msgKey, msgState] of [...pendingMessageRemovals.entries()]) {
        if (msgKey.startsWith(sessionKeyPrefix) && msgState.token < token) {
          pendingMessageRemovals.delete(msgKey);
        }
      }
    })
    .catch((err) => {
      log.warn('remote outbox remove session failed', err);
      const current = pendingSessionRemovals.get(normalizedSessionId);
      if (epoch !== hydrationEpoch || current?.token !== token) return;
      if (current.retryRequested && isRemoteOutboxPersistenceAvailable() && hydratedOwnerId !== null) {
        dispatchRemoteOutboxSessionRemoval(
          normalizedSessionId,
          sessionKeyPrefix,
          new Set(current.removedMessageKeys),
        );
        return;
      }
      current.status = 'failed';
      for (const msgKey of current.removedMessageKeys) {
        if (!persistedMessagesByKey.has(msgKey) && !pendingMessageRemovals.has(msgKey)) {
          pendingMessageRemovals.set(msgKey, {
            token,
            status: 'failed',
            retryRequested: false,
          });
        }
      }
    });
}

export function removeRemoteOutboxMessage(
  sessionId: string,
  clientId: string,
  opts?: { force?: boolean },
): void {
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  const normalizedClientId = normalizeDesktopRemoteOutboxId(
    clientId,
    DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  );
  if (!normalizedSessionId || !normalizedClientId) return;
  const key = messageRecordKey(normalizedSessionId, normalizedClientId);
  const existed = persistedMessagesByKey.delete(key);
  if (hydrationState === 'hydrating') {
    removedMessagesDuringHydration?.add(key);
  }
  if (!isRemoteOutboxPersistenceAvailable()) return;
  const pending = pendingMessageRemovals.get(key);
  if (hydratedOwnerId === null && !existed && !pending) return;
  if (!opts?.force) {
    if (!existed && pending?.status === 'in-flight') {
      pending.retryRequested = true;
      return;
    }
    if (!existed && !pending && hydrationState === 'hydrated') return;
  }
  dispatchRemoteOutboxMessageRemoval(normalizedSessionId, normalizedClientId, key);
}

export function removeRemoteOutboxSession(
  sessionId: string,
  opts?: { force?: boolean },
): void {
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  if (!normalizedSessionId) return;
  let existed = pendingCreations.delete(normalizedSessionId);
  if (sessionId !== normalizedSessionId && pendingCreations.delete(sessionId)) {
    existed = true;
  }
  wakeWaitersForSession(normalizedSessionId);
  if (sessionId !== normalizedSessionId) {
    wakeWaitersForSession(sessionId);
  }
  const removedMessageKeys = new Set<string>();
  const sessionKeyPrefix = `${normalizedSessionId}\u0000`;
  for (const key of [...persistedMessagesByKey.keys()]) {
    if (key.startsWith(sessionKeyPrefix)) {
      persistedMessagesByKey.delete(key);
      removedMessageKeys.add(key);
      existed = true;
    }
  }
  if (hydrationState === 'hydrating') {
    removedSessionsDuringHydration?.add(normalizedSessionId);
  }
  if (!isRemoteOutboxPersistenceAvailable()) return;
  const pending = pendingSessionRemovals.get(normalizedSessionId);
  const hasPendingRemoval =
    pending !== undefined || hasPendingMessageRemovalForSession(normalizedSessionId);
  if (hydratedOwnerId === null && !existed && !hasPendingRemoval) return;
  if (!opts?.force) {
    if (!existed && pending?.status === 'in-flight') {
      pending.retryRequested = true;
      return;
    }
    if (!existed && !hasPendingRemoval && hydrationState === 'hydrated') return;
  }
  if (pending) {
    for (const key of pending.removedMessageKeys) {
      removedMessageKeys.add(key);
    }
  }
  dispatchRemoteOutboxSessionRemoval(normalizedSessionId, sessionKeyPrefix, removedMessageKeys);
}

export function notifyRemoteOutboxReconnect(deviceId?: string): void {
  for (const [sessionId, rec] of pendingCreations) {
    if (!deviceId || rec.deviceId === deviceId) {
      wakeWaitersForSession(sessionId);
    }
  }
}

export async function hydrateDesktopRemoteOutbox(ownerId: string | null): Promise<void> {
  if (!ownerId || !isRemoteOutboxPersistenceAvailable()) {
    hydrationEpoch += 1;
    hydratedOwnerId = ownerId;
    hydrationState = 'idle';
    pendingMessageRemovals.clear();
    pendingSessionRemovals.clear();
    failedCreationRemovals.clear();
    stoppedMessageWrites.clear();
    removedCreationsDuringHydration = null;
    removedMessagesDuringHydration = null;
    removedSessionsDuringHydration = null;
    return;
  }
  if (
    hydratedOwnerId === ownerId &&
    (hydrationState === 'hydrating' || hydrationState === 'hydrated')
  ) {
    return;
  }
  const epoch = ++hydrationEpoch;
  hydratedOwnerId = ownerId;
  hydrationState = 'hydrating';
  const removedCreations = new Map<string, Set<string>>();
  const removedMessages = new Set<string>();
  const removedSessions = new Set<string>();
  removedCreationsDuringHydration = removedCreations;
  removedMessagesDuringHydration = removedMessages;
  removedSessionsDuringHydration = removedSessions;
  pendingCreations.clear();
  persistedMessagesByKey.clear();
  pendingMessageRemovals.clear();
  pendingSessionRemovals.clear();
  failedCreationRemovals.clear();
  try {
    const listed = await window.electronAPI!.remoteOutbox!.list();
    if (epoch !== hydrationEpoch || hydratedOwnerId !== ownerId) return;
    const records = [...listed].sort((a, b) => a.localSeq - b.localSeq);
    for (const rec of records) {
      if (rec.localSeq >= nextLocalSeq) nextLocalSeq = rec.localSeq + 1;
    }
    const creations = records.filter(
      (rec): rec is DesktopRemoteOutboxCreationRecord => rec.kind === 'creation',
    ).sort((a, b) => Number(a.state === 'failed') - Number(b.state === 'failed'));
    const messages = records.filter(
      (rec): rec is DesktopRemoteOutboxMessageRecord => rec.kind === 'message',
    );
    for (const creation of creations) {
      const normalizedSessionId = normalizeDesktopRemoteOutboxId(
        creation.sessionId,
        DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
      );
      if (!normalizedSessionId) continue;
      const tombstonedCreationDispatched = removedCreations.get(normalizedSessionId);
      if (tombstonedCreationDispatched) {
        const normalizedClientId = normalizeDesktopRemoteOutboxId(
          creation.clientId,
          DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
        );
        const activeClientId = normalizeDesktopRemoteOutboxId(
          pendingCreations.get(normalizedSessionId)?.clientId,
          DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
        );
        if (
          normalizedClientId &&
          !removedSessions.has(normalizedSessionId) &&
          activeClientId !== normalizedClientId &&
          !tombstonedCreationDispatched.has(normalizedClientId) &&
          isRemoteOutboxPersistenceAvailable() &&
          hydratedOwnerId !== null
        ) {
          void window.electronAPI!.remoteOutbox!
            .remove({
              sessionId: normalizedSessionId,
              clientId: normalizedClientId,
              kind: 'creation',
            })
            .catch((err) => {
              log.warn('remote outbox remove tombstoned creation failed', err);
            });
        }
        continue;
      }
      if (removedSessions.has(normalizedSessionId) || pendingCreations.has(normalizedSessionId)) {
        continue;
      }
      pendingCreations.set(normalizedSessionId, creation);
      handlers.onRehydrateCreation?.(creation);
    }
    for (const msg of messages) {
      const normalizedSessionId = normalizeDesktopRemoteOutboxId(
        msg.sessionId,
        DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
      );
      const normalizedClientId = normalizeDesktopRemoteOutboxId(
        msg.clientId,
        DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
      );
      if (!normalizedSessionId || !normalizedClientId) continue;
      const key = messageRecordKey(normalizedSessionId, normalizedClientId);
      if (removedSessions.has(normalizedSessionId)) {
        const pendingSession = pendingSessionRemovals.get(normalizedSessionId);
        if (pendingSession && !persistedMessagesByKey.has(key)) {
          pendingSession.removedMessageKeys.add(key);
          if (pendingSession.status === 'failed' && !pendingMessageRemovals.has(key)) {
            pendingMessageRemovals.set(key, {
              token: pendingSession.token,
              status: 'failed',
              retryRequested: false,
            });
          }
        }
        continue;
      }
      if (removedMessages.has(key) || persistedMessagesByKey.has(key)) {
        continue;
      }
      persistedMessagesByKey.set(key, msg);
      if (msg.state === 'failed') savedStoppedMessages.add(msg);
      if (sessionsStoppedBeforeHydration.get(ownerId)?.has(messageRecordKey(msg.deviceId, normalizedSessionId))) {
        stopRemoteOutboxMessage(normalizedSessionId, normalizedClientId);
      }
      handlers.onRehydrateMessage?.(persistedMessagesByKey.get(key) ?? msg);
    }
    if (epoch === hydrationEpoch && hydratedOwnerId === ownerId) {
      hydrationState = 'hydrated';
      sessionsStoppedBeforeHydration.delete(ownerId);
      removedCreationsDuringHydration = null;
      removedMessagesDuringHydration = null;
      removedSessionsDuringHydration = null;
    }
  } catch (err) {
    if (epoch === hydrationEpoch && hydratedOwnerId === ownerId) {
      hydrationState = 'idle';
      hydratedOwnerId = undefined;
      removedCreationsDuringHydration = null;
      removedMessagesDuringHydration = null;
      removedSessionsDuringHydration = null;
    }
    log.warn('desktop remote outbox hydration failed', err);
  }
}

export function clearDesktopRemoteOutboxRuntimeState(): void {
  hydrationEpoch += 1;
  for (const sessionId of [...pendingCreations.keys()]) {
    pendingCreations.delete(sessionId);
    wakeWaitersForSession(sessionId);
  }
  persistedMessagesByKey.clear();
  pendingMessageRemovals.clear();
  pendingSessionRemovals.clear();
  failedCreationRemovals.clear();
  stoppedMessageWrites.clear();
  hydratedOwnerId = undefined;
  hydrationState = 'idle';
  removedCreationsDuringHydration = null;
  removedMessagesDuringHydration = null;
  removedSessionsDuringHydration = null;
}

export function resetDesktopRemoteOutboxForTest(): void {
  clearDesktopRemoteOutboxRuntimeState();
  sessionsStoppedBeforeHydration.clear();
  handlers = {};
  nextLocalSeq = 1;
  nextRemovalToken = 1;
}
