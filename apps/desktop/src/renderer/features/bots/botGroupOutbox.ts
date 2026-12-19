import { useCallback, useSyncExternalStore } from 'react';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isAnnotationBurnInError } from '@/lib/annotationBurnIn';
import { cleanupStagedChatAttachmentFiles } from '@/lib/chatAttachmentStageCleanup';
import { setBotGroupOutboxAttachmentUrls } from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { isExplicitBotGroupOutboxSubmission, requiresBotGroupOutboxManualRetry } from '../../../shared/botGroupOutboxStorage';
import type { BotGroupOutboxStoredEntry, BotGroupOutboxCommandRequest, BotGroupOutboxCommandResult, BotGroupOutboxExecution } from '../../../shared/botGroupOutboxStorage';
import type {
  BotGroupAttachment,
  BotGroupErrorCode,
  BotGroupMessageView,
  BotGroupQuoteView,
  BotGroupSendInput,
  BotGroupSendResult,
  BotGroupSlowmodeScope,
} from '../../../shared/botGroupChat';
import {
  BotGroupAttachmentPrepareError,
  isVirtualClipboardPath,
  prepareBotGroupAttachmentsForSend,
  toBotGroupAttachmentInputs,
} from './botGroupAttachments';
import type { BotGroupTrackedMention } from './botGroupMentions';
import { botGroupErrorKey } from './botGroupPresentation';
import { recordBotGroupSlowmodeLimit, recordBotGroupSlowmodeSent } from './botGroupSlowmode';
import { botGroupApi, getBotGroupListSnapshot, subscribeBotGroups } from './botGroupStore';
import {
  isNonRetryableChatAuthErrorCode,
  isRecoverableOnAuthStateChange,
  isSameOwnerAuthenticatedState,
  nonRetryableChatAuthErrorCode,
} from './chatError';

export type BotGroupOutboxStatus = 'sending' | 'sent' | 'failed';

export type BotGroupOutboxSendInput = Omit<BotGroupSendInput, 'attachments'>;

export interface BotGroupOutboxDraft {
  input: BotGroupOutboxSendInput;
  signature: string;
  draft: string;
  tracked: readonly BotGroupTrackedMention[];
  quote?: BotGroupQuoteView | null;
  files: readonly AttachedFile[];
  attachmentScope: string;
  slowmodeScope?: BotGroupSlowmodeScope;
  enqueueOperationId?: string;
  editSource?: { groupId: string; clientId: string; revision: number };
}

export function botGroupSendSignature(input: BotGroupOutboxSendInput, attachmentSignature: string): string {
  return JSON.stringify([{ ...input, clientId: undefined }, attachmentSignature]);
}

export interface BotGroupOutboxEntry extends BotGroupOutboxDraft {
  status: BotGroupOutboxStatus;
  createdAt: number;
  after: number;
  attachments: readonly BotGroupAttachment[];
  prepared?: readonly AttachedFile[];
  messageId?: string;
  receiptTick?: number;
  baseline?: number;
  errorKey?: string;
  retryable?: boolean;
  retryAt?: number;
  entryRevision?: number;
  queueOrdinal?: number;
  editHold?: { operationId: string; revision: number };
  coordinated?: boolean;
  enqueueOperationId?: string;
  legacyNeedsExplicitSubmit?: boolean;
}

export interface BotGroupComposerHandle {
  restore: (entry: BotGroupOutboxEntry) => boolean;
  prepareRestore?: () => (() => boolean) | null;
  notifyFailed: (errorKey: string) => void;
}

interface GroupOutbox {
  entries: readonly BotGroupOutboxEntry[];
  chain: Promise<void>;
  claimed: string[];
  latestSequence: number;
  previews: ReadonlyMap<string, readonly BotGroupAttachment[]>;
}

const CLAIMED_LIMIT = 64;
const CONTENT_REFUSALS: ReadonlySet<BotGroupErrorCode> = new Set([
  'TOPIC_POST_FORBIDDEN', 'SLOWMODE_LIMITED', 'TOPIC_LOCKED', 'TOPIC_LOCK_FORBIDDEN', 'QUOTE_UNAVAILABLE',
  'MENTION_UNAVAILABLE', 'ALL_BOTS_MENTION_DISABLED', 'ALL_HUMANS_MENTION_FORBIDDEN',
  'INVALID_PARAMS',
  'INVALID_ATTACHMENT',
  'ATTACHMENT_TOO_LARGE',
]);
const NO_PREVIEWS: ReadonlyMap<string, readonly BotGroupAttachment[]> = new Map();
const EMPTY: readonly BotGroupOutboxEntry[] = [];

let account = getDataOwnerGeneration().dataOwnerId;

function accountChanged(): boolean {
  const current = getDataOwnerGeneration().dataOwnerId;
  return current !== null && current !== account;
}
let generation = 0;
let tick = 0;
const groups = new Map<string, GroupOutbox>();
const composers = new Map<string, BotGroupComposerHandle>();
const listeners = new Set<() => void>();
const preparing = new Map<string, { revision: number | undefined; promise: Promise<readonly AttachedFile[]> }>();

function protectHeldMedia(): void {
  const urls: string[] = [];
  const add = (file: { url?: string | null; annotationSourceUrl?: string }) => {
    if (file.url) urls.push(file.url);
    if (file.annotationSourceUrl) urls.push(file.annotationSourceUrl);
  };
  for (const group of groups.values()) {
    for (const entry of group.entries) {
      entry.files.forEach(add);
      entry.prepared?.forEach(add);
    }
  }
  setBotGroupOutboxAttachmentUrls(urls);
}

function emit(): void {
  protectHeldMedia();
  for (const listener of listeners) listener();
}

function releaseStaged(files: readonly AttachedFile[]): void {
  if (files.length > 0) cleanupStagedChatAttachmentFiles(files);
}

const submitting = new Set<string>();
const entryKey = (groupId: string, clientId: string) => `${groupId}\n${clientId}`;
const durable = () => botGroupApi()?.botGroupOutbox;
const coordinator = () => botGroupApi()?.botGroupOutboxCommand;
let coordinatorInstance: string | undefined;
let coordinatorRevision = 0;
let hasFullCoordinatorSnapshot = false;
let hostOwnsOutbox = false;
const retiredInstances = new Set<string>();
const enqueuing = new Set<string>();
type TimelineViewerPagination = {
  readToken: number;
  hasMoreBefore: boolean;
  beforeSequence: number;
};
const timelineViewers = new Map<string, Set<symbol>>();
const viewerPagination = new Map<string, TimelineViewerPagination>();
const locallyRetained = new Set<string>();

function hasHistoricalSentReceipt(group: GroupOutbox, readToken: number): boolean {
  return group.entries.some(entry => entry.status === 'sent' && (entry.receiptTick ?? 0) < readToken);
}

