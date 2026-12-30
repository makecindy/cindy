import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseProviderShareInsights } from '../../../shared/providerShareInsights';
const state = vi.hoisted(() => ({
  owner: 0,
  group: null as unknown,
  providers: [] as unknown[],
  snapshot: null as unknown,
  personal: false,
  pool: undefined as unknown,
  pluginPool: undefined as unknown,
  pluginPrefs: {} as Record<string, { suspended?: true }>,
  pluginQuotaKey: 'v1',
  pluginIdentities: [] as string[],
  endpoint: 'region-a',
}));
const remote = vi.hoisted(() => vi.fn());
const readers = vi.hoisted(() => ({ claude: vi.fn(), xai: vi.fn(), codex: vi.fn(), codexCached: vi.fn(), plugin: vi.fn() }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => String(state.owner),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../authManager.js', () => ({
  getAuthState: () => ({
    mode: 'cloud',
    user: { membershipKind: state.personal ? 'personal' : 'organization' },
  }),
}));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => state.endpoint }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders: async () => state.providers }),
}));
vi.mock('../../maker-host/plugin-engine-prefs-store.js', () => ({
  readPluginEnginePrefs: (key: string) => state.pluginPrefs[key] ?? {},
}));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({
  isPluginEngineQuotaCacheKeyCompatible: (before: string, after: string) => before === after,
  listPluginEngineAccountIdentities: () => state.pluginIdentities,
  readPluginEnginePoolAccountUsages: (...args: unknown[]) => readers.plugin(...args),
  readPluginEngineQuotaCacheKey: () => state.pluginQuotaKey,
}));
vi.mock('../../usageBroadcaster.js', () => ({
  readCodexAccountUsageSnapshot: (...args: unknown[]) => readers.codexCached(...args),
}));
vi.mock('../../maker-ipc/usage.js', () => ({
  readClaudeSubscriptionUsageSnapshotForDeviceLink: readers.claude,
  readXaiSubscriptionUsageSnapshotForDeviceLink: readers.xai,
  readCodexRateLimitsForHost: readers.codex,
}));
vi.mock('../../provider-group/managementClient.js', () => ({ invokeProviderManagement: remote }));
vi.mock('../../provider-group/store.js', () => ({ readProviderGroup: () => state.group }));
const creditUsage = vi.hoisted(() => vi.fn());
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: creditUsage }));
vi.mock('../../usage/claudeAccountUsage.js', () => ({
  readClaudeAccountUsageSnapshot: () => state.snapshot,
  readClaudeAccountQuotaClear: () => null,
  triggerClaudeAccountUsageRefresh: async () => {},
}));
vi.mock('../index.js', () => ({ remoteBackgroundInvoke: vi.fn() }));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  readSubscriptionPoolAccountUsages: async () => state.pool,
}));
import {
  createDesktopShareQuotaReader,
  invalidateProviderShareQuotaCache,
  readProviderShareQuotaAccount,
  readProviderShareQuotaAccountResult,
  readProviderShareQuotaAccounts,
} from '../providerShareQuota';
const readReshare = vi.fn();
const readProviderShareQuota = createDesktopShareQuotaReader(readReshare);
const ready = {
  state: 'ready',
  updatedAt: 1,
  windows: [],
  balance: { remaining: 0, total: 100, currency: 'USD', resetsAt: null, pools: [] },
};
beforeEach(() => {
  state.owner++;
  state.personal = false;
  state.group = null;
  state.providers = [{ id: 'xd', connected: true, auth: { method: 'apiKey' } }];
  state.snapshot = null;
  state.pool = undefined;
  state.pluginPool = undefined;
  state.pluginPrefs = {};
  state.pluginQuotaKey = 'v1';
  state.pluginIdentities = [];
  state.endpoint = 'region-a';
  readers.plugin.mockReset().mockImplementation(async () => state.pluginPool);
  remote.mockReset().mockResolvedValue(ready);
  readReshare.mockReset();
});
afterEach(() => vi.useRealTimers());
describe('share quota projection', () => {
  it('joins a slow quota read beyond cache expiry without extending its freshness', async () => {
    vi.useFakeTimers();
    state.providers = [{ id: 'anthropic', connected: true, source: 'builtin', auth: { method: 'oauth', native: 'claude' } }];
    let finish!: (value: unknown) => void;
    readers.claude.mockReset().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ updatedAt: 2, fiveHour: { utilization: 20, resetsAt: null } });
    const first = readProviderShareQuotaAccount('anthropic');
    await vi.advanceTimersByTimeAsync(30_001);
    const second = readProviderShareQuotaAccount('anthropic');
    await vi.advanceTimersByTimeAsync(0);
    const callsBeforeReply = readers.claude.mock.calls.length;
    finish({ updatedAt: 1, fiveHour: { utilization: 10, resetsAt: null } });
    const results = await Promise.all([first, second]);
    expect(callsBeforeReply).toBe(1);
    expect(results.map(row => row.updatedAt)).toEqual([1, 1]);
    expect((await readProviderShareQuotaAccount('anthropic')).updatedAt).toBe(2);
    expect(readers.claude).toHaveBeenCalledTimes(2);
  });

  it('does not reuse a display quota across regions or return a late result after a region change', async () => {
    state.providers = [{ id: 'anthropic', connected: true, source: 'builtin', auth: { method: 'oauth', native: 'claude' } }];
    readers.claude.mockReset().mockResolvedValue({ updatedAt: 1, fiveHour: { utilization: 10, resetsAt: null } });
    await readProviderShareQuotaAccount('anthropic');
    state.endpoint = 'region-b';
    readers.claude.mockResolvedValue({ updatedAt: 2, fiveHour: { utilization: 20, resetsAt: null } });
    expect((await readProviderShareQuotaAccount('anthropic')).updatedAt).toBe(2);
    state.owner++;
    readers.claude.mockImplementationOnce(async () => { state.endpoint = 'region-c'; return { updatedAt: 3 }; });
    await expect(readProviderShareQuotaAccount('anthropic')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('distinguishes real zero from unavailable and unsupported sources', async () => {
    state.snapshot = { fetchedAt: 1, maxBudget: 100, spend: 100, currency: 'USD' };
    expect(await readProviderShareQuotaAccount('xd')).toMatchObject({
      state: 'ready',
      balance: { remaining: 0 },
    });
    state.owner++;
    state.snapshot = null;
    expect(await readProviderShareQuotaAccount('xd')).toMatchObject({
      state: 'unavailable',
      balance: null,
    });
    state.providers = [{ id: 'custom', connected: true, auth: { method: 'apiKey' } }];
    expect(await readProviderShareQuotaAccount('custom')).toMatchObject({
      state: 'unsupported',
      balance: null,
    });
  });
  it('projects personal Cindy credit pools without grants or account details', async () => {
    state.personal = true;
    creditUsage.mockResolvedValue({
      available: '7',
      scale: 9,
      observedAt: '2026-10-19T00:00:00Z',
      ledgerUpdatedAt: null,
      plan: { remaining: '4', used: '6', total: '10' },
      purchased: { remaining: '3', used: null, total: null },
      promotional: { remaining: '0', used: '0', total: '0' },
      promotionalGrants: [],
      promotionalGrantsComplete: true,
      promotionalGrantConsistency: 'OBSERVED',
      email: 'private@example.test',
    });
    const result = await readProviderShareQuotaAccount('xd');
    expect(result).toMatchObject({
      state: 'ready',
      balance: {
        remaining: 7,
        total: null,
        pools: [
          { kind: 'plan', remaining: 4, total: 10 },
          { kind: 'purchased', remaining: 3, total: null },
          { kind: 'promotional', remaining: 0, total: 0 },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/email|promotionalGrants|private/);
  });
  it('uses the existing subscription window reader without forwarding account identity', async () => {
    state.providers = [
      {
        id: 'anthropic',
        connected: true,
        source: 'builtin',
        auth: { method: 'oauth', native: 'claude' },
      },
    ];
    readers.claude.mockResolvedValue({
      fiveHour: { utilization: 100, resetsAt: Date.now() + 60_000 },
      updatedAt: 123,
      accountFingerprint: 'secret',
    });
    const result = await readProviderShareQuotaAccount('anthropic');
    expect(result).toMatchObject({
      state: 'ready',
      updatedAt: 123,
      windows: [{ kind: 'session', remainingPercent: 0, windowMinutes: 300 }],
    });
    expect(JSON.stringify(result)).not.toContain('secret');
  });
  it.each([false, true])('does not borrow old quota from an empty target pool (compatibility alias: %s)', async alias => {
    state.providers = [{ id: 'legacy', connected: true, auth: { method: 'oauth', native: 'claude' },
      ...(alias ? { subscriptionPoolAlias: true } : { subscriptionAccountPool: 'anthropic' }) }];
    state.pool = [];
    readers.claude.mockClear();
    readers.claude.mockResolvedValue({ updatedAt: 1, sevenDay: { utilization: 25, resetsAt: Date.now() / 1000 + 3600 } });
    const result = await readProviderShareQuota('legacy');
    expect(result.accounts[0]).toMatchObject({ state: 'unavailable', windows: [] });
    expect(readers.claude).not.toHaveBeenCalled();
  });

  it('uses the authoritative pool kind for created subscriptions and marks opencode-go unsupported', async () => {
    const resetsAt = Date.now() / 1000 + 3600;
    state.providers = [{
      id: 'anthropic-sub-a1b2c3d4',
      connected: true,
      auth: { method: 'oauth' },
      subscriptionAccountPool: 'anthropic',
    }];
    state.pool = [{
      kind: 'anthropic',
      usage: { claudeUsage: { updatedAt: 10, fiveHour: { utilization: 20, resetsAt }, sevenDay: { utilization: 45, resetsAt } } },
    }];
    const claudeResult = await readProviderShareQuota('anthropic-sub-a1b2c3d4');
    expect(claudeResult.accounts).toHaveLength(1);
    expect(claudeResult.accounts[0]).toMatchObject({
      state: 'ready',
      windows: [
        { kind: 'session', remainingPercent: 80 },
        { kind: 'week', remainingPercent: 55 },
      ],
    });

    state.owner++;
    state.pool = undefined;
    state.providers = [{
      id: 'opencode-go-1',
      connected: true,
      auth: { method: 'apiKey' },
      access: { kind: 'coding-plan', product: 'OpenCode Go' },
      agents: ['claude-code'],
      routing: {
        'claude-code': { kind: 'anthropic-messages', baseUrl: 'https://opencode.ai/zen/go/v1' },
      },
    }];
    expect(await readProviderShareQuotaAccount('opencode-go-1')).toMatchObject({ state: 'unsupported', windows: [] });
    expect(readers.codex).not.toHaveBeenCalled();
  });

  it.each(['claude', 'codex'])('expands the accounts of a named %s target without borrowing its old login', async native => {
    const providerId = `${native}-target`;
    state.providers = [{ id: providerId, connected: true, auth: { method: 'oauth', native } }];
    const resetsAt = Date.now() / 1000 + 3600;
    state.pool = [25, 60].map(percent => ({ usage: native === 'claude'
      ? { claudeUsage: { updatedAt: 1, sevenDay: { utilization: percent, resetsAt } } }
      : { codexUsage: { appServerBuckets: { codex: { updatedAt: 1,
        secondary: { usedPercent: percent, windowMinutes: 10_080, resetsAt } } } } } }));
    const result = await readProviderShareQuota(providerId);
    expect(result.accounts.map(account => account.windows.map(window => window.remainingPercent)))
      .toEqual([[75], [40]]);
  });

  it('lists every assignable pooled subscription account with all of its windows', async () => {
    state.providers = [
      { id: 'anthropic', connected: true, source: 'builtin', auth: { method: 'oauth', native: 'claude' } },
    ];
    const resetsAt = Date.now() / 1000 + 3600;
    readers.claude.mockResolvedValue({
      sevenDay: { utilization: 86, resetsAt },
      updatedAt: 1,
    });
    state.pool = [
      { usage: { claudeUsage: { updatedAt: 1, sevenDay: { utilization: 86, resetsAt } } } },
      {
        usage: {
          claudeUsage: {
            updatedAt: 2,
            fiveHour: { utilization: 30, resetsAt },
            sevenDay: { utilization: 40, resetsAt },
            scoped: [{ modelId: 'claude-fable', modelDisplayName: 'Fable', utilization: 16, resetsAt }],
            accountFingerprint: 'secret',
          },
        },
      },
    ];
    const result = await readProviderShareQuota('anthropic');
    expect(result).toMatchObject({ group: true, partial: false });
    expect(result.accounts.map((account) => account.windows.map((w) => [w.kind, w.label, w.remainingPercent]))).toEqual([
      [['week', null, 14]],
      [
        ['session', null, 70],
        ['week', null, 60],
        ['scoped', 'Fable', 84],
      ],
    ]);
    expect(JSON.stringify(result)).not.toContain('secret');
    const member = await readProviderShareQuotaAccountResult('anthropic');
    expect(member).toMatchObject({ windows: [{ kind: 'week' }], accounts: result.accounts });
    state.owner++;
    state.pool = [(state.pool as unknown[])[0]];
    readers.claude.mockClear();
    expect(await readProviderShareQuota('anthropic')).toMatchObject({ group: false, accounts: [{ windows: [{ kind: 'week' }] }] });
    expect(await readProviderShareQuotaAccountResult('anthropic')).not.toHaveProperty('accounts');
    expect(readers.claude).not.toHaveBeenCalled();
  });
  it('sends the plan tier of each pooled account without its plan name or identity', async () => {
    state.providers = [{ id: 'anthropic', connected: true, source: 'builtin', auth: { method: 'oauth', native: 'claude' } }];
    const usage = { claudeUsage: { updatedAt: 1, sevenDay: { utilization: 5, resetsAt: Date.now() / 1000 + 3600 } } };
    state.pool = [
      { kind: 'anthropic', usage, account: { plan: 'team', planTier: 'max_5x', planDisplayName: 'Team' } },
      { kind: 'anthropic', usage, account: { plan: 'team', planDisplayName: 'Team' } },
      { kind: 'anthropic', usage: { claudeUsage: { ...usage.claudeUsage, subscriptionType: 'max', planTier: 'max_20x' } }, account: {} },
      { kind: 'anthropic', usage, account: { plan: 'private-org-plan' } },
      { kind: 'anthropic', usage: undefined, account: { plan: 'max', planTier: 'max_20x' } },
    ];
    const result = await readProviderShareQuota('anthropic');
    expect(result.accounts.map(account => account.capacityTier)).toEqual(['max-5x', 'team', 'max-20x', undefined, undefined]);
    expect(JSON.stringify(result)).not.toMatch(/private-org-plan|planDisplayName/);
  });
  it('keeps only well-formed plan tiers from group member computers and older or newer senders', async () => {
    state.group = { members: [{ kind: 'device', agentDeviceId: 'new-device', providerId: 'anthropic' }] };
    remote.mockResolvedValue({ ...ready, accounts: [
      { ...ready, capacityTier: 'max-5x' }, { ...ready, capacityTier: 'user@example.test' }, ready,
    ] });
    const quota = await readProviderShareQuota('anthropic');
    expect(quota.accounts).toEqual([{ ...ready, capacityTier: 'max-5x' }, ready, ready]);
    const view = { version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
      quota: { ...quota, accounts: [...quota.accounts, { ...ready, capacityTier: 'x'.repeat(33) }, { ...ready, capacityTier: 7 }] } };
    expect(parseProviderShareInsights(view)?.quota?.accounts.map(account => account.capacityTier))
      .toEqual(['max-5x', undefined, undefined, undefined, undefined]);
  });
  it('expands pooled accounts reported by a group member computer and keeps older members readable', async () => {
    state.group = {
      members: [
        { kind: 'device', agentDeviceId: 'new-device', providerId: 'anthropic' },
        { kind: 'device', agentDeviceId: 'old-device', providerId: 'anthropic' },
      ],
    };
    const second = { ...ready, balance: null, windows: [{ kind: 'week', label: null, remainingPercent: 60, resetsAt: null, windowMinutes: 10080 }] };
    remote.mockImplementation(async (_invoke: unknown, deviceId: string) =>
      deviceId === 'new-device' ? { ...ready, accounts: [ready, { ...second, email: 'private@example.test' }] } : ready,
    );
    const result = await readProviderShareQuota('anthropic');
    expect(result.accounts).toEqual([ready, second, ready]);
    expect(JSON.stringify(result)).not.toContain('private');
    state.owner++;
    state.group = { members: [{ kind: 'device', agentDeviceId: 'new-device', providerId: 'anthropic' }] };
    remote.mockResolvedValue({ ...ready, accounts: Array.from({ length: 33 }, () => second) });
    expect((await readProviderShareQuota('anthropic')).accounts).toHaveLength(32);
  });
  it.each([16, 17])('keeps %i full member pools readable within the existing wire contract', async (members) => {
    state.group = {
      members: Array.from({ length: members }, (_, index) => ({
        kind: 'device', agentDeviceId: `device-${index}`, providerId: 'anthropic',
      })),
    };
    remote.mockResolvedValue({ ...ready, accounts: Array.from({ length: 32 }, () => ready) });
    const quota = await readProviderShareQuota('anthropic');
    const response = {
      version: 1,
      capabilities: { quota: true, usage: true },
      status: { quota: 'ready', usage: 'ready' },
      quota,
      usage: { todayKey: '2026-11-07', coverageStart: null, parties: [] },
    };
    expect(parseProviderShareInsights(response)).toEqual(response);
    expect(quota.accounts).toHaveLength(512);
    expect(quota.partial).toBe(members > 16);
  });
  it('omits borrowed accounts without a viewer and strips remote identity fields while coalescing repeated queries', async () => {
    state.group = {
      members: [
        { kind: 'device', agentDeviceId: 'own-device', providerId: 'xd' },
        { kind: 'share', agentDeviceId: 'share:borrowed', providerId: 'xd' },
      ],
    };
    remote.mockResolvedValue({
      ...ready,
      deviceId: 'secret',
      email: 'private@example.test',
      balance: { ...ready.balance, credential: 'secret' },
    });
    const [first, second] = await Promise.all([
      readProviderShareQuota('xd'),
      readProviderShareQuota('xd'),
    ]);
    expect(first).toEqual({ group: true, partial: true, accounts: [ready] });
    expect(second).toEqual(first);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(remote.mock.calls[0][1]).toBe('own-device');
    expect(JSON.stringify(first)).not.toMatch(/secret|email|deviceId|credential/);
    expect(readReshare).not.toHaveBeenCalled();
  });
  it('includes every approved upstream account without forwarding identities or sharing cached permissions', async () => {
    state.group = { members: [
      { kind: 'device', agentDeviceId: 'own-device', providerId: 'xd' },
      { kind: 'share', agentDeviceId: 'share:b', providerId: 'xd' },
      { kind: 'share', agentDeviceId: 'share:c', providerId: 'xd' },
    ] };
    const viewer = { shareId: 'downstream', memberId: 'one' };
    readReshare.mockImplementation(async (device, target) => {
      if (target.memberId !== viewer.memberId) throw new Error('PERMISSION_DENIED');
      const accounts = device === 'share:b' ? [{ ...ready, updatedAt: 2 }, { ...ready, updatedAt: 3 }] : [{ ...ready, updatedAt: 4 }];
      return {
        capabilities: { quota: true }, status: { quota: 'ready' },
        quota: { partial: false, accounts: accounts.map(account => ({
          ...account, email: 'hidden@example.test', deviceId: device, routing: { models: ['private'] },
        })) },
        usage: { parties: ['private'] }, memberBudget: { used: 100 },
      };
    });
    expect(await readProviderShareQuota('xd', viewer)).toEqual({
      group: true, partial: false, accounts: [ready, ...[2, 3, 4].map(updatedAt => ({ ...ready, updatedAt }))],
    });
    expect(readReshare).toHaveBeenCalledWith('share:b', viewer);
    expect(readReshare).toHaveBeenCalledWith('share:c', viewer);
    const next = await readProviderShareQuota('xd', { ...viewer, memberId: 'two' });
    expect(next.partial).toBe(true);
    expect(next.accounts.map(account => account.state)).toEqual(['ready', 'unavailable', 'unavailable']);
    expect(remote).toHaveBeenCalledTimes(1);
  });
  it('keeps other accounts for hidden, offline and legacy upstreams and retries without reusing a revoked view', async () => {
    state.group = { members: ['b', 'c', 'd'].map(id => ({ kind: 'share', agentDeviceId: 'share:' + id, providerId: 'xd' })) };
    const viewer = { shareId: 'downstream', memberId: 'one' };
    readReshare.mockResolvedValueOnce({ capabilities: { quota: true }, status: { quota: 'ready' }, quota: { accounts: [ready] } })
      .mockRejectedValueOnce({ code: 'DEVICE_LINK_DEVICE_OFFLINE' })
      .mockRejectedValueOnce({ code: 'UNSUPPORTED_CAPABILITY' });
    const view = await readProviderShareQuota('xd', viewer);
    expect(view.partial).toBe(true);
    expect(view.accounts.map(account => account.state)).toEqual(['ready', 'offline', 'needs-update']);
    readReshare.mockResolvedValue({ capabilities: { quota: false }, status: { quota: 'disabled' }, quota: { accounts: [ready] } });
    expect(await readProviderShareQuota('xd', viewer)).toEqual({ group: true, partial: true, accounts: [] });
    expect(remote).not.toHaveBeenCalled();
  });
  it.each([
    ['[UNSUPPORTED_CAPABILITY]', 'needs-update'],
    ['[DEVICE_LINK_DEVICE_OFFLINE]', 'offline'],
  ])('keeps a distinct state for %s', async (message, expected) => {
    state.group = { members: [{ kind: 'device', agentDeviceId: 'd', providerId: 'xd' }] };
    remote.mockRejectedValue(new Error(message));
    expect((await readProviderShareQuota('xd')).accounts[0].state).toBe(expected);
  });
  it('discards group results when membership changes in flight', async () => {
    state.group = { members: [{ kind: 'device', agentDeviceId: 'd', providerId: 'xd' }] };
    remote.mockImplementation(async () => {
      state.group = { members: [] };
      return ready;
    });
    await expect(readProviderShareQuota('xd')).rejects.toThrow('PRECONDITION_FAILED');
  });
});

it('keeps Kimi account quota outside the provider-sharing projection', async () => {
  state.providers = [{ id: 'kimi-coding', connected: true, auth: { method: 'apiKey' }, routing: { pi: { upstream: 'https://api.kimi.com/coding/v1' } } }];
  readers.codex.mockClear();
  expect(await readProviderShareQuotaAccount('kimi-coding')).toMatchObject({ state: 'unsupported', windows: [], balance: null });
  expect(readers.codex).not.toHaveBeenCalled();
});

describe('shared plugin engine quota & Claude cold/unavailable recovery', () => {
  it.each([false, true])('preserves original plugin scope exclusions when exporting expired windows (resolved=%s)', async (resolved) => {
    const now = Date.now();
    state.pluginPool = [{ usage: { updatedAt: now, windows: [
      { label: 'Gemini models · 5h', remainingPercent: 80, resetsAt: now - 1, models: resolved ? ['gemini-4-neon'] : [] },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: now + 86_400_000, models: [] },
      { label: 'Account · weekly', remainingPercent: 70, resetsAt: now + 86_400_000 },
    ] } }];
    const quota = await readProviderShareQuota('acp-plugin:antigravity:agy');
    expect(quota.accounts[0]?.windows.map(window => window.label)).toEqual(resolved
      ? ['Account · weekly']
      : ['Claude and GPT models · weekly', 'Account · weekly']);
  });

  it('does not offer a shortened usage report to guests, who route on it', async () => {
    const now = Date.now();
    const windows = [{ label: 'Account · weekly', remainingPercent: 0, resetsAt: now + 86_400_000 }];
    state.pluginPool = [{ usage: { updatedAt: now, windows } }, { usage: { updatedAt: now, windows, windowsTruncated: true } }];
    const quota = await readProviderShareQuota('acp-plugin:antigravity:agy');
    expect(quota.accounts.map(account => [account.state, account.windows.length])).toEqual([['ready', 1], ['unavailable', 0]]);
  });

  it('limits routing metadata to disclosed quota models, current admission and cooldown scopes', async () => {
    const now = Date.now();
    const gemini = 'gemini-4-neon';
    const opus = 'claude-opus-4-6-thinking';
    const window = (models: string[], remainingPercent: number) => ({
      label: 'Weekly', remainingPercent, resetsAt: now + 86_400_000, windowMinutes: 10_080, models,
    });
    state.pluginPool = [
      {
        usage: { updatedAt: now, windows: [window([gemini], 90), window([opus], 0)] },
        routing: { admissible: true, supportedModels: [gemini, opus, 'private-model'], coolingScopes: {} },
      },
      {
        usage: { updatedAt: now, windows: [window([gemini], 0), window([opus], 90)] },
        routing: { admissible: true, supportedModels: [opus, 'private-model'], coolingScopes: {
          '': now + 60_000, 'claude:opus': now + 120_000, 'model:private-model': now + 120_000,
        } },
      },
      {
        usage: { updatedAt: now, windows: [window([gemini], 90)] },
        routing: { admissible: false, supportedModels: [gemini], coolingScopes: {} },
      },
    ];
    const quota = await readProviderShareQuota('acp-plugin:antigravity:agy');
    expect(quota.accounts.map(account => account.routing)).toEqual([
      { models: [gemini, opus], coolingScopes: {} },
      { models: [opus], coolingScopes: { '': now + 60_000, 'claude:opus': now + 120_000 } },
      { models: [], coolingScopes: {} },
    ]);
    expect(JSON.stringify(quota)).not.toContain('private-model');
    const envelope = {
      version: 1 as const, capabilities: { quota: true, usage: false },
      status: { quota: 'ready' as const, usage: 'disabled' as const }, quota, usage: null,
    };
    expect(parseProviderShareInsights(envelope)).toEqual(envelope);
    const malformed = { ...envelope, quota: { ...quota, accounts: [{ ...quota.accounts[0], routing: { models: [42] } }] } };
    expect(parseProviderShareInsights(malformed)?.quota?.accounts[0]).toMatchObject({
      state: 'ready', windows: quota.accounts[0]?.windows,
    });
    expect(parseProviderShareInsights(malformed)?.quota?.accounts[0]?.routing).toBeUndefined();
  });

  it('derives routing models from supported models for legacy Antigravity windows without model lists', async () => {
    const now = Date.now();
    const gemini = 'gemini-4-hydrogen';
    const opus = 'claude-opus-4-6-thinking';
    state.pluginPool = [{
      usage: { updatedAt: now, windows: [
        { label: 'Gemini Models · weekly', remainingPercent: 85, resetsAt: now + 86_400_000, windowMinutes: 10_080 },
        { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: now + 2 * 86_400_000, windowMinutes: 10_080 },
      ] },
      routing: {
        admissible: true,
        supportedModels: [gemini, opus, 'private-model'],
        coolingScopes: { 'model:gemini-4-hydrogen': now + 60_000 },
      },
    }];
    const quota = await readProviderShareQuota('acp-plugin:_ns__local__cindy-antigravity-acp:agy');
    expect(quota.accounts[0]?.routing).toEqual({
      models: [gemini, opus],
      coolingScopes: { 'model:gemini-4-hydrogen': now + 60_000 },
    });
  });

  it('derives routing models from supported models for legacy Antigravity windows with empty model lists', async () => {
    const now = Date.now();
    const gemini = 'gemini-4-hydrogen';
    const opus = 'claude-opus-4-6-thinking';
    state.pluginPool = [{
      usage: { updatedAt: now, windows: [
        { label: 'Gemini Models · weekly', remainingPercent: 85, resetsAt: now + 86_400_000, windowMinutes: 10_080, models: [] },
        { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: now + 2 * 86_400_000, windowMinutes: 10_080, models: [] },
      ] },
      routing: {
        admissible: true,
        supportedModels: [gemini, opus, 'private-model'],
        coolingScopes: { 'model:gemini-4-hydrogen': now + 60_000 },
      },
    }];
    const quota = await readProviderShareQuota('acp-plugin:_ns__local__cindy-antigravity-acp:agy');
    expect(quota.accounts[0]?.routing).toEqual({
      models: [gemini, opus],
      coolingScopes: { 'model:gemini-4-hydrogen': now + 60_000 },
    });
  });

  it('does not treat unscoped empty Antigravity model lists as account-wide routing', async () => {
    const now = Date.now();
    const gemini = 'gemini-4-hydrogen';
    state.pluginPool = [{
      usage: { updatedAt: now, windows: [
        { label: 'Unused · weekly', remainingPercent: 85, resetsAt: now + 86_400_000, windowMinutes: 10_080, models: [] },
      ] },
      routing: {
        admissible: true,
        supportedModels: [gemini, 'private-model'],
        coolingScopes: { 'model:private-model': now + 60_000 },
      },
    }];
    const quota = await readProviderShareQuota('acp-plugin:antigravity:agy');
    expect(quota.accounts[0]?.routing).toEqual({ models: [], coolingScopes: {} });
    expect(JSON.stringify(quota)).not.toContain('private-model');
  });

  it('ignores sanitized empty model windows when an Antigravity account has resolved model scopes', async () => {
    const now = Date.now();
    const gemini = 'gemini-4-neon';
    const opus = 'claude-opus-4-6-thinking';
    state.pluginPool = [{
      usage: { updatedAt: now, windows: [
        { label: 'Gemini Models · weekly', remainingPercent: 85, resetsAt: now + 86_400_000, windowMinutes: 10_080, models: [gemini] },
        { label: 'Claude and GPT models · weekly', remainingPercent: 90, resetsAt: now + 2 * 86_400_000, windowMinutes: 10_080, models: [' '] },
      ] },
      routing: {
        admissible: true,
        supportedModels: [gemini, opus, 'private-model'],
        coolingScopes: {
          'model:claude-opus-4-6-thinking': now + 60_000,
          'model:private-model': now + 60_000,
        },
      },
    }];
    const quota = await readProviderShareQuota('acp-plugin:_ns__local__cindy-antigravity-acp:agy');
    expect(quota.accounts[0]?.windows.map(window => window.models)).toEqual([[gemini], []]);
    expect(quota.accounts[0]?.routing).toEqual({ models: [gemini], coolingScopes: {} });
    expect(JSON.stringify(quota)).not.toContain('private-model');
  });

  it('projects Antigravity multi-window and pooled plugin engine quotas within the v1 insights contract', async () => {
    const now = Date.now();
    state.pluginPool = [
      {
        usage: {
          updatedAt: now,
          windows: [
            { label: 'Gemini Models · weekly', remainingPercent: 89.2, resetsAt: now + 86_400_000, windowMinutes: 10_080 },
            { label: 'Gemini Models · 5h', remainingPercent: 56.5, resetsAt: now + 3_600_000, windowMinutes: 300 },
            { label: 'Claude and GPT models · weekly', remainingPercent: 84, resetsAt: now + 86_400_000, windowMinutes: 10_080 },
            { label: 'Expired · 5h', remainingPercent: 0, resetsAt: now - 1_000, windowMinutes: 300 },
          ],
        },
      },
      {
        usage: {
          updatedAt: now,
          balances: [{ currency: 'CNY', amount: '12.50' }],
        },
      },
    ];
    const quota = await readProviderShareQuota('acp-plugin:antigravity:agy');
    expect(quota).toMatchObject({
      group: true,
      partial: false,
      accounts: [
        {
          state: 'ready',
          updatedAt: now,
          balance: null,
          windows: [
            { kind: 'week', label: 'Gemini Models · weekly', remainingPercent: 89.2, windowMinutes: 10_080 },
            { kind: 'session', label: 'Gemini Models · 5h', remainingPercent: 56.5, windowMinutes: 300 },
            { kind: 'week', label: 'Claude and GPT models · weekly', remainingPercent: 84, windowMinutes: 10_080 },
          ],
        },
        {
          state: 'ready',
          updatedAt: now,
          windows: [],
          balance: { remaining: 12.5, total: null, currency: 'CNY', resetsAt: null, pools: [] },
        },
      ],
    });
    const envelope = {
      version: 1 as const,
      capabilities: { quota: true, usage: false },
      status: { quota: 'ready' as const, usage: 'disabled' as const },
      quota,
      usage: null,
    };
    expect(parseProviderShareInsights(envelope)).toEqual(envelope);
  });

  it('preserves sanitized plugin window models and classifies Chinese cycle labels across v1 insights and group reads', async () => {
    const now = Date.now();
    state.pluginPool = [
      {
        usage: {
          updatedAt: now,
          windows: [
            {
              label: 'Gemini Models · 周限',
              remainingPercent: 95,
              resetsAt: now + 86_400_000,
              models: [' gemini-3.1-pro ', 'gemini-3.1-pro', '', 'MODEL_PLACEHOLDER_M37'],
            },
            {
              label: 'Claude and GPT models · 5 小时',
              remainingPercent: 0,
              resetsAt: now + 3_600_000,
              models: ['claude-sonnet-4-6'],
            },
            {
              label: 'Unused · weekly',
              remainingPercent: 0,
              resetsAt: now + 86_400_000,
              windowMinutes: 10_080,
              models: [],
            },
          ],
        },
      },
    ];
    const quota = await readProviderShareQuota('acp-plugin:antigravity:agy');
    expect(quota.accounts[0]?.windows).toEqual([
      {
        kind: 'week',
        label: 'Gemini Models · 周限',
        remainingPercent: 95,
        resetsAt: now + 86_400_000,
        windowMinutes: null,
        models: ['gemini-3.1-pro', 'MODEL_PLACEHOLDER_M37'],
      },
      {
        kind: 'session',
        label: 'Claude and GPT models · 5 小时',
        remainingPercent: 0,
        resetsAt: now + 3_600_000,
        windowMinutes: null,
        models: ['claude-sonnet-4-6'],
      },
    ]);
    const envelope = {
      version: 1 as const,
      capabilities: { quota: true, usage: false },
      status: { quota: 'ready' as const, usage: 'disabled' as const },
      quota,
      usage: null,
    };
    expect(parseProviderShareInsights(envelope)).toEqual(envelope);

    state.owner++;
    state.group = { members: [{ kind: 'device', agentDeviceId: 'peer-1', providerId: 'acp-plugin:antigravity:agy' }] };
    expect(await readProviderShareQuota('acp-plugin:antigravity:agy')).toEqual(quota);
    expect(remote).not.toHaveBeenCalled();

    state.owner++;
    state.group = { members: [{ kind: 'device', agentDeviceId: 'peer-1', providerId: 'xd' }] };
    remote.mockResolvedValue({
      state: 'ready',
      updatedAt: now,
      balance: null,
      windows: [
        {
          kind: 'week',
          label: 'Gemini Models · weekly',
          remainingPercent: 90,
          resetsAt: now + 86_400_000,
          windowMinutes: 10_080,
          models: ['gemini-3.1-pro', 'gemini-3.1-pro'],
          secret: 'strip-me',
        },
      ],
    });
    const groupQuota = await readProviderShareQuota('xd');
    expect(groupQuota.accounts[0]?.windows).toEqual([
      {
        kind: 'week',
        label: 'Gemini Models · weekly',
        remainingPercent: 90,
        resetsAt: now + 86_400_000,
        windowMinutes: 10_080,
        models: ['gemini-3.1-pro'],
      },
    ]);
    expect(JSON.stringify(groupQuota)).not.toContain('strip-me');
  });

  it('marks non-usage plugin engines unsupported and suspended engines unavailable without reading plugin usage', async () => {
    state.pluginPool = 'unsupported';
    expect(await readProviderShareQuota('acp-plugin:plain:agent')).toMatchObject({
      group: false,
      accounts: [{ state: 'unsupported', windows: [], balance: null }],
    });

    state.owner++;
    readers.plugin.mockClear();
    state.pluginPrefs['antigravity:agy'] = { suspended: true };
    expect(await readProviderShareQuota('acp-plugin:antigravity:agy')).toMatchObject({
      group: false,
      accounts: [{ state: 'unavailable', windows: [], balance: null }],
    });
    expect(readers.plugin).not.toHaveBeenCalled();

    state.pluginPool = [{ usage: { updatedAt: 100, balances: [{ currency: 'USD', amount: '9.00' }] } }];
    expect(await readProviderShareQuota('acp-plugin:antigravity:agy~abcd1234')).toMatchObject({
      group: false,
      accounts: [{ state: 'ready', balance: { currency: 'USD', remaining: 9 } }],
    });
    expect(readers.plugin).toHaveBeenCalledWith('acp-plugin:antigravity:agy~abcd1234', undefined);

    state.owner++;
    readers.plugin.mockClear();
    state.pluginPrefs['antigravity:agy'] = {};
    state.pluginPrefs['antigravity:agy~abcd1234'] = { suspended: true };
    expect(await readProviderShareQuota('acp-plugin:antigravity:agy~abcd1234')).toMatchObject({
      group: false,
      accounts: [{ state: 'unavailable', windows: [], balance: null }],
    });
    expect(readers.plugin).not.toHaveBeenCalled();
    expect(await readProviderShareQuota('acp-plugin:antigravity:agy')).toMatchObject({
      group: false,
      accounts: [{ state: 'ready', balance: { currency: 'USD', remaining: 9 } }],
    });
  });

  it('awaits a fresh Claude read when the cached snapshot is empty/expired and does not stall unavailable for 15-30s', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    state.providers = [{ id: 'anthropic', connected: true, source: 'builtin', auth: { method: 'oauth', native: 'claude' } }];
    readers.claude.mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ updatedAt: now, fiveHour: { utilization: 25, resetsAt: now / 1000 + 3_600 } });
    const first = await readProviderShareQuotaAccount('anthropic');
    expect(first).toMatchObject({
      state: 'ready',
      updatedAt: now,
      windows: [{ kind: 'session', remainingPercent: 75 }],
    });
    expect(readers.claude).toHaveBeenNthCalledWith(1, 'anthropic');
    expect(readers.claude).toHaveBeenNthCalledWith(2, 'anthropic', { fresh: true });

    state.owner++;
    readers.claude.mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ updatedAt: now + 4_000, sevenDay: { utilization: 40, resetsAt: (now + 4_000) / 1000 + 86_400 } });
    expect((await readProviderShareQuota('anthropic')).accounts[0].state).toBe('unavailable');
    await vi.advanceTimersByTimeAsync(3_001);
    expect((await readProviderShareQuota('anthropic')).accounts[0]).toMatchObject({
      state: 'ready',
      windows: [{ kind: 'week', remainingPercent: 60 }],
    });
  });

  it('scrubs sensitive emails, identities, and paths from plugin quota window labels and models', async () => {
    const now = Date.now();
    state.pluginIdentities = ['qa-account@example.test', 'Alice Smith'];
    state.pluginPool = [{
      usage: {
        updatedAt: now,
        windows: [{
          label: 'Weekly · qa-account@example.test · Alice Smith · /home/demo/quota',
          remainingPercent: 55,
          resetsAt: now + 86_400_000,
          models: ['gemini-3-pro', 'qa-account@example.test', '/home/demo/quota', 'Alice', 'model · /home/demo/x'],
        }],
      },
    }];
    const quota = await readProviderShareQuota('acp-plugin:antigravity:agy~abcd1234');
    expect(quota.accounts[0]?.windows).toEqual([{
      kind: 'week',
      label: 'Weekly',
      remainingPercent: 55,
      resetsAt: now + 86_400_000,
      windowMinutes: null,
      models: ['gemini-3-pro'],
    }]);
    const serialized = JSON.stringify(quota);
    expect(serialized).not.toContain('qa-account');
    expect(serialized).not.toContain('Alice');
    expect(serialized).not.toContain('/home/demo');
    const parsed = parseProviderShareInsights({
      version: 1,
      capabilities: { quota: true, usage: false },
      status: { quota: 'ready', usage: 'disabled' },
      quota,
      usage: null,
    });
    expect(parsed?.quota?.accounts[0]?.windows[0]?.label).toBe('Weekly');
  });

  it('invalidates cached and in-flight plugin quota reads when pool cache key changes', async () => {
    const now = Date.now();
    const makeAccount = (remainingPercent: number) => ({
      usage: { updatedAt: now, windows: [{ label: 'Weekly', remainingPercent, resetsAt: now + 86_400_000 }] },
    });
    state.pluginPool = [makeAccount(16), makeAccount(86)];
    const first = await readProviderShareQuota('acp-plugin:antigravity:agy~abcd1234');
    expect(first.accounts.map(a => a.windows[0]?.remainingPercent)).toEqual([16, 86]);
    expect(readers.plugin).toHaveBeenCalledTimes(1);

    state.pluginPool = [makeAccount(86)];
    state.pluginQuotaKey = 'v2';
    const second = await readProviderShareQuota('acp-plugin:antigravity:agy~abcd1234');
    expect(second.accounts.map(a => a.windows[0]?.remainingPercent)).toEqual([86]);
    expect(readers.plugin).toHaveBeenCalledTimes(2);

    invalidateProviderShareQuotaCache();
    await readProviderShareQuota('acp-plugin:antigravity:agy~abcd1234');
    expect(readers.plugin).toHaveBeenCalledTimes(3);

    invalidateProviderShareQuotaCache();
    readers.plugin.mockImplementationOnce(async () => {
      state.pluginQuotaKey = 'v3';
      return [makeAccount(86)];
    });
    await expect(readProviderShareQuota('acp-plugin:antigravity:agy~abcd1234')).rejects.toThrow('Provider group changed');
  });

  it('passes cacheOnly to Claude, xAI, plugin engines, and uses cached Codex in local-only reads', async () => {
    state.providers = [{ id: 'anthropic', connected: true, source: 'builtin', auth: { method: 'oauth', native: 'claude' } }];
    readers.claude.mockReset().mockResolvedValue(null);
    const claudeAccounts = await readProviderShareQuotaAccounts('anthropic', { cacheOnly: true });
    expect(claudeAccounts).toHaveLength(1);
    expect(claudeAccounts[0].state).toBe('unavailable');
    expect(readers.claude).toHaveBeenCalledTimes(1);
    expect(readers.claude).toHaveBeenCalledWith('anthropic', { cacheOnly: true });

    state.providers = [{ id: 'xai', connected: true, source: 'builtin', auth: { method: 'oauth', native: 'xai' } }];
    const xaiNow = Date.now();
    readers.xai.mockReset().mockResolvedValue({
      updatedAt: xaiNow,
      creditUsagePercent: 35,
      resetsAt: Math.floor(xaiNow / 1000) + 3_600,
    });
    const xaiAccounts = await readProviderShareQuotaAccounts('xai', { cacheOnly: true });
    expect(readers.xai).toHaveBeenCalledTimes(1);
    expect(readers.xai).toHaveBeenCalledWith('xai', { cacheOnly: true });
    expect(xaiAccounts[0]).toMatchObject({ state: 'ready', windows: [{ remainingPercent: 65 }] });

    state.pluginPool = [{ usage: { updatedAt: 1_700_000_000_000, windows: [{ label: '5h', remainingPercent: 88 }] } }];
    const pluginAccounts = await readProviderShareQuotaAccounts('acp-plugin:ag:main', { cacheOnly: true });
    expect(readers.plugin).toHaveBeenCalledWith('acp-plugin:ag:main', { cacheOnly: true });
    expect(pluginAccounts[0]).toMatchObject({ state: 'ready', windows: [{ label: '5h', remainingPercent: 88 }] });

    state.providers = [{ id: 'openai', connected: true, source: 'builtin', auth: { method: 'oauth', native: 'codex' } }];
    readers.codex.mockReset();
    const codexNow = Date.now();
    readers.codexCached.mockReset().mockResolvedValue({
      updatedAt: codexNow,
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: Math.floor(codexNow / 1000) + 3_600 },
    });
    const codexAccounts = await readProviderShareQuotaAccounts('openai', { cacheOnly: true });
    expect(readers.codex).toHaveBeenCalledTimes(0);
    expect(readers.codexCached).toHaveBeenCalledWith('openai');
    expect(codexAccounts[0]).toMatchObject({ state: 'ready', windows: [{ remainingPercent: 75 }] });
  });
});
