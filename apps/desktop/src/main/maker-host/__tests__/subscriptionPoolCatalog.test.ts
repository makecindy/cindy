/*
 * 测试价值
 * - 生产入口与可观察结果：projectSubscriptionPoolCatalog 返回的目录里 `openai` 的模型表。桌面的
 *   getDesktopSelectableCatalog 与 Node Host 的 model-context 都经它投影订阅账号池。
 * - 规则依据：只把「属于 OpenAI 账号池、未暂停、已登录」的导入 Codex 账号的模型并进 `openai`，
 *   不覆盖 `openai` 已有的同名模型；池断开或没有别名时保留相同目录内容。
 * - 最小失败输入：并入了暂停或未登录账号的模型；覆盖了 `openai` 自己的同名模型；池断开仍投影。
 * - 暂停账号后的续聊（subscription-account-pools.md「禁用账号后的续聊」，2026-11-24 事故）：旧连接
 *   自己的登录被暂停、同一供应商里另一个导入账号还能接任务时，供应商列表要保留它自己配置的模型，
 *   已有任务才不会被判成来源断开而禁止发送。相邻用例只覆盖并进 `openai` 的方向，没有覆盖旧连接
 *   作为目标且原登录暂停的分支；最小失败输入是「原登录暂停 + 另一个导入账号未暂停已登录」。
 * - tier：unit（纯函数，端口全部是假实现）。
 */
import { describe, expect, it } from 'vitest';
import type { Catalog } from '@cindy/model-providers';

import { projectSubscriptionPoolCatalog, publishSubscriptionPoolProviders, type SubscriptionPoolCatalogPorts } from '../subscriptionPoolCatalog.js';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { getActiveCatalogWithClaudeModels, getActiveCatalogWithCodexModels } from '../active-catalog.js';
import { createProviderService } from '../provider-service.js';
import { resolveScheduledModelSelection } from '../../maker-ipc/scheduledModelSelection.js';
import { resolveGuestProviderId } from '../../remote-agent/host/providerAccess.js';
import { isSelectedSourceDisconnected } from '../../../renderer/components/new-chat/sourceSwitch.js';

const model = (id: string, contextWindow = 100_000) => ({ id, name: id, contextWindow, efforts: [], defaultEffort: null });

function catalog(): Catalog {
  return {
    providers: [
      { id: 'openai', agents: ['codex'], auth: { native: 'codex' }, models: { codex: [model('shared', 1)] }, routing: {} },
      { id: 'acct-a', agents: ['codex'], auth: { native: 'codex' }, models: { codex: [model('shared', 2), model('only-a')] }, routing: {} },
      { id: 'acct-b', agents: ['codex'], auth: { native: 'codex' }, models: { codex: [model('only-b')] }, routing: {} },
    ],
  } as unknown as Catalog;
}

const basePorts = {
  readSubscriptionPoolCodexModels: () => null,
  readSubscriptionPoolClaudeModels: () => null,
  getActiveCatalogWithClaudeModels,
  getActiveCatalogWithCodexModels: () => { throw Error('no discovery in this fixture'); },
  readMergedProviderAccount: () => undefined,
  accountProviderId: () => 'openai',
  readProviderBoundAccountIds: () => new Set<string>(),
} satisfies Omit<SubscriptionPoolCatalogPorts, 'readPool' | 'codexAccountState'>;

const pool = (overrides: Record<string, unknown> = {}) => ({
  legacyCodexAccounts: { 'acct-a': 'pool-a', 'acct-b': 'pool-b' },
  accounts: [{ id: 'pool-a' }, { id: 'pool-b', paused: true }],
  ...overrides,
});