function hasPendingReceiptReconciliation(): boolean {
  for (const [groupId, group] of groups) {
    if (timelineViewers.has(groupId)) {
      const paging = viewerPagination.get(groupId);
      if (paging?.hasMoreBefore && hasHistoricalSentReceipt(group, paging.readToken)) return true;
    } else if (group.entries.some(entry => entry.status === 'sent')) {
      return true;
    }
  }
  return false;
}
const editOperations = new Map<string, { revision: number; operationId: string }>();
type OutboxAuthControl = {
  pause: (capturedEpoch: number) => 'paused' | 'recovered' | 'inactive';
  resume: () => void;
  epoch: () => number;
};
const wakeCoordinators = new Set<() => void>();
const authControls = new Set<OutboxAuthControl>();
const wakeCoordinator = () => { for (const wake of wakeCoordinators) wake(); };
const captureAuthEpochs = () => new Map([...authControls].map(control => [control, control.epoch()]));
const pauseAuthControls = (epochs: ReadonlyMap<OutboxAuthControl, number>): boolean => {
  let retryNeeded = false;
  for (const control of authControls) {
    const captured = epochs.get(control) ?? control.epoch();
    if (control.pause(captured) === 'recovered') retryNeeded = true;
  }
  return retryNeeded;
};
const resumeAuthControls = () => { for (const control of authControls) control.resume(); };

const waitingForSend = (entry: BotGroupOutboxEntry) =>
  entry.status !== 'sent' && (!hostOwnsOutbox || entry.status === 'sending') && !entry.editHold && !entry.legacyNeedsExplicitSubmit
  && !requiresBotGroupOutboxManualRetry(entry);

function applyCoordinatorResult(result: BotGroupOutboxCommandResult, full = false): void {
  if (retiredInstances.has(result.instanceId)) return;
  if (coordinatorInstance && coordinatorInstance !== result.instanceId) {
    retiredInstances.add(coordinatorInstance);
    coordinatorRevision = 0;
    hasFullCoordinatorSnapshot = false;
  }
  coordinatorInstance = result.instanceId;
  if (result.revision < coordinatorRevision || result.unchanged) return;
  coordinatorRevision = result.revision;
  hostOwnsOutbox = result.legacyNeedsExplicitSubmit === true;
  const received = new Set(result.entries.map(row => entryKey(row.input.groupId, row.input.clientId)));
  if (full) for (const [groupId, group] of groups) {
    const viewing = timelineViewers.has(groupId);
    group.entries = group.entries.filter(row => {
      const key = entryKey(row.input.groupId, row.input.clientId);
      if (received.has(key) || enqueuing.has(key)) {
        locallyRetained.delete(key);
        return true;
      }
      if (viewing && row.status === 'sent' && row.messageId) {
        locallyRetained.add(key);
        return true;
      }
      locallyRetained.delete(key);
      return false;
    });
  }
  for (const value of result.entries) {
    const raw = value as unknown as BotGroupOutboxEntry;
    const group = groupOf(raw.input.groupId);
    const existing = group.entries.find(entry => entry.input.clientId === raw.input.clientId);
    const receiptTick = raw.status !== 'sent'
      ? undefined
      : existing?.receiptTick !== undefined
        ? existing.receiptTick
        : existing?.status === 'sent'
          ? undefined
          : existing || hasFullCoordinatorSnapshot
            ? ++tick
            : undefined;
    const baseRow = hostOwnsOutbox && raw.status !== 'sent' && !isExplicitBotGroupOutboxSubmission(raw)
      ? { ...raw, status: 'failed' as const, legacyNeedsExplicitSubmit: true }
      : raw;
    const row = receiptTick !== undefined
      ? { ...baseRow, receiptTick }
      : baseRow.receiptTick !== undefined
        ? { ...baseRow, receiptTick: undefined }
        : baseRow;
    locallyRetained.delete(entryKey(row.input.groupId, row.input.clientId));
    group.entries = [...group.entries.filter(entry => entry.input.clientId !== row.input.clientId), row]
      .sort((a, b) => (a.queueOrdinal ?? Infinity) - (b.queueOrdinal ?? Infinity));
  }
  if (full) hasFullCoordinatorSnapshot = true;
  emit();
}

async function coordinate(request: BotGroupOutboxCommandRequest): Promise<BotGroupOutboxCommandResult> {
  const call = coordinator();
  if (!call) throw new Error('OUTBOX_COORDINATION_UNAVAILABLE');
  const result = await call(request);
  if (!isDataOwnerGenerationCurrent(request.owner)) throw new Error('OUTBOX_OWNER_CHANGED');
  applyCoordinatorResult(result, true);
  return result;
}

async function refreshCoordinator(force = false): Promise<void> {
  await coordinate({ action: 'snapshot', owner: getDataOwnerGeneration(),
    ...(!force && coordinatorInstance ? { known: { instanceId: coordinatorInstance, revision: coordinatorRevision } } : {}) });
}

function persist(entry: BotGroupOutboxEntry): Promise<unknown> {
  if (coordinator()) return Promise.resolve();
  return durable()?.({ action: 'put', owner: getDataOwnerGeneration(), entry: entry as unknown as BotGroupOutboxStoredEntry }) ?? Promise.resolve();
}
function forgetSaved(entry: BotGroupOutboxEntry): void {
  const { groupId, clientId } = entry.input;
  if (coordinator()) {
    if (entry.entryRevision !== undefined) void coordinate({ action: 'remove', owner: getDataOwnerGeneration(),
      groupId, clientId, entryRevision: entry.entryRevision }).catch(() => undefined);
    return;
  }
  void durable()?.({ action: 'remove', owner: getDataOwnerGeneration(), groupId, clientId }).catch(() => undefined);
}

