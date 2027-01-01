import path from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { SubscriptionPoolConfig } from '../../../shared/subscriptionAccounts.js';
const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, arg: unknown, model?: unknown, scope?: unknown) => Promise<unknown>>(),
  context: null as null | { sharedTask?: object; controllerDeviceId?: string },
  trusted: true,
  execute: vi.fn(),
  availability: vi.fn(),
  scheduling: vi.fn(),
  sessionRead: vi.fn(),
  pluginSessionRead: vi.fn(),
  pluginOfferedRemotely: new Set<string>(),
  pluginModelTurnedOff: new Set<string>(),
  owner: 'owner-a',
  order: [] as string[],
  generation: 1,
  bindings: {} as Record<string, { providerId: 'anthropic' | 'openai'; accountId: string; via?: string }>,
  pools: {} as Partial<Record<'anthropic' | 'openai', SubscriptionPoolConfig>>,
  beforeWrite: undefined as (() => void) | undefined,
  access: { disabledModels: {}, disabledProviders: {} } as { disabledModels: Record<string, true>; disabledProviders: Record<string, true> },
  remoteAllowed: new Set<string>(),
  remoteModels: null as string[] | null,
  placement: {} as Record<string, string>,
  accountNames: {} as Record<string, string>,
  strategies: {} as Record<string, string>,
  created: {} as Record<string, import('../placement.js').CreatedSubscriptionProvider>,
  placementChecks: vi.fn(),
  apiMembers: {} as Record<string, { id: string; connectionId: string; providerId: string }>,
  apiChecks: vi.fn(),
  placementUnreadable: false,
  poolUnreadable: false,
  placementWriteFails: false,
  repaired: {} as Record<string, 'pending' | 'done'>,
  warn: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, handler: (event: unknown, arg: unknown) => Promise<unknown>) =>
      h.handlers.set(name, handler),
  },
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: () => {
    if (!h.trusted) throw new Error('untrusted');
  },
}));
vi.mock('../../device-link/invoke-context.js', () => ({
  getDeviceLinkInvokeContext: () => h.context,
}));
vi.mock('../../device-link/index.js', () => ({ broadcast: vi.fn() }));
vi.mock('../../device-link/dispatch.desktop.js', () => ({ setRemoteSubscriptionPoolQuotaReader: vi.fn() }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => `${h.owner}:${h.generation}`,
  getActiveAppSession: () => ({ dataOwnerId: h.owner }),
  ownerScopedUserDataPath: vi.fn(),
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ warn: h.warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../../ownerContext.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../ownerContext.js')>(),
  ownerScopedPath: () => h.owner,
}));
vi.mock('../../maker-host/override-settings-file.js', () => ({
  portableOverrideSettings: vi.fn(),
  createOverrideSettingsFile: (options: { label: string }) => options.label === 'provider-order'
    ? {
        readStrict: () => ({ providerOrder: h.order }),
        writePatch: (patch: { providerOrder: string[] }) => { h.order = patch.providerOrder; },
      }
    : options.label === 'subscription-api-key-members'
    ? { invalidateIfChanged: h.apiChecks, read: () => ({ members: h.apiMembers }) }
    : options.label === 'subscription-upgrade-split-repairs'
    ? {
        invalidateIfChanged: () => {},
        isUnreadable: () => false,
        read: () => ({ repaired: h.repaired }),
        updateAtomic: async (edit: (input: { value: { repaired: typeof h.repaired } }) => { repaired?: typeof h.repaired }) => {
          const next = edit({ value: { repaired: h.repaired } });
          if (next.repaired) h.repaired = next.repaired;
        },
      }
    : options.label === 'subscription-account-placement'
    ? {
        invalidateIfChanged: h.placementChecks,
        isUnreadable: () => h.placementUnreadable,
        read: () => ({ accounts: h.placement, providers: h.created, strategies: h.strategies, ...(Object.keys(h.accountNames).length ? { accountNames: h.accountNames } : {}) }),
        updateAtomic: async (edit: (input: { value: { accounts: typeof h.placement; providers: typeof h.created; strategies: typeof h.strategies; accountNames?: typeof h.accountNames } }) => { accounts?: typeof h.placement; providers?: typeof h.created; strategies?: typeof h.strategies; accountNames?: typeof h.accountNames }) => {
          h.beforeWrite?.();
          const next = edit({ value: { accounts: h.placement, providers: h.created, strategies: h.strategies, ...(Object.keys(h.accountNames).length ? { accountNames: h.accountNames } : {}) } });
          if (h.placementWriteFails) throw new Error('placement write unavailable');
          if (next.accounts) h.placement = next.accounts;
          if (next.providers) h.created = next.providers;
          if (next.strategies) h.strategies = next.strategies;
          if ('accountNames' in next) h.accountNames = next.accountNames ?? {};
        },
      }
    : options.label === 'subscription-api-key-members'
      ? { invalidateIfChanged: () => {}, read: () => ({ members: {}, order: {} }) }
      : {
        invalidateIfChanged: () => {},
        isUnreadable: () => h.poolUnreadable,
        read: () => ({ bindings: h.bindings, pools: h.pools }),
        updateAtomic: async (edit: (input: { value: { pools: typeof h.pools; bindings: typeof h.bindings } }) => { pools?: typeof h.pools; bindings?: typeof h.bindings }) => {
          h.beforeWrite?.();
          const next = edit({ value: { pools: h.pools, bindings: h.bindings } });
          if (next.pools) h.pools = next.pools;
          if (next.bindings) h.bindings = next.bindings;
        },
      },
}));
vi.mock('../../userDataPath.js', () => ({
  getUserDataDir: () => path.join(homedir(), 'fake-cindy-data'),
}));
vi.mock('../../maker-host/model-disable-store.js', () => ({
  readModelDisableOverrides: () => h.access,
  setProviderDisabled: (id: string, paused: boolean) => {
    if (paused) h.access.disabledProviders[id] = true;
    else delete h.access.disabledProviders[id];
  },
}));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({
  isRemoteProviderInvocationAllowed: (id: string) => h.remoteAllowed.has(id),
}));
vi.mock('../../device-link/remoteModelAccess.js', () => ({
  remoteModelAccess: { allows: (_id: string, model: string) => !!model && (h.remoteModels === null || h.remoteModels.includes(model)) },
}));
vi.mock('../service.js', () => ({ executeSubscriptionAccountCommand: h.execute }));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({
  onPluginEngineAccountsChanged: vi.fn(),
  readPluginEngineSessionAccount: h.pluginSessionRead,
}));
vi.mock('../../maker-host/pluginEngineRemoteUse.js', () => ({
  isPluginEngineOfferedRemotely: (providerId: string) => h.pluginOfferedRemotely.has(providerId),
  isPluginEngineModelTurnedOff: (providerId: string, model?: string) => h.pluginModelTurnedOff.has(`${providerId}:${model ?? 'default'}`),
}));
vi.mock('../runtime.js', () => ({
  onSubscriptionAccountsChanged: vi.fn(),
  readSubscriptionPoolUsage: vi.fn(async () => undefined),
  readSubscriptionPoolModelAvailability: h.availability,
  readSubscriptionPoolScheduling: h.scheduling,
  readLegacySubscriptionPoolUsage: vi.fn(async () => undefined),
  readSubscriptionSessionUsage: vi.fn(async () => undefined),
  readSubscriptionSessionAccount: h.sessionRead,
  readSubscriptionUsage: vi.fn(async (providerId?: string) => ({
    scope: 'local',
    accounts: [{ providerId: providerId ?? 'anthropic', accountId: 'default', status: 'ready', windows: [] }],
  })),
}));
import { registerSubscriptionAccountsIpc } from '../ipc.js';
import { onSubscriptionAccountsChanged, readSubscriptionUsage } from '../runtime.js';
import { broadcast } from '../../device-link/index.js';
import { accountDirectory, accountOwnerPrefix, deleteAccountBindings, migrateLegacyCodexAccounts, readAccountBinding, readBoundClaudeConfigDir, readLegacyCodexAccountId, normalizePoolFile,
  readProviderBoundAccountIds, updatePool, writeAccountBindings } from '../store.js';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../../shared/subscriptionAccounts.js';
import { mapIpcErrorToI18nKey } from '../../../shared/ipcError.js';
import { AccountServiceUnreachableError, CodexAccountReadClosedError, PluginAccountLoginError } from '../accountServiceError.js';
import { legacyCodexAccountCanRun, openAiRouteAllowsModel, setLegacyCodexAccountPaused } from '../legacyAccountAccess.js';
import {
  normalizePlacementFile,
  accountProviderId,
  providerAccounts,
  accountSiblings,
  createSubscriptionProvider,
  deleteCreatedSubscriptionProvider,
  placeSubscriptionAccount,
  readMergedLegacyCodexAccountId,
  readOpenAiMergedLegacyAccountsIfReadable,
  readProviderStrategy,
  readSubscriptionAccountName,
  renameCreatedSubscriptionProvider,
  restoreAutoMergedLegacyCodexAccounts,
  writeProviderStrategy,
  writeSubscriptionAccountName,
} from '../placement.js';
import { findUpgradeSplitRepair, recordUpgradeSplitRepairStarted, settleUpgradeSplitRepairs, type UpgradeSplitRepairDeps } from '../upgradeSplitRepair.js';
registerSubscriptionAccountsIpc();
const invoke = (command: unknown) => h.handlers.get(SUBSCRIPTION_ACCOUNTS_CHANNEL)!({}, command);

