import { describe, expect, it, vi } from 'vitest';
import { createIpcError } from '../../../shared/ipc-errors.js';
import { DeviceLinkError, DL_SESSION_HANDOFF_CHANNEL, type InvokeResultPayload } from '@cindy/device-link';
import {
  registerSessionHandoffHandlers,
  type SessionHandoffControlDeps,
} from '../../maker-ipc/sessionHandoffCore.js';
import {
  createSessionControlService,
  type SessionControlLiveSession,
  type SessionControlServiceDeps,
} from '../../maker-ipc/sessionControlService.js';
import {
  bindTaskActionInput,
  taskActionInputGuard,
  type TaskActionDeliveryGuard,
} from '../../maker-ipc/taskActionAuthorization.js';
import { releaseRemoteTaskActionReceipt, renewTaskActionLeases, setTaskActionLeaseTransport, validateRemoteTaskActionReceipt } from '../../maker-ipc/remoteTaskActionReceipt.js';
import { runDeviceLinkInvokeContext, type DeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { setRemoteBotSessionLookup } from '../../device-link/remoteBotSessionBoundary.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { createRemoteSessionControl } from '../sessionControlRemote.js';
import { LEGACY_TARGET_NEEDS_INBOUND_MESSAGE } from '../sessionHandoffRemote.js';
import { runSubscriptionUsageRequest } from '../subscriptionUsageRemote.js';
import { buildWireMessageSourceNote } from '../../maker-ipc/messageSourceNote.js';
import { pluginEngineSource } from '../../menubar/collect.js';
import { projectProviderAccountUsage } from '../../quota-overview/providerAccountUsage.js';

function createRoundTripFixture(
  runSessionAction: NonNullable<SessionControlServiceDeps['runSessionAction']> = vi.fn(async ({ action }) => ({ ok: true as const, result: { action, done: true } })),
  extras: Partial<Pick<SessionControlServiceDeps, 'readSessionContextWindow' | 'commitSessionContextWindowBudget' | 'detachSessionModelGroup'>> = {},
  sender: { inboundAccessBlock?: () => 'remote-control' | null; legacyPeer?: boolean; resolveSender?: (callerSessionId?: string) => Promise<{ sessionId: string; title?: string; sessionRole?: 'group'; groupReplyUnavailable?: true }> } = {},
) {
  let queue: AgentInputQueuedMessage[] = [];
  let runtimeGeneration = 3;
  let currentPermissionMode: 'ask' | 'auto' | 'bypassPermissions' = 'ask';
  let effort: 'low' | 'medium' | 'high' = 'medium';
  const live: SessionControlLiveSession = {
    agentKind: 'codex',
    capabilities: {
      sameTurnSteer: { supported: true },
      permissionModes: [{ id: 'ask' }, { id: 'auto' }, { id: 'bypassPermissions' }],
      setPermissionModeMidSession: { supported: true },
    },
    isTurnRunning: () => true,
    getTurnGeneration: () => 9,
    requestGracefulStop: vi.fn(async () => ({ status: 'waiting-for-safe-point' as const, turnGeneration: 9 })),
    getTurnControlSnapshot: () => ({
      active: true,
      activeToolCount: 0,
      pendingInteractionCount: 0,
      turnGeneration: 9,
      gracefulStopState: 'none',
    }),
  };

  let steeredItem: AgentInputQueuedMessage | null = null;
  const serviceDeps: SessionControlServiceDeps = {
    sessionExists: async (id) => id === 'studio-task',
    isPluginEngineTask: async () => false,
    getLiveSession: (id) => (id === 'studio-task' ? live : null),
    getSessionActivitySnapshot: async (id) => ({
      sessionId: id, phase: 'running', recordStatus: 'active', attention: false, workflow: null,
      source: 'live', turnGeneration: 9, startedAtMs: 1000, lastActivityAtMs: 2000,
      currentActionSummary: null, gracefulStopState: 'none',
    }),
    readQueueBlock: async () => undefined,
    getSessionRuntimeDetails: async (id) => ({
      sessionId: id, phase: 'running', recordStatus: 'active', attention: false, workflow: null,
      source: 'live', turnGeneration: 9, startedAtMs: 1000, lastActivityAtMs: 2000,
      currentActionSummary: null, gracefulStopState: 'none',
      permissionMode: currentPermissionMode,
      runtimeGeneration,
      baselineProfile: { agentKind: 'codex', model: 'gpt-5', providerId: 'openai', effort, fastMode: false },
      effectiveProfile: { agentKind: 'codex', model: 'gpt-5', providerId: 'openai', effort, fastMode: false },
      pendingMutation: null,
      fallbackEnabled: false,
    }),
    setSessionPermissionMode: vi.fn(async ({ mode }) => {
      currentPermissionMode = mode as 'ask' | 'auto' | 'bypassPermissions';
    }),
    setSessionRuntime: vi.fn(async ({ expectedGeneration, patch }) => {
      if (expectedGeneration !== undefined && expectedGeneration !== runtimeGeneration) {
        return { ok: false as const, errorCode: 'CONFLICT' as const, message: 'generation changed' };
      }
      runtimeGeneration += 1;
      if (patch.effort === 'low' || patch.effort === 'medium' || patch.effort === 'high') effort = patch.effort;
      return {
        ok: true as const,
        status: 'applied' as const,
        generation: runtimeGeneration,
        effectiveProfile: { agentKind: 'codex' as const, model: patch.model ?? 'gpt-5', providerId: patch.providerId ?? 'openai', effort, fastMode: patch.fastMode ?? false },
        pendingMutation: null,
      };
    }),
    runSessionAction,
    assertExternalInputAllowed: async () => {},
    createQueuedMessage: async ({ targetSessionId, queuedMessageId, message, remoteSender, taskActionDeliveryGuard }) => {
      const item = {
        clientId: queuedMessageId,
        text: message,
        persistedContent: message,
        model: 'gpt-5',
        effort: 'medium',
        permissionMode: currentPermissionMode,
        workingDir: '/repo',
        chatMessage: { clientId: queuedMessageId, role: 'user', content: message, createdAt: new Date(0).toISOString() },
        createOpts: { agentKind: 'codex', workingDir: '/repo', model: 'gpt-5', permissionMode: currentPermissionMode, userPrompt: '' },
        ...(remoteSender?.kind === 'session'
          ? { origin: { kind: 'session', senderSessionId: remoteSender.senderSessionId, displayText: message, senderSessionTitle: remoteSender.senderSessionTitle,
            ...(remoteSender.replyUnavailable ? { replyUnavailable: true } : {}),
            ...(remoteSender.groupReplyUnavailable ? { groupReplyUnavailable: true } : {}) } }
          : remoteSender?.kind === 'plugin'
            ? { sourcePlugin: remoteSender.sourcePlugin }
            : {}),
      } as AgentInputQueuedMessage;
      bindTaskActionInput(targetSessionId, item, taskActionDeliveryGuard);
      return item;
    },
    steerQueuedMessage: vi.fn(async (sessionId, item) => {
      await taskActionInputGuard(sessionId, item)?.();
      steeredItem = item;
      return true;
    }),
    getQueueSnapshot: async () => ({ pendingQueue: [...queue], consumingClientIds: [] }),
    replaceQueuedMessage: (_sessionId, clientId, next) => {
      const idx = queue.findIndex((item) => item.clientId === clientId);
      if (idx < 0) return false;
      queue[idx] = next;
      return true;
    },
    removeQueuedMessage: (_sessionId, clientId) => {
      const before = queue.length;
      queue = queue.filter((item) => item.clientId !== clientId);
      return queue.length !== before;
    },
    steerStoredQueuedMessage: vi.fn(async () => ({ kind: 'steered' as const })),
    holdQueuedMessage: vi.fn((_sessionId, clientId) => {
      const item = queue.find((candidate) => candidate.clientId === clientId);
      if (item) item.held = true;
    }),
    releaseQueueHold: vi.fn((_sessionId) => {
      for (const item of queue) delete item.held;
    }),
    moveQueuedMessage: (_sessionId, clientId, position) => {
      const idx = queue.findIndex((item) => item.clientId === clientId);
      if (idx < 0) return null;
      const [item] = queue.splice(idx, 1);
      const target = Math.min(position, queue.length);
      queue.splice(target, 0, item!);
      return target;
    },
    createId: () => 'generated-id',
    detachSessionModelGroup: async () => false, readSessionContextWindow: async () => null, commitSessionContextWindowBudget: async () => undefined,
    ...extras,
  };
  const controlService = createSessionControlService(serviceDeps);
  const handlers = new Map<string, (event: unknown, value: unknown) => Promise<unknown>>();
  const sessionControl: SessionHandoffControlDeps = {
    getSessionRuntime: (params) => controlService.getSessionRuntime(params),
    setSessionRuntime: (params) => controlService.setSessionRuntime(params),
    stopSessionTurn: (params) => controlService.stopSessionTurn(params),
    controlSession: (params) => controlService.controlSession(params),
    listSessionQueue: async (sessionId) =>
      sessionId === 'studio-task'
        ? {
            ok: true,
            queueStall: { queuedMessageId: 'q-1', reason: 'dispatch_blocked' },
            messages: queue.map((item, position) => ({
              queuedMessageId: item.clientId,
              position,
              source: item.origin?.kind === 'session' ? 'session' : 'user',
              sourceLabel: item.origin?.kind === 'session' ? (item.origin.senderSessionTitle ?? null) : null,
              enqueuedAtMs: 1000,
              content: item.text,
              consuming: false,
            })),
          }
        : { ok: false, errorCode: 'NOT_FOUND', message: 'missing' },
    steerSession: (params) => controlService.steerSession(params),
    updateQueuedMessage: (params) => controlService.updateQueuedMessage(params),
    cancelQueuedMessage: (params) => controlService.cancelQueuedMessage(params),
    steerQueuedMessage: (params) => controlService.steerQueuedMessage(params),
    moveQueuedMessage: (params) => controlService.moveQueuedMessage(params),
    holdQueuedMessage: (params) => controlService.holdQueuedMessage(params),
    ...(extras.readSessionContextWindow && extras.commitSessionContextWindowBudget
      ? {
          getSessionContextWindow: (params: { targetSessionId: string }) => controlService.getSessionContextWindow(params),
          setSessionContextWindow: (params: Parameters<typeof controlService.setSessionContextWindow>[0]) => controlService.setSessionContextWindow(params),
        }
      : {}),
    ...(extras.detachSessionModelGroup ? { supportsModelGroupDetach: true } : {}),
  };

  registerSessionHandoffHandlers(
    { handle: (channel, fn) => { handlers.set(channel, fn as (event: unknown, value: unknown) => Promise<unknown>); } },
    {
      send: async () => ({ ok: true, agentKind: 'codex', wakeKind: 'queued', targetTitle: null, targetLastUserSendAt: null }),
      sessionControl,
      validate: (_source, input) => validateRemoteTaskActionReceipt('studio-1', input),
    },
  );
  const receiver = handlers.get(DL_SESSION_HANDOFF_CHANNEL)!;
  const invoke = async (_deviceId: string, _channel: string, args: unknown[], options?: { preSend?: () => void }): Promise<InvokeResultPayload> => {
    options?.preSend?.();
    const result = await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'macbook-1', channel: DL_SESSION_HANDOFF_CHANNEL } as DeviceLinkInvokeContext,
      () => receiver({}, args[0]),
    );
    if (sender.legacyPeer && (args[0] as { action?: string }).action === 'task-action-capability') {
      const { taskActionLease: _lease, ...legacy } = result as Record<string, unknown>;
      return { ok: true, result: legacy };
    }
    return { ok: true, result };
  };
  const remote = createRemoteSessionControl({
    captureAccess: () => () => {},
    ...(sender.inboundAccessBlock ? { inboundAccessBlock: sender.inboundAccessBlock } : {}),
    resolveSender: sender.resolveSender ?? (async (callerSessionId) => ({ sessionId: callerSessionId ?? 'lead-1', title: 'Lead' })),
    invoke,
  });

  return {
    remote,
    queue,
    setQueue: (items: AgentInputQueuedMessage[]) => { queue = items; },
    getQueue: () => queue,
    getSteeredItem: () => steeredItem,
    releaseHold: () => serviceDeps.releaseQueueHold('studio-task'),
  };
}

