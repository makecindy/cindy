import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubscriptionPoolConfig, SubscriptionProvider } from '../../../shared/subscriptionAccounts.js';
import {
  NATIVE_SUBSCRIPTION_ACCOUNT,
  type AgentEvent,
  type AgentSessionHandle,
  type BaseAgent,
  type NativeSubscriptionAccount,
  type StartSessionOptions,
} from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';

const h = vi.hoisted(() => ({
  owner: 'owner-a:1',
  pools: {} as Partial<Record<SubscriptionProvider, SubscriptionPoolConfig>>,
  bindings: new Map<string, { providerId: SubscriptionProvider; accountId: string; via?: string }>(),
  cooling: {} as Record<string, Record<string, Record<string, number>>>,
  storedUsage: new Map<string, object | null>(),
  usage: vi.fn(),
  read: vi.fn(),
  routedAccount: null as string | null,
  reserve: undefined as number | undefined,
  routeAllowed: true,
  autoSwitch: true,
  mixed: false,
  boundaryPending: false,
  readBlockReasonSpy: vi.fn(),
  acquireSpy: vi.fn(),
}));

vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => [h.owner, ...parts].join('/'),
  activeOwnerScopeKey: () => h.owner,
  getActiveAppSession: () => ({ dataOwnerId: h.owner }),
  getDataOwnerLifetime: () => 1,
  isAppSessionBoundaryPending: () => h.boundaryPending,
}));

vi.mock('../../maker-host/nativeProviderAuthBinding.js', () => ({
  bindNativeProviderAuth: vi.fn(),
  isNativeProviderAuthBound: () => true,
  isNativeProviderAuthSharedSystemCredential: () => true,
}));

vi.mock('../../maker-host/codex-home-path.js', () => ({
  getCodexHome: () => '/existing-cindy/codex-home',
}));

vi.mock('../../maker-host/model-disable-store.js', () => ({
  copyProviderDisableOverrides: vi.fn(),
}));

vi.mock('../../security/localCredentialDirProtection.js', () => ({
  hardenLocalCredentialDirectory: vi.fn(async () => {}),
}));

vi.mock('../../provider-group/coolingStore.js', () => ({
  readProviderGroupCooling: () => ({}),
  writeProviderGroupCooling: async () => undefined,
  readSubscriptionAccountCooling: () => h.cooling,
  writeSubscriptionAccountCooling: async (next: Record<string, Record<string, Record<string, number>>>) => {
    h.cooling = next;
  },
  clearSubscriptionAccountCooling: async () => undefined,
}));

vi.mock('../../usage/accountUsageStorage.js', () => ({
  readStoredAccountUsage: async (kind: string, id: string) => structuredClone(h.storedUsage.get(`${kind}:${id}`) ?? null),
  writeStoredAccountUsage: async (kind: string, id: string, value: object | null, current = () => true) => {
    if (current()) h.storedUsage.set(`${kind}:${id}`, structuredClone(value));
  },
}));

vi.mock('../nativeCli.js', () => ({
  readNativeAccount: h.read,
  readExistingLogin: async () => ({ login: { identity: (await h.read()).identity } }),
  codexAccountRpc: vi.fn(async (_directory: string, method: string) =>
    method === 'model/list'
      ? { data: [{ id: 'gpt-6' }, { id: 'chatgpt/gpt-6' }], nextCursor: null }
      : {}),
  readNativeCodexTokens: vi.fn(async () => ({ canDispatch: () => false })),
  readNativeAccountUsage: h.usage,
  loginNativeAccount: vi.fn(),
  createNativeLongLivedToken: vi.fn(),
  removeNativeLongLivedToken: vi.fn(),
  readLegacyCodexAccount: vi.fn(),
  loginLegacyCodexAccount: vi.fn(),
  readLegacyCodexProviderAccount: vi.fn(),
  loginLegacyCodexProviderAccount: vi.fn(),
}));

vi.mock('../legacyAccountAccess.js', () => ({
  legacyCodexAccountCanRun: () => true,
  openAiRouteAllowsModel: () => true,
  subscriptionRouteAllowsModel: () => h.routeAllowed,
  setLegacyCodexAccountPaused: vi.fn(),
}));

vi.mock('../apiKeyMembers.js', () => ({
  apiKeyMemberForConnection: () => undefined,
  apiKeyPoolMember: () => undefined,
  apiKeyPoolMembers: () => h.mixed ? [{ id: 'api' }] : [],
  hasApiKeyPoolWithMultipleMembers: () => false,
  apiKeyPoolAllowsAutoSwitch: () => h.autoSwitch,
  legacyApiKeyPoolBinding: () => undefined,
  poolDispatchOrder: (_provider: string, accounts: { id: string }[]) => accounts,
}));

vi.mock('../placement.js', () => ({
  accountProviderId: (kind: string) => kind,
  providerAccounts: <T extends { id: string }>(_kind: string, accounts: readonly T[]) => [...accounts],
  accountSiblings: <T extends { id: string }>(_kind: string, accounts: readonly T[]) => [...accounts],
  readMergedLegacyCodexAccountId: () => undefined,
  resolveSubscriptionPoolProvider: (providerId: string | null | undefined) =>
    providerId === 'openai' || providerId === 'anthropic'
      ? { kind: providerId, providerId, ownAccount: 'default' }
      : null,
  pinnedOwnAccount: () => undefined,
  readMergedProviderAccount: () => undefined,
  accountOwnProvider: (kind: string, accountId: string) => (accountId === 'default' ? kind : undefined),
  placeSubscriptionAccount: vi.fn(async () => undefined),
  discardUnusedSubscriptionAccountPlacement: vi.fn(async () => undefined),
  createSubscriptionProvider: vi.fn(),
  deleteCreatedSubscriptionProvider: vi.fn(),
  renameCreatedSubscriptionProvider: vi.fn(),
  readSubscriptionAccountName: () => undefined,
  writeSubscriptionAccountName: vi.fn(async () => undefined),
  readProviderStrategy: () => undefined,
  writeProviderStrategy: vi.fn(async () => undefined),
}));

vi.mock('../store.js', () => ({
  readPool: (provider: SubscriptionProvider) => h.pools[provider] ?? null,
  readLegacyCodexAccountId: () => undefined,
  readLegacyCodexProviderId: () => undefined,
  defaultPool: () => ({
    strategy: 'order',
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }),
  accountDirectory: (provider: string, id: string) => `${provider}/${id}`,
  accountOwnerPrefix: () => h.owner.replaceAll(':', '-'),
  readAccountBinding: (key: string) => h.bindings.get(key),
  readProviderBoundAccountIds: (kind: string) =>
    new Set([...h.bindings.values()].filter((binding) => binding.providerId === kind).map((binding) => binding.accountId)),
  readBoundSubscriptionAccountIds: (kind: string) =>
    new Set([...h.bindings.values()].filter((binding) => binding.providerId === kind).map((binding) => binding.accountId)),
  replaceTaskAccountBinding: async (
    sessionId: string,
    target: { providerId: SubscriptionProvider; accountId: string; via?: string } | undefined,
    assertCurrent: () => void,
  ) => {
    assertCurrent();
    const key = `task:${sessionId}`;
    const old = h.bindings.get(key);
    if (target) h.bindings.set(key, target);
    else h.bindings.delete(key);
    return async () => {
      assertCurrent();
      if (old) h.bindings.set(key, old);
      else h.bindings.delete(key);
    };
  },
  writeAccountBindings: async (
    keys: string[],
    providerId: SubscriptionProvider,
    accountId: string,
    via?: string,
    assertCurrent?: () => void,
  ) => {
    assertCurrent?.();
    for (const key of keys) {
      h.bindings.set(key, { providerId, accountId, ...(via && via !== providerId ? { via } : {}) });
    }
  },
  updatePool: async (provider: SubscriptionProvider, edit: (value: SubscriptionPoolConfig) => SubscriptionPoolConfig) => {
    h.pools[provider] = edit(
      h.pools[provider] ?? {
        strategy: 'order',
        accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
      },
    );
    return h.pools[provider]!;
  },
}));

