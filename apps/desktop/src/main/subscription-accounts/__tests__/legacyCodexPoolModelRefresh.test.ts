import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubscriptionPoolConfig, SubscriptionProvider } from '../../../shared/subscriptionAccounts.js';
import type { BaseAgent } from '@cindy/maker-core';

const h = vi.hoisted(() => ({
  owner: 'owner-a:1',
  pools: {} as Partial<Record<SubscriptionProvider, SubscriptionPoolConfig>>,
  legacyCodex: {} as Record<string, string>,
  placements: {} as Record<string, string>,
  bindings: new Map<string, { providerId: SubscriptionProvider; accountId: string; via?: string }>(),
  usage: vi.fn(),
  read: vi.fn(),
  readBlockReasonSpy: vi.fn(),
  acquireSpy: vi.fn(),
  rpc: vi.fn(),
  nativeRefreshSpy: vi.fn(async () => true),
}));

vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => [h.owner, ...parts].join('/'),
  activeOwnerScopeKey: () => h.owner,
  getActiveAppSession: () => ({ dataOwnerId: h.owner }),
  getDataOwnerLifetime: () => 1,
  isAppSessionBoundaryPending: () => false,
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
  readSubscriptionAccountCooling: () => ({}),
  writeSubscriptionAccountCooling: async () => undefined,
  clearSubscriptionAccountCooling: async () => undefined,
}));

vi.mock('../../usage/accountUsageStorage.js', () => ({
  readStoredAccountUsage: async () => null,
  writeStoredAccountUsage: async () => undefined,
}));

vi.mock('../nativeCli.js', () => ({
  readNativeAccount: h.read,
  readExistingLogin: async () => ({ login: { identity: (await h.read()).identity } }),
  codexAccountRpc: h.rpc,
  readNativeCodexTokens: vi.fn(async () => ({ canDispatch: () => false })),
  readNativeAccountUsage: h.usage,
  readNativeCodexAccountAndUsage: (directory: string) => {
    const gate = Promise.withResolvers<void>();
    const usageError = Promise.withResolvers<unknown>();
    const usageRead = gate.promise.then(() => h.usage('openai', directory));
    void usageRead.catch((error: unknown) => usageError.resolve(error));
    void usageRead.then(() => usageError.resolve(undefined), () => undefined);
    return {
      auth: h.read('openai', directory),
      usage: usageRead.then((value) => value, () => undefined),
      usageError: usageError.promise,
      requestUsage: gate.resolve,
      skipUsage: gate.reject,
    };
  },
  loginNativeAccount: vi.fn(),
  createNativeLongLivedToken: vi.fn(),
  removeNativeLongLivedToken: vi.fn(),
  readLegacyCodexAccount: vi.fn(),
  loginLegacyCodexAccount: vi.fn(),
  readLegacyCodexProviderAccount: (id: string) => ({ authenticated: true, identity: `${id}@example.test` }),
  loginLegacyCodexProviderAccount: vi.fn(),
}));

vi.mock('../legacyAccountAccess.js', () => ({
  legacyCodexAccountCanRun: () => true,
  openAiRouteAllowsModel: () => true,
  subscriptionRouteAllowsModel: () => true,
  setLegacyCodexAccountPaused: vi.fn(),
}));

vi.mock('../apiKeyMembers.js', () => ({
  apiKeyMemberForConnection: () => undefined,
  apiKeyPoolMember: () => undefined,
  apiKeyPoolMembers: () => [],
  hasApiKeyPoolWithMultipleMembers: () => false,
  apiKeyPoolAllowsAutoSwitch: () => true,
  legacyApiKeyPoolBinding: () => undefined,
  poolDispatchOrder: (_provider: string, accounts: { id: string }[]) => accounts,
}));

vi.mock('../placement.js', () => ({
  accountProviderId: (kind: string, accountId: string) => h.placements[accountId] ?? kind,
  providerAccounts: <T extends { id: string }>(kind: string, accounts: readonly T[], providerId = kind) =>
    accounts.filter(account => (h.placements[account.id] ?? kind) === providerId),
  accountSiblings: <T extends { id: string }>(_kind: string, accounts: readonly T[]) => [...accounts],
  readMergedLegacyCodexAccountId: () => undefined,
  resolveSubscriptionPoolProvider: (providerId: string | null | undefined) =>
    providerId === 'openai' || providerId === 'anthropic'
      ? { kind: providerId, providerId, ownAccount: 'default' }
      : providerId && Object.values(h.legacyCodex).includes(providerId)
        ? { kind: 'openai', providerId }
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
  readLegacyCodexProviderId: (accountId: string) => h.legacyCodex[accountId],
  defaultPool: () => ({
    strategy: 'order',
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }),
  accountDirectory: (provider: string, id: string) => `${provider}/${id}`,
  accountOwnerPrefix: () => 'owner-a-1',
  readAccountBinding: (key: string) => h.bindings.get(key),
  readProviderBoundAccountIds: () => new Set<string>(),
  readBoundSubscriptionAccountIds: () => new Set<string>(),
  replaceTaskAccountBinding: async () => async () => undefined,
  writeAccountBindings: async () => undefined,
  updatePool: async (
    provider: SubscriptionProvider,
    edit: (value: SubscriptionPoolConfig) => SubscriptionPoolConfig,
  ) => {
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
  readModelGroupRoutedAccount: async () => null,
  readModelGroupReserveForDispatch: async () => undefined,
}));

vi.mock('../runtime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime.js')>();
  return {
    ...actual,
    acquireSubscriptionAccount: h.acquireSpy,
  };
});

