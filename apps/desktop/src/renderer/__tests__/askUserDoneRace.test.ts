/**
 * Codex ask_user 是 turn 间可存活交互：code-mode 可能在提问未答时就
 * turn/completed。done 不得把卡片标 expired；真正放弃仍走 dismissal。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn() } }));

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
  aroundClientId: vi.fn(async (_sessionId: string, clientId: string) => [{
    clientId, role: 'ask_user', content: { requestId: 'async-1', status: 'cancelled' },
  }]),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'codex',
    remoteHostId: null,
    sdkSessionId: null,
    fastMode: false,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
    model: 'test', effort: 'medium', permissionMode: 'ask', workingDir: '/repo',
  })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
}));

vi.mock('@/lib/memorySettingsStore', () => ({
  getMakerMemoryEnabled: () => true,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string, images = [], files = []) =>
    JSON.stringify({ text, images, files }),
  ),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { setRemoteOptimisticAttachmentUrls } from '@/lib/composerDraftStore';
import { aroundClientId, updateContent as updateMessageContent } from '@/lib/messageService';
import { makerChatStore, type AskUserQuestionItem } from '@/lib/makerChatStore';

const SESSION_ID = 'ask-user-done-race';
const getPendingInteractions = vi.fn<() => Promise<unknown[]>>(async () => []);

function emptyProjection(sessionId: string) {
  return {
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
  };
}

let onEvent: ((data: unknown) => void) | undefined;
let onInteractionRequest: ((data: unknown) => void) | undefined;
let onInteractionDismissed: ((data: unknown) => void) | undefined;

function installElectronBridge(): void {
  onEvent = undefined;
  onInteractionRequest = undefined;
  onInteractionDismissed = undefined;
  const w = globalThis as unknown as { window: Record<string, unknown> };
  w.window = {
    electronAPI: {
      maker: {
        input: {
          getProjection: vi.fn(async (sessionId: string) => emptyProjection(sessionId)),
          enqueue: vi.fn(async (sessionId: string) => emptyProjection(sessionId)),
          steer: vi.fn(async () => false),
          stop: vi.fn(async (sessionId: string) => ({ ...emptyProjection(sessionId), queuePaused: true })),
          resume: vi.fn(async (sessionId: string) => emptyProjection(sessionId)),
        },
        onInputProjection: vi.fn(() => vi.fn()),
        onEvent: (cb: (data: unknown) => void) => {
          onEvent = cb;
          return vi.fn();
        },
        onStatusChanged: vi.fn(() => vi.fn()),
        onInteractionRequest: (cb: (data: unknown) => void) => {
          onInteractionRequest = cb;
          return vi.fn();
        },
        onInteractionDismissed: (cb: (data: unknown) => void) => {
          onInteractionDismissed = cb;
          return vi.fn();
        },
        send: vi.fn(async () => ({ accepted: true })),
        generateTitle: vi.fn(async () => ({ title: 't' })),
        getPendingInteractions,
        setPlanMode: vi.fn(async () => {}),
        resolveInteraction: vi.fn(async () => ({ accepted: true })),
        abortSession: vi.fn(async () => {}),
        closeSession: vi.fn(async () => {}),
        listActive: vi.fn(async () => []),
      },
      localDb: {
        messages: {
          onCreated: vi.fn(() => vi.fn()),
        },
      },
    },
  };
}

function emitAskUserRequest(
  requestId: string,
  questions: AskUserQuestionItem[] = [{ question: '桌面版这次要采用哪种范围？', header: '词典编辑' }],
  delivery?: 'async',
): void {
  onInteractionRequest?.({
    sessionId: SESSION_ID,
    request: {
      kind: 'ask_user_question',
      requestId,
      questions,
      delivery,
    },
    persistId: `persist-${requestId}`,
  });
}

function emitDone(source: 'codex' | 'claude-code' | 'pi'): void {
  onEvent?.({
    sessionId: SESSION_ID,
    event: {
      type: 'done',
      source,
      data: { type: 'task_complete', raw: { id: 'turn-1', status: 'completed' } },
    },
  });
}

function pendingAskStatuses(): string[] {
  return makerChatStore
    .getSnapshot(SESSION_ID)
    .messages.filter((m) => m.role === 'ask_user')
    .map((m) => m.askUserStatus ?? 'unknown');
}

describe('ask_user 与 done 的时序', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPendingInteractions.mockReset().mockResolvedValue([]);
    installElectronBridge();
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.purgeSession(SESSION_ID);
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.purgeSession(SESSION_ID);
    vi.restoreAllMocks();
  });

  // Regression: withdrawal must preserve a draft, show its reason, and keep supplemental sending explicit.
  // Entry: real IPC subscription -> store -> input receipt path. Tier: unit.
  it.each([false, true])('withdraws an async card with edited=%s', async (edited) => {
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    const draft = { requestId: 'async-1', currentIndex: 0, answers: {}, started: true, customInput: 'Finished' };
    if (edited) makerChatStore.setAskUserDraft(SESSION_ID, draft);
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1',
      reason: 'question_withdrawn', withdrawalReason: '已从日志确认' });
    const state = makerChatStore.getLightSnapshot(SESSION_ID);
    expect(state.pendingAskUser?.withdrawalReason).toBe(edited ? '已从日志确认' : undefined);
    expect(state.askUserDraft).toEqual(edited ? draft : null);
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.find((m) => m.askUserRequestId === 'async-1'))
      .toMatchObject({ askUserStatus: 'expired', askUserWithdrawalReason: '已从日志确认' });
    expect(window.electronAPI.maker.input.enqueue).not.toHaveBeenCalled();
    if (edited) {
      vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValueOnce({ accepted: false });
      makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', { 'Original?': 'Finished' });
      await vi.waitFor(() => expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledOnce());
      expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull();
    }
  });

  // Regression: a withdrawn question's unsent supplement must outlive a question switch or a blocking preemption.
  // Entry: real IPC subscription -> store. Tier: unit.
  it.each(['switched-away', 'preempted'] as const)('keeps a withdrawn supplement draft when %s', (mode) => {
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    const draft = { requestId: 'async-1', currentIndex: 0, answers: {}, started: true, customInput: 'Finished' };
    makerChatStore.setAskUserDraft(SESSION_ID, draft);
    let other = 'async-2';
    if (mode === 'switched-away') {
      emitAskUserRequest('async-2', [{ question: 'Next?' }], 'async');
      makerChatStore.selectAskUserQuestion(SESSION_ID, 'async-2');
    } else {
      other = 'blocking-1';
      onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'question_withdrawn', withdrawalReason: '已确认' });
      emitAskUserRequest(other, [{ question: 'Now?' }]);
    }
    if (mode === 'switched-away') {
      onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'question_withdrawn', withdrawalReason: '已确认' });
    }
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe(other);
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: other, reason: 'resolved' });
    const restored = makerChatStore.getLightSnapshot(SESSION_ID);
    expect(restored.pendingAskUser).toMatchObject({ requestId: 'async-1', withdrawalReason: '已确认' });
    expect(restored.askUserDraft).toEqual(draft);
  });

  it.each(['codex', 'claude-code', 'pi'] as const)('%s keeps an edited async draft after expiry and replacement, then sends the original question', async (agentKind) => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind });
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    const draft = { requestId: 'async-1', currentIndex: 0, answers: {}, started: true, customInput: 'Typing' };
    makerChatStore.setAskUserDraft(SESSION_ID, draft);
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'turn_completed' });
    emitAskUserRequest('async-2', [{ question: 'New?' }], 'async');
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('async-1');
    expect(makerChatStore.getLightSnapshot(SESSION_ID).askUserDraft).toBe(draft);
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValueOnce({ accepted: false });
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', { 'Original?': 'Finished' });
    await vi.waitFor(() => expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledOnce());
    const queued = vi.mocked(window.electronAPI.maker.input.enqueue).mock.calls[0][1];
    expect(queued.text.split('\n\n<cindy_question_context>')[0]).toBe('> Original?\n\nFinished');
    expect(queued.text).toContain('This is a delayed answer');
    expect(queued.text).toContain('do not repeat work already completed');
    // The note is for the model only: the message people see is the question and the answer.
    expect(queued.chatMessage.content).toBe('> Original?\n\nFinished');
    expect(queued.persistedContent).not.toContain('cindy_question_context');
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('async-2');
  });

  it.each(['resolve', 'lookup', 'enqueue'] as const)(
    'finishes a protected submission when the turn ends during %s',
    async (stage) => {
      emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
      makerChatStore.setAskUserDraft(SESSION_ID, {
        requestId: 'async-1', currentIndex: 0, answers: {}, started: true, customInput: 'Finished',
      });
      const endTurn = () => {
        onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'turn_completed' });
        onEvent?.({ sessionId: SESSION_ID, event: {
          type: 'status', source: 'codex', data: { isRunning: false, status: 'Done' },
        } });
        emitDone('codex');
      };
      vi.mocked(window.electronAPI.maker.resolveInteraction).mockImplementationOnce(async () => {
        if (stage === 'resolve') endTurn();
        return { accepted: false };
      });
      vi.mocked(aroundClientId).mockImplementationOnce(async () => {
        if (stage === 'lookup') endTurn();
        return [{ clientId: 'persist-async-1', role: 'ask_user',
          content: { requestId: 'async-1', status: 'cancelled' } }] as never;
      });
      vi.mocked(window.electronAPI.maker.input.enqueue).mockImplementationOnce(async () => {
        if (stage === 'enqueue') endTurn();
        // A pre-terminal queue snapshot must not overwrite the newer state.
        return { ...emptyProjection(SESSION_ID), queuePaused: stage === 'enqueue' } as never;
      });
      makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', { 'Original?': 'Finished' });
      await vi.waitFor(() => expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull());
      expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledOnce();
      expect(makerChatStore.getSnapshot(SESSION_ID).queuePaused).toBe(false);
    },
  );

  it('opens new async questions, preserves manual collapse, and snoozes only a matching nonblocking RPC', async () => {
    // Regression: async delivery does not make a question optional or initially hidden.
    emitAskUserRequest('async-visible', [{ id: 'q', question: 'Continue?' }], 'async');
    expect(makerChatStore.getLightSnapshot(SESSION_ID).askUserViewerState).toBe('expanded');
    makerChatStore.setAskUserViewerState(SESSION_ID, 'minimized');
    emitAskUserRequest('async-visible', [{ id: 'q', question: 'Continue?' }], 'async');
    expect(makerChatStore.getLightSnapshot(SESSION_ID).askUserViewerState).toBe('minimized');
    emitAskUserRequest('async-next', [{ id: 'q', question: 'Continue?' }], 'async');
    expect(makerChatStore.getLightSnapshot(SESSION_ID).askUserViewerState).toBe('minimized');
    makerChatStore.selectAskUserQuestion(SESSION_ID, 'async-next');
    expect(makerChatStore.getLightSnapshot(SESSION_ID).askUserViewerState).toBe('expanded');
    onInteractionRequest?.({ sessionId: SESSION_ID, request: { kind: 'ask_user_question', requestId: 'rpc',
      isBlocking: false, questions: [{ id: 'q', question: 'Continue?' }] } });
    makerChatStore.setAskUserDraft(SESSION_ID, { requestId: 'rpc', currentIndex: 0, answers: {}, started: true });
    await vi.waitFor(() => expect(window.electronAPI.maker.resolveInteraction).toHaveBeenCalledWith('rpc', {
      kind: 'ask_user_question', answers: {}, inProgress: true,
    }));
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('rpc');
  });

  it('keeps a collapsed protected async question collapsed when the next one arrives', () => {
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-1', currentIndex: 0, answers: {}, started: true, customInput: 'Typing',
    });
    makerChatStore.setAskUserViewerState(SESSION_ID, 'minimized');
    emitAskUserRequest('async-2', [{ question: 'Next?' }], 'async');
    const snapshot = makerChatStore.getLightSnapshot(SESSION_ID);
    expect(snapshot.pendingAskUser?.requestId).toBe('async-1');
    expect(snapshot.askUserViewerState).toBe('minimized');
  });

  it('does not send a protected supplement after its task is purged', async () => {
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-1', currentIndex: 0, answers: {}, started: true,
    });
    let resolve!: (receipt: { accepted: boolean }) => void;
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockImplementationOnce(
      () => new Promise((done) => { resolve = done; }),
    );
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', { 'Original?': 'Finished' });
    makerChatStore.purgeSession(SESSION_ID);
    emitAskUserRequest('new');
    resolve({ accepted: false });
    await new Promise((done) => setTimeout(done, 0));
    expect(window.electronAPI.maker.input.enqueue).not.toHaveBeenCalled();
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('new');
  });

  it('keeps an edited question when more than 20 other tasks enter the cache', () => {
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    const draft = { requestId: 'async-1', currentIndex: 0, answers: {}, started: true, customInput: 'Still typing' };
    makerChatStore.setAskUserDraft(SESSION_ID, draft);
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'turn_completed' });
    const others = Array.from({ length: 25 }, (_, i) => `draft-lru-${i}`);
    try {
      for (const id of others) makerChatStore.insertSystemCard(id, 'status', { label: id });
      expect(makerChatStore.getLightSnapshot(SESSION_ID).askUserDraft).toBe(draft);
      expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('async-1');
      // Ordinary inactive tasks still get evicted.
      expect(makerChatStore.getSnapshot(others[0]).messages).toHaveLength(0);
    } finally {
      for (const id of others) makerChatStore.purgeSession(id);
    }
  });

  it('does not protect untouched cards or synchronous drafts', () => {
    emitAskUserRequest('untouched', [{ question: 'Q?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, { requestId: 'untouched', currentIndex: 0, answers: {} });
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'untouched', reason: 'turn_completed' });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull();
    emitAskUserRequest('sync');
    makerChatStore.setAskUserDraft(SESSION_ID, { requestId: 'sync', currentIndex: 0, answers: {}, started: true });
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'sync', reason: 'session_closed' });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull();
  });

  it.each(['close', 'stop', 'accepted-elsewhere', 'unknown'] as const)('handles protected reply boundaries: %s', async (action) => {
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, { requestId: 'async-1', currentIndex: 0, answers: {}, started: true });
    if (action === 'stop') {
      makerChatStore.stopSession(SESSION_ID);
      await vi.waitFor(() => expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.resumeOnSubmit).toBe(true));
      vi.mocked(window.electronAPI.maker.input.enqueue).mockResolvedValueOnce({ ...emptyProjection(SESSION_ID), queuePaused: true } as never);
    } else {
      onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'turn_completed' });
    }
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValueOnce({ accepted: false });
    if (action === 'accepted-elsewhere' || action === 'unknown') {
      vi.mocked(aroundClientId).mockResolvedValueOnce([{
        clientId: 'persist-async-1', role: 'ask_user', content: {
          requestId: 'async-1', status: action === 'unknown' ? 'pending' : 'answered',
        },
      }] as never);
    }
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', action === 'close' ? {} : { 'Original?': 'Finished' });
    if (action === 'unknown') {
      await vi.waitFor(() => expect(aroundClientId).toHaveBeenCalled());
      expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('async-1');
    } else {
      await vi.waitFor(() => expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull());
    }
    expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledTimes(action === 'stop' ? 1 : 0);
    expect(window.electronAPI.maker.input.resume).toHaveBeenCalledTimes(action === 'stop' ? 1 : 0);
  });

  it('keeps the same delivery ID when a supplemental receipt is lost and retried', async () => {
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, { requestId: 'async-1', currentIndex: 0, answers: {}, started: true });
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'turn_completed' });
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValue({ accepted: false });
    vi.mocked(window.electronAPI.maker.input.enqueue).mockRejectedValueOnce(new Error('lost receipt'));
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', { 'Original?': 'Finished' });
    await vi.waitFor(() => expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledOnce());
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('async-1');
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'status', source: 'codex', data: { isRunning: true } } });
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', { 'Original?': 'Finished' });
    await vi.waitFor(() => expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledTimes(2));
    const calls = vi.mocked(window.electronAPI.maker.input.enqueue).mock.calls;
    expect(calls[0][1].text).not.toBe(calls[1][1].text);
    expect(calls[0][1].clientId).toBe(calls[1][1].clientId);
  });

  it.each(['codex', 'claude-code', 'pi'] as const)('%s preserves each live question and draft across completion and navigation', async (agentKind) => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind });
    emitAskUserRequest('first', [{ question: 'Same title?' }], 'async');
    const draft = { requestId: 'first', currentIndex: 0, answers: {}, started: true, customInput: 'First draft' };
    makerChatStore.setAskUserDraft(SESSION_ID, draft);
    emitAskUserRequest('second', [{ question: 'Same title?' }], 'async');
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingAskUserQueue).toHaveLength(2);
    makerChatStore.selectAskUserQuestion(SESSION_ID, 'second');
    expect(makerChatStore.getLightSnapshot(SESSION_ID).askUserDraft).toBeNull();
    // Replaying an inactive request must not erase its saved draft.
    emitAskUserRequest('first', [{ question: 'Same title?' }], 'async');
    makerChatStore.selectAskUserQuestion(SESSION_ID, 'first');
    expect(makerChatStore.getLightSnapshot(SESSION_ID).askUserDraft).toBe(draft);
    emitDone(agentKind);
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('first');
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'first', reason: 'resolved',
      decision: { kind: 'ask_user_question', answers: { 'Same title?': 'First answer' } } });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('second');
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'second', reason: 'superseded' });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull();
  });

  it('codex:done 不吞掉未答提问卡', () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
    emitAskUserRequest('ask-1');
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('ask-1');

    emitDone('codex');

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(snap.pendingAskUser?.requestId).toBe('ask-1');
    expect(pendingAskStatuses()).toEqual(['pending']);
  });

  it('Codex SDK completion does not finish the product while confirmation remains', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'status', source: 'codex', data: { isRunning: true } } });
    emitAskUserRequest('human-1');
    for (const type of ['status', 'done'] as const) {
      onEvent?.({ sessionId: SESSION_ID, event: { type, source: 'codex', turnContinuationId: 17,
        data: { status: 'Done', isRunning: false } } });
    }
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(true);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('human-1');
    makerChatStore.answerUserQuestion(SESSION_ID, 'human-1', { 'Proceed?': 'Yes' });
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(SESSION_ID).pendingAskUser).toBeNull());
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(true);
    emitDone('codex');
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.isRunning).toBe(false);
  });

  it('codex:done 的 Host 快照重放保留答题状态及 questions 引用', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
    emitAskUserRequest('ask-replay', [{
      question: 'Pick details',
      header: 'Details',
      multiSelect: true,
      options: [{ label: 'A', description: 'First option' }],
    }]);
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'ask-replay', currentIndex: 0, answers: {},
    });
    makerChatStore.setAskUserViewerState(SESSION_ID, 'minimized');
    const before = makerChatStore.getSnapshot(SESSION_ID);
    // A fresh IPC payload, including different object key order, is still the same question.
    const questions: AskUserQuestionItem[] = [{
      options: [{ description: 'First option', label: 'A' }],
      multiSelect: true,
      header: 'Details',
      question: 'Pick details',
    }];
    getPendingInteractions.mockResolvedValue([{
      request: { kind: 'ask_user_question', requestId: 'ask-replay', questions },
      persistId: 'persist-ask-replay',
    }]);

    emitDone('codex');

    // Wait for the actual async snapshot replay, not just the synchronous done reducer.
    await vi.waitFor(() => {
      expect(makerChatStore.getSnapshot(SESSION_ID).messages.find(
        (m) => m.askUserRequestId === 'ask-replay',
      )?.askUserQuestions).toBe(questions);
    });
    const after = makerChatStore.getSnapshot(SESSION_ID);
    // The prompt restores local unsubmitted text/checkboxes whenever questions changes identity.
    expect(after.pendingAskUser).toBe(before.pendingAskUser);
    expect(after.askUserDraft).toBe(before.askUserDraft);
    expect(after.askUserViewerState).toBe('minimized');
    expect(pendingAskStatuses()).toEqual(['pending']);
  });

  it.each([
    ['new request', 'ask-new', [{ question: 'Pick', options: [{ label: 'A' }] }]],
    ['changed question', 'ask-edit', [{ question: 'Different', options: [{ label: 'A' }] }]],
    ['changed option', 'ask-edit', [{ question: 'Pick', options: [{ label: 'B' }] }]],
    ['changed mode', 'ask-edit', [{ question: 'Pick', options: [{ label: 'A' }], multiSelect: true }]],
  ] as const)('%s still initializes a fresh question', (_name, requestId, questions) => {
    emitAskUserRequest('ask-edit', [{ question: 'Pick', options: [{ label: 'A' }] }]);
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'ask-edit', currentIndex: 0, answers: {},
    });
    makerChatStore.setAskUserViewerState(SESSION_ID, 'minimized');
    const before = makerChatStore.getSnapshot(SESSION_ID);

    emitAskUserRequest(requestId, questions.map((q) => ({
      ...q, options: q.options.map((option) => ({ ...option })),
    })));

    const after = makerChatStore.getSnapshot(SESSION_ID);
    expect(after.pendingAskUser).not.toBe(before.pendingAskUser);
    expect(after.pendingAskUser?.questions).toEqual(questions);
    expect(after.askUserDraft).toBeNull();
    expect(after.askUserViewerState).toBe('expanded');
  });

  it('claude:turn 结束仍将 pending 提问卡标过期', () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'claude-code' });
    emitAskUserRequest('ask-2');
    emitDone('claude-code');

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(snap.pendingAskUser).toBeNull();
    expect(pendingAskStatuses()).toEqual(['expired']);
  });

  it('codex:main 的 dismissal 仍能把存活提问卡标过期', () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
    emitAskUserRequest('ask-3');
    emitDone('codex');
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('ask-3');

    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'ask-3',
      reason: 'session_aborted',
      resolvedAs: 'deny',
    });

    const snap = makerChatStore.getSnapshot(SESSION_ID);
    expect(snap.pendingAskUser).toBeNull();
    expect(pendingAskStatuses()).toEqual(['expired']);
  });

  // #7144: the live IPC path must retain submitted answers after a stale close.
  // Existing tests cover pending expiry, but not answered -> empty dismissal.
  // Unit: two questions, one skipped, turn done before submitting the answer.
  it.each(['resolved-push', 'accepted-receipt'] as const)(
    'keeps an answered cross-turn card after an empty dismissal (%s)',
    async (completion) => {
      makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
      emitAskUserRequest('answered-card', [{ question: 'First?' }, { question: 'Second?' }]);
      emitDone('codex');
      const answers = { 'First?': 'Custom answer', 'Second?': '' };
      makerChatStore.answerUserQuestion(SESSION_ID, 'answered-card', answers);
      if (completion === 'resolved-push') {
        onInteractionDismissed?.({
          sessionId: SESSION_ID, requestId: 'answered-card', reason: 'resolved',
          decision: { kind: 'ask_user_question', answers },
        });
      }
      await vi.waitFor(() => expect(pendingAskStatuses()).toEqual(['answered']));
      const answered = makerChatStore.getSnapshot(SESSION_ID).messages.find(
        (m) => m.askUserRequestId === 'answered-card',
      );

      onInteractionDismissed?.({
        sessionId: SESSION_ID, requestId: 'answered-card',
        reason: 'server_request_resolved', resolvedAs: 'deny',
      });

      const after = makerChatStore.getSnapshot(SESSION_ID);
      expect(after.pendingAskUser).toBeNull();
      expect(after.messages.find((m) => m.askUserRequestId === 'answered-card')).toBe(answered);
      expect(pendingAskStatuses()).toEqual(['answered']);
      expect(answered?.askUserAnswers).toEqual(answers);
      expect(answered?.askUserReply).toBe('First?: Custom answer\nSecond?: (skipped)');
      expect(updateMessageContent).not.toHaveBeenCalled();

      // A real winning decision remains authoritative even for answered rows.
      const winningAnswers = { 'First?': 'Winning answer', 'Second?': '' };
      onInteractionDismissed?.({
        sessionId: SESSION_ID, requestId: 'answered-card', reason: 'resolved',
        decision: { kind: 'ask_user_question', answers: winningAnswers },
      });
      expect(makerChatStore.getSnapshot(SESSION_ID).messages.find(
        (m) => m.askUserRequestId === 'answered-card',
      )).toMatchObject({ askUserStatus: 'answered', askUserAnswers: winningAnswers });
    },
  );

  it('codex:答题只走 resolveInteraction，不本地落库', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
    emitAskUserRequest('ask-4');
    emitDone('codex');
    makerChatStore.answerUserQuestion(SESSION_ID, 'ask-4', {
      '桌面版这次要采用哪种范围？': '完整编辑（推荐）',
    });
    await Promise.resolve();
    expect(updateMessageContent).not.toHaveBeenCalled();
    const resolveInteraction = (globalThis as unknown as {
      window: { electronAPI: { maker: { resolveInteraction: ReturnType<typeof vi.fn> } } };
    }).window.electronAPI.maker.resolveInteraction;
    expect(resolveInteraction).toHaveBeenCalledWith('ask-4', {
      kind: 'ask_user_question',
      answers: { '桌面版这次要采用哪种范围？': '完整编辑（推荐）' },
    });
  });

  it('codex:晚到的成功回执不覆盖赢家 dismissal', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
    emitAskUserRequest('ask-5');
    emitDone('codex');
    makerChatStore.answerUserQuestion(SESSION_ID, 'ask-5', {
      '桌面版这次要采用哪种范围？': '只展示和搜索',
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.find((m) => m.role === 'ask_user'))
      .toMatchObject({
        askUserStatus: 'pending',
      });

    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'ask-5',
      reason: 'resolved',
      resolvedAs: 'deny',
      decision: {
        kind: 'ask_user_question',
        answers: { '桌面版这次要采用哪种范围？': '完整编辑（推荐）' },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(makerChatStore.getSnapshot(SESSION_ID).messages.find((m) => m.role === 'ask_user'))
      .toMatchObject({
        askUserStatus: 'answered',
        askUserAnswers: { '桌面版这次要采用哪种范围？': '完整编辑（推荐）' },
      });
  });
  it.each(['ask', 'approve', 'revise', 'cancel'] as const)('%s keeps the card until accepted and allows retry after rejection', async (action) => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
    if (action === 'ask') emitAskUserRequest('receipt');
    else onInteractionRequest?.({ sessionId: SESSION_ID, request: {
      kind: 'plan_review', requestId: 'receipt', plan: '# Keep this edited plan',
    }, persistId: 'receipt-message' });
    emitDone('codex');
    const original = action === 'ask' ? makerChatStore.getSnapshot(SESSION_ID).pendingAskUser
      : makerChatStore.getSnapshot(SESSION_ID).pendingPlanReview;
    // Rejection can mean execution is paused: the Host still owns this request.
    getPendingInteractions.mockResolvedValue([{ request: {
      kind: action === 'ask' ? 'ask_user_question' : 'plan_review', ...original,
    }, persistId: action === 'ask' ? 'persist-receipt' : 'receipt-message' }]);
    const resolveInteraction = vi.mocked(window.electronAPI.maker.resolveInteraction);
    let resolve!: (receipt: { accepted: boolean }) => void;
    resolveInteraction.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const submit = () => {
      if (action === 'ask') makerChatStore.answerUserQuestion(SESSION_ID, 'receipt', { 'Choose?': 'A' });
      else if (action === 'cancel') makerChatStore.cancelPlanReview(SESSION_ID, 'receipt');
      else makerChatStore.respondToPlanReview(SESSION_ID, 'receipt', action === 'approve', 'Keep my feedback');
    };
    const pending = () => action === 'ask' ? makerChatStore.getSnapshot(SESSION_ID).pendingAskUser
      : makerChatStore.getSnapshot(SESSION_ID).pendingPlanReview;
    submit(); submit();
    expect(resolveInteraction).toHaveBeenCalledTimes(1);
    expect(pending()).toBe(original);
    resolve({ accepted: false });
    await new Promise((done) => setTimeout(done, 0));
    expect(pending()).toEqual(original);
    expect(updateMessageContent).not.toHaveBeenCalled();
    submit();
    await vi.waitFor(() => expect(pending()).toBeNull());
    expect(resolveInteraction).toHaveBeenCalledTimes(2);
    expect(updateMessageContent).not.toHaveBeenCalled();
  });

  it.each(['reject', 'missing', 'timeout'] as const)('retains an unanswered card after a %s receipt and can retry', async (failure) => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
    emitAskUserRequest('failed-receipt');
    getPendingInteractions.mockResolvedValue([{ request: {
      kind: 'ask_user_question', ...makerChatStore.getSnapshot(SESSION_ID).pendingAskUser,
    }, persistId: 'persist-failed-receipt' }]);
    const resolveInteraction = vi.mocked(window.electronAPI.maker.resolveInteraction);
    if (failure === 'reject') resolveInteraction.mockRejectedValueOnce(new Error('offline'));
    if (failure === 'missing') resolveInteraction.mockResolvedValueOnce(undefined as never);
    if (failure === 'timeout') {
      vi.useFakeTimers();
      resolveInteraction.mockImplementationOnce(() => new Promise(() => {}));
    }
    try {
      makerChatStore.answerUserQuestion(SESSION_ID, 'failed-receipt', { 'Choose?': 'A' });
      if (failure === 'timeout') await vi.advanceTimersByTimeAsync(15_001);
      else await new Promise((done) => setTimeout(done, 0));
      expect(makerChatStore.getSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('failed-receipt');
      expect(pendingAskStatuses()).toEqual(['pending']);
    } finally { vi.useRealTimers(); }
    makerChatStore.answerUserQuestion(SESSION_ID, 'failed-receipt', { 'Choose?': 'A' });
    await vi.waitFor(() => expect(pendingAskStatuses()).toEqual(['answered']));
  });

  it('ignores a late receipt after the task was purged', async () => {
    emitAskUserRequest('old');
    let resolve!: (receipt: { accepted: boolean }) => void;
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    makerChatStore.answerUserQuestion(SESSION_ID, 'old', { 'Choose?': 'A' });
    makerChatStore.purgeSession(SESSION_ID);
    emitAskUserRequest('new');
    resolve({ accepted: true });
    await new Promise((done) => setTimeout(done, 0));
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('new');
    expect(pendingAskStatuses()).toEqual(['pending']);
  });

  it('restores a detached question after renderer reload and accepts its answer', async () => {
    const request = { kind: 'ask_user_question', requestId: 'codex:connection:0',
      questions: [{ question: 'Choose?' }] };
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
    emitAskUserRequest(request.requestId, request.questions);
    emitDone('codex');
    makerChatStore.purgeSession(SESSION_ID);
    getPendingInteractions.mockResolvedValue([{ request, persistId: 'persist-reloaded' }]);
    await makerChatStore.reconcilePendingInteractions(SESSION_ID);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe(request.requestId);
    makerChatStore.answerUserQuestion(SESSION_ID, request.requestId, { 'Choose?': 'A' });
    await vi.waitFor(() => expect(pendingAskStatuses()).toEqual(['answered']));
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingAskUser).toBeNull();
  });

  // #1743, unit: the Stop merge must finish both Claude streams while retaining
  // an asynchronous question from the newer main-branch behavior.
  // Entry: real event listener and makerChatStore.stopSession.
  it('stops concurrent Claude streams without expiring an async question', () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'claude-code' });
    for (const [persistId, parentUuid] of [['root', null], ['child', 'toolu-child']] as const) {
      onEvent?.({ sessionId: SESSION_ID, persistId, event: {
        type: 'text', source: 'claude-code',
        data: { text: persistId, isFinal: false }, agentMeta: { parentUuid },
      } });
    }
    emitAskUserRequest('async-keep', [{ question: 'Keep alive?' }], 'async');
    makerChatStore.stopSession(SESSION_ID);
    const messages = makerChatStore.getSnapshot(SESSION_ID).messages;
    expect(messages.filter((m) => m.clientId === 'root' || m.clientId === 'child'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ clientId: 'root', content: 'root', isStreaming: false }),
        expect.objectContaining({ clientId: 'child', content: 'child', isStreaming: false }),
      ]));
    expect(pendingAskStatuses()).toEqual(['pending']);
  });

  // Regression: Stop and terminal errors must keep retained async questions pending in messages,
  // empty {} closes must mark bubbles expired (not answered), and followUpExpiredAskUser must
  // focus a still-live card or send a delayed-context ordinary message when expired.
  // Entry: makerChatStore event/stop/followUp methods; tier: unit.
  it('retains pending async bubble status across stop/error, marks empty close expired, and supports safe follow-up', async () => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
    emitAskUserRequest('async-keep', [{ question: 'Keep alive?' }], 'async');
    makerChatStore.stopSession(SESSION_ID);
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('async-keep');
    expect(pendingAskStatuses()).toEqual(['pending']);

    onEvent?.({
      sessionId: SESSION_ID,
      event: { type: 'error', source: 'codex', data: { message: 'network blip' } },
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('async-keep');
    expect(pendingAskStatuses()).toEqual(['pending']);

    // Follow-up against a still-pending question focuses the live card instead of sending duplicate.
    const focusedLive = await makerChatStore.followUpExpiredAskUser(SESSION_ID, {
      requestId: 'async-keep',
      questions: [{ question: 'Keep alive?' }],
      answers: { 'Keep alive?': 'Yes' },
    });
    expect(focusedLive).toBe(true);
    expect(window.electronAPI.maker.input.enqueue).not.toHaveBeenCalled();

    // Closing with empty answers must settle as expired, NOT answered.
    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'async-keep',
      reason: 'resolved',
      decision: { kind: 'ask_user_question', answers: {} },
    });
    expect(pendingAskStatuses()).toEqual(['expired']);

    // Collaborator-answered card preserves skippedKeys and answeredBy metadata.
    emitAskUserRequest('async-collab', [{ question: 'Q1?' }, { question: 'Q2?' }], 'async');
    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'async-collab',
      reason: 'resolved',
      decision: {
        kind: 'ask_user_question',
        answers: { 'Q1?': 'A', 'Q2?': '' },
        skippedKeys: ['Q2?'],
        answeredBy: { kind: 'shared_member', displayName: 'Fico' },
      },
    });
    const collabMsg = makerChatStore.getSnapshot(SESSION_ID).messages.find(
      (m) => m.askUserRequestId === 'async-collab',
    );
    expect(collabMsg).toMatchObject({
      askUserStatus: 'answered',
      askUserSkippedKeys: ['Q2?'],
      askUserAnsweredBy: { kind: 'shared_member', displayName: 'Fico' },
    });

    // Follow-up against an expired card sends a delayed ordinary user message carrying original question.
    const sent = await makerChatStore.followUpExpiredAskUser(SESSION_ID, {
      requestId: 'async-keep',
      questions: [{ question: 'Keep alive?' }],
      answers: { 'Keep alive?': 'Yes, please continue' },
    });
    expect(sent).toBe(true);
    expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledOnce();
    const queued = vi.mocked(window.electronAPI.maker.input.enqueue).mock.calls[0][1];
    expect(queued.clientId).toContain('question-reply:followup:async-keep:');
    expect(queued.text).toContain('<cindy_question_context>');
    expect(queued.text).toContain('Yes, please continue');
    expect(queued.chatMessage.content).toBe('> Keep alive?\n\nYes, please continue');
  });

  it('releases protected draft image URLs when interaction_dismissed or session purge discards the draft', () => {
    const syncSpy = vi.mocked(setRemoteOptimisticAttachmentUrls);
    const blobUrlA = `cindy-media://blobs/${'e'.repeat(64)}.png`;
    const blobUrlB = `cindy-media://blobs/${'f'.repeat(64)}.png`;

    emitAskUserRequest('req-gc-dismiss', [{ question: 'Screenshot?' }]);
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'req-gc-dismiss',
      answers: {},
      customInput: '',
      showCustomInput: false,
      currentIndex: 0,
      attachments: [
        { id: 'img-a', name: 'a.png', path: 'clipboard://a', ext: '.png', size: 8, category: 'image', mimeType: 'image/png', url: blobUrlA },
      ],
    });
    expect(syncSpy.mock.calls.at(-1)?.[0]).toContain(blobUrlA);

    // Another window answers -> interaction_dismissed clears draft -> GC protection released.
    syncSpy.mockClear();
    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'req-gc-dismiss',
      reason: 'resolved',
      decision: { answers: { 'Screenshot?': 'Done' } },
    });
    expect(syncSpy).toHaveBeenCalled();
    expect(syncSpy.mock.calls.at(-1)?.[0]).not.toContain(blobUrlA);

    // Purging a session with an unsent draft also releases GC protection.
    emitAskUserRequest('req-gc-purge', [{ question: 'Another screenshot?' }]);
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'req-gc-purge',
      answers: {},
      customInput: '',
      showCustomInput: false,
      currentIndex: 0,
      attachments: [
        { id: 'img-b', name: 'b.png', path: 'clipboard://b', ext: '.png', size: 8, category: 'image', mimeType: 'image/png', url: blobUrlB },
      ],
    });
    expect(syncSpy.mock.calls.at(-1)?.[0]).toContain(blobUrlB);
    syncSpy.mockClear();
    makerChatStore.purgeSession(SESSION_ID);
    expect(syncSpy).toHaveBeenCalled();
    expect(syncSpy.mock.calls.at(-1)?.[0]).not.toContain(blobUrlB);
  });

});