describe('createRemoteSessionControl', () => {
  it.each(['steer', 'queue-update'] as const)('can revoke a leased %s that timed out before admission', async action => {
    let authorized = true;
    let receiptId = '';
    const deviceId = 'timeout-' + action;
    const remote = createRemoteSessionControl({
      captureAccess: () => () => { if (!authorized) throw new Error('signed out'); },
      resolveSender: async () => ({ sessionId: 'lead-1' }),
      invoke: async (_device, _channel, args) => {
        const wire = args[0] as { action: string; taskActionReceipt: string };
        if (wire.action === 'task-action-capability') {
          return { ok: true, result: { taskActionVersion: 1, taskActionLease: 1, sessionControlVersion: 1 } };
        }
        receiptId = wire.taskActionReceipt;
        throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out before admission'), { inFlight: true });
      },
    });
    const updateLease = vi.fn(async (_device: string, request: Record<string, unknown>): Promise<InvokeResultPayload> =>
      ({ ok: true, result: { unknown: request.renew } }));
    try {
      const input = { deviceId, sessionId: 'studio-task', callerSessionId: 'lead-1', message: 'ping' };
      const result = action === 'steer' ? await remote.steerSession(input)
        : await remote.updateQueuedMessage({ ...input, queuedMessageId: 'q-1' });
      expect(result).toMatchObject({ ok: false, errorCode: action === 'steer' ? 'DELIVERY_UNKNOWN' : 'REMOTE_RESULT_UNKNOWN' });
      setTaskActionLeaseTransport(updateLease);
      await renewTaskActionLeases();
      expect(updateLease).toHaveBeenCalledWith(deviceId, { action: 'task-action-lease', renew: [receiptId], revoke: [] });
      authorized = false;
      await renewTaskActionLeases();
      expect(updateLease).toHaveBeenCalledWith(deviceId, { action: 'task-action-lease', renew: [], revoke: [receiptId] });
    } finally {
      setTaskActionLeaseTransport(null);
      if (receiptId) releaseRemoteTaskActionReceipt(receiptId);
    }
  });

  it('forwards the group reply marker only on strict steer and not on queue-only control operations', async () => {
    const wires: Array<Record<string, unknown>> = [];
    const remote = createRemoteSessionControl({
      captureAccess: () => () => {},
      resolveSender: async () => ({ sessionId: 'group-lane', title: 'Group', sessionRole: 'group' as const, groupReplyUnavailable: true as const }),
      invoke: async (_device, _channel, args) => {
        const wire = args[0] as { action: string };
        if (wire.action === 'task-action-capability') {
          return { ok: true, result: { taskActionVersion: 1, taskActionLease: 1, sessionControlVersion: 1 } };
        }
        wires.push(wire as unknown as Record<string, unknown>);
        if (wire.action === 'queue-steer') return { ok: true, result: { ok: true, queuedMessageId: 'q-1', delivery: 'steered' } };
        if (wire.action === 'queue-move') return { ok: true, result: { ok: true, queuedMessageId: 'q-1', position: 0 } };
        return { ok: true, result: { ok: true, queuedMessageId: 'q-1' } };
      },
    });
    const base = { deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'group-lane' };
    expect(await remote.steerSession({ ...base, message: 'check logs' })).toMatchObject({ ok: true });
    expect(await remote.updateQueuedMessage({ ...base, queuedMessageId: 'q-1', message: 'updated' })).toMatchObject({ ok: true });
    expect(await remote.cancelQueuedMessage({ ...base, queuedMessageId: 'q-1' })).toMatchObject({ ok: true });
    expect(await remote.steerQueuedMessage({ ...base, queuedMessageId: 'q-1' })).toMatchObject({ ok: true });
    expect(await remote.moveQueuedMessage({ ...base, queuedMessageId: 'q-1', position: 0 })).toMatchObject({ ok: true });
    expect(await remote.holdQueuedMessage({ ...base, queuedMessageId: 'q-1' })).toMatchObject({ ok: true });
    expect(wires.map(wire => wire.action)).toEqual(['steer', 'queue-update', 'queue-cancel', 'queue-steer', 'queue-move', 'queue-hold']);
    expect(wires[0]!.sender).toMatchObject({ sessionId: 'group-lane', title: 'Group', groupReplyUnavailable: true });
    for (const wire of wires) {
      expect(wire.sender).toMatchObject({ sessionId: 'group-lane', title: 'Group' });
      expect(wire.sender).not.toHaveProperty('sessionRole');
    }
    for (const wire of wires.slice(1)) expect(wire.sender).not.toHaveProperty('groupReplyUnavailable');
  });

  it('keeps a strict remote steer from a group session out of the group reply route', async () => {
    setRemoteBotSessionLookup(async () => 'ordinary');
    try {
      const f = createRoundTripFixture(undefined, {}, {
        resolveSender: async () => ({ sessionId: 'group-lane', title: 'Group', sessionRole: 'group' as const }),
      });
      expect(await f.remote.steerSession({
        deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'group-lane', message: 'stop and check logs',
      })).toMatchObject({ ok: true });
      const origin = f.getSteeredItem()?.origin;
      expect(origin).toMatchObject({ senderSessionId: 'macbook-1::group-lane', groupReplyUnavailable: true });
      expect(origin).not.toHaveProperty('sessionRole');
      const note = buildWireMessageSourceNote({ origin }, {
        sendToSession: { agentKind: 'codex', supportsRemote: true },
      });
      expect(note).toContain('把结果留在当前任务里');
      expect(note).not.toContain('send_to_session');
    } finally {
      setRemoteBotSessionLookup(null);
    }
  });

  it('preserves a retry-not-started receipt across real transport ends without replay', async () => {
    setRemoteBotSessionLookup(async () => 'ordinary');
    try {
      const rejection = { ok: false as const, errorCode: 'RETRY_NOT_STARTED', message: 'No recoverable input.' };
      const runSessionAction = vi.fn<NonNullable<SessionControlServiceDeps['runSessionAction']>>()
        .mockResolvedValueOnce(rejection)
        .mockResolvedValueOnce({ ok: true, result: { action: 'retry', status: 'requested' } });
      const f = createRoundTripFixture(runSessionAction);
      const retry = { deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1', action: 'retry' as const };

      expect(await f.remote.controlSession(retry)).toEqual(rejection);
      expect(runSessionAction).toHaveBeenCalledTimes(1);
      expect(await f.remote.controlSession(retry)).toEqual({
        ok: true, result: { action: 'retry', status: 'requested' },
      });
      expect(runSessionAction).toHaveBeenCalledTimes(2);
      expect(f.getQueue()).toHaveLength(0);
    } finally {
      setRemoteBotSessionLookup(null);
    }
  });

  it('completes end-to-end runtime, control, steer, and queue operations across real transport ends', async () => {
    setRemoteBotSessionLookup(async () => 'ordinary');
    try {
      const f = createRoundTripFixture();
      const oldSettled = vi.fn(async () => {});
      const oldGuard: TaskActionDeliveryGuard = Object.assign(async () => {}, { onSettled: oldSettled });
      const existing = {
        clientId: 'q-1',
        text: 'initial prompt',
        persistedContent: 'initial prompt',
        model: 'gpt-5',
        effort: 'medium',
        permissionMode: 'ask',
        workingDir: '/repo',
        chatMessage: { clientId: 'q-1', role: 'user', content: 'initial prompt', createdAt: new Date(0).toISOString() },
        createOpts: { agentKind: 'codex', workingDir: '/repo', model: 'gpt-5', permissionMode: 'ask', userPrompt: '' },
        origin: { kind: 'session', senderSessionId: 'macbook-1::lead-1', displayText: 'initial prompt' },
      } as AgentInputQueuedMessage;
      bindTaskActionInput('studio-task', existing, oldGuard);
      f.setQueue([existing]);

      expect(await f.remote.getSessionRuntime('studio-1', 'studio-task')).toMatchObject({
        ok: true,
        runtime: { runtimeGeneration: 3, permissionMode: 'ask', phase: 'running' },
      });
      expect(await f.remote.listSessionQueue('studio-1', 'studio-task')).toMatchObject({
        ok: true,
        queueStall: { queuedMessageId: 'q-1', reason: 'dispatch_blocked' },
        messages: [{ queuedMessageId: 'q-1', content: 'initial prompt' }],
      });

      expect(await f.remote.setSessionRuntime({
        deviceId: 'studio-1', sessionId: 'studio-task', expectedGeneration: 99, patch: { effort: 'high' },
      })).toMatchObject({ ok: false, errorCode: 'CONFLICT' });

      expect(await f.remote.setSessionRuntime({
        deviceId: 'studio-1', sessionId: 'studio-task', expectedGeneration: 3,
        patch: { effort: 'high', permissionMode: 'auto' },
      })).toMatchObject({ ok: true, status: 'applied', generation: 4, permissionMode: 'auto' });

      expect(await f.remote.steerSession({
        deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1', message: 'stop and check logs',
      })).toMatchObject({ ok: true });
      expect(f.getSteeredItem()?.origin).toMatchObject({ senderSessionId: 'macbook-1::lead-1', senderSessionTitle: 'Lead' });

      expect(await f.remote.stopSessionTurn('studio-1', 'studio-task')).toMatchObject({
        ok: true, status: 'waiting-for-safe-point', turnGeneration: 9,
      });
      expect(await f.remote.controlSession({
        deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1', action: 'pause',
      })).toMatchObject({ ok: true, result: { action: 'pause', done: true } });

      expect(await f.remote.updateQueuedMessage({
        deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1',
        queuedMessageId: 'q-1', message: 'updated prompt',
      })).toEqual({ ok: true, queuedMessageId: 'q-1' });
      expect(oldSettled).toHaveBeenCalledOnce();
      const updatedItem = f.getQueue()[0]!;
      expect(updatedItem.text).toBe('updated prompt');
      await expect(taskActionInputGuard('studio-task', updatedItem)!()).resolves.toBeUndefined();

      expect(await f.remote.moveQueuedMessage({
        deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1',
        queuedMessageId: 'q-1', position: 0,
      })).toEqual({ ok: true, queuedMessageId: 'q-1', position: 0 });
      expect(await f.remote.holdQueuedMessage({
        deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1', queuedMessageId: 'q-1',
      })).toEqual({ ok: true, queuedMessageId: 'q-1' });
      expect(f.getQueue()[0]!.held).toBe(true);
      f.releaseHold();
      expect(f.getQueue()[0]!.held).toBeUndefined();
      expect(await f.remote.steerQueuedMessage({
        deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1', queuedMessageId: 'q-1',
      })).toEqual({ ok: true, queuedMessageId: 'q-1', delivery: 'steered' });
      expect(await f.remote.cancelQueuedMessage({
        deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1', queuedMessageId: 'q-1',
      })).toEqual({ ok: true, queuedMessageId: 'q-1' });
      expect(f.getQueue()).toHaveLength(0);
    } finally {
      setRemoteBotSessionLookup(null);
    }
  });

  it('steers one way when this computer does not accept replies, and stops before an older target', async () => {
    setRemoteBotSessionLookup(async () => 'ordinary');
    try {
      const steer = { deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1', message: 'check logs' };
      const current = createRoundTripFixture(undefined, {}, { inboundAccessBlock: () => 'remote-control' });
      expect(await current.remote.steerSession(steer)).toMatchObject({ ok: true });
      expect(current.getSteeredItem()?.origin).toMatchObject({ senderSessionId: 'macbook-1::lead-1', replyUnavailable: true });

      const legacy = createRoundTripFixture(undefined, {}, { inboundAccessBlock: () => 'remote-control', legacyPeer: true });
      expect(await legacy.remote.steerSession(steer)).toEqual({
        ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: LEGACY_TARGET_NEEDS_INBOUND_MESSAGE,
      });
      expect(legacy.getSteeredItem()).toBeNull();
    } finally {
      setRemoteBotSessionLookup(null);
    }
  });

  it('refreshes queued reply availability on leased edits in both directions', async () => {
    setRemoteBotSessionLookup(async () => 'ordinary');
    try {
      let acceptsReplies = false;
      const current = createRoundTripFixture(undefined, {}, { inboundAccessBlock: () => acceptsReplies ? null : 'remote-control' });
      const edit = { deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1', queuedMessageId: 'q-1' };
      expect(await current.remote.steerSession({ ...edit, message: 'initial prompt' })).toMatchObject({ ok: true });
      const initial = current.getSteeredItem()!;
      current.setQueue([{ ...initial, clientId: edit.queuedMessageId, chatMessage: { ...initial.chatMessage, clientId: edit.queuedMessageId } }]);
      expect(await current.remote.updateQueuedMessage({ ...edit, message: 'replies blocked' })).toMatchObject({ ok: true });
      expect(current.getQueue()[0]?.origin).toMatchObject({ replyUnavailable: true });
      acceptsReplies = true;
      expect(await current.remote.updateQueuedMessage({ ...edit, message: 'replies restored' })).toMatchObject({ ok: true });
      expect(current.getQueue()[0]?.origin).toMatchObject({ replyUnavailable: undefined });
    } finally {
      setRemoteBotSessionLookup(null);
    }
  });

  it('surfaces a paused-message rejection verbatim and lets moves pass the paused row', async () => {
    setRemoteBotSessionLookup(async () => 'ordinary');
    try {
      const f = createRoundTripFixture();
      const base = {
        persistedContent: 'prompt',
        model: 'gpt-5',
        effort: 'medium',
        permissionMode: 'ask',
        workingDir: '/repo',
        createOpts: { agentKind: 'codex', workingDir: '/repo', model: 'gpt-5', permissionMode: 'ask', userPrompt: '' },
        origin: { kind: 'session', senderSessionId: 'macbook-1::lead-1', displayText: 'prompt' },
      };
      const held = {
        ...base,
        clientId: 'q-held',
        text: 'stop point',
        held: true,
        chatMessage: { clientId: 'q-held', role: 'user', content: 'stop point', createdAt: new Date(0).toISOString() },
      } as AgentInputQueuedMessage;
      const after = {
        ...base,
        clientId: 'q-2',
        text: 'after stop',
        chatMessage: { clientId: 'q-2', role: 'user', content: 'after stop', createdAt: new Date(0).toISOString() },
      } as AgentInputQueuedMessage;
      f.setQueue([held, after]);

      expect(await f.remote.steerQueuedMessage({
        deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1', queuedMessageId: 'q-held',
      })).toMatchObject({ ok: false, errorCode: 'MESSAGE_HELD' });
      expect(await f.remote.moveQueuedMessage({
        deviceId: 'studio-1', sessionId: 'studio-task', callerSessionId: 'lead-1',
        queuedMessageId: 'q-2', position: 0,
      })).toMatchObject({ ok: true });
      expect(f.getQueue()).toHaveLength(2);
    } finally {
      setRemoteBotSessionLookup(null);
    }
  });
  it.each([
    ['NOT_FOUND', 'Session does not exist', '目标电脑上找不到该任务。'],
    ['UNSUPPORTED_CAPABILITY', 'Partner sessions cannot be controlled here', '目标电脑不支持此查询。'],
  ])('uses a local message for a v1 read rejected with %s', async (errorCode, peerMessage, message) => {
    const remote = createRemoteSessionControl({
      captureAccess: () => () => {},
      resolveSender: async () => ({ sessionId: 'lead-1' }),
      invoke: async (_device, _channel, args) => (args[0] as { action: string }).action === 'task-action-capability'
        ? { ok: true, result: { sessionControlVersion: 1 } }
        : { ok: true, result: { ok: false, errorCode, message: peerMessage } },
    });
    expect(await remote.listSessionQueue('studio-1', 'studio-task')).toEqual({ ok: false, errorCode, message });
  });

  it('preserves queueStall behind held or orca rows and drops held or stale stalls', async () => {
    const query = async (
      messages: Array<Record<string, unknown>>,
      queueStall: { queuedMessageId: string; reason: string },
    ) => {
      const remote = createRemoteSessionControl({
        captureAccess: () => () => {},
        resolveSender: async () => ({ sessionId: 'lead-1' }),
        invoke: async (_device, _channel, args) => (args[0] as { action: string }).action === 'task-action-capability'
          ? { ok: true, result: { sessionControlVersion: 1 } }
          : { ok: true, result: { ok: true, messages, queueStall } },
      });
      return remote.listSessionQueue('studio-1', 'studio-task');
    };
    const msg = (queuedMessageId: string, position: number, extra?: Record<string, unknown>) => ({
      queuedMessageId, position, source: 'user', sourceLabel: null, enqueuedAtMs: 1000,
      content: queuedMessageId, consuming: false, ...extra,
    });

    expect(await query(
      [msg('keep', 0, { held: true }), msg('probe', 1, { held: false }), msg('second', 2, { held: false })],
      { queuedMessageId: 'probe', reason: 'dispatch_blocked' },
    )).toMatchObject({ ok: true, queueStall: { queuedMessageId: 'probe', reason: 'dispatch_blocked' } });

    expect(await query(
      [msg('bridge', 0, { source: 'orca', held: false }), msg('probe', 1, { held: false })],
      { queuedMessageId: 'probe', reason: 'dispatch_blocked' },
    )).toMatchObject({ ok: true, queueStall: { queuedMessageId: 'probe', reason: 'dispatch_blocked' } });

    expect(await query(
      [msg('keep', 0, { held: true }), msg('probe', 1, { held: false })],
      { queuedMessageId: 'keep', reason: 'dispatch_blocked' },
    )).not.toHaveProperty('queueStall');

    expect(await query(
      [msg('first', 0, { held: false }), msg('probe', 1, { held: false })],
      { queuedMessageId: 'probe', reason: 'dispatch_blocked' },
    )).not.toHaveProperty('queueStall');
  });

  it('refuses old peers without sessionControlVersion and reports unknown outcomes on in-flight failures without retrying', async () => {
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      if ((args[0] as { action?: string }).action === 'task-action-capability') {
        return { ok: true, result: { taskActionVersion: 1, plainRequestBody: 1 } };
      }
      throw new Error('should not send mutation to old peer');
    });
    const oldPeerRemote = createRemoteSessionControl({
      captureAccess: () => () => {},
      resolveSender: async () => ({ sessionId: 'lead-1' }),
      invoke,
    });
    expect(await oldPeerRemote.setSessionRuntime({
      deviceId: 'old-mac', sessionId: 's1', expectedGeneration: 1, patch: { effort: 'low' },
    })).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(await oldPeerRemote.getSessionRuntime('old-mac', 's1')).toMatchObject({
      ok: false, errorCode: 'REMOTE_UNSUPPORTED',
    });
    expect(invoke).toHaveBeenCalledTimes(2);

    let calls = 0;
    const flakyInvoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      calls += 1;
      if ((args[0] as { action?: string }).action === 'task-action-capability') {
        return { ok: true, result: { taskActionVersion: 1, plainRequestBody: 1, sessionControlVersion: 1 } };
      }
      throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out waiting for reply'), { inFlight: true });
    });
    const flakyRemote = createRemoteSessionControl({
      captureAccess: () => () => {},
      resolveSender: async () => ({ sessionId: 'lead-1' }),
      invoke: flakyInvoke,
    });
    expect(await flakyRemote.setSessionRuntime({
      deviceId: 'studio-1', sessionId: 's1', expectedGeneration: 1, patch: { effort: 'low' },
    })).toMatchObject({ ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN' });
    expect(calls).toBe(2);

    expect(await flakyRemote.steerSession({
      deviceId: 'studio-1', sessionId: 's1', callerSessionId: 'lead-1', message: 'ping',
    })).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
    expect(calls).toBe(4);
  });

  it('withholds results after post-send owner switch and aborts cleanly when owner switches before send', async () => {
    let active = true;
    const postSendRemote = createRemoteSessionControl({
      captureAccess: () => () => { if (!active) throw new Error('OWNER_SCOPE_CHANGED'); },
      resolveSender: async () => ({ sessionId: 'lead-1' }),
      invoke: async (_device, _channel, args) => {
        if ((args[0] as { action?: string }).action === 'task-action-capability') {
          return { ok: true, result: { taskActionVersion: 1, sessionControlVersion: 1 } };
        }
        active = false;
        return { ok: true, result: { ok: true, status: 'no-active-turn' } };
      },
    });
    expect(await postSendRemote.stopSessionTurn('studio-1', 's1')).toMatchObject({
      ok: false,
      errorCode: 'REMOTE_RESULT_UNKNOWN',
    });

    let preSendActive = true;
    const preSendRemote = createRemoteSessionControl({
      captureAccess: () => () => { if (!preSendActive) throw new Error('OWNER_SCOPE_CHANGED'); },
      resolveSender: async () => ({ sessionId: 'lead-1' }),
      invoke: async (_device, _channel, args, options) => {
        if ((args[0] as { action?: string }).action === 'task-action-capability') {
          return { ok: true, result: { taskActionVersion: 1, sessionControlVersion: 1 } };
        }
        preSendActive = false;
        options?.preSend?.();
        return { ok: true, result: { ok: true, status: 'no-active-turn' } };
      },
    });
    expect(await preSendRemote.stopSessionTurn('studio-1', 's1')).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
    });
  });

  it('reads and changes a remote task context window and leaves smart routing across real transport ends', async () => {
    setRemoteBotSessionLookup(async () => 'ordinary');
    try {
      let budget: number | null = null;
      const commit = vi.fn(async ({ budget: next, beforeMutation }: { sessionId: string; budget: number | null; beforeMutation: () => Promise<void> }) => {
        await beforeMutation();
        budget = next;
      });
      const detach = vi.fn(async (_sessionId: string, guard: () => Promise<void>) => { await guard(); return true; });
      const f = createRoundTripFixture(undefined, {
        readSessionContextWindow: async () => ({
          agent: 'claude-code', providerId: 'anthropic', modelId: 'claude-opus-4-6', compactionPercent: 80,
          bounds: {
            providerId: 'anthropic', defaultWindow: 400_000, maxWindow: 1_000_000, modelLimit: null,
            budget, budgetCustomized: budget !== null,
            defaultEffectiveWindow: 400_000, maxEffectiveWindow: 1_000_000, effectiveWindowsReported: true,
          },
        }),
        commitSessionContextWindowBudget: commit,
        detachSessionModelGroup: detach,
      });
      expect(await f.remote.getSessionContextWindow('studio-1', 'studio-task')).toMatchObject({
        ok: true,
        contextWindow: { currentWindow: 400_000, maxWindow: 1_000_000, options: [{ tokens: 400_000 }, { tokens: 700_000 }, { tokens: 1_000_000 }] },
      });
      expect(await f.remote.setSessionContextWindow({ deviceId: 'studio-1', sessionId: 'studio-task', window: 700_000 }))
        .toMatchObject({ ok: true, changed: true, contextWindow: { currentWindow: 700_000, customized: true } });
      expect(commit).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'studio-task', budget: 700_000 }));
      expect(await f.remote.setSessionContextWindow({ deviceId: 'studio-1', sessionId: 'studio-task', window: 5_000_000 }))
        .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(commit).toHaveBeenCalledTimes(1);

      expect(await f.remote.setSessionRuntime({
        deviceId: 'studio-1', sessionId: 'studio-task', expectedGeneration: 3, patch: { modelGroup: null },
      })).toMatchObject({ ok: true, status: 'applied', detached: true });
      expect(detach).toHaveBeenCalledWith('studio-task', expect.any(Function));
    } finally {
      setRemoteBotSessionLookup(null);
    }
  });

  it('does not send context-window or detach writes to a peer without the capability bits', async () => {
    const oldInvoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      if ((args[0] as { action?: string }).action === 'task-action-capability') {
        return { ok: true, result: { taskActionVersion: 1, sessionControlVersion: 1, sessionControlModelGroup: 1 } };
      }
      throw new Error('old peer should not receive the request');
    });
    const oldRemote = createRemoteSessionControl({
      captureAccess: () => () => {},
      resolveSender: async () => ({ sessionId: 'lead-1' }),
      invoke: oldInvoke,
    });
    expect(await oldRemote.getSessionContextWindow('old-mac', 's1')).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(await oldRemote.setSessionContextWindow({ deviceId: 'old-mac', sessionId: 's1', window: 'max' }))
      .toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(await oldRemote.setSessionRuntime({ deviceId: 'old-mac', sessionId: 's1', expectedGeneration: 3, patch: { modelGroup: null } }))
      .toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(oldInvoke.mock.calls.every(([, , args]) => (args[0] as { action?: string }).action === 'task-action-capability')).toBe(true);
  });

  it('gates remote set_session_runtime(modelGroup) on sessionControlModelGroup capability', async () => {
    const oldInvoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      if ((args[0] as { action?: string }).action === 'task-action-capability') {
        return { ok: true, result: { taskActionVersion: 1, sessionControlVersion: 1 } };
      }
      throw new Error('old peer should not receive set-runtime');
    });
    const oldRemote = createRemoteSessionControl({
      captureAccess: () => () => {},
      resolveSender: async () => ({ sessionId: 'lead-1' }),
      invoke: oldInvoke,
    });
    expect(await oldRemote.setSessionRuntime({
      deviceId: 'old-mac',
      sessionId: 's1',
      expectedGeneration: 3,
      patch: { modelGroup: 'expert' },
    })).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(oldInvoke).toHaveBeenCalledTimes(1);

    const newInvoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      const req = args[0] as { action?: string; patch?: { modelGroup?: string } };
      if (req.action === 'task-action-capability') {
        return { ok: true, result: { taskActionVersion: 1, sessionControlVersion: 1, sessionControlModelGroup: 1 } };
      }
      expect(req.patch).toMatchObject({ modelGroup: 'expert', effort: 'high' });
      return {
        ok: true,
        result: {
          ok: true,
          status: 'applied',
          generation: 4,
          modelGroup: 'expert',
          effectiveProfile: { agentKind: 'claude-code', model: 'claude-opus-4-6', providerId: 'anthropic', effort: 'high', fastMode: false },
          pendingMutation: null,
        },
      };
    });
    const newRemote = createRemoteSessionControl({
      captureAccess: () => () => {},
      resolveSender: async () => ({ sessionId: 'lead-1' }),
      invoke: newInvoke,
    });
    expect(await newRemote.setSessionRuntime({
      deviceId: 'new-mac',
      sessionId: 's1',
      expectedGeneration: 3,
      patch: { modelGroup: 'expert', effort: 'high' },
    })).toMatchObject({ ok: true, status: 'applied', generation: 4, modelGroup: 'expert' });
    expect(newInvoke).toHaveBeenCalledTimes(2);
  });
});

