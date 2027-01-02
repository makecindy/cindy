import { subscribePeerDeliveryRecovery } from '@/device-link/peerDeliveryRecovery';
import { createOutboxWatchdog } from './outboxWatchdog';
import { createArrivingSessionStops } from './arrivingSessionStops';
import { captureRemoteInputStop } from './remoteInputStop';
import { sessionStopRequests } from './sessionStopRequest';
import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';
import { readChatReplyQuote } from '@cindy/maker-shared/chat-reply-quote';
import { useChatOutboxDelivery } from '@/chat/useChatOutboxDelivery';
import { useEffect, useRef, useSyncExternalStore } from "react";
import { Alert, Platform } from "react-native";
import { requireOptionalNativeModule } from "expo-modules-core";
import { getEffectiveAppState, subscribeAppForegroundState } from "@/platform/appForegroundState";
import { useAuth } from "@/auth/AuthContext";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from "@/auth/authOwnerGeneration";
import { useDeviceLink, type DeviceLinkInvokeOptions } from "@/device-link/DeviceLinkContext";
import { localNetworkStore } from "@/device-link/localNetworkStatus";
import { revokedDevicesStore } from "@/device-link/revokedDevicesStore";
import { createMobileMakerTransport } from "@/device-link/mobileMakerTransport";
import {
  classifyOutboxCreationFailure,
  describeOutboxEnqueueRefusal,
  formatRemoteError,
  isAutoRecoveringRemoteError,
} from "@/device-link/remoteStatus";
import { unresponsiveDevicesStore } from "@/device-link/unresponsiveDevicesStore";
import { i18n } from "@/i18n";
import {
  bindOutboxProjection,
  createDurableOutboxDelivery,
  type DeliveryProjection,
} from "./durableOutboxDelivery";
import {
  mobileDurableOutbox,
  getCurrentMobileOutboxRecords,
  isDurableOutboxCreationHeld,
  discardOutboxUploads,
  cleanupOutboxResources,
} from "./mobileDurableOutbox";
import {
  initializeComposerAttachmentStage,
  initializeOutboxFiles,
} from "./durableOutboxFiles";
import { uploadRetainedAttachment } from "./newSessionAttachmentUploads";
import { resolveNewSessionSkillDraft, sessionFromCreateResult } from "./newSession";
import { createMobileOutboxCreationHandlers } from "./mobileOutboxCreation";
import { buildQueuedMessageForEngine, EMPTY_INPUT_PROJECTION } from "./inputProjection";
import { mobileDebugLog } from "@/debug/mobileDebugLog";
import { outboxItemAttachments } from "./sessionOutbox";
import {
  dismissRecoveredPrecreatedSession,
  getNewSessionCreationTask,
  restoreNewSessionDurableEdit,
  subscribeNewSessionCreationTasks,
} from "./newSessionCreation";
import {
  canDeliverNewSessionInBackground,
  endNewSessionBackgroundDelivery,
} from "./newSessionBackgroundDelivery";
import {
  MobileSessionReferenceError,
  prepareMobileQueuedSessionReferences,
} from "./sessionReferences";
import {
  remoteSessionStore,
  sessionMetaWriteGuard,
  sessionPendingWrites,
  whenSessionControlsWritten,
} from "./remoteSessionStore";
import { unarchiveSessionAfterSend, type SessionPatchInvoke } from "./unarchiveAfterSend";
import { cacheOutboxHistory, observedOutboxHistory, readHistoryAnchor } from "./outboxHistoryCache";
import { readLegacyOutboxHistory } from "./outboxHistoryConfirmation";
import { validateOutboxResourceBinding } from './outboxResourceBinding';
import { findRemoteHistoryView, subscribeRemoteHistoryViewReadSuccess } from "./remoteHistoryViews";
import { endOutboxBackgroundSend, hasOutboxBackgroundSend, syncOutboxLeftInBackground } from './outboxBackgroundSend';
import { createAttachmentBackgroundContinuation } from './attachmentBackgroundContinuation';
import { finishDurableUploadTransfer } from './durableOutboxUpload';
import { cancelAdoptedInFlightUploads } from './inFlightUploadAdoption';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import {
  configureNativeBackgroundUploadRuntime,
  finishNativeBackgroundUploadEvents,
  subscribeNativeBackgroundUploadComplete,
  type NativeBackgroundUploadModule,
} from './nativeBackgroundUpload';