it.each(['anthropic', 'openai'] as const)('persists CLI-origin %s placement without relocating its home', async kind => {
  const directory = accountDirectory(kind, 'default');
  const provider = await createSubscriptionProvider(kind, 'default', 'Account', () => '12345678');
  expect(accountProviderId(kind, 'default')).toBe(provider);
  expect(normalizePlacementFile({ accounts: h.placement, providers: h.created }).providers[provider].account).toBe('default');
  expect(accountDirectory(kind, 'default')).toBe(directory);
  await placeSubscriptionAccount(kind, 'default', kind);
  expect(accountProviderId(kind, 'default')).toBe(kind);
  expect(accountDirectory(kind, 'default')).toBe(directory);
});

it('writes a pool strategy or a provider name only while its caller is still current inside the placement lock', async () => {
  const provider = await createSubscriptionProvider('openai', 'default', 'Account', () => '12345678');
  let current = true;
  const assertCurrent = () => { if (!current) throw new Error('Profile held'); };
  h.beforeWrite = () => { current = false; };
  await expect(writeProviderStrategy(provider, 'weighted', assertCurrent)).rejects.toThrow('Profile held');
  await expect(renameCreatedSubscriptionProvider(provider, 'ChatGPT', { assertCurrent })).rejects.toThrow('Profile held');
  expect(readProviderStrategy(provider)).toBeUndefined();
  expect(h.created[provider].name).toBe('Account');

  h.beforeWrite = undefined;
  current = true;
  await writeProviderStrategy(provider, 'weighted', assertCurrent);
  await renameCreatedSubscriptionProvider(provider, 'ChatGPT', { assertCurrent });
  expect(readProviderStrategy(provider)).toBe('weighted');
  expect(h.created[provider].name).toBe('ChatGPT');
});

it('forwards scoped reset invalidation without marking ordinary pool changes', () => {
  const listener = vi.mocked(onSubscriptionAccountsChanged).mock.calls[0][0];
  listener('openai', 'second');
  expect(broadcast).toHaveBeenLastCalledWith('subscription-accounts:changed', { providerId: 'openai', resetAccountId: 'second' });
  listener('openai');
  expect(broadcast).toHaveBeenLastCalledWith('subscription-accounts:changed', { providerId: 'openai' });
  listener('openai', undefined, 'usage');
  expect(broadcast).toHaveBeenLastCalledWith('subscription-accounts:changed', { providerId: 'openai', change: 'usage' });
  listener('anthropic', undefined, 'load');
  expect(broadcast).toHaveBeenLastCalledWith('subscription-accounts:changed', { providerId: 'anthropic', change: 'load' });
});
beforeEach(() => {
  h.context = null;
  h.trusted = true;
  h.owner = 'owner-a';
  h.generation = 1;
  h.bindings = {};
  h.pools = {};
  h.beforeWrite = undefined;
  h.access = { disabledModels: {}, disabledProviders: {} };
  h.remoteAllowed.clear();
  h.remoteModels = null;
  h.placement = {};
  h.accountNames = {};
  h.strategies = {};
  h.order = [];
  h.apiMembers = {};
  h.created = {};
  h.placementUnreadable = false;
  h.poolUnreadable = false;
  h.placementWriteFails = false;
  h.execute.mockReset().mockResolvedValue({ accounts: [] });
  h.availability.mockReset().mockResolvedValue(true);
  h.sessionRead.mockReset().mockResolvedValue({ providerId: 'anthropic', state: 'legacy' });
  h.pluginSessionRead.mockReset().mockResolvedValue({ providerId: 'acp-plugin:antigravity:agy', state: 'legacy' });
  h.pluginOfferedRemotely.clear();
  h.pluginModelTurnedOff.clear();
});

it('moves and takes out all homes of an account atomically, including failed writes', async () => {
  const first = `cindy-${accountOwnerPrefix()}-11111111-1111-4111-8111-111111111111`;
  const second = `cindy-${accountOwnerPrefix()}-22222222-2222-4222-8222-222222222222`;
  h.placement = { [`openai:${first}`]: 'openai', [`openai:${second}`]: 'openai' };
  const before = structuredClone(h.placement);
  h.placementWriteFails = true;
  await expect(placeSubscriptionAccount('openai', [first, second], 'openai-target')).rejects.toThrow('placement write unavailable');
  expect(h.placement).toEqual(before);
  await expect(createSubscriptionProvider('openai', first, 'Account', () => '12345678', undefined, [second]))
    .rejects.toThrow('placement write unavailable');
  expect(h.placement).toEqual(before);
  expect(h.created).toEqual({});
  h.placementWriteFails = false;
  let eligible = true;
  h.beforeWrite = () => { eligible = false; };
  await expect(placeSubscriptionAccount('openai', [first, second], 'openai-target', () => {
    if (!eligible) throw new Error('Account is no longer eligible');
  })).rejects.toThrow('Account is no longer eligible');
  expect(h.placement).toEqual(before);
  let writes = 0;
  h.beforeWrite = () => { writes++; };
  await placeSubscriptionAccount('openai', [first, second], 'openai-target');
  expect(h.placement).toEqual({ [`openai:${first}`]: 'openai-target', [`openai:${second}`]: 'openai-target' });
  expect(writes).toBe(1);
  const target = await createSubscriptionProvider('openai', first, 'Account', () => '12345678', undefined, [second]);
  expect(h.placement).toEqual({ [`openai:${first}`]: target, [`openai:${second}`]: target });
  expect(h.created[target].account).toBe(first);
  expect(writes).toBe(2);
  await expect(placeSubscriptionAccount('openai', [first, '../escape'], 'openai')).rejects.toThrow('Account cannot be moved');
  expect(writes).toBe(2);
});

