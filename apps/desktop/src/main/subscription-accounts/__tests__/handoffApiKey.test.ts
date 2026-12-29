import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomProviderConfig } from '@cindy/model-providers';

const h = vi.hoisted(() => ({ root: '', runId: 0 }));

vi.mock('../../appSessionState.js', async original => ({
  ...await original<typeof import('../../appSessionState.js')>(),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, String(h.runId), ...parts),
  activeOwnerScopeKey: () => `owner:${h.runId}`,
  getActiveAppSession: () => ({ dataOwnerId: `owner:${h.runId}` }),
  getDataOwnerLifetime: () => 1,
  isAppSessionBoundaryPending: () => false,
}));

vi.mock('../nativeCli.js', async original => ({
  ...await original<typeof import('../nativeCli.js')>(),
  readNativeAccount: async (_kind: string, dir: string) => ({
    authenticated: true,
    identity: `${path.basename(dir)}@example.test`,
  }),
  readNativeCodexTokens: async (dir: string) => ({
    chatgptAccountId: dir,
    canDispatch: () => true,
  }),
  readNativeAccountUsage: async () => ({}),
  readNativeCodexAccountAndUsage: (dir: string) => ({
    auth: Promise.resolve({ authenticated: true, identity: `${path.basename(dir)}@example.test` }),
    usage: Promise.resolve({}),
    usageError: Promise.resolve(undefined),
    requestUsage: () => {},
    skipUsage: () => {},
  }),
  codexAccountRpc: async (_dir: string, method: string) => (
    method === 'model/list' ? { data: [{ id: 'gpt-6' }], nextCursor: null } : undefined
  ),
}));

vi.mock('../../maker-host/nativeProviderAuthBinding.js', async original => ({
  ...await original<typeof import('../../maker-host/nativeProviderAuthBinding.js')>(),
  bindNativeProviderAuth: () => {},
  isNativeProviderAuthBound: () => true,
  isNativeProviderAuthSharedSystemCredential: () => true,
}));

vi.mock('../../usage/accountUsageStorage.js', () => ({
  readStoredAccountUsage: async () => null,
  writeStoredAccountUsage: async () => {},
}));

vi.mock('../../maker-host/codex-home-path.js', () => ({
  getCodexHome: () => path.join(h.root, 'codex-home'),
}));

vi.mock('../../maker-host/model-disable-store.js', async original => ({
  ...await original<typeof import('../../maker-host/model-disable-store.js')>(),
  copyProviderDisableOverrides: () => {},
  readModelDisableOverrides: () => ({}),
}));

vi.mock('../legacyAccountAccess.js', () => ({
  legacyCodexAccountCanRun: () => true,
  openAiRouteAllowsModel: () => true,
  subscriptionRouteAllowsModel: () => true,
  setLegacyCodexAccountPaused: () => {},
}));

vi.mock('../../provider-group/bindings.desktop.js', () => ({
  listProviderGroupBindings: () => ({}),
  readProviderGroupBinding: () => null,
}));

import { buildUserProvider } from '@cindy/model-providers';
import { setCustomProviders, setSubscriptionPoolProviders } from '../../maker-host/active-catalog.js';
import { setCustomProviderKeyReader } from '../../maker-host/provider-route.js';
import { apiKeyMemberForConnection } from '../apiKeyMembers.js';
import { mergeOpenAiPoolConnections } from '../openAiPoolMerge.js';
import { createSubscriptionProvider, readCreatedSubscriptionProvidersIfReadable } from '../placement.js';
import { needsSubscriptionAccountHandoff, runSubscriptionAccountCommand } from '../runtime.js';
import { accountOwnerPrefix, updatePool, writeAccountBindings } from '../store.js';

function apiKeyConfig(id: string, agents: readonly ('codex' | 'pi')[] = ['codex', 'pi']): CustomProviderConfig {
  const runtime = {
    baseUrl: 'https://api.openai.com/v1',
    wireProtocol: 'openai-responses' as const,
    models: [{ id: 'gpt-6', name: 'gpt-6' }],
  };
  return {
    id,
    name: id,
    auth: { method: 'apiKey' },
    runtimes: {
      ...(agents.includes('codex') ? { codex: runtime } : {}),
      ...(agents.includes('pi') ? { pi: runtime } : {}),
    },
  };
}

function setApiConnections(configs: readonly CustomProviderConfig[]): void {
  setCustomProviders(configs.map(config => buildUserProvider(config)));
}

