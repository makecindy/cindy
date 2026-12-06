import { resolveAgentSessionReadHint, type AgentSessionReadHint } from '@cindy/maker-shared/agent-input-projection';
import { queuedSendClientIds, retainQueuedBatchCallbacks } from '../../../desktop/src/main/maker-ipc/queuedTurnBatch.js';
import type { HostOrca } from './orca.js';
import type { AgentInputCoordinator, AgentInputCoordinatorDeps } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { parseOrcaRemoteLead } from '../../../desktop/src/shared/orcaRemoteWorker.ts';
import { hydrateQueuedAgentReferences } from '../../../desktop/src/main/maker-ipc/agentInputReferences.ts';
import { runSchedulerQueuedPreparation } from '../../../desktop/src/main/maker-ipc/schedulerQueuedPreparation.ts';
import type { createQueuedAcceptedCallbacks } from '../../../desktop/src/main/maker-ipc/queuedAcceptedCallbacks.ts';
import type { QueuedAttachmentOwnershipRegistry } from '../../../desktop/src/main/maker-ipc/queuedAttachmentOwnership.ts';
import { prepareQueuedPromptSnapshot, type createSchedulerQueueBridge, type SchedulerQueuedPromptObserver } from '../../../desktop/src/main/maker-ipc/schedulerQueueBridge.ts';
import { notifyRecordedTaskActionDispatchRejected, settleTaskActionInput } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.ts';
import type { HostAutoResume } from './auto-resume.ts';
import type { TurnNotificationRegistry } from '../../../desktop/src/main/maker-ipc/turnNotificationState.ts';
import { sessionHostProjectKey } from '../../../desktop/src/main/projectNotificationMuteStore.ts';
import { explicitPorts } from './explicit-ports.ts';
import { isScheduledDeviceAgentTask } from './send-preflight.ts';

type Deps = AgentInputCoordinatorDeps;
type LiveSession = {
  agentKind?: string;
  workDir?: string | null;
  remoteHostId?: string | null;
  sessionReadHint?: AgentSessionReadHint;
  hasAcceptedMcpServer?(name: string): boolean | undefined;
  capabilities?: { sameTurnSteer?: { supported: boolean } };
  isTurnRunning?(): boolean;
  getTurnGeneration?(): number | null;
  getObservedCurrentTurnTerminal?(): ReturnType<NonNullable<Deps['getObservedCurrentTurnTerminal']>>;
};

/** The input queue's deps (input-queue.mjs createInputQueue) the coordinator's ports read. */
export interface HostCoordinatorQueueDeps {
  getOrca?: () => HostOrca | null;
  getTaskRuntimePlugins?(): Pick<Deps, 'screenUserMessage' | 'onUserMessageBlocked' | 'onUserMessageRewritten'> | null;
  getMaker(): { getSession(sessionId: string): LiveSession | undefined } | null | undefined;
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
    remoteHostId?: string | null;
    status?: string | null;
  }>;
  persistMessage?: Deps['createUserMessage'];
  touchUserSend?: Deps['touchUserSend'];
  interactions?: { pending(sessionId: string): unknown[] | undefined } | null;
  hasAssistantProgressAfter?: Deps['hasAssistantProgressAfter'];
  getRecoveryContextSnapshot?: Deps['getRecoveryContextSnapshot'];
  hasPendingCredentialSwitch?: Deps['hasPendingCredentialSwitch'];
  rewindPersistedUserMessageAfterClear?: Deps['rewindPersistedUserMessageAfterClear'];
  loadQueueSnapshot?: Deps['loadQueueSnapshot'];
  loadClearBoundary?: Deps['loadClearBoundary'];
  getPersistedClientIds?: Deps['getPersistedClientIds'];
  resolveSessionReferences?: Deps['resolveSessionReferences'];
  supersedeRetriedUserTurn?: Deps['supersedeRetriedUserTurn'];
  /**
   * The task's activity time when a person's turn is dispatched or steered (register.ts
   * touchSessionActivityInDb); main.ts gives the Host's write (session-activity.ts, release table 甲 10).
   */
  touchSessionActivity?: (sessionId: string, atMs?: number) => Promise<void>;
  /** Resolves whether this task currently has active smart-routing auto-switch enabled for its queued createOpts. */
  readModelGroupAutoSwitchMode?: (
    sessionId: string,
    createOpts: { agentKind?: string | null; providerId?: string | null; model?: string | null },
  ) => Promise<'enabled' | 'disabled' | null>;
}

