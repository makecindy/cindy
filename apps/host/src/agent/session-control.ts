import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { EngineKind, Maker } from '@cindy/maker-core';
import { projectSessionActivity, type SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { getCurrentDbClientSnapshot, getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { readLatestSessionTerminal } from '../../../desktop/src/main/localDb/sessionTerminal.js';
import { getSessionRuntimeControlSnapshot } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.js';
import { hasExplicitSessionTaskModel } from '../../../desktop/src/main/maker-ipc/botDelegationHistory.js';
import { listMessagesForAgentHandoff } from '../../../desktop/src/main/localDb/agentHandoffHistory.js';
import { captureAgentRequest } from '../../../desktop/src/main/maker-ipc/forwardedRequest.js';
import { createSessionControlService, type SessionControlServiceDeps } from '../../../desktop/src/main/maker-ipc/sessionControlService.js';
import { createQueueReorderAdapter } from '../../../desktop/src/main/maker-ipc/sessionQueueControl.js';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { runSessionExecutionAction } from '../../../desktop/src/main/maker-ipc/sessionExecutionActions.js';
import { getPluginHostToolCaller } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.js';
import { hasSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { bindTaskActionInput, type TaskActionDeliveryGuard } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.js';
import { revokeTrustedDesktopQueuedOrigin } from '../../../desktop/src/main/maker-ipc/queuedInputOrigin.js';
import { canEditQueuedMessage, type AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { assertHostTaskExecutionSupported } from './send-preflight.js';
import { holdError } from './profile-hold.js';
import type { createInputQueue } from './input-queue.mjs';
import type { createHostRuntimeSelection } from './runtime-selection.js';

type InputQueue = ReturnType<typeof createInputQueue>;
type RuntimeSelection = ReturnType<typeof createHostRuntimeSelection>;

/** One production assembly for Device Link and this Host's own cindy_helper. */
export function createHostSessionControl(ports: {
  input: InputQueue;
  runtime: RuntimeSelection;
  getMaker(): Maker | null;
  getLiveActivity(sessionId: string): SessionActivitySnapshot | null;
  isSelfDeviceId(deviceId: string): boolean;
  assertLocalOrcaExecution?(sessionId: string, row: NonNullable<Awaited<ReturnType<typeof getSessionRowSnapshotStrict>>>): Promise<void>;
}) {
  const guards = new WeakMap<AgentInputQueuedMessage, TaskActionDeliveryGuard>();
  const coordinator = (): AgentInputCoordinator => ports.input.orcaCoordinator();
  const getLive = (id: string) => ports.getMaker()?.getSession(id) ?? null;
  const queueReorder = createQueueReorderAdapter({
    getLiveSession: getLive,
    hasSendToSessionLock,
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
  const activity = async (id: string): Promise<SessionActivitySnapshot> => {
    const live = ports.getLiveActivity(id);
    if (live) return live;
    const [row] = await getDbClient().drizzle.select({
      status: sessions.status, title: sessions.title, startedAt: sessions.activeTurnStartedAt,
      endedAt: sessions.lastTurnEndedAt, clearedAt: sessions.clearedAt,
    }).from(sessions).where(eq(sessions.id, id)).limit(1);
    if (!row) return projectSessionActivity({ sessionId: id, source: 'fallback' });
    const terminal = await readLatestSessionTerminal(id, row.clearedAt);
    const boundary = Math.max(row.endedAt ?? 0, row.clearedAt ?? 0);
    const interrupted = row.startedAt !== null && row.startedAt > boundary;
    const completed = row.endedAt !== null && row.endedAt > (row.clearedAt ?? 0)
      && (row.startedAt === null || row.endedAt >= row.startedAt);
    const failed = terminal !== undefined || interrupted;
    return projectSessionActivity({ sessionId: id, recordStatus: row.status, title: row.title,
      source: 'persisted', terminal: failed ? 'error' : completed ? 'completed' : null,
      startedAtMs: row.startedAt,
      lastActivityAtMs: terminal?.createdAt ?? (interrupted ? row.startedAt : row.endedAt ?? row.startedAt),
      currentActionSummary: terminal ? '上次运行出错' : interrupted ? '上次运行未正常结束'
        : completed ? '上次运行已正常结束' : null,
      attention: failed,
    });
  };
  const deps: SessionControlServiceDeps = {
    getPluginCaller: () => {
      const plugin = getPluginHostToolCaller();
      return plugin ? { source: { pluginId: plugin.caller.pluginId }, assertCurrent: plugin.assertCurrent } : undefined;
    },
    runSessionAction: async params => {
      if (params.action === 'compact') {
        const result = await ports.input.compactControl(params.targetSessionId, params.instructions,
          params.beforeMutation, params.beforeDelivery ?? params.beforeMutation);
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
        persist: async () => undefined, // sessionControlCommand flushes the queue before its reply.
        compact: () => { throw new Error('compact uses the native Host route lock'); },
      }), { resumeInteractions: params.action === 'resume' });
    },
    sessionExists: async id => Boolean(await ports.getMaker()?.getSessionMeta(id)),
    getLiveSession: getLive,
    getSessionActivitySnapshot: activity,
    getSessionRuntimeDetails: async id => {
      const profiles = await ports.runtime.readSessionRuntimeProfiles(id);
      if (!profiles) throwIpcError('NOT_FOUND', 'Session does not exist');
      const [state, meta, hasExplicitModel] = await Promise.all([
        activity(id), ports.getMaker()?.getSessionMeta(id), hasExplicitSessionTaskModel(id),
      ]);
      const effectiveDeviceId = profiles.effective.agentDeviceId ?? null;
      return {
        ...state,
        permissionMode: meta?.permissionMode,
        runtimeGeneration: profiles.control.generation,
        baselineProfile: profiles.baseline,
        effectiveProfile: profiles.effective,
        pendingMutation: profiles.pendingMutation,
        fallbackEnabled: !hasExplicitModel && ports.runtime.readSessionRuntimeFallbackSettings().enabled,
        routeSource: { kind: effectiveDeviceId ? 'device' : 'local',
          providerDeviceId: effectiveDeviceId ?? 'local', providerDeviceName: null },
        lastRouteChange: profiles.control.lastRouteChange,
      };
    },
    setSessionPermissionMode: ({ sessionId, mode, beforeMutation }) =>
      ports.runtime.commitSessionPermissionModeForControl(sessionId, mode, beforeMutation),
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
      const ownerVerified = !planning && coordinator().isActiveInputOwnerContinuation(callerSessionId);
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
      const origin: AgentInputQueuedMessage['origin'] = params.remoteSender?.kind === 'session'
        ? { kind: 'session', senderSessionId: params.remoteSender.senderSessionId,
          displayText: text, ...(params.remoteSender.senderSessionTitle ? { senderSessionTitle: params.remoteSender.senderSessionTitle } : {}) }
        : params.callerSessionId
          ? { kind: 'session', senderSessionId: params.callerSessionId, displayText: text }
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
  const read = async <T>(work: () => Promise<T>): Promise<T> => {
    const check = captureScope(true);
    const result = await work();
    check();
    return result;
  };
  const write = async <T>(id: string, work: (check: () => void) => Promise<T>, serialized = false): Promise<T> => {
    const check = captureScope(true);
    const operation = () => work(check);
    const result = serialized ? await ports.input.sessionControlCommand(id, operation) : await operation();
    check();
    return result;
  };
  const before = (check: () => void, original?: () => Promise<void>) => async () => {
    check(); await original?.(); check();
  };
  const controlled = {
    getSessionRuntime: (params: Parameters<typeof service.getSessionRuntime>[0]) =>
      read(() => service.getSessionRuntime(params)),
    setSessionRuntime: (params: Parameters<typeof service.setSessionRuntime>[0]) =>
      write(params.targetSessionId, check => service.setSessionRuntime({ ...params, beforeMutation: before(check, params.beforeMutation) })),
    stopSessionTurn: (params: Parameters<typeof service.stopSessionTurn>[0]) =>
      write(params.targetSessionId, check => service.stopSessionTurn({ ...params, beforeMutation: before(check, params.beforeMutation) })),
    controlSession: (params: Parameters<typeof service.controlSession>[0]) =>
      write(params.targetSessionId, check => service.controlSession({ ...params, beforeMutation: before(check, params.beforeMutation) })),
    listSessionQueue: (id: string) => read(async () => {
      if (!await deps.sessionExists(id)) return { ok: false as const, errorCode: 'NOT_FOUND' as const, message: 'Session does not exist' };
      await coordinator().ensureQueueRestored(id);
      if (!coordinator().isQueueRestored(id)) throwIpcError('PRECONDITION_FAILED', 'Queue restoration is incomplete');
      return { ok: true as const, messages: coordinator().getQueueInspection(id) };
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
    isSelfDeviceId: ports.isSelfDeviceId,
  };
  return controlled;
}
