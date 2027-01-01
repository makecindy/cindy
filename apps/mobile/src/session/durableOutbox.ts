import type { OrcaWorkerFormValue } from './orcaTeam';
import { parseAttachmentOssRef } from '@cindy/device-link';
import { managedWorktreeBaseRepo } from '@cindy/maker-shared/worktree-paths';
import type { AnnotationRegion } from "@cindy/maker-shared/image-annotation";
import type { MobileOrcaEnableOptions } from '@/device-link/mobileMakerTransport';
import type { HostModelGroupResult } from './hostModelGroups';
import { historyLoadedItems, historyViewLeaves, type HistoryViewSnapshot, type HistoryWorkSummary } from '@cindy/maker-shared/message-window';
import type { NewSessionDraft } from "./newSession";
import type { ComposerDocument } from './composerDocument';
import type { MobileOutboxItem } from "./sessionOutbox";
import type { QueuedRemoteMessage, RemoteMessage, RemoteSerializedAttachment } from "./types";

export interface DurableUploadPendingTransfer {
  transferId: string;
  kind: 'oss' | 'chat';
  key?: string;
  sha256?: string;
  mediaId?: string;
  roomId?: string;
  mimeType: string;
  expiresAt?: string;
}

export interface DurableUpload {
  slot: number;
  fileName: string;
  name: string;
  mimeType?: string;
  kind: "image" | "file";
  size: number;
  annotated?: boolean;
  annotationRegions?: AnnotationRegion[];
  pendingTransfer?: DurableUploadPendingTransfer;
}

export type OutboxHistoryConfirmation = 'unconfirmed' | 'requested';

export type OutboxCreationFailureKind = 'auth' | 'model' | 'worktree' | 'workspace' | 'other';

export interface DurableCreationModelRouteIntent {
  routeId: string;
  isSourceRoute: boolean;
  taskEffort?: string;
  keptModelName: string;
  resolved?: boolean;
  resolvedResult?: HostModelGroupResult;
  prebound?: boolean;
  applied?: boolean;
}

export interface DurableCreationWorktreeIntent {
  onDemand?: true;
  workingDir: string;
  baseRepo?: string;
  sourceBranch?: string;
  recoveryKey: string;
  worktreeAccountId: string;
  createdPath?: string;
  createdAt?: number;
  createStarted?: boolean;
  fallbackToBaseDir?: boolean;
}

export interface DurableHistoryAnchor {
  createdAt: string;
  rowid: number;
}

export function isDurableHistoryAnchor(value: unknown): value is DurableHistoryAnchor {
  if (!value || typeof value !== 'object') return false;
  const anchor = value as Partial<DurableHistoryAnchor>;
  return typeof anchor.createdAt === 'string'
    && Number.isFinite(Date.parse(anchor.createdAt))
    && typeof anchor.rowid === 'number'
    && Number.isFinite(anchor.rowid);
}

export function historySnapshotAgedOutAnchor(
  snapshot: HistoryViewSnapshot<RemoteMessage>,
  anchor?: Pick<RemoteMessage, 'createdAt' | 'rowid'>,
): boolean {
  if (!snapshot.ready || !anchor) return false;
  const sentAt = Date.parse(anchor.createdAt);
  if (!Number.isFinite(sentAt) || !Number.isFinite(anchor.rowid)) return false;
  const leaves = historyViewLeaves(historyLoadedItems(snapshot));
  const first = leaves.find(item => item.type === 'messages'
    ? item.messages.length > 0
    : Number.isFinite(item.summary.startedAtMs) && item.summary.startedAtMs > 0);
  if (first?.type === 'work') return sentAt < first.summary.startedAtMs;
  const oldest = first?.type === 'messages' ? first.messages[0] : undefined;
  if (!oldest || !Number.isFinite(oldest.rowid)) return false;
  const oldestAt = Date.parse(oldest.createdAt);
  return Number.isFinite(oldestAt)
    && (sentAt < oldestAt || (sentAt === oldestAt && anchor.rowid! < oldest.rowid!));
}

const MAX_TIMELINE_ANCHOR_IDS_PER_SOURCE = 16;
const MAX_LOADABLE_TIMELINE_ANCHOR_CLIENT_IDS = MAX_TIMELINE_ANCHOR_IDS_PER_SOURCE * 2;

export interface DurableOutboxTimelineAnchor {
  firstInSession?: true;
  precedingClientIds?: string[];
  afterCreatedAt?: string;
  afterRowid?: number;
}

export function isDurableOutboxTimelineAnchor(value: unknown): value is DurableOutboxTimelineAnchor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const anchor = value as Partial<DurableOutboxTimelineAnchor>;
  const validFirst = anchor.firstInSession === undefined || anchor.firstInSession === true;
  const validIds = anchor.precedingClientIds === undefined || (
    Array.isArray(anchor.precedingClientIds)
    && anchor.precedingClientIds.length > 0
    && anchor.precedingClientIds.length <= MAX_LOADABLE_TIMELINE_ANCHOR_CLIENT_IDS
    && anchor.precedingClientIds.every((id) => typeof id === 'string' && id.length > 0)
  );
  const validAfter = anchor.afterCreatedAt === undefined || (
    typeof anchor.afterCreatedAt === 'string' && Number.isFinite(Date.parse(anchor.afterCreatedAt))
  );
  const validRowid = anchor.afterRowid === undefined || (
    anchor.afterCreatedAt !== undefined && Number.isFinite(anchor.afterRowid)
  );
  return validFirst && validIds && validAfter && validRowid && (
    anchor.firstInSession === true
    || anchor.precedingClientIds !== undefined
    || anchor.afterCreatedAt !== undefined
  );
}

