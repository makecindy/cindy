import { managedWorktreeBaseRepo } from '@cindy/maker-shared/worktree-paths';
import type { AnnotationRegion } from "@cindy/maker-shared/image-annotation";
import type { MobileOrcaEnableOptions } from '@/device-link/mobileMakerTransport';
import type { HostModelGroupResult } from './hostModelGroups';
import { historyViewLeaves, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import type { NewSessionDraft } from "./newSession";
import type { ComposerDocument } from './composerDocument';
import type { MobileOutboxItem } from "./sessionOutbox";
import type { QueuedRemoteMessage, RemoteMessage, RemoteSerializedAttachment } from "./types";

export interface DurableUpload {
  slot: number;
  fileName: string;
  name: string;
  mimeType?: string;
  kind: "image" | "file";
  size: number;
  annotated?: boolean;
  /** 标注区域(可选,见 RemoteSerializedAttachment.annotationRegions)。 */
  annotationRegions?: AnnotationRegion[];
}

export type OutboxHistoryConfirmation = 'unconfirmed' | 'requested';

/** Terminal failure category for in-place recovery actions on the session screen. */
export type OutboxCreationFailureKind = 'auth' | 'model' | 'worktree' | 'workspace' | 'other';

export interface DurableCreationModelRouteIntent {
  routeId: string;
  isSourceRoute: boolean;
  taskEffort?: string;
  keptModelName: string;
  resolved?: boolean;
  resolvedResult?: HostModelGroupResult;
  applied?: boolean;
}

export interface DurableCreationWorktreeIntent {
  workingDir: string;
  baseRepo?: string;
  sourceBranch?: string;
  recoveryKey: string;
  worktreeAccountId: string;
  createdPath?: string;
  createdAt?: number;
  /** Set before worktree:create so recovery can discard uncertain work before retry. */
  createStarted?: boolean;
  /** User chose in-place fallback to project folder after a git/worktree conflict. */
  fallbackToBaseDir?: boolean;
}

/** Host-persisted ordering anchor of a confirmed user message; survives restart and raw-window eviction. */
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

const MAX_TIMELINE_ANCHOR_CLIENT_IDS = 16;
const MAX_LOADABLE_TIMELINE_ANCHOR_CLIENT_IDS = 32;

/**
 * Locally observed transcript boundary when an idle send was created.
 * Preserves chronological placement across screen leave, app restart, or
 * delayed history sync without comparing device wall clocks against host clocks.
 */
export interface DurableOutboxTimelineAnchor {
  /** True only when the task was confirmed empty at send time (e.g. brand-new task creation). */
  firstInSession?: true;
  /** Client IDs of the newest host-ordered items already visible before this send. */
  precedingClientIds?: string[];
  /** Newest host-domain `createdAt` among messages/work visible before this send. */
  afterCreatedAt?: string;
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
  return validFirst && validIds && validAfter && (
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

export type OutboxTimelineOrder = { ms: number; rowid?: number } | 'live' | undefined;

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
  let liveTail = rows.length;
  for (let index = start; index < rows.length; index++) {
    const order = readOrder(rows[index]);
    if (order === 'live') liveTail = Math.min(liveTail, index);
    else if (order) {
      if (order.ms > anchorMs || (order.ms === anchorMs && order.rowid !== undefined && order.rowid > anchor.rowid)) {
        return index;
      }
      liveTail = rows.length;
    }
  }
  return liveTail;
}

/** Capture a clock-skew-free send boundary for idle sends; busy follow-ups stay at the tail until history confirms. */
export function captureOutboxTimelineAnchor(input: {
  busy: boolean;
  observedMessages: readonly Pick<RemoteMessage, 'id' | 'clientId' | 'createdAt' | 'agentMeta'>[];
  historySnapshot?: Pick<HistoryViewSnapshot<RemoteMessage>, 'ready' | 'hasMore' | 'items'> | null;
}): DurableOutboxTimelineAnchor | undefined {
  if (input.busy) return undefined;
  const precedingClientIds: string[] = [];
  const seenIds = new Set<string>();
  const pushId = (id: string | undefined) => {
    if (!id || seenIds.has(id)) return;
    seenIds.add(id);
    precedingClientIds.push(id);
  };
  let maxHostMs = Number.NEGATIVE_INFINITY;
  let afterCreatedAt: string | undefined;
  const considerHostTime = (iso: string | undefined, msOverride?: number) => {
    const ms = msOverride ?? (iso ? Date.parse(iso) : NaN);
    if (!Number.isFinite(ms) || ms <= maxHostMs) return;
    maxHostMs = ms;
    afterCreatedAt = iso ?? new Date(ms).toISOString();
  };
  const considerRow = (row: Pick<RemoteMessage, 'id' | 'clientId' | 'createdAt' | 'agentMeta'>) => {
    if (!isOutboxHostTimelineRow(row)) return;
    pushId(row.clientId);
    considerHostTime(row.createdAt);
  };
  const snapshot = input.historySnapshot;
  if (snapshot?.ready) {
    for (const item of historyViewLeaves(snapshot.items)) {
      if (item.type === 'messages') {
        for (const row of item.messages) considerRow(row);
        if (item.deferred) {
          pushId(item.deferred.anchorClientId);
          pushId(item.deferred.key);
          if (item.deferred.endedAtMs > 0) considerHostTime(undefined, item.deferred.endedAtMs);
        }
      } else {
        pushId(item.summary.anchorClientId);
        pushId(item.summary.key);
        if (item.summary.endedAtMs > 0) considerHostTime(undefined, item.summary.endedAtMs);
      }
    }
  }
  for (const row of input.observedMessages) considerRow(row);
  if (precedingClientIds.length === 0 && afterCreatedAt === undefined) {
    if (snapshot?.ready && !snapshot.hasMore && snapshot.items.length === 0) {
      return { firstInSession: true };
    }
    return undefined;
  }
  return {
    ...(precedingClientIds.length > 0
      ? { precedingClientIds: precedingClientIds.slice(-MAX_TIMELINE_ANCHOR_CLIENT_IDS) }
      : {}),
    ...(afterCreatedAt !== undefined ? { afterCreatedAt } : {}),
  };
}

export interface DurableOutboxRecord {
  version: 1;
  /** Canonical realm-qualified auth accountKey; unqualified pre-release rows are never claimed. */
  accountId: string;
  deviceId: string;
  /** Direct Chat Server destination; an empty deviceId never routes to a computer. */
  chat?: {
    roomId: string;
    input: import('../chat/chatServerClient').ChatSendInput;
    body?: import('../chat/chatServerClient').ChatSendBody;
    messageId?: string;
    /** Optional second stage; absent on all pre-topic records. */
    shareToMain?: {
      state: 'pending' | 'failed' | 'sent' | 'unavailable';
      body?: import('../chat/chatServerClient').ChatSendBody;
      messageId?: string | null;
      error?: 'THREAD_SHARE_FAILED' | 'SHARE_UNAVAILABLE';
    };
    quote?: import('@cindy/maker-shared/botGroupChat').BotGroupQuoteView;
    after: number;
    /** Server cursor; `after` above is only the local displayed row position. */
    afterServerSequence?: string;
  };
  /** Permanent resource identity for sends queued from a companion, including after page exit/restart. */
  resourceRef?: import('@cindy/device-link').RemoteResourceRef;
  /** Stable disk/file identity when a cancelled creation is retried with a fresh session ID. */
  storageSessionId?: string;
  item: MobileOutboxItem;
  createdAt: number;
  /** Monotonic per-store local sequence assigned on add(); prevents same-ms or clock-skew reordering. */
  localSeq?: number;
  state: "queued" | "sending" | "confirming" | "host-owned" | "failed";
  uploads: DurableUpload[];
  prepared?: QueuedRemoteMessage;
  /** Persisted before enqueue; absent on older records means unknown, not unsent. */
  enqueueStarted?: boolean;
  draftHandoff?: { before: ComposerDocument; after: ComposerDocument };
  clearBoundaryMs?: number | null;
  /** Only hosts advertising durable delivery may receive an uncertain retry. */
  retrySafe?: boolean;
  /** A persisted host user row was observed; only local history caching remains. */
  historyConfirmed?: boolean;
  /** Host (createdAt, rowid) of the confirmed user row so aged-out rows settle after restart. */
  historyAnchor?: DurableHistoryAnchor;
  /** Send-time host-domain transcript boundary so accepted outbox bubbles stay ahead of later replies. */
  timelineAnchor?: DurableOutboxTimelineAnchor;
  /** A legacy peer could not confirm this send. Only a read may release it. */
  historyConfirmation?: OutboxHistoryConfirmation;
  /** Failed awaits a Retry tap; queued must verify absence before one retry; sending is an uncertain retry. */
  retryAfterConfirmedMiss?: true;
  error?: string;
  cancelRequested?: boolean;
  /** Delivery is settled; retain the ledger solely until local cleanup succeeds. */
  cleanupOutcome?: "accepted" | "cancelled";
  sendAtMs?: number;
  suspended?: boolean;
  template?: QueuedRemoteMessage;
  refreshUploads?: boolean;
  /** Slot whose upload threw on the last attempt; the bubble offers a re-upload on that image only. */
  failedUploadSlot?: number;
  creation?: {
    draft: NewSessionDraft;
    /** Explicit first-send intent, saved after the form accepted this plain dialogue. */
    needsHostCreation?: true;
    /** Host task creation was confirmed by outbox recovery before the first input was prepared. */
    hostCreated?: true;
    hostCreateStarted?: true;
    originalWorkingDir?: string;
    cancelled?: true;
    /** Creation was handed back to the editor; restore its entry after restart. */
    editReady?: true;
    /** Content that could not be carried back, shown beside the restored attachments. */
    notice?: string;
    /** Messages already copied into this draft; makes interrupted consolidation idempotent. */
    mergedFollowUpClientIds?: string[];
    deviceName: string;
    planModeArm: boolean;
    restorePermissionMode: string | null;
    failureKind?: OutboxCreationFailureKind;
    modelRoute?: DurableCreationModelRouteIntent;
    worktree?: DurableCreationWorktreeIntent;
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

/** A failed creation belongs to its editor until a new creation takes it over. */
export function isDurableCreationDraft(record: DurableOutboxRecord): boolean {
  return record.suspended === true && record.state === 'failed'
    && !!(record.creation?.editReady || record.creation?.cancelled)
    && !record.creation?.hostCreated
    && !record.prepared && !record.template && !record.enqueueStarted && record.sendAtMs === undefined
    && !record.cancelRequested && !isDurableOutboxSettled(record);
}

/** True while a creation record still owns an unconfirmed host task, including after a failed create attempt. */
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

/**
 * True while the durable outbox still owns worktree lifecycle for this (deviceId, sessionId),
 * including pending project-folder fallbacks (which run non-cancelling discard before creating)
 * and reconciled cancellations (which probe/delete or cancel on the host).
 */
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

/** Explicit dialogue submissions have their own host recreation path. */
export function isInterruptedCreationDraft(record: DurableOutboxRecord): boolean {
  return record.state === 'queued' && !record.creation?.needsHostCreation && isUnconfirmedOrdinaryCreation(record);
}

/** Older versions left pre-send failures in the outbox until their task row was opened. */
export function isUnclaimedFailedCreation(record: DurableOutboxRecord): boolean {
  return record.state === 'failed' && isUnconfirmedOrdinaryCreation(record);
}

/** True while a submitted creation record still has no confirmed host task (queued or failed). */
export function isPendingHostCreation(record: DurableOutboxRecord): boolean {
  return record.creation?.needsHostCreation === true && hasUncreatedHostSession(record);
}

/** @deprecated Alias kept for callers predating unified durable creation. */
export const isPendingHostDialogueCreation = isPendingHostCreation;

/**
 * 已移交被控端的记录:持久投递已收下(或已落定)。会话 FIFO 只派发第一条未移交的记录,
 * 移交后的记录只做对账,不再挡后面的消息。
 */
export function isDurableOutboxHandedOff(record: Pick<DurableOutboxRecord, 'state' | 'retrySafe' | 'historyConfirmed' | 'cleanupOutcome'>): boolean {
  return (record.state === "host-owned" && (record.retrySafe === true || record.historyConfirmed === true))
    || record.cleanupOutcome !== undefined;
}

/** Preparation is local; only a persisted pre-enqueue proof permits offline disposal.
 * Legacy records without that proof must also lack all previous-send evidence.
 */
export function isDurableOutboxUnsent(record: DurableOutboxRecord): boolean {
  return record.enqueueStarted === false || (record.enqueueStarted === undefined
    && !record.prepared && record.sendAtMs === undefined);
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

/** True after host creation succeeded, while deferred model-group binding or Orca startup still needs to complete. */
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

/** Write-through message ownership. Views are published only after the durable write succeeds. */
export function createDurableOutbox(storage: OutboxStorage, reconcileDraft?: (
  record: DurableOutboxRecord, guard: () => void,
) => Promise<void>) {
  let accountId = "";
  let generation = 0;
  let records: readonly DurableOutboxRecord[] = EMPTY;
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
  ): Promise<DurableOutboxRecord | null> => {
    const epoch = generation;
    await store.ready();
    return serialize(async () => {
      assertOwner(record.accountId, epoch);
      const current = records.find((r) => keyFor(r) === keyFor(record));
      const editing = typeof change === 'function';
      // Keystrokes share this store's write queue; each edits the preceding saved
      // revision, never an old render snapshot. Clearing does not permit re-add.
      if (editing && !current) return null;
      if (editing ? (!current || current.item.sessionId !== record.item.sessionId || !isDurableCreationDraft(current))
        : adding ? current !== undefined : current !== record)
        throw new Error("OUTBOX_STALE_WRITE");
      const next = editing ? change(current!)
        : adding && change ? Object.assign(change, { localSeq: ++lastSequence }) : change;
      if (expectedRecords.some((expected) => !records.includes(expected)))
        throw new Error("OUTBOX_STALE_WRITE");
      if (next && keyFor(next) !== keyFor(record)) throw new Error("OUTBOX_IDENTITY_CHANGED");
      if (next && next.item.sessionId !== record.item.sessionId
        && (!record.creation?.cancelled || !next.creation || record.prepared)) {
        throw new Error('OUTBOX_CREATION_OWNERSHIP_UNRESOLVED');
      }
      if (next) await storage.setItem(keyFor(record), JSON.stringify(next));
      else await storage.removeItem(keyFor(record));
      // The disk write is already committed, even if logout raced its completion.
      // Report success to the old caller so it does not delete files now owned by that ledger.
      if (record.accountId !== accountId || epoch !== generation) return next;
      if (!next) records = records.filter(r => r !== current);
      else if (adding) records = [...records, next].sort(compareOutboxRecords);
      // Keep FIFO for messages queued in the same millisecond across send/retry writes.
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
    getAccountId: () => accountId,
    async reconcileDrafts(sessionId?: string): Promise<void> {
      const owner = accountId;
      const epoch = generation;
      await store.ready();
      if (!reconcileDraft) return;
      await serialize(async () => {
        const guard = () => assertOwner(owner, epoch);
        guard();
        for (const record of records) {
          if (!record.draftHandoff || (sessionId !== undefined && record.item.sessionId !== sessionId)) continue;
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
      accountId = owner;
      const epoch = ++generation;
      activationFailed = false;
      records = EMPTY;
      emit();
      ready = serialize(async () => {
        if (!owner) return;
        const keys = (await storage.getAllKeys()).filter((key) =>
          key.startsWith(PREFIX + encodeURIComponent(owner) + "/"),
        );
        const loaded: DurableOutboxRecord[] = [];
        for (const key of keys) {
          const raw = await storage.getItem(key);
          if (!raw) continue;
          // One corrupt row must not fail the whole ledger. On Android that threw
          // during every session's draft hydration, and send() returns immediately
          // while composerDraftHydrated stays false. Leave the bytes in place.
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
          // A check or an already-started retry interrupted by exit needs a new check.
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
    async add(record: DurableOutboxRecord) {
      if (!record.accountId || (!record.deviceId && !validChatDestination(record)))
        throw new Error("OUTBOX_OWNER_REQUIRED");
      await store.ready();
      if (records.some((r) => keyFor(r) === keyFor(record)))
        throw new Error("OUTBOX_DUPLICATE_ID");
      await mutate(record, record, true);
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
      // Release the local FIFO without cancelling the remote write or cleaning
      // uploads that a received message may already reference.
      await store.update(record, { state: 'host-owned', cleanupOutcome: 'accepted',
        historyConfirmation: undefined, retryAfterConfirmedMiss: undefined,
        cancelRequested: undefined, error: undefined });
    },
    editCreationDraft: (record: DurableOutboxRecord, edit: (current: DurableOutboxRecord) => DurableOutboxRecord | null) =>
      mutate(record, edit),
    ready: (): Promise<void> => store.activate(accountId),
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
  return !!chat && row.deviceId === '' && typeof chat.roomId === 'string' && !!chat.roomId
    && row.item?.sessionId === chat.roomId && chat.input?.clientId === row.item.clientId
    && typeof chat.input.text === 'string' && typeof chat.input.mentions?.all === 'boolean'
    && Array.isArray(chat.input.mentions.botIds) && chat.input.mentions.botIds.every(id => typeof id === 'string')
    && (chat.input.threadRootId === undefined || typeof chat.input.threadRootId === 'string')
    && (!chat.body || (chat.body.operationId === row.item.clientId
      && Array.isArray(chat.body.content) && Array.isArray(chat.body.mentions)));
}

export type DurableOutboxStore = ReturnType<typeof createDurableOutbox>;

/** Synchronous page observer: reserve a transcript slot before the sender's await resumes. */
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

/** Fill a durable upload slot without changing the message ID or attachment ordering. */
export function withDurableUpload(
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