function extraAccountId(index: number): string {
  const segment = String(index).repeat(8);
  return `cindy-${accountOwnerPrefix()}-${segment}-1111-4222-8333-444444444444`;
}

async function seedOpenAiAccounts(...ids: string[]): Promise<void> {
  await updatePool('openai', pool => ({
    ...pool,
    accounts: ids.map(id => ({ id, paused: false, limit: 4, weight: 1 })),
  }));
}

async function setAccountPaused(accountId: string, paused: boolean): Promise<void> {
  await updatePool('openai', pool => ({
    ...pool,
    accounts: pool.accounts.map(account => (account.id === accountId ? { ...account, paused } : account)),
  }));
}

async function createOpenAiGroup(accountId: string, hex: string): Promise<string> {
  const providerId = await createSubscriptionProvider('openai', accountId, 'OpenAI Group', () => hex);
  const created = readCreatedSubscriptionProvidersIfReadable() ?? {};
  setSubscriptionPoolProviders(
    Object.entries(created).map(([id, entry]) => ({ id, kind: entry.kind, name: entry.name })),
  );
  return providerId;
}

describe('needsSubscriptionAccountHandoff with OpenAI API key pool members', () => {
  beforeEach(() => {
    if (!h.root) h.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-handoff-apikey-')));
    h.runId += 1;
    fs.mkdirSync(path.join(h.root, String(h.runId)), { recursive: true });
    setCustomProviders([]);
    setSubscriptionPoolProviders([]);
    setCustomProviderKeyReader(id => (id === 'my-key' || id === 'plain-key' ? 'synthetic-api-key' : null));
  });

  afterEach(() => {
    setCustomProviders([]);
    setSubscriptionPoolProviders([]);
    setCustomProviderKeyReader(() => null);
  });

  afterAll(() => {
    if (h.root) fs.rmSync(h.root, { recursive: true, force: true });
  });

  it.each([
    { agentKind: 'codex', model: 'gpt-6' },
    { agentKind: 'pi', model: 'gpt-6' },
    { agentKind: 'pi', model: 'chatgpt/gpt-6' },
  ])('allows $agentKind ($model) handoff to a mixed group with only an API key usable and to a detached standalone API key', async ({ agentKind, model }) => {
    setApiConnections([apiKeyConfig('my-key'), apiKeyConfig('plain-key')]);
    const extra = extraAccountId(1);
    await seedOpenAiAccounts('default', extra);
    const group = await createOpenAiGroup(extra, 'aaaaaaaa');
    await writeAccountBindings(['task:t1', 'native:n1'], 'openai', 'default');

    const row = (providerId: string) => ({ agentKind, providerId, model, sdkSessionId: 'n1' });

    expect(await needsSubscriptionAccountHandoff('t1', row('plain-key'))).toBe(false);

    await mergeOpenAiPoolConnections('my-key', group, () => {});
    expect(await needsSubscriptionAccountHandoff('t1', row(group))).toBe(true);

    await setAccountPaused(extra, true);
    expect(await needsSubscriptionAccountHandoff('t1', row(group))).toBe(true);

    const apiMember = apiKeyMemberForConnection('my-key')!;
    await runSubscriptionAccountCommand({ action: 'remove', providerId: group, accountId: apiMember.id });
    expect(await needsSubscriptionAccountHandoff('t1', row('my-key'))).toBe(true);

    setCustomProviderKeyReader(() => null);
    await expect(needsSubscriptionAccountHandoff('t1', row('my-key'))).rejects.toThrow('No subscription account is available');
  });

  it('rejects Pi handoff when the detached API key only supports Codex', async () => {
    setApiConnections([apiKeyConfig('my-key', ['codex'])]);
    const extra = extraAccountId(1);
    await seedOpenAiAccounts('default', extra);
    const group = await createOpenAiGroup(extra, 'bbbbbbbb');
    await mergeOpenAiPoolConnections('my-key', group, () => {});
    await setAccountPaused(extra, true);
    await writeAccountBindings(['task:t-pi', 'native:n-pi'], 'openai', 'default');

    await expect(needsSubscriptionAccountHandoff('t-pi', {
      agentKind: 'pi',
      providerId: group,
      model: 'gpt-6',
      sdkSessionId: 'n-pi',
    })).rejects.toThrow('No subscription account is available');

    const apiMember = apiKeyMemberForConnection('my-key')!;
    await runSubscriptionAccountCommand({ action: 'remove', providerId: group, accountId: apiMember.id });
    await expect(needsSubscriptionAccountHandoff('t-pi', {
      agentKind: 'pi',
      providerId: 'my-key',
      model: 'gpt-6',
      sdkSessionId: 'n-pi',
    })).rejects.toThrow('No subscription account is available');
  });

  it.each([
    { agentKind: 'codex', model: 'gpt-6' },
    { agentKind: 'pi', model: 'chatgpt/gpt-6' },
  ])('hands off a paused ChatGPT account to an enabled API key in the same group for $agentKind ($model)', async ({ agentKind, model }) => {
    setApiConnections([apiKeyConfig('my-key')]);
    const extra = extraAccountId(1);
    await seedOpenAiAccounts('default', extra);
    const group = await createOpenAiGroup(extra, 'cccccccc');
    await writeAccountBindings(['task:t2', 'native:n2'], 'openai', extra, group);
    await setAccountPaused(extra, true);

    const row = { agentKind, providerId: group, model, sdkSessionId: 'n2' };

    expect(await needsSubscriptionAccountHandoff('t2', row)).toBe(false);

    await mergeOpenAiPoolConnections('my-key', group, () => {});
    expect(await needsSubscriptionAccountHandoff('t2', row)).toBe(true);

    const apiMember = apiKeyMemberForConnection('my-key')!;
    await runSubscriptionAccountCommand({ action: 'configure', providerId: group, accountId: apiMember.id, paused: true });
    await expect(needsSubscriptionAccountHandoff('t2', row)).rejects.toThrow('No subscription account is available');
  });

  it('hands off a paused API key member to an enabled ChatGPT account in the same group, and skips standalone paused API keys', async () => {
    setApiConnections([apiKeyConfig('my-key')]);
    const extra = extraAccountId(1);
    await seedOpenAiAccounts('default', extra);
    const group = await createOpenAiGroup(extra, 'dddddddd');
    await mergeOpenAiPoolConnections('my-key', group, () => {});
    const apiMember = apiKeyMemberForConnection('my-key')!;
    await writeAccountBindings(['task:t3', 'native:n3'], 'openai', apiMember.id, group);
    await runSubscriptionAccountCommand({ action: 'configure', providerId: group, accountId: apiMember.id, paused: true });

    expect(await needsSubscriptionAccountHandoff('t3', {
      agentKind: 'codex',
      providerId: group,
      model: 'gpt-6',
      sdkSessionId: 'n3',
    })).toBe(true);

    await runSubscriptionAccountCommand({ action: 'remove', providerId: group, accountId: apiMember.id });
    await writeAccountBindings(['task:t4', 'native:n4'], 'openai', apiMember.id, 'my-key');
    expect(await needsSubscriptionAccountHandoff('t4', {
      agentKind: 'codex',
      providerId: 'my-key',
      model: 'gpt-6',
      sdkSessionId: 'n4',
    })).toBe(false);
  });

  it.each(['cc', 'claude-code'] as const)('does not count OpenAI API key members as handoff candidates for %s tasks', async agentKind => {
    setApiConnections([apiKeyConfig('my-key')]);
    const extra1 = extraAccountId(1);
    const extra2 = extraAccountId(2);
    await seedOpenAiAccounts('default', extra1, extra2);
    const group = await createOpenAiGroup(extra1, 'eeeeeeee');
    await mergeOpenAiPoolConnections('my-key', group, () => {});
    await setAccountPaused(extra1, true);

    await writeAccountBindings(['task:t-cc-switch', 'native:n-cc-switch'], 'openai', 'default');
    await expect(needsSubscriptionAccountHandoff('t-cc-switch', {
      agentKind,
      providerId: group,
      model: 'chatgpt/gpt-6',
      sdkSessionId: 'n-cc-switch',
    })).rejects.toThrow('No subscription account is available');

    await writeAccountBindings(['task:t-cc-paused', 'native:n-cc-paused'], 'openai', extra1, group);
    expect(await needsSubscriptionAccountHandoff('t-cc-paused', {
      agentKind,
      providerId: group,
      model: 'chatgpt/gpt-6',
      sdkSessionId: 'n-cc-paused',
    })).toBe(false);

    await runSubscriptionAccountCommand({ action: 'place', providerId: 'openai', accountId: extra2, target: group });
    await setAccountPaused(extra2, true);
    await expect(needsSubscriptionAccountHandoff('t-cc-paused', {
      agentKind,
      providerId: group,
      model: 'chatgpt/gpt-6',
      sdkSessionId: 'n-cc-paused',
    })).rejects.toThrow('No subscription account is available');
  });
});
