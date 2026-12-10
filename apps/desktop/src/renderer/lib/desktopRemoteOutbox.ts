import type {
  DesktopRemoteOutboxAttachment,
  DesktopRemoteOutboxCreationRecord,
  DesktopRemoteOutboxDeliveryMode,
  DesktopRemoteOutboxMessagePayload,
  DesktopRemoteOutboxMessageRecord,
} from '../../main/maker-host/remoteOutboxStoreCore';
import {
  DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  DESKTOP_REMOTE_OUTBOX_MAX_DEVICE_ID_LENGTH,
  DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  isValidDesktopRemoteOutboxClientId,
  isValidDesktopRemoteOutboxSessionId,
  normalizeDesktopRemoteOutboxId,
} from '../../shared/desktopRemoteOutboxContract';
import type { AttachedFile, FileCategory } from '@/lib/fileTypes';
import { createLogger } from '@/lib/logger';

const log = createLogger('desktopRemoteOutbox');

export interface DesktopRemoteOutboxHandlers {
  onCreationCompleted?: (sessionId: string) => void;
  onRehydrateCreation?: (record: DesktopRemoteOutboxCreationRecord) => void;
  onRehydrateMessage?: (record: DesktopRemoteOutboxMessageRecord) => void;
}

const pendingCreations = new Map<string, DesktopRemoteOutboxCreationRecord>();
const creationWaiters = new Map<string, Set<() => void>>();
const persistedMessagesByKey = new Map<string, DesktopRemoteOutboxMessageRecord>();
let handlers: DesktopRemoteOutboxHandlers = {};
let nextLocalSeq = 1;
let hydratedOwnerId: string | null | undefined;
let hydrationState: 'idle' | 'hydrating' | 'hydrated' = 'idle';
let hydrationEpoch = 0;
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
  return persistedMessagesByKey.has(messageRecordKey(normalizedSessionId, normalizedClientId));
}

