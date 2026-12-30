import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMainLocale } from '../../../i18n.desktop';
import path from 'node:path';
import { activateTelegramQuestionReply } from '../../../maker-ipc/telegramQuestionReply';
import { readFeishuReplyFileScope, readTelegramReplyMediaScope, readChannelToolScope } from '../channelToolScope';
import { activateImAccountBoundary, deactivateImAccountBoundary } from '../../accountBoundary';
import { createTurnNotificationRegistry, setTurnSilenceProbe, stampTurnCompletionPolicy } from '../../../maker-ipc/turnNotificationState';

import type { AgentEvent, InteractionDecision, InteractionRequest, InteractionResolver, Session, SessionSendResult } from '@cindy/maker-core';
import { BlueBubblesIM, type ChannelIM } from '@cindy/im';
import type { AgentHandoffHistoryRow } from '../../../localDb/agentHandoffHistory';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  slackIm: {
    getStatus: () => ({ kind: 'connected' as const, appId: 'bot-1' }),
    reactToMessage: vi.fn(),
    removeMessageReaction: vi.fn(),
    sendText: vi.fn(),
    sendMarkdownText: vi.fn(),
    sendFile: vi.fn(async () => ({ ok: true, messageId: 'file' })),
    startStreamingText: vi.fn(),
    patchMarkdownCard: vi.fn(),
    sendInteractiveCard: vi.fn(),
    onCardAction: vi.fn((_handler: (event: { messageId: string; senderId: string; buttonId: string }) => void) => vi.fn()),
    updateInteractiveCard: vi.fn(),
    threadKeyForMessage: vi.fn((id: string) => id.split('|')[1] ?? id),
  },
  getMaker: vi.fn(),
  listProviders: vi.fn(),
  readXdGatewayApiKey: vi.fn(),
  bindingGet: vi.fn(),
  bindingDetach: vi.fn(),
  bindingGetAttachCardMessageId: vi.fn(),
  touchUserSent: vi.fn(),
  persistUserMessage: vi.fn(),
  persistAssistantMessage: vi.fn(),
  wireSessionToIpcExternal: vi.fn(),
  installDesktopInteractionListener: vi.fn(),
  takePendingInteractionsForSession: vi.fn(() => []),
  noteSilentStopUserSend: vi.fn(),
  noteSilentStopSessionReset: vi.fn(),
  stopSessionTurnExplicitly: vi.fn(async (sessionId: string): Promise<void> => {
    await (mocks.getMaker() as { getSession(id: string): { abort(): Promise<void> } | undefined })
      .getSession(sessionId)
      ?.abort();
  }),
  onSilentStopSettled: vi.fn((_sessionId: string, _cb: () => void) => vi.fn()),
  rejectAllPending: vi.fn<(reason: string, owner?: symbol) => Array<{ requestId: string; messageId: string }>>(() => []),
  registerPending: vi.fn(),
  registerPendingExternal: vi.fn(),
  checkDestructiveToolCall: vi.fn(() => ({ destructive: false })),
  resolveXdtImageUrl: vi.fn(),
  generateAndPersistFbotTitle: vi.fn(),
  dbSelect: vi.fn(),
  listPlanHistory: vi.fn<() => Promise<AgentHandoffHistoryRow[]>>(),
  readRemoteRoute: vi.fn(),
  materializeLocalMarkdownImages: vi.fn(),
}));
vi.mock('../localMarkdownImages', () => ({
  materializeLocalMarkdownImages: mocks.materializeLocalMarkdownImages,
}));
vi.mock('../../remoteProviderRoute', () => ({ readImRemoteProviderRoute: mocks.readRemoteRoute }));

vi.mock('../../../logger', () => ({ createLogger: () => mocks.logger }));
vi.mock('../../../maker-host', () => ({ getMaker: mocks.getMaker }));
vi.mock('../../../maker-host/createDesktopProviderService', () => ({
  getDesktopProviderService: () => ({ listProviders: mocks.listProviders }),
}));
vi.mock('../../../localDb/client/current', () => ({
  getDbClient: vi.fn(() => ({
    drizzle: { select: mocks.dbSelect, update: vi.fn() },
  })),
}));
vi.mock('../../../localDb/schema', () => ({ sessions: {} }));
vi.mock('../../../localDb/agentHandoffHistory', () => ({
  listMessagesForAgentHandoff: mocks.listPlanHistory,
}));
vi.mock('../../../imageCacheStore.desktop', () => ({ resolveSafe: mocks.resolveXdtImageUrl }));
vi.mock('../sessionRepo', () => ({
  touchUserSent: mocks.touchUserSent,
  toCoreEngineKind: (kind: string) => (kind === 'acp' ? 'acp' : kind === 'codex' ? 'codex' : 'claude-code'),
}));
vi.mock('../../messagePersistence', () => ({
  persistUserMessage: mocks.persistUserMessage,
  persistAssistantMessage: mocks.persistAssistantMessage,
}));
vi.mock('../../binding', () => ({
  bindingStore: {
    get: mocks.bindingGet,
    detach: mocks.bindingDetach,
    getAttachCardMessageId: mocks.bindingGetAttachCardMessageId,
  },
}));
vi.mock('../../../maker-ipc/register', () => ({
  wireSessionToIpcExternal: mocks.wireSessionToIpcExternal,
  installDesktopInteractionListener: mocks.installDesktopInteractionListener,
  takePendingInteractionsForSession: mocks.takePendingInteractionsForSession,
  noteSilentStopUserSend: mocks.noteSilentStopUserSend,
  noteSilentStopSessionReset: mocks.noteSilentStopSessionReset,
  stopSessionTurnExplicitly: mocks.stopSessionTurnExplicitly,
  onSilentStopSettled: mocks.onSilentStopSettled,
}));
vi.mock('../pendingInteractions', () => ({
  registerPending: mocks.registerPending,
  registerPendingExternal: mocks.registerPendingExternal,
  rejectAllPending: mocks.rejectAllPending,
}));
vi.mock('../../../destructiveGuard', () => ({
  checkDestructiveToolCall: mocks.checkDestructiveToolCall,
}));
vi.mock('../apiKey', () => ({ readXdGatewayApiKey: mocks.readXdGatewayApiKey }));
vi.mock('../fbotTitle', () => ({
  FBOT_DRAFT_TITLE: 'FBot · New',
  generateAndPersistFbotTitle: mocks.generateAndPersistFbotTitle,
}));

import { ImAccountScopeClosedError } from '../../accountBoundary';
import * as control from '../../../maker-ipc/register';
import { getMaker } from '../../../maker-host';
import { readXdGatewayApiKey } from '../apiKey';
import { persistUserMessage } from '../../messagePersistence';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';
import { readImRuntimePorts } from '../runtimePorts';

bindImRuntimeFixture({
  maker: getMaker,
  createSession: options => getMaker().createSession(options),
  sessionControl: control,
  listProviders: mocks.listProviders,
  persistUserMessage,
  readGatewayKey: readXdGatewayApiKey,
  pendingHandoff: { peek: async () => null, consume: () => undefined },
  readRemoteProviderRoute: mocks.readRemoteRoute,
  resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
});

import { createTurnRunner, type ImTurnRunner } from '../turnRunner';
import { installDesktopInteractionHandler } from '../../../maker-ipc/interactionRouter';
import { setSilencedRunProbe } from '../../../scheduler-host/silent-output';
import type { ImCardBuilders } from '../cardBuilders';
import type { ImSessionRepo, ImSessionRow } from '../sessionRepo';
import type { ImChannelAdapter } from '../types';
import { ui as slackUi } from './threadUiFixture';

interface SessionHarness {
  session: Session;
  send: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
  emit(event: AgentEvent): void;
}

