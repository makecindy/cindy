import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseTerminalRateLimitRetryProgress } from '@/utils/rateLimitRetry';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'cc',
    remoteHostId: null,
    sdkSessionId: null,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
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

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { hasUnpausedQueuedInput, resolveComposerRuntimeStatus } from '@/features/cc-agent/lib/queuedInputStatus';
import { projectSidebarSessionActivity, resolveSessionRowRightStatus } from '@/features/cc-agent/sidebar/sidebarRightStatus';
import { EMPTY_SESSION_STATE, handleStreamEvent, makerChatStore } from '@/lib/makerChatStore';
import { findActiveReconnect } from '@/lib/autoResumePresentation';
import * as messageService from '@/lib/messageService';
import type { Message } from '@/lib/ccAgent.types';
import type { ChatMessage } from '@/lib/makerChatStore';
import { getSessionAttentionKind } from '@/lib/sessionAttentionStore';
import { drainPersistQueue, recordStartupError } from '../../main/messagePersistBroadcaster.desktop';
import * as messages from '../../main/localDb/ipc/messages';
import { startHostEventBridge } from '../../main/host-delegation';
import { CONTINUE_AFTER_ERROR_PROMPT } from '../../shared/interruptedTurn.js';
import { forceUpgradeCcMgr } from '@/state/ccMgrUpgradeStore';

const inputStop = vi.fn(async () => projection({ queuePaused: false }));
const inputGetProjection = vi.fn<() => Promise<unknown>>(async () =>
  Promise.reject(new Error('n/a in test')),
);
const markAttention = vi.fn(async () => {});
const logToMain = vi.fn();
const ccMgrForceUpgrade = vi.fn<() => Promise<{ daemonReady: boolean }>>();

let inputProjectionCb: ((projection: unknown) => void) | null = null;
let messageCreatedCb: ((payload: unknown) => void) | null = null;
let makerEventCb: ((payload: unknown) => void) | null = null;
let makerStatusCb: ((payload: unknown) => void) | null = null;

function makeElectronApiStub() {
  const fanOut = () => () => () => {};
  return {
    maker: {
      onEvent: (cb: (payload: unknown) => void) => {
        makerEventCb = cb;
        return () => {
          makerEventCb = null;
        };
      },
      onStatusChanged: (cb: (payload: unknown) => void) => {
        makerStatusCb = cb;
        return () => {
          makerStatusCb = null;
        };
      },
      onInputProjection: (cb: (projection: unknown) => void) => {
        inputProjectionCb = cb;
        return () => {
          inputProjectionCb = null;
        };
      },
      onInteractionRequest: fanOut(),
      onInteractionDismissed: fanOut(),
      input: {
        getProjection: inputGetProjection,
        stop: inputStop,
      },
    },
    localDb: { messages: { onCreated: (cb: (payload: unknown) => void) => {
      messageCreatedCb = cb;
      return () => { messageCreatedCb = null; };
    } } },
    deviceLink: { onRemotePush: fanOut() },
    remoteSsh: { ccMgrForceUpgrade },
    notificationMarkSessionAttention: markAttention,
    onUsageMessageTurnCost: fanOut(),
    logToMain,
  };
}

function serverMessage(over: Partial<Message>): Message {
  return {
    id: over.clientId ?? 'id',
    clientId: 'c1',
    sessionId: 'sess',
    role: 'assistant',
    content: 'hello',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-06-12T00:00:00.000Z',
    ...over,
  } as Message;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const SID = 'auto-resume-card-session';
const PENDING_CARD_ID = '__auto_resume_pending__';
const PENDING_INFO = {
  error: 'API Error: Connection closed mid-response.',
  attempt: 2,
  maxAttempts: 5,
  sessionTotal: 7,
};

function projection(over: Record<string, unknown> = {}) {
  return {
    sessionId: SID,
    pendingQueue: [],
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    continuationInFlightClientId: null,
    continuationTurnClientId: null,
    error: null,
    recovery: null,
    errorRetryText: null,
    credentialSwitchWait: null,
    ...over,
  };
}

function legacyProjection(over: Record<string, unknown> = {}) {
  const { continuationTurnClientId: _unsupported, ...legacy } = projection(over);
  return legacy;
}

describe('mapServerMessages auto-resume 分隔线', () => {
  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { electronAPI: makeElectronApiStub() };
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.purgeSession(SID);
    makerChatStore.__teardownGlobalListeners();
    delete (globalThis as { window?: unknown }).window;
    vi.clearAllMocks();
  });

  it('projects undispatched recovery for automatic input without enabling manual replacement', () => {
    const item = { clientId: 'original-client', text: 'queued', origin: { kind: 'session', senderSessionId: 'sender' } };
    inputProjectionCb!(projection({
      error: '[REHYDRATE_FAILED] Could not complete the project operation.',
      pendingQueue: [item], recovery: { kind: 'queue-head', clientId: item.clientId },
    }));
    expect(makerChatStore.getLightSnapshot(SID)).toMatchObject({ inputNotDispatched: true, queueHeadRetry: false });
    inputProjectionCb!(projection({
      pendingQueue: [item], recovery: { kind: 'queue-head', clientId: 'stale-client' },
    }));
    expect(makerChatStore.getLightSnapshot(SID).inputNotDispatched).toBe(false);
    inputProjectionCb!(projection({ pendingQueue: [item] }));
    expect(makerChatStore.getLightSnapshot(SID).inputNotDispatched).toBe(false);
  });

  it('带 [UI_ACTION_TRIGGER] 前缀的自动续跑指令仍投影出「已自动继续」卡', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({
        clientId: 'auto-continue',
        role: 'user',
        content: CONTINUE_AFTER_ERROR_PROMPT,
        agentMeta: {
          autoResume: true,
          delivery: 'turn',
          autoResumeInfo: PENDING_INFO,
        } as Message['agentMeta'],
      }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const row = makerChatStore
      .getSnapshot(SID)
      .messages.find((m) => m.clientId === 'auto-continue');
    expect(row?.systemCardType).toBe('auto-resume');
    expect(row?.systemCardData).toEqual(PENDING_INFO);
    expect(row?.content).toBe('');
    expect(row?.isSyntheticTrigger).toBe(true);
  });

  it('silent-stop 的「继续」(无前缀) 投影出同一张卡', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({
        clientId: 'silent-stop-continue',
        role: 'user',
        content: '继续',
        agentMeta: { autoResume: true, delivery: 'turn' } as Message['agentMeta'],
      }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const row = makerChatStore
      .getSnapshot(SID)
      .messages.find((m) => m.clientId === 'silent-stop-continue');
    expect(row?.systemCardType).toBe('auto-resume');
    expect(row?.content).toBe('');
  });

  it('keeps an answer shown on its question card out of the conversation', async () => {
    const modelCopy = '<send_user_message_question_reply>\n[{"questionItemId":"q1","question":"Install?","answer":"Yes"}]\n</send_user_message_question_reply>';
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({ clientId: 'question-reply:answered:q1:digest', role: 'user', content: '> Install?\n\nYes' }),
      serverMessage({ clientId: 'question-reply:q1:digest', role: 'user', content: modelCopy }),
      serverMessage({ clientId: 'import:imp-codex-session:2', role: 'user', content: modelCopy }),
      serverMessage({ clientId: 'import:imp-codex-session:3', role: 'user', content: '["raw", "JSON"]' }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const row = (clientId: string) => makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === clientId);
    expect(row('question-reply:answered:q1:digest')).toMatchObject({ content: '', isSyntheticTrigger: true });
    expect(row('question-reply:q1:digest')?.content).toBe('> Install?\n\nYes');
    expect(row('question-reply:q1:digest')?.isSyntheticTrigger).toBeUndefined();
    expect(row('import:imp-codex-session:2')?.content).toBe('> Install?\n\nYes');
    expect(row('import:imp-codex-session:3')?.content).toBe('["raw", "JSON"]');
  });

  it('displays native Codex answers when loading imported history', async () => {
    const reply = '<send_user_message_question_reply>\n[{"questionItemId":"synthetic-id","question":"继续吗？","answer":"继续"}]\n</send_user_message_question_reply>';
    const ordinary = `格式示例：\n${reply}`;
    const history = [
      serverMessage({ clientId: 'import:imp-codex-0123456789abcdef01234567:2', role: 'user', content: reply }),
      serverMessage({ clientId: 'codex-import:synthetic-thread:3', role: 'user', content: reply }),
      serverMessage({ clientId: 'import:imp-codex-0123456789abcdef01234567:4', role: 'user', content: ordinary }),
      serverMessage({ clientId: 'import:imp-claude-0123456789abcdef01234567:2', role: 'user', content: reply }),
      serverMessage({ clientId: 'ordinary-message', role: 'user', content: reply }),
    ];
    vi.mocked(messageService.list).mockResolvedValueOnce(JSON.parse(JSON.stringify(history)));
    makerChatStore.ensureInitialMessages(SID);
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(SID).historyLoaded).toBe(true));

    const rows = makerChatStore.getSnapshot(SID).messages;
    expect(history.map(({ clientId }) => rows.find((row) => row.clientId === clientId)?.content))
      .toEqual(['> 继续吗？\n\n继续', '> 继续吗？\n\n继续', ordinary, reply, reply]);
  });

  it('shows a standalone Feishu startup error in the open task and keeps one row after reload', async () => {
    const incoming = serverMessage({ sessionId: SID, clientId: 'mention', role: 'user', content: '@Cindy' });
    const history = [incoming];
    const list = vi.mocked(messageService.list).mockImplementation(async () => [...history]);
    const write = vi.spyOn(messages, 'createMessage').mockImplementation(async (sessionId, row, options) => {
      const message = serverMessage({
        sessionId, clientId: row.clientId, role: row.role, content: row.content,
        agentMeta: row.agentMeta ?? null, createdAt: new Date().toISOString(),
      });
      history.push(message);
      if (options?.shouldBroadcast?.() !== false) messageCreatedCb?.({ sessionId, message });
      return message;
    });
    const leave = makerChatStore.enterView(SID);
    const snapshot = () => makerChatStore.getSnapshot(SID);
    try {
      makerChatStore.ensureInitialMessages(SID);
      await vi.waitFor(() => expect(snapshot().historyLoaded).toBe(true));
      expect(snapshot().messages.map(row => row.clientId)).toEqual([incoming.clientId]);
      const notice = 'Missing credentials for this task.';
      recordStartupError(SID, notice, 'feishu-start:test');
      await drainPersistQueue();
      expect(write).toHaveBeenCalledTimes(1);
      const expected = [expect.objectContaining({ clientId: history[1]!.clientId, role: 'error', content: notice })];
      const errors = () => snapshot().messages.filter(row => row.role === 'error');
      expect(errors()).toEqual(expected);
      expect(list).toHaveBeenCalledTimes(1);
      makerChatStore.reloadMessages(SID);
      await vi.waitFor(() => expect(snapshot().historyLoaded).toBe(true));
      expect(errors()).toEqual(expected);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      leave();
      write.mockRestore();
      list.mockResolvedValue([]);
    }
  });

  it.each(['reopened', 'attached window', 'local window'] as const)('projects the context-full notice in %s history', async (entry) => {
    const original = serverMessage({ sessionId: SID, clientId: 'old', role: 'user', content: '继续',
      createdAt: '2026-06-12T00:00:00.000Z' });
    const saved = { ...original, agentMeta: { inputNotice: 'oversized-input-skipped' } as const };
    const next = serverMessage({ sessionId: SID, clientId: 'next', role: 'user', content: 'second',
      createdAt: '2026-06-12T00:00:01.000Z' });
    vi.mocked(messageService.list).mockResolvedValueOnce([
      entry === 'reopened' ? saved : original,
      next,
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();
    if (entry !== 'reopened') {
      expect(makerChatStore.getSnapshot(SID).messages.find(message => message.clientId === 'old')?.inputNotice).toBeUndefined();
      expect(messageCreatedCb).not.toBeNull();
      const attention = getSessionAttentionKind(SID);
      if (entry === 'local window') {
        for (const message of [saved, saved, original]) messageCreatedCb?.({ sessionId: SID, message });
      } else {
        const events = [saved, saved, original].map((message, index) => ({
          seq: index + 1, type: 'message_created', sessionId: SID, messageId: original.id, message,
        }));
        const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
          events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        ));
        const relayToWindow = vi.fn((payload: unknown) => messageCreatedCb?.(payload));
        const ordinaryEvents = vi.fn();
        const stop = startHostEventBridge({
          baseUrl: 'http://127.0.0.1:1', token: 'fixture', broadcast: ordinaryEvents,
          onMessageCreated: relayToWindow,
        });
        try {
          await vi.waitFor(() => expect(relayToWindow).toHaveBeenCalledTimes(3));
          expect(ordinaryEvents).not.toHaveBeenCalled();
        } finally {
          stop();
          fetch.mockRestore();
        }
      }
      expect(getSessionAttentionKind(SID)).toBe(attention);
      expect(markAttention).not.toHaveBeenCalled();
    }
    const users = makerChatStore.getSnapshot(SID).messages.filter(message => message.role === 'user');
    expect(users.map(({ clientId, createdAt }) => [clientId, createdAt]))
      .toEqual([[original.clientId, original.createdAt], [next.clientId, next.createdAt]]);
    expect(users.filter(message => message.inputNotice !== undefined)).toEqual([
      expect.objectContaining({ clientId: 'old', content: '继续', inputNotice: 'oversized-input-skipped' }),
    ]);
    expect(users.find(message => message.clientId === 'next')?.inputNotice).toBeUndefined();
  });

  it('keeps a quota-resumed first input visible with its activity metadata', async () => {
    const info = { reason: 'usage-limit-reset', attempt: 1, maxAttempts: 3, sessionTotal: 0 };
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({ clientId: 'original', role: 'user', content: 'original task',
        agentMeta: { autoResumeInfo: info } as Message['agentMeta'] }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();
    const row = makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'original');
    expect(row).toMatchObject({ content: 'original task', usageLimitAutoResumeInfo: info });
    expect(row?.isSyntheticTrigger).not.toBe(true);
    expect(row?.systemCardType).toBeUndefined();
  });

  it('人工发的合成指令(无 autoResume)不渲染分隔线,只静默占位', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({
        clientId: 'manual-continue',
        role: 'user',
        content: CONTINUE_AFTER_ERROR_PROMPT,
        agentMeta: { delivery: 'turn' } as Message['agentMeta'],
      }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const row = makerChatStore
      .getSnapshot(SID)
      .messages.find((m) => m.clientId === 'manual-continue');
    expect(row?.isSyntheticTrigger).toBe(true);
    expect(row?.systemCardType).toBeUndefined();
    expect(row?.content).toBe('');
    expect(row?.isContinuationTrigger).toBe(true);
  });
});