vi.mock('../../model-groups/sessionBindings.js', () => ({
  readModelGroupRoutedAccount: async () => h.routedAccount,
  readModelGroupReserveForDispatch: async () => h.reserve,
}));

vi.mock('../runtime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime.js')>();
  return {
    ...actual,
    readSubscriptionAccountBlockReason: (...args: Parameters<typeof actual.readSubscriptionAccountBlockReason>) => {
      h.readBlockReasonSpy(...args);
      return actual.readSubscriptionAccountBlockReason(...args);
    },
    acquireSubscriptionAccount: (...args: Parameters<typeof actual.acquireSubscriptionAccount>) => {
      h.acquireSpy(...args);
      return actual.acquireSubscriptionAccount(...args);
    },
  };
});

import { withSubscriptionAccounts } from '../agent.js';
import {
  isLocalSubscriptionMultiAccountTurn,
  maySwitchOrphanedCodexAccount,
  prepareSubscriptionAccountFailover,
  readSubscriptionAccountSwitch,
  type AccountFailoverSession,
} from '../failover.js';
import {
  acquireSubscriptionAccount,
  readSubscriptionAccountBlockReason,
  readSubscriptionPoolResetAt,
} from '../runtime.js';
import { isLocalAccountPoolTurn, registerSessionSubscriptionAccount } from '../session.js';
import { createProviderGroupDirectory } from '../../provider-group/directory.js';
import { createProviderGroupRouter, type ProviderGroupPersistedCooling } from '../../provider-group/router.js';
import { createProviderGroupService } from '../../provider-group/service.js';
import { PROVIDER_GROUP_USAGE_MAX_AGE_MS } from '../../provider-group/usage.js';
import { providerGroupSwitchCause } from '../../provider-group/failurePolicy.js';
import { AgentInputCoordinator } from '../../maker-ipc/agent-input-coordinator.js';
import { createSessionBindingLifecycle } from '../../maker-ipc/sessionBindingLifecycle.js';
import { clearSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store.js';

const account = (id: string) => ({ id, paused: false, limit: 4, weight: 1 });
const MODEL = 'claude-sonnet-5-5';
let generation = 0;

beforeEach(() => {
  h.owner = `owner-a:${++generation}`;
  h.pools = {
    anthropic: { strategy: 'order', accounts: [account('default'), account('second')] },
    openai: { strategy: 'order', accounts: [account('default'), account('second')] },
  };
  h.bindings.clear();
  h.cooling = {};
  h.storedUsage.clear();
  h.routedAccount = null;
  h.reserve = undefined;
  h.routeAllowed = true;
  h.autoSwitch = true;
  h.mixed = false;
  h.boundaryPending = false;
  h.read.mockReset().mockImplementation(async (_provider: string, dir: string) => ({
    authenticated: true,
    identity: `${dir.split('/').pop()}@example.test`,
  }));
  h.usage.mockReset().mockResolvedValue({});
  h.readBlockReasonSpy.mockReset();
  h.acquireSpy.mockReset();
});

describe('orphaned local Codex failover', () => {
  const row = { status: 'active', agentKind: 'codex', providerId: 'openai', model: 'gpt-6', sdkSessionId: 'legacy' };
  it.each(['available', 'unknown-home', 'bound'] as const)('routes a direct Codex Worker usage limit through the coordinator (%s)', async mode => {
    const id = 'direct-worker';
    h.pools.openai!.accounts = [account('second')];
    if (mode === 'bound') h.bindings.set(`task:${id}`, { providerId: 'openai', accountId: 'second' });
    const live = {
      ...row, id, agentKind: 'codex' as const, agentDeviceId: null, remoteHostId: null, instanceId: 'runtime',
      onStatusChange: vi.fn(), setInteractionListener: vi.fn(),
    };
    const bindings = createSessionBindingLifecycle<typeof live, void>({
      log: { warn: vi.fn() }, beforeReplace: vi.fn(), onBind: vi.fn(), restoreInteractionListener: vi.fn(),
      broadcastStatus: vi.fn(), captureCloseContext: vi.fn(), beforeCloseTeardown: vi.fn(),
      cleanupClosedSession: vi.fn(), finalizeClosedSession: vi.fn(),
    });
    bindings.beginBinding(live);
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [], localDeviceName: () => 'local', listDevices: async () => [],
      readDeviceProviders: async () => [], listReceivedShares: () => [], isMobilePlatform: () => false, now: Date.now,
    });
    const router = createProviderGroupRouter({
      directory, readGroup: () => null, listBindings: () => ({}), isTurnRunning: () => false, now: Date.now,
      coolingStore: { read: () => ({}), write: vi.fn() },
    });
    const resolve = vi.fn(async () => mode === 'unknown-home' ? '/private/custom' : '/existing-cindy/codex-home');
    const fallback = vi.fn();
    const release = vi.fn();
    const commit = vi.fn();
    const continueSession = vi.fn(async () => 'resumed' as const);
    let coordinator!: AgentInputCoordinator;
    let handling: Promise<void> | undefined;
    const service = createProviderGroupService({
      router, directory, readBinding: () => null, readGroup: () => null, readSessionRow: async () => live,
      writeBinding: vi.fn(), isReleased: () => false, markReleased: vi.fn(), resolveImplicitProvider: vi.fn(),
      persistRoute: vi.fn(), hasAssistantHistory: async () => false, cancelContinue: vi.fn(),
      switchAgentLocation: vi.fn(), isTurnRunning: () => false, readResetAt: () => null,
      isLocalAccountPoolTurn, isLocalSubscriptionMultiAccountTurn,
      maySwitchOrphanedCodexAccount: sid => maySwitchOrphanedCodexAccount(sid, bindings.getSession(sid)),
      readAccountSwitch: (sid, orphanOnly) => readSubscriptionAccountSwitch(sid, async () => live, undefined, resolve, orphanOnly),
      isFailoverEligible: async () => true,
      leaseRecovery: (...args) => coordinator.leaseUsageLimitRecovery(...args),
      isLeaseCurrent: (...args) => coordinator.isRecoveryLeaseCurrent(...args),
      rearmContinue: (...args) => coordinator.rearmUsageLimitWait(...args),
      releaseExternalAutomaticRecovery: release, commitExternalAutomaticRecovery: commit,
      continueSession, fallback, now: Date.now, log: { info: vi.fn(), warn: vi.fn() },
    });
    coordinator = new AgentInputCoordinator({
      sendToAgent: vi.fn(), steerToAgent: vi.fn(), abortSession: vi.fn(), closeSessionForRebuild: vi.fn(),
      getSdkSessionId: async () => live.sdkSessionId, createUserMessage: vi.fn(), touchUserSend: vi.fn(),
      getAgentKind: () => 'codex', getTurnSessionIdentity: () => live, getTurnGeneration: () => 1,
      isTurnRunning: () => false, hasPendingInteraction: () => false, emitProjection: () => {},
      providerGroupSwitchCandidate: (sid, signals) =>
        service.mayHandleTurnError(sid, signals) ? providerGroupSwitchCause(signals, 'run') : null,
      onUsageLimitedTurnError: (sid, signals, _item, token) => {
        const releaseHold = () => coordinator.releaseProviderGroupSwitchHold(sid);
        handling = service.onTurnError(sid, signals, token, { beforeFallback: releaseHold, resumed: releaseHold });
      },
    });
    setSessionProvider(id, 'openai');
    try {
      coordinator.rememberDirectWorkerInput(live, 1, {
        clientId: 'assignment', text: 'finish the draft', model: row.model, workingDir: '/repo',
        persistedContent: 'finish the draft', effort: 'medium', permissionMode: 'default',
        chatMessage: { clientId: 'assignment', role: 'user', content: 'finish the draft' },
        createOpts: { agentKind: 'codex', orcaRole: 'worker', model: row.model, providerId: 'openai', workingDir: '/repo' },
      }, coordinator.getInputAbortSignal(id));
      coordinator.onTurnEvent(id, 'error', 'Usage limit reached', { codexErrorInfo: 'usageLimitExceeded' },
        { sessionInstanceId: live.instanceId, sessionTurnGeneration: 1 });
      await handling;
      expect(resolve).toHaveBeenCalledTimes(mode === 'bound' ? 0 : 1);
      expect(continueSession).toHaveBeenCalledTimes(mode === 'available' ? 1 : 0);
      expect(commit).toHaveBeenCalledTimes(mode === 'available' ? 1 : 0);
      expect(fallback).toHaveBeenCalledTimes(mode === 'unknown-home' ? 1 : 0);
      expect(release).toHaveBeenCalledTimes(mode === 'unknown-home' ? 1 : 0);
      expect(coordinator.getProviderGroupSwitchHoldId(id)).toBeNull();
    } finally {
      coordinator.onSessionClosed(id);
      bindings.releaseForOwnerBoundary();
      clearSessionProvider(id);
    }
  });
  it.each(['ssh', 'device', 'engine', 'provider', 'missing-provider', 'no-thread', 'mixed', 'off',
    'conflict', 'paused-target', 'healthy', 'boundary'] as const)('declines a synchronous Worker candidate for %s', mode => {
    const id = 'direct-worker';
    h.pools.openai!.accounts = [{ ...account('second'), paused: mode === 'paused-target' }];
    h.mixed = mode === 'mixed';
    h.autoSwitch = mode !== 'off';
    h.boundaryPending = mode === 'boundary';
    if (mode === 'healthy') h.pools.openai!.accounts.push(account('default'));
    if (mode === 'conflict') {
      h.bindings.set(`task:${id}`, { providerId: 'openai', accountId: 'default' });
      h.bindings.set('native:legacy', { providerId: 'openai', accountId: 'second' });
    }
    if (mode !== 'missing-provider') setSessionProvider(id, mode === 'provider' ? 'custom' : 'openai');
    try {
      expect(maySwitchOrphanedCodexAccount(id, {
        ...row, remoteHostId: mode === 'ssh' ? 'ssh' : null, agentDeviceId: mode === 'device' ? 'remote' : null,
        agentKind: mode === 'engine' ? 'pi' : 'codex', sdkSessionId: mode === 'no-thread' ? null : row.sdkSessionId,
      })).toBe(false);
      expect(h.acquireSpy).not.toHaveBeenCalled();
    } finally {
      clearSessionProvider(id);
    }
  });
  it.each(['removed', 'paused', 'unbound'] as const)('previews a single replacement for %s history without rebinding it', async source => {
    h.pools.anthropic = undefined;
    h.pools.openai!.accounts = [account('second')];
    if (source === 'paused') h.pools.openai!.accounts.push({ ...account('default'), paused: true });
    if (source !== 'unbound') h.bindings.set('native:legacy', { providerId: 'openai', accountId: 'default' });
    const before = new Map(h.bindings);
    const resolve = vi.fn(async () => '/existing-cindy/codex-home');
    expect(await readSubscriptionAccountSwitch('s', async () => row, undefined, resolve)).toBe('local#openai:default');
    expect(resolve).toHaveBeenCalledTimes(source === 'unbound' ? 1 : 0);
    expect(h.acquireSpy).toHaveBeenCalledWith('openai', 'gpt-6', [], false,
      expect.objectContaining({ exclude: new Set(['default']), dryRun: true, agent: 'codex' }));
    expect(h.bindings).toEqual(before);
  });
  it('declines a disabled model before probing a replacement', async () => {
    h.routeAllowed = false;
    h.pools.openai!.accounts = [account('second')];
    expect(await readSubscriptionAccountSwitch('s', async () => row, undefined,
      async () => '/existing-cindy/codex-home', true)).toBeNull();
    expect(h.acquireSpy).not.toHaveBeenCalled();
  });
  it.each(['same', 'private', 'paused-target', 'owner', 'route', 'routed', 'disconnected', 'ssh', 'rebound', 'conflict', 'signed-out'] as const)(
    'declines a legacy switch for %s', async state => {
      h.pools.anthropic = undefined;
      h.pools.openai!.accounts = [{ ...account('second'), paused: state === 'paused-target' }];
      if (state === 'conflict') {
        h.bindings.set('task:s', { providerId: 'openai', accountId: 'default' });
        h.bindings.set('native:legacy', { providerId: 'openai', accountId: 'second' });
      }
      if (state === 'signed-out') h.read.mockResolvedValue({ authenticated: false });
      if (state === 'same') h.bindings.set('task:s', { providerId: 'openai', accountId: 'second' });
      if (state === 'routed') h.routedAccount = 'second';
      if (state === 'disconnected') h.pools.openai!.disconnected = true;
      const current = { ...row, remoteHostId: state === 'ssh' ? 'server' : null };
      const resolve = async () => {
        if (state === 'owner') h.owner += '-changed';
        if (state === 'route') current.model = 'other';
        if (state === 'rebound') h.bindings.set('task:s', { providerId: 'openai', accountId: 'second' });
        return state === 'private' ? '/unknown' : '/existing-cindy/codex-home';
      };
      expect(await readSubscriptionAccountSwitch('s', async () => current, undefined, resolve)).toBeNull();
    });
});