describe('legacy Codex account upgrade', () => {
  it('indexes persisted historical accounts by their actual source and follows binding writes', async () => {
    expect([...readProviderBoundAccountIds('openai', 'openai-sub-12345678')]).toEqual([]);
    await writeAccountBindings(['native:first'], 'openai', 'second', 'openai-sub-12345678');
    await writeAccountBindings(['native:other'], 'anthropic', 'third', 'anthropic-sub-12345678');
    expect([...readProviderBoundAccountIds('openai', 'openai-sub-12345678')]).toEqual(['second']);
    await writeAccountBindings(['native:first'], 'openai', 'third', 'openai-sub-12345678');
    expect([...readProviderBoundAccountIds('openai', 'openai-sub-12345678')]).toEqual(['third']);
    expect([...readProviderBoundAccountIds('anthropic', 'openai-sub-12345678')]).toEqual([]);
    await deleteAccountBindings(['native:first'], 'openai');
    expect(readAccountBinding('native:first', 'openai')).toBeUndefined();
    expect(readAccountBinding('native:other', 'anthropic')?.accountId).toBe('third');
  });
  it('checks the merged route model and remote grants independently of the old connection', () => {
    expect(openAiRouteAllowsModel('gpt-model', { remote: true, ownComputer: true })).toBe(false);
    h.remoteAllowed.add('openai');
    expect(openAiRouteAllowsModel('gpt-model', { remote: true, ownComputer: true })).toBe(true);
    expect(openAiRouteAllowsModel('gpt-model', { remote: true })).toBe(true);
    h.remoteModels = ['other-model'];
    expect(openAiRouteAllowsModel('gpt-model', { remote: true, ownComputer: true })).toBe(false);
    h.remoteModels = null;
    h.access.disabledModels['openai:chatgpt/gpt-model'] = true;
    expect(openAiRouteAllowsModel('gpt-model', { remote: true, ownComputer: true })).toBe(false);
    h.access.disabledModels = {};
    h.access.disabledProviders.openai = true;
    expect(openAiRouteAllowsModel('gpt-model', { remote: true, ownComputer: true })).toBe(false);
  });
  it('keeps original model exclusions and remote permission after folding a connection', () => {
    h.access.disabledModels['openai-a:chatgpt/gpt-model'] = true;
    expect(legacyCodexAccountCanRun('openai-a', 'gpt-model', { remote: false, newRoute: true })).toBe(false);
    expect(legacyCodexAccountCanRun('openai-a', 'gpt-model', { remote: false, newRoute: false })).toBe(true);
    expect(legacyCodexAccountCanRun('openai-a', 'gpt-model', { remote: false, newRoute: false, modelSwitch: true })).toBe(false);
    expect(legacyCodexAccountCanRun('openai-a', undefined, { remote: true, newRoute: false })).toBe(false);
    h.remoteAllowed.add('openai-a');
    expect(legacyCodexAccountCanRun('openai-a', 'other-model', { remote: true, newRoute: true })).toBe(true);
    h.access.disabledProviders['openai-a'] = true;
    expect(legacyCodexAccountCanRun('openai-a', 'other-model', { remote: false, newRoute: false, modelSwitch: true })).toBe(true);
    expect(legacyCodexAccountCanRun('openai-a', undefined, { remote: false, newRoute: true })).toBe(false);
    setLegacyCodexAccountPaused('openai-a', false);
    expect(legacyCodexAccountCanRun('openai-a', undefined, { remote: false, newRoute: true })).toBe(true);
  });

  it('admits imported accounts for own computers and guests by the same remote-use switch', () => {
    expect(legacyCodexAccountCanRun('openai-a', 'gpt-model', { remote: true, ownComputer: true, newRoute: true })).toBe(false);
    h.remoteAllowed.add('openai-a');
    expect(legacyCodexAccountCanRun('openai-a', 'gpt-model', { remote: true, ownComputer: true, newRoute: true })).toBe(true);
    expect(legacyCodexAccountCanRun('openai-a', 'gpt-model', { remote: true, newRoute: true })).toBe(true);
  });

  it('keeps remote model exclusions when an imported account joins the pool', () => {
    h.remoteAllowed.add('openai-a');
    h.remoteModels = ['model-b'];
    for (const newRoute of [true, false]) {
      expect(legacyCodexAccountCanRun('openai-a', 'model-a', { remote: true, newRoute })).toBe(false);
      expect(legacyCodexAccountCanRun('openai-a', 'model-b', { remote: true, newRoute })).toBe(true);
    }
    expect(legacyCodexAccountCanRun('openai-a', 'model-a', { remote: false, newRoute: true })).toBe(true);
  });

  it('leaves excess and invalid connections unmapped instead of hiding accounts it cannot import', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: Array.from({ length: 32 }, (_, i) => ({
      id: `fixture-${i}`, paused: false, limit: 4, weight: 1,
    })) };
    await migrateLegacyCodexAccounts([{ providerId: 'openai-excess' }, { providerId: '../escape' }], {
      preserveDefault: false, legacyDefault: false,
    });
    expect(h.pools.openai.accounts).toHaveLength(32);
    expect(readLegacyCodexAccountId('openai-excess')).toBeUndefined();
    expect(readLegacyCodexAccountId('../escape')).toBeUndefined();
  });
  it('imports old connections once, preserves preferences and resolves their original homes', async () => {
    await migrateLegacyCodexAccounts([{ providerId: 'openai-a' }, { providerId: 'openai-b', paused: true }], {
      preserveDefault: false, legacyDefault: false,
    });
    const pool = h.pools.openai!;
    expect(pool.accounts).toHaveLength(2);
    const firstId = readLegacyCodexAccountId('openai-a')!;
    const secondId = readLegacyCodexAccountId('openai-b')!;
    expect(firstId).not.toBe(secondId);
    expect(accountDirectory('openai', firstId)).toBe(path.join(homedir(), 'fake-cindy-data', 'codex-accounts', createHash('sha256').update(h.owner).digest('hex'), 'openai-a'));
    expect(pool.accounts.find(account => account.id === secondId)?.paused).toBe(true);
    pool.strategy = 'rotate';
    pool.accounts = pool.accounts.filter(account => account.id !== firstId);
    await migrateLegacyCodexAccounts([{ providerId: 'openai-a' }, { providerId: 'openai-b' }], {
      preserveDefault: true, legacyDefault: true,
    });
    expect(h.pools.openai?.strategy).toBe('rotate');
    expect(h.pools.openai?.accounts.map(account => account.id)).toEqual([secondId]);
    expect(readLegacyCodexAccountId('openai-a')).toBe(firstId);
  });

  it('preserves a bound private default and refuses an owner change while waiting to write', async () => {
    await migrateLegacyCodexAccounts([{ providerId: 'openai-a' }], { preserveDefault: true, legacyDefault: true });
    expect(h.pools.openai).toMatchObject({ legacyCodexDefault: true, accounts: [{ id: 'default' }, {}] });
    const before = JSON.stringify(h.pools);
    h.beforeWrite = () => { h.owner = 'owner-b'; };
    await expect(migrateLegacyCodexAccounts([{ providerId: 'openai-b' }], { preserveDefault: false, legacyDefault: false })).rejects.toThrow('owner');
    expect(JSON.stringify(h.pools)).toBe(before);
  });

  it('restores upgrade-merged connections to their own accounts and keeps merges the user chose', async () => {
    await migrateLegacyCodexAccounts(
      ['openai-a', 'openai-b', 'openai-c', 'openai-d'].map((providerId) => ({ providerId })),
      { preserveDefault: true, legacyDefault: false },
    );
    const ids = Object.fromEntries(['a', 'b', 'c', 'd'].map((key) => [key, readLegacyCodexAccountId(`openai-${key}`)!]));
    h.pools.openai!.accounts = h.pools.openai!.accounts
      .filter((account) => account.id !== ids.c)
      .map((account) => (account.id === ids.b ? { ...account, paused: true } : account));
    h.placement = { [`openai:${ids.d}`]: 'openai' };
    const connections = new Set(['openai-a', 'openai-b', 'openai-c', 'openai-d', 'openai-e']);
    const disable = (providerId: string) => { h.access.disabledProviders[providerId] = true; };
    const isDisabled = (providerId: string) => h.access.disabledProviders[providerId] === true;

    h.placementUnreadable = true;
    expect(await restoreAutoMergedLegacyCodexAccounts(connections, { disable, isDisabled })).toBe(false);
    expect(readMergedLegacyCodexAccountId('openai-a')).toBe(ids.a);
    h.placementUnreadable = false;

    expect(await restoreAutoMergedLegacyCodexAccounts(connections, { disable, isDisabled })).toBe(true);
    expect(h.placement).toEqual({
      [`openai:${ids.a}`]: 'openai-a', [`openai:${ids.b}`]: 'openai-b', [`openai:${ids.d}`]: 'openai',
    });
    expect(readMergedLegacyCodexAccountId('openai-a')).toBeUndefined();
    expect(readOpenAiMergedLegacyAccountsIfReadable()).toEqual({ 'openai-d': ids.d });
    expect(h.pools.openai!.accounts.map((account) => [account.id, account.paused])).toEqual([
      ['default', false], [ids.a, false], [ids.b, false], [ids.d, false],
    ]);
    expect(readLegacyCodexAccountId('openai-c')).toBeUndefined();
    expect(h.access.disabledProviders).toEqual({ 'openai-b': true, 'openai-c': true });
    expect(accountDirectory('openai', ids.a)).toBe(path.join(homedir(), 'fake-cindy-data', 'codex-accounts', createHash('sha256').update(h.owner).digest('hex'), 'openai-a'));
    const settled = JSON.stringify([h.pools, h.placement]);
    expect(await restoreAutoMergedLegacyCodexAccounts(connections, { disable, isDisabled })).toBe(false);
    expect(JSON.stringify([h.pools, h.placement])).toBe(settled);
    const pause = (accountId: string) => { h.pools.openai!.accounts = h.pools.openai!.accounts
      .map((account) => (account.id === accountId ? { ...account, paused: true } : account)); };
    pause(ids.a);
    expect(await restoreAutoMergedLegacyCodexAccounts(connections, { disable, isDisabled })).toBe(false);
    expect(h.access.disabledProviders['openai-a']).toBeUndefined();
    pause(ids.b);
    expect(await restoreAutoMergedLegacyCodexAccounts(connections, { disable, isDisabled })).toBe(true);
    expect(h.pools.openai!.accounts.map((account) => [account.id, account.paused])).toEqual([
      ['default', false], [ids.a, true], [ids.b, false], [ids.d, false],
    ]);

    await migrateLegacyCodexAccounts([{ providerId: 'openai-e' }], { preserveDefault: true, legacyDefault: false });
    expect(readMergedLegacyCodexAccountId('openai-e')).toBeDefined();
    await restoreAutoMergedLegacyCodexAccounts(connections, { disable, isDisabled });
    expect(readMergedLegacyCodexAccountId('openai-e')).toBeUndefined();
    expect(readMergedLegacyCodexAccountId('openai-d')).toBe(ids.d);
    expect(normalizePlacementFile({ accounts: {
      'openai:default': 'openai-a', 'openai:../escape': 'openai-a', [`openai:${ids.a}`]: 'Not An Id',
      [`anthropic:${ids.a}`]: 'claude-work',
    } })).toEqual({ accounts: { 'openai:default': 'openai-a', [`anthropic:${ids.a}`]: 'claude-work' }, providers: {}, strategies: {} });
  });
});
describe('upgrade split repair', () => {
  const account = (id: string, paused = false) => ({ id, paused, limit: 4, weight: 1 });
  const pooledId = () => `cindy-${accountOwnerPrefix()}-12345678-1234-1234-1234-123456789abc`;
  const splitId = (kind: 'openai' | 'anthropic', id: string) =>
    `${kind}-sub-${createHash('sha256').update(`${kind}:${id}:0`).digest('hex').slice(0, 8)}`;
  const deps = (patch: Partial<UpgradeSplitRepairDeps> = {}): UpgradeSplitRepairDeps => ({
    signInEvidence: () => 'signed-out', remoteInvocationAllowed: () => false, sharedProviderIds: () => new Set(),
    hasProviderGroup: () => false, renamed: () => false, disabled: () => false, ...patch,
  });
  const split = (kind: 'openai' | 'anthropic') => {
    const id = pooledId();
    const providerId = splitId(kind, id);
    h.pools[kind] = { strategy: 'expiring', accounts: [account('default', true), account(id)] };
    h.placement[`${kind}:${id}`] = providerId;
    h.created[providerId] = { kind, name: 'Claude · someone', account: id };
    return { id, providerId };
  };
  beforeEach(() => {
    h.pools = {}; h.placement = {}; h.created = {}; h.repaired = {}; h.placementUnreadable = false; h.poolUnreadable = false;
  });

  it.each(['anthropic', 'openai'] as const)('puts back an untouched %s split and never undoes a later take-out', async kind => {
    const owner = `${h.owner}:${h.generation}`;
    const { id, providerId } = split(kind);
    expect(findUpgradeSplitRepair(deps())).toEqual({ kind, providerId });
    h.pools[kind]!.accounts = [account('default'), account(id)];
    expect(findUpgradeSplitRepair(deps({ signInEvidence: (_k, accountId) => accountId === 'default' ? 'signed-out' : 'signed-in' })))
      .toEqual({ kind, providerId });
    await recordUpgradeSplitRepairStarted(providerId, owner);
    await settleUpgradeSplitRepairs(owner);
    expect(findUpgradeSplitRepair(deps())).toEqual({ kind, providerId });
    h.placement[`${kind}:${id}`] = kind;
    await settleUpgradeSplitRepairs(owner);
    expect(h.repaired).toEqual({ [providerId]: 'done' });
    h.placement[`${kind}:${id}`] = providerId;
    expect(findUpgradeSplitRepair(deps())).toBeNull();
  });

  it('treats a split the user merged back as done and keeps records per owner', async () => {
    const owner = `${h.owner}:${h.generation}`;
    const { id, providerId } = split('anthropic');
    h.placement[`anthropic:${id}`] = 'anthropic';
    await settleUpgradeSplitRepairs(owner);
    h.placement[`anthropic:${id}`] = providerId;
    expect(findUpgradeSplitRepair(deps())).toBeNull();
    h.repaired = {};
    await expect(recordUpgradeSplitRepairStarted(providerId, 'previous-owner:1')).rejects.toThrow('owner changed');
    expect(h.repaired).toEqual({});
  });

  it.each([
    ['the built-in default account is signed in', () => deps({ signInEvidence: (_k, accountId) => accountId === 'default' ? 'signed-in' : 'signed-out' }), 'unpause'],
    ['the built-in default account was not read yet', () => deps({ signInEvidence: () => 'unknown' }), 'unpause'],
    ['the built-in provider is disconnected', () => deps(), 'disconnect'],
    ['the built-in provider is switched off', () => deps({ disabled: providerId => providerId === 'anthropic' })],
    ['the provider was renamed', (id: string) => deps({ renamed: providerId => providerId === id })],
    ['the provider is switched off', (id: string) => deps({ disabled: providerId => providerId === id })],
    ['remote invocation was allowed', (id: string) => deps({ remoteInvocationAllowed: providerId => providerId === id })],
    ['the provider is shared', (id: string) => deps({ sharedProviderIds: () => new Set([id]) })],
    ['the share list is not known yet', () => deps({ sharedProviderIds: () => null })],
    ['a provider group was built on it', (id: string) => deps({ hasProviderGroup: providerId => providerId === id })],
    ['another account was added to it', () => deps(), 'add'],
    ['the user made it (random id)', () => deps(), 'rename-id'],
    ['the placement file is unreadable', () => deps(), 'unreadable'],
  ] as const)('leaves it when %s', (_name, make, change?: string) => {
    const kind = 'anthropic';
    const { id, providerId } = split(kind);
    if (change === 'unpause') h.pools[kind]!.accounts[0] = account('default');
    if (change === 'disconnect') h.pools[kind]!.disconnected = true;
    if (change === 'add') { const other = id.replace('123456789abc', '123456789abd'); h.pools[kind]!.accounts.push(account(other)); h.placement[`${kind}:${other}`] = providerId; }
    if (change === 'rename-id') { h.created = { 'anthropic-sub-0a1b2c3d': h.created[providerId]! }; h.placement[`${kind}:${id}`] = 'anthropic-sub-0a1b2c3d'; }
    if (change === 'unreadable') h.placementUnreadable = true;
    expect(findUpgradeSplitRepair(make(providerId))).toBeNull();
  });
});