export function startBotGroupOutbox(): () => void {
  ensureOwner();
  const owner = getDataOwnerGeneration();
  let stopped = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pollingActive = false;
  let accessDenied = false;
  let authPaused = false;
  let authRecoveryEpoch = 0;
  let reconcileRetryPending = false;
  const current = () => !stopped && isDataOwnerGenerationCurrent(owner);
  const detachBackgroundPolling = () => {
    clearInterval(timer);
    timer = undefined;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    if (pollingActive) {
      pollingActive = false;
      window.removeEventListener('online', tick);
      window.removeEventListener('focus', tick);
    }
  };
  const attachBackgroundPolling = () => {
    if (stopped || pollingActive) return;
    pollingActive = true;
    timer = setInterval(tick, 5_000);
    window.addEventListener('online', tick);
    window.addEventListener('focus', tick);
  };
  const pauseForAuth = (capturedEpoch: number): 'paused' | 'recovered' | 'inactive' => {
    if (!current()) return 'inactive';
    if (authRecoveryEpoch !== capturedEpoch) return 'recovered';
    authPaused = true;
    detachBackgroundPolling();
    return 'paused';
  };
  const resumeFromAuth = () => {
    if (!current() || !authPaused) return;
    authPaused = false;
    attachBackgroundPolling();
    tick();
  };
  const run = async () => {
    if (!current() || !owner.dataOwnerId || !coordinator()) return;
    const requestAuthEpoch = authRecoveryEpoch;
    try {
      await refreshCoordinator();
    } catch (error) {
      if (!current()) return;
      const authCode = nonRetryableChatAuthErrorCode(error);
      if (isRecoverableOnAuthStateChange(authCode)) return pauseForAuth(requestAuthEpoch) === 'recovered';
      if (authCode) {
        accessDenied = true;
        detachBackgroundPolling();
      }
      throw error;
    }
    if (!current()) return;
    if (accessDenied) {
      accessDenied = false;
      if (!authPaused) attachBackgroundPolling();
    }
    if (authPaused) return;
    let nextRetryAt = Infinity;
    for (const [groupId, group] of groups) {
      const first = group.entries.find(waitingForSend);
      if (first && first.retryable !== false && !submitting.has(entryKey(groupId, first.input.clientId))) {
        if (first.retryAt === undefined) {
          if (first.status === 'failed') retryBotGroupSend(groupId, first.input.clientId);
          else schedule(groupId, first.input.clientId);
        } else if (first.status === 'sending') {
          if (first.retryAt <= Date.now()) schedule(groupId, first.input.clientId);
          else nextRetryAt = Math.min(nextRetryAt, first.retryAt);
        }
      }
    }
    clearTimeout(retryTimer);
    if (Number.isFinite(nextRetryAt)) {
      retryTimer = setTimeout(tick, Math.min(2_147_483_647, Math.max(0, nextRetryAt - Date.now())));
    }
    if (!reconciling) {
      reconciling = true;
      reconcileRetryPending = false;
      void reconcileReceipts().catch(() => undefined).finally(() => {
        reconciling = false;
        if (reconcileRetryPending && current() && !authPaused) {
          reconcileRetryPending = false;
          tick();
        }
      });
    } else if (hasPendingReceiptReconciliation()) {
      reconcileRetryPending = true;
    }
  };
  const reconcileReceipts = async () => {
    for (const [groupId, group] of groups) {
      if (!current() || authPaused) return;
      const options = group.entries.some(entry => entry.input.conversationKind === 'direct')
        ? { conversationKind: 'direct' as const } : undefined;
      if (timelineViewers.has(groupId)) {
        const paging = viewerPagination.get(groupId);
        if (!paging || !paging.hasMoreBefore || !hasHistoricalSentReceipt(group, paging.readToken)) continue;
        const requestAuthEpoch = authRecoveryEpoch;
        let before = paging.beforeSequence;
        let hasMore: boolean = paging.hasMoreBefore;
        while (hasMore && Number.isFinite(before) && hasHistoricalSentReceipt(group, paging.readToken)) {
          if (!current() || authPaused) return;
          const result = await botGroupApi()!.getBotGroup(groupId, { ...options, beforeSequence: before });
          if (!current()) return;
          if (!result.ok) {
            if (result.errorCode === 'NOT_FOUND' || result.errorCode === 'PERMISSION_DENIED') {
              discardBotGroupOutbox(groupId);
            } else if (isRecoverableOnAuthStateChange(result.errorCode)) {
              if (pauseForAuth(requestAuthEpoch) === 'recovered') reconcileRetryPending = true;
              return;
            }
            break;
          }
          noteBotGroupTimeline(groupId, result.group.messages, 0);
          const oldest = result.group.pageOldestSequence ?? Math.min(...result.group.messages.map(message => message.sequence));
          hasMore = result.group.hasMoreBefore && Number.isFinite(oldest) && oldest < before;
          before = oldest;
          if (viewerPagination.get(groupId) === paging) {
            paging.hasMoreBefore = hasMore;
            if (Number.isFinite(oldest)) paging.beforeSequence = oldest;
          }
          if (!timelineViewers.has(groupId)) break;
        }
        continue;
      }
      if (group.entries.some(entry => entry.status === 'sent')) {
        const token = beginBotGroupTimelineRead();
        const requestAuthEpoch = authRecoveryEpoch;
        let result = options ? await botGroupApi()!.getBotGroup(groupId, options) : await botGroupApi()!.getBotGroup(groupId);
        if (!current()) return;
        if (result.ok) {
          if (timelineViewers.has(groupId)) continue;
          noteBotGroupTimeline(groupId, result.group.messages, token);
          while (result.ok && result.group.hasMoreBefore && group.entries.some(entry => entry.status === 'sent')) {
            if (timelineViewers.has(groupId)) break;
            const before = result.group.pageOldestSequence ?? Math.min(...result.group.messages.map(message => message.sequence));
            if (!Number.isFinite(before)) break;
            result = await botGroupApi()!.getBotGroup(groupId, { ...options, beforeSequence: before });
            if (!current()) return;
            if (!result.ok) {
              if (isRecoverableOnAuthStateChange(result.errorCode)) {
                if (pauseForAuth(requestAuthEpoch) === 'recovered') reconcileRetryPending = true;
                return;
              }
              break;
            }
            if (timelineViewers.has(groupId)) break;
            noteBotGroupTimeline(groupId, result.group.messages, token);
            const oldest = result.group.pageOldestSequence ?? Math.min(...result.group.messages.map(message => message.sequence));
            if (oldest >= before) break;
          }
        }
        else if (result.errorCode === 'NOT_FOUND' || result.errorCode === 'PERMISSION_DENIED') discardBotGroupOutbox(groupId);
        else if (isRecoverableOnAuthStateChange(result.errorCode)) {
          if (pauseForAuth(requestAuthEpoch) === 'recovered') reconcileRetryPending = true;
          return;
        }
      }
    }
  };
  let reconciling = false;
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void run().catch(() => false).then(retryAfterAuth => {
      running = false;
      if (retryAfterAuth && current() && !authPaused) tick();
    });
  };
  const off = botGroupApi()?.onBotGroupOutboxChanged?.(event => {
    if (event.owner.dataOwnerId === owner.dataOwnerId && event.owner.generation === owner.generation) tick();
  });
  const offAuth = typeof window !== 'undefined' && typeof window.electronAPI?.onAuthStateChange === 'function'
    ? window.electronAPI.onAuthStateChange((state) => {
      if (!current() || !isSameOwnerAuthenticatedState(state, owner)) return;
      authRecoveryEpoch += 1;
      resumeFromAuth();
    })
    : undefined;
  const offGroupChanged = botGroupApi()?.onBotGroupChanged?.((_payload, stamp) => {
    if (!current() || !authPaused) return;
    if (stamp && (stamp.dataOwnerId !== owner.dataOwnerId || stamp.ownerGeneration !== owner.generation)) return;
    authRecoveryEpoch += 1;
    resumeFromAuth();
  });
  const localAuthControl: OutboxAuthControl = { pause: pauseForAuth, resume: resumeFromAuth, epoch: () => authRecoveryEpoch };
  wakeCoordinators.add(tick);
  authControls.add(localAuthControl);
  attachBackgroundPolling();
  tick();
  return () => {
    stopped = true; detachBackgroundPolling(); off?.(); offAuth?.(); offGroupChanged?.();
    if (!accessDenied && isDataOwnerGenerationCurrent(owner)) void coordinator()?.({ action: 'release', owner }).catch(() => undefined);
    wakeCoordinators.delete(tick);
    authControls.delete(localAuthControl);
  };
}