describe('projectSubscriptionPoolCatalog', () => {
  // Unit: local send, remote guest recovery and scheduling all consume provider views.
  // Discovery must retain the native metadata those existing tasks used before the upgrade.
  it.each([{ discovered: null }, { discovered: [] }, { discovered: [model('claude-current')] }])('retains historical Claude routing metadata with discovery $discovered', async ({ discovered }) => {
    const base = BUNDLED_CATALOG.providers.find(provider => provider.id === 'anthropic')!;
    const historical = model('claude-historical', 123_456);
    const input = { ...BUNDLED_CATALOG, providers: [{ ...base, models: { 'claude-code': [historical] } }] };
    const ports: SubscriptionPoolCatalogPorts = { ...basePorts, readPool: () => null,
      codexAccountState: () => ({ authenticated: true }), readSubscriptionPoolClaudeModels: () => discovered };
    const selectable = projectSubscriptionPoolCatalog(input, ports);
    expect(selectable.providers[0]!.models['claude-code']?.map(m => m.id)).toEqual([historical, ...discovered ?? []].map(m => m.id));
    const routing = projectSubscriptionPoolCatalog(input, ports, true);
    expect(routing.providers[0]!.models['claude-code']).toContainEqual(historical);
    let connected = true;
    let disabledModels: Record<string, true> = {};
    const service = createProviderService({ getCatalog: () => input,
      projectCatalog: (source, full) => projectSubscriptionPoolCatalog(source, ports, full),
      connection: { xd: () => false, anthropic: () => connected, openai: () => false, xai: () => false },
      getModelAccess: () => ({ disabledModels, disabledProviders: {} }),
    });
    const selection = { agentKind: 'claude-code' as const, providerId: 'anthropic', model: historical.id, effort: null, fastMode: false };
    const views = () => service.listProviders({ catalog: input, snapshotOnly: true });
    expect(resolveScheduledModelSelection(selection, await views())).toMatchObject({ providerId: 'anthropic', model: historical.id });
    const remote = await service.listProviders({ snapshotOnly: true });
    expect(isSelectedSourceDisconnected({ providers: remote, agent: 'claude-code', modelId: historical.id,
      selectedProviderId: 'anthropic', providersLoading: false })).toBe(false);
    expect(resolveGuestProviderId(remote, 'anthropic', () => true, 'claude-code', historical.id, 'anthropic')).toBe('anthropic');
    expect(resolveGuestProviderId(remote, 'anthropic', () => false, 'claude-code', historical.id, 'anthropic')).toBeNull();
    expect(resolveGuestProviderId(remote, 'anthropic', () => true, 'claude-code', historical.id, 'another-provider')).toBeNull();
    disabledModels = { [`anthropic:${historical.id}`]: true };
    const disabled = await views();
    expect(() => resolveScheduledModelSelection(selection, disabled)).toThrow('MODEL_SELECTION_UNAVAILABLE');
    disabledModels = {};
    connected = false;
    const disconnected = await views();
    expect(() => resolveScheduledModelSelection(selection, disconnected)).toThrow('MODEL_SELECTION_UNAVAILABLE');
    expect(isSelectedSourceDisconnected({ providers: await service.listProviders({ snapshotOnly: true }), agent: 'claude-code',
      modelId: historical.id, selectedProviderId: 'anthropic', providersLoading: false })).toBe(true);
  });
  // Unit: real catalog metadata and shared projection, with renamed/same-name sources.
  // New account discoveries stay with their provider; existing native metadata stays available.
  it.each(['anthropic', 'openai'] as const)('isolates %s membership by id even when display names are swapped', (kind) => {
    const base = BUNDLED_CATALOG.providers.find(provider => provider.id === kind)!;
    const agent = kind === 'anthropic' ? 'claude-code' : 'codex';
    const independent = `${kind}-sub-12345678`;
    const input = { ...BUNDLED_CATALOG, providers: [
      { ...base, name: 'Renamed' },
      { ...base, id: independent, name: kind === 'anthropic' ? 'OpenAI' : 'Claude', subscriptionPool: kind },
    ] };
    const discoveredId = kind === 'anthropic' ? 'claude-opus-99-9' : 'gpt-6';
    const read = (id: string = kind) => id === independent ? [model(discoveredId)] : [];
    const output = projectSubscriptionPoolCatalog(input, { ...basePorts,
      readPool: () => null, codexAccountState: () => ({ authenticated: true }),
      readSubscriptionPoolCodexModels: kind === 'openai' ? read : () => null,
      readSubscriptionPoolClaudeModels: kind === 'anthropic' ? read : () => null,
      getActiveCatalogWithCodexModels, getActiveCatalogWithClaudeModels,
    });
    expect(output.providers[0]!.models[agent]).toEqual(kind === 'anthropic' ? input.providers[0]!.models[agent] : []);
    expect(output.providers[0]!.models[agent]?.some(entry => entry.id === discoveredId)).toBe(false);
    expect(output.providers[1]!.models[agent]?.map(entry => entry.id)).toContain(discoveredId);
    expect(output.providers[1]!.name).toBe(input.providers[1]!.name);
  });

  it('adds models of active, signed-in pool accounts to openai without replacing its own', () => {
    const projected = projectSubscriptionPoolCatalog(catalog(), {
      ...basePorts,
      readPool: () => pool() as never,
      codexAccountState: () => ({ authenticated: true }),
    });
    const openai = projected.providers.find((provider) => provider.id === 'openai')!;
    expect(openai.models.codex!.map((entry) => entry.id)).toEqual(['shared', 'only-a']);
    expect(openai.models.codex![0]!.contextWindow).toBe(1);
  });

  it('skips accounts that are not signed in', () => {
    const projected = projectSubscriptionPoolCatalog(catalog(), {
      ...basePorts,
      readPool: () => pool() as never,
      codexAccountState: (id) => ({ authenticated: id !== 'acct-a' }),
    });
    expect(projected.providers.find((provider) => provider.id === 'openai')!.models.codex!.map((entry) => entry.id)).toEqual(['shared']);
  });

  // The remaining imported login keeps its merge-time list, so only this connection's own list
  // names the model a running task uses. Without another login to take over, nothing is listed.
  it.each([
    { other: 'serving', listed: ['newer', 'shared'], blocked: false },
    { other: 'paused', listed: [], blocked: true },
    { other: 'signed-out', listed: [], blocked: true },
  ] as const)('lists a paused connection\'s own models while another imported login is $other', async ({ other, listed, blocked }) => {
    const base = BUNDLED_CATALOG.providers.find(provider => provider.id === 'openai')!;
    const imported = (id: string, models: string[]) => ({ ...base, id, name: id,
      auth: { ...base.auth, native: 'codex' as const }, models: { codex: models.map(entry => model(entry)) } });
    const input = { ...BUNDLED_CATALOG, providers: [{ ...base, models: { codex: [] } },
      imported('own-connection', ['newer', 'shared']), imported('merged-connection', ['shared'])] };
    const ports: SubscriptionPoolCatalogPorts = { ...basePorts,
      readPool: () => ({ legacyCodexAccounts: { 'own-connection': 'own', 'merged-connection': 'merged' },
        accounts: [{ id: 'own', paused: true }, { id: 'merged', paused: other === 'paused' }] }) as never,
      codexAccountState: id => ({ authenticated: id !== 'merged-connection' || other !== 'signed-out' }),
      // Imported logins are not part of live pool discovery: an authoritative empty list.
      readSubscriptionPoolCodexModels: () => [],
      getActiveCatalogWithCodexModels: () => ({ ...input, providers: [input.providers[0]!] }),
      accountProviderId: () => 'own-connection',
      readMergedProviderAccount: id => id === 'merged-connection' ? 'merged' : undefined,
    };
    const ids = (routing: boolean) => projectSubscriptionPoolCatalog(input, ports, routing)
      .providers.find(provider => provider.id === 'own-connection')!.models.codex!.map(entry => entry.id);
    expect(ids(false)).toEqual(listed);
    expect(ids(true)).toEqual(['newer', 'shared']);
    const service = createProviderService({ getCatalog: () => input,
      projectCatalog: (source, full) => projectSubscriptionPoolCatalog(source, ports, full),
      connection: { xd: () => false, anthropic: () => false, openai: () => false, xai: () => false },
      codexAccountConnected: () => true,
    });
    expect(isSelectedSourceDisconnected({ providers: await service.listProviders({ snapshotOnly: true }), agent: 'codex',
      modelId: 'newer', selectedProviderId: 'own-connection', providersLoading: false })).toBe(blocked);
  });

  it('preserves catalog content when the pool is disconnected or has no aliases', () => {
    const input = catalog();
    const signedIn = { ...basePorts, codexAccountState: () => ({ authenticated: true }) };
    expect(projectSubscriptionPoolCatalog(input, { ...signedIn, readPool: () => pool({ disconnected: true }) as never })).toEqual(input);
    expect(projectSubscriptionPoolCatalog(input, { ...signedIn, readPool: () => null })).toEqual(input);
  });

  // 测试价值
  // - 生产入口与可观察结果：publishSubscriptionPoolProviders 发布已创建的订阅供应商时，多账号池若仍留着
  //   单账号时期自动生成的 "OpenAI · sub1@huang.co"，投影为干净品牌名 "OpenAI"；单账号与自定义名保持不变。
  // - Bug／规则依据：docs/product-rules/subscription-account-pools.md（2026-12-05 命名规则）。
  // - 现有覆盖缺口：此前只测模型投影，未测 publishSubscriptionPoolProviders 的多账号名称清洗。
  // - 最小失败输入：created provider name="OpenAI · sub1@huang.co" 且 accountCount=2。
  // - tier：unit（纯函数端口测试）。
  it('publishes multi-account created providers with clean brand names while keeping single-account and custom names', async () => {
    let published: readonly { id: string; kind: string; name: string }[] = [];
    publishSubscriptionPoolProviders({
      readCreatedSubscriptionProvidersIfReadable: () => ({
        'openai-sub-multi001': { kind: 'openai', name: 'OpenAI · sub1@huang.co', account: 'a1' },
        'anthropic-sub-multi2': { kind: 'anthropic', name: 'Claude · alice-workspace', account: 'a4' },
        'openai-sub-single01': { kind: 'openai', name: 'OpenAI · only@huang.co', account: 'a2' },
        'openai-sub-custom01': { kind: 'openai', name: '工作池', account: 'a3' },
      }),
      setSubscriptionPoolProviders: (entries) => { published = entries; },
      poolMembership: (_kind, id) => (
        id === 'openai-sub-single01'
          ? { count: 1, identities: ['only@huang.co'] }
          : id === 'anthropic-sub-multi2'
            ? { count: 2, identities: ['alice-workspace', 'bob@example.com'] }
            : { count: 2, identities: ['sub1@huang.co', 'dashhuang@gmail.com'] }
      ),
      log: { warn: () => undefined },
    });
    expect(published).toEqual([
      { id: 'openai-sub-multi001', kind: 'openai', name: 'OpenAI' },
      { id: 'anthropic-sub-multi2', kind: 'anthropic', name: 'Claude' },
      { id: 'openai-sub-single01', kind: 'openai', name: 'OpenAI · only@huang.co' },
      { id: 'openai-sub-custom01', kind: 'openai', name: '工作池' },
    ]);

    // Also verify createProviderService normalizes legacy multi-account pools AFTER projectProvider attaches keys.
    const baseOpenAi = BUNDLED_CATALOG.providers.find(provider => provider.id === 'openai')!;
    const legacyMulti = { ...baseOpenAi, id: 'openai-legacy-1', name: 'OpenAI · sub1@huang.co', source: 'user' as const };
    const service = createProviderService({
      getCatalog: () => ({ ...BUNDLED_CATALOG, providers: [legacyMulti] }),
      connection: { xd: () => false, anthropic: () => false, openai: () => false, xai: () => false },
      codexAccountConnected: () => true,
      projectProvider: (provider) => ({
        ...provider,
        subscriptionAccountPool: 'openai',
        subscriptionAccountKeys: ['k1', 'k2'],
      }),
    });
    const projected = await service.listProviders({ snapshotOnly: true });
    expect(projected.find((p) => p.id === 'openai-legacy-1')?.name).toBe('OpenAI');
  });
});
