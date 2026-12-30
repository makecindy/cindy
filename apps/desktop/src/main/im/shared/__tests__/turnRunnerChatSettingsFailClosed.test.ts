import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, PermissionMode, Session, SessionSendResult, TurnPermissionPolicy } from '@cindy/maker-core';
import type { ChannelIM } from '@cindy/im';

const mocks = vi.hoisted(() => ({
  root: '',
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  im: {
    getStatus: vi.fn(() => ({ kind: 'connected' as const, appId: '777' })),
    reactToMessage: vi.fn(async () => '👀'),
    removeMessageReaction: vi.fn(async () => undefined),
    sendText: vi.fn(async () => ({ messageId: 'm' })),
    sendMarkdownText: vi.fn(async () => ({ messageId: 'm' })),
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
  stopSessionTurnExplicitly: vi.fn(async () => undefined),
  onSilentStopSettled: vi.fn(() => vi.fn()),
  rejectAllPending: vi.fn(() => []),
  dbSelect: vi.fn(),
}));

vi.mock('electron', () => ({ app: { getPath: () => mocks.root || '/tmp/never-used-936-tr' } }));
vi.mock('../../../appSessionState.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../appSessionState.js')>()),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(mocks.root, ...parts),
}));
vi.mock('../../../logger', () => ({ createLogger: () => mocks.logger, maskPath: (p: string) => p }));
vi.mock('../../../maker-host', () => ({ getMaker: mocks.getMaker }));
vi.mock('../../../maker-host/createDesktopProviderService', () => ({
  getDesktopProviderService: () => ({ listProviders: mocks.listProviders }),
}));
vi.mock('../../../localDb/client/current', () => ({
  getCurrentDbClientSnapshot: () => null,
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

import * as control from '../../../maker-ipc/register';
import { getMaker } from '../../../maker-host';
import { readXdGatewayApiKey } from '../apiKey';
import { persistUserMessage } from '../../messagePersistence';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';
import { createTurnRunner, type ImTurnRunner } from '../turnRunner';
import type { ImCardBuilders } from '../cardBuilders';
import type { ImSessionRepo, ImSessionRow } from '../sessionRepo';
import type { ImChannelAdapter } from '../types';
import type { ImCompanionRouteDeps } from '../imBotBindingRoute';
import { ui as telegramUi } from '../../telegram/uiText';
import { imChatSettingsFile, __testing as storeTesting } from '../chatSettingsStore.js';
import { registerImChatSource, unregisterImChatSource, type ImChatSource } from '../chatSources.js';
import { temporaryImPermissionForDispatch } from '../temporaryTurnPermission.js';

bindImRuntimeFixture({
  maker: getMaker,
  isExecutionPaused: () => false,
  createSession: (options) => getMaker().createSession(options),
  sessionControl: control,
  listProviders: mocks.listProviders,
  persistUserMessage,
  readGatewayKey: readXdGatewayApiKey,
  pendingHandoff: { peek: async () => null, consume: () => undefined },
});

interface PermissionHarness {
  session: Session;
  send: ReturnType<typeof vi.fn>;
  setPermissionModeIfUnchanged: ReturnType<typeof vi.fn>;
  capturedTemporary: Array<ReturnType<typeof temporaryImPermissionForDispatch>>;
  afterTurnReservedError: unknown;
  emit(event: AgentEvent): void;
}

function makePermissionSessionHarness(sessionId: string, initialMode: string): PermissionHarness {
  const listeners: Array<(event: AgentEvent) => void> = [];
  const capturedTemporary: Array<ReturnType<typeof temporaryImPermissionForDispatch>> = [];
  let state = { mode: initialMode, generation: 1 };
  let afterTurnReservedError: unknown = null;

  const setPermissionModeIfUnchanged = vi.fn(async (expected: { mode: string; generation: number }, nextMode: string) => {
    if (state.mode !== expected.mode || state.generation !== expected.generation) return false;
    state = { mode: nextMode, generation: state.generation + 1 };
    return true;
  });

  const harness: PermissionHarness = {
    session: null as unknown as Session,
    send: null as unknown as ReturnType<typeof vi.fn>,
    setPermissionModeIfUnchanged,
    capturedTemporary,
    get afterTurnReservedError() {
      return afterTurnReservedError;
    },
    emit(event: AgentEvent) {
      for (const listener of [...listeners]) listener(event);
    },
  };

  const send = vi.fn(
    async (
      _message: Parameters<Session['send']>[0],
      opts?: Parameters<Session['send']>[1],
    ): Promise<SessionSendResult> => {
      try {
        await opts?.afterTurnReserved?.();
      } catch (err) {
        afterTurnReservedError = err;
        throw err;
      }
      capturedTemporary.push(temporaryImPermissionForDispatch(harness.session));
      await opts?.onAccepted?.();
      return { accepted: true } as SessionSendResult;
    },
  );

  harness.send = send;
  harness.session = {
    id: sessionId,
    workDir: '/tmp/wd',
    agentKind: 'claude-code',
    instanceId: `${sessionId}-instance`,
    get stablePermissionModeState() {
      return state;
    },
    capabilities: {
      setPermissionModeMidSession: { supported: true },
      permissionModes: [{ id: 'ask' }, { id: 'auto' }, { id: 'bypassPermissions' }],
      turnPermissionPolicy: { supported: { supported: true }, unsupportedPermissionModes: [] },
    },
    setPermissionModeIfUnchanged,
    abort: vi.fn(async () => undefined),
    send,
    isTurnRunning: vi.fn(() => false),
    getStatus: vi.fn(() => 'active'),
    hasStartedClosing: vi.fn(() => false),
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.push(listener);
      return () => {
        const idx = listeners.indexOf(listener);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    setInteractionListener: vi.fn(),
    acquireTurnLease: vi.fn(() => () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as Session;

  return harness;
}

describe('936 turnRunner companionGroupPermission fail-closed', () => {
  const BOT_CONTEXT = '777';
  const CHAT_ID = '-100123';
  const LANE_USER = `g/${CHAT_ID}`;
  const tempDirs: string[] = [];
  const harnesses = new Map<string, PermissionHarness>();
  const botRows = new Map<string, ImSessionRow>();
  let runner: ImTurnRunner;
  let chatSource: ImChatSource;
  let platformApproved = true;

  function makeRoot(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    mocks.root = dir;
    tempDirs.push(dir);
    return dir;
  }

  function rowFor(id: string, permissionMode: PermissionMode = 'bypassPermissions'): ImSessionRow {
    return {
      id,
      agentKind: 'claude-code',
      workingDir: '/tmp/wd',
      model: 'bot-model',
      effort: 'xhigh',
      permissionMode,
      fastMode: false,
      sdkSessionId: null,
      providerId: null,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    storeTesting.resetCache();
    harnesses.clear();
    botRows.clear();
    platformApproved = true;
    mocks.im.getStatus.mockReturnValue({ kind: 'connected', appId: BOT_CONTEXT });
    mocks.im.startStreamingText.mockResolvedValue({
      messageId: 'm-1',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(async () => undefined),
      addExtraImageAbsPath: vi.fn(),
      close: vi.fn(),
    });
    mocks.readXdGatewayApiKey.mockReturnValue('sk-test');
    mocks.listProviders.mockResolvedValue([
      {
        id: 'xd',
        name: 'XD',
        source: 'builtin',
        connected: true,
        agents: ['claude-code'],
        models: { 'claude-code': [{ id: 'bot-model' }] },
        routing: { 'claude-code': { upstream: 'https://gateway.example', authStrategy: 'gateway-key' } },
      },
    ]);
    mocks.bindingGet.mockReturnValue(null);
    mocks.persistUserMessage.mockResolvedValue({ clientId: 'client-1' });
    mocks.dbSelect.mockImplementation(() => ({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    }));
    mocks.getMaker.mockReturnValue({
      getSession: vi.fn((id: string) => harnesses.get(id)?.session),
      on: vi.fn(() => () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      createSession: vi.fn(async (args: { id?: string; permissionMode?: string }) => {
        const id = args.id ?? 'anon';
        let existing = harnesses.get(id);
        if (!existing) {
          existing = makePermissionSessionHarness(id, args.permissionMode ?? 'bypassPermissions');
          harnesses.set(id, existing);
        }
        return existing.session;
      }),
    });

    chatSource = {
      botId: () => BOT_CONTEXT,
      connected: () => true,
      members: {
        get: (chatId) => chatId === CHAT_ID && platformApproved,
        set: () => true,
      },
    };
    registerImChatSource('telegram', chatSource);

    const repo: ImSessionRepo = {
      sessionIdFor: (bot, user) => `telegram_${bot}_${user.replace(/\//g, '-')}`,
      peekSession: async () => null,
      peekSessionById: vi.fn(async (id: string) => botRows.get(id) ?? null),
      findActiveSession: vi.fn(async () => null),
      prepareNewSession: vi.fn(async (bot, user) => rowFor(`telegram_${bot}_${user.replace(/\//g, '-')}`)),
      createSession: vi.fn(async (bot, user) => rowFor(`telegram_${bot}_${user.replace(/\//g, '-')}`)),
      getDefaultEffortFor: () => 'high',
    };

    const adapter: ImChannelAdapter = {
      channel: 'telegram',
      im: mocks.im as unknown as ChannelIM,
      output: { kind: 'rich-card', im: mocks.im as unknown as ChannelIM },
      config: { agentKind: 'claude-code', defaultModel: 'bot-model', defaultPermissionMode: 'auto' },
      ui: telegramUi,
      sessions: {
        source: 'telegram',
        sessionIdFor: repo.sessionIdFor,
        createTaskOnNew: true,
        defaultTitle: (u) => `[TG] ${u}`,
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

    const companion: ImCompanionRouteDeps = {
      readBinding: vi.fn((botContextId: string) => (botContextId === BOT_CONTEXT ? 'bot-mimi' : null)),
      resolveSession: vi.fn(async ({ target }) => {
        const id = target.kind === 'canonical' ? 'mimi-main' : `lane:${target.routeKey}`;
        const created = !botRows.has(id);
        botRows.set(id, rowFor(id, 'bypassPermissions'));
        return { ok: true as const, sessionId: id, created };
      }),
      archiveLane: vi.fn(async () => []),
      prepareSend: vi.fn(async () => null),
    };

    runner = createTurnRunner(adapter, repo, {} as unknown as ImCardBuilders, {
      personalGuests: { queueLimit: 10 },
      companion,
      channelDefaultRoute: { previewSwitchTarget: vi.fn(async () => null), syncBeforeWiring: vi.fn(async () => undefined) },
    });
  });

  afterEach(async () => {
    await runner.disposeAllSessions();
    unregisterImChatSource('telegram', chatSource);
    storeTesting.resetCache();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    mocks.root = '';
  });

  it('caps companion group owner turn to ask via real evaluateImBotTurn when chat settings file is unreadable', async () => {
    const root = makeRoot('cindy-936-tr-owner-unreadable-');
    const file = imChatSettingsFile('telegram', root);
    fs.writeFileSync(file, '{corrupt-telegram-settings', 'utf-8');

    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT,
      userId: LANE_USER,
      userMessageId: 'msg-owner-1',
      text: 'hello owner',
      attachments: [],
      requesterIsOwner: true,
    });

    const laneHarness = [...harnesses.values()][0];
    expect(laneHarness).toBeDefined();
    expect(laneHarness!.setPermissionModeIfUnchanged).toHaveBeenCalledWith(
      { mode: 'bypassPermissions', generation: 1 },
      'ask',
    );
    expect(laneHarness!.capturedTemporary[0]?.mode).toBe('ask');
    expect(laneHarness!.capturedTemporary[0]?.isCurrent?.()).toBe(true);
    laneHarness!.emit({ type: 'done', data: {} });
  });

  it('blocks companion group guest turn in isCurrent when local chat settings file is unreadable even if Telegram platform approval is true', async () => {
    const root = makeRoot('cindy-936-tr-guest-unreadable-');
    const file = imChatSettingsFile('telegram', root);
    fs.writeFileSync(file, '{corrupt-telegram-settings', 'utf-8');
    platformApproved = true;

    const guestPolicy = {
      origin: { kind: 'im', channel: 'telegram', taskId: 'msg-guest-1' },
    } as unknown as TurnPermissionPolicy;

    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT,
      userId: LANE_USER,
      userMessageId: 'msg-guest-1',
      text: 'hello guest',
      attachments: [],
      requesterIsOwner: false,
      turnPermissionPolicy: guestPolicy,
    });

    const laneHarness = [...harnesses.values()][0];
    expect(laneHarness).toBeDefined();
    expect(laneHarness!.afterTurnReservedError).toBeInstanceOf(Error);
    expect((laneHarness!.afterTurnReservedError as Error).message).toContain('IM group permissions changed before dispatch');
    expect(laneHarness!.capturedTemporary).toHaveLength(0);
  });

  it('flips isCurrent from true to false mid-turn when local chat settings turns unreadable even though Telegram platform approval stays true', async () => {
    const root = makeRoot('cindy-936-tr-midturn-corrupt-');
    const file = imChatSettingsFile('telegram', root);
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        bots: {
          [BOT_CONTEXT]: {
            groups: {
              [CHAT_ID]: { members: true, permissionMode: 'auto' },
            },
          },
        },
      }),
      'utf-8',
    );
    platformApproved = true;

    const guestPolicy = {
      origin: { kind: 'im', channel: 'telegram', taskId: 'msg-guest-2' },
    } as unknown as TurnPermissionPolicy;

    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT,
      userId: LANE_USER,
      userMessageId: 'msg-guest-2',
      text: 'hello guest valid',
      attachments: [],
      requesterIsOwner: false,
      turnPermissionPolicy: guestPolicy,
    });

    const laneHarness = [...harnesses.values()][0];
    expect(laneHarness).toBeDefined();
    expect(laneHarness!.afterTurnReservedError).toBeNull();
    expect(laneHarness!.capturedTemporary).toHaveLength(1);
    const temporary = laneHarness!.capturedTemporary[0]!;
    expect(temporary.mode).toBe('auto');
    expect(temporary.isCurrent?.()).toBe(true);

    fs.writeFileSync(file, '{corrupt-mid-turn', 'utf-8');
    expect(temporary.isCurrent?.()).toBe(false);
    laneHarness!.emit({ type: 'done', data: {} });
  });

  it('flips isCurrent from true to false mid-turn when default-mode chat settings turns unreadable even though Telegram platform approval stays true', async () => {
    const root = makeRoot('cindy-936-tr-midturn-default-');
    const file = imChatSettingsFile('telegram', root);
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        bots: {
          [BOT_CONTEXT]: {
            groups: {
              [CHAT_ID]: { members: true },
            },
          },
        },
      }),
      'utf-8',
    );
    platformApproved = true;

    const guestPolicy = {
      origin: { kind: 'im', channel: 'telegram', taskId: 'msg-guest-3' },
    } as unknown as TurnPermissionPolicy;

    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT,
      userId: LANE_USER,
      userMessageId: 'msg-guest-3',
      text: 'hello guest default',
      attachments: [],
      requesterIsOwner: false,
      turnPermissionPolicy: guestPolicy,
    });

    const laneHarness = [...harnesses.values()][0];
    expect(laneHarness).toBeDefined();
    expect(laneHarness!.afterTurnReservedError).toBeNull();
    expect(laneHarness!.capturedTemporary).toHaveLength(1);
    const temporary = laneHarness!.capturedTemporary[0]!;
    expect(temporary.isCurrent?.()).toBe(true);

    fs.writeFileSync(file, '{corrupt-mid-turn-while-default', 'utf-8');
    expect(temporary.isCurrent?.()).toBe(false);
    laneHarness!.emit({ type: 'done', data: {} });
  });
});