function releaseUnsubmitted(groupId: string, entries: readonly BotGroupOutboxEntry[]): void {
  for (const entry of entries) {
    if (entry.status !== 'sent' && !submitting.has(entryKey(groupId, entry.input.clientId))) releaseStaged(entry.files);
  }
}

function ensureOwner(): void {
  if (!accountChanged()) return;
  const previous = account;
  account = getDataOwnerGeneration().dataOwnerId;
  if (previous === null) return;
  generation += 1;
  if (!durable()) for (const [groupId, group] of groups) releaseUnsubmitted(groupId, group.entries);
  groups.clear();
  preparing.clear();
  editOperations.clear();
  viewerPagination.clear();
  locallyRetained.clear();
  coordinatorInstance = undefined;
  coordinatorRevision = 0;
  hasFullCoordinatorSnapshot = false;
  hostOwnsOutbox = false;
  retiredInstances.clear();
  protectHeldMedia();
}

function groupOf(groupId: string): GroupOutbox {
  ensureOwner();
  watchGroupList();
  let group = groups.get(groupId);
  if (!group) {
    group = { entries: EMPTY, chain: Promise.resolve(), claimed: [], latestSequence: 0, previews: NO_PREVIEWS };
    groups.set(groupId, group);
  }
  return group;
}

function update(groupId: string, clientId: string, patch: Partial<BotGroupOutboxEntry>): BotGroupOutboxEntry | null {
  const group = groups.get(groupId);
  const index = group?.entries.findIndex((entry) => entry.input.clientId === clientId) ?? -1;
  if (!group || index < 0) return null;
  const next = { ...group.entries[index]!, ...patch };
  group.entries = group.entries.map((entry, at) => (at === index ? next : entry));
  void persist(next).catch(() => undefined);
  emit();
  return next;
}

function remove(groupId: string, clientId: string): void {
  const group = groups.get(groupId);
  const entry = group?.entries.find(row => row.input.clientId === clientId);
  if (!group || !entry) return;
  group.entries = group.entries.filter(row => row !== entry);
  forgetSaved(entry);
  emit();
}

function displayAttachments(files: readonly AttachedFile[]): BotGroupAttachment[] {
  return toBotGroupAttachmentInputs(files).map((file) => ({
    id: file.id,
    name: file.name,
    category: file.category,
    mimeType: file.mimeType,
    size: file.size ?? 0,
    url: file.url ?? null,
    path: file.path && !isVirtualClipboardPath(file.path) ? file.path : null,
    ...(file.annotated ? { annotated: true } : {}),
  }));
}

export async function enqueueBotGroupSend(draft: BotGroupOutboxDraft): Promise<void> {
  const { groupId, clientId } = draft.input;
  const group = groupOf(groupId);
  const entry: BotGroupOutboxEntry = {
    ...draft,
    input: { ...draft.input },
    files: [...draft.files],
    tracked: [...draft.tracked],
    attachments: displayAttachments(draft.files),
    status: 'sending',
    createdAt: Date.now(),
    after: group.latestSequence,
  };
  const previous = group.entries.find(existing => existing.input.clientId === clientId);
  group.entries = previous && coordinator()
    ? group.entries.map(row => row === previous ? entry : row)
    : [...group.entries.filter(row => row !== previous), entry];
  preparing.delete(entryKey(groupId, clientId));
  emit();
  if (coordinator()) {
    const owner = getDataOwnerGeneration();
    const key = entryKey(groupId, clientId);
    enqueuing.add(key);
    try {
      const result = await coordinate({ action: 'enqueue', owner, entry: entry as unknown as BotGroupOutboxStoredEntry,
        enqueueOperationId: draft.enqueueOperationId ?? crypto.randomUUID(), ...(draft.editSource ? { editSource: draft.editSource } : {}) });
      if (result.accepted !== true) throw new Error('OUTBOX_ENQUEUE_NOT_ACCEPTED');
    } catch (error) {
      if (isDataOwnerGenerationCurrent(owner)) {
        group.entries = previous
          ? group.entries.map(row => (row === entry ? previous : row))
          : group.entries.filter(row => row !== entry);
        emit();
        void refreshCoordinator(true).catch(() => undefined);
      }
      throw error;
    } finally { enqueuing.delete(key); }
  } else if (durable()) {
    group.entries = group.entries.filter(row => row !== entry);
    emit();
    throw new Error('OUTBOX_COORDINATION_UNAVAILABLE');
  }
  schedule(groupId, clientId);
  if (!coordinator() && entry.files.length > 0) void prepare(groupId, clientId).catch(() => undefined);
}

function prepare(groupId: string, clientId: string): Promise<readonly AttachedFile[]> {
  const entry = groups.get(groupId)?.entries.find((candidate) => candidate.input.clientId === clientId);
  if (!entry) return Promise.reject(new Error('OUTBOX_ENTRY_GONE'));
  if (entry.prepared) return Promise.resolve(entry.prepared);
  if (entry.files.length === 0) return Promise.resolve([]);
  const key = `${groupId}\n${clientId}`;
  const existing = preparing.get(key);
  if (existing && existing.revision === entry.entryRevision) return existing.promise;
  const requestGeneration = generation;
  const requestOwner = getDataOwnerGeneration();
  const pending = prepareBotGroupAttachmentsForSend(entry.files, entry.attachmentScope)
    .then((prepared) => {
      const current = groups.get(groupId)?.entries.find(row => row.input.clientId === clientId);
      if (requestGeneration === generation && isDataOwnerGenerationCurrent(requestOwner)
        && current?.entryRevision === entry.entryRevision && !current?.editHold) {
        update(groupId, clientId, { prepared, attachments: displayAttachments(prepared) });
      }
      if (preparing.get(key)?.promise === pending) preparing.delete(key);
      return prepared;
    });
  preparing.set(key, { revision: entry.entryRevision, promise: pending });
  return pending;
}