describe('applyInputProjection 自愈进行中提示', () => {
  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { electronAPI: makeElectronApiStub() };
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.purgeSession(SID);
    makerChatStore.__teardownGlobalListeners();
    delete (globalThis as { window?: unknown }).window;
    inputProjectionCb = null;
    makerEventCb = null;
    makerStatusCb = null;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('autoResumePending 时在流末尾插一条 ephemeral 提示卡,且不弹错误', () => {
    expect(inputProjectionCb).toBeTruthy();
    inputProjectionCb!(projection({ autoResumePending: PENDING_INFO }));

    const snapshot = makerChatStore.getSnapshot(SID);
    const card = snapshot.messages.find((m) => m.clientId === PENDING_CARD_ID);
    expect(card?.systemCardType).toBe('auto-resume-pending');
    expect(card?.content).toBe('');
    expect(card?.systemCardData).toEqual(PENDING_INFO);
    expect(snapshot.error).toBeNull();
  });

  it('keeps recovery running until a pre-dispatch failure settles as error', () => {
    expect(makerChatStore.hasSessionRecoveryPending(SID)).toBe(false);
    inputProjectionCb!(projection({ autoResumePending: PENDING_INFO }));
    expect(makerChatStore.hasSessionRecoveryPending(SID)).toBe(true);
    expect(makerChatStore.getRunningSnapshot().get(SID)?.isRunning).toBe(true);
    inputProjectionCb!(projection({ pendingQueue: [{ clientId: 'retry', autoResume: true }] }));
    expect(makerChatStore.hasSessionRecoveryPending(SID)).toBe(true);
    expect(makerChatStore.getSnapshot(SID).agentStatus.isRunning).toBe(false);
    expect(makerChatStore.getRunningSnapshot().get(SID)?.isRunning).toBe(true);
    inputProjectionCb!(projection({ error: 'Selected model is at capacity.' }));
    expect(makerChatStore.hasSessionRecoveryPending(SID)).toBe(false);
    expect(makerChatStore.hasSessionTerminalError(SID)).toBe(true);
    expect(makerChatStore.getRunningSnapshot().get(SID)).toMatchObject({
      isRunning: false, hasError: true,
    });
  });

  it.each([
    ['pi', 'LiteLLM Response API in-stream error', { retryAttempt: 2, maxRetries: 4 }, { attempt: 2, maxAttempts: 4 }],
    ['claude-code', 'Rate limited by the gateway', { errorStatus: 429, retryAttempt: 1, maxRetries: 3 }, { attempt: 1, maxAttempts: 3 }],
    ['codex', 'Temporary upstream error', {}, {}],
    ['acp', 'Provider is backing off', { retryAttempt: 4, maxRetries: 2 }, {}],
  ] as const)('shows a single retry then hands ownership to the host (%s)', (source, message, meta, counts) => {
    const emitRetry = () => makerEventCb!({ sessionId: SID, event: {
      type: 'error', source, data: { message, ...meta, isTerminal: false, willRetry: true },
    } });
    emitRetry();
    emitRetry();
    const native = makerChatStore.getSnapshot(SID);
    expect(native.recoverableError).toBeNull();
    expect(native.messages.filter(row => row.systemCardType === 'auto-resume-pending').map(row => row.systemCardData))
      .toEqual([{ recoveryAction: 'retry', ...counts }]);
    inputProjectionCb!(projection({ autoResumePending: { ...PENDING_INFO, error: message, recoveryAction: 'switch-source' } }));
    emitRetry();
    expect(makerChatStore.getSnapshot(SID).messages.filter(row => row.systemCardType === 'auto-resume-pending').map(row => row.systemCardData?.recoveryAction))
      .toEqual(['switch-source']);
    inputProjectionCb!(projection({ error: message, errorRetryText: 'original input' }));
    emitRetry();
    const failed = makerChatStore.getSnapshot(SID);
    expect(failed).toMatchObject({ error: message, recoverableError: null, errorRetryText: 'original input' });
    expect(failed.messages.some(row => row.systemCardType === 'auto-resume-pending')).toBe(false);
  });

  it('hands a capacity error from the engine to the route and back to the user on exhaustion', () => {
    const message = 'Selected model is at capacity. Please try a different model.';
    const emitError = (terminal: boolean) => makerEventCb!({
      sessionId: SID,
      event: {
        source: 'pi', type: 'error',
        data: { message, reason: 'upstream-overload', errorStatus: 529, isTerminal: terminal, willRetry: !terminal, retryAttempt: 1, maxRetries: 3 },
      },
    });
    emitError(false);
    expect(makerChatStore.getSnapshot(SID).recoverableError).toContain('(auto-retry 1/3)');
    inputProjectionCb!(projection({ autoResumePending: { ...PENDING_INFO, error: message } }));
    expect(makerChatStore.getSnapshot(SID).recoverableError).toBeNull();
    for (const action of ['retry-source', 'switch-source']) {
      inputProjectionCb!(projection({ autoResumePending: { ...PENDING_INFO, error: message, recoveryAction: action } }));
      emitError(false);
      emitError(true);
      const state = makerChatStore.getSnapshot(SID);
      expect(state).toMatchObject({ error: null, recoverableError: null });
      const progress = state.messages.filter(row => row.systemCardType === 'auto-resume-pending');
      expect(progress).toHaveLength(1);
      expect(progress[0]?.systemCardData?.recoveryAction).toBe(action);
    }
    inputProjectionCb!(projection({ error: message, errorRetryText: 'original input' }));
    emitError(false);
    const failed = makerChatStore.getSnapshot(SID);
    expect(failed).toMatchObject({ error: message, recoverableError: null, errorRetryText: 'original input' });
    expect(failed.messages.some(row => row.systemCardType === 'auto-resume-pending')).toBe(false);
  });

  it('供应商组换电脑期间任务仍算运行中，没换成时以错误结束(侧栏红点与失败通知照常)', () => {
    inputProjectionCb!(projection({
      autoResumePending: {
        error: "You've hit your session limit",
        attempt: 0,
        maxAttempts: 0,
        sessionTotal: 0,
        groupSwitchPending: { cause: 'usage-limit' },
      },
    }));
    expect(makerChatStore.getSnapshot(SID).error).toBeNull();
    expect(makerChatStore.getRunningSnapshot().get(SID)?.isRunning).toBe(true);
    inputProjectionCb!(projection({ error: "You've hit your session limit" }));
    expect(makerChatStore.getRunningSnapshot().get(SID)).toMatchObject({ isRunning: false, hasError: true });
  });

  it('does not classify a normal Continue as recovery when it finishes before projection cleanup', () => {
    makerEventCb!({ sessionId: SID, event: { type: 'status', data: { isRunning: true } } });
    inputProjectionCb!(projection({ continuationInFlightClientId: 'manual-continue' }));
    expect(makerChatStore.hasSessionRecoveryPending(SID)).toBe(false);
    expect(makerChatStore.getRunningSnapshot().get(SID)?.isRunning).toBe(true);
    makerEventCb!({ sessionId: SID, event: { type: 'done', data: {} } });
    expect(makerChatStore.getSnapshot(SID).continuationInFlightClientId).toBe('manual-continue');
    expect(makerChatStore.getRunningSnapshot().get(SID)).toMatchObject({
      isRunning: false, hasError: false,
    });
    inputProjectionCb!(projection());
    expect(makerChatStore.hasSessionRecoveryPending(SID)).toBe(false);
  });

  it('does not mark a paused or restored auto-resume queue as running', () => {
    const pendingQueue = [{ clientId: 'retry', autoResume: true }];
    inputProjectionCb!(projection({ pendingQueue, queuePaused: true }));
    expect(makerChatStore.hasSessionRecoveryPending(SID)).toBe(false);
    expect(makerChatStore.getRunningSnapshot().get(SID)?.isRunning ?? false).toBe(false);
    inputProjectionCb!(projection({ pendingQueue }));
    expect(makerChatStore.getRunningSnapshot().get(SID)?.isRunning).toBe(true);
    inputProjectionCb!(projection({ pendingQueue, queuePaused: true }));
    expect(makerChatStore.hasSessionRecoveryPending(SID)).toBe(false);
    expect(makerChatStore.getRunningSnapshot().get(SID)?.isRunning ?? false).toBe(false);
    inputProjectionCb!(projection({ queuePaused: true, autoResumePending: PENDING_INFO }));
    expect(makerChatStore.getRunningSnapshot().get(SID)?.isRunning).toBe(true);
  });

  it('keeps the sidebar and composer consistent with the projected queue', () => {
    const pendingQueue = [{ clientId: 'queued-1' }];
    const present = (attentionKind?: 'error' | 'done' | 'awaiting') => {
      const state = makerChatStore.getSnapshot(SID);
      const isRunning = state.agentStatus.isRunning;
      return {
        sidebar: resolveSessionRowRightStatus(projectSidebarSessionActivity({
          sessionId: SID,
          isRunning,
          attentionKind,
          hasAttentionNotification: Boolean(attentionKind),
          isUrgentFromContext: false,
        }), makerChatStore.hasQueuedInput(SID)),
        composer: resolveComposerRuntimeStatus({
          pendingPlanReview: Boolean(state.pendingPlanReview),
          isRunning,
          reconnecting: false,
          waitingRemoteStart: false,
          backgroundTasksActive: false,
          hasRunningWorkflow: false,
          hasQueuedInput: hasUnpausedQueuedInput({
            queuedCount: state.pendingQueue.length,
            queuePaused: state.queuePaused,
            queueInteractionLocks: state.queueInteractionLocks,
            queueHeadBlocked: makerChatStore.getLightSnapshot(SID).blockedQueueHeadClientId !== null,
          }),
        }),
      };
    };
    const idle = { sidebar: 'time', composer: { visible: false, queuedWaiting: false } };
    inputProjectionCb!(projection());
    expect(present()).toEqual(idle);

    inputProjectionCb!(projection({ pendingQueue }));
    expect(present()).toEqual({
      sidebar: 'queued', composer: { visible: true, queuedWaiting: true },
    });
    expect(present('error').sidebar).toBe('error');
    expect(present('done').sidebar).toBe('done');
    expect(present('awaiting').sidebar).toBe('awaiting');

    inputProjectionCb!(projection({
      pendingQueue,
      error: 'WORKDIR_MISSING: working directory is missing for session s1',
      recovery: { kind: 'queue-head', clientId: 'queued-1', workdirFailureId: 'f1' },
    }));
    expect(makerChatStore.getLightSnapshot(SID).blockedQueueHeadClientId).toBe('queued-1');
    expect(makerChatStore.hasQueuedInput(SID)).toBe(false);
    expect(present()).toEqual(idle);
    expect(present('error').sidebar).toBe('error');

    inputProjectionCb!(projection({ pendingQueue, queuePaused: true }));
    expect(present()).toEqual(idle);
    inputProjectionCb!(projection({ pendingQueue, queueInteractionLocks: ['execution-pause'] }));
    expect(present()).toEqual(idle);
    inputProjectionCb!(projection({ pendingQueue }));
    makerEventCb!({ sessionId: SID, event: { type: 'status', data: { isRunning: true } } });
    expect(present()).toEqual({
      sidebar: 'running', composer: { visible: true, queuedWaiting: false },
    });
  });

  it('进度更新时同一张卡的 systemCardData 必须跟着变(1/5 → 2/5)', () => {
    inputProjectionCb!(projection({ autoResumePending: { ...PENDING_INFO, attempt: 1 } }));
    const first = makerChatStore
      .getSnapshot(SID)
      .messages.find((m) => m.clientId === PENDING_CARD_ID);
    expect((first?.systemCardData as { attempt?: number } | undefined)?.attempt).toBe(1);

    inputProjectionCb!(projection({ autoResumePending: { ...PENDING_INFO, attempt: 2 } }));
    const rows = makerChatStore.getSnapshot(SID).messages;
    expect(rows.filter((m) => m.clientId === PENDING_CARD_ID)).toHaveLength(1);
    const second = rows.find((m) => m.clientId === PENDING_CARD_ID);
    expect(
      (second?.systemCardData as { attempt?: number } | undefined)?.attempt,
      '卡已存在时也要写回最新进度,否则永远停在第一次',
    ).toBe(2);
  });

  it('重复投递同一接管态不会插出第二张卡(固定 clientId 保证幂等)', () => {
    inputProjectionCb!(projection({ autoResumePending: PENDING_INFO }));
    inputProjectionCb!(projection({ autoResumePending: PENDING_INFO }));

    const cards = makerChatStore
      .getSnapshot(SID)
      .messages.filter((m) => m.clientId === PENDING_CARD_ID);
    expect(cards).toHaveLength(1);
  });

  it('重复投影同一条相对时间限额错误时复用首次解析结果', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-24T10:00:00.000Z'));
    const error = 'Usage limit reached. Try again in 1h.';

    inputProjectionCb!(projection({ error }));
    const first = makerChatStore.getSnapshot(SID).usageLimitRecovery;
    expect(first?.resetAtMs).toBe(Date.parse('2026-01-24T11:00:00.000Z'));

    vi.setSystemTime(new Date('2026-01-24T10:15:00.000Z'));
    inputProjectionCb!(projection({ error }));
    const second = makerChatStore.getSnapshot(SID).usageLimitRecovery;

    expect(second).toBe(first);
    expect(second?.resetAtMs).toBe(Date.parse('2026-01-24T11:00:00.000Z'));
  });

  it('接管结束后撤掉提示卡', () => {
    inputProjectionCb!(projection({ autoResumePending: PENDING_INFO }));
    expect(
      makerChatStore.getSnapshot(SID).messages.some((m) => m.clientId === PENDING_CARD_ID),
    ).toBe(true);

    inputProjectionCb!(projection());

    expect(
      makerChatStore.getSnapshot(SID).messages.some((m) => m.clientId === PENDING_CARD_ID),
    ).toBe(false);
  });

  it('Pi 的 Reconnecting 进度也走同一条原生重连活动行', () => {
    makerEventCb?.({
      sessionId: SID,
      event: {
        type: 'error',
        source: 'pi',
        data: { message: 'Reconnecting... 2/6', isTerminal: false, willRetry: true },
      },
    });
    expect(
      makerChatStore
        .getSnapshot(SID)
        .messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(true);
    expect(makerChatStore.hasSessionRecoveryPending(SID)).toBe(true);
  });

  it('无关 projection 不误删原生重连行,接管 projection 到达时才交棒', () => {
    makerEventCb?.({
      sessionId: SID,
      event: {
        type: 'error',
        source: 'codex',
        data: { message: 'Reconnecting... 1/5', isTerminal: false, willRetry: true },
      },
    });
    expect(
      makerChatStore
        .getSnapshot(SID)
        .messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(true);

    inputProjectionCb!(projection());
    expect(
      makerChatStore
        .getSnapshot(SID)
        .messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
      '普通队列 projection 不应打断仍在进行的原生重连',
    ).toBe(true);

    inputProjectionCb!(projection({ autoResumePending: PENDING_INFO }));
    const rows = makerChatStore.getSnapshot(SID).messages;
    expect(rows.some((m) => m.clientId === '__codex_reconnect_pending__')).toBe(false);
    expect(rows.some((m) => m.clientId === PENDING_CARD_ID)).toBe(true);
  });

  it('credentialSwitchWait projection 会收掉原生重连行', () => {
    makerEventCb?.({
      sessionId: SID,
      event: {
        type: 'error',
        source: 'codex',
        data: { message: 'Reconnecting... 1/5', isTerminal: false, willRetry: true },
      },
    });
    expect(
      makerChatStore
        .getSnapshot(SID)
        .messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(true);

    inputProjectionCb!(
      projection({ credentialSwitchWait: { clientId: 'queued-1', blockedBySessionIds: [SID] } }),
    );

    const snapshot = makerChatStore.getSnapshot(SID);
    expect(snapshot.credentialSwitchWait).toEqual({
      clientId: 'queued-1',
      blockedBySessionIds: [SID],
    });
    expect(
      snapshot.messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(false);
  });

  it('Stop 会同步撤掉原生重连活动行', () => {
    makerEventCb?.({
      sessionId: SID,
      event: {
        type: 'error',
        source: 'codex',
        data: { message: 'Reconnecting... 1/5', isTerminal: false, willRetry: true },
      },
    });
    expect(
      makerChatStore
        .getSnapshot(SID)
        .messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(true);

    makerChatStore.stopSession(SID);

    expect(
      makerChatStore
        .getSnapshot(SID)
        .messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(false);
  });

  it('status=closed 即使缺少 done 也会撤掉 Cindy 接管活动行', () => {
    inputProjectionCb!(projection({ autoResumePending: PENDING_INFO }));
    expect(
      makerChatStore.getSnapshot(SID).messages.some((m) => m.clientId === PENDING_CARD_ID),
    ).toBe(true);

    makerStatusCb?.({ sessionId: SID, status: 'closed' });

    expect(
      makerChatStore.getSnapshot(SID).messages.some((m) => m.clientId === PENDING_CARD_ID),
    ).toBe(false);
  });

  it('救不回来时错误回落成横幅,提示卡同时撤掉', () => {
    inputProjectionCb!(projection({ autoResumePending: PENDING_INFO }));
    inputProjectionCb!(
      projection({ error: 'API Error: Connection closed mid-response.', errorRetryText: null }),
    );

    const snapshot = makerChatStore.getSnapshot(SID);
    expect(snapshot.messages.some((m) => m.clientId === PENDING_CARD_ID)).toBe(false);
    expect(snapshot.error).toBe('API Error: Connection closed mid-response.');
  });
});

describe('Codex 原生重连进行态与终态接管交棒', () => {
  const composerReconnect = (state: typeof EMPTY_SESSION_STATE) => findActiveReconnect({
    messages: state.messages,
    sessionRunning: state.agentStatus.isRunning || state.isStreaming,
    continuationTurnClientId: state.continuationTurnClientId,
    projectionCapability: state.continuationInFlightProjectionCapability,
  });

  it.each([false, undefined])('omits the deadline when the Host reports compaction or no timeout status (%s)', (active) => {
    const state = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: SID, source: 'codex', type: 'error',
      data: { message: 'Reconnecting... 2/5', isTerminal: false, willRetry: true, codexReconnectTimeoutActive: active },
    });
    expect(composerReconnect(state)).toMatchObject({ attempt: 2, maxAttempts: 5 });
    expect(composerReconnect(state)?.codexReconnect).toBeUndefined();
  });

  it('keeps the ordinary Codex timeout off a capacity retry without native retry fields', () => {
    const state = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: SID, source: 'codex', type: 'error',
      data: { message: 'Reconnecting... 2/5', reason: 'upstream-overload', isTerminal: false, willRetry: true, codexReconnectTimeoutActive: true },
    });
    expect(composerReconnect(state)).toMatchObject({ attempt: 2, maxAttempts: 5 });
    expect(composerReconnect(state)?.codexReconnect).toBeUndefined();
  });

  it.each(['codex', 'pi'] as const)('%s reconnect overrides stale generation until substantive output or termination', (source) => {
    const generating = {
      ...EMPTY_SESSION_STATE,
      agentStatus: { ...EMPTY_SESSION_STATE.agentStatus, isRunning: true, status: 'Generating...',
        startedAt: 1, outputTokens: 465, generationDurationMs: 10000 },
    };
    const pending = handleStreamEvent(generating, {
      sessionId: SID, source, type: 'error',
      data: { message: 'Reconnecting... 1/5', isTerminal: false, willRetry: true, codexReconnectTimeoutActive: true },
    });
    expect(composerReconnect(pending)).toMatchObject({ attempt: 1, maxAttempts: 5 });
    expect(composerReconnect(pending)?.codexReconnect).toBe(source === 'codex' ? true : undefined);
    const whitespace = handleStreamEvent(pending, {
      sessionId: SID, source, type: 'text', data: { text: ' ', isFinal: false },
    });
    expect(composerReconnect(whitespace)).not.toBeNull();
    const statusOnly = handleStreamEvent(whitespace, {
      sessionId: SID, source, type: 'status', data: { status: 'Generating...' },
    });
    expect(composerReconnect(statusOnly)).not.toBeNull();
    for (const event of [
      { type: 'text' as const, data: { text: 'Recovered', isFinal: false } },
      { type: 'tool_use' as const, data: { toolName: 'shell', toolUseId: 't1', input: { command: 'pwd' } } },
      { type: 'done' as const, data: {} },
      { type: 'error' as const, data: { message: 'Retries exhausted', isTerminal: true } },
    ]) {
      expect(composerReconnect(handleStreamEvent(statusOnly, { ...event, source, sessionId: SID }))).toBeNull();
    }
  });

  const reconnectEvent = (message: string, isTerminal: boolean) => ({
    sessionId: SID,
    type: 'error' as const,
    source: 'codex' as const,
    data: {
      message,
      isTerminal,
      willRetry: !isTerminal,
      codexReconnectTimeoutActive: !isTerminal,
    },
  });
  it('drops only the deadline on HTTPS fallback without creating a fresh retry', () => {
    const event = reconnectEvent('Reconnecting... 3/5', false);
    const pending = handleStreamEvent(EMPTY_SESSION_STATE, event);
    const fallback = { ...event, data: { ...event.data, retryProgressOnly: true, codexReconnectTimeoutActive: false } };
    expect(composerReconnect(pending)?.codexReconnect).toBe(true);
    const updated = handleStreamEvent(pending, fallback);
    expect(composerReconnect(updated)).toMatchObject({ attempt: 3, maxAttempts: 5 });
    expect(composerReconnect(updated)?.codexReconnect).toBeUndefined();
    expect(updated.messages).toHaveLength(pending.messages.length);
    expect(composerReconnect(handleStreamEvent(EMPTY_SESSION_STATE, fallback))).toBeNull();
  });

  const stateWithCindyPending = (error = PENDING_INFO.error) => {
    const pendingCard = {
      ...serverMessage({
        clientId: PENDING_CARD_ID,
        content: '',
      }),
      systemCardType: 'auto-resume-pending' as const,
      systemCardData: { ...PENDING_INFO, error },
    } as ChatMessage;
    return {
      ...EMPTY_SESSION_STATE,
      messages: [pendingCard],
    };
  };

  it('keeps an explicitly stopped turn idle after a late engine retry', () => {
    const stopped = { ...EMPTY_SESSION_STATE, turnStoppedByUser: true };
    const next = handleStreamEvent(stopped, reconnectEvent('Temporary upstream failure', false));
    expect(next.agentStatus.isRunning).toBe(false);
    expect(next.messages).toHaveLength(0);
  });

  it('leaves root retry state intact when a background retry arrives', () => {
    const event = reconnectEvent('Temporary upstream failure', false);
    const background = { ...event, turnScope: 'background' as const };
    const pending = handleStreamEvent(EMPTY_SESSION_STATE, event);
    const failed = { ...EMPTY_SESSION_STATE, error: 'Root failure' };
    for (const state of [EMPTY_SESSION_STATE, failed, pending]) {
      expect(handleStreamEvent(state, background)).toBe(state);
    }
  });

  it.each([
    ['Too many requests', 1, 3],
    ['Too many requests (rate-limit-retry 2/3)', undefined, undefined],
  ])('keeps the dedicated rate-limit banner for %s', (message, retryAttempt, maxRetries) => {
    const event = reconnectEvent(message, false);
    const next = handleStreamEvent(EMPTY_SESSION_STATE, {
      ...event,
      data: { ...event.data, reason: 'terminal-rate-limit-retry', errorStatus: 429, retryAttempt, maxRetries },
    });
    expect(parseTerminalRateLimitRetryProgress(next.recoverableError ?? '', next.errorReason))
      .toEqual({ attempt: retryAttempt ?? 2, maxAttempts: 3 });
    expect(next.messages.some(row => row.systemCardType === 'auto-resume-pending')).toBe(false);
  });

  it('Reconnecting N/M 原地更新到灰色活动行,正常事件到达后撤掉', () => {
    const first = handleStreamEvent(
      EMPTY_SESSION_STATE,
      reconnectEvent('Reconnecting... 1/5', false),
    );
    const firstCard = first.messages.find((m) => m.clientId === '__codex_reconnect_pending__');
    expect(firstCard?.systemCardType).toBe('auto-resume-pending');
    expect(firstCard?.systemCardData).toEqual({ attempt: 1, maxAttempts: 5, codexReconnect: true });
    expect(first.recoverableError).toBeNull();

    const second = handleStreamEvent(first, reconnectEvent('Reconnecting... 2/5', false));
    const cards = second.messages.filter((m) => m.clientId === '__codex_reconnect_pending__');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.systemCardData).toMatchObject({ attempt: 2, maxAttempts: 5 });
    expect(cards[0]?.createdAt).toBe(firstCard?.createdAt);

    const recovered = handleStreamEvent(second, {
      sessionId: SID,
      type: 'text',
      data: { text: '继续工作', isFinal: false },
    });
    expect(recovered.messages.some((m) => m.clientId === '__codex_reconnect_pending__')).toBe(
      false,
    );
  });

  it('重连期间无关任务更新和工具结果不会提前清除原生活动行', () => {
    const reconnecting = handleStreamEvent(
      EMPTY_SESSION_STATE,
      reconnectEvent('Reconnecting... 1/5', false),
    );
    const withTaskUpdate = handleStreamEvent(reconnecting, {
      sessionId: SID,
      type: 'agent_task_update',
      source: 'codex',
      data: { provider: 'codex', taskId: 'task-1', status: 'running' },
    });
    const withToolResult = handleStreamEvent(withTaskUpdate, {
      sessionId: SID,
      type: 'tool_result',
      source: 'codex',
      data: { toolUseIds: ['tool-1'] },
    });

    expect(withToolResult.messages.some((m) => m.clientId === '__codex_reconnect_pending__')).toBe(
      true,
    );
  });

  it('协作子代理的 collab tool_use 不会提前清除原生活动行', () => {
    const reconnecting = handleStreamEvent(
      EMPTY_SESSION_STATE,
      reconnectEvent('Reconnecting... 1/5', false),
    );
    const withCollabTool = handleStreamEvent(reconnecting, {
      sessionId: SID,
      type: 'tool_use',
      source: 'codex',
      data: { toolUseId: 'tool-1', toolName: 'collab:spawn', input: { task: '审查' } },
    });

    expect(
      withCollabTool.messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(true);
  });

  it('普通根 turn tool_use 仍会清除原生活动行', () => {
    const reconnecting = handleStreamEvent(
      EMPTY_SESSION_STATE,
      reconnectEvent('Reconnecting... 1/5', false),
    );
    const withRootTool = handleStreamEvent(reconnecting, {
      sessionId: SID,
      type: 'tool_use',
      source: 'codex',
      data: { toolUseId: 'tool-1', toolName: 'shell', input: { command: 'pwd' } },
    });

    expect(
      withRootTool.messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(false);
  });

  it.each(['codex', 'pi'] as const)(
    '%s 可见 thinking 会撤掉旧重连提示,后续重连仍可正常显示',
    (source) => {
      const reconnecting = handleStreamEvent(
        EMPTY_SESSION_STATE,
        reconnectEvent('Reconnecting... 1/5', false),
      );
      const thinkingStarted = handleStreamEvent(reconnecting, {
        sessionId: SID,
        type: 'thinking',
        source,
        data: { stage: 'start', blockId: 'thinking-1', startedAt: 1 },
      });
      const withThinking = handleStreamEvent(thinkingStarted, {
        sessionId: SID,
        type: 'thinking',
        source,
        data: { stage: 'delta', blockId: 'thinking-1', text: '正在分析下一步' },
      });

      expect(withThinking.messages.some((m) => m.clientId === '__codex_reconnect_pending__')).toBe(
        false,
      );
      expect(
        withThinking.messages.some((m) => m.role === 'thinking' && m.content === '正在分析下一步'),
      ).toBe(true);

      const retrying = handleStreamEvent(
        withThinking,
        reconnectEvent('Reconnecting... 2/5', false),
      );
      expect(
        retrying.messages.find((m) => m.clientId === '__codex_reconnect_pending__')?.systemCardData,
      ).toMatchObject({ attempt: 2, maxAttempts: 5 });

      const repeatedFinal = handleStreamEvent(retrying, {
        sessionId: SID,
        type: 'thinking',
        source,
        data: { stage: 'final', blockId: 'thinking-1', text: '正在分析下一步', durationMs: 10 },
      });
      expect(composerReconnect(repeatedFinal)).toMatchObject({ attempt: 2, maxAttempts: 5 });

      const freshFinal = handleStreamEvent(repeatedFinal, {
        sessionId: SID,
        type: 'thinking',
        source,
        data: {
          stage: 'final',
          blockId: 'thinking-1',
          text: '正在分析下一步，已找到原因',
          durationMs: 20,
        },
      });
      expect(composerReconnect(freshFinal)).toBeNull();

      const finalOnly = handleStreamEvent(retrying, {
        sessionId: SID,
        type: 'thinking',
        source,
        data: { stage: 'final', blockId: 'thinking-2', text: '仅收到最终思考内容', durationMs: 30 },
      });
      expect(composerReconnect(finalOnly)).toBeNull();
      expect(finalOnly.messages.find((m) => m.clientId === 'thinking-2')?.content).toBe(
        '仅收到最终思考内容',
      );
    },
  );

  it('后台或空白 thinking 不会撤掉原生活动行', () => {
    const reconnecting = handleStreamEvent(
      EMPTY_SESSION_STATE,
      reconnectEvent('Reconnecting... 1/5', false),
    );
    const thinkingStarted = handleStreamEvent(reconnecting, {
      sessionId: SID,
      type: 'thinking',
      source: 'codex',
      data: { stage: 'start', blockId: 'thinking-bg', startedAt: 1 },
    });
    expect(composerReconnect(thinkingStarted)).not.toBeNull();
    const backgroundThinking = handleStreamEvent(thinkingStarted, {
      sessionId: SID,
      type: 'thinking',
      source: 'codex',
      turnScope: 'background',
      data: { stage: 'delta', blockId: 'thinking-bg', text: '后台协作' },
    });
    expect(
      backgroundThinking.messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(true);

    const whitespaceThinking = handleStreamEvent(backgroundThinking, {
      sessionId: SID,
      type: 'thinking',
      source: 'codex',
      data: { stage: 'delta', blockId: 'thinking-bg', text: ' ​\n ' },
    });
    expect(
      whitespaceThinking.messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(true);
  });

  it('带 turnContinuationId 的 done 不会清除原生活动行', () => {
    const reconnecting = handleStreamEvent(
      EMPTY_SESSION_STATE,
      reconnectEvent('Reconnecting... 1/5', false),
    );
    const withContinuationDone = handleStreamEvent(reconnecting, {
      sessionId: SID,
      type: 'done',
      data: { reason: 'foreground-done' },
      turnContinuationId: 1,
    });

    expect(
      withContinuationDone.messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(true);
    expect(withContinuationDone.isStreaming).toBe(true);
    expect(withContinuationDone.agentStatus.isRunning).toBe(true);
  });

  it.each([
    ['认证', 'Reconnecting... 1/5 (401 Missing bearer)', { errorStatus: 401 }, /missing bearer/i],
    [
      '额度',
      'Reconnecting... 1/5 (rate limit)',
      { usageLimit: true, errorStatus: 429 },
      /rate limit/i,
    ],
  ])('无关任务更新不会吞掉%s类可操作错误', (_label, message, extra, expected) => {
    const event = reconnectEvent(message, false);
    const actionable = handleStreamEvent(EMPTY_SESSION_STATE, {
      ...event,
      data: { ...event.data, ...extra },
    });
    const afterTaskUpdate = handleStreamEvent(actionable, {
      sessionId: SID,
      type: 'agent_task_update',
      source: 'codex',
      data: { provider: 'codex', taskId: 'task-1', status: 'running' },
    });

    expect(afterTaskUpdate.recoverableError).toMatch(expected);
  });

  it('已有 Cindy 接管活动行时,迟到的非终态重连继续保持接管态', () => {
    const next = handleStreamEvent(
      stateWithCindyPending(),
      reconnectEvent('Reconnecting... 4/5', false),
    );
    expect(next.error).toBeNull();
    expect(next.recoverableError).toBeNull();
    expect(next.messages.some((m) => m.clientId === PENDING_CARD_ID)).toBe(true);
    expect(next.messages.some((m) => m.clientId === '__codex_reconnect_pending__')).toBe(false);
    expect(next.isStreaming).toBe(false);
    expect(next.agentStatus.isRunning).toBe(false);
  });

  it('认证和额度类非终态重连保留可操作错误,不伪装成灰色活动行', () => {
    const authEvent = reconnectEvent('Reconnecting... 1/5 (401 Missing bearer)', false);
    const authNext = handleStreamEvent(EMPTY_SESSION_STATE, {
      ...authEvent,
      data: { ...authEvent.data, errorStatus: 401 },
    });
    expect(authNext.messages.some((m) => m.clientId === '__codex_reconnect_pending__')).toBe(false);
    expect(authNext.recoverableError).toContain('Missing bearer');

    const usageEvent = reconnectEvent('Reconnecting... 1/5 (rate limit)', false);
    const usageNext = handleStreamEvent(EMPTY_SESSION_STATE, {
      ...usageEvent,
      data: { ...usageEvent.data, usageLimit: true, errorStatus: 429 },
    });
    expect(usageNext.messages.some((m) => m.clientId === '__codex_reconnect_pending__')).toBe(
      false,
    );
    expect(usageNext.recoverableError).toContain('rate limit');

    const stringStatusNext = handleStreamEvent(EMPTY_SESSION_STATE, {
      ...reconnectEvent('Reconnecting... 1/5', false),
      data: {
        ...reconnectEvent('Reconnecting... 1/5', false).data,
        status: '401',
      },
    });
    expect(
      stringStatusNext.messages.some((m) => m.clientId === '__codex_reconnect_pending__'),
    ).toBe(false);
    expect(stringStatusNext.recoverableError).toContain('Reconnecting');
  });

  it('已有 Cindy 接管活动行时,随后到达的终态 maker:event 不再点亮红 banner', () => {
    const message =
      'Codex backend unreachable — the daemon retried 4 times over 133s without success (last error: "Reconnecting... 3/5").';
    const next = handleStreamEvent(stateWithCindyPending(message), reconnectEvent(message, true));
    expect(next.error).toBeNull();
    expect(next.recoverableError).toBeNull();
    expect(next.messages.some((m) => m.clientId === PENDING_CARD_ID)).toBe(true);
  });

  it.each([
    [
      'codex reconnect stall',
      'Codex app-server has been reconnecting for 120s without making progress.',
      'codex_reconnect_stalled',
    ],
    ['network timeout', 'Request timed out', undefined],
    ['service unavailable', '503 Service Unavailable', undefined],
    ['upstream overload', 'Selected model is at capacity', 'upstream-overload'],
  ])('已有 Cindy 接管活动行时,%s 的终态广播保持灰色接管态', (_label, message, reason) => {
    const event = reconnectEvent(message, true);
    const next = handleStreamEvent(stateWithCindyPending(message), {
      ...event,
      data: { ...event.data, ...(reason ? { reason } : {}) },
    });
    expect(next.error).toBeNull();
    expect(next.messages.some((m) => m.clientId === PENDING_CARD_ID)).toBe(true);
  });

  it('残留接管卡不会吞掉正文不匹配的新网络终态错误', () => {
    const next = handleStreamEvent(
      stateWithCindyPending('Request timed out'),
      reconnectEvent('503 Service Unavailable', true),
    );
    expect(next.error).toContain('503 Service Unavailable');
    expect(next.messages.some((m) => m.clientId === PENDING_CARD_ID)).toBe(false);
  });

  it('残留接管卡不能吞掉新的认证终态错误', () => {
    const next = handleStreamEvent(stateWithCindyPending(), {
      ...reconnectEvent('Codex authentication failed: Missing bearer token.', true),
      data: {
        ...reconnectEvent('Codex authentication failed: Missing bearer token.', true).data,
        errorStatus: 401,
      },
    });
    expect(next.error).toMatch(/missing bearer/i);
    expect(next.messages.some((m) => m.clientId === PENDING_CARD_ID)).toBe(false);
  });

  it('终态错误之后的迟到非终态重连不会重新创建活动行或点亮 running', () => {
    const terminal = handleStreamEvent(
      EMPTY_SESSION_STATE,
      reconnectEvent('Codex backend unreachable — retry budget exhausted.', true),
    );
    const late = handleStreamEvent(terminal, reconnectEvent('Reconnecting... 5/5', false));
    expect(late.error).toContain('Codex backend unreachable');
    expect(late.messages.some((m) => m.clientId === '__codex_reconnect_pending__')).toBe(false);
    expect(late.isStreaming).toBe(false);
    expect(late.agentStatus.isRunning).toBe(false);
  });

  it('没有 Cindy 接管活动行时,同一终态仍回落红 banner', () => {
    const next = handleStreamEvent(
      EMPTY_SESSION_STATE,
      reconnectEvent('Codex backend unreachable — retry budget exhausted.', true),
    );
    expect(next.error).toContain('Codex backend unreachable');
  });
});

describe('续跑边界投影能力与 vendor turn owner', () => {
  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { electronAPI: makeElectronApiStub() };
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.purgeSession(SID);
  });

  it('尚未收到投影时 capability=unknown，owner 为 null', () => {
    const snap = makerChatStore.getSnapshot(SID);
    expect(snap.continuationInFlightProjectionCapability).toBe('unknown');
    expect(snap.continuationTurnClientId).toBeNull();
  });

  it('新版显式 null 与非空 owner 都标记 supported，并原样镜像', () => {
    inputProjectionCb!(projection());
    let snap = makerChatStore.getSnapshot(SID);
    expect(snap.continuationInFlightProjectionCapability).toBe('supported');
    expect(snap.continuationTurnClientId).toBeNull();

    inputProjectionCb!(projection({ continuationTurnClientId: 'resume-1' }));
    snap = makerChatStore.getSnapshot(SID);
    expect(snap.continuationInFlightProjectionCapability).toBe('supported');
    expect(snap.continuationTurnClientId).toBe('resume-1');
  });

  it('owner 变回 null 时同步清除，不保留跨 turn 记忆', () => {
    inputProjectionCb!(projection({ continuationTurnClientId: 'resume-1' }));
    inputProjectionCb!(projection({ continuationTurnClientId: null }));
    const snap = makerChatStore.getSnapshot(SID);
    expect(snap.continuationTurnClientId).toBeNull();
  });

  it('字段完全缺省(旧被控端)→ capability=legacy', () => {
    inputProjectionCb!(legacyProjection());
    const snap = makerChatStore.getSnapshot(SID);
    expect(snap.continuationInFlightProjectionCapability).toBe('legacy');
    expect(snap.continuationTurnClientId).toBeNull();
  });

  it('同一会话的被控端升级后，显式字段会从 legacy 前进到 supported', () => {
    inputProjectionCb!(legacyProjection());
    inputProjectionCb!(projection({ continuationTurnClientId: null }));
    expect(makerChatStore.getSnapshot(SID).continuationInFlightProjectionCapability).toBe(
      'supported',
    );
  });

  it('done 终态清 owner后，迟到旧 projection 不能重新点亮转圈', async () => {
    const staleQuery = deferred<unknown>();
    inputGetProjection.mockImplementationOnce(() => staleQuery.promise);

    inputProjectionCb!(projection({ continuationTurnClientId: 'resume-1' }));
    makerChatStore.ensureInitialMessages(SID);
    makerChatStore.__applyStreamEventForTest(SID, {
      sessionId: SID,
      type: 'done',
      data: {},
    } as CCAgentStreamEvent);
    expect(makerChatStore.getSnapshot(SID).continuationTurnClientId).toBeNull();

    staleQuery.resolve(projection({ continuationTurnClientId: 'resume-stale' }));
    await flush();
    expect(makerChatStore.getSnapshot(SID).continuationTurnClientId).toBeNull();
  });

  it('Stop 立即清除续跑 owner，迟到旧 projection 不能重新点亮转圈', async () => {
    const staleQuery = deferred<unknown>();
    inputGetProjection.mockImplementationOnce(() => staleQuery.promise);

    inputProjectionCb!(projection({ continuationTurnClientId: 'resume-1' }));
    makerChatStore.ensureInitialMessages(SID);
    expect(makerChatStore.getSnapshot(SID).continuationTurnClientId).toBe('resume-1');

    inputStop.mockResolvedValueOnce(projection({ queueExpanded: true }));
    makerChatStore.stopSession(SID);
    expect(makerChatStore.getSnapshot(SID).continuationTurnClientId).toBeNull();

    staleQuery.resolve(projection({ continuationTurnClientId: 'resume-stale' }));
    await flush();
    const snapshot = makerChatStore.getSnapshot(SID);
    expect(snapshot.continuationTurnClientId).toBeNull();
    expect(snapshot.queueExpanded).toBe(true);
  });
});

describe('同一次中断事件的多次重连折叠成一行', () => {
  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { electronAPI: makeElectronApiStub() };
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.purgeSession(SID);
    makerChatStore.__teardownGlobalListeners();
    delete (globalThis as { window?: unknown }).window;
    inputProjectionCb = null;
    vi.clearAllMocks();
  });

  const resumeRow = (
    clientId: string,
    attempt: number,
    outcome?: 'succeeded' | 'failed',
    at = '2026-06-12T00:00:0',
  ) =>
    serverMessage({
      clientId,
      role: 'user',
      content: CONTINUE_AFTER_ERROR_PROMPT,
      createdAt: `${at}${attempt}.000Z`,
      agentMeta: {
        autoResume: true,
        delivery: 'turn',
        autoResumeInfo: { error: 'boom', attempt, maxAttempts: 5, sessionTotal: attempt },
        ...(outcome ? { autoResumeOutcome: outcome } : {}),
      } as Message['agentMeta'],
    });

  it('keeps separate resume groups with substantive boundaries and trailing normal rows', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      resumeRow('r1', 1), resumeRow('r2', 2),
      serverMessage({ clientId: 'boundary', role: 'assistant', content: 'visible', createdAt: '2026-06-12T00:00:05.000Z' }),
      resumeRow('r3', 1, undefined, '2026-06-12T00:00:1'),
      resumeRow('r4', 2, undefined, '2026-06-12T00:00:1'),
      serverMessage({ clientId: 'tail', role: 'assistant', content: 'done', createdAt: '2026-06-12T00:00:20.000Z' }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();
    expect(makerChatStore.getSnapshot(SID).messages.filter((m) => m.systemCardType === 'auto-resume')
      .map((m) => m.clientId)).toEqual(['r2', 'r4']);
    const messages = makerChatStore.getSnapshot(SID).messages;
    inputProjectionCb!(projection());
    expect(makerChatStore.getSnapshot(SID).messages).toBe(messages);
  });

  it('连续三次重连只渲染最后一条(带最新计数),前两条退回隐藏占位', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      resumeRow('r1', 1, 'failed'),
      resumeRow('r2', 2, 'failed'),
      resumeRow('r3', 3),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const rows = makerChatStore.getSnapshot(SID).messages;
    const cards = rows.filter((m) => m.systemCardType === 'auto-resume');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.clientId).toBe('r3');
    expect((cards[0]?.systemCardData as { attempt?: number } | undefined)?.attempt).toBe(3);
    for (const clientId of ['r1', 'r2']) {
      const row = rows.find((m) => m.clientId === clientId);
      expect(row?.systemCardType).toBeUndefined();
      expect(row?.isSyntheticTrigger).toBe(true);
    }
  });

  it('中间有模型产出时不折叠(那是两次独立的中断)', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      resumeRow('r1', 1, 'succeeded'),
      serverMessage({
        clientId: 'a1',
        role: 'assistant',
        content: '接着干活',
        createdAt: '2026-06-12T00:00:05.000Z',
      }),
      resumeRow('r2', 1, undefined, '2026-06-12T00:00:1'),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const cards = makerChatStore
      .getSnapshot(SID)
      .messages.filter((m) => m.systemCardType === 'auto-resume');
    expect(cards.map((m) => m.clientId)).toEqual(['r1', 'r2']);
  });

  it('中间只有 thinking 时仍折叠(main 也把它算在同一段里)', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      resumeRow('r1', 1, 'failed'),
      serverMessage({
        clientId: 't1',
        role: 'thinking',
        content: '在想怎么接着做',
        createdAt: '2026-06-12T00:00:05.000Z',
      }),
      serverMessage({
        clientId: 'ws1',
        role: 'assistant',
        content: '   \n \u200B\uFEFF ',
        createdAt: '2026-06-12T00:00:06.000Z',
      }),
      resumeRow('r2', 2, undefined, '2026-06-12T00:00:1'),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const cards = makerChatStore
      .getSnapshot(SID)
      .messages.filter((m) => m.systemCardType === 'auto-resume');
    expect(
      cards.map((m) => m.clientId),
      '同一次中断只该留最新那一行',
    ).toEqual(['r2']);
  });

  it('进行中的 ephemeral 行会盖掉它前面那条已落库的重连行', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([resumeRow('r1', 1, 'failed')]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    inputProjectionCb!(projection({ autoResumePending: PENDING_INFO }));

    const rows = makerChatStore.getSnapshot(SID).messages;
    const cards = rows.filter(
      (m) => m.systemCardType === 'auto-resume' || m.systemCardType === 'auto-resume-pending',
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]?.clientId).toBe(PENDING_CARD_ID);
    expect(rows.find((m) => m.clientId === 'r1')?.systemCardType).toBeUndefined();
  });
});