describe('subscription management boundary', () => {
  it.each(['anthropic', 'openai'] as const)('accepts moving the built-in default %s account to its own provider', async providerId => {
    const command = { action: 'place', providerId, accountId: 'default', target: null };
    await expect(invoke(command)).resolves.toEqual({ accounts: [] });
    expect(h.execute).toHaveBeenLastCalledWith(command);
  });

  it('forwards valid plugin status retries only for local settings reads', async () => {
    const read = { action: 'read', providerId: 'acp-plugin:antigravity:agy' };
    const accountId = 'cindy-0123456789ab-00000000-0000-4000-8000-000000000001';
    for (const retryStatus of [true, 'default', accountId]) {
      const retry = { ...read, retryStatus };
      await invoke(retry);
      expect(h.execute).toHaveBeenLastCalledWith(retry);
    }
    for (const retryStatus of [false, 7, 'invalid-id']) {
      await invoke({ ...read, retryStatus });
      expect(h.execute).toHaveBeenLastCalledWith(read);
    }
    const taskRead = { ...read, taskId: 'task-1' };
    await invoke({ ...taskRead, retryStatus: true });
    expect(h.execute).toHaveBeenLastCalledWith(taskRead);
    h.context = { controllerDeviceId: 'own-mac' };
    await invoke({ ...read, retryStatus: true });
    expect(h.execute).toHaveBeenLastCalledWith(read);
  });

  it('scopes anonymous scheduling to the owner and never accepts a path as a pool', async () => {
    const quota = h.handlers.get('maker:subscription-pool:quota')!;
    const summary = { version: 1, accounts: 2, running: 0, totalRunning: 4, full: false, urgency: null, fiveHourTight: false };
    h.scheduling.mockResolvedValue(summary);
    h.context = { controllerDeviceId: 'own-mac' };
    expect(await quota({}, 'openai-sub-pool', 'gpt-model', { scheduling: 1, ownComputer: false }))
      .toEqual({ providerId: 'openai-sub-pool', model: 'gpt-model', scheduling: summary });
    expect(h.scheduling).toHaveBeenLastCalledWith('openai-sub-pool', 'gpt-model', { remote: true, ownComputer: false });
    await quota({}, 'openai', 'gpt-model', { scheduling: 1, ownComputer: true });
    expect(h.scheduling).toHaveBeenLastCalledWith('openai', 'gpt-model', { remote: true, ownComputer: true });
    for (const provider of ['../openai', '/private/home', 'x'.repeat(41)])
      await expect(quota({}, provider, 'gpt-model', { scheduling: 1, ownComputer: true })).rejects.toThrow('INVALID_PARAMS');
    for (const model of ['', ' ', {}, 'x'.repeat(513)])
      await expect(quota({}, 'openai', model, { scheduling: 1, ownComputer: true })).rejects.toThrow('INVALID_PARAMS');
    h.context = { sharedTask: {} };
    await expect(quota({}, 'openai', 'gpt-model', { scheduling: 1, ownComputer: true })).rejects.toThrow('PERMISSION_DENIED');
    h.context = { controllerDeviceId: providerShareGuestPeer('share', 'member', 'device') };
    await expect(quota({}, 'openai', 'gpt-model', { scheduling: 1, ownComputer: true })).rejects.toThrow('PERMISSION_DENIED');
    expect(h.scheduling).toHaveBeenCalledTimes(2);
  });
  it('supports model availability without changing old quota replies or admitting guests', async () => {
    const quota = h.handlers.get('maker:subscription-pool:quota')!;
    expect(await quota({}, 'anthropic')).toEqual({ providerId: 'anthropic', pooled: false, usage: null });
    h.availability.mockImplementation(async (_provider, _model, options) => options?.remote !== true);
    expect(await quota({}, 'openai', 'gpt-model')).toEqual({ providerId: 'openai', model: 'gpt-model', available: true });
    h.context = { controllerDeviceId: 'own-mac' };
    expect(await quota({}, 'openai', 'gpt-model')).toEqual({ providerId: 'openai', model: 'gpt-model', available: false });
    expect(h.availability).toHaveBeenLastCalledWith('openai', 'gpt-model', { remote: true, ownComputer: true });
    for (const model of ['', ' ', 1, {}, 'x'.repeat(513)])
      await expect(quota({}, 'anthropic', model)).rejects.toThrow('INVALID_PARAMS');
    h.context = { sharedTask: {} };
    await expect(quota({}, 'anthropic', 'sonnet')).rejects.toThrow('PERMISSION_DENIED');
    h.context = null;
    h.trusted = false;
    await expect(quota({}, 'anthropic', 'sonnet')).rejects.toThrow('untrusted');
    expect(h.availability).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['account_mismatch', 'SUBSCRIPTION_CLAUDE_ACCOUNT_MISMATCH'],
    ['account_identity_unknown', 'SUBSCRIPTION_CLAUDE_IDENTITY_UNKNOWN'],
  ])('preserves Claude identity metadata and the owner-facing %s error', async (reason, code) => {
    const account = { id: 'default', paused: false, limit: 4, weight: 1,
      reloginIdentity: 'original@example.test', lastConfirmedIdentity: 'original@example.test' };
    const normalized = normalizePoolFile({ pools: { anthropic: { strategy: 'expiring', accounts: [account] } } });
    expect(normalized.pools.anthropic?.accounts[0]).toEqual(account);
    h.execute.mockRejectedValue(new Error(reason));
    const error = await invoke({ action: 'login', providerId: 'anthropic', accountId: 'default', loginKey: 'renew' }).catch(error => error);
    expect(mapIpcErrorToI18nKey(error)).toBe(`ipcError.${code}`);
  });

  it.each(['acp-plugin:antigravity:agy', 'openai', 'anthropic'])(
    'returns a provider-neutral account_mismatch detail for %s while keeping the mismatch code',
    async providerId => {
      h.execute.mockRejectedValue(new Error('account_mismatch'));
      const command = { action: 'login', providerId, accountId: 'default', loginKey: 'renew' };
      await expect(invoke(command)).rejects.toThrow(
        '[SUBSCRIPTION_CLAUDE_ACCOUNT_MISMATCH] Sign in again with the selected account',
      );
    },
  );

  it('reports provider-managed authentication through the owner IPC error protocol', async () => {
    h.execute.mockRejectedValue(new Error('codex_provider_managed_auth'));
    const error = await invoke({ action: 'connect', target: 'default', providerId: 'openai', loginKey: 'login' }).catch(error => error);
    expect(mapIpcErrorToI18nKey(error)).toBe('ipcError.SUBSCRIPTION_CODEX_PROVIDER_AUTH');
  });

  it.each([
    ['Codex CLI unavailable', 'codex_binary_missing'],
    ['codex_binary_missing', 'codex_binary_missing'],
    ['Codex account request failed', 'codex_login_unconfirmed'],
    ['not_a_subscription', 'codex_login_unconfirmed'],
    ['login_failed', 'codex_login_failed'],
  ])('reports a fixed local OpenAI sign-in detail for %s', async (reason, detail) => {
    h.execute.mockRejectedValue(new Error(reason));
    const command = { action: 'login', providerId: 'openai', accountId: 'default', loginKey: 'retry' };
    await expect(invoke(command)).rejects.toThrow(`[SUBSCRIPTION_ACCOUNT_FAILED] ${detail}`);
    await expect(invoke({ ...command, providerId: 'anthropic' })).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_FAILED] Could not update');
    await expect(invoke({ action: 'read', providerId: 'openai' })).rejects.toThrow(
      detail === 'codex_binary_missing' ? '[SUBSCRIPTION_ACCOUNT_FAILED] codex_binary_missing' : '[SUBSCRIPTION_ACCOUNT_FAILED] Could not update',
    );
    h.context = {};
    await expect(invoke(command)).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_FAILED] Could not update');
  });

  it.each(['codex_config_invalid', 'codex_rpc_error', 'codex_cli_exited', 'codex_auth_mode_apikey'])(
    'reports the fixed Codex failure %s on read and login', async reason => {
      h.execute.mockRejectedValue(new Error(reason));
      await expect(invoke({ action: 'read', providerId: 'openai' }))
        .rejects.toThrow(`[SUBSCRIPTION_ACCOUNT_FAILED] ${reason}`);
      await expect(invoke({ action: 'login', providerId: 'openai', accountId: 'default', loginKey: 'retry' }))
        .rejects.toThrow(`[SUBSCRIPTION_ACCOUNT_FAILED] ${reason}`);
    },
  );

  it('reports the exit diagnosis when the OpenAI account read closes before login', async () => {
    h.execute.mockRejectedValue(new CodexAccountReadClosedError('codex_cli_exited'));
    await expect(invoke({ action: 'login', providerId: 'openai', accountId: 'default', loginKey: 'retry' }))
      .rejects.toThrow('[SUBSCRIPTION_ACCOUNT_FAILED] codex_cli_exited');
  });

  it.each(['codex_config_invalid', 'codex_rpc_error', 'codex_cli_exited', 'codex_auth_mode_apikey', 'codex_binary_missing'])(
    'reports the fixed Codex failure %s for a separate OpenAI provider', async reason => {
      const accountId = `cindy-${accountOwnerPrefix()}-11111111-1111-4111-8111-111111111111`;
      const providerId = await createSubscriptionProvider('openai', accountId, 'OpenAI second', () => '12345678');
      h.execute.mockRejectedValue(new Error(reason));
      await expect(invoke({ action: 'login', providerId, accountId, loginKey: 'retry' }))
        .rejects.toThrow(`[SUBSCRIPTION_ACCOUNT_FAILED] ${reason}`);
      await expect(invoke({ action: 'add', providerId, loginKey: 'new' }))
        .rejects.toThrow(`[SUBSCRIPTION_ACCOUNT_FAILED] ${reason}`);
    },
  );

  it('does not forward an unrecognized reason that resembles a known Codex failure', async () => {
    h.execute.mockRejectedValue(new Error('Codex account request failed: fixture-detail'));
    const command = { action: 'add', providerId: 'openai', loginKey: 'new' };
    await expect(invoke(command)).rejects.toThrow(/^\[SUBSCRIPTION_ACCOUNT_FAILED\] Could not update the subscription account$/);
    expect(h.warn).toHaveBeenLastCalledWith('subscription account command failed',
      { action: 'add', providerId: 'openai', reason: 'Error' });
  });

  it.each([
    { action: 'add' },
    { action: 'create' },
    { action: 'connect', target: 'new' },
  ])('preserves the ChatGPT verification hint on $action', async command => {
    h.execute.mockRejectedValue(new Error('not_a_subscription'));
    await expect(invoke({ ...command, providerId: 'openai', loginKey: 'new' }))
      .rejects.toThrow('[SUBSCRIPTION_ACCOUNT_FAILED] codex_login_unconfirmed');
  });

  it.each([
    ['login', 'plugin_login_failed'],
    ['confirmation', 'plugin_login_unconfirmed'],
  ] as const)('limits the %s stage to local plugin sign-in commands', async (stage, detail) => {
    const command = { action: 'add', providerId: 'acp-plugin:sample:engine', loginKey: 'test' };
    const generic = '[SUBSCRIPTION_ACCOUNT_FAILED] Could not update the subscription account';
    h.execute.mockRejectedValue(new Error(detail));
    await expect(invoke(command)).rejects.toThrow(generic);
    h.execute.mockRejectedValue(new PluginAccountLoginError(stage));
    for (const input of [command, { ...command, action: 'create' }, { ...command, action: 'login', accountId: 'default' }])
      await expect(invoke(input)).rejects.toThrow(`[SUBSCRIPTION_ACCOUNT_FAILED] ${detail}`);
    expect(h.warn).toHaveBeenLastCalledWith('plugin account login failed',
      { stage, reason: detail });
    await expect(invoke({ action: 'read', providerId: command.providerId })).rejects.toThrow(generic);
    await expect(invoke({ ...command, providerId: 'anthropic' })).rejects.toThrow(generic);
    h.context = {};
    await expect(invoke(command)).rejects.toThrow(generic);
  });

  it('logs fixed plugin sign-in stage fields without repeating generic command fields', async () => {
    const command = { action: 'add', providerId: 'acp-plugin:sample:engine', loginKey: 'test' };
    for (const [stage, reason] of [
      ['login', 'plugin_login_failed'],
      ['confirmation', 'plugin_login_unconfirmed'],
    ] as const) {
      h.warn.mockClear();
      h.execute.mockRejectedValueOnce(new PluginAccountLoginError(stage));
      await expect(invoke(command)).rejects.toThrow(`[SUBSCRIPTION_ACCOUNT_FAILED] ${reason}`);
      expect(h.warn).toHaveBeenCalledExactlyOnceWith('plugin account login failed', { stage, reason });
      expect(h.warn).not.toHaveBeenCalledWith('subscription account command failed', expect.anything());
      const meta = h.warn.mock.calls[0][1] as Record<string, unknown>;
      expect(Object.keys(meta)).toEqual(['stage', 'reason']);
      expect(meta.stage).toBe(stage);
      expect(meta.reason).toBe(reason);
    }
    h.warn.mockClear();
    h.execute.mockRejectedValueOnce(new Error('login_failed'));
    await expect(invoke(command)).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_FAILED] Could not update the subscription account');
    expect(h.warn).toHaveBeenCalledExactlyOnceWith('subscription account command failed',
      { action: 'add', providerId: command.providerId, reason: 'login_failed' });
    expect(h.warn).not.toHaveBeenCalledWith('plugin account login failed', expect.anything());
  });

  it('logs the fixed plugin reason and limits the detailed hint to local account management', async () => {
    const command = { action: 'add', providerId: 'acp-plugin:sample:engine', loginKey: 'test' };
    h.execute.mockRejectedValue(new Error('login_invalid_secret'));
    await expect(invoke(command)).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_FAILED] login_invalid_secret');
    expect(h.warn).toHaveBeenLastCalledWith('subscription account command failed',
      { action: 'add', providerId: command.providerId, reason: 'login_invalid_secret' });
    h.context = {};
    await expect(invoke(command)).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_FAILED] Could not update');
  });

  it('reports a missing sign-in target separately from CLI or network errors', async () => {
    h.execute.mockRejectedValue(new Error('Account not found'));
    await expect(invoke({ action: 'login', providerId: 'openai', accountId: 'default', loginKey: 'stale' }))
      .rejects.toThrow('[NOT_FOUND]');
  });

  it('reports an unreachable account service as such and logs only a classified reason', async () => {
    h.execute.mockRejectedValue(new AccountServiceUnreachableError('Codex account request failed'));
    const error = await invoke({ action: 'login', providerId: 'openai', accountId: 'default', loginKey: 'offline' }).catch(error => error);
    expect(mapIpcErrorToI18nKey(error)).toBe('ipcError.SUBSCRIPTION_ACCOUNT_UNREACHABLE');
    expect(h.warn).toHaveBeenLastCalledWith('subscription account command failed',
      { action: 'login', providerId: 'openai', reason: 'account_service_unreachable' });
    h.execute.mockRejectedValue(new SyntaxError('Unexpected token in {"access_token":"fixture-secret"'));
    await expect(invoke({ action: 'login', providerId: 'openai', accountId: 'default', loginKey: 'parse' }))
      .rejects.toThrow('[SUBSCRIPTION_ACCOUNT_FAILED]');
    expect(h.warn).toHaveBeenLastCalledWith('subscription account command failed',
      { action: 'login', providerId: 'openai', reason: 'SyntaxError' });
  });
  it('limits configured-only account reads to the local OpenAI picker', async () => {
    const read = { action: 'read', providerId: 'openai' };
    const picker = { ...read, configuredOnly: true };
    await invoke(picker);
    expect(h.execute).toHaveBeenLastCalledWith(picker);
    await invoke({ ...picker, forceRefresh: true });
    expect(h.execute).toHaveBeenLastCalledWith({ ...read, forceRefresh: true });
    h.context = {};
    await invoke(picker);
    expect(h.execute).toHaveBeenLastCalledWith(read);
  });
  it('admits the trusted owner and paired owner remote context, never an untrusted frame or shared-task guest', async () => {
    const command = { action: 'read', providerId: 'anthropic', taskId: 'task-one' };
    await invoke(command);
    expect(h.execute).toHaveBeenLastCalledWith(command);
    h.trusted = false;
    await expect(invoke(command)).rejects.toThrow('untrusted');
    h.context = {};
    await invoke(command);
    h.context = { sharedTask: {} };
    await expect(invoke(command)).rejects.toThrow('PERMISSION_DENIED');
    expect(h.execute).toHaveBeenCalledTimes(2);
  });
  it('ignores a binding-only flag that is malformed or combined with another route', async () => {
    const plain = { action: 'session', providerId: 'anthropic', sessionId: 'task-1', nativeSessionId: 'sdk-1' };
    for (const query of [
      { ...plain, model: 'claude-sonnet' },
      { ...plain, routeProviderId: 'anthropic-sub-12345678' },
      { ...plain, providerId: 'openai' },
    ]) {
      await invoke({ ...query, bindingOnly: true });
      expect(h.sessionRead).toHaveBeenLastCalledWith(query.providerId, query, { remote: false, ownComputer: false });
    }
    await invoke({ ...plain, bindingOnly: 'true' });
    expect(h.sessionRead).toHaveBeenLastCalledWith('anthropic', plain, { remote: false, ownComputer: false });
  });
  it('serves the task-account read to the owner only, with validated ids', async () => {
    const query = { action: 'session', providerId: 'openai', sessionId: 'task-1', nativeSessionId: 'sdk-1' };
    await expect(invoke(query)).resolves.toEqual({ providerId: 'anthropic', state: 'legacy' });
    expect(h.sessionRead).toHaveBeenCalledExactlyOnceWith('openai', query, { remote: false, ownComputer: false });
    h.context = { controllerDeviceId: 'own-mac' };
    const remoteQuery = { action: 'session', providerId: 'anthropic', nativeSessionId: 'sdk-1', model: 'claude-sonnet' };
    await invoke(remoteQuery);
    expect(h.sessionRead).toHaveBeenLastCalledWith('anthropic', remoteQuery, { remote: true, ownComputer: true });
    const legacyQuery = { ...query, model: 'gpt-model', legacyProviderId: 'old-codex' };
    await invoke(legacyQuery);
    expect(h.sessionRead).toHaveBeenLastCalledWith('openai', legacyQuery, { remote: true, ownComputer: true });
    const freshLegacyQuery = { action: 'session', providerId: 'openai', legacyProviderId: 'old-codex', model: 'gpt-model' };
    await invoke(freshLegacyQuery);
    expect(h.sessionRead).toHaveBeenLastCalledWith('openai', freshLegacyQuery, { remote: true, ownComputer: true });
    const routeQuery = { ...remoteQuery, routeProviderId: 'anthropic-sub-12345678' };
    await invoke(routeQuery);
    expect(h.sessionRead).toHaveBeenLastCalledWith('anthropic', routeQuery, { remote: true, ownComputer: true });
    h.context = { sharedTask: {} };
    await expect(invoke(query)).rejects.toThrow('PERMISSION_DENIED');
    await expect(invoke(routeQuery)).rejects.toThrow('PERMISSION_DENIED');
    h.context = null;
    for (const bad of [
      { action: 'session', providerId: 'anthropic' },
      { action: 'session', providerId: 'anthropic', sessionId: '' },
      { action: 'session', providerId: 'anthropic', sessionId: 'x'.repeat(257) },
      { action: 'session', providerId: 'anthropic-second', sessionId: 'task-1' },
      ...['', ' ', 1, {}, 'x'.repeat(513)].map(model => ({ ...query, model })),
      ...['', ' ', 1, {}, 'x'.repeat(257)].map(legacyProviderId => ({ ...query, legacyProviderId })),
      { ...remoteQuery, legacyProviderId: 'old-codex' },
      { ...legacyQuery, routeProviderId: 'openai-sub-12345678' },
      ...['', '../outside', {}, 1].map(routeProviderId => ({ ...query, routeProviderId })),
    ])
      await expect(invoke(bad)).rejects.toThrow('INVALID_PARAMS');
    h.sessionRead.mockRejectedValue(new Error('fixture-private-path'));
    await expect(invoke(query)).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_FAILED]');
    expect(h.sessionRead).toHaveBeenCalledTimes(6);
    expect(h.execute).not.toHaveBeenCalled();

    const pluginProvider = 'acp-plugin:antigravity:agy';
    const pluginQuery = { action: 'session', providerId: pluginProvider, nativeSessionId: 'acp-sess-1', model: 'gemini-4-neon' };
    h.context = { controllerDeviceId: 'own-mac' };
    h.pluginOfferedRemotely.add(pluginProvider);
    await expect(invoke(pluginQuery)).resolves.toEqual({ providerId: pluginProvider, state: 'legacy' });
    const [calledProvider, calledQuery, calledOptions] = h.pluginSessionRead.mock.calls[0] as [
      string,
      unknown,
      { remote: boolean; ownComputer: boolean; isRemoteOffered(pid: string, model?: string): boolean },
    ];
    expect(calledProvider).toBe(pluginProvider);
    expect(calledQuery).toEqual(pluginQuery);
    expect(calledOptions.remote).toBe(true);
    expect(calledOptions.ownComputer).toBe(true);
    expect(calledOptions.isRemoteOffered(pluginProvider, 'gemini-4-neon')).toBe(true);
    h.pluginModelTurnedOff.add(`${pluginProvider}:gemini-4-neon`);
    expect(calledOptions.isRemoteOffered(pluginProvider, 'gemini-4-neon')).toBe(false);
    h.pluginModelTurnedOff.clear();
    h.remoteModels = ['other-model'];
    expect(calledOptions.isRemoteOffered(pluginProvider, 'gemini-4-neon')).toBe(false);
    h.remoteModels = null;

    h.context = { controllerDeviceId: providerShareGuestPeer('share', 'member', 'device') };
    await expect(invoke(pluginQuery)).rejects.toThrow('PERMISSION_DENIED');
    h.context = { sharedTask: {} };
    await expect(invoke(pluginQuery)).rejects.toThrow('PERMISSION_DENIED');
    h.context = null;
    for (const badPlugin of [
      { action: 'session', providerId: pluginProvider },
      { ...pluginQuery, legacyProviderId: 'old-codex' },
      { ...pluginQuery, routeProviderId: 'openai-sub-12345678' },
    ])
      await expect(invoke(badPlugin)).rejects.toThrow('INVALID_PARAMS');
    expect(h.pluginSessionRead).toHaveBeenCalledTimes(1);
    expect(h.execute).not.toHaveBeenCalled();
  });
  it('keeps the stored-binding display option local to a trusted renderer', async () => {
    const query = { action: 'session', providerId: 'anthropic', sessionId: 'task-1' };
    const bindingOnly = { ...query, bindingOnly: true };
    await invoke(bindingOnly);
    expect(h.sessionRead).toHaveBeenLastCalledWith('anthropic', bindingOnly, { remote: false, ownComputer: false });
    h.trusted = false;
    await expect(invoke(bindingOnly)).rejects.toThrow('untrusted');
    h.context = { controllerDeviceId: 'own-mac' };
    await invoke(bindingOnly);
    expect(h.sessionRead).toHaveBeenLastCalledWith('anthropic', query, { remote: true, ownComputer: true });
    h.context = { sharedTask: {} };
    await expect(invoke(bindingOnly)).rejects.toThrow('PERMISSION_DENIED');
    expect(h.sessionRead).toHaveBeenCalledTimes(2);
    expect(h.execute).not.toHaveBeenCalled();
  });
  it('rejects invalid account paths, settings and login keys before any native operation', async () => {
    for (const command of [
      { action: 'login', accountId: '../credentials', loginKey: 'login' },
      { action: 'add', loginKey: '../callback' },
      { action: 'connect', target: '../credentials', loginKey: 'login' },
      { action: 'connect', target: 'new', loginKey: '../callback' },
      { action: 'connect', loginKey: 'login' },
      { action: 'configure', accountId: 'default', limit: 0 },
      { action: 'configure', accountId: 'default', limit: 'unlimited' },
      { action: 'configure', limit: null },
      { action: 'configure', paused: false },
      { action: 'configure', strategy: 'unknown' },
      { action: 'read', taskId: '../other-owner' },
      { action: 'read', taskId: 42 },
    ])
      await expect(invoke({ providerId: 'anthropic', ...command })).rejects.toThrow(
        'INVALID_PARAMS',
      );
    expect(h.execute).not.toHaveBeenCalled();
  });
  it('passes a cleared concurrency limit and a chosen limit through to the account service', async () => {
    for (const limit of [null, 16]) {
      const command = { action: 'configure', providerId: 'anthropic', accountId: 'default', limit };
      await expect(invoke(command)).resolves.toEqual({ accounts: [] });
      expect(h.execute).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'configure', accountId: 'default', limit }));
    }
  });
  it.each(['anthropic', 'openai'])(
    'preserves explicit %s preview/default/new intent across owner IPC',
    async (providerId) => {
      for (const command of [
        { action: 'preview', providerId },
        { action: 'connect', target: 'default', providerId, loginKey: 'existing' },
        { action: 'connect', target: 'new', providerId, loginKey: 'another' },
      ]) {
        await expect(invoke(command)).resolves.toEqual({ accounts: [] });
        expect(h.execute).toHaveBeenLastCalledWith(command);
      }
    },
  );
  it('keeps linked native history in its chosen directory and hides discovery from guests', async () => {
    const id = `cindy-${accountOwnerPrefix()}-12345678-1234-4123-8123-123456789abc`;
    const directory = path.join(homedir(), '.claude-person');
    h.pools = normalizePoolFile({ pools: { anthropic: { accounts: [
      { id, linkedLogin: { directory, identity: 'personal@example.test' } },
    ] } } }).pools;
    h.bindings = { 'anthropic:native:linked': { providerId: 'anthropic', accountId: id } };
    expect(readBoundClaudeConfigDir('linked')).toBe(directory);
    await updatePool('anthropic', pool => ({ ...pool, accounts: [] }));
    h.pools = normalizePoolFile({ pools: h.pools }).pools;
    expect(h.pools.anthropic?.accounts).toEqual([]);
    expect(accountDirectory('anthropic', id)).not.toBe(directory);
    expect(readBoundClaudeConfigDir('linked')).toBe(directory);
    h.owner = 'owner-b';
    expect(() => readBoundClaudeConfigDir('linked')).toThrow('unavailable');
    h.context = { controllerDeviceId: providerShareGuestPeer('share', 'member', 'device') };
    await expect(invoke({ action: 'discover-logins', providerId: 'anthropic' })).rejects.toThrow('PERMISSION_DENIED');
  });
  it('derives stable directories from the owner, refusing another owner’s account id', () => {
    const id = `cindy-${accountOwnerPrefix()}-12345678-1234-4123-8123-123456789abc`;
    const directory = accountDirectory('anthropic', id);
    h.bindings = {
      'anthropic:native:secondary': { providerId: 'anthropic', accountId: id },
      'anthropic:native:default': { providerId: 'anthropic', accountId: 'default' },
      'openai:native:codex': { providerId: 'openai', accountId: id },
    };
    expect(readBoundClaudeConfigDir('secondary')).toBe(directory);
    expect(readBoundClaudeConfigDir('default')).toBeUndefined();
    expect(readBoundClaudeConfigDir('unbound')).toBeUndefined();
    expect(readBoundClaudeConfigDir('codex')).toBeUndefined();
    expect(accountDirectory('anthropic', 'default')).toBe(path.join(homedir(), '.claude'));
    expect(accountDirectory('openai', 'default')).toBe(path.join(homedir(), '.codex'));
    expect(directory).toBe(path.join(homedir(), `.claude-${id}`));
    h.generation++;
    expect(accountDirectory('anthropic', id)).toBe(directory);
    h.owner = 'owner-b';
    expect(() => readBoundClaudeConfigDir('secondary')).toThrow('unavailable');
    expect(() => accountDirectory('anthropic', id)).toThrow('unavailable');
    expect(() => accountDirectory('openai', '../../other')).toThrow('unavailable');
  });
  it('returns only a stable error code when a native process includes private details', async () => {
    h.execute.mockRejectedValue(new Error('fixture-private-auth-detail'));
    await expect(
      invoke({ action: 'add', providerId: 'openai', loginKey: 'login' }),
    ).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_FAILED]');
    h.execute.mockRejectedValue(new Error('login_cancelled'));
    await expect(
      invoke({ action: 'add', providerId: 'openai', loginKey: 'login' }),
    ).rejects.toThrow('[SUBSCRIPTION_LOGIN_CANCELLED]');
  });
});