export function retryBotGroupSend(groupId: string, clientId: string): void {
  ensureOwner();
  const entry = groups.get(groupId)?.entries.find((candidate) => candidate.input.clientId === clientId);
  if (!entry || entry.status !== 'failed' || entry.retryable === false || entry.editHold) return;
  if (entry.legacyNeedsExplicitSubmit) {
    void enqueueBotGroupSend({
      input: { ...entry.input }, signature: entry.signature, draft: entry.draft, tracked: [...entry.tracked],
      quote: entry.quote, files: [...entry.files], attachmentScope: entry.attachmentScope,
      enqueueOperationId: entry.enqueueOperationId ?? entry.input.clientId,
    }).catch(() => undefined);
    return;
  }
  if (coordinator()) {
    preparing.delete(entryKey(groupId, clientId));
    if ((hostOwnsOutbox || entry.retryAt !== undefined || requiresBotGroupOutboxManualRetry(entry)) && entry.entryRevision !== undefined) {
      void coordinate({ action: 'retry', owner: getDataOwnerGeneration(), groupId, clientId, entryRevision: entry.entryRevision })
        .then(() => { schedule(groupId, clientId); wakeCoordinator(); }).catch(() => undefined);
      return;
    }
    schedule(groupId, clientId);
    return;
  }
  preparing.delete(entryKey(groupId, clientId));
  update(groupId, clientId, { status: 'sending', errorKey: undefined });
  schedule(groupId, clientId);
}

export async function editBotGroupSend(groupId: string, clientId: string): Promise<boolean> {
  ensureOwner();
  const owner = getDataOwnerGeneration();
  const entry = groups.get(groupId)?.entries.find((candidate) => candidate.input.clientId === clientId);
  const composer = composers.get(groupId);
  if (!entry || entry.status !== 'failed' || !composer) return false;
  if (!coordinator()) {
    if (durable() || !composer.restore(entry)) return false;
    remove(groupId, clientId);
    return true;
  }
  const canRestore = composer.prepareRestore?.();
  if (canRestore === null || entry.entryRevision === undefined) return false;
  const key = entryKey(groupId, clientId);
  const previous = editOperations.get(key);
  const operationId = entry.editHold?.operationId
    ?? (previous?.revision === entry.entryRevision ? previous.operationId : crypto.randomUUID());
  editOperations.set(key, { revision: entry.entryRevision, operationId });
  let result: BotGroupOutboxCommandResult;
  try {
    result = await coordinate({ action: 'edit', owner, groupId, clientId, entryRevision: entry.entryRevision, operationId });
  } catch (error) {
    if (isDataOwnerGenerationCurrent(owner)) void refreshCoordinator().catch(() => undefined);
    throw error;
  }
  const held = result.entries.find(row => row.input.groupId === groupId && row.input.clientId === clientId) as unknown as BotGroupOutboxEntry | undefined;
  if (!held?.editHold || held.editHold.operationId !== operationId) throw new Error('OUTBOX_EDIT_NOT_COMMITTED');
  if (editOperations.get(key)?.operationId === operationId) editOperations.delete(key);
  preparing.delete(key);
  wakeCoordinator();
  if (!held || composers.get(groupId) !== composer || !isDataOwnerGenerationCurrent(owner) || (canRestore && !canRestore())) return false;
  return composer.restore(held);
}

export async function discardFailedBotGroupSend(entry: BotGroupOutboxEntry, owner: ReturnType<typeof getDataOwnerGeneration>): Promise<void> {
  if (!isDataOwnerGenerationCurrent(owner) || entry.status !== 'failed' || entry.entryRevision === undefined) return;
  const { groupId, clientId } = entry.input;
  await coordinate({ action: 'remove', owner, groupId, clientId, entryRevision: entry.entryRevision });
  wakeCoordinator();
}

function schedule(groupId: string, clientId: string): void {
  const group = groupOf(groupId);
  const requestGeneration = generation;
  const requestOwner = getDataOwnerGeneration();
  const files = group.entries.find((entry) => entry.input.clientId === clientId)?.files ?? [];
  group.chain = group.chain.then(() => submit(groupId, clientId, requestGeneration, files, requestOwner)).catch(() => undefined);
}

async function submit(
  groupId: string,
  clientId: string,
  requestGeneration: number,
  files: readonly AttachedFile[],
  requestOwner: ReturnType<typeof getDataOwnerGeneration>,
): Promise<void> {
  ensureOwner();
  const isCurrent = () => requestGeneration === generation && !accountChanged()
    && (!durable() || isDataOwnerGenerationCurrent(requestOwner));
  if (!isCurrent()) return;
  const group = groups.get(groupId);
  const entry = group?.entries.find((candidate) => candidate.input.clientId === clientId);
  if (!group || !entry || !waitingForSend(entry) || (entry.status === 'failed' && !(coordinator() && entry.retryable !== false))) return;
  if (entry.retryAt !== undefined && (entry.status === 'failed' || entry.retryAt > Date.now())) return;
  if (durable() && group.entries.slice(0, group.entries.indexOf(entry)).some(waitingForSend)) return;
  const owned = () =>
    isCurrent() && (groups.get(groupId)?.entries.some((candidate) => candidate.input.clientId === clientId) ?? false);
  const key = entryKey(groupId, clientId);
  submitting.add(key);
  let retryAfterAuthRecovery = false;
  try {
    if (coordinator()) retryAfterAuthRecovery = await submitCoordinated(group, entry, owned);
    else await submitOwned(group, entry, owned, files);
  } finally {
    submitting.delete(key);
    const current = group.entries.find(row => row.input.clientId === clientId);
    const hasQueuedFollower = current?.status === 'sent' && group.entries.some(waitingForSend);
    if (retryAfterAuthRecovery || hasQueuedFollower || (current?.status === 'sending' && current.retryAt !== undefined && current.retryAt > Date.now())) {
      wakeCoordinator();
    }
  }
}

function confirmSent(group: GroupOutbox, entry: BotGroupOutboxEntry, messageId: string): void {
  const { groupId, clientId } = entry.input;
  group.claimed = [...group.claimed, messageId].slice(-CLAIMED_LIMIT);
  update(groupId, clientId, { status: 'sent', messageId, receiptTick: ++tick, baseline: undefined });
}

