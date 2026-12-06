import { markManualInterrupt, isKnownOrcaWorkerSession } from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.ts';
import { holdError, releaseFailure } from './profile-hold.ts';
import { withSessionRouteLock } from '../../../desktop/src/main/localDb/sessionRouteLock.ts';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { markManualSchedulerContinuation } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '../../../desktop/src/shared/interruptedTurn.ts';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke, isMobileControllerInvoke, readDeviceLinkInvokeSourceDevice, runOutsideDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { stampTrustedDeviceLinkQueuedOrigin, stampTrustedDesktopQueuedOrigin } from '../../../desktop/src/main/maker-ipc/queuedInputOrigin.ts';
import { stampMobileClientOrigin } from '../../../desktop/src/main/maker-ipc/mobileClientPromptNote.ts';
import { createTurnExecutor } from './turn-executor.mjs';
import { assertHostTaskExecutionSupported, isScheduledDeviceAgentTask } from './send-preflight.ts';
import { hostCoordinatorDeps } from './coordinator-deps.ts';
import { createHostAutoResume } from './auto-resume.ts';
import { createHostProductTurn } from './product-turn.ts';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostIdleRelease } from './idle-release.ts';
import { createAppMessageSender } from '../../../desktop/src/main/mcp-apps/messageSender.ts';
import { MCP_APP_MESSAGE_GUARD } from '../../../desktop/src/main/mcp-apps/message.ts';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createSchedulerQueueBridge } from '../../../desktop/src/main/maker-ipc/schedulerQueueBridge.ts';
import { createQueuedAcceptedCallbacks } from '../../../desktop/src/main/maker-ipc/queuedAcceptedCallbacks.ts';
import { bindTaskActionInput } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.ts';
import { readTaskActionInput } from '../../../desktop/src/main/maker-ipc/taskActionInput.ts';
import { QueuedAttachmentOwnershipRegistry } from '../../../desktop/src/main/maker-ipc/queuedAttachmentOwnership.ts';
import { createLogger } from '../../../desktop/src/main/logger.ts';
import { isSessionErrorSuppressed } from '../../../desktop/src/main/maker-ipc/sessionErrorSuppression.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import { parseOrcaRemoteLead } from '../../../desktop/src/shared/orcaRemoteWorker.ts';
import { hasInputDeliveryCancellation, readInputDeliveryReceipts, saveCancelledInputDelivery } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { readUnsentInputMutation } from '@cindy/device-link';
import { sanitizeSourceMessageClientId } from '@cindy/maker-shared/message-source';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { normalizeAgentInputClearBoundaryMs } from '../../../desktop/src/shared/agentInputQueue.ts';
import { WORKTREE_PROVISIONING_LOCK_ID } from '../../../desktop/src/shared/worktreeProvisioning.ts';
import { queuedInputBelongsTo, stopOwnedSessionInput } from '../../../desktop/src/main/maker-ipc/sessionExecutionOwnership.ts';
import { toGroupTaskFile } from '../../../desktop/src/main/maker-ipc/groupTaskFiles.ts';
import { createTurnNotificationRegistry, setTurnSilenceProbe } from '../../../desktop/src/main/maker-ipc/turnNotificationState.ts';
import { isProjectKeyMutedSync } from '../../../desktop/src/main/projectNotificationMuteStore.ts';

const settlementLog = createLogger('host-turn-settlement');
const attachmentLog = createLogger('host-attachments');
const log = createLogger('host-auto-resume');

/** Create options for every start from a stored task row (send, restore, resume). */
export function storedSessionOptions(stored) {
  return { agentKind: makerKind(stored.agentKind), model: stored.model || '',
    workingDir: stored.workingDir || '', effort: stored.effort || undefined,
    permissionMode: stored.permissionMode || undefined, providerId: stored.providerId ?? undefined,
    fastMode: stored.fastMode ?? undefined, planMode: stored.planModeEnabled ?? undefined,
    resumeSessionId: stored.sdkSessionId || undefined,
    ...(isScheduledDeviceAgentTask(stored) ? { agentDeviceId: stored.agentDeviceId } : {}) };
}

const makerKind = kind => kind === 'cc' ? 'claude-code' : kind;

/** The interaction lock a profile hold puts on every task (coexistence plan A, profile-coexistence.ts). */
export const PROFILE_HOLD_LOCK = 'profile-coexistence';

/**
 * Hold one task while a desktop that opens this profile's database runs: nothing queued starts
 * (any interaction lock stops the coordinator's dispatch) and the execution pause stops the
 * automatic continuations that read it (interrupted-turn auto-resume when the error arrives and
 * when its wait ends; a saved usage-limit recovery). Both survive Stop.
 */
export function holdTaskForProfile(coordinator, id) {
  coordinator.setInteractionLock(id, PROFILE_HOLD_LOCK, true, { preserveOnStop: true });
  coordinator.setExecutionPaused(id, true);
}
const errorText = error => error instanceof Error ? error.message : String(error);
const NEEDS_ARCHIVE_RESTORE_LOCK = Symbol('needs archive restore lock');

function supportsInputDelivery(stored) {
  if (!stored) return false;
  if (stored.source === 'bot' || stored.botId) return stored.companionEligible === true;
  return !!parseOrcaRemoteLead(stored.orcaRemoteLead);
}

/** Resolve the Lead from the saved assignment, with the transport's caller. */
function readRemoteWorkerAssignment(item, stored) {
  const lead = parseOrcaRemoteLead(stored?.orcaRemoteLead);
  const caller = getDeviceLinkInvokeContext();
  if (!lead || lead.releasedAt !== undefined || stored.status !== 'active' || !caller ||
      caller.sharedTask || caller.controllerDeviceId !== lead.leadDeviceId || !caller.assertWorkerAssignmentAccess)
    throwIpcError('PERMISSION_DENIED', 'Only the current Lead device can assign this Worker');
  if (Array.isArray(item.files) && item.files.length)
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Collaboration attachments require a Worker on the Lead computer');
  caller.assertWorkerAssignmentAccess();
  const senderMessageClientId = sanitizeSourceMessageClientId(item.origin?.senderMessageClientId);
  return { assertAccess: caller.assertWorkerAssignmentAccess,
    origin: { kind: 'orca', senderSessionId: `${lead.leadDeviceId}::${lead.leadSessionId}`, senderLabel: 'Lead',
      ...(senderMessageClientId ? { senderMessageClientId } : {}),
      displayText: typeof item.origin.displayText === 'string' ? item.origin.displayText : item.text } };
}

/** Only composition fields cross the browser trust boundary. Host receipts,
 * scheduler origins, hook bypasses and remote-device identity never do. */
function composeInput(item, stored, handoff, remoteAssignment) {
  if (!item || typeof item.clientId !== 'string' || !item.clientId.trim()) throwIpcError('INVALID_PARAMS', 'clientId is required');
  const text = typeof item.text === 'string' ? item.text : item.content;
  if (typeof text !== 'string' || !text.trim()) throwIpcError('INVALID_PARAMS', 'message text is required');
  // Picker changes already persist through their own entries (set-model, set-effort,
  // set-permission-mode and the like). Input fields are snapshots for presentation,
  // not another authority over task settings.
  const agentKind = makerKind(stored.agentKind);
  if (!['claude-code', 'codex', 'pi', 'acp'].includes(agentKind)) throw new Error('invalid agent kind');
  const model = stored.model || '';
  const workingDir = stored.workingDir || '';
  const effort = stored.effort || '';
  const permissionMode = stored.permissionMode || '';
  const content = typeof item.persistedContent === 'string' ? item.persistedContent : text;
  // The renderer already separates visible composer text from its serialized
  // storage envelope. Keep that distinction in queue snapshots and projections.
  const displayContent = typeof item.chatMessage?.content === 'string' ? item.chatMessage.content : text;
  const result = { clientId: item.clientId, text, persistedContent: content,
    model, workingDir, effort, permissionMode,
    chatMessage: { ...item.chatMessage, clientId: item.clientId, role: 'user', content: displayContent },
    createOpts: { agentKind, model, workingDir, effort: effort || undefined,
      permissionMode: permissionMode || undefined, providerId: stored.providerId ?? undefined,
      fastMode: stored.fastMode ?? undefined, planMode: stored.planModeEnabled ?? undefined } };
  for (const key of ['files', 'mentions', 'sessionRefs', 'agentReferences']) {
    if (item[key] !== undefined) {
      if (!Array.isArray(item[key])) throwIpcError('INVALID_PARAMS', `invalid ${key}`);
      result[key] = item[key];
    }
  }
  if (handoff) {
    // Only the in-process handoff adapter supplies this argument.
    result.autoReviewUserText = handoff.autoReviewUserText;
    if (handoff.feishuCardReply) result.feishuCardReply = handoff.feishuCardReply;
    if (handoff.feishuGuestScope) result.feishuGuestScope = handoff.feishuGuestScope;
    result.origin = handoff.origin;
    result.sourcePlugin = handoff.sourcePlugin;
    if (handoff.silent === true) result.silent = true;
    if (handoff.quietArchiveOnSilentComplete) {
      result.quietArchiveOnSilentComplete = handoff.quietArchiveOnSilentComplete;
    }
    result.createOpts = {
      ...storedSessionOptions(stored),
      planMode: handoff.inheritTargetPlanMode === true && Boolean(stored.planModeEnabled),
    };
    return result;
  }
  // Only the in-process App service can mint this symbol. Wire JSON cannot
  // promote page text into user intent or recreate a grant after a crash.
  if (typeof item[MCP_APP_MESSAGE_GUARD] === 'function') {
    result[MCP_APP_MESSAGE_GUARD] = item[MCP_APP_MESSAGE_GUARD];
    result.sourcePlugin = item.sourcePlugin;
    result.autoReviewUserText = { kind: 'delegated-continuation' };
  }
  // AsyncLocalStorage belongs to authenticated dispatch, never the wire item.
  const remote = isDeviceLinkInvoke();
  if (remote && isMobileControllerInvoke()) result.fromMobileClient = true;
  // An MCP App message is page content relayed by the in-process App service.
  // The desktop stamp would record its text as the user's own authored intent,
  // and the device stamp strips the source plugin it exists to forge-proof, so
  // keep the delegated receipt and restore the plugin the service minted.
  const fromApp = typeof item[MCP_APP_MESSAGE_GUARD] === 'function';
  const stamped = stampTrustedDeviceLinkQueuedOrigin(
    // Browser input has no native desktop command privilege.
    fromApp ? result : stampTrustedDesktopQueuedOrigin(result, true),
    remote, readDeviceLinkInvokeSourceDevice(),
  );
  if (fromApp) stamped.sourcePlugin = result.sourcePlugin;
  if (remoteAssignment) {
    stamped.origin = remoteAssignment.origin;
    stamped.autoReviewUserText = { kind: 'delegated-continuation' };
    stamped.createOpts = { ...stamped.createOpts, planMode: false };
  }
  return stamped;
}

/** Node assembly of the desktop input transaction. There is one queue state
 * machine for both launchers; this module owns only IO and runtime lifetime. */