import { withSubscriptionAccounts } from '../agent.js';

const account = (id: string, paused = false) => ({ id, paused, limit: 4, weight: 1 });

beforeEach(() => {
  h.pools = {};
  h.legacyCodex = {};
  h.placements = {};
  h.bindings.clear();
  h.read.mockReset().mockImplementation(async (_provider: string, dir: string) => ({
    authenticated: true,
    identity: `${dir.split('/').pop()}@example.test`,
  }));
  h.usage.mockReset().mockResolvedValue({});
  h.rpc.mockReset().mockResolvedValue({ data: [], nextCursor: null });
  h.nativeRefreshSpy.mockReset().mockResolvedValue(true);
  h.acquireSpy.mockReset();
});

function codexAgent() {
  return withSubscriptionAccounts({ kind: 'codex', refreshLocalModels: h.nativeRefreshSpy } as unknown as BaseAgent);
}

describe('pool-wide Codex model rediscovery with merged legacy accounts', () => {
  it('fans the refresh out to serving legacy Codex providers when every non-legacy pool account is paused (#19579)', async () => {
    h.pools.openai = {
      strategy: 'order',
      accounts: [account('default', true), account('legacy')],
    };
    h.legacyCodex = { legacy: 'codex-legacy' };

    const agent = codexAgent();
    const refreshed = await agent.refreshLocalModels();

    expect(refreshed).toBe(true);
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.nativeRefreshSpy).toHaveBeenCalledTimes(1);
    expect(h.nativeRefreshSpy).toHaveBeenCalledWith(expect.objectContaining({ credentialMode: 'oauth-bearer', providerId: 'codex-legacy' }));
  });

  it('also covers serving legacy Codex providers when non-legacy accounts refresh normally', async () => {
    h.pools.openai = {
      strategy: 'order',
      accounts: [account('default'), account('legacy')],
    };
    h.legacyCodex = { legacy: 'codex-legacy' };

    const agent = codexAgent();
    await agent.refreshLocalModels();

    expect(h.rpc.mock.calls.map(([directory]) => directory)).toEqual(['openai/default']);
    expect(h.nativeRefreshSpy).toHaveBeenCalledWith(expect.objectContaining({ credentialMode: 'oauth-bearer', providerId: 'codex-legacy' }));
  });

  it('refreshes each native connection merged into a serving source when the built-in pool is disconnected', async () => {
    h.pools.openai = {
      strategy: 'order',
      disconnected: true,
      accounts: [account('default'), account('original'), account('imported'), account('inactive')],
    };
    h.legacyCodex = { original: 'openai-a', imported: 'openai-b', inactive: 'openai-c' };
    h.placements = { default: 'openai-a', original: 'openai-a', imported: 'openai-a' };

    const refreshed = await codexAgent().refreshLocalModels({ credentialMode: 'oauth-bearer' });

    expect(refreshed).toBe(true);
    expect(h.rpc.mock.calls.map(([directory]) => directory)).toEqual(['openai/default']);
    expect(h.nativeRefreshSpy).toHaveBeenCalledTimes(2);
    expect(h.nativeRefreshSpy).toHaveBeenCalledWith(expect.objectContaining({ credentialMode: 'oauth-bearer', providerId: 'openai-a' }));
    expect(h.nativeRefreshSpy).toHaveBeenCalledWith(expect.objectContaining({ credentialMode: 'oauth-bearer', providerId: 'openai-b' }));
  });

  it('skips paused legacy Codex providers', async () => {
    h.pools.openai = {
      strategy: 'order',
      accounts: [account('default', true), account('legacy', true)],
    };
    h.legacyCodex = { legacy: 'codex-legacy' };

    const agent = codexAgent();
    await agent.refreshLocalModels();

    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.nativeRefreshSpy).not.toHaveBeenCalled();
  });

  it('skips legacy Codex providers of a disconnected pool', async () => {
    h.pools.openai = {
      strategy: 'order',
      disconnected: true,
      accounts: [account('default'), account('legacy')],
    };
    h.legacyCodex = { legacy: 'codex-legacy' };

    const agent = codexAgent();
    await agent.refreshLocalModels();

    expect(h.nativeRefreshSpy).not.toHaveBeenCalled();
  });

  it('fans out when the refresh is scoped to the pool itself', async () => {
    h.pools.openai = {
      strategy: 'order',
      accounts: [account('default', true), account('legacy')],
    };
    h.legacyCodex = { legacy: 'codex-legacy' };

    const agent = codexAgent();
    await agent.refreshLocalModels({ providerId: 'openai' });

    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.nativeRefreshSpy).toHaveBeenCalledWith(expect.objectContaining({ credentialMode: 'oauth-bearer', providerId: 'codex-legacy' }));
  });
});
