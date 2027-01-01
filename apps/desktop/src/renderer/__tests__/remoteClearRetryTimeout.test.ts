// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentInputProjection, AgentInputQueuedMessage } from '../../shared/agentInputQueue';
import type { Message, Session } from '@/lib/ccAgent.types';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { resolveClearSessionBoundary } from '../../main/maker-ipc/clearSessionBoundary';

const { toastWarning } = vi.hoisted(() => ({ toastWarning: vi.fn() }));

vi.mock('@/lib/toast', () => ({
  toast: { warning: toastWarning, error: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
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
vi.mock('@/features/device-link/refreshRemoteSessions', () => ({
  refreshRemoteDeviceSessions: vi.fn(),
}));

import { i18n } from '@/i18n';
import { makerChatStore } from '@/lib/makerChatStore';
import { projectRemoteUsers } from '@/lib/remoteUserHandoff';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';

const OWNER = { dataOwnerId: 'owner-remote-clear', ownerGeneration: 1 };
const DEVICE_ID = 'study-pc';
const BASE_TIME_MS = Date.parse('2026-12-29T00:00:00.000Z');
const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;

type Listener<T> = (event: T, stamp: typeof OWNER) => void;
const statusListeners = new Set<Listener<{ status: string; directDataDeviceIds?: string[] }>>();
const presenceListeners = new Set<Listener<{ deviceId: string; online: boolean; remoteControlEnabled: boolean }>>();
const remotePushListeners = new Set<Listener<{ deviceId: string; channel: string; payload: unknown }>>();

function subscribe<T>(listeners: Set<T>) {
  return (fn: T) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
}

let serial = 0;
let sessionId = '';
let leaveView: (() => void) | undefined;
let online = true;
let clearBoundaryMs: number | null = null;
let sequence = 0;
let remoteMessages: Message[] = [];
let remoteQueue: AgentInputQueuedMessage[] = [];
let clearSessionCalls: Array<{ at: number; clearedAt?: string }> = [];
let enqueueCalls: Array<{ text: string; expectedClearBoundaryMs: number | null | undefined }> = [];
let hangNextClearAndApply = false;
let pendingHungClear: ReturnType<typeof Promise.withResolvers<AgentInputProjection>> | undefined;
let failNextClearWithGenericError = false;
let delayedProbeResolver: ReturnType<typeof Promise.withResolvers<AgentInputProjection>> | undefined;
let holdNextProbe = false;

function buildProjection(): AgentInputProjection {
  return {
    sessionId,
    pendingQueue: [...remoteQueue],
    clearBoundaryMs,
    inputDeliveryVersion: 1,
    queueSnapshot: { host: 'instance', sequence: ++sequence, dispatchClientId: null },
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
  };
}

function visibleRemoteMessages(): Message[] {
  if (clearBoundaryMs === null) return [...remoteMessages];
  return remoteMessages.filter((message) => Date.parse(message.createdAt) > clearBoundaryMs!);
}

function makeMessage(id: string, role: 'user' | 'assistant', content: string, offsetMs: number): Message {
  return {
    id,
    sessionId,
    clientId: id,
    role,
    content,
    toolUseId: null,
    agentMeta: null,
    createdAt: new Date(BASE_TIME_MS + offsetMs).toISOString(),
  };
}

function makeQueuedMessage(clientId: string, text: string, offsetMs: number): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/tmp/project',
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      isStreaming: false,
      createdAt: new Date(BASE_TIME_MS + offsetMs).toISOString(),
    },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: '/tmp/project',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      userPrompt: '',
      makerMemoryEnabled: true,
      displayReasoning: 'summarized',
    },
  };
}

