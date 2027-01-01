import { useSyncExternalStore } from 'react';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import type { MobileOutboxItem } from './sessionOutbox';
import type { SlowSendPhase } from '@/session/SlowSendNotice';
import * as ExpoCrypto from 'expo-crypto';
import { isPreconditionFailedRemoteError } from '@cindy/maker-shared/device-link-contract';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import { i18n } from '@/i18n';
import { isTransientRemoteError, withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { formatRemoteError, isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';
import { createMobileMakerTransport, type MobileMakerTransport, type MobileMakerTransportDeps, type MobileOrcaEnableOptions } from '@/device-link/mobileMakerTransport';
import { describeOrcaError, enableOrcaTeam, rememberOrcaStartFailure, type OrcaWorkerFormValue } from '@/session/orcaTeam';
import { syncCreationOrcaEnable } from './orcaEnableOptions';
import { buildQueuedTextMessage } from '@/session/inputProjection';
import {
  extractMobileSessionReferences,
  type MobileSessionReference,
} from '@/session/sessionReferences';
import {
  isNewSessionHostId,
  buildRemoteCreateSessionOptions,
  normalizeCreateSessionResult,
  resolveStartedDowngradeOrCommit,
  resolveNewSessionSkillDraft,
  sessionFromCreateResult,
  shouldDeferDialogueRuntimeStart,
  type NewSessionDraft,
} from '@/session/newSession';
import type { DeviceProvidersPayload } from '@/device-link/deviceProvidersCache';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { beginSessionStart, cancelSessionStart } from '@/session/sessionStarting';
import { getCurrentMobileOutboxRecords, holdDurableOutboxCreation, isDurableOutboxCreationHeld, mobileDurableOutbox, persistCancelledCreationDraft, suspendCreationDraftForCleanup } from './mobileDurableOutbox';
import { canDiscardUncreatedSession, hasUncreatedHostSession, isDurableCreationDraft, isDurableOutboxSettled, isDurableOutboxUnsent, isInterruptedCreationDraft, isUnclaimedFailedCreation, isPendingHostDialogueCreation, needsHostCreation, type DurableOutboxRecord } from './durableOutbox';
import { isMissingRemoteSessionRow } from './newSessionWorktree';
import { mergeAttachmentsWithinLimit } from './attachments';
import { composerDocumentProjectedText, textComposerDocument } from './composerDocument';
import { readComposerDocumentDraft, readComposerDraft, reconcileCommittedComposerDraft } from './composerDraftStore';
import type { MobileLocalAttachmentUploadCandidate } from './mobileLocalAttachmentUpload';
import { noteLocalSend } from './localSendMotion';
import {
  logNewSessionCreationTiming,
  startNewSessionCreationTimer,
  type NewSessionCreationTimer,
} from './newSessionCreationTiming';
import {
  forgetPendingPrecreatedWorktree,
  parseDiscardPrecreatedAck,
  registerPendingPrecreatedWorktree,
} from '@/session/precreatedWorktreeRecovery';
import type {
  InputProjection,
  QueuedRemoteMessage,
  RemoteSerializedAttachment,
  RemoteSession,
} from '@/session/types';

export type NewSessionCreationStatus = 'running' | 'create-failed' | 'enqueue-failed';

export interface NewSessionCreationFirstMessageHandoff {
  session?: RemoteSession | null;
  connectionEpoch?: number;
}

export interface NewSessionCreationTransport {
  maker: MobileMakerTransport;
  handoffFirstMessage?: (
    item: QueuedRemoteMessage,
    handoff?: NewSessionCreationFirstMessageHandoff,
  ) => Promise<void>;
  getConnectionEpoch?: (deviceId: string) => number;
  openLink: (deviceId: string) => Promise<unknown>;
  subscribe: (owner: string, deviceId: string, topics: string[]) => Promise<void>;
  prepareQueuedMessage?: (item: QueuedRemoteMessage) => Promise<QueuedRemoteMessage>;
}

export interface NewSessionCreationParams {
  attachmentEntry?: {
    preview: MobileOutboxItem;
    createRequest: { written: boolean; cancelled: boolean };
    releaseEditor: () => void;
    prepare: (isActive: () => boolean, signal: AbortSignal,
      updatePreview: (item: MobileOutboxItem) => void) => Promise<NewSessionCreationParams>;
  };
  startedAt?: number;
  firstMessageClientId?: string;
  sessionId: string;
  deviceId: string;
  deviceName: string;
  draft: NewSessionDraft;
  attachments: readonly RemoteSerializedAttachment[];
  planModeArm: boolean;
  legacyPlanRestore: string | null;
  orcaEnable?: MobileOrcaEnableOptions;
  collabDraft?: OrcaWorkerFormValue;
  precreatedWorktree?: {
    path: string;
    recoveryKey: string;
    originalWorkingDir: string;
    createdAt?: number;
  };
  precreatedWorktreeAccountId?: string;
  confirmUnauthenticated: () => Promise<{ unauthenticated: boolean; fresh: DeviceProvidersPayload | null }>;
  authGateHint: string;
  onUnauthenticated: () => void;
  revalidateDraftAfterAuth?: (fresh: DeviceProvidersPayload) => Promise<Partial<NewSessionDraft> | null>;
  isCurrentOwner?: () => boolean;
  endBackgroundDelivery?: () => void;
  transport: NewSessionCreationTransport;
  sleep?: (ms: number) => Promise<void>;
  resolveModelRoute?: (draft: NewSessionDraft) => Promise<{
    draft: NewSessionDraft;
    confirmUnauthenticated?: NewSessionCreationParams['confirmUnauthenticated'];
    revalidateDraftAfterAuth?: NewSessionCreationParams['revalidateDraftAfterAuth'];
    authGateHint?: string;
    beforeSessionCreate?: NewSessionCreationParams['beforeSessionCreate'];
    onSessionCreated?: NewSessionCreationParams['onSessionCreated'];
  } | null | 'cancelled'>;
  beforeSessionCreate?: (sessionId: string) => void | Promise<void>;
  onSessionCreated?: (sessionId: string) => void | Promise<void>;
}

export interface NewSessionCreationTask {
  readonly startedAt: number;
  readonly phase: SlowSendPhase;
  readonly sessionId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly status: NewSessionCreationStatus;
  readonly error: string | null;
  readonly draft: NewSessionDraft;
  readonly attachments: readonly RemoteSerializedAttachment[];
  readonly firstMessageClientId: string;
  readonly enteredWithAttachments?: boolean;
  readonly attachmentPreview?: MobileOutboxItem;
  readonly returningToEdit?: boolean;
  readonly readyForEdit?: 'memory' | 'durable';
  readonly worktreeCleanupAcknowledged?: boolean;
  readonly collabDraft?: OrcaWorkerFormValue;
  readonly precreatedWorktree?: {
    path: string;
    recoveryKey: string;
    originalWorkingDir: string;
    createdAt?: number;
  };
}

interface InternalTask extends NewSessionCreationTask {
  attachmentPreview?: MobileOutboxItem;
  attachmentAbort?: AbortController;
  attachmentCreateRequest?: NonNullable<NewSessionCreationParams['attachmentEntry']>['createRequest'];
  draft: NewSessionDraft;
  attachments: readonly RemoteSerializedAttachment[];
  precreatedWorktree?: NewSessionCreationParams['precreatedWorktree'];
  worktreeCleanupAcknowledged?: boolean;
  owner: MobileAuthOwnerGeneration;
  returningToEdit?: boolean;
  readyForEdit?: 'memory' | 'durable';
  durableEditOwner?: MobileAuthOwnerGeneration;
  editDraft?: { owner: MobileAuthOwnerGeneration; value: StashedNewSessionDraft };
  startedAt: number;
  phase: SlowSendPhase;
  status: NewSessionCreationStatus;
  error: string | null;
  firstMessageSessionRefs: MobileSessionReference[];
  hostCreateAttempted?: true;
  precreatedWorktreeSessionCreateStarted: boolean;
  modelRouteResolved?: boolean;
  modelRouteApplied?: boolean;
  sessionCreatedNotified?: boolean;
  handedOff?: boolean;
  params: NewSessionCreationParams;
}

const tasks = new Map<string, InternalTask>();
const subs = new Set<() => void>();
const deliverySubs = new Set<() => void>();
let snapshotVersion = 0;
const taskSnapshots = new Map<string, NewSessionCreationTask | null>();
let claimedDurableEdits = new Map<string, number>();
const durableEditSnapshots = new WeakMap<DurableOutboxRecord, NewSessionCreationTask>();

function durableEditKey(record: DurableOutboxRecord): string {
  return JSON.stringify([record.accountId, record.deviceId, record.storageSessionId ?? record.item.sessionId, record.item.clientId]);
}

function emit(change: 'task' | 'progress' = 'task'): void {
  snapshotVersion += 1;
  taskSnapshots.clear();
  for (const sub of subs) sub();
  if (change === 'task') for (const sub of deliverySubs) sub();
}

subscribeMobileAuthOwner(() => {
  claimedDurableEdits = new Map();
  let changed = false;
  for (const [sessionId, task] of tasks) {
    if (isMobileAuthOwnerCurrent(task.owner)) continue;
    task.attachmentAbort?.abort();
    task.params.attachmentEntry?.releaseEditor();
    tasks.delete(sessionId);
    changed = true;
  }
  if (changed) emit();
});

subscribeSelfHostedRelayRoute(() => {
  for (const task of tasks.values()) {
    if (task.enteredWithAttachments && !isTaskOwnerCurrent(task)) cancelStaleOwnerTask(task);
  }
});

const CREATE_ATTEMPTS = 3;
const CREATE_RETRY_BASE_DELAY_MS = 800;
const ENQUEUE_PROBE_DELAYS_MS = [1_500, 2_500, 4_000, 8_000] as const;
const PROBE_MESSAGE_WINDOW_LIMIT = 200;
const STALE_OWNER_CODE = 'NEW_SESSION_OWNER_CHANGED';

class StaleNewSessionOwnerError extends Error {
  readonly code = STALE_OWNER_CODE;

  constructor() {
    super(STALE_OWNER_CODE);
    this.name = 'StaleNewSessionOwnerError';
  }
}

function isStaleNewSessionOwnerError(error: unknown): boolean {
  return (
    error instanceof StaleNewSessionOwnerError
    || (
      !!error
      && typeof error === 'object'
      && 'code' in error
      && (error as { code?: unknown }).code === STALE_OWNER_CODE
    )
  );
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createUuid(): string {
  const cryptoWithUuid = globalThis.crypto as Crypto | undefined;
  if (typeof cryptoWithUuid?.randomUUID === 'function') return cryptoWithUuid.randomUUID();
  const expoWithUuid = ExpoCrypto as typeof ExpoCrypto & { randomUUID?: () => string };
  if (typeof expoWithUuid.randomUUID === 'function') return expoWithUuid.randomUUID();
  const bytes = ExpoCrypto.getRandomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createNewSessionId(): string {
  return createUuid();
}

function buildOptimisticProjection(
  sessionId: string,
  queued: ReturnType<typeof buildQueuedTextMessage>,
): InputProjection {
  return {
    sessionId,
    pendingQueue: [queued],
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    errorRetryText: null,
    credentialSwitchWait: null,
  };
}

function attachFirstMessageSessionReferences(
  queued: QueuedRemoteMessage,
  refs: readonly MobileSessionReference[],
): QueuedRemoteMessage {
  return refs.length > 0
    ? { ...queued, sessionRefs: [...refs] }
    : queued;
}

function synthesizeSession(params: NewSessionCreationParams, draftOverride?: NewSessionDraft): RemoteSession {
  const draft = draftOverride ?? params.draft;
  return {
    ...sessionFromCreateResult({ sessionId: params.sessionId }, {
      ...draft,
      attachments: params.attachments,
    }),
    ...(params.precreatedWorktree ? { projectDir: params.precreatedWorktree.originalWorkingDir } : {}),
    pendingLocalCreation: true,
  };
}

export function createGoalSessionMaker(
  deviceId: string,
  invoke: MobileMakerTransportDeps['invoke'],
  hasAccess: () => boolean,
  isSelected: () => boolean,
): MobileMakerTransport {
  return createMobileMakerTransport({ deviceId, isCurrent: hasAccess, invoke: (target, channel, args, options) => {
    const cleanup = channel === 'worktree:discard-precreated' || channel === 'worktree:cancel-precreated';
    const guard = () => {
      options?.preSend?.();
      if (!isNewSessionHostId(deviceId) || target !== deviceId || !hasAccess() || (!cleanup && !isSelected())) {
        throw new Error('OUTBOX_OWNER_CHANGED');
      }
    };
    guard();
    return invoke(target, channel, args, { ...options, preSend: guard });
  } });
}

export function startNewSessionCreation(params: NewSessionCreationParams): void {
  if (!isNewSessionHostId(params.deviceId) || revokedDevicesStore.has(params.deviceId)) return;
  if (params.isCurrentOwner && !params.isCurrentOwner()) return;
  const firstMessageClientId = params.firstMessageClientId ?? createUuid();
  const firstMessageSessionRefs = extractMobileSessionReferences(
    params.draft.firstMessage,
    remoteSessionStore.getSessionDeviceId,
    params.attachmentEntry?.preview.sessionRefs,
  );
  const session = synthesizeSession(params);
  remoteSessionStore.upsertDeviceSession(params.deviceId, params.deviceName, { ...session, creationPreviewOnly: true });
  if (session.title && session.title !== DEFAULT_DRAFT_SESSION_TITLE) {
    remoteSessionStore.setPendingTitlePreview(params.sessionId, session.title);
  }
  const queued = attachFirstMessageSessionReferences(buildQueuedTextMessage(
    session,
    params.draft.firstMessage,
    new Date(),
    firstMessageClientId,
    { attachments: [...params.attachments], voiceDictation: params.draft.voiceDictation === true },
  ), firstMessageSessionRefs);
  noteLocalSend(firstMessageClientId);
  remoteSessionStore.setInputProjectionOptimistically(params.sessionId, buildOptimisticProjection(params.sessionId, queued));
  const task: InternalTask = {
    owner: getMobileAuthOwner(),
    startedAt: params.startedAt ?? Date.now(),
    phase: params.attachmentEntry ? 'uploading' : 'connecting',
    ...(params.attachmentEntry ? {
      enteredWithAttachments: true,
      attachmentPreview: params.attachmentEntry.preview,
      attachmentCreateRequest: params.attachmentEntry.createRequest,
      attachmentAbort: new AbortController(),
    } : {}),
    sessionId: params.sessionId,
    deviceId: params.deviceId,
    deviceName: params.deviceName,
    status: 'running',
    error: null,
    draft: params.draft,
    attachments: params.attachments,
    firstMessageClientId,
    collabDraft: params.collabDraft,
    precreatedWorktree: params.precreatedWorktree,
    firstMessageSessionRefs,
    precreatedWorktreeSessionCreateStarted: false,
    params,
  };
  tasks.set(params.sessionId, task);
  emit();
  void runPipeline(task);
}

export function retryNewSessionCreation(sessionId: string): void {
  const task = tasks.get(sessionId);
  if (!task || task.status !== 'create-failed' || task.returningToEdit || task.readyForEdit || task.worktreeCleanupAcknowledged) return;
  if (!isTaskOwnerCurrent(task)) {
    cancelStaleOwnerTask(task);
    return;
  }
  task.status = 'running';
  task.startedAt = Date.now();
  task.phase = 'connecting';
  task.error = null;
  const session = synthesizeSession(task.params);
  remoteSessionStore.upsertDeviceSession(task.deviceId, task.deviceName, { ...session, creationPreviewOnly: true });
  if (session.title && session.title !== DEFAULT_DRAFT_SESSION_TITLE) {
    remoteSessionStore.setPendingTitlePreview(sessionId, session.title);
  }
  const queued = attachFirstMessageSessionReferences(buildQueuedTextMessage(
    session,
    task.draft.firstMessage,
    new Date(),
    task.firstMessageClientId,
    { attachments: [...task.attachments], voiceDictation: task.draft.voiceDictation === true },
  ), task.firstMessageSessionRefs);
  remoteSessionStore.setInputProjectionOptimistically(sessionId, buildOptimisticProjection(sessionId, queued));
  emit();
  void runPipeline(task, true);
}

export function dismissNewSessionCreation(
  sessionId: string,
  opts: { removeSyntheticRow?: boolean; keepBackgroundDelivery?: boolean } = {},
): void {
  const task = tasks.get(sessionId);
  if (!task) return;
  task.attachmentAbort?.abort();
  task.params.attachmentEntry?.releaseEditor();
  if (!opts.keepBackgroundDelivery) {
    task.params.endBackgroundDelivery?.();
    cancelSessionStart(sessionId, task.firstMessageClientId);
  }
  tasks.delete(sessionId);
  if (opts.removeSyntheticRow) {
    remoteSessionStore.applySessionPatch(task.deviceId, sessionId, { status: 'deleted' });
    remoteSessionStore.setInputProjectionOptimistically(sessionId, null);
    remoteSessionStore.clearPendingTitlePreview(sessionId);
  }
  emit();
}

export function cancelPendingAttachmentCreation(sessionId: string, deviceId: string): void {
  const task = tasks.get(sessionId);
  const request = task?.attachmentCreateRequest;
  if (!task || !request || task.deviceId !== deviceId || task.returningToEdit || task.readyForEdit) return;
  request.cancelled = true;
  if (request.written && task.status !== 'create-failed') return;
  dismissNewSessionCreation(sessionId, { removeSyntheticRow: true });
}

export function beginNewSessionReturnToEdit(sessionId: string): (() => void) | null {
  const task = tasks.get(sessionId);
  if (!task || task.status !== 'create-failed' || task.returningToEdit || !isTaskOwnerCurrent(task)) return null;
  task.returningToEdit = true;
  emit();
  return () => {
    if (tasks.get(sessionId) !== task) return;
    task.returningToEdit = false;
    emit();
  };
}

async function reconcileClaimedSessionForEdit(task: InternalTask): Promise<boolean> {
  let claimed: RemoteSession;
  try {
    assertTaskOwnerCurrent(task);
    claimed = await task.params.transport.maker.getSession(task.sessionId);
    assertTaskOwnerCurrent(task);
  } catch (error) {
    if (isStaleNewSessionOwnerError(error)) throw error;
    return false;
  }
  if (
    !claimed
    || claimed.id !== task.sessionId
    || tasks.get(task.sessionId) !== task
  ) {
    return false;
  }
  remoteSessionStore.upsertDeviceSession(task.deviceId, task.deviceName, {
    ...claimed,
    pendingLocalCreation: false,
  });
  const accountId = task.params.precreatedWorktreeAccountId?.trim();
  if (accountId && task.precreatedWorktree) {
    assertTaskOwnerCurrent(task);
    await forgetPendingPrecreatedWorktree(accountId, {
      sessionId: task.sessionId,
      recoveryKey: task.precreatedWorktree.recoveryKey,
      ...(task.precreatedWorktree.createdAt !== undefined
        ? { createdAt: task.precreatedWorktree.createdAt }
        : {}),
    });
  }
  failTask(
    task,
    'enqueue-failed',
    i18n.t('session.screen.firstMessageNotSent'),
  );
  return true;
}

export async function prepareNewSessionCreationForEdit(
  sessionId: string,
): Promise<NewSessionCreationTask | null> {
  const task = tasks.get(sessionId);
  if (!task || task.status !== 'create-failed') return null;
  if (!isTaskOwnerCurrent(task)) {
    cancelStaleOwnerTask(task);
    return null;
  }
  const precreated = task.precreatedWorktree;
  if (precreated && !task.worktreeCleanupAcknowledged) {
    const discard = task.precreatedWorktreeSessionCreateStarted
      ? task.params.transport.maker.worktree.cancelPrecreated
      : task.params.transport.maker.worktree.discardPrecreated;
    if (!discard) {
      throw new Error(i18n.t('session.new.worktreeCleanupPending'));
    }
    await suspendCreationDraftForCleanup({ sessionId, deviceId: task.deviceId });
    assertTaskOwnerCurrent(task);
    try {
      await withTransientRemoteRetry(async () => {
        assertTaskOwnerCurrent(task);
        await task.params.transport.openLink(task.deviceId);
        assertTaskOwnerCurrent(task);
        const discardResult = await discard({
          sessionId,
          recoveryKey: precreated.recoveryKey,
        });
        assertTaskOwnerCurrent(task);
        if (!parseDiscardPrecreatedAck(discardResult)) {
          throw new Error(i18n.t('session.new.worktreeCleanupPending'));
        }
        task.worktreeCleanupAcknowledged = true;
        emit();
      }, { maxAttempts: 2 });
    } catch (err) {
      if (isStaleNewSessionOwnerError(err) || !isTaskOwnerCurrent(task)) {
        cancelStaleOwnerTask(task);
        return null;
      }
      if (isPreconditionFailedRemoteError(err)) {
        if (await reconcileClaimedSessionForEdit(task)) return null;
      }
      throw err;
    }
  }
  if (precreated) {
    assertTaskOwnerCurrent(task);
    await persistCancelledCreationDraft({ sessionId, deviceId: task.params.deviceId,
      originalWorkingDir: precreated.originalWorkingDir });
    const accountId = task.params.precreatedWorktreeAccountId?.trim();
    if (accountId) {
      assertTaskOwnerCurrent(task);
      await forgetPendingPrecreatedWorktree(accountId, {
        sessionId,
        recoveryKey: precreated.recoveryKey,
        ...(precreated.createdAt !== undefined ? { createdAt: precreated.createdAt } : {}),
      });
    }
  }
  const current = tasks.get(sessionId);
  if (!current || current !== task || current.status !== 'create-failed') return null;
  return { ...current };
}

export function getNewSessionCreationTask(sessionId: string): NewSessionCreationTask | null {
  return tasks.get(sessionId) ?? getDurableEditTask(sessionId);
}

export function hasLiveNewSessionCreation(sessionId: string): boolean {
  return tasks.has(sessionId) || isDurableOutboxCreationHeld(sessionId);
}

export function holdNewSessionCreationDraft(sessionId: string): () => void {
  const owner = getMobileAuthOwner();
  const release = holdDurableOutboxCreation(sessionId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    if (!isMobileAuthOwnerCurrent(owner)) return;
    const record = getCurrentMobileOutboxRecords().find(record => record.item.sessionId === sessionId);
    if (record) restoreNewSessionDurableEdit(record);
    emit();
  };
}

function isDurableEditRecord(record: DurableOutboxRecord): boolean {
  return record.accountId === getMobileAuthOwner().accountKey
    && isDurableCreationDraft(record);
}

function getDurableEditTask(sessionId: string): NewSessionCreationTask | null {
  if (isDurableOutboxCreationHeld(sessionId)) return null;
  const record = getCurrentMobileOutboxRecords().find(record =>
    record.item.sessionId === sessionId && isDurableEditRecord(record) && !claimedDurableEdits.has(durableEditKey(record)));
  if (!record?.creation) return null;
  let task = durableEditSnapshots.get(record);
  if (!task) {
    task = {
      sessionId, deviceId: record.deviceId, deviceName: record.creation.deviceName,
      startedAt: record.createdAt, phase: 'creating', status: 'create-failed',
      error: record.error ?? i18n.t('session.screen.firstMessageNotSent'),
      draft: record.creation.draft, attachments: record.item.attachmentSlots.filter(
        (attachment): attachment is RemoteSerializedAttachment => attachment !== null),
      firstMessageClientId: record.item.clientId, readyForEdit: 'durable',
    };
    durableEditSnapshots.set(record, task);
  }
  return task;
}

export function restoreNewSessionDurableEdit(record: DurableOutboxRecord): boolean {
  if (!isDurableEditRecord(record) || !record.creation) return false;
  if (hasLiveNewSessionCreation(record.item.sessionId) || claimedDurableEdits.has(durableEditKey(record))) return true;
  const row = remoteSessionStore.getSessions().find(session => session.id === record.item.sessionId);
  if (!row || row.deviceLinkDeviceId !== record.deviceId) return true;
  if (row.cacheSeeded) {
    if (!row.creationPreviewOnly) remoteSessionStore.applySessionPatch(record.deviceId, row.id, { creationPreviewOnly: true });
  } else if (row.creationPreviewOnly || row.pendingLocalCreation) {
    dismissRecoveredPrecreatedSession({ sessionId: record.item.sessionId, deviceId: record.deviceId });
  }
  return true;
}

export function findNewSessionEditDraft(deviceId: string, workingDir?: string | null): DurableOutboxRecord | undefined {
  return getCurrentMobileOutboxRecords().filter(record => record.deviceId === deviceId
    && record.accountId === getMobileAuthOwner().accountKey
    && (isDurableCreationDraft(record) || isUnclaimedFailedCreation(record)) && !hasLiveNewSessionCreation(record.item.sessionId)
    && !claimedDurableEdits.has(durableEditKey(record))
    && (!workingDir || record.creation?.draft.workingDir === workingDir))
    .sort((a, b) => b.createdAt - a.createdAt)[0];
}

export function findFailedCreationForEditor(deviceId: string, workingDir?: string | null): NewSessionCreationTask | undefined {
  let latest: InternalTask | undefined;
  for (const task of tasks.values()) {
    if (task.deviceId !== deviceId || task.status !== 'create-failed' || task.returningToEdit || !isTaskOwnerCurrent(task)) continue;
    const project = task.precreatedWorktree?.originalWorkingDir ?? task.draft.workingDir;
    if (workingDir && workingDir !== project) continue;
    if (!latest || latest.startedAt < task.startedAt) latest = task;
  }
  return latest;
}

export async function withNewSessionCreationRemoval<T>(
  sessionId: string,
  deviceId: string,
  status: string | undefined,
  remove: () => Promise<T>,
  isCurrent: () => boolean = () => true,
  isMissingRow: (error: unknown) => boolean = isMissingRemoteSessionRow,
): Promise<T | undefined> {
  if ((status !== 'deleted' && status !== 'archived') || !isCurrent()) return remove();
  const owner = getMobileAuthOwner();
  const task = tasks.get(sessionId);
  const localFailure = task?.deviceId === deviceId && task.status === 'create-failed' && isTaskOwnerCurrent(task);
  const savedDraft = getCurrentMobileOutboxRecords().find(record => record.deviceId === deviceId
    && record.item.sessionId === sessionId && isDurableEditRecord(record));
  const isCommittedCreationInput = (record: DurableOutboxRecord) =>
    !!record.creation && !!(record.template || record.prepared || record.creation.hostCreated)
    && !isDurableOutboxSettled(record) && isDurableOutboxUnsent(record) && !record.cancelRequested;
  const removableCreation = getCurrentMobileOutboxRecords().some(record => record.deviceId === deviceId
    && record.item.sessionId === sessionId && record.creation && (record.state === 'failed'
      || (status === 'archived' && isCommittedCreationInput(record))
      || (!hasLiveNewSessionCreation(sessionId) && (isInterruptedCreationDraft(record) || needsHostCreation(record)))));
  if (!localFailure && !savedDraft && !removableCreation) return remove();
  const release = localFailure ? beginNewSessionReturnToEdit(sessionId) : null;
  if (localFailure && !release) throw new Error(i18n.t('session.new.worktreeCleanupPending'));
  const retire = async (preserveUnsent = false) => {
    if (!isCurrent()) return;
    const releaseRetire = holdDurableOutboxCreation(sessionId);
    try {
      const readAfterConflict = (error: unknown, previous: DurableOutboxRecord) => {
        if (!isMobileAuthOwnerCurrent(owner)) throw new Error('STALE_AUTH_OWNER');
        if (!isCurrent()) return null;
        if (!(error instanceof Error) || error.message !== 'OUTBOX_STALE_WRITE') throw error;
        const current = getCurrentMobileOutboxRecords().find(r => r.deviceId === deviceId
          && r.item.sessionId === sessionId && r.item.clientId === previous.item.clientId);
        if (!current || current.historyConfirmed || current.cancelRequested) return null;
        if (current === previous || current.accountId !== previous.accountId
          || current.localSeq !== previous.localSeq || current.createdAt !== previous.createdAt
          || !!current.creation !== !!previous.creation
          || (isDurableCreationDraft(current) && !isDurableCreationDraft(previous))) throw error;
        return current;
      };
      const group = getCurrentMobileOutboxRecords().filter(r => r.deviceId === deviceId && r.item.sessionId === sessionId);
      let preserveFollowUps = preserveUnsent && group.some(r => r.creation && (isCommittedCreationInput(r) || r.enqueueStarted));
      let hasRecovery = localFailure || !!savedDraft;
      const retireRecord = async (initial: DurableOutboxRecord) => {
        let current = initial;
        for (;;) {
          if (!isMobileAuthOwnerCurrent(owner)) throw new Error('STALE_AUTH_OWNER');
          if (!isCurrent()) return;
          const preserveCommitted = preserveUnsent && isCommittedCreationInput(current);
          if (preserveUnsent && current.creation && current.enqueueStarted) {
            preserveFollowUps = true;
            return;
          }
          if (preserveCommitted) preserveFollowUps = true;
          try {
            if (preserveCommitted) {
              await mobileDurableOutbox.update(current, { state: 'failed', error: undefined });
            } else {
              await mobileDurableOutbox.update(current, {
                suspended: true, state: 'host-owned', cleanupOutcome: 'cancelled', cancelRequested: true, error: undefined,
              });
            }
            return;
          } catch (error) {
            const next = readAfterConflict(error, current);
            if (!next) return;
            if (preserveUnsent && next.creation && (isCommittedCreationInput(next) || next.enqueueStarted)) {
              preserveFollowUps = true;
              current = next;
              continue;
            }
            if (hasUncreatedHostSession(next) && !canDiscardUncreatedSession(next)) throw error;
            if (hasUncreatedHostSession(current) && !hasUncreatedHostSession(next)) throw error;
            if (isDurableOutboxUnsent(current) && !isDurableOutboxUnsent(next)) throw error;
            current = next;
          }
        }
      };
      for (const record of group) {
        if (!isMobileAuthOwnerCurrent(owner)) throw new Error('STALE_AUTH_OWNER');
        if (!isCurrent()) return;
        if (preserveFollowUps && !record.creation) continue;
        hasRecovery = true;
        await retireRecord(record);
      }
      if (!isMobileAuthOwnerCurrent(owner)) throw new Error('STALE_AUTH_OWNER');
      if (!hasRecovery || !isCurrent()) return;
      dismissNewSessionCreation(sessionId, { removeSyntheticRow: true });
      dismissRecoveredPrecreatedSession({ sessionId, deviceId });
    } finally {
      releaseRetire();
    }
  };
  try {
    const unresolvedCreation = getCurrentMobileOutboxRecords().some(record => record.deviceId === deviceId
      && record.item.sessionId === sessionId && hasUncreatedHostSession(record)
      && !canDiscardUncreatedSession(record) && !isDurableOutboxSettled(record));
    if (unresolvedCreation) throw new Error(i18n.t('session.new.worktreeCleanupPending'));
    const prepared = localFailure ? await prepareNewSessionCreationForEdit(sessionId) : null;
    if (!isMobileAuthOwnerCurrent(owner)) throw new Error('STALE_AUTH_OWNER');
    if (!isCurrent()) return;
    if ((prepared && (!task?.hostCreateAttempted || task.worktreeCleanupAcknowledged))
      || (!task && savedDraft?.creation?.cancelled)) {
      await retire();
      return;
    }
    let result: T;
    try {
      result = await remove();
    } catch (error) {
      if (isMissingRow(error)) await retire();
      throw error;
    }
    await retire(status === 'archived');
    return result;
  } finally {
    release?.();
  }
}

export function dismissRecoveredPrecreatedSession(record: { sessionId: string; deviceId: string }): void {
  if (tasks.has(record.sessionId)) return;
  if (remoteSessionStore.getSessionDeviceId(record.sessionId) !== record.deviceId) return;
  const row = remoteSessionStore.getSessions().find((session) => session.id === record.sessionId);
  if (!row) return;
  remoteSessionStore.applySessionPatch(record.deviceId, record.sessionId, { status: 'deleted' });
  remoteSessionStore.setInputProjectionOptimistically(record.sessionId, null);
  remoteSessionStore.clearPendingTitlePreview(record.sessionId);
}

export function hasPendingHostDialogueCreation(sessionId: string, deviceId?: string): boolean {
  if (!sessionId || !deviceId) return false;
  return getCurrentMobileOutboxRecords().some(
    (record) => record.item.sessionId === sessionId
      && record.deviceId === deviceId
      && isPendingHostDialogueCreation(record),
  );
}

export function shouldBlockSessionSync(sessionId: string, deviceId?: string): boolean {
  const status = getNewSessionCreationTask(sessionId)?.status;
  if (status === 'running' || status === 'create-failed') return true;
  return getCurrentMobileOutboxRecords().some(
    (record) => record.item.sessionId === sessionId
      && (!deviceId || record.deviceId === deviceId)
      && isPendingHostDialogueCreation(record),
  );
}

export function subscribeNewSessionCreationTasks(callback: () => void, mode: 'all' | 'delivery' = 'all'): () => void {
  const listeners = mode === 'delivery' ? deliverySubs : subs;
  listeners.add(callback);
  const offOutbox = mobileDurableOutbox.subscribe(callback);
  return () => {
    offOutbox();
    listeners.delete(callback);
  };
}

function getTaskSnapshot(sessionId: string): NewSessionCreationTask | null {
  const current = tasks.get(sessionId);
  if (!current) return getDurableEditTask(sessionId);
  if (!isTaskOwnerCurrent(current)) return null;
  if (!taskSnapshots.has(sessionId)) {
    const task = tasks.get(sessionId);
    taskSnapshots.set(sessionId, task ? { ...task } : null);
  }
  return taskSnapshots.get(sessionId) ?? null;
}

export function useNewSessionCreationTask(sessionId: string): NewSessionCreationTask | null {
  return useSyncExternalStore(subscribeNewSessionCreationTasks, () => getTaskSnapshot(sessionId));
}

export function usePendingHostDialogueCreation(sessionId: string, deviceId?: string): boolean {
  return useSyncExternalStore(
    subscribeNewSessionCreationTasks,
    () => hasPendingHostDialogueCreation(sessionId, deviceId),
  );
}

export interface StashedNewSessionDraft {
  deviceId: string;
  deviceName: string;
  draft: NewSessionDraft;
  attachments: readonly RemoteSerializedAttachment[];
  notice?: string | null;
  collabDraft: OrcaWorkerFormValue | null;
}

export function stashNewSessionDraftForEdit(
  task: NewSessionCreationTask,
  override?: {
    draft?: NewSessionDraft;
    attachments?: readonly RemoteSerializedAttachment[];
    notice?: string | null;
  },
): void {
  const current = tasks.get(task.sessionId);
  if (!current || current.deviceId !== task.deviceId || !isTaskOwnerCurrent(current)) return;
  const baseDraft = task.precreatedWorktree
    ? {
        ...task.draft,
        workingDir: task.precreatedWorktree.originalWorkingDir,
      }
    : task.draft;
  const value: StashedNewSessionDraft = {
    deviceId: task.deviceId,
    deviceName: task.deviceName,
    draft: override?.draft
      ? {
          ...override.draft,
          workingDir: baseDraft.workingDir,
        }
      : baseDraft,
    attachments: override?.attachments ?? task.attachments,
    notice: override?.notice ?? null,
    collabDraft: task.collabDraft ?? null,
  };
  current.editDraft = { owner: getMobileAuthOwner(), value };
  current.readyForEdit = 'memory';
  emit();
}

export function drainStashedNewSessionDraft(sessionId?: string, deviceId?: string): StashedNewSessionDraft | null {
  if (!sessionId || !deviceId) return null;
  const task = tasks.get(sessionId);
  if (!task || task.deviceId !== deviceId || !isTaskOwnerCurrent(task)
    || !task.editDraft || !isMobileAuthOwnerCurrent(task.editDraft.owner)) return null;
  const { value } = task.editDraft;
  dismissNewSessionCreation(sessionId, { removeSyntheticRow: true });
  return value;
}

export async function recoverSavedCreationComposer(sessionId: string, deviceId: string): Promise<void> {
  const owner = getMobileAuthOwner();
  const guard = () => {
    if (!isMobileAuthOwnerCurrent(owner)) throw new Error('OUTBOX_OWNER_CHANGED');
  };
  await mobileDurableOutbox.reconcileDrafts(sessionId);
  guard();
  const [document, legacyText] = await Promise.all([
    readComposerDocumentDraft(sessionId),
    readComposerDraft(sessionId),
  ]);
  guard();
  const before = document ?? textComposerDocument(legacyText ?? '');
  const text = composerDocumentProjectedText(before);
  if (!text) return;
  const after = { ...before, nodes: before.nodes.filter(node => node.type === 'quote') };
  await appendNewSessionEditComposer(sessionId, deviceId, {
    text, attachments: [], draftHandoff: { before, after },
  });
}

export async function appendNewSessionEditComposer(sessionId: string, deviceId: string, input: {
  text: string;
  attachments: readonly RemoteSerializedAttachment[];
  notice?: string | null;
  draftHandoff?: DurableOutboxRecord['draftHandoff'];
  getUploadedSource?: (id: string) => MobileLocalAttachmentUploadCandidate | undefined;
}): Promise<RemoteSerializedAttachment[]> {
  const owner = getMobileAuthOwner();
  const task = tasks.get(sessionId);
  const memory = task?.deviceId === deviceId && isTaskOwnerCurrent(task) ? task.editDraft?.value : undefined;
  const record = getCurrentMobileOutboxRecords().find(record => record.deviceId === deviceId
    && record.item.sessionId === sessionId && isDurableEditRecord(record));
  const draft = record?.creation?.draft ?? memory?.draft;
  if (!draft) throw new Error(i18n.t('session.outbox.restoreFailed'));
  const original = record ? record.item.attachmentSlots.filter(
    (file): file is RemoteSerializedAttachment => file !== null) : memory!.attachments;
  const { merged, dropped } = mergeAttachmentsWithinLimit(original, input.attachments);
  const nextDraft = { ...draft, firstMessage: [draft.firstMessage, input.text].filter(Boolean).join('\n\n') };
  const notice = [record?.creation?.notice ?? memory?.notice, input.notice,
    dropped.length ? i18n.t('session.screen.attachmentsNotCarriedBack', { count: dropped.length }) : null,
  ].filter(Boolean).join('\n') || undefined;
  if (record?.creation) {
    const added = merged.filter(file => !original.some(existing => existing.id === file.id));
    const sources = added.map(file => input.getUploadedSource?.(file.id));
    const copies: DurableOutboxRecord = { ...record, uploads: [] };
    const { retainOutboxFile, removeRetainedOutboxFiles, outboxAttachmentNeedsLocalBytes } = await import('./durableOutboxFiles');
    try {
      for (let index = 0; index < added.length; index++) {
        if (!isMobileAuthOwnerCurrent(owner)) throw new Error('OUTBOX_STALE_WRITE');
        const source = sources[index];
        if (source) copies.uploads.push(await retainOutboxFile(record, record.item.attachmentSlots.length + index, source));
        else if (outboxAttachmentNeedsLocalBytes(added[index])) {
          throw new Error(i18n.t('session.screen.attachmentsNotCarriedBack', { count: 1 }));
        }
      }
      if (!isMobileAuthOwnerCurrent(owner) || !getCurrentMobileOutboxRecords().includes(record)) {
        throw new Error('OUTBOX_STALE_WRITE');
      }
      await mobileDurableOutbox.update(record, {
        ...(input.draftHandoff ? { draftHandoff: input.draftHandoff } : {}),
        creation: {
          ...record.creation,
          draft: nextDraft,
          orcaEnable: syncCreationOrcaEnable({
            collabDraft: record.creation.collabDraft,
            firstMessage: nextDraft.firstMessage,
            existingOrcaEnable: record.creation.orcaEnable,
            collabApplied: record.creation.collabApplied,
          }),
          notice,
        },
        uploads: [...record.uploads, ...copies.uploads],
        item: { ...record.item,
          text: [record.item.text, input.text].filter(Boolean).join('\n\n'),
          attachmentSlots: [...record.item.attachmentSlots, ...added],
          slotMeta: [...record.item.slotMeta, ...added.map(file => ({
            kind: file.category === 'image' ? 'image' as const : 'file' as const, previewUri: null,
          }))],
        },
      });
    } catch (error) {
      await removeRetainedOutboxFiles(copies).catch(() => undefined);
      throw error;
    }
    if (input.draftHandoff) await mobileDurableOutbox.reconcileDrafts(sessionId);
  } else {
    stashNewSessionDraftForEdit(task!, { draft: nextDraft, attachments: merged, notice });
    if (input.draftHandoff) {
      await reconcileCommittedComposerDraft(sessionId, input.draftHandoff, () => {
        if (!isMobileAuthOwnerCurrent(owner)) throw new Error('OUTBOX_OWNER_CHANGED');
      });
    }
  }
  return dropped;
}

export function markNewSessionDurableEditReady(sessionId: string, deviceId: string): void {
  const task = tasks.get(sessionId);
  if (!task || task.deviceId !== deviceId || task.status !== 'create-failed' || !isTaskOwnerCurrent(task)) return;
  task.readyForEdit = 'durable';
  task.durableEditOwner = getMobileAuthOwner();
  emit();
}

export function completeNewSessionDurableEdit(sessionId: string, deviceId: string): (() => void) | undefined {
  const task = tasks.get(sessionId);
  if (task && (task.deviceId !== deviceId || task.readyForEdit !== 'durable'
    || !isTaskOwnerCurrent(task) || !task.durableEditOwner
    || !isMobileAuthOwnerCurrent(task.durableEditOwner))) return;
  const record = getCurrentMobileOutboxRecords().find(record => record.item.sessionId === sessionId
    && record.deviceId === deviceId && isDurableEditRecord(record));
  if (!task && !record) return;
  const owner = getMobileAuthOwner();
  const claims = claimedDurableEdits;
  const key = record ? durableEditKey(record) : undefined;
  if (key) claims.set(key, (claims.get(key) ?? 0) + 1);
  dismissNewSessionCreation(sessionId, { removeSyntheticRow: true });
  if (!task) {
    dismissRecoveredPrecreatedSession({ sessionId, deviceId });
    emit();
  }
  let released = false;
  return () => {
    if (released || !key) return;
    released = true;
    const remaining = (claims.get(key) ?? 1) - 1;
    if (remaining > 0) { claims.set(key, remaining); return; }
    claims.delete(key);
    if (!isMobileAuthOwnerCurrent(owner)) return;
    const latest = getCurrentMobileOutboxRecords().find(record => durableEditKey(record) === key);
    if (latest && restoreNewSessionDurableEdit(latest)) emit();
  };
}

function failTask(task: InternalTask, status: 'create-failed' | 'enqueue-failed', error: string): void {
  task.params.endBackgroundDelivery?.();
  cancelSessionStart(task.sessionId, task.firstMessageClientId);
  if (!tasks.has(task.sessionId)) return;
  if (!isTaskOwnerCurrent(task)) {
    cancelStaleOwnerTask(task);
    return;
  }
  task.status = status;
  task.error = error;
  if (status === 'enqueue-failed') {
    remoteSessionStore.setInputProjectionOptimistically(task.sessionId, null);
    remoteSessionStore.clearPendingTitlePreview(task.sessionId);
    remoteSessionStore.applySessionPatch(task.deviceId, task.sessionId, {
      pendingLocalCreation: false,
    });
    remoteSessionStore.applySessionPatch(task.deviceId, task.sessionId, {
      title: DEFAULT_DRAFT_SESSION_TITLE,
    });
  }
  emit();
}

function forgetPrecreatedRecoveryRecord(task: InternalTask): void {
  const precreated = task.params.precreatedWorktree;
  const accountId = task.params.precreatedWorktreeAccountId?.trim();
  if (!precreated || !accountId || !isTaskOwnerCurrent(task)) return;
  void forgetPendingPrecreatedWorktree(accountId, {
    sessionId: task.sessionId,
    recoveryKey: precreated.recoveryKey,
    ...(precreated.createdAt !== undefined ? { createdAt: precreated.createdAt } : {}),
  }).catch(() => undefined);
}

function finishTask(task: InternalTask): void {
  if (!tasks.has(task.sessionId)) return;
  if (!isTaskOwnerCurrent(task)) {
    cancelStaleOwnerTask(task);
    return;
  }
  forgetPrecreatedRecoveryRecord(task);
  tasks.delete(task.sessionId);
  task.handedOff = true;
  emit();
}

function exactSessionFromProbe(value: unknown, sessionId: string): RemoteSession | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return (value as { id?: unknown }).id === sessionId
    ? value as RemoteSession
    : null;
}

async function persistPrecreatedSessionCreateStarted(task: InternalTask): Promise<void> {
  const precreated = task.precreatedWorktree;
  if (!precreated || task.precreatedWorktreeSessionCreateStarted) return;
  const accountId = task.params.precreatedWorktreeAccountId?.trim();
  if (!accountId) throw new Error(i18n.t('session.new.worktreeCleanupPending'));
  assertTaskOwnerCurrent(task);
  const persisted = await registerPendingPrecreatedWorktree(accountId, {
    sessionId: task.sessionId,
    deviceId: task.deviceId,
    path: precreated.path,
    recoveryKey: precreated.recoveryKey,
    createdAt: precreated.createdAt ?? Date.now(),
    phase: 'session-create-started',
  });
  assertTaskOwnerCurrent(task);
  if (!persisted) throw new Error(i18n.t('session.new.worktreeCleanupPending'));
  task.precreatedWorktreeSessionCreateStarted = true;
}

async function createSessionIdempotent(
  task: InternalTask,
  effectiveDraft: NewSessionDraft,
): Promise<{ workDir: string | null; session?: RemoteSession; finalDraft: NewSessionDraft }> {
  const { maker } = task.params.transport;
  const sleep = task.params.sleep ?? realSleep;
  const deferRuntimeStart = shouldDeferDialogueRuntimeStart(effectiveDraft, {
    hasPrecreatedWorktree: Boolean(task.precreatedWorktree),
    hasOrcaEnable: Boolean(task.params.orcaEnable),
  });
  let createOpts = {
    ...buildRemoteCreateSessionOptions(effectiveDraft, task.precreatedWorktree?.originalWorkingDir),
    id: task.sessionId,
    ...(deferRuntimeStart ? { deferRuntimeStart: true } : {}),
  };

  if (task.precreatedWorktree) {
    if (task.precreatedWorktreeSessionCreateStarted) {
      assertTaskOwnerCurrent(task);
      const existing = exactSessionFromProbe(await maker.getSession(task.sessionId), task.sessionId);
      assertTaskOwnerCurrent(task);
      if (existing) return { workDir: existing.workingDir ?? null, finalDraft: effectiveDraft };
      throw new Error(i18n.t('session.new.worktreeCleanupPending'));
    }
    await persistPrecreatedSessionCreateStarted(task);
    assertTaskOwnerCurrent(task);
    if (task.params.revalidateDraftAfterAuth) {
      const auth = await task.params.confirmUnauthenticated();
      assertTaskOwnerCurrent(task);
      if (auth?.unauthenticated) {
        const pwt = task.precreatedWorktree;
        const ledger = (phase: 'precreated' | 'session-create-started') =>
          task.params.precreatedWorktreeAccountId && pwt
            ? registerPendingPrecreatedWorktree(task.params.precreatedWorktreeAccountId, {
                sessionId: task.sessionId,
                deviceId: task.deviceId,
                path: pwt.path,
                recoveryKey: pwt.recoveryKey,
                createdAt: pwt.createdAt ?? Date.now(),
                phase,
              })
            : Promise.resolve(false);
        const decision = await resolveStartedDowngradeOrCommit({
          downgrade: () => ledger('precreated'),
          restoreStarted: () => ledger('session-create-started'),
        });
        if (decision === 'downgraded') {
          task.precreatedWorktreeSessionCreateStarted = false;
        } else {
          const retried = await ledger('precreated');
          if (retried) task.precreatedWorktreeSessionCreateStarted = false;
        }
        task.params.onUnauthenticated();
        throw new Error(task.params.authGateHint);
      }
      if (auth?.fresh) {
        const patch = await task.params.revalidateDraftAfterAuth(auth.fresh);
        assertTaskOwnerCurrent(task);
        if (patch) {
          effectiveDraft = { ...effectiveDraft, ...patch };
          createOpts = {
            ...buildRemoteCreateSessionOptions(effectiveDraft, task.precreatedWorktree?.originalWorkingDir),
            id: task.sessionId,
          };
        }
      }
    }
    try {
      assertTaskOwnerCurrent(task);
      if (task.attachmentCreateRequest?.cancelled) throw new StaleNewSessionOwnerError();
      task.hostCreateAttempted = true;
      const created = await maker.createSession(createOpts);
      assertTaskOwnerCurrent(task);
      const result = normalizeCreateSessionResult(created);
      if (!result || result.sessionId !== task.sessionId) {
        throw new Error(i18n.t('session.new.worktreeCleanupPending'));
      }
      return {
        workDir: result.workDir ?? null,
        ...(result.session ? { session: result.session } : {}),
        finalDraft: effectiveDraft,
      };
    } catch (error) {
      if (isStaleNewSessionOwnerError(error)) throw error;
      try {
        assertTaskOwnerCurrent(task);
        const probed = exactSessionFromProbe(
          await maker.getSession(task.sessionId),
          task.sessionId,
        );
        assertTaskOwnerCurrent(task);
        if (probed) return { workDir: probed.workingDir ?? null, finalDraft: effectiveDraft };
      } catch (probeError) {
        if (isStaleNewSessionOwnerError(probeError)) throw probeError;
      }
      const nextStep = isTransientRemoteError(error)
        ? 'session.new.worktreeCleanupPending'
        : 'session.new.createRejectedResend';
      throw new Error(`${formatRemoteError(error)}\n${i18n.t(nextStep)}`);
    }
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      try {
        assertTaskOwnerCurrent(task);
        const probed = exactSessionFromProbe(
          await maker.getSession(task.sessionId),
          task.sessionId,
        );
        assertTaskOwnerCurrent(task);
        if (!probed) throw new Error('Invalid remote session ownership response');
        return { workDir: probed.workingDir ?? null, finalDraft: effectiveDraft };
      } catch (error) {
        if (isStaleNewSessionOwnerError(error)) throw error;
      }
      assertTaskOwnerCurrent(task);
      if (task.attachmentCreateRequest?.cancelled) throw new StaleNewSessionOwnerError();
      await sleep(CREATE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
      assertTaskOwnerCurrent(task);
    }
    try {
      assertTaskOwnerCurrent(task);
      if (task.attachmentCreateRequest?.cancelled) throw new StaleNewSessionOwnerError();
      task.hostCreateAttempted = true;
      const created = await maker.createSession(createOpts);
      assertTaskOwnerCurrent(task);
      const result = normalizeCreateSessionResult(created);
      if (!result) throw new Error(i18n.t('session.new.noSessionIdReturned'));
      if (result.sessionId !== task.sessionId) {
        throw new Error(i18n.t('session.new.sessionIdNotAdopted'));
      }
      return {
        workDir: result.workDir ?? null,
        ...(result.session ? { session: result.session } : {}),
        finalDraft: effectiveDraft,
      };
    } catch (err) {
      if (isStaleNewSessionOwnerError(err)) throw err;
      if (!isTransientRemoteError(err)) throw err;
      lastErr = err;
    }
  }
  try {
    assertTaskOwnerCurrent(task);
    const probed = exactSessionFromProbe(
      await maker.getSession(task.sessionId),
      task.sessionId,
    );
    assertTaskOwnerCurrent(task);
    if (!probed) throw new Error('Invalid remote session ownership response');
    return { workDir: probed.workingDir ?? null, finalDraft: effectiveDraft };
  } catch (error) {
    if (isStaleNewSessionOwnerError(error)) throw error;
  }
  throw lastErr;
}

async function isFirstMessageApplied(task: InternalTask): Promise<boolean | null> {
  const { maker } = task.params.transport;
  const clientId = task.firstMessageClientId;
  if (remoteSessionStore.getMessages(task.sessionId).some(
    (message) => message.clientId === clientId,
  )) return true;
  try {
    assertTaskOwnerCurrent(task);
    const projectionEpochAtRequestStart =
      remoteSessionStore.captureInputProjectionAuthorityEpoch(task.sessionId);
    const projection = await maker.input.getProjection(task.sessionId);
    assertTaskOwnerCurrent(task);
    const accepted = remoteSessionStore.setInputProjectionIfCurrent(
      task.sessionId,
      projection,
      projectionEpochAtRequestStart,
    );
    const current = accepted ? projection : remoteSessionStore.getInputProjection(task.sessionId);
    if (current.pendingQueue.some((item) => item.clientId === clientId)) return true;
  } catch (error) {
    if (isStaleNewSessionOwnerError(error)) throw error;
    return null;
  }
  try {
    assertTaskOwnerCurrent(task);
    const list: unknown = await maker.listMessages(task.sessionId, { limit: PROBE_MESSAGE_WINDOW_LIMIT });
    assertTaskOwnerCurrent(task);
    const wrapped = (list as { messages?: unknown } | null)?.messages;
    const messages: { clientId?: string }[] = Array.isArray(wrapped)
      ? wrapped as { clientId?: string }[]
      : Array.isArray(list) ? list as { clientId?: string }[] : [];
    if (messages.some((message) => message.clientId === clientId)) return true;
    if (messages.length >= PROBE_MESSAGE_WINDOW_LIMIT) return null;
    return false;
  } catch (error) {
    if (isStaleNewSessionOwnerError(error)) throw error;
    return null;
  }
}

function isTaskOwnerCurrent(task: InternalTask): boolean {
  return !task.attachmentAbort?.signal.aborted && isMobileAuthOwnerCurrent(task.owner) && (task.params.isCurrentOwner?.() ?? true);
}

function assertTaskOwnerCurrent(task: InternalTask): void {
  if (!isTaskOwnerCurrent(task)) throw new StaleNewSessionOwnerError();
}

function cancelStaleOwnerTask(task: InternalTask): void {
  if (tasks.get(task.sessionId) !== task) return;
  task.attachmentAbort?.abort();
  task.params.attachmentEntry?.releaseEditor();
  cancelSessionStart(task.sessionId, task.firstMessageClientId);
  tasks.delete(task.sessionId);
  const session = remoteSessionStore.getSessions().find(
    (item) => item.id === task.sessionId && item.pendingLocalCreation === true,
  );
  if (session && remoteSessionStore.getSessionDeviceId(task.sessionId) === task.deviceId) {
    remoteSessionStore.applySessionPatch(task.deviceId, task.sessionId, { status: 'deleted' });
    remoteSessionStore.setInputProjectionOptimistically(task.sessionId, null);
    remoteSessionStore.clearPendingTitlePreview(task.sessionId);
  }
  emit();
}

async function runPipeline(task: InternalTask, retry = false): Promise<void> {
  const timer = startNewSessionCreationTimer({
    startedAt: task.startedAt,
    clientId: task.firstMessageClientId,
    agentKind: task.draft.agentKind,
    durable: Boolean(task.params.transport.handoffFirstMessage),
    worktree: Boolean(task.params.precreatedWorktree),
    retry,
  });
  try {
    await runPipelineSteps(task, timer);
  } finally {
    try {
      logNewSessionCreationTiming(timer.finish(task.handedOff ? 'handed-off'
        : task.status === 'running' ? 'dismissed' : task.status));
    } catch {
    }
  }
}

async function runPipelineSteps(task: InternalTask, timer: NewSessionCreationTimer): Promise<void> {
  const phase = (value: SlowSendPhase) => {
    task.phase = value;
    mobileDebugLog('debug', 'new-session', 'creation phase', {
      client: task.firstMessageClientId.slice(-8), phase: value,
      elapsedMs: Date.now() - task.startedAt,
    });
    emit('progress');
  };
  let params = task.params;
  const sessionId = task.sessionId;
  try {
    assertTaskOwnerCurrent(task);
  } catch {
    cancelStaleOwnerTask(task);
    return;
  }
  void params.transport.subscribe(`session:${sessionId}`, params.deviceId, ['sessions', `session:${sessionId}`]).catch(() => undefined);
  try {
    if (params.attachmentEntry) {
      phase('uploading');
      const prepared = await params.attachmentEntry.prepare(
        () => tasks.get(sessionId) === task && isTaskOwnerCurrent(task), task.attachmentAbort!.signal,
        (item) => {
          if (tasks.get(sessionId) !== task || !isTaskOwnerCurrent(task)) return;
          task.attachmentPreview = item;
          emit('progress');
        },
      );
      assertTaskOwnerCurrent(task);
      if (tasks.get(sessionId) !== task) return;
      params = task.params = prepared;
      task.draft = prepared.draft;
      task.attachments = prepared.attachments;
      task.precreatedWorktree = prepared.precreatedWorktree;
      task.attachmentPreview = undefined;
      if (!prepared.transport.handoffFirstMessage) {
        const session = synthesizeSession(prepared);
        const queued = attachFirstMessageSessionReferences(buildQueuedTextMessage(
          session, prepared.draft.firstMessage, new Date(task.startedAt), task.firstMessageClientId,
          { attachments: [...prepared.attachments], voiceDictation: prepared.draft.voiceDictation === true },
        ), task.firstMessageSessionRefs);
        remoteSessionStore.setInputProjectionOptimistically(sessionId, buildOptimisticProjection(sessionId, queued));
      }
      emit();
    }
    const { maker, openLink, subscribe } = params.transport;
    if (params.transport.handoffFirstMessage && !params.resolveModelRoute && !task.draft.modelGroup) {
      const record = getCurrentMobileOutboxRecords().find(record => record.deviceId === params.deviceId
        && record.item.sessionId === sessionId && record.item.clientId === task.firstMessageClientId);
      if (!task.enteredWithAttachments && record?.creation?.editReady && isDurableEditRecord(record)) {
        await mobileDurableOutbox.update(record, { suspended: false, state: 'queued', error: undefined,
          creation: { ...record.creation, editReady: undefined } });
        assertTaskOwnerCurrent(task);
      }
    }
    timer.lap('claim');
    await withTransientRemoteRetry(async () => {
      assertTaskOwnerCurrent(task);
      await openLink(params.deviceId);
      assertTaskOwnerCurrent(task);
      await subscribe(`new-session:${params.deviceId}`, params.deviceId, ['sessions']);
      assertTaskOwnerCurrent(task);
    });
    timer.lap('link');
    phase('checkingModel');
    if (params.resolveModelRoute && !task.modelRouteResolved) {
      const routed = await params.resolveModelRoute(task.draft);
      assertTaskOwnerCurrent(task);
      if (tasks.get(sessionId) !== task) return;
      if (routed === 'cancelled') {
        cancelStaleOwnerTask(task);
        return;
      }
      if (routed) {
        if (routed.draft !== task.draft) {
          const record = getCurrentMobileOutboxRecords().find(record => record.deviceId === params.deviceId
            && record.item.sessionId === sessionId && record.item.clientId === task.firstMessageClientId);
          if (record?.creation && !record.creation.hostCreated) {
            const { agentKind, providerId, model, effort, fastMode, pluginEngine, agentDeviceId } = routed.draft;
            await mobileDurableOutbox.update(record, {
              creation: { ...record.creation, draft: { ...record.creation.draft,
                agentKind, providerId, model, effort, fastMode, pluginEngine, agentDeviceId,
              } },
            });
            assertTaskOwnerCurrent(task);
            if (tasks.get(sessionId) !== task) return;
          }
        }
        task.modelRouteResolved = true;
        task.modelRouteApplied = true;
        task.draft = routed.draft;
        params.draft = routed.draft;
        if (routed.confirmUnauthenticated) {
          params.confirmUnauthenticated = routed.confirmUnauthenticated;
        }
        if (routed.revalidateDraftAfterAuth) {
          params.revalidateDraftAfterAuth = routed.revalidateDraftAfterAuth;
        }
        if (routed.authGateHint !== undefined) {
          params.authGateHint = routed.authGateHint;
        }
        if (routed.beforeSessionCreate) {
          params.beforeSessionCreate = routed.beforeSessionCreate;
        }
        if (routed.onSessionCreated) {
          params.onSessionCreated = routed.onSessionCreated;
        }
      }
    }
    if (task.draft.modelGroup && !task.modelRouteResolved) {
      throw new Error(i18n.t('session.screen.createFailedDefault'));
    }
    const freshUnauthenticated = (async (): Promise<{ unauthenticated: boolean; fresh: DeviceProvidersPayload | null } | null> => {
      if (!isTaskOwnerCurrent(task)) return null;
      try {
        const value = await params.confirmUnauthenticated();
        if (!isTaskOwnerCurrent(task)) return null;
        return value;
      } catch {
        return { unauthenticated: false, fresh: null };
      }
    })();
    const auth = await freshUnauthenticated;
    timer.lap('modelCheck');
    assertTaskOwnerCurrent(task);
    if (auth?.unauthenticated) {
      params.onUnauthenticated();
      throw new Error(params.authGateHint);
    }
    let draftPatch: Partial<NewSessionDraft> | null = null;
    if (auth?.fresh && params.revalidateDraftAfterAuth) {
      draftPatch = await params.revalidateDraftAfterAuth(auth.fresh);
      assertTaskOwnerCurrent(task);
    }
    const finalDraft: NewSessionDraft = draftPatch ? { ...task.draft, ...draftPatch } : task.draft;
    timer.lap('revalidate');

    phase('creating');
    const creationDraft = params.transport.handoffFirstMessage ? finalDraft
      : await resolveNewSessionSkillDraft(finalDraft, params.deviceId, maker);
    timer.lap('skill');
    assertTaskOwnerCurrent(task);
    if (params.beforeSessionCreate) {
      try {
        await params.beforeSessionCreate(sessionId);
      } catch {
      }
      assertTaskOwnerCurrent(task);
      if (tasks.get(sessionId) !== task) return;
    }
    const epochBeforeCreate = params.transport.getConnectionEpoch?.(params.deviceId);
    beginSessionStart(sessionId, task.firstMessageClientId);
    const createOutcome = await createSessionIdempotent(task, creationDraft);
    const epochAfterCreate = params.transport.getConnectionEpoch?.(params.deviceId);
    task.modelRouteResolved = true;
    timer.lap('create');
    if (task.attachmentCreateRequest) task.attachmentCreateRequest.written = true;
    const effectiveFinalDraft = createOutcome.finalDraft;
    assertTaskOwnerCurrent(task);
    if (!tasks.has(sessionId)) return;
    remoteSessionStore.applySessionPatch(params.deviceId, sessionId, { creationPreviewOnly: false });
    forgetPrecreatedRecoveryRecord(task);
    if (params.onSessionCreated && !task.sessionCreatedNotified) {
      task.sessionCreatedNotified = true;
      try {
        await params.onSessionCreated(sessionId);
      } catch {
      }
      assertTaskOwnerCurrent(task);
    }

    phase('sending');
    let freshSession: RemoteSession | null = null;
    let handoffConnectionEpoch: number | undefined;
    if (createOutcome.session) {
      freshSession = createOutcome.session;
      const epochNow = params.transport.getConnectionEpoch?.(params.deviceId);
      if (
        epochBeforeCreate !== undefined
        && epochBeforeCreate === epochAfterCreate
        && epochNow === epochAfterCreate
      ) {
        handoffConnectionEpoch = epochAfterCreate;
      }
      remoteSessionStore.upsertDeviceSession(params.deviceId, params.deviceName, {
        ...freshSession,
        pendingLocalCreation: true,
      });
    } else {
      try {
        assertTaskOwnerCurrent(task);
        const epochBeforeRead = params.transport.getConnectionEpoch?.(params.deviceId);
        freshSession = await maker.getSession(sessionId);
        assertTaskOwnerCurrent(task);
        const epochAfterRead = params.transport.getConnectionEpoch?.(params.deviceId);
        if (epochBeforeRead !== undefined && epochBeforeRead === epochAfterRead) {
          handoffConnectionEpoch = epochAfterRead;
        }
        remoteSessionStore.upsertDeviceSession(params.deviceId, params.deviceName, {
          ...freshSession,
          pendingLocalCreation: true,
        });
      } catch (error) {
        if (isStaleNewSessionOwnerError(error)) throw error;
        freshSession = null;
        handoffConnectionEpoch = undefined;
      }
    }
    timer.lap('read');

    let handoffSession: RemoteSession | null = freshSession;
    if (params.orcaEnable && freshSession?.orcaRole !== 'lead') {
      assertTaskOwnerCurrent(task);
      try {
        await enableOrcaTeam(maker, sessionId, params.orcaEnable);
        assertTaskOwnerCurrent(task);
        remoteSessionStore.applySessionPatch(params.deviceId, sessionId, { orcaRole: 'lead' });
        if (handoffSession) handoffSession = { ...handoffSession, orcaRole: 'lead' };
      } catch (error) {
        if (isStaleNewSessionOwnerError(error)) throw error;
        rememberOrcaStartFailure(sessionId, describeOrcaError(error, null));
      }
      assertTaskOwnerCurrent(task);
      timer.lap('team');
    }

    if (params.planModeArm && !params.transport.handoffFirstMessage) {
      assertTaskOwnerCurrent(task);
      try {
        await maker.setPlanMode(sessionId, true);
      } catch {
      }
      assertTaskOwnerCurrent(task);
      timer.lap('planMode');
    }

    const sessionForQueue = freshSession ?? {
      ...synthesizeSession(params, effectiveFinalDraft),
      ...(createOutcome.workDir ? { workingDir: createOutcome.workDir } : {}),
    };
    if (!freshSession && (draftPatch !== null || effectiveFinalDraft !== finalDraft || task.modelRouteApplied)) {
      remoteSessionStore.upsertDeviceSession(params.deviceId, params.deviceName, sessionForQueue);
    }
    if (!freshSession) {
      const row = remoteSessionStore.getSessions()
        .find((session) => session.id === sessionId && session.deviceLinkDeviceId === params.deviceId);
      if (row && row.source === undefined) {
        remoteSessionStore.applySessionPatch(params.deviceId, sessionId, { source: null });
      }
    }
    const queuedDraft = attachFirstMessageSessionReferences(buildQueuedTextMessage(
      sessionForQueue,
      effectiveFinalDraft.firstMessage,
      new Date(),
      task.firstMessageClientId,
      { attachments: [...params.attachments], voiceDictation: effectiveFinalDraft.voiceDictation === true },
    ), task.firstMessageSessionRefs);
    if (params.transport.handoffFirstMessage) {
      try {
        if (handoffSession && handoffConnectionEpoch !== undefined) {
          await params.transport.handoffFirstMessage(queuedDraft, {
            session: handoffSession,
            connectionEpoch: handoffConnectionEpoch,
          });
        } else {
          await params.transport.handoffFirstMessage(queuedDraft);
        }
        timer.lap('handoff');
        assertTaskOwnerCurrent(task);
        remoteSessionStore.applySessionPatch(params.deviceId, sessionId, { pendingLocalCreation: false });
        finishTask(task);
      } catch (error) {
        if (isStaleNewSessionOwnerError(error)) throw error;
        failTask(task, 'enqueue-failed', formatRemoteError(error));
      }
      return;
    }
    let queued = queuedDraft;
    if (params.transport.prepareQueuedMessage) {
      try {
        assertTaskOwnerCurrent(task);
        queued = await params.transport.prepareQueuedMessage(queuedDraft);
        assertTaskOwnerCurrent(task);
      } catch (error) {
        if (isStaleNewSessionOwnerError(error)) throw error;
        failTask(task, 'enqueue-failed', formatRemoteError(error));
        return;
      }
    }
    try {
      assertTaskOwnerCurrent(task);
      const projectionEpochAtRequestStart =
        remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
      const projection = await maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now() });
      assertTaskOwnerCurrent(task);
      remoteSessionStore.setInputProjectionIfCurrent(
        sessionId,
        projection,
        projectionEpochAtRequestStart,
      );
    } catch (error) {
      if (isStaleNewSessionOwnerError(error)) throw error;
      const sleep = task.params.sleep ?? realSleep;
      let confirmedMissing = 0;
      let applied: boolean | null = null;
      for (const delay of ENQUEUE_PROBE_DELAYS_MS) {
        assertTaskOwnerCurrent(task);
        await sleep(delay);
        assertTaskOwnerCurrent(task);
        if (!tasks.has(sessionId)) return;
        applied = await isFirstMessageApplied(task);
        if (applied === true) break;
        if (applied === false) {
          confirmedMissing += 1;
          if (confirmedMissing >= 2) break;
        }
      }
      if (applied !== true) {
        failTask(
          task,
          'enqueue-failed',
          confirmedMissing >= 2
            ? i18n.t('session.new.firstMessageMissingConfirm')
            : i18n.t('session.new.firstMessageUnconfirmed'),
        );
        return;
      }
    }

    if (params.legacyPlanRestore) {
      assertTaskOwnerCurrent(task);
      try {
        await maker.setPermissionMode(sessionId, params.legacyPlanRestore);
      } catch {
      }
      assertTaskOwnerCurrent(task);
    }
    timer.lap('handoff');

    remoteSessionStore.applySessionPatch(params.deviceId, sessionId, { pendingLocalCreation: false });
    finishTask(task);
  } catch (err) {
    if (tasks.get(sessionId) !== task) return;
    if (isStaleNewSessionOwnerError(err) || !isTaskOwnerCurrent(task)) {
      cancelStaleOwnerTask(task);
      return;
    }
    const pending = getCurrentMobileOutboxRecords().find(record => record.deviceId === task.deviceId
      && record.item.sessionId === sessionId && record.item.clientId === task.firstMessageClientId
      && needsHostCreation(record));
    if (pending && isAutoRecoveringRemoteError(err)) {
      dismissNewSessionCreation(sessionId, { keepBackgroundDelivery: true });
      return;
    }
    if (pending) {
      await mobileDurableOutbox.update(pending, { state: 'failed', error: formatRemoteError(err) }).catch(() => undefined);
      if (tasks.get(sessionId) !== task || !isTaskOwnerCurrent(task)) return;
    }
    if (task.attachmentCreateRequest?.cancelled) {
      cancelStaleOwnerTask(task);
      return;
    }
    failTask(task, 'create-failed', formatRemoteError(err));
  }
}
