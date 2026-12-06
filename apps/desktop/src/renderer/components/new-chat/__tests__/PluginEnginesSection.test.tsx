// @vitest-environment jsdom
/**
 * Plugin engines in the model picker (docs/plans/acp-plugin-bridge.md).
 *
 * 测试价值
 * - 生产入口与可观察结果：真实的 ModelSelectorContent / ModelSelector 与草稿层的
 *   resolveActivePluginEngine + pluginEngineSessionCreateFields；用户看到的分组、禁用行与提示、
 *   trigger 上的引擎名，以及交给 local-db sessions:create 的引擎字段。
 * - 规则依据：acp-plugin-bridge 设计「模型选择器」与「硬约束：不影响内置 Agent」；未装插件时选择器不变。
 * - 现有覆盖缺口：PluginModelsSection / unifiedModelPanelRendering 只覆盖插件模型与内置目录，
 *   没有引擎分组、不可用引擎与 'acp' 任务的 trigger。
 * - 最小失败输入：不传 pluginEngines 仍出现分组；不可用引擎可选；选中后不是 agentKind 'acp' 或
 *   没有已知模型时不是 'default'；'acp' 任务的 trigger 写成内置 Harness 名。
 * - 2026-11-19 补：插件引擎的思考深度(行尾档位、配置浮层滑杆、建任务带档、任务内换档)；最小失败输入：
 *   行尾不显示档位、滑杆改档不回调、建任务丢档或带上模型不提供的档。
 * - PR #13993 评论：行尾拉杆保存被拒时仍显示目标档；现有用例只覆盖成功回调。
 *   最小失败输入：已存 max、调至 high、onSelectEffort 返回 false；unit 实际渲染入口。
 * - PR #11549：同名引擎装在不同电脑，各自使用各自的模型目录；退出账号后旧回包不更新当前选择器。
 * - 2026-11-20 补(第三期：自己其他电脑上开了「允许被远程调用」的引擎)：同一个插件装在两台电脑时引擎标识相同，
 *   靠所在电脑区分。最小失败输入：选了另一台的引擎却点亮／解析成本机同名引擎；建任务时丢了那台电脑；
 *   那台没开开关或报告不可用的引擎仍被列出。
 * - tier：unit(jsdom，渲染真实组件，外部 hook 用内存替身)。
 */
import { GOOGLE_GEMINI_MARK_DATA_URL } from '@cindy/maker-shared/branding';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/AuthContext')>()),
  useOptionalAuthUser: () => null,
  useOptionalAuthDeviceId: () => null,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, options?: Record<string, string | number>) => {
      const o = options ?? {};
      const table: Record<string, string> = {
        'modelGroups.picker.mergedLabel': `${o.name} · Route (${o.count})`,
        'modelGroups.balance.cycleRemaining': `Cycle ${o.percent}%`,
        'newChat.modelSelector.modelListAria': 'Models',
        'newChat.modelSelector.options': 'Options',
        'newChat.modelSelector.search.placeholderAll': 'Search models',
        'newChat.modelSelector.unified.railAll': 'All',
        'newChat.modelSelector.unified.railFavorites': 'Favorites',
        'newChat.modelSelector.unified.favoritesGroup': 'Favorites',
        'newChat.modelSelector.unified.favoritesEmpty': 'No favorites yet',
        'newChat.modelSelector.unified.addFavorite': 'Add favorite',
        'newChat.modelSelector.unified.removeFavorite': 'Remove favorite',
        'newChat.modelSelector.unified.favoriteConfig': 'Favorite configuration',
        'newChat.modelSelector.unified.recommendedConfig': 'Recommended',
        'newChat.modelSelector.unified.customized': 'Customized',
        'newChat.modelSelector.unified.reset': 'Reset',
        'newChat.modelSelector.unified.customize': 'Customize',
        'newChat.modelSelector.unified.favoritesSaveFailed': 'Failed to save favorites',
        'newChat.modelSelector.unified.railRemoteProvider': `${o.provider} · ${o.device}`,
        'newChat.modelSelector.trigger.aria': `Select model. Current: ${o.model}`,
        'newChat.modelSelector.trigger.agent.claudeCode': 'Claude Code',
        'newChat.modelSelector.trigger.unresolved': 'Model details unavailable',
        'newChat.pluginEngines.group': 'Plugin engines',
        'newChat.pluginEngines.genericName': 'Plugin engine',
        'newChat.pluginEngines.defaultModel': 'Default model',
        'newChat.pluginEngines.defaultModelHint': 'Uses the engine’s own default',
        'newChat.pluginEngines.unavailable': 'Unavailable',
        'newChat.pluginEngines.engineMissing': 'The plugin that provides this engine is turned off or uninstalled.',
        'todaySpend.unit.day': 'd',
        'todaySpend.unit.hour': 'h',
        'todaySpend.unit.minute': 'm',
        'todaySpend.unit.second': 's',
      };
      return table[key] ?? (o.defaultValue as string | undefined) ?? key;
    },
  }),
}));

vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: vi.fn() }));
vi.mock('@/hooks/useAgentCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useAgentCapabilities')>()),
  evictDeviceCapabilities: vi.fn(),
  prefetchDeviceCapabilities: vi.fn(async () => {}),
  useAgentCapabilities: () => ({
    capabilities: { hasFastMode: false, effortLevels: [], availableModels: [] },
    loading: false,
    error: null,
  }),
}));
vi.mock('@/hooks/useApiKey', () => ({ useApiKey: () => ({ hasSavedKey: true }) }));
vi.mock('@/hooks/useConnectedSource', () => ({
  useConnectedSource: () => ({ hasConnectedSource: true, loading: false }),
}));
vi.mock('@/hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => null,
  useReferenceModelPricing: () => null,
}));
const catalog = vi.hoisted(() => [{
  id: 'anthropic',
  name: 'Anthropic',
  source: 'builtin',
  agents: ['claude-code'],
  auth: { method: 'oauth' },
  routing: { 'claude-code': {} },
  connected: true,
  models: {
    'claude-code': [{ id: 'claude-opus-5', name: 'Opus 5', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' }],
  },
}]);
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: catalog, providerOrder: [] }),
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  evictDeviceProviders: vi.fn(),
  prefetchDeviceProviders: vi.fn(async () => {}),
  useDeviceProviders: () => ({ providers: [], loading: false, error: null, unsupported: false }),
}));
vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: () => true,
  useModelVisibilityVersion: () => 0,
}));
vi.mock('@/state/deviceLinkModelMirror', () => ({ useDeviceLinkModelMirrorVersion: () => 0 }));
vi.mock('@/hooks/useDevicesProviders', () => {
  const directories = new Map();
  return { useDevicesProviders: () => directories };
});

import { ModelSelector, ModelSelectorContent } from '../ModelSelector';
import { MixedBalanceLookupProvider } from '../MixedBalance';
import { PluginEnginesSection } from '../PluginEnginesSection';
import { PermissionSelector } from '../PermissionSelector';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  controlledPluginEngineSources,
  pluginEnginePermissionMode,
  pluginEngineSessionCreateFields,
  remotePluginEngineChoices,
  resolveActivePluginEngine,
  resolvePluginEngineSessionSwitchEffort,
  visiblePluginEngineChoices,
} from '@/lib/pluginEngineSelection';
import {
  pluginEngineFavoriteConfig,
  resolvePluginEngineFavorite,
} from '@/lib/pluginEngineFavorites';
import {
  __resetForTest as resetModelFavoritesForTest,
  addModelFavorite,
  listModelFavorites,
} from '@/state/modelFavorites';
import { agentDeviceFavoriteSource, providerShareFavoriteSource } from '@cindy/device-link';
import { engineIconKindOf } from '@/components/sidebar/VendorIcon';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  DEVICE_PLUGIN_ENGINES_REFRESH_MS,
  DEVICE_PLUGIN_ENGINES_REFRESH_REREAD_MS,
  DEVICE_PLUGIN_ENGINES_REREAD_MS,
  findPluginEngine,
  hasRemotePluginEngineSubscribers,
  markRemotePluginEnginesStale,
  resetPluginEnginesStoreForTests,
  useDevicesPluginEngines,
  usePluginEngineIdentity,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import { PLUGIN_ENGINES_INVOKE, pluginEngineHostRoutedProviderId, type PluginEngineView } from '../../../../shared/pluginEngines';
import { createIpcError } from '../../../../shared/ipc-errors';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';

const modes: PluginEngineView['permissionModes'] = [
  { id: 'ask', displayName: 'Ask' },
  { id: 'bypassPermissions', displayName: 'Allow all' },
];
const engine = (key: string, name: string, extra: Partial<PluginEngineView> = {}): PluginEngineView => ({
  key,
  providerId: `acp-plugin:${key}`,
  ghostId: key.split(':')[0]!,
  harnessId: key.split(':')[1]!,
  name,
  availability: { state: 'available' },
  models: [],
  permissionModes: modes,
  defaultPermissionMode: 'ask',
  ...extra,
});
const DSH_ICON = 'data:image/png;base64,iVBORw0KGgo=';
const dsh = engine('dsh-plugin:dsh', 'DeepSeek Harness', { iconDataUrl: DSH_ICON });
const gemini = engine('gemini-plugin:gemini', 'Gemini CLI', {
  availability: { state: 'unavailable', reason: 'not-installed', message: 'Install with npm i -g gemini-cli' },
});
const known = engine('oc-plugin:opencode', 'OpenCode', {
  availability: { state: 'unknown' },
  models: [{ id: 'oc-large', displayName: 'OC Large' }, { id: 'oc-small', displayName: 'OC Small' }],
});
// DSH 2026-11-19 实测的 reasoning_effort 是 off / low / high / max；插件只上报 Cindy 认得的档位。
const leveled = engine('dsh-plugin:dsh', 'DeepSeek Harness', {
  models: [
    { id: 'pro', displayName: 'Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
    { id: 'flash', displayName: 'Flash', efforts: ['low', 'high'], defaultEffort: 'low' },
    { id: 'plain', displayName: 'Plain' },
  ],
});
// Antigravity(agy 1.5.12)公布 default / accept-edits / auto / plan；main 的引擎视图按 Agent 的顺序列出，末尾是「全部允许」。
const agy = engine('agy-plugin:agy', 'Antigravity', {
  permissionModes: [
    { id: 'default', displayName: 'Default' }, { id: 'acceptEdits', displayName: 'Accept edits' },
    { id: 'auto', displayName: 'Auto' }, { id: 'plan', displayName: 'Plan' },
    { id: 'bypassPermissions', displayName: 'Full access' },
  ],
  defaultPermissionMode: 'default',
});
const levelOf = (row: HTMLElement) => row.querySelector('[data-plugin-engine-effort]')?.getAttribute('data-plugin-engine-effort') ?? null;

function draftPickerElement(pluginEngines?: React.ComponentProps<typeof ModelSelectorContent>['pluginEngines'], subscriptionTaskId?: string) {
  return React.createElement(ModelSelectorContent, { purpose: 'chat',
    modelId: 'claude-opus-5',
    effort: 'high',
    onModelChange: vi.fn(),
    onEffortChange: vi.fn(),
    currentProviderId: 'anthropic',
    onProviderChange: vi.fn(),
    onUnifiedSelect: vi.fn(),
    vendorKey: 'cc',
    remoteAgent: undefined,
    ...(subscriptionTaskId ? { subscriptionTaskId } : {}),
    ...(pluginEngines ? { pluginEngines } : {}),
  });
}

function renderDraftPicker(pluginEngines?: React.ComponentProps<typeof ModelSelectorContent>['pluginEngines'], subscriptionTaskId?: string) {
  return render(draftPickerElement(pluginEngines, subscriptionTaskId));
}

// main 新增的模型分组导航辅助（rail 的「全部」与收藏子页）。
const showAllModels = () => fireEvent.click(document.querySelector<HTMLElement>('[data-rail-item="all"]')!);
const showFavorites = () => {
  showAllModels();
  fireEvent.click(document.querySelector<HTMLElement>('[data-picker-sub-tab=":favorites"]')!);
};

afterEach(() => {
  cleanup();
  resetModelFavoritesForTest();
});

it('reads the selected computer once and discards a former account’s directory reply', async () => {
  const before = getDataOwnerGeneration();
  const onFirstComputer = { ...leveled, models: [{ id: 'first', displayName: 'First computer model' }] };
  const onSecondComputer = { ...leveled, models: [{ id: 'second', displayName: 'Second computer model' }] };
  const onCurrentAccount = { ...leveled, models: [{ id: 'current', displayName: 'Current account model' }] };
  let deliverOldReply!: (result: PluginEngineView[]) => void;
  const delayedReply = new Promise<PluginEngineView[]>((resolve) => { deliverOldReply = resolve; });
  const invoke = vi.fn()
    .mockResolvedValueOnce([onFirstComputer])
    .mockReturnValueOnce(delayedReply)
    .mockResolvedValueOnce([onCurrentAccount]);
  const listPluginEngines = vi.fn(async () => [leveled]);
  vi.stubGlobal('electronAPI', { deviceLink: { invoke }, maker: { listPluginEngines } });
  setDataOwnerGeneration('account-a');
  try {
    const picker = renderHook(({ deviceId }) => {
      const catalogue = useRemotePluginEngines(deviceId, true);
      return {
        read: catalogue.read,
        engine: findPluginEngine(catalogue.engines ?? [], leveled.providerId),
      };
    }, { initialProps: { deviceId: 'computer-a' } });
    await act(async () => { picker.result.current.read(); });
    expect(picker.result.current.engine).toEqual(onFirstComputer);
    expect(invoke.mock.calls).toEqual([['computer-a', PLUGIN_ENGINES_INVOKE.LIST, []]]);
    expect(listPluginEngines).not.toHaveBeenCalled();

    picker.rerender({ deviceId: 'computer-b' });
    await act(async () => { picker.result.current.read(); });
    expect(picker.result.current.engine).toBeNull();
    expect(invoke).toHaveBeenNthCalledWith(2, 'computer-b', PLUGIN_ENGINES_INVOKE.LIST, []);

    setDataOwnerGeneration('account-b');
    picker.rerender({ deviceId: 'computer-b' });
    await act(async () => { deliverOldReply([onSecondComputer]); });
    expect(picker.result.current.engine).toEqual(onCurrentAccount);
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    cleanup();
    vi.unstubAllGlobals();
    setDataOwnerGeneration(before.dataOwnerId, before.generation);
    resetPluginEnginesStoreForTests();
  }
});

// 生产入口与可观察结果：useRemotePluginEngines(deviceId, 'once') 与 refresh()；被控电脑草稿／会话先加载一次引擎目录，
// 打开模型选择器时经 maker:refresh-plugin-engines 请被控电脑插件重报模型，并在 2.5s 后复读出完整模型列表。
// 规则依据：acp-plugin-bridge 远程控制电脑模型刷新(对端 plugin-engines-changed 只推本机窗口，控制端须触发 refresh 后复读)
// 与 server-channel-review 冷却门禁(60s 内重复开面板不连发 refresh；断线重连 markStale 后允许立即重刷)。
// 覆盖缺口：此前 Desktop 控制端从未调用 maker:refresh-plugin-engines，被控电脑未在本机打开过面板时永远只有「默认模型」。
// 最小失败输入与 tier：unit；被控电脑初始 models=[]，打开面板调用 refresh() 后不触发 REFRESH 或 2.5s 后仍为空模型列表。
it('asks the controlled computer to republish plugin engine models on picker refresh and re-reads once after cooldown', async () => {
  vi.useFakeTimers();
  const initialDsh = engine('dsh-plugin:dsh', 'DeepSeek Harness', { models: [] });
  const publishedDsh = engine('dsh-plugin:dsh', 'DeepSeek Harness', {
    models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4', efforts: ['low', 'high'], defaultEffort: 'high' }],
  });
  let remoteModelsPublished = false;
  const invoke = vi.fn(async (_deviceId: string, channel: string) => {
    if (channel === PLUGIN_ENGINES_INVOKE.REFRESH) {
      remoteModelsPublished = true;
      return undefined;
    }
    if (channel === PLUGIN_ENGINES_INVOKE.LIST) {
      return [remoteModelsPublished ? publishedDsh : initialDsh];
    }
    return undefined;
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  try {
    const first = renderHook(() => useRemotePluginEngines('computer-b', 'once'));
    await act(async () => { await Promise.resolve(); });
    expect(first.result.current.engines).toEqual([initialDsh]);
    expect(invoke.mock.calls).toEqual([['computer-b', PLUGIN_ENGINES_INVOKE.LIST, []]]);

    // Entering a second task on the same controlled computer reuses the loaded catalogue.
    const second = renderHook(() => useRemotePluginEngines('computer-b', 'once'));
    await act(async () => { await Promise.resolve(); });
    expect(second.result.current.engines).toEqual([initialDsh]);
    expect(invoke).toHaveBeenCalledTimes(1);

    // Opening the model picker reuses the fresh snapshot (<15s), triggers REFRESH once,
    // and re-reads published models once at 2.5s.
    await act(async () => {
      first.result.current.refresh();
      await Promise.resolve();
    });
    expect(invoke.mock.calls).toEqual([
      ['computer-b', PLUGIN_ENGINES_INVOKE.LIST, []],
      ['computer-b', PLUGIN_ENGINES_INVOKE.REFRESH, []],
    ]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_REFRESH_REREAD_MS);
    });
    expect(first.result.current.engines).toEqual([publishedDsh]);
    expect(invoke).toHaveBeenCalledTimes(3);

    // Re-opening immediately within the 15s read window and 60s refresh cooldown makes zero extra calls.
    await act(async () => {
      first.result.current.refresh();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_REFRESH_REREAD_MS);
    });
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls.filter((call) => call[1] === PLUGIN_ENGINES_INVOKE.REFRESH)).toHaveLength(1);

    // After the controlled computer reconnects (markStale), refresh re-reads LIST and asks REFRESH again.
    markRemotePluginEnginesStale('computer-b');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_REFRESH_MS);
      first.result.current.refresh();
      await Promise.resolve();
    });
    expect(invoke.mock.calls.filter((call) => call[1] === PLUGIN_ENGINES_INVOKE.REFRESH)).toHaveLength(2);

    // Leaving or hiding the picker view cancels the pending 2.5s re-read even while sidebar rows remain mounted.
    const sidebarRow = renderHook(() => usePluginEngineIdentity(publishedDsh.providerId, 'computer-b'));
    const callsBeforeLeave = invoke.mock.calls.length;
    first.unmount();
    second.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_REFRESH_REREAD_MS);
    });
    expect(invoke.mock.calls).toHaveLength(callsBeforeLeave);
    sidebarRow.unmount();
  } finally {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetPluginEnginesStoreForTests();
  }
});

