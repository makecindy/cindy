import type { CompanionModelRoute, ModelRoute } from '@cindy/maker-shared/model-route';
import type { ProviderView } from '@cindy/model-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  changeAppDefaultModel,
  configureAppDefaultModelLocations,
  configureAppDefaultModelSelection,
  configureTaskModelGroupPreview,
  inspectAppDefaultModel,
  inspectTeammateModelChoices,
  validateTaskModel,
  resolveAvailableTaskModels,
  resolveTaskModelSelection,
} from '../appDefaultModelControl';
import { setNewMakerDraftCache, syncNewMakerDraftCache } from '../../maker-host/newMakerDefaultsCache';

const host = vi.hoisted(() => ({ owner: 'owner:1', enabled: true, connected: true, agents: ['codex'],
  enableSecond: false, visibilityOverride: undefined as undefined | ((a: string, p: string, m: string) => boolean | undefined),
  providers: vi.fn(), remote: vi.fn(), remoteProviders: vi.fn(), remotePlugin: vi.fn(), pluginEngines: vi.fn((): unknown[] => []),
  modelGroups: vi.fn(() => ({ routes: [] as unknown[] })) }));
vi.mock('../../model-groups/store.js', () => ({
  readModelGroupsConfig: () => host.modelGroups(),
  readModelGroupsConfigForSelected: () => host.modelGroups(),
}));
vi.mock('../pluginEnginesIpc.js', () => ({
  listPluginEngineViews: () => [],
  listPluginEngineViewsForAdmission: async () => host.pluginEngines(),
}));
vi.mock('../../remote-agent/controller/deviceCatalog.desktop.js', () => ({
  readRemoteProviderRoute: host.remote,
  readRemoteVisibleProviders: host.remoteProviders,
  readRemotePluginEngines: host.remotePlugin,
}));
vi.mock('../../maker-host/index.js', () => ({ getMakerIfReady: () => ({ listAvailableAgents: () => host.agents }) }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders: host.providers }),
}));
vi.mock('../../maker-host/model-visibility-mirror.js', () => ({
  waitForModelVisibilityMirror: async () => {},
  getModelVisibilityOverride: (a: string, p: string, model: string) =>
    host.visibilityOverride ? host.visibilityOverride(a, p, model) : (host.enabled && (model === 'luna' || (model === 'sol' && host.enableSecond))),
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => host.owner, isAppSessionBoundaryPending: () => false,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
}));
const route = { harness: 'codex' as const, providerId: 'openai', model: 'luna', effort: 'medium', fastMode: false };
const mirror = (selectedRoute: CompanionModelRoute = route, requestId?: string) => setNewMakerDraftCache(
  selectedRoute.harness === 'acp' && selectedRoute.providerId
    ? {
        selectedRoute: route,
        selectedPluginEngine: {
          providerId: selectedRoute.providerId,
          modelId: selectedRoute.model,
          ...(selectedRoute.effort ? { effort: selectedRoute.effort as 'high' } : {}),
          ...(selectedRoute.agentDeviceId ? { deviceId: selectedRoute.agentDeviceId } : {}),
        },
        ...(selectedRoute.modelGroup ? { selectedModelGroup: { type: 'route' as const, id: selectedRoute.modelGroup } } : {}),
        lastByVendor: {},
        fastModeByModel: {},
        effortByModel: {},
      }
    : {
        selectedRoute: selectedRoute.harness === 'acp' ? undefined : selectedRoute,
        lastByVendor: {},
        fastModeByModel: {},
        effortByModel: {},
      },
  host.owner,
  requestId,
);
const id = JSON.stringify(['codex', 'openai', 'luna']);

beforeEach(() => {
  host.enableSecond = false;
  host.visibilityOverride = undefined;
  host.pluginEngines.mockReset();
  host.pluginEngines.mockReturnValue([]);
  host.remoteProviders.mockReset();
  host.modelGroups.mockReset();
  host.modelGroups.mockReturnValue({ routes: [] });
  host.remotePlugin.mockReset();
  host.owner = 'owner:1'; host.enabled = true; host.connected = true; host.agents = ['codex'];
  host.providers.mockImplementation(async () => [{ id: 'openai', source: 'builtin', connected: host.connected, agents: ['codex'], routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
    models: { codex: ['luna', 'sol'].map(model => ({ id: model, status: 'active', mode: 'chat', defaultEnabled: true,
      efforts: ['low', 'medium'], defaultEffort: 'medium', supportsFastMode: true })) } }] as ProviderView[]);
  mirror();
});
afterEach(() => { configureAppDefaultModelSelection(null); configureAppDefaultModelLocations(null); configureTaskModelGroupPreview(null); vi.useRealTimers(); });

it('validates and lists offered local plugin engines even without a connected built-in account', async () => {
  const plugin = { harness: 'acp' as const, providerId: 'acp-plugin:sample:engine', model: 'chosen', effort: 'high', fastMode: false };
  host.pluginEngines.mockReturnValue([{ providerId: plugin.providerId, name: 'Sample', availability: { state: 'available' },
    models: [{ id: 'chosen', displayName: 'Chosen', efforts: ['high'] }] }]);
  host.connected = false;
  expect(await resolveAvailableTaskModels([plugin, { ...plugin, model: 'missing' }])).toEqual([plugin, null]);
  expect(await inspectAppDefaultModel()).toMatchObject({
    current: route,
    available: [
      expect.objectContaining({ id: JSON.stringify(['acp', plugin.providerId, 'default']) }),
      expect.objectContaining({ id: JSON.stringify(['acp', plugin.providerId, 'chosen']), route: { ...plugin, effort: '' } }),
    ],
  });
  host.pluginEngines.mockReturnValue([]);
  expect(await validateTaskModel(plugin)).toBe(false);
});

it('settles a saved engine speed that is no longer offered instead of rejecting the model', async () => {
  const saved = { harness: 'acp' as const, providerId: 'acp-plugin:sample:engine', model: 'chosen', effort: '', fastMode: true };
  const engine = (speeds?: string[]) => [{ providerId: saved.providerId, name: 'Sample', availability: { state: 'available' },
    models: [{ id: 'chosen', displayName: 'Chosen', ...(speeds ? { speeds } : {}) }] }];
  host.pluginEngines.mockReturnValue(engine(['standard', 'fast']));
  expect(await resolveAvailableTaskModels([saved])).toEqual([saved]);
  host.pluginEngines.mockReturnValue(engine());
  expect(await validateTaskModel(saved)).toBe(true);
  expect(await resolveAvailableTaskModels([saved])).toEqual([{ ...saved, fastMode: false }]);
});

