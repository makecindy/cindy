import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentInputProjection,
  AgentInputQueuedMessage,
} from '../../shared/agentInputQueue';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => ({ items: [], hasMore: false, oldestId: null })),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
  dismissError: vi.fn(async () => true),
}));

vi.mock('@/lib/sessionService', () => ({
  touchUserSend: vi.fn(async () => {}),
  update: vi.fn(async () => ({})),
  get: vi.fn(async () => null),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => 'test user prompt',
  getUserPromptRevision: () => undefined,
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

import { makerChatStore } from '@/lib/makerChatStore';
import { dismissError } from '@/lib/messageService';
import * as sessionService from '@/lib/sessionService';

const MODEL = 'claude-opus-4-7';
const EFFORT = 'medium';
const PERM = 'default';
const WD = 'C:\\workspace';

function projection(
  sessionId: string,
  patch: Partial<AgentInputProjection> = {},
): AgentInputProjection {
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
    credentialSwitchWait: null,
    ...patch,
  };
}

function queuedItem(
  clientId: string,
  text: string,
  opts?: {
    supersedesUserClientId?: string;
    originalSyntheticTrigger?: 'continue';
    autoResume?: boolean;
  },
): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: JSON.stringify({ text, images: [], files: [] }),
    model: MODEL,
    effort: EFFORT,
    permissionMode: PERM,
    workingDir: WD,
    ...(opts?.supersedesUserClientId && {
      supersedesUserClientId: opts.supersedesUserClientId,
    }),
    ...(opts?.originalSyntheticTrigger && {
      originalSyntheticTrigger: opts.originalSyntheticTrigger,
    }),
    ...(opts?.autoResume ? { autoResume: true } : {}),
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      isStreaming: false,
      createdAt: '2026-06-07T00:00:00.000Z',
    },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
      userPrompt: 'test user prompt',
      makerMemoryEnabled: true,
      displayReasoning: 'summarized',
    },
  };
}

const enqueue = vi.fn((sessionId: string, item: AgentInputQueuedMessage) =>
  Promise.resolve(projection(sessionId, { pendingQueue: [item] })),
);

const retryLastError = vi.fn((sessionId: string) => Promise.resolve(projection(sessionId)));

const resume = vi.fn((sessionId: string) => Promise.resolve(projection(sessionId)));

const steer = vi.fn((_sessionId: string, _item: AgentInputQueuedMessage) =>
  Promise.resolve(true),
);

let projectionHandler: ((projection: AgentInputProjection) => void) | null = null;

const onInputProjection = vi.fn((cb: (projection: AgentInputProjection) => void) => {
  projectionHandler = cb;
  return vi.fn();
});

function installElectronBridge(): void {
  projectionHandler = null;
  const w = globalThis as unknown as { window?: Record<string, unknown> };
  if (!w.window) w.window = {};
  w.window.electronAPI = {
    maker: {
      input: { enqueue, retryLastError, resume, steer },
      onInputProjection,
      onEvent: vi.fn(() => vi.fn()),
      onStatusChanged: vi.fn(() => vi.fn()),
      onInteractionRequest: vi.fn(() => vi.fn()),
      onInteractionDismissed: vi.fn(() => vi.fn()),
      send: vi.fn(async () => {}),
      steer: vi.fn(async () => {}),
      generateTitle: vi.fn(async () => ({ title: 't' })),
      abortSession: vi.fn(async () => {}),
      closeSession: vi.fn(async () => {}),
      listActive: vi.fn(async () => []),
    },
    localDb: {
      messages: {
        onCreated: vi.fn(() => vi.fn()),
      },
    },
    deviceLink: { invoke: vi.fn().mockResolvedValue(undefined) },
  };
}

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

beforeEach(() => {
  vi.clearAllMocks();
  remoteProjectsStore.clear();
  __resetStickySessionOriginForTest();
  makerChatStore.__teardownGlobalListeners();
  installElectronBridge();
});

afterEach(() => {
  makerChatStore.__teardownGlobalListeners();
  remoteProjectsStore.clear();
  __resetStickySessionOriginForTest();
});