describe('subscription account failover agent kind propagation', () => {
  it.each([
    ['claude-code', 'anthropic', MODEL, 'claude-code'],
    ['cc', 'anthropic', MODEL, 'claude-code'],
    ['claude-code', 'openai', 'gpt-6', 'claude-code'],
    ['pi', 'openai', 'chatgpt/gpt-6', 'pi'],
    ['codex', 'openai', 'gpt-6', 'codex'],
  ] as const)(
    'passes %s -> %s to block checks and failover acquisition instead of misclassifying Claude Code as codex',
    async (agentKind, providerId, model, expectedAgent) => {
      const now = Date.now();
      h.usage.mockResolvedValue({
        claudeUsage: {
          updatedAt: now,
          fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
          sevenDay: { utilization: 10, resetsAt: now / 1000 + 86400 },
          scoped: [],
        },
        codexUsage: {
          updatedAt: now,
          fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
          sevenDay: { utilization: 10, resetsAt: now / 1000 + 86400 },
        },
      });
      const lease = await acquireSubscriptionAccount(providerId, model, []);
      await lease!.bind(['task:s1', 'native:n1']);
      lease!.observeFailure({ sdkError: 'rate_limit', message: "You've hit your 5-hour limit · resets 1:30pm" }, model, 'run');
      lease!.release();

      h.readBlockReasonSpy.mockClear();
      h.acquireSpy.mockClear();

      const row: AccountFailoverSession = {
        status: 'active',
        providerId,
        agentKind,
        model,
        sdkSessionId: 'n1',
        agentDeviceId: null,
        remoteHostId: null,
      };
      const switchOrigin = await readSubscriptionAccountSwitch('s1', async () => row);
      expect(switchOrigin).toBe(`local#${providerId}:default`);
      expect(h.readBlockReasonSpy).toHaveBeenCalledWith(providerId, 'default', model, expectedAgent);
      expect(h.acquireSpy).toHaveBeenCalledWith(
        providerId,
        model,
        [],
        false,
        expect.objectContaining({ agent: expectedAgent, dryRun: true }),
      );

      h.readBlockReasonSpy.mockClear();
      h.acquireSpy.mockClear();

      const rebuild = vi.fn(async () => undefined);
      const moved = await prepareSubscriptionAccountFailover('s1', {
        readSession: async () => row,
        isRunning: () => false,
        rebuild,
      });
      expect(moved).toBe(true);
      expect(rebuild).toHaveBeenCalledOnce();
      expect(h.bindings.get('task:s1')?.accountId).toBe('second');
      expect(h.readBlockReasonSpy).toHaveBeenCalledWith(providerId, 'default', model, expectedAgent);
      expect(h.acquireSpy).toHaveBeenCalledWith(
        providerId,
        model,
        [],
        false,
        expect.objectContaining({ agent: expectedAgent }),
      );
    },
  );
});