it('offers this computer\'s available non-hidden plugin engines for both app defaults and teammate chains', async () => {
  host.pluginEngines.mockReturnValue([
    { providerId: 'acp-plugin:agy:agy', name: 'Antigravity', availability: { state: 'available' },
      models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'high', 'bogus'] }] },
    { providerId: 'acp-plugin:dsh:dsh', name: 'DSH', availability: { state: 'unknown' }, models: [] },
    { providerId: 'acp-plugin:shared:x', name: 'Shared', defaultModelAllowed: false, availability: { state: 'available' }, models: [{ id: 'only', displayName: 'Only' }] },
    { providerId: 'acp-plugin:hidden:x', name: 'Hidden', hidden: true, availability: { state: 'available' }, models: [{ id: 'm', displayName: 'M' }] },
    { providerId: 'acp-plugin:off:x', name: 'Off', availability: { state: 'unavailable' }, models: [{ id: 'm', displayName: 'M' }] },
  ]);
  const { available } = await inspectAppDefaultModel();
  const engines = available.filter(item => item.route.harness === 'acp');
  expect(engines).toEqual([
    expect.objectContaining({ id: JSON.stringify(['acp', 'acp-plugin:agy:agy', 'default']) }),
    expect.objectContaining({ id: JSON.stringify(['acp', 'acp-plugin:agy:agy', 'gemini-3-pro']), engine: 'Antigravity',
      displayName: 'Gemini 3 Pro', efforts: ['low', 'high'], supportsFastMode: false,
      route: { harness: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: '', fastMode: false } }),
    expect.objectContaining({ id: JSON.stringify(['acp', 'acp-plugin:dsh:dsh', 'default']),
      route: { harness: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'default', effort: '', fastMode: false } }),
    expect.objectContaining({ id: JSON.stringify(['acp', 'acp-plugin:shared:x', 'only']) }),
  ]);
  expect((await inspectTeammateModelChoices()).available).toEqual(available);
  expect(available.some(item => item.id === id)).toBe(true);
  configureAppDefaultModelSelection(selection => mirror(selection.route, selection.requestId));
  await expect(changeAppDefaultModel(engines[1]!.id, 'high')).resolves.toEqual({
    current: { harness: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: 'high', fastMode: false },
  });
  await expect(changeAppDefaultModel(engines[1]!.id, 'high', () => {}, true)).rejects.toThrow('Fast');
  await expect(changeAppDefaultModel(engines[1]!.id, 'max')).rejects.toThrow('不可用');
});

it('validates remote and shared plugin engine routes against the target device catalog', async () => {
  const shared = { harness: 'acp' as const, agentDeviceId: 'share:friend', providerId: 'acp-plugin:sample:engine', model: 'chosen', effort: 'high', fastMode: false };
  const badEffort = { ...shared, effort: 'max' };
  const missing = { ...shared, agentDeviceId: 'other-device', model: 'missing' };
  host.connected = false;
  host.remotePlugin.mockImplementation(async (deviceId: string) => {
    if (deviceId === 'share:friend') {
      return [{ providerId: shared.providerId, availability: { state: 'available' }, models: [{ id: 'chosen', efforts: ['high'] }] }];
    }
    throw new Error('[REMOTE_AGENT_UNAVAILABLE] unavailable');
  });
  expect(await resolveAvailableTaskModels([shared, badEffort, missing])).toEqual([shared, null, null]);
  expect(host.remotePlugin.mock.calls).toEqual([
    ['share:friend', { forAdmission: true }], ['other-device', { forAdmission: true }],
  ]);
  expect(host.pluginEngines).not.toHaveBeenCalled();
});

