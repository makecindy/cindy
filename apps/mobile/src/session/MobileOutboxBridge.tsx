import { readChatReplyQuote } from '@cindy/maker-shared/chat-reply-quote';
import { useChatOutboxDelivery } from '@/chat/useChatOutboxDelivery';
import { useEffect, useRef, useSyncExternalStore } from "react";
import { Alert, AppState } from "react-native";
import { useAuth } from "@/auth/AuthContext";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from "@/auth/authOwnerGeneration";
import { useDeviceLink, type DeviceLinkInvokeOptions } from "@/device-link/DeviceLinkContext";
import { localNetworkStore } from "@/device-link/localNetworkStatus";
import { createMobileMakerTransport } from "@/device-link/mobileMakerTransport";
import {
  classifyOutboxCreationFailure,
  describeOutboxEnqueueRefusal,
  formatRemoteError,
  isAutoRecoveringRemoteError,
  OutboxCreationError,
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
import {
  buildRemoteCreateSessionOptions,
  normalizeCreateSessionResult,
  resolveNewSessionSkillDraft,
  shouldDeferDialogueRuntimeStart,
} from "./newSession";
import { agentAuthGateHint, confirmNewSessionAgentAuth } from "./agentAuthGate";
import { buildAgentCapabilitiesCacheKey, getCachedAgentCapabilities } from "./agentCapabilitiesCache";
import { revalidateNewSessionDraftAfterAuth } from "./newSessionRuntimeReconciliation";
import {
  applyHostModelGroupResult,
  applyHostModelGroupRoute,
  buildHostModelGroupRouteNote,
  resolveHostModelGroup,
} from "./hostModelGroups";
import { describeOrcaError, enableOrcaTeam, rememberOrcaStartFailure } from "./orcaTeam";
import {
  buildWorktreeCreateRequest,
  formatWorktreeCreateFailure,
  isWorktreeChannelNotAllowedError,
  parseWorktreeCreateResult,
  resolveWorktreeEligibility,
  worktreeEligibilityCaptionKey,
} from "./newSessionWorktree";
import {
  forgetPendingPrecreatedWorktree,
  parseDiscardPrecreatedAck,
  registerPendingPrecreatedWorktree,
} from "./precreatedWorktreeRecovery";
import { buildQueuedMessageForEngine, EMPTY_INPUT_PROJECTION } from "./inputProjection";
import { mobileDebugLog } from "@/debug/mobileDebugLog";
import { outboxItemAttachments } from "./sessionOutbox";
import {
  createNewSessionId,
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
import { remoteSessionStore, sessionMetaWriteGuard, sessionPendingWrites } from "./remoteSessionStore";
import { unarchiveSessionAfterSend, type SessionPatchInvoke } from "./unarchiveAfterSend";
import { cacheOutboxHistory, observedOutboxHistory, readHistoryAnchor } from "./outboxHistoryCache";
import { readLegacyOutboxHistory } from "./outboxHistoryConfirmation";
import { validateOutboxResourceBinding } from './outboxResourceBinding';
import { findRemoteHistoryView } from "./remoteHistoryViews";
import { endOutboxBackgroundSend, hasOutboxBackgroundSend, syncOutboxLeftInBackground } from './outboxBackgroundSend';
import type { DurableOutboxRecord } from "./durableOutbox";
import type { InputProjection, RemoteSession } from "./types";
import {
  canConnectOutboxPeer,
  clearOutboxSessionHandoffs,
  createOutboxMessageLeases,
  createOutboxSessionAccess,
  outboxNeedsReconciliation,
  outboxSessionKey,
  peekOutboxSessionClearBoundary,
  seedOutboxSessionHandoff,
  takeOutboxSessionHandoff,
} from "./mobileOutboxSessionAdapter";

/** Runs only while the OS gives the app execution time; foreground/reconnect resume the same ledger. */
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
  useChatOutboxDelivery(accountId);
  useEffect(() => {
    try {
      initializeComposerAttachmentStage();
    } catch {
      // A later retain retries before writing; stage cleanup must not block existing outbox delivery.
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
    const needsReconciliation = (record: DurableOutboxRecord) =>
      outboxNeedsReconciliation(record,
        findRemoteHistoryView(record.deviceId, record.item.sessionId)?.isActive() === true);
    // A Host can support durable input for only some tasks. Reuse evidence from
    // this task and connection when its clear boundary is also known.
    const durableTasks = new Map<string, number>();
    const knownClearBoundaries = new Map<string, { epoch: number; value: number | null }>();
    // What a host answered belongs to the connection it answered on: a host that
    // restarted or was replaced by an older build must be asked again.
    const connectionEpochFor = (deviceId: string) =>
      latest.current.link.getConnectionEpoch?.(deviceId)
      ?? latest.current.link.getConnectionState?.(deviceId).connectionEpoch
      ?? latest.current.link.connectionEpoch;
    const learnProjection = (r: DurableOutboxRecord, projection: unknown, epoch: number) => {
      if (!projection || typeof projection !== 'object') return;
      const value = projection as { inputDeliveryVersion?: unknown; clearBoundaryMs?: unknown };
      const key = outboxSessionKey(r);
      if (value.inputDeliveryVersion === 1) durableTasks.set(key, epoch);
      if (value.clearBoundaryMs === null
        || (typeof value.clearBoundaryMs === 'number' && Number.isFinite(value.clearBoundaryMs))) {
        knownClearBoundaries.set(key, { epoch, value: value.clearBoundaryMs });
      }
    };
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
        return session;
      },
      isForeground: () => AppState.currentState !== "background" && AppState.currentState !== "inactive",
      canContinueInBackground: (record) => canDeliverNewSessionInBackground(record) || hasOutboxBackgroundSend(record),
      canConnect: (deviceId) => canConnectOutboxPeer(latest.current.link, deviceId, {
        localNetworkStatus: localNetworkStore.getSnapshot().status,
        isDeviceUnresponsive: unresponsiveDevicesStore.has,
      }),
      // The list owns an in-flight archive/delete. Avoid delivering the first
      // input (which would unarchive its task) while that write is settling.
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
      createMissingSession: async (record, updateRecord) => {
        if (hidden(record)) return false;
        let currentRecord = record;
        let effectiveDraft = currentRecord.creation!.draft;
        let host = maker(currentRecord);
        const persistCreation = async (
          patch: Partial<NonNullable<DurableOutboxRecord['creation']>>,
        ) => {
          currentRecord = await updateRecord({
            creation: { ...currentRecord.creation!, ...patch },
          });
          host = maker(currentRecord);
          return currentRecord;
        };

        // Stage B1: Resolve deferred model group / source route once online.
        const modelRoute = currentRecord.creation?.modelRoute;
        if (modelRoute && !modelRoute.resolved) {
          const hasImages = currentRecord.item.slotMeta.some((slot) => slot.kind === 'image')
            || currentRecord.uploads.some((u) => u.kind === 'image');
          const draftEffort = effectiveDraft.pluginEngine?.effort || effectiveDraft.effort;
          let resolvedResult: import('./hostModelGroups').HostModelGroupResult | null = null;
          try {
            resolvedResult = await resolveHostModelGroup(
              host,
              modelRoute.routeId,
              {
                hasImages,
                ...(modelRoute.taskEffort
                  ? { effort: modelRoute.taskEffort, taskEffort: true as const }
                  : modelRoute.isSourceRoute && draftEffort ? { effort: draftEffort } : {}),
                ...(modelRoute.isSourceRoute && !effectiveDraft.pluginEngine && effectiveDraft.fastMode
                  ? { fastMode: effectiveDraft.fastMode }
                  : {}),
              },
              undefined,
              undefined,
              { throwOnError: true },
            );
          } catch (error) {
            if (isAutoRecoveringRemoteError(error)) throw error;
            // Old host / missing route falls back to the draft's base model.
            resolvedResult = null;
          }
          if (!canRun(currentRecord) || hidden(currentRecord)) return false;
          if (resolvedResult) {
            effectiveDraft = applyHostModelGroupRoute(effectiveDraft, resolvedResult);
          }
          await persistCreation({
            draft: effectiveDraft,
            modelRoute: {
              ...modelRoute,
              resolved: true,
              ...(resolvedResult ? { resolvedResult } : {}),
            },
          });
          if (resolvedResult?.outcome === 'routed') {
            remoteSessionStore.applySessionPatch(currentRecord.deviceId, currentRecord.item.sessionId, {
              model: effectiveDraft.pluginEngine?.model ?? effectiveDraft.model,
              providerId: effectiveDraft.pluginEngine?.providerId ?? effectiveDraft.providerId ?? undefined,
              ...(effectiveDraft.effort ? { effort: effectiveDraft.effort } : {}),
            });
          }
        }

        // Stage B2: Fresh auth & catalog revalidation for built-in local agents.
        if (!effectiveDraft.agentDeviceId && !effectiveDraft.pluginEngine) {
          const authVerdict = await confirmNewSessionAgentAuth(
            currentRecord.deviceId,
            effectiveDraft.agentKind,
            () => host.listProviders(),
          );
          if (authVerdict.unauthenticated) {
            throw new OutboxCreationError('auth', agentAuthGateHint(effectiveDraft.agentKind));
          }
          if (authVerdict.fresh) {
            let routePatch: Partial<typeof effectiveDraft> | null = null;
            try {
              routePatch = revalidateNewSessionDraftAfterAuth(
                effectiveDraft,
                authVerdict.fresh,
                () => getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey(currentRecord.deviceId, effectiveDraft.agentKind))?.hasFastMode === true,
                (key, values) => i18n.t(key, values),
              );
            } catch (error) {
              throw new OutboxCreationError(
                'model',
                error instanceof Error ? error.message : formatRemoteError(error),
                error,
              );
            }
            if (routePatch) {
              effectiveDraft = { ...effectiveDraft, ...routePatch };
              await persistCreation({ draft: effectiveDraft });
            }
          }
        }

        if (!canRun(currentRecord) || hidden(currentRecord)) return false;

        // Stage C: Deferred Worktree creation once online (idempotent on updated hosts,
        // safe discard-before-recreate on legacy hosts).
        let wt = currentRecord.creation?.worktree;
        if (wt && !wt.fallbackToBaseDir) {
          if (wt.createdPath) {
            if (effectiveDraft.workingDir !== wt.createdPath) {
              effectiveDraft = { ...effectiveDraft, workingDir: wt.createdPath };
              await persistCreation({
                draft: effectiveDraft,
                originalWorkingDir: wt.workingDir,
              });
            }
          } else {
            let detected;
            try {
              detected = await host.worktree.detectCwd(wt.workingDir);
            } catch (error) {
              if (isWorktreeChannelNotAllowedError(error)) {
                throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeUnsupported'), error);
              }
              if (isAutoRecoveringRemoteError(error)) throw error;
              throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeDetectFailed'), error);
            }
            const eligibility = resolveWorktreeEligibility(detected, wt.workingDir);
            if (eligibility.status !== 'eligible') {
              const captionKey = worktreeEligibilityCaptionKey(eligibility) ?? 'session.new.worktreeDetectFailed';
              throw new OutboxCreationError('worktree', i18n.t(captionKey));
            }
            const baseRepo = wt.baseRepo?.trim() || eligibility.baseRepo;
            const sourceBranch = wt.sourceBranch?.trim() || eligibility.sourceBranch;
            let recoveryKey = wt.recoveryKey;
            let createdAt = wt.createdAt ?? Date.now();
            // On old hosts lacking idempotent worktree:create replay, discard any uncertain
            // prior create attempt before rotating recoveryKey and retrying.
            if (wt.createStarted) {
              let discardAck: unknown;
              try {
                discardAck = await host.worktree.discardPrecreated({
                  sessionId: currentRecord.item.sessionId,
                  recoveryKey,
                });
              } catch (error) {
                if (isAutoRecoveringRemoteError(error)) throw error;
                throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeCleanupPending'), error);
              }
              if (!parseDiscardPrecreatedAck(discardAck)) {
                throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeCleanupPending'));
              }
              if (wt.worktreeAccountId) {
                await forgetPendingPrecreatedWorktree(wt.worktreeAccountId, {
                  sessionId: currentRecord.item.sessionId,
                  recoveryKey,
                  ...(wt.createdAt !== undefined ? { createdAt: wt.createdAt } : {}),
                }).catch(() => undefined);
              }
              recoveryKey = createNewSessionId();
              createdAt = Date.now();
              wt = { ...wt, baseRepo, sourceBranch, recoveryKey, createdAt, createStarted: false };
              await persistCreation({ worktree: wt });
            }
            if (!wt.worktreeAccountId) {
              throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeRecoveryStateFailed'));
            }
            const reservationRecorded = await registerPendingPrecreatedWorktree(wt.worktreeAccountId, {
              sessionId: currentRecord.item.sessionId,
              deviceId: currentRecord.deviceId,
              recoveryKey,
              createdAt,
              phase: 'reserved',
            });
            if (!reservationRecorded) {
              throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeRecoveryStateFailed'));
            }
            const alreadyStarted = wt.createStarted === true;
            if (!alreadyStarted || wt.baseRepo !== baseRepo || wt.sourceBranch !== sourceBranch) {
              wt = { ...wt, baseRepo, sourceBranch, recoveryKey, createdAt, createStarted: true };
              await persistCreation({ worktree: wt });
            }
            let suggestedName: string | null = null;
            if (!alreadyStarted) {
              try {
                suggestedName = await host.worktree.suggestName(baseRepo).then((res) => res.name);
              } catch {
                suggestedName = null;
              }
            }
            const createRequest = buildWorktreeCreateRequest({
              sessionId: currentRecord.item.sessionId,
              eligibility: { status: 'eligible', baseRepo, sourceBranch },
              sourceBranch,
              suggestedName,
              recoveryKey,
            });
            let rawCreateResp: unknown;
            try {
              rawCreateResp = await host.worktree.create(createRequest);
            } catch (error) {
              if (isWorktreeChannelNotAllowedError(error)) {
                throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeUnsupported'), error);
              }
              if (isAutoRecoveringRemoteError(error)) throw error;
              throw new OutboxCreationError('worktree', formatWorktreeCreateFailure({ message: formatRemoteError(error) }), error);
            }
            const createResp = parseWorktreeCreateResult(rawCreateResp, createRequest);
            if (!createResp) {
              throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeCleanupPending'));
            }
            if (!createResp.ok) {
              throw new OutboxCreationError('worktree', formatWorktreeCreateFailure(createResp.error));
            }
            await registerPendingPrecreatedWorktree(wt.worktreeAccountId, {
              sessionId: currentRecord.item.sessionId,
              deviceId: currentRecord.deviceId,
              path: createResp.meta.path,
              recoveryKey,
              createdAt,
              phase: 'precreated',
            }).catch(() => undefined);
            wt = { ...wt, createdPath: createResp.meta.path, createdAt, createStarted: true };
            effectiveDraft = { ...effectiveDraft, workingDir: createResp.meta.path };
            await persistCreation({
              draft: effectiveDraft,
              originalWorkingDir: wt.workingDir,
              worktree: wt,
            });
            remoteSessionStore.applySessionPatch(currentRecord.deviceId, currentRecord.item.sessionId, {
              workingDir: createResp.meta.path,
              projectDir: wt.workingDir,
            });
          }
        } else if (wt?.fallbackToBaseDir) {
          if (wt.createStarted) {
            try {
              const ack = await host.worktree.discardPrecreated({
                sessionId: currentRecord.item.sessionId,
                recoveryKey: wt.recoveryKey,
              });
              if (!parseDiscardPrecreatedAck(ack)) {
                throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeCleanupPending'));
              }
            } catch (error) {
              if (isAutoRecoveringRemoteError(error)) throw error;
              throw new OutboxCreationError('worktree', i18n.t('session.new.worktreeCleanupPending'), error);
            }
          }
          effectiveDraft = { ...effectiveDraft, workingDir: wt.workingDir };
          await persistCreation({
            draft: effectiveDraft,
            originalWorkingDir: undefined,
            worktree: { ...wt, createStarted: false, createdPath: undefined },
          });
        }

        if (!canRun(currentRecord) || hidden(currentRecord)) return false;

        // Stage D: Create the session on the host with the pre-generated id.
        const deferRuntimeStart = shouldDeferDialogueRuntimeStart(effectiveDraft);
        const epochBeforeCreate = connectionEpochFor(currentRecord.deviceId);
        const projectDir = currentRecord.creation?.worktree && !currentRecord.creation.worktree.fallbackToBaseDir
          ? currentRecord.creation.originalWorkingDir ?? currentRecord.creation.worktree.workingDir
          : undefined;
        if (!currentRecord.creation?.hostCreateStarted) await persistCreation({ hostCreateStarted: true });
        if (!canRun(currentRecord) || hidden(currentRecord)) return false;
        const result = normalizeCreateSessionResult(await host.createSession({
          ...buildRemoteCreateSessionOptions(effectiveDraft, projectDir),
          id: currentRecord.item.sessionId,
          ...(deferRuntimeStart ? { deferRuntimeStart: true } : {}),
        }));
        if (result?.sessionId !== currentRecord.item.sessionId) throw new Error(i18n.t('session.new.sessionIdNotAdopted'));
        const latestRecord = mobileDurableOutbox.getSnapshot().find(
          (entry) => entry.item.clientId === currentRecord.item.clientId,
        );
        if (!isCurrent() || (latestRecord && hidden(latestRecord))) return false;
        const epochAfterCreate = connectionEpochFor(currentRecord.deviceId);
        if (result.session) {
          remoteSessionStore.upsertDeviceSession(currentRecord.deviceId, currentRecord.creation?.deviceName ?? '', {
            ...result.session,
            ...(result.session.source === undefined ? { source: null } : {}),
            pendingLocalCreation: false,
            creationPreviewOnly: false,
          });
          if (epochBeforeCreate === epochAfterCreate) {
            seedOutboxSessionHandoff({
              accountKey: owner.accountKey,
              deviceId: currentRecord.deviceId,
              sessionId: currentRecord.item.sessionId,
              clientId: currentRecord.item.clientId,
              connectionEpoch: epochAfterCreate,
              session: result.session,
            });
          }
        } else {
          const row = remoteSessionStore.getSessions()
            .find((session) => session.id === currentRecord.item.sessionId && session.deviceLinkDeviceId === currentRecord.deviceId);
          remoteSessionStore.applySessionPatch(currentRecord.deviceId, currentRecord.item.sessionId, {
            pendingLocalCreation: false,
            creationPreviewOnly: false,
            ...(row && row.source === undefined ? { source: null } : {}),
            ...(result.workDir ? { workingDir: result.workDir } : {}),
          });
        }
        return true;
      },
      afterHostSessionReady: async (record, updateRecord) => {
        let currentRecord = record;
        const wt = currentRecord.creation?.worktree;
        if (wt?.worktreeAccountId && wt.recoveryKey) {
          await forgetPendingPrecreatedWorktree(wt.worktreeAccountId, {
            sessionId: currentRecord.item.sessionId,
            recoveryKey: wt.recoveryKey,
            ...(wt.createdAt !== undefined ? { createdAt: wt.createdAt } : {}),
          }).catch(() => undefined);
        }
        const modelRoute = currentRecord.creation?.modelRoute;
        if (modelRoute?.resolvedResult && !modelRoute.applied) {
          const note = buildHostModelGroupRouteNote(
            modelRoute.resolvedResult,
            modelRoute.keptModelName,
            i18n.t,
            i18n.resolvedLanguage ?? i18n.language,
            (agentDeviceId) => remoteSessionStore.getDeviceIdentity().find((device) => device.deviceId === agentDeviceId)?.name
              ?? i18n.t('models.modelGroups.anotherDevice'),
          );
          await applyHostModelGroupResult(
            maker(currentRecord),
            currentRecord.item.sessionId,
            modelRoute.routeId,
            modelRoute.resolvedResult,
            note,
            modelRoute.taskEffort
              ? { taskEffort: true, taskEffortLevel: modelRoute.taskEffort }
              : undefined,
          ).catch(() => undefined);
          currentRecord = await updateRecord({
            creation: {
              ...currentRecord.creation!,
              modelRoute: { ...modelRoute, applied: true },
            },
          });
        }
        const orcaEnable = currentRecord.creation?.orcaEnable;
        if (orcaEnable && !currentRecord.creation?.collabApplied) {
          try {
            await enableOrcaTeam(maker(currentRecord), currentRecord.item.sessionId, orcaEnable);
          } catch (error) {
            rememberOrcaStartFailure(
              currentRecord.item.sessionId,
              describeOrcaError(error, null),
            );
          }
          await updateRecord({
            creation: {
              ...currentRecord.creation!,
              collabApplied: true,
            },
          });
        }
      },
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
        if (durableTasks.get(key) !== epoch) return undefined;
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
      staleClearBoundary: (error) =>
        formatRemoteError(error).includes("REMOTE_OPTIMISTIC_INPUT_CLEARED"),
      trace: (event, fields) => mobileDebugLog("debug", "device-link", event, {
        ...fields, appState: AppState.currentState,
      }),
      session: (r) => maker(r).getSession(r.item.sessionId),
      bindProjection: (r) => {
        const apply = bindOutboxProjection(
          remoteSessionStore, r.item.sessionId, () => connectionEpochFor(r.deviceId),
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
        if (!session?.workingDir)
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
      upload: (r, upload) => uploadRetainedAttachment(r, upload, () => latest.current.auth.getAccessToken(),
        () => isCurrent() && mobileDurableOutbox.getSnapshot().includes(r)),
      onHandedOff: endNewSessionBackgroundDelivery,
      validateResource: async (r, ref) => {
        await latest.current.link.openLink(r.deviceId);
        guard();
        await validateOutboxResourceBinding(invokeOwned(r), r.deviceId, r.item.sessionId, ref, i18n.language);
        guard();
      },
      // A later projection can confirm delivery even if the enqueue reply was lost.
      accepted: async (record) => {
        endOutboxBackgroundSend(record);
      },
      enqueue: async (r, preSend, onRequestWritten) => {
        const projection = await maker(r, preSend ? { preSend, onRequestWritten } : undefined).input.enqueue(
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
        // An automatic first-message delivery must not undo a later archive.
        if (r.creation) return projection;
        // 电脑已接收这条消息(离线时是重连后才送达):在已归档任务里发消息即取消归档。
        // 绑账号归属而不绑这条待发记录:消息对账后记录会被清走,取消归档不能随之失效。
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
        const apply = unsentGeneration ? bindOutboxProjection(
          remoteSessionStore, r.item.sessionId, () => connectionEpochFor(r.deviceId),
        ) : undefined;
        const result = await invokeOwned(r)<{
          inputDeliveryCancelled?: boolean;
        } & InputProjection>(r.deviceId, "maker:input:remove", [
          r.item.sessionId,
          unsentGeneration ? null : r.item.clientId,
          unsentGeneration ? { unsentInput: { action: 'delete', clientId: r.item.clientId, generation: unsentGeneration } }
            : { durableDelivery: true },
        ]);
        if (apply && isCurrent()) apply(result);
        return result.inputDeliveryCancelled === true;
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
    let scheduled = false;
    const run = () => {
      if (scheduled || !isCurrent()) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!isCurrent()) return;
        messageLeases.refresh();
        // User cancellation can settle a record outside the delivery runner.
        for (const record of mobileDurableOutbox.getSnapshot()) {
          if (record.cleanupOutcome === "cancelled") {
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
        // New file copies await this same sweep in retainOutboxFile.
        void initializeOutboxFiles().catch(() => undefined);
        run();
      })
      .catch(() => {
        if (isCurrent()) Alert.alert(i18n.t("session.outbox.restoreFailed"));
      });
    const off = subscribeNewSessionCreationTasks(run, "delivery");
    const offSessions = remoteSessionStore.subscribe(run);
    const wakeAndRun = () => {
      delivery.wake();
      run();
    };
    const offUnresponsive = unresponsiveDevicesStore.subscribe(wakeAndRun);
    const offNetwork = localNetworkStore.subscribe(wakeAndRun);
    const timer = setInterval(run, 2_000);
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        delivery.wake();
        run();
      }
    });
    return () => {
      active = false;
      delivery.stop();
      if (runnerRef.current === delivery) runnerRef.current = null;
      off();
      offSessions();
      offUnresponsive();
      offNetwork();
      clearOutboxSessionHandoffs();
      clearInterval(timer);
      appState.remove();
      messageLeases.dispose();
    };
  }, [accountId, owner]);
  // Remember texts still on the way when the user leaves, including one saved
  // just after Home from the editor's hidden snapshot.
  useEffect(() => {
    const sync = () => syncOutboxLeftInBackground(getCurrentMobileOutboxRecords(), AppState.currentState === "background");
    sync();
    const off = mobileDurableOutbox.subscribe(sync);
    const appState = AppState.addEventListener("change", sync);
    return () => {
      off();
      appState.remove();
    };
  }, [accountId, owner]);
  useEffect(() => {
    runnerRef.current?.wake();
    void runnerRef.current?.run().catch(() => undefined);
  }, [link.status, link.connectionEpoch, link.presenceVersion, link.getConnectionState]);
  return null;
}
