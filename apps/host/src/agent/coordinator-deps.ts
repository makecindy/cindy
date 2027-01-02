import type { AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import { resolveAgentSessionReadHint, type AgentSessionReadHint } from '@cindy/maker-shared/agent-input-projection';
import { queuedSendClientIds, retainQueuedBatchCallbacks } from '../../../desktop/src/main/maker-ipc/queuedTurnBatch.js';
import { AcceptedCallbackDispatchCancelled } from '../../../desktop/src/main/maker-ipc/acceptedCallbackRunner.js';
import { isPluginTargetDeliveryAuthorizationError } from '../../../desktop/src/main/cindy-brain/pluginTargetSlot.js';
import type { HostOrca } from './orca.js';
import type { AgentInputCoordinator, AgentInputCoordinatorDeps } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { discardPeerInboxQueuedInput } from '../../../desktop/src/main/peer-inbox/peerInboxTurn.js';
import { isAutomaticInputOriginKind, isOrcaPeerDeliveryItem, resolveOrcaPeerHostNoticeClientId, shouldTouchInputActivity, type AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { parseOrcaRemoteLead } from '../../../desktop/src/shared/orcaRemoteWorker.ts';
import { hydrateQueuedAgentReferences } from '../../../desktop/src/main/maker-ipc/agentInputReferences.ts';
import {
  clearSessionTurnInboxPolicyForPendingTurn,
  commitSessionTurnInboxPolicyReset,
  rollbackSessionTurnInboxPolicyForPendingTurn,
} from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { runSchedulerQueuedPreparation } from '../../../desktop/src/main/maker-ipc/schedulerQueuedPreparation.ts';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { toDesktopSessionDispatchOutcome } from '../../../desktop/src/main/maker-host/send-outcome.ts';
import type { createQueuedAcceptedCallbacks } from '../../../desktop/src/main/maker-ipc/queuedAcceptedCallbacks.ts';
import type { QueuedAttachmentOwnershipRegistry } from '../../../desktop/src/main/maker-ipc/queuedAttachmentOwnership.ts';
import { prepareQueuedPromptSnapshot, type createSchedulerQueueBridge, type SchedulerQueuedPromptObserver } from '../../../desktop/src/main/maker-ipc/schedulerQueueBridge.ts';
import {
  notifyRecordedTaskActionDispatchRejected,
  settleTaskActionInput,
  TaskActionAuthorizationError,
} from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.ts';
import { getPendingSessionRuntimeMutation } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts';
import { createRestoredLocalTaskActionDeliveryGuard } from '../../../desktop/src/main/maker-ipc/taskActionHost.ts';
import { snapshotLoadedDbClient } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { publishUiSessionIntervention } from '../../../desktop/src/main/maker-ipc/uiContinuationSignal.ts';
import type { HostAutoResume } from './auto-resume.ts';
import type { TurnNotificationRegistry } from '../../../desktop/src/main/maker-ipc/turnNotificationState.ts';
import { sessionHostProjectKey } from '../../../desktop/src/main/projectNotificationMuteStore.ts';
import { explicitPorts } from './explicit-ports.ts';
import { isDeviceAgentTask } from './send-preflight.ts';
import { assertSshQueuedInput } from '../ssh/task-dispatch.ts';
import { isOrcaPeerCollabEnabled } from '../../../desktop/src/main/maker-ipc/orcaPeerCollabMode.ts';

type Deps = AgentInputCoordinatorDeps;
type LiveSession = {
  instanceId?: string;
  agentKind?: string;
  workDir?: string | null;
  remoteHostId?: string | null;
  sessionReadHint?: AgentSessionReadHint;
  hasAcceptedMcpServer?(name: string): boolean | undefined;
  capabilities?: { sameTurnSteer?: { supported: boolean } };
  isTurnRunning?(): boolean;
  isAwaitingBackgroundTasks?(): boolean;
  getTurnGeneration?(): number | null;
  getObservedCurrentTurnTerminal?(): ReturnType<NonNullable<Deps['getObservedCurrentTurnTerminal']>>;
};

export interface HostPluginTaskLifecycleHooks {
  onAccepted(
    sessionId: string,
    item: AgentInputQueuedMessage,
    execution: { instanceId: string; generation: number },
  ): Promise<void>;
  onDiscarded(
    sessionId: string,
    item: AgentInputQueuedMessage,
    status: 'cancelled' | 'failed',
  ): void;
  onSettled(
    sessionId: string,
    execution: { instanceId: string; generation: number },
    outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted',
    outputMessageId: string | undefined,
  ): void;
  onTargetAccepted?(
    sessionId: string,
    item: AgentInputQueuedMessage,
    execution: { instanceId: string; generation: number },
  ): Promise<void>;
}

export interface HostCoordinatorQueueDeps {
  getOrca?: () => HostOrca | null;
  isOrcaPeerCollabEnabled?: () => boolean;
  getLocalDeviceId?(): string | null;
  getTaskRuntimePlugins?(): Pick<Deps, 'screenUserMessage' | 'onUserMessageBlocked' | 'onUserMessageRewritten'> | null;
  getMaker(): {
    getSession(sessionId: string): LiveSession | undefined;
    getAgentAuthState?(agentKind: 'codex', options?: { retrySharedLink?: boolean }): Promise<{ authenticated: boolean; authSource?: string; [key: string]: unknown }>;
  } | null | undefined;
  readSession(sessionId: string): Promise<{
    sdkSessionId?: string | null;
    workingDir?: string | null;
    projectDir?: string | null;
    workspaceKind?: string | null;
    companion?: { taskProjectDir?: string | null } | null;
    orcaRole?: string | null;
    orcaRemoteLead?: string | null;
    source?: string | null;
    agentDeviceId?: string | null;
    providerId?: string | null;
    remoteHostId?: string | null;
    status?: string | null;
  }>;
  groupDeviceMember?(sessionId: string, row: { providerId?: string | null; agentDeviceId?: string | null;
    remoteHostId?: string | null; status?: string | null }): boolean;
  persistMessage?: Deps['createUserMessage'];
  touchUserSend?: Deps['touchUserSend'];
  interactions?: { pending(sessionId: string): unknown[] | undefined; hasPendingBlocking?(sessionId: string): boolean } | null;
  hasAssistantProgressAfter?: Deps['hasAssistantProgressAfter'];
  getRecoveryContextSnapshot?: Deps['getRecoveryContextSnapshot'];
  hasPendingCredentialSwitch?: Deps['hasPendingCredentialSwitch'];
  hasPendingAgentSwitch?: (sessionId: string) => boolean;
  rewindPersistedUserMessageAfterClear?: Deps['rewindPersistedUserMessageAfterClear'];
  loadQueueSnapshot?: Deps['loadQueueSnapshot'];
  loadClearBoundary?: Deps['loadClearBoundary'];
  getPersistedClientIds?: Deps['getPersistedClientIds'];
  readPersistedInputReceipts?: Deps['readPersistedInputReceipts'];
  resolveSessionReferences?: Deps['resolveSessionReferences'];
  supersedeRetriedUserTurn?: Deps['supersedeRetriedUserTurn'];
  touchSessionActivity?: (sessionId: string, atMs?: number, skipActiveGoal?: boolean, cause?: 'automatic-input') => Promise<void>;
  readModelGroupAutoSwitchMode?: (
    sessionId: string,
    createOpts: { agentKind?: string | null; providerId?: string | null; model?: string | null },
  ) => Promise<'enabled' | 'disabled' | null>;
}

export interface HostCoordinatorExecutor {
  send: Deps['sendToAgent'];
  steer: Deps['steerToAgent'];
  abort(sessionId: string, exclusiveReservation?: undefined, allowProfileHold?: false, assertAuthority?: () => void): Promise<void>;
  closeRuntime(sessionId: string): Promise<unknown>;
  isRunning(sessionId: string): boolean;
  isSettling(sessionId: string): boolean;
  reconcileIdle: NonNullable<Deps['reconcileTurnIdle']>;
  beforeDispatchUserTurn(
    ...args: [...Parameters<NonNullable<Deps['beforeDispatchUserTurn']>>,
      (snapshots: Parameters<typeof prepareQueuedPromptSnapshot>[0]) => Promise<void>]
  ): ReturnType<NonNullable<Deps['beforeDispatchUserTurn']>>;
  onUndispatchedUserTurn: NonNullable<Deps['onUndispatchedUserTurn']>;
  persistTerminalSendError(
    sessionId: string, message: string, inputClientId?: string, actionRequired?: AcpActionRequiredDetails, reason?: string,
  ):
    ReturnType<NonNullable<Deps['persistTerminalSendError']>>;
  autoResumeHistory(sessionId: string): { getLastAssistantTranscriptUuid(sessionId: string): string | undefined };
  onPersistedSendRejected(sessionId: string, message: string): void;
}

export interface HostCoordinatorContext {
  pluginTaskLifecycle?: () => HostPluginTaskLifecycleHooks | null;
  deps: HostCoordinatorQueueDeps & { maintenance?: Pick<import('../maintenance-drain.js').MaintenanceDrain, 'closed' | 'assertAccepting'> };
  executor: HostCoordinatorExecutor;
  coordinator(): AgentInputCoordinator;
  scheduleBridge(): Pick<ReturnType<typeof createSchedulerQueueBridge>, 'onPersistedSendRejected' | 'recoverySourceClientId' | 'modelFallbackAllowed' | 'rejectStartup'>;
  assertCurrent(): void;
  withSshDispatch?(createOpts: unknown, send: () => ReturnType<Deps['sendToAgent']>): ReturnType<Deps['sendToAgent']>;
  withGroupDispatch?(id: string, clientId: string | undefined, autoResume: boolean, send: () => ReturnType<Deps['sendToAgent']>): ReturnType<Deps['sendToAgent']>;
  onGroupDispatchRejected?(id: string, item: AgentInputQueuedMessage, error?: string, queueHead?: boolean): void;
  mayStartQueuedDispatch(id: string): boolean;
  assertQueuedDispatchAllowed?(id: string): void;
  noteAborting(sessionId: string, aborting: Promise<void>): void;
  publish: Deps['emitProjection'];
  publishAuthStateChanged?(payload: Record<string, unknown>): void;
  groupRecovery?: {
    afterProjection(sessionId: string): void;
    providerGroupSwitchCandidate?: Deps['providerGroupSwitchCandidate'];
    onUsageLimitedTurnError?: Deps['onUsageLimitedTurnError'];
    onNetworkRecoverableError?: Deps['onNetworkRecoverableError'];
    onUserAction?(sessionId: string): void;
    onSchedulerQueueHeadRetryClaim?: Deps['onSchedulerQueueHeadRetryClaim'];
    onAutoUiRetry?(sessionId: string, clientId: string): void;
    onDispatchedRetry?(sessionId: string, item: AgentInputQueuedMessage): void;
  } | null;
  persist: NonNullable<Deps['persistQueueSnapshot']>;
  flushed: NonNullable<Deps['awaitQueuePersistence']>;
  loadQueueSnapshot: Deps['loadQueueSnapshot'];
  restoreQueueAttachments: Deps['restoreQueueAttachments'];
  sealDiscardedInput(sessionId: string, item: AgentInputQueuedMessage): Promise<string[]> | void;
  afterSnapshot(sessionId: string, action: () => unknown): void;
  attachmentOwnership: QueuedAttachmentOwnershipRegistry;
  acceptedCallbacks: ReturnType<typeof createQueuedAcceptedCallbacks>;
  schedulePreparations: Parameters<typeof runSchedulerQueuedPreparation>[1];
  scheduleDiscardWatchers: Map<string, SchedulerQueuedPromptObserver>;
  autoResume: HostAutoResume;
  rollover(): { cancelRecovery(sessionId: string): void } | null | undefined;
  markModelGroupInput?(createOpts: object, mode: 'enabled' | 'disabled' | null): void;
  workerInputs?: WeakSet<object>;
  remoteStartupRecovery?: AgentInputCoordinatorDeps['remoteStartupRecovery'];
  turnNotificationRegistry?: TurnNotificationRegistry;
  noteQuietArchiveUserAction(id: string): void;
  takeQuietHandoff(id: string, item: AgentInputQueuedMessage): (() => boolean) | undefined;
}

const makerKind = (kind: string | undefined) => kind === 'cc' ? 'claude-code' : kind;

type HostCoordinatorDeps = Omit<AgentInputCoordinatorDeps, 'abortSession'> & {
  abortSession(sessionId: string, assertAuthority?: () => void): Promise<void>;
};

export function hostCoordinatorDeps(ctx: HostCoordinatorContext): HostCoordinatorDeps {
  const { deps, executor } = ctx;
  const failWaitingScheduledRun = (id: string) => {
    const coordinator = ctx.coordinator();
    const { schedulerAutoResume } = ctx.autoResume;
    const startupRetryInFlight = !coordinator.getProjection(id).recovery && !coordinator.hasActiveDispatchedTurn(id)
      && coordinator.hasQueuedItemWhere(id, item => !item.autoResume && item.origin?.kind === 'scheduler'
        && !!item.origin.runId && schedulerAutoResume.isPending(id, item.origin.runId));
    if (!startupRetryInFlight) schedulerAutoResume.fail(id);
  };
  const finalizeUndispatchedClaimedRetry = (id: string, item: AgentInputQueuedMessage, disposition: 'cancelled' | 'failed') =>
    disposition === 'failed'
      ? ctx.autoResume.autoResumeBookkeeping.surfaceSuppressedErrorForRetry(id, item.clientId)
      : ctx.autoResume.autoResumeBookkeeping.flushSuppressedErrorForRetry(id, item.clientId);
  const assertQueuedDispatch = (id: string) => {
    if (ctx.assertQueuedDispatchAllowed) {
      ctx.assertQueuedDispatchAllowed(id);
      return;
    }
    ctx.assertCurrent();
    if (!ctx.mayStartQueuedDispatch(id)) throw new Error('The service is not accepting new input');
  };
  return explicitPorts<HostCoordinatorDeps>({
    now: Date.now,
    assertNewInputAccepted: deps.maintenance?.assertAccepting,
    remoteAutoBridgeWake: undefined,
    mayStartQueuedDispatch: id => !deps.maintenance?.closed && ctx.mayStartQueuedDispatch(id),
    async assertQueuedOrcaAuthority(id, item) {
      if (!ctx.mayStartQueuedDispatch(id)) throw new Error('The service is not accepting new input');
      if (item.origin?.kind === 'orca') await deps.getOrca?.()?.assertQueuedExecution(id, item.origin, item);
    },
    sendToAgent: async (id, message, createOpts, sendOpts) => {
      const clientId = sendOpts.persistUserMessage?.clientId;
      const prepares = !!clientId && ctx.schedulePreparations.has(clientId);
      let remoteDeviceId = null as string | null;
      const deliver = async (): ReturnType<Deps['sendToAgent']> => {
        if (prepares && sendOpts.signal?.aborted)
          return toDesktopSessionDispatchOutcome({ accepted: false, reason: 'cancelled-before-dispatch' },
            { source: 'host', context: `SEND/${id}/before-preparation` });
        if (prepares && deps.getMaker()?.getSession(id)?.isTurnRunning?.() === true)
          return { kind: 'host-send', accepted: false, code: 'SESSION_RUNNING', message: `Session ${id} is already running a turn` };
        await runSchedulerQueuedPreparation(clientId, ctx.schedulePreparations,
          () => { ctx.scheduleDiscardWatchers.delete(clientId as string); ctx.acceptedCallbacks.discard(clientId as string); });
        assertQueuedDispatch(id);
        if (createOpts && typeof createOpts === 'object') {
          if (ctx.workerInputs || ctx.remoteStartupRecovery) {
            const row = await deps.readSession(id).catch(() => null);
            if (ctx.workerInputs) {
              if (row?.orcaRole === 'worker' || parseOrcaRemoteLead(row?.orcaRemoteLead)) ctx.workerInputs.add(createOpts);
              else ctx.workerInputs.delete(createOpts);
            }
            if (ctx.remoteStartupRecovery && row && (isDeviceAgentTask(row) || deps.groupDeviceMember?.(id, row) === true) && typeof row.agentDeviceId === 'string' && row.agentDeviceId.length > 0) {
              remoteDeviceId = row.agentDeviceId;
            }
          }
          if (deps.readModelGroupAutoSwitchMode) {
            const mode = await deps.readModelGroupAutoSwitchMode(id, createOpts as { agentKind?: string | null; providerId?: string | null; model?: string | null }).catch(() => null);
            ctx.markModelGroupInput?.(createOpts, mode);
          }
        }
        assertQueuedDispatch(id);
        const dispatch = () => executor.send(id, message, createOpts, { ...sendOpts, skipArchivedRestore: true });
        const send = () => ctx.withSshDispatch ? ctx.withSshDispatch(createOpts, dispatch) : dispatch();
        return ctx.withGroupDispatch ? ctx.withGroupDispatch(id, clientId, sendOpts.persistUserMessage?.autoResume === true, send) : send();
      };
      try {
        let result = await (prepares ? withSendToSessionLock(id, deliver, () => 'scheduler-queued-preparation') : deliver());
        if (
          remoteDeviceId
          && result.kind === 'host-send'
          && result.code === 'LAZY_CREATE_FAILED'
          && !result.remoteAgentDeviceId
        ) {
          result = { ...result, remoteAgentDeviceId: remoteDeviceId };
        }
        await ctx.acceptedCallbacks.settle(id, sendOpts, result);
        await deps.getOrca?.()?.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback(id, sendOpts, result);
        return result;
      } catch (error) {
        const ids = queuedSendClientIds(sendOpts);
        for (const clientId of ids.reverse()) {
          await ctx.acceptedCallbacks.rollback(id, clientId, retainQueuedBatchCallbacks(sendOpts, error));
          await deps.getOrca?.()?.dispatcher.rollbackQueuedOrcaInterAgentAcceptedCallback(id, clientId, retainQueuedBatchCallbacks(sendOpts, error));
        }
        throw error;
      }
    },
    steerToAgent: executor.steer,
    abortSession: (id, assertAuthority) => {
      ctx.autoResume.resetForExplicitStop(id);
      const promise = executor.abort(id, undefined, false, assertAuthority);
      ctx.noteAborting(id, promise);
      return promise;
    },
    isTurnRunning: id => executor.isRunning(id),
    isLiveTurnRunning: id => executor.isSettling(id) ? undefined : deps.getMaker()?.getSession(id)?.isTurnRunning?.(),
    isLiveSessionPresent: id => !!deps.getMaker()?.getSession(id),
    supportsSameTurnSteer: id => deps.getMaker()?.getSession(id)?.capabilities?.sameTurnSteer?.supported ?? null,
    isAwaitingBackgroundTasks: id => getPendingSessionRuntimeMutation(id) === null
      && deps.getMaker()?.getSession(id)?.isAwaitingBackgroundTasks?.() === true,
    hasPendingAgentSwitch: id => deps.hasPendingAgentSwitch?.(id) === true,
    getTurnGeneration: id => deps.getMaker()?.getSession(id)?.getTurnGeneration?.() ?? null,
    getTurnSessionIdentity: id => (deps.getMaker()?.getSession(id) as object | undefined) ?? null,
    closeSessionForRebuild: async id => { await executor.closeRuntime(id); },
    retryCodexSharedAuthLink: async () => {
      const state = await deps.getMaker()?.getAgentAuthState?.('codex', { retrySharedLink: true });
      if (state?.authenticated && state.authSource === 'oauth') {
        ctx.publishAuthStateChanged?.({ agentKind: 'codex', ...state });
      }
    },
    getObservedCurrentTurnTerminal: id => deps.getMaker()?.getSession(id)?.getObservedCurrentTurnTerminal?.(),
    reconcileTurnIdle: executor.reconcileIdle,
    getAgentKind: id => (makerKind(deps.getMaker()?.getSession(id)?.agentKind) ?? null) as ReturnType<Deps['getAgentKind']>,
    getSdkSessionId: async id => (await deps.readSession(id)).sdkSessionId || undefined,
    hasAssistantProgressAfter: deps.hasAssistantProgressAfter,
    getRecoveryContextSnapshot: deps.getRecoveryContextSnapshot,
    hasPendingInteraction: id => deps.interactions?.hasPendingBlocking
      ? deps.interactions.hasPendingBlocking(id)
      : (deps.interactions?.pending(id)?.length ?? 0) > 0,
    hasPendingCredentialSwitch: deps.hasPendingCredentialSwitch,
    rewindPersistedUserMessageAfterClear: deps.rewindPersistedUserMessageAfterClear
      ? async (id, clientId, options) => {
        await deps.rewindPersistedUserMessageAfterClear!(id, clientId, options);
        await rollbackSessionTurnInboxPolicyForPendingTurn(id, clientId);
      }
      : undefined,
    createUserMessage: ctx.autoResume.createUserMessage,
    touchUserSend: deps.touchUserSend ?? (async () => {}) as unknown as Deps['touchUserSend'],
    emitProjection: ctx.groupRecovery
      ? projection => { ctx.publish(projection); ctx.groupRecovery!.afterProjection(projection.sessionId); }
      : ctx.publish,
    persistQueueSnapshot: ctx.persist,
    awaitQueuePersistence: ctx.flushed,
    loadQueueSnapshot: ctx.loadQueueSnapshot,
    getQueueAttachmentReceipts: (id, clientId) => ctx.attachmentOwnership.getCurrentReceipts(id, clientId),
    restoreQueueAttachments: ctx.restoreQueueAttachments,
    restoreLocalTaskActionGuard: (id, _item, auth, loadedSnapshot) =>
      createRestoredLocalTaskActionDeliveryGuard(id, auth, {
        getSenderClearBoundaryMs: (senderSessionId) => ctx.coordinator().getClearBoundaryMs(senderSessionId),
        expectedDb: snapshotLoadedDbClient(loadedSnapshot),
        assertHostOwnerCurrent: () => {
          try {
            ctx.assertCurrent();
          } catch {
            throw new TaskActionAuthorizationError('The active account changed.');
          }
        },
      }),
    loadClearBoundary: deps.loadClearBoundary,
    getPersistedClientIds: deps.getPersistedClientIds,
    readPersistedInputReceipts: deps.readPersistedInputReceipts,
    verifyRestoredPeerQueueItems: (id, items) => {
      const hub = deps.getOrca?.()?.peerCollabHub;
      return hub ? hub.verifyRestoredPeerQueueItems(id, items) : Promise.resolve(new Map());
    },
    validatePeerDequeue: (id, item, mode) => {
      const hub = deps.getOrca?.()?.peerCollabHub;
      return hub ? hub.validatePeerDequeue(id, item, mode) : Promise.resolve({ action: 'allow' as const });
    },
    onUserMessagePersisting: (id, item) => ctx.attachmentOwnership.markPersistenceStarted(id, item.clientId),
    onUserMessagePersisted: (id, item) => { void ctx.attachmentOwnership.settleDurable(id, item.clientId); },
    onUserMessagePersistenceFailed: (id, item, options) => {
      ctx.afterSnapshot(id, () => ctx.attachmentOwnership.markPersistenceFailed(id, item.clientId, options));
    },
    beforeDispatchUserTurn: (id, item, signal) => {
      ctx.autoResume.autoResumeBookkeeping.markReplacementDispatching(id, item.clientId);
      return executor.beforeDispatchUserTurn(id, item, signal,
        snapshots => prepareQueuedPromptSnapshot(snapshots, ctx.scheduleDiscardWatchers, id, item, signal));
    },
    onRetryUndispatchedUserTurn: (id, item) => executor.onUndispatchedUserTurn(id, item, 'cancelled'),
    onRecordedDispatchRejected: notifyRecordedTaskActionDispatchRejected,
    onUndispatchedUserTurn: (id, item, disposition, error) => {
      if (disposition === 'cancelled') void rollbackSessionTurnInboxPolicyForPendingTurn(id, item.clientId);
      executor.onUndispatchedUserTurn(id, item, disposition);
      if (item.clientId.startsWith('plugin-task:')) {
        ctx.pluginTaskLifecycle?.()?.onDiscarded(id, item, disposition === 'failed' ? 'failed' : 'cancelled');
      }
      if (disposition === 'failed') ctx.onGroupDispatchRejected?.(id, item, error);
      ctx.autoResume.autoResumeBookkeeping.rollbackReplacementPreview(id, item.clientId);
      const autoResume = item.autoResume === true;
      if (autoResume) ctx.autoResume.settleUndispatchedInterruptedAutoResume(id, item);
      finalizeUndispatchedClaimedRetry(id, item, disposition);
      if (!autoResume) ctx.autoResume.settleUndispatchedInterruptedAutoResume(id, item);
    },
    resolveSessionReferences: deps.resolveSessionReferences,
    assertQueuedInputAdmissible: assertSshQueuedInput,
    refreshAgentReferencesBeforeDispatch: async (item: AgentInputQueuedMessage) => {
      if (item.createOpts.remoteHostId) return;
      const refreshed = await hydrateQueuedAgentReferences(item, {
        isSessionTurnRunning: target => deps.getMaker()?.getSession(target)?.isTurnRunning?.() ?? false,
        messageLinkDevice: () => ({ own: [deps.getLocalDeviceId?.()] }),
      });
      Object.assign(item, refreshed);
      if (refreshed.agentReferences === undefined) delete item.agentReferences;
    },
    supersedeRetriedUserTurn: deps.supersedeRetriedUserTurn,
    persistTerminalSendError: (id, message, attemptToken, actionRequired, reason) => {
      if (attemptToken !== undefined) {
        ctx.autoResume.autoResumeBookkeeping.stashSuppressedError(id, { message }, attemptToken);
        return;
      }
      const recovery = ctx.coordinator().getProjection(id).recovery;
      const inputClientId = recovery?.kind === 'active-turn' ? recovery.item?.clientId : undefined;
      return executor.persistTerminalSendError(id, message, inputClientId, actionRequired, reason);
    },
    onPersistedSendRejected: (id, message, item, recovering) => {
      ctx.scheduleBridge().onPersistedSendRejected(id, message, item, recovering);
      executor.onPersistedSendRejected(id, message);
    },
    getSchedulerRunSignal: undefined,
    onAcceptedQueuedMessage: async (id, item, restoredFromSnapshot) => {
      ctx.schedulePreparations.delete(item.clientId);
      ctx.scheduleDiscardWatchers.delete(item.clientId);
      const liveSession = deps.getMaker()?.getSession?.(id);
      if (item.clientId.startsWith('plugin-target:')) {
        const hooks = ctx.pluginTaskLifecycle?.();
        const generation = liveSession?.getTurnGeneration?.();
        const execution = liveSession?.instanceId && typeof generation === 'number'
          ? { instanceId: liveSession.instanceId, generation } : null;
        if (!hooks?.onTargetAccepted || !execution) {
          throw new AcceptedCallbackDispatchCancelled('Plugin target delivery is no longer authorized');
        }
        await hooks.onTargetAccepted(id, item, execution).catch((error) => {
          if (isPluginTargetDeliveryAuthorizationError(error)) {
            throw new AcceptedCallbackDispatchCancelled('Plugin target delivery is no longer authorized');
          }
          throw error;
        });
      }
      const projectMembership = ctx.turnNotificationRegistry ? await deps.readSession(id).catch(() => null) : null;
      const userActionsUnchanged = restoredFromSnapshot ? undefined : ctx.takeQuietHandoff(id, item);
      const trustedHandoff = userActionsUnchanged?.() === true;
      const workerReport = !restoredFromSnapshot && item.origin?.kind === 'orca' && item.orcaReportDelivery !== undefined;
      const policy = item.quietArchiveOnSilentComplete;
      const quietArchive = policy?.createdForSilentDispatch && policy.priorArchivedAt == null
        ? (trustedHandoff ? { ...policy, userActionsUnchanged } : undefined)
        : policy;
      ctx.turnNotificationRegistry?.beginTurn(id, {
        mode: item.silent === true ? 'silent' : 'notify',
        presetSilent: item.silent === true,
        projectKey: sessionHostProjectKey(projectMembership ?? {
          workingDir: item.workingDir ?? item.createOpts?.workingDir ?? liveSession?.workDir ?? null,
          remoteHostId: item.createOpts?.remoteHostId ?? liveSession?.remoteHostId ?? null,
        }),
        clientId: item.clientId,
        quietArchive,
        preserveExistingForAutoResume: item.autoResume === true,
        queuedInput: trustedHandoff || workerReport ? item : undefined,
      });
      const recoverySourceId = ctx.scheduleBridge().recoverySourceClientId(id, item);
      await ctx.acceptedCallbacks.run(id, item, recoverySourceId);
      await deps.getOrca?.()?.dispatcher.runQueuedOrcaInterAgentAcceptedCallback(id, item, restoredFromSnapshot, recoverySourceId);
      if (item.clientId.startsWith('plugin-task:') && item.sourcePlugin) {
        const hooks = ctx.pluginTaskLifecycle?.();
        const generation = liveSession?.getTurnGeneration?.();
        if (!hooks || !liveSession?.instanceId || typeof generation !== 'number' || restoredFromSnapshot) {
          throw new Error('Plugin task authorization is no longer active');
        }
        await hooks.onAccepted(id, item, { instanceId: liveSession.instanceId, generation });
      }
      if (item.silent !== true && item.autoResume !== true) {
        void clearSessionTurnInboxPolicyForPendingTurn(id, item.clientId);
      }
    },
    transferQueueAttachments: (id, from, to) => {
      ctx.attachmentOwnership.transferCurrent(id, from, to);
      const owner = ctx.attachmentOwnership.getCurrentOwnerId(id, to);
      if (owner) ctx.afterSnapshot(id, () => ctx.attachmentOwnership.markDurable(id, to, owner));
    },
    onDiscardedQueuedMessage: (id, item, opts) => {
      if (item.peerInbox && !opts?.mergedInto && !opts?.admissionFailed) {
        discardPeerInboxQueuedInput(id, item.peerInbox, item.clientId);
      }
      const sealPeer = isOrcaPeerDeliveryItem(item) && !opts?.mergedInto && !opts?.admissionFailed;
      const sealPromise =
        sealPeer || ((item.durableDelivery === true || opts?.sealDelivery) && !opts?.mergedInto && !opts?.admissionFailed)
          ? ctx.sealDiscardedInput(id, item)
          : undefined;
      void settleTaskActionInput(item).catch(() => undefined);
      ctx.afterSnapshot(id, () => ctx.attachmentOwnership.discardClient(id, item.clientId));
      ctx.acceptedCallbacks.discard(item.clientId);
      deps.getOrca?.()?.discardQueued(id, item);
      if (!opts?.mergedInto && !opts?.admissionFailed) {
        const peerHub = deps.getOrca?.()?.peerCollabHub;
        if (peerHub) {
          if (sealPeer && sealPromise) {
            void Promise.resolve(sealPromise)
              .then((sealedIds) => {
                if (Array.isArray(sealedIds) && sealedIds.length > 0) {
                  return peerHub.reconcileDiscardedPeerMessage({ sessionId: id, item, messageIds: sealedIds });
                }
              })
              .catch(() => undefined);
          }
          void peerHub.reconcileDiscardedReviewNotice({ sessionId: id, item }).catch(() => undefined);
        }
      }
      ctx.schedulePreparations.delete(item.clientId);
      const discarded = ctx.scheduleDiscardWatchers.get(item.clientId);
      ctx.scheduleDiscardWatchers.delete(item.clientId);
      const autoResume = item.autoResume === true;
      if (autoResume) ctx.autoResume.settleUndispatchedInterruptedAutoResume(id, item);
      finalizeUndispatchedClaimedRetry(id, item, 'cancelled');
      if (!autoResume) ctx.autoResume.settleUndispatchedInterruptedAutoResume(id, item);
      if (!opts?.mergedInto && item.clientId.startsWith('plugin-task:')) {
        ctx.pluginTaskLifecycle?.()?.onDiscarded(id, item, opts?.admissionFailed ? 'failed' : 'cancelled');
      }
      discarded?.onDiscarded();
    },

    isResumableTurnErrorCandidate: ctx.autoResume.canRecoverTurn,
    claimExternalAutomaticRecovery: id =>
      ctx.autoResume.interruptedTurnAutoResumeGuard.claimExternalAutomaticRecovery(id).action === 'allow',
    onResumableTurnErrorDiscarded: ctx.autoResume.onResumableTurnErrorDiscarded,
    onResumableTurnError: ctx.autoResume.onResumableTurnError,
    remoteStartupRecovery: ctx.remoteStartupRecovery,
    onUnconfirmedAutoResumeTurn: ctx.autoResume.onUnconfirmedAutoResumeTurn,
    onRejectedUserTurn: (id, item) => {
      if (ctx.turnNotificationRegistry?.getActiveRecord(id)?.clientId === item.clientId) {
        ctx.turnNotificationRegistry.clearSession(id);
      }
      ctx.autoResume.onRejectedUserTurn(id, item);
    },
    onUndispatchedInputFailure: (id, item, error, location) => {
      if (location === 'queue-head' && item.toolsDisabled) ctx.onGroupDispatchRejected?.(id, item, error, true);
      if (item.origin?.kind === 'orca' && !item.orcaReportDelivery) {
        deps.getOrca?.()?.handleRejectedInput(id, item.clientId, error, location);
      }
    },
    onDispatchedUserTurn: async (id, item, preVendorDispatchAt, queueHeadAttemptToken) => {
      commitSessionTurnInboxPolicyReset(id, item.clientId);
      if (shouldTouchInputActivity(item, !!deps.touchUserSend)) {
        void deps.touchSessionActivity?.(id, preVendorDispatchAt, false, isAutomaticInputOriginKind(item.origin?.kind) ? 'automatic-input' : undefined);
      }
      void settleTaskActionInput(item).catch(() => undefined);
      if (isOrcaPeerDeliveryItem(item) || resolveOrcaPeerHostNoticeClientId(item) !== null) {
        await deps.getOrca?.()?.peerCollabHub.confirmPeerMessageDelivered({ sessionId: id, item, mode: 'turn' }).catch(() => undefined);
      }
      const attemptToken = ctx.autoResume.autoResumeAttemptToken(item);
      if (attemptToken !== null) ctx.autoResume.autoResumeBookkeeping.discardSuppressedError(id, attemptToken);
      if (queueHeadAttemptToken === undefined) ctx.groupRecovery?.onDispatchedRetry?.(id, item);
      const runToken = item.autoResume ? attemptToken : queueHeadAttemptToken;
      if (item.origin?.kind === 'scheduler' && item.origin.runId && runToken != null) {
        ctx.autoResume.schedulerAutoResume.settleDispatched(id, item.origin.runId, runToken);
      }
    },
    onSteerAccepted: async (id, item) => {
      if (shouldTouchInputActivity(item, !!deps.touchUserSend)) {
        void deps.touchSessionActivity?.(id, undefined, false, isAutomaticInputOriginKind(item.origin?.kind) ? 'automatic-input' : undefined);
      }
      void settleTaskActionInput(item).catch(() => undefined);
      deps.getOrca?.()?.dispatcher.discardQueuedOrcaInterAgentAcceptedCallback(item.clientId);
      if (isOrcaPeerDeliveryItem(item) || resolveOrcaPeerHostNoticeClientId(item) !== null) {
        await deps.getOrca?.()?.peerCollabHub.confirmPeerMessageDelivered({ sessionId: id, item, mode: 'steer' }).catch(() => undefined);
      }
    },
    onPeerSteerUncertain: async (id, item) => {
      if (isOrcaPeerDeliveryItem(item)) {
        await deps.getOrca?.()?.peerCollabHub.markPeerMessageUncertain({ sessionId: id, item }).catch(() => undefined);
      }
    },
    onPeerDeliveryUncertain: async (id, item) => {
      if (isOrcaPeerDeliveryItem(item) || resolveOrcaPeerHostNoticeClientId(item) !== null) {
        await deps.getOrca?.()?.peerCollabHub
          .markPeerMessageUncertain({
            sessionId: id,
            item,
            errorCode: 'DELIVERY_UNKNOWN',
            errorMessage: 'Peer turn dispatch outcome unknown',
          })
          .catch(() => undefined);
      }
    },
    onPeerSteerReconciled: async (id, item) => {
      if (isOrcaPeerDeliveryItem(item)) {
        await deps.getOrca?.()?.peerCollabHub.confirmPeerMessageDelivered({ sessionId: id, item, mode: 'reconcile' }).catch(() => undefined);
      }
    },
    onQueueRestored: (id) => {
      const peerHub = deps.getOrca?.()?.peerCollabHub;
      if (peerHub?.isEnabled()) void peerHub.notifyQueueSessionChanged(id).catch(() => undefined);
    },
    onPeerSteerReclaimed: async (id, item) => {
      if (isOrcaPeerDeliveryItem(item)) {
        await deps.getOrca?.()?.peerCollabHub.reclaimUnconsumedPeerSteer({ sessionId: id, item }).catch(() => undefined);
      }
    },
    onPeerDeliveryNotHandedOff: async (id, item) => {
      if (isOrcaPeerDeliveryItem(item)) {
        await deps.getOrca?.()?.peerCollabHub.reconcileUndispatchedPeerMessage({ sessionId: id, item }).catch(() => undefined);
      }
    },
    workerInputs: ctx.workerInputs,
    onUiRetry: (id, clientId, source, attemptToken) => {
      const bookkeeping = ctx.autoResume.autoResumeBookkeeping;
      if (source === 'auto') ctx.groupRecovery?.onAutoUiRetry?.(id, clientId);
      bookkeeping.claimSuppressedErrorForRetry(id, clientId, source);
      if (source === 'auto' && attemptToken !== undefined) bookkeeping.bindSuppressedErrorToClient(id, attemptToken, clientId);
      if (source === 'manual') {
        ctx.rollover()?.cancelRecovery(id);
        ctx.autoResume.schedulerAutoResume.fail(id);
        ctx.autoResume.silentStopAutoResumeGuard.noteUserSend(id);
        ctx.autoResume.interruptedTurnAutoResumeGuard.noteUserSend(id);
      }
    },
    onUserEnqueue: id => {
      ctx.rollover()?.cancelRecovery(id);
      ctx.autoResume.autoResumeBookkeeping.supersedeUnclaimedErrorForUserIntervention(id);
      failWaitingScheduledRun(id);
      publishUiSessionIntervention(id);
    },
    onAutomaticEnqueue: id => {
      ctx.rollover()?.cancelRecovery(id);
      ctx.autoResume.autoResumeBookkeeping.supersedeUnclaimedErrorForUserIntervention(id);
      failWaitingScheduledRun(id);
      publishUiSessionIntervention(id);
    },
    getLastAssistantTranscriptUuid: id => executor.autoResumeHistory(id).getLastAssistantTranscriptUuid(id),

    screenUserMessage: deps.getTaskRuntimePlugins
      ? (id, text, item) => deps.getTaskRuntimePlugins!()?.screenUserMessage?.(id, text, item) ?? Promise.resolve({ action: 'allow' })
      : undefined,
    onUserMessageBlocked: (...args) => deps.getTaskRuntimePlugins?.()?.onUserMessageBlocked?.(...args),
    onUserMessageRewritten: (...args) => deps.getTaskRuntimePlugins?.()?.onUserMessageRewritten?.(...args),

    canRestoreOrcaReport: (id, item) => deps.getOrca?.()?.canRestoreReport(id, item) ?? Promise.resolve(false),
    isOrcaPeerCollabEnabled: deps.isOrcaPeerCollabEnabled ?? isOrcaPeerCollabEnabled,
    sendToSessionHint: undefined,
    sessionReadHint: id => {
      const live = deps.getMaker()?.getSession(id);
      if (!live) return undefined;
      if (live.sessionReadHint !== undefined) return live.sessionReadHint;
      const agentKind = makerKind(live.agentKind);
      return resolveAgentSessionReadHint({
        agentKind,
        remoteHostId: live.remoteHostId,
        selfDeviceId: deps.getLocalDeviceId?.(),
        supportsRemote: false,
        supportsTaskDigest: false,
        hasHelperMcp: agentKind === 'acp'
          ? live.hasAcceptedMcpServer?.('cindy_helper') === true
          : undefined,
      });
    },
    onUsageLimitedTurnError: ctx.groupRecovery?.onUsageLimitedTurnError,
    onAutoResumeDispatchFailed: undefined,
    shouldHoldTurnForSleep: () => false,
    onNetworkRecoverableError: ctx.groupRecovery?.onNetworkRecoverableError,
    isScheduledQuotaInput: undefined,
    isSmartRoutedTurn: undefined,
    onScheduledStartupRejected: (id, item, message) => ctx.scheduleBridge().rejectStartup(id, item, message),
    scheduledModelFallbackAllowed: (id, item) => ctx.scheduleBridge().modelFallbackAllowed(id, item),
    onSchedulerQueueHeadRetryClaim: ctx.groupRecovery?.onSchedulerQueueHeadRetryClaim,
    bindSchedulerRetryDispatch: (id, runId, attemptToken, _clientId, _autoResume, turn) =>
      ctx.autoResume.schedulerAutoResume.bindDispatch(id, runId, attemptToken, turn),
    onUserAction: (id) => {
      ctx.noteQuietArchiveUserAction(id);
      ctx.turnNotificationRegistry?.onUserAction(id);
      ctx.groupRecovery?.onUserAction?.(id);
    },
    providerGroupSwitchCandidate: ctx.groupRecovery?.providerGroupSwitchCandidate,
    onUserMessageQueryable: id => deps.getOrca?.()?.noteUserMessageQueryable(id),
    describeQueueBehindDispatch: undefined,
    onQueueEmptied: undefined,
    onStoppedTurnRelease: undefined,
    previewQueuedUserTurn: undefined,
    onOwnerMessage: undefined,
    noteSessionClearBoundary: undefined,
  });
}
