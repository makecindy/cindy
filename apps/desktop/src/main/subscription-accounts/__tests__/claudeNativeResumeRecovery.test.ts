import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { NATIVE_SUBSCRIPTION_ACCOUNT, type BaseAgent, type StartSessionOptions } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SubscriptionAccountConfig, SubscriptionPoolConfig, SubscriptionProvider } from '../../../shared/subscriptionAccounts.js';
import type { SessionRowSnapshot } from '../../localDb/sessionDispatchSnapshot.js';

const h = vi.hoisted(() => ({
  owner: 'owner-recovery',
  tmpRoot: '',
  pools: {} as Partial<Record<SubscriptionProvider, SubscriptionPoolConfig>>,
  bindings: new Map<string, { providerId: SubscriptionProvider; accountId: string; via?: string }>(),
  accountDirs: new Map<string, string>(),
  read: vi.fn(async () => ({ authenticated: true, identity: 'user@example.com' })),
}));

vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.tmpRoot || os.tmpdir(), h.owner, ...parts),
  activeOwnerScopeKey: () => h.owner,
  getActiveAppSession: () => ({ dataOwnerId: h.owner }),
  getDataOwnerLifetime: () => 1,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../maker-host/nativeProviderAuthBinding.js', () => ({
  bindNativeProviderAuth: vi.fn(),
  isNativeProviderAuthBound: () => true,
  isNativeProviderAuthSharedSystemCredential: () => false,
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
vi.mock('../../model-groups/sessionBindings.js', () => ({
  readModelGroupReserveForDispatch: async () => undefined,
  readModelGroupRoutedAccount: async () => undefined,
}));
vi.mock('../nativeCli.js', () => ({
  readNativeAccount: h.read,
  readExistingLogin: async () => ({ login: { identity: 'user@example.com' } }),
  readNativeAccountUsage: async () => null,
  readNativeCodexAccountAndRateLimits: async () => ({ authenticated: true }),
  readNativeCodexTokens: async () => ({ canDispatch: () => false }),
  loginNativeAccount: vi.fn(),
  createNativeLongLivedToken: vi.fn(),
  removeNativeLongLivedToken: vi.fn(),
  readLegacyCodexAccount: vi.fn(),
  loginLegacyCodexAccount: vi.fn(),
  readLegacyCodexProviderAccount: vi.fn(),
  loginLegacyCodexProviderAccount: vi.fn(),
  codexAccountRpc: vi.fn(),
}));
vi.mock('../legacyAccountAccess.js', () => ({
  legacyCodexAccountCanRun: () => true,
  subscriptionRouteAllowsModel: async () => true,
}));
vi.mock('../placement.js', async original => {
  const actual = await original<typeof import('../placement.js')>();
  return {
    ...actual,
    resolveSubscriptionPoolProvider: (providerId: string | null | undefined) =>
      providerId === 'anthropic'
        ? { kind: 'anthropic' as const, providerId: 'anthropic', ownAccount: 'default' }
        : null,
    accountProviderId: (kind: SubscriptionProvider) => kind,
    providerAccounts: <T extends { id: string }>(_kind: SubscriptionProvider, accounts: readonly T[]) => [...accounts],
    pinnedOwnAccount: () => undefined,
    readMergedProviderAccount: () => undefined,
    readProviderStrategy: () => undefined,
  };
});
vi.mock('../store.js', async original => {
  const actual = await original<typeof import('../store.js')>();
  return {
    ...actual,
    readPool: (provider: SubscriptionProvider) => h.pools[provider] ?? null,
    readAccountBinding: (key: string, provider: SubscriptionProvider) => h.bindings.get(`${provider}:${key}`),
    writeAccountBindings: async (keys: string[], providerId: SubscriptionProvider, accountId: string, via?: string) => {
      const through = via && via !== providerId ? { via } : {};
      for (const key of keys.filter(Boolean)) {
        h.bindings.set(`${providerId}:${key}`, { providerId, accountId, ...through });
      }
    },
    accountDirectory: (_provider: SubscriptionProvider, id: string) => {
      const dir = h.accountDirs.get(id);
      if (!dir) throw new Error(`missing directory for ${id}`);
      return dir;
    },
    readLegacyCodexProviderId: () => undefined,
    readLegacyCodexAccountId: () => undefined,
  };
});