describe('isLocalSentUserMessage (#2194)', () => {
  it('本端 sendMessage 发出的 user 消息登记为本端发送', async () => {
    const sid = `local-${Math.random().toString(36).slice(2, 8)}`;

    makerChatStore.sendMessage(sid, 'hello', MODEL, EFFORT, PERM, WD);
    await flushPromises();

    expect(enqueue).toHaveBeenCalledTimes(1);
    const item = enqueue.mock.calls[0][1];
    expect(makerChatStore.isLocalSentUserMessage(sid, item.clientId)).toBe(true);
  });

  it('外部入口注入的 user 消息（未知 clientId）不算本端发送', () => {
    const sid = `external-${Math.random().toString(36).slice(2, 8)}`;

    expect(makerChatStore.isLocalSentUserMessage(sid, 'injected-from-im')).toBe(false);
  });

  it('purgeSession 后本端发送标记随会话清除', async () => {
    const sid = `purge-${Math.random().toString(36).slice(2, 8)}`;

    makerChatStore.sendMessage(sid, 'bye', MODEL, EFFORT, PERM, WD);
    await flushPromises();
    const item = enqueue.mock.calls[0][1];
    expect(makerChatStore.isLocalSentUserMessage(sid, item.clientId)).toBe(true);

    makerChatStore.purgeSession(sid);

    expect(makerChatStore.isLocalSentUserMessage(sid, item.clientId)).toBe(false);
  });

  it('人工 Retry 的克隆项（带 supersedesUserClientId）按本端发送登记', async () => {
    const sid = `retry-${Math.random().toString(36).slice(2, 8)}`;
    retryLastError.mockResolvedValueOnce(
      projection(sid, {
        pendingQueue: [queuedItem('retry-clone', 'failed text', { supersedesUserClientId: 'orig-user' })],
      }),
    );

    await makerChatStore.retryLastError(sid);
    await flushPromises();
    expect(retryLastError).toHaveBeenCalledTimes(1);

    expect(makerChatStore.isLocalSentUserMessage(sid, 'retry-clone')).toBe(true);
    expect(makerChatStore.isLocalSentUserMessage(sid, 'injected-from-im')).toBe(false);
  });

  it('Retry 回执里的外部入队项（无 supersedesUserClientId）不被误认', async () => {
    const sid = `retry-race-${Math.random().toString(36).slice(2, 8)}`;
    retryLastError.mockResolvedValueOnce(
      projection(sid, { pendingQueue: [queuedItem('external-enqueue', 'from im')] }),
    );

    await makerChatStore.retryLastError(sid);
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'external-enqueue')).toBe(false);
  });

  it('Retry 未生成新项（superseded / no-op）时不做标记', async () => {
    const sid = `retry-noop-${Math.random().toString(36).slice(2, 8)}`;

    await makerChatStore.retryLastError(sid);
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'anything')).toBe(false);
  });

  it('drain 抢先消费克隆并覆盖 state 时，仍按回执快照登记克隆', async () => {
    const sid = `retry-drain-${Math.random().toString(36).slice(2, 8)}`;

    makerChatStore.initGlobalListeners();
    expect(projectionHandler).toBeTypeOf('function');

    let resolveRetry!: (p: AgentInputProjection) => void;
    retryLastError.mockImplementationOnce(
      () => new Promise<AgentInputProjection>((res) => (resolveRetry = res)),
    );

    const p = makerChatStore.retryLastError(sid);
    resolveRetry(
      projection(sid, {
        pendingQueue: [
          queuedItem('retry-clone', 'failed text', { supersedesUserClientId: 'orig-user' }),
        ],
      }),
    );
    await Promise.resolve();
    projectionHandler!(projection(sid, { pendingQueue: [] }));
    await p;
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'retry-clone')).toBe(true);
  });

  it('重复登记同一 clientId 不会逐出最旧记录（容量守卫）', async () => {
    const sid = `retry-cap-${Math.random().toString(36).slice(2, 8)}`;
    for (let i = 0; i < 200; i++) {
      retryLastError.mockResolvedValueOnce(
        projection(sid, {
          pendingQueue: [queuedItem(`clone-${i}`, 't', { supersedesUserClientId: 'orig' })],
        }),
      );
      await makerChatStore.retryLastError(sid);
    }
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'clone-0')).toBe(true);

    retryLastError.mockResolvedValueOnce(
      projection(sid, {
        pendingQueue: [queuedItem('clone-5', 't', { supersedesUserClientId: 'orig' })],
      }),
    );
    await makerChatStore.retryLastError(sid);
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'clone-0')).toBe(true);

    retryLastError.mockResolvedValueOnce(
      projection(sid, {
        pendingQueue: [queuedItem('clone-new', 't', { supersedesUserClientId: 'orig' })],
      }),
    );
    await makerChatStore.retryLastError(sid);
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'clone-0')).toBe(false);
    expect(makerChatStore.isLocalSentUserMessage(sid, 'clone-new')).toBe(true);
  });

  it('retry 回执到达前会话已 purge 时不登记，会话重建后旧标记不复活', async () => {
    const sid = `retry-purge-${Math.random().toString(36).slice(2, 8)}`;

    let resolveRetry!: (p: AgentInputProjection) => void;
    retryLastError.mockImplementationOnce(
      () => new Promise<AgentInputProjection>((res) => (resolveRetry = res)),
    );

    const p = makerChatStore.retryLastError(sid);
    makerChatStore.purgeSession(sid);
    resolveRetry(
      projection(sid, {
        pendingQueue: [
          queuedItem('retry-clone', 'failed text', { supersedesUserClientId: 'orig-user' }),
        ],
      }),
    );
    await p;
    await flushPromises();

    makerChatStore.sendMessage(sid, 'again', MODEL, EFFORT, PERM, WD);
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'retry-clone')).toBe(false);
  });

  it('本地 UI 触发器（sendUiTrigger）的合成行登记为本端意图', async () => {
    const sid = `uitrigger-${Math.random().toString(36).slice(2, 8)}`;
    vi.mocked(sessionService.get).mockResolvedValueOnce({
      agentKind: 'claude-code',
      sdkSessionId: null,
      fastMode: false,
      workingDir: WD,
      model: MODEL,
      effort: EFFORT,
      permissionMode: PERM,
    } as unknown as Awaited<ReturnType<typeof sessionService.get>>);

    await makerChatStore.sendUiTrigger(sid, '[UI_ACTION_TRIGGER] test');
    await flushPromises();

    expect(enqueue).toHaveBeenCalledTimes(1);
    const item = enqueue.mock.calls[0][1];
    expect(makerChatStore.isLocalSentUserMessage(sid, item.clientId)).toBe(true);
    expect(makerChatStore.isLocalSentUserMessage(sid, 'injected-from-im')).toBe(false);
  });

  it('queue-head 人工 Retry 在回执确认生效后登记队首为本端意图', async () => {
    const sid = `retry-qh-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [queuedItem('head-1', 'stuck head')],
        error: 'dispatch failed',
        recovery: { kind: 'queue-head', clientId: 'head-1' },
      }),
    );
    retryLastError.mockResolvedValueOnce(
      projection(sid, { pendingQueue: [queuedItem('head-1', 'stuck head')] }),
    );

    await makerChatStore.retryLastError(sid);
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'head-1')).toBe(true);
  });

  it('queue-head Retry 被 superseded（回执 recovery 未清）时不登记队首', async () => {
    const sid = `retry-qh-super-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [queuedItem('head-2', 'stuck head')],
        error: 'dispatch failed',
        recovery: { kind: 'queue-head', clientId: 'head-2' },
      }),
    );
    retryLastError.mockResolvedValueOnce(
      projection(sid, {
        pendingQueue: [queuedItem('head-2', 'stuck head')],
        error: 'dispatch failed',
        recovery: { kind: 'queue-head', clientId: 'head-2' },
      }),
    );

    await makerChatStore.retryLastError(sid);
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'head-2')).toBe(false);
  });

  it('active-turn 失败时不误标无关队首', async () => {
    const sid = `retry-at-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [queuedItem('head-ext', 'from im')],
        error: 'turn failed',
        recovery: { kind: 'active-turn', item: queuedItem('failed-turn', 'original') },
      }),
    );
    retryLastError.mockResolvedValueOnce(
      projection(sid, { pendingQueue: [queuedItem('continue-item', 'continue')] }),
    );

    await makerChatStore.retryLastError(sid);
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'head-ext')).toBe(false);
    expect(makerChatStore.isLocalSentUserMessage(sid, 'continue-item')).toBe(false);
  });

  it('queue-head 被并发 drain 抢先消费（回执队列已无该项）时不登记', async () => {
    const sid = `retry-qh-drain-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [queuedItem('head-3', 'stuck head')],
        error: 'dispatch failed',
        recovery: { kind: 'queue-head', clientId: 'head-3' },
      }),
    );
    retryLastError.mockResolvedValueOnce(projection(sid, { pendingQueue: [] }));

    await makerChatStore.retryLastError(sid);
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'head-3')).toBe(false);
  });

  it('有产出人工 Retry 的隐藏续跑指令登记为本端意图，auto 续跑不登记', async () => {
    const sid = `retry-cont-${Math.random().toString(36).slice(2, 8)}`;

    retryLastError.mockResolvedValueOnce(
      projection(sid, {
        pendingQueue: [
          queuedItem('continue-manual', 'continue', { originalSyntheticTrigger: 'continue' }),
        ],
      }),
    );
    await makerChatStore.retryLastError(sid);
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'continue-manual')).toBe(true);

    const sid2 = `retry-cont-auto-${Math.random().toString(36).slice(2, 8)}`;
    retryLastError.mockResolvedValueOnce(
      projection(sid2, {
        pendingQueue: [
          queuedItem('continue-auto', 'continue', {
            originalSyntheticTrigger: 'continue',
            autoResume: true,
          }),
        ],
      }),
    );
    await makerChatStore.retryLastError(sid2);
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid2, 'continue-auto')).toBe(false);
  });

  it('暂停队列「继续」（resumeQueue）生效后登记队首为本端意图', async () => {
    const sid = `resume-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, { pendingQueue: [queuedItem('q1', 'queued')], queuePaused: true }),
    );
    resume.mockResolvedValueOnce(
      projection(sid, { pendingQueue: [queuedItem('q1', 'queued')], queuePaused: false }),
    );

    makerChatStore.resumeQueue(sid);
    await flushPromises();
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'q1')).toBe(true);
  });

  it('resume 未生效（回执仍 paused）时不登记', async () => {
    const sid = `resume-noop-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, { pendingQueue: [queuedItem('q2', 'queued')], queuePaused: true }),
    );
    resume.mockResolvedValueOnce(
      projection(sid, { pendingQueue: [queuedItem('q2', 'queued')], queuePaused: true }),
    );

    makerChatStore.resumeQueue(sid);
    await flushPromises();
    await flushPromises();
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'q2')).toBe(false);
  });

  it('execution-pause 队列「继续」（resumeQueue）按锁解除结果登记或回滚队首意图', async () => {
    const sid = `resume-exec-pause-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [queuedItem('q-ep', 'queued')],
        queuePaused: false,
        queueInteractionLocks: ['execution-pause'],
      }),
    );
    resume.mockResolvedValueOnce(
      projection(sid, {
        pendingQueue: [queuedItem('q-ep', 'queued')],
        queuePaused: false,
        queueInteractionLocks: [],
      }),
    );

    makerChatStore.resumeQueue(sid);
    await flushPromises();
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'q-ep')).toBe(true);

    const stuckSid = `resume-exec-stuck-${Math.random().toString(36).slice(2, 8)}`;
    projectionHandler!(
      projection(stuckSid, {
        pendingQueue: [queuedItem('q-ep-2', 'queued')],
        queuePaused: false,
        queueInteractionLocks: ['execution-pause'],
      }),
    );
    resume.mockResolvedValueOnce(
      projection(stuckSid, {
        pendingQueue: [queuedItem('q-ep-2', 'queued')],
        queuePaused: false,
        queueInteractionLocks: ['execution-pause'],
      }),
    );

    makerChatStore.resumeQueue(stuckSid);
    await flushPromises();
    await flushPromises();
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(stuckSid, 'q-ep-2')).toBe(false);
  });

  it('队列项 steer 成功后登记为本端意图，失败不登记', async () => {
    const sid = `steer-q-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [queuedItem('q3', 'queued'), queuedItem('q4', 'queued too')],
      }),
    );

    steer.mockResolvedValueOnce(true);
    await makerChatStore.steerQueuedMessage(sid, 'q3');
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'q3')).toBe(true);

    steer.mockResolvedValueOnce(false);
    await makerChatStore.steerQueuedMessage(sid, 'q4');
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'q4')).toBe(false);
  });

  it('Retry 回执里点击前就存在的外部 continue 项不被误认', async () => {
    const sid = `retry-ext-cont-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [
          queuedItem('ext-continue', 'external continue', { originalSyntheticTrigger: 'continue' }),
        ],
        error: 'turn failed',
      }),
    );
    retryLastError.mockResolvedValueOnce(
      projection(sid, {
        pendingQueue: [
          queuedItem('retry-clone-2', 'failed text', { supersedesUserClientId: 'orig' }),
          queuedItem('ext-continue', 'external continue', { originalSyntheticTrigger: 'continue' }),
        ],
      }),
    );

    await makerChatStore.retryLastError(sid);
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'ext-continue')).toBe(false);
    expect(makerChatStore.isLocalSentUserMessage(sid, 'retry-clone-2')).toBe(true);
  });

  it('Retry 回执里点击后并发入队的外部 continue 项（非队首）不被误认', async () => {
    const sid = `retry-ext-race-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(projection(sid, { pendingQueue: [], error: 'turn failed' }));
    retryLastError.mockResolvedValueOnce(
      projection(sid, {
        pendingQueue: [
          queuedItem('continue-manual-2', 'continue', { originalSyntheticTrigger: 'continue' }),
          queuedItem('ext-continue-race', 'external continue', {
            originalSyntheticTrigger: 'continue',
          }),
        ],
      }),
    );

    await makerChatStore.retryLastError(sid);
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'continue-manual-2')).toBe(true);
    expect(makerChatStore.isLocalSentUserMessage(sid, 'ext-continue-race')).toBe(false);
  });

  it('resumeQueue 在 IPC 回执前同步预登记队首，生效后保留', async () => {
    const sid = `resume-pre-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, { pendingQueue: [queuedItem('q5', 'queued')], queuePaused: true }),
    );
    resume.mockResolvedValueOnce(
      projection(sid, { pendingQueue: [queuedItem('q5', 'queued')], queuePaused: false }),
    );

    makerChatStore.resumeQueue(sid);
    expect(makerChatStore.isLocalSentUserMessage(sid, 'q5')).toBe(true);

    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'q5')).toBe(true);
  });

  it('resume IPC 失败时回滚预登记', async () => {
    const sid = `resume-rollback-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, { pendingQueue: [queuedItem('q6', 'queued')], queuePaused: true }),
    );
    resume.mockRejectedValueOnce(new Error('ipc down'));

    makerChatStore.resumeQueue(sid);
    expect(makerChatStore.isLocalSentUserMessage(sid, 'q6')).toBe(true);

    await flushPromises();
    await flushPromises();
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'q6')).toBe(false);
  });

  it('Retry 被 supersede（回执 recovery 保留）时队首的外部 continue 项不被误认', async () => {
    const sid = `retry-super-head-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [],
        error: 'turn failed',
        recovery: { kind: 'active-turn', item: queuedItem('failed-turn-x', 'original') },
      }),
    );
    retryLastError.mockResolvedValueOnce(
      projection(sid, {
        pendingQueue: [
          queuedItem('ext-head-continue', 'external continue', {
            originalSyntheticTrigger: 'continue',
          }),
        ],
        error: 'turn failed',
        recovery: { kind: 'active-turn', item: queuedItem('failed-turn-x', 'original') },
      }),
    );

    await makerChatStore.retryLastError(sid);
    await flushPromises();

    expect(makerChatStore.isLocalSentUserMessage(sid, 'ext-head-continue')).toBe(false);
  });

  it('queue-head Retry 在 IPC 回执前同步预登记，生效后保留', async () => {
    const sid = `retry-qh-pre-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [queuedItem('qh-1', 'stuck head')],
        error: 'dispatch failed',
        recovery: { kind: 'queue-head', clientId: 'qh-1' },
      }),
    );
    retryLastError.mockResolvedValueOnce(
      projection(sid, { pendingQueue: [queuedItem('qh-1', 'stuck head')] }),
    );

    const p = makerChatStore.retryLastError(sid);
    expect(makerChatStore.isLocalSentUserMessage(sid, 'qh-1')).toBe(true);

    await p;
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'qh-1')).toBe(true);
  });

  it('queue-head Retry IPC 失败时回滚预登记', async () => {
    const sid = `retry-qh-rej-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [queuedItem('qh-2', 'stuck head')],
        error: 'dispatch failed',
        recovery: { kind: 'queue-head', clientId: 'qh-2' },
      }),
    );
    retryLastError.mockRejectedValueOnce(new Error('ipc down'));

    const p = makerChatStore.retryLastError(sid);
    expect(makerChatStore.isLocalSentUserMessage(sid, 'qh-2')).toBe(true);

    await expect(p).rejects.toThrow('ipc down');
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'qh-2')).toBe(false);
  });

  it.each([
    { outcome: 'superseded', retryHead: null, retainsError: true },
    { outcome: 'cleared concurrently', retryHead: null, retainsError: false },
    { outcome: 'resent', retryHead: queuedItem('clone', 'original', { supersedesUserClientId: 'failed-input' }), retainsError: false },
    { outcome: 'continued', retryHead: {
      ...queuedItem('continue', 'continue', { originalSyntheticTrigger: 'continue' }),
      retrySourceClientId: 'failed-input',
    }, retainsError: false },
  ])('Retry disposes the clicked history row only on confirmed recovery ($outcome)', async ({ retryHead, retainsError }) => {
    const sid = `retry-row-${crypto.randomUUID()}`;
    makerChatStore.initGlobalListeners();
    const failed = projection(sid, {
      error: 'codex reconnect stalled',
      recovery: { kind: 'active-turn', item: queuedItem('failed-input', 'original') },
      errorPersistId: 'error-stale',
    });
    projectionHandler!(failed);
    retryLastError.mockResolvedValueOnce(retainsError ? failed : projection(sid, {
      pendingQueue: retryHead ? [retryHead] : [],
    }));

    await makerChatStore.retryLastError(sid);

    if (retryHead) {
      expect(dismissError).toHaveBeenCalledWith(sid, 'error-stale');
    } else {
      expect(dismissError).not.toHaveBeenCalledWith(sid, 'error-stale');
    }
    if (retainsError) {
      expect(makerChatStore.getSnapshot(sid).error).toBe('codex reconnect stalled');
    }
  });

  it('active-turn Retry 产物在 IPC 回执前经投影事件同步认领', async () => {
    const sid = `retry-intent-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [],
        error: 'turn failed',
        recovery: { kind: 'active-turn', item: queuedItem('failed-turn-y', 'original') },
      }),
    );
    let resolveRetry!: (p: AgentInputProjection) => void;
    retryLastError.mockImplementationOnce(
      () => new Promise<AgentInputProjection>((res) => (resolveRetry = res)),
    );

    const p = makerChatStore.retryLastError(sid);
    projectionHandler!(
      projection(sid, {
        pendingQueue: [
          queuedItem('continue-fast', 'continue', { originalSyntheticTrigger: 'continue' }),
        ],
      }),
    );
    expect(makerChatStore.isLocalSentUserMessage(sid, 'continue-fast')).toBe(true);

    resolveRetry(
      projection(sid, {
        pendingQueue: [
          queuedItem('continue-fast', 'continue', { originalSyntheticTrigger: 'continue' }),
        ],
      }),
    );
    await p;
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'continue-fast')).toBe(true);
  });

  it('Retry 意图不被未生效投影（error 仍在）误消费', async () => {
    const sid = `retry-intent-gate-${Math.random().toString(36).slice(2, 8)}`;
    makerChatStore.initGlobalListeners();

    projectionHandler!(
      projection(sid, {
        pendingQueue: [],
        error: 'turn failed',
        recovery: { kind: 'active-turn', item: queuedItem('failed-turn-z', 'original') },
      }),
    );
    let resolveRetry!: (p: AgentInputProjection) => void;
    retryLastError.mockImplementationOnce(
      () => new Promise<AgentInputProjection>((res) => (resolveRetry = res)),
    );

    const p = makerChatStore.retryLastError(sid);
    projectionHandler!(
      projection(sid, {
        pendingQueue: [
          queuedItem('ext-cont-pending', 'external', { originalSyntheticTrigger: 'continue' }),
        ],
        error: 'turn failed',
        recovery: { kind: 'active-turn', item: queuedItem('failed-turn-z', 'original') },
      }),
    );
    expect(makerChatStore.isLocalSentUserMessage(sid, 'ext-cont-pending')).toBe(false);

    projectionHandler!(
      projection(sid, {
        pendingQueue: [
          queuedItem('continue-real', 'continue', { originalSyntheticTrigger: 'continue' }),
          queuedItem('ext-cont-pending', 'external', { originalSyntheticTrigger: 'continue' }),
        ],
      }),
    );
    expect(makerChatStore.isLocalSentUserMessage(sid, 'continue-real')).toBe(true);
    expect(makerChatStore.isLocalSentUserMessage(sid, 'ext-cont-pending')).toBe(false);

    resolveRetry(projection(sid, { pendingQueue: [] }));
    await p;
    await flushPromises();
    expect(makerChatStore.isLocalSentUserMessage(sid, 'continue-real')).toBe(true);
  });
});