async function invoke(target: string, channel: string, args: unknown[]) {
  if (target !== DEVICE_ID) throw new Error(`unexpected device: ${target}`);
  if (channel === 'maker:input:clear-session') {
    const clearedAt = typeof args[1] === 'string' ? args[1] : undefined;
    clearSessionCalls.push({ at: Date.now(), clearedAt });
    if (hangNextClearAndApply) {
      hangNextClearAndApply = false;
      const boundary = resolveClearSessionBoundary({
        clearedAt,
        isRemoteInvoke: true,
        nowMs: Date.now(),
      });
      clearBoundaryMs = typeof boundary === 'number' ? boundary : Date.parse(boundary);
      remoteQueue = [];
      pendingHungClear = Promise.withResolvers<AgentInputProjection>();
      return pendingHungClear.promise;
    }
    if (failNextClearWithGenericError) {
      failNextClearWithGenericError = false;
      throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] clear timed out');
    }
    if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
    const boundary = resolveClearSessionBoundary({
      clearedAt,
      isRemoteInvoke: true,
      nowMs: Date.now(),
    });
    clearBoundaryMs = typeof boundary === 'number' ? boundary : Date.parse(boundary);
    remoteQueue = [];
    return buildProjection();
  }
  if (channel === 'maker:input:get-projection') {
    if (holdNextProbe) {
      holdNextProbe = false;
      delayedProbeResolver = Promise.withResolvers<AgentInputProjection>();
      return delayedProbeResolver.promise;
    }
    if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
    return buildProjection();
  }
  if (channel === 'maker:input:enqueue') {
    if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
    const queued = args[1] as AgentInputQueuedMessage;
    const opts = (args[2] ?? {}) as { expectedClearBoundaryMs?: number | null };
    enqueueCalls.push({
      text: queued.text,
      expectedClearBoundaryMs: opts.expectedClearBoundaryMs,
    });
    if (
      opts.expectedClearBoundaryMs !== undefined &&
      clearBoundaryMs !== null &&
      (opts.expectedClearBoundaryMs === null || opts.expectedClearBoundaryMs < clearBoundaryMs)
    ) {
      throw new Error('[REMOTE_OPTIMISTIC_INPUT_CLEARED] clear boundary mismatch');
    }
    remoteQueue.push(queued);
    return buildProjection();
  }
  if (channel === 'maker:close-session') {
    if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
    return undefined;
  }
  if (channel === 'local-db:sessions:get') {
    if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
    return { agentKind: 'cc', remoteHostId: null, sdkSessionId: 'sdk-remote-1' };
  }
  if (channel === 'local-db:messages:view') {
    if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
    const visible = visibleRemoteMessages();
    return {
      version: 1,
      items: visible.length > 0 ? [{ type: 'messages', messages: visible }] : [],
      hasMore: false,
      nextCursor: null,
    };
  }
  if (channel.startsWith('local-db:messages:')) {
    if (!online) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
    return visibleRemoteMessages();
  }
  return null;
}

function setOnline(nextOnline: boolean) {
  online = nextOnline;
  statusListeners.forEach((fn) => fn({ status: nextOnline ? 'online' : 'offline' }, OWNER));
  presenceListeners.forEach((fn) =>
    fn({ deviceId: DEVICE_ID, online: nextOnline, remoteControlEnabled: true }, OWNER),
  );
  if (nextOnline) {
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Study PC', [
      { id: sessionId, clearedAt: clearBoundaryMs ? new Date(clearBoundaryMs).toISOString() : null } as Session,
    ]);
  } else {
    remoteProjectsStore.markDeviceDisconnected(DEVICE_ID);
  }
}

async function seedRemoteSession(withQueue = true) {
  remoteMessages = [
    makeMessage('m-1', 'user', 'initial question', -20_000),
    makeMessage('m-2', 'assistant', 'initial answer', -10_000),
  ];
  remoteQueue = withQueue ? [makeQueuedMessage('q-1', 'existing queued item', -5_000)] : [];
  remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Study PC', [
    { id: sessionId, clearedAt: null } as Session,
  ]);
  remoteProjectsStore.pinSessionOrigin(DEVICE_ID, sessionId);
  leaveView = makerChatStore.enterView(sessionId);
  makerChatStore.ensureInitialMessages(sessionId);
  await vi.advanceTimersByTimeAsync(100);
  const state = makerChatStore.getSnapshot(sessionId);
  expect(state.messages.map((m) => m.clientId)).toEqual(['m-1', 'm-2']);
  expect(state.pendingQueue.map((item) => item.clientId)).toEqual(withQueue ? ['q-1'] : []);
}