async function submitCoordinated(group: GroupOutbox, entry: BotGroupOutboxEntry, owned: () => boolean): Promise<boolean> {
  const { groupId, clientId } = entry.input;
  if (entry.entryRevision === undefined || entry.editHold) return false;
  const owner = getDataOwnerGeneration();
  let execution: BotGroupOutboxExecution | undefined;
  let stage: 'claim' | 'materialize' | 'prepare' | 'send' = 'claim';
  let retryAfterAuthRecovery = false;
  try {
    const claim = await coordinate({ action: 'claim', owner, groupId, clientId, entryRevision: entry.entryRevision,
    });
    execution = claim.execution;
    if (!execution || !owned()) return false;
    update(groupId, clientId, { baseline: group.latestSequence });
    stage = 'materialize';
    const prepared = await prepare(groupId, clientId);
    if (!owned()) return false;
    stage = 'prepare';
    const saved = await coordinate({ action: 'prepared', owner, execution,
      prepared: [...prepared], attachments: displayAttachments(prepared) });
    execution = saved.execution ?? execution;
    if (!owned()) return false;
    stage = 'send';
    const sendAuthEpochs = captureAuthEpochs();
    const result = await botGroupApi()!.sendBotGroupMessage({ ...entry.input,
      ...(prepared.length ? { attachments: toBotGroupAttachmentInputs(prepared) } : {}) }, execution);
    if (!owned()) return false;
    const current = group.entries.find(row => row.input.clientId === clientId);
    if (current?.entryRevision !== execution.entryRevision || current.editHold) return false;
    const mainScope = entry.slowmodeScope ?? (getBotGroupListSnapshot().groups.find(item => item.id === groupId)?.chatMode === 'topic' ? 'topic_post' : 'message');
    if (result.ok) {
      recordBotGroupSlowmodeSent(groupId, mainScope);
      if (!hostOwnsOutbox || current.status !== 'failed') confirmSent(group, entry, result.messageId);
      resumeAuthControls();
    } else if (result.retryAt !== undefined && result.errorCode !== 'SLOWMODE_LIMITED' && !isRecoverableOnAuthStateChange(result.errorCode)) {
      resumeAuthControls();
      await refreshCoordinator();
    } else {
      if (result.errorCode === 'SLOWMODE_LIMITED') {
        const retryAt = result.retryAt ?? (result.retryAfterMs ? Date.now() + result.retryAfterMs : Date.now() + 5_000);
        recordBotGroupSlowmodeLimit(groupId, result.slowmodeScope ?? mainScope, retryAt);
      }
      if (isRecoverableOnAuthStateChange(result.errorCode)) {
        if (pauseAuthControls(sendAuthEpochs)) retryAfterAuthRecovery = true;
      } else if (!CONTENT_REFUSALS.has(result.errorCode) && !['NOT_FOUND', 'PERMISSION_DENIED'].includes(result.errorCode)) {
        resumeAuthControls();
      }
      update(groupId, clientId, { status: 'failed', baseline: undefined,
        retryable: !CONTENT_REFUSALS.has(result.errorCode) && !['NOT_FOUND', 'PERMISSION_DENIED'].includes(result.errorCode),
        errorKey: botGroupErrorKey(result.errorCode, 'bots.groupChat.composer.sendFailed'),
        ...(result.errorCode === 'QUOTE_UNAVAILABLE' ? { quote: null } : {}) });
    }
  } catch (error) {
    if (execution && stage === 'materialize' && isDataOwnerGenerationCurrent(owner)) {
      await coordinate({
        action: 'fail',
        owner,
        execution,
        errorKey: isAnnotationBurnInError(error)
          ? 'chat.media.annotateBurnFailedNotSent'
          : error instanceof BotGroupAttachmentPrepareError
            ? 'bots.groupChat.composer.attachmentsFailed'
            : 'bots.groupChat.composer.sendFailed',
        retryable: error instanceof BotGroupAttachmentPrepareError ? error.retryable : true,
      }).catch(() => undefined);
    }
  } finally {
    if (isDataOwnerGenerationCurrent(owner)) void refreshCoordinator().catch(() => undefined);
  }
  return retryAfterAuthRecovery;
}

async function submitOwned(
  group: GroupOutbox,
  entry: BotGroupOutboxEntry,
  owned: () => boolean,
  files: readonly AttachedFile[],
): Promise<void> {
  const { groupId, clientId } = entry.input;
  update(groupId, clientId, { baseline: group.latestSequence });
  const api = botGroupApi();
  let errorKey = 'bots.groupChat.composer.sendFailed';
  let retryable = true;
  try {
    if (!api) throw new Error('HOST_NOT_READY');
    const prepared = await prepare(groupId, clientId);
    if (!owned()) {
      if (!durable()) releaseStaged(files);
      return;
    }
    const saved = groups.get(groupId)?.entries.find(row => row.input.clientId === clientId);
    if (saved) await persist(saved);
    if (!owned()) return;
    const result: BotGroupSendResult = await api.sendBotGroupMessage({
      ...entry.input,
      ...(prepared.length > 0 ? { attachments: toBotGroupAttachmentInputs(prepared) } : {}),
    });
    if (!owned()) {
      if (!result.ok && !durable()) releaseStaged(files);
      return;
    }
    const mainScope = entry.slowmodeScope ?? (getBotGroupListSnapshot().groups.find(item => item.id === groupId)?.chatMode === 'topic' ? 'topic_post' : 'message');
    if (result.ok) {
      recordBotGroupSlowmodeSent(groupId, mainScope);
      confirmSent(group, entry, result.messageId);
      return;
    }
    if (result.errorCode === 'SLOWMODE_LIMITED') {
      const retryAt = result.retryAt ?? (result.retryAfterMs ? Date.now() + result.retryAfterMs : Date.now() + 5_000);
      recordBotGroupSlowmodeLimit(groupId, result.slowmodeScope ?? mainScope, retryAt);
    }
    if (result.errorCode === 'QUOTE_UNAVAILABLE') update(groupId, clientId, { quote: null });
    retryable = !CONTENT_REFUSALS.has(result.errorCode) && !['NOT_FOUND', 'PERMISSION_DENIED'].includes(result.errorCode);
    errorKey =
      result.errorCode === 'INVALID_PARAMS' && prepared.length > 0
        ? 'bots.groupChat.composer.attachmentsFailed'
        : botGroupErrorKey(result.errorCode, 'bots.groupChat.composer.sendFailed');
  } catch (error) {
    if (!owned()) {
      if (!durable()) releaseStaged(files);
      return;
    }
    if (isAnnotationBurnInError(error)) {
      errorKey = 'chat.media.annotateBurnFailedNotSent';
    } else if (error instanceof BotGroupAttachmentPrepareError) {
      errorKey = 'bots.groupChat.composer.attachmentsFailed';
      retryable = error.retryable;
    }
  }
  const failed = update(groupId, clientId, { status: 'failed', errorKey, retryable, baseline: undefined });
  if (!failed) return;
  const composer = composers.get(groupId);
  if (!durable() && composer?.restore(failed)) remove(groupId, clientId);
  if (!durable() || !retryable) composer?.notifyFailed(errorKey);
}