export function createInputQueue(deps) {
  // Coexistence plan A: null, or the refusal a new send gets while a desktop uses this profile.
  let profileHold = null;
  let drainingHold = null;
  let ownerStopping = false;
  let runtime = createRuntime();

  function createRuntime() {
    // A blocked route probe must hit Maker's native metadata fence even if its
    // adapter is still starting. This signal never aborts an admitted turn.
    const routeStartup = new AbortController();
    if (profileHold) routeStartup.abort(holdError(profileHold.reason));
    const states = new Map();
    const schedulePreparations = new Map();
    const scheduleDiscardWatchers = new Map();
    const scheduleAdmissions = new Map();
    const acceptedCallbacks = createQueuedAcceptedCallbacks();
    const groupRuns = new Map();
    const groupDispatch = new AsyncLocalStorage();
    const getGroupRun = (id, clientId) => groupRuns.get(id)?.get(clientId);
    const forgetGroupInput = (id, clientId) => {
      const runs = groupRuns.get(id);
      if (runs?.delete(clientId) && runs.size === 0) groupRuns.delete(id);
    };
    const groupInput = (id, clientId) => {
      const active = coordinator.getAcceptedInputProvenance(id);
      return getGroupRun(id, clientId) ??
        (active?.clientId === clientId ? getGroupRun(id, active.retrySourceClientId) : undefined);
    };
    const withGroupInput = (id, run, send) => {
      run.assertCurrent();
      return groupDispatch.run({ id, run }, send);
    };
    function finishGroupInput(terminal) {
      const id = terminal.sessionId;
      const run = groupInput(id, terminal.activeInputClientId);
      if (!run) {
        void deps.onGroupTerminal?.(terminal);
        return;
      }
      forgetGroupInput(id, run.clientId);
      void deps.onGroupTerminal?.({ ...terminal, activeInputClientId: run.clientId });
    }
    let closing = false;
    let owner;
    const isCurrent = () => !deps.getOwner || (owner !== undefined && owner != null && deps.getOwner() === owner);
    function assertCurrent() {
      if (!deps.getOwner) return;
      if (owner === undefined) owner = deps.getOwner();
      if (!isCurrent()) throw new Error('input runtime owner changed');
    }
    const attachments = deps.createAttachments?.({ assertCurrent });
    const attachmentOwnership = new QueuedAttachmentOwnershipRegistry(({ sessionId, clientId, error }) => {
      attachmentLog.warn('attachment cleanup failed', { sessionId, clientId, error: errorText(error) });
    });
    function restoreQueueAttachments(id, clientId, receipts) {
      if (attachmentOwnership.getCurrentOwnerId(id, clientId)) return;
      const parts = attachments?.restoreQueuedParts?.(id, receipts);
      if (!parts?.length) return;
      const ownerId = attachmentOwnership.register(id, clientId, undefined, { parts });
      if (ownerId) attachmentOwnership.activateCurrentOwner(id, clientId, ownerId);
    }
    // Discard callbacks precede the coordinator's new snapshot. Wait until
    // that snapshot is queued and durable before releasing recoverable files.
    function afterSnapshot(id, action) {
      queueMicrotask(() => { void flushed(id).then(action).catch(error => {
        attachmentLog.warn('attachment settlement deferred', { sessionId: id, error: errorText(error) });
      }); });
    }
    async function prepareAttachments(id, item, admission) {
      const check = () => {
        assertCurrent();
        if (closing || stateFor(id).closed || stateFor(id).admission !== admission) {
          throw new Error('input cancelled before acceptance');
        }
      };
      check();
      const materialized = attachments ? await attachments.materialize(id, item, check) : { item };
      try { check(); }
      catch (error) { await materialized.cleanupBeforeAcceptance?.(); throw error; }
      const ownerId = attachmentOwnership.register(id, item.clientId, materialized.cleanupLocalMaterialization, {
        parts: materialized.materializedParts, cleanupAfterDurable: materialized.cleanupAfterAcceptance,
      });
      return { item: materialized.item, ownerId };
    }
    async function settleAndWake(id, terminal = false) {
      if (closing) return;
      // The rebuilt queue has not served a send yet. Bind its history writer to
      // the current owner before delivering a cancellation from the old hold.
      assertCurrent();
      const goalTurn = executor.pendingGoalSettlement(id);
      let settled = false;
      try {
        settled = (await deps.onSessionSettled?.(id)) !== false;
        if (settled && !closing && !profileHold && isCurrent()) {
          if (goalTurn) executor.confirmGoalSettlement(id, goalTurn);
          else if (terminal) deps.goalInputIdle?.(id);
        }
      } finally {
        if ((terminal || settled) && !closing && !profileHold && isCurrent()) {
          try {
            deps.afterTurnSettled?.(id);
          }
          finally { coordinator.onExternalTurnSettled(id); }
        }
      }
    }
    function retryTurnSettlement(id, terminal = false) {
      void settleAndWake(id, terminal).catch(error => settlementLog.warn('turn settlement failed', { id, error: errorText(error) }));
    }
    /** A new send while the profile is held: refused, typed, before anything is written. */
    function refuseWhileHeld() {
      if (profileHold) throw holdError(profileHold.reason);
    }
    function holdIfHeld(id) {
      if (profileHold) holdTaskForProfile(coordinator, id);
      if (deps.isWorktreeProvisioningBlocked?.(id)) {
        coordinator.setInteractionLock(id, WORKTREE_PROVISIONING_LOCK_ID, true, { preserveOnStop: true });
      }
    }
    function readExpectedClearBoundary(options) {
      if (!options || typeof options !== 'object' || !Object.hasOwn(options, 'expectedClearBoundaryMs')) return;
      const expected = normalizeAgentInputClearBoundaryMs(options.expectedClearBoundaryMs);
      if (expected === undefined) throwIpcError('INVALID_PARAMS', 'expectedClearBoundaryMs must be null or a non-negative finite number');
      return expected;
    }
    function assertExpectedClearBoundary(id, expected) {
      if (expected === undefined) return;
      const current = coordinator.getClearBoundaryMs(id);
      if (expected !== current) throwIpcError('PRECONDITION_FAILED',
        `REMOTE_OPTIMISTIC_INPUT_CLEARED: expectedClearBoundaryMs=${expected ?? 'null'}; currentClearBoundaryMs=${current ?? 'null'}`);
    }

    /** The execution pause this module lifts after a write stays while the profile is held. */
    function unpause(id) {
      if (profileHold) return;
      coordinator.setExecutionPaused(id, false);
      deps.interactions?.resume?.(id);
    }
    /**
     * A queue write pauses dispatch so a send cannot overtake the durable write. The guard
     * registers its own holder instead of toggling control_session(pause)'s lock (#14970,
     * #15052): a pause the user asks for while the write is pending stays owned by them, and
     * a write that finishes cannot resume the task they paused.
     *
     * Returns the guard token to hand back to `releaseWritePause`; it is never undefined so
     * callers can keep using it as "the guard was taken".
     */
    function pauseForWrite(id) {
      coordinator.setInputWritePause(id, true);
      return true;
    }
    /**
     * Gives the guard's holder back, always — a failed write keeps its own pause through
     * `persistenceFailed`, so this must not leave the holder behind or the queue would
     * never dispatch again after the owner resumes.
     */
    function releaseWritePause(id, guard, { resume = true } = {}) {
      if (!guard) return;
      coordinator.setInputWritePause(id, false);
      // The write used to lift the shared lock, and that also resumed deferred interaction
      // cards. Keep that when the guard was the last holder; a pause the owner still holds
      // must not deliver them.
      if (!resume || profileHold || coordinator.isExecutionPaused(id)) return;
      deps.interactions?.resume?.(id);
    }
    function stateFor(id) {
      if (!states.has(id)) states.set(id, { commands: Promise.resolve(), writing: Promise.resolve(),
        admission: 0, removalHolds: 0, closed: false, deleted: false, snapshot: [], persistenceError: null });
      return states.get(id);
    }
    function assertTaskNotBeingRemoved(id) {
      // Use the existing pre-acceptance refusal so clients can discard an optimistic send.
      if (states.get(id)?.removalHolds) throwIpcError('PRECONDITION_FAILED', 'Session is not active');
    }
    function project(value) {
      const error = states.get(value.sessionId)?.persistenceError;
      if (!error) return value;
      // A drain can publish before releaseDesktopHold has received its rejection.
      const releaseError = profileHold && !ownerStopping &&
        (profileHold === drainingHold || typeof profileHold.reason !== 'string');
      const message = releaseError ? releaseFailure().message : error;
      return { ...value, error: message, queuePaused: true };
    }
    function publish(value) {
      if (isCurrent()) deps.hub?.publish({ type: 'input_projection', sessionId: value.sessionId, projection: project(value) });
    }
    function persistenceFailed(id, error) {
      const state = stateFor(id);
      if (state.deleted) return;
      state.persistenceError = errorText(error);
      coordinator.setExecutionPaused(id, true);
      publish(coordinator.getProjection(id));
    }
    function persist(id, snapshot, orcaReportsStopped = false, queuePausedByUser = false) {
      const state = stateFor(id);
      // A held runtime being replaced must not publish its old queue over the
      // desktop's snapshot. Writes already in flight still have to settle.
      if (state.deleted || (closing && profileHold && !ownerStopping)) return state.writing;
      state.snapshot = snapshot;
      state.orcaReportsStopped = orcaReportsStopped;
      state.queuePausedByUser = queuePausedByUser;
      const writing = state.writing.catch(() => {}).then(() => {
        if (state.deleted) return;
        assertCurrent();
        return queuePausedByUser
          ? deps.persistQueueSnapshot?.(id, snapshot, orcaReportsStopped, true)
          : orcaReportsStopped
            ? deps.persistQueueSnapshot?.(id, snapshot, true)
            : deps.persistQueueSnapshot?.(id, snapshot);
      });
      state.writing = writing;
      void writing.catch(error => persistenceFailed(id, error));
      return writing;
    }
    async function flushed(id) {
      const state = stateFor(id);
      let writing;
      do {
        writing = state.writing;
        try { await writing; } catch (error) { if (!state.deleted) throw error; }
      } while (writing !== state.writing);
    }
    // Preserve old Host snapshots collected before companion input supported v1. They
    // already belong to this owner. Keep the original IDs and the restore-only pause.
    const legacyControllerInput = item => item.fromDeviceLinkClient === true && !item.origin && !item.durableDelivery;
    const loadQueueSnapshot = deps.loadQueueSnapshot && (async id => {
      const snapshot = await deps.loadQueueSnapshot(id);
      const items = Array.isArray(snapshot) ? snapshot : snapshot.items;
      if (!items.some(legacyControllerInput)) return snapshot;
      const stored = await deps.readSession(id, { allowInactive: true });
      assertCurrent();
      if (!stored?.companionEligible) return snapshot;
      const upgraded = items.map(item => legacyControllerInput(item) ? { ...item, durableDelivery: true } : item);
      return Array.isArray(snapshot) ? upgraded : { ...snapshot, items: upgraded };
    });
    function sealDiscardedInput(id, item) {
      if (stateFor(id).deleted || (closing && profileHold && !ownerStopping)) return;
      assertCurrent();
      const clientIds = new Set([item.clientId, ...(item.mergedDeliveryClientIds ?? [])]);
      // Register cancellation before the coordinator emits the next snapshot. The
      // shared store writes tombstones before it can forget the removed IDs.
      for (const clientId of clientIds) {
        void saveCancelledInputDelivery(id, clientId).catch(error => persistenceFailed(id, error));
      }
    }
    // Context recovery (context-recovery-assembly.ts): one rollover per runtime, so its memory of
    // continued inputs lasts as long as this owner's runtime; a new owner's runtime gets a new one.
    let rollover = null;
    // The desktop's product-turn failure gate, finalizer and task list activity (product-turn.ts), one per
    // owner runtime: the executor ends a turn's activity (held while a resume or recovery owns it), the
    // auto-resume and the context recovery settle a held one when they give up.
    const productTurn = createHostProductTurn({ getBoundSession: id => executor.boundSession(id),
      getOrcaTeam: () => deps.getOrca?.()?.team,
      touchActivity: deps.touchSessionActivity, log });
    const modelGroupInputs = new WeakMap();
    const workerInputs = new WeakSet();
    // The desktop's auto-resume (auto-resume.ts), one per owner runtime with its coordinator.
    const autoResume = createHostAutoResume({
      productTurn: () => productTurn,
      getOrcaTeam: () => deps.getOrca?.()?.team,
      workerInputs,
      userDataDir: deps.userDataDir ?? getUserDataDir,
      coordinator: () => coordinator,
      history: id => executor.autoResumeHistory(id),
      getSession: id => deps.getMaker()?.getSession(id),
      closeSessionForRebuild: id => executor.closeRuntime(id),
      createDbMessage: (id, input, options) => deps.persistMessage?.(id, input, options),
      onTakeoverReleased: (id, reason) => releaseResumeOrigin(id, reason),
      onSuppressedErrorSurfaced: (id, detail) => {
        if (isCurrent()) deps.hub?.publish({ type: 'auto_resume_error_surfaced', sessionId: id, detail });
      },
      maybeApplySessionRuntimeFallback: deps.maybeApplySessionRuntimeFallback,
      pendingSessionRuntimeFallbackRebuilds: deps.pendingSessionRuntimeFallbackRebuilds,
      readModelGroupInputMode: deps.readModelGroupAutoSwitchMode ? (createOpts => modelGroupInputs.get(createOpts)) : undefined,
      isProfileHeld: () => profileHold !== null,
      log,
    });
    // The input whose stream an automatic resume continues, per task (Host-only: /api/chat follows
    // the resume's turns, which carry their own client ids). Set when the coordinator takes a terminal
    // error over; the resume's turns carry it; it ends with the first receipt of an abandoned resume.
    const resumeOrigins = new Map();
    // A resume that gives up writes the held error row (once) or drops the takeover: the input it
    // continued stopped there, so its stream gets the interrupted receipt once that row is stored.
    function releaseResumeOrigin(id, reason) {
      const origin = resumeOrigins.get(id);
      if (origin === undefined) return;
      resumeOrigins.delete(id);
      const history = executor.autoResumeHistory(id);
      void history.drain().then(() => {
        if (history.hasFailedWrites() || !isCurrent()) return;
        if (getGroupRun(id, origin)) finishGroupInput({ sessionId: id, activeInputClientId: origin,
          outcome: 'error', resultText: '', failureCode: 'RUNTIME_ERROR' });
        deps.hub?.publish({
          type: 'input_receipt', sessionId: id, inputClientId: origin, clientId: origin, status: 'interrupted',
          ...(reason === 'error-surfaced' ? { autoResumeErrorSurfaced: true } : {}),
        });
      });
    }
    const turnNotificationRegistry = createTurnNotificationRegistry({
      isProjectKeyMuted: isProjectKeyMutedSync,
    });
    setTurnSilenceProbe(sessionId => turnNotificationRegistry.isSilenced(sessionId));
    const isAutoResumeHeld = id => coordinator.isAutoResumePending(id) || coordinator.isAutoResumeDeferred(id);
    const executor = createTurnExecutor({ ...deps, storedSessionOptions,
      turnNotificationRegistry,
      // The owner this runtime's turns started under (assertCurrent): usage is written to that account only.
      runtimeOwner: () => owner ?? null,
      getAutoResume: () => autoResume,
      productTurn,
      // A terminal ends its activity held while the coordinator's automatic resume owns it (sessionEventTerminal.ts).
      isAutoResumeHeld,
      // The desktop's silent-stop continuation (silent-stop.ts) reads the queue and rebinds the coordinator's
      // turn to the continuation's generation (silentStopTurnEnd.ts); while the profile is held it sends none.
      silentStopCoordinator: {
        hasPendingQueuedWork: id => coordinator.hasPendingQueuedWork(id),
        noteHostTurnContinuation: (id, generation) => coordinator.noteHostTurnContinuation(id, generation),
        noteHostTurnContinuationFailed: (id, generation) => coordinator.noteHostTurnContinuationFailed(id, generation),
      },
      isProfileHeld: () => profileHold !== null,
      resumeOriginOf: id => resumeOrigins.get(id),
      resumeAnswered: (id, origin) => { if (resumeOrigins.get(id) === origin) resumeOrigins.delete(id); },
      autoResumePendingOf: (id, origin) => {
        const pending = coordinator.getProjection(id).autoResumePending;
        if (!pending) { resumeOrigins.delete(id); return undefined; }
        resumeOrigins.set(id, origin);
        return pending;
      },
      // The terminal error an automatic resume holds (sessionEventTerminal.ts): kept in its attempt,
      // with the coordinator's attempt and deferred owner, and written once if the resume gives up.
      holdSuppressedError: (id, data, orcaTerminal = null) => {
        autoResume.autoResumeBookkeeping.stashSuppressedError(id, data,
          coordinator.getAutoResumeAttemptToken(id), coordinator.getAutoResumeDeferredOwner(id));
        return orcaTerminal ? autoResume.autoResumeBookkeeping.stashOrcaSuppressedTerminal(id, orcaTerminal) : false;
      },
      assertCurrent, isCurrent,
      prepareUnhealthySession: deps.createContextRecoveryRollover ? async id => {
        assertCurrent();
        const rebuilt = await rollover.prepareUnhealthySession(id);
        // A healthy result also crosses an await before the transaction reads the live session.
        assertCurrent();
        return rebuilt;
      } : undefined,
      getRecoveryRollover: deps.createContextRecoveryRollover ? () => rollover : deps.getRecoveryRollover,
      prepareUserMessage: attachments?.prepareUserMessage,
      isClearBoundaryCurrent: (id, boundary, generation) => coordinator.getClearBoundaryMs(id) === boundary
        && (generation === undefined || coordinator.isGenerationCurrent(id, generation)),
      isInputGenerationCurrent: (id, generation) => coordinator.isGenerationCurrent(id, generation),
      isExecutionPaused: id => coordinator.isExecutionPaused(id),
      isStoppingRuntime: () => closing,
      persistMessage: deps.persistMessage ?? (async () => {}),
      onPersistenceError: persistenceFailed,
      assertGroupLaneAdmission(id, row) {
        const scope = groupDispatch.getStore();
        if (!row.groupLane || scope?.id !== id || getGroupRun(id, scope.run.clientId) !== scope.run) return false;
        scope.run.assertCurrent();
        return true;
      },
      groupInput(id) {
        const scope = groupDispatch.getStore();
        return scope?.id === id ? scope.run : undefined;
      },
      onGroupRecoveryFailed: finishGroupInput,
      groupCardsActive: deps.groupCardsActive,
      // When a terminal arrives (turn-executor.mjs handTerminalToCoordinator), as on the desktop.
      handTerminal: (id, type, error, signals, meta) => coordinator.onTurnEvent(id, type, error, signals, meta),
      isSessionErrorSuppressed: (id, event) => isSessionErrorSuppressed(coordinator, id, event),
      // Once the turn's rows settle: the coordinator already has the terminal when it arrived as an
      // event, so it is only woken; a turn that ended without one (a stop that only went idle, a
      // closed or replaced runtime, a silent-stop done) hands it here, once.
      onTerminal: (id, type, error, meta, direct, handedOver, terminal) => {
        if (terminal && resumeOrigins.get(id) !== terminal.activeInputClientId) finishGroupInput(terminal);
        if (direct || handedOver) coordinator.wakeSession(id, 'host-turn-settled');
        else coordinator.onTurnEvent(id, type, error, undefined, meta);
        retryTurnSettlement(id, true);
      },
    });
    const mayStartQueuedDispatch = id => !closing && !ownerStopping && !profileHold
      && !states.get(id)?.removalHolds && deps.mayStartCompanionDispatch?.(id) !== false;
    const remoteStartupRecovery = deps.supportsScheduledDeviceAgent === true
      ? {
          isEligible: async (id, signal) => {
            if (signal.aborted || closing || ownerStopping || profileHold || !isCurrent()) return false;
            const st = states.get(id);
            if (st?.closed || st?.deleted) return false;
            if (coordinator.isExecutionPaused(id) || !mayStartQueuedDispatch(id)) return false;
            const row = await deps.readSession(id).catch(() => null);
            if (signal.aborted || closing || ownerStopping || profileHold || !isCurrent()) return false;
            const liveState = states.get(id);
            if (liveState?.closed || liveState?.deleted) return false;
            return Boolean(row && row.status !== 'archived' && isScheduledDeviceAgentTask(row));
          },
          ...(deps.remoteStartupRecoveryDelayMs ? { delayMs: deps.remoteStartupRecoveryDelayMs } : {}),
          ...(deps.remoteStartupRecoverySetTimer ? { setTimer: deps.remoteStartupRecoverySetTimer } : {}),
          ...(deps.remoteStartupRecoveryClearTimer ? { clearTimer: deps.remoteStartupRecoveryClearTimer } : {}),
        }
      : undefined;
    // The coordinator's ports (coordinator-deps.ts, every optional port written out).
    const coordinatorDeps = hostCoordinatorDeps({
      deps, executor, coordinator: () => coordinator, scheduleBridge: () => scheduleBridge, assertCurrent,
      withGroupDispatch(id, clientId, autoResume, send) {
        const run = groupInput(id, autoResume ? resumeOrigins.get(id) ?? clientId : clientId);
        return run ? withGroupInput(id, run, send) : send();
      },
      onGroupDispatchRejected(id, item) {
        finishGroupInput({ sessionId: id, activeInputClientId: item.clientId, outcome: 'error',
          resultText: '', failureCode: 'RUNTIME_ERROR', undispatched: true });
      },
      mayStartQueuedDispatch,
      noteAborting: (id, aborting) => { stateFor(id).aborting = aborting; },
      publish, persist, flushed, loadQueueSnapshot, sealDiscardedInput, afterSnapshot, attachmentOwnership,
      restoreQueueAttachments, acceptedCallbacks,
      schedulePreparations, scheduleDiscardWatchers, autoResume, rollover: () => rollover,
      markModelGroupInput: (createOpts, mode) => {
        if (mode) modelGroupInputs.set(createOpts, mode);
        else modelGroupInputs.delete(createOpts);
      },
      workerInputs,
      remoteStartupRecovery,
      turnNotificationRegistry,
    });
    const coordinator = new AgentInputCoordinator(coordinatorDeps);
    // The desktop's idle-runtime release (idle-release.ts), one set of watchers per owner runtime.
    const idleRelease = deps.readClaudeIdleMinutes ? createHostIdleRelease({
      coordinator,
      getMaker: () => { try { return deps.getMaker(); } catch { return null; } },
      isTurnPendingCompletion: executor.isRunning,
      hasPendingInteraction: id => (deps.interactions?.pending(id)?.length ?? 0) > 0,
      // As register.ts: a credential switch waiting for this task's turn keeps its runtime.
      hasPendingCredentialSwitch: id => deps.hasPendingCredentialSwitchEntry?.(id) === true,
      readClaudeMinutes: deps.readClaudeIdleMinutes,
      ...(deps.idleReleaseClock ? { clock: deps.idleReleaseClock } : {}),
    }) : null;
    const scheduleBridge = createSchedulerQueueBridge({
      coordinator,
      isSessionBusy: id => coordinator.shouldQueueNewTurn(id) ||
        deps.getMaker().getSession(id)?.isTurnRunning?.() === true,
      getSessionMeta: id => deps.getMaker().getSessionMeta(id),
      getSessionRowSnapshot: id => deps.readSession(id),
      createId: randomUUID,
      preparations: schedulePreparations,
      discardWatchers: scheduleDiscardWatchers,
      discardAcceptedCallback: acceptedCallbacks.discard,
      enqueue: async req => {
        const id = req.targetSessionId;
        const state = stateFor(id);
        const admission = scheduleAdmissions.get(id);
        const stored = await deps.readSession(id);
        assertCurrent();
        if (admission === undefined || admission !== state.admission || closing || state.closed) {
          throw new Error('input cancelled before acceptance');
        }
        const createOpts = { ...storedSessionOptions(stored),
          planMode: req.inheritTargetPlanMode ? Boolean(stored.planModeEnabled) : false };
        // This entry is only called by the local scheduler, never a wire request.
        // In particular it must not go through composeInput's user-origin stamp.
        const item = { clientId: req.clientId, text: req.message,
          persistedContent: req.persistedContent, origin: req.origin, createOpts,
          model: createOpts.model, workingDir: createOpts.workingDir,
          effort: createOpts.effort ?? '', permissionMode: createOpts.permissionMode ?? 'ask',
          chatMessage: { clientId: req.clientId, role: 'user', content: req.persistedContent } };
        acceptedCallbacks.register(req.clientId, () => req.onAccepted({
          permissionMode: createOpts.permissionMode, planMode: createOpts.planMode,
        }), req.onAcceptedRollback);
        const pausedBeforeWrite = pauseForWrite(id);
        try {
          coordinator.enqueue(id, item);
          await flushed(id);
        } catch (error) {
          acceptedCallbacks.discard(req.clientId);
          throw error;
        } finally {
          releaseWritePause(id, pausedBeforeWrite);
        }
      },
    });
    async function command(id, fn, { restoreQueue = true } = {}) {
      assertTaskNotBeingRemoved(id);
      const state = stateFor(id);
      const admission = state.admission;
      const result = state.commands.catch(() => {}).then(async () => {
        if (closing && !ownerStopping) refuseWhileHeld();
        if (closing || state.closed) throw new Error('session is closed');
        assertCurrent();
        if (restoreQueue) await coordinator.ensureQueueRestored(id);
        assertCurrent();
        holdIfHeld(id);
        assertTaskNotBeingRemoved(id);
        if (state.admission !== admission) throw new Error('input cancelled before acceptance');
        return fn(state, admission);
      });
      state.commands = result;
      return result;
    }
    function parseControlBoundary(id, opts) {
      return {
        expectedInputGeneration: coordinator.getGeneration(id),
        expectedClearBoundary: readExpectedClearBoundary(opts),
      };
    }
    function assertControlBoundary(id, check) {
      if (!coordinator.isGenerationCurrent(id, check.expectedInputGeneration)) {
        throwIpcError('PRECONDITION_FAILED', 'REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded');
      }
      const currentBoundary = coordinator.getClearBoundaryMs(id);
      assertExpectedClearBoundary(id, check.expectedClearBoundary);
      return currentBoundary;
    }
    function inputRouteSignal(id, generation = coordinator.getGeneration(id)) {
      return AbortSignal.any([routeStartup.signal, coordinator.getInputAbortSignal(id, generation)]);
    }
    function commandWithRouteLock(id, fn, callerSignal) {
      const route = inputRouteSignal(id);
      const signal = callerSignal ? AbortSignal.any([route, callerSignal]) : route;
      return command(id, (state, admission) =>
        withSessionRouteLock(id, () => fn(state, admission, signal), signal));
    }
    async function mutate(id, fn, boundary) {
      return command(id, async state => {
        // Editing, removing or moving a queued input writes the queue the desktop may be using.
        refuseWhileHeld();
        if (boundary) assertControlBoundary(id, boundary);
        const pausedBeforeWrite = pauseForWrite(id);
        try {
          const result = await fn();
          await flushed(id);
          return project(result);
        } finally {
          // Release only the pause this mutation took. A persistence failure keeps its own
          // pause: resuming there would send a queue the disk does not have.
          releaseWritePause(id, pausedBeforeWrite);
        }
      });
    }
    async function stop(id, options = { keepQueue: true, pauseQueue: true }, lifecycle, assertAuthority) {
      assertAuthority?.();
      if (lifecycle !== 'service-shutdown') turnNotificationRegistry.onUserAction(id);
      if (lifecycle !== 'service-shutdown' && isKnownOrcaWorkerSession(id)) markManualInterrupt(id, 'input_stop');
      const state = stateFor(id);
      state.admission += 1;
      const goalPause = lifecycle !== 'service-shutdown' && !profileHold
        ? deps.beforeGoalStop?.(id)
        : undefined;
      // Detach synchronously above, but let provider cancellation start even
      // while the Goal's paused row is waiting on its persistence barrier.
      if (goalPause) {
        goalPause.catch(() => {});
      }
      await coordinator.ensureQueueRestored(id);
      assertAuthority?.();
      holdIfHeld(id);
      // Abort is urgent. A pending steer/send command may itself need this
      // cancellation to settle, so never serialize Stop behind that promise.
      coordinator.stop(id, options, lifecycle);
      await state.aborting;
      await goalPause;
      await state.commands.catch(() => {});
      await flushed(id);
      if (!coordinator.hasPendingQueuedWork(id) && isCurrent()) {
        deps.hub?.publish({ type: 'queue_emptied', sessionId: id });
      }
      return project(coordinator.getProjection(id));
    }
    if (deps.createContextRecoveryRollover) {
      rollover = deps.createContextRecoveryRollover({
        assertCurrent,
        replay: async (id, ...args) => {
          const clientId = executor.recoveryGroupInputId(id);
          if (!clientId) return executor.replay(id, ...args);
          const run = getGroupRun(id, clientId);
          return run ? withGroupInput(id, run, () => executor.replay(id, ...args)) : { accepted: false };
        },
        drainHistories: () => executor.drainHistories(),
        behindDurableWrites: (...args) => executor.behindDurableWrites(...args),
        resetWireNotes: id => executor.resetWireNotes(id),
        readAutoReviewHistory: id => executor.readAutoReviewHistory(id),
        noteRebuilt: id => executor.noteRecoveryRebuilt(id),
        coordinator: {
          hasPendingQueuedWork: id => coordinator.hasPendingQueuedWork(id),
          hasInFlightPreSendAutoResume: id => coordinator.hasInFlightPreSendAutoResume(id),
          getInputAbortSignal: id => coordinator.getInputAbortSignal(id),
          skippedOversizedInputClientId: (id, claim) =>
            closing || stateFor(id).closed || !isCurrent() ? undefined : coordinator.skippedOversizedInputClientId(id, claim),
          // As the desktop (contextRecoveryRebuilt): the coordinator's clear, synchronously. A
          // context overflow's error is not in the queue snapshot, so the clear writes nothing.
          // Nothing changes once the runtime is closing, the task is closed or the owner changed.
          clearError(id) {
            if (closing || stateFor(id).closed || !isCurrent()) return;
            coordinator.clearError(id);
          },
        },
      });
    }
    function goalInputBlocked(id) {
      return coordinator.shouldQueueNewTurn(id) || executor.isRunning(id)
        || deps.getMaker().getSession(id)?.isTurnRunning?.() === true
        || (deps.interactions?.pending(id)?.length ?? 0) > 0;
    }
    function setInteractionLock(id, lock, locked, options) {
      const projection = coordinator.setInteractionLock(id, lock, locked, options);
      if (!locked && isCurrent() && mayStartQueuedDispatch(id)
          && !executor.pendingGoalSettlement(id) && !goalInputBlocked(id)) {
        deps.goalInputIdle?.(id);
      }
      return projection;
    }
    const api = {
      goalInputBlocked,
      withGoalTurn: (id, signal, assertAuthority, dispatch) =>
        commandWithRouteLock(id, async (state, admission, routeSignal) => {
          const check = () => {
            routeSignal.throwIfAborted();
            refuseWhileHeld();
            assertCurrent();
            assertAuthority();
            assertTaskNotBeingRemoved(id);
            if (closing || state.closed || state.admission !== admission) {
              throwIpcError('PRECONDITION_FAILED', 'Goal input was cancelled');
            }
          };
          check();
          if (goalInputBlocked(id)) return;
          const row = await deps.readSession(id);
          check();
          if (!row || row.status !== 'active' || row.remoteHostId || row.agentDeviceId || row.groupLane
              || !mayStartQueuedDispatch(id)) {
            throwIpcError('PRECONDITION_FAILED', 'Goal requires an active local task');
          }
          await deps.applyPendingAgentSwitch?.(id, {
            routeLockHeld: true, signal: routeSignal, assertRouteCurrent: check,
          });
          check();
          const next = await deps.readSession(id);
          check();
          const session = await executor.restoreSession(id, storedSessionOptions(next), check);
          check();
          if (goalInputBlocked(id)) return;
          const assertMarkerCurrent = () => {
            if (ownerStopping || closing || state.closed) {
              throwIpcError('PRECONDITION_FAILED', 'Goal input runtime is stopping');
            }
            assertCurrent();
            assertAuthority();
          };
          const abandon = await executor.beginHostTurn(id, check, assertMarkerCurrent);
          let accepted = false;
          let reservation;
          try {
            check();
            await executor.startGitBaseline(id, routeSignal);
            check();
            return await dispatch(
              session, routeSignal, check, () => { accepted = true; },
              (generation, observe) => {
                check();
                reservation = executor.reserveGoalTurn(id, session, generation, observe);
                return reservation;
              },
            );
          } catch (error) {
            if (accepted && reservation) {
              try { await executor.abort(id, reservation); }
              catch (abortError) {
                log.warn('Failed to stop Goal turn after persistence error', { sessionId: id, error: errorText(abortError) });
              }
            }
            throw error;
          } finally {
            if (!accepted) await abandon?.();
          }
        }, signal),
      wireHostSession: session => { assertCurrent(); executor.wireHostSession(session); },
      beginHostTurn: id => command(id, () => executor.beginHostTurn(id)),
      cancelUndispatchedHostTurn: id => executor.cancelUndispatchedHostTurn(id),
      noteSilentStopUserSend: id => executor.noteSilentStopUserSend(id),
      onSilentStopSettled: (id, listener) => executor.onSilentStopSettled(id, listener),
      // The IM turn already holds the send lock. A queued window command can
      // be waiting for this lock, so this preparation must not wait for it.
      async beginImTurnUnderSendLock(id) {
        refuseWhileHeld();
        assertCurrent();
        assertTaskNotBeingRemoved(id);
        if (closing || stateFor(id).closed) throw new Error('session is closed');
        return executor.beginHostTurn(id);
      },
      noteSilentStopUserSend: id => autoResume.silentStopAutoResumeGuard.noteUserSend(id),
      onSilentStopSettled: (...args) => executor.onSilentStopSettled(...args),
      imBehindDurableWrites(id, label, write) {
        assertCurrent();
        return executor.behindDurableWrites(id, label, write);
      },
      taskActionInput: id => readTaskActionInput(id, sessionId => deps.getMaker()?.getSession(sessionId), coordinator),
      schedulerQueue: () => ({ ...scheduleBridge,
        ensureQueueRestored: id => command(id, () => coordinator.isQueueRestored(id)),
        isSessionBusy: id => { assertCurrent(); return scheduleBridge.isSessionBusy(id); },
        hasPendingInput: id => {
          if (closing) throw new Error('session is closed');
          assertCurrent(); return scheduleBridge.hasPendingInput(id);
        },
        enqueuePrompt: req => command(req.sessionId, async (_state, admission) => {
          refuseWhileHeld();
          // The bridge reads metadata and the stored row before enqueue. Keep
          // the original command generation across every one of those reads.
          scheduleAdmissions.set(req.sessionId, admission);
          try { return await scheduleBridge.enqueuePrompt(req); }
          finally { scheduleAdmissions.delete(req.sessionId); }
        }),
        removeQueuedPrompt: (id, clientId) => {
          // Coordinator owns the immediate cancellation; persist() serializes its snapshot.
          assertCurrent(); coordinator.remove(id, clientId);
        },
        getLastUserActionAt: id => states.get(id)?.lastUserActionAt ?? null,
      }),
      isTurnRunning: executor.isRunning,
      isTurnSettling: executor.isSettling,
      isLiveTurnRunning: coordinatorDeps.isLiveTurnRunning,
      drainHistories: () => executor.drainHistories(),
      isTurnRecovering: executor.isRecovering,
      isTurnContinuationPending: id => executor.isRecovering(id) || isAutoResumeHeld(id),
      /** Closes a task's idle runtime with the executor letting go of it first (turn-executor.mjs). */
      closeRuntime: id => { assertCurrent(); return executor.closeRuntime(id); },
      /** No input can enter while companion removal stops the task and commits its final status. */
      async withTaskInputSuspended(ids, work) {
        assertCurrent();
        const targets = ids.map(stateFor);
        for (const state of targets) {
          state.removalHolds += 1;
          state.admission += 1;
        }
        try { return await work(); }
        finally { for (const state of targets) state.removalHolds -= 1; }
      },
      /** This runtime's context recovery rollover (null when recovery is not assembled). */
      contextRecoveryRollover: () => rollover,
      rebuildCompanionContext: (id, assertHome) => commandWithRouteLock(id, async (_state, _admission, signal) => {
        const check = () => { assertCurrent(); refuseWhileHeld(); assertHome(); };
        check();
        if (executor.isRunning(id) || coordinator.hasPendingQueuedWork(id)) return 'busy';
        if (!rollover) throw new Error('COMPANION_CONTEXT_UNAVAILABLE');
        await rollover.prepareNativeSessionRecovery(id, null, check, signal);
        return 'rebuilt';
      }),
      /** The engine of a task as its message persistence knows it. */
      sessionDbAgentKind: id => executor.sessionDbAgentKind(id),
      recordRuntimeControlError: (id, data) => executor.recordRuntimeControlError(id, data),
      /** Forgets a task's working-directory recovery at its archive or delete (turn-executor.mjs). */
      discardWorkingDirectoryRecovery: id => executor.discardWorkingDirectoryRecovery(id),
      /** Rows of a task's turn not in the database yet (turn-executor.mjs liveHistory). */
      liveHistory: id => executor.liveHistory(id),
      /** Starting a task's runtime outside a turn, as a send starts it (turn-executor.mjs startPorts). */
      startPorts: () => executor.startPorts,
      orcaCoordinator: () => coordinator,
      /** Keep a remote control operation inside this owner's serialized queue command. */
      sessionControlCommand(id, work, options) {
        return command(id, async () => {
          refuseWhileHeld();
          const result = await work(coordinator);
          await flushed(id);
          // The Host broker keeps answered permission/question cards deferred
          // while execution is paused. Deliver them only after resume is durable.
          if (options?.resumeInteractions && result?.ok === true) {
            assertCurrent();
            refuseWhileHeld();
            deps.interactions?.resume?.(id);
          }
          return result;
        });
      },
      compactControl(id, instructions, beforeMutation, beforeDelivery) {
        return commandWithRouteLock(id, async () => {
          refuseWhileHeld();
          const check = async () => { assertCurrent(); refuseWhileHeld(); await beforeMutation?.(); };
          const row = await deps.readSession(id);
          await check();
          if (!row) throwIpcError('NOT_FOUND', 'Session does not exist');
          const previous = deps.getMaker()?.getSession(id);
          let restored = false;
          try {
            const live = previous ?? await executor.restoreSession(id, storedSessionOptions(row), check);
            restored = !previous;
            await check();
            const isAcp = live?.agentKind === 'acp';
            if (!isAcp && !live?.capabilities.manualCompact?.supported) {
              throwIpcError('UNSUPPORTED_CAPABILITY', 'This agent does not support manual context compaction');
            }
            if (!live || typeof live.compactSession !== 'function') {
              throwIpcError('UNSUPPORTED_CAPABILITY', 'This agent does not support manual context compaction');
            }
            const deliveryCheck = (live.agentKind === 'pi' || isAcp) ? beforeDelivery : undefined;
            let result;
            try {
              result = await live.compactSession(instructions, deliveryCheck);
            } catch (error) {
              if (error instanceof Error && (error.name === 'NotSupportedError' || error.code === 'UNSUPPORTED_CAPABILITY')) {
                throwIpcError('UNSUPPORTED_CAPABILITY', error.message || 'This agent does not support manual context compaction');
              }
              throw error;
            }
            await check();
            return result;
          } finally {
            if (restored) await executor.closeRuntime(id);
          }
        });
      },
      /** Queue or immediately dispatch a Claude Code `/compact` turn through the input coordinator. */
      compact(id, createOpts, opts, beforeMutation) {
        if (!createOpts || typeof createOpts !== 'object') {
          throwIpcError('INVALID_PARAMS', 'createOpts required');
        }
        if (createOpts.agentKind !== 'claude-code') {
          throwIpcError('INVALID_PARAMS', 'compact only supports claude-code sessions');
        }
        const boundary = parseControlBoundary(id, opts);
        const userName = opts && typeof opts === 'object' && typeof opts.userName === 'string'
          ? opts.userName : undefined;
        return command(id, async () => {
          refuseWhileHeld();
          await beforeMutation?.();
          assertControlBoundary(id, boundary);
          const stored = await deps.readSession(id);
          assertCurrent();
          refuseWhileHeld();
          await beforeMutation?.();
          if (!stored) throwIpcError('NOT_FOUND', 'Session does not exist');
          if (stored.source === 'review') {
            throwIpcError('PRECONDITION_FAILED', 'Review tasks cannot accept external input');
          }
          if (makerKind(stored.agentKind) !== 'claude-code') {
            throwIpcError('INVALID_PARAMS', 'compact only supports claude-code sessions');
          }
          const result = await coordinator.compact(id, storedSessionOptions(stored), {
            ...(userName !== undefined ? { userName } : {}),
            beforeMutation: async (reconciledCreateOpts) => {
              assertCurrent();
              refuseWhileHeld();
              await beforeMutation?.();
              if (reconciledCreateOpts && reconciledCreateOpts.agentKind !== 'claude-code') {
                throwIpcError('INVALID_PARAMS', 'compact only supports claude-code sessions');
              }
              const latest = await deps.readSession(id);
              assertCurrent();
              refuseWhileHeld();
              if (!latest) throwIpcError('NOT_FOUND', 'Session does not exist');
              if (makerKind(latest.agentKind) !== 'claude-code') {
                throwIpcError('INVALID_PARAMS', 'compact only supports claude-code sessions');
              }
            },
          });
          return project(result);
        });
      },
      assertOrcaDispatchAllowed() {
        refuseWhileHeld();
        assertCurrent();
        if (closing || ownerStopping) throwIpcError('PRECONDITION_FAILED', 'The service is stopping');
      },
      async tagDirectWorkerCreateOpts(id, createOpts) {
        if (!deps.readModelGroupAutoSwitchMode || !createOpts || typeof createOpts !== 'object') return;
        const mode = await deps.readModelGroupAutoSwitchMode(id, createOpts).catch(() => null);
        if (mode) modelGroupInputs.set(createOpts, mode);
        else modelGroupInputs.delete(createOpts);
      },
      rememberDirectWorkerInput(runtime, generation, item, signal) {
        if (item?.createOpts?.orcaRole === 'worker') workerInputs.add(item.createOpts);
        return coordinator.rememberDirectWorkerInput(runtime, generation, item, signal);
      },
      enqueueOrca(id, item, onQueueOwned, assertAdmission) {
        return command(id, async () => {
          api.assertOrcaDispatchAllowed();
          assertAdmission();
          await coordinator.enqueueDurably(id, item, () => {
            api.assertOrcaDispatchAllowed();
            assertAdmission();
            return true;
          }, onQueueOwned);
        });
      },
      cancelUsageLimitWait: id => coordinator.cancelUsageLimitWait(id),
      refreshQueuedRoute: (id, route) => coordinator.refreshQueuedRoute(id, route),
      /** A context recovery's replay was accepted (the recovery factory's onRebuilt). */
      noteContextRecoveryRebuilt: id => executor.noteRecoveryRebuilt(id),
      wakeSession: (id, reason) => coordinator.wakeSession(id, reason),
      profileRouteStartupSignal: () => routeStartup.signal,
      capturePiSkillPreparation(id) {
        refuseWhileHeld();
        assertCurrent();
        const state = stateFor(id);
        const admission = state.admission;
        return () => {
          refuseWhileHeld();
          assertCurrent();
          if (closing || state.closed || state.admission !== admission) throw new Error('input cancelled before acceptance');
        };
      },
      preparePiSkillRuntime: (id, dir, options = {}) => commandWithRouteLock(id, async (state, admission) => {
        const check = () => {
          refuseWhileHeld();
          options.assertPreparationCurrent?.();
          assertCurrent();
          if (state.closed || state.admission !== admission) throw new Error('input cancelled before acceptance');
        };
        check();
        if (options.applyPendingOwnerSelection) {
          // A bad task must be rejected before the pending selection can write.
          await executor.assertPiSkillPreparationReady(id, dir, check, true);
          await deps.applyPendingAgentSwitch?.(id, {
            nextInputChars: options.nextInputChars,
            expectedPiModel: options.expectedPiModel,
            assertPreparationCurrent: check,
          });
          check();
        }
        await executor.preparePiSkillRuntime(id, dir, options.preferences ?? {}, check);
        check();
      }),
      restoreSession: (id, check) => commandWithRouteLock(id, async () => {
        await check(); assertCurrent();
        const previous = deps.getMaker()?.getSession(id);
        const session = await executor.restoreSession(id, storedSessionOptions(await deps.readSession(id)), check);
        try {
          await check(); assertCurrent();
        } catch (err) {
          if (!previous && session) {
            await deps.getMaker()?.closeSessionIfCurrent?.(session, 'requested', { onlyIfIdle: true }).catch(() => {});
          }
          throw err;
        }
        return session;
      }),
      enqueueDurableWrite: (id, label, fn) => command(id, () => executor.enqueueDurableWrite(id, label, fn)),
      projection: id => project(coordinator.getProjection(id)),
      async getProjection(id) {
        // The held runtime can still show the write failure after disposal has started.
        if (closing && profileHold && !ownerStopping && states.has(id)) {
          assertCurrent();
          return api.projection(id);
        }
        return command(id, () => api.projection(id));
      },
      inputStatus: (id, clientId) => command(id, async () => {
        const projection = api.projection(id);
        // Before the recovery point below: during context recovery the claimed input is the recovery
        // point too, but it is still being answered.
        if (executor.isInputRunning(id, clientId) || executor.isInputRecovering(id, clientId)) return 'running';
        // An automatic resume continues this input (waiting for its backoff, or its resumed turn running).
        if (resumeOrigins.get(id) === clientId) return 'running';
        // A recovery point names its input as clientId (before dispatch) or as item (a stored turn
        // whose dispatch failed): either way the input stopped there.
        if ((projection.recovery?.clientId ?? projection.recovery?.item?.clientId) === clientId) return 'interrupted';
        if (projection.pendingQueue.some(item => item.clientId === clientId)) return 'queued';
        const known = await deps.getPersistedClientIds?.(id, [clientId]);
        assertCurrent();
        return known?.has(clientId) ? 'recorded' : 'unknown';
      }),
      async enqueueFeishuCard(id, item, check, feishuGuestScope, feishuCardReply) {
        const target = await api.enqueue(id, item, {
          feishuCard: true, feishuGuestScope, feishuCardReply,
          autoReviewUserText: { kind: 'delegated-continuation' }, inheritTargetPlanMode: true,
          validateTarget: async () => {
            const stored = await deps.readSession(id, { forHandoff: true, forFeishuCard: true });
            check();
            return stored ? { ok: true } : { ok: false, errorCode: 'CARD_TARGET_GONE' };
          },
          taskActionDeliveryGuard: async () => { check(); },
          requireDurable: true,
        });
        if (!target?.ok) throw new Error('CARD_TARGET_GONE');
      },
      async enqueueCompanion(id, item, assertHome) {
        if (getDeviceLinkInvokeContext()?.sharedTask)
          throwIpcError('PERMISSION_DENIED', 'Companion input requires a same-account device');
        let started = false;
        try {
          return await api.enqueue(id, item, {
            companion: true,
            autoReviewUserText: { kind: 'delegated-continuation' },
            inheritTargetPlanMode: true,
            validateTarget: async () => {
              assertHome();
              const stored = await deps.readSession(id, { forHandoff: true });
              assertHome();
              return stored?.companionReady ? { ok: true } : { ok: false, errorCode: 'MEMBER_UNAVAILABLE' };
            },
            taskActionDeliveryGuard: async () => { assertHome(); },
            onQueueAcceptanceStarted: () => { started = true; },
          });
        } catch (error) {
          if (started) throw Object.assign(new Error('DELIVERY_UNKNOWN'), { cause: error });
          throw error;
        }
      },
      /** Only the in-process Chat executor can create this input and bind its live lease. */
      async dispatchGroup(input, assertCurrentRun) {
        const id = input.targetSessionId;
        const clientId = input.clientId;
        return runOutsideDeviceLinkInvokeContext(() => command(id, async (state, admission) => {
          const assertLive = () => {
            api.assertOrcaDispatchAllowed();
            assertCurrentRun();
            input.assertDispatchCurrent?.();
            if (state.closed || state.admission !== admission) throw new Error('STALE_EXECUTOR');
          };
          assertLive();
          const row = await deps.readSession(id);
          assertLive();
          const groupTask = input.groupAssistantTask || (input.origin?.kind === 'session' && input.origin.groupThread);
          if (!row.groupLane && !groupTask) throw new Error('LANE_UNAVAILABLE');
          assertHostTaskExecutionSupported(row, Boolean(deps.getOrca?.()), row.groupLane === true || row.companionReady === true);
          if (coordinator.hasKnownClientId(id, clientId) || (await deps.getPersistedClientIds?.(id, [clientId]))?.has(clientId)) {
            assertLive();
            await input.onAccepted();
            return { ok: true, targetSessionId: id, wakeKind: 'already-active' };
          }
          const queued = composeInput({
            clientId, text: input.message, persistedContent: input.persistedContent,
            files: input.attachments?.map(toGroupTaskFile),
          }, row, {
            origin: input.origin, autoReviewUserText: input.autoReviewUserText, inheritTargetPlanMode: !input.toolsDisabled,
          });
          if (input.toolsDisabled) queued.toolsDisabled = true;
          bindTaskActionInput(id, queued, async () => { assertLive(); });
          const prepared = await prepareAttachments(id, queued, admission);
          const run = { clientId, assertCurrent: assertLive, toolsDisabled: input.toolsDisabled === true };
          const runs = groupRuns.get(id) ?? new Map();
          runs.set(clientId, run);
          groupRuns.set(id, runs);
          const removeAccepted = acceptedCallbacks.registerOwned(clientId, input.onAccepted);
          let accepted = false;
          let pausedBeforeWrite;
          try {
            assertLive();
            await input.onQueued?.(clientId);
            assertLive();
            // Keep the inner durable admission locked until file ownership also reaches disk.
            pausedBeforeWrite = pauseForWrite(id);
            await coordinator.enqueueDurably(id, prepared.item, () => { assertLive(); return true; }, () => {
              if (prepared.ownerId) attachmentOwnership.activateCurrentOwner(id, clientId, prepared.ownerId);
            });
            await attachmentOwnership.markDurable(id, clientId, prepared.ownerId ?? undefined);
            accepted = true;
            return { ok: true, targetSessionId: id, wakeKind: 'queued' };
          } finally {
            try {
              if (!accepted) {
                removeAccepted();
                if (runs.get(clientId) === run) forgetGroupInput(id, clientId);
                if (coordinator.hasPendingQueueItem(id, clientId)) {
                  coordinator.remove(id, clientId);
                  await flushed(id);
                }
                if (prepared.ownerId) await attachmentOwnership.discardSpecific(id, clientId, prepared.ownerId);
              }
            } finally {
              // Release even when the cleanup flush rejects: a leaked holder keeps
              // `execution-pause` after the owner resume clears only its own flag.
              if (pausedBeforeWrite !== undefined)
                releaseWritePause(id, pausedBeforeWrite, { resume: !state.persistenceError });
            }
          }
        }));
      },
      isGroupInputLive: (id, clientId) => executor.isInputRunning(id, clientId)
        || executor.isInputRecovering(id, clientId) || resumeOrigins.get(id) === clientId
        || coordinator.hasQueuedItemWhere(id, item => queuedInputBelongsTo(item, value => value === clientId)),
      groupLaneAdmission(id) {
        const scope = groupDispatch.getStore();
        if (scope?.id !== id || getGroupRun(id, scope.run.clientId) !== scope.run) return null;
        scope.run.assertCurrent();
        return scope.run.assertCurrent;
      },
      activeGroupInput(id) {
        const active = coordinator.getAcceptedInputProvenance(id);
        return active ? groupInput(id, active.clientId)?.clientId : undefined;
      },
      async stopGroupInput(id, clientId) {
        const owns = value => isCurrent() && value === clientId;
        await stopOwnedSessionInput({ sessionId: id, owns,
          queue: {
            ensureQueueRestored: task => coordinator.ensureQueueRestored(task),
            getQueueControlSnapshot: task => coordinator.getQueueControlSnapshot(task),
            remove: (task, key) => coordinator.remove(task, key),
          },
          activeInput: () => coordinator.getAcceptedInputProvenance(id),
          withSessionLock: withSessionRouteLock,
          flush: flushed,
          stopTurn: async stillOwned => {
            if (!stillOwned()) return;
            // The check and stop are synchronous. Later user input keeps its queue.
            coordinator.stop(id, { keepQueue: true });
            await stateFor(id).aborting;
            await flushed(id);
          },
        });
        forgetGroupInput(id, clientId);
      },
      // The optional third argument is supplied only by the in-process handoff adapter.
      // HTTP/IPC input still goes through composeInput's untrusted-field filter.
      async enqueue(id, item, handoff, userInputOptions, schedulerContinuation, assertCompanionInput) {
        assertTaskNotBeingRemoved(id);
        const continuationNotQueued = () => throwIpcError(
          'PRECONDITION_FAILED', 'Interrupted scheduled continuation was not queued; please continue again',
        );
        if (!handoff && !schedulerContinuation && item?.text === CONTINUE_AFTER_APP_EXIT_PROMPT
          && userInputOptions !== undefined && deps.resumeInterruptedScheduleRun) {
          const enqueued = Promise.withResolvers();
          let didEnqueue = false;
          const resumed = await deps.resumeInterruptedScheduleRun(id, async req => {
            scheduleBridge.trackPrompt(item.clientId, req);
            try {
              await api.enqueue(id, item, undefined, userInputOptions, req, assertCompanionInput);
              didEnqueue = true;
              enqueued.resolve();
              return { clientId: item.clientId };
            } catch (error) {
              scheduleBridge.releasePrompt(id, item.clientId);
              throw error;
            }
          });
          if (resumed) {
            const completion = resumed.completion.then(() => {
              if (!didEnqueue) continuationNotQueued();
            });
            void completion.catch(error => log.warn('manual scheduled continuation failed', { sessionId: id, error: errorText(error) }));
            await Promise.race([enqueued.promise, completion]);
            return api.projection(id);
          }
        }
        const admission = stateFor(id).admission;
        const caller = getDeviceLinkInvokeContext();
        const assertDeliveryAccess = caller?.assertInputDeliveryAccess;
        const ordinaryInput = !handoff && userInputOptions !== undefined && !caller?.sharedTask;
        const claimsRemoteAssignment = !handoff && item?.origin?.kind === 'orca';
        const generation = ordinaryInput || handoff ? coordinator.getGeneration(id) : undefined;
        const expectedClearBoundary = readExpectedClearBoundary(userInputOptions);
        let wakeAfterRouteLock = false;
        // The write guard this input holds; `releaseWriteGuard` gives it back exactly once
        // (the guard owns its pause, so a failed write no longer keeps the holder, #14970/#15052).
        let pausedBeforeWrite = false;
        let writeGuardReleased = false;
        const releaseWriteGuard = () => {
          if (writeGuardReleased) return;
          writeGuardReleased = true;
          releaseWritePause(id, pausedBeforeWrite);
        };
        const assertAdmitted = state => {
          assertCurrent();
          refuseWhileHeld();
          assertDeliveryAccess?.();
          if (closing || state.closed || admission !== state.admission
              || (generation !== undefined && !coordinator.isGenerationCurrent(id, generation))) {
            throwIpcError('PRECONDITION_FAILED', 'REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded');
          }
          assertExpectedClearBoundary(id, expectedClearBoundary);
        };
        const finishEnqueue = () => {
          // A known ID or a Continue of a failed queue head can return without
          // inserting this input. Confirm retention in the command before the
          // wake microtask can dispatch and finish it.
          if (schedulerContinuation && !coordinator.hasQueuedItemWhere(id, pending =>
            pending.clientId === item.clientId && pending.origin?.kind === 'scheduler'
              && pending.origin.runId === schedulerContinuation.origin.runId)) {
            // enqueue can accept an already-known ID without retaining an item.
            // The continuation is rejected, so its callback has no dispatch.
            acceptedCallbacks.discard(item.clientId);
            continuationNotQueued();
          }
          return api.projection(id);
        };
        const enqueue = async (state, routeSignal) => {
          const readOptions = handoff ? { forHandoff: true, ...(handoff.feishuCard && { forFeishuCard: true }) } : ordinaryInput ? { forUserInput: true } : undefined;
          const candidate = claimsRemoteAssignment || assertCompanionInput ? await deps.readSession(id, readOptions) : undefined;
          const check = () => assertAdmitted(state);
          const checkCompanion = stored => {
            assertHostTaskExecutionSupported(stored, Boolean(deps.getOrca?.()), stored.companionReady === true);
            if (!handoff && (ordinaryInput || caller) && !assertCompanionInput)
              throwIpcError('PRECONDITION_FAILED', 'Companion input authority is missing');
            assertCompanionInput?.(stored);
          };
          const checkCompanionPreflight = () => {
            if (!assertCompanionInput) return;
            check();
            checkCompanion(candidate);
          };
          checkCompanionPreflight();
          let remoteAssignment;
          if (claimsRemoteAssignment) {
            assertAdmitted(state);
            remoteAssignment = readRemoteWorkerAssignment(item, candidate);
            // A rejected remote assignment must not wake a persisted queue.
            await runOutsideDeviceLinkInvokeContext(() => coordinator.ensureQueueRestored(id));
            assertAdmitted(state);
            remoteAssignment.assertAccess();
          }
          if (coordinator.hasKnownClientId(id, item?.clientId)) {
            handoff?.onQueueAcceptanceStarted?.();
            await flushed(id);
            assertCurrent();
            checkCompanionPreflight();
            remoteAssignment?.assertAccess();
            return finishEnqueue();
          }
          const known = await deps.getPersistedClientIds?.(id, [item?.clientId]);
          assertCurrent();
          checkCompanionPreflight();
          remoteAssignment?.assertAccess();
          if (known?.has(item?.clientId)) {
            handoff?.onQueueAcceptanceStarted?.();
            return finishEnqueue();
          }
          check();
          const stored = candidate ?? await deps.readSession(id, readOptions);
          if (handoff && !stored) {
            assertCurrent();
            return { ok: false, errorCode: 'NOT_FOUND', message: 'Session does not exist' };
          }
          if ((handoff || ordinaryInput || assertCompanionInput) && (stored.botId || stored.source === 'bot')) {
            checkCompanion(stored);
          }
          const restore = ordinaryInput && stored.status === 'archived';
          if (restore) {
            if (!routeSignal) return NEEDS_ARCHIVE_RESTORE_LOCK;
            const scheduledDeviceAgent = deps.supportsScheduledDeviceAgent === true && isScheduledDeviceAgentTask(stored);
            assertHostTaskExecutionSupported(stored, Boolean(deps.getOrca?.()), false, scheduledDeviceAgent);
            await deps.getOrca?.()?.assertLocalExecution(id, stored);
            if (!scheduledDeviceAgent) deps.assertProviderExecutionSupported?.(id, stored.providerId, stored.sdkSessionId);
          }
          const queued = composeInput(item, stored, handoff, remoteAssignment);
          if (assertCompanionInput || (stored.orcaRemoteLead && assertDeliveryAccess && item.durableDelivery === true)) {
            if (item.clientId.length > 256) throwIpcError('INVALID_PARAMS', 'Invalid clientId');
            queued.durableDelivery = true;
          }
          if (handoff) bindTaskActionInput(id, queued, handoff.taskActionDeliveryGuard);
          const prepared = await prepareAttachments(id, queued, admission);
          if (schedulerContinuation) {
            prepared.item.origin = schedulerContinuation.origin;
            if (schedulerContinuation.inheritTargetPlanMode) {
              prepared.item.createOpts.planMode = Boolean(stored.planModeEnabled);
            }
            markManualSchedulerContinuation(prepared.item);
            acceptedCallbacks.register(item.clientId, () => schedulerContinuation.onAccepted({
              permissionMode: prepared.item.createOpts.permissionMode,
              planMode: prepared.item.createOpts.planMode,
            }), schedulerContinuation.onAcceptedRollback);
          }
          let accepted = false;
          let writeStarted = false;
          let releaseFirstGroupInput;
          try {
            if (handoff) await handoff.taskActionDeliveryGuard();
            if (assertCompanionInput) checkCompanion(await deps.readSession(id, readOptions));
            check();
            remoteAssignment?.assertAccess();
            if (queued.durableDelivery && hasInputDeliveryCancellation(id, item.clientId)) {
              await flushed(id);
              check();
              return finishEnqueue();
            }
            const commitAutoTitle = deps.prepareDeviceLinkAutoTitle?.(id, prepared.item);
            if (restore) {
              await deps.restoreArchivedSessionForSend(id, {
                assertAdmitted: check,
                signal: routeSignal,
              });
              // The restore is a durable task transition. If admission changes
              // after it commits, leave the task active without accepting this input.
              check();
            }
            state.lastUserActionAt = Date.now();
            if (deps.isWorktreeProvisioningBlocked?.(id)) {
              coordinator.setInteractionLock(id, WORKTREE_PROVISIONING_LOCK_ID, true, { preserveOnStop: true });
            }
            pausedBeforeWrite = pauseForWrite(id);
            // The coordinator may mutate the queue before reporting a failure.
            handoff?.onQueueAcceptanceStarted?.();
            writeStarted = true;
            if (handoff?.onFirstGroupInputAccepted) {
              releaseFirstGroupInput = acceptedCallbacks.registerOwned(item.clientId, handoff.onFirstGroupInputAccepted);
            }
            coordinator.enqueue(id, prepared.item, { resumeRestorePausedQueue: !!assertCompanionInput && !schedulerContinuation });
            accepted = true;
            if (prepared.ownerId) attachmentOwnership.activateCurrentOwner(id, item.clientId, prepared.ownerId);
            await flushed(id);
            if ((remoteAssignment || handoff?.companion || handoff?.requireDurable || assertCompanionInput) && state.persistenceError) throw state.persistenceError;
            await attachmentOwnership.markDurable(id, item.clientId, prepared.ownerId ?? undefined);
            commitAutoTitle?.();
            if (routeSignal) wakeAfterRouteLock = true;
            else if (remoteAssignment) runOutsideDeviceLinkInvokeContext(releaseWriteGuard);
            else releaseWriteGuard();
            const projection = await finishEnqueue();
            remoteAssignment?.assertAccess();
            return projection;
          } catch (error) {
            if (remoteAssignment && writeStarted)
              throw new Error('[DELIVERY_UNKNOWN] Worker assignment was not confirmed. Check this input before retrying.');
            throw error;
          } finally {
            if (!accepted) releaseFirstGroupInput?.();
            if (!accepted && schedulerContinuation) acceptedCallbacks.discard(item.clientId);
            if (!accepted && prepared.ownerId) await attachmentOwnership.discardSpecific(id, item.clientId, prepared.ownerId);
          }
        };
        // The guard is given back outside the route lock: releasing it schedules a drain, and
        // a drain must take that lock as an independent operation. A persistence failure must
        // not strand the guard either — the queue's own failure pause keeps the lock instead.
        try {
          if (!handoff) {
            const result = await command(id, state => enqueue(state), { restoreQueue: !claimsRemoteAssignment });
            if (result !== NEEDS_ARCHIVE_RESTORE_LOCK) return result;
          }
          // Handoff, runtime starts, and direct sends take command -> route lock.
          // Deletion takes the route lock first; its Stop cancels lock admission
          // before draining the commands. A write that already holds the lock
          // must finish its own admission checks and release it normally.
          const result = await command(id, async state => {
            assertAdmitted(state);
            const signal = inputRouteSignal(id, generation);
            let acquired = false;
            try {
              return await withSessionRouteLock(id, async () => {
                acquired = true;
                if (!handoff) return enqueue(state, signal);
                const target = await handoff.validateTarget();
                if (!target.ok) return target;
                assertAdmitted(state);
                // A refused target must not load or reconcile its durable queue.
                await coordinator.ensureQueueRestored(id);
                assertAdmitted(state);
                const queued = await enqueue(state, signal);
                return queued?.ok === false ? queued : target;
              }, signal);
            } catch (error) {
              if (!acquired && signal.aborted) assertAdmitted(state);
              throw error;
            }
          }, { restoreQueue: !handoff });
          const state = states.get(id);
          // A drain scheduled inside the route lock inherits its async context.
          // Start it after release so its send takes the lock as an independent operation.
          if (!wakeAfterRouteLock || !state || !isCurrent() || closing || state.closed
              || state.persistenceError || state.admission !== admission
              || !coordinator.isGenerationCurrent(id, generation)) return result;
          return handoff ? result : api.projection(id);
        } finally {
          releaseWriteGuard();
        }
      },
      /**
       * Capture the input epoch before any asynchronous preparation. The stamp is
       * attached by the Device Link adapter and checked again by the turn executor.
       */
      assertRemoteInputControlBoundary(id, opts) {
        const check = parseControlBoundary(id, opts);
        return command(id, () => {
          const currentBoundary = assertControlBoundary(id, check);
          return {
            expectedClearBoundaryMs: currentBoundary,
            expectedInputGeneration: check.expectedInputGeneration,
            inputAbortSignal: coordinator.getInputAbortSignal(id, check.expectedInputGeneration),
          };
        });
      },
      /** The desktop-compatible direct maker:send path, using the full turn executor transaction. */
      send(id, message, createOpts, sendOpts) {
        const signal = inputRouteSignal(id);
        return command(id, () => {
          refuseWhileHeld();
          if (deps.isWorktreeProvisioningBlocked?.(id)) {
            throwIpcError('PRECONDITION_FAILED', 'Worktree is not ready yet; wait or retry worktree creation first');
          }
          return executor.send(id, message, createOpts, sendOpts, signal);
        });
      },
      stop,
      stopCompanion: (id, assertAuthority) => stop(id, { keepQueue: false }, undefined, assertAuthority),
      async resume(id, options) {
        if (stateFor(id).closed) return api.projection(id);
        return command(id, async (state, admission) => {
          refuseWhileHeld();
          await state.aborting?.catch(error => { if (executor.isRunning(id)) throw error; });
          await executor.retryPersistence(id);
          if (executor.pendingGoalSettlement(id)) {
            await settleAndWake(id);
            if (executor.pendingGoalSettlement(id)) {
              throwIpcError('PRECONDITION_FAILED', 'The previous Goal turn has not settled');
            }
          }
          if (state.persistenceError) await persist(id, state.snapshot, state.orcaReportsStopped);
          await flushed(id);
          if (state.admission !== admission) throw new Error('input cancelled before acceptance');
          state.persistenceError = null;
          coordinator.resume(id);
          if (options?.resumeExecution !== false) unpause(id);
          return api.projection(id);
        });
      },
      retryLastError: (id, opts) => command(id, () => {
        refuseWhileHeld();
        const confirmedRecoveryClientId = typeof opts?.confirmedRecoveryClientId === 'string' && opts.confirmedRecoveryClientId.trim().length > 0
          ? opts.confirmedRecoveryClientId.trim() : undefined;
        return coordinator.retryLastError(id, undefined, undefined, {
          ownerConfirmed: opts?.ownerConfirmed === true && Boolean(confirmedRecoveryClientId),
          confirmedRecoveryClientId,
        });
      }),
      clearError: id => command(id, () => coordinator.clearError(id)),
      steer(id, item, control) {
        return command(id, async (state, admission) => {
          refuseWhileHeld();
          if (deps.isWorktreeProvisioningBlocked?.(id)) {
            throwIpcError('PRECONDITION_FAILED', 'Worktree is not ready yet; wait or retry worktree creation first');
          }
          const prepared = await prepareAttachments(id, composeInput(item, await deps.readSession(id), control?.handoff), admission);
          if (control?.taskActionDeliveryGuard) bindTaskActionInput(id, prepared.item, control.taskActionDeliveryGuard);
          const commitAutoTitle = deps.prepareDeviceLinkAutoTitle?.(id, prepared.item);
          const previous = prepared.ownerId
            ? attachmentOwnership.activateCurrentOwner(id, item.clientId, prepared.ownerId) : null;
          let accepted = false;
          try {
            await control?.beforeMutation?.();
            accepted = await coordinator.steer(id, prepared.item, control?.expectedTurn ? {
              expectedTurnSession: control.expectedTurn.session,
              expectedTurnGeneration: control.expectedTurn.turnGeneration,
              beforeMutation: control.beforeMutation,
              touchUserSend: true,
              fallbackToTurn: false,
            } : undefined);
            if (accepted) {
              await flushed(id);
              await attachmentOwnership.markDurable(id, item.clientId, prepared.ownerId ?? undefined);
              commitAutoTitle?.();
            }
            return accepted;
          } finally {
            if (!accepted && prepared.ownerId) {
              attachmentOwnership.restoreCurrentOwner(id, item.clientId, previous);
              await attachmentOwnership.discardSpecific(id, item.clientId, prepared.ownerId);
            }
          }
        });
      },
      remove(id, clientId, options) {
        let mutation;
        try { mutation = readUnsentInputMutation(clientId, options); }
        catch { throwIpcError('INVALID_PARAMS', 'Invalid unsent input mutation'); }
        const caller = getDeviceLinkInvokeContext();
        if (mutation) {
          if (caller && (!caller.supportsUnsentInputs || !caller.assertInputDeliveryAccess))
            throwIpcError('PERMISSION_DENIED', 'Retained input requires a compatible same-account controller');
          const expected = readExpectedClearBoundary(options);
          return command(id, async () => {
            const row = await deps.readSession(id, { forUserInput: true });
            assertCurrent();
            refuseWhileHeld();
            caller?.assertInputDeliveryAccess?.();
            assertExpectedClearBoundary(id, expected);
            assertHostTaskExecutionSupported(row, Boolean(deps.getOrca?.()), row.companionReady === true,
              deps.supportsScheduledDeviceAgent === true && isScheduledDeviceAgentTask(row));
            if (row.companionReady && deps.mayStartCompanionDispatch?.(id) === false)
              throwIpcError('PRECONDITION_FAILED', 'Companion changed computers');
            const result = await coordinator.mutateUnsentInput(id, mutation);
            caller?.assertInputDeliveryAccess?.();
            return project(result);
          });
        }
        const removeInput = () => {
          const res = coordinator.remove(id, clientId);
          if (!coordinator.hasPendingQueuedWork(id) && isCurrent()) {
            deps.hub?.publish({ type: 'queue_emptied', sessionId: id });
          }
          return res;
        };
        if (options?.durableDelivery !== true) return mutate(id, removeInput);
        if (caller && !caller.assertInputDeliveryAccess)
          throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
        const expectedClearBoundary = readExpectedClearBoundary(options);
        return command(id, async state => {
          if (!clientId.trim() || clientId.length > 256) throwIpcError('INVALID_PARAMS', 'Invalid clientId');
          refuseWhileHeld();
          const row = await deps.readSession(id, { allowInactive: true });
          if (!supportsInputDelivery(row)) throwIpcError('UNSUPPORTED_CAPABILITY', 'Input delivery cancellation is unavailable for this task');
          caller?.assertInputDeliveryAccess?.();
          await coordinator.ensureQueueRestored(id);
          assertCurrent();
          caller?.assertInputDeliveryAccess?.();
          refuseWhileHeld();
          assertExpectedClearBoundary(id, expectedClearBoundary);
          const before = api.projection(id);
          if (before.steeringQueueClientIds.includes(clientId)
              || (!before.pendingQueue.some(item => item.clientId === clientId) && coordinator.hasKnownClientId(id, clientId))) {
            return { ...before, inputDeliveryCancelled: false };
          }
          const pausedForCancellation = pauseForWrite(id);
          try {
            // Claim the client ID even when its enqueue has not arrived yet, just as on Desktop.
            const cancellation = saveCancelledInputDelivery(id, clientId);
            removeInput();
            const cancelled = await cancellation;
            await flushed(id);
            caller?.assertInputDeliveryAccess?.();
            return { ...api.projection(id), inputDeliveryCancelled: cancelled };
          } finally {
            // A rejected tombstone write or flush must hand the holder back too, or the
            // session's dispatch stays paused after the owner resume clears its own flag.
            releaseWritePause(id, pausedForCancellation, { resume: !stateFor(id).persistenceError });
          }
        }, { restoreQueue: false });
      },
      async updateText(id, clientId, text, opts) {
        if (typeof text !== 'string') throwIpcError('INVALID_PARAMS', 'newText required');
        const remote = isDeviceLinkInvoke();
        const source = readDeviceLinkInvokeSourceDevice();
        const mobile = isMobileControllerInvoke();
        // Host advertises no reference snapshots. Keep remote links as literal text.
        return mutate(id, () => coordinator.updateText(id, clientId, text, undefined, undefined, remote,
          remote ? updated => {
            const edited = stampTrustedDesktopQueuedOrigin(stampMobileClientOrigin(updated, mobile), true, true);
            return stampTrustedDeviceLinkQueuedOrigin(edited, true, source);
          } : undefined), parseControlBoundary(id, opts));
      },
      updateContent(id, clientId, item) {
        return command(id, async (state, admission) => {
          refuseWhileHeld();
          const old = coordinator.getProjection(id).pendingQueue.find(row => row.clientId === clientId);
          if (!old) return api.projection(id);
          const composed = composeInput({ ...old, ...item, clientId,
            persistedContent: item.persistedContent ?? item.text ?? old.persistedContent }, await deps.readSession(id));
          const prepared = await prepareAttachments(id, composed, admission);
          let accepted = false;
          const pausedBeforeWrite = pauseForWrite(id);
          try {
            const result = coordinator.updateContentWithResult(id, clientId, prepared.item);
            accepted = result.updated;
            if (accepted) {
              const refs = attachments?.collectRefs(prepared.item) ?? new Set();
              const survivor = attachmentOwnership.retainReferencedOwners(id, clientId, prepared.ownerId, ref => refs.has(ref));
              if (survivor) attachmentOwnership.activateCurrentOwner(id, clientId, survivor);
              else attachmentOwnership.restoreCurrentOwner(id, clientId, null);
              afterSnapshot(id, () => attachmentOwnership.discardSuperseded(id, clientId));
            }
            await flushed(id);
            await attachmentOwnership.markDurable(id, clientId);
            return api.projection(id);
          } finally {
            if (pausedBeforeWrite !== undefined)
              releaseWritePause(id, pausedBeforeWrite, { resume: !stateFor(id).persistenceError });
            if (!accepted && prepared.ownerId) await attachmentOwnership.discardSpecific(id, clientId, prepared.ownerId);
          }
        });
      },
      move: (id, clientId, index) => mutate(id, () => coordinator.move(id, clientId, index)),
      // 停点: clientId 有值 = 从该条开始暂停, null = 继续。与 desktop 的
      // sessionControlService 走同一个 coordinator 实现。options 里的清空边界
      // 必须在改队列前核对,否则 /clear 之前发出的旧请求会作用到新队列上。
      // options.assertAuthorized 与 stop 的 assertAuthority 同口径:入口断言一次,
      // 真正落停点前再断言一次 —— 插件权限可能在排队等待期间被撤销。
      async setHold(id, clientId, options) {
        const expected = readExpectedClearBoundary(options);
        const assertAuthorized = options?.assertAuthorized;
        await assertAuthorized?.();
        return mutate(id, async () => {
          await assertAuthorized?.();
          assertExpectedClearBoundary(id, expected);
          return clientId === null ? coordinator.releaseHold(id) : coordinator.hold(id, clientId);
        });
      },
      setExpanded: (id, expanded) => command(id, () => coordinator.setExpanded(id, expanded)),
      setInteractionLock: (id, lock, locked) => command(id, () => {
        if (lock === WORKTREE_PROVISIONING_LOCK_ID) {
          throwIpcError('PRECONDITION_FAILED', 'Worktree provisioning lock is managed by the host');
        }
        return setInteractionLock(id, lock, locked);
      }),
      setWorktreeProvisioningLock: (id, locked) => {
        setInteractionLock(
          id,
          WORKTREE_PROVISIONING_LOCK_ID,
          locked,
          locked ? { preserveOnStop: true } : undefined,
        );
      },
      updateQueuedWorkingDir: (id, workingDir) => coordinator.updateQueuedWorkingDir(id, workingDir),
      setEditLock(id, clientId, locked, opts) {
        const boundary = parseControlBoundary(id, opts);
        return command(id, () => {
          refuseWhileHeld();
          assertControlBoundary(id, boundary);
          return coordinator.setEditLock(id, clientId, locked);
        });
      },
      // This endpoint clears pending inputs, not persisted history. Only the
      // history service may advance the durable conversation clear boundary.
      clearSession: id => stop(id, { keepQueue: false }),
      /** The running turn's accepted input, as the desktop's Auto-review context reads it. */
      acceptedInputProvenance: id => coordinator.getAcceptedInputProvenance(id),
      readAutoReviewHistory: id => executor.readAutoReviewHistory(id),
      activeInputClientIds: id => coordinator.getActiveInputClientIds(id),
      isActiveInputAccountScoped: id => coordinator.isActiveInputAccountScoped(id),
      async inputDelivery(id, deliveryClientIds, supportsUnsentInputs) {
        const row = await deps.readSession(id, { allowInactive: true });
        assertCurrent();
        if (supportsUnsentInputs) await flushed(id);
        if (!supportsInputDelivery(row)) return undefined;
        if (!deliveryClientIds) return { inputDeliveryVersion: 1 };
        await coordinator.ensureQueueRestored(id);
        await flushed(id);
        assertCurrent();
        const deliveryReceipts = await readInputDeliveryReceipts(id, deliveryClientIds, { readOnly: true, supportsUnsentInputs });
        assertCurrent();
        return { inputDeliveryVersion: 1, deliveryReceipts,
          dispatchedInput: coordinator.getDispatchedInput(id, deliveryClientIds) };
      },
      whenTurnErrorPersisted: (id, persistId) => executor.whenTurnErrorPersisted?.(id, persistId) ?? Promise.resolve(),
      getHistoryToolName: (id, toolUseId) => executor.getHistoryToolName?.(id, toolUseId) ?? '',
      hasPendingQueuedWork: id => coordinator.hasPendingQueuedWork(id),
      async disposeSession(id, options) {
        assertCurrent();
        const state = stateFor(id);
        state.closed = true;
        if (options?.deleted) {
          // The delete transaction already purged the durable queue. As on
          // Desktop, close the runtime itself, without recording an explicit Stop.
          state.deleted = true;
          state.admission += 1;
          state.snapshot = [];
          state.orcaReportsStopped = false;
          state.persistenceError = null;
          coordinator.clearSession(id);
          coordinator.onSessionClosed(id);
          const close = executor.close(id, undefined, { deleted: true }).then(() => attachments?.closeSession(id));
          await Promise.all([close, state.commands.catch(() => {}), flushed(id)]);
          return;
        }
        await stop(id);
        coordinator.clearSession(id);
        coordinator.onSessionClosed(id);
        await executor.close(id);
        await attachments?.closeSession(id);
        await flushed(id);
      },
      /** Starts releasing idle runtimes once this owner's agent runtime is ready (main.ts). */
      startIdleRelease: () => { if (!closing) idleRelease?.start(); },
      /** Hold every task this runtime knows (the profile hold started; later tasks are held as they are read). */
      holdKnownTasks() {
        routeStartup.abort(holdError(profileHold.reason));
        coordinator.disposeRemoteStartupRecoveries();
        for (const id of states.keys()) holdTaskForProfile(coordinator, id);
        deps.holdTurnSettlements?.(states.keys());
      },
      /**
       * Whether a turn of this runtime is still running, a context recovery included (its replay is
       * part of the turn that overflowed): the hold is not released before they end.
       */
      hasRunningTurns: () => [...states.keys()].some(id => executor.isRunning(id) || executor.isRecovering(id)),
      listRunningTurnSessionIds: () => [...states.keys()].filter(id => executor.isRunning(id) || executor.isRecovering(id)),
      /** One scan of every idle-release watcher, for tests. */
      scanIdleRelease: async () => { await idleRelease?.scanNow(); },
      /**
       * The owner boundary began (agent/owner-boundary.ts): the runtime is stopping before dispose()
       * runs. No new input is accepted, and a turn that ends from now on is an interruption (the
       * executor writes no turn end for it). Cancel only prospective route starts here.
       */
      beginStop() {
        closing = true;
        turnNotificationRegistry.clearAll();
        coordinator.disposeRemoteStartupRecoveries();
        routeStartup.abort(createIpcError('PRECONDITION_FAILED', 'Host account changed; runtime selection was not changed'));
      },
      settleAndWake, retryTurnSettlement,
      canSettleTurnControls: () => !ownerStopping && !closing && profileHold === null,
      restoreOrcaReportQueue: id => command(id, () => {}),
      ensureQueueRestored: id => command(id, () => {}),
      resumeRestoredQueueForStartup: id => !ownerStopping && !closing && profileHold === null && coordinator.resumeRestoredQueueForStartup(id),
      async dispose(canRetryPersistence) {
        // Report the initial drain failure before retrying history on a later clear scan.
        const retry = closing ? canRetryPersistence : undefined;
        closing = true;
        turnNotificationRegistry.clearAll();
        coordinator.disposeRemoteStartupRecoveries();
        // No runtime is released while this owner's runtime drains and stops.
        idleRelease?.stop();
        // Recoveries in flight end as failures and write their error rows first (bounded),
        // before their tasks are stopped; a stop would read as the user's and drop the error.
        await executor.drainRecoveriesForShutdown();
        const settled = await Promise.allSettled([...states].map(async ([id, state]) => {
          if (state.deleted) {
            await executor.close(id, undefined, { deleted: true });
            await attachments?.closeSession(id);
            return;
          }
          // A failed snapshot was already reported. Wait for it, but do not replay the
          // old queue over the desktop's durable snapshot when rebuilding after a hold.
          if (retry) state.writing = state.writing.catch(() => {});
          try { await stop(id, undefined, 'service-shutdown'); }
          finally {
            coordinator.onSessionClosed(id);
            // close() can fail while draining writes, before Maker closes the
            // runtime. Keep its temporary inputs until a confirmed close or
            // the next process's orphan sweep; a finally cleanup could delete
            // files still held by that runtime.
            try { await executor.close(id, retry); await attachments?.closeSession(id); }
            finally {
              await flushed(id);
              assertCurrent();
            }
          }
        }));
        const errors = settled.filter(result => result.status === 'rejected').map(result => result.reason);
        if (errors.length) throw new AggregateError(errors, 'Failed to drain task persistence');
      },
      flushQueueSnapshots: id => flushed(id).catch(() => undefined),
      setCurrentTurnNotification(sessionId, mode) {
        const scheduler = deps.getScheduler?.();
        const inflightRunId = scheduler?.resolveInflightRunForSession?.(sessionId);
        let liveRunning = false;
        try {
          liveRunning = deps.getMaker?.()?.getSession(sessionId)?.isTurnRunning?.() === true;
        } catch {
          liveRunning = false;
        }
        const hasActiveTurn =
          Boolean(inflightRunId) ||
          executor.isRunning(sessionId) ||
          liveRunning ||
          Boolean(coordinator.getActiveInputClientId(sessionId));
        if (!hasActiveTurn) {
          return {
            ok: false,
            errorCode: 'NOT_FOUND',
            message: 'No active turn is running in the current session.',
          };
        }
        if (scheduler && inflightRunId) {
          if (mode === 'silent') scheduler.silenceRun(inflightRunId);
          else scheduler.notifyRun(inflightRunId, { overrideProjectMute: true });
        }
        turnNotificationRegistry.setMode(sessionId, mode);
        return { ok: true, sessionId, mode };
      },
      wakePresetSilentTurnForInteraction(sessionId) {
        if (turnNotificationRegistry.noteUserInteraction(sessionId)) {
          void deps.touchUserSend?.(sessionId)?.catch(() => undefined);
        }
      },
    };
    api.sendAppMessage = createAppMessageSender({
      queueOnly: true, owner: deps.getOwner,
      readClearBoundary: deps.loadClearBoundary,
      restoreQueue: id => command(id, () => {}),
      clearBoundary: id => coordinator.getClearBoundaryMs(id),
      getSessionMeta: deps.readSession, createClientId: randomUUID,
      buildQueueItem: async ({ message, meta, targetSessionId, ...item }) => ({ ...item, text: message,
        createOpts: storedSessionOptions(meta), model: meta.model, workingDir: meta.workingDir }),
      enqueue: (id, item) => api.enqueue(id, item),
    });
    return api;
  }
  const api = Object.fromEntries(Object.keys(runtime).map(name => [name, (...args) => runtime[name](...args)]));
  // The owner's runtime ends: a hold belonged to it (the next owner's start scans the profile again).
  api.beginStop = () => {
    ownerStopping = true;
    deps.retireGoals?.();
    runtime.beginStop();
  };
  api.dispose = async () => {
    api.beginStop();
    try {
      if (releasing) await releasing;
      await runtime.dispose();
    } finally {
      deps.disposeTurnSettlements?.();
      profileHold = null;
      runtime = createRuntime();
      ownerStopping = false;
    }
  };
  /**
   * Coexistence plan A: a desktop that opens this profile's database is running. New sends are
   * refused with `[PRECONDITION_FAILED] <message>`; nothing queued starts and no automatic
   * continuation runs (holdTaskForProfile). A running turn finishes, and a context recovery's replay
   * belongs to it. Repeating it only updates the message.
   */
  let profileHoldGeneration = 0;
  api.holdForDesktop = message => {
    const first = profileHold === null;
    profileHold = { reason: message };
    if (first) {
      profileHoldGeneration++;
      deps.retireGoals?.();
      runtime.holdKnownTasks();
    }
  };
  api.isHeldForDesktop = () => profileHold !== null;
  api.profileHoldReason = () => profileHold?.reason ?? null;
  api.profileHoldGeneration = () => profileHoldGeneration;
  /**
   * The desktop is gone: open again only once no turn runs (false: still held, ask again later). The
   * desktop may have answered or removed queued inputs meanwhile, so this runtime's queues are not
   * trusted: the runtime is rebuilt (dispose writes no queue whose items did not change) and every
   * task restores its queue from the database when next read, before the hold is lifted.
   */
  let releasing = null;
  async function release() {
    if (ownerStopping || runtime.hasRunningTurns()) return false;
    // Keep the old executor and its failed history writes until the next clean scan can drain them.
    const released = profileHold;
    drainingHold = released;
    const sameHold = () => !ownerStopping && profileHold === released;
    try {
      await runtime.dispose(sameHold);
    } catch (error) {
      if (sameHold()) released.reason = releaseFailure();
      throw error;
    } finally {
      drainingHold = null;
    }
    // A desktop that came back meanwhile replaced the hold: that one stays.
    if (sameHold()) profileHold = null;
    runtime = createRuntime();
    if (ownerStopping) runtime.beginStop();
    if (profileHold === null) {
      runtime.startIdleRelease();
      for (const id of deps.deferredTurnSettlements?.() ?? []) {
        try { await runtime.settleAndWake(id); }
        catch (error) { settlementLog.warn('task settlement failed after profile release', { id, error: errorText(error) }); }
      }
    }
    return profileHold === null;
  }
  api.releaseDesktopHold = () => {
    if (profileHold === null) return Promise.resolve(true);
    if (!releasing) releasing = release().finally(() => { releasing = null; });
    return releasing;
  };
  return api;
}