it.each(['provider', 'siblings'] as const)('checks one placement image per %s batch and observes replacement', mode => {
  const accounts = [{ id: 'default' }, { id: 'other' }];
  h.placement = { 'openai:default': 'target', 'openai:other': 'openai' };
  const select = () => mode === 'provider'
    ? providerAccounts('openai', accounts, 'target') : accountSiblings('openai', accounts, 'default');
  h.placementChecks.mockClear();
  expect(select()).toEqual([accounts[0]]);
  expect(h.placementChecks).toHaveBeenCalledTimes(1);
  h.placement = { 'openai:default': 'target', 'openai:other': 'target' };
  h.generation++;
  expect(select()).toEqual(accounts);
  expect(h.placementChecks).toHaveBeenCalledTimes(2);
});

it.each(['provider', 'siblings'] as const)('preserves API-key ownership in one %s batch snapshot', mode => {
  const accounts = [{ id: 'default' }, { id: 'key-a' }, { id: 'key-b' }];
  h.placement = { 'openai:default': 'target', 'openai:key-a': 'stale' };
  h.apiMembers = { a: { id: 'key-a', connectionId: 'a', providerId: 'target' },
    b: { id: 'key-b', connectionId: 'b', providerId: 'elsewhere' } };
  h.apiChecks.mockClear(); h.placementChecks.mockClear();
  const select = () => mode === 'provider' ? providerAccounts('openai', accounts, 'target')
    : accountSiblings('openai', accounts, 'key-a');
  expect(select()).toEqual(accounts.slice(0, 2));
  expect(h.apiChecks).toHaveBeenCalledTimes(1);
  expect(h.placementChecks).toHaveBeenCalledTimes(1);
  h.apiMembers.b.providerId = 'target';
  expect(select()).toEqual(accounts);
  expect(h.apiChecks).toHaveBeenCalledTimes(2);
});