type OutboxTimelineRow = Pick<RemoteMessage, 'id' | 'clientId' | 'agentMeta'>;

function isOutboxLocalTimelineRow(row: OutboxTimelineRow): boolean {
  return row.id.startsWith('mobile-system-') || row.clientId.startsWith('mobile-system-');
}

function isOutboxStreamingTimelineRow(row: OutboxTimelineRow): boolean {
  return row.agentMeta?.isStreaming === true || row.agentMeta?.streaming === true;
}

export function isOutboxHostTimelineRow(row: OutboxTimelineRow): boolean {
  return !isOutboxLocalTimelineRow(row) && !isOutboxStreamingTimelineRow(row);
}

type OutboxHostTimelineOrder = { ms: number; rowid?: number };
export type OutboxTimelineOrder = OutboxHostTimelineOrder | 'live' | undefined;

export function isLaterOutboxHostOrder(
  candidate: OutboxHostTimelineOrder,
  current: OutboxHostTimelineOrder | undefined,
): boolean {
  return !current || candidate.ms > current.ms || (candidate.ms === current.ms
    && candidate.rowid !== undefined && (current.rowid === undefined || candidate.rowid > current.rowid));
}

export function findOutboxTimelineInsertionIndex<Row>(
  rows: readonly Row[],
  start: number,
  end: number,
  anchor: Pick<DurableOutboxTimelineAnchor, 'afterCreatedAt' | 'afterRowid'>,
  readOrder: (row: Row) => OutboxTimelineOrder,
  matchesPredecessor: (row: Row) => boolean,
): number {
  const afterMs = Date.parse(anchor.afterCreatedAt ?? '');
  let insertion = start;
  let hasEvidence = false;
  let lastHostEnd = start;
  let liveTail: number | undefined;
  for (let index = 0; index < end; index++) {
    const row = rows[index];
    const order = readOrder(row);
    const comparable = order !== undefined && order !== 'live' && Number.isFinite(afterMs);
    const afterBoundary = comparable && (order.ms > afterMs || (
      order.ms === afterMs && order.rowid !== undefined && anchor.afterRowid !== undefined
      && order.rowid > anchor.afterRowid
    ));
    const beforeBoundary = comparable && (order.ms < afterMs || (
      order.ms === afterMs && order.rowid !== undefined && anchor.afterRowid !== undefined
      && order.rowid <= anchor.afterRowid
    ));
    const matched = !afterBoundary && matchesPredecessor(row);
    if (index >= start) {
      if (matched || beforeBoundary) insertion = index + 1;
      if (order === 'live') liveTail ??= index;
      else if (order) lastHostEnd = index + 1;
    }
    if (matched || comparable) hasEvidence = true;
  }
  return hasEvidence ? insertion : liveTail ?? lastHostEnd;
}

export function readOutboxTimelineOrder(row: OutboxTimelineRow & Pick<RemoteMessage, 'createdAt' | 'rowid'>): OutboxTimelineOrder {
  if (isOutboxLocalTimelineRow(row)) return undefined;
  const rowid = typeof row.rowid === 'number' && Number.isFinite(row.rowid) ? row.rowid : undefined;
  if (rowid === undefined && isOutboxStreamingTimelineRow(row)) return 'live';
  const ms = Date.parse(row.createdAt);
  return Number.isFinite(ms) ? { ms, rowid } : undefined;
}

export function findOutboxHistoryInsertionIndex<Row>(
  rows: readonly Row[], start: number, anchor: DurableHistoryAnchor, readOrder: (row: Row) => OutboxTimelineOrder,
): number {
  const anchorMs = Date.parse(anchor.createdAt);
  if (!Number.isFinite(anchorMs)) return rows.length;
  let lastHostEnd = start;
  let liveTail: number | undefined;
  for (let index = start; index < rows.length; index++) {
    const order = readOrder(rows[index]);
    if (order === 'live') liveTail ??= index;
    else if (order) {
      if (order.ms > anchorMs || (order.ms === anchorMs && order.rowid !== undefined && order.rowid > anchor.rowid)) {
        return index;
      }
      lastHostEnd = index + 1;
      liveTail = undefined;
    }
  }
  return liveTail ?? lastHostEnd;
}

export function outboxHistoryTerminalId(lastMessageId: string): string {
  return `history-work-end:${lastMessageId}`;
}

export function matchesOutboxHostPredecessor(row: OutboxTimelineRow, targets: ReadonlySet<string>): boolean {
  return isOutboxHostTimelineRow(row) && (targets.has(row.clientId) || targets.has(outboxHistoryTerminalId(row.id)));
}

