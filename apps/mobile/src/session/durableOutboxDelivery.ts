import { DeviceLinkError, projectionContainsInput, type InputDeliveryProjection } from "@cindy/device-link";
import { deletedSessionCreationDraft } from "./cancelledCreationDraft";
import { resolveCreationOrcaEnable } from "./orcaEnableOptions";
import { lateVoiceRefinementPatch, settleLateVoiceRefinement } from "./lateVoiceRefinement";
import { isExplicitRemoteNotFoundError, isMissingRemoteSessionRow } from "./newSessionWorktree";
import type { remoteSessionStore } from "./remoteSessionStore";
import { cancelSessionStart, cancelSessionStartAfterError } from "./sessionStarting";
import {
  canDiscardUncreatedSession,
  canRefineDurableOutboxText,
  createDurableOutbox,
  hasUncreatedHostSession,
  isDurableHistoryAnchor,
  isDurableOutboxHandedOff,
  isDurableOutboxSettled,
  isDurableOutboxUnsent,
  isInterruptedCreationDraft,
  needsHostCreation,
  needsPostHostCreation,
  matchesPendingOssUpload,
  persistDurableUploadResult,
  type DurableHistoryAnchor,
  type DurableOutboxRecord,
  type DurableUpload,
  type DurableUploadPendingTransfer,
  type OutboxCreationFailureKind,
} from "./durableOutbox";
import type {
  InputProjection,
  QueuedRemoteMessage,
  RemoteSession,
  RemoteSerializedAttachment,
} from "./types";

export type DeliveryProjection = InputProjection &
  InputDeliveryProjection & {
    clearBoundaryMs?: number | null;
    queueSnapshot?: { dispatchClientId?: string | null; pendingSteerClientIds?: string[] };
    continuationInFlightClientId?: string | null;
  };
export type OutboxSessionPolicy = 'deliver' | 'discard' | 'wait';
export interface DurableOutboxDeliveryDeps {
  store: ReturnType<typeof createDurableOutbox>;
  onUploadCommitted?(pending: DurableUploadPendingTransfer, attachment: RemoteSerializedAttachment): void;
  isCurrent(): boolean;
  canRun(record: DurableOutboxRecord): boolean;
  observeCreationStatus?(record: DurableOutboxRecord): () => boolean;
  createSessionAndEnqueue?(
    record: DurableOutboxRecord,
    firstMessage: QueuedRemoteMessage,
    updateRecord: (patch: Partial<DurableOutboxRecord>) => Promise<DurableOutboxRecord>,
    sendAtMs?: number,
  ): Promise<
    | { kind: 'unsupported' }
    | { kind: 'paused' }
    | { kind: 'deleted' }
    | { kind: 'archived'; session?: RemoteSession }
    | {
        kind: 'accepted';
        projection?: InputProjection;
        modelRouteApplied?: boolean;
        orcaApplied?: boolean;
      }
  >;
  optimisticSessionForCreation?(record: DurableOutboxRecord): RemoteSession | undefined;
  createMissingSession?(
    record: DurableOutboxRecord,
    updateRecord: (patch: Partial<DurableOutboxRecord>) => Promise<DurableOutboxRecord>,
  ): Promise<boolean>;
  createMissingDialogue?(record: DurableOutboxRecord): Promise<boolean>;
  afterHostSessionReady?(
    record: DurableOutboxRecord,
    updateRecord: (patch: Partial<DurableOutboxRecord>) => Promise<DurableOutboxRecord>,
  ): Promise<void>;
  cancelUncreatedSession?(
    record: DurableOutboxRecord,
    updateRecord: (patch: Partial<DurableOutboxRecord>) => Promise<DurableOutboxRecord>,
  ): Promise<boolean>;
  onDeletedSessionRetired?(record: DurableOutboxRecord): Promise<void> | void;
  classifyCreationFailure?(error: unknown): OutboxCreationFailureKind;
  onHostSessionReady?(record: DurableOutboxRecord, session: { id: string; status: string }): void;
  sessionPolicy?(record: DurableOutboxRecord): Promise<OutboxSessionPolicy>;
  connectionEpoch?(deviceId: string): number;
  projection(record: DurableOutboxRecord, fresh?: boolean): Promise<DeliveryProjection>;
  knownProjection?(record: DurableOutboxRecord): DeliveryProjection | undefined;
  canSkipPreSendProjection?(record: DurableOutboxRecord): boolean;
  staleClearBoundary?(error: unknown): boolean;
  trace?(event: string, fields: Record<string, number | string | boolean>, level?: 'debug' | 'warn'): void;
  confirmMissingCreationSession?(record: DurableOutboxRecord, error: unknown): Promise<boolean>;
  session(record: DurableOutboxRecord): Promise<{ id: string; status: string; orcaRole?: RemoteSession['orcaRole'] } | null>;
  readSessionForPreparation?(record: DurableOutboxRecord): Promise<RemoteSession> | undefined;
  prepare(record: DurableOutboxRecord, session?: RemoteSession): Promise<QueuedRemoteMessage>;
  upload(
    record: DurableOutboxRecord,
    upload: DurableUpload,
    options?: {
      signal?: AbortSignal;
      onPendingTransfer?: (transfer: DurableUploadPendingTransfer | null) => Promise<void> | void;
    },
  ): Promise<RemoteSerializedAttachment>;
  enqueue(record: DurableOutboxRecord, preSend?: () => void, onRequestWritten?: () => void): Promise<InputProjection>;
  validateResource?(record: DurableOutboxRecord, ref: NonNullable<DurableOutboxRecord["resourceRef"]>): Promise<void>;
  onHandedOff?(record: DurableOutboxRecord): void;
  cancel(record: DurableOutboxRecord, unsentGeneration?: string): Promise<boolean>;
  retainedInView?(record: DurableOutboxRecord): boolean;
  history(record: DurableOutboxRecord, fresh?: boolean): Promise<boolean | DurableHistoryAnchor>;
  observedHistory?(record: DurableOutboxRecord): boolean | DurableHistoryAnchor;
  legacyHistory?(record: DurableOutboxRecord): Promise<boolean | DurableHistoryAnchor>;
  cacheHistory?(record: DurableOutboxRecord, anchor?: DurableHistoryAnchor): Promise<boolean>;
  bindProjection(record: DurableOutboxRecord): (projection: InputProjection) => void;
  cleanup(record: DurableOutboxRecord, cancelled: boolean): Promise<void>;
  discardUploads(record: DurableOutboxRecord, attachments: RemoteSerializedAttachment[]): void;
  accepted?(record: DurableOutboxRecord): Promise<void>;
  mediaFailed?(error: unknown): boolean;
  retryable(error: unknown): boolean;
  describe(error: unknown): string;
  isEnqueueRefusal?(error: unknown): boolean;
  confirmationMessage: string;
  clearedMessage: string;
}

type OutboxProjectionStore = Pick<typeof remoteSessionStore,
  "captureInputProjectionAuthorityEpoch" | "captureInputProjectionRemoteEpoch" | "setInputProjectionIfCurrent"
>;

export function bindOutboxProjection(
  store: OutboxProjectionStore,
  sessionId: string,
  deviceId: string,
  connectionEpoch: () => number,
) {
  const epoch = connectionEpoch();
  const authority = store.captureInputProjectionAuthorityEpoch(sessionId);
  const remote = store.captureInputProjectionRemoteEpoch(sessionId);
  return (projection: InputProjection) => {
    if (connectionEpoch() !== epoch) return undefined;
    const applied = store.setInputProjectionIfCurrent(sessionId, projection, authority, {
      expectedRemoteEpoch: remote, source: { deviceId, connectionEpoch: epoch },
    });
    return applied ? epoch : undefined;
  };
}

function hasRemoteCode(error: unknown, code: string): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === code;
}

const FAILURE_TRACE_INTERVAL_MS = 60_000;
const OUTBOX_FAILURE_CODES = [
  'INVOKE_TIMEOUT', 'PEER_RESET', 'LINK_NOT_OPEN', 'NOT_CONNECTED', 'BACKPRESSURE', 'DEVICE_OFFLINE',
  'ACCESS_REVOKED', 'REMOTE_DISABLED', 'CHANNEL_NOT_ALLOWED', 'PAYLOAD_TOO_LARGE', 'RATE_LIMITED',
  'VERSION_MISMATCH', 'PERMISSION_DENIED', 'PRECONDITION_FAILED', 'INVALID_PARAMS', 'INTERNAL', 'IPC_ERROR',
] as const;

