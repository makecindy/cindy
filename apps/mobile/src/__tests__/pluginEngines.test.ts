/**
 * 手机选择 / 使用被控电脑上的插件引擎(Desktop docs/plans/acp-plugin-bridge.md，第二期第二项)。
 *
 * 测试价值
 * - 生产入口与可观察结果：transport 的 listPluginEngines(经 device-link invoke)、sessions:patched 意图
 *   拆分(sessionAgentSwitchIntentPatch，store 入口同一函数)、新建任务的 create-session 参数
 *   (buildRemoteCreateSessionOptions + applyPluginEnginePick)、插件引擎任务的能力视图与选择器分组；
 *   看发出的参数、写进会话的字段与选择器行。
 * - 规则依据：2026-11-19 用户要求手机能正确选到插件引擎；协议兼容规则要求新手机连旧电脑时入口隐藏、
 *   不发 'acp'，旧意图链路看不到 'acp'。
 * - 现有覆盖缺口：手机此前不认识插件引擎：没有引擎列表读取，'acp' 意图被当成 Claude Code 展示，
 *   新建只能发三种内置引擎。
 * - 最小失败输入：旧电脑回 CHANNEL_NOT_ALLOWED 时列表不为空 / 抛错；不带引擎标识的 'acp' 意图被接受；
 *   插件引擎任务的 create 参数仍带内置 agentKind、Fast 或另一台电脑的位置；能力视图带 Fast / 计划模式；
 *   不可用的引擎能被选中。
 * - tier：unit(纯函数与注入 invoke 的 transport，无原生依赖)。
 */
import { describe, expect, it, vi } from 'vitest';

import { sharedTaskHostPeer } from '@cindy/device-link';
import { ANTIGRAVITY_MARK_DATA_URL, GOOGLE_GEMINI_MARK_DATA_URL, pluginEngineHarnessIconDataUrl, pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
  applyPluginEnginePick,
  applyRemoteAgentPick,
  buildRemoteCreateSessionOptions,
  type NewSessionDraft,
} from '@/session/newSession';
import {
  buildPluginEngineGroups,
  CONTROLLED_CATALOG_FAILURE_BACKOFF_MS,
  formatPluginEngineModelQuota,
  formatPluginEnginePickerQuota,
  MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS,
  getCachedControlledPluginEngines,
  hasSettledControlledPluginEngineCatalogue,
  hasSettledPluginEngineCatalogue,
  getCachedPluginEngines,
  invalidateControlledPluginEnginesCache,
  invalidatePluginEnginesCache,
  isPluginEngineSwitchSourceAllowed,
  isPureHostRoutedPluginEngine,
  loadControlledPluginEngineLocations,
  loadControlledPluginEngines,
  loadPluginEngines,
  prefetchControlledPluginEngineIcons,
  prefetchPluginEngineIcons,
  normalizeOfferedRemotePluginEngines,
  normalizePluginEngines,
  parseControlledModelLocations,
  pluginEngineChoiceKey,
  pluginEngineExecutionDeviceId,
  pluginEngineSessionCapabilities,
  resetControlledPluginEnginesBackoff,
  retainActiveControlledPluginEngineReader,
  resolveMobilePluginEngineFavorite,
  resolveNewSessionPluginEngineSelection,
  matchesPluginEngineFavoriteQuery,
  setCachedPluginEngines,
  setMobileAppForegroundForPluginEngines,
  type MobilePluginEngine,
} from '@/session/pluginEngines';
import { sessionAgentSwitchIntentPatch } from '@/session/sessionAgentSwitch';