describe('remote /clear retry timeout', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME_MS);
    dataOwnerTesting.reset();
    setDataOwnerGeneration(OWNER.dataOwnerId, OWNER.ownerGeneration);
    sessionId = `remote-clear-timeout-${++serial}`;
    online = true;
    clearBoundaryMs = null;
    sequence = 0;
    remoteMessages = [];
    remoteQueue = [];
    clearSessionCalls = [];
    enqueueCalls = [];
    hangNextClearAndApply = false;
    pendingHungClear = undefined;
    failNextClearWithGenericError = false;
    delayedProbeResolver = undefined;
    holdNextProbe = false;
    toastWarning.mockClear();

    const off = () => () => {};
    vi.stubGlobal('electronAPI', {
      logToMain: () => {},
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
        closeSession: async () => {},
        input: {
          getProjection: async () => buildProjection(),
          clearSession: async () => buildProjection(),
        },
      },
      localDb: {
        messages: { onCreated: off, onDeleted: off, onErrorPersisted: off },
      },
      onUsageMessageTurnCost: off,
      deviceLink: {
        invoke,
        subscribe: async () => {},
        unsubscribe: async () => {},
        onStatusChanged: subscribe(statusListeners),
        onPresenceChanged: subscribe(presenceListeners),
        onControlTargetChanged: off,
        onPeerLinkReset: off,
        onPeerLinkReopened: off,
        onUntrustedTransportChanged: off,
        onResponsivenessChanged: off,
        onRemotePush: subscribe(remotePushListeners),
      },
    });
    makerChatStore.initGlobalListeners();
    await seedRemoteSession();
  });

  afterEach(() => {
    leaveView?.();
    leaveView = undefined;
    makerChatStore.purgeSession(sessionId);
    makerChatStore.__teardownGlobalListeners();
    remoteProjectsStore.clear();
    statusListeners.clear();
    presenceListeners.clear();
    remotePushListeners.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    dataOwnerTesting.reset();
    vi.useRealTimers();
  });

  it('abandons undelivered remote /clear after 30s, restores local conversation with notice, and never clears new remote messages after reconnecting hours later', async () => {
    setOnline(false);
    await vi.advanceTimersByTimeAsync(50);

    await makerChatStore.clearSession(sessionId);
    expect(makerChatStore.getSnapshot(sessionId).messages).toEqual([]);
    expect(makerChatStore.getSnapshot(sessionId).pendingQueue).toEqual([]);

    await vi.advanceTimersByTimeAsync(31_000);

    const callsAtExpiry = clearSessionCalls.length;
    expect(callsAtExpiry).toBeGreaterThanOrEqual(1);
    expect(toastWarning).toHaveBeenCalledTimes(1);
    expect(toastWarning).toHaveBeenCalledWith(i18n.t('newChat.chatInput.clearNotDelivered'));
    expect(makerChatStore.getSnapshot(sessionId).messages.map((m) => m.clientId)).toEqual(['m-1', 'm-2']);
    expect(makerChatStore.getSnapshot(sessionId).pendingQueue.map((item) => item.clientId)).toEqual(['q-1']);
    expect(makerChatStore.hasClearedHistory(sessionId)).toBe(false);

    for (let i = 3; i <= 8; i++) {
      remoteMessages.push(makeMessage(`m-${i}`, i % 2 === 1 ? 'user' : 'assistant', `later ${i}`, EIGHT_HOURS_MS - (9 - i) * 60_000));
    }
    remoteQueue.push(makeQueuedMessage('q-2', 'queued during offline', EIGHT_HOURS_MS - 30_000));

    await vi.advanceTimersByTimeAsync(EIGHT_HOURS_MS);
    expect(clearSessionCalls.length).toBe(callsAtExpiry);

    setOnline(true);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(clearSessionCalls.length).toBe(callsAtExpiry);
    expect(clearBoundaryMs).toBeNull();
    expect(visibleRemoteMessages()).toHaveLength(8);
    expect(remoteQueue.map((item) => item.clientId)).toEqual(['q-1', 'q-2']);
    expect(toastWarning).toHaveBeenCalledTimes(1);
  });

  it('aborts expired remote /clear immediately on reconnect after system sleep without sending a late clear', async () => {
    setOnline(false);
    await vi.advanceTimersByTimeAsync(50);

    await makerChatStore.clearSession(sessionId);
    const callsBeforeSleep = clearSessionCalls.length;

    remoteMessages.push(makeMessage('m-3', 'user', 'new message while sleeping', EIGHT_HOURS_MS - 1_000));
    vi.setSystemTime(Date.now() + EIGHT_HOURS_MS);
    setOnline(true);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(clearSessionCalls.length).toBe(callsBeforeSleep);
    expect(clearBoundaryMs).toBeNull();
    expect(visibleRemoteMessages().map((m) => m.clientId)).toEqual(['m-1', 'm-2', 'm-3']);
    expect(makerChatStore.getSnapshot(sessionId).messages.map((m) => m.clientId)).toEqual(['m-1', 'm-2', 'm-3']);
    expect(toastWarning).toHaveBeenCalledTimes(1);
    expect(toastWarning).toHaveBeenCalledWith(i18n.t('newChat.chatInput.clearNotDelivered'));
  });

  it('still completes remote /clear when reconnecting within 30s without showing failure notice', async () => {
    setOnline(false);
    await vi.advanceTimersByTimeAsync(50);

    await makerChatStore.clearSession(sessionId);
    await vi.advanceTimersByTimeAsync(10_000);

    setOnline(true);
    await vi.advanceTimersByTimeAsync(25_000);

    expect(clearBoundaryMs).not.toBeNull();
    expect(visibleRemoteMessages()).toEqual([]);
    expect(makerChatStore.getSnapshot(sessionId).messages).toEqual([]);
    expect(toastWarning).not.toHaveBeenCalled();
  });

  it('resolves delivery-uncertain remote /clear via probe when the remote already applied it', async () => {
    hangNextClearAndApply = true;
    const clearPromise = makerChatStore.clearSession(sessionId);
    await vi.advanceTimersByTimeAsync(600);
    await clearPromise;

    const callsAfterInitial = clearSessionCalls.length;
    expect(callsAfterInitial).toBe(1);

    await vi.advanceTimersByTimeAsync(31_000);

    expect(clearSessionCalls.length).toBe(callsAfterInitial);
    expect(makerChatStore.getSnapshot(sessionId).messages).toEqual([]);
    expect(toastWarning).not.toHaveBeenCalled();
  });

  it('preserves the original rollback snapshot if /clear is triggered twice while offline', async () => {
    setOnline(false);
    await vi.advanceTimersByTimeAsync(50);

    await makerChatStore.clearSession(sessionId);
    await vi.advanceTimersByTimeAsync(10_000);
    await makerChatStore.clearSession(sessionId);
    await vi.advanceTimersByTimeAsync(31_000);

    expect(makerChatStore.getSnapshot(sessionId).messages.map((m) => m.clientId)).toEqual(['m-1', 'm-2']);
    expect(makerChatStore.getSnapshot(sessionId).pendingQueue.map((item) => item.clientId)).toEqual(['q-1']);
    expect(makerChatStore.hasClearedHistory(sessionId)).toBe(false);
    expect(toastWarning).toHaveBeenCalledTimes(1);
  });

  it('displays restored history before a message sent during the remote /clear retry window', async () => {
    setOnline(false);
    await vi.advanceTimersByTimeAsync(50);

    await makerChatStore.clearSession(sessionId);
    await vi.advanceTimersByTimeAsync(5_000);

    await makerChatStore.sendMessage(
      sessionId,
      'follow-up while offline',
      'claude-sonnet-4-6',
      'medium',
      'default',
      '/tmp/project',
    );
    await vi.advanceTimersByTimeAsync(26_000);

    const state = makerChatStore.getSnapshot(sessionId);
    const displayed = projectRemoteUsers(state.messages);
    expect(displayed.slice(0, -1).map((m) => m.clientId)).toEqual(['m-1', 'm-2']);
    expect(displayed.at(-1)?.content).toBe('follow-up while offline');
    expect(makerChatStore.hasClearedHistory(sessionId)).toBe(false);
    expect(toastWarning).toHaveBeenCalledTimes(1);
  });

  it.each([
    'confirmed',
    'unconfirmed',
    'queued',
  ] as const)('keeps a delayed pre-clear user echo before its restored reply (%s)', async (delivery) => {
    if (delivery === 'unconfirmed') {
      leaveView?.();
      leaveView = undefined;
      makerChatStore.purgeSession(sessionId);
      sessionId = `remote-clear-timeout-${++serial}`;
      await seedRemoteSession(false);
      setOnline(false);
      await vi.advanceTimersByTimeAsync(50);
    }
    const onInputCreated = vi.fn<(clientId: string) => void>();
    await makerChatStore.sendMessage(
      sessionId,
      'question before clear',
      'claude-sonnet-4-6',
      'medium',
      'default',
      process.cwd(),
      undefined,
      undefined,
      { onInputCreated },
    );
    expect(onInputCreated).toHaveBeenCalledOnce();
    const [clientId] = onInputCreated.mock.calls[0];
    const question = makeMessage(clientId, 'user', 'question before clear', 10_000);
    const reply = makeMessage('reply-before-clear', 'assistant', 'reply before clear', 11_000);
    const pushMessage = (message: Message) => {
      for (const listener of remotePushListeners) {
        listener({
          deviceId: DEVICE_ID,
          channel: 'local-db:messages:created',
          payload: { sessionId, message },
        }, OWNER);
      }
    };
    if (delivery === 'confirmed') pushMessage(question);
    pushMessage(reply);
    const beforeClear = makerChatStore.getSnapshot(sessionId);
    if (delivery === 'queued') {
      expect(beforeClear.messages.map((row) => row.clientId)).toEqual(['m-1', 'm-2', reply.clientId]);
      expect(beforeClear.pendingQueue.map((item) => item.clientId)).toContain(clientId);
    } else {
      expect(beforeClear.messages.slice(-2).map((row) => row.clientId)).toEqual([clientId, reply.clientId]);
      expect(beforeClear.messages.at(-2)?.isPendingPersist === true).toBe(delivery === 'unconfirmed');
    }

    setOnline(false);
    await makerChatStore.clearSession(sessionId);
    pushMessage(question);
    expect(makerChatStore.getSnapshot(sessionId).messages.map((row) => row.clientId)).toEqual([clientId]);

    await vi.advanceTimersByTimeAsync(31_000);

    const restored = makerChatStore.getSnapshot(sessionId);
    const displayed = projectRemoteUsers(restored.messages);
    expect(displayed.map((row) => row.clientId)).toEqual(['m-1', 'm-2', clientId, reply.clientId]);
    expect(restored.pendingQueue.map((item) => item.clientId)).not.toContain(clientId);
    expect(toastWarning).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch a late clear if a delivery-uncertain probe returns not-applied after the 30s deadline', async () => {
    failNextClearWithGenericError = true;
    await makerChatStore.clearSession(sessionId);
    expect(clearSessionCalls).toHaveLength(1);

    holdNextProbe = true;
    await vi.advanceTimersByTimeAsync(1_600);
    expect(delayedProbeResolver).toBeDefined();

    vi.setSystemTime(Date.now() + 31_000);
    delayedProbeResolver!.resolve(buildProjection());
    await vi.advanceTimersByTimeAsync(500);

    expect(clearSessionCalls).toHaveLength(1);
    expect(clearBoundaryMs).toBeNull();
    expect(makerChatStore.getSnapshot(sessionId).messages.map((m) => m.clientId)).toEqual(['m-1', 'm-2']);
    expect(makerChatStore.hasClearedHistory(sessionId)).toBe(false);
    expect(toastWarning).toHaveBeenCalledTimes(1);
    expect(toastWarning).toHaveBeenCalledWith(i18n.t('newChat.chatInput.clearNotDelivered'));
  });

  it('abandons a delivery-uncertain remote /clear after 30s of failed probes and restores history', async () => {
    failNextClearWithGenericError = true;
    await makerChatStore.clearSession(sessionId);
    expect(clearSessionCalls).toHaveLength(1);

    setOnline(false);
    await vi.advanceTimersByTimeAsync(31_000);

    expect(clearSessionCalls).toHaveLength(1);
    expect(makerChatStore.getSnapshot(sessionId).messages.map((m) => m.clientId)).toEqual(['m-1', 'm-2']);
    expect(makerChatStore.hasClearedHistory(sessionId)).toBe(false);
    expect(toastWarning).toHaveBeenCalledTimes(1);
    expect(toastWarning).toHaveBeenCalledWith(i18n.t('newChat.chatInput.clearNotDelivered'));

    setOnline(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(clearSessionCalls).toHaveLength(1);
    expect(clearBoundaryMs).toBeNull();
  });

  it('preserves acknowledgment metadata when an uncertain clear expires so its eventual boundary does not cancel post-clear follow-ups', async () => {
    hangNextClearAndApply = true;
    const clearPromise = makerChatStore.clearSession(sessionId);
    setOnline(false);
    await vi.advanceTimersByTimeAsync(600);
    await clearPromise;

    expect(clearSessionCalls).toHaveLength(1);
    expect(clearBoundaryMs).not.toBeNull();
    const appliedBoundary = clearBoundaryMs!;

    await vi.advanceTimersByTimeAsync(5_000);
    const onRestore = vi.fn();
    await makerChatStore.sendMessage(
      sessionId,
      'post-clear follow-up',
      'claude-sonnet-4-6',
      'medium',
      'default',
      '/tmp/project',
      undefined,
      undefined,
      { onRemoteOptimisticFailure: onRestore },
    );

    await vi.advanceTimersByTimeAsync(26_000);
    expect(toastWarning).toHaveBeenCalledTimes(1);

    setOnline(true);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(clearSessionCalls).toHaveLength(1);
    expect(onRestore).not.toHaveBeenCalled();
    expect(remoteQueue.map((item) => item.text)).toEqual(['post-clear follow-up']);
    expect(enqueueCalls).toEqual([
      { text: 'post-clear follow-up', expectedClearBoundaryMs: appliedBoundary },
    ]);
    expect(makerChatStore.getSnapshot(sessionId).messages.map((m) => m.clientId)).not.toContain('m-1');
    expect(makerChatStore.getSnapshot(sessionId).messages.map((m) => m.clientId)).not.toContain('m-2');
  });

  it('clears retained uncertain-clear acknowledgment metadata once host confirms non-application so a later external clear still cancels stale sends', async () => {
    failNextClearWithGenericError = true;
    await makerChatStore.clearSession(sessionId);
    setOnline(false);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(toastWarning).toHaveBeenCalledTimes(1);

    setOnline(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(clearBoundaryMs).toBeNull();

    setOnline(false);
    await vi.advanceTimersByTimeAsync(50);
    const onRestore = vi.fn();
    await makerChatStore.sendMessage(
      sessionId,
      'before external clear',
      'claude-sonnet-4-6',
      'medium',
      'default',
      '/tmp/project',
      undefined,
      undefined,
      { onRemoteOptimisticFailure: onRestore },
    );

    clearBoundaryMs = Date.now() + 1_000;
    remoteQueue = [];
    setOnline(true);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(remoteQueue).toEqual([]);
  });

  it('does not restore pre-clear unconfirmed optimistic message echoes whose send records were cleared', async () => {
    leaveView?.();
    leaveView = undefined;
    makerChatStore.purgeSession(sessionId);
    sessionId = `remote-clear-timeout-${++serial}`;
    await seedRemoteSession(false);

    setOnline(false);
    await vi.advanceTimersByTimeAsync(50);

    await makerChatStore.sendMessage(
      sessionId,
      'unsent before clear',
      'claude-sonnet-4-6',
      'medium',
      'default',
      '/tmp/project',
    );
    expect(
      makerChatStore.getSnapshot(sessionId).messages.some(
        (m) => m.content === 'unsent before clear' && m.isPendingPersist === true,
      ),
    ).toBe(true);

    await makerChatStore.clearSession(sessionId);
    await vi.advanceTimersByTimeAsync(31_000);

    const restored = makerChatStore.getSnapshot(sessionId);
    expect(restored.messages.map((m) => m.clientId)).toEqual(['m-1', 'm-2']);
    expect(restored.messages.some((m) => m.isPendingPersist === true)).toBe(false);
    expect(restored.messages.some((m) => m.content === 'unsent before clear')).toBe(false);

    setOnline(true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(enqueueCalls).toEqual([]);
  });

  it('resets awaitingContinuationStart when remote /clear succeeds', async () => {
    for (const listener of remotePushListeners) {
      listener(
        {
          deviceId: DEVICE_ID,
          channel: 'maker:event',
          payload: {
            sessionId,
            event: {
              type: 'done',
              source: 'claude-code',
              turnContinuationId: 1,
              data: {},
            },
          },
        },
        OWNER,
      );
    }
    expect(makerChatStore.getSnapshot(sessionId).awaitingContinuationStart).toBe(true);

    await makerChatStore.clearSession(sessionId);

    expect(clearBoundaryMs).not.toBeNull();
    expect(makerChatStore.getSnapshot(sessionId).awaitingContinuationStart).toBe(false);
  });

  it('invalidates in-flight projection queries when an uncertain clear expires so a delayed stale reply cannot drop retained ack metadata', async () => {
    hangNextClearAndApply = true;
    const clearPromise = makerChatStore.clearSession(sessionId);
    setOnline(false);
    await vi.advanceTimersByTimeAsync(600);
    await clearPromise;

    expect(clearBoundaryMs).not.toBeNull();
    const appliedBoundary = clearBoundaryMs!;

    const onRestore = vi.fn();
    await makerChatStore.sendMessage(
      sessionId,
      'post-clear follow-up',
      'claude-sonnet-4-6',
      'medium',
      'default',
      '/tmp/project',
      undefined,
      undefined,
      { onRemoteOptimisticFailure: onRestore },
    );

    holdNextProbe = true;
    makerChatStore.refreshRemoteQueue(sessionId, DEVICE_ID);
    expect(delayedProbeResolver).toBeDefined();
    const staleQueryResolver = delayedProbeResolver!;

    await vi.advanceTimersByTimeAsync(31_000);
    expect(toastWarning).toHaveBeenCalledTimes(1);

    staleQueryResolver.resolve({ ...buildProjection(), clearBoundaryMs: null });
    await vi.advanceTimersByTimeAsync(50);

    setOnline(true);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(onRestore).not.toHaveBeenCalled();
    expect(remoteQueue.map((item) => item.text)).toEqual(['post-clear follow-up']);
    expect(enqueueCalls).toEqual([
      { text: 'post-clear follow-up', expectedClearBoundaryMs: appliedBoundary },
    ]);
  });

  it('removes restored pre-clear window system cards when a late uncertain clear is acknowledged', async () => {
    makerChatStore.insertSystemCard(
      sessionId,
      'orca-team-enable',
      { teamId: 'team-1' },
      {
        clientId: 'card-pre-clear',
        createdAt: new Date(BASE_TIME_MS - 1_000).toISOString(),
      },
    );
    expect(makerChatStore.getSnapshot(sessionId).messages.map((m) => m.clientId)).toContain(
      'card-pre-clear',
    );

    hangNextClearAndApply = true;
    const clearPromise = makerChatStore.clearSession(sessionId);
    setOnline(false);
    await vi.advanceTimersByTimeAsync(600);
    await clearPromise;

    await vi.advanceTimersByTimeAsync(31_000);
    expect(toastWarning).toHaveBeenCalledTimes(1);
    expect(makerChatStore.getSnapshot(sessionId).messages.map((m) => m.clientId)).toContain(
      'card-pre-clear',
    );

    setOnline(true);
    await vi.advanceTimersByTimeAsync(3_000);

    makerChatStore.reloadMessages(sessionId);
    await vi.advanceTimersByTimeAsync(500);

    expect(makerChatStore.getSnapshot(sessionId).messages.map((m) => m.clientId)).not.toContain(
      'card-pre-clear',
    );
  });

  it('does not restore stale isRunning liveness when a running remote session rolls back an expired /clear', async () => {
    const emitStatus = (data: Record<string, unknown>) => {
      for (const listener of remotePushListeners) {
        listener(
          {
            deviceId: DEVICE_ID,
            channel: 'maker:event',
            payload: {
              sessionId,
              event: {
                type: 'status',
                source: 'claude-code',
                data,
              },
            },
          },
          OWNER,
        );
      }
    };
    emitStatus({ status: 'Working...', isRunning: true });
    emitStatus({
      status: 'Working...',
      isRunning: true,
      tokenUsage: 120,
      costUsd: 0.05,
      contextTokens: 500,
      contextWindow: 200_000,
    });
    expect(makerChatStore.getSnapshot(sessionId).agentStatus.isRunning).toBe(true);
    expect(makerChatStore.getSnapshot(sessionId).agentStatus.tokenUsage).toBe(120);

    hangNextClearAndApply = true;
    const clearPromise = makerChatStore.clearSession(sessionId);
    setOnline(false);
    await vi.advanceTimersByTimeAsync(600);
    await clearPromise;

    await vi.advanceTimersByTimeAsync(31_000);
    expect(toastWarning).toHaveBeenCalledTimes(1);

    const rolledBack = makerChatStore.getSnapshot(sessionId).agentStatus;
    expect(rolledBack.isRunning).toBe(false);
    expect(rolledBack.status).toBe('');
    expect(rolledBack.startedAt).toBeNull();
    expect(rolledBack.tokenUsage).toBe(120);
    expect(rolledBack.costUsd).toBe(0.05);

    setOnline(true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(makerChatStore.getSnapshot(sessionId).agentStatus.isRunning).toBe(false);
  });
});