// 生产入口与可观察结果：useRemotePluginEngines 空初始目录复读 + resolvePluginEngineSessionSwitchEffort；
// 被控电脑初始无引擎时后续重开面板仍可发现新装插件，跨插件引擎切换模型使用目标模型默认档位而非旧引擎档位。
// 规则依据：server-channel-review(15s 冷却后可重新读取空目录、离开页面后在途 refresh 不再安排定时器)与模型选择器行展示一致性。
// 覆盖缺口：此前空目录未保留远程读取或离开后在途 refresh 仍挂定时器，且跨插件引擎切换误带入旧引擎的 high 档位。
// 最小失败输入与 tier：unit；在途 refresh 返回前卸载视图仍触发延迟 LIST，或引擎 A(high)切到引擎 B(默认 low)提交了 high。
it('discovers newly enabled remote engines after an initially empty list, stops in-flight refresh on leave, and keeps cross-engine default effort', async () => {
  vi.useFakeTimers();
  // The old peer sends a generic ID and no icon, so only the name identifies Antigravity.
  const newlyEnabled = engine('legacy:cli', 'Antigravity', { models: [] });
  const newlyPublished = engine('legacy:cli', 'Antigravity', {
    models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'high'], defaultEffort: 'low' }],
  });
  let hasEngineOnPeer = false;
  let modelsPublishedOnPeer = false;
  let finishRefresh!: () => void;
  const invoke = vi.fn((_deviceId: string, channel: string) => {
    if (channel === PLUGIN_ENGINES_INVOKE.LIST) {
      if (!hasEngineOnPeer) return Promise.resolve([]);
      return Promise.resolve([modelsPublishedOnPeer ? newlyPublished : newlyEnabled]);
    }
    if (channel === PLUGIN_ENGINES_INVOKE.REFRESH) {
      return new Promise<void>((resolve) => {
        finishRefresh = () => {
          modelsPublishedOnPeer = true;
          resolve();
        };
      });
    }
    return Promise.resolve(undefined);
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  try {
    const draft = renderHook(
      ({ active }) => useRemotePluginEngines('computer-b', 'once', active),
      { initialProps: { active: true } },
    );
    await act(async () => { await Promise.resolve(); });
    expect(draft.result.current.engines).toEqual([]);

    // User installs/enables a plugin on computer B and opens the picker after the 15s read cooldown.
    hasEngineOnPeer = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_REREAD_MS);
      draft.result.current.refresh();
      await Promise.resolve();
    });
    // A legacy peer can omit artwork and still report the old "Antigravity" provider name.
    const branding = { name: 'Google Gemini', iconDataUrl: GOOGLE_GEMINI_MARK_DATA_URL, harnessBrand: 'antigravity' };
    expect(draft.result.current.engines).toEqual([{ ...newlyEnabled, ...branding }]);
    expect(invoke.mock.calls.filter((call) => call[1] === PLUGIN_ENGINES_INVOKE.REFRESH)).toHaveLength(1);

    // Leaving before the in-flight REFRESH resolves prevents scheduling a delayed LIST download while away.
    const callsWhenLeaving = invoke.mock.calls.length;
    draft.rerender({ active: false });
    await act(async () => {
      finishRefresh();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_REFRESH_REREAD_MS);
    });
    expect(invoke.mock.calls).toHaveLength(callsWhenLeaving);

    // Returning within the 15s/60s cooldown completes the owed post-REFRESH LIST read once without re-sending REFRESH.
    draft.rerender({ active: true });
    await act(async () => { await Promise.resolve(); });
    expect(draft.result.current.engines).toEqual([{ ...newlyPublished, ...branding }]);
    expect(invoke.mock.calls).toHaveLength(callsWhenLeaving + 1);
    expect(invoke.mock.calls.filter((call) => call[1] === PLUGIN_ENGINES_INVOKE.REFRESH)).toHaveLength(1);

    // Same plugin engine carries over explicit 'high'; switching to a different plugin engine uses its own 'low' default.
    expect(
      resolvePluginEngineSessionSwitchEffort(
        { providerId: newlyPublished.providerId, modelId: 'gemini-3-pro' },
        newlyPublished,
        { providerId: newlyPublished.providerId, effort: 'high' },
      ),
    ).toBe('high');
    expect(
      resolvePluginEngineSessionSwitchEffort(
        { providerId: newlyPublished.providerId, modelId: 'gemini-3-pro' },
        newlyPublished,
        { providerId: 'acp-plugin:dsh-plugin:dsh', effort: 'high' },
      ),
    ).toBe('low');
  } finally {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetPluginEnginesStoreForTests();
  }
});