describe('供应商组换电脑期间不报错(provider-groups.md §6.1)', () => {
  const LIMIT_MESSAGE = "You've hit your session limit · resets 12:40am";
  const switchingCard = (error = LIMIT_MESSAGE) => ({
    ...serverMessage({ clientId: PENDING_CARD_ID, content: '' }),
    systemCardType: 'auto-resume-pending' as const,
    systemCardData: { error, attempt: 0, maxAttempts: 0, sessionTotal: 0, groupSwitchPending: { cause: 'usage-limit' } },
  }) as ChatMessage;
  const terminalError = (source: 'claude-code' | 'pi', message = LIMIT_MESSAGE) => ({
    sessionId: SID,
    type: 'error' as const,
    source,
    data: { message, isTerminal: true },
  });

  it.each(['claude-code', 'pi'] as const)('%s 的终态错误回声不点亮横幅，也不撤掉「正在换一台电脑继续」', (source) => {
    const next = handleStreamEvent(
      { ...EMPTY_SESSION_STATE, messages: [switchingCard()] },
      terminalError(source),
    );
    expect(next.error).toBeNull();
    expect(next.messages.some((m) => m.clientId === PENDING_CARD_ID)).toBe(true);
  });

  it('换电脑期间到达的另一次错误照常报错', () => {
    const next = handleStreamEvent(
      { ...EMPTY_SESSION_STATE, messages: [switchingCard()] },
      terminalError('claude-code', 'Something else broke'),
    );
    expect(next.error).toBe('Something else broke');
  });

  it('不是换电脑的接管行不改变非 Codex 错误的呈现', () => {
    const plainCard = {
      ...serverMessage({ clientId: PENDING_CARD_ID, content: '' }),
      systemCardType: 'auto-resume-pending' as const,
      systemCardData: { ...PENDING_INFO, error: LIMIT_MESSAGE },
    } as ChatMessage;
    const next = handleStreamEvent({ ...EMPTY_SESSION_STATE, messages: [plainCard] }, terminalError('claude-code'));
    expect(next.error).toBe(LIMIT_MESSAGE);
  });

  it('输入框状态写「正在换一台电脑继续」所需的标记随进行中行带出', () => {
    const info = findActiveReconnect({
      messages: [switchingCard()],
      sessionRunning: false,
      continuationTurnClientId: null,
      projectionCapability: 'supported',
    });
    expect(info?.groupSwitchPending).toEqual({ cause: 'usage-limit' });
    expect(info?.attempt).toBeUndefined();
  });
});