function makeSessionHarness(sessionId: string): SessionHarness {
  const listeners: Array<(event: AgentEvent) => void> = [];
  const unsubscribe = vi.fn();
  const send = vi.fn(
    async (
      _message: Parameters<Session['send']>[0],
      opts?: Parameters<Session['send']>[1],
    ): Promise<SessionSendResult> => {
      await opts?.onAccepted?.();
      return { accepted: true } as SessionSendResult;
    },
  );
  const session = {
    id: sessionId,
    instanceId: `${sessionId}-instance`,
    workDir: '/tmp/slack-wd',
    agentKind: 'claude-code',
    abort: vi.fn(async () => undefined),
    send,
    isTurnRunning: vi.fn(() => false),
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.push(listener);
      return () => {
        unsubscribe();
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    setInteractionListener: vi.fn(),
    close: vi.fn(async () => undefined),
  } as unknown as Session;
  return {
    session,
    send,
    unsubscribe,
    emit(event: AgentEvent) {
      for (const l of [...listeners]) l(event);
    },
  };
}

const rows = new Map<string, ImSessionRow>();
const harnesses = new Map<string, SessionHarness>();

function rowFor(id: string): ImSessionRow {
  return {
    id,
    agentKind: 'claude-code',
    workingDir: '/tmp/slack-wd',
    model: 'claude-opus-4-7',
    effort: 'xhigh',
    permissionMode: 'auto',
    fastMode: false,
    sdkSessionId: null,
    providerId: null,
  };
}

const sessionIdFor = (bot: string, user: string, scope?: string): string =>
  scope ? `slack_${bot}_${user}_${scope.replace(/\./g, '_')}` : `slack_${bot}_${user}`;

const fakeRepo: ImSessionRepo = {
  sessionIdFor,
  peekSession: async () => null,
  peekSessionById: async () => null,
  findActiveSession: vi.fn(async (bot: string, user: string, scope?: string) => {
    return rows.get(sessionIdFor(bot, user, scope)) ?? null;
  }),
  prepareNewSession: vi.fn(async (bot: string, user: string, scope?: string) =>
    rowFor(sessionIdFor(bot, user, scope))),
  createSession: vi.fn(async (bot: string, user: string, scope?: string) => {
    const row = rowFor(sessionIdFor(bot, user, scope));
    rows.set(row.id, row);
    return row;
  }),
  getDefaultEffortFor: () => 'high',
};

const fakeCards = {
  buildPermissionCard: vi.fn(),
  buildAskUserCard: vi.fn(),
  buildPlanReviewCard: vi.fn(),
  buildModelPickerCard: vi.fn(),
  buildPermissionModePickerCard: vi.fn(),
  buildControlPickerCard: vi.fn(),
  buildControlSessionPickerCard: vi.fn(),
  buildResolvedCard: vi.fn(),
} as unknown as ImCardBuilders;

const fakeAdapter: ImChannelAdapter = {
  channel: 'slack',
  im: mocks.slackIm as unknown as ChannelIM,
  output: { kind: 'rich-card', im: mocks.slackIm as unknown as ChannelIM },
  config: {
    agentKind: 'claude-code',
    defaultModel: 'claude-opus-4-7',
    defaultPermissionMode: 'auto',
  },
  ui: slackUi,
  threadScoped: true,
  sessions: {
    source: 'slack',
    sessionIdFor,
    defaultTitle: (user) => `Slack · ${user.slice(-6)}`,
    generatedTitlePrefix: 'Slack · ',
    ensureWorkingDir: () => '/tmp/slack-wd',
    extraInsertColumns: () => ({}),
  },
  processingEmoji: 'eyes',
  buildVendorOptions: (userId, scopeKey) => ({
    slackChatId: userId,
    ...(scopeKey ? { slackThreadTs: scopeKey } : {}),
    source: 'slack',
  }),
};

let runner: ImTurnRunner;

function streamingHandleStub() {
  return {
    messageId: 'C1|9.9',
    append: vi.fn(),
    replace: vi.fn(),
    finalize: vi.fn<(text: string) => Promise<void>>(async () => undefined),
    addExtraImageAbsPath: vi.fn(),
    close: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listPlanHistory.mockReset().mockResolvedValue([]);
  rows.clear();
  harnesses.clear();
  mocks.readXdGatewayApiKey.mockReturnValue('sk-test');
  mocks.listProviders.mockResolvedValue([
    {
      id: 'xd',
      name: 'XD',
      source: 'builtin',
      connected: true,
      agents: ['claude-code', 'codex'],
      models: {
        'claude-code': [{ id: 'claude-opus-4-7' }],
        codex: [],
      },
      routing: {
        'claude-code': { upstream: 'https://gateway.example', authStrategy: 'gateway-key' },
        codex: { upstream: 'https://gateway.example/v1', authStrategy: 'gateway-key' },
      },
    },
  ]);
  mocks.bindingGet.mockReturnValue(null);
  mocks.slackIm.reactToMessage.mockResolvedValue('eyes');
  mocks.slackIm.removeMessageReaction.mockResolvedValue(undefined);
  mocks.slackIm.sendText.mockResolvedValue({ messageId: 'C1|m' });
  mocks.slackIm.sendMarkdownText.mockResolvedValue({ messageId: 'C1|m' });
  mocks.slackIm.sendInteractiveCard.mockResolvedValue({ messageId: 'C1|hdr' });
  mocks.slackIm.startStreamingText.mockResolvedValue(streamingHandleStub());
  mocks.bindingGetAttachCardMessageId.mockReturnValue(null);
  mocks.generateAndPersistFbotTitle.mockResolvedValue(null);
  mocks.takePendingInteractionsForSession.mockReturnValue([]);
  mocks.materializeLocalMarkdownImages.mockImplementation(async ({ text }: { text: string }) => ({
    text, absPaths: [],
  }));
  mocks.getMaker.mockReturnValue({
    getSession: vi.fn((id: string) => harnesses.get(id)?.session),
    on: vi.fn(() => () => undefined),
    createSession: vi.fn(async (args: { id?: string }) => {
      const id = args.id ?? 'anon';
      let h = harnesses.get(id);
      if (!h) {
        h = makeSessionHarness(id);
        harnesses.set(id, h);
      }
      return h.session;
    }),
  });
  runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
});

async function runTurn(scopeKey: string, text = 'hello'): Promise<void> {
  await runner.runAgentTurn({
    botContextId: 'T1',
    userId: 'U1',
    userMessageId: `C1|${scopeKey}`,
    text,
    attachments: [],
    scopeKey,
    questionRespondentId: '222',
  });
}


beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

it('reports pending inbound input only for the target session while a turn is in flight', async () => {
  const maker = getMaker() as unknown as { createSession: ReturnType<typeof vi.fn> };
  const originalCreate = maker.createSession.getMockImplementation()!;
  let release!: (result: SessionSendResult) => void;
  maker.createSession.mockImplementation(async (args: { id?: string }) => {
    const session = await originalCreate(args);
    const harness = harnesses.get(session.id)!;
    harness.send.mockImplementationOnce(async (
      _message: unknown,
      opts?: { beforeProviderStart?: () => Promise<void>; onAccepted?: () => Promise<void> | void },
    ) => {
      await opts?.beforeProviderStart?.();
      await opts?.onAccepted?.();
      return await new Promise<SessionSendResult>((resolve) => { release = resolve; });
    });
    return session;
  });
  const sessionId = sessionIdFor('T1', 'U1', '200.1');
  const turn = runTurn('200.1');
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  expect(runner.hasPendingSessionInput?.(sessionId)).toBe(true);
  expect(runner.hasPendingSessionInput?.('another-session')).toBe(false);
  release({ accepted: true } as SessionSendResult);
  harnesses.get(sessionId)!.emit({ type: 'done', data: null } as AgentEvent);
  await turn;
  await vi.waitFor(() => expect(runner.hasPendingSessionInput?.(sessionId)).toBe(false));
});

const questionCases = (['telegram', 'feishu', 'discord'] as const).flatMap(channel =>
  (['async', 'blocking'] as const).flatMap(mode =>
    (['button', 'text'] as const).map(method => ({ channel, mode, method }))));
it.each(questionCases)('$channel $mode question accepts $method through the requester-bound App answer gate', async ({ channel, mode, method }) => {
  let listener: InteractionResolver | null = null;
  let answer!: (decision: InteractionDecision) => void;
  mocks.wireSessionToIpcExternal.mockImplementationOnce((session: Session) => {
    session.setInteractionListener = next => { listener = next; };
    installDesktopInteractionHandler(session, () => new Promise(resolve => { answer = resolve; }), undefined, (_id, decision) => { answer(decision); });
    vi.mocked(session.send).mockImplementationOnce(async (_message, opts) => {
      await opts?.beforeProviderStart?.();
      await opts?.onAccepted?.();
      return { accepted: true } as SessionSendResult;
    });
  });
  runner = createTurnRunner({ ...fakeAdapter, channel }, fakeRepo, fakeCards);
  const respondentIsOwner = mode === 'blocking';
  await runTurn('100.1');
  expect(listener).not.toBeNull();
  const request: InteractionRequest = {
    kind: 'ask_user_question', requestId: 'telegram-question', ...(mode === 'async' ? { delivery: 'async' as const } : {}),
    questions: [{ question: 'Which format?', options: [{ label: 'PDF' }, { label: 'Text' }] }],
  };
  const pending = (listener as unknown as InteractionResolver)(request);
  await vi.waitFor(() => expect(mocks.slackIm.sendInteractiveCard).toHaveBeenCalledWith(
    'U1', expect.objectContaining({ body: expect.stringContaining('Which format?'), buttons: expect.any(Array) }),
    { threadTs: '100.1', questionRespondentId: '222' },
  ));
  if (mode === 'async') harnesses.get('slack_T1_U1_100_1')!.emit({ type: 'done', data: null } as AgentEvent);
  await Promise.resolve();
  const spec = mocks.slackIm.sendInteractiveCard.mock.calls.at(-1)![1];
  const action = mocks.slackIm.onCardAction.mock.calls.at(-1)![0] as unknown as (event: unknown) => void;
  action({ messageId: 'C1|hdr', senderId: 'U1', actorId: '222', actorIsOwner: respondentIsOwner,
    buttonId: method === 'text' ? 'question:reply' : spec.buttons[0].id,
    payload: method === 'text' ? { answerText: 'PDF' } : {} });
  await expect(pending).resolves.toMatchObject({ answers: { 'Which format?': 'PDF' }, answeredBy: { kind: respondentIsOwner ? 'owner' : 'im_guest' } });
  expect(mocks.registerPending).not.toHaveBeenCalled();
  if (mode === 'blocking') harnesses.get('slack_T1_U1_100_1')!.emit({ type: 'done', data: null } as AgentEvent);
});

describe('turnRunner thread = session 路由(slack threadScoped)', () => {
  it('顶层消息: 不同 scopeKey 各建独立 session', async () => {
    await runTurn('100.1');
    await runTurn('200.2');
    expect(fakeRepo.createSession).toHaveBeenCalledTimes(2);
    expect(harnesses.has('slack_T1_U1_100_1')).toBe(true);
    expect(harnesses.has('slack_T1_U1_200_2')).toBe(true);
  });

  it('thread 回复: 同 scopeKey 命中既有 session, 不新建', async () => {
    await runTurn('100.1');
    harnesses.get('slack_T1_U1_100_1')!.emit({ type: 'done' } as AgentEvent);
    await runTurn('100.1', 'follow-up');
    expect(fakeRepo.createSession).toHaveBeenCalledTimes(1);
    expect(harnesses.get('slack_T1_U1_100_1')!.send).toHaveBeenCalledTimes(2);
  });

  it('多 thread 并行: 两个 scope 各自 dispatch, 不互相排队', async () => {
    await runTurn('100.1');
    await runTurn('200.2');
    expect(harnesses.get('slack_T1_U1_100_1')!.send).toHaveBeenCalledTimes(1);
    expect(harnesses.get('slack_T1_U1_200_2')!.send).toHaveBeenCalledTimes(1);
    expect(mocks.slackIm.sendMarkdownText).not.toHaveBeenCalled();
  });

  it('出站串 thread: 流式首发带 threadTs = scopeKey', async () => {
    await runTurn('100.1');
    const h = harnesses.get('slack_T1_U1_100_1')!;
    h.emit({ type: 'text', data: { text: 'hi' } } as AgentEvent);
    await vi.waitFor(() => {
      expect(mocks.slackIm.startStreamingText).toHaveBeenCalledWith('U1', undefined, {
        threadTs: '100.1',
      });
    });
  });

  it('claim-bearing SDK done keeps the IM card open until the product done', async () => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    await runTurn('100.1');
    const h = harnesses.get('slack_T1_U1_100_1')!;

    h.emit({ type: 'text', data: { text: '第一段结果', isFinal: true } } as AgentEvent);
    await vi.waitFor(() => expect(mocks.slackIm.startStreamingText).toHaveBeenCalledTimes(1));

    h.emit({ type: 'done', data: {}, turnContinuationId: 1 } as AgentEvent);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stub.finalize).not.toHaveBeenCalled();

    h.emit({ type: 'text', data: { text: '续跑后的最终结果', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledTimes(1));
    const finalBody = (stub.finalize.mock.calls[0] as unknown[] | undefined)?.[0];
    expect(finalBody).toContain('续跑后的最终结果');
  });

  it('排队提示带 threadTs(同 thread 第二条在 turn 进行中到达)', async () => {
    await runTurn('100.1');
    await runTurn('100.1', 'queued message');
    expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledWith(
      'U1',
      expect.stringContaining('排队'),
      { threadTs: '100.1', replyToMessageId: 'C1|100.1' },
    );
    expect(harnesses.get('slack_T1_U1_100_1')!.send).toHaveBeenCalledTimes(1);
  });

  it('飞书私聊话题沿用私聊接管，回复仍发往当前根消息', async () => {
    runner = createTurnRunner({ ...fakeAdapter, channel: 'feishu', threadScoped: false }, fakeRepo, fakeCards);
    mocks.bindingGet.mockImplementation((id: { userId: string; scopeKey?: string }) =>
      id.userId === 'ou_owner' && !id.scopeKey ? 'desktop-sess-1' : null);
    mocks.dbSelect.mockReturnValue({
      from: () => ({ where: () => ({ limit: async () => [{ ...rowFor('desktop-sess-1'), status: 'active' }] }) }),
    });
    const stream = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stream);
    const scopeKey = 'feishu-root:om_top:oc_chat';
    await runner.runAgentTurn({
      botContextId: 'T1', userId: 'ou_owner', userMessageId: 'om_top', text: 'hello', attachments: [], scopeKey,
    });
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    const h = harnesses.get('desktop-sess-1')!;
    expect(h.send).toHaveBeenCalledTimes(1);
    h.emit({ type: 'text', data: { text: 'answer', isFinal: true } });
    await vi.waitFor(() => expect(mocks.slackIm.startStreamingText).toHaveBeenCalledWith(
      'ou_owner', undefined, expect.objectContaining({ threadTs: scopeKey }),
    ));
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(stream.finalize).toHaveBeenCalledTimes(1));
    mocks.slackIm.startStreamingText.mockClear();
    const turnOrigin = { kind: 'scheduler' as const, scheduleId: 's', scheduleName: 'daily' };
    h.emit({ type: 'text', turnOrigin, data: { text: 'daily report', isFinal: true } });
    h.emit({ type: 'done', turnOrigin, data: {} });
    await vi.waitFor(() => expect(stream.finalize).toHaveBeenCalledTimes(2));
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledExactlyOnceWith(
      'ou_owner', undefined, { threadTs: undefined },
    );
  });

  it('binding(identity+scopeKey)命中 → attached 路由到 desktop session', async () => {
    mocks.bindingGet.mockImplementation(
      (id: { scopeKey?: string }) => (id.scopeKey === '300.3' ? 'desktop-sess-1' : null),
    );
    mocks.dbSelect.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: async () => [
            {
              id: 'desktop-sess-1',
              status: 'active',
              agentKind: 'cc',
              workingDir: '/tmp/desktop-wd',
              model: 'claude-opus-4-7',
              effort: 'xhigh',
              permissionMode: 'auto',
              fastMode: false,
              sdkSessionId: 'sdk-1',
              title: 'T',
            },
          ],
        }),
      }),
    });
    await runTurn('300.3');
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    expect(harnesses.get('desktop-sess-1')!.send).toHaveBeenCalledTimes(1);
    expect(harnesses.get('desktop-sess-1')!.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('<cindy_delivery_context>'),
      }),
      expect.anything(),
    );
    expect(mocks.wireSessionToIpcExternal).toHaveBeenCalledTimes(1);
    expect(mocks.bindingGet).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'slack', scopeKey: '300.3' }),
    );
  });

  it.each(['archived', 'deleted'])('detaches a %s binding and creates a new task for the thread', async (status) => {
    const scopeKey = '300.3';
    mocks.bindingGet.mockReturnValue('desktop-sess-1');
    mocks.dbSelect.mockReturnValue({
      from: () => ({ where: () => ({ limit: async () => [{ ...rowFor('desktop-sess-1'), status }] }) }),
    });

    await runTurn(scopeKey);

    expect(mocks.bindingDetach).toHaveBeenCalledWith({ channel: 'slack', botContextId: 'T1', userId: 'U1', scopeKey });
    expect(fakeRepo.createSession).toHaveBeenCalledTimes(1);
    expect(harnesses.has('desktop-sess-1')).toBe(false);
    expect(harnesses.get('slack_T1_U1_300_3')?.send).toHaveBeenCalledTimes(1);
  });

  it('replacement detach keeps the old listener until its active turn drains', async () => {
    mocks.bindingGet.mockImplementation(
      (id: { scopeKey?: string }) =>
        id.scopeKey === '300.3' || id.scopeKey === '400.4' ? 'desktop-sess-1' : null,
    );
    mocks.dbSelect.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: async () => [
            {
              id: 'desktop-sess-1',
              status: 'active',
              agentKind: 'cc',
              workingDir: '/tmp/desktop-wd',
              model: 'claude-opus-4-7',
              effort: 'xhigh',
              permissionMode: 'auto',
              fastMode: false,
              sdkSessionId: 'sdk-1',
              title: 'T',
            },
          ],
        }),
      }),
    });
    const stream = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stream);
    await runTurn('300.3');
    const harness = harnesses.get('desktop-sess-1')!;

    runner.detachFromSession('desktop-sess-1');
    expect(harness.unsubscribe).not.toHaveBeenCalled();
    expect(mocks.installDesktopInteractionListener).not.toHaveBeenCalled();
    let rewireResolved = false;
    const rewire = runner.prewireAttachedSession('T1', 'U2', '400.4').then(() => {
      rewireResolved = true;
    });
    await Promise.resolve();
    expect(rewireResolved).toBe(false);

    harness.emit({ type: 'text', data: { text: 'late output' } } as AgentEvent);
    await vi.waitFor(() => expect(mocks.slackIm.startStreamingText).toHaveBeenCalled());
    harness.emit({ type: 'done' } as AgentEvent);

    await vi.waitFor(() => {
      expect(stream.finalize).toHaveBeenCalledWith('late output');
      expect(harness.unsubscribe).toHaveBeenCalledOnce();
      expect(mocks.installDesktopInteractionListener).not.toHaveBeenCalled();
    });
    await rewire;
    expect(rewireResolved).toBe(true);
  });

  it('新 thread 首条消息: 名片卡先发进 thread, 续聊不再发', async () => {
    await runTurn('100.1');
    expect(mocks.slackIm.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(mocks.slackIm.sendInteractiveCard).toHaveBeenCalledWith(
      'U1',
      expect.objectContaining({
        title: slackUi.thread!.sessionHeaderCard.title,
        buttons: [],
      }),
      { threadTs: '100.1' },
    );
    harnesses.get('slack_T1_U1_100_1')!.emit({ type: 'done' } as AgentEvent);
    await runTurn('100.1', 'follow-up');
    expect(mocks.slackIm.sendInteractiveCard).toHaveBeenCalledTimes(1);
  });

  it('标题生成后: 名片卡升级为正式标题(渠道前缀透传)', async () => {
    mocks.generateAndPersistFbotTitle.mockResolvedValue('Slack · 修复登录');
    await runTurn('100.1');
    await vi.waitFor(() => {
      expect(mocks.slackIm.updateInteractiveCard).toHaveBeenCalledWith(
        'C1|hdr',
        expect.objectContaining({
          title: slackUi.thread!.sessionHeaderTitled('Slack · 修复登录').title,
        }),
      );
    });
    expect(mocks.generateAndPersistFbotTitle).toHaveBeenCalledWith(
      'slack_T1_U1_100_1',
      'hello',
      'Slack · ',
      'Slack · U1',
      undefined,
    );
  });

  it('新建+接管: 标题生成后锚点卡升级为正式标题(保留退出按钮)', async () => {
    mocks.bindingGet.mockImplementation(
      (id: { scopeKey?: string }) => (id.scopeKey === '400.4' ? 'desktop-new-1' : null),
    );
    mocks.bindingGetAttachCardMessageId.mockReturnValue('C1|anchor');
    mocks.dbSelect.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: async () => [
            {
              id: 'desktop-new-1',
              status: 'active',
              agentKind: 'cc',
              workingDir: '/tmp/desktop-wd',
              model: 'claude-opus-4-7',
              effort: 'xhigh',
              permissionMode: 'auto',
              fastMode: false,
              sdkSessionId: null,
              title: 'FBot · New',
            },
          ],
        }),
      }),
    });
    mocks.generateAndPersistFbotTitle.mockResolvedValue('Slack · 新功能');
    await runTurn('400.4', '帮我做个新功能');
    await vi.waitFor(() => {
      expect(mocks.slackIm.updateInteractiveCard).toHaveBeenCalledWith(
        'C1|anchor',
        expect.objectContaining({
          title: slackUi.thread!.takeoverCard('Slack · 新功能', 'desktop-wd').title,
          buttons: [expect.objectContaining({ id: 'control:thread-exit' })],
        }),
      );
    });
    expect(mocks.generateAndPersistFbotTitle).toHaveBeenCalledWith(
      'desktop-new-1',
      '帮我做个新功能',
      'Slack · ',
      'FBot · New',
      undefined,
    );
  });
});