it('validates custom subscription account labels over IPC and stores them in placement metadata', async () => {
  await invoke({ action: 'configure', providerId: 'openai', accountId: 'default', label: '  主力号  ' });
  expect(h.execute).toHaveBeenLastCalledWith({
    action: 'configure',
    providerId: 'openai',
    accountId: 'default',
    label: '主力号',
  });
  await invoke({ action: 'configure', providerId: 'openai', accountId: 'default', label: null });
  expect(h.execute).toHaveBeenLastCalledWith({
    action: 'configure',
    providerId: 'openai',
    accountId: 'default',
    label: null,
  });
  await expect(invoke({ action: 'configure', providerId: 'openai', label: 'No account' })).rejects.toThrow('[INVALID_PARAMS]');
  await expect(invoke({ action: 'configure', providerId: 'openai', accountId: 'default', label: '   ' })).rejects.toThrow('[INVALID_PARAMS]');
  await expect(invoke({ action: 'configure', providerId: 'openai', accountId: 'default', label: 'bad\nname' })).rejects.toThrow('[INVALID_PARAMS]');

  const accountId = `cindy-${accountOwnerPrefix()}-11111111-1111-4111-8111-111111111111`;
  const created = await createSubscriptionProvider('openai', accountId, 'OpenAI · a@example.com', () => 'abcdef12');
  await writeSubscriptionAccountName('openai', [accountId], '  工作 Pro  ');
  expect(readSubscriptionAccountName('openai', accountId)).toBe('工作 Pro');
  expect(normalizePlacementFile({
    accounts: h.placement,
    providers: h.created,
    accountNames: { [`openai:${accountId}`]: '  工作 Pro  ', 'openai:bad/id': 'ignored', 'openai:default': 'bad\u0000' },
  }).accountNames).toEqual({ [`openai:${accountId}`]: '工作 Pro' });
  await deleteCreatedSubscriptionProvider(created);
  expect(readSubscriptionAccountName('openai', accountId)).toBeUndefined();
});