import { withSubscriptionAccounts } from '../agent.js';
import { describeSubscriptionAccountUnavailable, findUnboundClaudeHistoryAccount } from '../claudeHistoryAccount.js';
import { prepareSubscriptionAccountForSend } from '../prepareSend.js';
import { readTaskPoolAccount } from '../taskAccount.js';

const ACCOUNT_1 = 'cindy-000000000001-00000000-0000-4000-8000-000000000001';
const ACCOUNT_2 = 'cindy-000000000001-00000000-0000-4000-8000-000000000002';

function makeAccount(id: string, paused = false): SubscriptionAccountConfig {
  return { id, paused, limit: 4, weight: 1 };
}

describe('unbound Claude history self-healing across agent, taskAccount, and prepareSend', () => {
  let tmpRoot = '';
  let dirDefault = '';
  let dir1 = '';
  let dir2 = '';

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-claude-heal-'));
    h.tmpRoot = tmpRoot;
    dirDefault = path.join(tmpRoot, 'default');
    dir1 = path.join(tmpRoot, 'acc-1');
    dir2 = path.join(tmpRoot, 'acc-2');
    h.owner = `owner-recovery-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    h.pools = {};
    h.bindings.clear();
    h.accountDirs.clear();
    h.accountDirs.set('default', dirDefault);
    h.accountDirs.set(ACCOUNT_1, dir1);
    h.accountDirs.set(ACCOUNT_2, dir2);
    h.read.mockReset().mockResolvedValue({ authenticated: true, identity: 'user@example.com' });
  });

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function placeTranscript(accountDir: string, sessionId: string, project = '-work-repo'): Promise<string> {
    const dir = path.join(accountDir, 'projects', project);
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${sessionId}.jsonl`);
    await fsp.writeFile(file, '{"type":"user","sessionId":"' + sessionId + '"}\n', 'utf8');
    return file;
  }

  it('self-heals bindings and resumes natively when exactly one unpaused account holds the transcript', async () => {
    h.pools.anthropic = { strategy: 'expiring', accounts: [makeAccount(ACCOUNT_1), makeAccount(ACCOUNT_2)] };
    await placeTranscript(dir1, 'resume-unique-1');

    const start = vi.fn(async (_options: StartSessionOptions) => ({ id: 'resume-unique-1', send: async () => {}, close: async () => {} }));
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);

    const handle = await agent.startSession({
      providerId: 'anthropic',
      sessionId: 'imp-claude-1',
      resumeSessionId: 'resume-unique-1',
      model: 'claude-sonnet-4-6',
    } as StartSessionOptions);

    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe(dir1);
    expect(h.bindings.get('anthropic:task:imp-claude-1')).toEqual({ providerId: 'anthropic', accountId: ACCOUNT_1 });
    expect(h.bindings.get('anthropic:native:resume-unique-1')).toEqual({ providerId: 'anthropic', accountId: ACCOUNT_1 });
    await handle.close();
  });

  it('throws SUBSCRIPTION_ACCOUNT_UNAVAILABLE when zero or two unpaused accounts hold the transcript', async () => {
    h.pools.anthropic = { strategy: 'expiring', accounts: [makeAccount(ACCOUNT_1), makeAccount(ACCOUNT_2)] };
    const start = vi.fn(async () => ({ id: 'never', send: async () => {}, close: async () => {} }));
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);

    await expect(agent.startSession({
      providerId: 'anthropic',
      sessionId: 'imp-missing',
      resumeSessionId: 'resume-missing',
      model: 'claude-sonnet-4-6',
    } as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(h.bindings.size).toBe(0);

    await placeTranscript(dir1, 'resume-ambiguous');
    await placeTranscript(dir2, 'resume-ambiguous');
    await expect(agent.startSession({
      providerId: 'anthropic',
      sessionId: 'imp-ambiguous',
      resumeSessionId: 'resume-ambiguous',
      model: 'claude-sonnet-4-6',
    } as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(h.bindings.size).toBe(0);
    expect(start).not.toHaveBeenCalled();
  });

  it('does not select paused accounts or symlinks during self-healing', async () => {
    h.pools.anthropic = { strategy: 'expiring', accounts: [makeAccount(ACCOUNT_1, true), makeAccount(ACCOUNT_2, false)] };
    await placeTranscript(dir1, 'resume-paused');

    const start = vi.fn(async () => ({ id: 'never', send: async () => {}, close: async () => {} }));
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);

    await expect(agent.startSession({
      providerId: 'anthropic',
      sessionId: 'imp-paused',
      resumeSessionId: 'resume-paused',
      model: 'claude-sonnet-4-6',
    } as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');

    const externalTarget = path.join(tmpRoot, 'outside.jsonl');
    await fsp.writeFile(externalTarget, '{"type":"user"}\n', 'utf8');
    const symlinkDir = path.join(dir2, 'projects', '-work-link');
    await fsp.mkdir(symlinkDir, { recursive: true });
    await fsp.symlink(externalTarget, path.join(symlinkDir, 'resume-symlink.jsonl'));

    await expect(agent.startSession({
      providerId: 'anthropic',
      sessionId: 'imp-symlink',
      resumeSessionId: 'resume-symlink',
      model: 'claude-sonnet-4-6',
    } as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(start).not.toHaveBeenCalled();
  });

  it('preserves default account binding behavior when default exists in the pool', async () => {
    h.pools.anthropic = { strategy: 'expiring', accounts: [makeAccount('default'), makeAccount(ACCOUNT_1)] };
    await placeTranscript(dir1, 'resume-with-default');

    const start = vi.fn(async (_options: StartSessionOptions) => ({ id: 'resume-with-default', send: async () => {}, close: async () => {} }));
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);

    const handle = await agent.startSession({
      providerId: 'anthropic',
      sessionId: 'imp-default',
      resumeSessionId: 'resume-with-default',
      model: 'claude-sonnet-4-6',
    } as StartSessionOptions);

    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe(dirDefault);
    expect(h.bindings.get('anthropic:task:imp-default')).toEqual({ providerId: 'anthropic', accountId: 'default' });
    expect(h.bindings.get('anthropic:native:resume-with-default')).toEqual({ providerId: 'anthropic', accountId: 'default' });
    await handle.close();
  });

  it('resolves the same account in readTaskPoolAccount and skips rebuild in prepareSubscriptionAccountForSend', async () => {
    h.pools.anthropic = { strategy: 'expiring', accounts: [makeAccount(ACCOUNT_1), makeAccount(ACCOUNT_2)] };
    await placeTranscript(dir1, 'resume-prepare-1');

    const row = {
      status: 'active',
      providerId: 'anthropic',
      agentKind: 'cc',
      sdkSessionId: 'resume-prepare-1',
      model: 'claude-sonnet-4-6',
      remoteHostId: null,
      agentDeviceId: null,
    } as SessionRowSnapshot;

    expect(findUnboundClaudeHistoryAccount('resume-prepare-1')).toBe(ACCOUNT_1);
    expect(readTaskPoolAccount('imp-prepare-1', row)).toEqual({
      provider: 'anthropic',
      providerId: 'anthropic',
      accountId: ACCOUNT_1,
    });

    const rebuild = vi.fn(async () => {});
    const switched = await prepareSubscriptionAccountForSend('imp-prepare-1', {
      readSession: async () => row,
      isRunning: () => false,
      rebuild,
    });
    expect(switched).toBe(false);
    expect(rebuild).not.toHaveBeenCalled();

    const start = vi.fn(async () => ({ id: 'resume-prepare-1', send: async () => {}, close: async () => {} }));
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({
      providerId: 'anthropic',
      sessionId: 'imp-prepare-1',
      resumeSessionId: 'resume-prepare-1',
      model: 'claude-sonnet-4-6',
    } as StartSessionOptions);
    await handle.close();

    const switchedAfterHeal = await prepareSubscriptionAccountForSend('imp-prepare-1', {
      readSession: async () => row,
      isRunning: () => false,
      rebuild,
    });
    expect(switchedAfterHeal).toBe(false);
    expect(rebuild).not.toHaveBeenCalled();
  });

  it('describes subscription-account-unavailable diagnostics without exposing filesystem paths', async () => {
    h.pools.anthropic = { strategy: 'expiring', accounts: [makeAccount(ACCOUNT_1), makeAccount(ACCOUNT_2)] };
    await placeTranscript(dir1, 'resume-diag');
    await placeTranscript(dir2, 'resume-diag');

    const diag = describeSubscriptionAccountUnavailable({
      sessionId: 'imp-diag',
      providerId: 'anthropic',
      agentKind: 'claude-code',
      resumeSessionId: 'resume-diag',
    });

    expect(diag).toEqual({
      provider: 'anthropic',
      missingBindingKeys: ['task', 'native'],
      poolAccountCount: 2,
      transcriptInAccountDir: false,
      transcriptMatchingAccounts: 2,
    });
    expect(JSON.stringify(diag)).not.toContain(tmpRoot);
  });
});