export function hasPersistedRemoteOutboxSession(sessionId: string): boolean {
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  if (!normalizedSessionId) return false;
  if (pendingCreations.has(normalizedSessionId) || pendingCreations.has(sessionId)) return true;
  const sessionKeyPrefix = `${normalizedSessionId}\u0000`;
  for (const key of persistedMessagesByKey.keys()) {
    if (key.startsWith(sessionKeyPrefix)) return true;
  }
  return false;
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

export function hasPendingRemoteCreation(sessionId: string): boolean {
  return pendingCreations.has(sessionId);
}

export function getPendingRemoteCreation(
  sessionId: string,
): DesktopRemoteOutboxCreationRecord | undefined {
  return pendingCreations.get(sessionId);
}

export function recordPendingRemoteCreation(input: {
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
}): DesktopRemoteOutboxCreationRecord {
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
  pendingCreations.set(input.sessionId, record);
  if (
    isRemoteOutboxPersistenceAvailable() &&
    isValidDesktopRemoteOutboxSessionId(input.sessionId) &&
    isValidDesktopRemoteOutboxClientId(input.clientId)
  ) {
    void window.electronAPI!.remoteOutbox!.upsert(record).catch((err) => {
      log.warn('remote outbox upsert creation failed', err);
    });
  }
  return record;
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
  if (isRemoteOutboxPersistenceAvailable()) {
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
  const existing = pendingCreations.get(sessionId);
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
  const existing = pendingCreations.get(sessionId);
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

export function completePendingRemoteCreation(sessionId: string): void {
  const existing = pendingCreations.get(sessionId);
  const existed = pendingCreations.delete(sessionId);
  wakeWaitersForSession(sessionId);
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  const normalizedClientId = normalizeDesktopRemoteOutboxId(
    existing?.clientId,
    DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  );
  if (isRemoteOutboxPersistenceAvailable() && normalizedSessionId && normalizedClientId) {
    void window.electronAPI!.remoteOutbox!
      .remove({ sessionId: normalizedSessionId, clientId: normalizedClientId, kind: 'creation' })
      .catch((err) => {
        log.warn('remote outbox remove creation failed', err);
      });
  }
  if (existed) {
    handlers.onCreationCompleted?.(sessionId);
  }
}

export function failPendingRemoteCreation(sessionId: string): void {
  const existing = pendingCreations.get(sessionId);
  pendingCreations.delete(sessionId);
  wakeWaitersForSession(sessionId);
  const normalizedSessionId = normalizeDesktopRemoteOutboxId(
    sessionId,
    DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  );
  const normalizedClientId = normalizeDesktopRemoteOutboxId(
    existing?.clientId,
    DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  );
  if (isRemoteOutboxPersistenceAvailable() && normalizedSessionId && normalizedClientId) {
    void window.electronAPI!.remoteOutbox!
      .remove({ sessionId: normalizedSessionId, clientId: normalizedClientId, kind: 'creation' })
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
  if (!pendingCreations.has(sessionId)) return Promise.resolve('cancelled');
  return new Promise<'retry' | 'cancelled'>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const set = creationWaiters.get(sessionId);
      set?.delete(finish);
      if (set && set.size === 0) creationWaiters.delete(sessionId);
      resolve(pendingCreations.has(sessionId) ? 'retry' : 'cancelled');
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

export function persistRemoteOutboxMessage(input: {
  deviceId: string;
  sessionId: string;
  clientId: string;
  deliveryMode: DesktopRemoteOutboxDeliveryMode;
  queued: DesktopRemoteOutboxMessagePayload;
  expectedClearBoundaryMs?: number | null;
}): void {
  if (!isRemoteOutboxPersistenceAvailable()) return;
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
  if (!deviceId || !sessionId || !clientId) return;
  const now = Date.now();
  const key = messageRecordKey(sessionId, clientId);
  const existing = persistedMessagesByKey.get(key);
  const record: DesktopRemoteOutboxMessageRecord = {
    kind: 'message',
    id: existing?.id ?? messageRecordId(clientId),
    deviceId,
    sessionId,
    clientId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    localSeq: existing?.localSeq ?? allocSeq(),
    deliveryMode: input.deliveryMode,
    state: 'queued',
    queued: input.queued,
    ...(input.expectedClearBoundaryMs !== undefined
      ? { expectedClearBoundaryMs: input.expectedClearBoundaryMs }
      : {}),
  };
  persistedMessagesByKey.set(key, record);
  void window.electronAPI!.remoteOutbox!.upsert(record).catch((err) => {
    log.warn('remote outbox upsert message failed', err);
  });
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
    updatedAt: Date.now(),
    queued: nextQueued,
  };
  persistedMessagesByKey.set(key, updated);
  if (!isRemoteOutboxPersistenceAvailable()) return;
  void window.electronAPI!.remoteOutbox!.upsert(updated).catch((err) => {
    log.warn('remote outbox update message attachments failed', err);
  });
}

export function removeRemoteOutboxMessage(sessionId: string, clientId: string): void {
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
  if (!existed && (hydrationState === 'hydrated' || hydratedOwnerId === null)) return;
  void window.electronAPI!.remoteOutbox!
    .remove({ sessionId: normalizedSessionId, clientId: normalizedClientId, kind: 'message' })
    .catch((err) => {
      log.warn('remote outbox remove message failed', err);
    });
}

export function removeRemoteOutboxSession(sessionId: string): void {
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
  const sessionKeyPrefix = `${normalizedSessionId}\u0000`;
  for (const key of [...persistedMessagesByKey.keys()]) {
    if (key.startsWith(sessionKeyPrefix)) {
      persistedMessagesByKey.delete(key);
      existed = true;
    }
  }
  if (hydrationState === 'hydrating') {
    removedSessionsDuringHydration?.add(normalizedSessionId);
  }
  if (!isRemoteOutboxPersistenceAvailable()) return;
  if (!existed && (hydrationState === 'hydrated' || hydratedOwnerId === null)) return;
  void window.electronAPI!.remoteOutbox!.removeSession(normalizedSessionId).catch((err) => {
    log.warn('remote outbox remove session failed', err);
  });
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
  const removedMessages = new Set<string>();
  const removedSessions = new Set<string>();
  removedMessagesDuringHydration = removedMessages;
  removedSessionsDuringHydration = removedSessions;
  pendingCreations.clear();
  persistedMessagesByKey.clear();
  try {
    const listed = await window.electronAPI!.remoteOutbox!.list();
    if (epoch !== hydrationEpoch || hydratedOwnerId !== ownerId) return;
    const records = [...listed].sort((a, b) => a.localSeq - b.localSeq);
    for (const rec of records) {
      if (rec.localSeq >= nextLocalSeq) nextLocalSeq = rec.localSeq + 1;
    }
    const creations = records.filter(
      (rec): rec is DesktopRemoteOutboxCreationRecord =>
        rec.kind === 'creation' && rec.state !== 'failed',
    );
    const messages = records.filter(
      (rec): rec is DesktopRemoteOutboxMessageRecord => rec.kind === 'message',
    );
    for (const creation of creations) {
      const normalizedSessionId = normalizeDesktopRemoteOutboxId(
        creation.sessionId,
        DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
      );
      if (
        !normalizedSessionId ||
        removedSessions.has(normalizedSessionId) ||
        pendingCreations.has(normalizedSessionId)
      ) {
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
      if (
        removedSessions.has(normalizedSessionId) ||
        removedMessages.has(key) ||
        persistedMessagesByKey.has(key)
      ) {
        continue;
      }
      persistedMessagesByKey.set(key, msg);
      handlers.onRehydrateMessage?.(msg);
    }
    if (epoch === hydrationEpoch && hydratedOwnerId === ownerId) {
      hydrationState = 'hydrated';
      removedMessagesDuringHydration = null;
      removedSessionsDuringHydration = null;
    }
  } catch (err) {
    if (epoch === hydrationEpoch && hydratedOwnerId === ownerId) {
      hydrationState = 'idle';
      hydratedOwnerId = undefined;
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
  hydratedOwnerId = undefined;
  hydrationState = 'idle';
  removedMessagesDuringHydration = null;
  removedSessionsDuringHydration = null;
}

export function resetDesktopRemoteOutboxForTest(): void {
  clearDesktopRemoteOutboxRuntimeState();
  handlers = {};
  nextLocalSeq = 1;
}