it('keeps the slot on failed subscription deletion and removes it on retry', async () => {
  const a = await createSubscriptionProvider('anthropic', 'default', 'A', () => 'aaaaaaaa');
  const b = await createSubscriptionProvider('openai', 'default', 'B', () => 'bbbbbbbb');
  h.order = ['xd', b, a, 'hidden'];
  h.placementWriteFails = true;
  await expect(deleteCreatedSubscriptionProvider(a)).rejects.toThrow('placement write unavailable');
  expect(h.order).toEqual(['xd', b, a, 'hidden']);
  expect(h.created[a]).toBeDefined();
  h.placementWriteFails = false;
  await deleteCreatedSubscriptionProvider(a);
  expect(Object.keys(h.created)).toEqual([b]);
  expect(h.order).toEqual(['xd', b, 'hidden']);
});

it('serves desensitized subscription usage only to own computers and rejects guests, share peers, invalid args, and owner switches', async () => {
  vi.mocked(readSubscriptionUsage).mockClear();
  h.context = { controllerDeviceId: 'own-macbook' };
  expect(await invoke({ action: 'usage' })).toEqual({
    scope: 'local',
    accounts: [{ providerId: 'anthropic', accountId: 'default', status: 'ready', windows: [] }],
  });
  expect(await invoke({ action: 'usage', providerId: 'openai' })).toEqual({
    scope: 'local',
    accounts: [{ providerId: 'openai', accountId: 'default', status: 'ready', windows: [] }],
  });
  expect(readSubscriptionUsage).toHaveBeenNthCalledWith(1, undefined);
  expect(readSubscriptionUsage).toHaveBeenNthCalledWith(2, 'openai');

  h.context = { controllerDeviceId: 'guest', sharedTask: { sessionId: 's1' } as never };
  await expect(invoke({ action: 'usage' })).rejects.toThrow('[PERMISSION_DENIED]');
  h.context = { controllerDeviceId: providerShareGuestPeer('share', 'member', 'device') };
  await expect(invoke({ action: 'usage' })).rejects.toThrow('[PERMISSION_DENIED]');

  h.context = { controllerDeviceId: 'own-macbook' };
  await expect(invoke({ action: 'usage', extra: true })).rejects.toThrow('[INVALID_PARAMS]');
  await expect(invoke({ action: 'usage', providerId: 'Invalid/Id' })).rejects.toThrow('[INVALID_PARAMS]');

  vi.mocked(readSubscriptionUsage).mockImplementationOnce(async () => {
    h.owner = 'owner-b';
    return { scope: 'local', accounts: [] };
  });
  await expect(invoke({ action: 'usage' })).rejects.toThrow('[PERMISSION_DENIED]');
});