describe('turnRunner 渠道任务后台结果回传', () => {
  it.each(['next-background', 'dispose'] as const)('keeps delivery busy until the last result settles across %s', async (action) => {
    const h = await channelAndIdle();
    h.send.mockClear();
    const stub = streamingHandleStub();
    let release!: () => void;
    stub.finalize.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    h.emit({ type: 'text', data: { text: 'first background' } });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledTimes(1));
    if (action === 'next-background') {
      runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
      h.emit({ type: 'text', data: { text: 'second background' } });
      h.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledTimes(2));
    }
    await runTurn('100.1', 'arrives during delivery');
    expect(h.send).not.toHaveBeenCalled();
    if (action === 'dispose') await runner.disposeAllSessions();
    release();
    if (action === 'next-background') {
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
      h.emit({ type: 'done', data: {} });
    } else {
      await new Promise((resolve) => setImmediate(resolve));
      expect(h.send).not.toHaveBeenCalled();
    }
  });

  it.each(['done', 'error', 'settled'].flatMap((ending) => [false, true].map((fail) => ({ ending, fail }))))(
    'holds queued input through background final delivery (ending=$ending, fail=$fail)', async ({ ending, fail }) => {
    const h = await channelAndIdle();
    h.send.mockClear();
    const stub = streamingHandleStub();
    let release!: () => void;
    stub.finalize.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      release = () => fail ? reject(new Error('delivery failed')) : resolve();
    }));
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    let settled!: () => void;
    if (ending === 'settled') {
      mocks.onSilentStopSettled.mockImplementationOnce((_id, cb) => { settled = cb; return vi.fn(); });
    }
    h.emit({ type: 'text', data: { text: 'background' } });
    await runTurn('100.1', 'queued before completion');
    if (ending === 'settled') {
      h.emit({ type: 'done', data: { silentStop: true } });
      settled();
    } else if (ending === 'error') {
      h.emit({ type: 'error', data: { message: 'failed', isTerminal: true } });
    } else h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledTimes(1));
    await runTurn('100.1', 'queued during delivery');
    expect(h.send).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    expect(h.send.mock.calls[0]![0]).toEqual(expect.objectContaining({
      content: expect.stringContaining('queued before completion'),
    }));
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    h.emit({ type: 'done', data: {} });
  });

  it.each(['done', 'settled'] as const)('silent stop keeps queued input out of the resumed turn until %s', async (ending) => {
    const h = await channelAndIdle();
    h.send.mockClear();
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    let settled!: () => void;
    mocks.onSilentStopSettled.mockImplementationOnce((_id, cb) => { settled = cb; return vi.fn(); });
    h.emit({ type: 'text', data: { text: 'background' } });
    h.emit({ type: 'done', data: { silentStop: true } });
    await runTurn('100.1', 'queued input');
    expect(h.send).not.toHaveBeenCalled();
    h.emit({ type: 'text', data: { text: ' resumed' } });
    if (ending === 'done') h.emit({ type: 'done', data: {} });
    else settled();
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledWith('background resumed'));
    h.emit({ type: 'done', data: {} });
  });

  it.each(['done', 'settled', 'error', 'dispose'] as const)('silent stop waits for %s and ignores late settlement', async (ending) => {
    const h = await channelAndIdle();
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    const unsubscribe = vi.fn();
    let settled!: () => void;
    mocks.onSilentStopSettled.mockImplementationOnce((_id, cb) => { settled = cb; return unsubscribe; });
    h.emit({ type: 'text', data: { text: 'first' } });
    h.emit({ type: 'done', data: { silentStop: true } });
    h.emit({ type: 'done', data: { silentStop: true } });
    await Promise.resolve();
    expect(stub.finalize).not.toHaveBeenCalled();
    expect(mocks.onSilentStopSettled).toHaveBeenCalledTimes(1);
    h.emit({ type: 'text', data: { text: ' resumed' } });
    if (ending === 'done') h.emit({ type: 'done', data: {} });
    else if (ending === 'error') h.emit({ type: 'error', data: { message: 'failed', isTerminal: true } });
    else if (ending === 'dispose') await runner.disposeAllSessions();
    else settled();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    settled();
    if (ending === 'dispose') {
      expect(stub.finalize).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledTimes(1));
      expect(stub.finalize).toHaveBeenCalledWith(expect.stringContaining('first resumed'));
    }
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledTimes(1);
  });

  it('换执行实例只换绑监听，保留同话题已经排队的消息', async () => {
    const old = await channelAndIdle();
    vi.mocked(old.session.isTurnRunning).mockReturnValue(true);
    await runTurn('100.1', 'queued after background');
    const next = makeSessionHarness(old.session.id);
    harnesses.set(old.session.id, next);
    runner.attachSessionOutput(next.session, 'U1');
    expect(old.unsubscribe).toHaveBeenCalledTimes(1);
    old.emit({ type: 'text', data: { text: 'stale result' } });
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
    next.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(next.send).toHaveBeenCalledTimes(1));
    expect(next.send.mock.calls[0]![0]).toEqual(expect.objectContaining({
      content: expect.stringContaining('queued after background'),
    }));
    next.emit({ type: 'done', data: {} });
  });

  it.each(['rich-card', 'chunked-text'] as const)('%s 回传纯工具图片并去重，不依赖最终正文', async (kind) => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    if (kind === 'chunked-text') {
      runner = createTurnRunner({ ...fakeAdapter, output: {
        kind, im: fakeAdapter.im, commitFinal: vi.fn(async () => undefined),
      } }, fakeRepo, fakeCards);
    }
    const h = makeSessionHarness('image-background');
    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    const absPath = path.resolve('generated.png');
    mocks.resolveXdtImageUrl.mockReturnValue({ absPath });
    const event: AgentEvent = { type: 'tool_result_full', data: {
      fullText: JSON.stringify({ xdt_image_url: 'xdt-image://generated' }),
    } };
    h.emit(event);
    h.emit(event);
    h.emit({ type: 'done', data: {} });
    if (kind === 'rich-card') {
      await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledWith(''));
      expect(stub.addExtraImageAbsPath).toHaveBeenCalledExactlyOnceWith(absPath);
      expect(stub.addExtraImageAbsPath.mock.invocationCallOrder[0]).toBeLessThan(stub.finalize.mock.invocationCallOrder[0]!);
    } else {
      await vi.waitFor(() => expect(mocks.slackIm.sendFile).toHaveBeenCalledExactlyOnceWith('U1', absPath, undefined, { threadTs: undefined }));
      expect(mocks.slackIm.sendMarkdownText).not.toHaveBeenCalled();
    }
  });

  it.each(['rich-card', 'chunked-text'] as const)('%s 预启动转发不附带已显式交付的成品图', async (kind) => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    if (kind === 'chunked-text') {
      runner = createTurnRunner({ ...fakeAdapter, output: {
        kind, im: fakeAdapter.im, commitFinal: vi.fn(async () => undefined),
      } }, fakeRepo, fakeCards);
    }
    const h = makeSessionHarness('delivered-artifact-background');
    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    const absPath = path.resolve('original.png');
    mocks.resolveXdtImageUrl.mockReturnValue({ absPath });
    h.emit({ type: 'tool_result_full', data: {
      fullText: JSON.stringify({ xdt_image_url: 'xdt-image://original' }),
    } });
    h.emit({ type: 'tool_result_full', data: {
      fullText: JSON.stringify({ ok: true, messageId: 'media-1', deliveredArtifacts: [absPath] }),
    } });
    h.emit({ type: 'text', data: { text: '已单独发送原图', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    if (kind === 'rich-card') {
      await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledOnce());
      expect(stub.addExtraImageAbsPath).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledWith(
        'U1', '已单独发送原图', { threadTs: undefined },
      ));
      expect(mocks.slackIm.sendFile).not.toHaveBeenCalled();
    }
  });

  it.each([
    { name: 'images over the limit', count: 6, results: [], unsent: 2 },
    { name: 'a rejected size and a failed upload', count: 3, results: ['TOO_LARGE', 'UPLOAD_FAIL'], unsent: 2 },
    { name: 'both', count: 5, results: ['SEND_REJECTED:-1'], unsent: 2 },
    { name: 'nothing for an unknown delivery', count: 2, results: ['SEND_FAIL', 'DELIVERY_UNKNOWN'], unsent: 0 },
    { name: 'nothing when every image is sent', count: 4, results: [], unsent: 0 },
  ])('chunked-text background output reports $name', async ({ count, results, unsent }) => {
    runner = createTurnRunner({ ...fakeAdapter, output: {
      kind: 'chunked-text', im: fakeAdapter.im, commitFinal: vi.fn(async () => undefined),
    } }, fakeRepo, fakeCards);
    const h = makeSessionHarness('image-limit-background');
    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    mocks.resolveXdtImageUrl.mockImplementation((url: string) => ({ absPath: path.resolve(url.slice('xdt-image://'.length)) }));
    const reasons = [...results];
    const steps: string[] = [];
    mocks.slackIm.sendFile.mockImplementation(async () => {
      steps.push('file');
      const reason = reasons.shift();
      return reason ? { ok: false, reason, messageId: '' } : { ok: true, messageId: 'file' };
    });
    mocks.slackIm.sendMarkdownText.mockImplementation(async () => { steps.push('text'); });
    try {
      h.emit({ type: 'tool_result_full', data: { fullText: JSON.stringify({
        xdt_image_urls: Array.from({ length: count }, (_, index) => `xdt-image://image-${index}.png`),
      }) } });
      h.emit({ type: 'done', data: {} });
      const files = Array.from({ length: Math.min(count, 4) }, () => 'file');
      await vi.waitFor(() => expect(steps).toEqual(unsent ? [...files, 'text'] : files));
      await runner.disposeAllSessions();
      expect(mocks.slackIm.sendMarkdownText.mock.calls).toEqual(unsent
        ? [['U1', `有 ${unsent} 张图片未能作为附件发送。`, { threadTs: undefined }]] : []);
    } finally {
      mocks.slackIm.sendFile.mockImplementation(async () => ({ ok: true, messageId: 'file' }));
      mocks.slackIm.sendMarkdownText.mockReset();
    }
  });

  describe('images left out of both the reply text and the attachments', () => {
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imageUrl = (name: string) => `cindy-media://blobs/${name}.png`;
    const imagePath = (url: string) => path.resolve('/synthetic', url.replace(/^[\w-]+:\/\/blobs\//, ''));
    const missing = new Set<string>();
    let steps: string[];

    beforeEach(async () => {
      steps = [];
      missing.clear();
      const actual = await vi.importActual<typeof import('../localMarkdownImages')>('../localMarkdownImages');
      mocks.materializeLocalMarkdownImages.mockImplementation((params: Parameters<typeof actual.materializeLocalMarkdownImages>[0]) =>
        actual.materializeLocalMarkdownImages(params, {
          realpath: async (value) => {
            if (missing.has(value)) throw new Error('ENOENT');
            return value;
          },
          stat: async () => ({ isFile: () => true, size: imageBytes.length }),
          readFile: async () => imageBytes,
          materialize: async (_sessionId, text) => text,
          resolveMediaUrl: (url) => ({ absPath: imagePath(url) }),
        }));
      mocks.resolveXdtImageUrl.mockImplementation((url: string) => ({ absPath: imagePath(url) }));
      mocks.slackIm.sendMarkdownText.mockImplementation(async (_userId: string, text: string) => { steps.push(text); });
      mocks.slackIm.sendFile.mockImplementation(async () => { steps.push('file'); return { ok: true, messageId: 'file' }; });
    });
    afterEach(async () => {
      await runner.disposeAllSessions();
      mocks.slackIm.sendFile.mockReset().mockImplementation(async () => ({ ok: true, messageId: 'file' }));
      mocks.slackIm.sendMarkdownText.mockReset();
    });

    const emitImages = (h: SessionHarness, toolImages: number, text: string) => {
      if (toolImages) h.emit({ type: 'tool_result_full', data: { fullText: JSON.stringify({
        xdt_image_urls: Array.from({ length: toolImages }, (_, index) => imageUrl(`tool${index}`)),
      }) } });
      h.emit({ type: 'text', data: { text, isFinal: true } });
    };
    const startBackground = () => {
      runner = createTurnRunner({ ...fakeAdapter, output: {
        kind: 'chunked-text', im: fakeAdapter.im, commitFinal: vi.fn(async () => undefined),
      } }, fakeRepo, fakeCards);
      const h = makeSessionHarness('merged-image-notice');
      runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
      return h;
    };
    const bodyImage = `说明 ![图](${imageUrl('body')})`;

    it.each([
      { name: 'merges both counts', limit: 4, tools: 5, text: bodyImage, ending: 'done', expected: '说明 图\n\n有 2 张图片未能作为附件发送。', reported: true },
      { name: 'keeps the merged notice ahead of an error', limit: 4, tools: 6, text: bodyImage, ending: 'error',
        expected: expect.stringMatching(/^说明 图\n\n有 3 张图片未能作为附件发送。\n\n[\s\S]*synthetic failure/), reported: true },
      { name: 'keeps the text count when attachments fit', limit: 4, tools: 4, text: bodyImage, ending: 'done', expected: '说明 图\n\n有 1 张图片未能作为附件发送。', reported: true },
      { name: 'leaves a pure attachment overflow to the channel', limit: 4, tools: 6, text: '说明', ending: 'done', expected: '说明', reported: undefined },
      { name: 'does not count an attached image again', limit: 4, tools: 5, text: `说明 ![图](${imageUrl('tool4')})`, ending: 'done', expected: '说明 图', reported: undefined },
      { name: 'keeps the text count for a channel without a limit', limit: undefined, tools: 5, text: bodyImage, ending: 'done', expected: '说明 图\n\n有 1 张图片未能作为附件发送。', reported: undefined },
    ])('main reply $name', async ({ limit, tools, text, ending, expected, reported }) => {
      const commitFinal = vi.fn(async (_output: Parameters<Extract<ImChannelAdapter['output'], { kind: 'chunked-text' }>['commitFinal']>[0]) => undefined);
      runner = createTurnRunner({ ...fakeAdapter, output: {
        kind: 'chunked-text', im: fakeAdapter.im, commitFinal, ...(limit ? { maxReplyImages: limit } : {}),
      } }, fakeRepo, fakeCards);
      await runTurn('100.1');
      const h = harnesses.get(sessionIdFor('T1', 'U1', '100.1'))!;
      Object.assign(h.session, { getStatus: () => 'active', hasStartedClosing: () => false });
      emitImages(h, tools, text);
      h.emit(ending === 'done' ? { type: 'done', data: {} } : { type: 'error', data: { message: 'synthetic failure', isTerminal: true } });
      await vi.waitFor(() => expect(commitFinal).toHaveBeenCalledTimes(1));
      const committed = commitFinal.mock.calls[0]![0];
      expect(committed.text).toEqual(expected);
      expect(committed.unsentImagesReported).toBe(reported);
      expect(committed.mediaAbsPaths).toHaveLength(tools);
    });

    it.each([
      { name: 'text and overflow', tools: 5, text: bodyImage, reasons: [], expected: ['说明 图', 'file', 'file', 'file', 'file', '有 2 张图片未能作为附件发送。'] },
      { name: 'text, overflow and a rejected file', tools: 5, text: bodyImage, reasons: ['TOO_LARGE'], expected: ['说明 图', 'file', 'file', 'file', 'file', '有 3 张图片未能作为附件发送。'] },
      { name: 'text and a rejected file', tools: 4, text: bodyImage, reasons: ['UPLOAD_FAIL'], expected: ['说明 图', 'file', 'file', 'file', 'file', '有 2 张图片未能作为附件发送。'] },
      { name: 'text and an unknown delivery', tools: 4, text: bodyImage, reasons: ['SEND_FAIL', 'DELIVERY_UNKNOWN'], expected: ['说明 图', 'file', 'file', 'file', 'file', '有 1 张图片未能作为附件发送。'] },
      { name: 'text without any attachment', tools: 0, text: '说明 ![图](/synthetic/missing.png)', reasons: [], expected: ['说明 图\n\n有 1 张图片未能作为附件发送。'] },
    ])('background output reports $name once', async ({ tools, text, reasons, expected }) => {
      const pending: string[] = [...reasons];
      mocks.slackIm.sendFile.mockImplementation(async () => {
        steps.push('file');
        const reason = pending.shift();
        return reason ? { ok: false, reason, messageId: '' } : { ok: true, messageId: 'file' };
      });
      const h = startBackground();
      emitImages(h, tools, text);
      h.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(steps).toHaveLength(expected.length));
      await runner.disposeAllSessions();
      expect(steps).toEqual(expected);
    });

    const overlapCases = [
      { name: 'a missing overflow image', tools: 5, gone: ['tool4'], text: `![图](${imageUrl('tool4')})`, body: '图', unsent: 1 },
      { name: 'repeats and aliases of a missing overflow image', tools: 5, gone: ['tool4'],
        text: `![图](${imageUrl('tool4')}) ![图](${imageUrl('tool4')}) ![图](xdt-image://blobs/tool4.png) ![图](/synthetic/./tool4.png) ![图](/synthetic/sub/../tool4.png)`,
        body: '图 图 图 图 图', unsent: 1 },
      { name: 'an overflow image named by a rejected local path', tools: 5, gone: [], text: '![图](/synthetic/tool4.png)', body: '图', unsent: 1 },
      { name: 'different missing images', tools: 5, gone: ['tool4', 'body'],
        text: `![图](${imageUrl('tool4')}) ![图](${imageUrl('body')})`, body: '图 图', unsent: 2 },
      { name: 'one of two overflow images', tools: 6, gone: ['tool4'], text: `![图](${imageUrl('tool4')})`, body: '图', unsent: 2 },
      { name: 'both overflow images', tools: 6, gone: ['tool4', 'tool5'],
        text: `![图](${imageUrl('tool4')}) ![图](${imageUrl('tool5')})`, body: '图 图', unsent: 2 },
      { name: 'a missing image within the limit and another overflow image', tools: 5, gone: ['tool0'],
        text: `![图](${imageUrl('tool0')})`, body: '图', unsent: 2 },
      { name: 'a missing overflow image beside external and relative images', tools: 5, gone: ['tool4'],
        text: `![图](${imageUrl('tool4')}) ![外部](https://example.org/tool4.png) ![相对](./tool4.png)`,
        body: '图 ![外部](https://example.org/tool4.png) ![相对](./tool4.png)', unsent: 1 },
    ];

    it.each(overlapCases)('main reply counts $name once', async ({ tools, gone, text, body, unsent }) => {
      for (const name of gone) missing.add(imagePath(imageUrl(name)));
      const commitFinal = vi.fn(async (_output: Parameters<Extract<ImChannelAdapter['output'], { kind: 'chunked-text' }>['commitFinal']>[0]) => undefined);
      runner = createTurnRunner({ ...fakeAdapter, output: {
        kind: 'chunked-text', im: fakeAdapter.im, commitFinal, maxReplyImages: 4,
      } }, fakeRepo, fakeCards);
      await runTurn('100.1');
      const h = harnesses.get(sessionIdFor('T1', 'U1', '100.1'))!;
      Object.assign(h.session, { getStatus: () => 'active', hasStartedClosing: () => false });
      emitImages(h, tools, text);
      h.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(commitFinal).toHaveBeenCalledTimes(1));
      const committed = commitFinal.mock.calls[0]![0];
      expect(committed.text).toBe(`${body}\n\n有 ${unsent} 张图片未能作为附件发送。`);
      expect(committed.unsentImagesReported).toBe(true);
      expect(committed.mediaAbsPaths).toEqual(Array.from({ length: tools }, (_, index) => imagePath(imageUrl(`tool${index}`))));
    });

    it.each([
      ...overlapCases.map((item) => ({ ...item, reason: 'UPLOAD_FAIL' })),
      { name: 'a missing attachment that fails to upload', tools: 4, gone: ['tool0'], text: `![图](${imageUrl('tool0')})`, body: '图', unsent: 1, reason: 'UPLOAD_FAIL' },
      { name: 'a missing attachment with an unknown delivery', tools: 4, gone: ['tool0'], text: `![图](${imageUrl('tool0')})`, body: '图', unsent: 1, reason: 'SEND_FAIL' },
      { name: 'a missing attachment with an unconfirmed delivery', tools: 4, gone: ['tool0'], text: `![图](${imageUrl('tool0')})`, body: '图', unsent: 1, reason: 'DELIVERY_UNKNOWN' },
      { name: 'different images missing from the text and the upload', tools: 4, gone: ['tool0', 'body'],
        text: `![图](${imageUrl('body')})`, body: '图', unsent: 2, reason: 'UPLOAD_FAIL' },
    ])('background output counts $name once ($reason)', async ({ tools, gone, text, body, unsent, reason }) => {
      for (const name of gone) missing.add(imagePath(imageUrl(name)));
      const attempted: string[] = [];
      mocks.slackIm.sendFile.mockImplementation((async (_userId: string, absPath: string) => {
        steps.push('file');
        attempted.push(absPath);
        return missing.has(absPath) ? { ok: false, reason, messageId: '' } : { ok: true, messageId: 'file' };
      }) as unknown as typeof mocks.slackIm.sendFile);
      const h = startBackground();
      emitImages(h, tools, text);
      h.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(steps).toHaveLength(6));
      await runner.disposeAllSessions();
      expect(steps).toEqual([body, 'file', 'file', 'file', 'file', `有 ${unsent} 张图片未能作为附件发送。`]);
      expect(attempted).toEqual(Array.from({ length: 4 }, (_, index) => imagePath(imageUrl(`tool${index}`))));
    });

    it('background output still reports images missing from the text when an attachment throws', async () => {
      mocks.slackIm.sendFile.mockRejectedValue(new Error('synthetic failure'));
      const h = startBackground();
      emitImages(h, 4, bodyImage);
      h.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('transpond finalize failed')));
      expect(mocks.slackIm.sendFile).toHaveBeenCalledTimes(1);
      expect(steps).toEqual(['说明 图', '有 1 张图片未能作为附件发送。']);
    });

    it.each([
      { name: 'a rejected file', tools: 3, reasons: ['UPLOAD_FAIL'], noticeFails: false, unsent: 1 },
      { name: 'a rejected file and overflow', tools: 6, reasons: ['TOO_LARGE'], noticeFails: false, unsent: 3 },
      { name: 'overflow alone', tools: 5, reasons: [], noticeFails: false, unsent: 1 },
      { name: 'a rejected file while the notice fails too', tools: 3, reasons: ['UPLOAD_FAIL'], noticeFails: true, unsent: 1 },
      { name: 'only an unknown delivery', tools: 3, reasons: ['SEND_FAIL', 'DELIVERY_UNKNOWN'], noticeFails: false, unsent: 0 },
    ])('background output keeps the known count when a later attachment throws after $name', async ({ tools, reasons, noticeFails, unsent }) => {
      const pending: string[] = [...reasons];
      mocks.slackIm.sendFile.mockImplementation(async () => {
        steps.push('file');
        const reason = pending.shift();
        if (reason) return { ok: false, reason, messageId: '' };
        throw new Error('synthetic attachment failure');
      });
      if (noticeFails) mocks.slackIm.sendMarkdownText.mockImplementation(async (_userId: string, text: string) => {
        steps.push(text);
        if (text !== '说明') throw new Error('synthetic notice failure');
      });
      const h = startBackground();
      emitImages(h, tools, '说明');
      h.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(mocks.logger.warn).toHaveBeenCalledWith('transpond finalize failed (non-fatal): synthetic attachment failure'));
      await runner.disposeAllSessions();
      expect(steps).toEqual(['说明', ...Array.from({ length: reasons.length + 1 }, () => 'file'),
        ...(unsent ? [`有 ${unsent} 张图片未能作为附件发送。`] : [])]);
    });
  });

  it('远端后台轮次不把媒体路径作为本地文件发送', async () => {
    const h = makeSessionHarness('remote-background');
    Object.assign(h.session, { remoteHostId: 'ssh-host' });
    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    h.emit({ type: 'tool_result_full', data: { fullText: '{"xdt_image_url":"xdt-image://remote"}' } });
    h.emit({ type: 'done', data: {} });
    expect(mocks.resolveXdtImageUrl).not.toHaveBeenCalled();
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
  });

  it.each(['rich-card', 'chunked-text'] as const)('%s 远端正文引用只回传标签，不交给渠道解析本机附件', async (kind) => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    if (kind === 'chunked-text') {
      runner = createTurnRunner({ ...fakeAdapter, output: {
        kind, im: fakeAdapter.im, commitFinal: vi.fn(async () => undefined),
      } }, fakeRepo, fakeCards);
    }
    const h = makeSessionHarness('remote-markdown');
    Object.assign(h.session, { remoteHostId: 'ssh-host' });
    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    h.emit({ type: 'text', data: {
      text: '结果 ![图](xdt-image://remote.png) ![媒体](cindy-media://blobs/remote.png) [文件](xdt-file:///repo/report.txt)',
      isFinal: true,
    } });
    h.emit({ type: 'done', data: {} });
    if (kind === 'rich-card') {
      await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledWith('结果 图 媒体 文件'));
      for (const [text] of stub.replace.mock.calls) {
        expect(text).not.toMatch(/(?:xdt-image|xdt-file|cindy-media):/);
      }
    } else {
      await vi.waitFor(() => expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledWith(
        'U1', '结果 图 媒体 文件', { threadTs: undefined },
      ));
    }
    expect(mocks.resolveXdtImageUrl).not.toHaveBeenCalled();
    expect(mocks.slackIm.sendFile).not.toHaveBeenCalled();
  });

  it.each((['rich-card', 'chunked-text'] as const).flatMap((kind) =>
    [false, true].flatMap((remote) => ['done', 'error'].map((ending) => ({ kind, remote, ending }))),
  ))('strips background citations across split deltas and final snapshots ($kind, remote=$remote, $ending)', async ({ kind, remote, ending }) => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    if (kind === 'chunked-text') {
      runner = createTurnRunner({ ...fakeAdapter, output: {
        kind, im: fakeAdapter.im, commitFinal: vi.fn(async () => undefined),
      } }, fakeRepo, fakeCards);
    }
    const h = makeSessionHarness('citation-background');
    if (remote) Object.assign(h.session, { remoteHostId: 'ssh-host' });
    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    const turnOrigin = remote
      ? { kind: 'scheduler' as const, scheduleId: 's', scheduleName: 'daily' }
      : undefined;
    for (const text of ['结果\uE200ci', 'te\uE202turn0search0', '\uE201。']) {
      const previousCalls = stub.replace.mock.calls.length;
      h.emit({ type: 'text', data: { text }, turnOrigin });
      if (kind === 'rich-card') {
        await vi.waitFor(() => expect(stub.replace.mock.calls.length).toBeGreaterThan(previousCalls));
        expect(stub.replace.mock.calls.at(-1)![0]).not.toMatch(/[\uE200-\uE202]|turn0search0/);
      }
    }
    h.emit({ type: 'text', data: {
      text: '结果\uE200cite\uE202turn0search0\uE201。[来源](https://example.com)\uE200cite\uE202unfinished',
      isFinal: true,
    }, turnOrigin });
    h.emit(ending === 'done'
      ? { type: 'done', data: {}, turnOrigin }
      : { type: 'error', data: { message: 'failed', isTerminal: true }, turnOrigin });
    const body = `${remote ? '🤖 自动任务「daily」\n\n' : ''}结果。[来源](https://example.com)`;
    const expected = ending === 'error' ? `${body}\n\n${slackUi.agent.runtimeError('failed')}` : body;
    if (kind === 'rich-card') {
      await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledExactlyOnceWith(expected));
    } else {
      await vi.waitFor(() => expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledExactlyOnceWith(
        'U1', expected, { threadTs: undefined },
      ));
    }
    await runner.disposeAllSessions();
  });

  it.each(['rich-card', 'chunked-text'] as const)('%s 静默的自动任务轮次不回传；请求提醒后只发终稿，失败照发', async (kind) => {
    const silencedRuns = new Set<string>();
    setSilencedRunProbe((runId) => silencedRuns.has(runId));
    try {
      const stub = streamingHandleStub();
      mocks.slackIm.startStreamingText.mockResolvedValue(stub);
      if (kind === 'chunked-text') {
        runner = createTurnRunner({ ...fakeAdapter, output: {
          kind, im: fakeAdapter.im, commitFinal: vi.fn(async () => undefined),
        } }, fakeRepo, fakeCards);
      }
      const h = makeSessionHarness('silent-background');
      runner.attachSessionOutput(h.session, 'U1');
      const origin = (runId: string) =>
        ({ kind: 'scheduler' as const, scheduleId: 's', scheduleName: 'daily', runId });
      const delivered = () => kind === 'rich-card'
        ? stub.finalize.mock.calls.map((call) => (call as unknown[])[0])
        : mocks.slackIm.sendMarkdownText.mock.calls.map((call) => (call as unknown[])[1]);
      const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

      silencedRuns.add('quiet');
      h.emit({ type: 'tool_use', data: { toolName: 'Read', input: { file_path: '/x/a.ts' } }, turnOrigin: origin('quiet') });
      h.emit({ type: 'text', data: { text: '无新变化', isFinal: true }, turnOrigin: origin('quiet') });
      h.emit({ type: 'done', data: {}, turnOrigin: origin('quiet') });
      silencedRuns.delete('quiet');
      await tick();
      expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
      expect(delivered()).toEqual([]);

      silencedRuns.add('notified');
      h.emit({ type: 'tool_use', data: { toolName: 'Read', input: { file_path: '/x/b.ts' } }, turnOrigin: origin('notified') });
      h.emit({ type: 'text', data: { text: '发现新评论', isFinal: true }, turnOrigin: origin('notified') });
      await tick();
      expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
      silencedRuns.delete('notified');
      h.emit({ type: 'done', data: {}, turnOrigin: origin('notified') });
      await vi.waitFor(() => expect(delivered()).toEqual(['🤖 自动任务「daily」\n\n发现新评论']));
      expect(stub.replace).not.toHaveBeenCalled();

      silencedRuns.add('failed');
      h.emit({ type: 'error', data: { message: 'failed', isTerminal: true }, turnOrigin: origin('failed') });
      await vi.waitFor(() => expect(delivered()).toHaveLength(2));
      expect(delivered()[1]).toContain(slackUi.agent.runtimeError('failed'));

      let settle!: (sessionId: string, reason: string) => void;
      mocks.onSilentStopSettled.mockImplementationOnce((_id, cb) => { settle = cb as typeof settle; return vi.fn(); });
      silencedRuns.add('exhausted');
      h.emit({ type: 'text', data: { text: '半截', isFinal: true }, turnOrigin: origin('exhausted') });
      h.emit({ type: 'done', data: { silentStop: true }, turnOrigin: origin('exhausted') });
      settle(h.session.id, 'exhausted');
      await vi.waitFor(() => expect(delivered()).toHaveLength(3));
      expect(delivered()[2]).toContain(slackUi.agent.runtimeError('检测到空响应，自动续跑已暂停。'));
    } finally {
      setSilencedRunProbe(null);
      await runner.disposeAllSessions();
    }
  });

  it('伙伴渠道专线上静默的自动任务轮次照样回传终稿', async () => {
    const silencedRuns = new Set<string>(['quiet']);
    setSilencedRunProbe((runId) => silencedRuns.has(runId));
    try {
      runner = createTurnRunner({ ...fakeAdapter, output: {
        kind: 'chunked-text', im: fakeAdapter.im, commitFinal: vi.fn(async () => undefined),
      } }, fakeRepo, fakeCards);
      const h = makeSessionHarness('silent-lane');
      runner.attachSessionOutput(h.session, 'U1', { attached: false, companionChannel: true });
      const turnOrigin = { kind: 'scheduler' as const, scheduleId: 's', scheduleName: 'daily', runId: 'quiet' };
      h.emit({ type: 'text', data: { text: '今天没有新的重要邮件', isFinal: true }, turnOrigin });
      h.emit({ type: 'done', data: {}, turnOrigin });
      await vi.waitFor(() => expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledExactlyOnceWith(
        'U1', '🤖 自动任务「daily」\n\n今天没有新的重要邮件', { threadTs: undefined },
      ));
    } finally {
      setSilencedRunProbe(null);
      await runner.disposeAllSessions();
    }
  });

  it('excludes only the incoming preparation reservation when switching settled topic routes', () => {
    const h = makeSessionHarness('reserved-topic-switch');
    runner.attachSessionOutput(h.session, 'U1', { attached: true, scopeKey: 'topic-A', replyInputBound: true }, 'other-task');
    vi.mocked(h.session.isTurnRunning).mockImplementation((options) => !options?.excludePreparingSend);
    expect(() => runner.attachSessionOutput(h.session, 'U1', {
      attached: true, scopeKey: 'topic-B', replyInputBound: true,
    }, 'scheduled-followup')).not.toThrow();
    vi.mocked(h.session.isTurnRunning).mockReturnValue(true);
    expect(() => runner.attachSessionOutput(h.session, 'U1', {
      attached: true, scopeKey: 'topic-C', replyInputBound: true,
    }, 'other-task')).toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  });

  it('refuses same-user companion scope restoration while output is active', () => {
    const h = makeSessionHarness('busy-companion');
    runner.attachSessionOutput(h.session, 'U1', { attached: true, scopeKey: 'topic-A', replyInputBound: true }, 'other-task');
    vi.mocked(h.session.isTurnRunning).mockReturnValue(true);
    expect(() => runner.attachSessionOutput(h.session, 'U1', { attached: false, companionChannel: true }, 'scheduled-followup')).toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  });

  it('rejects topic rebinding while the previous callback output is active', () => {
    const h = makeSessionHarness('two-topics');
    runner.attachSessionOutput(h.session, 'U1', { attached: true, scopeKey: 'topic-A', replyInputBound: true }, 'other-task');
    h.emit({ type: 'text', data: { text: 'result A' } });
    expect(() => runner.attachSessionOutput(h.session, 'U1', {
      attached: true, scopeKey: 'topic-B', replyInputBound: true,
    }, 'other-task')).toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  });

  it.each(['attached', 'native', 'companion'].flatMap(routeKind => ['exact', 'other-input', 'missing-input', 'local-wake', 'changed-account'].map(mode => ({ routeKind, mode }))))('binds provider wake output to its original input (%j)', async ({ routeKind, mode }) => {
    activateImAccountBoundary();
    try {
      const notice = vi.fn(async () => {});
      runner = createTurnRunner({ ...fakeAdapter, reportDeliveryFailure: notice,
        im: { ...fakeAdapter.im, getStatus: () => ({ kind: 'connected' as const, appId: 'bot' }) },
        replyFileTransport: () => ({ getBotAppId: () => 'bot', getOwnerOpenId: () => 'owner', sendReplyFile: vi.fn() }),
      }, fakeRepo, fakeCards);
      const h = makeSessionHarness('wake-input');
      const stub = streamingHandleStub();
      mocks.slackIm.startStreamingText.mockResolvedValue(stub);
      const request = { sessionId: h.session.id, clientId: 'input-A' };
      runner.attachSessionOutput(h.session, 'U1', { attached: routeKind === 'attached', nativeChannel: routeKind === 'native', companionChannel: routeKind === 'companion' }, 'other-task');
      runner.attachSessionOutput(h.session, 'U1', { attached: routeKind === 'attached', scopeKey: 'topic-A', replyInputBound: true, replyRequest: request }, 'other-task');
      runner.noteChannelTurnSource(h.session, undefined);
      if (mode === 'changed-account') { deactivateImAccountBoundary(); activateImAccountBoundary(); }
      runner.noteChannelTurnSource(h.session, mode === 'local-wake' ? 'provider-wake-local' : 'provider-wake', mode === 'missing-input' ? undefined : { ...request,
        clientId: mode === 'other-input' ? 'input-B' : request.clientId });
      const lease = readFeishuReplyFileScope({ sessionId: h.session.id, sessionInstanceId: h.session.instanceId });
      if (mode === 'exact') expect(lease).not.toBeNull();
      else expect(lease).toBeNull();
      h.emit({ type: 'text', data: { text: 'wake result', isFinal: true } });
      h.emit({ type: 'done', data: {} });
      if (mode === 'exact') {
        await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledWith('wake result'));
        expect(mocks.slackIm.startStreamingText).toHaveBeenCalledWith('U1', undefined, { threadTs: 'topic-A' });
      } else expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
      if (mode === 'other-input' || mode === 'missing-input') expect(notice).toHaveBeenCalledExactlyOnceWith(h.session.id);
      else expect(notice).not.toHaveBeenCalled();
    } finally { activateImAccountBoundary(); }
  });

  it.each([true, false])('rechecks the recovered WeCom destination before one top-level final (current=%s)', async current => {
    const h = makeSessionHarness('wecom-recovery');
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    runner = createTurnRunner({ ...fakeAdapter, channel: 'wecom' }, fakeRepo, fakeCards);
    const finalRouteCurrent = vi.fn(async () => current);
    const route = { attached: false, companionChannel: true, finalRouteCurrent };
    for (let i = 0; i < 2; i++) runner.attachSessionOutput(h.session, 'U1', route, 'other-task');
    h.emit({ type: 'text', turnScope: 'background', data: { text: 'internal report' } });
    h.emit({ type: 'text', data: { text: 'conclusion', isFinal: true } });
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
    h.emit({ type: 'done', data: {} });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(finalRouteCurrent).toHaveBeenCalledTimes(1));
    if (current) {
      await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledExactlyOnceWith('conclusion'));
      expect(mocks.slackIm.startStreamingText).toHaveBeenCalledExactlyOnceWith('U1', undefined, { activeOnly: true, threadTs: undefined });
    } else expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
  });

  it.each([true, false])('rechecks the recovered iMessage owner-dm destination before relaying text and image attachments (current=%s)', async current => {
    const h = makeSessionHarness('imessage-owner-dm-recovery');
    const commitFinal = vi.fn(async () => undefined);
    runner = createTurnRunner(
      {
        ...fakeAdapter,
        channel: 'imessage',
        output: { kind: 'chunked-text', im: mocks.slackIm as unknown as ChannelIM, commitFinal },
      },
      fakeRepo,
      fakeCards,
    );
    const finalRouteCurrent = vi.fn(async () => current);
    const request = { sessionId: h.session.id, clientId: 'imessage-input-1' };
    const toolImagePath = path.resolve('tool-result.png');
    const markdownImagePath = path.resolve('markdown-result.png');
    mocks.resolveXdtImageUrl.mockReturnValue({ absPath: toolImagePath });
    mocks.materializeLocalMarkdownImages.mockResolvedValueOnce({
      text: '异步任务完成\n\n成品图',
      absPaths: [markdownImagePath],
    });
    const route = { attached: false, replyInputBound: true, replyRequest: request, finalRouteCurrent };
    for (let i = 0; i < 2; i++) runner.attachSessionOutput(h.session, 'iMessage;-;+15551234567', route, 'other-task');
    h.emit({ type: 'text', turnScope: 'background', data: { text: 'internal report' } });
    h.emit({
      type: 'tool_result_full',
      data: { fullText: JSON.stringify({ xdt_image_url: 'xdt-image://tool-result' }) },
    });
    h.emit({
      type: 'text',
      data: { text: '异步任务完成\n\n![成品图](/tmp/markdown-result.png)', isFinal: true },
    });
    h.emit({ type: 'done', data: {} });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(finalRouteCurrent).toHaveBeenCalledTimes(current ? 3 : 1));
    if (current) {
      await vi.waitFor(() => expect(mocks.slackIm.sendFile).toHaveBeenCalledTimes(2));
      expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledExactlyOnceWith(
        'iMessage;-;+15551234567',
        '异步任务完成\n\n成品图',
        { threadTs: undefined },
      );
      expect(mocks.slackIm.sendFile).toHaveBeenNthCalledWith(
        1,
        'iMessage;-;+15551234567',
        toolImagePath,
        undefined,
        { threadTs: undefined },
      );
      expect(mocks.slackIm.sendFile).toHaveBeenNthCalledWith(
        2,
        'iMessage;-;+15551234567',
        markdownImagePath,
        undefined,
        { threadTs: undefined },
      );
    } else {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(mocks.slackIm.sendMarkdownText).not.toHaveBeenCalled();
      expect(mocks.slackIm.sendFile).not.toHaveBeenCalled();
    }
  });

  it.each(['route-changed', 'send-failed'] as const)('stops sending later callback attachments when %s occurs mid-batch', async mode => {
    const h = makeSessionHarness(`imessage-owner-dm-mid-batch-${mode}`);
    runner = createTurnRunner(
      {
        ...fakeAdapter,
        channel: 'imessage',
        output: { kind: 'chunked-text', im: mocks.slackIm as unknown as ChannelIM, commitFinal: vi.fn(async () => undefined) },
      },
      fakeRepo,
      fakeCards,
    );
    let routeValid = true;
    const finalRouteCurrent = vi.fn(async () => routeValid);
    const firstImagePath = path.resolve('first-attachment.png');
    const secondImagePath = path.resolve('second-attachment.png');
    mocks.resolveXdtImageUrl.mockReturnValue({ absPath: firstImagePath });
    mocks.materializeLocalMarkdownImages.mockResolvedValueOnce({
      text: '多图回调',
      absPaths: [secondImagePath],
    });
    mocks.slackIm.sendFile.mockImplementationOnce(async () => {
      if (mode === 'route-changed') {
        routeValid = false;
        return { ok: true, messageId: 'file' };
      }
      return { ok: false, messageId: '' };
    });
    runner.attachSessionOutput(
      h.session,
      'iMessage;-;+15551234567',
      { attached: false, replyInputBound: true, replyRequest: { sessionId: h.session.id, clientId: 'imessage-input-2' }, finalRouteCurrent },
      'other-task',
    );
    h.emit({ type: 'tool_result_full', data: { fullText: JSON.stringify({ xdt_image_url: 'xdt-image://first' }) } });
    h.emit({ type: 'text', data: { text: '多图回调\n\n![第二张](/tmp/second-attachment.png)', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(mocks.slackIm.sendFile).toHaveBeenCalledTimes(1));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(mocks.slackIm.sendFile).toHaveBeenCalledExactlyOnceWith(
      'iMessage;-;+15551234567',
      firstImagePath,
      undefined,
      { threadTs: undefined },
    );
    expect(finalRouteCurrent).toHaveBeenCalledTimes(mode === 'route-changed' ? 3 : 2);
  });

  it.each([false, true])('suppresses literal NO_REPLY sentinel in restored iMessage owner-dm callbacks (withAttachment=%s)', async withAttachment => {
    const h = makeSessionHarness(`imessage-owner-dm-no-reply-${withAttachment}`);
    runner = createTurnRunner(
      {
        ...fakeAdapter,
        channel: 'imessage',
        output: { kind: 'chunked-text', im: mocks.slackIm as unknown as ChannelIM, commitFinal: vi.fn(async () => undefined) },
      },
      fakeRepo,
      fakeCards,
    );
    const finalRouteCurrent = vi.fn(async () => true);
    const imagePath = path.resolve('no-reply-attachment.png');
    if (withAttachment) {
      mocks.resolveXdtImageUrl.mockReturnValue({ absPath: imagePath });
    }
    runner.attachSessionOutput(
      h.session,
      'iMessage;-;+15551234567',
      { attached: false, replyInputBound: true, replyRequest: { sessionId: h.session.id, clientId: 'imessage-input-no-reply' }, finalRouteCurrent },
      'other-task',
    );
    if (withAttachment) {
      h.emit({ type: 'tool_result_full', data: { fullText: JSON.stringify({ xdt_image_url: 'xdt-image://only-file' }) } });
    }
    h.emit({ type: 'text', data: { text: '  NO_REPLY  ', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    if (withAttachment) {
      await vi.waitFor(() => expect(mocks.slackIm.sendFile).toHaveBeenCalledTimes(1));
      expect(mocks.slackIm.sendFile).toHaveBeenCalledExactlyOnceWith(
        'iMessage;-;+15551234567',
        imagePath,
        undefined,
        { threadTs: undefined },
      );
      expect(finalRouteCurrent).toHaveBeenCalledTimes(2);
    } else {
      await vi.waitFor(() => expect(finalRouteCurrent).toHaveBeenCalledTimes(1));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(mocks.slackIm.sendFile).not.toHaveBeenCalled();
    }
    expect(mocks.slackIm.sendMarkdownText).not.toHaveBeenCalled();
  });

  it.each(['**NO_REPLY**', '```\n```'])('suppresses BlueBubbles-formatted empty or NO_REPLY callback text %j', async text => {
    const im = new BlueBubblesIM({} as never, {} as never);
    const sendText = vi.spyOn(im, 'sendText').mockResolvedValue({ messageId: 'text' });
    try {
      const h = makeSessionHarness(`imessage-owner-dm-formatted-${text.length}`);
      runner = createTurnRunner(
        {
          ...fakeAdapter,
          channel: 'imessage',
          im: im as unknown as ChannelIM,
          output: { kind: 'chunked-text', im: im as unknown as ChannelIM, commitFinal: vi.fn(async () => undefined) },
        },
        fakeRepo,
        fakeCards,
      );
      const finalRouteCurrent = vi.fn(async () => true);
      runner.attachSessionOutput(
        h.session,
        'iMessage;-;+15551234567',
        { attached: false, replyInputBound: true, replyRequest: { sessionId: h.session.id, clientId: 'imessage-input-formatted' }, finalRouteCurrent },
        'other-task',
      );
      h.emit({ type: 'text', data: { text, isFinal: true } });
      h.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(finalRouteCurrent).toHaveBeenCalledTimes(1));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(sendText).not.toHaveBeenCalled();
    } finally {
      sendText.mockRestore();
      await im.dispose();
    }
  });

  it('keeps subsequent desktop turns and desktop-initiated callbacks silent on an iMessage owner-dm session', async () => {
    const h = makeSessionHarness('imessage-owner-dm-silent-followup');
    runner = createTurnRunner(
      {
        ...fakeAdapter,
        channel: 'imessage',
        output: { kind: 'chunked-text', im: mocks.slackIm as unknown as ChannelIM, commitFinal: vi.fn(async () => undefined) },
      },
      fakeRepo,
      fakeCards,
    );
    const request = { sessionId: h.session.id, clientId: 'imessage-input-1' };
    runner.attachSessionOutput(
      h.session,
      'iMessage;-;+15551234567',
      { attached: false, replyInputBound: true, replyRequest: request, finalRouteCurrent: async () => true },
      'other-task',
    );
    h.emit({ type: 'text', data: { text: '首次回调结果', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledTimes(1));
    mocks.slackIm.sendMarkdownText.mockClear();
    mocks.slackIm.sendFile.mockClear();
    mocks.resolveXdtImageUrl.mockReturnValue({ absPath: path.resolve('desktop-only.png') });

    runner.noteChannelTurnSource(h.session, undefined);
    h.emit({ type: 'tool_result_full', data: { fullText: JSON.stringify({ xdt_image_url: 'xdt-image://desktop' }) } });
    h.emit({ type: 'text', data: { text: '桌面端新对话', isFinal: true } });
    h.emit({ type: 'done', data: {} });

    runner.noteChannelTurnSource(h.session, 'other-task');
    h.emit({ type: 'tool_result_full', data: { fullText: JSON.stringify({ xdt_image_url: 'xdt-image://desktop-task' }) } });
    h.emit({ type: 'text', data: { text: '桌面端异步回调', isFinal: true } });
    h.emit({ type: 'done', data: {} });

    await new Promise<void>(resolve => setImmediate(resolve));
    expect(mocks.slackIm.sendMarkdownText).not.toHaveBeenCalled();
    expect(mocks.slackIm.sendFile).not.toHaveBeenCalled();
  });

  it('重启后仅恢复输出监听，不新建会话；重复恢复不会重复回复', async () => {
    const h = makeSessionHarness('cold-session');
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    h.emit({ type: 'text', data: { text: '冷启动结果', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledWith('冷启动结果'));
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(mocks.getMaker().createSession).not.toHaveBeenCalled();
  });

  it.each(['progress', 'done', 'cancelled', 'error', 'persisted-result'] as const)(
    'recovers a prior task for a scheduled or relayed turn when history arrives after %s',
    async (stage) => {
      vi.useFakeTimers();
      try {
        runner = createTurnRunner({ ...fakeAdapter, channel: 'feishu' }, fakeRepo, fakeCards);
        const harness = makeSessionHarness('background-plan');
        const handle = streamingHandleStub();
        mocks.slackIm.startStreamingText.mockResolvedValue(handle);
        let resolveHistory!: (rows: AgentHandoffHistoryRow[]) => void;
        mocks.listPlanHistory.mockReturnValueOnce(new Promise(resolve => { resolveHistory = resolve; }));
        const origin = stage === 'done'
          ? undefined
          : { kind: 'scheduler' as const, scheduleId: 's', scheduleName: 'daily' };
        runner.attachSessionOutput(harness.session, 'U1', { attached: Boolean(origin) }, 'other-task');
        const emit = (event: AgentEvent) => harness.emit({ ...event, ...(origin ? { turnOrigin: origin } : {}) });
        const persistedOnly = stage === 'persisted-result';
        const update = persistedOnly
          ? { toolName: 'TaskList', toolUseId: 'live-update', input: {} }
          : { toolName: 'TaskUpdate', toolUseId: 'live-update', input: { taskId: '1', status: 'completed' } };
        emit({ type: 'tool_use', data: update });
        if (!persistedOnly) {
          emit({ type: 'tool_result_full', data: { toolUseId: 'live-update', fullText: 'Updated task #1 status' } });
        }
        const finish = () => {
          if (stage === 'error') emit({ type: 'error', data: { message: 'boom', isTerminal: true } });
          else emit({ type: 'done', data: stage === 'cancelled' ? { cancelled: true } : {} });
        };
        if (stage !== 'progress') finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.listPlanHistory).toHaveBeenCalledExactlyOnceWith(harness.session.id, 1000);
        expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
        const historyRow = (role: 'tool_use' | 'tool_result', toolUseId: string, content: unknown, createdAt: number) =>
          ({ clientId: 'row-' + createdAt, role, toolUseId, content, createdAt, agentMeta: null });
        resolveHistory(persistedOnly ? [
          historyRow('tool_use', 'live-update', update, 3),
          historyRow('tool_result', 'live-update', { tasks: [{ id: '1', subject: '准备环境', status: 'completed' }] }, 4),
        ] : [
          historyRow('tool_use', 'old-create', { toolName: 'TaskCreate', input: { subject: '准备环境' } }, 1),
          historyRow('tool_result', 'old-create', { content: 'Task #1 created successfully: 准备环境' }, 2),
          historyRow('tool_use', 'live-update', update, 3),
        ]);
        await vi.advanceTimersByTimeAsync(0);

        const plan = {
          title: '1/1 · 准备环境',
          items: [{ content: '准备环境', status: 'completed' }],
        };
        if (stage === 'progress') {
          expect(handle.replace).toHaveBeenLastCalledWith(expect.not.stringContaining('准备环境'), { plan });
          finish();
          await vi.advanceTimersByTimeAsync(0);
        } else {
          expect(handle.replace).not.toHaveBeenCalled();
        }
        const finalOptions = stage === 'cancelled' || stage === 'error'
          ? { plan }
          : { process: expect.objectContaining({ plan }) };
        expect(handle.finalize).toHaveBeenCalledExactlyOnceWith(expect.not.stringContaining('准备环境'), finalOptions);
      } finally {
        await runner.disposeAllSessions();
        vi.useRealTimers();
      }
    },
  );

  it.each([false, true])('cold takeover restores scheduler-only topic output (replace runtime: %s)', async (replace) => {
    const old = makeSessionHarness('cold-takeover');
    const route = { attached: true, scopeKey: '300.3' };
    runner.attachSessionOutput(old.session, 'U1', route);
    const h = replace ? makeSessionHarness(old.session.id) : old;
    runner.attachSessionOutput(h.session, 'U1', route);
    if (replace) expect(old.unsubscribe).toHaveBeenCalledTimes(1);
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    old.emit({ type: 'text', data: { text: 'desktop input' } });
    old.emit({ type: 'done', data: {} });
    h.emit({ type: 'text', data: { text: 'cross-session input' } });
    h.emit({ type: 'done', data: {} });
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
    const turnOrigin = { kind: 'scheduler' as const, scheduleId: 's', scheduleName: 'daily' };
    h.emit({ type: 'text', turnOrigin, data: { text: 'scheduled result', isFinal: true } });
    h.emit({ type: 'done', turnOrigin, data: {} });
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledTimes(1));
    expect(stub.finalize).toHaveBeenCalledWith(expect.stringContaining('scheduled result'));
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledExactlyOnceWith('U1', undefined, { threadTs: '300.3' });
    expect(mocks.listPlanHistory).not.toHaveBeenCalled();
    expect(mocks.getMaker().createSession).not.toHaveBeenCalled();
    expect(h.session.setInteractionListener).not.toHaveBeenCalled();
    runner.detachFromSession(h.session.id);
    mocks.slackIm.startStreamingText.mockClear();
    h.emit({ type: 'text', turnOrigin, data: { text: 'after detach' } });
    h.emit({ type: 'done', turnOrigin, data: {} });
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
  });

  async function channelAndIdle(source: 'other-task' | 'desktop' = 'other-task'): Promise<SessionHarness> {
    await runTurn('100.1');
    const h = harnesses.get(sessionIdFor('T1', 'U1', '100.1'))!;
    const initial = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(initial);
    h.emit({ type: 'text', data: { text: '首次回复' } });
    h.emit({ type: 'done' } as AgentEvent);
    await vi.waitFor(() => expect(initial.finalize).toHaveBeenCalledTimes(1));
    mocks.slackIm.startStreamingText.mockClear();
    mocks.slackIm.sendMarkdownText.mockClear();
    runner.attachSessionOutput(h.session, 'U1', undefined, source === 'desktop' ? undefined : source);
    return h;
  }

  it('后台媒体发送仅随已接线的回报轮次存活', async () => {
    const h = await channelAndIdle('desktop');
    let botId = 'bot-1';
    const transport = { getStatus: () => ({ kind: 'connected' as const, appId: 'bot-1' }) };
    const adapter = {
      ...fakeAdapter,
      im: { ...fakeAdapter.im, ...transport },
      replyMediaScopeFor: (laneUserId: string) => ({ im: { getBotId: () => botId } as never, laneUserId }),
    };
    const mediaRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
    const ctx = { sessionId: h.session.id, sessionInstanceId: h.session.instanceId };
    try {
      mediaRunner.attachSessionOutput(h.session, 'g/-100/7', undefined, 'other-task');
      expect(readTelegramReplyMediaScope(ctx)?.laneUserId).toBe('g/-100/7');
      expect(readChannelToolScope(ctx)).toBeNull();
      h.emit({ type: 'done', data: {} });
      expect(readTelegramReplyMediaScope(ctx)).toBeNull();
      mediaRunner.noteChannelTurnSource(h.session, 'provider-wake');
      expect(readTelegramReplyMediaScope(ctx)).not.toBeNull();
      botId = 'replacement-bot';
      expect(readTelegramReplyMediaScope(ctx)).toBeNull();
      mediaRunner.noteChannelTurnSource(h.session, undefined);
      expect(readTelegramReplyMediaScope(ctx)).toBeNull();
      mediaRunner.noteChannelTurnSource(h.session, 'other-task');
    } finally { await mediaRunner.disposeAllSessions(); }
    expect(readTelegramReplyMediaScope(ctx)).toBeNull();
  });

  it('Feishu completion mail grants only a live original-lane attachment lease', async () => {
    const h = await channelAndIdle('desktop');
    let owner = 'owner';
    const sendReplyFile = vi.fn(async (...args: unknown[]) => { void args; return { ok: true, messageId: 'receipt' }; });
    const adapter = {
      ...fakeAdapter,
      im: { ...fakeAdapter.im, getStatus: () => ({ kind: 'connected' as const, appId: 'bot' }) },
      replyFileTransport: () => ({ getBotAppId: () => 'bot', getOwnerOpenId: () => owner, sendReplyFile }),
    };
    const fileRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
    const ctx = { sessionId: h.session.id, sessionInstanceId: h.session.instanceId };
    try {
      fileRunner.attachSessionOutput(h.session, 'g/original', undefined, 'other-task');
      const lease = readFeishuReplyFileScope(ctx)!;
      expect(lease).not.toBeNull(); expect(readChannelToolScope(ctx)).toBeNull();
      expect(readFeishuReplyFileScope({ ...ctx, sessionInstanceId: 'old' })).toBeNull();
      expect(await lease.sendFile('/report.md')).toEqual({ ok: true, messageId: 'receipt' });
      expect(sendReplyFile.mock.calls[0]?.[0]).toBe('g/original');
      owner = 'replacement';
      expect(readFeishuReplyFileScope(ctx)).toBeNull();
      expect(await lease.sendFile('/report.md')).toEqual({ ok: false, reason: 'NO_ACTIVE_FEISHU_SCOPE' });
      owner = 'owner'; h.emit({ type: 'done', data: {} });
      expect(readFeishuReplyFileScope(ctx)).toBeNull();
      fileRunner.noteChannelTurnSource(h.session, undefined);
      expect(readFeishuReplyFileScope(ctx)).toBeNull();
    } finally { await fileRunner.disposeAllSessions(); }
  });

  it.each(['cancel', 'replace-grant', 'dispose'])('keeps an uploading attachment lease revoked after %s and a new turn', async mode => {
    activateImAccountBoundary();
    const h = makeSessionHarness('revoked-file-turn');
    let finishUpload!: () => void;
    const posted = vi.fn();
    const transport = { getBotAppId: () => 'bot', getOwnerOpenId: () => 'owner',
      sendReplyFile: vi.fn(async (_lane: string, _file: string, _root: string, _session: string, _name: string | undefined, isActive: () => boolean) => {
        await new Promise<void>(resolve => { finishUpload = resolve; });
        if (!isActive()) return { ok: false, reason: 'NO_ACTIVE_FEISHU_SCOPE' };
        posted();
        return { ok: true, messageId: 'receipt' };
      }) };
    const fileRunner = createTurnRunner({ ...fakeAdapter,
      im: { ...fakeAdapter.im, getStatus: () => ({ kind: 'connected' as const, appId: 'bot' }) },
      replyFileTransport: () => transport,
    }, fakeRepo, fakeCards);
    const ctx = { sessionId: h.session.id, sessionInstanceId: h.session.instanceId };
    try {
      fileRunner.attachSessionOutput(h.session, 'g/original', undefined, 'other-task');
      const oldLease = readFeishuReplyFileScope(ctx)!;
      const sending = oldLease.sendFile('/report.md');
      if (mode === 'cancel') fileRunner.noteChannelTurnSource(h.session, undefined);
      if (mode === 'dispose') await fileRunner.disposeAllSessions();
      fileRunner.attachSessionOutput(h.session, 'g/original', undefined, 'other-task');
      const currentLease = readFeishuReplyFileScope(ctx)!;
      expect(currentLease).not.toBeNull();
      finishUpload();
      expect(await sending).toMatchObject({ ok: false });
      expect(await oldLease.sendFile('/old.md')).toMatchObject({ ok: false });
      expect(posted).not.toHaveBeenCalled();
      const currentSend = currentLease.sendFile('/current.md');
      finishUpload();
      expect(await currentSend).toMatchObject({ ok: true });
      expect(posted).toHaveBeenCalledTimes(1);
    } finally { await fileRunner.disposeAllSessions(); }
  });

  it.each([{ replace: false, companion: false }, { replace: true, companion: false }, { replace: false, companion: true }, { replace: true, companion: true }])('restores channel output after an input-bound callback (%j)', async ({ replace, companion }) => {
    activateImAccountBoundary();
    const old = makeSessionHarness('native-topic-transition');
    const transport = { getBotAppId: () => 'bot', getOwnerOpenId: () => 'owner',
      sendReplyFile: vi.fn(async () => ({ ok: true, messageId: 'receipt' })) };
    const fileRunner = createTurnRunner({ ...fakeAdapter,
      im: { ...fakeAdapter.im, getStatus: () => ({ kind: 'connected' as const, appId: 'bot' }) },
      replyFileTransport: () => transport,
    }, fakeRepo, fakeCards);
    const topic = 'feishu-topic:om_root:omt_topic:oc_chat';
    try {
      fileRunner.attachSessionOutput(old.session, 'owner', { attached: false, scopeKey: topic,
        replyInputBound: true, replyRequest: { sessionId: old.session.id, clientId: 'input' } }, 'other-task');
      expect(readFeishuReplyFileScope({ sessionId: old.session.id, sessionInstanceId: old.session.instanceId })).not.toBeNull();
      fileRunner.noteChannelTurnSource(old.session, undefined);
      const h = replace ? makeSessionHarness(old.session.id) : old;
      const destination = companion ? 'g/original' : topic;
      fileRunner.attachSessionOutput(h.session, destination, { attached: false, nativeChannel: !companion, companionChannel: companion }, 'scheduled-followup');
      const lease = readFeishuReplyFileScope({ sessionId: h.session.id, sessionInstanceId: h.session.instanceId });
      expect(lease).not.toBeNull();
      expect(await lease!.sendFile('/report.md')).toMatchObject({ ok: true });
      expect(transport.sendReplyFile).toHaveBeenCalledWith(destination, expect.anything(), expect.anything(), expect.anything(), undefined, expect.anything(), undefined);
      const stub = streamingHandleStub();
      mocks.slackIm.startStreamingText.mockResolvedValue(stub);
      h.emit({ type: 'text', data: { text: 'legacy result', isFinal: true } });
      h.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledWith('legacy result'));
      expect(mocks.slackIm.startStreamingText).toHaveBeenCalledWith(destination, undefined, { threadTs: undefined });
    } finally { await fileRunner.disposeAllSessions(); }
  });

  it.each(['native', 'attached', 'companion'])('suppresses cached %s scheduler output until a new verified route is attached', async routeKind => {
    const h = await channelAndIdle('desktop');
    runner.attachSessionOutput(h.session, 'U1', { attached: routeKind === 'attached', nativeChannel: routeKind === 'native', companionChannel: routeKind === 'companion' }, 'other-task');
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    runner.noteChannelTurnSource(h.session, 'local-only');
    h.emit({ type: 'text', data: { text: 'local result', isFinal: true },
      turnOrigin: { kind: 'scheduler', scheduleId: 'legacy', scheduleName: 'legacy', runId: 'run' } });
    h.emit({ type: 'done', data: {} });
    runner.noteChannelTurnSource(h.session, 'provider-wake');
    h.emit({ type: 'text', data: { text: 'local continuation', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
    runner.attachSessionOutput(h.session, 'U1', { attached: false, nativeChannel: true }, 'other-task');
    h.emit({ type: 'text', data: { text: 'verified route', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledExactlyOnceWith('verified route'));
  });

  it('桌面输入发起的轮次不回传，下一次其它任务来信仍回传', async () => {
    const h = await channelAndIdle('desktop');
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    h.emit({ type: 'tool_use', data: { toolName: 'Read', input: { file_path: '/x/a.ts' } } });
    h.emit({ type: 'text', data: { text: '桌面里的回复', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();

    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    h.emit({ type: 'text', data: { text: '来信结果', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledExactlyOnceWith('来信结果'));

    h.emit({ type: 'text', data: { text: '又一条桌面回复', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['自动任务', { kind: 'scheduler', scheduleId: 's1', scheduleName: '检查进度' }],
    ['其它任务消息触发的轮次', undefined],
  ] as const)('%s 的结果回到原聊天，不要求先接管', async (_name, turnOrigin) => {
    const h = await channelAndIdle();
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    h.emit({ type: 'text', data: { text: '处理结果', isFinal: true }, turnOrigin });
    h.emit({ type: 'done', data: {}, turnOrigin });
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledTimes(1));
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledTimes(1);
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledWith('U1', undefined, { threadTs: '100.1' });
    expect(stub.finalize).toHaveBeenCalledWith(turnOrigin ? '🤖 自动任务「检查进度」\n\n处理结果' : '处理结果');
  });

  it('delivers a late question answer only to the originating Telegram account and topic', async () => {
    let appId = 'bot-1';
    runner = createTurnRunner({ ...fakeAdapter, channel: 'telegram',
      im: { ...fakeAdapter.im, getStatus: () => ({ kind: 'connected', appId }) },
      replyMediaScopeFor: laneUserId => ({ laneUserId, im: { getBotId: () => appId } as never }),
    }, fakeRepo, fakeCards);
    const h = await channelAndIdle('desktop');
    const origin = h.send.mock.calls[0][1].origin;
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    const emitReply = () => {
      h.emit({ type: 'text', data: { text: 'answer result', isFinal: true } });
      h.emit({ type: 'done', data: {} });
    };
    activateTelegramQuestionReply(origin, h.session);
    expect(readTelegramReplyMediaScope({ sessionId: h.session.id, sessionInstanceId: h.session.instanceId }))
      .toMatchObject({ requesterIsOwner: false });
    emitReply();
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledExactlyOnceWith('answer result'));
    appId = 'replacement-bot';
    activateTelegramQuestionReply(origin, h.session);
    emitReply();
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledExactlyOnceWith('U1', undefined, { threadTs: '100.1' });
  });

  it('Agent 自己唤醒的轮次(后台任务完成)回到原聊天，子代理与桌面轮次仍不回传', async () => {
    const h = await channelAndIdle('desktop');
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    h.emit({ type: 'text', data: { text: '子代理内部' }, agentMeta: { parentUuid: 'toolu_1' } });
    runner.noteChannelTurnSource(h.session, 'provider-wake');
    h.emit({ type: 'text', data: { text: '子代理内部' }, agentMeta: { parentUuid: 'toolu_1' } });
    h.emit({ type: 'tool_use', data: { toolName: 'Read', input: { file_path: '/x/a.ts' } } });
    h.emit({ type: 'text', data: { text: '最终报告', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledExactlyOnceWith('最终报告'));
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledExactlyOnceWith('U1', undefined, { threadTs: '100.1' });

    runner.noteChannelTurnSource(h.session, 'provider-wake-local');
    h.emit({ type: 'text', data: { text: '桌面里的回复', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledTimes(1);
  });

  it('IM 轮次仍在进行时不另开后台回传，也不把标记留给下一轮', async () => {
    await runTurn('100.1');
    const h = harnesses.get(sessionIdFor('T1', 'U1', '100.1'))!;
    const initial = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(initial);
    runner.noteChannelTurnSource(h.session, 'provider-wake');
    h.emit({ type: 'text', data: { text: 'IM 回复', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(initial.finalize).toHaveBeenCalledExactlyOnceWith('IM 回复'));
    mocks.slackIm.startStreamingText.mockClear();
    h.emit({ type: 'text', data: { text: '桌面里的回复', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
  });

  it('接管(/ctr)的桌面任务仍只转播自动任务，不回传 Agent 自己唤醒的轮次', async () => {
    const h = await channelAndIdle('desktop');
    runner.attachSessionOutput(h.session, 'U1', { attached: true, scopeKey: '100.1' });
    runner.noteChannelTurnSource(h.session, 'provider-wake');
    h.emit({ type: 'text', data: { text: '后台结果', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
  });

  it('子代理及旧轮次的后台事件不回传，也不提前结束当前回复', async () => {
    const h = await channelAndIdle();
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    for (const scope of [{ agentMeta: { parentUuid: 'child' } }, { turnScope: 'background' as const }]) {
      h.emit({ type: 'text', data: { text: '内部内容' }, ...scope });
      h.emit({ type: 'done', data: {}, ...scope });
    }
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
    h.emit({ type: 'text', data: { text: '公开结果' } });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledWith('公开结果'));
  });

  it('纯文本渠道仅在收口时通过适配器回传结果', async () => {
    const commitFinal = vi.fn(async () => undefined);
    runner = createTurnRunner({
      ...fakeAdapter,
      channel: 'wechat',
      output: { kind: 'chunked-text', im: fakeAdapter.im, commitFinal },
    }, fakeRepo, fakeCards);
    await runTurn('100.1');
    const h = harnesses.get(sessionIdFor('T1', 'U1', '100.1'))!;
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(commitFinal).toHaveBeenCalledTimes(1));
    mocks.slackIm.sendMarkdownText.mockClear();
    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    h.emit({ type: 'text', data: { text: '后台结果', isFinal: true } });
    expect(mocks.slackIm.sendMarkdownText).not.toHaveBeenCalled();
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledWith('U1', '后台结果', { threadTs: '100.1' }));
    expect(commitFinal).toHaveBeenCalledTimes(1);
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
  });

  it('断开渠道后丢弃迟到的消息句柄，避免继续回传', async () => {
    const h = await channelAndIdle();
    const stub = streamingHandleStub();
    let resolveHandle!: (handle: ReturnType<typeof streamingHandleStub>) => void;
    mocks.slackIm.startStreamingText.mockReturnValue(new Promise((resolve) => { resolveHandle = resolve; }));
    h.emit({ type: 'text', data: { text: '结果' } });
    h.emit({ type: 'done', data: {} });
    await runner.disposeAllSessions();
    resolveHandle(stub);
    await vi.waitFor(() => expect(stub.close).toHaveBeenCalled());
    expect(stub.finalize).not.toHaveBeenCalled();
    expect(stub.replace).not.toHaveBeenCalled();
  });

  it('空输出不发送，发送失败不会留下未处理的 rejection', async () => {
    const h = await channelAndIdle();
    h.emit({ type: 'status', data: { isRunning: true } });
    h.emit({ type: 'session_id', data: { sessionId: 'sdk' } });
    h.emit({ type: 'done', data: {} });
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
    mocks.slackIm.startStreamingText.mockRejectedValue(new Error('offline'));
    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    h.emit({ type: 'text', data: { text: '结果' } });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('transpond finalize failed')));
  });

  it.each([
    ['wechat', 'DELIVERY_UNKNOWN', 0],
    ['wechat', 'SEND_REJECTED', 2],
    ['slack', 'DELIVERY_UNKNOWN', 2],
  ] as const)('reports both %s background failures but skips only recorded receipt warnings (%s)', async (channel, code, warnings) => {
    const notice = vi.fn(async () => {});
    runner = createTurnRunner({
      ...fakeAdapter,
      channel,
      output: { kind: 'chunked-text', im: fakeAdapter.im, commitFinal: vi.fn() },
      reportDeliveryFailure: notice,
    }, fakeRepo, fakeCards);
    for (const sessionId of ['first-receipt', 'second-receipt']) {
      const harness = makeSessionHarness(sessionId);
      mocks.slackIm.sendMarkdownText.mockRejectedValueOnce(Object.assign(new Error('send failed'), { code }));
      runner.attachSessionOutput(harness.session, 'U1', undefined, 'other-task');
      harness.emit({ type: 'text', data: { text: 'result', isFinal: true } });
      harness.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(notice).toHaveBeenCalledWith(sessionId));
    }
    expect(notice).toHaveBeenCalledTimes(2);
    const failures = mocks.logger.warn.mock.calls.filter(([message]) => String(message).includes('transpond finalize failed'));
    expect(failures).toHaveLength(warnings);
  });

  it('records an unconfirmed background delivery once on the original task', async () => {
    const notice = vi.fn(async () => {});
    runner = createTurnRunner({ ...fakeAdapter, reportDeliveryFailure: notice }, fakeRepo, fakeCards);
    const h = makeSessionHarness('unconfirmed-output');
    mocks.slackIm.startStreamingText.mockRejectedValue(new Error('receipt unavailable'));
    runner.attachSessionOutput(h.session, 'U1', undefined, 'other-task');
    h.emit({ type: 'text', data: { text: 'result' } });
    h.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(notice).toHaveBeenCalledExactlyOnceWith(h.session.id));
    h.emit({ type: 'done', data: {} });
    expect(notice).toHaveBeenCalledTimes(1);
    expect(mocks.slackIm.sendMarkdownText).not.toHaveBeenCalled();
  });
});

describe('turnRunner 自动任务转播(scheduler turn → 远程控制 thread)', () => {
  async function attachAndIdle(): Promise<SessionHarness> {
    mocks.bindingGet.mockImplementation(
      (id: { scopeKey?: string }) => (id.scopeKey === '300.3' ? 'desktop-sess-1' : null),
    );
    mocks.dbSelect.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: async () => [
            {
              id: 'desktop-sess-1',
              status: 'active',
              agentKind: 'cc',
              workingDir: '/tmp/desktop-wd',
              model: 'claude-opus-4-7',
              effort: 'xhigh',
              permissionMode: 'auto',
              fastMode: false,
              sdkSessionId: 'sdk-1',
              title: 'T',
            },
          ],
        }),
      }),
    });
    await runTurn('300.3');
    const h = harnesses.get('desktop-sess-1')!;
    h.emit({ type: 'done' } as AgentEvent);
    mocks.slackIm.startStreamingText.mockClear();
    return h;
  }

  const schedulerOrigin = { kind: 'scheduler', scheduleId: 's1', scheduleName: 'PR #118 跟进' };
  const withOrigin = (e: Partial<AgentEvent>): AgentEvent =>
    ({ ...e, turnOrigin: schedulerOrigin }) as AgentEvent;

  it.each(['silent', 'notify'] as const)('uses the settled %s decision for a previously quiet personal relay', async (mode) => {
    const handle = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(handle);
    const session = await attachAndIdle();
    const sessionId = 'desktop-sess-1';
    const registry = createTurnNotificationRegistry({ isProjectKeyMuted: () => true });
    setTurnSilenceProbe(id => registry.isSilenced(id));
    try {
      registry.beginTurn(sessionId, { mode: 'notify', projectKey: 'local:/tmp/desktop-wd' });
      session.emit(withOrigin({ type: 'text', data: { text: 'scheduled result', isFinal: true } }));
      expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
      if (mode === 'notify') registry.setMode(sessionId, 'notify');
      const completion = withOrigin({ type: 'done', data: {} });
      stampTurnCompletionPolicy(registry, sessionId, completion);
      registry.settleTurn(sessionId, 'done');
      session.emit(completion);
      if (mode === 'notify') {
        await vi.waitFor(() => expect(handle.finalize).toHaveBeenCalledWith(expect.stringContaining('scheduled result')));
      } else {
        expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
      }
    } finally {
      setTurnSilenceProbe(null);
    }
  });

  it('delivers background image components as chunked-text attachments', async () => {
    const previousOutput = fakeAdapter.output;
    fakeAdapter.output = {
      kind: 'chunked-text', im: mocks.slackIm as unknown as ChannelIM, commitFinal: vi.fn(async () => undefined),
    };
    await runner.disposeAllSessions();
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
    try {
      const h = await attachAndIdle();
      const imagePath = path.join('/tmp', 'desktop-wd', 'chart.png');
      const managedPath = path.join('/tmp', 'test-media', 'chart.png');
      mocks.materializeLocalMarkdownImages.mockResolvedValue({ text: 'Chart', absPaths: [managedPath] });
      const source = '```cindy-ui\n' + JSON.stringify({
        version: 1, seq: 1, op: 'create', id: 'image', kind: 'image', props: { src: imagePath, alt: 'Chart' },
      }) + '\n```';
      h.emit(withOrigin({ type: 'text', data: { text: source, isFinal: true } }));
      h.emit(withOrigin({ type: 'done', data: {} }));
      await vi.waitFor(() => expect(mocks.slackIm.sendFile).toHaveBeenCalledWith(
        'U1', managedPath, undefined, { threadTs: '300.3' },
      ));
      expect(mocks.materializeLocalMarkdownImages).toHaveBeenCalledWith(expect.objectContaining({
        text: `![Chart](<${imagePath}>)`,
      }));
      expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledWith(
        'U1', expect.stringContaining('Chart'), { threadTs: '300.3' },
      );
    } finally {
      await runner.disposeAllSessions();
      fakeAdapter.output = previousOutput;
    }
  });

  it.each(['rich-card', 'chunked-text'] as const)('projects background rich answers for %s', async (kind) => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    const previousOutput = fakeAdapter.output;
    if (kind === 'chunked-text') fakeAdapter.output = {
      kind: 'chunked-text', im: mocks.slackIm as unknown as ChannelIM, commitFinal: vi.fn(async () => undefined),
    };
    await runner.disposeAllSessions();
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
    try {
      const h = await attachAndIdle();
      const source = '```cindy-ui\n' + JSON.stringify({
        version: 1, seq: 1, op: 'create', id: 'result', kind: 'text', props: { text: 'Readable background result' },
      }) + '\n```';
      h.emit(withOrigin({ type: 'text', data: { text: '```cindy-ui\n{"version":', isFinal: false } }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(JSON.stringify(stub.replace.mock.calls)).not.toContain('cindy-ui');
      h.emit(withOrigin({ type: 'text', data: { text: source, isFinal: true } }));
      if (kind === 'rich-card') {
        await vi.waitFor(() => expect(stub.replace).toHaveBeenCalledWith(expect.stringContaining('Readable background result')));
      }
      h.emit(withOrigin({ type: 'done', data: {} }));
      await vi.waitFor(() => {
        const text = kind === 'chunked-text' ? mocks.slackIm.sendMarkdownText.mock.calls.at(-1)?.[1]
          : stub.finalize.mock.calls.at(-1)?.[0];
        expect(text).toContain('Readable background result');
        expect(text).not.toContain('cindy-ui');
        expect(text).not.toContain('"op"');
      });
    } finally {
      await runner.disposeAllSessions();
      fakeAdapter.output = previousOutput;
    }
  });

  it('successful background work without a reply removes the progress card and its title', async () => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    const h = await attachAndIdle();
    h.emit(withOrigin({ type: 'tool_use', data: { toolName: 'Read', input: { file_path: '/x/a.ts' } } }));
    await vi.waitFor(() => expect(mocks.slackIm.startStreamingText).toHaveBeenCalledTimes(1));
    h.emit(withOrigin({ type: 'done', data: {} }));
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledExactlyOnceWith(''));
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledTimes(1);
  });

  it('successful Feishu background work with only a plan keeps the structured plan in the final', async () => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    runner = createTurnRunner({ ...fakeAdapter, channel: 'feishu' }, fakeRepo, fakeCards);
    const h = await attachAndIdle();
    h.emit(withOrigin({
      type: 'tool_use',
      data: { toolName: 'TaskCreate', toolUseId: 'task-create-1', input: { subject: '计划步骤' } },
    }));
    h.emit(withOrigin({
      type: 'tool_result_full',
      data: { toolUseId: 'task-create-1', fullText: 'Task #1 created successfully: 计划步骤' },
    }));
    await vi.waitFor(() => expect(mocks.slackIm.startStreamingText).toHaveBeenCalledTimes(1));
    h.emit(withOrigin({ type: 'done', data: {} }));
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalled());
    expect(stub.finalize).toHaveBeenCalledWith(expect.stringContaining('🤖 自动任务'), expect.objectContaining({
      process: expect.objectContaining({
        plan: expect.objectContaining({ items: [{ content: '计划步骤', status: 'pending' }] }),
      }),
    }));
  });

  it('successful chunked-text background work with only a plan keeps the checklist', async () => {
    const previousOutput = fakeAdapter.output;
    fakeAdapter.output = {
      kind: 'chunked-text',
      im: mocks.slackIm as unknown as ChannelIM,
      commitFinal: vi.fn(async () => undefined),
    };
    await runner.disposeAllSessions();
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
    try {
      const h = await attachAndIdle();
      h.emit(withOrigin({
        type: 'tool_use',
        data: { toolName: 'update_plan', toolUseId: 'plan:chunk', input: { plan: [{ step: '计划步骤', status: 'in_progress' }] } },
      }));
      h.emit(withOrigin({ type: 'done', data: {} }));
      await vi.waitFor(() => expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledWith(
        'U1', expect.stringContaining('计划步骤'), { threadTs: '300.3' },
      ));
      const sent = String(mocks.slackIm.sendMarkdownText.mock.calls.at(-1)?.[1] ?? '');
      expect(sent.indexOf('🤖 自动任务')).toBeLessThan(sent.indexOf('计划步骤'));
    } finally {
      await runner.disposeAllSessions();
      fakeAdapter.output = previousOutput;
    }
  });

  it('does not forward child output or settle on a child terminal during scheduled turns', async () => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    const h = await attachAndIdle();
    const child = { parentUuid: 'toolu_scheduled_child' };
    h.emit(withOrigin({ type: 'text', data: { text: 'internal report', isFinal: true }, agentMeta: child }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
    h.emit(withOrigin({ type: 'text', data: { text: 'public result', isFinal: true } }));
    await vi.waitFor(() => expect(stub.replace).toHaveBeenCalled());
    h.emit(withOrigin({ type: 'done', data: {}, agentMeta: child }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stub.finalize).not.toHaveBeenCalled();
    h.emit(withOrigin({ type: 'done', data: {} }));
    await vi.waitFor(() => expect(stub.finalize).toHaveBeenCalledWith(expect.stringContaining('public result')));
    expect(JSON.stringify(stub.replace.mock.calls)).not.toContain('internal report');
  });

  it('scheduler stray 事件 → 在接管 thread 开转播卡,带任务名 + 步骤 + 流式结果', async () => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    const h = await attachAndIdle();

    h.emit(withOrigin({ type: 'tool_use', data: { toolName: 'Read', input: { file_path: '/x/a.ts' } } }));
    h.emit(withOrigin({ type: 'text', data: { text: '检查完毕,无新变化', isFinal: true } }));

    await vi.waitFor(() => {
      expect(mocks.slackIm.startStreamingText).toHaveBeenCalledWith('U1', undefined, {
        threadTs: '300.3',
      });
      const lastReplace = stub.replace.mock.calls.at(-1)?.[0] as string;
      expect(lastReplace).toContain('🤖 自动任务「PR #118 跟进」');
      expect(lastReplace).toContain('读取 a.ts');
      expect(lastReplace).toContain('检查完毕,无新变化');
    });

    h.emit(withOrigin({ type: 'done', data: {}, turnContinuationId: 1 }));
    await new Promise((r) => setTimeout(r, 10));
    expect(stub.finalize).not.toHaveBeenCalled();

    h.emit(withOrigin({ type: 'text', data: { text: '\n续跑后最终结果', isFinal: false } }));
    h.emit(withOrigin({ type: 'done', data: {} }));
    await vi.waitFor(() => {
      const finalBody = (stub.finalize.mock.calls.at(-1) as unknown[] | undefined)?.[0] as string;
      expect(finalBody).toContain('🤖 自动任务「PR #118 跟进」');
      expect(finalBody).toContain('检查完毕,无新变化');
      expect(finalBody).toContain('续跑后最终结果');
      expect(finalBody).not.toContain('工作中');
    });
  });

  it('scheduler 转播卡的头部同样带出 tok/s, status 本身不开卡', async () => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    const h = await attachAndIdle();
    const status = (rate: number, isRunning = true): AgentEvent =>
      withOrigin({
        type: 'status',
        data: {
          status: isRunning ? 'Running' : 'Done',
          isRunning,
          tokenSpeed: { rate, average: rate, tokens: 300, elapsedMs: 3_000, streaming: isRunning },
        },
      });
    const lastReplace = (): string => String(stub.replace.mock.calls.at(-1)?.[0] ?? '');

    h.emit(status(80));
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();

    h.emit(withOrigin({ type: 'tool_use', data: { toolName: 'Read', input: { file_path: '/x/a.ts' } } }));
    h.emit(withOrigin({ type: 'text', data: { text: '检查中', isFinal: false } }));
    await vi.waitFor(() => {
      expect(lastReplace()).toContain('· 80 tok/s');
      expect(lastReplace()).toContain('读取 a.ts');
    });

    h.emit(status(97.6));
    h.emit(withOrigin({ type: 'text', data: { text: '…', isFinal: false } }));
    await vi.waitFor(() => expect(lastReplace()).toContain('· 98 tok/s'));

    h.emit(withOrigin({ type: 'done', data: {} }));
    await vi.waitFor(() => {
      const finalBody = (stub.finalize.mock.calls.at(-1) as unknown[] | undefined)?.[0] as string;
      expect(finalBody).toContain('检查中');
      expect(finalBody).not.toContain('tok/s');
    });
  });

  it('开卡前的读数遇到 isRunning=false 即作废, 不带进转播卡', async () => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    const h = await attachAndIdle();
    const speed = { rate: 120, average: 120, tokens: 300, elapsedMs: 3_000, streaming: true };
    h.emit(withOrigin({ type: 'status', data: { status: 'Running', isRunning: true, tokenSpeed: speed } }));
    h.emit(withOrigin({ type: 'status', data: { status: 'Done', isRunning: false, tokenSpeed: speed } }));

    h.emit(withOrigin({ type: 'tool_use', data: { toolName: 'Read', input: { file_path: '/x/a.ts' } } }));
    h.emit(withOrigin({ type: 'text', data: { text: '检查中', isFinal: false } }));
    await vi.waitFor(() => {
      const lastReplace = String(stub.replace.mock.calls.at(-1)?.[0] ?? '');
      expect(lastReplace).toContain('读取 a.ts');
      expect(lastReplace).not.toContain('tok/s');
    });
  });

  it('非 scheduler 的 stray(desktop 自发 turn,无 turnOrigin)→ 不转播', async () => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    const h = await attachAndIdle();

    h.emit({ type: 'text', data: { text: 'desktop 自发', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done' } as AgentEvent);

    await new Promise((r) => setTimeout(r, 20));
    expect(mocks.slackIm.startStreamingText).not.toHaveBeenCalled();
    expect(stub.replace).not.toHaveBeenCalled();
  });

  it('可重试 error(willRetry,非终止)不收口转播卡;后随 done 才收口(单卡,不开第二张)', async () => {
    const stub = streamingHandleStub();
    mocks.slackIm.startStreamingText.mockResolvedValue(stub);
    const h = await attachAndIdle();

    h.emit(withOrigin({ type: 'tool_use', data: { toolName: 'Read', input: { file_path: '/x/a.ts' } } }));
    h.emit(withOrigin({ type: 'error', data: { message: 'transient 502', willRetry: true } }));
    await vi.waitFor(() => {
      expect(mocks.slackIm.startStreamingText).toHaveBeenCalledTimes(1);
    });
    expect(stub.finalize).not.toHaveBeenCalled();

    h.emit(withOrigin({ type: 'text', data: { text: '重试后成功', isFinal: true } }));
    h.emit(withOrigin({ type: 'done', data: {} }));
    await vi.waitFor(() => {
      expect(stub.finalize).toHaveBeenCalledTimes(1);
    });
    expect(mocks.slackIm.startStreamingText).toHaveBeenCalledTimes(1);
    const finalBody = (stub.finalize.mock.calls.at(-1) as unknown[] | undefined)?.[0] as string;
    expect(finalBody).toContain('重试后成功');
  });
});

describe('notification replies reuse the originating session without takeover', () => {
  it('cold-opens a shared session on its saved execution computer', async () => {
    mocks.dbSelect.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{
      ...rowFor('original-session'), status: 'active', agentDeviceId: 'share:owner', providerId: 'remote-provider', sdkSessionId: 'remote-sdk',
    }] }) }) });
    mocks.readRemoteRoute.mockResolvedValue({ provider: { name: 'Shared provider' } });
    await reply('shared-thread');
    expect(mocks.getMaker().createSession).toHaveBeenCalledWith(expect.objectContaining({
      agentDeviceId: 'share:owner', providerId: 'remote-provider', resumeSessionId: 'remote-sdk',
    }));
    expect(mocks.readRemoteRoute).toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: 'share:owner', providerId: 'remote-provider' }));
  });
  function origin(status = 'active') {
    mocks.dbSelect.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{
      ...rowFor('original-session'), sdkSessionId: 'original-sdk-session', status,
    }] }) }) });
  }
  const reply = (scopeKey: string) => runner.runAgentTurn({
    notificationSessionId: 'original-session', botContextId: 'T1', userId: 'U1',
    userMessageId: `reply-${scopeKey}`, text: 'continue', attachments: [], scopeKey,
  });

  it('resumes the original SDK session without changing bindings or moving desktop interactions', async () => {
    origin();
    await reply('om_notification_a');
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    expect(mocks.bindingGet).not.toHaveBeenCalled();
    expect(mocks.takePendingInteractionsForSession).not.toHaveBeenCalled();
    expect(mocks.getMaker().createSession).toHaveBeenCalledWith(expect.objectContaining({
      id: 'original-session', resumeSessionId: 'original-sdk-session', vendorOptions: undefined,
    }));
    expect(harnesses.get('original-session')!.send).toHaveBeenCalledTimes(1);
  });

  it('queues different topics on the same session and sends each final result to its own root', async () => {
    origin();
    await reply('om_notification_a');
    await reply('om_notification_b');
    const h = harnesses.get('original-session')!;
    expect(h.send).toHaveBeenCalledTimes(1);
    h.emit({ type: 'text', data: { text: 'first' } } as AgentEvent);
    await vi.waitFor(() => expect(mocks.slackIm.startStreamingText).toHaveBeenCalledWith('U1', undefined, { threadTs: 'om_notification_a' }));
    h.emit({ type: 'done' } as AgentEvent);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    h.emit({ type: 'text', data: { text: 'second' } } as AgentEvent);
    await vi.waitFor(() => expect(mocks.slackIm.startStreamingText).toHaveBeenCalledWith('U1', undefined, { threadTs: 'om_notification_b' }));
    h.emit({ type: 'done' } as AgentEvent);
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
  });

  it('revalidates a queued reply before invoking the original session', async () => {
    origin();
    await reply('om_notification_a');
    const revalidateNotificationReply = vi.fn(async () => { throw new Error('bot changed'); });
    await runner.runAgentTurn({
      notificationSessionId: 'original-session', revalidateNotificationReply,
      botContextId: 'T1', userId: 'U1', userMessageId: 'reply-b',
      text: 'continue', attachments: [], scopeKey: 'om_notification_b',
    });
    expect(revalidateNotificationReply).not.toHaveBeenCalled();
    const h = harnesses.get('original-session')!;
    h.emit({ type: 'done' } as AgentEvent);
    await vi.waitFor(() => expect(revalidateNotificationReply).toHaveBeenCalledTimes(1));
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
  });

  it('discards queued account-closure errors without sending through the replacement account', async () => {
    origin();
    await reply('om_notification_a');
    await runner.runAgentTurn({
      notificationSessionId: 'original-session',
      revalidateNotificationReply: async () => { throw new ImAccountScopeClosedError(); },
      botContextId: 'T1', userId: 'U1', userMessageId: 'reply-stale',
      text: 'continue', attachments: [], scopeKey: 'om_notification_b',
    });
    mocks.slackIm.sendText.mockClear();
    const h = harnesses.get('original-session')!;
    h.emit({ type: 'done' } as AgentEvent);
    await vi.waitFor(() => expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('dispatchQueuedSend threw (queued path): [IM_NOT_READY]'),
    ));
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(mocks.slackIm.sendText).not.toHaveBeenCalledWith(
      'U1', expect.anything(), expect.objectContaining({ threadTs: 'om_notification_b' }),
    );
    expect(mocks.slackIm.removeMessageReaction.mock.calls.some(([id]) => id === 'reply-stale')).toBe(false);
  });

  it('stopping a queued topic never aborts the active turn from another topic', async () => {
    origin();
    await reply('om_notification_a');
    await reply('om_notification_b');
    const h = harnesses.get('original-session')!;
    await expect(runner.stopActiveTurn({
      notificationSessionId: 'original-session', botContextId: 'T1', userId: 'U1', scopeKey: 'om_notification_b',
    })).resolves.toEqual({ stopped: true, droppedQueued: 1 });
    expect(h.session.abort).not.toHaveBeenCalled();
    h.emit({ type: 'done' } as AgentEvent);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('rejects an archived origin rather than creating another session', async () => {
    origin('archived');
    await expect(reply('om_notification_a')).rejects.toThrow('Notification target session is unavailable');
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    expect(harnesses.size).toBe(0);
  });
});

