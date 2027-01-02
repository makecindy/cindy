import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { invalidateShownCards } from '../../../desktop/src/main/git-context/shownCards.ts';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.ts';
import { applyMonotonicSessionClearBoundary, captureSessionClearCommit } from './session-clear-boundary.js';
import { resolveClearSessionBoundary, tryBeginSessionWrite } from '../../../desktop/src/main/maker-ipc/clearSessionBoundary.js';
import { QueueInteractionHolders } from './queue-interaction-holders.js';
import { compactInputOptions } from '../../../desktop/src/main/maker-ipc/sessionControlCore.js';
import { captureSessionControlLease } from './session-control-admission.js';
import { maintenanceRetryMessage } from '../maintenance-drain.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.ts';
import { sanitizeSourceName } from '@cindy/maker-shared/message-source';
import { assertSshInputFields, assertSshQueuedInput, currentSshEnqueue, runWithSshDispatch } from '../ssh/task-dispatch.ts';
import { isSessionSharedTaskActive } from '../../../desktop/src/main/device-link/sharedTaskDispatch.ts';
import { dispatchExclusiveTurn, ReviewInputPausedError } from './exclusive-turn-dispatch.js';
import { clearManualInterrupt, getManualInterrupt, markManualInterrupt, isKnownOrcaWorkerSession } from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.ts';
import { isOrcaPeerCollabEnabled } from '../../../desktop/src/main/maker-ipc/orcaPeerCollabMode.ts';
import { createDirectAbortReconcile, createHostSessionAbort } from './session-stop.ts';
import { holdError, markProfileHold, releaseFailure } from './profile-hold.ts';
import { createPluginTaskQueue, pluginTaskOutcome } from './pluginTaskQueueCore.ts';
import { withSessionRouteLock } from '../../../desktop/src/main/localDb/sessionRouteLock.ts';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { resolveRestoredAttachmentRefs } from '../../../desktop/src/main/maker-ipc/attachmentReplay.ts';
import { createSessionRewindStop } from '../../../desktop/src/main/maker-ipc/sessionRewindStop.ts';
import { markManualSchedulerContinuation } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '../../../desktop/src/shared/interruptedTurn.ts';
import { isAcpToolFreeTurnUnsupportedError } from '../../../desktop/src/shared/inputError.ts';
import { isUncertainIsolatedQueueItem, sanitizeSessionRefDevices } from '../../../desktop/src/shared/agentInputQueue.ts';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke, isMobileControllerInvoke, readDeviceLinkInvokeSourceDevice, runOutsideDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { stampSharedTaskInput } from '../../../desktop/src/main/maker-ipc/sharedTaskInput.ts';
import { assertSharedTaskInputCurrent, bindSharedTaskInput } from './sharedTaskInputCore.ts';
import { stampTelegramQuestionAnswer } from '../../../desktop/src/main/maker-ipc/telegramQuestionReply.ts';
import { stampTrustedDeviceLinkQueuedOrigin, stampTrustedDesktopQueuedOrigin } from '../../../desktop/src/main/maker-ipc/queuedInputOrigin.ts';
import { DEVICE_INPUT_ORIGIN, stampMobileClientOrigin } from '../../../desktop/src/main/maker-ipc/mobileClientPromptNote.ts';
import { nextHostProjectionVersion } from './turn-error-receipts.ts';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { notePrivateReviewerStop } from './private-review-run.ts';
import { createTurnExecutor } from './turn-executor.mjs';
import { compactHostAcpSession } from '../assembly/session-history-create.js';
import { tryCompactHostOversizedCompanion } from './companionCompactRecoveryCore.js';
import { createCompactOwnership } from './compactOwnershipCore.js';
import { dismissHostErrorMessage } from './history.ts';
import { prepareLocalQueueMove } from './queue-move.ts';
import { assertLocalQueueEditAdmitted, prepareLocalQueueEdit, queueEditBase } from './wave4/inputQueueEditAdmissionCore.ts';
import { stampLocalQueuedTextEdit } from './wave4/inputTextEditCore.ts';
import { assertTaskAcceptsInput } from '../../../desktop/src/main/task-migration/moveFence.ts';
import { assertHostProductTaskSupported, assertHostTaskExecutionSupported, isDeviceAgentTask } from './send-preflight.ts';
import { hostCoordinatorDeps } from './coordinator-deps.ts';
import { createHostAutoResume } from './auto-resume.ts';
import { createHostProductTurn } from './product-turn.ts';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostIdleRelease } from './idle-release.ts';
import { createAppMessageSender } from '../../../desktop/src/main/mcp-apps/messageSender.ts';
import { MCP_APP_MESSAGE_GUARD } from '../../../desktop/src/main/mcp-apps/message.ts';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { createSchedulerQueueBridge } from '../../../desktop/src/main/maker-ipc/schedulerQueueBridge.ts';
import { createQueuedAcceptedCallbacks } from '../../../desktop/src/main/maker-ipc/queuedAcceptedCallbacks.ts';
import { matchesPeerInboxClaim } from '../../../desktop/src/main/peer-inbox/peerInboxTurn.ts';
import { attemptHandoffSteer, AUTHORIZED_QUIET_SESSION_HANDOFF } from '../../../desktop/src/main/maker-ipc/sessionHandoffCore.ts';
import { bindTaskActionInput, preserveLocalTaskActionDeliveryGuard, taskActionInputEditGuard, TASK_ACTION_INPUT_GUARD } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.ts';
import { readTaskActionInput } from '../../../desktop/src/main/maker-ipc/taskActionInput.ts';
import { isSharedGuestTurnActive } from '../../../desktop/src/main/maker-host/sharedGuestTurnRegistry.ts';
import { QueuedAttachmentOwnershipRegistry } from '../../../desktop/src/main/maker-ipc/queuedAttachmentOwnership.ts';
import { directoryGrantsForRuntime } from '../../../desktop/src/main/maker-ipc/extraDirsValidator.ts';
import { createLogger } from '../../../desktop/src/main/logger.ts';
import { describeErrorChain } from '../../../desktop/src/main/utils/errorChain.ts';
import { isSessionErrorSuppressed } from '../../../desktop/src/main/maker-ipc/sessionErrorSuppression.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import { parseOrcaRemoteLead } from '../../../desktop/src/shared/orcaRemoteWorker.ts';
import { hasInputDeliveryCancellation, inheritSnapshotLoadedDbClient, isAbortedBeforeSnapshotCommit, readInputDeliveryReceipts, saveCancelledInputDelivery } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { botGroupRuntimeFailureCode, isReadOnlyEngineUnsupportedError } from '../../../desktop/src/main/maker-ipc/botGroupRuntimeFailure.ts';
import { readUnsentInputMutation } from '@cindy/device-link';
import { sanitizeSourceMessageClientId } from '@cindy/maker-shared/message-source';
import { readExpectedTailRecoveryId } from '@cindy/maker-shared/agent-input-projection';
import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import { requireQueueHoldReleaseClientId, requireQueueMoveAnchor } from '../../../desktop/src/main/maker-ipc/inputQueueEditCore.ts';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { normalizeAgentInputClearBoundaryMs, updateQueuedMessageContent } from '../../../desktop/src/shared/agentInputQueue.ts';
import { WORKTREE_PROVISIONING_LOCK_ID } from '../../../desktop/src/shared/worktreeProvisioning.ts';
import { isAnsweredAsyncQuestionClientId } from '@cindy/maker-shared/interaction';
import { createAsyncQuestionInputDispatcher } from '../../../desktop/src/main/maker-ipc/asyncQuestionInput.ts';
import { questionAnswerOwner } from '../../../desktop/src/main/maker-ipc/telegramQuestionReply.ts';
import { queuedInputBelongsTo, stopOwnedSessionInput } from '../../../desktop/src/main/maker-ipc/sessionExecutionOwnership.ts';
import { toGroupTaskFile } from '../../../desktop/src/main/maker-ipc/groupTaskFiles.ts';
import { createTurnNotificationRegistry, setTurnSilenceProbe } from '../../../desktop/src/main/maker-ipc/turnNotificationState.ts';
import { isProjectKeyMutedSync } from '../../../desktop/src/main/projectNotificationMuteStore.ts';

const settlementLog = createLogger('host-turn-settlement');
const attachmentLog = createLogger('host-attachments');
const log = createLogger('host-auto-resume');
const profileHoldLog = createLogger('host-profile-hold');

export function storedSessionOptions(stored) {
  return { agentKind: makerKind(stored.agentKind), model: stored.model || '',
    workingDir: stored.workingDir || '', effort: stored.effort || undefined,
    permissionMode: stored.permissionMode || undefined, providerId: stored.providerId ?? undefined,
    fastMode: stored.fastMode ?? undefined, planMode: stored.planModeEnabled ?? undefined,
    resumeSessionId: stored.sdkSessionId || undefined,
    ...(isDeviceAgentTask(stored) ? { agentDeviceId: stored.agentDeviceId } : {}) };
}

const makerKind = kind => kind === 'cc' ? 'claude-code' : kind;

export const PROFILE_HOLD_LOCK = 'profile-coexistence';

export function holdTaskForProfile(coordinator, id) {
  coordinator.setInteractionLock(id, PROFILE_HOLD_LOCK, true, { preserveOnStop: true });
  coordinator.setExecutionPaused(id, true);
}
const errorText = error => error instanceof Error ? error.message : String(error);
const NEEDS_ARCHIVE_RESTORE_LOCK = Symbol('needs archive restore lock');

function requireTailRecoveryGuard(opts) {
  const id = readExpectedTailRecoveryId(opts);
  if (id === null) throwIpcError('INVALID_PARAMS', 'expectedTailRecoveryId is invalid');
  return id;
}

function canSteerStoredRow(row) {
  if (row.origin?.kind === 'scheduler' || row.silent || row.feishuCardReply || row.feishuGuestScope || row.peerInbox || row.channelGuestInput) return false;
  if (row.origin?.kind !== 'orca' && row.sourcePlugin?.pluginId) return false;
  return !row.text.startsWith(UI_ACTION_TRIGGER_PREFIX) && !isHiddenPendingQueueClientId(row.clientId);
}

function supportsInputDelivery(stored) {
  if (!stored) return false;
  if (stored.source === 'bot' || stored.botId) return stored.companionEligible === true;
  return !!parseOrcaRemoteLead(stored.orcaRemoteLead);
}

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

function assertInputClientId(item) {
  if (!item || typeof item.clientId !== 'string' || !item.clientId.trim()) throwIpcError('INVALID_PARAMS', 'clientId is required');
}

function composeInput(item, stored, handoff, remoteAssignment, rendererInput = false) {
  assertInputClientId(item);
  const text = typeof item.text === 'string' ? item.text : item.content;
  const taskInput = handoff?.assertTaskPending && handoff.sourcePlugin && item.clientId.startsWith('plugin-task:');
  const hasAttachments = Array.isArray(item.files) && item.files.some(
    file => file && typeof file === 'object' && (
      (typeof file.url === 'string' && file.url.trim().length > 0)
      || (typeof file.path === 'string' && file.path.trim().length > 0 && !file.path.startsWith('clipboard://'))
      || (typeof file.base64 === 'string' && file.base64.length > 0)
    ),
  );
  if (typeof text !== 'string' || (!text.trim() && !hasAttachments)) {
    throwIpcError('INVALID_PARAMS', 'message text is required');
  }
  const agentKind = makerKind(stored.agentKind);
  if (!['claude-code', 'codex', 'pi', 'acp'].includes(agentKind)) throw new Error('invalid agent kind');
  const model = stored.model || '';
  const workingDir = stored.workingDir || '';
  const effort = stored.effort || '';
  const permissionMode = stored.permissionMode || '';
  const content = typeof item.persistedContent === 'string' ? item.persistedContent : text;
  const displayContent = typeof item.chatMessage?.content === 'string' ? item.chatMessage.content : text;
  const fromApp = typeof item[MCP_APP_MESSAGE_GUARD] === 'function';
  const allowPlanModeOverride =
    agentKind !== 'acp' &&
    !handoff &&
    !remoteAssignment &&
    !fromApp &&
    !item.inheritTargetPlanMode &&
    !item.sharedTask &&
    !item.channelGuestInput &&
    !getDeviceLinkInvokeContext()?.sharedTask;
  const explicitPlanMode =
    allowPlanModeOverride && typeof item.createOpts?.planMode === 'boolean'
      ? item.createOpts.planMode
      : undefined;
  const preservePlanMode =
    allowPlanModeOverride && item.createOpts?.preservePlanMode === true ? true : undefined;
  const result = { clientId: item.clientId, text, persistedContent: content,
    model, workingDir, effort, permissionMode,
    chatMessage: { ...item.chatMessage, clientId: item.clientId, role: 'user', content: displayContent },
    createOpts: { agentKind, model, workingDir, effort: effort || undefined,
      permissionMode: permissionMode || undefined, providerId: stored.providerId ?? undefined,
      fastMode: stored.fastMode ?? undefined,
      planMode: explicitPlanMode ?? stored.planModeEnabled ?? undefined,
      ...(preservePlanMode ? { preservePlanMode: true } : {}) } };
  for (const key of ['files', 'mentions', 'sessionRefs', 'agentReferences']) {
    if (item[key] !== undefined) {
      if (!Array.isArray(item[key])) throwIpcError('INVALID_PARAMS', `invalid ${key}`);
      result[key] = item[key];
    }
  }
  const sessionRefDevices = sanitizeSessionRefDevices(item.sessionRefDevices);
  if (sessionRefDevices) result.sessionRefDevices = sessionRefDevices;
  if (handoff) {
    if (taskInput && item.contextFiles) result.contextFiles = item.contextFiles;
    result.autoReviewUserText = handoff.autoReviewUserText;
    if (handoff.feishuCardReply) result.feishuCardReply = handoff.feishuCardReply;
    if (handoff.feishuGuestScope) result.feishuGuestScope = handoff.feishuGuestScope;
    if (handoff.peerInbox) result.peerInbox = handoff.peerInbox;
    if (handoff.channelGuestInput) result.channelGuestInput = true;
    result.origin = handoff.origin;
    result.sourcePlugin = handoff.sourcePlugin;
    if (handoff.silent === true) result.silent = true;
    if (handoff.expiresAtMs !== undefined) result.expiresAtMs = handoff.expiresAtMs;
    if (handoff.quietArchiveOnSilentComplete) {
      result.quietArchiveOnSilentComplete = handoff.quietArchiveOnSilentComplete;
    }
    result.createOpts = {
      ...storedSessionOptions(stored),
      planMode: handoff.inheritTargetPlanMode === true && Boolean(stored.planModeEnabled),
    };
    return result;
  }
  if (fromApp) {
    result[MCP_APP_MESSAGE_GUARD] = item[MCP_APP_MESSAGE_GUARD];
    result.sourcePlugin = item.sourcePlugin;
    result.autoReviewUserText = { kind: 'delegated-continuation' };
  }
  if (item.inheritTargetPlanMode === true) {
    result.createOpts.planMode = Boolean(stored.planModeEnabled);
  }
  const sharedBase = item.sharedTask
    ? stampSharedTaskInput(result, item.sharedTask, result.createOpts, {
        allowAnsweredQuestionReply: item.allowAnsweredQuestionReply === true,
      })
    : result;
  const remote = isDeviceLinkInvoke();
  if (remote && isMobileControllerInvoke()) sharedBase.fromMobileClient = true;
  const stamped = stampTrustedDeviceLinkQueuedOrigin(
    fromApp ? sharedBase : stampTrustedDesktopQueuedOrigin(sharedBase, remote, { rendererInput, allowPiCommand: false }),
    remote, readDeviceLinkInvokeSourceDevice(),
  );
  if (fromApp) stamped.sourcePlugin = result.sourcePlugin;
  if (item.channelGuestInput) stamped.channelGuestInput = true;
  if (item.channelQuestionOrigin) stampTelegramQuestionAnswer(stamped, item.channelQuestionOrigin);
  if (remoteAssignment) {
    stamped.origin = remoteAssignment.origin;
    stamped.autoReviewUserText = { kind: 'delegated-continuation' };
    stamped.createOpts = { ...stamped.createOpts, planMode: false };
  }
  return stamped;
}