describe('Claude Code mid-turn usage-limit failover with stale snapshot', () => {
  it.each(['zero-output', 'partial-output'] as const)(
    'switches a pure local Anthropic Claude Code task from stale-79%% account A to healthy account B after %s mid-turn rate_limit',
    async (outputMode) => {
      const now = Date.now();
      const staleSnapshotAt = now - 30 * 60_000;
      const limitSignals = {
        sdkError: 'rate_limit',
        message: "You've hit your 5-hour limit · resets 1:30pm",
      };
      h.usage.mockImplementation(async (_provider: string, dir: string) =>
        dir.endsWith('/default')
          ? {
              claudeUsage: {
                updatedAt: staleSnapshotAt,
                fiveHour: { utilization: 79, resetsAt: now / 1000 + 3600 },
                sevenDay: { utilization: 20, resetsAt: now / 1000 + 86400 },
                scoped: [],
              },
            }
          : {
              claudeUsage: {
                updatedAt: now,
                fiveHour: { utilization: 0, resetsAt: now / 1000 + 3600 },
                sevenDay: { utilization: 0, resetsAt: now / 1000 + 86400 },
                scoped: [],
              },
            },
      );

      const startedDirs: Array<string | undefined> = [];
      let turnRunning = false;
      const startSession = vi.fn(async (opts: StartSessionOptions) => {
        const dir = opts[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir;
        startedDirs.push(dir);
        const isAccountA = dir === 'anthropic/default';
        const events: AgentEvent[] = isAccountA
          ? [
              ...(outputMode === 'partial-output' ? [{ type: 'text' as const, data: { text: 'partial progress' } }] : []),
              { type: 'error' as const, data: limitSignals },
            ]
          : [
              { type: 'text' as const, data: { text: 'completed on account B' } },
              { type: 'done' as const, data: {} },
            ];
        return {
          id: isAccountA ? 'native-a' : 'native-b',
          close: async () => {},
          send: async () => {
            turnRunning = true;
          },
          events: async function* () {
            for (const event of events) {
              yield event;
            }
            turnRunning = false;
          },
        } as unknown as AgentSessionHandle;
      });

      const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession } as unknown as BaseAgent);
      const handleA = await agent.startSession({
        sessionId: 'task-17520',
        model: MODEL,
        providerId: 'anthropic',
        workingDir: '/tmp/workspace',
      });
      expect(startedDirs).toEqual(['anthropic/default']);
      expect(isLocalSubscriptionMultiAccountTurn('task-17520')).toBe(true);
      expect(isLocalAccountPoolTurn('task-17520')).toBe(false);

      await handleA.send({ type: 'user', content: 'queued while busy prompt' });
      const observedEvents: AgentEvent[] = [];
      for await (const event of handleA.events()) {
        observedEvents.push(event);
      }
      expect(observedEvents.at(-1)?.type).toBe('error');

      expect(readSubscriptionAccountBlockReason('anthropic', 'default', MODEL, 'claude-code')).toBe('unusable');

      let row: AccountFailoverSession = {
        status: 'active',
        providerId: 'anthropic',
        agentKind: 'cc',
        model: MODEL,
        sdkSessionId: 'native-a',
        agentDeviceId: null,
        remoteHostId: null,
      };
      const rebuild = vi.fn(async () => {
        await handleA.close();
        row = { ...row, sdkSessionId: null };
      });
      const fallback = vi.fn();
      const continueSession = vi.fn(async () => {
        const moved = await prepareSubscriptionAccountFailover('task-17520', {
          readSession: async () => row,
          isRunning: () => turnRunning,
          rebuild,
        });
        expect(moved).toBe(true);
        const handleB = await agent.startSession({
          sessionId: 'task-17520',
          model: MODEL,
          providerId: 'anthropic',
          workingDir: '/tmp/workspace',
        });
        await handleB.send({
          type: 'user',
          content: outputMode === 'partial-output' ? 'continue' : 'queued while busy prompt',
        });
        const resumedEvents: AgentEvent[] = [];
        for await (const event of handleB.events()) {
          resumedEvents.push(event);
        }
        expect(resumedEvents.some((event) => event.type === 'done')).toBe(true);
        await handleB.close();
        return 'resumed' as const;
      });

      const directory = createProviderGroupDirectory({
        listLocalProviders: async () => [
          {
            id: 'anthropic',
            name: 'Anthropic',
            connected: true,
            agents: ['claude-code'],
            auth: { method: 'oauth', native: 'claude' },
            models: { 'claude-code': [{ id: MODEL, name: MODEL, efforts: [], defaultEffort: null }] },
            routing: { 'claude-code': {} },
          } as unknown as ProviderView,
        ],
        localDeviceName: () => 'local',
        listDevices: async () => [],
        readDeviceProviders: async () => [],
        listReceivedShares: () => [],
        isMobilePlatform: () => false,
        now: () => now,
      });
      const router = createProviderGroupRouter({
        directory,
        readGroup: () => null,
        listBindings: () => ({}),
        isTurnRunning: () => turnRunning,
        now: () => now,
        coolingStore: { read: (): ProviderGroupPersistedCooling => ({}), write: vi.fn() },
      });
      const service = createProviderGroupService({
        router,
        directory,
        readGroup: () => null,
        readBinding: () => null,
        writeBinding: vi.fn(async () => undefined),
        isReleased: () => false,
        markReleased: vi.fn(async () => undefined),
        readSessionRow: async () => ({
          agentKind: 'claude-code',
          model: MODEL,
          providerId: 'anthropic',
          agentDeviceId: null,
          remoteHostId: null,
          sdkSessionId: row.sdkSessionId ?? null,
        }),
        resolveImplicitProvider: async () => 'anthropic',
        persistRoute: vi.fn(async () => undefined),
        hasAssistantHistory: async () => outputMode === 'partial-output',
        isFailoverEligible: async () => true,
        leaseRecovery: () => ({}),
        isLeaseCurrent: () => true,
        rearmContinue: () => 42,
        cancelContinue: vi.fn(),
        switchAgentLocation: vi.fn(async () => undefined),
        isTurnRunning: () => turnRunning,
        hasLiveSession: () => true,
        isLocalAccountPoolTurn,
        isLocalSubscriptionMultiAccountTurn,
        readAccountSwitch: (id) => readSubscriptionAccountSwitch(id, async () => row),
        continueSession,
        fallback,
        readResetAt: () => null,
        now: () => now,
        sleep: async () => undefined,
        log: { info: vi.fn(), warn: vi.fn() },
      });

      expect(service.mayHandleTurnError('task-17520', limitSignals)).toBe(true);
      await service.onTurnError('task-17520', limitSignals, 1, { fallback });

      expect(continueSession).toHaveBeenCalledOnce();
      expect(rebuild).toHaveBeenCalledOnce();
      expect(fallback).not.toHaveBeenCalled();
      expect(startedDirs).toEqual(['anthropic/default', 'anthropic/second']);
      expect(h.bindings.get('task:task-17520')?.accountId).toBe('second');
    },
  );

  it('hands back cleanly when all sibling accounts in the Anthropic row are exhausted or Smart Routing owns the task', async () => {
    const now = Date.now();
    h.usage.mockResolvedValue({
      claudeUsage: {
        updatedAt: now,
        fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
        sevenDay: { utilization: 10, resetsAt: now / 1000 + 86400 },
        scoped: [],
      },
    });
    const leaseA = await acquireSubscriptionAccount('anthropic', MODEL, []);
    await leaseA!.bind(['task:task-exhausted', 'native:na']);
    leaseA!.observeFailure({ sdkError: 'rate_limit', message: "You've hit your 5-hour limit · resets 1:30pm" }, MODEL, 'run');
    leaseA!.release();

    const row: AccountFailoverSession = {
      status: 'active',
      providerId: 'anthropic',
      agentKind: 'cc',
      model: MODEL,
      sdkSessionId: 'na',
      agentDeviceId: null,
      remoteHostId: null,
    };
    h.routedAccount = 'default';
    expect(await readSubscriptionAccountSwitch('task-exhausted', async () => row)).toBeNull();

    h.routedAccount = null;
    const leaseB = await acquireSubscriptionAccount('anthropic', MODEL, [], false, {
      exclude: new Set(['default']),
      agent: 'claude-code',
    });
    leaseB!.observeFailure({ sdkError: 'rate_limit', message: "You've hit your 5-hour limit · resets 1:30pm" }, MODEL, 'run');
    leaseB!.release();
    expect(await readSubscriptionAccountSwitch('task-exhausted', async () => row)).toBeNull();
  });

  it.each(['zero-output', 'partial-output'] as const)(
    'replays send_to_session queued while busy -> mid-turn rate_limit on stale account A -> automatic switch to account B (%s)',
    async (outputMode) => {
      const now = Date.now();
      const staleSnapshotAt = now - 30 * 60_000;
      const sessionId = `task-queued-${outputMode}`;
      const limitSignals = {
        sdkError: 'rate_limit',
        message: "You've hit your 5-hour limit · resets 1:30pm",
      };
      h.usage.mockImplementation(async (_provider: string, dir: string) =>
        dir.endsWith('/default')
          ? {
              claudeUsage: {
                updatedAt: staleSnapshotAt,
                fiveHour: { utilization: 79, resetsAt: now / 1000 + 3600 },
                sevenDay: { utilization: 20, resetsAt: now / 1000 + 86400 },
                scoped: [],
              },
            }
          : {
              claudeUsage: {
                updatedAt: now,
                fiveHour: { utilization: 0, resetsAt: now / 1000 + 3600 },
                sevenDay: { utilization: 0, resetsAt: now / 1000 + 86400 },
                scoped: [],
              },
            },
      );

      let finishBusyTurn!: () => void;
      const busyTurnGate = new Promise<void>((resolve) => {
        finishBusyTurn = resolve;
      });
      const dispatchedCalls: Array<{ dir: string | undefined; text: string }> = [];
      let turnRunning = false;
      let turnGeneration = 0;
      let currentHandle: AgentSessionHandle | null = null;
      let hasPartialAssistantOutput = false;
      let row: AccountFailoverSession = {
        status: 'active',
        providerId: 'anthropic',
        agentKind: 'cc',
        model: MODEL,
        sdkSessionId: null,
        agentDeviceId: null,
        remoteHostId: null,
      };
      const sessionToken = { instanceId: 'inst-1' };
      let coordinator!: AgentInputCoordinator;

      const startSession = vi.fn(async (opts: StartSessionOptions) => {
        const dir = opts[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir;
        const isAccountA = dir === 'anthropic/default';
        const nativeId = isAccountA ? 'native-a' : 'native-b';
        row = { ...row, sdkSessionId: nativeId };
        let queued: Array<AgentEvent | null> = [];
        let wake: (() => void) | null = null;
        const push = (event: AgentEvent | null) => {
          queued.push(event);
          wake?.();
          wake = null;
        };
        let sendCountOnA = 0;
        const handle = {
          id: nativeId,
          close: async () => {
            push(null);
          },
          send: async (userMessage: { type: 'user'; content: string | Array<{ type: string; text?: string }> }) => {
            const text = typeof userMessage.content === 'string'
              ? userMessage.content
              : userMessage.content
                  .filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
                  .map((part) => part.text)
                  .join('');
            dispatchedCalls.push({ dir, text });
            turnRunning = true;
            turnGeneration += 1;
            const generation = turnGeneration;
            if (isAccountA && sendCountOnA === 0) {
              sendCountOnA += 1;
              void busyTurnGate.then(() => {
                push({ type: 'text', data: { text: 'first turn done' } });
                push({ type: 'done', data: { generation } });
              });
              return;
            }
            if (isAccountA) {
              queueMicrotask(() => {
                if (outputMode === 'partial-output') {
                  hasPartialAssistantOutput = true;
                  push({ type: 'text', data: { text: 'partial progress before limit' } });
                }
                push({ type: 'error', data: limitSignals });
              });
              return;
            }
            queueMicrotask(() => {
              push({ type: 'text', data: { text: 'finished on account B' } });
              push({ type: 'done', data: { generation } });
            });
          },
          events: async function* () {
            for (;;) {
              while (queued.length === 0) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
              }
              const next = queued.shift()!;
              if (next === null) return;
              yield next;
            }
          },
        } as unknown as AgentSessionHandle;
        return handle;
      });

      const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession } as unknown as BaseAgent);
      const startAndPump = async () => {
        const handle = await agent.startSession({
          sessionId,
          model: MODEL,
          providerId: 'anthropic',
          workingDir: '/tmp/workspace',
        });
        currentHandle = handle;
        void (async () => {
          for await (const event of handle.events()) {
            if (event.type === 'done') {
              turnRunning = false;
              coordinator.onTurnEvent(sessionId, 'done', undefined, undefined, {
                sessionInstanceId: 'inst-1',
                sessionTurnGeneration: turnGeneration,
              });
            } else if (event.type === 'error') {
              turnRunning = false;
              coordinator.onTurnEvent(
                sessionId,
                'error',
                limitSignals.message,
                { sdkError: limitSignals.sdkError },
                {
                  sessionInstanceId: 'inst-1',
                  sessionTurnGeneration: turnGeneration,
                },
              );
            }
          }
        })();
        return handle;
      };

      const rebuild = vi.fn(async () => {
        const previous = currentHandle;
        currentHandle = null;
        if (previous) await previous.close();
        row = { ...row, sdkSessionId: null };
      });
      const fallback = vi.fn();
      const onResumableTurnError = vi.fn(() => null);

      const directory = createProviderGroupDirectory({
        listLocalProviders: async () => [],
        localDeviceName: () => 'local',
        listDevices: async () => [],
        readDeviceProviders: async () => [],
        listReceivedShares: () => [],
        isMobilePlatform: () => false,
        now: () => now,
      });
      const router = createProviderGroupRouter({
        directory,
        readGroup: () => null,
        listBindings: () => ({}),
        isTurnRunning: () => turnRunning,
        now: () => now,
        coolingStore: { read: (): ProviderGroupPersistedCooling => ({}), write: vi.fn() },
      });
      const service = createProviderGroupService({
        router,
        directory,
        readGroup: () => null,
        readBinding: () => null,
        writeBinding: vi.fn(async () => undefined),
        isReleased: () => false,
        markReleased: vi.fn(async () => undefined),
        readSessionRow: async () => ({
          agentKind: 'claude-code',
          model: MODEL,
          providerId: 'anthropic',
          agentDeviceId: null,
          remoteHostId: null,
          sdkSessionId: row.sdkSessionId ?? null,
        }),
        resolveImplicitProvider: async () => 'anthropic',
        persistRoute: vi.fn(async () => undefined),
        hasAssistantHistory: async () => hasPartialAssistantOutput,
        isFailoverEligible: async () => true,
        leaseRecovery: (...args) => coordinator.leaseUsageLimitRecovery(...args),
        isLeaseCurrent: (...args) => coordinator.isRecoveryLeaseCurrent(...args),
        rearmContinue: (...args) => coordinator.rearmUsageLimitWait(...args),
        cancelContinue: (...args) => coordinator.cancelUsageLimitWait(...args),
        switchAgentLocation: vi.fn(async () => undefined),
        isTurnRunning: () => turnRunning,
        hasLiveSession: () => currentHandle !== null,
        isLocalAccountPoolTurn,
        isLocalSubscriptionMultiAccountTurn,
        readAccountSwitch: (id) => readSubscriptionAccountSwitch(id, async () => row),
        continueSession: async (id, token, info) => coordinator.continueAfterProviderGroupRecovery(id, token, info),
        fallback,
        readResetAt: () => null,
        now: () => now,
        sleep: async () => undefined,
        log: { info: vi.fn(), warn: vi.fn() },
      });

      coordinator = new AgentInputCoordinator({
        closeSessionForRebuild: async () => {},
        sendToAgent: async (id, message, _createOpts, sendOpts) => {
          await prepareSubscriptionAccountFailover(id, {
            readSession: async () => row,
            isRunning: () => turnRunning,
            rebuild,
          });
          if (!currentHandle) await startAndPump();
          const text = typeof message === 'string'
            ? message
            : typeof message.content === 'string'
              ? message.content
              : message.content
                  .filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
                  .map((part) => part.text)
                  .join('');
          sendOpts.persistUserMessage?.onPersisting?.();
          await sendOpts.persistUserMessage?.onPersisted?.();
          await currentHandle!.send({ type: 'user', content: text });
          sendOpts.onVendorTurnReserved?.(turnGeneration);
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
        steerToAgent: async () => {},
        abortSession: async () => {},
        touchUserSend: async () => {},
        createUserMessage: vi.fn(),
        isTurnRunning: () => turnRunning,
        hasPendingInteraction: () => false,
        getAgentKind: () => 'claude-code',
        getSdkSessionId: async () => row.sdkSessionId ?? undefined,
        getTurnGeneration: () => turnGeneration,
        getTurnSessionIdentity: () => sessionToken,
        hasAssistantProgressAfter: async () => hasPartialAssistantOutput,
        emitProjection: () => {},
        persistTerminalSendError: vi.fn(),
        onResumableTurnError,
        providerGroupSwitchCandidate: (id, signals) =>
          service.mayHandleTurnError(id, signals) ? providerGroupSwitchCause(signals, 'run') : null,
        onUsageLimitedTurnError: (id, signals, _item, token) => {
          void service.onTurnError(id, signals, token, { fallback });
        },
      });

      const makeQueuedItem = (clientId: string, text: string) => ({
        clientId,
        text,
        persistedContent: JSON.stringify({ text }),
        model: MODEL,
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '/tmp/workspace',
        chatMessage: {
          id: clientId,
          clientId,
          role: 'user' as const,
          content: text,
          timestamp: now,
        },
        createOpts: { agentKind: 'claude-code' as const, model: MODEL, providerId: 'anthropic', workingDir: '/tmp/workspace' },
      });

      try {
        coordinator.enqueue(sessionId, makeQueuedItem('client-1', 'initial busy turn'));
        await vi.waitFor(() => {
          expect(coordinator.getProjection(sessionId).error).toBeNull();
          expect(dispatchedCalls).toHaveLength(1);
        });
        expect(dispatchedCalls[0]).toEqual({ dir: 'anthropic/default', text: 'initial busy turn' });

        coordinator.enqueue(sessionId, makeQueuedItem('client-2', 'Finish the report on B'));
        finishBusyTurn();

        await vi.waitFor(() => expect(dispatchedCalls).toHaveLength(3));
        await vi.waitFor(() => expect(turnRunning).toBe(false));

        expect(dispatchedCalls[1]).toEqual({ dir: 'anthropic/default', text: 'Finish the report on B' });
        expect(dispatchedCalls[2]?.dir).toBe('anthropic/second');
        if (outputMode === 'zero-output') {
          expect(dispatchedCalls[2]?.text).toBe('Finish the report on B');
        } else {
          expect(dispatchedCalls[2]?.text).not.toBe('Finish the report on B');
        }
        expect(rebuild).toHaveBeenCalledOnce();
        expect(onResumableTurnError).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(h.bindings.get(`task:${sessionId}`)?.accountId).toBe('second');
      } finally {
        finishBusyTurn();
        if (currentHandle) await (currentHandle as AgentSessionHandle).close();
        coordinator.onSessionClosed(sessionId);
      }
    },
  );
});

