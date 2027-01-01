import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn(), error: vi.fn(), info: vi.fn() } }));

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => ({ items: [], hasMore: false, oldestId: null })),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  update: vi.fn(async () => {}),
  touchUserSend: vi.fn(async () => {}),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
  getUserPromptRevision: () => undefined,
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { makerChatStore } from '@/lib/makerChatStore';
import { toast } from '@/lib/toast';

const SESSION_ID = 'perm-session-approval';

type ListenerKey = 'event' | 'statusChanged' | 'inputProjection' | 'interaction' | 'dismissed' | 'messageCreated';

let listeners: Partial<Record<ListenerKey, (data: unknown) => void>>;
let resolveInteraction: ReturnType<typeof vi.fn>;
let listActive: ReturnType<typeof vi.fn>;
let getPendingInteractions: ReturnType<typeof vi.fn>;

function subscribe(key: ListenerKey) {
  return (cb: (data: unknown) => void) => {
    listeners[key] = cb;
    return vi.fn();
  };
}

function installElectronBridge(): void {
  resolveInteraction = vi.fn(async () => ({ accepted: true }));
  getPendingInteractions = vi.fn(async () => []);
  listActive = vi.fn(async () => []);
  listeners = {};
  const w = globalThis as unknown as { window: Record<string, unknown> };
  w.window = {
    electronAPI: {
      maker: {
        onEvent: subscribe('event'),
        onStatusChanged: subscribe('statusChanged'),
        onInputProjection: subscribe('inputProjection'),
        onInteractionRequest: subscribe('interaction'),
        onInteractionDismissed: subscribe('dismissed'),
        input: {
          stop: vi.fn(async (sessionId: string) => ({ sessionId, pendingQueue: [] })),
          getProjection: vi.fn(async (sessionId: string) => ({
            sessionId,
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
          })),
        },
        resolveInteraction,
        getPendingInteractions,
        send: vi.fn(async () => {}),
        generateTitle: vi.fn(async () => ({ title: 't' })),
        abortSession: vi.fn(async () => {}),
        closeSession: vi.fn(async () => {}),
        listActive,
      },
      localDb: {
        messages: {
          onCreated: subscribe('messageCreated'),
        },
      },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.purgeSession(SESSION_ID);
  installElectronBridge();
});

afterEach(() => vi.useRealTimers());

function showPermission(requestId = 'receipt-1') {
  const request = { kind: 'permission', requestId, toolName: 'mcp:cindy', input: {} };
  listeners.interaction?.({ sessionId: SESSION_ID, request });
  return request;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('permission interaction IPC', () => {
  it('projects quota metadata from main into the pending permission', () => {
    makerChatStore.initGlobalListeners();
    listeners.interaction?.({ sessionId: SESSION_ID, request: { kind: 'permission', requestId: 'quota', toolName: 'Bash', input: {},
      metadata: { autoReviewUnavailable: true, autoReviewUnavailableReason: 'quota_exhausted' } } });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toMatchObject({ autoReviewUnavailable: true, autoReviewQuotaExhausted: true });
  });

  it('projects host-owned task_action attachmentSummary and ignores spoofed metadata', () => {
    makerChatStore.initGlobalListeners();
    const summary = {
      groupName: '财务群',
      isExternal: false,
      threadTitle: '月结核对',
      files: [{ name: '报销单.pdf', size: 2048 }],
      totalBytes: 2048,
    };
    listeners.interaction?.({
      sessionId: SESSION_ID,
      request: {
        kind: 'permission',
        requestId: 'spoofed-attach',
        toolName: 'mcp__cindy_helper__send_group_message',
        input: { group_id: 'g1', attachment_refs: ['r1'] },
        metadata: { hostOwnedConfirmation: 'other', attachmentSummary: summary },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission?.attachmentSummary).toBeUndefined();

    listeners.interaction?.({
      sessionId: SESSION_ID,
      request: {
        kind: 'permission',
        requestId: 'valid-attach',
        toolName: 'mcp__cindy_helper__send_group_message',
        input: { group_id: 'g1', attachment_refs: ['r1'] },
        metadata: { hostOwnedConfirmation: 'task_action', attachmentSummary: summary },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission?.attachmentSummary).toEqual(summary);

    listeners.interaction?.({
      sessionId: SESSION_ID,
      request: {
        kind: 'permission',
        requestId: 'valid-attach',
        toolName: 'mcp__cindy_helper__send_group_message',
        input: { group_id: 'g1', attachment_refs: ['r1'] },
        metadata: { hostOwnedConfirmation: 'task_action', attachmentSummary: summary },
      },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission?.attachmentSummary).toEqual(summary);
  });

  it('rehydrates a running turn from main after renderer listener init', async () => {
    listActive.mockResolvedValueOnce([
      {
        sessionId: SESSION_ID,
        agentKind: 'claude-code',
        workDir: '/tmp/project',
        capabilities: {},
        isTurnRunning: true,
      },
    ]);

    makerChatStore.initGlobalListeners();
    makerChatStore.syncActiveTurnsFromMain();
    await Promise.resolve();
    await Promise.resolve();

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(snap.isStreaming).toBe(true);
    expect(snap.agentStatus.isRunning).toBe(true);
    expect(snap.agentStatus.status).toBe('Running');
  });

  it('rehydrates a running Pi turn instead of dropping the active snapshot', async () => {
    listActive.mockResolvedValueOnce([
      {
        sessionId: SESSION_ID,
        agentKind: 'pi',
        workDir: '/tmp/project',
        capabilities: {},
        isTurnRunning: true,
      },
    ]);

    makerChatStore.initGlobalListeners();
    makerChatStore.syncActiveTurnsFromMain();
    await Promise.resolve();
    await Promise.resolve();

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(snap.agentKind).toBe('pi');
    expect(snap.isStreaming).toBe(true);
    expect(snap.agentStatus.isRunning).toBe(true);
  });

  it('rehydrates a running ACP plugin-engine turn instead of dropping the active snapshot', async () => {
    listActive.mockResolvedValueOnce([
      {
        sessionId: SESSION_ID,
        agentKind: 'acp',
        workDir: '/tmp/project',
        capabilities: {},
        isTurnRunning: true,
      },
    ]);

    makerChatStore.initGlobalListeners();
    makerChatStore.syncActiveTurnsFromMain();
    await Promise.resolve();
    await Promise.resolve();

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(snap.agentKind).toBe('acp');
    expect(snap.isStreaming).toBe(true);
    expect(snap.agentStatus.isRunning).toBe(true);
    expect(makerChatStore.getRunningSnapshot().get(SESSION_ID)?.isRunning).toBe(true);
  });

  it('preserves title, description, and suggestions from main to pendingPermission', () => {
    const suggestions = [
      {
        type: 'addRules',
        rules: [{ toolName: 'mcp__lizi_feishu__call_tool' }],
        behavior: 'allow',
        destination: 'session',
      },
    ];

    makerChatStore.initGlobalListeners();
    listeners.interaction?.({
      sessionId: SESSION_ID,
      request: {
        kind: 'permission',
        requestId: 'perm-1',
        toolName: 'mcp:lizi_feishu',
        input: { serverName: 'lizi_feishu' },
        title: 'Allow Codex to use call_tool?',
        description: 'Allow the lizi_feishu MCP server to run tool "call_tool"?',
        suggestions,
      },
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toEqual({
      requestId: 'perm-1',
      toolName: 'mcp:lizi_feishu',
      input: { serverName: 'lizi_feishu' },
      title: 'Allow Codex to use call_tool?',
      displayName: undefined,
      description: 'Allow the lizi_feishu MCP server to run tool "call_tool"?',
      suggestions,
      autoReviewUnavailable: false,
    });
  });

  it('forwards updatedPermissions back through resolveInteraction', async () => {
    const permissionUpdates = [
      {
        type: 'addRules',
        rules: [{ toolName: 'mcp__lizi_feishu__call_tool' }],
        behavior: 'allow',
        destination: 'session',
      },
    ];

    makerChatStore.initGlobalListeners();
    listeners.interaction?.({
      sessionId: SESSION_ID,
      request: {
        kind: 'permission',
        requestId: 'perm-2',
        toolName: 'mcp:lizi_feishu',
        input: {},
        suggestions: permissionUpdates,
      },
    });

    makerChatStore.respondToPermission(SESSION_ID, {
      behavior: 'allow',
      updatedPermissions: permissionUpdates,
      decisionClassification: 'user_permanent',
    });

    expect(resolveInteraction).toHaveBeenCalledWith(
      'perm-2',
      expect.objectContaining({
        kind: 'permission',
        behavior: 'allow',
        permissionUpdates,
      }),
    );
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission?.submitting).toBe(true);
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toBeNull());
  });

  it.each(['a', 'b'])('keeps the other approval after dismissing %s first', (first) => {
    makerChatStore.initGlobalListeners();
    showPermission('a');
    showPermission('b');
    showPermission('a');
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission?.requestId).toBe('b');
    const second = first === 'a' ? 'b' : 'a';
    listeners.dismissed?.({ sessionId: SESSION_ID, requestId: first, reason: 'resolved' });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission?.requestId).toBe(second);
    listeners.dismissed?.({ sessionId: SESSION_ID, requestId: second, reason: 'cancelled' });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission).toBeNull();
  });

  it('answers each ordinary permission once and ignores an action from a replaced card', async () => {
    makerChatStore.initGlobalListeners();
    showPermission('a');
    showPermission('b');
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' }, { requestId: 'a' });
    expect(resolveInteraction).not.toHaveBeenCalled();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'deny' }, { requestId: 'b' });
    await vi.waitFor(() => expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission?.requestId).toBe('a'));
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' }, { requestId: 'a' });
    await vi.waitFor(() => expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission).toBeNull());
    expect(resolveInteraction.mock.calls.map(([id, decision]) => [id, decision.behavior])).toEqual([
      ['b', 'deny'], ['a', 'allow'],
    ]);
  });

  it('reads waiting content of many sessions without creating or evicting any', () => {
    makerChatStore.initGlobalListeners();
    showPermission('a');
    const listener = vi.fn();
    const stop = makerChatStore.subscribePendingInteractions(listener);
    for (let index = 0; index < 60; index += 1) expect(makerChatStore.peekPendingInteractions(`idle-${index}`)).toBeNull();
    expect(listener).not.toHaveBeenCalled();
    expect(makerChatStore.peekPendingInteractions(SESSION_ID)?.pendingPermission?.requestId).toBe('a');
    listeners.interaction?.({ sessionId: 'idle-1', request: { kind: 'permission', requestId: 'late', toolName: 'Bash', input: {} } });
    expect(listener).toHaveBeenCalled();
    expect(makerChatStore.peekPendingInteractions('idle-1')?.pendingPermission?.requestId).toBe('late');
    stop();
    makerChatStore.purgeSession('idle-1');
  });

  it('answers a queued permission from outside its session and leaves the visible one alone', async () => {
    makerChatStore.initGlobalListeners();
    showPermission('a');
    showPermission('b');
    const queued = () => makerChatStore.peekPendingInteractions(SESSION_ID)?.pendingPermissionQueue.map((item) => item.requestId);
    expect(queued()).toEqual(['a']);
    const seen: unknown[] = [];
    const stop = makerChatStore.subscribePendingInteractions(() => seen.push(queued()));
    const onOutcome = vi.fn();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' }, { requestId: 'a', queued: true, onOutcome });
    await vi.waitFor(() => expect(onOutcome).toHaveBeenCalledWith('accepted'));
    expect(resolveInteraction.mock.calls.map(([id]) => id)).toEqual(['a']);
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission?.requestId).toBe('b');
    expect(queued()).toEqual([]);
    expect(seen.at(-1)).toEqual([]);
    stop();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' }, { requestId: 'a', queued: true, onOutcome });
    expect(onOutcome).toHaveBeenLastCalledWith('ended');
    expect(resolveInteraction).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['still waiting', async (request: unknown) => [{ request }], 'retry'],
    ['already gone', async () => [], 'ended'],
    ['unreachable', async () => { throw new Error('offline'); }, 'unconfirmed'],
  ] as const)('tells the caller whether an undelivered permission is %s', async (_name, pending, expected) => {
    resolveInteraction.mockRejectedValue(new Error('offline'));
    makerChatStore.initGlobalListeners();
    const request = showPermission('a');
    getPendingInteractions.mockImplementation(() => pending(request));
    const onOutcome = vi.fn();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' }, { requestId: 'a', queued: true, onOutcome });
    await vi.waitFor(() => expect(onOutcome).toHaveBeenCalledTimes(1));
    expect(onOutcome).toHaveBeenCalledWith(expected);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('confirms a missing receipt after fifteen seconds before the buttons come back', async () => {
    vi.useFakeTimers();
    resolveInteraction.mockReturnValue(new Promise(() => undefined));
    makerChatStore.initGlobalListeners();
    const request = showPermission('a');
    getPendingInteractions.mockResolvedValue([{ request }]);
    const onOutcome = vi.fn();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' }, { requestId: 'a', queued: true, onOutcome });
    await vi.advanceTimersByTimeAsync(14_900);
    expect(onOutcome).not.toHaveBeenCalled();
    expect(getPendingInteractions).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(getPendingInteractions).toHaveBeenCalled();
    expect(onOutcome).toHaveBeenCalledWith('retry');
  });

  it.each([
    ['accepted', async () => ({ accepted: true }), async () => [], 'accepted'],
    ['still waiting', async () => { throw new Error('offline'); }, 'same', 'retry'],
    ['unreachable', async () => { throw new Error('offline'); }, async () => { throw new Error('offline'); }, 'unconfirmed'],
  ] as const)('reports a question answer as %s', async (_name, receipt, pending, expected) => {
    vi.useFakeTimers();
    const request = { kind: 'ask_user_question', requestId: 'q', questions: [{ question: 'Go?', options: [{ label: 'Yes' }] }] };
    resolveInteraction.mockImplementation(receipt);
    getPendingInteractions.mockImplementation(pending === 'same' ? async () => [{ request }] : pending);
    makerChatStore.initGlobalListeners();
    listeners.interaction?.({ sessionId: SESSION_ID, request });
    const onOutcome = vi.fn();
    makerChatStore.answerUserQuestion(SESSION_ID, 'q', { 'Go?': 'Yes' }, { onOutcome });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onOutcome.mock.calls).toEqual([[expected]]);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it.each(['accepted', 'expired', 'offline'] as const)('applies a hidden request’s %s receipt only to that request', async (outcome) => {
    const receipt = deferred<{ accepted: boolean }>();
    resolveInteraction.mockReturnValueOnce(receipt.promise);
    makerChatStore.initGlobalListeners();
    const a = showPermission('a');
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' });
    const b = showPermission('b');
    getPendingInteractions.mockResolvedValue([{ request: a }, { request: b }]);
    await makerChatStore.reconcilePendingInteractions(SESSION_ID);
    if (outcome === 'offline') receipt.reject(new Error('offline'));
    else receipt.resolve({ accepted: outcome === 'accepted' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const visible = makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission;
    expect(visible?.requestId).toBe('b');
    expect(visible?.submitting).toBeUndefined();
    expect(visible?.submissionFailed).toBeUndefined();
    listeners.dismissed?.({ sessionId: SESSION_ID, requestId: 'b' });
    const remaining = makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission;
    if (outcome === 'offline') expect(remaining).toMatchObject({ requestId: 'a', submitting: false, submissionFailed: true });
    else expect(remaining).toBeNull();
  });

  it('restores concurrent approvals, prunes missing ones and discards snapshots overtaken by dismissal', async () => {
    makerChatStore.initGlobalListeners();
    const items = ['a', 'b', 'c'].map(requestId => ({ request: { kind: 'permission', requestId, toolName: 'Read', input: {} } }));
    getPendingInteractions.mockResolvedValueOnce(items).mockResolvedValueOnce([items[0], items[2]]);
    await makerChatStore.reconcilePendingInteractions(SESSION_ID);
    await makerChatStore.reconcilePendingInteractions(SESSION_ID);
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission?.requestId).toBe('c');
    const stale = deferred<unknown[]>();
    getPendingInteractions.mockReturnValueOnce(stale.promise);
    const pending = makerChatStore.reconcilePendingInteractions(SESSION_ID);
    listeners.dismissed?.({ sessionId: SESSION_ID, requestId: 'c' });
    stale.resolve(items);
    await pending;
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission?.requestId).toBe('a');
    listeners.dismissed?.({ sessionId: SESSION_ID, requestId: 'a' });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission).toBeNull();
  });

  it('clears all approvals on stop without mixing sessions or carrying cards into a new turn', () => {
    makerChatStore.initGlobalListeners();
    const other = 'permission-other';
    showPermission('a');
    showPermission('b');
    listeners.interaction?.({ sessionId: other, request: { kind: 'permission', requestId: 'other', toolName: 'Read', input: {} } });
    makerChatStore.stopSession(SESSION_ID);
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission).toBeNull();
    expect(makerChatStore.getLightSnapshot(other).pendingPermission?.requestId).toBe('other');
    showPermission('next');
    listeners.dismissed?.({ sessionId: SESSION_ID, requestId: 'next' });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingPermission).toBeNull();
    makerChatStore.purgeSession(other);
  });

  it('keeps the card until acknowledged and ignores duplicate decisions', async () => {
    const receipt = deferred<{ accepted: boolean }>();
    resolveInteraction.mockReturnValueOnce(receipt.promise);
    makerChatStore.initGlobalListeners();
    showPermission();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' });
    showPermission();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'deny' });
    expect(resolveInteraction).toHaveBeenCalledTimes(1);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission?.submitting).toBe(true);
    receipt.resolve({ accepted: true });
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toBeNull());
  });

  it('removes an expired request when the host refuses the receipt', async () => {
    resolveInteraction.mockResolvedValueOnce({ accepted: false });
    makerChatStore.initGlobalListeners();
    showPermission();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' });
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toBeNull());
    expect(getPendingInteractions).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledOnce();
  });

  it.each(['reject', 'throw', 'missing-receipt', 'timeout'] as const)('makes an undelivered decision retryable after %s', async (failure) => {
    if (failure === 'timeout') vi.useFakeTimers();
    if (failure === 'reject') resolveInteraction.mockRejectedValueOnce(new Error('offline'));
    if (failure === 'throw') resolveInteraction.mockImplementationOnce(() => { throw new Error('offline'); });
    if (failure === 'missing-receipt') resolveInteraction.mockResolvedValueOnce(undefined);
    if (failure === 'timeout') resolveInteraction.mockReturnValueOnce(new Promise(() => {}));
    makerChatStore.initGlobalListeners();
    const request = showPermission();
    getPendingInteractions.mockResolvedValueOnce([{ request }]);
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' });
    if (failure === 'timeout') await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toMatchObject({
      requestId: 'receipt-1', submitting: false, submissionFailed: true,
    }));
    expect(resolveInteraction).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledOnce();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' });
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toBeNull());
    expect(resolveInteraction).toHaveBeenCalledTimes(2);
  });

  it('does not resurrect a request when the decision succeeded but its receipt was lost', async () => {
    resolveInteraction.mockRejectedValueOnce(new Error('reply lost'));
    makerChatStore.initGlobalListeners();
    showPermission();
    getPendingInteractions.mockResolvedValueOnce([]);
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' });
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toBeNull());
    expect(getPendingInteractions).toHaveBeenCalledWith(SESSION_ID);
    expect(resolveInteraction).toHaveBeenCalledTimes(1);
  });

  it('makes the card retryable even when both the receipt and reconciliation hang', async () => {
    vi.useFakeTimers();
    resolveInteraction.mockReturnValueOnce(new Promise(() => {}));
    getPendingInteractions.mockReturnValueOnce(new Promise(() => {}));
    makerChatStore.initGlobalListeners();
    showPermission();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toMatchObject({ submitting: false, submissionFailed: true });
    expect(resolveInteraction).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledOnce();
  });

  it.each(['accepted', 'rejected'] as const)('ignores a late %s receipt after dismiss or a newer request', async (outcome) => {
    const receipt = deferred<{ accepted: boolean }>();
    resolveInteraction.mockReturnValueOnce(receipt.promise);
    makerChatStore.initGlobalListeners();
    showPermission();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' });
    listeners.dismissed?.({ sessionId: SESSION_ID, requestId: 'receipt-1', reason: 'resolved' });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toBeNull();
    showPermission('receipt-2');
    if (outcome === 'accepted') receipt.resolve({ accepted: true });
    else receipt.reject(new Error('late rejection'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toMatchObject({ requestId: 'receipt-2' });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission?.submitting).toBeUndefined();
    expect(getPendingInteractions).not.toHaveBeenCalled();
  });

  it('ignores a failure snapshot if a newer permission arrived while reading it', async () => {
    const snapshot = deferred<unknown[]>();
    resolveInteraction.mockRejectedValueOnce(new Error('offline'));
    getPendingInteractions.mockReturnValueOnce(snapshot.promise);
    makerChatStore.initGlobalListeners();
    showPermission();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' });
    await vi.waitFor(() => expect(getPendingInteractions).toHaveBeenCalledOnce());
    showPermission('receipt-2');
    snapshot.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toMatchObject({ requestId: 'receipt-2' });
  });

  it('does not restore a submitted permission after the session is purged', async () => {
    const receipt = deferred<{ accepted: boolean }>();
    resolveInteraction.mockReturnValueOnce(receipt.promise);
    makerChatStore.initGlobalListeners();
    showPermission();
    makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' });
    makerChatStore.purgeSession(SESSION_ID);
    receipt.reject(new Error('late rejection'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getPendingInteractions).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission).toBeNull();
  });
});