export function captureOutboxTimelineAnchor(input: {
  busy: boolean;
  observedMessages: readonly Pick<RemoteMessage, 'id' | 'clientId' | 'createdAt' | 'agentMeta' | 'rowid'>[];
  historySnapshot?: Pick<HistoryViewSnapshot<RemoteMessage>, 'ready' | 'hasMore' | 'items'> | null;
}): DurableOutboxTimelineAnchor | undefined {
  if (input.busy) return undefined;
  const messageIds = new Set<string>();
  const historyTerminalIds = new Set<string>();
  let latestOrder: OutboxHostTimelineOrder | undefined;
  let afterCreatedAt: string | undefined;
  const considerHostTime = (iso: string | undefined, rowid?: number, msOverride?: number) => {
    const ms = msOverride ?? (iso ? Date.parse(iso) : NaN);
    if (!Number.isFinite(ms)) return;
    const order = { ms, rowid: rowid !== undefined && Number.isFinite(rowid) ? rowid : undefined };
    if (!isLaterOutboxHostOrder(order, latestOrder)) return;
    latestOrder = order;
    afterCreatedAt = iso ?? new Date(ms).toISOString();
  };
  const considerRow = (row: (typeof input.observedMessages)[number]) => {
    if (!isOutboxHostTimelineRow(row)) return;
    if (row.clientId) messageIds.add(row.clientId);
    considerHostTime(row.createdAt, row.rowid);
  };
  const considerSummary = (summary: HistoryWorkSummary) => {
    if (summary.isStreaming) return;
    if (summary.lastMessageId) historyTerminalIds.add(outboxHistoryTerminalId(summary.lastMessageId));
    if (summary.endedAtMs > 0) considerHostTime(undefined, undefined, summary.endedAtMs);
  };
  const snapshot = input.historySnapshot;
  if (snapshot?.ready) {
    for (const item of historyViewLeaves(snapshot.items)) {
      if (item.type === 'messages') {
        for (const row of item.messages) considerRow(row);
        if (item.deferred) considerSummary(item.deferred);
      } else {
        considerSummary(item.summary);
      }
    }
  }
  for (const row of input.observedMessages) considerRow(row);
  const precedingClientIds = [
    ...[...historyTerminalIds].slice(-MAX_TIMELINE_ANCHOR_IDS_PER_SOURCE),
    ...[...messageIds].slice(-MAX_TIMELINE_ANCHOR_IDS_PER_SOURCE),
  ];
  if (precedingClientIds.length === 0 && afterCreatedAt === undefined) {
    if (snapshot?.ready && !snapshot.hasMore && snapshot.items.length === 0) {
      return { firstInSession: true };
    }
    return undefined;
  }
  return {
    ...(precedingClientIds.length > 0 ? { precedingClientIds } : {}),
    ...(afterCreatedAt !== undefined ? { afterCreatedAt } : {}),
    ...(latestOrder?.rowid !== undefined ? { afterRowid: latestOrder.rowid } : {}),
  };
}

export class UnconfirmedCompanionHomeError extends Error {
  constructor() {
    super('COMPANION_HOME_UNCONFIRMED');
  }
}

export interface DurableOutboxRecord {
  version: 1;
  accountId: string;
  deviceId: string;
  chat?: {
    roomId: string;
    input: import('../chat/chatServerClient').ChatSendInput;
    attachmentRejected?: true;
    operationConflict?: true;
    body?: import('../chat/chatServerClient').ChatSendBody;
    messageId?: string;
    shareToMain?: {
      state: 'pending' | 'failed' | 'sent' | 'unavailable';
      body?: import('../chat/chatServerClient').ChatSendBody;
      messageId?: string | null;
      error?: 'THREAD_SHARE_FAILED' | 'SHARE_UNAVAILABLE';
    };
    quote?: import('@cindy/maker-shared/botGroupChat').BotGroupQuoteView;
    after: number;
    afterServerSequence?: string;
    slowmodeScope?: import('@cindy/maker-shared/botGroupChat').BotGroupSlowmodeScope;
  };
  resourceRef?: import('@cindy/device-link').RemoteResourceRef;
  requireCurrentCompanionHome?: true;
  companionHomeRefusal?: 'unsent';
  companionTransportUnstarted?: true;
  companionPlainText?: true;
  thread?: { rootSessionId: string; rootClientId: string };
  storageSessionId?: string;
  item: MobileOutboxItem;
  createdAt: number;
  localSeq?: number;
  state: "queued" | "sending" | "confirming" | "host-owned" | "failed";
  uploads: DurableUpload[];
  prepared?: QueuedRemoteMessage;
  enqueueStarted?: boolean;
  draftHandoff?: { before: ComposerDocument; after: ComposerDocument; detached?: true };
  clearBoundaryMs?: number | null;
  retrySafe?: boolean;
  historyConfirmed?: boolean;
  historyAnchor?: DurableHistoryAnchor;
  timelineAnchor?: DurableOutboxTimelineAnchor;
  historyConfirmation?: OutboxHistoryConfirmation;
  retryAfterConfirmedMiss?: true;
  error?: string;
  cancelRequested?: boolean;
  cleanupOutcome?: "accepted" | "cancelled";
  sendAtMs?: number;
  suspended?: boolean;
  template?: QueuedRemoteMessage;
  refreshUploads?: boolean;
  failedUploadSlot?: number;
  creation?: {
    draft: NewSessionDraft;
    needsHostCreation?: true;
    hostCreated?: true;
    hostCreateStarted?: true;
    atomicEnqueueStarted?: true;
    originalWorkingDir?: string;
    cancelled?: true;
    editReady?: true;
    notice?: string;
    mergedFollowUpClientIds?: string[];
    deviceName: string;
    planModeArm: boolean;
    restorePermissionMode: string | null;
    failureKind?: OutboxCreationFailureKind;
    modelRoute?: DurableCreationModelRouteIntent;
    worktree?: DurableCreationWorktreeIntent;
    collabDraft?: OrcaWorkerFormValue | null;
    orcaEnable?: MobileOrcaEnableOptions;
    collabApplied?: boolean;
  };
}