describe('Bot control of the real Cindy default', () => {
  it('only lists the enabled connected model, even if another model is in the catalog', async () => {
    expect(await inspectAppDefaultModel()).toMatchObject({ current: route, available: [{ id, route }] });
    expect((await inspectAppDefaultModel()).available).toHaveLength(1);
  });
  it.each(['disabled', 'disconnected', 'missing harness'] as const)('rejects a stale selection that is now %s', async failure => {
    await inspectAppDefaultModel();
    if (failure === 'disabled') host.enabled = false;
    if (failure === 'disconnected') host.connected = false;
    if (failure === 'missing harness') host.agents = [];
    const dispatch = vi.fn(); configureAppDefaultModelSelection(dispatch);
    await expect(changeAppDefaultModel(id)).rejects.toThrow();
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('validates the complete task route including harness, account and tuning without changing defaults', async () => {
    expect(await validateTaskModel(route)).toBe(true);
    for (const patch of [{ harness: 'pi' as const }, { providerId: 'another-account' }, { effort: 'ultra' }]) {
      expect(await validateTaskModel({ ...route, ...patch })).toBe(false);
    }
    host.connected = false;
    expect(await validateTaskModel(route)).toBe(false);
    expect((await inspectAppDefaultModel()).current).toEqual(route);
  });
  it('resolves an implicit legacy source without changing the saved route or accepting a stale explicit source', async () => {
    const legacy = { ...route, providerId: null };
    mirror(legacy);
    expect(await resolveAvailableTaskModels([legacy])).toEqual([route]);
    expect(await validateTaskModel(legacy)).toBe(true);
    expect((await inspectAppDefaultModel()).current).toEqual(legacy);
    expect(await validateTaskModel({ ...legacy, providerId: 'deleted' })).toBe(false);
    host.enabled = false;
    expect(await validateTaskModel(legacy)).toBe(false);
    host.enabled = true; host.connected = false;
    expect(await validateTaskModel(legacy)).toBe(false);
  });
  it('resolves a one-task selection without changing application preferences', async () => {
    const dispatch = vi.fn(); configureAppDefaultModelSelection(dispatch);
    expect(await resolveTaskModelSelection({ id, effort: 'low', fastMode: true })).toEqual({ ...route, effort: 'low', fastMode: true });
    expect(await resolveTaskModelSelection({ id })).toEqual(route);
    expect((await inspectAppDefaultModel()).current).toEqual(route);
    expect(dispatch).not.toHaveBeenCalled();
  });
  it.each(['disabled', 'disconnected', 'harness', 'account', 'effort', 'fast'] as const)('rejects an unavailable one-task selection: %s', async failure => {
    const selection = { id, effort: 'medium', fastMode: false };
    if (failure === 'disabled') host.enabled = false;
    if (failure === 'disconnected') host.connected = false;
    if (failure === 'harness') host.agents = [];
    if (failure === 'account') selection.id = JSON.stringify(['codex', 'other-account', 'luna']);
    if (failure === 'effort') selection.effort = 'ultra';
    if (failure === 'fast') {
      const providers = await host.providers(); providers[0].models.codex[0].supportsFastMode = false;
      host.providers.mockResolvedValue(providers); selection.fastMode = true;
    }
    await expect(resolveTaskModelSelection(selection)).rejects.toThrow();
  });
  it('waits for the real owner-fenced mirror instead of mutating the cache itself', async () => {
    const dispatch = vi.fn(selection => mirror(selection.route, selection.requestId));
    configureAppDefaultModelSelection(dispatch);
    expect(await changeAppDefaultModel(id, 'low')).toEqual({ current: { ...route, effort: 'low' } });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ expectedRoute: route,
      ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 } }));
  });
  it.each(['openai', null])('preserves Fast for an effort-only change with source %s', async providerId => {
    const current = { ...route, providerId, fastMode: true };
    mirror(current);
    const dispatch = vi.fn(selection => mirror(selection.route, selection.requestId));
    configureAppDefaultModelSelection(dispatch);
    expect(await changeAppDefaultModel(id, 'low')).toEqual({ current: { ...route, effort: 'low', fastMode: true } });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ expectedRoute: current }));
  });
  it('keeps both current effort and Fast when reselecting without extra fields', async () => {
    mirror({ ...route, effort: 'low', fastMode: true });
    configureAppDefaultModelSelection(selection => mirror(selection.route, selection.requestId));
    expect(await changeAppDefaultModel(id)).toEqual({ current: { ...route, effort: 'low', fastMode: true } });
  });
  it('does not carry Fast to a route which no longer supports it', async () => {
    mirror({ ...route, fastMode: true });
    const providers = await host.providers();
    providers[0].models.codex[0].supportsFastMode = false;
    host.providers.mockResolvedValue(providers);
    configureAppDefaultModelSelection(selection => mirror(selection.route, selection.requestId));
    expect((await changeAppDefaultModel(id, 'low')).current.fastMode).toBe(false);
  });
  it.each([
    { requestedEffort: undefined, rememberedFast: true },
    { requestedEffort: 'medium', rememberedFast: true },
    { requestedEffort: undefined, rememberedFast: false },
  ])('restores another model from picker memory and persists its tuning: %j', async ({ requestedEffort, rememberedFast }) => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); } };
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
    try {
      const draft = await import('../../../renderer/state/newMakerDraft');
      const memory = await import('../../../renderer/state/providerModelMemory');
      const { setDataOwnerGeneration } = await import('../../../renderer/contexts/dataOwnerGeneration');
      setDataOwnerGeneration('owner', 1);
      draft.setNewMakerDraftOwner('owner');
      memory.setProviderModelMemoryOwner('owner');
      draft.patchVendorPrefs('codex', { model: 'luna', providerId: 'openai', effort: 'medium' });
      draft.switchVendor('codex');
      memory.setProviderModelEffort('codex', 'openai', 'sol', 'low');
      memory.setProviderModelFast('codex', 'openai', 'sol', rememberedFast);
      const sync = (requestId?: string) => {
        const data = draft.getDraft();
        const selected = data.lastByVendor.codex;
        expect(syncNewMakerDraftCache({ ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 },
          appDefaultModelRequestId: requestId, selectedRoute: { harness: 'codex', model: selected.model,
          providerId: selected.providerId ?? null, effort: selected.effort,
          fastMode: data.fastModeByModel[selected.model] === true },
          lastByVendor: data.lastByVendor, effortByModel: data.effortByModel,
          fastModeByModel: data.fastModeByModel, providerModelMemory: memory.snapshotForSeed('owner') },
          { dataOwnerId: 'owner', ownerGeneration: 1 }, host.owner, false)).toBe(true);
      };
      sync();
      host.enableSecond = true;
      const targetId = JSON.stringify(['codex', 'openai', 'sol']);
      expect((await inspectAppDefaultModel()).available.find(item => item.id === targetId)?.route)
        .toMatchObject({ effort: 'low', fastMode: rememberedFast });
      configureAppDefaultModelSelection(selection => {
        expect(draft.applyAppDefaultModelSelection(selection)).toBe(true);
        sync(selection.requestId);
      });
      const expected = { ...route, model: 'sol', effort: requestedEffort ?? 'low', fastMode: rememberedFast };
      expect(await changeAppDefaultModel(targetId, requestedEffort)).toEqual({ current: expected });
      const persisted = JSON.parse(storage.getItem('xdt:newMakerDraft:v1:owner')!);
      expect(persisted.lastByVendor.codex).toMatchObject({ model: 'sol', effort: expected.effort });
      expect(persisted.effortByModel.sol).toBe(expected.effort);
      expect(persisted.fastModeByModel.sol).toBe(rememberedFast);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('clamps remembered tuning to the target capabilities', async () => {
    host.enableSecond = true;
    setNewMakerDraftCache({ selectedRoute: route, lastByVendor: {}, effortByModel: {}, fastModeByModel: {},
      providerModelMemory: { 'codex:openai': { effortByModel: { sol: 'removed-effort' }, fastByModel: { sol: true } } } }, host.owner);
    const providers = await host.providers();
    providers[0].models.codex[1].supportsFastMode = false;
    host.providers.mockResolvedValue(providers);
    const target = (await inspectAppDefaultModel()).available.find(item => item.route.model === 'sol');
    expect(target?.route).toMatchObject({ effort: 'medium', fastMode: false });
  });
  it('does not claim success when an unrelated mirror matches but the renderer never confirms this write', async () => {
    vi.useFakeTimers(); configureAppDefaultModelSelection(() => mirror());
    const result = expect(changeAppDefaultModel(id)).rejects.toThrow('未确认');
    await vi.advanceTimersByTimeAsync(5001); await result;
  });
  it('rejects an owner switch during catalog reading before dispatch', async () => {
    const providers = await host.providers();
    host.providers.mockImplementation(async () => { host.owner = 'owner:2'; return providers; });
    const dispatch = vi.fn(); configureAppDefaultModelSelection(dispatch);
    await expect(changeAppDefaultModel(id)).rejects.toThrow('账号');
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('rejects an unsupported effort without changing anything', async () => {
    const dispatch = vi.fn(); configureAppDefaultModelSelection(dispatch);
    await expect(changeAppDefaultModel(id, 'ultra')).rejects.toThrow('不可用');
    expect(dispatch).not.toHaveBeenCalled();
  });
});

it('validates remote task routes without reading or falling back to local providers', async () => {
  host.agents = [];
  host.providers.mockClear();
  const shared = { ...route, agentDeviceId: 'share:one' };
  host.remote.mockResolvedValue({ provider: { id: 'openai' }, model: { efforts: ['medium'], supportsFastMode: false } });
  expect(await validateTaskModel(shared)).toBe(true);
  expect(await validateTaskModel({ ...shared, effort: 'ultra' })).toBe(false);
  host.remote.mockRejectedValue(new Error('revoked'));
  expect(await resolveAvailableTaskModels([shared])).toEqual([null]);
  expect(await validateTaskModel(shared)).toBe(false);
  expect(host.providers).not.toHaveBeenCalled();
});

it('rejects an owner change even when the remote default lookup fails', async () => {
  host.remote.mockImplementation(async () => {
    host.owner = 'owner:2';
    throw new Error('disconnected');
  });
  await expect(resolveAvailableTaskModels([{ ...route, agentDeviceId: 'share:one' }])).rejects.toThrow('账号已变化');
});

it('keeps available alternatives when a remote default is offline', async () => {
  host.remote.mockRejectedValue(new Error('offline'));
  expect(await resolveAvailableTaskModels([{ ...route, agentDeviceId: 'share:one' }, route])).toEqual([null, route]);
});

it('excludes disabled catalog models and validates explicit Fast requests', async () => {
  const providers = await host.providers();
  providers[0].models.codex[0].disabled = true;
  host.providers.mockResolvedValue(providers);
  expect((await inspectAppDefaultModel()).available).toEqual([]);
  await expect(changeAppDefaultModel(id)).rejects.toThrow('不可用');
  providers[0].models.codex[0].disabled = false;
  configureAppDefaultModelSelection(selection => mirror(selection.route, selection.requestId));
  expect((await changeAppDefaultModel(id, 'low', () => {}, true)).current).toMatchObject({ effort: 'low', fastMode: true });
  await expect(changeAppDefaultModel(id, undefined, () => {}, 'ultrafast')).rejects.toThrow('Fast');
});