if (Platform?.OS === 'ios' || Platform?.OS === 'android') {
  configureNativeBackgroundUploadRuntime({
    platform: Platform.OS,
    native: requireOptionalNativeModule<NativeBackgroundUploadModule>('CindyBackgroundWork'),
    getAppState: () => getEffectiveAppState(),
    getNotificationText: () => i18n.t('session.new.slowSend.uploading'),
    addAppStateListener: (listener) => subscribeAppForegroundState(listener),
  });
}
import { isDurableOutboxHandedOff, isDurableOutboxSettled, isDurableOutboxUnsent, type DurableOutboxRecord } from "./durableOutbox";
import type { InputProjection, RemoteSession } from "./types";
import {
  canConnectOutboxPeer,
  clearOutboxSessionHandoffs,
  createOutboxMessageLeases,
  createOutboxSessionAccess,
  outboxNeedsReconciliation,
  outboxSessionKey,
  peekOutboxSessionClearBoundary,
  takeOutboxSessionHandoff,
} from "./mobileOutboxSessionAdapter";

function outboxPeerReady(link: ReturnType<typeof useDeviceLink>, deviceId: string) {
  return canConnectOutboxPeer(link, deviceId, {
    localNetwork: localNetworkStore.getSnapshot(),
    isDeviceUnresponsive: unresponsiveDevicesStore.has,
    isDeviceRevoked: revokedDevicesStore.has,
  });
}