/** The turn executor (turn-executor.mjs) as the coordinator's ports read it. */
export interface HostCoordinatorExecutor {
  send: Deps['sendToAgent'];
  steer: Deps['steerToAgent'];
  abort(sessionId: string): Promise<void>;
  isRunning(sessionId: string): boolean;
  isSettling(sessionId: string): boolean;
  reconcileIdle: NonNullable<Deps['reconcileTurnIdle']>;
  beforeDispatchUserTurn(
    ...args: [...Parameters<NonNullable<Deps['beforeDispatchUserTurn']>>,
      (snapshots: Parameters<typeof prepareQueuedPromptSnapshot>[0]) => Promise<void>]
  ): ReturnType<NonNullable<Deps['beforeDispatchUserTurn']>>;
  onUndispatchedUserTurn: NonNullable<Deps['onUndispatchedUserTurn']>;
  persistTerminalSendError(sessionId: string, message: string, inputClientId?: string): string | void;
  /** The task's event persistence (historyFor), for the reply anchor of a user row. */
  autoResumeHistory(sessionId: string): { getLastAssistantTranscriptUuid(sessionId: string): string | undefined };
  onPersistedSendRejected(sessionId: string, message: string): void;
}

/** One owner runtime of the input queue (input-queue.mjs createRuntime), as the ports read it. */
export interface HostCoordinatorContext {
  deps: HostCoordinatorQueueDeps;
  executor: HostCoordinatorExecutor;
  /** The coordinator these ports are handed to; read when a port runs. */
  coordinator(): AgentInputCoordinator;
  /** The scheduler bridge, assembled after the coordinator; read when a port runs. */
  scheduleBridge(): Pick<ReturnType<typeof createSchedulerQueueBridge>, 'onPersistedSendRejected' | 'recoverySourceClientId'>;
  assertCurrent(): void;
  withGroupDispatch?(id: string, clientId: string | undefined, autoResume: boolean, send: () => ReturnType<Deps['sendToAgent']>): ReturnType<Deps['sendToAgent']>;
  onGroupDispatchRejected?(id: string, item: AgentInputQueuedMessage): void;
  mayStartQueuedDispatch(id: string): boolean;
  /** Starts an abort and remembers it, so a stop can wait for it (input-queue.mjs stop). */
  noteAborting(sessionId: string, aborting: Promise<void>): void;
  publish: Deps['emitProjection'];
  persist: NonNullable<Deps['persistQueueSnapshot']>;
  flushed: NonNullable<Deps['awaitQueuePersistence']>;
  loadQueueSnapshot: Deps['loadQueueSnapshot'];
  restoreQueueAttachments: Deps['restoreQueueAttachments'];
  sealDiscardedInput(sessionId: string, item: AgentInputQueuedMessage): void;
  /** Runs once the coordinator's next snapshot is durable (input-queue.mjs afterSnapshot). */
  afterSnapshot(sessionId: string, action: () => unknown): void;
  attachmentOwnership: QueuedAttachmentOwnershipRegistry;
  acceptedCallbacks: ReturnType<typeof createQueuedAcceptedCallbacks>;
  schedulePreparations: Parameters<typeof runSchedulerQueuedPreparation>[1];
  scheduleDiscardWatchers: Map<string, SchedulerQueuedPromptObserver>;
  /** The auto-resume runtime and hooks of this owner runtime (auto-resume.ts). */
  autoResume: HostAutoResume;
  /** This owner runtime's context recovery, if assembled; read when a port runs. */
  rollover(): { cancelRecovery(sessionId: string): void } | null | undefined;
  /** Records smart-routing auto-switch mode onto the dispatched createOpts object for auto-resume hooks. */
  markModelGroupInput?(createOpts: object, mode: 'enabled' | 'disabled' | null): void;
  /** Host-verified Worker inputs shared with auto-resume hooks (unexpected stream EOF recovery). */
  workerInputs?: WeakSet<object>;
  /** Slim platform port for queue-head cold-start retry on scheduled remote device tasks. */
  remoteStartupRecovery?: AgentInputCoordinatorDeps['remoteStartupRecovery'];
  /** Unified per-turn notification policy registry shared with the turn executor. */
  turnNotificationRegistry?: TurnNotificationRegistry;
}