describe('model-group route validation for teammates', () => {
  const picked = { harness: 'pi' as const, providerId: 'xd', model: 'group-live', effort: 'high', fastMode: false as const };
  const grouped = { ...route, modelGroup: 'buddy-group' };

  it.each([
    { name: 'disconnected saved fallback with usable group', fallbackState: 'disconnected' as const, preview: async () => picked, expected: { ...picked, modelGroup: 'buddy-group' } },
    { name: 'provider-hidden saved fallback with usable group', fallbackState: 'hidden' as const, preview: async () => picked, expected: { ...picked, modelGroup: 'buddy-group' } },
    { name: 'unusable group falls back to available concrete model', fallbackState: 'available' as const, preview: async () => null, expected: grouped },
    { name: 'unusable group with disconnected fallback is rejected', fallbackState: 'disconnected' as const, preview: async () => null, expected: null },
    { name: 'throwing preview falls back to available concrete model', fallbackState: 'available' as const, preview: async () => { throw new Error('preview failed'); }, expected: grouped },
  ])('$name', async ({ fallbackState, preview, expected }) => {
    host.connected = fallbackState !== 'disconnected';
    host.enabled = fallbackState !== 'hidden';
    host.providers.mockClear();
    const previewSpy = vi.fn(preview);
    configureTaskModelGroupPreview(previewSpy);
    expect(await resolveAvailableTaskModels([grouped])).toEqual([expected]);
    expect(await validateTaskModel(grouped)).toBe(expected !== null);
    if (expected === null || fallbackState === 'available') {
      expect(previewSpy).toHaveBeenCalledWith('buddy-group');
    } else {
      expect(host.providers).not.toHaveBeenCalled();
    }
  });

  it('rejects an owner change during model-group preview even when the preview throws', async () => {
    configureTaskModelGroupPreview(async () => {
      host.owner = 'owner:2';
      throw new Error('stale owner');
    });
    await expect(resolveAvailableTaskModels([grouped])).rejects.toThrow('Account changed');
  });

  it('prepends custom routes for get_app_default_model and teammate choices, and applies model-group:<id>', async () => {
    host.modelGroups.mockReturnValue({
      routes: [
        {
          id: 'expert',
          name: '专家',
          note: '复杂架构设计',
          strategy: 'expiring',
          effort: 'high',
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'luna' }],
        },
      ],
    });
    configureTaskModelGroupPreview(async (groupId) =>
      groupId === 'expert' ? { ...route, effort: 'high' } : null,
    );

    expect((await inspectAppDefaultModel()).available.map((item) => item.id)).toEqual([id]);

    const appDefault = await inspectAppDefaultModel({ includeCustomRoutes: true });
    expect(appDefault.available[0]).toMatchObject({
      id: 'model-group:expert',
      kind: 'custom_route',
      name: '专家',
      note: '复杂架构设计',
      efforts: [],
      route: expect.objectContaining({ modelGroup: 'expert', model: 'luna' }),
    });
    expect(appDefault.available[1]?.id).toBe(id);

    configureTaskModelGroupPreview(async () => ({ ...route, effort: 'high', agentDeviceId: 'other-device' }));
    const teammate = await inspectTeammateModelChoices();
    expect(teammate.available[0]).toMatchObject({
      id: 'model-group:expert', route: { modelGroup: 'expert', agentDeviceId: 'other-device' },
    });
    configureTaskModelGroupPreview(async () => ({ ...route, effort: 'high' }));

    let writes = 0;
    configureAppDefaultModelSelection((selection) => {
      writes++;
      mirror(selection.route, selection.requestId);
    });
    await expect(changeAppDefaultModel('model-group:expert', 'low')).rejects.toThrow('路由及来源');
    expect(writes).toBe(0);
    const changed = await changeAppDefaultModel('model-group:expert');
    expect(changed.current).toMatchObject({
      harness: 'codex',
      providerId: 'openai',
      model: 'luna',
      effort: 'high',
      modelGroup: 'expert',
      modelGroupName: '专家',
    });
  });

  it('exposes and sets an ACP-first custom route as the app default model', async () => {
    const acpPreview = {
      harness: 'acp' as const,
      providerId: 'acp-plugin:agy:agy',
      model: 'gemini-3-pro',
      effort: 'high',
      fastMode: false as const,
    };
    host.modelGroups.mockReturnValue({
      routes: [
        {
          id: 'acp-first',
          name: 'Gemini 优先',
          note: '先走 Gemini，再回退 Codex',
          strategy: 'order',
          effort: 'high',
          candidates: [
            { agentKind: 'acp', providerId: acpPreview.providerId, model: acpPreview.model },
            { agentKind: 'codex', providerId: 'openai', model: 'luna' },
          ],
        },
      ],
    });
    configureTaskModelGroupPreview(async (groupId) => (groupId === 'acp-first' ? acpPreview : null));

    const appDefault = await inspectAppDefaultModel({ includeCustomRoutes: true });
    expect(appDefault.available[0]).toMatchObject({
      id: 'model-group:acp-first',
      kind: 'custom_route',
      name: 'Gemini 优先',
      route: { ...acpPreview, modelGroup: 'acp-first' },
    });

    configureAppDefaultModelSelection((selection) => {
      mirror(selection.route, selection.requestId);
    });
    await expect(changeAppDefaultModel('model-group:acp-first', 'low')).rejects.toThrow('路由及来源');
    const changed = await changeAppDefaultModel('model-group:acp-first');
    expect(changed.current).toMatchObject({
      ...acpPreview,
      modelGroup: 'acp-first',
      modelGroupName: 'Gemini 优先',
    });

    configureTaskModelGroupPreview(null);
    const fallbackInspection = await inspectAppDefaultModel({ includeCustomRoutes: true });
    expect(fallbackInspection.available[0]).toMatchObject({
      id: 'model-group:acp-first',
      route: { ...acpPreview, modelGroup: 'acp-first' },
    });

    host.modelGroups.mockReturnValue({
      routes: [
        {
          id: 'acp-first',
          name: 'Gemini 优先',
          strategy: 'order',
          effort: 'high',
          candidates: [
            { agentKind: 'acp', providerId: acpPreview.providerId, model: acpPreview.model, off: true },
            { agentKind: 'codex', providerId: 'openai', model: 'luna' },
          ],
        },
      ],
    });
    const skippedOffInspection = await inspectAppDefaultModel({ includeCustomRoutes: true });
    expect(skippedOffInspection.available[0]).toMatchObject({
      id: 'model-group:acp-first',
      route: { harness: 'codex', providerId: 'openai', model: 'luna', effort: 'high', fastMode: false, modelGroup: 'acp-first' },
    });
  });
});