export function MobileOutboxBridge() {
  const auth = useAuth();
  const link = useDeviceLink();
  const latest = useRef({ auth, link });
  latest.current = { auth, link };
  const owner = useSyncExternalStore(
    subscribeMobileAuthOwner,
    getMobileAuthOwner,
    getMobileAuthOwner,
  );
  const accountId =
    auth.isAuthenticated && auth.user?.id?.trim() === owner.accountId
      ? owner.accountKey
      : "";
  const runnerRef = useRef<ReturnType<
    typeof createDurableOutboxDelivery
  > | null>(null);
  const prevLinkStateRef = useRef<{
    relayOnline: boolean;
    connectionEpoch: number;
    peerReady: Map<string, boolean>;
  }>({
    relayOnline: link.status === 'online',
    connectionEpoch: link.connectionEpoch,
    peerReady: new Map(),
  });
  useChatOutboxDelivery(accountId);
  useEffect(() => {
    try {
      initializeComposerAttachmentStage();
    } catch {
    }
    let active = true;
    const isCurrent = () =>
      active &&
      !!accountId &&
      owner.accountKey === accountId &&
      isMobileAuthOwnerCurrent(owner);
    const guard = () => {
      if (!isCurrent()) throw new Error("OUTBOX_OWNER_CHANGED");
    };
    const parked = (record: DurableOutboxRecord) =>
      !record.creation && !record.cancelRequested && !record.historyConfirmation && !record.historyConfirmed
      && !isDurableOutboxSettled(record) && (record.suspended || record.state === 'failed')
      && isDurableOutboxUnsent(record);
    const needsReconciliation = (record: DurableOutboxRecord) => !parked(record) &&
      outboxNeedsReconciliation(record, isDurableOutboxHandedOff(record)
        && findRemoteHistoryView(record.deviceId, record.item.sessionId)?.isActive() === true);
    const durableTasks = new Map<string, number>();
    const durableDevices = new Map<string, number>();
    const knownClearBoundaries = new Map<string, { epoch: number; value: number | null }>();
    const connectionEpochFor = (deviceId: string) =>
      latest.current.link.getConnectionEpoch?.(deviceId)
      ?? latest.current.link.getConnectionState?.(deviceId).connectionEpoch
      ?? latest.current.link.connectionEpoch;
    const learnProjection = (r: DurableOutboxRecord, projection: unknown, epoch: number) => {
      if (!projection || typeof projection !== 'object') return;
      const value = projection as { inputDeliveryVersion?: unknown; clearBoundaryMs?: unknown };
      const key = outboxSessionKey(r);
      if (value.inputDeliveryVersion === 1) {
        durableTasks.set(key, epoch);
        durableDevices.set(r.deviceId, epoch);
      }
      if (value.clearBoundaryMs === null
        || (typeof value.clearBoundaryMs === 'number' && Number.isFinite(value.clearBoundaryMs))) {
        knownClearBoundaries.set(key, { epoch, value: value.clearBoundaryMs });
      }
    };
    const attachmentContinuation = createAttachmentBackgroundContinuation({
      holdConnection: () => latest.current.link.holdBackgroundConnection?.() ?? (() => {}),
      requestWork: beginBackgroundWork,
      onIdle: () => {
        void finishNativeBackgroundUploadEvents().catch(() => undefined);
      },
    });
    const { hidden, invokeOwned, readSessionOnce, canRun, sessionPolicy } = createOutboxSessionAccess({
      getSessions: () => remoteSessionStore.getSessions(),
      getRecords: () => mobileDurableOutbox.getSnapshot(),
      isCurrent,
      guard,
      invoke: (deviceId, channel, args, options) => latest.current.link.invoke(deviceId, channel, args, options),
      readSession: (record) => maker(record).getSession(record.item.sessionId),
      takeSeededSession: (record) => {
        const epoch = connectionEpochFor(record.deviceId);
        const session = takeOutboxSessionHandoff({
          accountKey: owner.accountKey,
          deviceId: record.deviceId,
          sessionId: record.item.sessionId,
          clientId: record.item.clientId,
          connectionEpoch: epoch,
        });
        if (
          session
          && session.clearedAt == null
          && knownClearBoundaries.get(outboxSessionKey(record))?.epoch !== epoch
        ) {
          knownClearBoundaries.set(outboxSessionKey(record), { epoch, value: null });
        }
        if (session) return session;
        if (!record.creation) {
          const cached = remoteSessionStore.getSessions().find(
            (candidate) => candidate.id === record.item.sessionId
              && candidate.deviceLinkDeviceId === record.deviceId
              && !candidate.pendingLocalCreation
              && Boolean(candidate.workingDir)
              && Boolean(candidate.model),
          );
          if (cached) return cached;
        }
        return undefined;
      },
      isForeground: () => {
        const state = getEffectiveAppState();
        return state !== "background" && state !== "inactive";
      },
      canContinueInBackground: (record) =>
        canDeliverNewSessionInBackground(record)
        || hasOutboxBackgroundSend(record)
        || attachmentContinuation.canContinue(record),
      canConnect: (deviceId) => outboxPeerReady(latest.current.link, deviceId),
      isCreationHeld: id => isDurableOutboxCreationHeld(id) || sessionPendingWrites.pendingFields(id).includes('status'),
      hasCreationTask: (sessionId) => getNewSessionCreationTask(sessionId) !== null,
      needsReconciliation,
    });
    const ownerInvoke: SessionPatchInvoke = async (deviceId, channel, args, options) => {
      guard();
      const result = await latest.current.link.invoke(deviceId, channel, args, {
        preSend: () => {
          guard();
          options?.preSend?.();
        },
      });
      guard();
      return result as never;
    };
    const maker = (r: DurableOutboxRecord, options?: DeviceLinkInvokeOptions) =>
      createMobileMakerTransport({
        deviceId: r.deviceId,
        invoke: invokeOwned(r, options),
      });
    const messageLeases = createOutboxMessageLeases({
      isCurrent,
      getRecords: () => mobileDurableOutbox.getSnapshot(),
      hidden,
      isCreationHeld: isDurableOutboxCreationHeld,
      needsReconciliation,
      restoreEditable: restoreNewSessionDurableEdit,
      dismissCancelled: dismissRecoveredPrecreatedSession,
      store: remoteSessionStore,
    });
    const {
      createSessionAndEnqueue,
      createMissingSession,
      afterHostSessionReady,
      cancelUncreatedSession,
      onDeletedSessionRetired,
    } = createMobileOutboxCreationHandlers({
        ownerAccountKey: owner.accountKey,
        isCurrent,
        canRun,
        hidden,
        getRecords: () => mobileDurableOutbox.getSnapshot(),
        connectionEpochFor,
        maker,
      });
    const delivery = createDurableOutboxDelivery({
      store: mobileDurableOutbox,
      isCurrent,
      canRun,
      observeCreationStatus: (record) => {
        const sessionId = record.item.sessionId;
        const statusWrite = sessionMetaWriteGuard.begin(sessionId, [], ['status', 'archive-preflight']);
        return () => statusWrite.isLatest() && !sessionPendingWrites.pendingFields(sessionId).includes('status');
      },
      classifyCreationFailure: classifyOutboxCreationFailure,
      createSessionAndEnqueue,
      optimisticSessionForCreation: (record) => {
        if (!record.creation) return undefined;
        const cached = remoteSessionStore.getSessions().find(
          (candidate) => candidate.id === record.item.sessionId && candidate.deviceLinkDeviceId === record.deviceId,
        );
        if (cached) return cached;
        return sessionFromCreateResult({ sessionId: record.item.sessionId }, {
          ...record.creation.draft,
          attachments: outboxItemAttachments(record.item),
        });
      },
      createMissingSession,
      afterHostSessionReady,
      cancelUncreatedSession,
      onDeletedSessionRetired,
      onHostSessionReady: (record, session) => {
        if (session.status === 'archived') {
          remoteSessionStore.applySessionPatch(record.deviceId, session.id, { status: 'archived' });
          return;
        }
        if ('workingDir' in session) {
          const full = session as RemoteSession;
          remoteSessionStore.upsertDeviceSession(record.deviceId, record.creation?.deviceName ?? '', {
            ...full,
            ...(full.source === undefined ? { source: null } : {}),
            pendingLocalCreation: false,
          });
        } else {
          const row = remoteSessionStore.getSessions()
            .find((item) => item.id === record.item.sessionId && item.deviceLinkDeviceId === record.deviceId);
          remoteSessionStore.applySessionPatch(record.deviceId, record.item.sessionId, {
            pendingLocalCreation: false,
            creationPreviewOnly: false,
            ...(row && row.source === undefined ? { source: null } : {}),
          });
        }
      },
      sessionPolicy,
      connectionEpoch: connectionEpochFor,
      projection: async (r, fresh) => {
        return invokeOwned(r, fresh ? { noResultCache: true } : undefined)<DeliveryProjection>(
          r.deviceId,
          "maker:input:get-projection",
          [
            r.item.sessionId,
            {
              deliveryClientIds: [r.item.clientId],
            },
          ],
        );
      },
      knownProjection: (r) => {
        const epoch = connectionEpochFor(r.deviceId);
        const key = outboxSessionKey(r);
        if (durableTasks.get(key) !== epoch && durableDevices.get(r.deviceId) !== epoch) return undefined;
        let boundary = knownClearBoundaries.get(key);
        if (boundary?.epoch !== epoch) {
          const handedOffBoundary = peekOutboxSessionClearBoundary({
            accountKey: owner.accountKey,
            deviceId: r.deviceId,
            sessionId: r.item.sessionId,
            clientId: r.item.clientId,
            connectionEpoch: epoch,
          });
          if (handedOffBoundary === undefined) return undefined;
          boundary = { epoch, value: handedOffBoundary };
          knownClearBoundaries.set(key, boundary);
        }
        return {
          ...EMPTY_INPUT_PROJECTION,
          sessionId: r.item.sessionId,
          inputDeliveryVersion: 1,
          clearBoundaryMs: boundary.value,
        };
      },
      canSkipPreSendProjection: (r) => !r.creation && r.clearBoundaryMs !== undefined,
      staleClearBoundary: (error) =>
        formatRemoteError(error).includes("REMOTE_OPTIMISTIC_INPUT_CLEARED"),
      trace: (event, fields, level = "debug") => mobileDebugLog(level, "device-link", event,
        level === "warn" ? fields : { ...fields, appState: getEffectiveAppState() }),
      session: (r) => maker(r).getSession(r.item.sessionId),
      confirmMissingCreationSession: (r, error) => maker(r).confirmMissingCreationSession(r.item.sessionId, error),
      bindProjection: (r) => {
        const apply = bindOutboxProjection(
          remoteSessionStore, r.item.sessionId, r.deviceId, () => connectionEpochFor(r.deviceId),
        );
        return (projection) => {
          guard();
          const epoch = apply(projection);
          if (epoch !== undefined) learnProjection(r, projection, epoch);
        };
      },
      readSessionForPreparation: readSessionOnce,
      prepare: async (r, prefetchedSession) => {
        const session = prefetchedSession ?? await readSessionOnce(r);
        guard();
        if (!session?.workingDir && r.creation?.draft.workspaceKind !== 'dialogue')
          throw new Error(i18n.t("session.screen.missingWorkingDir"));
        const item = r.item;
        const firstMessage = r.creation?.draft.selectedSkill
          ? (await resolveNewSessionSkillDraft({ ...r.creation.draft, firstMessage: item.text }, r.deviceId, maker(r))).firstMessage
          : item.text;
        guard();
        const rebuilt = await buildQueuedMessageForEngine(maker(r),
          { ...session, permissionMode: item.permissionModeAtSend },
          firstMessage,
          new Date(r.createdAt),
          item.clientId,
          {
            attachments: outboxItemAttachments(item),
            planMode: item.planModeAtSend,
            quotesEncoded: item.quotesEncoded,
            agentReferences: item.agentReferences,
            pastedTextRanges: item.pastedTextRanges,
            slashCommandRanges: item.slashCommandRanges,
            replyQuote: readChatReplyQuote(item.replyQuote) ?? undefined,
            voiceDictation: item.voiceDictation === true,
          },
        );
        guard();
        return prepareMobileQueuedSessionReferences(
          {
            ...rebuilt,
            ...(r.template
              ? {
                  ...r.template,
                  ...(rebuilt.text !== item.text.trim() ? {
                    text: rebuilt.text, agentReferences: rebuilt.agentReferences,
                  } : {}),
                  files: rebuilt.files,
                  persistedContent: rebuilt.persistedContent,
                  chatMessage: rebuilt.chatMessage,
                }
              : {}),
            ...(item.sessionRefs?.length
              ? { sessionRefs: item.sessionRefs }
              : {}),
          },
          invokeOwned(r),
          remoteSessionStore.getSessionDeviceId,
          r.deviceId,
        );
      },
      onUploadCommitted: finishDurableUploadTransfer,
      upload: (r, upload, opts) => uploadRetainedAttachment(
        r,
        upload,
        () => latest.current.auth.getAccessToken(),
        () => isCurrent() && mobileDurableOutbox.getSnapshot().some(
          (entry) =>
            entry.accountId === r.accountId
            && entry.deviceId === r.deviceId
            && entry.item.sessionId === r.item.sessionId
            && entry.item.clientId === r.item.clientId
            && !entry.cancelRequested
            && !isDurableOutboxSettled(entry),
        ),
        opts?.signal,
        opts?.onPendingTransfer,
      ),
      onHandedOff: endNewSessionBackgroundDelivery,
      validateResource: async (r, ref) => {
        await latest.current.link.openLink(r.deviceId);
        guard();
        await validateOutboxResourceBinding(invokeOwned(r), r.deviceId, r.item.sessionId, ref, i18n.language, r.thread);
        guard();
      },
      accepted: async (record) => {
        endOutboxBackgroundSend(record);
        endNewSessionBackgroundDelivery(record);
      },
      enqueue: async (r, preSend, onRequestWritten) => {
        await whenSessionControlsWritten(r.item.sessionId);
        const projection = await maker(r, { requireConnected: true, ...(preSend ? { preSend, onRequestWritten } : {}) }).input.enqueue(
          r.item.sessionId,
          r.prepared!,
          {
            sendAtMs: r.sendAtMs,
            ...(r.clearBoundaryMs !== undefined
              ? { expectedClearBoundaryMs: r.clearBoundaryMs }
              : {}),
          },
        );
        endOutboxBackgroundSend(r);
        if (r.creation) return projection;
        void unarchiveSessionAfterSend(
          r.item.sessionId,
          r.deviceId,
          ownerInvoke,
          () => createMobileMakerTransport({ deviceId: r.deviceId, invoke: ownerInvoke }).getSession(r.item.sessionId),
        );
        return projection;
      },
      retainedInView: (r) => remoteSessionStore.getSessionDeviceId(r.item.sessionId) === r.deviceId
        && remoteSessionStore.getInputProjection(r.item.sessionId).unsentInputs?.some(
          ({ item }) => item.clientId === r.item.clientId,
        ) === true,
      cancel: async (r, unsentGeneration) => {
        const epoch = connectionEpochFor(r.deviceId);
        const apply = bindOutboxProjection(
          remoteSessionStore, r.item.sessionId, r.deviceId, () => connectionEpochFor(r.deviceId),
        );
        const result = await invokeOwned(r)<{
          inputDeliveryCancelled?: boolean;
        } & InputProjection>(r.deviceId, "maker:input:remove", [
          r.item.sessionId,
          unsentGeneration ? null : r.item.clientId,
          unsentGeneration ? { unsentInput: { action: 'delete', clientId: r.item.clientId, generation: unsentGeneration } }
            : { durableDelivery: true },
        ]);
        const cancelled = result.inputDeliveryCancelled === true;
        const cancelledProjection = cancelled && result.sessionId === r.item.sessionId && Array.isArray(result.pendingQueue);
        if (isCurrent() && (unsentGeneration || cancelledProjection)) {
          const applied = apply(result);
          if (applied === undefined && cancelledProjection && connectionEpochFor(r.deviceId) === epoch) {
            remoteSessionStore.withdrawInputProjectionClientId(
              r.item.sessionId, r.item.clientId, { deviceId: r.deviceId },
            );
          }
        }
        return cancelled;
      },
      history: async (r, fresh) => {
        const authority = remoteSessionStore.captureSessionMessageAuthority(
          r.item.sessionId,
        );
        const messages = await maker(r, fresh ? { noResultCache: true } : undefined).aroundMessagesByClientId(
          r.item.sessionId,
          r.item.clientId,
          { radius: r.historyConfirmed ? 0 : 1 },
        );
        guard();
        const match = messages.find(
          (m) => m.sessionId === r.item.sessionId && m.clientId === r.item.clientId && m.role === "user",
        );
        if (!match) return false;
        remoteSessionStore.mergeMessages(r.item.sessionId, messages, {
          authority,
        });
        return readHistoryAnchor(match) ?? true;
      },
      observedHistory: (r) => observedOutboxHistory(r.deviceId, r.item.sessionId, r.item.clientId),
      legacyHistory: async (r) => {
        const sessionId = r.item.sessionId;
        const authority = remoteSessionStore.captureSessionMessageAuthority(sessionId);
        const epoch = connectionEpochFor(r.deviceId);
        const row = await readLegacyOutboxHistory(r, invokeOwned(r, {
          legacyHistoryConfirmation: true,
          noResultCache: true,
          preSend: () => {
            if (connectionEpochFor(r.deviceId) !== epoch) throw new Error("OUTBOX_STALE_HISTORY");
          },
        }));
        if (!row) return false;
        remoteSessionStore.mergeMessages(sessionId, [row], { authority });
        return readHistoryAnchor(row) ?? true;
      },
      cacheHistory: (r, anchor) => cacheOutboxHistory(r.deviceId, r.item.sessionId, r.item.clientId,
        () => isCurrent() && mobileDurableOutbox.getSnapshot().includes(r), anchor ?? r.historyAnchor),
      cleanup: (record, cancelled) =>
        cleanupOutboxResources(
          record,
          owner,
          () => latest.current.auth.getAccessToken(),
          cancelled,
        ),
      discardUploads: (record, attachments) =>
        discardOutboxUploads(
          record,
          owner,
          () => latest.current.auth.getAccessToken(),
          attachments,
        ),
      mediaFailed: (error) =>
        formatRemoteError(error).includes("DEVICE_LINK_MEDIA_TRANSFER_FAILED"),
      retryable: (error) =>
        isAutoRecoveringRemoteError(error) ||
        (error instanceof MobileSessionReferenceError &&
          error.code === "SESSION_REFERENCE_OFFLINE"),
      describe: formatRemoteError,
      isEnqueueRefusal: (error) => describeOutboxEnqueueRefusal(error) !== undefined,
      confirmationMessage: i18n.t("session.outbox.confirmationRequired"),
      clearedMessage: i18n.t("session.outbox.taskCleared"),
    });
    runnerRef.current = delivery;
    const settleArrivingStops = createArrivingSessionStops({
      requests: sessionStopRequests,
      records: () => mobileDurableOutbox.getSnapshot(),
      alreadyPaused: ({ sessionId }, clientId) => {
        const projection = remoteSessionStore.getInputProjection(sessionId);
        return isQueueEffectivelyPaused(projection) && projection.pendingQueue.some((item) => item.clientId === clientId);
      },
      stop: ({ deviceId, sessionId }) => {
        const requestStop = captureRemoteInputStop(
          createMobileMakerTransport({ deviceId, invoke: ownerInvoke }).input,
          deviceId, sessionId, { keepQueue: true, pauseQueue: true, stopTrigger: 'stop-button' },
        );
        return async () => {
          const apply = bindOutboxProjection(
            remoteSessionStore, sessionId, deviceId, () => connectionEpochFor(deviceId),
          );
          apply(await requestStop());
        };
      },
    });
    let stopCheckScheduled = false;
    const checkArrivingStops = () => {
      if (stopCheckScheduled || !isCurrent()) return;
      stopCheckScheduled = true;
      queueMicrotask(() => {
        stopCheckScheduled = false;
        if (isCurrent()) settleArrivingStops();
      });
    };
    const offStopRequests = sessionStopRequests.subscribe(checkArrivingStops);
    const offStopRecords = mobileDurableOutbox.subscribe(checkArrivingStops);
    let scheduled = false;
    const run = () => {
      if (scheduled || !isCurrent()) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!isCurrent()) return;
        messageLeases.refresh();
        for (const record of mobileDurableOutbox.getSnapshot()) {
          if (record.cleanupOutcome === "cancelled" || record.state === "failed" || record.state === "host-owned") {
            endNewSessionBackgroundDelivery(record);
            endOutboxBackgroundSend(record);
          }
        }
        void delivery.run().catch(() => undefined);
      });
    };
    void mobileDurableOutbox
      .activate(accountId)
      .then(() => {
        if (!isCurrent()) return;
        void initializeOutboxFiles().catch(() => undefined);
        run();
      })
      .catch(() => {
        if (isCurrent()) Alert.alert(i18n.t("session.outbox.restoreFailed"));
      });
    const off = subscribeNewSessionCreationTasks(run, "delivery");
    const hasSessionWork = () => mobileDurableOutbox.getSnapshot().some(record => !record.chat && !parked(record));
    let sessionWork = hasSessionWork();
    const runIfActive = () => {
      if (messageLeases.leases.size > 0 || mobileDurableOutbox.getSnapshot().some(record =>
        !record.chat && (isDurableOutboxSettled(record) || needsReconciliation(record)))) run();
    };
    const offSessions = remoteSessionStore.subscribe(runIfActive);
    let prevUnresponsive = new Set(unresponsiveDevicesStore.getSnapshot());
    const offUnresponsive = unresponsiveDevicesStore.subscribe(() => {
      const nextUnresponsive = unresponsiveDevicesStore.getSnapshot();
      for (const deviceId of prevUnresponsive) {
        if (!nextUnresponsive.has(deviceId)) delivery.wake(deviceId);
      }
      prevUnresponsive = new Set(nextUnresponsive);
      run();
    });
    let prevLocalNetwork = localNetworkStore.getSnapshot();
    const offNetwork = localNetworkStore.subscribe(() => {
      const next = localNetworkStore.getSnapshot();
      const recovered = prevLocalNetwork.status === 'unavailable' && (next.status !== 'unavailable'
        || (prevLocalNetwork.connectedType === undefined && next.connectedType !== undefined));
      prevLocalNetwork = next;
      if (recovered) delivery.wake();
      run();
    });
    const offPeerRecovery = subscribePeerDeliveryRecovery(deviceId => {
      if (!isCurrent() || !deviceId) return;
      const records = getCurrentMobileOutboxRecords().filter(record =>
        record.deviceId === deviceId && !record.chat && !record.suspended);
      const activeWork = records.some(needsReconciliation);
      if (!activeWork && !records.some(record => record.state === 'host-owned' && record.historyConfirmed
        && !record.retrySafe && !record.historyAnchor && !isDurableOutboxUnsent(record))) return;
      delivery.wake(deviceId);
      if (activeWork) run();
    });
    const offHistoryRead = subscribeRemoteHistoryViewReadSuccess((deviceId, sessionId) => {
      if (!isCurrent() || !deviceId || !sessionId) return;
      const records = getCurrentMobileOutboxRecords().filter(record =>
        record.deviceId === deviceId && record.item.sessionId === sessionId && !record.chat && !record.suspended
        && (isDurableOutboxHandedOff(record) || !isDurableOutboxUnsent(record) || record.historyConfirmation === 'unconfirmed'));
      if (records.length === 0) return;
      delivery.wake(deviceId, sessionId);
      run();
    });
    const watchDelivery = createOutboxWatchdog(runIfActive, 2_000);
    watchDelivery(isCurrent() && sessionWork);
    const syncAttachmentContinuation = () => {
      if (!isCurrent()) return;
      const records = mobileDurableOutbox.getSnapshot();
      for (const record of records) {
        if (record.cancelRequested || record.cleanupOutcome === "cancelled") cancelAdoptedInFlightUploads(record);
      }
      attachmentContinuation.sync(
        getCurrentMobileOutboxRecords(),
        getEffectiveAppState() !== "active",
      );
    };
    const offOutboxContinuation = mobileDurableOutbox.subscribe(() => {
      if (!isCurrent()) return;
      const next = hasSessionWork();
      if (sessionWork !== next) {
        sessionWork = next;
        watchDelivery(next);
        if (next || messageLeases.leases.size > 0) run();
      }
      syncAttachmentContinuation();
    });
    const offBgUploadComplete = subscribeNativeBackgroundUploadComplete(() => {
      if (!isCurrent()) return;
      if (getEffectiveAppState() !== "active") {
        if (attachmentContinuation.activate(getCurrentMobileOutboxRecords(), true)) {
          delivery.wake();
          run();
        }
        return;
      }
      delivery.wake();
      run();
    });
    const appState = subscribeAppForegroundState((state) => {
      syncAttachmentContinuation();
      if (state === "active") {
        delivery.wake();
        run();
      } else if (attachmentContinuation.activate(getCurrentMobileOutboxRecords())) {
        delivery.wake();
        run();
      }
    });
    return () => {
      active = false;
      delivery.stop();
      if (runnerRef.current === delivery) runnerRef.current = null;
      attachmentContinuation.dispose();
      off();
      offSessions();
      offUnresponsive();
      offPeerRecovery();
      offHistoryRead();
      offNetwork();
      offOutboxContinuation();
      offStopRequests();
      offStopRecords();
      sessionStopRequests.reset();
      offBgUploadComplete();
      clearOutboxSessionHandoffs();
      watchDelivery(false);
      appState.remove();
      messageLeases.dispose();
    };
  }, [accountId, owner]);
  useEffect(() => {
    const sync = () => syncOutboxLeftInBackground(getCurrentMobileOutboxRecords(), getEffectiveAppState() === "background");
    sync();
    const off = mobileDurableOutbox.subscribe(sync);
    const appState = subscribeAppForegroundState(sync);
    return () => {
      off();
      appState.remove();
    };
  }, [accountId, owner]);
  useEffect(() => {
    const currentLink = latest.current.link;
    const prev = prevLinkStateRef.current;
    const nextRelayOnline = currentLink.status === 'online';
    const relayRecovered = (!prev.relayOnline && nextRelayOnline)
      || prev.connectionEpoch !== currentLink.connectionEpoch;
    const nextPeerReady = new Map<string, boolean>();
    const recoveredDevices: string[] = [];
    const deviceIds = new Set(
      getCurrentMobileOutboxRecords()
        .filter((record) => !record.chat && record.deviceId)
        .map((record) => record.deviceId),
    );
    for (const deviceId of deviceIds) {
      const ready = outboxPeerReady(currentLink, deviceId);
      nextPeerReady.set(deviceId, ready);
      if (ready && prev.peerReady.get(deviceId) === false) {
        recoveredDevices.push(deviceId);
      }
    }
    prevLinkStateRef.current = {
      relayOnline: nextRelayOnline,
      connectionEpoch: currentLink.connectionEpoch,
      peerReady: nextPeerReady,
    };
    if (relayRecovered) {
      runnerRef.current?.wake();
    } else {
      for (const deviceId of recoveredDevices) {
        runnerRef.current?.wake(deviceId);
      }
    }
    if (deviceIds.size > 0) void runnerRef.current?.run().catch(() => undefined);
  }, [link.status, link.connectionEpoch, link.presenceVersion, link.getConnectionState]);
  return null;
}
