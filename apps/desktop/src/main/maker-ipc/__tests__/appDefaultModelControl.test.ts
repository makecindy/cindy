import type { ModelRoute } from '@cindy/maker-shared/model-route';
import type { ProviderView } from '@cindy/model-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeAppDefaultModel, configureAppDefaultModelSelection, configureTaskModelGroupPreview, inspectAppDefaultModel, inspectTeammateModelChoices, validateTaskModel, resolveAvailableTaskModels, resolveTaskModelSelection } from '../appDefaultModelControl';
import { setNewMakerDraftCache, syncNewMakerDraftCache } from '../../maker-host/newMakerDefaultsCache';

const host = vi.hoisted(() => ({ owner: 'owner:1', enabled: true, connected: true, agents: ['codex'],
  enableSecond: false, providers: vi.fn(), remote: vi.fn(), remotePlugin: vi.fn(), pluginEngines: vi.fn((): unknown[] => []),
  modelGroups: vi.fn(() => ({ routes: [] as unknown[] })) }));
vi.mock('../../model-groups/store.js', () => ({
  readModelGroupsConfig: () => host.modelGroups(),
  readModelGroupsConfigForSelected: () => host.modelGroups(),
}));
vi.mock('../pluginEnginesIpc.js', () => ({ listPluginEngineViews: host.pluginEngines }));
vi.mock('../../remote-agent/controller/deviceCatalog.desktop.js', () => ({
  readRemoteProviderRoute: host.remote,
  readRemotePluginEngines: host.remotePlugin,
}));
vi.mock('../../maker-host/index.js', () => ({ getMakerIfReady: () => ({ listAvailableAgents: () => host.agents }) }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders: host.providers }),
}));
vi.mock('../../maker-host/model-visibility-mirror.js', () => ({
  waitForModelVisibilityMirror: async () => {}, getModelVisibilityOverride: (_a: string, _p: string, model: string) => host.enabled && (model === 'luna' || (model === 'sol' && host.enableSecond)),
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => host.owner, isAppSessionBoundaryPending: () => false,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
}));
const route = { harness: 'codex' as const, providerId: 'openai', model: 'luna', effort: 'medium', fastMode: false };
const mirror = (selectedRoute: ModelRoute = route, requestId?: string) => setNewMakerDraftCache({ selectedRoute,
  lastByVendor: {}, fastModeByModel: {}, effortByModel: {} }, host.owner, requestId);
const id = JSON.stringify(['codex', 'openai', 'luna']);

beforeEach(() => {
  host.enableSecond = false;
  host.pluginEngines.mockReset();
  host.pluginEngines.mockReturnValue([]);
  host.modelGroups.mockReset();
  host.modelGroups.mockReturnValue({ routes: [] });
  host.remotePlugin.mockReset();
  host.owner = 'owner:1'; host.enabled = true; host.connected = true; host.agents = ['codex'];
  host.providers.mockImplementation(async () => [{ id: 'openai', source: 'builtin', connected: host.connected, agents: ['codex'], routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
    models: { codex: ['luna', 'sol'].map(model => ({ id: model, status: 'active', mode: 'chat', defaultEnabled: true,
      efforts: ['low', 'medium'], defaultEffort: 'medium', supportsFastMode: true })) } }] as ProviderView[]);
  mirror();
});
afterEach(() => { configureAppDefaultModelSelection(null); configureTaskModelGroupPreview(null); vi.useRealTimers(); });

// Companion creation validates the chosen plugin model even on a computer with no built-in account.
it('validates the offered companion model on its host without adding it to application defaults', async () => {
  const plugin = { harness: 'acp' as const, providerId: 'acp-plugin:sample:engine', model: 'chosen', effort: 'high', fastMode: false };
  host.pluginEngines.mockReturnValue([{ providerId: plugin.providerId, availability: { state: 'available' },
    models: [{ id: 'chosen', efforts: ['high'] }] }]);
  host.connected = false;
  expect(await resolveAvailableTaskModels([plugin, { ...plugin, model: 'missing' }])).toEqual([plugin, null]);
  expect(await inspectAppDefaultModel()).toMatchObject({ current: route, available: [] });
  host.pluginEngines.mockReturnValue([]);
  expect(await validateTaskModel(plugin)).toBe(false);
});

