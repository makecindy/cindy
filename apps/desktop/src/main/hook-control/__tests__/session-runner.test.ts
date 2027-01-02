import { createHookQuestionPublisher } from '../questionPublisher';
import { readProjectQueryRules } from '../projectQueryRules';
import { createCardReplySender } from '../taskCards';
import { installDesktopInteractionHandler } from '../../maker-ipc/interactionRouter';
import { isOwnerChannelQuestionAnswer } from '../../maker-ipc/telegramQuestionReply';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMainLocale } from '../../i18n.desktop';
import { acceptSessionRuntimeMutation, captureSessionRuntimeControlOwnerEpoch, clearSessionRuntimeControlState,
  getSessionRuntimeControlSnapshot, remapSessionRuntimeProvider } from '../../maker-ipc/sessionRuntimeControl';
afterEach(() => clearSessionRuntimeControlState('sess-new'));
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as taskImages from '../../cindy-media/taskImageDelivery';
import { materializeTaskImageMarkdown, rewriteTaskImageReferences } from '../../cindy-media/taskImageMarkdown';
import type { AgentEvent, Effort, InteractionRequest, PermissionMode, PermissionModeState, UserContentBlock, UserMessage } from '@cindy/maker-core';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';
import { HOOK_SESSION_BUSY_BEFORE_DISPATCH, type HookRunOutcome } from '../dispatcher';
import { imText } from '../../im/shared/imText';
import { IM_DEFAULT_SETTINGS } from '../../../shared/imDefaultSettings';

const h = vi.hoisted(() => {
  const calls: string[] = [];
  return {
    calls,
    prepareUnhealthy: vi.fn(
      async (
        _id: string,
        _retry?: { userClientId: string; onHandoff(full: string, forRetry: string): void },
      ) => false,
    ),
    bridgeHandle: vi.fn(async (_args: unknown) => undefined),
    followPolicy: vi.fn(),
    prepareBot: vi.fn(async (): Promise<string | null> => null),
    syncDefaultRoute: vi.fn(async () => false),
    writeDefaultRecord: vi.fn(async (_id: string, _fingerprint: string) => undefined),
    acquirePendingAgentSwitch: vi.fn(async (_id: string, _sync: () => Promise<boolean>): Promise<() => void> => () => {}),
    acquirePendingAgentSwitchForDirectSend: vi.fn(async (_id: string): Promise<() => void> => () => {}),
    canSwitchTaskAccount: vi.fn(async (_id: string) => false),
    canUseModelGroupOverloadFallback: vi.fn(async (_id: string) => false),
    tryChannelModelGroupOverloadFallback: vi.fn(
      async (
        _id: string,
        _opts?: { hasImages: boolean; retryClientId?: string; isCurrent?: () => boolean },
      ): Promise<{
        outcome: 'switched' | 'exhausted' | 'unchanged' | 'failed' | 'superseded';
        sourceSwitch?: { from: string; to: string };
      }> => ({ outcome: 'unchanged' }),
    ),
    startSessionRuntimeFallbackTurn: vi.fn((_id: string) => undefined),
    interruptedTurnsResume: vi.fn(() => true),
    touchUserSendInDb: vi.fn(async (id: string) => {
      calls.push(`touch:${id}`);
    }),
    tapWindowBroadcast: vi.fn((channel: string, payload: { sessionId?: string }) => {
      if (channel === 'local-db:sessions:created') {
        calls.push(`created:${payload.sessionId}`);
      }
    }),
    createMessage: vi.fn(async (
      _sessionId?: string,
      _body?: {
        clientId: string;
        role: string;
        content: unknown;
        agentMeta?: Record<string, unknown> | null;
      },
    ) => {
      calls.push('createMessage');
    }),
    listMessagesForAgentHandoff: vi.fn(async () => [] as Array<{
      clientId: string;
      role: string;
      content: unknown;
      createdAt: number;
      agentMeta: Record<string, unknown> | null;
    }>),
    beginTurnChangeSetAtDispatch: vi.fn(async (session: { id: string }, anchorClientId: string) => {
      calls.push(`beginChangeSet:${session.id}:${anchorClientId}`);
    }),
    clearPendingTurnChangeSets: vi.fn(),
    setSessionProviderIdInDb: vi.fn(async (id: string, providerId: string) => {
      calls.push(`providerDb:${id}:${providerId}`);
    }),
    setSessionSourceInDb: vi.fn(async (id: string, source: string) => {
      calls.push(`sourceDb:${id}:${source}`);
    }),
    setSessionImChannelInDb: vi.fn(async (id: string, imChannel: string) => {
      calls.push(`imChannelDb:${id}:${imChannel}`);
    }),
    setSessionProvider: vi.fn(),
    hydrateSessionProvider: vi.fn(),
    createSessionRow: vi.fn(async () => undefined),
    peekPendingHandoff: vi.fn(async () => null as string | null),
    consumePendingHandoff: vi.fn(),
    peekGoalInactiveNote: vi.fn(async () => null as string | null),
    listProviders: vi.fn(async (): Promise<unknown[]> => []),
    getModelVisibilityOverride: vi.fn(() => undefined),
    readImDefaultSettings: vi.fn(),
    getWorkspaceProviderSource: vi.fn((..._args: unknown[]): string | null => null),
    agentDeviceId: null as string | null,
    readRemoteRoute: vi.fn(),
    readRemoteAutomaticDefaults: vi.fn(),
    readRemotePermissionModes: vi.fn(async () => ['ask', 'bypassPermissions']),
    getWorkspacePref: vi.fn((): unknown => null),
    isWorkspacePrefsMigrated: vi.fn(() => true),
    isSharedPrefsAdopted: vi.fn(() => true),
    useActualDefaults: false,
    statusCbs: new Map<string, (status: 'active' | 'aborting' | 'closed' | 'error') => void>(),
    eventCbs: new Map<string, (ev: AgentEvent) => void>(),
    interactionListeners: new Map<string, (req: unknown) => Promise<unknown>>(),
    headlessDuringSend: [] as boolean[],
    headlessAfterAccepted: [] as boolean[],
    installDesktopInteractionListener: vi.fn(),
    withRehydrateCloseSuppressed: vi.fn(async (_sessionId: string, fn: () => Promise<unknown>) =>
      fn(),
    ),
    resolvedConfig: {
      agentKind: 'claude-code' as const,
      model: 'test-model',
      effort: undefined as Effort | undefined,
      permissionMode: 'bypassPermissions',
      providerId: null as string | null,
    },
  };
});

const dbAccount = vi.hoisted(() => ({ current: {} as object }));
vi.mock('../../localDb/client/current', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../localDb/client/current')>()),
  getCurrentDbClientSnapshot: () => dbAccount.current,
}));

vi.mock('../../localDb/sessionOpening.js', () => ({
  openSession: vi.fn(
    async (
      input: { body: Record<string, unknown> },
      commit?: (row: Record<string, unknown>, assertCurrent: () => void) => Promise<unknown>,
    ) => {
      const row = {
        ...input.body,
        providerId: input.body.providerId ?? null,
        fastMode: !!input.body.fastMode,
      };
      return { row, value: commit ? await commit(row, () => undefined) : undefined };
    },
  ),
}));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('@cindy/maker-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/maker-core')>();
  return {
    Session: actual.Session,
    buildReviewReadGrants: actual.buildReviewReadGrants,
    confineReadOnlyMessageContent: actual.confineReadOnlyMessageContent,
    withAsyncQuestionChannelReply: actual.withAsyncQuestionChannelReply,
    hasSessionPermissionUpdates: actual.hasSessionPermissionUpdates,
    isAutoReviewUnavailableNotice: actual.isAutoReviewUnavailableNotice,
    isAutoReviewNoAvailableModelNotice: actual.isAutoReviewNoAvailableModelNotice,
    isAutoReviewQuotaExhaustedNotice: actual.isAutoReviewQuotaExhaustedNotice,
    isAutoReviewUnavailableMetadata: actual.isAutoReviewUnavailableMetadata,
    autoReviewReasonFromMetadata: actual.autoReviewReasonFromMetadata,
    AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT: actual.AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT,
    isAutoReviewConfirmUndeliveredNotice: actual.isAutoReviewConfirmUndeliveredNotice,
    isTerminalAgentErrorEvent: actual.isTerminalAgentErrorEvent,
    isContextOverflowErrorMessage: actual.isContextOverflowErrorMessage,
    isNetworkishErrorMessage: actual.isNetworkishErrorMessage,
    isOverloadErrorMessage: actual.isOverloadErrorMessage,
    MAIN_OWNED_SEND_CONTEXT: actual.MAIN_OWNED_SEND_CONTEXT,
    parseOverloadError: actual.parseOverloadError,
    parseOverloadRetryProgress: actual.parseOverloadRetryProgress,
    parseTerminalRateLimitRetryProgress: actual.parseTerminalRateLimitRetryProgress,
    TERMINAL_RATE_LIMIT_RETRY_REASON: actual.TERMINAL_RATE_LIMIT_RETRY_REASON,
    parseToolLoopErrorDetails: actual.parseToolLoopErrorDetails,
    UPSTREAM_OVERLOAD_REASON: actual.UPSTREAM_OVERLOAD_REASON,
    UPSTREAM_STREAM_INTERRUPTED_REASON: actual.UPSTREAM_STREAM_INTERRUPTED_REASON,
  };
});
vi.mock('../../device-link/broadcast-tap.js', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: h.tapWindowBroadcast,
}));
vi.mock('../../maker-ipc/createdTaskTitles.js', () => ({ refineCreatedTaskTitle: vi.fn() }));
vi.mock('../../maker-ipc/register.js', () => ({
  acquirePendingAgentSwitchForDirectSend: h.acquirePendingAgentSwitchForDirectSend,
  acquirePendingAgentSwitchForImSend: h.acquirePendingAgentSwitch,
  beginTurnChangeSetAtDispatch: h.beginTurnChangeSetAtDispatch,
  canSwitchTaskAccount: h.canSwitchTaskAccount,
  canUseModelGroupOverloadFallback: h.canUseModelGroupOverloadFallback,
  tryChannelModelGroupOverloadFallback: h.tryChannelModelGroupOverloadFallback,
  startSessionRuntimeFallbackTurn: h.startSessionRuntimeFallbackTurn,
  updateImQueuedWorkingDir: vi.fn(),
  prepareBotSessionForImSend: h.prepareBot,
  prepareUnhealthySessionForSend: h.prepareUnhealthy,
  wireSessionToIpc: vi.fn(),
  isSessionInTurn: () => false,
  installDesktopInteractionListener: h.installDesktopInteractionListener,
  noteSilentStopUserSend: vi.fn(),
  onSilentStopSettled: vi.fn(() => () => {}),
}));
vi.mock('../../im/shared/channelDefaultRouteSync.js', () => ({
  createDefaultRouteFollower: (policy: unknown) => { h.followPolicy(policy); return { syncUnderLock: h.syncDefaultRoute }; },
}));
vi.mock('../defaultRouteFollow.js', () => ({
  isHookDefaultRouteRow: vi.fn(),
  writeHookDefaultRouteRecord: h.writeDefaultRecord,
}));
vi.mock('../../turn-change-set/store.js', () => ({
  clearPendingTurnChangeSets: h.clearPendingTurnChangeSets,
}));
vi.mock('../../maker-host/send-outcome.js', () => ({
  toDesktopSessionDispatchOutcome: (result: { accepted?: boolean; reason?: string } | undefined) =>
    result?.accepted === false
      ? { dispatched: false as const, reason: result.reason ?? 'rejected' }
      : { dispatched: true as const },
}));
vi.mock('../../messagePersistBroadcaster.desktop.js', () => ({
  enqueueDurableWrite: vi.fn(async (_label: string, fn: () => unknown) => fn()),
}));
vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: h.createMessage,
}));
vi.mock('../../localDb/agentHandoffHistory.js', () => ({
  listMessagesForAgentHandoff: h.listMessagesForAgentHandoff,
}));
vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({
  getSessionRowSnapshot: vi.fn(async () => null),
  getSessionRowSnapshotStrict: vi.fn(async () => null),
}));
vi.mock('../../localDb/ipc/sessions.js', () => ({
  setSessionProviderIdInDb: h.setSessionProviderIdInDb,
  setSessionSourceInDb: h.setSessionSourceInDb,
  setSessionImChannelInDb: h.setSessionImChannelInDb,
  setWorktreePathInDb: vi.fn(async () => undefined),
  touchUserSendInDb: h.touchUserSendInDb,
}));
vi.mock('../../maker-host/session-provider-store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../maker-host/session-provider-store.js')>(),
  getSessionProvider: () => null,
  setSessionProvider: h.setSessionProvider,
  hydrateSessionProvider: h.hydrateSessionProvider,
}));
vi.mock('../../maker-host/anthropic-responses-bridge-host.js', () => ({
  getResponsesBridgeHandler: () => ({ handle: h.bridgeHandle }),
  getPiNativeSubscriptionHandler: vi.fn(),
}));
vi.mock('../../maker-host/subscription-fast-policy.js', () => ({
  createSubscriptionFastPolicy: () => ({ isAllowed: () => true, isRequestAllowed: () => true }),
}));
vi.mock('../../maker-host/claude-fast-mode-log.js', () => ({
  createClaudeFastModeRequestTransform: () => () => null,
  createClaudeFastModeResponseObserver: () => () => undefined,
}));
vi.mock('../../maker-host/runtime-configs.js', () => ({
  claudeUpstreamEndpoint: () => 'http://127.0.0.1:1',
}));
vi.mock('../../maker-host/session-storage.js', () => ({
  desktopSessionStorage: { create: h.createSessionRow },
}));
vi.mock('../../maker-ipc/agentHandoffPendingSingleton.js', () => ({
  agentHandoffPending: {
    peek: h.peekPendingHandoff,
    consume: h.consumePendingHandoff,
  },
}));
const taskMove = vi.hoisted(() => ({ notice: vi.fn((_sessionId: string): string | null => null) }));
vi.mock('../../im/shared/taskMoveNotice.js', () => ({ taskMoveImNotice: taskMove.notice }));
vi.mock('../../goal-host/inactiveNote.js', () => ({
  peekGoalInactiveNote: h.peekGoalInactiveNote,
}));
vi.mock('../../imageCacheStore.desktop.js', () => ({
  resolveSafe: vi.fn(),
}));
const cindyMock = vi.hoisted(() => ({
  ingestMedia: vi.fn(async ({ mimeType }: { mimeType: string }) => {
    const ext = mimeType === 'video/mp4' ? '.mp4' : mimeType === 'audio/ogg' ? '.ogg' : '.png';
    return {
      hash: 'a'.repeat(64),
      ext,
      mimeType,
      bytes: 8,
      url: `cindy-media://blobs/${'a'.repeat(64)}${ext}`,
      deduplicated: false,
      refIds: ['ref-1'],
    };
  }),
  supportedMime: vi.fn((mimeType: string) =>
    ['image/png', 'image/jpeg', 'video/mp4', 'audio/ogg'].includes(mimeType),
  ),
  resolveSafe: vi.fn((url: string) => ({
    absPath: `/blobs/${url.slice('cindy-media://blobs/'.length)}`,
    mimeType: 'image/png',
    hash: 'a'.repeat(64),
  })),
}));
vi.mock('../../cindy-media/ingest.js', () => ({
  ingestMedia: cindyMock.ingestMedia,
  supportedMime: cindyMock.supportedMime,
}));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({ resolveSafe: cindyMock.resolveSafe }));
vi.mock('../../worktree/restore.js', () => ({ ensureImWorktreeReady: vi.fn(async () => true) }));
vi.mock('../../worktree/index.js', () => ({
  worktreeStore: { get: () => undefined },
  WorktreeManager: { removeWorktreeForSession: vi.fn(async () => undefined) },
}));
vi.mock('../../im/defaultSettingsStore.js', () => ({
  readImDefaultSettings: h.readImDefaultSettings,
}));
vi.mock('../workspaceProviderSourceStore.js', () => ({
  getWorkspaceProviderSource: h.getWorkspaceProviderSource,
  getWorkspaceProviderRoute: (...args: unknown[]) => {
    const providerId = h.getWorkspaceProviderSource(...args);
    return providerId ? { providerId, agentDeviceId: h.agentDeviceId } : null;
  },
}));
vi.mock('../../im/remoteProviderRoute.js', () => ({
  readImRemoteProviderRoute: h.readRemoteRoute,
  readImRemoteAutomaticDefaults: h.readRemoteAutomaticDefaults,
  readImRemotePermissionModes: h.readRemotePermissionModes,
}));
vi.mock('../workspacePrefsStore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workspacePrefsStore.js')>()),
  getWorkspacePref: h.getWorkspacePref,
  isWorkspacePrefsMigrated: h.isWorkspacePrefsMigrated,
  isSharedPrefsAdopted: h.isSharedPrefsAdopted,
}));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders: h.listProviders }),
}));
vi.mock('../../maker-host/model-visibility-mirror.js', () => ({
  getModelVisibilityOverride: h.getModelVisibilityOverride,
  waitForModelVisibilityMirror: vi.fn(async () => {}),
}));
vi.mock('../defaults.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../defaults.js')>();
  return {
    ...actual,
    resolveHookSessionConfig: (
      ...args: Parameters<typeof actual.resolveHookSessionConfig>
    ): ReturnType<typeof actual.resolveHookSessionConfig> =>
      h.useActualDefaults ? actual.resolveHookSessionConfig(...args) : { ...h.resolvedConfig },
  };
});

function makePermissionModeFake() {
  let permissionModeState: PermissionModeState = {
    mode: 'bypassPermissions',
    generation: 0,
  };
  const setPermissionMode = vi.fn(async (mode: PermissionMode) => {
    void mode;
  });
  const setPermissionModeTracked = vi.fn(async (mode: PermissionMode) => {
    await setPermissionMode(mode);
    permissionModeState = { mode, generation: permissionModeState.generation + 1 };
    return { ...permissionModeState };
  });
  const setPermissionModeIfUnchanged = vi.fn(
    async (expected: PermissionModeState, mode: PermissionMode) => {
      if (
        permissionModeState.mode !== expected.mode ||
        permissionModeState.generation !== expected.generation
      ) {
        return false;
      }
      await setPermissionMode(mode);
      permissionModeState = { mode, generation: permissionModeState.generation + 1 };
      return true;
    },
  );
  const acquireTurnLease = vi.fn(() => vi.fn());
  return {
    get permissionModeState() {
      return { ...permissionModeState };
    },
    setPermissionMode,
    setPermissionModeTracked,
    setPermissionModeIfUnchanged,
    acquireTurnLease,
  };
}

function makeFakeSession(
  id: string,
  status: 'active' | 'aborting' | 'closed' | 'error' = 'active',
) {
  const permission = makePermissionModeFake();
  return {
    id,
    getStatus: () => status,

    ...({ instanceId: `instance-${id}` } as { instanceId?: string }),
    workDir: 'D:/repo',
    get permissionModeState() {
      return permission.permissionModeState;
    },
    setPermissionMode: permission.setPermissionMode,
    setPermissionModeTracked: permission.setPermissionModeTracked,
    setPermissionModeIfUnchanged: permission.setPermissionModeIfUnchanged,
    acquireTurnLease: permission.acquireTurnLease,
    onEvent(cb: (ev: { type: string; data: unknown }) => void) {
      h.eventCbs.set(id, cb);
      return () => {
        h.eventCbs.delete(id);
      };
    },
    onStatusChange(cb: (status: 'active' | 'aborting' | 'closed' | 'error') => void) {
      h.statusCbs.set(id, cb);
      return () => {
        h.statusCbs.delete(id);
      };
    },
    setInteractionListener(listener: (req: unknown) => Promise<unknown>) {
      h.interactionListeners.set(id, listener);
    },
    send: vi.fn(
      async (
        _msg: unknown,
        opts: {
          afterTurnReserved?: () => Promise<void> | void;
          beforeProviderStart?: () => Promise<void> | void;
          onAccepted?: () => Promise<void>;
        },
      ): Promise<unknown> => {
        h.headlessDuringSend.push(isHeadlessGhostSetupTurn(id));
        await opts.afterTurnReserved?.();
        await opts.beforeProviderStart?.();
        await opts.onAccepted?.();
        h.headlessAfterAccepted.push(isHeadlessGhostSetupTurn(id));
        queueMicrotask(() => h.eventCbs.get(id)?.({ type: 'done', data: null }));
        return { accepted: true };
      },
    ),
  };
}

const fakeMaker = {
  createSession: vi.fn(async (opts: { id?: string }) => makeFakeSession(opts.id ?? 'sess-x')),
  recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
  getSessionMeta: vi.fn(async () => ({
    workDir: 'D:/repo',
    model: 'meta-model',
    ...({ effort: 'high', fastMode: true } as { effort?: Effort; fastMode?: boolean }),
    sdkSessionId: 'sdk-1' as string | undefined,
    agentKind: 'claude-code' as const,
    permissionMode: undefined as 'ask' | 'bypassPermissions' | undefined,
    agentDeviceId: undefined as string | undefined,
  })),
  getSession: vi.fn(),
  closeSession: vi.fn(async () => undefined),
  getCapabilities: vi.fn(() => ({
    availableModels: [],
    permissionModes: [{ id: 'ask' }, { id: 'bypassPermissions' }],
    turnPermissionPolicy: {
      supported: { supported: true },
      unsupportedPermissionModes: ['bypassPermissions'],
    },
  })),
};

vi.mock('../../maker-host/index.js', () => ({
  getMaker: () => fakeMaker,
  withRehydrateCloseSuppressed: h.withRehydrateCloseSuppressed,
}));
vi.mock('../../im/shared/sessionProviderLabel.js', () => ({
  resolveSessionErrorContext: vi.fn(async () => ({ providerLabel: 'OpenAI', modelLabel: 'GPT-6 Astra', taskLabel: '测试任务（sess-new）' })),
}));

import { createDesktopHookSessionRunner as createSessionRunner, resolveSharedImProjectConfig } from '../session-runner.desktop.js';
import { extractToolResultMediaUrls } from '../session-runner.js';
import { resolveLenientSessionRoute } from '../../maker-host/model-route-guard-live.js';
import {
  MAIN_OWNED_SEND_CONTEXT, Session, buildReviewReadGrants, confineReadOnlyMessageContent,
  type AgentSessionHandle, type Capabilities,
} from '@cindy/maker-core';
import { observeHookTurn } from '../turnObserver.js';
import { buildHookPromptNote, SLACK_HOOK_PROMPT_NOTE } from '../outbound.js';
import { resolveSafe as resolveXdtImage } from '../../imageCacheStore.desktop.js';
import { isHeadlessGhostSetupTurn } from '../../mcp-integrations/ghostSetupInteractionSurface.js';
import { createModelRoutingTransform, setClaudeProxySessionIdResolver } from '../../maker-host/anthropic-compat-proxy-host.js';
import { clearAllSessionRuntimeAxes, setSessionEffort, setSessionFastMode } from '../../maker-host/session-effort-store.js';
import { registerModelGroupStartBridge } from '../../model-groups/startBridge.js';
import { readChannelToolScope } from '../../im/shared/channelToolScope.js';
import { bindImRuntimeFixture } from '../../im/__tests__/bindImRuntimeFixture.js';

let mockHookAutoReviewHistory: Array<{ clientId: string; role: string; content: unknown; createdAt?: number; agentMeta: Record<string, unknown> | null }> | null = null;

bindImRuntimeFixture({
  maker: () => fakeMaker as never,
  createSession: opts => fakeMaker.createSession(opts) as never,
  readDefaults: h.readImDefaultSettings,
  listProviders: h.listProviders as never,
  pendingHandoff: { peek: h.peekPendingHandoff, consume: h.consumePendingHandoff },
  readAutoReviewHistory: async () => mockHookAutoReviewHistory ?? [],
  interruptedTurnsResume: () => h.interruptedTurnsResume(),
  resolveImageUrl: url => (url.startsWith('cindy-media://') ? cindyMock.resolveSafe(url) : resolveXdtImage(url)).absPath,
  resolveLenientSessionRoute: (...args) => resolveLenientSessionRoute(...args),
  sessionControl: {
    acquirePendingAgentSwitchForDirectSend: h.acquirePendingAgentSwitchForDirectSend,
    acquirePendingAgentSwitchForImSend: h.acquirePendingAgentSwitch as never,
    beginTurnChangeSetAtDispatch: h.beginTurnChangeSetAtDispatch as never,
    canSwitchTaskAccount: h.canSwitchTaskAccount,
    canUseModelGroupOverloadFallback: h.canUseModelGroupOverloadFallback,
    tryChannelModelGroupOverloadFallback: h.tryChannelModelGroupOverloadFallback,
    startSessionRuntimeFallbackTurn: h.startSessionRuntimeFallbackTurn,
    prepareUnhealthySessionForSend: h.prepareUnhealthy as never,
    wireSessionToIpcExternal: vi.fn(),
    noteSilentStopUserSend: vi.fn(),
    onSilentStopSettled: vi.fn(() => () => {}),
    isSessionInTurn: () => false,
  },
});

const log = { info: vi.fn(), warn: vi.fn() };

function createMakerHookSessionRunner(options: { log: typeof log }) {
  return createSessionRunner({
    ...options,
    attachmentRoot: () => { throw new Error('No plain-file attachments in this fixture'); },
  });
}

const HELLO_WITH_NOTE = `hello\n\n${SLACK_HOOK_PROMPT_NOTE}`;

function catalogModel(id: string, name = id): CatalogModel {
  return {
    id,
    name,
    contextWindow: 200_000,
    efforts: ['low', 'high'],
    defaultEffort: 'high',
  };
}

function connectedProvider(
  id: string,
  models: CatalogModel[],
  agentKind: 'claude-code' | 'codex' = 'claude-code',
): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    agents: [agentKind],
    auth: { method: 'managed' },
    routing: {
      [agentKind]: { upstream: 'https://example.test', authStrategy: 'gateway-key' },
    },
    models: { [agentKind]: models },
    connected: true,
  };
}

function baseReq(
  overrides: Partial<Parameters<ReturnType<typeof createMakerHookSessionRunner>['run']>[0]>,
) {
  return {
    sessionId: 'sess-new',
    isNew: true,
    workingDir: 'D:/repo/.xdt-worktrees/wt-1',
    agentKind: null,
    model: null,
    effort: null,
    permissionMode: null,
    title: '[Slack·DM] dm:U1:g0',
    prompt: 'hello',
    origin: {
      connectionId: 'slack',
      connectionName: 'XDMaker Slack',
      externalKey: 'slack:dm:U1:g0',
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearAllSessionRuntimeAxes();
  setClaudeProxySessionIdResolver(() => null);
  h.acquirePendingAgentSwitch.mockReset();
  h.acquirePendingAgentSwitch.mockResolvedValue(() => {});
  h.calls.length = 0;
  h.prepareUnhealthy.mockReset().mockResolvedValue(false);
  h.canSwitchTaskAccount.mockReset().mockResolvedValue(false);
  h.canUseModelGroupOverloadFallback.mockReset().mockResolvedValue(false);
  h.tryChannelModelGroupOverloadFallback.mockReset().mockResolvedValue({ outcome: 'unchanged' });
  h.startSessionRuntimeFallbackTurn.mockReset();
  h.interruptedTurnsResume.mockReset().mockReturnValue(true);
  h.peekPendingHandoff.mockReset().mockResolvedValue(null);
  h.eventCbs.clear();
  h.headlessDuringSend.length = 0;
  h.headlessAfterAccepted.length = 0;
  h.listProviders.mockReset();
  h.listProviders.mockResolvedValue([]);
  h.getModelVisibilityOverride.mockReset();
  h.getModelVisibilityOverride.mockReturnValue(undefined);
  h.readImDefaultSettings.mockReturnValue({ agentKind: 'claude-code', agents: {} });
  h.useActualDefaults = false;
  h.resolvedConfig.permissionMode = 'bypassPermissions';
  h.resolvedConfig.providerId = null;
  h.getWorkspaceProviderSource.mockReturnValue(null);
  h.agentDeviceId = null;
  h.readRemoteRoute.mockReset();
  h.readRemoteAutomaticDefaults.mockReset();
  h.readRemotePermissionModes.mockReset();
  h.readRemotePermissionModes.mockResolvedValue(['ask', 'bypassPermissions']);
  h.readImDefaultSettings.mockReturnValue({ agentKind: 'claude-code', agents: {
    'claude-code': { providerId: null, model: 'test-model', effort: 'high' },
    codex: { providerId: null, model: 'gpt-5.5', effort: 'high' },
    pi: { providerId: null, model: 'test-model', effort: 'high' },
  } });
  h.getWorkspacePref.mockReturnValue(null);
  h.isWorkspacePrefsMigrated.mockReturnValue(true);
  h.isSharedPrefsAdopted.mockReturnValue(true);
  h.peekPendingHandoff.mockResolvedValue(null);
  h.listMessagesForAgentHandoff.mockReset();
  h.listMessagesForAgentHandoff.mockResolvedValue([]);
});


afterEach(() => setMainLocale('en'));

describe('hook task model selection on next send', () => {
  it('resolves plugin IM from the shared project row before any official channel adopts it', async () => {
    h.useActualDefaults = true;
    h.isSharedPrefsAdopted.mockReturnValue(false);
    h.getWorkspacePref.mockImplementation((...args: unknown[]) => args[0] === 'shared'
      ? { workspace: 'chat', agentKind: 'codex', model: 'remote-model', effort: 'high', permissionMode: 'ask' }
      : { workspace: 'chat', agentKind: 'codex', model: 'wrong-model', effort: 'low', permissionMode: 'bypassPermissions' });
    h.getWorkspaceProviderSource.mockImplementation((...args: unknown[]) => args[0] === 'shared' ? 'remote-provider' : 'wrong-provider');
    h.agentDeviceId = 'share:owner';
    h.readRemoteRoute.mockResolvedValue({ model: catalogModel('remote-model') });
    const result = await resolveSharedImProjectConfig('chat', log);
    expect(result).toMatchObject({ agentKind: 'codex', model: 'remote-model', effort: 'high', permissionMode: 'ask',
      providerId: 'remote-provider', agentDeviceId: 'share:owner' });
    expect(h.readRemoteRoute).toHaveBeenCalledWith({ agentDeviceId: 'share:owner', agentKind: 'codex', providerId: 'remote-provider', model: 'remote-model' });
  });
  it('blocks the excluded credits provider only when resolving project defaults for a new IM task', async () => {
    h.useActualDefaults = true;
    h.readImDefaultSettings.mockReturnValue({
      ...IM_DEFAULT_SETTINGS, modelGroup: 'coding', agentKind: 'codex',
      agents: { ...IM_DEFAULT_SETTINGS.agents, codex: { model: 'local-codex', providerId: 'openai', effort: '' } },
    });
    const providers = [connectedProvider('openai', [catalogModel('local-codex')], 'codex')];
    const bridge = {
      resolve: vi.fn(),
      prepare: vi.fn().mockResolvedValue({
        token: 'fixture', unavailable: {
          outcome: 'unavailable', groupName: 'Coding', trace: [],
          creditsExcludedSources: [{ providerId: 'openai', accountId: 'default', soleAccount: true }],
        },
      }),
      retrySharedAcp: vi.fn(), discard: vi.fn(),
      attach: vi.fn(), dispatched: vi.fn(),
    };
    registerModelGroupStartBridge(bridge);
    try {
      await expect(resolveSharedImProjectConfig('chat', log, providers, { newTask: true }))
        .rejects.toThrow('hook session route unavailable:');
      await expect(resolveSharedImProjectConfig('chat', log, providers))
        .resolves.toMatchObject({ providerId: 'openai', model: 'local-codex' });
    } finally {
      registerModelGroupStartBridge(null);
    }
  });
  it('creates an automatic remote workspace task and follows its resolved route', async () => {
    h.useActualDefaults = true;
    h.readImDefaultSettings.mockReturnValue(IM_DEFAULT_SETTINGS);
    h.getWorkspaceProviderSource.mockReturnValue('remote-provider');
    h.agentDeviceId = 'share:owner';
    const resolved = { ...IM_DEFAULT_SETTINGS, agentKind: 'codex', agents: { ...IM_DEFAULT_SETTINGS.agents,
      codex: { model: 'remote-model', providerId: 'remote-provider', effort: 'high', agentDeviceId: 'share:owner' },
    } };
    h.readRemoteAutomaticDefaults.mockResolvedValue(resolved);
    h.readRemoteRoute.mockResolvedValue({ model: catalogModel('remote-model') });
    const req = baseReq({ createOnly: true, workspaceAlias: 'repo', source: { im: 'telegram' } });
    expect((await createMakerHookSessionRunner({ log }).run(req)).status).toBe('ok');
    expect(h.readRemoteAutomaticDefaults).toHaveBeenCalledWith(IM_DEFAULT_SETTINGS, {
      agentDeviceId: 'share:owner', agentKind: undefined, providerId: 'remote-provider',
    });
    expect(h.createSessionRow).toHaveBeenCalledWith(expect.objectContaining({ agentKind: 'codex', model: 'remote-model', agentDeviceId: 'share:owner' }));
    expect(h.writeDefaultRecord.mock.calls[0][1]).toContain('remote-model');
    h.readRemoteAutomaticDefaults.mockResolvedValue(null);
    await expect(createMakerHookSessionRunner({ log }).run(req)).rejects.toThrow('no available default model');
  });

  it.each([true, false])('applies stale workspace source checks after automatic selection (connected=%s)', async (connected) => {
    h.useActualDefaults = true;
    h.readImDefaultSettings.mockReturnValue(IM_DEFAULT_SETTINGS);
    h.getWorkspaceProviderSource.mockReturnValue('old-claude');
    h.getWorkspacePref.mockReturnValue({ workspace: 'repo', agentKind: 'codex', model: null, effort: null, permissionMode: null });
    h.listProviders.mockResolvedValue([
      { ...connectedProvider('old-claude', [catalogModel('old-claude')]), connected },
      { ...connectedProvider('openai', [catalogModel('gpt-6.1-sol')], 'codex'), access: { kind: 'subscription' } },
    ]);
    const run = () => createMakerHookSessionRunner({ log }).run(baseReq({ createOnly: true, workspaceAlias: 'repo', source: { im: 'telegram' } }));
    if (connected) {
      expect((await run()).status).toBe('ok');
      expect(h.createSessionRow).toHaveBeenCalledWith(expect.objectContaining({ agentKind: 'codex', model: 'gpt-6.1-sol' }));
      expect(h.setSessionProviderIdInDb).toHaveBeenCalledWith('sess-new', 'openai');
    } else {
      await expect(run()).rejects.toThrow('selected provider "old-claude"');
      expect(h.createSessionRow).not.toHaveBeenCalled();
    }
  });
  it.each([false, true])('refreshes the migrated provider and drops the stale native id after pre-send account recovery (temporary settings: %s)', async temporary => {
    const { getSessionRowSnapshot, getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshot).mockResolvedValueOnce({ providerId: 'openai-old', agentDeviceId: null } as never);
    vi.mocked(getSessionRowSnapshotStrict).mockResolvedValueOnce({ status: 'active', providerId: 'openai' } as never);
    if (temporary) acceptSessionRuntimeMutation({ sessionId: 'sess-new', source: 'agent', deferred: false,
      profile: { agentKind: 'claude-code', model: 'effective-model', providerId: 'openai-old', effort: 'max', fastMode: true } });
    h.prepareUnhealthy.mockImplementationOnce(async () => {
      remapSessionRuntimeProvider({ sessionId: 'sess-new', fromProviderId: 'openai-old', toProviderId: 'openai',
        expectedOwnerEpoch: captureSessionRuntimeControlOwnerEpoch(), expectedGeneration: getSessionRuntimeControlSnapshot('sess-new').generation });
      return true;
    });
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false }));
    expect(result.status, result.errorMessage ?? undefined).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'openai', resumeSessionId: undefined }));
    expect(h.hydrateSessionProvider).toHaveBeenCalledWith(expect.any(String), 'openai');
    if (temporary) expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      model: 'effective-model', effort: 'max', fastMode: true,
    }));
    clearSessionRuntimeControlState('sess-new');
  });

  it.each([
    { model: 'chatgpt/gpt-5.4', effort: 'high' as const, fastMode: true, stale: false },
    { model: 'xai/grok-4.6', effort: undefined, fastMode: false, stale: true },
  ])('hydrates X companion bridge preferences for $model', async ({ model, effort, fastMode, stale }) => {
    const req = baseReq({ isNew: false, companionBotId: 'bot-one', source: { im: 'x' } });
    if (stale) {
      setSessionEffort(req.sessionId, 'high');
      setSessionFastMode(req.sessionId, true);
    }
    const meta = await fakeMaker.getSessionMeta();
    fakeMaker.getSessionMeta.mockResolvedValueOnce({ ...meta, model, effort, fastMode });
    setClaudeProxySessionIdResolver(() => req.sessionId);
    fakeMaker.createSession.mockImplementationOnce(async (opts) => {
      const parsedBody = { model, messages: [{ role: 'user', content: 'hello' }] };
      const route = await createModelRoutingTransform()(parsedBody, {
        reqId: 1, method: 'POST', url: '/v1/messages',
        headers: { 'x-claude-code-session-id': 'sdk-fixture' },
      });
      expect(route?.localHandler).toBeTypeOf('function');
      await route!.localHandler!({ parsedBody } as Parameters<NonNullable<NonNullable<typeof route>['localHandler']>>[0]);
      expect(h.bridgeHandle).toHaveBeenCalledWith(expect.objectContaining({
        prefs: { reasoningEffort: effort, fast: fastMode },
      }));
      return makeFakeSession(opts.id ?? req.sessionId);
    });
    const outcome = await createMakerHookSessionRunner({ log }).run(req);
    expect(outcome.status, outcome.errorMessage ?? undefined).toBe('ok');
    expect(h.bridgeHandle).toHaveBeenCalledOnce();
  });

  it('preserves X companion model options and blocks unavailable companions', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const req = baseReq({ isNew: false, companionBotId: 'bot-one', source: { im: 'x' }, cancelSignal: new AbortController().signal });
    expect((await runner.run(req)).status).toBe('ok');
    expect(req.cancelSignal).toBeInstanceOf(AbortSignal);
    expect(h.prepareBot).toHaveBeenCalledWith(req.sessionId, req.cancelSignal);
    expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      model: 'meta-model', effort: 'high', fastMode: true,
      vendorOptions: expect.objectContaining({ source: 'x' }),
    }));
    fakeMaker.createSession.mockClear();
    h.prepareBot.mockResolvedValueOnce('Companion paused');
    expect(await runner.run(req)).toMatchObject({ status: 'error', errorMessage: 'Companion paused' });
    expect(fakeMaker.createSession).not.toHaveBeenCalled();
  });

  it('localizes companion prepareSend subscription quota errors and uses authorized Smart Routing fallback once', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const req = baseReq({ isNew: false, companionBotId: 'bot-one', source: { im: 'feishu' } });
    const quotaErr = new Error(
      `[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=${Date.now() + 3_600_000}\nsecret=sk-ant-hook`,
    );

    h.prepareBot.mockRejectedValueOnce(quotaErr);
    const rejected = await runner.run(req);
    expect(rejected.status).toBe('error');
    expect(rejected.errorMessage).not.toContain('SUBSCRIPTION_ACCOUNT_LIMITED');
    expect(rejected.errorMessage).not.toContain('sk-ant-hook');
    expect(rejected.errorMessage).toMatch(/订阅账号|subscription account|usage limit|用量已达上限/i);
    expect(h.tryChannelModelGroupOverloadFallback).not.toHaveBeenCalled();
    expect(fakeMaker.createSession).not.toHaveBeenCalled();

    h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
    h.tryChannelModelGroupOverloadFallback.mockResolvedValueOnce({
      outcome: 'switched',
      sourceSwitch: { from: 'Claude · A', to: 'Claude · B' },
    });
    h.prepareBot.mockRejectedValueOnce(quotaErr);
    const recovered = await runner.run(req);
    expect(recovered.status).toBe('ok');
    expect(h.tryChannelModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(1);

    h.tryChannelModelGroupOverloadFallback.mockClear();
    h.prepareBot.mockRejectedValueOnce(Object.assign(new Error('local precondition'), { code: 'PRECONDITION_FAILED' }));
    await expect(runner.run(req)).rejects.toThrow('local precondition');
    expect(h.tryChannelModelGroupOverloadFallback).not.toHaveBeenCalled();

    h.canUseModelGroupOverloadFallback.mockResolvedValue(false);
    fakeMaker.createSession.mockRejectedValueOnce(new Error('[CODEX_ACCOUNT_SERVICE_UNREACHABLE] raw secret=tok'));
    const newSessionRejected = await runner.run(baseReq({ isNew: true, source: { im: 'feishu' } }));
    expect(newSessionRejected.status).toBe('error');
    expect(newSessionRejected.errorMessage).not.toContain('CODEX_ACCOUNT_SERVICE_UNREACHABLE');
    expect(newSessionRejected.errorMessage).not.toContain('secret=tok');
    expect(newSessionRejected.errorMessage).toMatch(/Codex|账号服务|unreachable|connect/i);

    const { ImAccountScopeClosedError } = await import('../../im/accountBoundary.js');
    h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
    h.tryChannelModelGroupOverloadFallback.mockRejectedValueOnce(new ImAccountScopeClosedError());
    h.prepareBot.mockRejectedValueOnce(quotaErr);
    await expect(runner.run(req)).rejects.toBeInstanceOf(ImAccountScopeClosedError);

    h.canUseModelGroupOverloadFallback.mockResolvedValue(false);
    h.canSwitchTaskAccount.mockResolvedValueOnce(true);
    h.prepareUnhealthy.mockRejectedValueOnce(new ImAccountScopeClosedError());
    h.tryChannelModelGroupOverloadFallback.mockClear();
    h.prepareBot.mockRejectedValueOnce(quotaErr);
    await expect(runner.run(req)).rejects.toBeInstanceOf(ImAccountScopeClosedError);
    expect(h.tryChannelModelGroupOverloadFallback).not.toHaveBeenCalled();
  });

  it('runs default following under the send lock before reading metadata', async () => {
    const readMeta = fakeMaker.getSessionMeta.getMockImplementation()!;
    h.acquirePendingAgentSwitch.mockImplementationOnce(async (id, sync) => {
      expect(id).toBe('sess-new');
      await sync();
      return () => {};
    });
    fakeMaker.getSessionMeta.mockImplementationOnce(async () => {
      expect(h.syncDefaultRoute).toHaveBeenCalledWith('sess-new');
      return readMeta();
    });
    await createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false }));
  });

  it('tells the chat where a task that moved to another computer went, without running it', async () => {
    taskMove.notice.mockReturnValueOnce('moved to Office Mac');
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false }));
    expect(result).toMatchObject({ status: 'error', errorMessage: 'moved to Office Mac' });
    expect(taskMove.notice).toHaveBeenCalledWith('sess-new');
    expect(h.acquirePendingAgentSwitch).not.toHaveBeenCalled();
    expect(fakeMaker.getSessionMeta).not.toHaveBeenCalled();
  });

  it('uses current local workspace defaults instead of stale dispatch model hints', async () => {
    h.useActualDefaults = true;
    const providers = [connectedProvider('xd', [catalogModel('test-model')])];
    h.getWorkspacePref.mockReturnValue({
      channel: 'telegram', teamId: null, workspace: 'repo',
      agentKind: 'claude-code', model: 'test-model', effort: 'high', permissionMode: null,
    });
    await createMakerHookSessionRunner({ log }).run(baseReq({
      isNew: false, model: 'stale-model', workspaceAlias: 'repo',
      source: { im: 'telegram', userText: 'hello' },
    }));
    const policy = h.followPolicy.mock.calls[0][0];
    const target = await policy.resolveTarget(providers);
    expect(target).toMatchObject({ agentKind: 'claude-code', model: 'test-model', providerId: 'xd' });
    expect(target.fingerprint).toBe(policy.fingerprint());
    expect(h.getWorkspacePref).toHaveBeenCalledWith('shared', null, 'repo');
    expect(h.readImDefaultSettings).toHaveBeenCalledWith();
  });

  it.each(['discord', 'wecom', 'dingtalk', 'taptap'] as const)('官方 %s 只读共用项目配置: 不等并入, 也不吃服务端便签', async (im) => {
    h.useActualDefaults = true;
    h.isSharedPrefsAdopted.mockReturnValue(false);
    h.getWorkspacePref.mockImplementation((...args: unknown[]) => args[0] === 'shared'
      ? { workspace: 'repo', agentKind: 'claude-code', model: 'test-model', effort: null, permissionMode: null }
      : null);
    await createMakerHookSessionRunner({ log }).run(baseReq({
      isNew: false, model: 'stale-model', effort: 'low', workspaceAlias: 'repo',
      source: { im, userText: 'hello' },
    }));
    const policy = h.followPolicy.mock.calls[0][0];
    const target = await policy.resolveTarget([connectedProvider('xd', [catalogModel('test-model')])]);
    expect(target).toMatchObject({ agentKind: 'claude-code', model: 'test-model', effort: 'high' });
    expect(h.getWorkspacePref).toHaveBeenCalledWith('shared', null, 'repo');
    expect(h.getWorkspaceProviderSource).toHaveBeenCalledWith('shared', null, 'repo');
    expect((h.getWorkspacePref.mock.calls as unknown[][]).some((call) => call[0] === im)).toBe(false);
    expect(h.isSharedPrefsAdopted).not.toHaveBeenCalledWith(im);
  });

  it('渠道原有偏好尚未并入共用配置时, 继续读它自己的那一行与来源', async () => {
    h.useActualDefaults = true;
    h.isSharedPrefsAdopted.mockReturnValue(false);
    h.getWorkspacePref.mockReturnValue({
      channel: 'telegram', teamId: null, workspace: 'repo',
      agentKind: 'claude-code', model: 'test-model', effort: 'high', permissionMode: null,
    });
    await createMakerHookSessionRunner({ log }).run(baseReq({
      isNew: false, workspaceAlias: 'repo',
      source: { im: 'telegram', userText: 'hello' },
    }));
    const policy = h.followPolicy.mock.calls[0][0];
    const target = await policy.resolveTarget([connectedProvider('xd', [catalogModel('test-model')])]);
    expect(target).toMatchObject({ agentKind: 'claude-code', model: 'test-model' });
    expect(h.isSharedPrefsAdopted).toHaveBeenCalledWith('telegram');
    expect(h.getWorkspacePref).toHaveBeenCalledWith('telegram', null, 'repo');
    expect(h.getWorkspaceProviderSource).toHaveBeenCalledWith('telegram', null, 'repo');
  });

  it.each(['telegram', 'slack', 'x'])('resolves automatic %s defaults and follows catalog changes', async (channel) => {
    h.useActualDefaults = true;
    h.readImDefaultSettings.mockReturnValue(IM_DEFAULT_SETTINGS);
    const provider = { ...connectedProvider('openai', [catalogModel('current-recommendation')], 'codex'), access: { kind: 'subscription' as const } };
    h.listProviders.mockResolvedValue([provider]);
    const req = baseReq({ workspaceAlias: 'repo', source: { im: channel, userText: 'hello' } });
    const runner = createMakerHookSessionRunner({ log });
    expect((await runner.run({ ...req, createOnly: true })).status).toBe('ok');
    expect(h.createSessionRow).toHaveBeenCalledWith(expect.objectContaining({ agentKind: 'codex', model: 'current-recommendation' }));
    const creationFingerprint = h.writeDefaultRecord.mock.calls[0][1];
    await runner.run({ ...req, isNew: false });
    const policy = h.followPolicy.mock.calls[0][0];
    expect(policy.fingerprint()).not.toBe(creationFingerprint);
    provider.models.codex = [catalogModel('next-recommendation')];
    const next = await policy.resolveTarget([provider]);
    expect(next).toMatchObject({ agentKind: 'codex', model: 'next-recommendation', providerId: 'openai' });
    expect(next.fingerprint).not.toBe(creationFingerprint);
  });

  it.each([false, true])('records new official tasks with their creation defaults (createOnly=%s)', async (createOnly) => {
    const outcome = await createMakerHookSessionRunner({ log }).run(baseReq({
      createOnly, source: { im: 'telegram', userText: 'hello' },
    }));
    expect(outcome.status).toBe('ok');
    expect(h.writeDefaultRecord).toHaveBeenCalledWith('sess-new', expect.stringContaining('hook'));
    expect(h.acquirePendingAgentSwitch).not.toHaveBeenCalled();
  });

  it('uses the common automatic policy for a workspace with only an explicit engine', async () => {
    h.useActualDefaults = true;
    h.readImDefaultSettings.mockReturnValue({ ...IM_DEFAULT_SETTINGS, agents: { ...IM_DEFAULT_SETTINGS.agents,
      'claude-code': { providerId: 'xd', model: 'pinned-claude', effort: 'high' },
    } });
    h.getWorkspacePref.mockReturnValue({ channel: 'telegram', teamId: null, workspace: 'repo',
      agentKind: 'codex', model: null, effort: null, permissionMode: null });
    h.listProviders.mockResolvedValue([{ ...connectedProvider('openai', [catalogModel('automatic-codex')], 'codex'), access: { kind: 'subscription' } }]);
    expect((await createMakerHookSessionRunner({ log }).run(baseReq({ createOnly: true,
      workspaceAlias: 'repo', source: { im: 'telegram', userText: 'hello' },
    }))).status).toBe('ok');
    expect(h.createSessionRow).toHaveBeenCalledWith(expect.objectContaining({ agentKind: 'codex', model: 'automatic-codex' }));
  });

  it.each(['telegram', 'slack', 'x'])('preserves %s dispatch defaults until workspace migration completes', async (channel) => {
    h.useActualDefaults = true;
    h.isWorkspacePrefsMigrated.mockReturnValue(false);
    h.readImDefaultSettings.mockReturnValue({
      agentKind: 'claude-code',
      agents: { 'claude-code': { providerId: null, model: 'global-model', effort: 'high' } },
    });
    const providers = [connectedProvider('xd', [catalogModel('test-model'), catalogModel('global-model')])];
    h.listProviders.mockResolvedValue(providers);
    const req = baseReq({
      agentKind: 'claude-code', model: 'test-model', effort: 'high',
      workspaceAlias: 'repo', source: { im: channel, userText: 'hello' },
    });
    const runner = createMakerHookSessionRunner({ log });
    expect((await runner.run({ ...req, createOnly: true })).status).toBe('ok');
    const creationFingerprint = h.writeDefaultRecord.mock.calls[0][1];
    await runner.run({ ...req, isNew: false });
    const policy = h.followPolicy.mock.calls[0][0];
    expect(policy.fingerprint()).toBe(creationFingerprint);
    expect(await policy.resolveTarget(providers)).toMatchObject({
      model: 'test-model', providerId: 'xd', fingerprint: creationFingerprint,
    });

    h.isWorkspacePrefsMigrated.mockReturnValue(true);
    expect(await policy.resolveTarget(providers)).toMatchObject({ model: 'global-model' });
  });

  it('keeps the current route when the task workspace alias is unknown', async () => {
    await createMakerHookSessionRunner({ log }).run(baseReq({
      isNew: false, source: { im: 'telegram', userText: 'hello' },
    }));
    const policy = h.followPolicy.mock.calls[0][0];
    expect(policy.ownsRow({})).toBe(false);
  });

  it.each(['workspace', 'global'])('tracks changes to the %s default execution device', async (scope) => {
    h.useActualDefaults = true;
    h.readRemoteRoute.mockResolvedValue({ model: catalogModel('test-model') });
    const selectDevice = (agentDeviceId: string) => {
      if (scope === 'workspace') {
        h.getWorkspaceProviderSource.mockReturnValue('owner-provider');
        h.agentDeviceId = agentDeviceId;
      } else {
        h.readImDefaultSettings.mockReturnValue({
          agentKind: 'claude-code', agents: {
            'claude-code': { providerId: 'owner-provider', model: 'test-model', effort: 'high', agentDeviceId },
          },
        });
      }
    };
    selectDevice('share:owner');
    const runner = createMakerHookSessionRunner({ log });
    const req = baseReq({ workspaceAlias: 'chat', source: { im: 'telegram' } });
    expect((await runner.run({ ...req, createOnly: true })).status).toBe('ok');
    const creationFingerprint = h.writeDefaultRecord.mock.calls[0][1];
    await runner.run({ ...req, isNew: false });
    const policy = h.followPolicy.mock.calls[0][0];
    expect(policy.fingerprint()).toBe(creationFingerprint);
    expect(await policy.resolveTarget([])).toMatchObject({ agentDeviceId: 'share:owner', fingerprint: creationFingerprint });
    selectDevice('share:other');
    expect(policy.fingerprint()).not.toBe(creationFingerprint);
    expect(await policy.resolveTarget([])).toMatchObject({ agentDeviceId: 'share:other', fingerprint: policy.fingerprint() });
  });

  it.each(['claude-code', 'codex'] as const)('applies the selected %s route before reading metadata and sending', async (agentKind) => {
    let applied = false;
    const release = vi.fn();
    h.acquirePendingAgentSwitch.mockImplementationOnce(async () => {
      applied = true;
      return release;
    });
    fakeMaker.getSessionMeta.mockImplementationOnce(async () => {
      expect(applied).toBe(true);
      return { workDir: 'D:/repo', model: 'selected-model', sdkSessionId: 'selected-sdk',
        agentKind, permissionMode: undefined } as never;
    });
    const selected = makeFakeSession('sess-new');
    const send = selected.send.getMockImplementation()!;
    selected.send.mockImplementation(async (...args) => {
      expect(release).not.toHaveBeenCalled();
      return send(...args);
    });
    fakeMaker.createSession.mockImplementationOnce(async (opts) => {
      expect(opts).toMatchObject({ agentKind, model: 'selected-model' });
      return selected;
    });

    const result = await createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false }));
    expect(result.status).toBe('ok');
    expect(selected.send).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it('does not accept provider input when the durable reservation was reclaimed', async () => {
    const beforeInputProviderStart = vi.fn(async () => { throw new Error('reservation lost'); });
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false, beforeInputProviderStart }));
    expect(beforeInputProviderStart).toHaveBeenCalledOnce();
    expect(result.status).toBe('error');
    expect(h.headlessAfterAccepted).toHaveLength(0);
  });

  it('revalidates retained input authority at the provider boundary', async () => {
    const assertInputCurrent = vi.fn(() => { throw new Error('binding revoked'); });
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false, assertInputCurrent }));
    expect(assertInputCurrent).toHaveBeenCalled();
    expect(result.status).toBe('error');
    expect(h.headlessAfterAccepted).toHaveLength(0);
  });

  it('releases the send lock before waiting for the model to finish', async () => {
    const release = vi.fn();
    h.acquirePendingAgentSwitch.mockResolvedValueOnce(release);
    const session = makeFakeSession('sess-new');
    session.send.mockResolvedValue({ accepted: true });
    fakeMaker.createSession.mockResolvedValueOnce(session);
    const run = createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false }));
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    expect((await run).status).toBe('ok');
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(['create', 'directory', 'send'] as const)('releases the send lock on %s failure', async (stage) => {
    const release = vi.fn();
    h.acquirePendingAgentSwitch.mockResolvedValueOnce(release);
    const session = makeFakeSession('sess-new');
    if (stage === 'create') fakeMaker.createSession.mockRejectedValueOnce(new Error('create failed'));
    else fakeMaker.createSession.mockResolvedValueOnce(session);
    if (stage === 'send') session.send.mockRejectedValueOnce(new Error('send failed'));
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({
      isNew: false, ...(stage === 'directory' ? { isDirAuthorized: () => false } : {}),
    }));
    expect(result.status).toBe('error');
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(['send', 'prepare'] as const)(
    'reports a %s-stage SESSION_RUNNING rejection as a busy-session outcome without persisting the user turn',
    async (stage) => {
      const busyErr = Object.assign(new Error('SESSION_RUNNING: Session sess-new is already running a turn'), {
        code: 'SESSION_RUNNING',
      });
      if (stage === 'send') {
        const session = makeFakeSession('sess-new');
        session.send.mockRejectedValueOnce(busyErr);
        fakeMaker.createSession.mockResolvedValueOnce(session);
      } else {
        h.prepareBot.mockRejectedValueOnce(busyErr);
      }
      const result = await createMakerHookSessionRunner({ log }).run(baseReq({
        isNew: false,
        source: { im: 'telegram' },
        ...(stage === 'prepare' ? { companionBotId: 'bot-one' } : {}),
      }));
      expect(result).toMatchObject({
        status: 'error',
        errorReason: HOOK_SESSION_BUSY_BEFORE_DISPATCH,
        errorMessage: imText('imBot.text.hook.run.sessionBusyUndelivered'),
      });
      expect(h.createMessage).not.toHaveBeenCalled();
    },
  );

  it('surfaces the real rebuild failure after a drift recycle instead of sending on the closed instance', async () => {
    const oldSession = makeFakeSession('sess-old');
    fakeMaker.recyclePiRuntimeIfResourcesDrifted.mockResolvedValueOnce(true);
    fakeMaker.createSession
      .mockImplementationOnce(async () => oldSession)
      .mockRejectedValueOnce(new Error('pi startup failed: bad extension'));
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false }));
    expect(result.status).toBe('error');
    expect(result.errorMessage).toContain('pi startup failed: bad extension');
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(2);
    expect(oldSession.send).not.toHaveBeenCalled();
  });

  it('keeps delivering on the live instance when the recycle itself fails', async () => {
    const session = makeFakeSession('sess-new');
    session.send.mockResolvedValue({ accepted: true });
    fakeMaker.createSession.mockResolvedValueOnce(session);
    fakeMaker.recyclePiRuntimeIfResourcesDrifted.mockRejectedValueOnce(new Error('recycle boom'));
    const run = createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false }));
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    const result = await run;
    expect(result.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(1);
    expect(session.send).toHaveBeenCalledOnce();
  });

  it('rebuilds when the recycle fails and the session is no longer active', async () => {
    const broken = makeFakeSession('sess-new', 'error');
    const rebuilt = makeFakeSession('sess-new');
    rebuilt.send.mockResolvedValue({ accepted: true });
    fakeMaker.createSession.mockResolvedValueOnce(broken).mockResolvedValueOnce(rebuilt);
    fakeMaker.recyclePiRuntimeIfResourcesDrifted.mockRejectedValueOnce(new Error('close boom'));
    const run = createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false }));
    await vi.waitFor(() => expect(rebuilt.send).toHaveBeenCalledOnce());
    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    const result = await run;
    expect(result.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(2);
    expect(broken.send).not.toHaveBeenCalled();
  });

  it('does not send with the old model when applying the choice fails', async () => {
    h.acquirePendingAgentSwitch.mockRejectedValueOnce(new Error('selection failed'));
    await expect(createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false })))
      .rejects.toThrow('selection failed');
    expect(fakeMaker.createSession).not.toHaveBeenCalled();
  });
});

describe('hook session 精确接管边界', () => {
  it.each([false, true])('keeps post-terminal recovery bound to the exact Pi instance (replaced=%s)', async (replaced) => {
    let terminal!: () => void;
    const ready = new Promise<void>(resolve => { terminal = resolve; });
    let end!: () => void;
    const ended = new Promise<void>(resolve => { end = resolve; });
    let failClose!: () => void;
    const closeReady = new Promise<void>(resolve => { failClose = resolve; });
    let running = false;
    const handle = {
      id: 'pi', agentKind: 'pi', model: 'm',
      send: vi.fn(async () => { running = true; }),
      close: vi.fn(async () => { await closeReady; throw new Error('exit unconfirmed'); }),
      isTurnRunning: () => running, setInteractionResolver() {},
      async *events() {
        await ready;
        yield { type: 'text', source: 'pi', data: { text: 'saved result', isFinal: true } } as AgentEvent;
        running = false;
        yield { type: 'done', source: 'pi', data: { status: 'completed' } } as AgentEvent;
        await ended;
      },
    } as unknown as AgentSessionHandle;
    const logger = { ...log, debug() {}, trace() {}, error() {}, fatal() {}, child() { return this; } };
    const session = new Session({ id: 'sess-new', agentKind: 'pi', workDir: 'D:/repo',
      handle, capabilities: {} as Capabilities, logger, turnStallMs: 0 });
    fakeMaker.createSession.mockResolvedValueOnce(session as never);
    fakeMaker.getSession.mockReturnValue(session);
    const onRuntimeRecovery = vi.fn(async () => true);
    try {
      const result = createMakerHookSessionRunner({ log }).run(baseReq({ onRuntimeRecovery,
        workingDir: 'D:/repo', laneKind: 'group', source: { im: 'telegram' } }));
      await vi.waitFor(() => expect(handle.send).toHaveBeenCalledOnce());
      await session.closeAfterCurrentTurn({ failureEvent: () => ({ type: 'text', data: {
        text: 'restart-cindy-to-refresh-packages', isFinal: true,
      } }) });
      terminal();
      await expect(result).resolves.toMatchObject({ status: 'ok', finalText: 'saved result' });
      if (replaced) fakeMaker.getSession.mockReturnValue(makeFakeSession(session.id));
      failClose();
      await vi.waitFor(() => expect(session.getStatus()).toBe('error'));
      expect(onRuntimeRecovery).toHaveBeenCalledTimes(replaced ? 0 : 1);
      expect(handle.send).toHaveBeenCalledOnce();
    } finally {
      failClose(); terminal();
      vi.mocked(handle.close).mockImplementation(async () => { end(); });
      await session.close().catch(() => session.close());
      fakeMaker.getSession.mockReset();
    }
  });

  it('inspect 的数据库读取失败向上抛出, 不伪装成不存在', async () => {
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshotStrict).mockRejectedValueOnce(new Error('database unavailable'));
    const runner = createMakerHookSessionRunner({ log });

    await expect(runner.inspect('session-under-test')).rejects.toThrow('database unavailable');
  });

  it('inspect 的 maker metadata 读取失败向上抛出, 不伪装成不存在', async () => {
    fakeMaker.getSessionMeta.mockRejectedValueOnce(new Error('metadata unavailable'));
    const runner = createMakerHookSessionRunner({ log });

    await expect(runner.inspect('session-under-test')).rejects.toThrow('metadata unavailable');
  });

  it.each([
    { status: 'archived', workDir: process.cwd() },
    { status: 'archived', workDir: path.join(process.cwd(), 'package.json') },
    { status: 'deleted', workDir: process.cwd() },
  ])('归档和删除的任务在 inspect 时一律不可复用 ($status)', async ({ status, workDir }) => {
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshotStrict).mockResolvedValueOnce({
      status, workingDir: workDir, title: null, userSendAt: null, workspaceKind: 'project', providerId: null,
    });
    fakeMaker.getSessionMeta.mockResolvedValueOnce({ ...await fakeMaker.getSessionMeta(), workDir });
    const info = await createMakerHookSessionRunner({ log }).inspect('previous');
    expect(info?.usable).toBe(false);
  });

  it('identifies teammate-owned tasks during hook target inspection', async () => {
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshotStrict).mockResolvedValueOnce({
      status: 'active', source: 'bot', workingDir: '/repo', title: null, userSendAt: 1,
      workspaceKind: 'project', providerId: null,
    });
    await expect(createMakerHookSessionRunner({ log }).inspect('companion'))
      .resolves.toMatchObject({ companionOwned: true });
  });

  it('拒绝接管 SSH 远程会话和内部 worker 会话', async () => {
    const { getSessionRowSnapshot } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshot)
      .mockResolvedValueOnce({
        status: 'active',
        title: 'Remote',
        userSendAt: 1,
        workingDir: '/repo',
        workspaceKind: 'project',
        providerId: null,
        remoteHostId: 'host-1',
        orcaRole: null,
      })
      .mockResolvedValueOnce({
        status: 'active',
        title: 'Worker',
        userSendAt: 1,
        workingDir: '/repo',
        workspaceKind: 'project',
        providerId: null,
        remoteHostId: null,
        orcaRole: 'worker',
      });
    const runner = createMakerHookSessionRunner({ log });

    await expect(runner.inspect('remote-session')).resolves.toMatchObject({ usable: false });
    await expect(runner.inspect('worker-session')).resolves.toMatchObject({ usable: false });
  });
});

describe('真正要跑的那个 live session 的目录也要过映射', () => {
  it('活实例仍在已撤权的目录 -> 拒绝执行, 消息不进 agent', async () => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) => ({
      ...makeFakeSession(opts.id ?? 'sess-old'),
      workDir: 'D:/unmapped-place',
    }));
    const runner = createMakerHookSessionRunner({ log });

    const outcome = await runner.run(
      baseReq({
        sessionId: 'sess-old',
        isNew: false,
        isDirAuthorized: (dir: string) => dir === 'D:/repo',
      }),
    );

    expect(outcome.status).toBe('error');
    expect(outcome.errorMessage).toContain('已不属于任何项目');
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send).not.toHaveBeenCalled();
  });

  it('新建路径不走这道判定(拦下只会留空会话 + 孤儿 worktree)', async () => {
    const runner = createMakerHookSessionRunner({ log });

    const outcome = await runner.run(baseReq({ isDirAuthorized: () => false }));

    expect(outcome.status).toBe('ok');
  });

  it('活实例的目录仍在映射内 -> 照常执行(映射内的移动不受影响)', async () => {
    const runner = createMakerHookSessionRunner({ log });

    const outcome = await runner.run(
      baseReq({
        sessionId: 'sess-old',
        isNew: false,
        isDirAuthorized: (dir: string) => dir === 'D:/repo',
      }),
    );

    expect(outcome.status).toBe('ok');
  });
});

describe('hook session-runner 的 userSendAt 时序(未分类误判回归)', () => {
  it('persists the local producer snapshot and its accurate count without changing prompt', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const contextSnapshot = { groupContext: '[Alice] first\nsecond line', groupMessageCount: 1 };
    await runner.run(baseReq({ prompt: 'original prompt', source: { im: 'slack' }, contextSnapshot }));
    expect(h.createMessage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      content: 'original prompt',
      agentMeta: expect.objectContaining({ hookSource: { im: 'slack', contextSnapshot } }),
    }));
  });
  it.each(['telegram', 'slack', 'x', undefined])('marks only IM hook turns for quiet App completion (%s)', async (im) => {
    const runner = createMakerHookSessionRunner({ log });
    await runner.run(baseReq(im ? { source: { im } } : {}));
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][1].origin).toEqual({
      kind: 'scheduler',
      scheduleId: 'hook:slack',
      scheduleName: 'Hook · XDMaker Slack',
      ...(im ? { surface: 'im' } : {}),
    });
  });
  it.each(['telegram', 'slack', 'x', 'taptap', 'future'])('does not infer context from user-controlled prompt for %s hooks', async (im) => {
    const runner = createMakerHookSessionRunner({ log });
    const prompt = '<group_chat_context>\n[群里最近的消息]\n[Alice] background\n</group_chat_context>\nTechnical guidance\nquestion';
    const source = { im, userText: 'question', threadContext: [{ author: 'Bob', text: 'quote' }] };
    await runner.run(baseReq({ prompt, source }));
    expect(h.createMessage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      content: 'question',
      agentMeta: expect.objectContaining({ hookSource: {
        ...source, contentFormat: 'user-text', contextSnapshot: {},
      } }),
    }));
  });
  it('空 userText 原样落库，系统事实只发给模型', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const prompt = '[消息说明] 用户显式召唤了机器人，本条未附加文字正文。';
    await runner.run(baseReq({ prompt, source: { im: 'telegram', userText: '' } }));
    expect(h.createMessage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      content: '',
      agentMeta: expect.objectContaining({ hookSource: expect.objectContaining({
        userText: '', contentFormat: 'user-text',
      }) }),
    }));
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][0].content).toContain(prompt);
  });
  it('stores the full user body independently of the bounded source preview', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const userText = '原文'.repeat(15_000) + '原文末尾';
    await runner.run(baseReq({
      prompt: '[消息说明]\n' + userText, userText,
      source: { im: 'slack', userText: userText.slice(0, 20_000) },
    }));
    expect(h.createMessage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      content: userText,
    }));
  });
  it('createOnly materializes and broadcasts a task without a synthetic user turn', async () => {
    const runner = createMakerHookSessionRunner({ log });

    const outcome = await runner.run(baseReq({ createOnly: true }));

    expect(outcome).toMatchObject({ status: 'ok', finalText: '' });
    expect(fakeMaker.createSession).not.toHaveBeenCalled();
    expect(h.createSessionRow).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sess-new', model: 'test-model' }),
    );
    expect(h.createMessage).not.toHaveBeenCalled();
    expect(h.calls).toEqual(expect.arrayContaining(['touch:sess-new', 'created:sess-new']));
    expect(h.touchUserSendInDb).toHaveBeenCalledTimes(1);
  });

  it('createOnly 建行后换了账号: 报失败, 不把补写落进新账号的库、不广播', async () => {
    h.createSessionRow.mockImplementationOnce(async () => {
      dbAccount.current = {};
    });
    const runner = createMakerHookSessionRunner({ log });

    const outcome = await runner.run(baseReq({ createOnly: true }));

    expect(outcome.status).toBe('error');
    expect(h.touchUserSendInDb).not.toHaveBeenCalled();
    expect(h.calls).not.toContain('created:sess-new');
  });

  it('新任务经 openSession 准入: 首条消息与 /new 都用准入后的路由建任务', async () => {
    const { openSession } = await import('../../localDb/sessionOpening.js');
    const admit = async (input: { body: Record<string, unknown> }, commit?: (row: Record<string, unknown>, assertCurrent: () => void) => Promise<unknown>) => {
      const row = { ...input.body, model: 'admitted-model', providerId: 'admitted-provider', fastMode: false };
      return { row, value: commit ? await commit(row, () => undefined) : undefined };
    };
    vi.mocked(openSession).mockImplementationOnce(admit as never).mockImplementationOnce(admit as never);
    const runner = createMakerHookSessionRunner({ log });

    await runner.run(baseReq({}));
    expect(vi.mocked(openSession).mock.calls.at(-1)?.[0]).toMatchObject({ id: 'sess-new', body: { model: 'test-model' } });
    expect(vi.mocked(openSession).mock.calls.at(-1)?.[0]).toMatchObject({ assertCurrent: expect.any(Function) });
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sess-new', model: 'admitted-model', providerId: 'admitted-provider' }),
    );

    await runner.run(baseReq({ createOnly: true }));
    expect(h.createSessionRow).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sess-new', model: 'admitted-model' }),
    );
  });

  it('复用既有任务不经过准入(冷 resume 按库里的路由)', async () => {
    const { openSession } = await import('../../localDb/sessionOpening.js');
    vi.mocked(openSession).mockClear();
    const runner = createMakerHookSessionRunner({ log });
    await runner.run(baseReq({ isNew: false }));
    expect(openSession).not.toHaveBeenCalled();
  });

  it('createOnly keeps the durable task when userSendAt enrichment fails', async () => {
    h.touchUserSendInDb.mockRejectedValueOnce(new Error('db busy'));
    const runner = createMakerHookSessionRunner({ log });

    const outcome = await runner.run(baseReq({ createOnly: true }));

    expect(outcome.status).toBe('ok');
    expect(h.createSessionRow).toHaveBeenCalledTimes(1);
    expect(h.calls).toContain('created:sess-new');
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('create-only touchUserSend failed'),
    );
  });

  it('isNew: touchUserSendInDb 在 sessions:created 广播之前落库, onAccepted 再 bump 一次', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));

    expect(outcome.status).toBe('ok');
    const touchIdx = h.calls.indexOf('touch:sess-new');
    const createdIdx = h.calls.indexOf('created:sess-new');
    expect(touchIdx).toBeGreaterThanOrEqual(0);
    expect(createdIdx).toBeGreaterThanOrEqual(0);
    expect(touchIdx).toBeLessThan(createdIdx);
    expect(h.touchUserSendInDb).toHaveBeenCalledTimes(2);
    expect(h.calls.indexOf('createMessage')).toBeLessThan(h.calls.lastIndexOf('touch:sess-new'));
  });

  it('复用/接管(isNew=false): 不广播 created, 但 onAccepted 仍 bump userSendAt', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({ sessionId: 'sess-old', isNew: false }));

    expect(outcome.status).toBe('ok');
    expect(h.calls).not.toContain('created:sess-old');
    expect(h.touchUserSendInDb).toHaveBeenCalledTimes(1);
    expect(h.touchUserSendInDb).toHaveBeenCalledWith('sess-old');
  });

  it('provider 接受后才执行回调，回调失败不反转已受理 turn', async () => {
    const onProviderAccepted = vi.fn(async () => {
      h.calls.push('providerAccepted');
      throw new Error('cursor db unavailable');
    });
    const runner = createMakerHookSessionRunner({ log });

    const outcome = await runner.run(baseReq({ onProviderAccepted }));

    expect(outcome.status).toBe('ok');
    expect(onProviderAccepted).toHaveBeenCalledTimes(1);
    expect(h.calls.indexOf('createMessage')).toBeLessThan(h.calls.indexOf('providerAccepted'));
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('provider-accepted callback failed for session=sess-new'),
    );
  });

  it('provider 终态立即释放观察归属，不等待受理回调或结果收集', async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const onTurnTerminal = vi.fn();
    const runner = createMakerHookSessionRunner({ log });
    let returned = false;
    const result = runner.run(baseReq({ onTurnTerminal, onProviderAccepted: () => waiting }))
      .then((outcome) => { returned = true; return outcome; });
    await vi.waitFor(() => expect(onTurnTerminal).toHaveBeenCalledTimes(1));
    expect(returned).toBe(false);
    release();
    expect((await result).status).toBe('ok');
    expect(onTurnTerminal).toHaveBeenCalledTimes(1);
  });

  it('入站图片附件:ingest 进媒体总仓挂 session-attachment 引用,喂 agent 用 blob 绝对路径,落库用 cindy-media url', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        attachments: [
          {
            name: '../shot\u0000.png',
            mimeType: 'image/png',
            dataBase64: Buffer.from('png-bytes').toString('base64'),
          },
        ],
      } as Partial<Parameters<ReturnType<typeof createMakerHookSessionRunner>['run']>[0]>),
    );
    expect(outcome.status).toBe('ok');

    expect(cindyMock.ingestMedia).toHaveBeenCalledTimes(1);
    const ingestCalls = cindyMock.ingestMedia.mock.calls as unknown as Array<
      [Record<string, unknown>]
    >;
    expect(ingestCalls[0][0]).toMatchObject({
      mimeType: 'image/png',
      refs: [
        {
          refKind: 'session-attachment',
          refId: 'sess-new',
          originSessionId: 'sess-new',
          originKind: 'user',
        },
      ],
    });

    const session = await fakeMaker.createSession.mock.results[0].value;
    const sendCalls = session.send.mock.calls as unknown as Array<
      [{ content: Array<{ type: string; path?: string }> }]
    >;
    const imgBlock = sendCalls[0][0].content.find((b) => b.type === 'image');
    expect(imgBlock?.path).toBe(`/blobs/${'a'.repeat(64)}.png`);

    const createCalls = h.createMessage.mock.calls as unknown as Array<
      [string, { content: { images: Array<{ url: string; originalName: string }> } }]
    >;
    expect(createCalls[0][1].content.images[0].url).toBe(
      `cindy-media://blobs/${'a'.repeat(64)}.png`,
    );
    expect(createCalls[0][1].content.images[0].originalName).toBe('shot_.png');
  });

  it('入站图片 ingest 失败:文本照发并明确告知用户附件未完整处理', async () => {
    cindyMock.ingestMedia.mockRejectedValueOnce(new Error('db not ready'));
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        attachments: [
          {
            name: 'shot.png',
            mimeType: 'image/png',
            dataBase64: Buffer.from('png-bytes').toString('base64'),
          },
        ],
      } as Partial<Parameters<ReturnType<typeof createMakerHookSessionRunner>['run']>[0]>),
    );
    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][0]).toMatchObject({ content: HELLO_WITH_NOTE });
    expect(outcome.finalText).toContain(
      'Incoming attachment processing incomplete: 1 item could not be prepared',
    );
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('hook image ingest failed'));
  });

  it('入站音视频经媒体总仓落盘，不写 feature-specific 附件缓存', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        attachments: [
          {
            name: '../clip?.mp4',
            mimeType: 'video/mp4',
            dataBase64: Buffer.from('video').toString('base64'),
          },
          {
            name: 'voice.ogg',
            mimeType: 'audio/ogg',
            dataBase64: Buffer.from('voice').toString('base64'),
          },
        ],
      } as Partial<Parameters<ReturnType<typeof createMakerHookSessionRunner>['run']>[0]>),
    );
    expect(outcome.status).toBe('ok');
    expect(cindyMock.ingestMedia).toHaveBeenCalledTimes(2);

    const session = await fakeMaker.createSession.mock.results[0].value;
    const content = session.send.mock.calls[0][0].content as Array<{
      type: string;
      path?: string;
      mimeType?: string;
    }>;
    expect(content.filter((block) => block.type === 'file')).toEqual([
      expect.objectContaining({ path: `/blobs/${'a'.repeat(64)}.mp4`, mimeType: 'video/mp4' }),
      expect.objectContaining({ path: `/blobs/${'a'.repeat(64)}.ogg`, mimeType: 'audio/ogg' }),
    ]);
    const createCalls = h.createMessage.mock.calls as unknown as Array<
      [string, { content: { files: Array<{ path: string; mimeType: string }> } }]
    >;
    expect(createCalls[0][1].content.files).toEqual([
      expect.objectContaining({
        name: 'clip_.mp4',
        path: `cindy-media://blobs/${'a'.repeat(64)}.mp4`,
        mimeType: 'video/mp4',
      }),
      expect.objectContaining({
        path: `cindy-media://blobs/${'a'.repeat(64)}.ogg`,
        mimeType: 'audio/ogg',
      }),
    ]);
  });

  it('不受支持的媒体格式明确失败，不降级写入 feature-specific 附件缓存', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        attachments: [
          {
            name: 'diagram.svg',
            mimeType: 'image/svg+xml',
            dataBase64: Buffer.from('<svg />').toString('base64'),
          },
        ],
      } as Partial<Parameters<ReturnType<typeof createMakerHookSessionRunner>['run']>[0]>),
    );

    expect(outcome.status).toBe('ok');
    expect(cindyMock.ingestMedia).not.toHaveBeenCalled();
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][0]).toMatchObject({ content: HELLO_WITH_NOTE });
    expect(outcome.finalText).toContain(
      'Incoming attachment processing incomplete: 1 item could not be prepared',
    );
    expect(log.warn).toHaveBeenCalledWith(
      'hook media attachment skipped (unsupported cindy-media MIME image/svg+xml)',
    );
  });

  it('渠道说明与渠道标记:喂 agent 带 xdt-file 说明,落库保持原话,createSession 带 slack-hook 标', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));
    expect(outcome.status).toBe('ok');

    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ vendorOptions: { source: 'slack-hook' } }),
    );

    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][0]).toMatchObject({ content: HELLO_WITH_NOTE });

    const createCalls = h.createMessage.mock.calls as unknown as Array<
      [string, { content: unknown }]
    >;
    expect(createCalls[0][1].content).toBe('hello');
  });

  it('普通新任务补写期间换了账号: 不再补写、不广播, 并在发送前终止这次派发', async () => {
    h.touchUserSendInDb.mockImplementationOnce(async () => {
      dbAccount.current = {};
    });
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({ source: { im: 'telegram', channelName: 'Release topic', userText: 'hello' } }),
    );
    expect(outcome.status).toBe('error');
    expect(h.setSessionSourceInDb).not.toHaveBeenCalled();
    expect(h.calls).not.toContain('created:sess-new');
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send).not.toHaveBeenCalled();
  });

  it.each([
    ['telegram', 'telegram:dm:bot:user:g0', 'telegram', 'telegram'],
    ['feishu', 'feishu:dm:cli_app:ou_user:g0', 'feishu-hook', 'feishu'],
    ['discord', 'discord:dm:100000000000000001:200000000000000002:g0', 'discord-hook', 'discord-hook'],
    ['wecom', 'wecom:dm:aib-bot-1:member-1:g0', 'wecom-hook', 'wecom-hook'],
    ['dingtalk', 'dingtalk:dm:dingrobot1:staff-1:g0', 'dingtalk-hook', 'dingtalk-hook'],
    ['taptap', 'taptap:thr:9001:10001:0123456789abcdef0123456789abcdef:g0', 'taptap-hook', 'taptap-hook'],
  ] as const)('官方 %s 新会话保留 provider 标记并把包命令留给 Desktop 确认', async (im, externalKey, vendorSource, dbSource) => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        source: { im, channelName: 'Release topic', userText: 'hello' },
        origin: {
          connectionId: `slack:account:${im}`,
          connectionName: `Cindy ${im}`,
          externalKey,
        },
      }),
    );
    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ vendorOptions: { source: vendorSource } }),
    );
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][0]).toMatchObject({
      content: `hello\n\n${buildHookPromptNote(im)}`,
    });
    expect(session.send.mock.calls[0][1]?.[MAIN_OWNED_SEND_CONTEXT]).toEqual({
      origin: { kind: 'hook', source: im },
      rawChannelText: 'hello',
    });
    expect(h.setSessionSourceInDb).toHaveBeenCalledWith('sess-new', dbSource);
    expect(h.setSessionImChannelInDb).not.toHaveBeenCalled();
  });

  it('官方 Slack 新会话落库 im_channel，但不覆盖已有桌面任务的接管会话', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const created = await runner.run(
      baseReq({
        source: { im: 'slack', channelName: 'Eng', userText: 'hello' },
        origin: {
          connectionId: 'slack:account:slack',
          connectionName: 'Cindy Slack',
          externalKey: 'slack:T1:C1:1700000000.000100',
        },
      }),
    );
    expect(created.status).toBe('ok');
    expect(h.setSessionSourceInDb).not.toHaveBeenCalled();
    expect(h.setSessionImChannelInDb).toHaveBeenCalledWith('sess-new', 'slack');

    h.setSessionImChannelInDb.mockClear();
    const createOnly = await runner.run(
      baseReq({
        createOnly: true,
        source: { im: 'slack', channelName: 'Eng', userText: '' },
        origin: {
          connectionId: 'slack:account:slack',
          connectionName: 'Cindy Slack',
          externalKey: 'slack:T1:C1:1700000000.000200',
        },
      }),
    );
    expect(createOnly.status).toBe('ok');
    expect(h.setSessionImChannelInDb).toHaveBeenCalledWith('sess-new', 'slack');

    h.setSessionImChannelInDb.mockClear();
    const takeover = await runner.run(
      baseReq({
        isNew: false,
        source: { im: 'slack', channelName: 'Eng', userText: 'continue' },
        origin: {
          connectionId: 'slack:account:slack',
          connectionName: 'Cindy Slack',
          externalKey: 'slack:T1:C1:1700000000.000300',
        },
      }),
    );
    expect(takeover.status).toBe('ok');
    expect(h.setSessionImChannelInDb).not.toHaveBeenCalled();
  });

  it.each([
    ['slack', { kind: 'im', channel: 'slack' }],
    ['telegram', { kind: 'hook', source: 'telegram' }],
    ['x', { kind: 'hook', source: 'x' }],
    ['feishu', { kind: 'hook', source: 'feishu' }],
    ['discord', { kind: 'hook', source: 'discord' }],
    ['wecom', { kind: 'hook', source: 'wecom' }],
    ['dingtalk', { kind: 'hook', source: 'dingtalk' }],
    ['taptap', { kind: 'hook', source: 'taptap' }],
  ] as const)('线程来源 %s 使用 source.userText 作为确定性命令原文', async (im, expectedOrigin) => {
    const runner = createMakerHookSessionRunner({ log });
    const rawCommand = 'pi install npm:context-mode';
    const decoratedPrompt = [
      '<thread_context>',
      '[@alice] previous discussion',
      '</thread_context>',
      '',
      rawCommand,
    ].join('\n');
    const outcome = await runner.run(baseReq({
      prompt: decoratedPrompt,
      source: { im, userText: rawCommand },
    }));
    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][1]?.[MAIN_OWNED_SEND_CONTEXT]).toEqual({
      origin: expectedOrigin,
      rawChannelText: rawCommand,
    });
    expect(session.send.mock.calls[0][0]).toMatchObject({
      content: `${decoratedPrompt}\n\n${buildHookPromptNote(im)}`,
    });
  });

  it('官方 Telegram 回复带图消息时把被引消息与实际送达附件作为审阅引用证据', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({
      prompt: '(本条消息回复的是 群友 的消息 #9: "看这个新闻") (被引消息的 1 个附件已随任务一并提供)\n\n这啥情况',
      source: {
        im: 'telegram',
        userText: '这啥情况',
        threadContext: [{ author: '群友', text: '看这个新闻' }],
      },
      autoReviewReplyTarget: { author: '群友', text: '看这个新闻' },
      attachments: [{ name: 'news.png', mimeType: 'image/png', dataBase64: Buffer.from('png').toString('base64') }],
    } as Partial<Parameters<ReturnType<typeof createMakerHookSessionRunner>['run']>[0]>));
    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][1]?.[MAIN_OWNED_SEND_CONTEXT]).toEqual({
      origin: { kind: 'hook', source: 'telegram' },
      rawChannelText: '这啥情况',
      autoReviewReferences: {
        attachments: { images: 1, files: 0 },
        quotedMessages: [{ author: '群友', text: '看这个新闻' }],
      },
    });
  });

  it('reuses staged files and ingested media after busy rejection, but not across requests', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hook-busy-attachment-'));
    try {
      const session = makeFakeSession('sess-new');
      session.send.mockRejectedValueOnce(Object.assign(new Error('Session is already running a turn'), {
        code: 'SESSION_RUNNING',
      }));
      fakeMaker.createSession.mockResolvedValueOnce(session).mockResolvedValueOnce(session).mockResolvedValueOnce(session);
      const runner = createSessionRunner({ log, attachmentRoot: () => root });
      const req = baseReq({
        isNew: false,
        attachmentPreparationKey: {},
        attachments: [
          { name: 'example.txt', mimeType: 'text/plain', dataBase64: Buffer.from('example').toString('base64') },
          { name: 'shot.png', mimeType: 'image/png', dataBase64: Buffer.from('image').toString('base64') },
        ],
      });

      expect(await runner.run({ ...req })).toMatchObject({ errorReason: HOOK_SESSION_BUSY_BEFORE_DISPATCH });
      expect(h.createMessage).not.toHaveBeenCalled();
      expect((await runner.run({ ...req })).status).toBe('ok');
      expect(h.createMessage).toHaveBeenCalledOnce();
      expect(cindyMock.ingestMedia).toHaveBeenCalledOnce();
      const attachmentDir = path.join(root, 'sess-new');
      expect(await fs.readdir(attachmentDir)).toHaveLength(1);
      expect(session.send.mock.calls[1][0]).toEqual(session.send.mock.calls[0][0]);

      expect((await runner.run({ ...req, attachmentPreparationKey: {} })).status).toBe('ok');
      expect(cindyMock.ingestMedia).toHaveBeenCalledTimes(2);
      expect(await fs.readdir(attachmentDir)).toHaveLength(2);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('retries only failed attachment steps after busy rejection', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hook-busy-attachment-retry-'));
    const writeFile = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('disk not ready'));
    try {
      const session = makeFakeSession('sess-new');
      session.send.mockRejectedValueOnce(Object.assign(new Error('Session is already running a turn'), {
        code: 'SESSION_RUNNING',
      }));
      fakeMaker.createSession.mockResolvedValueOnce(session).mockResolvedValueOnce(session);
      cindyMock.ingestMedia.mockRejectedValueOnce(new Error('media ledger not ready'));
      cindyMock.resolveSafe.mockImplementationOnce(() => { throw new Error('blob path not ready'); });
      const runner = createSessionRunner({ log, attachmentRoot: () => root });
      const dataBase64 = Buffer.from('attachment').toString('base64');
      const req = baseReq({
        isNew: false,
        attachmentPreparationKey: {},
        attachments: [
          { name: 'retry.jpg', mimeType: 'image/jpeg', dataBase64 },
          { name: 'resolve.png', mimeType: 'image/png', dataBase64 },
          { name: 'keep.mp4', mimeType: 'video/mp4', dataBase64 },
          { name: 'retry.txt', mimeType: 'text/plain', dataBase64 },
          { name: 'keep.txt', mimeType: 'text/plain', dataBase64 },
        ],
      });

      expect(await runner.run({ ...req })).toMatchObject({ errorReason: HOOK_SESSION_BUSY_BEFORE_DISPATCH });
      expect(h.createMessage).not.toHaveBeenCalled();
      const outcome = await runner.run({ ...req });
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).not.toContain('Incoming attachment processing incomplete');
      expect(cindyMock.ingestMedia.mock.calls.map(([{ mimeType }]) => mimeType))
        .toEqual(['image/jpeg', 'image/png', 'video/mp4', 'image/jpeg']);
      expect(writeFile).toHaveBeenCalledTimes(3);
      const stagedFiles = await fs.readdir(path.join(root, 'sess-new'));
      expect(stagedFiles.map(name => name.slice(9)).sort()).toEqual(['keep.txt', 'retry.txt']);
      expect(session.send.mock.calls[1][0]).toMatchObject({
        content: [
          expect.objectContaining({ type: 'text' }),
          expect.objectContaining({ type: 'image', mimeType: 'image/jpeg' }),
          expect.objectContaining({ type: 'image', mimeType: 'image/png' }),
          expect.objectContaining({ type: 'file', mimeType: 'video/mp4' }),
          expect.objectContaining({ type: 'file', mimeType: 'text/plain', path: expect.stringMatching(/-retry[.]txt$/) }),
          expect.objectContaining({ type: 'file', mimeType: 'text/plain', path: expect.stringMatching(/-keep[.]txt$/) }),
        ],
      });
      expect(h.createMessage).toHaveBeenCalledOnce();
    } finally {
      writeFile.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('passes a Telegram download to the session as a file under the host attachment root', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hook-download-'));
    try {
      const runner = createSessionRunner({ log, attachmentRoot: () => root });
      const ref = { size: 2_000_000_000, id: 'example' };
      const read = vi.fn(async (requestId: string, item: typeof ref, target: string) => {
        expect(requestId).toBe('dispatch');
        expect(item).toEqual(ref);
        await fs.writeFile(target, 'sample');
      });
      const outcome = await runner.run(baseReq({
        source: { im: 'telegram', userText: 'review' },
        telegramDownload: { requestId: 'dispatch', read },
        attachments: [{ name: '../../clip.mp4', mimeType: 'video/mp4', dataBase64: '', telegramDownload: ref }],
      }));
      expect(outcome.status).toBe('ok');
      expect(read).toHaveBeenCalledOnce();
      const session = await fakeMaker.createSession.mock.results[0].value;
      const { content } = session.send.mock.calls[0][0] as { content: Array<{ type: string; path?: string }> };
      const target = content.find(block => block.type === 'file')?.path;
      expect(path.dirname(target!)).toBe(path.join(root, 'sess-new'));
      expect(path.basename(target!)).toMatch(/-clip\.mp4$/);
      expect(await fs.readFile(target!, 'utf8')).toBe('sample');
      expect(cindyMock.ingestMedia).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('stages a plain file under the injected host attachment root', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hook-attachment-'));
    try {
      const runner = createSessionRunner({ log, attachmentRoot: () => root });
      const outcome = await runner.run(baseReq({
        source: { im: 'telegram', userText: 'read the file' },
        attachments: [{ name: 'example.txt', mimeType: 'text/plain', dataBase64: Buffer.from('example').toString('base64') }],
      }));
      expect(outcome.status).toBe('ok');
      const session = await fakeMaker.createSession.mock.results[0].value;
      const { content } = session.send.mock.calls[0][0] as { content: Array<{ type: string; path?: string }> };
      const file = content.find(block => block.type === 'file');
      if (!file?.path) throw new Error('The runner did not attach the file');
      expect(path.dirname(file.path)).toBe(path.join(root, 'sess-new'));
      expect(await fs.readFile(file.path, 'utf8')).toBe('example');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('官方 Telegram 传递托管视频路径给 Auto 审阅，并把近期群图仅送模型不落持久化用户消息', async () => {
    const videoPath = `/Users/alice/Library/Application Support/Cindy/cindy-media/blobs/${'a'.repeat(64)}.mp4`;
    const contextImgPath = `/Users/alice/Library/Application Support/Cindy/cindy-media/blobs/${'b'.repeat(64)}.jpg`;
    cindyMock.resolveSafe.mockReturnValueOnce({
      absPath: videoPath,
      mimeType: 'video/mp4',
      hash: 'a'.repeat(64),
    });
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({
      prompt: '帮我分析这个视频和刚才的图',
      source: { im: 'telegram', userText: '帮我分析这个视频和刚才的图' },
      attachments: [
        { name: 'clip.mp4', mimeType: 'video/mp4', dataBase64: Buffer.from('mp4').toString('base64') },
      ],
      contextImages: [
        { absPath: contextImgPath, originalName: 'forwarded.jpg', mimeType: 'image/jpeg', author: 'Tom' },
      ],
    }));
    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    const sendArg = session.send.mock.calls[0][0] as { content: Array<{ type: string; path?: string }> };
    expect(sendArg.content.filter((b) => b.type === 'file').map((b) => b.path)).toEqual([videoPath]);
    expect(sendArg.content.filter((b) => b.type === 'image').map((b) => b.path)).toEqual([contextImgPath]);
    expect(session.send.mock.calls[0][1]?.[MAIN_OWNED_SEND_CONTEXT]).toEqual({
      origin: { kind: 'hook', source: 'telegram' },
      rawChannelText: '帮我分析这个视频和刚才的图',
      autoReviewReferences: {
        attachments: { images: 0, files: 1 },
        readOnlyAttachmentPaths: [videoPath, contextImgPath],
      },
    });
  });

  it('审阅引用只用 dispatcher 给的回复目标，不从展示用的话题历史推断', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({
      source: {
        im: 'slack',
        userText: 'hello',
        threadContext: [
          { author: 'bob', text: 'unrelated background' },
          { author: 'alice', text: 'please check this link' },
        ],
      },
    }));
    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][1]?.[MAIN_OWNED_SEND_CONTEXT]).not.toHaveProperty('autoReviewReferences');
  });

  it('旧服务端缺少 source.userText 时才回退 prompt', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({ source: { im: 'x' } }));
    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][1]?.[MAIN_OWNED_SEND_CONTEXT]).toEqual({
      origin: { kind: 'hook', source: 'x' },
      rawChannelText: 'hello',
    });
  });

  it.each(['检查支付回调失败的问题并修复', ''])('replacement 读取旧任务原话及分离引用（%s），落库仍只保存当前 Slack 原话', async (body) => {
    h.listMessagesForAgentHandoff.mockResolvedValueOnce([
      {
        clientId: 'old-user',
        role: 'user',
        content: body,
        createdAt: 1,
        agentMeta: {
          hookSource: {
            im: 'slack', contentFormat: 'user-text',
            threadContext: [{ author: 'Alice', text: '被引用的支付错误日志' }],
          },
        },
      },
      {
        clientId: 'old-error',
        role: 'error',
        content: 'Provided authentication token is expired',
        createdAt: 2,
        agentMeta: null,
      },
    ]);
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        replacementOfSessionId: 'sess-old',
        prompt: '再试试',
        source: { im: 'slack', channelName: '#general' },
      }),
    );

    expect(outcome.status).toBe('ok');
    expect(h.listMessagesForAgentHandoff).toHaveBeenCalledWith('sess-old', 400);
    const session = await fakeMaker.createSession.mock.results[0].value;
    const sent = session.send.mock.calls[0][0].content as string;
    if (body) expect(sent).toContain(body);
    expect(sent).toContain('被引用的支付错误日志');
    expect(sent).toContain('Provided authentication token is expired');
    expect(sent).toContain('再试试');
    expect(sent.indexOf('被引用的支付错误日志')).toBeLessThan(sent.indexOf('再试试'));
    const createCalls = h.createMessage.mock.calls as unknown as Array<
      [string, { content: unknown }]
    >;
    expect(createCalls[0][1].content).toBe('再试试');
  });

  it('旧任务未落库时用进程内原始 prompt 交接；读库报错也不阻断重试', async () => {
    h.listMessagesForAgentHandoff.mockRejectedValueOnce(new Error('database unavailable'));
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        replacementOfSessionId: 'sess-old',
        replacementPrompt: '生成发布说明并提交 PR',
        prompt: '再试试',
        source: { im: 'slack', channelName: '#general' },
      }),
    );

    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    const sent = session.send.mock.calls[0][0].content as string;
    expect(sent).toContain('生成发布说明并提交 PR');
    expect(sent).toContain('再试试');
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('hook replacement history unavailable; using in-memory dispatch context'),
    );
  });

  it('旧任务没有可读历史或进程内 prompt 时仍按当前 dispatch 正常执行', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        replacementOfSessionId: 'sess-old',
        prompt: '再试试',
        source: { im: 'slack', channelName: '#general' },
      }),
    );

    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][0]).toMatchObject({
      content: `再试试\n\n${SLACK_HOOK_PROMPT_NOTE}`,
    });
  });

  it('被 /clear 清除过的旧任务不恢复已丢弃的上下文', async () => {
    h.listMessagesForAgentHandoff.mockResolvedValueOnce([]);
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshotStrict).mockResolvedValueOnce({
      status: 'active',
    } as never);
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        replacementOfSessionId: 'sess-old',
        replacementPrompt: '原始需求',
        prompt: '再试试',
        source: { im: 'slack', channelName: '#general' },
      }),
    );

    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    const sent = session.send.mock.calls[0][0].content as string;
    expect(sent).not.toContain('原始需求');
    expect(sent).toContain('再试试');
  });

  it('截断历史缺少首条用户消息时补入缓存的 replacementPrompt', async () => {
    h.listMessagesForAgentHandoff.mockResolvedValueOnce([
      {
        clientId: 'mid-assistant',
        role: 'assistant',
        content: '正在处理...',
        createdAt: 100,
        agentMeta: null,
      },
      {
        clientId: 'mid-user',
        role: 'user',
        content: '继续',
        createdAt: 200,
        agentMeta: null,
      },
    ]);
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        replacementOfSessionId: 'sess-old',
        replacementPrompt: '检查支付回调失败的问题并修复',
        prompt: '再试试',
        source: { im: 'slack', channelName: '#general' },
      }),
    );

    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    const sent = session.send.mock.calls[0][0].content as string;
    expect(sent).toContain('检查支付回调失败的问题并修复');
    expect(sent).toContain('继续');
    expect(sent.indexOf('检查支付回调失败的问题并修复')).toBeLessThan(sent.indexOf('继续'));
  });

  it('非 Slack 渠道的 replacement 不注入旧任务历史', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        replacementOfSessionId: 'sess-old',
        replacementPrompt: '原始需求',
        prompt: '再试试',
        source: { im: 'telegram', channelName: 'Release topic', userText: '再试试' },
      }),
    );

    expect(outcome.status).toBe('ok');
    expect(h.listMessagesForAgentHandoff).not.toHaveBeenCalledWith('sess-old', 400);
    const session = await fakeMaker.createSession.mock.results[0].value;
    const sent = session.send.mock.calls[0][0].content as string;
    expect(sent).not.toContain('原始需求');
  });

  it('pending handoff 只注入 agent wire 内容, accepted 后消费', async () => {
    h.peekPendingHandoff.mockResolvedValueOnce('HANDOFF');
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));

    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][0]).toMatchObject({
      content: `HANDOFF\n\n${HELLO_WITH_NOTE}`,
    });
    const createCalls = h.createMessage.mock.calls as unknown as Array<
      [string, { content: unknown }]
    >;
    expect(createCalls[0][1].content).toBe('hello');
    expect(h.consumePendingHandoff).toHaveBeenCalledWith('sess-new');
  });

  it('目标状态说明只注入 agent wire 内容,排在交接段外层', async () => {
    h.peekPendingHandoff.mockResolvedValueOnce('HANDOFF');
    h.peekGoalInactiveNote.mockResolvedValueOnce('GOAL-NOTE');
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));

    expect(outcome.status).toBe('ok');
    expect(h.peekGoalInactiveNote).toHaveBeenCalledWith('sess-new');
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][0]).toMatchObject({
      content: `GOAL-NOTE\n\nHANDOFF\n\n${HELLO_WITH_NOTE}`,
    });
    const createCalls = h.createMessage.mock.calls as unknown as Array<
      [string, { content: unknown }]
    >;
    expect(createCalls[0][1].content).toBe('hello');
  });

  it('目标状态说明读取抛错时静默跳过,不挡发送', async () => {
    h.peekGoalInactiveNote.mockRejectedValueOnce(new Error('db unavailable'));
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));

    expect(outcome.status).toBe('ok');
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][0]).toMatchObject({ content: HELLO_WITH_NOTE });
  });

  it('复用/接管(isNew=false):createSession 不带 vendorOptions,不给可能的桌面会话打 Slack 标', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({ sessionId: 'sess-old', isNew: false }));
    expect(outcome.status).toBe('ok');

    const createArgs = fakeMaker.createSession.mock.calls[0][0] as Record<string, unknown>;
    expect('vendorOptions' in createArgs).toBe(false);
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.send.mock.calls[0][0]).toMatchObject({ content: HELLO_WITH_NOTE });
    expect(h.headlessDuringSend).toEqual([false]);
    expect(h.headlessAfterAccepted).toEqual([true]);
    expect(isHeadlessGhostSetupTurn('sess-old')).toBe(false);
  });

  it('does not leak a headless marker when an accept arrives after send failure cleanup', async () => {
    const session = makeFakeSession('sess-old');
    let lateAccepted: (() => Promise<void>) | undefined;
    session.send.mockImplementationOnce(
      async (_msg: unknown, opts: { onAccepted?: () => Promise<void> }) => {
        lateAccepted = opts.onAccepted;
        throw new Error('send failed before admission');
      },
    );
    fakeMaker.createSession.mockResolvedValueOnce(session);
    const runner = createMakerHookSessionRunner({ log });

    await expect(
      runner.run(baseReq({ sessionId: 'sess-old', isNew: false })),
    ).resolves.toMatchObject({ status: 'error' });
    expect(isHeadlessGhostSetupTurn('sess-old')).toBe(false);

    await lateAccepted?.();
    expect(isHeadlessGhostSetupTurn('sess-old')).toBe(false);
  });

  it('isNew: touchUserSendInDb 失败不阻断建会话与广播(onAccepted 兜底)', async () => {
    h.touchUserSendInDb.mockImplementationOnce(async () => {
      throw new Error('db busy');
    });
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));

    expect(outcome.status).toBe('ok');
    expect(h.calls).toContain('created:sess-new');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('touchUserSend failed'));
  });
});

describe('进度快照(turn.progress 链路)', () => {
  type ManualContinuation = {
    id: number;
    state: 'awaiting' | 'active' | 'cancelled';
    cancel?: () => void;
  };

  function makeManualSession(id: string, continuation?: ManualContinuation) {
    const permission = makePermissionModeFake();
    const continuationListeners = new Set<(
      continuationId: number,
      state: 'awaiting' | 'active' | 'cancelled',
    ) => void>();
    if (continuation) {
      continuation.cancel = () => {
        continuation.state = 'cancelled';
        for (const listener of [...continuationListeners]) {
          listener(continuation.id, 'cancelled');
        }
      };
    }
    return {
      ...permission,
      get permissionModeState() {
        return permission.permissionModeState;
      },
      id,
      getStatus: () => 'active' as const,
      workDir: 'D:/repo',
      onEvent(
        cb: (ev: {
          type: string;
          data: unknown;
          source?: string;
          agentMeta?: Record<string, unknown>;
        }) => void,
      ) {
        h.eventCbs.set(id, cb);
        return () => {
          h.eventCbs.delete(id);
        };
      },
      onStatusChange(cb: (status: 'active' | 'aborting' | 'closed' | 'error') => void) {
        h.statusCbs.set(id, cb);
        return () => {
          h.statusCbs.delete(id);
        };
      },
      beginTurnContinuationWait: (continuationId?: number) => {
        if (!continuation || continuationId !== continuation.id) return null;
        return continuation.state;
      },
      onTurnContinuationChange: (listener: (
        continuationId: number,
        state: 'awaiting' | 'active' | 'cancelled',
      ) => void) => {
        continuationListeners.add(listener);
        return () => continuationListeners.delete(listener);
      },
      setInteractionListener(listener: (req: unknown) => Promise<unknown>) {
        h.interactionListeners.set(id, listener);
      },
      send: vi.fn(
        async (
          _msg: unknown,
          opts: {
            afterTurnReserved?: () => Promise<void> | void;
            beforeProviderStart?: () => Promise<void> | void;
            onAccepted?: () => Promise<void>;
          },
        ) => {
          await opts.afterTurnReserved?.();
          await opts.beforeProviderStart?.();
          await opts.onAccepted?.();
          return {};
        },
      ),
    };
  }

  async function flush(times = 30): Promise<void> {
    for (let i = 0; i < times; i++) await Promise.resolve();
  }

  it('完成态复用桌面分组: 动作前的短旁白折叠，只保留动作后的正式答复', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '我正在追溯, 稍等。', isFinal: false } });
      cb({ type: 'text', data: { text: '我正在追溯, 稍等。', isFinal: true } });
      cb({ type: 'thinking', data: { stage: 'final', blockId: 't1', text: '检查提交记录' } });
      cb({ type: 'text', data: { text: '查到了: 是 PR #527 引入的。', isFinal: false } });
      cb({ type: 'text', data: { text: '查到了: 是 PR #527 引入的。', isFinal: true } });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toBe('查到了: 是 PR #527 引入的。');
      expect(outcome.finalText).not.toContain('我正在追溯');
    } finally {
      vi.useRealTimers();
    }
  });

  it('完成态复用桌面分组: 较早的交付正文即使后面还有收尾动作也保持展开', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;
      const delivery = '# 调查结论\n\n- 根因已确认\n- 影响范围明确\n- 修复方案可实施';

      cb({ type: 'text', data: { text: delivery, isFinal: true } });
      cb({ type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'u1', input: {} } });
      cb({ type: 'text', data: { text: '已完成收尾。', isFinal: true } });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toBe(`${delivery}\n\n已完成收尾。`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('thinking 不切断同一条 assistant 流，前后 delta 在 done 时保持完整', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-thinking'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const pending = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '完整答案的前半，', isFinal: false } });
      cb({
        type: 'thinking',
        data: { stage: 'start', blockId: 'think-1', startedAt: Date.now() },
      });
      cb({
        type: 'thinking',
        data: { stage: 'delta', blockId: 'think-1', text: '检查一下' },
      });
      cb({
        type: 'thinking',
        data: { stage: 'final', blockId: 'think-1', text: '检查一下', durationMs: 12 },
      });
      cb({ type: 'text', data: { text: '以及后半。', isFinal: false } });
      cb({ type: 'done', data: null });

      await expect(pending).resolves.toMatchObject({
        status: 'ok',
        finalText: '完整答案的前半，以及后半。',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('running 的任务卡不阻塞 done；只有 provider 明确的 continuation 才等待下一 turn', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const immediate = runner.run(baseReq({}));
      await flush();
      let cb = h.eventCbs.get('sess-new')!;

      cb({
        type: 'agent_task_update',
        data: { provider: 'codex', taskId: 'card-1', status: 'running' },
      });
      cb({ type: 'text', source: 'codex', data: { text: '完成。', isFinal: true } });
      cb({ type: 'done', data: null });
      await expect(immediate).resolves.toMatchObject({ status: 'ok', finalText: '完成。' });

      const continuation: ManualContinuation = { id: 7, state: 'awaiting' };
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-y', continuation),
      );
      const waiting = runner.run(baseReq({ sessionId: 'sess-y' }));
      await flush();
      cb = h.eventCbs.get('sess-y')!;
      let settled = false;
      void waiting.then(() => {
        settled = true;
      });

      cb({ type: 'text', data: { text: '等待后台结果。', isFinal: true } });
      cb({ type: 'done', data: null, turnContinuationId: continuation.id });
      await flush();
      expect(settled).toBe(false);

      continuation.state = 'active';
      cb({ type: 'text', data: { text: '最终结论。', isFinal: true } });
      cb({ type: 'done', data: null });
      await expect(waiting).resolves.toMatchObject({ status: 'ok' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('continuation task stopped after done 收到 provider cancellation 后立即收口', async () => {
    vi.useFakeTimers();
    try {
      const continuation: ManualContinuation = { id: 9, state: 'awaiting' };
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-stop', continuation),
      );
      const runner = createMakerHookSessionRunner({ log });
      const pending = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;
      cb({ type: 'text', data: { text: '等待后台任务。', isFinal: true } });
      cb({ type: 'done', data: null, turnContinuationId: continuation.id });
      await flush();

      let settled = false;
      void pending.then(() => { settled = true; });
      expect(settled).toBe(false);
      continuation.cancel?.();

      await expect(pending).resolves.toMatchObject({
        status: 'ok',
        finalText: '等待后台任务。',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('host 消费父 done 前 continuation 已 active，仍等待第二个 done', async () => {
    vi.useFakeTimers();
    try {
      const continuation: ManualContinuation = { id: 11, state: 'active' };
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-active', continuation),
      );
      const runner = createMakerHookSessionRunner({ log });
      const pending = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;
      let settled = false;
      void pending.then(() => { settled = true; });

      cb({ type: 'text', data: { text: '父 turn 已结束。', isFinal: true } });
      cb({ type: 'done', data: null, turnContinuationId: continuation.id });
      await flush();
      expect(settled).toBe(false);

      cb({ type: 'text', data: { text: '自动续 turn 的最终结果。', isFinal: true } });
      cb({ type: 'done', data: null });
      await expect(pending).resolves.toMatchObject({ status: 'ok' });
      const outcome = await pending;
      expect(outcome.finalText).toContain('自动续 turn 的最终结果。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('没有 continuation claim ID 的 done 一律收口，不采样 live task 状态', async () => {
    vi.useFakeTimers();
    try {
      const unrelatedClaim: ManualContinuation = { id: 12, state: 'awaiting' };
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-unclaimed', unrelatedClaim),
      );
      const runner = createMakerHookSessionRunner({ log });
      const pending = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '这个 done 没有续跑边界。', isFinal: true } });
      cb({ type: 'done', data: null });
      await expect(pending).resolves.toMatchObject({
        status: 'ok',
        finalText: '这个 done 没有续跑边界。',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('status.isRunning=false 只是展示状态，不能替代 done 提前收口', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({}));
      let settled = false;
      void p.then(() => {
        settled = true;
      });
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '最终答复。', isFinal: true } });
      cb({ type: 'status', data: { status: 'Done', isRunning: false } });
      await flush();
      expect(settled).toBe(false);

      cb({ type: 'done', data: null });
      await expect(p).resolves.toMatchObject({ status: 'ok', finalText: '最终答复。' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('续尾补推(claude result 兜底): isFinal 只含缺失尾段时与已流增量原样接上', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '旁白说明。', isFinal: true } });
      cb({ type: 'text', data: { text: '最终答案是 4', isFinal: false } });
      cb({ type: 'text', data: { text: '2。', isFinal: true } });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toContain('最终答案是 42。');
      expect(outcome.finalText).toContain('旁白说明。');
      expect(outcome.finalText).not.toContain('4\n\n2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('claude 同一条消息的相邻文本块按原文连拼, 不同消息之间空行分隔', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({
        type: 'text',
        data: { text: '前半', isFinal: true },
        source: 'claude-code',
        agentMeta: { uuid: 'm1' },
      });
      cb({
        type: 'text',
        data: { text: '后半。', isFinal: true },
        source: 'claude-code',
        agentMeta: { uuid: 'm1' },
      });
      cb({
        type: 'text',
        data: { text: '第二条。', isFinal: true },
        source: 'claude-code',
        agentMeta: { uuid: 'm2' },
      });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toBe('前半后半。\n\n第二条。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Claude 同 uuid 跨 tool 边界不得回写旧 assistant 消息', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({
        type: 'text',
        source: 'claude-code',
        agentMeta: { uuid: 'same-message' },
        data: { text: '先说一句。', isFinal: true },
      });
      cb({ type: 'tool_use', data: { toolName: 'Read', toolUseId: 'read-1', input: {} } });
      cb({
        type: 'text',
        source: 'claude-code',
        agentMeta: { uuid: 'same-message' },
        data: { text: '最终结论。', isFinal: true },
      });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toBe('最终结论。');
      expect(outcome.finalText).not.toContain('先说一句');
    } finally {
      vi.useRealTimers();
    }
  });

  it('delta-only assistant 在 tool 前先封存，tool 后的 canonical 文本不覆盖它', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '过程旁白。', isFinal: false } });
      cb({ type: 'tool_use', data: { toolName: 'Read', toolUseId: 'read-1', input: {} } });
      cb({ type: 'text', source: 'codex', data: { text: '最终结论。', isFinal: true } });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toBe('最终结论。');
      expect(outcome.finalText).not.toContain('过程旁白');
    } finally {
      vi.useRealTimers();
    }
  });

  it('X: 只发送一条回帖, 正文仍按桌面规则折叠短过程旁白', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ source: { im: 'x' } }));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '我先看看这个链接。', isFinal: true } });
      cb({ type: 'tool_use', data: { toolName: 'WebFetch', toolUseId: 'u1', input: {} } });
      cb({
        type: 'text',
        data: {
          text: '结论: 该库已停止维护。\uE200cite\uE202turn17search1\uE202turn17search2\uE201',
          isFinal: true,
        },
      });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toBe('结论: 该库已停止维护。');
      expect(outcome.finalText).not.toContain('我先看看');
      expect(outcome.finalText).not.toContain('\uE200');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Telegram: 本机文件链接只保留文字', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-tg'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ source: { im: 'telegram' } }));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({
        type: 'text',
        data: { text: '要发 PR 吗？[PR 技能](</Users/a b/SKILL.md>)、[文档](https://example.com)', isFinal: true },
      });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toBe('要发 PR 吗？PR 技能、[文档](https://example.com)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('X: 一条回帖仍保留标题/长正文等桌面版正式内容', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ source: { im: 'x' } }));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;
      const report = `# 交付报告\n\n${'这部分是需要保留的正式分析内容。'.repeat(80)}`;

      cb({ type: 'text', data: { text: '我先核对一下。', isFinal: true } });
      cb({ type: 'tool_use', data: { toolName: 'Read', toolUseId: 'read-report', input: {} } });
      cb({ type: 'text', data: { text: report, isFinal: true } });
      cb({ type: 'text', data: { text: '已完成。', isFinal: true } });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toContain('# 交付报告');
      expect(outcome.finalText).toContain('这部分是需要保留的正式分析内容。');
      expect(outcome.finalText).toContain('已完成。');
      expect(outcome.finalText).not.toContain('我先核对一下。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('X: 最后一条收口时仍在流(无 isFinal)也纳入同一条正式正文', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ source: { im: 'x' } }));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '先查一下提交记录。', isFinal: true } });
      cb({ type: 'text', data: { text: '答案是 42。', isFinal: false } });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toBe('先查一下提交记录。\n\n答案是 42。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('X: envelope 缺 uuid 时按 requestId 认消息边界, 多 block 消息不被截半句', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ source: { im: 'x' } }));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({
        type: 'text',
        data: { text: '我先看看。', isFinal: true },
        source: 'claude-code',
        agentMeta: { requestId: 'msg_a' },
      });
      cb({
        type: 'text',
        data: { text: '结论: 分成两块说。', isFinal: true },
        source: 'claude-code',
        agentMeta: { requestId: 'msg_b' },
      });
      cb({
        type: 'text',
        data: { text: '第二块也属于同一条。', isFinal: true },
        source: 'claude-code',
        agentMeta: { requestId: 'msg_b' },
      });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toBe('我先看看。\n\n结论: 分成两块说。第二块也属于同一条。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('X: claude 的 fallbackTail 自成一段, 短旁白不被粘进公开正文', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ source: { im: 'x' } }));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({
        type: 'text',
        data: { text: '我先去看看。', isFinal: true },
        source: 'claude-code',
        agentMeta: { uuid: 'm1' },
      });
      cb({ type: 'text', data: { text: '结论: 已修复。', isFinal: true }, source: 'claude-code' });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toBe('我先去看看。\n\n结论: 已修复。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('X: 正文按桌面规则投影, 但附件引用仍按整轮扫描(工作过程里的图不能丢)', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(resolveXdtImage).mockImplementation(() => {
        throw new Error('cache miss');
      });
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ source: { im: 'x' } }));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '图在这里 ![图](xdt-image://chart.png)', isFinal: true } });
      cb({ type: 'text', data: { text: '结论: 趋势向上。', isFinal: true } });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toContain('结论: 趋势向上。');
      expect(outcome.finalText).toContain('图在这里');
      expect(outcome.finalText).toContain('🖼️ _图_');
      expect(outcome.finalText).toContain('Attachment delivery incomplete');
    } finally {
      vi.mocked(resolveXdtImage).mockReset();
      vi.useRealTimers();
    }
  });

  it('TapTap: 结果留在任务里, 不读取也不收集回复里的文件和图片', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-taptap'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ source: { im: 'taptap', channelName: '帖子 321', userText: '改地图' } }));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '地图已改好 ![预览](xdt-image://map.png)', isFinal: true } });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toContain('地图已改好');
      expect(outcome.finalText).not.toContain('Attachment delivery incomplete');
      expect(outcome.attachments).toBeUndefined();
      expect(resolveXdtImage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('X: 正式正文为空时回退整轮正文, 不发空回帖', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ source: { im: 'x' } }));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '结论: 已修复。', isFinal: true } });
      cb({ type: 'text', data: { text: '   ', isFinal: true } });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toContain('结论: 已修复。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('claude 续尾与已流增量重复前缀时不误判为全文(ha→haha 不丢后半段)', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: 'ha', isFinal: false }, source: 'claude-code' });
      cb({ type: 'text', data: { text: 'ha', isFinal: true }, source: 'claude-code' });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toBe('haha');
    } finally {
      vi.useRealTimers();
    }
  });

  it('未定稿流式尾巴保留首行缩进与换行(markdown 代码块不被 trim 破坏)', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({}));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({ type: 'text', data: { text: '    indented code\nline2', isFinal: false } });
      cb({ type: 'done', data: null });

      const outcome = await p;
      expect(outcome.finalText).toContain('    indented code\nline2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Telegram 群 lane: 进度带过程时间线(时间线在上正文在下), 无正文时也有时间线', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const emitted: string[] = [];
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(
        baseReq({
          source: { im: 'telegram', userText: 'hi' },
          onProgress: (text: string) => emitted.push(text),
        }),
      );
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({
        type: 'tool_use',
        data: { toolUseId: 'read-1', toolName: 'Read', input: { file_path: '/repo/a.ts' } },
      });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(emitted.length).toBeGreaterThan(0);
      expect(emitted.at(-1)).toContain('▸');

      cb({ type: 'text', data: { text: '结论是 42。', isFinal: false } });
      await vi.advanceTimersByTimeAsync(1_500);
      const last = emitted.at(-1)!;
      expect(last).toContain('结论是 42。');
      expect(last.indexOf('▸')).toBeLessThan(last.indexOf('结论是 42。'));

      cb({ type: 'done', data: null });
      await p;
    } finally {
      vi.useRealTimers();
    }
  });

  it('Telegram 群轮次沿用用户配置的权限档, 不再隐式降档、不挂强确认策略', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        source: { im: 'telegram', userText: 'hi' },
        laneKind: 'group',
        permissionMode: 'bypassPermissions',
      }),
    );

    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: 'bypassPermissions' }),
    );
    const session = await fakeMaker.createSession.mock.results[0].value;
    const sendOptions = session.send.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(sendOptions.turnPermissionPolicy).toBeUndefined();
    expect(session.setPermissionMode).not.toHaveBeenCalled();
    expect(session.setPermissionModeTracked).not.toHaveBeenCalled();
  });

  it.each(['telegram', 'discord', 'wecom', 'dingtalk'] as const)('%s 群轮次仍取 turn lease, 且到 observer 收口(含后台任务)才释放', async (im) => {
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeManualSession(opts.id ?? 'sess-x'),
    );
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(baseReq({ source: { im, userText: 'hi' }, laneKind: 'group' }));
    await flush();

    const session = await fakeMaker.createSession.mock.results[0].value;
    const release = session.acquireTurnLease.mock.results[0]?.value as ReturnType<typeof vi.fn>;
    expect(session.acquireTurnLease).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();

    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    await p;
    expect(release).toHaveBeenCalled();
  });

  it('Telegram DM 轮次不取 turn lease(独占只为群的后台续跑窗口)', async () => {
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeManualSession(opts.id ?? 'sess-x'),
    );
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(baseReq({ source: { im: 'telegram', userText: 'hi' }, laneKind: 'dm' }));
    await flush();
    const session = await fakeMaker.createSession.mock.results[0].value;
    expect(session.acquireTurnLease).not.toHaveBeenCalled();
    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    await p;
  });

  it('Telegram 群复用会话不再临时切换权限档', async () => {
    const session = makeFakeSession('sess-old');
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        isNew: false,
        sessionId: 'sess-old',
        laneKind: 'group',
        source: { im: 'telegram', userText: 'hi' },
      }),
    );

    expect(outcome.status).toBe('ok');
    expect(session.setPermissionMode).not.toHaveBeenCalled();
    expect(session.setPermissionModeTracked).not.toHaveBeenCalled();
  });

  it('thinking/tool_use/text 驱动友好快照,运行中只保留最后一段文字;done 后停止', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const emitted: string[] = [];
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ onProgress: (t: string) => emitted.push(t) }));
      await flush();

      const cb = h.eventCbs.get('sess-new')!;
      expect(cb).toBeTypeOf('function');

      cb({
        type: 'tool_use',
        data: { toolUseId: 'test-1', toolName: 'Bash', input: { command: 'pnpm test' } },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toContain('工作中 · 1 项');
      expect(emitted[0]).toContain('运行测试');
      expect(emitted[0]).not.toContain('Bash pnpm test');

      cb({
        type: 'thinking',
        data: { stage: 'final', blockId: 'thinking-1', text: '**检查实现**' },
      });
      cb({
        type: 'tool_use',
        data: { toolUseId: 'read-1', toolName: 'Read', input: { file_path: 'D:/repo/a.ts' } },
      });
      cb({ type: 'text', data: { text: '结论是……', isFinal: false } });
      expect(emitted).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1500);
      expect(emitted).toHaveLength(2);
      expect(emitted[1]).toContain('工作中 · 3 项');
      expect(emitted[1]).toContain('✦ 检查实现');
      expect(emitted[1]).toContain('读取 a.ts');
      expect(emitted[1]).toContain('结论是……');
      expect(emitted[1]).not.toContain('正在书写回复');

      cb({
        type: 'tool_use',
        data: { toolUseId: 'grep-1', toolName: 'Grep', input: { pattern: 'onProgress' } },
      });
      await vi.advanceTimersByTimeAsync(1500);
      expect(emitted).toHaveLength(3);
      expect(emitted[2]).toContain('> ▸ 搜索 onProgress');
      expect(emitted[2]).toContain('结论是……');

      cb({ type: 'text', data: { text: '结论是……', isFinal: true } });
      cb({ type: 'text', data: { text: '最终结果。', isFinal: false } });
      await vi.advanceTimersByTimeAsync(1500);
      expect(emitted).toHaveLength(4);
      expect(emitted[3]).toContain('最终结果。');
      expect(emitted[3]).not.toContain('结论是……');

      cb({ type: 'done', data: null });
      await vi.advanceTimersByTimeAsync(20_000);
      const outcome = await p;
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toBe('结论是……\n\n最终结果。');
      expect(emitted).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('任务进度清单与日常工具流水区分输出，并在终稿 process 记录中保留最终计划', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-plan'),
      );
      const frames: Array<{ text: string; meta?: { textWithoutPlan: string; plan: unknown } }> = [];
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(
        baseReq({
          source: { im: 'feishu' },
          onProgress: (text, meta) => {
            frames.push({ text, meta });
          },
        }),
      );
      await flush();
      const cb = h.eventCbs.get('sess-new')!;
      expect(cb).toBeTypeOf('function');

      cb({
        type: 'tool_use',
        data: {
          toolUseId: 'plan:t-hook',
          toolName: 'update_plan',
          input: {
            plan: [
              { step: '准备环境', status: 'completed' },
              { step: '运行核对', status: 'in_progress' },
            ],
          },
        },
      });
      cb({
        type: 'tool_use',
        data: { toolUseId: 'read-1', toolName: 'Read', input: { file_path: 'D:/repo/a.ts' } },
      });
      await vi.advanceTimersByTimeAsync(1500);

      expect(frames.length).toBeGreaterThanOrEqual(1);
      const latest = frames.at(-1)!;
      expect(latest.text).toContain('**1/2 · 运行核对**');
      expect(latest.text).toContain('☑ 准备环境');
      expect(latest.text).toContain('◉ **运行核对**');
      expect(latest.text).toContain('\n\n---\n⚙️ ');
      expect(latest.meta?.plan).toEqual({
        title: '1/2 · 运行核对',
        items: [
          { content: '准备环境', status: 'completed' },
          { content: '运行核对', status: 'in_progress' },
        ],
      });
      expect(latest.meta?.textWithoutPlan).toContain('> ▸ 读取 a.ts');
      expect(latest.meta?.textWithoutPlan).not.toContain('☑ 准备环境');

      cb({ type: 'text', data: { text: '全部完成。', isFinal: true } });
      cb({
        type: 'done',
        data: {
          plan: [
            { step: '准备环境', status: 'completed' },
            { step: '运行核对', status: 'completed' },
          ],
        },
      });
      const outcome = await p;
      expect(outcome.status).toBe('ok');
      expect(outcome.process?.plan?.title).toBe('2/2 · 运行核对');
      expect(outcome.process?.lines).toEqual(['✓ 读取 a.ts']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('官方 Telegram 运行中累计多段正文，done 立即冲刷节流窗里的最后答案', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const emitted: string[] = [];
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(
        baseReq({
          source: { im: 'telegram', userText: 'hi' },
          onProgress: (text: string) => emitted.push(text),
        }),
      );
      await flush();

      const cb = h.eventCbs.get('sess-new')!;
      cb({ type: 'text', data: { text: '先说第一段。', isFinal: true }, source: 'codex' });
      await vi.advanceTimersByTimeAsync(0);
      expect(emitted.at(-1)).toContain('先说第一段。');

      cb({
        type: 'thinking',
        data: { stage: 'final', blockId: 'check-final', text: '核对收口链路' },
      });
      cb({
        type: 'tool_use',
        data: {
          toolUseId: 'read-final',
          toolName: 'Read',
          input: { file_path: '/repo/final.ts' },
        },
      });

      cb({ type: 'text', data: { text: '最后答案。', isFinal: true }, source: 'codex' });
      cb({ type: 'done', data: null });
      const outcome = await p;

      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toBe('最后答案。');
      expect(emitted.at(-1)).toContain('先说第一段。\n\n最后答案。');
      expect(emitted.at(-1)).toContain('工作中 · 2 项');
      expect(emitted.at(-1)).toContain('核对收口链路');
      expect(emitted.at(-1)).toContain('读取 final.ts');
      const countAfterDone = emitted.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(emitted).toHaveLength(countAfterDone);
    } finally {
      vi.useRealTimers();
    }
  });

  it('未注入 onProgress 时零开销路径: 正常收口无异常', async () => {
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeManualSession(opts.id ?? 'sess-x'),
    );
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(baseReq({}));
    await new Promise((r) => setTimeout(r, 0));
    const cb = h.eventCbs.get('sess-new')!;
    cb({ type: 'tool_use', data: { toolName: 'Bash', input: { command: 'ls' } } });
    cb({ type: 'done', data: null });
    const outcome = await p;
    expect(outcome.status).toBe('ok');
  });
});

describe('上游过载自动重试期间的渠道进度(零产出窗口)', () => {
  function makeManualSession(id: string) {
    return {
      ...makePermissionModeFake(),
      id,
      getStatus: () => 'active' as const,
      workDir: 'D:/repo',
      onEvent(cb: (ev: { type: string; data: unknown }) => void) {
        h.eventCbs.set(id, cb);
        return () => {
          h.eventCbs.delete(id);
        };
      },
      onStatusChange(cb: (status: 'active' | 'aborting' | 'closed' | 'error') => void) {
        h.statusCbs.set(id, cb);
        return () => {
          h.statusCbs.delete(id);
        };
      },
      setInteractionListener(listener: (req: unknown) => Promise<unknown>) {
        h.interactionListeners.set(id, listener);
      },
      send: vi.fn(
        async (
          _msg: unknown,
          opts: {
            beforeProviderStart?: () => Promise<void> | void;
            onAccepted?: () => Promise<void>;
          },
        ) => {
          await opts.beforeProviderStart?.();
          await opts.onAccepted?.();
          return {};
        },
      ),
    };
  }

  async function flush(times = 30): Promise<void> {
    for (let i = 0; i < times; i++) await Promise.resolve();
  }

  it('配额故障通过官方 Hook 过程区显示安全提示，不收口', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const emitted: string[] = [];
      const runner = createMakerHookSessionRunner({ log });
      const pending = runner.run(baseReq({ onProgress: (text: string) => emitted.push(text) }));
      await vi.waitFor(() => expect(h.eventCbs.get('sess-new')).toBeDefined());
      const cb = h.eventCbs.get('sess-new')!;
      cb({ type: 'error', data: {
        message: '[AUTO_REVIEW_UNAVAILABLE_QUOTA] PRIVATE_UPSTREAM_BODY', isTerminal: false,
      } });
      await vi.advanceTimersByTimeAsync(0);
      expect(emitted.join('\n')).toContain('配额已耗尽');
      expect(emitted.join('\n')).not.toMatch(/PRIVATE_UPSTREAM_BODY|完全访问/);
      cb({ type: 'done', data: null });
      expect((await pending).status).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('非终止过载 error 发出带进度的快照帧, turn 不收口', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const emitted: string[] = [];
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ onProgress: (t: string) => emitted.push(t) }));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({
        type: 'error',
        data: {
          message: 'Selected model is at capacity. Please try a different model. (auto-retry 1/4)',
          isTerminal: false,
          willRetry: true,
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toContain('⏳ 模型服务繁忙，正在自动重试（1/4）…');
      expect(emitted[0]).toContain('⚙️ 工作中 · 0s');
      expect(emitted[0]).not.toContain('项 ·');

      cb({
        type: 'error',
        data: {
          message: 'Selected model is at capacity. Please try a different model. (auto-retry 2/4)',
          isTerminal: false,
          willRetry: true,
        },
      });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(emitted).toHaveLength(2);
      expect(emitted[1]).toContain('（2/4）');

      cb({
        type: 'tool_use',
        data: { toolUseId: 'read-1', toolName: 'Read', input: { file_path: 'D:/repo/a.ts' } },
      });
      await vi.advanceTimersByTimeAsync(1_500);
      const afterRecovery = emitted.at(-1)!;
      expect(afterRecovery).toContain('工作中 · 1 项');
      expect(afterRecovery).toContain('读取 a.ts');
      expect(afterRecovery).not.toContain('自动重试');

      cb({ type: 'text', data: { text: '好了。', isFinal: true } });
      cb({ type: 'done', data: null });
      const outcome = await p;
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toBe('好了。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Telegram DM 与群同一套过程区: 工具时间线在上正文在下', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const emitted: string[] = [];
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(
        baseReq({
          source: { im: 'telegram', userText: 'hello' },
          onProgress: (t: string) => emitted.push(t),
        }),
      );
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({
        type: 'error',
        data: { message: 'model is at capacity (auto-retry 1/4)', isTerminal: false },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toContain('⚙️ 工作中');
      expect(emitted[0]).toContain('⏳ 模型服务繁忙，正在自动重试（1/4）…');

      cb({
        type: 'tool_use',
        data: { toolUseId: 'read-1', toolName: 'Read', input: { file_path: 'D:/repo/a.ts' } },
      });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(emitted.at(-1)).toContain('读取 a.ts');
      expect(emitted.at(-1)).toContain('工作中 · 1 项');

      cb({ type: 'text', data: { text: '结论。', isFinal: false } });
      await vi.advanceTimersByTimeAsync(1_500);
      const last = emitted.at(-1)!;
      expect(last).toContain('读取 a.ts');
      expect(last).toContain('结论。');
      expect(last.indexOf('读取 a.ts')).toBeLessThan(last.indexOf('结论。'));

      cb({ type: 'done', data: null });
      await p;
    } finally {
      vi.useRealTimers();
    }
  });

  it('非过载的非终止 error 保持静默(不发帧, 不收口)', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeManualSession(opts.id ?? 'sess-x'),
      );
      const emitted: string[] = [];
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(baseReq({ onProgress: (t: string) => emitted.push(t) }));
      await flush();
      const cb = h.eventCbs.get('sess-new')!;

      cb({
        type: 'error',
        data: { message: 'stream disconnected (Reconnecting 1/3)', isTerminal: false },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(emitted).toEqual([]);

      cb({ type: 'done', data: null });
      const outcome = await p;
      expect(outcome.status).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('重试耗尽的嵌套 529 终态 reason 在官方 Hook 中换成可操作说明', async () => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeManualSession(opts.id ?? 'sess-x'),
    );
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(baseReq({}));
    await new Promise((r) => setTimeout(r, 0));
    const cb = h.eventCbs.get('sess-new')!;
    cb({
      type: 'error',
      data: {
        message: 'stream disconnected before completion',
        reason: 'UPSTREAM_OVERLOADED',
        isTerminal: true,
      },
    });
    const outcome = await p;
    expect(outcome.status).toBe('error');
    expect(outcome.errorMessage).toContain('模型服务繁忙');
    expect(outcome.errorMessage).toContain('在这里重发这条消息');
    expect(outcome.errorMessage).not.toContain('stream disconnected before completion');
  });

  it('中途已有输出后命中 upstream-overload 时自动切号并用续跑指令继续完成任务', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      const sentMessages: unknown[] = [];
      const makeAttemptSession = (id: string) => {
        const s = makeManualSession(id);
        const origSend = s.send;
        s.send = vi.fn(async (msg: unknown, opts?: Parameters<typeof origSend>[1]) => {
          sentMessages.push(msg);
          return origSend(msg as never, opts ?? {});
        }) as typeof s.send;
        return s;
      };
      const firstSession = makeAttemptSession('sess-new');
      const secondSession = makeAttemptSession('sess-new');
      fakeMaker.createSession
        .mockResolvedValueOnce(firstSession)
        .mockResolvedValueOnce(secondSession);
      h.canSwitchTaskAccount.mockResolvedValueOnce(true);
      h.prepareUnhealthy
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      const sessionsMod = await import('../../localDb/sessionDispatchSnapshot.js');
      vi.mocked(sessionsMod.getSessionRowSnapshotStrict).mockResolvedValueOnce({
        id: 'sess-new',
        status: 'active',
        providerId: 'openai-pool',
      } as never);
      const progressFrames: string[] = [];
      const onTurnTerminal = vi.fn();
      const runner = createMakerHookSessionRunner({ log });

      const runPromise = runner.run(
        baseReq({
          prompt: '帮我查一下今天的日志',
          onProgress: (text) => progressFrames.push(text),
          onTurnTerminal,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);

      const cb1 = h.eventCbs.get('sess-new')!;
      cb1({ type: 'tool_use', data: { toolName: 'Bash', input: { command: 'ls' }, toolUseId: 't-1' } });
      cb1({ type: 'text', data: { text: '已开始排查', isFinal: true } });
      cb1({
        type: 'error',
        data: {
          message: 'Selected model is at capacity. Please try a different model.',
          reason: 'upstream-overload',
          isTerminal: true,
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(onTurnTerminal).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_600);
      expect(h.prepareUnhealthy).toHaveBeenCalledTimes(2);
      expect(fakeMaker.createSession).toHaveBeenCalledTimes(2);
      expect(sentMessages).toHaveLength(2);
      expect(String((sentMessages[1] as { content: unknown }).content)).toContain('[UI_ACTION_TRIGGER]');
      expect(String((sentMessages[1] as { content: unknown }).content)).not.toContain('帮我查一下今天的日志');
      expect(progressFrames.some((f) => f.includes('模型服务繁忙，正在自动重试（1/4）'))).toBe(true);

      const cb2 = h.eventCbs.get('sess-new')!;
      cb2({ type: 'text', data: { text: '排查完成：一切正常。', isFinal: true } });
      cb2({ type: 'done', data: null });
      const outcome = await runPromise;

      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toContain('排查完成：一切正常。');
      expect(onTurnTerminal).toHaveBeenCalledTimes(1);
    } finally {
      h.canSwitchTaskAccount.mockReset().mockResolvedValue(false);
      vi.useRealTimers();
    }
  });

  it('switches to a sibling pool account on non-overload ACP third-party quota limit without Smart Routing', async () => {
    const pluginProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    vi.useFakeTimers();
    try {
      h.readImDefaultSettings.mockReturnValue({
        ...IM_DEFAULT_SETTINGS,
        agentKind: 'acp',
        agents: {
          ...IM_DEFAULT_SETTINGS.agents,
          acp: { providerId: pluginProvider, model: 'claude-opus-5-5', effort: 'high', agentDeviceId: null },
        },
      });
      const sentMessages: unknown[] = [];
      const makeAttemptAcpSession = (id: string) => {
        const s = { ...makeManualSession(id), agentKind: 'acp' as const };
        const origSend = s.send;
        s.send = vi.fn(async (msg: unknown, opts?: Parameters<typeof origSend>[1]) => {
          sentMessages.push(msg);
          return origSend(msg as never, opts ?? {});
        }) as typeof s.send;
        return s;
      };
      fakeMaker.createSession
        .mockResolvedValueOnce(makeAttemptAcpSession('sess-acp-quota'))
        .mockResolvedValueOnce(makeAttemptAcpSession('sess-acp-quota'));
      h.canSwitchTaskAccount.mockResolvedValueOnce(true);
      h.prepareUnhealthy
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      const sessionsMod = await import('../../localDb/sessionDispatchSnapshot.js');
      vi.mocked(sessionsMod.getSessionRowSnapshotStrict).mockResolvedValueOnce({
        id: 'sess-acp-quota',
        status: 'active',
        agentKind: 'acp',
        model: 'claude-opus-5-5',
        effort: 'high',
        providerId: pluginProvider,
        sdkSessionId: null,
      } as never);

      const runner = createMakerHookSessionRunner({ log });
      const runPromise = runner.run(baseReq({
        sessionId: 'sess-acp-quota',
        prompt: '来修一下这个',
      }));
      await vi.advanceTimersByTimeAsync(0);

      const cb1 = h.eventCbs.get('sess-acp-quota')!;
      cb1({ type: 'text', data: { text: '先排查一半', isFinal: true } });
      cb1({
        type: 'error',
        data: {
          message: 'ACP session/prompt failed (-32603): Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h7m52s.',
          reason: 'acp-request-failed',
          isTerminal: true,
        },
      });
      await vi.advanceTimersByTimeAsync(1_600);

      expect(h.acquirePendingAgentSwitchForDirectSend).toHaveBeenCalledWith(
        'sess-acp-quota',
        undefined,
        undefined,
        undefined,
        { skipPrepareUnhealthySession: true },
      );
      expect(h.prepareUnhealthy).toHaveBeenCalledTimes(2);
      expect(fakeMaker.createSession).toHaveBeenCalledTimes(2);
      expect(sentMessages).toHaveLength(2);
      expect(String((sentMessages[1] as { content: unknown }).content)).toContain('[UI_ACTION_TRIGGER]');
      expect(String((sentMessages[1] as { content: unknown }).content)).not.toContain('来修一下这个');

      const cb2 = h.eventCbs.get('sess-acp-quota')!;
      cb2({ type: 'text', data: { text: '切号后修复完成。', isFinal: true } });
      cb2({ type: 'done', data: null });
      const outcome = await runPromise;

      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toContain('切号后修复完成。');
    } finally {
      h.canSwitchTaskAccount.mockReset().mockResolvedValue(false);
      vi.useRealTimers();
    }
  });

  it('clears stale resumeSessionId with deduped retryHandoff and aborts if account switch returns false', async () => {
    const pluginProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const quotaError = {
      message: 'ACP session/prompt failed (-32603): Third-party quota reached. Resets in 4h7m52s.',
      reason: 'acp-request-failed',
      isTerminal: true,
    };
    vi.useFakeTimers();
    try {
      const sentMessages: unknown[] = [];
      const makeAttemptAcpSession = (id: string) => {
        const s = { ...makeManualSession(id), agentKind: 'acp' as const };
        const origSend = s.send;
        s.send = vi.fn(async (msg: unknown, opts?: Parameters<typeof origSend>[1]) => {
          sentMessages.push(msg);
          return origSend(msg as never, opts ?? {});
        }) as typeof s.send;
        return s;
      };
      const sessionsMod = await import('../../localDb/sessionDispatchSnapshot.js');
      fakeMaker.getSessionMeta.mockResolvedValueOnce({
        workDir: '/tmp/repo',
        model: 'claude-opus-5-5',
        effort: 'high',
        fastMode: false,
        sdkSessionId: 'native-acc-1',
        agentKind: 'acp' as never,
        providerId: pluginProvider,
        permissionMode: 'default',
        agentDeviceId: null,
      } as never);
      vi.mocked(sessionsMod.getSessionRowSnapshotStrict).mockResolvedValueOnce({
        id: 'sess-acp-resumed',
        status: 'active',
        agentKind: 'acp',
        model: 'claude-opus-5-5',
        effort: 'high',
        providerId: pluginProvider,
        sdkSessionId: null,
      } as never);
      const createdOpts: Array<{ id?: string; resumeSessionId?: string }> = [];
      fakeMaker.createSession
        .mockImplementationOnce(async (opts: { id?: string; resumeSessionId?: string }) => {
          createdOpts.push({ ...opts });
          return makeAttemptAcpSession('sess-acp-resumed');
        })
        .mockImplementationOnce(async (opts: { id?: string; resumeSessionId?: string }) => {
          createdOpts.push({ ...opts });
          return makeAttemptAcpSession('sess-acp-resumed');
        });
      h.canSwitchTaskAccount.mockResolvedValueOnce(true);
      h.prepareUnhealthy
        .mockResolvedValueOnce(false)
        .mockImplementationOnce(async (_id, retry) => {
          retry?.onHandoff('FULL-WITH-DUP-PROMPT', 'STRIPPED-RETRY-HANDOFF');
          return true;
        });

      const runner = createMakerHookSessionRunner({ log });
      const run1 = runner.run(baseReq({
        sessionId: 'sess-acp-resumed',
        isNew: false,
        prompt: '排查这个线上报错',
      }));
      await vi.advanceTimersByTimeAsync(0);
      h.eventCbs.get('sess-acp-resumed')!({ type: 'error', data: quotaError });
      await vi.advanceTimersByTimeAsync(1_600);

      expect(h.acquirePendingAgentSwitchForDirectSend).toHaveBeenCalledWith(
        'sess-acp-resumed',
        undefined,
        undefined,
        undefined,
        { skipPrepareUnhealthySession: true },
      );
      expect(createdOpts[0]?.resumeSessionId).toBe('native-acc-1');
      expect(createdOpts[1]?.resumeSessionId).toBeUndefined();
      expect(sentMessages).toHaveLength(2);
      const secondWire = String((sentMessages[1] as { content: unknown }).content);
      expect(secondWire).toContain('STRIPPED-RETRY-HANDOFF');
      expect(secondWire).not.toContain('FULL-WITH-DUP-PROMPT');
      expect(secondWire).toContain('排查这个线上报错');
      h.eventCbs.get('sess-acp-resumed')!({ type: 'text', data: { text: '已切号恢复', isFinal: true } });
      h.eventCbs.get('sess-acp-resumed')!({ type: 'done', data: null });
      expect((await run1).status).toBe('ok');

      sentMessages.length = 0;
      fakeMaker.getSessionMeta.mockResolvedValueOnce({
        workDir: '/tmp/repo',
        model: 'claude-opus-5-5',
        effort: 'high',
        fastMode: false,
        sdkSessionId: null,
        agentKind: 'acp' as never,
        providerId: pluginProvider,
        permissionMode: 'default',
        agentDeviceId: null,
      } as never);
      fakeMaker.createSession.mockResolvedValueOnce(makeAttemptAcpSession('sess-acp-gone'));
      h.canSwitchTaskAccount.mockResolvedValueOnce(true);
      h.prepareUnhealthy
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false);
      const releaseSpy = vi.fn();
      h.acquirePendingAgentSwitchForDirectSend.mockResolvedValueOnce(releaseSpy);

      const run2 = runner.run(baseReq({
        sessionId: 'sess-acp-gone',
        isNew: false,
        prompt: '不要重复发给耗尽账号',
      }));
      await vi.advanceTimersByTimeAsync(0);
      h.eventCbs.get('sess-acp-gone')!({ type: 'error', data: quotaError });
      await vi.advanceTimersByTimeAsync(1_600);
      const outcome2 = await run2;

      expect(outcome2.status).toBe('error');
      expect(sentMessages).toHaveLength(1);
      expect(releaseSpy).toHaveBeenCalledTimes(1);
    } finally {
      h.canSwitchTaskAccount.mockReset().mockResolvedValue(false);
      h.acquirePendingAgentSwitchForDirectSend.mockReset().mockResolvedValue(() => {});
      vi.useRealTimers();
    }
  });

  it('零产出命中 upstream-overload 且可换号时切号重发原问题且不重复落可见用户消息', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      const sentMessages: unknown[] = [];
      const makeAttemptSession = (id: string) => {
        const s = makeManualSession(id);
        const origSend = s.send;
        s.send = vi.fn(async (msg: unknown, opts?: Parameters<typeof origSend>[1]) => {
          sentMessages.push(msg);
          return origSend(msg as never, opts ?? {});
        }) as typeof s.send;
        return s;
      };
      fakeMaker.createSession
        .mockResolvedValueOnce(makeAttemptSession('sess-new'))
        .mockResolvedValueOnce(makeAttemptSession('sess-new'));
      h.canSwitchTaskAccount.mockResolvedValueOnce(true);
      h.prepareUnhealthy
        .mockResolvedValueOnce(false)
        .mockImplementationOnce(async (_id, retry) => {
          retry?.onHandoff('FULL-HANDOFF', 'HANDOFF-CONTEXT');
          return true;
        });
      const sessionsMod = await import('../../localDb/sessionDispatchSnapshot.js');
      vi.mocked(sessionsMod.getSessionRowSnapshotStrict).mockResolvedValueOnce({
        id: 'sess-new',
        status: 'active',
        providerId: 'openai-pool',
      } as never);
      const runner = createMakerHookSessionRunner({ log });

      const runPromise = runner.run(baseReq({ prompt: '原始提问内容' }));
      await vi.advanceTimersByTimeAsync(0);
      h.eventCbs.get('sess-new')!({
        type: 'error',
        data: {
          message: 'Selected model is at capacity. Please try a different model.',
          reason: 'upstream-overload',
          isTerminal: true,
        },
      });
      await vi.advanceTimersByTimeAsync(1_600);

      expect(sentMessages).toHaveLength(2);
      const secondWire = String((sentMessages[1] as { content: unknown }).content);
      expect(secondWire).toContain('HANDOFF-CONTEXT');
      expect(secondWire).toContain('原始提问内容');
      expect(h.createMessage).toHaveBeenCalledTimes(1);

      h.eventCbs.get('sess-new')!({ type: 'text', data: { text: '切号成功回答', isFinal: true } });
      h.eventCbs.get('sess-new')!({ type: 'done', data: null });
      const outcome = await runPromise;
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toContain('切号成功回答');
    } finally {
      h.canSwitchTaskAccount.mockReset().mockResolvedValue(false);
      vi.useRealTimers();
    }
  });

  it('零产出且底层已过载重试耗尽、同池又无可切换账号时直接以本地化错误收口', async () => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeManualSession(opts.id ?? 'sess-x'),
    );
    h.canSwitchTaskAccount.mockResolvedValueOnce(false);
    const onTurnTerminal = vi.fn();
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(baseReq({ onTurnTerminal }));
    await new Promise((r) => setTimeout(r, 0));
    const cb = h.eventCbs.get('sess-new')!;
    cb({
      type: 'error',
      data: {
        message: 'Selected model is at capacity. Please try a different model. (auto-retry 1/4)',
        isTerminal: false,
        willRetry: true,
      },
    });
    cb({
      type: 'error',
      data: {
        message: 'Selected model is at capacity. Please try a different model.',
        reason: 'upstream-overload',
        isTerminal: true,
      },
    });
    const outcome = await p;
    expect(outcome.status).toBe('error');
    expect(outcome.errorMessage).toContain('模型服务繁忙');
    expect(onTurnTerminal).toHaveBeenCalledTimes(1);
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(1);
  });

  it('退避等待期间收到取消信号时立即中止，不等完退避窗口', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockResolvedValueOnce(makeManualSession('sess-new'));
      h.canSwitchTaskAccount.mockResolvedValueOnce(false);
      let cancelled = false;
      const cancelController = new AbortController();
      const onTurnTerminal = vi.fn();
      const runner = createMakerHookSessionRunner({ log });

      const runPromise = runner.run(
        baseReq({
          isCancelRequested: () => cancelled,
          cancelSignal: cancelController.signal,
          onTurnTerminal,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);

      const cb = h.eventCbs.get('sess-new')!;
      cb({ type: 'text', data: { text: '部分输出', isFinal: false } });
      cb({
        type: 'error',
        data: {
          message: 'Selected model is at capacity.',
          reason: 'upstream-overload',
          isTerminal: true,
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      cancelled = true;
      cancelController.abort();
      const outcome = await runPromise;

      expect(outcome.status).toBe('error');
      expect(onTurnTerminal).toHaveBeenCalledTimes(1);
      expect(fakeMaker.createSession).toHaveBeenCalledTimes(1);
    } finally {
      h.canSwitchTaskAccount.mockReset().mockResolvedValue(false);
      vi.useRealTimers();
    }
  });

  it.each([
    ['overload', 'Selected model is at capacity. Please try a different model.'],
    ['usage-limit', "You've hit your weekly limit · resets tomorrow"],
  ] as const)('recovers after %s without duplicating the original input', async (cause, message) => {
    setMainLocale('zh-CN');
    const prevResolved = { ...h.resolvedConfig };
    try {
      h.interruptedTurnsResume.mockReturnValue(false);
      const callOrder: string[] = [];
      const sentMessages: unknown[] = [];
      const createdOpts: Array<Record<string, unknown>> = [];
      const makeAttemptSession = (id: string, agentKind: 'codex' | 'acp') => {
        const s = makeManualSession(id);
        Object.defineProperty(s, 'agentKind', { value: agentKind, configurable: true });
        const origSend = s.send;
        s.send = vi.fn(async (msg: unknown, opts?: Parameters<typeof origSend>[1]) => {
          sentMessages.push(msg);
          return origSend(msg as never, opts ?? {});
        }) as typeof s.send;
        return s;
      };
      const codexSession = makeAttemptSession('sess-new', 'codex');
      const acpSession = makeAttemptSession('sess-new', 'acp');
      fakeMaker.createSession
        .mockImplementationOnce(async (opts: Record<string, unknown>) => {
          createdOpts.push({ ...opts });
          return codexSession;
        })
        .mockImplementationOnce(async (opts: Record<string, unknown>) => {
          createdOpts.push({ ...opts });
          return acpSession;
        });
      h.resolvedConfig.agentKind = 'codex' as never;
      h.resolvedConfig.model = 'gpt-6.2-astra';
      h.resolvedConfig.providerId = 'openai-codex-byok';
      h.listProviders.mockResolvedValue([
        connectedProvider('openai-codex-byok', [catalogModel('gpt-6.2-astra')], 'codex'),
      ]);
      h.canSwitchTaskAccount.mockResolvedValue(false);
      h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
      h.tryChannelModelGroupOverloadFallback.mockImplementationOnce(async () => {
        callOrder.push('fallback');
        return {
          outcome: 'switched',
          sourceSwitch: { from: 'gpt-6.2-astra · OpenAI-Codex', to: 'claude-opus-5-5 · Claude' },
        };
      });
      h.acquirePendingAgentSwitchForDirectSend.mockImplementationOnce(async () => {
        callOrder.push('send-lock');
        return () => {};
      });
      const sessionsMod = await import('../../localDb/sessionDispatchSnapshot.js');
      vi.mocked(sessionsMod.getSessionRowSnapshotStrict).mockResolvedValueOnce({
        status: 'active',
        agentKind: 'acp',
        model: 'claude-opus-5-5',
        providerId: 'plugin-engine:claude-acp',
        agentDeviceId: null,
        effort: 'high',
        fastMode: false,
        permissionMode: 'bypassPermissions',
        sdkSessionId: null,
      } as never);
      h.peekPendingHandoff
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('REPLAY-HANDOFF-WITHOUT-USER-DUP');
      const progressFrames: string[] = [];
      const onTurnTerminal = vi.fn();
      const runner = createMakerHookSessionRunner({ log });

      const runPromise = runner.run(
        baseReq({
          prompt: '帮我查产品运营数据',
          source: { im: 'telegram', userText: '帮我查产品运营数据' },
          onProgress: (text) => progressFrames.push(text),
          onTurnTerminal,
        }),
      );
      await new Promise((r) => setTimeout(r, 0));

      expect(h.startSessionRuntimeFallbackTurn).toHaveBeenCalledTimes(1);
      expect(h.startSessionRuntimeFallbackTurn).toHaveBeenCalledWith('sess-new');
      const persistedUserClientId = (
        (h.createMessage.mock.calls[0] as unknown[] | undefined)?.[1] as { clientId?: string } | undefined
      )?.clientId;
      expect(typeof persistedUserClientId).toBe('string');

      const cb1 = h.eventCbs.get('sess-new')!;
      if (cause === 'overload') {
        cb1({
          type: 'error',
          data: {
            message: 'Selected model is at capacity. Please try a different model. (auto-retry 1/4)',
            isTerminal: false,
            willRetry: true,
          },
        });
      }
      cb1({
        type: 'error',
        data: {
          message,
          ...(cause === 'overload' ? { reason: 'upstream-overload' } : { sdkError: 'rate_limit' }),
          isTerminal: true,
        },
      });
      await vi.waitFor(() => expect(sentMessages).toHaveLength(2));

      expect(callOrder).toEqual(['fallback', 'send-lock']);
      expect(h.tryChannelModelGroupOverloadFallback).toHaveBeenCalledWith(
        'sess-new',
        expect.objectContaining({
          hasImages: false,
          ...(cause === 'usage-limit' ? { fallbackReason: cause, accountUnavailable: true } : {}),
          retryClientId: persistedUserClientId,
        }),
      );
      expect(h.peekPendingHandoff).toHaveBeenLastCalledWith('sess-new', persistedUserClientId);
      expect(createdOpts[1]).toMatchObject({
        agentKind: 'acp',
        model: 'claude-opus-5-5',
        providerId: 'plugin-engine:claude-acp',
        resumeSessionId: undefined,
      });
      expect(createdOpts[1]).not.toHaveProperty('fastMode');
      expect(h.hydrateSessionProvider).not.toHaveBeenCalled();
      const secondWire = String((sentMessages[1] as { content: unknown }).content);
      expect(secondWire).toContain('REPLAY-HANDOFF-WITHOUT-USER-DUP');
      expect(secondWire).toContain('帮我查产品运营数据');
      expect(h.createMessage).toHaveBeenCalledTimes(1);
      expect(h.startSessionRuntimeFallbackTurn).toHaveBeenCalledTimes(1);
      expect(
        progressFrames.some((f) =>
          f.includes(cause === 'overload'
            ? 'gpt-6.2-astra · OpenAI-Codex 的服务繁忙，已换到 claude-opus-5-5 · Claude 继续'
            : 'gpt-6.2-astra · OpenAI-Codex 已达到用量上限，已换到 claude-opus-5-5 · Claude 继续'),
        ),
      ).toBe(true);

      const cb2 = h.eventCbs.get('sess-new')!;
      cb2({ type: 'text', data: { text: '已用 Claude 完成查询。', isFinal: true } });
      cb2({ type: 'done', data: null });
      const outcome = await runPromise;

      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toContain('已用 Claude 完成查询。');
      expect(onTurnTerminal).toHaveBeenCalledTimes(1);
    } finally {
      Object.assign(h.resolvedConfig, prevResolved);
    }
  });

  it('中途已有产出且绑定智能路由时先同源重试 2 次，第 3 次过载自动换源并带 autoResumeInfo 续跑', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      const sentMessages: unknown[] = [];
      const makeAttemptSession = (id: string) => {
        const s = makeManualSession(id);
        const origSend = s.send;
        s.send = vi.fn(async (msg: unknown, opts?: Parameters<typeof origSend>[1]) => {
          sentMessages.push(msg);
          return origSend(msg as never, opts ?? {});
        }) as typeof s.send;
        return s;
      };
      fakeMaker.createSession
        .mockResolvedValueOnce(makeAttemptSession('sess-new'))
        .mockResolvedValueOnce(makeAttemptSession('sess-new'))
        .mockResolvedValueOnce(makeAttemptSession('sess-new'))
        .mockResolvedValueOnce(makeAttemptSession('sess-new'));
      h.canSwitchTaskAccount.mockResolvedValue(false);
      h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
      h.tryChannelModelGroupOverloadFallback.mockResolvedValueOnce({
        outcome: 'switched',
        sourceSwitch: { from: 'gpt-6.2-astra · OpenAI-Codex', to: 'claude-opus-5-5 · Claude' },
      });
      const sessionsMod = await import('../../localDb/sessionDispatchSnapshot.js');
      vi.mocked(sessionsMod.getSessionRowSnapshotStrict).mockResolvedValueOnce({
        status: 'active',
        agentKind: 'cc',
        model: 'claude-opus-5-5',
        providerId: 'claude-byok',
        agentDeviceId: null,
        sdkSessionId: null,
      } as never);
      const progressFrames: string[] = [];
      const runner = createMakerHookSessionRunner({ log });

      const runPromise = runner.run(
        baseReq({
          prompt: '生成周报',
          onProgress: (text) => progressFrames.push(text),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);

      h.eventCbs.get('sess-new')!({ type: 'text', data: { text: '正在拉取周报数据', isFinal: false } });
      h.eventCbs.get('sess-new')!({
        type: 'error',
        data: { message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true },
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sentMessages).toHaveLength(2);
      expect(progressFrames.some((f) => f.includes('模型服务繁忙，正在自动重试（1/2）'))).toBe(true);

      h.eventCbs.get('sess-new')!({
        type: 'error',
        data: { message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true },
      });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(sentMessages).toHaveLength(3);
      expect(progressFrames.some((f) => f.includes('模型服务繁忙，正在自动重试（2/2）'))).toBe(true);
      expect(h.tryChannelModelGroupOverloadFallback).not.toHaveBeenCalled();

      h.eventCbs.get('sess-new')!({
        type: 'error',
        data: { message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.tryChannelModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
      expect(sentMessages).toHaveLength(4);
      expect(String((sentMessages[3] as { content: unknown }).content)).toContain('[UI_ACTION_TRIGGER]');
      const lastCreateArg = (
        (h.createMessage.mock.calls.at(-1) as unknown[] | undefined)?.[1] as
          | { agentMeta?: { autoResume?: boolean; autoResumeInfo?: { agentSwitch?: unknown } } }
          | undefined
      );
      expect(lastCreateArg?.agentMeta).toMatchObject({
        autoResume: true,
        autoResumeInfo: {
          reason: 'upstream-overload',
          agentSwitch: {
            from: 'gpt-6.2-astra · OpenAI-Codex',
            to: 'claude-opus-5-5 · Claude',
            cause: 'overload',
          },
        },
      });

      h.eventCbs.get('sess-new')!({ type: 'text', data: { text: '周报已整理完毕。', isFinal: true } });
      h.eventCbs.get('sess-new')!({ type: 'done', data: null });
      const outcome = await runPromise;
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toContain('周报已整理完毕。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('智能路由所有候选均耗尽（exhausted）时直接以本地化过载错误收口且不补发', async () => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockResolvedValueOnce(makeManualSession('sess-new'));
    h.canSwitchTaskAccount.mockResolvedValue(false);
    h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
    h.tryChannelModelGroupOverloadFallback.mockResolvedValueOnce({ outcome: 'exhausted' });
    const onTurnTerminal = vi.fn();
    const runner = createMakerHookSessionRunner({ log });

    const runPromise = runner.run(baseReq({ onTurnTerminal }));
    await new Promise((r) => setTimeout(r, 0));
    const cb = h.eventCbs.get('sess-new')!;
    cb({
      type: 'error',
      data: {
        message: 'Selected model is at capacity. (auto-retry 1/4)',
        isTerminal: false,
        willRetry: true,
      },
    });
    cb({
      type: 'error',
      data: { message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true },
    });

    const outcome = await runPromise;
    expect(outcome.status).toBe('error');
    expect(outcome.errorMessage).toContain('模型服务繁忙');
    expect(h.tryChannelModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(1);
    expect(onTurnTerminal).toHaveBeenCalledTimes(1);
  });

  it('智能路由换源进行中收到取消信号时中止收口，不再派发新 attempt', async () => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockResolvedValueOnce(makeManualSession('sess-new'));
    h.canSwitchTaskAccount.mockResolvedValue(false);
    h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
    let cancelled = false;
    let resolveFallback!: (r: { outcome: 'switched'; sourceSwitch: { from: string; to: string } }) => void;
    h.tryChannelModelGroupOverloadFallback.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFallback = resolve;
        }),
    );
    const onTurnTerminal = vi.fn();
    const runner = createMakerHookSessionRunner({ log });

    const runPromise = runner.run(
      baseReq({
        isCancelRequested: () => cancelled,
        onTurnTerminal,
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
    const cb = h.eventCbs.get('sess-new')!;
    cb({
      type: 'error',
      data: { message: 'Selected model is at capacity. (auto-retry 1/4)', isTerminal: false, willRetry: true },
    });
    cb({
      type: 'error',
      data: { message: 'Selected model is at capacity.', reason: 'upstream-overload', isTerminal: true },
    });
    await vi.waitFor(() => expect(h.tryChannelModelGroupOverloadFallback).toHaveBeenCalledTimes(1));

    cancelled = true;
    resolveFallback({
      outcome: 'switched',
      sourceSwitch: { from: 'a', to: 'b' },
    });
    const outcome = await runPromise;
    expect(outcome.status).toBe('error');
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(1);
    expect(onTurnTerminal).toHaveBeenCalledTimes(1);
  });

  it('官方 Hook 命中非过载 429 额度耗尽时走智能路由切到新引擎完成任务', async () => {
    setMainLocale('zh-CN');
    const sentMessages: unknown[] = [];
    const firstSession = makeManualSession('sess-new');
    const secondSession = makeManualSession('sess-new');
    firstSession.send.mockImplementation(async (msg: unknown, opts: { onAccepted?: () => Promise<void> }) => {
      sentMessages.push(msg);
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    secondSession.send.mockImplementation(async (msg: unknown, opts: { onAccepted?: () => Promise<void> }) => {
      sentMessages.push(msg);
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    fakeMaker.createSession
      .mockResolvedValueOnce(firstSession)
      .mockResolvedValueOnce(secondSession);
    h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
    h.tryChannelModelGroupOverloadFallback.mockResolvedValueOnce({
      outcome: 'switched',
      sourceSwitch: { from: 'Claude Opus', to: 'GPT-5.4' },
    });
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshotStrict).mockResolvedValueOnce({
      status: 'active',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai-fallback',
      agentDeviceId: null,
      effort: 'medium',
      fastMode: false,
      sdkSessionId: null,
      workingDir: 'D:/repo/.xdt-worktrees/wt-1',
    } as never);

    const onTurnTerminal = vi.fn();
    const runner = createMakerHookSessionRunner({ log });
    const runPromise = runner.run(baseReq({ prompt: 'Hook 限额切源问题', onTurnTerminal }));
    await new Promise((r) => setTimeout(r, 0));

    h.eventCbs.get('sess-new')!({
      type: 'error',
      data: {
        message: 'You have reached your usage limit',
        errorStatus: 429,
        usageLimit: true,
        isTerminal: true,
      },
    });
    await vi.waitFor(() => expect(fakeMaker.createSession).toHaveBeenCalledTimes(2));

    expect(onTurnTerminal).not.toHaveBeenCalled();
    expect(h.tryChannelModelGroupOverloadFallback).toHaveBeenCalledWith(
      'sess-new',
      expect.objectContaining({
        accountUnavailable: true,
        fallbackReason: 'usage-limit',
      }),
    );
    expect(fakeMaker.createSession.mock.calls[1][0]).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-5.4',
    });
    expect(sentMessages).toHaveLength(2);
    expect(h.createMessage).toHaveBeenCalledTimes(1);

    h.eventCbs.get('sess-new')!({ type: 'text', data: { text: '切到 Codex 完成回答', isFinal: true } });
    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    const outcome = await runPromise;

    expect(outcome.status).toBe('ok');
    expect(outcome.finalText).toContain('切到 Codex 完成回答');
    expect(onTurnTerminal).toHaveBeenCalledTimes(1);
  });

  it('官方 Hook 429 额度耗尽且智能路由候选耗尽时只触发一次 onTurnTerminal 并返回 error', async () => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockResolvedValueOnce(makeManualSession('sess-new'));
    h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
    h.tryChannelModelGroupOverloadFallback.mockResolvedValueOnce({ outcome: 'exhausted' });
    const onTurnTerminal = vi.fn();
    const runner = createMakerHookSessionRunner({ log });
    const runPromise = runner.run(baseReq({ onTurnTerminal }));
    await new Promise((r) => setTimeout(r, 0));

    h.eventCbs.get('sess-new')!({
      type: 'error',
      data: {
        message: 'You have reached your usage limit',
        errorStatus: 429,
        usageLimit: true,
        isTerminal: true,
      },
    });
    const outcome = await runPromise;

    expect(h.tryChannelModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
    expect(outcome.status).toBe('error');
    expect(onTurnTerminal).toHaveBeenCalledTimes(1);
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(1);
  });

  it('官方 Hook 首派超限图片诊断不误触发换源，且多跳首派被拒 A→B→C 继续切源直至成功', async () => {
    setMainLocale('zh-CN');
    const oversizedSession = makeManualSession('sess-new');
    oversizedSession.send.mockResolvedValueOnce({
      accepted: false,
      reason: 'provider-rejected-before-dispatch',
      diagnostic: 'acp-image-prompt-too-large: exceeds 5MB',
    });
    fakeMaker.createSession.mockResolvedValueOnce(oversizedSession);
    h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
    const runner = createMakerHookSessionRunner({ log });
    const oversizedOutcome = await runner.run(baseReq({ prompt: '超大图测试' }));
    expect(oversizedOutcome.status).toBe('error');
    expect(h.tryChannelModelGroupOverloadFallback).not.toHaveBeenCalled();

    const sessionA = makeManualSession('sess-new');
    const sessionB = makeManualSession('sess-new');
    const sessionC = makeManualSession('sess-new');
    sessionA.send.mockResolvedValueOnce({
      accepted: false,
      reason: 'provider-rejected-before-dispatch',
      diagnostic: 'You have reached your usage limit',
      upstreamStatus: 429,
    });
    sessionB.send.mockResolvedValueOnce({
      accepted: false,
      reason: 'provider-rejected-before-dispatch',
      upstreamStatus: 401,
    });
    sessionC.send.mockImplementationOnce(async (_msg: unknown, opts: { onAccepted?: () => Promise<void> }) => {
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    fakeMaker.createSession
      .mockResolvedValueOnce(sessionA)
      .mockResolvedValueOnce(sessionB)
      .mockResolvedValueOnce(sessionC);
    h.tryChannelModelGroupOverloadFallback
      .mockResolvedValueOnce({ outcome: 'switched', sourceSwitch: { from: 'A', to: 'B' } })
      .mockResolvedValueOnce({ outcome: 'switched', sourceSwitch: { from: 'B', to: 'C' } });
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshotStrict)
      .mockResolvedValueOnce({
        status: 'active', agentKind: 'codex', model: 'model-b', providerId: 'src-b',
        agentDeviceId: null, effort: 'medium', fastMode: false, sdkSessionId: null, workingDir: 'D:/repo',
      } as never)
      .mockResolvedValueOnce({
        status: 'active', agentKind: 'pi', model: 'model-c', providerId: 'src-c',
        agentDeviceId: null, effort: 'medium', fastMode: false, sdkSessionId: null, workingDir: 'D:/repo',
      } as never);

    const runPromise = runner.run(baseReq({ prompt: '多跳首派被拒测试' }));
    await vi.waitFor(() => expect(sessionC.send).toHaveBeenCalledTimes(1));
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(4);
    expect(h.tryChannelModelGroupOverloadFallback).toHaveBeenCalledTimes(2);
    expect(h.tryChannelModelGroupOverloadFallback.mock.calls[0][1]).toMatchObject({
      accountUnavailable: true,
      fallbackReason: 'usage-limit',
    });
    expect(h.tryChannelModelGroupOverloadFallback.mock.calls[1][1]).toMatchObject({
      accountUnavailable: true,
      fallbackReason: 'auth',
    });

    h.eventCbs.get('sess-new')!({ type: 'text', data: { text: '来源 C 接管成功', isFinal: true } });
    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    const multiHopOutcome = await runPromise;
    expect(multiHopOutcome.status).toBe('ok');
    expect(multiHopOutcome.finalText).toContain('来源 C 接管成功');
  });

  it.each(['busy', 'accepted', 'other'] as const)('官方 Hook 切源重发仅在未受理且会话被占用时重新排队 (%s)', async (stage) => {
    const first = makeManualSession('sess-new');
    const second = makeManualSession('sess-new');
    if (stage !== 'accepted') {
      const accept = first.send.getMockImplementation()!;
      first.send.mockImplementationOnce(async (msg, opts) => {
        await accept(msg, opts);
        return {
          accepted: false, reason: 'provider-rejected-before-dispatch', upstreamStatus: 429,
          diagnostic: 'You have reached your usage limit',
        };
      });
    }
    second.send.mockRejectedValueOnce(stage === 'other'
      ? new Error('provider unavailable')
      : Object.assign(new Error('SESSION_RUNNING: Session sess-new is already running a turn'), { code: 'SESSION_RUNNING' }));
    fakeMaker.createSession.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
    h.tryChannelModelGroupOverloadFallback.mockResolvedValueOnce({
      outcome: 'switched', sourceSwitch: { from: 'A', to: 'B' },
    });
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshotStrict).mockResolvedValueOnce({
      status: 'active', agentKind: 'codex', model: 'model-b', providerId: 'src-b',
      agentDeviceId: null, effort: 'medium', fastMode: false, sdkSessionId: null, workingDir: 'D:/repo',
    } as never);
    const onProviderAccepted = vi.fn();
    const run = createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false, onProviderAccepted }));
    if (stage === 'accepted') {
      await vi.waitFor(() => expect(onProviderAccepted).toHaveBeenCalledOnce());
      h.eventCbs.get('sess-new')!({
        type: 'error', data: { reason: 'remote_agent_lost', message: 'remote agent disconnected mid-turn', isTerminal: true },
      });
    }
    const outcome = await run;
    expect(second.send).toHaveBeenCalledOnce();
    expect(outcome.status).toBe('error');
    expect(h.createMessage).toHaveBeenCalledOnce();
    expect(onProviderAccepted).toHaveBeenCalledTimes(stage === 'accepted' ? 1 : 0);
    if (stage === 'busy') {
      expect(outcome.errorReason).toBe(HOOK_SESSION_BUSY_BEFORE_DISPATCH);
      expect(outcome.errorMessage).toBe(imText('imBot.text.hook.run.sessionBusyUndelivered'));
      const inputId = h.createMessage.mock.calls[0][1]!.clientId;
      expect(outcome.busyRetryInputId).toBe(inputId);
      const resumed = makeManualSession('sess-new');
      fakeMaker.createSession.mockResolvedValueOnce(resumed);
      const rerun = createMakerHookSessionRunner({ log }).run(baseReq({
        isNew: false, onProviderAccepted, busyRetryInputId: outcome.busyRetryInputId,
      }));
      await vi.waitFor(() => expect(onProviderAccepted).toHaveBeenCalledOnce());
      h.eventCbs.get('sess-new')!({ type: 'done', data: {} });
      expect((await rerun).status).toBe('ok');
      expect(h.createMessage).toHaveBeenCalledOnce();
    } else {
      expect(outcome.errorReason).not.toBe(HOOK_SESSION_BUSY_BEFORE_DISPATCH);
    }
  });

  it.each(['remote_agent_lost', 'remote_agent_restarted'])('官方 Hook 零产出命中 %s 等已受理中断时强制发送续跑指令而不重放原文', async (reason) => {
    setMainLocale('zh-CN');
    const sentMessages: unknown[] = [];
    const firstSession = makeManualSession('sess-new');
    const secondSession = makeManualSession('sess-new');
    firstSession.send.mockImplementation(async (msg: unknown, opts: { onAccepted?: () => Promise<void> }) => {
      sentMessages.push(msg);
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    secondSession.send.mockImplementation(async (msg: unknown, opts: { onAccepted?: () => Promise<void> }) => {
      sentMessages.push(msg);
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    fakeMaker.createSession
      .mockResolvedValueOnce(firstSession)
      .mockResolvedValueOnce(secondSession);
    h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
    h.tryChannelModelGroupOverloadFallback.mockResolvedValueOnce({
      outcome: 'switched',
      sourceSwitch: { from: 'ACP A', to: 'Codex B' },
    });
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshotStrict).mockResolvedValueOnce({
      status: 'active', agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai-b',
      agentDeviceId: null, effort: 'medium', fastMode: false, sdkSessionId: null, workingDir: 'D:/repo',
    } as never);

    const runner = createMakerHookSessionRunner({ log });
    const runPromise = runner.run(baseReq({ prompt: 'Hook 不可逆操作原文' }));
    await vi.waitFor(() => expect(firstSession.send).toHaveBeenCalledTimes(1));

    h.eventCbs.get('sess-new')!({
      type: 'error',
      data: { reason, message: 'remote agent disconnected mid-turn', isTerminal: true },
    });
    await vi.waitFor(() => expect(secondSession.send).toHaveBeenCalledTimes(1));

    expect(h.tryChannelModelGroupOverloadFallback.mock.calls[0]?.[1]).not.toHaveProperty('retryClientId');
    expect(String((sentMessages[1] as { content: unknown }).content)).not.toContain('Hook 不可逆操作原文');

    h.eventCbs.get('sess-new')!({ type: 'text', data: { text: 'Hook 续跑完成', isFinal: true } });
    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    const outcome = await runPromise;
    expect(outcome.status).toBe('ok');
    expect(outcome.finalText).toContain('Hook 续跑完成');
  });

  it.each([
    ['output-limit', 'partial answer'],
    ['output-limit', ''],
    ['output-limit', '![shot](/private/task/shot.png)'],
    ['output-limit', '![shot](xdt-image:///C:/Users/task/shot.png)'],
    ['turn-failed', 'partial answer'],
  ])('official Telegram failure preserves only output-limit text (%s, %s)', async (reason, text) => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeManualSession(opts.id ?? 'sess-x'),
    );
    const runner = createMakerHookSessionRunner({ log });
    const pending = runner.run(baseReq({ source: { im: 'telegram', userText: 'hello' } }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const emit = h.eventCbs.get('sess-new')!;
    emit({ type: 'text', source: 'pi', data: { text, isFinal: false } });
    emit({ type: 'error', source: 'pi', data: { reason, message: 'provider failure', isTerminal: true } });
    expect(h.eventCbs.has('sess-new')).toBe(false);
    h.eventCbs.get('sess-new')?.({ type: 'done', data: { result: 'late result' } });
    const outcome = await pending;
    expect(outcome.status).toBe('error');
    expect(outcome.errorReason).toBe(reason);
    if (text.startsWith('![')) {
      expect(outcome.finalText).toContain('🖼️ _shot_');
      expect(outcome.finalText).not.toContain('shot.png');
    } else expect(outcome.finalText).toBe(reason === 'output-limit' ? text : '');
    expect(outcome.errorMessage).toBe(reason === 'output-limit'
      ? '模型已达到输出长度上限，本轮回复可能不完整。可以发送新消息继续；若反复触发，请降低推理强度或先压缩对话记录。'
      : 'provider failure');
  });

  it('official Telegram carries reasoning exhaustion details into its terminal notice', async () => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) => makeManualSession(opts.id ?? 'sess-x'));
    const runner = createMakerHookSessionRunner({ log });
    const pending = runner.run(baseReq({ source: { im: 'telegram', userText: 'hello' } }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.eventCbs.get('sess-new')!({ type: 'error', source: 'pi', data: {
      reason: 'output-limit', message: 'limit', isTerminal: true,
      outputLimit: { outputTokens: 131072, reasoningTokens: 131064 },
    } });
    const outcome = await pending;
    expect(outcome.status).toBe('error');
    expect(outcome.errorReason).toBe('output-limit');
    expect(outcome.errorMessage).toContain('131064');
    expect(outcome.errorMessage).toContain('131072');
    expect(outcome.errorMessage).toContain('降低推理强度');
    expect(outcome.errorMessage).not.toContain('可以发送新消息继续');
  });

  it('工具循环终态在官方 bot 也走共享安全文案, 不透出内部分类', async () => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeManualSession(opts.id ?? 'sess-x'),
    );
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(baseReq({ source: { im: 'telegram', userText: 'hello' } }));
    await new Promise((r) => setTimeout(r, 0));
    const cb = h.eventCbs.get('sess-new')!;
    cb({
      type: 'error',
      data: {
        message: 'tool_use_loop_detected: missing_required_field',
        isTerminal: true,
        reason: 'tool_use_loop_detected',
        toolLoop: { kind: 'contract', count: 3 },
      },
    });
    const outcome = await p;
    expect(outcome.status).toBe('error');
    expect(outcome.errorMessage).toContain('无效的工具调用');
    expect(outcome.errorMessage).not.toContain('missing_required_field');
    expect(outcome.errorMessage).not.toContain('tool_use_loop_detected');
  });

  it('额度类终态错误: 写清供应商与原因, 处理方式指向官方 bot 的设置', async () => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeManualSession(opts.id ?? 'sess-x'),
    );
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(baseReq({ source: { im: 'telegram', userText: 'hello' } }));
    await new Promise((r) => setTimeout(r, 0));
    const cb = h.eventCbs.get('sess-new')!;
    cb({
      type: 'error',
      data: {
        message: 'You hit your spend cap set by the owner of your workspace.',
        isTerminal: true,
      },
    });
    const outcome = await p;
    expect(outcome.status).toBe('error');
    expect(outcome.errorMessage).toContain('⚠️ 已达供应商限额：「OpenAI」已达到工作区所有者设置的花费上限');
    expect(outcome.errorMessage).toContain('Telegram 官方 bot');
    expect(outcome.errorMessage).toContain('GPT-6 Astra');
    expect(outcome.errorMessage).toContain('测试任务（sess-new）');
    expect(outcome.errorMessage).toContain('在 Cindy 里打开这个任务');
    expect(outcome.errorMessage).not.toContain('/new');
  });

  it('非过载的终态错误仍原样上报(不误改其它失败的诊断信息)', async () => {
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeManualSession(opts.id ?? 'sess-x'),
    );
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(baseReq({}));
    await new Promise((r) => setTimeout(r, 0));
    const cb = h.eventCbs.get('sess-new')!;
    cb({ type: 'error', data: { message: 'process exited with code 1', isTerminal: true } });
    const outcome = await p;
    expect(outcome.status).toBe('error');
    expect(outcome.errorMessage).toBe('process exited with code 1');
  });
});

describe('交互卡链路(interaction listener 覆盖)', () => {
  function makeInteractiveSession(id: string) {
    return {
      ...makePermissionModeFake(),
      id,
      getStatus: () => 'active' as const,
      workDir: 'D:/repo',
      onEvent(
        cb: (ev: {
          type: string;
          data: unknown;
          source?: string;
          agentMeta?: Record<string, unknown>;
        }) => void,
      ) {
        h.eventCbs.set(id, cb);
        return () => {
          h.eventCbs.delete(id);
        };
      },
      onStatusChange(cb: (status: 'active' | 'aborting' | 'closed' | 'error') => void) {
        h.statusCbs.set(id, cb);
        return () => {
          h.statusCbs.delete(id);
        };
      },
      setInteractionListener(listener: ((req: unknown) => Promise<unknown>) | import('@cindy/maker-core').InteractionResolver | null) {
        if (listener) h.interactionListeners.set(id, req => listener(req as import('@cindy/maker-core').InteractionRequest));
        else h.interactionListeners.delete(id);
      },
      send: vi.fn(
        async (
          _msg: unknown,
          opts: {
            beforeProviderStart?: () => Promise<void> | void;
            onAccepted?: () => Promise<void>;
          },
        ) => {
          await opts.beforeProviderStart?.();
          await opts.onAccepted?.();
          return {};
        },
      ),
    };
  }

  it.each(['feishu', 'desktop'] as const)('returns only the late answer submitted on Feishu (%s)', async surface => {
    const endFirst = Promise.withResolvers<void>();
    const endAnswer = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let running = false;
    let ask!: import('@cindy/maker-core').InteractionResolver;
    const handle = {
      id: 'runtime', agentKind: 'codex', model: 'm',
      send: vi.fn(async () => { running = true; }),
      close: async () => { closed.resolve(); }, isTurnRunning: () => running,
      setInteractionResolver(resolve: typeof ask) { ask = resolve; },
      async *events() {
        await endFirst.promise;
        running = false;
        yield { type: 'done', data: {} } as AgentEvent;
        await endAnswer.promise;
        yield { type: 'text', data: { text: 'follow-up', isFinal: true } } as AgentEvent;
        running = false;
        yield { type: 'done', data: {} } as AgentEvent;
        await closed.promise;
      },
    };
    const logger = { ...log, debug() {}, trace() {}, error() {}, fatal() {}, child() { return this; } };
    const session = new Session({ id: 'sess-new', agentKind: 'codex', workDir: 'D:/repo',
      handle: handle as unknown as AgentSessionHandle, logger, turnStallMs: 0,
      capabilities: { sameTurnSteer: { supported: true } } as Capabilities });
    fakeMaker.createSession.mockResolvedValueOnce(session as never);
    fakeMaker.getSession.mockReturnValue(session);
    const answer = Promise.withResolvers<import('@cindy/maker-core').InteractionDecision>();
    installDesktopInteractionHandler(session, () => answer.promise, undefined, (_id, decision) => answer.resolve({ ...decision }));
    let click!: (button: string, text?: string) => Promise<boolean>;
    const publisher = createHookQuestionPublisher({ requestId: 'turn', sequential: true,
      send: () => true, register: (_id, callback) => { click = callback; return () => {}; } });
    const sender = createCardReplySender();
    const emitted: string[] = [];
    const sendQuestionReply = (text: string, key: string) => sender.send({ route: {
      channel: 'official', conversation: 'feishu:topic:app:chat:root:user:g0', group: true,
      scopeId: 'app', bindingId: 'binding', respondent: 'user', companion: null,
    } }, text, key, frame => {
      if (frame.type !== 'tool.request' || !frame.payload.args) throw new Error('Expected an outbound frame');
      expect(frame.payload.args).toMatchObject({ bindingId: 'binding', chatId: 'chat', threadId: 'root' });
      emitted.push(String(frame.payload.args.text));
      sender.result({ replyTo: frame.payload.requestId, ok: true });
      return true;
    });
    try {
      const run = createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: 'D:/repo',
        source: { im: 'feishu' }, onQuestion: publisher.open, sendQuestionReply }));
      await vi.waitFor(() => expect(handle.send).toHaveBeenCalledOnce());
      void ask({ kind: 'ask_user_question', delivery: 'async', requestId: 'question',
        questions: [{ question: 'Pick?', options: [{ label: 'A' }] }] });
      await vi.waitFor(() => expect(click).toBeTypeOf('function'));
      endFirst.resolve();
      await run;
      await publisher.drain();
      if (surface === 'feishu') {
        await click('question:reply', 'A');
      } else {
        answer.resolve({ kind: 'ask_user_question', answers: { 'Pick?': 'A' } });
      }
      await vi.waitFor(() => expect(handle.send).toHaveBeenCalledTimes(2));
      const finished = Promise.withResolvers<void>();
      session.onEvent(ev => { if (ev.type === 'done') finished.resolve(); });
      endAnswer.resolve();
      await finished.promise;
      await Promise.resolve();
      expect(emitted).toEqual(surface === 'feishu' ? ['follow-up'] : []);
      expect(await click('question:reply', 'A')).toBe(false);
    } finally {
      endFirst.resolve(); endAnswer.resolve(); closed.resolve();
      await session.close();
    }
  });

  it.each([true, false])('matches the bound create receipt to the original operation (matching=%s)', async matching => {
    const sender = createCardReplySender();
    const args = { op: 'create' as const, revision: 1, expiresAt: 1000, operationId: 'op', cardId: 'card',
      requestId: 'bound:52da1e2f-fbf1-490e-a2f6-9d104d826faa', card: { title: 'scheduled' } };
    const route = { channel: 'official' as const, conversation: 'feishu:topic:app:chat:root:user:g0',
      group: true, scopeId: 'app', bindingId: 'binding', respondent: 'user', companion: null };
    const sent = sender.createBound(route, args, frame => {
      if (frame.type !== 'tool.request') throw new Error('Expected a gateway tool request');
      expect(frame.payload.tool).toBe('feishu.create_bound_card');
      expect(frame.payload.args).toMatchObject({ bindingId: 'binding', externalKey: route.conversation, requestId: args.requestId });
      sender.result({ replyTo: frame.payload.requestId, ok: true, result: {
        requestId: args.requestId, operationId: args.operationId, revision: 1,
        cardId: matching ? args.cardId : 'other', ok: true,
      } });
      return true;
    });
    if (matching) await expect(sent).resolves.toBeUndefined();
    else await expect(sent).rejects.toThrow('CARD_DELIVERY_UNKNOWN');
  });

  it.each([
    ['group', false],
    ['dm', true],
  ] as const)('treats an official Feishu async answer as the owner\'s only outside group chats (%s)', async (laneKind, owner) => {
    vi.useFakeTimers();
    try {
      const session = makeInteractiveSession('sess-new');
      let settle!: (decision: import('@cindy/maker-core').InteractionDecision) => void;
      let routed: import('@cindy/maker-core').InteractionDecision | undefined;
      installDesktopInteractionHandler(session, () => new Promise(resolve => { settle = resolve; }), undefined, (_id, decision) => { routed = decision; settle(decision); });
      fakeMaker.createSession.mockResolvedValueOnce(session);
      const onQuestion = vi.fn(async (_question: InteractionRequest, _controls: import('../../maker-ipc/interactionRouter').QuestionControls) => undefined);
      const run = createMakerHookSessionRunner({ log }).run(baseReq({
        source: { im: 'feishu', userText: 'Choose a format' }, laneKind, onQuestion,
        sendQuestionReply: vi.fn(async () => undefined),
      }));
      await vi.advanceTimersByTimeAsync(0);
      const pending = h.interactionListeners.get('sess-new')!({
        kind: 'ask_user_question', requestId: 'async-feishu', delivery: 'async', questions: [{ question: 'Any constraints?' }],
      });
      h.eventCbs.get('sess-new')!({ type: 'done', data: null });
      await run;
      onQuestion.mock.calls[0][1].answer({ kind: 'ask_user_question', answers: { 'Any constraints?': 'Keep it short' } });
      await pending;
      const reply = routed ? Object.getOwnPropertySymbols(routed).map(key => (routed as unknown as Record<symbol, unknown>)[key]).find(Boolean) as { origin?: import('@cindy/maker-core').SendOrigin } | undefined : undefined;
      expect(reply?.origin).toBeDefined();
      expect(isOwnerChannelQuestionAnswer(reply?.origin)).toBe(owner);
    } finally { vi.useRealTimers(); }
  });

  it.each(['async', 'blocking'] as const)('routes %s Telegram questions through the shared App answer gate', async mode => {
    vi.useFakeTimers();
    try {
      const session = makeInteractiveSession('sess-new');
      let answer!: (decision: import('@cindy/maker-core').InteractionDecision) => void;
      installDesktopInteractionHandler(session, () => new Promise(resolve => { answer = resolve; }), undefined, (_id, decision) => answer(decision));
      fakeMaker.createSession.mockResolvedValueOnce(session);
      const onQuestion = vi.fn(async (_question: InteractionRequest, _controls: import('../../maker-ipc/interactionRouter').QuestionControls) => undefined);
      const onInteraction = vi.fn();
      const onInteractionCancel = vi.fn();
      const run = createMakerHookSessionRunner({ log }).run(baseReq({
        source: { im: 'telegram', userText: 'Choose a format' },
        onQuestion, onInteraction, onInteractionCancel,
      }));
      await vi.advanceTimersByTimeAsync(0);
      const pending = h.interactionListeners.get('sess-new')!({
        kind: 'ask_user_question', requestId: 'async-hook', ...(mode === 'async' ? { delivery: 'async' as const } : {}),
        questions: [{ question: 'Any constraints?' }],
      });
      expect(onQuestion).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'async-hook' }),
        expect.objectContaining({ answer: expect.any(Function), settled: expect.any(Promise) }));
      expect(onInteraction).not.toHaveBeenCalled();
      if (mode === 'async') { h.eventCbs.get('sess-new')!({ type: 'done', data: null }); await run; }
      expect(onInteractionCancel).not.toHaveBeenCalled();
      const controls = onQuestion.mock.calls[0][1];
      controls.answer({ kind: 'ask_user_question', answers: { 'Any constraints?': 'Keep it short' } });
      await expect(pending).resolves.toMatchObject({ answers: { 'Any constraints?': 'Keep it short' } });
      if (mode === 'blocking') { h.eventCbs.get('sess-new')!({ type: 'done', data: null }); await run; }
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['permission', { kind: 'permission', requestId: 'int-permission', toolName: 'Bash', input: { command: 'rm -rf build' } },
      { kind: 'permission', behavior: 'allow' }],
    ['question', { kind: 'ask_user_question', requestId: 'int-question', questions: [{ question: '改哪张地图?', options: [{ label: '沙漠' }] }] },
      { kind: 'ask_user_question', answers: { '改哪张地图?': '沙漠' } }],
    ['plan', { kind: 'plan_review', requestId: 'int-plan', plan: '先改地图, 再试玩' },
      { kind: 'plan_review', behavior: 'allow' }],
  ] as const)('TapTap 任务的 %s 只在电脑上等本人处理, 不走渠道卡片也不会超时代答', async (_name, request, decision) => {
    vi.useFakeTimers();
    try {
      const session = makeInteractiveSession('sess-new');
      const shown = vi.fn();
      let answer!: (value: import('@cindy/maker-core').InteractionDecision) => void;
      installDesktopInteractionHandler(session, (req) => {
        shown(req);
        return new Promise(resolve => { answer = resolve; });
      }, undefined, (_id, value) => answer(value));
      fakeMaker.createSession.mockResolvedValueOnce(session);
      const onInteraction = vi.fn();
      const onInteractionCancel = vi.fn();
      const onQuestion = vi.fn(async () => undefined);
      const run = createMakerHookSessionRunner({ log }).run(baseReq({
        source: { im: 'taptap', channelName: '帖子 321', userText: '改地图' },
        onInteraction, onInteractionCancel, onQuestion,
      }));
      await vi.advanceTimersByTimeAsync(0);
      const settled = vi.fn();
      const pending = h.interactionListeners.get('sess-new')!(request);
      void pending.then(settled);
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
      expect(shown).toHaveBeenCalledOnce();
      expect(shown).toHaveBeenCalledWith(expect.objectContaining({ kind: request.kind, requestId: request.requestId }));
      expect(settled).not.toHaveBeenCalled();
      answer(decision as import('@cindy/maker-core').InteractionDecision);
      await expect(pending).resolves.toMatchObject(decision);
      expect(onInteraction).not.toHaveBeenCalled();
      expect(onInteractionCancel).not.toHaveBeenCalled();
      expect(onQuestion).not.toHaveBeenCalled();
      h.eventCbs.get('sess-new')!({ type: 'done', data: null });
      expect((await run).status).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('等授权期间过程区挂一行状态, 决策回流后摘掉', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeInteractiveSession(opts.id ?? 'sess-x'),
      );
      const emitted: string[] = [];
      const cards: Array<{ interactionId: string }> = [];
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(
        baseReq({
          onProgress: (t: string) => emitted.push(t),
          onInteraction: (card: { interactionId: string }) => void cards.push(card),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);

      const listener = h.interactionListeners.get('sess-new')!;
      const decisionPromise = listener({
        kind: 'ask_user_question',
        requestId: 'int-notice',
        questions: [{ question: '继续吗?', options: [{ label: '继续' }] }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(cards).toHaveLength(1);
      expect(emitted.at(-1)).toContain('等待回答');
      expect(emitted.at(-1)).not.toContain('等待授权');

      const { resolveHookInteraction } = await import('../interactions.js');
      expect(resolveHookInteraction('int-notice', 'ask:0')).toBe(true);
      await decisionPromise;
      h.eventCbs.get('sess-new')!({
        type: 'tool_use',
        data: { toolUseId: 'after-1', toolName: 'Read', input: { file_path: '/tmp/a.ts' } },
      });
      await vi.advanceTimersByTimeAsync(1500);
      expect(emitted.at(-1)).toContain('读取 a.ts');
      expect(emitted.at(-1)).not.toContain('等待授权');

      h.eventCbs.get('sess-new')!({ type: 'done', data: null });
      await p;
    } finally {
      vi.useRealTimers();
    }
  });

  it('过程区状态行按交互类型分: 授权/问答/计划审阅各自措辞', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      for (const [request, expected] of [
        [
          {
            kind: 'permission' as const,
            requestId: 'int-perm',
            toolName: 'file_change',
            input: {},
          },
          '等待授权',
        ],
        [
          {
            kind: 'plan_review' as const,
            requestId: 'int-plan',
            plan: '第一步…',
          },
          '等待审阅',
        ],
      ] as const) {
        fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
          makeInteractiveSession(opts.id ?? 'sess-x'),
        );
        const emitted: string[] = [];
        const runner = createMakerHookSessionRunner({ log });
        const p = runner.run(
          baseReq({
            onProgress: (t: string) => emitted.push(t),
            onInteraction: () => {},
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(0);
        const listener = h.interactionListeners.get('sess-new')!;
        void listener(request as never);
        await vi.advanceTimersByTimeAsync(0);
        expect(emitted.at(-1)).toContain(expected);
        h.eventCbs.get('sess-new')!({ type: 'done', data: null });
        await p.catch(() => undefined);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('待决交互期间的正常进展事件不得抹掉等待提示', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeInteractiveSession(opts.id ?? 'sess-x'),
      );
      const emitted: string[] = [];
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(
        baseReq({
          onProgress: (t: string) => emitted.push(t),
          onInteraction: () => {},
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);

      const listener = h.interactionListeners.get('sess-new')!;
      const pending = listener({
        kind: 'permission',
        requestId: 'int-progress',
        toolName: 'file_change',
        input: {},
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(emitted.at(-1)).toContain('等待授权');

      const emit = h.eventCbs.get('sess-new')!;
      emit({ type: 'thinking', data: { blockId: 'b1', text: '再查一处引用' } });
      await vi.advanceTimersByTimeAsync(1500);
      expect(emitted.at(-1)).toContain('等待授权');

      emit({
        type: 'tool_use',
        data: { toolUseId: 'bg-1', toolName: 'Read', input: { file_path: '/tmp/bg.ts' } },
      });
      await vi.advanceTimersByTimeAsync(1500);
      expect(emitted.at(-1)).toContain('读取 bg.ts');
      expect(emitted.at(-1)).toContain('等待授权');

      emit({ type: 'text', data: { text: '我先读了这个文件' } });
      await vi.advanceTimersByTimeAsync(1500);
      expect(emitted.at(-1)).toContain('等待授权');

      const { resolveHookInteraction } = await import('../interactions.js');
      expect(resolveHookInteraction('int-progress', 'perm:allow')).toBe(true);
      await pending;
      emit({
        type: 'tool_use',
        data: { toolUseId: 'bg-2', toolName: 'Read', input: { file_path: '/tmp/after.ts' } },
      });
      await vi.advanceTimersByTimeAsync(1500);
      expect(emitted.at(-1)).toContain('读取 after.ts');
      expect(emitted.at(-1)).not.toContain('等待授权');

      emit({ type: 'done', data: null });
      await p;
    } finally {
      vi.useRealTimers();
    }
  });

  it('并发交互: 其中一个收口不摘掉状态行, 最后一个结束才摘', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeInteractiveSession(opts.id ?? 'sess-x'),
      );
      const emitted: string[] = [];
      const runner = createMakerHookSessionRunner({ log });
      const p = runner.run(
        baseReq({
          onProgress: (t: string) => emitted.push(t),
          onInteraction: () => {},
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);

      const listener = h.interactionListeners.get('sess-new')!;
      const first = listener({
        kind: 'permission',
        requestId: 'int-par-1',
        toolName: 'file_change',
        input: {},
      });
      const second = listener({
        kind: 'ask_user_question',
        requestId: 'int-par-2',
        questions: [{ question: '继续吗?', options: [{ label: '继续' }] }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(emitted.at(-1)).toContain('等待回答');

      const { resolveHookInteraction } = await import('../interactions.js');
      expect(resolveHookInteraction('int-par-2', 'ask:0')).toBe(true);
      await second;
      await vi.advanceTimersByTimeAsync(1500);
      expect(emitted.at(-1)).toContain('等待授权');

      expect(resolveHookInteraction('int-par-1', 'perm:allow')).toBe(true);
      await first;
      h.eventCbs.get('sess-new')!({
        type: 'tool_use',
        data: { toolUseId: 'after-par', toolName: 'Read', input: { file_path: '/tmp/b.ts' } },
      });
      await vi.advanceTimersByTimeAsync(1500);
      expect(emitted.at(-1)).toContain('读取 b.ts');
      expect(emitted.at(-1)).not.toContain('等待');

      h.eventCbs.get('sess-new')!({ type: 'done', data: null });
      await p;
    } finally {
      vi.useRealTimers();
    }
  });

  it('并发交互的 notice 回退不是新消息边界，不折叠期间的 assistant 正文', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
        makeInteractiveSession(opts.id ?? 'sess-x'),
      );
      const runner = createMakerHookSessionRunner({ log });
      const pendingRun = runner.run(
        baseReq({
          onProgress: () => {},
          onInteraction: () => {},
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);

      const listener = h.interactionListeners.get('sess-new')!;
      const first = listener({
        kind: 'permission',
        requestId: 'int-boundary-1',
        toolName: 'file_change',
        input: {},
      });
      const second = listener({
        kind: 'ask_user_question',
        requestId: 'int-boundary-2',
        questions: [{ question: '继续吗?', options: [{ label: '继续' }] }],
      });
      await vi.advanceTimersByTimeAsync(0);

      const emit = h.eventCbs.get('sess-new')!;
      emit({ type: 'text', data: { text: '并行分支 A 已给出结果。', isFinal: true } });

      const { resolveHookInteraction } = await import('../interactions.js');
      expect(resolveHookInteraction('int-boundary-2', 'ask:0')).toBe(true);
      await second;
      emit({ type: 'text', data: { text: '并行分支 B 继续补充。', isFinal: true } });

      expect(resolveHookInteraction('int-boundary-1', 'perm:allow')).toBe(true);
      await first;
      emit({ type: 'done', data: null });

      const outcome = await pendingRun;
      expect(outcome.finalText).toBe(
        '并行分支 A 已给出结果。\n\n并行分支 B 继续补充。',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('ask 请求 -> 中央 Router 发卡 -> 按钮决策回流 resolve; 收口后释放 route', async () => {
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeInteractiveSession(opts.id ?? 'sess-x'),
    );
    const cards: Array<{ interactionId: string; title: string; buttons: Array<{ id: string }> }> =
      [];
    const cancels: Array<{ interactionId: string; reason: string }> = [];
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(
      baseReq({
        onInteraction: (card: {
          interactionId: string;
          title: string;
          buttons: Array<{ id: string }>;
        }) => void cards.push(card),
        onInteractionCancel: (interactionId: string, reason: string) =>
          void cancels.push({ interactionId, reason }),
      }),
    );
    await new Promise((r) => setTimeout(r, 0));

    const listener = h.interactionListeners.get('sess-new')!;
    expect(listener).toBeTypeOf('function');

    const decisionPromise = listener({
      kind: 'ask_user_question',
      requestId: 'int-9',
      questions: [{ question: '继续重构吗?', options: [{ label: '继续' }, { label: '先停' }] }],
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(cards).toHaveLength(1);
    expect(cards[0].interactionId).toBe('int-9');
    expect(cards[0].buttons.map((b) => b.id)).toEqual(['ask:0', 'ask:1']);

    const { resolveHookInteraction } = await import('../interactions.js');
    expect(resolveHookInteraction('int-9', 'ask:1')).toBe(true);
    await expect(decisionPromise).resolves.toEqual({
      kind: 'ask_user_question',
      answers: { '继续重构吗?': '先停' },
    });

    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    const outcome = await p;
    expect(outcome.status).toBe('ok');
    expect(cancels).toHaveLength(0);
    expect(h.installDesktopInteractionListener).not.toHaveBeenCalled();
  });

  it('permission 请求出三按钮卡, 按钮回流 resolve(允许一次)', async () => {
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeInteractiveSession(opts.id ?? 'sess-x'),
    );
    const cards: Array<{ interactionId: string; kind: string; buttons: Array<{ id: string }> }> =
      [];
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(
      baseReq({
        onInteraction: (card: {
          interactionId: string;
          kind: string;
          buttons: Array<{ id: string }>;
        }) => void cards.push(card),
      }),
    );
    await new Promise((r) => setTimeout(r, 0));

    const listener = h.interactionListeners.get('sess-new')!;
    const decisionPromise = listener({
      kind: 'permission',
      requestId: 'int-p',
      toolName: 'Bash',
      input: { command: 'rm -rf dist' },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(cards).toHaveLength(1);
    expect(cards[0].kind).toBe('permission');
    expect(cards[0].buttons.map((b) => b.id)).toEqual(['perm:allow', 'perm:always', 'perm:deny']);

    const { resolveHookInteraction } = await import('../interactions.js');
    expect(resolveHookInteraction('int-p', 'perm:allow')).toBe(true);
    await expect(decisionPromise).resolves.toEqual({ kind: 'permission', behavior: 'allow' });

    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    await p;
  });

  it('permission 未决时 turn 收口: 按默认拒绝收口并发 cancel', async () => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeInteractiveSession(opts.id ?? 'sess-x'),
    );
    const cancels: Array<{ interactionId: string; reason: string }> = [];
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(
      baseReq({
        onInteraction: () => undefined,
        onInteractionCancel: (interactionId: string, reason: string) =>
          void cancels.push({ interactionId, reason }),
      }),
    );
    await new Promise((r) => setTimeout(r, 0));

    const listener = h.interactionListeners.get('sess-new')!;
    const decisionPromise = listener({
      kind: 'permission',
      requestId: 'int-pd',
      toolName: 'Bash',
      input: {},
    });
    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    await p;
    await expect(decisionPromise).resolves.toEqual({
      kind: 'permission',
      behavior: 'deny',
      reason: 'hook_turn_terminal',
    });
    expect(cancels).toEqual([{ interactionId: 'int-pd', reason: expect.stringContaining('来源：') }]);
    expect(cancels[0].reason).toContain('Bash');
    expect(cancels[0].reason).toContain('已失效');
  });

  it('turn 收口时未决交互按默认自决并发 cancel(改写 server 卡片)', async () => {
    setMainLocale('zh-CN');
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) =>
      makeInteractiveSession(opts.id ?? 'sess-x'),
    );
    const cancels: Array<{ interactionId: string; reason: string }> = [];
    const runner = createMakerHookSessionRunner({ log });
    const p = runner.run(
      baseReq({
        onInteraction: () => undefined,
        onInteractionCancel: (interactionId: string, reason: string) =>
          void cancels.push({ interactionId, reason }),
      }),
    );
    await new Promise((r) => setTimeout(r, 0));

    const listener = h.interactionListeners.get('sess-new')!;
    const decisionPromise = listener({
      kind: 'ask_user_question',
      requestId: 'int-z',
      questions: [{ question: 'q?', options: [{ label: 'a' }] }],
    });

    h.eventCbs.get('sess-new')!({ type: 'done', data: null });
    const outcome = await p;
    expect(outcome.status).toBe('ok');
    await expect(decisionPromise).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
    expect(cancels).toEqual([{ interactionId: 'int-z', reason: '任务已结束，此交互已失效' }]);
  });
});

describe('permissionMode 落 createSession', () => {
  it('新建: 用 defaults 合成的权限档建会话', async () => {
    h.resolvedConfig.permissionMode = 'ask';
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));
    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: 'ask' }),
    );
  });

  it('复用/接管: session meta 的权限档权威, options 不覆盖', async () => {
    fakeMaker.getSessionMeta.mockImplementationOnce(async () => ({
      workDir: 'D:/repo',
      model: 'meta-model',
      sdkSessionId: 'sdk-1',
      agentKind: 'claude-code' as const,
      permissionMode: 'ask' as const,
      agentDeviceId: undefined,
    }));
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({ sessionId: 'sess-old', isNew: false, permissionMode: 'bypassPermissions' }),
    );
    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: 'ask' }),
    );
  });

  it('chat 伪目录新建: workspaceKind=dialogue 透传给 createSession', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({ workspaceKind: 'dialogue' as const }));
    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceKind: 'dialogue' }),
    );
    const outcome2 = await runner.run(baseReq({ sessionId: 'sess-new-2' }));
    expect(outcome2.status).toBe('ok');
    const lastCall = fakeMaker.createSession.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect('workspaceKind' in lastCall).toBe(false);
  });

  it('复用/接管: meta 未记录权限档时按历史默认 bypass', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({ sessionId: 'sess-old', isNew: false }));
    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: 'bypassPermissions' }),
    );
  });
});

describe('providerId(来源/供应商)贯通 —— issue #854 回归', () => {
  it.each([false, true])('rejects peer permission fallback before creating a task (createOnly=%s)', async (createOnly) => {
    h.useActualDefaults = true;
    h.getWorkspaceProviderSource.mockReturnValue('owner-provider');
    h.agentDeviceId = 'share:owner';
    h.readRemoteRoute.mockResolvedValue({ model: catalogModel('test-model') });
    h.readRemotePermissionModes.mockResolvedValue(['bypassPermissions', 'unknown-mode']);
    h.getWorkspacePref.mockReturnValue({
      workspace: 'chat', agentKind: 'claude-code', model: 'test-model', effort: null, permissionMode: 'ask',
    });
    await expect(createMakerHookSessionRunner({ log }).run(baseReq({
      workspaceAlias: 'chat', source: { im: 'telegram' }, createOnly,
    }))).rejects.toThrow('Selected permission mode is unavailable');
    expect(fakeMaker.createSession).not.toHaveBeenCalled();
    expect(h.createSessionRow).not.toHaveBeenCalled();
  });

  it.each(['ask', 'plan', 'auto', 'acceptEdits', 'default', 'bypassPermissions'])('preserves explicit %s despite peer ordering', async (permissionMode) => {
    h.useActualDefaults = true;
    h.getWorkspaceProviderSource.mockReturnValue('owner-provider');
    h.agentDeviceId = 'share:owner';
    h.readRemoteRoute.mockResolvedValue({ model: catalogModel('test-model') });
    h.readRemotePermissionModes.mockResolvedValue(['bypassPermissions', permissionMode]);
    h.isWorkspacePrefsMigrated.mockReturnValue(false);
    const outcome = await createMakerHookSessionRunner({ log }).run(baseReq({
      workspaceAlias: 'chat', source: { im: 'slack' }, permissionMode,
    }));
    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({ permissionMode }));
  });

  it('rejects an unknown explicit mode even if the peer advertises it', async () => {
    h.useActualDefaults = true;
    h.getWorkspaceProviderSource.mockReturnValue('owner-provider');
    h.agentDeviceId = 'share:owner';
    h.readRemoteRoute.mockResolvedValue({ model: catalogModel('test-model') });
    h.readRemotePermissionModes.mockResolvedValue(['peer-full-mode']);
    h.isWorkspacePrefsMigrated.mockReturnValue(false);
    await expect(createMakerHookSessionRunner({ log }).run(baseReq({
      workspaceAlias: 'chat', source: { im: 'x' }, permissionMode: 'peer-full-mode',
    }))).rejects.toThrow('Selected permission mode is unavailable');
    expect(fakeMaker.createSession).not.toHaveBeenCalled();
    expect(h.createSessionRow).not.toHaveBeenCalled();
  });

  it('uses the execution host permission modes when the local engine is unavailable', async () => {
    h.useActualDefaults = true;
    h.getWorkspaceProviderSource.mockReturnValue('owner-provider');
    h.agentDeviceId = 'share:owner';
    h.readRemoteRoute.mockResolvedValue({ model: catalogModel('test-model') });
    h.isWorkspacePrefsMigrated.mockReturnValue(false);
    const outcome = await createMakerHookSessionRunner({ log }).run(baseReq({
      workspaceAlias: 'chat', source: { im: 'telegram' }, permissionMode: 'ask',
    }));
    expect(outcome.status).toBe('ok');
    expect(h.readRemotePermissionModes).toHaveBeenCalledWith('share:owner', 'claude-code');
    expect(fakeMaker.getCapabilities).not.toHaveBeenCalled();
    expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'ask' }));
  });

  it('persists the shared execution location for /new without starting an agent', async () => {
    h.getWorkspaceProviderSource.mockReturnValue('owner-provider');
    h.agentDeviceId = 'share:owner';
    h.readRemoteRoute.mockResolvedValue({ model: catalogModel('test-model') });
    const outcome = await createMakerHookSessionRunner({ log }).run(baseReq({
      workspaceAlias: 'chat', source: { im: 'telegram' }, createOnly: true,
    }));
    expect(outcome.status).toBe('ok');
    expect(h.createSessionRow).toHaveBeenCalledWith(expect.objectContaining({
      agentDeviceId: 'share:owner', model: 'test-model',
    }));
    expect(h.setSessionProviderIdInDb).toHaveBeenCalledWith('sess-new', 'owner-provider');
    expect(fakeMaker.createSession).not.toHaveBeenCalled();
  });

  it('rejects an unavailable shared workspace route without trying a local provider', async () => {
    h.getWorkspaceProviderSource.mockReturnValue('owner-provider');
    h.agentDeviceId = 'share:owner';
    h.readRemoteRoute.mockRejectedValue(new Error('Share paused'));
    await expect(createMakerHookSessionRunner({ log }).run(baseReq({
      workspaceAlias: 'chat', source: { im: 'telegram' },
    }))).rejects.toThrow('Share paused');
    expect(fakeMaker.createSession).not.toHaveBeenCalled();
    expect(h.createSessionRow).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks a new hook fallback to the sole excluded account (createOnly=%s)', async createOnly => {
    h.useActualDefaults = true;
    h.isWorkspacePrefsMigrated.mockReturnValue(false);
    h.readImDefaultSettings.mockReturnValue({
      ...IM_DEFAULT_SETTINGS, modelGroup: 'coding', agentKind: 'codex',
      agents: { ...IM_DEFAULT_SETTINGS.agents, codex: { model: 'local-codex', providerId: 'openai', effort: '' } },
    });
    h.listProviders.mockResolvedValue([connectedProvider('openai', [catalogModel('local-codex')], 'codex')]);
    const bridge = {
      resolve: vi.fn(),
      prepare: vi.fn().mockResolvedValue({
        token: 'fixture', unavailable: {
          outcome: 'unavailable', groupName: 'Coding', trace: [],
          creditsExcludedSources: [{ providerId: 'openai', accountId: 'default', soleAccount: true }],
        },
      }),
      retrySharedAcp: vi.fn(), discard: vi.fn(),
      attach: vi.fn(), dispatched: vi.fn(),
    };
    registerModelGroupStartBridge(bridge);
    try {
      await expect(createMakerHookSessionRunner({ log }).run(baseReq({
        createOnly, source: { im: 'telegram' },
      }))).rejects.toThrow('hook session route unavailable:');
      expect(bridge.prepare).toHaveBeenCalled();
      expect(h.createSessionRow).not.toHaveBeenCalled();
      expect(fakeMaker.createSession).not.toHaveBeenCalled();
    } finally {
      registerModelGroupStartBridge(null);
    }
  });

  it('keeps the hook fallback to a different provider when credits are excluded', async () => {
    h.useActualDefaults = true;
    h.isWorkspacePrefsMigrated.mockReturnValue(false);
    h.readImDefaultSettings.mockReturnValue({
      ...IM_DEFAULT_SETTINGS, modelGroup: 'coding', agentKind: 'codex',
      agents: { ...IM_DEFAULT_SETTINGS.agents, codex: { model: 'other-codex', providerId: 'different', effort: '' } },
    });
    h.listProviders.mockResolvedValue([connectedProvider('different', [catalogModel('other-codex')], 'codex')]);
    const bridge = {
      resolve: vi.fn(),
      prepare: vi.fn().mockResolvedValue({
        token: 'fixture', unavailable: {
          outcome: 'unavailable', groupName: 'Coding', trace: [],
          creditsExcludedSources: [{ providerId: 'openai', accountId: 'default', soleAccount: true }],
        },
      }),
      retrySharedAcp: vi.fn(), discard: vi.fn(),
      attach: vi.fn(), dispatched: vi.fn(),
    };
    registerModelGroupStartBridge(bridge);
    try {
      const result = await createMakerHookSessionRunner({ log }).run(baseReq({
        createOnly: true, source: { im: 'telegram' },
      }));
      expect(result.status).toBe('ok');
      expect(h.setSessionProviderIdInDb).toHaveBeenCalledWith('sess-new', 'different');
    } finally {
      registerModelGroupStartBridge(null);
    }
  });

  it.each([false, true])('hard-stops new hook task creation when the selected smart route hits belowReserve (createOnly=%s)', async createOnly => {
    h.useActualDefaults = true;
    h.isWorkspacePrefsMigrated.mockReturnValue(false);
    h.readImDefaultSettings.mockReturnValue({
      ...IM_DEFAULT_SETTINGS, modelGroup: 'coding', agentKind: 'codex',
      agents: { ...IM_DEFAULT_SETTINGS.agents, codex: { model: 'other-codex', providerId: 'different', effort: '' } },
    });
    h.listProviders.mockResolvedValue([connectedProvider('different', [catalogModel('other-codex')], 'codex')]);
    const bridge = {
      resolve: vi.fn(),
      prepare: vi.fn().mockResolvedValue({
        token: 'fixture', unavailable: {
          outcome: 'unavailable', groupName: 'Coding', trace: [{
            agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'local-codex',
            modelName: 'Local Codex', sourceName: 'OpenAI', state: 'skipped', why: 'belowReserve', reservePercent: 10, quota: null,
          }],
        },
      }),
      retrySharedAcp: vi.fn(), discard: vi.fn(),
      attach: vi.fn(), dispatched: vi.fn(),
    };
    registerModelGroupStartBridge(bridge);
    try {
      await expect(createMakerHookSessionRunner({ log }).run(baseReq({
        createOnly, source: { im: 'telegram' },
      }))).rejects.toThrow('hook session route unavailable:');
      expect(h.createSessionRow).not.toHaveBeenCalled();
      expect(fakeMaker.createSession).not.toHaveBeenCalled();
    } finally {
      registerModelGroupStartBridge(null);
    }
  });

  it('narrows unsupported local permissionMode and rejects unsupported remote permissionMode when routed via modelGroup', async () => {
    h.isWorkspacePrefsMigrated.mockReturnValue(false);
    h.readImDefaultSettings.mockReturnValue({
      ...IM_DEFAULT_SETTINGS,
      modelGroup: 'coding',
    });
    const bridge = {
      resolve: vi.fn(),
      prepare: vi.fn(),
      retrySharedAcp: vi.fn(), discard: vi.fn(),
      attach: vi.fn(),
      dispatched: vi.fn(),
    };
    registerModelGroupStartBridge(bridge);
    try {
      bridge.prepare.mockResolvedValueOnce({
        token: 'tok-local',
        route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5' },
      });
      const localOutcome = await createMakerHookSessionRunner({ log }).run(baseReq({
        workspaceAlias: 'chat', source: { im: 'slack' }, permissionMode: 'acceptEdits',
      }));
      expect(localOutcome.status).toBe('ok');
      expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({
        agentKind: 'codex',
        permissionMode: 'ask',
      }));

      fakeMaker.createSession.mockClear();
      h.createSessionRow.mockClear();
      h.readRemotePermissionModes.mockResolvedValueOnce(['ask', 'bypassPermissions']);
      bridge.prepare.mockResolvedValueOnce({
        token: 'tok-remote',
        route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', agentDeviceId: 'share:owner' },
      });
      await expect(createMakerHookSessionRunner({ log }).run(baseReq({
        workspaceAlias: 'chat', source: { im: 'slack' }, permissionMode: 'acceptEdits',
      }))).rejects.toThrow('Selected permission mode is unavailable');
      expect(fakeMaker.createSession).not.toHaveBeenCalled();
      expect(h.createSessionRow).not.toHaveBeenCalled();
    } finally {
      registerModelGroupStartBridge(null);
    }
  });

  it('restores the shared execution location from a cold task', async () => {
    fakeMaker.getSessionMeta.mockResolvedValueOnce({
      workDir: 'D:/repo', model: 'test-model', sdkSessionId: 'sdk-1',
      agentKind: 'claude-code', agentDeviceId: 'share:owner',
      permissionMode: undefined,
    });
    const outcome = await createMakerHookSessionRunner({ log }).run(baseReq({
      sessionId: 'sess-old', isNew: false,
    }));
    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      agentDeviceId: 'share:owner', resumeSessionId: 'sdk-1',
    }));
  });

  it('starts a workspace task on its shared provider, without a local provider', async () => {
    h.getWorkspaceProviderSource.mockReturnValue('owner-provider');
    h.agentDeviceId = 'share:owner';
    h.readRemoteRoute.mockResolvedValue({ model: catalogModel('test-model') });
    const outcome = await createMakerHookSessionRunner({ log }).run(baseReq({ workspaceAlias: 'chat', source: { im: 'telegram' } }));
    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      agentDeviceId: 'share:owner', providerId: 'owner-provider', model: 'test-model',
    }));
  });
  it('新建: 草稿默认来源经校验后传 createSession + 注入运行时 store + 广播前落库', async () => {
    h.resolvedConfig.providerId = 'xd';
    h.listProviders.mockResolvedValueOnce([connectedProvider('xd', [catalogModel('test-model')])]);
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));

    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'xd' }),
    );
    expect(h.setSessionProvider).toHaveBeenCalledWith('sess-new', 'xd');
    const providerDbIdx = h.calls.indexOf('providerDb:sess-new:xd');
    const createdIdx = h.calls.indexOf('created:sess-new');
    expect(providerDbIdx).toBeGreaterThanOrEqual(0);
    expect(providerDbIdx).toBeLessThan(createdIdx);
  });

  it('新建: 显式来源失效时不把同名模型交给另一个已连接账号', async () => {
    h.resolvedConfig.providerId = 'gone-provider';
    h.listProviders.mockResolvedValueOnce([connectedProvider('xd', [catalogModel('test-model')])]);
    const runner = createMakerHookSessionRunner({ log });
    await expect(runner.run(baseReq({}))).rejects.toThrow('selected provider "gone-provider"');
    expect(fakeMaker.createSession).not.toHaveBeenCalled();
    expect(h.setSessionProvider).not.toHaveBeenCalled();
    expect(h.setSessionProviderIdInDb).not.toHaveBeenCalled();
  });

  it('新建: 默认仍是不可用 Opus 时,从唯一已连接 OpenAI 来源选可用模型并落具体 providerId', async () => {
    h.useActualDefaults = true;
    h.readImDefaultSettings.mockReturnValue({
      agentKind: 'claude-code',
      agents: {
        'claude-code': { providerId: null, model: 'claude-opus-4-8', effort: 'high' },
        codex: { providerId: null, model: 'gpt-5.6', effort: 'high' },
      },
    });
    h.listProviders.mockResolvedValueOnce([
      connectedProvider('openai', [catalogModel('chatgpt/gpt-5.6-sol', 'GPT-5.6')]),
    ]);
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));

    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'claude-code',
        model: 'chatgpt/gpt-5.6-sol',
        providerId: 'openai',
      }),
    );
    expect(h.setSessionProvider).toHaveBeenCalledWith('sess-new', 'openai');
    expect(h.setSessionProviderIdInDb).toHaveBeenCalledWith('sess-new', 'openai');
    expect(h.listProviders).toHaveBeenCalledTimes(1);
  });

  describe('目录来源残留 —— issue #5912 回归', () => {
    const xChatReq = () =>
      baseReq({ source: { im: 'x' }, workspaceAlias: 'chat', workspaceKind: 'dialogue' as const });
    const inheritedPref = {
      workspace: 'chat',
      model: null,
      effort: null,
      agentKind: null,
      permissionMode: null,
      teamId: null,
    };
    const providersWithOpenAi = (openAi: Partial<ProviderView> = {}) => [
      connectedProvider('xd', [catalogModel('test-model')]),
      { ...connectedProvider('openai', [catalogModel('gpt-test')], 'codex'), ...openAi },
    ];

    it('目录模型为空、继承默认时: 账号可用但不提供该模型的残留来源被忽略, 按默认来源建任务', async () => {
      h.getWorkspaceProviderSource.mockReturnValue('openai');
      h.getWorkspacePref.mockReturnValue(inheritedPref);
      h.listProviders.mockResolvedValueOnce(providersWithOpenAi());
      const runner = createMakerHookSessionRunner({ log });
      const outcome = await runner.run(xChatReq());

      expect(outcome.status).toBe('ok');
      expect(h.getWorkspaceProviderSource).toHaveBeenCalledWith('shared', null, 'chat');
      expect(fakeMaker.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'test-model', providerId: 'xd' }),
      );
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('hook workspace provider source ignored: provider=openai'),
      );
    });

    it('残留来源能提供继承模型时照常使用, 不被换掉', async () => {
      h.getWorkspaceProviderSource.mockReturnValue('sub');
      h.getWorkspacePref.mockReturnValue(inheritedPref);
      h.listProviders.mockResolvedValueOnce([
        connectedProvider('xd', [catalogModel('test-model')]),
        connectedProvider('sub', [catalogModel('test-model')]),
      ]);
      const runner = createMakerHookSessionRunner({ log });
      const outcome = await runner.run(xChatReq());

      expect(outcome.status).toBe('ok');
      expect(fakeMaker.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'sub' }),
      );
    });

    it('目录显式选了模型时, 来源不匹配仍拒绝并给出重新选模型指引', async () => {
      setMainLocale('zh-CN');
      h.getWorkspaceProviderSource.mockReturnValue('openai');
      h.getWorkspacePref.mockReturnValue({ ...inheritedPref, agentKind: 'claude-code', model: 'test-model' });
      h.listProviders.mockResolvedValueOnce(providersWithOpenAi());
      const runner = createMakerHookSessionRunner({ log });

      await expect(runner.run(xChatReq())).rejects.toThrow(
        /selected provider "openai" cannot serve model "test-model".*重新选择模型/,
      );
      expect(fakeMaker.createSession).not.toHaveBeenCalled();
    });

    it('残留来源提供该模型但已停用时不换账号, 仍拒绝', async () => {
      h.getWorkspaceProviderSource.mockReturnValue('sub');
      h.getWorkspacePref.mockReturnValue(inheritedPref);
      h.listProviders.mockResolvedValueOnce([
        connectedProvider('xd', [catalogModel('test-model')]),
        connectedProvider('sub', [{ ...catalogModel('test-model'), disabled: true }]),
      ]);
      const runner = createMakerHookSessionRunner({ log });

      await expect(runner.run(xChatReq())).rejects.toThrow('selected provider "sub"');
      expect(fakeMaker.createSession).not.toHaveBeenCalled();
    });

    it('残留来源账号已断开时不换账号, 仍拒绝', async () => {
      h.getWorkspaceProviderSource.mockReturnValue('openai');
      h.getWorkspacePref.mockReturnValue(inheritedPref);
      h.listProviders.mockResolvedValueOnce(providersWithOpenAi({ connected: false }));
      const runner = createMakerHookSessionRunner({ log });

      await expect(runner.run(xChatReq())).rejects.toThrow('selected provider "openai"');
      expect(fakeMaker.createSession).not.toHaveBeenCalled();
    });
  });

  it('官方 Telegram 新会话读取 global 默认设置，不与个人 Bot 的 telegram scope 混用', async () => {
    h.useActualDefaults = true;
    h.readImDefaultSettings.mockReturnValue({
      agentKind: 'claude-code',
      agents: {
        'claude-code': { providerId: null, model: 'test-model', effort: 'high' },
        codex: { providerId: null, model: 'gpt-5.6', effort: 'high' },
      },
    });
    h.listProviders.mockResolvedValueOnce([connectedProvider('xd', [catalogModel('test-model')])]);
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({ source: { im: 'telegram', userText: 'hello' } }),
    );

    expect(outcome.status).toBe('ok');
    expect(h.readImDefaultSettings).toHaveBeenCalledWith();
  });

  it('官方 Slack 新任务读的也是 global 默认设置, 不再另读 slack 那一份', async () => {
    h.useActualDefaults = true;
    h.readImDefaultSettings.mockReturnValue({
      agentKind: 'claude-code',
      agents: {
        'claude-code': { providerId: null, model: 'test-model', effort: 'high' },
        codex: { providerId: null, model: 'gpt-5.6', effort: 'high' },
      },
    });
    h.listProviders.mockResolvedValueOnce([connectedProvider('xd', [catalogModel('test-model')])]);
    const outcome = await createMakerHookSessionRunner({ log }).run(
      baseReq({ source: { im: 'slack', userText: 'hello' } }),
    );

    expect(outcome.status).toBe('ok');
    expect(h.readImDefaultSettings).toHaveBeenCalledWith();
    expect(h.readImDefaultSettings).not.toHaveBeenCalledWith('slack');
  });

  it('新建: 当前无任何已连接来源时保持无 providerId(no-break)', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));

    expect(outcome.status).toBe('ok');
    const opts = fakeMaker.createSession.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect('providerId' in opts).toBe(false);
    expect(h.setSessionProvider).not.toHaveBeenCalled();
    expect(h.setSessionProviderIdInDb).not.toHaveBeenCalled();
  });

  it('复用/接管: sessions.provider_id 权威 -> 传 createSession + hydrate(不显式 set、不重复落库)', async () => {
    const { getSessionRowSnapshot } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshot).mockResolvedValueOnce({
      status: 'active',
      title: null,
      userSendAt: 1,
      workingDir: 'D:/repo',
      workspaceKind: 'project',
      providerId: 'xd',
    });
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({ sessionId: 'sess-old', isNew: false }));

    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'xd' }),
    );
    expect(h.hydrateSessionProvider).toHaveBeenCalledWith('sess-old', 'xd');
    expect(h.setSessionProvider).not.toHaveBeenCalled();
    expect(h.setSessionProviderIdInDb).not.toHaveBeenCalled();
    expect(h.listProviders).not.toHaveBeenCalled();
  });

  it('复用/接管: 旧会话 provider_id=NULL 时不传 providerId、hydrate(null)、不落库(no-break)', async () => {
    const { getSessionRowSnapshot } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshot).mockResolvedValueOnce({
      status: 'active',
      title: null,
      userSendAt: 1,
      workingDir: 'D:/repo',
      workspaceKind: 'project',
      providerId: null,
    });
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({ sessionId: 'sess-old', isNew: false }));

    expect(outcome.status).toBe('ok');
    const opts = fakeMaker.createSession.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect('providerId' in opts).toBe(false);
    expect(h.hydrateSessionProvider).toHaveBeenCalledWith('sess-old', null);
    expect(h.setSessionProvider).not.toHaveBeenCalled();
    expect(h.setSessionProviderIdInDb).not.toHaveBeenCalled();
    expect(h.listProviders).not.toHaveBeenCalled();
  });
});

describe('extractToolResultMediaUrls 的兜底账本回落(xdt_media_produced)', () => {
  it.each(['xdt_video_url', 'xdt_video_urls'])('collects declared %s only for X', (field) => {
    const video = `cindy-media://blobs/${'a'.repeat(64)}.mp4`;
    const payload = { [field]: field.endsWith('urls') ? [video, video, 42, '/tmp/clip.mp4'] : video };
    expect(extractToolResultMediaUrls(JSON.stringify(payload), 'x')).toEqual([video]);
    expect(extractToolResultMediaUrls(JSON.stringify(payload), 'telegram')).toEqual([]);
    expect(extractToolResultMediaUrls(JSON.stringify({ ...payload, _xdt_render_image: false }), 'x')).toEqual([]);
  });

  it('X receives generated video URLs while other channels retain image-only behavior', () => {
    const video = `cindy-media://blobs/${'a'.repeat(64)}.mp4`;
    const text = JSON.stringify({ xdt_media_produced: [video] });
    expect(extractToolResultMediaUrls(text, 'x')).toEqual([video]);
    expect(extractToolResultMediaUrls(text, 'telegram')).toEqual([]);
  });

  const IMG = `cindy-media://blobs/${'d'.repeat(64)}.png`;
  const MP3 = `cindy-media://blobs/${'e'.repeat(64)}.mp3`;

  it('意识未声明媒体字段时,从 xdt_media_produced 接走图片(过滤非图)', () => {
    const text = JSON.stringify({ ok: true, xdt_media_produced: [IMG, MP3] });
    expect(extractToolResultMediaUrls(text)).toEqual([IMG]);
  });

  it('声明字段与账本并存时合并去重', () => {
    const text = JSON.stringify({ ok: true, xdt_image_urls: [IMG], xdt_media_produced: [IMG] });
    expect(extractToolResultMediaUrls(text)).toEqual([IMG]);
  });

  it('_xdt_render_image:false 哨兵优先,全部不外发', () => {
    const text = JSON.stringify({ ok: true, xdt_media_produced: [IMG], _xdt_render_image: false });
    expect(extractToolResultMediaUrls(text)).toEqual([]);
  });
});

describe('watchContinuation: 观察桌面端续跑并回流', () => {
  function makeManualSession(id: string) {
    return {
      ...makePermissionModeFake(),
      id,
      workDir: 'D:/repo',
      onEvent(cb: (ev: { type: string; data: unknown }) => void) {
        h.eventCbs.set(id, cb);
        return () => {
          h.eventCbs.delete(id);
        };
      },
      onStatusChange(cb: (status: 'active' | 'aborting' | 'closed' | 'error') => void) {
        h.statusCbs.set(id, cb);
        return () => {
          h.statusCbs.delete(id);
        };
      },
    };
  }

  function watchReq(overrides?: Partial<Record<string, unknown>>) {
    const events: string[] = [];
    const ends: HookRunOutcome[] = [];
    const req = {
      sessionId: 'sess-live',
      workingDir: 'D:/repo',
      onClaim: () => events.push('claim'),
      onProgress: (text: string) => events.push(`progress:${text}`),
      onEnd: (o: HookRunOutcome) => {
        events.push(`end:${o.status}`);
        ends.push(o);
      },
      onAbandon: () => events.push('abandon'),
      ...overrides,
    };
    return { req, events, ends };
  }

  async function flush(times = 30): Promise<void> {
    for (let i = 0; i < times; i++) await Promise.resolve();
  }

  it.each(['deleted', 'replaced'])('keeps public text and attachments coherent when the source is %s', async (change) => {
    const source = '/private/task/shot.png';
    const firstUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    let reads = 0;
    const materialize = vi.fn(async (_id: string, text: string) => {
      const url = ++reads === 1 ? firstUrl
        : change === 'replaced' ? `cindy-media://blobs/${'b'.repeat(64)}.png` : null;
      const replacements = new Map(url ? [[source, url]] : []);
      return { text: rewriteTaskImageReferences(text, replacements), replacements, failures: url ? [] : [source] };
    });
    const snapshot = vi.spyOn(taskImages, 'materializeTaskImageTextResult').mockImplementation(materialize);
    const legacy = vi.spyOn(taskImages, 'materializeTaskImageText').mockImplementation(async (id, text) => (await materialize(id, text)).text);
    const read = vi.spyOn(fs, 'readFile').mockImplementation(async (file) =>
      Buffer.from(String(file).includes('b'.repeat(64)) ? 'replaced bytes' : 'first bytes'));
    try {
      fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
      const onEnd = vi.fn();
      createMakerHookSessionRunner({ log }).watchContinuation!(watchReq({ onEnd }).req as never);
      const emit = h.eventCbs.get('sess-live')!;
      emit({ type: 'text', data: { text: '我先检查。', isFinal: true } });
      emit({ type: 'tool_use', data: { toolName: 'Read', toolUseId: 'read-1', input: {} } });
      emit({ type: 'text', data: { text: `结果：![shot](${source})`, isFinal: true } });
      emit({ type: 'done', data: null });
      await vi.waitFor(() => expect(onEnd).toHaveBeenCalledOnce());
      const outcome = onEnd.mock.calls[0]![0];
      expect(outcome.finalText).toBe('结果：🖼️ _shot_');
      expect(outcome.attachments).toHaveLength(1);
      expect(outcome.attachments[0].dataBase64).toBe(Buffer.from('first bytes').toString('base64'));
      expect(materialize).toHaveBeenCalledOnce();
      expect(materialize.mock.calls[0][1]).toContain('我先检查。');
    } finally { snapshot.mockRestore(); legacy.mockRestore(); read.mockRestore(); }
  });

  it('imports an image referenced relative to the working directory', async () => {
    const workDir = process.cwd();
    const relative = 'resources/app-icons/cat.png';
    const absolute = path.resolve(workDir, relative);
    const url = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const importImage = vi.fn(async (source: string) => {
      expect(source).toBe(absolute);
      return url;
    });
    const materialize = (_id: string, text: string) => materializeTaskImageMarkdown(text, { importImage });
    const snapshot = vi.spyOn(taskImages, 'materializeTaskImageTextResult').mockImplementation(materialize);
    const read = vi.spyOn(fs, 'readFile').mockImplementation(async () => Buffer.from('cat bytes'));
    try {
      fakeMaker.getSession.mockReturnValueOnce({ ...makeManualSession('sess-live'), workDir });
      const onEnd = vi.fn();
      createMakerHookSessionRunner({ log }).watchContinuation!(watchReq({ onEnd }).req as never);
      const emit = h.eventCbs.get('sess-live')!;
      emit({ type: 'text', data: { text: `结果：![加载态](${relative})`, isFinal: true } });
      emit({ type: 'done', data: null });
      await vi.waitFor(() => expect(onEnd).toHaveBeenCalledOnce());
      const outcome = onEnd.mock.calls[0]![0];
      expect(importImage).toHaveBeenCalledExactlyOnceWith(absolute);
      expect(outcome.finalText).toBe('结果：🖼️ _加载态_');
      expect(outcome.attachments).toHaveLength(1);
      expect(outcome.attachments[0].dataBase64).toBe(Buffer.from('cat bytes').toString('base64'));
    } finally { snapshot.mockRestore(); read.mockRestore(); }
  });

  it('delivers a cindy-media audio link on a legacy Slack continuation without a task source', async () => {
    const url = `cindy-media://blobs/${'e'.repeat(64)}.mp3`;
    const read = vi.spyOn(fs, 'readFile').mockResolvedValue(Buffer.from('mp3 bytes'));
    const stat = vi.spyOn(fs, 'stat').mockResolvedValue({ isFile: () => true, size: 9 } as never);
    try {
      fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
      const onEnd = vi.fn();
      createMakerHookSessionRunner({ log }).watchContinuation!(watchReq({ onEnd }).req as never);
      const emit = h.eventCbs.get('sess-live')!;
      emit({ type: 'text', data: { text: `配乐：[音频](${url})`, isFinal: true } });
      emit({ type: 'done', data: null });
      await vi.waitFor(() => expect(onEnd).toHaveBeenCalledOnce());
      const outcome = onEnd.mock.calls[0]![0];
      expect(outcome.finalText).toBe('配乐：音频');
      expect(outcome.attachments).toEqual([{
        name: 'e'.repeat(64) + '.mp3',
        mimeType: 'audio/mpeg',
        dataBase64: Buffer.from('mp3 bytes').toString('base64'),
      }]);
    } finally { read.mockRestore(); stat.mockRestore(); }
  });

  it('returns the continuation process record so official final delivery keeps the plan', async () => {
    h.listMessagesForAgentHandoff.mockResolvedValueOnce([
      {
        clientId: 'plan-1',
        role: 'tool_use',
        content: { toolName: 'TaskCreate', input: { subject: '续跑任务' }, toolUseId: 'task-create-1' },
        createdAt: 1_700_000_000_000,
        agentMeta: null,
      },
      {
        clientId: 'result-1',
        role: 'tool_result',
        content: { toolUseId: 'task-create-1', result: 'Task #1 created successfully: 续跑任务' },
        createdAt: 1_700_000_001_000,
        agentMeta: null,
      },
    ]);
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const onEnd = vi.fn();
    const runner = createMakerHookSessionRunner({ log });
    runner.watchContinuation!(watchReq({ onEnd }).req as never);
    await vi.waitFor(() => expect(h.listMessagesForAgentHandoff).toHaveBeenCalled());
    await flush();
    const emit = h.eventCbs.get('sess-live')!;
    emit({
      type: 'tool_use',
      data: { toolName: 'TaskUpdate', toolUseId: 'task-update-1', input: { taskId: '1', status: 'in_progress' } },
    });
    emit({ type: 'text', data: { text: '续跑结果', isFinal: true } });
    emit({ type: 'done', data: null });
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledOnce());
    expect(onEnd.mock.calls[0]![0].process?.plan?.items).toEqual([
      { content: '续跑任务', status: 'in_progress' },
    ]);
  });

  it('does not stat a rejected hostless network image while finalizing the reply', async () => {
    const source = 'xdt-image:////attacker/share/100%.png';
    const snapshot = vi.spyOn(taskImages, 'materializeTaskImageTextResult').mockImplementation(async (_id, text) =>
      ({ text, replacements: new Map<string, string>(), failures: [source] }));
    const stat = vi.spyOn(fs, 'stat').mockRejectedValue(new Error('NETWORK_ACCESS_FORBIDDEN'));
    try {
      fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
      const onEnd = vi.fn();
      createMakerHookSessionRunner({ log }).watchContinuation!(watchReq({ onEnd }).req as never);
      const emit = h.eventCbs.get('sess-live')!;
      emit({ type: 'text', data: { text: `Result: ![network](<${source}>)`, isFinal: true } });
      emit({ type: 'done', data: null });
      await vi.waitFor(() => expect(onEnd).toHaveBeenCalledOnce());
      expect(stat.mock.calls.filter(([file]) => String(file).includes('attacker'))).toEqual([]);
      expect(onEnd.mock.calls[0]![0].attachments ?? []).toEqual([]);
    } finally { snapshot.mockRestore(); stat.mockRestore(); }
  });

  it('says why a local image over the import limit was not sent', async () => {
    const source = '/private/task/huge.png';
    const materialize = vi.fn(async (_id: string, text: string) =>
      ({ text, replacements: new Map<string, string>(), failures: [source] }));
    const snapshot = vi.spyOn(taskImages, 'materializeTaskImageTextResult').mockImplementation(materialize);
    const stat = vi.spyOn(fs, 'stat').mockImplementation(async () => ({ size: 21 * 1024 * 1024 }) as never);
    try {
      fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
      const onEnd = vi.fn();
      createMakerHookSessionRunner({ log }).watchContinuation!(watchReq({ onEnd }).req as never);
      const emit = h.eventCbs.get('sess-live')!;
      emit({ type: 'text', data: { text: `结果：![大图](${source})`, isFinal: true } });
      emit({ type: 'done', data: null });
      await vi.waitFor(() => expect(onEnd).toHaveBeenCalledOnce());
      const outcome = onEnd.mock.calls[0]![0];
      expect(outcome.attachments ?? []).toEqual([]);
      expect(outcome.finalText).toMatch(/大图.*20\s?M[Bo]/);
      expect(outcome.finalText).not.toContain(source);
    } finally { snapshot.mockRestore(); stat.mockRestore(); }
  });

  it.each(['run', 'continuation'].flatMap((entry) =>
    [false, true].flatMap((remote) => [false, true].map((outputLimit) => ({ entry, remote, outputLimit }))),
  ))('attachments stay in their runtime ($entry, remote=$remote, outputLimit=$outputLimit)', async ({ entry, remote, outputLimit }) => {
    const workDir = process.cwd().replaceAll('\\', '/');
    const onEnd = vi.fn();
    const runner = createMakerHookSessionRunner({ log });
    let pending: ReturnType<typeof runner.run> | undefined;
    if (entry === 'run') {
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) => {
        const session = makeFakeSession(opts.id ?? 'sess-x');
        session.send.mockImplementation(async (_message, options) => {
          await options.onAccepted?.();
          return { accepted: true };
        });
        return { ...session, workDir, ...(remote ? { remoteHostId: 'ssh-host' } : {}) };
      });
      pending = runner.run(baseReq({ workingDir: workDir }));
      await vi.waitFor(() => expect(h.eventCbs.has('sess-new')).toBe(true));
    } else {
      fakeMaker.getSession.mockReturnValueOnce({
        ...makeManualSession('sess-live'), workDir,
        ...(remote ? { remoteHostId: 'ssh-host' } : {}),
      });
      const { req } = watchReq({ onEnd });
      runner.watchContinuation!(req as never);
    }
    const cb = h.eventCbs.get(entry === 'run' ? 'sess-new' : 'sess-live')!;
    const media = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const text = `结果 [文件](xdt-file://${workDir}/package.json) ![图](xdt-image://chart.png) ![媒体](${media})`
      + String.raw` ![Unix](/home/task/shot.png) ![Windows](C:\task\shot.png)`
      + '\n![引用][shot] [查看][shot]\n\n[shot]: xdt-image:///private/tmp/shot.png'
      + '\n\n![网页](https://example.com/shot.png) `![示例](/example.png)`';
    const read = remote ? vi.spyOn(fs, 'readFile') : undefined;
    const realpath = remote ? vi.spyOn(fs, 'realpath') : undefined;
    const materialize = remote ? vi.spyOn(taskImages, 'materializeTaskImageTextResult') : undefined;
    try {
      cb({ type: 'tool_result_full', data: { fullText: `![工具图](xdt-image://tool.png) ![工具媒体](${media})` } });
      cb({ type: 'text', data: { text, isFinal: true } });
      cb(outputLimit
        ? { type: 'error', data: { reason: 'output-limit', message: 'limit', isTerminal: true } }
        : { type: 'done', data: null });
      if (pending) onEnd(await pending);
      await vi.waitFor(() => expect(onEnd).toHaveBeenCalledTimes(1));
      const outcome = onEnd.mock.calls[0]![0];
      expect(outcome.status).toBe(outputLimit ? 'error' : 'ok');
      if (remote) {
        expect(resolveXdtImage).not.toHaveBeenCalled();
        expect(cindyMock.resolveSafe).not.toHaveBeenCalled();
        expect(outcome.attachments).toBeUndefined();
        expect(outcome.finalText).toContain('🖼️ _Unix_');
        expect(outcome.finalText).toContain('🖼️ _Windows_');
        expect(outcome.finalText).toContain('🖼️ _引用_ 查看');
        expect(outcome.finalText).toContain('Attachment delivery incomplete');
        expect(outcome.finalText).not.toMatch(/xdt-|cindy-media|\/home\/task|C:\\task|\/private\/tmp|\[shot\]:/);
        expect(outcome.finalText).toContain('![网页](https://example.com/shot.png) `![示例](/example.png)`');
        expect(read).not.toHaveBeenCalled();
        expect(realpath).not.toHaveBeenCalled();
        expect(materialize).not.toHaveBeenCalled();
      } else {
        expect(resolveXdtImage).toHaveBeenCalled();
        expect(cindyMock.resolveSafe).toHaveBeenCalled();
        expect(outcome.attachments?.map((a: { name: string }) => a.name)).toContain('package.json');
      }
    } finally { read?.mockRestore(); realpath?.mockRestore(); materialize?.mockRestore(); }
  });

  it.each([false, true].flatMap((isFinal) => [false, true].map((background) => ({ isFinal, background }))))(
    'isolates out-of-turn events (isFinal=$isFinal, background=$background)', async ({ isFinal, background }) => {
    const session = makeManualSession('sess-subagent-output');
    const onProgress = vi.fn();
    const onToolResult = vi.fn();
    const onTurnTerminal = vi.fn();
    const observer = observeHookTurn(session as never, {
      onProgress, onToolResult, onTurnTerminal,
      onSilentStopSettled: () => () => {},
      log,
    });
    const emit = h.eventCbs.get('sess-subagent-output')!;
    emit({ type: 'text', source: 'claude-code', data: { text: '主代理前半', isFinal: false } });
    onProgress.mockClear();
    const child = { parentUuid: 'toolu_child', uuid: 'child-message' };
    const events: AgentEvent[] = [
      { type: 'text', data: { text: '内部增量', isFinal: false } },
      { type: 'text', data: { text: '内部调查报告'.repeat(1000), isFinal: true } },
      { type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'child-tool', input: { command: 'private' } } },
      { type: 'thinking', data: { text: '内部思考', stage: 'delta', blockId: 'child-thinking' } },
      { type: 'tool_result_full', data: { fullText: '内部媒体结果' } },
      { type: 'error', data: { message: 'child failed', isTerminal: true } },
      { type: 'done', data: {} },
    ];
    for (const event of events) emit({ ...event, source: background ? 'pi' : 'claude-code',
      ...(background ? { turnScope: 'background' } : { agentMeta: child }) });
    expect(onProgress).not.toHaveBeenCalled();
    expect(onToolResult).not.toHaveBeenCalled();
    expect(onTurnTerminal).not.toHaveBeenCalled();
    expect(observer.text()).toBe('主代理前半');
    emit({ type: 'text', source: 'claude-code', ...(isFinal ? { agentMeta: { uuid: 'main-message' } } : {}), data: { text: isFinal ? '主代理前半和最终结论' : '和最终结论', isFinal } });
    emit({ type: 'done', data: {} });
    await observer.finished;
    expect(observer.finalText()).toBe('主代理前半和最终结论');
    expect(onTurnTerminal).toHaveBeenCalledTimes(1);
  });

  it('终态回调抛错时仍拆监听并 settle finished', async () => {
    const session = makeManualSession('sess-terminal-callback');
    const observer = observeHookTurn(session as never, {
      onTurnTerminal: () => {
        throw new Error('restore failed');
      },
      onSilentStopSettled: () => () => {},
      log,
    });

    h.eventCbs.get('sess-terminal-callback')!({ type: 'done', data: null });

    await expect(observer.finished).resolves.toBeUndefined();
    expect(h.eventCbs.has('sess-terminal-callback')).toBe(false);
    expect(h.statusCbs.has('sess-terminal-callback')).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      '[hook-runner] onTurnTerminal failed: restore failed',
    );
  });

  it('交互边界会把交互前短旁白折叠，不与交互后的最终答复连成一段', async () => {
    const session = makeManualSession('sess-interaction-boundary');
    const observer = observeHookTurn(session as never, {
      onSilentStopSettled: () => () => {},
      log,
    });
    const cb = h.eventCbs.get('sess-interaction-boundary')!;
    cb({ type: 'text', data: { text: '我先确认一下。', isFinal: true } });
    observer.markInteractionBoundary();
    observer.setNotice('等待你的确认');
    cb({ type: 'text', data: { text: '确认后结论。', isFinal: true } });
    cb({ type: 'done', data: null });

    await expect(observer.finished).resolves.toBeUndefined();
    expect(observer.finalText()).toBe('确认后结论。');
  });

  it('会话不在进程里 -> 立刻 onAbandon(dispatcher 会把记账还回去), 撤销函数不炸', () => {
    fakeMaker.getSession.mockReturnValue(undefined);
    const runner = createMakerHookSessionRunner({ log });
    const { req, events } = watchReq();
    const cancel = runner.watchContinuation!(req as never);
    expect(events).toEqual(['abandon']);
    expect(() => cancel()).not.toThrow();
  });

  it('live session 跑在已撤销的目录里 -> 不观察(记账里的目录不算权威)', () => {
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, events } = watchReq();
    const cancel = runner.watchContinuation!({
      ...(req as Record<string, unknown>),
      isDirAuthorized: (dir: string) => dir !== 'D:/repo',
    } as never);
    expect(events).toEqual(['abandon']);
    expect(() => cancel()).not.toThrow();
  });

  it('挂上即认领; 收口带最终正文', async () => {
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, events, ends } = watchReq();
    runner.watchContinuation!(req as never);
    expect(events).toEqual(['claim']);

    const cb = h.eventCbs.get('sess-live')!;
    cb({ type: 'text', data: { text: '接着干', isFinal: false } });
    cb({ type: 'text', data: { text: '完成了。', isFinal: true } });
    cb({ type: 'done', data: null });
    await flush();
    expect(events.at(-1)).toBe('end:ok');
    expect(ends[0]?.finalText).toBe('接着干完成了。');
    expect(ends[0]?.errorMessage).toBeNull();
  });

  it('轮次收口时把这一轮的来源同步交给 onSettling(后台回传据此读静默态)', async () => {
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const settled: unknown[] = [];
    const { req, events } = watchReq({ onSettling: (origin?: unknown) => settled.push(origin) });
    runner.watchContinuation!(req as never);

    const origin = { kind: 'scheduler', scheduleId: 's1', runId: 'r1' };
    const cb = h.eventCbs.get('sess-live')!;
    cb({ type: 'text', data: { text: '巡检完成', isFinal: true }, turnOrigin: origin } as never);
    cb({ type: 'done', data: null, turnOrigin: origin } as never);
    expect(settled[0]).toEqual(origin);
    expect(events).not.toContain('end:ok');
    await flush();
    expect(events.at(-1)).toBe('end:ok');
  });

  it('续跑轮同样吃到多消息累积语义: 两条 claude 消息都在, 不只剩最后一条', async () => {
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, ends } = watchReq();
    runner.watchContinuation!(req as never);

    const cb = h.eventCbs.get('sess-live')!;
    cb({
      type: 'text',
      source: 'claude-code',
      agentMeta: { uuid: 'm1' },
      data: { text: '先回一句。', isFinal: true },
    });
    cb({
      type: 'text',
      source: 'claude-code',
      agentMeta: { uuid: 'm2' },
      data: { text: '这是终答。', isFinal: true },
    });
    cb({ type: 'done', data: null });
    await flush();
    expect(ends[0]?.finalText).toBe('先回一句。\n\n这是终答。');
  });

  it('Pi message_end 全文替换流式尾部，不重复拼接多文本块', async () => {
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, ends } = watchReq();
    runner.watchContinuation!(req as never);

    const cb = h.eventCbs.get('sess-live')!;
    cb({ type: 'text', source: 'pi', data: { text: '第一段', isFinal: false } });
    cb({ type: 'text', source: 'pi', data: { text: '第二段', isFinal: false } });
    cb({
      type: 'text',
      source: 'pi',
      data: { text: '第一段\n\n第二段', isFinal: true },
    });
    cb({ type: 'done', data: null });
    await flush();

    expect(ends[0]?.finalText).toBe('第一段\n\n第二段');
  });

  it.each(['run', 'continuation'])('output-limit %s waits for image bytes and settles once', async (entry) => {
    let release!: (bytes: Buffer<ArrayBuffer>) => void;
    const reading = new Promise<Buffer<ArrayBuffer>>((resolve) => { release = resolve; });
    let restoreRead = () => {};
    try {
      const runner = createMakerHookSessionRunner({ log });
      const { req, ends } = watchReq({ source: { im: 'telegram' } });
      let cancel = () => {};
      let pending: ReturnType<typeof runner.run> | undefined;
      if (entry === 'run') {
        fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) => {
          const session = makeFakeSession(opts.id ?? 'sess-x');
          session.send.mockImplementation(async (_message, options) => {
            await options.onAccepted?.();
            return { accepted: true };
          });
          return session;
        });
        pending = runner.run(baseReq({ source: { im: 'telegram', userText: 'hello' } }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      } else {
        fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
        cancel = runner.watchContinuation!(req as never);
      }
      const read = vi.spyOn(fs, 'readFile').mockImplementation(() => reading);
      restoreRead = () => read.mockRestore();
      const emit = h.eventCbs.get(entry === 'run' ? 'sess-new' : 'sess-live')!;
      emit({ type: 'text', source: 'pi', data: {
        text: `![shot](cindy-media://blobs/${'a'.repeat(64)}.png)`, isFinal: true,
      } });
      emit({ type: 'error', source: 'pi', data: { reason: 'output-limit', message: 'limit', isTerminal: true } });
      await flush();
      expect(read).toHaveBeenCalledTimes(1);
      cancel();
      cancel();
      expect(ends).toHaveLength(0);
      release(Buffer.from('image bytes'));
      if (pending) ends.push(await pending);
      else await flush();
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({ status: 'error', finalText: '🖼️ _shot_', attachments: [
        { mimeType: 'image/png', dataBase64: Buffer.from('image bytes').toString('base64') },
      ] });
    } finally {
      release(Buffer.from('image bytes'));
      restoreRead();
    }
  });

  it.each([
    ['output-limit', 'partial continuation'],
    ['turn-failed', 'partial continuation'],
    ['output-limit', '![shot](/private/task/shot.png)'],
    ['output-limit', '![shot](xdt-image:///C:/Users/task/shot.png)'],
  ])('continuation failure retains output-limit body only (%s, %s)', async (reason, text) => {
    setMainLocale('zh-CN');
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, ends } = watchReq({ source: { im: 'telegram' } });
    const cancel = runner.watchContinuation!(req as never);
    const emit = h.eventCbs.get('sess-live')!;
    emit({ type: 'text', source: 'pi', data: { text, isFinal: true } });
    emit({ type: 'error', source: 'pi', data: { reason, message: 'provider failure', isTerminal: true } });
    expect(h.eventCbs.has('sess-live')).toBe(false);
    await flush();
    cancel();
    expect(ends).toHaveLength(1);
    expect(ends[0]?.status).toBe('error');
    if (text.startsWith('![')) {
      expect(ends[0]?.finalText).toContain('🖼️ _shot_');
      expect(ends[0]?.finalText).not.toContain('shot.png');
    } else expect(ends[0]?.finalText).toBe(reason === 'output-limit' ? text : '');
    expect(ends[0]?.errorMessage).toBe(reason === 'output-limit'
      ? '模型已达到输出长度上限，本轮回复可能不完整。可以发送新消息继续；若反复触发，请降低推理强度或先压缩对话记录。'
      : 'provider failure');
  });

  it('续跑轮自己失败 -> onEnd(error) 带错误信息', async () => {
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, events, ends } = watchReq();
    runner.watchContinuation!(req as never);
    const cb = h.eventCbs.get('sess-live')!;
    cb({ type: 'error', data: { message: '又崩了', isTerminal: true } });
    await flush();
    expect(events).toEqual(['claim', 'end:error']);
    expect(ends[0]?.errorMessage).toBe('又崩了');
    expect(ends[0]?.finalText).toBe('');
  });

  it('续跑轮失败时先等历史计划就绪再收口', async () => {
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    h.listMessagesForAgentHandoff.mockImplementationOnce(async () => {
      await historyGate;
      return [
        {
          clientId: 'plan-1',
          role: 'tool_use',
          content: { toolName: 'TaskCreate', input: { subject: '续跑任务' }, toolUseId: 'task-create-1' },
          createdAt: 1_700_000_000_000,
          agentMeta: null,
        },
        {
          clientId: 'result-1',
          role: 'tool_result',
          content: { toolUseId: 'task-create-1', result: 'Task #1 created successfully: 续跑任务' },
          createdAt: 1_700_000_001_000,
          agentMeta: null,
        },
      ];
    });
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, ends } = watchReq();
    runner.watchContinuation!(req as never);
    const emit = h.eventCbs.get('sess-live')!;
    emit({
      type: 'tool_use',
      data: { toolName: 'TaskUpdate', toolUseId: 'task-update-1', input: { taskId: '1', status: 'completed' } },
    });
    emit({ type: 'tool_result_full', data: { toolUseId: 'task-update-1', fullText: 'Updated task #1' } });
    h.eventCbs.get('sess-live')!({ type: 'error', data: { message: '又崩了', isTerminal: true } });
    await flush();
    expect(ends).toHaveLength(0);

    releaseHistory();
    await vi.waitFor(() => expect(ends).toHaveLength(1));
    expect(ends[0]?.status).toBe('error');
    expect(ends[0]?.process?.plan?.items).toEqual([
      { content: '续跑任务', status: 'completed' },
    ]);
  });

  it('认领之后被撤销 -> 必须收口(否则渠道消息停在假的进行中)', async () => {
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, events, ends } = watchReq();
    const cancel = runner.watchContinuation!(req as never);
    h.eventCbs.get('sess-live')!({ type: 'text', data: { text: 'x', isFinal: false } });
    expect(events).toEqual(['claim']);

    cancel();
    await flush();
    expect(events.at(-1)).toBe('end:error');
    expect(ends[0]?.errorMessage).toContain('cancelled');
    cancel();
    await flush();
    expect(events.filter((e) => e.startsWith('end:'))).toHaveLength(1);
  });

  it('被撤销 -> 以 error 收口(渠道消息已改成进行中, 不能就这么撂下)', async () => {
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, events, ends } = watchReq();
    const cancel = runner.watchContinuation!(req as never);
    expect(events).toEqual(['claim']);
    cancel();
    await flush();
    expect(events).toEqual(['claim', 'end:error']);
    expect(ends[0]?.errorMessage).toBe('hook continuation cancelled');
  });

  it('长 turn 不被误杀: 几分钟不出事件也不该收口', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
      const runner = createMakerHookSessionRunner({ log });
      const { req, events } = watchReq();
      runner.watchContinuation!(req as never);
      expect(events).toEqual(['claim']);

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(events).toEqual(['claim']);
      expect(h.eventCbs.has('sess-live')).toBe(true);

      h.eventCbs.get('sess-live')!({ type: 'done', data: null });
      await vi.advanceTimersByTimeAsync(1);
      expect(events.at(-1)).toBe('end:ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('持续有事件就一直等下去: 远超旧的 1 小时总时长上限也不收口', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
      const runner = createMakerHookSessionRunner({ log });
      const { req, events } = watchReq();
      runner.watchContinuation!(req as never);

      for (let i = 0; i < 24; i++) {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        h.eventCbs.get('sess-live')!({
          type: 'text',
          data: { text: `第 ${i} 段`, isFinal: false },
        });
      }
      expect(events.filter((e) => e.startsWith('end'))).toEqual([]);
      expect(h.eventCbs.has('sess-live')).toBe(true);

      h.eventCbs.get('sess-live')!({ type: 'done', data: null });
      await vi.advanceTimersByTimeAsync(1);
      expect(events.at(-1)).toBe('end:ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('彻底静默不由 hook 侧自行收口: 兜底交给 maker-core 的 turn stall 看门狗', async () => {
    vi.useFakeTimers();
    try {
      fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
      const runner = createMakerHookSessionRunner({ log });
      const { req, events } = watchReq();
      runner.watchContinuation!(req as never);

      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      expect(events).toEqual(['claim']);
      expect(h.eventCbs.has('sess-live')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('会话直接死掉(无终态事件)也收口: 状态判据兜住事件流兜不住的那条路', async () => {
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, events, ends } = watchReq();
    runner.watchContinuation!(req as never);
    expect(events).toEqual(['claim']);

    h.statusCbs.get('sess-live')!('closed');
    await flush();
    expect(events.at(-1)).toBe('end:error');
    expect(ends[0]?.errorMessage).toContain('without a terminal event');
    expect(h.eventCbs.has('sess-live')).toBe(false);
  });

  it('中途的非终态状态不收口: aborting / active 只是过程', async () => {
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, events } = watchReq();
    runner.watchContinuation!(req as never);

    h.statusCbs.get('sess-live')!('aborting');
    h.statusCbs.get('sess-live')!('active');
    await flush();
    expect(events).toEqual(['claim']);

    h.eventCbs.get('sess-live')!({ type: 'done', data: null });
    await flush();
    expect(events.at(-1)).toBe('end:ok');
  });

  it('stall 看门狗的终态 error 到达时收口: 槽位得以释放', async () => {
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-live'));
    const runner = createMakerHookSessionRunner({ log });
    const { req, events, ends } = watchReq();
    runner.watchContinuation!(req as never);
    expect(events).toEqual(['claim']);

    h.eventCbs.get('sess-live')!({
      type: 'error',
      data: {
        message: 'This turn produced no activity at all for 45 minutes',
        isTerminal: true,
        reason: 'turn_no_event_timeout',
      },
    });
    await flush();
    expect(events.at(-1)).toBe('end:error');
    expect(ends[0]?.errorMessage).toContain('no activity');
    expect(h.eventCbs.has('sess-live')).toBe(false);
  });
});

describe('hook turn change-set anchor', () => {
  it('uses the durable accepted user message client id', async () => {
    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));

    expect(outcome.status).toBe('ok');
    const [, message] = h.createMessage.mock.calls[0] as unknown as [
      string,
      { clientId: string },
    ];
    expect(h.beginTurnChangeSetAtDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sess-new' }),
      message.clientId,
    );
    expect(h.calls.indexOf('createMessage')).toBeLessThan(
      h.calls.indexOf(`beginChangeSet:sess-new:${message.clientId}`),
    );
  });
});

describe('official hook plugin engine (acp) sessions', () => {
  it('cold-resumes an existing plugin engine (acp) hook session and anchors change-set capture to the accepted message', async () => {
    const pluginProvider = 'acp-plugin:_ns__local__agy-acp:agy';
    fakeMaker.getSession.mockReturnValueOnce(undefined);
    fakeMaker.getSessionMeta.mockResolvedValueOnce({
      workDir: 'D:/repo',
      model: 'gemini-4-neon',
      effort: 'high',
      fastMode: false,
      sdkSessionId: 'sdk-acp-1',
      agentKind: 'acp' as never,
      permissionMode: 'bypassPermissions',
      agentDeviceId: 'mini',
    });
    const { getSessionRowSnapshot } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshot).mockResolvedValueOnce({
      providerId: pluginProvider,
      agentDeviceId: 'mini',
    } as never);
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) => ({
      ...makeFakeSession(opts.id ?? 'sess-acp'),
      agentKind: 'acp',
    }));

    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({ sessionId: 'sess-acp', isNew: false }));

    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sess-acp',
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: pluginProvider,
        agentDeviceId: 'mini',
        resumeSessionId: 'sdk-acp-1',
      }),
    );
    const [, message] = h.createMessage.mock.calls[0] as unknown as [string, { clientId: string }];
    expect(h.beginTurnChangeSetAtDispatch).toHaveBeenCalledTimes(1);
    expect(h.beginTurnChangeSetAtDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sess-acp', agentKind: 'acp' }),
      message.clientId,
    );
  });

  it('creates a new hook session directly on a plugin engine when IM default is acp', async () => {
    const pluginProvider = 'acp-plugin:_ns__local__agy-acp:agy';
    h.readImDefaultSettings.mockReturnValue({
      ...IM_DEFAULT_SETTINGS,
      agentKind: 'acp',
      agents: {
        ...IM_DEFAULT_SETTINGS.agents,
        acp: {
          providerId: pluginProvider,
          model: 'gemini-4-neon',
          effort: 'high',
          agentDeviceId: 'mini',
        },
      },
    });
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) => ({
      ...makeFakeSession(opts.id ?? 'sess-acp-new'),
      agentKind: 'acp',
    }));

    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({}));

    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: pluginProvider,
        agentDeviceId: 'mini',
      }),
    );
    const [, message] = h.createMessage.mock.calls[0] as unknown as [string, { clientId: string }];
    expect(h.beginTurnChangeSetAtDispatch).toHaveBeenCalledTimes(1);
    expect(h.beginTurnChangeSetAtDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sess-new', agentKind: 'acp' }),
      message.clientId,
    );

    const createOnlyOutcome = await runner.run(baseReq({ sessionId: 'sess-acp-create-only', createOnly: true }));
    expect(createOnlyOutcome.status).toBe('ok');
    expect(h.createSessionRow).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sess-acp-create-only',
        agentKind: 'acp',
        model: 'gemini-4-neon',
        agentDeviceId: 'mini',
      }),
    );
  });

  it('ignores a stale built-in workdirRoute when a workspace inherits a global acp default', async () => {
    const pluginProvider = 'acp-plugin:_ns__local__agy-acp:agy';
    h.getWorkspaceProviderSource.mockReturnValue('openai');
    h.readImDefaultSettings.mockReturnValue({
      ...IM_DEFAULT_SETTINGS,
      agentKind: 'acp',
      agents: {
        ...IM_DEFAULT_SETTINGS.agents,
        acp: {
          providerId: pluginProvider,
          model: 'gemini-4-neon',
          effort: 'high',
          agentDeviceId: 'mini',
        },
      },
    });
    fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) => ({
      ...makeFakeSession(opts.id ?? 'sess-acp-stale-workdir'),
      agentKind: 'acp',
    }));

    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(
      baseReq({
        sessionId: 'sess-acp-stale-workdir',
        source: { im: 'slack', channelId: 'C1' } as never,
        workspaceAlias: 'proj-stale',
      } as never),
    );

    expect(outcome.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sess-acp-stale-workdir',
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: pluginProvider,
        agentDeviceId: 'mini',
      }),
    );
  });

  describe('new IM tasks with ordered shared ACP sources', () => {
    const providerId = 'acp-plugin:agy-acp:agy';
    const model = 'gemini-4-neon';
    const request = () => baseReq({ source: { im: 'feishu', channelId: 'channel' } as never });
    const unavailable = () => new Error('No subscription account is available');

    async function setup({ autoSwitch = true, generated = false } = {}) {
      const { createModelGroupResolver } = await import('../../model-groups/resolver.js');
      const { createModelGroupSessionStart } = await import('../../model-groups/sessionStart.js');
      h.isWorkspacePrefsMigrated.mockReturnValue(false);
      h.readImDefaultSettings.mockReturnValue({ ...IM_DEFAULT_SETTINGS, modelGroup: 'ordered' });
      const devices = ['share:A', 'share:B'];
      const resolver = createModelGroupResolver({
        config: () => ({ routes: [{
          id: 'ordered', name: 'Ordered', strategy: 'order', ...(!autoSwitch ? { autoSwitch: false as const } : {}),
          ...(generated ? { parent: { id: 'auto:acp', name: 'ACP', model } } : {}),
          candidates: devices.map(agentDeviceId => ({ agentKind: 'acp' as const, providerId, model, agentDeviceId })),
        }] }),
        views: async () => [], agents: () => [], harnessInstalled: async () => true,
        quotaWindows: async () => new Map(), scope: () => 'owner', now: () => 1000,
        locations: async () => ({ locations: devices.map(agentDeviceId => ({ agentDeviceId })) }),
        remotePluginEngines: async () => [{
          key: 'agy-acp:agy', providerId, ghostId: 'agy-acp', harnessId: 'agy', name: 'ACP',
          availability: { state: 'available' }, remoteUse: { supported: true, enabled: true },
          models: [{ id: model, displayName: 'Neon', efforts: ['high'] }],
          permissionModes: [{ id: 'ask' }], defaultPermissionMode: 'ask',
        } as never],
      });
      const bind = vi.fn();
      const commit = vi.fn(resolver.commit);
      const writeNote = vi.fn();
      const start = createModelGroupSessionStart({
        resolve: resolver.resolve, discardDecision: resolver.discard, commit, bind, writeNote,
        t: key => key, locale: () => 'en', locationName: id => id,
        now: () => 1000, createToken: () => 'prepared',
      });
      registerModelGroupStartBridge({ ...start, resolve: resolver.resolve });
      return { runner: createMakerHookSessionRunner({ log }), bind, commit, writeNote, start, resolver };
    }

    afterEach(() => registerModelGroupStartBridge(null));

    it.each(['legacy', 'remote'] as const)('starts on B after a %s rejection, dispatches once and keeps A first', async kind => {
      const { runner, bind, commit, writeNote, resolver } = await setup();
      const live = { ...makeFakeSession('sess-new'), agentKind: 'acp' as const };
      const rejection = kind === 'legacy' ? unavailable() : Object.assign(unavailable(), {
        phase: 'start', name: 'AgentStartupStoppedError',
      });
      fakeMaker.createSession.mockRejectedValueOnce(rejection).mockResolvedValueOnce(live);
      const outcome = await runner.run(request());
      expect(outcome.status).toBe('ok');
      expect(fakeMaker.createSession.mock.calls.map(([opts]) => opts)).toEqual(
        ['share:A', 'share:B'].map(agentDeviceId => expect.objectContaining({
          id: 'sess-new', agentKind: 'acp', agentDeviceId, providerId, model,
        })),
      );
      expect(live.send).toHaveBeenCalledOnce();
      expect(h.calls.filter(call => call === 'created:sess-new')).toHaveLength(1);
      expect(bind).toHaveBeenCalledExactlyOnceWith('sess-new', { type: 'route', id: 'ordered' }, expect.stringContaining('share:B'));
      expect(commit).toHaveBeenCalledOnce();
      expect(writeNote).toHaveBeenCalledOnce();
      expect(await resolver.resolve({ selection: { type: 'route', id: 'ordered' } })).toMatchObject({
        outcome: 'routed', route: { agentDeviceId: 'share:A' },
      });
    });

    it.each([
      { generated: true, client: null, workspace: 'high', expected: 'high' },
      { generated: true, client: 'low', workspace: 'high', expected: 'high' },
      { generated: true, client: 'low', workspace: null, expected: undefined },
      { generated: false, client: null, workspace: 'low', expected: 'high' },
    ] as const)('keeps the effective effort across shared sources %j', async ({ generated, client, workspace, expected }) => {
      const { runner } = await setup({ generated });
      const { openSession } = await import('../../localDb/sessionOpening.js');
      h.isWorkspacePrefsMigrated.mockReturnValue(true);
      h.getWorkspacePref.mockReturnValue({ workspace: 'repo', effort: workspace });
      fakeMaker.createSession.mockRejectedValueOnce(unavailable());
      const outcome = await runner.run({ ...request(), workspaceAlias: 'repo', effort: client });
      expect(outcome.status).toBe('ok');
      expect(vi.mocked(openSession).mock.calls.map(([input]) => input.body.effort)).toEqual([expected, expected]);
      expect(fakeMaker.createSession.mock.calls.map(([opts]) => 'effort' in opts ? opts.effort : undefined))
        .toEqual([expected, expected]);
    });

    it('reports each fallback failure stage once without exposing diagnostics or replaying the request', async () => {
      const { runner, start, resolver, bind, commit } = await setup();
      const retrySharedAcp = vi.fn(start.retrySharedAcp);
      registerModelGroupStartBridge({ ...start, resolve: resolver.resolve, retrySharedAcp });
      const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
      const failure = Object.assign(new Error('private-detail'), { code: 'PRIVATE_CODE', cause: 'private-cause' });
      for (const stage of ['abort', 'read', 'read', 'resolve', 'resolve']) {
        fakeMaker.createSession.mockRejectedValueOnce(unavailable());
        if (stage === 'read') vi.mocked(getSessionRowSnapshotStrict).mockRejectedValueOnce(failure);
        else retrySharedAcp.mockRejectedValueOnce(stage === 'abort'
          ? Object.assign(new Error('cancelled'), { name: 'AbortError' }) : 'private-route');
        const outcome = await runner.run(request());
        expect(outcome).toMatchObject({ status: 'error', errorMessage: imText('chat.subscriptionAccountError.poolUnavailable') });
      }
      expect(fakeMaker.createSession).toHaveBeenCalledTimes(5);
      expect(bind).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      expect(h.createMessage).not.toHaveBeenCalled();
      expect(log.warn.mock.calls.filter(([message]) => message.startsWith('hook shared ACP startup fallback'))).toEqual([
        ['hook shared ACP startup fallback failed stage=read-session code=SESSION_SNAPSHOT_FAILED'],
        ['hook shared ACP startup fallback failed stage=resolve-route code=ROUTE_RESOLUTION_FAILED'],
      ]);
      expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/private-|PRIVATE_CODE/);
    });

    it.each(['disabled', 'exhausted', 'cancelled', 'persisted', 'unknown', 'dispatched', 'unconfirmed', 'live', 'unsettled', 'race', 'timeout'] as const)(
      'does not replay or bind a failed start when %s', async scenario => {
        const { runner, bind, commit, start } = await setup({ autoSwitch: scenario !== 'disabled' });
        const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
        const controller = new AbortController();
        fakeMaker.createSession.mockImplementationOnce(async () => {
          if (scenario === 'cancelled') controller.abort();
          if (scenario === 'persisted') vi.mocked(getSessionRowSnapshotStrict).mockResolvedValueOnce({ status: 'active' } as never);
          if (scenario === 'unknown') vi.mocked(getSessionRowSnapshotStrict).mockRejectedValueOnce(new Error('unreadable'));
          if (scenario === 'race') vi.mocked(getSessionRowSnapshotStrict).mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ status: 'active' } as never);
          if (scenario === 'unsettled') throw Object.assign(unavailable(), { phase: 'start', name: 'AgentStartupCleanupPendingError' });
          if (scenario === 'timeout') throw new Error('[REMOTE_AGENT_TIMEOUT] timed out');
          if (scenario === 'dispatched') throw Object.assign(unavailable(), { dispatched: true });
          if (scenario === 'unconfirmed') throw Object.assign(unavailable(), { name: 'TurnDispatchUnconfirmedError' });
          if (scenario === 'live') fakeMaker.getSession.mockReturnValueOnce(makeFakeSession('sess-new'));
          throw unavailable();
        });
        if (scenario === 'exhausted') fakeMaker.createSession.mockRejectedValueOnce(unavailable());
        const outcome = await runner.run({ ...request(), cancelSignal: controller.signal });
        expect(outcome.status).toBe('error');
        expect(fakeMaker.createSession).toHaveBeenCalledTimes(scenario === 'exhausted' ? 2 : 1);
        start.attach('sess-new', 'prepared');
        start.dispatched('sess-new', 'message');
        expect(bind).not.toHaveBeenCalled();
        expect(commit).not.toHaveBeenCalled();
        expect(h.createMessage).not.toHaveBeenCalled();
        expect(h.tryChannelModelGroupOverloadFallback).not.toHaveBeenCalled();
      },
    );
  });

  it('attaches Smart Routing modelGroupStart for new and createOnly acp hook sessions before startSession', async () => {
    const pluginProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    h.isWorkspacePrefsMigrated.mockReturnValue(false);
    h.readImDefaultSettings.mockReturnValue({
      ...IM_DEFAULT_SETTINGS,
      modelGroup: 'work-main',
    });
    const order: string[] = [];
    const bridge = {
      resolve: vi.fn(),
      prepare: vi.fn(),
      retrySharedAcp: vi.fn(), discard: vi.fn(),
      attach: vi.fn((sessionId: string, token: string) => {
        order.push(`attach:${sessionId}:${token}`);
      }),
      dispatched: vi.fn((sessionId: string, clientId: string) => {
        order.push(`dispatched:${sessionId}:${clientId}`);
      }),
    };
    registerModelGroupStartBridge(bridge);
    try {
      bridge.prepare.mockResolvedValueOnce({
        token: 'tok-acp-new',
        route: {
          agentKind: 'acp',
          providerId: pluginProvider,
          model: 'claude-opus-5-5',
          effort: 'high',
        },
      });
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string }) => {
        order.push(`createSession:${opts.id ?? 'sess-acp-mg'}`);
        return {
          ...makeFakeSession(opts.id ?? 'sess-acp-mg'),
          agentKind: 'acp',
        };
      });

      const runner = createMakerHookSessionRunner({ log });
      const outcome = await runner.run(baseReq({
        sessionId: 'sess-acp-mg',
        source: { im: 'slack', channelId: 'C1' } as never,
      }));

      expect(outcome.status).toBe('ok');
      expect(bridge.attach).toHaveBeenCalledWith('sess-acp-mg', 'tok-acp-new');
      expect(bridge.dispatched).toHaveBeenCalledWith('sess-acp-mg', expect.any(String));
      expect(order.indexOf('attach:sess-acp-mg:tok-acp-new')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('attach:sess-acp-mg:tok-acp-new')).toBeLessThan(
        order.indexOf('createSession:sess-acp-mg'),
      );
      expect(h.setSessionProvider).not.toHaveBeenCalled();

      bridge.prepare.mockResolvedValueOnce({
        token: 'tok-acp-create-only',
        route: {
          agentKind: 'acp',
          providerId: pluginProvider,
          model: 'claude-opus-5-5',
          effort: 'high',
        },
      });
      const createOnlyOutcome = await runner.run(baseReq({
        sessionId: 'sess-acp-mg-create-only',
        createOnly: true,
        source: { im: 'slack', channelId: 'C1' } as never,
      }));
      expect(createOnlyOutcome.status).toBe('ok');
      expect(bridge.attach).toHaveBeenCalledWith('sess-acp-mg-create-only', 'tok-acp-create-only');
    } finally {
      registerModelGroupStartBridge(null);
    }
  });

  it('registers owner HookTurnScope, persists autoReviewUserText, and restores owner history for official Telegram hook', async () => {
    mockHookAutoReviewHistory = [
      {
        clientId: 'prev-tg-1',
        role: 'user',
        createdAt: 1,
        content: '帮我给 Ricky 起草飞书消息',
        agentMeta: { autoReviewUserText: '帮我给 Ricky 起草飞书消息', delivery: 'turn' },
      },
    ];
    let observedScope: ReturnType<typeof readChannelToolScope> = null;
    let resolvedIntent: unknown;
    let persistedClientId: string | undefined;
    try {
      const session = makeFakeSession('sess-tg-owner');
      session.send.mockImplementation(async (_msg: unknown, opts?: {
        beforeProviderStart?: () => Promise<void> | void;
        onAccepted?: () => Promise<void> | void;
        resolveAutoReviewUserIntent?: () => Promise<unknown>;
      }) => {
        await opts?.beforeProviderStart?.();
        await opts?.onAccepted?.();
        observedScope = readChannelToolScope({ sessionId: session.id, sessionInstanceId: session.instanceId });
        persistedClientId = observedScope?.inputClientId;
        resolvedIntent = await opts?.resolveAutoReviewUserIntent?.();
        queueMicrotask(() => {
          h.eventCbs.get(session.id)?.({ type: 'text', data: { text: '已发送', isFinal: true } });
          h.eventCbs.get(session.id)?.({ type: 'done', data: null });
        });
        return { accepted: true, sessionId: session.id };
      });
      fakeMaker.createSession.mockResolvedValueOnce(session as never);

      const runner = createMakerHookSessionRunner({ log });
      const cancel = new AbortController();
      const outcome = await runner.run(baseReq({
        sessionId: 'sess-tg-owner',
        source: { im: 'telegram', userText: '发吧' } as never,
        userText: '发吧',
        prompt: '发吧',
        cancelSignal: cancel.signal,
      }));

      expect(outcome.status).toBe('ok');
      expect(observedScope).toMatchObject({
        channel: 'hook',
        hookSource: 'telegram',
        requesterIsOwner: true,
        companion: false,
        assertCurrent: expect.any(Function),
      });
      expect(() => observedScope?.assertCurrent?.()).not.toThrow();
      cancel.abort();
      expect(() => observedScope?.assertCurrent?.()).toThrow('HOOK_TURN_CANCELLED');
      expect(persistedClientId).toBeTruthy();
      expect(readChannelToolScope({ sessionId: session.id, sessionInstanceId: session.instanceId })).toBeNull();
      expect(h.createMessage).toHaveBeenCalledWith('sess-tg-owner', expect.objectContaining({
        clientId: persistedClientId,
        agentMeta: expect.objectContaining({
          autoReviewUserText: '发吧',
          delivery: 'turn',
        }),
      }));
      expect(resolvedIntent).toEqual({
        earlierUserMessages: ['帮我给 Ricky 起草飞书消息'],
        currentUserMessage: '发吧',
      });
    } finally {
      mockHookAutoReviewHistory = null;
    }
  });

  it.each([
    ['slack:T1:C1:1700000000.000100', 'group'],
    ['slack:dm:T1:U1:g0', 'direct'],
    ['dm:T1:U1:g2', 'direct'],
  ])('reports Slack hook key %s as a %s chat', async (externalKey, chatKind) => {
    let observedScope: ReturnType<typeof readChannelToolScope> = null;
    const session = makeFakeSession('sess-slack-scope');
    session.send.mockImplementation(async (_msg: unknown, opts?: {
      beforeProviderStart?: () => Promise<void> | void;
      onAccepted?: () => Promise<void> | void;
    }) => {
      await opts?.beforeProviderStart?.();
      await opts?.onAccepted?.();
      observedScope = readChannelToolScope({ sessionId: session.id, sessionInstanceId: session.instanceId });
      queueMicrotask(() => {
        h.eventCbs.get(session.id)?.({ type: 'done', data: null });
      });
      return { accepted: true, sessionId: session.id };
    });
    fakeMaker.createSession.mockResolvedValueOnce(session as never);

    const outcome = await createMakerHookSessionRunner({ log }).run(baseReq({
      sessionId: 'sess-slack-scope',
      source: { im: 'slack', userText: 'hello' } as never,
      origin: { connectionId: 'slack:account:slack', connectionName: 'Cindy Slack', externalKey },
    }));

    expect(outcome.status).toBe('ok');
    expect(observedScope).toMatchObject({ channel: 'hook', hookSource: 'slack', requesterIsOwner: true, chatKind });
  });

  it.each(['1', 'true', '{"ok":true}', '[1,2]'])('preserves prior owner intent when official hook owner replies %j (including persisted-row replay)', async (replyText) => {
    mockHookAutoReviewHistory = [
      {
        clientId: 'prev-tg-1',
        role: 'user',
        createdAt: 1,
        content: '帮我给 Ricky 起草飞书消息，不要发群里',
        agentMeta: { autoReviewUserText: '帮我给 Ricky 起草飞书消息，不要发群里', delivery: 'turn' },
      },
      {
        clientId: 'prev-tg-2',
        role: 'user',
        createdAt: 2,
        content: '1',
        agentMeta: { autoReviewUserText: '1', delivery: 'turn' },
      },
    ];
    h.createMessage.mockImplementationOnce(async (_sid, msg) => {
      if (!msg) return;
      mockHookAutoReviewHistory?.push({
        clientId: msg.clientId,
        role: msg.role,
        createdAt: 3,
        content: msg.content,
        agentMeta: msg.agentMeta ?? null,
      });
    });
    let resolvedIntent: unknown;
    try {
      const session = makeFakeSession(`sess-tg-scalar-${replyText}`);
      session.send.mockImplementation(async (_msg: unknown, opts?: {
        beforeProviderStart?: () => Promise<void> | void;
        onAccepted?: () => Promise<void> | void;
        resolveAutoReviewUserIntent?: () => Promise<unknown>;
      }) => {
        await opts?.beforeProviderStart?.();
        await opts?.onAccepted?.();
        resolvedIntent = await opts?.resolveAutoReviewUserIntent?.();
        queueMicrotask(() => {
          h.eventCbs.get(session.id)?.({ type: 'text', data: { text: '已发送', isFinal: true } });
          h.eventCbs.get(session.id)?.({ type: 'done', data: null });
        });
        return { accepted: true, sessionId: session.id };
      });
      fakeMaker.createSession.mockResolvedValueOnce(session as never);

      const runner = createMakerHookSessionRunner({ log });
      const outcome = await runner.run(baseReq({
        sessionId: session.id,
        source: { im: 'telegram', userText: replyText } as never,
        userText: replyText,
        prompt: replyText,
      }));

      expect(outcome.status).toBe('ok');
      expect(resolvedIntent).toEqual({
        earlierUserMessages: ['帮我给 Ricky 起草飞书消息，不要发群里', '1'],
        currentUserMessage: replyText,
      });
    } finally {
      mockHookAutoReviewHistory = null;
    }
  });
});

describe('official hook external-IM cindy-ui degradation', () => {
  function makeManualSession(id: string) {
    const listeners = new Set<(ev: AgentEvent) => void>();
    return {
      ...makePermissionModeFake(),
      id,
      getStatus: () => 'active' as const,
      workDir: 'D:/repo',
      onEvent(cb: (ev: AgentEvent) => void) {
        listeners.add(cb);
        h.eventCbs.set(id, (ev: AgentEvent) => {
          for (const listener of listeners) listener(ev);
        });
        return () => {
          listeners.delete(cb);
          if (listeners.size === 0) h.eventCbs.delete(id);
        };
      },
      onStatusChange(cb: (status: 'active' | 'aborting' | 'closed' | 'error') => void) {
        h.statusCbs.set(id, cb);
        return () => {
          h.statusCbs.delete(id);
        };
      },
      setInteractionListener(listener: (req: unknown) => Promise<unknown>) {
        h.interactionListeners.set(id, listener);
      },
      send: vi.fn(
        async (
          _msg: unknown,
          opts: {
            beforeProviderStart?: () => Promise<void> | void;
            onAccepted?: () => Promise<void>;
          },
        ) => {
          await opts.beforeProviderStart?.();
          await opts.onAccepted?.();
          return {};
        },
      ),
    };
  }

  async function flush(times = 30): Promise<void> {
    for (let i = 0; i < times; i++) await Promise.resolve();
  }

  const richReply = '```cindy-ui\n' + [
    { version: 1, seq: 1, op: 'create', id: 'h', kind: 'heading', props: { text: '状态总览', level: 2 } },
    { seq: 2, op: 'create', id: 'm', kind: 'markdown', props: { text: '- 第一项\n- 第二项\n\n查看 [文档](https://example.com/doc)' } },
    { seq: 3, op: 'create', id: 'c', kind: 'code', props: { language: 'bash', text: 'pnpm test' } },
    { seq: 4, op: 'create', id: 's', kind: 'steps', props: { items: [{ label: '构建', status: 'done' }, { label: '发布', status: 'current' }] } },
    { seq: 5, op: 'create', id: 'b', kind: 'badge', props: { label: '状态', text: '健康' } },
    { seq: 6, op: 'create', id: 'link', kind: 'button', props: { label: '打开看板', open: 'https://example.com/board' } },
  ].map((op) => JSON.stringify(op)).join('\n') + '\n```';

  it.each(['telegram', 'slack', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap', 'x'] as const)(
    'degrades cindy-ui final replies for official %s while keeping native session events intact',
    async (im) => {
      const manual = makeManualSession('sess-new');
      const nativeEvents: AgentEvent[] = [];
      manual.onEvent((ev) => nativeEvents.push(ev));
      fakeMaker.createSession.mockImplementationOnce(async () => manual);

      const runner = createMakerHookSessionRunner({ log });
      const pending = runner.run(baseReq({ source: { im, userText: 'status' } as never }));
      await flush();

      const event = { type: 'text', data: { text: richReply, isFinal: true } } as unknown as AgentEvent;
      h.eventCbs.get('sess-new')!(event);
      h.eventCbs.get('sess-new')!({ type: 'done', data: null } as unknown as AgentEvent);
      const outcome = await pending;

      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toContain('## 状态总览');
      expect(outcome.finalText).toContain('- 第一项\n- 第二项');
      expect(outcome.finalText).toContain('[文档](https://example.com/doc)');
      expect(outcome.finalText).toContain('```bash\npnpm test\n```');
      expect(outcome.finalText).toContain('✓ 构建\n● 发布');
      expect(outcome.finalText).toContain('状态: 健康');
      expect(outcome.finalText).toContain('[打开看板](https://example.com/board)');
      expect(outcome.finalText).not.toContain('cindy-ui');
      expect(outcome.finalText).not.toContain('"op"');
      expect(nativeEvents[0]).toBe(event);
      expect((nativeEvents[0]?.data as { text?: string })?.text).toBe(richReply);
    },
  );

  it.each(['telegram', 'slack'] as const)(
    'degrades streamed cindy-ui progress snapshots without leaking partial opening fence or JSON (%s)',
    async (im) => {
      vi.useFakeTimers();
      try {
        fakeMaker.createSession.mockImplementationOnce(async () => makeManualSession('sess-new'));
        const progress: string[] = [];
        const runner = createMakerHookSessionRunner({ log });
        const pending = runner.run(baseReq({
          source: { im, userText: 'hi' } as never,
          onProgress: (frame) => progress.push(frame),
        }));
        await flush();

        const emit = h.eventCbs.get('sess-new')!;
        emit({ type: 'text', data: { text: '```cindy', isFinal: false } } as unknown as AgentEvent);
        await vi.advanceTimersByTimeAsync(1_500);
        emit({ type: 'text', data: { text: '-ui\n{"version":1,"seq":1', isFinal: false } } as unknown as AgentEvent);
        await vi.advanceTimersByTimeAsync(1_500);
        expect(progress).toEqual([]);

        emit({
          type: 'text',
          data: {
            text: ',"op":"create","id":"h","kind":"heading","props":{"text":"检查中"}}\n',
            isFinal: false,
          },
        } as unknown as AgentEvent);
        await vi.advanceTimersByTimeAsync(1_500);
        expect(progress.at(-1)).toBe('### 检查中');
        expect(progress.join('\n')).not.toContain('cindy-ui');
        expect(progress.join('\n')).not.toContain('"version"');

        emit({ type: 'text', data: { text: '```', isFinal: false } } as unknown as AgentEvent);
        emit({ type: 'done', data: null } as unknown as AgentEvent);
        const outcome = await pending;
        expect(outcome.finalText).toBe('### 检查中');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('materializes cindy-ui image nodes into attachments without false incomplete notice', async () => {
    const sourcePath = '/private/task/chart.png';
    const mediaUrl = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const materializeSpy = vi
      .spyOn(taskImages, 'materializeTaskImageTextResult')
      .mockImplementation(async (_id, text) => {
        const replacements = new Map([[sourcePath, mediaUrl]]);
        return { text: rewriteTaskImageReferences(text, replacements), replacements, failures: [] };
      });
    const readSpy = vi.spyOn(fs, 'readFile').mockResolvedValue(Buffer.from('png-bytes'));
    try {
      fakeMaker.createSession.mockImplementationOnce(async () => makeManualSession('sess-new'));
      const runner = createMakerHookSessionRunner({ log });
      const pending = runner.run(baseReq({ source: { im: 'telegram', userText: 'chart' } as never }));
      await flush();

      const imageOnlyRich = '```cindy-ui\n'
        + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'img', kind: 'image', props: { src: sourcePath, alt: '' } })
        + '\n```';
      h.eventCbs.get('sess-new')!({ type: 'text', data: { text: imageOnlyRich, isFinal: true } } as unknown as AgentEvent);
      h.eventCbs.get('sess-new')!({ type: 'done', data: null } as unknown as AgentEvent);
      const outcome = await pending;

      expect(outcome.status).toBe('ok');
      expect(outcome.attachments).toHaveLength(1);
      expect(outcome.finalText).toBe('');
      expect(outcome.finalText).not.toContain('cindy-ui');
    } finally {
      materializeSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  it('falls back to localized notice for unreadable cindy-ui and degrades output-limit & watchContinuation', async () => {
    setMainLocale('en');
    fakeMaker.createSession.mockImplementationOnce(async () => makeManualSession('sess-new'));
    const runner = createMakerHookSessionRunner({ log });
    const p1 = runner.run(baseReq({ source: { im: 'telegram', userText: 'bad' } as never }));
    await flush();
    h.eventCbs.get('sess-new')!({ type: 'text', data: { text: '```cindy-ui\ninvalid\n```', isFinal: true } } as unknown as AgentEvent);
    h.eventCbs.get('sess-new')!({ type: 'done', data: null } as unknown as AgentEvent);
    const out1 = await p1;
    expect(out1.finalText).toBe('Some content could not be displayed.');

    fakeMaker.createSession.mockImplementationOnce(async () => makeManualSession('sess-limit'));
    const p2 = runner.run(baseReq({ sessionId: 'sess-limit', source: { im: 'feishu', userText: 'long' } as never }));
    await flush();
    h.eventCbs.get('sess-limit')!({
      type: 'text',
      data: {
        text: '```cindy-ui\n{"version":1,"seq":1,"op":"create","id":"t","kind":"text","props":{"text":"已生成前半段"}}\n```\n\n```cindy-',
        isFinal: false,
      },
    } as unknown as AgentEvent);
    h.eventCbs.get('sess-limit')!({
      type: 'error',
      data: { message: 'output limit', reason: 'output-limit', isTerminal: true },
    } as unknown as AgentEvent);
    const out2 = await p2;
    expect(out2.status).toBe('error');
    expect(out2.finalText).toBe('已生成前半段');
    expect(out2.finalText).not.toContain('cindy-ui');

    fakeMaker.getSession.mockReset();
    fakeMaker.getSession.mockReturnValueOnce(makeManualSession('sess-cont'));
    const onEnd = vi.fn();
    runner.watchContinuation!({
      sessionId: 'sess-cont',
      workingDir: 'D:/repo',
      source: { im: 'telegram' },
      onClaim: () => {},
      onProgress: () => {},
      onEnd,
      onAbandon: () => {},
    } as never);
    h.eventCbs.get('sess-cont')!({ type: 'text', data: { text: richReply, isFinal: true } } as unknown as AgentEvent);
    h.eventCbs.get('sess-cont')!({ type: 'done', data: null } as unknown as AgentEvent);
    await flush();
    expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({
      status: 'ok',
      finalText: expect.stringContaining('## 状态总览'),
    }));
    expect(onEnd.mock.calls[0]?.[0]?.finalText).not.toContain('cindy-ui');
  });

  it('localizes offline remote startup error with device name and /new for pinned Feishu sessions without silent fallback', async () => {
    setMainLocale('zh-CN');
    const { getSessionRowSnapshot } = await import('../../localDb/sessionDispatchSnapshot.js');
    const { resolveSessionErrorContext } = await import('../../im/shared/sessionProviderLabel.js');
    vi.mocked(getSessionRowSnapshot).mockResolvedValueOnce({
      providerId: 'anthropic',
      agentDeviceId: 'peer-mac-mini',
    } as never);
    fakeMaker.getSessionMeta.mockResolvedValueOnce({
      workDir: 'D:/repo',
      model: 'claude-opus-4-6',
      agentKind: 'claude-code',
      permissionMode: 'bypassPermissions',
      sdkSessionId: 'sdk-offline-pinned',
      agentDeviceId: 'peer-mac-mini',
    });
    vi.mocked(resolveSessionErrorContext).mockResolvedValueOnce({
      providerLabel: 'Anthropic',
      modelLabel: 'Claude Opus 4.6',
      taskLabel: 'Cindy（285484a6）',
      deviceLabel: 'Cindy’s Mac mini',
    });
    fakeMaker.createSession.mockRejectedValueOnce(
      new Error('[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline\nrequestedTarget=2c64537c; channel=maker:remote-agent:v1'),
    );

    const runner = createMakerHookSessionRunner({ log });
    const outcome = await runner.run(baseReq({
      isNew: false,
      sessionId: '285484a6-91aa-4c15-a5f4-a834c21545f2',
      source: { im: 'feishu', userText: '帮我搞' } as never,
      origin: { connectionId: 'conn-1', connectionName: 'Feishu', externalKey: 'feishu:g1' },
    }));

    expect(outcome.status).toBe('error');
    expect(outcome.errorReason).toBe('remote_agent_offline');
    expect(outcome.errorMessage).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
    expect(outcome.errorMessage).toContain('Claude Opus 4.6');
    expect(outcome.errorMessage).toContain('Cindy（285484a6）');
    expect(outcome.errorMessage).toContain('/new');
    expect(outcome.errorMessage).not.toContain('REMOTE_AGENT_OFFLINE');
    expect(outcome.errorMessage).not.toContain('requestedTarget=');
    expect(h.tryChannelModelGroupOverloadFallback).not.toHaveBeenCalled();
  });

  it('localizes and classifies an in-turn remote failure carried only by the observer rejection', async () => {
    setMainLocale('zh-CN');
    const observerModule = await import('../turnObserver.js');
    const observe = observerModule.observeHookTurn;
    const spy = vi.spyOn(observerModule, 'observeHookTurn').mockImplementationOnce((...args) => {
      const observer = observe(...args);
      return Object.create(observer, {
        finished: { value: observer.finished.catch(() => {
          throw new Error('[REMOTE_AGENT_OFFLINE] target device offline; requestedTarget=peer-mac-mini');
        }) },
      });
    });
    try {
      fakeMaker.createSession.mockImplementationOnce(async () => makeManualSession('sess-terminal-offline'));
      const runner = createMakerHookSessionRunner({ log });
      const run = runner.run(baseReq({
        sessionId: 'sess-terminal-offline', source: { im: 'feishu', userText: '开始' } as never,
      }));
      await flush();
      h.eventCbs.get('sess-terminal-offline')!({
        type: 'error', data: { message: 'Provider failed', reason: 'turn-failed', isTerminal: true },
      });
      const outcome = await run;
      expect(outcome.errorReason).toBe('remote_agent_offline');
      expect(outcome.errorMessage).toContain('/new');
      expect(outcome.errorMessage).not.toContain('requestedTarget=');
    } finally {
      spy.mockRestore();
    }
  });

  it('releases the send lock and switches Smart Routing off an offline remote computer during reused session startup', async () => {
    setMainLocale('zh-CN');
    const { getSessionRowSnapshot, getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    let lockHeld = false;
    h.acquirePendingAgentSwitch.mockImplementationOnce(async () => {
      lockHeld = true;
      return () => { lockHeld = false; };
    });
    h.acquirePendingAgentSwitchForDirectSend.mockImplementationOnce(async () => {
      lockHeld = true;
      return () => { lockHeld = false; };
    });
    vi.mocked(getSessionRowSnapshot).mockResolvedValueOnce({
      providerId: 'anthropic',
      agentDeviceId: 'peer-mac-mini',
    } as never);
    fakeMaker.getSessionMeta.mockResolvedValueOnce({
      workDir: 'D:/repo',
      model: 'claude-opus-4-6',
      agentKind: 'claude-code',
      permissionMode: 'bypassPermissions',
      sdkSessionId: 'sdk-offline-switch',
      agentDeviceId: 'peer-mac-mini',
    });
    h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
    h.tryChannelModelGroupOverloadFallback.mockImplementationOnce(async () => {
      expect(lockHeld).toBe(false);
      return {
        outcome: 'switched',
        sourceSwitch: { from: 'Claude Opus · Mac mini', to: 'Claude Opus · Mac Studio' },
      };
    });
    vi.mocked(getSessionRowSnapshotStrict).mockResolvedValueOnce({
      status: 'active',
      agentKind: 'cc',
      model: 'claude-opus-4-6',
      providerId: 'anthropic',
      agentDeviceId: null,
      effort: null,
      fastMode: false,
      sdkSessionId: null,
      workingDir: 'D:/repo',
    } as never);
    const localSession = makeManualSession('sess-offline-switch');
    fakeMaker.createSession
      .mockRejectedValueOnce(new Error('[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline'))
      .mockResolvedValueOnce(localSession);

    const runner = createMakerHookSessionRunner({ log });
    const runPromise = runner.run(baseReq({
      isNew: false,
      sessionId: 'sess-offline-switch',
      source: { im: 'feishu', userText: '帮我搞' } as never,
    }));
    await vi.waitFor(() => expect(fakeMaker.createSession).toHaveBeenCalledTimes(2));

    expect(h.tryChannelModelGroupOverloadFallback).toHaveBeenCalledWith(
      'sess-offline-switch',
      expect.objectContaining({
        accountUnavailable: true,
        locationUnavailable: true,
        fallbackReason: 'unavailable',
      }),
    );
    expect(fakeMaker.createSession.mock.calls[0]?.[0]).toMatchObject({ agentDeviceId: 'peer-mac-mini' });
    expect(fakeMaker.createSession.mock.calls[1]?.[0]).not.toHaveProperty('agentDeviceId');

    h.eventCbs.get('sess-offline-switch')!({ type: 'text', data: { text: '已切到在线电脑完成。', isFinal: true } });
    h.eventCbs.get('sess-offline-switch')!({ type: 'done', data: null });
    const outcome = await runPromise;

    expect(outcome.status).toBe('ok');
    expect(outcome.finalText).toContain('已切到在线电脑完成。');
    expect(lockHeld).toBe(false);
  });

  it('emits localized source switch progress after pre-dispatch acquirePendingAgentSwitch recovery', async () => {
    setMainLocale('zh-CN');
    const { getSessionRowSnapshot } = await import('../../localDb/sessionDispatchSnapshot.js');
    h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
    let attempt = 0;
    h.acquirePendingAgentSwitch.mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline');
      }
      return () => {};
    });
    h.tryChannelModelGroupOverloadFallback.mockResolvedValueOnce({
      outcome: 'switched',
      sourceSwitch: { from: 'Claude · Mac mini', to: 'Claude · Mac Studio' },
    });
    vi.mocked(getSessionRowSnapshot).mockResolvedValueOnce({
      providerId: 'anthropic',
      agentDeviceId: null,
    } as never);
    fakeMaker.getSessionMeta.mockResolvedValueOnce({
      workDir: 'D:/repo',
      model: 'claude-opus-4-7',
      agentKind: 'claude-code',
      permissionMode: 'bypassPermissions',
      sdkSessionId: 'sdk-predispatch-notice',
      agentDeviceId: undefined,
    });
    const localSession = makeManualSession('sess-predispatch-notice');
    fakeMaker.createSession.mockResolvedValueOnce(localSession);

    const progressUpdates: string[] = [];
    const runner = createMakerHookSessionRunner({ log });
    const runPromise = runner.run(baseReq({
      isNew: false,
      sessionId: 'sess-predispatch-notice',
      source: { im: 'telegram', userText: '帮我搞' } as never,
      onProgress: (text: string) => {
        progressUpdates.push(text);
      },
    }));
    await vi.waitFor(() => expect(progressUpdates.some((text) => text.includes('已换到 Claude · Mac Studio 继续'))).toBe(true));

    h.eventCbs.get('sess-predispatch-notice')!({ type: 'text', data: { text: '预派发切源完成。', isFinal: true } });
    h.eventCbs.get('sess-predispatch-notice')!({ type: 'done', data: null });
    const outcome = await runPromise;

    expect(outcome.status).toBe('ok');
    expect(outcome.finalText).toContain('预派发切源完成。');
    expect(progressUpdates.some((text) => text.includes('Claude · Mac mini 连不上，已换到 Claude · Mac Studio 继续'))).toBe(true);
  });

  it.each([
    { failure: undefined, code: undefined },
    { failure: new Error('ACP endpoint did not exit'), code: 'endpoint_exit_timeout' },
    { failure: Object.assign(new Error('private-detail'), { code: 'ERR_IPC_CHANNEL_CLOSED' }), code: 'ipc_channel_closed' },
    { failure: Object.assign(new Error('private-detail'), { code: 'private-code' }), code: 'unknown' },
  ])('retires a poisoned Antigravity runtime after stale model catalog retries are exhausted in hook runs ($code)', async ({ failure, code }) => {
    vi.useFakeTimers();
    try {
      const agyProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
      const staleCatalogError = {
        message: 'ACP session/prompt failed (-32603): failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found',
        reason: 'acp-request-failed',
        isTerminal: true,
      };
      h.readImDefaultSettings.mockReturnValue({
        ...IM_DEFAULT_SETTINGS,
        agentKind: 'acp',
        agents: {
          ...IM_DEFAULT_SETTINGS.agents,
          acp: { providerId: agyProvider, model: 'gemini-4-neon', effort: 'high', agentDeviceId: null },
        },
      });
      h.canSwitchTaskAccount.mockResolvedValue(false);
      h.canUseModelGroupOverloadFallback.mockResolvedValue(false);
      h.prepareUnhealthy.mockResolvedValue(false);

      const sessionsMod = await import('../../localDb/sessionDispatchSnapshot.js');
      const sentMessages: unknown[] = [];
      const createdOpts: Array<{ id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }> = [];
      const makeAttemptAcpSession = (id: string) => {
        const s = Object.assign(makeManualSession(id), {
          agentKind: 'acp' as const,
          resumedFromNativeSession: false,
          hasStartedClosing: () => false,
        });
        const origSend = s.send;
        s.send = vi.fn(async (msg: unknown, opts?: Parameters<typeof origSend>[1]) => {
          sentMessages.push(msg);
          return origSend(msg as never, opts ?? {});
        }) as typeof s.send;
        return s;
      };

      const sid = 'sess-hook-agy-catalog-exhausted';
      const firstSession = makeAttemptAcpSession(sid);
      const secondSession = makeAttemptAcpSession(sid);
      const thirdSession = makeAttemptAcpSession(sid);
      let liveSession: ReturnType<typeof makeAttemptAcpSession> | undefined;
      let createCount = 0;
      const seq = [firstSession, secondSession, thirdSession];
      fakeMaker.getSession.mockImplementation(() => liveSession);
      fakeMaker.createSession.mockImplementation(async (opts: { id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }) => {
        createdOpts.push({ ...opts });
        const next = seq[createCount] ?? thirdSession;
        createCount += 1;
        liveSession = next;
        return next;
      });
      fakeMaker.closeSession.mockImplementation(async () => {
        const terminal = liveSession === thirdSession;
        liveSession = undefined;
        if (terminal && failure) throw failure;
      });
      vi.mocked(sessionsMod.getSessionRowSnapshot).mockResolvedValue({
        status: 'active',
        agentKind: 'acp',
        model: 'gemini-4-neon',
        effort: 'high',
        providerId: agyProvider,
        sdkSessionId: null,
      } as never);

      const runner = createMakerHookSessionRunner({ log });
      const run = runner.run(baseReq({
        sessionId: sid,
        isNew: true,
        prompt: 'first beat catalog test',
        source: { im: 'slack', userText: 'first beat catalog test' } as never,
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(createdOpts).toHaveLength(1);

      h.eventCbs.get(sid)!({ type: 'error', data: staleCatalogError });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(createdOpts).toHaveLength(2);
      expect(fakeMaker.closeSession).toHaveBeenCalledTimes(1);
      expect(String((sentMessages[1] as { content?: unknown })?.content)).toContain('first beat catalog test');

      secondSession.resumedFromNativeSession = true;
      h.eventCbs.get(sid)!({ type: 'error', data: staleCatalogError });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(createdOpts).toHaveLength(3);
      expect(fakeMaker.closeSession).toHaveBeenCalledTimes(2);
      expect(String((sentMessages[2] as { content?: unknown })?.content)).toContain('first beat catalog test');

      thirdSession.resumedFromNativeSession = true;
      h.eventCbs.get(sid)!({ type: 'error', data: staleCatalogError });
      await vi.advanceTimersByTimeAsync(10_000);

      const outcome = await run;
      expect(outcome.status).toBe('error');
      expect(fakeMaker.closeSession).toHaveBeenCalledTimes(3);
      expect(fakeMaker.closeSession).toHaveBeenLastCalledWith(sid, 'runtime-refresh');
      expect(liveSession).toBeUndefined();
      if (code) {
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(`stage=closeSession code=${code}`));
        expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/private-detail|private-code/);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes persisted sdkSessionId and rebuilds live ACP runtime on same-source Antigravity 404/400 retry while respecting non-Antigravity, runtime overrides, and archived rows', async () => {
    setMainLocale('zh-CN');
    vi.useFakeTimers();
    try {
      const agyProvider = 'acp-plugin:_root__cindy-antigravity-acp:agy';
      const agy404Error = {
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
        reason: 'acp-request-failed',
        isTerminal: true,
      };
      const agy400Error = {
        message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
        reason: 'acp-request-failed',
        isTerminal: true,
      };
      h.readImDefaultSettings.mockReturnValue({
        ...IM_DEFAULT_SETTINGS,
        agentKind: 'acp',
        agents: {
          ...IM_DEFAULT_SETTINGS.agents,
          acp: { providerId: agyProvider, model: 'claude-opus-5-5', effort: 'high', agentDeviceId: null },
        },
      });
      h.canSwitchTaskAccount.mockResolvedValue(false);
      h.canUseModelGroupOverloadFallback.mockResolvedValue(true);
      h.prepareUnhealthy.mockResolvedValue(false);

      const sessionsMod = await import('../../localDb/sessionDispatchSnapshot.js');
      const sentMessages: unknown[] = [];
      const createdOpts: Array<{ id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }> = [];
      const makeAttemptAcpSession = (id: string) => {
        const s = Object.assign(makeManualSession(id), {
          agentKind: 'acp' as const,
          hasStartedClosing: () => false,
        });
        const origSend = s.send;
        s.send = vi.fn(async (msg: unknown, opts?: Parameters<typeof origSend>[1]) => {
          sentMessages.push(msg);
          return origSend(msg as never, opts ?? {});
        }) as typeof s.send;
        return s;
      };

      const firstSession = makeAttemptAcpSession('sess-hook-agy-404');
      const secondSession = makeAttemptAcpSession('sess-hook-agy-404');
      fakeMaker.getSession.mockReturnValue(undefined);
      fakeMaker.createSession
        .mockImplementationOnce(async (opts: { id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }) => {
          createdOpts.push({ ...opts });
          return firstSession;
        })
        .mockImplementationOnce(async (opts: { id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }) => {
          createdOpts.push({ ...opts });
          return secondSession;
        });
      vi.mocked(sessionsMod.getSessionRowSnapshot).mockResolvedValueOnce({
        status: 'active',
        agentKind: 'acp',
        model: 'claude-opus-5-5',
        effort: 'high',
        providerId: agyProvider,
        sdkSessionId: 'b0e5a50e-ae75-49e6-a347-dab323c1912b',
      } as never);

      const runner = createMakerHookSessionRunner({ log });
      const runPromise = runner.run(baseReq({
        sessionId: 'sess-hook-agy-404',
        isNew: true,
        prompt: '看看这个是不是我们的问题？',
        source: { im: 'slack', userText: '看看这个是不是我们的问题？' } as never,
      }));
      await vi.advanceTimersByTimeAsync(0);

      h.eventCbs.get('sess-hook-agy-404')!({ type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'tu-agy-1', input: {} } });
      h.eventCbs.get('sess-hook-agy-404')!({ type: 'error', data: agy404Error });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(createdOpts).toHaveLength(2);
      expect(createdOpts[0]?.resumeSessionId).toBeUndefined();
      expect(createdOpts[1]?.resumeSessionId).toBe('b0e5a50e-ae75-49e6-a347-dab323c1912b');
      expect(createdOpts[1]?.providerId).toBe(agyProvider);
      expect(sentMessages).toHaveLength(2);
      expect(String((sentMessages[1] as { content: unknown }).content)).toContain('previous turn errored partway');

      h.eventCbs.get('sess-hook-agy-404')!({ type: 'text', data: { text: '已恢复并完成分析。', isFinal: true } });
      h.eventCbs.get('sess-hook-agy-404')!({ type: 'done', data: null });
      const outcome = await runPromise;
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).toContain('已恢复并完成分析。');

      createdOpts.length = 0;
      sentMessages.length = 0;
      fakeMaker.closeSession.mockClear();
      h.canUseModelGroupOverloadFallback.mockResolvedValue(false);
      const liveFailingSession = makeAttemptAcpSession('sess-hook-agy-live');
      const rebuiltSession = makeAttemptAcpSession('sess-hook-agy-live');
      fakeMaker.getSession.mockReturnValue(liveFailingSession);
      fakeMaker.createSession
        .mockImplementationOnce(async (opts: { id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }) => {
          createdOpts.push({ ...opts });
          return liveFailingSession;
        })
        .mockImplementationOnce(async (opts: { id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }) => {
          createdOpts.push({ ...opts });
          return rebuiltSession;
        });
      vi.mocked(sessionsMod.getSessionRowSnapshot).mockResolvedValueOnce({
        status: 'active',
        agentKind: 'acp',
        model: 'claude-opus-5-5',
        effort: 'high',
        providerId: agyProvider,
        sdkSessionId: 'native-agy-live-1',
      } as never);

      const singleSourceRun = runner.run(baseReq({
        sessionId: 'sess-hook-agy-live',
        isNew: true,
        prompt: '排查单源反重力 400',
        source: { im: 'slack', userText: '排查单源反重力 400' } as never,
      }));
      await vi.advanceTimersByTimeAsync(0);
      h.eventCbs.get('sess-hook-agy-live')!({ type: 'tool_use', data: { toolName: 'Read', toolUseId: 'tu-agy-2', input: {} } });
      h.eventCbs.get('sess-hook-agy-live')!({ type: 'error', data: agy400Error });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(fakeMaker.closeSession).toHaveBeenCalledWith('sess-hook-agy-live', 'runtime-refresh');
      expect(createdOpts).toHaveLength(2);
      expect(createdOpts[1]?.resumeSessionId).toBe('native-agy-live-1');

      h.eventCbs.get('sess-hook-agy-live')!({ type: 'text', data: { text: '单源重建完成。', isFinal: true } });
      h.eventCbs.get('sess-hook-agy-live')!({ type: 'done', data: null });
      const singleSourceOutcome = await singleSourceRun;
      expect(singleSourceOutcome.status).toBe('ok');
      expect(singleSourceOutcome.finalText).toContain('单源重建完成。');

      createdOpts.length = 0;
      sentMessages.length = 0;
      const archivedSession = makeAttemptAcpSession('sess-hook-agy-archived');
      fakeMaker.getSession.mockReturnValue(undefined);
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }) => {
        createdOpts.push({ ...opts });
        return archivedSession;
      });
      vi.mocked(sessionsMod.getSessionRowSnapshot).mockResolvedValueOnce({
        status: 'archived',
        agentKind: 'acp',
        model: 'claude-opus-5-5',
        providerId: agyProvider,
        sdkSessionId: 'archived-sdk-1',
      } as never);
      const archivedRun = runner.run(baseReq({
        sessionId: 'sess-hook-agy-archived',
        isNew: true,
        prompt: '归档任务不该重建',
        source: { im: 'slack', userText: '归档任务不该重建' } as never,
      }));
      await vi.advanceTimersByTimeAsync(0);
      h.eventCbs.get('sess-hook-agy-archived')!({ type: 'tool_use', data: { toolName: 'Read', toolUseId: 'tu-arch-1', input: {} } });
      h.eventCbs.get('sess-hook-agy-archived')!({ type: 'error', data: agy404Error });
      await vi.advanceTimersByTimeAsync(5_000);
      const archivedOutcome = await archivedRun;
      expect(archivedOutcome.status).toBe('error');
      expect(createdOpts).toHaveLength(1);

      createdOpts.length = 0;
      sentMessages.length = 0;
      const freshFailSession = makeAttemptAcpSession('sess-hook-agy-fresh');
      fakeMaker.getSession.mockReturnValue(undefined);
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }) => {
        createdOpts.push({ ...opts });
        return freshFailSession;
      });
      const freshBeatRun = runner.run(baseReq({
        sessionId: 'sess-hook-agy-fresh',
        isNew: true,
        prompt: '首拍零进展 404 快速失败',
        source: { im: 'slack', userText: '首拍零进展 404 快速失败' } as never,
      }));
      await vi.advanceTimersByTimeAsync(0);
      h.eventCbs.get('sess-hook-agy-fresh')!({ type: 'error', data: agy404Error });
      await vi.advanceTimersByTimeAsync(5_000);
      const freshBeatOutcome = await freshBeatRun;
      expect(freshBeatOutcome.status).toBe('error');
      expect(createdOpts).toHaveLength(1);
      expect(sentMessages).toHaveLength(1);

      createdOpts.length = 0;
      sentMessages.length = 0;
      fakeMaker.closeSession.mockClear();
      const nonAgyProvider = 'acp-plugin:grok-acp:grok';
      fakeMaker.getSessionMeta.mockResolvedValueOnce({
        workDir: 'D:/repo',
        model: 'grok-4.7',
        effort: 'high',
        fastMode: false,
        sdkSessionId: 'grok-sdk-1',
        agentKind: 'acp' as never,
        providerId: nonAgyProvider,
        permissionMode: 'bypassPermissions',
        agentDeviceId: null,
      } as never);
      vi.mocked(sessionsMod.getSessionRowSnapshot).mockResolvedValueOnce({
        status: 'active',
        agentKind: 'acp',
        model: 'grok-4.7',
        providerId: nonAgyProvider,
        sdkSessionId: 'grok-sdk-1',
      } as never);
      const nonAgySession = makeAttemptAcpSession('sess-hook-non-agy');
      fakeMaker.getSession.mockReturnValue(nonAgySession);
      fakeMaker.createSession.mockImplementationOnce(async (opts: { id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }) => {
        createdOpts.push({ ...opts });
        return nonAgySession;
      });
      const nonAgyRun = runner.run(baseReq({
        sessionId: 'sess-hook-non-agy',
        isNew: false,
        prompt: '非反重力 ACP 不误判',
        source: { im: 'slack', userText: '非反重力 ACP 不误判' } as never,
      }));
      await vi.advanceTimersByTimeAsync(0);
      h.eventCbs.get('sess-hook-non-agy')!({ type: 'tool_use', data: { toolName: 'Read', toolUseId: 'tu-grok-1', input: {} } });
      h.eventCbs.get('sess-hook-non-agy')!({ type: 'error', data: agy404Error });
      await vi.advanceTimersByTimeAsync(5_000);
      const nonAgyOutcome = await nonAgyRun;
      expect(nonAgyOutcome.status).toBe('error');
      expect(fakeMaker.closeSession).not.toHaveBeenCalled();
      expect(createdOpts).toHaveLength(1);

      createdOpts.length = 0;
      sentMessages.length = 0;
      const overrideSid = 'sess-hook-cc-override';
      try {
        acceptSessionRuntimeMutation({
          sessionId: overrideSid,
          source: 'agent',
          deferred: false,
          profile: {
            agentKind: 'claude-code',
            providerId: 'backup-anthropic',
            model: 'claude-override-model',
            effort: 'high',
            fastMode: true,
          },
        });
        fakeMaker.getSessionMeta.mockResolvedValueOnce({
          workDir: 'D:/repo',
          model: 'claude-old-baseline',
          effort: 'low',
          fastMode: false,
          sdkSessionId: 'cc-sdk-1',
          agentKind: 'claude-code',
          permissionMode: 'bypassPermissions',
          agentDeviceId: null,
        } as never);
        vi.mocked(sessionsMod.getSessionRowSnapshot)
          .mockResolvedValueOnce({
            status: 'active',
            agentKind: 'cc',
            model: 'claude-old-baseline',
            effort: 'low',
            fastMode: false,
            providerId: 'old-baseline-provider',
            sdkSessionId: 'cc-sdk-1',
          } as never)
          .mockResolvedValueOnce({
            status: 'active',
            agentKind: 'cc',
            model: 'claude-old-baseline',
            effort: 'low',
            fastMode: false,
            providerId: 'old-baseline-provider',
            sdkSessionId: 'cc-sdk-2',
          } as never);
        const ccAttempt1 = makeManualSession(overrideSid);
        const ccAttempt2 = makeManualSession(overrideSid);
        fakeMaker.createSession
          .mockImplementationOnce(async (opts: { id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }) => {
            createdOpts.push({ ...opts });
            return ccAttempt1;
          })
          .mockImplementationOnce(async (opts: { id?: string; resumeSessionId?: string; providerId?: string | null; model?: string }) => {
            createdOpts.push({ ...opts });
            return ccAttempt2;
          });
        const overrideRun = runner.run(baseReq({
          sessionId: overrideSid,
          isNew: false,
          prompt: '保留内存覆写',
          source: { im: 'slack', userText: '保留内存覆写' } as never,
        }));
        await vi.advanceTimersByTimeAsync(0);
        h.eventCbs.get(overrideSid)!({
          type: 'error',
          data: { message: 'overloaded_error', reason: 'upstream-overload', isTerminal: true },
        });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(createdOpts).toHaveLength(2);
        expect(createdOpts[1]?.providerId).toBe('backup-anthropic');
        expect(createdOpts[1]?.model).toBe('claude-override-model');
        expect(createdOpts[1]?.resumeSessionId).toBe('cc-sdk-2');
        h.eventCbs.get(overrideSid)!({ type: 'text', data: { text: '保留覆写完成。', isFinal: true } });
        h.eventCbs.get(overrideSid)!({ type: 'done', data: null });
        expect((await overrideRun).status).toBe('ok');
      } finally {
        clearSessionRuntimeControlState(overrideSid);
      }
    } finally {
      h.canSwitchTaskAccount.mockReset().mockResolvedValue(false);
      h.canUseModelGroupOverloadFallback.mockReset().mockResolvedValue(false);
      fakeMaker.getSession.mockReset();
      fakeMaker.closeSession.mockClear();
      vi.useRealTimers();
    }
  });
});

describe('on-demand official project runner', () => {
  const group = {
    source: { im: 'feishu' },
    laneKind: 'group',
    workspaceAlias: 'repo',
    origin: { connectionId: 'feishu', connectionName: 'Feishu', externalKey: 'feishu:topic:cli_app:oc_chat:om_root:ou_user:g1' },
  } as const;
  const fullAccess = { workspace: 'repo', model: null, agentKind: null, effort: null, permissionMode: 'bypassPermissions' };

  function access() {
    return {
      root: 'D:/repo', scratch: async () => 'D:/dialogue/2026-01-01/sess-new',
      assertCurrent: vi.fn(), activated: vi.fn(),
      prepare: vi.fn(async () => ({ path: 'D:/repo/.cindy-worktrees/feature', cleanup: vi.fn(async () => {}) })),
    };
  }

  function querySession(requestCheckout: boolean, workDir = 'D:/dialogue/2026-01-01/sess-new') {
    fakeMaker.createSession.mockImplementationOnce(async opts => {
      const query = (opts as { imProjectQuery: { requested: boolean } }).imProjectQuery;
      const session = makeFakeSession('sess-new');
      session.workDir = workDir;
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation(async (...args) => {
        query.requested = requestCheckout;
        return send(...args);
      });
      return Object.assign(session, { imProjectQuery: query });
    });
  }

  it('starts read only in a scratch directory and passes the repo as a read grant', async () => {
    const projectAccess = access();
    querySession(false);
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: projectAccess.root, projectAccess }));
    expect(result.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      workingDir: 'D:/dialogue/2026-01-01/sess-new', projectDir: 'D:/repo', extraDirs: ['D:/repo'], readOnlyTools: true,
      imProjectQuery: expect.objectContaining({ allowGroupHistory: false, imLazyWorktree: true }),
    }));
    expect(projectAccess.prepare).not.toHaveBeenCalled();
  });

  it.each(['pi', 'claude-code', 'codex', 'shared-claude'] as const)(
    'sends the authorized root rules once in the first query (%s)',
    async (route) => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hook-rules-')));
      const originalAgent = h.resolvedConfig.agentKind;
      try {
        const repo = path.join(root, 'repo');
        const scratch = path.join(root, 'scratch');
        await Promise.all([repo, scratch].map((dir) => fs.mkdir(dir)));
        const marker = 'ROOT_RULE_28424_FIRST_QUERY_63D5F9';
        await Promise.all([
          fs.writeFile(path.join(repo, 'AGENTS.md'), marker),
          fs.writeFile(path.join(root, 'AGENTS.md'), 'ANCESTOR_RULE_28424_A0C7'),
          fs.writeFile(path.join(repo, 'CLAUDE.md'), 'OTHER_RULE_28424_F68E'),
        ]);
        const agentKind = route === 'shared-claude' ? 'claude-code' : route;
        Object.assign(h.resolvedConfig, { agentKind });
        if (route === 'shared-claude') {
          h.useActualDefaults = true;
          h.readRemoteRoute.mockResolvedValue({ model: catalogModel('test-model') });
          h.readImDefaultSettings.mockReturnValue({
            agentKind, agents: {
              'claude-code': { providerId: 'owner-provider', model: 'test-model', effort: 'high', agentDeviceId: 'provider-share:owner' },
            },
          });
        }
        const projectAccess = { ...access(), root: repo, scratch: async () => scratch };
        querySession(false, scratch);
        const result = await createMakerHookSessionRunner({ log }).run(baseReq({
          workingDir: repo, projectAccess, ...(route === 'shared-claude' ? {} : { agentKind }),
        }));

        expect(result.status).toBe('ok');
        expect(fakeMaker.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          agentKind, workingDir: scratch, projectDir: repo, extraDirs: [repo], readOnlyTools: true,
          ...(route === 'shared-claude' ? { agentDeviceId: 'provider-share:owner' } : {}),
        }));
        const createdArgs = fakeMaker.createSession.mock.calls[0]?.[0] as
          | { imProjectQuery?: { note?: string } }
          | undefined;
        const createdQueryNote = createdArgs?.imProjectQuery?.note ?? '';
        if (agentKind === 'claude-code') {
          expect(createdQueryNote).toContain('remote custom MCP servers');
        } else {
          expect(createdQueryNote).not.toContain('remote custom MCP servers');
        }
        expect(projectAccess.prepare).not.toHaveBeenCalled();
        const session = await fakeMaker.createSession.mock.results[0].value;
        expect(session.send).toHaveBeenCalledOnce();
        const input = JSON.stringify(session.send.mock.calls[0][0]);
        expect(input.split(marker)).toHaveLength(2);
        expect(input).not.toMatch(/ANCESTOR_RULE_28424|OTHER_RULE_28424/);
        expect(JSON.stringify(fakeMaker.createSession.mock.calls)).not.toContain(marker);
        expect(JSON.stringify(h.createMessage.mock.calls)).not.toContain(marker);
      } finally {
        h.resolvedConfig.agentKind = originalAgent;
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    'missing', 'unreadable', 'io error', 'saving', 'oversized', 'hard-linked',
    ...(process.platform === 'win32' ? [] : ['symlinked', 'redirected root'] as const),
  ] as const)(
    'continues the first query when the rules are %s',
    async (state) => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hook-rules-unavailable-')));
      const marker = 'UNAVAILABLE_RULE_28424_69CF';
      const repo = path.join(root, 'repo');
      const scratch = path.join(root, 'scratch');
      const rules = path.join(repo, 'AGENTS.md');
      const open = fs.open.bind(fs);
      const openRules = vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
        if (file === rules && (state === 'unreadable' || state === 'io error')) {
          throw Object.assign(new Error(`Could not read ${rules} (${marker})`), {
            code: state === 'unreadable' ? 'EACCES' : 'EIO',
          });
        }
        if (file === rules && state === 'redirected root') {
          await fs.rename(repo, path.join(root, 'original-repo'));
          await fs.symlink(root, repo);
        }
        const handle = await open(file, flags, mode);
        if (file === rules && state === 'saving') {
          const stat = handle.stat.bind(handle);
          vi.spyOn(handle, 'stat').mockImplementationOnce(async (...args) => {
            const initial = await stat(...args);
            await fs.appendFile(rules, 'Updated while reading');
            return initial;
          });
        }
        return handle;
      });
      try {
        await Promise.all([repo, scratch].map((dir) => fs.mkdir(dir)));
        const outside = path.join(root, 'AGENTS.md');
        await fs.writeFile(outside, marker);
        if (state === 'hard-linked') await fs.link(outside, rules);
        else if (state === 'symlinked') await fs.symlink(outside, rules);
        else if (state !== 'missing') {
          await fs.writeFile(rules, state === 'oversized' ? marker.repeat(2048) : marker);
        }
        const projectAccess = { ...access(), root: repo, scratch: async () => scratch };
        querySession(false, scratch);
        const result = await createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: repo, projectAccess }));

        expect(result.status).toBe('ok');
        expect(fakeMaker.createSession).toHaveBeenCalledOnce();
        expect(projectAccess.prepare).not.toHaveBeenCalled();
        expect(openRules.mock.calls.filter(([file]) => file === rules)).toHaveLength(1);
        const session = await fakeMaker.createSession.mock.results[0].value;
        expect(session.send).toHaveBeenCalledOnce();
        expect(JSON.stringify(session.send.mock.calls[0][0])).toContain('Read the authorized project');
        expect(JSON.stringify(session.send.mock.calls[0][0])).not.toContain(marker);
        if (state === 'unreadable' || state === 'io error') await readProjectQueryRules(repo, log);
        const warnings = log.warn.mock.calls.map(([message]) => String(message))
          .filter((message) => message.startsWith('hook project query rules unavailable'));
        expect(warnings).toEqual(state === 'unreadable' ? ['hook project query rules unavailable stage=read-file code=EACCES']
          : state === 'io error' ? ['hook project query rules unavailable stage=read-file code=EIO'] : []);
      } finally {
        openRules.mockRestore();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])('starts a group with explicit project full access in an isolated checkout (shared provider %s)', async shared => {
    h.useActualDefaults = true;
    h.getWorkspacePref.mockReturnValue(fullAccess);
    if (shared) {
      h.readRemoteRoute.mockResolvedValue({ model: catalogModel('test-model') });
      h.getWorkspaceProviderSource.mockReturnValue('owner-provider');
      h.agentDeviceId = 'provider-share:owner';
    }
    const projectAccess = access();
    const checkout = 'D:/repo/.cindy-worktrees/feature';
    fakeMaker.createSession.mockImplementationOnce(async () => ({ ...makeFakeSession('sess-new'), workDir: checkout }));
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({ ...group, workingDir: projectAccess.root, projectAccess }));
    expect(result.status).toBe('ok');
    expect(projectAccess.prepare).toHaveBeenCalledTimes(1);
    expect(projectAccess.activated).toHaveBeenCalledWith(checkout);
    const options = fakeMaker.createSession.mock.calls[0]?.[0];
    expect(options).toMatchObject({ workingDir: checkout, permissionMode: 'bypassPermissions' });
    expect(options).not.toHaveProperty('readOnlyTools');
    expect(options).not.toHaveProperty('imProjectQuery');
    if (shared) expect(options).toMatchObject({ agentDeviceId: 'provider-share:owner' });
  });

  it.each(['implicit', 'dispatch', 'auto', 'ask', 'direct'] as const)('keeps the read-only start for %s permissions or chat', async scenario => {
    h.useActualDefaults = true;
    h.isWorkspacePrefsMigrated.mockReturnValue(scenario !== 'dispatch');
    if (scenario === 'direct') h.getWorkspacePref.mockReturnValue(fullAccess);
    if (scenario === 'auto' || scenario === 'ask') h.getWorkspacePref.mockReturnValue({ ...fullAccess, permissionMode: scenario });
    const projectAccess = access();
    querySession(false);
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({
      ...group, workingDir: projectAccess.root, projectAccess,
      ...(scenario === 'dispatch' ? { permissionMode: 'bypassPermissions' } : {}),
      ...(scenario === 'direct' ? { laneKind: 'dm' as const, origin: { ...group.origin, externalKey: 'feishu:dm:cli_app:ou_user:g1' } } : {}),
    }));
    expect(result.status).toBe('ok');
    expect(projectAccess.prepare).not.toHaveBeenCalled();
    expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({ readOnlyTools: true }));
  });

  it('never launches a group in the shared root if the explicit checkout fails', async () => {
    h.getWorkspacePref.mockReturnValue(fullAccess);
    const projectAccess = access();
    projectAccess.prepare.mockRejectedValueOnce(new Error('checkout failed'));
    await expect(createMakerHookSessionRunner({ log }).run(baseReq({ ...group, workingDir: projectAccess.root, projectAccess })))
      .rejects.toThrow('checkout failed');
    expect(fakeMaker.createSession).not.toHaveBeenCalled();
    expect(projectAccess.activated).not.toHaveBeenCalled();
  });

  it('discards the checkout if the project permission is withdrawn during preparation', async () => {
    h.getWorkspacePref.mockReturnValue(fullAccess);
    const projectAccess = access();
    const cleanup = vi.fn(async () => {});
    projectAccess.prepare.mockImplementationOnce(async () => {
      h.getWorkspacePref.mockReturnValue({ ...fullAccess, permissionMode: 'auto' });
      return { path: 'D:/repo/.cindy-worktrees/feature', cleanup };
    });
    await expect(createMakerHookSessionRunner({ log }).run(baseReq({ ...group, workingDir: projectAccess.root, projectAccess })))
      .rejects.toThrow(imText('imBot.text.hook.dispatch.worktreeRetry'));
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(projectAccess.activated).not.toHaveBeenCalled();
    expect(fakeMaker.createSession).not.toHaveBeenCalled();
  });

  it.each([
    ['slack:T1:C1:1700000000.000100', true],
    ['team-slack:G1:1.1', true],
    ['T1:C1:1.1', true],
    ['slack:dm:T1:U1:g0', false],
    ['slack:T1:D1:1.1', false],
    ['slack:unknown', false],
  ] as const)('only prepares explicitly authorized Slack channel threads for %s', async (externalKey, checkout) => {
    h.getWorkspacePref.mockReturnValue(fullAccess);
    const projectAccess = access();
    if (checkout) {
      fakeMaker.createSession.mockImplementationOnce(async () => ({
        ...makeFakeSession('sess-new'), workDir: 'D:/repo/.cindy-worktrees/feature',
      }));
    } else {
      querySession(false);
    }
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({
      workingDir: projectAccess.root, projectAccess, workspaceAlias: 'repo',
      source: { im: 'slack', teamId: 'T1' }, origin: { connectionId: 'slack', connectionName: 'Slack', externalKey },
    }));
    expect(result.status).toBe('ok');
    expect(projectAccess.prepare).toHaveBeenCalledTimes(checkout ? 1 : 0);
  });

  it('lets a read-only project task open the files and images sent with the message', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hook-readonly-')));
    try {
      const scratch = path.join(root, 'scratch');
      const repo = path.join(root, 'repo');
      const attachmentRoot = path.join(root, 'hook-attachments');
      const otherTask = path.join(attachmentRoot, 'sess-other', 'private.md');
      const blob = (char: string) => path.join(root, 'blobs', char.repeat(2), `${char.repeat(64)}.png`);
      await Promise.all([scratch, repo, path.dirname(otherTask), path.dirname(blob('a')), path.dirname(blob('b'))]
        .map((dir) => fs.mkdir(dir, { recursive: true })));
      await Promise.all([otherTask, blob('a'), blob('b')].map((file) => fs.writeFile(file, 'fixture')));
      cindyMock.resolveSafe.mockReturnValueOnce({ absPath: blob('a'), mimeType: 'image/png', hash: 'a'.repeat(64) });
      const projectAccess = { ...access(), root: repo, scratch: async () => scratch };
      querySession(false, scratch);

      const result = await createSessionRunner({ log, attachmentRoot: () => attachmentRoot }).run(baseReq({
        workingDir: repo,
        projectAccess,
        attachments: [
          { name: 'plan.md', mimeType: 'text/markdown', dataBase64: Buffer.from('# plan').toString('base64') },
          { name: 'shot.png', mimeType: 'image/png', dataBase64: Buffer.from('png').toString('base64') },
        ],
        contextImages: [{ absPath: blob('b'), originalName: 'earlier.png', mimeType: 'image/png', author: 'Tom' }],
      }));

      expect(result.status).toBe('ok');
      const { extraDirs } = fakeMaker.createSession.mock.calls[0][0] as { extraDirs: string[] };
      expect(extraDirs).toEqual([repo, path.join(attachmentRoot, 'sess-new')]);
      const session = await fakeMaker.createSession.mock.results[0].value;
      const { content } = session.send.mock.calls[0][0] as { content: UserMessage['content'] };
      const grants = await buildReviewReadGrants(scratch, extraDirs);
      const confined = await confineReadOnlyMessageContent(
        [...(content as UserContentBlock[]), { type: 'file', path: otherTask }],
        scratch,
        grants,
      ) as UserContentBlock[];
      const files = confined.flatMap((block) => (block.type === 'file' ? [block.path] : []));
      expect(files).toHaveLength(1);
      expect(await fs.readFile(files[0]!, 'utf8')).toBe('# plan');
      expect(confined.flatMap((block) => (block.type === 'image' ? [block.path] : []))).toEqual([blob('a'), blob('b')]);
      expect(confined.at(-1)).toEqual({ type: 'text', text: expect.stringContaining('1 attachment(s) omitted') });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('does not grant an attachment directory that points outside the attachment root', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hook-readonly-')));
    try {
      const attachmentRoot = path.join(root, 'hook-attachments');
      const elsewhere = path.join(root, 'elsewhere');
      await fs.mkdir(attachmentRoot);
      await fs.mkdir(elsewhere);
      await fs.symlink(elsewhere, path.join(attachmentRoot, 'sess-new'));
      const projectAccess = access();
      querySession(false);

      const result = await createSessionRunner({ log, attachmentRoot: () => attachmentRoot })
        .run(baseReq({ workingDir: projectAccess.root, projectAccess }));

      expect(result.status).toBe('ok');
      expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({
        extraDirs: ['D:/repo'], readOnlyTools: true,
      }));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('starts a shared-provider project query read only in scratch without preparing a worktree', async () => {
    h.useActualDefaults = true;
    h.readRemoteRoute.mockResolvedValue({ model: catalogModel('test-model') });
    h.readImDefaultSettings.mockReturnValue({
      agentKind: 'claude-code', agents: {
        'claude-code': {
          providerId: 'owner-provider', model: 'test-model', effort: 'high',
          agentDeviceId: 'provider-share:owner',
        },
      },
    });
    const projectAccess = access();
    querySession(false);
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: projectAccess.root, projectAccess }));
    expect(result.status).toBe('ok');
    expect(projectAccess.prepare).not.toHaveBeenCalled();
    expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      agentDeviceId: 'provider-share:owner',
      workingDir: 'D:/dialogue/2026-01-01/sess-new', projectDir: 'D:/repo', extraDirs: ['D:/repo'], readOnlyTools: true,
      imProjectQuery: expect.objectContaining({ imLazyWorktree: true }),
    }));
  });

  it('enables group history in project query only when groupHistoryAccess is provided', async () => {
    const projectAccess = access();
    querySession(false);
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({
      workingDir: projectAccess.root,
      projectAccess,
      groupHistoryAccess: { access: 'lane', provider: 'slack', lane: null },
    }));
    expect(result.status).toBe('ok');
    expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      imProjectQuery: expect.objectContaining({ allowGroupHistory: true, imLazyWorktree: true }),
    }));
  });

  afterEach(async () => {
    const { getSessionRowSnapshot, getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    vi.mocked(getSessionRowSnapshot).mockReset().mockResolvedValue(null);
    vi.mocked(getSessionRowSnapshotStrict).mockReset().mockResolvedValue(null);
  });

  async function persistedQuery(permissionMode?: 'ask' | 'bypassPermissions') {
    const { getSessionRowSnapshot, getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    const workDir = 'D:/dialogue/2026-01-01/sess-new';
    const row = {
      status: 'active', workingDir: workDir, workspaceKind: 'project', projectDir: 'D:/repo',
      title: null, userSendAt: null, providerId: null, permissionMode,
    };
    vi.mocked(getSessionRowSnapshot).mockResolvedValueOnce(row);
    vi.mocked(getSessionRowSnapshotStrict).mockResolvedValueOnce(row);
    fakeMaker.getSessionMeta.mockResolvedValueOnce({ ...await fakeMaker.getSessionMeta(), workDir, permissionMode });
    return row;
  }

  it.each([
    { state: 'new draft', sdkSessionId: null, startedAt: null, endedAt: null, loadsRules: true },
    { state: 'prewarmed draft', sdkSessionId: 'prewarmed-sdk', startedAt: null, endedAt: null, loadsRules: true },
    { state: 'previously started turn', sdkSessionId: null, startedAt: 123, endedAt: null, loadsRules: false },
    { state: 'previously completed turn', sdkSessionId: null, startedAt: null, endedAt: 123, loadsRules: false },
  ])('uses dispatch history to decide whether to load rules ($state)', async ({ sdkSessionId, startedAt, endedAt, loadsRules }) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hook-draft-rules-')));
    try {
      const repo = path.join(root, 'repo');
      const scratch = path.join(root, '2026-01-01', 'sess-new');
      await Promise.all([repo, scratch].map((dir) => fs.mkdir(dir, { recursive: true })));
      const marker = 'DRAFT_ROOT_RULE_28424_3D2C';
      await fs.writeFile(path.join(repo, 'AGENTS.md'), marker);
      const { getSessionRowSnapshot } = await import('../../localDb/sessionDispatchSnapshot.js');
      vi.mocked(getSessionRowSnapshot).mockResolvedValueOnce({
        status: 'active', workingDir: scratch, workspaceKind: 'project', projectDir: repo,
        title: null, userSendAt: 1, providerId: null, sdkSessionId, clearedAt: null,
        activeTurnStartedAt: startedAt, lastTurnEndedAt: endedAt,
      });
      fakeMaker.getSessionMeta.mockResolvedValueOnce({
        ...await fakeMaker.getSessionMeta(), workDir: scratch, sdkSessionId: sdkSessionId ?? undefined,
      });
      const projectAccess = { ...access(), root: repo, scratch: vi.fn(async () => scratch) };
      querySession(false, scratch);
      const result = await createMakerHookSessionRunner({ log }).run(baseReq({ isNew: false, workingDir: repo, projectAccess }));

      expect(result.status).toBe('ok');
      expect(projectAccess.scratch).not.toHaveBeenCalled();
      expect(projectAccess.prepare).not.toHaveBeenCalled();
      expect(fakeMaker.createSession).toHaveBeenCalledOnce();
      const session = await fakeMaker.createSession.mock.results[0].value;
      expect(session.send).toHaveBeenCalledOnce();
      const input = JSON.stringify(session.send.mock.calls[0][0]);
      expect(input.split(marker)).toHaveLength(loadsRules ? 2 : 1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps a more restrictive task read only despite full project access', async () => {
    h.getWorkspacePref.mockReturnValue(fullAccess);
    const projectAccess = access();
    await persistedQuery('ask');
    querySession(false);
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({ ...group, isNew: false, workingDir: projectAccess.root, projectAccess }));
    expect(result.status).toBe('ok');
    expect(projectAccess.prepare).not.toHaveBeenCalled();
    expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({ readOnlyTools: true, permissionMode: 'ask' }));
  });

  it.each([false, true])('rechecks an existing group task before binding its checkout (downgraded %s)', async downgraded => {
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    const projectAccess = access();
    const previous = dbAccount.current;
    const set = vi.fn(() => ({ where: () => ({ run: async () => ({ changes: 1 }) }) }));
    dbAccount.current = { client: { drizzle: { update: () => ({ set }) } } };
    try {
      h.getWorkspacePref.mockReturnValue(fullAccess);
      const row = await persistedQuery('bypassPermissions');
      vi.mocked(getSessionRowSnapshotStrict).mockReset().mockResolvedValueOnce({ ...row, permissionMode: downgraded ? 'ask' : 'bypassPermissions' });
      const checkout = 'D:/repo/.cindy-worktrees/feature';
      if (!downgraded) fakeMaker.createSession.mockImplementationOnce(async () => ({ ...makeFakeSession('sess-new'), workDir: checkout }));
      const run = createMakerHookSessionRunner({ log }).run(baseReq({ ...group, isNew: false, workingDir: projectAccess.root, projectAccess }));
      if (downgraded) {
        await expect(run).rejects.toThrow(imText('imBot.text.hook.dispatch.worktreeRetry'));
        expect(set).not.toHaveBeenCalled();
        expect(fakeMaker.createSession).not.toHaveBeenCalled();
      } else {
        await expect(run).resolves.toMatchObject({ status: 'ok' });
        expect(set).toHaveBeenCalledWith(expect.objectContaining({ sdkSessionId: null, workingDir: checkout, worktreePath: checkout }));
        expect(fakeMaker.createSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-new', workingDir: checkout, resumeSessionId: undefined }));
      }
      expect(projectAccess.prepare).toHaveBeenCalledTimes(1);
    } finally {
      dbAccount.current = previous;
    }
  });

  it.each([false, true])('relaunches after a typed checkout request without replaying user history or acknowledging twice (durable: %s)', async durable => {
    const projectAccess = access();
    const onTurnTerminal = vi.fn();
    const onProviderAccepted = vi.fn();
    const assertInputCurrent = vi.fn();
    const beforeInputProviderStart = vi.fn(async () => {});
    const previous = dbAccount.current;
    const run = vi.fn(async () => ({ changes: 1 }));
    const set = vi.fn(() => ({ where: () => ({ run }) }));
    dbAccount.current = { client: { drizzle: { update: () => ({ set }) } } };
    const lockOrder: string[] = [];
    const releaseInitialContinuationLock = vi.fn(() => {
      lockOrder.push('release-initial');
    });
    const releaseReacquiredLock = vi.fn(() => {
      lockOrder.push('release-reacquired');
    });
    h.acquirePendingAgentSwitch.mockResolvedValueOnce(releaseInitialContinuationLock);
    h.acquirePendingAgentSwitchForDirectSend.mockImplementationOnce(async () => {
      lockOrder.push('reacquire');
      return releaseReacquiredLock;
    });
    projectAccess.prepare.mockImplementationOnce(async () => {
      lockOrder.push('prepare');
      return { path: 'D:/repo/.cindy-worktrees/feature', cleanup: vi.fn(async () => {}) };
    });
    try {
      querySession(true);
      await persistedQuery();
      fakeMaker.createSession.mockImplementationOnce(async () => ({
        ...makeFakeSession('sess-new'), workDir: 'D:/repo/.cindy-worktrees/feature',
      }));
      const result = await createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: projectAccess.root, projectAccess, onProviderAccepted, onTurnTerminal,
        ...(durable ? { inputClientId: 'durable-checkout-input', assertInputCurrent, beforeInputProviderStart } : {}) }));
      expect(result).toMatchObject({ status: 'ok' });
      expect(projectAccess.prepare).toHaveBeenCalledTimes(1);
      expect(lockOrder).toEqual(['release-initial', 'prepare', 'reacquire', 'release-reacquired']);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ sdkSessionId: null, workingDir: 'D:/repo/.cindy-worktrees/feature' }));
      expect(fakeMaker.createSession).toHaveBeenLastCalledWith(expect.objectContaining({
        id: 'sess-new', workingDir: 'D:/repo/.cindy-worktrees/feature', resumeSessionId: undefined,
      }));
      expect(h.createMessage).toHaveBeenCalledTimes(1);
      expect(onTurnTerminal).toHaveBeenCalledTimes(1);
      expect(onProviderAccepted).toHaveBeenCalledTimes(1);
      if (durable) {
        expect(h.createMessage).toHaveBeenCalledWith('sess-new', expect.objectContaining({ clientId: 'durable-checkout-input' }), { acceptInboxInput: true });
        expect(h.beginTurnChangeSetAtDispatch).toHaveBeenCalledTimes(2);
        expect(h.beginTurnChangeSetAtDispatch.mock.calls.every(([, id]) => id === 'durable-checkout-input')).toBe(true);
        expect(assertInputCurrent).toHaveBeenCalled();
        expect(beforeInputProviderStart).toHaveBeenCalledTimes(2);
      }
    } finally {
      dbAccount.current = previous;
    }
  });

  it('cleans up prepared worktree and returns busy when reacquiring send lock reports session running', async () => {
    const projectAccess = access();
    const cleanup = vi.fn(async () => {});
    projectAccess.prepare.mockResolvedValueOnce({ path: 'D:/repo/.cindy-worktrees/feature', cleanup });
    h.acquirePendingAgentSwitchForDirectSend.mockRejectedValueOnce(
      Object.assign(new Error('SESSION_RUNNING: busy'), { code: 'SESSION_RUNNING' }),
    );
    querySession(true);
    await persistedQuery();
    const result = await createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: projectAccess.root, projectAccess }));
    expect(result).toMatchObject({ status: 'error', errorReason: HOOK_SESSION_BUSY_BEFORE_DISPATCH });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(projectAccess.activated).not.toHaveBeenCalled();
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(1);
  });

  it('does not fall back to a writable root on checkout failure', async () => {
    const projectAccess = access();
    querySession(true);
    await persistedQuery();
    projectAccess.prepare.mockRejectedValueOnce(new Error('not enough space'));
    await expect(createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: projectAccess.root, projectAccess })))
      .rejects.toThrow('not enough space');
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(1);
    expect(projectAccess.activated).not.toHaveBeenCalled();
  });

  it('cleans up a prepared worktree when the durable input loses authorization', async () => {
    const projectAccess = access();
    const cleanup = vi.fn(async () => {});
    let authorized = true;
    projectAccess.prepare.mockImplementationOnce(async () => {
      authorized = false;
      return { path: 'D:/repo/.cindy-worktrees/feature', cleanup };
    });
    querySession(true);
    await persistedQuery();
    const assertInputCurrent = () => { if (!authorized) throw new Error('input authorization expired'); };
    await expect(createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: projectAccess.root, projectAccess,
      inputClientId: 'durable-checkout-input', assertInputCurrent, beforeInputProviderStart: async () => {} })))
      .rejects.toThrow('input authorization expired');
    expect(cleanup).toHaveBeenCalledOnce();
    expect(projectAccess.activated).not.toHaveBeenCalled();
    expect(fakeMaker.createSession).toHaveBeenCalledTimes(1);
  });

  it('reuses a Telegram download when a read-only project task continues in a checkout', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hook-download-reuse-')));
    const projectAccess = access();
    const previous = dbAccount.current;
    const run = vi.fn(async () => ({ changes: 1 }));
    const set = vi.fn(() => ({ where: () => ({ run }) }));
    dbAccount.current = { client: { drizzle: { update: () => ({ set }) } } };
    try {
      querySession(true);
      await persistedQuery();
      fakeMaker.createSession.mockImplementationOnce(async () => ({
        ...makeFakeSession('sess-new'), workDir: 'D:/repo/.cindy-worktrees/feature',
      }));
      const ref = { size: 2_000_000_000, id: 'example' };
      let downloads = 0;
      const read = vi.fn(async (_requestId: string, _item: typeof ref, target: string) => {
        downloads += 1;
        if (downloads > 1) throw new Error('TELEGRAM_DISK_FULL');
        await fs.writeFile(target, 'sample');
      });
      const outcome = await createSessionRunner({ log, attachmentRoot: () => root }).run(baseReq({
        workingDir: projectAccess.root,
        projectAccess,
        source: { im: 'telegram', userText: 'change the file' },
        telegramDownload: { requestId: 'dispatch', read },
        attachmentPreparationKey: {},
        attachments: [{ name: 'clip.mp4', mimeType: 'video/mp4', dataBase64: '', telegramDownload: ref }],
      }));
      expect(outcome.status).toBe('ok');
      expect(outcome.finalText).not.toContain('Incoming attachment processing incomplete');
      expect(read).toHaveBeenCalledOnce();
      const first = await fakeMaker.createSession.mock.results[0]!.value;
      const second = await fakeMaker.createSession.mock.results[1]!.value;
      const fileOf = (session: typeof first) => (session.send.mock.calls[0]![0] as {
        content: Array<{ type: string; path?: string }>;
      }).content.find(block => block.type === 'file')?.path;
      expect(fileOf(second)).toBe(fileOf(first));
      expect(await fs.readFile(fileOf(second)!, 'utf8')).toBe('sample');
    } finally {
      dbAccount.current = previous;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('closes an idle ordinary live session on the old directory after prepare before binding the worktree', async () => {
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    const projectAccess = access();
    const cleanup = vi.fn(async () => {});
    const previous = dbAccount.current;
    const run = vi.fn(async () => ({ changes: 1 }));
    const set = vi.fn(() => ({ where: () => ({ run }) }));
    dbAccount.current = { client: { drizzle: { update: () => ({ set }) } } };
    const staleLive = {
      ...makeFakeSession('sess-new'),
      workDir: 'D:/dialogue/2026-01-01/sess-new',
      imProjectQuery: undefined,
    };
    const events: string[] = [];
    const closeSessionIfCurrent = vi.fn(async () => {
      events.push('close');
      return 'closed' as const;
    });
    (fakeMaker as unknown as { closeSessionIfCurrent?: typeof closeSessionIfCurrent }).closeSessionIfCurrent = closeSessionIfCurrent;
    projectAccess.prepare.mockResolvedValueOnce({ path: 'D:/repo/.cindy-worktrees/feature', cleanup });
    h.acquirePendingAgentSwitchForDirectSend.mockImplementationOnce(async () => {
      fakeMaker.getSession.mockReturnValue(staleLive);
      return () => {
        events.push('release');
      };
    });
    run.mockImplementationOnce(async () => {
      events.push('bind');
      return { changes: 1 };
    });
    try {
      querySession(true);
      const row = await persistedQuery();
      vi.mocked(getSessionRowSnapshotStrict).mockResolvedValue(row);
      fakeMaker.createSession.mockImplementationOnce(async () => ({
        ...makeFakeSession('sess-new'),
        workDir: 'D:/repo/.cindy-worktrees/feature',
      }));
      const result = await createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: projectAccess.root, projectAccess }));
      expect(result).toMatchObject({ status: 'ok' });
      expect(closeSessionIfCurrent).toHaveBeenCalledWith(staleLive, 'runtime-refresh', { onlyIfIdle: true });
      expect(events.slice(0, 2)).toEqual(['close', 'bind']);
      expect(cleanup).not.toHaveBeenCalled();
      expect(fakeMaker.createSession).toHaveBeenLastCalledWith(expect.objectContaining({
        id: 'sess-new',
        workingDir: 'D:/repo/.cindy-worktrees/feature',
        resumeSessionId: undefined,
      }));
    } finally {
      delete (fakeMaker as unknown as { closeSessionIfCurrent?: unknown }).closeSessionIfCurrent;
      fakeMaker.getSession.mockReturnValue(undefined);
      vi.mocked(getSessionRowSnapshotStrict).mockReset().mockResolvedValue(null);
      dbAccount.current = previous;
    }
  });

  it('cleans up prepared worktree and returns busy when a live session on the old directory cannot close', async () => {
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    const projectAccess = access();
    const cleanup = vi.fn(async () => {});
    const previous = dbAccount.current;
    const run = vi.fn(async () => ({ changes: 1 }));
    const set = vi.fn(() => ({ where: () => ({ run }) }));
    dbAccount.current = { client: { drizzle: { update: () => ({ set }) } } };
    const busyLive = {
      ...makeFakeSession('sess-new'),
      workDir: 'D:/dialogue/2026-01-01/sess-new',
      imProjectQuery: undefined,
    };
    const closeSessionIfCurrent = vi.fn(async () => undefined as 'closed' | undefined);
    (fakeMaker as unknown as { closeSessionIfCurrent?: typeof closeSessionIfCurrent }).closeSessionIfCurrent = closeSessionIfCurrent;
    projectAccess.prepare.mockResolvedValueOnce({ path: 'D:/repo/.cindy-worktrees/feature', cleanup });
    h.acquirePendingAgentSwitchForDirectSend.mockImplementationOnce(async () => {
      fakeMaker.getSession.mockReturnValue(busyLive);
      return () => {};
    });
    try {
      querySession(true);
      await persistedQuery();
      const result = await createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: projectAccess.root, projectAccess }));
      expect(result).toMatchObject({ status: 'error', errorReason: HOOK_SESSION_BUSY_BEFORE_DISPATCH });
      expect(closeSessionIfCurrent).toHaveBeenCalledWith(busyLive, 'runtime-refresh', { onlyIfIdle: true });
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(set).not.toHaveBeenCalled();
      expect(projectAccess.activated).not.toHaveBeenCalled();
      expect(fakeMaker.createSession).toHaveBeenCalledTimes(1);
    } finally {
      delete (fakeMaker as unknown as { closeSessionIfCurrent?: unknown }).closeSessionIfCurrent;
      fakeMaker.getSession.mockReturnValue(undefined);
      vi.mocked(getSessionRowSnapshotStrict).mockReset().mockResolvedValue(null);
      dbAccount.current = previous;
    }
  });

  it('refreshes switched route after reacquire and aborts without closing if workspace changed during prepare', async () => {
    const { getSessionRowSnapshotStrict } = await import('../../localDb/sessionDispatchSnapshot.js');
    const previous = dbAccount.current;
    const run = vi.fn(async () => ({ changes: 1 }));
    const set = vi.fn(() => ({ where: () => ({ run }) }));
    dbAccount.current = { client: { drizzle: { update: () => ({ set }) } } };
    const closeSessionIfCurrent = vi.fn(async () => 'closed' as 'closed' | undefined);
    (fakeMaker as unknown as { closeSessionIfCurrent?: typeof closeSessionIfCurrent }).closeSessionIfCurrent = closeSessionIfCurrent;
    try {
      const projectAccess = access();
      const cleanup = vi.fn(async () => {});
      const switchedLive = {
        ...makeFakeSession('sess-new'),
        workDir: 'D:/dialogue/2026-01-01/sess-new',
        agentKind: 'codex',
        imProjectQuery: undefined,
      };
      projectAccess.prepare.mockResolvedValueOnce({ path: 'D:/repo/.cindy-worktrees/feature', cleanup });
      h.acquirePendingAgentSwitchForDirectSend.mockImplementationOnce(async () => {
        fakeMaker.getSession.mockReturnValue(switchedLive);
        vi.mocked(getSessionRowSnapshotStrict).mockReset().mockResolvedValue({
          status: 'active',
          workingDir: 'D:/dialogue/2026-01-01/sess-new',
          workspaceKind: 'project',
          projectDir: 'D:/repo',
          title: null,
          userSendAt: null,
          agentKind: 'codex',
          model: 'gpt-5.4',
          effort: 'xhigh',
          fastMode: true,
          providerId: 'openai',
        });
        return () => {};
      });
      closeSessionIfCurrent.mockResolvedValueOnce('closed');
      querySession(true);
      await persistedQuery();
      fakeMaker.createSession.mockImplementationOnce(async () => ({
        ...makeFakeSession('sess-new'),
        workDir: 'D:/repo/.cindy-worktrees/feature',
      }));
      const okResult = await createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: projectAccess.root, projectAccess }));
      expect(okResult).toMatchObject({ status: 'ok' });
      expect(closeSessionIfCurrent).toHaveBeenCalledWith(switchedLive, 'runtime-refresh', { onlyIfIdle: true });
      expect(fakeMaker.createSession).toHaveBeenLastCalledWith(expect.objectContaining({
        id: 'sess-new',
        agentKind: 'codex',
        model: 'gpt-5.4',
        effort: 'xhigh',
        fastMode: true,
        providerId: 'openai',
        workingDir: 'D:/repo/.cindy-worktrees/feature',
        resumeSessionId: undefined,
      }));

      fakeMaker.getSession.mockReturnValue(undefined);
      closeSessionIfCurrent.mockClear();
      set.mockClear();
      const conflictAccess = access();
      const conflictCleanup = vi.fn(async () => {});
      const promotedLive = {
        ...makeFakeSession('sess-new'),
        workDir: 'D:/repo/.cindy-worktrees/other',
        imProjectQuery: undefined,
      };
      conflictAccess.prepare.mockResolvedValueOnce({ path: 'D:/repo/.cindy-worktrees/feature', cleanup: conflictCleanup });
      h.acquirePendingAgentSwitchForDirectSend.mockImplementationOnce(async () => {
        fakeMaker.getSession.mockReturnValue(promotedLive);
        vi.mocked(getSessionRowSnapshotStrict).mockReset().mockResolvedValueOnce({
          status: 'active',
          workingDir: 'D:/repo/.cindy-worktrees/other',
          worktreePath: 'D:/repo/.cindy-worktrees/other',
          workspaceKind: 'project',
          projectDir: 'D:/repo',
          title: null,
          userSendAt: null,
          providerId: null,
        });
        return () => {};
      });
      querySession(true);
      await persistedQuery();
      await expect(createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: conflictAccess.root, projectAccess: conflictAccess })))
        .rejects.toThrow();
      expect(closeSessionIfCurrent).not.toHaveBeenCalled();
      expect(conflictCleanup).toHaveBeenCalledTimes(1);
      expect(set).not.toHaveBeenCalled();

      fakeMaker.getSession.mockReturnValue(undefined);
      closeSessionIfCurrent.mockClear();
      set.mockClear();
      const postCloseAccess = access();
      const postCloseCleanup = vi.fn(async () => {});
      const postCloseLive = {
        ...makeFakeSession('sess-new'),
        workDir: 'D:/dialogue/2026-01-01/sess-new',
        imProjectQuery: undefined,
      };
      postCloseAccess.prepare.mockResolvedValueOnce({ path: 'D:/repo/.cindy-worktrees/feature', cleanup: postCloseCleanup });
      h.acquirePendingAgentSwitchForDirectSend.mockImplementationOnce(async () => {
        fakeMaker.getSession.mockReturnValue(postCloseLive);
        vi.mocked(getSessionRowSnapshotStrict)
          .mockReset()
          .mockResolvedValueOnce({
            status: 'active',
            workingDir: 'D:/dialogue/2026-01-01/sess-new',
            workspaceKind: 'project',
            projectDir: 'D:/repo',
            title: null,
            userSendAt: null,
            permissionMode: 'bypassPermissions',
            providerId: null,
          })
          .mockResolvedValueOnce({
            status: 'active',
            workingDir: null,
            workspaceKind: 'project',
            projectDir: 'D:/repo',
            title: null,
            userSendAt: null,
            permissionMode: 'bypassPermissions',
            providerId: null,
          });
        return () => {};
      });
      closeSessionIfCurrent.mockResolvedValueOnce('closed');
      querySession(true);
      await persistedQuery('bypassPermissions');
      await expect(createMakerHookSessionRunner({ log }).run(baseReq({ workingDir: postCloseAccess.root, projectAccess: postCloseAccess })))
        .rejects.toThrow();
      expect(closeSessionIfCurrent).toHaveBeenCalledTimes(1);
      expect(postCloseCleanup).toHaveBeenCalledTimes(1);
      expect(set).not.toHaveBeenCalled();
      expect(postCloseAccess.activated).not.toHaveBeenCalled();
    } finally {
      delete (fakeMaker as unknown as { closeSessionIfCurrent?: unknown }).closeSessionIfCurrent;
      fakeMaker.getSession.mockReturnValue(undefined);
      vi.mocked(getSessionRowSnapshotStrict).mockReset().mockResolvedValue(null);
      dbAccount.current = previous;
    }
  });
});