export function beginBotGroupTimelineRead(): number {
  return ++tick;
}

export function noteBotGroupTimeline(
  groupId: string,
  messages: readonly BotGroupMessageView[],
  readToken: number,
  pagination?: { hasMoreBefore?: boolean; beforeSequence?: number },
): void {
  const group = groupOf(groupId);
  group.latestSequence = messages.reduce((latest, message) => Math.max(latest, message.sequence), group.latestSequence);
  const byId = new Map(messages.map((message) => [message.id, message]));
  const settled = (entry: BotGroupOutboxEntry) =>
    entry.status === 'sent' &&
    ((entry.messageId !== undefined && byId.has(entry.messageId)) || (!durable() && (entry.receiptTick ?? Infinity) < readToken));
  const previews = new Map(group.previews);
  let changed = false;
  for (const entry of group.entries) {
    if (settled(entry) && entry.messageId && entry.attachments.length > 0) previews.set(entry.messageId, entry.attachments);
  }
  for (const [messageId, local] of previews) {
    const message = byId.get(messageId);
    if (message && (message.deleted || botGroupLocalAttachmentsSettled(message.attachments, local))) previews.delete(messageId);
  }
  if (previews.size !== group.previews.size || [...previews].some(([id, value]) => group.previews.get(id) !== value)) {
    group.previews = previews;
    changed = true;
  }
  if (group.entries.some(settled)) {
    let floor = -Infinity;
    const kept: BotGroupOutboxEntry[] = [];
    for (const entry of group.entries) {
      if (!settled(entry)) {
        kept.push(floor > entry.after ? { ...entry, after: floor } : entry);
        continue;
      }
      const sequence = entry.messageId ? byId.get(entry.messageId)?.sequence : undefined;
      const key = entryKey(groupId, entry.input.clientId);
      const retainedOnly = locallyRetained.delete(key);
      if (!retainedOnly) forgetSaved(entry);
      if (sequence !== undefined) floor = Math.max(floor, sequence);
    }
    group.entries = kept;
    changed = true;
  }
  if (pagination && readToken > 0) {
    const existing = viewerPagination.get(groupId);
    const hasMoreBefore = Boolean(pagination.hasMoreBefore && pagination.beforeSequence !== undefined && Number.isFinite(pagination.beforeSequence));
    if (!existing || readToken > existing.readToken) {
      if (hasMoreBefore) {
        viewerPagination.set(groupId, { readToken, hasMoreBefore: true, beforeSequence: pagination.beforeSequence! });
      } else {
        viewerPagination.delete(groupId);
      }
    } else if (readToken === existing.readToken && hasMoreBefore && pagination.beforeSequence! < existing.beforeSequence) {
      existing.beforeSequence = pagination.beforeSequence!;
    } else if (readToken === existing.readToken && !hasMoreBefore) {
      existing.hasMoreBefore = false;
    }
    const currentPaging = viewerPagination.get(groupId);
    if (currentPaging?.hasMoreBefore && timelineViewers.has(groupId) && hasHistoricalSentReceipt(group, currentPaging.readToken)) {
      wakeCoordinator();
    }
  }
  if (changed) emit();
}

function isUsable(attachment: BotGroupAttachment): boolean {
  return Boolean(attachment.url || attachment.path);
}

function pairLocalAttachments(server: readonly BotGroupAttachment[], local: readonly BotGroupAttachment[]) {
  if (server.length === local.length) return { pairs: [...server], extra: [] as BotGroupAttachment[] };
  const counts = new Map<string, number>();
  for (const file of local) counts.set(file.name, (counts.get(file.name) ?? 0) + 1);
  const pairs = local.map((file) =>
    counts.get(file.name) === 1 ? server.find((copy) => copy.name === file.name) : undefined,
  );
  return { pairs, extra: server.filter((copy) => !counts.has(copy.name)) };
}

export function mergeBotGroupLocalAttachments(
  server: readonly BotGroupAttachment[],
  local: readonly BotGroupAttachment[],
): BotGroupAttachment[] {
  const { pairs, extra } = pairLocalAttachments(server, local);
  return [
    ...local.map((file, at) => {
      const echo = pairs[at];
      if (!echo) return file;
      return isUsable(echo) ? echo : { ...file, id: echo.id };
    }),
    ...extra,
  ];
}

function botGroupLocalAttachmentsSettled(
  server: readonly BotGroupAttachment[],
  local: readonly BotGroupAttachment[],
): boolean {
  return pairLocalAttachments(server, local).pairs.every((echo) => echo !== undefined && isUsable(echo));
}

export function discardBotGroupOutbox(groupId: string): void {
  ensureOwner();
  viewerPagination.delete(groupId);
  const group = groups.get(groupId);
  if (!group) return;
  const retained = group.entries.filter(entry => entry.legacyNeedsExplicitSubmit);
  for (const entry of group.entries) {
    const key = entryKey(groupId, entry.input.clientId);
    const retainedOnly = locallyRetained.delete(key);
    if (!entry.legacyNeedsExplicitSubmit && !retainedOnly) forgetSaved(entry);
  }
  if (retained.length) {
    group.entries = retained;
    group.previews = NO_PREVIEWS;
  } else groups.delete(groupId);
  if (!coordinator()) releaseUnsubmitted(groupId, group.entries);
  emit();
}

export function registerBotGroupTimelineViewer(groupId: string): () => void {
  ensureOwner();
  const token = Symbol();
  let bucket = timelineViewers.get(groupId);
  if (!bucket) {
    bucket = new Set();
    timelineViewers.set(groupId, bucket);
  }
  bucket.add(token);
  return () => {
    const current = timelineViewers.get(groupId);
    if (!current || !current.delete(token)) return;
    if (current.size > 0) return;
    timelineViewers.delete(groupId);
    viewerPagination.delete(groupId);
    const group = groups.get(groupId);
    if (!group) return;
    let droppedRetained = false;
    const kept = group.entries.filter((entry) => {
      const key = entryKey(groupId, entry.input.clientId);
      if (!locallyRetained.delete(key)) return true;
      droppedRetained = true;
      return false;
    });
    if (droppedRetained) {
      group.entries = kept;
      emit();
    }
    if (group.entries.some((entry) => entry.status === 'sent')) {
      wakeCoordinator();
    }
  };
}

let unwatchGroupList: (() => void) | null = null;
const verifying = new Set<string>();
const retryTimers = new Set<ReturnType<typeof setTimeout>>();
export const BOT_GROUP_GONE_RETRY_MS = [5_000, 30_000, 120_000] as const;

