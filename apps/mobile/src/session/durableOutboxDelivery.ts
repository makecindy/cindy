import { projectionContainsInput, type InputDeliveryProjection } from "@cindy/device-link";
import { deletedSessionCreationDraft } from "./cancelledCreationDraft";
import { resolveCreationOrcaEnable } from "./orcaEnableOptions";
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
  trace?(event: string, fields: Record<string, number | string | boolean>): void;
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

export function createDurableOutboxDelivery(deps: DurableOutboxDeliveryDeps) {
  let scanning = false;
  let rescan = false;
  let stopped = false;
  const rotation = new Set<string>();
  const attempted = new WeakSet<DurableOutboxRecord>();
  const manualRequest = (r: DurableOutboxRecord) => r.historyConfirmation === 'requested'
    || (r.retryAfterConfirmedMiss && r.state === 'queued') || r.cancelRequested;
  const due = new Map<string, number>();
  const attempts = new Map<string, number>();
  const inFlight = new Set<string>();
  const requireProjection = new Set<string>();
  const id = (r: DurableOutboxRecord) =>
    JSON.stringify([r.deviceId, r.item.sessionId, r.item.clientId]);
  const current = (r: DurableOutboxRecord) =>
    !stopped && deps.isCurrent() && deps.store.getSnapshot().includes(r);
  const hasDurableOwnership = (r: DurableOutboxRecord) =>
    r.state === "host-owned" && isDurableOutboxHandedOff(r);
  const neverSent = (r: DurableOutboxRecord) =>
    r.state === "queued" && isDurableOutboxUnsent(r) && !r.prepared
    && !r.cancelRequested && !r.refreshUploads && !requireProjection.has(id(r));
  const trace = (event: string, fields: Record<string, number | string | boolean>) => {
    try {
      deps.trace?.(event, fields);
    } catch {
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
    attempted.add(initial);
    const creationStatusCurrent = record.creation ? deps.observeCreationStatus?.(record) : undefined;
    let resending = false;
    let retryWithDurableDelivery = false;
    let phase = 'preflight';
    let phaseStartedAt = Date.now();
    const beginPhase = (name: string) => {
      phase = name;
      phaseStartedAt = Date.now();
    };
    let uploadingSlot: number | undefined;
    let preparation: Partial<DurableOutboxRecord> | undefined;
    due.set(id(record), Date.now() + 5_000);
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
    const pushedHistory = () => !record.cancelRequested && !isDurableOutboxUnsent(record)
      && !deps.retainedInView?.(record) && deps.observedHistory?.(record);
    const confirmHistory = async (fresh?: boolean, tolerateUnknown = false) => {
      const observed = pushedHistory();
      if (observed) {
        await finishHistory(false, isDurableHistoryAnchor(observed) ? observed : undefined);
        return 'handled';
      }
      let history: { kind: 'found'; anchor?: DurableHistoryAnchor } | { kind: 'missing' | 'unknown' };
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
        const optimisticSession = deps.optimisticSessionForCreation?.(record);
        const preparedFirst = record.prepared ?? await deps.prepare(record, optimisticSession);
        if (!current(record) || !deps.canRun(record)) return;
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
              ...(outcome.orcaApplied || atomicInputRemoved ? { collabApplied: true } : {}),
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
            ...(found?.orcaRole === 'lead' ? { collabApplied: true } : {}),
          },
          error: undefined,
          ...(archived ? { state: 'failed' } : {}),
        });
        if (archived) return;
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
        if (policy === 'wait') {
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
      if (record.historyConfirmation === 'requested') {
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
      if (hasDurableOwnership(record) && !record.cancelRequested && !needsPostHostCreation(record) && deps.cacheHistory
        && await deps.cacheHistory(record)) {
        await finishHistory(true);
        return;
      }
      if (record.historyConfirmed && !record.retrySafe && !record.cancelRequested && !needsPostHostCreation(record)) return;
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
      if (resending) {
        confirmationEpoch = deps.connectionEpoch?.(record.deviceId);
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
        if (!hasDurableOwnership(record) || record.error)
          await update({ state: "host-owned", retrySafe: true, retryAfterConfirmedMiss: undefined, error: undefined });
        resending = false;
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
        deps.discardUploads(record, superseded);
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
        const prepared = await deps.prepare(record, session);
        if (!current(record)) return;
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
        return;
      }
      const assertResendCurrent = () => {
        const prepared = preparation?.prepared ?? record.prepared;
        if (!confirmationIsCurrent() || prepared?.clientId !== record.item.clientId) {
          throw new Error('OUTBOX_STALE_WRITE');
        }
      };
      if (resending) assertResendCurrent();
      beginPhase('enqueue');
      const hadNeverEnqueued = isDurableOutboxUnsent(record);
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
          ? "confirming"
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
        error: deps.describe(error),
        failedUploadSlot: !isRetryable ? uploadingSlot : undefined,
        ...(!isDurableOutboxSettled(record) && deps.mediaFailed?.(error) && record.uploads.length
          ? { refreshUploads: true }
          : {}),
      }).catch(() => undefined);
      if (isRetryable) return 'retryable' as const;
    } finally {
      if (isDurableOutboxHandedOff(record)) deps.onHandedOff?.(record);
    }
  }
  const MAX_IN_FLIGHT = 2;
  const historyOnly = (record: DurableOutboxRecord) => hasDurableOwnership(record)
    && !record.cancelRequested && !isDurableOutboxSettled(record) && !needsPostHostCreation(record);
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
          if (sessions.has(session)) continue;
          sessions.add(session);
        }
        if (inFlight.has(key) || !deps.canRun(record)) continue;
        if (record.state === 'failed' && (record.cancelRequested ? hasUncreatedHostSession(record)
          : record.retryAfterConfirmedMiss || isDurableOutboxUnsent(record))) continue;
        if ((due.get(key) ?? 0) > Date.now() && (!manualRequest(record) || attempted.has(record))) continue;
        candidates.set(key, record);
      }
      for (const entries of [attempts, due, requireProjection, rotation]) {
        for (const key of entries.keys()) {
          if (!liveKeys.has(key) && !inFlight.has(key)) entries.delete(key);
        }
      }
      const capacity = MAX_IN_FLIGHT - inFlight.size;
      for (const key of rotation) {
        if (work.length === capacity) break;
        const candidate = candidates.get(key);
        if (!candidate) continue;
        if (historyOnly(candidate)) {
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
        let retryable = false;
        try {
          retryable = await deliver(record) === 'retryable';
        } finally {
          inFlight.delete(key);
          if (historyOnly(record)) historyInFlight = false;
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