export interface OutboxStorage {
  getAllKeys(): Promise<readonly string[]>;
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export function isDurableOutboxSettled(record: DurableOutboxRecord): boolean {
  return record.cleanupOutcome !== undefined;
}

export function isDurableCreationDraft(record: DurableOutboxRecord): boolean {
  return record.suspended === true && record.state === 'failed'
    && !!(record.creation?.editReady || record.creation?.cancelled)
    && !record.creation?.hostCreated
    && !record.prepared && !record.template && !record.enqueueStarted && record.sendAtMs === undefined
    && !record.cancelRequested && !isDurableOutboxSettled(record);
}

export function hasUncreatedHostSession(record: DurableOutboxRecord): boolean {
  return !!record.creation && !record.creation.hostCreated
    && !record.prepared && !record.template
    && !isDurableOutboxSettled(record);
}

export function canDiscardUncreatedSession(record: DurableOutboxRecord): boolean {
  return hasUncreatedHostSession(record)
    && !record.creation?.hostCreateStarted
    && !record.creation?.worktree?.createStarted && !record.creation?.worktree?.createdPath;
}

export function isReturningOutboxCreationToEdit(record: DurableOutboxRecord): boolean {
  return record.suspended === true && record.creation?.needsHostCreation === true
    && hasUncreatedHostSession(record) && !isDurableCreationDraft(record) && !record.cancelRequested;
}

export function shouldDeferPrecreatedWorktreeRecovery(
  records: readonly DurableOutboxRecord[],
  target: { deviceId: string; sessionId: string },
): boolean {
  return records.some((entry) =>
    entry.deviceId === target.deviceId
    && entry.item.sessionId === target.sessionId
    && hasUncreatedHostSession(entry)
    && !entry.creation?.cancelled
    && !isDurableOutboxSettled(entry)
    && (entry.creation?.needsHostCreation === true || entry.cancelRequested === true),
  );
}

function isUnconfirmedOrdinaryCreation(record: DurableOutboxRecord): boolean {
  const creation = record.creation;
  return !!creation && hasUncreatedHostSession(record) && isDurableOutboxUnsent(record)
    && !record.suspended && !record.cancelRequested && record.sendAtMs === undefined
    && !record.chat && !record.resourceRef && !creation.cancelled && !creation.editReady
    && creation.originalWorkingDir === undefined && typeof creation.draft?.workingDir === 'string'
    && !managedWorktreeBaseRepo(creation.draft.workingDir);
}

export function isInterruptedCreationDraft(record: DurableOutboxRecord): boolean {
  return record.state === 'queued' && !record.creation?.needsHostCreation && isUnconfirmedOrdinaryCreation(record);
}

export function isUnclaimedFailedCreation(record: DurableOutboxRecord): boolean {
  return record.state === 'failed' && isUnconfirmedOrdinaryCreation(record);
}

export function isPendingHostCreation(record: DurableOutboxRecord): boolean {
  return record.creation?.needsHostCreation === true && hasUncreatedHostSession(record);
}

export function isPendingHostDialogueCreation(record: DurableOutboxRecord): boolean {
  return hasUncreatedHostSession(record) && !record.chat && !record.creation?.cancelled
    && (record.creation?.needsHostCreation === true || record.cancelRequested === true);
}

export function isDurableOutboxHandedOff(record: Pick<DurableOutboxRecord, 'state' | 'retrySafe' | 'historyConfirmed' | 'cleanupOutcome'>): boolean {
  return (record.state === "host-owned" && (record.retrySafe === true || record.historyConfirmed === true))
    || record.cleanupOutcome !== undefined;
}

export function isDurableOutboxUnsent(record: DurableOutboxRecord): boolean {
  return record.enqueueStarted === false || (record.enqueueStarted === undefined
    && !record.prepared && record.sendAtMs === undefined);
}

export function isCompanionHomeRejectedInput(record: DurableOutboxRecord): boolean {
  return record.companionHomeRefusal === 'unsent' && record.requireCurrentCompanionHome === true
    && record.state === 'failed' && record.enqueueStarted === false && !record.creation
    && !record.chat && !record.thread && !record.cancelRequested && !record.cleanupOutcome
    && !record.historyConfirmation && !record.historyConfirmed && !record.retryAfterConfirmedMiss
    && record.resourceRef?.collectionId === 'teammates' && record.resourceRef.kind === 'bot';
}

export function canRefineDurableOutboxText(record: DurableOutboxRecord): boolean {
  return !isCompanionHomeRejectedInput(record) && isDurableOutboxUnsent(record) && !record.creation?.atomicEnqueueStarted;
}

export function needsHostCreation(record: DurableOutboxRecord): boolean {
  const creation = record.creation;
  return creation?.needsHostCreation === true && !creation.hostCreated
    && (!creation.draft?.modelGroup || creation.modelRoute?.routeId === creation.draft.modelGroup.id)
    && !record.chat && !record.resourceRef
    && record.state === 'queued'
    && !record.suspended && !creation.cancelled && !creation.editReady
    && !record.cancelRequested && !record.template && !record.prepared
    && !isDurableOutboxSettled(record) && isDurableOutboxUnsent(record);
}

export function needsPostHostCreation(record: DurableOutboxRecord): boolean {
  const creation = record.creation;
  if (!creation?.hostCreated || record.chat || record.resourceRef) return false;
  if (record.state !== 'queued' || record.suspended || creation.cancelled || creation.editReady) return false;
  if (record.cancelRequested || record.template || record.prepared) return false;
  if (isDurableOutboxSettled(record) || !isDurableOutboxUnsent(record)) return false;
  return Boolean(
    (creation.modelRoute?.resolvedResult && !creation.modelRoute.applied)
    || (creation.orcaEnable && !creation.collabApplied),
  );
}

function compareOutboxRecords(a: DurableOutboxRecord, b: DurableOutboxRecord): number {
  const aSeq = typeof a.localSeq === 'number' && Number.isFinite(a.localSeq) ? a.localSeq : null;
  const bSeq = typeof b.localSeq === 'number' && Number.isFinite(b.localSeq) ? b.localSeq : null;
  if (aSeq !== null || bSeq !== null) {
    if (aSeq === null) return -1;
    if (bSeq === null) return 1;
    if (aSeq !== bSeq) return aSeq - bSeq;
  }
  return a.createdAt - b.createdAt;
}

export const DURABLE_OUTBOX_PREFIX = "cindy.mobile.outbox.v1.";
const PREFIX = DURABLE_OUTBOX_PREFIX;
const EMPTY: readonly DurableOutboxRecord[] = Object.freeze([]);
const keyFor = (
  r: Pick<DurableOutboxRecord, "accountId" | "deviceId" | "item" | "storageSessionId">,
) =>
  PREFIX +
  [r.accountId, r.deviceId, r.storageSessionId ?? r.item.sessionId, r.item.clientId]
    .map(encodeURIComponent)
    .join("/");

interface LocalOutboxSave {
  record: DurableOutboxRecord;
  error: string | null;
}

const EMPTY_LOCAL_OUTBOX_SAVES: readonly LocalOutboxSave[] = Object.freeze([]);

export function createDurableOutbox(storage: OutboxStorage, reconcileDraft?: (
  record: DurableOutboxRecord, guard: () => void,
) => Promise<void>) {
  let accountId = "";
  let generation = 0;
  let records: readonly DurableOutboxRecord[] = EMPTY;
  let localSaves = EMPTY_LOCAL_OUTBOX_SAVES;
  let writes: Promise<unknown> = Promise.resolve();
  let ready: Promise<void> = Promise.resolve();
  let activationFailed = false;
  let lastSequence = 0;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const serialize = <T>(op: () => Promise<T>): Promise<T> => {
    const result = writes.then(op);
    writes = result.catch(() => undefined);
    return result;
  };
  const assertOwner = (owner: string, epoch: number) => {
    if (!owner || owner !== accountId || epoch !== generation)
      throw new Error("OUTBOX_OWNER_CHANGED");
  };
  const mutate = async (
    record: DurableOutboxRecord,
    change: DurableOutboxRecord | null | ((current: DurableOutboxRecord) => DurableOutboxRecord | null),
    adding = false,
    expectedRecords: readonly DurableOutboxRecord[] = [],
    beforePublish?: () => void,
    beforeWrite?: () => void,
  ): Promise<DurableOutboxRecord | null> => {
    const epoch = generation;
    await store.ready();
    return serialize(async () => {
      assertOwner(record.accountId, epoch);
      const current = records.find((r) => keyFor(r) === keyFor(record));
      const editing = typeof change === 'function';
      if (editing && !current) return null;
      if (editing ? (!current || current.item.sessionId !== record.item.sessionId)
        : adding ? current !== undefined : current !== record)
        throw new Error("OUTBOX_STALE_WRITE");
      const next = editing ? change(current!)
        : adding && change ? Object.assign(change, { localSeq: ++lastSequence }) : change;
      if (expectedRecords.some((expected) => !records.includes(expected)))
        throw new Error("OUTBOX_STALE_WRITE");
      if (editing && next === current) return current;
      if (next && keyFor(next) !== keyFor(record)) throw new Error("OUTBOX_IDENTITY_CHANGED");
      if (next && next.item.sessionId !== record.item.sessionId
        && (!record.creation?.cancelled || !next.creation || record.prepared)) {
        throw new Error('OUTBOX_CREATION_OWNERSHIP_UNRESOLVED');
      }
      beforeWrite?.();
      if (next) await storage.setItem(keyFor(record), JSON.stringify(next));
      else await storage.removeItem(keyFor(record));
      if (record.accountId !== accountId || epoch !== generation) return next;
      try {
        beforePublish?.();
      } catch {
        console.warn('[outbox] attachment handoff failed after save');
      }
      if (!next) records = records.filter(r => r !== current);
      else if (adding) {
        records = [...records, next].sort(compareOutboxRecords);
        if (localSaves.some((entry) => entry.record === record)) {
          localSaves = localSaves.filter((entry) => entry.record !== record);
        }
      }
      else {
        const updated = records.map(r => r === current ? next : r);
        records = next.createdAt === current?.createdAt && next.localSeq === current?.localSeq
          ? updated
          : updated.sort(compareOutboxRecords);
      }
      emit();
      return next;
    });
  };
  const store = {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => records,
    getLocalSaves: () => localSaves,
    restoreLocalSave(record: DurableOutboxRecord, error: string): void {
      const key = keyFor(record);
      if (!isLoadableOutboxRecord(record, accountId, key)) throw new Error('COMPOSER_DRAFT_INVALID');
      if (records.some((existing) => keyFor(existing) === key)
        || localSaves.some((entry) => keyFor(entry.record) === key)) return;
      localSaves = [...localSaves, { record, error }];
      emit();
    },
    showLocalSave(record: DurableOutboxRecord): void {
      assertOwner(record.accountId, generation);
      localSaves = [...localSaves, { record, error: null }];
      emit();
    },
    noteLocalSaveFailure(record: DurableOutboxRecord, error: string): void {
      if (!localSaves.some((entry) => entry.record === record)) return;
      localSaves = localSaves.map((entry) => entry.record === record ? { record, error } : entry);
      emit();
    },
    dismissLocalSave(record: DurableOutboxRecord): void {
      if (!localSaves.some((entry) => entry.record === record)) return;
      localSaves = localSaves.filter((entry) => entry.record !== record);
      emit();
    },
    async retryLocalSave(
      entry: LocalOutboxSave,
      saveDetachedDraft?: (record: DurableOutboxRecord, guard: () => void) => Promise<void>,
    ): Promise<void> {
      if (entry.error === null || !localSaves.includes(entry)) return;
      const { record } = entry;
      localSaves = localSaves.map((current) => current === entry ? { record, error: null } : current);
      emit();
      try {
        if (record.draftHandoff?.detached) {
          if (!saveDetachedDraft) throw new Error('COMPOSER_DRAFT_RECOVERY_NOT_READY');
          const epoch = generation;
          const guard = () => assertOwner(record.accountId, epoch);
          guard();
          await saveDetachedDraft(record, guard);
          guard();
        }
        await store.add(record);
      } catch (error) {
        store.noteLocalSaveFailure(record, error instanceof Error ? error.message : String(error));
      }
    },
    getAccountId: () => accountId,
    async reconcileDrafts(sessionId?: string, options?: { detachedForDevice?: string }): Promise<void> {
      const owner = accountId;
      const epoch = generation;
      await store.ready();
      if (!reconcileDraft) return;
      await serialize(async () => {
        const guard = () => assertOwner(owner, epoch);
        guard();
        for (const record of records) {
          if (!record.draftHandoff || (sessionId !== undefined && record.item.sessionId !== sessionId)
            || (options?.detachedForDevice !== undefined
              && (record.deviceId !== options.detachedForDevice || !record.draftHandoff.detached))) continue;
          await reconcileDraft(record, guard);
          guard();
          const next = { ...record, draftHandoff: undefined };
          await storage.setItem(keyFor(record), JSON.stringify(next));
          guard();
          records = records.map((r) => r === record ? next : r);
          emit();
        }
      });
    },
    activate(owner: string): Promise<void> {
      if (owner === accountId && !activationFailed) return ready;
      const previousOwner = accountId;
      accountId = owner;
      const epoch = ++generation;
      activationFailed = false;
      records = EMPTY;
      if (owner !== previousOwner) localSaves = EMPTY_LOCAL_OUTBOX_SAVES;
      emit();
      ready = serialize(async () => {
        if (!owner) return;
        const keys = (await storage.getAllKeys()).filter((key) =>
          key.startsWith(PREFIX + encodeURIComponent(owner) + "/"),
        );
        const loaded: DurableOutboxRecord[] = [];
        const raws = await Promise.all(keys.map((key) => storage.getItem(key)));
        for (const [index, key] of keys.entries()) {
          const raw = raws[index];
          if (!raw) continue;
          let record: unknown;
          try {
            record = JSON.parse(raw);
          } catch {
            continue;
          }
          if (!isLoadableOutboxRecord(record, owner, key)) {
            console.warn('[outbox] skipped unreadable ledger row', key);
            continue;
          }
          loaded.push(record.retryAfterConfirmedMiss && record.state === 'sending'
            ? { ...record, state: 'failed', historyConfirmation: 'unconfirmed', retryAfterConfirmedMiss: undefined }
            : record.historyConfirmation === 'requested'
              ? { ...record, historyConfirmation: 'unconfirmed' } : record);
        }
        assertOwner(owner, epoch);
        records = loaded.sort(compareOutboxRecords);
        lastSequence = loaded.reduce((max, record) => Math.max(max, record.localSeq ?? 0), 0);
        emit();
      }).catch((error: unknown) => {
        if (owner === accountId && epoch === generation) activationFailed = true;
        throw error;
      });
      return ready;
    },
    async add(record: DurableOutboxRecord, beforePublish?: () => void, beforeWrite?: () => void) {
      if (!record.accountId || (!record.deviceId && !validChatDestination(record)))
        throw new Error("OUTBOX_OWNER_REQUIRED");
      await store.ready();
      if (records.some((r) => keyFor(r) === keyFor(record)))
        throw new Error("OUTBOX_DUPLICATE_ID");
      await mutate(record, record, true, [], beforePublish, beforeWrite);
    },
    update: (
      record: DurableOutboxRecord,
      patch: Partial<DurableOutboxRecord>,
      expectedRecords: readonly DurableOutboxRecord[] = [],
    ) =>
      mutate(record, {
        ...record,
        ...patch,
        accountId: record.accountId,
        deviceId: record.deviceId,
      }, false, expectedRecords) as Promise<DurableOutboxRecord>,
    remove: (record: DurableOutboxRecord) => mutate(record, null),
    async discardUnconfirmed(record: DurableOutboxRecord): Promise<void> {
      if (record.historyConfirmation !== 'unconfirmed') return;
      await store.update(record, { state: 'host-owned', cleanupOutcome: 'accepted',
        historyConfirmation: undefined, retryAfterConfirmedMiss: undefined,
        cancelRequested: undefined, error: undefined });
    },
    editCreationDraft: (record: DurableOutboxRecord, edit: (current: DurableOutboxRecord) => DurableOutboxRecord | null) =>
      mutate(record, current => {
        if (!isDurableCreationDraft(current)) throw new Error("OUTBOX_STALE_WRITE");
        return edit(current);
      }),
    async cancelPending(
      record: DurableOutboxRecord,
      decide: (current: DurableOutboxRecord) => 'remove' | 'settle' | 'keep',
    ): Promise<DurableOutboxRecord | undefined> {
      let cancelled: DurableOutboxRecord | undefined;
      await mutate(record, current => {
        if (current.localSeq !== record.localSeq || current.createdAt !== record.createdAt
          || current.chat?.roomId !== record.chat?.roomId
          || current.chat?.input.threadRootId !== record.chat?.input.threadRootId) throw new Error("OUTBOX_STALE_WRITE");
        const action = decide(current);
        if (action === 'keep') return current;
        cancelled = current;
        if (action === 'remove') return null;
        return { ...current, state: 'host-owned', cleanupOutcome: 'cancelled',
          historyConfirmation: undefined, retryAfterConfirmedMiss: undefined, error: undefined };
      });
      return cancelled;
    },
    ready: (): Promise<void> => store.activate(accountId),
    clearAll(beforeRemove?: (records: readonly DurableOutboxRecord[]) => Promise<void> | void): Promise<void> {
      const inMemory = records;
      accountId = "";
      const clearEpoch = ++generation;
      activationFailed = false;
      records = EMPTY;
      localSaves = EMPTY_LOCAL_OUTBOX_SAVES;
      lastSequence = 0;
      emit();
      ready = serialize(async () => {
        if (generation !== clearEpoch) return;
        const keys = (await storage.getAllKeys()).filter((key) =>
          key.startsWith(PREFIX),
        );
        if (generation !== clearEpoch) return;
        if (beforeRemove) {
          const seen = new Set(inMemory.map(keyFor));
          const recordsToClear: DurableOutboxRecord[] = [...inMemory];
          const raws = await Promise.all(keys.map((key) => storage.getItem(key)));
          if (generation !== clearEpoch) return;
          for (const [index, key] of keys.entries()) {
            if (seen.has(key)) continue;
            const raw = raws[index];
            if (!raw) continue;
            try {
              const parsed = JSON.parse(raw) as DurableOutboxRecord;
              if (parsed && typeof parsed === 'object') recordsToClear.push(parsed);
            } catch {
            }
          }
          await beforeRemove(recordsToClear);
          if (generation !== clearEpoch) return;
        }
        await Promise.all(keys.map((key) => storage.removeItem(key)));
      }).catch((error: unknown) => {
        if (generation === clearEpoch) activationFailed = true;
        throw error;
      });
      return ready;
    },
  };
  return store;
}

export function isLoadableOutboxRecord(
  record: unknown,
  owner: string,
  key: string,
): record is DurableOutboxRecord {
  if (!record || typeof record !== 'object') return false;
  const row = record as DurableOutboxRecord;
  return row.version === 1
    && typeof row.accountId === 'string' && row.accountId === owner
    && (row.chat === undefined ? !!row.deviceId : validChatDestination(row))
    && !!row.item?.sessionId
    && typeof row.item.clientId === 'string' && !!row.item.clientId
    && (row.resourceRef === undefined || (row.resourceRef !== null
      && typeof row.resourceRef.collectionId === 'string' && !!row.resourceRef.collectionId
      && typeof row.resourceRef.kind === 'string' && !!row.resourceRef.kind
      && typeof row.resourceRef.id === 'string' && !!row.resourceRef.id))
    && (row.requireCurrentCompanionHome === undefined || (row.requireCurrentCompanionHome === true
      && row.resourceRef?.collectionId === 'teammates' && row.resourceRef.kind === 'bot' && !row.thread))
    && (row.companionTransportUnstarted === undefined || (row.companionTransportUnstarted === true
      && row.requireCurrentCompanionHome === true && !row.creation && !row.chat && !row.thread
      && (row.state === 'queued' || row.state === 'failed') && isDurableOutboxUnsent(row)))
    && (row.companionHomeRefusal === undefined || (row.companionHomeRefusal === 'unsent'
      && isCompanionHomeRejectedInput(row)))
    && (row.companionPlainText === undefined
      || (row.companionPlainText === true && row.requireCurrentCompanionHome === true))
    && (row.thread === undefined || (row.thread !== null && row.resourceRef?.kind === 'bot'
      && typeof row.thread.rootSessionId === 'string' && !!row.thread.rootSessionId
      && typeof row.thread.rootClientId === 'string' && !!row.thread.rootClientId))
    && (row.storageSessionId === undefined
      || (typeof row.storageSessionId === 'string' && row.storageSessionId.length > 0))
    && keyFor(row) === key
    && Array.isArray(row.uploads)
    && (row.historyConfirmed === undefined || typeof row.historyConfirmed === 'boolean')
    && (row.historyAnchor === undefined || isDurableHistoryAnchor(row.historyAnchor))
    && (row.timelineAnchor === undefined || isDurableOutboxTimelineAnchor(row.timelineAnchor))
    && (row.historyConfirmation === undefined
      || row.historyConfirmation === 'unconfirmed'
      || row.historyConfirmation === 'requested')
    && (row.retryAfterConfirmedMiss === undefined || row.retryAfterConfirmedMiss === true)
    && (row.cleanupOutcome === undefined
      || row.cleanupOutcome === 'accepted'
      || row.cleanupOutcome === 'cancelled')
    && ["queued", "sending", "confirming", "host-owned", "failed"].includes(row.state)
    && Number.isFinite(row.createdAt)
    && (row.localSeq === undefined || (typeof row.localSeq === 'number' && Number.isFinite(row.localSeq)))
    && (row.creation?.failureKind === undefined
      || ['auth', 'model', 'worktree', 'workspace', 'other'].includes(row.creation.failureKind))
    && Array.isArray(row.item.attachmentSlots);
}

function validChatDestination(row: DurableOutboxRecord): boolean {
  const chat = row.chat;
  const share = chat?.shareToMain;
  if (share && ((chat?.messageId !== undefined && (typeof chat.messageId !== 'string' || !chat.messageId))
    || !chat?.input?.threadRootId || !['pending', 'failed', 'sent', 'unavailable'].includes(share.state)
    || (share.state === 'sent' && !chat.messageId)
    || (share.error !== undefined && !['THREAD_SHARE_FAILED', 'SHARE_UNAVAILABLE'].includes(share.error))
    || (share.messageId !== undefined && share.messageId !== null && typeof share.messageId !== 'string')
    || (share.body && (!chat.messageId || share.body.threadRootId || share.body.operationId !== `thread-share:${chat.messageId}`
      || !Array.isArray(share.body.content) || !Array.isArray(share.body.mentions))))) return false;
  if (chat?.afterServerSequence !== undefined && !/^[1-9][0-9]{0,18}$/.test(chat.afterServerSequence)) return false;
  if (chat?.slowmodeScope !== undefined && chat.slowmodeScope !== 'topic_post' && chat.slowmodeScope !== 'message') return false;
  return !!chat && row.deviceId === '' && typeof chat.roomId === 'string' && !!chat.roomId
    && row.item?.sessionId === chat.roomId && chat.input?.clientId === row.item.clientId
    && typeof chat.input.text === 'string' && typeof chat.input.mentions?.all === 'boolean'
    && Array.isArray(chat.input.mentions.botIds) && chat.input.mentions.botIds.every(id => typeof id === 'string')
    && (chat.input.threadRootId === undefined || typeof chat.input.threadRootId === 'string')
    && (!chat.body || (chat.body.operationId === row.item.clientId
      && Array.isArray(chat.body.content) && Array.isArray(chat.body.mentions)));
}

export type DurableOutboxStore = ReturnType<typeof createDurableOutbox>;

export function observeConfirmedCreationCancellation(
  store: DurableOutboxStore,
  accountId: string,
  deviceId: string,
  sessionId: string,
  onConfirmed: () => void,
): () => void {
  const creation = () => store.getSnapshot().find((r) => r.accountId === accountId && r.deviceId === deviceId
    && r.item.sessionId === sessionId && r.creation && !r.creation.hostCreated && !r.chat);
  let previous = creation();
  return store.subscribe(() => {
    const next = creation();
    const confirmed = next && next.item.clientId === previous?.item.clientId && previous.cancelRequested
      && !previous.cleanupOutcome && next.cleanupOutcome === 'cancelled' && !next.creation?.cancelled;
    previous = next;
    if (confirmed) onConfirmed();
  });
}

export function observeDurableOutboxSending(
  store: DurableOutboxStore,
  deviceId: string,
  sessionId: string,
  onSending: (record: DurableOutboxRecord) => void,
  onSettled: (clientId: string) => void,
  accountId = store.getAccountId(),
): () => void {
  const scoped = () => store.getSnapshot().filter((r) => !isDurableOutboxSettled(r) && r.accountId === accountId
    && r.deviceId === deviceId && r.item.sessionId === sessionId);
  let previous = new Map(scoped().map((r) => [r.item.clientId, r]));
  const seen = new Set([...previous.values()].filter((r) => r.sendAtMs !== undefined
    || r.state !== 'queued').map((r) => r.item.clientId));
  return store.subscribe(() => {
    const next = new Map(scoped().map((r) => [r.item.clientId, r]));
    for (const [id, record] of next) {
      if (record.state === 'sending' && record.prepared && !seen.has(id)
        && previous.get(id)?.state === 'queued') {
        seen.add(id);
        onSending(record);
      }
    }
    for (const [id, record] of previous) {
      if (record.state === 'sending' && next.get(id)?.state !== 'sending') onSettled(id);
    }
    previous = next;
  });
}

export function matchesPendingOssUpload(
  transfer: { kind: string; key?: string } | undefined,
  attachment: { path: string },
): boolean {
  return transfer?.kind === 'oss' && !!transfer.key && parseAttachmentOssRef(attachment.path)?.ossKey === transfer.key;
}

function withDurableUpload(
  record: DurableOutboxRecord,
  slot: number,
  attachment: RemoteSerializedAttachment,
): MobileOutboxItem {
  return {
    ...record.item,
    attachmentSlots: record.item.attachmentSlots.map((existing, index) =>
      index === slot ? attachment : existing,
    ),
    waitingIds: record.item.waitingIds.filter(
      (id) => record.item.slotByLocalId[id] !== slot,
    ),
    failedIds: record.item.failedIds.filter(
      (id) => record.item.slotByLocalId[id] !== slot,
    ),
  };
}

export async function persistDurableUploadResult<T>(
  record: DurableOutboxRecord,
  slot: number,
  attachment: RemoteSerializedAttachment,
  save: (patch: Pick<DurableOutboxRecord, 'item' | 'uploads'>) => Promise<T>,
  onCommitted?: (pending: DurableUploadPendingTransfer, attachment: RemoteSerializedAttachment) => void,
): Promise<T> {
  const pending = record.uploads.find(upload => upload.slot === slot)?.pendingTransfer;
  const saved = await save({
    item: withDurableUpload(record, slot, attachment),
    uploads: pending ? record.uploads.map(upload =>
      upload.slot === slot ? { ...upload, pendingTransfer: undefined } : upload,
    ) : record.uploads,
  });
  if (pending) onCommitted?.(pending, attachment);
  return saved;
}