const makerKind = (kind: string | undefined) => kind === 'cc' ? 'claude-code' : kind;

/**
 * The input coordinator's ports on the Node Host, with every optional port written out
 * (explicit-ports.ts): bound to the Host's, or left out with the reason the Host does not bind it.
 * register.ts binds the desktop's.
 */
export function hostCoordinatorDeps(ctx: HostCoordinatorContext): AgentInputCoordinatorDeps {
  const { deps, executor } = ctx;
  /**
   * An exact retry owner that never crossed vendor dispatch (register.ts
   * finalizeUndispatchedClaimedRetry): a failure surfaces the held error, a cancellation writes it
   * quietly. The desktop also closes the Agent Island lifecycle, which the Host does not have.
   */
  const finalizeUndispatchedClaimedRetry = (id: string, item: AgentInputQueuedMessage, disposition: 'cancelled' | 'failed') =>
    disposition === 'failed'
      ? ctx.autoResume.autoResumeBookkeeping.surfaceSuppressedErrorForRetry(id, item.clientId)
      : ctx.autoResume.autoResumeBookkeeping.flushSuppressedErrorForRetry(id, item.clientId);
  return explicitPorts<AgentInputCoordinatorDeps>({
    now: Date.now,
    mayStartQueuedDispatch: ctx.mayStartQueuedDispatch,
    async assertQueuedOrcaAuthority(id, item) {
      if (!ctx.mayStartQueuedDispatch(id)) throw new Error('The service is not accepting new input');
      if (item.origin?.kind === 'orca') await deps.getOrca?.()?.assertQueuedExecution(id, item.origin, item);
    },
    sendToAgent: async (id, message, createOpts, sendOpts) => {
      const clientId = sendOpts.persistUserMessage?.clientId;
      try {
        await runSchedulerQueuedPreparation(clientId, ctx.schedulePreparations,
          () => { ctx.scheduleDiscardWatchers.delete(clientId as string); ctx.acceptedCallbacks.discard(clientId as string); });
        ctx.assertCurrent();
        if (!ctx.mayStartQueuedDispatch(id)) throw new Error('The service is not accepting new input');
        let scheduledRemoteDeviceId: string | null = null;
        if (createOpts && typeof createOpts === 'object') {
          if (ctx.workerInputs || ctx.remoteStartupRecovery) {
            const row = await deps.readSession(id).catch(() => null);
            if (ctx.workerInputs) {
              if (row?.orcaRole === 'worker' || parseOrcaRemoteLead(row?.orcaRemoteLead)) ctx.workerInputs.add(createOpts);
              else ctx.workerInputs.delete(createOpts);
            }
            if (ctx.remoteStartupRecovery && row && isScheduledDeviceAgentTask(row) && typeof row.agentDeviceId === 'string' && row.agentDeviceId.length > 0) {
              scheduledRemoteDeviceId = row.agentDeviceId;
            }
          }
          if (deps.readModelGroupAutoSwitchMode) {
            const mode = await deps.readModelGroupAutoSwitchMode(id, createOpts as { agentKind?: string | null; providerId?: string | null; model?: string | null }).catch(() => null);
            ctx.markModelGroupInput?.(createOpts, mode);
          }
        }
        const send = () => executor.send(id, message, createOpts, sendOpts);
        let result = await (ctx.withGroupDispatch ? ctx.withGroupDispatch(id, clientId, sendOpts.persistUserMessage?.autoResume === true, send) : send());
        if (
          scheduledRemoteDeviceId
          && result.kind === 'host-send'
          && result.code === 'LAZY_CREATE_FAILED'
          && !result.remoteAgentDeviceId
        ) {
          result = { ...result, remoteAgentDeviceId: scheduledRemoteDeviceId };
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
    abortSession: id => {
      // As register.ts: an explicit stop withdraws both automatic resumes and their backoff first.
      ctx.autoResume.resetForExplicitStop(id);
      const promise = executor.abort(id);
      ctx.noteAborting(id, promise);
      return promise;
    },
    isTurnRunning: id => executor.isRunning(id),
    // While a turn's rows settle after its terminal, the Host still counts it as running (isTurnRunning)
    // and the Session is already idle; the coordinator, which gets the terminal on arrival, would read
    // that as a stale boundary and start polling it. The probe answers 'unavailable' (fail-closed) in that
    // window; it never reports the Host's own record as a running Session.
    isLiveTurnRunning: id => executor.isSettling(id) ? undefined : deps.getMaker()?.getSession(id)?.isTurnRunning?.(),
    isLiveSessionPresent: id => !!deps.getMaker()?.getSession(id),
    // Read on every queue projection, which must not throw.
    supportsSameTurnSteer: id => deps.getMaker()?.getSession(id)?.capabilities?.sameTurnSteer?.supported ?? null,
    getTurnGeneration: id => deps.getMaker()?.getSession(id)?.getTurnGeneration?.() ?? null,
    getTurnSessionIdentity: id => (deps.getMaker()?.getSession(id) as object | undefined) ?? null,
    getObservedCurrentTurnTerminal: id => deps.getMaker()?.getSession(id)?.getObservedCurrentTurnTerminal?.(),
    reconcileTurnIdle: executor.reconcileIdle,
    getAgentKind: id => (makerKind(deps.getMaker()?.getSession(id)?.agentKind) ?? null) as ReturnType<Deps['getAgentKind']>,
    getSdkSessionId: async id => (await deps.readSession(id)).sdkSessionId || undefined,
    hasAssistantProgressAfter: deps.hasAssistantProgressAfter,
    getRecoveryContextSnapshot: deps.getRecoveryContextSnapshot,
    hasPendingInteraction: id => (deps.interactions?.pending(id)?.length ?? 0) > 0,
    hasPendingCredentialSwitch: deps.hasPendingCredentialSwitch,
    rewindPersistedUserMessageAfterClear: deps.rewindPersistedUserMessageAfterClear,
    // As register.ts (createUserMessageDurably): budgets charged for a person's message, an
    // auto-resume's outcome registered, the row written behind the task's reply rows.
    createUserMessage: ctx.autoResume.createUserMessage,
    touchUserSend: deps.touchUserSend ?? (async () => {}) as unknown as Deps['touchUserSend'],
    emitProjection: ctx.publish,
    persistQueueSnapshot: ctx.persist,
    awaitQueuePersistence: ctx.flushed,
    loadQueueSnapshot: ctx.loadQueueSnapshot,
    getQueueAttachmentReceipts: (id, clientId) => ctx.attachmentOwnership.getCurrentReceipts(id, clientId),
    restoreQueueAttachments: ctx.restoreQueueAttachments,
    loadClearBoundary: deps.loadClearBoundary,
    getPersistedClientIds: deps.getPersistedClientIds,
    onUserMessagePersisting: (id, item) => ctx.attachmentOwnership.markPersistenceStarted(id, item.clientId),
    onUserMessagePersisted: (id, item) => { void ctx.attachmentOwnership.settleDurable(id, item.clientId); },
    onUserMessagePersistenceFailed: (id, item, options) => {
      ctx.afterSnapshot(id, () => ctx.attachmentOwnership.markPersistenceFailed(id, item.clientId, options));
    },
    // Desktop register.ts (AgentInputCoordinator hooks): after the user row is durable
    // and before vendor dispatch, open the turn change record, then the Git baseline.
    beforeDispatchUserTurn: (id, item, signal) => {
      ctx.autoResume.autoResumeBookkeeping.markReplacementDispatching(id, item.clientId);
      return executor.beforeDispatchUserTurn(id, item, signal,
        snapshots => prepareQueuedPromptSnapshot(snapshots, ctx.scheduleDiscardWatchers, id, item, signal));
    },
    onRetryUndispatchedUserTurn: (id, item) => executor.onUndispatchedUserTurn(id, item, 'cancelled'),
    // A durable turn that never reached the vendor: drop the record, then the baseline.
    // Then, as register.ts, the auto-resume that item carried hands its error back (exactly once).
    onRecordedDispatchRejected: notifyRecordedTaskActionDispatchRejected,
    onUndispatchedUserTurn: (id, item, disposition) => {
      executor.onUndispatchedUserTurn(id, item, disposition);
      if (disposition === 'failed') ctx.onGroupDispatchRejected?.(id, item);
      ctx.autoResume.autoResumeBookkeeping.rollbackReplacementPreview(id, item.clientId);
      const autoResume = item.autoResume === true;
      if (autoResume) ctx.autoResume.settleUndispatchedInterruptedAutoResume(id, item);
      finalizeUndispatchedClaimedRetry(id, item, disposition);
      if (!autoResume) ctx.autoResume.settleUndispatchedInterruptedAutoResume(id, item);
    },
    // Session references in the composer (register.ts resolveSessionReferences, with the Host's
    // device identity; reading another device's task needs Device Link, which the Host lacks).
    resolveSessionReferences: deps.resolveSessionReferences,
    refreshAgentReferencesBeforeDispatch: async (item: AgentInputQueuedMessage) => {
      const refreshed = await hydrateQueuedAgentReferences(item, {
        isSessionTurnRunning: target => deps.getMaker()?.getSession(target)?.isTurnRunning?.() ?? false,
      });
      Object.assign(item, refreshed);
      if (refreshed.agentReferences === undefined) delete item.agentReferences;
    },
    supersedeRetriedUserTurn: deps.supersedeRetriedUserTurn,
    // The coordinator has just kept this input as the task's recovery point (active-turn) when it
    // stores the error row; that input stopped here, so its receipt follows the row (turn-executor).
    persistTerminalSendError: (id, message, attemptToken) => {
      // An automatic recovery already owns this input (main 3792724192): its error is held once, in
      // that attempt, and written when the attempt gives up.
      if (attemptToken !== undefined) {
        ctx.autoResume.autoResumeBookkeeping.stashSuppressedError(id, { message }, attemptToken);
        return;
      }
      const recovery = ctx.coordinator().getProjection(id).recovery;
      return executor.persistTerminalSendError(id, message, recovery?.kind === 'active-turn' ? recovery.item?.clientId : undefined);
    },
    // As register.ts: the scheduler bridge first (a scheduled prompt's persisted failure), then the
    // Pi prompt timeout's runtime close (turn-executor).
    onPersistedSendRejected: (id, message, item, recovering) => {
      ctx.scheduleBridge().onPersistedSendRejected(id, message, item, recovering);
      executor.onPersistedSendRejected(id, message);
    },
    // The Host does not capture supplier-sharing reconnect offers.
    getSchedulerRunSignal: undefined,
    onAcceptedQueuedMessage: async (id, item, restoredFromSnapshot) => {
      ctx.schedulePreparations.delete(item.clientId);
      ctx.scheduleDiscardWatchers.delete(item.clientId);
      const liveSession = deps.getMaker()?.getSession?.(id);
      const projectMembership = ctx.turnNotificationRegistry ? await deps.readSession(id).catch(() => null) : null;
      ctx.turnNotificationRegistry?.beginTurn(id, {
        mode: item.silent === true ? 'silent' : 'notify',
        presetSilent: item.silent === true,
        projectKey: sessionHostProjectKey(projectMembership ?? {
          workingDir: item.workingDir ?? item.createOpts?.workingDir ?? liveSession?.workDir ?? null,
          remoteHostId: item.createOpts?.remoteHostId ?? liveSession?.remoteHostId ?? null,
        }),
        clientId: item.clientId,
        quietArchive: item.quietArchiveOnSilentComplete,
        preserveExistingForAutoResume: item.autoResume === true,
      });
      const recoverySourceId = ctx.scheduleBridge().recoverySourceClientId(id, item);
      await ctx.acceptedCallbacks.run(id, item, recoverySourceId);
      await deps.getOrca?.()?.dispatcher.runQueuedOrcaInterAgentAcceptedCallback(id, item, restoredFromSnapshot, recoverySourceId);
    },
    onAcknowledgedQueuedReport: (id, item) => {
      void settleTaskActionInput(item).catch(() => undefined);
      ctx.afterSnapshot(id, () => ctx.attachmentOwnership.discardClient(id, item.clientId));
      deps.getOrca?.()?.acknowledgeQueuedReport(id, item);
    },
    onDiscardedQueuedMessage: (id, item, opts) => {
      if ((item.durableDelivery === true || opts?.sealDelivery) && !opts?.mergedInto && !opts?.admissionFailed) {
        ctx.sealDiscardedInput(id, item);
      }
      // As register.ts: settle a task-action input that will not run.
      void settleTaskActionInput(item).catch(() => undefined);
      ctx.afterSnapshot(id, () => ctx.attachmentOwnership.discardClient(id, item.clientId));
      ctx.acceptedCallbacks.discard(item.clientId);
      deps.getOrca?.()?.discardQueued(id, item);
      ctx.schedulePreparations.delete(item.clientId);
      const discarded = ctx.scheduleDiscardWatchers.get(item.clientId);
      ctx.scheduleDiscardWatchers.delete(item.clientId);
      // As register.ts: an auto-resume item settles before a claimed retry releases its error.
      const autoResume = item.autoResume === true;
      if (autoResume) ctx.autoResume.settleUndispatchedInterruptedAutoResume(id, item);
      finalizeUndispatchedClaimedRetry(id, item, 'cancelled');
      if (!autoResume) ctx.autoResume.settleUndispatchedInterruptedAutoResume(id, item);
      discarded?.onDiscarded();
    },

    // ── Interrupted-turn auto-resume (auto-resume.ts), as register.ts binds it ───────────────────
    isResumableTurnErrorCandidate: ctx.autoResume.canRecoverTurn,
    claimExternalAutomaticRecovery: id =>
      ctx.autoResume.interruptedTurnAutoResumeGuard.claimExternalAutomaticRecovery(id).action === 'allow',
    onResumableTurnErrorDiscarded: ctx.autoResume.onResumableTurnErrorDiscarded,
    onResumableTurnError: ctx.autoResume.onResumableTurnError,
    // Scheduled tasks running on another same-account computer (`supportsScheduledDeviceAgent`)
    // share the coordinator's internal queue-head cold-start retry lease for transient remote restarts.
    remoteStartupRecovery: ctx.remoteStartupRecovery,
    onUnconfirmedAutoResumeTurn: ctx.autoResume.onUnconfirmedAutoResumeTurn,
    // The desktop also settles Teammate group, plugin-task and welcome receipts and the Agent Island
    // here; the Host has none of them.
    onRejectedUserTurn: (id, item) => {
      if (ctx.turnNotificationRegistry?.getActiveRecord(id)?.clientId === item.clientId) {
        ctx.turnNotificationRegistry.clearSession(id);
      }
      ctx.autoResume.onRejectedUserTurn(id, item);
    },
    onDispatchedUserTurn: (id, item, preVendorDispatchAt) => {
      if (!item.autoResume && !item.silent && item.origin?.kind !== 'scheduler') void deps.touchSessionActivity?.(id, preVendorDispatchAt);
      void settleTaskActionInput(item).catch(() => undefined);
      const attemptToken = ctx.autoResume.autoResumeAttemptToken(item);
      // The vendor accepted the resume: the held error is dropped, unless a newer attempt owns it.
      if (attemptToken !== null) ctx.autoResume.autoResumeBookkeeping.discardSuppressedError(id, attemptToken);
    },
    onSteerAccepted: (id, item) => {
      if (!item.autoResume && !item.silent && item.origin?.kind !== 'scheduler') void deps.touchSessionActivity?.(id);
      void settleTaskActionInput(item).catch(() => undefined);
      deps.getOrca?.()?.dispatcher.discardQueuedOrcaInterAgentAcceptedCallback(item.clientId);
    },
    workerInputs: ctx.workerInputs,
    onUiRetry: (id, clientId, source, attemptToken) => {
      const bookkeeping = ctx.autoResume.autoResumeBookkeeping;
      bookkeeping.claimSuppressedErrorForRetry(id, clientId, source);
      if (source === 'auto' && attemptToken !== undefined) bookkeeping.bindSuppressedErrorToClient(id, attemptToken, clientId);
      if (source === 'manual') {
        ctx.rollover()?.cancelRecovery(id);
        // The click itself is the person's intervention: a fresh budget, before any await.
        ctx.autoResume.silentStopAutoResumeGuard.noteUserSend(id);
        ctx.autoResume.interruptedTurnAutoResumeGuard.noteUserSend(id);
      }
      // The desktop also retires a scheduled waiter, notes the provider group and publishes the hook
      // continuation signal; the Host has no scheduler runner, provider groups or hook channels.
    },
    // A new message takes the task over: a context recovery in flight and an unclaimed held error give way.
    onUserEnqueue: id => {
      ctx.rollover()?.cancelRecovery(id);
      ctx.autoResume.autoResumeBookkeeping.supersedeUnclaimedErrorForUserIntervention(id);
    },
    // An automatic input moves the task on too, without charging the person's budgets.
    onAutomaticEnqueue: id => {
      ctx.rollover()?.cancelRecovery(id);
      ctx.autoResume.autoResumeBookkeeping.supersedeUnclaimedErrorForUserIntervention(id);
    },
    getLastAssistantTranscriptUuid: id => executor.autoResumeHistory(id).getLastAssistantTranscriptUuid(id),

    screenUserMessage: deps.getTaskRuntimePlugins
      ? (id, text, item) => deps.getTaskRuntimePlugins!()?.screenUserMessage?.(id, text, item) ?? Promise.resolve({ action: 'allow' })
      : undefined,
    onUserMessageBlocked: (...args) => deps.getTaskRuntimePlugins?.()?.onUserMessageBlocked?.(...args),
    onUserMessageRewritten: (...args) => deps.getTaskRuntimePlugins?.()?.onUserMessageRewritten?.(...args),

    // ── Not bound on the Host, and why ─────────────────────────────────────────────────────────
    canRestoreOrcaReport: (id, item) => deps.getOrca?.()?.canRestoreReport(id, item) ?? Promise.resolve(false),
    // Host sessions are not stamped with a reconciled send_to_session route, so no hint is projected.
    sendToSessionHint: undefined,
    // Host sessions mount cindy_helper's local get_chat_history (no get_task_digest, no outbound Device Link).
    sessionReadHint: id => {
      const live = deps.getMaker()?.getSession(id);
      if (!live) return undefined;
      if (live.sessionReadHint !== undefined) return live.sessionReadHint;
      const agentKind = makerKind(live.agentKind);
      return resolveAgentSessionReadHint({
        agentKind,
        remoteHostId: live.remoteHostId,
        supportsRemote: false,
        supportsTaskDigest: false,
        hasHelperMcp: agentKind === 'acp'
          ? live.hasAcceptedMcpServer?.('cindy_helper') === true
          : undefined,
      });
    },
    // The usage-limit and desktop network-outage recovery waits arrive with the third batch (release table).
    onUsageLimitedTurnError: undefined,
    onNetworkRecoverableError: undefined,
    isScheduledQuotaInput: undefined,
    // Queue-head scheduler recovery claims only exist alongside those waits, so the Host has
    // no pending run to register here yet; bound with the same release-table batch.
    onSchedulerQueueHeadRetryClaim: undefined,
    onUserAction: (id) => {
      ctx.turnNotificationRegistry?.onUserAction(id);
    },
    // Provider-group tasks are refused at Host admission.
    providerGroupSwitchCandidate: undefined,
    onUserMessageQueryable: id => deps.getOrca?.()?.noteUserMessageQueryable(id),
    // Orca queue notes; Orca tasks are refused at Host admission.
    describeQueueBehindDispatch: undefined,
    // Agent Island (a desktop window surface): the Host has none.
    onQueueEmptied: undefined,
    previewQueuedUserTurn: undefined,
    // Dismissing an input handoff and the runtime's asynchronous questions on the owner's next
    // message: the Host's questions arrive after checkpoint 4 (askUserQuestionAsync, release table).
    onOwnerMessage: undefined,
    // The desktop's message persistence learns the conversation clear boundary here, so a background
    // turn started before a /clear writes no rows after it (backgroundTurnPredatesSessionClear). The
    // desktop calls clearSession only from its /clear entry (maker:input:clear-session). The Host has no
    // /clear entry yet: it calls clearSession only when a task is deleted or a draft discarded, and
    // closes the task's persistence right after. Bound with the Host's /clear entry (release table).
    noteSessionClearBoundary: undefined,
  });
}