describe('remote providers and ACP plugin engines for app default model', () => {
  const remoteAcpProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const remoteBuiltinProvider = {
    id: 'anthropic',
    source: 'builtin',
    connected: true,
    agents: ['claude-code'],
    routing: { 'claude-code': { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
    models: {
      'claude-code': [{
        id: 'claude-sonnet-4-6',
        status: 'active',
        mode: 'chat',
        defaultEnabled: true,
        efforts: ['medium', 'high'],
        defaultEffort: 'medium',
        supportsFastMode: true,
      }],
    },
  } as unknown as ProviderView;
  const remoteCodexProvider = {
    id: 'openai',
    source: 'builtin',
    connected: true,
    agents: ['codex'],
    routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
    models: {
      codex: [{
        id: 'gpt-5.4',
        status: 'active',
        mode: 'chat',
        defaultEnabled: true,
        efforts: ['medium', 'high'],
        defaultEffort: 'medium',
        supportsFastMode: true,
        supportsUltrafastMode: true,
      }],
    },
  } as unknown as ProviderView;
  const remoteAcpEngine = {
    key: '_root__cindy-antigravity-acp:agy',
    providerId: remoteAcpProviderId,
    name: 'Antigravity',
    availability: { state: 'available' },
    models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'high'], defaultEffort: 'low' }],
  };

  beforeEach(() => {
    configureAppDefaultModelLocations({
      listLocations: async () => [
        { agentDeviceId: 'imac-1', name: "Studio Mac" },
        { agentDeviceId: 'share:acp', name: 'Antigravity · Alice' },
        { agentDeviceId: 'share:builtin', name: 'Claude · Bob' },
      ],
      getSelfDeviceId: () => 'self-mac',
      findShareProviderId: (shareId) =>
        shareId === 'acp' ? remoteAcpProviderId : shareId === 'builtin' ? 'anthropic' : undefined,
    });
  });

  it('lists local models plus remote locations without querying remote devices on no-arg inspect', async () => {
    const inspected = await inspectAppDefaultModel({ includeLocations: true });
    expect(inspected.location).toBeNull();
    expect(inspected.locations).toEqual([
      { agentDeviceId: 'imac-1', name: "Studio Mac" },
      { agentDeviceId: 'share:acp', name: 'Antigravity · Alice' },
      { agentDeviceId: 'share:builtin', name: 'Claude · Bob' },
    ]);
    expect(host.remoteProviders).not.toHaveBeenCalled();
    expect(host.remotePlugin).not.toHaveBeenCalled();
  });

  it('queries a remote computer for built-in and ACP choices and confirms setting remote ACP + effort', async () => {
    host.remoteProviders.mockResolvedValue({ views: [remoteBuiltinProvider], stale: false });
    host.remotePlugin.mockResolvedValue([remoteAcpEngine]);

    const inspected = await inspectAppDefaultModel({ agentDeviceId: 'imac-1', includeLocations: true });
    expect(inspected.location).toBe('imac-1');
    const remoteAcpId = JSON.stringify(['acp', remoteAcpProviderId, 'gemini-3-pro', 'imac-1']);
    const remoteBuiltinId = JSON.stringify(['claude', 'anthropic', 'claude-sonnet-4-6', 'imac-1']);
    expect(inspected.available).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: remoteBuiltinId,
        route: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false, agentDeviceId: 'imac-1' },
      }),
      expect.objectContaining({
        id: remoteAcpId,
        efforts: ['low', 'high'],
        supportsFastMode: false,
        route: { harness: 'acp', providerId: remoteAcpProviderId, model: 'gemini-3-pro', effort: 'low', fastMode: false, agentDeviceId: 'imac-1' },
      }),
    ]));

    host.providers.mockClear();
    const dispatch = vi.fn(selection => mirror(selection.route, selection.requestId));
    configureAppDefaultModelSelection(dispatch);
    const savedAcp = await changeAppDefaultModel(remoteAcpId, 'high');
    expect(savedAcp).toEqual({
      current: {
        harness: 'acp',
        providerId: remoteAcpProviderId,
        model: 'gemini-3-pro',
        effort: 'high',
        fastMode: false,
        agentDeviceId: 'imac-1',
      },
    });
    expect(host.providers).not.toHaveBeenCalled();
    expect(host.remotePlugin).toHaveBeenLastCalledWith('imac-1', expect.objectContaining({ live: true, preSend: expect.any(Function) }));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ expectedRoute: route }));
    expect((await inspectAppDefaultModel()).current).toEqual(savedAcp.current);

    dispatch.mockClear();
    await expect(changeAppDefaultModel(remoteAcpId, 'high', () => {}, true)).rejects.toThrow('Fast');
    await expect(changeAppDefaultModel(remoteAcpId, 'ultra')).rejects.toThrow('不可用');
    expect(dispatch).not.toHaveBeenCalled();

    const savedBuiltin = await changeAppDefaultModel(remoteBuiltinId, 'high', () => {}, true);
    expect(savedBuiltin).toEqual({
      current: {
        harness: 'claude',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        fastMode: true,
        agentDeviceId: 'imac-1',
      },
    });
    expect(host.remoteProviders).toHaveBeenLastCalledWith('imac-1', expect.objectContaining({ live: true, preSend: expect.any(Function) }));
    expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedRoute: savedAcp.current,
      deviceName: "Studio Mac",
    }));
  });

  it('keeps remote built-in models when an older remote host has no plugin engine catalog, and respects share types', async () => {
    host.remoteProviders.mockResolvedValue({ views: [remoteBuiltinProvider], stale: false });
    host.remotePlugin.mockRejectedValue(new Error('unsupported'));
    const legacy = await inspectAppDefaultModel({ agentDeviceId: 'imac-1' });
    expect(legacy.pluginEngineCatalogUnavailable).toBe(true);
    expect(legacy.available.map(item => item.route.model)).toEqual(['claude-sonnet-4-6']);

    host.remoteProviders.mockClear();
    host.remotePlugin.mockReset();
    host.remotePlugin.mockResolvedValue([remoteAcpEngine]);
    const acpShare = await inspectAppDefaultModel({ agentDeviceId: 'share:acp' });
    expect(host.remoteProviders).not.toHaveBeenCalled();
    expect(acpShare.available.some(item => item.route.harness === 'acp' && item.route.agentDeviceId === 'share:acp')).toBe(true);

    host.remotePlugin.mockClear();
    host.remoteProviders.mockResolvedValue({ views: [remoteBuiltinProvider], stale: false });
    const builtinShare = await inspectAppDefaultModel({ agentDeviceId: 'share:builtin' });
    expect(host.remotePlugin).not.toHaveBeenCalled();
    expect(builtinShare.available.map(item => item.route.agentDeviceId)).toEqual(['share:builtin']);
  });

  it('allows reading a stale remote catalog after disconnect but refuses saving a default from it', async () => {
    const remoteBuiltinId = JSON.stringify(['claude', 'anthropic', 'claude-sonnet-4-6', 'imac-1']);
    host.remotePlugin.mockResolvedValue([]);
    host.remoteProviders.mockResolvedValueOnce({ views: [remoteBuiltinProvider], stale: false });
    expect((await inspectAppDefaultModel({ agentDeviceId: 'imac-1' })).available.map(item => item.id)).toContain(remoteBuiltinId);

    host.remoteProviders.mockResolvedValue({ views: [remoteBuiltinProvider], stale: true });
    expect((await inspectAppDefaultModel({ agentDeviceId: 'imac-1' })).available.map(item => item.id)).toContain(remoteBuiltinId);

    const dispatch = vi.fn();
    configureAppDefaultModelSelection(dispatch);
    await expect(changeAppDefaultModel(remoteBuiltinId)).rejects.toThrow('离线或目录已过期');
    expect(host.remoteProviders).toHaveBeenLastCalledWith('imac-1', expect.objectContaining({ live: true, preSend: expect.any(Function) }));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('preserves remote Codex ultrafast on effort-only changes and restores per-device remembered remote tuning', async () => {
    const remoteCodexId = JSON.stringify(['codex', 'openai', 'gpt-5.4', 'imac-1']);
    const remoteClaudeId = JSON.stringify(['claude', 'anthropic', 'claude-sonnet-4-6', 'imac-1']);
    host.remoteProviders.mockResolvedValue({ views: [remoteCodexProvider, remoteBuiltinProvider], stale: false });
    host.remotePlugin.mockResolvedValue([]);

    const currentUltrafast = {
      harness: 'codex' as const,
      providerId: 'openai',
      model: 'gpt-5.4',
      effort: 'medium',
      fastMode: 'ultrafast' as const,
      agentDeviceId: 'imac-1',
    };
    setNewMakerDraftCache({
      selectedRoute: route,
      selectedAppDefaultRoute: currentUltrafast,
      agentDeviceModelMemory: {
        'imac-1': {
          'claude-code:anthropic': {
            effortByModel: { 'claude-sonnet-4-6': 'high' },
            fastByModel: { 'claude-sonnet-4-6': true },
          },
        },
      },
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
    }, host.owner);

    const inspected = await inspectAppDefaultModel({ agentDeviceId: 'imac-1' });
    expect(inspected.available.find(item => item.id === remoteCodexId)?.route.fastMode).toBe('ultrafast');
    expect(inspected.available.find(item => item.id === remoteClaudeId)?.route).toMatchObject({
      effort: 'high',
      fastMode: true,
    });

    configureAppDefaultModelSelection(selection => mirror(selection.route, selection.requestId));
    expect((await changeAppDefaultModel(remoteCodexId, 'high')).current).toEqual({
      ...currentUltrafast,
      effort: 'high',
      fastMode: 'ultrafast',
    });

    setNewMakerDraftCache({
      selectedRoute: route,
      selectedAppDefaultRoute: { ...currentUltrafast, effort: 'high' },
      agentDeviceModelMemory: {
        'imac-1': {
          'claude-code:anthropic': {
            effortByModel: { 'claude-sonnet-4-6': 'high' },
            fastByModel: { 'claude-sonnet-4-6': true },
          },
        },
      },
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
    }, host.owner);
    expect((await changeAppDefaultModel(remoteClaudeId)).current).toEqual({
      harness: 'claude',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      fastMode: true,
      agentDeviceId: 'imac-1',
    });
  });

  it('rejects offline remote locations, self-device remote tuples, and account changes during remote reads', async () => {
    const dispatch = vi.fn();
    configureAppDefaultModelSelection(dispatch);
    host.remoteProviders.mockRejectedValue(new Error('offline'));
    host.remotePlugin.mockRejectedValue(new Error('offline'));

    await expect(inspectAppDefaultModel({ agentDeviceId: 'imac-1' })).rejects.toThrow('不可用');
    await expect(changeAppDefaultModel(JSON.stringify(['acp', remoteAcpProviderId, 'gemini-3-pro', 'imac-1']))).rejects.toThrow('不可用');
    await expect(changeAppDefaultModel(JSON.stringify(['codex', 'openai', 'luna', 'self-mac']))).rejects.toThrow('不可用');

    host.remotePlugin.mockImplementation(async () => {
      host.owner = 'owner:2';
      return [remoteAcpEngine];
    });
    await expect(changeAppDefaultModel(JSON.stringify(['acp', remoteAcpProviderId, 'gemini-3-pro', 'imac-1']))).rejects.toThrow('账号');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('mirrors single-window remote effort updates immediately and clears remembered effort when explicitly set to empty', async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);

    const ownerGen = await import('../../../renderer/contexts/dataOwnerGeneration');
    const draftStore = await import('../../../renderer/state/newMakerDraft');
    const providerMemory = await import('../../../renderer/state/providerModelMemory');
    const deviceMemory = await import('../../../renderer/state/agentDeviceModelMemory');
    const rendererMirror = await import('../../../renderer/state/appDefaultModelMirror');
    const ownerStamp = { dataOwnerId: 'owner', ownerGeneration: 1 };

    let offDeviceMemory: (() => void) | undefined;
    try {
      deviceMemory.__resetForTest();
      ownerGen.setDataOwnerGeneration('owner', 1);
      draftStore.setNewMakerDraftOwner('owner');
      providerMemory.setProviderModelMemoryOwner('owner');
      deviceMemory.setAgentDeviceModelMemoryOwner('owner');
      draftStore.patchVendorPrefs('codex', { model: 'luna', providerId: 'openai', effort: 'medium' });
      draftStore.switchVendor('codex');

      const syncRendererToMain = (requestId?: string) => {
        const built = rendererMirror.buildNewMakerDraftMirrorPayload({
          ownerStamp,
          appDefaultModelRequestId: requestId,
        });
        if (built) syncNewMakerDraftCache(built.payload, ownerStamp, host.owner, false);
      };
      offDeviceMemory = deviceMemory.subscribeAgentDeviceModelMemory(() => syncRendererToMain());
      configureAppDefaultModelSelection((selection) => {
        if (rendererMirror.applyAppDefaultModelSelectionAndSyncMemory(selection)) {
          syncRendererToMain(selection.requestId);
        }
      });

      const remoteClaudeFastProvider: ProviderView = {
        ...remoteBuiltinProvider,
        models: {
          ...remoteBuiltinProvider.models,
          'claude-code': [{
            ...remoteBuiltinProvider.models['claude-code']![0]!,
            id: 'claude-sonnet-4-6',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            supportsFastMode: true,
          }],
        },
      };
      const remoteClaudeId = JSON.stringify(['claude', 'anthropic', 'claude-sonnet-4-6', 'imac-1']);
      host.remoteProviders.mockResolvedValue({ views: [remoteClaudeFastProvider], stale: false });
      host.remotePlugin.mockResolvedValue([]);
      syncRendererToMain();

      expect((await changeAppDefaultModel(remoteClaudeId, 'medium', undefined, false)).current).toMatchObject({
        effort: 'medium',
        fastMode: false,
      });
      deviceMemory.setAgentDeviceModelEffort('imac-1', 'claude-code', 'anthropic', 'claude-sonnet-4-6', 'high');
      expect((await changeAppDefaultModel(remoteClaudeId, undefined, undefined, true)).current).toEqual({
        harness: 'claude',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        fastMode: true,
        agentDeviceId: 'imac-1',
      });

      expect((await changeAppDefaultModel(remoteClaudeId, '')).current).toEqual({
        harness: 'claude',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        effort: '',
        fastMode: true,
        agentDeviceId: 'imac-1',
      });
      expect(deviceMemory.getAgentDeviceModelEffort('imac-1', 'claude-code', 'anthropic', 'claude-sonnet-4-6')).toBeUndefined();

      expect((await changeAppDefaultModel(remoteClaudeId, undefined, undefined, false)).current).toEqual({
        harness: 'claude',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        effort: '',
        fastMode: false,
        agentDeviceId: 'imac-1',
      });
    } finally {
      offDeviceMemory?.();
      deviceMemory.__resetForTest();
      vi.unstubAllGlobals();
    }
  });

  it.each(['inspect', 'set-builtin', 'set-acp'] as const)(
    'aborts %s before sending remote catalog requests when plugin preSend is revoked mid-wait',
    async (mode) => {
      let authorized = true;
      const preSend = () => {
        if (!authorized) throw new Error('PLUGIN_DISABLED');
      };
      const enteredCatalog = Promise.withResolvers<void>();
      const waitGate = Promise.withResolvers<void>();
      const wireSend = vi.fn();
      const dispatch = vi.fn();
      configureAppDefaultModelSelection(dispatch);

      host.remoteProviders.mockImplementation(async (_deviceId: string, options?: { preSend?: () => void }) => {
        options?.preSend?.();
        enteredCatalog.resolve();
        await waitGate.promise;
        options?.preSend?.();
        wireSend('builtin');
        return { views: [remoteBuiltinProvider], stale: false };
      });
      host.remotePlugin.mockImplementation(async (_deviceId: string, options?: { preSend?: () => void }) => {
        options?.preSend?.();
        enteredCatalog.resolve();
        await waitGate.promise;
        options?.preSend?.();
        wireSend('acp');
        return [remoteAcpEngine];
      });

      const pending = mode === 'inspect'
        ? inspectAppDefaultModel({ agentDeviceId: 'imac-1', preSend })
        : mode === 'set-builtin'
          ? changeAppDefaultModel(JSON.stringify(['claude', 'anthropic', 'claude-sonnet-4-6', 'imac-1']), undefined, () => {}, undefined, preSend)
          : changeAppDefaultModel(JSON.stringify(['acp', remoteAcpProviderId, 'gemini-3-pro', 'imac-1']), undefined, () => {}, undefined, preSend);

      await enteredCatalog.promise;
      authorized = false;
      waitGate.resolve();

      await expect(pending).rejects.toThrow('PLUGIN_DISABLED');
      expect(wireSend).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it('wires readRemoteSelection own account guard into preSend even without an outer preSend callback', async () => {
    const enteredCatalog = Promise.withResolvers<void>();
    const waitGate = Promise.withResolvers<void>();
    const wireSend = vi.fn();

    host.remoteProviders.mockImplementation(async (_deviceId: string, options?: { preSend?: () => void }) => {
      options?.preSend?.();
      enteredCatalog.resolve();
      await waitGate.promise;
      options?.preSend?.();
      wireSend('builtin');
      return { views: [remoteBuiltinProvider], stale: false };
    });
    host.remotePlugin.mockImplementation(async (_deviceId: string, options?: { preSend?: () => void }) => {
      options?.preSend?.();
      await waitGate.promise;
      options?.preSend?.();
      wireSend('acp');
      return [remoteAcpEngine];
    });

    const pending = inspectAppDefaultModel({ agentDeviceId: 'imac-1' });
    await enteredCatalog.promise;
    host.owner = 'owner:switched';
    waitGate.resolve();

    await expect(pending).rejects.toThrow('账号');
    expect(wireSend).not.toHaveBeenCalled();
  });

  it('lists and round-trips local host-routed ACP models selected in the UI without emitting a fake default entry', async () => {
    const {
      pluginEngineHostRoutedProviderId,
      resolveHostRoutedPluginHarnessModelId,
    } = await import('../../../shared/pluginEngines');
    const { unifiedModelEntries } = await import('@cindy/model-providers');

    const pureHostEngine = {
      key: 'demo:grok',
      providerId: 'acp-plugin:demo:grok',
      ghostId: 'demo',
      harnessId: 'grok',
      name: 'Grok Harness',
      availability: { state: 'available' as const },
      models: [],
      permissionModes: [{ id: 'ask' as const, displayName: 'Ask' }],
      defaultPermissionMode: 'ask' as const,
      hostModelRouting: {
        protocols: ['openai-responses' as const, 'openai-chat' as const],
        providers: ['xai'],
      },
    };
    const byomHarness = {
      key: 'demo:open-harness',
      providerId: 'acp-plugin:demo:open-harness',
      ghostId: 'demo',
      harnessId: 'open-harness',
      name: 'Open Harness',
      availability: { state: 'available' as const },
      models: [],
      permissionModes: [{ id: 'ask' as const, displayName: 'Ask' }],
      defaultPermissionMode: 'ask' as const,
      hostModelRouting: {
        protocols: ['openai-chat' as const],
      },
    };
    const xaiProvider = {
      id: 'xai',
      source: 'builtin',
      connected: true,
      auth: { native: 'xai' },
      agents: ['codex', 'pi'],
      routing: {
        codex: { upstream: 'https://api.x.ai/v1', authStrategy: 'oauth-passthrough' },
        pi: { upstream: 'https://api.x.ai/v1', api: 'openai-responses', authStrategy: 'oauth-passthrough' },
      },
      models: {
        codex: [
          {
            id: 'grok-4',
            displayName: 'Grok 4',
            status: 'active',
            mode: 'chat',
            defaultEnabled: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            supportsFastMode: false,
          },
          {
            id: 'grok-hidden',
            displayName: 'Grok Hidden',
            status: 'active',
            mode: 'chat',
            defaultEnabled: false,
            efforts: ['medium'],
            defaultEffort: 'medium',
            supportsFastMode: false,
          },
        ],
        pi: [
          {
            id: 'grok-4',
            displayName: 'Grok 4',
            status: 'active',
            mode: 'chat',
            defaultEnabled: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            supportsFastMode: false,
          },
        ],
      },
    } as unknown as ProviderView;
    const byomProvider = {
      id: 'custom-openai',
      source: 'user',
      connected: true,
      agents: ['pi'],
      routing: {
        pi: { upstream: 'https://custom.invalid/v1', wireProtocol: 'openai-completions', authStrategy: 'api-key' },
      },
      models: {
        pi: [
          {
            id: 'org/my-model',
            displayName: 'My Custom Model',
            piApi: 'openai-completions',
            status: 'active',
            mode: 'chat',
            defaultEnabled: true,
            efforts: ['low', 'high'],
            defaultEffort: 'low',
            supportsFastMode: false,
          },
        ],
      },
    } as unknown as ProviderView;
    const unsupportedBuiltinProvider = {
      id: 'openai',
      source: 'builtin',
      connected: true,
      agents: ['codex'],
      routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
      models: {
        codex: [{ id: 'luna', status: 'active', mode: 'chat', defaultEnabled: true, efforts: ['low', 'medium'], defaultEffort: 'medium', supportsFastMode: true }],
      },
    } as unknown as ProviderView;

    host.agents = ['codex', 'pi'];
    host.visibilityOverride = () => undefined;
    host.providers.mockImplementation(async () => [xaiProvider, byomProvider, unsupportedBuiltinProvider]);
    host.pluginEngines.mockReturnValue([pureHostEngine, byomHarness]);

    const uiEntry = unifiedModelEntries({
      providers: [xaiProvider, byomProvider, unsupportedBuiltinProvider],
      includeHiddenProviders: true,
      scope: 'draft',
    }).find((item) => item.providerId === 'xai' && item.modelId === 'grok-4');
    expect(uiEntry).toBeDefined();
    const uiRoutedProviderId = pluginEngineHostRoutedProviderId(pureHostEngine.key, uiEntry!.providerId);
    const uiRoutedModelId = resolveHostRoutedPluginHarnessModelId(
      pureHostEngine,
      uiEntry!,
      uiEntry!.recommended,
      uiEntry!.capabilities[uiEntry!.recommended]?.wireModelId ?? uiEntry!.modelId,
    );
    const uiRoutedId = JSON.stringify(['acp', uiRoutedProviderId, uiRoutedModelId]);
    const uiRoutedRoute: CompanionModelRoute = {
      harness: 'acp',
      providerId: uiRoutedProviderId,
      model: uiRoutedModelId,
      effort: 'high',
      fastMode: false,
    };

    mirror(uiRoutedRoute);
    const inspection = await inspectAppDefaultModel();
    expect(inspection.current).toEqual(uiRoutedRoute);
    expect(inspection.available.some((item) => item.id === JSON.stringify(['acp', pureHostEngine.providerId, 'default']))).toBe(false);
    expect(inspection.available.some((item) => item.id === JSON.stringify(['acp', byomHarness.providerId, 'default']))).toBe(false);
    expect(inspection.available.some((item) => item.route.providerId === 'acp-plugin:demo:grok@openai')).toBe(false);
    expect(inspection.available.some((item) => item.route.providerId === 'acp-plugin:demo:open-harness@openai')).toBe(false);
    expect(inspection.available.some((item) => item.route.model === 'grok-hidden')).toBe(false);
    expect(inspection.available).toContainEqual(
      expect.objectContaining({
        id: uiRoutedId,
        route: uiRoutedRoute,
        efforts: ['low', 'medium', 'high'],
        supportsFastMode: false,
        engine: 'Grok Harness',
      }),
    );
    expect(inspection.available).toContainEqual(
      expect.objectContaining({
        id: JSON.stringify(['acp', 'acp-plugin:demo:open-harness@custom-openai', 'org/my-model']),
        route: {
          harness: 'acp',
          providerId: 'acp-plugin:demo:open-harness@custom-openai',
          model: 'org/my-model',
          effort: 'low',
          fastMode: false,
        },
        efforts: ['low', 'high'],
        engine: 'Open Harness',
      }),
    );

    mirror(route);
    configureAppDefaultModelSelection((selection) => {
      mirror(selection.route, selection.requestId);
    });
    const setResult = await changeAppDefaultModel(uiRoutedId, 'high');
    expect(setResult.current).toEqual(uiRoutedRoute);
    expect(await validateTaskModel(uiRoutedRoute)).toBe(true);
    expect(await validateTaskModel({ harness: 'acp', providerId: pureHostEngine.providerId, model: 'default', effort: '', fastMode: false })).toBe(false);
  });

  it('supports non-recommended compatible wire model IDs saved by the UI on the same host model row', async () => {
    const {
      pluginEngineHostRoutedProviderId,
      resolveHostRoutedPluginHarnessModelId,
    } = await import('../../../shared/pluginEngines');
    const { unifiedModelEntries } = await import('@cindy/model-providers');

    const grokHarness = {
      key: 'demo:grok',
      providerId: 'acp-plugin:demo:grok',
      ghostId: 'demo',
      harnessId: 'grok',
      name: 'Grok Harness',
      availability: { state: 'available' as const },
      models: [],
      permissionModes: [{ id: 'ask' as const, displayName: 'Ask' }],
      defaultPermissionMode: 'ask' as const,
      hostModelRouting: {
        protocols: ['openai-responses' as const],
        providers: ['xai'],
      },
    };
    const xaiProvider = {
      id: 'xai',
      source: 'builtin',
      connected: true,
      auth: { native: 'xai' },
      agents: ['codex', 'pi'],
      routing: {
        codex: { upstream: 'https://api.x.ai/v1', wireProtocol: 'openai-responses', authStrategy: 'oauth-passthrough' },
        pi: { upstream: 'https://api.x.ai/v1', wireProtocol: 'openai-responses', authStrategy: 'oauth-passthrough' },
      },
      models: {
        codex: [
          {
            id: 'xai/grok-4.7',
            displayName: 'Grok 4.7',
            status: 'active',
            mode: 'chat',
            defaultEnabled: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            supportsFastMode: false,
          },
        ],
        pi: [
          {
            id: 'grok-4.7',
            displayName: 'Grok 4.7',
            piApi: 'openai-responses',
            status: 'active',
            mode: 'chat',
            defaultEnabled: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            supportsFastMode: false,
          },
        ],
      },
    } as unknown as ProviderView;

    host.agents = ['codex', 'pi'];
    host.visibilityOverride = () => undefined;
    host.providers.mockImplementation(async () => [xaiProvider]);
    host.pluginEngines.mockReturnValue([grokHarness]);

    const entries = unifiedModelEntries({
      providers: [xaiProvider],
      includeHiddenProviders: true,
      scope: 'draft',
    });
    const uiEntry = entries.find((item) => item.providerId === 'xai' && item.candidates.length === 2);
    expect(uiEntry).toBeDefined();
    const nonRecommendedAgent = uiEntry!.candidates.find((agent) => agent !== uiEntry!.recommended);
    expect(nonRecommendedAgent).toBeDefined();

    const routedProviderId = pluginEngineHostRoutedProviderId(grokHarness.key, uiEntry!.providerId);
    const recommendedModelId = resolveHostRoutedPluginHarnessModelId(
      grokHarness,
      uiEntry!,
      uiEntry!.recommended,
      uiEntry!.capabilities[uiEntry!.recommended]?.wireModelId ?? uiEntry!.modelId,
    );
    const nonRecommendedModelId = resolveHostRoutedPluginHarnessModelId(
      grokHarness,
      uiEntry!,
      nonRecommendedAgent!,
      uiEntry!.capabilities[nonRecommendedAgent!]?.wireModelId ?? uiEntry!.modelId,
    );
    expect(nonRecommendedModelId).not.toBe(recommendedModelId);

    const recommendedId = JSON.stringify(['acp', routedProviderId, recommendedModelId]);
    const nonRecommendedId = JSON.stringify(['acp', routedProviderId, nonRecommendedModelId]);
    const nonRecommendedRoute: CompanionModelRoute = {
      harness: 'acp',
      providerId: routedProviderId,
      model: nonRecommendedModelId,
      effort: 'high',
      fastMode: false,
    };

    mirror(nonRecommendedRoute);
    const inspection = await inspectAppDefaultModel();
    expect(inspection.current).toEqual(nonRecommendedRoute);
    expect(inspection.available.map((item) => item.id)).toContain(recommendedId);
    expect(inspection.available.map((item) => item.id)).toContain(nonRecommendedId);

    mirror({ harness: 'codex', providerId: 'xai', model: 'xai/grok-4.7', effort: 'medium', fastMode: false });
    configureAppDefaultModelSelection((selection) => {
      mirror(selection.route, selection.requestId);
    });
    const setResult = await changeAppDefaultModel(nonRecommendedId, 'high');
    expect(setResult.current).toEqual(nonRecommendedRoute);
    expect(await validateTaskModel(nonRecommendedRoute)).toBe(true);
  });
});