describe('错误横幅日志只记用户真正看到的红条', () => {
  const ACP_NOT_FOUND = 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.';
  const bannerLogs = (level: 'error' | 'info') =>
    logToMain.mock.calls
      .filter(([callLevel, scope]) => callLevel === level && scope === 'maker/error-banner')
      .map(([, , line]) => {
        const text = String(line);
        const fieldsStart = text.indexOf(' {');
        return { message: text.slice(0, fieldsStart), fields: JSON.parse(text.slice(fieldsStart + 1)) };
      });
  const suppressedLog = (fields: Record<string, unknown>) => ({
    message: 'SDK error suppressed (no banner shown)',
    fields: expect.objectContaining({ sessionId: SID, suppressed: true, ...fields }),
  });
  const surfacedLog = (fields: Record<string, unknown>) => ({
    message: 'SDK error surfaced to user',
    fields: expect.objectContaining({ sessionId: SID, ...fields }),
  });
  const emitError = (
    source: string,
    data: Record<string, unknown>,
    hostTurn?: { runtime: string; seq: number },
  ) => makerEventCb!({
    sessionId: SID,
    event: { type: 'error', source, data, ...(hostTurn ? { hostTurn } : {}) },
  });

  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { electronAPI: makeElectronApiStub() };
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.purgeSession(SID);
    makerChatStore.__teardownGlobalListeners();
    delete (globalThis as { window?: unknown }).window;
    vi.clearAllMocks();
  });

  it('ACP 瞬态 404 由自动续跑接管时只记 info，重试耗尽亮红条时才记一次 error', () => {
    inputProjectionCb!(projection({
      autoResumePending: { ...PENDING_INFO, error: ACP_NOT_FOUND, recoveryAction: 'retry' },
    }));
    emitError('acp', { message: ACP_NOT_FOUND, isTerminal: true });

    expect(makerChatStore.getSnapshot(SID).error).toBeNull();
    expect(bannerLogs('error')).toEqual([]);
    expect(bannerLogs('info')).toEqual([
      suppressedLog({ message: ACP_NOT_FOUND, isTerminal: true, reason: 'auto-resume' }),
    ]);

    inputProjectionCb!(projection({ error: ACP_NOT_FOUND, errorRetryText: 'original input' }));
    inputProjectionCb!(projection({ error: ACP_NOT_FOUND, errorRetryText: 'original input' }));

    expect(makerChatStore.getSnapshot(SID).error).toBe(ACP_NOT_FOUND);
    expect(bannerLogs('error')).toEqual([
      surfacedLog({ message: ACP_NOT_FOUND, sdkError: null, autoResumeExhausted: true }),
    ]);
  });

  it.each(['claude-code', 'codex', 'pi', 'acp'] as const)('%s 的非终态重试事件不亮红条，只记 info', (source) => {
    emitError(source, { message: 'Temporary upstream error', isTerminal: false, willRetry: true });

    expect(makerChatStore.getSnapshot(SID).error).toBeNull();
    expect(bannerLogs('error')).toEqual([]);
    expect(bannerLogs('info')).toEqual([
      suppressedLog({ message: 'Temporary upstream error', isTerminal: false, reason: 'retrying' }),
    ]);
  });

  it('新的宿主回合限流重试会替换旧的终态 404 并保留恢复时间', () => {
    const resetAt = Date.now() + 60 * 60 * 1000;
    emitError(
      'pi',
      { message: 'HTTP 404 connection failure', errorStatus: 404, isTerminal: true },
      { runtime: 'fixture', seq: 1 },
    );
    emitError(
      'pi',
      {
        message: 'Too many requests',
        sdkError: 'rate_limit',
        errorStatus: 429,
        usageResetAt: resetAt,
        isTerminal: false,
        willRetry: true,
        retryAttempt: 1,
        maxRetries: 3,
      },
      { runtime: 'fixture', seq: 1 },
    );

    expect(makerChatStore.getSnapshot(SID)).toMatchObject({
      error: null,
      recoverableError: 'Too many requests (HTTP 429) (rate-limit-retry 1/3)',
      usageLimitRecovery: { resetAtMs: resetAt },
    });
    expect(makerChatStore.getSnapshot(SID).agentStatus.isRunning).toBe(true);
  });

  it('旧宿主回合的迟到限流重试不会复活已成功结束的任务', () => {
    makerEventCb!({
      sessionId: SID,
      event: { type: 'done', source: 'pi', hostTurn: { runtime: 'fixture', seq: 2 }, data: {} },
    });
    emitError(
      'pi',
      {
        message: 'Too many requests',
        sdkError: 'rate_limit',
        errorStatus: 429,
        isTerminal: false,
        willRetry: true,
        retryAttempt: 1,
        maxRetries: 3,
      },
      { runtime: 'fixture', seq: 1 },
    );

    expect(makerChatStore.getSnapshot(SID)).toMatchObject({
      error: null,
      recoverableError: null,
      isStreaming: false,
    });
    expect(makerChatStore.getSnapshot(SID).agentStatus.isRunning).toBe(false);
  });

  it('真实终态错误照常记 error，之后迟到的非终态事件不把旧红条再算一次', () => {
    const crash = 'Claude Code process exited (exit code: 1, last event: message_delta). Cause unknown.';
    emitError('claude-code', { reason: 'sdk_stream_crashed', sdkError: 'unknown', message: crash, isTerminal: true });

    expect(makerChatStore.getSnapshot(SID).error).toBe(crash);
    expect(bannerLogs('error')).toEqual([surfacedLog({ message: crash, sdkError: 'unknown' })]);

    emitError('codex', { message: 'late reconnect attempt', isTerminal: false, willRetry: true });

    expect(makerChatStore.getSnapshot(SID).error).toBe(crash);
    expect(bannerLogs('error')).toHaveLength(1);
    expect(bannerLogs('info')).toEqual([
      suppressedLog({ message: 'late reconnect attempt', isTerminal: false, reason: 'ignored' }),
    ]);
  });

  it('计划内升级断开远端守护进程时只记 info，升级结束后同样的断开照常记 error', async () => {
    const upgrade = deferred<{ daemonReady: boolean }>();
    ccMgrForceUpgrade.mockReturnValueOnce(upgrade.promise);
    const upgrading = forceUpgradeCcMgr('remote-host', SID);
    const closed = { message: 'Remote daemon closed the connection', reason: 'remote_daemon_closed', isTerminal: true };
    emitError('claude-code', closed);

    expect(makerChatStore.getSnapshot(SID).error).toBeNull();
    expect(bannerLogs('error')).toEqual([]);
    expect(bannerLogs('info')).toEqual([suppressedLog({ isTerminal: true, reason: 'planned-upgrade' })]);

    upgrade.resolve({ daemonReady: true });
    await upgrading;
    emitError('claude-code', closed);

    expect(makerChatStore.getSnapshot(SID).error).not.toBeNull();
    expect(bannerLogs('error')).toEqual([surfacedLog({ message: closed.message })]);
  });
});

