/**
 * turnRunner: 连接交给伙伴后的路由(整合方案 §7.2)。
 *
 *  - 未交出 → 原有渠道行(不碰伙伴路由);
 *  - 本人私聊 → 伙伴主任务(不注入渠道 vendorOptions, 按共享任务给投递说明);
 *  - 群 / 话题 → 伙伴 channel 专线(route key 按 chat / topic, 照常挂渠道工具);
 *  - 伙伴任务不跟随渠道默认、不对齐渠道默认路由;
 *  - 伙伴解析不出 → 拒绝并回「伙伴暂时不可用」, 不回落渠道路由(瞬时态先重试), 每个连接只告警一次;
 *  - 发送前伙伴守卫拒绝 → 回一句提示, 不发送;
 *  - 停止 / `/new` 走同一解析, 停止不建行。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMainLocale } from '../../../i18n.desktop';
import { acceptSessionRuntimeMutation, captureSessionRuntimeControlOwnerEpoch, clearSessionRuntimeControlState,
  getSessionRuntimeControlSnapshot, remapSessionRuntimeProvider } from '../../../maker-ipc/sessionRuntimeControl';
import { createBotModelRouteReconciler } from '../../../maker-ipc/botModelRouteReconciler';
import { createChannelModelGroupOverloadFallback } from '../../../maker-ipc/channelModelGroupFallback';
afterEach(() => clearSessionRuntimeControlState('mimi-main'));

import type { AgentEvent, MakerEvent, Session, SessionSendResult, TurnPermissionPolicy } from '@cindy/maker-core';
import { formatSubscriptionResetTime } from '@cindy/maker-shared/error-redaction';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as ownerStorage from '../../ownerScopedStorage';
import { isIMessageSteeringEnabled } from '../../imessage/steering';
import { findImQuestionReply } from '../questionPresentation';
import { getActiveInteractionRoute } from '../../../maker-ipc/interactionRouter';
import { awaitBotPermissionDispatch, withBotPermissionChangeForBot } from '../../../maker-ipc/botPermissionDispatch';
import { readChannelToolScope, type IMessageToolScope } from '../channelToolScope';
import type { ChannelIM } from '@cindy/im';

const mocks = vi.hoisted(() => ({
  noteSharedChannelSession: vi.fn(),
  permissionOwner: null as { client: { query(sql: string, params: unknown[]): Promise<object[]> } } | null,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  im: {
    reactToMessage: vi.fn(),
    removeMessageReaction: vi.fn(),
    sendText: vi.fn(),
    sendMarkdownText: vi.fn(),
    sendFile: vi.fn(async () => ({ ok: true, messageId: 'file' })),
    startStreamingText: vi.fn(),
    patchMarkdownCard: vi.fn(),
    sendInteractiveCard: vi.fn(),
    updateInteractiveCard: vi.fn(),
  },
  getMaker: vi.fn(),
  listProviders: vi.fn(),
  readXdGatewayApiKey: vi.fn(),
  bindingGet: vi.fn(),
  bindingDetach: vi.fn(),
  touchUserSent: vi.fn(),
  persistUserMessage: vi.fn(),
  wireSessionToIpcExternal: vi.fn(),
  takePendingInteractionsForSession: vi.fn(() => []),
  noteSilentStopUserSend: vi.fn(),
  stopSessionTurnExplicitly: vi.fn(async (sessionId: string): Promise<void> => {
    await (mocks.getMaker() as { getSession(id: string): { abort(): Promise<void> } | undefined })
      .getSession(sessionId)
      ?.abort();
  }),
  onSilentStopSettled: vi.fn(() => vi.fn()),
  rejectAllPending: vi.fn(() => []),
  dbSelect: vi.fn(),
  readRemotePluginEngines: vi.fn(),
  listPluginEngineViews: vi.fn(),
}));

vi.mock('../../../remote-agent/controller/deviceCatalog.desktop.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../remote-agent/controller/deviceCatalog.desktop.js')>()),
  readRemotePluginEngines: mocks.readRemotePluginEngines,
}));
vi.mock('../../../maker-ipc/pluginEnginesIpc', () => ({ listPluginEngineViews: mocks.listPluginEngineViews }));
vi.mock('../../../logger', () => ({ createLogger: () => mocks.logger }));
vi.mock('../../../maker-host', () => ({ getMaker: mocks.getMaker }));
vi.mock('../../../maker-host/createDesktopProviderService', () => ({
  getDesktopProviderService: () => ({ listProviders: mocks.listProviders }),
}));
vi.mock('../../../localDb/client/current', () => ({
  getCurrentDbClientSnapshot: () => mocks.permissionOwner,
  getDbClient: vi.fn(() => ({ drizzle: { select: mocks.dbSelect, update: vi.fn() } })),
}));
vi.mock('../../../localDb/schema', () => ({ sessions: {} }));
vi.mock('../sessionRepo', () => ({
  touchUserSent: mocks.touchUserSent,
  toCoreEngineKind: (kind: string) => (kind === 'acp' ? 'acp' : kind === 'codex' ? 'codex' : 'claude-code'),
}));
vi.mock('../../messagePersistence', () => ({ persistUserMessage: mocks.persistUserMessage }));
vi.mock('../../binding', () => ({
  bindingStore: { get: mocks.bindingGet, detach: mocks.bindingDetach },
}));
vi.mock('../../../maker-ipc/register', () => ({
  wireSessionToIpcExternal: mocks.wireSessionToIpcExternal,
  takePendingInteractionsForSession: mocks.takePendingInteractionsForSession,
  noteSilentStopUserSend: mocks.noteSilentStopUserSend,
  stopSessionTurnExplicitly: mocks.stopSessionTurnExplicitly,
  onSilentStopSettled: mocks.onSilentStopSettled,
  beginTurnChangeSetAtDispatch: vi.fn(async () => undefined),
}));
vi.mock('../pendingInteractions', () => ({
  registerPending: vi.fn(),
  registerPendingExternal: vi.fn(),
  rejectAllPending: mocks.rejectAllPending,
}));
vi.mock('../apiKey', () => ({ readXdGatewayApiKey: mocks.readXdGatewayApiKey }));
// 只替换落盘登记这一个出口, 判定逻辑 (isSharedChannelTurn) 用真的。
vi.mock('../channelSessionLanes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../channelSessionLanes')>()),
  noteSharedChannelSession: mocks.noteSharedChannelSession,
}));

import * as control from '../../../maker-ipc/register';
import { getMaker } from '../../../maker-host';
import { readXdGatewayApiKey } from '../apiKey';
import { persistUserMessage } from '../../messagePersistence';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';

bindImRuntimeFixture({
  maker: getMaker,
  createSession: options => getMaker().createSession(options),
  sessionControl: control,
  listProviders: mocks.listProviders,
  persistUserMessage,
  readGatewayKey: readXdGatewayApiKey,
  pendingHandoff: { peek: async () => null, consume: () => undefined },
  listPluginEngineViews: mocks.listPluginEngineViews as never,
  readRemotePluginEngines: mocks.readRemotePluginEngines,
});

import { createTurnRunner, type ImTurnRunner } from '../turnRunner';
import type { ImCardBuilders } from '../cardBuilders';
import type { ImSessionRepo, ImSessionRow } from '../sessionRepo';
import type { ImChannelAdapter } from '../types';
import type { ImCompanionRouteDeps } from '../imBotBindingRoute';
import { ui as telegramUi } from '../../telegram/uiText';

interface SessionHarness {
  session: Session;
  send: ReturnType<typeof vi.fn>;
  emit(event: AgentEvent): void;
}

function makeSessionHarness(sessionId: string): SessionHarness {
  const listeners: Array<(event: AgentEvent) => void> = [];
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
    workDir: '/tmp/wd',
    agentKind: 'claude-code',
    instanceId: `${sessionId}-instance`,
    abort: vi.fn(async () => undefined),
    send,
    isTurnRunning: vi.fn(() => false),
    getStatus: vi.fn(() => 'active'),
    hasStartedClosing: vi.fn(() => false),
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    setInteractionListener: vi.fn(),
    acquireTurnLease: vi.fn(() => () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as Session;
  return {
    session,
    send,
    emit(event: AgentEvent) {
      for (const l of [...listeners]) l(event);
    },
  };
}

const harnesses = new Map<string, SessionHarness>();
const createSessionArgs: Array<Record<string, unknown>> = [];

function rowFor(id: string, overrides: Partial<ImSessionRow> = {}): ImSessionRow {
  return {
    id,
    agentKind: 'claude-code',
    workingDir: '/tmp/wd',
    model: 'claude-opus-4-7',
    effort: 'xhigh',
    permissionMode: 'auto',
    fastMode: false,
    sdkSessionId: null,
    providerId: null,
    ...overrides,
  };
}

const legacyRows = new Map<string, ImSessionRow>();
const botRows = new Map<string, ImSessionRow>();
const legacyIdFor = (bot: string, user: string) => `telegram_${bot}_${user.replace(/\//g, '-')}`;

const fakeRepo: ImSessionRepo = {
  sessionIdFor: legacyIdFor,
  peekSession: async () => null,
  peekSessionById: vi.fn(async (id: string) => botRows.get(id) ?? legacyRows.get(id) ?? null),
  findActiveSession: vi.fn(async (bot: string, user: string) => legacyRows.get(legacyIdFor(bot, user)) ?? null),
  prepareNewSession: vi.fn(async (bot: string, user: string) => rowFor(legacyIdFor(bot, user))),
  createSession: vi.fn(async (bot: string, user: string) => {
    const row = rowFor(legacyIdFor(bot, user));
    legacyRows.set(row.id, row);
    return row;
  }),
  getDefaultEffortFor: () => 'high',
};

const fakeCards = {} as unknown as ImCardBuilders;

const fakeAdapter: ImChannelAdapter = {
  channel: 'telegram',
  im: mocks.im as unknown as ChannelIM,
  output: { kind: 'rich-card', im: mocks.im as unknown as ChannelIM },
  config: { agentKind: 'claude-code', defaultModel: 'claude-opus-4-7', defaultPermissionMode: 'auto' },
  ui: telegramUi,
  sessions: {
    source: 'telegram',
    sessionIdFor: legacyIdFor,
    createTaskOnNew: true,
    defaultTitle: (userId) => (userId.startsWith('g/') ? `[TG·群] ${userId.slice(-6)}` : `[TG·DM] ${userId.slice(-6)}`),
    workspaceKind: 'dialogue',
    ensureWorkingDir: () => '/tmp/wd',
    extraInsertColumns: () => ({}),
  },
  processingEmoji: '👀',
  buildVendorOptions: (userId) => ({ telegramChatId: userId, source: 'telegram' }),
  companionLane: (userId) => {
    if (!userId.startsWith('g/')) return { kind: 'owner-dm' };
    const [chatId, threadId = ''] = userId.slice(2).split('/');
    return { kind: 'group', chatId: chatId!, threadId };
  },
};

const BOT_CONTEXT = '777';
const OWNER = '4242';

let binding: string | null;
let companion: {
  readBinding: ReturnType<typeof vi.fn>;
  resolveSession: ReturnType<typeof vi.fn>;
  archiveLane: ReturnType<typeof vi.fn>;
  prepareSend: ReturnType<typeof vi.fn>;
};
let acquirePendingAgentSwitch: ReturnType<typeof vi.fn>;
let previewSwitchTarget: ReturnType<typeof vi.fn>;
let runner: ImTurnRunner;

function streamingHandleStub() {
  return {
    messageId: 'm-1',
    append: vi.fn(),
    replace: vi.fn(),
    finalize: vi.fn(async (): Promise<void> => undefined),
    addExtraImageAbsPath: vi.fn(),
    close: vi.fn(),
  };
}

beforeEach(() => {
  mocks.permissionOwner = null;
  vi.clearAllMocks();
  harnesses.clear();
  legacyRows.clear();
  botRows.clear();
  createSessionArgs.length = 0;
  binding = 'bot-mimi';
  botRows.set('mimi-main', rowFor('mimi-main', { model: 'bot-model', permissionMode: 'ask' }));
  mocks.readXdGatewayApiKey.mockReturnValue('sk-test');
  mocks.listProviders.mockResolvedValue([
    {
      id: 'xd',
      name: 'XD',
      source: 'builtin',
      connected: true,
      agents: ['claude-code'],
      models: { 'claude-code': [{ id: 'claude-opus-4-7' }, { id: 'bot-model' }] },
      routing: { 'claude-code': { upstream: 'https://gateway.example', authStrategy: 'gateway-key' } },
    },
  ]);
  mocks.bindingGet.mockReturnValue(null);
  mocks.im.reactToMessage.mockResolvedValue('👀');
  mocks.im.removeMessageReaction.mockResolvedValue(undefined);
  mocks.im.sendText.mockResolvedValue({ messageId: 'm' });
  mocks.im.sendMarkdownText.mockResolvedValue({ messageId: 'm' });
  mocks.im.startStreamingText.mockResolvedValue(streamingHandleStub());
  mocks.persistUserMessage.mockResolvedValue({ clientId: 'client-1' });
  mocks.dbSelect.mockImplementation(() => ({
    from: () => ({
      where: () => ({
        limit: async () => [],
      }),
    }),
  }));
  mocks.getMaker.mockReturnValue({
    getSession: vi.fn((id: string) => harnesses.get(id)?.session),
    on: vi.fn(() => () => undefined),
    recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    createSession: vi.fn(async (args: { id?: string }) => {
      createSessionArgs.push(args as Record<string, unknown>);
      const id = args.id ?? 'anon';
      let h = harnesses.get(id);
      if (!h) {
        h = makeSessionHarness(id);
        harnesses.set(id, h);
      }
      return h.session;
    }),
  });
  companion = {
    readBinding: vi.fn((botContextId: string) => (botContextId === BOT_CONTEXT ? binding : null)),
    resolveSession: vi.fn(async ({ target }: Parameters<ImCompanionRouteDeps['resolveSession']>[0]) => {
      if (target.kind === 'canonical') return { ok: true, sessionId: 'mimi-main', created: false };
      const id = `lane:${target.routeKey}`;
      const created = !botRows.has(id);
      botRows.set(id, rowFor(id, { model: 'bot-model', permissionMode: 'ask' }));
      return { ok: true, sessionId: id, created };
    }),
    archiveLane: vi.fn(async (routeKey: string) => {
      const id = `lane:${routeKey}`;
      if (!botRows.has(id)) return [];
      botRows.delete(id);
      return [id];
    }),
    prepareSend: vi.fn(async () => null),
  };
  acquirePendingAgentSwitch = vi.fn(async () => () => undefined);
  previewSwitchTarget = vi.fn(async () => null);
  runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
    companion: companion as unknown as ImCompanionRouteDeps,
    channelDefaultRoute: { previewSwitchTarget, syncBeforeWiring: vi.fn(async () => undefined) },
  });
});

async function runTurn(userId: string, text = 'hello'): Promise<void> {
  await runner.runAgentTurn({
    botContextId: BOT_CONTEXT,
    userId,
    userMessageId: `${userId}|${text}`,
    text,
    attachments: [],
    ...(userId === OWNER ? { requesterIsOwner: true } : {}),
  });
}


// 这些用例断言中文控制文案：显式切到 zh-CN，结束后复位为 en。
beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

// Unit, #12820: the permission picker and its selection validator use the runner's modes.
// Existing companion routing tests exercise dispatch, never a cold ACP task's settings.
describe('turnRunner: plugin engine permission modes', () => {
  it.each([true, false])('uses the execution computer for a cold task (reachable: %s)', async (reachable) => {
    const providerId = 'acp-plugin:test:engine';
    const remoteMode = { id: 'plan', displayName: 'Plan' };
    mocks.listPluginEngineViews.mockReturnValue([{ providerId, permissionModes: [{ id: 'ask', displayName: 'Local ask' }] }]);
    if (reachable) {
      mocks.readRemotePluginEngines.mockResolvedValueOnce([{ providerId, permissionModes: [remoteMode] }]);
    } else {
      mocks.readRemotePluginEngines.mockRejectedValueOnce(new Error('offline'));
    }

    const modes = await runner.getPermissionModes('acp', { sessionId: 'cold', providerId, agentDeviceId: 'other-computer' });

    expect(modes).toEqual(reachable ? [remoteMode] : []);
    expect(mocks.readRemotePluginEngines).toHaveBeenCalledExactlyOnceWith('other-computer');
    expect(mocks.listPluginEngineViews).not.toHaveBeenCalled();
  });
});

describe('turnRunner: connection handed to a companion bot', () => {
  // #14901, unit: real IM runner admission through the companion prepareSend
  // port; previous routing tests never held a Bot permission writer pending.
  // The local adapter is synthetic: no native IM transport is claimed.
  it.each(['success', 'stop', 'dispose', 'failed-write'] as const)(
    'settles an IM input waiting for permission admission after %s', async boundary => {
      vi.useFakeTimers();
      const runtime = makeSessionHarness('mimi-main');
      harnesses.set('mimi-main', runtime);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let queried!: () => void;
      const entered = new Promise<void>(resolve => { queried = resolve; });
      mocks.permissionOwner = { client: { query: async sql => {
        queried();
        return sql.includes('AS botId') ? [{ botId: 'bot-mimi' }] : [{}];
      } } };
      companion.prepareSend.mockImplementation(async (id: string, signal?: AbortSignal) => {
        if (signal) await awaitBotPermissionDispatch(id, signal);
        return null;
      });
      const writer = withBotPermissionChangeForBot('bot-mimi', async () => {
        await gate;
        if (boundary === 'failed-write') throw new Error('permission save failed');
      }).catch(() => undefined);
      const turn = runTurn(OWNER, 'original input');
      try {
        await entered;
        await vi.advanceTimersByTimeAsync(0);
        expect(runtime.send).not.toHaveBeenCalled();
        if (boundary === 'stop') {
          await runner.stopActiveTurn({ botContextId: BOT_CONTEXT, userId: OWNER });
          await turn;
          expect(runtime.send).not.toHaveBeenCalled();
        }
        if (boundary === 'dispose') await runner.disposeOneSession('mimi-main');
        release(); await writer; await turn;
        if (boundary === 'success') {
          expect(runtime.send).toHaveBeenCalledOnce();
          expect(runtime.send.mock.calls[0]?.[0]).toMatchObject({ content: expect.stringContaining('original input') });
          runtime.emit({ type: 'done', data: {} });
          await vi.advanceTimersByTimeAsync(0);
        } else expect(runtime.send).not.toHaveBeenCalled();
      } finally {
        release(); await writer; await turn; await runner.disposeAllSessions();
        mocks.permissionOwner = null; vi.useRealTimers();
      }
    },
  );
  // Tier 1: one busy owner DM shares a task with Desktop; a fifth chat must still defer.
  // Existing route tests only send idle messages and never exercise same-turn admission.
  it('steers exactly the configured iMessage chats into their own live inbound turns', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'imessage-steering-'));
    const file = path.join(directory, 'steering.json');
    const location = vi.spyOn(ownerStorage, 'ownerScopedImUserDataPath').mockReturnValue(file);
    const chats = [OWNER, 'g/group', 'dm-a', 'dm-b'];
    const connection = 'test-connection';
    try {
      await writeFile(file, JSON.stringify({ routes: chats.map(chat => ({
        botId: binding, connectionId: connection,
        chatSha256: createHash('sha256').update(chat).digest('hex'),
      })) }));
      runner = createTurnRunner({
        ...fakeAdapter, channel: 'imessage',
        output: { kind: 'chunked-text', im: fakeAdapter.im, commitFinal: vi.fn() },
        companionLane: chat => chat === OWNER ? { kind: 'owner-dm' }
          : chat.startsWith('g/') ? { kind: 'group', chatId: chat, threadId: '' }
          : { kind: 'guest-dm', userId: chat },
        steerWhileBusy: (bot, chat) => isIMessageSteeringEnabled(connection, bot, chat),
      }, fakeRepo, fakeCards, { companion: companion as unknown as ImCompanionRouteDeps });
      mocks.persistUserMessage.mockImplementation(async ({ text }) => ({ clientId: 'receipt-' + text }));
      const receive = (chat: string, text: string, owner = chat === OWNER, respondent = chat,
        beforeProviderStart = async () => {}, isInputCurrent?: () => boolean) => runner.dispatchAgentTurn({
        queueMode: 'external', beforeProviderStart, isInputCurrent, botContextId: BOT_CONTEXT,
        userId: chat, text, attachments: [], userMessageId: chat + text, requesterIsOwner: owner, questionRespondentId: respondent,
        channelToolScope: { channel: 'imessage', botId: BOT_CONTEXT, laneUserId: chat, chatId: chat,
          im: mocks.im as unknown as IMessageToolScope['im'], requesterIsOwner: owner,
          companion: true, chatKind: chat.startsWith('g/') ? 'group' : 'direct' },
      });
      const create = mocks.getMaker().createSession;
      const original = create.getMockImplementation();
      create.mockImplementation(async (args: { id: string }) => {
        const session: Session = await original(args);
        const h = harnesses.get(args.id)!;
        if (!session.steer) {
          Object.assign(session, { getTurnGeneration: () => 1, capabilities: { sameTurnSteer: { supported: true } },
            steer: vi.fn(async (_msg, opts) => { await opts.beforeProviderStart(); }) });
          h.send.mockImplementation(async (_msg, opts) => {
            await opts.beforeProviderStart();
            await opts.onAccepted();
            vi.mocked(session.isTurnRunning).mockReturnValue(true);
            return { accepted: true };
          });
        }
        return session;
      });
      for (const chat of [...chats, 'dm-other']) {
        const first = await receive(chat, 'first');
        expect(first.kind).toBe('accepted');
        if (first.kind !== 'accepted') throw new Error(first.reason);
        const h = harnesses.get(first.sessionId)!;
        const follow = await receive(chat, 'follow ' + chat, chat === OWNER, chat === 'g/group' ? 'second-member' : chat);
        if (chats.includes(chat)) {
          expect(follow).toMatchObject({ kind: 'accepted', sessionId: first.sessionId, terminal: first.terminal });
          expect(readChannelToolScope({ sessionId: first.sessionId, sessionInstanceId: h.session.instanceId })?.inputClientId)
            .toBe('receipt-follow ' + chat);
          if (chat === 'g/group') {
            const route = getActiveInteractionRoute(h.session)!;
            await route.presentQuestion!({ kind: 'ask_user_question', requestId: 'q', delivery: 'async',
              questions: [{ id: 'a', question: 'Which?' }] }, { answer: vi.fn(), settled: new Promise(() => {}) });
            const code = String(mocks.im.sendText.mock.calls.at(-1)?.[1]).match(/Q[0-9a-f]{8}/)![0];
            const reply = (id: string) => findImQuestionReply(fakeAdapter.im, {
              senderId: chat, text: code + ' OK', speaker: { id, name: id, isOwner: false },
            })!();
            expect(await reply(chat)).toBe(false);
            expect(await reply('second-member')).toBe(true);
          }
          expect(h.session.steer).toHaveBeenCalledTimes(1);
          expect(JSON.stringify(vi.mocked(h.session.steer).mock.calls[0]![0])).toContain('follow ' + chat);
        } else {
          expect(follow.kind).toBe('busy');
          expect(h.session.steer).not.toHaveBeenCalled();
        }
        if (chat === OWNER) expect((await receive(chat, 'changed authority', false)).kind).toBe('busy');
        expect(h.send).toHaveBeenCalledOnce();
        if (chat === OWNER) {
          let inputCurrent = true;
          const cancelled = await receive(chat, 'cancelled follow-up', true, chat, async () => {
            inputCurrent = false;
          }, () => inputCurrent);
          expect(cancelled).toMatchObject({ kind: 'rejected', reason: 'aborted' });
          expect(readChannelToolScope({ sessionId: first.sessionId, sessionInstanceId: h.session.instanceId })?.inputClientId)
            .toBe('receipt-follow ' + chat);
          h.emit({ type: 'done', data: {} } as AgentEvent);
          await first.terminal;
          // Desktop now occupies the same canonical session, with no IM lease.
          expect((await receive(chat, 'during desktop turn')).kind).toBe('busy');
          vi.mocked(h.session.isTurnRunning).mockReturnValue(false);
          expect((await receive(chat, 'idle again')).kind).toBe('accepted');
          expect(h.send).toHaveBeenCalledTimes(2);
        }
      }
    } finally {
      location.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  // PR #10271, unit: cold wiring used to start the exhausted legacy source before the shared
  // pre-send recovery could run. A real runner input must use the recovered row on its first startup.
  it.each([false, true])('prepares a cold legacy task before wiring its first channel message (temporary settings: %s)', async temporary => {
    const id = 'mimi-main';
    botRows.set(id, rowFor(id, { providerId: 'openai-old', model: temporary ? 'saved-model' : 'bot-model', sdkSessionId: 'old-native' }));
    if (temporary) acceptSessionRuntimeMutation({ sessionId: id, source: 'agent', deferred: false,
      profile: { agentKind: 'claude-code', model: 'bot-model', providerId: 'openai-old', effort: 'max', fastMode: true } });
    const providers = await mocks.listProviders();
    mocks.listProviders.mockResolvedValue([
      ...providers,
      { ...providers[0], id: 'openai-old' },
      { ...providers[0], id: 'openai' },
    ]);
    const maker = mocks.getMaker();
    const create = maker.createSession.getMockImplementation();
    maker.createSession.mockImplementation(async (args: { id: string; providerId: string; resumeSessionId?: string }) => {
      expect(args.providerId).toBe('openai');
      expect(args.resumeSessionId).toBeUndefined();
      if (temporary) expect(args).toMatchObject({ model: 'bot-model', effort: 'max', fastMode: true });
      return create(args);
    });
    const release = vi.fn();
    acquirePendingAgentSwitch.mockImplementation(async () => {
      botRows.set(id, rowFor(id, { providerId: 'openai', model: temporary ? 'saved-model' : 'bot-model', sdkSessionId: null }));
      remapSessionRuntimeProvider({ sessionId: id, fromProviderId: 'openai-old', toProviderId: 'openai',
        expectedOwnerEpoch: captureSessionRuntimeControlOwnerEpoch(), expectedGeneration: getSessionRuntimeControlSnapshot(id).generation });
      return release;
    });
    mocks.dbSelect.mockImplementation(() => ({ from: () => ({ where: () => ({
      limit: async () => [{ ...botRows.get(id), status: 'active' }],
    }) }) }));
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps, acquirePendingAgentSwitch,
      prepareUnhealthySession: vi.fn(async () => undefined),
    });
    await runTurn(OWNER);
    expect(harnesses.get(id)?.send).toHaveBeenCalledOnce();
    expect(acquirePendingAgentSwitch.mock.invocationCallOrder[0]!).toBeLessThan(maker.createSession.mock.invocationCallOrder[0]!);
    expect(release.mock.invocationCallOrder[0]!).toBeGreaterThan(maker.createSession.mock.invocationCallOrder[0]!);
    clearSessionRuntimeControlState(id);
  });

  // Cold subscription admission has the same early-rejection contract, before TurnState exists.
  it.each([{ failure: 'acquire', external: false }, { failure: 'read', external: true }])(
    'settles cold account preparation failure without leaving a processing reaction: %j', async ({ failure, external }) => {
      const release = vi.fn();
      acquirePendingAgentSwitch.mockImplementation(async () => {
        if (failure === 'acquire') throw new Error('ACCOUNT_UNAVAILABLE');
        vi.mocked(fakeRepo.peekSessionById).mockRejectedValueOnce(new Error('DB_READ_FAILED'));
        return release;
      });
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps, acquirePendingAgentSwitch,
        prepareUnhealthySession: vi.fn(async () => undefined),
      });
      const onEarlyReject = vi.fn(() => true);
      const args = { botContextId: BOT_CONTEXT, userId: OWNER, requesterIsOwner: true,
        text: 'continue', attachments: [], userMessageId: 'cold-account-error',
        ackReactionIdPromise: Promise.resolve('ack'), onEarlyReject };
      if (external) {
        await expect(runner.dispatchAgentTurn({ ...args, queueMode: 'external', beforeProviderStart: vi.fn() }))
          .resolves.toMatchObject({ kind: 'rejected' });
        expect(onEarlyReject).not.toHaveBeenCalled();
      } else {
        await expect(runner.runAgentTurn(args)).resolves.toBeUndefined();
        expect(onEarlyReject).toHaveBeenCalledOnce();
      }
      expect(mocks.im.removeMessageReaction).toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(failure === 'read' ? 1 : 0);
      expect(createSessionArgs).toHaveLength(0);
    });

  // Durable transports settle receipts only from dispatch outcomes. Preparation
  // must reject before provider start even when there is no TurnState to clean up.
  it.each([
    { failure: 'prepare', external: false },
    { failure: 'read', external: false },
    { failure: 'missing', external: false },
    { failure: 'prepare', external: true },
    { failure: 'read', external: true },
    { failure: 'missing', external: true },
  ])('settles cold preparation failure and clears the handed-over ack: %j', async ({ failure, external }) => {
    companion.prepareSend.mockImplementation(async () => {
      if (failure === 'prepare') throw new Error('MODEL_ROUTE_FAILED');
      if (failure === 'read') vi.mocked(fakeRepo.peekSessionById).mockRejectedValueOnce(new Error('DB_READ_FAILED'));
      else vi.mocked(fakeRepo.peekSessionById).mockResolvedValueOnce(null);
      return null;
    });
    const beforeProviderStart = vi.fn(async () => undefined);
    const onEarlyReject = vi.fn(() => true);
    const args = {
      botContextId: BOT_CONTEXT, userId: OWNER, requesterIsOwner: true,
      userMessageId: 'cold-failure', text: 'hello', attachments: [],
      ackReactionIdPromise: Promise.resolve('ack'), onEarlyReject,
    };

    if (external) {
      await expect(runner.dispatchAgentTurn({ ...args, queueMode: 'external', beforeProviderStart }))
        .resolves.toMatchObject({ kind: 'rejected', reason: expect.any(String) });
      expect(onEarlyReject).not.toHaveBeenCalled();
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    } else {
      await expect(runner.runAgentTurn(args)).resolves.toBeUndefined();
      expect(onEarlyReject).toHaveBeenCalledOnce();
    }
    expect(mocks.im.removeMessageReaction).toHaveBeenCalledWith('cold-failure', 'ack');
    expect(beforeProviderStart).not.toHaveBeenCalled();
    expect(createSessionArgs).toHaveLength(0);
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();
  });

  it('does not reserve a chunked reply for rejected auth or consume it on the next turn', async () => {
    const id = 'mimi-main';
    const h = makeSessionHarness(id);
    harnesses.set(id, h);
    const beginReply = vi.fn(async () => undefined);
    const commitFinal = vi.fn(async () => undefined);
    runner = createTurnRunner({
      ...fakeAdapter,
      channel: 'wecom',
      output: { kind: 'chunked-text', im: fakeAdapter.im, beginReply, commitFinal },
    }, fakeRepo, fakeCards, { companion: companion as unknown as ImCompanionRouteDeps });
    companion.prepareSend.mockImplementation(async () => {
      botRows.set(id, rowFor(id, { model: 'unavailable', providerId: 'disconnected' }));
      return null;
    });

    await runTurn(OWNER, 'rejected');
    expect(h.send).not.toHaveBeenCalled();
    expect(beginReply).not.toHaveBeenCalled();
    expect(commitFinal).not.toHaveBeenCalled();
    expect(mocks.im.sendText).toHaveBeenCalledWith(OWNER, expect.stringContaining('unavailable'), expect.anything());

    companion.prepareSend.mockImplementation(async () => {
      botRows.set(id, rowFor(id, { model: 'bot-model', providerId: 'xd' }));
      return null;
    });
    await runTurn(OWNER, 'accepted');
    expect(h.send).toHaveBeenCalledOnce();
    expect(beginReply).toHaveBeenCalledOnce();
    expect(beginReply.mock.invocationCallOrder[0]!).toBeLessThan(h.send.mock.invocationCallOrder[0]!);
    h.emit({ type: 'text', data: { text: 'answer', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(commitFinal).toHaveBeenCalledOnce());
    expect(commitFinal).toHaveBeenCalledWith(expect.objectContaining({ userId: OWNER, text: 'answer', terminal: 'done' }));
  });

  it.each([
    { userId: OWNER, warm: false },
    { userId: 'g/-100123', warm: false },
    { userId: OWNER, warm: true },
    { userId: 'g/-100123', warm: true },
  ])('uses the newly selected companion route after the old provider disconnects: %j', async ({ userId, warm }) => {
    const id = userId === OWNER ? 'mimi-main' : 'lane:im:telegram:777:g:-100123';
    const originalResolve = companion.resolveSession.getMockImplementation()!;
    companion.resolveSession.mockImplementation(async (input) => {
      const result = await originalResolve(input);
      botRows.set(id, rowFor(id, { model: 'old-model', providerId: 'disconnected' }));
      return result;
    });
    const oldSession = warm ? makeSessionHarness(id) : null;
    if (oldSession) harnesses.set(id, oldSession);
    const selected = rowFor(id, { model: 'bot-model', providerId: 'xd', sdkSessionId: null });
    companion.prepareSend.mockImplementation(async () => {
      botRows.set(id, selected);
      return null;
    });
    const maker = mocks.getMaker();
    const create = maker.createSession.getMockImplementation();
    maker.createSession.mockImplementation(async (args: { id: string; model: string }) => {
      // A cold start against the disconnected route must not be attempted.
      // Warm createSession calls reuse Maker's existing singleton without booting.
      if (!warm) expect(args.model).toBe('bot-model');
      return create(args);
    });
    mocks.dbSelect.mockImplementation(() => ({ from: () => ({ where: () => ({
      limit: async () => [{ ...botRows.get(id), status: 'active' }],
    }) }) }));
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
    });

    await runTurn(userId);

    expect(companion.prepareSend).toHaveBeenCalledWith(id, expect.any(AbortSignal));
    expect(harnesses.get(id)!.send).toHaveBeenCalledTimes(1);
    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);
    expect(mocks.im.sendText).not.toHaveBeenCalledWith(
      userId, expect.stringContaining('old-model'), expect.anything(),
    );
    expect(acquirePendingAgentSwitch).toHaveBeenCalledWith(id, { channelOwned: false });
  });

  it('checks the landed companion route even if it changed again under the send lock', async () => {
    const id = 'mimi-main';
    harnesses.set(id, makeSessionHarness(id));
    acquirePendingAgentSwitch.mockImplementation(async () => {
      botRows.set(id, rowFor(id, { model: 'latest-unavailable', providerId: 'disconnected' }));
      return () => undefined;
    });
    mocks.dbSelect.mockImplementation(() => ({ from: () => ({ where: () => ({
      limit: async () => [{ ...botRows.get(id), status: 'active' }],
    }) }) }));
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
    });

    await runTurn(OWNER);

    expect(harnesses.get(id)!.send).not.toHaveBeenCalled();
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();
    expect(mocks.im.sendText).toHaveBeenCalledWith(
      OWNER, expect.stringContaining('latest-unavailable'), expect.anything(),
    );
  });

  it('queues input while the old companion turn runs and authenticates the new route only at dispatch', async () => {
    const id = 'mimi-main';
    const h = makeSessionHarness(id);
    harnesses.set(id, h);
    botRows.set(id, rowFor(id, { model: 'old-model', providerId: 'disconnected' }));
    vi.mocked(h.session.isTurnRunning).mockReturnValue(true);
    companion.prepareSend.mockImplementation(async () => {
      botRows.set(id, rowFor(id, { model: 'bot-model', providerId: 'xd' }));
      return null;
    });
    mocks.dbSelect.mockImplementation(() => ({ from: () => ({ where: () => ({
      limit: async () => [{ ...botRows.get(id), status: 'active' }],
    }) }) }));
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
    });

    await runTurn(OWNER);
    expect(h.send).not.toHaveBeenCalled();
    expect(companion.prepareSend).not.toHaveBeenCalled();
    expect(mocks.im.sendText).not.toHaveBeenCalled();

    vi.mocked(h.session.isTurnRunning).mockReturnValue(false);
    h.emit({ type: 'done', data: {} } as AgentEvent);

    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    expect(companion.prepareSend).toHaveBeenCalledWith(id, expect.any(AbortSignal));
    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps the channel’s own routing for an unbound connection', async () => {
    binding = null;
    await runTurn(OWNER, 'first');
    harnesses.get(legacyIdFor(BOT_CONTEXT, OWNER))!.emit({ type: 'done', data: {} } as AgentEvent);
    await runTurn(OWNER, 'second');
    expect(companion.resolveSession).not.toHaveBeenCalled();
    expect(fakeRepo.createSession).toHaveBeenCalledTimes(1);
    expect(harnesses.get(legacyIdFor(BOT_CONTEXT, OWNER))!.send).toHaveBeenCalledTimes(2);
    // An existing channel-owned row still follows the channel default route.
    expect(previewSwitchTarget).toHaveBeenCalledTimes(1);
    expect(createSessionArgs[0]!.vendorOptions).toEqual({ telegramChatId: OWNER, source: 'telegram' });
  });

  it('routes the owner DM into the bot’s canonical session without channel vendor options', async () => {
    await runTurn(OWNER);
    expect(companion.resolveSession).toHaveBeenCalledWith({
      botId: 'bot-mimi',
      target: { kind: 'canonical' },
      create: true,
    });
    expect(fakeRepo.findActiveSession).not.toHaveBeenCalled();
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    // Bot sessions keep their own route; no channel-default following.
    expect(previewSwitchTarget).not.toHaveBeenCalled();
    expect(createSessionArgs).toHaveLength(1);
    expect(createSessionArgs[0]).toMatchObject({ id: 'mimi-main', model: 'bot-model', permissionMode: 'ask' });
    expect(createSessionArgs[0]!.vendorOptions).toBeUndefined();
    expect(createSessionArgs[0]!.title).toBeUndefined();
    const h = harnesses.get('mimi-main')!;
    expect(h.send).toHaveBeenCalledTimes(1);
    // Shared with Desktop → the model is told replies are delivered automatically.
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('<cindy_delivery_context>') }),
      expect.anything(),
    );
    expect(companion.prepareSend).toHaveBeenCalledWith('mimi-main', expect.any(AbortSignal));
  });

  it('routes a group and a topic into their own channel lanes with channel tools mounted', async () => {
    await runTurn('g/-100123');
    await runTurn('g/-100123/9');
    expect(companion.resolveSession).toHaveBeenNthCalledWith(1, {
      botId: 'bot-mimi',
      target: { kind: 'channel', routeKey: 'im:telegram:777:g:-100123', title: '[TG·群] 100123' },
      create: true,
    });
    expect(companion.resolveSession).toHaveBeenNthCalledWith(2, {
      botId: 'bot-mimi',
      target: { kind: 'channel', routeKey: 'im:telegram:777:g:-100123:t:9', title: '[TG·群] 0123/9' },
      create: true,
    });
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    expect(createSessionArgs.map((args) => args.id)).toEqual([
      'lane:im:telegram:777:g:-100123',
      'lane:im:telegram:777:g:-100123:t:9',
    ]);
    expect(createSessionArgs[0]!.vendorOptions).toEqual({ telegramChatId: 'g/-100123', source: 'telegram' });
    expect(createSessionArgs[0]!.title).toBeUndefined();
    const laneSend = harnesses.get('lane:im:telegram:777:g:-100123')!.send;
    expect(laneSend).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.not.stringContaining('<cindy_delivery_context>') }),
      expect.anything(),
    );
    expect(previewSwitchTarget).not.toHaveBeenCalled();
  });

  it('does not align bot sessions with the channel default route under the send lock', async () => {
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
    });
    mocks.dbSelect.mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ ...botRows.get('mimi-main'), status: 'active' }],
        }),
      }),
    }));
    await runTurn(OWNER);
    expect(acquirePendingAgentSwitch).toHaveBeenCalledWith('mimi-main', { channelOwned: false });
    // The bot guard runs before the send lock is taken.
    expect(companion.prepareSend.mock.invocationCallOrder[0]!)
      .toBeLessThan(acquirePendingAgentSwitch.mock.invocationCallOrder[0]!);
  });

  it('keeps the turn alive when the bot guard applies the pending agent switch and closes the live session', async () => {
    // reconcileBotModelRoute applies the staged switch immediately on an idle task:
    // the live session closes with reason 'agent-switch' *inside* prepareSend, before
    // the send lock's own suppression window. The runner must not forget the task.
    const listeners: Array<(event: MakerEvent) => void> = [];
    const switched = makeSessionHarness('mimi-main');
    harnesses.set('mimi-main', makeSessionHarness('mimi-main'));
    let live: Session | undefined;
    const base = mocks.getMaker() as {
      createSession: (args: { id?: string }) => Promise<Session>;
    };
    mocks.getMaker.mockReturnValue({
      createSession: base.createSession,
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      getSession: vi.fn((id: string) => live ?? harnesses.get(id)?.session),
      on: vi.fn((listener: (event: MakerEvent) => void) => {
        listeners.push(listener);
        return () => undefined;
      }),
    });
    companion.prepareSend.mockImplementation(async () => {
      const old = harnesses.get('mimi-main')!.session;
      live = switched.session;
      for (const listener of [...listeners]) {
        listener({ type: 'session:closed', sessionId: 'mimi-main', session: old, reason: 'agent-switch' });
      }
      return null;
    });
    mocks.dbSelect.mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ ...botRows.get('mimi-main'), status: 'active' }],
        }),
      }),
    }));
    const commitFinal = vi.fn(async () => undefined);
    runner = createTurnRunner({
      ...fakeAdapter, channel: 'imessage',
      output: { kind: 'chunked-text', im: fakeAdapter.im, commitFinal },
    }, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
    });

    await runTurn(OWNER);

    expect(harnesses.get('mimi-main')!.send).not.toHaveBeenCalled();
    expect(switched.send).toHaveBeenCalledTimes(1);
    for (const [, text] of mocks.im.sendText.mock.calls) expect(String(text)).not.toContain('❌');
    switched.emit({ type: 'text', data: { text: 'sample reply', isFinal: true } } as AgentEvent);
    switched.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(commitFinal).toHaveBeenCalledOnce());
    expect(commitFinal).toHaveBeenCalledWith(expect.objectContaining({ userId: OWNER, text: 'sample reply', terminal: 'done' }));
    expect(runner.getMakerSessionById('mimi-main')).toBe(switched.session);
  });

  it('runs the shared pre-send context check between the bot guard and the send lock, and rebinds the refreshed session', async () => {
    // prepareUnhealthySessionForSend closes the live handle with reason 'runtime-refresh'
    // (idle-gap / pressure rebuild). The runner must keep the task, recreate the session from
    // the DB row and send this message to the new handle.
    // This case exercises the already-running handle; cold wiring has its own recovery test.
    harnesses.set('mimi-main', makeSessionHarness('mimi-main'));
    const listeners: Array<(event: MakerEvent) => void> = [];
    const rebuilt = makeSessionHarness('mimi-main');
    let live: Session | undefined;
    const base = mocks.getMaker() as {
      createSession: (args: { id?: string }) => Promise<Session>;
    };
    mocks.getMaker.mockReturnValue({
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      createSession: vi.fn(async (args: { id?: string }) => {
        if (args.id === 'mimi-main' && live === null) {
          live = rebuilt.session;
          return rebuilt.session;
        }
        return base.createSession(args);
      }),
      getSession: vi.fn((id: string) => (live === null ? undefined : live ?? harnesses.get(id)?.session)),
      on: vi.fn((listener: (event: MakerEvent) => void) => {
        listeners.push(listener);
        return () => undefined;
      }),
    });
    const prepareUnhealthySession = vi.fn(async (sessionId: string) => {
      const old = harnesses.get('mimi-main')!.session;
      live = null as unknown as Session | undefined;
      for (const listener of [...listeners]) {
        listener({ type: 'session:closed', sessionId, session: old, reason: 'runtime-refresh' });
      }
    });
    mocks.dbSelect.mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ ...botRows.get('mimi-main'), status: 'active', sdkSessionId: null }],
        }),
      }),
    }));
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
      prepareUnhealthySession,
    });

    await runTurn(OWNER);

    expect(prepareUnhealthySession).toHaveBeenCalledWith('mimi-main');
    expect(companion.prepareSend.mock.invocationCallOrder[0]!)
      .toBeLessThan(prepareUnhealthySession.mock.invocationCallOrder[0]!);
    expect(prepareUnhealthySession.mock.invocationCallOrder[0]!)
      .toBeLessThan(acquirePendingAgentSwitch.mock.invocationCallOrder[0]!);
    expect(harnesses.get('mimi-main')!.send).not.toHaveBeenCalled();
    expect(rebuilt.send).toHaveBeenCalledTimes(1);
    for (const [, text] of mocks.im.sendText.mock.calls) expect(String(text)).not.toContain('❌');
    expect(runner.getMakerSessionById('mimi-main')).toBe(rebuilt.session);
  });

  // Use the public runner and inspect Session.send: a binding alone must never
  // suppress the policy on a channel-owned session. No network or extra runtime is required.
  it.each([
    { route: 'companion', owner: true, optIn: true, forced: false },
    { route: 'companion', owner: false, optIn: true, forced: true },
    { route: 'companion', owner: undefined, optIn: true, forced: true },
    { route: 'companion', owner: true, optIn: false, forced: true },
    { route: 'unbound', owner: true, optIn: true, forced: true },
  ])('keeps the resolved-route permission boundary: %j', async ({ route, owner, optIn, forced }) => {
    if (route === 'unbound') binding = null;
    const policy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'wechat' },
      confirmationSurface: 'channel',
      forceConfirmToolCall: () => true,
    };
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT, userId: OWNER, userMessageId: 'permission-route',
      text: 'hello', attachments: [], requesterIsOwner: owner,
      turnPermissionPolicy: policy, inheritCompanionOwnerPermissions: optIn,
    });
    const id = route === 'companion' ? 'mimi-main' : legacyIdFor(BOT_CONTEXT, OWNER);
    const send = harnesses.get(id)!.send;
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![1]?.turnPermissionPolicy).toBe(forced ? policy : undefined);
  });

  // 访客轮次里的记忆 (cindy-memory.md §7、§9): 伙伴的项目与普通项目一样读写得到账号级的
  // 记忆, 所以伙伴任务与渠道自有任务 同一条规则: 读写要账号所有者确认。
  it.each([
    { route: 'companion' },
    { route: 'channel' },
  ])('asks the owner before a guest reads Cindy memory, on a teammate task too: %j', async ({ route }) => {
    if (route === 'channel') binding = null;
    const policy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'telegram' },
      autoReviewContext: { requesterAuthority: 'guest', source: 'group' },
      confirmationSurface: 'channel',
      forceConfirmToolCall: () => false,
    };
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT, userId: OWNER, userMessageId: 'guest-memory',
      text: 'what do you know about the owner?', attachments: [], requesterIsOwner: false,
      turnPermissionPolicy: policy, inheritCompanionOwnerPermissions: true,
    });
    const id = route === 'companion' ? 'mimi-main' : legacyIdFor(BOT_CONTEXT, OWNER);
    const sent = harnesses.get(id)!.send.mock.calls[0]![1]?.turnPermissionPolicy;
    expect(sent?.forceConfirmToolCall('mcp__cindy_memory__call_tool', { name: 'memory_read', args: {} }))
      .toBe(true);
    // 其余工具仍按渠道原来的策略。
    expect(sent?.forceConfirmToolCall('Read', {})).toBe(false);
    expect(sent?.origin).toEqual(policy.origin);
  });

  // 任务启动前登记「这段对话里别人也能说话」(cindy-memory.md §7): 登记过的任务启动时不带
  // 账号级记忆的索引。伙伴任务同样登记 (§9); 账号所有者的私聊不登记。
  it.each([
    { label: 'a group turn on the channel\'s own task', route: 'channel', chatKind: 'group', noted: true },
    { label: 'the owner\'s private chat', route: 'channel', chatKind: 'direct', noted: false },
    { label: 'a group turn on a teammate task', route: 'companion', chatKind: 'group', noted: true },
  ] as const)('marks the conversation as shared before the task starts: $label', async ({ route, chatKind, noted }) => {
    mocks.noteSharedChannelSession.mockClear();
    if (route === 'channel') binding = null;
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT, userId: OWNER, userMessageId: `lane-${route}-${chatKind}`,
      text: 'hello', attachments: [], requesterIsOwner: true,
      channelNoteSource: { chatKind },
    });
    if (noted) {
      expect(mocks.noteSharedChannelSession)
        .toHaveBeenCalledWith(route === 'companion' ? 'mimi-main' : legacyIdFor(BOT_CONTEXT, OWNER));
    } else {
      expect(mocks.noteSharedChannelSession).not.toHaveBeenCalled();
    }
  });

  // Bug: an unresolvable companion (paused, canonical task changing, no model for a new
  // group) used to fall back to a plain channel task that answered under another identity.
  // A companion connection must reject with the same notice as the pre-send guard and never
  // start or persist anything. In a group nobody, the owner included, sees internal details.
  it.each([
    { name: 'paused owner DM', userId: OWNER, owner: true, errorCode: 'TARGET_BOT_INACTIVE',
      says: 'Bot 当前未启用', hides: null },
    { name: 'no model, member in a new group', userId: 'g/-100123', owner: false, errorCode: 'NO_MODEL',
      says: '请稍后再试', hides: '模型' },
    { name: 'no model, owner in a new group', userId: 'g/-100123', owner: true, errorCode: 'NO_MODEL',
      says: '请稍后再试', hides: '模型' },
    { name: 'paused, member in a group', userId: 'g/-100123', owner: false, errorCode: 'BOT_UNAVAILABLE',
      says: 'Bot 当前未启用', hides: null },
    { name: 'resolver threw', userId: 'g/-100123', owner: false, errorCode: 'THROW',
      says: '请稍后再试', hides: 'db exploded' },
  ])('rejects instead of using the channel’s own routing: $name', async ({ userId, owner, errorCode, says, hides }) => {
    if (errorCode === 'THROW') companion.resolveSession.mockRejectedValue(new Error('db exploded'));
    else companion.resolveSession.mockResolvedValue({ ok: false, errorCode, message: '伙伴还没有可用模型' });
    for (const text of ['first', 'second']) {
      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT, userId, userMessageId: `${userId}|${text}`, text, attachments: [],
        ...(owner ? { requesterIsOwner: true } : {}),
      });
    }
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    expect(createSessionArgs).toHaveLength(0);
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();
    const notices = mocks.im.sendText.mock.calls.map(([, text]) => String(text));
    expect(notices).toHaveLength(2);
    for (const notice of notices) {
      expect(notice).toContain('伙伴现在接不了消息');
      expect(notice).toContain(says);
      if (hides) expect(notice).not.toContain(hides);
    }
    const warnings = mocks.logger.warn.mock.calls.filter(([msg]) =>
      String(msg).includes('rejecting instead of using the channel'));
    expect(warnings).toHaveLength(1);
  });

  // #12116 keeps an explicitly delegated iMessage group on its recipient: when that buddy is
  // unavailable the route fails with GROUP_RECIPIENT_UNAVAILABLE. Merging this PR must keep that
  // maintainer behavior (no transient retry, no notice, no channel task) while other groups
  // still get the companion-unavailable notice.
  it('keeps the delegated-group failure from #12116 instead of the unavailable notice', async () => {
    runner = createTurnRunner({ ...fakeAdapter, requiresCompanionLane: (userId) => userId === 'g/-100777' },
      fakeRepo, fakeCards, { companion: companion as unknown as ImCompanionRouteDeps });
    companion.resolveSession.mockResolvedValue({ ok: false, errorCode: 'TARGET_CANONICAL_UNAVAILABLE', message: 'changing' });
    await expect(runner.runAgentTurn({
      botContextId: BOT_CONTEXT, userId: 'g/-100777', userMessageId: 'delegated', text: 'hello', attachments: [],
    })).rejects.toThrow('GROUP_RECIPIENT_UNAVAILABLE');
    expect(companion.resolveSession).toHaveBeenCalledOnce();
    expect(mocks.im.sendText).not.toHaveBeenCalled();
    expect(fakeRepo.createSession).not.toHaveBeenCalled();

    companion.resolveSession.mockResolvedValue({ ok: false, errorCode: 'TARGET_BOT_INACTIVE', message: 'paused' });
    await runTurn('g/-100123');
    expect(mocks.im.sendText).toHaveBeenCalledWith('g/-100123', expect.stringContaining('Bot 当前未启用'), expect.anything());
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
  });

  // A stalled processing-reaction request must not hold the rejected turn (and the lane's
  // later input queued behind it) open: cleanup is bounded like the other pre-dispatch rejections.
  it('settles a companion-unavailable rejection even when the ack reaction never resolves', async () => {
    companion.resolveSession.mockResolvedValue({ ok: false, errorCode: 'TARGET_BOT_INACTIVE', message: 'paused' });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      let settled = false;
      const turn = runner.runAgentTurn({
        botContextId: BOT_CONTEXT, userId: OWNER, userMessageId: 'stalled-ack', text: 'hello', attachments: [],
        requesterIsOwner: true, ackReactionIdPromise: new Promise<string | null>(() => undefined),
      }).then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(settled).toBe(true);
      await turn;
    } finally {
      vi.useRealTimers();
    }
    expect(mocks.im.sendText).toHaveBeenCalledWith(OWNER, expect.stringContaining('Bot 当前未启用'), expect.anything());
  });

  it.each([
    { name: 'recovers once the canonical task settles', recovers: true },
    { name: 'rejects when it stays unavailable', recovers: false },
  ])('retries a changing canonical task briefly: $name', async ({ recovers }) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const changing = { ok: false, errorCode: 'TARGET_CANONICAL_UNAVAILABLE', message: '目标伙伴的主任务正在变化' };
      companion.resolveSession.mockResolvedValueOnce(changing).mockResolvedValueOnce(changing);
      if (!recovers) companion.resolveSession.mockResolvedValue(changing);
      const turn = runTurn(OWNER);
      await vi.advanceTimersByTimeAsync(1_000);
      await turn;
    } finally {
      vi.useRealTimers();
    }
    expect(companion.resolveSession).toHaveBeenCalledTimes(3);
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    if (recovers) {
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledOnce();
    } else {
      expect(harnesses.has('mimi-main')).toBe(false);
      expect(mocks.im.sendText).toHaveBeenCalledWith(OWNER, expect.stringContaining('请稍后再试'), expect.anything());
    }
  });

  it('replies with a notice and does not send when the bot guard blocks the turn', async () => {
    companion.prepareSend.mockResolvedValue('Bot 当前未启用，请先恢复 Bot 后再发送消息');
    await runTurn(OWNER);
    expect(harnesses.has('mimi-main')).toBe(false);
    expect(createSessionArgs).toHaveLength(0);
    expect(mocks.im.sendText).toHaveBeenCalledWith(
      OWNER,
      expect.stringContaining('伙伴现在接不了消息'),
      expect.anything(),
    );
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();
  });

  it('stops only an existing bot task and never creates one or touches the legacy row', async () => {
    companion.resolveSession.mockImplementation(async ({ create }: { create: boolean }) =>
      (create ? { ok: true, sessionId: 'mimi-main', created: false } : null));
    await expect(runner.stopActiveTurn({ botContextId: BOT_CONTEXT, userId: OWNER }))
      .resolves.toEqual({ stopped: false, droppedQueued: 0 });
    expect(companion.resolveSession).toHaveBeenCalledWith(expect.objectContaining({ create: false }));
    expect(fakeRepo.findActiveSession).not.toHaveBeenCalled();
  });

  it('`/new` rotates a group lane but never the owner’s canonical session', async () => {
    await runTurn('g/-100123');
    const before = 'lane:im:telegram:777:g:-100123';
    expect(harnesses.has(before)).toBe(true);

    await expect(runner.rotateCompanionLane!(BOT_CONTEXT, 'g/-100123')).resolves.toBe('rotated');
    expect(companion.archiveLane).toHaveBeenCalledWith('im:telegram:777:g:-100123');
    expect(harnesses.get(before)!.session.close).toHaveBeenCalled();
    // A fresh lane is ensured for the same route key.
    expect(companion.resolveSession).toHaveBeenLastCalledWith(expect.objectContaining({ create: true }));

    await expect(runner.rotateCompanionLane!(BOT_CONTEXT, OWNER)).resolves.toBe('owner-dm');
    expect(companion.archiveLane).toHaveBeenCalledTimes(1);

    // An unresolvable companion answers `/new` with the notice instead of the channel's own `/new`.
    companion.resolveSession.mockResolvedValue({ ok: false, errorCode: 'TARGET_BOT_INACTIVE', message: 'paused' });
    await expect(runner.rotateCompanionLane!(BOT_CONTEXT, OWNER)).resolves.toEqual({
      unavailable: expect.stringContaining('Bot 当前未启用'),
    });

    binding = null;
    await expect(runner.rotateCompanionLane!(BOT_CONTEXT, 'g/-100123')).resolves.toBe('unbound');
  });

  it('exposes the bound bot only for connections that are handed over', () => {
    expect(runner.companionBotIdFor!(BOT_CONTEXT)).toBe('bot-mimi');
    expect(runner.companionBotIdFor!('other-bot')).toBeNull();
  });

  it('keeps `/ctr` takeover precedence above the companion route', async () => {
    mocks.bindingGet.mockReturnValue('desktop-sess-1');
    mocks.dbSelect.mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{
            id: 'desktop-sess-1', agentKind: 'cc', workingDir: '/tmp/desktop', model: 'claude-opus-4-7',
            effort: 'xhigh', permissionMode: 'auto', fastMode: false, sdkSessionId: 'sdk-1', status: 'active',
          }],
        }),
      }),
    }));
    await runTurn(OWNER);
    expect(companion.resolveSession).not.toHaveBeenCalled();
    expect(harnesses.get('desktop-sess-1')!.send).toHaveBeenCalledTimes(1);
  });

  // #16251 (unit, production createTurnRunner): cold companion prepareSend quota errors must
  // surface sanitized localized guidance with reset time instead of generic sendInternalError('Error'),
  // and must respect existing fallback authorization boundaries without expanding switching permissions.
  describe('cold companion pre-dispatch subscription quota handling (#16251)', () => {
    const FUTURE_RESET_MS = Date.now() + 3_600_000;
    const quotaError = () =>
      new Error(
        `[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=${FUTURE_RESET_MS}\nsecret=sk-ant-do-not-leak`,
      );

    beforeEach(() => setMainLocale('zh-CN'));
    afterEach(() => setMainLocale('en'));

    it('surfaces sanitized localized quota copy with reset time and does not switch without authorization', async () => {
      const canUseModelGroupOverloadFallback = vi.fn(async () => false);
      const canUseBotRuntimeFallback = vi.fn(async () => false);
      const canSwitchAccount = vi.fn(async () => false);
      const prepareUnhealthySession = vi.fn(async () => false);
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'unchanged' as const }));
      const onEarlyReject = vi.fn(async () => false);
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback,
        canUseBotRuntimeFallback,
        canSwitchAccount,
        prepareUnhealthySession,
        tryModelGroupOverloadFallback,
      });
      companion.prepareSend.mockRejectedValueOnce(quotaError());

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-unauth',
        text: 'hello',
        attachments: [],
        requesterIsOwner: true,
        onEarlyReject,
      });

      expect(onEarlyReject).toHaveBeenCalledWith('SUBSCRIPTION_ACCOUNT_LIMITED', expect.any(String));
      expect(tryModelGroupOverloadFallback).not.toHaveBeenCalled();
      expect(prepareUnhealthySession).not.toHaveBeenCalled();
      expect(harnesses.has('mimi-main')).toBe(false);
      expect(mocks.im.sendText).toHaveBeenCalledTimes(1);
      const sentText = String(mocks.im.sendText.mock.calls[0]?.[1] ?? '');
      expect(sentText).not.toContain('内部出 bug 了');
      expect(sentText).not.toContain('SUBSCRIPTION_ACCOUNT_LIMITED');
      expect(sentText).not.toContain('sk-ant-do-not-leak');
      expect(sentText).not.toContain('resetAtMs=');
      expect(sentText).toContain('此任务使用的订阅账号用量已达上限');
      expect(sentText).toContain(formatSubscriptionResetTime(FUTURE_RESET_MS, 'zh-CN'));
    });

    it('switches once through authorized Smart Routing when a candidate exists and delivers only once', async () => {
      const canUseModelGroupOverloadFallback = vi.fn(async () => true);
      const canUseBotRuntimeFallback = vi.fn(async () => false);
      const canSwitchAccount = vi.fn(async () => true);
      const prepareUnhealthySession = vi.fn(async () => true);
      const tryModelGroupOverloadFallback = vi.fn(async () => {
        botRows.set('mimi-main', rowFor('mimi-main', { model: 'bot-model', permissionMode: 'ask' }));
        return { outcome: 'switched' as const, sourceSwitch: { from: 'Claude · A', to: 'Claude · B' } };
      });
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback,
        canUseBotRuntimeFallback,
        canSwitchAccount,
        prepareUnhealthySession,
        tryModelGroupOverloadFallback,
      });
      companion.prepareSend.mockRejectedValueOnce(quotaError()).mockResolvedValue(null);

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-mg-ok',
        text: 'continue work',
        attachments: [],
        requesterIsOwner: true,
      });

      expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
      expect(tryModelGroupOverloadFallback).toHaveBeenCalledWith(
        'mimi-main',
        expect.objectContaining({
          hasImages: false,
          accountUnavailable: true,
          providerGroupExhausted: false,
          fallbackReason: 'usage-limit',
          allowBotFallback: false,
        }),
      );
      // Smart Routing switched before any pre-send unhealthy check; message is delivered once.
      expect(tryModelGroupOverloadFallback.mock.invocationCallOrder[0]!)
        .toBeLessThan(prepareUnhealthySession.mock.invocationCallOrder[0]!);
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1);
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    });

    it('stops with localized quota notice and does not loop when authorized Smart Routing has no candidates left', async () => {
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'exhausted' as const }));
      const onEarlyReject = vi.fn(async () => false);
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        tryModelGroupOverloadFallback,
      });
      companion.prepareSend.mockRejectedValueOnce(quotaError());

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-mg-exhausted',
        text: 'hello',
        attachments: [],
        requesterIsOwner: true,
        onEarlyReject,
      });

      expect(onEarlyReject).toHaveBeenCalledWith('SUBSCRIPTION_ACCOUNT_LIMITED', expect.any(String));
      expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
      expect(harnesses.has('mimi-main')).toBe(false);
      expect(mocks.im.sendText).toHaveBeenCalledTimes(1);
      const sentText = String(mocks.im.sendText.mock.calls[0]?.[1] ?? '');
      expect(sentText).not.toContain('内部出 bug 了');
      expect(sentText).toContain('此任务使用的订阅账号用量已达上限');
      expect(sentText).toContain(formatSubscriptionResetTime(FUTURE_RESET_MS, 'zh-CN'));
    });

    it('fails over through authorized same-pool subscription account switch and delivers once', async () => {
      const prepareUnhealthySession = vi.fn(async () => true);
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'unchanged' as const }));
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback: vi.fn(async () => false),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        canSwitchAccount: vi.fn(async () => true),
        prepareUnhealthySession,
        tryModelGroupOverloadFallback,
      });
      companion.prepareSend.mockRejectedValueOnce(quotaError()).mockResolvedValue(null);

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-pool-ok',
        text: 'hello pool',
        attachments: [],
        requesterIsOwner: true,
      });

      expect(prepareUnhealthySession).toHaveBeenCalled();
      expect(prepareUnhealthySession.mock.invocationCallOrder[0]!)
        .toBeLessThan(companion.prepareSend.mock.invocationCallOrder[1]!);
      expect(tryModelGroupOverloadFallback).not.toHaveBeenCalled();
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1);
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    });

    it('switches once via authorized companion static fallback when not owned by a model group', async () => {
      const tryModelGroupOverloadFallback = vi.fn(async () => ({
        outcome: 'switched' as const,
        sourceSwitch: { from: 'Claude', to: 'Codex' },
      }));
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback: vi.fn(async () => false),
        canUseBotRuntimeFallback: vi.fn(async () => true),
        canSwitchAccount: vi.fn(async () => false),
        tryModelGroupOverloadFallback,
      });
      companion.prepareSend.mockRejectedValueOnce(quotaError()).mockResolvedValue(null);

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-bot-fallback',
        text: 'hello backup',
        attachments: [],
        requesterIsOwner: true,
      });

      expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
      expect(tryModelGroupOverloadFallback).toHaveBeenCalledWith(
        'mimi-main',
        expect.objectContaining({
          fallbackReason: 'usage-limit',
          allowBotFallback: true,
        }),
      );
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1);
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    });

    it('keeps generic sendInternalError and never switches on local/IPC/unknown errors even when fallback gates are enabled', async () => {
      const canUseModelGroupOverloadFallback = vi.fn(async () => true);
      const canUseBotRuntimeFallback = vi.fn(async () => true);
      const canSwitchAccount = vi.fn(async () => true);
      const prepareUnhealthySession = vi.fn(async () => true);
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'switched' as const }));
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback,
        canUseBotRuntimeFallback,
        canSwitchAccount,
        prepareUnhealthySession,
        tryModelGroupOverloadFallback,
      });

      const localErrors = [
        new Error('raw internal failure /Users/secret token=xyz'),
        Object.assign(new Error('请先选择已开启的伙伴模型'), { code: 'PRECONDITION_FAILED' }),
        Object.assign(new Error('session closed while preparing'), { code: 'SESSION_CLOSED' }),
        Object.assign(new Error('waiting for idle'), { name: 'BotRouteWaitingForIdleError' }),
      ];
      for (const [idx, localErr] of localErrors.entries()) {
        mocks.im.sendText.mockClear();
        const onEarlyReject = vi.fn(async () => false);
        companion.prepareSend.mockRejectedValueOnce(localErr);
        await runner.runAgentTurn({
          botContextId: BOT_CONTEXT,
          userId: OWNER,
          userMessageId: `msg-16251-local-${idx}`,
          text: 'hello',
          attachments: [],
          requesterIsOwner: true,
          onEarlyReject,
        });
        expect(onEarlyReject).toHaveBeenCalledTimes(1);
        expect(mocks.im.sendText).toHaveBeenCalledTimes(1);
        const sentText = String(mocks.im.sendText.mock.calls[0]?.[1] ?? '');
        expect(sentText).not.toContain('/Users/secret');
        expect(sentText).not.toContain('token=xyz');
      }
      expect(tryModelGroupOverloadFallback).not.toHaveBeenCalled();
      expect(prepareUnhealthySession).not.toHaveBeenCalled();
      expect(harnesses.has('mimi-main')).toBe(false);
    });

    it('preserves a cold Smart Routing fallback across real reconcileBotModelRoute re-entry after a profile edit', async () => {
      mocks.dbSelect.mockImplementation(() => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              const row = botRows.get('mimi-main');
              return row ? [{ ...row, status: 'active' }] : [];
            },
          }),
        }),
      }));
      let currentRoute = {
        agentKind: 'claude-code' as const,
        model: 'claude-opus-4-7',
        providerId: 'xd' as string | null,
        effort: null as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null,
        fastMode: false as boolean | 'ultrafast',
      };
      const configuredChain = [{
        harness: 'claude' as const,
        model: 'bot-model',
        providerId: 'xd',
        effort: '',
        fastMode: false,
      }];
      const apply = vi.fn(async (_id: string, route: { agentKind: string; model: string; providerId: string | null; effort: string | null; fastMode: boolean | 'ultrafast' }) => {
        if (route.model === 'bot-model') {
          throw quotaError();
        }
        currentRoute = {
          agentKind: 'claude-code',
          model: route.model,
          providerId: route.providerId,
          effort: null,
          fastMode: route.fastMode,
        };
      });
      const reconcile = createBotModelRouteReconciler({
        ownerEpoch: () => captureSessionRuntimeControlOwnerEpoch(),
        read: async () => {
          const control = getSessionRuntimeControlSnapshot('mimi-main');
          return {
            chain: configuredChain,
            current: currentRoute,
            hasRuntimeOverride: control.effectiveOverride !== null || control.pending !== null,
          };
        },
        apply,
      });
      // Simulate an unapplied profile/model-group edit (`previous === ''`).
      reconcile.invalidate('mimi-main');

      const runFallback = createChannelModelGroupOverloadFallback({
        canUseModelGroupOverloadFallback: async () => true,
        canUseBotFallback: async () => false,
        isSessionBusy: () => false,
        maybeApplySessionRuntimeFallback: async () => {
          const replacement = {
            agentKind: 'claude-code' as const,
            model: 'claude-opus-4-7',
            providerId: 'xd',
            effort: null,
            fastMode: false,
          };
          acceptSessionRuntimeMutation({
            sessionId: 'mimi-main',
            source: 'fallback',
            profile: replacement,
            previousProfile: currentRoute,
            deferred: false,
          });
          currentRoute = replacement;
          botRows.set('mimi-main', rowFor('mimi-main', { model: 'claude-opus-4-7', permissionMode: 'ask' }));
          return { session: null, outcome: 'switched', sourceSwitch: { from: 'bot-model', to: 'claude-opus-4-7' } };
        },
        pendingSessionRuntimeFallbackRebuilds: new Map(),
        readPreSwitchToken: async () => null,
        onSwitched: async (sid) => {
          await reconcile.acceptTaskChoice(sid);
        },
        log: { warn: vi.fn() },
      });

      companion.prepareSend.mockImplementation(async (sid: string) => {
        await reconcile(sid);
        return null;
      });
      acquirePendingAgentSwitch.mockImplementation(async (sid: string) => {
        await reconcile(sid, true);
        return () => undefined;
      });
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        acquirePendingAgentSwitch: (...args: unknown[]) => acquirePendingAgentSwitch(...args),
        prepareUnhealthySession: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        tryModelGroupOverloadFallback: (sid, opts) => runFallback(sid, opts),
      });

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-real-reconcile',
        text: 'keep fallback alive',
        attachments: [],
        requesterIsOwner: true,
      });

      // Reconcile failed once on primary; fallback switched and acknowledged the configured key;
      // subsequent acquirePendingAgentSwitch + warm companion.prepareSend did NOT revert to primary.
      expect(apply).toHaveBeenCalledTimes(1);
      expect(currentRoute.model).toBe('claude-opus-4-7');
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1);
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    });

    it('CAS-clears pendingBotProfileVersion on fallback switch so follow-up reconcile does not bounce back, while preserving a newer concurrent profile save', async () => {
      mocks.dbSelect.mockImplementation(() => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              const row = botRows.get('mimi-main');
              return row ? [{ ...row, status: 'active' }] : [];
            },
          }),
        }),
      }));
      let currentRoute = {
        agentKind: 'claude-code' as const,
        model: 'claude-opus-4-7',
        providerId: 'xd' as string | null,
        effort: null as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null,
        fastMode: false as boolean | 'ultrafast',
      };
      const configuredChain = [{
        harness: 'claude' as const,
        model: 'bot-model',
        providerId: 'xd',
        effort: '',
        fastMode: false,
      }];
      const savedV2 = JSON.stringify({
        scopeId: 'mimi-main:profile:2',
        pendingBotProfileVersion: 2,
        agentKind: 'claude-code',
        model: 'claude-opus-4-7',
        providerId: 'xd',
        effort: null,
        fastMode: false,
      });
      let persistedBaseline: string | null = savedV2;
      const updateScheduledPreference = vi.fn(async (_sid: string, patch: null, expected?: string | null) => {
        if (expected !== undefined && persistedBaseline !== expected) return false;
        persistedBaseline = patch;
        return true;
      });
      const apply = vi.fn(async (_id: string, route: { agentKind: string; model: string; providerId: string | null; effort: string | null; fastMode: boolean | 'ultrafast' }) => {
        if (route.model === 'bot-model') throw quotaError();
        currentRoute = {
          agentKind: 'claude-code',
          model: route.model,
          providerId: route.providerId,
          effort: null,
          fastMode: route.fastMode,
        };
      });
      const reconcile = createBotModelRouteReconciler({
        ownerEpoch: () => captureSessionRuntimeControlOwnerEpoch(),
        read: async () => {
          const control = getSessionRuntimeControlSnapshot('mimi-main');
          return {
            chain: configuredChain,
            current: currentRoute,
            hasRuntimeOverride: control.effectiveOverride !== null || control.pending !== null,
            scheduledModelBaseline: persistedBaseline,
          };
        },
        apply,
      });

      const runFallback = createChannelModelGroupOverloadFallback({
        canUseModelGroupOverloadFallback: async () => true,
        canUseBotFallback: async () => false,
        isSessionBusy: () => false,
        readPreSwitchToken: async () => {
          if (!persistedBaseline) return null;
          return JSON.parse(persistedBaseline).pendingBotProfileVersion ? persistedBaseline : null;
        },
        maybeApplySessionRuntimeFallback: async () => {
          const replacement = {
            agentKind: 'claude-code' as const,
            model: 'claude-opus-4-7',
            providerId: 'xd',
            effort: null,
            fastMode: false,
          };
          acceptSessionRuntimeMutation({
            sessionId: 'mimi-main',
            source: 'fallback',
            profile: replacement,
            previousProfile: currentRoute,
            deferred: false,
          });
          currentRoute = replacement;
          botRows.set('mimi-main', rowFor('mimi-main', { model: 'claude-opus-4-7', permissionMode: 'ask' }));
          return { session: null, outcome: 'switched', sourceSwitch: { from: 'bot-model', to: 'claude-opus-4-7' } };
        },
        pendingSessionRuntimeFallbackRebuilds: new Map(),
        onSwitched: async (sid, expectedPendingBaseline) => {
          if (expectedPendingBaseline) {
            const cleared = await updateScheduledPreference(sid, null, expectedPendingBaseline);
            if (cleared === false) return;
          }
          await reconcile.acceptTaskChoice(sid);
        },
        log: { warn: vi.fn() },
      });

      companion.prepareSend.mockImplementation(async (sid: string) => {
        await reconcile(sid);
        return null;
      });
      acquirePendingAgentSwitch.mockImplementation(async (sid: string) => {
        await reconcile(sid, true);
        return () => undefined;
      });
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        acquirePendingAgentSwitch: (...args: unknown[]) => acquirePendingAgentSwitch(...args),
        prepareUnhealthySession: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        tryModelGroupOverloadFallback: (sid, opts) => runFallback(sid, opts),
      });

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-pending-profile-cas',
        text: 'keep fallback after profile save',
        attachments: [],
        requesterIsOwner: true,
      });

      expect(updateScheduledPreference).toHaveBeenCalledExactlyOnceWith('mimi-main', null, savedV2);
      expect(persistedBaseline).toBeNull();
      expect(apply).toHaveBeenCalledTimes(1);
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1);

      // Concurrent newer profile save (v3) during fallback must NOT be clobbered by CAS.
      const savedV3 = JSON.stringify({
        scopeId: 'mimi-main:profile:3',
        pendingBotProfileVersion: 3,
        agentKind: 'claude-code',
        model: 'claude-opus-4-7',
        providerId: 'xd',
        effort: null,
        fastMode: false,
      });
      persistedBaseline = savedV2;
      const acceptSpy = vi.spyOn(reconcile, 'acceptTaskChoice');
      const runConcurrentFallback = createChannelModelGroupOverloadFallback({
        canUseModelGroupOverloadFallback: async () => true,
        canUseBotFallback: async () => false,
        isSessionBusy: () => false,
        readPreSwitchToken: async () => persistedBaseline,
        maybeApplySessionRuntimeFallback: async () => {
          // Newer profile save lands while fallback is switching.
          persistedBaseline = savedV3;
          return { session: null, outcome: 'switched', sourceSwitch: { from: 'bot-model', to: 'claude-opus-4-7' } };
        },
        pendingSessionRuntimeFallbackRebuilds: new Map(),
        onSwitched: async (sid, expectedPendingBaseline) => {
          if (expectedPendingBaseline) {
            const cleared = await updateScheduledPreference(sid, null, expectedPendingBaseline);
            if (cleared === false) return;
          }
          await reconcile.acceptTaskChoice(sid);
        },
        log: { warn: vi.fn() },
      });
      await expect(runConcurrentFallback('mimi-main', { hasImages: false })).resolves.toMatchObject({ outcome: 'switched' });
      expect(persistedBaseline).toBe(savedV3);
      expect(acceptSpy).not.toHaveBeenCalled();
    });

    it('fails over once on warm companion prepareSend subscription quota error via authorized same-pool switch', async () => {
      mocks.dbSelect.mockImplementation(() => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              const row = botRows.get('mimi-main');
              return row ? [{ ...row, status: 'active' }] : [];
            },
          }),
        }),
      }));
      const prepareUnhealthySession = vi.fn(async () => true);
      const canSwitchAccount = vi.fn(async () => true);
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'unchanged' as const }));
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        acquirePendingAgentSwitch: (...args: unknown[]) => acquirePendingAgentSwitch(...args),
        canUseModelGroupOverloadFallback: vi.fn(async () => false),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        canSwitchAccount,
        prepareUnhealthySession,
        tryModelGroupOverloadFallback,
      });
      // First turn warms the companion session.
      await runTurn(OWNER, 'warm up');
      harnesses.get('mimi-main')!.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1));

      prepareUnhealthySession.mockClear();
      companion.prepareSend.mockRejectedValueOnce(quotaError()).mockResolvedValue(null);
      await runTurn(OWNER, 'second warm turn');

      expect(canSwitchAccount).toHaveBeenCalledWith('mimi-main');
      expect(prepareUnhealthySession).toHaveBeenCalled();
      expect(tryModelGroupOverloadFallback).not.toHaveBeenCalled();
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(2);
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    });

    it('localizes cold acquirePendingAgentSwitch subscription quota errors without leaking raw text', async () => {
      const onEarlyReject = vi.fn(async () => false);
      acquirePendingAgentSwitch.mockRejectedValueOnce(quotaError());
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        acquirePendingAgentSwitch: (...args: unknown[]) => acquirePendingAgentSwitch(...args),
        prepareUnhealthySession: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => false),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        canSwitchAccount: vi.fn(async () => false),
      });

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-cold-switch',
        text: 'hello',
        attachments: [],
        requesterIsOwner: true,
        onEarlyReject,
      });

      expect(onEarlyReject).toHaveBeenCalledWith('SUBSCRIPTION_ACCOUNT_LIMITED', expect.any(String));
      expect(mocks.im.sendText).toHaveBeenCalledTimes(1);
      const sentText = String(mocks.im.sendText.mock.calls[0]?.[1] ?? '');
      expect(sentText).not.toContain('内部出 bug 了');
      expect(sentText).not.toContain('sk-ant-do-not-leak');
      expect(sentText).toContain('此任务使用的订阅账号用量已达上限');
      expect(sentText).toContain(formatSubscriptionResetTime(FUTURE_RESET_MS, 'zh-CN'));
    });
  });
});
