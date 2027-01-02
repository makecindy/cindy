import { randomUUID } from 'node:crypto';
import type { EngineKind, Maker } from '@cindy/maker-core';
import {
  evaluateMessageSourcePolicy,
  resolveHostExecutionSubject,
} from '@cindy/maker-shared/execution-policy';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { readSessionSenderMessageAnchor } from '../../../desktop/src/main/maker-ipc/senderMessageAnchor.js';
import { isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { readPersistedSessionActivityFacts } from '../../../desktop/src/main/localDb/sessionActivityFacts.js';
import { readLatestSessionTerminal } from '../../../desktop/src/main/localDb/sessionTerminal.js';
import { getPersistedInputClientIds, loadAgentInputQueueSnapshotCounts, loadAgentInputQueueSnapshotState } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { getRemoteWorkerByProxySession } from '../../../desktop/src/main/localDb/orcaTeamStore.js';
import { isUnrestorableLegacyBotQueueClientId, projectSessionQueueForInspection, readVisibleSessionQueueBlock, resolveSessionQueueCounts } from '../../../desktop/src/main/maker-ipc/sessionQueueInspection.js';
import { hasExplicitSessionTaskModel } from '../../../desktop/src/main/maker-ipc/botDelegationHistory.js';
import { listMessagesForAgentHandoff } from '../../../desktop/src/main/localDb/agentHandoffHistory.js';
import { captureAgentRequest } from '../../../desktop/src/main/maker-ipc/forwardedRequest.js';
import { createSessionActivityReader } from '../../../desktop/src/main/maker-ipc/sessionActivityReader.js';
import { createSessionControlService, type SessionControlServiceDeps } from '../../../desktop/src/main/maker-ipc/sessionControlService.js';
import { readAcpSessionRuntimeProfiles } from '../../../desktop/src/main/maker-ipc/sessionRuntimeSelectionLanding.js';
import { createQueueReorderAdapter } from '../../../desktop/src/main/maker-ipc/sessionQueueControl.js';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { runSessionExecutionAction } from '../../../desktop/src/main/maker-ipc/sessionExecutionActions.js';
import { getPluginHostToolCaller } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.js';
import { sendToSessionLocks } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { bindTaskActionInput, type TaskActionDeliveryGuard } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.js';
import { revokeTrustedDesktopQueuedOrigin } from '../../../desktop/src/main/maker-ipc/queuedInputOrigin.js';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import { makerToDbAgentKind } from '../../../desktop/src/shared/agentKindConversion.js';
import { findModelGroupRoute, modelGroupAutoSwitchFor } from '../../../desktop/src/shared/modelGroups.js';
import { readModelGroupSessionBinding } from '../../../desktop/src/main/model-groups/sessionBindings.js';
import { readModelGroupsConfigForSelected } from '../../../desktop/src/main/model-groups/store.js';
import { readSessionSubscriptionAccountBinding } from '../../../desktop/src/main/subscription-accounts/session.js';
import { accountIdValid } from '../../../desktop/src/main/subscription-accounts/store.js';
import { readTaskPoolAccount } from '../../../desktop/src/main/subscription-accounts/taskAccount.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isPluginEngineTask } from '../../../desktop/src/main/maker-host/engineKind.js';
import { assertHostTaskExecutionSupported } from './send-preflight.js';
import { holdError } from './profile-hold.js';
import { readHostDeviceName } from '../platform/machine-status.js';
import type { createInputQueue } from './input-queue.mjs';
import type { createHostRuntimeSelection } from './runtime-selection.js';

type InputQueue = ReturnType<typeof createInputQueue>;
type RuntimeSelection = ReturnType<typeof createHostRuntimeSelection>;

export function createHostSessionControl(ports: {
  input: InputQueue;
  runtime: RuntimeSelection;
  getMaker(): Maker | null;
  getLiveActivity(sessionId: string): SessionActivitySnapshot | null;
  isSelfDeviceId(deviceId: string): boolean;
  getKnownDeviceName(deviceId: string): string | null;
  readProviderGroupBinding(sessionId: string): unknown;
  readSessionContextWindow: SessionControlServiceDeps['readSessionContextWindow'];
  commitSessionContextWindowBudget: SessionControlServiceDeps['commitSessionContextWindowBudget'];
  detachSessionModelGroup: SessionControlServiceDeps['detachSessionModelGroup'];
  assertLocalOrcaExecution?(sessionId: string, row: NonNullable<Awaited<ReturnType<typeof getSessionRowSnapshotStrict>>>): Promise<void>;
  authorizeSessionQueueRead?(targetSessionId: string, callerSessionId?: string): Promise<{ allowed: true } | { allowed: false; errorCode: 'NOT_AUTHORIZED'; message: string }>;
}) {
  const guards = new WeakMap<AgentInputQueuedMessage, TaskActionDeliveryGuard>();
  const coordinator = (): AgentInputCoordinator => ports.input.orcaCoordinator();
  const getLive = (id: string) => ports.getMaker()?.getSession(id) ?? null;
  const queueReorder = createQueueReorderAdapter({
    getLiveSession: getLive,
    hasSendToSessionLock: id => sendToSessionLocks.get(id) ?? false,
    getCoordinator: coordinator,
  });
  function captureScope(write: boolean) {
    const owner = getCurrentDbClientSnapshot();
    const holdGeneration = ports.input.profileHoldGeneration();
    const assertCurrent = () => {
      if (!owner || owner !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending())
        throwIpcError('PRECONDITION_FAILED', 'Host account changed');
      if (write) {
        const hold = ports.input.profileHoldReason();
        if (hold) throw holdError(hold);
        if (holdGeneration !== ports.input.profileHoldGeneration())
          throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
        ports.input.assertOrcaDispatchAllowed();
      }
    };
    assertCurrent();
    return assertCurrent;
  }
  const activity = createSessionActivityReader({
    getLiveSnapshot: (id) => ports.getLiveActivity(id),
    getPersistedFacts: readPersistedSessionActivityFacts,
    getLatestTerminal: readLatestSessionTerminal,
  });
  const deps: SessionControlServiceDeps = {
    getPluginCaller: () => {
      const plugin = getPluginHostToolCaller();
      return plugin ? {
        source: { pluginId: plugin.caller.pluginId },
        assertCurrent: plugin.assertCurrent,
        assertDeliveryCurrent: plugin.assertDeliveryCurrent ?? plugin.assertCurrent,
      } : undefined;
    },
    holdQueuedMessage: (sessionId, clientId, gate) => ports.input.setHold(sessionId, clientId, gate),
    releaseQueueHold: (sessionId, gate, clientId) =>
      ports.input.setHold(sessionId, null, clientId === undefined ? gate : { ...gate, releaseClientId: clientId }),
    runSessionAction: async params => {
      if (params.action === 'compact') {
        const result = await ports.input.compactControl(params.targetSessionId, params.instructions,
          params.beforeMutation, params.beforeDelivery ?? params.beforeMutation, params.assertCompactAuthority);
        const native = result as { error?: unknown; tokensBefore?: unknown; estimatedTokensAfter?: unknown; noop?: unknown } | null;
        if (typeof native?.error === 'string' && native.error)
          return { ok: false, errorCode: 'COMPACT_FAILED', message: native.error };
        return { ok: true, result: { status: 'requested',
          ...(typeof native?.tokensBefore === 'number' ? { tokensBefore: native.tokensBefore } : {}),
          ...(typeof native?.estimatedTokensAfter === 'number' ? { estimatedTokensAfter: native.estimatedTokensAfter } : {}),
          ...(typeof native?.noop === 'boolean' ? { noop: native.noop } : {}),
        } };
      }
      return ports.input.sessionControlCommand(params.targetSessionId, () => runSessionExecutionAction(params, {
        coordinator: coordinator(),
        persist: async () => undefined,
        compact: () => { throw new Error('compact uses the native Host route lock'); },
      }), { resumeInteractions: params.action === 'resume' });
    },
    sessionExists: async id => Boolean(await ports.getMaker()?.getSessionMeta(id)),
    isPluginEngineTask: async id => isPluginEngineTask(await ports.getMaker()?.getSessionMeta(id)),
    getLiveSession: getLive,
    getSessionActivitySnapshot: activity,
    readQueueBlock: id => readVisibleSessionQueueBlock(
      () => ports.input.profileHoldReason() ? undefined : coordinator().getVisibleQueueBlock(id),
      () => getSessionRowSnapshotStrict(id),
    ),
    getSessionRuntimeDetails: async id => {
      const builtin = await ports.runtime.readSessionRuntimeProfiles(id);
      const profiles = builtin ?? await readAcpSessionRuntimeProfiles(
        id,
        taskId => getLive(taskId) ?? undefined,
        ports.runtime.pendingSwitches.get(id),
      );
      if (!profiles) throwIpcError('NOT_FOUND', 'Session does not exist');
      const [state, meta, hasExplicitModel] = await Promise.all([
        activity(id), ports.getMaker()?.getSessionMeta(id), hasExplicitSessionTaskModel(id),
      ]);
      const effectiveDeviceId = profiles.effective.agentDeviceId ?? null;
      const locationKind = !effectiveDeviceId ? 'local' : isProviderShareAgentDeviceId(effectiveDeviceId) ? 'share' : 'device';
      const accountId = builtin && locationKind === 'local' && !meta?.remoteHostId
        ? readSessionSubscriptionAccountBinding(id)?.poolAccountId ?? readTaskPoolAccount(id, {
          status: state.recordStatus ?? 'active',
          agentKind: makerToDbAgentKind(builtin.effective.agentKind),
          providerId: profiles.effective.providerId,
        })?.accountId
        : null;
      const modelGroupBinding = readModelGroupSessionBinding(id, { repair: false });
      const boundModelGroup = modelGroupBinding
        ? {
            id: modelGroupBinding.selection.id,
            name: findModelGroupRoute(readModelGroupsConfigForSelected(), modelGroupBinding.selection)?.name
              ?? modelGroupBinding.selection.id,
          }
        : null;
      const managedBy = modelGroupBinding ? 'model-group'
        : ports.readProviderGroupBinding(id) ? 'provider-group' : null;
      return {
        ...state,
        permissionMode: meta?.permissionMode,
        runtimeGeneration: profiles.control.generation,
        baselineProfile: profiles.baseline,
        effectiveProfile: profiles.effective,
        pendingMutation: profiles.pendingMutation,
        fallbackEnabled: !hasExplicitModel && (builtin ? ports.runtime.readSessionRuntimeFallbackSettings().enabled
          : modelGroupBinding !== null && modelGroupAutoSwitchFor(readModelGroupsConfigForSelected(), modelGroupBinding.selection)),
        routeSource: {
          kind: locationKind,
          providerDeviceId: effectiveDeviceId ?? 'local',
          providerDeviceName: !effectiveDeviceId ? readHostDeviceName()
            : locationKind === 'share' ? null : ports.getKnownDeviceName(effectiveDeviceId),
          ...(accountIdValid(accountId) ? { accountId } : {}),
          managedBy,
          ...(boundModelGroup ? { modelGroup: boundModelGroup } : {}),
        },
        lastRouteChange: profiles.control.lastRouteChange,
      };
    },
    readSessionContextWindow: id => ports.readSessionContextWindow(id),
    commitSessionContextWindowBudget: params => ports.commitSessionContextWindowBudget(params),
    detachSessionModelGroup: (id, beforeMutation) => ports.detachSessionModelGroup(id, beforeMutation),
    setSessionPermissionMode: ({ sessionId, mode, beforeMutation, reportUnsupportedPiPermissionMode }) =>
      ports.runtime.commitSessionPermissionModeForControl(sessionId, mode, beforeMutation, reportUnsupportedPiPermissionMode),
    setSessionRuntime: params => ports.runtime.setSessionRuntimeForControl({ ...params,
      patch: typeof params.patch.agentDeviceId === 'string' && ports.isSelfDeviceId(params.patch.agentDeviceId)
        ? { ...params.patch, agentDeviceId: null }
        : params.patch,
    }, captureScope(true)),
    assertExternalInputAllowed: async id => {
      const row = await getSessionRowSnapshotStrict(id);
      if (!row || row.status !== 'active') throwIpcError('NOT_FOUND', 'Session is not active');
      if (row.source === 'bot') throwIpcError('UNSUPPORTED_CAPABILITY', 'Partner sessions cannot be controlled here');
      assertHostTaskExecutionSupported(row, Boolean(ports.assertLocalOrcaExecution));
      await ports.assertLocalOrcaExecution?.(id, row);
    },
    captureRequest: async (callerSessionId, message, target) => {
      const check = captureScope(true);
      const accepted = coordinator().getAcceptedInputProvenance(callerSessionId);
      const live = getLive(callerSessionId);
      const planning = live?.stablePlanModeState?.enabled === true
        || live?.stablePermissionModeState?.mode === 'plan';
      const senderSubject = resolveHostExecutionSubject({
        accountScopeActive:
          coordinator().isActiveInputOwnerContinuation(callerSessionId)
          || coordinator().isActiveInputAccountScoped(callerSessionId),
        outlet: 'session-handoff',
        sessionId: callerSessionId,
      });
      const ownerVerified = !planning && evaluateMessageSourcePolicy(senderSubject).ownerVerified;
      const relayed = !planning && (accepted?.delegatedRequest?.ownerVerified === true
        || accepted?.delegatedRequest?.delegatedText !== undefined);
      const captured = await captureAgentRequest(callerSessionId, message, accepted,
        () => listMessagesForAgentHandoff(callerSessionId, 1, undefined, 'user'),
        ownerVerified || relayed, ownerVerified, target.sessionId);
      check();
      return captured;
    },
    createQueuedMessage: async params => {
      const row = await getSessionRowSnapshotStrict(params.targetSessionId);
      if (!row) throwIpcError('NOT_FOUND', 'Session does not exist');
      const plugin = !params.callerSessionId ? getPluginHostToolCaller() : undefined;
      if (!params.remoteSender && !params.callerSessionId && !plugin) throwIpcError('INVALID_PARAMS', 'No caller task');
      const captured = params.remoteSender ? null : params.callerSessionId
        ? await deps.captureRequest!(params.callerSessionId, params.message, { sessionId: params.targetSessionId })
        : null;
      const text = captured?.message ?? params.message;
      const localSenderMessageClientId = !params.remoteSender && params.callerSessionId
        ? await readSessionSenderMessageAnchor(getCurrentDbClientSnapshot()?.client.drizzle, params.callerSessionId, {
            candidateClientIds: [
              coordinator().getActiveInputClientId(params.callerSessionId),
              coordinator().getAcceptedInputProvenance(params.callerSessionId)?.retrySourceClientId,
            ],
          })
        : undefined;
      const origin: AgentInputQueuedMessage['origin'] = params.remoteSender?.kind === 'session'
        ? { kind: 'session', senderSessionId: params.remoteSender.senderSessionId,
          ...(params.remoteSender.senderMessageClientId ? { senderMessageClientId: params.remoteSender.senderMessageClientId } : {}),
          displayText: text, ...(params.remoteSender.senderSessionTitle ? { senderSessionTitle: params.remoteSender.senderSessionTitle } : {}),
          ...(params.remoteSender.replyUnavailable ? { replyUnavailable: true as const } : {}),
          ...(params.remoteSender.groupReplyUnavailable ? { groupReplyUnavailable: true as const } : {}) }
        : params.callerSessionId
          ? { kind: 'session', senderSessionId: params.callerSessionId,
            ...(localSenderMessageClientId ? { senderMessageClientId: localSenderMessageClientId } : {}),
            displayText: text }
          : undefined;
      const sourcePlugin = params.remoteSender?.kind === 'plugin' ? params.remoteSender.sourcePlugin
        : plugin ? { pluginId: plugin.caller.pluginId } : undefined;
      const autoReviewUserText = params.remoteSender?.autoReviewUserText ?? captured?.autoReviewUserText
        ?? { kind: 'agent-request' as const };
      const rawKind = row.agentKind === 'cc' ? 'claude-code' : row.agentKind;
      if (rawKind !== 'claude-code' && rawKind !== 'codex' && rawKind !== 'pi' && rawKind !== 'acp')
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Task engine is not available');
      const agentKind: EngineKind = rawKind;
      const item: AgentInputQueuedMessage = {
        clientId: params.queuedMessageId, text, persistedContent: text,
        model: row.model ?? '', effort: row.effort ?? '', permissionMode: row.permissionMode ?? 'ask',
        workingDir: row.workingDir ?? '',
        createOpts: { agentKind,
          model: row.model ?? '', workingDir: row.workingDir ?? '', providerId: row.providerId ?? undefined,
          effort: row.effort ?? undefined, permissionMode: row.permissionMode ?? undefined,
          fastMode: row.fastMode ?? undefined, planMode: row.planModeEnabled ?? undefined },
        chatMessage: { clientId: params.queuedMessageId, role: 'user', content: text,
          createdAt: new Date().toISOString() },
        autoReviewUserText,
        ...(origin ? { origin } : {}), ...(sourcePlugin ? { sourcePlugin } : {}),
      };
      if (params.taskActionDeliveryGuard) guards.set(item, params.taskActionDeliveryGuard);
      return item;
    },
    steerQueuedMessage: (id, item, turn) => ports.input.steer(id, item, {
      handoff: { autoReviewUserText: item.autoReviewUserText, origin: item.origin,
        sourcePlugin: item.sourcePlugin, inheritTargetPlanMode: Boolean(item.sourcePlugin) },
      taskActionDeliveryGuard: guards.get(item),
      expectedTurn: turn,
      beforeMutation: turn.beforeMutation,
    }),
    getQueueSnapshot: async id => {
      await coordinator().ensureQueueRestored(id);
      if (!coordinator().isQueueRestored(id)) throwIpcError('PRECONDITION_FAILED', 'Queue restoration is incomplete');
      return { pendingQueue: coordinator().getQueueControlSnapshot(id).pendingQueue,
        consumingClientIds: coordinator().getQueueInspection(id).filter(entry => entry.consuming).map(entry => entry.queuedMessageId) };
    },
    replaceQueuedMessage: (id, clientId, next, expected) =>
      (!expected || coordinator().hasQueuedItemWhere(id, item => item === expected))
      && coordinator().replaceQueuedMessage(id, clientId, next),
    updateQueuedMessageText: (id, expected, text, finalize) => {
      if (!coordinator().hasQueuedItemWhere(id, item => item === expected)
        || coordinator().getQueueInspection(id).some(entry => entry.queuedMessageId === expected.clientId && entry.consuming)) return false;
      coordinator().updateText(id, expected.clientId, text, undefined, undefined, false, finalize);
      return true;
    },
    removeQueuedMessage: (id, clientId, expected) => {
      if (!coordinator().hasQueuedItemWhere(id, item => item.clientId === clientId && (!expected || item === expected))) return false;
      coordinator().remove(id, clientId);
      return !coordinator().hasQueuedItemWhere(id, item => item.clientId === clientId);
    },
    steerStoredQueuedMessage: queueReorder.steerStoredControlMessage,
    moveQueuedMessage: queueReorder.moveStoredControlMessage,
    createId: randomUUID,
  };
  const service = createSessionControlService(deps);
  async function assertExecutionTarget(id: string, check: () => void): Promise<void> {
    const proxy = await getRemoteWorkerByProxySession(id);
    check();
    if (proxy) throwIpcError('UNSUPPORTED_CAPABILITY', 'This Worker runs on another computer');
  }
  const read = async <T>(id: string, work: (check: () => void) => Promise<T>): Promise<T> => {
    const check = captureScope(false);
    await assertExecutionTarget(id, check);
    const result = await work(check);
    check();
    return result;
  };
  const write = async <T>(id: string, work: (check: () => void) => Promise<T>, serialized = false,
    replyAfterHold = false): Promise<T> => {
    const check = captureScope(true);
    const checkReply = replyAfterHold ? captureScope(false) : check;
    await assertExecutionTarget(id, check);
    const operation = () => {
      check();
      return work(check);
    };
    const result = serialized ? await ports.input.sessionControlCommand(id, operation) : await operation();
    checkReply();
    return result;
  };
  const before = (check: () => void, original?: () => Promise<void>) => async () => {
    check(); await original?.(); check();
  };
  const controlled = {
    getSessionRuntime: (params: Parameters<typeof service.getSessionRuntime>[0]) =>
      read(params.targetSessionId, () => service.getSessionRuntime(params)),
    setSessionRuntime: (params: Parameters<typeof service.setSessionRuntime>[0]) =>
      write(params.targetSessionId, check => service.setSessionRuntime({ ...params, beforeMutation: before(check, params.beforeMutation) })),
    getSessionContextWindow: (params: Parameters<typeof service.getSessionContextWindow>[0]) =>
      read(params.targetSessionId, () => service.getSessionContextWindow(params)),
    setSessionContextWindow: (params: Parameters<typeof service.setSessionContextWindow>[0]) =>
      write(params.targetSessionId, check => service.setSessionContextWindow({ ...params, beforeMutation: before(check, params.beforeMutation) })),
    stopSessionTurn: (params: Parameters<typeof service.stopSessionTurn>[0]) =>
      write(params.targetSessionId, check => service.stopSessionTurn({ ...params, beforeMutation: before(check, params.beforeMutation) })),
    controlSession: (params: Parameters<typeof service.controlSession>[0]) =>
      write(params.targetSessionId, check => service.controlSession({
        ...params,
        beforeMutation: before(check, params.beforeMutation),
        preserveLocalTaskActionBaseline: !params.beforeMutation,
      }), false, params.action === 'compact'),
    listSessionQueue: (id: string, callerSessionId?: string) => read(id, async check => {
      if (ports.authorizeSessionQueueRead) {
        const auth = await ports.authorizeSessionQueueRead(id, callerSessionId);
        if (!auth.allowed) {
          return { ok: false as const, errorCode: auth.errorCode, message: auth.message };
        }
        check();
      }
      if (!await deps.sessionExists(id)) return { ok: false as const, errorCode: 'NOT_FOUND' as const, message: 'Session does not exist' };
      check();
      const liveQueue = () => ports.input.profileHoldReason()
        ? null : coordinator().getQueueInspectionIfRestored(id);
      const queueStall = await readVisibleSessionQueueBlock(
        () => ports.input.profileHoldReason() ? undefined : coordinator().getQueueStall?.(id),
        () => getSessionRowSnapshotStrict(id),
      );
      check();
      const live = liveQueue();
      if (live) return { ok: true as const, messages: live, ...(queueStall && { queueStall }) };
      const [{ items }, row] = await Promise.all([
        loadAgentInputQueueSnapshotState(id, { repair: false }),
        getSessionRowSnapshotStrict(id),
      ]);
      check();
      const committed = await getPersistedInputClientIds(id, items.map(item => item.clientId));
      check();
      const clearedAt = row?.clearedAt ?? null;
      const pending = items.filter(item => !committed.has(item.clientId)
        && !isUnrestorableLegacyBotQueueClientId(item.clientId)
        && (clearedAt === null || (item.hostAcceptedAtMs ?? 0) > clearedAt));
      return { ok: true as const, messages: liveQueue() ?? projectSessionQueueForInspection(pending, []) };
    }),
    steerSession: (params: Parameters<typeof service.steerSession>[0]) =>
      write(params.targetSessionId, check => service.steerSession({ ...params, beforeMutation: before(check, params.beforeMutation) })),
    updateQueuedMessage: (params: Parameters<typeof service.updateQueuedMessage>[0]) =>
      write(params.targetSessionId, check => service.updateQueuedMessage({ ...params, beforeMutation: before(check, params.beforeMutation) }), true),
    cancelQueuedMessage: (params: Parameters<typeof service.cancelQueuedMessage>[0]) =>
      write(params.targetSessionId, check => service.cancelQueuedMessage({ ...params, beforeMutation: before(check, params.beforeMutation) }), true),
    steerQueuedMessage: (params: Parameters<typeof service.steerQueuedMessage>[0]) =>
      write(params.targetSessionId, check => service.steerQueuedMessage({ ...params, beforeMutation: before(check, params.beforeMutation) }), true),
    moveQueuedMessage: (params: Parameters<typeof service.moveQueuedMessage>[0]) =>
      write(params.targetSessionId, check => service.moveQueuedMessage({ ...params, beforeMutation: before(check, params.beforeMutation) }), true),
    holdQueuedMessage: (params: Parameters<typeof service.holdQueuedMessage>[0]) =>
      write(params.targetSessionId, check => service.holdQueuedMessage({ ...params, beforeMutation: before(check, params.beforeMutation) })),
    releaseQueueHold: (params: Parameters<typeof service.releaseQueueHold>[0]) =>
      write(params.targetSessionId, check => service.releaseQueueHold({ ...params, beforeMutation: before(check, params.beforeMutation) })),
    applyPendingAgentSwitch: (id: string) => write(id, check => ports.runtime.applyPendingAgentSwitchForControl(id, check)),
    isSelfDeviceId: ports.isSelfDeviceId,
    supportsModelGroupDetach: true as const,
  };
  const listQueuedCounts = (sessionIds: string[]): Promise<Record<string, number>> =>
    resolveSessionQueueCounts(sessionIds, {
      getLiveQueue: (id) => (ports.input.profileHoldReason() ? null : coordinator().getQueueInspectionIfRestored(id)),
      loadPersistedCounts: loadAgentInputQueueSnapshotCounts,
    });
  return { ...controlled, readLocalActivity: activity, getLiveActivity: ports.getLiveActivity, listQueuedCounts };
}