const DSH = 'acp-plugin:_ns__local__dsh-acp:dsh';
const desktopView = {
  key: '_ns__local__dsh-acp:dsh',
  providerId: DSH,
  ghostId: '_ns__local__dsh-acp',
  harnessId: 'dsh',
  name: 'DeepSeek Harness',
  iconDataUrl: 'data:image/png;base64,AAAA',
  availability: { state: 'available', version: '0.2.2' },
  models: [{ id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high' }],
  permissionModes: [
    { id: 'default', displayName: 'Default' },
    { id: 'plan', displayName: 'Plan' },
    { id: 'bypassPermissions', displayName: 'Allow all' },
  ],
  defaultPermissionMode: 'default',
};

// Unit / #12735: old desktops can send generic engine IDs and stale artwork
// to the model picker and task metadata. The exact engine name normalizes the
// provider identity to Google Gemini without changing the task-row harness.
it('projects the legacy Antigravity engine as Google Gemini and preserves other artwork', () => {
  const legacy = { ...desktopView, providerId: 'acp-plugin:legacy:cli', ghostId: 'legacy', name: 'Antigravity' };
  const [antigravity, other] = normalizePluginEngines([legacy, desktopView]);
  expect(antigravity?.name).toBe('Google Gemini');
  expect(antigravity?.iconDataUrl).toBe(GOOGLE_GEMINI_MARK_DATA_URL);
  const [roundTripped] = normalizePluginEngines([antigravity]);
  expect(pluginEngineHarnessName(roundTripped!)).toBe('Antigravity');
  expect(pluginEngineHarnessIconDataUrl(roundTripped!)).toBe(ANTIGRAVITY_MARK_DATA_URL);
  expect(other?.iconDataUrl).toBe(desktopView.iconDataUrl);
});

describe('reading the engines of the controlled computer', () => {
  it('reads the list over device-link and keeps only well-formed engines', async () => {
    const invoke = vi.fn(async () => [
      desktopView,
      { ...desktopView, providerId: 'anthropic', name: 'Not an engine' },
      { providerId: 'acp-plugin:broken', name: 'No harness id' },
      'garbage',
    ]) as unknown as RemoteInvoke;
    const engines = await createMobileMakerTransport({ deviceId: 'desk', invoke }).listPluginEngines();
    expect(invoke).toHaveBeenCalledWith('desk', 'maker:list-plugin-engines', []);
    expect(engines).toEqual([expect.objectContaining({
      providerId: DSH, name: 'DeepSeek Harness', iconDataUrl: 'data:image/png;base64,AAAA',
      models: [{ id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high' }],
      defaultPermissionMode: 'default',
    })]);
  });

  it('reads usage from the named computer only and keeps it out of shared tasks', async () => {
    const data = { updatedAt: 1234, balances: [{ currency: 'USD', amount: '0' }] };
    const invoke = vi.fn(async () => ({ ...data, identity: 'private' })) as unknown as RemoteInvoke;
    const maker = createMobileMakerTransport({ deviceId: 'desk', invoke });
    expect(await maker.getPluginEngineUsage('demo:engine')).toEqual(data);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('desk', 'maker:get-plugin-engine-usage', ['demo:engine']);
    const guest = createMobileMakerTransport({ deviceId: sharedTaskHostPeer('task', 'desk'), invoke });
    expect(await guest.getPluginEngineUsage('demo:engine')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  // Reopening a menu creates a new transport. The account, computer and engine still own
  // one request until the minute expires; expiry while hidden does not start a refresh.
  it('shares a usage read between menus and expires it without a background invoke', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(async () => ({ updatedAt: 1234, balances: [{ currency: 'USD', amount: '0' }] })) as unknown as RemoteInvoke;
      const read = (deviceId = 'menu-desk', key = 'demo:engine') =>
        createMobileMakerTransport({ deviceId, invoke }).getPluginEngineUsage(key);
      const [a, b] = await Promise.all([read(), read()]);
      expect(a).toEqual(b);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(await read()).toEqual(a);
      expect(invoke).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(await read()).toEqual(a);
      expect(invoke).toHaveBeenCalledTimes(2);
      await Promise.all([read('other-desk'), read('menu-desk', 'demo:other')]);
      expect(invoke).toHaveBeenCalledTimes(4);
      setCachedPluginEngines('menu-desk', [], false);
      await read();
      await read('other-desk');
      expect(invoke).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  // Unit, #11563: model discovery previously discarded every menu's pending balance.
  // Keep the reporting engine's reply while rejecting the other engine's old reply after regrant.
  it('preserves a pending balance only for engines that keep reporting it', async () => {
    const device = 'changing-catalogue';
    const second = { ...desktopView, providerId: 'acp-plugin:second:engine' };
    const catalogue = (reportsUsage: boolean) => normalizePluginEngines([
      { ...desktopView, reportsUsage: true }, { ...second, reportsUsage },
    ]);
    const [first, other] = catalogue(true);
    setCachedPluginEngines(device, catalogue(true), true);
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const invoke = vi.fn(() => pending) as unknown as RemoteInvoke;
    const maker = createMobileMakerTransport({ deviceId: device, invoke });
    const keep = maker.getPluginEngineUsage(first!.key);
    const revoke = maker.getPluginEngineUsage(other!.key);
    await Promise.resolve();
    setCachedPluginEngines(device, catalogue(false), true);
    setCachedPluginEngines(device, catalogue(true), true);
    const balance = { updatedAt: 1234, balances: [{ currency: 'USD', amount: '0' }] };
    finish(balance);
    expect(await Promise.all([keep, revoke])).toEqual([balance, null]);
    expect(await maker.getPluginEngineUsage(first!.key)).toEqual(balance);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('treats an older computer without the channel as having no engines', async () => {
    const invoke = vi.fn(async () => {
      throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] maker:list-plugin-engines'), { code: 'CHANNEL_NOT_ALLOWED' });
    }) as unknown as RemoteInvoke;
    const maker = createMobileMakerTransport({ deviceId: 'old-desk', invoke });
    await expect(maker.listPluginEngines()).resolves.toEqual([]);
    await expect(maker.refreshPluginEngines()).resolves.toBeUndefined();
    await expect(maker.getPluginEngineUsage("demo:engine")).resolves.toBeNull();
  });

  // Unit, #11563: a failed refresh used to look like a real empty catalogue,
  // hiding a working engine's quota. An actual empty reply still withdraws it.
  it('keeps the last known usage capability through a temporary connection failure', async () => {
    setMobileAuthOwner('catalogue-owner');
    const deviceId = 'interrupted-refresh';
    try {
      const invoke = vi.fn().mockResolvedValueOnce([{ ...desktopView, reportsUsage: true }])
        .mockRejectedValueOnce(new Error('connection unavailable')).mockResolvedValueOnce([]);
      const maker = createMobileMakerTransport({ deviceId, invoke });
      await loadPluginEngines(deviceId, maker);
      await loadPluginEngines(deviceId, maker);
      expect(getCachedPluginEngines(deviceId)[0]?.reportsUsage).toBe(true);
      await loadPluginEngines(deviceId, maker);
      expect(getCachedPluginEngines(deviceId)).toEqual([]);
    } finally {
      setMobileAuthOwner(null);
    }
  });

  // The catalogue may contain private model names and plugin metadata. An old account's
  // unresolved list must neither be reused nor publish into the next account's picker.
  it('discards a late engine list when the mobile account changes', async () => {
    setMobileAuthOwner('older-account');
    const [oldEngine] = normalizePluginEngines([desktopView]);
    let finishOld!: (engines: MobilePluginEngine[]) => void;
    const oldRequest = new Promise<MobilePluginEngine[]>((resolve) => { finishOld = resolve; });
    const refreshPluginEngines = vi.fn(async () => undefined);
    const deviceId = 'same-catalogue-device';
    try {
      const before = loadPluginEngines(deviceId, { listPluginEngines: () => oldRequest, refreshPluginEngines });
      setMobileAuthOwner('current-account');
      const listPluginEngines = vi.fn(async () => []);
      const after = loadPluginEngines(deviceId, { listPluginEngines, refreshPluginEngines });
      finishOld([oldEngine!]);
      await Promise.all([before, after]);
      expect(listPluginEngines).toHaveBeenCalledOnce();
      expect(getCachedPluginEngines(deviceId)).toEqual([]);
    } finally {
      setMobileAuthOwner(null);
    }
  });
});

describe('the pending engine switch the computer projects', () => {
  it('routes a plugin-engine intent to its own field and keeps built-in intents unchanged', () => {
    expect(sessionAgentSwitchIntentPatch({ targetAgentKind: 'acp', model: 'deepseek-v4', providerId: DSH, effort: 'max' }))
      .toEqual({ agentSwitchIntent: null, pluginEngineSwitchIntent: { providerId: DSH, model: 'deepseek-v4', effort: 'max' } });
    expect(sessionAgentSwitchIntentPatch({ targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null }))
      .toEqual({ agentSwitchIntent: { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null }, pluginEngineSwitchIntent: null });
    // Without the engine identity an 'acp' intent is not an intent at all.
    expect(sessionAgentSwitchIntentPatch({ targetAgentKind: 'acp', model: 'default', providerId: 'openai' }))
      .toEqual({ agentSwitchIntent: null, pluginEngineSwitchIntent: null });
  });

  // PR #13360, unit: the public patch used by history and push must preserve
  // progress for the plugin picker too. Existing location cases never carried
  // preparation fields; one preparing -> failed patch covers the dropped state.
  it('retains preparation progress and failure details in the plugin selection patch', () => {
    const choice = { targetAgentKind: 'acp', model: 'deepseek-v4', providerId: DSH };
    for (const preparation of ['preparing', 'failed'] as const) {
      const { agentSwitchIntent, pluginEngineSwitchIntent } = sessionAgentSwitchIntentPatch({
        ...choice, preparation, ...(preparation === 'failed' ? { preparationError: 'target unavailable' } : {}),
        resumeFallbackRecovery: { handoff: 'host-only' },
      });
      expect(agentSwitchIntent).toBeNull();
      expect(pluginEngineSwitchIntent).toEqual({ providerId: DSH, model: choice.model, preparation,
        ...(preparation === 'failed' ? { preparationError: 'target unavailable' } : {}) });
    }
  });

  // The store receives a scoped ACP intent over the existing task patch. The picker must
  // distinguish another computer from an explicit return home or a legacy omitted device.
  it.each([
    [{ agentDeviceId: 'studio' }, 'studio'],
    [{ agentDeviceId: null }, null],
    [{}, 'original'],
  ] as const)('keeps the execution computer for %j', (location, expectedDeviceId) => {
    const { pluginEngineSwitchIntent } = sessionAgentSwitchIntentPatch({
      targetAgentKind: 'acp', model: 'deepseek-v4', providerId: DSH, ...location,
    });
    expect(pluginEngineSwitchIntent).toEqual({ providerId: DSH, model: 'deepseek-v4', ...location });
    expect(pluginEngineExecutionDeviceId('original', pluginEngineSwitchIntent)).toBe(expectedDeviceId);
  });
});

describe('creating a task on a plugin engine', () => {
  const draft: NewSessionDraft = {
    agentKind: 'claude-code', workspaceKind: 'project', workingDir: '/repo', model: 'claude-fable-5',
    providerId: 'xd', effort: 'high', permissionMode: 'bypassPermissions', fastMode: true, firstMessage: 'hi',
    agentDeviceId: 'mac-mini',
  };

  it('sends the engine fields instead of the built-in route, on this computer and without Fast', () => {
    const opts = buildRemoteCreateSessionOptions(applyPluginEnginePick(draft, {
      providerId: DSH, model: 'deepseek-v4', effort: 'max', permissionMode: 'default',
    }));
    expect(opts).toMatchObject({
      agentKind: 'acp', providerId: DSH, model: 'deepseek-v4', effort: 'max', permissionMode: 'default',
      fastMode: false, workspaceKind: 'project', workingDir: '/repo',
    });
    expect(opts).not.toHaveProperty('agentDeviceId');
  });

  it('creates a task with the bound host source and concrete model of a catalog-less harness', () => {
    const engines = normalizePluginEngines([{
      ...desktopView,
      models: [],
      defaultModelAllowed: false,
      hostModelRouting: { protocols: ['openai-chat'], providers: ['xai'] },
    }]);
    const providerId = DSH + '@xai';
    const model = 'grok-4';
    const active = resolveNewSessionPluginEngineSelection(engines, { providerId, modelId: model, effort: 'high' }, 'default');
    expect(active?.engine.providerId).toBe(DSH);
    expect(buildRemoteCreateSessionOptions(applyPluginEnginePick(draft, active ? {
      providerId: active.providerId, model: active.modelId, effort: active.effort ?? '', permissionMode: active.permissionMode,
    } : null))).toMatchObject({ agentKind: 'acp', providerId, model, effort: 'high' });
    expect(resolveNewSessionPluginEngineSelection(engines, { providerId, modelId: model }, 'default')?.effort).toBeNull();
  });

  // 静态声明 hostModelRoutingDeclared（即使 CLI 尚未安装）被识别为纯宿主路由 Harness，
  // 同时带有 accounts（如 Antigravity / Google Gemini）或自有模型的引擎不被误判为纯 Harness。tier: unit。
  it('classifies declared pure host-routed harnesses while preserving account-backed and standalone engines', () => {
    const [grokUnavailable, agyAccounts, dshStandalone] = normalizePluginEngines([
      {
        ...desktopView,
        providerId: 'acp-plugin:grok-acp:grok',
        name: 'Grok Harness',
        models: [],
        availability: { state: 'unavailable', message: 'not-installed' },
        hostModelRoutingDeclared: true,
      },
      {
        ...desktopView,
        providerId: 'acp-plugin:cindy-antigravity-acp:agy',
        name: 'Antigravity',
        models: [],
        accounts: { methods: [{ id: 'google', label: 'Google', kind: 'browser' }] },
        hostModelRoutingDeclared: true,
      },
      desktopView,
    ]);
    expect(isPureHostRoutedPluginEngine(grokUnavailable!)).toBe(true);
    expect(isPureHostRoutedPluginEngine(agyAccounts!)).toBe(false);
    expect(isPureHostRoutedPluginEngine(dshStandalone!)).toBe(false);
  });

  it.each([{ disabledModels: desktopView.models }, { standaloneProvider: true }])('keeps a routed provider with no enabled model: %o', providerEvidence => {
    const [engine] = normalizePluginEngines([{
      ...desktopView,
      models: [],
      hostModelRouting: { protocols: ['openai-responses'] },
      hostModelRoutingDeclared: true,
      ...providerEvidence,
    }]);
    expect(isPureHostRoutedPluginEngine(engine!)).toBe(false);
    expect(engine?.hostModelRouting?.protocols).toEqual(['openai-responses']);
  });

  // 桌面对插件引擎隐藏额外目录、引擎也不接受；手机此前仍把记住的额外目录带进创建。最小失败输入：extraDirs=['/docs']。
  it('does not send extra directories the engine cannot use', () => {
    const opts = buildRemoteCreateSessionOptions(applyPluginEnginePick({ ...draft, extraDirs: ['/docs'] }, {
      providerId: DSH, model: 'deepseek-v4', effort: '', permissionMode: 'default',
    }));
    expect(opts).not.toHaveProperty('extraDirs');
    expect(buildRemoteCreateSessionOptions({ ...draft, extraDirs: ['/docs'] })).toMatchObject({ extraDirs: ['/docs'] });
  });

  it('leaves the built-in options untouched when no engine is picked', () => {
    expect(buildRemoteCreateSessionOptions(applyPluginEnginePick(draft, null))).toMatchObject({
      agentKind: 'claude-code', providerId: 'xd', model: 'claude-fable-5', fastMode: true, agentDeviceId: 'mac-mini',
    });
  });

  // 2026-12-01 防御性回归：若草稿曾残留 pluginEngine，取消插件引擎或改选远程内置模型后不得继续幽灵发送 acp。
  // 最小失败输入：带 pluginEngine + agentDeviceId 的草稿经 applyPluginEnginePick(_, null) 或 applyRemoteAgentPick(_, remote)。
  it('clears a stale pluginEngine when switching back to a local or remote built-in model', () => {
    const poisoned = applyPluginEnginePick(draft, {
      providerId: DSH, model: 'deepseek-v4', effort: 'high', permissionMode: 'default', agentDeviceId: 'mac-studio',
    });
    const localOpts = buildRemoteCreateSessionOptions(applyPluginEnginePick(poisoned, null));
    expect(localOpts).toMatchObject({
      agentKind: 'claude-code', providerId: 'xd', model: 'claude-fable-5', fastMode: true,
    });
    expect(localOpts).not.toHaveProperty('agentDeviceId');

    const remoteOpts = buildRemoteCreateSessionOptions(
      applyPluginEnginePick(
        applyRemoteAgentPick(poisoned, {
          deviceId: 'mac-mini', agentKind: 'codex', model: 'gpt-6', providerId: 'openai', effort: 'medium', fastMode: false,
        }),
        null,
      ),
    );
    expect(remoteOpts).toMatchObject({
      agentKind: 'codex', providerId: 'openai', model: 'gpt-6', effort: 'medium', fastMode: false, agentDeviceId: 'mac-mini',
    });
  });
});

describe('a task running on a plugin engine', () => {
  const [engine] = normalizePluginEngines([desktopView]) as [MobilePluginEngine];
  const labels = { defaultModel: 'Default model', effort: (id: string) => `level:${id}` };

  it('shows the engine models, levels and modes, keeps host switches, has no Fast, and enables plan mode only when declared', () => {
    const host = {
      availableModels: [{ id: 'claude-fable-5', label: 'Fable', efforts: ['high'], effortDisplayNames: {}, defaultEffort: 'high', supportsFastMode: true }],
      effortLevels: [], permissionModes: [{ id: 'acceptEdits', label: 'Accept edits' }],
      hasFastMode: true, planModeSupported: true, supportsSessionAgentSwitch: true,
    };
    const caps = pluginEngineSessionCapabilities(host, engine, labels);
    expect(caps).toMatchObject({
      hasFastMode: false, planModeSupported: true, supportsSessionAgentSwitch: true,
      permissionModes: [{ id: 'default' }, { id: 'plan' }, { id: 'bypassPermissions' }],
    });
    expect(caps.availableModels).toEqual([expect.objectContaining({
      id: 'deepseek-v4', label: 'DeepSeek-V4-Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high', supportsFastMode: false,
    })]);
    const [withoutPlan] = normalizePluginEngines([{
      ...desktopView,
      permissionModes: [{ id: 'default', displayName: 'Default' }, { id: 'bypassPermissions', displayName: 'Allow all' }],
    }]) as [MobilePluginEngine];
    expect(pluginEngineSessionCapabilities(host, withoutPlan, labels).planModeSupported).toBe(false);

    const [fallbackOnly] = normalizePluginEngines([{
      ...desktopView,
      permissionModes: [],
    }]) as [MobilePluginEngine];
    expect(fallbackOnly.permissionModes.map((m) => m.id)).toEqual(['ask', 'auto', 'bypassPermissions']);
  });

  // 2026-11-20 用户反馈：只安装了插件但尚未登录/不可用(unavailable)的引擎不在模型选择器里占位；仅当前已选该引擎时保留提示。
  // An explicitly closed default is absent even with an empty catalog (unit, mobile picker).
  it('does not recreate a default when the host has turned it off', () => {
    const engines = normalizePluginEngines([{ ...desktopView, models: [], defaultModelAllowed: false }]);
    expect(engines[0]).toMatchObject({ defaultModelAllowed: false, models: [] });
    expect(buildPluginEngineGroups({ engines, active: null }, '', { ...labels, unavailable: () => '' })).toEqual([]);
  });

  it('omits an unavailable engine unless it is already the active selection', () => {
    const [unavailable] = normalizePluginEngines([{ ...desktopView, providerId: 'acp-plugin:_ns__local__agy:agy',
      name: 'Antigravity', availability: { state: 'unavailable', message: 'Install agy' } }]);
    const groups = buildPluginEngineGroups({ engines: [unavailable!, engine], active: { providerId: DSH, modelId: 'deepseek-v4' } }, '', {
      ...labels,
      unavailable: (name, hint) => `${name} unavailable: ${hint}`,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.rows[0]).toMatchObject({ disabled: false, selected: true, effort: 'high', effortLabel: 'level:high' });

    const activeUnavailable = buildPluginEngineGroups(
      { engines: [unavailable!], active: { providerId: unavailable!.providerId, modelId: 'default' } },
      '',
      { ...labels, unavailable: (name, hint) => `${name} unavailable: ${hint}` },
    );
    expect(activeUnavailable[0]?.rows[0]).toMatchObject({ disabled: true, notice: 'Google Gemini unavailable: Install agy', selected: true });
    expect(buildPluginEngineGroups({ engines: [engine], active: null }, 'nothing matches', {
      ...labels, unavailable: () => '',
    })).toEqual([]);
  });

  // 2026-11-22：电脑上的「设置 → 模型供应商」可以把插件引擎从模型选择器中隐藏(引擎列表追加可选 hidden)。
  // 生产入口：normalizePluginEngines(device-link 回包) + buildPluginEngineGroups(选择器分组)。
  // 依据：隐藏只改陈列，Desktop 与 Mobile 选择器同一口径，已选着它的任务照常显示。此前的用例没有这个字段。
  // 最小失败输入：隐藏的引擎仍列在选择器里；当前任务选着的引擎被隐藏后选不中 / 不显示；hidden 不是 true 也被隐藏。
  it('omits an engine hidden on its computer unless the task is already on it', () => {
    const [hidden, notHidden] = normalizePluginEngines([
      { ...desktopView, hidden: true },
      { ...desktopView, providerId: 'acp-plugin:_ns__local__agy:agy', name: 'Antigravity', hidden: 'yes' },
    ]);
    expect(hidden).toMatchObject({ providerId: DSH, hidden: true });
    expect(notHidden).not.toHaveProperty('hidden');
    const picker = (active: { providerId: string; modelId: string } | null) =>
      buildPluginEngineGroups({ engines: [hidden!, notHidden!], active }, '', { ...labels, unavailable: () => '' })
        .map((group) => group.title);
    expect(picker(null)).toEqual(['Google Gemini']);
    expect(picker({ providerId: DSH, modelId: 'deepseek-v4' })).toEqual(['DeepSeek Harness', 'Google Gemini']);
  });

  // Unit: Mobile model picker plugin engine group header + Sources quota formatting aligned
  // with built-in subscription providers (weekly primary %, reset-soon countdown, Sources
  // `[countdown, remaining]` order, expired fallback to currency balance, and depleted warning).
  // Minimal failing input: weekly window ignored in favor of 5h or balance-only returns undefined.
  it('formats plugin engine picker quota from weekly window (with reset-soon metadata) or currency balance', () => {
    const now = 1_700_000_000_000;
    const countdown = (resetsAtSec: number) => `${Math.round((resetsAtSec * 1000 - now) / 3_600_000)}h`;
    expect(formatPluginEnginePickerQuota({
      updatedAt: now,
      windows: [
        { label: 'Weekly', remainingPercent: 80, resetsAt: now + 24 * 3_600_000 },
        { label: '5h', remainingPercent: 20, resetsAt: now + 2 * 3_600_000 },
        { label: 'Expired', remainingPercent: 0, resetsAt: now - 1000 },
      ],
    }, now, 'en-US', countdown, {
      formatRemaining: (percent) => `${percent}% left`,
      formatResetIn: (duration) => `Resets in ${duration}`,
      resetSoonLabel: 'Resets soon',
    })).toEqual({
      summary: '80%',
      sourceLabel: '24h · 80% left',
      remaining: 80,
      level: 'normal',
      resetSoon: true,
      reset: { remaining: 80, time: '24h', level: 'warn' },
      resetParts: ['Resets in ', ''],
      resetDescription: 'Resets in 24h · 80% left',
      accessibilityLabel: 'Weekly · 80% left · Resets soon · Resets in 24h',
    });

    // Multi-group plugin engine (Antigravity): Gemini and Claude & GPT stay separate.
    const agyUsage = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', remainingPercent: 89, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Gemini Models · 5h', remainingPercent: 8.4, resetsAt: now + 3_600_000 },
        { label: 'Claude and GPT models · weekly', remainingPercent: 84.09, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', remainingPercent: 100 },
      ],
    };
    // Each pool keeps its own weekly-first value; Gemini's 5h at 8% only raises that pool to warn.
    expect(formatPluginEnginePickerQuota(agyUsage, now, 'en-US', countdown)).toEqual({
      summary: 'Gemini 89% · Claude & GPT 84%',
      sourceLabel: 'Gemini 89% · Claude & GPT 84%',
      remaining: 84,
      level: 'warn',
      accessibilityLabel: 'Gemini · 89% · 144h · Claude & GPT · 84% · 144h',
      isMultiGroup: true,
      groups: [
        {
          id: 'label:gemini models',
          label: 'Gemini',
          remaining: 89,
          level: 'warn',
          reset: '144h',
          summary: '89% · 144h',
          accessibilityLabel: 'Gemini · 89% · 144h',
        },
        {
          id: 'label:claude and gpt models',
          label: 'Claude & GPT',
          remaining: 84,
          level: 'normal',
          reset: '144h',
          summary: '84% · 144h',
          accessibilityLabel: 'Claude & GPT · 84% · 144h',
        },
      ],
    });
    // Focused narrowing for model picker headers: viewing Gemini models surfaces only Gemini,
    // and an exhausted 5h pool surfaces calm neutral status text instead of hiding behind 50% or red.
    const partialExhaustedUsage = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', remainingPercent: 19, resetsAt: now + 4 * 24 * 3_600_000 },
        { label: 'Gemini Models · 5h', remainingPercent: 97, resetsAt: now + 3 * 3_600_000 },
        { label: 'Claude and GPT models · weekly', remainingPercent: 50, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', remainingPercent: 0, resetsAt: now + 92 * 60_000 },
      ],
    };
    expect(formatPluginEnginePickerQuota(
      partialExhaustedUsage,
      now,
      'en-US',
      countdown,
      undefined,
      {
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
          { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
        ],
        activeModelId: 'gemini-4-neon',
      },
    )).toMatchObject({
      summary: 'Gemini 19%',
      remaining: 19,
      level: 'warn',
      groups: [{ id: 'label:gemini models', label: 'Gemini', remaining: 19 }],
    });
    expect(formatPluginEnginePickerQuota(
      partialExhaustedUsage,
      now,
      'en-US',
      countdown,
      {
        formatResetIn: (duration) => `Resets in ${duration}`,
        exhaustedLabel: 'Quota exhausted',
        fallbackWindowLabel: (minutes, raw) => (minutes === 300 ? '5 hours' : raw),
      },
      {
        models: [{ id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' }],
        activeModelId: 'claude-opus-4-6',
      },
    )).toMatchObject({
      summary: 'Claude & GPT · 5 hours · Quota exhausted · Resets in 2h',
      level: 'normal',
      groups: [{
        id: 'label:claude and gpt models',
        label: 'Claude & GPT',
        remaining: 50,
        level: 'normal',
        statusText: '5 hours · Quota exhausted · Resets in 2h',
      }],
    });
    // Sources page (unfocused) prioritizes still-available pools for bar remaining (Gemini 50%, not exhausted Claude 10%).
    expect(formatPluginEnginePickerQuota(
      {
        updatedAt: now,
        windows: [
          { label: 'Gemini Models · weekly', remainingPercent: 50, resetsAt: now + 4 * 24 * 3_600_000 },
          { label: 'Claude and GPT models · weekly', remainingPercent: 10, resetsAt: now + 6 * 24 * 3_600_000 },
          { label: 'Claude and GPT models · 5h', remainingPercent: 0, resetsAt: now + 92 * 60_000 },
        ],
      },
      now,
      'en-US',
      countdown,
    )).toMatchObject({
      remaining: 50,
      level: 'normal',
    });
    // When the focused pool has expired while another pool stays live, return undefined instead of leaking the other pool.
    expect(formatPluginEnginePickerQuota(
      {
        updatedAt: now,
        windows: [
          { label: 'Gemini Models · weekly', remainingPercent: 19, resetsAt: now - 60_000 },
          { label: 'Claude and GPT models · weekly', remainingPercent: 50, resetsAt: now + 6 * 24 * 3_600_000 },
        ],
      },
      now,
      'en-US',
      countdown,
      undefined,
      {
        models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
        activeModelId: 'gemini-4-neon',
      },
    )).toBeUndefined();
    // Single-pool exhausted window stays calm neutral ('normal'), exposes statusText, and omits reset-soon reminders.
    expect(formatPluginEnginePickerQuota(
      {
        updatedAt: now,
        windows: [
          { label: 'Weekly', remainingPercent: 80, resetsAt: now + 24 * 3_600_000 },
          { label: '5h', remainingPercent: 0, resetsAt: now + 2 * 3_600_000 },
        ],
      },
      now,
      'en-US',
      countdown,
      {
        formatResetIn: (duration) => `Resets in ${duration}`,
        exhaustedLabel: 'Quota exhausted',
        fallbackWindowLabel: (minutes, raw) => (minutes === 300 ? '5 hours' : raw),
      },
    )).toEqual({
      summary: '5 hours · Quota exhausted · Resets in 2h',
      statusText: '5 hours · Quota exhausted · Resets in 2h',
      sourceLabel: '5 hours · Quota exhausted · Resets in 2h',
      remaining: 0,
      cycleRemaining: 80,
      level: 'normal',
      accessibilityLabel: '5 hours · Quota exhausted · Resets in 2h',
    });

    // Model rows follow their own pool (weekly-first on Mobile) and surface exhausted 5h windows instead of healthy weekly %.
    expect(formatPluginEngineModelQuota(agyUsage, 'gemini-4-neon', now, countdown, 'Gemini 4 Neon')).toBe('144h · 89%');
    expect(formatPluginEngineModelQuota(agyUsage, 'gemini-pro-orchestrator-neon', now, countdown, 'Orchestrator (Neon)')).toBe('144h · 89%');
    expect(formatPluginEngineModelQuota(agyUsage, 'claude-sonnet-5-5', now, countdown, 'Claude Sonnet 5.5')).toBe('144h · 84%');
    expect(formatPluginEngineModelQuota(agyUsage, 'gpt-oss-120b-medium', now, countdown, 'GPT-OSS 120B (Medium)')).toBe('144h · 84%');
    expect(formatPluginEngineModelQuota(partialExhaustedUsage, 'claude-opus-4-6', now, countdown, 'Claude Opus 4.6', 'Quota exhausted')).toBe('2h · Quota exhausted');

    expect(formatPluginEnginePickerQuota({
      updatedAt: now,
      windows: [{ label: 'Expired', remainingPercent: 0, resetsAt: now - 1000 }],
      balances: [{ currency: 'USD', amount: '12.50' }],
    }, now, 'en-US', countdown)).toMatchObject({
      level: 'normal',
      summary: expect.stringContaining('12.50'),
      sourceLabel: expect.stringContaining('12.50'),
    });

    expect(formatPluginEnginePickerQuota({
      updatedAt: now,
      balances: [{ currency: 'CNY', amount: '0' }],
    }, now, 'zh-CN', countdown)).toMatchObject({
      level: 'normal',
    });

    expect(formatPluginEnginePickerQuota(null, now, 'en-US', countdown)).toBeUndefined();
  });

  // 回归：Mobile 会话页的模型选择器需与 Desktop 保持一致，对除 review 外的所有任务来源开放插件引擎切换。
  it.each([
    ['desktop', true],
    ['bot', true],
    ['x', true],
    ['feishu', true],
    ['telegram', true],
    ['discord', true],
    ['discord-hook', true],
    ['slack', true],
    ['wechat', true],
    ['dingtalk', true],
    ['wecom', true],
    ['imessage', true],
    ['learn', true],
    ['cindy-make', true],
    ['scheduler', true],
    [null, true],
    ['review', false],
  ] as const)('switch source allowlist: %s -> %s', (source, allowed) => {
    expect(isPluginEngineSwitchSourceAllowed(source)).toBe(allowed);
  });

  // 生产入口：resolveMobilePluginEngineFavorite + matchesPluginEngineFavoriteQuery。
  // 规则依据：protocol-compatibility/plugin-harnesses.md「插件引擎模型收藏」— 已隐藏但可用的引擎照常解析收藏，
  // 不可用引擎、被关闭模型与 defaultModelAllowed=false 不解析也不删原收藏。
  // 覆盖缺口：此前手机端无插件引擎收藏解析逻辑。最小失败输入与 tier：unit，传入 hidden/unavailable/defaultModelAllowed=false。
  it('resolves plugin engine favorites including hidden engines while rejecting unavailable or disallowed models', () => {
    const [hidden] = normalizePluginEngines([{ ...desktopView, hidden: true }]) as [MobilePluginEngine];
    const [unavailable] = normalizePluginEngines([{
      ...desktopView,
      providerId: 'acp-plugin:_ns__local__agy:agy',
      name: 'Antigravity',
      availability: { state: 'unavailable', message: 'Install agy' },
    }]) as [MobilePluginEngine];
    const [noDefault] = normalizePluginEngines([{
      ...desktopView,
      providerId: 'acp-plugin:nodefault:cli',
      name: 'NoDefault',
      defaultModelAllowed: false,
    }]) as [MobilePluginEngine];

    const fav = {
      uid: 'fav-1',
      providerId: hidden.providerId,
      modelId: 'deepseek-v4',
      agent: 'claude-code' as const,
      effort: 'max',
      fast: false,
    };
    const resolved = resolveMobilePluginEngineFavorite(fav, [hidden, unavailable, noDefault], labels);
    expect(resolved).toMatchObject({
      key: 'fav-1',
      providerId: hidden.providerId,
      modelId: 'deepseek-v4',
      title: 'DeepSeek-V4-Pro',
      subtitle: 'DeepSeek Harness',
      effort: 'max',
      effortLabel: 'level:max',
      selected: false,
      disabled: false,
      favorite: fav,
    });
    expect(matchesPluginEngineFavoriteQuery(resolved!, 'deepseek')).toBe(true);
    expect(matchesPluginEngineFavoriteQuery(resolved!, 'nonexistent')).toBe(false);
    // Unavailable engine, missing model, and closed default do not resolve.
    expect(resolveMobilePluginEngineFavorite({ ...fav, providerId: unavailable.providerId }, [hidden, unavailable], labels)).toBeNull();
    expect(resolveMobilePluginEngineFavorite({ ...fav, modelId: 'removed' }, [hidden], labels)).toBeNull();
    expect(resolveMobilePluginEngineFavorite({ ...fav, providerId: noDefault.providerId, modelId: 'default' }, [noDefault], labels)).toBeNull();
  });

  // Unit: remote & shared plugin engines via maker:model-catalog:read (excluding built-in shares),
  // per-model quota window filtering, and agentDeviceId round-trip in create-session options.
  it('filters remote model locations, normalizes offered remote engines, and formats per-model quotas', async () => {
    const locations = parseControlledModelLocations('host-a', {
      locations: [
        { agentDeviceId: 'studio', name: 'Studio Mac' },
        {
          agentDeviceId: 'share:plugin-1',
          name: 'Alice DSH',
          favoriteSource: { shareId: 'plugin-1', memberId: 'alice', providerId: DSH, owner: { region: 'global' } },
        },
        {
          agentDeviceId: 'share:builtin-1',
          name: 'Built-in Share',
          favoriteSource: { shareId: 'builtin-1', memberId: 'bob', providerId: 'openai', owner: { region: 'global' } },
        },
      ],
    });
    expect(locations.map((loc) => loc.agentDeviceId)).toEqual(['studio', 'share:plugin-1']);

    const offered = normalizeOfferedRemotePluginEngines(
      [
        { ...desktopView, remoteUse: { supported: true, enabled: true }, hidden: true, reportsUsage: true },
        { ...desktopView, providerId: 'acp-plugin:local-only:eng', remoteUse: { supported: true, enabled: false } },
      ],
      { deviceId: 'studio', deviceName: 'Studio Mac' },
    );
    expect(offered).toHaveLength(1);
    expect(offered[0]).toMatchObject({ providerId: DSH, deviceId: 'studio', deviceName: 'Studio Mac', reportsUsage: true });
    expect(offered[0]).not.toHaveProperty('hidden');
    expect(pluginEngineChoiceKey(offered[0]!)).toBe(`studio\n${DSH}`);

    const sharedOffered = normalizeOfferedRemotePluginEngines(
      [{ ...desktopView, remoteUse: { supported: true, enabled: true }, reportsUsage: true }],
      { deviceId: 'share:plugin-1', deviceName: 'Alice DSH' },
    );
    expect(sharedOffered[0]?.reportsUsage).toBeUndefined();

    setMobileAuthOwner('remote-plugin-owner');
    try {
      const invoke = vi.fn(async () => [
        { ...desktopView, remoteUse: { supported: true, enabled: true } },
      ]) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', invoke, {
        deviceName: 'Studio Mac',
        force: true,
      });
      expect(invoke).toHaveBeenCalledWith('host-a', 'maker:model-catalog:read', [{
        op: 'read',
        agentDeviceId: 'studio',
        channel: 'maker:list-plugin-engines',
        args: [],
      }]);
      const loaded = getCachedControlledPluginEngines('host-a', 'studio');
      expect(loaded).toHaveLength(1);
      expect(loaded[0]).toMatchObject({
        providerId: DSH,
        deviceId: 'studio',
        deviceName: 'Studio Mac',
      });

      // Transient timeout keeps the last known catalog; PRECONDITION_FAILED (revoked source) evicts it.
      const timeoutInvoke = vi.fn(async () => {
        throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
      }) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', timeoutInvoke, { force: true });
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toHaveLength(1);

      const revokedInvoke = vi.fn(async () => {
        throw Object.assign(new Error('[PRECONDITION_FAILED] Model source is no longer available'), {
          code: 'PRECONDITION_FAILED',
        });
      }) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', revokedInvoke, { force: true });
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toEqual([]);
    } finally {
      setMobileAuthOwner(null);
    }

    const now = 1_700_000_000_000;
    const countdown = (resetsAtSec: number) => {
      const hours = Math.round((resetsAtSec * 1000 - now) / 3_600_000);
      return hours >= 24 ? `${Math.round(hours / 24)}d` : `${hours}h`;
    };
    const usage = {
      updatedAt: now,
      windows: [
        { label: 'V4-5h', remainingPercent: 42, resetsAt: now + 3 * 3_600_000, models: ['deepseek-v4'] },
        { label: 'Global', remainingPercent: 80, resetsAt: now + 5 * 3_600_000 },
      ],
    };
    expect(formatPluginEngineModelQuota(usage, 'deepseek-v4', now, countdown)).toBe('3h · 42%');
    // Models outside explicit scopes inherit the engine's unscoped Global window, matching built-in Claude/Codex.
    expect(formatPluginEngineModelQuota(usage, 'other-model', now, countdown)).toBe('5h · 80%');
    expect(formatPluginEngineModelQuota(usage, 'default', now, countdown)).toBeNull();
    // Strictly model-scoped snapshots never borrow another model's window.
    expect(formatPluginEngineModelQuota({
      updatedAt: now,
      windows: [{ label: 'V4-5h', remainingPercent: 42, resetsAt: now + 3 * 3_600_000, models: ['deepseek-v4'] }],
    }, 'other-model', now, countdown)).toBeNull();
    // Multi-group snapshots without `models[]` (Antigravity v0.5.0): prefer each model group's weekly window.
    const antigravityUsage = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 95, resetsAt: now + 7 * 24 * 3_600_000 },
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 4 * 3_600_000 },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 60, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', windowMinutes: 300, remainingPercent: 20, resetsAt: now + 2 * 3_600_000 },
      ],
    };
    expect(formatPluginEngineModelQuota(antigravityUsage, 'gemini-4-neon', now, countdown, 'Gemini 4 Neon')).toBe('7d · 95%');
    expect(formatPluginEngineModelQuota(antigravityUsage, 'claude-opus-4-7', now, countdown, 'Claude Opus 4.7')).toBe('6d · 60%');
    expect(formatPluginEngineModelQuota(antigravityUsage, 'unknown-model', now, countdown, 'Mystery')).toBeNull();
    // When Gemini's windows all expire while Claude/GPT stays live, Gemini and unmatched rows must return null, never Claude's quota.
    const geminiExpiredUsage = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 10, resetsAt: now - 60_000 },
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 0, resetsAt: now - 60_000 },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 60, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', windowMinutes: 300, remainingPercent: 20, resetsAt: now + 2 * 3_600_000 },
      ],
    };
    expect(formatPluginEngineModelQuota(geminiExpiredUsage, 'gemini-4-neon', now, countdown, 'Gemini 4 Neon')).toBeNull();
    expect(formatPluginEngineModelQuota(geminiExpiredUsage, 'unknown-model', now, countdown, 'Mystery')).toBeNull();
    expect(formatPluginEngineModelQuota(geminiExpiredUsage, 'claude-opus-4-7', now, countdown, 'Claude Opus 4.7')).toBe('6d · 60%');

    const remoteCreateOpts = buildRemoteCreateSessionOptions(applyPluginEnginePick({
      agentKind: 'claude-code', workspaceKind: 'project', workingDir: '/repo', model: 'claude-fable-5',
      providerId: 'xd', effort: 'high', permissionMode: 'ask', fastMode: true, firstMessage: 'hi',
    }, {
      providerId: DSH, model: 'deepseek-v4', effort: 'high', permissionMode: 'default', agentDeviceId: 'share:plugin-1',
    }));
    expect(remoteCreateOpts).toMatchObject({
      agentKind: 'acp',
      providerId: DSH,
      model: 'deepseek-v4',
      agentDeviceId: 'share:plugin-1',
      fastMode: false,
    });
  });

  // 协议兼容(plugin-harnesses.md 2026-11-30): 收到 maker:plugin-engines:changed 时保留旧缓存防闪烁、
  // 失败不清除失效标记、卸载后不发补读、并在活跃读取在途失效后自动补读一次。
  it('retains cached engines on push invalidation, keeps stale on failure, stops trailing reads when inactive, and rereads when active', async () => {
    vi.useFakeTimers();
    try {
      setMobileAuthOwner('acct-push-invalidation');
      const [engine] = normalizePluginEngines([desktopView]);
      setCachedPluginEngines('desk-push', [engine!], true);

      // Invalidating outside an in-flight read keeps cached entries visible and makes icon prefetch re-read.
      invalidatePluginEnginesCache('desk-push');
      expect(getCachedPluginEngines('desk-push')).toEqual([engine]);

      // A failed read keeps the cached list and leaves the device stale so the next prefetch retries.
      const failingList = vi.fn<() => Promise<MobilePluginEngine[]>>()
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce([engine!]);
      const failingReader = { listPluginEngines: failingList, refreshPluginEngines: async () => undefined };
      await prefetchPluginEngineIcons('desk-push', failingReader);
      expect(failingList).toHaveBeenCalledTimes(1);
      await prefetchPluginEngineIcons('desk-push', failingReader);
      expect(failingList).toHaveBeenCalledTimes(2);
      // Once succeeded for the current generation, a subsequent prefetch reuses the cache.
      await prefetchPluginEngineIcons('desk-push', failingReader);
      expect(failingList).toHaveBeenCalledTimes(2);

      // An empty catalogue (e.g. legacy host whose plugin was not yet ready) retries on full prefetch,
      // but push-driven `onlyStale` prefetch skips unrelated non-stale empty catalogues.
      setCachedPluginEngines('desk-empty', [], true);
      const emptyList = vi.fn<() => Promise<MobilePluginEngine[]>>(async () => []);
      const emptyReader = { listPluginEngines: emptyList, refreshPluginEngines: async () => undefined };
      await prefetchPluginEngineIcons('desk-empty', emptyReader, { onlyStale: true });
      expect(emptyList).toHaveBeenCalledTimes(0);
      await prefetchPluginEngineIcons('desk-empty', emptyReader);
      expect(emptyList).toHaveBeenCalledTimes(1);
      invalidatePluginEnginesCache('desk-empty');
      await prefetchPluginEngineIcons('desk-empty', emptyReader, { onlyStale: true });
      expect(emptyList).toHaveBeenCalledTimes(2);

      // Same `onlyStale` gating for controlled remote/shared routes on push invalidations.
      const controlledInvoke = vi.fn(async () => []) as unknown as RemoteInvoke;
      await prefetchControlledPluginEngineIcons('host-empty', 'studio-empty', controlledInvoke, { onlyStale: true });
      expect(controlledInvoke).toHaveBeenCalledTimes(0);
      invalidateControlledPluginEnginesCache('host-empty', 'studio-empty');
      await prefetchControlledPluginEngineIcons('host-empty', 'studio-empty', controlledInvoke, { onlyStale: true });
      expect(controlledInvoke).toHaveBeenCalledTimes(1);

      // Invalidating while an active read is in-flight queues one coalesced trailing re-read; inactive skips it.
      let resolveInactive!: (list: MobilePluginEngine[]) => void;
      const inactiveList = vi.fn<() => Promise<MobilePluginEngine[]>>()
        .mockImplementationOnce(() => new Promise<MobilePluginEngine[]>((resolve) => { resolveInactive = resolve; }));
      let stillActive = true;
      const inactiveRun = loadPluginEngines(
        'desk-push',
        { listPluginEngines: inactiveList, refreshPluginEngines: async () => undefined },
        { isActive: () => stillActive },
      );
      invalidatePluginEnginesCache('desk-push');
      stillActive = false;
      resolveInactive([engine!]);
      await inactiveRun;
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
      expect(inactiveList).toHaveBeenCalledTimes(1);

      let resolveFirst!: (list: MobilePluginEngine[]) => void;
      const updatedEngine: MobilePluginEngine = { ...engine!, name: 'DeepSeek Harness v2' };
      const listPluginEngines = vi.fn<() => Promise<MobilePluginEngine[]>>()
        .mockImplementationOnce(() => new Promise<MobilePluginEngine[]>((resolve) => { resolveFirst = resolve; }))
        .mockImplementationOnce(async () => [updatedEngine]);
      const reader = { listPluginEngines, refreshPluginEngines: async () => undefined };

      const first = loadPluginEngines('desk-push', reader, { isActive: () => true });
      expect(listPluginEngines).toHaveBeenCalledTimes(1);
      invalidatePluginEnginesCache('desk-push');
      resolveFirst([engine!]);
      await first;
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);

      expect(listPluginEngines).toHaveBeenCalledTimes(2);
      expect(getCachedPluginEngines('desk-push')).toEqual([updatedEngine]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('retries a returning source after an evicted read times out (cached: %s)', async (cached) => {
    setMobileAuthOwner('acct-catalog-eviction');
    try {
      const offeredReply = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
      const catalogMock = vi.fn().mockResolvedValue(offeredReply);
      const catalogInvoke = catalogMock as unknown as RemoteInvoke;
      const locations = [{ agentDeviceId: 'studio', name: 'Studio Mac' }];
      const locationsInvoke = vi.fn()
        .mockResolvedValueOnce({ locations })
        .mockResolvedValueOnce({ locations: [] })
        .mockResolvedValueOnce({ locations }) as unknown as RemoteInvoke;
      await loadControlledPluginEngineLocations('host-a', locationsInvoke, true);
      if (cached) await loadControlledPluginEngines('host-a', 'studio', catalogInvoke);

      let rejectStale!: (reason: unknown) => void;
      catalogMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectStale = reject; }));
      const staleRead = loadControlledPluginEngines('host-a', 'studio', catalogInvoke, { force: true });
      await loadControlledPluginEngineLocations('host-a', locationsInvoke, true);
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toEqual([]);
      await loadControlledPluginEngineLocations('host-a', locationsInvoke, true);
      rejectStale(Object.assign(new Error('slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
      await staleRead;

      await loadControlledPluginEngines('host-a', 'studio', catalogInvoke);
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toHaveLength(1);
    } finally {
      setMobileAuthOwner(null);
    }
  });

  it('ignores a late successful catalog read after the source disappears and returns', async () => {
    setMobileAuthOwner('acct-catalog-eviction');
    try {
      const offeredReply = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
      const locations = [{ agentDeviceId: 'studio', name: 'Studio Mac' }];
      const locationsInvoke = vi.fn()
        .mockResolvedValueOnce({ locations: [] })
        .mockResolvedValueOnce({ locations }) as unknown as RemoteInvoke;
      let resolveStale!: (reply: unknown) => void;
      const catalogInvoke = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
        .mockResolvedValueOnce(offeredReply) as unknown as RemoteInvoke;

      const staleRead = loadControlledPluginEngines('host-a', 'studio', catalogInvoke, { deviceName: 'Old name' });
      await loadControlledPluginEngineLocations('host-a', locationsInvoke, true);
      await loadControlledPluginEngineLocations('host-a', locationsInvoke, true);
      const freshRead = loadControlledPluginEngines('host-a', 'studio', catalogInvoke, { deviceName: 'Studio Mac' });
      resolveStale(offeredReply);
      await Promise.all([staleRead, freshRead]);

      expect(getCachedControlledPluginEngines('host-a', 'studio')).toMatchObject([{ deviceName: 'Studio Mac' }]);
    } finally {
      setMobileAuthOwner(null);
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：loadControlledPluginEngines / prefetchControlledPluginEngineIcons /
  //   loadControlledPluginEngineLocations / resetControlledPluginEnginesBackoff / invalidateControlledPluginEnginesCache；
  //   验证弱网连续瞬时失败按 5s → 10s → 20s → 60s（封顶）指数退避并按 peer/路由隔离、窗口内复用缓存且不轰炸通道、
  //   force: true 穿透、成功后清零、重连/显式失效重置且在途过期失败不污染新状态、永久错误语义不变。
  // - Bug／规则依据：2026-12-07 航班弱网日志实测 maker:model-catalog:read 出现 91 次慢调用（56 次 ok=false），
  //   原实现瞬时失败后不写退避状态，每次重渲/预取立即重发；server-channel-review.md 失败退避要求。
  // - 现有覆盖缺口：原有单测仅验证单次 timeout 保留缓存与 PRECONDITION_FAILED 逐出，未覆盖连续瞬时失败退避与各类重置边界。
  // - 最小失败输入：连续 5 次 DEVICE_LINK_TIMEOUT 后窗口内重复非强制调用、同 host 不同 peer 隔离、force: true 穿透、重连后在途旧超时落回。
  // - tier：unit（vi.useFakeTimers() 确定性假时钟，无原生依赖）。
  it('backs off transient maker:model-catalog:read failures per peer/route with force bypass and reset on success, reconnect and invalidation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
    setMobileAuthOwner('acct-catalog-backoff');
    try {
      const timeoutError = () => Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
      const offeredReply = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];

      // Seed existing cached catalog so we verify backoff retains it during transient outages.
      const seedInvoke = vi.fn(async () => offeredReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', seedInvoke, { deviceName: 'Studio', force: true });
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toHaveLength(1);

      // Move past the 15s fresh-read TTL so non-forced reads actually hit the wire.
      await vi.advanceTimersByTimeAsync(16_000);

      // 1) Consecutive transient failures follow 5s -> 10s -> 20s -> 60s -> 60s (capped).
      const failingMock = vi.fn(async () => { throw timeoutError(); });
      const failingInvoke = failingMock as unknown as RemoteInvoke;
      const expectedSteps = [...CONTROLLED_CATALOG_FAILURE_BACKOFF_MS, CONTROLLED_CATALOG_FAILURE_BACKOFF_MS.at(-1)!];
      for (let i = 0; i < expectedSteps.length; i++) {
        const callsBefore = failingMock.mock.calls.length;
        await loadControlledPluginEngines('host-a', 'studio', failingInvoke);
        expect(failingMock).toHaveBeenCalledTimes(callsBefore + 1);
        // Existing cached engines remain intact across transient failures.
        expect(getCachedControlledPluginEngines('host-a', 'studio')).toHaveLength(1);

        const stepMs = expectedSteps[i]!;
        await vi.advanceTimersByTimeAsync(stepMs - 1);
        // Suppressed inside backoff window (both direct load and icon prefetch).
        await loadControlledPluginEngines('host-a', 'studio', failingInvoke);
        await prefetchControlledPluginEngineIcons('host-a', 'studio', failingInvoke);
        expect(failingMock).toHaveBeenCalledTimes(callsBefore + 1);

        // Exactly at deadline, next non-forced read is permitted.
        await vi.advanceTimersByTimeAsync(1);
      }

      // 2) Per-route / per-peer isolation: host-a/studio backoff must not block host-a/laptop or host-b/studio.
      await loadControlledPluginEngines('host-a', 'studio', failingInvoke); // now backed off for 60s
      const otherRouteInvoke = vi.fn(async () => offeredReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'laptop', otherRouteInvoke);
      await loadControlledPluginEngines('host-b', 'studio', otherRouteInvoke);
      expect(otherRouteInvoke).toHaveBeenCalledTimes(2);

      // 3) force: true penetrates the active 60s backoff window; success resets failure streak back to 5s.
      const recoverInvoke = vi.fn(async () => offeredReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', recoverInvoke, { force: true });
      expect(recoverInvoke).toHaveBeenCalledTimes(1);

      // Move past fresh-read TTL and fail once -> backoff must start at 5s again (not 60s).
      await vi.advanceTimersByTimeAsync(16_000);
      const resetCheckInvoke = vi.fn(async () => { throw timeoutError(); }) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', resetCheckInvoke);
      expect(resetCheckInvoke).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4_999);
      await loadControlledPluginEngines('host-a', 'studio', resetCheckInvoke);
      expect(resetCheckInvoke).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await loadControlledPluginEngines('host-a', 'studio', resetCheckInvoke);
      expect(resetCheckInvoke).toHaveBeenCalledTimes(2);

      // 4) Explicit invalidation and reconnect reset clear backoff immediately.
      invalidateControlledPluginEnginesCache('host-a', 'studio');
      await loadControlledPluginEngines('host-a', 'studio', resetCheckInvoke);
      expect(resetCheckInvoke).toHaveBeenCalledTimes(3);

      // Source push invalidation also clears controlled routes targeting that source.
      invalidatePluginEnginesCache('studio');
      await loadControlledPluginEngines('host-a', 'studio', resetCheckInvoke);
      expect(resetCheckInvoke).toHaveBeenCalledTimes(4);

      // Reconnect reset clears backoff and prevents an already in-flight failure from re-poisoning backoff.
      let rejectStale!: (reason?: unknown) => void;
      const inFlightInvoke = vi.fn()
        .mockImplementationOnce(() => new Promise((_res, rej) => { rejectStale = rej; }))
        .mockResolvedValueOnce(offeredReply) as unknown as RemoteInvoke;
      resetControlledPluginEnginesBackoff('host-a');
      const staleRead = loadControlledPluginEngines('host-a', 'studio', inFlightInvoke, { force: true });
      resetControlledPluginEnginesBackoff('host-a');
      rejectStale(timeoutError());
      await staleRead;
      // Stale pre-reconnect timeout did not install backoff -> immediate non-forced read proceeds.
      await loadControlledPluginEngines('host-a', 'studio', inFlightInvoke);
      expect(inFlightInvoke).toHaveBeenCalledTimes(2);

      // 5) Permanent error still evicts cache immediately and does not leave transient backoff behind.
      const permInvoke = vi.fn(async () => {
        throw Object.assign(new Error('[PRECONDITION_FAILED] revoked'), { code: 'PRECONDITION_FAILED' });
      }) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', permInvoke, { force: true });
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toEqual([]);
      // Invalidating after permanent error immediately allows a fresh read (no lingering transient backoff).
      invalidateControlledPluginEnginesCache('host-a', 'studio');
      const afterPermInvoke = vi.fn(async () => offeredReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', afterPermInvoke);
      expect(afterPermInvoke).toHaveBeenCalledTimes(1);
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toHaveLength(1);

      // 6) loadControlledPluginEngineLocations follows the same capped backoff, cache retention, force bypass, isolation and reset.
      const locReply = { locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] };
      const locSeed = vi.fn(async () => locReply) as unknown as RemoteInvoke;
      expect(await loadControlledPluginEngineLocations('host-loc-a', locSeed, true)).toEqual([
        { agentDeviceId: 'studio', name: 'Studio Mac' },
      ]);
      await vi.advanceTimersByTimeAsync(16_000);

      const locFailMock = vi.fn(async () => { throw timeoutError(); });
      const locFail = locFailMock as unknown as RemoteInvoke;
      for (const stepMs of CONTROLLED_CATALOG_FAILURE_BACKOFF_MS) {
        const before = locFailMock.mock.calls.length;
        // Transient failure returns the cached locations instead of clearing them.
        expect(await loadControlledPluginEngineLocations('host-loc-a', locFail)).toEqual([
          { agentDeviceId: 'studio', name: 'Studio Mac' },
        ]);
        expect(locFailMock).toHaveBeenCalledTimes(before + 1);
        await vi.advanceTimersByTimeAsync(stepMs - 1);
        expect(await loadControlledPluginEngineLocations('host-loc-a', locFail)).toEqual([
          { agentDeviceId: 'studio', name: 'Studio Mac' },
        ]);
        expect(locFailMock).toHaveBeenCalledTimes(before + 1);
        await vi.advanceTimersByTimeAsync(1);
      }
      // Peer isolation: host-loc-b is unaffected while host-loc-a is in 60s backoff.
      await loadControlledPluginEngineLocations('host-loc-a', locFail);
      const locOther = vi.fn(async () => locReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngineLocations('host-loc-b', locOther);
      expect(locOther).toHaveBeenCalledTimes(1);

      // force: true penetrates locations backoff and success resets streak back to 5s.
      const locRecover = vi.fn(async () => locReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngineLocations('host-loc-a', locRecover, true);
      expect(locRecover).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(16_000);
      const locAfterRecoverFail = vi.fn(async () => { throw timeoutError(); }) as unknown as RemoteInvoke;
      await loadControlledPluginEngineLocations('host-loc-a', locAfterRecoverFail);
      expect(locAfterRecoverFail).toHaveBeenCalledTimes(1);
      // Reconnect reset clears locations backoff immediately.
      resetControlledPluginEnginesBackoff('host-loc-a');
      await loadControlledPluginEngineLocations('host-loc-a', locAfterRecoverFail);
      expect(locAfterRecoverFail).toHaveBeenCalledTimes(2);

      // Permanent error evicts cached locations immediately.
      const locPerm = vi.fn(async () => {
        throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] unsupported'), { code: 'CHANNEL_NOT_ALLOWED' });
      }) as unknown as RemoteInvoke;
      expect(await loadControlledPluginEngineLocations('host-loc-a', locPerm, true)).toEqual([]);
    } finally {
      setMobileAuthOwner(null);
      vi.useRealTimers();
    }
  });
});

// #14511 审查 P2：连接代次前进时那次读取仍挂在在途请求上，旧请求失败后必须还有一次补读，
// 否则目录一直不算落定，新建页停在「读取中」。
it('queues a trailing read when a join lands on an in-flight controlled read that then fails', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-join-inflight');
  try {
    let rejectFirst!: (error: Error) => void;
    const invoke = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(async () => [
        { ...desktopView, remoteUse: { supported: true, enabled: true } },
      ]) as unknown as RemoteInvoke;
    const active = { force: true, isActive: () => true };

    const first = loadControlledPluginEngines('host-join', 'studio-join', invoke, active);
    expect(hasSettledControlledPluginEngineCatalogue('host-join', 'studio-join')).toBe(false);
    // 代次前进：hook 重跑，但只搭上同一条在途请求。
    const joined = loadControlledPluginEngines('host-join', 'studio-join', invoke, active);
    expect(invoke).toHaveBeenCalledTimes(1);

    rejectFirst(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
    await Promise.all([first, joined]);
    await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(hasSettledControlledPluginEngineCatalogue('host-join', 'studio-join')).toBe(true);
    expect(getCachedControlledPluginEngines('host-join', 'studio-join')).toHaveLength(1);
  } finally {
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

// #14511 审查 P2：回答失效的那条读取自己瞬时失败后，退避窗口内没有新的失效会再触发它，
// 选中来源就永远停在「读取中」。退避到期时要自己补一次（有活跃消费者时）。
it('retries a controlled catalogue read that failed after answering an invalidation', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-post-backoff-retry');
  const release = retainActiveControlledPluginEngineReader('host-retry');
  try {
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const seed = vi.fn(async () => offered) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('host-retry', 'studio-retry', seed, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue('host-retry', 'studio-retry')).toBe(true);

    invalidateControlledPluginEnginesCache('host-retry', 'studio-retry');
    expect(hasSettledControlledPluginEngineCatalogue('host-retry', 'studio-retry')).toBe(false);
    const invoke = vi.fn()
      .mockImplementationOnce(async () => { throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }); })
      .mockImplementationOnce(async () => offered) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('host-retry', 'studio-retry', invoke);
    expect(invoke).toHaveBeenCalledTimes(1);

    // 退避到期前不补读（不绕过限流）。
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0] - 1);
    expect(invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(hasSettledControlledPluginEngineCatalogue('host-retry', 'studio-retry')).toBe(true);
    expect(getCachedControlledPluginEngines('host-retry', 'studio-retry')).toHaveLength(1);

    // 落定后不再补读。
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS.at(-1)!);
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    release();
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

// #14511 审查 P2：回前台后新发起的位置读取自己瞬时失败时，排队的那次调用直接撞在冷却上返回，
// 冷却到期也没人再发。退避到期时要自己补一次。
it('retries a controlled locations read that failed after resuming', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-locations-backoff-retry');
  const release = retainActiveControlledPluginEngineReader('host-loc-retry');
  try {
    const locReply = { locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] };
    const seed = vi.fn(async () => locReply) as unknown as RemoteInvoke;
    expect(await loadControlledPluginEngineLocations('host-loc-retry', seed, true)).toEqual([
      { agentDeviceId: 'studio', name: 'Studio Mac' },
    ]);

    // 回前台补读：整台电脑的位置代次前进。
    invalidateControlledPluginEnginesCache('host-loc-retry');
    const invoke = vi.fn()
      .mockImplementationOnce(async () => { throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }); })
      .mockImplementationOnce(async () => locReply) as unknown as RemoteInvoke;
    expect(await loadControlledPluginEngineLocations('host-loc-retry', invoke)).toEqual([
      { agentDeviceId: 'studio', name: 'Studio Mac' },
    ]);
    expect(invoke).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0] - 1);
    expect(invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(await loadControlledPluginEngineLocations('host-loc-retry', invoke)).toEqual([
      { agentDeviceId: 'studio', name: 'Studio Mac' },
    ]);
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    release();
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

// #14511: after a failed creation the draft waits for the recovered engine's
// catalogue. A successful read that no longer lists the engine is proof it is
// gone, while a failed read must keep the page waiting instead.
it('settles a source catalogue only after a successful read', async () => {
  setMobileAuthOwner('settled-owner');
  try {
    expect(hasSettledControlledPluginEngineCatalogue('settled-host', 'settled-studio')).toBe(false);
    const emptyInvoke = vi.fn(async () => []) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('settled-host', 'settled-studio', emptyInvoke, { force: true });
    expect(getCachedControlledPluginEngines('settled-host', 'settled-studio')).toEqual([]);
    expect(hasSettledControlledPluginEngineCatalogue('settled-host', 'settled-studio')).toBe(true);

    const failingInvoke = vi.fn(async () => {
      throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('settled-host', 'settled-other', failingInvoke, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue('settled-host', 'settled-other')).toBe(false);

    // A push invalidation whose re-read has not landed (or timed out) leaves the last
    // successful entry behind; that stale answer must not read as "the engine is gone".
    invalidateControlledPluginEnginesCache('settled-host', 'settled-studio');
    expect(getCachedControlledPluginEngines('settled-host', 'settled-studio')).toEqual([]);
    expect(hasSettledControlledPluginEngineCatalogue('settled-host', 'settled-studio')).toBe(false);
  } finally {
    setMobileAuthOwner(null);
  }
});

// 审查 P1：来源被移除/撤销时，任务端给的是权威的 PRECONDITION_FAILED。这跟超时不同，
// 恢复草稿不能一直停在「读取中」，要落到「引擎不可用」让用户改选。
it('settles an authoritative controlled-source removal as an empty answer', async () => {
  setMobileAuthOwner('settled-owner');
  try {
    expect(hasSettledControlledPluginEngineCatalogue('removed-host', 'removed-studio')).toBe(false);
    const removedInvoke = vi.fn(async () => {
      throw Object.assign(new Error('[PRECONDITION_FAILED] source removed'), { code: 'PRECONDITION_FAILED' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('removed-host', 'removed-studio', removedInvoke, { force: true });
    expect(getCachedControlledPluginEngines('removed-host', 'removed-studio')).toEqual([]);
    expect(hasSettledControlledPluginEngineCatalogue('removed-host', 'removed-studio')).toBe(true);

    // 之后的失效(推送/回前台)仍要重新读，不能拿这份空答案当新鲜结果。
    invalidateControlledPluginEnginesCache('removed-host', 'removed-studio');
    expect(hasSettledControlledPluginEngineCatalogue('removed-host', 'removed-studio')).toBe(false);
  } finally {
    setMobileAuthOwner(null);
  }
});

// 审查 P1：同一来源先成功、再被推送/回前台失效，重读拿到权威的 PERMISSION_DENIED
// （来源被撤销）时，这条回答也必须算落地；否则条目里的 settledUnavailable 与代次脱节，
// 恢复草稿会一直停在「读取中」而不是落到「引擎不可用」。
it('settles an authoritative removal that answers an invalidation', async () => {
  setMobileAuthOwner('settled-owner');
  try {
    const emptyInvoke = vi.fn(async () => []) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('set-then-revoked-host', 'set-then-revoked-studio', emptyInvoke, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue('set-then-revoked-host', 'set-then-revoked-studio')).toBe(true);

    invalidateControlledPluginEnginesCache('set-then-revoked-host', 'set-then-revoked-studio');
    expect(hasSettledControlledPluginEngineCatalogue('set-then-revoked-host', 'set-then-revoked-studio')).toBe(false);

    const revokedInvoke = vi.fn(async () => {
      throw Object.assign(new Error('[PERMISSION_DENIED] source revoked'), { code: 'PERMISSION_DENIED' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('set-then-revoked-host', 'set-then-revoked-studio', revokedInvoke, { force: true });

    expect(getCachedControlledPluginEngines('set-then-revoked-host', 'set-then-revoked-studio')).toEqual([]);
    expect(hasSettledControlledPluginEngineCatalogue('set-then-revoked-host', 'set-then-revoked-studio')).toBe(true);
  } finally {
    setMobileAuthOwner(null);
  }
});

it('does not treat an invalidated local catalogue as a settled answer', () => {
  setCachedPluginEngines('settled-local', [], true);
  expect(hasSettledPluginEngineCatalogue('settled-local')).toBe(true);
  invalidatePluginEnginesCache('settled-local');
  expect(hasSettledPluginEngineCatalogue('settled-local')).toBe(false);
});

// #14511 review: a backgrounded app never receives `maker:plugin-engines:changed`, so the
// entry it left behind resumes "fresh" and the recovered-engine verdict would trust a list
// read before the gap. Coming back to the foreground must ask for one re-read instead.
it('asks every known catalogue for a re-read after the app returns to the foreground', async () => {
  setMobileAuthOwner('resume-owner');
  try {
    setCachedPluginEngines('resume-local', [], true);
    const emptyInvoke = vi.fn(async () => []) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('resume-host', 'resume-studio', emptyInvoke, { force: true });
    expect(hasSettledPluginEngineCatalogue('resume-local')).toBe(true);
    expect(hasSettledControlledPluginEngineCatalogue('resume-host', 'resume-studio')).toBe(true);

    setMobileAppForegroundForPluginEngines(false);
    setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });

    expect(hasSettledPluginEngineCatalogue('resume-local')).toBe(false);
    expect(hasSettledControlledPluginEngineCatalogue('resume-host', 'resume-studio')).toBe(false);


    // 审查 P2：后台前就发起的被控来源读取没有缓存条目，只能从 in-flight 里找到；
    // 回前台后它的 finally 要能补一次读，否则恢复草稿会一直停在「读取中」。
    vi.useFakeTimers();
    try {
      let resolveSlow!: (list: MobilePluginEngine[]) => void;
      const slowInvoke = vi.fn()
        .mockImplementationOnce(() => new Promise<MobilePluginEngine[]>((resolve) => { resolveSlow = resolve; }))
        .mockImplementation(async () => []) as unknown as RemoteInvoke;
      const slowRead = loadControlledPluginEngines('resume-host', 'resume-inflight', slowInvoke, {
        force: true,
        isActive: () => true,
      });
      setMobileAppForegroundForPluginEngines(false);
      setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
      resolveSlow([]);
      await slowRead;
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
      expect(slowInvoke).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }

    // 补读落定后，同一个空目录才重新算作「已读到的答案」。
    await loadPluginEngines('resume-local', {
      listPluginEngines: async () => [],
      refreshPluginEngines: async () => undefined,
    }, { isActive: () => true });
    expect(hasSettledPluginEngineCatalogue('resume-local')).toBe(true);
  } finally {
    setMobileAppForegroundForPluginEngines(true);
    setMobileAuthOwner(null);
  }
});

// #14511 review P2: one resume used to install one coalesced notify per historically cached
// device (plus one per controlled host), so a user with several computers got a storm of
// synchronous store publications for a single round of re-reads.
it('publishes one resume notification for every cached catalogue', async () => {
  setMobileAuthOwner('resume-coalesce-owner');
  vi.useFakeTimers();
  try {
    setCachedPluginEngines('coalesce-a', [], true);
    setCachedPluginEngines('coalesce-b', [], true);
    setMobileAppForegroundForPluginEngines(false);
    setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
    expect(hasSettledPluginEngineCatalogue('coalesce-a')).toBe(false);
    expect(hasSettledPluginEngineCatalogue('coalesce-b')).toBe(false);

    // 两台的代次都在同一轮里推过一次：各读一次就能重新落定，不需要等第二个窗口。
    const readers = {
      listPluginEngines: vi.fn(async () => []),
      refreshPluginEngines: async () => undefined,
    };
    await Promise.all([
      loadPluginEngines('coalesce-a', readers, { isActive: () => true }),
      loadPluginEngines('coalesce-b', readers, { isActive: () => true }),
    ]);
    expect(readers.listPluginEngines).toHaveBeenCalledTimes(2);
    expect(hasSettledPluginEngineCatalogue('coalesce-a')).toBe(true);
    expect(hasSettledPluginEngineCatalogue('coalesce-b')).toBe(true);
  } finally {
    vi.useRealTimers();
    setMobileAppForegroundForPluginEngines(true);
    setMobileAuthOwner(null);
  }
});

// #14511 review: iOS reports `inactive` for Control Center and system permission sheets. That
// return never swallowed a push, so it must not invalidate every catalogue (and bust the
// controlled cooldown) the way an actual background stay does.
it('keeps catalogues settled when the app only went inactive', async () => {
  setMobileAuthOwner('inactive-owner');
  try {
    setCachedPluginEngines('inactive-local', [], true);
    expect(hasSettledPluginEngineCatalogue('inactive-local')).toBe(true);

    setMobileAppForegroundForPluginEngines(false);
    setMobileAppForegroundForPluginEngines(true);

    expect(hasSettledPluginEngineCatalogue('inactive-local')).toBe(true);
  } finally {
    setMobileAppForegroundForPluginEngines(true);
    setMobileAuthOwner(null);
  }
});

// #14511 review P2: the resume re-read can reject before Device Link finishes reconnecting
// (1.5s budget), which left the catalogue stale with no further invalidation coming, so the
// recovered draft stayed on 「读取中」 forever.
it('retries a resume re-read that failed before the link was back', async () => {
  setMobileAuthOwner('retry-owner');
  vi.useFakeTimers();
  try {
    setCachedPluginEngines('retry-local', [], true);
    setMobileAppForegroundForPluginEngines(false);
    setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
    expect(hasSettledPluginEngineCatalogue('retry-local')).toBe(false);

    const reader = {
      listPluginEngines: vi.fn()
        .mockRejectedValueOnce(new Error('[DEVICE_LINK_OFFLINE] link not ready'))
        .mockResolvedValue([]),
      refreshPluginEngines: async () => undefined,
    };
    await loadPluginEngines('retry-local', reader, { isActive: () => true });
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(1);
    expect(hasSettledPluginEngineCatalogue('retry-local')).toBe(false);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(2);
    expect(hasSettledPluginEngineCatalogue('retry-local')).toBe(true);
  } finally {
    vi.useRealTimers();
    setMobileAppForegroundForPluginEngines(true);
    setMobileAuthOwner(null);
  }
});

// 测试价值
// - 生产入口与可观察结果：`invalidatePluginEnginesCache` + `loadPluginEngines` 的定次补读。
// - Bug／规则依据：#14511 审查 P2：电脑一直离线时三次补读用尽后，尝试计数停在 cap；
//   之后 Device Link 重连带来的新失效不会再补读，恢复草稿一直停在「读取中」。
// - 现有覆盖缺口：相邻用例只覆盖一次补读成功，没有覆盖「预算用尽后新失效重新武装」。
// - 最小失败输入：一共产次读全部因离线失败，其间再发生一次新的失效。
// - tier：unit（注入 reader + fake timers）。
it('re-arms the bounded stale-read retries for a new invalidation', async () => {
  vi.useFakeTimers();
  try {
    setMobileAuthOwner('retry-rearm-owner');
    const deviceId = 'retry-rearm-local';
    const reader = {
      listPluginEngines: vi.fn(async () => { throw new Error('[DEVICE_LINK_OFFLINE] link not ready'); }),
      refreshPluginEngines: async () => undefined,
    };
    invalidatePluginEnginesCache(deviceId);
    await loadPluginEngines(deviceId, reader, { isActive: () => true });
    // 前三次补读把这一代次（invalidation generation）的预算用完。
    await vi.advanceTimersByTimeAsync(1_500 + 4_000 + 8_000);
    const usedUp = reader.listPluginEngines.mock.calls.length;
    expect(usedUp).toBe(4);
    // 再用完这一轮：预算耗尽后不再补读。
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(usedUp);
    expect(hasSettledPluginEngineCatalogue(deviceId)).toBe(false);

    // 链路重连后新的失效是新一轮恢复，必须重新武装补读预算。
    invalidatePluginEnginesCache(deviceId);
    await loadPluginEngines(deviceId, reader, { isActive: () => true });
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(usedUp + 1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(usedUp + 2);
  } finally {
    vi.useRealTimers();
    setMobileAuthOwner(null);
  }
});