function outboxFailureCode(error: unknown): string {
  try {
    const { code, message } = Object(error) as { code?: unknown; message?: unknown };
    const inner = typeof message === 'string'
      ? /^(?:\[IPC_ERROR\]\s*)?\[([A-Z_]+)\]/.exec(message.slice(0, 80))?.[1]
      : undefined;
    const listed = (value: unknown) => OUTBOX_FAILURE_CODES.find(known => known === value);
    const outer = listed(code);
    const known = outer && outer !== 'IPC_ERROR' ? outer : listed(inner) ?? outer;
    return known ? `SYNC_${known}` : 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
}

export function createDurableOutboxDelivery(deps: DurableOutboxDeliveryDeps) {
  let scanning = false;
  let rescan = false;
  let stopped = false;
  const rotation = new Set<string>();
  const attempted = new WeakSet<DurableOutboxRecord>();
  const directRetryUntil = new WeakMap<DurableOutboxRecord, number>();
  const manualRequest = (r: DurableOutboxRecord) => r.historyConfirmation === 'requested'
    || (r.retryAfterConfirmedMiss && r.state === 'queued') || r.cancelRequested;
  const due = new Map<string, number>();
  const attempts = new Map<string, number>();
  const inFlight = new Set<string>();
  const requireProjection = new Set<string>();
  const anchorReads = new Set<string>();
  const blockedReads = new Set<string>();
  const anchorWakes = new Map<string, { timedOut: boolean }>();
  const failureTracedAt = new Map<string, number>();
  const peerWakes = new Map<string, number>();
  const legacyConfirmedLinks = new Map<string, string>();
  const peerLink = (deviceId: string) => `${deps.connectionEpoch?.(deviceId)}:${peerWakes.get(deviceId) ?? 0}`;
  const id = (r: DurableOutboxRecord) =>
    JSON.stringify([r.deviceId, r.item.sessionId, r.item.clientId]);
  const current = (r: DurableOutboxRecord) =>
    !stopped && deps.isCurrent() && deps.store.getSnapshot().includes(r);
  const hasDurableOwnership = (r: DurableOutboxRecord) =>
    r.state === "host-owned" && isDurableOutboxHandedOff(r);
  const hasSendAttempt = (r: DurableOutboxRecord) =>
    r.state === "sending" || r.state === "confirming" || r.state === "host-owned"
    || r.enqueueStarted === true
    || (r.prepared ? !isDurableOutboxUnsent(r) : r.state !== "queued" && !isDurableOutboxUnsent(r));
  const neverSent = (r: DurableOutboxRecord) =>
    r.state === "queued" && isDurableOutboxUnsent(r) && !r.prepared
    && !r.cancelRequested && !r.refreshUploads && !requireProjection.has(id(r));
  const trace: NonNullable<DurableOutboxDeliveryDeps['trace']> = (...args) => {
    try {
      deps.trace?.(...args);
    } catch {
    }
  };
  const traceFailure = (phase: 'history-anchor' | 'cancel', code: string) => {
    const key = `${phase}:${code}`;
    const now = Date.now();
    const elapsed = now - (failureTracedAt.get(key) ?? -Infinity);
    if (elapsed >= 0 && elapsed < FAILURE_TRACE_INTERVAL_MS) return;
    failureTracedAt.set(key, now);
    if (phase === 'cancel') trace('outbox cancel failed', { phase, code }, 'warn');
    else trace('history anchor read failed', { phase, code });
  };
  const traceAnchorFailure = (error: unknown) => traceFailure('history-anchor', outboxFailureCode(error));
  const readHistory = async (
    record: DurableOutboxRecord,
    fresh?: boolean,
  ): Promise<{ kind: 'found'; anchor?: DurableHistoryAnchor } | { kind: 'missing' | 'unknown' }> => {
    try {
      const found = await (fresh ? deps.history(record, true) : deps.history(record));
      if (isDurableHistoryAnchor(found)) return { kind: 'found', anchor: found };
      return { kind: found ? 'found' : 'unknown' };
    } catch (error) {
      if (isExplicitRemoteNotFoundError(error)) {
        return { kind: hasRemoteCode(error, 'NOT_FOUND') ? 'missing' : 'unknown' };
      }
      throw error;
    }
  };
  const readHistoryForSettlement = async (record: DurableOutboxRecord) => {
    try {
      return await readHistory(record);
    } catch (error) {
      if (!deps.legacyHistory || !hasRemoteCode(error, 'CHANNEL_NOT_ALLOWED')) throw error;
      const key = id(record);
      const link = peerLink(record.deviceId);
      if (!current(record) || !deps.canRun(record) || legacyConfirmedLinks.get(key) === link) {
        return { kind: 'unknown' as const };
      }
      const found = await deps.legacyHistory(record).catch(() => false);
      const anchor = isDurableHistoryAnchor(found) ? found : undefined;
      if (found && !anchor) legacyConfirmedLinks.set(key, link);
      return found
        ? { kind: 'found' as const, anchor }
        : { kind: 'unknown' as const };
    }
  };
  async function deliver(initial: DurableOutboxRecord, inspectOnly = false) {
    let record = initial;
    if (!inspectOnly) attempted.add(initial);
    const creationStatusCurrent = !inspectOnly && record.creation ? deps.observeCreationStatus?.(record) : undefined;
    let resending = false;
    let firstSendBlocked = false;
    const retryDeadline = directRetryUntil.get(initial);
    let retryWithDurableDelivery = false;
    let phase = 'preflight';
    let phaseStartedAt = Date.now();
    const beginPhase = (name: string) => {
      phase = name;
      phaseStartedAt = Date.now();
    };
    let uploadingSlot: number | undefined;
    let preparation: Partial<DurableOutboxRecord> | undefined;
    const startedAt = Date.now();
    let markAt = startedAt;
    const stagesMs: Record<string, number> = {};
    const stage = (name: string) => {
      const now = Date.now();
      stagesMs[name] = (stagesMs[name] ?? 0) + now - markAt;
      markAt = now;
    };
    const update = async (patch: Partial<DurableOutboxRecord>) => {
      if (!current(record)) throw new Error("OUTBOX_STALE_WRITE");
      record = await deps.store.update(record, patch);
      attempted.add(record);
    };
    const applyRefinedText = async (): Promise<boolean> => {
      if (!canRefineDurableOutboxText(record)) {
        settleLateVoiceRefinement(record.item.clientId);
        return false;
      }
      const patch = lateVoiceRefinementPatch(record);
      if (!patch) return false;
      await update(record.prepared ? { ...patch, prepared: undefined } : patch);
      settleLateVoiceRefinement(record.item.clientId);
      return true;
    };
    const finish = async (cancelled = false) => {
      if (!current(record)) return;
      if (!isDurableOutboxSettled(record)) {
        await update({ state: 'host-owned', cleanupOutcome: cancelled ? 'cancelled' : 'accepted',
          historyConfirmation: undefined, retryAfterConfirmedMiss: undefined, error: undefined });
      }
      if (!current(record)) return;
      await deps.cleanup(record, record.cleanupOutcome === 'cancelled');
      if (!current(record)) return;
      await deps.store.remove(record);
      due.delete(id(record));
      attempts.delete(id(record));
      requireProjection.delete(id(record));
    };
    const retireDeletedSession = async () => {
      const unsent = isDurableOutboxUnsent(record);
      if (record.cancelRequested || !hasUncreatedHostSession(record) || !unsent || record.sendAtMs !== undefined
        || record.chat || record.resourceRef) return await finish(unsent);
      await update(deletedSessionCreationDraft(record));
      if (current(record)) {
        await Promise.resolve(deps.onDeletedSessionRetired?.(record)).catch(() => undefined);
      }
    };
    const settleRetained = async (projection: DeliveryProjection) => {
      const retained = projection.unsentInputs?.find(({ item }) => item.clientId === record.item.clientId);
      if (!retained || !current(record)) return false;
      const cancelled = record.cancelRequested && await deps.cancel(record, retained.generation);
      await deps.accepted?.(record);
      await finish(cancelled === true);
      return true;
    };
    const finishHistory = async (alreadyCached = false, anchor?: DurableHistoryAnchor) => {
      if (!current(record)) return;
      const nextAnchor = anchor ?? record.historyAnchor;
      if (!record.historyConfirmed) trace("send history confirmed", {
        client: record.item.clientId.slice(-8),
        clickToHistoryMs: Date.now() - record.createdAt,
      });
      if (!alreadyCached && deps.cacheHistory && !await deps.cacheHistory(record, nextAnchor)) {
        if (!current(record)) return;
        if (!record.historyConfirmed || record.cancelRequested || record.state !== 'host-owned'
          || (nextAnchor && !record.historyAnchor)) {
          if (record.state !== 'host-owned') await deps.accepted?.(record);
          if (current(record))
            await update({ state: 'host-owned', historyConfirmed: true, cancelRequested: false,
              ...(nextAnchor ? { historyAnchor: nextAnchor } : {}),
              historyConfirmation: undefined, retryAfterConfirmedMiss: undefined, error: undefined });
        }
        return;
      }
      if (current(record)) await finish();
    };
    const settleAfterTimeout = async (onConfirmed?: () => void) => {
      const observed = deps.observedHistory?.(record);
      if (observed) {
        onConfirmed?.();
        await finishHistory(false, isDurableHistoryAnchor(observed) ? observed : undefined);
        return true;
      }
      if (retryDeadline !== undefined && retryDeadline > Date.now()) return false;
      const epoch = deps.connectionEpoch?.(record.deviceId);
      const history = await readHistoryForSettlement(record).catch((readError: unknown) => {
        if (current(record)) traceAnchorFailure(readError);
        return undefined;
      });
      if (history?.kind === 'found' && current(record) && deps.canRun(record)
        && deps.connectionEpoch?.(record.deviceId) === epoch) {
        onConfirmed?.();
        await finishHistory(false, history.anchor);
        return true;
      }
      return false;
    };
    const recoverHistoryAnchor = async () => {
      const key = id(record);
      const canRead = () => current(record) && deps.canRun(record) && !deps.retainedInView?.(record);
      if (!canRead()) return;
      const observed = deps.observedHistory?.(record);
      if (isDurableHistoryAnchor(observed)) return await finishHistory(false, observed);
      if (observed || isDurableOutboxUnsent(record)) return;
      const wakeState = anchorWakes.get(record.deviceId) ?? { timedOut: false };
      const epoch = deps.connectionEpoch?.(record.deviceId);
      const link = peerLink(record.deviceId);
      if (wakeState.timedOut || anchorReads.has(key) || legacyConfirmedLinks.get(key) === link) return;
      anchorWakes.set(record.deviceId, wakeState);
      anchorReads.add(key);
      const history = await readHistory(record).catch((error: unknown) => {
        if (hasRemoteCode(error, 'INVOKE_TIMEOUT')) wakeState.timedOut = true;
        if (hasRemoteCode(error, 'CHANNEL_NOT_ALLOWED') && legacyConfirmedLinks.has(key)) legacyConfirmedLinks.set(key, link);
        if (current(record)) traceAnchorFailure(error);
        return undefined;
      });
      if (history?.kind !== 'found' || !history.anchor || !canRead()
        || deps.connectionEpoch?.(record.deviceId) !== epoch) return;
      await finishHistory(false, history.anchor);
    };
    const holdForHistoryConfirmation = () => update({
      state: 'failed',
      historyConfirmation: 'unconfirmed',
      retryAfterConfirmedMiss: undefined,
      error: undefined,
      failedUploadSlot: undefined,
    });
    const pushedHistory = () => !record.cancelRequested && hasSendAttempt(record)
      && !deps.retainedInView?.(record) && deps.observedHistory?.(record);
    const confirmHistory = async (fresh?: boolean, tolerateUnknown = false) => {
      const observed = pushedHistory();
      if (observed) {
        await finishHistory(false, isDurableHistoryAnchor(observed) ? observed : undefined);
        return 'handled';
      }
      let history: { kind: 'found'; anchor?: DurableHistoryAnchor } | { kind: 'missing' | 'unknown' };
      const link = peerLink(record.deviceId);
      try {
        history = await readHistory(record, fresh);
      } catch (error) {
        if (!deps.legacyHistory || !hasRemoteCode(error, 'CHANNEL_NOT_ALLOWED')) {
          if (tolerateUnknown) return 'unknown';
          throw error;
        }
        if (!current(record)) return 'handled';
        const found = deps.canRun(record) && await deps.legacyHistory(record).catch(() => false);
        if (!current(record)) return 'handled';
        if (!found) {
          if (tolerateUnknown) return 'unknown';
          await holdForHistoryConfirmation();
          return 'handled';
        }
        history = { kind: 'found', anchor: isDurableHistoryAnchor(found) ? found : undefined };
        if (!history.anchor) legacyConfirmedLinks.set(id(record), link);
      }
      if (!current(record)) return 'handled';
      if (history.kind !== 'found') {
        const late = pushedHistory();
        if (!late) return history.kind;
        await finishHistory(false, isDurableHistoryAnchor(late) ? late : undefined);
      } else await finishHistory(false, history.anchor);
      return 'handled';
    };
    let confirmationEpoch: number | undefined;
    const confirmationIsCurrent = () => current(record) && deps.canRun(record)
      && deps.connectionEpoch?.(record.deviceId) === confirmationEpoch;
    const checkDelivery = async () => {
      confirmationEpoch = deps.connectionEpoch?.(record.deviceId);
      if (await confirmHistory(true) !== 'missing' || !confirmationIsCurrent()) return;
      const apply = deps.bindProjection(record);
      const projection = await deps.projection(record, true);
      if (confirmationIsCurrent() && projection?.sessionId === record.item.sessionId
        && Array.isArray(projection.pendingQueue)) {
        if (projection.unsentInputs?.some(({ item }) => item.clientId === record.item.clientId)) {
          apply(projection);
          await settleRetained(projection);
        } else {
          const late = pushedHistory();
          if (late) await finishHistory(false, isDurableHistoryAnchor(late) ? late : undefined);
          else if (projection.inputDeliveryVersion === 1 && projection.deliveryReceipts?.some(
            receipt => receipt.clientId === record.item.clientId &&
              (receipt.state === 'accepted' || receipt.state === 'pending' || receipt.state === 'removed'),
          )) return projection;
          else if (!projectionContainsInput(projection, record.item.clientId)) return projection;
        }
      }
    };
    try {
      if (inspectOnly) {
        if (!current(record) || !deps.canRun(record)) return;
        const sent = inspectSent(record);
        const unconfirmed = !sent && inspectObservedUnconfirmed(record);
        if (!sent && !unconfirmed) return;
        const observed = deps.observedHistory?.(record);
        if (observed) {
          await finishHistory(false, isDurableHistoryAnchor(observed) ? observed : undefined);
          return;
        }
        if (unconfirmed || blockedReads.has(id(record))) return;
        const epoch = deps.connectionEpoch?.(record.deviceId);
        let failedRetryably = false;
        const history = await readHistoryForSettlement(record).catch((error: unknown) => {
          failedRetryably = deps.retryable(error);
          if (current(record)) traceAnchorFailure(error);
          return undefined;
        });
        if (!failedRetryably && current(record) && deps.connectionEpoch?.(record.deviceId) === epoch) {
          blockedReads.add(id(record));
        }
        if (history?.kind === 'found' && current(record) && deps.canRun(record)
          && deps.connectionEpoch?.(record.deviceId) === epoch) {
          await finishHistory(false, history.anchor);
        } else if (failedRetryably && current(record)) {
          const count = (attempts.get(id(record)) ?? 0) + 1;
          attempts.set(id(record), count);
          due.set(id(record), Date.now() + Math.min(30_000, 1_000 * 2 ** Math.min(count, 5)));
        }
        return;
      }
      due.set(id(record), Date.now() + 5_000);
      if (hasUncreatedHostSession(record) && record.cancelRequested) {
        if (!canDiscardUncreatedSession(record)) {
          if (!deps.cancelUncreatedSession) return;
          if (!deps.canRun(record)) return;
          const reconciled = await deps.cancelUncreatedSession(record, async (patch) => {
            await update(patch);
            return record;
          });
          if (!reconciled || !current(record)) return;
        }
        for (const entry of deps.store.getSnapshot()) {
          if (!current(record)) return;
          if (entry === record || entry.accountId !== record.accountId || entry.deviceId !== record.deviceId
            || entry.item.sessionId !== record.item.sessionId || entry.chat || isDurableOutboxSettled(entry)) continue;
          await deps.store.update(entry, {
            state: 'host-owned', cleanupOutcome: 'cancelled', cancelRequested: true, error: undefined,
          });
        }
        return await finish(true);
      }
      let justCreatedHostSession = false;
      const recreateDialogue = needsHostCreation(record);
      if (
        recreateDialogue
        && deps.createSessionAndEnqueue
        && !record.cancelRequested
        && !record.creation?.worktree?.createStarted
        && !record.creation?.worktree?.createdPath
      ) {
        if (record.refreshUploads && record.uploads.length) {
          const superseded = record.item.attachmentSlots.filter(
            (attachment, slot): attachment is RemoteSerializedAttachment =>
              attachment !== null && record.uploads.some((upload) => upload.slot === slot),
          );
          await update({
            template: record.prepared ?? record.template,
            prepared: undefined,
            refreshUploads: false,
            item: {
              ...record.item,
              attachmentSlots: record.item.attachmentSlots.map((slot, index) =>
                record.uploads.some((u) => u.slot === index) ? null : slot,
              ),
            },
          });
          if (!current(record)) return;
          deps.discardUploads(record, superseded);
        }
        beginPhase('uploads');
        for (const upload of record.uploads) {
          if (record.item.attachmentSlots[upload.slot]) continue;
          uploadingSlot = upload.slot;
          const attachment = await deps.upload(record, upload);
          uploadingSlot = undefined;
          let retained = false;
          try {
            if (!current(record)) return;
            await update({
              item: {
                ...record.item,
                attachmentSlots: record.item.attachmentSlots.map((old, slot) =>
                  slot === upload.slot ? attachment : old,
                ),
                waitingIds: record.item.waitingIds.filter(
                  (localId) => record.item.slotByLocalId[localId] !== upload.slot,
                ),
                failedIds: record.item.failedIds.filter(
                  (localId) => record.item.slotByLocalId[localId] !== upload.slot,
                ),
              },
              failedUploadSlot: undefined,
            });
            retained = true;
          } finally {
            if (!retained) deps.discardUploads(record, [attachment]);
          }
        }
        if (!current(record) || !deps.canRun(record)) return;
        if (record.uploads.length) stage('uploads');
        beginPhase('prepare');
        await applyRefinedText();
        const optimisticSession = deps.optimisticSessionForCreation?.(record);
        let preparedFirst = record.prepared ?? await deps.prepare(record, optimisticSession);
        if (!current(record) || !deps.canRun(record)) return;
        if (!record.prepared && await applyRefinedText()) {
          preparedFirst = await deps.prepare(record, optimisticSession);
          if (!current(record) || !deps.canRun(record)) return;
        }
        const atomicPrepared: QueuedRemoteMessage = {
          ...preparedFirst,
          durableDelivery: true,
          createOpts: {
            ...preparedFirst.createOpts,
            planMode: record.creation!.planModeArm,
          },
        };
        const attemptSendAtMs = record.sendAtMs ?? Date.now();
        const applyAtomicProjection = deps.bindProjection(record);
        stage('prepare');
        beginPhase('createAndEnqueue');
        const outcome = await deps.createSessionAndEnqueue(
          record,
          atomicPrepared,
          async (patch) => {
            await update(patch);
            return record;
          },
          attemptSendAtMs,
        );
        if (!current(record)) return;
        if (outcome.kind === 'paused') {
          return;
        }
        if (outcome.kind === 'deleted') {
          return await retireDeletedSession();
        }
        if (outcome.kind === 'archived') {
          settleLateVoiceRefinement(record.item.clientId);
          await update({
            creation: {
              ...record.creation!,
              needsHostCreation: undefined,
              hostCreated: true,
              failureKind: undefined,
            },
            state: 'failed',
            error: undefined,
          });
          return;
        }
        if (outcome.kind === 'accepted') {
          settleLateVoiceRefinement(record.item.clientId);
          if (outcome.projection) applyAtomicProjection(outcome.projection);
          const atomicProjection = outcome.projection as DeliveryProjection | undefined;
          const atomicReceipt = atomicProjection?.deliveryReceipts?.find(
            (r) => r.clientId === record.item.clientId,
          );
          const atomicClearMismatch = atomicProjection?.clearBoundaryMs !== undefined
            && record.clearBoundaryMs !== undefined
            && record.clearBoundaryMs !== atomicProjection.clearBoundaryMs;
          const atomicInputRemoved = atomicReceipt?.state === 'removed' || atomicClearMismatch;
          const atomicInputConfirmedLive = atomicReceipt?.state === 'accepted'
            || atomicReceipt?.state === 'pending'
            || (Array.isArray(atomicProjection?.pendingQueue)
              && atomicProjection.pendingQueue.some((r) => r.clientId === record.item.clientId));
          await deps.accepted?.(record);
          const pendingPostHostOrca = !outcome.orcaApplied
            && !atomicInputRemoved
            && Boolean(resolveCreationOrcaEnable(record.creation));
          await update({
            prepared: atomicPrepared,
            retrySafe: true,
            enqueueStarted: true,
            sendAtMs: record.sendAtMs ?? attemptSendAtMs,
            state: 'host-owned',
            retryAfterConfirmedMiss: undefined,
            error: undefined,
            creation: {
              ...record.creation!,
              needsHostCreation: undefined,
              hostCreated: true,
              failureKind: undefined,
              ...(outcome.modelRouteApplied && record.creation?.modelRoute
                ? { modelRoute: { ...record.creation.modelRoute, resolved: true, applied: true } }
                : {}),
              ...(outcome.orcaApplied || atomicInputRemoved
                ? { collabApplied: true }
                : {}),
            },
          });
          if (atomicInputRemoved) {
            return await finish();
          }
          if (pendingPostHostOrca && deps.afterHostSessionReady) {
            if (atomicInputConfirmedLive) {
              if (!current(record) || !deps.canRun(record)) return;
              beginPhase('setupSession');
              await deps.afterHostSessionReady(record, async (patch) => {
                await update(patch);
                return record;
              });
              if (!current(record)) return;
              stage('setupSession');
            } else {
              attempts.delete(id(record));
              due.delete(id(record));
              rescan = true;
              return;
            }
          }
          attempts.delete(id(record));
          due.set(id(record), Date.now() + 1_000);
          stage('enqueue');
          trace('send accepted', {
            client: record.item.clientId.slice(-8),
            atomicCreate: true,
            durable: true,
            clickToAcceptedMs: Date.now() - record.createdAt,
            deliverMs: Date.now() - startedAt,
            ...stagesMs,
          });
          return;
        }
        stage('atomicFallback');
      }
      const needsPendingCollabLookup = hasUncreatedHostSession(record)
        && !recreateDialogue
        && !record.suspended
        && !record.cancelRequested
        && !record.creation?.cancelled
        && !record.creation?.editReady
        && record.state === 'queued'
        && isDurableOutboxUnsent(record)
        && Boolean(resolveCreationOrcaEnable(record.creation));
      if (recreateDialogue || isInterruptedCreationDraft(record) || needsPendingCollabLookup) {
        beginPhase('lookupSession');
        let found;
        try {
          found = await deps.session(record);
          if (!recreateDialogue && !found) return;
        } catch (error) {
          const missing = isExplicitRemoteNotFoundError(error)
            ? recreateDialogue || isMissingRemoteSessionRow(error)
            : await deps.confirmMissingCreationSession?.(record, error);
          if (!missing) throw error;
          found = null;
        }
        if (!current(record) || !deps.canRun(record)) return;
        stage('lookupSession');
        beginPhase('createSession');
        if (found === null) {
          if (!recreateDialogue) {
            await update({ suspended: true, state: 'failed', error: undefined, creation: { ...record.creation!, editReady: true } });
            return;
          }
          const created = deps.createMissingSession
            ? await deps.createMissingSession(record, async (patch) => {
                await update(patch);
                return record;
              })
            : await deps.createMissingDialogue?.(record);
          if (!created) {
            cancelSessionStart(record.item.sessionId, record.item.clientId);
            return;
          }
        } else if (found?.id !== record.item.sessionId) {
          return;
        } else if (found.status === 'deleted') {
          return await retireDeletedSession();
        } else {
          deps.onHostSessionReady?.(record, found);
        }
        if (!current(record)) return;
        const archived = found?.status === 'archived';
        await update({
          creation: {
            ...record.creation!,
            needsHostCreation: undefined,
            hostCreated: true,
            hostArchived: archived ? true : undefined,
            failureKind: undefined,
            ...(found?.orcaRole === 'lead' ? { collabApplied: true } : {}),
          },
          error: undefined,
          ...(archived ? { state: 'failed' } : {}),
        });
        if (archived) {
          cancelSessionStart(record.item.sessionId, record.item.clientId);
          return;
        }
        stage('createSession');
        justCreatedHostSession = true;
      }
      if (deps.afterHostSessionReady && (justCreatedHostSession || (!hasDurableOwnership(record) && needsPostHostCreation(record))) && current(record)) {
        if (!deps.canRun(record)) return;
        beginPhase('setupSession');
        await deps.afterHostSessionReady(record, async (patch) => {
          await update(patch);
          return record;
        });
        if (!current(record)) return;
        stage('setupSession');
      }
      if (deps.sessionPolicy && !isDurableOutboxSettled(record)) {
        beginPhase('policy');
        const policy = await deps.sessionPolicy(record);
        if (!current(record)) return;
        if (policy === 'wait' || policy === 'discard') cancelSessionStart(record.item.sessionId, record.item.clientId);
        if (policy === 'wait') {
          if (hasDurableOwnership(record) && needsPostHostCreation(record) && current(record)) {
            let session: { id: string; status: string; orcaRole?: RemoteSession['orcaRole'] } | null = null;
            let missingSession = false;
            try {
              session = await deps.session(record);
            } catch (sessionError) {
              if (isExplicitRemoteNotFoundError(sessionError)) {
                missingSession = isMissingRemoteSessionRow(sessionError);
              }
            }
            if (!current(record)) return;
            if (session?.id === record.item.sessionId && session.status === 'deleted') {
              return await retireDeletedSession();
            }
            if (
              missingSession
              || (session?.id === record.item.sessionId && (
                session.status === 'archived'
                || session.orcaRole === 'lead'
              ))
            ) {
              await update({
                creation: {
                  ...record.creation!,
                  collabApplied: true,
                },
              });
              return;
            }
          }
          if (record.historyConfirmation === 'requested') await holdForHistoryConfirmation();
          return;
        }
        if (policy === 'discard') return await finish(isDurableOutboxUnsent(record));
        stage('policy');
      }
      if (record.draftHandoff) {
        beginPhase('draftHandoff');
        await deps.store.reconcileDrafts(record.item.sessionId);
        const reconciled = deps.store.getSnapshot().find((r) => id(r) === id(record));
        if (!reconciled || !current(reconciled)) return;
        record = reconciled;
      }
      stage('draftHandoff');
      if (record.historyConfirmation === 'unconfirmed' && !deps.retainedInView?.(record)) {
        const observed = deps.observedHistory?.(record);
        if (observed) await finishHistory(false, isDurableHistoryAnchor(observed) ? observed : undefined);
        return;
      }
      if (isDurableOutboxSettled(record)) return await finish();
      if (record.retryAfterConfirmedMiss && record.state === 'sending') return await holdForHistoryConfirmation();
      const requested = record.historyConfirmation === 'requested';
      resending = requested || (record.retryAfterConfirmedMiss === true && record.state === 'queued' && !record.cancelRequested);
      if (historyOnly(record)) {
        if (deps.cacheHistory && await deps.cacheHistory(record)) {
          await finishHistory(true);
          return;
        }
        if (needsAnchor(record)) return await recoverHistoryAnchor();
      }
      if (record.historyConfirmed && !record.retrySafe && !record.cancelRequested && !needsPostHostCreation(record)) {
        if (!record.historyAnchor) {
          const observed = deps.observedHistory?.(record);
          if (isDurableHistoryAnchor(observed)) {
            await finishHistory(false, observed);
          }
        }
        return;
      }
      if (!resending && !isDurableOutboxHandedOff(record) && !hasUncreatedHostSession(record)) {
        const earlyObserved = pushedHistory();
        if (isDurableHistoryAnchor(earlyObserved)) {
          await finishHistory(false, earlyObserved);
          return;
        }
      }
      if (!current(record)) return;
      const clearBoundaryAtSend = record.clearBoundaryMs;
      const firstAttempt = !resending && neverSent(record);
      let knownProjection = firstAttempt ? deps.knownProjection?.(record) : undefined;
      if (clearBoundaryAtSend !== undefined && knownProjection?.clearBoundaryMs !== clearBoundaryAtSend) {
        knownProjection = undefined;
      }
      const optimisticProjection = firstAttempt && !knownProjection && clearBoundaryAtSend !== undefined
        && !requireProjection.has(id(record)) && !record.cancelRequested
        && deps.canSkipPreSendProjection?.(record) === true;
      const applyFetchedProjection = knownProjection || optimisticProjection ? undefined : deps.bindProjection(record);
      beginPhase('projection');
      const sessionRead = firstAttempt && !knownProjection && !optimisticProjection && record.uploads.length === 0 && !record.resourceRef
        ? deps.readSessionForPreparation?.(record)
        : undefined;
      void sessionRead?.catch(() => undefined);
      let projection: DeliveryProjection;
      if (requested) {
        const confirmed = await checkDelivery();
        if (!confirmed || record.cancelRequested) {
          if (current(record) && record.historyConfirmation === 'requested') await holdForHistoryConfirmation();
          return;
        }
        projection = confirmed;
        retryWithDurableDelivery = confirmed.inputDeliveryVersion === 1;
      } else if (resending) {
        confirmationEpoch = deps.connectionEpoch?.(record.deviceId);
        const fresh = record.retrySafe ? await deps.projection(record, true) : undefined;
        if (record.retrySafe && !confirmationIsCurrent()) return;
        retryWithDurableDelivery = fresh?.sessionId === record.item.sessionId
          && Array.isArray(fresh.pendingQueue) && fresh.inputDeliveryVersion === 1;
        if (retryWithDurableDelivery && await confirmHistory(true, true) === 'handled') return;
        const confirmed = retryWithDurableDelivery && confirmationIsCurrent() ? fresh
          : retryWithDurableDelivery ? undefined : await checkDelivery();
        if (!confirmed) {
          if (current(record) && record.retryAfterConfirmedMiss && record.state === 'queued') {
            await holdForHistoryConfirmation();
          }
          return;
        }
        projection = confirmed;
      } else if (knownProjection) projection = knownProjection;
      else if (optimisticProjection) {
        projection = {
          sessionId: record.item.sessionId,
          pendingQueue: [],
          steeringQueueClientIds: [],
          queuePaused: false,
          queueExpanded: false,
          queueInteractionLocks: [],
          queueEditLocks: [],
          queueAbortPending: false,
          error: null,
          errorRetryText: null,
          credentialSwitchWait: null,
          inputDeliveryVersion: 1,
          clearBoundaryMs: clearBoundaryAtSend,
        };
      } else try {
        projection = await deps.projection(record);
      } catch (error) {
        if (!current(record)) return;
        if (isExplicitRemoteNotFoundError(error)) {
          let session: { id: string; status: string } | null = null;
          let missingSession = false;
          try {
            session = await deps.session(record);
          } catch (sessionError) {
            if (isExplicitRemoteNotFoundError(sessionError)) {
              missingSession = isMissingRemoteSessionRow(sessionError);
            } else {
              throw sessionError;
            }
          }
          if (!current(record)) return;
          if (session?.id === record.item.sessionId && session.status === "deleted") {
            return await retireDeletedSession();
          }
          if (missingSession && hasDurableOwnership(record) && needsPostHostCreation(record)) {
            await update({
              creation: {
                ...record.creation!,
                collabApplied: true,
              },
            });
            return;
          }
        }
        if (deps.retryable(error) && (inspectSent(record) || cancellingSent(record))) {
          if (await settleAfterTimeout()) return;
        }
        throw error;
      }
      if (!current(record)) return;
      if (retryDeadline !== undefined && retryDeadline > Date.now() && projection.inputDeliveryVersion === 1
        && projection.sessionId === record.item.sessionId && !projectionContainsInput(projection, record.item.clientId)) {
        const confirmed = await checkDelivery();
        if (!confirmed || confirmed.inputDeliveryVersion !== 1) {
          if (current(record) && record.state === 'confirming') await holdForHistoryConfirmation();
          return;
        }
        projection = confirmed;
        resending = true;
        retryWithDurableDelivery = true;
      }
      applyFetchedProjection?.(projection);
      stage('projection');
      if (projection.unsentInputs?.length && await settleRetained(projection)) return;
      if (record.historyConfirmation === 'unconfirmed') return;
      const receipt = projection.deliveryReceipts?.find(
        (r) => r.clientId === record.item.clientId,
      );
      const state =
        receipt?.state ??
        (projection.pendingQueue.some(
          (r) => r.clientId === record.item.clientId,
        )
          ? "pending"
          : "unknown");
      const durableOwnership =
        hasDurableOwnership(record) ||
        (projection.inputDeliveryVersion === 1 &&
          (receipt?.state === "pending" || receipt?.state === "accepted"));
      if (record.cancelRequested) {
        if (isDurableOutboxUnsent(record) && state === "unknown")
          return await finish(true);
        if ((state === 'accepted' || state === 'unknown') && cancellingSent(record)) {
          const observed = deps.observedHistory?.(record);
          if (isDurableHistoryAnchor(observed)) return await finishHistory(false, observed);
          if (observed) {
            if (record.historyAnchor || !deps.cacheHistory) return await finishHistory();
            if (await deps.cacheHistory(record)) return await finishHistory(true);
            if (!current(record) || !deps.canRun(record)) return;
            const history = await readHistoryForSettlement(record).catch((error: unknown) => {
              if (current(record)) traceAnchorFailure(error);
              return undefined;
            });
            return await finishHistory(false, history?.kind === 'found' ? history.anchor : undefined);
          }
        }
        if (projection.inputDeliveryVersion === 1) {
          let cancelled: boolean;
          try {
            cancelled = await deps.cancel(record);
          } catch (error) {
            if (!current(record)) return;
            const code = outboxFailureCode(error);
            if ((state === 'accepted' || state === 'unknown' || state === 'removed') && cancellingSent(record)
              && (deps.retryable(error) || code === 'SYNC_PERMISSION_DENIED')
              && deps.canRun(record)) {
              const report = () => traceFailure('cancel', code);
              if (state === 'removed') {
                report();
                return await finish();
              }
              if (await settleAfterTimeout(report)) return;
            }
            throw error;
          }
          if (!current(record)) return;
          if (cancelled) await finish(true);
          else {
            await deps.accepted?.(record);
            await update({
              state: "host-owned",
              retrySafe: true,
              cancelRequested: false,
              error: undefined,
            });
          }
        } else if (state === 'removed') {
          await finish();
        } else if (state === "pending") {
          await update({ state: "failed", error: deps.confirmationMessage });
        } else {
          let history: Awaited<ReturnType<typeof readHistory>>;
          try {
            history = await readHistory(record);
          } catch (error) {
            if (!deps.legacyHistory || !hasRemoteCode(error, 'CHANNEL_NOT_ALLOWED') || !deps.canRun(record)) throw error;
            const found = await deps.legacyHistory(record).catch(() => false);
            if (!current(record)) return;
            history = found
              ? { kind: 'found', anchor: isDurableHistoryAnchor(found) ? found : undefined }
              : { kind: 'unknown' };
          }
          if (history.kind === 'found') {
            await finishHistory(false, history.anchor);
          } else if (current(record)) {
            await update({ state: "failed", error: deps.confirmationMessage });
          }
        }
        return;
      }
      if (state === "removed") return await finish();
      if (
        projection.clearBoundaryMs !== undefined &&
        record.clearBoundaryMs !== projection.clearBoundaryMs &&
        (record.clearBoundaryMs !== undefined || (resending && typeof projection.clearBoundaryMs === 'number'))
      ) {
        if (durableOwnership)
          return await finish();
        await update({ state: "failed", historyConfirmation: undefined, error: deps.clearedMessage });
        return;
      }
      if (durableOwnership) {
        if (record.state !== "host-owned") await deps.accepted?.(record);
        if (!current(record)) return;
        if (!hasDurableOwnership(record) || record.error)
          await update({ state: "host-owned", retrySafe: true, historyConfirmation: undefined, retryAfterConfirmedMiss: undefined, error: undefined });
        if (deps.afterHostSessionReady && needsPostHostCreation(record) && current(record)) {
          if (!deps.canRun(record)) return;
          let currentSession: { id: string; status: string; orcaRole?: RemoteSession['orcaRole'] } | null = null;
          let missingSession = false;
          try {
            currentSession = await deps.session(record);
          } catch (error) {
            if (isExplicitRemoteNotFoundError(error)) {
              missingSession = isMissingRemoteSessionRow(error);
            } else {
              throw error;
            }
          }
          if (!current(record)) return;
          if (
            missingSession
            || (currentSession?.id === record.item.sessionId && (
              currentSession.status === 'deleted'
              || currentSession.status === 'archived'
              || currentSession.orcaRole === 'lead'
            ))
          ) {
            await update({
              creation: {
                ...record.creation!,
                collabApplied: true,
              },
            });
            if (!current(record)) return;
          } else if (!currentSession || currentSession.id !== record.item.sessionId || currentSession.status !== 'active') {
            return;
          } else {
            beginPhase('setupSession');
            await deps.afterHostSessionReady(record, async (patch) => {
              await update(patch);
              return record;
            });
            if (!current(record)) return;
            stage('setupSession');
          }
        }
        if (resending || (record.historyConfirmed && record.historyAnchor && receipt?.state === "accepted")) {
          due.set(id(record), Date.now() + 5_000);
          return;
        }
        if (current(record) && deps.canRun(record)) {
          const observed = !deps.retainedInView?.(record) ? deps.observedHistory?.(record) : false;
          if (isDurableHistoryAnchor(observed)) {
            await finishHistory(false, observed);
            return;
          }
          const history = projection.inputDeliveryVersion === 1
            ? await readHistoryForSettlement(record)
            : await readHistory(record);
          if (history.kind === 'found') {
            await finishHistory(false, history.anchor);
            return;
          }
          if (
            history.kind === 'missing'
            && projection.inputDeliveryVersion === 1
            && Array.isArray(projection.deliveryReceipts)
            && state === 'unknown'
            && !projectionContainsInput(projection, record.item.clientId)
          ) {
            await finish();
            return;
          }
        }
        due.set(id(record), Date.now() + 5_000);
        return;
      }
      const needsHistory = (record.prepared
        ? !isDurableOutboxUnsent(record)
        : hasSendAttempt(record))
        || state === "pending" || state === "accepted";
      if (!resending && needsHistory && await confirmHistory() === 'handled') return;
      if (!current(record) || (record.state === "failed" && !resending)) return;
      if (state === "pending") {
        if (record.state !== "confirming") await update({ state: "confirming", error: undefined });
        return;
      }
      if (state === "accepted" || record.state === "host-owned") return await holdForHistoryConfirmation();
      if (
        !resending && !record.refreshUploads && (record.prepared
          ? (record.state === "sending" || record.state === "confirming")
            && !(record.retrySafe && projection.inputDeliveryVersion === 1)
          : hasSendAttempt(record))
      ) {
        return await holdForHistoryConfirmation();
      }
      if (record.refreshUploads && record.uploads.length) {
        const superseded = record.item.attachmentSlots.filter((attachment, slot): attachment is RemoteSerializedAttachment =>
          attachment !== null && record.uploads.some((upload) => upload.slot === slot));
        await update({
          template: record.prepared ?? record.template,
          prepared: undefined,
          refreshUploads: false,
          item: {
            ...record.item,
            attachmentSlots: record.item.attachmentSlots.map((slot, index) =>
              record.uploads.some((u) => u.slot === index) ? null : slot,
            ),
          },
        });
        if (!current(record)) return;
        deps.discardUploads(record, superseded);
      }
      if (record.prepared && record.enqueueStarted === false && !resending) {
        await applyRefinedText();
        if (!current(record)) return;
      }
      if (!record.prepared) {
        beginPhase('uploads');
        const pendingUploads = record.uploads.filter((upload) => !record.item.attachmentSlots[upload.slot]);
        if (pendingUploads.length > 0) {
          const MAX_CONCURRENT_OUTBOX_UPLOADS = 3;
          let nextIndex = 0;
          let firstFailure: unknown = null;
          let firstFailedSlot: number | undefined;
          let updatingRecord = false;
          let writeChain: Promise<void> = Promise.resolve();
          const enqueueWrite = (op: () => Promise<void>): Promise<void> => {
            const next = writeChain.then(op, op);
            writeChain = next.catch(() => undefined);
            return next;
          };
          const uploadAbort = new AbortController();
          const isUploadStillAlive = () => !stopped && deps.isCurrent() && (updatingRecord || current(record));
          const worker = async (): Promise<void> => {
            while (true) {
              if (firstFailure !== null || !isUploadStillAlive()) return;
              const index = nextIndex++;
              if (index >= pendingUploads.length) return;
              const upload = pendingUploads[index]!;
              const onPendingTransfer = async (transfer: DurableUploadPendingTransfer | null) => {
                await enqueueWrite(async () => {
                  if (!current(record)) throw new Error('OUTBOX_OWNER_CHANGED');
                  updatingRecord = true;
                  try {
                    await update({
                      uploads: record.uploads.map((entry) =>
                        entry.slot === upload.slot
                          ? { ...entry, ...(transfer ? { pendingTransfer: transfer } : { pendingTransfer: undefined }) }
                          : entry,
                      ),
                    });
                  } finally {
                    updatingRecord = false;
                  }
                });
              };
              let attachment: RemoteSerializedAttachment;
              try {
                attachment = await deps.upload(record, upload, {
                  signal: uploadAbort.signal,
                  onPendingTransfer,
                });
              } catch (error) {
                if (firstFailure === null) {
                  firstFailure = error;
                  firstFailedSlot = upload.slot;
                }
                return;
              }
              await enqueueWrite(async () => {
                const pending = record.uploads.find(entry => entry.slot === upload.slot)?.pendingTransfer;
                let retained = false;
                try {
                  if (!current(record)) return;
                  updatingRecord = true;
                  await persistDurableUploadResult(record, upload.slot, attachment, patch => update({
                    ...patch,
                    ...(firstFailedSlot === undefined ? { failedUploadSlot: undefined } : {}),
                  }), deps.onUploadCommitted);
                  retained = true;
                } catch (error) {
                  if (firstFailure === null) {
                    firstFailure = error;
                    firstFailedSlot = upload.slot;
                  }
                } finally {
                  updatingRecord = false;
                  if (!retained && !matchesPendingOssUpload(pending, attachment)) deps.discardUploads(record, [attachment]);
                }
              });
            }
          };
          const workerCount = Math.min(MAX_CONCURRENT_OUTBOX_UPLOADS, pendingUploads.length);
          await Promise.all(Array.from({ length: workerCount }, () => worker()));
          await writeChain;
          if (!current(record)) return;
          if (firstFailure !== null) {
            uploadingSlot = firstFailedSlot;
            throw firstFailure;
          }
          stage('uploads');
        }
        beginPhase('session');
        const session = sessionRead ? await sessionRead : undefined;
        if (!current(record)) return;
        beginPhase('prepare');
        await applyRefinedText();
        let prepared = await deps.prepare(record, session);
        if (!current(record)) return;
        if (await applyRefinedText()) {
          prepared = await deps.prepare(record, session);
          if (!current(record)) return;
        }
        preparation = {
          prepared: {
            ...prepared,
            ...(record.creation ? {
              createOpts: { ...prepared.createOpts, planMode: record.creation.planModeArm },
            } : {}),
            ...(projection.inputDeliveryVersion === 1
              ? { durableDelivery: true }
              : {}),
          },
          retrySafe: !optimisticProjection && projection.inputDeliveryVersion === 1,
          enqueueStarted: record.enqueueStarted ?? (record.sendAtMs === undefined ? false : undefined),
          clearBoundaryMs: projection.clearBoundaryMs !== undefined
            ? projection.clearBoundaryMs : record.clearBoundaryMs,
          sendAtMs: record.sendAtMs ?? Date.now(),
        };
        if (record.resourceRef) {
          await update(preparation);
          preparation = undefined;
        }
        stage('prepare');
      }
      beginPhase('validate');
      if (record.resourceRef) await deps.validateResource?.(record, record.resourceRef);
      if (!current(record)) return;
      if (!deps.canRun(record)) {
        if (preparation) await update(preparation);
        if (requested) await holdForHistoryConfirmation();
        return;
      }
      let requestWritten = false;
      const assertResendCurrent = () => {
        const prepared = preparation?.prepared ?? record.prepared;
        if (!confirmationIsCurrent() || prepared?.clientId !== record.item.clientId
          || (!requestWritten && ((retryDeadline !== undefined && retryDeadline <= Date.now())
            || pushedHistory() || deps.retainedInView?.(record)))) {
          throw new Error('OUTBOX_STALE_WRITE');
        }
      };
      if (resending) assertResendCurrent();
      beginPhase('enqueue');
      const hadNeverEnqueued = isDurableOutboxUnsent(record);
      const preparedForDelivery = preparation?.prepared ?? record.prepared;
      await update({ ...preparation, state: "sending", enqueueStarted: true, error: undefined,
        ...(resending ? { historyConfirmation: undefined, retryAfterConfirmedMiss: true } : {}),
        ...(retryWithDurableDelivery ? {
          prepared: preparedForDelivery && { ...preparedForDelivery, durableDelivery: true },
        } : resending ? { retrySafe: false } : {}) });
      preparation = undefined;
      const applyEnqueueProjection = deps.bindProjection(record);
      let result: InputProjection;
      let blockedByStatus = false;
      const preSend = () => {
        if (creationStatusCurrent && !creationStatusCurrent()) {
          blockedByStatus = true;
          throw new Error('OUTBOX_CREATION_STATUS_CHANGED');
        }
        if (resending) assertResendCurrent();
      };
      try {
        preSend();
        result = creationStatusCurrent || resending
          ? await deps.enqueue(record, preSend, () => { requestWritten = true; })
          : await deps.enqueue(record);
      } catch (error) {
        firstSendBlocked = hadNeverEnqueued && !record.creation?.atomicEnqueueStarted && !resending && !requestWritten
          && error instanceof DeviceLinkError && error.code === 'NOT_CONNECTED' && error.inFlight === false;
        if (blockedByStatus && current(record)) {
          if (requestWritten || !hadNeverEnqueued) return await holdForHistoryConfirmation();
          await update({ state: 'failed', enqueueStarted: false, error: undefined });
          return;
        }
        if ((knownProjection || optimisticProjection) && current(record) && deps.staleClearBoundary?.(error)) {
          requireProjection.add(id(record));
          await update({
            state: "queued",
            prepared: undefined,
            retrySafe: undefined,
            clearBoundaryMs: clearBoundaryAtSend,
            enqueueStarted: false,
            error: undefined,
          });
          due.delete(id(record));
          rescan = true;
          trace("send known boundary rejected", { client: record.item.clientId.slice(-8) });
          return;
        }
        if (current(record) && deps.isEnqueueRefusal?.(error)) {
          if (!hadNeverEnqueued && !resending) return await holdForHistoryConfirmation();
          due.delete(id(record));
          await update({
            state: "failed", error: deps.describe(error), retryAfterConfirmedMiss: undefined,
            enqueueStarted: !hadNeverEnqueued,
          });
          return;
        }
        throw error;
      }
      if (!current(record)) return;
      applyEnqueueProjection(result);
      const resultDelivery = result as DeliveryProjection & { accepted?: boolean };
      const resultConfirmsDurable = resultDelivery.inputDeliveryVersion === 1 || resultDelivery.accepted === true;
      const durableEnqueue = resultConfirmsDurable
        || (!optimisticProjection && record.prepared?.durableDelivery === true && projection.inputDeliveryVersion === 1);
      if (durableEnqueue) await deps.accepted?.(record);
      await update(durableEnqueue
        ? {
            state: "host-owned",
            retryAfterConfirmedMiss: undefined,
            retrySafe: resending || resultConfirmsDurable ? true : record.retrySafe,
            error: undefined,
          }
        : { state: "confirming", retryAfterConfirmedMiss: undefined, error: undefined });
      attempts.delete(id(record));
      due.set(id(record), Date.now() + 1_000);
      stage('enqueue');
      trace("send accepted", {
        client: record.item.clientId.slice(-8),
        knownProjection: knownProjection !== undefined,
        parallelSessionRead: sessionRead !== undefined,
        durable: durableEnqueue,
        clickToAcceptedMs: Date.now() - record.createdAt,
        deliverMs: Date.now() - startedAt,
        ...stagesMs,
      });
    } catch (error) {
      if (!current(record)) return;
      cancelSessionStartAfterError(record.item.sessionId, record.item.clientId, error);
      if (resending || (record.state === "confirming" && !record.cancelRequested
        && !record.retrySafe && hasSendAttempt(record) && !deps.retryable(error))) {
        await holdForHistoryConfirmation().catch(() => undefined);
        return;
      }
      const count = (attempts.get(id(record)) ?? 0) + 1;
      attempts.set(id(record), count);
      trace('send attempt failed', {
        client: record.item.clientId.slice(-8),
        attempt: count,
        phase,
        phaseMs: Date.now() - phaseStartedAt,
        clickToAttemptMs: startedAt - record.createdAt,
        elapsedMs: Date.now() - startedAt,
        ...stagesMs,
      });
      const isRetryable = deps.retryable(error);
      const cancellingCreation = hasUncreatedHostSession(record) && record.cancelRequested === true;
      const nextState = isDurableOutboxSettled(record) || hasDurableOwnership(record)
        ? record.state
        : cancellingCreation && !isRetryable
          ? 'failed'
          : record.state === "sending"
          ? firstSendBlocked ? "queued" : "confirming"
          : isRetryable
            ? record.state
            : "failed";
      if (nextState === "failed" && (cancellingCreation || isDurableOutboxUnsent(record))) {
        due.delete(id(record));
        attempts.delete(id(record));
      } else if (!isRetryable || due.has(id(record))) {
        due.set(
          id(record),
          Date.now() + Math.min(30_000, 1_000 * 2 ** Math.min(count, 5)),
        );
      }
      const nextCreation = nextState === "failed" && record.creation && !record.creation.hostCreated
        ? {
            ...record.creation,
            failureKind: deps.classifyCreationFailure?.(error) ?? 'other',
          }
        : undefined;
      await update({
        ...preparation,
        ...(nextCreation ? { creation: nextCreation } : {}),
        state: nextState,
        ...(firstSendBlocked ? { enqueueStarted: false } : {}),
        error: deps.describe(error),
        failedUploadSlot: !isRetryable ? uploadingSlot : undefined,
        ...(!isDurableOutboxSettled(record) && deps.mediaFailed?.(error) && record.uploads.length
          ? { refreshUploads: true }
          : {}),
      }).catch(() => undefined);
      if (isRetryable && record.state === 'confirming' && !record.retrySafe
        && record.prepared?.durableDelivery && !record.refreshUploads && !record.cancelRequested) {
        if (retryDeadline !== undefined) directRetryUntil.set(record, retryDeadline);
        else if (phase === 'enqueue') directRetryUntil.set(record, Date.now() + 5 * 60_000);
      }
      if (isRetryable) return 'retryable' as const;
    } finally {
      if (isDurableOutboxHandedOff(record)) deps.onHandedOff?.(record);
    }
  }
  const MAX_IN_FLIGHT = 2;
  const historyOnly = (record: DurableOutboxRecord) => hasDurableOwnership(record)
    && !record.cancelRequested && !isDurableOutboxSettled(record) && !needsPostHostCreation(record);
  const needsAnchor = (record: DurableOutboxRecord) => historyOnly(record)
    && record.historyConfirmed === true && !record.retrySafe && !record.historyAnchor;
  const inspectSent = (record: DurableOutboxRecord) => (record.state === 'sending'
      || record.state === 'confirming' || record.state === 'host-owned'
      || (record.state === 'queued' && record.enqueueStarted === true))
    && !isDurableOutboxHandedOff(record) && !record.chat && !record.cancelRequested
    && !record.suspended && !record.historyConfirmation
    && !hasUncreatedHostSession(record)
    && !deps.retainedInView?.(record);
  const inspectObservedUnconfirmed = (record: DurableOutboxRecord) =>
    record.historyConfirmation === 'unconfirmed'
    && !isDurableOutboxHandedOff(record) && !record.chat && !record.cancelRequested
    && !record.suspended && !hasUncreatedHostSession(record)
    && !deps.retainedInView?.(record) && Boolean(deps.observedHistory?.(record));
  const cancellingSent = (record: DurableOutboxRecord) => record.cancelRequested === true
    && !isDurableOutboxUnsent(record) && !record.suspended && !record.historyConfirmation
    && !hasUncreatedHostSession(record)
    && !deps.retainedInView?.(record);
  let historyInFlight = false;
  async function run(): Promise<void> {
    if (stopped || !deps.isCurrent()) return;
    if (scanning || inFlight.size >= MAX_IN_FLIGHT) {
      rescan = true;
      return;
    }
    scanning = true;
    rescan = false;
    const work: DurableOutboxRecord[] = [];
    const inspectKeys = new Set<string>();
    try {
      await deps.store.ready();
      if (stopped || !deps.isCurrent()) return;
      const candidates = new Map<string, DurableOutboxRecord>();
      const liveKeys = new Set<string>();
      const sessions = new Set<string>();
      for (const record of deps.store.getSnapshot()) {
        const key = id(record);
        liveKeys.add(key);
        rotation.add(key);
        if (!isDurableOutboxHandedOff(record)) {
          const session = JSON.stringify([record.deviceId, record.item.sessionId]);
          if (sessions.has(session)) {
            if (!record.cancelRequested) {
              const observed = Boolean(deps.observedHistory?.(record));
              const canInspect = inspectObservedUnconfirmed(record)
                || (inspectSent(record) && (observed || (!blockedReads.has(key) && (due.get(key) ?? 0) <= Date.now())));
              if (!canInspect || inFlight.has(key) || !deps.canRun(record)) continue;
              inspectKeys.add(key);
              candidates.set(key, record);
              continue;
            }
          } else {
            sessions.add(session);
          }
        }
        if (inFlight.has(key) || !deps.canRun(record)) continue;
        if (record.state === 'failed' && (record.cancelRequested ? hasUncreatedHostSession(record)
          : record.retryAfterConfirmedMiss
            || (isDurableOutboxUnsent(record) && record.historyConfirmation !== 'requested'))) continue;
        if ((due.get(key) ?? 0) > Date.now() && (!manualRequest(record) || attempted.has(record))) continue;
        candidates.set(key, record);
      }
      for (const entries of [attempts, due, requireProjection, rotation, anchorReads, blockedReads, legacyConfirmedLinks]) {
        for (const key of entries.keys()) {
          if (!liveKeys.has(key) && !inFlight.has(key)) entries.delete(key);
        }
      }
      const capacity = MAX_IN_FLIGHT - inFlight.size;
      const readOnly = (record: DurableOutboxRecord) => historyOnly(record) || inspectKeys.has(id(record));
      let waitingSends = [...candidates.values()].filter(record => !readOnly(record)).length;
      for (const key of rotation) {
        if (work.length === capacity) break;
        const candidate = candidates.get(key);
        if (!candidate) continue;
        if (!readOnly(candidate)) waitingSends--;
        else if ((needsAnchor(candidate) || inspectKeys.has(key)) && waitingSends >= capacity - work.length) continue;
        if (readOnly(candidate)) {
          if (historyInFlight) continue;
          historyInFlight = true;
        }
        work.push(candidate);
      }
      if (work.length < candidates.size) rescan = true;
      for (const record of work) {
        const key = id(record);
        rotation.delete(key);
        rotation.add(key);
        inFlight.add(key);
      }
    } finally {
      scanning = false;
    }
    await Promise.all(
      work.map(async (record) => {
        const key = id(record);
        const inspect = inspectKeys.has(key);
        let retryable = false;
        try {
          if (inspect) {
            await deliver(record, true);
          } else retryable = await deliver(record) === 'retryable';
        } finally {
          inFlight.delete(key);
          if (historyOnly(record) || inspect) historyInFlight = false;
          if (!stopped && (rescan || (retryable && !due.has(key)))) {
            rescan = false;
            void run().catch(() => undefined);
          }
        }
      }),
    );
  }
  return {
    stop() {
      stopped = true;
    },
    wake(deviceId?: string, sessionId?: string) {
      if (!deviceId) {
        due.clear();
        anchorReads.clear();
        blockedReads.clear();
        anchorWakes.clear();
        return;
      }
      if (sessionId) {
        const prefix = `[${JSON.stringify(deviceId)},${JSON.stringify(sessionId)},`;
        for (const entries of [due, anchorReads, blockedReads]) {
          for (const key of entries.keys()) {
            if (key.startsWith(prefix)) entries.delete(key);
          }
        }
        return;
      }
      anchorWakes.delete(deviceId);
      peerWakes.set(deviceId, (peerWakes.get(deviceId) ?? 0) + 1);
      const prefix = `[${JSON.stringify(deviceId)},`;
      for (const entries of [due, anchorReads, blockedReads]) {
        for (const key of entries.keys()) {
          if (key.startsWith(prefix)) entries.delete(key);
        }
      }
    },
    run,
  };
}
