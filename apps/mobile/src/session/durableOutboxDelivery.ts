import { projectionContainsInput, type InputDeliveryProjection } from "@cindy/device-link";
import { deletedSessionCreationDraft } from "./cancelledCreationDraft";
import { isExplicitRemoteNotFoundError, isMissingRemoteSessionRow } from "./newSessionWorktree";
import type { remoteSessionStore } from "./remoteSessionStore";
import {
  canDiscardUncreatedSession,
  createDurableOutbox,
  hasUncreatedHostSession,
  isDurableHistoryAnchor,
  isDurableOutboxHandedOff,
  isDurableOutboxSettled,
  isDurableOutboxUnsent,
  isInterruptedCreationDraft,
  needsHostCreation,
  needsPostHostCreation,
  type DurableHistoryAnchor,
  type DurableOutboxRecord,
  type DurableUpload,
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
  isCurrent(): boolean;
  canRun(record: DurableOutboxRecord): boolean;
  observeCreationStatus?(record: DurableOutboxRecord): () => boolean;
  createMissingSession?(
    record: DurableOutboxRecord,
    updateRecord: (patch: Partial<DurableOutboxRecord>) => Promise<DurableOutboxRecord>,
  ): Promise<boolean>;
  /** @deprecated Alias kept for existing callers/tests; prefer createMissingSession. */
  createMissingDialogue?(record: DurableOutboxRecord): Promise<boolean>;
  afterHostSessionReady?(
    record: DurableOutboxRecord,
    updateRecord: (patch: Partial<DurableOutboxRecord>) => Promise<DurableOutboxRecord>,
  ): Promise<void>;
  /** Reconcile cancellation of an uncreated session whose host create or worktree create may have started. */
  cancelUncreatedSession?(
    record: DurableOutboxRecord,
    updateRecord: (patch: Partial<DurableOutboxRecord>) => Promise<DurableOutboxRecord>,
  ): Promise<boolean>;
  /** Release local recovery ledgers after an uncreated session retires to an edit draft on host deletion. */
  onDeletedSessionRetired?(record: DurableOutboxRecord): Promise<void> | void;
  classifyCreationFailure?(error: unknown): OutboxCreationFailureKind;
  onHostSessionReady?(record: DurableOutboxRecord, session: { id: string; status: string }): void;
  sessionPolicy?(record: DurableOutboxRecord): Promise<OutboxSessionPolicy>;
  connectionEpoch?(deviceId: string): number;
  projection(record: DurableOutboxRecord, fresh?: boolean): Promise<DeliveryProjection>;
  /**
   * A never-sent record may skip the pre-enqueue projection RPC when this host
   * is already known to support durable delivery and the task's clear boundary
   * is known. Return undefined to use the projection RPC.
   */
  knownProjection?(record: DurableOutboxRecord): DeliveryProjection | undefined;
  /** Host rejected a clear-boundary precondition that came from `knownProjection`. */
  staleClearBoundary?(error: unknown): boolean;
  /** Phone-local timing diagnostics only; never receives message content. */
  trace?(event: string, fields: Record<string, number | string | boolean>): void;
  session(record: DurableOutboxRecord): Promise<{ id: string; status: string } | null>;
  readSessionForPreparation?(record: DurableOutboxRecord): Promise<RemoteSession> | undefined;
  prepare(record: DurableOutboxRecord, session?: RemoteSession): Promise<QueuedRemoteMessage>;
  upload(
    record: DurableOutboxRecord,
    upload: DurableUpload,
  ): Promise<RemoteSerializedAttachment>;
  enqueue(record: DurableOutboxRecord, preSend?: () => void, onRequestWritten?: () => void): Promise<InputProjection>;
  /** Recheck resource ownership before recording that an external write has started. */
  validateResource?(record: DurableOutboxRecord, ref: NonNullable<DurableOutboxRecord["resourceRef"]>): Promise<void>;
  onHandedOff?(record: DurableOutboxRecord): void;
  cancel(record: DurableOutboxRecord, unsentGeneration?: string): Promise<boolean>;
  /** A live view can trigger a read for a locally unconfirmed input. */
  retainedInView?(record: DurableOutboxRecord): boolean;
  history(record: DurableOutboxRecord, fresh?: boolean): Promise<boolean | DurableHistoryAnchor>;
  /** Positive, in-memory user row for this task and original client ID. Never treats absence as a miss. */
  observedHistory?(record: DurableOutboxRecord): boolean | DurableHistoryAnchor;
  /** One compatible page read after an explicit denial of the exact-ID read. */
  legacyHistory?(record: DurableOutboxRecord): Promise<boolean | DurableHistoryAnchor>;
  /** A remote row alone cannot release the local bubble before offline history owns it. */
  cacheHistory?(record: DurableOutboxRecord, anchor?: DurableHistoryAnchor): Promise<boolean>;
  bindProjection(record: DurableOutboxRecord): (projection: InputProjection) => void;
  cleanup(record: DurableOutboxRecord, cancelled: boolean): Promise<void>;
  discardUploads(record: DurableOutboxRecord, attachments: RemoteSerializedAttachment[]): void;
  accepted?(record: DurableOutboxRecord): Promise<void>;
  mediaFailed?(error: unknown): boolean;
  retryable(error: unknown): boolean;
  describe(error: unknown): string;
  /** This rejection is known to precede acceptance of the enqueue RPC. */
  isEnqueueRefusal?(error: unknown): boolean;
  confirmationMessage: string;
  clearedMessage: string;
}