it('validates allowRemoteExposure on place/merge and maps remote exposure confirmation to PRECONDITION_FAILED', async () => {
  const src = 'acp-plugin:agy:agy~aaaa1111';
  const dst = 'acp-plugin:agy:agy~bbbb2222';
  await invoke({ action: 'place', providerId: src, accountId: 'default', target: dst, allowRemoteExposure: true });
  expect(h.execute).toHaveBeenLastCalledWith({
    action: 'place', providerId: src, accountId: 'default', target: dst, allowRemoteExposure: true,
  });
  await invoke({ action: 'merge', providerId: src, target: dst, allowRemoteExposure: true });
  expect(h.execute).toHaveBeenLastCalledWith({
    action: 'merge', providerId: src, target: dst, allowRemoteExposure: true,
  });
  await invoke({ action: 'merge', providerId: src, target: dst, allowRemoteExposure: false });
  expect(h.execute).toHaveBeenLastCalledWith({
    action: 'merge', providerId: src, target: dst,
  });
  await expect(invoke({ action: 'place', providerId: src, accountId: 'default', target: dst, allowRemoteExposure: 'yes' }))
    .rejects.toThrow('[INVALID_PARAMS]');
  await expect(invoke({ action: 'merge', providerId: src, target: dst, allowRemoteExposure: 1 }))
    .rejects.toThrow('[INVALID_PARAMS]');
  h.execute.mockRejectedValueOnce(new Error('target_remote_access_confirmation_required'));
  await expect(invoke({ action: 'merge', providerId: src, target: dst }))
    .rejects.toThrow('[PRECONDITION_FAILED] target_remote_access_confirmation_required');
  h.execute.mockRejectedValueOnce(new Error('remote_access_revoke_failed'));
  await expect(invoke({ action: 'remove-provider', providerId: src }))
    .rejects.toThrow('[SUBSCRIPTION_ACCOUNT_FAILED] Could not update the subscription account');

  await invoke({ action: 'add', providerId: src, loginKey: 'login-1', allowRemoteExposure: true });
  expect(h.execute).toHaveBeenLastCalledWith({
    action: 'add', providerId: src, loginKey: 'login-1', allowRemoteExposure: true,
  });
  await expect(invoke({ action: 'add', providerId: src, loginKey: 'login-1', allowRemoteExposure: 'yes' }))
    .rejects.toThrow('[INVALID_PARAMS]');
  await invoke({ action: 'login', providerId: src, accountId: 'default', loginKey: 'login-2', allowRemoteExposure: true });
  expect(h.execute).toHaveBeenLastCalledWith({
    action: 'login', providerId: src, accountId: 'default', loginKey: 'login-2', allowRemoteExposure: true,
  });
  await invoke({ action: 'login', providerId: src, accountId: 'default', loginKey: 'login-3', allowRemoteExposure: false });
  expect(h.execute).toHaveBeenLastCalledWith({
    action: 'login', providerId: src, accountId: 'default', loginKey: 'login-3',
  });
  await expect(invoke({ action: 'login', providerId: src, accountId: 'default', loginKey: 'login-4', allowRemoteExposure: 1 }))
    .rejects.toThrow('[INVALID_PARAMS]');
  h.context = { controllerDeviceId: providerShareGuestPeer('share', 'member', 'device') };
  await expect(invoke({ action: 'read', providerId: src })).rejects.toThrow('[PERMISSION_DENIED]');
});
