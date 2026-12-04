import { describe, it, expect, vi } from 'vitest';

import { BUNDLED_CATALOG, buildUserProvider, connectedProvidersForAgent, providerMediaField, remoteInvocationModels, type ModelDisableOverrides } from '@cindy/model-providers';

import { checkModelRoute } from '../model-route-guard.js';
import { createProviderService, type ConnectionReadOptions } from '../provider-service.js';
import { projectSubscriptionPoolCatalog } from '../subscriptionPoolCatalog.js';
import { cindyAiAccountName, cindyAiAccountLogoKind } from '../../../shared/cindyAiPresentation.js';
import { organizationProviderLogoKind } from '../../organizationProviderLogo.js';
import type { XdOrgIdentity } from '../../../shared/xdOrg.js';

/** 注入内置 bundled 目录作为「当前生效目录」(桌面端真实注入的是 active-catalog 的 getActiveCatalog)。 */
const bundledCatalog = () => BUNDLED_CATALOG;

describe('createProviderService', () => {
  // G7, unit: picker preflight used to join upstream discovery even on read-only
  // calls. Existing snapshot tests omitted the picker. A pending refresh must leave
  // the current model visible, including when a caller supplies a discovery hint.
  it('returns the read-only picker snapshot without joining its pending pool refresh', async () => {
    let release!: () => void;
    const upstream = new Promise<void>(resolve => { release = resolve; });
    const service = createProviderService({
      getCatalog: bundledCatalog,
      refreshPickerPools: () => upstream,
      connection: { xd: () => true, anthropic: () => false, openai: () => true, xai: () => false },
    });
    let rows: Awaited<ReturnType<typeof service.listProviders>> | undefined;
    const read = service.listProviders({ allowSideEffects: false, waitForDiscovery: true,
      picker: { scope: 'available' } }).then(value => { rows = value; });
    try {
      await vi.waitFor(() => expect(rows?.find(p => p.id === 'openai')?.connected).toBe(true));
    } finally {
      release();
      await read;
    }
  });
  // Unit, #10223: successful catalog transport does not mean every native read
  // succeeded. Model discovery can fail with authentication still connected;
  // explicit failure evidence, rather than connection state, drives recovery.
  it.each([
    { connected: false, unavailable: true, expected: true },
    { connected: false, unavailable: false, expected: undefined },
    { connected: true, unavailable: true, expected: true },
    { connected: true, unavailable: false, expected: undefined },
  ])('projects native read evidence (connected=$connected, unavailable=$unavailable)', async ({ connected, unavailable, expected }) => {
    const svc = createProviderService({
      getCatalog: bundledCatalog,
      connection: { xd: () => false, anthropic: () => false, openai: () => connected, xai: () => false },
      subscriptionReadUnavailable: id => id === 'openai' && unavailable,
    });
    const providers = await svc.listProviders();
    expect(providers.find(p => p.id === 'openai')?.subscriptionReadUnavailable).toBe(expected);
    expect(providers.find(p => p.id === 'anthropic')).not.toHaveProperty('subscriptionReadUnavailable');
  });

  // Unit: the real list projection must brand only XD's exact enterprise provider,
  // including mixed Auto/concrete model lists, and re-read membership after account changes.
  it('projects enterprise branding from current membership without applying local display preferences', async () => {
    let user: XdOrgIdentity | null = { membershipKind: 'org', orgSlug: 'xd', orgName: 'XD' };
    const model = { id: 'byok-openai-codex/gpt-6.1-terra', name: 'Terra', contextWindow: 200000, efforts: [], defaultEffort: null };
    const provider = { id: 'byok-test', name: 'Enterprise Codex', source: 'organization' as const,
      auth: { method: 'none' as const }, agents: ['codex' as const, 'pi' as const], routing: {},
      models: { codex: [{ ...model, id: 'auto/group' }], pi: [model] } };
    const svc = createProviderService({
      getCatalog: () => ({ version: 'test', providers: [provider,
        { ...provider, id: 'byok-other', models: { codex: [{ ...model, id: 'byok-other/gpt' }] } },
        { ...provider, id: 'user-test', source: 'user' as const },
      ] }),
      connection: { xd: () => false, anthropic: () => false, openai: () => false, xai: () => false },
      getOrganizationProviderLogoKind: p => organizationProviderLogoKind(p, user),
      getProviderConnectionIcons: () => ({ 'byok-test': 'personal', 'user-test': 'work' }),
      getProviderPresentation: () => ({ name: 'Stale local name', removed: true, logoKind: 'xd' }),
    });
    const read = () => svc.listProviders({ snapshotOnly: true });
    const xd = await read();
    expect(xd[0]).toMatchObject({ name: 'Enterprise Codex', logoKind: 'openai-spectrum' });
    expect(xd[0].removed).not.toBe(true);
    expect(xd.slice(1).map(p => p.logoKind)).toEqual([undefined, 'work']);
    user = { membershipKind: 'org', orgSlug: 'other', orgName: 'XD' };
    expect((await read())[0].logoKind).toBeUndefined();
    user = null;
    expect((await read())[0].logoKind).toBeUndefined();
    user = { membershipKind: 'org', orgSlug: 'xd', orgName: 'Renamed' };
    expect((await read())[0].logoKind).toBe('openai-spectrum');
  });

  // #9501, unit: existing view tests never supply advanced-settings budgets.
  // One exact route with a 1M override must retain the 200k settings default,
  // expose 1M to Remote Agent selection, and follow defaults again after reset.
  it('projects live owner budgets by exact route without replacing settings defaults', async () => {
    const model = { id: 'claude-opus-5-5[1m]', name: 'Opus', contextWindow: 200_000, efforts: [], defaultEffort: null };
    const provider = { id: 'custom', name: 'Custom', source: 'user' as const, auth: { method: 'none' as const },
      agents: ['claude-code', 'codex'] as const, routing: {
        'claude-code': { upstream: 'https://fake.invalid', authStrategy: 'none' as const },
        codex: { upstream: 'https://fake.invalid', authStrategy: 'none' as const },
      },
      models: { 'claude-code': [model, { ...model, id: 'claude-opus-5-5' }], codex: [model] } };
    const catalog = { version: 'test', providers: [
      { ...provider, agents: [...provider.agents] }, { ...provider, id: 'other', agents: [...provider.agents] },
    ] };
    let limits: Record<string, number> = {};
    const svc = createProviderService({ getCatalog: () => catalog, getModelContextLimits: () => limits,
      connection: { xd: () => false, anthropic: () => false, openai: () => false, xai: () => false } });
    const before = await svc.listProviders();
    limits = { 'claude-code:custom:claude-opus-5-5[1m]': 1_000_000 };
    const views = await svc.listProviders();
    expect(views[0].models['claude-code']![0]).toMatchObject({ contextWindow: 200_000, contextWindowOverride: 1_000_000 });
    expect(remoteInvocationModels(views[0]).models['claude-code']![0].contextWindow).toBe(1_000_000);
    expect(views[0].models.codex).toEqual(before[0].models.codex);
    expect(views[0].models['claude-code']![1]).toEqual(before[0].models['claude-code']![1]);
    expect(views[1]).toEqual(before[1]);
    expect(model.contextWindow).toBe(200_000);
    limits = {};
    expect(await svc.listProviders()).toEqual(before);
    model.contextWindow = 300_000;
    expect(remoteInvocationModels((await svc.listProviders())[0]).models['claude-code']![0].contextWindow).toBe(300_000);
  });
  it('projects the live membership name without changing routes, models or custom names', async () => {
    let user: XdOrgIdentity | null = { membershipKind: 'personal', orgName: null, orgSlug: null };
    const labels: Record<string, string> = {
      'settings.providers.xd.title': 'Cindy AI',
      'settings.providers.xd.personal': '个人',
      'settings.providers.xd.xdOrganization': '心动',
      'settings.providers.xd.organization': '企业',
    };
    const svc = createProviderService({
      getCatalog: bundledCatalog,
      connection: { xd: () => true, anthropic: () => false, openai: () => false, xai: () => false },
      getProviderPresentation: (id) => id === 'xd' ? { name: cindyAiAccountName(user, key => labels[key]!), logoKind: cindyAiAccountLogoKind(user) } : {},
    });
    const read = async () => (await svc.listProviders({ snapshotOnly: true })).find(p => p.id === 'xd')!;
    const personal = await read();
    expect(personal.name).toBe('Cindy AI · 个人');
    expect(personal.logoKind).toBe('cindy');
    user = { membershipKind: 'org', orgSlug: 'xd', orgName: '心动网络' };
    const xd = await read();
    expect(xd).toEqual({ ...personal, name: 'Cindy AI · 心动', logoKind: 'xd' });
    user = { membershipKind: 'org', orgSlug: 'other', orgName: ' Example Studio ' };
    expect((await read()).name).toBe('Cindy AI · Example Studio');
    expect((await read()).logoKind).toBe('cindy');
    user = { membershipKind: 'org', orgSlug: null, orgName: '心动网络' };
    expect((await read()).name).toBe('Cindy AI · 心动');
    expect((await read()).logoKind).toBe('xd');
    user = { membershipKind: 'org', orgSlug: 'other', orgName: '心动网络' };
    expect((await read()).name).toBe('Cindy AI · 心动网络');
    expect((await read()).logoKind).toBe('cindy');
    user = { membershipKind: 'org', orgSlug: null, orgName: null };
    expect((await read()).name).toBe('Cindy AI · 企业');
    user = null;
    expect((await read()).name).toBe('Cindy AI');
    expect((await read()).logoKind).toBe('cindy');
    expect(BUNDLED_CATALOG.providers.find(p => p.id === 'xd')?.name).toBe('XD Gateway');
  });
  // Unit: cold-pool recovery still needs live discovery, but neither routing mode
  // should wait for account display data. Default UI reads retain it.
  it.each([true, false])('omits account presentation with snapshotOnly=%s without weakening connection options', async snapshotOnly => {
    const read = vi.fn((_options: ConnectionReadOptions) => true);
    const account = vi.fn(async () => ({ source: 'unknown' as const }));
    const svc = createProviderService({
      getCatalog: bundledCatalog,
      connection: { xd: read, anthropic: read, openai: read, xai: read },
      openAiAccountInfo: account,
      subscriptionAccountInfo: account,
    });
    await svc.listProviders({ allowSideEffects: true, snapshotOnly, includeAccountPresentation: false });
    expect(read).toHaveBeenCalledTimes(4);
    for (const [options] of read.mock.calls) {
      expect(options).toMatchObject({ allowSideEffects: !snapshotOnly, snapshotOnly });
    }
    expect(account).not.toHaveBeenCalled();
    await svc.listProviders();
    expect(account).toHaveBeenCalled();
  });
  it('uses managed provider configuration names instead of stale presentation overrides', async () => {
    const provider = buildUserProvider({
      id: 'cindy-local-ollama', name: 'Ollama', auth: { method: 'none' },
      runtimes: { codex: { baseUrl: 'http://localhost:11434/v1', models: [] } },
    }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const svc = createProviderService({
      getCatalog: () => ({ ...BUNDLED_CATALOG, providers: [provider] }),
      connection: { xd: () => false, anthropic: () => false, openai: () => false, xai: () => false },
      getProviderPresentation: () => ({ name: 'Deleted name', removed: true }),
    });
    expect((await svc.listProviders())[0]).toMatchObject({ id: 'cindy-local-ollama', name: 'Ollama' });
  });
  it('keeps authenticated accounts visible despite a stale removal preference', async () => {
    let connected = true;
    const svc = createProviderService({
      getCatalog: bundledCatalog,
      connection: { xd: () => false, anthropic: () => connected, openai: () => connected, xai: () => false },
      getProviderPresentation: (id) => ({ name: `My ${id}`, removed: true }),
    });
    for (const id of ['openai', 'anthropic']) {
      expect((await svc.listProviders()).find(p => p.id === id)).toMatchObject({ id, name: `My ${id}`, connected: true, removed: false });
    }
    connected = false;
    for (const id of ['openai', 'anthropic']) {
      expect((await svc.listProviders()).find(p => p.id === id)).toMatchObject({ connected: false, removed: true });
    }
  });
  it('applies local presentation without changing provider identity or catalog', async () => {
    const svc = createProviderService({
      getCatalog: bundledCatalog,
      connection: { xd: () => false, anthropic: () => false, openai: () => false, xai: () => false },
      getProviderPresentation: (id) => id === 'openai' ? { name: 'Personal OpenAI', removed: true } : {},
    });
    const providers = await svc.listProviders();
    expect(providers.find((p) => p.id === 'openai')).toMatchObject({ id: 'openai', name: 'Personal OpenAI', removed: true });
    expect(providers.find((p) => p.id === 'anthropic')?.removed).toBeUndefined();
    expect(providers.map((p) => p.id)).toEqual(BUNDLED_CATALOG.providers.map((p) => p.id));
  });

  it('keeps media readiness separate from subscription authorization and scopes it by provider', async () => {
    let media = [{ providerId: 'openai', id: 'gpt-image-2' }];
    const svc = createProviderService({
      getCatalog: bundledCatalog,
      connection: { xd: () => false, anthropic: () => false, openai: () => false, xai: () => false },
      getAvailableMediaModels: () => media,
    });
    const providers = await svc.listProviders();
    expect(providers.find((p) => p.id === 'openai')).toMatchObject({ connected: false, availableMediaModelIds: ['gpt-image-2'] });
    expect(providers.find((p) => p.id === 'xd')?.availableMediaModelIds).toEqual([]);
    media = [];
    expect((await svc.listProviders()).find((p) => p.id === 'openai')?.availableMediaModelIds).toEqual([]);
  });

  it('keeps guest provider configuration available when optional media discovery fails', async () => {
    let failed = true;
    const svc = createProviderService({
      getCatalog: bundledCatalog,
      connection: { xd: () => false, anthropic: () => false, openai: () => false, xai: () => false },
      getAvailableMediaModels: () => {
        if (failed) throw new Error('art: proxy.baseUrl is required');
        return [{ providerId: 'openai', id: 'gpt-image-2' }];
      },
    });
    const providers = await svc.listProviders();
    expect(providers.map((provider) => provider.id)).toEqual(BUNDLED_CATALOG.providers.map((provider) => provider.id));
    expect(providers.every((provider) => !provider.connected)).toBe(true);
    expect(providers.every((provider) => provider.availableMediaModelIds?.length === 0)).toBe(true);
    failed = false;
    expect((await svc.listProviders()).find((provider) => provider.id === 'openai')?.availableMediaModelIds).toEqual(['gpt-image-2']);
  });

  it.each([
    'image_generation', 'video_generation', 'audio_generation', 'audio_speech',
    'audio_transcription', 'realtime', 'embedding',
  ])('keeps custom %s manageable without a Gateway provider or media discovery', async (mode) => {
    const provider = buildUserProvider({
      id: 'private-media', name: 'Private media', auth: { method: 'none' },
      runtimes: { codex: { baseUrl: 'https://private.example/v1',
        models: [{ id: 'private-model', name: 'Private model', mode }] } },
    }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const svc = createProviderService({
      getCatalog: () => ({ ...BUNDLED_CATALOG, providers: [provider] }),
      connection: { xd: () => false, anthropic: () => false, openai: () => false, xai: () => false },
      getAvailableMediaModels: () => { throw new Error('Gateway is not configured'); },
    });
    const result = await svc.listProviders();
    expect(result.map((p) => p.id)).toEqual(['private-media']);
    expect(result[0][providerMediaField(mode)!]).toEqual([
      expect.objectContaining({ id: 'private-model', name: 'Private model', mode }),
    ]);
    expect(result[0].models.codex).toEqual([
      expect.objectContaining({ id: 'private-model', mode }),
    ]);
    expect(result[0].availableMediaModelIds).toEqual([]);
  });

  // Unit: the mobile picker paid one credential read per suspended connection before filtering.
  // The full management view and a task explicitly bound to an old model have distinct contracts.
  it('checks only included credentials and retains only the requested model of a suspended source', async () => {
    const providers = ['on', 'off', 'other'].map(id => buildUserProvider({
      id, name: id, runtimes: { codex: { baseUrl: 'https://provider.invalid/v1', models: [
        { id: 'current', name: 'Current' }, { id: 'sibling', name: 'Sibling' },
      ] } },
    }, { modelRegistry: BUNDLED_CATALOG.modelRegistry }));
    const reads: string[] = [];
    const builtin = vi.fn(() => false);
    const media = vi.fn(() => []);
    const svc = createProviderService({
      getCatalog: () => ({ ...BUNDLED_CATALOG, providers }),
      getModelAccess: () => ({ disabledProviders: { off: true, other: true } }),
      connection: { xd: builtin, anthropic: builtin, openai: builtin, xai: builtin },
      customApiKeyConnected: p => { reads.push(p.id); return true; }, getAvailableMediaModels: media,
    });
    const describe = vi.fn();
    const active = await svc.listProviders({ picker: { scope: 'available', describe } });
    expect(active.map(p => p.id)).toEqual(['on']);
    expect(reads.splice(0)).toEqual(['on']);
    expect(describe).toHaveBeenCalledWith(['on', 'off', 'other'], ['off', 'other']);
    const bound = await svc.listProviders({ picker: { scope: { agent: 'codex', providerId: 'off', modelId: 'current' } } });
    expect(bound).toHaveLength(1);
    expect(bound[0]).toMatchObject({ id: 'off', connected: true, suspended: true });
    expect(bound[0].models.codex?.map(m => m.id)).toEqual(['current']);
    expect(reads.splice(0)).toEqual(['off']);
    const removed = { agent: 'codex' as const, providerId: 'off', modelId: 'no-longer-discovered' };
    expect(await svc.listProviders({ picker: { scope: removed, describe } })).toEqual([]);
    expect(describe).toHaveBeenLastCalledWith([], ['off']);
    expect(reads).toEqual([]);
    expect(builtin).not.toHaveBeenCalled();
    expect(media).not.toHaveBeenCalled();
    expect((await svc.listProviders()).map(p => p.id)).toEqual(['on', 'off', 'other']);
    expect(reads).toEqual(['on', 'off', 'other']);
  });

  // PR #11693, unit: implicit legacy routes can need a model from a cold account pool.
  // The explicit-source picker test starts with model membership already populated.
  it.each(['openai', 'team-pool', 'imported-codex'])('restores an implicit model from the cold suspended pool %s', async id => {
    const openai = BUNDLED_CATALOG.providers.find(p => p.id === 'openai')!;
    const anthropic = BUNDLED_CATALOG.providers.find(p => p.id === 'anthropic')!;
    const pool = { ...openai, id,
      ...(id === 'team-pool' ? { subscriptionPool: 'openai' as const } : {}),
      ...(id === 'imported-codex' ? { auth: { ...openai.auth, native: 'codex' as const } } : {}),
    };
    const model = { ...openai.models.codex![0], id: 'discovered-only' };
    const unrelated = buildUserProvider({ id: 'other', name: 'Other', runtimes: {
      codex: { baseUrl: 'https://other.invalid/v1', models: [{ id: 'other-model', name: 'Other model' }] },
    } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const catalog = { ...BUNDLED_CATALOG, providers: [pool, unrelated, anthropic] };
    let discovered = false;
    const refreshes: string[][] = [];
    const otherConnection = vi.fn(() => true);
    const svc = createProviderService({
      getCatalog: () => catalog,
      getModelAccess: () => ({ disabledProviders: { [id]: true, other: true, anthropic: true } }),
      refreshPickerPools: async providers => {
        refreshes.push(providers.map(p => p.id));
        discovered = providers.some(p => p.id === id);
      },
      projectCatalog: (base, routing, include) => projectSubscriptionPoolCatalog(base, {
        readPool: () => ({ strategy: 'order', accounts: [], legacyCodexAccounts: { 'imported-codex': 'account' } }),
        codexAccountState: () => ({ authenticated: false }), readMergedProviderAccount: () => undefined,
        accountProviderId: () => 'openai', readProviderBoundAccountIds: () => new Set(),
        readSubscriptionPoolCodexModels: () => discovered ? [model, { ...model, id: 'sibling' }] : [],
        getActiveCatalogWithCodexModels: models => ({ ...base, providers: [{ ...openai, models: { codex: [...models] } }] }),
        readSubscriptionPoolClaudeModels: () => null, getActiveCatalogWithClaudeModels: () => base,
      }, routing, include),
      connection: { openai: () => discovered, xd: otherConnection, anthropic: otherConnection, xai: otherConnection },
      subscriptionPoolConnected: () => discovered, codexAccountConnected: () => discovered,
      customApiKeyConnected: otherConnection,
    });
    expect(await svc.listProviders({ picker: { scope: 'available' } })).toEqual([]);
    expect(refreshes.splice(0).flat()).toEqual([]);
    const views = await svc.listProviders({ picker: { scope: { agent: 'codex', providerId: null, modelId: model.id } } });
    expect(views).toMatchObject([{ id, connected: true, suspended: true, models: { codex: [{ id: model.id }] } }]);
    expect(refreshes).toEqual([[id]]);
    expect(otherConnection).not.toHaveBeenCalled();
  });

  it('preserves Auto membership for a suspended Cindy source without checking its login', async () => {
    const xd = BUNDLED_CATALOG.providers.find(p => p.id === 'xd')!;
    const sample = xd.models.codex![0];
    const providers = [{ ...xd, models: { codex: [{ ...sample, id: 'auto/team' }, { ...sample, id: 'chat' }] } }];
    const read = vi.fn(() => true);
    const svc = createProviderService({
      getCatalog: () => ({ ...BUNDLED_CATALOG, providers }),
      getModelAccess: () => ({ disabledProviders: { xd: true } }),
      connection: { xd: read, anthropic: read, openai: read, xai: read },
    });
    const [identity] = await svc.listProviders({ picker: { scope: 'available' } });
    expect(identity).toMatchObject({ id: 'xd', suspended: true, routing: {} });
    expect(identity.models.codex?.map(m => m.id)).toEqual(['auto/team']);
    expect(read).not.toHaveBeenCalled();
  });

  it('lists providers with injected connection state', async () => {
    const svc = createProviderService({
      getCatalog: bundledCatalog,
      connection: { xd: () => true, anthropic: () => false, openai: () => false, xai: () => false },
    });
    const providers = await svc.listProviders();
    const byId = Object.fromEntries(providers.map((p) => [p.id, p.connected]));
    // gemini(内置 API-key 供应商)未注入 builtinApiKeyConnected ⇒ 缺省未连接。
    expect(byId).toEqual({ anthropic: false, openai: false, xai: false, xd: true, gemini: false });
  });

  it('builtin API-key provider connection follows builtinApiKeyConnected (2026-07 图像多来源)', async () => {
    const svc = createProviderService({
      getCatalog: bundledCatalog,
      connection: { xd: () => false, anthropic: () => false, openai: () => false, xai: () => false },
      builtinApiKeyConnected: (id) => id === 'gemini',
    });
    const providers = await svc.listProviders();
    expect(providers.find((p) => p.id === 'gemini')?.connected).toBe(true);
  });

  it('reflects live connection changes (catalog read fresh each call)', async () => {
    let xdConnected = false;
    const getCatalog = vi.fn(bundledCatalog);
    const svc = createProviderService({
      getCatalog,
      connection: { xd: () => xdConnected, anthropic: () => false, openai: () => false, xai: () => false },
    });

    expect((await svc.listProviders()).find((p) => p.id === 'xd')!.connected).toBe(false);
    xdConnected = true;
    expect((await svc.listProviders()).find((p) => p.id === 'xd')!.connected).toBe(true);
    // 目录每次现读(active-catalog 已持有进程级单例,零额外 IO);连接态实时反映。
    expect(getCatalog).toHaveBeenCalledTimes(2);
  });

  it('accepts an internal full-catalog override for route-guard capability rejection', async () => {
    const xd = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'xd')!;
    const agent = xd.agents[0]!;
    const capabilityModel = {
      ...xd.models[agent]![0]!,
      id: 'route-only-image',
      name: 'Route-only image',
      group: 'image',
    };
    const fullCatalog = {
      ...BUNDLED_CATALOG,
      providers: BUNDLED_CATALOG.providers.map((provider) =>
        provider.id === 'xd'
          ? {
              ...provider,
              models: {
                ...provider.models,
                [agent]: [...(provider.models[agent] ?? []), capabilityModel],
              },
            }
          : provider,
      ),
    };
    const selectable = {
      ...fullCatalog,
      providers: fullCatalog.providers.map((provider) =>
        provider.id === 'xd'
          ? {
              ...provider,
              models: Object.fromEntries(
                Object.entries(provider.models).map(([agent, models]) => [
                  agent,
                  models.filter((model) => model.id !== capabilityModel.id),
                ]),
              ),
            }
          : provider,
      ),
    };
    const svc = createProviderService({
      getCatalog: () => selectable,
      connection: { xd: () => true, anthropic: () => false, openai: () => false, xai: () => false },
    });

    const selectableXd = (await svc.listProviders()).find((provider) => provider.id === 'xd');
    const routingXd = (
      await svc.listProviders({ catalog: fullCatalog })
    ).find((provider) => provider.id === 'xd');

    expect(
      Object.values(selectableXd?.models ?? {}).flat().some((model) => model.id === capabilityModel.id),
    ).toBe(false);
    expect(
      Object.values(routingXd?.models ?? {}).flat().some((model) => model.id === capabilityModel.id),
    ).toBe(true);
    expect(checkModelRoute(await svc.listProviders({ catalog: fullCatalog }), agent, capabilityModel.id, 'xd'))
      .toEqual({ kind: 'reject', reason: 'capability-model' });
  });

  it('reads a lazy full-catalog override after async connection side effects settle', async () => {
    const anthropic = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'anthropic')!;
    const modelSeed = BUNDLED_CATALOG.providers
      .find((provider) => provider.id === 'xd')!
      .models['claude-code']![0]!;
    const discoveredModel = {
      ...modelSeed,
      id: 'claude-first-fire',
      name: 'Claude First Fire',
    };
    const freshFullCatalog = {
      ...BUNDLED_CATALOG,
      providers: BUNDLED_CATALOG.providers.map((provider) =>
        provider.id === 'anthropic'
          ? {
              ...provider,
              models: {
                ...provider.models,
                'claude-code': [discoveredModel],
              },
            }
          : provider,
      ),
    };
    let releaseConnection!: () => void;
    const connectionGate = new Promise<void>((resolve) => { releaseConnection = resolve; });
    const getFullCatalog = vi.fn(() => freshFullCatalog);
    const svc = createProviderService({
      // Desktop's default catalog is the user-selectable projection; policy callers need
      // a lazy full-catalog override without capturing a pre-claim snapshot.
      getCatalog: bundledCatalog,
      connection: {
        xd: () => false,
        anthropic: async () => {
          await connectionGate;
          return true;
        },
        openai: () => false,
        xai: () => false,
      },
    });

    const providersPromise = svc.listProviders({ getCatalog: getFullCatalog });
    expect(getFullCatalog).not.toHaveBeenCalled();
    releaseConnection();

    const provider = (await providersPromise).find(({ id }) => id === anthropic.id);
    expect(getFullCatalog).toHaveBeenCalledTimes(1);
    expect(provider?.models['claude-code']).toEqual([discoveredModel]);
  });

  // Unit regression: imported account members must pass through the same access
  // overrides as raw members. Existing override tests had no catalog projection.
  it('applies model disable overrides to projected account membership', async () => {
    const openai = BUNDLED_CATALOG.providers.find(provider => provider.id === 'openai')!;
    const model = { id: 'pool-model', name: 'Pool model', contextWindow: 200_000,
      efforts: [], defaultEffort: null };
    const catalog = { ...BUNDLED_CATALOG, providers: [{ ...openai, models: { codex: [] } }] };
    let disabled = true;
    const svc = createProviderService({
      getCatalog: () => catalog,
      projectCatalog: source => ({ ...source, providers: source.providers.map(provider => ({
        ...provider, models: { codex: [model] },
      })) }),
      connection: { xd: () => false, anthropic: () => false, openai: () => true, xai: () => false },
      getModelAccess: (): ModelDisableOverrides => ({ disabledModels: disabled ? { 'openai:pool-model': true } : {} }),
    });
    expect(checkModelRoute(await svc.listProviders({ catalog }), 'codex', model.id, 'openai'))
      .toEqual({ kind: 'reject', reason: 'explicit-source-disabled' });
    disabled = false;
    expect(checkModelRoute(await svc.listProviders({ getCatalog: () => catalog }), 'codex', model.id, 'openai'))
      .toEqual({ kind: 'pass' });
    expect(catalog.providers[0].models.codex).toEqual([]);
  });

  it('supports async connection readers (codex oauth)', async () => {
    const svc = createProviderService({
      getCatalog: bundledCatalog,
      connection: {
        xd: () => false,
        anthropic: () => false,
        openai: async () => true,
        xai: () => false,
      },
    });
    const openai = (await svc.listProviders()).find((p) => p.id === 'openai')!;
    expect(openai.connected).toBe(true);
  });

  it('treats catalog no-auth providers as connected without credentials', async () => {
    const noAuthProvider = {
      ...BUNDLED_CATALOG.providers[0],
      id: 'local-no-auth',
      name: 'Local no-auth',
      auth: { method: 'none' as const },
    };
    const svc = createProviderService({
      getCatalog: () => ({
        version: 'no-auth-test',
        providers: [...BUNDLED_CATALOG.providers, noAuthProvider],
      }),
      connection: {
        xd: () => false,
        anthropic: () => false,
        openai: () => false,
        xai: () => false,
      },
    });

    expect(
      (await svc.listProviders()).find((provider) => provider.id === noAuthProvider.id)?.connected,
    ).toBe(true);
  });

  it('keeps a disabled legacy no-auth provider disconnected', async () => {
    const base = BUNDLED_CATALOG.providers[0];
    const disabledProvider = {
      ...base,
      id: 'legacy-remote-no-auth',
      name: 'Legacy remote no-auth',
      auth: { method: 'none' as const },
      routing: Object.fromEntries(
        Object.entries(base.routing).map(([agent, routing]) => [
          agent,
          routing ? { ...routing, disabled: true } : routing,
        ]),
      ),
    };
    const svc = createProviderService({
      getCatalog: () => ({
        version: 'disabled-no-auth-test',
        providers: [disabledProvider],
      }),
      connection: {
        xd: () => false,
        anthropic: () => false,
        openai: () => false,
        xai: () => false,
      },
    });

    expect((await svc.listProviders())[0]?.connected).toBe(false);
  });

  it('keeps a no-auth provider disconnected when its declared runtime has no routing descriptor', async () => {
    const base = BUNDLED_CATALOG.providers[0];
    const missingRouteProvider = {
      ...base,
      id: 'missing-route-no-auth',
      name: 'Missing route no-auth',
      auth: { method: 'none' as const },
      routing: {},
    };
    const svc = createProviderService({
      getCatalog: () => ({ version: 'missing-route-no-auth-test', providers: [missingRouteProvider] }),
      connection: {
        xd: () => false,
        anthropic: () => false,
        openai: () => false,
        xai: () => false,
      },
    });

    const providers = await svc.listProviders();
    expect(providers[0]?.connected).toBe(false);
    expect(connectedProvidersForAgent(providers, base.agents[0]!)).toHaveLength(0);
  });

  it('does not promote a disabled runtime when another runtime keeps a no-auth provider connected', async () => {
    const base = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'xd')!;
    const mixedProvider = {
      ...base,
      id: 'mixed-local-no-auth',
      name: 'Mixed local no-auth',
      auth: { method: 'none' as const },
      routing: {
        ...base.routing,
        codex: { ...base.routing.codex!, disabled: true },
      },
    };
    const svc = createProviderService({
      getCatalog: () => ({ version: 'mixed-runtime-test', providers: [mixedProvider] }),
      connection: {
        xd: () => false,
        anthropic: () => false,
        openai: () => false,
        xai: () => false,
      },
    });

    const providers = await svc.listProviders();
    expect(providers[0]?.connected).toBe(true);
    expect(connectedProvidersForAgent(providers, 'claude-code')).toHaveLength(1);
    expect(connectedProvidersForAgent(providers, 'codex')).toHaveLength(0);
  });
});


describe('alias exact-route overrides in provider snapshots', () => {
  it('rechecks custom budget/price state on each snapshot and keeps original members', async () => {
    const provider = buildUserProvider({ id: 'alias-test', name: 'Alias', runtimes: {
      codex: { baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-chat', models: [
        { id: 'deepseek-flash', name: 'Flash' }, { id: 'deepseek-v4-flash', name: 'Legacy' },
      ] },
    } });
    provider.models.codex!.forEach((m) => { m.selectionAliasKey = 'deepseek-flash'; });
    let customized = false;
    const check = vi.fn((_pid: string, _agent: string, id: string) => customized && id === 'deepseek-v4-flash');
    const svc = createProviderService({ getCatalog: () => ({ ...BUNDLED_CATALOG, providers: [provider] }),
      connection: { xd: () => false, anthropic: () => false, openai: () => false, xai: () => false },
      customApiKeyConnected: () => true, hasModelAliasOverride: check });
    expect((await svc.listProviders())[0].models.codex!.every((m) => m.selectionAliasKey)).toBe(true);
    customized = true;
    const rows = (await svc.listProviders())[0].models.codex!;
    expect(rows.map((m) => m.id)).toEqual(['deepseek-flash', 'deepseek-v4-flash']);
    expect(rows.every((m) => !m.selectionAliasKey)).toBe(true);
    expect(provider.models.codex!.every((m) => m.selectionAliasKey)).toBe(true);
    customized = false;
    expect((await svc.listProviders())[0].models.codex!.every((m) => m.selectionAliasKey)).toBe(true);
  });
});