export function createInputQueue(deps) {
  let persistRevision = 0;
  let pendingPersists = 0;
  let profileHold = null;
  let drainingHold = null;
  let ownerStopping = false;
  let cancelStartupWait;
  let pluginTaskLifecycle = null;
  let runtime = createRuntime();

  function createRuntime() {
    const writerAdmission = deps.sessionControlAdmission;
    const captureQueueWriter = (request = undefined) => {
      if (!request) return writerAdmission && captureSessionControlLease(writerAdmission);
      const lease = captureSessionControlLease(writerAdmission);
      const check = () => { lease(); request.assertWritable(); };
      check();
      return check;
    };
    const compactWriters = new WeakMap();
    let editing;
    function applyEdit(id, assertAdmitted, assertWriteBoundary, action) {
      const check = () => assertLocalQueueEditAdmitted(id, () => assertWriteBoundary('commit'));
      const previous = editing;
      editing = { id, check };
      try { assertAdmitted(); return action(); } finally { editing = previous; }
    }
    const routeStartup = new AbortController();
    if (profileHold) routeStartup.abort(holdError(profileHold.reason));
    const states = new Map();
    const quietHandoffInputs = new WeakMap();
    const companionResourceRefreshes = new Map();
    const schedulePreparations = new Map();
    const scheduleDiscardWatchers = new Map();
    const scheduleAdmissions = new Map();
    const acceptedCallbacks = createQueuedAcceptedCallbacks();
    const groupRuns = new Map();
    const groupDispatch = new AsyncLocalStorage();
    const projectionRestore = new AsyncLocalStorage();
    const getGroupRun = (id, clientId) => groupRuns.get(id)?.get(clientId);
    const forgetGroupInput = (id, clientId) => {
      const runs = groupRuns.get(id);
      if (runs?.delete(clientId) && runs.size === 0) groupRuns.delete(id);
    };
    const groupInput = (id, clientId) => {
      if (!clientId) return undefined;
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
    const maintenanceWork = new Map();
    function trackWork(id) {
      maintenanceWork.set(id, (maintenanceWork.get(id) ?? 0) + 1);
      return () => {
        const remaining = maintenanceWork.get(id) - 1;
        if (remaining) maintenanceWork.set(id, remaining);
        else maintenanceWork.delete(id);
      };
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
    function afterSnapshot(id, action) {
      queueMicrotask(() => { void flushed(id).then(action).catch(error => {
        attachmentLog.warn('attachment settlement deferred', { sessionId: id, error: errorText(error) });
      }); });
    }
    async function prepareAttachments(id, item, admission, sshEdit, assertWrite = undefined, keepRemoteRefs = undefined) {
      const check = () => {
        assertWrite?.();
        assertCurrent();
        refuseWhileHeld();
        getDeviceLinkInvokeContext()?.assertInputDeliveryAccess?.();
        if (closing || stateFor(id).closed || stateFor(id).admission !== admission) {
          throw new Error('input cancelled before acceptance');
        }
      };
      check();
      assertSshQueuedInput(sshEdit ? updateQueuedMessageContent(sshEdit.old, item) : item, sshEdit?.remoteHostId);
      const signal = attachmentSignal(id);
      const materialized = attachments ? await attachments.materialize(id, item, check, signal, keepRemoteRefs) : { item };
      try { check(); }
      catch (error) { await materialized.cleanupBeforeAcceptance?.(); throw error; }
      let remoteCleanupAllowed = false;
      let remoteCleanupDeferred = false;
      let remoteCleanupDispatched = false;
      const runRemoteCleanup = () => {
        if (remoteCleanupDispatched) return;
        remoteCleanupDispatched = true;
        materialized.cleanupAfterAcceptance?.();
      };
      const cleanupAfterDurable = materialized.cleanupAfterAcceptance
        ? () => {
            if (!remoteCleanupAllowed) {
              remoteCleanupDeferred = true;
              return;
            }
            runRemoteCleanup();
          }
        : undefined;
      const ownerId = attachmentOwnership.register(id, item.clientId, materialized.cleanupLocalMaterialization, {
        parts: materialized.materializedParts, cleanupAfterDurable,
      });
      const ownedRefs = new Set((materialized.materializedParts ?? []).flatMap(part => part.refs));
      return {
        item: materialized.item,
        ownerId,
        ownedRefs,
        allowRemoteCleanup: () => {
          remoteCleanupAllowed = true;
          if (remoteCleanupDeferred) {
            remoteCleanupDeferred = false;
            runRemoteCleanup();
          }
        },
      };
    }
    function registerPendingRemoteCleanup(state, clientId, allow) {
      if (!allow) return;
      let set = state.pendingRemoteCleanups.get(clientId);
      if (!set) {
        set = new Set();
        state.pendingRemoteCleanups.set(clientId, set);
      }
      set.add(allow);
    }
    function flushPendingRemoteCleanups(state, clientId) {
      const set = state.pendingRemoteCleanups.get(clientId);
      if (!set) return;
      state.pendingRemoteCleanups.delete(clientId);
      for (const allow of set) allow();
    }
    async function confirmAttachmentsDurable(id, state, clientId, prepared) {
      if (!state.persistenceError) {
        prepared.allowRemoteCleanup?.();
        flushPendingRemoteCleanups(state, clientId);
        await attachmentOwnership.markDurable(id, clientId, prepared.ownerId ?? undefined);
      } else {
        registerPendingRemoteCleanup(state, clientId, prepared.allowRemoteCleanup);
      }
    }
    async function reconcilePendingEditSettlements(id, state, edits) {
      for (const edit of edits) {
        const committed = state.snapshot.find(row => row?.clientId === edit.clientId);
        const committedRefs = committed ? (attachments?.collectRefs(committed) ?? new Set()) : new Set();
        const hasOwnedRefs = edit.ownedRefs && edit.ownedRefs.size > 0;
        const retainedByDb = hasOwnedRefs
          ? [...edit.ownedRefs].some(ref => committedRefs.has(ref))
          : Boolean(committed && (!edit.ownerId || [...(attachments?.collectRefs(edit.item) ?? new Set())].some(ref => committedRefs.has(ref))));
        if (retainedByDb) {
          const survivor = attachmentOwnership.retainReferencedOwners(id, edit.clientId, edit.ownerId, ref => committedRefs.has(ref));
          if (survivor) attachmentOwnership.activateCurrentOwner(id, edit.clientId, survivor);
          else attachmentOwnership.restoreCurrentOwner(id, edit.clientId, null);
          edit.allowRemoteCleanup?.();
          if (survivor || edit.ownerId) {
            await attachmentOwnership.markDurable(id, edit.clientId, survivor ?? edit.ownerId);
          }
          await attachmentOwnership.discardSuperseded(id, edit.clientId);
        } else if (edit.ownerId) {
          await attachmentOwnership.discardSpecific(id, edit.clientId, edit.ownerId);
        }
      }
    }
    async function settleAndWake(id, terminal = false) {
      if (closing) return;
      assertCurrent();
      const exclusiveTurn = executor.pendingExclusiveSettlement(id);
      let settled = false;
      const finished = trackWork(id);
      try {
        settled = (await deps.onSessionSettled?.(id)) !== false;
        if (settled && !closing && !profileHold && isCurrent()) {
          if (exclusiveTurn) executor.confirmExclusiveSettlement(id, exclusiveTurn);
          else if (terminal) deps.goalInputIdle?.(id);
        }
      } finally {
        finished();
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
    let branchExecutor;
    function refuseWhileHeld() {
      if (profileHold) throw holdError(profileHold.reason);
    }
    function assertLearnRevisionAvailable(id) {
      if (deps.isLearnRevisionIsolated?.(id)) {
        throwIpcError('PRECONDITION_FAILED', 'Previous Learn work has not drained; retry shortly');
      }
    }
    const assertLearnRevisionSendAvailable = deps.assertLearnRevisionSendAvailable ?? assertLearnRevisionAvailable;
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

    async function steerWasReceived(id, clientId) {
      if (coordinator.hasKnownClientId(id, clientId)) return true;
      try {
        return (await deps.getPersistedClientIds?.(id, [clientId]))?.has(clientId) === true;
      } catch (error) {
        log.warn('steer delivery record lookup failed', { sessionId: id, clientId, error: describeErrorChain(error) });
        throwIpcError('INTERNAL', 'REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE: input dedupe state unavailable');
      }
    }

    function unpause(id) {
      if (profileHold) return;
      coordinator.setExecutionPaused(id, false);
      deps.interactions?.resume?.(id);
    }
    function pauseForWrite(id) {
      coordinator.setInputWritePause(id, true);
      return true;
    }
    function releaseWritePause(id, guard, { resume = true } = {}) {
      if (!guard) return;
      coordinator.setInputWritePause(id, false);
      if (!resume || profileHold || coordinator.isExecutionPaused(id)) return;
      deps.interactions?.resume?.(id);
    }
    function stateFor(id) {
      if (!states.has(id)) states.set(id, { commands: Promise.resolve(), writing: Promise.resolve(),
        admission: 0, admissionAbort: new AbortController(), removalHolds: 0, closed: false, deleted: false, snapshot: [], persistenceError: null,
        pendingRemoteCleanups: new Map(), pendingEditSettlements: [], quietArchiveUserActionSequence: 0 });
      return states.get(id);
    }
    function cancelPendingAdmission(state) {
      state.admission += 1;
      state.admissionAbort.abort(new Error('input cancelled before acceptance'));
      state.admissionAbort = new AbortController();
    }
    function attachmentSignal(id) {
      return AbortSignal.any([routeStartup.signal, stateFor(id).admissionAbort.signal, coordinator.getInputAbortSignal(id)]);
    }
    function noteQuietArchiveUserAction(id) {
      const state = states.get(id);
      if (state) state.quietArchiveUserActionSequence += 1;
      turnNotificationRegistry.cancelDeferredQuietArchive(id);
    }
    function takeQuietHandoff(id, item) {
      const guard = item[TASK_ACTION_INPUT_GUARD];
      const proof = quietHandoffInputs.get(guard);
      if (!proof || proof.sessionId !== id || proof.clientId !== item.clientId) return undefined;
      quietHandoffInputs.delete(guard);
      return proof.userActionsUnchanged;
    }
    function assertTaskNotBeingRemoved(id) {
      if (states.get(id)?.removalHolds) throwIpcError('PRECONDITION_FAILED', 'Session is not active');
    }
    function project(projection) {
      const value = { ...projection, hostProjectionVersion: nextHostProjectionVersion() };
      const error = states.get(value.sessionId)?.persistenceError;
      if (!error) {
        if (!value.error) return value;
        const errorPersistId = executor.readErrorBinding(value.sessionId, value.errorInstanceId) ?? null;
        const pendingCoordinatorReceipt = !errorPersistId && executor.isCoordinatorErrorReceipt(value.sessionId, value.errorInstanceId);
        return { ...value, errorPersistId, ...(pendingCoordinatorReceipt ? { errorInstanceId: undefined } : {}) };
      }
      const releaseError = profileHold && !ownerStopping &&
        (profileHold === drainingHold || typeof profileHold.reason !== 'string');
      const message = releaseError ? releaseFailure().message : error;
      const { tailRecovery: _tailRecovery, ...rest } = value;
      return { ...rest, error: message, errorInstanceId: undefined, errorPersistId: null, queuePaused: true };
    }
    function notifyPeerBoardQueueChanged(sessionId) {
      try {
        const peerHub = deps.getOrca?.()?.peerCollabHub;
        if (peerHub?.isEnabled()) {
          void peerHub.notifyQueueSessionChanged(sessionId).catch(() => undefined);
        }
      } catch {
      }
    }
    function publish(value, ownerStamp) {
      if (isCurrent()) {
        deps.hub?.publish({ type: 'input_projection', sessionId: value.sessionId, projection: project(value),
          ...(ownerStamp && { ownerStamp }) });
        notifyPeerBoardQueueChanged(value.sessionId);
      }
    }
    function persistenceFailed(id, error) {
      const state = stateFor(id);
      if (state.deleted) return;
      state.persistenceError = errorText(error);
      coordinator.setExecutionPaused(id, true);
      publish(coordinator.getProjection(id));
    }
    const commitGuards = new Map();
    function persist(id, snapshot, orcaReportsStopped = false, queuePausedByUser = false, verifyEditCommit = undefined) {
      const state = stateFor(id);
      if (state.deleted || (closing && profileHold && !ownerStopping)) {
        if (verifyEditCommit) throw new Error('Edited queue is closing');
        return state.writing;
      }
      const pendingGuard = commitGuards.get(id);
      const containsProvisional = Boolean(
        pendingGuard && snapshot.some(entry => entry.clientId === pendingGuard.clientId),
      );
      if (pendingGuard?.aborted
        && !containsProvisional
        && state.admission === pendingGuard.admission
        && pendingGuard.baselineSnapshot !== undefined
        && isDeepStrictEqual(snapshot, pendingGuard.baselineSnapshot)
        && Boolean(orcaReportsStopped) === pendingGuard.baselineOrcaReportsStopped
        && Boolean(queuePausedByUser) === pendingGuard.baselineQueuePausedByUser) {
        state.snapshot = pendingGuard.previousSnapshot;
        state.orcaReportsStopped = pendingGuard.previousOrcaReportsStopped;
        state.queuePausedByUser = pendingGuard.previousQueuePausedByUser;
        state.snapshotWriter = pendingGuard.previousSnapshotWriter;
        state.snapshotLease = pendingGuard.previousSnapshotLease;
        return state.writing;
      }
      const commitGuard = containsProvisional && !pendingGuard.committed ? pendingGuard : undefined;
      if (commitGuard && commitGuard.baselineSnapshot === undefined) {
        commitGuard.baselineSnapshot = snapshot.filter(entry => entry.clientId !== commitGuard.clientId);
        commitGuard.baselineOrcaReportsStopped = Boolean(orcaReportsStopped);
        commitGuard.baselineQueuePausedByUser = Boolean(queuePausedByUser);
      }
      const retryingWriter = state.snapshotWriter && (state.snapshot === snapshot || state.persistenceError || state.pendingSnapshotWrites);
      if (writerAdmission && !retryingWriter) {
        const lease = writerAdmission.current();
        state.snapshotWriter = captureSessionControlLease(writerAdmission, lease);
        state.snapshotLease = lease;
      }
      const snapshotWriter = state.snapshotWriter;
      const requestWriter = editing?.id === id ? editing.check : undefined;
      const checkWriter = requestWriter || state.pendingRequestWrites || state.invalidatedEdit ? () => {
        if (state.invalidatedEdit) throwIpcError('PRECONDITION_FAILED', 'Reload the committed queue before writing');
        if (requestWriter) {
          try { requestWriter(); snapshotWriter?.(); } catch (error) { state.invalidatedEdit = true; throw error; }
        } else snapshotWriter?.();
      } : snapshotWriter;
      const checkCommit = commitGuard ? () => {
        if (!commitGuard.committed) commitGuard.check();
        checkWriter?.();
      } : checkWriter;
      if (requestWriter) state.pendingRequestWrites = (state.pendingRequestWrites ?? 0) + 1;
      state.pendingSnapshotWrites = (state.pendingSnapshotWrites ?? 0) + 1;
      persistRevision++;
      pendingPersists++;
      state.snapshot = snapshot;
      state.orcaReportsStopped = orcaReportsStopped;
      state.queuePausedByUser = queuePausedByUser;
      let abortedBeforePersistCall = false;
      const write = () => {
        if (state.deleted) {
          if (verifyEditCommit) throw new Error('Edited queue was deleted');
          return;
        }
        assertCurrent();
        if (checkCommit) {
          try {
            checkCommit();
          } catch (error) {
            if (commitGuard) abortedBeforePersistCall = true;
            throw error;
          }
          return deps.persistQueueSnapshot?.(id, snapshot, orcaReportsStopped, queuePausedByUser, checkCommit);
        }
        return queuePausedByUser
          ? deps.persistQueueSnapshot?.(id, snapshot, orcaReportsStopped, true)
          : orcaReportsStopped
            ? deps.persistQueueSnapshot?.(id, snapshot, true)
            : deps.persistQueueSnapshot?.(id, snapshot);
      };
      const writing = state.writing.catch(() => {}).then(async () => {
        try { await write(); }
        catch (error) {
          if (!verifyEditCommit || !await verifyEditCommit()) throw error;
          await write();
        }
      });
      if (requestWriter) void writing.then(() => state.pendingRequestWrites--, () => state.pendingRequestWrites--);
      state.writing = writing;
      const finished = trackWork(id);
      void writing.then(() => {
        if (commitGuard) commitGuard.committed = true;
        state.pendingSnapshotWrites--;
        pendingPersists--;
        finished();
      }, error => {
        state.pendingSnapshotWrites--;
        pendingPersists--;
        finished();
        if (commitGuard && (abortedBeforePersistCall || isAbortedBeforeSnapshotCommit(error))) {
          commitGuard.aborted = true;
          if (state.writing === writing) {
            state.snapshot = commitGuard.previousSnapshot;
            state.orcaReportsStopped = commitGuard.previousOrcaReportsStopped;
            state.queuePausedByUser = commitGuard.previousQueuePausedByUser;
            state.snapshotWriter = commitGuard.previousSnapshotWriter;
            state.snapshotLease = commitGuard.previousSnapshotLease;
            state.writing = Promise.resolve();
          }
          return;
        }
        persistenceFailed(id, error);
      });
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
    const legacyControllerInput = item => item.fromDeviceLinkClient === true && !item.origin && !item.durableDelivery;
    const loadQueueSnapshot = deps.loadQueueSnapshot && (async id => {
      const check = projectionRestore.getStore();
      if (check) check();
      const snapshot = check ? await deps.loadQueueSnapshot(id, { repair: false }) : await deps.loadQueueSnapshot(id);
      if (check) check();
      const items = Array.isArray(snapshot) ? snapshot : snapshot.items;
      if (!items.some(legacyControllerInput)) return snapshot;
      const stored = await deps.readSession(id, { allowInactive: true });
      assertCurrent();
      if (check) check();
      if (!stored?.companionEligible) return snapshot;
      const upgraded = items.map(item => legacyControllerInput(item) ? { ...item, durableDelivery: true } : item);
      return Array.isArray(snapshot) ? upgraded : inheritSnapshotLoadedDbClient({ ...snapshot, items: upgraded }, snapshot);
    });
    function sealDiscardedInput(id, item) {
      if (stateFor(id).deleted || (closing && profileHold && !ownerStopping)) return Promise.resolve([]);
      assertCurrent();
      const clientIds = new Set([
        item.clientId,
        ...(item.orcaPeerDelivery?.teamMessageId ? [item.orcaPeerDelivery.teamMessageId] : []),
        ...(item.mergedDeliveryClientIds ?? []),
      ]);
      return Promise.all(
        [...clientIds].map(clientId =>
          saveCancelledInputDelivery(id, clientId).then(
            sealed => (sealed === true ? clientId : null),
            error => {
              persistenceFailed(id, error);
              return null;
            },
          ),
        ),
      ).then(ids => ids.filter(Boolean));
    }
    let rollover = null;
    const productTurn = createHostProductTurn({ getBoundSession: id => executor.boundSession(id),
      getOrcaTeam: () => deps.getOrca?.()?.team,
      isPeerCollabEnabled: () => deps.getOrca?.()?.peerCollabHub?.isEnabled() === true,
      touchActivity: deps.touchSessionActivity, log });
    const modelGroupInputs = new WeakMap();
    const sshInputs = new WeakMap();
    const workerInputs = new WeakSet();
    const groupRecovery = deps.groupRecovery?.bindRuntime({
      coordinator: () => coordinator,
      isOwnerCurrent: isCurrent,
      isWorker: item => workerInputs.has(item.createOpts),
      acceptsAccountsExhausted: item => modelGroupInputs.get(item.createOpts) === 'enabled',
    }) ?? null;
    const autoResume = createHostAutoResume({
      ...(groupRecovery ? { recovery: groupRecovery.recovery } : {}),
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
      rearmScheduledModelPreparation: (id, item) => scheduleBridge.rearmModelPreparation(id, item),
      onScheduledStartupRejected: (id, item, message) => scheduleBridge.rejectStartup(id, item, message),
      readModelGroupInputMode: deps.readModelGroupAutoSwitchMode ? (createOpts => modelGroupInputs.get(createOpts)) : undefined,
      isCurrent: () => !closing && (owner === undefined || isCurrent()),
      isProfileHeld: () => profileHold !== null,
      log,
    });
    const resumeOrigins = new Map();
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
      pendingQueue: id => coordinator.getQueueControlSnapshot(id).pendingQueue,
      isProjectKeyMuted: isProjectKeyMutedSync,
    });
    setTurnSilenceProbe(sessionId => turnNotificationRegistry.isSilenced(sessionId));
    const isAutoResumeHeld = id => coordinator.isAutoResumePending(id) || coordinator.isAutoResumeDeferred(id);
    const executor = createTurnExecutor({ ...deps, storedSessionOptions,
      turnNotificationRegistry,
      runtimeOwner: () => owner ?? null,
      getAutoResume: () => autoResume,
      productTurn,
      isAutoResumeHeld,
      activeInputClientIds: id => coordinator.getActiveInputClientIds(id),
      silentStopCoordinator: {
        hasPendingQueuedWork: id => coordinator.hasPendingQueuedWork(id),
        noteHostTurnContinuation: (id, generation) => coordinator.noteHostTurnContinuation(id, generation),
        noteHostTurnContinuationFailed: (id, generation) => coordinator.noteHostTurnContinuationFailed(id, generation),
      },
      isProfileHeld: () => profileHold !== null,
      isCoordinatorErrorCurrent: (id, instance) => !states.get(id)?.persistenceError &&
        coordinator.getProjection(id).errorInstanceId === instance,
      publishCoordinatorProjection: (id, ownerStamp) => {
        const active = deps.readOwnerStamp?.();
        if (active?.dataOwnerId && matchesHostIpcOwnerStamp(ownerStamp, active)) publish(coordinator.getProjection(id), ownerStamp);
      },
      resumeOriginOf: id => resumeOrigins.get(id),
      resumeAnswered: (id, origin) => { if (resumeOrigins.get(id) === origin) resumeOrigins.delete(id); },
      autoResumePendingOf: (id, origin) => {
        const pending = coordinator.getProjection(id).autoResumePending;
        if (!pending) { resumeOrigins.delete(id); return undefined; }
        resumeOrigins.set(id, origin);
        return pending;
      },
      holdSuppressedError: (id, data, orcaTerminal = null) => {
        autoResume.autoResumeBookkeeping.stashSuppressedError(id, data,
          coordinator.getAutoResumeAttemptToken(id), coordinator.getAutoResumeDeferredOwner(id));
        return orcaTerminal ? autoResume.autoResumeBookkeeping.stashOrcaSuppressedTerminal(id, orcaTerminal) : false;
      },
      assertCurrent, isCurrent,
      prepareUnhealthySession: async (id, _retry, freshInputClientId, userInitiatedRecovery, acpMediaRecovery) => {
        assertCurrent();
        const refresh = companionResourceRefreshes.get(id);
        if (refresh) {
          refuseWhileHeld();
          const refreshed = await executor.refreshRuntimeIfIdle(id);
          assertCurrent();
          if (refreshed && companionResourceRefreshes.get(id) === refresh) companionResourceRefreshes.delete(id);
        }
        const rebuilt = await rollover?.prepareUnhealthySession(id, freshInputClientId, userInitiatedRecovery, undefined, acpMediaRecovery);
        assertCurrent();
        return rebuilt;
      },
      getRecoveryRollover: deps.createContextRecoveryRollover ? () => rollover : deps.getRecoveryRollover,
      prepareUserMessage: attachments
        ? (id, message, replay) => attachments.prepareUserMessage(id, message, replay, attachmentSignal(id))
        : undefined,
      materializeDirectSendOssAttachments: attachments?.materializeDirectSend
        ? (id, message, sendOpts) => {
            const optsSignal = sendOpts && typeof sendOpts === 'object' ? sendOpts.signal : undefined;
            const expectedGen = sendOpts && typeof sendOpts === 'object' ? sendOpts.expectedInputGeneration : undefined;
            const baseSignal = attachmentSignal(id);
            const signal = optsSignal instanceof AbortSignal ? AbortSignal.any([baseSignal, optsSignal]) : baseSignal;
            return attachments.materializeDirectSend(id, message, sendOpts, () => {
              assertCurrent();
              refuseWhileHeld();
              getDeviceLinkInvokeContext()?.assertInputDeliveryAccess?.();
              if (optsSignal instanceof AbortSignal) optsSignal.throwIfAborted();
              if (expectedGen !== undefined && !coordinator.isGenerationCurrent(id, expectedGen)) {
                throw new Error('input cancelled before acceptance');
              }
              if (closing || stateFor(id).closed) {
                throw new Error('input cancelled before acceptance');
              }
            }, signal);
          }
        : undefined,
      isClearBoundaryCurrent: (id, boundary, generation) => coordinator.getClearBoundaryMs(id) === boundary
        && (generation === undefined || coordinator.isGenerationCurrent(id, generation)),
      isInputGenerationCurrent: (id, generation) => coordinator.isGenerationCurrent(id, generation),
      isExecutionPaused: id => coordinator.isExecutionPaused(id),
      isStoppingRuntime: () => closing,
      isOwnerStopping: () => ownerStopping,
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
      captureDeliveredTurn: (id, opts) => coordinator.getActiveTurnDeliveredInputs(id, opts),
      getActiveTurnDeliveredInputs: (id, opts) => coordinator.getActiveTurnDeliveredInputs(id, opts),
      capturePendingSilentHandoff: (id, meta) => coordinator.capturePendingSilentHandoff(id, meta),
      handTerminal: (id, type, error, signals, meta) => coordinator.onTurnEvent(id, type, error, signals, meta),
      staleTerminals: { isFencedStaleTerminal: (id, meta) => coordinator.isFencedStaleTerminal(id, meta) },
      onImReservationReleased: id => coordinator.wakeSession(id, 'im-reservation-released'),
      onContinuationBoundary: id => coordinator.wakeSession(id, 'turn-continuation-boundary'),
      onForegroundRunning: notifyPeerBoardQueueChanged,
      onSessionClosed: id => {
        if (!closing && !profileHold && isCurrent()) {
          coordinator.onExternalTurnSettled(id);
          notifyPeerBoardQueueChanged(id);
        }
      },
      isSessionErrorSuppressed: (id, event) => isSessionErrorSuppressed(coordinator, id, event),
      onPluginTerminal: (id, execution, event, error, outputId) =>
        pluginTaskLifecycle?.onSettled(id, execution, pluginTaskOutcome(event, error), outputId),
      onTerminal: (id, type, error, meta, direct, handedOver, terminal) => {
        if (terminal && resumeOrigins.get(id) !== terminal.activeInputClientId) finishGroupInput(terminal);
        if (direct || handedOver) coordinator.wakeSession(id, 'host-turn-settled');
        else coordinator.onTurnEvent(id, type, error, undefined, meta);
        retryTurnSettlement(id, true);
        notifyPeerBoardQueueChanged(id);
      },
    });
    const mayStartQueuedDispatch = id => !closing && !ownerStopping && !profileHold
      && !states.get(id)?.removalHolds && !deps.isLearnRevisionIsolated?.(id) && deps.mayStartCompanionDispatch?.(id) !== false;
    const assertQueuedDispatchAllowed = id => {
      assertCurrent();
      refuseWhileHeld();
      if (closing || ownerStopping) throwIpcError('PRECONDITION_FAILED', 'The service is stopping');
      if (!mayStartQueuedDispatch(id)) throw new Error('The service is not accepting new input');
    };
    const remoteStartupRecovery = deps.supportsDeviceAgent === true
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
            return Boolean(row && row.status !== 'archived' && (isDeviceAgentTask(row) || deps.groupDeviceMember?.(id, row) === true));
          },
          ...(deps.remoteStartupRecoveryDelayMs ? { delayMs: deps.remoteStartupRecoveryDelayMs } : {}),
          ...(deps.remoteStartupRecoverySetTimer ? { setTimer: deps.remoteStartupRecoverySetTimer } : {}),
          ...(deps.remoteStartupRecoveryClearTimer ? { clearTimer: deps.remoteStartupRecoveryClearTimer } : {}),
        }
      : undefined;
    const coordinatorDeps = hostCoordinatorDeps({
      stopQuestionInput: (id, clientId) => api.stopGroupInput(id, clientId),
      deps, executor: {
        ...executor,
        send(id, message, opts, sendOpts) {
          const check = compactWriters.get(sendOpts[MCP_APP_MESSAGE_GUARD]);
          if (!check) return executor.send(id, message, opts, sendOpts);
          check();
          return executor.send(id, message, opts, { ...sendOpts, assertOrcaAuthority: check });
        },
      }, coordinator: () => coordinator, scheduleBridge: () => scheduleBridge, assertCurrent,
      withSshDispatch(createOpts, send) {
        const authority = sshInputs.get(createOpts);
        sshInputs.delete(createOpts);
        return runWithSshDispatch(authority, send);
      },
      withGroupDispatch(id, clientId, autoResume, send) {
        const run = groupInput(id, autoResume ? resumeOrigins.get(id) ?? clientId : clientId);
        return run ? withGroupInput(id, run, send) : send();
      },
      onGroupDispatchRejected(id, item, error, queueHead) {
        const failure = error ?? coordinator.getProjection(id).error;
        const unsupported = item.toolsDisabled && isAcpToolFreeTurnUnsupportedError(failure);
        if (queueHead && (!unsupported || !getGroupRun(id, item.clientId) || !coordinator.discardRejectedInput(id, item))) return;
        finishGroupInput({ sessionId: id, activeInputClientId: item.clientId, outcome: 'error',
          resultText: '', failureCode: botGroupRuntimeFailureCode(failure), undispatched: true,
          readOnlyEngineUnsupported: isReadOnlyEngineUnsupportedError(failure),
          ...(unsupported ? { capabilityNotice: 'CHAT_ONLY_ENGINE_UNSUPPORTED' } : {}) });
      },
      mayStartQueuedDispatch,
      assertQueuedDispatchAllowed,
      noteAborting: (id, aborting) => { stateFor(id).aborting = aborting; },
      publish,
      publishAuthStateChanged: payload => {
        if (isCurrent()) deps.hub?.publish({ type: 'plugin_push', channel: MAKER_PUSH.AUTH_STATE_CHANGED, payload });
      }, persist, flushed, loadQueueSnapshot, sealDiscardedInput, afterSnapshot, attachmentOwnership,
      restoreQueueAttachments, acceptedCallbacks,
      schedulePreparations, scheduleDiscardWatchers, autoResume, rollover: () => rollover,
      markModelGroupInput: (createOpts, mode) => {
        if (mode) modelGroupInputs.set(createOpts, mode);
        else modelGroupInputs.delete(createOpts);
      },
      workerInputs,
      remoteStartupRecovery,
      turnNotificationRegistry, noteQuietArchiveUserAction, takeQuietHandoff,
      pluginTaskLifecycle: () => pluginTaskLifecycle,
      groupRecovery,
    });
    const coordinator = new AgentInputCoordinator(coordinatorDeps);
    const hasBlockingInteraction = id => deps.interactions?.hasPendingBlocking
      ? deps.interactions.hasPendingBlocking(id)
      : (deps.interactions?.pending(id)?.length ?? 0) > 0;
    const idleRelease = deps.readClaudeIdleMinutes ? createHostIdleRelease({
      coordinator,
      getMaker: () => { try { return deps.getMaker(); } catch { return null; } },
      isTurnPendingCompletion: executor.isRunning,
      hasPendingInteraction: hasBlockingInteraction,
      hasPendingCredentialSwitch: id => deps.hasPendingCredentialSwitchEntry?.(id) === true,
      readClaudeMinutes: deps.readClaudeIdleMinutes,
      readOrcaWorkerIdleMinutes: () => profileHold || closing || ownerStopping || !deps.readOrcaWorkerIdleMinutes
        ? 0 : deps.readOrcaWorkerIdleMinutes(),
      hasPendingOrcaWorkerReport: id => deps.hasPendingOrcaWorkerReport?.(id) === true,
      assertOrcaWriteAllowed() {
        refuseWhileHeld();
        assertCurrent();
        if (closing || ownerStopping) throwIpcError('PRECONDITION_FAILED', 'The service is stopping');
      },
      publishOrcaWorkerChanged: leadSessionId => deps.publishOrcaWorkerChanged?.(leadSessionId),
      ...(deps.idleReleaseClock ? { clock: deps.idleReleaseClock } : {}),
    }) : null;
    const scheduleBridge = createSchedulerQueueBridge({
      coordinator,
      isSessionBusy: (id, priorHeld) => coordinator.shouldQueueNewTurn(id, false, priorHeld) ||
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
        const item = { clientId: req.clientId, text: req.message,
          persistedContent: req.persistedContent, origin: req.origin, createOpts,
          model: createOpts.model, workingDir: createOpts.workingDir,
          effort: createOpts.effort ?? '', permissionMode: createOpts.permissionMode ?? 'ask',
          chatMessage: { clientId: req.clientId, role: 'user', content: req.persistedContent } };
        const permissions = { permissionMode: createOpts.permissionMode, planMode: createOpts.planMode };
        req.onQueuedPermissions?.(permissions);
        acceptedCallbacks.register(req.clientId, () => req.onAccepted(permissions), req.onAcceptedRollback);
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
    async function command(id, fn, { restoreQueue = true, checkRestore } = {}) {
      assertTaskNotBeingRemoved(id);
      const state = stateFor(id);
      const admission = state.admission;
      const result = state.commands.catch(() => {}).then(async () => {
        if (closing && !ownerStopping) refuseWhileHeld();
        if (closing || state.closed) throw new Error('session is closed');
        assertCurrent();
        if (checkRestore) {
          checkRestore();
          await projectionRestore.run(checkRestore, () => coordinator.ensureQueueRestored(id));
        } else if (restoreQueue) await coordinator.ensureQueueRestored(id);
        assertCurrent();
        holdIfHeld(id);
        assertTaskNotBeingRemoved(id);
        if (state.admission !== admission) throw new Error('input cancelled before acceptance');
        return fn(state, admission);
      });
      const finished = trackWork(id);
      void result.then(finished, finished);
      state.commands = result;
      return result;
    }
    function captureErrorDismissal(id, expectedTailRecoveryId, state, admission) {
      if (expectedTailRecoveryId === undefined || state.persistenceError || isDeviceLinkInvoke()) return;
      const handle = coordinator.getProjection(id);
      if (handle.tailRecovery?.id !== expectedTailRecoveryId) return;
      const ownerStamp = deps.readOwnerStamp?.();
      if (!ownerStamp?.dataOwnerId) return;
      const persistId = executor.reservedErrorRow(id, handle.errorInstanceId, ownerStamp);
      if (!persistId) return;
      const holdGeneration = profileHoldGeneration;
      const clearBoundary = coordinator.getClearBoundaryMs(id);
      const isDismissalOwnerCurrent = () => isCurrent() && matchesHostIpcOwnerStamp(deps.readOwnerStamp?.(), ownerStamp);
      const isDismissalCurrent = () => isDismissalOwnerCurrent() && !closing && !ownerStopping && !profileHold
        && profileHoldGeneration === holdGeneration && states.get(id) === state && !state.deleted && !state.closed
        && state.admission === admission && coordinator.getClearBoundaryMs(id) === clearBoundary;
      return async () => {
        try {
          await executor.whenTurnErrorPersisted(id, persistId);
          if (!isDismissalCurrent()) return;
          await dismissHostErrorMessage(id, persistId, message => {
            if (isDismissalOwnerCurrent()) deps.hub?.publish({ type: 'message_created', sessionId: id,
              messageId: message.id, message, ownerStamp });
          }, undefined, () => {
            if (!isDismissalCurrent()) throwIpcError('PRECONDITION_FAILED', 'Error dismissal was superseded');
          });
        } catch (error) {
          if (isDismissalCurrent()) log.warn('Host error dismissal did not commit', { sessionId: id, error: errorText(error) });
        }
      };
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
    function assertEditBoundary(id, boundary, phase = 'prepare') {
      assertCurrent();
      refuseWhileHeld();
      routeStartup.signal.throwIfAborted();
      assertTaskNotBeingRemoved(id);
      if (phase === 'commit') assertExpectedClearBoundary(id, boundary.expectedClearBoundary);
      else if (phase === 'restore') {
        if (!coordinator.isGenerationCurrent(id, boundary.expectedInputGeneration)) {
          throwIpcError('PRECONDITION_FAILED', 'REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded');
        }
      } else assertControlBoundary(id, boundary);
    }
    function inputRouteSignal(id, generation = coordinator.getGeneration(id)) {
      return AbortSignal.any([routeStartup.signal, coordinator.getInputAbortSignal(id, generation)]);
    }
    function commandWithRouteLock(id, fn, callerSignal, options) {
      const route = inputRouteSignal(id);
      const signal = callerSignal ? AbortSignal.any([route, callerSignal]) : route;
      return command(id, (state, admission) =>
        withSessionRouteLock(id, () => fn(state, admission, signal), signal), options);
    }
    function editLocalQueue(id, opts, check, edit) {
      const boundary = parseControlBoundary(id, opts);
      const checkRestore = () => assertLocalQueueEditAdmitted(id, () => {
        check();
        assertEditBoundary(id, boundary, 'restore');
      });
      return mutate(id, async (state, admission) => {
        const recheck = () => {
          check();
          assertEditBoundary(id, boundary);
          assertTaskAcceptsInput(id);
          if (state.admission !== admission) throwIpcError('PRECONDITION_FAILED', 'Input superseded');
        };
        await prepareLocalQueueMove(id, deps.readSession, recheck);
        recheck();
        return edit();
      }, boundary, true, { checkRestore });
    }
    async function awaitPreviousWriterSnapshot(id, state, admission, recheck) {
      if (!writerAdmission || !state.snapshotWriter || (!state.pendingSnapshotWrites && !state.persistenceError)
          || state.snapshotLease === writerAdmission.current()) {
        return;
      }
      await flushed(id);
      if (recheck) {
        recheck();
      } else {
        assertCurrent();
        if (closing || state.closed || state.admission !== admission) throw new Error('input cancelled before acceptance');
        assertTaskNotBeingRemoved(id);
      }
      if (state.persistenceError) throwIpcError('PRECONDITION_FAILED', 'Resume the queue before editing after a writer change');
    }
    async function mutate(id, fn, boundary, readAfterUnlock = false, options = undefined) {
      return command(id, async (state, admission) => {
        await awaitPreviousWriterSnapshot(id, state, admission);
        refuseWhileHeld();
        if (boundary) assertControlBoundary(id, boundary);
        const pausedBeforeWrite = pauseForWrite(id);
        try {
          const result = await fn(state, admission);
          await flushed(id);
          if (!readAfterUnlock) return project(result);
        } finally {
          releaseWritePause(id, pausedBeforeWrite, { resume: !state.invalidatedEdit });
        }
        return project(coordinator.getProjection(id));
      }, options);
    }
    async function stop(id, options = { keepQueue: true, pauseQueue: true }, lifecycle, assertAuthority, stopRuntime) {
      assertAuthority?.();
      const state = stateFor(id);
      if (lifecycle !== 'service-shutdown') {
        noteQuietArchiveUserAction(id);
        turnNotificationRegistry.onUserAction(id);
        if (isKnownOrcaWorkerSession(id)) markManualInterrupt(id, 'input_stop');
      }
      cancelPendingAdmission(state);
      const goalPause = lifecycle !== 'service-shutdown' && !profileHold
        ? deps.beforeGoalStop?.(id)
        : undefined;
      if (goalPause) {
        goalPause.catch(() => {});
      }
      await coordinator.ensureQueueRestored(id);
      assertAuthority?.();
      holdIfHeld(id);
      if (lifecycle !== 'service-shutdown') notePrivateReviewerStop(id);
      if (!options.keepQueue && !getDeviceLinkInvokeContext()?.sharedTask) forgetDocumentLocks(id);
      coordinator.stop(id, options, lifecycle, stopRuntime);
      await state.aborting;
      await goalPause;
      await state.commands.catch(() => {});
      await flushed(id);
      if (!coordinator.hasPendingQueuedWork(id) && isCurrent()) {
        deps.hub?.publish({ type: 'queue_emptied', sessionId: id });
      }
      return project(coordinator.getProjection(id));
    }
    const sharedClearChains = new Map();
    const pauseGoalForStop = id => profileHold ? undefined : deps.beforeGoalStop?.(id);
    const liveSessionOf = id => {
      try { return deps.getMaker()?.getSession(id) ?? null; } catch { return null; }
    };
    const directAbort = createDirectAbortReconcile({
      isCurrent,
      isTurnRunning: id => executor.isRunning(id),
      readLiveTurn: id => {
        const session = liveSessionOf(id);
        return session ? { session, generation: session.getTurnGeneration?.() ?? null } : undefined;
      },
      reconcileIdle: id => executor.reconcileIdle(id),
    });
    const abortSession = createHostSessionAbort({
      markManualInterrupt: (id, reason) => {
        noteQuietArchiveUserAction(id);
        if (isKnownOrcaWorkerSession(id)) markManualInterrupt(id, reason);
      },
      pauseGoal: pauseGoalForStop,
      resetAutoResume: id => autoResume.resetForExplicitStop(id),
      isLive: id => executor.isRunning(id) || Boolean(deps.getMaker()?.getSession(id)),
      captureBoundary: id => {
        const session = liveSessionOf(id);
        return { session, turn: session?.getTurnGeneration?.() ?? null, interactions: deps.interactions?.captureSessionBinding?.(id) };
      },
      abortTurn: (id, assertAuthority) => directAbort.around(id, () => coordinatorDeps.abortSession(id, assertAuthority)),
      settlePendingInteractions: (id, boundary) => {
        if (closing || !isCurrent()) return;
        const live = liveSessionOf(id);
        const sameSession = live !== null && live === boundary.session;
        if (!sameSession || (live.getTurnGeneration?.() ?? null) === boundary.turn) {
          deps.interactions?.settlePendingForBinding?.(boundary.interactions, 'session_aborted');
        }
        if (sameSession && !states.get(id)?.closed) {
          coordinator.wakeSession(id, 'abort-interactions-settled');
        }
      },
    });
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
        resetWireNotes: (id, deviceNote) => executor.resetWireNotes(id, deviceNote),
        readAutoReviewHistory: id => executor.readAutoReviewHistory(id),
        noteRebuilt: id => executor.noteRecoveryRebuilt(id),
        coordinator: {
          hasPendingQueuedWork: id => coordinator.hasPendingQueuedWork(id),
          hasInFlightPreSendAutoResume: id => coordinator.hasInFlightPreSendAutoResume(id),
          getInputAbortSignal: id => coordinator.getInputAbortSignal(id),
          skippedOversizedInputClientId: (id, claim) =>
            closing || stateFor(id).closed || !isCurrent() ? undefined : coordinator.skippedOversizedInputClientId(id, claim),
          clearError(id) {
            if (closing || stateFor(id).closed || !isCurrent()) return;
            coordinator.clearError(id);
          },
        },
      });
    }
    function exclusiveTurnBlocked(id) {
      return coordinator.shouldQueueNewTurn(id) || executor.isRunning(id)
        || deps.getMaker().getSession(id)?.isTurnRunning?.() === true
        || hasBlockingInteraction(id);
    }
    const panelLockHolders = new QueueInteractionHolders();
    const documentLocks = new Map();
    function forgetDocumentLocks(id) {
      panelLockHolders.forget(id);
      for (const entry of documentLocks.get(id)?.values() ?? []) entry.dispose();
      documentLocks.delete(id);
    }
    function changeDocumentLock(id, kind, key, locked, lifetime) {
      if (kind === 'interaction' && (key === PROFILE_HOLD_LOCK || key === 'execution-pause'))
        throwIpcError('PERMISSION_DENIED', 'Host-managed interaction lock');
      const slot = kind + ':' + key;
      const panel = kind === 'interaction' && key === 'pending-queue-panel';
      const slots = documentLocks.get(id) ?? new Map();
      let holders = panel ? panelLockHolders : slots.get(slot);
      if (!holders && locked) {
        holders = new QueueInteractionHolders();
        slots.set(slot, holders);
        documentLocks.set(id, slots);
      }
      const boundary = coordinator.getClearBoundaryMs(id);
      holders?.change(id, writerAdmission.current(), boundary, lifetime, locked, () =>
        !closing && isCurrent() && !stateFor(id).closed && coordinator.getClearBoundaryMs(id) === boundary, value => {
        if (kind === 'edit') coordinator.setEditLock(id, key, value);
        else setInteractionLock(id, key, value);
        if (!value && !panel) {
          slots.delete(slot);
          if (!slots.size) documentLocks.delete(id);
        }
      });
      return project(coordinator.getProjection(id));
    }
    function setInteractionLock(id, lock, locked, options) {
      const projection = coordinator.setInteractionLock(id, lock, locked, options);
      if (!locked && isCurrent() && mayStartQueuedDispatch(id)
          && !executor.pendingExclusiveSettlement(id) && !exclusiveTurnBlocked(id)) {
        deps.goalInputIdle?.(id);
      }
      return projection;
    }
    function withExclusiveTurn(id, signal, assertAuthority, dispatch, kind, expectedSession) {
      if (expectedSession && exclusiveTurnBlocked(id)) return;
      const checkNew = deps.maintenance?.captureAdmission();
      return commandWithRouteLock(id, async (state, admission, routeSignal) => {
        let storedReview;
        const check = () => {
          routeSignal.throwIfAborted();
          refuseWhileHeld();
          assertCurrent();
          assertAuthority();
          if (expectedSession && (coordinator.hasExternalInputBlock(id) || hasBlockingInteraction(id)))
            throw new ReviewInputPausedError('Review source input is paused');
          if (expectedSession && (deps.getMaker().getSession(id) !== expectedSession ||
              isSessionSharedTaskActive(id) || deps.readDispatchRoute?.(expectedSession) || deps.hasPendingCredentialSwitch?.(id)))
            throwIpcError('PRECONDITION_FAILED', 'Review source changed');
          if (storedReview) deps.assertProviderExecutionSupported?.(id, storedReview.providerId, storedReview.sdkSessionId);
          assertTaskNotBeingRemoved(id);
          if (closing || state.closed || state.admission !== admission) {
            throwIpcError('PRECONDITION_FAILED', `${kind} input was cancelled`);
          }
        };
        check();
        if (exclusiveTurnBlocked(id)) return;
        const row = await deps.readSession(id, expectedSession ? { forHandoff: true } : undefined);
        check();
        if (!row || row.status !== 'active' || row.remoteHostId || row.agentDeviceId || row.groupLane
            || !mayStartQueuedDispatch(id)) {
          throwIpcError('PRECONDITION_FAILED', `${kind} requires an active local task`);
        }
        let session;
        if (expectedSession) {
          storedReview = row;
          session = deps.getMaker().getSession(id);
          if (!session || session !== expectedSession || row.source !== 'desktop' || row.agentKind !== 'codex' ||
              row.botId || row.orcaRole || row.orcaRemoteLead || row.sdkSessionId !== session.sdkSessionId ||
              !Object.hasOwn(row, 'activeTurnStartedAt') || row.activeTurnStartedAt > (row.lastTurnEndedAt ?? 0))
            return;
        } else {
          await deps.applyPendingAgentSwitch?.(id, {
            routeLockHeld: true, signal: routeSignal, assertRouteCurrent: check,
          });
          check();
          const next = await deps.readSession(id);
          check();
          session = await executor.restoreSession(id, storedSessionOptions(next), check);
        }
        check();
        if (exclusiveTurnBlocked(id)) return;
        const assertMarkerCurrent = () => {
          if (ownerStopping || closing || state.closed) {
            throwIpcError('PRECONDITION_FAILED', `${kind} input runtime is stopping`);
          }
          assertCurrent();
          assertAuthority();
        };
        const result = await dispatchExclusiveTurn({
          session, signal: routeSignal, check, dispatch,
          begin: () => {
            checkNew?.();
            return executor.beginHostTurn(id, check, assertMarkerCurrent, kind);
          },
          startBaseline: () => executor.startGitBaseline(id, routeSignal),
          reserve: (generation, observe) => executor.reserveExclusiveTurn(id, session, generation, observe, kind),
          abort: reservation => executor.abort(id, reservation),
          onAbortError: error => log.warn(`Failed to stop ${kind} turn after persistence error`,
            { sessionId: id, error: errorText(error) }),
        });
        if (kind === 'Learn' && result) executor.recheckLearnDrain(id, result);
        return result;
      }, signal, expectedSession ? { restoreQueue: false } : undefined);
    }
    const withInputAttempt = action => deps.maintenance ? deps.maintenance.withInputAttempt(action) : action();
    const rewindStop = createSessionRewindStop({
      coordinator: () => coordinator,
      stop,
      onReleaseError: (id, error) => log.warn('rewind input lock release failed', { sessionId: id, error: String(error) }),
    });
    const historyExecutor = Object.freeze({
      restoreSession(id, options, check, observer) { assertCurrent(); return executor.restoreSession(id, options, check, observer); },
      closeRuntime(id, expected, opts) {
        assertCurrent();
        if (!expected) throw new Error('History runtime close requires the original session');
        return executor.closeRuntime(id, expected, opts);
      },
      async withInputStopped(id, assertAuthority, action) {
        assertAuthority();
        return rewindStop.run(id, action, key => stop(key, { keepQueue: true, pauseQueue: true }, undefined, assertAuthority));
      },
      noteRewound: id => executor.noteRewound(id),
      autoResumeHistory: id => executor.autoResumeHistory(id),
      readSession: id => deps.readSession(id),
    });
    const dispatchMemberAnswer = createAsyncQuestionInputDispatcher({
      maker: {
        getSession(id) {
          assertQueuedDispatchAllowed(id);
          assertTaskNotBeingRemoved(id);
          assertTaskAcceptsInput(id);
          return deps.getMaker()?.getSession(id);
        },
        getSessionMeta: id => deps.readSession(id),
      },
      inputCoordinator: coordinator,
      buildSessionControlInputItem: async ({ message, persistedContent, clientId, files, meta }) =>
        composeInput({ content: message, persistedContent, chatMessage: { content: persistedContent }, clientId, files }, meta),
      noteAsyncQuestionReplyClientId: () => {},
      noteUserAnswer: () => {},
    });
    const api = {
      historyExecutor: () => historyExecutor,
      isRewindActive: rewindStop.isActive,
      sessionControls(request = undefined) {
        captureSessionControlLease(writerAdmission);
        request?.assertWritable();
        return {
          setEditLock: (id, clientId, locked, opts) => api.setEditLock(id, clientId, locked, opts, request),
          updateContent: (id, clientId, item, host) => api.updateContent(id, clientId, item, host, request),
          updateText: (id, clientId, text, opts, host, refs) => api.updateText(id, clientId, text, opts, host, request, refs),
          setInteractionLock: (id, lock, locked) => api.setInteractionLock(id, lock, locked, request),
          setDocumentPanelLock: api.setDocumentPanelLock,
          async cancelUsageLimitWait(id) {
            const lease = captureQueueWriter(request);
            const scope = activeOwnerScopeKey();
            const db = getCurrentDbClientSnapshot();
            const assertOwner = () => {
              assertCurrent();
              if (!db || getCurrentDbClientSnapshot() !== db || activeOwnerScopeKey() !== scope || isAppSessionBoundaryPending())
                throwIpcError('PRECONDITION_FAILED', 'Session wait owner changed');
            };
            const hold = profileHoldGeneration;
            const expectedClearBoundary = readExpectedClearBoundary(request?.boundary);
            const assertWritable = () => {
              lease();
              assertOwner();
              refuseWhileHeld();
              if (closing || ownerStopping || hold !== profileHoldGeneration)
                throwIpcError('PRECONDITION_FAILED', 'Session wait writer changed');
              assertExpectedClearBoundary(id, expectedClearBoundary);
            };
            assertWritable();
            if (!cancelStartupWait) throwIpcError('PRECONDITION_FAILED', 'Startup recovery is unavailable');
            coordinator.cancelUsageLimitWait(id);
            await cancelStartupWait(id, assertWritable);
            assertOwner();
            return project(coordinator.getProjection(id));
          },
          clearSession: (id, clearedAt) => api.clearSession(id, clearedAt, request),
          compactInput: (id, options, userName) => api.compactInput(id, options, userName, request),
        };
      },
      withInputAttempt,
      claimQueuedInput: deps.maintenance?.claimQueuedInput,
      captureNewInput: () => deps.maintenance?.captureAdmission(),
      goalInputBlocked: exclusiveTurnBlocked,
      sendPrivateReviewer: (session, message, options, assertAuthority) =>
        commandWithRouteLock(session.id, async (_state, _admission, signal) => {
          const check = () => {
            signal.throwIfAborted(); assertCurrent(); refuseWhileHeld(); assertAuthority();
            if (deps.getMaker().getSession(session.id) !== session) throw new Error('Reviewer runtime replaced');
          };
          check();
          const abandon = await executor.beginHostTurn(session.id, check, check, 'Review');
          let accepted = false;
          try {
            check();
            const sent = await session.send(message, { ...options, signal,
              onTurnReserved(generation) { check(); executor.reserveExclusiveTurn(session.id, session, generation, () => {}, 'Review'); } });
            accepted = sent.accepted;
            return sent;
          } finally { if (!accepted) await abandon?.(); }
        }, options.signal, { restoreQueue: false }),
      withReviewTurn: (session, signal, assertAuthority, dispatch) =>
        withExclusiveTurn(session.id, signal, assertAuthority, dispatch, 'Review', session),
      withGoalTurn: (id, signal, assertAuthority, dispatch) =>
        withExclusiveTurn(id, signal, assertAuthority, dispatch, 'Goal'),
      withLearnTurn: (id, signal, assertAuthority, dispatch) =>
        withExclusiveTurn(id, signal, assertAuthority, dispatch, 'Learn'),
      async drainLearnTurn(reservation) {
        assertCurrent();
        await executor.abort(reservation.session.id, reservation, true);
        await reservation.drained;
      },
      learnRevisionActive: (session, event) => executor.learnRevisionActive(session, event),
      learnRevisionSettled: (session, event) => executor.learnRevisionSettled(session, event),
      discardLearnRevision: (session, assertAuthority, discard) =>
        commandWithRouteLock(session.id, async (state, admission, signal) => {
          const check = () => {
            signal.throwIfAborted();
            assertCurrent();
            refuseWhileHeld();
            assertAuthority();
            if (closing || state.closed || state.admission !== admission) {
              throwIpcError('PRECONDITION_FAILED', 'Learn discard was superseded');
            }
          };
          check();
          await executor.drainLearnRevision(session, signal, check);
          check();
          await discard();
        }),
      wireHostSession(session) {
        assertCurrent();
        executor.wireHostSession(session);
        session.setOwnedAsyncQuestionAnswerDispatcher?.(
          (...answer) => dispatchMemberAnswer(session, ...answer),
          origin => questionAnswerOwner(origin)?.generation,
        );
      },
      beginHostTurn: id => command(id, () => executor.beginHostTurn(id)),
      cancelUndispatchedHostTurn: id => executor.cancelUndispatchedHostTurn(id),
      noteSilentStopUserSend: id => executor.noteSilentStopUserSend(id),
      onSilentStopSettled: (id, listener) => executor.onSilentStopSettled(id, listener),
      async beginImTurnUnderSendLock(id, checkNew = deps.maintenance?.captureAdmission(), markerWritten, failOnWriterLock) {
        refuseWhileHeld();
        assertCurrent();
        assertTaskNotBeingRemoved(id);
        if (closing || stateFor(id).closed) throw new Error('session is closed');
        checkNew?.();
        return executor.beginHostTurn(id, checkNew, undefined, undefined, markerWritten, failOnWriterLock);
      },
      noteSilentStopUserSend: id => autoResume.silentStopAutoResumeGuard.noteUserSend(id),
      onSilentStopSettled: (...args) => executor.onSilentStopSettled(...args),
      imBehindDurableWrites(id, label, write) {
        assertCurrent();
        return executor.behindDurableWrites(id, label, write);
      },
      taskActionInput: id => readTaskActionInput(id, sessionId => deps.getMaker()?.getSession(sessionId), coordinator),
      pluginTaskQueue: () => {
        assertCurrent();
        if (!deps.persistQueueSnapshot || !deps.loadQueueSnapshot || !deps.getPersistedClientIds || !pluginTaskLifecycle) {
          throw createIpcError('PRECONDITION_FAILED', 'Durable plugin task queue unavailable');
        }
        return createPluginTaskQueue({
          coordinator, command, flush: flushed, withSessionLock: withSessionRouteLock,
          current: () => isCurrent() && !ownerStopping && !closing && !profileHold,
          readExecution(id) {
            const live = liveSessionOf(id);
            const generation = live?.getTurnGeneration?.();
            return live?.instanceId && typeof generation === 'number' && live.isTurnRunning?.() === true
              ? { instanceId: live.instanceId, generation } : null;
          },
          readLiveText(id, inputId) {
            const event = executor.liveTextSnapshot(id)?.event;
            const scoped = inputId === undefined || event?.agentMeta?.pluginProgressInputId === inputId;
            return scoped ? event?.data?.text ?? null : null;
          },
          enqueue: (id, item, handoff) => withInputAttempt(() => api.enqueue(id, item, handoff)),
          drainHistory: id => executor.drainHistory(id),
          abort: (id, guard) => {
            guard();
            autoResume.resetForExplicitStop(id);
            rollover?.cancelRecovery(id);
            return abortSession(id, guard);
          },
        });
      },
      schedulerQueue: () => ({ ...scheduleBridge,
        ensureQueueRestored: id => command(id, () => coordinator.isQueueRestored(id)),
        isSessionBusy: (id, priorHeld) => { assertCurrent(); return scheduleBridge.isSessionBusy(id, priorHeld); },
        hasPendingInput: (id, priorHeld) => {
          if (closing) throw new Error('session is closed');
          assertCurrent(); return scheduleBridge.hasPendingInput(id, priorHeld);
        },
        enqueuePrompt: req => withInputAttempt(() => command(req.sessionId, async (_state, admission) => {
          refuseWhileHeld();
          scheduleAdmissions.set(req.sessionId, admission);
          try { return await scheduleBridge.enqueuePrompt(req); }
          finally { scheduleAdmissions.delete(req.sessionId); }
        })),
        removeQueuedPrompt: (id, clientId) => {
          assertCurrent(); coordinator.remove(id, clientId);
        },
        getLastUserActionAt: id => states.get(id)?.lastUserActionAt ?? null,
        isAutoResumePending: autoResume.schedulerAutoResume.isPending,
        onAutoResumeFailed: autoResume.schedulerAutoResume.onFailed,
        cancelAutoResume: autoResume.cancelSchedulerAutoResume,
      }),
      isTurnRunning: executor.isRunning,
      isExecutionPaused: id => coordinator.isExecutionPaused(id),
      isTurnSettling: executor.isSettling,
      isLiveTurnRunning: coordinatorDeps.isLiveTurnRunning,
      drainHistory: id => executor.drainHistory(id),
      drainHistories: () => executor.drainHistories(),
      isTurnRecovering: executor.isRecovering,
      isTurnContinuationPending: id => executor.isRecovering(id) || isAutoResumeHeld(id),
      closeRuntime: id => { assertCurrent(); return executor.closeRuntime(id); },
      archiveWorkerRuntime(id, origin, assertAuthority) {
        return stop(id, undefined, undefined, assertAuthority, sessionId => {
          autoResume.resetForExplicitStop(sessionId);
          const closing = executor.archiveWorkerRuntime(sessionId, origin, assertAuthority);
          stateFor(sessionId).aborting = closing;
          return closing;
        });
      },
      refreshCompanionResources(id) {
        assertCurrent();
        companionResourceRefreshes.set(id, {});
      },
      async withTaskInputSuspended(ids, work, admit) {
        assertCurrent();
        if (admit && !admit()) return undefined;
        const targets = ids.map(stateFor);
        for (const state of targets) {
          state.removalHolds += 1;
          state.admission += 1;
        }
        try { return await work(); }
        finally { for (const state of targets) state.removalHolds -= 1; }
      },
      contextRecoveryRollover: () => rollover,
      rebuildCompanionContext: (id, assertHome) => commandWithRouteLock(id, async (_state, _admission, signal) => {
        const check = () => { assertCurrent(); refuseWhileHeld(); assertHome(); };
        check();
        if (executor.isRunning(id) || executor.isRecovering(id) || coordinator.hasPendingQueuedWork(id)) return 'busy';
        if (!rollover) throw new Error('COMPANION_CONTEXT_UNAVAILABLE');
        await rollover.prepareNativeSessionRecovery(id, null, check, signal);
        return 'rebuilt';
      }),
      applyCompanionClearBoundary: (id, clearedAtMs, assertHome) => commandWithRouteLock(id, async (state) => {
        const check = () => { assertCurrent(); refuseWhileHeld(); assertHome(); };
        check();
        const { applied, boundary, goalCleared } = applyMonotonicSessionClearBoundary(id, clearedAtMs, check);
        if (applied) deps.pendingHandoff?.sealClearBoundary(id);
        coordinator.observeClearBoundary(id, boundary);
        if (!applied) return false;
        forgetDocumentLocks(id);
        state.admission++;
        coordinator.clearSession(id, boundary);
        if (goalCleared) {
          deps.hub?.publish({
            type: 'plugin_push',
            channel: MAKER_PUSH.GOAL_STATUS_CHANGED,
            payload: { sessionId: id, goal: null },
            ...(deps.readOwnerStamp?.() !== undefined ? { ownerStamp: deps.readOwnerStamp() } : {}),
          });
        }
        deps.hub?.publish({
          type: 'session_changed',
          action: 'update',
          sessionId: id,
          patch: {
            sdkSessionId: null,
            clearedAt: new Date(boundary).toISOString(),
            updatedAt: new Date(boundary).toISOString(),
            preview: null,
          },
        });
        return true;
      }),
      sessionDbAgentKind: id => executor.sessionDbAgentKind(id),
      recordRuntimeControlError: (id, data) => executor.recordRuntimeControlError(id, data),
      recordStartupError: (id, message, requestId, category) => executor.recordStartupError(id, message, requestId, category),
      discardWorkingDirectoryRecovery: id => executor.discardWorkingDirectoryRecovery(id),
      workingDirectoryRecovery() {
        assertCurrent();
        if (closing || ownerStopping) throw new Error('input runtime is closing');
        return executor.workingDirectoryRecovery;
      },
      liveHistory: id => executor.liveHistory(id),
      captureHeldTurnError: (id, data, agentMeta) => executor.autoResumeHistory(id).captureDeferredTurnError(id, data, agentMeta),
      persistHeldTurnError(id, row) {
        assertCurrent();
        const history = executor.autoResumeHistory(id);
        const persistId = history.persistDeferredTurnError(id, row);
        const message = typeof row?.content?.message === 'string' ? row.content.message : '';
        if (persistId && message) coordinator.bindErrorPersistId(id, persistId, message, { emit: true });
        const landed = history.drain().then(() => Boolean(persistId) && !history.hasFailedWrites(), () => false);
        return { persistId, landed, isCurrent };
      },
      heldRecovery: () => autoResume.heldRecovery,
      startPorts: () => executor.startPorts,
      orcaCoordinator: () => coordinator,
      sessionControlCommand(id, work, options) {
        return command(id, async () => {
          refuseWhileHeld();
          const result = await work(coordinator);
          await flushed(id);
          if (options?.resumeInteractions && result?.ok === true) {
            assertCurrent();
            refuseWhileHeld();
            deps.interactions?.resume?.(id);
          }
          return result;
        });
      },
      compactInput(id, createOpts, userName, request = undefined) {
        assertCurrent();
        const check = captureSessionControlLease(writerAdmission);
        const options = compactInputOptions(createOpts);
        const boundary = parseControlBoundary(id);
        const assertBoundary = () => {
          check();
          request?.assertWritable();
          if (isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Session compact owner changed');
          assertEditBoundary(id, boundary);
        };
        const assertAdmitted = request ? () => assertLocalQueueEditAdmitted(id, assertBoundary) : assertBoundary;
        const beforeMutation = async () => assertAdmitted();
        if (request) compactWriters.set(beforeMutation, assertAdmitted);
        return command(id, async (state, admission) => {
          assertAdmitted();
          if (request) {
            const assertRunBoundary = () => {
              assertBoundary();
              if (closing || state.closed || state.admission !== admission) throw new Error('input cancelled before acceptance');
            };
            await prepareLocalQueueEdit(id, deps.readSession, assertRunBoundary);
            assertLocalQueueEditAdmitted(id, assertRunBoundary);
          }
          return project(await coordinator.compact(id, options, {
            userName, ownerConfirmed: true, beforeMutation,
          }));
        }, request ? { checkRestore: assertAdmitted } : undefined);
      },
      compactControl(id, instructions, beforeMutation, beforeDelivery, assertAuthority) {
        const holdGeneration = profileHoldGeneration;
        return commandWithRouteLock(id, async (state, admission, signal) => {
          refuseWhileHeld();
          const check = async () => { assertCurrent(); refuseWhileHeld(); await beforeMutation(); };
          const row = await deps.readSession(id);
          await check();
          if (!row) throwIpcError('NOT_FOUND', 'Session does not exist');
          const owned = createCompactOwnership({ read: () => deps.readSession(id), live: () => deps.getMaker()?.getSession(id) });
          const guarded = owned.before(check);
          const deliverTo = target => beforeDelivery && owned.before(beforeDelivery, target);
          await owned();
          if (row.agentKind === 'acp') {
            const assertReply = () => {
              assertCurrent();
              if (isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Host account changed');
              assertAuthority?.();
            };
            const assertWrite = () => {
              assertReply();
              refuseWhileHeld();
              signal.throwIfAborted();
              if (state.admission !== admission) throwIpcError('PRECONDITION_FAILED', 'Host input admission changed');
              if (profileHoldGeneration !== holdGeneration) throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
            };
            const isFailedRuntimeRefresh = session => {
              const maker = deps.getMaker();
              return !!maker && session.hasStartedClosing?.() && session.getStatus() === 'error'
                && maker.getSessionCloseReason?.(session) === 'runtime-refresh';
            };
            return compactHostAcpSession(id, instructions, {
              assertWrite, assertReply, pendingHandoff: deps.pendingHandoff,
              drain: sessionId => executor.autoResumeHistory(sessionId).drain(),
              publish: event => deps.hub?.publish(event),
              runtime: {
                session: () => deps.getMaker()?.getSession(id),
                binding: () => executor.sessionBinding(id),
                hasPending: () => (deps.interactions?.pending(id)?.length ?? 0) > 0,
                isFailedRuntimeRefresh,
                restore: observer => executor.restoreSession(id, storedSessionOptions(row), guarded, observer),
                close: session => executor.closeRuntime(id, session, { retryFailedClose: isFailedRuntimeRefresh(session) }),
                beforeMutation: guarded,
                beforeDispatch: deliverTo() ?? guarded,
                log,
              },
            });
          }
          if (row.agentKind === 'pi') {
            const assertCommitSync = () => {
              assertCurrent();
              if (isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Host account changed');
              assertAuthority?.();
              refuseWhileHeld();
              signal.throwIfAborted();
              if (state.admission !== admission) throwIpcError('PRECONDITION_FAILED', 'Host input admission changed');
              if (profileHoldGeneration !== holdGeneration) throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
            };
            const assertGuard = async () => {
              await guarded();
              assertCommitSync();
            };
            const companionRecovery = await tryCompactHostOversizedCompanion(id, instructions, {
              assertCurrent: assertGuard,
              assertCommitSync,
              getLiveSession: sessionId => deps.getMaker()?.getSession(sessionId),
              checkLiveProvider: deps.checkTurnProvider,
              drainHistory: () => executor.autoResumeHistory(id).drain(),
              rebuildSession: (onCommitted, guardMutation, guardCommit) =>
                rollover?.prepareUnhealthySession(id, undefined, true, onCommitted, undefined, {
                  signal,
                  beforeMutation: guardMutation,
                  beforeCommit: guardCommit,
                }) ?? Promise.resolve(false),
              clearError: sessionId => { if (!closing && !stateFor(sessionId).closed && isCurrent()) coordinator.clearError(sessionId); },
              publishEvent: event => deps.hub?.publish(event),
              readOwnerStamp: deps.readOwnerStamp,
              beforeMutation: assertGuard,
              beforeDelivery: beforeDelivery ? target => deliverTo(target)?.() : undefined,
              log,
            });
            if (companionRecovery.handled) return companionRecovery.result;
          }
          const previous = deps.getMaker()?.getSession(id);
          let restored = false;
          try {
            const live = previous ?? await executor.restoreSession(id, storedSessionOptions(row), guarded);
            restored = !previous;
            if (live) await deps.checkTurnProvider?.(live);
            await guarded();
            if (!live?.capabilities.manualCompact?.supported) {
              throwIpcError('UNSUPPORTED_CAPABILITY', 'This agent does not support manual context compaction');
            }
            const result = await live.compactSession(instructions, live.agentKind === 'pi' ? deliverTo(live) : undefined);
            await check();
            return result;
          } finally {
            if (restored) await executor.closeRuntime(id);
          }
        });
      },
      branchExecutor() {
        return branchExecutor ??= Object.freeze({
          sessionBinding: id => executor.sessionBinding(id),
          autoResumeHistory: id => executor.autoResumeHistory(id),
          isRunning: id => executor.isRunning(id),
          isSettling: id => executor.isSettling(id),
          isRecovering: id => executor.isRecovering(id),
          pendingExclusiveSettlement: id => executor.pendingExclusiveSettlement(id),
          restoreSession(id, options, check, observer) {
            assertCurrent();
            refuseWhileHeld();
            return executor.restoreSession(id, options, check, observer);
          },
          closeRuntime(id, expected) {
            assertCurrent();
            if (!expected) throw new Error('Branch runtime close requires the original session');
            return executor.closeRuntime(id, expected);
          },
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
        const checkNew = deps.maintenance?.captureAdmission();
        return command(id, async () => {
          api.assertOrcaDispatchAllowed();
          assertAdmission();
          checkNew?.();
          await coordinator.enqueueDurably(id, item, () => {
            api.assertOrcaDispatchAllowed();
            assertAdmission();
            return true;
          }, onQueueOwned, checkNew);
        });
      },
      cancelUsageLimitWait(id) {
        if (writerAdmission) {
          assertCurrent();
          refuseWhileHeld();
          if (closing) throw new Error('Session is closed');
          captureQueueWriter();
        }
        return coordinator.cancelUsageLimitWait(id);
      },
      refreshQueuedRoute: (id, route) => coordinator.refreshQueuedRoute(id, route),
      noteContextRecoveryRebuilt: id => executor.noteRecoveryRebuilt(id),
      wakeSession: (id, reason) => coordinator.wakeSession(id, reason),
      refreshTailRecovery: id => coordinator.refreshTailRecovery(id),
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
        const options = storedSessionOptions(await deps.readSession(id));
        await check(); assertCurrent();
        const [extraDirs, writableDirs] = await Promise.all([
          deps.readSessionExtraDirs?.(id), deps.readSessionWritableDirs?.(id),
        ]);
        await check(); assertCurrent();
        if (extraDirs?.length) Object.assign(options, directoryGrantsForRuntime(extraDirs));
        if (writableDirs?.length) options.writableDirs = writableDirs;
        const session = await executor.restoreSession(id, options, check);
        await check(); assertCurrent(); return session;
      }),
      enqueueDurableWrite: (id, label, fn) => command(id, () => executor.enqueueDurableWrite(id, label, fn)),
      readErrorBinding: (id, instance) => isCurrent() && !states.get(id)?.persistenceError
        ? executor.readErrorBinding(id, instance) : undefined,
      accountSelectionReplay: (id, clientId) => coordinator.accountSelectionReplay(id, clientId),
      scheduledQuotaOrigin: (id, clientId) => coordinator.scheduledQuotaOrigin(id, clientId),
      projection: id => project(coordinator.getProjection(id)),
      isExecutionPaused: id => coordinator.isExecutionPaused(id),
      isPausedForUncertainDelivery: id => coordinator.isPausedForUncertainDelivery(id),
      isActiveInputGuestScoped: id => Boolean(coordinator.getActiveInputClientId(id)) && !coordinator.isActiveInputAccountScoped(id),
      onInteractionResolved: id => coordinator.onInteractionResolved(id),
      reconcileAsyncQuestionNotPending: (id, requestId) => executor.reconcileAsyncQuestionNotPending(id, requestId),
      async getProjection(id, check) {
        if (closing && profileHold && !ownerStopping && states.has(id)) {
          assertCurrent();
          check?.();
          return api.projection(id);
        }
        return command(id, () => {
          check?.();
          return api.projection(id);
        }, check ? { checkRestore: check } : undefined);
      },
      inputStatus: (id, clientId, check) => command(id, async () => {
        check?.();
        const projection = api.projection(id);
        if (executor.isInputRunning(id, clientId) || executor.isInputRecovering(id, clientId)) return 'running';
        if (resumeOrigins.get(id) === clientId) return 'running';
        if ((projection.recovery?.clientId ?? projection.recovery?.item?.clientId) === clientId) return 'interrupted';
        if (projection.pendingQueue.some(item => item.clientId === clientId)) return 'queued';
        const known = await deps.getPersistedClientIds?.(id, [clientId]);
        assertCurrent();
        check?.();
        return known?.has(clientId) ? 'recorded' : 'unknown';
      }, check ? { checkRestore: check } : undefined),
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
      hasPendingPeerInboxInput(id, messageId, clientId, assertInboxCurrent) {
        return command(id, () => {
          assertInboxCurrent();
          if (!coordinator.isQueueRestored(id)) throw new Error('Peer inbox queue is unavailable');
          return coordinator.hasQueuedItemWhere(id, item => matchesPeerInboxClaim(item, messageId, clientId),
            { includeRecovery: true });
        }, { checkRestore: assertInboxCurrent });
      },
      async enqueuePeerInbox(id, item, handoff, assertInboxCurrent) {
        let started = false;
        try {
          const target = await api.enqueue(id, item, {
            peerInbox: handoff.peerInbox, sourcePlugin: handoff.sourcePlugin,
            handoffFirstInput: handoff.firstInput === true,
            validateTarget: async () => {
              const stored = await deps.readSession(id, { forHandoff: true });
              assertCurrent();
              assertInboxCurrent();
              return stored && !stored.remoteHostId ? { ok: true } : { ok: false, errorCode: 'NOT_FOUND' };
            },
            taskActionDeliveryGuard: async () => { assertCurrent(); assertInboxCurrent(); },
            onQueueAcceptanceStarted: () => { started = true; },
            requireDurable: true,
          });
          return target?.ok ? { ok: true } : { ok: false, errorCode: target?.errorCode ?? 'DELIVERY_FAILED' };
        } catch (error) {
          if (started) return { ok: true };
          throw error;
        }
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
      async dispatchGroup(input, assertCurrentRun) {
        const checkNew = deps.maintenance?.captureAdmission();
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
          if (input.channelGuestInput) queued.channelGuestInput = true;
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
            checkNew?.();
            await input.onQueued?.(clientId);
            await awaitPreviousWriterSnapshot(id, state, admission, assertLive);
            checkNew?.();
            assertLive();
            pausedBeforeWrite = pauseForWrite(id);
            await coordinator.enqueueDurably(id, prepared.item, () => { assertLive(); return true; }, () => {
              if (prepared.ownerId) attachmentOwnership.activateCurrentOwner(id, clientId, prepared.ownerId);
            });
            await confirmAttachmentsDurable(id, state, clientId, prepared);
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
          activeInput: () => isAnsweredAsyncQuestionClientId(clientId)
            ? coordinator.getStoppableInput(id, clientId)
            : coordinator.getAcceptedInputProvenance(id),
          withSessionLock: withSessionRouteLock,
          flush: flushed,
          stopTurn: async stillOwned => {
            if (!stillOwned()) return;
            coordinator.stop(id, { keepQueue: true });
            await stateFor(id).aborting;
            await flushed(id);
          },
        });
        if (!isAnsweredAsyncQuestionClientId(clientId)) forgetGroupInput(id, clientId);
      },
      async enqueue(id, item, handoff, userInputOptions, schedulerContinuation, assertCompanionInput) {
        const assertAuthorized = typeof userInputOptions?.assertAuthorized === 'function'
          ? userInputOptions.assertAuthorized
          : undefined;
        const validateSession = typeof userInputOptions?.validateSession === 'function'
          ? userInputOptions.validateSession
          : undefined;
        assertAuthorized?.();
        if (!handoff) item = bindSharedTaskInput(id, item, getDeviceLinkInvokeContext());
        const checkNew = deps.maintenance?.closed && coordinator.hasKnownClientId(id, item?.clientId)
          ? () => throwIpcError('PRECONDITION_FAILED', maintenanceRetryMessage)
          : deps.maintenance?.captureAdmission();
        assertLearnRevisionAvailable(id);
        assertTaskNotBeingRemoved(id);
        assertTaskAcceptsInput(id);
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
        const ssh = handoff || schedulerContinuation || caller ? undefined : currentSshEnqueue(id, item?.clientId);
        const assertSshAcceptance = () => {
          ssh?.assertBeforeAcceptance();
          ssh?.authority.assertCurrent();
        };
        const ordinaryInput = !handoff && userInputOptions !== undefined && !item?.sharedTask;
        const authorizedQuietHandoff = handoff?.[AUTHORIZED_QUIET_SESSION_HANDOFF] === true && handoff.silent === true
          && handoff.targetSessionId === id && handoff.clientId === item?.clientId && handoff.companion === false;
        const claimsRemoteAssignment = !handoff && item?.origin?.kind === 'orca';
        const generation = ordinaryInput || handoff ? coordinator.getGeneration(id) : undefined;
        const expectedClearBoundary = readExpectedClearBoundary(userInputOptions);
        let wakeAfterRouteLock = false;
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
          assertLearnRevisionAvailable(id);
          assertTaskAcceptsInput(id);
          assertDeliveryAccess?.();
          assertAuthorized?.();
          assertSharedTaskInputCurrent(id, item);
          if (closing || state.closed || admission !== state.admission
              || (generation !== undefined && !coordinator.isGenerationCurrent(id, generation))) {
            throwIpcError('PRECONDITION_FAILED', 'REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded');
          }
          assertExpectedClearBoundary(id, expectedClearBoundary);
        };
        const finishEnqueue = () => {
          if (schedulerContinuation && !coordinator.hasQueuedItemWhere(id, pending =>
            pending.clientId === item.clientId && pending.origin?.kind === 'scheduler'
              && pending.origin.runId === schedulerContinuation.origin.runId)) {
            acceptedCallbacks.discard(item.clientId);
            continuationNotQueued();
          }
          const projection = api.projection(id);
          return caller ? { ...projection, inputDeliveryVersion: 1, accepted: true } : projection;
        };
        const enqueue = async (state, routeSignal) => {
          const readOptions = handoff
            ? { forHandoff: true, ...(handoff.feishuCard && { forFeishuCard: true }), ...(handoff.privateTopic && { forPrivateTopicHandoff: true }), ...(handoff.ownPluginTask && { forOwnPluginTask: true }) }
            : validateSession
              ? { allowInactive: true }
              : ordinaryInput
                ? { forUserInput: true }
                : undefined;
          const check = () => assertAdmitted(state);
          assertAuthorized?.();
          const candidate = claimsRemoteAssignment || assertCompanionInput ? await deps.readSession(id, readOptions) : undefined;
          if (candidate !== undefined) assertAuthorized?.();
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
            await runOutsideDeviceLinkInvokeContext(() => coordinator.ensureQueueRestored(id));
            assertAdmitted(state);
            remoteAssignment.assertAccess();
          }
          if (coordinator.hasKnownClientId(id, item?.clientId)) {
            handoff?.onQueueAcceptanceStarted?.();
            await flushed(id);
            assertCurrent();
            assertAuthorized?.();
            checkCompanionPreflight();
            remoteAssignment?.assertAccess();
            return finishEnqueue();
          }
          const known = await deps.getPersistedClientIds?.(id, [item?.clientId]);
          assertCurrent();
          assertAuthorized?.();
          checkCompanionPreflight();
          remoteAssignment?.assertAccess();
          if (known?.has(item?.clientId)) {
            handoff?.onQueueAcceptanceStarted?.();
            return finishEnqueue();
          }
          check();
          const stored = candidate ?? await deps.readSession(id, readOptions);
          if (assertAuthorized) check();
          if (handoff && !stored) {
            assertCurrent();
            return { ok: false, errorCode: 'NOT_FOUND', message: 'Session does not exist' };
          }
          if (validateSession && (!stored || !validateSession(stored))) {
            return api.projection(id);
          }
          if ((handoff || ordinaryInput || assertCompanionInput) && (stored.botId || stored.source === 'bot')) {
            checkCompanion(stored);
          }
          assertSshAcceptance();
          const restore = ordinaryInput && stored.status === 'archived';
          if (restore) {
            if (!routeSignal) return NEEDS_ARCHIVE_RESTORE_LOCK;
            const group = deps.providerGroupSend?.claim(id, stored) ?? null;
            const deviceAgent = (deps.supportsDeviceAgent === true && isDeviceAgentTask(stored))
              || deps.groupDeviceMember?.(id, stored) === true;
            assertHostTaskExecutionSupported(stored, Boolean(deps.getOrca?.()), false, deviceAgent);
            await deps.getOrca?.()?.assertLocalExecution(id, stored);
            check();
            if (!group) deps.assertProviderExecutionSupported?.(id, stored.providerId, stored.sdkSessionId, stored.agentDeviceId);
          }
          assertHostProductTaskSupported(stored.source);
          await awaitPreviousWriterSnapshot(id, state, admission, check);
          const queued = composeInput(item, stored, handoff, remoteAssignment,
            !schedulerContinuation && userInputOptions?.[DEVICE_INPUT_ORIGIN] === 'local');
          if (assertCompanionInput || (stored.orcaRemoteLead && assertDeliveryAccess && item.durableDelivery === true)) {
            if (item.clientId.length > 256) throwIpcError('INVALID_PARAMS', 'Invalid clientId');
            queued.durableDelivery = true;
          }
          if (handoff && handoff.revalidatesOnAccept !== true) bindTaskActionInput(id, queued, handoff.taskActionDeliveryGuard);
          if (ssh) queued.createOpts.remoteHostId = ssh.authority.remoteHostId;
          const assertAttachmentsWrite = handoff?.assertTaskPending || assertAuthorized
            ? () => {
              handoff?.assertTaskPending?.();
              assertAuthorized?.();
            }
            : undefined;
          const prepared = await prepareAttachments(id, queued, admission, undefined, assertAttachmentsWrite);
          if (schedulerContinuation) {
            prepared.item.origin = schedulerContinuation.origin;
            if (schedulerContinuation.inheritTargetPlanMode) {
              prepared.item.createOpts.planMode = Boolean(stored.planModeEnabled);
            }
            markManualSchedulerContinuation(prepared.item);
            schedulerContinuation.onQueuedPermissions?.(prepared.item.createOpts);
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
                assertAdmitted: () => { check(); checkNew?.(); },
                signal: routeSignal,
              });
              check();
            }
            await awaitPreviousWriterSnapshot(id, state, admission, check);
            if (assertAuthorized) {
              await flushed(id);
              check();
            }
            checkNew?.();
            const guardedArrival = Boolean(assertAuthorized && !handoff && !assertCompanionInput && !caller);
            if (!guardedArrival) {
              state.lastUserActionAt = Date.now();
              const workerReport = prepared.item.origin?.kind === 'orca' && Boolean(prepared.item.orcaReportDelivery);
              if (!authorizedQuietHandoff && !workerReport) noteQuietArchiveUserAction(id);
            }
            let handoffSteerFallbackReason;
            if (handoff?.delivery === 'steer') {
              let steerTurn = null;
              const steerOutcome = await attemptHandoffSteer({
                delivery: handoff.delivery,
                silent: handoff.silent === true,
                pluginReply: Boolean(handoff.origin?.kind === 'session' && handoff.origin.pluginReply),
                expired: handoff.expiresAtMs !== undefined && Date.now() >= handoff.expiresAtMs,
                deferredUntilIdle: Boolean(deps.isWorktreeProvisioningBlocked?.(id)),
                getLiveSession: () => deps.getMaker()?.getSession(id),
                buildItem: async () => prepared.item,
                beforeSteer: async () => {
                  await handoff.taskActionDeliveryGuard();
                  check();
                },
                steerControlInput: (steerItem, expectedTurn) => {
                  steerTurn = expectedTurn;
                  return coordinator.steerControlInput(id, { item: steerItem }, expectedTurn);
                },
                steerControlInputWithOutcome: (steerItem, expectedTurn) => {
                  steerTurn = expectedTurn;
                  return coordinator.steerControlInputWithOutcome(id, { item: steerItem }, expectedTurn);
                },
              });
              if (steerOutcome.kind === 'steered') {
                accepted = true;
                handoff.onSteerAccepted?.(steerTurn);
                handoff.onQueueAcceptanceStarted?.();
                if (prepared.ownerId) attachmentOwnership.activateCurrentOwner(id, item.clientId, prepared.ownerId);
                registerPendingRemoteCleanup(state, item.clientId, prepared.allowRemoteCleanup);
                await flushed(id);
                await confirmAttachmentsDurable(id, state, item.clientId, prepared);
                commitAutoTitle?.();
                return { ok: true, wakeKind: 'steered', queuedMessageId: item.clientId };
              }
              if (steerOutcome.kind === 'queued') {
                accepted = true;
                handoff.onSteerAccepted?.(null);
                handoff.onQueueAcceptanceStarted?.();
                if (prepared.ownerId) attachmentOwnership.activateCurrentOwner(id, item.clientId, prepared.ownerId);
                registerPendingRemoteCleanup(state, item.clientId, prepared.allowRemoteCleanup);
                await flushed(id);
                if ((handoff.companion || handoff.requireDurable) && state.persistenceError) throw state.persistenceError;
                await confirmAttachmentsDurable(id, state, item.clientId, prepared);
                commitAutoTitle?.();
                return {
                  ok: true,
                  wakeKind: 'queued',
                  queuedMessageId: item.clientId,
                  steerFallbackReason: steerOutcome.steerFallbackReason,
                };
              }
              if (steerOutcome.kind === 'rejected') {
                return { ok: false, errorCode: 'PERMISSION_DENIED', message: steerOutcome.message };
              }
              handoffSteerFallbackReason = steerOutcome.steerFallbackReason;
              await awaitPreviousWriterSnapshot(id, state, admission, check);
              checkNew?.();
            }
            if (deps.isWorktreeProvisioningBlocked?.(id)) {
              coordinator.setInteractionLock(id, WORKTREE_PROVISIONING_LOCK_ID, true, { preserveOnStop: true });
            }
            if (handoff?.delivery === 'steer' && !handoffSteerFallbackReason
              && (coordinator.shouldQueueNewTurn(id) || !mayStartQueuedDispatch(id))) {
              handoffSteerFallbackReason = 'INPUT_BOUNDARY_BUSY';
            }
            pausedBeforeWrite = pauseForWrite(id);
            handoff?.onQueueAcceptanceStarted?.();
            writeStarted = true;
            if (handoff?.onFirstGroupInputAccepted) {
              releaseFirstGroupInput = acceptedCallbacks.registerOwned(item.clientId, handoff.onFirstGroupInputAccepted);
            }
            assertSshAcceptance();
            if (ssh) sshInputs.set(prepared.item.createOpts, ssh.authority);
            const guard = prepared.item[TASK_ACTION_INPUT_GUARD];
            const sequence = state.quietArchiveUserActionSequence;
            const initialQuietDispatch = handoff?.quietArchiveOnSilentComplete?.createdForSilentDispatch === true;
            if (authorizedQuietHandoff && guard && (!initialQuietDispatch || sequence === 0)) {
              const holdGeneration = profileHoldGeneration;
              const ownerStamp = deps.readOwnerStamp?.();
              quietHandoffInputs.set(guard, {
                sessionId: id,
                clientId: item.clientId,
                userActionsUnchanged: () => !closing && !ownerStopping && !profileHold && isCurrent()
                  && (ownerStamp === undefined || matchesHostIpcOwnerStamp(deps.readOwnerStamp?.(), ownerStamp))
                  && holdGeneration === profileHoldGeneration && states.get(id) === state && !state.closed
                  && state.admission === admission && coordinator.isGenerationCurrent(id, generation)
                  && state.quietArchiveUserActionSequence === sequence,
              });
            }
            if (guardedArrival) {
              const commitGuard = {
                clientId: prepared.item.clientId,
                admission,
                check,
                committed: false,
                aborted: false,
                baselineSnapshot: undefined,
                baselineOrcaReportsStopped: false,
                baselineQueuePausedByUser: false,
                previousSnapshot: state.snapshot,
                previousOrcaReportsStopped: state.orcaReportsStopped,
                previousQueuePausedByUser: state.queuePausedByUser,
                previousSnapshotWriter: state.snapshotWriter,
                previousSnapshotLease: state.snapshotLease,
              };
              commitGuards.set(id, commitGuard);
              try {
                await coordinator.enqueueDurably(
                  id,
                  prepared.item,
                  () => isCurrent() && !state.closed,
                  () => {
                    if (prepared.ownerId) attachmentOwnership.activateCurrentOwner(id, item.clientId, prepared.ownerId);
                    registerPendingRemoteCleanup(state, item.clientId, prepared.allowRemoteCleanup);
                  },
                  { beforeNewInput: check, preserveExistingRecovery: true },
                );
              } finally {
                if (commitGuards.get(id) === commitGuard) commitGuards.delete(id);
              }
              accepted = true;
              state.lastUserActionAt = Date.now();
              noteQuietArchiveUserAction(id);
            } else {
              coordinator.enqueue(id, prepared.item, {
                handoffFirstInput: handoff?.handoffFirstInput === true,
                resumeRestorePausedQueue: !!assertCompanionInput && !schedulerContinuation,
                ...(caller && queued.durableDelivery ? { deferDrain: true } : {}),
              });
              accepted = true;
              if (prepared.ownerId) attachmentOwnership.activateCurrentOwner(id, item.clientId, prepared.ownerId);
              registerPendingRemoteCleanup(state, item.clientId, prepared.allowRemoteCleanup);
              await flushed(id);
            }
            if ((remoteAssignment || handoff?.companion || handoff?.requireDurable || assertCompanionInput) && state.persistenceError) throw state.persistenceError;
            await confirmAttachmentsDurable(id, state, item.clientId, prepared);
            commitAutoTitle?.();
            if (routeSignal) wakeAfterRouteLock = true;
            else if (remoteAssignment) runOutsideDeviceLinkInvokeContext(releaseWriteGuard);
            else releaseWriteGuard();
            const projection = await finishEnqueue();
            remoteAssignment?.assertAccess();
            if (handoff && handoffSteerFallbackReason) {
              return {
                ok: true,
                wakeKind: 'queued',
                queuedMessageId: item.clientId,
                steerFallbackReason: handoffSteerFallbackReason,
              };
            }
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
        try {
          if (!handoff && !validateSession) {
            const result = await command(id, state => enqueue(state), {
              restoreQueue: !claimsRemoteAssignment,
              ...(assertAuthorized && !claimsRemoteAssignment ? { checkRestore: assertAuthorized } : {}),
            });
            if (result !== NEEDS_ARCHIVE_RESTORE_LOCK) return result;
          }
          const result = await command(id, async state => {
            assertAdmitted(state);
            const signal = inputRouteSignal(id, generation);
            let acquired = false;
            try {
              return await withSessionRouteLock(id, async () => {
                acquired = true;
                assertAdmitted(state);
                if (!handoff) return enqueue(state, signal);
                const target = await handoff.validateTarget();
                if (!target.ok) return target;
                assertAdmitted(state);
                await coordinator.ensureQueueRestored(id);
                assertAdmitted(state);
                const queued = await enqueue(state, signal);
                if (queued?.ok === false) return queued;
                if (queued?.ok === true && (queued.wakeKind || queued.steerFallbackReason || queued.queuedMessageId)) {
                  return {
                    ...target,
                    ...(queued.wakeKind ? { wakeKind: queued.wakeKind } : {}),
                    ...(queued.queuedMessageId ? { queuedMessageId: queued.queuedMessageId } : {}),
                    ...(queued.steerFallbackReason ? { steerFallbackReason: queued.steerFallbackReason } : {}),
                  };
                }
                return target;
              }, signal);
            } catch (error) {
              if (!acquired && signal.aborted) assertAdmitted(state);
              throw error;
            }
          }, {
            restoreQueue: !handoff,
            ...(assertAuthorized && !handoff ? { checkRestore: assertAuthorized } : {}),
          });
          const state = states.get(id);
          if (!wakeAfterRouteLock || !state || !isCurrent() || closing || state.closed
              || state.persistenceError || state.admission !== admission
              || !coordinator.isGenerationCurrent(id, generation)) return result;
          return handoff ? result : api.projection(id);
        } finally {
          releaseWriteGuard();
        }
      },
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
      send(id, message, createOpts, sendOpts) {
        refuseWhileHeld();
        const checkNew = deps.maintenance?.captureAdmission();
        assertLearnRevisionSendAvailable(id);
        return command(id, async () => {
          refuseWhileHeld();
          assertLearnRevisionSendAvailable(id);
          if (deps.isWorktreeProvisioningBlocked?.(id)) {
            throwIpcError('PRECONDITION_FAILED', 'Worktree is not ready yet; wait or retry worktree creation first');
          }
          try {
            return await executor.send(id, message, createOpts, sendOpts, inputRouteSignal(id), checkNew);
          } finally {
            notifyPeerBoardQueueChanged(id);
          }
        });
      },
      stop,
      abortSession,
      stopCompanion: (id, assertAuthority) => stop(id, { keepQueue: false }, undefined, assertAuthority),
      async resume(id, options) {
        if (stateFor(id).closed) return api.projection(id);
        const lease = writerAdmission?.current();
        const checkWriter = writerAdmission && captureSessionControlLease(writerAdmission, lease);
        return command(id, async (state, admission) => {
          checkWriter?.();
          refuseWhileHeld();
          await state.aborting?.catch(error => { if (executor.isRunning(id)) throw error; });
          await executor.retryPersistence(id);
          if (executor.pendingExclusiveSettlement(id)) {
            await settleAndWake(id);
            const pending = executor.pendingExclusiveSettlement(id);
            if (pending) {
              throwIpcError('PRECONDITION_FAILED', `The previous ${pending.exclusiveKind} turn has not settled`);
            }
          }
          if (state.persistenceError && checkWriter && state.snapshotWriter && (state.invalidatedEdit || state.snapshotLease !== lease)) {
            const previousWrite = state.writing;
            await previousWrite.catch(() => {});
            const check = () => {
              checkWriter();
              assertCurrent();
              refuseWhileHeld();
              if (closing || state.closed || state.admission !== admission || state.writing !== previousWrite || state.pendingSnapshotWrites) {
                throw new Error('Queue recovery superseded');
              }
            };
            let uncommittedEdits = [];
            await coordinator.reloadCommittedQueue(id, check, snapshot => {
              forgetDocumentLocks(id);
              state.pendingRemoteCleanups.clear();
              uncommittedEdits = state.pendingEditSettlements.splice(0);
              state.snapshot = Array.isArray(snapshot) ? snapshot : snapshot.items;
              state.orcaReportsStopped = snapshot.orcaReportsStopped === true;
              state.queuePausedByUser = snapshot.queuePausedByUser === true;
              state.invalidatedEdit = false;
              state.snapshotWriter = checkWriter;
              state.snapshotLease = lease;
              state.writing = Promise.resolve();
            });
            await reconcilePendingEditSettlements(id, state, uncommittedEdits);
          } else if (state.persistenceError) {
            checkWriter?.();
            await persist(id, state.snapshot, state.orcaReportsStopped, state.queuePausedByUser);
          }
          await flushed(id);
          if (state.admission !== admission) throw new Error('input cancelled before acceptance');
          checkWriter?.();
          state.persistenceError = null;
          await reconcilePendingEditSettlements(id, state, state.pendingEditSettlements.splice(0));
          for (const queuedItem of state.snapshot) {
            if (!queuedItem?.clientId) continue;
            flushPendingRemoteCleanups(state, queuedItem.clientId);
            await attachmentOwnership.markDurable(id, queuedItem.clientId);
            await attachmentOwnership.discardSuperseded(id, queuedItem.clientId);
          }
          if (state.pendingRemoteCleanups.size > 0) {
            const remainingIds = [...state.pendingRemoteCleanups.keys()];
            const steeringIds = new Set(coordinator.getProjection(id).steeringQueueClientIds);
            const persistedIds = (await deps.getPersistedClientIds?.(id, remainingIds)) ?? new Set();
            for (const clientId of remainingIds) {
              if (!steeringIds.has(clientId) && !persistedIds.has(clientId)) continue;
              flushPendingRemoteCleanups(state, clientId);
              await attachmentOwnership.markDurable(id, clientId);
            }
          }
          if (
            Boolean((deps.isOrcaPeerCollabEnabled ?? isOrcaPeerCollabEnabled)())
            && !executor.isRunning(id)
            && isKnownOrcaWorkerSession(id)
            && coordinator.isQueuePaused(id)
            && options?.resumeExecution !== false
            && getManualInterrupt(id)?.reason === 'input_stop'
          ) {
            clearManualInterrupt(id);
          }
          coordinator.resume(id);
          if (options?.resumeExecution !== false) unpause(id);
          return api.projection(id);
        });
      },
      retryLastError: (id, opts) => command(id, async (state, admission) => {
        refuseWhileHeld();
        const expectedTailRecoveryId = requireTailRecoveryGuard(opts);
        if (expectedTailRecoveryId !== undefined && stateFor(id).persistenceError) return api.projection(id);
        const confirmedRecoveryClientId = typeof opts?.confirmedRecoveryClientId === 'string' && opts.confirmedRecoveryClientId.trim().length > 0
          ? opts.confirmedRecoveryClientId.trim() : undefined;
        const dismiss = captureErrorDismissal(id, expectedTailRecoveryId, state, admission);
        const projection = await coordinator.retryLastError(id, undefined, undefined, {
          ownerConfirmed: opts?.ownerConfirmed === true && Boolean(confirmedRecoveryClientId),
          confirmedRecoveryClientId,
          expectedTailRecoveryId,
          ...(expectedTailRecoveryId === undefined ? {} : { tailRecoveryVisible: () => !stateFor(id).persistenceError }),
        });
        if (dismiss && projection.error === null && projection.recovery === null) void dismiss();
        return project(projection);
      }),
      async clearError(id, opts) {
        let dismiss;
        const projection = await command(id, (state, admission) => {
          const expectedTailRecoveryId = requireTailRecoveryGuard(opts);
          if (expectedTailRecoveryId !== undefined && state.persistenceError) return api.projection(id);
          dismiss = captureErrorDismissal(id, expectedTailRecoveryId, state, admission);
          return project(coordinator.clearError(id, { expectedTailRecoveryId }));
        });
        await dismiss?.();
        return projection;
      },
      steer(id, item, control, options) {
        if (!control?.handoff) item = bindSharedTaskInput(id, item, getDeviceLinkInvokeContext());
        const checkNew = deps.maintenance?.captureAdmission();
        assertLearnRevisionAvailable(id);
        const expectedClearBoundary = readExpectedClearBoundary(options);
        const entryGeneration = coordinator.getGeneration(id);
        const entryStopSignal = coordinator.getInputAbortSignal(id, entryGeneration);
        const steerOptions = {
          ...(options?.removeFromQueue === true ? { removeFromQueue: true } : {}),
          ...(options?.touchUserSend === true ? { touchUserSend: true } : {}),
        };
        return command(id, async (state, admission) => {
          const assertSteerReady = () => {
            assertCurrent();
            if (closing || state.closed || state.admission !== admission
                || !coordinator.isGenerationCurrent(id, entryGeneration)
                || entryStopSignal.aborted) {
              throw new Error('input cancelled before acceptance');
            }
            refuseWhileHeld();
            assertLearnRevisionAvailable(id);
            assertTaskAcceptsInput(id);
            assertExpectedClearBoundary(id, expectedClearBoundary);
          };
          assertSteerReady();
          if (deps.isWorktreeProvisioningBlocked?.(id)) {
            throwIpcError('PRECONDITION_FAILED', 'Worktree is not ready yet; wait or retry worktree creation first');
          }
          const steersStoredRow = steerOptions.removeFromQueue === true;
          const storedRow = () => coordinator.getQueueControlSnapshot(id).pendingQueue.find(row => row.clientId === item.clientId);
          const entryRow = steersStoredRow ? storedRow() : undefined;
          const entryRowText = entryRow?.text;
          const stored = await deps.readSession(id);
          assertSteerReady();
          if (stored.remoteHostId) assertHostTaskExecutionSupported(stored);
          if (!steersStoredRow) {
            assertInputClientId(item);
            if (isUncertainIsolatedQueueItem(storedRow()) || coordinator.hasUncertainPeerDeliveryRecovery(id, item.clientId)) return false;
            if (await steerWasReceived(id, item.clientId)) {
              await control?.beforeMutation?.();
              assertSteerReady();
              assertSharedTaskInputCurrent(id, item);
              return true;
            }
            assertSteerReady();
          }
          const composed = composeInput(item, stored, control?.handoff, undefined, options?.[DEVICE_INPUT_ORIGIN] === 'local');
          const missingRowDelivered = async () => {
            if (coordinator.getProjection(id).steeringQueueClientIds.includes(item.clientId)) return true;
            if (deps.readPersistedInputReceipts) {
              const receipts = await deps.readPersistedInputReceipts(id, [item.clientId]);
              return receipts?.get(item.clientId) === 'accepted';
            }
            return (await deps.getPersistedClientIds?.(id, [item.clientId]))?.has(item.clientId) === true;
          };
          if (steersStoredRow) {
            await awaitPreviousWriterSnapshot(id, state, admission, assertSteerReady);
            assertSteerReady();
          }
          const row = steersStoredRow ? storedRow() : undefined;
          const rowSteerable = () => Boolean(row)
            && storedRow() === row
            && (!entryRow || (row === entryRow && row.text === entryRowText))
            && !coordinator.getProjection(id).queueEditLocks.includes(item.clientId);
          if (steersStoredRow) {
            if (!row) return missingRowDelivered();
            if (entryRow && (row !== entryRow || row.text !== entryRowText)) return false;
            if (!canSteerStoredRow(row) || !rowSteerable()) return false;
            await coordinatorDeps.assertQueuedOrcaAuthority(id, row);
            await awaitPreviousWriterSnapshot(id, state, admission, assertSteerReady);
            assertSteerReady();
            if (row.origin?.kind === 'orca') steerOptions.beforeMutation = () => coordinatorDeps.assertQueuedOrcaAuthority(id, row);
          }
          const prepared = steersStoredRow ? { item: composed, ownerId: null } : await prepareAttachments(id, composed, admission);
          let ownerActivated = false;
          let previous = null;
          let accepted = false;
          try {
            assertSteerReady();
            if (control?.taskActionDeliveryGuard) bindTaskActionInput(id, prepared.item, control.taskActionDeliveryGuard);
            const commitAutoTitle = deps.prepareDeviceLinkAutoTitle?.(id, row ?? prepared.item);
            if (prepared.ownerId) {
              previous = attachmentOwnership.activateCurrentOwner(id, item.clientId, prepared.ownerId);
              ownerActivated = true;
            }
            await control?.beforeMutation?.();
            assertSteerReady();
            if (steersStoredRow) {
              await awaitPreviousWriterSnapshot(id, state, admission, assertSteerReady);
              assertSteerReady();
              if (!rowSteerable()) return storedRow() ? false : await missingRowDelivered();
            }
            checkNew?.();
            noteQuietArchiveUserAction(id);
            accepted = await coordinator.steer(id, prepared.item, control?.expectedTurn ? {
              expectedTurnSession: control.expectedTurn.session,
              expectedTurnGeneration: control.expectedTurn.turnGeneration,
              beforeMutation: control.beforeMutation,
              touchUserSend: true,
              fallbackToTurn: false,
            } : Object.keys(steerOptions).length > 0 ? steerOptions : undefined);
            if (accepted) {
              registerPendingRemoteCleanup(state, item.clientId, prepared.allowRemoteCleanup);
              await flushed(id);
              await confirmAttachmentsDurable(id, state, item.clientId, prepared);
              commitAutoTitle?.();
            }
            return accepted;
          } finally {
            if (!accepted && prepared.ownerId) {
              if (ownerActivated) attachmentOwnership.restoreCurrentOwner(id, item.clientId, previous);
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
              (deps.supportsDeviceAgent === true && isDeviceAgentTask(row)) || deps.groupDeviceMember?.(id, row) === true);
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
        return command(id, async (state, admission) => {
          if (!clientId.trim() || clientId.length > 256) throwIpcError('INVALID_PARAMS', 'Invalid clientId');
          refuseWhileHeld();
          const row = await deps.readSession(id, { allowInactive: true });
          if (!supportsInputDelivery(row)) throwIpcError('UNSUPPORTED_CAPABILITY', 'Input delivery cancellation is unavailable for this task');
          caller?.assertInputDeliveryAccess?.();
          await coordinator.ensureQueueRestored(id);
          await awaitPreviousWriterSnapshot(id, state, admission);
          assertCurrent();
          caller?.assertInputDeliveryAccess?.();
          refuseWhileHeld();
          assertExpectedClearBoundary(id, expectedClearBoundary);
          const before = api.projection(id);
          if (before.steeringQueueClientIds.includes(clientId)
              || coordinator.isInFlightPeerSteer(id, clientId)
              || (!before.pendingQueue.some(item => item.clientId === clientId) && coordinator.hasKnownClientId(id, clientId))) {
            return { ...before, inputDeliveryCancelled: false };
          }
          const pausedForCancellation = pauseForWrite(id);
          try {
            const cancellation = saveCancelledInputDelivery(id, clientId);
            removeInput();
            const cancelled = await cancellation;
            await flushed(id);
            caller?.assertInputDeliveryAccess?.();
            return { ...api.projection(id), inputDeliveryCancelled: cancelled };
          } finally {
            releaseWritePause(id, pausedForCancellation, { resume: !stateFor(id).persistenceError });
          }
        }, { restoreQueue: false });
      },
      async updateText(id, clientId, text, opts, expectedHost = undefined, request = undefined, sessionRefs = undefined) {
        const checkWriter = captureQueueWriter(request);
        coordinator.assertQueueEditHost(expectedHost);
        if (typeof text !== 'string') throwIpcError('INVALID_PARAMS', 'newText required');
        const remote = isDeviceLinkInvoke();
        const source = readDeviceLinkInvokeSourceDevice();
        const mobile = isMobileControllerInvoke();
        const sessionRefDevices = sanitizeSessionRefDevices(opts?.sessionRefDevices);
        const boundary = parseControlBoundary(id, opts);
        const assertWriteBoundary = (phase = 'prepare') => {
          checkWriter?.();
          coordinator.assertQueueEditHost(expectedHost);
          assertEditBoundary(id, boundary, phase);
          assertLearnRevisionAvailable(id);
        };
        const checkRestore = request ? () => assertLocalQueueEditAdmitted(id, () => assertWriteBoundary('restore')) : undefined;
        return mutate(id, async (state, admission) => {
          const assertBoundary = () => {
            assertWriteBoundary();
            if (closing || state.closed || state.admission !== admission) throw new Error('input cancelled before acceptance');
          };
          const assertEditAdmitted = request ? () => assertLocalQueueEditAdmitted(id, assertBoundary) : assertBoundary;
          assertEditAdmitted();
          if (request) await prepareLocalQueueEdit(id, deps.readSession, assertBoundary);
          const edit = () => coordinator.updateText(id, clientId, text, request ? sessionRefs : undefined, undefined, remote,
            (updated, previous) => {
              const stamped = remote
                ? stampTrustedDeviceLinkQueuedOrigin(
                    stampTrustedDesktopQueuedOrigin(stampMobileClientOrigin(updated, mobile), true, { preserveSemanticOrigin: true }),
                    true,
                    source,
                  )
                : request ? stampLocalQueuedTextEdit(updated) : updated;
              const rebind = getDeviceLinkInvokeContext()?.sharedTask ? undefined : taskActionInputEditGuard(id, previous);
              if (rebind) {
                const generation = coordinator.getGeneration(id);
                bindTaskActionInput(id, stamped, preserveLocalTaskActionDeliveryGuard(async () => {
                  if (closing || !isCurrent() || !coordinator.isGenerationCurrent(id, generation)) {
                    throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
                  }
                  await rebind();
                }, rebind));
              }
              return stamped;
            }, sessionRefDevices);
          return request ? applyEdit(id, assertEditAdmitted, assertWriteBoundary, edit) : edit();
        }, boundary, false, checkRestore && { checkRestore });
      },
      updateContent(id, clientId, item, expectedHost = undefined, request = undefined) {
        const checkWriter = captureQueueWriter(request);
        coordinator.assertQueueEditHost(expectedHost);
        const remote = isDeviceLinkInvoke();
        const source = readDeviceLinkInvokeSourceDevice();
        const mobile = isMobileControllerInvoke();
        const boundary = parseControlBoundary(id, request?.boundary);
        const assertWriteBoundary = (phase = 'prepare') => {
          checkWriter?.();
          coordinator.assertQueueEditHost(expectedHost);
          assertEditBoundary(id, boundary, phase);
        };
        const checkRestore = request ? () => assertLocalQueueEditAdmitted(id, assertWriteBoundary) : undefined;
        return command(id, async (state, admission) => {
          const assertBoundary = () => {
            assertWriteBoundary();
            if (closing || state.closed || state.admission !== admission) throw new Error('input cancelled before acceptance');
          };
          const assertEditAdmitted = request
            ? () => assertLocalQueueEditAdmitted(id, assertBoundary)
            : assertBoundary;
          await awaitPreviousWriterSnapshot(id, state, admission);
          assertEditAdmitted();
          let stored;
          if (request) {
            stored = await prepareLocalQueueEdit(id, deps.readSession, assertBoundary);
          }
          const old = coordinator.getProjection(id).pendingQueue.find(row => row.clientId === clientId);
          if (!old) return api.projection(id);
          if (!request) {
            stored = await deps.readSession(id);
            assertEditAdmitted();
          }
          const edited = resolveRestoredAttachmentRefs(old, { ...(request ? queueEditBase(old) : old), ...item, clientId,
            persistedContent: item.persistedContent ?? item.text ?? old.persistedContent });
          const remoteHostId = stored.remoteHostId || old.createOpts.remoteHostId;
          if (remoteHostId) assertSshInputFields(edited);
          const composed = composeInput(edited, stored);
          const prepared = await prepareAttachments(
            id,
            composed,
            admission,
            remoteHostId ? { old, remoteHostId } : undefined,
            request ? assertEditAdmitted : checkWriter,
            attachments?.collectRefs(old),
          );
          let accepted = false;
          let pausedBeforeWrite;
          try {
            await awaitPreviousWriterSnapshot(id, state, admission, request ? assertEditAdmitted : undefined);
            assertEditAdmitted();
            pausedBeforeWrite = pauseForWrite(id);
            const edit = () => coordinator.updateContentWithResult(id, clientId, prepared.item, (updated, previous) => {
              const stamped = remote
                ? stampTrustedDeviceLinkQueuedOrigin(
                    stampTrustedDesktopQueuedOrigin(stampMobileClientOrigin(updated, mobile), true, { preserveSemanticOrigin: true }),
                    true,
                    source,
                  )
                : updated;
              const rebind = getDeviceLinkInvokeContext()?.sharedTask ? undefined : taskActionInputEditGuard(id, previous);
              if (rebind) {
                const generation = coordinator.getGeneration(id);
                bindTaskActionInput(id, stamped, preserveLocalTaskActionDeliveryGuard(async () => {
                  if (closing || !isCurrent() || !coordinator.isGenerationCurrent(id, generation)) {
                    throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
                  }
                  await rebind();
                }, rebind));
              }
              return stamped;
            }, item.attachmentEditApproval);
            const result = request ? applyEdit(id, assertEditAdmitted, assertWriteBoundary, edit) : edit();
            const ownWrite = result.updated ? state.writing : null;
            if (ownWrite) {
              try {
                await ownWrite;
              } catch (error) {
                if (!state.deleted) {
                  if (!state.invalidatedEdit) {
                    accepted = true;
                    state.pendingEditSettlements.push({
                      clientId,
                      ownerId: prepared.ownerId,
                      item: prepared.item,
                      ownedRefs: prepared.ownedRefs,
                      allowRemoteCleanup: prepared.allowRemoteCleanup,
                    });
                  }
                  throw error;
                }
              }
              if (!state.deleted) {
                accepted = true;
                const refs = attachments?.collectRefs(prepared.item) ?? new Set();
                const survivor = attachmentOwnership.retainReferencedOwners(id, clientId, prepared.ownerId, ref => refs.has(ref));
                if (survivor) attachmentOwnership.activateCurrentOwner(id, clientId, survivor);
                else attachmentOwnership.restoreCurrentOwner(id, clientId, null);
                afterSnapshot(id, () => attachmentOwnership.discardSuperseded(id, clientId));
                prepared.allowRemoteCleanup?.();
                flushPendingRemoteCleanups(state, clientId);
                if (survivor || prepared.ownerId) {
                  await attachmentOwnership.markDurable(id, clientId, survivor ?? prepared.ownerId);
                }
              }
            }
            await flushed(id);
            return api.projection(id);
          } finally {
            if (pausedBeforeWrite !== undefined)
              releaseWritePause(id, pausedBeforeWrite, { resume: !stateFor(id).persistenceError });
            if (!accepted && prepared.ownerId) await attachmentOwnership.discardSpecific(id, clientId, prepared.ownerId);
          }
        }, checkRestore && { checkRestore });
      },
      acquirePendingEdit(id, clientId, holder, expected) {
        if (!deps.persistQueueSnapshot || !deps.loadQueueSnapshot) throw new Error('Queue edit persistence unavailable');
        return command(id, async (state, admission) => {
          await awaitPreviousWriterSnapshot(id, state, admission);
          refuseWhileHeld();
          return coordinator.acquirePendingEdit(id, clientId, holder, expected);
        });
      },
      confirmPendingEdit(id, clientId, handle, savedText) {
        return command(id, async (state, admission) => {
          await awaitPreviousWriterSnapshot(id, state, admission);
          refuseWhileHeld();
          return coordinator.confirmPendingEdit(id, clientId, handle, savedText);
        });
      },
      moveLocal(id, clientId, index, opts, check) {
        const anchor = requireQueueMoveAnchor(opts);
        return editLocalQueue(id, opts, check, () => coordinator.move(id, clientId, index, anchor));
      },
      mergeLocal(id, clientIds, opts, check) {
        return editLocalQueue(id, opts, check, () => coordinator.mergeManualQueue(id, clientIds));
      },
      async move(id, clientId, index, options) {
        const anchor = requireQueueMoveAnchor(options);
        return mutate(id, () => coordinator.move(id, clientId, index, anchor), parseControlBoundary(id, options));
      },
      async setHold(id, clientId, options) {
        const releaseClientId = clientId === null ? requireQueueHoldReleaseClientId(options) : undefined;
        const expected = readExpectedClearBoundary(options);
        const assertAuthorized = options?.assertAuthorized;
        await assertAuthorized?.();
        return mutate(id, async () => {
          await assertAuthorized?.();
          assertExpectedClearBoundary(id, expected);
          return clientId === null ? coordinator.releaseHold(id, releaseClientId) : coordinator.hold(id, clientId);
        });
      },
      setExpandedLocal(id, expanded, opts, check) {
        const boundary = parseControlBoundary(id, opts);
        return command(id, () => {
          check();
          assertControlBoundary(id, boundary);
          return project(coordinator.setExpanded(id, expanded));
        }, { checkRestore: check });
      },
      setExpanded: (id, expanded) => command(id, () => project(coordinator.setExpanded(id, expanded))),
      setDocumentPanelLock(id, lifetime, locked) {
        const lease = writerAdmission?.current();
        const checkWriter = captureSessionControlLease(writerAdmission, lease);
        const boundary = parseControlBoundary(id);
        return command(id, () => {
          checkWriter();
          assertEditBoundary(id, boundary);
          const clearedAt = coordinator.getClearBoundaryMs(id);
          panelLockHolders.change(id, lease, clearedAt, lifetime, locked, () =>
            !closing && isCurrent() && !stateFor(id).closed && coordinator.getClearBoundaryMs(id) === clearedAt, value => {
            setInteractionLock(id, 'pending-queue-panel', value);
          });
          return project(coordinator.getProjection(id));
        });
      },
      setInteractionLock(id, lock, locked, request = undefined) {
        const checkWriter = captureQueueWriter(request);
        return command(id, () => {
          checkWriter?.();
          if (lock === WORKTREE_PROVISIONING_LOCK_ID) {
            throwIpcError('PRECONDITION_FAILED', 'Worktree provisioning lock is managed by the host');
          }
          if (request) return changeDocumentLock(id, 'interaction', lock, locked, request.lifetime);
          return project(setInteractionLock(id, lock, locked));
        });
      },
      setWorktreeProvisioningLock: (id, locked) => {
        setInteractionLock(
          id,
          WORKTREE_PROVISIONING_LOCK_ID,
          locked,
          locked ? { preserveOnStop: true } : undefined,
        );
      },
      updateQueuedWorkingDir: (id, workingDir) => coordinator.updateQueuedWorkingDir(id, workingDir),
      setEditLock(id, clientId, locked, opts, request = undefined) {
        const checkWriter = captureQueueWriter(request);
        const boundary = parseControlBoundary(id, opts);
        return command(id, () => {
          refuseWhileHeld();
          assertControlBoundary(id, boundary);
          checkWriter?.();
          if (request) return changeDocumentLock(id, 'edit', clientId, locked, request.lifetime);
          return project(coordinator.setEditLock(id, clientId, locked, opts));
        });
      },
      clearSession(id, clearedAt, request = undefined) {
        const check = captureQueueWriter(request);
        if (!check) return stop(id, { keepQueue: false });
        const explicitAt = typeof clearedAt === 'string' ? Date.parse(clearedAt) : undefined;
        if (clearedAt !== undefined && (!Number.isFinite(explicitAt) || explicitAt < 0)) {
          throwIpcError('INVALID_PARAMS', 'clearedAt must be an ISO timestamp');
        }
        const controller = getDeviceLinkInvokeContext();
        if (controller && !controller.controllerDeviceId) throwIpcError('INVALID_PARAMS', 'Missing clear request controller');
        const ownerStamp = deps.readOwnerStamp?.();
        const holdGeneration = profileHoldGeneration;
        const assertClearAuthority = () => {
          check();
          assertCurrent();
          refuseWhileHeld();
          if (holdGeneration !== profileHoldGeneration) throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
          if (ownerStamp !== undefined && !matchesHostIpcOwnerStamp(deps.readOwnerStamp?.(), ownerStamp)) {
            throwIpcError('PRECONDITION_FAILED', 'Host clear owner changed');
          }
        };
        const commit = captureSessionClearCommit(id, assertClearAuthority);
        if (controller?.sharedTask) {
          const previous = sharedClearChains.get(id) ?? Promise.resolve();
          const run = previous.then(async () => {
            const requested = resolveClearSessionBoundary({ clearedAt, isRemoteInvoke: true });
            const request = {
              at: typeof requested === 'number' ? requested : explicitAt,
              explicitAt, controllerId: controller.controllerDeviceId, liveBoundary: coordinator.getClearBoundaryMs(id),
            };
            if (explicitAt !== undefined && !commit(request, 'controller-only').applied) return api.projection(id);
            return stop(id, { keepQueue: true }, undefined, assertClearAuthority,
              () => coordinatorDeps.abortSession(id, assertClearAuthority));
          });
          const settled = run.then(() => {}, () => {});
          sharedClearChains.set(id, settled);
          settled.then(() => { if (sharedClearChains.get(id) === settled) sharedClearChains.delete(id); });
          return run;
        }
        return command(id, async (state, admission) => {
          await flushed(id);
          const assertAdmission = () => {
            if (closing || state.closed || state.admission !== admission) throw new Error('input cancelled before clear');
            assertTaskNotBeingRemoved(id);
          };
          assertAdmission();
          const requested = resolveClearSessionBoundary({ clearedAt, isRemoteInvoke: !!controller });
          const request = {
            at: typeof requested === 'number' ? requested : explicitAt,
            explicitAt, controllerId: controller?.controllerDeviceId, liveBoundary: coordinator.getClearBoundaryMs(id),
          };
          assertClearAuthority();
          const preview = commit(request, 'preview');
          if (!preview.applied) {
            coordinator.observeClearBoundary(id, preview.boundary);
            return api.projection(id);
          }
          const releaseClear = tryBeginSessionWrite(id, 'clear');
          if (!releaseClear) throwIpcError('PRECONDITION_FAILED', 'COMPANION_HOME_CHANGING');
          const pausedBeforeWrite = pauseForWrite(id);
          try {
            noteQuietArchiveUserAction(id);
            turnNotificationRegistry.onUserAction(id);
            await abortSession(id, () => { assertAdmission(); assertClearAuthority(); });
            await flushed(id);
            assertAdmission();
            assertClearAuthority();
            if (liveSessionOf(id)?.isTurnRunning?.()) {
              throwIpcError('PRECONDITION_FAILED', 'Session turn has not stopped');
            }
            const { applied, boundary, goalCleared } = commit({ ...request, liveBoundary: coordinator.getClearBoundaryMs(id) });
            if (!applied) {
              coordinator.observeClearBoundary(id, boundary);
              return api.projection(id);
            }
            deps.pendingHandoff?.sealClearBoundary(id);
            forgetDocumentLocks(id);
            state.pendingRemoteCleanups.clear();
            state.pendingEditSettlements.length = 0;
            state.admission++;
            coordinator.clearSession(id, boundary);
            liveSessionOf(id)?.dismissAsyncQuestionsForUserInput?.();
            deps.interactions?.dismissAsyncQuestionsForSession?.(id, 'session_cleared');
            deps.onSessionCleared?.(id, boundary);
            if (goalCleared) {
              deps.hub?.publish({
                type: 'plugin_push',
                channel: MAKER_PUSH.GOAL_STATUS_CHANGED,
                payload: { sessionId: id, goal: null },
                ...(ownerStamp !== undefined ? { ownerStamp } : {}),
              });
            }
            holdIfHeld(id);
            await flushed(id);
            return api.projection(id);
          } finally {
            releaseClear();
            releaseWritePause(id, pausedBeforeWrite, { resume: !state.persistenceError });
          }
        });
      },
      acceptedInputProvenance: id => coordinator.getAcceptedInputProvenance(id),
      readAutoReviewHistory: id => executor.readAutoReviewHistory(id),
      activeInputClientIds: id => coordinator.getActiveInputClientIds(id),
      isActiveInputAccountScoped: id => !isSharedGuestTurnActive(id) && coordinator.isActiveInputAccountScoped(id),
      hasQueuedWorkerUserInput: id => coordinator.hasQueuedWorkerUserInput(id),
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
      async hasKnownInput(id, clientId) {
        await coordinator.ensureQueueRestored(id);
        await flushed(id);
        assertCurrent();
        if (
          coordinator.hasKnownClientId(id, clientId) ||
          coordinator.hasQueuedItemWhere(id, () => true, { includeRecovery: true }) ||
          executor.isRunning(id) ||
          deps.getMaker?.()?.getSession(id)?.isTurnRunning?.() === true
        ) return true;
        if (deps.hasAnyPersistedMessage) {
          const persisted = (await deps.hasAnyPersistedMessage(id)) === true;
          assertCurrent();
          return persisted;
        }
        const persisted = (await deps.getPersistedClientIds?.(id, [clientId]))?.has(clientId) === true;
        assertCurrent();
        return persisted;
      },
      whenTurnErrorPersisted: (id, persistId) => executor.whenTurnErrorPersisted?.(id, persistId) ?? Promise.resolve(),
      getHistoryToolName: (id, toolUseId) => executor.getHistoryToolName?.(id, toolUseId) ?? '',
      hasPendingQueuedWork: id => coordinator.hasPendingQueuedWork(id),
      hasQueuedItems: id => coordinator.hasQueuedItemWhere(id, () => true, { includeRecovery: true }),
      hasActiveTurn: id => coordinator.hasActiveTurn(id),
      onSessionArchived: id => {
        autoResume.resetForExplicitStop(id);
        coordinator.onSessionArchived(id);
      },
      resetAutoResumeForExplicitStop: id => autoResume.resetForExplicitStop(id),
      pauseGoalForExplicitStop: pauseGoalForStop,
      async disposeSession(id, options) {
        assertCurrent();
        forgetDocumentLocks(id);
        const state = stateFor(id);
        state.closed = true;
        if (options?.deleted) {
          state.deleted = true;
          cancelPendingAdmission(state);
          state.pendingRemoteCleanups.clear();
          state.pendingEditSettlements.length = 0;
          state.snapshot = [];
          state.orcaReportsStopped = false;
          state.persistenceError = null;
          autoResume.resetForExplicitStop(id);
          coordinator.clearSession(id);
          coordinator.onSessionClosed(id);
          groupRecovery?.onSessionClosed?.(id);
          const close = executor.close(id, undefined, { deleted: true }).then(() => attachments?.closeSession(id));
          await Promise.all([close, state.commands.catch(() => {}), flushed(id)]);
          return;
        }
        await stop(id);
        state.pendingRemoteCleanups.clear();
        state.pendingEditSettlements.length = 0;
        coordinator.clearSession(id);
        coordinator.onSessionClosed(id);
        groupRecovery?.onSessionClosed?.(id);
        await executor.close(id);
        await attachments?.closeSession(id);
        await flushed(id);
      },
      startIdleRelease: () => { if (!closing) idleRelease?.start(); },
      holdKnownTasks() {
        routeStartup.abort(holdError(profileHold.reason));
        coordinator.disposeRemoteStartupRecoveries();
        for (const id of states.keys()) holdTaskForProfile(coordinator, id);
        deps.holdTurnSettlements?.(states.keys());
      },
      maintenanceTurns(liveIds) {
        const ids = new Set(liveIds);
        for (const id of states.keys()) {
          if (executor.isRunning(id) || executor.isRecovering(id) || executor.pendingExclusiveSettlement(id)
              || coordinator.hasClaimedWorkForMaintenance(id)) ids.add(id);
        }
        const names = new Map();
        for (const id of ids) {
          const name = sanitizeSourceName(coordinator.getActiveOwnerInputDevice(id)?.name);
          if (name) names.set(name, (names.get(name) ?? 0) + 1);
        }
        return { count: ids.size, devices: [...names].map(([name, count]) => ({ name, count })) };
      },
      maintenanceWrites() {
        for (const [id, state] of states) {
          if (state.persistenceError || ((coordinator.hasPendingQueuedWork(id) || coordinator.getUncertainPeerSteerClientIds(id).length > 0)
              && (!deps.persistQueueSnapshot || !deps.loadQueueSnapshot))) return null;
        }
        return maintenanceWork.size;
      },
      wakeAfterMaintenance() {
        if (closing || profileHold || ownerStopping || !isCurrent()) return;
        for (const id of states.keys()) coordinator.wakeSession(id, 'maintenance-deferred');
      },
      hasRunningTurns: () => [...states.keys()].some(id => executor.isRunning(id) || executor.isRecovering(id)),
      listRunningTurnSessionIds: () => [...states.keys()].filter(id => executor.isRunning(id) || executor.isRecovering(id)),
      listSessionsPreparingHandoffFirstInput: () => coordinator.listSessionsPreparingHandoffFirstInput(),
      scanIdleRelease: async () => { await idleRelease?.scanNow(); },
      beginStop() {
        closing = true;
        directAbort.dispose();
        turnNotificationRegistry.clearAll();
        coordinator.disposeRemoteStartupRecoveries();
        routeStartup.abort(createIpcError('PRECONDITION_FAILED', 'Host account changed; runtime selection was not changed'));
        try { groupRecovery?.onRuntimeStop?.(); }
        catch (error) { settlementLog.warn('group recovery runtime stop failed', { error: errorText(error) }); }
      },
      async notifyGroupRecoveryReady() {
        try { await groupRecovery?.onRuntimeReady?.(); }
        catch (error) { settlementLog.warn('group recovery runtime ready failed', { error: errorText(error) }); }
      },
      settleAndWake, retryTurnSettlement,
      canSettleTurnControls: () => !ownerStopping && !closing && profileHold === null,
      restoreOrcaReportQueue: id => command(id, () => {}),
      ensureQueueRestored: id => command(id, () => {}),
      resumeRestoredQueueForStartup(id, options = undefined) {
        if (!options) {
          return !ownerStopping && !closing && profileHold === null && coordinator.resumeRestoredQueueForStartup(id);
        }
        const check = typeof options.assertAuthorized === 'function' ? options.assertAuthorized : undefined;
        const validateSession = typeof options.validateSession === 'function' ? options.validateSession : undefined;
        check?.();
        return command(id, async (state, admission) => {
          const runResume = async () => {
            check?.();
            refuseWhileHeld();
            assertTaskAcceptsInput(id);
            if (ownerStopping || closing || profileHold !== null || state.closed || state.admission !== admission) {
              return 'blocked';
            }
            if (validateSession) {
              const stored = await deps.readSession(id, { allowInactive: true });
              assertCurrent();
              check?.();
              refuseWhileHeld();
              assertTaskAcceptsInput(id);
              if (ownerStopping || closing || profileHold !== null || state.closed || state.admission !== admission) {
                return 'blocked';
              }
              if (!stored || !validateSession(stored)) return 'blocked';
            }
            const projection = api.projection(id);
            if (
              options.onlyClientId &&
              !(projection.pendingQueue.length === 1 && projection.pendingQueue[0].clientId === options.onlyClientId)
            ) {
              return 'noop';
            }
            return coordinator.resumeRestoredQueueForStartup(id) ? 'resumed' : 'noop';
          };
          if (!validateSession) return runResume();
          const signal = inputRouteSignal(id);
          let acquired = false;
          try {
            return await withSessionRouteLock(id, async () => {
              acquired = true;
              return runResume();
            }, signal);
          } catch (error) {
            if (!acquired && signal.aborted) {
              assertCurrent();
              check?.();
              return 'blocked';
            }
            throw error;
          }
        }, check ? { checkRestore: check } : undefined);
      },
      async resumeStartupScheduledContinuation(id, item, isCurrent, enqueue) {
        if (!deps.resumeInterruptedScheduleRun) return null;
        return deps.resumeInterruptedScheduleRun(id, async req => {
          if (req.sessionId !== id) throw new Error('Interrupted schedule target changed');
          const stored = req.inheritTargetPlanMode ? await deps.readSession(id) : null;
          req.signal?.throwIfAborted();
          if (!isCurrent()) throw new Error('Startup continuation was superseded');
          const continuation = markManualSchedulerContinuation({
            ...item,
            origin: req.origin,
            createOpts: { ...item.createOpts, ...(stored ? { planMode: stored.planModeEnabled === true } : {}) },
          });
          req.onQueuedPermissions?.(continuation.createOpts);
          scheduleBridge.trackPrompt(continuation.clientId, req);
          const removeAccepted = acceptedCallbacks.registerOwned(continuation.clientId, () => req.onAccepted({
            permissionMode: continuation.createOpts.permissionMode,
            planMode: continuation.createOpts.planMode,
          }), req.onAcceptedRollback);
          try {
            await enqueue(continuation);
            return { clientId: continuation.clientId };
          } catch (error) {
            removeAccepted();
            scheduleBridge.releasePrompt(id, continuation.clientId);
            throw error;
          }
        });
      },
      async enqueueStartupContinuation(id, item, isCurrent) {
        try {
          return await withInputAttempt(() => command(id, () => !ownerStopping && !closing && profileHold === null && isCurrent()
            && coordinator.enqueueStartupInterruptedContinuation(id, item)));
        } catch {
          return false;
        }
      },
      async dispose(canRetryPersistence) {
        for (const id of documentLocks.keys()) forgetDocumentLocks(id);
        panelLockHolders.dispose();
        const retry = closing ? canRetryPersistence : undefined;
        closing = true;
        autoResume.disposeOwnedSchedulerRuns();
        turnNotificationRegistry.clearAll();
        coordinator.disposeRemoteStartupRecoveries();
        if (!routeStartup.signal.aborted) {
          routeStartup.abort(createIpcError('PRECONDITION_FAILED', 'Host runtime is shutting down'));
        }
        idleRelease?.stop();
        await executor.drainRecoveriesForShutdown();
        const settled = await Promise.allSettled([...states].map(async ([id, state]) => {
          if (state.deleted) {
            await executor.close(id, undefined, { deleted: true });
            await attachments?.closeSession(id);
            return;
          }
          if (retry) state.writing = state.writing.catch(() => {});
          try { await stop(id, undefined, 'service-shutdown'); }
          catch (error) {
            if (!deps.getMaker()?.getSession(id)?.agentDeviceId) throw error;
            log.warn('remote task did not confirm its stop during shutdown', { sessionId: id, error: errorText(error) });
          }
          finally {
            coordinator.onSessionClosed(id);
            try {
              await executor.close(id, retry, { canRetryUndispatchedMarker: canRetryPersistence });
              await attachments?.closeSession(id);
            }
            finally {
              await flushed(id);
              assertCurrent();
            }
          }
        }));
        const errors = settled.filter(result => result.status === 'rejected').map(result => result.reason);
        try { await executor.drainHistories(); } catch (error) { errors.push(error); }
        if (errors.length) throw new AggregateError(errors, 'Failed to drain task persistence');
      },
      flushQueueSnapshots: id => flushed(id).catch(() => undefined),
      mediaProtection: () => ({
        revision: persistRevision, pending: pendingPersists,
        failed: closing || profileHold !== null || [...states.values()].some(state => state.persistenceError),
        texts: coordinator.collectQueuedPayloadTexts(),
      }),
      flushAssistantSamplingMetadata: (id, check) => executor.autoResumeHistory(id).flushAssistantSamplingMetadata(id, check),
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
        if (mode === 'notify') noteQuietArchiveUserAction(sessionId);
        turnNotificationRegistry.setMode(sessionId, mode);
        return { ok: true, sessionId, mode };
      },
      cancelDeferredQuietArchive: noteQuietArchiveUserAction,
      wakePresetSilentTurnForInteraction(sessionId) {
        if (turnNotificationRegistry.noteUserInteraction(sessionId)) {
          noteQuietArchiveUserAction(sessionId);
          void deps.touchUserSend?.(sessionId)?.catch(() => undefined);
        }
      },
    };
    const sendAppMessage = createAppMessageSender({
      queueOnly: true, owner: deps.getOwner,
      readClearBoundary: deps.loadClearBoundary,
      restoreQueue: id => command(id, () => {}),
      clearBoundary: id => coordinator.getClearBoundaryMs(id),
      getSessionMeta: deps.readSession, createClientId: randomUUID,
      buildQueueItem: async ({ message, meta, targetSessionId, ...item }) => ({ ...item, text: message,
        createOpts: storedSessionOptions(meta), model: meta.model, workingDir: meta.workingDir }),
      enqueue: (id, item) => api.enqueue(id, item),
    });
    api.sendAppMessage = (...args) => withInputAttempt(() => sendAppMessage(...args));
    return api;
  }
  const api = Object.fromEntries(Object.keys(runtime).map(name => [name, (...args) => runtime[name](...args)]));
  api.bindCancelStartupWait = cancel => { cancelStartupWait = cancel; };
  api.bindPluginTaskLifecycle = hooks => {
    pluginTaskLifecycle = hooks;
    return () => { if (pluginTaskLifecycle === hooks) pluginTaskLifecycle = null; };
  };
  api.beginStop = () => {
    ownerStopping = true;
    deps.maintenance?.invalidate();
    deps.retireGoals?.();
    runtime.beginStop();
  };
  api.dispose = async () => {
    api.beginStop();
    let rebuilt;
    try {
      if (releasing) await releasing;
      await runtime.dispose();
    } finally {
      pluginTaskLifecycle = null;
      deps.disposeTurnSettlements?.();
      profileHold = null;
      runtime = createRuntime();
      rebuilt = runtime;
      ownerStopping = false;
    }
    if (profileHold === null && !ownerStopping && runtime === rebuilt) {
      await rebuilt.notifyGroupRecoveryReady?.();
    }
  };
  let profileHoldGeneration = 0;
  api.holdForDesktop = message => {
    const first = profileHold === null;
    if (first) {
      try { deps.beforeProfileHold?.(); }
      catch (error) { profileHoldLog.warn('preparing for the profile hold failed', { error: errorText(error) }); }
    }
    profileHold = { reason: message };
    deps.maintenance?.invalidate();
    if (first) {
      profileHoldGeneration++;
      markProfileHold();
      deps.retireGoals?.();
      runtime.holdKnownTasks();
    }
  };
  api.isHeldForDesktop = () => profileHold !== null;
  api.profileHoldReason = () => profileHold?.reason ?? null;
  api.profileHoldGeneration = () => profileHoldGeneration;
  let releasing = null;
  async function release() {
    if (ownerStopping || runtime.hasRunningTurns()) return false;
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
    if (!sameHold()) return false;
    const database = getCurrentDbClientSnapshot();
    if (database) invalidateShownCards(database.client);
    deps.beforeProfileReopen?.();
    profileHold = null;
    runtime = createRuntime();
    if (ownerStopping) runtime.beginStop();
    if (profileHold === null && !ownerStopping) {
      runtime.startIdleRelease();
      if (deps.afterProfileReopen) {
        try { await deps.afterProfileReopen(); }
        catch (error) { profileHoldLog.warn('restoring after the profile hold failed', { error: errorText(error) }); }
      }
    }
    if (profileHold === null && !ownerStopping) {
      for (const id of deps.deferredTurnSettlements?.() ?? []) {
        try { await runtime.settleAndWake(id); }
        catch (error) { settlementLog.warn('task settlement failed after profile release', { id, error: errorText(error) }); }
      }
    }
    return profileHold === null && !ownerStopping;
  }
  api.releaseDesktopHold = () => {
    if (profileHold === null) return Promise.resolve(true);
    if (!releasing) releasing = release().finally(() => { releasing = null; });
    return releasing;
  };
  return api;
}
