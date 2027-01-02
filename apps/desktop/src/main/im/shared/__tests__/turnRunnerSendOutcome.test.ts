import * as typingAccountBoundary from '../../accountBoundary';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  Maker,
  Session,
  SessionCreationCleanupPendingError,
  MAIN_OWNED_SEND_CONTEXT,
  TurnPermissionPolicyUnsupportedError,
} from '@cindy/maker-core';
import type {
  AgentSessionHandle,
  BaseAgent,
  SessionStorage,
  AgentEvent,
  Capabilities,
  InteractionDecision,
  InteractionRequest,
  MakerEvent,
  SessionSendResult,
  TurnPermissionPolicy,
} from '@cindy/maker-core';
import { BlueBubblesIM, DiscordIM, type ChannelIM, type DiscordIMOptions, type IMHost, type IMMessageEvent } from '@cindy/im';
import { wireIMessageOrchestrator } from '../../imessage/adapter';
import { setMainLocale } from '../../../i18n.desktop';
import { desktopDiscordAdapterPorts } from '../../discord/adapter.desktop';
import { buildDiscordAdapterCore } from '../../discord/adapterCore';
import { createTelegramGuestTurnPermissionPolicy } from '../../telegram/permissionPolicy';
import { createDingTalkTurnPermissionPolicy } from '../../dingtalk/permissionPolicy';
import { createFeishuGroupTurnPermissionPolicy } from '../../feishu/permissionPolicy';
import { createWechatTurnPermissionPolicy } from '../../wechat/permissionPolicy';
import { withGuestMemoryConfirmation } from '../channelToolPolicy';
import { forgetNotedChannelSessionsForTest, noteSessionStartAccountIndex } from '../channelSessionLanes';
import { enqueueAskCardPatch } from '../askCardPatchQueue';
import * as messages from '../../../localDb/ipc/messages';
import { drainPersistQueue, recordStartupError } from '../../../messagePersistBroadcaster.desktop';
import { readImRuntimePorts } from '../runtimePorts';
import { validateGhostManifest } from '../../../../shared/ghost';
import { configurePluginHarnessRegistry, reconcilePluginHarnesses } from '../../../cindy-brain/pluginHarnesses';
import { activateImAccountBoundary, deactivateImAccountBoundary, ImAccountScopeClosedError } from '../../accountBoundary';
import { createMessageHandler } from '../messageHandler';
import type { ImSlashHandlers } from '../slashCommands';
import { createSerializedConnectionLifecycle } from '../../connectionLifecycle';

const mocks = vi.hoisted(() => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
  feishuIm: {
    reactToMessage: vi.fn(),
    removeMessageReaction: vi.fn(),
    sendText: vi.fn(),
    sendFile: vi.fn(),
    sendMarkdownText: vi.fn(),
    startStreamingText: vi.fn(),
    patchMarkdownCard: vi.fn(),
    sendInteractiveCard: vi.fn(),
    updateInteractiveCard: vi.fn(),
    consumePendingOpenerCard: vi.fn(),
    getPendingOpenerTrigger: vi.fn(),
    takeNotedFallbackOpenerId: vi.fn(),
  },
  getMaker: vi.fn(),
  listProviders: vi.fn(),
  hasCustomProviderKey: vi.fn(),
  readXdGatewayApiKey: vi.fn(),
  bindingGet: vi.fn(),
  bindingDetach: vi.fn(),
  peekSession: async () => null,
  peekSessionById: vi.fn<(sessionId: string) => Promise<ImSessionRow | null>>(async () => null),
  findActiveSession: vi.fn(),
  createSession: vi.fn(),
  touchUserSent: vi.fn(),
  persistDispatchError: vi.fn(async () => {}),
  persistUserMessage: vi.fn(),
  persistAssistantMessage: vi.fn(),
  wireSessionToIpcExternal: vi.fn(),
  beginTurnChangeSetAtDispatch: vi.fn(async () => undefined),
  clearPendingTurnChangeSets: vi.fn(),
  noteSilentStopUserSend: vi.fn(),
  noteSilentStopSessionReset: vi.fn(),
  startSessionRuntimeFallbackTurn: vi.fn(),
  peekPendingHandoff: vi.fn(async (_sessionId: string, _retryClientId?: string) => null as string | null),
  consumePendingHandoff: vi.fn(),
  interruptedTurnsResume: vi.fn(() => true),
  stopSessionTurnExplicitly: vi.fn(async (sessionId: string): Promise<void> => {
    await (mocks.getMaker() as { getSession(id: string): { abort(): Promise<void> } | undefined })
      .getSession(sessionId)
      ?.abort();
  }),
  onSilentStopSettled: vi.fn(() => vi.fn()),
  installDesktopInteractionListener: vi.fn(),
  takePendingInteractionsForSession: vi.fn(),
  cancelPending: vi.fn(() => null),
  rejectAllPending: vi.fn<(reason: string, owner?: symbol) => Array<{ requestId: string; messageId: string }>>(() => []),
  registerPending: vi.fn(),
  registerPendingExternal: vi.fn(),
  forgetSharedPending: vi.fn(),
  buildPermissionCard: vi.fn(),
  buildAskUserCard: vi.fn(),
  buildPlanReviewCard: vi.fn(),
  checkDestructiveToolCall: vi.fn(),
  resolveXdtImageUrl: vi.fn(),
  generateAndPersistFbotTitle: vi.fn(),
  desktopSessionRows: vi.fn(),
  materializeLocalMarkdownImages: vi.fn(),
  peekGoalInactiveNote: vi.fn(async (): Promise<string | null> => null),
  readRemoteProviderRoute: vi.fn(async () => ({ provider: { id: 'anthropic', name: 'Anthropic' } })),
}));

const taskMove = vi.hoisted(() => ({ notice: vi.fn((_sessionId: string): string | null => null) }));
vi.mock('../orchestrator', () => ({ createImOrchestrator: (adapter: ImChannelAdapter) => adapter }));
vi.mock('../taskMoveNotice.js', () => ({ taskMoveImNotice: taskMove.notice }));
const restoredReminder = vi.hoisted(() => ({ noteAcceptedUserInput: vi.fn() }));
vi.mock('../../../agent-island/current.js', () => ({ getAgentIslandService: () => restoredReminder }));
vi.mock('../../../logger', () => ({
  createLogger: () => mocks.logger,
}));

vi.mock('../../../maker-host', () => ({
  getMaker: mocks.getMaker,
}));

vi.mock('../../../maker-host/createDesktopProviderService', () => ({
  getDesktopProviderService: () => ({ listProviders: mocks.listProviders }),
}));

vi.mock('../../../maker-host/provider-route', () => ({
  hasCustomProviderKey: mocks.hasCustomProviderKey,
}));

vi.mock('../../../localDb/client/current', () => ({
  getDbClient: vi.fn(() => ({
    drizzle: {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: mocks.desktopSessionRows,
          })),
        })),
      })),
      update: vi.fn(),
    },
  })),
}));

vi.mock('../../../localDb/schema', () => ({
  sessions: {},
}));

vi.mock('../../../goal-host/inactiveNote', () => ({
  peekGoalInactiveNote: mocks.peekGoalInactiveNote,
}));

vi.mock('../../../imageCacheStore.desktop', () => ({
  resolveSafe: mocks.resolveXdtImageUrl,
}));

vi.mock('../localMarkdownImages', () => ({
  materializeLocalMarkdownImages: mocks.materializeLocalMarkdownImages,
}));

vi.mock('../sessionRepo', () => ({
  touchUserSent: mocks.touchUserSent,
  toCoreEngineKind: (kind: string) =>
    kind === 'acp' ? 'acp' : kind === 'codex' ? 'codex' : kind === 'pi' ? 'pi' : 'claude-code',
}));

vi.mock('../../messagePersistence', () => ({
  persistUserMessage: mocks.persistUserMessage,
  persistAssistantMessage: mocks.persistAssistantMessage,
}));

vi.mock('../../binding', () => ({
  bindingStore: {
    get: mocks.bindingGet,
    detach: mocks.bindingDetach,
  },
}));

vi.mock('../../../maker-ipc/register', () => ({
  beginTurnChangeSetAtDispatch: mocks.beginTurnChangeSetAtDispatch,
  wireSessionToIpcExternal: mocks.wireSessionToIpcExternal,
  installDesktopInteractionListener: mocks.installDesktopInteractionListener,
  takePendingInteractionsForSession: mocks.takePendingInteractionsForSession,
  noteSilentStopUserSend: mocks.noteSilentStopUserSend,
  noteSilentStopSessionReset: mocks.noteSilentStopSessionReset,
  startSessionRuntimeFallbackTurn: mocks.startSessionRuntimeFallbackTurn,
  stopSessionTurnExplicitly: mocks.stopSessionTurnExplicitly,
  onSilentStopSettled: mocks.onSilentStopSettled,
}));

vi.mock('../../../turn-change-set/store', () => ({
  clearPendingTurnChangeSets: mocks.clearPendingTurnChangeSets,
}));

vi.mock('../pendingInteractions', () => ({
  cancelPending: mocks.cancelPending,
  registerPending: mocks.registerPending,
  registerPendingExternal: mocks.registerPendingExternal,
  forgetSharedPending: mocks.forgetSharedPending,
  rejectAllPending: mocks.rejectAllPending,
}));

vi.mock('../../../destructiveGuard', () => ({
  checkDestructiveToolCall: mocks.checkDestructiveToolCall,
}));

vi.mock('../apiKey', () => ({
  readXdGatewayApiKey: mocks.readXdGatewayApiKey,
}));

vi.mock('../fbotTitle', () => ({
  FBOT_DRAFT_TITLE: 'FBot · New',
  generateAndPersistFbotTitle: mocks.generateAndPersistFbotTitle,
}));

import { getActiveInteractionRoute } from '../../../maker-ipc/interactionRouter';
import { readChannelToolScope, type ChannelToolScope } from '../channelToolScope';
import { isOwnerChannelQuestionAnswer } from '../../../maker-ipc/telegramQuestionReply';
import { createAsyncQuestionInputDispatcher } from '../../../maker-ipc/asyncQuestionInput';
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
  persistDispatchError: mocks.persistDispatchError,
  persistUserMessage,
  recordStartupError,
  readGatewayKey: readXdGatewayApiKey,
  interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
  pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
  readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
  resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
});

import { createTurnRunner, type ImRunAgentTurnArgs, type ImTurnRunner } from '../turnRunner';
import {
  readGroupHistoryAccess,
  resetGroupHistoryAccessForTests,
  type GroupHistoryAccessScope,
} from '../groupHistoryAccess';
import type { ImCardBuilders } from '../cardBuilders';
import type { ImSessionRepo, ImSessionRow } from '../sessionRepo';
import type { ImChannelAdapter } from '../types';
import { ui } from '../../feishu/uiText';
import { CredentialModeSwitchBusyError } from '../../../maker-host/codex-credential-switch';
import { isHeadlessGhostSetupTurn } from '../../../mcp-integrations/ghostSetupInteractionSurface';

type HarnessSend = (
  message: Parameters<Session['send']>[0],
  opts?: Parameters<Session['send']>[1],
) => Promise<SessionSendResult>;

interface SessionHarness {
  session: Session;
  send: ReturnType<typeof vi.fn<HarnessSend>>;
  isTurnRunning: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  hasStartedClosing: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  acquireTurnLease: ReturnType<typeof vi.fn>;
  releaseTurnLease: ReturnType<typeof vi.fn>;
  listenerCount(): number;
  emit(event: AgentEvent): void;
  dispatchInteraction(request: InteractionRequest): Promise<InteractionDecision>;
}

function createSessionHarness(
  sendImpl: (message: Parameters<Session['send']>[0]) => Promise<SessionSendResult>,
  sessionId = 'feishu-session',
  options: {
    capabilities?: Capabilities;
  } = {},
): SessionHarness {
  const listeners: Array<(event: AgentEvent) => void> = [];
  const send = vi.fn<HarnessSend>(async (message, opts) => {
    await opts?.afterTurnReserved?.();
    const result = await sendImpl(message);
    if (result.accepted) {
      await opts?.beforeProviderStart?.();
      await opts?.onAccepted?.();
      opts?.onDispatching?.();
    }
    return result;
  });
  const isTurnRunning = vi.fn(() => false);
  const abort = vi.fn(async () => undefined);
  const releaseTurnLease = vi.fn();
  const acquireTurnLease = vi.fn(() => releaseTurnLease);
  const getStatus = vi.fn((): string => 'active');
  const hasStartedClosing = vi.fn(() => false);
  let interactionListener: Parameters<Session['setInteractionListener']>[0] = null;
  const session = {
    id: sessionId,
    instanceId: 'instance-1',
    agentKind: 'claude-code',
    capabilities: options.capabilities ?? ({} as Capabilities),
    send,
    isTurnRunning,
    getStatus,
    hasStartedClosing,
    abort,
    acquireTurnLease,
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    setInteractionListener: vi.fn((listener) => {
      interactionListener = listener;
    }),
    close: vi.fn(async () => undefined),
  } as unknown as Session;

  return {
    session,
    send,
    isTurnRunning,
    getStatus,
    hasStartedClosing,
    abort,
    acquireTurnLease,
    releaseTurnLease,
    listenerCount: () => listeners.length,
    emit(event: AgentEvent) {
      for (const listener of [...listeners]) listener(event);
    },
    async dispatchInteraction(request) {
      if (!interactionListener) throw new Error('interaction listener not installed');
      return interactionListener(request);
    },
  };
}

const fakeRepo: ImSessionRepo = {
  sessionIdFor: (bot, user) => `feishu_${bot}_${user}`,
  peekSession: async () => null,
  peekSessionById: mocks.peekSessionById,
  findActiveSession: (...args: [string, string]) => mocks.findActiveSession(...args),
  prepareNewSession: vi.fn(async (bot: string, user: string): Promise<ImSessionRow> => ({
    id: `feishu_${bot}_${user}`,
    agentKind: 'claude-code',
    workingDir: 'F:\\XDMaker',
    model: 'claude-opus-4-7',
    effort: 'xhigh',
    permissionMode: 'auto',
    fastMode: false,
    sdkSessionId: null,
    providerId: null,
  })),
  createSession: (...args: [string, string]) => mocks.createSession(...args),
  getDefaultEffortFor: () => 'high',
};

const fakeCards = {
  buildPermissionCard: mocks.buildPermissionCard,
  buildAskUserCard: mocks.buildAskUserCard,
  buildPlanReviewCard: mocks.buildPlanReviewCard,
  buildModelPickerCard: vi.fn(),
  buildPermissionModePickerCard: vi.fn(),
  buildControlPickerCard: vi.fn(),
  buildControlSessionPickerCard: vi.fn(),
  buildResolvedCard: vi.fn(),
  buildResolvedPermissionCard: vi.fn(() => ({ title: 'resolved', body: 'ok', buttons: [] })),
  buildPermissionModeFixCard: vi.fn(() => ({ title: 'fix', body: 'fix', buttons: [] })),
} as unknown as ImCardBuilders;

const fakeAdapter: ImChannelAdapter = {
  channel: 'feishu',
  im: mocks.feishuIm as unknown as ChannelIM,
  output: { kind: 'rich-card', im: mocks.feishuIm as unknown as ChannelIM },
  config: {
    agentKind: 'claude-code',
    defaultModel: 'claude-opus-4-7',
    defaultPermissionMode: 'auto',
  },
  ui,
  sessions: {
    source: 'feishu',
    sessionIdFor: (bot, user) => `feishu_${bot}_${user}`,
    defaultTitle: (user) => `飞书 · ${user.slice(-6)}`,
    ensureWorkingDir: () => '/tmp/im-working-dir',
    extraInsertColumns: () => ({}),
  },
  processingEmoji: 'SMUG',
  buildVendorOptions: (userId) => ({ feishuChatId: userId, source: 'feishu' }),
};

let runner: ImTurnRunner | null = null;
let makerEventListeners: Array<(event: MakerEvent) => void> = [];

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createMakerHarness(session: Session) {
  return {
    getSession: vi.fn(() => session),
    createSession: vi.fn(async () => session),
    recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    on: vi.fn((listener: (event: MakerEvent) => void) => {
      makerEventListeners.push(listener);
      return () => {
        makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
      };
    }),
  };
}

function createMakerCreateSessionFailureHarness(err: unknown) {
  return {
    createSession: vi.fn(async () => {
      throw err;
    }),
    on: vi.fn((listener: (event: MakerEvent) => void) => {
      makerEventListeners.push(listener);
      return () => {
        makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
      };
    }),
  };
}

function emitMakerEvent(event: MakerEvent): void {
  for (const listener of [...makerEventListeners]) listener(event);
}

function getRunner(): ImTurnRunner {
  if (!runner) runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
  return runner;
}

function setupSession(sendImpl: Parameters<typeof createSessionHarness>[0]): SessionHarness {
  const h = createSessionHarness(sendImpl);
  mocks.getMaker.mockReturnValue(createMakerHarness(h.session));
  return h;
}

function setupAttachedSession(
  sendImpl: Parameters<typeof createSessionHarness>[0],
  options: { remoteHostId?: string | null } = {},
): SessionHarness {
  const sessionId = 'desktop-attached-session';
  const h = createSessionHarness(sendImpl, sessionId);
  mocks.bindingGet.mockReturnValue(sessionId);
  mocks.desktopSessionRows.mockResolvedValue([
    {
      id: sessionId,
      status: 'active',
      agentKind: 'claude-code',
      workingDir: 'F:\\XDMaker',
      model: 'claude-opus-4-7',
      effort: 'xhigh',
      permissionMode: 'bypassPermissions',
      fastMode: false,
      sdkSessionId: null,
      remoteHostId: options.remoteHostId ?? null,
      providerId: null,
    },
  ]);
  mocks.getMaker.mockReturnValue(createMakerHarness(h.session));
  return h;
}

function setupSessionWithId(
  sessionId: string,
  sendImpl: Parameters<typeof createSessionHarness>[0],
): SessionHarness {
  const h = createSessionHarness(sendImpl, sessionId);
  mocks.findActiveSession.mockResolvedValue({
    id: sessionId,
    agentKind: 'claude-code',
    workingDir: 'F:\\XDMaker',
    model: 'claude-opus-4-7',
    effort: 'xhigh',
    permissionMode: 'bypassPermissions',
    fastMode: false,
    sdkSessionId: null,
    providerId: null,
  });
  mocks.getMaker.mockReturnValue(createMakerHarness(h.session));
  return h;
}

interface TurnOverrides {
  contextSnapshot?: { groupContext?: string; replyContext?: string };
  userMessageId?: string;
  text?: string;
  agentText?: string;
  channelNoteSource?: ImRunAgentTurnArgs['channelNoteSource'];
  onRouteResolved?: (sessionId: string) => void | Promise<void>;
  protectedContent?: boolean;
  groupHistoryAccess?: GroupHistoryAccessScope;
  channelToolScope?: ChannelToolScope;
  prePersistedUserMessage?: { sessionId: string; clientId: string };
  onEarlyReject?: (reason: string, text: string) => Promise<boolean> | boolean;
  attachments?: ImRunAgentTurnArgs['attachments'];
  replyContext?: ImRunAgentTurnArgs['replyContext'];
}

async function runDefaultTurn(onTurnComplete = vi.fn(), overrides: TurnOverrides = {}) {
  const { turnPromise } = await startDefaultTurn(onTurnComplete, overrides);
  await turnPromise;
  return { onTurnComplete };
}

async function startDefaultTurn(onTurnComplete = vi.fn(), overrides: TurnOverrides = {}) {
  const turnPromise = getRunner().runAgentTurn({
    botContextId: 'cli_test_bot',
    userId: 'ou_user',
    userMessageId: overrides.userMessageId ?? 'msg-user',
    text: overrides.text ?? 'PROMPT_SECRET full user message TOKEN_VALUE file body',
    ...(overrides.agentText ? { agentText: overrides.agentText } : {}),
    ...(overrides.channelNoteSource ? { channelNoteSource: overrides.channelNoteSource } : {}),
    contextSnapshot: overrides.contextSnapshot,
    attachments: overrides.attachments ?? [],
    ...(overrides.replyContext ? { replyContext: overrides.replyContext } : {}),
    onTurnComplete,
    ...(overrides.onRouteResolved ? { onRouteResolved: overrides.onRouteResolved } : {}),
    ...(overrides.protectedContent === true ? { protectedContent: true } : {}),
    ...(overrides.groupHistoryAccess ? { groupHistoryAccess: overrides.groupHistoryAccess } : {}),
    ...(overrides.channelToolScope ? { channelToolScope: overrides.channelToolScope } : {}),
    ...(overrides.prePersistedUserMessage
      ? { prePersistedUserMessage: overrides.prePersistedUserMessage }
      : {}),
    ...(overrides.onEarlyReject ? { onEarlyReject: overrides.onEarlyReject } : {}),
  });
  return { onTurnComplete, turnPromise };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function waitForAssertion(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  throw lastError;
}

type StartupDiagnosticEvent = {
  kind: string;
  sessionId?: string;
  stage: string;
  outcome: 'success' | 'failure' | 'cancelled';
  at: number;
  errorCode?: string;
};

function startupDiagnosticEvents(): StartupDiagnosticEvent[] {
  const events: StartupDiagnosticEvent[] = [];
  for (const call of mocks.logger.debug.mock.calls) {
    const line = call[0];
    if (typeof line !== 'string' || !line.startsWith('im-session-startup ')) continue;
    events.push(JSON.parse(line.slice('im-session-startup '.length)) as StartupDiagnosticEvent);
  }
  return events;
}

function expectNoStartupDiagnosticsAtInfo(): void {
  expect(JSON.stringify(mocks.logger.info.mock.calls)).not.toContain('im-session-startup');
}

function expectSafeSendOutcomeLog(expected: { source: string; reason: string }): void {
  expect(mocks.logger.error).toHaveBeenCalledWith(
    'feishu session send failed before dispatch',
    expect.objectContaining({
      kind: 'session-dispatch',
      source: expected.source,
      owner: 'feishu-im',
      entrypoint: 'feishu.runAgentTurn',
      sessionId: expect.stringMatching(/^session:[a-f0-9]{12}$/),
      action: 'send-user-message',
      reason: expected.reason,
      context: expect.stringContaining('sessionId=session:'),
    }),
  );
  const loggedPayload = JSON.stringify(mocks.logger.error.mock.calls);
  expect(loggedPayload).not.toContain('PROMPT_SECRET');
  expect(loggedPayload).not.toContain('full user message');
  expect(loggedPayload).not.toContain('TOKEN_VALUE');
  expect(loggedPayload).not.toContain('file body');
}


beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

describe('turnRunner send outcome policy (feishu adapter characterization)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    makerEventListeners = [];
    mocks.readXdGatewayApiKey.mockReturnValue('xd-gateway-key');
    mocks.hasCustomProviderKey.mockReturnValue(false);
    mocks.interruptedTurnsResume.mockReset().mockReturnValue(true);
    mocks.peekPendingHandoff.mockReset().mockResolvedValue(null);
    mocks.consumePendingHandoff.mockReset();
    mocks.startSessionRuntimeFallbackTurn.mockReset();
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
    mocks.bindingGet.mockReturnValue(undefined);
    mocks.desktopSessionRows.mockResolvedValue([
      {
        id: 'feishu-session',
        status: 'active',
        agentKind: 'claude-code',
        workingDir: 'F:\\XDMaker',
        model: 'claude-opus-4-7',
        effort: 'xhigh',
        permissionMode: 'bypassPermissions',
        fastMode: false,
        sdkSessionId: null,
        providerId: null,
      },
    ]);
    mocks.findActiveSession.mockResolvedValue({
      id: 'feishu-session',
      agentKind: 'claude-code',
      workingDir: 'F:\\XDMaker',
      model: 'claude-opus-4-7',
      effort: 'xhigh',
      permissionMode: 'bypassPermissions',
      fastMode: false,
      sdkSessionId: null,
      providerId: null,
    });
    mocks.createSession.mockRejectedValue(new Error('unexpected create'));
    mocks.touchUserSent.mockResolvedValue(undefined);
    mocks.persistUserMessage.mockResolvedValue(undefined);
    mocks.persistAssistantMessage.mockResolvedValue(undefined);
    mocks.feishuIm.reactToMessage.mockResolvedValue('reaction-1');
    mocks.feishuIm.removeMessageReaction.mockResolvedValue(undefined);
    mocks.feishuIm.sendText.mockResolvedValue(undefined);
    mocks.feishuIm.sendMarkdownText.mockResolvedValue(undefined);
    mocks.feishuIm.consumePendingOpenerCard.mockResolvedValue(false);
    mocks.feishuIm.getPendingOpenerTrigger.mockReturnValue(undefined);
    mocks.feishuIm.takeNotedFallbackOpenerId.mockReturnValue(undefined);
    mocks.feishuIm.startStreamingText.mockResolvedValue({
      messageId: 'stream-1',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    });
    mocks.takePendingInteractionsForSession.mockReturnValue([]);
    mocks.cancelPending.mockReturnValue(null);
    mocks.checkDestructiveToolCall.mockReturnValue({ destructive: false });
    mocks.materializeLocalMarkdownImages.mockResolvedValue({ absPaths: [], text: '' });
  });

  afterEach(async () => {
    await runner?.disposeAllSessions();
    runner = null;
  });

  it('records one safe startup error for each failed Feishu topic mention and accepts the next send', async () => {
    const createMessage = vi.spyOn(messages, 'createMessage').mockImplementation(async (sessionId, row) => ({
      id: row.clientId, clientId: row.clientId, sessionId, role: row.role, content: row.content,
      agentMeta: row.agentMeta ?? null, toolUseId: null, createdAt: new Date().toISOString(),
    }));
    const topic = 'g/oc_chat/omt_original';
    const sessionId = 'feishu-session';
    const failure = Object.assign(new Error('private provider detail /private/fixture'), { code: 'SESSION_CLOSING' });
    const h = setupSession(async () => ({ accepted: true }));
    const stream = { messageId: 'om_reply', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
    mocks.feishuIm.startStreamingText.mockResolvedValue(stream);
    const im = {
      ...mocks.feishuIm,
      onMessage: vi.fn((_handler: (event: IMMessageEvent) => void) => () => {}),
    };
    const adapter = { ...fakeAdapter, im: im as unknown as ChannelIM, prepareAgentTurnText: async () => null };
    runner = createTurnRunner(adapter, fakeRepo, fakeCards);
    const detach = createMessageHandler(adapter, {} as ImSlashHandlers, runner)(adapter.im);
    const deliver = im.onMessage.mock.calls[0]![0];
    const mention = (messageId: string) => deliver({ channelName: 'feishu', chatId: 'oc_chat',
      senderId: topic, contextId: 'cli_bot', invoked: true, messageId, text: 'test question',
      speaker: { id: 'ou_owner', name: '', isOwner: true }, attachments: [], unsupported: [] });
    try {
      mocks.persistUserMessage.mockResolvedValue({ clientId: 'user-row' });
      mocks.readXdGatewayApiKey.mockReturnValue(null);
      await mention('om_missing_auth');
      mocks.readXdGatewayApiKey.mockReturnValue('xd-gateway-key');
      for (const messageId of ['om_first', 'om_second']) {
        h.send.mockRejectedValueOnce(failure);
        await mention(messageId);
      }
      h.send.mockRejectedValueOnce(new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] private provider detail'));
      await mention('om_quota');
      await mention('om_success');
      h.emit({ type: 'text', data: { text: 'normal answer', isFinal: true } });
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => expect(stream.finalize).toHaveBeenCalledWith('normal answer'));
      await drainPersistQueue();
      expect(h.send).toHaveBeenCalledTimes(4);
      expect(mocks.persistUserMessage.mock.calls.filter(([input]) => !input.existingClientId)).toHaveLength(5);
      const notices = im.sendText.mock.calls.map(([lane, text]) => [lane, text]);
      const expectedNotice = '❌ 启动 Agent 失败：SESSION_CLOSING';
      const quotaNotice = '此任务使用的订阅账号用量已达上限。可等用量重置后重试，或选择其他模型来源。';
      const authNotice = ui.agent.authMissing!({
        agentKind: 'claude-code', model: 'claude-opus-4-7', providerId: 'xd', providerLabel: 'XD',
        missing: 'gateway-key', attached: false,
      });
      expect(notices).toEqual([[topic, authNotice], [topic, expectedNotice], [topic, expectedNotice], [topic, quotaNotice]]);
      expect(mocks.persistDispatchError).not.toHaveBeenCalled();
      expect(createMessage.mock.calls.map(([id, row]) => [id, row.role, row.content])).toEqual([
        [sessionId, 'error', { message: authNotice, occurredAtMs: expect.any(Number) }],
        [sessionId, 'error', { message: expectedNotice, occurredAtMs: expect.any(Number) }],
        [sessionId, 'error', { message: expectedNotice, occurredAtMs: expect.any(Number) }],
        [sessionId, 'error', { message: quotaNotice, source: 'session.send', reason: 'SUBSCRIPTION_ACCOUNT_LIMITED', occurredAtMs: expect.any(Number) }],
      ]);
      expect(createMessage.mock.calls.map(([, , options]) => options?.shouldBroadcast?.())).toEqual([true, true, true, true]);
      expect(JSON.stringify(mocks.logger.error.mock.calls)).not.toContain('private provider detail');
    } finally {
      detach();
      createMessage.mockRestore();
    }
  });

  it('records the localized policy rejection and category once for a Feishu topic', async () => {
    const h = createSessionHarness(async () => {
      throw new TurnPermissionPolicyUnsupportedError('acp', 'ask');
    });
    mocks.getMaker.mockReturnValue(createMakerHarness(h.session));
    const record = vi.spyOn(readImRuntimePorts(), 'recordStartupError').mockImplementation(() => {});
    const opener = vi.fn(() => true);
    try {
      await getRunner().runAgentTurn({
        botContextId: 'cli_bot', userId: 'g/oc_chat/omt_policy', userMessageId: 'om_policy',
        text: 'test question', attachments: [], onEarlyReject: opener,
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'feishu' }, confirmationSurface: 'channel',
          forceConfirmToolCall: () => true,
        },
      });
      const reason = 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask';
      expect(opener).toHaveBeenCalledExactlyOnceWith(reason, ui.error.agentUnsupported);
      expect(record).toHaveBeenCalledExactlyOnceWith('feishu-session', ui.error.agentUnsupported,
        expect.any(String), { source: 'feishu-runner', reason });
      expect(mocks.persistDispatchError).not.toHaveBeenCalled();
      expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
    } finally {
      record.mockRestore();
    }
  });

  it('keeps private wiring diagnostics out of the Feishu topic opener and its error receipt', async () => {
    const topic = 'g/oc_chat/omt_wire';
    mocks.getMaker.mockReturnValue({
      ...createMakerCreateSessionFailureHarness(new Error('private provider diagnostic')),
      getSession: () => undefined,
    });
    const record = vi.spyOn(readImRuntimePorts(), 'recordStartupError').mockImplementation(() => {});
    const opener = vi.fn(() => true);
    try {
      await getRunner().runAgentTurn({ botContextId: 'cli_bot', userId: topic, userMessageId: 'om_wire',
        text: 'test question', attachments: [], onEarlyReject: opener });
      const notice = expect.stringContaining('未知错误');
      expect(opener.mock.calls).toEqual([['unknown_startup_failure', notice]]);
      expect(record.mock.calls).toEqual([['feishu-session', notice, expect.any(String),
        { source: 'session.wire', reason: 'unknown_startup_failure' }]]);
      expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
      expect(JSON.stringify(mocks.logger.error.mock.calls)).not.toContain('private provider diagnostic');
    } finally {
      record.mockRestore();
    }
  });

  it('records IM wire success stages with only the hashed session id', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();
    await flushMicrotasks();

    const events = startupDiagnosticEvents().filter(event => event.stage.startsWith('im.wire.'));
    expect(events.map(event => [event.stage, event.outcome])).toEqual([
      ['im.wire.before-create-session', 'success'],
      ['im.wire.create-session', 'success'],
      ['im.wire.after-create-session', 'success'],
    ]);
    for (const event of events) {
      expect(event.kind).toBe('im-session-startup');
      expect(event.sessionId).toMatch(/^session:[a-f0-9]{12}$/);
      expect(Number.isFinite(event.at)).toBe(true);
      expect(event.errorCode).toBeUndefined();
    }
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('feishu-session');
    expect(serialized).not.toContain('ou_user');
    expectNoStartupDiagnosticsAtInfo();
    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();
  });

  it('records the first failed IM wire stage and sanitized rejection without leaking the raw error', async () => {
    mocks.getMaker.mockReturnValue({
      ...createMakerCreateSessionFailureHarness(
        new Error('PRIVATE_EXCEPTION startup body raw-session-id account-alice'),
      ),
      getSession: () => undefined,
    });
    const opener = vi.fn(() => true);

    await getRunner().runAgentTurn({
      botContextId: 'cli_bot',
      userId: 'ou_user',
      userMessageId: 'om_wire_diagnostic',
      text: 'PROMPT_SECRET test question',
      attachments: [],
      onEarlyReject: opener,
    });
    await flushMicrotasks();

    const events = startupDiagnosticEvents().filter(event => event.stage.startsWith('im.wire.'));
    expect(events.map(event => [event.stage, event.outcome])).toEqual([
      ['im.wire.before-create-session', 'success'],
      ['im.wire.create-session', 'failure'],
      ['im.wire.reject', 'failure'],
    ]);
    const firstFailure = events.find(event => event.outcome === 'failure');
    expect(firstFailure).toEqual(expect.objectContaining({
      stage: 'im.wire.create-session',
      errorCode: 'unknown_startup_failure',
      sessionId: expect.stringMatching(/^session:[a-f0-9]{12}$/),
      at: expect.any(Number),
    }));
    expect(events.find(event => event.stage === 'im.wire.reject')?.errorCode).toBe('unknown_startup_failure');
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('PRIVATE_EXCEPTION');
    expect(serialized).not.toContain('raw-session-id');
    expect(serialized).not.toContain('account-alice');
    expect(serialized).not.toContain('PROMPT_SECRET');
    expect(serialized).not.toContain('feishu-session');
    expect(serialized).not.toContain('ou_user');
    expectNoStartupDiagnosticsAtInfo();
  });

  it('explains an iMessage image budget rejection, retains input and accepts the next small image', async () => {
    const im = new BlueBubblesIM({} as never, {} as never);
    const sendText = vi.spyOn(im, 'sendText').mockResolvedValue({ messageId: 'fixture-reply' });
    vi.spyOn(im, 'isGroup').mockReturnValue(false);
    const adapter = wireIMessageOrchestrator(im, {} as never, {
      instanceKey: 'fixture', companionBotId: 'fixture-bot', connectionId: 'fixture-connection',
    }) as unknown as ImChannelAdapter;
    const h = setupSession(async () => ({
      accepted: false, reason: 'provider-rejected-before-dispatch', diagnostic: 'acp-image-prompt-too-large',
    }));
    mocks.persistUserMessage.mockResolvedValue({ clientId: 'large-input' });
    const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
    const complete = vi.fn();
    const chat = 'any;-;fixture@example.test';
    const image = { kind: 'image' as const, absPath: '/fixture/large.jpg', originalName: 'large.jpg', mimeType: 'image/jpeg' };
    const args = { botContextId: 'fixture-bot', userId: chat, userMessageId: 'large',
      text: 'large input', attachments: [image, image], requesterIsOwner: true, onTurnComplete: complete };
    try {
      const persisted = await localRunner.persistInboundUserMessageEarly!(args);
      await localRunner.runAgentTurn({ ...args, prePersistedUserMessage: persisted! });
      expect(sendText).toHaveBeenCalledExactlyOnceWith(chat,
        '消息未发送。请减少本次发送的图片数量，或缩小图片后重试。', { threadTs: undefined });
      expect(mocks.persistUserMessage).toHaveBeenCalledWith(expect.objectContaining({ text: args.text, attachments: args.attachments }));
      expect(mocks.logger.error).toHaveBeenCalledWith('imessage session send failed before dispatch',
        expect.objectContaining({ reason: 'provider-rejected-before-dispatch', diagnostic: 'acp-image-prompt-too-large' }));
      expect(complete).toHaveBeenCalledTimes(1);
      h.send.mockImplementation(async (_message, opts) => {
        await opts?.afterTurnReserved?.();
        await opts?.beforeProviderStart?.();
        await opts?.onAccepted?.();
        return { accepted: true };
      });
      await localRunner.runAgentTurn({ ...args, userMessageId: 'small', text: 'small input', attachments: [image] });
      h.emit({ type: 'text', data: { text: 'small image accepted', isFinal: true } });
      h.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
      expect(sendText).toHaveBeenCalledWith(chat, 'small image accepted');
    } finally {
      await localRunner.disposeAllSessions();
      await im.dispose();
    }
  });

  it('keeps child events out of personal IM streaming, attachments and completion', async () => {
    const handle = { messageId: 'stream-parent', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    const complete = vi.fn();
    await runDefaultTurn(complete);
    h.emit({ type: 'text', data: { text: '主代理前半', isFinal: false } });
    await flushMicrotasks();
    handle.replace.mockClear();
    const events: AgentEvent[] = [
      { type: 'text', data: { text: '内部增量', isFinal: false } },
      { type: 'text', data: { text: '内部报告', isFinal: true } },
      { type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'child-tool', input: { command: 'private' } } },
      { type: 'tool_result_full', data: { fullText: '{"xdt_image_url":"xdt-image://private"}' } },
      { type: 'error', data: { message: 'child failed', isTerminal: true } },
      { type: 'done', data: {} },
    ];
    for (const event of events) h.emit({ ...event, agentMeta: { parentUuid: 'toolu_child' } });
    await flushMicrotasks();
    expect(handle.replace).not.toHaveBeenCalled();
    expect(handle.finalize).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(mocks.resolveXdtImageUrl).not.toHaveBeenCalled();
    h.emit({ type: 'text', data: { text: '和最终结论', isFinal: false } });
    await flushMicrotasks();
    expect(handle.replace).toHaveBeenLastCalledWith('主代理前半和最终结论');
    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => expect(handle.finalize).toHaveBeenCalledWith('主代理前半和最终结论'));
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('passes structured plan panels on Feishu streaming/error and embeds the final plan in process record', async () => {
    const handle = { messageId: 'stream-plan', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    const complete = vi.fn();
    await runDefaultTurn(complete);

    h.emit({
      type: 'tool_use',
      data: {
        toolName: 'update_plan',
        toolUseId: 'plan:t1',
        input: {
          plan: [
            { step: '拉取套件', status: 'completed' },
            { step: '执行核对', status: 'in_progress' },
          ],
        },
      },
    });
    h.emit({
      type: 'tool_use',
      data: { toolName: 'Read', toolUseId: 'read-1', input: { file_path: '/repo/a.ts' } },
    });
    await flushMicrotasks();

    const lastReplace = handle.replace.mock.calls.at(-1);
    expect(lastReplace?.[0]).toContain('读取 a.ts');
    expect(lastReplace?.[0]).not.toContain('☑ 拉取套件');
    expect(lastReplace?.[1]).toEqual({
      plan: {
        title: '1/2 · 执行核对',
        items: [
          { content: '拉取套件', status: 'completed' },
          { content: '执行核对', status: 'in_progress' },
        ],
      },
    });

    h.emit({ type: 'text', data: { text: '已完成全部核对。', isFinal: true } });
    h.emit({
      type: 'done',
      data: {
        plan: [
          { step: '拉取套件', status: 'completed' },
          { step: '执行核对', status: 'completed' },
        ],
      },
    });
    await waitForAssertion(() => expect(handle.finalize).toHaveBeenCalledTimes(1));
    const [finalText, finalOpts] = handle.finalize.mock.calls[0]!;
    expect(finalText).toBe('已完成全部核对。');
    expect(finalOpts?.process?.plan?.title).toBe('2/2 · 执行核对');
    expect(finalOpts?.process?.lines).toEqual(['✓ 读取 a.ts']);
  });

  it('keeps the expanded structured plan panel on Feishu terminal error finalize', async () => {
    const handle = { messageId: 'stream-plan-err', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn(vi.fn());

    h.emit({
      type: 'tool_use',
      data: {
        toolName: 'TodoWrite',
        toolUseId: 'todo-err',
        input: {
          todos: [
            { content: '步骤一', status: 'completed' },
            { content: '步骤二', status: 'in_progress' },
          ],
        },
      },
    });
    await flushMicrotasks();

    h.emit({ type: 'error', data: { message: 'boom', isTerminal: true } });
    await waitForAssertion(() => expect(handle.finalize).toHaveBeenCalledTimes(1));
    const [errBody, errOpts] = handle.finalize.mock.calls[0]!;
    expect(errBody).toContain('boom');
    expect(errBody).not.toContain('☑ 步骤一');
    expect(errOpts).toEqual({
      plan: {
        title: '1/2 · 步骤二',
        items: [
          { content: '步骤一', status: 'completed' },
          { content: '步骤二', status: 'in_progress' },
        ],
      },
    });
  });

  it('keeps the expanded structured plan panel on Feishu when stopped mid-turn with empty prose', async () => {
    const handle = { messageId: 'stream-plan-stop', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn(vi.fn());

    h.emit({
      type: 'tool_use',
      data: {
        toolName: 'update_plan',
        toolUseId: 'plan:stop',
        input: {
          plan: [
            { step: '准备环境', status: 'completed' },
            { step: '运行核对', status: 'in_progress' },
          ],
        },
      },
    });
    await flushMicrotasks();

    await getRunner().stopActiveTurn({ botContextId: 'cli_test_bot', userId: 'ou_user' });
    h.emit({ type: 'done', data: { cancelled: true } });
    await waitForAssertion(() => expect(handle.finalize).toHaveBeenCalledTimes(1));
    expect(handle.finalize).toHaveBeenCalledWith('', {
      plan: {
        title: '1/2 · 运行核对',
        items: [
          { content: '准备环境', status: 'completed' },
          { content: '运行核对', status: 'in_progress' },
        ],
      },
    });
  });

  it('does not open a blank streaming handle on a no-op TaskList before its result arrives', async () => {
    const handle = { messageId: 'stream-tasklist', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn(vi.fn());

    h.emit({
      type: 'tool_use',
      data: { toolName: 'TaskList', toolUseId: 'tl-1', input: {} },
    });
    await flushMicrotasks();
    expect(mocks.feishuIm.startStreamingText).not.toHaveBeenCalled();

    h.emit({
      type: 'tool_result_full',
      data: {
        toolUseId: 'tl-1',
        fullText: JSON.stringify({ tasks: [{ id: '1', subject: '执行校验', status: 'in_progress' }] }),
      },
    });
    await waitForAssertion(() => {
      expect(mocks.feishuIm.startStreamingText).toHaveBeenCalledTimes(1);
      expect(handle.replace).toHaveBeenLastCalledWith('', {
        plan: {
          title: '0/1 · 执行校验',
          items: [{ content: '执行校验', status: 'in_progress' }],
        },
      });
    });
  });

  it('falls back to Markdown for a plan-only Feishu turn when the stream cannot be created', async () => {
    mocks.feishuIm.startStreamingText.mockRejectedValueOnce(new Error('card create denied'));
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn(vi.fn());
    h.emit({
      type: 'tool_use',
      data: {
        toolName: 'update_plan',
        toolUseId: 'plan:fallback',
        input: { plan: [{ step: '执行核对', status: 'in_progress' }] },
      },
    });
    await flushMicrotasks();
    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
      'ou_user', expect.stringContaining('执行核对'), { threadTs: undefined },
    ));
  });

  it('delivers a plan supplied only by the terminal snapshot without a streaming handle', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn(vi.fn());
    h.emit({
      type: 'done',
      data: { plan: [{ step: '收尾核对', status: 'completed' }] },
    });
    await waitForAssertion(() => expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
      'ou_user', expect.stringContaining('收尾核对'), { threadTs: undefined },
    ));
  });

  it('keeps a plan-only final on a non-Feishu streaming handle', async () => {
    runner = createTurnRunner({ ...fakeAdapter, channel: 'telegram' }, fakeRepo, fakeCards);
    const handle = { messageId: 'tg-plan', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn(vi.fn());
    h.emit({
      type: 'tool_use',
      data: {
        toolName: 'update_plan',
        toolUseId: 'plan:tg',
        input: { plan: [{ step: '继续核对', status: 'in_progress' }] },
      },
    });
    await flushMicrotasks();
    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => expect(handle.finalize).toHaveBeenCalled());
    const text = String(handle.finalize.mock.calls.at(-1)?.[0] ?? '');
    expect(text).toContain('继续核对');
    expect(text).toContain('◉');
  });

  it.each(['stream', 'start-failed', 'storage-failed'] as const)('commits terminal text to the channel sink before terminal delivery: %s', async mode => {
    const previous = fakeAdapter.output;
    const handle = { messageId: 'progress', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
    const commitFinal = vi.fn(async () => { if (mode === 'storage-failed') throw new Error('DISCORD_OUTBOX_STORAGE_UNAVAILABLE'); });
    fakeAdapter.output = { kind: 'rich-card', im: mocks.feishuIm as unknown as ChannelIM, commitFinal };
    if (mode === 'start-failed') mocks.feishuIm.startStreamingText.mockRejectedValue(new Error('offline'));
    else mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    try {
      const h = setupSession(async () => ({ accepted: true }));
      await runDefaultTurn(vi.fn(), { userMessageId: '30|8' });
      h.emit({ type: 'text', data: { text: 'finished', isFinal: true } });
      await flushMicrotasks(); h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => expect(commitFinal).toHaveBeenCalledWith(expect.objectContaining({ inputMessageId: '30|8', text: 'finished', terminal: 'done' })));
      await flushMicrotasks();
      expect(h.send).toHaveBeenCalledTimes(1); expect(handle.finalize).not.toHaveBeenCalled(); expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
      if (mode !== 'start-failed') expect(handle.close).toHaveBeenCalled();
    } finally { fakeAdapter.output = previous; }
  });

  it('guides a personal Feishu ACP turn with unreadable media to a new Cindy task', async () => {
    setMainLocale('en');
    const previous = fakeAdapter.output;
    const commitFinal = vi.fn(async (_delivery: { text: string }) => {});
    fakeAdapter.output = { kind: 'rich-card', im: mocks.feishuIm as unknown as ChannelIM, commitFinal };
    try {
      const h = setupSession(async () => ({ accepted: true }));
      Object.assign(h.session, { agentKind: 'acp' });
      const args = { botContextId: 'cli_test_bot', userId: 'ou_user', userMessageId: '30|8', text: 'first', attachments: [], queueMode: 'external' as const, beforeProviderStart: async () => undefined };
      const first = await getRunner().dispatchAgentTurn(args);
      if (first.kind !== 'accepted') throw new Error('first turn was not accepted');
      h.emit({ type: 'error', data: {
        message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.',
        reason: 'acp-request-failed', errorStatus: 400, isTerminal: true,
      } });
      const result = await first.terminal;
      expect(result.kind).toBe('error');
      expect(getRunner().vendorOptionsForSession(first.sessionId)?.source).toBe('feishu');
      const next = await getRunner().dispatchAgentTurn({ ...args, userMessageId: '30|9', text: 'continue' });
      if (next.kind !== 'accepted') throw new Error('follow-up was not accepted');
      expect(next.sessionId).toBe(first.sessionId);
      expect(h.send).toHaveBeenCalledTimes(2);
      h.emit({ type: 'done', data: {} });
      await next.terminal;
      expect(commitFinal.mock.calls).toHaveLength(2);
      expect(commitFinal.mock.calls[0]?.[0]?.text).toBe('❌ Error: The engine couldn’t read a file or media in this conversation. Start a new session in Cindy.');
    } finally { fakeAdapter.output = previous; }
  });

  it.each(['stream', 'start-failed', 'storage-failed'] as const)('commits terminal errors once and releases the next turn: %s', async mode => {
    setMainLocale('en');
    const previous = fakeAdapter.output;
    const handle = { messageId: 'progress', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
    const commitFinal = vi.fn(async () => { if (mode === 'storage-failed') throw new Error('DISCORD_OUTBOX_STORAGE_UNAVAILABLE'); });
    fakeAdapter.output = { kind: 'rich-card', im: mocks.feishuIm as unknown as ChannelIM, commitFinal };
    if (mode === 'start-failed') mocks.feishuIm.startStreamingText.mockRejectedValue(new Error('offline'));
    else mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    try {
      const h = setupSession(async () => ({ accepted: true }));
      const complete = vi.fn();
      const args = { botContextId: 'cli_test_bot', userId: 'ou_user', userMessageId: '30|8', text: 'question', attachments: [], queueMode: 'external' as const, beforeProviderStart: async () => undefined, onTurnComplete: complete };
      const first = await getRunner().dispatchAgentTurn(args);
      expect(first.kind).toBe('accepted');
      h.emit({ type: 'text', data: { text: 'partial answer', isFinal: true } });
      await flushMicrotasks();
      h.emit({ type: 'error', data: { message: 'terminal failure', isTerminal: true } });
      if (first.kind === 'accepted') await expect(first.terminal).resolves.toMatchObject({ kind: 'error', errorCode: 'agent_turn_error' });
      expect(commitFinal).toHaveBeenCalledTimes(1);
      expect(commitFinal).toHaveBeenCalledWith(expect.objectContaining({ inputMessageId: '30|8', terminal: 'error', errorCode: 'agent_turn_error', text: expect.stringContaining('❌ Error: terminal failure') }));
      expect(complete).toHaveBeenCalledTimes(1);
      expect(handle.finalize).not.toHaveBeenCalled();
      expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
      if (mode !== 'start-failed') expect(handle.close).toHaveBeenCalled();
      const next = await getRunner().dispatchAgentTurn({ ...args, userMessageId: '30|9' });
      expect(next.kind).toBe('accepted');
      expect(h.send).toHaveBeenCalledTimes(2);
      h.emit({ type: 'done', data: {} });
      if (next.kind === 'accepted') await next.terminal;
    } finally { fakeAdapter.output = previous; }
  });

  it.each([
    ['done', false], ['done', true], ['error', false], ['error', true],
  ] as const)('does not persist or send invalidated Discord output (%s, lookup rejects=%s) and drains its queue', async (terminal, rejects) => {
    type Factory = NonNullable<DiscordIMOptions['gatewayFactory']>;
    let appId = '2';
    let events!: Parameters<Factory>[0];
    let contents: string | null = null;
    const persist = vi.fn((value: string) => { contents = value; });
    const channel = { id: '20', guildId: '10', type: 0, isTextBased: () => true,
      permissionsFor: () => ({ has: () => true }), messages: {}, send: vi.fn(async () => ({ id: '91' })) };
    const sdk = { user: { id: '2' }, rest: { post: vi.fn(async () => ({ id: '90' })) },
      channels: { fetch: vi.fn(async () => channel), cache: new Map([['20', channel]]) } };
    const secrets = new Map([['discord-bot-token', 'fake-not-a-token'], ['discord-owner-user-id', '1'], ['discord-bot-lifecycle-announcement', 'false']]);
    const host: IMHost = {
      secrets: { read: key => secrets.get(key) ?? null, write: () => true, remove() {}, isAvailable: () => true },
      paths: { feishuMediaDir: '' }, httpPostForm: async () => ({ status: 200, body: {} }),
      ipc: { handle() {}, broadcast() {}, throwIpcError() { throw new Error('invalid'); } },
    };
    const im = new DiscordIM(host, {
      finalTextStorage: () => ({ key: 'test-owner', read: () => contents, write: persist, assertCurrent() {}, authorizationStamp: () => 'grant-1' }),
      channelAccess: { read: () => ({ channels: [{ guildId: '10', channelId: '20' }] }) },
      gatewayFactory: ev => {
        events = ev;
        return { get appId() { return appId; }, botTag: 'fake', client: sdk,
          connect: async () => ev.onStatus({ kind: 'connected', appId: 'fake' }), destroy: async () => {} } as unknown as ReturnType<Factory>;
      },
    });
    const lookupEntered = deferred<void>();
    const lookupReleased = deferred<void>();
    try {
      await im.init();
      const inbound = deferred<IMMessageEvent>();
      im.onMessage(inbound.resolve);
      events.onGuildMessage({ id: '8', guildId: '10', channelId: '20', channel,
        author: { id: '1', username: 'Owner' }, content: '<@2> question', mentions: { has: () => true } } as never);
      const event = await inbound.promise;
      const output = buildDiscordAdapterCore(im, fakeAdapter.config, desktopDiscordAdapterPorts).output;
      const commit = vi.spyOn(im, 'commitFinalText');
      const start = vi.spyOn(im, 'startStreamingText');
      const h = setupSession(async () => ({ accepted: true }));
      runner = createTurnRunner({ ...fakeAdapter, channel: 'discord', im, output, silentQueue: true }, fakeRepo, fakeCards);
      const firstComplete = vi.fn();
      const args = { botContextId: '2', userId: event.senderId, userMessageId: event.messageId,
        text: 'question', attachments: [], ackReactionIdPromise: null, beforeProviderStart: async () => undefined };
      const first = await runner.dispatchAgentTurn({ ...args, queueMode: 'external', onTurnComplete: firstComplete });
      if (first.kind !== 'accepted') throw new Error('expected accepted dispatch');
      sdk.channels.fetch.mockImplementationOnce(async () => {
        lookupEntered.resolve();
        await lookupReleased.promise;
        if (rejects) throw new Error('channel lookup failed');
        return channel;
      });
      h.emit({ type: 'text', data: { text: 'old identity answer', isFinal: true } });
      await lookupEntered.promise;
      appId = '4';
      const nextComplete = vi.fn();
      await runner.runAgentTurn({ ...args, userMessageId: '20|9', onTurnComplete: nextComplete });
      expect(h.send).toHaveBeenCalledOnce();
      h.emit(terminal === 'done' ? { type: 'done', data: {} }
        : { type: 'error', data: { message: 'provider failed', isTerminal: true } });
      lookupReleased.resolve();
      await expect(first.terminal).resolves.toMatchObject({ kind: terminal });
      await waitForAssertion(() => expect(h.send).toHaveBeenCalledTimes(2));
      expect(start).toHaveBeenCalledOnce();
      expect(commit).not.toHaveBeenCalled();
      expect(persist.mock.calls.flatMap(([value]) => (JSON.parse(value) as { entries: unknown[] }).entries)).toEqual([]);
      expect(sdk.rest.post).not.toHaveBeenCalled();
      expect(channel.send).not.toHaveBeenCalled();
      expect(firstComplete).toHaveBeenCalledOnce();
      expect(nextComplete).not.toHaveBeenCalled();
    } finally {
      lookupReleased.resolve();
      await runner?.disposeAllSessions(); runner = null;
      await im.dispose();
    }
  });

  it('keeps IM persistence, ack, card, and completion exactly-once when Maker recovery is transparent', async () => {
    const streamingHandle = {
      messageId: 'stream-recovered',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockResolvedValue(streamingHandle);
    const h = setupSession(async () => ({ accepted: true }));
    const onTurnComplete = vi.fn();
    await runDefaultTurn(onTurnComplete);
    h.emit({ type: 'session_id', data: 'sdk-fresh', source: 'claude-code' });
    h.emit({ type: 'text', data: { text: 'fresh answer', isFinal: true }, source: 'claude-code' });
    await flushMicrotasks();
    h.emit({ type: 'done', data: {}, source: 'claude-code' });
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(streamingHandle.finalize).toHaveBeenCalledTimes(1);
    });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      origin: { kind: 'user', surface: 'im' },
    }));
    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.reactToMessage).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalledWith(
      'ou_user',
      expect.stringContaining('错误'),
      expect.anything(),
    );
  });

  it('anchors direct IM capture to the durable accepted user message', async () => {
    mocks.persistUserMessage.mockResolvedValue({ clientId: 'im-anchor-client' });
    const h = setupSession(async () => ({ accepted: true }));
    const scope: ChannelToolScope = {
      channel: 'discord', botId: 'bot', laneUserId: 'lane', chatId: 'chat',
      chatKind: 'group', requesterIsOwner: true, companion: true,
      inputClientId: 'stale-input',
    };
    mocks.persistUserMessage.mockImplementationOnce(async () => {
      expect(readChannelToolScope({ sessionId: h.session.id, sessionInstanceId: h.session.instanceId })?.inputClientId).toBeUndefined();
      return { clientId: 'im-anchor-client' };
    });

    await runDefaultTurn(vi.fn(), { channelToolScope: scope });

    expect(mocks.beginTurnChangeSetAtDispatch).toHaveBeenCalledWith(h.session, 'im-anchor-client');
    expect(readChannelToolScope({ sessionId: h.session.id, sessionInstanceId: h.session.instanceId })?.inputClientId).toBe('im-anchor-client');
    expect(readChannelToolScope({ sessionId: h.session.id, sessionInstanceId: 'stale-instance' })).toBeNull();
    expect(mocks.persistUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ im: 'feishu', contextSnapshot: {} }),
      }),
    );
    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();
    expect(readChannelToolScope({ sessionId: h.session.id, sessionInstanceId: h.session.instanceId })).toBeNull();
  });

  it.each([
    ['group', false],
    ['direct', true],
  ] as const)('clears the restored question reminder for an accepted owner message only in a private chat (%s)', async (chatKind, clears) => {
    restoredReminder.noteAcceptedUserInput.mockClear();
    const h = setupSession(async () => ({ accepted: true }));
    const scope: ChannelToolScope = {
      channel: 'discord', botId: 'bot', laneUserId: 'lane', chatId: 'chat',
      chatKind, requesterIsOwner: true, companion: true,
    };

    await runDefaultTurn(vi.fn(), { channelToolScope: scope });

    if (clears) expect(restoredReminder.noteAcceptedUserInput).toHaveBeenCalledWith(h.session.id);
    else expect(restoredReminder.noteAcceptedUserInput).not.toHaveBeenCalled();
    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();
  });

  it.each([
    ['group', false],
    ['direct', true],
  ] as const)('treats a Telegram owner question answer as the owner\'s only in a private chat (%s)', async (chatKind, owner) => {
    runner = createTurnRunner({ ...fakeAdapter, channel: 'telegram' }, fakeRepo, fakeCards);
    const h = setupSession(async () => ({ accepted: true }));
    const scope: ChannelToolScope = {
      channel: 'telegram', botId: 'bot', laneUserId: 'lane', chatId: 'chat',
      chatKind, requesterIsOwner: true, companion: true,
    };

    await runDefaultTurn(vi.fn(), { channelToolScope: scope });

    const origin = h.send.mock.calls.at(-1)?.[1]?.origin;
    expect(origin).toBeDefined();
    expect(isOwnerChannelQuestionAnswer(origin)).toBe(owner);
    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();
  });

  async function answerCountsAsOwner(origin: unknown): Promise<boolean> {
    const questionSession = { id: 'task', getTurnGeneration: () => 1, getCurrentTurnOrigin: () => null };
    const noteUserAnswer = vi.fn();
    const answer = createAsyncQuestionInputDispatcher({
      maker: { getSessionMeta: async () => ({}), getSession: () => questionSession } as never,
      inputCoordinator: {
        ensureQueueRestored: async () => {}, isExecutionPaused: () => false, getProjection: () => ({ queuePaused: false }),
        getGeneration: () => 1, getInputAbortSignal: () => new AbortController().signal, isPausedForUncertainDelivery: () => false,
        steerControlInput: async () => 'queued', enqueue: vi.fn(), resume: vi.fn(),
      } as never,
      buildSessionControlInputItem: (async (params: { message: string }) => ({ ...params, text: params.message })) as never,
      noteAsyncQuestionReplyClientId: vi.fn(), noteUserAnswer,
    });
    await answer(questionSession as never, 'Answer', new AbortController().signal, 'q1', '> Q?\n\nAnswer', origin as never);
    return noteUserAnswer.mock.calls.length > 0;
  }

  it.each(['discord', 'dingtalk', 'wecom', 'feishu', 'imessage', 'telegram'].flatMap(channel => [
    [channel, 'group', false],
    [channel, 'direct', true],
  ] as const))('counts a %s %s question answer as the owner\'s only in a private chat', async (channel, chatKind, owner) => {
    runner = createTurnRunner({ ...fakeAdapter, channel: channel as never }, fakeRepo, fakeCards);
    const h = setupSession(async () => ({ accepted: true }));
    const scope = { channel, botId: 'bot', laneUserId: 'lane', chatId: 'chat', chatKind, requesterIsOwner: true, companion: true } as unknown as ChannelToolScope;

    await runDefaultTurn(vi.fn(), { channelToolScope: scope });

    expect(await answerCountsAsOwner(h.send.mock.calls.at(-1)?.[1]?.origin)).toBe(owner);
    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();
  });

  it('does not count an IM question answer whose origin carries no owner mark', async () => {
    expect(await answerCountsAsOwner({ kind: 'user', surface: 'im' })).toBe(false);
  });

  it('uses the adapter service identity for both early persistence and accepted enrichment', async () => {
    fakeAdapter.messageSourceIm = () => 'lark';
    try {
      const h = setupSession(async () => ({ accepted: true }));
      mocks.getMaker.mockReturnValue({
        ...createMakerHarness(h.session),
        getSession: () => h.session,
      });
      mocks.persistUserMessage.mockResolvedValue({ clientId: 'early-client' });
      await getRunner().persistInboundUserMessageEarly!({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        text: 'question',
      });
      expect(mocks.persistUserMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          source: expect.objectContaining({ im: 'lark', contextSnapshot: {} }),
        }),
      );

      await runDefaultTurn(vi.fn(), {
        prePersistedUserMessage: { sessionId: 'feishu-session', clientId: 'early-client' },
        contextSnapshot: { groupContext: 'saved background' },
      });
      expect(mocks.persistUserMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          existingClientId: 'early-client',
          source: expect.objectContaining({
            im: 'lark',
            contextSnapshot: { groupContext: 'saved background' },
          }),
        }),
      );
      expect(fakeAdapter.channel).toBe('feishu');
    } finally {
      delete fakeAdapter.messageSourceIm;
    }
  });

  it('defers persistence for a personal bot guest while keeping the owner fast path', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    mocks.getMaker.mockReturnValue({ ...createMakerHarness(h.session), getSession: () => h.session });
    mocks.persistUserMessage.mockResolvedValue({ clientId: 'early-client' });
    const runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, { personalGuests: { queueLimit: 5 } });
    const input = { botContextId: 'cli_test_bot', userId: 'ou_user', text: 'group question' };
    try {
      expect(await runner.persistInboundUserMessageEarly!({ ...input, requesterIsOwner: false })).toBeNull();
      expect(mocks.persistUserMessage).not.toHaveBeenCalled();
      expect(await runner.persistInboundUserMessageEarly!({ ...input, requesterIsOwner: true }))
        .toEqual({ sessionId: 'feishu-session', clientId: 'early-client' });
    } finally {
      runner.disposeAllSessions();
    }
  });

  it('marks early IM rows with an empty snapshot rather than parsing the user body as context', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    mocks.getMaker.mockReturnValue({
      ...createMakerHarness(h.session),
      getSession: () => h.session,
    });
    mocks.persistUserMessage.mockResolvedValue({ clientId: 'early-client' });
    const text = '<group_chat_context>\n[群里最近的消息]\nuser pasted this\n</group_chat_context>';
    await getRunner().persistInboundUserMessageEarly!({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      text,
    });
    expect(mocks.persistUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text,
        source: { im: 'feishu', userText: text, contentFormat: 'user-text', contextSnapshot: {} },
      }),
    );
  });

  it('reuses a pre-persisted user message instead of writing a second row', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    mocks.persistUserMessage.mockResolvedValue({ clientId: 'early-client' });

    await runDefaultTurn(vi.fn(), {
      prePersistedUserMessage: { sessionId: 'feishu-session', clientId: 'early-client' },
      contextSnapshot: { groupContext: '[Alice] saved background' },
    });

    expect(mocks.persistUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        existingClientId: 'early-client',
        source: expect.objectContaining({
          im: 'feishu',
          contextSnapshot: { groupContext: '[Alice] saved background' },
        }),
      }),
    );
    expect(mocks.beginTurnChangeSetAtDispatch).toHaveBeenCalledWith(h.session, 'early-client');
  });

  it('falls back to persisting when the pre-persisted row belongs to another session', async () => {
    mocks.persistUserMessage.mockResolvedValue({ clientId: 'im-anchor-client' });
    const h = setupSession(async () => ({ accepted: true }));

    await runDefaultTurn(vi.fn(), {
      prePersistedUserMessage: { sessionId: 'some-other-session', clientId: 'stale-client' },
    });

    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);
    expect(mocks.beginTurnChangeSetAtDispatch).toHaveBeenCalledWith(h.session, 'im-anchor-client');
  });

  it('never persists or anchors protected-group content even with a pre-persisted hint', async () => {
    setupSession(async () => ({ accepted: true }));

    await runDefaultTurn(vi.fn(), {
      protectedContent: true,
      prePersistedUserMessage: { sessionId: 'feishu-session', clientId: 'early-client' },
    });

    expect(mocks.persistUserMessage).not.toHaveBeenCalled();
    expect(mocks.beginTurnChangeSetAtDispatch).not.toHaveBeenCalled();
  });

  it('passes persisted null Pi providerId through cold IM session creation', async () => {
    mocks.findActiveSession.mockResolvedValue({
      id: 'feishu-session',
      agentKind: 'pi',
      workingDir: 'F:\\XDMaker',
      model: 'gpt-5',
      effort: 'high',
      permissionMode: 'auto',
      fastMode: false,
      sdkSessionId: null,
      providerId: null,
    });
    mocks.listProviders.mockResolvedValue([
      {
        id: 'xd',
        name: 'XD',
        source: 'builtin',
        connected: true,
        agents: ['pi'],
        models: { pi: [{ id: 'gpt-5' }] },
        routing: { pi: { upstream: 'https://gateway.example/v1', authStrategy: 'gateway-key' } },
      },
    ]);
    const h = createSessionHarness(async () => ({ accepted: true }));
    const maker = createMakerHarness(h.session);
    mocks.getMaker.mockReturnValue(maker);

    await runDefaultTurn();

    expect(maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'pi', providerId: null }),
    );
  });

  it('attaches a Main-owned IM origin proof to every channel dispatch', async () => {
    const h = setupSession(async () => ({ accepted: true }));

    await runDefaultTurn(vi.fn(), {
      text: 'pi install npm:context-mode',
      agentText: 'persona\nreply\ngroup context\nspeaker\nhandoff\nplan reconciliation',
    });

    const sendOptions = h.send.mock.calls[0]?.[1];
    expect(sendOptions?.[MAIN_OWNED_SEND_CONTEXT]).toEqual({
      origin: { kind: 'im', channel: 'feishu', taskId: 'msg-user' },
      rawChannelText: 'pi install npm:context-mode',
    });
  });

  describe('Auto-review references', () => {
    const quotedScreenshot = {
      attachments: [{ kind: 'image' as const, absPath: '/media/quoted.png', originalName: 'quoted.png', mimeType: 'image/png' }],
      replyContext: { author: '群友', text: '[图片]', attachmentCount: 1 },
    };
    const expected = {
      attachments: { images: 1, files: 0 },
      quotedMessages: [{ author: '群友', text: '[图片]', attachmentCount: 1 }],
    };

    it('stamps the replied-to message and attachments beside the raw channel text', async () => {
      const h = setupSession(async () => ({ accepted: true }));
      await runDefaultTurn(vi.fn(), {
        text: '这啥情况',
        agentText: '<reply_context>\n[群友] [图片]\n</reply_context>\n这啥情况',
        ...quotedScreenshot,
      });
      expect(h.send.mock.calls[0]?.[1]?.[MAIN_OWNED_SEND_CONTEXT]).toEqual({
        origin: { kind: 'im', channel: 'feishu', taskId: 'msg-user' },
        rawChannelText: '这啥情况',
        autoReviewReferences: expected,
      });
    });

    it('keeps the same references when a SESSION_RUNNING race requeues the message', async () => {
      vi.useFakeTimers();
      try {
        const err = Object.assign(new Error('SESSION_RUNNING'), { code: 'SESSION_RUNNING' });
        const h = setupSession(async () => ({ accepted: true }));
        h.send.mockRejectedValueOnce(err);
        await runDefaultTurn(vi.fn(), { text: '这啥情况', ...quotedScreenshot });
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(600);
        expect(h.send).toHaveBeenCalledTimes(2);
        expect(h.send.mock.calls[1]?.[1]?.[MAIN_OWNED_SEND_CONTEXT]).toMatchObject({
          rawChannelText: '这啥情况',
          autoReviewReferences: expected,
        });
        h.emit({ type: 'done', data: {} });
        await vi.runOnlyPendingTimersAsync();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('puts the channel note in the model message only; persisted text and raw channel text stay original', async () => {
    fakeAdapter.messageSourceIm = () => 'lark';
    try {
      mocks.persistUserMessage.mockResolvedValue({ clientId: 'im-anchor-client' });
      const h = setupSession(async () => ({ accepted: true }));

      await runDefaultTurn(vi.fn(), {
        text: 'hello',
        agentText: '<group_chat_context>…</group_chat_context>hello',
        channelNoteSource: { chatKind: 'group', chatId: 'oc_x', chatName: '产品群', senderId: 'ou_y' },
      });

      expect(h.send.mock.calls[0]?.[0]).toMatchObject({
        content:
          '[渠道说明] 系统追加，不是用户消息。本条来自 Lark 群「产品群」(chat_id: oc_x)，发言人 (user_id: ou_y)。\n\n' +
          '<group_chat_context>…</group_chat_context>hello',
      });
      expect(h.send.mock.calls[0]?.[1]?.[MAIN_OWNED_SEND_CONTEXT]).toMatchObject({
        rawChannelText: 'hello',
      });
      const persisted = JSON.stringify(mocks.persistUserMessage.mock.calls);
      expect(persisted).not.toContain('渠道说明');
      expect(persisted).not.toContain('chat_id');
    } finally {
      delete fakeAdapter.messageSourceIm;
    }
  });

  it('prepends the goal inactive note to the agent wire message only', async () => {
    mocks.peekGoalInactiveNote.mockResolvedValueOnce('GOAL-NOTE');
    const h = setupSession(async () => ({ accepted: true }));

    await runDefaultTurn(vi.fn(), { text: 'hello', agentText: 'hello' });

    expect(mocks.peekGoalInactiveNote).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0]?.[0]).toMatchObject({ content: 'GOAL-NOTE\n\nhello' });
  });

  it('sends unchanged when reading the goal inactive note fails', async () => {
    mocks.peekGoalInactiveNote.mockRejectedValueOnce(new Error('db unavailable'));
    const h = setupSession(async () => ({ accepted: true }));

    await runDefaultTurn(vi.fn(), { text: 'hello', agentText: 'hello' });

    expect(h.send.mock.calls[0]?.[0]).toMatchObject({ content: 'hello' });
  });

  it('marks only an accepted attached IM turn headless and releases it on done', async () => {
    const sendGate = deferred<SessionSendResult>();
    const h = setupAttachedSession(async () => sendGate.promise);
    const { turnPromise } = await startDefaultTurn();

    await waitForAssertion(() => {
      expect(h.send).toHaveBeenCalledTimes(1);
    });
    expect(isHeadlessGhostSetupTurn('desktop-attached-session')).toBe(false);

    sendGate.resolve({ accepted: true });
    await turnPromise;
    expect(isHeadlessGhostSetupTurn('desktop-attached-session')).toBe(true);

    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => {
      expect(isHeadlessGhostSetupTurn('desktop-attached-session')).toBe(false);
    });
  });

  it('releases an attached IM headless marker on terminal error', async () => {
    const h = setupAttachedSession(async () => ({ accepted: true }));

    await runDefaultTurn();
    expect(isHeadlessGhostSetupTurn('desktop-attached-session')).toBe(true);

    h.emit({ type: 'error', data: { message: 'terminal failure' } });
    await waitForAssertion(() => {
      expect(isHeadlessGhostSetupTurn('desktop-attached-session')).toBe(false);
    });
  });

  it('keeps channel-native IM turns on their existing non-marker path', async () => {
    const h = setupSession(async () => ({ accepted: true }));

    await runDefaultTurn();
    expect(isHeadlessGhostSetupTurn('feishu-session')).toBe(false);

    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();
    expect(isHeadlessGhostSetupTurn('feishu-session')).toBe(false);
  });

  it('holds a host turn lease and applies channel policy timeout/state metadata', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    const handleTextInteraction = vi.fn(
      async () =>
        ({
          kind: 'permission',
          behavior: 'allow',
        }) as const,
    );
    const commitFinal = vi.fn(async () => undefined);
    const channelAdapter: ImChannelAdapter = {
      ...fakeAdapter,
      channel: 'wechat',
      output: {
        kind: 'chunked-text',
        im: mocks.feishuIm as unknown as ChannelIM,
        commitFinal,
      },
      handleTextInteraction,
    };
    const localRunner = createTurnRunner(channelAdapter, fakeRepo, fakeCards);
    const states: string[] = [];
    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: 'msg-policy',
        text: 'run with policy',
        attachments: [],
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'wechat', taskId: 'task-policy' },
          confirmationSurface: 'channel',
          confirmationTimeoutMs: 12_345,
          onInteractionStateChange: (state) => states.push(state),
          forceConfirmToolCall: () => true,
        },
      });

      expect(h.acquireTurnLease).toHaveBeenCalledOnce();
      const request: InteractionRequest = {
        kind: 'permission',
        requestId: 'interaction-policy',
        toolName: 'bash',
        input: { command: 'pnpm test' },
      };
      await expect(h.dispatchInteraction(request)).resolves.toEqual({
        kind: 'permission',
        behavior: 'allow',
      });
      expect(handleTextInteraction).toHaveBeenCalledWith('ou_user', expect.objectContaining({
        ...request,
        description: expect.stringContaining('来源：'),
        metadata: expect.objectContaining({ imSourceDescription: expect.stringContaining('来源：') }),
      }), {
        sharedPermission: expect.objectContaining({ decide: expect.any(Function) }),
        timeoutMs: 12_345,
      });
      expect(states).toEqual(['waiting', 'resolved']);

      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => expect(h.releaseTurnLease).toHaveBeenCalledOnce());
    } finally {
      await localRunner.disposeAllSessions();
    }
  });

  it.each([
    [true, 'owner'],
    [undefined, 'unknown'],
  ] as const)('stamps the channel owner check onto the interaction route (requesterIsOwner=%s)', async (requesterIsOwner, authority) => {
    const h = setupSession(async () => ({ accepted: true }));
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: `msg-owner-${String(requesterIsOwner)}`,
        text: '更新 Cindy',
        attachments: [],
        ...(requesterIsOwner ? { requesterIsOwner } : {}),
      });
      expect(getActiveInteractionRoute(h.session as never)).toMatchObject({
        origin: { kind: 'im' },
        requesterAuthority: authority,
      });
      h.emit({ type: 'done', data: {} });
    } finally {
      await localRunner.disposeAllSessions();
    }
  });

  it('hard-denies destructive actions nested inside a channel dispatch wrapper', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    mocks.checkDestructiveToolCall.mockImplementation((toolName, input) =>
      toolName === 'bash' &&
      input &&
      typeof input.command === 'string' &&
      /\brm\b/.test(input.command)
        ? { destructive: true, reason: 'shell command contains `rm`' }
        : { destructive: false },
    );
    const handleTextInteraction = vi.fn(
      async () =>
        ({
          kind: 'permission',
          behavior: 'allow',
        }) as const,
    );
    const channelAdapter: ImChannelAdapter = {
      ...fakeAdapter,
      channel: 'wechat',
      output: {
        kind: 'chunked-text',
        im: mocks.feishuIm as unknown as ChannelIM,
        commitFinal: vi.fn(async () => undefined),
      },
      handleTextInteraction,
    };
    const localRunner = createTurnRunner(channelAdapter, fakeRepo, fakeCards);
    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: 'msg-policy-hard-deny',
        text: 'run with policy',
        attachments: [],
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'wechat', taskId: 'task-hard-deny' },
          confirmationSurface: 'channel',
          forceConfirmToolCall: () => true,
        },
      });

      const decision = await h.dispatchInteraction({
        kind: 'permission',
        requestId: 'interaction-hard-deny',
        toolName: 'mcp__cindy__ghost_call',
        input: {
          ghost_id: 'files',
          tool: 'call_tool',
          args: { name: 'bash', args: { command: 'rm -rf generated' } },
        },
      });
      expect(decision).toMatchObject({
        kind: 'permission',
        behavior: 'deny',
      });
      expect(handleTextInteraction).not.toHaveBeenCalled();
    } finally {
      h.emit({ type: 'done', data: {} });
      await localRunner.disposeAllSessions();
    }
  });

  it.each([
    { arm: 'no_card', reason: 'no_card' },
    { arm: 'send', reason: 'card send failed: delivery unavailable' },
    { arm: 'pending', reason: 'pending failed: superseded' },
  ] as const)('dismisses the plan when its card fails ($arm)', async ({ arm, reason }) => {
    const h = setupSession(async () => ({ accepted: true }));
    const card = { title: 'Card', body: 'Body', buttons: [{ id: 'approve', label: 'Approve' }] };
    mocks.buildPlanReviewCard.mockReturnValue(arm === 'no_card' ? null : card);
    mocks.registerPending.mockRejectedValueOnce(new Error('superseded'));
    const im = {
      ...mocks.feishuIm,
      sendInteractiveCard: vi.fn(async () => {
        if (arm === 'send') throw new Error('delivery unavailable');
        return { messageId: 'card' };
      }),
    } as unknown as ChannelIM;
    const localRunner = createTurnRunner({ ...fakeAdapter, im, output: { kind: 'rich-card', im } } as ImChannelAdapter, fakeRepo, fakeCards);
    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot', userId: 'ou_user', userMessageId: 'msg-card-failure', text: 'plan it', attachments: [],
      });
      await expect(h.dispatchInteraction({ kind: 'plan_review', requestId: 'card-failure', plan: 'Plan' }))
        .resolves.toEqual({ kind: 'plan_review', behavior: 'deny', reason, dismissed: true });
    } finally {
      mocks.registerPending.mockReset();
      h.emit({ type: 'done', data: {} });
      await localRunner.disposeAllSessions();
    }
  });

  it('does not hard-deny destructive actions on verified owner IM turns', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    mocks.checkDestructiveToolCall.mockImplementation((toolName, input) =>
      toolName === 'bash' &&
      input &&
      typeof input.command === 'string' &&
      /\brm\b/.test(input.command)
        ? { destructive: true, reason: 'shell command contains `rm`' }
        : { destructive: false },
    );
    const handleTextInteraction = vi.fn(
      async () =>
        ({
          kind: 'permission',
          behavior: 'allow',
        }) as const,
    );
    const channelAdapter: ImChannelAdapter = {
      ...fakeAdapter,
      channel: 'wechat',
      output: {
        kind: 'chunked-text',
        im: mocks.feishuIm as unknown as ChannelIM,
        commitFinal: vi.fn(async () => undefined),
      },
      handleTextInteraction,
    };
    const localRunner = createTurnRunner(channelAdapter, fakeRepo, fakeCards);
    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_owner',
        userMessageId: 'msg-owner-no-hard-deny',
        text: 'clean generated output',
        attachments: [],
        requesterIsOwner: true,
      });

      const decision = await h.dispatchInteraction({
        kind: 'permission',
        requestId: 'interaction-owner-allow',
        toolName: 'mcp__cindy__ghost_call',
        input: {
          ghost_id: 'files',
          tool: 'call_tool',
          args: { name: 'bash', args: { command: 'rm -rf generated' } },
        },
      });
      expect(decision).toMatchObject({
        kind: 'permission',
        behavior: 'allow',
      });
      expect(handleTextInteraction).toHaveBeenCalledTimes(1);
    } finally {
      h.emit({ type: 'done', data: {} });
      await localRunner.disposeAllSessions();
    }
  });

  it.each(['no_card', 'send', 'pending', 'chunked_no_handler'] as const)(
    'dismisses ask_user_question when delivery fails (%s) and still drains queued follow-up messages',
    async (arm) => {
      const sentTexts: string[] = [];
      const h = setupSession(async (msg) => {
        const text = typeof msg === 'string' ? msg : (msg as { content?: unknown }).content;
        if (typeof text === 'string') sentTexts.push(text);
        return { accepted: true };
      });
      const card = { title: 'Ask', body: 'Body', buttons: [{ id: 'ask:pick', label: 'Yes' }] };
      mocks.buildAskUserCard.mockReturnValue(arm === 'no_card' ? null : card);
      if (arm === 'pending') {
        mocks.registerPending.mockRejectedValueOnce(new Error('superseded'));
      }
      const im = {
        ...mocks.feishuIm,
        sendInteractiveCard: vi.fn(async () => {
          if (arm === 'send') throw new Error('delivery unavailable');
          return { messageId: 'card' };
        }),
      } as unknown as ChannelIM;
      const adapter: ImChannelAdapter = arm === 'chunked_no_handler'
        ? {
            ...fakeAdapter,
            output: {
              kind: 'chunked-text',
              im,
              commitFinal: vi.fn(async () => undefined),
            },
            handleTextInteraction: undefined,
          }
        : { ...fakeAdapter, im, output: { kind: 'rich-card', im } };
      const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
      try {
        await localRunner.runAgentTurn({
          botContextId: 'cli_test_bot',
          userId: 'ou_user',
          userMessageId: 'msg-ask-fail-1',
          text: 'first turn',
          attachments: [],
        });
        await localRunner.runAgentTurn({
          botContextId: 'cli_test_bot',
          userId: 'ou_user',
          userMessageId: 'msg-ask-fail-2',
          text: 'queued follow-up',
          attachments: [],
        });
        await expect(
          h.dispatchInteraction({
            kind: 'ask_user_question',
            requestId: `ask-fail-${arm}`,
            questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }],
          }),
        ).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });

        h.emit({ type: 'done', data: {} });
        await vi.waitFor(() => expect(sentTexts).toContain('queued follow-up'));
      } finally {
        mocks.registerPending.mockReset();
        h.emit({ type: 'done', data: {} });
        await localRunner.disposeAllSessions();
      }
    },
  );

  it('re-evaluates live channelToolScope owner attestation mid-turn and fails closed on revocation or conflict', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    mocks.checkDestructiveToolCall.mockImplementation((toolName, input) =>
      toolName === 'bash' &&
      input &&
      typeof input.command === 'string' &&
      /\brm\b/.test(input.command)
        ? { destructive: true, reason: 'shell command contains `rm`' }
        : { destructive: false },
    );
    const handleTextInteraction = vi.fn(
      async () =>
        ({
          kind: 'permission',
          behavior: 'allow',
        }) as const,
    );
    const channelAdapter: ImChannelAdapter = {
      ...fakeAdapter,
      channel: 'wechat',
      output: {
        kind: 'chunked-text',
        im: mocks.feishuIm as unknown as ChannelIM,
        commitFinal: vi.fn(async () => undefined),
      },
      handleTextInteraction,
    };
    const localRunner = createTurnRunner(channelAdapter, fakeRepo, fakeCards);
    let ownerCurrent = true;
    const onStateChange = vi.fn();
    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_owner',
        userMessageId: 'msg-owner-scope-live',
        text: 'clean generated output',
        attachments: [],
        onInteractionStateChange: onStateChange,
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'wechat', taskId: 'redundant-owner-policy' },
          confirmationSurface: 'desktop',
          forceConfirmToolCall: () => true,
        },
        channelToolScope: {
          channel: 'wechat',
          botId: 'cli_test_bot',
          laneUserId: 'ou_owner',
          chatId: 'ou_owner',
          chatKind: 'direct',
          requesterIsOwner: true,
          companion: false,
          assertCurrent: () => {
            if (!ownerCurrent) throw new Error('WECHAT_SCOPE_CHANGED');
          },
        },
      });

      expect(h.send.mock.calls[0]?.[1]?.turnPermissionPolicy).toBeUndefined();

      const firstDecision = await h.dispatchInteraction({
        kind: 'permission',
        requestId: 'interaction-live-before-revoke',
        toolName: 'bash',
        input: { command: 'rm -rf generated' },
      });
      expect(firstDecision).toMatchObject({ kind: 'permission', behavior: 'allow' });
      expect(handleTextInteraction).toHaveBeenCalledTimes(1);

      ownerCurrent = false;
      const secondDecision = await h.dispatchInteraction({
        kind: 'permission',
        requestId: 'interaction-live-after-revoke',
        toolName: 'bash',
        input: { command: 'rm -rf generated' },
      });
      expect(secondDecision).toMatchObject({
        kind: 'permission',
        behavior: 'deny',
        reason: expect.stringContaining('[destructiveGuard]'),
      });
      expect(handleTextInteraction).toHaveBeenCalledTimes(1);
    } finally {
      h.emit({ type: 'done', data: {} });
      await localRunner.disposeAllSessions();
    }

    const hConflict = setupSession(async () => ({ accepted: true }));
    handleTextInteraction.mockClear();
    const conflictRunner = createTurnRunner(channelAdapter, fakeRepo, fakeCards);
    try {
      await conflictRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_guest',
        userMessageId: 'msg-owner-scope-conflict',
        text: 'clean generated output',
        attachments: [],
        requesterIsOwner: true,
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'wechat', taskId: 'conflict-guest-policy' },
          confirmationSurface: 'channel',
          forceConfirmToolCall: () => true,
        },
        channelToolScope: {
          channel: 'wechat',
          botId: 'cli_test_bot',
          laneUserId: 'ou_guest',
          chatId: 'ou_guest',
          chatKind: 'direct',
          requesterIsOwner: false,
          companion: false,
        },
      });

      expect(hConflict.send.mock.calls[0]?.[1]?.turnPermissionPolicy).toBeDefined();
      const denied = await hConflict.dispatchInteraction({
        kind: 'permission',
        requestId: 'interaction-conflict-deny',
        toolName: 'bash',
        input: { command: 'rm -rf generated' },
      });
      expect(denied).toMatchObject({
        kind: 'permission',
        behavior: 'deny',
        reason: expect.stringContaining('[destructiveGuard]'),
      });
      expect(handleTextInteraction).not.toHaveBeenCalled();
    } finally {
      hConflict.emit({ type: 'done', data: {} });
      await conflictRunner.disposeAllSessions();
    }
  });

  it('reconciles messageHandler owner DM authority from channelToolScopeFor when turnPermissionPolicyFor is undefined', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    const im = {
      ...mocks.feishuIm,
      onMessage: vi.fn((_handler: (event: IMMessageEvent) => void) => () => {}),
    };
    const runAgentTurn = vi.fn<
      (args: Parameters<ReturnType<typeof createTurnRunner>['runAgentTurn']>[0]) => Promise<{
        kind: 'accepted';
        sessionId: string;
        acceptedAt: number;
        terminal: Promise<void>;
      }>
    >(async () => ({ kind: 'accepted', sessionId: 'feishu-session', acceptedAt: 1, terminal: Promise.resolve() }));
    const adapter: ImChannelAdapter = {
      ...fakeAdapter,
      im: im as unknown as ChannelIM,
      turnPermissionPolicyFor: () => undefined,
      channelToolScopeFor: (event) => ({
        channel: 'feishu',
        im: mocks.feishuIm as never,
        botId: event.contextId,
        laneUserId: event.senderId,
        chatId: event.chatId,
        threadId: '',
        chatKind: 'direct',
        requesterIsOwner: event.senderId === 'ou_owner',
        triggerMessageId: event.messageId,
        companion: false,
      }),
    };
    const fakeRunner = {
      runAgentTurn,
    } as unknown as ReturnType<typeof createTurnRunner>;
    const detach = createMessageHandler(adapter, {} as ImSlashHandlers, fakeRunner)(adapter.im);
    const deliver = im.onMessage.mock.calls[0]![0];
    try {
      await deliver({
        channelName: 'feishu',
        chatId: 'oc_dm_owner',
        senderId: 'ou_owner',
        contextId: 'cli_bot',
        invoked: true,
        messageId: 'om_owner_dm',
        text: 'hello',
        attachments: [],
        unsupported: [],
      });
      await deliver({
        channelName: 'feishu',
        chatId: 'oc_dm_stranger',
        senderId: 'ou_stranger',
        contextId: 'cli_bot',
        invoked: true,
        messageId: 'om_stranger_dm',
        text: 'hello',
        attachments: [],
        unsupported: [],
      });
      expect(runAgentTurn).toHaveBeenCalledTimes(2);
      expect(runAgentTurn.mock.calls[0]?.[0]?.requesterIsOwner).toBe(true);
      expect(runAgentTurn.mock.calls[1]?.[0]?.requesterIsOwner).toBe(false);
    } finally {
      detach();
      void h;
    }
  });

  it('cancels channel-owned text confirmation and releases its lease on session cleanup', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    let resolveTextInteraction!: (decision: InteractionDecision) => void;
    const handleTextInteraction = vi.fn(
      async () =>
        new Promise<InteractionDecision>((resolve) => {
          resolveTextInteraction = resolve;
        }),
    );
    const cancelTextInteraction = vi.fn(
      (_userId: string, _requestId: string, decision: InteractionDecision) => {
        resolveTextInteraction(decision);
        return true;
      },
    );
    const channelAdapter: ImChannelAdapter = {
      ...fakeAdapter,
      channel: 'wechat',
      output: {
        kind: 'chunked-text',
        im: mocks.feishuIm as unknown as ChannelIM,
        commitFinal: vi.fn(async () => undefined),
      },
      handleTextInteraction,
      cancelTextInteraction,
    };
    const localRunner = createTurnRunner(channelAdapter, fakeRepo, fakeCards);

    await localRunner.runAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      userMessageId: 'msg-policy-cleanup',
      text: 'run with policy',
      attachments: [],
      turnPermissionPolicy: {
        origin: { kind: 'im', channel: 'wechat', taskId: 'task-policy-cleanup' },
        confirmationSurface: 'channel',
        confirmationTimeoutMs: 30_000,
        forceConfirmToolCall: () => true,
      },
    });
    const request: InteractionRequest = {
      kind: 'permission',
      requestId: 'interaction-cleanup',
      toolName: 'bash',
      input: { command: 'pnpm test' },
    };
    const decision = h.dispatchInteraction(request);
    await waitForAssertion(() => expect(handleTextInteraction).toHaveBeenCalledOnce());

    await localRunner.disposeAllSessions();
    await expect(decision).resolves.toMatchObject({
      kind: 'permission',
      behavior: 'deny',
      reason: 'session_cleanup',
    });
    expect(cancelTextInteraction).toHaveBeenCalledWith(
      'ou_user',
      'interaction-cleanup',
      expect.objectContaining({ behavior: 'deny', reason: 'session_cleanup' }),
    );
    expect(h.releaseTurnLease).toHaveBeenCalledOnce();
  });

  it.each([
    {
      label: 'returns false',
      createCancelTextInteraction: () => vi.fn(() => false),
    },
    {
      label: 'is not implemented',
      createCancelTextInteraction: () => undefined,
    },
  ])(
    'preserves the router cancellation reason when channel cancelTextInteraction $label',
    async ({ createCancelTextInteraction }) => {
      const h = setupSession(async () => ({ accepted: true }));
      const handleTextInteraction = vi.fn(
        async () => new Promise<InteractionDecision>(() => undefined),
      );
      const cancelTextInteraction = createCancelTextInteraction();
      const channelAdapter: ImChannelAdapter = {
        ...fakeAdapter,
        channel: 'wechat',
        output: {
          kind: 'chunked-text',
          im: mocks.feishuIm as unknown as ChannelIM,
          commitFinal: vi.fn(async () => undefined),
        },
        handleTextInteraction,
        ...(cancelTextInteraction ? { cancelTextInteraction } : {}),
      };
      const localRunner = createTurnRunner(channelAdapter, fakeRepo, fakeCards);

      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: 'msg-policy-fallback',
        text: 'run with policy',
        attachments: [],
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'wechat', taskId: 'task-policy-fallback' },
          confirmationSurface: 'channel',
          confirmationTimeoutMs: 30_000,
          forceConfirmToolCall: () => true,
        },
      });
      const decision = h.dispatchInteraction({
        kind: 'permission',
        requestId: 'interaction-fallback',
        toolName: 'bash',
        input: { command: 'pnpm test' },
      });
      await waitForAssertion(() => expect(handleTextInteraction).toHaveBeenCalledOnce());

      await localRunner.disposeAllSessions();
      await expect(decision).resolves.toMatchObject({
        kind: 'permission',
        behavior: 'deny',
        reason: 'session_cleanup',
      });
      expect(mocks.cancelPending).toHaveBeenCalledWith('interaction-fallback', 'session_cleanup');
      expect(mocks.cancelPending).toHaveBeenCalledOnce();
      if (cancelTextInteraction) {
        expect(cancelTextInteraction).toHaveBeenCalledWith(
          'ou_user',
          'interaction-fallback',
          expect.objectContaining({ behavior: 'deny', reason: 'session_cleanup' }),
        );
      }
      expect(h.releaseTurnLease).toHaveBeenCalledOnce();
    },
  );

  it('does not reacquire attached IM headless state from a late acceptance callback', async () => {
    let lateOnAccepted: NonNullable<Parameters<Session['send']>[1]>['onAccepted'];
    const h = setupAttachedSession(async () => ({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    }));
    h.send.mockImplementationOnce(async (_message, opts) => {
      lateOnAccepted = opts?.onAccepted;
      return { accepted: false, reason: 'cancelled-before-dispatch' };
    });

    await runDefaultTurn();
    expect(isHeadlessGhostSetupTurn('desktop-attached-session')).toBe(false);

    await lateOnAccepted?.();
    expect(isHeadlessGhostSetupTurn('desktop-attached-session')).toBe(false);
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();
  });

  it('sends retirement recovery separately after the personal IM turn has completed', async () => {
    setMainLocale('zh-CN');
    const terminal = deferred<void>();
    const ended = deferred<void>();
    const closeFailure = deferred<void>();
    let running = false;
    const handle = {
      id: 'pi', agentKind: 'pi', model: 'm',
      send: vi.fn(async () => { running = true; }),
      close: vi.fn(async () => { await closeFailure.promise; throw new Error('exit unconfirmed'); }),
      isTurnRunning: () => running, setInteractionResolver() {},
      async *events() {
        await terminal.promise;
        yield { type: 'text', data: { text: 'saved result', isFinal: true }, source: 'pi' } as AgentEvent;
        running = false;
        yield { type: 'done', data: { status: 'completed' }, source: 'pi' } as AgentEvent;
        await ended.promise;
      },
    } as unknown as AgentSessionHandle;
    const logger = { ...mocks.logger, trace() {}, fatal() {}, child() { return this; } };
    const session = new Session({ id: 'feishu-session', agentKind: 'pi', workDir: '/repo',
      handle, capabilities: {} as Capabilities, logger, turnStallMs: 0 });
    mocks.getMaker.mockReturnValue(createMakerHarness(session));
    const complete = vi.fn();
    try {
      await runDefaultTurn(complete);
      expect(await session.closeAfterCurrentTurn({ failureEvent: () => ({ type: 'text', data: {
        text: 'restart-cindy-to-refresh-packages', isFinal: true,
      } }) })).toBe('deferred');
      terminal.resolve();
      await waitForAssertion(() => expect(complete).toHaveBeenCalledOnce());
      mocks.feishuIm.sendText.mockClear();
      closeFailure.resolve();
      await waitForAssertion(() => expect(session.getStatus()).toBe('error'));
      expect(mocks.feishuIm.sendText).toHaveBeenCalledExactlyOnceWith('ou_user',
        'Pi 扩展未能完成刷新。请重启 Cindy 后再使用 Pi。', { threadTs: undefined });
      expect(complete).toHaveBeenCalledOnce();
      expect(handle.send).toHaveBeenCalledOnce();
    } finally {
      closeFailure.resolve();
      vi.mocked(handle.close).mockImplementation(async () => { ended.resolve(); });
      await session.close();
      setMainLocale('en');
    }
  });

  it('preserves queued IM input when an explicit switch takes over pending Pi retirement', async () => {
    function handle(kind: 'pi' | 'claude-code') {
      let end!: () => void;
      const ended = new Promise<void>(resolve => { end = resolve; });
      return {
        id: kind, agentKind: kind, model: 'm',
        send: vi.fn(async () => {}), close: vi.fn(async () => { end(); }),
        isTurnRunning: () => false, setInteractionResolver() {},
        async *events() { await ended; yield* [] as AgentEvent[]; },
      } as unknown as AgentSessionHandle;
    }
    const oldHandle = handle('pi'), newHandle = handle('claude-code');
    const agent = (kind: 'pi' | 'claude-code', runtime: AgentSessionHandle) => ({
      kind, capabilities: {}, startSession: vi.fn(async () => runtime),
    }) as unknown as BaseAgent;
    const storage = {
      get: vi.fn(async () => null),
      create: vi.fn(async meta => ({ ...meta, createdAt: 1, updatedAt: 1 })),
      update: vi.fn(async () => {}), list: vi.fn(async () => []), delete: vi.fn(async () => {}),
    } as unknown as SessionStorage;
    const logger = { ...mocks.logger, trace() {}, fatal() {}, child() { return this; } };
    const maker = new Maker({ agents: { pi: agent('pi', oldHandle), 'claude-code': agent('claude-code', newHandle) }, storage, logger });
    const old = await maker.createSession({ id: 'feishu-session', agentKind: 'pi', workingDir: '/repo', model: 'm' });
    const closeEvents: MakerEvent[] = [];
    maker.on(event => { if (event.type === 'session:closed') closeEvents.push(event); });
    mocks.getMaker.mockReturnValue(maker);
    const releaseSwitch = vi.fn();
    const acquirePendingAgentSwitch = vi.fn(async () => {
      const release = old.acquireTurnLease()!;
      expect(await maker.closeSessionIfCurrent(old, 'runtime-refresh', { afterCurrentTurn: true })).toBe('deferred');
      try {
        await maker.closeSession(old.id, 'agent-switch');
        await maker.createSession({ id: old.id, agentKind: 'claude-code', workingDir: '/repo', model: 'm' });
      } finally { release(); }
      return releaseSwitch;
    });
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, { acquirePendingAgentSwitch });
    try {
      await localRunner.runAgentTurn({ botContextId: 'cli_test_bot', userId: 'ou_user',
        userMessageId: 'switch-after-retirement', text: 'send to the selected engine', attachments: [] });
      expect(acquirePendingAgentSwitch).toHaveBeenCalledOnce();
      expect(newHandle.send).toHaveBeenCalledOnce();
      expect(oldHandle.send).not.toHaveBeenCalled();
      expect(closeEvents).toEqual([{ type: 'session:closed', sessionId: old.id, session: old, reason: 'agent-switch' }]);
      expect(localRunner.getMakerSessionById(old.id)).toBe(maker.getSession(old.id));
      expect(releaseSwitch).toHaveBeenCalledOnce();
    } finally {
      localRunner.disposeAllSessions();
      await maker.closeSession(old.id);
    }
  });

  it.each(['agent-switch', 'runtime-refresh'] as const)('preserves queued IM input across a %s close during send', async (reason) => {
    const order: string[] = [];
    const turnPermissionPolicy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'wechat' },
      confirmationSurface: 'channel',
      forceConfirmToolCall: () => false,
    };
    const oldSession = createSessionHarness(async () => ({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    }));
    const switchedSession = createSessionHarness(async () => {
      order.push('send');
      emitMakerEvent({
        type: 'session:closed',
        sessionId: 'feishu-session',
        session: switchedSession.session,
        reason: 'requested',
      });
      return {
        accepted: false,
        reason: 'cancelled-before-dispatch',
      };
    });
    let live: Session | undefined = oldSession.session;
    const maker = {
      createSession: vi.fn(async () => oldSession.session),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      getSession: vi.fn(() => live),
      on: vi.fn((listener: (event: MakerEvent) => void) => {
        makerEventListeners.push(listener);
        return () => {
          makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
        };
      }),
    };
    mocks.getMaker.mockReturnValue(maker);
    const releaseAgentSwitchLock = vi.fn(() => {
      order.push('release');
    });
    const acquirePendingAgentSwitch = vi.fn(async () => {
      order.push('apply');
      live = switchedSession.session;
      emitMakerEvent({
        type: 'session:closed',
        sessionId: 'feishu-session',
        session: oldSession.session,
        reason,
      });
      return releaseAgentSwitchLock;
    });
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      acquirePendingAgentSwitch,
    });

    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: 'msg-agent-switch',
        text: 'send after switch',
        attachments: [],
        turnPermissionPolicy,
      });

      expect(acquirePendingAgentSwitch).toHaveBeenCalledWith('feishu-session', {
        channelOwned: true,
      });
      expect(oldSession.send).not.toHaveBeenCalled();
      expect(switchedSession.send).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ turnPermissionPolicy }),
      );
      expect(mocks.wireSessionToIpcExternal).toHaveBeenLastCalledWith(switchedSession.session);
      expect(order).toEqual(['apply', 'send', 'release']);
      expect(localRunner.getMakerSessionById('feishu-session')).toBeNull();
    } finally {
      localRunner.disposeAllSessions();
    }
  });

  it.each([
    {
      label: 'Agent capability is unavailable',
      capabilities: {} as Capabilities,
      agentKind: 'claude-code' as const,
      mode: 'ask' as const,
      failureKind: 'agent',
    },
    {
      label: 'Agent explicitly lacks permissionGate even in Full access',
      capabilities: {
        turnPermissionPolicy: {
          supported: { supported: false, reason: 'sdk-missing' },
          unsupportedPermissionModes: ['bypassPermissions'],
        },
      } as unknown as Capabilities,
      agentKind: 'acp' as const,
      mode: 'bypassPermissions' as const,
      failureKind: 'agent',
    },
    {
      label: 'only the final permission mode is unsupported',
      capabilities: {
        turnPermissionPolicy: {
          supported: { supported: true },
          unsupportedPermissionModes: ['bypassPermissions'],
        },
      } as unknown as Capabilities,
      agentKind: 'claude-code' as const,
      mode: 'bypassPermissions' as const,
      failureKind: 'mode',
    },
  ])(
    'classifies final turn-policy rejection when $label',
    async ({ capabilities, agentKind, mode, failureKind }) => {
      const h = createSessionHarness(
        async () => {
          throw new TurnPermissionPolicyUnsupportedError(agentKind, mode);
        },
        'feishu-session',
        { capabilities },
      );
      mocks.getMaker.mockReturnValue(createMakerHarness(h.session));

      const dispatch = await getRunner().dispatchAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: `msg-policy-${failureKind}`,
        text: 'policy failure',
        attachments: [],
        queueMode: 'external',
        beforeProviderStart: vi.fn(async () => undefined),
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'wechat' },
          confirmationSurface: 'channel',
          forceConfirmToolCall: () => false,
        },
      });

      expect(dispatch).toEqual({
        kind: 'rejected',
        reason: `TURN_PERMISSION_POLICY_UNSUPPORTED:${failureKind}:${mode}`,
      });
    },
  );

  it.each([
    {
      capabilities: {} as Capabilities,
      mode: 'ask' as const,
      expected: 'AGENT_UNSUPPORTED_COPY',
      expectedFallback: false,
      expectedPersistReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
    },
    {
      capabilities: {} as Capabilities,
      mode: 'bypassPermissions' as const,
      expected: 'MODE_UNSUPPORTED_COPY:bypassPermissions',
      expectedFallback: false,
      expectedPersistReason: null,
    },
    {
      capabilities: {
        turnPermissionPolicy: {
          supported: { supported: false, reason: 'sdk-missing' },
          unsupportedPermissionModes: ['bypassPermissions'],
        },
      } as unknown as Capabilities,
      mode: 'bypassPermissions' as const,
      expected: 'AGENT_UNSUPPORTED_COPY',
      expectedFallback: true,
      expectedPersistReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:bypassPermissions',
    },
    {
      capabilities: {
        turnPermissionPolicy: {
          supported: { supported: true },
          unsupportedPermissionModes: ['bypassPermissions'],
        },
      } as unknown as Capabilities,
      mode: 'bypassPermissions' as const,
      expected: 'MODE_UNSUPPORTED_COPY:bypassPermissions',
      expectedFallback: false,
      expectedPersistReason: null,
    },
  ])(
    'maps policy rejection to the matching user guidance',
    async ({ capabilities, mode, expected, expectedFallback, expectedPersistReason }) => {
      const h = createSessionHarness(
        async () => {
          throw new TurnPermissionPolicyUnsupportedError('acp', mode);
        },
        'feishu-session',
        { capabilities },
      );
      mocks.getMaker.mockReturnValue(createMakerHarness(h.session));
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'exhausted' as const }));
      const localRunner = createTurnRunner(
        {
          ...fakeAdapter,
          ui: {
            ...fakeAdapter.ui,
            error: {
              ...fakeAdapter.ui.error,
              agentUnsupported: 'AGENT_UNSUPPORTED_COPY',
              permissionModeUnsupported: (permissionMode: string) =>
                `MODE_UNSUPPORTED_COPY:${permissionMode}`,
            },
          },
        },
        fakeRepo,
        fakeCards,
        {
          canUseModelGroupOverloadFallback: async () => mode === 'bypassPermissions',
          tryModelGroupOverloadFallback,
        },
      );

      try {
        await localRunner.runAgentTurn({
          botContextId: 'cli_test_bot',
          userId: 'ou_user',
          userMessageId: `msg-policy-copy-${mode}`,
          text: 'policy failure',
          attachments: [],
          turnPermissionPolicy: {
            origin: { kind: 'im', channel: 'wechat' },
            confirmationSurface: 'channel',
            forceConfirmToolCall: () => false,
          },
        });

        if (expectedFallback) {
          expect(tryModelGroupOverloadFallback).toHaveBeenCalledExactlyOnceWith(
            'feishu-session',
            expect.objectContaining({
              turnPolicyUnsupported: true,
              accountUnavailable: false,
              allowBotFallback: false,
            }),
          );
        } else {
          expect(tryModelGroupOverloadFallback).not.toHaveBeenCalled();
        }
        expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
          'ou_user',
          expected,
          expect.anything(),
        );
        if (expectedPersistReason) {
          expect(mocks.persistDispatchError).toHaveBeenCalledExactlyOnceWith('feishu-session', expect.objectContaining({
            message: expected, reason: expectedPersistReason,
          }));
        } else {
          expect(mocks.persistDispatchError).not.toHaveBeenCalled();
        }
      } finally {
        localRunner.disposeAllSessions();
      }
    },
  );

  it('skips the turn policy when the channel declares the session mode optional (Full access guardrail removal)', async () => {
    mocks.peekSessionById.mockImplementationOnce(async () => ({
      permissionMode: 'bypassPermissions',
    } as unknown as ImSessionRow));
    const h = createSessionHarness(async () => ({ accepted: true }));
    mocks.getMaker.mockReturnValue(createMakerHarness(h.session));
    const localAdapter = {
      ...fakeAdapter,
      isCompanionBot: () => true,
    } as unknown as ImChannelAdapter;
    const localRunner = createTurnRunner(localAdapter, fakeRepo, fakeCards, {});

    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'g/oc_group1/omt_t1',
        userMessageId: 'msg-policy-skip',
        text: 'full access group turn',
        attachments: [],
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'feishu', taskId: 'msg-policy-skip' },
          confirmationSurface: 'channel',
          forceConfirmToolCall: () => false,
        },
      });

      expect(h.session.send).toHaveBeenCalledTimes(1);
      expect(h.session.send).toHaveBeenCalledWith(
        expect.anything(),
        expect.not.objectContaining({ turnPermissionPolicy: expect.anything() }),
      );
      expect(h.session.acquireTurnLease).not.toHaveBeenCalled();
    } finally {
      localRunner.disposeAllSessions();
    }
  });

  it('keeps the turn policy for personal-bot group members and refuses a member turn without one', async () => {
    mocks.peekSessionById.mockImplementation(async () => ({
      permissionMode: 'bypassPermissions',
    } as unknown as ImSessionRow));
    const h = createSessionHarness(async () => ({ accepted: true }));
    mocks.getMaker.mockReturnValue(createMakerHarness(h.session));
    const localAdapter = {
      ...fakeAdapter,
      isCompanionBot: () => true,
    } as unknown as ImChannelAdapter;
    const localRunner = createTurnRunner(localAdapter, fakeRepo, fakeCards, { personalGuests: { queueLimit: 5 } });
    const policy = {
      origin: { kind: 'im' as const, channel: 'feishu' as const, taskId: 'msg-guest' },
      autoReviewContext: { requesterAuthority: 'guest' as const, source: 'group' as const },
      confirmationSurface: 'channel' as const,
      forceConfirmToolCall: () => false,
    };
    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'g/oc_group1',
        userMessageId: 'msg-guest',
        text: 'member question',
        attachments: [],
        requesterIsOwner: false,
        turnPermissionPolicy: policy,
      });
      expect(h.session.send).toHaveBeenCalledTimes(1);
      const sent = h.send.mock.calls[0]?.[1]?.turnPermissionPolicy;
      expect(sent).toMatchObject({
        origin: policy.origin,
        autoReviewContext: policy.autoReviewContext,
        confirmationSurface: policy.confirmationSurface,
      });
      expect(sent?.forceConfirmToolCall('mcp__cindy_memory__call_tool', { name: 'memory_read', args: {} })).toBe(true);
      expect(sent?.forceConfirmToolCall('Read', {})).toBe(false);

      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'g/oc_group1',
        userMessageId: 'msg-guest-2',
        text: 'member question without policy',
        attachments: [],
        requesterIsOwner: false,
      });
      expect(h.session.send).toHaveBeenCalledTimes(1);
    } finally {
      mocks.peekSessionById.mockReset();
      localRunner.disposeAllSessions();
    }
  });

  it.each(['done', 'error', 'setup-failure', 'user-change', 'switch-failure', 'dispose'] as const)(
    'temporarily applies guest Auto and releases it on %s', async (ending) => {
      let runtime: Session['permissionModeState'] = { mode: 'bypassPermissions', generation: 0 };
      const setMode = vi.fn<Session['setPermissionModeIfUnchanged']>(async (expected, mode) => {
        if (ending === 'switch-failure') throw new Error('permission switch failed');
        if (runtime.mode !== expected.mode || runtime.generation !== expected.generation) return false;
        runtime = { mode, generation: runtime.generation + 1 };
        return true;
      });
      const h = createSessionHarness(async () => {
        expect(runtime.mode).toBe('auto');
        return { accepted: true };
      }, 'feishu-session', { capabilities: {
        setPermissionModeMidSession: { supported: true },
        permissionModes: [{ id: 'auto' }, { id: 'bypassPermissions' }],
        turnPermissionPolicy: { supported: { supported: true }, unsupportedPermissionModes: ['bypassPermissions'] },
      } as unknown as Capabilities });
      Object.defineProperty(h.session, 'stablePermissionModeState', { get: () => ({ ...runtime }) });
      h.session.setPermissionModeIfUnchanged = setMode;
      mocks.getMaker.mockReturnValue(createMakerHarness(h.session));
      const policy: TurnPermissionPolicy = {
        origin: { kind: 'im', channel: 'telegram' },
        autoReviewContext: { requesterAuthority: 'guest', source: 'group' },
        confirmationSurface: 'channel', forceConfirmToolCall: () => true,
      };
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
      try {
        const result = await localRunner.dispatchAgentTurn({
          botContextId: 'cli_test_bot', userId: 'ou_user', userMessageId: 'guest-auto',
          text: 'guest request', attachments: [], queueMode: 'external',
          turnPermissionPolicy: policy, requesterIsOwner: false,
          beforeProviderStart: async () => {
            if (ending === 'setup-failure') throw new Error('setup failed');
          },
        });
        if (ending === 'setup-failure' || ending === 'switch-failure') {
          expect(result.kind).toBe('rejected');
        } else {
          expect(result.kind).toBe('accepted');
          expect(runtime.mode).toBe('auto');
          const sentPolicy = h.send.mock.calls[0]?.[1]?.turnPermissionPolicy;
          expect(sentPolicy).toEqual({ ...policy, forceConfirmToolCall: expect.any(Function) });
          expect(sentPolicy?.forceConfirmToolCall('Read', {})).toBe(true);
          expect(h.releaseTurnLease).not.toHaveBeenCalled();
          if (ending === 'user-change') runtime = { mode: 'ask', generation: runtime.generation + 1 };
          if (ending === 'dispose') localRunner.disposeAllSessions();
          else h.emit(ending === 'error'
            ? { type: 'error', data: { message: 'provider failed' } }
            : { type: 'done', data: {} });
          if (result.kind === 'accepted') await result.terminal;
        }
        await vi.waitFor(() => expect(h.releaseTurnLease).toHaveBeenCalledOnce());
        expect(runtime.mode).toBe(ending === 'user-change' ? 'ask' : 'bypassPermissions');
        expect(h.acquireTurnLease).toHaveBeenCalledOnce();
      } finally { localRunner.disposeAllSessions(); }
    },
  );

  it.each([
    ['telegram', () => createTelegramGuestTurnPermissionPolicy('guest', false)!, true],
    ['dingtalk', () => createDingTalkTurnPermissionPolicy('guest', false)!, true],
    ['feishu', () => createFeishuGroupTurnPermissionPolicy('guest', false)!, true],
    ['wechat', () => createWechatTurnPermissionPolicy('unknown')!, false],
  ] as const)('retains the %s policy and keeps the real Session occupied through Auto restoration', async (_channel, makePolicy, memoryNeedsOwner) => {
    const terminal = deferred<void>();
    const ended = deferred<void>();
    const restoreStarted = deferred<void>();
    const restoreReady = deferred<void>();
    let mode = 'bypassPermissions';
    let running = false;
    const handle = {
      id: 'pi', agentKind: 'pi', model: 'm',
      validateSendOptions: vi.fn((options) => {
        if (options.turnPermissionPolicy && mode === 'bypassPermissions') {
          throw new TurnPermissionPolicyUnsupportedError('pi', mode);
        }
      }),
      setPermissionMode: vi.fn(async (next: string) => {
        if (next === 'bypassPermissions') {
          restoreStarted.resolve();
          await restoreReady.promise;
        }
        mode = next;
      }),
      send: vi.fn(async () => { running = true; }),
      close: vi.fn(async () => { ended.resolve(); }),
      isTurnRunning: () => running, setInteractionResolver() {},
      async *events() {
        await terminal.promise;
        running = false;
        yield { type: 'done', data: { status: 'completed' }, source: 'pi' } as AgentEvent;
        await ended.promise;
      },
    } as unknown as AgentSessionHandle;
    const session = new Session({ id: 'feishu-session', agentKind: 'pi', workDir: '/repo',
      handle, permissionMode: 'bypassPermissions', turnStallMs: 0,
      logger: { ...mocks.logger, trace() {}, fatal() {}, child() { return this; } },
      capabilities: {
        permissionModes: [{ id: 'auto' }, { id: 'bypassPermissions' }],
        setPermissionModeMidSession: { supported: true },
        turnPermissionPolicy: { supported: { supported: true }, unsupportedPermissionModes: ['bypassPermissions'] },
      } as unknown as Capabilities,
    });
    mocks.getMaker.mockReturnValue(createMakerHarness(session));
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
    const policy = makePolicy();
    try {
      const result = await localRunner.dispatchAgentTurn({
        botContextId: 'cli_test_bot', userId: 'ou_user', userMessageId: 'guest-real-session',
        text: 'guest request', attachments: [], queueMode: 'external',
        turnPermissionPolicy: policy, requesterIsOwner: false, beforeProviderStart: async () => {},
      });
      expect(result.kind).toBe('accepted');
      expect(handle.send).toHaveBeenCalledOnce();
      expect(handle.validateSendOptions).toHaveBeenCalledWith(
        expect.objectContaining({ turnPermissionPolicy: withGuestMemoryConfirmation(policy) }),
      );
      const sentPolicy = vi.mocked(handle.validateSendOptions!).mock.calls[0]![0]!.turnPermissionPolicy!;
      expect(sentPolicy.forceConfirmToolCall('mcp__cindy_memory__call_tool', { name: 'memory_read', args: {} }))
        .toBe(memoryNeedsOwner);
      if (!memoryNeedsOwner) expect(sentPolicy).toBe(policy);
      expect(mode).toBe('auto');
      terminal.resolve();
      await restoreStarted.promise;
      expect(session.isTurnRunning()).toBe(true);
      restoreReady.resolve();
      await waitForAssertion(() => expect(session.isTurnRunning()).toBe(false));
      expect(mode).toBe('bypassPermissions');
      expect(session.permissionModeState).toEqual({ mode: 'bypassPermissions', generation: 2 });
      if (result.kind === 'accepted') await result.terminal;
    } finally {
      terminal.resolve();
      restoreReady.resolve();
      await localRunner.disposeAllSessions();
      await session.close();
    }
  });

  it('switches from an ACP engine without permissionGate in Full access and applies temporary guest Auto', async () => {
    const terminal = deferred<void>();
    const ended = deferred<void>();
    let builtinMode = 'bypassPermissions';
    let builtinRunning = false;
    const acpHarness = createSessionHarness(
      async () => {
        throw new TurnPermissionPolicyUnsupportedError('acp', 'bypassPermissions');
      },
      'feishu-session',
      {
        capabilities: {
          permissionModes: [{ id: 'ask' }, { id: 'auto' }, { id: 'bypassPermissions' }],
          setPermissionModeMidSession: { supported: true },
          turnPermissionPolicy: {
            supported: { supported: false, reason: 'sdk-missing' },
            unsupportedPermissionModes: ['bypassPermissions'],
          },
        } as unknown as Capabilities,
      },
    );
    (acpHarness.session as unknown as { agentKind: string }).agentKind = 'acp';
    const builtinHandle = {
      id: 'codex', agentKind: 'codex', model: 'm',
      validateSendOptions: vi.fn((options) => {
        if (options.turnPermissionPolicy && builtinMode === 'bypassPermissions') {
          throw new TurnPermissionPolicyUnsupportedError('codex', builtinMode);
        }
      }),
      setPermissionMode: vi.fn(async (next: string) => {
        builtinMode = next;
      }),
      send: vi.fn(async () => { builtinRunning = true; }),
      close: vi.fn(async () => { ended.resolve(); }),
      isTurnRunning: () => builtinRunning,
      setInteractionResolver() {},
      async *events() {
        await terminal.promise;
        builtinRunning = false;
        yield { type: 'done', data: { status: 'completed' }, source: 'codex' } as AgentEvent;
        await ended.promise;
      },
    } as unknown as AgentSessionHandle;
    const builtinSession = new Session({
      id: 'feishu-session', agentKind: 'codex', workDir: '/repo',
      handle: builtinHandle, permissionMode: 'bypassPermissions', turnStallMs: 0,
      logger: { ...mocks.logger, trace() {}, fatal() {}, child() { return this; } },
      capabilities: {
        permissionModes: [{ id: 'ask' }, { id: 'auto' }, { id: 'bypassPermissions' }],
        setPermissionModeMidSession: { supported: true },
        turnPermissionPolicy: { supported: { supported: true }, unsupportedPermissionModes: ['bypassPermissions'] },
      } as unknown as Capabilities,
    });
    let activeSession: Session = acpHarness.session;
    const maker = createMakerHarness(acpHarness.session);
    maker.getSession.mockImplementation(() => activeSession);
    maker.createSession.mockImplementation(async () => activeSession);
    mocks.getMaker.mockReturnValue(maker);
    const tryModelGroupOverloadFallback = vi.fn(async () => {
      activeSession = builtinSession;
      return { outcome: 'switched' as const, sourceSwitch: { from: 'Antigravity', to: 'Codex' } };
    });
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      canUseModelGroupOverloadFallback: vi.fn(async () => true),
      tryModelGroupOverloadFallback,
    });
    const policy = createTelegramGuestTurnPermissionPolicy('guest-acp-full-access', false);
    try {
      const result = await localRunner.dispatchAgentTurn({
        botContextId: 'cli_test_bot', userId: 'g/-100', userMessageId: 'guest-acp-full-access',
        text: 'guest request while on ACP full access', attachments: [], queueMode: 'external',
        turnPermissionPolicy: policy, requesterIsOwner: false, beforeProviderStart: async () => {},
      });
      expect(result.kind).toBe('accepted');
      expect(tryModelGroupOverloadFallback).toHaveBeenCalledExactlyOnceWith(
        'feishu-session',
        expect.objectContaining({
          turnPolicyUnsupported: true, accountUnavailable: false, allowBotFallback: false,
        }),
      );
      expect(builtinHandle.send).toHaveBeenCalledOnce();
      expect(builtinMode).toBe('auto');
      const sentPolicy = vi.mocked(builtinHandle.validateSendOptions!).mock.calls[0]?.[0]?.turnPermissionPolicy;
      expect(sentPolicy?.forceConfirmToolCall('mcp__cindy_memory__call_tool', { name: 'memory_read', args: {} })).toBe(true);
      terminal.resolve();
      if (result.kind === 'accepted') await result.terminal;
      await waitForAssertion(() => expect(builtinMode).toBe('bypassPermissions'));
      expect(builtinSession.permissionModeState).toEqual({ mode: 'bypassPermissions', generation: 2 });
    } finally {
      terminal.resolve();
      await localRunner.disposeAllSessions();
      await builtinSession.close();
    }
  });

  it('keeps a non-optional group policy in Full access so the turn fails closed', async () => {
    mocks.peekSessionById.mockClear();
    const h = createSessionHarness(
      async () => {
        throw new TurnPermissionPolicyUnsupportedError('pi', 'bypassPermissions');
      },
      'telegram-guest-full-access',
      {
        capabilities: {
          turnPermissionPolicy: {
            supported: { supported: true },
            unsupportedPermissionModes: ['bypassPermissions'],
          },
        } as unknown as Capabilities,
      },
    );
    mocks.getMaker.mockReturnValue(createMakerHarness(h.session));
    const turnPermissionPolicy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'telegram', taskId: 'msg-guest-policy' },
      confirmationSurface: 'channel',
      forceConfirmToolCall: () => false,
    };
    const localAdapter = {
      ...fakeAdapter,
      isCompanionBot: () => false,
    } as unknown as ImChannelAdapter;
    const localRunner = createTurnRunner(localAdapter, fakeRepo, fakeCards, {});

    try {
      const dispatch = await localRunner.dispatchAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'g/-100/77',
        userMessageId: 'msg-guest-policy',
        text: 'guest full access group turn',
        attachments: [],
        queueMode: 'external',
        beforeProviderStart: vi.fn(async () => undefined),
        turnPermissionPolicy,
      });

      expect(dispatch).toEqual({
        kind: 'rejected',
        reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:mode:bypassPermissions',
      });
      expect(mocks.peekSessionById).not.toHaveBeenCalled();
    } finally {
      localRunner.disposeAllSessions();
    }
  });

  it('keeps the turn policy for other modes even for a companion bot', async () => {
    mocks.peekSessionById.mockImplementationOnce(
      async () => ({ permissionMode: 'auto' } as unknown as ImSessionRow),
    );
    const h = createSessionHarness(
      async () => {
        throw new TurnPermissionPolicyUnsupportedError('claude-code', 'bypassPermissions');
      },
      'feishu-session-2',
      {
        capabilities: {
          turnPermissionPolicy: {
            supported: { supported: true },
            unsupportedPermissionModes: ['bypassPermissions'],
          },
        } as unknown as Capabilities,
      },
    );
    mocks.getMaker.mockReturnValue(createMakerHarness(h.session));
    const localAdapter = {
      ...fakeAdapter,
      isCompanionBot: () => true,
    } as unknown as ImChannelAdapter;
    const localRunner = createTurnRunner(localAdapter, fakeRepo, fakeCards, {});

    try {
      const dispatch = await localRunner.dispatchAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'g/oc_group1/omt_t1',
        userMessageId: 'msg-policy-kept',
        text: 'auto group turn',
        attachments: [],
        queueMode: 'external',
        beforeProviderStart: vi.fn(async () => undefined),
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'feishu', taskId: 'msg-policy-kept' },
          confirmationSurface: 'channel',
          forceConfirmToolCall: () => false,
        },
      });
      expect(dispatch).toEqual({
        kind: 'rejected',
        reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:mode:bypassPermissions',
      });
    } finally {
      localRunner.disposeAllSessions();
    }
  });

  it('sends a private fix card to the owner DM when a group turn is rejected for Full access', async () => {
    const h = createSessionHarness(
      async () => {
        throw new TurnPermissionPolicyUnsupportedError('claude-code', 'bypassPermissions');
      },
      'feishu-session',
      {
        capabilities: {
          turnPermissionPolicy: {
            supported: { supported: true },
            unsupportedPermissionModes: ['bypassPermissions'],
          },
        } as unknown as Capabilities,
      },
    );
    mocks.getMaker.mockReturnValue(createMakerHarness(h.session));

    await getRunner().runAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'g/oc_group1/omt_t1',
      userMessageId: 'msg-fix-card',
      text: 'policy failure in group',
      attachments: [],
      turnPermissionPolicy: {
        origin: { kind: 'im', channel: 'feishu', taskId: 'msg-fix-card' },
        confirmationSurface: 'channel',
        forceConfirmToolCall: () => false,
      },
    });

    expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
      'g/oc_group1/omt_t1',
      expect.stringContaining('/permission'),
      expect.anything(),
    );
    expect(mocks.feishuIm.sendInteractiveCard).toHaveBeenCalledWith(
      'g/oc_group1/omt_t1',
      expect.objectContaining({ title: expect.any(String) }),
      { deliverToOwnerDm: true },
    );
  });

  it.each([
    { label: 'a task that started with the account memory index', startedWithIndex: true, restarted: true },
    { label: 'a task that started without it', startedWithIndex: false, restarted: false },
  ])('restarts $label before a shared-conversation turn is sent', async ({ startedWithIndex, restarted }) => {
    const order: string[] = [];
    const oldSession = createSessionHarness(async () => {
      order.push('send-old');
      return { accepted: true };
    });
    const rebuilt = createSessionHarness(async () => {
      order.push('send-rebuilt');
      return { accepted: true };
    });
    let live: Session | undefined = oldSession.session;
    const maker = {
      createSession: vi.fn(async () => {
        if (live) return live;
        order.push('recreate');
        live = rebuilt.session;
        return rebuilt.session;
      }),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      closeSessionIfCurrent: vi.fn(async (session: Session, reason: string) => {
        order.push(`close:${reason}`);
        live = undefined;
        emitMakerEvent({ type: 'session:closed', sessionId: 'feishu-session', session, reason: 'runtime-refresh' });
        return 'closed' as const;
      }),
      getSession: vi.fn(() => live),
      on: vi.fn((listener: (event: MakerEvent) => void) => {
        makerEventListeners.push(listener);
        return () => {
          makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
        };
      }),
    };
    mocks.getMaker.mockReturnValue(maker);
    forgetNotedChannelSessionsForTest();
    await noteSessionStartAccountIndex('feishu-session', startedWithIndex);
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      acquirePendingAgentSwitch: vi.fn(async () => vi.fn()),
    });

    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: `msg-shared-${startedWithIndex}`,
        text: 'what do you know about the owner?',
        attachments: [],
        channelNoteSource: { chatKind: 'group' },
      });

      if (restarted) {
        expect(maker.closeSessionIfCurrent).toHaveBeenCalledWith(oldSession.session, 'runtime-refresh');
        expect(order).toEqual(['close:runtime-refresh', 'recreate', 'send-rebuilt']);
      } else {
        expect(maker.closeSessionIfCurrent).not.toHaveBeenCalled();
        expect(order).toEqual(['send-old']);
      }
    } finally {
      localRunner.disposeAllSessions();
      forgetNotedChannelSessionsForTest();
    }
  });

  it('refuses to send a shared channel turn when a running session carrying the account index cannot be recycled', async () => {
    const oldSession = createSessionHarness(async () => ({ accepted: true }));
    const maker = {
      createSession: vi.fn(async () => oldSession.session),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      closeSessionIfCurrent: vi.fn(async () => { throw new Error('close failed'); }),
      getSession: vi.fn(() => oldSession.session),
      on: vi.fn(() => () => {}),
    };
    mocks.getMaker.mockReturnValue(maker);
    forgetNotedChannelSessionsForTest();
    await noteSessionStartAccountIndex('feishu-session', true);
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      acquirePendingAgentSwitch: vi.fn(async () => vi.fn()),
    });

    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: 'msg-shared-close-failed',
        text: 'what do you know about the owner?',
        attachments: [],
        channelNoteSource: { chatKind: 'group' },
      });
      expect(oldSession.session.send).not.toHaveBeenCalled();
    } finally {
      localRunner.disposeAllSessions();
      forgetNotedChannelSessionsForTest();
    }
  });

  it('does not suppress a requested close during no-op switch acquisition', async () => {
    const oldSession = createSessionHarness(async () => ({ accepted: true }));
    let live: Session | undefined = oldSession.session;
    const maker = {
      createSession: vi.fn(async () => oldSession.session),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      getSession: vi.fn(() => live),
      on: vi.fn((listener: (event: MakerEvent) => void) => {
        makerEventListeners.push(listener);
        return () => {
          makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
        };
      }),
    };
    mocks.getMaker.mockReturnValue(maker);
    const acquirePendingAgentSwitch = vi.fn(async () => {
      live = undefined;
      emitMakerEvent({
        type: 'session:closed',
        sessionId: 'feishu-session',
        session: oldSession.session,
        reason: 'requested',
      });
      return vi.fn();
    });
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      acquirePendingAgentSwitch,
    });

    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: 'msg-close-race',
        text: 'do not recreate',
        attachments: [],
      });

      expect(oldSession.send).not.toHaveBeenCalled();
      expect(maker.createSession).toHaveBeenCalledTimes(1);
      expect(localRunner.getMakerSessionById('feishu-session')).toBeNull();
    } finally {
      localRunner.disposeAllSessions();
    }
  });

  it.each([
    { reason: 'runtime-refresh', precedingRefresh: false },
    { reason: 'requested', precedingRefresh: false },
    { reason: 'unexpected', precedingRefresh: false },
    { reason: 'runtime-refresh', precedingRefresh: true },
    { reason: 'requested', precedingRefresh: true },
    { reason: 'unexpected', precedingRefresh: true },
  ] as const)(
    'handles $reason outside switch acquisition with precedingRefresh=$precedingRefresh',
    async ({ reason, precedingRefresh }) => {
      vi.useFakeTimers();
      const oldSession = createSessionHarness(async () => ({ accepted: true }));
      const replacement = createSessionHarness(async () => ({ accepted: true }));
      oldSession.isTurnRunning.mockReturnValue(true);
      let live: Session | undefined = oldSession.session;
      const maker = {
        createSession: vi.fn(async () => oldSession.session),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        getSession: vi.fn(() => live),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
          };
        }),
      };
      mocks.getMaker.mockReturnValue(maker);
      const acquirePendingAgentSwitch = vi.fn(async () => vi.fn());
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch,
      });
      const firstComplete = vi.fn();
      const secondComplete = vi.fn();
      try {
        for (const [index, onTurnComplete] of [firstComplete, secondComplete].entries()) {
          await localRunner.runAgentTurn({
            botContextId: 'cli_test_bot', userId: 'ou_user',
            userMessageId: `queued-${index}`, text: `message-${index}`, attachments: [],
            onTurnComplete,
          });
        }
        expect(acquirePendingAgentSwitch).not.toHaveBeenCalled();
        oldSession.isTurnRunning.mockReturnValue(false);
        const intermediate = createSessionHarness(async () => ({ accepted: true }));
        if (precedingRefresh) {
          live = undefined;
          emitMakerEvent({
            type: 'session:closed', sessionId: 'feishu-session',
            session: oldSession.session, reason: 'runtime-refresh',
          });
          live = intermediate.session;
          expect(localRunner.getMakerSessionById('feishu-session')).toBe(intermediate.session);
        }
        live = undefined;
        emitMakerEvent({
          type: 'session:closed', sessionId: 'feishu-session',
          session: precedingRefresh ? intermediate.session : oldSession.session, reason,
        });
        expect(localRunner.getMakerSessionById('feishu-session')).toBeNull();
        live = replacement.session;
        expect(localRunner.getMakerSessionById('feishu-session')).toBe(
          reason === 'runtime-refresh' ? replacement.session : null,
        );
        await vi.advanceTimersByTimeAsync(600);
        expect(oldSession.send).not.toHaveBeenCalled();
        expect(intermediate.send).not.toHaveBeenCalled();
        if (reason !== 'runtime-refresh') {
          expect(replacement.send).not.toHaveBeenCalled();
          expect(localRunner.getMakerSessionById('feishu-session')).toBeNull();
          expect(mocks.persistUserMessage).not.toHaveBeenCalled();
          expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(2);
          return;
        }
        expect(replacement.send).toHaveBeenCalledTimes(1);
        expect(firstComplete).not.toHaveBeenCalled();
        expect(secondComplete).not.toHaveBeenCalled();
        expect(localRunner.getMakerSessionById('feishu-session')).toBe(replacement.session);
        emitMakerEvent({
          type: 'session:closed', sessionId: 'feishu-session',
          session: oldSession.session, reason: 'unexpected',
        });
        replacement.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(600);
        expect(replacement.send).toHaveBeenCalledTimes(2);
        expect(firstComplete).toHaveBeenCalledOnce();
        expect(secondComplete).not.toHaveBeenCalled();
        expect(replacement.send.mock.calls.map(([message]) => message)).toEqual([
          expect.objectContaining({ content: 'message-0' }),
          expect.objectContaining({ content: 'message-1' }),
        ]);
        replacement.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(600);
        expect(secondComplete).toHaveBeenCalledOnce();
      } finally {
        localRunner.disposeAllSessions();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { operation: 'stop', queued: true },
    { operation: 'stop', queued: false },
    { operation: 'dispose', queued: true },
    { operation: 'dispose', queued: false },
  ] as const)(
    '$operation targets the current runtime after refresh with queued=$queued',
    async ({ operation, queued }) => {
      vi.useFakeTimers();
      const oldSession = createSessionHarness(async () => ({ accepted: true }));
      const replacement = createSessionHarness(async () => ({ accepted: true }));
      oldSession.isTurnRunning.mockReturnValue(queued);
      replacement.isTurnRunning.mockReturnValue(true);
      let live: Session | undefined = oldSession.session;
      mocks.getMaker.mockReturnValue({
        createSession: vi.fn(async () => oldSession.session),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        getSession: vi.fn(() => live),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
          };
        }),
      });
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch: vi.fn(async () => vi.fn()),
      });
      try {
        await localRunner.runAgentTurn({
          botContextId: 'cli_test_bot', userId: 'ou_user',
          userMessageId: 'queued-control', text: 'queued input', attachments: [],
        });
        if (!queued) {
          oldSession.emit({ type: 'done', data: {} });
          await vi.advanceTimersByTimeAsync(600);
          oldSession.send.mockClear();
        }
        oldSession.isTurnRunning.mockReturnValue(false);
        live = undefined;
        emitMakerEvent({
          type: 'session:closed', sessionId: 'feishu-session',
          session: oldSession.session, reason: 'runtime-refresh',
        });
        live = replacement.session;
        if (operation === 'stop') {
          expect(await localRunner.stopActiveTurn({
            botContextId: 'cli_test_bot', userId: 'ou_user',
          })).toEqual({ stopped: true, droppedQueued: queued ? 1 : 0 });
          expect(replacement.abort).toHaveBeenCalledOnce();
        } else {
          await localRunner.disposeOneSession('feishu-session');
          expect(replacement.session.close).toHaveBeenCalledOnce();
          expect(localRunner.getMakerSessionById('feishu-session')).toBeNull();
        }
        expect(oldSession.abort).not.toHaveBeenCalled();
        expect(oldSession.session.close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(600);
        expect(oldSession.send).not.toHaveBeenCalled();
        expect(replacement.send).not.toHaveBeenCalled();
      } finally {
        await localRunner.disposeAllSessions();
        vi.useRealTimers();
      }
    },
  );

  it.each(['rich-card', 'chunked-text', 'chunked-final-error'] as const)(
    'cancels stopped input waiting for the send lock with %s output', async (outputKind) => {
    const previousOutput = fakeAdapter.output;
    const beginReply = vi.fn(async () => undefined);
    const commitFinal = vi.fn(async () => undefined);
    if (outputKind !== 'rich-card') {
      fakeAdapter.output = {
        kind: 'chunked-text', im: mocks.feishuIm as unknown as ChannelIM, beginReply, commitFinal,
      };
      if (outputKind === 'chunked-final-error') commitFinal.mockRejectedValueOnce(new Error('disconnected'));
    }
    const oldSession = createSessionHarness(async () => ({ accepted: true }));
    const replacement = createSessionHarness(async () => ({ accepted: true }));
    let live: Session | undefined = oldSession.session;
    const lockEntered = deferred<void>();
    const releaseRefresh = deferred<void>();
    const releaseLock = vi.fn();
    mocks.getMaker.mockReturnValue({
      createSession: vi.fn(async () => oldSession.session),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      getSession: vi.fn(() => live),
      on: vi.fn((listener: (event: MakerEvent) => void) => {
        makerEventListeners.push(listener);
        return () => {
          makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
        };
      }),
    });
    const acquirePendingAgentSwitch = vi.fn(async () => releaseLock);
    acquirePendingAgentSwitch.mockImplementationOnce(async () => {
      live = undefined;
      emitMakerEvent({
        type: 'session:closed', sessionId: 'feishu-session',
        session: oldSession.session, reason: 'runtime-refresh',
      });
      lockEntered.resolve(undefined);
      await releaseRefresh.promise;
      return releaseLock;
    });
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      acquirePendingAgentSwitch,
    });
    const complete = vi.fn();
    try {
      const first = localRunner.runAgentTurn({
        botContextId: 'cli_test_bot', userId: 'ou_user',
        userMessageId: 'stop-before-send', text: 'cancel me', attachments: [],
        onTurnComplete: complete,
      });
      await lockEntered.promise;
      expect(await localRunner.stopActiveTurn({
        botContextId: 'cli_test_bot', userId: 'ou_user',
      })).toEqual({ stopped: true, droppedQueued: 0 });
      live = replacement.session;
      releaseRefresh.resolve(undefined);
      await first;
      expect(oldSession.send).not.toHaveBeenCalled();
      expect(replacement.send).not.toHaveBeenCalled();
      expect(mocks.persistUserMessage).not.toHaveBeenCalled();
      expect(complete).toHaveBeenCalledOnce();
      expect(releaseLock).toHaveBeenCalledOnce();
      if (outputKind !== 'rich-card') {
        expect(beginReply).toHaveBeenCalledOnce();
        expect(commitFinal).toHaveBeenCalledExactlyOnceWith({
          userId: 'ou_user', text: fakeAdapter.ui.agent.stopDone(0),
          terminal: 'aborted', threadTs: undefined,
        });
      } else {
        expect(commitFinal).not.toHaveBeenCalled();
      }
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot', userId: 'ou_user',
        userMessageId: 'after-stop', text: 'fresh input', attachments: [],
      });
      expect(replacement.send).toHaveBeenCalledOnce();
      expect(replacement.send).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'fresh input' }), expect.anything(),
      );
      if (outputKind !== 'rich-card') {
        expect(beginReply).toHaveBeenCalledTimes(2);
        expect(commitFinal.mock.invocationCallOrder[0]).toBeLessThan(beginReply.mock.invocationCallOrder[1]!);
        replacement.emit({ type: 'text', data: { text: 'fresh response', isFinal: true } });
        replacement.emit({ type: 'done', data: {} });
        await waitForAssertion(() => expect(commitFinal).toHaveBeenCalledTimes(2));
        expect(commitFinal).toHaveBeenLastCalledWith(expect.objectContaining({
          text: 'fresh response', terminal: 'done',
        }));
      }
    } finally {
      fakeAdapter.output = previousOutput;
      releaseRefresh.resolve(undefined);
      await localRunner.disposeAllSessions();
    }
  });

  it('does not suppress a concurrent close of the replacement session', async () => {
    const oldSession = createSessionHarness(async () => ({ accepted: true }));
    const switchedSession = createSessionHarness(async () => ({ accepted: true }));
    let live: Session | undefined = oldSession.session;
    const maker = {
      createSession: vi.fn(async () => oldSession.session),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      getSession: vi.fn(() => live),
      on: vi.fn((listener: (event: MakerEvent) => void) => {
        makerEventListeners.push(listener);
        return () => {
          makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
        };
      }),
    };
    mocks.getMaker.mockReturnValue(maker);
    const acquirePendingAgentSwitch = vi.fn(async () => {
      live = switchedSession.session;
      emitMakerEvent({
        type: 'session:closed',
        sessionId: 'feishu-session',
        session: oldSession.session,
        reason: 'agent-switch',
      });
      live = undefined;
      emitMakerEvent({
        type: 'session:closed',
        sessionId: 'feishu-session',
        session: switchedSession.session,
        reason: 'requested',
      });
      return vi.fn();
    });
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      acquirePendingAgentSwitch,
    });

    try {
      await localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: 'msg-replacement-close-race',
        text: 'do not send after replacement closes',
        attachments: [],
      });

      expect(oldSession.send).not.toHaveBeenCalled();
      expect(switchedSession.send).not.toHaveBeenCalled();
      expect(localRunner.getMakerSessionById('feishu-session')).toBeNull();
    } finally {
      localRunner.disposeAllSessions();
    }
  });

  it('treats accepted:false as pre-dispatch failure with exactly-once cleanup and user notification', async () => {
    const h = setupSession(async () => ({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    }));
    const { onTurnComplete } = await runDefaultTurn();
    await flushMicrotasks();

    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-user', 'reaction-1');
    expect(mocks.feishuIm.sendText).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
      'ou_user',
      expect.stringContaining('启动 Agent 失败'),
      { threadTs: undefined },
    );
    expectSafeSendOutcomeLog({
      source: 'feishu-runner',
      reason: 'cancelled-before-dispatch',
    });
    expect(mocks.persistDispatchError).not.toHaveBeenCalled();

    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();

    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.sendText).toHaveBeenCalledTimes(1);
  });

  it('tells the chat where the task went when it moved to another computer', async () => {
    setupSession(async () => ({ accepted: false, reason: 'cancelled-before-dispatch' }));
    taskMove.notice.mockReturnValueOnce('这个任务已搬到「Office Mac」继续');
    await runDefaultTurn();
    await flushMicrotasks();

    expect(mocks.feishuIm.sendText).toHaveBeenCalledExactlyOnceWith(
      'ou_user',
      '这个任务已搬到「Office Mac」继续',
      { threadTs: undefined },
    );
  });

  it('早期拒绝兜底发送认领暂存 opener, 避免排空后再发一份', async () => {
    setupSession(async () => ({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    }));
    mocks.feishuIm.takeNotedFallbackOpenerId.mockReturnValue('om_deferred');
    await runDefaultTurn(vi.fn(), {
      onEarlyReject: async () => false,
    });
    await flushMicrotasks();

    expect(mocks.feishuIm.takeNotedFallbackOpenerId).toHaveBeenCalledWith(
      'ou_user',
      'markdown',
    );
    expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
      'ou_user',
      expect.stringContaining('启动 Agent 失败'),
      expect.objectContaining({ fallbackOpenerId: 'om_deferred' }),
    );
  });

  it('group history lease: live during the turn, released at terminal', async () => {
    resetGroupHistoryAccessForTests();
    const h = setupSession(async () => ({ accepted: true }));
    const scope: GroupHistoryAccessScope = {
      access: 'lane',
      provider: 'telegram-personal:bot-1',
      lane: { provider: 'telegram-personal:bot-1', chatId: '-100', threadId: '' },
    };
    const { turnPromise } = await startDefaultTurn(vi.fn(), { groupHistoryAccess: scope });

    await waitForAssertion(() => {
      expect(
        readGroupHistoryAccess({ sessionId: 'feishu-session', sessionInstanceId: 'instance-1' }),
      ).toEqual(scope);
    });
    expect(
      readGroupHistoryAccess({ sessionId: 'feishu-session', sessionInstanceId: 'instance-2' }),
    ).toBeNull();

    h.emit({ type: 'done', data: {} });
    await turnPromise;
    await flushMicrotasks();

    expect(
      readGroupHistoryAccess({ sessionId: 'feishu-session', sessionInstanceId: 'instance-1' }),
    ).toBeNull();
  });

  it('group history lease: pre-dispatch failure leaves no residual access', async () => {
    resetGroupHistoryAccessForTests();
    setupSession(async () => ({ accepted: false, reason: 'cancelled-before-dispatch' }));
    const scope: GroupHistoryAccessScope = {
      access: 'lane',
      provider: 'telegram-personal:bot-1',
      lane: { provider: 'telegram-personal:bot-1', chatId: '-100', threadId: '' },
    };
    await runDefaultTurn(vi.fn(), { groupHistoryAccess: scope });
    await flushMicrotasks();

    expect(
      readGroupHistoryAccess({ sessionId: 'feishu-session', sessionInstanceId: 'instance-1' }),
    ).toBeNull();
  });

  it('keeps thrown send cleanup exactly once while aligning structured log fields', async () => {
    const err = new Error('PROMPT_SECRET full user message TOKEN_VALUE file body');
    const h = setupSession(async () => {
      throw err;
    });
    const { onTurnComplete } = await runDefaultTurn();
    await flushMicrotasks();

    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.sendText).toHaveBeenCalledTimes(1);
    expectSafeSendOutcomeLog({
      source: 'session.send',
      reason: 'unknown_startup_failure',
    });
    const notificationText = String(mocks.feishuIm.sendText.mock.calls[0][1]);
    expect(notificationText).toContain('未知错误');
    expect(notificationText).toContain('重新发送');
    expect(mocks.persistDispatchError).toHaveBeenCalledExactlyOnceWith('feishu-session', {
      source: 'session.send', reason: 'unknown_startup_failure', message: notificationText,
    });
    expect(notificationText).not.toContain('PROMPT_SECRET');
    expect(notificationText).not.toContain('full user message');
    expect(notificationText).not.toContain('TOKEN_VALUE');
    expect(notificationText).not.toContain('file body');

    h.emit({ type: 'error', data: { message: 'late terminal' } });
    await flushMicrotasks();

    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.sendText).toHaveBeenCalledTimes(1);
  });

  it('releases the policy route and host lease when beforeProviderStart fails', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    const policy = {
      origin: { kind: 'im', channel: 'feishu', taskId: 'task-pre-dispatch-failure' },
      confirmationSurface: 'channel',
      forceConfirmToolCall: () => true,
    } as const;
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);

    const failed = await localRunner.dispatchAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      userMessageId: 'msg-pre-dispatch-failure',
      text: 'first policy turn',
      attachments: [],
      queueMode: 'external',
      turnPermissionPolicy: policy,
      beforeProviderStart: async () => {
        throw new Error('provider setup failed');
      },
    });

    expect(failed).toMatchObject({ kind: 'rejected', reason: 'unknown_startup_failure' });
    expect(h.acquireTurnLease).toHaveBeenCalledOnce();
    expect(h.releaseTurnLease).toHaveBeenCalledOnce();

    const recovered = await localRunner.dispatchAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      userMessageId: 'msg-pre-dispatch-recovery',
      text: 'second policy turn',
      attachments: [],
      queueMode: 'external',
      turnPermissionPolicy: policy,
      beforeProviderStart: async () => undefined,
    });

    expect(recovered.kind).toBe('accepted');
    expect(h.acquireTurnLease).toHaveBeenCalledTimes(2);
    h.emit({ type: 'done', data: {} });
    if (recovered.kind === 'accepted') await recovered.terminal;
    expect(h.releaseTurnLease).toHaveBeenCalledTimes(2);
  });

  it('waits for ack removal before callback and failure notification on pre-dispatch failure', async () => {
    const order: string[] = [];
    let resolveReaction: ((reactionId: string) => void) | undefined;
    let resolveRemove: (() => void) | undefined;
    mocks.feishuIm.reactToMessage.mockReturnValue(
      new Promise<string>((resolve) => {
        resolveReaction = resolve;
      }),
    );
    mocks.feishuIm.removeMessageReaction.mockImplementation(async () => {
      order.push('remove-start');
      await new Promise<void>((resolve) => {
        resolveRemove = resolve;
      });
      order.push('remove-done');
    });
    mocks.feishuIm.sendText.mockImplementation(async () => {
      order.push('notify');
    });
    const h = setupSession(async () => ({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    }));
    const onTurnComplete = vi.fn(() => {
      order.push('callback');
    });
    const { turnPromise } = await startDefaultTurn(onTurnComplete);
    await flushMicrotasks();

    expect(mocks.feishuIm.removeMessageReaction).not.toHaveBeenCalled();
    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();

    resolveReaction?.('reaction-late');
    await waitForAssertion(() => {
      expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(1);
    });

    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-user', 'reaction-late');
    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
    expect(order).toEqual(['remove-start']);

    resolveRemove?.();
    await turnPromise;
    await flushMicrotasks();
    expect(order).toEqual(['remove-start', 'remove-done', 'callback', 'notify']);

    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();

    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(1);
  });

  it('continues failure cleanup when ack cleanup hangs past the bounded wait', async () => {
    vi.useFakeTimers();
    try {
      mocks.feishuIm.reactToMessage.mockReturnValue(new Promise<string>(() => undefined));
      setupSession(async () => ({
        accepted: false,
        reason: 'cancelled-before-dispatch',
      }));
      const onTurnComplete = vi.fn();
      const { turnPromise } = await startDefaultTurn(onTurnComplete);
      await flushMicrotasks();

      expect(onTurnComplete).not.toHaveBeenCalled();
      expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1500);
      await turnPromise;

      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(mocks.feishuIm.sendText).toHaveBeenCalledTimes(1);
      expect(mocks.feishuIm.removeMessageReaction).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('终态 reaction 替换与撤眼睛(terminalReactionEmoji 分支)', () => {
    const terminalAdapter: ImChannelAdapter = {
      ...fakeAdapter,
      terminalReactionEmoji: (kind) => (kind === 'done' ? '👍' : kind === 'error' ? '👎' : null),
    };

    async function runTerminalTurn(): Promise<{
      localRunner: ImTurnRunner;
      onTurnComplete: ReturnType<typeof vi.fn>;
      h: SessionHarness;
    }> {
      const localRunner = createTurnRunner(terminalAdapter, fakeRepo, fakeCards);
      const h = setupSession(async () => ({ accepted: true }));
      const onTurnComplete = vi.fn();
      const turnPromise = localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: 'msg-user',
        text: 'hi',
        attachments: [],
        onTurnComplete,
      });
      await turnPromise;
      h.emit({ type: 'text', data: { text: 'final answer', isFinal: true } });
      h.emit({ type: 'done', data: {} });
      return { localRunner, onTurnComplete, h };
    }

    it('替换成功(渠道放行)时顶掉 ack, 不再撤销', async () => {
      mocks.feishuIm.reactToMessage.mockImplementation(async (_id: string, emoji: string) =>
        emoji === 'SMUG' ? 'ack-eyes' : 'done-token',
      );
      const { localRunner, onTurnComplete } = await runTerminalTurn();
      try {
        await waitForAssertion(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
        expect(mocks.feishuIm.reactToMessage).toHaveBeenCalledWith('msg-user', '👍');
        expect(mocks.feishuIm.removeMessageReaction).not.toHaveBeenCalled();
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('替换失败(渠道拒放, 返回 null)时回落撤销 ack, 不让 👀 卡住', async () => {
      mocks.feishuIm.reactToMessage.mockImplementation(async (_id: string, emoji: string) =>
        emoji === 'SMUG' ? 'ack-eyes' : null,
      );
      const { localRunner, onTurnComplete } = await runTerminalTurn();
      try {
        await waitForAssertion(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
        expect(mocks.feishuIm.reactToMessage).toHaveBeenCalledWith('msg-user', '👍');
        await waitForAssertion(() =>
          expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-user', 'ack-eyes'),
        );
      } finally {
        await localRunner.disposeAllSessions();
      }
    });
  });

  it('redacts user identity from send failure log session fields', async () => {
    const sensitiveSessionId = 'feishu_cli_test_bot_ou_sensitive_openid';
    setupSessionWithId(sensitiveSessionId, async () => ({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    }));

    await runDefaultTurn();

    const loggedPayload = JSON.stringify(mocks.logger.error.mock.calls);
    expect(loggedPayload).toContain('session:');
    expect(loggedPayload).not.toContain(sensitiveSessionId);
    expect(loggedPayload).not.toContain('ou_sensitive_openid');
  });

  it('queues a SESSION_RUNNING race silently and retries via the backoff timer (no error reply, no raw text leak)', async () => {
    vi.useFakeTimers();
    try {
      const err = new Error('SESSION_RUNNING: PROMPT_SECRET TOKEN_VALUE file body') as Error & {
        code?: string;
      };
      err.code = 'SESSION_RUNNING';
      const h = setupSession(async () => ({ accepted: true }));
      h.send.mockRejectedValueOnce(err);

      await runDefaultTurn();
      await flushMicrotasks();

      expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
      expect(mocks.feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
      const noticeText = String(mocks.feishuIm.sendMarkdownText.mock.calls[0][1]);
      expect(noticeText).toContain('排队');
      expect(noticeText).not.toContain('PROMPT_SECRET');
      expect(noticeText).not.toContain('TOKEN_VALUE');
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(mocks.persistUserMessage).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(600);
      expect(h.send).toHaveBeenCalledTimes(2);
      expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);

      h.emit({ type: 'done', data: {} });
      await vi.runOnlyPendingTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['[SUBSCRIPTION_ACCOUNT_LIMITED] PROMPT_SECRET', 'SUBSCRIPTION_ACCOUNT_LIMITED'],
    ['PROMPT_SECRET /private/model', 'unknown_startup_failure'],
    ['The agent needs you to sign in before it can start a session', 'sign_in_required'],
    ['The task subscription account requires login or quota reset', 'subscription_account_error'],
  ])('records one safe cold startup failure and accepts the next send (%s)', async (message, reason) => {
    mocks.getMaker.mockReturnValue(createMakerCreateSessionFailureHarness(new Error(message)));
    await runDefaultTurn();
    const notice = String(mocks.feishuIm.sendText.mock.calls[0]?.[1]);
    expect(mocks.persistDispatchError).toHaveBeenCalledExactlyOnceWith('feishu-session',
      { source: 'session.wire', reason, message: notice });
    if (reason === 'sign_in_required') expect(notice).toContain('登录');
    expect(mocks.feishuIm.sendText).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([mocks.persistDispatchError.mock.calls, mocks.feishuIm.sendText.mock.calls,
      mocks.logger.error.mock.calls])).not.toContain('PROMPT_SECRET');
    const next = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();
    expect(next.send).toHaveBeenCalledTimes(1);
    expect(mocks.persistDispatchError).toHaveBeenCalledTimes(1);
  });

  it.each(['session.wire', 'session.send', 'queued', 'other-task', 'scheduled-followup'] as const)(
    'shows plugin-managed sign-in or action guidance for %s',
    async (source) => {
      const parsed = validateGhostManifest({
        schemaVersion: 3, minCindyVersion: '0.1.61', id: 'example-plugin', name: 'Example Plugin',
        version: '1.0.0', entry: 'main.js',
        node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
        harnesses: [{ id: 'worker', name: 'Example Worker', protocol: 'acp', entry: 'engine.js' }],
      });
      if (!parsed.ok) throw new Error(parsed.reason);
      const providerId = 'acp-plugin:example-plugin:worker';
      const expected = 'Example Worker 需要登录。请在插件设置中完成登录后重试。';
      configurePluginHarnessRegistry({
        listGhosts: () => [{
          manifest: parsed.manifest, dir: '/plugins/example-plugin', enabled: true,
          approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
          approvedHarnesses: ['worker'],
        }],
        isAvailable: () => true,
        readAvailability: () => ({}),
        uiLocale: () => 'zh-CN',
        spawn: async () => { throw new Error('unexpected spawn'); },
      });
      reconcilePluginHarnesses();
      try {
        const acpRow: ImSessionRow = {
          id: 'feishu-session', agentKind: 'acp', workingDir: '/repo', model: 'default',
          effort: '', permissionMode: 'ask', fastMode: false, sdkSessionId: null, providerId,
        };
        mocks.findActiveSession.mockImplementation(async () => acpRow);
        mocks.peekSessionById.mockImplementation(async () => acpRow);

        if (source === 'session.wire') {
          mocks.getMaker.mockReturnValue(createMakerCreateSessionFailureHarness(
            new Error('The agent needs you to sign in before it can start a session'),
          ));
          await runDefaultTurn();
          expect(String(mocks.feishuIm.sendText.mock.calls.at(-1)?.[1])).toContain(expected);
          expect(mocks.persistDispatchError).toHaveBeenCalledExactlyOnceWith('feishu-session', {
            source: 'session.wire', reason: 'sign_in_required',
            message: String(mocks.feishuIm.sendText.mock.calls.at(-1)?.[1]),
          });
          return;
        }

        if (source === 'session.send') {
          const wired = createSessionHarness(async () => {
            throw new Error('LAZY_CREATE_FAILED: The agent needs you to sign in before it can start a session');
          });
          (wired.session as unknown as { agentKind: string }).agentKind = 'acp';
          mocks.getMaker.mockReturnValue(createMakerHarness(wired.session));
          await runDefaultTurn();
          expect(String(mocks.feishuIm.sendText.mock.calls.at(-1)?.[1])).toContain(expected);
          expect(mocks.persistDispatchError).toHaveBeenCalledExactlyOnceWith('feishu-session', {
            source: 'session.send', reason: 'sign_in_required',
            message: String(mocks.feishuIm.sendText.mock.calls.at(-1)?.[1]),
          });
          return;
        }

        const attached = createSessionHarness(async () => ({ accepted: true }));
        (attached.session as unknown as { agentKind: string }).agentKind = 'acp';
        mocks.getMaker.mockReturnValue(createMakerHarness(attached.session));
        const attachedRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
        try {
          if (source !== 'queued') {
            const handle = { messageId: 'attached', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
            mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
            attachedRunner.attachSessionOutput(attached.session, 'ou_user', { attached: false, companionChannel: true }, source);
            const auth = source === 'other-task';
            attached.emit({
              type: 'error',
              data: {
                isTerminal: true,
                reason: auth ? 'acp-auth-required' : 'acp-action-required',
                message: auth ? 'The agent needs you to sign in again.' : 'Open settings',
              },
            });
            await waitForAssertion(() => expect(handle.finalize).toHaveBeenCalledTimes(1));
            expect(handle.finalize.mock.calls[0][0]).toContain(auth ? expected : 'Example Worker：Open settings');
            return;
          }
          attachedRunner.attachSessionOutput(attached.session, 'ou_user');
          const turn = attachedRunner.runAgentTurn({
            botContextId: 'cli_test_bot', userId: 'ou_user', userMessageId: 'msg-attached',
            text: 'hello', attachments: [],
          });
          await vi.waitFor(() => expect(attached.send).toHaveBeenCalledTimes(1));
          attached.emit({
            type: 'error',
            data: { isTerminal: true, reason: 'acp-auth-required', message: 'The agent needs you to sign in again.' },
          });
          await turn;
          await vi.waitFor(() => expect(mocks.feishuIm.sendText).toHaveBeenCalledTimes(1));
          expect(String(mocks.feishuIm.sendText.mock.calls.at(-1)?.[1])).toContain(expected);
        } finally {
          attachedRunner.disposeAllSessions();
        }
      } finally {
        configurePluginHarnessRegistry({
          listGhosts: () => [], isAvailable: () => false, readAvailability: () => ({}),
          uiLocale: () => 'en', spawn: async () => { throw new Error('Plugin task engines are not ready'); },
        });
      }
    },
  );

  it('keeps an unconfirmed provider dispatch out of terminal startup records', async () => {
    setupSession(async () => {
      throw Object.assign(new Error('PROMPT_SECRET'), { code: 'TURN_DISPATCH_UNCONFIRMED' });
    });
    await runDefaultTurn();
    expect(mocks.persistDispatchError).not.toHaveBeenCalled();
    expect(String(mocks.feishuIm.sendText.mock.calls[0]?.[1])).not.toContain('重新发送');
  });

  it('reports credential busy during session wiring without leaking as internal error', async () => {
    const busy = new CredentialModeSwitchBusyError(['busy-session']);
    mocks.getMaker.mockReturnValue(createMakerCreateSessionFailureHarness(busy));
    const onTurnComplete = vi.fn();
    const onRouteResolved = vi.fn();

    await runDefaultTurn(onTurnComplete, { onRouteResolved });
    await flushMicrotasks();

    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(onRouteResolved).not.toHaveBeenCalled();
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-user', 'reaction-1');
    expect(mocks.feishuIm.sendText).toHaveBeenCalledWith('ou_user', ui.agent.credentialBusy, {
      threadTs: undefined,
    });
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();
    expect(mocks.logger.error).not.toHaveBeenCalledWith(
      expect.stringContaining('session send failed before dispatch'),
      expect.anything(),
    );
  });

  describe('queued message reactions', () => {
    beforeEach(() => {
      runner = createTurnRunner(
        {
          ...fakeAdapter,
          processingEmoji: '👩🏻‍💻',
          queuedEmoji: '👀',
          terminalReactionEmoji: (kind) => (kind === 'error' ? '👎' : null),
        },
        fakeRepo,
        fakeCards,
      );
      mocks.feishuIm.reactToMessage.mockImplementation(async (_id: string, emoji: string) => emoji);
    });

    it('replaces waiting with processing then clears it without posting a queue notice or success reaction', async () => {
      const h = setupSession(async () => ({ accepted: true }));
      h.isTurnRunning.mockReturnValue(true);
      await runDefaultTurn();
      await waitForAssertion(() => {
        expect(mocks.feishuIm.reactToMessage).toHaveBeenLastCalledWith('msg-user', '👀');
      });
      expect(h.send).not.toHaveBeenCalled();
      expect(mocks.feishuIm.sendMarkdownText).not.toHaveBeenCalled();

      h.isTurnRunning.mockReturnValue(false);
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => {
        expect(h.send).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.reactToMessage).toHaveBeenLastCalledWith('msg-user', '👩🏻‍💻');
      });
      expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-user', '👀');

      mocks.feishuIm.removeMessageReaction.mockClear();
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => {
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-user', '👩🏻‍💻');
      });
      expect(mocks.feishuIm.reactToMessage).not.toHaveBeenCalledWith('msg-user', '👍');
    });

    it.each(['done', 'stop'] as const)('retains a failed queue-reaction removal for %s cleanup', async terminal => {
      const h = setupSession(async () => ({ accepted: true }));
      h.isTurnRunning.mockReturnValue(true);
      await runDefaultTurn();
      await waitForAssertion(() => expect(mocks.feishuIm.reactToMessage).toHaveBeenLastCalledWith('msg-user', '👀'));
      mocks.feishuIm.reactToMessage.mockClear();
      mocks.feishuIm.removeMessageReaction.mockClear();
      mocks.feishuIm.removeMessageReaction.mockRejectedValueOnce(new Error('delete failed'));
      h.isTurnRunning.mockReturnValue(false);
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => {
        expect(h.send).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-user', '👀');
      });
      expect(mocks.feishuIm.reactToMessage).not.toHaveBeenCalled();
      if (terminal === 'stop') {
        await getRunner().stopActiveTurn({ botContextId: 'cli_test_bot', userId: 'ou_user' });
        expect(h.abort).toHaveBeenCalledTimes(1);
      }
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(2));
      expect(mocks.feishuIm.removeMessageReaction).toHaveBeenLastCalledWith('msg-user', '👀');
    });

    it.each(['stop', 'dispose'] as const)(
      'cleans a late waiting reaction on %s',
      async (operation) => {
        const waiting = deferred<string>();
        mocks.feishuIm.reactToMessage.mockImplementation(async (_id: string, emoji: string) =>
          emoji === '👀' ? waiting.promise : emoji,
        );
        const h = setupSession(async () => ({ accepted: true }));
        h.isTurnRunning.mockReturnValue(true);
        await runDefaultTurn();
        await waitForAssertion(() => {
          expect(mocks.feishuIm.reactToMessage).toHaveBeenCalledWith('msg-user', '👀');
        });
        const cleanup =
          operation === 'stop'
            ? getRunner().stopActiveTurn({ botContextId: 'cli_test_bot', userId: 'ou_user' })
            : getRunner().disposeAllSessions();
        await flushMicrotasks();
        waiting.resolve('late-waiting');
        await cleanup;
        await waitForAssertion(() => {
          expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith(
            'msg-user',
            'late-waiting',
          );
        });
        expect(h.send).not.toHaveBeenCalled();
        expect(mocks.feishuIm.reactToMessage).not.toHaveBeenCalledWith('msg-user', '👍');
      },
    );

    it('does not restore waiting when the initial ack arrives after dispatch and completion', async () => {
      const ack = deferred<string>();
      mocks.feishuIm.reactToMessage.mockReturnValueOnce(ack.promise);
      const h = setupSession(async () => ({ accepted: true }));
      h.isTurnRunning.mockReturnValue(true);
      const completed = vi.fn();
      await runDefaultTurn(completed);
      h.isTurnRunning.mockReturnValue(false);
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => expect(h.send).toHaveBeenCalledTimes(1));
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => expect(completed).toHaveBeenCalledTimes(1));
      ack.resolve('👩🏻‍💻');
      await waitForAssertion(() => {
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-user', '👩🏻‍💻');
      });
      expect(mocks.feishuIm.reactToMessage).not.toHaveBeenCalledWith('msg-user', '👍');
      expect(mocks.feishuIm.reactToMessage).not.toHaveBeenCalledWith('msg-user', '👀');
    });

    it('silently queues transports without retractable feedback and still dispatches later', async () => {
      runner = createTurnRunner({ ...fakeAdapter, processingEmoji: '', silentQueue: true }, fakeRepo, fakeCards);
      const h = setupSession(async () => ({ accepted: true }));
      h.isTurnRunning.mockReturnValue(true);
      await runDefaultTurn();
      expect(h.send).not.toHaveBeenCalled();
      expect(mocks.feishuIm.sendMarkdownText).not.toHaveBeenCalled();
      h.isTurnRunning.mockReturnValue(false);
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => expect(h.send).toHaveBeenCalledTimes(1));
      expect(mocks.feishuIm.sendMarkdownText).not.toHaveBeenCalled();
    });

    it('does not fall back to a permanent queue notice when the message id is unavailable', async () => {
      const h = setupSession(async () => ({ accepted: true }));
      h.isTurnRunning.mockReturnValue(true);
      await runDefaultTurn(vi.fn(), { userMessageId: '' });
      expect(h.send).not.toHaveBeenCalled();
      expect(mocks.feishuIm.sendMarkdownText).not.toHaveBeenCalled();
    });

    it('stays quiet when reactions are disabled or rejected', async () => {
      mocks.feishuIm.reactToMessage.mockResolvedValue(null);
      const h = setupSession(async () => ({ accepted: true }));
      h.isTurnRunning.mockReturnValue(true);
      await runDefaultTurn();
      await waitForAssertion(() => {
        expect(mocks.feishuIm.reactToMessage).toHaveBeenCalledWith('msg-user', '👀');
      });
      expect(mocks.feishuIm.sendMarkdownText).not.toHaveBeenCalled();
      h.isTurnRunning.mockReturnValue(false);
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => expect(h.send).toHaveBeenCalledTimes(1));
      h.emit({ type: 'done', data: {} });
    });

    it('returns to waiting after a dispatch race and removes it on a later dispatch failure', async () => {
      const busy = Object.assign(new Error('busy'), { code: 'SESSION_RUNNING' });
      const h = setupSession(async () => ({ accepted: true }));
      h.isTurnRunning.mockReturnValue(true);
      h.send.mockRejectedValueOnce(busy).mockRejectedValueOnce(new Error('startup failed'));
      const completed = vi.fn();
      await runDefaultTurn(completed);
      await waitForAssertion(() => {
        expect(mocks.feishuIm.reactToMessage).toHaveBeenLastCalledWith('msg-user', '👀');
      });
      mocks.feishuIm.reactToMessage.mockClear();
      h.isTurnRunning.mockReturnValue(false);
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => {
        expect(h.send).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.reactToMessage).toHaveBeenLastCalledWith('msg-user', '👀');
      });
      expect(completed).not.toHaveBeenCalled();
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => expect(completed).toHaveBeenCalledTimes(1));
      expect(h.send).toHaveBeenCalledTimes(2);
      expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-user', '👀');
      expect(mocks.feishuIm.reactToMessage).not.toHaveBeenCalledWith('msg-user', '👍');
      expect(mocks.feishuIm.sendMarkdownText).not.toHaveBeenCalled();
    });
  });

  it('queues a second message while the first turn is running and dispatches it after done', async () => {
    mocks.feishuIm.reactToMessage.mockImplementation(
      async (messageId: string) => `reaction-${messageId}`,
    );
    const h = setupSession(async () => ({ accepted: true }));
    const firstComplete = vi.fn();
    const firstRouteResolved = vi.fn();
    await runDefaultTurn(firstComplete, {
      userMessageId: 'msg-first',
      text: 'first user message',
      onRouteResolved: firstRouteResolved,
    });

    expect(firstComplete).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(firstRouteResolved).toHaveBeenCalledTimes(1);

    const secondComplete = vi.fn();
    const secondRouteResolved = vi.fn();
    await runDefaultTurn(secondComplete, {
      userMessageId: 'msg-second',
      text: 'second user message',
      onRouteResolved: secondRouteResolved,
    });
    await flushMicrotasks();

    expect(h.send).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    expect(secondComplete).not.toHaveBeenCalled();
    expect(secondRouteResolved).not.toHaveBeenCalled();
    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);

    h.emit({
      type: 'error',
      data: { message: 'Reconnecting... 1/5', isTerminal: false, willRetry: true },
    });
    await flushMicrotasks();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(firstComplete).not.toHaveBeenCalled();
    expect(secondComplete).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();

    h.emit({ type: 'text', data: { text: 'first final', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => {
      expect(h.send).toHaveBeenCalledTimes(2);
    });

    expect(firstComplete).toHaveBeenCalledTimes(1);
    expect(secondRouteResolved).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith(
      'msg-first',
      'reaction-msg-first',
    );
    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(2);
    expect(mocks.persistAssistantMessage).not.toHaveBeenCalled();
    expect(mocks.wireSessionToIpcExternal).toHaveBeenCalledTimes(1);

    h.emit({ type: 'text', data: { text: 'second final', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();

    expect(secondComplete).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith(
      'msg-second',
      'reaction-msg-second',
    );
  });

  it('queues while a desktop-originated turn is running (attached takeover) and dispatches on its stray done', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    h.isTurnRunning.mockReturnValue(true);

    await runDefaultTurn();
    await flushMicrotasks();

    expect(h.send).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendMarkdownText).toHaveBeenCalledTimes(1);
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();

    h.emit({
      type: 'error',
      data: { message: 'Reconnecting... 1/5', isTerminal: false, willRetry: true },
    });
    await flushMicrotasks();
    expect(h.send).not.toHaveBeenCalled();
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();

    h.isTurnRunning.mockReturnValue(false);
    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => {
      expect(h.send).toHaveBeenCalledTimes(1);
    });
    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);

    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(1);
  });

  it('drains the queue via the backoff timer when the desktop turn ends without a stray done', async () => {
    vi.useFakeTimers();
    try {
      const h = setupSession(async () => ({ accepted: true }));
      h.isTurnRunning.mockReturnValue(true);

      await runDefaultTurn();
      await flushMicrotasks();
      expect(h.send).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(600);
      expect(h.send).not.toHaveBeenCalled();

      h.isTurnRunning.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(600);
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);

      h.emit({ type: 'done', data: {} });
      await vi.runOnlyPendingTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps cleanup completed when the failure notification itself fails', async () => {
    mocks.feishuIm.sendText.mockRejectedValue(new Error('notify failed'));
    setupSession(async () => ({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    }));
    const { onTurnComplete } = await runDefaultTurn();
    await flushMicrotasks();

    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.sendText).toHaveBeenCalledTimes(1);
  });

  it('keeps the normal turn flow when send is accepted', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    const { onTurnComplete } = await runDefaultTurn();
    await flushMicrotasks();

    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
    expect(mocks.feishuIm.removeMessageReaction).not.toHaveBeenCalled();

    h.emit({ type: 'text', data: { text: 'final answer', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();

    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledTimes(1);
    expect(mocks.wireSessionToIpcExternal).toHaveBeenCalledTimes(1);
    expect(mocks.persistAssistantMessage).not.toHaveBeenCalled();
    const wireOrder = mocks.wireSessionToIpcExternal.mock.invocationCallOrder[0];
    const listenerMock = h.session.setInteractionListener as unknown as ReturnType<typeof vi.fn>;
    expect(wireOrder).toBeLessThan(listenerMock.mock.invocationCallOrder[0]);
    expect(mocks.noteSilentStopUserSend).toHaveBeenCalledWith('feishu-session');
  });

  it('exposes accepted and terminal outcomes for an external durable queue', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    const beforeProviderStart = vi.fn(async () => undefined);

    const dispatch = await getRunner().dispatchAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      userMessageId: 'msg-external',
      text: 'durable task',
      attachments: [],
      queueMode: 'external',
      beforeProviderStart,
    });

    expect(dispatch.kind).toBe('accepted');
    if (dispatch.kind !== 'accepted') throw new Error('expected accepted dispatch');
    expect(dispatch.sessionId).toBe('feishu-session');
    expect(dispatch.acceptedAt).toBeGreaterThan(0);
    expect(beforeProviderStart).toHaveBeenCalledTimes(1);

    h.emit({ type: 'text', data: { text: 'durable answer', isFinal: true } });
    h.emit({ type: 'done', data: {} });

    await expect(dispatch.terminal).resolves.toMatchObject({
      kind: 'done',
      text: 'durable answer',
    });
  });

  it.each(['resume', 'stop', 'failure', 'pause again', 'wechat'] as const)(
    'keeps ownership of an externally acknowledged input paused before dispatch: %s', async outcome => {
      vi.useFakeTimers();
      const runtime = readImRuntimePorts();
      const originalPause = runtime.isExecutionPaused;
      const h = setupSession(async () => ({ accepted: true }));
      let paused = false;
      let acknowledged = false;
      const provider = vi.fn();
      const receipt = vi.fn();
      const dispatchedClaim = vi.fn();
      const rejectedClaim = vi.fn();
      const persistClaim = vi.fn(() => dispatchedClaim);
      const complete = vi.fn();
      const claimed = outcome === 'failure' || outcome === 'pause again' || outcome === 'resume';
      if (claimed) {
        runtime.claimQueuedInput = () => () => true;
        runtime.persistQueuedClaim = persistClaim;
        runtime.rejectClaimedInput = rejectedClaim;
        runtime.prepareDirectTurn = async (_id, check, markerWritten) => {
          check?.();
          markerWritten?.(1234);
        };
      }
      const beforeProviderStart = vi.fn(async () => {
        if (outcome === 'wechat' && !acknowledged) {
          acknowledged = paused = true;
          receipt();
        }
      });
      runtime.isExecutionPaused = () => paused;
      runner = createTurnRunner({
        ...fakeAdapter, channel: outcome === 'wechat' ? 'wechat' : 'imessage',
        onUserMessagePersisted: async () => {
          if (outcome !== 'wechat') {
            acknowledged = paused = true;
            receipt();
          }
        },
      }, fakeRepo, fakeCards);
      mocks.persistUserMessage.mockResolvedValue({ clientId: 'durable-client' });
      h.send.mockImplementation(async (message, options) => {
        if (acknowledged && outcome === 'failure') throw new Error('disconnected');
        await options?.beforeProviderStart?.();
        if (acknowledged && outcome === 'pause again') paused = true;
        await options?.onAccepted?.();
        options?.onDispatching?.();
        provider(message);
        return { accepted: true };
      });
      try {
        const dispatch = await runner.dispatchAgentTurn({
          botContextId: 'cli_test_bot', userId: 'ou_user', userMessageId: 'external-guid',
          text: 'external input', attachments: [], queueMode: 'external', beforeProviderStart, onTurnComplete: complete,
        });
        expect(dispatch).toMatchObject({ kind: 'accepted', queued: true });
        if (dispatch.kind !== 'accepted') throw new Error('receipt must not be deferred');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(provider).not.toHaveBeenCalled();
        if (outcome === 'stop') {
          expect(await runner.stopActiveTurn({ botContextId: 'cli_test_bot', userId: 'ou_user' }))
            .toMatchObject({ droppedQueued: 1 });
        }
        paused = false;
        await vi.advanceTimersByTimeAsync(1_500);
        if (outcome === 'pause again') {
          expect(paused).toBe(true);
          expect(await runner.stopActiveTurn({ botContextId: 'cli_test_bot', userId: 'ou_user' }))
            .toMatchObject({ droppedQueued: 1 });
          paused = false;
          await vi.advanceTimersByTimeAsync(1_000);
        }
        const sent = outcome === 'resume' || outcome === 'wechat';
        expect(provider).toHaveBeenCalledTimes(sent ? 1 : 0);
        if (sent) h.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(dispatch.terminal).resolves.toMatchObject({
          kind: sent ? 'done' : outcome === 'failure' ? 'error' : 'aborted',
        });
        expect(receipt).toHaveBeenCalledOnce();
        expect(mocks.persistUserMessage).toHaveBeenCalledOnce();
        if (claimed) {
          expect(persistClaim).toHaveBeenCalledWith(h.session.id, 'durable-client');
          expect(dispatchedClaim).toHaveBeenCalledTimes(sent ? 1 : 0);
          expect(rejectedClaim).toHaveBeenCalledTimes(sent ? 0 : 1);
          expect(complete).toHaveBeenCalledOnce();
          await runner.disposeAllSessions();
          expect(rejectedClaim).toHaveBeenCalledTimes(sent ? 0 : 1);
        }
      } finally {
        runtime.isExecutionPaused = originalPause;
        delete runtime.claimQueuedInput;
        delete runtime.persistQueuedClaim;
        delete runtime.rejectClaimedInput;
        delete runtime.prepareDirectTurn;
        await runner.disposeAllSessions();
        vi.useRealTimers();
      }
    },
  );

  it('reports the attached Desktop route only after provider startup is accepted', async () => {
    const h = setupAttachedSession(async () => ({ accepted: true }));
    const onRouteResolved = vi.fn();
    const beforeProviderStart = vi.fn(async () => undefined);

    const dispatch = await getRunner().dispatchAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      userMessageId: 'msg-attached-route',
      text: 'route this turn',
      attachments: [],
      queueMode: 'external',
      onRouteResolved,
      beforeProviderStart,
    });

    expect(dispatch.kind).toBe('accepted');
    expect(onRouteResolved).toHaveBeenCalledWith('desktop-attached-session');
    expect(onRouteResolved.mock.invocationCallOrder[0]).toBeGreaterThan(
      beforeProviderStart.mock.invocationCallOrder[0]!,
    );

    h.emit({ type: 'done', data: {} });
    if (dispatch.kind === 'accepted') await dispatch.terminal;
  });

  it('returns busy without copying external work into the in-memory queue', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    const first = await getRunner().dispatchAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      userMessageId: 'msg-external-1',
      text: 'first durable task',
      attachments: [],
      queueMode: 'external',
      beforeProviderStart: async () => undefined,
    });
    expect(first.kind).toBe('accepted');

    const second = await getRunner().dispatchAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      userMessageId: 'msg-external-2',
      text: 'second durable task',
      attachments: [],
      queueMode: 'external',
      beforeProviderStart: async () => undefined,
    });

    expect(second).toEqual({ kind: 'busy', reason: 'session_running' });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.sendMarkdownText).not.toHaveBeenCalledWith(
      'ou_user',
      expect.stringContaining('排队'),
      expect.anything(),
    );

    h.emit({ type: 'done', data: {} });
    if (first.kind === 'accepted') await first.terminal;
  });

  it.each(['rich-card', 'chunked-text'] as const)('quota recovery respects %s output capabilities', async (kind) => {
    const previousOutput = fakeAdapter.output;
    const commitFinal = vi.fn(async (_payload: { text: string }) => undefined);
    if (kind === 'chunked-text') {
      fakeAdapter.output = {
        kind,
        im: mocks.feishuIm as unknown as ChannelIM,
        beginReply: vi.fn(async () => undefined),
        commitFinal,
      };
    }
    try {
      const h = setupSession(async () => ({ accepted: true }));
      await runDefaultTurn();
      h.emit({ type: 'error', data: { message: 'insufficient_quota', isTerminal: true } });
      await waitForAssertion(() => {
        const text = kind === 'chunked-text'
          ? commitFinal.mock.calls[0]?.[0].text
          : mocks.feishuIm.sendText.mock.calls[0]?.[1];
        expect(text).toContain('账号余额或配额不足');
        if (kind === 'chunked-text') {
          expect(text).toContain('在 Cindy 里打开这个任务');
          expect(text).not.toContain('/model');
          expect(text).not.toContain('新对话配置');
        } else {
          expect(text).toContain('/model');
          expect(text).not.toContain('新对话配置');
        }
      });
    } finally {
      fakeAdapter.output = previousOutput;
    }
  });

  describe('rich answers at the IM boundary', () => {
    const rich = '```cindy-ui\n' + JSON.stringify({
      version: 1, seq: 1, op: 'create', id: 'answer', kind: 'heading', props: { text: 'Readable answer' },
    }) + '\n```';

    it.each(['rich-card', 'chunked-text', 'start-failed', 'terminal-error'] as const)(
      'projects component output for %s while leaving the session event intact', async (kind) => {
        const previousOutput = fakeAdapter.output;
        const commitFinal = vi.fn<(payload: { text: string }) => Promise<void>>(async () => undefined);
        const replace = vi.fn();
        const finalize = vi.fn();
        mocks.feishuIm.startStreamingText.mockResolvedValue({
          messageId: 'rich', append: vi.fn(), replace, finalize, close: vi.fn(),
        });
        if (kind === 'start-failed') mocks.feishuIm.startStreamingText.mockRejectedValue(new Error('offline'));
        if (kind === 'chunked-text') fakeAdapter.output = {
          kind: 'chunked-text', im: mocks.feishuIm as unknown as ChannelIM, commitFinal,
        };
        try {
          const h = setupSession(async () => ({ accepted: true }));
          const observed = vi.fn();
          h.session.onEvent(observed);
          await runDefaultTurn();
          const source = `Before\n\n${rich}\n\nAfter`;
          const event: AgentEvent = { type: 'text', data: { text: source, isFinal: true } };
          h.emit(event);
          await flushMicrotasks();
          h.emit(kind === 'terminal-error'
            ? { type: 'error', data: { message: 'process exited', isTerminal: true } }
            : { type: 'done', data: {} });
          await waitForAssertion(() => {
            const text = kind === 'chunked-text' ? commitFinal.mock.calls[0]?.[0].text
              : kind === 'start-failed' ? mocks.feishuIm.sendText.mock.calls.at(-1)?.[1]
                : finalize.mock.calls[0]?.[0];
            expect(text).toContain('### Readable answer');
            expect(text).toContain('Before');
            expect(text).toContain('After');
            expect(text).not.toContain('cindy-ui');
            expect(text).not.toContain('"op"');
            if (kind === 'terminal-error') expect(text).toContain('process exited');
          });
          expect(observed).toHaveBeenCalledWith(event);
          expect(event.data).toEqual({ text: source, isFinal: true });
          expect(mocks.persistAssistantMessage).not.toHaveBeenCalled();
        } finally {
          fakeAdapter.output = previousOutput;
        }
      },
    );

    it('waits on an incomplete component instead of streaming raw JSON, then shows readable content', async () => {
      const replace = vi.fn();
      const finalize = vi.fn();
      mocks.feishuIm.startStreamingText.mockResolvedValue({
        messageId: 'rich', append: vi.fn(), replace, finalize, close: vi.fn(),
      });
      const h = setupSession(async () => ({ accepted: true }));
      await runDefaultTurn();
      h.emit({ type: 'text', data: { text: '```cindy', isFinal: false } });
      await waitForAssertion(() => expect(replace).toHaveBeenCalledWith(''));
      h.emit({ type: 'text', data: { text: '-ui\n{"version":1,"seq":1', isFinal: false } });
      await waitForAssertion(() => expect(replace).toHaveBeenLastCalledWith(''));
      h.emit({ type: 'text', data: { text: rich, isFinal: true } });
      await waitForAssertion(() => expect(replace).toHaveBeenLastCalledWith('### Readable answer'));
      h.emit({ type: 'done', data: {} });
      await waitForAssertion(() => expect(finalize).toHaveBeenCalledWith('### Readable answer'));
      expect(JSON.stringify(replace.mock.calls)).not.toContain('cindy');
    });

    it('keeps a machine-local image path out of live card updates', async () => {
      const replace = vi.fn();
      mocks.feishuIm.startStreamingText.mockResolvedValue({
        messageId: 'rich', append: vi.fn(), replace, finalize: vi.fn(), close: vi.fn(),
      });
      const h = setupSession(async () => ({ accepted: true }));
      await runDefaultTurn();
      h.emit({ type: 'text', data: { text: 'Look ![preview](/Users/alice/private/preview.png)', isFinal: false } });
      await waitForAssertion(() => expect(replace).toHaveBeenCalledWith('Look preview'));
      expect(JSON.stringify(replace.mock.calls)).not.toContain('/Users/alice');
    });

    it.each([
      ['```cindy-ui\n{"version":', 'Some content could not be displayed.', false],
      ['```cindy-ui\ninvalid\n```', 'Some content could not be displayed.', false],
      ['```cindy-ui\n{"version":', /Some content could not be displayed\.[\s\S]*process exited/, true],
      ['Before\n\n```cindy-ui\ninvalid\n```\n\nAfter', /Before\s+After/, false],
      ['# Markdown\n\n```json\n{"op":"create"}\n```', '# Markdown\n\n```json\n{"op":"create"}\n```', false],
    ] as const)('keeps final output readable without changing ordinary code blocks (%s)', async (source, expected, failed) => {
      setMainLocale('en');
      const finalize = vi.fn();
      mocks.feishuIm.startStreamingText.mockResolvedValue({
        messageId: 'rich', append: vi.fn(), replace: vi.fn(), finalize, close: vi.fn(),
      });
      const h = setupSession(async () => ({ accepted: true }));
      await runDefaultTurn();
      h.emit({ type: 'text', data: { text: source, isFinal: true } });
      h.emit(failed ? { type: 'error', data: { message: 'process exited', isTerminal: true } }
        : { type: 'done', data: {} });
      await waitForAssertion(() => expect(finalize).toHaveBeenCalledWith(
        typeof expected === 'string' ? expected : expect.stringMatching(expected),
      ));
    });
  });

  it('commits one terminal payload for a chunked-text output driver', async () => {
    const previousOutput = fakeAdapter.output;
    const beginReply = vi.fn(async () => undefined);
    const commitFinal = vi.fn(async () => undefined);
    fakeAdapter.output = {
      kind: 'chunked-text',
      im: mocks.feishuIm as unknown as ChannelIM,
      beginReply,
      commitFinal,
    };
    try {
      const h = setupSession(async () => ({ accepted: true }));
      const { turnPromise } = await startDefaultTurn();
      await turnPromise;

      h.emit({
        type: 'text',
        data: {
          text: 'complete text only\uE200cite\uE202turn17search1\uE202turn17search2\uE201',
          isFinal: true,
        },
      });
      h.emit({ type: 'done', data: {} });
      await flushMicrotasks();

      expect(mocks.feishuIm.startStreamingText).not.toHaveBeenCalled();
      expect(beginReply).toHaveBeenCalledOnce();
      expect(beginReply).toHaveBeenCalledWith('ou_user');
      expect(commitFinal).toHaveBeenCalledTimes(1);
      expect(commitFinal).toHaveBeenCalledWith({
        userId: 'ou_user',
        text: 'complete text only',
        terminal: 'done',
        threadTs: undefined,
        allowedFileRoots: ['F:\\XDMaker'],
      });
    } finally {
      fakeAdapter.output = previousOutput;
    }
  });

  it('keeps only the label of local file links in the committed output', async () => {
    const previousOutput = fakeAdapter.output;
    const commitFinal = vi.fn(async () => undefined);
    fakeAdapter.output = {
      kind: 'chunked-text',
      im: mocks.feishuIm as unknown as ChannelIM,
      beginReply: vi.fn(async () => undefined),
      commitFinal,
    };
    try {
      const h = setupSession(async () => ({ accepted: true }));
      const { turnPromise } = await startDefaultTurn();
      await turnPromise;

      h.emit({
        type: 'text',
        data: {
          text: '[PR 技能](</Users/a b/SKILL.md>)、[a.ts](src/a.ts:12)、[文档](https://example.com)、'
            + '[报告](xdt-file:///tmp/r.pdf)、`[x](/tmp/x)`',
          isFinal: true,
        },
      });
      h.emit({ type: 'done', data: {} });
      await flushMicrotasks();

      expect(commitFinal).toHaveBeenCalledWith(expect.objectContaining({
        text: 'PR 技能、a.ts、[文档](https://example.com)、[报告](xdt-file:///tmp/r.pdf)、`[x](/tmp/x)`',
      }));
    } finally {
      fakeAdapter.output = previousOutput;
    }
  });

  it.each(['markdown', 'component', 'component-error'] as const)('materializes %s images before committing chunked-text output', async (kind) => {
    const previousOutput = fakeAdapter.output;
    const commitFinal = vi.fn(async () => undefined);
    fakeAdapter.output = {
      kind: 'chunked-text',
      im: mocks.feishuIm as unknown as ChannelIM,
      commitFinal,
    };
    mocks.materializeLocalMarkdownImages.mockResolvedValue({
      absPaths: ['C:\\cindy-media\\generated.png'],
      text: '测试图片',
    });
    try {
      const h = setupSession(async () => ({ accepted: true }));
      const { turnPromise } = await startDefaultTurn();
      await turnPromise;

      const markdown = '![测试图片](F:\\XDMaker\\generated.png)';
      const source = kind === 'markdown' ? markdown : '```cindy-ui\n' + JSON.stringify({
        version: 1, seq: 1, op: 'create', id: 'image', kind: 'image',
        props: { src: 'F:\\XDMaker\\generated.png', alt: '测试图片' },
      }) + '\n```';
      h.emit({
        type: 'text',
        data: { text: source, isFinal: true },
      });
      h.emit(kind === 'component-error'
        ? { type: 'error', data: { message: 'process exited', isTerminal: true } }
        : { type: 'done', data: {} });
      await flushMicrotasks();

      expect(mocks.materializeLocalMarkdownImages).toHaveBeenCalledWith({
        text: kind === 'markdown' ? markdown : '![测试图片](<F:\\XDMaker\\generated.png>)',
        workingDir: 'F:\\XDMaker',
        sessionId: 'feishu-session',
        maxImages: 4,
        existingAbsPaths: [],
      });
      expect(commitFinal).toHaveBeenCalledWith({
        userId: 'ou_user',
        text: kind === 'component-error' ? expect.stringMatching(/测试图片[\s\S]*process exited/) : '测试图片',
        terminal: kind === 'component-error' ? 'error' : 'done',
        ...(kind === 'component-error' ? { errorCode: 'agent_turn_error' } : {}),
        threadTs: undefined,
        mediaAbsPaths: ['C:\\cindy-media\\generated.png'],
        allowedFileRoots: ['F:\\XDMaker'],
      });
    } finally {
      fakeAdapter.output = previousOutput;
    }
  });

  it.each([
    ['collected-then-marked', false],
    ['marked-then-collected', true],
  ] as const)('excludes an explicitly delivered original image from final attachments (%s)', async (mode, markerFirst) => {
    const previousOutput = fakeAdapter.output;
    const commitFinal = vi.fn(async (_payload: { mediaAbsPaths?: string[] }) => undefined);
    fakeAdapter.output = {
      kind: 'chunked-text',
      im: mocks.feishuIm as unknown as ChannelIM,
      commitFinal,
    };
    const original = '/media/original.png';
    const other = '/media/other.png';
    mocks.resolveXdtImageUrl.mockImplementation((url: string) => ({
      absPath: url.includes('original') ? original : other,
    }));
    try {
      const h = setupSession(async () => ({ accepted: true }));
      const { turnPromise } = await startDefaultTurn();
      await turnPromise;
      const imageEvent = {
        type: 'tool_result_full' as const,
        data: { fullText: JSON.stringify({ xdt_image_url: 'xdt-image://original', xdt_image_urls: ['xdt-image://other'] }) },
      };
      const markerEvent = {
        type: 'tool_result_full' as const,
        data: {
          fullText: JSON.stringify({
            ok: true,
            messageId: 'media-1',
            deliveredArtifacts: mode === 'marked-then-collected' ? ['xdt-image://original'] : [original],
          }),
        },
      };
      if (markerFirst) {
        h.emit(markerEvent);
        h.emit(imageEvent);
      } else {
        h.emit(imageEvent);
        h.emit(markerEvent);
      }
      h.emit({ type: 'text', data: { text: '成品已单独发送', isFinal: true } });
      h.emit({ type: 'done', data: {} });
      await flushMicrotasks();
      await waitForAssertion(() => expect(commitFinal).toHaveBeenCalledTimes(1));
      const payload = commitFinal.mock.calls[0]![0];
      expect(payload.mediaAbsPaths).toEqual([other]);
    } finally {
      fakeAdapter.output = previousOutput;
    }
  });

  it('does not attach an explicitly delivered original image to the streaming final card', async () => {
    const handle = {
      messageId: 'stream-marker',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      addExtraImageAbsPath: vi.fn(),
      close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const original = '/media/original.png';
    mocks.resolveXdtImageUrl.mockReturnValue({ absPath: original });
    const h = setupSession(async () => ({ accepted: true }));
    const { turnPromise } = await startDefaultTurn();
    await turnPromise;
    h.emit({ type: 'tool_result_full', data: { fullText: JSON.stringify({ xdt_image_url: 'xdt-image://original' }) } });
    h.emit({
      type: 'tool_result_full',
      data: { fullText: JSON.stringify({ ok: true, messageId: 'media-marker', deliveredArtifacts: [original] }) },
    });
    h.emit({ type: 'text', data: { text: '成品已单独发送', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => expect(handle.finalize).toHaveBeenCalledWith('成品已单独发送'));
    expect(handle.addExtraImageAbsPath).not.toHaveBeenCalled();
  });

  it.each([
    ['unmarked', JSON.stringify({ ok: true, messageId: 'media-1', sent: { displayName: 'compressed.png' } })],
    ['failed send marker', JSON.stringify({ ok: false, errorCode: 'SEND_FAILED', deliveredArtifacts: ['/media/original.png'] })],
    ['failed send marker without ok', JSON.stringify({ errorCode: 'SEND_FAILED', deliveredArtifacts: ['/media/original.png'] })],
    ['non-true ok marker', JSON.stringify({ ok: 'true', messageId: 'media-1', deliveredArtifacts: ['/media/original.png'] })],
    ['compressed copy only', JSON.stringify({ ok: true, messageId: 'media-1', deliveredArtifacts: ['/media/compressed.png'] })],
  ] as const)('keeps automatic original image attachment for %s', async (_name, receipt) => {
    const previousOutput = fakeAdapter.output;
    const commitFinal = vi.fn(async (_payload: { mediaAbsPaths?: string[] }) => undefined);
    fakeAdapter.output = {
      kind: 'chunked-text',
      im: mocks.feishuIm as unknown as ChannelIM,
      commitFinal,
    };
    const original = '/media/original.png';
    mocks.resolveXdtImageUrl.mockReturnValue({ absPath: original });
    try {
      const h = setupSession(async () => ({ accepted: true }));
      const { turnPromise } = await startDefaultTurn();
      await turnPromise;
      h.emit({ type: 'tool_result_full', data: { fullText: JSON.stringify({ xdt_image_url: 'xdt-image://original' }) } });
      h.emit({ type: 'tool_result_full', data: { fullText: receipt } });
      h.emit({ type: 'text', data: { text: 'done body', isFinal: true } });
      h.emit({ type: 'done', data: {} });
      await flushMicrotasks();
      await waitForAssertion(() => expect(commitFinal).toHaveBeenCalledTimes(1));
      const payload = commitFinal.mock.calls[0]![0];
      expect(payload.mediaAbsPaths).toEqual([original]);
    } finally {
      fakeAdapter.output = previousOutput;
    }
  });

  it('holds the turn open on silentStop done and finalizes only when the guard settles without resume', async () => {
    const handle = {
      messageId: 'stream-ss',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    const { onTurnComplete } = await runDefaultTurn();

    h.emit({ type: 'text', data: { text: 'partial answer', isFinal: false } });
    h.emit({ type: 'done', data: { silentStop: true } });
    await flushMicrotasks();

    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(handle.finalize).not.toHaveBeenCalled();
    expect(mocks.onSilentStopSettled).toHaveBeenCalledTimes(1);
    expect(mocks.onSilentStopSettled).toHaveBeenCalledWith('feishu-session', expect.any(Function));

    const settleCb = (mocks.onSilentStopSettled.mock.calls[0] as unknown[])[1] as (
      sessionId: string,
      reason: string,
    ) => void;
    settleCb('feishu-session', 'exhausted');
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(handle.finalize).toHaveBeenCalledTimes(1);
    });
    const unsub = mocks.onSilentStopSettled.mock.results[0].value as ReturnType<typeof vi.fn>;
    expect(unsub).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['telegram', false], ['telegram', true], ['feishu', false],
    ['feishu', true], ['discord', false], ['discord', true],
  ] as const)('%s 空成功结果不补发占位（过程消息：%s）', async (channel, withProgress) => {
    const handle = {
      messageId: 'telegram-progress',
      append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    runner = createTurnRunner({ ...fakeAdapter, channel }, fakeRepo, fakeCards);
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();
    if (withProgress) {
      h.emit({ type: 'text', data: { text: ' \n ', isFinal: true } });
      await flushMicrotasks();
    }
    mocks.feishuIm.sendText.mockClear();
    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => {
      expect(mocks.logger.info.mock.calls.some((c) => String(c[0]).includes('turn done'))).toBe(true);
    });
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
    expect(mocks.feishuIm.consumePendingOpenerCard).not.toHaveBeenCalled();
    if (withProgress) expect(handle.finalize).toHaveBeenCalledWith('');
    else expect(handle.finalize).not.toHaveBeenCalled();
  });

  it.each(['wechat', 'wecom', 'dingtalk'] as const)('%s 空结果仍提交终态，不经过普通发消息兜底', async (channel) => {
    const commitFinal = vi.fn(async () => undefined);
    runner = createTurnRunner({
      ...fakeAdapter, channel,
      output: { kind: 'chunked-text', im: mocks.feishuIm as unknown as ChannelIM, commitFinal },
    }, fakeRepo, fakeCards);
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();
    mocks.feishuIm.sendText.mockClear();
    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => expect(commitFinal).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'ou_user', text: '', terminal: 'done',
    })));
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
  });

  it('clears the retry notice when the retried turn succeeds with no output', async () => {
    const handle = {
      messageId: 'stream-retry-empty-done',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();

    h.emit({
      type: 'error',
      data: {
        message: 'Selected model is at capacity. Please try a different model. (auto-retry 1/4)',
        isTerminal: false,
        willRetry: true,
      },
    });
    await flushMicrotasks();
    expect(handle.replace.mock.calls.map((c) => String(c[0])).join('\n')).toContain('正在自动重试');

    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => {
      expect(handle.finalize).toHaveBeenCalledTimes(1);
    });
    const finalView = String(handle.finalize.mock.calls[0][0]);
    expect(finalView).not.toContain('正在自动重试');
    expect(finalView).toBe('');
  });

  it('waits for the pending retry card before finalizing a terminal overload error', async () => {
    let releaseCard: (h: unknown) => void = () => {};
    const handle = {
      messageId: 'stream-retry-race',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockReturnValue(
      new Promise((resolve) => {
        releaseCard = resolve;
      }),
    );
    const h = setupSession(async () => ({ accepted: true }));
    const { onTurnComplete } = await runDefaultTurn();

    h.emit({
      type: 'error',
      data: {
        message: 'Selected model is at capacity. Please try a different model. (auto-retry 1/4)',
        isTerminal: false,
        willRetry: true,
      },
    });
    await flushMicrotasks();
    expect(mocks.feishuIm.startStreamingText).toHaveBeenCalledTimes(1);
    expect(handle.replace).not.toHaveBeenCalled();

    h.emit({
      type: 'error',
      data: {
        message: 'Selected model is at capacity. Please try a different model.',
        isTerminal: true,
      },
    });
    await flushMicrotasks();
    expect(handle.finalize).not.toHaveBeenCalled();

    releaseCard(handle);
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(handle.finalize).toHaveBeenCalledTimes(1);
    });
    expect(mocks.feishuIm.startStreamingText).toHaveBeenCalledTimes(1);
    const finalView = String(handle.finalize.mock.calls[0][0]);
    expect(finalView).toContain('模型服务繁忙');
    expect(finalView).not.toContain('正在自动重试');
    expect(
      mocks.feishuIm.sendText.mock.calls.some(([, text]) => String(text).includes('错误')),
    ).toBe(false);
  });

  it('holds the turn open on a non-terminal error and surfaces the auto-retry notice', async () => {
    const handle = {
      messageId: 'stream-retry',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    const { onTurnComplete } = await runDefaultTurn();

    h.emit({
      type: 'error',
      data: {
        message: 'Selected model is at capacity. Please try a different model. (auto-retry 2/4)',
        isTerminal: false,
        willRetry: true,
      },
    });
    await flushMicrotasks();

    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(handle.finalize).not.toHaveBeenCalled();
    expect(mocks.feishuIm.startStreamingText).toHaveBeenCalled();
    const retryView = handle.replace.mock.calls.map((call) => String(call[0])).join('\n');
    expect(retryView).toContain('模型服务繁忙，正在自动重试（2/4）…');

    h.emit({ type: 'text', data: { text: 'done at last', isFinal: false } });
    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(handle.finalize).toHaveBeenCalledTimes(1);
    });
    const finalView = String(handle.finalize.mock.calls[0][0]);
    expect(finalView).toContain('done at last');
    expect(finalView).not.toContain('自动重试');
  });

  it('localizes the nested overload reason in a personal IM terminal card', async () => {
    const handle = {
      messageId: 'stream-fatal',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    const { onTurnComplete } = await runDefaultTurn();

    h.emit({ type: 'text', data: { text: 'partial', isFinal: false } });
    await flushMicrotasks();
    h.emit({
      type: 'error',
      data: {
        message: 'stream disconnected before completion',
        reason: 'UPSTREAM_OVERLOADED',
        isTerminal: true,
      },
    });
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(handle.finalize).toHaveBeenCalledTimes(1);
    });
    const finalView = String(handle.finalize.mock.calls[0][0]);
    expect(finalView).toContain('模型服务繁忙');
    expect(finalView).not.toContain('stream disconnected before completion');
  });

  it('shows live tok/s while running but drops it from the frozen failure card', async () => {
    const handle = {
      messageId: 'stream-fatal-rate',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    const { onTurnComplete } = await runDefaultTurn();

    h.emit({
      type: 'status',
      data: {
        status: 'Running',
        isRunning: true,
        tokenSpeed: { rate: 116.4, average: 110, tokens: 500, elapsedMs: 4_000, streaming: true },
      },
    });
    h.emit({ type: 'tool_use', data: { toolName: 'Read', toolUseId: 'r1', input: { file_path: '/x/a.ts' } } });
    await waitForAssertion(() => {
      expect(String(handle.replace.mock.calls.at(-1)?.[0])).toContain('· 116 tok/s');
    });

    h.emit({ type: 'error', data: { message: 'process exited with code 1', isTerminal: true } });
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(handle.finalize).toHaveBeenCalledTimes(1);
    });
    const finalView = String(handle.finalize.mock.calls[0][0]);
    expect(finalView).toContain('读取 a.ts');
    expect(finalView).not.toContain('tok/s');
  });

  it('finalizes a completed turn with a clean answer and its process record', async () => {
    const handle = { messageId: 'stream-record', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();

    h.emit({ type: 'tool_use', data: { toolName: 'Read', toolUseId: 'r1', input: { file_path: '/x/a.ts' } } });
    h.emit({ type: 'text', data: { text: '结论', isFinal: true } });
    await flushMicrotasks();
    h.emit({ type: 'done', data: {} });

    await waitForAssertion(() => expect(handle.finalize).toHaveBeenCalledTimes(1));
    const [body, options] = handle.finalize.mock.calls[0];
    expect(body).toBe('结论');
    expect(options.process.title).toMatch(/^过程记录 · 1 项 · /);
    expect(options.process.lines).toEqual(['✓ 读取 a.ts']);
  });

  it('keeps streaming resumed-turn output into the same turn after a silentStop resume', async () => {
    const handle = {
      messageId: 'stream-resume',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    const { onTurnComplete } = await runDefaultTurn();

    h.emit({ type: 'text', data: { text: 'first half', isFinal: false } });
    h.emit({ type: 'done', data: { silentStop: true } });
    await flushMicrotasks();
    expect(onTurnComplete).not.toHaveBeenCalled();

    h.emit({ type: 'text', data: { text: ' second half', isFinal: false } });
    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(handle.finalize).toHaveBeenCalledTimes(1);
    });
    expect(String(handle.finalize.mock.calls[0][0])).toContain('first half second half');
    const unsub = mocks.onSilentStopSettled.mock.results[0].value as ReturnType<typeof vi.fn>;
    expect(unsub).toHaveBeenCalledTimes(1);
  });

  it('resets the silent-stop guard on !stop during the suspension window and closes the turn on settle', async () => {
    const handle = {
      messageId: 'stream-stop',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
    const h = setupSession(async () => ({ accepted: true }));
    const { onTurnComplete } = await runDefaultTurn();

    h.emit({ type: 'text', data: { text: 'half done', isFinal: false } });
    h.emit({ type: 'done', data: { silentStop: true } });
    await flushMicrotasks();
    expect(onTurnComplete).not.toHaveBeenCalled();

    const result = await getRunner().stopActiveTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
    });
    expect(result.stopped).toBe(true);
    expect(mocks.noteSilentStopSessionReset).not.toHaveBeenCalled();
    expect(mocks.stopSessionTurnExplicitly).toHaveBeenCalledWith('feishu-session', { trigger: 'chat-command' });
    expect(h.abort).toHaveBeenCalledTimes(1);

    const settleCb = (mocks.onSilentStopSettled.mock.calls[0] as unknown[])[1] as (
      sessionId: string,
      reason: string,
    ) => void;
    settleCb('feishu-session', 'skip');
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(handle.finalize).toHaveBeenCalledTimes(1);
    });
  });

  it('forgets cached IM sessions when Maker reports them closed', async () => {
    const first = setupSession(async () => ({ accepted: true }));
    const firstComplete = vi.fn();
    await runDefaultTurn(firstComplete, {
      userMessageId: 'msg-first',
      text: 'first message',
    });
    first.emit({ type: 'done', data: {} });
    await flushMicrotasks();

    expect(getRunner().getMakerSessionById('feishu-session')).toBe(first.session);

    emitMakerEvent({
      type: 'session:closed',
      sessionId: 'feishu-session',
      session: first.session,
      reason: 'requested',
    });

    expect(getRunner().getMakerSessionById('feishu-session')).toBeNull();

    const second = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn(vi.fn(), {
      userMessageId: 'msg-second',
      text: 'second message',
    });

    expect(first.send).toHaveBeenCalledTimes(1);
    expect(second.send).toHaveBeenCalledTimes(1);
  });

  it('frees tasks closed outside the channel after the channel has wired a task', async () => {
    const agent = {
      kind: 'claude-code', capabilities: {},
      startSession: async () => {
        let end!: () => void;
        const ended = new Promise<void>(resolve => { end = resolve; });
        return {
          id: 'runtime', agentKind: 'claude-code', model: 'm',
          send: async () => {}, close: async () => { end(); },
          isTurnRunning: () => false, setInteractionResolver() {},
          async *events() { await ended; yield* [] as AgentEvent[]; },
        } as unknown as AgentSessionHandle;
      },
    } as unknown as BaseAgent;
    const storage = {
      get: async () => null, create: async (meta: object) => ({ ...meta, createdAt: 1, updatedAt: 1 }),
      update: async () => {}, list: async () => [], delete: async () => {},
    } as unknown as SessionStorage;
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const maker = new Maker({ agents: { 'claude-code': agent }, storage, logger });
    v8.setFlagsFromString('--expose-gc');
    const collect = vm.runInNewContext('gc') as () => void;
    v8.setFlagsFromString('--no-expose-gc');
    const NativeWeakRef = WeakRef;
    const closed: WeakRef<object>[] = [];
    const bookkeeping: WeakRef<object>[] = [];
    const alive = (refs: WeakRef<object>[]) => refs.filter(ref => ref.deref()).length;
    mocks.getMaker.mockReturnValue(maker);
    try {
      await runDefaultTurn();
      const wired = maker.getSession('feishu-session');
      expect(getRunner().getMakerSessionById('feishu-session')).toBe(wired);
      vi.stubGlobal('WeakRef', class<T extends WeakKey> extends NativeWeakRef<T> {
        constructor(target: T) { super(target); bookkeeping.push(new NativeWeakRef(this)); }
      });
      for (let index = 0; index < 20; index += 1) {
        const id = `unrelated-${index}`;
        closed.push(new NativeWeakRef(await maker.createSession({
          id, agentKind: 'claude-code', workingDir: '/repo', model: 'm',
        })));
        await maker.closeSession(id);
      }
      for (let round = 0; round < 20 && alive([...closed, ...bookkeeping]) > 0; round += 1) {
        await nextTurn();
        collect();
      }
      expect(closed).toHaveLength(20);
      expect({ tasks: alive(closed), bookkeeping: alive(bookkeeping) }).toEqual({ tasks: 0, bookkeeping: 0 });
      expect(getRunner().getMakerSessionById('feishu-session')).toBe(wired);
    } finally {
      vi.unstubAllGlobals();
      await getRunner().disposeAllSessions();
      await maker.closeSession('feishu-session');
    }
  });

  it('allows Claude Code IM sessions explicitly routed to an authenticated Anthropic provider without XD key', async () => {
    mocks.readXdGatewayApiKey.mockReturnValue(null);
    mocks.listProviders.mockResolvedValue([
      {
        id: 'anthropic',
        name: 'Anthropic',
        source: 'builtin',
        connected: true,
        agents: ['claude-code'],
        models: {
          'claude-code': [{ id: 'claude-opus-4-8' }],
          codex: [],
        },
        routing: {
          'claude-code': {
            upstream: 'https://api.anthropic.com',
            authStrategy: 'oauth-passthrough',
          },
        },
      },
    ]);
    mocks.findActiveSession.mockResolvedValue({
      id: 'feishu-session',
      agentKind: 'claude-code',
      workingDir: 'F:\\XDMaker',
      model: 'claude-opus-4-8',
      effort: 'xhigh',
      permissionMode: 'auto',
      fastMode: false,
      sdkSessionId: null,
      providerId: 'anthropic',
    });
    const h = setupSession(async () => ({ accepted: true }));

    await runDefaultTurn();

    expect(h.send).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalledWith(
      'ou_user',
      ui.agent.apiKeyMissing,
      expect.anything(),
    );
  });

  it('rejects stale explicit provider routes instead of authenticating against another source', async () => {
    mocks.listProviders.mockResolvedValue([
      {
        id: 'anthropic',
        name: 'Anthropic',
        source: 'builtin',
        connected: false,
        agents: ['claude-code'],
        models: {
          'claude-code': [{ id: 'claude-opus-4-8' }],
          codex: [],
        },
        routing: {
          'claude-code': {
            upstream: 'https://api.anthropic.com',
            authStrategy: 'oauth-passthrough',
          },
        },
      },
      {
        id: 'xd',
        name: 'XD',
        source: 'builtin',
        connected: true,
        agents: ['claude-code'],
        models: {
          'claude-code': [{ id: 'claude-opus-4-8' }],
          codex: [],
        },
        routing: {
          'claude-code': { upstream: 'https://gateway.example', authStrategy: 'gateway-key' },
        },
      },
    ]);
    mocks.findActiveSession.mockResolvedValue({
      id: 'feishu-session',
      agentKind: 'claude-code',
      workingDir: 'F:\\XDMaker',
      model: 'claude-opus-4-8',
      effort: 'xhigh',
      permissionMode: 'auto',
      fastMode: false,
      sdkSessionId: null,
      providerId: 'anthropic',
    });
    const h = setupSession(async () => ({ accepted: true }));

    await runDefaultTurn();

    expect(h.send).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
      'ou_user',
      ui.agent.authMissing?.({
        agentKind: 'claude-code',
        model: 'claude-opus-4-8',
        providerId: 'anthropic',
        providerLabel: 'Anthropic',
        missing: 'provider-disconnected',
      }),
      { threadTs: undefined },
    );
  });

  const followRoute = {
    agentKind: 'claude-code' as const,
    model: 'claude-opus-4-8',
    providerId: 'xd',
    effort: 'xhigh',
  };
  const oldRouteRow = {
    id: 'feishu-session',
    agentKind: 'claude-code' as const,
    workingDir: 'F:\\XDMaker',
    model: 'claude-opus-4-8',
    effort: 'xhigh' as const,
    permissionMode: 'auto' as const,
    fastMode: false,
    sdkSessionId: null,
    providerId: 'anthropic',
  };
  const followRouteRow = { ...oldRouteRow, providerId: 'xd' };
  function mockFollowProviders() {
    mocks.readXdGatewayApiKey.mockReturnValue('xd-gateway-key');
    mocks.hasCustomProviderKey.mockReturnValue(false);
    mocks.interruptedTurnsResume.mockReset().mockReturnValue(true);
    mocks.peekPendingHandoff.mockReset().mockResolvedValue(null);
    mocks.consumePendingHandoff.mockReset();
    mocks.startSessionRuntimeFallbackTurn.mockReset();
    mocks.listProviders.mockResolvedValue([
      {
        id: 'xd',
        name: 'XD',
        source: 'builtin',
        connected: true,
        agents: ['claude-code'],
        models: { 'claude-code': [{ id: 'claude-opus-4-8' }], codex: [] },
        routing: {
          'claude-code': { upstream: 'https://gateway.example', authStrategy: 'gateway-key' },
        },
      },
      {
        id: 'anthropic',
        name: 'Anthropic',
        source: 'builtin',
        connected: false,
        agents: ['claude-code'],
        models: { 'claude-code': [{ id: 'claude-opus-4-8' }], codex: [] },
        routing: {
          'claude-code': { upstream: 'https://api.anthropic.com', authStrategy: 'oauth-passthrough' },
        },
      },
    ]);
  }
  const followAuthMissingText = () =>
    ui.agent.authMissing?.({
      agentKind: 'claude-code',
      model: 'claude-opus-4-8',
      providerId: 'anthropic',
      providerLabel: 'Anthropic',
      missing: 'provider-disconnected',
      attached: false,
    });

  it('re-checks auth on the actual route when the follow switch did not land before send', async () => {
    mockFollowProviders();
    mocks.findActiveSession.mockResolvedValue(oldRouteRow);
    mocks.peekSessionById.mockResolvedValue(oldRouteRow);
    const h = setupSession(async () => ({ accepted: true }));
    const channelDefaultRoute = {
      previewSwitchTarget: vi.fn(async () => followRoute),
      syncBeforeWiring: vi.fn(async () => {}),
    };
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, { channelDefaultRoute });

    await localRunner.runAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      userMessageId: 'msg-follow-switch-failed',
      text: 'follow the new default',
      attachments: [],
    });

    expect(channelDefaultRoute.previewSwitchTarget).toHaveBeenCalledWith('feishu-session');
    expect(h.send).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendText).toHaveBeenCalledWith('ou_user', followAuthMissingText(), {
      threadTs: undefined,
    });
  });

  it('sends on the followed route without an extra auth rejection when the switch landed', async () => {
    mockFollowProviders();
    mocks.findActiveSession.mockResolvedValue(oldRouteRow);
    mocks.peekSessionById.mockResolvedValue(followRouteRow);
    const h = setupSession(async () => ({ accepted: true }));
    const channelDefaultRoute = {
      previewSwitchTarget: vi.fn(async () => followRoute),
      syncBeforeWiring: vi.fn(async () => {}),
    };
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, { channelDefaultRoute });

    await localRunner.runAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      userMessageId: 'msg-follow-switch-landed',
      text: 'follow the new default',
      attachments: [],
    });

    expect(h.send).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalledWith(
      'ou_user',
      followAuthMissingText(),
      expect.anything(),
    );
  });

  it('re-checks auth on the read-back route when a cold task cannot follow before wiring', async () => {
    mockFollowProviders();
    mocks.findActiveSession.mockResolvedValue(oldRouteRow);
    mocks.peekSessionById.mockResolvedValue(oldRouteRow);
    const h = createSessionHarness(async () => ({ accepted: true }));
    mocks.getMaker.mockReturnValue({
      ...createMakerHarness(h.session),
      getSession: vi.fn(() => undefined),
    });
    const channelDefaultRoute = {
      previewSwitchTarget: vi.fn(async () => followRoute),
      syncBeforeWiring: vi.fn(async () => {}),
    };
    const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, { channelDefaultRoute });

    await localRunner.runAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      userMessageId: 'msg-cold-follow-failed',
      text: 'follow the new default',
      attachments: [],
    });

    expect(channelDefaultRoute.syncBeforeWiring).toHaveBeenCalledWith('feishu-session');
    expect(h.send).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendText).toHaveBeenCalledWith('ou_user', followAuthMissingText(), {
      threadTs: undefined,
    });
  });

  it('reuses the default route provider snapshot for new-session auth checks', async () => {
    const providers = [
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
    ];
    mocks.listProviders.mockResolvedValue(providers);
    mocks.findActiveSession.mockResolvedValue(null);
    mocks.createSession.mockResolvedValue({
      id: 'feishu_cli_test_bot_ou_user',
      agentKind: 'claude-code',
      workingDir: 'F:\\XDMaker',
      model: 'claude-opus-4-7',
      effort: 'xhigh',
      permissionMode: 'auto',
      fastMode: false,
      sdkSessionId: null,
      providerId: null,
    });
    const h = setupSession(async () => ({ accepted: true }));

    await runDefaultTurn();

    expect(h.send).toHaveBeenCalledTimes(1);
    expect(mocks.listProviders).toHaveBeenCalledTimes(1);
    expect(fakeRepo.prepareNewSession).toHaveBeenCalledWith(
      'cli_test_bot',
      'ou_user',
      undefined,
      providers,
    );
  });

  it('does not create a sticky default session when the selected agent is unauthenticated', async () => {
    mocks.readXdGatewayApiKey.mockReturnValue(null);
    mocks.findActiveSession.mockResolvedValue(null);
    mocks.createSession.mockResolvedValue({
      id: 'feishu-new-session',
      agentKind: 'claude-code',
      workingDir: 'F:\\XDMaker',
      model: 'claude-opus-4-8',
      effort: 'xhigh',
      permissionMode: 'auto',
      fastMode: false,
      sdkSessionId: null,
      providerId: null,
    });

    await runDefaultTurn();

    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.getMaker).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
      'ou_user',
      ui.agent.authMissing?.({
        agentKind: 'claude-code',
        model: 'claude-opus-4-7',
        providerId: 'xd',
        providerLabel: 'XD',
        missing: 'gateway-key',
      }),
      { threadTs: undefined },
    );
  });

  it('never treats SSH workdir or media paths as local files', async () => {
    const h = setupAttachedSession(async () => ({ accepted: true }), {
      remoteHostId: 'ssh-host-1',
    });
    const onTurnComplete = vi.fn();
    await runDefaultTurn(onTurnComplete);

    h.emit({
      type: 'tool_result_full',
      data: {
        fullText: JSON.stringify({ xdt_image_url: 'xdt-image:///remote/project/tool.png' }),
      },
    });
    h.emit({ type: 'text', data: { text: 'remote final', isFinal: true } });
    h.emit({ type: 'done', data: {} });

    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(mocks.feishuIm.startStreamingText).toHaveBeenCalledTimes(1);
    });
    expect(mocks.resolveXdtImageUrl).not.toHaveBeenCalled();
    expect(mocks.materializeLocalMarkdownImages).not.toHaveBeenCalled();
    const handle = await mocks.feishuIm.startStreamingText.mock.results[0].value;
    expect(handle.finalize).toHaveBeenCalledWith(expect.stringContaining('remote final'));
  });

  it('does not report route resolution before auth passes on an existing route', async () => {
    mocks.readXdGatewayApiKey.mockReturnValue(null);
    mocks.findActiveSession.mockResolvedValue({
      id: 'feishu-session',
      agentKind: 'claude-code',
      workingDir: 'F:\\XDMaker',
      model: 'claude-opus-4-8',
      effort: 'xhigh',
      permissionMode: 'auto',
      fastMode: false,
      sdkSessionId: null,
      providerId: null,
    });
    const onRouteResolved = vi.fn();

    await getRunner().runAgentTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
      userMessageId: 'msg-auth-order',
      text: 'message that must not advance the group cursor',
      attachments: [],
      onRouteResolved,
    });

    expect(onRouteResolved).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendText).toHaveBeenCalled();
  });

  it('does not create a route target for config commands when the default route is unauthenticated', async () => {
    mocks.readXdGatewayApiKey.mockReturnValue(null);
    mocks.findActiveSession.mockResolvedValue(null);
    mocks.createSession.mockResolvedValue({
      id: 'feishu-new-session',
      agentKind: 'claude-code',
      workingDir: 'F:\\XDMaker',
      model: 'claude-opus-4-8',
      effort: 'xhigh',
      permissionMode: 'auto',
      fastMode: false,
      sdkSessionId: null,
      providerId: null,
    });

    const target = await getRunner().resolveRouteTarget('cli_test_bot', 'ou_user');

    expect(target).toBeNull();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('rejects custom provider IM routes without a saved API key or auth header', async () => {
    mocks.listProviders.mockResolvedValue([
      {
        id: 'openrouter',
        name: 'OpenRouter',
        source: 'user',
        connected: true,
        agents: ['codex'],
        models: {
          'claude-code': [],
          codex: [{ id: 'meta/llama-4' }],
        },
        routing: {
          codex: {
            upstream: 'https://openrouter.ai/api/v1',
            authStrategy: 'api-key-header',
          },
        },
      },
    ]);
    mocks.findActiveSession.mockResolvedValue({
      id: 'feishu-session',
      agentKind: 'codex',
      workingDir: 'F:\\XDMaker',
      model: 'meta/llama-4',
      effort: 'high',
      permissionMode: 'auto',
      fastMode: false,
      sdkSessionId: null,
      providerId: 'openrouter',
    });
    const h = setupSession(async () => ({ accepted: true }));

    await runDefaultTurn();

    expect(h.send).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
      'ou_user',
      ui.agent.authMissing?.({
        agentKind: 'codex',
        model: 'meta/llama-4',
        providerId: 'openrouter',
        providerLabel: 'OpenRouter',
        missing: 'provider-key',
      }),
      { threadTs: undefined },
    );
  });

  it.each(['normal replacement', 'retirement', 'account switch', 'maintenance fence', 'unrecorded replacement', 'mismatched close reason'] as const)(
    'honors queued IM admission across %s', async scenario => {
      vi.useFakeTimers();
      const runtime = readImRuntimePorts();
      let canDispatch = true;
      runtime.claimQueuedInput = () => canDispatch ? () => canDispatch : undefined;
      runtime.persistQueuedClaim = () => vi.fn();
      runtime.prepareDirectTurn = async (_id, check) => { check?.(); };
      const previous = setupSession(async () => ({ accepted: true }));
      const replacement = createSessionHarness(async () => ({ accepted: true }), previous.session.id);
      const provider = vi.fn();
      replacement.send.mockImplementation(async (message, options) => {
        await options?.afterTurnReserved?.();
        await options?.beforeProviderStart?.();
        await options?.onAccepted?.();
        options?.onDispatching?.();
        provider(message);
        return { accepted: true };
      });
      const maker = {
        ...createMakerHarness(previous.session),
        getSessionCloseReason: vi.fn(() => scenario === 'mismatched close reason' ? 'requested' : 'agent-switch'),
      };
      mocks.getMaker.mockReturnValue(maker);
      let replace = false;
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch: async () => {
          if (replace) {
            if (scenario === 'retirement') {
              emitMakerEvent({ type: 'session:closed', sessionId: previous.session.id, session: previous.session, reason: 'requested' });
            } else if (scenario === 'account switch') {
              deactivateImAccountBoundary();
              activateImAccountBoundary();
            } else if (scenario === 'maintenance fence') {
              canDispatch = false;
            }
            if (scenario !== 'retirement' && scenario !== 'unrecorded replacement') {
              emitMakerEvent({ type: 'session:closed', sessionId: previous.session.id, session: previous.session, reason: 'agent-switch' });
            }
            maker.getSession.mockReturnValue(replacement.session);
          }
          return () => {};
        },
      });
      const reject = vi.fn(() => false);
      try {
        await runDefaultTurn(vi.fn(), { userMessageId: 'first', text: 'synthetic first' });
        await runDefaultTurn(vi.fn(), { userMessageId: 'queued', text: 'synthetic queued', onEarlyReject: reject });
        expect(previous.send).toHaveBeenCalledTimes(1);
        expect(replacement.send).not.toHaveBeenCalled();
        replace = true;
        previous.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(1_500);
        if (scenario === 'normal replacement') {
          expect(reject).not.toHaveBeenCalled();
          expect(provider).toHaveBeenCalledExactlyOnceWith({ type: 'user', content: 'synthetic queued' });
        } else {
          expect(provider).not.toHaveBeenCalled();
          if (scenario !== 'maintenance fence') expect(reject).toHaveBeenCalledWith('SESSION_CLOSED', expect.any(String));
        }
      } finally {
        await getRunner().disposeAllSessions();
        delete runtime.claimQueuedInput;
        delete runtime.persistQueuedClaim;
        delete runtime.prepareDirectTurn;
        vi.useRealTimers();
      }
    },
  );

  it.each(['preparation', 'acceptance', 'retry delay', 'retry preparation', 'retry acceptance', 'retry continuation', 'stop'] as const)(
    'honors a task pause during %s without duplicating IM dispatch', async phase => {
      vi.useFakeTimers();
      const runtime = readImRuntimePorts();
      const originalPause = runtime.isExecutionPaused;
      const harness = setupSession(async () => ({ accepted: true }));
      const provider = vi.fn();
      const abandon = vi.fn(async () => {});
      const retry = phase.startsWith('retry');
      let paused = phase === 'stop';
      let armed = !retry;
      runtime.isExecutionPaused = id => id === harness.session.id && paused;
      runtime.prepareDirectTurn = async () => {
        if (armed && phase.endsWith('preparation')) paused = true;
        return abandon;
      };
      mocks.persistUserMessage.mockResolvedValue({ clientId: 'paused-input' });
      harness.send.mockImplementation(async (message, options) => {
        await options?.beforeProviderStart?.();
        await options?.onAccepted?.();
        if (armed && (phase.endsWith('acceptance') || phase === 'retry continuation')) paused = true;
        options?.onDispatching?.();
        provider(message);
        return { accepted: true };
      });
      try {
        await runDefaultTurn(vi.fn(), { text: 'pause boundary' });
        if (retry) {
          expect(provider).toHaveBeenCalledOnce();
          armed = true;
          paused = phase === 'retry delay';
          if (phase === 'retry continuation') {
            harness.emit({ type: 'thinking', data: { blockId: 'b1', text: 'working', stage: 'delta' } });
          }
          harness.emit({ type: 'error', data: {
            message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true,
          } });
        }
        await vi.advanceTimersByTimeAsync(4_000);
        expect(paused).toBe(true);
        expect(provider).toHaveBeenCalledTimes(retry ? 1 : 0);
        expect(abandon).toHaveBeenCalledTimes(phase === 'retry delay' || phase === 'stop' ? 0 : 1);
        if (phase === 'stop') {
          expect(await getRunner().stopActiveTurn({ botContextId: 'cli_test_bot', userId: 'ou_user' }))
            .toMatchObject({ droppedQueued: 1 });
        }
        armed = false;
        paused = false;
        await vi.advanceTimersByTimeAsync(4_000);
        expect(provider).toHaveBeenCalledTimes(phase === 'stop' ? 0 : retry ? 2 : 1);
        expect(mocks.persistUserMessage.mock.calls.filter(([input]) => !input.existingClientId && !input.autoResume))
          .toHaveLength(phase === 'stop' ? 0 : 1);
        expect(mocks.persistUserMessage.mock.calls.filter(([input]) => input.autoResume))
          .toHaveLength(phase === 'retry continuation' ? 1 : 0);
      } finally {
        runtime.isExecutionPaused = originalPause;
        delete runtime.prepareDirectTurn;
        await getRunner().disposeAllSessions();
        vi.useRealTimers();
      }
    },
  );

  it('writes a durable marker before dispatching a claimed IM retry', async () => {
    vi.useFakeTimers();
    const runtime = readImRuntimePorts();
    let durable: number | null = null;
    let startedAt = 0;
    const lockPolicies: Array<boolean | undefined> = [];
    runtime.claimQueuedInput = () => () => true;
    const dispatch = vi.fn((time?: number) => { durable = time ?? null; });
    runtime.persistQueuedClaim = () => dispatch;
    runtime.prepareDirectTurn = async (_id, check, markerWritten, failOnWriterLock) => {
      check?.();
      lockPolicies.push(failOnWriterLock);
      startedAt++;
      durable = markerWritten ? null : startedAt;
      markerWritten?.(startedAt);
    };
    const harness = setupSession(async () => ({ accepted: true }));
    const atProvider: Array<number | null> = [];
    harness.send.mockImplementation(async (_message, options) => {
      await options?.afterTurnReserved?.();
      await options?.beforeProviderStart?.();
      await options?.onAccepted?.();
      options?.onDispatching?.();
      atProvider.push(durable);
      return { accepted: true };
    });
    try {
      await runDefaultTurn(vi.fn(), { userMessageId: 'first', text: 'synthetic first' });
      await runDefaultTurn(vi.fn(), { userMessageId: 'queued', text: 'synthetic queued' });
      expect(atProvider).toHaveLength(1);
      harness.emit({ type: 'done', data: {} });
      await vi.advanceTimersByTimeAsync(10);
      expect(atProvider).toHaveLength(2);
      expect(atProvider[1]).toEqual(expect.any(Number));
      harness.emit({ type: 'error', data: { message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true } });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(atProvider).toHaveLength(3);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(atProvider[2]).toEqual(expect.any(Number));
      expect(lockPolicies).toEqual([undefined, undefined, true]);
    } finally {
      await getRunner().disposeAllSessions();
      delete runtime.claimQueuedInput;
      delete runtime.persistQueuedClaim;
      delete runtime.prepareDirectTurn;
      vi.useRealTimers();
    }
  });

  it.each(['provider', 'policy', 'remote-auth'])('switches a claimed queued IM input after a pre-dispatch %s rejection', async failure => {
    vi.useFakeTimers();
    const runtime = readImRuntimePorts();
    runtime.claimQueuedInput = () => () => true;
    const dispatch = vi.fn();
    let claimId = '';
    runtime.persistQueuedClaim = (_sessionId, clientId) => {
      claimId = clientId;
      return dispatch;
    };
    runtime.prepareDirectTurn = async (_id, check, markerWritten) => {
      check?.();
      markerWritten?.(1);
    };
    const first = createSessionHarness(async () => ({ accepted: true }));
    const fallback = createSessionHarness(async () => ({ accepted: true }));
    let active = first.session;
    const maker = { ...createMakerHarness(first.session), getSessionCloseReason: () => 'agent-switch' };
    maker.getSession.mockImplementation(() => active);
    maker.createSession.mockImplementation(async () => active);
    mocks.getMaker.mockReturnValue(maker);
    mocks.persistUserMessage.mockResolvedValue({ clientId: 'queued-row' });
    first.send.mockImplementation(async (_message, options) => {
      await options?.afterTurnReserved?.();
      if (failure === 'policy' && first.send.mock.calls.length > 1) {
        throw new TurnPermissionPolicyUnsupportedError('acp', 'auto');
      }
      await options?.beforeProviderStart?.();
      await options?.onAccepted?.();
      options?.onDispatching?.();
      return first.send.mock.calls.length > 1
        ? { accepted: false, reason: 'provider-rejected-before-dispatch', upstreamStatus: 429 }
        : { accepted: true };
    });
    const tryModelGroupOverloadFallback = vi.fn(async () => {
      active = fallback.session;
      emitMakerEvent({ type: 'session:closed', sessionId: first.session.id, session: first.session, reason: 'agent-switch' });
      return { outcome: 'switched' as const, sourceSwitch: { from: 'Primary', to: 'Backup' } };
    });
    const repo = failure === 'remote-auth' ? {
      ...fakeRepo,
      peekSessionById: async () => active === first.session
        ? { ...oldRouteRow, agentDeviceId: 'peer-mac-mini' } : followRouteRow,
    } : fakeRepo;
    runner = createTurnRunner(fakeAdapter, repo, fakeCards, {
      channelDefaultRoute: failure === 'remote-auth' ? {
        previewSwitchTarget: async () => first.send.mock.calls.length ? followRoute : null,
        syncBeforeWiring: async () => {},
      } : undefined,
      canSwitchAccount: vi.fn(async () => false),
      canUseModelGroupOverloadFallback: vi.fn(async () => true),
      tryModelGroupOverloadFallback,
    });
    const reject = vi.fn((_reason: string, _notice: string) => false);
    try {
      await runDefaultTurn(vi.fn(), { userMessageId: 'first', text: 'synthetic first' });
      if (failure === 'remote-auth') {
        mockFollowProviders();
        mocks.readRemoteProviderRoute.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' }));
      }
      await getRunner().runAgentTurn({
        botContextId: 'cli_test_bot', userId: 'ou_user', attachments: [],
        userMessageId: 'queued', text: 'synthetic queued', onEarlyReject: reject,
        turnPermissionPolicy: failure === 'policy' ? {
          origin: { kind: 'im', channel: 'feishu' }, confirmationSurface: 'channel',
          forceConfirmToolCall: () => true,
        } : undefined,
      });
      first.emit({ type: 'done', data: {} });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(first.send).toHaveBeenCalledTimes(failure === 'remote-auth' ? 1 : 2);
      expect(claimId).toBeTruthy();
      if (failure !== 'provider') {
        const inputs = mocks.persistUserMessage.mock.calls.filter(([input]) => input.text === 'synthetic queued');
        expect(inputs).toEqual([[expect.objectContaining({ existingClientId: claimId, claimIsNew: true })]]);
      }
      expect(tryModelGroupOverloadFallback).toHaveBeenCalledExactlyOnceWith(
        first.session.id,
        expect.objectContaining({ retryClientId: failure === 'provider' ? 'queued-row' : claimId }),
      );
      expect(fallback.send).toHaveBeenCalledTimes(1);
      expect(reject).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      if (failure === 'remote-auth') mocks.readRemoteProviderRoute.mockReset();
      await getRunner().disposeAllSessions();
      delete runtime.claimQueuedInput;
      delete runtime.persistQueuedClaim;
      delete runtime.prepareDirectTurn;
      vi.useRealTimers();
    }
  });

  it.each(['between turns', 'during preparation', 'runtime drain', 'session close', 'claimed close', 'persistence close', 'fallback close', 'refence'])('keeps the queued IM input through maintenance %s', async scenario => {
    const timing = scenario === 'refence' ? 'persistence close' : scenario;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-im-'));
    const receipt = path.join(dir, 'accepted');
    const runtime = readImRuntimePorts();
    const entered = deferred<void>();
    const resume = deferred<void>();
    let epoch = 0;
    let closed = false;
    const claim = () => { const generation = epoch; return () => !closed && generation === epoch; };
    runtime.captureNewInput = () => { const current = claim(); return () => { if (!current()) throw Error('MAINTENANCE_RETRY'); }; };
    runtime.claimQueuedInput = () => closed ? undefined : claim();
    const dispatch = vi.fn();
    runtime.persistQueuedClaim = () => dispatch;
    let preparations = 0;
    runtime.prepareDirectTurn = async (_id, check, markerWritten) => {
      if (++preparations === 2 && timing === 'during preparation') { entered.resolve(); await resume.promise; }
      check?.();
      markerWritten?.(1234);
    };
    let failPreparation = false;
    if (timing === 'fallback close') runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      prepareUnhealthySession: async () => { if (failPreparation) throw Error('401: invalid api key'); },
      canUseModelGroupOverloadFallback: async () => { entered.resolve(); await resume.promise; return false; },
    });
    let savedId: string | undefined;
    const rejectedClaim = vi.fn();
    runtime.rejectClaimedInput = rejectedClaim;
    const h = setupSession(async () => ({ accepted: true }));
    h.send.mockImplementation(async (msg, opts) => {
      await opts?.afterTurnReserved?.();
      await opts?.beforeProviderStart?.();
      await opts?.onAccepted?.();
      opts?.onDispatching?.();
      const origin = opts?.[MAIN_OWNED_SEND_CONTEXT]?.origin;
      const record = [origin?.kind === 'im' ? origin.taskId : null, typeof msg === 'string' ? msg : msg.content];
      fs.appendFileSync(receipt, JSON.stringify(record) + '\n');
      return { accepted: true };
    });
    const accepted = () => fs.readFileSync(receipt, 'utf8').trimEnd().split('\n').map(row => JSON.parse(row));
    const fence = () => { epoch++; closed = true; };
    try {
      const expected = [['original-1', 'first'], ['original-2', 'second']];
      if (timing === 'during preparation') expected.push(['original-3', 'third']);
      const reject = vi.fn((_reason: string, _notice: string) => false);
      const complete = vi.fn();
      for (const [userMessageId, text] of expected) {
        const second = userMessageId === 'original-2';
        await runDefaultTurn(second ? complete : vi.fn(), { userMessageId, text, onEarlyReject: second ? reject : undefined });
      }
      expect(accepted()).toEqual([['original-1', 'first']]);
      const retiring = timing === 'runtime drain' || timing.endsWith('close');
      if (retiring) fence();
      if (timing === 'between turns') { fence(); closed = false; fence(); }
      h.emit({ type: 'done', data: {} });
      if (timing === 'during preparation') { await entered.promise; fence(); resume.resolve(); }
      await vi.advanceTimersByTimeAsync(1_500);
      expect(accepted()).toEqual([['original-1', 'first']]);
      if (retiring) {
        if (timing === 'persistence close' || timing === 'fallback close' || timing === 'claimed close') {
          if (timing === 'persistence close') mocks.persistUserMessage.mockImplementationOnce(async args => {
            savedId = args.existingClientId;
            entered.resolve();
            await resume.promise;
            return null;
          });
          else if (timing === 'fallback close') failPreparation = true;
          else mocks.peekGoalInactiveNote.mockImplementationOnce(async () => { entered.resolve(); await resume.promise; return null; });
          closed = false;
          await vi.advanceTimersByTimeAsync(550);
          await entered.promise;
          if (scenario === 'refence') { fence(); resume.resolve(); await vi.advanceTimersByTimeAsync(1_000); }
        }
        mocks.feishuIm.sendText.mockClear();
        if (timing === 'runtime drain') await getRunner().disposeAllSessions();
        else emitMakerEvent({ type: 'session:closed', sessionId: h.session.id, session: h.session, reason: 'requested' });
        if (timing.endsWith(' close') && timing !== 'session close') {
          expect(reject).toHaveBeenCalledTimes(1);
          expect(rejectedClaim).toHaveBeenCalledTimes(1);
          if (timing === 'persistence close') {
            if (scenario === 'refence') expect(rejectedClaim.mock.calls[0][2]).toBe(1234);
            expect(savedId).toEqual(expect.any(String));
            expect(rejectedClaim.mock.calls[0].slice(0, 2)).toEqual([h.session.id, savedId]);
          }
        }
        resume.resolve();
        const replacement = setupSession(async () => ({ accepted: true }));
        closed = false;
        await vi.advanceTimersByTimeAsync(3_000);
        await getRunner().disposeAllSessions();
        expect(accepted()).toEqual([expected[0]]);
        expect(replacement.send).not.toHaveBeenCalled();
        expect(reject).toHaveBeenCalledTimes(1);
        expect(reject).toHaveBeenCalledWith('SESSION_CLOSED', expect.any(String));
        expect(complete).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.sendText).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.sendText).toHaveBeenCalledWith('ou_user', reject.mock.calls[0][1], expect.objectContaining({ replyToMessageId: 'original-2' }));
        return;
      }
      closed = false;
      await vi.advanceTimersByTimeAsync(1_500);
      h.emit({ type: 'done', data: {} });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(accepted()).toEqual(expected);
      expect(dispatch).toHaveBeenCalledTimes(expected.length - 1);
    } finally {
      resume.resolve(); delete runtime.persistQueuedClaim; delete runtime.rejectClaimedInput; delete runtime.captureNewInput; delete runtime.claimQueuedInput; delete runtime.prepareDirectTurn;
      vi.useRealTimers();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['send lock', 'runtime preparation'] as const)(
    'rejects queued IM input when an intermediate replacement retires during a retry at the %s',
    async breakpoint => {
      vi.useFakeTimers();
      const runtime = readImRuntimePorts();
      runtime.claimQueuedInput = () => () => true;
      runtime.persistQueuedClaim = () => vi.fn();
      runtime.prepareDirectTurn = async (_id, check) => { check?.(); };
      const first = setupSession(async () => ({ accepted: true }));
      const intermediate = createSessionHarness(async () => ({ accepted: true }), first.session.id);
      const replacement = createSessionHarness(async () => ({ accepted: true }), first.session.id);
      const provider: string[] = [];
      replacement.send.mockImplementation(async (message, options) => {
        await options?.afterTurnReserved?.();
        await options?.beforeProviderStart?.();
        await options?.onAccepted?.();
        options?.onDispatching?.();
        provider.push(JSON.stringify(message));
        return { accepted: true };
      });
      const reasons = new Map<Session, string>();
      const maker = {
        ...createMakerHarness(first.session),
        getSessionCloseReason: (session: Session) => reasons.get(session) ?? 'unexpected',
      };
      mocks.getMaker.mockReturnValue(maker);
      const entered = deferred<void>();
      const release = deferred<void>();
      let pendingRetry = false;
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch: async () => {
          if (breakpoint === 'send lock' && pendingRetry) {
            pendingRetry = false; entered.resolve(); await release.promise;
          }
          return () => {};
        },
        prepareUnhealthySession: async () => {
          if (breakpoint === 'runtime preparation' && pendingRetry) {
            pendingRetry = false; entered.resolve(); await release.promise;
          }
          return false;
        },
      });
      const reject = vi.fn((_reason?: string) => true);
      try {
        await runDefaultTurn(vi.fn(), { userMessageId: 'one', text: 'original-first' });
        await runDefaultTurn(vi.fn(), { userMessageId: 'two', text: 'queued-second', onEarlyReject: reject });
        pendingRetry = true;
        first.emit({ type: 'error', data: { message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true } });
        const tick = vi.advanceTimersByTimeAsync(4_000);
        await entered.promise;
        maker.getSession.mockReturnValue(undefined as unknown as Session);
        reasons.set(first.session, 'runtime-refresh');
        emitMakerEvent({ type: 'session:closed', sessionId: first.session.id, session: first.session, reason: 'runtime-refresh' });
        maker.getSession.mockReturnValue(intermediate.session);
        emitMakerEvent({ type: 'session:created', session: intermediate.session });
        maker.getSession.mockReturnValue(undefined as unknown as Session);
        reasons.set(intermediate.session, 'requested');
        emitMakerEvent({ type: 'session:closed', sessionId: first.session.id, session: intermediate.session, reason: 'requested' });
        maker.getSession.mockReturnValue(replacement.session);
        emitMakerEvent({ type: 'session:created', session: replacement.session });
        release.resolve();
        await tick;
        replacement.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(2_500);
        expect(provider.some(entry => entry.includes('queued-second'))).toBe(false);
        expect(reject).toHaveBeenCalledTimes(1);
      } finally {
        release.resolve();
        await getRunner().disposeAllSessions();
        delete runtime.claimQueuedInput;
        delete runtime.persistQueuedClaim;
        delete runtime.prepareDirectTurn;
        vi.useRealTimers();
      }
    },
  );

  it.each([[false, ['second', 'third']], [true, ['second']]] as const)(
    'validates a queued tail across controlled replacements (retire recorded replacement: %s)',
    async (retire, expected) => {
      vi.useFakeTimers();
      const runtime = readImRuntimePorts();
      runtime.claimQueuedInput = () => () => true;
      runtime.persistQueuedClaim = () => vi.fn();
      runtime.prepareDirectTurn = async (_id, check) => { check?.(); };
      const first = setupSession(async () => ({ accepted: true }));
      const second = createSessionHarness(async () => ({ accepted: true }), first.session.id);
      const third = createSessionHarness(async () => ({ accepted: true }), first.session.id);
      const maker = { ...createMakerHarness(first.session), getSessionCloseReason: () => 'agent-switch' };
      mocks.getMaker.mockReturnValue(maker);
      const seen: string[] = [];
      const reject = vi.fn((_reason?: string) => true);
      let next: SessionHarness | undefined;
      let live = first;
      for (const [instance, name] of [[second, 'second'], [third, 'third']] as const) {
        instance.send.mockImplementation(async (_message, options) => {
          await options?.afterTurnReserved?.();
          await options?.beforeProviderStart?.();
          await options?.onAccepted?.();
          options?.onDispatching?.();
          seen.push(name);
          return { accepted: true };
        });
      }
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch: async () => {
          if (next) {
            const previous = live;
            live = next;
            next = undefined;
            maker.getSession.mockReturnValue(undefined as unknown as Session);
            emitMakerEvent({ type: 'session:closed', sessionId: previous.session.id, session: previous.session, reason: 'agent-switch' });
            maker.getSession.mockReturnValue(live.session);
            emitMakerEvent({ type: 'session:created', session: live.session });
          }
          return () => {};
        },
      });
      try {
        for (const text of ['one', 'two', 'three']) {
          await runDefaultTurn(vi.fn(), { userMessageId: text, text, onEarlyReject: reject });
        }
        next = second;
        first.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(1_500);
        if (retire) {
          maker.getSession.mockReturnValue(undefined as unknown as Session);
          emitMakerEvent({ type: 'session:closed', sessionId: second.session.id, session: second.session, reason: 'requested' });
          maker.getSession.mockReturnValue(third.session);
          emitMakerEvent({ type: 'session:created', session: third.session });
        } else {
          next = third;
        }
        second.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(1_500);
        expect(seen).toEqual([...expected]);
        expect(reject).toHaveBeenCalledTimes(retire ? 1 : 0);
      } finally {
        await getRunner().disposeAllSessions();
        delete runtime.claimQueuedInput;
        delete runtime.persistQueuedClaim;
        delete runtime.prepareDirectTurn;
        vi.useRealTimers();
      }
    },
  );

  it('stopActiveTurn aborts the running turn and drops queued sends without dispatching them', async () => {
    mocks.feishuIm.reactToMessage.mockImplementation(
      async (messageId: string) => `reaction-${messageId}`,
    );
    const h = setupSession(async () => ({ accepted: true }));
    const firstRouteResolved = vi.fn();
    await runDefaultTurn(vi.fn(), {
      userMessageId: 'msg-first',
      text: 'first user message',
      onRouteResolved: firstRouteResolved,
    });
    const secondRouteResolved = vi.fn();
    await runDefaultTurn(vi.fn(), {
      userMessageId: 'msg-second',
      text: 'second user message',
      onRouteResolved: secondRouteResolved,
    });
    await flushMicrotasks();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(firstRouteResolved).toHaveBeenCalledTimes(1);
    expect(secondRouteResolved).not.toHaveBeenCalled();

    const result = await getRunner().stopActiveTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
    });

    expect(result).toEqual({ stopped: true, droppedQueued: 1 });
    expect(h.abort).toHaveBeenCalledTimes(1);
    await waitForAssertion(() => {
      expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith(
        'msg-second',
        'reaction-msg-second',
      );
    });
    expect(secondRouteResolved).not.toHaveBeenCalled();

    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);
  });

  it('bounds disposal when an expiry fails and another channel update stalls', async () => {
    const stalled = deferred<void>();
    const update = vi.fn()
      .mockRejectedValueOnce(new Error('channel closing'))
      .mockImplementationOnce(() => stalled.promise);
    const card = { body: 'expired', buttons: [] };
    const localRunner = createTurnRunner({
      ...fakeAdapter,
      interactionExpiredNotice: 'expired',
      output: { kind: 'rich-card', im: { ...mocks.feishuIm, updateInteractiveCard: update } as unknown as ChannelIM },
    }, fakeRepo, { ...fakeCards, buildResolvedCard: vi.fn(() => card) } as unknown as ImCardBuilders);
    mocks.rejectAllPending.mockReturnValueOnce([
      { requestId: 'dispose-first', messageId: 'first' },
      { requestId: 'dispose-second', messageId: 'second' },
    ]);
    await localRunner.disposeAllSessions();
    await flushMicrotasks();
    expect(mocks.rejectAllPending).toHaveBeenLastCalledWith('session_disposed', expect.any(Symbol));
    expect(update).toHaveBeenNthCalledWith(1, 'first', card);
    expect(update).toHaveBeenNthCalledWith(2, 'second', card);
    expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('channel closing'));
    stalled.resolve(undefined);
    await flushMicrotasks();
  });

  it('finishes expiry before stopping the transport and allowing a reconnect', async () => {
    const updating = deferred<void>();
    let connected = false;
    const events: string[] = [];
    const update = vi.fn(async () => {
      expect(connected).toBe(true);
      events.push('expiry:start');
      await updating.promise;
      expect(connected).toBe(true);
      events.push('expiry:end');
    });
    const localRunner = createTurnRunner({
      ...fakeAdapter,
      interactionExpiredNotice: 'expired',
      output: { kind: 'rich-card', im: { ...mocks.feishuIm, updateInteractiveCard: update } as unknown as ChannelIM },
    }, fakeRepo, fakeCards);
    const lifecycle = createSerializedConnectionLifecycle({
      startConnection: async () => { connected = true; events.push('connect'); },
      beforeStopConnection: () => localRunner.disposeAllSessions(),
      stopConnection: async () => { connected = false; events.push('disconnect'); },
      onStartError: vi.fn(),
    });
    lifecycle.start();
    await flushMicrotasks();
    mocks.rejectAllPending.mockReturnValueOnce([{ requestId: 'order-expiry', messageId: 'old-card' }]);
    const stopping = lifecycle.stop('logout');
    lifecycle.start();
    await waitForAssertion(() => expect(events).toEqual(['connect', 'expiry:start']));
    updating.resolve(undefined);
    await stopping;
    await waitForAssertion(() => expect(events).toEqual(['connect', 'expiry:start', 'expiry:end', 'disconnect', 'connect']));
    await lifecycle.stop();
  });

  it('skips an expiry still queued behind a patch when disposal times out', async () => {
    vi.useFakeTimers();
    const toggle = deferred<void>();
    const previous = enqueueAskCardPatch('queued-expiry', () => toggle.promise);
    const update = vi.fn(async () => undefined);
    const localRunner = createTurnRunner({
      ...fakeAdapter,
      interactionExpiredNotice: 'expired',
      output: { kind: 'rich-card', im: { ...mocks.feishuIm, updateInteractiveCard: update } as unknown as ChannelIM },
    }, fakeRepo, fakeCards);
    try {
      mocks.rejectAllPending.mockReturnValueOnce([{ requestId: 'queued-expiry', messageId: 'old-card' }]);
      let disposed = false;
      const disposing = localRunner.disposeAllSessions().then(() => { disposed = true; });
      await vi.advanceTimersByTimeAsync(999);
      expect(disposed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await disposing;
      expect(disposed).toBe(true);
      toggle.resolve(undefined);
      await previous;
      await flushMicrotasks();
      expect(update).not.toHaveBeenCalled();
    } finally {
      toggle.resolve(undefined);
      vi.useRealTimers();
    }
  });

  it('retains optional expiry capability and distinct runner identities', async () => {
    const first = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
    const second = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
    mocks.rejectAllPending.mockReturnValueOnce([{ requestId: 'no-expiry', messageId: 'legacy' }]);
    await first.disposeAllSessions();
    await second.disposeAllSessions();
    await flushMicrotasks();
    const calls = mocks.rejectAllPending.mock.calls;
    expect(calls.at(-2)?.[1]).not.toBe(calls.at(-1)?.[1]);
    expect(mocks.feishuIm.updateInteractiveCard).not.toHaveBeenCalled();
  });

  it('disposeAllSessions aborts and awaits an IM-owned in-flight turn', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    const abortGate = deferred<void>();
    h.abort.mockImplementationOnce(async () => abortGate.promise);
    await runDefaultTurn();

    let disposed = false;
    const disposing = runner!.disposeAllSessions().then(() => {
      disposed = true;
    });
    expect(h.abort).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(disposed).toBe(false);

    abortGate.resolve(undefined);
    await disposing;
    expect(disposed).toBe(true);
  });

  it('stopActiveTurn reports idle when nothing is running or queued', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();
    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();

    const result = await getRunner().stopActiveTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
    });

    expect(result).toEqual({ stopped: false, droppedQueued: 0 });
    expect(h.abort).not.toHaveBeenCalled();
  });

  it('stopActiveTurn reports idle when the session was never wired', async () => {
    const h = setupSession(async () => ({ accepted: true }));

    const result = await getRunner().stopActiveTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
    });

    expect(result).toEqual({ stopped: false, droppedQueued: 0 });
    expect(h.abort).not.toHaveBeenCalled();
  });

  it('stopActiveTurn aborts a desktop-originated turn on an attached session (no channel TurnState)', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();
    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();
    h.isTurnRunning.mockReturnValue(true);

    const result = await getRunner().stopActiveTurn({
      botContextId: 'cli_test_bot',
      userId: 'ou_user',
    });

    expect(result).toEqual({ stopped: true, droppedQueued: 0 });
    expect(h.abort).toHaveBeenCalledTimes(1);
  });

  it('allows custom provider IM routes authenticated by custom headers without a saved API key', async () => {
    mocks.listProviders.mockResolvedValue([
      {
        id: 'header-auth',
        name: 'Header Auth',
        source: 'user',
        connected: true,
        agents: ['codex'],
        models: {
          'claude-code': [],
          codex: [{ id: 'meta/llama-4' }],
        },
        routing: {
          codex: {
            upstream: 'https://header-auth.example/v1',
            authStrategy: 'api-key-header',
            headerOverride: { Authorization: 'Bearer static-token' },
          },
        },
      },
    ]);
    mocks.findActiveSession.mockResolvedValue({
      id: 'feishu-session',
      agentKind: 'codex',
      workingDir: 'F:\\XDMaker',
      model: 'meta/llama-4',
      effort: 'high',
      permissionMode: 'auto',
      fastMode: false,
      sdkSessionId: null,
      providerId: 'header-auth',
    });
    const h = setupSession(async () => ({ accepted: true }));

    await runDefaultTurn();

    expect(h.send).toHaveBeenCalledTimes(1);
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalledWith(
      'ou_user',
      ui.agent.apiKeyMissing,
      expect.anything(),
    );
  });

  describe('non-threadScoped generatedTitlePrefix title generation', () => {
    it.each([
      { userId: 'g/200000000000000001/300000000000000001', source: 'Studio #general', expected: 'Discord · Studio #general', generates: false },
      { userId: 'g/200000000000000001/300000000000000001/400000000000000001', source: 'Studio #general › release', expected: 'Discord · Studio #general › release', generates: false },
      { userId: '9876543210', source: null, expected: 'Discord · Generated summary', generates: true },
    ])('preserves Discord source titles while keeping DM summaries ($userId)', async ({ userId, source, expected, generates }) => {
      const discordAdapter = buildDiscordAdapterCore({
        ...mocks.feishuIm,
        describeLane: () => source,
      } as unknown as DiscordIM, fakeAdapter.config, desktopDiscordAdapterPorts);
      const localRunner = createTurnRunner({
        ...discordAdapter,
        sessions: { ...discordAdapter.sessions, ensureWorkingDir: fakeAdapter.sessions.ensureWorkingDir },
      }, fakeRepo, fakeCards);
      let storedTitle = await discordAdapter.sessions.resolveSessionTitle!(userId)
        ?? discordAdapter.sessions.defaultTitle(userId);
      const h = setupSession(async () => ({ accepted: true }));
      const backgroundTasks: Promise<void>[] = [];
      try {
        await mocks.generateAndPersistFbotTitle.withImplementation(async (...args: unknown[]) => {
          storedTitle = `${args[2]}Generated summary`;
          return storedTitle;
        }, async () => {
          const dispatch = await localRunner.dispatchAgentTurn({
            botContextId: 'cli_test_bot', userId, userMessageId: 'first-message',
            text: 'summarize this request', attachments: [], queueMode: 'external',
            beforeProviderStart: async () => {},
            trackBackgroundTask: (operation) => { backgroundTasks.push(operation()); },
          });
          if (dispatch.kind !== 'accepted') throw new Error('expected accepted dispatch');
          await Promise.all(backgroundTasks);
          h.emit({ type: 'done', data: {} });
          await expect(dispatch.terminal).resolves.toMatchObject({ kind: 'done' });
          expect(storedTitle).toBe(expected);
          expect(mocks.generateAndPersistFbotTitle).toHaveBeenCalledTimes(generates ? 1 : 0);
        });
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    function makePrefixedRunner(): ImTurnRunner {
      return createTurnRunner(
        {
          ...fakeAdapter,
          sessions: { ...fakeAdapter.sessions, generatedTitlePrefix: '[飞书·DM] ' },
        },
        fakeRepo,
        fakeCards,
      );
    }

    async function runPrefixedTurn(prefixedRunner: ImTurnRunner): Promise<void> {
      try {
        await prefixedRunner.runAgentTurn({
          botContextId: 'cli_test_bot',
          userId: 'ou_user',
          userMessageId: 'msg-user',
          text: '帮我修个 bug',
          attachments: [],
        });
        await flushMicrotasks();
      } finally {
        await prefixedRunner.disposeAllSessions();
      }
    }

    it('sdkSessionId == null(新上下文)触发 oneshot 起名, 前缀透传', async () => {
      setupSession(async () => ({ accepted: false, reason: 'cancelled-before-dispatch' }));
      await runPrefixedTurn(makePrefixedRunner());

      expect(mocks.generateAndPersistFbotTitle).toHaveBeenCalledWith(
        'feishu-session',
        '帮我修个 bug',
        '[飞书·DM] ',
        '飞书 · u_user',
        undefined,
      );
    });

    it('registers title generation as background work without delaying turn dispatch', async () => {
      const titleGate = deferred<string | null>();
      mocks.generateAndPersistFbotTitle.mockImplementationOnce(async () => titleGate.promise);
      setupSession(async () => ({ accepted: false, reason: 'cancelled-before-dispatch' }));
      const prefixedRunner = makePrefixedRunner();
      const backgroundTasks: Promise<void>[] = [];
      const trackBackgroundTask = vi.fn((operation: () => Promise<void>) => {
        backgroundTasks.push(operation());
      });

      try {
        await prefixedRunner.runAgentTurn({
          botContextId: 'cli_test_bot',
          userId: 'ou_user',
          userMessageId: 'msg-user',
          text: '帮我修个 bug',
          attachments: [],
          trackBackgroundTask,
        });

        expect(trackBackgroundTask).toHaveBeenCalledOnce();
        expect(backgroundTasks).toHaveLength(1);
        titleGate.resolve('[飞书·DM] 修复问题');
        await Promise.all(backgroundTasks);
      } finally {
        await prefixedRunner.disposeAllSessions();
      }
    });

    it('sdkSessionId 非空(上下文进行中)不重复起名', async () => {
      mocks.findActiveSession.mockResolvedValue({
        id: 'feishu-session',
        agentKind: 'claude-code',
        workingDir: 'F:\\XDMaker',
        model: 'claude-opus-4-7',
        effort: 'xhigh',
        permissionMode: 'bypassPermissions',
        fastMode: false,
        sdkSessionId: 'sdk-ctx-1',
        providerId: null,
      });
      setupSession(async () => ({ accepted: false, reason: 'cancelled-before-dispatch' }));
      await runPrefixedTurn(makePrefixedRunner());

      expect(mocks.generateAndPersistFbotTitle).not.toHaveBeenCalled();
    });

    it('渠道未声明 generatedTitlePrefix 时(默认 adapter)不起名', async () => {
      setupSession(async () => ({ accepted: false, reason: 'cancelled-before-dispatch' }));
      await runDefaultTurn();
      await flushMicrotasks();

      expect(mocks.generateAndPersistFbotTitle).not.toHaveBeenCalled();
    });

    it('受保护群的首条消息不拿去起名 —— 标题也是长期记录', async () => {
      const prefixedRunner = makePrefixedRunner();
      setupSession(async () => ({ accepted: false, reason: 'cancelled-before-dispatch' }));
      try {
        await prefixedRunner.runAgentTurn({
          botContextId: 'cli_test_bot',
          userId: 'ou_user',
          userMessageId: 'msg-user',
          text: '帮我修个 bug',
          attachments: [],
          protectedContent: true,
        });
        await flushMicrotasks();
      } finally {
        await prefixedRunner.disposeAllSessions();
      }

      expect(mocks.generateAndPersistFbotTitle).not.toHaveBeenCalled();
    });
  });

  describe('受保护群的触发消息不进会话存档', () => {
    it('protectedContent 的消息不落库, 但照常派发给 agent', async () => {
      const h = setupSession(async () => ({ accepted: true }));
      mocks.persistUserMessage.mockClear();
      await runDefaultTurn(vi.fn(), { protectedContent: true });
      expect(mocks.persistUserMessage).not.toHaveBeenCalled();
      expect(h).toBeTruthy();
      expect(mocks.beginTurnChangeSetAtDispatch).not.toHaveBeenCalled();
    });

    it('未受保护的消息照常落库(既有行为不变)', async () => {
      setupSession(async () => ({ accepted: true }));
      mocks.persistUserMessage.mockClear();
      await runDefaultTurn();
      expect(mocks.persistUserMessage).toHaveBeenCalled();
    });
  });

describe('issue #1558: 回挂目标按逻辑 turn 归属(beginOutboundTurn / endOutboundTurn)', () => {
  const beginOutboundTurn = vi.fn();
  const endOutboundTurn = vi.fn();
  const turnIm = mocks.feishuIm as unknown as Record<string, unknown>;

  beforeEach(() => {
    beginOutboundTurn.mockReset().mockReturnValue('turn-token-1');
    endOutboundTurn.mockReset();
    turnIm.beginOutboundTurn = beginOutboundTurn;
    turnIm.endOutboundTurn = endOutboundTurn;
    mocks.createSession.mockRejectedValue(new Error('unexpected create'));
    mocks.touchUserSent.mockResolvedValue(undefined);
    mocks.persistUserMessage.mockResolvedValue(undefined);
    mocks.persistAssistantMessage.mockResolvedValue(undefined);
    mocks.feishuIm.reactToMessage.mockResolvedValue('reaction-1');
    mocks.feishuIm.removeMessageReaction.mockResolvedValue(undefined);
    mocks.feishuIm.sendText.mockResolvedValue(undefined);
    mocks.feishuIm.sendMarkdownText.mockResolvedValue(undefined);
    mocks.feishuIm.consumePendingOpenerCard.mockResolvedValue(false);
    mocks.feishuIm.getPendingOpenerTrigger.mockReturnValue(undefined);
    mocks.feishuIm.takeNotedFallbackOpenerId.mockReturnValue(undefined);
    mocks.feishuIm.startStreamingText.mockResolvedValue({
      messageId: 'stream-1',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    });
    mocks.takePendingInteractionsForSession.mockReturnValue([]);
    mocks.cancelPending.mockReturnValue(null);
    mocks.checkDestructiveToolCall.mockReturnValue({ destructive: false });
    mocks.materializeLocalMarkdownImages.mockResolvedValue({ absPaths: [], text: '' });
  });

  afterEach(async () => {
    await runner?.disposeAllSessions();
    runner = null;
    delete turnIm.beginOutboundTurn;
    delete turnIm.endOutboundTurn;
  });

  it('派发时领取 turn 令牌, 首段流式带同一令牌, done 收口后恰好释放一次', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    const onTurnComplete = vi.fn();
    await runDefaultTurn(onTurnComplete);
    expect(beginOutboundTurn).toHaveBeenCalledTimes(1);
    expect(beginOutboundTurn).toHaveBeenCalledWith('ou_user', 'msg-user');
    expect(endOutboundTurn).not.toHaveBeenCalled();

    h.emit({ type: 'text', data: { text: 'answer', isFinal: true } });
    await flushMicrotasks();
    expect(mocks.feishuIm.startStreamingText).toHaveBeenCalledWith(
      'ou_user',
      undefined,
      expect.objectContaining({ turn: 'turn-token-1' }),
    );
    expect(endOutboundTurn).not.toHaveBeenCalled();

    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(endOutboundTurn).toHaveBeenCalledTimes(1);
    });
    expect(endOutboundTurn).toHaveBeenCalledWith('turn-token-1');
  });

  it('终态 error 同样释放 turn 令牌', async () => {
    const h = setupSession(async () => ({ accepted: true }));
    const onTurnComplete = vi.fn();
    await runDefaultTurn(onTurnComplete);
    expect(beginOutboundTurn).toHaveBeenCalledTimes(1);

    h.emit({ type: 'error', data: { message: 'terminal failure' } });
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(endOutboundTurn).toHaveBeenCalledTimes(1);
    });
    expect(endOutboundTurn).toHaveBeenCalledWith('turn-token-1');
  });

  it('session 清理时释放仍在途 turn 的令牌, 且不重复释放', async () => {
    setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();
    expect(beginOutboundTurn).toHaveBeenCalledTimes(1);

    await getRunner().disposeAllSessions();
    expect(endOutboundTurn).toHaveBeenCalledTimes(1);
    expect(endOutboundTurn).toHaveBeenCalledWith('turn-token-1');
  });

  it('SESSION_RUNNING 竞态回队重试沿用同一 turn 令牌: 不重复 begin, 终态前不 end', async () => {
    vi.useFakeTimers();
    try {
      const err = new Error('SESSION_RUNNING: race') as Error & { code?: string };
      err.code = 'SESSION_RUNNING';
      const h = setupSession(async () => ({ accepted: true }));
      h.send.mockRejectedValueOnce(err);
      const onTurnComplete = vi.fn();
      await runDefaultTurn(onTurnComplete);
      await flushMicrotasks();
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(beginOutboundTurn).toHaveBeenCalledTimes(1);
      expect(endOutboundTurn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(600);
      expect(h.send).toHaveBeenCalledTimes(2);
      expect(beginOutboundTurn).toHaveBeenCalledTimes(1);
      expect(endOutboundTurn).not.toHaveBeenCalled();

      h.emit({ type: 'text', data: { text: 'answer', isFinal: true } });
      await flushMicrotasks();
      expect(mocks.feishuIm.startStreamingText).toHaveBeenCalledWith(
        'ou_user',
        undefined,
        expect.objectContaining({ turn: 'turn-token-1' }),
      );
      h.emit({ type: 'done', data: {} });
      await vi.runOnlyPendingTimersAsync();
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(endOutboundTurn).toHaveBeenCalledTimes(1);
      expect(endOutboundTurn).toHaveBeenCalledWith('turn-token-1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('渠道不支持 turn 归属时不传令牌, 保持旧行为', async () => {
    delete turnIm.beginOutboundTurn;
    delete turnIm.endOutboundTurn;
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();
    h.emit({ type: 'text', data: { text: 'answer', isFinal: true } });
    await flushMicrotasks();
    const opts = mocks.feishuIm.startStreamingText.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts).toBeDefined();
    expect('turn' in opts).toBe(false);
    h.emit({ type: 'done', data: {} });
  });
});

describe('初始流式输出面创建失败的收口降级(#2164)', () => {
  describe('turn typing indicator lifecycle', () => {
    const SESSION_ID = 'feishu-session';
    const BOT_ID = 'bot-1';
    const USER_ID = 'ou_typing';

    function makeTypingAdapter(withTyping = true) {
      const setTyping = vi.fn(async (_userId: string, _typing: boolean) => undefined);
      const im = withTyping
        ? ({ ...mocks.feishuIm, setTyping } as unknown as ChannelIM)
        : (mocks.feishuIm as unknown as ChannelIM);
      const adapter: ImChannelAdapter = {
        ...fakeAdapter,
        im,
        output: { kind: 'rich-card', im },
      };
      return { adapter, setTyping };
    }

    function makeStreamHandle(messageId: string) {
      return {
        messageId,
        append: vi.fn(),
        replace: vi.fn(),
        finalize: vi.fn(),
        close: vi.fn(),
      };
    }

    it('starts typing before send and stops once on normal completion', async () => {
      const { adapter, setTyping } = makeTypingAdapter();
      mocks.feishuIm.startStreamingText.mockResolvedValue(makeStreamHandle('stream-typing-done'));
      const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
      const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
      try {
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'hello',
          attachments: [],
          userMessageId: 'msg-typing-done',
          onTurnComplete,
        });
        await waitForAssertion(() => expect(harness.send).toHaveBeenCalledTimes(1));
        expect(setTyping.mock.calls).toEqual([[USER_ID, true]]);

        harness.emit({ type: 'text', data: { text: 'done', isFinal: true } });
        harness.emit({ type: 'done', data: {} });
        await waitForAssertion(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false]]);
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('stops typing once when an active turn is cancelled', async () => {
      const { adapter, setTyping } = makeTypingAdapter();
      mocks.feishuIm.startStreamingText.mockResolvedValue(makeStreamHandle('stream-typing-cancel'));
      const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
      const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
      try {
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'cancel me',
          attachments: [],
          userMessageId: 'msg-typing-cancel',
          onTurnComplete,
        });
        await waitForAssertion(() => expect(harness.send).toHaveBeenCalledTimes(1));
        expect(setTyping.mock.calls).toEqual([[USER_ID, true]]);

        const stopRes = await localRunner.stopActiveTurn({ botContextId: BOT_ID, userId: USER_ID });
        expect(stopRes.stopped).toBe(true);
        harness.emit({ type: 'done', data: { cancelled: true } });
        await waitForAssertion(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false]]);
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('stops typing once when send is rejected', async () => {
      const { adapter, setTyping } = makeTypingAdapter();
      const harness = createSessionHarness(async () => ({ accepted: false, reason: 'provider-rejected-before-dispatch' }), SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
      const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
      try {
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'reject me',
          attachments: [],
          userMessageId: 'msg-typing-reject',
          onTurnComplete,
        });
        await waitForAssertion(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false]]);
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('stops typing once when send throws ImAccountScopeClosedError', async () => {
      const { adapter, setTyping } = makeTypingAdapter();
      const harness = createSessionHarness(async () => {
        throw new typingAccountBoundary.ImAccountScopeClosedError();
      }, SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
      const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
      try {
        await expect(localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'account closed',
          attachments: [],
          userMessageId: 'msg-typing-account-closed',
        })).rejects.toThrow(typingAccountBoundary.ImAccountScopeClosedError);
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false]]);
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('stops typing while waiting for overload retry, restarts on retry, and stops on completion', async () => {
      vi.useFakeTimers();
      try {
        const { adapter, setTyping } = makeTypingAdapter();
        mocks.feishuIm.startStreamingText.mockResolvedValue(makeStreamHandle('stream-typing-overload'));
        const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
        mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
        const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards, {
          canSwitchAccount: vi.fn(async () => true),
          prepareUnhealthySession: vi.fn(async () => undefined),
        });
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'retry me',
          attachments: [],
          userMessageId: 'msg-typing-overload',
          onTurnComplete,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(setTyping.mock.calls).toEqual([[USER_ID, true]]);

        harness.emit({ type: 'text', data: { text: 'partial', isFinal: false } });
        harness.emit({
          type: 'error',
          data: {
            message: 'Selected model is at capacity. Please try a different model.',
            reason: 'upstream-overload',
            isTerminal: true,
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(onTurnComplete).not.toHaveBeenCalled();
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false]]);

        await vi.advanceTimersByTimeAsync(1_600);
        expect(harness.send).toHaveBeenCalledTimes(2);
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false], [USER_ID, true]]);

        harness.emit({ type: 'text', data: { text: 'recovered', isFinal: true } });
        harness.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(0);
        expect(onTurnComplete).toHaveBeenCalledTimes(1);
        expect(setTyping.mock.calls).toEqual([
          [USER_ID, true],
          [USER_ID, false],
          [USER_ID, true],
          [USER_ID, false],
        ]);
        await localRunner.disposeAllSessions();
      } finally {
        vi.useRealTimers();
      }
    });

    it('stops a settled queued claim before its delayed send finishes', async () => {
      vi.useFakeTimers();
      const runtime = readImRuntimePorts();
      runtime.claimQueuedInput = () => () => true;
      runtime.persistQueuedClaim = () => vi.fn();
      runtime.prepareDirectTurn = async (_id, check) => { check?.(); };
      runtime.rejectClaimedInput = vi.fn();
      const entered = deferred<void>();
      const resume = deferred<void>();
      const { adapter, setTyping } = makeTypingAdapter();
      const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
      const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
      try {
        await localRunner.runAgentTurn({ botContextId: BOT_ID, userId: USER_ID, text: 'first', attachments: [], userMessageId: 'typing-first' });
        await localRunner.runAgentTurn({ botContextId: BOT_ID, userId: USER_ID, text: 'second', attachments: [], userMessageId: 'typing-second' });
        mocks.persistUserMessage.mockImplementationOnce(async () => { entered.resolve(); await resume.promise; return null; });
        harness.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(2_000);
        await entered.promise;
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false], [USER_ID, true]]);
        emitMakerEvent({ type: 'session:closed', sessionId: harness.session.id, session: harness.session, reason: 'requested' });
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false], [USER_ID, true], [USER_ID, false]]);
        resume.resolve();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(setTyping.mock.calls).toHaveLength(4);
        const next = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
        mocks.getMaker.mockReturnValue(createMakerHarness(next.session));
        await localRunner.runAgentTurn({ botContextId: BOT_ID, userId: USER_ID, text: 'next', attachments: [], userMessageId: 'typing-next' });
        await vi.advanceTimersByTimeAsync(0);
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false], [USER_ID, true], [USER_ID, false], [USER_ID, true]]);
        next.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(0);
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false], [USER_ID, true], [USER_ID, false], [USER_ID, true], [USER_ID, false]]);
      } finally {
        resume.resolve();
        await localRunner.disposeAllSessions();
        delete runtime.claimQueuedInput;
        delete runtime.persistQueuedClaim;
        delete runtime.prepareDirectTurn;
        delete runtime.rejectClaimedInput;
        vi.useRealTimers();
      }
    });

    it('does not restart typing if retry auto-review options cannot be read', async () => {
      vi.useFakeTimers();
      let failOptions = false;
      let optionFailures = 0;
      const scope: ChannelToolScope = {
        channel: 'discord', botId: BOT_ID, laneUserId: USER_ID, chatId: USER_ID, chatKind: 'direct', companion: false,
        get requesterIsOwner() {
          if (failOptions && new Error().stack?.includes('buildImAutoReviewSendOptionsImpl')) {
            optionFailures++;
            throw new Error('synthetic');
          }
          return true;
        },
      };
      const { adapter, setTyping } = makeTypingAdapter();
      const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
      const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => true),
        prepareUnhealthySession: vi.fn(async () => undefined),
      });
      try {
        await localRunner.runAgentTurn({ botContextId: BOT_ID, userId: USER_ID, text: 'retry', attachments: [], userMessageId: 'typing-option-failure', channelToolScope: scope });
        await vi.advanceTimersByTimeAsync(0);
        harness.emit({ type: 'error', data: { message: 'Selected model is at capacity. Please try a different model.',
          reason: 'upstream-overload', isTerminal: true } });
        await vi.advanceTimersByTimeAsync(0);
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false]]);
        failOptions = true;
        await vi.advanceTimersByTimeAsync(1_600);
        expect(optionFailures).toBe(1);
        expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false]]);
        expect(harness.send).toHaveBeenCalledTimes(1);
      } finally {
        await localRunner.disposeAllSessions();
        vi.useRealTimers();
      }
    });

    it('stops typing once on session cleanup while a turn is active', async () => {
      const { adapter, setTyping } = makeTypingAdapter();
      mocks.feishuIm.startStreamingText.mockResolvedValue(makeStreamHandle('stream-typing-cleanup'));
      const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
      const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
      await localRunner.runAgentTurn({
        botContextId: BOT_ID,
        userId: USER_ID,
        text: 'cleanup me',
        attachments: [],
        userMessageId: 'msg-typing-cleanup',
      });
      await waitForAssertion(() => expect(harness.send).toHaveBeenCalledTimes(1));
      expect(setTyping.mock.calls).toEqual([[USER_ID, true]]);

      await localRunner.disposeAllSessions();
      expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false]]);
    });

    it('stops typing once when clearPendingSends drops a requeued turn', async () => {
      const { adapter, setTyping } = makeTypingAdapter();
      const busyErr = Object.assign(new Error('SESSION_RUNNING'), { code: 'SESSION_RUNNING' });
      const harness = createSessionHarness(async () => {
        throw busyErr;
      }, SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
      const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
      await localRunner.runAgentTurn({
        botContextId: BOT_ID,
        userId: USER_ID,
        text: 'requeue me',
        attachments: [],
        userMessageId: 'msg-typing-requeue',
      });
      await waitForAssertion(() => expect(harness.send).toHaveBeenCalledTimes(1));
      expect(setTyping.mock.calls).toEqual([[USER_ID, true]]);

      await localRunner.disposeAllSessions();
      expect(setTyping.mock.calls).toEqual([[USER_ID, true], [USER_ID, false]]);
    });

    it('works unchanged when im has no setTyping', async () => {
      const { adapter } = makeTypingAdapter(false);
      expect('setTyping' in adapter.im).toBe(false);
      mocks.feishuIm.startStreamingText.mockResolvedValue(makeStreamHandle('stream-no-typing'));
      const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
      const localRunner = createTurnRunner(adapter, fakeRepo, fakeCards);
      try {
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'no typing',
          attachments: [],
          userMessageId: 'msg-no-typing',
          onTurnComplete,
        });
        await waitForAssertion(() => expect(harness.send).toHaveBeenCalledTimes(1));
        harness.emit({ type: 'text', data: { text: 'ok', isFinal: true } });
        harness.emit({ type: 'done', data: {} });
        await waitForAssertion(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
      } finally {
        await localRunner.disposeAllSessions();
      }
    });
  });

  it('settles an invalidated error without claiming the next identity opener and drains queued work', async () => {
    const start = deferred<void>();
    const nextHandle = { messageId: 'stream-next', append: vi.fn(), replace: vi.fn(), finalize: vi.fn(), close: vi.fn() };
    mocks.feishuIm.startStreamingText.mockResolvedValue(nextHandle).mockImplementationOnce(async () => {
      await start.promise;
      throw Object.assign(new Error('discord owner changed'), { code: 'IM_OUTPUT_INVALIDATED' });
    });
    mocks.resolveXdtImageUrl.mockReturnValue({ absPath: '/media/generated.png' });
    const h = setupSession(async () => ({ accepted: true }));
    const firstComplete = vi.fn();
    const dispatch = await getRunner().dispatchAgentTurn({
      botContextId: 'cli_test_bot', userId: 'ou_user', userMessageId: 'old-identity',
      text: 'request', attachments: [], queueMode: 'external',
      beforeProviderStart: async () => {}, onTurnComplete: firstComplete,
    });
    if (dispatch.kind !== 'accepted') throw new Error('expected accepted dispatch');
    h.emit({ type: 'tool_result_full', data: { fullText: '{"xdt_image_url":"xdt-image://generated.png"}' } });
    h.emit({ type: 'text', data: { text: 'old identity answer', isFinal: true } });
    const nextComplete = vi.fn();
    await runDefaultTurn(nextComplete, { userMessageId: 'next-identity', text: 'next request' });
    expect(h.send).toHaveBeenCalledOnce();
    mocks.feishuIm.sendText.mockClear();
    mocks.feishuIm.sendFile.mockClear();
    mocks.feishuIm.consumePendingOpenerCard.mockClear();
    mocks.feishuIm.takeNotedFallbackOpenerId.mockClear();
    mocks.feishuIm.getPendingOpenerTrigger.mockReturnValue('next-identity');
    mocks.feishuIm.takeNotedFallbackOpenerId.mockReturnValue('next-opener');

    h.emit({ type: 'error', data: { message: 'provider failed', isTerminal: true } });
    start.resolve();
    await expect(dispatch.terminal).resolves.toMatchObject({ kind: 'error' });
    await waitForAssertion(() => expect(h.send).toHaveBeenCalledTimes(2));

    expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendFile).not.toHaveBeenCalled();
    expect(mocks.feishuIm.consumePendingOpenerCard).not.toHaveBeenCalled();
    expect(mocks.feishuIm.takeNotedFallbackOpenerId).not.toHaveBeenCalled();
    expect(firstComplete).toHaveBeenCalledOnce();
    expect(nextComplete).not.toHaveBeenCalled();

    h.emit({ type: 'text', data: { text: 'next identity answer', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await waitForAssertion(() => {
      expect(nextComplete).toHaveBeenCalledOnce();
      expect(nextHandle.finalize.mock.calls[0]?.[0]).toBe('next identity answer');
    });
  });

  it('keeps error fallback after an ordinary stream creation failure', async () => {
    mocks.feishuIm.startStreamingText.mockRejectedValueOnce(new Error('card create denied'));
    const h = setupSession(async () => ({ accepted: true }));
    const dispatch = await getRunner().dispatchAgentTurn({
      botContextId: 'cli_test_bot', userId: 'ou_user', userMessageId: 'msg-error',
      text: 'request', attachments: [], queueMode: 'external',
      beforeProviderStart: async () => {},
    });
    if (dispatch.kind !== 'accepted') throw new Error('expected accepted dispatch');
    h.emit({ type: 'text', data: { text: 'partial answer' } });
    h.emit({ type: 'error', data: { message: 'provider failed', isTerminal: true } });
    await expect(dispatch.terminal).resolves.toMatchObject({ kind: 'error' });
    expect(mocks.feishuIm.sendText).toHaveBeenCalledExactlyOnceWith(
      'ou_user', expect.stringMatching(/❌ 错误：.*provider failed/), { threadTs: undefined },
    );
  });

  it('settles an invalidated output without retrying text or media under a new identity', async () => {
    mocks.feishuIm.startStreamingText.mockRejectedValue(
      Object.assign(new Error('discord owner changed'), { code: 'IM_OUTPUT_INVALIDATED' }),
    );
    mocks.resolveXdtImageUrl.mockReturnValue({ absPath: '/media/generated.png' });
    const h = setupSession(async () => ({ accepted: true }));
    const onTurnComplete = vi.fn();
    const result = await getRunner().dispatchAgentTurn({
      botContextId: 'cli_test_bot', userId: 'ou_user', userMessageId: 'old-identity',
      text: 'request', attachments: [], queueMode: 'external',
      beforeProviderStart: async () => {}, onTurnComplete,
    });
    expect(result.kind).toBe('accepted');
    mocks.feishuIm.sendText.mockClear();
    mocks.feishuIm.sendFile.mockClear();
    h.emit({ type: 'tool_result_full', data: { fullText: '{"xdt_image_url":"xdt-image://generated.png"}' } });
    h.emit({ type: 'text', data: { text: 'old identity answer', isFinal: true } });
    h.emit({ type: 'done', data: {} });
    if (result.kind === 'accepted') await result.terminal;

    expect(mocks.feishuIm.startStreamingText).toHaveBeenCalledOnce();
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
    expect(mocks.feishuIm.sendFile).not.toHaveBeenCalled();
    expect(onTurnComplete).toHaveBeenCalledOnce();
  });

  it.each(['', 'image ready'])('keeps generated media when stream creation fails (body=%s)', async (body) => {
    mocks.feishuIm.startStreamingText.mockRejectedValue(new Error('card create denied'));
    mocks.resolveXdtImageUrl.mockReturnValue({ absPath: '/media/generated.png' });
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();
    mocks.feishuIm.sendText.mockClear();
    h.emit({ type: 'tool_result_full', data: { fullText: '{"xdt_image_url":"xdt-image://generated.png"}' } });
    if (body) h.emit({ type: 'text', data: { text: body, isFinal: true } });
    h.emit({ type: 'done', data: {} });
    await flushMicrotasks();
    await waitForAssertion(() => expect(mocks.feishuIm.sendFile).toHaveBeenCalledExactlyOnceWith(
      'ou_user', '/media/generated.png', undefined, { threadTs: undefined },
    ));
    if (body) expect(mocks.feishuIm.sendText).toHaveBeenCalledWith('ou_user', body, { threadTs: undefined });
    else expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
  });

  it('startStreamingText 拒绝 + 短文本:正文经 sendText 一次性送达,turn 正常完成', async () => {
    mocks.feishuIm.startStreamingText.mockRejectedValue(new Error('card create denied'));
    const h = setupSession(async () => ({ accepted: true }));
    const onTurnComplete = vi.fn();
    await runDefaultTurn(onTurnComplete);
    h.emit({ type: 'text', data: { text: 'recovered answer', isFinal: true }, source: 'claude-code' });
    await flushMicrotasks();
    h.emit({ type: 'done', data: {}, source: 'claude-code' });
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
        'ou_user',
        'recovered answer',
        expect.anything(),
      );
    });
    const fallbackSends = mocks.feishuIm.sendText.mock.calls.filter(
      (call) => call[1] === 'recovered answer',
    );
    expect(fallbackSends).toHaveLength(1);
  });

  it('拒绝后多个连续 text delta:不重复调用 startStreamingText,降级仍只发一次', async () => {
    mocks.feishuIm.startStreamingText.mockRejectedValue(new Error('card create denied'));
    const h = setupSession(async () => ({ accepted: true }));
    const onTurnComplete = vi.fn();
    await runDefaultTurn(onTurnComplete);
    h.emit({ type: 'text', data: { text: 'part-1 ' }, source: 'claude-code' });
    await flushMicrotasks();
    h.emit({ type: 'text', data: { text: 'part-2 ' }, source: 'claude-code' });
    await flushMicrotasks();
    h.emit({ type: 'text', data: { text: 'part-3' }, source: 'claude-code' });
    await flushMicrotasks();
    h.emit({ type: 'done', data: {}, source: 'claude-code' });
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
        'ou_user',
        'part-1 part-2 part-3',
        expect.anything(),
      );
    });
    expect(mocks.feishuIm.startStreamingText).toHaveBeenCalledTimes(1);
    const fallbackSends = mocks.feishuIm.sendText.mock.calls.filter(
      (call) => call[1] === 'part-1 part-2 part-3',
    );
    expect(fallbackSends).toHaveLength(1);
  });

  it('拒绝 + 降级发送也失败:completion / 收口仍各执行一次,不阻塞', async () => {
    mocks.feishuIm.startStreamingText.mockRejectedValue(new Error('card create denied'));
    mocks.feishuIm.sendText.mockRejectedValue(new Error('plain send down'));
    const h = setupSession(async () => ({ accepted: true }));
    const onTurnComplete = vi.fn();
    await runDefaultTurn(onTurnComplete);
    h.emit({ type: 'text', data: { text: 'never delivered', isFinal: true }, source: 'claude-code' });
    await flushMicrotasks();
    h.emit({ type: 'done', data: {}, source: 'claude-code' });
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
    });
  });

  it('正常建卡成功:finalize 收口,不触发纯文本降级', async () => {
    const streamingHandle = {
      messageId: 'stream-ok',
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(),
      close: vi.fn(),
    };
    mocks.feishuIm.startStreamingText.mockResolvedValue(streamingHandle);
    const h = setupSession(async () => ({ accepted: true }));
    const onTurnComplete = vi.fn();
    await runDefaultTurn(onTurnComplete);
    h.emit({ type: 'text', data: { text: 'streamed fine', isFinal: true }, source: 'claude-code' });
    await flushMicrotasks();
    h.emit({ type: 'done', data: {}, source: 'claude-code' });
    await waitForAssertion(() => {
      expect(streamingHandle.finalize).toHaveBeenCalledTimes(1);
    });
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalledWith(
      'ou_user',
      'streamed fine',
      expect.anything(),
    );
  });

  it('空正文 + 建卡失败: 不补发占位提示', async () => {
    mocks.feishuIm.startStreamingText.mockRejectedValue(new Error('card create denied'));
    const h = setupSession(async () => ({ accepted: true }));
    const onTurnComplete = vi.fn();
    await runDefaultTurn(onTurnComplete);
    h.emit({
      type: 'tool_use',
      data: { name: 'Bash', input: { command: 'ls' } },
      source: 'claude-code',
    });
    await flushMicrotasks();
    h.emit({ type: 'done', data: {}, source: 'claude-code' });
    await waitForAssertion(() => {
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
    });
  });

  it('无文本输出清理本轮 opener，不另发兜底', async () => {
    mocks.feishuIm.startStreamingText.mockRejectedValue(new Error('card create denied'));
    mocks.feishuIm.getPendingOpenerTrigger.mockReturnValue('msg-user');
    mocks.feishuIm.consumePendingOpenerCard.mockResolvedValue(false);
    mocks.feishuIm.takeNotedFallbackOpenerId.mockReturnValue('om_deferred');
    const h = setupSession(async () => ({ accepted: true }));
    const onTurnComplete = vi.fn();
    await runDefaultTurn(onTurnComplete);
    h.emit({
      type: 'tool_use',
      data: { name: 'Bash', input: { command: 'ls' } },
      source: 'claude-code',
    });
    await flushMicrotasks();
    h.emit({ type: 'done', data: {}, source: 'claude-code' });
    await waitForAssertion(() => {
      expect(mocks.feishuIm.consumePendingOpenerCard).toHaveBeenCalledWith('ou_user', '');
      expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
    });
  });

  it('错误收口兜底发送认领暂存 opener', async () => {
    mocks.feishuIm.getPendingOpenerTrigger.mockReturnValue('msg-user');
    mocks.feishuIm.consumePendingOpenerCard.mockResolvedValue(false);
    mocks.feishuIm.takeNotedFallbackOpenerId.mockReturnValue('om_deferred');
    const h = setupSession(async () => ({ accepted: true }));
    await runDefaultTurn();
    h.emit({ type: 'error', data: { message: 'boom', isTerminal: true } });
    await waitForAssertion(() => {
      expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(
        'ou_user',
        expect.stringMatching(/❌ 错误：.*boom/),
        expect.objectContaining({ fallbackOpenerId: 'om_deferred' }),
      );
    });
  });

  it('首个文本前 error 就地消费 pending opener, 同话题下一轮无文本不会误认领', async () => {
    mocks.feishuIm.getPendingOpenerTrigger.mockReturnValue('msg-user');
    mocks.feishuIm.consumePendingOpenerCard.mockResolvedValueOnce(true);
    const h = setupSession(async () => ({ accepted: true }));
    const onTurnA = vi.fn();
    await runDefaultTurn(onTurnA);
    h.emit({ type: 'error', data: { message: 'boom', isTerminal: true } });
    await waitForAssertion(() => {
      expect(onTurnA).toHaveBeenCalledTimes(1);
      expect(mocks.feishuIm.consumePendingOpenerCard).toHaveBeenCalledWith(
        'ou_user',
        expect.stringMatching(/❌ 错误：.*boom/),
      );
    });
    expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();

    mocks.feishuIm.getPendingOpenerTrigger.mockReturnValue(undefined);
    const onTurnB = vi.fn();
    await runDefaultTurn(onTurnB, { userMessageId: 'msg-user-2', text: 'followup' });
    h.emit({ type: 'done', data: {}, source: 'claude-code' });
    await waitForAssertion(() => {
      expect(onTurnB).toHaveBeenCalledTimes(1);
      expect(mocks.feishuIm.consumePendingOpenerCard).toHaveBeenCalledTimes(1);
      expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
    });
  });
});
  describe('channel default route follow', () => {
    function coldMakerHarness(session: Session, order: string[]) {
      let wired = false;
      return {
        getSession: vi.fn(() => (wired ? session : undefined)),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        createSession: vi.fn(async () => {
          order.push('wire');
          wired = true;
          return session;
        }),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
          };
        }),
      };
    }

    function providersWith(models: string[]) {
      return [
        {
          id: 'xd',
          name: 'XD',
          source: 'builtin',
          connected: true,
          agents: ['claude-code', 'codex'],
          models: { 'claude-code': models.map((id) => ({ id })), codex: [] },
          routing: {
            'claude-code': { upstream: 'https://gateway.example', authStrategy: 'gateway-key' },
            codex: { upstream: 'https://gateway.example/v1', authStrategy: 'gateway-key' },
          },
        },
      ];
    }

    it('follows the new default before wiring a cold channel task', async () => {
      mocks.listProviders.mockResolvedValue(providersWith(['claude-opus-4-7', 'claude-opus-4-8']));
      const order: string[] = [];
      const h = createSessionHarness(async () => ({ accepted: true }), 'feishu-session');
      const maker = coldMakerHarness(h.session, order);
      mocks.getMaker.mockReturnValue(maker);
      mocks.peekSessionById.mockResolvedValue({
        id: 'feishu-session',
        agentKind: 'claude-code',
        workingDir: 'F:\\XDMaker',
        model: 'claude-opus-4-8',
        effort: 'high',
        permissionMode: 'bypassPermissions',
        fastMode: false,
        sdkSessionId: null,
        providerId: null,
      });
      let vendorOptionsDuringSync: Record<string, unknown> | undefined;
      let localRunner!: ImTurnRunner;
      const channelDefaultRoute = {
        previewSwitchTarget: vi.fn(async () => ({
          agentKind: 'claude-code' as const,
          model: 'claude-opus-4-8',
          providerId: null,
          effort: 'high',
        })),
        syncBeforeWiring: vi.fn(async () => {
          order.push('sync');
          vendorOptionsDuringSync = localRunner.vendorOptionsForSession('feishu-session');
        }),
      };
      const acquirePendingAgentSwitch = vi.fn(async () => vi.fn());
      localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch,
        channelDefaultRoute,
      });
      try {
        await localRunner.runAgentTurn({
          botContextId: 'cli_test_bot',
          userId: 'ou_user',
          userMessageId: 'msg-follow-cold',
          text: 'hello',
          attachments: [],
        });

        expect(channelDefaultRoute.previewSwitchTarget).toHaveBeenCalledWith('feishu-session');
        expect(order).toEqual(['sync', 'wire']);
        expect(vendorOptionsDuringSync).toEqual({ feishuChatId: 'ou_user', source: 'feishu' });
        expect(maker.createSession).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'feishu-session', model: 'claude-opus-4-8', effort: 'high' }),
        );
        expect(acquirePendingAgentSwitch).toHaveBeenCalledWith('feishu-session', {
          channelOwned: true,
        });
        expect(localRunner.vendorOptionsForSession('feishu-session')).toEqual({
          feishuChatId: 'ou_user',
          source: 'feishu',
        });
      } finally {
        localRunner.disposeAllSessions();
      }
    });

    it('wires the current route when no follow switch is due', async () => {
      const order: string[] = [];
      const h = createSessionHarness(async () => ({ accepted: true }), 'feishu-session');
      const maker = coldMakerHarness(h.session, order);
      mocks.getMaker.mockReturnValue(maker);
      const channelDefaultRoute = {
        previewSwitchTarget: vi.fn(async () => null),
        syncBeforeWiring: vi.fn(async () => undefined),
      };
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch: vi.fn(async () => vi.fn()),
        channelDefaultRoute,
      });
      try {
        await localRunner.runAgentTurn({
          botContextId: 'cli_test_bot',
          userId: 'ou_user',
          userMessageId: 'msg-follow-none',
          text: 'hello',
          attachments: [],
        });

        expect(channelDefaultRoute.syncBeforeWiring).not.toHaveBeenCalled();
        expect(maker.createSession).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'feishu-session', model: 'claude-opus-4-7' }),
        );
      } finally {
        localRunner.disposeAllSessions();
      }
    });

    it('checks auth against the followed route when the old default is unusable', async () => {
      mocks.listProviders.mockResolvedValue(providersWith(['claude-opus-4-7', 'claude-opus-4-8']));
      mocks.findActiveSession.mockResolvedValue({
        id: 'feishu-session',
        agentKind: 'claude-code',
        workingDir: 'F:\\XDMaker',
        model: 'claude-opus-4-7',
        effort: 'xhigh',
        permissionMode: 'bypassPermissions',
        fastMode: false,
        sdkSessionId: null,
        providerId: 'disconnected-provider',
      });
      mocks.peekSessionById.mockResolvedValue({
        id: 'feishu-session',
        agentKind: 'claude-code',
        workingDir: 'F:\\XDMaker',
        model: 'claude-opus-4-8',
        effort: 'high',
        permissionMode: 'bypassPermissions',
        fastMode: false,
        sdkSessionId: null,
        providerId: 'xd',
      });
      const order: string[] = [];
      const h = createSessionHarness(async () => ({ accepted: true }), 'feishu-session');
      const maker = coldMakerHarness(h.session, order);
      mocks.getMaker.mockReturnValue(maker);
      const channelDefaultRoute = {
        previewSwitchTarget: vi.fn(async () => ({
          agentKind: 'claude-code' as const,
          model: 'claude-opus-4-8',
          providerId: 'xd',
          effort: 'high',
        })),
        syncBeforeWiring: vi.fn(async () => undefined),
      };
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch: vi.fn(async () => vi.fn()),
        channelDefaultRoute,
      });
      try {
        await localRunner.runAgentTurn({
          botContextId: 'cli_test_bot',
          userId: 'ou_user',
          userMessageId: 'msg-follow-auth',
          text: 'hello',
          attachments: [],
        });

        expect(channelDefaultRoute.syncBeforeWiring).toHaveBeenCalledWith('feishu-session');
        expect(maker.createSession).toHaveBeenCalledWith(
          expect.objectContaining({ model: 'claude-opus-4-8', providerId: 'xd' }),
        );
        expect(h.send).toHaveBeenCalled();
      } finally {
        localRunner.disposeAllSessions();
      }
    });

    it('never follows channel defaults on a /ctr attached desktop task', async () => {
      const h = setupAttachedSession(async () => ({ accepted: true }));
      const channelDefaultRoute = {
        previewSwitchTarget: vi.fn(async () => null),
        syncBeforeWiring: vi.fn(async () => undefined),
      };
      const acquirePendingAgentSwitch = vi.fn(async () => vi.fn());
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch,
        channelDefaultRoute,
      });
      try {
        await localRunner.runAgentTurn({
          botContextId: 'cli_test_bot',
          userId: 'ou_user',
          userMessageId: 'msg-follow-attached',
          text: 'hello',
          attachments: [],
        });

        expect(h.send).toHaveBeenCalled();
        expect(channelDefaultRoute.previewSwitchTarget).not.toHaveBeenCalled();
        expect(acquirePendingAgentSwitch).toHaveBeenCalledWith('desktop-attached-session', {
          channelOwned: false,
        });
        expect(localRunner.vendorOptionsForSession('desktop-attached-session')).toBeUndefined();
      } finally {
        localRunner.disposeAllSessions();
      }
    });
  });

  describe('session runtime liveness (#9636)', () => {
    const SESSION_ID = 'feishu-session';

    it.each(['closing-cleanup', 'error-cleanup', 'startup'] as const)(
      'classifies runtime preparation failure safely (%s)', async (mode) => {
        let canClose = mode === 'startup';
        const ended = deferred<void>();
        const send = vi.fn(async () => undefined);
        const handle = {
          id: 'diagnostic-thread', agentKind: 'claude-code', model: 'm', send,
          close: vi.fn(async () => {
            if (!canClose) throw new Error('PROMPT_SECRET /private/runtime');
            ended.resolve();
          }),
          isTurnRunning: () => false, setInteractionResolver() {},
          async *events() { await ended.promise; yield* [] as AgentEvent[]; },
        } as unknown as AgentSessionHandle;
        const startSession = vi.fn(async () => handle);
        const agent = { kind: 'claude-code', capabilities: {}, startSession } as unknown as BaseAgent;
        const storage = {
          get: vi.fn(async () => null),
          create: vi.fn(async meta => ({ ...meta, createdAt: 1, updatedAt: 1 })),
          update: vi.fn(async () => {}), list: vi.fn(async () => []), delete: vi.fn(async () => {}),
        } as unknown as SessionStorage;
        const logger = { ...mocks.logger, trace() {}, fatal() {}, child() { return this; } };
        const maker = new Maker({ agents: { 'claude-code': agent }, storage, logger });
        const session = await maker.createSession({ id: SESSION_ID, agentKind: 'claude-code', workingDir: '/repo', model: 'm' });
        mocks.getMaker.mockReturnValue(maker);
        const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          acquirePendingAgentSwitch: vi.fn(async () => () => {}),
        });
        localRunner.attachSessionOutput(session, 'ou_user');
        const statusProbe = mode === 'closing-cleanup' ? null
          : vi.spyOn(session, 'getStatus').mockReturnValue('error');
        try {
          if (mode === 'closing-cleanup') await expect(session.close()).rejects.toThrow('PROMPT_SECRET');
          if (mode === 'startup') {
            startSession.mockRejectedValueOnce(Object.assign(new Error('PROMPT_SECRET /private/startup'), { code: 'PRECONDITION_FAILED' }));
          }
          await localRunner.runAgentTurn({ botContextId: 'cli_test_bot', userId: 'ou_user',
            userMessageId: 'diagnostic-failure', text: 'hello', attachments: [] });
          const code = mode === 'startup' ? 'PRECONDITION_FAILED' : 'SESSION_CLEANUP_PENDING';
          const source = mode === 'startup' ? 'session.prepare' : 'session-cleanup';
          expectSafeSendOutcomeLog({ source, reason: code });
          expect(send).not.toHaveBeenCalled();
          expect(startSession).toHaveBeenCalledTimes(mode === 'startup' ? 2 : 1);
          if (mode !== 'startup') expect(maker.getSession(SESSION_ID)).toBe(session);
          const failure = mocks.logger.error.mock.calls.find(call => call[0] === 'feishu session send failed before dispatch');
          expect(failure?.[1]).toMatchObject({ source, reason: code, error: { errorCode: code, safeMessage: code } });
          expect(JSON.stringify(failure)).not.toContain('PROMPT_SECRET');
          const expectedMessage = mode === 'startup' ? expect.stringContaining(code) : `❌ 启动 Agent 失败：${code}`;
          expect(mocks.feishuIm.sendText.mock.calls.map(call => String(call[1]))).toContainEqual(expectedMessage);
          expect(JSON.stringify(mocks.feishuIm.sendText.mock.calls)).not.toContain('PROMPT_SECRET');
        } finally {
          statusProbe?.mockRestore();
          canClose = true;
          await localRunner.disposeAllSessions();
          await maker.closeSession(SESSION_ID);
        }
      },
    );

    function createLivenessSetup(options: { channel?: ImChannelAdapter['channel']; onRebuild?: (previous: Session) => void | Promise<void> } = {}) {
      const previous = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      const replacement = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      let live: Session | undefined = previous.session;
      const maker = {
        getSession: vi.fn(() => live),
        createSession: vi.fn(async () => {
          if (maker.createSession.mock.calls.length === 1) {
            live = previous.session;
          } else {
            if (maker.createSession.mock.calls.length === 2) {
              await options.onRebuild?.(previous.session);
            }
            live = replacement.session;
          }
          return live;
        }),
        closeSessionIfCurrent: vi.fn(async (session: Session) => {
          if (live !== session) return;
          await session.close();
          if (live === session) live = undefined;
        }),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
          };
        }),
      };
      mocks.getMaker.mockReturnValue(maker);
      const localRunner = createTurnRunner({ ...fakeAdapter, channel: options.channel ?? fakeAdapter.channel }, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch: vi.fn(async () => () => {}),
      });
      const onTurnComplete = vi.fn();
      const runTurn = () => localRunner.runAgentTurn({
        botContextId: 'cli_test_bot',
        userId: 'ou_user',
        userMessageId: 'msg-liveness',
        text: 'hello',
        attachments: [],
        onTurnComplete,
      });
      return { previous, replacement, maker, localRunner, runTurn, onTurnComplete,
        setLive: (session: Session | undefined) => { live = session; } };
    }

    it('keeps a coded runtime failure diagnosable instead of collapsing it to "Error"', async () => {
      const h = setupSession(async () => {
        throw Object.assign(new Error(`Session ${SESSION_ID} is closing`), {
          code: 'SESSION_CLOSING',
        });
      });

      await runDefaultTurn();
      await flushMicrotasks();

      expectSafeSendOutcomeLog({ source: 'session.send', reason: 'SESSION_CLOSING' });
      const failureLog = mocks.logger.error.mock.calls.find(
        (call) => call[0] === 'feishu session send failed before dispatch',
      );
      expect((failureLog?.[1] as { error?: unknown }).error).toEqual({
        errorName: 'Error',
        errorCode: 'SESSION_CLOSING',
        safeMessage: 'SESSION_CLOSING',
      });
      expect(mocks.feishuIm.sendText.mock.calls.map((call) => String(call[1]))).toEqual([
        '❌ 启动 Agent 失败：SESSION_CLOSING',
      ]);
      expect(h.send).toHaveBeenCalledTimes(1);
    });

    it('recovers a Telegram DM on the next message after subscription reauthorization', async () => {
      let credential = 'fake-expired';
      let replacementCredential = '';
      const h = createLivenessSetup({ channel: 'telegram', onRebuild: () => { replacementCredential = credential; } });
      const row = { ...(await mocks.findActiveSession()), providerId: 'openai', model: 'chatgpt/gpt-6-astra', agentKind: 'codex' };
      const { setSessionProvider, clearSessionProvider } = await import('../../../maker-host/session-provider-store');
      setSessionProvider(SESSION_ID, 'openai');
      mocks.findActiveSession.mockResolvedValue(row);
      mocks.desktopSessionRows.mockResolvedValue([{ ...row, status: 'active' }]);
      mocks.listProviders.mockResolvedValue([{ id: 'openai', name: 'OpenAI', connected: true, source: 'builtin',
        agents: ['codex'], models: { codex: [{ id: row.model }] }, routing: { codex: { authStrategy: 'oauth-passthrough' } } }]);
      const send = (text: string) => h.localRunner.runAgentTurn({ botContextId: 'bot', userId: '1234',
        userMessageId: text, text, attachments: [] });
      try {
        await send('first');
        await send('queued');
        h.previous.emit({ type: 'error', data: { message: 'HTTP 401 unauthorized_unknown: Could not parse your authentication token.', isTerminal: true } });
        await waitForAssertion(() => expect(JSON.stringify(mocks.feishuIm.sendText.mock.calls)).toContain('OpenAI'));
        expect(h.maker.closeSessionIfCurrent).toHaveBeenCalledWith(h.previous.session, 'runtime-refresh', { afterCurrentTurn: true });
        expect(h.previous.send).toHaveBeenCalledTimes(1);
        expect(h.replacement.send).not.toHaveBeenCalled();
        credential = 'fake-reconnected';
        await send('next');
        await waitForAssertion(() => expect(h.replacement.send).toHaveBeenCalledTimes(1));
        expect(replacementCredential).toBe(credential);
        h.replacement.emit({ type: 'done', data: {} });
        await waitForAssertion(() => expect(h.replacement.send).toHaveBeenCalledTimes(2));
        expect(h.replacement.send.mock.calls.map(([message]) => message)).toEqual([
          { type: 'user', content: 'queued' }, { type: 'user', content: 'next' },
        ]);
        expect(h.previous.send).toHaveBeenCalledTimes(1);
      } finally {
        await h.localRunner.disposeAllSessions();
        clearSessionProvider(SESSION_ID);
      }
    });

    it('rebuilds a runtime that already started closing instead of failing the message', async () => {
      const { previous, replacement, maker, localRunner, runTurn } = createLivenessSetup();
      previous.hasStartedClosing.mockReturnValue(true);
      try {
        await runTurn();
        await flushMicrotasks();

        expect(mocks.logger.info).toHaveBeenCalledWith(
          expect.stringContaining('rebuilding closing runtime before send'),
        );
        expect(previous.send).not.toHaveBeenCalled();
        expect(replacement.send).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
        expect(maker.createSession).toHaveBeenCalledTimes(2);
      } finally {
        localRunner.disposeAllSessions();
      }
    });

    it('rebuilds a runtime left in the error state by a failed close', async () => {
      const { previous, replacement, localRunner, runTurn } = createLivenessSetup();
      previous.getStatus.mockReturnValue('error');
      previous.hasStartedClosing.mockReturnValue(true);
      try {
        await runTurn();
        await flushMicrotasks();

        expect(mocks.logger.info).toHaveBeenCalledWith(
          expect.stringContaining('rebuilding status=error runtime before send'),
        );
        expect(previous.send).not.toHaveBeenCalled();
        expect(replacement.send).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
      } finally {
        localRunner.disposeAllSessions();
      }
    });

    it.each(['unexpected', 'requested', 'agent-switch'] as const)('keeps the turn alive across the replaced runtime close (%s)', async (reason) => {
      let closedDuringRebuild = false;
      const { previous, replacement, localRunner, runTurn, onTurnComplete } = createLivenessSetup({
        onRebuild: (replaced) => {
          closedDuringRebuild = true;
          emitMakerEvent({
            type: 'session:closed',
            sessionId: SESSION_ID,
            session: replaced,
            reason,
          } as MakerEvent);
        },
      });
      previous.hasStartedClosing.mockReturnValue(true);
      try {
        await runTurn();
        await flushMicrotasks();

        expect(closedDuringRebuild).toBe(true);
        expect(previous.send).not.toHaveBeenCalled();
        expect(replacement.send).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();

        await waitForAssertion(() => expect(replacement.session).toBeDefined());
        replacement.emit({ type: 'text', data: { text: '重建后的回答', isFinal: true } });
        replacement.emit({ type: 'done', data: {} });
        await flushMicrotasks();

        expect(onTurnComplete).toHaveBeenCalledTimes(1);
      } finally {
        localRunner.disposeAllSessions();
      }
    });

    it.each([['archived', false], ['deleted', false], ['missing', false],
      ['archived', true], ['deleted', true], ['missing', true]] as const)(
      'rejects a task made %s while rebuilding its runtime (close failure=%s)', async (status, closeFails) => {
      const { previous, replacement, maker, localRunner, runTurn } = createLivenessSetup();
      previous.hasStartedClosing.mockReturnValue(true);
      const activeRow = {
        id: SESSION_ID,
        status: 'active',
        agentKind: 'claude-code',
        workingDir: 'F:\\XDMaker',
        model: 'claude-opus-4-7',
        effort: 'xhigh',
        permissionMode: 'bypassPermissions',
        fastMode: false,
        sdkSessionId: null,
        providerId: null,
      };
      mocks.desktopSessionRows
        .mockReturnValueOnce([{ ...activeRow }])
        .mockReturnValueOnce(status === 'missing' ? [] : [{ ...activeRow, status }]);
      if (closeFails) vi.mocked(replacement.session.close).mockRejectedValueOnce(new Error('PROMPT_SECRET /private/cleanup'));
      try {
        await runTurn();
        await flushMicrotasks();

        expect(replacement.send).not.toHaveBeenCalled();
        expect(maker.closeSessionIfCurrent).toHaveBeenCalledWith(replacement.session);
        expect(replacement.session.close).toHaveBeenCalledOnce();
        expect(maker.getSession()).toBe(closeFails ? replacement.session : undefined);
        expect(localRunner.getMakerSessionById(SESSION_ID)).toBeNull();
        expect(previous.listenerCount()).toBe(0);
        expect(replacement.listenerCount()).toBe(0);
        expect(mocks.logger.info).toHaveBeenCalledWith(
          expect.stringContaining('rebuilding closing runtime before send'),
        );
        expect(mocks.feishuIm.sendText.mock.calls.map((call) => String(call[1]))).toContain(
          `❌ 启动 Agent 失败：${closeFails ? 'SESSION_CLEANUP_PENDING' : 'SESSION_CLOSED'}`,
        );
        if (closeFails) expectSafeSendOutcomeLog({ source: 'session-cleanup', reason: 'SESSION_CLEANUP_PENDING' });
        expect(JSON.stringify(mocks.feishuIm.sendText.mock.calls)).not.toContain('PROMPT_SECRET');
      } finally {
        localRunner.disposeAllSessions();
      }
    });

    it('does not rebind after disposal while rebuilding and can wire again without duplicate observers', async () => {
      const { previous, replacement, localRunner, runTurn, onTurnComplete } = createLivenessSetup({
        onRebuild: async () => { await localRunner.disposeAllSessions(); },
      });
      previous.hasStartedClosing.mockReturnValue(true);
      try {
        await runTurn();
        expect(replacement.send).not.toHaveBeenCalled();
        expect(replacement.listenerCount()).toBe(0);
        expect(mocks.wireSessionToIpcExternal).not.toHaveBeenCalledWith(replacement.session);
        expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
        expect(onTurnComplete).toHaveBeenCalledOnce();

        onTurnComplete.mockClear();
        await runTurn();
        expect(replacement.send).toHaveBeenCalledOnce();
        expect(replacement.listenerCount()).toBe(1);
        replacement.emit({ type: 'text', data: { text: 'after rewire', isFinal: true } });
        replacement.emit({ type: 'done', data: {} });
        await flushMicrotasks();
        expect(onTurnComplete).toHaveBeenCalledOnce();
      } finally {
        await localRunner.disposeAllSessions();
      }
      expect(replacement.listenerCount()).toBe(0);
    });

    it.each([false, true])('retires the late replacement after single-task disposal during rebuilding (close failure=%s)', async (closeFails) => {
      const { previous, replacement, maker, localRunner, runTurn } = createLivenessSetup({
        onRebuild: async () => { await localRunner.disposeOneSession(SESSION_ID); },
      });
      previous.hasStartedClosing.mockReturnValue(true);
      if (closeFails) vi.mocked(replacement.session.close).mockRejectedValueOnce(new Error('PROMPT_SECRET /private/cleanup'));
      try {
        await runTurn();
        expect(previous.session.close).toHaveBeenCalledOnce();
        expect(maker.closeSessionIfCurrent).toHaveBeenCalledWith(replacement.session);
        expect(replacement.session.close).toHaveBeenCalledOnce();
        expect(maker.getSession()).toBe(closeFails ? replacement.session : undefined);
        expect(localRunner.getMakerSessionById(SESSION_ID)).toBeNull();
        expect(replacement.send).not.toHaveBeenCalled();
        expect(replacement.listenerCount()).toBe(0);
        expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
        if (closeFails) expect(mocks.logger.warn).toHaveBeenCalledWith(
          'session cleanup pending after cancelled dispatch',
          expect.objectContaining({ source: 'session-cleanup', reason: 'SESSION_CLEANUP_PENDING' }),
        );
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it.each([false, true])('does not send after an explicit stop during runtime rebuilding (preparation failure=%s)', async (preparationFails) => {
      const { previous, replacement, localRunner, runTurn } = createLivenessSetup({
        onRebuild: async () => {
          expect(await localRunner.stopActiveTurn({ botContextId: 'cli_test_bot', userId: 'ou_user' }))
            .toMatchObject({ stopped: true });
          if (preparationFails) throw new SessionCreationCleanupPendingError({ cause: new Error('PROMPT_SECRET /private/stopped') });
        },
      });
      previous.hasStartedClosing.mockReturnValue(true);
      try {
        await runTurn();
        expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
        expect(previous.send).not.toHaveBeenCalled();
        expect(replacement.send).not.toHaveBeenCalled();
        expect(previous.abort).toHaveBeenCalledOnce();
      } finally {
        localRunner.disposeAllSessions();
      }
    });

    it('drains a new message queued after Stop when old preparation fails', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const entered = deferred<void>();
      const failPreparation = deferred<void>();
      const { previous, replacement, localRunner, runTurn } = createLivenessSetup({
        onRebuild: async () => {
          entered.resolve();
          await failPreparation.promise;
          throw new SessionCreationCleanupPendingError();
        },
      });
      previous.hasStartedClosing.mockReturnValue(true);
      try {
        const first = runTurn();
        await entered.promise;
        await localRunner.stopActiveTurn({ botContextId: 'cli_test_bot', userId: 'ou_user' });
        await runTurn();
        failPreparation.resolve();
        await first;
        await vi.advanceTimersByTimeAsync(600);
        await flushMicrotasks();
        expect(replacement.send).toHaveBeenCalledOnce();
        expect(previous.send).not.toHaveBeenCalled();
        expect(mocks.feishuIm.sendText.mock.calls.map(call => String(call[1])).join(' '))
          .not.toContain('启动 Agent 失败');
      } finally {
        await localRunner.disposeAllSessions();
        vi.useRealTimers();
      }
    });

    it('preserves queued input when old close finishes after cleanup pending', async () => {
      const entered = deferred<void>();
      const timeout = deferred<void>();
      const noticeEntered = deferred<void>();
      const noticeDone = deferred<void>();
      const { previous, replacement, localRunner, runTurn } = createLivenessSetup({
        onRebuild: async () => { entered.resolve(); await timeout.promise; throw new SessionCreationCleanupPendingError(); },
      });
      previous.hasStartedClosing.mockReturnValue(true);
      mocks.feishuIm.sendText.mockImplementationOnce(async () => { noticeEntered.resolve(); await noticeDone.promise; });
      try {
        const first = runTurn();
        await entered.promise;
        await runTurn();
        timeout.resolve();
        await noticeEntered.promise;
        emitMakerEvent({ type: 'session:closed', sessionId: SESSION_ID,
          session: previous.session, reason: 'requested' } as MakerEvent);
        noticeDone.resolve();
        await first;
        await waitForAssertion(() => expect(replacement.send).toHaveBeenCalledOnce());
      } finally {
        noticeDone.resolve();
        await localRunner.disposeAllSessions();
      }
    });

    it('waits for disposed preparation retirement before wiring a successor', async () => {
      const entered = deferred<void>();
      const release = deferred<void>();
      const { previous, replacement, maker, localRunner, runTurn, setLive } = createLivenessSetup({
        onRebuild: async () => { entered.resolve(); await release.promise; },
      });
      const successor = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      previous.hasStartedClosing.mockReturnValue(true);
      const originalCreate = maker.createSession.getMockImplementation()!;
      maker.createSession.mockImplementation(async () => {
        if (maker.createSession.mock.calls.length <= 2) return originalCreate();
        setLive(successor.session);
        return successor.session;
      });
      mocks.peekSessionById.mockResolvedValue({ id: SESSION_ID, agentKind: 'claude-code',
        workingDir: '/new-project', model: 'claude-opus-4-7', effort: 'xhigh', permissionMode: 'bypassPermissions',
        fastMode: false, sdkSessionId: null, providerId: null });
      try {
        const first = runTurn();
        await entered.promise;
        await localRunner.disposeOneSession(SESSION_ID);
        const second = runTurn();
        for (let i = 0; i < 30; i++) await Promise.resolve();
        const createsBeforeRetirement = maker.createSession.mock.calls.length;
        release.resolve();
        await Promise.all([first, second]);
        expect(createsBeforeRetirement).toBe(2);
        expect(replacement.session.close).toHaveBeenCalledOnce();
        expect(successor.session.close).not.toHaveBeenCalled();
        expect(successor.send).toHaveBeenCalledOnce();
        expect(maker.getSession()).toBe(successor.session);
      } finally {
        release.resolve();
        await localRunner.disposeAllSessions();
      }
    });

    it('does not retire a replacement explicitly adopted by a successor state', async () => {
      const { previous, replacement, maker, localRunner, runTurn } = createLivenessSetup({
        onRebuild: async () => {
          await localRunner.disposeOneSession(SESSION_ID);
          localRunner.attachSessionOutput(replacement.session, 'ou_user');
        },
      });
      previous.hasStartedClosing.mockReturnValue(true);
      try {
        await runTurn();
        expect(replacement.session.close).not.toHaveBeenCalled();
        expect(localRunner.getMakerSessionById(SESSION_ID)).toBe(replacement.session);
        await runTurn();
        expect(maker.getSession()).toBe(replacement.session);
        expect(replacement.send).toHaveBeenCalledOnce();
        expect(replacement.listenerCount()).toBe(1);
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('keeps a healthy runtime and does not rebuild on every message', async () => {
      const { previous, replacement, maker, localRunner, runTurn } = createLivenessSetup();
      try {
        await runTurn();
        await flushMicrotasks();

        expect(previous.send).toHaveBeenCalledTimes(1);
        expect(replacement.send).not.toHaveBeenCalled();
        expect(maker.createSession).toHaveBeenCalledTimes(1);
        expect(mocks.logger.info).not.toHaveBeenCalledWith(
          expect.stringContaining('runtime before send'),
        );
      } finally {
        localRunner.disposeAllSessions();
      }
    });
  });

  describe('personal IM upstream-overload auto-retry and account switch', () => {
    const SESSION_ID = 'feishu-session';
    const BOT_ID = 'bot-1';
    const USER_ID = 'ou_user';

    it('retries with account switch and continuation prompt after mid-turn upstream-overload', async () => {
      vi.useFakeTimers();
      try {
        const handle = {
          messageId: 'stream-overload-retry',
          append: vi.fn(),
          replace: vi.fn(),
          finalize: vi.fn(),
          close: vi.fn(),
        };
        mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
        const sentMessages: unknown[] = [];
        const harness = createSessionHarness(async (msg) => {
          sentMessages.push(msg);
          return { accepted: true };
        }, SESSION_ID);
        mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
        const canSwitchAccount = vi.fn(async () => true);
        const prepareUnhealthySession = vi.fn(async () => undefined);
        const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          canSwitchAccount,
          prepareUnhealthySession,
        });
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '帮我分析问题',
          attachments: [],
          userMessageId: 'msg-ov-1',
          onTurnComplete,
        });
        await vi.advanceTimersByTimeAsync(0);

        harness.emit({ type: 'text', data: { text: '初步检查中', isFinal: false } });
        harness.emit({
          type: 'error',
          data: {
            message: 'Selected model is at capacity. Please try a different model.',
            reason: 'upstream-overload',
            isTerminal: true,
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(onTurnComplete).not.toHaveBeenCalled();
        expect(handle.finalize).not.toHaveBeenCalled();
        expect(canSwitchAccount).toHaveBeenCalledWith(SESSION_ID);

        await vi.advanceTimersByTimeAsync(1_600);
        expect(prepareUnhealthySession).toHaveBeenCalledTimes(2);
        expect(sentMessages).toHaveLength(2);
        expect(String((sentMessages[1] as { content: unknown }).content)).toContain('[UI_ACTION_TRIGGER]');
        expect(handle.replace.mock.calls.some(([body]) => String(body).includes('模型服务繁忙，正在自动重试（1/4）'))).toBe(true);

        harness.emit({ type: 'text', data: { text: '切号后已完成分析。', isFinal: true } });
        harness.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(0);

        expect(onTurnComplete).toHaveBeenCalledTimes(1);
        expect(handle.finalize).toHaveBeenCalledTimes(1);
        expect(String(handle.finalize.mock.calls[0][0])).toContain('切号后已完成分析。');
        await localRunner.disposeAllSessions();
      } finally {
        vi.useRealTimers();
      }
    });

    it('cancels a pending overload retry immediately on !stop without re-dispatching', async () => {
      vi.useFakeTimers();
      try {
        const handle = {
          messageId: 'stream-overload-stop',
          append: vi.fn(),
          replace: vi.fn(),
          finalize: vi.fn(),
          close: vi.fn(),
        };
        mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
        const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
        mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
        const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          canSwitchAccount: vi.fn(async () => true),
        });
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '帮我查一下',
          attachments: [],
          userMessageId: 'msg-ov-stop',
          onTurnComplete,
        });
        await vi.advanceTimersByTimeAsync(0);

        harness.emit({ type: 'text', data: { text: '部分输出', isFinal: false } });
        harness.emit({
          type: 'error',
          data: {
            message: 'Selected model is at capacity.',
            reason: 'upstream-overload',
            isTerminal: true,
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(harness.send).toHaveBeenCalledTimes(1);

        const stopRes = await localRunner.stopActiveTurn({ botContextId: BOT_ID, userId: USER_ID });
        expect(stopRes.stopped).toBe(true);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(harness.send).toHaveBeenCalledTimes(1);
        expect(onTurnComplete).toHaveBeenCalledTimes(1);
        await localRunner.disposeAllSessions();
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores trailing done emitted after a terminal overload error and completes via retry', async () => {
      vi.useFakeTimers();
      try {
        const handle = {
          messageId: 'stream-overload-trailing-done',
          append: vi.fn(),
          replace: vi.fn(),
          finalize: vi.fn(),
          close: vi.fn(),
        };
        mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
        const sentMessages: unknown[] = [];
        const harness = createSessionHarness(async (msg) => {
          sentMessages.push(msg);
          return { accepted: true };
        }, SESSION_ID);
        mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
        const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          canSwitchAccount: vi.fn(async () => true),
          prepareUnhealthySession: vi.fn(async () => undefined),
        });
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '排查任务',
          attachments: [],
          userMessageId: 'msg-ov-trailing',
          onTurnComplete,
        });
        await vi.advanceTimersByTimeAsync(0);

        harness.emit({ type: 'text', data: { text: '半截回答', isFinal: false } });
        harness.emit({
          type: 'error',
          data: {
            message: 'Selected model is at capacity.',
            reason: 'upstream-overload',
            isTerminal: true,
          },
        });
        harness.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(0);

        expect(onTurnComplete).not.toHaveBeenCalled();
        expect(handle.finalize).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1_600);
        expect(sentMessages).toHaveLength(2);
        expect(String((sentMessages[1] as { content: unknown }).content)).toContain('[UI_ACTION_TRIGGER]');

        harness.emit({ type: 'text', data: { text: '重试完成完整回答', isFinal: true } });
        harness.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(0);

        expect(onTurnComplete).toHaveBeenCalledTimes(1);
        expect(handle.finalize).toHaveBeenCalledTimes(1);
        expect(String(handle.finalize.mock.calls[0][0])).toContain('重试完成完整回答');
        await localRunner.disposeAllSessions();
      } finally {
        vi.useRealTimers();
      }
    });

    it('treats thinking-only output as hadOutput and preserves channelToolScope.inputClientId across retry', async () => {
      vi.useFakeTimers();
      try {
        const handle = {
          messageId: 'stream-overload-thinking',
          append: vi.fn(),
          replace: vi.fn(),
          finalize: vi.fn(),
          close: vi.fn(),
        };
        mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
        mocks.persistUserMessage
          .mockResolvedValueOnce({ clientId: 'orig-client-id' })
          .mockResolvedValueOnce({ clientId: 'resume-client-id' });
        const sentMessages: unknown[] = [];
        const harness = createSessionHarness(async (msg) => {
          sentMessages.push(msg);
          return { accepted: true };
        }, SESSION_ID);
        mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
        const channelToolScope: ChannelToolScope = {
          channel: 'discord',
          botId: BOT_ID,
          chatId: USER_ID,
          laneUserId: USER_ID,
          chatKind: 'group',
          companion: true,
          requesterIsOwner: true,
        };
        const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          canSwitchAccount: vi.fn(async () => true),
          prepareUnhealthySession: vi.fn(async () => undefined),
        });
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '带思考的提问',
          attachments: [],
          userMessageId: 'msg-ov-thinking',
          channelToolScope,
          onTurnComplete,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(channelToolScope.inputClientId).toBe('orig-client-id');

        harness.emit({ type: 'thinking', data: { blockId: 'b1', text: '正在分析依赖图', stage: 'delta' } });
        harness.emit({
          type: 'error',
          data: {
            message: 'Selected model is at capacity.',
            reason: 'upstream-overload',
            isTerminal: true,
          },
        });
        await vi.advanceTimersByTimeAsync(1_600);

        expect(sentMessages).toHaveLength(2);
        expect(String((sentMessages[1] as { content: unknown }).content)).toContain('[UI_ACTION_TRIGGER]');
        expect(String((sentMessages[1] as { content: unknown }).content)).not.toContain('带思考的提问');
        expect(channelToolScope.inputClientId).toBe('orig-client-id');

        harness.emit({ type: 'text', data: { text: '分析完成', isFinal: true } });
        harness.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(0);
        expect(onTurnComplete).toHaveBeenCalledTimes(1);
        await localRunner.disposeAllSessions();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([true, false])('restores owner Auto Review history and stamps persistence only when requesterIsOwner=%s', async (requesterIsOwner) => {
      const priorHistory = [
        {
          clientId: 'prev-owner-1',
          role: 'user',
          createdAt: 1,
          content: '帮我给 Ricky 发飞书消息',
          agentMeta: { autoReviewUserText: '帮我给 Ricky 发飞书消息', delivery: 'turn' },
        },
      ];
      const restoreBinding = bindImRuntimeFixture({
        maker: getMaker,
        createSession: options => getMaker().createSession(options),
        sessionControl: control,
        listProviders: mocks.listProviders,
        persistUserMessage,
        readAutoReviewHistory: async () => priorHistory,
        readGatewayKey: readXdGatewayApiKey,
        interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
        pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
        resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
      });
      try {
        const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
        mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
        const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          userMessageId: `msg-auto-review-${String(requesterIsOwner)}`,
          text: '发吧',
          attachments: [],
          requesterIsOwner,
        });
        const sendOpts = harness.send.mock.calls[0]?.[1];
        expect(sendOpts).toBeDefined();
        if (requesterIsOwner) {
          expect(vi.mocked(persistUserMessage)).toHaveBeenCalledWith(expect.objectContaining({
            autoReviewOwnerTurn: true,
          }));
          expect(await sendOpts?.resolveAutoReviewUserIntent?.()).toEqual({
            earlierUserMessages: ['帮我给 Ricky 发飞书消息'],
            currentUserMessage: '发吧',
          });
        } else {
          expect(vi.mocked(persistUserMessage)).toHaveBeenCalledWith(expect.not.objectContaining({
            autoReviewOwnerTurn: true,
          }));
          expect(sendOpts?.resolveAutoReviewUserIntent).toBeUndefined();
        }
        harness.emit({ type: 'done', data: {} });
        await localRunner.disposeAllSessions();
      } finally {
        restoreBinding();
        bindImRuntimeFixture({
          maker: getMaker,
          createSession: options => getMaker().createSession(options),
          sessionControl: control,
          listProviders: mocks.listProviders,
          persistUserMessage,
          readGatewayKey: readXdGatewayApiKey,
          interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
          pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
          resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
        });
      }
    });

    it.each(['1', 'true', '{"ok":true}', '[1,2]'])(
      'preserves prior owner intent when IM owner replies with plain-text %j (including persisted-row replay)',
      async (replyText) => {
        const priorHistory: Array<{
          clientId: string;
          role: string;
          createdAt: number;
          content: unknown;
          agentMeta: Record<string, unknown> | null;
        }> = [
          {
            clientId: 'prev-owner-1',
            role: 'user',
            createdAt: 1,
            content: '帮我给 Ricky 发飞书消息，不要发群里',
            agentMeta: { autoReviewUserText: '帮我给 Ricky 发飞书消息，不要发群里', delivery: 'turn' },
          },
          {
            clientId: 'prev-owner-2',
            role: 'user',
            createdAt: 2,
            content: 'true',
            agentMeta: { autoReviewUserText: 'true', delivery: 'turn' },
          },
        ];
        const persistWithHistory = vi.fn(async (args: { text: string; autoReviewOwnerTurn?: boolean }) => {
          const clientId = `persisted-${priorHistory.length + 1}`;
          priorHistory.push({
            clientId,
            role: 'user',
            createdAt: priorHistory.length + 1,
            content: args.text,
            agentMeta: args.autoReviewOwnerTurn ? { autoReviewUserText: args.text, delivery: 'turn' } : null,
          });
          return { clientId };
        });
        const restoreBinding = bindImRuntimeFixture({
          maker: getMaker,
          createSession: options => getMaker().createSession(options),
          sessionControl: control,
          listProviders: mocks.listProviders,
          persistUserMessage: persistWithHistory as never,
          readAutoReviewHistory: async () => priorHistory,
          readGatewayKey: readXdGatewayApiKey,
          interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
          pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
          resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
        });
        try {
          const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
          mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
          const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);
          await localRunner.runAgentTurn({
            botContextId: BOT_ID,
            userId: USER_ID,
            userMessageId: `msg-auto-review-scalar-${replyText}`,
            text: replyText,
            attachments: [],
            requesterIsOwner: true,
          });
          const sendOpts = harness.send.mock.calls[0]?.[1];
          expect(await sendOpts?.resolveAutoReviewUserIntent?.()).toEqual({
            earlierUserMessages: ['帮我给 Ricky 发飞书消息，不要发群里', 'true'],
            currentUserMessage: replyText,
          });
          harness.emit({ type: 'done', data: {} });
          await localRunner.disposeAllSessions();
        } finally {
          restoreBinding();
          bindImRuntimeFixture({
            maker: getMaker,
            createSession: options => getMaker().createSession(options),
            sessionControl: control,
            listProviders: mocks.listProviders,
            persistUserMessage,
            readGatewayKey: readXdGatewayApiKey,
            interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
            pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
            resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
          });
        }
      },
    );

    it('preserves unpersisted protected-turn restrictions on live session and never resurrects pre-gap grants after session replacement', async () => {
      const dbHistory: Array<{
        clientId: string;
        role: string;
        createdAt: number;
        content: unknown;
        agentMeta: Record<string, unknown> | null;
      }> = [
        {
          clientId: 'persisted-1',
          role: 'user',
          createdAt: 1,
          content: '允许发送给 Ricky',
          agentMeta: { autoReviewUserText: '允许发送给 Ricky', delivery: 'turn' },
        },
      ];
      const persistTracking = vi.fn(async (args: { text: string; autoReviewOwnerTurn?: boolean }) => {
        const clientId = `persisted-${dbHistory.length + 1}`;
        dbHistory.push({
          clientId,
          role: 'user',
          createdAt: dbHistory.length + 1,
          content: args.text,
          agentMeta: args.autoReviewOwnerTurn ? { autoReviewUserText: args.text, delivery: 'turn' } : null,
        });
        return { clientId };
      });
      const restoreBinding = bindImRuntimeFixture({
        maker: getMaker,
        createSession: options => getMaker().createSession(options),
        sessionControl: control,
        listProviders: mocks.listProviders,
        persistUserMessage: persistTracking as never,
        readAutoReviewHistory: async () => [...dbHistory],
        readGatewayKey: readXdGatewayApiKey,
        interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
        pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
        resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
      });
      try {
        const harness1 = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
        const harness2 = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
        let activeSession = harness1.session;
        mocks.getMaker.mockReturnValue({
          ...createMakerHarness(harness1.session),
          getSession: vi.fn((id: string) => (id === SESSION_ID ? activeSession : undefined)),
          createSession: vi.fn(async () => activeSession),
        });
        const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards);

        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          userMessageId: 'msg-protected-revoke',
          text: '不要发送，只起草',
          attachments: [],
          requesterIsOwner: true,
          protectedContent: true,
        });
        expect(harness1.send.mock.calls[0]?.[1]?.resolveAutoReviewUserIntent).toBeUndefined();
        expect(persistTracking).not.toHaveBeenCalled();
        harness1.emit({ type: 'done', data: {} });

        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          userMessageId: 'msg-normal-after-protected',
          text: '继续',
          attachments: [],
          requesterIsOwner: true,
        });
        expect(harness1.send.mock.calls[1]?.[1]?.resolveAutoReviewUserIntent).toBeUndefined();
        harness1.emit({ type: 'done', data: {} });

        await localRunner.disposeOneSession(SESSION_ID);
        activeSession = harness2.session;

        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          userMessageId: 'msg-after-replace',
          text: '再帮我看下草稿',
          attachments: [],
          requesterIsOwner: true,
        });
        const afterReplaceOpts = harness2.send.mock.calls[0]?.[1];
        expect(await afterReplaceOpts?.resolveAutoReviewUserIntent?.()).toEqual({
          earlierUserMessages: [],
          currentUserMessage: '再帮我看下草稿',
          historyOmitted: true,
        });
        harness2.emit({ type: 'done', data: {} });

        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          userMessageId: 'msg-after-replace-2',
          text: '好，就这样',
          attachments: [],
          requesterIsOwner: true,
        });
        expect(harness2.send.mock.calls[1]?.[1]?.resolveAutoReviewUserIntent).toBeUndefined();
        harness2.emit({ type: 'done', data: {} });

        await localRunner.disposeAllSessions();
      } finally {
        restoreBinding();
        bindImRuntimeFixture({
          maker: getMaker,
          createSession: options => getMaker().createSession(options),
          sessionControl: control,
          listProviders: mocks.listProviders,
          persistUserMessage,
          readGatewayKey: readXdGatewayApiKey,
          interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
          pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
          resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
        });
      }
    });

    it.each([
      ['overload', { message: 'Selected model is at capacity. Please try a different model.', reason: 'upstream-overload' }],
      ['usage-limit', { sdkError: 'rate_limit', message: "You've hit your 5-hour limit · resets tomorrow" }],
      ['usage-limit', { sdkError: 'rate_limit', message: 'Rate limit exceeded', usageResetAt: 1900000000000 }],
    ] as const)('recovers after %s without duplicating the original input', async (cause, error) => {
      mocks.interruptedTurnsResume.mockReturnValue(false);
      const handle = {
        messageId: 'stream-smart-routing-zero',
        append: vi.fn(),
        replace: vi.fn(),
        finalize: vi.fn(),
        close: vi.fn(),
      };
      mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
      mocks.persistUserMessage.mockResolvedValueOnce({ clientId: 'orig-im-client-id' });
      const callOrder: string[] = [];
      const sentToCodex: unknown[] = [];
      const sentToAcp: unknown[] = [];
      const codexHarness = createSessionHarness(async (msg) => {
        sentToCodex.push(msg);
        return { accepted: true };
      }, SESSION_ID);
      const acpHarness = createSessionHarness(async (msg) => {
        sentToAcp.push(msg);
        return { accepted: true };
      }, SESSION_ID);
      Object.defineProperty(acpHarness.session, 'agentKind', { value: 'acp', configurable: true });
      let liveSession: Session | undefined = codexHarness.session;
      const createSessionCalls: Array<Record<string, unknown>> = [];
      const makerMock = {
        getSession: vi.fn(() => liveSession),
        createSession: vi.fn(async (opts: Record<string, unknown>) => {
          createSessionCalls.push({ ...opts });
          liveSession = createSessionCalls.length === 1 ? codexHarness.session : acpHarness.session;
          return liveSession;
        }),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((candidate) => candidate !== listener);
          };
        }),
      };
      mocks.getMaker.mockReturnValue(makerMock);
      mocks.peekPendingHandoff
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('IM-REPLAY-HANDOFF-NO-DUP');
      const acquirePendingAgentSwitch = vi.fn(async () => {
        callOrder.push('send-lock');
        return () => {};
      });
      const tryModelGroupOverloadFallback = vi.fn(async () => {
        callOrder.push('fallback');
        liveSession = undefined;
        mocks.desktopSessionRows.mockResolvedValue([
          {
            id: SESSION_ID,
            status: 'active',
            agentKind: 'acp',
            workingDir: '/tmp/im-working-dir',
            model: 'claude-opus-5-5',
            effort: 'high',
            permissionMode: 'auto',
            fastMode: false,
            sdkSessionId: null,
            providerId: 'plugin-engine:claude-acp',
            agentDeviceId: null,
            remoteHostId: null,
          },
        ]);
        for (const listener of [...makerEventListeners]) {
          listener({
            type: 'session:closed',
            sessionId: SESSION_ID,
            session: codexHarness.session,
            reason: 'agent-switch',
          } as MakerEvent);
        }
        return {
          outcome: 'switched' as const,
          sourceSwitch: { from: 'gpt-6.2-astra · OpenAI-Codex', to: 'claude-opus-5-5 · Claude' },
        };
      });
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch,
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback,
      });
      const onTurnComplete = vi.fn();
      await localRunner.runAgentTurn({
        botContextId: BOT_ID,
        userId: USER_ID,
        text: '请查运营数据',
        attachments: [],
        userMessageId: 'msg-im-smart-1',
        onTurnComplete,
      });
      expect(mocks.startSessionRuntimeFallbackTurn).toHaveBeenCalledTimes(1);
      expect(mocks.startSessionRuntimeFallbackTurn).toHaveBeenCalledWith(SESSION_ID);

      if (cause === 'overload') {
        codexHarness.emit({
          type: 'error',
          data: {
            message: 'Selected model is at capacity. (auto-retry 1/4)',
            isTerminal: false,
            willRetry: true,
          },
        });
      }
      codexHarness.emit({
        type: 'error',
        data: {
          ...error,
          isTerminal: true,
        },
      });
      await vi.waitFor(() => expect(sentToAcp).toHaveLength(1));

      expect(callOrder).toEqual(['send-lock', 'fallback', 'send-lock']);
      expect(tryModelGroupOverloadFallback).toHaveBeenCalledWith(
        SESSION_ID,
        expect.objectContaining({
          hasImages: false,
          ...(cause === 'usage-limit' ? { fallbackReason: cause, accountUnavailable: true } : {}),
          retryClientId: 'orig-im-client-id',
        }),
      );
      expect(mocks.peekPendingHandoff).toHaveBeenLastCalledWith(SESSION_ID, 'orig-im-client-id');
      expect(createSessionCalls[1]).toMatchObject({
        id: SESSION_ID,
        agentKind: 'acp',
        model: 'claude-opus-5-5',
        providerId: 'plugin-engine:claude-acp',
      });
      expect(createSessionCalls[1]).toMatchObject({ fastMode: false });
      const acpWire = String((sentToAcp[0] as { content: unknown }).content);
      expect(acpWire).toContain('IM-REPLAY-HANDOFF-NO-DUP');
      expect(acpWire).toContain('请查运营数据');
      expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);
      expect(mocks.startSessionRuntimeFallbackTurn).toHaveBeenCalledTimes(1);
      expect(
        handle.replace.mock.calls.some(([body]) =>
          String(body).includes(cause === 'overload'
            ? 'gpt-6.2-astra · OpenAI-Codex 的服务繁忙，已换到 claude-opus-5-5 · Claude 继续'
            : 'gpt-6.2-astra · OpenAI-Codex 已达到用量上限，已换到 claude-opus-5-5 · Claude 继续'),
        ),
      ).toBe(true);

      acpHarness.emit({ type: 'text', data: { text: 'Claude 已接手完成。', isFinal: true } });
      acpHarness.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
      expect(handle.finalize).toHaveBeenCalledTimes(1);
      expect(String(handle.finalize.mock.calls[0][0])).toContain('Claude 已接手完成。');
      await localRunner.runAgentTurn({
        botContextId: BOT_ID, userId: USER_ID, text: '继续', attachments: [], userMessageId: 'msg-im-smart-2',
      });
      expect(sentToCodex).toHaveLength(1);
      expect(sentToAcp).toHaveLength(2);
      expect(String((sentToAcp[1] as { content: unknown }).content)).toContain('继续');
      acpHarness.emit({ type: 'done', data: {} });
      await localRunner.disposeAllSessions();
    });

    it('retries same source twice after mid-turn output then switches Smart Routing with autoResumeInfo and resets in-turn retry state', async () => {
      vi.useFakeTimers();
      try {
        const handle = {
          messageId: 'stream-smart-routing-partial',
          append: vi.fn(),
          replace: vi.fn(),
          finalize: vi.fn(),
          close: vi.fn(),
        };
        mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
        mocks.persistUserMessage
          .mockResolvedValueOnce({ clientId: 'orig-client-id' })
          .mockResolvedValueOnce({ clientId: 'retry-1-id' })
          .mockResolvedValueOnce({ clientId: 'retry-2-id' })
          .mockResolvedValueOnce({ clientId: 'switch-resume-id' });
        const sentMessages: unknown[] = [];
        const harness = createSessionHarness(async (msg) => {
          sentMessages.push(msg);
          return { accepted: true };
        }, SESSION_ID);
        mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
        const tryModelGroupOverloadFallback = vi.fn(async () => ({
          outcome: 'switched' as const,
          sourceSwitch: { from: 'gpt-6.2-astra · OpenAI-Codex', to: 'claude-opus-5-5 · Claude' },
        }));
        const channelToolScope: ChannelToolScope = {
          channel: 'discord',
          botId: BOT_ID,
          chatId: USER_ID,
          laneUserId: USER_ID,
          chatKind: 'group',
          companion: true,
          requesterIsOwner: true,
        };
        const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          canSwitchAccount: vi.fn(async () => false),
          canUseModelGroupOverloadFallback: vi.fn(async () => true),
          tryModelGroupOverloadFallback,
        });
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '整理报告',
          attachments: [],
          userMessageId: 'msg-im-smart-2',
          channelToolScope,
          onTurnComplete,
        });
        await vi.advanceTimersByTimeAsync(0);

        harness.emit({ type: 'text', data: { text: '已收集第一部分', isFinal: false } });
        harness.emit({
          type: 'error',
          data: { message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true },
        });
        await vi.advanceTimersByTimeAsync(15_000);
        expect(sentMessages).toHaveLength(2);
        expect(handle.replace.mock.calls.some(([b]) => String(b).includes('模型服务繁忙，正在自动重试（1/2）'))).toBe(true);

        harness.emit({
          type: 'error',
          data: { message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true },
        });
        await vi.advanceTimersByTimeAsync(25_000);
        expect(sentMessages).toHaveLength(3);
        expect(tryModelGroupOverloadFallback).not.toHaveBeenCalled();

        harness.emit({
          type: 'error',
          data: { message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
        expect(sentMessages).toHaveLength(4);
        expect(String((sentMessages[3] as { content: unknown }).content)).toContain('[UI_ACTION_TRIGGER]');
        expect(channelToolScope.inputClientId).toBe('orig-client-id');
        expect(mocks.persistUserMessage).toHaveBeenLastCalledWith(
          expect.objectContaining({
            sessionId: SESSION_ID,
            autoResume: true,
            autoResumeInfo: expect.objectContaining({
              reason: 'upstream-overload',
              agentSwitch: {
                from: 'gpt-6.2-astra · OpenAI-Codex',
                to: 'claude-opus-5-5 · Claude',
                cause: 'overload',
              },
            }),
          }),
        );

        harness.emit({ type: 'text', data: { text: '完整报告完成', isFinal: true } });
        harness.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(0);
        expect(onTurnComplete).toHaveBeenCalledTimes(1);
        await localRunner.disposeAllSessions();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ['Selected model is at capacity.', true, 1],
      ["You've hit your weekly limit", true, 1],
      ["You've hit your 5-hour limit", false, 0],
      ['Too many requests', false, 0],
      ['Unknown terminal error', false, 0],
    ] as const)('settles %s once when autoSwitch=%s and the group has no candidate', async (message, autoSwitch, switches) => {
      const handle = {
        messageId: 'stream-smart-routing-exhausted',
        append: vi.fn(),
        replace: vi.fn(),
        finalize: vi.fn(),
        close: vi.fn(),
      };
      mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
      const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'exhausted' as const }));
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => autoSwitch),
        tryModelGroupOverloadFallback,
      });
      const onTurnComplete = vi.fn();
      await localRunner.runAgentTurn({
        botContextId: BOT_ID,
        userId: USER_ID,
        text: '测试耗尽',
        attachments: [],
        userMessageId: 'msg-im-smart-exhausted',
        onTurnComplete,
      });

      harness.emit({
        type: 'error',
        data: { message: 'Selected model is at capacity. (auto-retry 1/4)', isTerminal: false, willRetry: true },
      });
      harness.emit({
        type: 'error',
        data: { message, isTerminal: true },
      });
      await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
      expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(switches);
      expect(harness.send).toHaveBeenCalledTimes(1);
      await localRunner.disposeAllSessions();
    });

    it('cancels an in-flight Smart Routing overload switch cleanly when !stop arrives', async () => {
      const handle = {
        messageId: 'stream-smart-routing-stop',
        append: vi.fn(),
        replace: vi.fn(),
        finalize: vi.fn(),
        close: vi.fn(),
      };
      mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
      const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(harness.session));
      const pendingSwitch = deferred<{
        outcome: 'switched';
        sourceSwitch: { from: string; to: string };
      }>();
      const tryModelGroupOverloadFallback = vi.fn(() => pendingSwitch.promise);
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback,
      });
      const onTurnComplete = vi.fn();
      await localRunner.runAgentTurn({
        botContextId: BOT_ID,
        userId: USER_ID,
        text: '中途取消换源',
        attachments: [],
        userMessageId: 'msg-im-smart-stop',
        onTurnComplete,
      });

      harness.emit({
        type: 'error',
        data: { message: 'Selected model is at capacity. (auto-retry 1/4)', isTerminal: false, willRetry: true },
      });
      harness.emit({
        type: 'error',
        data: { message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true },
      });
      await vi.waitFor(() => expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(1));

      const stopRes = await localRunner.stopActiveTurn({ botContextId: BOT_ID, userId: USER_ID });
      expect(stopRes.stopped).toBe(true);
      pendingSwitch.resolve({
        outcome: 'switched',
        sourceSwitch: { from: 'a', to: 'b' },
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(harness.send).toHaveBeenCalledTimes(1);
      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      await localRunner.disposeAllSessions();
    });

    it('switches Smart Routing source on non-overload 429 usageLimit without duplicating user message', async () => {
      const handle = {
        messageId: 'stream-smart-quota',
        append: vi.fn(),
        replace: vi.fn(),
        finalize: vi.fn(),
        close: vi.fn(),
      };
      mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
      const sentOnFirst: unknown[] = [];
      const sentOnSecond: unknown[] = [];
      const firstHarness = createSessionHarness(async (msg) => {
        sentOnFirst.push(msg);
        return { accepted: true };
      }, SESSION_ID);
      const secondHarness = createSessionHarness(async (msg) => {
        sentOnSecond.push(msg);
        return { accepted: true };
      }, SESSION_ID);
      let activeSession = firstHarness.session;
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: vi.fn(async () => activeSession),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });
      const tryModelGroupOverloadFallback = vi.fn(async () => {
        activeSession = secondHarness.session;
        emitMakerEvent({
          type: 'session:closed',
          sessionId: SESSION_ID,
          session: firstHarness.session,
          reason: 'agent-switch',
        } as MakerEvent);
        return {
          outcome: 'switched' as const,
          sourceSwitch: { from: 'Claude Opus', to: 'GPT-5.4' },
        };
      });
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback,
      });
      const onTurnComplete = vi.fn();
      await localRunner.runAgentTurn({
        botContextId: BOT_ID,
        userId: USER_ID,
        text: '额度耗尽测试问题',
        attachments: [],
        userMessageId: 'msg-im-quota-1',
        onTurnComplete,
      });

      firstHarness.emit({
        type: 'error',
        data: {
          message: 'You have reached your usage limit',
          errorStatus: 429,
          usageLimit: true,
          isTerminal: true,
        },
      });
      await vi.waitFor(() => expect(sentOnSecond).toHaveLength(1));

      expect(tryModelGroupOverloadFallback).toHaveBeenCalledWith(
        SESSION_ID,
        expect.objectContaining({
          hasImages: false,
          accountUnavailable: true,
          fallbackReason: 'usage-limit',
        }),
      );
      expect(sentOnFirst).toHaveLength(1);
      expect(String((sentOnSecond[0] as { content: unknown }).content)).toContain('额度耗尽测试问题');
      expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);

      secondHarness.emit({ type: 'text', data: { text: '切源完成回答。', isFinal: true } });
      secondHarness.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
      expect(String(handle.finalize.mock.calls[0][0])).toContain('切源完成回答。');
      await localRunner.disposeAllSessions();
    });

    it.each(['rate-limit', 'turn-policy', 'legacy-policy'])('releases the send lock before Smart Routing fallback for %s', async failure => {
      const handle = {
        messageId: 'stream-startup-reject',
        append: vi.fn(),
        replace: vi.fn(),
        finalize: vi.fn(),
        close: vi.fn(),
      };
      mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
      let lockHeld = false;
      let lockHeldDuringFallback: boolean | null = null;
      const acquirePendingAgentSwitch = vi.fn(async () => {
        lockHeld = true;
        return () => {
          lockHeld = false;
        };
      });
      const firstHarness = createSessionHarness(async () => {
        if (failure === 'turn-policy') throw new TurnPermissionPolicyUnsupportedError('acp', 'auto');
        return { accepted: false, reason: 'provider-rejected-before-dispatch', upstreamStatus: 429 };
      }, SESSION_ID);
      if (failure === 'legacy-policy') {
        firstHarness.send.mockImplementationOnce(async (_message, opts) => {
          await opts?.afterTurnReserved?.();
          await opts?.beforeProviderStart?.();
          await opts?.onAccepted?.();
          opts?.onDispatching?.();
          throw new TurnPermissionPolicyUnsupportedError('acp', 'auto');
        });
      }
      mocks.persistUserMessage.mockResolvedValue({ clientId: 'original-row' });
      const policy: TurnPermissionPolicy | undefined = failure !== 'rate-limit' ? {
        origin: { kind: 'im', channel: 'telegram' }, confirmationSurface: 'channel',
        forceConfirmToolCall: () => true,
      } : undefined;
      const secondHarness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      let activeSession = firstHarness.session;
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: vi.fn(async () => activeSession),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });
      const tryModelGroupOverloadFallback = vi.fn(async () => {
        lockHeldDuringFallback = lockHeld;
        activeSession = secondHarness.session;
        return {
          outcome: 'switched' as const,
          sourceSwitch: { from: 'Claude Opus', to: 'GPT-5.4' },
        };
      });
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch,
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback,
      });
      const onTurnComplete = vi.fn();
      await localRunner.runAgentTurn({
        botContextId: BOT_ID,
        userId: USER_ID,
        text: '首派被拒测试',
        attachments: [],
        userMessageId: 'msg-im-startup-reject',
        turnPermissionPolicy: policy,
        onTurnComplete,
      });

      expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
      expect(lockHeldDuringFallback).toBe(false);
      expect(secondHarness.send).toHaveBeenCalledTimes(1);

      if (policy) {
        expect(tryModelGroupOverloadFallback).toHaveBeenCalledWith(SESSION_ID, expect.objectContaining({
          turnPolicyUnsupported: true, accountUnavailable: false, allowBotFallback: false,
        }));
        expect(secondHarness.send.mock.calls[0]?.[1]?.turnPermissionPolicy).toBe(policy);
        const writes = mocks.persistUserMessage.mock.calls.map(([input]) => input.existingClientId);
        if (failure === 'legacy-policy') {
          expect(tryModelGroupOverloadFallback).toHaveBeenCalledWith(SESSION_ID,
            expect.objectContaining({ retryClientId: 'original-row' }));
          expect(writes).toEqual([undefined, 'original-row']);
        } else {
          expect(writes).toEqual([undefined]);
        }
        expect(mocks.persistDispatchError).not.toHaveBeenCalled();
      }
      secondHarness.emit({ type: 'text', data: { text: '首派切源成功。', isFinal: true } });
      secondHarness.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
      expect(String(handle.finalize.mock.calls[0][0])).toContain('首派切源成功。');
      await localRunner.disposeAllSessions();
    });

    it.each(['unsupported-agent', 'mode-conflict'] as const)(
      'handles %s turn-policy refusal during Smart Routing overload retry',
      async (scenario) => {
        const handle = {
          messageId: `stream-overload-policy-${scenario}`,
          append: vi.fn(),
          replace: vi.fn(),
          finalize: vi.fn(),
          close: vi.fn(),
        };
        mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
        const primaryHarness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
        const secondHarness = createSessionHarness(
          async () => {
            throw new TurnPermissionPolicyUnsupportedError(
              scenario === 'unsupported-agent' ? 'acp' : 'codex',
              'bypassPermissions',
            );
          },
          SESSION_ID,
          {
            capabilities: {
              turnPermissionPolicy: {
                supported: scenario === 'unsupported-agent'
                  ? { supported: false, reason: 'sdk-missing' }
                  : { supported: true },
                unsupportedPermissionModes: ['bypassPermissions'],
              },
            } as unknown as Capabilities,
          },
        );
        const thirdHarness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
        let activeSession = primaryHarness.session;
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => activeSession),
          createSession: vi.fn(async () => activeSession),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        let switchCount = 0;
        const tryModelGroupOverloadFallback = vi.fn(async () => {
          switchCount += 1;
          activeSession = switchCount === 1 ? secondHarness.session : thirdHarness.session;
          return {
            outcome: 'switched' as const,
            sourceSwitch: switchCount === 1
              ? { from: 'Claude Opus', to: 'Antigravity' }
              : { from: 'Antigravity', to: 'Codex' },
          };
        });
        const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          canSwitchAccount: vi.fn(async () => false),
          canUseModelGroupOverloadFallback: vi.fn(async () => true),
          tryModelGroupOverloadFallback,
        });
        const onTurnComplete = vi.fn();
        try {
          await localRunner.runAgentTurn({
            botContextId: BOT_ID,
            userId: USER_ID,
            text: '过载切换遇权限策略拒绝测试',
            attachments: [],
            userMessageId: `msg-overload-policy-${scenario}`,
            turnPermissionPolicy: {
              origin: { kind: 'im', channel: 'telegram' },
              confirmationSurface: 'channel',
              forceConfirmToolCall: () => true,
            },
            onTurnComplete,
          });
          primaryHarness.emit({
            type: 'error',
            data: { message: "You've hit your weekly limit", isTerminal: true },
          });
          if (scenario === 'unsupported-agent') {
            await vi.waitFor(() => expect(thirdHarness.send).toHaveBeenCalledTimes(1));
            expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(2);
            expect(tryModelGroupOverloadFallback).toHaveBeenNthCalledWith(
              2,
              SESSION_ID,
              expect.objectContaining({
                turnPolicyUnsupported: true,
                fallbackReason: 'unavailable',
              }),
            );
            expect(tryModelGroupOverloadFallback).toHaveBeenNthCalledWith(
              2,
              SESSION_ID,
              expect.not.objectContaining({ accountUnavailable: true }),
            );
            expect(tryModelGroupOverloadFallback).toHaveBeenNthCalledWith(
              2,
              SESSION_ID,
              expect.not.objectContaining({ allowBotFallback: true }),
            );
            thirdHarness.emit({ type: 'text', data: { text: '跳过不兼容引擎后成功。', isFinal: true } });
            thirdHarness.emit({ type: 'done', data: {} });
            await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
            expect(String(handle.finalize.mock.calls[0]?.[0])).toContain('跳过不兼容引擎后成功。');
          } else {
            await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
            expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
            expect(thirdHarness.send).not.toHaveBeenCalled();
          }
        } finally {
          await localRunner.disposeAllSessions();
        }
      },
    );

    it.each([
      ['unsupported-agent-exhausted', false],
      ['unsupported-agent-cannot-switch', false],
      ['mode-conflict', false],
      ['unsupported-agent-exhausted', true],
      ['unsupported-agent-cannot-switch', true],
    ] as const)(
      'handles overload retry policy rejection (%s, stop during persistence=%s)',
      async (scenario, stopDuringPersistence) => {
        const handle = {
          messageId: `stream-overload-policy-terminal-${scenario}`,
          append: vi.fn(),
          replace: vi.fn(),
          finalize: vi.fn(),
          close: vi.fn(),
        };
        mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
        const primaryHarness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
        const isModeConflict = scenario === 'mode-conflict';
        const secondHarness = createSessionHarness(
          async () => {
            throw new TurnPermissionPolicyUnsupportedError(
              isModeConflict ? 'codex' : 'acp',
              'bypassPermissions',
            );
          },
          SESSION_ID,
          {
            capabilities: {
              turnPermissionPolicy: {
                supported: isModeConflict
                  ? { supported: true }
                  : { supported: false, reason: 'sdk-missing' },
                unsupportedPermissionModes: ['bypassPermissions'],
              },
            } as unknown as Capabilities,
          },
        );
        let activeSession = primaryHarness.session;
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => activeSession),
          createSession: vi.fn(async () => activeSession),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        let canSwitchCalls = 0;
        const canUseModelGroupOverloadFallback = vi.fn(async () => {
          canSwitchCalls += 1;
          return scenario === 'unsupported-agent-cannot-switch' ? canSwitchCalls === 1 : true;
        });
        let switchCount = 0;
        const tryModelGroupOverloadFallback = vi.fn(async () => {
          switchCount += 1;
          if (switchCount === 1) {
            activeSession = secondHarness.session;
            return {
              outcome: 'switched' as const,
              sourceSwitch: { from: 'Claude Opus', to: isModeConflict ? 'Codex' : 'Antigravity' },
            };
          }
          return { outcome: 'exhausted' as const };
        });
        const writeGate = deferred<void>();
        const persistDispatchError = vi.fn(async () => {
          if (stopDuringPersistence) await writeGate.promise;
        });
        const restoreBinding = bindImRuntimeFixture({
          maker: getMaker,
          createSession: options => getMaker().createSession(options),
          sessionControl: control,
          listProviders: mocks.listProviders,
          persistDispatchError,
          persistUserMessage,
          readGatewayKey: readXdGatewayApiKey,
          interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
          pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
          resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
        });
        const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          canSwitchAccount: vi.fn(async () => false),
          canUseModelGroupOverloadFallback,
          tryModelGroupOverloadFallback,
        });
        const onTurnComplete = vi.fn();
        try {
          await localRunner.runAgentTurn({
            botContextId: BOT_ID,
            userId: USER_ID,
            text: '过载切换终态权限错误透出测试',
            attachments: [],
            userMessageId: `msg-overload-policy-terminal-${scenario}`,
            turnPermissionPolicy: {
              origin: { kind: 'im', channel: 'telegram' },
              confirmationSurface: 'channel',
              forceConfirmToolCall: () => true,
            },
            onTurnComplete,
          });
          primaryHarness.emit({
            type: 'error',
            data: { message: "You've hit your weekly limit", isTerminal: true },
          });
          if (stopDuringPersistence) {
            await vi.waitFor(() => expect(persistDispatchError).toHaveBeenCalledOnce());
            expect(await localRunner.stopActiveTurn({ botContextId: BOT_ID, userId: USER_ID }))
              .toEqual({ stopped: true, droppedQueued: 0 });
            writeGate.resolve();
            secondHarness.send.mockResolvedValueOnce({ accepted: true });
            await localRunner.runAgentTurn({
              botContextId: BOT_ID,
              userId: USER_ID,
              text: '停止后的下一条消息',
              attachments: [],
              userMessageId: 'msg-after-policy-stop',
            });
            expect(onTurnComplete).toHaveBeenCalledOnce();
            expect(handle.finalize).toHaveBeenCalledOnce();
            expect(secondHarness.send).toHaveBeenCalledTimes(2);
            secondHarness.emit({ type: 'done', data: {} });
            return;
          }
          await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
          const expectedCopy = isModeConflict
            ? ui.error.permissionModeUnsupported()
            : ui.error.agentUnsupported;
          const finalText = String(handle.finalize.mock.calls[0]?.[0] ?? '');
          expect(finalText).toContain(expectedCopy);
          expect(finalText).not.toContain('weekly limit');
          if (isModeConflict) {
            expect(persistDispatchError).not.toHaveBeenCalled();
          } else {
            expect(persistDispatchError).toHaveBeenCalledExactlyOnceWith(
              SESSION_ID,
              expect.objectContaining({
                reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:bypassPermissions',
                message: ui.error.agentUnsupported,
              }),
            );
          }
        } finally {
          writeGate.resolve();
          await localRunner.disposeAllSessions();
          restoreBinding();
          bindImRuntimeFixture({
            maker: getMaker,
            createSession: options => getMaker().createSession(options),
            sessionControl: control,
            listProviders: mocks.listProviders,
            persistDispatchError: mocks.persistDispatchError,
            persistUserMessage,
            recordStartupError,
            readGatewayKey: readXdGatewayApiKey,
            interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
            pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
            readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
            resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
          });
        }
      },
    );

    it('triggers Smart Routing fallback when session.send throws a plain Error with 401 auth signal', async () => {
      const handle = {
        messageId: 'stream-send-throw-401',
        append: vi.fn(),
        replace: vi.fn(),
        finalize: vi.fn(),
        close: vi.fn(),
      };
      mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
      const firstHarness = createSessionHarness(async () => {
        throw new Error('401: invalid api key');
      }, SESSION_ID);
      const secondHarness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      let activeSession = firstHarness.session;
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: vi.fn(async () => activeSession),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });
      const tryModelGroupOverloadFallback = vi.fn(async () => {
        activeSession = secondHarness.session;
        return {
          outcome: 'switched' as const,
          sourceSwitch: { from: 'Broken Key', to: 'Backup Model' },
        };
      });
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback,
      });
      const onTurnComplete = vi.fn();
      await localRunner.runAgentTurn({
        botContextId: BOT_ID,
        userId: USER_ID,
        text: 'send 抛 401 异常测试',
        attachments: [],
        userMessageId: 'msg-im-send-throw-401',
        onTurnComplete,
      });

      expect(tryModelGroupOverloadFallback).toHaveBeenCalledWith(
        SESSION_ID,
        expect.objectContaining({
          accountUnavailable: true,
          fallbackReason: 'auth',
        }),
      );
      expect(secondHarness.send).toHaveBeenCalledTimes(1);

      secondHarness.emit({ type: 'text', data: { text: '401 抛错切源成功。', isFinal: true } });
      secondHarness.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
      expect(String(handle.finalize.mock.calls[0][0])).toContain('401 抛错切源成功。');
      await localRunner.disposeAllSessions();
    });

    it('passes prePersisted retryClientId during startup fallback and forces continuation prompt on zero-output acp-agent-exited', async () => {
      const handle = {
        messageId: 'stream-dedup-and-cont',
        append: vi.fn(),
        replace: vi.fn(),
        finalize: vi.fn(),
        close: vi.fn(),
      };
      mocks.feishuIm.startStreamingText.mockResolvedValue(handle);
      const sentOnSecond: unknown[] = [];
      const sentOnThird: unknown[] = [];
      const firstHarness = createSessionHarness(async () => ({
        accepted: false,
        reason: 'provider-rejected-before-dispatch',
        upstreamStatus: 401,
      }), SESSION_ID);
      const secondHarness = createSessionHarness(async (msg) => {
        sentOnSecond.push(msg);
        return { accepted: true };
      }, SESSION_ID);
      const thirdHarness = createSessionHarness(async (msg) => {
        sentOnThird.push(msg);
        return { accepted: true };
      }, SESSION_ID);
      let activeSession = firstHarness.session;
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: vi.fn(async () => activeSession),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });
      const tryModelGroupOverloadFallback = vi.fn(async (_sid: string, _opts?: object) => {
        activeSession = activeSession === firstHarness.session ? secondHarness.session : thirdHarness.session;
        return {
          outcome: 'switched' as const,
          sourceSwitch: { from: 'A', to: 'B' },
        };
      });
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback,
      });
      const onTurnComplete = vi.fn();
      await localRunner.runAgentTurn({
        botContextId: BOT_ID,
        userId: USER_ID,
        text: '请执行不可逆文件修改',
        attachments: [],
        userMessageId: 'msg-early-dedup',
        prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'early-client-42' },
        onTurnComplete,
      });

      expect(tryModelGroupOverloadFallback).toHaveBeenNthCalledWith(
        1,
        SESSION_ID,
        expect.objectContaining({ retryClientId: 'early-client-42', fallbackReason: 'auth' }),
      );
      expect(mocks.peekPendingHandoff).toHaveBeenCalledWith(SESSION_ID, 'early-client-42');
      expect(sentOnSecond).toHaveLength(1);
      expect(mocks.persistDispatchError).not.toHaveBeenCalled();

      secondHarness.emit({
        type: 'error',
        data: { reason: 'remote_agent_lost', message: 'remote agent disconnected mid-turn', isTerminal: true },
      });
      await vi.waitFor(() => expect(sentOnThird).toHaveLength(1));
      const secondFallbackOpts = tryModelGroupOverloadFallback.mock.calls[1]?.[1];
      expect(secondFallbackOpts).not.toHaveProperty('retryClientId');
      expect(String((sentOnThird[0] as { content: unknown }).content)).not.toContain('请执行不可逆文件修改');

      thirdHarness.emit({ type: 'text', data: { text: '续跑完成。', isFinal: true } });
      thirdHarness.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
      await localRunner.disposeAllSessions();
    });

    it.each([
      ['acp', 'acp-plugin:_root__cindy-antigravity-acp:agy', 'claude-opus-5-5', 'acp-request-failed', 'ACP session/prompt failed (-32603): Third-party quota reached. Resets in 4h7m52s.'],
      ['codex', 'openai', 'gpt-6-astra', 'request_budget_exceeded', 'This request exceeds the available budget.'],
    ] as const)('switches sibling account inside send lock for %s and aborts when switch returns false', async (agentKind, providerId, model, reason, message) => {
      vi.useFakeTimers();
      try {
        const quotaError = { message, reason, isTerminal: true };
        const sentMessages: unknown[] = [];
        const callOrder: string[] = [];
        const firstHarness = createSessionHarness(async (msg) => {
          sentMessages.push(msg);
          return { accepted: true };
        }, SESSION_ID);
        const secondHarness = createSessionHarness(async (msg) => {
          sentMessages.push(msg);
          return { accepted: true };
        }, SESSION_ID);
        Object.assign(firstHarness.session, { agentKind });
        Object.assign(secondHarness.session, { agentKind });
        let activeSession = firstHarness.session;
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => activeSession),
          createSession: vi.fn(async () => activeSession),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        mocks.desktopSessionRows.mockResolvedValue([{
          id: SESSION_ID,
          status: 'active',
          agentKind,
          workingDir: '/tmp/workspace',
          model,
          effort: 'high',
          permissionMode: 'default',
          fastMode: false,
          providerId,
          agentDeviceId: null,
          sdkSessionId: null,
        }]);

        const acquirePendingAgentSwitch = vi.fn(async (_id: string, opts?: object) => {
          callOrder.push(`lock:${JSON.stringify(opts ?? {})}`);
          return () => { callOrder.push('unlock'); };
        });
        const prepareUnhealthySession = vi.fn(async (_id: string, retry?: { userClientId: string; onHandoff(full: string, forRetry: string): void }) => {
          callOrder.push(retry ? `prepare:${retry.userClientId}` : 'prepare:initial');
          if (!retry) return false;
          activeSession = secondHarness.session;
          for (const listener of [...makerEventListeners]) {
            listener({ type: 'session:closed', sessionId: SESSION_ID, session: firstHarness.session, reason: 'agent-switch' } as MakerEvent);
          }
          retry.onHandoff('FULL-HANDOFF', 'DEDUP-HANDOFF');
          return true;
        });

        const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          canSwitchAccount: vi.fn(async () => true),
          acquirePendingAgentSwitch,
          prepareUnhealthySession,
        });
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '帮我查日志',
          attachments: [],
          userMessageId: 'msg-acp-im-1',
          prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'client-im-1' },
          onTurnComplete,
        });
        await vi.advanceTimersByTimeAsync(0);
        callOrder.length = 0;

        firstHarness.emit({ type: 'error', data: quotaError });
        await vi.advanceTimersByTimeAsync(1_600);

        expect(acquirePendingAgentSwitch).toHaveBeenLastCalledWith(SESSION_ID, {
          channelOwned: false,
          skipPrepareUnhealthySession: true,
        });
        expect(callOrder.slice(0, 2)).toEqual([
          'lock:{"channelOwned":false,"skipPrepareUnhealthySession":true}',
          'prepare:client-im-1',
        ]);
        expect(sentMessages).toHaveLength(2);
        const retryWire = String((sentMessages[1] as { content: unknown }).content);
        expect(retryWire).toContain('DEDUP-HANDOFF');
        expect(retryWire).not.toContain('FULL-HANDOFF');
        expect(retryWire).toContain('帮我查日志');

        secondHarness.emit({ type: 'text', data: { text: '切号成功。', isFinal: true } });
        secondHarness.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(0);
        expect(onTurnComplete).toHaveBeenCalledTimes(1);

        sentMessages.length = 0;
        prepareUnhealthySession.mockResolvedValue(false);
        const onTurnComplete2 = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '切号失败时别重发',
          attachments: [],
          userMessageId: 'msg-acp-im-2',
          prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'client-im-2' },
          onTurnComplete: onTurnComplete2,
        });
        await vi.advanceTimersByTimeAsync(0);
        secondHarness.emit({ type: 'error', data: quotaError });
        await vi.advanceTimersByTimeAsync(1_600);

        expect(sentMessages).toHaveLength(1);
        expect(onTurnComplete2).toHaveBeenCalledTimes(1);
        await localRunner.disposeAllSessions();
      } finally {
        mocks.desktopSessionRows.mockResolvedValue([]);
        vi.useRealTimers();
      }
    });

    it('preserves waiting retry across runtime self-close, force-rebuilds live ACP session on Antigravity 404, recovers 2nd-turn live sessions, blocks non-Antigravity ACP, and cleans up on explicit close or stop', async () => {
      vi.useFakeTimers();
      let localRunner: ReturnType<typeof createTurnRunner> | null = null;
      let explicitRunner: ReturnType<typeof createTurnRunner> | null = null;
      let nonAgyRunner: ReturnType<typeof createTurnRunner> | null = null;
      let stopRunner: ReturnType<typeof createTurnRunner> | null = null;
      try {
        const agyProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
        const agy404Error = {
          message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
          reason: 'acp-request-failed',
          isTerminal: true,
        };
        const sentMessages: unknown[] = [];
        const createdOpts: Array<{ id?: string; resumeSessionId?: string }> = [];
        const makeAcpHarness = (closedByRuntime: boolean) => {
          const h = createSessionHarness(async (msg) => {
            sentMessages.push(msg);
            return { accepted: true };
          }, SESSION_ID);
          Object.assign(h.session, {
            agentKind: 'acp',
            resumedFromNativeSession: false,
            wasClosedByRuntime: vi.fn(() => closedByRuntime),
          });
          return h;
        };
        const firstHarness = makeAcpHarness(true);
        const secondHarness = makeAcpHarness(false);
        const thirdHarness = makeAcpHarness(false);
        const fourthHarness = makeAcpHarness(true);
        const fifthHarness = makeAcpHarness(false);

        const agyRow: ImSessionRow = {
          id: SESSION_ID,
          workingDir: '/tmp/workspace',
          workspaceKind: 'project',
          agentKind: 'acp',
          model: 'gemini-4-neon',
          effort: 'xhigh',
          permissionMode: 'default',
          fastMode: false,
          sdkSessionId: null,
          remoteHostId: null,
          providerId: agyProvider,
          agentDeviceId: null,
        };
        mocks.findActiveSession.mockResolvedValue(agyRow);
        mocks.peekSessionById.mockResolvedValue(agyRow);

        let activeSession: Session | undefined = firstHarness.session;
        let createCall = 0;
        const harnessSequence = [
          firstHarness.session,
          secondHarness.session,
          thirdHarness.session,
          fourthHarness.session,
          fifthHarness.session,
        ];
        const closeSessionIfCurrent = vi.fn(async (target: Session, reason = 'runtime-refresh') => {
          if (activeSession === target) {
            activeSession = undefined;
            for (const listener of [...makerEventListeners]) {
              listener({
                type: 'session:closed',
                sessionId: SESSION_ID,
                session: target,
                reason,
              } as MakerEvent);
            }
          }
          return 'closed' as const;
        });
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => activeSession),
          createSession: vi.fn(async (opts: { id?: string; resumeSessionId?: string }) => {
            createdOpts.push({ ...opts });
            const next = harnessSequence[createCall] ?? fifthHarness.session;
            createCall += 1;
            activeSession = next;
            return next;
          }),
          closeSessionIfCurrent,
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        const agyDbRow = {
          id: SESSION_ID,
          status: 'active',
          agentKind: 'acp',
          workingDir: '/tmp/workspace',
          model: 'gemini-4-neon',
          effort: 'xhigh',
          permissionMode: 'default',
          fastMode: false,
          providerId: agyProvider,
          agentDeviceId: null,
          sdkSessionId: 'native-agy-im-1',
        };
        mocks.desktopSessionRows.mockResolvedValue([agyDbRow]);

        localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          acquirePendingAgentSwitch: vi.fn(async () => () => {}),
          prepareUnhealthySession: vi.fn(async () => false),
        });
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '帮我查反重力报错',
          attachments: [],
          userMessageId: 'msg-agy-im-1',
          prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'client-agy-im-1' },
          onTurnComplete,
        });
        await vi.advanceTimersByTimeAsync(0);

        firstHarness.emit({ type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'tu-agy-im-1', input: {} } });
        firstHarness.emit({ type: 'error', data: agy404Error });
        await vi.advanceTimersByTimeAsync(250);

        firstHarness.getStatus.mockReturnValue('closed');
        activeSession = undefined;
        for (const listener of [...makerEventListeners]) {
          listener({
            type: 'session:closed',
            sessionId: SESSION_ID,
            session: firstHarness.session,
            reason: 'unexpected',
          } as MakerEvent);
        }

        await vi.advanceTimersByTimeAsync(5_000);
        expect(createdOpts).toHaveLength(2);
        expect(createdOpts[1]?.resumeSessionId).toBe('native-agy-im-1');
        expect(sentMessages).toHaveLength(2);
        expect(String((sentMessages[1] as { content: unknown }).content)).toContain('previous turn errored partway');

        secondHarness.emit({ type: 'error', data: agy404Error });
        await vi.advanceTimersByTimeAsync(10_000);

        expect(closeSessionIfCurrent).toHaveBeenCalledWith(secondHarness.session, 'runtime-refresh');
        expect(createdOpts).toHaveLength(3);
        expect(createdOpts[2]?.resumeSessionId).toBe('native-agy-im-1');
        expect(sentMessages).toHaveLength(3);

        thirdHarness.emit({ type: 'text', data: { text: '个人 IM 自动续跑完成。', isFinal: true } });
        thirdHarness.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(0);
        expect(onTurnComplete).toHaveBeenCalledTimes(1);

        const onTurn2Complete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '第二轮首拍 404 也应自动续跑',
          attachments: [],
          userMessageId: 'msg-agy-im-turn2',
          prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'client-agy-im-turn2' },
          onTurnComplete: onTurn2Complete,
        });
        await vi.advanceTimersByTimeAsync(0);
        thirdHarness.emit({ type: 'error', data: agy404Error });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(closeSessionIfCurrent).toHaveBeenCalledWith(thirdHarness.session, 'runtime-refresh');
        expect(createdOpts).toHaveLength(4);
        fourthHarness.emit({ type: 'text', data: { text: '第二轮恢复成功。', isFinal: true } });
        fourthHarness.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(0);
        expect(onTurn2Complete).toHaveBeenCalledTimes(1);

        await localRunner.disposeAllSessions();
        localRunner = null;

        sentMessages.length = 0;
        const explicitCloseHarness = makeAcpHarness(false);
        activeSession = explicitCloseHarness.session;
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => activeSession),
          createSession: vi.fn(async () => explicitCloseHarness.session),
          closeSessionIfCurrent,
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        explicitRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          acquirePendingAgentSwitch: vi.fn(async () => () => {}),
          prepareUnhealthySession: vi.fn(async () => false),
        });
        await explicitRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '手动关闭不应续跑',
          attachments: [],
          userMessageId: 'msg-agy-im-2',
          prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'client-agy-im-2' },
        });
        await vi.advanceTimersByTimeAsync(0);
        explicitCloseHarness.emit({ type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'tu-agy-im-2', input: {} } });
        explicitCloseHarness.emit({ type: 'error', data: agy404Error });
        await vi.advanceTimersByTimeAsync(250);
        for (const listener of [...makerEventListeners]) {
          listener({
            type: 'session:closed',
            sessionId: SESSION_ID,
            session: explicitCloseHarness.session,
            reason: 'requested',
          } as MakerEvent);
        }
        await vi.advanceTimersByTimeAsync(5_000);
        expect(sentMessages).toHaveLength(1);
        await explicitRunner.disposeAllSessions();
        explicitRunner = null;

        sentMessages.length = 0;
        closeSessionIfCurrent.mockClear();
        const nonAgyRow: ImSessionRow = {
          ...agyRow,
          providerId: 'acp-plugin:grok-acp:grok',
          model: 'grok-4.7',
        };
        mocks.findActiveSession.mockResolvedValue(nonAgyRow);
        mocks.peekSessionById.mockResolvedValue(nonAgyRow);
        mocks.desktopSessionRows.mockResolvedValue([{
          ...agyDbRow,
          providerId: nonAgyRow.providerId,
          model: nonAgyRow.model,
        }]);
        const nonAgyHarness = makeAcpHarness(false);
        activeSession = nonAgyHarness.session;
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => activeSession),
          createSession: vi.fn(async () => nonAgyHarness.session),
          closeSessionIfCurrent,
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        nonAgyRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          acquirePendingAgentSwitch: vi.fn(async () => () => {}),
          prepareUnhealthySession: vi.fn(async () => false),
        });
        const nonAgyDone = vi.fn();
        await nonAgyRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '非反重力 ACP 不应误重建',
          attachments: [],
          userMessageId: 'msg-non-agy-im-1',
          prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'client-non-agy-im-1' },
          onTurnComplete: nonAgyDone,
        });
        await vi.advanceTimersByTimeAsync(0);
        nonAgyHarness.emit({ type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'tu-non-agy-1', input: {} } });
        nonAgyHarness.emit({ type: 'error', data: agy404Error });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(sentMessages).toHaveLength(1);
        expect(closeSessionIfCurrent).not.toHaveBeenCalled();
        expect(nonAgyDone).toHaveBeenCalledTimes(1);
        await nonAgyRunner.disposeAllSessions();
        nonAgyRunner = null;

        sentMessages.length = 0;
        mocks.findActiveSession.mockResolvedValue(agyRow);
        mocks.peekSessionById.mockResolvedValue(agyRow);
        mocks.desktopSessionRows.mockResolvedValue([agyDbRow]);
        const stopHarness1 = makeAcpHarness(true);
        const stopHarness2 = makeAcpHarness(false);
        let stopCreateCount = 0;
        activeSession = stopHarness1.session;
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => activeSession),
          createSession: vi.fn(async () => {
            stopCreateCount += 1;
            const next = stopCreateCount === 1 ? stopHarness1.session : stopHarness2.session;
            activeSession = next;
            return next;
          }),
          closeSessionIfCurrent,
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        stopRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {});
        await stopRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '等待重试期间停止后应清理闭态会话',
          attachments: [],
          userMessageId: 'msg-stop-after-selfclose-1',
          prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'client-stop-1' },
        });
        await vi.advanceTimersByTimeAsync(0);
        stopHarness1.emit({ type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'tu-stop-1', input: {} } });
        stopHarness1.emit({ type: 'error', data: agy404Error });
        await vi.advanceTimersByTimeAsync(250);
        stopHarness1.getStatus.mockReturnValue('closed');
        activeSession = undefined;
        for (const listener of [...makerEventListeners]) {
          listener({
            type: 'session:closed',
            sessionId: SESSION_ID,
            session: stopHarness1.session,
            reason: 'unexpected',
          } as MakerEvent);
        }
        const stopped = await stopRunner.stopActiveTurn({ botContextId: BOT_ID, userId: USER_ID });
        expect(stopped.stopped).toBe(true);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(sentMessages).toHaveLength(1);

        await stopRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '停止后的下一轮应正常重建新会话',
          attachments: [],
          userMessageId: 'msg-stop-after-selfclose-2',
          prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'client-stop-2' },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(stopCreateCount).toBe(2);
        expect(sentMessages).toHaveLength(2);
      } finally {
        await stopRunner?.disposeAllSessions();
        await nonAgyRunner?.disposeAllSessions();
        await explicitRunner?.disposeAllSessions();
        await localRunner?.disposeAllSessions();
        mocks.desktopSessionRows.mockResolvedValue([]);
        vi.useRealTimers();
      }
    });

    it('does not treat the native id written at fresh session creation as prior progress', async () => {
      vi.useFakeTimers();
      let freshRunner: ReturnType<typeof createTurnRunner> | null = null;
      try {
        const agyProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
        const agy404Error = {
          message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
          reason: 'acp-request-failed',
          isTerminal: true,
        };
        const harness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
        Object.assign(harness.session, {
          agentKind: 'acp',
          resumedFromNativeSession: false,
        });
        const maker = createMakerHarness(harness.session);
        const closeSessionIfCurrent = vi.fn(async () => 'closed' as const);
        mocks.getMaker.mockReturnValue({ ...maker, closeSessionIfCurrent });
        const freshRow: ImSessionRow = {
          id: SESSION_ID,
          workingDir: '/tmp/workspace',
          workspaceKind: 'project',
          agentKind: 'acp',
          model: 'gemini-4-neon',
          effort: 'xhigh',
          permissionMode: 'default',
          fastMode: false,
          sdkSessionId: null,
          remoteHostId: null,
          providerId: agyProvider,
          agentDeviceId: null,
        };
        mocks.findActiveSession.mockResolvedValue(freshRow);
        mocks.peekSessionById.mockResolvedValue(freshRow);
        maker.createSession.mockImplementation(async () => {
          const persistedRow = { ...freshRow, sdkSessionId: 'native-agy-fresh-1' };
          mocks.peekSessionById.mockResolvedValue(persistedRow);
          mocks.desktopSessionRows.mockResolvedValue([{ ...persistedRow, status: 'active' }]);
          return harness.session;
        });
        freshRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          acquirePendingAgentSwitch: vi.fn(async () => () => {}),
          prepareUnhealthySession: vi.fn(async () => false),
        });
        const onTurnComplete = vi.fn();
        await freshRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: '全新会话首拍就遇到 404',
          attachments: [],
          userMessageId: 'msg-agy-fresh-1',
          prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'client-agy-fresh-1' },
          onTurnComplete,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(maker.createSession).toHaveBeenCalledTimes(1);

        harness.emit({ type: 'error', data: agy404Error });
        await vi.advanceTimersByTimeAsync(10_000);

        expect(harness.send).toHaveBeenCalledTimes(1);
        expect(maker.createSession).toHaveBeenCalledTimes(1);
        expect(closeSessionIfCurrent).not.toHaveBeenCalled();
        expect(onTurnComplete).toHaveBeenCalledTimes(1);
      } finally {
        await freshRunner?.disposeAllSessions();
        mocks.desktopSessionRows.mockResolvedValue([]);
        vi.useRealTimers();
      }
    });

    it('retires a poisoned Antigravity runtime after stale model catalog retries are exhausted so the next IM message rebuilds', async () => {
      vi.useFakeTimers();
      let catalogRunner: ReturnType<typeof createTurnRunner> | null = null;
      try {
        const agyProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
        const staleCatalogError = {
          message: 'ACP session/prompt failed (-32603): failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found',
          reason: 'acp-request-failed',
          isTerminal: true,
        };
        const sentMessages: unknown[] = [];
        const createdOpts: Array<{ id?: string; resumeSessionId?: string }> = [];
        let makerEventListeners: Array<(event: MakerEvent) => void> = [];
        const makeAcpHarness = () => {
          const h = createSessionHarness(async (msg) => {
            sentMessages.push(msg);
            return { accepted: true };
          }, SESSION_ID);
          Object.assign(h.session, {
            agentKind: 'acp',
            resumedFromNativeSession: false,
          });
          return h;
        };
        const firstHarness = makeAcpHarness();
        const secondHarness = makeAcpHarness();
        const thirdHarness = makeAcpHarness();
        const fourthHarness = makeAcpHarness();
        const harnessSequence = [
          firstHarness.session,
          secondHarness.session,
          thirdHarness.session,
          fourthHarness.session,
        ];
        const agyRow: ImSessionRow = {
          id: SESSION_ID,
          workingDir: '/tmp/workspace',
          workspaceKind: 'project',
          agentKind: 'acp',
          model: 'gemini-4-neon',
          effort: 'xhigh',
          permissionMode: 'default',
          fastMode: false,
          sdkSessionId: null,
          remoteHostId: null,
          providerId: agyProvider,
          agentDeviceId: null,
        };
        mocks.findActiveSession.mockResolvedValue(agyRow);
        mocks.peekSessionById.mockResolvedValue(agyRow);
        mocks.desktopSessionRows.mockResolvedValue([{ ...agyRow, status: 'active' }]);

        let activeSession: Session | undefined = firstHarness.session;
        let createCall = 0;
        const closeSessionIfCurrent = vi.fn(async (target: Session, reason = 'runtime-refresh') => {
          if (activeSession === target) {
            activeSession = undefined;
            const targetHarness = [firstHarness, secondHarness, thirdHarness, fourthHarness]
              .find((entry) => entry.session === target);
            targetHarness?.getStatus.mockReturnValue('closed');
            for (const listener of [...makerEventListeners]) {
              listener({
                type: 'session:closed',
                sessionId: SESSION_ID,
                session: target,
                reason,
              } as MakerEvent);
            }
          }
          return 'closed' as const;
        });
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => activeSession),
          createSession: vi.fn(async (opts: { id?: string; resumeSessionId?: string }) => {
            createdOpts.push({ ...opts });
            const next = harnessSequence[createCall] ?? fourthHarness.session;
            createCall += 1;
            activeSession = next;
            return next;
          }),
          closeSessionIfCurrent,
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });

        catalogRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
          acquirePendingAgentSwitch: vi.fn(async () => () => {}),
          prepareUnhealthySession: vi.fn(async () => false),
        });
        const firstDone = vi.fn();
        await catalogRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'first prompt hits stale catalog',
          attachments: [],
          userMessageId: 'msg-agy-catalog-1',
          prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'client-agy-catalog-1' },
          onTurnComplete: firstDone,
        });
        await vi.advanceTimersByTimeAsync(0);

        firstHarness.emit({ type: 'error', data: staleCatalogError });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(closeSessionIfCurrent).toHaveBeenCalledWith(firstHarness.session, 'runtime-refresh');
        expect(sentMessages[1]).toEqual({ type: 'user', content: 'first prompt hits stale catalog' });

        Object.assign(secondHarness.session, { resumedFromNativeSession: true });
        secondHarness.emit({ type: 'error', data: staleCatalogError });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(closeSessionIfCurrent).toHaveBeenCalledWith(secondHarness.session, 'runtime-refresh');
        expect(sentMessages[2]).toEqual({ type: 'user', content: 'first prompt hits stale catalog' });

        Object.assign(thirdHarness.session, { resumedFromNativeSession: true });
        thirdHarness.emit({ type: 'error', data: staleCatalogError });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(firstDone).toHaveBeenCalledTimes(1);
        expect(closeSessionIfCurrent).toHaveBeenCalledWith(
          thirdHarness.session,
          'runtime-refresh',
          { afterCurrentTurn: true },
        );

        const secondDone = vi.fn();
        await catalogRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'follow-up after catalog exhaustion',
          attachments: [],
          userMessageId: 'msg-agy-catalog-2',
          prePersistedUserMessage: { sessionId: SESSION_ID, clientId: 'client-agy-catalog-2' },
          onTurnComplete: secondDone,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(activeSession).toBe(fourthHarness.session);
        expect(sentMessages[3]).toEqual({ type: 'user', content: 'follow-up after catalog exhaustion' });

        fourthHarness.emit({ type: 'error', data: { ...staleCatalogError, sdkError: 'model_not_found' } });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(secondDone).toHaveBeenCalledTimes(1);
        expect(closeSessionIfCurrent).not.toHaveBeenCalledWith(
          fourthHarness.session,
          'runtime-refresh',
          { afterCurrentTurn: true },
        );
      } finally {
        await catalogRunner?.disposeAllSessions();
        mocks.desktopSessionRows.mockResolvedValue([]);
        vi.useRealTimers();
      }
    });

    it.each([
      { path: 'prepared', prepareUnhealthySession: vi.fn(async () => undefined), hardDisabled: false },
      { path: 'pre-wire', prepareUnhealthySession: undefined, hardDisabled: false },
      { path: 'explicit stop', prepareUnhealthySession: undefined, hardDisabled: true },
    ])('checks cold IM authorization after the $path route switch and before wiring', async ({ prepareUnhealthySession, hardDisabled }) => {
      const deadRow: ImSessionRow = {
        id: SESSION_ID,
        workingDir: '/tmp/workspace',
        workspaceKind: 'dialogue',
        agentKind: 'pi',
        model: 'grok-4.7',
        effort: 'high',
        permissionMode: 'bypassPermissions',
        fastMode: false,
        sdkSessionId: null,
        remoteHostId: null,
        providerId: 'custom-dead',
        agentDeviceId: null,
      };
      const healthyRow: ImSessionRow = {
        ...deadRow,
        providerId: 'custom-healthy',
        model: 'grok-4.7',
      };
      let currentRow = deadRow;
      let switchSucceeds = true;
      let landing = healthyRow;
      const sentMessages: unknown[] = [];
      const createdOpts: Array<{ providerId?: string | null }> = [];
      const harness = createSessionHarness(async (msg) => {
        sentMessages.push(msg);
        return { accepted: true };
      }, SESSION_ID);

      mocks.findActiveSession.mockImplementation(async () => currentRow);
      mocks.peekSessionById.mockImplementation(async () => currentRow);
      mocks.listProviders.mockResolvedValue([
        {
          id: 'custom-dead',
          name: 'Dead',
          type: 'openai-compatible',
          connected: false,
          agents: ['pi'],
          routing: { pi: { authStrategy: 'api-key-header' } },
          models: { pi: [{ id: 'grok-4.7', name: 'Grok 4.7', mode: 'chat' }] },
        },
        {
          id: 'custom-healthy',
          name: 'Healthy',
          type: 'openai-compatible',
          connected: true,
          agents: ['pi'],
          routing: { pi: { authStrategy: 'api-key-header' } },
          models: { pi: [{ id: 'grok-4.7', name: 'Grok 4.7', mode: 'chat' }] },
        },
      ]);
      mocks.hasCustomProviderKey.mockImplementation((id: string) => id === 'custom-healthy');
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => undefined),
        createSession: vi.fn(async (opts: { providerId?: string | null }) => {
          createdOpts.push(opts);
          return harness.session;
        }),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn(() => () => {}),
      });

      const releaseSwitch = vi.fn();
      const acquirePendingAgentSwitch = vi.fn(async () => {
        if (switchSucceeds) currentRow = landing;
        return releaseSwitch;
      });
      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        acquirePendingAgentSwitch,
        prepareUnhealthySession,
        canUseModelGroupOverloadFallback: vi.fn(async () => !hardDisabled),
        isChannelBoundSourceDisabled: vi.fn(async () => hardDisabled && currentRow === deadRow),
      });

      const okDispatch = await localRunner.dispatchAgentTurn({
        botContextId: BOT_ID,
        userId: USER_ID,
        text: '测试智能路由发前切源',
        attachments: [],
        userMessageId: 'msg-smart-auth-1',
        queueMode: 'external',
        beforeProviderStart: async () => {},
      });
      expect(okDispatch.kind).toBe('accepted');
      expect(acquirePendingAgentSwitch).toHaveBeenCalled();
      expect(createdOpts[0]?.providerId).toBe('custom-healthy');
      expect(sentMessages).toHaveLength(1);
      harness.emit({ type: 'text', data: { text: '切源回复成功', isFinal: true } });
      harness.emit({ type: 'done', data: {} });
      if (okDispatch.kind === 'accepted') await okDispatch.terminal;
      if (hardDisabled) {
        landing = deadRow;
        const unauthorizedLanding = await localRunner.dispatchAgentTurn({
          botContextId: BOT_ID, userId: USER_ID, text: 'Switch after authorization',
          attachments: [], userMessageId: 'msg-smart-auth-warm', queueMode: 'external',
          beforeProviderStart: async () => {},
        });
        expect(unauthorizedLanding).toEqual({ kind: 'rejected', reason: 'missing_auth' });
        expect(sentMessages).toHaveLength(1);
      }
      await localRunner.disposeAllSessions();

      currentRow = deadRow;
      switchSucceeds = false;
      acquirePendingAgentSwitch.mockClear();
      releaseSwitch.mockClear();
      createdOpts.length = 0;
      sentMessages.length = 0;
      const rejectedDispatch = await localRunner.dispatchAgentTurn({
        botContextId: BOT_ID,
        userId: USER_ID,
        text: '全员不可用时仍应报缺授权',
        attachments: [],
        userMessageId: 'msg-smart-auth-2',
        queueMode: 'external',
        beforeProviderStart: async () => {},
      });
      expect(rejectedDispatch).toEqual({ kind: 'rejected', reason: 'missing_auth' });
      expect(acquirePendingAgentSwitch).toHaveBeenCalledOnce();
      expect(releaseSwitch).toHaveBeenCalledOnce();
      expect(createdOpts).toHaveLength(0);
      expect(sentMessages).toHaveLength(0);
      await localRunner.disposeAllSessions();
    });
  });

  describe('permission prompts and stream preservation', () => {
    const makeStreamHandle = (id: string) => ({
      messageId: id,
      append: vi.fn(),
      replace: vi.fn(),
      finalize: vi.fn(async (_text: string, _opts?: unknown) => undefined),
      addExtraImageAbsPath: vi.fn(),
      close: vi.fn(),
    });

    it('keeps a single group stream across consecutive and overlapping owner-DM permissions without splitting', async () => {
      const h = setupSession(async () => ({ accepted: true }));
      const stream = makeStreamHandle('tg-group-stream-1');
      const groupIm = {
        ...mocks.feishuIm,
        startStreamingText: vi.fn(async () => stream),
        sendInteractiveCard: vi.fn(async () => ({ messageId: 'dm-card-1' })),
        updateInteractiveCard: vi.fn(async () => undefined),
        routesOwnerDmCard: vi.fn((lane: string) => lane.startsWith('g/')),
      };
      mocks.buildPermissionCard.mockImplementation((req: { toolName: string }) => ({
        title: `Approve ${req.toolName}`,
        body: `Allow ${req.toolName}?`,
        buttons: [{ id: 'allow', label: '允许' }],
      }));
      const decideByRequestId = new Map<string, (decision: InteractionDecision) => void>();
      mocks.registerPendingExternal.mockImplementation(
        (requestId: string, _kind: string, _msgId: string, decide: (decision: InteractionDecision) => void) => {
          decideByRequestId.set(requestId, decide);
        },
      );
      const telegramLikeAdapter: ImChannelAdapter = {
        ...fakeAdapter,
        channel: 'telegram',
        im: groupIm as unknown as ChannelIM,
        output: { kind: 'rich-card', im: groupIm as unknown as ChannelIM },
        ui: {
          ...ui,
          cards: {
            ...ui.cards,
            permission: { ...ui.cards.permission, dmRoutedNotice: undefined },
          },
        },
      };
      const localRunner = createTurnRunner(telegramLikeAdapter, fakeRepo, fakeCards);
      try {
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: 'tg-bot',
          userId: 'g/-100200',
          userMessageId: '-100200:90',
          text: 'check this pdf',
          attachments: [],
          onTurnComplete,
        });

        h.emit({ type: 'tool_use', data: { toolName: 'WebFetch', toolUseId: 'tu-1', input: { url: 'https://example.com/a.pdf' } } });
        h.emit({ type: 'text', data: { text: '我先看一下这份文档。', isFinal: true } });
        await waitForAssertion(() => expect(groupIm.startStreamingText).toHaveBeenCalledTimes(1));

        const perm1 = h.dispatchInteraction({ kind: 'permission', requestId: 'perm-1', toolName: 'WebFetch', input: { url: 'https://example.com/a.pdf' } });
        const perm2 = h.dispatchInteraction({ kind: 'permission', requestId: 'perm-2', toolName: 'Bash', input: { command: 'pdftotext a.pdf' } });
        await waitForAssertion(() => expect(groupIm.sendInteractiveCard).toHaveBeenCalledTimes(2));
        expect(stream.finalize).not.toHaveBeenCalled();
        expect(groupIm.startStreamingText).toHaveBeenCalledTimes(1);
        expect(groupIm.sendInteractiveCard).toHaveBeenNthCalledWith(
          1,
          'g/-100200',
          expect.objectContaining({ title: 'Approve WebFetch' }),
          expect.objectContaining({ deliverToOwnerDm: true, ownerDmSourceMessageId: '-100200:90' }),
        );
        await waitForAssertion(() => {
          expect(String(stream.replace.mock.calls.at(-1)?.[0] ?? '')).toContain('等待授权 · 需要你确认');
        });

        decideByRequestId.get('perm-1')!({ kind: 'permission', behavior: 'allow' });
        await expect(perm1).resolves.toMatchObject({ behavior: 'allow' });
        await flushMicrotasks();
        expect(String(stream.replace.mock.calls.at(-1)?.[0] ?? '')).toContain('等待授权 · 需要你确认');

        decideByRequestId.get('perm-2')!({ kind: 'permission', behavior: 'allow' });
        await expect(perm2).resolves.toMatchObject({ behavior: 'allow' });
        await waitForAssertion(() => {
          expect(String(stream.replace.mock.calls.at(-1)?.[0] ?? '')).not.toContain('等待授权 · 需要你确认');
        });
        expect(stream.finalize).not.toHaveBeenCalled();

        h.emit({ type: 'tool_use', data: { toolName: 'Read', toolUseId: 'tu-2', input: { path: '/tmp/a.txt' } } });
        const perm3 = h.dispatchInteraction({ kind: 'permission', requestId: 'perm-3', toolName: 'Read', input: { path: '/tmp/a.txt' } });
        await waitForAssertion(() => expect(groupIm.sendInteractiveCard).toHaveBeenCalledTimes(3));
        await waitForAssertion(() => {
          expect(String(stream.replace.mock.calls.at(-1)?.[0] ?? '')).toContain('等待授权 · 需要你确认');
        });
        decideByRequestId.get('perm-3')!({ kind: 'permission', behavior: 'allow' });
        await expect(perm3).resolves.toMatchObject({ behavior: 'allow' });

        h.emit({ type: 'text', data: { text: '完整总结如下：一切正常。', isFinal: true } });
        h.emit({ type: 'done', data: {} });
        await waitForAssertion(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));

        expect(groupIm.startStreamingText).toHaveBeenCalledTimes(1);
        expect(stream.finalize).toHaveBeenCalledTimes(1);
        expect(stream.finalize).toHaveBeenCalledWith(
          '完整总结如下：一切正常。',
          expect.anything(),
        );
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('clears the in-place awaiting-permission notice when a group turn terminates with an error', async () => {
      const h = setupSession(async () => ({ accepted: true }));
      const stream = makeStreamHandle('tg-group-stream-err');
      const groupIm = {
        ...mocks.feishuIm,
        startStreamingText: vi.fn(async () => stream),
        sendInteractiveCard: vi.fn(async () => ({ messageId: 'dm-card-err' })),
        updateInteractiveCard: vi.fn(async () => undefined),
        routesOwnerDmCard: vi.fn((lane: string) => lane.startsWith('g/')),
      };
      mocks.buildPermissionCard.mockReturnValue({
        title: 'Approve Bash',
        body: 'Allow Bash?',
        buttons: [{ id: 'allow', label: '允许' }],
      });
      const telegramLikeAdapter: ImChannelAdapter = {
        ...fakeAdapter,
        channel: 'telegram',
        im: groupIm as unknown as ChannelIM,
        output: { kind: 'rich-card', im: groupIm as unknown as ChannelIM },
        ui: {
          ...ui,
          cards: {
            ...ui.cards,
            permission: { ...ui.cards.permission, dmRoutedNotice: undefined },
          },
        },
      };
      const localRunner = createTurnRunner(telegramLikeAdapter, fakeRepo, fakeCards);
      try {
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: 'tg-bot',
          userId: 'g/-100200',
          userMessageId: '-100200:91',
          text: 'run command',
          attachments: [],
          onTurnComplete,
        });
        h.emit({ type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'tu-err', input: { command: 'ls' } } });
        const permPromise = h.dispatchInteraction({ kind: 'permission', requestId: 'perm-err', toolName: 'Bash', input: { command: 'ls' } });
        await waitForAssertion(() => {
          expect(String(stream.replace.mock.calls.at(-1)?.[0] ?? '')).toContain('等待授权 · 需要你确认');
        });

        h.emit({ type: 'error', data: { message: 'boom', isTerminal: true } });
        await waitForAssertion(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
        await permPromise;

        expect(stream.finalize).toHaveBeenCalledTimes(1);
        const finalizedText = String(stream.finalize.mock.calls[0]?.[0] ?? '');
        expect(finalizedText).toContain('boom');
        expect(finalizedText).not.toContain('等待授权 · 需要你确认');
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it.each([false, true])('delivers queued images on terminal error after ending the interaction stream (opener consumed: %s)', async (openerConsumed) => {
      const h = setupSession(async () => ({ accepted: true }));
      const stream = makeStreamHandle('dm-stream-error');
      const generatedImage = '/media/terminal-error.png';
      const inputMessageId = '111:10';
      const dmIm = {
        ...mocks.feishuIm,
        startStreamingText: vi.fn(async () => stream),
        sendInteractiveCard: vi.fn(async () => ({ messageId: 'dm-card-error' })),
        getPendingOpenerTrigger: vi.fn(() => openerConsumed ? inputMessageId : undefined),
        consumePendingOpenerCard: vi.fn(async () => openerConsumed),
        sendText: vi.fn(async () => ({ messageId: 'error-text' })),
        sendFile: vi.fn(async () => ({ ok: true })),
      };
      mocks.resolveXdtImageUrl.mockReturnValue({ absPath: generatedImage });
      mocks.buildPermissionCard.mockReturnValue({
        title: 'Allow Read?', body: 'Read file', buttons: [{ id: 'allow', label: '允许' }],
      });
      const localRunner = createTurnRunner({
        ...fakeAdapter,
        im: dmIm as unknown as ChannelIM,
        output: { kind: 'rich-card', im: dmIm as unknown as ChannelIM },
      }, fakeRepo, fakeCards);
      try {
        const turn = await localRunner.dispatchAgentTurn({
          botContextId: 'fs-bot', userId: '111', userMessageId: inputMessageId, text: 'read file', attachments: [],
          queueMode: 'external', beforeProviderStart: async () => undefined,
        });
        h.emit({ type: 'tool_result_full', data: { fullText: '{"xdt_image_url":"xdt-image://terminal-error.png"}' } });
        h.emit({ type: 'text', data: { text: '先读文件。![](xdt-image://terminal-error.png)', isFinal: true } });
        const permission = h.dispatchInteraction({ kind: 'permission', requestId: 'perm-media-error', toolName: 'Read', input: { path: 'file.ts' } });
        await waitForAssertion(() => expect(dmIm.sendInteractiveCard).toHaveBeenCalledTimes(1));
        expect(stream.finalize).toHaveBeenCalledExactlyOnceWith('先读文件。');
        expect(stream.addExtraImageAbsPath).not.toHaveBeenCalled();

        h.emit({ type: 'error', data: { message: 'terminal failure', isTerminal: true } });
        expect(turn.kind).toBe('accepted');
        if (turn.kind === 'accepted') await expect(turn.terminal).resolves.toMatchObject({ kind: 'error' });
        await permission;
        if (openerConsumed) {
          expect(dmIm.consumePendingOpenerCard).toHaveBeenCalledExactlyOnceWith('111', expect.stringContaining('terminal failure'));
          expect(dmIm.sendText).not.toHaveBeenCalled();
        } else {
          expect(dmIm.sendText).toHaveBeenCalledExactlyOnceWith('111', expect.stringContaining('terminal failure'), expect.anything());
        }
        expect(dmIm.startStreamingText).toHaveBeenCalledTimes(1);
        expect(dmIm.sendFile).toHaveBeenCalledExactlyOnceWith('111', generatedImage, undefined, { threadTs: undefined });
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('awaits pending stream start, recalls empty activity carrier, and strips activity header on in-chat interactions', async () => {
      const h = setupSession(async () => ({ accepted: true }));
      const firstDeferred = deferred<ReturnType<typeof makeStreamHandle>>();
      const stream1 = makeStreamHandle('dm-stream-1');
      const stream2 = makeStreamHandle('dm-stream-2');
      const stream3 = makeStreamHandle('dm-stream-3');
      const streams = [stream2, stream3];
      const dmIm = {
        ...mocks.feishuIm,
        startStreamingText: vi.fn()
          .mockImplementationOnce(() => firstDeferred.promise)
          .mockImplementation(async () => streams.shift() ?? makeStreamHandle('extra')),
        sendInteractiveCard: vi.fn(async () => ({ messageId: 'dm-card' })),
        updateInteractiveCard: vi.fn(async () => undefined),
        routesOwnerDmCard: vi.fn((lane: string) => lane.startsWith('g/')),
      };
      mocks.buildPermissionCard.mockReturnValue({
        title: 'Approve Bash',
        body: 'Allow Bash?',
        verbatim: { text: 'ls', full: 'ls' },
        buttons: [{ id: 'allow', label: '允许' }],
      });
      const decideByRequestId = new Map<string, (decision: InteractionDecision) => void>();
      mocks.registerPendingExternal.mockImplementation(
        (requestId: string, _kind: string, _msgId: string, decide: (decision: InteractionDecision) => void) => {
          decideByRequestId.set(requestId, decide);
        },
      );
      const dmAdapter: ImChannelAdapter = {
        ...fakeAdapter,
        channel: 'telegram',
        im: dmIm as unknown as ChannelIM,
        output: { kind: 'rich-card', im: dmIm as unknown as ChannelIM },
        ui: {
          ...ui,
          cards: {
            ...ui.cards,
            permission: { ...ui.cards.permission, dmRoutedNotice: undefined },
          },
        },
      };
      const localRunner = createTurnRunner(dmAdapter, fakeRepo, fakeCards);
      try {
        const onTurnComplete = vi.fn();
        await localRunner.runAgentTurn({
          botContextId: 'tg-bot',
          userId: '111',
          userMessageId: '111:10',
          text: 'run in dm',
          attachments: [],
          onTurnComplete,
        });

        h.emit({ type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'dm-tu-1', input: { command: 'ls' } } });
        const perm1 = h.dispatchInteraction({ kind: 'permission', requestId: 'dm-perm-1', toolName: 'Bash', input: { command: 'ls' } });
        await flushMicrotasks();
        expect(dmIm.sendInteractiveCard).not.toHaveBeenCalled();
        firstDeferred.resolve(stream1);
        await waitForAssertion(() => expect(dmIm.sendInteractiveCard).toHaveBeenCalledTimes(1));
        expect(stream1.finalize).toHaveBeenCalledWith('');
        decideByRequestId.get('dm-perm-1')!({ kind: 'permission', behavior: 'allow' });
        await expect(perm1).resolves.toMatchObject({ behavior: 'allow' });
        await waitForAssertion(() => expect(fakeCards.buildResolvedPermissionCard).toHaveBeenLastCalledWith(
          expect.objectContaining({ verbatim: { text: 'ls', full: 'ls' } }), expect.any(String),
        ));

        const generatedImage = '/media/generated.png';
        mocks.resolveXdtImageUrl.mockImplementation((url: string) => ({
          absPath: url.includes('generated.png') ? generatedImage : '/media/inline-only.png',
        }));
        h.emit({ type: 'tool_use', data: { toolName: 'Read', toolUseId: 'dm-tu-2', input: { path: 'a.ts' } } });
        h.emit({ type: 'tool_result_full', data: { fullText: '{"xdt_image_url":"xdt-image://generated.png"}' } });
        h.emit({ type: 'text', data: {
          text: '先查一下日志。![](xdt-image://generated.png)\n\n![](xdt-image://inline-only.png)', isFinal: true,
        } });
        await waitForAssertion(() => expect(dmIm.startStreamingText).toHaveBeenCalledTimes(2));
        const perm2 = h.dispatchInteraction({ kind: 'permission', requestId: 'dm-perm-2', toolName: 'Read', input: { path: 'a.ts' } });
        await waitForAssertion(() => expect(dmIm.sendInteractiveCard).toHaveBeenCalledTimes(2));
        expect(stream2.finalize).toHaveBeenCalledTimes(1);
        expect(stream2.finalize).toHaveBeenCalledWith('先查一下日志。\n\n![](xdt-image://inline-only.png)');
        expect(String(stream2.finalize.mock.calls[0]?.[0])).not.toContain('工作中');
        decideByRequestId.get('dm-perm-2')!({ kind: 'permission', behavior: 'allow' });
        await expect(perm2).resolves.toMatchObject({ behavior: 'allow' });

        h.emit({ type: 'text', data: { text: '日志正常。', isFinal: true } });
        h.emit({ type: 'done', data: {} });
        await waitForAssertion(() => expect(onTurnComplete).toHaveBeenCalledTimes(1));
        expect(stream3.finalize).toHaveBeenCalledWith('日志正常。', expect.anything());
        expect(stream3.addExtraImageAbsPath).toHaveBeenCalledExactlyOnceWith(generatedImage);
        expect(stream3.addExtraImageAbsPath).toHaveBeenCalledBefore(stream3.finalize);
      } finally {
        await localRunner.disposeAllSessions();
      }

      const feishuGroupStream = makeStreamHandle('fs-group-stream');
      const feishuFinalStream = makeStreamHandle('fs-final-stream');
      const generatedImage = '/media/generated.png';
      mocks.resolveXdtImageUrl.mockReturnValue({ absPath: generatedImage });
      const feishuGroupIm = {
        ...mocks.feishuIm,
        startStreamingText: vi.fn(async () => feishuFinalStream)
          .mockResolvedValueOnce(feishuGroupStream),
        sendInteractiveCard: vi.fn(async () => ({ messageId: 'fs-dm-card' })),
        updateInteractiveCard: vi.fn(async () => undefined),
        sendText: vi.fn(async () => ({ messageId: 'fs-notice-1' })),
        routesOwnerDmCard: vi.fn((lane: string) => lane.startsWith('g/')),
      };
      const feishuAdapter: ImChannelAdapter = {
        ...fakeAdapter,
        im: feishuGroupIm as unknown as ChannelIM,
        output: { kind: 'rich-card', im: feishuGroupIm as unknown as ChannelIM },
      };
      const h2 = setupSession(async () => ({ accepted: true }));
      const feishuRunner = createTurnRunner(feishuAdapter, fakeRepo, fakeCards);
      try {
        await feishuRunner.runAgentTurn({
          botContextId: 'fs-bot',
          userId: 'g/oc_group1',
          userMessageId: 'om_1',
          text: 'feishu group run',
          attachments: [],
        });
        h2.emit({ type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'fs-tu-1', input: { command: 'ls' } } });
        h2.emit({ type: 'tool_result_full', data: { fullText: '{"xdt_image_url":"xdt-image://generated.png"}' } });
        await waitForAssertion(() => expect(feishuGroupIm.startStreamingText).toHaveBeenCalledTimes(1));
        const perm = h2.dispatchInteraction({ kind: 'permission', requestId: 'fs-perm-1', toolName: 'Bash', input: { command: 'ls' } });
        await waitForAssertion(() => expect(feishuGroupIm.sendText).toHaveBeenCalledTimes(1));
        expect(feishuGroupStream.finalize).toHaveBeenCalledWith('');
        expect(feishuGroupStream.addExtraImageAbsPath).not.toHaveBeenCalled();
        decideByRequestId.get('fs-perm-1')!({ kind: 'permission', behavior: 'allow' });
        await expect(perm).resolves.toMatchObject({ behavior: 'allow' });
        h2.emit({ type: 'done', data: {} });
        await waitForAssertion(() => expect(feishuFinalStream.finalize).toHaveBeenCalledWith(''));
        expect(feishuFinalStream.addExtraImageAbsPath).toHaveBeenCalledExactlyOnceWith(generatedImage);
        expect(feishuFinalStream.addExtraImageAbsPath).toHaveBeenCalledBefore(feishuFinalStream.finalize);
      } finally {
        await feishuRunner.disposeAllSessions();
      }
    });

    it('localizes pinned offline remote wiring errors and auto-switches Smart Routing sessions off offline computers', async () => {
      setMainLocale('zh-CN');
      const restoreBinding = bindImRuntimeFixture({
        maker: getMaker,
        createSession: options => getMaker().createSession(options),
        sessionControl: control,
        listProviders: mocks.listProviders,
        persistUserMessage,
        persistDispatchError: mocks.persistDispatchError,
        readGatewayKey: readXdGatewayApiKey,
        interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
        pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
        readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
        resolveDeviceName: (id) => (id === 'peer-mac-mini' ? 'Cindy’s Mac mini' : null),
        resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
      });
      mocks.readRemoteProviderRoute.mockResolvedValue({ provider: { id: 'anthropic', name: 'Anthropic' } });
      try {
      const offlineErr = new Error(
        '[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline\nrequestedTarget=2c64537c; channel=maker:remote-agent:v1',
      );
      const baseOfflineRow: ImSessionRow = {
        id: 'sess-im-offline-pinned',
        agentKind: 'claude-code',
        workingDir: 'F:\\XDMaker',
        model: 'claude-opus-4-6',
        effort: '',
        permissionMode: 'bypassPermissions',
        fastMode: false,
        sdkSessionId: null,
        providerId: 'anthropic',
        agentDeviceId: 'peer-mac-mini',
      };
      const pinnedRepo: ImSessionRepo = {
        ...fakeRepo,
        findActiveSession: vi.fn(async () => baseOfflineRow),
        peekSessionById: vi.fn(async () => baseOfflineRow),
      };
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => undefined),
        createSession: vi.fn(async () => { throw offlineErr; }),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn(() => () => {}),
      });
      const pinnedRunner = createTurnRunner(fakeAdapter, pinnedRepo, fakeCards);
      try {
        const onTurnComplete = vi.fn();
        await pinnedRunner.runAgentTurn({
          botContextId: 'bot-offline',
          userId: 'ou_offline_user',
          text: '帮我搞',
          attachments: [],
          userMessageId: 'msg-im-offline-pinned',
          onTurnComplete,
        });
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-im-offline-pinned', 'reaction-1');
        expect(onTurnComplete).toHaveBeenCalledOnce();
        const sentText = String(mocks.feishuIm.sendText.mock.calls.at(-1)?.[1] ?? '');
        expect(sentText).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
        expect(sentText).toContain('/model');
        expect(sentText).not.toContain('REMOTE_AGENT_OFFLINE');
        expect(sentText).not.toContain('requestedTarget=');

        const externalDispatch = await pinnedRunner.dispatchAgentTurn({
          botContextId: 'bot-offline',
          userId: 'ou_offline_user',
          text: '帮我搞',
          attachments: [],
          userMessageId: 'msg-im-offline-pinned-ext',
          queueMode: 'external',
          beforeProviderStart: async () => undefined,
          onTurnComplete,
        });
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-im-offline-pinned-ext', 'reaction-1');
        expect(onTurnComplete).toHaveBeenCalledTimes(2);
        expect(externalDispatch.kind).toBe('rejected');
        if (externalDispatch.kind === 'rejected') {
          expect(externalDispatch.notice).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
          expect(externalDispatch.notice).toContain('/model');
          expect(externalDispatch.notice).not.toContain('REMOTE_AGENT_OFFLINE');
        }
      } finally {
        await pinnedRunner.disposeAllSessions();
      }

      let coldLockHeld = false;
      let currentRow: ImSessionRow = {
        ...baseOfflineRow,
        id: 'sess-im-offline-switch',
      };
      const switchedHarness = createSessionHarness(async () => ({ accepted: true }), 'sess-im-offline-switch');
      const createSessionSpy = vi.fn(async () => {
        expect(coldLockHeld).toBe(true);
        if (currentRow.agentDeviceId === 'peer-mac-mini') throw offlineErr;
        return switchedHarness.session;
      });
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => (currentRow.agentDeviceId ? undefined : switchedHarness.session)),
        createSession: createSessionSpy,
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });
      const switchRepo: ImSessionRepo = {
        ...fakeRepo,
        findActiveSession: vi.fn(async () => currentRow),
        peekSessionById: vi.fn(async () => currentRow),
      };
      const tryModelGroupOverloadFallback = vi.fn(async (_sessionId: string, { isCurrent }: { isCurrent?: () => boolean }) => {
        expect(coldLockHeld).toBe(false);
        expect(isCurrent?.()).toBe(true);
        currentRow = { ...currentRow, agentDeviceId: null, providerId: 'xd', model: 'claude-opus-4-7' };
        return {
          outcome: 'switched' as const,
          sourceSwitch: { from: 'Claude · Mac mini', to: 'Claude · Mac Studio' },
        };
      });
      const switchRunner = createTurnRunner(fakeAdapter, switchRepo, fakeCards, {
        prepareUnhealthySession: vi.fn(async () => false),
        acquirePendingAgentSwitch: vi.fn(async () => {
          coldLockHeld = true;
          return () => { coldLockHeld = false; };
        }),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback,
      });
      try {
        const dispatch = await switchRunner.dispatchAgentTurn({
          botContextId: 'bot-offline',
          userId: 'ou_offline_user',
          text: '切到在线电脑',
          attachments: [],
          userMessageId: 'msg-im-offline-switch',
          queueMode: 'external',
          beforeProviderStart: async () => undefined,
        });
        expect(dispatch.kind).toBe('accepted');
        expect(tryModelGroupOverloadFallback).toHaveBeenCalledWith(
          'sess-im-offline-switch',
          expect.objectContaining({
            accountUnavailable: true,
            locationUnavailable: true,
            fallbackReason: 'unavailable',
          }),
        );
        expect(createSessionSpy).toHaveBeenCalledTimes(2);
        expect(switchedHarness.send).toHaveBeenCalledTimes(1);
        expect(coldLockHeld).toBe(false);

        currentRow = { ...baseOfflineRow, id: 'sess-im-offline-switch' };
        tryModelGroupOverloadFallback.mockImplementationOnce(async (_sessionId, { isCurrent }) => {
          expect(coldLockHeld).toBe(false);
          expect(await switchRunner.stopActiveTurn({ botContextId: 'bot-offline', userId: 'ou_offline_user' }))
            .toEqual({ stopped: true, droppedQueued: 0 });
          expect(isCurrent?.()).toBe(false);
          return { outcome: 'switched', sourceSwitch: { from: 'Claude · Mac mini', to: 'Claude · Mac Studio' } };
        });
        await switchRunner.disposeAllSessions();
        const aborted = await switchRunner.dispatchAgentTurn({
          botContextId: 'bot-offline',
          userId: 'ou_offline_user',
          text: '取消切换',
          attachments: [],
          userMessageId: 'msg-im-offline-switch-cancel',
          queueMode: 'external',
          beforeProviderStart: async () => undefined,
        });
        expect(aborted).toEqual({ kind: 'rejected', reason: 'aborted' });
        expect(createSessionSpy).toHaveBeenCalledTimes(3);
        expect(switchedHarness.send).toHaveBeenCalledTimes(1);
        expect(coldLockHeld).toBe(false);
      } finally {
        await switchRunner.disposeAllSessions();
      }

      mocks.persistDispatchError.mockClear();
      mocks.readRemoteProviderRoute.mockRejectedValueOnce(offlineErr);
      const authOfflineRunner = createTurnRunner(fakeAdapter, pinnedRepo, fakeCards, {
        prepareUnhealthySession: vi.fn(async () => false),
        acquirePendingAgentSwitch: vi.fn(async () => () => {}),
      });
      try {
        const dispatch = await authOfflineRunner.dispatchAgentTurn({
          botContextId: 'bot-offline',
          userId: 'ou_offline_user',
          text: '帮我搞',
          attachments: [],
          userMessageId: 'msg-im-auth-offline',
          queueMode: 'external',
          beforeProviderStart: async () => undefined,
        });
        expect(mocks.persistDispatchError).toHaveBeenCalledExactlyOnceWith(baseOfflineRow.id,
          expect.objectContaining({ source: 'session.remote-auth', reason: 'remote_agent_offline', message: expect.stringContaining('离线') }));
        expect(dispatch.kind).toBe('rejected');
        if (dispatch.kind === 'rejected') {
          expect(dispatch.reason).toBe('remote_agent_offline');
          expect(dispatch.notice).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
          expect(dispatch.notice).not.toContain('REMOTE_AGENT_OFFLINE');
        }
        mocks.feishuIm.removeMessageReaction.mockClear();
        mocks.readRemoteProviderRoute.mockRejectedValueOnce(offlineErr);
        mocks.feishuIm.sendText.mockRejectedValueOnce(new Error('feishu transient send error'));
        await expect(authOfflineRunner.runAgentTurn({
          botContextId: 'bot-offline',
          userId: 'ou_offline_user',
          text: '通知发送失败仍清理 ack',
          attachments: [],
          userMessageId: 'msg-im-auth-offline-send-fail',
          ackReactionIdPromise: Promise.resolve('rx-prewire-fail'),
          beforeProviderStart: async () => undefined,
        })).resolves.toBeUndefined();
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-im-auth-offline-send-fail', 'rx-prewire-fail');
      } finally {
        await authOfflineRunner.disposeAllSessions();
      }
      } finally {
        restoreBinding();
        bindImRuntimeFixture({
          maker: getMaker,
          createSession: options => getMaker().createSession(options),
          sessionControl: control,
          listProviders: mocks.listProviders,
          persistUserMessage,
          readGatewayKey: readXdGatewayApiKey,
          interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
          pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
          readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
          resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
        });
      }
    });

    it.each([
      'remote-auth', 'wiring', 'cold-prep', 'replacement-rejected', 'replacement-switched',
      'error-before-acceptance', 'done-before-acceptance', 'recovery-before-acceptance',
    ] as const)('reports the accepted pre-wire Smart Routing source only while the turn is active (%s)', async (stage) => {
      const restoreBinding = bindImRuntimeFixture({
        maker: getMaker,
        createSession: options => getMaker().createSession(options),
        sessionControl: control,
        listProviders: mocks.listProviders,
        persistUserMessage,
        readGatewayKey: readXdGatewayApiKey,
        interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
        pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
        readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
        resolveDeviceName: (id) => (id === 'peer-mac-mini' ? 'Cindy’s Mac mini' : null),
        resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
      });
      try {
        const offlineErr = new Error(
          '[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline\nrequestedTarget=peer-mac-mini; channel=maker:remote-agent:v1',
        );
        const baseOfflineRow: ImSessionRow = {
          id: 'sess-prewire-notice',
          agentKind: 'claude-code',
          workingDir: 'F:\\XDMaker',
          model: 'claude-opus-4-6',
          effort: '',
          permissionMode: 'bypassPermissions',
          fastMode: false,
          sdkSessionId: null,
          providerId: 'anthropic',
          agentDeviceId: 'peer-mac-mini',
        };
        const remoteAuthFails = stage !== 'wiring' && stage !== 'cold-prep';
        const replacementSwitched = stage === 'replacement-switched';
        const replacementRejected = stage === 'replacement-rejected';
        const terminalBeforeAcceptance = stage === 'error-before-acceptance' || stage === 'done-before-acceptance';
        const recoveryBeforeAcceptance = stage === 'recovery-before-acceptance';
        const runtimeRecoveryEligibility = deferred<boolean>();
        const onTurnComplete = vi.fn();
        const streamHandle = {
          messageId: `stream-${stage}`,
          append: vi.fn(),
          replace: vi.fn(),
          finalize: vi.fn(async (_text?: string) => undefined),
          close: vi.fn(),
        };
        mocks.feishuIm.startStreamingText.mockResolvedValue(streamHandle);
        let currentRow: ImSessionRow = { ...baseOfflineRow, id: `sess-prewire-notice-${stage}` };
        const switchedHarness = createSessionHarness(async () => ({ accepted: true }), currentRow.id);
        if (replacementRejected || terminalBeforeAcceptance || recoveryBeforeAcceptance) {
          switchedHarness.send.mockImplementationOnce(async (_message, opts) => {
            await opts?.afterTurnReserved?.();
            await opts?.beforeProviderStart?.();
            await opts?.onAccepted?.();
            if (replacementRejected) return { accepted: false, reason: 'provider-rejected-before-dispatch' };
            if (recoveryBeforeAcceptance) {
              switchedHarness.emit({ type: 'error', data: { message: offlineErr.message, isTerminal: true } });
              return { accepted: true };
            }
            switchedHarness.emit(stage === 'error-before-acceptance'
              ? { type: 'error', data: { code: 'SESSION_ERROR', message: 'replacement terminal failure', isTerminal: true } }
              : { type: 'done', data: null });
            await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledOnce());
            return { accepted: true };
          });
        }
        let coldAttempt = 0;
        mocks.readRemoteProviderRoute.mockImplementation(async () => {
          if (remoteAuthFails && currentRow.agentDeviceId === 'peer-mac-mini') throw offlineErr;
          return { provider: { id: 'anthropic', name: 'Anthropic' } };
        });
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => undefined),
          createSession: vi.fn(async () => {
            if (stage === 'wiring' && currentRow.agentDeviceId === 'peer-mac-mini') throw offlineErr;
            return switchedHarness.session;
          }),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        const stageRepo: ImSessionRepo = {
          ...fakeRepo,
          findActiveSession: vi.fn(async () => currentRow),
          peekSessionById: vi.fn(async () => currentRow),
        };
        const switches: string[] = [];
        const stageRunner = createTurnRunner(fakeAdapter, stageRepo, fakeCards, {
          prepareUnhealthySession: vi.fn(async () => false),
          acquirePendingAgentSwitch: vi.fn(async () => {
            coldAttempt += 1;
            if (stage === 'cold-prep' && coldAttempt === 1) throw offlineErr;
            if (replacementSwitched && coldAttempt === 3) throw offlineErr;
            return () => {};
          }),
          canUseModelGroupOverloadFallback: vi.fn(async () =>
            recoveryBeforeAcceptance && switches.length > 0 ? runtimeRecoveryEligibility.promise : true,
          ),
          tryModelGroupOverloadFallback: vi.fn(async () => {
            const from = currentRow.agentDeviceId === 'peer-mac-mini' ? 'Mac mini' : 'Mac Studio';
            const to = from === 'Mac mini' ? 'Mac Studio' : 'Mac Pro';
            switches.push(to);
            currentRow = { ...currentRow, agentDeviceId: null, providerId: 'xd', model: 'claude-opus-4-7' };
            return {
              outcome: 'switched' as const,
              sourceSwitch: { from: `Claude · ${from}`, to: `Claude · ${to}` },
            };
          }),
        });
        try {
          const dispatch = await stageRunner.dispatchAgentTurn({
            botContextId: `bot-${stage}`,
            userId: `ou_${stage}`,
            text: `测试 ${stage}`,
            attachments: [],
            userMessageId: `msg-${stage}`,
            onTurnComplete,
            queueMode: 'external',
            beforeProviderStart: async () => undefined,
          });
          if (replacementRejected) {
            expect(dispatch.kind).toBe('rejected');
            expect(switchedHarness.send).toHaveBeenCalledOnce();
            expect(mocks.feishuIm.startStreamingText).not.toHaveBeenCalled();
            expect(streamHandle.replace).not.toHaveBeenCalled();
            return;
          }
          expect(dispatch.kind).toBe('accepted');
          expect(switches).toEqual(replacementSwitched ? ['Mac Studio', 'Mac Pro'] : ['Mac Studio']);
          expect(switchedHarness.send).toHaveBeenCalledOnce();
          if (terminalBeforeAcceptance && dispatch.kind === 'accepted') {
            expect((await dispatch.terminal).kind).toBe(stage === 'error-before-acceptance' ? 'error' : 'done');
            expect(mocks.feishuIm.startStreamingText).not.toHaveBeenCalled();
            expect(streamHandle.replace).not.toHaveBeenCalled();
            if (stage === 'error-before-acceptance') {
              expect(mocks.feishuIm.sendText).toHaveBeenCalledExactlyOnceWith(
                `ou_${stage}`, expect.stringContaining('replacement terminal failure'), expect.anything(),
              );
            }
            return;
          }
          if (recoveryBeforeAcceptance) {
            expect(mocks.feishuIm.startStreamingText).not.toHaveBeenCalled();
            runtimeRecoveryEligibility.resolve(true);
            await vi.waitFor(() => expect(switchedHarness.send).toHaveBeenCalledTimes(2));
            expect(switches).toEqual(['Mac Studio', 'Mac Pro']);
          }
          expect(mocks.feishuIm.startStreamingText).toHaveBeenCalledOnce();
          const switchedAgain = replacementSwitched || recoveryBeforeAcceptance;
          const expectedNotice = switchedAgain
            ? 'Claude · Mac Studio 连不上，已换到 Claude · Mac Pro 继续'
            : 'Claude · Mac mini 连不上，已换到 Claude · Mac Studio 继续';
          await vi.waitFor(() => expect(streamHandle.replace).toHaveBeenCalledWith(expect.stringContaining(expectedNotice)));
          const notices = streamHandle.replace.mock.calls.map(([text]) => String(text));
          if (!recoveryBeforeAcceptance) expect(notices[0]).toContain(expectedNotice);
          if (switchedAgain) expect(notices.join('\n')).not.toContain('已换到 Claude · Mac Studio');
          switchedHarness.emit({ type: 'text', data: { text: `完成 ${stage}`, isFinal: true } });
          switchedHarness.emit({ type: 'done', data: null });
          if (dispatch.kind === 'accepted') await dispatch.terminal;
          expect(streamHandle.finalize).toHaveBeenCalledTimes(1);
          expect(String(streamHandle.finalize.mock.calls[0]?.[0] ?? '')).toContain(`完成 ${stage}`);
        } finally {
          await stageRunner.disposeAllSessions();
          runtimeRecoveryEligibility.resolve(false);
        }
      } finally {
        restoreBinding();
        bindImRuntimeFixture({
          maker: getMaker,
          createSession: options => getMaker().createSession(options),
          sessionControl: control,
          listProviders: mocks.listProviders,
          persistUserMessage,
          readGatewayKey: readXdGatewayApiKey,
          interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
          pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
          readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
          resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
        });
      }
    });

    it('localizes remote auth failures across new default routes, warm Smart Routing sessions, and warm companion bots with lock-safe fallback', async () => {
      const restoreBinding = bindImRuntimeFixture({
        maker: getMaker,
        createSession: options => getMaker().createSession(options),
        sessionControl: control,
        listProviders: mocks.listProviders,
        persistDispatchError: mocks.persistDispatchError,
        persistUserMessage,
        recordStartupError,
        readGatewayKey: readXdGatewayApiKey,
        interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
        pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
        readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
        resolveDeviceName: (id) => (id === 'peer-mac-mini' ? 'Cindy’s Mac mini' : null),
        resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
      });
      try {
        const offlineErr = new Error(
          '[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline\nrequestedTarget=2c64537c; channel=maker:remote-agent:v1',
        );
        const timeoutErr = new Error(
          '[REMOTE_AGENT_TIMEOUT] timed out waiting for remote response\nrequestedTarget=2c64537c; channel=maker:remote-agent:v1',
        );

        mocks.readRemoteProviderRoute.mockRejectedValueOnce(offlineErr);
        const newRouteRepo: ImSessionRepo = {
          ...fakeRepo,
          findActiveSession: vi.fn(async () => null),
          peekSessionById: vi.fn(async () => null),
          prepareNewSession: vi.fn(async (): Promise<ImSessionRow> => ({
            id: 'sess-new-offline-prepared',
            agentKind: 'claude-code',
            workingDir: 'F:\\XDMaker',
            model: 'claude-opus-4-6',
            effort: '',
            permissionMode: 'bypassPermissions',
            fastMode: false,
            sdkSessionId: null,
            providerId: 'anthropic',
            agentDeviceId: 'peer-mac-mini',
          })),
        };
        const newRouteRunner = createTurnRunner(fakeAdapter, newRouteRepo, fakeCards);
        try {
          const dispatch = await newRouteRunner.dispatchAgentTurn({
            botContextId: 'bot-new-offline',
            userId: 'ou_new_offline',
            text: '首条消息',
            attachments: [],
            userMessageId: 'msg-new-offline',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(dispatch.kind).toBe('rejected');
          if (dispatch.kind === 'rejected') {
            expect(dispatch.reason).toBe('remote_agent_offline');
            expect(dispatch.notice).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
            expect(dispatch.notice).not.toContain('REMOTE_AGENT_OFFLINE');
          }
          mocks.readRemoteProviderRoute.mockRejectedValueOnce(offlineErr);
          await newRouteRunner.runAgentTurn({
            botContextId: 'bot-new-offline',
            userId: 'ou_new_offline',
            text: '首条消息内部队列',
            attachments: [],
            userMessageId: 'msg-new-offline-internal',
          });
          const sent = String(mocks.feishuIm.sendText.mock.calls.at(-1)?.[1] ?? '');
          expect(sent).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
          expect(sent).not.toContain('未连接或连接已失效');
          mocks.feishuIm.removeMessageReaction.mockClear();
          mocks.readRemoteProviderRoute.mockRejectedValueOnce(offlineErr);
          mocks.feishuIm.sendText.mockRejectedValueOnce(new Error('feishu transient send error'));
          await expect(newRouteRunner.runAgentTurn({
            botContextId: 'bot-new-offline',
            userId: 'ou_new_offline',
            text: '新路由通知失败仍清理 ack',
            attachments: [],
            userMessageId: 'msg-new-offline-send-fail',
            ackReactionIdPromise: Promise.resolve('rx-new-fail'),
            beforeProviderStart: async () => {},
          })).resolves.toBeUndefined();
          expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-new-offline-send-fail', 'rx-new-fail');
        } finally {
          await newRouteRunner.disposeAllSessions();
        }

        let warmOnline = true;
        const warmRow: ImSessionRow = {
          id: 'sess-warm-smart-timeout',
          agentKind: 'claude-code',
          workingDir: 'F:\\XDMaker',
          model: 'claude-opus-4-6',
          effort: '',
          permissionMode: 'bypassPermissions',
          fastMode: false,
          sdkSessionId: null,
          providerId: 'anthropic',
          agentDeviceId: 'peer-mac-mini',
        };
        const warmHarness = createSessionHarness(async () => ({ accepted: true }), warmRow.id);
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => warmHarness.session),
          createSession: vi.fn(async () => warmHarness.session),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        mocks.readRemoteProviderRoute.mockImplementation(async () => {
          if (warmOnline) return { provider: { id: 'anthropic', name: 'Anthropic' } };
          throw timeoutErr;
        });
        const warmRepo: ImSessionRepo = {
          ...fakeRepo,
          findActiveSession: vi.fn(async () => warmRow),
          peekSessionById: vi.fn(async () => warmRow),
        };
        const warmFallbackSpy = vi.fn(async () => ({ outcome: 'unchanged' as const }));
        const warmRunner = createTurnRunner(fakeAdapter, warmRepo, fakeCards, {
          prepareUnhealthySession: vi.fn(async () => false),
          acquirePendingAgentSwitch: vi.fn(async () => () => {}),
          canUseModelGroupOverloadFallback: vi.fn(async () => true),
          tryModelGroupOverloadFallback: warmFallbackSpy,
        });
        try {
          const turn1 = await warmRunner.dispatchAgentTurn({
            botContextId: 'bot-warm',
            userId: 'ou_warm',
            text: '第一轮',
            attachments: [],
            userMessageId: 'msg-warm-1',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn1.kind).toBe('accepted');
          warmHarness.emit({ type: 'done', data: {} });
          if (turn1.kind === 'accepted') await turn1.terminal;

          warmOnline = false;
          const turn2 = await warmRunner.dispatchAgentTurn({
            botContextId: 'bot-warm',
            userId: 'ou_warm',
            text: '第二轮超时',
            attachments: [],
            userMessageId: 'msg-warm-2',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn2.kind).toBe('rejected');
          if (turn2.kind === 'rejected') {
            expect(turn2.reason).toBe('remote_agent_timeout');
            expect(turn2.notice).not.toContain('REMOTE_AGENT_TIMEOUT');
          }
          expect(warmFallbackSpy).not.toHaveBeenCalled();
          await warmRunner.runAgentTurn({
            botContextId: 'bot-warm',
            userId: 'ou_warm',
            text: '第二轮超时内部队列',
            attachments: [],
            userMessageId: 'msg-warm-2-internal',
          });
          const sent = String(mocks.feishuIm.sendText.mock.calls.at(-1)?.[1] ?? '');
          expect(sent).not.toContain('未连接或连接已失效');
          expect(sent).not.toContain('REMOTE_AGENT_TIMEOUT');
        } finally {
          await warmRunner.disposeAllSessions();
        }

        let companionRow: ImSessionRow = {
          id: 'sess-warm-companion-offline',
          agentKind: 'claude-code',
          workingDir: 'F:\\XDMaker',
          model: 'claude-opus-4-6',
          effort: '',
          permissionMode: 'bypassPermissions',
          fastMode: false,
          sdkSessionId: null,
          providerId: 'anthropic',
          agentDeviceId: 'peer-mac-mini',
        };
        let companionOnline = true;
        let companionLockHeld = false;
        const companionHarness1 = createSessionHarness(async () => ({ accepted: true }), companionRow.id);
        const companionHarness2 = createSessionHarness(async () => ({ accepted: true }), companionRow.id);
        let activeCompanionSession = companionHarness1.session;
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => activeCompanionSession),
          createSession: vi.fn(async () => activeCompanionSession),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        mocks.readRemoteProviderRoute.mockImplementation(async () => {
          if (companionOnline) return { provider: { id: 'anthropic', name: 'Anthropic' } };
          throw offlineErr;
        });
        const companionAdapter = {
          ...fakeAdapter,
          companionLane: () => ({ kind: 'owner-dm' as const }),
        };
        const companionRepo: ImSessionRepo = {
          ...fakeRepo,
          findActiveSession: vi.fn(async () => null),
          peekSessionById: vi.fn(async () => companionRow),
        };
        let pauseNextRefresh = false;
        const refreshGate: { markEntered?: () => void; release?: () => void } = {};
        const companionFallbackSpy = vi.fn(async (_sessionId: string, opts: { locationUnavailable?: boolean; allowBotFallback?: boolean }) => {
          expect(companionLockHeld).toBe(false);
          expect(opts.locationUnavailable).toBe(true);
          expect(opts.allowBotFallback).toBe(true);
          companionRow = { ...companionRow, agentDeviceId: null, providerId: 'xd', model: 'claude-opus-4-7' };
          activeCompanionSession = companionHarness2.session;
          if (pauseNextRefresh) {
            pauseNextRefresh = false;
            mocks.desktopSessionRows.mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  refreshGate.markEntered?.();
                  refreshGate.release = () => resolve([companionRow]);
                }),
            );
          }
          return {
            outcome: 'switched' as const,
            sourceSwitch: { from: 'Claude · Mac mini', to: 'Claude · Local' },
          };
        });
        const companionRunner = createTurnRunner(companionAdapter, companionRepo, fakeCards, {
          prepareUnhealthySession: vi.fn(async () => false),
          acquirePendingAgentSwitch: vi.fn(async () => {
            companionLockHeld = true;
            return () => { companionLockHeld = false; };
          }),
          canUseModelGroupOverloadFallback: vi.fn(async () => false),
          canUseBotRuntimeFallback: vi.fn(async () => true),
          tryModelGroupOverloadFallback: companionFallbackSpy,
          companion: {
            readBinding: () => 'bot-comp-1',
            resolveSession: vi.fn(async () => ({ ok: true as const, sessionId: companionRow.id, created: false })),
            archiveLane: vi.fn(async () => []),
          },
        });
        try {
          const turn1 = await companionRunner.dispatchAgentTurn({
            botContextId: 'bot-comp',
            userId: 'ou_comp',
            text: '伙伴第一轮',
            attachments: [],
            userMessageId: 'msg-comp-1',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn1.kind).toBe('accepted');
          companionHarness1.emit({ type: 'done', data: {} });
          if (turn1.kind === 'accepted') await turn1.terminal;

          companionOnline = false;
          const turn2 = await companionRunner.dispatchAgentTurn({
            botContextId: 'bot-comp',
            userId: 'ou_comp',
            text: '伙伴第二轮离线切源',
            attachments: [],
            userMessageId: 'msg-comp-2',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn2.kind).toBe('accepted');
          expect(companionFallbackSpy).toHaveBeenCalledTimes(1);
          expect(companionHarness2.send).toHaveBeenCalledTimes(1);
          expect(companionLockHeld).toBe(false);
          companionHarness2.emit({ type: 'done', data: {} });
          if (turn2.kind === 'accepted') await turn2.terminal;

          companionRow = { ...companionRow, agentDeviceId: 'peer-mac-mini', providerId: 'anthropic', model: 'claude-opus-4-6' };
          pauseNextRefresh = true;
          const refreshEntered = new Promise<void>((resolve) => {
            refreshGate.markEntered = resolve;
          });
          mocks.feishuIm.removeMessageReaction.mockClear();
          const stopTurnComplete = vi.fn();
          const turn3Promise = companionRunner.runAgentTurn({
            botContextId: 'bot-comp',
            userId: 'ou_comp',
            text: '刷新期间取消',
            attachments: [],
            userMessageId: 'msg-comp-3-stop',
            ackReactionIdPromise: Promise.resolve('rx-comp-3-stop'),
            onTurnComplete: stopTurnComplete,
            beforeProviderStart: async () => {},
          });
          try {
            await refreshEntered;
            expect(await companionRunner.stopActiveTurn({ botContextId: 'bot-comp', userId: 'ou_comp' })).toEqual({
              stopped: true,
              droppedQueued: 0,
            });
          } finally {
            refreshGate.release?.();
            await turn3Promise;
          }
          expect(companionHarness2.send).toHaveBeenCalledTimes(1);
          expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-comp-3-stop', 'rx-comp-3-stop');
          expect(stopTurnComplete).toHaveBeenCalledTimes(1);
        } finally {
          await companionRunner.disposeAllSessions();
        }

        const fixedCompanionRow: ImSessionRow = {
          ...companionRow,
          id: 'sess-warm-companion-fixed-offline',
          agentDeviceId: 'peer-mac-mini',
          providerId: 'anthropic',
          model: 'claude-opus-4-6',
        };
        let fixedCompanionOnline = true;
        const fixedCompHarness = createSessionHarness(async () => ({ accepted: true }), fixedCompanionRow.id);
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => fixedCompHarness.session),
          createSession: vi.fn(async () => fixedCompHarness.session),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        mocks.readRemoteProviderRoute.mockImplementation(async () => {
          if (fixedCompanionOnline) return { provider: { id: 'anthropic', name: 'Anthropic' } };
          throw offlineErr;
        });
        const fixedCompanionRepo: ImSessionRepo = {
          ...fakeRepo,
          findActiveSession: vi.fn(async () => null),
          peekSessionById: vi.fn(async () => fixedCompanionRow),
        };
        const fixedCompanionRunner = createTurnRunner(companionAdapter, fixedCompanionRepo, fakeCards, {
          prepareUnhealthySession: vi.fn(async () => false),
          acquirePendingAgentSwitch: vi.fn(async () => () => {}),
          canUseModelGroupOverloadFallback: vi.fn(async () => false),
          canUseBotRuntimeFallback: vi.fn(async () => false),
          companion: {
            readBinding: () => 'bot-comp-fixed',
            resolveSession: vi.fn(async () => ({ ok: true as const, sessionId: fixedCompanionRow.id, created: false })),
            archiveLane: vi.fn(async () => []),
          },
        });
        try {
          const turn1 = await fixedCompanionRunner.dispatchAgentTurn({
            botContextId: 'bot-comp-fixed',
            userId: 'ou_comp_fixed',
            text: '固定伙伴第一轮',
            attachments: [],
            userMessageId: 'msg-comp-fixed-1',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn1.kind).toBe('accepted');
          fixedCompHarness.emit({ type: 'done', data: {} });
          if (turn1.kind === 'accepted') await turn1.terminal;

          fixedCompanionOnline = false;
          const turn2 = await fixedCompanionRunner.dispatchAgentTurn({
            botContextId: 'bot-comp-fixed',
            userId: 'ou_comp_fixed',
            text: '固定伙伴第二轮离线',
            attachments: [],
            userMessageId: 'msg-comp-fixed-2',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn2.kind).toBe('rejected');
          if (turn2.kind === 'rejected') {
            expect(turn2.reason).toBe('remote_agent_offline');
            expect(turn2.notice).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
            expect(turn2.notice).not.toContain('REMOTE_AGENT_OFFLINE');
          }
          mocks.persistDispatchError.mockClear();
          await fixedCompanionRunner.runAgentTurn({
            botContextId: 'bot-comp-fixed',
            userId: 'ou_comp_fixed',
            text: '固定伙伴第二轮离线内部队列',
            attachments: [],
            userMessageId: 'msg-comp-fixed-2-internal',
          });
          const sent = String(mocks.feishuIm.sendText.mock.calls.at(-1)?.[1] ?? '');
          expect(sent).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
          expect(sent).not.toContain('未连接或连接已失效');
          expect(mocks.persistDispatchError).toHaveBeenCalledExactlyOnceWith(
            fixedCompanionRow.id,
            expect.objectContaining({
              source: 'session.remote-auth',
              reason: 'remote_agent_offline',
              message: expect.stringContaining('离线'),
            }),
          );

          const topicRecordSpy = vi.spyOn(readImRuntimePorts(), 'recordStartupError').mockImplementation(() => {});
          try {
            mocks.persistDispatchError.mockClear();
            await fixedCompanionRunner.runAgentTurn({
              botContextId: 'bot-comp-fixed',
              userId: 'g/oc_chat/omt_comp_offline',
              text: '话题固定伙伴离线',
              attachments: [],
              userMessageId: 'msg-comp-fixed-topic',
            });
            expect(topicRecordSpy).toHaveBeenCalledExactlyOnceWith(
              fixedCompanionRow.id,
              expect.stringContaining('离线'),
              expect.stringMatching(/^feishu-start:/),
              { source: 'session.remote-auth', reason: 'remote_agent_offline' },
            );

            topicRecordSpy.mockClear();
            mocks.persistDispatchError.mockClear();
            await fixedCompanionRunner.runAgentTurn({
              botContextId: 'bot-comp-fixed',
              userId: 'g/oc_chat/omt_comp_offline',
              text: '受保护话题固定伙伴离线',
              attachments: [],
              userMessageId: 'msg-comp-fixed-topic-protected',
              protectedContent: true,
            });
            expect(topicRecordSpy).not.toHaveBeenCalled();
            expect(mocks.persistDispatchError).not.toHaveBeenCalled();
          } finally {
            topicRecordSpy.mockRestore();
          }
        } finally {
          await fixedCompanionRunner.disposeAllSessions();
        }

        let preWireSyncRow: ImSessionRow = {
          id: 'sess-prewire-sync-offline',
          agentKind: 'claude-code',
          workingDir: 'F:\\XDMaker',
          model: 'claude-opus-4-6',
          effort: '',
          permissionMode: 'bypassPermissions',
          fastMode: false,
          sdkSessionId: null,
          providerId: 'xd',
          agentDeviceId: null,
        };
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => undefined),
          createSession: vi.fn(async () => { throw new Error('should not wire after remote auth failure'); }),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn(() => () => {}),
        });
        mocks.readRemoteProviderRoute.mockRejectedValue(offlineErr);
        const preWireSyncRepo: ImSessionRepo = {
          ...fakeRepo,
          findActiveSession: vi.fn(async () => preWireSyncRow),
          peekSessionById: vi.fn(async () => preWireSyncRow),
        };
        const preWireSyncRunner = createTurnRunner(fakeAdapter, preWireSyncRepo, fakeCards, {
          channelDefaultRoute: {
            previewSwitchTarget: vi.fn(async () => ({
              agentKind: 'claude-code' as const,
              model: 'claude-opus-4-7',
              effort: '',
              providerId: 'xd',
              agentDeviceId: null,
            })),
            syncBeforeWiring: vi.fn(async () => {
              preWireSyncRow = {
                ...preWireSyncRow,
                model: 'claude-opus-4-6',
                providerId: 'anthropic',
                agentDeviceId: 'peer-mac-mini',
              };
            }),
          },
        });
        try {
          mocks.persistDispatchError.mockClear();
          const dispatch = await preWireSyncRunner.dispatchAgentTurn({
            botContextId: 'bot-prewire-sync',
            userId: 'ou_prewire_sync',
            text: '同步后远端离线',
            attachments: [],
            userMessageId: 'msg-prewire-sync',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(dispatch.kind).toBe('rejected');
          if (dispatch.kind === 'rejected') {
            expect(dispatch.reason).toBe('remote_agent_offline');
            expect(dispatch.notice).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
            expect(dispatch.notice).not.toContain('REMOTE_AGENT_OFFLINE');
          }
          expect(mocks.persistDispatchError).toHaveBeenCalledExactlyOnceWith(
            preWireSyncRow.id,
            expect.objectContaining({
              source: 'session.remote-auth',
              reason: 'remote_agent_offline',
              message: expect.stringContaining('离线'),
            }),
          );
          const syncTopicRecordSpy = vi.spyOn(readImRuntimePorts(), 'recordStartupError').mockImplementation(() => {});
          try {
            preWireSyncRow = { ...preWireSyncRow, agentDeviceId: null, providerId: 'xd', model: 'claude-opus-4-6' };
            await preWireSyncRunner.runAgentTurn({
              botContextId: 'bot-prewire-sync',
              userId: 'g/oc_chat/omt_sync_offline',
              text: '同步后远端离线内部队列',
              attachments: [],
              userMessageId: 'msg-prewire-sync-internal',
            });
            const sent = String(mocks.feishuIm.sendText.mock.calls.at(-1)?.[1] ?? '');
            expect(sent).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
            expect(sent).not.toContain('未连接或连接已失效');
            expect(syncTopicRecordSpy).toHaveBeenCalledExactlyOnceWith(
              preWireSyncRow.id,
              expect.stringContaining('离线'),
              expect.stringMatching(/^feishu-start:/),
              { source: 'session.remote-auth', reason: 'remote_agent_offline' },
            );
            mocks.feishuIm.removeMessageReaction.mockClear();
            mocks.feishuIm.sendText.mockRejectedValueOnce(new Error('feishu transient send error'));
            const onTurnComplete = vi.fn();
            preWireSyncRow = { ...preWireSyncRow, agentDeviceId: null, providerId: 'xd', model: 'claude-opus-4-6' };
            await expect(preWireSyncRunner.runAgentTurn({
              botContextId: 'bot-prewire-sync',
              userId: 'ou_prewire_sync',
              text: '同步后通知失败仍清理 ack 与回调',
              attachments: [],
              userMessageId: 'msg-prewire-sync-send-fail',
              ackReactionIdPromise: Promise.resolve('rx-sync-fail'),
              onTurnComplete,
              beforeProviderStart: async () => {},
            })).resolves.toBeUndefined();
            expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-prewire-sync-send-fail', 'rx-sync-fail');
            expect(onTurnComplete).toHaveBeenCalledTimes(1);
          } finally {
            syncTopicRecordSpy.mockRestore();
          }
        } finally {
          await preWireSyncRunner.disposeAllSessions();
        }
      } finally {
        restoreBinding();
        bindImRuntimeFixture({
          maker: getMaker,
          createSession: options => getMaker().createSession(options),
          sessionControl: control,
          listProviders: mocks.listProviders,
          persistDispatchError: mocks.persistDispatchError,
          persistUserMessage,
          recordStartupError,
          readGatewayKey: readXdGatewayApiKey,
          interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
          pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
          readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
          resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
        });
      }
    });

    it('settles recovery stream and stops activity ticker when pre-dispatch remote-auth fallback fails or is consumed', async () => {
      vi.useFakeTimers();
      const restoreBinding = bindImRuntimeFixture({
        maker: getMaker,
        createSession: options => getMaker().createSession(options),
        sessionControl: control,
        listProviders: mocks.listProviders,
        persistDispatchError: mocks.persistDispatchError,
        persistUserMessage,
        recordStartupError,
        readGatewayKey: readXdGatewayApiKey,
        interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
        pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
        readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
        resolveDeviceName: (id) => (id === 'peer-mac-mini' ? 'Cindy’s Mac mini' : null),
        resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
      });
      try {
        const offlineErr = new Error(
          '[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline\nrequestedTarget=2c64537c; channel=maker:remote-agent:v1',
        );
        const companionRow: ImSessionRow = {
          id: 'sess-recovery-stream-settle',
          agentKind: 'claude-code',
          workingDir: 'F:\\XDMaker',
          model: 'claude-opus-4-6',
          effort: '',
          permissionMode: 'bypassPermissions',
          fastMode: false,
          sdkSessionId: null,
          providerId: 'anthropic',
          agentDeviceId: 'peer-mac-mini',
        };
        let remoteOnline = true;
        const harness = createSessionHarness(async () => ({ accepted: true }), companionRow.id);
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => harness.session),
          createSession: vi.fn(async () => harness.session),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        mocks.readRemoteProviderRoute.mockImplementation(async () => {
          if (remoteOnline) return { provider: { id: 'anthropic', name: 'Anthropic' } };
          throw offlineErr;
        });
        const repo: ImSessionRepo = {
          ...fakeRepo,
          findActiveSession: vi.fn(async () => null),
          peekSessionById: vi.fn(async () => companionRow),
        };
        const makeStreamHandle = (id: string) => ({
          messageId: id,
          append: vi.fn((_text?: string) => {}),
          replace: vi.fn((_text?: string) => {}),
          finalize: vi.fn(async (_text?: string) => {}),
          close: vi.fn(),
        });
        const internalRecoveryHandle = makeStreamHandle('msg-recovery-internal');
        const externalRecoveryHandle = makeStreamHandle('msg-recovery-external');
        const lateRecoveryHandle = makeStreamHandle('msg-recovery-late');
        const lateDeferred = deferred<ReturnType<typeof makeStreamHandle>>();
        const tryFallback = vi.fn(async () => ({ outcome: 'exhausted' as const }));
        const companionAdapter = {
          ...fakeAdapter,
          companionLane: () => ({ kind: 'owner-dm' as const }),
        };
        const runner = createTurnRunner(companionAdapter, repo, fakeCards, {
          prepareUnhealthySession: vi.fn(async () => false),
          acquirePendingAgentSwitch: vi.fn(async () => () => {}),
          canUseModelGroupOverloadFallback: vi.fn(async () => false),
          canUseBotRuntimeFallback: vi.fn(async () => true),
          tryModelGroupOverloadFallback: tryFallback,
          companion: {
            readBinding: () => 'bot-comp-settle',
            resolveSession: vi.fn(async () => ({ ok: true as const, sessionId: companionRow.id, created: false })),
            archiveLane: vi.fn(async () => []),
          },
        });
        try {
          const turn1 = await runner.dispatchAgentTurn({
            botContextId: 'bot-comp-settle',
            userId: 'ou_comp_settle',
            text: '首轮在线',
            attachments: [],
            userMessageId: 'msg-settle-1',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn1.kind).toBe('accepted');
          harness.emit({ type: 'text', data: { delta: 'ok' } });
          harness.emit({ type: 'done', data: {} });
          if (turn1.kind === 'accepted') await turn1.terminal;

          remoteOnline = false;
          mocks.feishuIm.sendText.mockClear();
          mocks.feishuIm.startStreamingText.mockResolvedValueOnce(internalRecoveryHandle);
          await runner.runAgentTurn({
            botContextId: 'bot-comp-settle',
            userId: 'ou_comp_settle',
            text: '内部队列切源耗尽',
            attachments: [],
            userMessageId: 'msg-settle-2',
          });
          expect(internalRecoveryHandle.finalize).toHaveBeenCalledTimes(1);
          expect(String(internalRecoveryHandle.finalize.mock.calls[0]?.[0] ?? '')).toContain(
            '运行 Agent 的电脑「Cindy’s Mac mini」当前离线',
          );
          expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
          const internalReplaceCount = internalRecoveryHandle.replace.mock.calls.length;
          await vi.advanceTimersByTimeAsync(15_000);
          expect(internalRecoveryHandle.replace).toHaveBeenCalledTimes(internalReplaceCount);

          mocks.feishuIm.startStreamingText.mockResolvedValueOnce(externalRecoveryHandle);
          const turn3 = await runner.dispatchAgentTurn({
            botContextId: 'bot-comp-settle',
            userId: 'ou_comp_settle',
            text: '外部队列切源耗尽',
            attachments: [],
            userMessageId: 'msg-settle-3',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn3.kind).toBe('rejected');
          if (turn3.kind === 'rejected') {
            expect(turn3.reason).toBe('remote_agent_offline');
            expect(turn3.notice).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
          }
          expect(externalRecoveryHandle.finalize).toHaveBeenCalledTimes(1);
          expect(externalRecoveryHandle.finalize).toHaveBeenCalledWith('');
          const externalReplaceCount = externalRecoveryHandle.replace.mock.calls.length;
          await vi.advanceTimersByTimeAsync(15_000);
          expect(externalRecoveryHandle.replace).toHaveBeenCalledTimes(externalReplaceCount);

          mocks.feishuIm.startStreamingText.mockClear().mockReturnValueOnce(lateDeferred.promise);
          const turn4Promise = runner.dispatchAgentTurn({
            botContextId: 'bot-comp-settle',
            userId: 'ou_comp_settle',
            text: '延迟流句柄在失败后才解析',
            attachments: [],
            userMessageId: 'msg-settle-4',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          try {
            await vi.advanceTimersByTimeAsync(0);
            expect(mocks.feishuIm.startStreamingText).toHaveBeenCalledOnce();
          } finally {
            lateDeferred.resolve(lateRecoveryHandle);
            await expect(turn4Promise).resolves.toMatchObject({ kind: 'rejected' });
          }
          expect(lateRecoveryHandle.replace).not.toHaveBeenCalled();
          expect(lateRecoveryHandle.finalize).toHaveBeenCalledTimes(1);
          expect(lateRecoveryHandle.finalize).toHaveBeenCalledWith('');
          await vi.advanceTimersByTimeAsync(15_000);
          expect(lateRecoveryHandle.replace).not.toHaveBeenCalled();
        } finally {
          await runner.disposeAllSessions();
        }
      } finally {
        vi.useRealTimers();
        restoreBinding();
        bindImRuntimeFixture({
          maker: getMaker,
          createSession: options => getMaker().createSession(options),
          sessionControl: control,
          listProviders: mocks.listProviders,
          persistDispatchError: mocks.persistDispatchError,
          persistUserMessage,
          recordStartupError,
          readGatewayKey: readXdGatewayApiKey,
          interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
          pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
          readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
          resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
        });
      }
    });

    it('normalizes coded device-link catalog failures before deferred Smart Routing recovery, lock-held fallback, and rejection notices', async () => {
      const restoreBinding = bindImRuntimeFixture({
        maker: getMaker,
        createSession: options => getMaker().createSession(options),
        sessionControl: control,
        listProviders: mocks.listProviders,
        persistDispatchError: mocks.persistDispatchError,
        persistUserMessage,
        recordStartupError,
        readGatewayKey: readXdGatewayApiKey,
        interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
        pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
        readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
        resolveDeviceName: (id) => (id === 'peer-mac-mini' ? 'Cindy’s Mac mini' : null),
        resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
      });
      try {
        const codedOfflineErr = () => Object.assign(new Error('target device offline'), { code: 'DEVICE_OFFLINE' });
        const codedTimeoutErr = () => Object.assign(new Error('invoke timed out'), { code: 'TIMEOUT' });

        let smartRow: ImSessionRow = {
          id: 'sess-warm-coded-offline-defer',
          agentKind: 'claude-code',
          workingDir: 'F:\\XDMaker',
          model: 'claude-opus-4-6',
          effort: '',
          permissionMode: 'bypassPermissions',
          fastMode: false,
          sdkSessionId: null,
          providerId: 'anthropic',
          agentDeviceId: 'peer-mac-mini',
        };
        let smartOnline = true;
        const smartHarness1 = createSessionHarness(async () => ({ accepted: true }), smartRow.id);
        const smartHarness2 = createSessionHarness(async () => ({ accepted: true }), smartRow.id);
        let activeSmartSession = smartHarness1.session;
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => activeSmartSession),
          createSession: vi.fn(async () => activeSmartSession),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        mocks.readRemoteProviderRoute.mockImplementation(async () => {
          if (smartOnline) return { provider: { id: 'anthropic', name: 'Anthropic' } };
          throw codedOfflineErr();
        });
        const smartRepo: ImSessionRepo = {
          ...fakeRepo,
          findActiveSession: vi.fn(async () => smartRow),
          peekSessionById: vi.fn(async () => smartRow),
        };
        const acquirePendingAgentSwitch = vi.fn(async () => {
          if (!smartOnline) {
            smartRow = { ...smartRow, agentDeviceId: null, providerId: 'xd', model: 'claude-opus-4-7' };
            activeSmartSession = smartHarness2.session;
          }
          return () => {};
        });
        const smartRunner = createTurnRunner(fakeAdapter, smartRepo, fakeCards, {
          prepareUnhealthySession: vi.fn(async () => false),
          acquirePendingAgentSwitch,
          canUseModelGroupOverloadFallback: vi.fn(async () => true),
        });
        try {
          const turn1 = await smartRunner.dispatchAgentTurn({
            botContextId: 'bot-coded-defer',
            userId: 'ou_coded_defer',
            text: '第一轮在线',
            attachments: [],
            userMessageId: 'msg-coded-defer-1',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn1.kind).toBe('accepted');
          smartHarness1.emit({ type: 'done', data: {} });
          if (turn1.kind === 'accepted') await turn1.terminal;

          smartOnline = false;
          const turn2 = await smartRunner.dispatchAgentTurn({
            botContextId: 'bot-coded-defer',
            userId: 'ou_coded_defer',
            text: '第二轮远端离线进入延迟切源',
            attachments: [],
            userMessageId: 'msg-coded-defer-2',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn2.kind).toBe('accepted');
          expect(acquirePendingAgentSwitch).toHaveBeenCalledTimes(2);
          expect(smartHarness2.send).toHaveBeenCalledTimes(1);
          smartHarness2.emit({ type: 'done', data: {} });
          if (turn2.kind === 'accepted') await turn2.terminal;
        } finally {
          await smartRunner.disposeAllSessions();
        }

        let companionRow: ImSessionRow = {
          id: 'sess-warm-coded-companion-fallback',
          agentKind: 'claude-code',
          workingDir: 'F:\\XDMaker',
          model: 'claude-opus-4-6',
          effort: '',
          permissionMode: 'bypassPermissions',
          fastMode: false,
          sdkSessionId: null,
          providerId: 'anthropic',
          agentDeviceId: 'peer-mac-mini',
        };
        let companionOnline = true;
        let companionLockHeld = false;
        const compHarness1 = createSessionHarness(async () => ({ accepted: true }), companionRow.id);
        const compHarness2 = createSessionHarness(async () => ({ accepted: true }), companionRow.id);
        let activeCompSession = compHarness1.session;
        mocks.getMaker.mockReturnValue({
          getSession: vi.fn(() => activeCompSession),
          createSession: vi.fn(async () => activeCompSession),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
          on: vi.fn((listener: (event: MakerEvent) => void) => {
            makerEventListeners.push(listener);
            return () => {
              makerEventListeners = makerEventListeners.filter((c) => c !== listener);
            };
          }),
        });
        mocks.readRemoteProviderRoute.mockImplementation(async () => {
          if (companionOnline) return { provider: { id: 'anthropic', name: 'Anthropic' } };
          throw codedOfflineErr();
        });
        const companionAdapter = {
          ...fakeAdapter,
          companionLane: () => ({ kind: 'owner-dm' as const }),
        };
        const companionRepo: ImSessionRepo = {
          ...fakeRepo,
          findActiveSession: vi.fn(async () => null),
          peekSessionById: vi.fn(async () => companionRow),
        };
        const companionFallbackSpy = vi.fn(async (_sessionId: string, opts: { locationUnavailable?: boolean; allowBotFallback?: boolean }) => {
          expect(companionLockHeld).toBe(false);
          expect(opts.locationUnavailable).toBe(true);
          expect(opts.allowBotFallback).toBe(true);
          companionRow = { ...companionRow, agentDeviceId: null, providerId: 'xd', model: 'claude-opus-4-7' };
          activeCompSession = compHarness2.session;
          return {
            outcome: 'switched' as const,
            sourceSwitch: { from: 'Claude · Mac mini', to: 'Claude · Local' },
          };
        });
        const companionRunner = createTurnRunner(companionAdapter, companionRepo, fakeCards, {
          prepareUnhealthySession: vi.fn(async () => false),
          acquirePendingAgentSwitch: vi.fn(async () => {
            companionLockHeld = true;
            return () => { companionLockHeld = false; };
          }),
          canUseModelGroupOverloadFallback: vi.fn(async () => false),
          canUseBotRuntimeFallback: vi.fn(async () => true),
          tryModelGroupOverloadFallback: companionFallbackSpy,
          companion: {
            readBinding: () => 'bot-coded-comp',
            resolveSession: vi.fn(async () => ({ ok: true as const, sessionId: companionRow.id, created: false })),
            archiveLane: vi.fn(async () => []),
          },
        });
        try {
          const turn1 = await companionRunner.dispatchAgentTurn({
            botContextId: 'bot-coded-comp',
            userId: 'ou_coded_comp',
            text: '伙伴第一轮',
            attachments: [],
            userMessageId: 'msg-coded-comp-1',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn1.kind).toBe('accepted');
          compHarness1.emit({ type: 'done', data: {} });
          if (turn1.kind === 'accepted') await turn1.terminal;

          companionOnline = false;
          const turn2 = await companionRunner.dispatchAgentTurn({
            botContextId: 'bot-coded-comp',
            userId: 'ou_coded_comp',
            text: '伙伴第二轮带码离线切源',
            attachments: [],
            userMessageId: 'msg-coded-comp-2',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(turn2.kind).toBe('accepted');
          expect(companionFallbackSpy).toHaveBeenCalledTimes(1);
          expect(compHarness2.send).toHaveBeenCalledTimes(1);
          expect(companionLockHeld).toBe(false);
          compHarness2.emit({ type: 'done', data: {} });
          if (turn2.kind === 'accepted') await turn2.terminal;
        } finally {
          await companionRunner.disposeAllSessions();
        }

        const fixedRow: ImSessionRow = {
          id: 'sess-coded-fixed-errors',
          agentKind: 'claude-code',
          workingDir: 'F:\\XDMaker',
          model: 'claude-opus-4-6',
          effort: '',
          permissionMode: 'bypassPermissions',
          fastMode: false,
          sdkSessionId: null,
          providerId: 'anthropic',
          agentDeviceId: 'peer-mac-mini',
        };
        const fixedRepo: ImSessionRepo = {
          ...fakeRepo,
          findActiveSession: vi.fn(async () => fixedRow),
          peekSessionById: vi.fn(async () => fixedRow),
        };
        const timeoutFallbackSpy = vi.fn(async () => ({ outcome: 'unchanged' as const }));
        const fixedRunner = createTurnRunner(fakeAdapter, fixedRepo, fakeCards, {
          prepareUnhealthySession: vi.fn(async () => false),
          acquirePendingAgentSwitch: vi.fn(async () => () => {}),
          canUseModelGroupOverloadFallback: vi.fn(async () => true),
          tryModelGroupOverloadFallback: timeoutFallbackSpy,
        });
        try {
          mocks.readRemoteProviderRoute.mockRejectedValueOnce(codedTimeoutErr());
          const timeoutDispatch = await fixedRunner.dispatchAgentTurn({
            botContextId: 'bot-coded-fixed',
            userId: 'ou_coded_fixed',
            text: '带码超时不切源',
            attachments: [],
            userMessageId: 'msg-coded-timeout',
            queueMode: 'external',
            beforeProviderStart: async () => {},
          });
          expect(timeoutDispatch.kind).toBe('rejected');
          if (timeoutDispatch.kind === 'rejected') {
            expect(timeoutDispatch.reason).toBe('remote_agent_timeout');
            expect(timeoutDispatch.notice).not.toContain('REMOTE_AGENT_TIMEOUT');
          }
          expect(timeoutFallbackSpy).not.toHaveBeenCalled();

          const pinnedRunner = createTurnRunner(fakeAdapter, fixedRepo, fakeCards);
          try {
            mocks.readRemoteProviderRoute.mockRejectedValueOnce(codedOfflineErr());
            const offlineDispatch = await pinnedRunner.dispatchAgentTurn({
              botContextId: 'bot-coded-fixed',
              userId: 'ou_coded_fixed',
              text: '固定远端带码离线',
              attachments: [],
              userMessageId: 'msg-coded-offline',
              queueMode: 'external',
              beforeProviderStart: async () => {},
            });
            expect(offlineDispatch.kind).toBe('rejected');
            if (offlineDispatch.kind === 'rejected') {
              expect(offlineDispatch.reason).toBe('remote_agent_offline');
              expect(offlineDispatch.notice).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
              expect(offlineDispatch.notice).not.toContain('REMOTE_AGENT_OFFLINE');
            }
          } finally {
            await pinnedRunner.disposeAllSessions();
          }
        } finally {
          await fixedRunner.disposeAllSessions();
        }
      } finally {
        restoreBinding();
        bindImRuntimeFixture({
          maker: getMaker,
          createSession: options => getMaker().createSession(options),
          sessionControl: control,
          listProviders: mocks.listProviders,
          persistDispatchError: mocks.persistDispatchError,
          persistUserMessage,
          recordStartupError,
          readGatewayKey: readXdGatewayApiKey,
          interruptedTurnsResume: () => mocks.interruptedTurnsResume(),
          pendingHandoff: { peek: mocks.peekPendingHandoff, consume: mocks.consumePendingHandoff },
          readRemoteProviderRoute: () => mocks.readRemoteProviderRoute() as never,
          resolveImageUrl: url => mocks.resolveXdtImageUrl(url).absPath,
        });
      }
    });
  });

  describe('queued fallback rebuild failure recovery', () => {
    const SESSION_ID = 'feishu-session';
    const BOT_ID = 'cli_test_bot';
    const USER_ID = 'ou_user';

    function makeStreamHandle(messageId: string) {
      return {
        messageId,
        append: vi.fn(),
        replace: vi.fn(),
        finalize: vi.fn(),
        close: vi.fn(),
      };
    }

    beforeEach(() => {
      readImRuntimePorts().persistDispatchError = mocks.persistDispatchError;
      mocks.feishuIm.reactToMessage.mockImplementation(async (messageId: string) => `rx-${messageId}`);
    });

    it('notifies failure, clears reaction, and dispatches the next queued message when fallback runtime rebuild throws', async () => {
      const handles: Array<ReturnType<typeof makeStreamHandle>> = [];
      mocks.feishuIm.startStreamingText.mockImplementation(async () => {
        const handle = makeStreamHandle(`stream-queued-${handles.length + 1}`);
        handles.push(handle);
        return handle;
      });

      let firstSendCount = 0;
      const firstHarness = createSessionHarness(async () => {
        firstSendCount += 1;
        if (firstSendCount === 2) throw new Error('401: invalid api key');
        return { accepted: true };
      }, SESSION_ID);
      const thirdMessages: unknown[] = [];
      const thirdHarness = createSessionHarness(async (msg) => {
        thirdMessages.push(msg);
        return { accepted: true };
      }, SESSION_ID);

      let activeSession: Session | undefined = firstHarness.session;
      let createCalls = 0;
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: vi.fn(async () => {
          createCalls += 1;
          if (createCalls === 1) return firstHarness.session;
          if (createCalls === 2) throw new Error('backup runtime failed to start');
          activeSession = thirdHarness.session;
          return thirdHarness.session;
        }),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });

      const tryModelGroupOverloadFallback = vi.fn(async () => {
        activeSession = undefined;
        emitMakerEvent({ type: 'session:closed', sessionId: SESSION_ID, session: firstHarness.session, reason: 'agent-switch' });
        return {
          outcome: 'switched' as const,
          sourceSwitch: { from: 'Primary', to: 'Backup' },
        };
      });

      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback,
      });

      const complete1 = vi.fn();
      const complete2 = vi.fn();
      const complete3 = vi.fn();

      try {
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'first active',
          attachments: [],
          userMessageId: 'msg-1',
          onTurnComplete: complete1,
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'second queued',
          attachments: [],
          userMessageId: 'msg-2',
          onTurnComplete: complete2,
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'third queued',
          attachments: [],
          userMessageId: 'msg-3',
          onTurnComplete: complete3,
        });

        firstHarness.emit({ type: 'text', data: { text: 'first reply', isFinal: true } });
        firstHarness.emit({ type: 'done', data: {} });

        await vi.waitFor(() => expect(thirdHarness.send).toHaveBeenCalledTimes(1));

        expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
        expect(complete2).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-2', 'rx-msg-2');
        expect(mocks.persistDispatchError).toHaveBeenCalledTimes(1);
        expect(handles[1]?.finalize).toHaveBeenCalledTimes(1);
        expect(String(handles[1]?.finalize.mock.calls[0]?.[0] ?? '').trim().length).toBeGreaterThan(0);
        expect(JSON.stringify(thirdMessages[0])).toContain('third queued');

        thirdHarness.emit({ type: 'text', data: { text: 'third reply', isFinal: true } });
        thirdHarness.emit({ type: 'done', data: {} });
        await vi.waitFor(() => expect(complete3).toHaveBeenCalledTimes(1));
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-3', 'rx-msg-3');
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('notifies chat, settles claimed input, clears reaction, and dispatches next queued message on Host path when fallback rebuild throws', async () => {
      const runtime = readImRuntimePorts();
      const dispatchedClaims = vi.fn();
      const rejectedClaims = vi.fn();
      runtime.claimQueuedInput = () => () => true;
      runtime.persistQueuedClaim = () => dispatchedClaims;
      runtime.rejectClaimedInput = rejectedClaims;
      runtime.prepareDirectTurn = async (_id, check, markerWritten) => {
        check?.();
        markerWritten?.(1);
      };

      const handles: Array<ReturnType<typeof makeStreamHandle>> = [];
      mocks.feishuIm.startStreamingText.mockImplementation(async () => {
        const handle = makeStreamHandle(`stream-host-${handles.length + 1}`);
        handles.push(handle);
        return handle;
      });

      let firstSendCount = 0;
      const firstHarness = createSessionHarness(async () => {
        firstSendCount += 1;
        if (firstSendCount === 2) throw new Error('401: invalid api key');
        return { accepted: true };
      }, SESSION_ID);
      const thirdMessages: unknown[] = [];
      const thirdHarness = createSessionHarness(async (msg) => {
        thirdMessages.push(msg);
        return { accepted: true };
      }, SESSION_ID);

      let activeSession: Session | undefined = firstHarness.session;
      let createCalls = 0;
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: vi.fn(async () => {
          createCalls += 1;
          if (createCalls === 1) return firstHarness.session;
          if (createCalls === 2) throw new Error('backup runtime failed to start');
          activeSession = thirdHarness.session;
          return thirdHarness.session;
        }),
        getSessionCloseReason: vi.fn(() => 'agent-switch'),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });

      const tryModelGroupOverloadFallback = vi.fn(async () => {
        activeSession = undefined;
        emitMakerEvent({ type: 'session:closed', sessionId: SESSION_ID, session: firstHarness.session, reason: 'agent-switch' });
        return {
          outcome: 'switched' as const,
          sourceSwitch: { from: 'Primary', to: 'Backup' },
        };
      });

      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback,
      });

      const complete2 = vi.fn();
      const complete3 = vi.fn();

      try {
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'host first',
          attachments: [],
          userMessageId: 'msg-host-1',
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'host second',
          attachments: [],
          userMessageId: 'msg-host-2',
          onTurnComplete: complete2,
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'host third',
          attachments: [],
          userMessageId: 'msg-host-3',
          onTurnComplete: complete3,
        });

        firstHarness.emit({ type: 'text', data: { text: 'first done', isFinal: true } });
        firstHarness.emit({ type: 'done', data: {} });

        await vi.waitFor(() => expect(thirdHarness.send).toHaveBeenCalledTimes(1));

        expect(rejectedClaims).toHaveBeenCalledTimes(1);
        expect(complete2).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-host-2', 'rx-msg-host-2');
        expect(handles[1]?.finalize).toHaveBeenCalledTimes(1);
        expect(String(handles[1]?.finalize.mock.calls[0]?.[0] ?? '').trim().length).toBeGreaterThan(0);
        expect(JSON.stringify(thirdMessages[0])).toContain('host third');

        thirdHarness.emit({ type: 'text', data: { text: 'third done', isFinal: true } });
        thirdHarness.emit({ type: 'done', data: {} });
        await vi.waitFor(() => expect(complete3).toHaveBeenCalledTimes(1));
        expect(dispatchedClaims).toHaveBeenCalledTimes(1);
      } finally {
        await localRunner.disposeAllSessions();
        delete runtime.claimQueuedInput;
        delete runtime.persistQueuedClaim;
        delete runtime.rejectClaimedInput;
        delete runtime.prepareDirectTurn;
      }
    });

    it('notifies failure, clears reaction, and dispatches next queued message when warm account-switch rebuild throws', async () => {
      const firstHarness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);
      const thirdMessages: unknown[] = [];
      const thirdHarness = createSessionHarness(async (msg) => {
        thirdMessages.push(msg);
        return { accepted: true };
      }, SESSION_ID);

      let activeSession: Session | undefined = firstHarness.session;
      let createCalls = 0;
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: vi.fn(async () => {
          createCalls += 1;
          if (createCalls === 1) return firstHarness.session;
          if (createCalls === 2) throw new Error('replacement account runtime failed');
          activeSession = thirdHarness.session;
          return thirdHarness.session;
        }),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });

      let prepareCalls = 0;
      const prepareUnhealthySession = vi.fn(async () => {
        prepareCalls += 1;
        if (prepareCalls === 2) throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] quota reached');
        if (prepareCalls === 3) {
          activeSession = undefined;
          return true;
        }
        return false;
      });

      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => true),
        canUseModelGroupOverloadFallback: vi.fn(async () => false),
        prepareUnhealthySession,
      });

      const complete2 = vi.fn();
      const complete3 = vi.fn();

      try {
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'acct first',
          attachments: [],
          userMessageId: 'msg-acct-1',
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'acct second',
          attachments: [],
          userMessageId: 'msg-acct-2',
          onTurnComplete: complete2,
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'acct third',
          attachments: [],
          userMessageId: 'msg-acct-3',
          onTurnComplete: complete3,
        });

        firstHarness.emit({ type: 'text', data: { text: 'acct first done', isFinal: true } });
        firstHarness.emit({ type: 'done', data: {} });

        await vi.waitFor(() => expect(thirdHarness.send).toHaveBeenCalledTimes(1));

        expect(complete2).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-acct-2', 'rx-msg-acct-2');
        expect(mocks.feishuIm.sendText).toHaveBeenCalledWith(USER_ID, expect.any(String), expect.anything());
        expect(JSON.stringify(thirdMessages[0])).toContain('acct third');

        thirdHarness.emit({ type: 'text', data: { text: 'acct third done', isFinal: true } });
        thirdHarness.emit({ type: 'done', data: {} });
        await vi.waitFor(() => expect(complete3).toHaveBeenCalledTimes(1));
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('dispatches queued messages in order when fallback runtime starts normally', async () => {
      const handles: Array<ReturnType<typeof makeStreamHandle>> = [];
      mocks.feishuIm.startStreamingText.mockImplementation(async () => {
        const handle = makeStreamHandle(`stream-ok-${handles.length + 1}`);
        handles.push(handle);
        return handle;
      });

      let firstSendCount = 0;
      const firstHarness = createSessionHarness(async () => {
        firstSendCount += 1;
        if (firstSendCount === 2) throw new Error('401: invalid api key');
        return { accepted: true };
      }, SESSION_ID);
      const backupMessages: unknown[] = [];
      const backupHarness = createSessionHarness(async (msg) => {
        backupMessages.push(msg);
        return { accepted: true };
      }, SESSION_ID);

      let activeSession: Session | undefined = firstHarness.session;
      let createCalls = 0;
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: vi.fn(async () => {
          createCalls += 1;
          if (createCalls === 1) return firstHarness.session;
          activeSession = backupHarness.session;
          return backupHarness.session;
        }),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });

      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback: vi.fn(async () => {
          activeSession = undefined;
          emitMakerEvent({ type: 'session:closed', sessionId: SESSION_ID, session: firstHarness.session, reason: 'agent-switch' });
          return { outcome: 'switched' as const, sourceSwitch: { from: 'Primary', to: 'Backup' } };
        }),
      });

      const complete2 = vi.fn();
      const complete3 = vi.fn();

      try {
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'ok first',
          attachments: [],
          userMessageId: 'msg-ok-1',
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'ok second',
          attachments: [],
          userMessageId: 'msg-ok-2',
          onTurnComplete: complete2,
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'ok third',
          attachments: [],
          userMessageId: 'msg-ok-3',
          onTurnComplete: complete3,
        });

        firstHarness.emit({ type: 'text', data: { text: 'first ok', isFinal: true } });
        firstHarness.emit({ type: 'done', data: {} });

        await vi.waitFor(() => expect(backupHarness.send).toHaveBeenCalledTimes(1));
        expect(JSON.stringify(backupMessages[0])).toContain('ok second');
        backupHarness.emit({ type: 'text', data: { text: 'second ok', isFinal: true } });
        backupHarness.emit({ type: 'done', data: {} });

        await vi.waitFor(() => expect(backupHarness.send).toHaveBeenCalledTimes(2));
        expect(complete2).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(backupMessages[1])).toContain('ok third');
        backupHarness.emit({ type: 'text', data: { text: 'third ok', isFinal: true } });
        backupHarness.emit({ type: 'done', data: {} });

        await vi.waitFor(() => expect(complete3).toHaveBeenCalledTimes(1));
        expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('preserves account-switch boundary without sending notices or dispatching remaining queued messages when fallback rebuild hits closed account scope', async () => {
      const handles: Array<ReturnType<typeof makeStreamHandle>> = [];
      mocks.feishuIm.startStreamingText.mockImplementation(async () => {
        const handle = makeStreamHandle(`stream-scope-${handles.length + 1}`);
        handles.push(handle);
        return handle;
      });

      let firstSendCount = 0;
      const firstHarness = createSessionHarness(async () => {
        firstSendCount += 1;
        if (firstSendCount === 2) throw new Error('401: invalid api key');
        return { accepted: true };
      }, SESSION_ID);

      let activeSession: Session | undefined = firstHarness.session;
      let createCalls = 0;
      const createSessionSpy = vi.fn(async () => {
        createCalls += 1;
        if (createCalls === 1) return firstHarness.session;
        throw new ImAccountScopeClosedError();
      });
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: createSessionSpy,
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });

      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback: vi.fn(async () => {
          activeSession = undefined;
          emitMakerEvent({ type: 'session:closed', sessionId: SESSION_ID, session: firstHarness.session, reason: 'agent-switch' });
          return { outcome: 'switched' as const, sourceSwitch: { from: 'Primary', to: 'Backup' } };
        }),
      });

      const complete2 = vi.fn();
      const complete3 = vi.fn();

      try {
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'scope first',
          attachments: [],
          userMessageId: 'msg-scope-1',
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'scope second',
          attachments: [],
          userMessageId: 'msg-scope-2',
          onTurnComplete: complete2,
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'scope third',
          attachments: [],
          userMessageId: 'msg-scope-3',
          onTurnComplete: complete3,
        });

        mocks.feishuIm.sendText.mockClear();
        firstHarness.emit({ type: 'text', data: { text: 'first done', isFinal: true } });
        firstHarness.emit({ type: 'done', data: {} });

        await vi.waitFor(() => expect(mocks.logger.error).toHaveBeenCalledWith(
          expect.stringContaining('dispatchQueuedSend threw (queued path): [IM_NOT_READY]'),
        ));

        expect(createSessionSpy).toHaveBeenCalledTimes(2);
        expect(mocks.feishuIm.sendText).not.toHaveBeenCalled();
        expect(handles[1]?.finalize).not.toHaveBeenCalled();
        expect(mocks.feishuIm.removeMessageReaction.mock.calls.some(([id]) => id === 'msg-scope-2')).toBe(false);
        expect(complete2).not.toHaveBeenCalled();
        expect(complete3).not.toHaveBeenCalled();
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it.each([
      {
        label: 'outbox capacity error',
        rejection: new Error('DISCORD_OUTBOX_CAPACITY'),
        expectedCode: 'DISCORD_OUTBOX_CAPACITY',
        forbiddenTokens: [] as string[],
      },
      {
        label: 'sensitive raw error message',
        rejection: new Error('Bearer SECRET_TOKEN_12345 sensitive user body'),
        expectedCode: 'DELIVERY_ERROR',
        forbiddenTokens: ['SECRET_TOKEN_12345', 'sensitive user body'],
      },
    ])('logs controlled diagnostics without leaking raw text when rich-card commitFinal fails ($label)', async ({ rejection, expectedCode, forbiddenTokens }) => {
      const handles: Array<ReturnType<typeof makeStreamHandle>> = [];
      mocks.feishuIm.startStreamingText.mockImplementation(async () => {
        const handle = makeStreamHandle(`stream-commit-${handles.length + 1}`);
        handles.push(handle);
        return handle;
      });
      const commitFinal = vi.fn(async () => {
        if (commitFinal.mock.calls.length === 2) throw rejection;
      });
      const durableAdapter: ImChannelAdapter = {
        ...fakeAdapter,
        output: {
          kind: 'rich-card',
          im: mocks.feishuIm as unknown as ChannelIM,
          commitFinal,
        },
      };

      let firstSendCount = 0;
      const firstHarness = createSessionHarness(async () => {
        firstSendCount += 1;
        if (firstSendCount === 2) throw new Error('401: invalid api key');
        return { accepted: true };
      }, SESSION_ID);
      const thirdHarness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);

      let activeSession: Session | undefined = firstHarness.session;
      let createCalls = 0;
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: vi.fn(async () => {
          createCalls += 1;
          if (createCalls === 1) return firstHarness.session;
          if (createCalls === 2) throw new Error('backup runtime failed to start');
          activeSession = thirdHarness.session;
          return thirdHarness.session;
        }),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });

      const localRunner = createTurnRunner(durableAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback: vi.fn(async () => {
          activeSession = undefined;
          emitMakerEvent({ type: 'session:closed', sessionId: SESSION_ID, session: firstHarness.session, reason: 'agent-switch' });
          return { outcome: 'switched' as const, sourceSwitch: { from: 'Primary', to: 'Backup' } };
        }),
      });

      const complete2 = vi.fn();
      const complete3 = vi.fn();

      try {
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'commit first',
          attachments: [],
          userMessageId: 'msg-commit-1',
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'commit second',
          attachments: [],
          userMessageId: 'msg-commit-2',
          onTurnComplete: complete2,
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'commit third',
          attachments: [],
          userMessageId: 'msg-commit-3',
          onTurnComplete: complete3,
        });

        firstHarness.emit({ type: 'text', data: { text: 'first ok', isFinal: true } });
        firstHarness.emit({ type: 'done', data: {} });

        await vi.waitFor(() => expect(thirdHarness.send).toHaveBeenCalledTimes(1));

        expect(handles[1]?.close).toHaveBeenCalledTimes(1);
        expect(commitFinal).toHaveBeenCalledTimes(2);
        expect(complete2).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-commit-2', 'rx-msg-commit-2');
        expect(mocks.logger.warn).toHaveBeenCalledWith(
          'pre-dispatch failure notice delivery failed',
          expect.objectContaining({
            operation: 'im.pre_dispatch_failure_notice',
            stage: 'rich_card_commit_final',
            diagnosticCode: expectedCode,
            channel: 'feishu',
            sessionId: expect.stringMatching(/^session:[a-f0-9]{12}$/),
          }),
        );
        const loggedWarnings = JSON.stringify(mocks.logger.warn.mock.calls);
        for (const token of forbiddenTokens) {
          expect(loggedWarnings).not.toContain(token);
        }

        thirdHarness.emit({ type: 'text', data: { text: 'third ok', isFinal: true } });
        thirdHarness.emit({ type: 'done', data: {} });
        await vi.waitFor(() => expect(complete3).toHaveBeenCalledTimes(1));
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it.each([
      {
        mode: 'send_text' as const,
        expectedStage: 'send_text',
        expectedCode: 'DELIVERY_ERROR',
        forbiddenTokens: ['TOKEN_LEAK_999', 'private prompt'],
      },
      {
        mode: 'chunked_commit_final' as const,
        expectedStage: 'chunked_commit_final',
        expectedCode: 'ENOSPC',
        forbiddenTokens: ['TOKEN_LEAK_888', '/private/path'],
      },
    ])('logs controlled diagnostics without leaking raw text when $mode fails on pre-dispatch failure', async ({ mode, expectedStage, expectedCode, forbiddenTokens }) => {
      const chunkedCommitFinal = vi.fn(async () => {
        if (mode === 'chunked_commit_final') {
          throw Object.assign(new Error('TOKEN_LEAK_888 /private/path'), { code: 'ENOSPC' });
        }
      });
      if (mode === 'send_text') {
        mocks.feishuIm.sendText.mockRejectedValueOnce(new Error('TOKEN_LEAK_999 private prompt'));
      }
      const deliveryAdapter: ImChannelAdapter = mode === 'chunked_commit_final'
        ? {
            ...fakeAdapter,
            output: {
              kind: 'chunked-text',
              im: mocks.feishuIm as unknown as ChannelIM,
              beginReply: vi.fn(async () => undefined),
              commitFinal: chunkedCommitFinal,
            },
          }
        : fakeAdapter;

      const firstHarness = createSessionHarness(async () => ({ accepted: false, reason: 'cancelled-before-dispatch' }), SESSION_ID);
      mocks.getMaker.mockReturnValue(createMakerHarness(firstHarness.session));
      const localRunner = createTurnRunner(deliveryAdapter, fakeRepo, fakeCards);
      const complete = vi.fn();

      try {
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'delivery fail test',
          attachments: [],
          userMessageId: `msg-delivery-${mode}`,
          onTurnComplete: complete,
        });

        expect(complete).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith(`msg-delivery-${mode}`, `rx-msg-delivery-${mode}`);
        expect(mocks.logger.warn).toHaveBeenCalledWith(
          'pre-dispatch failure notice delivery failed',
          expect.objectContaining({
            operation: 'im.pre_dispatch_failure_notice',
            stage: expectedStage,
            diagnosticCode: expectedCode,
            channel: 'feishu',
            sessionId: expect.stringMatching(/^session:[a-f0-9]{12}$/),
          }),
        );
        const loggedWarnings = JSON.stringify(mocks.logger.warn.mock.calls);
        for (const token of forbiddenTokens) {
          expect(loggedWarnings).not.toContain(token);
        }
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it.each([
      {
        channel: 'feishu' as const,
        rejection: Object.assign(new Error('Bearer SECRET_STREAM_TOKEN_777 private feishu body'), { code: 'ETIMEDOUT' }),
        expectedCode: 'ETIMEDOUT',
        forbiddenTokens: ['SECRET_STREAM_TOKEN_777', 'private feishu body', 'streamingHandle.finalize failed'],
      },
      {
        channel: 'telegram' as const,
        rejection: new Error('Bearer SECRET_STREAM_TOKEN_666 private telegram body'),
        expectedCode: 'DELIVERY_ERROR',
        forbiddenTokens: ['SECRET_STREAM_TOKEN_666', 'private telegram body', 'streamingHandle.finalize failed'],
      },
    ])('routes stream finalize failure through controlled diagnostics without leaking raw text ($channel)', async ({ channel, rejection, expectedCode, forbiddenTokens }) => {
      const handles: Array<ReturnType<typeof makeStreamHandle>> = [];
      mocks.feishuIm.startStreamingText.mockImplementation(async () => {
        const handle = makeStreamHandle(`stream-finalize-${channel}-${handles.length + 1}`);
        if (handles.length === 1) {
          handle.finalize.mockRejectedValueOnce(rejection);
        }
        handles.push(handle);
        return handle;
      });

      const channelAdapter: ImChannelAdapter = {
        ...fakeAdapter,
        channel,
      };

      let firstSendCount = 0;
      const firstHarness = createSessionHarness(async () => {
        firstSendCount += 1;
        if (firstSendCount === 2) throw new Error('401: invalid api key');
        return { accepted: true };
      }, SESSION_ID);
      const thirdHarness = createSessionHarness(async () => ({ accepted: true }), SESSION_ID);

      let activeSession: Session | undefined = firstHarness.session;
      let createCalls = 0;
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: vi.fn(async () => {
          createCalls += 1;
          if (createCalls === 1) return firstHarness.session;
          if (createCalls === 2) throw new Error('backup runtime failed to start');
          activeSession = thirdHarness.session;
          return thirdHarness.session;
        }),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });

      const localRunner = createTurnRunner(channelAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback: vi.fn(async () => {
          activeSession = undefined;
          emitMakerEvent({ type: 'session:closed', sessionId: SESSION_ID, session: firstHarness.session, reason: 'agent-switch' });
          return { outcome: 'switched' as const, sourceSwitch: { from: 'Primary', to: 'Backup' } };
        }),
      });

      const complete2 = vi.fn();
      const complete3 = vi.fn();

      try {
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'stream finalize first',
          attachments: [],
          userMessageId: `msg-sf-${channel}-1`,
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'stream finalize second',
          attachments: [],
          userMessageId: `msg-sf-${channel}-2`,
          onTurnComplete: complete2,
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'stream finalize third',
          attachments: [],
          userMessageId: `msg-sf-${channel}-3`,
          onTurnComplete: complete3,
        });

        firstHarness.emit({ type: 'text', data: { text: 'first ok', isFinal: true } });
        firstHarness.emit({ type: 'done', data: {} });

        await vi.waitFor(() => expect(thirdHarness.send).toHaveBeenCalledTimes(1));

        expect(handles[1]?.finalize).toHaveBeenCalledTimes(1);
        expect(complete2).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith(`msg-sf-${channel}-2`, `rx-msg-sf-${channel}-2`);
        expect(mocks.logger.warn).toHaveBeenCalledWith(
          'pre-dispatch failure notice delivery failed',
          expect.objectContaining({
            operation: 'im.pre_dispatch_failure_notice',
            stage: 'stream_finalize',
            diagnosticCode: expectedCode,
            channel,
            sessionId: expect.stringMatching(/^session:[a-f0-9]{12}$/),
          }),
        );
        const loggedWarnings = JSON.stringify(mocks.logger.warn.mock.calls);
        for (const token of forbiddenTokens) {
          expect(loggedWarnings).not.toContain(token);
        }

        thirdHarness.emit({ type: 'text', data: { text: 'third ok', isFinal: true } });
        thirdHarness.emit({ type: 'done', data: {} });
        await vi.waitFor(() => expect(complete3).toHaveBeenCalledTimes(1));
      } finally {
        await localRunner.disposeAllSessions();
      }
    });

    it('cleans up failed fallback rebuild while deferring the next queued message until execution resumes', async () => {
      vi.useFakeTimers();
      const runtime = readImRuntimePorts();
      const originalPause = runtime.isExecutionPaused;
      let paused = false;
      runtime.isExecutionPaused = () => paused;

      const handles: Array<ReturnType<typeof makeStreamHandle>> = [];
      mocks.feishuIm.startStreamingText.mockImplementation(async () => {
        const handle = makeStreamHandle(`stream-paused-${handles.length + 1}`);
        handles.push(handle);
        return handle;
      });

      let firstSendCount = 0;
      const firstHarness = createSessionHarness(async () => {
        firstSendCount += 1;
        if (firstSendCount === 2) throw new Error('401: invalid api key');
        return { accepted: true };
      }, SESSION_ID);
      const thirdMessages: unknown[] = [];
      const thirdHarness = createSessionHarness(async (msg) => {
        thirdMessages.push(msg);
        return { accepted: true };
      }, SESSION_ID);

      let activeSession: Session | undefined = firstHarness.session;
      let createCalls = 0;
      mocks.getMaker.mockReturnValue({
        getSession: vi.fn(() => activeSession),
        createSession: vi.fn(async () => {
          createCalls += 1;
          if (createCalls === 1) return firstHarness.session;
          if (createCalls === 2) {
            paused = true;
            throw new Error('backup runtime failed to start');
          }
          activeSession = thirdHarness.session;
          return thirdHarness.session;
        }),
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        on: vi.fn((listener: (event: MakerEvent) => void) => {
          makerEventListeners.push(listener);
          return () => {
            makerEventListeners = makerEventListeners.filter((c) => c !== listener);
          };
        }),
      });

      const localRunner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        canSwitchAccount: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        tryModelGroupOverloadFallback: vi.fn(async () => {
          activeSession = undefined;
          emitMakerEvent({ type: 'session:closed', sessionId: SESSION_ID, session: firstHarness.session, reason: 'agent-switch' });
          return { outcome: 'switched' as const, sourceSwitch: { from: 'Primary', to: 'Backup' } };
        }),
      });

      const complete2 = vi.fn();
      const complete3 = vi.fn();

      try {
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'pause first',
          attachments: [],
          userMessageId: 'msg-pause-1',
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'pause second',
          attachments: [],
          userMessageId: 'msg-pause-2',
          onTurnComplete: complete2,
        });
        await localRunner.runAgentTurn({
          botContextId: BOT_ID,
          userId: USER_ID,
          text: 'pause third',
          attachments: [],
          userMessageId: 'msg-pause-3',
          onTurnComplete: complete3,
        });

        firstHarness.emit({ type: 'text', data: { text: 'first ok', isFinal: true } });
        firstHarness.emit({ type: 'done', data: {} });

        await vi.advanceTimersByTimeAsync(1_500);
        expect(complete2).toHaveBeenCalledTimes(1);
        expect(mocks.feishuIm.removeMessageReaction).toHaveBeenCalledWith('msg-pause-2', 'rx-msg-pause-2');
        expect(handles[1]?.finalize).toHaveBeenCalledTimes(1);
        expect(thirdHarness.send).not.toHaveBeenCalled();

        paused = false;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(thirdHarness.send).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(thirdMessages[0])).toContain('pause third');

        thirdHarness.emit({ type: 'text', data: { text: 'third ok', isFinal: true } });
        thirdHarness.emit({ type: 'done', data: {} });
        await vi.advanceTimersByTimeAsync(100);
        expect(complete3).toHaveBeenCalledTimes(1);
      } finally {
        await localRunner.disposeAllSessions();
        runtime.isExecutionPaused = originalPause;
        vi.useRealTimers();
      }
    });
  });
});