describe('plugin engines in the new-task picker', () => {
  it.each([
    ['no engine installed', undefined, []],
    ['only an unauthenticated/unavailable engine installed', [gemini], []],
    ['engines installed', [dsh, gemini, known], ['DeepSeek Harness', 'OpenCode']],
  ] as const)('shows the 「插件引擎」 group and rail tabs only for usable engines (%s)', (_label, engines, expectedNames) => {
    renderDraftPicker(engines ? { engines, active: null, onSelect: vi.fn() } : undefined);
    showAllModels();
    expect(screen.getAllByRole('option', { name: /Opus 5/ }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('group', { name: 'Plugin engines' }) !== null).toBe(expectedNames.length > 0);
    for (const name of ['DeepSeek Harness', 'Gemini CLI', 'OpenCode']) {
      expect(screen.queryByRole('button', { name }) !== null).toBe((expectedNames as readonly string[]).includes(name));
    }
  });

  // 2026-11-18 实机：停在某个供应商格时看不到插件引擎；随后要求和供应商一样每个引擎一格、用插件图标。
  it('gives each engine its own rail tab with the plugin icon, listing only that engine', () => {
    const onSelect = vi.fn();
    renderDraftPicker({ engines: [dsh, gemini, known], active: null, onSelect });
    // 只看可见的模型列表；面板另有一份不可见的测宽副本。
    const list = () => screen.getByRole('listbox', { name: 'Models' });
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic' }));
    expect(within(list()).queryByRole('group', { name: 'Plugin engines' })).toBeNull();
    expect(within(list()).getByText('Opus 5')).toBeTruthy();

    const dshTab = screen.getByRole('button', { name: 'DeepSeek Harness' });
    expect(dshTab.querySelector('img')?.getAttribute('src')).toBe(DSH_ICON);
    // An engine whose plugin has no icon keeps the generic mark.
    expect(screen.getByRole('button', { name: 'OpenCode' }).querySelector('img')).toBeNull();

    fireEvent.click(dshTab);
    expect(screen.getByRole('button', { name: 'DeepSeek Harness' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(list()).queryByText('Opus 5')).toBeNull();
    expect(within(list()).queryByRole('group', { name: 'OpenCode' })).toBeNull();
    fireEvent.click(within(within(list()).getByRole('group', { name: 'DeepSeek Harness' })).getByRole('option'));
    expect(onSelect).toHaveBeenCalledWith({ providerId: dsh.providerId, modelId: PLUGIN_ENGINE_DEFAULT_MODEL });
  });

  // 2026-11-20 实机反馈：本机只安装了插件但尚未登录(unavailable)时不应在模型列表冗余占位；仅已选中的当前任务引擎保留状态提示。
  it('hides unavailable engines from the picker unless one is already the active task choice, and selects the engine default', () => {
    const onSelect = vi.fn();
    const view = renderDraftPicker({ engines: [dsh, gemini, known], active: null, onSelect });
    showAllModels();
    const group = screen.getByRole('group', { name: 'Plugin engines' });

    // Unavailable and not active: completely omitted from both the rail and the model list.
    expect(within(group).queryByRole('group', { name: 'Gemini CLI' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Gemini CLI' })).toBeNull();

    // 'unknown' is selectable and offers its last-seen models instead of a default entry. Like a
    // built-in row, each row shows the model name and a source line (the engine).
    const ocGroup = within(group).getByRole('group', { name: 'OpenCode' });
    expect(within(ocGroup).getAllByRole('option').map((row) => row.textContent)).toEqual(['OC LargeOpenCode', 'OC SmallOpenCode']);
    // Without a plugin icon the rows keep the generic engine mark (no image).
    expect(ocGroup.querySelector('img')).toBeNull();

    // No models known yet: a single default entry, marked with the providing plugin's own icon.
    const dshGroup = within(group).getByRole('group', { name: 'DeepSeek Harness' });
    expect(dshGroup.querySelector('[role="option"] img')?.getAttribute('src')).toBe(DSH_ICON);
    fireEvent.click(within(dshGroup).getByRole('option', { name: /Default model/ }));
    expect(onSelect).toHaveBeenCalledWith({ providerId: 'acp-plugin:dsh-plugin:dsh', modelId: PLUGIN_ENGINE_DEFAULT_MODEL });

    // Already-active task engine that later became unavailable stays visible with its disabled hint.
    view.unmount();
    renderDraftPicker({
      engines: [gemini],
      active: { providerId: gemini.providerId, modelId: PLUGIN_ENGINE_DEFAULT_MODEL },
      onSelect,
    });
    const activeGeminiGroup = screen.getByRole('group', { name: 'Gemini CLI' });
    expect(within(activeGeminiGroup).getByText('Install with npm i -g gemini-cli')).toBeTruthy();
    const geminiRow = within(activeGeminiGroup).getByRole('option');
    expect(geminiRow.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(geminiRow);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  // 2026-11-22(插件引擎进入「设置 → 模型供应商」)：用户在那里隐藏的引擎不在选择器里占位，已选着它的任务照常显示；
  // 另一台电脑把自己的引擎隐藏，是那台电脑选择器的事，开放给本机任务用的那一份照常列出。
  // 依据：configuration-and-overrides.md「隐藏只改陈列」。最小失败输入：隐藏的引擎仍占一格；当前任务选着的引擎被
  // 隐藏后从选择器里消失；用户隐藏后借用方也看不到。tier：unit(jsdom)。
  it('keeps an engine the user hid out of the picker, except for the task already on it or a borrowing computer', () => {
    const hiddenDsh = { ...dsh, hidden: true as const };
    const view = renderDraftPicker({ engines: [hiddenDsh, known], active: null, onSelect: vi.fn() });
    expect(screen.queryByRole('button', { name: 'DeepSeek Harness' })).toBeNull();
    expect(screen.getByRole('button', { name: 'OpenCode' })).toBeTruthy();
    view.unmount();

    const active = renderDraftPicker({
      engines: [hiddenDsh, known],
      active: { providerId: dsh.providerId, modelId: PLUGIN_ENGINE_DEFAULT_MODEL },
      onSelect: vi.fn(),
    });
    expect(screen.getByRole('button', { name: 'DeepSeek Harness' })).toBeTruthy();
    active.unmount();

    const borrowed = remotePluginEngineChoices(
      [{ deviceId: 'computer-b', name: 'Studio Mac' }],
      new Map([['computer-b', [{ ...hiddenDsh, remoteUse: { supported: true, enabled: true } }]]]),
      (id, name) => name ?? id,
    );
    expect(borrowed).toHaveLength(1);
    expect(borrowed[0]).not.toHaveProperty('hidden');
    renderDraftPicker({ engines: borrowed, active: null, onSelect: vi.fn() });
    expect(screen.getByRole('button', { name: 'DeepSeek Harness · Studio Mac' })).toBeTruthy();
  });

  // 第三期(2026-11-20)：自己另一台电脑上的引擎。同一个插件两台都装时 providerId 相同，只有所在电脑不同。
  it('lists an engine of another computer under that computer and keeps it apart from this computer’s engine of the same plugin', () => {
    const onSelect = vi.fn();
    const onStudio = { ...dsh, deviceId: 'computer-b', deviceName: 'Studio Mac', remoteUse: { supported: true, enabled: true } };
    renderDraftPicker({
      engines: [dsh, onStudio],
      active: { providerId: dsh.providerId, deviceId: 'computer-b', modelId: PLUGIN_ENGINE_DEFAULT_MODEL },
      onSelect,
    });
    const list = screen.getByRole('listbox', { name: 'Models' });
    const there = within(list).getByRole('group', { name: 'DeepSeek Harness · Studio Mac' });
    // Opening lands on the engine on the other computer. Browsing the local engine does not change the selection.
    expect(within(there).getByRole('option').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'DeepSeek Harness' }));
    const here = within(list).getByRole('group', { name: 'DeepSeek Harness' });
    expect(within(here).getByRole('option').getAttribute('aria-selected')).not.toBe('true');
    // Each has its own rail tab; the other computer's one is marked as remote.
    expect(screen.getByRole('button', { name: 'DeepSeek Harness' }).querySelector('[data-remote-source-mark]')).toBeNull();
    expect(screen.getByRole('button', { name: 'DeepSeek Harness · Studio Mac' }).querySelector('[data-remote-source-mark]')).not.toBeNull();

    fireEvent.click(within(here).getByRole('option'));
    expect(onSelect).toHaveBeenLastCalledWith({ providerId: dsh.providerId, modelId: PLUGIN_ENGINE_DEFAULT_MODEL });
    fireEvent.click(screen.getByRole('button', { name: 'DeepSeek Harness · Studio Mac' }));
    fireEvent.click(within(within(list).getByRole('group', { name: 'DeepSeek Harness · Studio Mac' })).getByRole('option'));
    expect(onSelect).toHaveBeenLastCalledWith({ providerId: dsh.providerId, modelId: PLUGIN_ENGINE_DEFAULT_MODEL, deviceId: 'computer-b' });
  });

  // 生产入口与可观察结果：ModelSelector 触发器展开统一模型面板时才调用 pluginEngines.readCatalogue，关闭态不预读。
  // Bug／规则依据：ModelSelector 直接渲染 ModelSelectorContentView 而跳过了 ModelSelectorContent，导致伙伴/新任务打开选择器时未触发插件重报模型与远端电脑引擎读取。
  // 现有覆盖缺口：此前单测直接裸渲染 ModelSelectorContent，未经过 ModelSelector 弹层挂载路径。
  // 最小失败输入与 tier：unit（jsdom），渲染关闭态 ModelSelector 后点击触发器打开统一面板。
  it('refreshes the plugin engine catalogue when opening ModelSelector, not while closed', async () => {
    const readCatalogue = vi.fn();
    render(
      React.createElement(ModelSelector, { purpose: 'chat',
        modelId: 'claude-opus-5',
        effort: 'high',
        onModelChange: vi.fn(),
        onEffortChange: vi.fn(),
        currentProviderId: 'anthropic',
        onProviderChange: vi.fn(),
        onUnifiedSelect: vi.fn(),
        vendorKey: 'cc',
        remoteAgent: undefined,
        triggerVariant: 'field',
        unifiedPanel: true,
        pluginEngines: { engines: [dsh], active: null, onSelect: vi.fn(), readCatalogue },
      }),
    );
    expect(readCatalogue).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button'));
    });
    expect(await screen.findByRole('listbox', { name: 'Models' })).toBeTruthy();
    expect(readCatalogue).toHaveBeenCalledTimes(1);
  });

  // Unified selector §1.2: clicking an offered remote engine waits for host admission before
  // closing. A slower failure leaves the same list available for a retry (jsdom unit).
  it('keeps the picker open while a remote choice is pending or fails, then closes on success', async () => {
    let finish!: (accepted: boolean) => void;
    const onSelect = vi.fn()
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(true);
    const remote = { ...dsh, deviceId: 'studio', deviceName: 'Studio' };
    render(
      React.createElement(ModelSelector, { purpose: 'chat',
        modelId: 'claude-opus-5',
        effort: 'high',
        onModelChange: vi.fn(),
        onEffortChange: vi.fn(),
        currentProviderId: 'anthropic',
        onProviderChange: vi.fn(),
        onUnifiedSelect: vi.fn(),
        vendorKey: 'cc',
        remoteAgent: undefined,
        triggerVariant: 'field',
        unifiedPanel: true,
        pluginEngines: { engines: [remote], active: null, onSelect, readCatalogue: vi.fn() },
      }),
    );
    await act(async () => { fireEvent.click(screen.getByRole('button')); });
    fireEvent.click(screen.getByRole('button', { name: 'DeepSeek Harness · Studio' }));
    const group = () => screen.getByRole('group', { name: 'DeepSeek Harness · Studio' });
    const row = () => within(group()).getByRole('option', { name: /Default model/ });
    fireEvent.click(row());
    fireEvent.click(row());
    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith({ providerId: remote.providerId, modelId: 'default', deviceId: 'studio' });
    await act(async () => { finish(false); });
    expect(group()).toBeTruthy();
    await act(async () => { fireEvent.click(row()); });
    expect(screen.queryByRole('group', { name: 'DeepSeek Harness · Studio' })).toBeNull();
  });

  // The reconnect hook uses hasRemotePluginEngineSubscribers to decide whether a device needs an
  // automatic list. A mounted picker candidate reads only when opened (engineering §8.3, unit).
  it('loads remote picker candidates on demand without registering them for reconnect prefetch', async () => {
    const deviceId = 'picker-candidate';
    const invoke = vi.fn(async () => [dsh]);
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    try {
      const picker = renderHook(() => useDevicesPluginEngines([deviceId]));
      expect(hasRemotePluginEngineSubscribers(deviceId)).toBe(false);
      expect(invoke).not.toHaveBeenCalled();
      await act(async () => { picker.result.current.read(); });
      expect(picker.result.current.catalogues.get(deviceId)).toEqual([dsh]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 2026-11-23 用户反馈：A 远控 B 新建任务时看不到 B 收到的插件供应商分享(内置供应商分享可以)。
  // 生产入口与可观察结果：controlledPluginEngineSources + useDevicesPluginEngines + remotePluginEngineChoices；
  // B 名单里的同账号电脑与插件供应商分享成为候选，列表经 B 的 maker:model-catalog:read 读取，选中后 Agent 在那个来源运行；
  // 内置供应商分享不列，旧版 B 拒绝代读时只是不列出。最小失败输入与 tier：unit(jsdom)，B 名单含插件分享 share:p。
  it('offers the engines of the task computer’s sources under remote control, read through that computer', async () => {
    const shared = { ...engine('dsh-acp:dsh', 'DeepSeek Harness'), remoteUse: { supported: true, shareSupported: true, enabled: true } };
    const sources = controlledPluginEngineSources('device-b', [
      { deviceId: 'device-a', name: 'Studio' },
      { deviceId: 'share:p', name: 'DSH · Magi', favoriteSource: { providerId: shared.providerId } },
      { deviceId: 'share:builtin', name: 'Anthropic · Magi', favoriteSource: { providerId: 'anthropic' } },
    ], (id) => (id === 'share:p' ? '来自 Magi 的分享' : null));
    expect(sources.map((source) => [source.deviceId, source.name])).toEqual([['device-a', 'Studio'], ['share:p', '来自 Magi 的分享']]);
    // The task computer has not listed its sources (older computer, or not read yet): nothing extra is offered.
    expect(controlledPluginEngineSources(undefined, [{ deviceId: 'device-a', name: 'Studio' }], () => null)).toEqual([]);
    const invoke = vi.fn(async (host: string, channel: string, args: unknown[]) => {
      if (host !== 'device-b' || channel !== 'maker:model-catalog:read') throw new Error('read outside the task computer');
      if ((args[0] as { agentDeviceId?: string }).agentDeviceId === 'device-a') {
        throw createIpcError('INVALID_PARAMS', 'Invalid model catalog read');
      }
      return [shared];
    });
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    try {
      const picker = renderHook(() => useDevicesPluginEngines(sources.map((source) => source.catalogueKey!)));
      await act(async () => { picker.result.current.read(); });
      const choices = remotePluginEngineChoices(sources, picker.result.current.catalogues, (id, name) => name ?? id);
      expect(choices.map((choice) => [choice.providerId, choice.deviceId, choice.deviceName]))
        .toEqual([[shared.providerId, 'share:p', '来自 Magi 的分享']]);
      expect(pluginEngineSessionCreateFields(resolveActivePluginEngine(choices, {
        providerId: shared.providerId, deviceId: 'share:p', modelId: PLUGIN_ENGINE_DEFAULT_MODEL,
      })!)).toMatchObject({ providerId: shared.providerId, agentDeviceId: 'share:p' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Browsing the task computer from a remote plugin engine must explicitly relocate when a
  // local built-in model is selected, even when the panel starts by showing the task computer.
  it('returns to the task computer when selecting a local model from an active remote engine', async () => {
    const onRelocate = vi.fn(async () => true);
    const remote = { ...dsh, deviceId: 'studio', deviceName: 'Studio' };
    render(
      React.createElement(ModelSelectorContent, { purpose: 'chat',
        modelId: 'default',
        effort: 'high',
        onModelChange: vi.fn(),
        onEffortChange: vi.fn(),
        currentProviderId: remote.providerId,
        onProviderChange: vi.fn(),
        vendorKey: 'cc',
        actualRoute: true,
        sessionEngineFilter: { currentAgent: 'claude-code', onCrossEngineSelect: vi.fn() },
        remoteAgent: { devices: [{ deviceId: 'studio', name: 'Studio' }], selectedDeviceId: 'studio', onRelocate },
        pluginEngines: {
          engines: [remote],
          active: { providerId: remote.providerId, modelId: 'default', deviceId: 'studio' },
          onSelect: vi.fn(),
        },
      }),
    );
    await act(async () => {
      showAllModels();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /Opus 5.*Anthropic/ }));
    });
    expect(onRelocate).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'anthropic', modelId: 'claude-opus-5', agentDevice: null,
    }));
  });

  // 生产入口与可观察结果：remotePluginEngineChoices + ModelSelectorContent；使用端无需安装插件即可展示并选择同账号远程电脑
  // 与朋友分享(`share:<id>`)开放的插件引擎；若本机装了但未登录(unavailable)则隐藏本机置灰项、只展示远端可用项；永不回落到本机引擎。
  // 依据：2026-11-21 用户决定「同账号与朋友分享的远程插件引擎全面免装插件」。
  // 最小失败输入与 tier：unit（jsdom），本机 installedEngines=[] 时仍展示远端与分享项；远端停供时 resolveActivePluginEngine 返回 null。
  it('offers another computer’s and a friend’s shared plugin engines install-free, hides an unauthenticated local copy, and never falls back to this computer’s engine', () => {
    const offered = { supported: true, enabled: true };
    const remoteCatalogues = new Map<string, readonly PluginEngineView[] | null>([
      ['computer-b', [
        { ...engine('_root__dsh-plugin:dsh', 'DeepSeek Harness'), remoteUse: offered },
        { ...engine('cursor-plugin:cursor', 'Cursor'), remoteUse: offered },
        // Not opened for remote use, plugin without the mode, reported unavailable, an older Cindy: none is offered.
        { ...known, remoteUse: { supported: true, enabled: false } },
        { ...agy, remoteUse: { supported: false, enabled: false } },
        { ...gemini, remoteUse: offered },
        engine('old-plugin:old', 'Older Cindy'),
      ]],
      ['share:s1', [
        { ...engine('dsh-acp:dsh', 'DeepSeek Harness'), remoteUse: { supported: true, shareSupported: true, enabled: true } },
      ]],
      // Share with all models filtered out by permissions: must not synthesize a default model or appear selectable.
      ['share:empty', [
        { ...engine('agy-acp:agy', 'Antigravity'), models: [], defaultModelAllowed: false, remoteUse: { supported: true, shareSupported: true, enabled: true } },
      ]],
      // Not answered yet: offers nothing for now.
      ['computer-c', null],
    ]);
    const devices = [
      { deviceId: 'computer-b', name: 'Studio Mac' },
      { deviceId: 'share:s1', name: '来自 Magi 的分享' },
      { deviceId: 'share:empty', name: '来自 Lizi 的分享' },
      { deviceId: 'computer-c', name: null },
    ];

    // Install-free: even with zero local plugins installed, all offered remote and shared engines appear.
    const choices = remotePluginEngineChoices(devices, remoteCatalogues, (id, name) => name ?? id, []);
    expect(choices.map((choice) => [choice.providerId, choice.deviceId, choice.deviceName])).toEqual([
      ['acp-plugin:_root__dsh-plugin:dsh', 'computer-b', 'Studio Mac'],
      ['acp-plugin:cursor-plugin:cursor', 'computer-b', 'Studio Mac'],
      ['acp-plugin:dsh-acp:dsh', 'share:s1', '来自 Magi 的分享'],
    ]);

    // If a local copy is installed but unauthenticated / unavailable, the picker hides it and shows the usable remote/shared choices.
    const localUnauthenticatedDsh = engine('_ns__local__dsh-plugin:dsh', 'DeepSeek Harness', {
      availability: { state: 'unavailable', reason: 'not-signed-in', message: 'Please sign in' },
    });
    renderDraftPicker({ engines: [localUnauthenticatedDsh, ...choices], active: null, onSelect: vi.fn() });
    expect(screen.queryByRole('button', { name: 'DeepSeek Harness' })).toBeNull();
    expect(screen.getByRole('button', { name: 'DeepSeek Harness · Studio Mac' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'DeepSeek Harness · 来自 Magi 的分享' })).toBeTruthy();

    const shared = resolveActivePluginEngine([dsh, ...choices], {
      providerId: 'acp-plugin:dsh-acp:dsh', deviceId: 'share:s1', modelId: 'default',
    });
    expect(pluginEngineSessionCreateFields(shared!)).toEqual({
      agentKind: 'acp', providerId: 'acp-plugin:dsh-acp:dsh', model: 'default', effort: '', agentDeviceId: 'share:s1',
    });
    const remote = resolveActivePluginEngine([dsh, ...choices], {
      providerId: 'acp-plugin:_root__dsh-plugin:dsh', deviceId: 'computer-b', modelId: 'default',
    });
    expect(pluginEngineSessionCreateFields(remote!)).toEqual({
      agentKind: 'acp', providerId: 'acp-plugin:_root__dsh-plugin:dsh', model: 'default', effort: '', agentDeviceId: 'computer-b',
    });
    // The computer stopped offering it: the draft reads as "no engine chosen", not as this computer's engine.
    expect(resolveActivePluginEngine([dsh], {
      providerId: 'acp-plugin:_root__dsh-plugin:dsh', deviceId: 'computer-b', modelId: 'default',
    })).toBeNull();
    // This computer's engine carries no computer.
    expect(pluginEngineSessionCreateFields(resolveActivePluginEngine([dsh, ...choices], { providerId: dsh.providerId, modelId: 'default' })!))
      .not.toHaveProperty('agentDeviceId');

    // Local remote-disable / hide preferences hide or disable same-account remote plugin engines in pickers,
    // without touching received shares or the currently active choice.
    const gated = remotePluginEngineChoices(devices, remoteCatalogues, (id, name) => name ?? id, [], {
      isDisabled: (deviceId, providerId) => deviceId === 'computer-b' && providerId === 'acp-plugin:cursor-plugin:cursor',
      isHidden: (deviceId, providerId) => deviceId === 'computer-b' && providerId === 'acp-plugin:_root__dsh-plugin:dsh',
    });
    expect(visiblePluginEngineChoices(gated).map((choice) => [choice.providerId, choice.deviceId])).toEqual([
      ['acp-plugin:dsh-acp:dsh', 'share:s1'],
    ]);
    expect(visiblePluginEngineChoices(gated, { providerId: 'acp-plugin:_root__dsh-plugin:dsh', deviceId: 'computer-b' })
      .map((choice) => [choice.providerId, choice.deviceId])).toEqual([
      ['acp-plugin:_root__dsh-plugin:dsh', 'computer-b'],
      ['acp-plugin:dsh-acp:dsh', 'share:s1'],
    ]);
  });

  // 2026-11-19 用户要求插件引擎可选思考深度，展示与内置模型一致，且插件基座通用。
  it('starts the task with the chosen level where the model offers it, else the model’s own default', () => {
    const create = (modelId: string, effort?: 'max') => pluginEngineSessionCreateFields(
      resolveActivePluginEngine([leveled], { providerId: leveled.providerId, modelId, ...(effort ? { effort } : {}) })!);
    expect(create('pro', 'max').effort).toBe('max');
    expect(create('pro').effort).toBe('high');
    expect(create('flash', 'max').effort).toBe('low');
    expect(create('plain', 'max').effort).toBe('');
  });

  it('shows each model’s level like a built-in row and changes it in the row’s configuration', async () => {
    const onSelect = vi.fn();
    renderDraftPicker({ engines: [leveled], active: { providerId: leveled.providerId, modelId: 'pro', effort: 'max' }, onSelect });
    const list = screen.getByRole('listbox', { name: 'Models' });
    const rows = within(within(list).getByRole('group', { name: 'DeepSeek Harness' })).getAllByRole('option');
    // A row shows the level it would run with: the chosen one where offered, else its own default.
    expect(rows.map(levelOf)).toEqual(['max', 'low', null]);
    // No configuration for a model without levels.
    expect(rows[2]!.querySelector('[data-row-customize]')).toBeNull();

    await act(async () => {
      fireEvent.click(rows[0]!.querySelector<HTMLElement>('[data-row-customize]')!);
    });
    // The flyout is placed on the next frame (UnifiedFlyoutHost); its content exists before that.
    const slider = await screen.findByRole('slider', { hidden: true });
    expect(slider.getAttribute('aria-valuetext')).toBe('max');
    await act(async () => {
      fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    });
    expect(onSelect).toHaveBeenLastCalledWith({ providerId: leveled.providerId, modelId: 'pro', effort: 'high' });
    // Changing a level is not a pick: the picker stays open.
    expect(screen.getByRole('listbox', { name: 'Models' })).toBeTruthy();
  });

  it('routes effort slider changes to onSelectEffort without invoking onSelect', async () => {
    const onSelect = vi.fn();
    const onSelectEffort = vi.fn();
    renderDraftPicker({
      engines: [leveled],
      active: { providerId: leveled.providerId, modelId: 'pro', effort: 'max' },
      onSelect,
      onSelectEffort,
    });
    const list = screen.getByRole('listbox', { name: 'Models' });
    const rows = within(within(list).getByRole('group', { name: 'DeepSeek Harness' })).getAllByRole('option');
    await act(async () => {
      fireEvent.click(rows[0]!.querySelector<HTMLElement>('[data-row-customize]')!);
    });
    const slider = await screen.findByRole('slider', { hidden: true });
    await act(async () => {
      fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    });
    expect(onSelectEffort).toHaveBeenCalledExactlyOnceWith({ providerId: leveled.providerId, modelId: 'pro', effort: 'high' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('listbox', { name: 'Models' })).toBeTruthy();
  });

  it('restores the saved level when the row quick menu change is rejected', async () => {
    const onSelectEffort = vi.fn(() => false);
    renderDraftPicker({
      engines: [leveled],
      active: { providerId: leveled.providerId, modelId: 'pro', effort: 'max' },
      onSelect: vi.fn(),
      onSelectEffort,
    });
    const list = screen.getByRole('listbox', { name: 'Models' });
    const row = within(within(list).getByRole('group', { name: 'DeepSeek Harness' })).getAllByRole('option')[0]!;
    await act(async () => fireEvent.click(row.querySelector<HTMLElement>('[data-row-quick-config]')!));
    const slider = await screen.findByRole('slider', { hidden: true });
    await act(async () => fireEvent.keyDown(slider, { key: 'ArrowLeft' }));
    expect(onSelectEffort).toHaveBeenCalledWith({ providerId: leveled.providerId, modelId: 'pro', effort: 'high' });
    expect(slider.getAttribute('aria-valuetext')).toBe('max');
  });

  it.each([
    ['no models known → engine default', dsh, { providerId: dsh.providerId, modelId: 'default' }, 'default'],
    ['a known model is kept', known, { providerId: known.providerId, modelId: 'oc-small' }, 'oc-small'],
    ['a model the engine dropped → engine default', known, { providerId: known.providerId, modelId: 'gone' }, 'default'],
  ] as const)('creates an acp task from the draft choice: %s', (_label, view, selection, model) => {
    const active = resolveActivePluginEngine([dsh, gemini, known], selection);
    expect(active).not.toBeNull();
    expect(pluginEngineSessionCreateFields(active!)).toEqual({ agentKind: 'acp', providerId: view.providerId, model, effort: '' });
  });

  it.each([
    ['unavailable engine', { providerId: gemini.providerId, modelId: 'default' }],
    ['plugin removed', { providerId: 'acp-plugin:gone:gone', modelId: 'default' }],
    ['not a plugin engine id', { providerId: 'anthropic', modelId: 'claude-opus-5' }],
  ] as const)('falls back to the built-in model when the remembered engine cannot run: %s', (_label, selection) => {
    expect(resolveActivePluginEngine([dsh, gemini, known], selection)).toBeNull();
  });
});

// 2026-11-19 用户决定：Agent 公布了自己的模式时，权限菜单显示这些模式并在末尾保留「全部允许」(插件基座通用)。
describe('agent working modes of a plugin engine', () => {
  it('starts in the agent’s default mode, carries unified draft permissions and fails closed when unsupported', () => {
    const start = (permissionMode?: 'plan' | 'ask' | 'auto' | 'acceptEdits' | 'bypassPermissions', fallback?: 'ask' | 'auto' | 'acceptEdits' | 'bypassPermissions') =>
      resolveActivePluginEngine(
        [agy, dsh],
        { providerId: agy.providerId, modelId: 'default', ...(permissionMode ? { permissionMode } : {}) },
        fallback,
      )!.permissionMode;
    expect(start()).toBe('default');
    expect(start('plan')).toBe('plan');
    expect(start('bypassPermissions')).toBe('bypassPermissions');
    // Unified cross-harness fallback: built-in permission carries into Antigravity when selection omitted it.
    expect(start(undefined, 'bypassPermissions')).toBe('bypassPermissions');
    expect(start(undefined, 'auto')).toBe('auto');
    expect(start('bypassPermissions', 'auto')).toBe('auto');
    expect(start(undefined, 'acceptEdits')).toBe('acceptEdits');
    // Cindy's canonical 'ask' is recognized as Antigravity's 'default' mode.
    expect(start('ask')).toBe('default');
    expect(start(undefined, 'ask')).toBe('default');
    // Generic ACP without agent modes keeps bypassPermissions, recognizes 'default' as 'ask', and fails closed for 'auto'/'plan'.
    expect(pluginEnginePermissionMode('bypassPermissions', dsh)).toBe('bypassPermissions');
    expect(pluginEnginePermissionMode('default', dsh)).toBe('ask');
    expect(pluginEnginePermissionMode('auto', dsh)).toBe('ask');
    expect(pluginEnginePermissionMode('plan', dsh)).toBe('ask');
    expect(pluginEnginePermissionMode('bypassPermissions', null)).toBe('bypassPermissions');
    expect(pluginEnginePermissionMode('plan', null)).toBe('ask');
  });

  it('lists the agent’s modes in its order with unified labels and Full access last in the permission menu', async () => {
    const onPermissionModeChange = vi.fn();
    render(React.createElement(PermissionSelector, {
      permissionMode: 'plan', onPermissionModeChange, pluginEngineModes: agy.permissionModes, useMorphPopover: false,
    }));
    const trigger = screen.getByRole('button');
    expect(trigger.textContent).toContain('Plan');
    await act(async () => {
      fireEvent.click(trigger);
    });
    const labels = agy.permissionModes.map((mode) => mode.displayName);
    const options = labels.map((label) => screen.getAllByText(label).at(-1)!);
    expect(options.map((node) => labels.indexOf(node.textContent!))).toEqual([0, 1, 2, 3, 4]);
    for (let index = 1; index < options.length; index += 1) {
      expect(options[index - 1]!.compareDocumentPosition(options[index]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    await act(async () => {
      fireEvent.click(options[1]!);
    });
    expect(onPermissionModeChange).toHaveBeenCalledWith('acceptEdits');
  });
});

// 回归：选择器 §2.1 要求触发按钮显示实际选择。现有自有模型测试不覆盖 @供应商、
// 且引擎不报模型的草稿；unit（jsdom）渲染真实 ModelSelector，核对按钮文字和读屏名称。
describe('host-routed plugin engine trigger', () => {
  const grok = engine('grok-plugin:grok', 'Grok', { hostModelRouting: { protocols: ['openai-responses'] } });
  const grokId = 'grok-4.7';
  const row = (id: string, name: string): CatalogModel => ({
    id, name, contextWindow: 200_000, efforts: [], defaultEffort: null,
  });
  const source = (id: string, model: CatalogModel, source: ProviderView['source']): ProviderView => ({
    id, name: id, source, agents: ['codex'], auth: { method: 'oauth' }, connected: true,
    routing: { codex: { wireProtocol: 'openai-responses', upstream: 'https://fixture.invalid', authStrategy: 'oauth-passthrough' } },
    models: { codex: [model] },
  });
  const xai = source('xai', row(grokId, 'Grok 4.7'), 'builtin');
  const renderTrigger = (view: PluginEngineView, hostProviderId: string, modelId: string, providers: ProviderView[]) =>
    render(React.createElement(ModelSelector, {
      purpose: 'chat', modelId: 'claude-opus-5', effort: '', vendorKey: 'cc', remoteAgent: undefined,
      onModelChange: vi.fn(), onEffortChange: vi.fn(), providersOverride: providers,
      pluginEngines: {
        engines: [view],
        active: { providerId: pluginEngineHostRoutedProviderId(view.key, hostProviderId), modelId },
        onSelect: vi.fn(),
      },
    }));

  it('shows the selected model name from the chosen host provider', () => {
    const unrelated = source('other-source', row(grokId, 'Wrong source name'), 'user');
    renderTrigger(grok, xai.id, grokId, [unrelated, xai]);
    const trigger = screen.getByRole('button', { name: 'Select model. Current: Grok · Grok 4.7' });
    expect(trigger.textContent).toBe('Grok 4.7');
  });

  const wireModelId = 'fixture-wire-id';
  const boundModel = (id: string, name: string): CatalogModel => ({
    ...row(id, name),
    selectedInterface: {
      profileId: 'fixture-interface', providerId: 'custom-host', revision: '1',
      api: 'openai-responses', wireModelId,
      route: { baseUrl: 'https://fixture.invalid', wireProtocol: 'openai-responses' },
      defaults: {}, compatibility: [], preferred: true,
    },
  });

  // Codex review #15838, unit/jsdom: the chosen provider's active interface
  // can use a different ID from the catalog row. The existing cases only
  // exercise identical IDs. Render the real trigger with a saved wire ID.
  it('shows the catalog name for the saved wire ID of the host model interface', () => {
    const provider = source('custom-host', boundModel('fixture-catalog-id', 'Host catalog model'), 'user');
    renderTrigger(grok, provider.id, wireModelId, [provider]);
    const trigger = screen.getByRole('button', { name: 'Select model. Current: Grok · Host catalog model' });
    expect(trigger.textContent).toBe('Host catalog model');
  });

  // Codex #15947, unit/jsdom: the saved wire ID does not identify which runtime
  // projected this model. Two catalog rows sharing it must not yield the first
  // runtime's name; two projections of one row must still show the name.
  it.each([
    { piId: 'pi-catalog-id', piName: 'Pi catalog model', label: 'Model details unavailable' },
    { piId: 'fixture-catalog-id', piName: 'Host catalog model', label: 'Host catalog model' },
  ])('resolves cross-runtime interface bindings to $label', ({ piId, piName, label }) => {
    const codexModel = boundModel('fixture-catalog-id', 'Host catalog model');
    const primary = source('custom-host', codexModel, 'user');
    const provider: ProviderView = {
      ...primary, agents: ['codex', 'pi'],
      models: { codex: [codexModel], pi: [boundModel(piId, piName)] },
    };
    renderTrigger(grok, provider.id, wireModelId, [provider]);
    expect(screen.getByRole('button', { name: `Select model. Current: Grok · ${label}` })).toBeTruthy();
    if (label === 'Model details unavailable') {
      expect(screen.queryByText('Host catalog model')).toBeNull();
      expect(screen.queryByText('Pi catalog model')).toBeNull();
    }
  });

  it('keeps the unavailable label when only another source knows the model', () => {
    const unrelated = source('other-source', row(grokId, 'Wrong source name'), 'user');
    renderTrigger(grok, xai.id, grokId, [unrelated]);
    const trigger = screen.getByRole('button', { name: 'Select model. Current: Grok · Model details unavailable' });
    expect(trigger.textContent).not.toContain(grokId);
  });
});

describe('a task running on a plugin engine', () => {
  const renderTaskTrigger = (view: PluginEngineView | null, onSelectModel = vi.fn(async () => true)) =>
    render(
      React.createElement(ModelSelector, { purpose: 'chat',
        modelId: 'oc-large',
        effort: 'high',
        onModelChange: vi.fn(),
        onEffortChange: vi.fn(),
        vendorKey: 'cc',
        remoteAgent: undefined,
        actualRoute: true,
        pluginEngineSession: {
          providerId: known.providerId,
          engine: view,
          engineName: view?.name ?? 'Plugin engine',
          modelId: 'oc-large',
          onSelectModel,
        },
      }),
    );

  it('names the engine and its model on the trigger, never a built-in Harness, and switches among its models', async () => {
    const onSelectModel = vi.fn(async () => true);
    renderTaskTrigger(known, onSelectModel);
    const trigger = screen.getByRole('button', { name: 'Select model. Current: OpenCode · OC Large' });
    // Aligned with built-in composer triggers and Mobile: leading engine icon + model name without
    // redundant "OpenCode · " prefix; full "OpenCode · OC Large" remains in title and aria-label.
    expect(trigger.textContent).toBe('OC Large');
    expect(trigger.getAttribute('title')).toBe('OpenCode · OC Large');
    expect(trigger.textContent).not.toMatch(/Claude|Codex|Pi\b/);
    await act(async () => {
      fireEvent.click(trigger);
    });
    const list = await screen.findByRole('listbox', { name: 'Models' });
    expect(within(list).queryByText('Opus 5')).toBeNull();
    await act(async () => {
      fireEvent.click(within(list).getByRole('option', { name: /OC Small/ }));
    });
    expect(onSelectModel).toHaveBeenCalledWith('oc-small');
  });

  it('shows the task’s level on the trigger and applies level changes and model switches to the task', async () => {
    const onSelectModel = vi.fn(async () => true);
    render(React.createElement(ModelSelector, { purpose: 'chat',
      modelId: 'pro',
      effort: 'max',
      onModelChange: vi.fn(),
      onEffortChange: vi.fn(),
      vendorKey: 'cc',
      remoteAgent: undefined,
      actualRoute: true,
      pluginEngineSession: {
        providerId: leveled.providerId, engine: leveled, engineName: leveled.name, modelId: 'pro', effort: 'max', onSelectModel,
      },
    }));
    const trigger = screen.getByRole('button', { name: 'Select model. Current: DeepSeek Harness · Pro · max' });
    expect(trigger.querySelector('[data-plugin-engine-trigger-effort]')?.textContent).toBe('Max');
    await act(async () => {
      fireEvent.click(trigger);
    });
    const list = await screen.findByRole('listbox', { name: 'Models' });
    const rows = within(list).getAllByRole('option');
    expect(rows.map(levelOf)).toEqual(['max', 'low', null]);

    await act(async () => {
      fireEvent.contextMenu(rows[0]!);
    });
    await act(async () => {
      fireEvent.keyDown(await screen.findByRole('slider', { hidden: true }), { key: 'ArrowLeft' });
    });
    expect(onSelectModel).toHaveBeenLastCalledWith('pro', 'high');

    // Another model keeps the task's level where offered, else runs with its own default; none for a model without levels.
    await act(async () => {
      fireEvent.click(within(list).getByRole('option', { name: /Plain/ }));
    });
    expect(onSelectModel).toHaveBeenLastCalledWith('plain');
  });

  // Unit: a task with no recorded effort follows the plugin default even after the draft default changes.
  it.each(['plugin panel', 'unified menu', 'unified menu with a pending engine switch'] as const)('keeps the plugin default for a running task in the %s', async (surface) => {
    const [pro, flash, plain] = leveled.models;
    const engine = {
      ...leveled,
      models: [
        { ...pro!, defaultEffort: 'low' as const, declaredDefaultEffort: 'high' as const },
        { ...flash!, declaredDefaultEffort: null },
        plain!,
      ],
    };
    const selection = { providerId: engine.providerId, modelId: 'pro' };
    const active = resolveActivePluginEngine([engine], selection)!;
    const pendingSwitch = surface === 'unified menu with a pending engine switch';
    const unifiedMenu = surface !== 'plugin panel';
    const nextEngine = {
      ...agy,
      models: [{ ...engine.models[0]!, displayName: 'Next model' }],
    };
    const pendingSelection = { providerId: nextEngine.providerId, modelId: 'pro', effort: 'high' as const };
    const onSelect = vi.fn((picked: typeof selection) => {
      const target = picked.providerId === engine.providerId ? engine : nextEngine;
      return resolvePluginEngineSessionSwitchEffort(picked, target, selection, pendingSwitch ? pendingSelection : null) === 'high';
    });
    expect(pluginEngineSessionCreateFields(active).effort).toBe('low');

    render(React.createElement(ModelSelector, { purpose: 'chat',
      modelId: 'pro',
      effort: '',
      onModelChange: vi.fn(),
      onEffortChange: vi.fn(),
      vendorKey: 'cc',
      remoteAgent: undefined,
      actualRoute: true,
      ...(unifiedMenu ? {
        pluginEngines: {
          engines: pendingSwitch ? [engine, nextEngine] : [engine],
          active: pendingSwitch ? pendingSelection : selection,
          running: selection,
          onSelect,
        },
      } : {}),
      pluginEngineSession: {
        providerId: engine.providerId, engine, engineName: engine.name, modelId: 'pro', onSelectModel: vi.fn(),
      },
    }));
    const trigger = screen.getByRole('button', { name: 'Select model. Current: DeepSeek Harness · Pro · high' });
    await act(async () => { fireEvent.click(trigger); });
    const list = await screen.findByRole('listbox', { name: 'Models' });
    if (pendingSwitch) {
      const pending = within(list).getByRole('group', { name: 'Antigravity' });
      expect(within(pending).getByRole('option', { name: /Next model/ }).getAttribute('aria-selected')).toBe('true');
      fireEvent.click(screen.getByRole('button', { name: 'DeepSeek Harness' }));
    }
    const group = unifiedMenu ? within(list).getByRole('group', { name: 'DeepSeek Harness' }) : list;
    expect(within(group).getAllByRole('option').map(levelOf)).toEqual(['high', null, null]);
    if (pendingSwitch) {
      fireEvent.click(screen.getByRole('button', { name: 'Antigravity' }));
      const next = within(list).getByRole('group', { name: 'Antigravity' });
      const nextRow = within(next).getByRole('option', { name: /Next model/ });
      expect(levelOf(nextRow)).toBe('high');
      await act(async () => { fireEvent.click(nextRow); });
      expect(onSelect).toHaveReturnedWith(true);
      await act(async () => { fireEvent.click(trigger); });
    }
    if (unifiedMenu) {
      const search = screen.getByRole('textbox', { name: 'Search models' });
      await act(async () => { fireEvent.change(search, { target: { value: 'Pro' } }); });
      const row = within(await screen.findByRole('listbox', { name: 'Models' })).getByRole('option', { name: /Pro/ });
      expect(levelOf(row)).toBe('high');
      await act(async () => { fireEvent.click(row); });
      expect(onSelect).toHaveBeenLastCalledWith(selection);
      expect(onSelect).toHaveLastReturnedWith(true);
    }
  });

  it('falls back to the generic engine label when the plugin is gone', () => {
    renderTaskTrigger(null);
    expect(screen.getByRole('button', { name: 'Select model. Current: Plugin engine · Model details unavailable' })).toBeTruthy();
  });

  it.each([
    ['acp', 'acp'],
    ['cc', 'cc'],
    ['codex', 'codex'],
    ['pi', 'pi'],
    [null, 'cc'],
  ] as const)('task identity icon for agent_kind %s', (kind, icon) => {
    expect(engineIconKindOf(kind)).toBe(icon);
  });

  // Unit: plugin engines declaring reportsUsage must surface their remaining quota or balance
  // on the Desktop model picker group header through the shared usage reader. Minimal failing
  // input: EngineBlock omits PluginEngineGroupQuota so no [data-plugin-engine-quota] renders.
  it('shows remaining quota on the plugin engine group header when reportsUsage is enabled', async () => {
    const getPluginEngineUsage = vi.fn(async () => ({
      updatedAt: Date.now(),
      windows: [{ label: 'Weekly', remainingPercent: 64, resetsAt: Date.now() + 2 * 3_600_000 }],
    }));
    const prevApi = window.electronAPI;
    window.electronAPI = { ...(prevApi ?? {}), maker: { ...(prevApi?.maker ?? {}), getPluginEngineUsage } } as typeof window.electronAPI;
    try {
      const reporting = engine('quota-demo:dsh', 'Quota Demo', { reportsUsage: true });
      renderDraftPicker({ engines: [reporting], active: null, onSelect: vi.fn() });
      showAllModels();
      const quotaEl = await screen.findByLabelText(/Weekly · 64%/);
      expect(quotaEl.getAttribute('data-plugin-engine-quota')).toBe(reporting.providerId);
      expect(quotaEl.textContent).toContain('64%');
      expect(within(quotaEl).queryByRole('progressbar')).toBeNull();
      const railTab = screen.getByRole('button', { name: 'Quota Demo' });
      expect(railTab.querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining')).toBe('64');
      expect(getPluginEngineUsage).toHaveBeenCalledWith(reporting.key);
      expect(getPluginEngineUsage).toHaveBeenCalledTimes(1);
    } finally {
      window.electronAPI = prevApi;
    }
  });

  // #14178, unit/jsdom: the real picker must use the enabled account's model windows,
  // not the paused default account's usage. Existing cases cover only single-account reads.
  it('shows the enabled plugin account quota instead of the paused default', async () => {
    const now = Date.now();
    const usage = (remainingPercent: number) => ({
      updatedAt: now,
      windows: [{ label: 'Gemini Models · weekly', remainingPercent, windowMinutes: 10080, models: ['gemini-4-neon'] }],
    });
    const reporting = engine('_root__cindy-antigravity-acp:agy', 'Antigravity', {
      reportsUsage: true,
      accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
        { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5' },
      ],
    });
    const previous = window.electronAPI;
    let remaining = 73;
    const listeners: ((event: { providerId: string }) => void)[] = [];
    const command = vi.fn(async (input: { action: string; providerId: string; taskId?: string }) => ({
          providerId: reporting.providerId,
          configured: true,
          ...(input.taskId ? { boundAccountId: 'default' } : {}),
          accounts: [
            { id: 'default', paused: true, status: 'ready', running: 0, limit: 1, usage: { plugin: usage(15) } },
            { id: 'second', paused: false, status: 'ready', running: 0, limit: 1, usage: { plugin: usage(remaining) } },
          ],
        }));
    window.electronAPI = {
      ...previous,
      maker: { ...previous?.maker, getPluginEngineUsage: vi.fn(async () => usage(15)) },
      subscriptionAccounts: {
        command,
        onChanged: (listener: (event: { providerId: string }) => void) => { listeners.push(listener); return () => {}; },
      },
    } as unknown as typeof window.electronAPI;
    try {
      renderDraftPicker({ engines: [reporting], active: null, onSelect: vi.fn() }, 'bound-task');
      showAllModels();
      expect(await screen.findByLabelText(/Gemini · 73%/)).toBeTruthy();
      const row = screen.getByRole('option', { name: /Gemini 4 Neon/ });
      expect(row.querySelector('[data-model-source-details]')?.textContent).toContain('73%');
      const unrelated = screen.getByRole('option', { name: /Claude Sonnet 5.5/ });
      expect(unrelated.querySelector('[data-model-source-details]')?.textContent).not.toContain('73%');
      fireEvent.click(within(row).getByRole('button', { name: 'Add favorite' }));
      const favorites = within(screen.getByRole('listbox', { name: 'Models' })).getByRole('group', { name: 'Favorites' });
      expect(within(favorites).getByRole('option', { name: /Gemini 4 Neon/ }).textContent).toContain('73%');
      const pluginReads = () => command.mock.calls.filter(([input]) => input.providerId === reporting.providerId);
      expect(pluginReads()).toHaveLength(1);
      expect(pluginReads()[0]?.[0].taskId).toBeUndefined();
      remaining = 52;
      act(() => listeners.forEach((listener) => listener({ providerId: reporting.providerId })));
      expect(await screen.findByLabelText(/Gemini · 52%/)).toBeTruthy();
      expect(pluginReads()).toHaveLength(2);
    } finally {
      window.electronAPI = previous;
    }
  });

  // #14178 review, unit/jsdom: another computer's engine arrives while the picker is open.
  // The preview must not change the tree the picker lives in: a remount loses the scroll
  // position, the keyboard focus and the open menus.
  it('keeps the picker mounted when another computer’s engine arrives', async () => {
    const reporting = engine('quota-mount:dsh', 'Mount Pool', {
      reportsUsage: true,
      accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
      models: [{ id: 'model', displayName: 'Mount Model' }],
    });
    const previous = window.electronAPI;
    const command = vi.fn(async (input: { providerId: string }) => ({
      providerId: input.providerId, configured: true, accounts: [],
    }));
    const invoke = vi.fn<(device: string, channel: string, args: { providerId: string }[]) => Promise<unknown>>(
      async (_device, _channel, args) => ({
        providerId: args[0]?.providerId, configured: true, accounts: [],
      }),
    );
    window.electronAPI = {
      ...previous,
      subscriptionAccounts: { command, onChanged: () => () => {} },
      deviceLink: { ...previous?.deviceLink, invoke, onRemotePush: () => () => {}, onStatusChanged: () => () => {} },
    } as unknown as typeof window.electronAPI;
    try {
      const { rerender } = render(draftPickerElement({ engines: [reporting], active: null, onSelect: vi.fn() }));
      showAllModels();
      const row = (await screen.findAllByRole('option', { name: /Mount Model/ }))[0]!;
      const favorite = within(row).getByRole('button', { name: 'Add favorite' });
      favorite.focus();
      expect(document.activeElement).toBe(favorite);
      rerender(draftPickerElement({
        engines: [reporting, { ...reporting, key: 'quota-mount:dsh-2', deviceId: 'other-computer' }],
        active: null,
        onSelect: vi.fn(),
      }));
      await screen.findAllByRole('option', { name: /Mount Model/ });
      expect(document.activeElement).toBe(favorite);
    } finally {
      window.electronAPI = previous;
    }
  });

  // #14178 review, unit/jsdom: an unrelated account change is not this plugin’s change.
  // The pool of a plugin engine is named by its own event; another pool’s event must not
  // make every plugin preview read its pool again.
  it('does not read a plugin pool again when another pool changes', async () => {
    const reporting = engine('quota-scope:dsh', 'Scope Pool', {
      reportsUsage: true,
      accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
      models: [{ id: 'model', displayName: 'Scope Model' }],
    });
    const previous = window.electronAPI;
    const listeners: ((event: { providerId: string }) => void)[] = [];
    const command = vi.fn(async (input: { providerId: string }) => ({
      providerId: input.providerId, configured: true, accounts: [
        { id: 'default', paused: false, status: 'ready', running: 0, limit: 1, usage: { plugin: { updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent: 64, windowMinutes: 10080 }] } } },
      ],
    }));
    window.electronAPI = {
      ...previous,
      subscriptionAccounts: {
        command,
        onChanged: (listener: (event: { providerId: string }) => void) => { listeners.push(listener); return () => {}; },
      },
    } as unknown as typeof window.electronAPI;
    try {
      renderDraftPicker({ engines: [reporting], active: null, onSelect: vi.fn() });
      showAllModels();
      expect(await screen.findByLabelText(/Weekly · 64%/)).toBeTruthy();
      const pluginReads = () => command.mock.calls.filter(([input]) => input.providerId === reporting.providerId);
      expect(pluginReads()).toHaveLength(1);
      act(() => listeners.forEach((listener) => listener({ providerId: 'openai' })));
      expect(pluginReads()).toHaveLength(1);
      act(() => listeners.forEach((listener) => listener({ providerId: reporting.providerId })));
      expect(pluginReads()).toHaveLength(2);
    } finally {
      window.electronAPI = previous;
    }
  });

  // #14178, unit/jsdom: a configured empty or ambiguous pool must not display the CLI default's quota.
  it.each([
    { name: 'no accounts', accounts: [] },
    { name: 'multiple accounts', accounts: [
      { id: 'a', paused: false, status: 'ready', running: 0, limit: 1, usage: { plugin: { updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent: 40, windowMinutes: 10080 }] } } },
      { id: 'b', paused: false, status: 'ready', running: 0, limit: 1, usage: { plugin: { updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent: 70, windowMinutes: 10080 }] } } },
    ] },
  ])('does not borrow default quota for a configured pool with $name', async ({ accounts }) => {
    const reporting = engine('quota-pool-test:dsh', 'Pool Test', {
      reportsUsage: true,
      accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
      models: [{ id: 'model', displayName: 'Pool Model' }],
    });
    const previous = window.electronAPI;
    const command = vi.fn(async () => ({ providerId: reporting.providerId, configured: true, accounts }));
    const getPluginEngineUsage = vi.fn(async () => ({ updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent: 15, windowMinutes: 10080 }] }));
    window.electronAPI = {
      ...previous,
      maker: { ...previous?.maker, getPluginEngineUsage },
      subscriptionAccounts: { command, onChanged: () => () => {} },
    } as unknown as typeof window.electronAPI;
    try {
      renderDraftPicker({ engines: [reporting], active: null, onSelect: vi.fn() });
      await waitFor(() => expect(command).toHaveBeenCalled());
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByLabelText(/Weekly · (15|40|70)%/)).toBeNull();
      expect(getPluginEngineUsage).not.toHaveBeenCalled();
    } finally {
      window.electronAPI = previous;
    }
  });

  // #14178, unit/jsdom: only an explicitly unconfigured pool permits the legacy usage fallback.
  it('falls back to engine usage when the host confirms there is no pool', async () => {
    const reporting = engine('quota-no-pool:dsh', 'No Pool', {
      reportsUsage: true,
      accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
      models: [{ id: 'model', displayName: 'Pool Model' }],
    });
    const previous = window.electronAPI;
    const getPluginEngineUsage = vi.fn(async () => ({ updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent: 61, windowMinutes: 10080 }] }));
    window.electronAPI = {
      ...previous,
      maker: { ...previous?.maker, getPluginEngineUsage },
      subscriptionAccounts: { command: vi.fn(async () => ({ providerId: reporting.providerId, configured: false, accounts: [] })), onChanged: () => () => {} },
    } as unknown as typeof window.electronAPI;
    try {
      renderDraftPicker({ engines: [reporting], active: null, onSelect: vi.fn() });
      showAllModels();
      expect(await screen.findByLabelText(/Weekly · 61%/)).toBeTruthy();
      expect(getPluginEngineUsage).toHaveBeenCalledTimes(1);
    } finally {
      window.electronAPI = previous;
    }
  });

  // #14178, unit/jsdom: same engine on another computer uses only that computer's pool;
  // a shared-provider device cannot request private account usage.
  it('isolates remote pools and never reads a shared device pool', async () => {
    const reporting = engine('quota-remote:dsh', 'Remote Pool', {
      reportsUsage: true,
      accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
      models: [{ id: 'model', displayName: 'Remote Model' }],
    });
    const previous = window.electronAPI;
    const invoke = vi.fn<(device: string, channel: string, args: unknown[]) => Promise<unknown>>(async () => ({
      providerId: reporting.providerId, configured: true,
      accounts: [{ id: 'remote', paused: false, status: 'ready', running: 0, limit: 1,
        usage: { plugin: { updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent: 81, windowMinutes: 10080 }] } } }],
    }));
    const command = vi.fn(async () => ({ providerId: reporting.providerId, configured: true, accounts: [] }));
    const getPluginEngineUsage = vi.fn();
    window.electronAPI = {
      ...previous,
      maker: { ...previous?.maker, getPluginEngineUsage },
      subscriptionAccounts: { command, onChanged: () => () => {} },
      deviceLink: { ...previous?.deviceLink, invoke, onRemotePush: () => () => {}, onStatusChanged: () => () => {} },
    } as unknown as typeof window.electronAPI;
    try {
      renderDraftPicker({ engines: [
        { ...reporting, deviceId: 'remote-computer', deviceName: 'Remote' },
        { ...reporting, deviceId: 'share:friend', deviceName: 'Shared' },
      ], active: null, onSelect: vi.fn() });
      showAllModels();
      expect(await screen.findByLabelText(/Weekly · 81%/)).toBeTruthy();
      const poolReads = invoke.mock.calls.filter(([, channel]) => channel === 'maker:subscription-accounts');
      expect(poolReads).toHaveLength(1);
      expect(poolReads[0]?.[0]).toBe('remote-computer');
      expect(invoke.mock.calls.some(([device]) => device === 'share:friend')).toBe(false);
      expect(getPluginEngineUsage).not.toHaveBeenCalled();
    } finally {
      window.electronAPI = previous;
    }
  });

  it('uses the mixed balance in a local multi-account engine header', () => {
    const reporting = engine('quota-demo:dsh', 'Quota Demo', { reportsUsage: true });
    render(
      <MixedBalanceLookupProvider lookup={(id) => id === reporting.providerId
        ? { name: 'Quota Demo', left: 65, usageCard: { title: 'Quota Demo', windows: [] }, resetSoon: [] }
        : null}>
        <PluginEnginesSection picker={{ engines: [reporting], active: null, onSelect: vi.fn() }} query="" onPicked={vi.fn()} />
      </MixedBalanceLookupProvider>,
    );
    const group = screen.getByRole('group', { name: 'Quota Demo' });
    expect(group.querySelector('[data-mixed-balance-summary]')?.textContent).toContain('65%');
    expect(group.querySelector('[data-plugin-engine-quota]')).toBeNull();
  });

  // 生产入口与可观察结果：真实的 ModelSelectorContent (UnifiedModelRail + PluginEnginesSection) 与 PluginEngineSessionPanel；
  // Antigravity 上报 Gemini 与 Claude/GPT 两组独立配额时，左侧栏保持与内置供应商一致的单根 22×3px 进度条，
  // 列表分组头内联分开显示 Gemini 与 Claude & GPT（不画双条进度条），各模型行 L2 展示自身所属配额池的倒计时与余量，
  // 且侧栏与列表共享一次用量读取；远控电脑上的插件引擎走 deviceLink.invoke 读取被控端用量。
  // 规则依据：用户需求「AntiGravity 在模型选择器展示余额进度条，Gemini 与其他模型分开显示，不要两根线，参照其他模型风格」。
  // 最小失败输入与 tier：unit(jsdom)，侧栏画多根线、分组头未区分 Gemini/Claude & GPT、或模型行 L2 混用配额池。
  it('renders single rail quota bar and separates Gemini vs Claude & GPT quota across header and model rows for Antigravity', async () => {
    const now = Date.now();
    const getPluginEngineUsage = vi.fn(async () => ({
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', remainingPercent: 89.23, resetsAt: now + 6 * 86_400_000, windowMinutes: 10080 },
        { label: 'Gemini Models · 5h', remainingPercent: 8.4, resetsAt: now + 3_600_000, windowMinutes: 300 },
        { label: 'Claude and GPT models · weekly', remainingPercent: 84.09, resetsAt: now + 6 * 86_400_000, windowMinutes: 10080 },
        { label: 'Claude and GPT models · 5h', remainingPercent: 100, windowMinutes: 300 },
      ],
    }));
    const prevApi = window.electronAPI;
    window.electronAPI = { ...(prevApi ?? {}), maker: { ...(prevApi?.maker ?? {}), getPluginEngineUsage } } as typeof window.electronAPI;
    try {
      const agy = engine('_root__cindy-antigravity-acp:agy', 'Antigravity', {
        reportsUsage: true,
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
          { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5' },
        ],
      });
      renderDraftPicker({ engines: [agy], active: null, onSelect: vi.fn() });

      showAllModels();
      // Header focuses on the single active/first visible model's pool (Gemini 8% usable / 89% cycle with 5h low),
      // without surfacing unrelated Claude & GPT balances in the header.
      const quotaHeader = await screen.findByLabelText(/Gemini · 8%/);
      expect(quotaHeader.getAttribute('data-plugin-engine-quota')).toBe(agy.providerId);
      expect(within(quotaHeader).queryByRole('progressbar')).toBeNull();

      const groupParts = [...quotaHeader.querySelectorAll('[data-plugin-engine-quota-group]')];
      expect(groupParts).toHaveLength(1);
      expect(groupParts[0]?.textContent).toContain('Gemini');
      expect(groupParts[0]?.textContent).toContain('8%');
      expect(groupParts[0]?.textContent).toContain('89%');
      expect(groupParts[0]?.textContent).not.toContain('Claude & GPT');
      expect(groupParts[0]?.querySelector('[data-quota-warning]')).toBeTruthy();

      // Each model row shows its own pool's quota on L2, matching built-in ModelSourceDetails.
      const geminiRow = screen.getByRole('option', { name: /Gemini 4 Neon/ });
      const claudeRow = screen.getByRole('option', { name: /Claude Sonnet 5\.5/ });
      expect(geminiRow.querySelector('[data-model-source-details]')?.textContent).toContain('8%');
      expect(claudeRow.querySelector('[data-model-source-details]')?.textContent).toContain('84%');
      expect(claudeRow.querySelector('[data-model-source-details]')?.textContent).not.toContain('8%');

      // Left rail tab keeps one single 22×3px weekly bar for the tightest available pool (Claude & GPT 84%)
      // and carries the low-5h warning dot for Gemini.
      const railTab = screen.getByRole('button', { name: 'Antigravity' });
      const railBars = [...railTab.querySelectorAll('[data-weekly-remaining]')];
      expect(railBars).toHaveLength(1);
      expect(railBars[0]?.getAttribute('data-weekly-remaining')).toBe('84');
      expect(railTab.querySelector('[data-quota-warning="low"]')).toBeTruthy();
      expect(railTab.getAttribute('aria-description')).toContain('Gemini');
      expect(railTab.getAttribute('aria-description')).toContain('Claude and GPT models');

      // Rail + list header share one single cached usage read.
      expect(getPluginEngineUsage).toHaveBeenCalledTimes(1);
      expect(getPluginEngineUsage).toHaveBeenCalledWith(agy.key);
    } finally {
      window.electronAPI = prevApi;
    }
  });

  it('routes plugin engine usage through deviceLink when PluginEngineSessionPanel targets a controlled device', async () => {
    const now = Date.now();
    const getPluginEngineUsage = vi.fn(async () => ({ updatedAt: now, windows: [] }));
    const invoke = vi.fn(async () => ({
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 57, resetsAt: now + 3_600_000 },
        { label: 'Claude and GPT models · weekly', remainingPercent: 84, resetsAt: now + 6 * 86_400_000 },
      ],
    }));
    const prevApi = window.electronAPI;
    window.electronAPI = {
      ...(prevApi ?? {}),
      maker: { ...(prevApi?.maker ?? {}), getPluginEngineUsage },
      deviceLink: {
        ...(prevApi?.deviceLink ?? {}),
        invoke,
        onRemotePush: () => () => {},
        onStatusChanged: () => () => {},
      },
    } as typeof window.electronAPI;
    try {
      const agy = engine('remote-agy:agy', 'Antigravity', {
        reportsUsage: true,
        models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      });
      render(
        React.createElement(ModelSelector, { purpose: 'chat',
          modelId: 'gemini-4-neon',
          effort: 'medium',
          onModelChange: vi.fn(),
          onEffortChange: vi.fn(),
          deviceId: 'device-remote-host',
          actualRoute: true,
          remoteAgent: undefined,
          pluginEngineSession: {
            providerId: agy.providerId,
            engine: agy,
            engineName: agy.name,
            modelId: 'gemini-4-neon',
            readCatalogue: vi.fn(),
            onSelectModel: vi.fn(),
          },
        }),
      );
      fireEvent.click(screen.getByRole('button', { name: /Select model/ }));
      const quotaHeader = await screen.findByLabelText(/Gemini · 57%/);
      expect(quotaHeader.textContent).toContain('Gemini');
      expect(quotaHeader.textContent).toContain('57%');
      expect(quotaHeader.textContent).not.toContain('Claude & GPT');
      expect(invoke).toHaveBeenCalledWith('device-remote-host', 'maker:get-plugin-engine-usage', [agy.key]);
      expect(getPluginEngineUsage).not.toHaveBeenCalled();
    } finally {
      window.electronAPI = prevApi;
    }
  });

  // Regression (#12247 review + plugin display parity): while the Desktop picker remains open
  // across a short window's reset time, the local display clock drops the expired 5h low warning
  // while retaining the weekly primary readout without triggering extra usage IPC calls.
  it('advances the local clock while open to hide expired plugin windows without re-fetching', async () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-11-23T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    const getPluginEngineUsage = vi.fn(async () => ({
      updatedAt: baseNow,
      windows: [
        { label: '5h', windowMinutes: 300, remainingPercent: 8, resetsAt: baseNow + 90_000 },
        { label: 'Weekly', windowMinutes: 10080, remainingPercent: 82, resetsAt: baseNow + 3 * 3_600_000 },
      ],
    }));
    const prevApi = window.electronAPI;
    window.electronAPI = { ...(prevApi ?? {}), maker: { ...(prevApi?.maker ?? {}), getPluginEngineUsage } } as typeof window.electronAPI;
    try {
      const reporting = engine('quota-clock:dsh', 'Quota Clock', { reportsUsage: true });
      renderDraftPicker({ engines: [reporting], active: null, onSelect: vi.fn() });
      showAllModels();
      await act(async () => { await Promise.resolve(); });
      const quotaButton = screen.getByLabelText(/Weekly · 8%/);
      expect(quotaButton.querySelector('[data-quota-warning]')).toBeTruthy();

      await act(async () => {
        vi.advanceTimersByTime(95_000);
      });
      expect(screen.getByLabelText(/Weekly · 82%/).querySelector('[data-quota-warning]')).toBeNull();
      expect(getPluginEngineUsage).toHaveBeenCalledTimes(1);
    } finally {
      window.electronAPI = prevApi;
      vi.useRealTimers();
    }
  });

  // 生产入口与可观察结果：真实 ModelSelectorContent + UnifiedModelRail + PluginEnginesSection +
  // PluginEngineFavoriteRow + ModelSelector trigger；验证插件引擎左侧栏周配额条、组头可点按钮、
  // 全量/收藏行按模型分组显示最紧配额、单引擎视图去重、以及远程控制电脑 / 分享隐私作用域。
  // 规则依据：model-selector-unified 展示一致性与 remote-and-mobile-adaptation 远控/分享归属边界。
  // 覆盖缺口：此前无插件引擎左侧栏周配额条、多模型分组行配额、以及 deviceId 远控不借本机用量的测试。
  // 最小失败输入与 tier：unit(jsdom)；左侧栏无 data-weekly-remaining、Gemini 行混出 Claude 组配额、
  // 或远控 deviceId="studio-mac" 时错误调本机 getPluginEngineUsage / 分享 share: 误发用量 IPC。
  it('aligns rail bar, clickable group header, per-model source rows, favorites, and remote/share usage scoping', async () => {
    const now = Date.now();
    const agyUsage = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 95, resetsAt: now + 7 * 24 * 3_600_000 },
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 4 * 3_600_000 },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 60, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', windowMinutes: 300, remainingPercent: 8, resetsAt: now + 2 * 3_600_000 },
      ],
    };
    const getPluginEngineUsage = vi.fn(async () => agyUsage);
    const invoke = vi.fn(async () => agyUsage);
    const prevApi = window.electronAPI;
    window.electronAPI = {
      ...(prevApi ?? {}),
      maker: { ...(prevApi?.maker ?? {}), getPluginEngineUsage },
      deviceLink: {
        ...(prevApi?.deviceLink ?? {}),
        invoke,
        onRemotePush: vi.fn(() => () => {}),
        onStatusChanged: vi.fn(() => () => {}),
      },
    } as typeof window.electronAPI;
    try {
      const agyEngine = engine('antigravity-parity:agy', 'Antigravity', {
        reportsUsage: true,
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high', 'max'], defaultEffort: 'high' },
          { id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7', efforts: ['high', 'max'], defaultEffort: 'high' },
          { id: 'orchestrator-neon', displayName: 'Orchestrator (Neon)', efforts: ['high'], defaultEffort: 'high' },
        ],
      });
      const sharedEngine = {
        ...engine('shared-parity:agy', 'Antigravity', {
          reportsUsage: true,
          models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
        }),
        deviceId: 'share:alice-1',
        deviceName: 'Alice Share',
      };
      addModelFavorite({ providerId: agyEngine.providerId, modelId: 'gemini-4-neon', agent: 'cc', effort: 'max' });
      addModelFavorite({ providerId: agyEngine.providerId, modelId: 'orchestrator-neon', agent: 'cc', effort: 'high' });

      renderDraftPicker({ engines: [agyEngine, sharedEngine], active: null, onSelect: vi.fn() });
      showAllModels();
      // Rail button renders dual-layer bar (Claude & GPT: 8% usable now, 60% cycle) + short-low warning dot.
      const railButton = screen.getByRole('button', { name: 'Antigravity' });
      await act(async () => { await Promise.resolve(); });
      expect(railButton.querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining')).toBe('8');
      expect(railButton.querySelector('[data-weekly-remaining]')?.getAttribute('data-cycle-remaining')).toBe('60');
      expect(railButton.querySelector('[data-quota-warning="low"]')).toBeTruthy();

      // Group header uses clickable [data-pool-quota-summary] focused on the single visible/active
      // pool (Gemini 80% usable / 95% cycle), without pulling unrelated Claude & GPT quota or warning into the header.
      const headerQuota = screen.getByLabelText(/Gemini · 80%/);
      expect(headerQuota.tagName).toBe('BUTTON');
      expect(headerQuota.hasAttribute('data-pool-quota-summary')).toBe(true);
      expect(headerQuota.textContent).toContain('80%');
      expect(headerQuota.textContent).toContain('95%');
      expect(headerQuota.textContent).not.toContain('Claude & GPT');
      const poolParts = [...headerQuota.querySelectorAll('[data-plugin-engine-quota-group]')];
      expect(poolParts).toHaveLength(1);
      expect(poolParts[0]?.querySelector('[data-quota-warning]')).toBeNull();

      // In All view, each model row displays its own model group's tightest quota via [data-model-source-details],
      // and an unmatched model shows only the engine label without borrowing another group's quota.
      const list = screen.getByRole('listbox', { name: 'Models' });
      const agyGroup = within(list).getByRole('group', { name: 'Antigravity' });
      const geminiRow = within(agyGroup).getByRole('option', { name: /Gemini 4 Neon/ });
      const claudeRow = within(agyGroup).getByRole('option', { name: /Claude Opus 4\.7/ });
      const unmatchedRow = within(agyGroup).getByRole('option', { name: /Orchestrator \(Neon\)/ });
      expect(geminiRow.querySelector('[data-model-source-details]')?.textContent).toContain('80%');
      expect(geminiRow.querySelector('[data-model-source-details]')?.textContent).not.toContain('8%');
      expect(claudeRow.querySelector('[data-model-source-details]')?.textContent).toContain('8%');
      expect(unmatchedRow.querySelector('[data-model-source-details]')?.textContent).toBe('Antigravity');

      // Favorite rows mirror strict matching: Gemini keeps 80%, unmatched Orchestrator shows only Antigravity.
      showFavorites();
      const favGroup = within(list).getByRole('group', { name: 'Favorites' });
      const favRow = within(favGroup).getByRole('option', { name: /Gemini 4 Neon/ });
      const unmatchedFavRow = within(favGroup).getByRole('option', { name: /Orchestrator \(Neon\)/ });
      await act(async () => { await Promise.resolve(); });
      expect(favRow.querySelector('[data-model-source-details]')?.textContent).toContain('80%');
      expect(unmatchedFavRow.querySelector('[data-model-source-details]')?.textContent).toBe('Antigravity');

      // Single-engine rail tab omits redundant [data-model-source-details] on model rows.
      fireEvent.click(railButton);
      const singleGroup = within(screen.getByRole('listbox', { name: 'Models' })).getByRole('group', { name: 'Antigravity' });
      expect(within(singleGroup).getByRole('option', { name: /Gemini 4 Neon/ }).querySelector('[data-model-source-details]')).toBeNull();

      // Shared engine never leaks usage reads over deviceLink or local IPC.
      expect(invoke).not.toHaveBeenCalled();

      // Remote-controlled computer (`deviceId="studio-mac"`): engines belonging to that computer
      // (without their own `engine.deviceId`) read usage over deviceLink from `studio-mac`, never local.
      cleanup();
      getPluginEngineUsage.mockClear();
      invoke.mockClear();
      const controlledEngine = engine('controlled-parity:agy', 'Antigravity', {
        reportsUsage: true,
        models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      });
      render(
        React.createElement(ModelSelectorContent, { purpose: 'chat',
          modelId: 'claude-opus-5',
          effort: 'high',
          onModelChange: vi.fn(),
          onEffortChange: vi.fn(),
          currentProviderId: 'anthropic',
          onProviderChange: vi.fn(),
          onUnifiedSelect: vi.fn(),
          vendorKey: 'cc',
          deviceId: 'studio-mac',
          remoteAgent: undefined,
          pluginEngines: { engines: [controlledEngine], active: null, onSelect: vi.fn() },
        }),
      );
      await act(async () => { await Promise.resolve(); });
      expect(invoke).toHaveBeenCalledWith('studio-mac', PLUGIN_ENGINES_INVOKE.USAGE, [controlledEngine.key]);
      expect(getPluginEngineUsage).not.toHaveBeenCalled();
    } finally {
      window.electronAPI = prevApi;
    }
  });

  // 回归(2026-12-04 用户裁决 方案 2)：
  // - 依据：看 Gemini 模型时不展示无关 Claude & GPT 余额；单池或模型组里有池用完/等待恢复时，
  //   顶栏、模型行、悬停弹窗与左侧栏图标均不标红、不打红点。
  // - 最小失败输入：Antigravity 上报 Gemini (5h 97%, weekly 19%) + Claude & GPT (5h 0% 92m 后重置, weekly 50%)。
  // - tier: unit（jsdom，真实 ModelSelectorContent + UnifiedModelRail + PluginEnginesSection）。
  it('isolates the focused pool in header/tooltip, annotates exhausted rows calmly, and avoids red styling or rail red dots', async () => {
    const now = Date.now();
    const getPluginEngineUsage = vi.fn(async () => ({
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 97, resetsAt: now + 184 * 60_000 },
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 19, resetsAt: now + 93 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', windowMinutes: 300, remainingPercent: 0, resetsAt: now + 92 * 60_000 },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 50, resetsAt: now + 164 * 3_600_000 },
      ],
    }));
    const prevApi = window.electronAPI;
    window.electronAPI = { ...(prevApi ?? {}), maker: { ...(prevApi?.maker ?? {}), getPluginEngineUsage } } as typeof window.electronAPI;
    try {
      const agy = engine('calm-focused:agy', 'Google Gemini', {
        reportsUsage: true,
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
          { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
        ],
      });

      // 1) Viewing while Gemini is selected: header & tooltip show ONLY Gemini; rail keeps Gemini's 19% bar with no red dot;
      //    exhausted Claude row carries a calm gray sub-line with no red styling.
      const view = renderDraftPicker({
        engines: [agy],
        active: { providerId: agy.providerId, modelId: 'gemini-4-neon' },
        onSelect: vi.fn(),
      });
      const railTab = await screen.findByRole('button', { name: 'Google Gemini' });
      fireEvent.click(railTab);

      const quotaHeader = await screen.findByLabelText(/Gemini · 19%/);
      expect(quotaHeader.textContent).toContain('Gemini');
      expect(quotaHeader.textContent).toContain('19%');
      expect(quotaHeader.textContent).not.toContain('Claude & GPT');
      expect(quotaHeader.textContent).not.toContain('50%');
      expect(quotaHeader.innerHTML).not.toContain('quota-bar-crit');

      // Rail button uses the tightest still-available pool (Gemini 19%) and renders NO red corner dot.
      expect(railTab.querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining')).toBe('19');
      expect(railTab.querySelector('[data-quota-warning]')).toBeNull();
      expect(railTab.innerHTML).not.toContain('quota-bar-crit');

      // Single-engine list rows: Gemini stays clean; Claude shows calm neutral exhausted note without red.
      const list = screen.getByRole('listbox', { name: 'Models' });
      const group = within(list).getByRole('group', { name: 'Google Gemini' });
      const geminiRow = within(group).getByRole('option', { name: /Gemini 4 Neon/ });
      const claudeRow = within(group).getByRole('option', { name: /Claude Opus 4\.6/ });
      expect(geminiRow.querySelector('[data-plugin-model-exhausted]')).toBeNull();
      const exhaustedSub = claudeRow.querySelector('[data-plugin-model-exhausted]');
      expect(exhaustedSub).not.toBeNull();
      expect(exhaustedSub?.textContent).toContain('quotaCard.fiveHourLabel');
      expect(exhaustedSub?.textContent).toContain('quotaCard.exhausted');
      expect(exhaustedSub?.textContent).toContain('quotaCard.resetIn');
      expect(exhaustedSub?.className).not.toContain('quota-bar-crit');

      // Clicking header opens details tooltip for ONLY Gemini (no Claude & GPT pool, no duplicate recovery line).
      fireEvent.click(quotaHeader);
      await waitFor(() => {
        expect(document.querySelector('[data-plugin-engine-quota-pool-details="label:gemini models"]')).not.toBeNull();
      });
      expect(document.querySelector('[data-plugin-engine-quota-pool-details="label:claude and gpt models"]')).toBeNull();

      // 2) Switching active model to Claude Opus 4.6 focuses the header & tooltip on Claude & GPT,
      //    showing calm exhausted reason + reset countdown with zero red styling and no misleading 50%.
      view.unmount();
      renderDraftPicker({
        engines: [agy],
        active: { providerId: agy.providerId, modelId: 'claude-opus-4-6' },
        onSelect: vi.fn(),
      });
      fireEvent.click(await screen.findByRole('button', { name: 'Google Gemini' }));
      const claudeHeader = await screen.findByLabelText(/Claude & GPT.*quotaCard\.exhausted/);
      expect(claudeHeader.textContent).toContain('Claude & GPT');
      expect(claudeHeader.textContent).toContain('quotaCard.exhausted');
      expect(claudeHeader.textContent).not.toContain('Gemini');
      expect(claudeHeader.textContent).not.toContain('50%');
      expect(claudeHeader.innerHTML).not.toContain('quota-bar-crit');

      fireEvent.click(claudeHeader);
      await waitFor(() => {
        expect(document.querySelector('[data-plugin-engine-quota-pool-details="label:claude and gpt models"]')).not.toBeNull();
      });
      const claudeDetails = document.querySelector('[data-plugin-engine-quota-pool-details="label:claude and gpt models"]')!;
      expect(document.querySelector('[data-plugin-engine-quota-pool-details="label:gemini models"]')).toBeNull();
      expect(claudeDetails.textContent).toContain('quotaCard.exhausted');
      expect(claudeDetails.textContent).not.toContain('quotaRecoverIn');
      expect(claudeDetails.innerHTML).not.toContain('quota-bar-crit');
    } finally {
      window.electronAPI = prevApi;
    }
  });

  // 2026-12-04 review edge cases:
  // - Searching "claude" while Gemini is selected switches the focused header pool to Claude & GPT.
  // - When all pools are exhausted, rail falls back with earliest recovery in aria-description and no red dot.
  // - Single-pool explicit `window.models[]` never leaks exhausted status to unaffected rows, and missing
  //   resetsAt shows calm exhausted text without a duplicate window prefix in aria-label.
  // - Actionable expiring-unused (`resetSoon`) reminders stay visible on focused multi-pool headers.
  it('handles search pool switching, all-pools exhausted earliest recovery, explicit single-pool models, and resetSoon', async () => {
    const now = Date.now();
    const getPluginEngineUsage = vi.fn(async (key: string) => {
      if (key === 'all-exhausted:agy') {
        return {
          updatedAt: now,
          windows: [
            // Gemini recovers sooner (30m) than Claude (90m), while Claude has the lower weekly % (10% vs 40%).
            { label: 'Gemini Models · weekly', remainingPercent: 40, resetsAt: now + 4 * 86_400_000, windowMinutes: 10080 },
            { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: now + 30 * 60_000, windowMinutes: 300 },
            { label: 'Claude and GPT models · weekly', remainingPercent: 10, resetsAt: now + 6 * 86_400_000, windowMinutes: 10080 },
            { label: 'Claude and GPT models · 5h', remainingPercent: 0, resetsAt: now + 90 * 60_000, windowMinutes: 300 },
          ],
        };
      }
      if (key === 'single-scoped:dsh') {
        return {
          updatedAt: now,
          windows: [
            { label: '5h', remainingPercent: 0, windowMinutes: 300, models: ['limited-a'] },
          ],
        };
      }
      if (key === 'reset-soon:agy') {
        return {
          updatedAt: now,
          windows: [
            { label: 'Gemini Models · weekly', remainingPercent: 75, resetsAt: now + 12 * 3_600_000, windowMinutes: 10080 },
            { label: 'Claude and GPT models · weekly', remainingPercent: 50, resetsAt: now + 5 * 86_400_000, windowMinutes: 10080 },
          ],
        };
      }
      return null;
    });
    const prevApi = window.electronAPI;
    window.electronAPI = { ...(prevApi ?? {}), maker: { ...(prevApi?.maker ?? {}), getPluginEngineUsage } } as typeof window.electronAPI;
    try {
      // 1) All pools exhausted + dynamic search switch from Gemini to Claude & GPT
      const allExhausted = engine('all-exhausted:agy', 'Antigravity', {
        reportsUsage: true,
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
          { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
        ],
      });
      const v1 = renderDraftPicker({
        engines: [allExhausted],
        active: { providerId: allExhausted.providerId, modelId: 'gemini-4-neon' },
        onSelect: vi.fn(),
      });
      const railTab = await screen.findByRole('button', { name: 'Antigravity' });
      fireEvent.click(railTab);
      const geminiHeader = await screen.findByLabelText(/Gemini.*quotaCard\.exhausted/);
      expect(geminiHeader.innerHTML).not.toContain('quota-bar-crit');
      // Rail tab uses earliest recovery (Gemini 30m) and shows no red dot.
      expect(railTab.querySelector('[data-quota-warning]')).toBeNull();
      expect(railTab.getAttribute('aria-description')).toContain('Gemini · subscriptionAccounts.quotaRecoverIn');
      // Both rows show calm exhausted sub-lines.
      const list = screen.getByRole('listbox', { name: 'Models' });
      expect(list.querySelectorAll('[data-plugin-model-exhausted]')).toHaveLength(2);
      // Searching "claude" switches the focused header pool to Claude & GPT.
      const searchInput = screen.getByRole('textbox');
      fireEvent.change(searchInput, { target: { value: 'claude' } });
      const switchedHeader = await screen.findByLabelText(/Claude & GPT.*quotaCard\.exhausted/);
      expect(switchedHeader.textContent).not.toContain('Gemini');
      v1.unmount();

      // 2) Single-pool with explicit `window.models` and missing `resetsAt`
      const singleScoped = engine('single-scoped:dsh', 'Scoped Engine', {
        reportsUsage: true,
        models: [
          { id: 'limited-a', displayName: 'Limited A' },
          { id: 'healthy-b', displayName: 'Healthy B' },
        ],
      });
      const v2 = renderDraftPicker({ engines: [singleScoped], active: null, onSelect: vi.fn() });
      fireEvent.click(await screen.findByRole('button', { name: 'Scoped Engine' }));
      const scopedHeader = await screen.findByLabelText('quotaCard.fiveHourLabel · quotaCard.exhausted');
      expect(scopedHeader.innerHTML).not.toContain('quota-bar-crit');
      expect(scopedHeader.textContent).not.toContain('quotaCard.resetIn');
      const scopedList = screen.getByRole('listbox', { name: 'Models' });
      const rowA = within(scopedList).getByRole('option', { name: /Limited A/ });
      const rowB = within(scopedList).getByRole('option', { name: /Healthy B/ });
      expect(rowA.querySelector('[data-plugin-model-exhausted]')).not.toBeNull();
      expect(rowB.querySelector('[data-plugin-model-exhausted]')).toBeNull();
      v2.unmount();

      // 3) Focused multi-pool header preserves actionable expiring-unused (`resetSoon`) countdown
      const resetSoonEngine = engine('reset-soon:agy', 'Soon Engine', {
        reportsUsage: true,
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
          { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
        ],
      });
      renderDraftPicker({
        engines: [resetSoonEngine],
        active: { providerId: resetSoonEngine.providerId, modelId: 'gemini-4-neon' },
        onSelect: vi.fn(),
      });
      fireEvent.click(await screen.findByRole('button', { name: 'Soon Engine' }));
      const soonHeader = await screen.findByLabelText(/Gemini · 75%/);
      expect(soonHeader.querySelector('[data-pool-reset-time]')).not.toBeNull();
    } finally {
      window.electronAPI = prevApi;
    }
  });
});