describe('mirroring desktop local turns to a personal WeChat peer', () => {
  let wechatRunner: ImTurnRunner;
  const commitFinal = vi.fn(async (_output: unknown) => undefined);

  beforeEach(() => {
    commitFinal.mockClear();
    wechatRunner = createTurnRunner({
      ...fakeAdapter,
      channel: 'wechat',
      output: { kind: 'chunked-text', im: mocks.slackIm as unknown as ChannelIM, commitFinal },
    }, fakeRepo, fakeCards);
  });

  afterEach(async () => {
    await wechatRunner.disposeAllSessions();
  });

  function attachMirror(h: SessionHarness, current: () => Promise<boolean> = async () => true) {
    wechatRunner.attachSessionOutput(h.session, 'wx-peer', {
      attached: false, nativeChannel: true, mirrorLocal: true, finalRouteCurrent: current,
    }, undefined);
  }

  it('sends only the assistant final text to the bound peer once', async () => {
    const h = makeSessionHarness('wechat-mirror-final');
    attachMirror(h);
    h.emit({ type: 'thinking', data: { text: 'private thought' } } as AgentEvent);
    h.emit({ type: 'tool_use', data: { toolName: 'Read', input: { file_path: '/x/a.ts' } } } as AgentEvent);
    h.emit({ type: 'tool_result_full', data: { fullText: 'tool output' } } as AgentEvent);
    h.emit({ type: 'text', data: { text: 'final answer', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledExactlyOnceWith(
      'wx-peer', 'final answer', { threadTs: undefined },
    ));
    expect(commitFinal).not.toHaveBeenCalled();
    expect(mocks.slackIm.sendFile).not.toHaveBeenCalled();
  });

  it('does not send when the route is no longer current', async () => {
    const h = makeSessionHarness('wechat-mirror-stale');
    attachMirror(h, async () => false);
    h.emit({ type: 'text', data: { text: 'final answer', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.slackIm.sendMarkdownText).not.toHaveBeenCalled();
    expect(commitFinal).not.toHaveBeenCalled();
  });

  it.each([
    ['aborted', { type: 'done', data: { cancelled: true } }],
    ['error', { type: 'error', data: { message: 'boom', isTerminal: true } }],
    ['silent stop', { type: 'done', data: { silentStop: true } }],
  ] as const)('skips %s turns', async (_name, terminal) => {
    const h = makeSessionHarness(`wechat-mirror-${_name.replace(' ', '-')}`);
    attachMirror(h);
    h.emit({ type: 'text', data: { text: 'partial answer', isFinal: true } } as AgentEvent);
    h.emit(terminal as AgentEvent);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.slackIm.sendMarkdownText).not.toHaveBeenCalled();
    expect(commitFinal).not.toHaveBeenCalled();
  });

  it('logs send failures without the reply text or peer id and does not throw', async () => {
    const h = makeSessionHarness('wechat-mirror-failure');
    mocks.slackIm.sendMarkdownText.mockRejectedValueOnce(new Error('network failed for wx-peer: secret reply'));
    attachMirror(h);
    h.emit({ type: 'text', data: { text: 'secret reply', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('mirrored local reply send failed')));
    const logged = mocks.logger.warn.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).not.toContain('wx-peer');
    expect(logged).not.toContain('secret reply');
  });

  it('skips duplicate warnings for already-recorded WeChat delivery-unknown mirror send failures', async () => {
    const h = makeSessionHarness('wechat-mirror-delivery-unknown');
    mocks.slackIm.sendMarkdownText.mockRejectedValueOnce(Object.assign(new Error('receipt unknown'), { code: 'DELIVERY_UNKNOWN' }));
    attachMirror(h);
    h.emit({ type: 'text', data: { text: 'secret reply', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledTimes(1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const warnings = mocks.logger.warn.mock.calls.filter(([message]) => String(message).includes('mirrored local reply'));
    expect(warnings).toHaveLength(0);
  });

  it('does not mirror toggled-off or non-mirrored turns and resets after completion', async () => {
    const h = makeSessionHarness('wechat-mirror-reset');
    attachMirror(h);
    wechatRunner.noteChannelTurnSource(h.session, undefined);
    h.emit({ type: 'text', data: { text: 'hidden answer', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.slackIm.sendMarkdownText).not.toHaveBeenCalled();

    attachMirror(h);
    h.emit({ type: 'text', data: { text: 'first mirror', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledTimes(1));
    h.emit({ type: 'text', data: { text: 'later local turn', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledTimes(1);
  });

  it('skips a mirror send when the adapter reports a non-throwing failure', async () => {
    const h = makeSessionHarness('wechat-mirror-unsent');
    mocks.slackIm.sendMarkdownText.mockResolvedValueOnce({ ok: false, reason: 'SEND_FAIL' });
    attachMirror(h);
    h.emit({ type: 'text', data: { text: 'final answer', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(mocks.slackIm.sendMarkdownText).toHaveBeenCalledTimes(1));
    expect(mocks.logger.warn.mock.calls.map(call => String(call[0])).join('\n'))
      .not.toContain('final answer');
  });

  it('keeps an inbound WeChat turn on the outbox path without sending a duplicate', async () => {
    const h = makeSessionHarness('slack_T1_wx-peer');
    harnesses.set(h.session.id, h);
    attachMirror(h);
    await wechatRunner.runAgentTurn({
      botContextId: 'T1', userId: 'wx-peer', userMessageId: 'wx-input-1',
      text: 'hello', attachments: [],
    });
    h.emit({ type: 'text', data: { text: 'inbound reply', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(commitFinal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      userId: 'wx-peer', text: 'inbound reply', terminal: 'done',
    })));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.slackIm.sendMarkdownText).not.toHaveBeenCalled();
  });

  it.each([
    ['wechat', 'DELIVERY_UNKNOWN', 0, 0],
    ['wechat', 'SEND_REJECTED', 0, 2],
    ['slack', 'DELIVERY_UNKNOWN', 2, 2],
  ] as const)(
    'coordinates %s retired-input rejection warnings past the 5s deadline (%s)',
    async (channel, code, atDeadline, afterRejection) => {
      vi.useFakeTimers();
      const runtime = readImRuntimePorts();
      runtime.claimQueuedInput = () => () => true;
      const makerListeners = new Set<(event: unknown) => void>();
      const maker = getMaker() as unknown as { on: ReturnType<typeof vi.fn> };
      maker.on.mockImplementation((listener: (event: unknown) => void) => {
        makerListeners.add(listener);
        return () => { makerListeners.delete(listener); };
      });
      const testRunner = createTurnRunner({
        ...fakeAdapter,
        channel,
        output: { kind: 'chunked-text', im: mocks.slackIm as unknown as ChannelIM, commitFinal },
      }, fakeRepo, fakeCards);
      try {
        mocks.slackIm.sendText.mockImplementation(
          () => new Promise<never>((_resolve, reject) => {
            setTimeout(() => reject(Object.assign(new Error('send failed'), { code })), 15_000);
          }),
        );
        const sessionId = sessionIdFor('T1', 'wx-peer');
        await testRunner.runAgentTurn({
          botContextId: 'T1', userId: 'wx-peer', userMessageId: 'wx-active',
          text: 'active', attachments: [],
        });
        await testRunner.runAgentTurn({
          botContextId: 'T1', userId: 'wx-peer', userMessageId: 'wx-queued-1',
          text: 'queued-1', attachments: [],
        });
        await testRunner.runAgentTurn({
          botContextId: 'T1', userId: 'wx-peer', userMessageId: 'wx-queued-2',
          text: 'queued-2', attachments: [],
        });
        mocks.slackIm.sendText.mockClear();
        mocks.logger.warn.mockClear();
        const session = harnesses.get(sessionId)!.session;
        for (const listener of makerListeners) {
          listener({ type: 'session:closed', sessionId, session, reason: 'requested' });
        }
        await vi.advanceTimersByTimeAsync(5_000);
        const warnings = () => mocks.logger.warn.mock.calls.filter(
          ([message]) => String(message).includes('IM queued input rejection delivery failed'),
        );
        expect(mocks.slackIm.sendText).toHaveBeenCalledTimes(2);
        expect(warnings()).toHaveLength(atDeadline);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(warnings()).toHaveLength(afterRejection);
      } finally {
        delete runtime.claimQueuedInput;
        await testRunner.disposeAllSessions();
        vi.useRealTimers();
      }
    },
  );

  it('still warns and skips WeChat sendText when onEarlyReject times out before sendText starts', async () => {
    vi.useFakeTimers();
    const runtime = readImRuntimePorts();
    runtime.claimQueuedInput = () => () => true;
    const makerListeners = new Set<(event: unknown) => void>();
    const maker = getMaker() as unknown as { on: ReturnType<typeof vi.fn> };
    maker.on.mockImplementation((listener: (event: unknown) => void) => {
      makerListeners.add(listener);
      return () => { makerListeners.delete(listener); };
    });
    const testRunner = createTurnRunner({
      ...fakeAdapter,
      channel: 'wechat',
      output: { kind: 'chunked-text', im: mocks.slackIm as unknown as ChannelIM, commitFinal },
    }, fakeRepo, fakeCards);
    let releaseEarlyReject!: (consumed: boolean) => void;
    try {
      const sessionId = sessionIdFor('T1', 'wx-peer');
      await testRunner.runAgentTurn({
        botContextId: 'T1', userId: 'wx-peer', userMessageId: 'wx-active',
        text: 'active', attachments: [],
      });
      await testRunner.runAgentTurn({
        botContextId: 'T1', userId: 'wx-peer', userMessageId: 'wx-queued-early',
        text: 'queued-early', attachments: [],
        onEarlyReject: () => new Promise<boolean>((resolve) => { releaseEarlyReject = resolve; }),
      });
      mocks.slackIm.sendText.mockClear();
      mocks.logger.warn.mockClear();
      const session = harnesses.get(sessionId)!.session;
      for (const listener of makerListeners) {
        listener({ type: 'session:closed', sessionId, session, reason: 'requested' });
      }
      await vi.advanceTimersByTimeAsync(5_000);
      const warnings = mocks.logger.warn.mock.calls.filter(
        ([message]) => String(message).includes('IM queued input rejection delivery failed'),
      );
      expect(warnings).toHaveLength(1);
      releaseEarlyReject(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.slackIm.sendText).not.toHaveBeenCalled();
    } finally {
      delete runtime.claimQueuedInput;
      await testRunner.disposeAllSessions();
      vi.useRealTimers();
    }
  });
});