// 依据：用户反馈伙伴自己改模型（update_teammate_profile，id 来自 get_app_default_model）选不到插件引擎，设置页却能选。
// 覆盖缺口：伙伴工具的可选列表只来自应用默认模型目录，从不含插件引擎。最小失败输入（unit）：本机一个可用引擎
// （有模型与只有默认模型各一）、一个已隐藏、一个不可用；再用插件引擎 id 改应用默认。
it('offers this computer\'s plugin engines to a teammate chain, never to the application default', async () => {
  host.pluginEngines.mockReturnValue([
    { providerId: 'acp-plugin:agy:agy', name: 'Antigravity', availability: { state: 'available' },
      models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'high', 'bogus'] }] },
    { providerId: 'acp-plugin:dsh:dsh', name: 'DSH', availability: { state: 'unknown' }, models: [] },
    { providerId: 'acp-plugin:shared:x', name: 'Shared', defaultModelAllowed: false, availability: { state: 'available' }, models: [{ id: 'only', displayName: 'Only' }] },
    { providerId: 'acp-plugin:hidden:x', name: 'Hidden', hidden: true, availability: { state: 'available' }, models: [{ id: 'm', displayName: 'M' }] },
    { providerId: 'acp-plugin:off:x', name: 'Off', availability: { state: 'unavailable' }, models: [{ id: 'm', displayName: 'M' }] },
  ]);
  const { available } = await inspectTeammateModelChoices();
  const engines = available.filter(item => item.route.harness === 'acp');
  expect(engines).toEqual([
    // Review (#12295): the engine default stays offered after the engine reports models, so a chain
    // saved with it can still be edited.
    expect.objectContaining({ id: JSON.stringify(['acp', 'acp-plugin:agy:agy', 'default']), teammateOnly: true }),
    expect.objectContaining({ id: JSON.stringify(['acp', 'acp-plugin:agy:agy', 'gemini-3-pro']), teammateOnly: true, engine: 'Antigravity',
      displayName: 'Gemini 3 Pro', efforts: ['low', 'high'], supportsFastMode: false,
      route: { harness: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: '', fastMode: false } }),
    expect.objectContaining({ id: JSON.stringify(['acp', 'acp-plugin:dsh:dsh', 'default']), teammateOnly: true,
      route: { harness: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'default', effort: '', fastMode: false } }),
    expect.objectContaining({ id: JSON.stringify(['acp', 'acp-plugin:shared:x', 'only']), teammateOnly: true }),
  ]);
  expect(available.some(item => item.id === id)).toBe(true);
  expect((await inspectAppDefaultModel()).available.map(item => item.route.harness)).toEqual(['codex']);
  await expect(changeAppDefaultModel(engines[0]!.id)).rejects.toThrow();
});

// 依据：伙伴允许选择同账号远程电脑或好友分享的插件供应商，不要求本机安装同名插件。
// 覆盖缺口：resolveAvailableTaskModels 此前对带 agentDeviceId 的 acp 路由一律返回 null。
// 最小失败输入：本机无插件，校验 share:friend 与 other-device 上的 acp 路由；tier：unit。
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
  expect(host.remotePlugin.mock.calls).toEqual([['share:friend'], ['other-device']]);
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
      // Non-selected picker edits live in provider memory, not the draft's old per-model tables.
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

// A shared account is independent of the recipient's installed harnesses and local credentials.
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

// Unit: native provider disable differs from picker visibility. Once AI can
// disable a model, a still-visible old picker row must not admit it as a default.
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

// 依据：用户把伙伴切回跟随全局默认（模型组）或选可用模型组时提示「伙伴的模型没有保存，请重试」。
// 覆盖缺口：resolveAvailableTaskModels / validateTaskModel 忽略 modelGroup，只校验存下的具体兜底模型，
// 兜底源断开或模型在单供应商里隐藏时误拒。最小失败输入（unit）：带 modelGroup 的路由（兜底源断开/隐藏 + 组预览返回可用源、
// 组预览为 null/抛错、预览期间切换账号）。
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
      // A healthy model group resolves without falling through to local provider visibility checks.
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

  // 2026-12-02 回归：get_app_default_model(includeCustomRoutes) 与伙伴模型候选必须把自定义路由排在最前，
  // 且 changeAppDefaultModel 支持通过 model-group:<routeId> 切换应用默认模型。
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

    // 内部默认调用仍只返回具体内置模型，不破坏已有调用方。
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
    // Unit regression for model-groups §6: route-only selection never exercised the false effort override.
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
});
