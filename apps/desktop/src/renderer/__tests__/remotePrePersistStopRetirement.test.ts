// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentInputProjection, AgentInputQueuedMessage } from '../../shared/agentInputQueue';
import type { Message } from '@/lib/ccAgent.types';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({})),
  updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({ agentKind: 'acp', remoteHostId: null, sdkSessionId: null })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '', getUserPromptRevision: () => undefined }));
vi.mock('@/lib/memorySettingsStore', () => ({ getMakerMemoryEnabled: () => true }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((content: string) => ({ text: content, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (text: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  }),
}));
vi.mock('@/features/device-link/refreshRemoteSessions', () => ({
  refreshRemoteDeviceSessions: vi.fn(),
}));

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { makerChatStore } from '@/lib/makerChatStore';
import * as sessionService from '@/lib/sessionService';
import { clearSessionStarting, getStartingSessionIds, markSessionStarting } from '@/lib/sessionStartingStore';
import { confirmRemoteUsers, projectRemoteUsers } from '@/lib/remoteUserHandoff';

const DEVICE = 'lucca-host';
let serial = 0;

function emitter<T>() {
  const listeners = new Set<(payload: T) => void>();
  return {
    on: (cb: (payload: T) => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    emit: (payload: T) => {
      for (const cb of listeners) cb(payload);
    },
  };
}

function setupRemoteHarness(options?: {
  includeWithdrawnOnStop?: boolean;
  enqueueGate?: Promise<void>;
  stopGate?: Promise<void>;
}) {
  const sessionId = `remote-pre-persist-stop-${++serial}`;
  const includeWithdrawnOnStop = options?.includeWithdrawnOnStop ?? true;
  let sequence = 0;
  const persisted = new Map<string, Message>();
  const aroundCalls: string[] = [];
  const hostState = {
    queue: [] as AgentInputQueuedMessage[],
    dispatchClientId: null as string | null,
    withdrawn: [] as string[],
    queuePaused: false,
  };
  const makeProjection = (overrides?: Partial<AgentInputProjection>): AgentInputProjection => ({
    sessionId,
    pendingQueue: [...hostState.queue],
    steeringQueueClientIds: [],
    queuePaused: hostState.queuePaused,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    recovery: null,
    errorRetryText: null,
    credentialSwitchWait: null,
    clearBoundaryMs: null,
    inputDeliveryVersion: 1,
    queueSnapshot: {
      host: 'lucca',
      sequence: ++sequence,
      dispatchClientId: hostState.dispatchClientId,
    },
    ...(hostState.withdrawn.length ? { withdrawnQueueClientIds: [...hostState.withdrawn] } : {}),
    ...overrides,
  });

  const push = emitter<{ deviceId: string; channel: string; payload: unknown }>();
  const localCreated = emitter<{ sessionId: string; message: Message }>();
  const presence = emitter<{ deviceId: string; online: boolean }>();
  const status = emitter<{ status: string; directDataDeviceIds?: string[] }>();
  const localStop = vi.fn(async (_sid: string, _opts?: unknown) => makeProjection());
  const localResume = vi.fn(async () => makeProjection());
  const localEnqueue = vi.fn(async (_sid: string, queued: AgentInputQueuedMessage) =>
    makeProjection({ pendingQueue: [], queueSnapshot: { host: 'local', sequence: ++sequence, dispatchClientId: queued.clientId } }),
  );
  const enqueuedItems: AgentInputQueuedMessage[] = [];
  let enqueueCallIndex = 0;
  let getProjectionCalls = 0;
  let nextGetProjectionGate: Promise<void> | undefined;

  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[] = []) => {
    if (channel === 'maker:input:get-projection') {
      getProjectionCalls += 1;
      const gate = nextGetProjectionGate;
      nextGetProjectionGate = undefined;
      if (gate) await gate;
      return makeProjection();
    }
    if (channel === 'maker:input:enqueue') {
      const item = args[1] as AgentInputQueuedMessage;
      enqueuedItems.push(item);
      const callIdx = enqueueCallIndex++;
      if (callIdx === 0 && options?.enqueueGate) {
        const snapshotAtEnqueue = makeProjection({
          pendingQueue: [],
          queueSnapshot: { host: 'lucca', sequence: ++sequence, dispatchClientId: item.clientId },
        });
        await options.enqueueGate;
        return snapshotAtEnqueue;
      }
      if (hostState.dispatchClientId === null && !hostState.queuePaused) {
        hostState.dispatchClientId = item.clientId;
        return makeProjection();
      }
      hostState.queue.push(item);
      return makeProjection();
    }
    if (channel === 'maker:input:stop') {
      if (options?.stopGate) await options.stopGate;
      const stopOpts = args[1] as { keepQueue?: boolean; pauseQueue?: boolean } | undefined;
      const activeId = hostState.dispatchClientId;
      hostState.dispatchClientId = null;
      if (activeId && !persisted.has(activeId) && includeWithdrawnOnStop) {
        hostState.withdrawn.push(activeId);
      }
      if (!stopOpts?.keepQueue) {
        for (const q of hostState.queue) {
          if (includeWithdrawnOnStop) hostState.withdrawn.push(q.clientId);
        }
        hostState.queue = [];
        hostState.queuePaused = false;
      } else {
        hostState.queuePaused = Boolean(stopOpts?.pauseQueue && hostState.queue.length > 0);
      }
      return makeProjection();
    }
    if (channel === 'local-db:messages:around-client-id') {
      const clientId = args[1] as string;
      aroundCalls.push(clientId);
      const row = persisted.get(clientId);
      if (!row) throw new Error('[NOT_FOUND] Message not found');
      return [row];
    }
    if (channel === 'local-db:messages:list') {
      return [...persisted.values()];
    }
    return null;
  });

  const noop = () => () => {};
  vi.stubGlobal('electronAPI', {
    logToMain: vi.fn(),
    maker: {
      onInputProjection: noop,
      input: {
        getProjection: vi.fn(async () => makeProjection()),
        enqueue: localEnqueue,
        stop: localStop,
        resume: localResume,
      },
      onEvent: noop,
      onStatusChanged: noop,
      onInteractionRequest: noop,
      onInteractionDismissed: noop,
    },
    localDb: { messages: { onCreated: localCreated.on, onDeleted: noop } },
    deviceLink: {
      invoke,
      onRemotePush: push.on,
      onPresenceChanged: presence.on,
      onStatusChanged: status.on,
    },
    remoteOutbox: {
      list: async () => [],
      upsert: async () => {},
      remove: async () => {},
      removeSession: async () => {},
    },
  });

  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  remoteProjectsStore.setDeviceSessions(DEVICE, 'Lucca', [{ id: sessionId }] as never);
  remoteProjectsStore.pinSessionOrigin(DEVICE, sessionId);
  presence.emit({ deviceId: DEVICE, online: true });

  return {
    sessionId,
    hostState,
    persisted,
    aroundCalls,
    enqueuedItems,
    getProjectionCallCount: () => getProjectionCalls,
    setNextGetProjectionGate: (gate: Promise<void> | undefined) => {
      nextGetProjectionGate = gate;
    },
    invoke,
    localStop,
    localEnqueue,
    emitLocalPersistedMessage: (sid: string, message: Message) => {
      localCreated.emit({ sessionId: sid, message });
    },
    pushProjection: (overrides?: Partial<AgentInputProjection>) =>
      push.emit({ deviceId: DEVICE, channel: 'maker:input:projection', payload: makeProjection(overrides) }),
    emitPersistedMessage: (message: Message) => {
      persisted.set(message.clientId, message);
      push.emit({
        deviceId: DEVICE,
        channel: 'local-db:messages:created',
        payload: { sessionId, message },
      });
    },
    advance: (ms: number) => vi.advanceTimersByTimeAsync(ms),
  };
}