describe('pre-send failover for a Claude task bound to an account whose five-hour window is full', () => {
  const T0 = Date.UTC(2026, 11, 11, 4, 0, 0);
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const FULL_WINDOW_RESET = T0 + 20 * MINUTE;
  const SIBLING_WEEK_RESET = T0 + DAY;
  const SESSION = 'task-17889';
  const SIBLING_COOLING = {
    none: {},
    'other-model': { 'claude:opus': SIBLING_WEEK_RESET },
    expired: { 'claude:sonnet': T0 - MINUTE },
    'stale-marker': { 'claude:sonnet': SIBLING_WEEK_RESET, 'claude:opus': SIBLING_WEEK_RESET },
  } as const;
  type SiblingCooling = keyof typeof SIBLING_COOLING;

  const sessionRow = (): AccountFailoverSession => ({
    status: 'active',
    providerId: 'anthropic',
    agentKind: 'cc',
    model: MODEL,
    sdkSessionId: 'native-17889',
    agentDeviceId: null,
    remoteHostId: null,
  });

  const seed = (options: {
    strategy: 'expiring' | 'order';
    boundTo: 'default' | 'second';
    siblingCooling: SiblingCooling;
    siblingSonnetWeekSpent?: true;
  }) => {
    h.pools.anthropic = { strategy: options.strategy, accounts: [account('second'), account('default')] };
    h.cooling = { anthropic: { default: { ...SIBLING_COOLING[options.siblingCooling] } } };
    h.bindings.set(`task:${SESSION}`, { providerId: 'anthropic', accountId: options.boundTo });
    h.bindings.set('native:native-17889', { providerId: 'anthropic', accountId: options.boundTo });
    h.usage.mockImplementation(async (_provider: string, dir: string) => {
      const now = Date.now();
      if (dir.endsWith('/default')) {
        return {
          claudeUsage: {
            updatedAt: now,
            fiveHour: { utilization: 3, resetsAt: (T0 + 4 * HOUR) / 1000 },
            sevenDay: { utilization: 66, resetsAt: SIBLING_WEEK_RESET / 1000 },
            scoped: options.siblingSonnetWeekSpent
              ? [{ modelDisplayName: 'Sonnet', modelId: null, utilization: 100, resetsAt: SIBLING_WEEK_RESET / 1000 }]
              : [],
          },
        };
      }
      return {
        claudeUsage: {
          updatedAt: now,
          fiveHour: now < FULL_WINDOW_RESET
            ? { utilization: 100, resetsAt: FULL_WINDOW_RESET / 1000 }
            : { utilization: 0, resetsAt: (FULL_WINDOW_RESET + 5 * HOUR) / 1000 },
          sevenDay: { utilization: 30, resetsAt: (T0 + 5 * DAY) / 1000 },
          scoped: [],
        },
      };
    });
  };

  const readEveryAccountUsage = () =>
    acquireSubscriptionAccount('anthropic', MODEL, [], false, { agent: 'claude-code', resuming: false, dryRun: true })
      .catch(() => null);

  const failOverBeforeSend = async (isRunning: () => boolean = () => false, readRow = sessionRow) => {
    const rebuild = vi.fn(async () => undefined);
    const moved = await prepareSubscriptionAccountFailover(SESSION, {
      readSession: async () => readRow(),
      isRunning,
      rebuild,
    });
    return { moved, rebuilds: rebuild.mock.calls.length, boundTo: h.bindings.get(`task:${SESSION}`)?.accountId };
  };

  const accountReadOrder = () => [...h.read.mock.invocationCallOrder, ...h.usage.mock.invocationCallOrder];
  const accountReads = () => {
    const reads: Record<string, number> = { 'login:second': 0, 'usage:second': 0, 'login:default': 0, 'usage:default': 0 };
    for (const [kind, mock] of [['login', h.read], ['usage', h.usage]] as const) {
      for (const [, dir] of mock.mock.calls) reads[`${kind}:${String(dir).split('/').pop()}`] += 1;
    }
    return reads;
  };
  const usageReadsOf = (accountId: string) =>
    h.usage.mock.calls.filter(([, dir]) => String(dir).endsWith(`/${accountId}`)).length;

  const resumeOnBoundAccount = () =>
    acquireSubscriptionAccount('anthropic', MODEL, [`task:${SESSION}`, 'native:native-17889'], false, {
      agent: 'claude-code',
      resuming: true,
    });

  const startNewTask = () =>
    acquireSubscriptionAccount('anthropic', MODEL, [], false, { agent: 'claude-code', resuming: false });

  const cases = (['expiring', 'order'] as const).flatMap((strategy) =>
    (['never read', 'older than the freshness window'] as const).flatMap((boundUsage) =>
      (Object.keys(SIBLING_COOLING) as SiblingCooling[]).map((siblingCooling) => ({ strategy, boundUsage, siblingCooling }))));

  it.each(cases)(
    'moves the first send to the healthy sibling ($strategy strategy, bound usage $boundUsage, sibling cooling $siblingCooling)',
    async ({ strategy, boundUsage, siblingCooling }) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(T0 - PROVIDER_GROUP_USAGE_MAX_AGE_MS - MINUTE);
        seed({ strategy, boundTo: 'second', siblingCooling });
        if (boundUsage !== 'never read') await readEveryAccountUsage();
        vi.setSystemTime(T0);

        expect(await failOverBeforeSend()).toEqual({ moved: true, rebuilds: 1, boundTo: 'default' });

        const fresh = await startNewTask();
        expect(fresh?.accountId).toBe('default');
        fresh?.release();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['expiring', 'order'] as const)(
    'keeps waiting on the bound account and reports the earliest reset when the sibling is spent for the same model (%s strategy)',
    async (strategy) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(T0);
        seed({ strategy, boundTo: 'second', siblingCooling: 'stale-marker', siblingSonnetWeekSpent: true });

        expect(await failOverBeforeSend()).toEqual({ moved: false, rebuilds: 0, boundTo: 'second' });
        await expect(resumeOnBoundAccount()).rejects.toThrow(
          `[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=${FULL_WINDOW_RESET}`,
        );
        await expect(startNewTask()).rejects.toThrow(
          `[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model\nresetAtMs=${FULL_WINDOW_RESET}`,
        );
        expect(await readSubscriptionPoolResetAt('anthropic', { agentKind: 'cc', modelId: MODEL })).toBe(FULL_WINDOW_RESET);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['expiring', 'order'] as const)(
    'stays on the bound account once its window has reset (%s strategy)',
    async (strategy) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(T0);
        seed({ strategy, boundTo: 'second', siblingCooling: 'none' });
        await readEveryAccountUsage();
        vi.setSystemTime(FULL_WINDOW_RESET + MINUTE);

        const readsBeforeSend = accountReads();

        expect(await failOverBeforeSend()).toEqual({ moved: false, rebuilds: 0, boundTo: 'second' });
        const resumed = await resumeOnBoundAccount();
        expect(resumed?.accountId).toBe('second');
        resumed?.release();
        expect(accountReads()).toEqual({
          ...readsBeforeSend,
          'login:second': readsBeforeSend['login:second'] + 1,
          'usage:second': readsBeforeSend['usage:second'] + 1,
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('does not read a healthy bound account again while its cached usage is still current', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(FULL_WINDOW_RESET + MINUTE);
      seed({ strategy: 'expiring', boundTo: 'second', siblingCooling: 'none' });
      await readEveryAccountUsage();
      vi.setSystemTime(FULL_WINDOW_RESET + PROVIDER_GROUP_USAGE_MAX_AGE_MS);
      const boundAccountReads = () => [...h.read.mock.calls, ...h.usage.mock.calls]
        .filter(([, dir]) => String(dir).endsWith('/second')).length;
      const readsBeforeSend = boundAccountReads();

      expect(await failOverBeforeSend()).toEqual({ moved: false, rebuilds: 0, boundTo: 'second' });
      expect(boundAccountReads()).toBe(readsBeforeSend);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['expiring', 'order'] as const)(
    'moves a task off a model-spent account only after the full sibling window resets (%s strategy)',
    async (strategy) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(T0);
        seed({ strategy, boundTo: 'default', siblingCooling: 'stale-marker', siblingSonnetWeekSpent: true });

        expect(await failOverBeforeSend()).toEqual({ moved: false, rebuilds: 0, boundTo: 'default' });
        await expect(resumeOnBoundAccount()).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_LIMITED]');
        expect(await readSubscriptionPoolResetAt('anthropic', { agentKind: 'cc', modelId: MODEL })).toBe(FULL_WINDOW_RESET);

        vi.setSystemTime(FULL_WINDOW_RESET + MINUTE);
        expect(await failOverBeforeSend()).toEqual({ moved: true, rebuilds: 1, boundTo: 'second' });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    'smart-routing-owned',
    'model-disabled-on-route',
    'turn-running',
    'sibling-paused',
    'only-account-on-the-provider',
    'pool-disconnected',
    'live-session-holds-the-account',
  ] as const)(
    'leaves the bound account alone and reads no account when the pool has no switch to make (%s)',
    async (guard) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const releaseLiveSession = guard === 'live-session-holds-the-account'
        ? registerSessionSubscriptionAccount(SESSION, { id: 'live', assertCurrent: () => undefined } as unknown as NativeSubscriptionAccount, 'second')
        : () => undefined;
      try {
        vi.setSystemTime(T0);
        seed({ strategy: 'expiring', boundTo: 'second', siblingCooling: 'none' });
        if (guard === 'smart-routing-owned') h.routedAccount = 'second';
        if (guard === 'model-disabled-on-route') h.routeAllowed = false;
        if (guard === 'sibling-paused') h.pools.anthropic!.accounts = [account('second'), { ...account('default'), paused: true }];
        if (guard === 'only-account-on-the-provider') h.pools.anthropic!.accounts = [account('second')];
        if (guard === 'pool-disconnected') h.pools.anthropic!.disconnected = true;

        expect(await failOverBeforeSend(() => guard === 'turn-running'))
          .toEqual({ moved: false, rebuilds: 0, boundTo: 'second' });
        expect(accountReadOrder()).toEqual([]);
      } finally {
        releaseLiveSession();
        vi.useRealTimers();
      }
    },
  );

  it('moves off a bound account that is already cooling without reading it first', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(T0);
      seed({ strategy: 'expiring', boundTo: 'second', siblingCooling: 'none' });
      h.cooling = { anthropic: { second: { 'claude:sonnet': FULL_WINDOW_RESET } } };

      expect(await failOverBeforeSend()).toEqual({ moved: true, rebuilds: 1, boundTo: 'default' });
      expect(h.readBlockReasonSpy).toHaveBeenCalledOnce();
      expect(Math.min(...accountReadOrder())).toBeGreaterThan(h.readBlockReasonSpy.mock.invocationCallOrder[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves an OpenAI task on its bound account without reading any account', async () => {
    h.bindings.set('task:openai-task', { providerId: 'openai', accountId: 'second' });
    h.bindings.set('native:native-openai', { providerId: 'openai', accountId: 'second' });
    const rebuild = vi.fn(async () => undefined);

    expect(await prepareSubscriptionAccountFailover('openai-task', {
      readSession: async () => ({ status: 'active', providerId: 'openai', agentKind: 'codex', model: 'gpt-6',
        sdkSessionId: 'native-openai', agentDeviceId: null, remoteHostId: null }),
      isRunning: () => false,
      rebuild,
    })).toBe(false);
    expect(rebuild).not.toHaveBeenCalled();
    expect(h.bindings.get('task:openai-task')?.accountId).toBe('second');
    expect(accountReadOrder()).toEqual([]);
    expect(h.readBlockReasonSpy).toHaveBeenCalledOnce();
  });

  it.each(['usage-read-rejects', 'usage-read-empty', 'login-read-rejects'] as const)(
    'stays on the bound account when its read fails and does not repeat the usage read on the next send (%s)',
    async (failure) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(T0);
        seed({ strategy: 'expiring', boundTo: 'second', siblingCooling: 'none' });
        if (failure === 'usage-read-rejects') h.usage.mockRejectedValue(new Error('usage probe timed out'));
        if (failure === 'usage-read-empty') h.usage.mockResolvedValue({ claudeUsage: null });
        if (failure === 'login-read-rejects') h.read.mockRejectedValue(new Error('status probe timed out'));

        expect(await failOverBeforeSend()).toEqual({ moved: false, rebuilds: 0, boundTo: 'second' });
        const usageReads = usageReadsOf('second');
        expect(usageReads).toBe(failure === 'login-read-rejects' ? 0 : 1);
        expect(usageReadsOf('default')).toBe(0);

        vi.setSystemTime(T0 + MINUTE);
        expect(await failOverBeforeSend()).toEqual({ moved: false, rebuilds: 0, boundTo: 'second' });
        expect(usageReadsOf('second')).toBe(usageReads);
        expect(usageReadsOf('default')).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('does not move onto a second profile of the same spent login and reads each profile once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(T0);
      seed({ strategy: 'expiring', boundTo: 'second', siblingCooling: 'none' });
      const readFullWindow = h.usage.getMockImplementation()!;
      h.usage.mockImplementation(async (provider: string) => readFullWindow(provider, 'anthropic/second'));
      h.read.mockResolvedValue({ authenticated: true, identity: 'same-login@example.test' });

      expect(await failOverBeforeSend()).toEqual({ moved: false, rebuilds: 0, boundTo: 'second' });
      await expect(resumeOnBoundAccount()).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_LIMITED]');
      expect(accountReads()).toEqual({ 'login:second': 1, 'usage:second': 1, 'login:default': 1, 'usage:default': 1 });

      vi.setSystemTime(T0 + MINUTE);
      expect(await failOverBeforeSend()).toEqual({ moved: false, rebuilds: 0, boundTo: 'second' });
      expect(accountReads()).toMatchObject({ 'usage:second': 1, 'usage:default': 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    'owner-changes', 'turn-starts', 'binding-changes', 'smart-routing-takes-over',
    'model-disabled', 'session-attached', 'task-changed-model', 'session-replaced',
  ] as const)(
    'does not move the task when its state changes while the bound account is being read (%s)',
    async (change) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const owner = h.owner;
      let releaseSession: (() => void) | undefined;
      try {
        vi.setSystemTime(T0);
        seed({ strategy: 'expiring', boundTo: 'second', siblingCooling: 'none' });
        const readFullWindow = h.usage.getMockImplementation()!;
        let running = false;
        const row = sessionRow();
        h.usage.mockImplementation(async (...args: unknown[]) => {
          if (change === 'owner-changes') h.owner = `${owner}:next`;
          if (change === 'turn-starts') running = true;
          if (change === 'model-disabled') h.routeAllowed = false;
          if (change === 'task-changed-model') row.model = 'claude-opus';
          if (change === 'session-replaced') row.sdkSessionId = 'replacement';
          if (change === 'session-attached' && !releaseSession) {
            releaseSession = registerSessionSubscriptionAccount(
              SESSION, { id: 'live', assertCurrent: () => undefined } as unknown as NativeSubscriptionAccount, 'second',
            );
          }
          if (change === 'smart-routing-takes-over') h.routedAccount = 'second';
          if (change === 'binding-changes') {
            h.bindings.set(`task:${SESSION}`, { providerId: 'anthropic', accountId: 'default' });
            h.bindings.set('native:native-17889', { providerId: 'anthropic', accountId: 'default' });
          }
          return readFullWindow(...args);
        });
        const outcome = failOverBeforeSend(() => running, () => row);

        if (change === 'owner-changes') {
          await expect(outcome).rejects.toThrow('Subscription account owner changed');
          h.owner = owner;
          expect(h.bindings.get(`task:${SESSION}`)?.accountId).toBe('second');
        } else {
          expect(await outcome).toEqual({
            moved: false,
            rebuilds: 0,
            boundTo: change === 'binding-changes' ? 'default' : 'second',
          });
        }
        expect(usageReadsOf('default')).toBe(0);
      } finally {
        releaseSession?.();
        h.owner = owner;
        vi.useRealTimers();
      }
    },
  );
});

describe.each([
  ['Claude', 'anthropic', 'cc', MODEL], ['ChatGPT', 'openai', 'codex', 'gpt-6'],
] as const)('%s reserve before a local message', (_family, providerId, agentKind, model) => {
  const row: AccountFailoverSession = {
    status: 'active', agentKind, providerId, model, sdkSessionId: 'sdk-reserve',
  };
  const usageOf = (levels: Record<string, number | null>) => h.usage.mockImplementation(async (_provider: string, dir: string) => {
    const utilization = levels[dir.endsWith('second') ? 'second' : 'default']!;
    if (utilization === null) throw new Error('usage endpoint unavailable');
    const resetsAt = Date.now() / 1000 + 86_400;
    if (providerId === 'openai') return { codexUsage: { webSnapshot: null, appServerBuckets: { codex: {
      limitId: 'codex', updatedAt: Date.now(), primary: { usedPercent: utilization, windowMinutes: 10_080, resetsAt }, secondary: null,
    } } } };
    return { claudeUsage: { updatedAt: Date.now(), fiveHour: null, sevenDay: { utilization, resetsAt }, scoped: [] } };
  });
  const prepare = async () => {
    h.bindings.set('task:reserve-task', { providerId, accountId: 'default' });
    const rebuild = vi.fn(async () => {});
    const moved = await prepareSubscriptionAccountFailover('reserve-task', {
      readSession: async () => ({ ...row }), isRunning: () => false, rebuild,
    });
    return { moved, rebuild, accountId: h.bindings.get('task:reserve-task')?.accountId };
  };

  it.each([
    ['a reached reserve', 96], ['an unreadable quota', null],
  ] as const)('moves the task to an account above the reserve after %s', async (_name, level) => {
    h.reserve = 5;
    usageOf({ default: level, second: 20 });
    const result = await prepare();
    expect(result).toMatchObject({ moved: true, accountId: 'second' });
    expect(result.rebuild).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['every other account is also below the reserve', 5, { default: 96, second: 97 }],
    ['the bound account is still above the reserve', 5, { default: 80, second: 20 }],
    ['no reserve is configured', undefined, { default: 96, second: 20 }],
  ] as const)('keeps the task on its account when %s', async (_name, reserve, levels) => {
    h.reserve = reserve;
    usageOf(levels);
    const result = await prepare();
    expect(result).toMatchObject({ moved: false, accountId: 'default' });
    expect(result.rebuild).not.toHaveBeenCalled();
  });
});