describe('PermissionPrompt source contract', () => {
  const source = readFileSync(
    resolve(__dirname, '..', 'components', 'new-chat', 'PermissionPrompt.tsx'),
    'utf8',
  );

  it('only renders Always allow for session when session suggestions exist', () => {
    expect(source).toMatch(/canAlwaysAllowForSession\s*&&/);
  });

  it('uses maker-provided session-scoped suggestions without rewriting vendor payloads', () => {
    expect(source).toMatch(/destination\s*===\s*'session'/);
    expect(source).not.toContain("...suggestion, destination: 'session'");
  });
});

it('keeps concurrent page approvals separate and answers the exact Host request', async () => {
  makerChatStore.initGlobalListeners();
  showPermission('model');
  for (const id of ['page-a', 'page-b']) listeners.interaction?.({ sessionId: SESSION_ID, request: {
    kind: 'permission', requestId: id, toolName: 'Interactive view: save', input: { id },
    metadata: { mcpApp: { clientId: id, serverId: 'custom', title: 'Planner', scope: 'once' } },
  } });
  expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission?.requestId).toBe('model');
  expect(makerChatStore.getSnapshot(SESSION_ID).pendingAppPermissions?.map(p => p.requestId)).toEqual(['page-a', 'page-b']);
  makerChatStore.respondToPermission(SESSION_ID, { behavior: 'allow' }, 'page-b');
  await vi.waitFor(() => expect(resolveInteraction).toHaveBeenCalledWith('page-b', expect.objectContaining({ behavior: 'allow' })));
  await vi.waitFor(() => expect(makerChatStore.getSnapshot(SESSION_ID).pendingAppPermissions?.map(p => p.requestId)).toEqual(['page-a']));
  listeners.dismissed?.({ sessionId: SESSION_ID, requestId: 'page-a', reason: 'cancelled' });
  expect(makerChatStore.getSnapshot(SESSION_ID).pendingAppPermissions).toEqual([]);
  expect(makerChatStore.getSnapshot(SESSION_ID).pendingPermission?.requestId).toBe('model');
});