beforeEach(() => {
  dataOwnerTesting.reset();
  setDataOwnerGeneration('pre-persist-stop-owner', 1);
  vi.useFakeTimers();
});

afterEach(() => {
  makerChatStore.__teardownGlobalListeners();
  remoteProjectsStore.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  dataOwnerTesting.reset();
});

describe('Stop pressed before the message is acknowledged', () => {
  const stopChoice = { keepQueue: true, pauseQueue: true, stopTrigger: 'stop-button' } as const;

  it('stops a remote message again once the computer acknowledges it, and leaves a message sent afterwards alone', async () => {
    const enqueueGate = Promise.withResolvers<void>();
    const h = setupRemoteHarness({ enqueueGate: enqueueGate.promise });
    const stops = () => h.invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:stop').map(([, , args]) => args?.[1]);

    await makerChatStore.sendMessage(h.sessionId, 'stop me', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    makerChatStore.stopSession(h.sessionId, stopChoice);
    await h.advance(0);
    expect(stops()).toHaveLength(1);

    await makerChatStore.sendMessage(h.sessionId, 'keep me', 'acp-model', 'medium', 'default', '/work');
    enqueueGate.resolve();
    await h.advance(1_000);

    expect(h.enqueuedItems.map((item) => item.text)).toEqual(['stop me', 'keep me']);
    expect(stops()).toEqual([expect.objectContaining(stopChoice), expect.objectContaining(stopChoice)]);
  });

  it('stops a remote message that is accepted while a Resume is in flight when that Resume then fails', async () => {
    const enqueueGate = Promise.withResolvers<void>();
    const resumeGate = Promise.withResolvers<void>();
    const h = setupRemoteHarness({ enqueueGate: enqueueGate.promise });
    const base = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (deviceId, channel, args) => {
      if (channel === 'maker:input:resume') {
        await resumeGate.promise;
        throw new Error('offline');
      }
      return base(deviceId, channel, args);
    });
    const stops = () => h.invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:stop').length;

    await makerChatStore.sendMessage(h.sessionId, 'stop me', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    makerChatStore.stopSession(h.sessionId, stopChoice);
    makerChatStore.resumeQueue(h.sessionId);
    await h.advance(0);
    enqueueGate.resolve();
    await h.advance(1_000);
    resumeGate.resolve();
    await h.advance(1_000);

    expect(stops()).toBe(2);
  });

  it.each([
    ['stops a local message again once it is accepted', false, 2],
    ['drops the pending stop when the queue is resumed first', true, 1],
  ] as const)('%s', async (_label, resumeFirst, expectedStops) => {
    const h = setupRemoteHarness();
    const localSessionId = `local-stop-before-ack-${++serial}`;
    const gate = Promise.withResolvers<void>();
    const enqueue = h.localEnqueue.getMockImplementation()!;
    h.localEnqueue.mockImplementationOnce(async (...args) => { await gate.promise; return enqueue(...args); });

    const sending = makerChatStore.sendMessage(localSessionId, 'stop me', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    makerChatStore.stopSession(localSessionId, stopChoice);
    if (resumeFirst) makerChatStore.resumeQueue(localSessionId);
    await h.advance(0);
    expect(h.localStop).toHaveBeenCalledTimes(1);
    gate.resolve();
    await sending;
    await h.advance(0);

    expect(h.localStop).toHaveBeenCalledTimes(expectedStops);
    expect(h.localStop).toHaveBeenLastCalledWith(localSessionId, expect.objectContaining(stopChoice));
    makerChatStore.purgeSession(localSessionId);
  });

  it('keeps the pending stop when the Resume that would have dropped it fails', async () => {
    const h = setupRemoteHarness();
    const localSessionId = `local-stop-resume-refused-${++serial}`;
    const gate = Promise.withResolvers<void>();
    const enqueue = h.localEnqueue.getMockImplementation()!;
    h.localEnqueue.mockImplementationOnce(async (...args) => { await gate.promise; return enqueue(...args); });
    const input = (globalThis as unknown as { electronAPI: { maker: { input: Record<string, unknown> } } }).electronAPI.maker.input;
    input.resume = vi.fn(async () => { throw new Error('offline'); });

    const sending = makerChatStore.sendMessage(localSessionId, 'stop me', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    makerChatStore.stopSession(localSessionId, stopChoice);
    makerChatStore.resumeQueue(localSessionId);
    await h.advance(0);
    gate.resolve();
    await sending;
    await h.advance(0);

    expect(h.localStop).toHaveBeenCalledTimes(2);
    makerChatStore.purgeSession(localSessionId);
  });

  it('still stops a message that is accepted while a Resume is in flight and then fails', async () => {
    const h = setupRemoteHarness();
    const localSessionId = `local-stop-accepted-during-resume-${++serial}`;
    const sendGate = Promise.withResolvers<void>();
    const resumeGate = Promise.withResolvers<void>();
    const enqueue = h.localEnqueue.getMockImplementation()!;
    h.localEnqueue.mockImplementationOnce(async (...args) => { await sendGate.promise; return enqueue(...args); });
    const input = (globalThis as unknown as { electronAPI: { maker: { input: Record<string, unknown> } } }).electronAPI.maker.input;
    input.resume = vi.fn(async () => { await resumeGate.promise; throw new Error('offline'); });

    const sending = makerChatStore.sendMessage(localSessionId, 'stop me', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    makerChatStore.stopSession(localSessionId, stopChoice);
    makerChatStore.resumeQueue(localSessionId);
    await h.advance(0);
    sendGate.resolve();
    await sending;
    await h.advance(0);
    expect(h.localStop).toHaveBeenCalledTimes(2);

    resumeGate.resolve();
    await h.advance(0);
    makerChatStore.purgeSession(localSessionId);
  });

  describe('Continue and Retry', () => {
    const continuing = () => vi.mocked(sessionService.get).mockResolvedValue({
      agentKind: 'acp', remoteHostId: null, sdkSessionId: null, workingDir: '/work',
      model: 'acp-model', effort: 'medium', permissionMode: 'default',
    } as never);

    it('stops a continuation again once the computer accepts it when Stop was pressed while it was being sent', async () => {
      const h = setupRemoteHarness();
      const localSessionId = `continue-stop-before-ack-${++serial}`;
      continuing();
      const gate = Promise.withResolvers<void>();
      const enqueue = h.localEnqueue.getMockImplementation()!;
      h.localEnqueue.mockImplementationOnce(async (...args) => { await gate.promise; return enqueue(...args); });

      const sending = makerChatStore.sendUiTrigger(localSessionId, 'continue please');
      await h.advance(0);
      expect(h.localEnqueue).toHaveBeenCalledTimes(1);
      makerChatStore.stopSession(localSessionId, stopChoice);
      await h.advance(0);
      expect(h.localStop).toHaveBeenCalledTimes(1);
      gate.resolve();
      await sending;
      await h.advance(0);

      expect(h.localStop).toHaveBeenCalledTimes(2);
      makerChatStore.purgeSession(localSessionId);
    });

    it.each([
      ['a retry', 'retry'],
      ['a queue resume', 'resume'],
    ] as const)('stops %s again once the computer accepts it when Stop was pressed while it was in flight', async (_label, action) => {
      const h = setupRemoteHarness();
      const localSessionId = `${action}-stop-in-flight-${++serial}`;
      const idle = await h.localStop.getMockImplementation()!(localSessionId);
      const gate = Promise.withResolvers<void>();
      const accepted = async () => { await gate.promise; return idle; };
      const input = (globalThis as unknown as { electronAPI: { maker: { input: Record<string, unknown> } } }).electronAPI.maker.input;
      if (action === 'retry') input.retryLastError = vi.fn(accepted);
      else input.resume = vi.fn(accepted);

      const running = action === 'retry'
        ? makerChatStore.retryLastError(localSessionId)
        : Promise.resolve(makerChatStore.resumeQueue(localSessionId));
      await h.advance(0);
      makerChatStore.stopSession(localSessionId, stopChoice);
      await h.advance(0);
      expect(h.localStop).toHaveBeenCalledTimes(1);
      gate.resolve();
      await running;
      await h.advance(0);

      expect(h.localStop).toHaveBeenCalledTimes(2);
      makerChatStore.purgeSession(localSessionId);
    });

    it('does not show a stopped retry as starting again', async () => {
      const h = setupRemoteHarness();
      const localSessionId = `retry-stopped-not-starting-${++serial}`;
      const idle = await h.localStop.getMockImplementation()!(localSessionId);
      const gate = Promise.withResolvers<void>();
      const input = (globalThis as unknown as { electronAPI: { maker: { input: Record<string, unknown> } } }).electronAPI.maker.input;
      input.retryLastError = vi.fn(async () => {
        await gate.promise;
        return { ...idle, pendingQueue: [{ clientId: 'retried', text: 'again', createOpts: {} }], queuePaused: false };
      });

      const retrying = makerChatStore.retryLastError(localSessionId);
      await h.advance(0);
      makerChatStore.stopSession(localSessionId, stopChoice);
      await h.advance(0);
      gate.resolve();
      await retrying;
      await h.advance(0);

      expect(h.localStop).toHaveBeenCalledTimes(2);
      expect(getStartingSessionIds().has(localSessionId)).toBe(false);
      makerChatStore.purgeSession(localSessionId);
    });

    it('leaves the error alone when Stop cancelled the continuation before it was sent', async () => {
      const h = setupRemoteHarness();
      const localSessionId = `continue-cancelled-${++serial}`;
      continuing();
      const recovery = makerChatStore.beginRecoveryWindow(localSessionId);
      makerChatStore.stopSession(localSessionId, stopChoice);

      await makerChatStore.continueAfterSilentStop(localSessionId);
      await h.advance(0);

      expect(h.localEnqueue).not.toHaveBeenCalled();
      recovery.end();
      makerChatStore.purgeSession(localSessionId);
    });

    it('brings the starting state back when stopping a local message that is still starting cannot be delivered', async () => {
      const h = setupRemoteHarness();
      const localSessionId = `local-stop-rejected-${++serial}`;
      markSessionStarting(localSessionId, 'starting-message');
      h.localStop.mockRejectedValueOnce(new Error('local stop failed'));

      makerChatStore.stopSession(localSessionId, stopChoice);
      expect(getStartingSessionIds().has(localSessionId)).toBe(false);
      await h.advance(0);

      expect(getStartingSessionIds().has(localSessionId)).toBe(true);
      clearSessionStarting(localSessionId);
      makerChatStore.purgeSession(localSessionId);
    });

    it('does not send a continuation or retry after Stop was pressed while the recovery was still being prepared', async () => {
      const h = setupRemoteHarness();
      const localSessionId = `continue-stop-while-preparing-${++serial}`;
      continuing();
      const recovery = makerChatStore.beginRecoveryWindow(localSessionId);

      makerChatStore.stopSession(localSessionId, stopChoice);
      await makerChatStore.sendUiTrigger(localSessionId, 'continue please');
      await makerChatStore.retryLastError(localSessionId);
      await h.advance(0);
      expect(h.localEnqueue).not.toHaveBeenCalled();

      expect(recovery.stopped()).toBe(true);
      recovery.end();
      await makerChatStore.sendUiTrigger(localSessionId, 'continue again');
      await h.advance(0);
      expect(h.localEnqueue).toHaveBeenCalledTimes(1);
      makerChatStore.purgeSession(localSessionId);
    });
  });
});

describe('remote pre-persist Stop optimistic retirement', () => {
  it('immediately removes a cancelled pre-persist remote bubble on Stop so subsequent turns never push it to the bottom', async () => {
    const h = setupRemoteHarness({ includeWithdrawnOnStop: true });

    await makerChatStore.sendMessage(h.sessionId, 'accidental screenshot', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    const firstClientId = h.enqueuedItems[0]!.clientId;
    expect(makerChatStore.getSnapshot(h.sessionId).messages).toEqual([
      expect.objectContaining({ clientId: firstClientId, isPendingPersist: true }),
    ]);

    makerChatStore.stopSession(h.sessionId, { keepQueue: true, pauseQueue: true });
    await h.advance(0);

    expect(makerChatStore.getSnapshot(h.sessionId).messages).toEqual([]);
    expect(h.aroundCalls).toEqual([]);

    await makerChatStore.sendMessage(h.sessionId, 'ignore my previous message', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    const secondClientId = h.enqueuedItems[1]!.clientId;
    h.emitPersistedMessage({
      id: 'db-m2',
      clientId: secondClientId,
      sessionId: h.sessionId,
      role: 'user',
      content: 'ignore my previous message',
      toolUseId: null,
      agentMeta: null,
      createdAt: '2026-12-29T20:14:33.006Z',
    });
    h.emitPersistedMessage({
      id: 'db-a2',
      clientId: 'assistant-reply-2',
      sessionId: h.sessionId,
      role: 'assistant',
      content: 'No problem, ignored.',
      toolUseId: null,
      agentMeta: null,
      createdAt: '2026-12-29T20:14:40.047Z',
    });
    await h.advance(0);

    const historyIds = new Set([secondClientId, 'assistant-reply-2']);
    const projected = projectRemoteUsers(
      confirmRemoteUsers(makerChatStore.getSnapshot(h.sessionId).messages, historyIds, historyIds),
      historyIds,
    );
    expect(projected.map((message) => message.clientId)).toEqual([secondClientId, 'assistant-reply-2']);
  });

  it('reconciles immediately against an older host that omits withdrawnQueueClientIds on Stop, removing cancelled sends without deleting persisted or queued messages', async () => {
    const h = setupRemoteHarness({ includeWithdrawnOnStop: false });

    await makerChatStore.sendMessage(h.sessionId, 'cancelled before persist', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    const cancelledId = h.enqueuedItems[0]!.clientId;

    makerChatStore.__applyStatusUpdateForTest(h.sessionId, {
      sessionId: h.sessionId,
      status: 'Running',
      isRunning: true,
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
    });
    await makerChatStore.sendMessage(h.sessionId, 'queued behind', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    const queuedId = h.enqueuedItems[1]!.clientId;
    expect(makerChatStore.getSnapshot(h.sessionId).pendingQueue.map((q) => q.clientId)).toEqual([queuedId]);

    makerChatStore.stopSession(h.sessionId, { keepQueue: true, pauseQueue: true });
    await h.advance(0);

    expect(h.aroundCalls).toEqual([cancelledId]);
    expect(makerChatStore.getSnapshot(h.sessionId).messages).toEqual([]);
    expect(makerChatStore.getSnapshot(h.sessionId).pendingQueue.map((q) => q.clientId)).toEqual([queuedId]);

    const hPersisted = setupRemoteHarness({ includeWithdrawnOnStop: false });
    await makerChatStore.sendMessage(hPersisted.sessionId, 'already persisted', 'acp-model', 'medium', 'default', '/work');
    await hPersisted.advance(0);
    const persistedId = hPersisted.enqueuedItems[0]!.clientId;
    hPersisted.persisted.set(persistedId, {
      id: 'db-persisted',
      clientId: persistedId,
      sessionId: hPersisted.sessionId,
      role: 'user',
      content: 'already persisted',
      toolUseId: null,
      agentMeta: null,
      createdAt: '2026-12-29T20:14:28.000Z',
    });

    makerChatStore.stopSession(hPersisted.sessionId, { keepQueue: true, pauseQueue: true });
    await hPersisted.advance(0);

    expect(hPersisted.aroundCalls).toEqual([persistedId]);
    const hydratedMessages = makerChatStore.getSnapshot(hPersisted.sessionId).messages;
    expect(hydratedMessages).toEqual([
      expect.objectContaining({ clientId: persistedId, id: 'db-persisted', content: 'already persisted' }),
    ]);
    expect(hydratedMessages[0]?.isPendingPersist).toBeUndefined();
  });

  it('reconciles cleanly when Stop returns before an in-flight enqueue resolves on an older host', async () => {
    const enqueueGate = Promise.withResolvers<void>();
    const h = setupRemoteHarness({ includeWithdrawnOnStop: false, enqueueGate: enqueueGate.promise });

    const sending = makerChatStore.sendMessage(h.sessionId, 'in-flight enqueue', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    await sending;
    const firstClientId = h.enqueuedItems[0]!.clientId;

    makerChatStore.stopSession(h.sessionId, { keepQueue: true, pauseQueue: true });
    await h.advance(0);

    enqueueGate.resolve();
    await h.advance(0);

    expect(h.aroundCalls).toEqual([firstClientId]);
    expect(makerChatStore.getSnapshot(h.sessionId).messages).toEqual([]);
  });

  it('retains a pending queued optimistic record across a stop race until the fresh projection arrives on an older host', async () => {
    const enqueueGate = Promise.withResolvers<void>();
    const h = setupRemoteHarness({ includeWithdrawnOnStop: false, enqueueGate: enqueueGate.promise });

    makerChatStore.__applyStatusUpdateForTest(h.sessionId, {
      sessionId: h.sessionId,
      status: 'Running',
      isRunning: true,
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
    });

    const sending = makerChatStore.sendMessage(h.sessionId, 'queued during stop race', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    await sending;
    const queuedClientId = h.enqueuedItems[0]!.clientId;
    expect(makerChatStore.getSnapshot(h.sessionId).messages).toEqual([]);
    expect(makerChatStore.getSnapshot(h.sessionId).pendingQueue).toEqual([
      expect.objectContaining({ clientId: queuedClientId, isPendingEnqueue: true }),
    ]);

    makerChatStore.stopSession(h.sessionId, { keepQueue: false });
    await h.advance(0);

    h.hostState.queue = [];
    h.hostState.dispatchClientId = null;
    enqueueGate.resolve();
    await h.advance(0);

    expect(h.aroundCalls).toEqual([queuedClientId]);
    expect(makerChatStore.getSnapshot(h.sessionId).pendingQueue).toEqual([]);
    expect(makerChatStore.getSnapshot(h.sessionId).messages).toEqual([]);
  });

  it('starts a current-epoch projection refresh instead of reusing a stale in-flight getProjection after a stop race', async () => {
    const enqueueGate = Promise.withResolvers<void>();
    const staleProjectionGate = Promise.withResolvers<void>();
    const h = setupRemoteHarness({
      includeWithdrawnOnStop: false,
      enqueueGate: enqueueGate.promise,
    });

    makerChatStore.__applyStatusUpdateForTest(h.sessionId, {
      sessionId: h.sessionId,
      status: 'Running',
      isRunning: true,
      tokenUsage: 0,
      contextTokens: 0,
      contextWindow: 0,
    });

    const sending = makerChatStore.sendMessage(h.sessionId, 'queued with stale refresh', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    await sending;
    const queuedClientId = h.enqueuedItems[0]!.clientId;

    const callsBeforeRefresh = h.getProjectionCallCount();
    h.setNextGetProjectionGate(staleProjectionGate.promise);
    makerChatStore.ensureInitialMessages(h.sessionId);
    await h.advance(0);
    expect(h.getProjectionCallCount()).toBe(callsBeforeRefresh + 1);

    makerChatStore.stopSession(h.sessionId, { keepQueue: false });
    await h.advance(0);

    h.hostState.queue = [];
    h.hostState.dispatchClientId = null;
    enqueueGate.resolve();
    await h.advance(0);

    expect(h.getProjectionCallCount()).toBeGreaterThanOrEqual(callsBeforeRefresh + 2);
    expect(h.aroundCalls).toEqual([queuedClientId]);
    expect(makerChatStore.getSnapshot(h.sessionId).pendingQueue).toEqual([]);
    expect(makerChatStore.getSnapshot(h.sessionId).messages).toEqual([]);

    staleProjectionGate.resolve();
    await h.advance(0);
  });

  it('immediately probes an absent lingering pending bubble when a later persisted user message arrives', async () => {
    const h = setupRemoteHarness({ includeWithdrawnOnStop: false });

    await makerChatStore.sendMessage(h.sessionId, 'dropped silently', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    const firstClientId = h.enqueuedItems[0]!.clientId;

    h.hostState.dispatchClientId = null;
    h.pushProjection();
    await h.advance(5_000);
    expect(h.aroundCalls).toEqual([]);
    expect(makerChatStore.getSnapshot(h.sessionId).messages).toHaveLength(1);

    h.emitPersistedMessage({
      id: 'db-later',
      clientId: 'later-user-msg',
      sessionId: h.sessionId,
      role: 'user',
      content: 'later message',
      toolUseId: null,
      agentMeta: null,
      createdAt: '2026-12-29T20:14:33.006Z',
    });
    await h.advance(0);

    expect(h.aroundCalls).toEqual([firstClientId]);
    expect(makerChatStore.getSnapshot(h.sessionId).messages.map((message) => message.clientId)).toEqual(['later-user-msg']);
  });

  it('retires a local pending bubble when stop projection reports withdrawnQueueClientIds without touching persisted rows', async () => {
    const h = setupRemoteHarness({ includeWithdrawnOnStop: true });
    const localSessionId = `local-pre-persist-stop-${++serial}`;

    await makerChatStore.sendMessage(localSessionId, 'local unpersisted', 'acp-model', 'medium', 'default', '/work');
    await h.advance(0);
    const pendingId = makerChatStore.getSnapshot(localSessionId).messages[0]!.clientId;
    expect(makerChatStore.getSnapshot(localSessionId).messages[0]?.isPendingPersist).toBe(true);

    h.localStop.mockResolvedValueOnce({
      sessionId: localSessionId,
      pendingQueue: [],
      steeringQueueClientIds: [],
      queuePaused: false,
      queueExpanded: false,
      queueInteractionLocks: [],
      queueEditLocks: [],
      queueAbortPending: false,
      error: null,
      recovery: null,
      errorRetryText: null,
      credentialSwitchWait: null,
      withdrawnQueueClientIds: [pendingId],
    });
    makerChatStore.stopSession(localSessionId, { keepQueue: true, pauseQueue: true });
    await h.advance(0);
    expect(makerChatStore.getSnapshot(localSessionId).messages).toEqual([]);

    h.emitLocalPersistedMessage(localSessionId, {
      id: 'local-db-1',
      clientId: 'persisted-local-id',
      sessionId: localSessionId,
      role: 'user',
      content: 'persisted local',
      toolUseId: null,
      agentMeta: null,
      createdAt: '2026-12-29T20:14:30.000Z',
    });
    makerChatStore.__applyInputProjectionForTest({
      sessionId: localSessionId,
      pendingQueue: [],
      steeringQueueClientIds: [],
      queuePaused: false,
      queueExpanded: false,
      queueInteractionLocks: [],
      queueEditLocks: [],
      queueAbortPending: false,
      error: null,
      recovery: null,
      errorRetryText: null,
      credentialSwitchWait: null,
      withdrawnQueueClientIds: ['persisted-local-id'],
    });
    expect(makerChatStore.getSnapshot(localSessionId).messages.map((m) => m.clientId)).toEqual(['persisted-local-id']);
    makerChatStore.purgeSession(localSessionId);
  });
});