describe('成功切机后的真实目标端故障', () => {
  const OTHER_SID = 'auto-resume-card-independent-session';
  const SOURCE_ERROR = '[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this connection. Choose another available model and retry.';
  const sourcePending = {
    error: SOURCE_ERROR,
    attempt: 1,
    maxAttempts: 3,
    sessionTotal: 1,
    recoveryAction: 'switch-source',
  };

  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { electronAPI: makeElectronApiStub() };
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.purgeSession(SID);
    makerChatStore.purgeSession(OTHER_SID);
    makerChatStore.__teardownGlobalListeners();
    delete (globalThis as { window?: unknown }).window;
    vi.clearAllMocks();
  });

  it.each([
    ['same source error text', SOURCE_ERROR],
    ['a new remote error', '403 Forbidden: This model is not available for this remote task.'],
  ])('shows %s after recovery and leaves another task intact', (_label, targetError) => {
    inputProjectionCb!(projection({ autoResumePending: sourcePending }));
    inputProjectionCb!(projection({ sessionId: OTHER_SID, error: 'Independent task failure' }));
    inputProjectionCb!(projection({ autoResumePending: undefined, continuationTurnClientId: 'switch-resume' }));

    expect(makerChatStore.getSnapshot(SID).error).toBeNull();
    expect(makerChatStore.getSnapshot(SID).messages.some((message) => message.clientId === PENDING_CARD_ID)).toBe(false);

    makerEventCb!({
      sessionId: SID,
      event: {
        type: 'error',
        source: 'codex',
        data: { message: targetError, isTerminal: true, errorInstanceId: 'target-device-error' },
      },
    });

    expect(makerChatStore.getSnapshot(SID).error).toBe(targetError);
    expect(makerChatStore.getSnapshot(SID).messages.some((message) => message.clientId === PENDING_CARD_ID)).toBe(false);
    expect(makerChatStore.getSnapshot(OTHER_SID).error).toBe('Independent task failure');
  });

  it('ignores a late source error from an older host projection but keeps the next real failure', () => {
    Object.assign((globalThis as unknown as { window: { electronAPI: Record<string, unknown> } }).window.electronAPI, {
      hostClientMode: true,
    });
    const version = (sequence: number) => ({ host: 'fixture', sequence });
    inputProjectionCb!(projection({
      autoResumePending: undefined,
      continuationTurnClientId: 'switch-resume',
      hostProjectionVersion: version(2),
    }));
    inputProjectionCb!(projection({ sessionId: OTHER_SID, error: 'Independent task failure' }));

    makerEventCb!({
      sessionId: SID,
      event: {
        type: 'error',
        source: 'codex',
        data: {
          message: SOURCE_ERROR,
          isTerminal: true,
          errorInstanceId: 'source-device-error',
          hostProjectionVersion: version(1),
        },
      },
    });

    expect(makerChatStore.getSnapshot(SID).error).toBeNull();
    expect(makerChatStore.getSnapshot(SID).errorInstanceId).toBeUndefined();
    expect(makerChatStore.getSnapshot(OTHER_SID).error).toBe('Independent task failure');

    makerEventCb!({
      sessionId: SID,
      event: {
        type: 'error',
        source: 'codex',
        data: {
          message: SOURCE_ERROR,
          isTerminal: true,
          errorInstanceId: 'target-device-error',
          hostProjectionVersion: version(3),
        },
      },
    });

    expect(makerChatStore.getSnapshot(SID).error).toBe(SOURCE_ERROR);
    expect(makerChatStore.getSnapshot(SID).errorInstanceId).toBe('target-device-error');
    expect(makerChatStore.getSnapshot(OTHER_SID).error).toBe('Independent task failure');
  });

  it('keeps the actionable retry prompt when recovery did not succeed', () => {
    inputProjectionCb!(projection({ autoResumePending: sourcePending }));
    inputProjectionCb!(projection({ sessionId: OTHER_SID, error: 'Independent task failure' }));

    inputProjectionCb!(projection({
      autoResumePending: undefined,
      error: SOURCE_ERROR,
      errorRetryText: 'original input',
      errorCanContinue: true,
    }));

    expect(makerChatStore.getSnapshot(SID)).toMatchObject({
      error: SOURCE_ERROR,
      errorRetryText: 'original input',
      errorCanContinue: true,
    });
    expect(makerChatStore.getSnapshot(SID).messages.some((message) => message.clientId === PENDING_CARD_ID)).toBe(false);
    expect(makerChatStore.getSnapshot(OTHER_SID).error).toBe('Independent task failure');
  });
});