describe('runSubscriptionUsageRequest', () => {
  it.each(['local', 'paired'])('matches menu bar model exclusions and unresolved plugin windows on %s', async device => {
    const now = 1_900_000_000_000;
    const engine = { key: 'test-engine', providerId: 'test-plugin', name: 'Test' };
    const weekly = { label: 'Weekly', windowMinutes: 10_080, resetsAt: now + 86_400_000 };
    const resolved = pluginEngineSource(engine, { updatedAt: now, windows: [
      { ...weekly, models: ['opus'], remainingPercent: 0 },
      { ...weekly, models: ['gemini'], remainingPercent: 90 },
      { ...weekly, models: [], remainingPercent: 50 },
      { ...weekly, remainingPercent: 80 },
    ] }, now, 'resolved');
    const unresolved = pluginEngineSource(engine, { updatedAt: now, windows: [
      { ...weekly, label: 'Gemini weekly', models: [], remainingPercent: 50 },
      { ...weekly, label: 'Claude weekly', models: [], remainingPercent: 75 },
    ] }, now, 'unresolved');
    const projected = projectProviderAccountUsage([resolved, unresolved], engine.providerId, now);
    const result = await runSubscriptionUsageRequest({ action: 'provider-account-usage', providerId: engine.providerId, device }, {
      local: async () => projected, remote: async () => ({ ok: true, result: projected }),
    }, () => {});
    const window = { label: 'Weekly', kind: 'week', windowMinutes: 10_080, resetsAtMs: weekly.resetsAt };
    expect(result.accounts).toEqual([{ ...projected.accounts[0], windows: [
      { ...window, usedPercent: 100, models: ['opus'] }, { ...window, usedPercent: 10, models: ['gemini'] },
      { ...window, usedPercent: 20 },
    ] }, { ...projected.accounts[1], windows: [
      { ...window, label: 'Gemini weekly', usedPercent: 50, models: [] },
      { ...window, label: 'Claude weekly', usedPercent: 25, models: [] },
    ] }]);
  });

  it('returns only validated quota fields from the selected remote provider', async () => {
    const request = { action: 'provider-account-usage' as const, device: 'paired', providerId: 'kimi-coding' };
    const account = { providerId: request.providerId, status: 'available', windows: [{
      kind: 'session', label: '5h', usedPercent: 20, windowMinutes: 300, resetsAtMs: 1_900_000_000_000,
    }], updatedAtMs: null, balances: [], credits: null, creditsUnlimited: null, prepaidUsd: null };
    const remote = vi.fn(async (): Promise<InvokeResultPayload> => ({ ok: true, result: {
      status: 'available', accounts: [{ ...account, identity: 'private' }], privateMetadata: 'private',
    } }));
    const local = vi.fn(), assertCurrent = vi.fn();
    const result = await runSubscriptionUsageRequest(request, { local, remote }, assertCurrent);
    expect(result).toEqual({ scope: 'remote', device: request.device, status: 'available', accounts: [account] });
    expect(remote).toHaveBeenCalledWith('paired', 'maker:provider-account-usage', { providerId: request.providerId }, expect.any(Function));
    expect(assertCurrent).toHaveBeenCalledTimes(2);
    expect(local).not.toHaveBeenCalled();
    const quotaBalance = { unit: 'premiumRequests', remaining: 0, total: null, resetsAtMs: null };
    remote.mockResolvedValueOnce({ ok: true, result: { status: 'available', accounts: [
      { ...account, windows: [], quotaBalances: [{ ...quotaBalance, privateMetadata: 'private' }] },
    ] } });
    await expect(runSubscriptionUsageRequest(request, { local, remote }, assertCurrent)).resolves.toEqual({
      scope: 'remote', device: request.device, status: 'available', accounts: [{ ...account, windows: [], quotaBalances: [quotaBalance] }],
    });
    remote.mockResolvedValueOnce({ ok: true, result: { status: 'available', accounts: [
      { ...account, quotaBalances: [{ ...quotaBalance, unit: 'private-label' }] },
    ] } });
    await expect(runSubscriptionUsageRequest(request, { local, remote }, assertCurrent)).rejects.toThrow('UNAVAILABLE');
    remote.mockResolvedValueOnce({ ok: true, result: { status: 'available', accounts: [{ ...account, providerId: 'other' }] } });
    await expect(runSubscriptionUsageRequest(request, { local, remote }, assertCurrent)).rejects.toThrow('UNAVAILABLE');
    remote.mockResolvedValueOnce({ ok: true, result: { status: 'available', accounts: [{ ...account, windows: [
      { ...account.windows[0], models: [{ privateMetadata: 'private' }] },
    ] }] } });
    await expect(runSubscriptionUsageRequest(request, { local, remote }, assertCurrent)).rejects.toThrow('UNAVAILABLE');
    remote.mockResolvedValueOnce({ ok: false, error: { code: 'NOT_FOUND', message: "No handler for 'maker:provider-account-usage'" } });
    await expect(runSubscriptionUsageRequest(request, { local, remote }, assertCurrent)).rejects.toMatchObject({ code: 'REMOTE_UNSUPPORTED' });
  });

  it('routes local vs remote usage and maps old peers, offline/revoked peers, and owner switches cleanly', async () => {
    const local = vi.fn(async () => ({ scope: 'local', accounts: [{ providerId: 'anthropic', accountId: 'default' }] }));
    const preSendSync = vi.fn();
    const remote = vi.fn(async (_device, _channel, _payload, preSend): Promise<InvokeResultPayload> => {
      preSend();
      return {
        ok: true,
        result: { scope: 'local', accounts: [{ providerId: 'openai', accountId: 'a2' }] },
      };
    });
    const noop = () => {};

    expect(await runSubscriptionUsageRequest({}, { local, remote }, noop, preSendSync)).toEqual({
      scope: 'local', accounts: [{ providerId: 'anthropic', accountId: 'default' }],
    });
    expect(await runSubscriptionUsageRequest({ device: 'local' }, { local, remote }, noop, preSendSync)).toEqual({
      scope: 'local', accounts: [{ providerId: 'anthropic', accountId: 'default' }],
    });
    expect(remote).not.toHaveBeenCalled();

    expect(await runSubscriptionUsageRequest({ providerId: 'openai', device: 'studio-1' }, { local, remote }, noop, preSendSync)).toEqual({
      scope: 'remote', device: 'studio-1', accounts: [{ providerId: 'openai', accountId: 'a2' }],
    });
    expect(preSendSync).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledWith('studio-1', 'maker:subscription-accounts', { action: 'usage', providerId: 'openai' }, expect.any(Function));

    remote.mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] Invalid subscription provider' } });
    await expect(runSubscriptionUsageRequest({ device: 'old-mac' }, { local, remote }, noop, noop))
      .rejects.toMatchObject({ code: 'REMOTE_UNSUPPORTED' });

    remote.mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] Invalid account command' } });
    await expect(runSubscriptionUsageRequest({ device: 'old-mac', providerId: 'openai' }, { local, remote }, noop, noop))
      .rejects.toMatchObject({ code: 'REMOTE_UNSUPPORTED' });

    const missing = createIpcError('NOT_FOUND', 'Subscription provider does not exist');
    remote.mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message: missing.message } });
    await expect(runSubscriptionUsageRequest({ device: 'studio-1', providerId: 'gone' }, { local, remote }, noop, noop))
      .rejects.toMatchObject({ code: 'SUBSCRIPTION_PROVIDER_NOT_FOUND' });
    local.mockRejectedValueOnce(missing);
    await expect(runSubscriptionUsageRequest({ providerId: 'gone' }, { local, remote }, noop, noop))
      .rejects.toMatchObject({ code: 'SUBSCRIPTION_PROVIDER_NOT_FOUND' });

    remote.mockRejectedValueOnce(new DeviceLinkError('DEVICE_OFFLINE', 'offline'));
    await expect(runSubscriptionUsageRequest({ device: 'sleeping-mac' }, { local, remote }, noop, noop))
      .rejects.toMatchObject({ code: 'REMOTE_DEVICE_OFFLINE' });

    remote.mockResolvedValueOnce({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } });
    await expect(runSubscriptionUsageRequest({ device: 'revoked-mac' }, { local, remote }, noop, noop))
      .rejects.toMatchObject({ code: 'REMOTE_ACCESS_REVOKED' });

    let current = true;
    remote.mockImplementationOnce(async () => {
      current = false;
      return { ok: true, result: { scope: 'local', accounts: [{ providerId: 'openai', accountId: 'leaked' }] } };
    });
    await expect(
      runSubscriptionUsageRequest({ device: 'studio-1' }, { local, remote }, () => { if (!current) throw new Error('Account changed'); }, noop),
    ).rejects.toThrow('Account changed');
  });
});