function watchGroupList(): void {
  if (unwatchGroupList) return;
  unwatchGroupList = subscribeBotGroups(() => {
    for (const groupId of groups.keys()) verifyGroupGone(groupId, 0);
  });
}

function verifyGroupGone(groupId: string, attempt: number): void {
  if (verifying.has(groupId)) return;
  const group = groups.get(groupId);
  if (!group || (group.entries.length === 0 && group.previews.size === 0)) return;
  const list = getBotGroupListSnapshot();
  if (!list.loaded || list.groups.some((listed) => listed.id === groupId)) return;
  const api = botGroupApi();
  if (!api) return;
  const requestGeneration = generation;
  const requestOwner = getDataOwnerGeneration();
  let definite = false;
  verifying.add(groupId);
  const options = group.entries.some(entry => entry.input.conversationKind === 'direct')
    ? { conversationKind: 'direct' as const } : undefined;
  void (options ? api.getBotGroup(groupId, options) : api.getBotGroup(groupId))
    .then((result) => {
      if (!isDataOwnerGenerationCurrent(requestOwner)) return;
      definite = result.ok || result.errorCode === 'NOT_FOUND' || isNonRetryableChatAuthErrorCode(result.errorCode);
      if (requestGeneration === generation && !result.ok && result.errorCode === 'NOT_FOUND') discardBotGroupOutbox(groupId);
    })
    .catch(() => undefined)
    .finally(() => {
      verifying.delete(groupId);
      const delay = BOT_GROUP_GONE_RETRY_MS[attempt];
      if (definite || delay === undefined || requestGeneration !== generation) return;
      const timer = setTimeout(() => {
        retryTimers.delete(timer);
        if (requestGeneration === generation) verifyGroupGone(groupId, attempt + 1);
      }, delay);
      retryTimers.add(timer);
    });
}

export function registerBotGroupComposer(groupId: string, handle: BotGroupComposerHandle): () => void {
  composers.set(groupId, handle);
  const failed = groups.get(groupId)?.entries.find((entry) => entry.status === 'failed');
  if (failed && !durable() && handle.restore(failed)) {
    remove(groupId, failed.input.clientId);
    handle.notifyFailed(failed.errorKey ?? 'bots.groupChat.composer.sendFailed');
  }
  return () => {
    if (composers.get(groupId) === handle) composers.delete(groupId);
  };
}

export interface BotGroupOutboxProjection {
  replacements: ReadonlyMap<string, string>;
  pending: BotGroupOutboxEntry[];
  localAttachments: ReadonlyMap<string, readonly BotGroupAttachment[]>;
}

export function projectBotGroupOutbox(
  entries: readonly BotGroupOutboxEntry[],
  messages: readonly BotGroupMessageView[],
  claimed: readonly string[],
  previews: ReadonlyMap<string, readonly BotGroupAttachment[]> = NO_PREVIEWS,
): BotGroupOutboxProjection {
  const localAttachments = new Map(previews);
  const replacements = new Map<string, string>();
  if (entries.length === 0) return { pending: [], localAttachments, replacements };
  const claimedIds = new Set(claimed);
  const sequenceOf = new Map(messages.map((message) => [message.id, message.sequence]));
  let floor = -Infinity;
  const pending: BotGroupOutboxEntry[] = [];
  const shown = (entry: BotGroupOutboxEntry) => {
    pending.push(floor > entry.after ? { ...entry, after: floor } : entry);
  };
  const replaced = (messageId: string, entry: BotGroupOutboxEntry) => {
    replacements.set(messageId, entry.input.clientId);
    floor = Math.max(floor, sequenceOf.get(messageId) ?? -Infinity);
    if (entry.attachments.length > 0) localAttachments.set(messageId, entry.attachments);
  };
  for (const entry of entries) {
    if (entry.status === 'sent') {
      if (entry.messageId && sequenceOf.has(entry.messageId)) replaced(entry.messageId, entry);
      else shown(entry);
      continue;
    }
    if (entry.status !== 'sending' || entry.baseline === undefined) {
      shown(entry);
      continue;
    }
    const baseline = entry.baseline;
    const copy = messages.find(
      (message) =>
        message.kind === 'message' &&
        message.authorKind === 'user' &&
        message.isSelf !== false &&
        message.sequence > baseline &&
        !claimedIds.has(message.id) &&
        message.content.trim() === entry.input.text &&
        message.attachments.length === entry.files.length,
    );
    if (copy) replaced(copy.id, entry);
    else shown(entry);
  }
  return { pending, localAttachments, replacements };
}

export type BotGroupTimelineRow =
  | { message: BotGroupMessageView; entry?: undefined }
  | { entry: BotGroupOutboxEntry; message?: undefined };

export function interleaveBotGroupOutbox(
  messages: readonly BotGroupMessageView[],
  pending: readonly BotGroupOutboxEntry[],
): BotGroupTimelineRow[] {
  const rows: BotGroupTimelineRow[] = [];
  let at = 0;
  for (const entry of pending) {
    while (at < messages.length && messages[at]!.sequence <= entry.after) rows.push({ message: messages[at++]! });
    rows.push({ entry });
  }
  while (at < messages.length) rows.push({ message: messages[at++]! });
  return rows;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getBotGroupOutbox(groupId: string): readonly BotGroupOutboxEntry[] {
  ensureOwner();
  return groups.get(groupId)?.entries ?? EMPTY;
}

export function getBotGroupOutboxClaims(groupId: string): readonly string[] {
  ensureOwner();
  return groups.get(groupId)?.claimed ?? [];
}

export function getBotGroupOutboxPreviews(groupId: string): ReadonlyMap<string, readonly BotGroupAttachment[]> {
  ensureOwner();
  return groups.get(groupId)?.previews ?? NO_PREVIEWS;
}

export function useBotGroupOutbox(groupId: string): readonly BotGroupOutboxEntry[] {
  const read = useCallback(() => getBotGroupOutbox(groupId), [groupId]);
  return useSyncExternalStore(subscribe, read, read);
}

export function resetBotGroupOutboxForTests(): void {
  generation += 1;
  account = getDataOwnerGeneration().dataOwnerId;
  groups.clear();
  preparing.clear();
  verifying.clear();
  submitting.clear();
  for (const timer of retryTimers) clearTimeout(timer);
  retryTimers.clear();
  unwatchGroupList?.();
  unwatchGroupList = null;
  composers.clear();
  enqueuing.clear();
  timelineViewers.clear();
  viewerPagination.clear();
  locallyRetained.clear();
  editOperations.clear();
  coordinatorInstance = undefined;
  coordinatorRevision = 0;
  hasFullCoordinatorSnapshot = false;
  hostOwnsOutbox = false;
  retiredInstances.clear();
  wakeCoordinators.clear();
  authControls.clear();
}