// 生产入口与可观察结果：真实的 ModelSelectorContent + UnifiedModelPanel + PluginEnginesSection + modelFavorites；
// 用户点击插件引擎模型行 ☆（或浮层 ☆）保存配置副本到「收藏」且不触发选中，收藏出现在「全部」顶部、「收藏」格和
// 该插件引擎格（不出现在 Anthropic 格）；同模型不同推理强度可并存多条副本；浮层可编辑单条收藏档位与取消收藏；
// 隐藏引擎的收藏仍可解析，不可用引擎/已移除模型的收藏隐藏但不删盘；official 入口隐藏星标与收藏；
// 同账号其他电脑与收到分享的插件引擎收藏分别按 agent-device-favorite: / provider-share-favorite: 编码解析。
// 规则依据：model-selector-unified §1.5「收藏 = 配置副本」与 protocol-compatibility/plugin-harnesses.md「插件引擎模型收藏」。
// 覆盖缺口：此前插件引擎没有收藏按钮、不参与统一收藏区、也没有跨设备/分享收藏编码与解析测试。
// 最小失败输入与 tier：unit(jsdom)，点击 ☆ 选中了模型、收藏不出现在「收藏」格或丢弃了档位/写成了不兼容的 agent:'acp'。
describe('plugin engine favorites', () => {
  // Regression: #14526 Windows shard finished successfully, then an async favorite
  // completion scheduled a state update after cleanup. Existing tests only checked
  // saved copies. Minimal input: star a real picker row, unmount before its save
  // microtask returns; unit/jsdom + fake clock also covers an already-started flash.
  it.each(['before save completes', 'during feedback'] as const)(
    'stops favorite feedback on unmount %s', async (when) => {
      vi.useFakeTimers();
      const schedule = vi.spyOn(globalThis, 'setTimeout');
      const cancel = vi.spyOn(globalThis, 'clearTimeout');
      try {
        const view = renderDraftPicker({ engines: [leveled], active: null, onSelect: vi.fn() });
        fireEvent.click(screen.getByRole('button', { name: 'DeepSeek Harness' }));
        const group = screen.getByRole('group', { name: 'DeepSeek Harness' });
        const row = within(group).getByRole('option', { name: /Pro/ });
        fireEvent.click(within(row).getByRole('button', { name: 'Add favorite' }));
        if (when === 'during feedback') await act(async () => {});
        view.unmount();
        await act(async () => {});
        // Scope this assertion to the feedback timer: other picker hooks can
        // have their own queued work, unrelated to this state update.
        const feedback = schedule.mock.calls.flatMap((call, index) =>
          call[1] === 700 ? [schedule.mock.results[index]!.value] : []);
        if (when === 'before save completes') expect(feedback).toHaveLength(0);
        else {
          expect(feedback).toHaveLength(1);
          expect(cancel).toHaveBeenCalledWith(feedback[0]);
        }
        await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      } finally {
        cleanup();
        schedule.mockRestore();
        cancel.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it('keeps the source star lit for 700ms after saving a favorite', async () => {
    vi.useFakeTimers();
    try {
      renderDraftPicker({ engines: [leveled], active: null, onSelect: vi.fn() });
      fireEvent.click(screen.getByRole('button', { name: 'DeepSeek Harness' }));
      const group = screen.getByRole('group', { name: 'DeepSeek Harness' });
      const row = within(group).getByRole('option', { name: /Pro/ });
      const starFill = () => within(row).getByRole('button', { name: 'Add favorite' }).querySelector('svg')?.getAttribute('fill');
      fireEvent.click(within(row).getByRole('button', { name: 'Add favorite' }));
      await act(async () => {});
      expect(starFill()).toBe('currentColor');
      await act(async () => { await vi.advanceTimersByTimeAsync(699); });
      expect(starFill()).toBe('currentColor');
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(starFill()).toBe('none');
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('stars plugin engine models without selecting, shows them in All/Favorites/engine tabs, and preserves per-effort copies', () => {
    const onSelect = vi.fn();
    renderDraftPicker({
      engines: [leveled, known],
      active: { providerId: leveled.providerId, modelId: 'pro', effort: 'max' },
      onSelect,
    });
    const list = () => screen.getByRole('listbox', { name: 'Models' });
    const dshGroup = within(list()).getByRole('group', { name: 'DeepSeek Harness' });
    const proRow = within(dshGroup).getByRole('option', { name: /Pro/ });
    // Star Pro at its current effort (max) — must NOT trigger selection.
    fireEvent.click(within(proRow).getByRole('button', { name: 'Add favorite' }));
    expect(onSelect).not.toHaveBeenCalled();

    // Stored with wire-compatible agent 'cc' + acp-plugin providerId + effort 'max'.
    expect(listModelFavorites()).toEqual([
      expect.objectContaining({
        providerId: leveled.providerId,
        modelId: 'pro',
        agent: 'cc',
        effort: 'max',
      }),
    ]);

    // Also add a second favorite copy for the same model at effort 'low'.
    addModelFavorite({ providerId: leveled.providerId, modelId: 'pro', agent: 'cc', effort: 'low' });
    // Re-render and open the Favorites tab to observe both copies.
    cleanup();
    renderDraftPicker({
      engines: [leveled, known],
      active: null,
      onSelect,
    });
    showFavorites();
    const favGroup = within(list()).getByRole('group', { name: 'Favorites' });
    const favoriteRows = within(favGroup).getAllByRole('option');
    expect(favoriteRows.map(levelOf)).toEqual(['max', 'low']);

    // Clicking a favorite selects that exact (providerId, modelId, effort).
    fireEvent.click(favoriteRows[1]!);
    expect(onSelect).toHaveBeenLastCalledWith({
      providerId: leveled.providerId,
      modelId: 'pro',
      effort: 'low',
    });

    // Engine's own rail tab shows its favorites above its model list.
    fireEvent.click(screen.getByRole('button', { name: 'DeepSeek Harness' }));
    expect(within(within(list()).getByRole('group', { name: 'Favorites' })).getAllByRole('option')).toHaveLength(2);
    expect(within(list()).getByRole('group', { name: 'DeepSeek Harness' })).toBeTruthy();

    // Unrelated built-in provider tab excludes plugin engine favorites.
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic' }));
    expect(within(list()).queryByRole('group', { name: 'Favorites' })).toBeNull();

    // Other plugin engine rail tab also excludes DeepSeek Harness favorites.
    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }));
    expect(within(list()).queryByRole('group', { name: 'Favorites' })).toBeNull();
  });

  it('edits and removes a single plugin engine favorite copy through its flyout and star button', async () => {
    const onSelect = vi.fn(() => true);
    addModelFavorite({ providerId: leveled.providerId, modelId: 'pro', agent: 'cc', effort: 'high' });
    addModelFavorite({ providerId: leveled.providerId, modelId: 'pro', agent: 'cc', effort: 'low' });
    renderDraftPicker({
      engines: [leveled],
      active: { providerId: leveled.providerId, modelId: 'pro', effort: 'high' },
      onSelect,
    });
    const list = () => screen.getByRole('listbox', { name: 'Models' });
    const favGroup = () => within(list()).getByRole('group', { name: 'Favorites' });
    const firstFav = within(favGroup()).getAllByRole('option')[0]!;
    await act(async () => {
      fireEvent.click(within(firstFav).getByRole('button', { name: 'Customize' }));
    });
    const flyout = await screen.findByRole('group', { name: 'Pro Options', hidden: true });
    const slider = within(flyout).getByRole('slider', { hidden: true });
    // Bump active favorite from 'high' to 'max': applies live and updates only that favorite copy.
    await act(async () => {
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
    });
    expect(onSelect).toHaveBeenCalledWith({
      providerId: leveled.providerId,
      modelId: 'pro',
      effort: 'max',
    });
    expect(listModelFavorites().map((item) => item.effort)).toEqual(['max', 'low']);

    // Removing the first favorite from the flyout leaves the second copy intact.
    await act(async () => {
      fireEvent.click(within(flyout).getAllByRole('button', { name: 'Remove favorite', hidden: true })[0]!);
    });
    expect(listModelFavorites().map((item) => item.effort)).toEqual(['low']);
    expect(within(favGroup()).getAllByRole('option')).toHaveLength(1);
  });

  it('keeps favorites for hidden engines resolvable, hides unavailable or missing-model favorites without deleting them, and disables favorites under official policy', () => {
    const hiddenLeveled = { ...leveled, hidden: true as const };
    addModelFavorite({ providerId: hiddenLeveled.providerId, modelId: 'pro', agent: 'cc', effort: 'high' });
    addModelFavorite({ providerId: gemini.providerId, modelId: PLUGIN_ENGINE_DEFAULT_MODEL, agent: 'cc' });
    addModelFavorite({ providerId: hiddenLeveled.providerId, modelId: 'removed-model', agent: 'cc' });

    const view = renderDraftPicker({
      engines: [hiddenLeveled, gemini],
      active: null,
      onSelect: vi.fn(),
    });
    const list = () => screen.getByRole('listbox', { name: 'Models' });
    showFavorites();
    const favRows = within(within(list()).getByRole('group', { name: 'Favorites' })).getAllByRole('option');
    // Only the hidden-but-selectable engine's listed model resolves; unavailable & removed stay hidden but stored.
    expect(favRows).toHaveLength(1);
    expect(favRows[0]!.getAttribute('data-plugin-engine-model')).toBe(`${hiddenLeveled.providerId}#pro`);
    expect(listModelFavorites()).toHaveLength(3);
    view.unmount();

    // Official policy hides both star buttons and favorites.
    render(
      React.createElement(ModelSelectorContent, { purpose: 'chat',
        modelId: 'claude-opus-5',
        effort: 'high',
        onModelChange: vi.fn(),
        onEffortChange: vi.fn(),
        currentProviderId: 'anthropic',
        onProviderChange: vi.fn(),
        onUnifiedSelect: vi.fn(),
        vendorKey: 'cc',
        remoteAgent: undefined,
        unifiedSelectionPolicy: 'official',
        pluginEngines: { engines: [leveled], active: null, onSelect: vi.fn() },
      }),
    );
    expect(within(list()).queryByRole('group', { name: 'Favorites' })).toBeNull();
    expect(within(list()).queryByRole('button', { name: 'Add favorite' })).toBeNull();
  });

  it('encodes and resolves remote-computer and received-share plugin engine favorites', () => {
    const remoteEngine = { ...leveled, deviceId: 'computer-b', deviceName: 'Studio Mac' };
    const sharedEngine = { ...leveled, deviceId: 'share:s1', deviceName: 'From Magi' };
    const shareKey = providerShareFavoriteSource({
      shareId: 's1',
      memberId: 'm1',
      providerId: leveled.providerId,
      owner: { region: 'global' },
    });
    const shareFavoriteKeys = new Map([['share:s1', { providerId: leveled.providerId, sourceKey: shareKey }]]);
    const sharedFavoriteSources = new Map([[shareKey, 'share:s1']]);

    const remoteConfig = pluginEngineFavoriteConfig(remoteEngine, 'pro', 'max');
    expect(remoteConfig).toEqual({
      providerId: agentDeviceFavoriteSource({ deviceId: 'computer-b', providerId: leveled.providerId }),
      modelId: 'pro',
      agent: 'cc',
      effort: 'max',
    });
    const sharedConfig = pluginEngineFavoriteConfig(sharedEngine, 'pro', 'low', { shareFavoriteKeys });
    expect(sharedConfig).toEqual({
      providerId: shareKey,
      modelId: 'pro',
      agent: 'cc',
      effort: 'low',
    });

    const resolvedRemote = resolvePluginEngineFavorite(
      { uid: 'fav-r1', ...remoteConfig! },
      [leveled, remoteEngine, sharedEngine],
    );
    expect(resolvedRemote?.engine.deviceId).toBe('computer-b');
    expect(resolvedRemote?.effort).toBe('max');

    const resolvedShared = resolvePluginEngineFavorite(
      { uid: 'fav-s1', ...sharedConfig! },
      [leveled, remoteEngine, sharedEngine],
      { sharedFavoriteSources },
    );
    expect(resolvedShared?.engine.deviceId).toBe('share:s1');
    expect(resolvedShared?.effort).toBe('low');

    // A revoked/absent share never falls back to the local engine of the same plugin.
    expect(
      resolvePluginEngineFavorite({ uid: 'fav-s1', ...sharedConfig! }, [leveled, remoteEngine, sharedEngine]),
    ).toBeNull();
  });

  // 测试价值
  // - 生产入口与可观察结果：真实 ModelSelector / ModelSelectorContent 渲染合并插件引擎路由（如 Antigravity · 路由），
  //   覆盖两项用户直接可见能力：1) 调整思考强度后行尾档位与选中态立即反映待用路由、不回跳旧内置模型、触发器支持快捷调档、
  //   onSelectEffort 不泄漏虚拟 sroute:；2) 源行与配置浮层均有 ☆ 收藏，去虚拟化落盘不泄漏 sroute:，收藏同时出现在收藏区与
  //   「智能路由 → Antigravity」子页签并经路由选路。
  // - 规则/Bug 依据：2026-12-02 Dash 反馈「智能路由的设置这里有 Bug，改了思考强度没有反应，反而会跳到 GPT 的模型去，
  //   然后在这里也没有收藏功能」。
  // - 现有覆盖缺口：PluginEnginesSection.test.tsx 此前仅测直连插件引擎收藏与调档，未覆盖合并插件引擎路由（sroute:）。
  // - 最小失败输入：1 个本地 + 1 个远端 Antigravity 合并成 sroute:auto:antigravity，运行中内置任务在智能路由浮层改档或点星。
  // - tier：unit（jsdom，渲染真实组件）。
  it('supports effort adjustments, pending selection projection, and favorites on merged plugin engine routes', async () => {
    const agyModels = [
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low' as const, 'medium' as const, 'high' as const, 'xhigh' as const], defaultEffort: 'high' as const },
      { id: 'claude-opus-5.5', displayName: 'Claude Opus 5.5', efforts: ['low' as const, 'high' as const], defaultEffort: 'high' as const },
    ];
    const agyLocal = { ...agy, models: agyModels, defaultModelAllowed: false };
    const agyRemote = { ...agyLocal, deviceId: 'mac-studio', deviceName: 'Mac Studio' };
    const routeSelection = { type: 'route' as const, id: 'src:agy-neon' };
    const mergedConfig = {
      sourceRoutes: [{
        id: 'auto:antigravity',
        name: 'Antigravity',
        strategy: 'expiring' as const,
        auto: true as const,
        sources: [
          { providerId: agyLocal.providerId },
          { providerId: agyLocal.providerId, agentDeviceId: 'mac-studio' },
        ],
      }],
      routes: [
        {
          id: 'src:agy-neon',
          name: 'Gemini 4 Neon',
          strategy: 'expiring' as const,
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp' as const, providerId: agyLocal.providerId, model: 'gemini-4-neon' },
            { agentKind: 'acp' as const, providerId: agyLocal.providerId, model: 'gemini-4-neon', agentDeviceId: 'mac-studio' },
          ],
        },
        {
          id: 'src:agy-opus',
          name: 'Claude Opus 5.5',
          strategy: 'expiring' as const,
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp' as const, providerId: agyLocal.providerId, model: 'claude-opus-5.5' },
          ],
        },
      ],
    };

    const onPickMerged = vi.fn(async () => true);
    const onRawPluginSelect = vi.fn(async () => true);
    const onRawPluginSelectEffort = vi.fn(async () => true);
    const onEffortChange = vi.fn();

    const baseProps = {
      purpose: 'chat' as const,
      modelId: 'claude-opus-5',
      effort: 'high' as const,
      onModelChange: vi.fn(),
      onEffortChange,
      currentProviderId: 'anthropic',
      onProviderChange: vi.fn(),
      onUnifiedSelect: vi.fn(),
      vendorKey: 'cc' as const,
      remoteAgent: undefined,
      actualRoute: true,
      useMorphPopover: true,
      showEffortShortcut: true,
      pluginEngines: {
        engines: [agyLocal, agyRemote],
        active: null,
        running: null,
        onSelect: onRawPluginSelect,
        onSelectEffort: onRawPluginSelectEffort,
      },
    };

    const view = render(React.createElement(ModelSelector, {
      ...baseProps,
      modelGroups: {
        config: mergedConfig,
        active: null,
        managedMeta: null,
        onSelect: vi.fn(),
        onPickMerged,
      },
    }));

    // 打开面板 → 智能路由 → Antigravity 子页签。
    await act(async () => {
      fireEvent.click(document.querySelector<HTMLElement>('button[aria-haspopup="listbox"]')!);
    });
    const list = () => screen.getByRole('listbox', { name: 'Models' });
    fireEvent.click(document.querySelector<HTMLElement>('[data-rail-item="model-groups"]')!);
    const mergedSubTab = document.querySelector<HTMLElement>('[data-picker-sub-tab="sroute:auto:antigravity"]')!;
    expect(mergedSubTab.querySelector('[data-route-source-mark]')).toBeTruthy();
    fireEvent.click(mergedSubTab);

    const mergedGroup = () => within(list()).getByRole('group', { name: /Antigravity/ });
    const neonRow = () => within(mergedGroup()).getByRole('option', { name: /Gemini 4 Neon/ });
    expect(neonRow().querySelector('[data-route-source-mark]')).toBeTruthy();

    // 1) 行上直接提供 ☆ 收藏按钮，配置浮层也提供 ☆ 与底栏，落盘去虚拟化（不泄漏 sroute:）。
    const rowStar = within(neonRow()).getByRole('button', { name: 'Add favorite' });
    fireEvent.click(rowStar);
    await act(async () => {});
    expect(onPickMerged).not.toHaveBeenCalled();
    expect(onRawPluginSelect).not.toHaveBeenCalled();
    expect(listModelFavorites()).toEqual([
      expect.objectContaining({
        providerId: agyLocal.providerId,
        modelId: 'gemini-4-neon',
        agent: 'cc',
        effort: 'high',
      }),
    ]);
    // 刚收藏的条目立即出现在「智能路由 → Antigravity」顶部收藏区，并映射到合并路由条目且带智能路由角标。
    const routeFavGroup = within(list()).getByRole('group', { name: 'Favorites' });
    const routeFavRow = within(routeFavGroup).getByRole('option', { name: /Gemini 4 Neon/ });
    expect(routeFavRow.getAttribute('data-plugin-engine-model')).toBe('sroute:auto:antigravity#gemini-4-neon');
    expect(routeFavRow.querySelector('[data-route-source-mark]')).toBeTruthy();

    // 打开配置浮层：浮层内也有 ☆ 收藏按钮；拖动滑杆到 xhigh 必须经 onPickMerged 带 taskEffort:true，绝不泄漏 sroute: 给原回调。
    await act(async () => {
      fireEvent.click(within(neonRow()).getByRole('button', { name: 'Customize' }));
    });
    const flyout = await screen.findByRole('group', { name: 'Gemini 4 Neon Options', hidden: true });
    expect(within(flyout).getByRole('button', { name: 'Add favorite', hidden: true })).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(within(flyout).getByRole('slider', { hidden: true }), { key: 'ArrowRight' });
    });
    expect(onRawPluginSelect).not.toHaveBeenCalled();
    expect(onRawPluginSelectEffort).not.toHaveBeenCalled();
    expect(onPickMerged).toHaveBeenLastCalledWith(routeSelection, { effort: 'xhigh', taskEffort: true });

    // 2) 主进程登记待用路由（pendingSwitch:true, deferredEffort:'xhigh'）后：
    // 即使 pluginEngines.active 为空、甚至 running 仍在旧档位 high，该行也立即高亮并显示 xhigh。
    view.rerender(React.createElement(ModelSelector, {
      ...baseProps,
      pluginEngines: {
        ...baseProps.pluginEngines,
        active: null,
        running: { providerId: agyLocal.providerId, modelId: 'gemini-4-neon', effort: 'high' },
      },
      modelGroups: {
        config: mergedConfig,
        active: routeSelection,
        managedMeta: {
          selection: routeSelection,
          routeName: 'Antigravity',
          parentId: 'auto:antigravity',
          parentName: 'Antigravity',
          isSourceRoute: true,
          autoSwitch: true,
          pendingSwitch: true,
          deferredEffort: 'xhigh',
        },
        onSelect: vi.fn(),
        onPickMerged,
      },
    }));
    expect(neonRow().getAttribute('aria-selected')).toBe('true');
    expect(levelOf(neonRow())).toBe('xhigh');
    // 待用合并插件引擎路由：收起态按钮也显示智能路由角标。
    expect(document.querySelector('button[aria-haspopup="listbox"] [data-route-source-mark]')).toBeTruthy();

    // 收起态右侧快捷强度按钮可用，调档调用 onEffortChange（点击它会关闭主面板，拿到它自己的快捷菜单滑杆）。
    const effortTrigger = document.querySelector<HTMLElement>('[data-composer-effort-trigger]');
    expect(effortTrigger).toBeTruthy();
    await act(async () => {
      fireEvent.click(effortTrigger!);
    });
    const quickSliders = document.querySelectorAll<HTMLElement>('[data-effort-quick-menu] [role="slider"]');
    const quickSlider = quickSliders[quickSliders.length - 1];
    expect(quickSlider).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(quickSlider!, { key: 'ArrowLeft' });
    });
    expect(onEffortChange).toHaveBeenCalledWith('high');

    // 重新挂载打开面板：初始落点直接停在「智能路由 → Antigravity」，不再回跳到旧内置模型，且旧模型不高亮。
    view.unmount();
    render(React.createElement(ModelSelector, {
      ...baseProps,
      modelGroups: {
        config: mergedConfig,
        active: routeSelection,
        managedMeta: {
          selection: routeSelection,
          routeName: 'Antigravity',
          parentId: 'auto:antigravity',
          parentName: 'Antigravity',
          isSourceRoute: true,
          autoSwitch: true,
          pendingSwitch: true,
          deferredEffort: 'xhigh',
        },
        onSelect: vi.fn(),
        onPickMerged,
      },
    }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Gemini 4 Neon/ }));
    });
    const reopenedMergedGroup = within(list()).getByRole('group', { name: /Antigravity/ });
    const reopenedNeonRow = within(reopenedMergedGroup).getByRole('option', { name: /Gemini 4 Neon/ });
    expect(reopenedNeonRow.getAttribute('aria-selected')).toBe('true');
    expect(levelOf(reopenedNeonRow)).toBe('xhigh');

    // 点击收藏区里的合并路由收藏：经 onPickMerged 走路由并带上收藏档位。
    onPickMerged.mockClear();
    const reopenedFavRow = within(within(list()).getByRole('group', { name: 'Favorites' })).getByRole('option', { name: /Gemini 4 Neon/ });
    await act(async () => {
      fireEvent.click(reopenedFavRow);
    });
    expect(onPickMerged).toHaveBeenCalledWith(routeSelection, { effort: 'high', taskEffort: true });

    // 切到内置 Anthropic 格：旧内置模型不再被同时标记为选中；左栏单成员插件引擎行不带智能路由角标。
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Gemini 4 Neon/ }));
    });
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic' }));
    const opusRow = within(list()).getByRole('option', { name: /Opus 5/ });
    expect(opusRow.getAttribute('aria-selected')).toBe('false');
    expect(opusRow.querySelector('[data-route-source-mark]')).toBeNull();
    fireEvent.click(document.querySelector<HTMLElement>(`[data-rail-item="plugin-engine:${agyLocal.providerId}"]`)!);
    const directAgyRow = within(list()).getByRole('option', { name: /Gemini 4 Neon/ });
    expect(directAgyRow.querySelector('[data-route-source-mark]')).toBeNull();

    // 3) 已落地运行中的合并插件引擎路由 vs 直选单成员插件引擎：底栏触发器靠 RouteSourceMark 与托管提示区分。
    cleanup();
    const settledView = render(React.createElement(ModelSelector, {
      ...baseProps,
      pluginEngineSession: {
        providerId: agyLocal.providerId,
        engine: agyLocal,
        engineName: agyLocal.name,
        modelId: 'gemini-4-neon',
        effort: 'high',
        onSelectModel: vi.fn(async () => true),
      },
      modelGroups: {
        config: mergedConfig,
        active: routeSelection,
        managedMeta: {
          selection: routeSelection,
          routeName: 'Antigravity',
          parentId: 'auto:antigravity',
          parentName: 'Antigravity',
          isSourceRoute: true,
          autoSwitch: true,
          pendingSwitch: false,
        },
        onSelect: vi.fn(),
        onPickMerged,
      },
    }));
    const settledTrigger = document.querySelector<HTMLElement>('button[aria-haspopup="listbox"]')!;
    expect(settledTrigger.querySelector('[data-route-source-mark]')).toBeTruthy();
    // DESIGN §15.14: the 8px mark is reserved for Worker pills. This merged
    // plugin route trigger introduced a 13px mark on main; retain its 9px mark.
    expect(settledTrigger.querySelector('[data-route-source-mark] > svg:last-child')?.getAttribute('width')).toBe('9');
    expect(settledTrigger.getAttribute('title')).toContain('Antigravity');

    settledView.rerender(React.createElement(ModelSelector, {
      ...baseProps,
      pluginEngineSession: {
        providerId: agyLocal.providerId,
        engine: agyLocal,
        engineName: agyLocal.name,
        modelId: 'gemini-4-neon',
        effort: 'high',
        onSelectModel: vi.fn(async () => true),
      },
      modelGroups: {
        config: mergedConfig,
        active: null,
        managedMeta: null,
        onSelect: vi.fn(),
        onPickMerged,
      },
    }));
    expect(document.querySelector('button[aria-haspopup="listbox"] [data-route-source-mark]')).toBeNull();
  });

  // 测试价值：旧来源已断开(sourceDisconnected: true)时，切入待生效智能路由(pendingSwitch: true)后，
  // ModelSelector 触发器与浮层顶部均不再显示旧来源的「已断开 / 重新连接」告警，解除托管后恢复提示。tier: unit。
  it('suppresses disconnected source warning banner while a deferred smart route switch is pending', async () => {
    const deadProvider = {
      id: 'dead-source',
      name: 'Dead Source',
      kind: 'builtin',
      category: 'direct',
      connected: false,
      agents: ['claude-code'],
      models: { 'claude-code': [{ id: 'claude-opus-5', name: 'Opus 5', efforts: ['medium', 'high'] }] },
      routing: { 'claude-code': { enabled: true } },
    } as unknown as NonNullable<React.ComponentProps<typeof ModelSelector>['providersOverride']>[number];
    const healthyRoute = {
      id: 'healthy-route',
      name: 'Healthy Route',
      strategy: 'order' as const,
      autoSwitch: false as const,
      candidates: [{ agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-opus-5' }],
    };
    const onReconnectSource = vi.fn();
    const baseProps = {
      purpose: 'chat' as const,
      modelId: 'claude-opus-5',
      effort: 'high' as const,
      onModelChange: vi.fn(),
      onEffortChange: vi.fn(),
      providersOverride: [deadProvider],
      currentProviderId: 'dead-source',
      actualRoute: true,
      sourceDisconnected: true,
      onReconnectSource,
      vendorKey: 'cc' as const,
      remoteAgent: undefined,
    };

    const view = render(React.createElement(ModelSelector, {
      ...baseProps,
      modelGroups: {
        config: { routes: [healthyRoute] },
        active: { type: 'route', id: 'healthy-route' },
        managedMeta: {
          selection: { type: 'route', id: 'healthy-route' },
          routeName: 'Healthy Route',
          autoSwitch: false,
          pendingSwitch: true,
        },
        onSelect: vi.fn(),
      },
    }));

    const trigger = document.querySelector<HTMLElement>('button[aria-haspopup="listbox"]')!;
    expect(trigger.getAttribute('aria-label')).not.toContain('disconnected');
    await act(async () => { fireEvent.click(trigger); });
    expect(screen.queryByRole('button', { name: 'newChat.modelSelector.source.reconnect' })).toBeNull();

    // Without pendingSwitch, the disconnected source reconnect banner is still rendered.
    view.rerender(React.createElement(ModelSelector, {
      ...baseProps,
      modelGroups: {
        config: { routes: [healthyRoute] },
        active: null,
        managedMeta: null,
        onSelect: vi.fn(),
      },
    }));
    expect(screen.getByRole('button', { name: 'newChat.modelSelector.source.reconnect' })).toBeTruthy();
  });
});
