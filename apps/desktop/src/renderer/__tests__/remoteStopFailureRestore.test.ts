// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { AgentInputProjection } from '../../shared/agentInputQueue';
import type { Session } from '@/lib/ccAgent.types';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({})),
  updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => {
    throw new Error('[NOT_FOUND] missing');
  }),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/features/device-link/mirrorCacheClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/device-link/mirrorCacheClient')>()),
  readCachedMessages: vi.fn(async () => []),
  clearCachedMessages: vi.fn(),
}));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '', getUserPromptRevision: () => undefined }));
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

import { i18n } from '@/i18n';
import { toast } from '@/lib/toast';
import { makerChatStore } from '@/lib/makerChatStore';
import { clearSessionStarting, getStartingSessionIds, markSessionStarting } from '@/lib/sessionStartingStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';

const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
const REMOTE_DEVICE_ID = 'remote-study-mac';

let serial = 0;
let sessionId = '';
let localStopMock: ReturnType<typeof vi.fn<() => Promise<AgentInputProjection>>>;
let remoteStopHandler: () => Promise<AgentInputProjection>;
let remotePendingInteractionsHandler: () => Promise<Array<{ request: Record<string, unknown>; persistId?: string }>>;
let pendingInteractionFetchCount = 0;
let toastWarningSpy: MockInstance<typeof toast.warning>;

