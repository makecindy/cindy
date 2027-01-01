import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn(), error: vi.fn(), info: vi.fn() } }));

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
  getUserPromptRevision: () => undefined,
}));

vi.mock('@/lib/memorySettingsStore', () => ({
  getMakerMemoryEnabled: () => true,
}));

const logWarn = vi.hoisted(() => vi.fn());

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: logWarn,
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
import { toast } from '@/lib/toast';
import { collectUnsentWork } from '@/lib/unsentWork';
import { i18n } from '@/i18n';
import { createModelImageInputUnsupportedError } from '../../shared/inputError';
import type { AttachedFile } from '@/lib/fileTypes';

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
    logWarn.mockClear();
  });

  afterEach(() => {
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.purgeSession(SESSION_ID);
    vi.restoreAllMocks();
  });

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
        return { ...emptyProjection(SESSION_ID), queuePaused: stage === 'enqueue' } as never;
      });
      makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', { 'Original?': 'Finished' });
      await vi.waitFor(() => expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull());
      expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledOnce();
      expect(makerChatStore.getSnapshot(SESSION_ID).queuePaused).toBe(false);
    },
  );

  it('opens new async questions, preserves manual collapse, and snoozes only a matching nonblocking RPC', async () => {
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
      expect(makerChatStore.getSnapshot(others[0]).messages).toHaveLength(0);
    } finally {
      for (const id of others) makerChatStore.purgeSession(id);
    }
  });

  it.each([
    ['typed text', { customInput: 'Half an ans' }],
    ['a chosen option', { selectedLabels: ['A'] }],
    ['an answered page', { answers: { 'First?': 'yes' } }],
    ['a picture', { attachments: [{ id: 'shot' } as AttachedFile] }],
  ])('reports a half-filled question with %s until it is gone', async (_name, filled) => {
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    const empty = { requestId: 'async-1', currentIndex: 0, answers: {}, started: true, customInput: '' };
    makerChatStore.setAskUserDraft(SESSION_ID, empty);
    expect(await collectUnsentWork()).toEqual([]);
    makerChatStore.setAskUserDraft(SESSION_ID, { ...empty, ...filled });
    expect(await collectUnsentWork()).toEqual(['question']);
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'turn_completed' });
    expect(await collectUnsentWork()).toEqual(['question']);
    makerChatStore.purgeSession(SESSION_ID);
    expect(await collectUnsentWork()).toEqual([]);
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

  it.each(['close', 'stop', 'execution-pause', 'accepted-here', 'accepted-elsewhere', 'unknown'] as const)('handles protected reply boundaries: %s', async (action) => {
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, { requestId: 'async-1', currentIndex: 0, answers: {}, started: true });
    if (action === 'stop' || action === 'execution-pause') {
      makerChatStore.stopSession(SESSION_ID);
      await vi.waitFor(() => expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.resumeOnSubmit).toBe(true));
      vi.mocked(window.electronAPI.maker.input.enqueue).mockResolvedValueOnce({
        ...emptyProjection(SESSION_ID), queuePaused: true,
        queueInteractionLocks: action === 'execution-pause' ? ['execution-pause'] : [],
      } as never);
    } else {
      onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'turn_completed' });
    }
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValueOnce({ accepted: action === 'accepted-here' });
    if (action === 'accepted-elsewhere' || action === 'unknown') {
      vi.mocked(aroundClientId).mockResolvedValueOnce([{
        clientId: 'persist-async-1', role: 'ask_user', content: {
          requestId: 'async-1', status: action === 'unknown' ? 'pending' : 'answered',
          answers: { 'Original?': 'Other window answer' },
        },
      }] as never);
    }
    const onOutcome = vi.fn();
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', action === 'close' ? {} : { 'Original?': 'Finished' }, { onOutcome });
    if (action === 'unknown') {
      await vi.waitFor(() => expect(aroundClientId).toHaveBeenCalled());
      expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('async-1');
    } else {
      await vi.waitFor(() => expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull());
    }
    if (action !== 'close') {
      const expected = action === 'accepted-elsewhere' ? 'ended' : action === 'unknown' ? 'unconfirmed' : 'accepted';
      await vi.waitFor(() => expect(onOutcome.mock.calls).toEqual([[expected]]));
    }
    expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledTimes(action === 'stop' || action === 'execution-pause' ? 1 : 0);
    expect(window.electronAPI.maker.input.resume).toHaveBeenCalledTimes(action === 'stop' ? 1 : 0);
    if (action === 'stop') {
      expect(window.electronAPI.maker.input.resume).toHaveBeenCalledWith(SESSION_ID, { resumeExecution: false });
    }
  });

  it('logs only a safe diagnostic before reporting an unconfirmed supplement when formatting throws', async () => {
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, { requestId: 'async-1', currentIndex: 0, answers: {}, started: true });
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'turn_completed' });
    const onOutcome = vi.fn();
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', {
      get 'Original?'(): string { throw new SyntaxError('private answer'); },
    }, { onOutcome });

    await vi.waitFor(() => expect(onOutcome).toHaveBeenCalledExactlyOnceWith('unconfirmed'));
    expect(logWarn.mock.calls).toEqual([
      ['Async question supplement was not confirmed', { stage: 'prepare', code: 'SUPPLEMENT_REJECTED' }],
    ]);
    expect(logWarn).toHaveBeenCalledBefore(onOutcome);
    expect(window.electronAPI.maker.resolveInteraction).not.toHaveBeenCalled();
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('async-1');
  });

  it('keeps the same delivery ID when a supplemental receipt is lost and retried', async () => {
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, { requestId: 'async-1', currentIndex: 0, answers: {}, started: true });
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'turn_completed' });
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValue({ accepted: false });
    vi.mocked(window.electronAPI.maker.input.enqueue).mockRejectedValueOnce(new Error('lost receipt'));
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', { 'Original?': 'Finished' });
    await vi.waitFor(() => expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledOnce());
    expect(logWarn.mock.calls).toEqual([
      ['Async question supplement was not confirmed', { stage: 'submit', code: 'SUPPLEMENT_UNCONFIRMED' }],
    ]);
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('async-1');
    onEvent?.({ sessionId: SESSION_ID, event: { type: 'status', source: 'codex', data: { isRunning: true } } });
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', { 'Original?': 'Finished' });
    await vi.waitFor(() => expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledTimes(2));
    const calls = vi.mocked(window.electronAPI.maker.input.enqueue).mock.calls;
    expect(calls[0][1].text).not.toBe(calls[1][1].text);
    expect(calls[0][1].clientId).toBe(calls[1][1].clientId);
  });

  it.each(['steer', 'enqueue'] as const)('shows the image-unsupported notice when an async answer with an image is rejected during %s', async (stage) => {
    makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
    emitAskUserRequest('async-1', [{ question: 'Original?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-1', currentIndex: 0, answers: {}, started: true, customInput: 'Finished',
    });
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-1', reason: 'turn_completed' });
    if (stage === 'steer') {
      onEvent?.({ sessionId: SESSION_ID, event: { type: 'status', source: 'codex', data: { isRunning: true } } });
    }
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValue({ accepted: false });
    const reason = createModelImageInputUnsupportedError().message;
    const error = new Error(`Error invoking remote method 'maker:input:${stage}': Error: [PRECONDITION_FAILED] ${reason}`);
    if (stage === 'steer') vi.mocked(window.electronAPI.maker.input.steer).mockRejectedValueOnce(error);
    else vi.mocked(window.electronAPI.maker.input.enqueue).mockRejectedValueOnce(error);
    const attachment = {
      id: 'image', name: 'screen.png', path: 'screen.png', ext: '.png', size: 1, category: 'image', mimeType: 'image/png',
    } as AttachedFile;

    makerChatStore.answerUserQuestion(SESSION_ID, 'async-1', { 'Original?': 'Finished' }, { attachments: [attachment] });

    await vi.waitFor(() => expect(
      stage === 'steer' ? window.electronAPI.maker.input.steer : window.electronAPI.maker.input.enqueue,
    ).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(i18n.t('ipcError.MODEL_IMAGE_INPUT_UNSUPPORTED')));
    expect(toast.warning).not.toHaveBeenCalled();
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe('async-1');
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

    await vi.waitFor(() => {
      expect(makerChatStore.getSnapshot(SESSION_ID).messages.find(
        (m) => m.askUserRequestId === 'ask-replay',
      )?.askUserQuestions).toBe(questions);
    });
    const after = makerChatStore.getSnapshot(SESSION_ID);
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
    if (action === 'ask') expect(pending()).toBe(original);
    else expect(pending()).toEqual({ ...original, submitting: true });
    resolve({ accepted: false });
    await new Promise((done) => setTimeout(done, 0));
    expect(pending()).toEqual(action === 'ask' ? original : { ...original, submitting: false });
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

    const focusedLive = await makerChatStore.followUpExpiredAskUser(SESSION_ID, {
      requestId: 'async-keep',
      questions: [{ question: 'Keep alive?' }],
      answers: { 'Keep alive?': 'Yes' },
    });
    expect(focusedLive).toBe(true);
    expect(window.electronAPI.maker.input.enqueue).not.toHaveBeenCalled();

    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'async-keep',
      reason: 'resolved',
      decision: { kind: 'ask_user_question', answers: {} },
    });
    expect(pendingAskStatuses()).toEqual(['expired']);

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

    vi.mocked(window.electronAPI.maker.input.enqueue).mockResolvedValueOnce({
      ...emptyProjection(SESSION_ID), queuePaused: true, queueInteractionLocks: ['execution-pause'],
    } as never);
    const sent = await makerChatStore.followUpExpiredAskUser(SESSION_ID, {
      requestId: 'async-keep',
      questions: [{ question: 'Keep alive?' }],
      answers: { 'Keep alive?': 'Yes, please continue' },
    });
    expect(sent).toBe(true);
    expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledOnce();
    expect(window.electronAPI.maker.input.resume).not.toHaveBeenCalled();
    const queued = vi.mocked(window.electronAPI.maker.input.enqueue).mock.calls[0][1];
    expect(queued.clientId).toContain('question-reply:followup:async-keep:');
    expect(queued.text).toContain('<cindy_question_context>');
    expect(queued.text).toContain('Yes, please continue');
    expect(queued.chatMessage.content).toBe('> Keep alive?\n\nYes, please continue');
  });

  it.each([
    ['from the restored bar after the other device answered first', true, '[PRECONDITION_FAILED] RESTORED_QUESTION_ALREADY_ANSWERED', 'stale'],
    ['from the restored bar for any other refusal', true, '[PRECONDITION_FAILED] Account is changing', 'failed'],
    ['from the history even when the card was answered elsewhere', false, '[PRECONDITION_FAILED] RESTORED_QUESTION_ALREADY_ANSWERED', 'failed'],
  ] as const)('tells the user what happened to a follow-up sent %s', async (_case, restored, message, shown) => {
    vi.mocked(window.electronAPI.maker.input.enqueue).mockRejectedValueOnce(
      new Error(`Error invoking remote method 'maker:input:enqueue': Error: ${message}`));
    const sent = await makerChatStore.followUpExpiredAskUser(SESSION_ID, {
      requestId: 'async-restored', questions: [{ question: 'Keep it?' }], answers: { 'Keep it?': 'Yes' }, restored,
    });
    expect(sent).toBe(false);
    if (shown === 'stale') {
      expect(toast.info).toHaveBeenCalledExactlyOnceWith(i18n.t('chat.askUserQuestion.restoredStale'));
      expect(toast.warning).not.toHaveBeenCalled();
    } else {
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith(i18n.t('newChat.permissionPrompt.submissionFailed'));
      expect(toast.info).not.toHaveBeenCalled();
    }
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

    syncSpy.mockClear();
    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'req-gc-dismiss',
      reason: 'resolved',
      decision: { answers: { 'Screenshot?': 'Done' } },
    });
    expect(syncSpy).toHaveBeenCalled();
    expect(syncSpy.mock.calls.at(-1)?.[0]).not.toContain(blobUrlA);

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

  it('sends dismissed resolveInteraction when closing a still-pending async question with a started draft', async () => {
    emitAskUserRequest('async-started-close', [{ id: 'q1', question: 'Fix now?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-started-close',
      currentIndex: 0,
      answers: {},
      started: true,
      customInput: 'typing then cancelled',
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).protectedAskUser?.pending.requestId).toBe('async-started-close');

    vi.mocked(window.electronAPI.maker.resolveInteraction).mockClear();
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-started-close', {});

    await vi.waitFor(() => {
      expect(window.electronAPI.maker.resolveInteraction).toHaveBeenCalledWith(
        'async-started-close',
        { kind: 'ask_user_question', answers: {}, dismissed: true },
      );
    });
    await vi.waitFor(() => {
      expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull();
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).protectedAskUser).toBeUndefined();
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUserQueue).toEqual([]);
    expect(pendingAskStatuses()).toEqual(['expired']);
    expect(makerChatStore.getRunningSnapshot().get(SESSION_ID)?.hasPendingAskUser).toBeFalsy();
  });

  it('reconciles a started async dismiss: clears when host confirms absent and keeps card when host still holds it', async () => {
    emitAskUserRequest('async-raced-close', [{ id: 'q1', question: 'Already withdrawn?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-raced-close',
      currentIndex: 0,
      answers: {},
      started: true,
      customInput: 'draft',
    });
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValueOnce({ accepted: false });
    vi.mocked(window.electronAPI.maker.getPendingInteractions).mockResolvedValueOnce([]);
    vi.mocked(toast.warning).mockClear();

    makerChatStore.answerUserQuestion(SESSION_ID, 'async-raced-close', {});

    await vi.waitFor(() => {
      expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull();
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).protectedAskUser).toBeUndefined();
    expect(toast.warning).not.toHaveBeenCalled();

    const stillPendingReq = {
      kind: 'ask_user_question' as const,
      requestId: 'async-still-paused',
      delivery: 'async' as const,
      questions: [{ id: 'q2', question: 'Paused?' }],
    };
    emitAskUserRequest(stillPendingReq.requestId, stillPendingReq.questions, 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: stillPendingReq.requestId,
      currentIndex: 0,
      answers: {},
      started: true,
      customInput: 'draft',
    });
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValueOnce({ accepted: false });
    vi.mocked(window.electronAPI.maker.getPendingInteractions).mockResolvedValueOnce([
      { request: stillPendingReq, persistId: 'persist-async-still-paused' },
    ] as never);
    vi.mocked(toast.warning).mockClear();

    makerChatStore.answerUserQuestion(SESSION_ID, stillPendingReq.requestId, {});

    await vi.waitFor(() => {
      expect(toast.warning).toHaveBeenCalled();
    });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser?.requestId).toBe(stillPendingReq.requestId);
    expect(makerChatStore.getSnapshot(SESSION_ID).protectedAskUser?.pending.requestId).toBe(stillPendingReq.requestId);
  });

  it('preserves skippedKeys when answering a started async question and notifies light subscribers on queue changes', async () => {
    const lightNotifications = vi.fn();
    const unsub = makerChatStore.subscribeLight(SESSION_ID, lightNotifications);
    try {
      emitAskUserRequest('async-skip-1', [{ id: 'q1', question: 'Q1?' }, { id: 'q2', question: 'Q2?' }], 'async');
      lightNotifications.mockClear();
      emitAskUserRequest('async-skip-2', [{ id: 'q3', question: 'Q3?' }], 'async');
      expect(lightNotifications).toHaveBeenCalled();
      expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUserQueue).toHaveLength(2);

      makerChatStore.setAskUserDraft(SESSION_ID, {
        requestId: 'async-skip-1',
        currentIndex: 0,
        answers: { q1: 'A' },
        started: true,
      });
      vi.mocked(window.electronAPI.maker.resolveInteraction).mockClear();
      makerChatStore.answerUserQuestion(SESSION_ID, 'async-skip-1', { q1: 'A', q2: '' }, { skippedKeys: ['q2'] });

      await vi.waitFor(() => {
        expect(window.electronAPI.maker.resolveInteraction).toHaveBeenCalledWith(
          'async-skip-1',
          expect.objectContaining({
            kind: 'ask_user_question',
            answers: { q1: 'A', q2: '' },
            skippedKeys: ['q2'],
          }),
        );
      });
      await vi.waitFor(() => {
        expect(
          makerChatStore.getSnapshot(SESSION_ID).messages.find((m) => m.askUserRequestId === 'async-skip-1'),
        ).toMatchObject({
          askUserStatus: 'answered',
          askUserAnswers: { q1: 'A', q2: '' },
          askUserSkippedKeys: ['q2'],
        });
      });
    } finally {
      unsub();
    }
  });

  it('clears protected async questions during concurrent closeAll dismissals even when reconcile epochs interleave', async () => {
    emitAskUserRequest('async-closeall-1', [{ id: 'q1', question: 'Q1?' }], 'async');
    emitAskUserRequest('async-closeall-2', [{ id: 'q2', question: 'Q2?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-closeall-1',
      currentIndex: 0,
      answers: {},
      started: true,
      customInput: 'draft',
    });

    let resolveSecond!: (value: { accepted: boolean }) => void;
    let resolveFirstReconcile!: (value: unknown[]) => void;
    vi.mocked(window.electronAPI.maker.resolveInteraction)
      .mockResolvedValueOnce({ accepted: false })
      .mockImplementationOnce(() => new Promise<{ accepted: boolean }>((resolve) => {
        resolveSecond = resolve;
      }));
    vi.mocked(window.electronAPI.maker.getPendingInteractions)
      .mockImplementationOnce(() => new Promise<never[]>((resolve) => {
        resolveFirstReconcile = resolve as (value: unknown[]) => void;
      }))
      .mockResolvedValueOnce([]);
    vi.mocked(toast.warning).mockClear();

    makerChatStore.answerUserQuestion(SESSION_ID, 'async-closeall-1', {}, { dismissed: true });
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-closeall-2', {}, { dismissed: true });

    await vi.waitFor(() => {
      expect(resolveFirstReconcile).toBeTypeOf('function');
    });
    resolveSecond({ accepted: true });
    await vi.waitFor(() => {
      expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUserQueue?.map((q) => q.requestId)).toEqual(['async-closeall-1']);
    });
    resolveFirstReconcile([]);

    await vi.waitFor(() => {
      expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull();
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).protectedAskUser).toBeUndefined();
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUserQueue).toEqual([]);
    expect(toast.warning).not.toHaveBeenCalled();

    emitAskUserRequest('async-both-absent-1', [{ id: 'q3', question: 'Q3?' }], 'async');
    emitAskUserRequest('async-both-absent-2', [{ id: 'q4', question: 'Q4?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-both-absent-1',
      currentIndex: 0,
      answers: {},
      started: true,
      customInput: 'draft',
    });

    let resolveRecA!: (value: unknown[]) => void;
    let resolveRecB!: (value: unknown[]) => void;
    vi.mocked(window.electronAPI.maker.resolveInteraction)
      .mockResolvedValueOnce({ accepted: false })
      .mockResolvedValueOnce({ accepted: false });
    vi.mocked(window.electronAPI.maker.getPendingInteractions)
      .mockImplementationOnce(() => new Promise<never[]>((resolve) => {
        resolveRecA = resolve as (value: unknown[]) => void;
      }))
      .mockImplementationOnce(() => new Promise<never[]>((resolve) => {
        resolveRecB = resolve as (value: unknown[]) => void;
      }));
    vi.mocked(toast.warning).mockClear();

    makerChatStore.answerUserQuestion(SESSION_ID, 'async-both-absent-1', {}, { dismissed: true });
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-both-absent-2', {}, { dismissed: true });

    await vi.waitFor(() => {
      expect(resolveRecA).toBeTypeOf('function');
      expect(resolveRecB).toBeTypeOf('function');
    });
    resolveRecA([]);
    resolveRecB([]);

    await vi.waitFor(() => {
      expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull();
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).protectedAskUser).toBeUndefined();
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUserQueue).toEqual([]);
    expect(toast.warning).not.toHaveBeenCalled();

    emitAskUserRequest('async-invalid-reconcile', [{ id: 'q5', question: 'Q5?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-invalid-reconcile',
      currentIndex: 0,
      answers: {},
      started: true,
      customInput: 'draft',
    });
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValueOnce({ accepted: false });
    vi.mocked(window.electronAPI.maker.getPendingInteractions).mockResolvedValueOnce(null as never);
    vi.mocked(toast.warning).mockClear();

    makerChatStore.answerUserQuestion(SESSION_ID, 'async-invalid-reconcile', {}, { dismissed: true });

    await vi.waitFor(() => {
      expect(toast.warning).toHaveBeenCalled();
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).protectedAskUser?.pending.requestId).toBe('async-invalid-reconcile');
  });

  it('dedupes concurrent dismiss and submit operations on the same started async question', async () => {
    emitAskUserRequest('async-race-close-submit', [{ id: 'q1', question: 'Q1?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-race-close-submit',
      currentIndex: 0,
      answers: { q1: 'Yes' },
      started: true,
    });

    let resolveDismiss!: (value: { accepted: boolean }) => void;
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockClear();
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockImplementationOnce(
      () => new Promise<{ accepted: boolean }>((resolve) => {
        resolveDismiss = resolve;
      }),
    );

    makerChatStore.answerUserQuestion(SESSION_ID, 'async-race-close-submit', {}, { dismissed: true });
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-race-close-submit', { q1: 'Yes' });

    expect(window.electronAPI.maker.resolveInteraction).toHaveBeenCalledTimes(1);
    expect(window.electronAPI.maker.resolveInteraction).toHaveBeenCalledWith(
      'async-race-close-submit',
      { kind: 'ask_user_question', answers: {}, dismissed: true },
    );

    resolveDismiss({ accepted: true });
    await vi.waitFor(() => {
      expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull();
    });

    emitAskUserRequest('async-race-submit-close', [{ id: 'q2', question: 'Q2?' }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-race-submit-close',
      currentIndex: 0,
      answers: { q2: 'Proceed' },
      started: true,
    });

    let resolveSubmit!: (value: { accepted: boolean }) => void;
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockClear();
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockImplementationOnce(
      () => new Promise<{ accepted: boolean }>((resolve) => {
        resolveSubmit = resolve;
      }),
    );

    makerChatStore.answerUserQuestion(SESSION_ID, 'async-race-submit-close', { q2: 'Proceed' });
    makerChatStore.answerUserQuestion(SESSION_ID, 'async-race-submit-close', {}, { dismissed: true });

    expect(window.electronAPI.maker.resolveInteraction).toHaveBeenCalledTimes(1);
    expect(window.electronAPI.maker.resolveInteraction).toHaveBeenCalledWith(
      'async-race-submit-close',
      { kind: 'ask_user_question', answers: { q2: 'Proceed' } },
    );

    resolveSubmit({ accepted: true });
    await vi.waitFor(() => {
      expect(
        makerChatStore.getSnapshot(SESSION_ID).messages.find((m) => m.askUserRequestId === 'async-race-submit-close'),
      ).toMatchObject({ askUserStatus: 'answered', askUserAnswers: { q2: 'Proceed' } });
    });
    expect(makerChatStore.getLightSnapshot(SESSION_ID).pendingAskUser).toBeNull();
  });

  it('reports ended instead of accepted when a protected async question was already answered elsewhere', async () => {
    emitAskUserRequest('async-race-db', [{ question: '选择交付方式', options: [{ label: '方案甲' }, { label: '方案乙' }] }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-race-db',
      currentIndex: 0,
      answers: {},
      customInput: '甲条件',
      showCustomInput: true,
      started: true,
    });
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValueOnce({ accepted: false });
    vi.mocked(aroundClientId).mockResolvedValueOnce([{
      clientId: 'persist-async-race-db',
      role: 'ask_user',
      content: { requestId: 'async-race-db', status: 'answered', answers: { 选择交付方式: '方案乙' } },
    }] as never);
    const dbOutcome = vi.fn();

    makerChatStore.answerUserQuestion(
      SESSION_ID,
      'async-race-db',
      { 选择交付方式: JSON.stringify(['方案甲', '甲条件']) },
      { onOutcome: dbOutcome },
    );

    await vi.waitFor(() => expect(dbOutcome).toHaveBeenCalledTimes(1));
    expect(dbOutcome).toHaveBeenCalledWith('ended');
    expect(
      makerChatStore.getSnapshot(SESSION_ID).messages.find((m) => m.askUserRequestId === 'async-race-db'),
    ).toMatchObject({ askUserStatus: 'answered', askUserAnswers: { 选择交付方式: '方案乙' } });

    emitAskUserRequest('async-race-event', [{ question: '选择交付方式', options: [{ label: '方案甲' }, { label: '方案乙' }] }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-race-event',
      currentIndex: 0,
      answers: {},
      customInput: '甲条件',
      showCustomInput: true,
      started: true,
    });
    let resolveLosing!: (value: { accepted: boolean }) => void;
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockImplementationOnce(
      () => new Promise<{ accepted: boolean }>((resolve) => { resolveLosing = resolve; }),
    );
    const eventOutcome = vi.fn();

    makerChatStore.answerUserQuestion(
      SESSION_ID,
      'async-race-event',
      { 选择交付方式: JSON.stringify(['方案甲', '甲条件']) },
      { onOutcome: eventOutcome },
    );
    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'async-race-event',
      reason: 'resolved',
      resolved: { answers: { 选择交付方式: '方案乙' } },
    });
    resolveLosing({ accepted: false });

    await vi.waitFor(() => expect(eventOutcome).toHaveBeenCalledTimes(1));
    expect(eventOutcome).toHaveBeenCalledWith('ended');

    emitAskUserRequest('async-race-self-win', [{ question: '选择交付方式', options: [{ label: '方案甲' }, { label: '方案乙' }] }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-race-self-win',
      currentIndex: 0,
      answers: {},
      customInput: '甲条件',
      showCustomInput: true,
      started: true,
    });
    let resolveWinning!: (value: { accepted: boolean }) => void;
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockImplementationOnce(
      () => new Promise<{ accepted: boolean }>((resolve) => { resolveWinning = resolve; }),
    );
    const winOutcome = vi.fn();

    makerChatStore.answerUserQuestion(
      SESSION_ID,
      'async-race-self-win',
      { 选择交付方式: JSON.stringify(['方案甲', '甲条件']) },
      { onOutcome: winOutcome },
    );
    onInteractionDismissed?.({
      sessionId: SESSION_ID,
      requestId: 'async-race-self-win',
      reason: 'resolved',
      resolved: { answers: { 选择交付方式: JSON.stringify(['方案甲', '甲条件']) } },
    });
    resolveWinning({ accepted: true });

    await vi.waitFor(() => expect(winOutcome).toHaveBeenCalledTimes(1));
    expect(winOutcome).toHaveBeenCalledWith('accepted');

    emitAskUserRequest('async-race-supplement', [{ question: '选择交付方式', options: [{ label: '方案甲' }, { label: '方案乙' }] }], 'async');
    makerChatStore.setAskUserDraft(SESSION_ID, {
      requestId: 'async-race-supplement',
      currentIndex: 0,
      answers: {},
      customInput: '甲条件',
      showCustomInput: true,
      started: true,
    });
    onInteractionDismissed?.({ sessionId: SESSION_ID, requestId: 'async-race-supplement', reason: 'turn_completed' });
    vi.mocked(window.electronAPI.maker.resolveInteraction).mockResolvedValueOnce({ accepted: false });
    vi.mocked(aroundClientId).mockResolvedValueOnce([{
      clientId: 'persist-async-race-supplement',
      role: 'ask_user',
      content: { requestId: 'async-race-supplement', status: 'cancelled' },
    }] as never);
    vi.mocked(window.electronAPI.maker.input.enqueue).mockImplementationOnce(async () => {
      onInteractionDismissed?.({
        sessionId: SESSION_ID,
        requestId: 'async-race-supplement',
        reason: 'resolved',
        resolved: { answers: { 选择交付方式: '方案乙' } },
      });
      return emptyProjection(SESSION_ID) as never;
    });
    const supplementOutcome = vi.fn();

    makerChatStore.answerUserQuestion(
      SESSION_ID,
      'async-race-supplement',
      { 选择交付方式: JSON.stringify(['方案甲', '甲条件']) },
      { onOutcome: supplementOutcome },
    );

    await vi.waitFor(() => expect(supplementOutcome).toHaveBeenCalledTimes(1));
    expect(supplementOutcome).toHaveBeenCalledWith('accepted');
    expect(window.electronAPI.maker.input.enqueue).toHaveBeenCalledTimes(1);
  });

});