type OutboxProjectionStore = Pick<typeof remoteSessionStore,
  "captureInputProjectionAuthorityEpoch" | "captureInputProjectionRemoteEpoch" | "setInputProjectionIfCurrent"
>;

/** Return the source connection epoch only when the reply is still authoritative. */
export function bindOutboxProjection(
  store: OutboxProjectionStore,
  sessionId: string,
  connectionEpoch: () => number,
) {
  const epoch = connectionEpoch();
  const authority = store.captureInputProjectionAuthorityEpoch(sessionId);
  const remote = store.captureInputProjectionRemoteEpoch(sessionId);
  return (projection: InputProjection) => {
    if (connectionEpoch() !== epoch) return undefined;
    return store.setInputProjectionIfCurrent(sessionId, projection, authority, remote) ? epoch : undefined;
  };
}

function hasRemoteCode(error: unknown, code: string): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === code;
}

/** One owner for writes; pages only add records or request retry/cancellation. */
export function createDurableOutboxDelivery(deps: DurableOutboxDeliveryDeps) {
  let scanning = false;
  let rescan = false;
  let stopped = false;
  let cursor = 0;
  const due = new Map<string, number>();
  const attempts = new Map<string, number>();
  /** Records currently inside `deliver`; a later run never starts the same record twice. */
  const inFlight = new Set<string>();
  /** A stale known boundary was rejected once; this record must ask the host instead. */
  const requireProjection = new Set<string>();
  const id = (r: DurableOutboxRecord) =>
    JSON.stringify([r.deviceId, r.item.sessionId, r.item.clientId]);
  const current = (r: DurableOutboxRecord) =>
    !stopped && deps.isCurrent() && deps.store.getSnapshot().includes(r);
  const hasDurableOwnership = (r: DurableOutboxRecord) =>
    r.state === "host-owned" && isDurableOutboxHandedOff(r);
  /** Nothing has been sent or prepared, so no host receipt can matter yet. */
  const neverSent = (r: DurableOutboxRecord) =>
    r.state === "queued" && isDurableOutboxUnsent(r) && !r.prepared
    && !r.cancelRequested && !r.refreshUploads && !requireProjection.has(id(r));
  const trace = (event: string, fields: Record<string, number | string | boolean>) => {
    try {
      deps.trace?.(event, fields);
    } catch {
      /* diagnostics never affect delivery */
    }
  };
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
  async function deliver(initial: DurableOutboxRecord) {
    let record = initial;
    const creationStatusCurrent = record.creation ? deps.observeCreationStatus?.(record) : undefined;
    let resending = false;
    let retryWithDurableDelivery = false;
    // The upload in progress when an attempt throws is the image that did not get through.
    let uploadingSlot: number | undefined;
    let preparation: Partial<DurableOutboxRecord> | undefined;
    due.set(id(record), Date.now() + 5_000);
    const startedAt = Date.now();
    let markAt = startedAt;
    const stagesMs: Record<string, number> = {};
    const stage = (name: string) => {
      const now = Date.now();
      stagesMs[name] = now - markAt;
      markAt = now;
    };
    const update = async (patch: Partial<DurableOutboxRecord>) => {
      if (!current(record)) throw new Error("OUTBOX_STALE_WRITE");
      record = await deps.store.update(record, patch);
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
      // The host has the original body and attachments. Leave a single failed
      // row in the timeline and release the phone's outbox slot.
      const cancelled = record.cancelRequested && await deps.cancel(record, retained.generation);
      await deps.accepted?.(record);
      await finish(cancelled === true);
      return true;
    };
    const finishHistory = async (alreadyCached = false, anchor?: DurableHistoryAnchor) => {
      if (!current(record)) return;
      const nextAnchor = anchor ?? record.historyAnchor;
      trace("send history confirmed", {
        client: record.item.clientId.slice(-8),
        clickToHistoryMs: Date.now() - record.createdAt,
      });
      if (!alreadyCached && deps.cacheHistory && !await deps.cacheHistory(record, nextAnchor)) {
        // Even a legacy host has durably accepted this row. Retaining its local
        // bubble must not block later sends or make the old message retryable.
        if (current(record) && (!record.historyConfirmed || (nextAnchor && !record.historyAnchor)))
          await update({ state: 'host-owned', historyConfirmed: true,
            ...(nextAnchor ? { historyAnchor: nextAnchor } : {}),
            historyConfirmation: undefined, retryAfterConfirmedMiss: undefined, error: undefined });
        return;
      }
      if (current(record)) await finish();
    };
    const holdForHistoryConfirmation = () => update({
      state: 'failed',
      historyConfirmation: 'unconfirmed',
      retryAfterConfirmedMiss: undefined,
      error: undefined,
      failedUploadSlot: undefined,
    });
    const confirmHistory = async (fresh?: boolean, tolerateUnknown = false) => {
      let history: { kind: 'found'; anchor?: DurableHistoryAnchor } | { kind: 'missing' | 'unknown' };
      try {
        history = await readHistory(record, fresh);
      } catch (error) {
        // The explicit wire code says this peer lacks the exact read. A timeout,
        // refusal for another reason, or error text alone cannot select a new read.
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
      }
      if (!current(record)) return 'handled';
      if (history.kind !== 'found') return history.kind;
      await finishHistory(false, history.anchor);
      return 'handled';
    };
    let confirmationEpoch: number | undefined;
    const confirmationIsCurrent = () => current(record) && deps.canRun(record)
      && deps.connectionEpoch?.(record.deviceId) === confirmationEpoch;
    const confirmMissing = async () => {
      confirmationEpoch = deps.connectionEpoch?.(record.deviceId);
      if (await confirmHistory(true) !== 'missing' || !confirmationIsCurrent()) return;
      const apply = deps.bindProjection(record);
      const projection = await deps.projection(record, true);
      if (confirmationIsCurrent() && projection?.sessionId === record.item.sessionId
        && Array.isArray(projection.pendingQueue)) {
        if (projection.unsentInputs?.some(({ item }) => item.clientId === record.item.clientId)) {
          apply(projection);
          await settleRetained(projection);
        } else if (!projectionContainsInput(projection, record.item.clientId)) return projection;
      }
    };
    try {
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
      if (recreateDialogue || isInterruptedCreationDraft(record)) {
        // Only a submitted, unclaimed first send can create a missing host task.
        // Probe first: a previous create may have committed before the process died.
        let found;
        try {
          found = await deps.session(record);
          // Only the row-specific IPC error proves absence for editor recovery.
          if (!recreateDialogue && !found) return;
        } catch (error) {
          if (!isExplicitRemoteNotFoundError(error)) throw error;
          // Other NOT_FOUND replies may hide a resource or an unavailable handler.
          if (!recreateDialogue && !isMissingRemoteSessionRow(error)) throw error;
          found = null;
        }
        if (!current(record) || !deps.canRun(record)) return;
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
          if (!created) return;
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
            failureKind: undefined,
          },
          error: undefined,
          ...(archived ? { state: 'failed' } : {}),
        });
        // Preserve the unsent input for explicit retry in its archived task.
        if (archived) return;
        justCreatedHostSession = true;
      }
      if (deps.afterHostSessionReady && (justCreatedHostSession || needsPostHostCreation(record)) && current(record)) {
        if (!deps.canRun(record)) return;
        await deps.afterHostSessionReady(record, async (patch) => {
          await update(patch);
          return record;
        });
        if (!current(record)) return;
      }
      if (deps.sessionPolicy && !isDurableOutboxSettled(record)) {
        const policy = await deps.sessionPolicy(record);
        if (!current(record)) return;
        if (policy === 'wait') {
          if (record.historyConfirmation === 'requested') await holdForHistoryConfirmation();
          return;
        }
        if (policy === 'discard') return await finish(isDurableOutboxUnsent(record));
        stage('policy');
      }
      if (record.draftHandoff) {
        await deps.store.reconcileDrafts(record.item.sessionId);
        const reconciled = deps.store.getSnapshot().find((r) => id(r) === id(record));
        if (!reconciled || !current(reconciled)) return;
        record = reconciled;
      }
      stage('draftHandoff');
      if (record.historyConfirmation === 'unconfirmed' && !deps.retainedInView?.(record)) {
        // An uncertain write must never be replayed by the background runner.
        // A later history push may nevertheless prove that the original ID was
        // accepted. Persist the history view when possible; otherwise mark
        // host ownership so a lagging local disk view cannot block FIFO.
        const observed = deps.observedHistory?.(record);
        if (observed) await finishHistory(false, isDurableHistoryAnchor(observed) ? observed : undefined);
        return;
      }
      // Persisted completion never re-enters delivery, even after missing files or lost host history.
      if (isDurableOutboxSettled(record)) return await finish();
      if (record.retryAfterConfirmedMiss && record.state === 'sending') return await holdForHistoryConfirmation();
      if (record.historyConfirmation === 'requested') {
        // A recheck stays read-only, including when both reads permit a later retry.
        try {
          if (await confirmMissing()) {
            await update({ state: 'failed', historyConfirmation: undefined, retryAfterConfirmedMiss: true, error: undefined });
          }
        } finally {
          if (current(record) && record.historyConfirmation === 'requested') {
            await holdForHistoryConfirmation();
          }
        }
        return;
      }
      resending = record.retryAfterConfirmedMiss === true && record.state === 'queued' && !record.cancelRequested;
      // Reentry may restore history without restoring the raw message window.
      // Its persisted user row is already sufficient proof for a host-owned
      // send; do not keep its pending bubble behind projection/history RPCs.
      if (hasDurableOwnership(record) && !record.cancelRequested && deps.cacheHistory
        && await deps.cacheHistory(record)) {
        await finishHistory(true);
        return;
      }
      // When the view has not caught up, keep the already-confirmed local bubble.
      // A legacy peer still cannot answer exact reads or delivery receipts, so stop here.
      // Durable v1 peers continue below so pre-fix aged-out records recover their
      // historyAnchor and rows deleted/rewound/cleared on the host still retire.
      if (record.historyConfirmed && !record.retrySafe && !record.cancelRequested) return;
      if (!current(record)) return;
      // A first attempt has no receipt to reconcile. When the host's durable
      // delivery support and the task's clear boundary are already known, the
      // enqueue itself is the only round trip; the host still enforces the
      // boundary and a stale one is retried once through the projection below.
      const clearBoundaryAtSend = record.clearBoundaryMs;
      const firstAttempt = !resending && neverSent(record);
      let knownProjection = firstAttempt ? deps.knownProjection?.(record) : undefined;
      // A cached boundary can be behind the session metadata seen at send time.
      if (clearBoundaryAtSend !== undefined && knownProjection?.clearBoundaryMs !== clearBoundaryAtSend) {
        knownProjection = undefined;
      }
      const applyFetchedProjection = knownProjection ? undefined : deps.bindProjection(record);
      // A fresh input with no staged files or resource binding will need both
      // reads. Overlap them, then apply the projection and check ownership
      // before using the session row. Recovery and uploads keep their order.
      const sessionRead = firstAttempt && !knownProjection && record.uploads.length === 0 && !record.resourceRef
        ? deps.readSessionForPreparation?.(record)
        : undefined;
      // The projection may end the attempt before preparation consumes the read.
      void sessionRead?.catch(() => undefined);
      let projection: DeliveryProjection;
      if (resending) {
        // Verify again on the current connection, including after app restart
        // or peer replacement between the user's two taps.
        confirmationEpoch = deps.connectionEpoch?.(record.deviceId);
        // A v1 host reconciles known and persisted IDs atomically with enqueue.
        // An older Desktop may report its exact history miss as IPC_ERROR.
        const fresh = record.retrySafe ? await deps.projection(record, true) : undefined;
        if (record.retrySafe && !confirmationIsCurrent()) return;
        retryWithDurableDelivery = fresh?.sessionId === record.item.sessionId
          && Array.isArray(fresh.pendingQueue) && fresh.inputDeliveryVersion === 1;
        if (retryWithDurableDelivery && await confirmHistory(true, true) === 'handled') return;
        const confirmed = retryWithDurableDelivery && confirmationIsCurrent() ? fresh
          : retryWithDurableDelivery ? undefined : await confirmMissing();
        if (!confirmed) {
          if (current(record) && record.retryAfterConfirmedMiss && record.state === 'queued') {
            await holdForHistoryConfirmation();
          }
          return;
        }
        projection = confirmed;
      } else if (knownProjection) projection = knownProjection;
      else try {
        projection = await deps.projection(record);
      } catch (error) {
        if (!current(record)) return;
        if (isExplicitRemoteNotFoundError(error)) {
          // NOT_FOUND also covers hidden tasks and tasks not created yet. Only a
          // positive tombstone for this exact task authorizes terminal cleanup.
          const session = await deps.session(record);
          if (!current(record)) return;
          if (session?.id === record.item.sessionId && session.status === "deleted") {
            // Local preparation is not a send. Older prepared rows remain
            // uncertain; only an explicit pre-enqueue record proves ownership.
            return await retireDeletedSession();
          }
        }
        throw error;
      }
      if (!current(record)) return;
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
      // A legacy queue projection or enqueue response only proves in-memory acceptance.
      const durableOwnership =
        hasDurableOwnership(record) ||
        (projection.inputDeliveryVersion === 1 &&
          (receipt?.state === "pending" || receipt?.state === "accepted"));
      if (record.cancelRequested) {
        if (isDurableOutboxUnsent(record) && state === "unknown")
          return await finish(true);
        if (projection.inputDeliveryVersion === 1) {
          const cancelled = await deps.cancel(record);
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
          // Legacy hosts cannot seal a not-yet-arrived enqueue. Keep uncertain cancellation visible.
          await update({ state: "failed", error: deps.confirmationMessage });
        } else {
          const history = await readHistory(record);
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
        await update({ state: "failed", error: deps.clearedMessage });
        return;
      }
      if (durableOwnership) {
        if (record.state !== "host-owned") await deps.accepted?.(record);
        if (!current(record)) return;
        // The receipt may release the last background connection. Save host
        // ownership now and read history when the bridge can run again.
        if (!hasDurableOwnership(record) || record.error)
          await update({ state: "host-owned", retrySafe: true, retryAfterConfirmedMiss: undefined, error: undefined });
        resending = false;
        if (record.historyConfirmed && record.historyAnchor && receipt?.state === "accepted") {
          due.set(id(record), Date.now() + 5_000);
          return;
        }
        if (current(record) && deps.canRun(record)) {
          const history = await readHistory(record);
          if (history.kind === 'found') {
            await finishHistory(false, history.anchor);
            return;
          }
        }
        due.set(id(record), Date.now() + 5_000);
        return;
      }
      // Even old hosts may already have persisted a user row after the enqueue receipt was lost.
      const needsHistory = (record.prepared && !isDurableOutboxUnsent(record))
        || state === "pending" || state === "accepted";
      if (!resending && needsHistory && await confirmHistory() === 'handled') return;
      if (!current(record) || record.state === "failed") return;
      if (state === "pending") {
        if (record.state !== "confirming") await update({ state: "confirming", error: undefined });
        return;
      }
      if (state === "accepted" || record.state === "host-owned") return await holdForHistoryConfirmation();
      if (
        record.prepared &&
        (record.state === "sending" || record.state === "confirming") &&
        !record.refreshUploads &&
        !(record.retrySafe && projection.inputDeliveryVersion === 1)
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
        // Commit the replacement boundary first: a failed ledger write still owns the old references.
        deps.discardUploads(record, superseded);
      }
      if (!record.prepared) {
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
            // Until the ledger owns it, this attempt owns the remote object, including late completion.
            if (!retained) deps.discardUploads(record, [attachment]);
          }
        }
        const session = sessionRead ? await sessionRead : undefined;
        if (!current(record)) return;
        const prepared = await deps.prepare(record, session);
        if (!current(record)) return;
        preparation = {
          prepared: {
            ...prepared,
            // Snapshot Plan on this input, never arm the session during preparation.
            ...(record.creation ? {
              createOpts: { ...prepared.createOpts, planMode: record.creation.planModeArm },
            } : {}),
            ...(projection.inputDeliveryVersion === 1
              ? { durableDelivery: true }
              : {}),
          },
          retrySafe: projection.inputDeliveryVersion === 1,
          enqueueStarted: record.enqueueStarted ?? (record.sendAtMs === undefined ? false : undefined),
          clearBoundaryMs: projection.clearBoundaryMs !== undefined
            ? projection.clearBoundaryMs : record.clearBoundaryMs,
          sendAtMs: record.sendAtMs ?? Date.now(),
        };
        // A resource check can fail independently; keep its prepared input cancellable.
        if (record.resourceRef) {
          await update(preparation);
          preparation = undefined;
        }
        stage('prepare');
      }
      if (record.resourceRef) await deps.validateResource?.(record, record.resourceRef);
      if (!current(record)) return;
      if (!deps.canRun(record)) {
        if (preparation) await update(preparation);
        return;
      }
      const assertResendCurrent = () => {
        const prepared = preparation?.prepared ?? record.prepared;
        if (!confirmationIsCurrent() || prepared?.clientId !== record.item.clientId) {
          throw new Error('OUTBOX_STALE_WRITE');
        }
      };
      if (resending) assertResendCurrent();
      const hadNeverEnqueued = isDurableOutboxUnsent(record);
      // This write precedes every external enqueue. Crash recovery therefore knows it must reconcile.
      const preparedForDelivery = preparation?.prepared ?? record.prepared;
      await update({ ...preparation, state: "sending", enqueueStarted: true, error: undefined,
        ...(retryWithDurableDelivery ? {
          prepared: preparedForDelivery && { ...preparedForDelivery, durableDelivery: true },
        } : resending ? { retrySafe: false } : {}) });
      preparation = undefined;
      const applyEnqueueProjection = deps.bindProjection(record);
      let result: InputProjection;
      let blockedByStatus = false;
      let requestWritten = false;
      const preSend = () => {
        if (creationStatusCurrent && !creationStatusCurrent()) {
          blockedByStatus = true;
          throw new Error('OUTBOX_CREATION_STATUS_CHANGED');
        }
        if (resending) assertResendCurrent();
      };
      try {
        preSend();
        if (creationStatusCurrent) {
          result = await deps.enqueue(record, preSend, () => { requestWritten = true; });
        } else {
          result = await (resending ? deps.enqueue(record, preSend) : deps.enqueue(record));
        }
      } catch (error) {
        if (blockedByStatus && current(record)) {
          // This attempt never left the phone. Leave its input available for an explicit retry.
          if (requestWritten || !hadNeverEnqueued) return await holdForHistoryConfirmation();
          await update({ state: 'failed', enqueueStarted: false, error: undefined });
          return;
        }
        // The host refused the known boundary before accepting anything. Undo
        // only that local preparation and ask the host once, like the first send
        // would have; a second refusal follows the ordinary cleared-task path.
        if (knownProjection && current(record) && deps.staleClearBoundary?.(error)) {
          requireProjection.add(id(record));
          await update({
            state: "queued",
            prepared: undefined,
            retrySafe: undefined,
            // Keep the original fence; only the cached preparation is stale.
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
          // A fresh refusal only describes its own attempt. If an earlier
          // attempt may have landed, retain the original confirmation.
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
      const durableEnqueue = record.prepared?.durableDelivery === true &&
        projection.inputDeliveryVersion === 1;
      if (durableEnqueue) await deps.accepted?.(record);
      await update(durableEnqueue
        ? { state: "host-owned", retryAfterConfirmedMiss: undefined, retrySafe: resending ? true : record.retrySafe }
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
      if (resending || (record.state === "confirming" && !record.cancelRequested
        && !record.retrySafe && !isDurableOutboxUnsent(record) && !deps.retryable(error))) {
        await holdForHistoryConfirmation().catch(() => undefined);
        return;
      }
      const count = (attempts.get(id(record)) ?? 0) + 1;
      attempts.set(id(record), count);
      trace('send attempt failed', {
        client: record.item.clientId.slice(-8),
        attempt: count,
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
          ? "confirming"
          : isRetryable
            ? record.state
            : "failed";
      if (nextState === "failed" && (cancellingCreation || isDurableOutboxUnsent(record))) {
        due.delete(id(record));
        attempts.delete(id(record));
      } else {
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
      // If the pre-enqueue write failed, its preparation is still explicitly unsent.
      await update({
        ...preparation,
        ...(nextCreation ? { creation: nextCreation } : {}),
        state: nextState,
        error: deps.describe(error),
        failedUploadSlot: !isRetryable ? uploadingSlot : undefined,
        ...(!isDurableOutboxSettled(record) && deps.mediaFailed?.(error) && record.uploads.length
          ? { refreshUploads: true }
          : {}),
      }).catch(() => undefined);
    } finally {
      if (isDurableOutboxHandedOff(record)) deps.onHandedOff?.(record);
    }
  }
  // Bound aggregate replay as well as concurrency; reconnecting many tasks must not
  // recreate a relay backpressure burst.
  const MAX_IN_FLIGHT = 2;
  async function run(): Promise<void> {
    if (stopped || !deps.isCurrent()) return;
    // A request that arrives while another run is choosing work, or while every
    // delivery slot is busy, is remembered and replayed as soon as a slot frees.
    // A new message therefore never waits for the periodic tick behind an
    // unrelated reconciliation.
    if (scanning || inFlight.size >= MAX_IN_FLIGHT) {
      rescan = true;
      return;
    }
    scanning = true;
    rescan = false;
    const work: DurableOutboxRecord[] = [];
    try {
      await deps.store.ready();
      if (stopped || !deps.isCurrent()) return;
      const groups = new Map<string, DurableOutboxRecord[]>();
      for (const record of deps.store.getSnapshot()) {
        const key = JSON.stringify([record.deviceId, record.item.sessionId]);
        const group = groups.get(key) ?? [];
        group.push(record);
        groups.set(key, group);
      }
      // Session FIFO, while one unavailable computer never blocks a different task.
      // A head already being delivered still holds its session's place in line.
      const candidates = [...groups.values()]
        .flatMap((group) => {
          const head = group.find((r) => !isDurableOutboxHandedOff(r));
          return [
            ...(head ? [head] : []),
            ...group.filter(isDurableOutboxHandedOff),
          ];
        })
        .filter((r) => !inFlight.has(id(r)) && deps.canRun(r)
          && !(r.state === 'failed' && r.cancelRequested && hasUncreatedHostSession(r))
          && !(r.state === 'failed' && !r.cancelRequested && (r.retryAfterConfirmedMiss || isDurableOutboxUnsent(r)))
          && (r.historyConfirmation === 'requested' || (r.retryAfterConfirmedMiss && r.state === 'queued')
            || (due.get(id(r)) ?? 0) <= Date.now()));
      // Round robin prevents one failed head starving peers.
      const capacity = Math.min(MAX_IN_FLIGHT - inFlight.size, candidates.length);
      for (let n = 0; n < capacity; n++) {
        work.push(candidates[(cursor + n) % candidates.length]!);
      }
      cursor = candidates.length
        ? (cursor + work.length) % candidates.length
        : 0;
      for (const record of work) inFlight.add(id(record));
    } finally {
      scanning = false;
    }
    // Each delivery frees its own slot as soon as it settles, so a message added
    // while a slow peer is still replying can use that slot immediately.
    await Promise.all(
      work.map((record) =>
        deliver(record).finally(() => {
          inFlight.delete(id(record));
          if (rescan && !stopped) {
            rescan = false;
            void run().catch(() => undefined);
          }
        }),
      ),
    );
  }
  return {
    stop() {
      stopped = true;
    },
    wake(deviceId?: string) {
      if (!deviceId) {
        due.clear();
        return;
      }
      const prefix = `[${JSON.stringify(deviceId)},`;
      for (const key of due.keys()) {
        if (key.startsWith(prefix)) due.delete(key);
      }
    },
    run,
  };
}