function emptyProjection(sid: string): AgentInputProjection {
  return {
    sessionId: sid,
    pendingQueue: [],
    clearBoundaryMs: null,
    inputDeliveryVersion: 1,
    steeringQueueClientIds: [],
    queuePaused: true,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    recovery: null,
    errorRetryText: null,
    credentialSwitchWait: null,
  };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function pinRemoteSession(sid: string): void {
  remoteProjectsStore.setDeviceSessions(REMOTE_DEVICE_ID, 'Study Mac', [
    { id: sid, clearedAt: null } as Session,
  ]);
  remoteProjectsStore.pinSessionOrigin(REMOTE_DEVICE_ID, sid);
}

function markSessionRunning(sid: string): void {
  makerChatStore.__applyStatusUpdateForTest(sid, {
    sessionId: sid,
    status: 'Running',
    isRunning: true,
    tokenUsage: 42,
    contextTokens: 200,
    contextWindow: 1000,
  });
}

beforeEach(() => {
  dataOwnerTesting.reset();
  setDataOwnerGeneration(OWNER.dataOwnerId, OWNER.ownerGeneration);
  sessionId = `remote-stop-session-${++serial}`;
  pendingInteractionFetchCount = 0;
  localStopMock = vi.fn<() => Promise<AgentInputProjection>>(async () => emptyProjection(sessionId));
  remoteStopHandler = async () => emptyProjection(sessionId);
  remotePendingInteractionsHandler = async () => [];
  toastWarningSpy = vi.spyOn(toast, 'warning').mockReturnValue('toast-warning-id');

  const off = () => () => {};
  vi.stubGlobal('electronAPI', {
    logToMain: vi.fn(),
    remoteOutbox: {
      list: async () => [],
      upsert: async () => {},
      remove: async () => {},
      removeSession: async () => {},
    },
    maker: {
      onEvent: off,
      onStatusChanged: off,
      onInputProjection: off,
      onInteractionRequest: off,
      onInteractionDismissed: off,
      getPendingInteractions: vi.fn(async () => []),
      input: {
        getProjection: async () => emptyProjection(sessionId),
        stop: localStopMock,
      },
    },
    localDb: {
      messages: {
        onCreated: off,
        onDeleted: off,
        onErrorPersisted: off,
      },
    },
    onUsageMessageTurnCost: off,
    deviceLink: {
      invoke: async (_target: string, channel: string) => {
        if (channel === 'maker:input:stop') return remoteStopHandler();
        if (channel === 'maker:input:get-projection') return emptyProjection(sessionId);
        if (channel === 'maker:get-pending-interactions') {
          pendingInteractionFetchCount += 1;
          return remotePendingInteractionsHandler();
        }
        if (channel === 'local-db:sessions:get') {
          return { id: sessionId, agentKind: 'claude-code', remoteHostId: null, sdkSessionId: null };
        }
        if (channel === 'local-db:messages:view') {
          return { version: 1, items: [], hasMore: false, nextCursor: null };
        }
        if (channel.startsWith('local-db:messages:')) return [];
        return null;
      },
      subscribe: async () => {},
      unsubscribe: async () => {},
      onStatusChanged: off,
      onPresenceChanged: off,
      onControlTargetChanged: off,
      onPeerLinkReset: off,
      onPeerLinkReopened: off,
      onUntrustedTransportChanged: off,
      onResponsivenessChanged: off,
      onRemotePush: off,
    },
  });

  makerChatStore.initGlobalListeners();
});

afterEach(() => {
  makerChatStore.purgeSession(sessionId);
  makerChatStore.__teardownGlobalListeners();
  remoteProjectsStore.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  dataOwnerTesting.reset();
});

describe('remote stopSession failure recovery', () => {
  it('restores running status, warns the user, and reconciles pending interactions when remote stop times out', async () => {
    pinRemoteSession(sessionId);
    markSessionRunning(sessionId);
    const startedAtBeforeStop = makerChatStore.getSnapshot(sessionId).agentStatus.startedAt;

    const permissionRequest = {
      kind: 'permission',
      requestId: 'perm-1',
      toolName: 'Bash',
      input: { command: 'rm -rf tmp' },
    };
    const planReviewRequest = {
      kind: 'plan_review',
      requestId: 'plan-1',
      plan: '# Plan\n1. Update files',
      planFilePath: '/work/plan.md',
    };
    const askUserRequest = {
      kind: 'ask_user_question',
      requestId: 'ask-1',
      questions: [{ id: 'q1', question: 'Continue?', header: 'Confirm' }],
    };

    makerChatStore.__applyStreamEventForTest(sessionId, {
      sessionId,
      type: 'permission_request',
      data: {
        sessionId,
        requestId: permissionRequest.requestId,
        toolName: permissionRequest.toolName,
        input: permissionRequest.input,
      },
    });
    makerChatStore.__applyStreamEventForTest(sessionId, {
      sessionId,
      type: 'plan_review',
      data: {
        sessionId,
        requestId: planReviewRequest.requestId,
        plan: planReviewRequest.plan,
        planFilePath: planReviewRequest.planFilePath,
      },
    });
    makerChatStore.__applyStreamEventForTest(sessionId, {
      sessionId,
      type: 'ask_user_question',
      data: {
        sessionId,
        requestId: askUserRequest.requestId,
        questions: askUserRequest.questions,
      },
    });

    const stopDeferred = Promise.withResolvers<AgentInputProjection>();
    remoteStopHandler = () => stopDeferred.promise;
    remotePendingInteractionsHandler = async () => [
      { request: permissionRequest },
      { request: planReviewRequest },
      { request: askUserRequest },
    ];

    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });

    const optimistic = makerChatStore.getSnapshot(sessionId);
    expect(optimistic.agentStatus.isRunning).toBe(false);
    expect(optimistic.turnStoppedByUser).toBe(true);
    expect(optimistic.pendingPermission).toBeNull();
    expect(optimistic.pendingPlanReview).toBeNull();
    expect(optimistic.pendingAskUser).toBeNull();

    stopDeferred.reject(new Error('[DEVICE_LINK_INVOKE_TIMEOUT] timed out'));
    await flushMicrotasks();

    const recovered = makerChatStore.getSnapshot(sessionId);
    expect(recovered.agentStatus.isRunning).toBe(true);
    expect(recovered.agentStatus.status).toBe('Running');
    expect(recovered.agentStatus.startedAt).toBe(startedAtBeforeStop);
    expect(recovered.isStreaming).toBe(true);
    expect(recovered.turnStoppedByUser).toBe(false);
    expect(makerChatStore.getRunningSnapshot().get(sessionId)?.isRunning).toBe(true);

    expect(toastWarningSpy).toHaveBeenCalledTimes(1);
    expect(toastWarningSpy).toHaveBeenCalledWith(i18n.t('ccAgent.remoteSession.stopNotDelivered'));

    expect(pendingInteractionFetchCount).toBe(1);
    expect(recovered.pendingPermission?.requestId).toBe('perm-1');
    expect(recovered.pendingPlanReview?.requestId).toBe('plan-1');
    expect(recovered.pendingAskUser?.requestId).toBe('ask-1');
    expect(
      recovered.messages.find((m) => m.role === 'plan_review' && m.planReviewRequestId === 'plan-1')
        ?.planReviewStatus,
    ).toBe('pending');
    expect(
      recovered.messages.find((m) => m.role === 'ask_user' && m.askUserRequestId === 'ask-1')
        ?.askUserStatus,
    ).toBe('pending');
  });

  it('hides the starting state at once and brings it back with a warning when the stop cannot reach the computer', async () => {
    pinRemoteSession(sessionId);
    markSessionStarting(sessionId, 'starting-message');
    const stopDeferred = Promise.withResolvers<AgentInputProjection>();
    remoteStopHandler = () => stopDeferred.promise;

    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
    expect(getStartingSessionIds().has(sessionId)).toBe(false);

    stopDeferred.reject(new Error('[DEVICE_LINK_INVOKE_TIMEOUT] timed out'));
    await flushMicrotasks();
    expect(getStartingSessionIds().has(sessionId)).toBe(true);
    expect(makerChatStore.getSnapshot(sessionId).turnStoppedByUser).toBe(false);
    expect(toastWarningSpy).toHaveBeenCalledExactlyOnceWith(i18n.t('ccAgent.remoteSession.stopNotDelivered'));
    clearSessionStarting(sessionId);
  });

  it('keeps the remote session stopped without warning when stop succeeds', async () => {
    pinRemoteSession(sessionId);
    markSessionRunning(sessionId);
    makerChatStore.__applyStreamEventForTest(sessionId, {
      sessionId,
      type: 'permission_request',
      data: {
        sessionId,
        requestId: 'perm-ok',
        toolName: 'Bash',
        input: { command: 'ls' },
      },
    });

    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
    await flushMicrotasks();

    const stopped = makerChatStore.getSnapshot(sessionId);
    expect(stopped.agentStatus.isRunning).toBe(false);
    expect(stopped.isStreaming).toBe(false);
    expect(stopped.turnStoppedByUser).toBe(true);
    expect(stopped.pendingPermission).toBeNull();
    expect(toastWarningSpy).not.toHaveBeenCalled();
    expect(pendingInteractionFetchCount).toBe(0);
  });

  it('keeps local session stop behavior unchanged even when maker.input.stop rejects', async () => {
    markSessionRunning(sessionId);
    localStopMock.mockRejectedValueOnce(new Error('[INTERNAL] local stop error'));

    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
    await flushMicrotasks();

    const stopped = makerChatStore.getSnapshot(sessionId);
    expect(stopped.agentStatus.isRunning).toBe(false);
    expect(stopped.isStreaming).toBe(false);
    expect(stopped.turnStoppedByUser).toBe(true);
    expect(toastWarningSpy).not.toHaveBeenCalled();
    expect(pendingInteractionFetchCount).toBe(0);
  });

  it('ignores a stale remote stop failure after a newer stop succeeds', async () => {
    pinRemoteSession(sessionId);
    markSessionRunning(sessionId);

    const firstStop = Promise.withResolvers<AgentInputProjection>();
    const secondStop = Promise.withResolvers<AgentInputProjection>();
    let callCount = 0;
    remoteStopHandler = () => {
      callCount += 1;
      return callCount === 1 ? firstStop.promise : secondStop.promise;
    };

    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });

    secondStop.resolve(emptyProjection(sessionId));
    await flushMicrotasks();

    firstStop.reject(new Error('[DEVICE_LINK_INVOKE_TIMEOUT] stale timeout'));
    await flushMicrotasks();

    const state = makerChatStore.getSnapshot(sessionId);
    expect(state.agentStatus.isRunning).toBe(false);
    expect(state.turnStoppedByUser).toBe(true);
    expect(toastWarningSpy).not.toHaveBeenCalled();
    expect(pendingInteractionFetchCount).toBe(0);
  });

  it('ignores a remote stop failure after a live done event already ended the turn', async () => {
    pinRemoteSession(sessionId);
    markSessionRunning(sessionId);

    const stopDeferred = Promise.withResolvers<AgentInputProjection>();
    remoteStopHandler = () => stopDeferred.promise;

    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
    makerChatStore.__applyStreamEventForTest(sessionId, {
      sessionId,
      type: 'done',
      data: {},
    });

    stopDeferred.reject(new Error('[DEVICE_LINK_INVOKE_TIMEOUT] timed out'));
    await flushMicrotasks();

    const state = makerChatStore.getSnapshot(sessionId);
    expect(state.agentStatus.isRunning).toBe(false);
    expect(toastWarningSpy).not.toHaveBeenCalled();
    expect(pendingInteractionFetchCount).toBe(0);
  });

  it('ignores a remote stop failure after data owner generation changes', async () => {
    pinRemoteSession(sessionId);
    markSessionRunning(sessionId);

    const stopDeferred = Promise.withResolvers<AgentInputProjection>();
    remoteStopHandler = () => stopDeferred.promise;

    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
    setDataOwnerGeneration('owner-2', 2);

    stopDeferred.reject(new Error('[DEVICE_LINK_INVOKE_TIMEOUT] timed out'));
    await flushMicrotasks();

    const state = makerChatStore.getSnapshot(sessionId);
    expect(state.agentStatus.isRunning).toBe(false);
    expect(toastWarningSpy).not.toHaveBeenCalled();
    expect(pendingInteractionFetchCount).toBe(0);
  });

  it('does not flip an already idle remote session to running when stop rejects', async () => {
    pinRemoteSession(sessionId);
    remoteStopHandler = async () => {
      throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] timed out');
    };

    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
    await flushMicrotasks();

    const state = makerChatStore.getSnapshot(sessionId);
    expect(state.agentStatus.isRunning).toBe(false);
    expect(toastWarningSpy).not.toHaveBeenCalled();
    expect(pendingInteractionFetchCount).toBe(0);
  });

  it('still restores running state and warns when pending-interaction reconcile also fails offline', async () => {
    pinRemoteSession(sessionId);
    markSessionRunning(sessionId);

    remoteStopHandler = async () => {
      throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
    };
    remotePendingInteractionsHandler = async () => {
      throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
    };

    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
    await flushMicrotasks();

    const state = makerChatStore.getSnapshot(sessionId);
    expect(state.agentStatus.isRunning).toBe(true);
    expect(state.isStreaming).toBe(true);
    expect(state.turnStoppedByUser).toBe(false);
    expect(toastWarningSpy).toHaveBeenCalledTimes(1);
    expect(toastWarningSpy).toHaveBeenCalledWith(i18n.t('ccAgent.remoteSession.stopNotDelivered'));
    expect(pendingInteractionFetchCount).toBe(1);
  });
});
