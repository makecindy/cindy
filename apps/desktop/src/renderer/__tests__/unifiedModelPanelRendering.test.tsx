// @vitest-environment jsdom

/**
 * 统一模型选择器面板(M3 / M4)的**接线锁**:纯逻辑层算出来的东西必须真的到达像素,
 * 且写操作真的落到 M2 的两个 store。
 *
 * 覆盖:
 *   1. 跨引擎联合列表按分组陈列,行 = (来源, 模型);
 *   2. 行右侧常驻三元组(引擎 + 推理强度)——不是只有出错时才显示;
 *   3. 点自定义 / 右键弹出配置浮层,浮层里的引擎胶囊只列候选引擎;
 *   4. 点引擎胶囊 → 写 modelEnginePrefs override,行三元组当场跟着变;
 *   5. 点 ☆ → 写 modelFavorites 配置副本,收藏区置顶出现;
 *   6. 点行 → 按该行生效配置回调 (provider, model, effort);
 *   7. recordRecentUsage 开启时选择成功才写 recentModels(「最近」区当场出现)。
 */

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { FastMode } from '@cindy/maker-shared';
import type { Effort } from '@/lib/userPreferences.types';
import { MemoryRouter } from 'react-router-dom';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { CreateWorkerPopover } from '@/features/cc-agent/CreateWorkerPopover';
import { useTransientModelPickerPreferences } from '@/components/new-chat/modelPickerPreferences';
import { PluginModelPickerDialog } from '@/cindy-brain/PluginModelPickerHost';
import type { AgentCapabilities } from '@/hooks/useAgentCapabilities';
import type { ProviderView } from '@cindy/model-providers';
import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import type { LocalCatalogFailure } from '@/lib/localCatalogLoadState';
import { toggleModelGroupFavorite } from '@/features/model-groups/modelGroupFavorites';
import { refreshModelGroups } from '@/features/model-groups/modelGroupsClient';
import { BuddyModelPanel } from '@/components/settings/BuddyModelPanel';
import { BotModelChainEditor } from '@/features/bots/BotModelChainEditor';
import type { BotModelRoute } from '../../shared/botModelChain';
import { MODEL_GROUPS_DEFAULTS } from '../../shared/modelGroups';
import type { PluginEngineEffort } from '../../shared/pluginEngines';

/** 统一面板发起的深度写入带上「面板已串行」标记(见 ModelSelector 的 onEffortChangeLive)。 */
const FROM_PANEL = { serializedByPanel: true };

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      const table: Record<string, string> = {
        'quotaCard.remainingPercent': `剩余 ${options?.percent}%`,
        'quotaCard.resetIn': `${options?.duration}后重置`,
        'modelDescriptions.coding': '用于编写代码、排查错误与改进程序。',
        'settings.providers.anthropic.title': 'Anthropic',
        'settings.providers.openai.title': 'OpenAI',
        'settings.providers.xd.title': 'Cindy AI',
        'newChat.modelSelector.modelListAria': '模型列表',
        'newChat.modelSelector.meta.context': `上下文 ${options?.value}`,
        'settings.providers.models.advanced.codexContextUnknown': '未读取到 CLI 配置',
        'newChat.modelSelector.search.noResults': '无匹配模型',
        'newChat.modelSelector.search.placeholderAll': '搜索模型…',
        'newChat.modelSelector.unified.favoritesGroup': '收藏',
        'newChat.modelSelector.unified.recentGroup': '最近',
        'newChat.modelSelector.unified.recentEmpty': '还没有最近使用的模型',
        'newChat.modelSelector.unified.recommended': '推荐',
        'newChat.modelSelector.unified.addFavorite': '存为收藏',
        'newChat.modelSelector.unified.customize': '自定义',
        'newChat.modelSelector.unified.removeFavorite': '取消收藏',
        'newChat.modelSelector.unified.recommendedConfig': '推荐配置',
        'newChat.modelSelector.unified.customized': '已自定义',
        'newChat.modelSelector.unified.reset': '恢复推荐',
        'newChat.modelSelector.unified.railAll': '全部',
        'newChat.modelSelector.unified.railRecent': '最近',
        'newChat.modelSelector.unified.railSameEngine': `仅 ${options?.agent ?? ''}`,
        'newChat.modelSelector.unified.crossEngineWarning': '下一条消息将切换引擎并接续对话，较早的部分可能会压缩',
        'newChat.modelSelector.category.anthropic': 'Anthropic',
        'newChat.modelSelector.category.gpt': 'OpenAI',
        'effortLevels.low': '低',
        'effortLevels.medium': '中',
        'effortLevels.high': '高',
      };
      return table[key] ?? options?.defaultValue ?? key;
    },
  }),
}));

vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: vi.fn() }));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: ({ leadAgentDeviceId }: { leadAgentDeviceId?: string | null }) => ({
    devices: leadAgentDeviceId ? [{ deviceId: leadAgentDeviceId, name: 'Shared models' }] : [],
    leadAgentDeviceId: leadAgentDeviceId ?? null,
  }),
}));

const workerCapabilities = vi.hoisted(() => ({ byAgent: {} as Record<string, AgentCapabilities> }));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  getCachedCapabilities: vi.fn(() => null),
  evictDeviceCapabilities: vi.fn(),
  prefetchDeviceCapabilities: vi.fn(async () => {}),
  useAgentCapabilities: (agent: string) => ({
    capabilities: workerCapabilities.byAgent[agent] ?? { hasFastMode: true, effortLevels: [], availableModels: [] },
    loading: false,
    error: null,
  }),
}));
const keyPresence = vi.hoisted(() => ({ available: true, canReadKey: true }));
vi.mock('@/hooks/useApiKey', () => ({ useApiKey: () => ({
  hasSavedKey: keyPresence.available, canReadKey: keyPresence.canReadKey,
}) }));
vi.mock('@/hooks/useAvailableAgents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useAvailableAgents')>()),
  useModelPickerAgents: () => ['claude-code', 'codex'],
}));
// Quick-config footer reads the shared device directory for the remote computer's online state.
const linkedDevices = vi.hoisted(() => ({ list: null as null | Array<{ deviceId: string; name: string; online: boolean }> }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>()),
  useDeviceLinkDeviceList: () => linkedDevices.list,
}));
vi.mock('@/hooks/useConnectedSource', () => ({
  useConnectedSource: () => ({ hasConnectedSource: true, loading: false }),
}));
vi.mock('@/hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => null,
  useReferenceModelPricing: () => null,
}));

const providersRef = vi.hoisted(() => ({
  loading: false,
  error: null as LocalCatalogFailure | null,
  refetch: vi.fn(async () => true),
  providers: [
    {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'builtin',
      agents: ['claude-code'],
      auth: { method: 'oauth' },
      routing: { 'claude-code': {} },
      connected: true,
      models: {
        'claude-code': [
          {
            id: 'claude-opus-5',
            name: 'Opus 5',
            group: 'anthropic',
            sortOrder: 1,
            contextWindow: 200000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
        ],
      },
    },
    {
      // 合并行夹具:同一逻辑模型在 codex 上是 root 条目、在 cc 上是 `chatgpt/` bridge 壳,
      // 两条 wire id 不同 —— 合并成一行后,行身份是归一化 id `gpt-5.6`。
      id: 'openai',
      name: 'OpenAI',
      source: 'builtin',
      agents: ['claude-code', 'codex'],
      auth: { method: 'oauth' },
      routing: { 'claude-code': {}, codex: {} },
      connected: true,
      models: {
        codex: [
          {
            id: 'gpt-5.6',
            name: 'GPT-5.6',
            group: 'gpt',
            sortOrder: 3,
            contextWindow: 400000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            description:
              'A very long English description that must stay on one line and never blow up the panel layout in narrow windows',
          },
        ],
        'claude-code': [
          {
            id: 'chatgpt/gpt-5.6',
            name: 'GPT-5.6',
            group: 'gpt',
            sortOrder: 3,
            contextWindow: 272000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'low',
          },
        ],
      },
    },
    {
      id: 'xd',
      name: 'Cindy AI',
      source: 'builtin',
      agents: ['claude-code', 'codex'],
      auth: { method: 'api-key' },
      routing: {
        'claude-code': { authStrategy: 'gateway-key' },
        codex: { authStrategy: 'gateway-key' },
      },
      connected: true,
      models: {
        'claude-code': [
          {
            id: 'gpt-5.5',
            name: 'GPT-5.5',
            group: 'gpt',
            sortOrder: 2,
            contextWindow: 1000000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
        ],
        codex: [
          {
            id: 'gpt-5.5',
            name: 'GPT-5.5',
            group: 'gpt',
            sortOrder: 2,
            contextWindow: 272000,
            efforts: ['low', 'high'],
            defaultEffort: 'high',
            // 只有这一条 (来源, 模型, 引擎) 具备 Fast —— 让「Fast 是按条目判定、不是按
            // 模型名」这件事在夹具里就成立(cc 那条同 id 的条目没有,行三元组也不该显示)。
            supportsFastMode: true,
          },
        ],
      },
    },
  ] as unknown[],
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: providersRef.providers, providerOrder: [], loading: providersRef.loading,
    error: providersRef.error, loadFailed: !!providersRef.error, refetch: providersRef.refetch,
  }),
}));
const remoteProvidersRef = vi.hoisted(() => ({ providers: [] as unknown[] }));
vi.mock('@/hooks/useDeviceProviders', () => ({
  getCachedDeviceProviders: () => ({ providers: remoteProvidersRef.providers }),
  getDeviceProvidersGeneration: () => 0,
  subscribeDeviceProviders: () => () => {},
  evictDeviceProviders: vi.fn(),
  prefetchDeviceProviders: vi.fn(async () => {}),
  useDeviceProviders: () => ({
    providers: remoteProvidersRef.providers,
    loading: false,
    error: null,
    unsupported: false,
  }),
}));
// Every model is shown unless a case names it here (the picker-visibility switch turned off).
const hiddenModelIds = vi.hoisted(() => new Set<string>());
vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: (_agent: string, _providerId: string, model: { id: string }) => !hiddenModelIds.has(model.id),
  useModelVisibilityVersion: () => 0,
}));
vi.mock('@/state/deviceLinkModelMirror', () => ({
  useDeviceLinkModelMirrorVersion: () => 0,
}));
// Remote directories read account usage from device mirrors; this suite has no device link.
vi.mock('@/hooks/useRemoteDeviceUsage', () => ({
  useRemoteCodexAccountUsage: () => null,
  useRemoteXaiSubscriptionUsage: () => null,
}));
vi.mock('@/hooks/useRemoteClaudeSubscriptionUsage', () => ({
  useRemoteClaudeSubscriptionUsage: () => null,
}));

import { ModelSelector, ModelSelectorContent } from '@/components/new-chat/ModelSelector';
import {
  __resetForTest as resetEnginePrefs,
  getModelEngineOverride,
} from '@/state/modelEnginePrefs';
import {
  __resetForTest as resetFavorites,
  addModelFavorite,
  listModelFavorites,
  updateModelFavorite,
  setModelFavoritesOwner,
} from '@/state/modelFavorites';
import { __resetForTest as resetPickerView } from '@/state/modelPickerView';
import {
  __resetForTest as resetRecentModels,
  listRecentModels,
  recordRecentModel,
  setRecentModelsOwner,
} from '@/state/recentModels';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { providerShareFavoriteSource, reconcileProviderShareFavorites } from '@/state/providerShareFavorites';
import { toast } from '@/lib/toast';
import { setModelEngineOverride } from '@/state/modelEnginePrefs';
import { sshModel, sshNativeCodexProvider } from '@/features/cc-agent/__tests__/sshModelFixtures';

const onProviderChange = vi.fn();

// #13463, unit: mounted partner settings and form picker must show a saved
// source's disconnection even while the source still lists the saved model.
// #13548 adds implicit routing for drafts. A matching group must not relabel
// the same fixed partner settings as managed by that group.
it('shows a disconnected saved buddy model until the owner restores the default', async () => {
  const originalProviders = providersRef.providers;
  const source = originalProviders[0] as ProviderView;
  const next = originalProviders[1] as ProviderView;
  const saved: BotModelRoute = { harness: 'claude', providerId: source.id, model: 'claude-opus-5', effort: 'medium', fastMode: false };
  const recommended: BotModelRoute = { harness: 'codex', providerId: next.id, model: 'gpt-5.6', effort: 'medium', fastMode: false };
  const save = vi.fn();
  const status = 'newChat.modelSelector.source.disconnected';
  function Fixture() {
    const [fixed, setFixed] = React.useState(true);
    const chain = [fixed ? saved : recommended];
    return (
      <>
        <BuddyModelPanel buddies={[]} defaultChain={chain} onDefaultChange={save} onSetBuddy={vi.fn()}
          onDefaultRestore={fixed ? () => setFixed(false) : undefined} />
        <BotModelChainEditor value={chain} onChange={save} />
      </>
    );
  }
  try {
    const config = {
      ...MODEL_GROUPS_DEFAULTS,
      sourceRoutes: [{
        id: 'auto:anthropic', name: 'Claude pool', strategy: 'expiring' as const,
        sources: [{ providerId: source.id }, { providerId: next.id }],
      }],
      routes: [{
        id: 'src:claude-opus-5', name: 'Opus 5', strategy: 'expiring' as const,
        parent: { id: 'auto:anthropic', name: 'Claude pool' },
        candidates: [
          { agentKind: 'cc' as const, providerId: source.id, model: saved.model },
          { agentKind: 'cc' as const, providerId: next.id, model: saved.model },
        ],
      }],
    };
    window.electronAPI.modelGroups = { get: async () => config } as typeof window.electronAPI.modelGroups;
    await act(async () => { await refreshModelGroups(); });
    providersRef.providers = [source, next];
    const view = render(<Fixture />);
    expect(screen.queryByText(status)).toBeNull();
    const pickers = view.container.querySelectorAll('button[aria-haspopup="listbox"]');
    expect(pickers).toHaveLength(2);
    for (const picker of pickers) {
      expect(picker.getAttribute('title')).not.toContain('modelGroups.picker.routeDecides');
    }
    providersRef.providers = [{ ...source, connected: false }, next];
    providersRef.loading = true;
    view.rerender(<Fixture />);
    expect(screen.queryByText(status)).toBeNull();
    providersRef.loading = false;
    view.rerender(<Fixture />);
    expect(screen.getAllByText(status)).toHaveLength(2);
    expect(screen.getAllByText('Opus 5')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    expect(screen.queryByText(status)).toBeNull();
    expect(screen.getAllByText('GPT-5.6')).toHaveLength(2);
    expect(save).not.toHaveBeenCalled();
    await act(async () => {});
  } finally {
    providersRef.providers = originalProviders;
    providersRef.loading = false;
    cleanup();
    window.electronAPI.modelGroups = { get: async () => MODEL_GROUPS_DEFAULTS } as typeof window.electronAPI.modelGroups;
    await act(async () => { await refreshModelGroups(); });
  }
});

// Regression: plugin selection promises a request-local draft. The real dialog,
// ModelSelector and row actions must never write engine/favorite defaults (unit).
it('keeps plugin engine and favorite edits local after cancelling the real dialog', async () => {
  const uid = addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex', effort: 'high' });
  const baseline = listModelFavorites().map((item) => ({ ...item }));
  const onAnswer = vi.fn(async () => ({ handled: true, accepted: true }));
  const { unmount } = render(<PluginModelPickerDialog
    request={{ requestId: 'plugin-draft', ghostId: 'plugin', ghostName: 'Plugin', expiresAt: Date.now() + 90_000 }}
    onAnswer={onAnswer}
  />);
  const favoriteRow = document.querySelector(`[data-unified-anchor="fav::${uid}"]`) as HTMLElement;
  const favoriteFlyout = await openFlyoutForRow(favoriteRow);
  await act(async () => fireEvent.click(favoriteFlyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement));
  await waitFor(() => expect(favoriteRow.querySelector('[data-unified-triple]')?.getAttribute('title')).toContain('Claude'));
  expect(listModelFavorites()).toEqual(baseline);

  // Work on the ordinary model row as well, including its engine override.
  const modelRow = document.querySelector('[data-unified-anchor="model::xd::gpt-5.5"]') as HTMLElement;
  const flyout = await openFlyoutForRow(modelRow);
  await act(async () => fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement));
  await waitFor(() => expect(modelRow.querySelector('[data-unified-triple]')?.getAttribute('title')).toContain('Claude'));
  expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  expect(onAnswer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
  await waitFor(() => expect(onAnswer).toHaveBeenCalledExactlyOnceWith(null));
  unmount();
  expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  expect(listModelFavorites()).toEqual(baseline);
});

// Bug: browsing a share used the persistent remote-model memory. One request must isolate
// identical model IDs by source and discard edits on unmount. Existing cancel case covers only
// local engine/favorite edits. Minimal input: two sources, same tuple, different effort. Tier: unit.
it('isolates request model tuning by location and discards it when the picker closes', () => {
  const request = renderHook(() => useTransientModelPickerPreferences());
  act(() => {
    request.result.current.memoryForLocation!('share:fixture').setEffort('codex', 'xd', 'gpt-5.5', 'high');
    request.result.current.memoryForLocation!(null).setEffort('codex', 'xd', 'gpt-5.5', 'low');
  });
  expect(request.result.current.memoryForLocation!('share:fixture').getEffort('codex', 'xd', 'gpt-5.5')).toBe('high');
  expect(request.result.current.memory.getEffort('codex', 'xd', 'gpt-5.5')).toBe('low');
  request.unmount();
  const next = renderHook(() => useTransientModelPickerPreferences());
  expect(next.result.current.memoryForLocation!('share:fixture').getEffort('codex', 'xd', 'gpt-5.5')).toBeUndefined();
  next.unmount();
});

function renderPanel(
  props: Partial<React.ComponentProps<typeof ModelSelectorContent>> = {},
  options?: { keepInitialRail?: boolean },
): ReturnType<typeof render> {
  const result = render(
    React.createElement(ModelSelectorContent, { purpose: 'chat',
      modelId: 'claude-opus-5',
      effort: 'medium',
      onModelChange: vi.fn(),
      onEffortChange: vi.fn(),
      currentProviderId: 'anthropic',
      onProviderChange,
      onFastModeChange: vi.fn(),
      ...props,
    }),
  );
  // 2026-12-02：选择器打开默认定位到当前选中项所在栏；未传 keepInitialRail 且非远端任务时，既有跨供应商用例先切到「全部」。
  if (!options?.keepInitialRail && !props.remoteAgent?.selectedDeviceId) {
    const allTab = result.container.querySelector<HTMLElement>('[data-rail-item="all"]');
    if (allTab && allTab.getAttribute('aria-pressed') !== 'true') fireEvent.click(allTab);
  }
  return result;
}

// #12816, unit: an empty snapshot followed by 80 models in the same opening
// must leave a frame for the search box before mounting the incoming rows.
it('defers a large catalog arriving before the open picker has painted', async () => {
  const provider = providersRef.providers[0] as ProviderView;
  const model = provider.models['claude-code']![0]!;
  const models = Array.from({ length: 80 }, (_, i) => ({ ...model, id: 'late-' + i, name: 'Late ' + i }));
  const props = { remoteAgent: undefined, modelId: model.id, currentProviderId: provider.id, effort: 'medium' as const,
    onModelChange: vi.fn(), onEffortChange: vi.fn(), onProviderChange: vi.fn() };
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-model-list-scroll') || this.getAttribute('role') === 'listbox' ? 400 : 40;
  });
  onTestFinished(() => height.mockRestore());
  const view = render(<ModelSelectorContent purpose="chat" {...props} providersOverride={[]} />);
  const search = screen.getByRole('textbox');
  view.rerender(<ModelSelectorContent purpose="chat" {...props} providersOverride={[{ ...provider, models: { 'claude-code': models } }]} />);
  expect(screen.getByRole('textbox')).toBe(search);
  expect(screen.queryByText('Late 79')).toBeNull();
  fireEvent.change(search, { target: { value: 'Late 79' } });
  await waitFor(() => expect(rowFor('Late 79')).toBeTruthy());
});

// 浮层里也会出现同一个模型名,故只在列表内定位行。
function rowFor(name: string): HTMLElement {
  const list = screen.getByRole('listbox');
  return within(list).getByText(name).closest('[data-unified-anchor]') as HTMLElement;
}

async function openRowFlyout(name: string): Promise<HTMLElement> {
  await act(async () => {
    fireEvent.click(within(rowFor(name)).getByRole('button', { name: '自定义' }));
  });
  return screen.findByTestId('unified-model-config-flyout');
}

// 速度档 = 配置浮层 / 行尾小浮层里「推理强度」下面的分段单选:标准 / 快速(/ 超快),固定这个顺序。
const SPEED_INDEX = { standard: 0, fast: 1, ultrafast: 2 } as const;
function speedRadio(scope: ParentNode, mode: keyof typeof SPEED_INDEX): HTMLElement | null {
  const radios = scope.querySelectorAll('[data-effort-quick-menu] [role="radiogroup"] [role="radio"]');
  return (radios[SPEED_INDEX[mode]] as HTMLElement | undefined) ?? null;
}
const fastChecked = (scope: ParentNode): boolean => speedRadio(scope, 'fast')?.getAttribute('aria-checked') === 'true';
/** 在 标准 / 快速 之间切一下(等价于原来的 Fast 开关)。 */
const toggleFast = (scope: ParentNode): boolean =>
  fireEvent.click(speedRadio(scope, fastChecked(scope) ? 'standard' : 'fast')!);

/** 点一行行尾的强度标,返回就地弹出的「拉杆 + 速度档」小浮层。 */
async function openRowQuickMenu(row: HTMLElement): Promise<HTMLElement> {
  await act(async () => {
    fireEvent.click(row.querySelector('[data-row-quick-config]') as HTMLElement);
  });
  return waitFor(() => {
    const menu = document.querySelector('[data-row-quick-menu]');
    expect(menu).not.toBeNull();
    return menu as HTMLElement;
  });
}

async function openFlyoutForRow(row: HTMLElement): Promise<HTMLElement> {
  await act(async () => {
    fireEvent.click(within(row).getByRole('button', { name: '自定义' }));
  });
  return screen.findByTestId('unified-model-config-flyout');
}

beforeEach(() => {
  vi.stubGlobal('electronAPI', {
    subscriptionAccounts: {
      command: vi.fn(async ({ providerId }) => ({ providerId, configured: false, accounts: [] })),
      onChanged: () => () => {},
    },
  });
  keyPresence.available = true;
  keyPresence.canReadKey = true;
  onProviderChange.mockClear();
  resetEnginePrefs();
  resetFavorites();
  resetRecentModels();
  resetPickerView();
});

// #10434, unit: the real unified picker previously dropped thinkingToggle and
// had no live callback. Catalog-only tests missed this user-visible dead end.
// Minimal input: one official Pi MiMo row, empty efforts, current thinking=true.
describe('MiMo thinking switch in the actual unified picker', () => {
  const oldProviders = providersRef.providers;
  beforeEach(() => {
    providersRef.providers = [{ ...buildUserProvider({ id: 'mimo-fixture', name: 'MiMo', runtimes: { pi: {
      baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', wireProtocol: 'openai-chat',
      models: [{ id: 'mimo-v2.6-pro', name: 'MiMo V2.6 Pro' }],
    } } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry }), connected: true }];
  });
  afterEach(() => { providersRef.providers = oldProviders; });

  it('switches live thinking off/on and leaves rejected writes and model memory unchanged', async () => {
    const setThinking = vi.fn();
    const write = vi.fn(async (_enabled: boolean) => {});
    function Picker() {
      const [enabled, setEnabled] = React.useState(true);
      return <ModelSelectorContent purpose="chat" remoteAgent={undefined} vendorKey="pi" unifiedAgents={['pi']}
        modelId="mimo-v2.6-pro" currentProviderId="mimo-fixture" effort="high"
        onModelChange={vi.fn()} onEffortChange={vi.fn()} onProviderChange={vi.fn()}
        thinkingEnabled={enabled} onThinkingChange={async value => { await write(value); setEnabled(value); }}
        modelMemory={{ getEffort: () => undefined, getFast: () => undefined,
          setEffort: vi.fn(), setFast: vi.fn(), getThinking: () => true, setThinking }} />;
    }
    render(<Picker />);
    const flyout = await openRowFlyout('MiMo V2.6 Pro');
    const toggle = await within(flyout).findByRole('switch', { name: 'newChat.modelSelector.thinking' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(within(flyout).queryByRole('slider')).toBeNull();
    for (const expected of ['false', 'true']) {
      await act(async () => fireEvent.click(toggle));
      expect(toggle.getAttribute('aria-checked')).toBe(expected);
    }
    write.mockRejectedValueOnce(new Error('fixture write failed'));
    await act(async () => fireEvent.click(toggle));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(setThinking).not.toHaveBeenCalled();
  });

  it('edits only the non-selected model preference, without changing the active model', async () => {
    let remembered: boolean | undefined;
    const setThinking = vi.fn((_agent, _provider, _model, value: boolean) => { remembered = value; });
    const clearThinking = vi.fn(() => { remembered = undefined; });
    const onThinkingChange = vi.fn();
    renderPanel({ vendorKey: 'pi', unifiedAgents: ['pi'], modelId: 'other-model',
      currentProviderId: 'mimo-fixture', onThinkingChange,
      modelMemory: { getEffort: () => undefined, getFast: () => undefined,
        setEffort: vi.fn(), setFast: vi.fn(), getThinking: () => remembered, setThinking, clearThinking } });
    const flyout = await openRowFlyout('MiMo V2.6 Pro');
    const toggle = await within(flyout).findByRole('switch', { name: 'newChat.modelSelector.thinking' });
    await act(async () => fireEvent.click(toggle));
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(setThinking).toHaveBeenCalledWith('pi', 'mimo-fixture', 'mimo-v2.6-pro', false);
    expect(onThinkingChange).not.toHaveBeenCalled();
    expect(onProviderChange).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(flyout).getByText('恢复推荐')));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(remembered).toBeUndefined();
    expect(clearThinking).toHaveBeenCalledWith('pi', 'mimo-fixture', 'mimo-v2.6-pro');
    expect(within(flyout).queryByText('恢复推荐')).toBeNull();
    expect(onThinkingChange).not.toHaveBeenCalled();
    expect(onProviderChange).not.toHaveBeenCalled();
  });

  // PR #10445 review: existing switch tests did not exercise reset. Unit tier;
  // minimal input is a live Pi MiMo row with thinking=false. Observe the real
  // picker state and saved preference across rejected, failed and successful writes.
  it.each(['draft', 'session'] as const)('restores live thinking only after an accepted %s write', async kind => {
    let remembered: boolean | undefined = false;
    const clearThinking = vi.fn(() => { remembered = undefined; });
    const clearFast = vi.fn();
    const write = vi.fn(async (_enabled: boolean): Promise<boolean> => true);
    const configure = vi.fn(() => true);
    const resetFast = vi.fn(() => true);
    function Picker() {
      const [enabled, setEnabled] = React.useState(false);
      return <ModelSelectorContent purpose="chat" remoteAgent={undefined} vendorKey="pi" unifiedAgents={['pi']}
        {...(kind === 'session' ? { sessionEngineFilter: {
          currentAgent: 'pi' as const, runtimeAgent: 'pi' as const, onCrossEngineSelect: vi.fn(),
        } } : { onUnifiedSelect: configure })}
        modelId="mimo-v2.6-pro" currentProviderId="mimo-fixture" effort="high"
        onModelChange={vi.fn()} onEffortChange={vi.fn()} onProviderChange={vi.fn()} onFastModeChange={resetFast}
        thinkingEnabled={enabled} onThinkingChange={async value => {
          if (!await write(value)) return false;
          setEnabled(value); remembered = value; return true;
        }}
        modelMemory={{ getEffort: () => undefined, getFast: () => undefined,
          setEffort: vi.fn(), setFast: vi.fn(), clearFast,
          getThinking: () => remembered, setThinking: vi.fn(), clearThinking }} />;
    }
    render(<Picker />);
    const flyout = await openRowFlyout('MiMo V2.6 Pro');
    const toggle = await within(flyout).findByRole('switch', { name: 'newChat.modelSelector.thinking' });
    const reset = () => within(flyout).getByText('恢复推荐');
    for (const failure of ['rejected', 'false'] as const) {
      if (failure === 'rejected') write.mockRejectedValueOnce(new Error('fixture rejected'));
      else write.mockResolvedValueOnce(false);
      await act(async () => fireEvent.click(reset()));
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      expect(remembered).toBe(false);
      expect(clearThinking).not.toHaveBeenCalled();
      expect(clearFast).not.toHaveBeenCalled();
    }
    // A later default-config write fails after thinking was restored: roll the
    // switch back and keep its saved override, rather than leaving half a reset.
    (kind === 'draft' ? configure : resetFast).mockReturnValueOnce(false);
    await act(async () => fireEvent.click(reset()));
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(remembered).toBe(false);
    expect(clearThinking).not.toHaveBeenCalled();
    expect(clearFast).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(reset()));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(remembered).toBeUndefined();
    expect(within(flyout).queryByText('恢复推荐')).toBeNull();
  });

  // PR #10445 cross-engine reset regression (model-selector-unified §1.4, unit).
  // Existing cases only reset Pi to Pi. Minimal missing input: a Codex override
  // with thinking=false saved in the recommended Pi slot. Exercise the real
  // picker and observe both the saved preference and the resulting default UI.
  it.each(['draft', 'unselected', 'legacy-mirror'] as const)(
    'clears recommended-engine thinking after a cross-engine reset (%s)', async kind => {
      const route = { baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', wireProtocol: 'openai-chat' as const,
        models: [{ id: 'mimo-v2.6-pro', name: 'MiMo V2.6 Pro' }] };
      const provider = buildUserProvider({ id: 'mimo-fixture', name: 'MiMo', runtimes: { pi: route, codex: route } },
        { modelRegistry: BUNDLED_CATALOG.modelRegistry });
      const piModel = { ...provider.models.pi![0], recommendedAgent: 'pi' as const };
      providersRef.providers = [{ ...provider, connected: true,
        models: { pi: [piModel], codex: [{ ...piModel, thinkingToggle: false }] } }];
      setModelEngineOverride('mimo-fixture', 'mimo-v2.6-pro', 'codex');
      let remembered: boolean | undefined = false;
      const clearThinking = vi.fn((_agent, _provider, _model) => { remembered = undefined; });
      const setThinking = vi.fn((_agent, _provider, _model, value: boolean) => { remembered = value; });
      const configure = vi.fn(() => true);
      const onThinkingChange = vi.fn();
      function Picker() {
        const [engine, setEngine] = React.useState<'codex' | 'pi'>('codex');
        const [, refreshMemory] = React.useReducer(value => value + 1, 0);
        return <ModelSelectorContent purpose="chat" remoteAgent={undefined} vendorKey={engine} unifiedAgents={['pi', 'codex']}
          modelId={kind === 'draft' ? 'mimo-v2.6-pro' : 'other-model'} currentProviderId="mimo-fixture" effort="high"
          onModelChange={vi.fn()} onEffortChange={vi.fn()} onProviderChange={vi.fn()}
          thinkingEnabled={remembered ?? true} onThinkingChange={onThinkingChange}
          onUnifiedSelect={() => { if (!configure()) return false; setEngine('pi'); return true; }}
          modelMemory={{ getEffort: () => undefined, getFast: () => undefined,
            setEffort: vi.fn(), setFast: vi.fn(), getThinking: agent => agent === 'pi' ? remembered : undefined,
            setThinking: (agent, provider, model, enabled) => {
              setThinking(agent, provider, model, enabled); refreshMemory();
            }, ...(kind === 'legacy-mirror' ? {} : { clearThinking: (agent, provider, model) => {
              clearThinking(agent, provider, model); refreshMemory();
            } }) }} />;
      }
      render(<Picker />);
      const flyout = await openRowFlyout('MiMo V2.6 Pro');
      const reset = await within(flyout).findByText('恢复推荐');
      expect(rowFor('MiMo V2.6 Pro').querySelector('[data-unified-triple]')?.getAttribute('title')).toContain('Codex');
      if (kind === 'draft') {
        configure.mockReturnValueOnce(false);
        await act(async () => fireEvent.click(reset));
        expect(remembered).toBe(false);
        expect(getModelEngineOverride('mimo-fixture', 'mimo-v2.6-pro')).toBe('codex');
        expect(clearThinking).not.toHaveBeenCalled();
      }
      await act(async () => fireEvent.click(reset));
      expect(getModelEngineOverride('mimo-fixture', 'mimo-v2.6-pro')).toBeUndefined();
      if (kind === 'legacy-mirror') {
        expect(remembered).toBe(true);
        expect(setThinking).toHaveBeenCalledWith('pi', 'mimo-fixture', 'mimo-v2.6-pro', true);
      } else {
        expect(remembered).toBeUndefined();
        expect(clearThinking).toHaveBeenCalledWith('pi', 'mimo-fixture', 'mimo-v2.6-pro');
      }
      const toggle = await within(flyout).findByRole('switch', { name: 'newChat.modelSelector.thinking' });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(within(flyout).queryByText('恢复推荐')).toBeNull();
      expect(onThinkingChange).not.toHaveBeenCalled();
    },
  );

  it.each(['favorite', 'recent'])('does not expose a global thinking edit in an unselected %s copy', async kind => {
    const copy = { providerId: 'mimo-fixture', modelId: 'mimo-v2.6-pro', agent: 'pi' as const };
    const uid = kind === 'favorite' ? addModelFavorite(copy) : recordRecentModel(copy, 1000);
    const onThinkingChange = vi.fn();
    const setThinking = vi.fn();
    renderPanel({ vendorKey: 'pi', unifiedAgents: ['pi'], modelId: 'mimo-v2.6-pro',
      currentProviderId: 'mimo-fixture', onThinkingChange,
      modelMemory: { getEffort: () => undefined, getFast: () => undefined,
        setEffort: vi.fn(), setFast: vi.fn(), getThinking: () => true, setThinking } });
    if (kind === 'recent') await act(async () => {
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":recent"]') as HTMLElement);
    });
    const row = document.querySelector(kind === 'favorite'
      ? `[data-unified-anchor="fav::${uid}"]` : '[data-unified-anchor^="recent::"]') as HTMLElement;
    if (kind === 'recent') {
      // Recent snapshots already have no edit affordance; keep that boundary.
      expect(within(row).queryByRole('button', { name: '自定义' })).toBeNull();
    } else {
      const flyout = await openFlyoutForRow(row);
      await within(flyout).findByText('Pi');
      expect(within(flyout).queryByRole('switch', { name: 'newChat.modelSelector.thinking' })).toBeNull();
    }
    expect(onThinkingChange).not.toHaveBeenCalled();
    expect(setThinking).not.toHaveBeenCalled();
  });
});

// model-groups.md §6: users without modes should not see an unused rail entry.
// Existing coverage only supplies a populated config. Minimal input: empty routes;
// tier: unit, real ModelSelectorContent. Also cover removing the last mode while open.
it('shows the model-groups rail only while modes exist', async () => {
  const picker = { config: { routes: [] }, active: null, onSelect: vi.fn(), onManage: vi.fn() };
  const props = { remoteAgent: undefined, modelId: 'claude-opus-5', effort: 'medium', onModelChange: vi.fn(), onEffortChange: vi.fn() };
  const view = renderPanel({ ...props, modelGroups: picker });
  expect(document.querySelector('[data-rail-item="model-groups"]')).toBeNull();
  view.rerender(<ModelSelectorContent purpose="chat" {...props} modelGroups={{ ...picker, config: {
    routes: [{ id: 'mode', name: 'My mode', strategy: 'order', candidates: [] }],
  } }} />);
  const rail = document.querySelector('[data-rail-item="model-groups"]');
  expect(rail).not.toBeNull();
  await act(async () => fireEvent.click(rail!));
  expect(screen.getByText('My mode')).toBeTruthy();
  view.rerender(<ModelSelectorContent purpose="chat" {...props} modelGroups={picker} />);
  expect(document.querySelector('[data-rail-item="model-groups"]')).toBeNull();
  expect(document.querySelector('[data-rail-item="all"][aria-pressed="true"]')).not.toBeNull();
});

// model-groups.md §6.3: another computer's own modes sit in that computer's rail segment and are chosen
// on that computer. Existing cases only cover this computer's modes. Minimal input: no local modes, one
// remote computer with one mode; tier: unit, real ModelSelectorContent. Failure: the cell is missing, the
// pick loses the computer (so the local mode with the same id would run), or the remote modes are never read.
it('lists another computer\'s modes in its own cell and picks them for that computer', async () => {
  const onSelect = vi.fn();
  const readDevices = vi.fn();
  const modelGroups = {
    config: { routes: [] }, active: null, onSelect, onManage: vi.fn(),
    devices: [{ deviceId: 'desk-2', name: 'Studio', config: { routes: [{ id: 'mode', name: 'Studio mode', strategy: 'order' as const, candidates: [] }] } }],
  };
  const remoteAgent = { devices: [{ deviceId: 'desk-2', name: 'Studio' }], selectedDeviceId: null };
  // 那台一个允许被远程调用的来源都没有：它不在「其他电脑」那一段，模式也不列(选了也跑不起来)。
  const closed = renderPanel({ remoteAgent, modelGroups, readModelGroupDevices: readDevices });
  expect(readDevices).toHaveBeenCalled();
  expect(document.querySelector('[data-rail-item="model-groups:desk-2"]')).toBeNull();
  closed.unmount();
  remoteProvidersRef.providers = providersRef.providers.map((provider) => ({ ...provider as object, remoteInvocationEnabled: true }));
  onTestFinished(() => { remoteProvidersRef.providers = []; });
  renderPanel({ remoteAgent, modelGroups, readModelGroupDevices: readDevices });
  // 本机没有模式：本机「模型组」一格不出现；那台电脑的一格照常出现。
  expect(document.querySelector('[data-rail-item="model-groups"]')).toBeNull();
  const cell = document.querySelector('[data-rail-item="model-groups:desk-2"]');
  expect(cell).not.toBeNull();
  await act(async () => fireEvent.click(cell!));
  // 另一台电脑的模式不带收藏 ☆，也没有管理入口(那台的模式在那台上改)。
  expect(document.querySelector('[data-model-group-favorite="mode"]')).toBeNull();
  expect(document.querySelector('[data-model-groups-manage]')).toBeNull();
  // Typing in search switches to the all view (PR #11866 review r4650525981): that computer's matching
  // mode stays listed under its own title instead of disappearing.
  await act(async () => fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Studio mode' } }));
  expect(screen.getByText('modelGroups.picker.deviceTitle')).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByText('Studio mode')));
  expect(onSelect).toHaveBeenCalledWith({ type: 'route', id: 'mode', deviceId: 'desk-2' });
});

// #10207 / #10235 merge regression: local loading must not label a populated
// mode section empty. Existing cases cover model favorites, not pinned modes.
// Minimal input: pending local catalog + one mode; tier: unit, real picker.
it('keeps a mode selectable in all and favorites while the local catalog is pending', async () => {
  const readyProviders = providersRef.providers;
  const modeId = 'pending-catalog-mode';
  let favorited = false;
  providersRef.providers = [];
  providersRef.loading = true;
  onTestFinished(() => {
    providersRef.providers = readyProviders;
    providersRef.loading = false;
    if (favorited) act(() => toggleModelGroupFavorite(modeId));
  });
  const onSelect = vi.fn();
  renderPanel({ modelGroups: {
    config: { routes: [{ id: modeId, name: 'Ready mode', strategy: 'order', candidates: [] }] },
    active: null, onSelect, onManage: vi.fn(),
  } });
  await act(async () => fireEvent.click(document.querySelector(`[data-model-group-favorite="${modeId}"]`)!));
  favorited = true;
  for (const subTab of [':all', ':favorites']) {
    await act(async () => fireEvent.click(document.querySelector(`[data-picker-sub-tab="${subTab}"]`)!));
    expect(screen.queryByText('newChat.modelSelector.trigger.loading')).toBeNull();
    expect(screen.queryByText('无匹配模型')).toBeNull();
    await act(async () => fireEvent.click(screen.getByText('Ready mode')));
    expect(onSelect).toHaveBeenLastCalledWith({ type: 'route', id: modeId });
  }
  expect(onSelect).toHaveBeenCalledTimes(2);
});

describe('分享模型收藏', () => {
  const received = {
    shareId: 's1', memberId: 'm1', providerId: 'anthropic', providerLabel: 'Anthropic',
    hostDeviceId: 'host', deviceName: 'Host', status: 'active' as const, hostOnline: true, hostCapable: true,
    owner: { displayName: 'Owner', avatarUrl: null, region: 'global' as const },
  };
  beforeEach(() => {
    setDataOwnerGeneration('recipient', 1);
    setModelFavoritesOwner('recipient');
    reconcileProviderShareFavorites({ ownerStamp: { dataOwnerId: 'recipient', ownerGeneration: 1 }, confirmedRegions: ['global'], received: [received] });
    remoteProvidersRef.providers = providersRef.providers.map((provider) => ({ ...provider as object, remoteInvocationEnabled: true }));
  });
  afterEach(() => {
    remoteProvidersRef.providers = [];
    setDataOwnerGeneration(null, 0);
    vi.restoreAllMocks();
  });

  // #10207 review: local pending must not mask a ready favorite from another source.
  // Existing loading cases had no cross-source rows. Minimal input: empty local
  // snapshot plus one ready shared favorite; tier: unit, real selector/panel path.
  it('keeps a ready shared favorite selectable while the local catalog is pending', async () => {
    const readyProviders = providersRef.providers;
    addModelFavorite({ providerId: providerShareFavoriteSource(received), modelId: 'claude-opus-5', agent: 'cc', effort: 'medium' });
    providersRef.providers = [];
    providersRef.loading = true;
    onTestFinished(() => { providersRef.providers = readyProviders; providersRef.loading = false; });
    const onUnifiedSelect = vi.fn();
    renderPanel({
      remoteAgent: { devices: [{ deviceId: 'share:s1', name: 'Shared models' }], selectedDeviceId: null },
      onUnifiedSelect,
    });
    for (const subTab of [':all', ':favorites']) {
      await act(async () => fireEvent.click(document.querySelector(`[data-picker-sub-tab="${subTab}"]`)!));
      const row = rowFor('Opus 5');
      expect(row.getAttribute('aria-disabled')).not.toBe('true');
      expect(screen.queryByText('newChat.modelSelector.trigger.loading')).toBeNull();
      await act(async () => fireEvent.click(row));
      expect(onUnifiedSelect).toHaveBeenLastCalledWith(expect.objectContaining({
        providerId: 'anthropic', modelId: 'claude-opus-5',
        agentDevice: expect.objectContaining({ deviceId: 'share:s1' }),
      }));
    }
    expect(onUnifiedSelect).toHaveBeenCalledTimes(2);
  });

  it('点击收藏后可见、可重新选择，完整配置保存在受邀者账号', async () => {
    const onUnifiedSelect = vi.fn();
    renderPanel({ deviceId: 'share:s1', onUnifiedSelect });
    await act(async () => fireEvent.click(within(rowFor('Opus 5')).getByRole('button', { name: '存为收藏' })));
    expect(listModelFavorites()).toEqual([expect.objectContaining({
      providerId: providerShareFavoriteSource(received), modelId: 'claude-opus-5', agent: 'cc', effort: 'medium',
    })]);
    fireEvent.click(document.querySelector('[data-picker-sub-tab=":favorites"]')!);
    expect(within(screen.getByRole('listbox')).getAllByText('Opus 5')).toHaveLength(1);
    await act(async () => fireEvent.click(rowFor('Opus 5')));
    expect(onUnifiedSelect).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'anthropic', modelId: 'claude-opus-5', engine: 'cc', effort: 'medium', fast: false }));
  });

  it('存储写失败显示提示，收藏区不会出现未保存的条目', async () => {
    const failed = vi.spyOn(toast, 'error').mockImplementation(() => 'test');
    renderPanel({ deviceId: 'share:s1' });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    await act(async () => fireEvent.click(within(rowFor('Opus 5')).getByRole('button', { name: '存为收藏' })));
    expect(failed).toHaveBeenCalledWith('newChat.modelSelector.unified.favoritesSaveFailed');
    expect(listModelFavorites()).toEqual([]);
  });

  // 任务在分享来的供应商上跑时,面板打开就停在那份目录:那一行照样是「正在用的那一行」,行尾强度标的
  // 拉杆写的是实时深度(2026-11-29 Daily 回归 Chris:旧代码只要停在远程目录就当成没有 live 行)。
  // 最小失败输入:草稿落在 share:s1、选中 Opus 5,点它行尾的强度标后 ArrowRight。
  // tier: unit(真 ModelSelectorContent → UnifiedModelPanel → 行尾小浮层,写入是内存回调)。
  it('草稿落在分享上:行尾强度标写实时深度', async () => {
    const onEffortChange = vi.fn();
    renderPanel({
      remoteAgent: { devices: [{ deviceId: 'share:s1', name: '来自 Owner 的分享' }], selectedDeviceId: 'share:s1' },
      onUnifiedSelect: vi.fn(),
      onEffortChange,
      quickConfig: {},
    });
    await screen.findAllByText('Opus 5');
    const menu = await openRowQuickMenu(rowFor('Opus 5'));
    await act(async () => fireEvent.keyDown(menu.querySelector('[role="slider"]') as HTMLElement, { key: 'ArrowRight' }));
    expect(onEffortChange).toHaveBeenLastCalledWith('high', FROM_PANEL);
  });

  it('从分享供应商切到收藏侧栏仍保留分享来源，选择回传完整路由', async () => {
    const onUnifiedSelect = vi.fn();
    renderPanel({
      remoteAgent: { devices: [{ deviceId: 'share:s1', name: '来自 Owner 的分享' }], selectedDeviceId: 'share:s1' },
      onUnifiedSelect,
    });
    await act(async () => fireEvent.click(within(rowFor('Opus 5')).getByRole('button', { name: '存为收藏' })));
    await act(async () => fireEvent.click(document.querySelector('[data-rail-item="all"]')!));
    await act(async () => fireEvent.click(document.querySelector('[data-picker-sub-tab=":favorites"]')!));
    expect(within(screen.getByRole('listbox')).getAllByText('Opus 5')).toHaveLength(1);
    await act(async () => fireEvent.click(rowFor('Opus 5')));
    expect(onUnifiedSelect).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'anthropic', modelId: 'claude-opus-5', engine: 'cc', effort: 'medium', fast: false,
      agentDevice: expect.objectContaining({ deviceId: 'share:s1' }),
    }));
  });
});

describe('统一面板 · 打折 GPT-5.6 与 GPT-6 包月互切', () => {
  const originalProviders = providersRef.providers;
  const routes = [
    { providerId: 'xd', modelId: 'codex/gpt-5.6-sol', name: 'Discount Sol' },
    { providerId: 'xd', modelId: 'codex/gpt-5.6-luna', name: 'Discount Luna' },
    { providerId: 'openai', modelId: 'gpt-6-astra', name: 'GPT-6 Astra' },
  ];
  beforeEach(() => {
    providersRef.providers = ['xd', 'openai'].map((id) => ({
      id,
      name: id,
      source: 'builtin',
      agents: ['codex'],
      auth: { method: id === 'xd' ? 'api-key' : 'oauth' },
      routing: { codex: {} },
      connected: true,
      models: {
        codex: routes
          .filter((route) => route.providerId === id)
          .map((route) => ({
            id: route.modelId,
            name: route.name,
            group: 'gpt',
            efforts: ['low', 'high'],
            defaultEffort: 'high',
            supportsFastMode: true,
          })),
      },
    }));
  });
  afterEach(() => {
    providersRef.providers = originalProviders;
  });

  const cases = routes.slice(0, 2).flatMap((discounted) =>
    [true, false].flatMap((fast) => [
      { from: discounted, to: routes[2]!, fast },
      { from: routes[2]!, to: discounted, fast },
    ]),
  );
  // Test value: a detached plugin panel deliberately cannot read raw gateway keys. Its connected
  // Main catalog must still permit the same XD row. Existing tests always supplied a key.
  // Minimal input: one connected XD provider, missing credential bridge; tier: unit.
  it('selects a connected gateway model without a renderer credential read', async () => {
    keyPresence.available = false;
    keyPresence.canReadKey = false;
    const onUnifiedSelect = vi.fn(() => true);
    renderPanel({ vendorKey: 'codex', currentProviderId: 'openai', modelId: 'gpt-6-astra', onUnifiedSelect });
    fireEvent.click(screen.getByText('Discount Sol'));
    await waitFor(() => expect(onUnifiedSelect).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'xd', modelId: 'codex/gpt-5.6-sol', engine: 'codex',
    })));
  });
  it.each(cases)(
    '$from.modelId → $to.modelId，Fast=$fast，失败可重试且不误报成功',
    async ({ from, to, fast }) => {
      const uid = addModelFavorite({
        providerId: to.providerId,
        modelId: to.modelId,
        agent: 'codex',
        effort: 'low',
        ...(fast ? { fast: true } : {}),
      });
      let finish!: (success: boolean) => void;
      const change = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            finish = resolve;
          }),
      );
      const dismiss = vi.fn();
      const anchor = vi.fn();
      const crossEngine = vi.fn();
      renderPanel({
        vendorKey: 'codex',
        currentProviderId: from.providerId,
        modelId: from.modelId,
        effort: 'high',
        fastMode: !fast,
        onProviderChange: change,
        onDismiss: dismiss,
        onSessionFavoriteAnchorChange: anchor,
        sessionEngineFilter: {
          currentAgent: 'codex',
          runtimeAgent: 'codex',
          onCrossEngineSelect: crossEngine,
        },
      });
      const favorite = document.querySelector(`[data-unified-anchor="fav::${uid}"]`) as HTMLElement;
      for (const success of [false, true]) {
        await act(async () => {
          fireEvent.click(favorite);
        });
        expect(change).toHaveBeenLastCalledWith(to.providerId, to.modelId, 'low', fast);
        expect(crossEngine).not.toHaveBeenCalled();
        expect(dismiss).not.toHaveBeenCalled();
        expect(anchor).not.toHaveBeenCalled();
        await act(async () => {
          finish(success);
        });
      }
      expect(change).toHaveBeenCalledTimes(2);
      expect(dismiss).toHaveBeenCalledOnce();
      expect(anchor).toHaveBeenCalledWith(
        expect.objectContaining({ uid, wireModelId: to.modelId }),
      );
    },
  );
});

describe('统一面板 · 配置应用与收尾一致', () => {
  it.each(['pending', 'rejected', 'thrown'] as const)(
    '换模型 %s 时保留面板和原收藏锚点',
    async (result) => {
      const onDismiss = vi.fn();
      const onSessionFavoriteAnchorChange = vi.fn();
      let finish!: (value: boolean) => void;
      const onProviderChange = vi.fn(() => {
        if (result === 'thrown') throw new Error('write failed');
        if (result === 'rejected') return Promise.reject(new Error('write failed'));
        return new Promise<boolean>((resolve) => {
          finish = resolve;
        });
      });
      renderPanel({ onDismiss, onProviderChange, onSessionFavoriteAnchorChange });
      await act(async () => {
        fireEvent.click(rowFor('GPT-5.5'));
      });
      expect(onDismiss).not.toHaveBeenCalled();
      expect(onSessionFavoriteAnchorChange).not.toHaveBeenCalled();
      if (result === 'pending') {
        await act(async () => {
          finish(true);
        });
        expect(onDismiss).toHaveBeenCalledTimes(1);
        expect(onSessionFavoriteAnchorChange).toHaveBeenCalledWith(null);
      }
    },
  );

  it.each([true, false])('普通模型恢复推荐成功=%s，只有成功才离开收藏', async (applied) => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
      fast: true,
    });
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      vendorKey: 'codex',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      selectedFavoriteUid: uid,
      sessionEngineFilter: {
        currentAgent: 'codex',
        runtimeAgent: 'codex',
        onCrossEngineSelect: vi.fn(),
      },
      onEffortChange: vi.fn(() => true),
      onFastModeChange: vi.fn(() => applied),
      onSessionFavoriteAnchorChange,
    });
    const row = screen
      .getByRole('listbox')
      .querySelector('[data-unified-anchor="model::xd::gpt-5.5"]') as HTMLElement;
    const flyout = await openFlyoutForRow(row);
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    if (applied) expect(onSessionFavoriteAnchorChange).toHaveBeenCalledWith(null);
    else expect(onSessionFavoriteAnchorChange).not.toHaveBeenCalled();
    expect(listModelFavorites()[0]?.uid).toBe(uid);
  });
});

describe('统一模型选择器面板', () => {
  // #10253: the real selector must expose distinct IDs before selection. Existing
  // routing tests use unique names and cannot detect indistinguishable options.
  // Minimal input: two custom models with near-identical names; unit (jsdom).
  it.each([true, false])('shows custom model IDs and selects the exact ID (unified=%s)', async (unifiedPanel) => {
    const models = [
      { id: 'deepseek-current', name: 'DeepSeek-V4.1-Flash' },
      { id: 'deepseek-compat', name: 'DeepSeek V4.1 Flash' },
    ];
    const provider = {
      id: 'custom-identity', name: 'Custom API', source: 'user',
      agents: ['codex'], auth: { method: 'apiKey' }, routing: { codex: {} },
      connected: true,
      models: { codex: models.map((model) => ({ ...model, contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' })) },
    } as ProviderView;
    renderPanel({ providersOverride: [provider], vendorKey: 'codex', unifiedPanel,
      currentProviderId: provider.id, modelId: '', effort: 'high' });
    const findRow = (id: string) => screen.getByRole('option', { name: new RegExp(id) });
    for (const model of models) expect(within(findRow(model.id)).getByText(model.id)).toBeTruthy();
    await act(async () => fireEvent.click(findRow(models[1].id)));
    expect(onProviderChange.mock.lastCall?.slice(0, 3)).toEqual([provider.id, models[1].id, 'high']);
    if (unifiedPanel) {
      await act(async () => fireEvent.click(within(findRow(models[0].id)).getByRole('button', { name: '存为收藏' })));
      await act(async () => fireEvent.click(document.querySelector('[data-picker-sub-tab=":favorites"]')!));
      expect(within(findRow(models[0].id)).getByText(models[0].id)).toBeTruthy();
      await act(async () => fireEvent.keyDown(findRow(models[0].id), { key: 'Enter' }));
      expect(onProviderChange.mock.lastCall?.slice(0, 3)).toEqual([provider.id, models[0].id, 'high']);
      await act(async () => fireEvent.click(document.querySelector('[data-rail-item="provider:custom-identity"]')!));
      expect(within(findRow(models[1].id)).getByText(models[1].id)).toBeTruthy();
    }
    fireEvent.change(screen.getByRole('textbox'), { target: { value: models[1].id } });
    expect(findRow(models[1].id)).toBeTruthy();
    expect(screen.queryByRole('option', { name: /deepseek-current/ })).toBeNull();
    await act(async () => fireEvent.keyDown(findRow(models[1].id), { key: ' ' }));
    expect(onProviderChange.mock.lastCall?.slice(0, 3)).toEqual([provider.id, models[1].id, 'high']);
  });

  it('按分组陈列跨引擎联合列表,每行右侧常驻三元组', () => {
    renderPanel();
    const list = screen.getByRole('listbox');
    expect(within(list).getByText('Opus 5')).toBeTruthy();
    expect(within(list).getByText('GPT-5.5')).toBeTruthy();

    const opusTriple = rowFor('Opus 5').querySelector('[data-unified-triple]');
    // 三元组恒显示:引擎(推荐 = Claude)+ 推理强度(目录默认 medium)。
    expect(opusTriple?.textContent).toContain('中');
    expect(opusTriple?.getAttribute('title')).toContain('Claude');

    // 网关上的 GPT-5.5 同时在 cc / codex 下:gpt 家族主场 codex,推荐随主场
    // (2026-08-14 改判 —— 此前落 null 走 cc 优先回落,整列显示「底座 Claude」)。
    const gptTriple = rowFor('GPT-5.5').querySelector('[data-unified-triple]');
    expect(gptTriple?.getAttribute('title')).toContain('Codex');
  });

  it('点自定义才弹出配置浮层,hover 不弹,只列该行的候选引擎', async () => {
    renderPanel();
    await act(async () => {
      fireEvent.pointerEnter(rowFor('GPT-5.5'));
    });
    expect(screen.queryByTestId('unified-model-config-flyout')).toBeNull();
    const flyout = await openRowFlyout('GPT-5.5');
    expect(within(flyout).getByText('GPT-5.5')).toBeTruthy();
    expect(flyout.querySelector('[data-engine-capsule="cc"]')).toBeTruthy();
    expect(flyout.querySelector('[data-engine-capsule="codex"]')).toBeTruthy();
    // Pi 不在候选(目录里没有 pi 条目)→ 不渲染,不做假按钮。
    expect(flyout.querySelector('[data-engine-capsule="pi"]')).toBeNull();
    await act(async () => {
      fireEvent.contextMenu(rowFor('Opus 5'));
    });
    expect(within(await screen.findByTestId('unified-model-config-flyout')).getByText('Opus 5')).toBeTruthy();
  });

  // Unit: the route uses this same panel but has no writable model preferences.
  // A two-Harness model must submit the selected wire route from the flyout.
  it('selects a Harness for a route without changing Session model preferences', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const select = vi.fn().mockResolvedValue(true);
    const dismiss = vi.fn();
    renderPanel({ configurationEnabled: 'harness', unifiedSelectionPolicy: 'official',
      vendorKey: 'cc', modelId: 'gpt-5.5', currentProviderId: 'xd',
      onUnifiedSelect: select, onDismiss: dismiss });
    const flyout = await openRowFlyout('GPT-5.5');
    const cc = flyout.querySelector('[data-engine-capsule="cc"]');
    expect(cc?.getAttribute('aria-pressed')).toBe('true');
    expect(flyout.querySelector('[role="slider"], [role="radio"]')).toBeNull();
    expect(within(flyout).queryByRole('button', { name: '存为收藏' })).toBeNull();
    await act(async () => fireEvent.click(flyout.querySelector('[data-engine-capsule="codex"]')!));
    expect(select).toHaveBeenCalledOnce();
    expect(select).toHaveBeenCalledWith(expect.objectContaining({
      engine: 'codex', providerId: 'xd', modelId: 'gpt-5.5',
    }));
    expect(dismiss).toHaveBeenCalledOnce();
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
  });

  it('浮层里切引擎 → 写 override,行三元组与档位集合当场跟着变', async () => {
    renderPanel();
    const flyout = await openRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
    await waitFor(() => {
      const triple = rowFor('GPT-5.5').querySelector('[data-unified-triple]');
      expect(triple?.getAttribute('title')).toContain('Claude');
      // cc 那条目录条目的默认档是 medium(codex 那条是 high)—— 能力按引擎现查。
      expect(triple?.textContent).toContain('中');
    });
    // 已自定义 → 底栏出现「恢复推荐」。
    expect(
      within(await screen.findByTestId('unified-model-config-flyout')).getByText('恢复推荐'),
    ).toBeTruthy();
  });

  it('点 ☆ 把当前生效配置存成收藏副本,收藏区置顶出现', async () => {
    renderPanel();
    const star = within(rowFor('Opus 5')).getByRole('button', { name: '存为收藏' });
    await act(async () => {
      fireEvent.click(star);
    });
    expect(listModelFavorites()).toHaveLength(1);
    expect(listModelFavorites()[0]).toMatchObject({
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
      agent: 'cc',
      effort: 'medium',
    });
    const groups = screen.getAllByRole('group');
    expect(groups[0].textContent).toContain('收藏');
  });

  it('点行按该行生效配置回调 (provider, model, effort)', async () => {
    renderPanel();
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.5'));
    });
    // 生效引擎按家族主场落 codex,档位取 codex 条目的默认 high。
    expect(onProviderChange).toHaveBeenCalledWith('xd', 'gpt-5.5', 'high', expect.any(Boolean));
  });

  it('点行把该行 Fast 一并交出去,不靠调用方事后重猜记忆表', async () => {
    renderPanel({
      modelMemory: {
        getEffort: () => undefined,
        getFast: (_agent: string, providerId: string, modelId: string) =>
          providerId === 'xd' && modelId === 'gpt-5.5',
        setEffort: vi.fn(),
        setFast: vi.fn(),
      },
    });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.5'));
    });
    expect(onProviderChange).toHaveBeenCalledWith('xd', 'gpt-5.5', 'high', true);
  });

  it('official 策略忽略全局引擎偏好与收藏，只按目录推荐选择模型', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'cc',
      effort: 'medium',
    });

    renderPanel({
      unifiedSelectionPolicy: 'official',
      configurationEnabled: false,
    });

    const list = screen.getByRole('listbox');
    expect(within(list).queryByText('收藏')).toBeNull();
    expect(within(rowFor('GPT-5.5')).queryByRole('button', { name: '存为收藏' })).toBeNull();

    await act(async () => {
      fireEvent.pointerEnter(rowFor('GPT-5.5'));
      fireEvent.click(rowFor('GPT-5.5'));
    });
    expect(screen.queryByTestId('unified-model-config-flyout')).toBeNull();
    expect(onProviderChange).toHaveBeenCalledWith('xd', 'gpt-5.5', 'high', false);
  });

  it('← 键打开该行的配置浮层(键盘入口)', async () => {
    renderPanel();
    await act(async () => {
      fireEvent.keyDown(rowFor('Opus 5'), { key: 'ArrowLeft' });
    });
    expect(await screen.findByTestId('unified-model-config-flyout')).toBeTruthy();
  });

  it('followSession 行等价渲染并回调', async () => {
    const onFollow = vi.fn();
    renderPanel({ followSession: { active: true, label: '跟随会话', onFollow } });
    const row = screen.getByText('跟随会话').closest('button') as HTMLElement;
    expect(row.getAttribute('aria-selected')).toBe('true');
    // 模型菜单例外:选中行保留整行底色与勾。
    expect(row.className).toContain('bg-sidebar-item-hover');
    expect(row.querySelector('svg.lucide-check')).not.toBeNull();
    await act(async () => {
      fireEvent.click(row);
    });
    expect(onFollow).toHaveBeenCalledTimes(1);
  });
});

// #9501 review P2: the real selector/flyout read the controller's same-key window.
// Existing rendering tests had no context-limit IPC response. Unit: remote 1M +
// local 123K, including native Codex readback, source reset and controlled catalogs.
// #11716/#4477 unit: the remote Codex preview must use native 700K, not this
// catalog's 600K; a shared source without the owner-only read remains unknown.
describe('模型浮层上下文按目录来源隔离', () => {
  const localProviders = providersRef.providers;
  const getModelContextLimit = vi.fn();
  beforeEach(() => {
    setDataOwnerGeneration('test-owner');
    getModelContextLimit.mockReset().mockResolvedValue({
      limit: 123_000, isCustomized: true,
      codexContext: { contextWindow: 256_000, usableContextWindow: 243_200,
        autoCompactTokenLimit: 230_400, modelMaxContextWindow: null,
        source: 'config', fallbackModel: false },
    });
    vi.stubGlobal('electronAPI', {
      ...window.electronAPI,
      maker: { ...window.electronAPI?.maker, getModelContextLimit },
      deviceLink: {
        onRemotePush: () => () => {},
        onStatusChanged: () => () => {},
        invoke: vi.fn(async (deviceId: string, channel: string) => {
          if (deviceId !== 'other' || channel !== 'maker:model-context-limit:get') {
            throw new Error('CHANNEL_NOT_ALLOWED');
          }
          return { limit: null, isCustomized: false, codexContext: {
            contextWindow: 700_000, usableContextWindow: 665_000,
            autoCompactTokenLimit: 630_000, modelMaxContextWindow: null,
            source: 'config', fallbackModel: false,
          } };
        }),
      },
    });
    remoteProvidersRef.providers = (localProviders as ProviderView[]).map((provider) => ({
      ...provider, remoteInvocationEnabled: true,
      models: Object.fromEntries(Object.entries(provider.models).map(([agent, models]) => [
        agent, models?.map((model) => ({ ...model,
          contextWindowOverride: provider.id === 'anthropic' ? 1_000_000
            : agent === 'codex' ? 600_000 : 800_000,
        })),
      ])),
    }));
  });
  afterEach(() => {
    cleanup();
    setDataOwnerGeneration(null);
    remoteProvidersRef.providers = [];
    vi.unstubAllGlobals();
  });

  it.each([
    { name: '同账号远程 Agent', props: { remoteAgent: {
      devices: [{ deviceId: 'other', name: 'Other' }], selectedDeviceId: 'other',
    } } },
    { name: '分享供应商', props: { remoteAgent: {
      devices: [{ deviceId: 'share:context', name: 'Shared' }], selectedDeviceId: 'share:context',
    } } },
    { name: '被控电脑', props: { deviceId: 'other' } },
  ])('$name 的窗口与引擎切换不读取控制端配置', async ({ props }) => {
    // 同账号的另一台电脑：本机也有同名供应商时左栏只列一处，这里是用户把它们改成「运行于」那台。
    if (props.remoteAgent?.selectedDeviceId === 'other') {
      providersRef.providers = (localProviders as ProviderView[]).map((provider) => ({ ...provider, runLocation: 'other' }));
      onTestFinished(() => { providersRef.providers = localProviders; });
    }
    renderPanel(props);
    const claude = await openRowFlyout('Opus 5');
    expect(within(claude).getByText(/上下文 1M/)).toBeTruthy();
    if (props.remoteAgent) {
      await act(async () => fireEvent.click(document.querySelector(
        `[data-rail-item="remote:${props.remoteAgent.selectedDeviceId}:openai"]`,
      )!));
    }
    const codex = await openRowFlyout('GPT-5.6');
    expect(await within(codex).findByText(props.remoteAgent?.selectedDeviceId === 'share:context'
      ? /未读取到 CLI 配置/ : /上下文 700K/)).toBeTruthy();
    await act(async () => fireEvent.click(codex.querySelector('[data-engine-capsule="cc"]') as HTMLElement));
    expect(within(codex).getByText(/上下文 800K/)).toBeTruthy();
    expect(getModelContextLimit).not.toHaveBeenCalled();
  });

  it('来源恢复默认或旧目录缺少覆写时仍不读取本机同名设置', async () => {
    remoteProvidersRef.providers = (localProviders as ProviderView[]).map((provider) => ({
      ...provider, remoteInvocationEnabled: true,
    }));
    renderPanel({ remoteAgent: {
      devices: [{ deviceId: 'other', name: 'Other' }], selectedDeviceId: 'other',
    } });
    expect(within(await openRowFlyout('Opus 5')).getByText(/上下文 200K/)).toBeTruthy();
    expect(getModelContextLimit).not.toHaveBeenCalled();
  });

  it('本机仍读取精确模型设置及 Codex 原生窗口', async () => {
    renderPanel();
    expect(within(await openRowFlyout('Opus 5')).getByText(/上下文 123K/)).toBeTruthy();
    expect(getModelContextLimit).toHaveBeenCalledWith({
      providerId: 'anthropic', agent: 'claude-code', modelId: 'claude-opus-5',
    });
    expect(within(await openRowFlyout('GPT-5.6')).getByText(/上下文 256K/)).toBeTruthy();
    expect(getModelContextLimit).toHaveBeenCalledWith({
      providerId: 'openai', agent: 'codex', modelId: 'gpt-5.6',
    });
  });
});

describe('远程 OAuth 模型的逐行 Harness 准入', () => {
  afterEach(() => { remoteProvidersRef.providers = []; });
  it('当前任务是 Pi 时，远端 OpenAI 的 Codex 模型仍可选择', async () => {
    remoteProvidersRef.providers = providersRef.providers;
    const onCrossEngineSelect = vi.fn();
    renderPanel({ deviceId: 'remote-oauth', vendorKey: 'pi', modelId: 'missing-pi-model',
      currentProviderId: 'anthropic', sessionEngineFilter: { currentAgent: 'pi', onCrossEngineSelect } });
    const row = rowFor('GPT-5.6');
    expect(row.getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { fireEvent.click(row); });
    expect(onCrossEngineSelect).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'openai', modelId: 'gpt-5.6', targetAgent: 'codex',
    }));
  });
});

// #8413: an SSH Codex draft used to replace the whole picker catalog with the host's
// Codex list, so Claude Code and Pi rows vanished and the draft could not leave Codex.
describe('SSH 项目 · 远端 Codex 只替换 Codex 行', () => {
  const piProvider = {
    id: 'deepseek', name: 'DeepSeek', source: 'builtin', agents: ['pi'], auth: { method: 'api-key' },
    routing: { pi: {} }, connected: true,
    models: { pi: [{ id: 'deepseek-v4', name: 'DeepSeek V4', group: 'deepseek', sortOrder: 5,
      contextWindow: 128000, efforts: ['low', 'high'], defaultEffort: 'high' }] },
  };
  const localProviders = providersRef.providers;
  beforeEach(() => { providersRef.providers = [...localProviders, piProvider]; });
  afterEach(() => { providersRef.providers = localProviders; });
  const remote = [sshNativeCodexProvider([sshModel('gpt-remote', { name: 'GPT Remote', supportsFastMode: true })])];
  const renderSsh = (sshCodex: React.ComponentProps<typeof ModelSelectorContent>['sshCodex']) => {
    const onUnifiedSelect = vi.fn();
    renderPanel({
      vendorKey: 'codex', modelId: 'gpt-remote', currentProviderId: 'openai',
      unifiedAgents: ['claude-code', 'codex', 'pi'], sshCodex, onUnifiedSelect,
      excludeSubscriptionDirect: true, excludeChatBridgedCodex: true,
    });
    return onUnifiedSelect;
  };

  it('Codex 草稿里仍能选 Claude Code 与 Pi，Codex 行只来自远端原生连接', async () => {
    const onUnifiedSelect = renderSsh({ providers: remote, status: 'ready', refresh: vi.fn() });
    // The controller's own Codex routes (OpenAI GPT-5.6, gateway GPT-5.5) are not offered;
    // the Claude subscription stays excluded on SSH hosts as before (#7987).
    const list = within(screen.getByRole('listbox'));
    expect(list.queryByText('GPT-5.6')).toBeNull();
    expect(list.queryByText('Opus 5')).toBeNull();
    for (const [name, selection] of [
      ['GPT-5.5', { engine: 'cc', providerId: 'xd', modelId: 'gpt-5.5' }],
      ['DeepSeek V4', { engine: 'pi', providerId: 'deepseek', modelId: 'deepseek-v4' }],
      ['GPT Remote', { engine: 'codex', providerId: 'openai', modelId: 'gpt-remote' }],
    ] as const) {
      await act(async () => { fireEvent.click(rowFor(name)); });
      expect(onUnifiedSelect).toHaveBeenLastCalledWith(expect.objectContaining(selection));
    }
  });

  // PR #8444: a mixed memory accessor exists but intentionally does not store Codex.
  // Editing a non-selected Codex row must reach the draft, not disappear into a no-op.
  it.each(['effort', 'fast'] as const)('未选中 Codex 行的 %s 配置应用到草稿', async (setting) => {
    const onUnifiedSelect = vi.fn();
    const setEffort = vi.fn();
    const setFast = vi.fn();
    renderPanel({
      vendorKey: 'pi', modelId: 'deepseek-v4', currentProviderId: 'deepseek',
      unifiedAgents: ['claude-code', 'codex', 'pi'],
      sshCodex: { providers: remote, status: 'ready', refresh: vi.fn() }, onUnifiedSelect,
      modelMemory: {
        supportsAgent: agent => agent !== 'codex',
        getEffort: () => undefined, getFast: () => undefined, setEffort, setFast,
      },
    });
    const flyout = await openRowFlyout('GPT Remote');
    await act(async () => {
      if (setting === 'effort') fireEvent.keyDown(flyout.querySelector('[role="slider"]') as HTMLElement, { key: 'ArrowLeft' });
      else toggleFast(flyout);
    });
    expect(onUnifiedSelect).toHaveBeenLastCalledWith(expect.objectContaining({
      engine: 'codex', providerId: 'openai', modelId: 'gpt-remote',
      ...(setting === 'effort' ? { effort: 'low' } : { fast: true }),
    }));
    expect(setEffort).not.toHaveBeenCalled();
    expect(setFast).not.toHaveBeenCalled();
  });

  it.each(['loading', 'error'] as const)('远端 Codex 清单 %s 时其余引擎照常可选，提示只占一行', async (status) => {
    const refresh = vi.fn();
    const onUnifiedSelect = renderSsh({ providers: [], status, refresh });
    expect(within(screen.getByRole('listbox')).queryByText('GPT Remote')).toBeNull();
    if (status === 'loading') {
      expect(screen.getByText('newChat.modelSelector.remoteLoading')).toBeTruthy();
    } else {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /newChat\.modelSelector\.retryRemoteModels/ }));
      });
      expect(refresh).toHaveBeenCalledTimes(1);
    }
    await act(async () => { fireEvent.click(rowFor('DeepSeek V4')); });
    expect(onUnifiedSelect).toHaveBeenLastCalledWith(expect.objectContaining({ engine: 'pi' }));
  });
});

describe('统一面板 · 会话内形态', () => {
  const onCrossEngineSelect = vi.fn();
  const sessionEngineFilter = {
    currentAgent: 'codex' as const,
    runtimeAgent: 'codex' as const,
    onCrossEngineSelect,
  };

  beforeEach(() => {
    onCrossEngineSelect.mockClear();
  });

  it('新任务即使已有草稿引擎和模型也不建立同 Harness 推荐分组', () => {
    renderPanel({ vendorKey: 'codex', currentProviderId: 'xd', modelId: 'gpt-5.5' });
    const list = screen.getByRole('listbox');
    expect(within(list).queryByRole('group', { name: '推荐' })).toBeNull();
    expect(list.querySelector('[data-group-provider="xd"]')).not.toBeNull();
  });

  it('选中的模型行保持整行底色、不加勾，名字保持 500(输入框菜单约定里模型面板的例外)', () => {
    renderPanel({ vendorKey: 'codex', currentProviderId: 'xd', modelId: 'gpt-5.5' });
    const list = screen.getByRole('listbox');
    const selected = list.querySelector<HTMLElement>('[data-model-selected="true"]');
    expect(selected).not.toBeNull();
    expect(selected!.className).toContain('bg-sidebar-item-hover');
    // 滑动高亮已盖住悬停行,静态底色在那一刻让位,两层半透明不叠深。
    expect(selected!.className).toContain('data-[menu-active]:bg-transparent');
    expect(selected!.querySelector('svg.lucide-check')).toBeNull();
    expect(selected!.querySelector('span[title].font-medium')).not.toBeNull();
    const other = Array.from(list.querySelectorAll<HTMLElement>('[data-unified-anchor]')).find(
      (row) => row !== selected,
    );
    expect(other?.className).not.toContain('bg-sidebar-item-hover');
  });

  it('收藏置顶但不选中，推荐当前值优先并移除下方空供应商组', async () => {
    const uid = addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' });
    renderPanel({ actualRoute: true, sessionEngineFilter, currentProviderId: 'xd', modelId: 'gpt-5.5', selectedFavoriteUid: uid });
    await act(async () => {});
    const list = screen.getByRole('listbox');
    const groups = within(list).getAllByRole('group');
    expect(groups[0].getAttribute('aria-label')).toBe('收藏');
    expect(groups[1].getAttribute('aria-label')).toBe('推荐');
    expect(within(groups[1]).getAllByRole('option')[0].textContent).toContain('GPT-5.5');
    expect(groups[0].querySelector('[data-model-selected]')).toBeNull();
    expect(list.querySelectorAll('[data-model-selected="true"]')).toHaveLength(1);
    expect(list.querySelector('[data-group-provider="xd"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Cindy AI' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'GPT' } });
    expect(within(list).getAllByText('GPT-5.5').length).toBeGreaterThan(0);
    expect((document.querySelector('[data-rail-item="all"]') as HTMLElement).getAttribute('aria-pressed')).toBe('true');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Anthropic' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(list).queryByText('GPT-5.5')).toBeNull();
  });

  it('默认展示全部模型，可直接选择其它引擎的模型', async () => {
    renderPanel({ sessionEngineFilter, currentProviderId: 'xd', modelId: 'gpt-5.5' });
    expect((document.querySelector('[data-rail-item="all"]') as HTMLElement).getAttribute('aria-pressed')).toBe('true');
    expect(within(screen.getByRole('listbox')).getByText('GPT-5.5')).toBeTruthy();
    expect(within(screen.getByRole('listbox')).getByText('Opus 5')).toBeTruthy();
    await act(async () => {
      fireEvent.click(rowFor('Opus 5'));
    });
    expect(onCrossEngineSelect).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
      targetAgent: 'claude-code',
    }));
  });

  it('当前引擎没有模型时仍能从默认全部视图选模，外部换引擎后回到全部', () => {
    const props = {
      modelId: 'missing-model',
      effort: 'medium',
      onModelChange: vi.fn(),
      onEffortChange: vi.fn(),
      sessionEngineFilter: { ...sessionEngineFilter, currentAgent: 'pi' as const },
    };
    const { rerender } = renderPanel(props);
    expect(within(screen.getByRole('listbox')).getByText('Opus 5')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^仅 / })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cindy AI' }));
    rerender(React.createElement(ModelSelectorContent, { purpose: 'chat', remoteAgent: undefined, ...props, sessionEngineFilter }));
    expect((document.querySelector('[data-rail-item="all"]') as HTMLElement).getAttribute('aria-pressed')).toBe('true');
    expect(within(screen.getByRole('listbox')).getByText('Opus 5')).toBeTruthy();
  });


  it('全部视图收藏行浮层仍可切 Harness', async () => {
    addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'cc',
      effort: 'medium',
    });
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'claude-code' as const,
        runtimeAgent: 'claude-code' as const,
        onCrossEngineSelect,
      },
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const favoriteRow = within(screen.getAllByRole('group')[0])
      .getByText('GPT-5.5')
      .closest('[data-unified-anchor]') as HTMLElement;
    const flyout = await openFlyoutForRow(favoriteRow);
    expect(flyout.querySelector('[data-engine-capsule="codex"]')).toBeTruthy();
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="codex"]') as HTMLElement);
    });
    expect(listModelFavorites()[0]?.agent).toBe('codex');
  });


  describe('Pi 当前模型',
    () => {
      type ProviderFixture = {
        agents: string[];
        routing: Record<string, object>;
        models: Record<string, unknown[]>;
      };
      const piOpus = {
        id: 'claude-opus-5',
        name: 'Opus 5',
        group: 'anthropic',
        sortOrder: 1,
        contextWindow: 200000,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      };
      let restore: () => void;

      beforeEach(() => {
        const anthropic = providersRef.providers[0] as ProviderFixture;
        const prevAgents = anthropic.agents;
        const prevRouting = anthropic.routing;
        const prevModels = anthropic.models;
        anthropic.agents = ['claude-code', 'pi'];
        anthropic.routing = { ...prevRouting, pi: {} };
        anthropic.models = { ...prevModels, pi: [piOpus] };
        restore = () => {
          anthropic.agents = prevAgents;
          anthropic.routing = prevRouting;
          anthropic.models = prevModels;
        };
      });

      afterEach(() => {
        restore();
      });

      const piSession = {
        currentAgent: 'pi' as const,
        runtimeAgent: 'pi' as const,
        onCrossEngineSelect,
      };

      it('Pi 轨点 Claude 默认模型留在 Pi,不走跨引擎',
        async () => {
          renderPanel({
            sessionEngineFilter: piSession,
            currentProviderId: 'anthropic',
            modelId: 'claude-opus-5',
            vendorKey: 'pi',
          });
          expect(screen.queryByRole('button', { name: /^仅 / })).toBeNull();
          const triple = rowFor('Opus 5').querySelector('[data-unified-triple]');
          expect(triple?.getAttribute('title')).toContain('Pi');
          const flyout = await openRowFlyout('Opus 5');
          expect(flyout.querySelector('[data-engine-capsule="pi"]')).toBeTruthy();
          expect(flyout.querySelector('[data-engine-capsule="cc"]')).toBeTruthy();
          await act(async () => {
            fireEvent.click(rowFor('Opus 5'));
          });
          expect(onCrossEngineSelect).not.toHaveBeenCalled();
        },
      );

      it('切到全部后点 Claude 默认模型才走跨引擎确认',
        async () => {
          renderPanel({
            sessionEngineFilter: piSession,
            currentProviderId: 'xd',
            modelId: 'gpt-5.5',
            vendorKey: 'pi',
          });
          await act(async () => {
            fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
          });
          await act(async () => {
            fireEvent.click(rowFor('Opus 5'));
          });
          expect(onProviderChange).not.toHaveBeenCalled();
          expect(onCrossEngineSelect).toHaveBeenCalledWith(
            expect.objectContaining({
              providerId: 'anthropic',
              modelId: 'claude-opus-5',
              targetAgent: 'claude-code',
            }),
          );
        },
      );
    },
  );

  it('同引擎轨选中行:全局 override 指向别的引擎时仍显示并点选 live 引擎', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'codex');
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'claude-code' as const,
        runtimeAgent: 'claude-code' as const,
        onCrossEngineSelect,
      },
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cindy AI' }));
    const triple = rowFor('GPT-5.5').querySelector('[data-unified-triple]');
    expect(triple?.getAttribute('title')).toContain('Claude');
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.5'));
    });
    // 选中行再点是同引擎重选,绝不能被 leftover override 误判成跨引擎。
    expect(onCrossEngineSelect).not.toHaveBeenCalled();
  });

  // The real picker keeps intrinsic width stable across rail changes (#9403).
  // The browser fixture covers geometry. This unit case guards the cost when
  // a filter displays one catalog but sizing considers both catalogs.
  it('过滤视图保留少量测宽行，不重复挂载模型目录', async () => {
    const { container } = renderPanel({
      sessionEngineFilter,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cindy AI' }));
    const sizer = container.querySelector('[data-width-sizer]');
    expect(sizer).toBeTruthy();
    expect(sizer?.querySelectorAll('[data-unified-triple]').length).toBe(1);
    expect(sizer?.querySelector('button, [tabindex], [role="option"]')).toBeNull();
    expect(sizer?.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByRole('listbox').contains(sizer)).toBe(false);

    // 已经是全量视图 → 不必再量自己一遍。
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    expect(container.querySelector('[data-width-sizer]')).toBeNull();
  });

  it('跨引擎警示行不参与撑宽(w-0 min-w-full)', async () => {
    renderPanel({
      sessionEngineFilter: { ...sessionEngineFilter, pendingTarget: 'claude-code' },
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const warning = screen
      .getByRole('listbox')
      .querySelector('[data-cross-engine-warning]') as HTMLElement;
    // truncate 只管画的时候截断;max-content 布局算的是全文宽度,不压住它整行文案会成为
    // 面板里最宽的内容(Chris 2026-08-19「切到全部又弹开一截」)。
    expect(warning.className).toContain('w-0');
    expect(warning.className).toContain('min-w-full');
  });

  it('「全部」视图未切换 Harness 时不显示有损警示,且能看到跨引擎模型', async () => {
    renderPanel({ sessionEngineFilter, currentProviderId: 'xd', modelId: 'gpt-5.5' });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const list = screen.getByRole('listbox');
    expect(list.querySelector('[data-cross-engine-warning]')).toBeNull();
    expect(within(list).getByText('Opus 5')).toBeTruthy();
  });

  it('已登记跨 Harness 切换时显示有损警示', () => {
    renderPanel({
      sessionEngineFilter: { ...sessionEngineFilter, pendingTarget: 'claude-code' },
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
    });
    expect(
      screen.getByRole('listbox').querySelector('[data-cross-engine-warning]')?.textContent,
    ).toContain('下一条消息将切换引擎并接续对话');
  });

  it('选中跨引擎行走 onCrossEngineSelect,不走普通 onSelect', async () => {
    renderPanel({ sessionEngineFilter, currentProviderId: 'xd', modelId: 'gpt-5.5' });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    await act(async () => {
      fireEvent.click(rowFor('Opus 5'));
    });
    expect(onProviderChange).not.toHaveBeenCalled();
    expect(onCrossEngineSelect).toHaveBeenCalledWith({
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
      targetAgent: 'claude-code',
      effort: 'medium',
      // 行上显示的目标 Fast 显式随事务交出(2026-08-17 review;该条目无 Fast 能力 → false)。
      fast: false,
      // 选的是普通模型行 → 锚点为 null(会话侧据此把上一条收藏锚点清掉)。
      favoriteUid: null,
    });
  });

  it('会话内选中行的引擎胶囊 = 跨引擎切换事务,不预写全局 override', async () => {
    // 2026-08-14:选中行强制按会话引擎显示,只写 override 的话显示纹丝不动(假按钮);
    // 且用户取消切换确认时不该留下任何全局痕迹。同引擎轨不提供 Harness 切换,先切到「全部」。
    renderPanel({ sessionEngineFilter, currentProviderId: 'xd', modelId: 'gpt-5.5' });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const flyout = await openRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    expect(onCrossEngineSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      targetAgent: 'claude-code',
      // 当前行实际为 high，切 Harness 不恢复成 Claude 的默认 medium。
      effort: 'high',
      // 浮层展示的目标配置里的 Fast(cc 那条无 Fast 能力 → false)。
      fast: false,
      // 改的是**模型行**的引擎,与收藏无关 → 显式清锚点(2026-08-17 review K3:三类调用点
      // 的传值语义各不相同,一律显式给,不靠调用方的缺省)。
      favoriteUid: null,
    });
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  });

  it.each(['low', 'high'])('切换同模型 Harness 保留当前 %s 档，不改成目标默认中档', async (effort) => {
    renderPanel({ sessionEngineFilter, currentProviderId: 'xd', modelId: 'gpt-5.5', effort });
    const flyout = await openRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    expect(onCrossEngineSelect).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'xd', modelId: 'gpt-5.5', targetAgent: 'claude-code', effort,
    }));
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  });

  it('切换 Harness 时只因目标能力限制适配当前档位', async () => {
    renderPanel({
      sessionEngineFilter: { ...sessionEngineFilter, currentAgent: 'claude-code', runtimeAgent: 'claude-code' },
      currentProviderId: 'xd', modelId: 'gpt-5.5', effort: 'medium',
    });
    const flyout = await openRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="codex"]') as HTMLElement);
    });
    expect(onCrossEngineSelect).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'xd', modelId: 'gpt-5.5', targetAgent: 'codex', effort: 'low',
    }));
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  });

  it('同引擎行照常走 onSelect(无损直切)', async () => {
    renderPanel({ sessionEngineFilter, currentProviderId: 'anthropic', modelId: 'claude-opus-5' });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.5'));
    });
    expect(onCrossEngineSelect).not.toHaveBeenCalled();
    // codex 那条目录条目的默认档是 high。
    expect(onProviderChange).toHaveBeenCalledWith('xd', 'gpt-5.5', 'high', expect.any(Boolean));
  });

  it('挂着待切换意图时点回真实引擎行:走 onCrossEngineSelect 清意图,不走普通 onSelect', async () => {
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'claude-code',
        runtimeAgent: 'claude-code',
        pendingTarget: 'pi',
        onCrossEngineSelect,
      },
      vendorKey: 'cc',
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    await act(async () => {
      fireEvent.click(rowFor('Opus 5'));
    });
    expect(onProviderChange).not.toHaveBeenCalled();
    expect(onCrossEngineSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'anthropic',
        targetAgent: 'claude-code',
      }),
    );
  });

  it('真实引擎未知且挂着意图:点意图目标行仍走确认事务,不走普通 onSelect', async () => {
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      vendorKey: 'cc',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
    });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.5'));
    });
    expect(onProviderChange).not.toHaveBeenCalled();
    expect(onCrossEngineSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'xd',
        modelId: 'gpt-5.5',
        targetAgent: 'codex',
      }),
    );
  });

  it('真实引擎未知且挂着意图:点另一引擎的模型行同样走确认事务', async () => {
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      vendorKey: 'cc',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    await act(async () => {
      fireEvent.click(rowFor('Opus 5'));
    });
    expect(onProviderChange).not.toHaveBeenCalled();
    expect(onCrossEngineSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'anthropic',
        targetAgent: 'claude-code',
      }),
    );
  });

  it('真实引擎未知且挂着意图:点意图目标收藏仍走确认事务', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'high',
    });
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      vendorKey: 'cc',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'high',
    });
    const favoriteRow = within(screen.getAllByRole('group')[0])
      .getByText('GPT-5.5')
      .closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(favoriteRow);
    });
    expect(onProviderChange).not.toHaveBeenCalled();
    expect(onCrossEngineSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'xd',
        targetAgent: 'codex',
        favoriteUid: uid,
      }),
    );
  });

  it('真实引擎未知且挂着意图:点引擎胶囊仍走切换事务,不直接 return', async () => {
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      vendorKey: 'cc',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const flyout = await openRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    expect(onCrossEngineSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'xd',
        targetAgent: 'claude-code',
        favoriteUid: null,
      }),
    );
  });

  it('挂着待切换意图时点回真实引擎胶囊:仍走切换事务,不直接 return', async () => {
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'claude-code',
        runtimeAgent: 'claude-code',
        pendingTarget: 'codex',
        onCrossEngineSelect,
      },
      vendorKey: 'cc',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const flyout = await openRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    expect(onCrossEngineSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'xd',
        targetAgent: 'claude-code',
        favoriteUid: null,
      }),
    );
  });

  /**
   * 引擎口径分裂 = 跨引擎**待切换意图期**(2026-08-17 review):ChatInput 在意图登记后把
   * `currentAgent` 换成意图目标,而 vendorKey(→ liveAgentKind)仍是旧引擎。面板的
   * live / keep / pinned 必须统一采用 sessionAgent —— 混用会把意图中的目标模型画成旧
   * 引擎:三元组显示旧引擎、浮层摆出旧引擎的档位集合(cc 有 medium),而意图期的深度 /
   * Fast 回调按**目标**引擎(codex 无 medium)校验,用户点的档位被静默回落。
   */
  it('sessionAgent 与 liveAgentKind 分裂(意图期)时以 sessionAgent 为准解析选中行与浮层', async () => {
    const onEffortChange = vi.fn();
    renderPanel({
      sessionEngineFilter,
      // 旧引擎身份:vendorKey 在真切换落地前仍是 cc → liveAgentKind='claude-code'。
      vendorKey: 'cc',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onEffortChange,
    });
    // 选中行在(keepModel 按目标引擎命中)且三元组按目标引擎(Codex)显示。
    const row = rowFor('GPT-5.5');
    expect(row.getAttribute('aria-selected')).toBe('true');
    expect(row.querySelector('[data-unified-triple]')?.getAttribute('title')).toContain('Codex');
    // 浮层档位集合是 codex 那格(low/high):low 右移一格直接到 high,不经过 cc 才有的
    // medium;live 回调收到的就是目标引擎真实支持的档。
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: '自定义' }));
    });
    const flyout = await screen.findByTestId('unified-model-config-flyout');
    await act(async () => {
      fireEvent.keyDown(flyout.querySelector('[role="slider"]') as HTMLElement, {
        key: 'ArrowRight',
      });
    });
    expect(onEffortChange).toHaveBeenCalledWith('high', FROM_PANEL);
  });
});

/**
 * 「恢复推荐」作用在 **live 选中行**上(2026-08-17 review):会话的实时深度 / Fast 与草稿的
 * vendor 配置都**不读记忆表**,只清记忆等于只改了浮层的样子 —— 用户点完仍在用旧引擎 / 旧档
 * 跑,UI 却已经显示成推荐态。这一组锁的就是「真的应用出去」。
 */
describe('统一面板 · 恢复推荐应用到 live 配置', () => {
  async function openFlyoutFor(name: string): Promise<HTMLElement> {
    return openRowFlyout(name);
  }

  it('草稿同引擎恢复推荐:走整行直通且不把推荐档重新写成 override', async () => {
    // 行落在 codex(= 草稿当前引擎,推荐引擎也是 codex),live 深度 low、Fast 开着。
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    const onUnifiedSelect = vi.fn();
    renderPanel({
      vendorKey: 'codex',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      onEffortChange,
      onFastModeChange,
      onUnifiedSelect,
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onFastModeChange).not.toHaveBeenCalled();
    expect(onUnifiedSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'high',
      engine: 'codex',
      fast: false,
      favoriteUid: null,
      resetToRecommended: true,
    });
  });

  it('草稿跨引擎恢复推荐:把删除 override 的语义完整传到草稿层', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const onUnifiedSelect = vi.fn();
    renderPanel({
      vendorKey: 'cc',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onUnifiedSelect,
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(onUnifiedSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'high',
      engine: 'codex',
      fast: false,
      favoriteUid: null,
      resetToRecommended: true,
    });
  });

  it('会话内同引擎:同样走实时回调,不走跨引擎事务', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const onCrossEngineSelect = vi.fn();
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      onEffortChange,
      onFastModeChange,
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(onCrossEngineSelect).not.toHaveBeenCalled();
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    expect(onEffortChange).toHaveBeenCalledWith('high', FROM_PANEL);
    expect(onFastModeChange).toHaveBeenCalledWith(false);
  });

  it('会话内跨引擎:走既有切换事务(带推荐引擎的 wire id 与推荐档)', async () => {
    // 会话在 cc 上跑 xd 的 GPT-5.5,而该行的推荐引擎是 codex → 恢复推荐 = 一次跨引擎切换。
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const onCrossEngineSelect = vi.fn(() => true);
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'claude-code' as const,
        runtimeAgent: 'claude-code' as const,
        onCrossEngineSelect,
      },
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onEffortChange: vi.fn(),
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(onCrossEngineSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      targetAgent: 'codex',
      effort: 'high',
      // 推荐态显式关 Fast:留给事务重解析会读回目标记忆里残留的开(2026-08-17 review)。
      fast: false,
      // 恢复推荐 = 不再跟着任何收藏副本跑 → 清锚点。
      favoriteUid: null,
    });
    // 事务成功 → override 收掉(行回到跟随推荐)。
    await waitFor(() => {
      expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    });
  });

  it('会话内跨引擎被取消:override 不落地,不留半套状态', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const onCrossEngineSelect = vi.fn(() => false);
    const onFastModeChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'claude-code' as const,
        runtimeAgent: 'claude-code' as const,
        onCrossEngineSelect,
      },
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onEffortChange: vi.fn(),
      onFastModeChange,
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(onCrossEngineSelect).toHaveBeenCalledTimes(1);
    // 取消 = 什么都没应用:override 仍在,live 的 Fast 也没被顺手关掉。
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
    expect(onFastModeChange).not.toHaveBeenCalled();
  });

  it('非 live 行不动实时状态(只清记忆,回归保护)', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    // 选中的是 Opus 5,GPT-5.5 那一行不是 live 行。
    renderPanel({
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
      onEffortChange,
      onFastModeChange,
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onFastModeChange).not.toHaveBeenCalled();
  });
});

/**
 * 删除**当前选中的**收藏(2026-08-17 review):收藏是一份配置副本,选中它 = 草稿 / 会话
 * 正按那份副本(自定义引擎 / 深度 / Fast)在跑。只删记录的话,视觉上选中态回落到模型行,
 * 正在跑的那一份配置却纹丝不动 —— 与「恢复推荐只清记忆」是同一个病。
 * 这一组锁的是「先把该模型的默认配置真的应用出去,再删记录」,以及跨引擎被拒时收藏不丢。
 */
describe('统一面板 · 删除选中的收藏回落到模型默认', () => {
  /** 收藏区恒置顶(buildUnifiedListSections),第一个 group 就是它。 */
  function favoriteStar(): HTMLElement {
    return within(screen.getAllByRole('group')[0]).getByRole('button', { name: '取消收藏' });
  }

  it('删的不是当前选中锚点:行为不变,只删记录', async () => {
    addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'cc', effort: 'low' });
    const onUnifiedSelect = vi.fn();
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    // 选中的是 Opus 5,那条收藏不是当前锚点 → 删它不影响「正在跑什么」。
    renderPanel({
      onUnifiedSelect,
      onEffortChange,
      onFastModeChange,
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
    });
    await act(async () => {
      fireEvent.click(favoriteStar());
    });
    expect(listModelFavorites()).toHaveLength(0);
    expect(onUnifiedSelect).not.toHaveBeenCalled();
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onFastModeChange).not.toHaveBeenCalled();
  });

  it('草稿选中的收藏:默认配置经既有选中链路写回草稿(favoriteUid 置空),记录同时删除', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'cc',
      effort: 'low',
    });
    const onUnifiedSelect = vi.fn();
    renderPanel({
      onUnifiedSelect,
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'cc',
      // 选中的收藏 = 草稿正在跑它的副本:live 深度/Fast 必须与**解析后的副本**一致。
      // cc 那条没有 Fast 能力,副本 Fast 恒为关 —— 不能拿收藏条目里的 fast:true 去对。
      effort: 'low',
      fastMode: false,
    });
    await act(async () => {
      fireEvent.click(favoriteStar());
    });
    // 默认 = 推荐引擎(gpt 家族主场 codex)+ 目录默认档 high + 无 Fast;锚点必须一起清掉,
    // 否则草稿还指着一个已经不存在的 uid。
    expect(onUnifiedSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      engine: 'codex',
      effort: 'high',
      fast: false,
      favoriteUid: null,
      resetToRecommended: true,
    });
    expect(listModelFavorites()).toHaveLength(0);
  });

  it('选中收藏后 live 配置已改:删收藏只删记录,不把后来的选择覆盖成旧收藏默认', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'high',
      fast: true,
    });
    const onUnifiedSelect = vi.fn();
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    renderPanel({
      onUnifiedSelect,
      onEffortChange,
      onFastModeChange,
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      // 正在跑的是 Claude + low,和这条 Codex 收藏对不上。
      vendorKey: 'cc',
      effort: 'low',
    });
    await act(async () => {
      fireEvent.click(favoriteStar());
    });
    expect(listModelFavorites()).toHaveLength(0);
    expect(onUnifiedSelect).not.toHaveBeenCalled();
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onFastModeChange).not.toHaveBeenCalled();
  });

  it('选中收藏后只改了思维档:删收藏只删记录,不覆盖当前思维', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onUnifiedSelect = vi.fn();
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    renderPanel({
      onUnifiedSelect,
      onEffortChange,
      onFastModeChange,
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'codex',
      // composer / 其它入口把思维改到 high,uid 还在。
      effort: 'high',
    });
    await act(async () => {
      fireEvent.click(favoriteStar());
    });
    expect(listModelFavorites()).toHaveLength(0);
    expect(onUnifiedSelect).not.toHaveBeenCalled();
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onFastModeChange).not.toHaveBeenCalled();
  });

  it('选中收藏后只改了 Fast:删收藏只删记录,不覆盖当前 Fast', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onUnifiedSelect = vi.fn();
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    renderPanel({
      onUnifiedSelect,
      onEffortChange,
      onFastModeChange,
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'codex',
      effort: 'low',
      fastMode: true,
    });
    await act(async () => {
      fireEvent.click(favoriteStar());
    });
    expect(listModelFavorites()).toHaveLength(0);
    expect(onUnifiedSelect).not.toHaveBeenCalled();
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onFastModeChange).not.toHaveBeenCalled();
  });

  it('挂着待切换意图时删除回落到真实引擎的收藏:走切换事务清意图', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'cc',
      effort: 'medium',
    });
    const onCrossEngineSelect = vi.fn(() => true);
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'claude-code' as const,
        runtimeAgent: 'codex' as const,
        pendingTarget: 'claude-code' as const,
        onCrossEngineSelect,
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'codex',
      effort: 'medium',
      onEffortChange,
      onFastModeChange,
    });
    await act(async () => {
      fireEvent.click(favoriteStar());
    });
    // 默认回落 gpt 家族主场 Codex = 正在跑的引擎,但面板正挂着切到 Claude 的意图:
    // 必须走 same-engine 切换事务清意图,不能只复位深度 / Fast。
    expect(onCrossEngineSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      targetAgent: 'codex',
      effort: 'high',
      fast: false,
      favoriteUid: null,
    });
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onFastModeChange).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(listModelFavorites()).toHaveLength(0);
    });
  });

  it('真实引擎未知时删除选中收藏:走切换事务,不走同引擎 live 回落', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
      fast: true,
    });
    const onCrossEngineSelect = vi.fn(() => true);
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      onEffortChange,
      onFastModeChange,
    });
    await act(async () => {
      fireEvent.click(favoriteStar());
    });
    expect(onCrossEngineSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'xd',
        targetAgent: 'codex',
        favoriteUid: null,
      }),
    );
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onFastModeChange).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(listModelFavorites()).toHaveLength(0);
    });
  });

  it('会话内同引擎:深度 / Fast 经实时回调复位,记录同时删除', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
      fast: true,
    });
    const onCrossEngineSelect = vi.fn();
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      onEffortChange,
      onFastModeChange,
    });
    await act(async () => {
      fireEvent.click(favoriteStar());
    });
    // 默认引擎(codex)== 会话引擎 → 无损,不该弹跨引擎确认。
    expect(onCrossEngineSelect).not.toHaveBeenCalled();
    expect(onEffortChange).toHaveBeenCalledWith('high', FROM_PANEL);
    expect(onFastModeChange).toHaveBeenCalledWith(false);
    expect(listModelFavorites()).toHaveLength(0);
  });

  it('会话内跨引擎:走既有切换事务,事务真成功才删收藏', async () => {
    const uid = addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'cc' });
    const onCrossEngineSelect = vi.fn(() => true);
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'claude-code' as const,
        runtimeAgent: 'claude-code' as const,
        onCrossEngineSelect,
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      onEffortChange: vi.fn(),
    });
    await act(async () => {
      fireEvent.click(favoriteStar());
    });
    // gpt 家族主场 codex ≠ 会话的 claude-code → 回落默认 = 一次跨引擎切换。
    expect(onCrossEngineSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      targetAgent: 'codex',
      effort: 'high',
      // 回落默认配置 = 显式无 Fast(与恢复推荐同族)。
      fast: false,
      // 这条收藏马上就没了 → 清锚点(留着会让面板在一条已删的收藏上打勾)。
      favoriteUid: null,
    });
    await waitFor(() => {
      expect(listModelFavorites()).toHaveLength(0);
    });
  });

  it('会话内跨引擎被拒:收藏原样保留,配置一点不动', async () => {
    const uid = addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'cc' });
    const onCrossEngineSelect = vi.fn(() => false);
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'claude-code' as const,
        runtimeAgent: 'claude-code' as const,
        onCrossEngineSelect,
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      onEffortChange,
      onFastModeChange,
    });
    await act(async () => {
      fireEvent.click(favoriteStar());
    });
    expect(onCrossEngineSelect).toHaveBeenCalledTimes(1);
    // 取消 / 失败 = 一点都没应用:收藏是用户手存的东西,不可逆,绝不能先删再切。
    expect(listModelFavorites()).toHaveLength(1);
    expect(listModelFavorites()[0]?.uid).toBe(uid);
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onFastModeChange).not.toHaveBeenCalled();
  });
});

/**
 * 「先实时写入成功,后清存储」(2026-08-17 review 第三轮 G2)。恢复推荐 / 删选中收藏的
 * **同引擎**路径此前是先同步清存储、再 fire-and-forget 甩出两个 live 回调:远程 setEffort /
 * setFastMode 或本地持久化一失败,override / 记忆 / 收藏已经没了且不回滚 —— 面板显示推荐态,
 * 任务还在旧配置上跑。跨引擎那条早就是「事务真成功才收尾」,这一组把同引擎路径拉齐。
 */
describe('统一面板 · 同引擎实时写入成功才清存储', () => {
  const sameEngineSession = () => ({
    currentAgent: 'codex' as const,
    runtimeAgent: 'codex' as const,
    onCrossEngineSelect: vi.fn(),
  });

  async function openFlyoutFor(name: string): Promise<HTMLElement> {
    return openRowFlyout(name);
  }
  function favoriteStar(): HTMLElement {
    return within(screen.getAllByRole('group')[0]).getByRole('button', { name: '取消收藏' });
  }

  it('恢复推荐:深度写入失败 → override 保留,Fast 也不顺手关掉', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const onEffortChange = vi.fn(() => false);
    const onFastModeChange = vi.fn();
    renderPanel({
      sessionEngineFilter: sameEngineSession(),
      vendorKey: 'codex',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      onEffortChange,
      onFastModeChange,
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(onEffortChange).toHaveBeenCalledWith('high', FROM_PANEL);
    // 深度没写成 → 整件事放弃:不该留下用户从没选过的「旧档 + 无 Fast」。
    expect(onFastModeChange).not.toHaveBeenCalled();
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
  });

  it('恢复推荐:Fast 写入失败 → override 同样保留', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const onFastModeChange = vi.fn(async () => false);
    renderPanel({
      sessionEngineFilter: sameEngineSession(),
      vendorKey: 'codex',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      onEffortChange: vi.fn(),
      onFastModeChange,
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(onFastModeChange).toHaveBeenCalledWith(false);
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
  });

  it('恢复推荐:两笔都成功才清 override(成功路径回归)', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    renderPanel({
      sessionEngineFilter: sameEngineSession(),
      vendorKey: 'codex',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      onEffortChange: vi.fn(async () => true),
      onFastModeChange: vi.fn(async () => true),
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    await waitFor(() => {
      expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    });
  });

  it('删除选中收藏(会话同引擎):实时写入失败 → 收藏原样保留', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
      fast: true,
    });
    const onEffortChange = vi.fn(() => false);
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect: vi.fn(),
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      onEffortChange,
      onFastModeChange: vi.fn(),
    });
    await act(async () => {
      fireEvent.click(favoriteStar());
    });
    expect(onEffortChange).toHaveBeenCalledWith('high', FROM_PANEL);
    // 收藏是用户手存的东西,不可逆:回落配置没落成就绝不能把记录删了。
    expect(listModelFavorites()).toHaveLength(1);
    expect(listModelFavorites()[0]?.uid).toBe(uid);
  });
});

/**
 * 两笔实时写入的**原子性**(2026-08-17 review 第五轮 M1)。恢复推荐 / 删选中收藏的同引擎路径
 * 要连写深度与 Fast:此前第二笔失败只是返回 false 走「不清存储」,可第一笔已经落到正在跑的
 * 那一份上 —— 任务当场变成「推荐深度 + 旧 Fast」这个用户从没选过的组合,与保留下来的
 * override / 收藏再度分离。现在第二笔失败要把第一笔按进入前的实时值写回去。
 */
describe('统一面板 · 两笔实时写入要么都落要么回滚', () => {
  const sameEngineSession = () => ({
    currentAgent: 'codex' as const,
    runtimeAgent: 'codex' as const,
    onCrossEngineSelect: vi.fn(),
  });

  async function openFlyoutFor(name: string): Promise<HTMLElement> {
    return openRowFlyout(name);
  }

  it('恢复推荐:Fast 写入失败 → 已落下的深度被写回原值,存储照旧不清', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn(async () => false);
    renderPanel({
      sessionEngineFilter: sameEngineSession(),
      vendorKey: 'codex',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      onEffortChange,
      onFastModeChange,
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    // 第一笔写推荐档 high,第二笔关 Fast 失败 → 第一笔按进入前的实时深度 low 回滚。
    expect(onEffortChange.mock.calls).toEqual([['high', FROM_PANEL], ['low', FROM_PANEL]]);
    expect(onFastModeChange).toHaveBeenCalledWith(false);
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
  });

  it('回滚本身也失败:两侧都脏,但存储仍然不清(行为明确,用户重试整段)', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    let effortCalls = 0;
    const onEffortChange = vi.fn(() => {
      effortCalls += 1;
      // 第一笔成功、回滚那一笔失败(隧道断了 / 本地持久化失败)。
      return effortCalls === 1 ? undefined : false;
    });
    renderPanel({
      sessionEngineFilter: sameEngineSession(),
      vendorKey: 'codex',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      onEffortChange,
      onFastModeChange: vi.fn(() => false),
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(onEffortChange.mock.calls).toEqual([['high', FROM_PANEL], ['low', FROM_PANEL]]);
    // 回滚失败不改变结论:这次「恢复推荐」没成功,override / 记忆一律原样留着。
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
  });

  it('两笔都成功不触发回滚(成功路径回归)', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const onEffortChange = vi.fn(async () => true);
    renderPanel({
      sessionEngineFilter: sameEngineSession(),
      vendorKey: 'codex',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: true,
      onEffortChange,
      onFastModeChange: vi.fn(async () => true),
    });
    const flyout = await openFlyoutFor('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    await waitFor(() => {
      expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    });
    expect(onEffortChange.mock.calls).toEqual([['high', FROM_PANEL]]);
  });
});

/**
 * 在**同模型的普通模型行**上改实时配置要清掉收藏锚点(2026-08-17 review 第五轮 M2)。
 * isLiveRow 只比 (来源, 模型, 引擎),选中一条收藏时同模型的模型行同样判成 live 行:用户在
 * 那一行的浮层里改深度 / Fast,写的是正在跑的那一份,而锚点校验不看深度 / Fast —— 收藏行
 * 继续打勾、配置却已经不是它了,之后删这条收藏还会被误判成「删的是正在用的那一份」。
 */
describe('统一面板 · 改模型行的实时配置后收藏不再选中', () => {
  /** 同一个模型同时有收藏行与模型行时,`rowFor` 会撞两条 —— 这里只取非收藏区的那一条。 */
  function modelRowFor(name: string): HTMLElement {
    for (const group of screen.getAllByRole('group').slice(1)) {
      const hit = within(group).queryByText(name);
      if (hit) return hit.closest('[data-unified-anchor]') as HTMLElement;
    }
    throw new Error(`model row not found: ${name}`);
  }
  async function openModelRowFlyout(name: string): Promise<HTMLElement> {
    await act(async () => {
      fireEvent.click(within(modelRowFor(name)).getByRole('button', { name: '自定义' }));
    });
    return await screen.findByTestId('unified-model-config-flyout');
  }

  it('草稿:改模型行深度 → 经既有直通链路把 favoriteUid 置空(面板不收起)', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onUnifiedSelect = vi.fn();
    const onEffortChange = vi.fn();
    renderPanel({
      onUnifiedSelect,
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'codex',
      effort: 'low',
      onEffortChange,
    });
    const flyout = await openModelRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.keyDown(flyout.querySelector('[role="slider"]') as HTMLElement, {
        key: 'ArrowRight',
      });
    });
    expect(onEffortChange).toHaveBeenCalledWith('high', FROM_PANEL);
    await waitFor(() => {
      expect(onUnifiedSelect).toHaveBeenCalledWith({
        providerId: 'xd',
        modelId: 'gpt-5.5',
        effort: 'high',
        engine: 'codex',
        fast: false,
        favoriteUid: null,
      });
    });
    // 这不是一次行选择:收藏本身一个字不动,浮层与列表都还在。
    expect(listModelFavorites()[0]?.effort).toBe('low');
    expect(screen.queryByTestId('unified-model-config-flyout')).not.toBeNull();
  });

  it('会话:改模型行 Fast → 回传空锚点', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onFastModeChange = vi.fn();
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect: vi.fn(),
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onEffortChange: vi.fn(),
      onFastModeChange,
      onSessionFavoriteAnchorChange,
    });
    const flyout = await openModelRowFlyout('GPT-5.5');
    await act(async () => {
      toggleFast(flyout);
    });
    expect(onFastModeChange).toHaveBeenCalledWith(true);
    await waitFor(() => {
      expect(onSessionFavoriteAnchorChange).toHaveBeenCalledWith(null);
    });
    expect(listModelFavorites()[0]?.fast).toBeUndefined();
  });

  it('实时写入失败 → 锚点原样保留(没改成配置就没有分家)', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect: vi.fn(),
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onEffortChange: vi.fn(() => false),
      onSessionFavoriteAnchorChange,
    });
    const flyout = await openModelRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.keyDown(flyout.querySelector('[role="slider"]') as HTMLElement, {
        key: 'ArrowRight',
      });
    });
    expect(onSessionFavoriteAnchorChange).not.toHaveBeenCalled();
  });

  it('收藏行自己的编辑不清锚(回归保护:那是「编辑选中的这一条」)', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect: vi.fn(),
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onEffortChange: vi.fn(),
      onSessionFavoriteAnchorChange,
    });
    const favoriteRow = within(screen.getAllByRole('group')[0])
      .getByText('GPT-5.5')
      .closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(within(favoriteRow).getByRole('button', { name: '自定义' }));
    });
    const flyout = await screen.findByTestId('unified-model-config-flyout');
    await act(async () => {
      fireEvent.keyDown(flyout.querySelector('[role="slider"]') as HTMLElement, {
        key: 'ArrowRight',
      });
    });
    await waitFor(() => {
      expect(listModelFavorites()[0]?.effort).toBe('high');
    });
    expect(onSessionFavoriteAnchorChange).not.toHaveBeenCalled();
  });
});

/**
 * 会话内选中「同来源 + 同模型 + 同引擎、只有深度 / Fast 不同」的收藏(2026-08-17 review
 * 第五轮 M3),以及**锚点只在选择真的应用之后才记**(M4)。前者此前被按 (来源, 模型) 判重的
 * handleRowSelect 当成「点了当前行」直接收起 —— 界面勾上收藏,任务还是旧配置;后者此前把
 * 异步选择的结果丢掉,取消 / 失败时面板照样勾上新收藏。
 */
describe('统一面板 · 会话内选中收藏要真正应用', () => {
  function favoriteRowFor(name: string): HTMLElement {
    return within(screen.getAllByRole('group')[0])
      .getByText(name)
      .closest('[data-unified-anchor]') as HTMLElement;
  }

  it('同模型不同配置的收藏:深度 / Fast 经实时回调应用,锚点随后记下', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'high',
      fast: true,
    });
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect: vi.fn(),
      },
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: false,
      onEffortChange,
      onFastModeChange,
      onSessionFavoriteAnchorChange,
    });
    await act(async () => {
      fireEvent.click(favoriteRowFor('GPT-5.5'));
    });
    // 模型这一维无事可做 → 不走单引擎选择链路,差的两格按实时通道写下去。
    expect(onProviderChange).not.toHaveBeenCalled();
    expect(onEffortChange).toHaveBeenCalledWith('high');
    expect(onFastModeChange).toHaveBeenCalledWith(true);
    await waitFor(() => {
      expect(onSessionFavoriteAnchorChange).toHaveBeenCalledWith({
        uid,
        wireModelId: 'gpt-5.5',
        engine: 'codex',
        providerId: 'xd',
      });
    });
  });

  it('同模型不同配置的收藏:实时写入失败 → 不记锚点', async () => {
    addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'high',
      fast: true,
    });
    const onFastModeChange = vi.fn(() => false);
    const onEffortChange = vi.fn();
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect: vi.fn(),
      },
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      fastMode: false,
      onEffortChange,
      onFastModeChange,
      onSessionFavoriteAnchorChange,
    });
    await act(async () => {
      fireEvent.click(favoriteRowFor('GPT-5.5'));
    });
    // Fast 那笔没落 → 深度回滚回 low,锚点一个字不记。
    expect(onEffortChange.mock.calls).toEqual([['high'], ['low']]);
    expect(onSessionFavoriteAnchorChange).not.toHaveBeenCalled();
  });

  it('换模型的选择被拒(取消 / 写穿失败)→ 不记锚点', async () => {
    addModelFavorite({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'codex' });
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect: vi.fn(),
      },
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onProviderChange: vi.fn(async () => false),
      onSessionFavoriteAnchorChange,
    });
    await act(async () => {
      fireEvent.click(favoriteRowFor('GPT-5.6'));
    });
    await waitFor(() => {
      expect(onSessionFavoriteAnchorChange).not.toHaveBeenCalled();
    });
  });

  it('换模型的选择成功 → 记下这条收藏的锚点', async () => {
    const uid = addModelFavorite({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'codex' });
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect: vi.fn(),
      },
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onProviderChange: vi.fn(async () => true),
      onSessionFavoriteAnchorChange,
    });
    await act(async () => {
      fireEvent.click(favoriteRowFor('GPT-5.6'));
    });
    await waitFor(() => {
      expect(onSessionFavoriteAnchorChange).toHaveBeenCalledWith({
        uid,
        wireModelId: 'gpt-5.6',
        engine: 'codex',
        providerId: 'openai',
      });
    });
  });
});

/**
 * 编辑**当前选中的**收藏要同步 live(2026-08-17 review 第三轮 G3)。此前收藏行的深度 / Fast
 * 只更新收藏 store 就返回:行上显示新档、锚点仍打勾,实际提交却还是旧配置。
 */
describe('统一面板 · 编辑选中的收藏同步到 live', () => {
  async function openFavoriteFlyout(): Promise<HTMLElement> {
    const favoritesGroup = screen.getAllByRole('group')[0];
    const row = within(favoritesGroup)
      .getByText('GPT-5.5')
      .closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: '自定义' }));
    });
    return await screen.findByTestId('unified-model-config-flyout');
  }

  it('草稿选中的收藏改深度:live 回调收到新档,收藏副本同步更新', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onEffortChange = vi.fn();
    renderPanel({
      onUnifiedSelect: vi.fn(),
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'codex',
      effort: 'low',
      onEffortChange,
    });
    const flyout = await openFavoriteFlyout();
    await act(async () => {
      fireEvent.keyDown(flyout.querySelector('[role="slider"]') as HTMLElement, {
        key: 'ArrowRight',
      });
    });
    expect(onEffortChange).toHaveBeenCalledWith('high', FROM_PANEL);
    await waitFor(() => {
      expect(listModelFavorites()[0]?.effort).toBe('high');
    });
  });

  it('选中收藏已不是 live 配置:改深度只更新收藏记录,不写回正在跑的配置', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onEffortChange = vi.fn();
    const onUnifiedSelect = vi.fn();
    renderPanel({
      onUnifiedSelect,
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'cc',
      effort: 'medium',
      onEffortChange,
    });
    const flyout = await openFavoriteFlyout();
    await act(async () => {
      fireEvent.keyDown(flyout.querySelector('[role="slider"]') as HTMLElement, {
        key: 'ArrowRight',
      });
    });
    await waitFor(() => {
      expect(listModelFavorites()[0]?.effort).toBe('high');
    });
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onUnifiedSelect).not.toHaveBeenCalled();
  });

  it('选中收藏后只改了思维档:编辑深度只更新收藏记录,不写回正在跑的配置', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onEffortChange = vi.fn();
    const onUnifiedSelect = vi.fn();
    renderPanel({
      onUnifiedSelect,
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'codex',
      effort: 'high',
      onEffortChange,
    });
    const flyout = await openFavoriteFlyout();
    await act(async () => {
      fireEvent.keyDown(flyout.querySelector('[role="slider"]') as HTMLElement, {
        key: 'ArrowRight',
      });
    });
    await waitFor(() => {
      expect(listModelFavorites()[0]?.effort).toBe('high');
    });
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onUnifiedSelect).not.toHaveBeenCalled();
  });

  it('选中收藏后只改了 Fast:编辑 Fast 只更新收藏记录,不写回正在跑的配置', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onFastModeChange = vi.fn();
    const onEffortChange = vi.fn();
    const onUnifiedSelect = vi.fn();
    renderPanel({
      onUnifiedSelect,
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'codex',
      effort: 'low',
      fastMode: true,
      onEffortChange,
      onFastModeChange,
    });
    const flyout = await openFavoriteFlyout();
    await act(async () => {
      toggleFast(flyout);
    });
    await waitFor(() => {
      expect(listModelFavorites()[0]?.fast).toBe(true);
    });
    expect(onFastModeChange).not.toHaveBeenCalled();
    expect(onUnifiedSelect).not.toHaveBeenCalled();
  });

  it('草稿选中的收藏改 Fast:live 回调收到新值,收藏副本同步更新', async () => {
    const uid = addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' });
    const onFastModeChange = vi.fn();
    renderPanel({
      onUnifiedSelect: vi.fn(),
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'codex',
      // 副本无显式档 → 解析成 codex 目录默认 high;live 深度须与之一致,锚点才成立
      // (2026-08-19 review P2 的完整配置校验)。
      effort: 'high',
      onEffortChange: vi.fn(),
      onFastModeChange,
    });
    const flyout = await openFavoriteFlyout();
    await act(async () => {
      toggleFast(flyout);
    });
    expect(onFastModeChange).toHaveBeenCalledWith(true);
    await waitFor(() => {
      expect(listModelFavorites()[0]?.fast).toBe(true);
    });
  });

  it('live 写入失败 → 收藏副本不留半套(这次编辑不落)', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onEffortChange = vi.fn(() => false);
    renderPanel({
      onUnifiedSelect: vi.fn(),
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'codex',
      effort: 'low',
      onEffortChange,
    });
    const flyout = await openFavoriteFlyout();
    await act(async () => {
      fireEvent.keyDown(flyout.querySelector('[role="slider"]') as HTMLElement, {
        key: 'ArrowRight',
      });
    });
    expect(onEffortChange).toHaveBeenCalledWith('high', FROM_PANEL);
    expect(listModelFavorites()[0]?.effort).toBe('low');
  });

  it('非选中的收藏只改副本,不动正在跑的那一份(回归保护)', async () => {
    addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex', effort: 'low' });
    const onEffortChange = vi.fn();
    // 选中的是 Opus 5,那条收藏不是当前锚点。
    renderPanel({
      onUnifiedSelect: vi.fn(),
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
      onEffortChange,
    });
    const flyout = await openFavoriteFlyout();
    await act(async () => {
      fireEvent.keyDown(flyout.querySelector('[role="slider"]') as HTMLElement, {
        key: 'ArrowRight',
      });
    });
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(listModelFavorites()[0]?.effort).toBe('high');
  });

  /**
   * **引擎**编辑并进同一结构(2026-08-17 review H2)。此前收藏行的引擎胶囊只
   * `updateModelFavorite` 就返回:收藏行当场显示新引擎,草稿 vendor 纹丝不动、会话也没执行
   * 跨引擎切换 —— 与深度 / Fast 是同一个病的第三个入口。
   */
  it('草稿选中的收藏改引擎:整份副本按新引擎写回草稿(锚点保持),副本同步更新', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onUnifiedSelect = vi.fn();
    renderPanel({
      onUnifiedSelect,
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'codex',
      effort: 'low',
      onEffortChange: vi.fn(),
    });
    const flyout = await openFavoriteFlyout();
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    // 草稿换引擎无损:整份副本(新引擎 + 该引擎仍支持的旧档 low + 无 Fast)按既有选中链路
    // 写回草稿;favoriteUid **保持** —— 编辑不改变「选中的是这一条收藏」。
    expect(onUnifiedSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      engine: 'cc',
      effort: 'low',
      fast: false,
      favoriteUid: uid,
    });
    await waitFor(() => {
      expect(listModelFavorites()[0]?.agent).toBe('cc');
    });
  });

  it('会话内选中的收藏改引擎:走跨引擎切换事务,事务真成功才落副本', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onCrossEngineSelect = vi.fn(() => true);
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onEffortChange: vi.fn(),
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const flyout = await openFavoriteFlyout();
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    // ★ 锚点随事务一起交出去(2026-08-17 review K3):配置切到新引擎了,选中的**还是这一条
    // 收藏**。缺了它,会话侧把缺省当 null,事务成功后锚点被清掉 —— 面板退回选中模型行,
    // 之后再删这条仍在用的收藏就走不到「先回落默认配置」那条路。
    expect(onCrossEngineSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      targetAgent: 'claude-code',
      effort: 'low',
      // 编辑后副本按目标引擎解析的 Fast(cc 那条无 Fast 能力 → false)。
      fast: false,
      favoriteUid: uid,
    });
    await waitFor(() => {
      expect(listModelFavorites()[0]?.agent).toBe('cc');
    });
  });

  it('会话内改引擎被取消:副本不动,这次编辑一点不落', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onCrossEngineSelect = vi.fn(() => false);
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onEffortChange: vi.fn(),
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const flyout = await openFavoriteFlyout();
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    expect(onCrossEngineSelect).toHaveBeenCalledTimes(1);
    expect(listModelFavorites()[0]?.agent).toBe('codex');
  });

  it('非选中的收藏改引擎:只改副本,不动正在跑的那一份(回归保护)', async () => {
    addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex', effort: 'low' });
    const onUnifiedSelect = vi.fn();
    const onCrossEngineSelect = vi.fn();
    // 选中的是 Opus 5,那条收藏不是当前锚点。
    renderPanel({
      onUnifiedSelect,
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
      onEffortChange: vi.fn(),
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const flyout = await openFavoriteFlyout();
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    expect(listModelFavorites()[0]?.agent).toBe('cc');
    expect(onUnifiedSelect).not.toHaveBeenCalled();
    expect(onCrossEngineSelect).not.toHaveBeenCalled();
    // 收藏行的引擎编辑绝不写模型默认的 override(那是 modelEnginePrefs 的事)。
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
  });
});

/**
 * 「恢复推荐」写进记忆表的是**删除**,不是这一版目录默认的快照(2026-08-17 review H3)。
 * 记忆表是 override 表:表里没有该键 ⇒ 跟随当前版本的目录默认。写快照会把用户钉死在旧默认上,
 * 与同一个动作里 `clearModelEngineOverride` 的语义(删 key = 随版本跟随新推荐)自相矛盾。
 */
describe('统一面板 · 恢复推荐删记忆键', () => {
  /** 带删除入口的最小记忆实现(本地 providerModelMemory 的形状)。 */
  function makeMemory(seed?: { effort?: Record<string, string>; fast?: Record<string, FastMode> }) {
    const keyOf = (agent: string, providerId: string, modelId: string) =>
      `${agent}|${providerId}|${modelId}`;
    const effort = new Map<string, string>(Object.entries(seed?.effort ?? {}));
    const fast = new Map<string, FastMode>(Object.entries(seed?.fast ?? {}));
    return {
      effort,
      fast,
      keyOf,
      accessors: {
        getEffort: (a: string, p: string, m: string) => effort.get(keyOf(a, p, m)),
        setEffort: (a: string, p: string, m: string, e: string) => {
          effort.set(keyOf(a, p, m), e);
        },
        getFast: (a: string, p: string, m: string) => fast.get(keyOf(a, p, m)),
        setFast: (a: string, p: string, m: string, v: FastMode) => {
          fast.set(keyOf(a, p, m), v);
        },
        clearEffort: (a: string, p: string, m: string) => {
          effort.delete(keyOf(a, p, m));
        },
        clearFast: (a: string, p: string, m: string) => {
          fast.delete(keyOf(a, p, m));
        },
      },
    };
  }

  it('恢复推荐后记忆槽里没有该键(不是写了一份「等于当前默认」的快照)', async () => {
    setModelEngineOverride('openai', 'gpt-5.6', 'cc');
    const memory = makeMemory({
      effort: {
        'claude-code|openai|chatgpt/gpt-5.6': 'low',
        'codex|openai|gpt-5.6': 'low',
        'pi|openrouter|other-model': 'medium',
      },
      fast: {
        'claude-code|openai|chatgpt/gpt-5.6': true,
        'codex|openai|gpt-5.6': true,
        'pi|openrouter|other-model': true,
      },
    });
    // 选中的是 Opus 5 → GPT-5.6 那一行不是 live 行,只走持久化那一半。
    renderPanel({
      modelMemory: memory.accessors,
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
    });
    const flyout = await openRowFlyout('GPT-5.6');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(getModelEngineOverride('openai', 'gpt-5.6')).toBeUndefined();
    // 当前 Claude Code bridge 与推荐 Codex root 的 wire ID 不同，两格都必须删除。
    for (const key of [
      'claude-code|openai|chatgpt/gpt-5.6',
      'codex|openai|gpt-5.6',
    ]) {
      expect(memory.effort.has(key)).toBe(false);
      expect(memory.fast.has(key)).toBe(false);
    }
    expect(memory.effort.get('pi|openrouter|other-model')).toBe('medium');
    expect(memory.fast.get('pi|openrouter|other-model')).toBe(true);
  });

  it('恢复推荐之后目录默认档变了 → 行展示跟随新默认(不被旧值钉死)', async () => {
    const memory = makeMemory({ effort: { 'codex|xd|gpt-5.5': 'low' } });
    const first = renderPanel({
      modelMemory: memory.accessors,
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
    });
    // 恢复推荐前:行显示用户记忆里的 low。
    expect(rowFor('GPT-5.5').querySelector('[data-unified-triple]')?.textContent).toContain('低');
    const flyout = await openRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    first.unmount();
    // 重开面板(夹具里的记忆是纯 Map,不发变更通知,重挂载才重读)—— 回到目录默认 high。
    const second = renderPanel({
      modelMemory: memory.accessors,
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
    });
    expect(rowFor('GPT-5.5').querySelector('[data-unified-triple]')?.textContent).toContain('高');
    second.unmount();

    // 服务端把 codex 那条的推荐档改成 low —— 记忆表里没有该键,所以行必须跟着变。
    // (旧做法把 'high' 快照写进了记忆槽,这里就会仍然显示「高」。)
    const codexModels = (
      providersRef.providers[2] as { models: { codex: { defaultEffort: string }[] } }
    ).models.codex;
    const restore = codexModels[0].defaultEffort;
    codexModels[0].defaultEffort = 'low';
    try {
      renderPanel({
        modelMemory: memory.accessors,
        currentProviderId: 'anthropic',
        modelId: 'claude-opus-5',
      });
      expect(rowFor('GPT-5.5').querySelector('[data-unified-triple]')?.textContent).toContain('低');
    } finally {
      codexModels[0].defaultEffort = restore;
    }
  });

  it('注入方没有删除入口(device-link 镜像)→ 退回既有快照写法,行为不变', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const setEffort = vi.fn();
    const setFast = vi.fn();
    renderPanel({
      modelMemory: {
        getEffort: () => undefined,
        setEffort,
        getFast: () => undefined,
        setFast,
      },
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
    });
    const flyout = await openRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(setEffort).toHaveBeenCalledWith('claude-code', 'xd', 'gpt-5.5', 'medium');
    expect(setEffort).toHaveBeenCalledWith('codex', 'xd', 'gpt-5.5', 'high');
    expect(setFast).toHaveBeenCalledWith('claude-code', 'xd', 'gpt-5.5', false);
    expect(setFast).toHaveBeenCalledWith('codex', 'xd', 'gpt-5.5', false);
  });
});

/**
 * 会话路径的收藏锚点(2026-08-17 review 第三轮 G4)。会话内选中一条收藏时,单引擎链路
 * (onProviderChange)只认 (来源, 模型),锚点被丢掉 —— 重开面板选中的是模型行而不是刚用的
 * 那条收藏,「删除选中收藏回落默认」在会话内也永远走不到。
 */
describe('统一面板 · 会话内回传收藏锚点', () => {
  it('同引擎选中收藏 → 回传锚点(带这次落下的 wire id 与引擎)', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect: vi.fn(),
      },
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
      onSessionFavoriteAnchorChange,
    });
    const favoriteRow = within(screen.getAllByRole('group')[0])
      .getByText('GPT-5.5')
      .closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(favoriteRow);
    });
    expect(onSessionFavoriteAnchorChange).toHaveBeenCalledWith({
      uid,
      wireModelId: 'gpt-5.5',
      engine: 'codex',
      providerId: 'xd',
    });
  });

  it('选中普通模型行 → 回传 null(把上一条锚点清掉)', async () => {
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect: vi.fn(),
      },
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
      onSessionFavoriteAnchorChange,
    });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.5'));
    });
    expect(onSessionFavoriteAnchorChange).toHaveBeenCalledWith(null);
  });

  it('跨引擎选中收藏:锚点随切换事务的入参交出去,由调用方按真实结果决定记不记', async () => {
    const uid = addModelFavorite({
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
      agent: 'cc',
    });
    const onCrossEngineSelect = vi.fn(() => true);
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      onSessionFavoriteAnchorChange,
    });
    // 跨引擎收藏只在「全部」视图里出现(同引擎视图按定义只列无损可切的行)。
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const favoriteRow = within(screen.getAllByRole('group')[0])
      .getByText('Opus 5')
      .closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(favoriteRow);
    });
    expect(onCrossEngineSelect).toHaveBeenCalledWith({
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
      targetAgent: 'claude-code',
      effort: 'medium',
      // 收藏副本的 Fast(未存 = false)同样显式交给事务。
      fast: false,
      favoriteUid: uid,
    });
    // 跨引擎不走这个回调:记不记由 ChatInput 在事务返回非 false 之后自己决定(取消不记)。
    expect(onSessionFavoriteAnchorChange).not.toHaveBeenCalled();
  });

  /**
   * Fast 收藏的跨引擎选中(2026-08-17 review):副本的 Fast **开**必须显式进事务入参 ——
   * 此前入参不带 Fast,事务按目标引擎的旧记忆重解析,收藏 Fast 与记忆值不同时,
   * 锚点照记、界面照勾,任务却按记忆里的另一个 Fast 在跑。
   */
  it('跨引擎选中 Fast 收藏:副本的 Fast 开显式随事务交出', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      fast: true,
    });
    const onCrossEngineSelect = vi.fn(() => true);
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'claude-code' as const,
        runtimeAgent: 'claude-code' as const,
        onCrossEngineSelect,
      },
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
      vendorKey: 'cc',
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const favoriteRow = within(screen.getAllByRole('group')[0])
      .getByText('GPT-5.5')
      .closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(favoriteRow);
    });
    expect(onCrossEngineSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      targetAgent: 'codex',
      // 副本未存档位 → 目标条目默认 high;Fast 开(xd/codex 条目具备 Fast 能力)。
      effort: 'high',
      fast: true,
      favoriteUid: uid,
    });
  });

  /**
   * K3(2026-08-17 review 第四轮):**编辑**选中收藏的引擎也是一次跨引擎事务,但它与
   * 「选中另一行」「恢复推荐」「删收藏」的锚点语义相反 —— 配置切过去了,选中的**还是这一条
   * 收藏**。此前这条链路不带 favoriteUid,会话侧把缺省当 null,于是事务成功后锚点被清掉:
   * 面板退回选中模型行,之后删这条仍在用的收藏也走不到「先回落默认配置」那条路。
   */
  it('编辑选中收藏的引擎:锚点随事务交出去且仍是同一条收藏(带事务后的目标值)', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onCrossEngineSelect = vi.fn(() => true);
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onEffortChange: vi.fn(),
      onSessionFavoriteAnchorChange,
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const favoritesGroup = screen.getAllByRole('group')[0];
    const row = within(favoritesGroup)
      .getByText('GPT-5.5')
      .closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: '自定义' }));
    });
    const flyout = await screen.findByTestId('unified-model-config-flyout');
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    // 交出去的是**编辑后**的目标值(目标引擎 + 该引擎的 wire id + 仍被支持的旧档),
    // 锚点仍指向这条收藏 —— 会话侧据此在事务成功后按目标值重记锚点。
    expect(onCrossEngineSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      targetAgent: 'claude-code',
      effort: 'low',
      // 编辑后副本按目标引擎解析的 Fast(cc 那条无 Fast 能力 → false)。
      fast: false,
      favoriteUid: uid,
    });
    // 记不记仍由 ChatInput 按事务真实结果决定,面板不抢这一步。
    expect(onSessionFavoriteAnchorChange).not.toHaveBeenCalled();
  });

  it('编辑选中收藏的引擎被取消:锚点与收藏副本都一点不动', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const onCrossEngineSelect = vi.fn(() => false);
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        runtimeAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onEffortChange: vi.fn(),
      onSessionFavoriteAnchorChange,
    });
    await act(async () => {
      fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement));
    });
    const favoritesGroup = screen.getAllByRole('group')[0];
    const row = within(favoritesGroup)
      .getByText('GPT-5.5')
      .closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: '自定义' }));
    });
    const flyout = await screen.findByTestId('unified-model-config-flyout');
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    // 入参照样带锚点(取消与否是调用方的事),但副本不落、锚点回调不触发。
    expect(onCrossEngineSelect).toHaveBeenCalledWith(expect.objectContaining({ favoriteUid: uid }));
    expect(listModelFavorites()[0]?.agent).toBe('codex');
    expect(onSessionFavoriteAnchorChange).not.toHaveBeenCalled();
  });
});

/**
 * M5 新会话接线的**面板侧契约**:草稿把整行直通接走。撤掉 AgentSelect 之后,「换引擎」
 * 只剩这一条路径 —— 回传的 engine 一旦不是行上显示的那个,用户就会看着 Codex 建出
 * 一个 Claude 会话。
 */
describe('统一面板 · 新会话选中直通', () => {
  const onUnifiedSelect = vi.fn();

  beforeEach(() => {
    onUnifiedSelect.mockClear();
  });

  it('选中直通时不走 onProviderChange,并回传该行生效引擎与 Fast', async () => {
    renderPanel({ onUnifiedSelect });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.5'));
    });
    expect(onProviderChange).not.toHaveBeenCalled();
    expect(onUnifiedSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      // 推荐引擎 = gpt 家族主场 codex;草稿换引擎无损,直接落(档位取 codex 条目默认)。
      engine: 'codex',
      effort: 'high',
      fast: false,
      favoriteUid: null,
    });
  });

  it('草稿选中行的引擎胶囊:override 落库 + 新引擎整份配置立即写回草稿', async () => {
    // 草稿换引擎无损:选中行按草稿引擎强制显示,胶囊点完必须把草稿一起切过去,
    // 否则显示纹丝不动(假按钮)。
    renderPanel({ onUnifiedSelect, currentProviderId: 'xd', modelId: 'gpt-5.5' });
    const flyout = await openRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
    expect(onUnifiedSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'xd',
        modelId: 'gpt-5.5',
        engine: 'cc',
        effort: 'medium',
      }),
    );
  });

  it('引擎 override 生效后,直通回传的是 override 后的引擎(不是推荐)', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'codex');
    renderPanel({ onUnifiedSelect });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.5'));
    });
    expect(onUnifiedSelect).toHaveBeenCalledWith(
      expect.objectContaining({ engine: 'codex', modelId: 'gpt-5.5', effort: 'high' }),
    );
  });

  it('选中收藏条目按该条副本配置回传,并带上锚点 uid', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
      fast: true,
    });
    renderPanel({ onUnifiedSelect });
    const favoritesGroup = screen.getAllByRole('group')[0];
    const favoriteRow = within(favoritesGroup)
      .getByText('GPT-5.5')
      .closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(favoriteRow);
    });
    expect(onUnifiedSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      engine: 'codex',
      fast: true,
      favoriteUid: uid,
    });
  });

  it('收藏配置是否匹配都只在模型本体标记选中', () => {
    const uid = addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' });
    const { unmount } = render(
      React.createElement(ModelSelectorContent, { purpose: 'chat',
        remoteAgent: undefined,
        modelId: 'gpt-5.5',
        // 选中的收藏 = 草稿正在跑它的副本(2026-08-19 review P2 的完整配置校验):
        // 引擎对齐副本(vendorKey codex),深度对齐副本解析值(无显式档 → codex 目录默认 high)。
        vendorKey: 'codex',
        effort: 'high',
        onModelChange: vi.fn(),
        onEffortChange: vi.fn(),
        currentProviderId: 'xd',
        onProviderChange,
        unifiedPanel: true,
        selectedFavoriteUid: uid,
      }),
    );
    let selected = screen.getByRole('listbox').querySelectorAll('[data-model-selected="true"]');
    expect(selected).toHaveLength(1);
    expect(selected[0].getAttribute('data-unified-anchor')).toBe('model::xd::gpt-5.5');
    unmount();

    // 锚点在当前 owner 的收藏里查无此条(删除 / 切账号)→ 不许两头落空。
    render(
      React.createElement(ModelSelectorContent, { purpose: 'chat',
        remoteAgent: undefined,
        modelId: 'gpt-5.5',
        effort: 'medium',
        onModelChange: vi.fn(),
        onEffortChange: vi.fn(),
        currentProviderId: 'xd',
        onProviderChange,
        unifiedPanel: true,
        selectedFavoriteUid: 'fav-does-not-exist',
      }),
    );
    selected = screen.getByRole('listbox').querySelectorAll('[data-model-selected="true"]');
    expect(selected.length).toBeGreaterThan(0);
    expect(
      [...selected].every((el) => el.getAttribute('data-unified-anchor')?.startsWith('model::')),
    ).toBe(true);
  });

  it('收藏配置已与任务不同，选中标记回到真实模型行', () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'high',
    });
    render(
      React.createElement(ModelSelectorContent, { purpose: 'chat',
        remoteAgent: undefined,
        modelId: 'gpt-5.5',
        vendorKey: 'cc',
        effort: 'low',
        onModelChange: vi.fn(),
        onEffortChange: vi.fn(),
        currentProviderId: 'xd',
        onProviderChange,
        unifiedPanel: true,
        selectedFavoriteUid: uid,
      }),
    );
    const selected = screen.getByRole('listbox').querySelectorAll('[data-model-selected="true"]');
    expect(selected).toHaveLength(1);
    expect(selected[0].getAttribute('data-unified-anchor')).toBe('model::xd::gpt-5.5');
  });
});

/**
 * 2026-08-13 沙盒实测回归锁 —— 五个 bug 里与 DOM 契约有关的四个。
 * 每条都写清「原来错在哪」,避免以后有人把这些属性 / 类当装饰删掉。
 */
describe('统一面板 · 实测回归', () => {
  it.each(['click', 'contextmenu', 'keyboard'])('%s 打开的配置不会因经过其他行、离开浮层或焦点移动而关闭', async (entry) => {
    renderPanel();
    const row = rowFor('Opus 5');
    if (entry === 'click') fireEvent.click(within(row).getByRole('button', { name: '自定义' }));
    else if (entry === 'contextmenu') fireEvent.contextMenu(row);
    else fireEvent.keyDown(row, { key: 'ArrowLeft' });
    const flyout = await screen.findByTestId('unified-model-config-flyout');
    const other = rowFor('GPT-5.5');
    fireEvent.pointerLeave(row, { clientX: 0 });
    fireEvent.pointerEnter(other);
    fireEvent.pointerLeave(other);
    fireEvent.pointerLeave(flyout.closest('[data-unified-flyout-wrapper]') as HTMLElement);
    fireEvent.blur(row, { relatedTarget: other });
    await act(async () => {
      other.focus();
      await new Promise((resolve) => setTimeout(resolve, 750));
    });
    expect(screen.getByTestId('unified-model-config-flyout')).toBe(flyout);
    expect(within(flyout).getByText('Opus 5')).toBeTruthy();
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it('滚动列表、后台滚动和窗口变化不打断配置，Esc 关闭后焦点回到原行', async () => {
    renderPanel();
    const row = rowFor('Opus 5');
    const flyout = await openRowFlyout('Opus 5');
    fireEvent.scroll(screen.getByRole('listbox'));
    fireEvent.scroll(document);
    fireEvent.resize(window);
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
    expect(screen.getByTestId('unified-model-config-flyout')).toBe(flyout);
    fireEvent.keyDown(flyout, { key: 'Escape' });
    expect(screen.queryByTestId('unified-model-config-flyout')).toBeNull();
    expect(document.activeElement).toBe(row);
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it.each(['mouse', 'touch'])('%s 再点同一配置按钮只关浮层，不会在 pointerdown 后立即重开', async (pointerType) => {
    const onSelect = vi.fn();
    renderPanel({ onProviderChange: onSelect });
    const button = within(rowFor('Opus 5')).getByRole('button', { name: '自定义' });
    const flyout = await openRowFlyout('Opus 5');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    fireEvent.pointerDown(button, { pointerType, button: 0 });
    expect(screen.getByTestId('unified-model-config-flyout')).toBe(flyout);
    fireEvent.pointerUp(button, { pointerType, button: 0 });
    fireEvent.click(button);
    expect(screen.queryByTestId('unified-model-config-flyout')).toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByTestId('unified-model-config-flyout')).toBeTruthy();
  });

  it('主动打开另一模型切换配置，外部点击仍能关闭', async () => {
    renderPanel();
    const original = await openRowFlyout('Opus 5');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const nextButton = within(rowFor('GPT-5.5')).getByRole('button', { name: '自定义' });
    fireEvent.pointerDown(nextButton, { pointerType: 'mouse', button: 0 });
    expect(screen.getByTestId('unified-model-config-flyout')).toBe(original);
    fireEvent.pointerUp(nextButton, { pointerType: 'mouse', button: 0 });
    fireEvent.click(nextButton);
    const flyout = await screen.findByTestId('unified-model-config-flyout');
    expect(within(flyout).getByText('GPT-5.5')).toBeTruthy();
    // Radix installs the outside pointer listener on the next task.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    fireEvent.pointerDown(document.body, { pointerType: 'mouse', button: 0 });
    expect(screen.queryByTestId('unified-model-config-flyout')).toBeNull();
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it('浮层子树带 data-radix-popper-content-wrapper —— 外层收起判定认它是自己人', async () => {
    // 原 bug:浮层 portal 到 body 后,MorphPopover 的 document pointerdown 把浮层内的
    // 点击当 outside,点一下深度档整个选择器连浮层一起消失。morph-popover.tsx 的豁免
    // 判据就是这个属性(`target.closest('[data-radix-popper-content-wrapper]')`)。
    renderPanel();
    const flyout = await openRowFlyout('Opus 5');
    const slider = flyout.querySelector('[role="slider"]') as HTMLElement;
    expect(slider).toBeTruthy();
    // 浮层内**任意深处**的节点都要能沿祖先链找到这个标记,外层才不会误判 outside。
    expect(slider.closest('[data-radix-popper-content-wrapper]')).not.toBeNull();
    expect(flyout.closest('[data-radix-popper-content-wrapper]')).not.toBeNull();
  });

  it('在浮层里改深度:值落到调用方,浮层与列表都还在', async () => {
    const onEffortChange = vi.fn();
    renderPanel({ onEffortChange });
    // 选中行(Opus 5)的深度是会话实时状态 → 走 onEffortChange。
    const flyout = await openRowFlyout('Opus 5');
    const slider = flyout.querySelector('[role="slider"]') as HTMLElement;
    await act(async () => {
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
    });
    expect(onEffortChange).toHaveBeenCalledWith('high', FROM_PANEL);
    // 关键回归点:改完档,浮层与列表都不许消失。
    expect(screen.queryByTestId('unified-model-config-flyout')).not.toBeNull();
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it('「恢复推荐」删掉 override,行与浮层当场回落推荐引擎', async () => {
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    renderPanel();
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
    const flyout = await openRowFlyout('GPT-5.5');
    expect(
      flyout.querySelector('[data-engine-capsule="cc"]')?.getAttribute('data-engine-active'),
    ).toBe('true');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    // 1) override 表真的删了(不是写了一份「等于推荐」的快照)
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    // 2) 浮层内引擎胶囊回到推荐项(家族主场 codex),底栏不再是「已自定义」
    await waitFor(() => {
      const current = screen.getByTestId('unified-model-config-flyout');
      expect(
        current.querySelector('[data-engine-capsule="codex"]')?.getAttribute('data-engine-active'),
      ).toBe('true');
      expect(within(current).queryByText('恢复推荐')).toBeNull();
    });
    // 3) 行内三元组跟着回落
    const triple = rowFor('GPT-5.5').querySelector('[data-unified-triple]');
    expect(triple?.getAttribute('title')).toContain('Codex');
  });

  it('「恢复推荐」把 Fast 收回**推荐引擎**那一格,即便当前生效引擎的 Fast 是关的', async () => {
    // 行落在 cc(override)上,而 cc 那条目录条目没有 Fast 能力 → 行上的生效 fast 恒 false;
    // 推荐引擎(codex)的记忆槽里却留着上次开的 Fast。按生效引擎的值当门就会漏掉这一路:
    // 恢复推荐后行翻回 codex,⚡ 当场复活。
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    const setFast = vi.fn();
    renderPanel({
      modelMemory: {
        getEffort: () => undefined,
        setEffort: vi.fn(),
        getFast: (agent: string) => agent === 'codex',
        setFast,
      },
    });
    const flyout = await openRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.click(within(flyout).getByText('恢复推荐'));
    });
    expect(setFast).toHaveBeenCalledWith('codex', 'xd', 'gpt-5.5', false);
  });

  it('浮层贴着面板左外侧,不会飘到远处', async () => {
    renderPanel();
    const panel = document.querySelector('[data-unified-model-panel]') as HTMLElement;
    const row = rowFor('Opus 5');
    // jsdom 不排版,给面板与行喂真实矩形,才能验证定位算的是**面板**而不是行。
    panel.getBoundingClientRect = () =>
      ({ top: 100, bottom: 620, left: 900, right: 1360, width: 460, height: 520 }) as DOMRect;
    row.getBoundingClientRect = () =>
      ({ top: 240, bottom: 280, left: 1100, right: 1340, width: 240, height: 40 }) as DOMRect;
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: '自定义' }));
    });
    const flyout = await screen.findByTestId('unified-model-config-flyout');
    const wrapper = flyout.closest('[data-unified-flyout-wrapper]') as HTMLElement;
    await waitFor(() => {
      expect(wrapper.style.left).not.toBe('-9999px');
    });
    // 面板左缘 900 − 间隙 4 − 浮层宽 264 = 632;若误用行矩形会得到 832,一眼可辨。
    expect(wrapper.style.left).toBe('632px');
    expect(wrapper.style.top).toBe('228px');
  });

  it('列表带 min-h-0(面板高度受限时能收缩并滚到底)', () => {
    renderPanel();
    const scroller = document.querySelector('[data-model-list-scroll]') as HTMLElement;
    expect(scroller.className).toContain('min-h-0');
    expect(scroller.className).toContain('overflow-y-auto');
    const panel = document.querySelector('[data-unified-model-panel]') as HTMLElement;
    expect(panel.className).toContain('max-h-[min(560px,calc(100vh-120px))]');
  });

  it('rail 选中格用反色实心块,一眼看得出当前视图', async () => {
    addModelFavorite({ providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc' });
    renderPanel();
    const all = (document.querySelector('[data-rail-item="all"]') as HTMLElement);
    expect(all.className).toContain('bg-[var(--accent-cta-bg)]');
    expect(all.className).toContain('text-[var(--accent-pure-cta-fg)]');
  });
});

/**
 * 合并行接入(归一化行身份 + 每引擎 wire id)。锁的是**两个 id 各走各的路**:
 * 交出去 / 写记忆表的一律是 wire id,记住这一行(override / 收藏 / 锚点)的一律是行身份。
 */
describe('统一面板 · 合并行与 wire id', () => {
  it('bridge 壳与 root 条目合并成一行,浮层里两个引擎都在候选里', async () => {
    renderPanel();
    const list = screen.getByRole('listbox');
    // 合并前这里会是两行(GPT-5.6 与 chatgpt/GPT-5.6),合并后只剩一行。
    expect(within(list).getAllByText('GPT-5.6')).toHaveLength(1);
    const flyout = await openRowFlyout('GPT-5.6');
    expect(flyout.querySelector('[data-engine-capsule="codex"]')).toBeTruthy();
    expect(flyout.querySelector('[data-engine-capsule="cc"]')).toBeTruthy();
  });

  it('选中合并行交出去的是**该引擎的 wire id**,行身份另放在 rowModelId', async () => {
    renderPanel();
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.6'));
    });
    // 推荐引擎 = codex(openai root)→ 发 root 条目的 id。
    expect(onProviderChange).toHaveBeenCalledWith('openai', 'gpt-5.6', 'medium', expect.any(Boolean));
  });

  it('切到 cc 后交出去的换成 bridge 壳的 wire id(override 仍按行身份记)', async () => {
    renderPanel();
    const flyout = await openRowFlyout('GPT-5.6');
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    // override 表的 key 是**归一化行身份**,不是任何一条 wire id。
    expect(getModelEngineOverride('openai', 'gpt-5.6')).toBe('cc');
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.6'));
    });
    expect(onProviderChange).toHaveBeenCalledWith(
      'openai',
      'chatgpt/gpt-5.6',
      'low',
      expect.any(Boolean),
    );
  });

  it('深度记忆按 wire id 读写(不把归一化 id 写进记忆表)', async () => {
    const setEffort = vi.fn();
    const getEffort = vi.fn(() => undefined);
    renderPanel({
      modelMemory: {
        getEffort,
        setEffort,
        getFast: () => undefined,
        setFast: vi.fn(),
      },
    });
    // 非选中行(选中的是 Opus 5)→ 改深度落全局记忆。
    const flyout = await openRowFlyout('GPT-5.6');
    const slider = flyout.querySelector('[role="slider"]') as HTMLElement;
    await act(async () => {
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
    });
    expect(setEffort).toHaveBeenCalledWith('codex', 'openai', 'gpt-5.6', 'high');
    // 读侧同样按 wire id,且**只问生效引擎那一面**:codex 生效时问 root 条目的 id。
    expect(getEffort.mock.calls).toContainEqual(['codex', 'openai', 'gpt-5.6']);
    expect(getEffort.mock.calls).not.toContainEqual(['codex', 'openai', 'chatgpt/gpt-5.6']);
  });

  it('override 到 cc 后,记忆读写换成 bridge 壳的 wire id', async () => {
    setModelEngineOverride('openai', 'gpt-5.6', 'cc');
    const getEffort = vi.fn(() => undefined);
    renderPanel({
      modelMemory: { getEffort, setEffort: vi.fn(), getFast: () => undefined, setFast: vi.fn() },
    });
    expect(getEffort.mock.calls).toContainEqual(['claude-code', 'openai', 'chatgpt/gpt-5.6']);
    expect(getEffort.mock.calls).not.toContainEqual(['claude-code', 'openai', 'gpt-5.6']);
  });

  it('全部模型保留来源，Cindy AI 在原描述行显示供应商', async () => {
    renderPanel();
    await act(async () => {});
    const row = rowFor('GPT-5.6');
    expect(row.textContent).not.toContain('A very long English');
    expect(row.querySelector('[data-model-source-details]')?.textContent).toBe('OpenAI');
    expect(within(row).queryByText('用于编写代码、排查错误与改进程序。')).toBeNull();
    const desc = within(rowFor('GPT-5.5')).getByText('Cindy AI');
    expect(within(rowFor('GPT-5.5')).queryByText('用于编写代码、排查错误与改进程序。')).toBeNull();
    expect(desc.getAttribute('title')).toBe('Cindy AI');
    expect(desc).toBeTruthy();
    expect(desc.className).toContain('truncate');
    const name = within(row).getByText('GPT-5.6');
    expect(name.getAttribute('title')).toBe('GPT-5.6');
    expect(name.className).toContain('truncate');
  });

  it.each([
    { providerId: 'openai', modelName: 'GPT-5.6', accountField: 'openAiAccount', named: false },
    { providerId: 'openai', modelName: 'GPT-5.6', accountField: 'openAiAccount', named: true },
    { providerId: 'openai', modelName: 'GPT-5.6', accountField: 'openAiAccount', named: false, customName: true },
    { providerId: 'anthropic', modelName: 'Opus 5', accountField: 'subscriptionAccount', named: false },
    { providerId: 'anthropic', modelName: 'Opus 5', accountField: 'subscriptionAccount', named: true },
  ])('显示识别出的账号，保留手动改的连接名且不重复已有账号名：$providerId / $named / $customName', async ({ providerId, modelName, accountField, named, customName }) => {
    const original = providersRef.providers;
    const identity = 'recognized@example.test';
    const connectionName = customName ? 'OpenAI · team@example.test' : '工作账号';
    const expected = `${connectionName} · ${identity}`;
    providersRef.providers = original.map((value) => {
      const provider = value as Record<string, unknown>;
      return provider.id === providerId ? {
        ...provider,
        name: named ? expected : connectionName,
        ...(customName ? { customName } : {}),
        [accountField]: { source: 'oauth', identity },
      } : provider;
    });
    try {
      renderPanel();
      await act(async () => {});
      expect(rowFor(modelName).querySelector('[data-model-source-details]')?.textContent).toBe(expected);
      if (customName) {
        expect(document.querySelector(`[data-rail-item="provider:${providerId}"]`)?.getAttribute('aria-label')).toBe(expected);
      }
      fireEvent.click(within(rowFor(modelName)).getByRole('button', { name: '存为收藏' }));
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":favorites"]')!);
      expect(rowFor(modelName).querySelector('[data-model-source-details]')?.textContent).toBe(expected);
    } finally {
      providersRef.providers = original;
    }
  });

  it('收藏保持来源第二行，单供应商分栏在原描述行显示供应商', async () => {
    renderPanel();
    await act(async () => {});
    fireEvent.click(within(rowFor('GPT-5.6')).getByRole('button', { name: '存为收藏' }));
    fireEvent.click(document.querySelector('[data-picker-sub-tab=":favorites"]')!);
    expect(rowFor('GPT-5.6').querySelector('[data-model-source-details]')?.textContent).toBe('OpenAI');
    fireEvent.click(document.querySelector('[data-rail-item="provider:openai"]')!);
    const providerRows = within(screen.getByRole('listbox')).getAllByText('GPT-5.6');
    for (const name of providerRows) {
      const row = name.closest('[data-unified-anchor]') as HTMLElement;
      expect(row.querySelector('[data-model-source-details]')).toBeNull();
      expect(within(row).getByText('OpenAI')).toBeTruthy();
      expect(within(row).queryByText('用于编写代码、排查错误与改进程序。')).toBeNull();
    }
  });

  it('没有折扣的行不渲染折扣徽标', () => {
    renderPanel();
    expect(rowFor('GPT-5.6').querySelector('[data-discount-badge]')).toBeNull();
  });

  it('服务端默认种子提到顶部「默认」小节并带标识', () => {
    renderPanel();
    const groups = screen.getAllByRole('group');
    // 夹具里没有 newSessionDefault 标记 → 不该凭空造出默认小节。
    expect(groups.every((group) => group.getAttribute('aria-label') !== '默认')).toBe(true);
    expect(document.querySelector('[data-default-badge]')).toBeNull();
  });
});

/** 行内折扣徽标是纯展示契约:只在调用方给了已本地化文案时渲染,不自己算折扣。 */
describe('统一面板 · 行内折扣徽标', () => {
  it('给了文案才渲染,没给就一个节点都不多', async () => {
    const { UnifiedModelRow } = await import('@/components/new-chat/UnifiedModelRow');
    const entry = {
      providerId: 'xd',
      modelId: 'gpt-5.5',
      displayName: 'GPT-5.5',
      candidates: ['codex' as const],
      recommended: 'codex' as const,
      nativeAgent: 'codex' as const,
      capabilities: {
        codex: {
          agent: 'codex' as const,
          wireModelId: 'gpt-5.5',
          efforts: ['low', 'high'] as const,
          defaultEffort: 'high' as const,
          defaultEffortSource: 'catalog' as const,
          supportsFastMode: false,
          contextWindow: 272000,
          contextWindowVerified: false,
        },
      },
    };
    const config = {
      engine: 'codex' as const,
      agent: 'codex' as const,
      efforts: ['low', 'high'] as const,
      effort: 'high' as const,
      fast: false,
      fastCapable: false,
      customized: false,
      capability: entry.capabilities.codex,
      wireModelId: 'gpt-5.5',
    };
    const common = {
      entry,
      anchor: { kind: 'model' as const, providerId: 'xd', modelId: 'gpt-5.5' },
      config,
      selected: false,
      active: false,
      isFavoriteRow: false,
      justFavorited: false,
      interactionDisabled: false,
      effortLabelOf: (_agent: 'claude-code' | 'codex' | 'pi', effort: string) => effort,
      providers: [],
      onReveal: vi.fn(),
      onRevealForKeyboard: vi.fn(),
      onSelect: vi.fn(),
      onStar: vi.fn(),
    };
    // 设计稿 v4 定稿(F):折扣行 = $ 串亮段填充(亮段宽度 = 折后价比例)+ ↓X% 小字。
    const withBadge = render(
      React.createElement(UnifiedModelRow, {
        ...common,
        priceDisplay: {
          kind: 'tier' as const,
          tier: 2 as const,
          paidPct: 40,
          discountPct: 60,
          title: '立省 60%',
        },
      }),
    );
    const badge = withBadge.container.querySelector('[data-discount-badge]') as HTMLElement;
    expect(badge?.textContent).toBe('↓60%');
    const tierNode = withBadge.container.querySelector('[data-price-tier]') as HTMLElement;
    expect(tierNode.getAttribute('title')).toBe('立省 60%');
    // 整格点亮(Chris 2026-08-14 第二版):$$ 实付 40% → round(0.8)=1 格亮 → 裁掉右侧 50%。
    expect(tierNode.innerHTML).toContain('inset(0 50% 0 0)');
    withBadge.unmount();

    // 折扣档串也保持中性色。
    const solLike = render(
      React.createElement(UnifiedModelRow, {
        ...common,
        priceDisplay: {
          kind: 'tier' as const,
          tier: 3 as const,
          paidPct: 60,
          discountPct: 40,
          title: '立省 40%',
        },
      }),
    );
    const solNode = solLike.container.querySelector('[data-price-tier]') as HTMLElement;
    expect(solNode.innerHTML).toContain('color: var(--text-secondary)');
    solLike.unmount();

    // $$$ 一折(实付 10%)→ 至少 1 格亮，仍用中性色。
    const deepDiscount = render(
      React.createElement(UnifiedModelRow, {
        ...common,
        priceDisplay: {
          kind: 'tier' as const,
          tier: 3 as const,
          paidPct: 10,
          discountPct: 90,
          title: '立省 90%',
        },
      }),
    );
    const deepNode = deepDiscount.container.querySelector('[data-price-tier]') as HTMLElement;
    expect(deepNode.textContent).toContain('$$$');
    expect(deepNode.innerHTML).toContain('color: var(--text-secondary)');
    deepDiscount.unmount();

    // 无折扣付费行:$ 串用中性色渲染,无 ↓ 徽标。
    const plain = render(
      React.createElement(UnifiedModelRow, {
        ...common,
        priceDisplay: { kind: 'tier' as const, tier: 3 as const },
      }),
    );
    expect(plain.container.querySelector('[data-discount-badge]')).toBeNull();
    expect(plain.container.querySelector('[data-price-tier]')?.textContent).toBe('$$$');
    plain.unmount();

    // 限时免费:淡染小徽标。
    const free = render(
      React.createElement(UnifiedModelRow, {
        ...common,
        priceDisplay: { kind: 'free' as const },
      }),
    );
    expect(free.container.querySelector('[data-price-free]')).not.toBeNull();
    free.unmount();

    // 不传 = 无报价,不渲染任何价格节点。
    const without = render(React.createElement(UnifiedModelRow, common));
    expect(without.container.querySelector('[data-discount-badge]')).toBeNull();
    expect(without.container.querySelector('[data-price-tier]')).toBeNull();
    expect(without.container.querySelector('[data-price-free]')).toBeNull();
  });
});

describe('统一面板 · 付费锁定行', () => {
  it('保持键盘可达，点击或回车只打开付费提示，不触发选择与配置', async () => {
    const { UnifiedModelRow } = await import('@/components/new-chat/UnifiedModelRow');
    const onSelect = vi.fn();
    const onReveal = vi.fn();
    const onPaymentRequired = vi.fn();
    const renderRow = (interactionDisabled: boolean) => (
      <UnifiedModelRow
        entry={{
          providerId: 'xd',
          modelId: 'paid-model',
          displayName: 'Paid Model',
          availability: 'requires_payment',
          candidates: ['codex'],
          recommended: 'codex',
          nativeAgent: 'codex',
          capabilities: {
            codex: {
              agent: 'codex',
              wireModelId: 'paid-model',
              efforts: ['medium'],
              defaultEffort: 'medium',
              defaultEffortSource: 'catalog',
              supportsFastMode: false,
              contextWindow: 200_000,
              contextWindowVerified: false,
            },
          },
        }}
        anchor={{ kind: 'model', providerId: 'xd', modelId: 'paid-model' }}
        config={{
          engine: 'codex',
          agent: 'codex',
          efforts: ['medium'],
          effort: 'medium',
          fast: false,
          fastCapable: false,
          customized: false,
          capability: null,
          wireModelId: 'paid-model',
        }}
        selected={false}
        active={false}
        isFavoriteRow={false}
        justFavorited={false}
        interactionDisabled={interactionDisabled}
        paymentRequired
        paymentRequiredLabel="付费"
        paymentRequiredUnlockLabel="付费解锁"
        onPaymentRequired={onPaymentRequired}
        effortLabelOf={(_agent, effort) => effort}
        providers={[]}
        onReveal={onReveal}
        onRevealForKeyboard={vi.fn()}
        onSelect={onSelect}
        onStar={vi.fn()}
      />
    );
    const row = render(renderRow(false));

    const option = row.getByRole('option');
    expect(option.hasAttribute('aria-disabled')).toBe(false);
    expect(option.getAttribute('aria-label')).toBe('Paid Model · 付费解锁');
    expect(option.hasAttribute('aria-keyshortcuts')).toBe(false);
    expect(option.getAttribute('tabindex')).toBe('0');
    const paymentBadge = row.getByText('付费').closest('[data-payment-required-badge]');
    expect(paymentBadge).not.toBeNull();
    expect(paymentBadge?.closest('[data-model-row-meta]')).not.toBeNull();
    const paymentUnlock = row.getByText('付费解锁').closest('[data-payment-required-unlock]');
    expect(paymentUnlock).not.toBeNull();
    expect(paymentUnlock?.className).toContain('invisible');
    expect(paymentUnlock?.className).toContain('group-hover/row:visible');
    expect(paymentUnlock?.closest('[data-model-row-meta]')).not.toBeNull();
    fireEvent.pointerEnter(option);
    fireEvent.focus(option);
    fireEvent.click(option);
    fireEvent.keyDown(option, { key: 'Enter' });
    expect(onReveal).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(onPaymentRequired).toHaveBeenCalledTimes(2);

    row.rerender(renderRow(true));
    const disabledOption = row.getByRole('option');
    expect(disabledOption.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(disabledOption);
    fireEvent.keyDown(disabledOption, { key: 'Enter' });
    expect(onPaymentRequired).toHaveBeenCalledTimes(2);
  });
});


describe('统一选择器 · 旧偏好与配置变更回归', () => {
  afterEach(() => window.localStorage.removeItem('xdt:modelPickerLayout:v1'));

  it.each(['original', 'badge', 'classic'])('保存过 %s 的用户仍使用唯一面板', (layout) => {
    window.localStorage.setItem('xdt:modelPickerLayout:v1', layout);
    renderPanel();
    expect(rowFor('GPT-5.5').querySelector('[data-unified-triple]')).not.toBeNull();
    expect((document.querySelector('[data-rail-item="all"]') as HTMLElement)).toBeTruthy();
    expect(
      document.querySelector(
        '[data-layout-toggle], [data-layout-original], [data-try-unified-picker]',
      ),
    ).toBeNull();
    expect(document.querySelector('[data-engine-badge], [data-channel-tag]')).toBeNull();
  });

  it('在另一任务修改收藏 Fast：旧任务显示实际配置，再点收藏才应用完整新配置', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'high',
    });
    const onFastModeChange = vi.fn(async () => true);
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      vendorKey: 'codex',
      modelId: 'gpt-5.5',
      currentProviderId: 'xd',
      effort: 'high',
      fastMode: false,
      selectedFavoriteUid: uid,
      onFastModeChange,
      onSessionFavoriteAnchorChange,
      sessionEngineFilter: {
        currentAgent: 'codex',
        runtimeAgent: 'codex',
        onCrossEngineSelect: vi.fn(),
      },
    });
    const selected = () =>
      screen.getByRole('listbox').querySelector('[data-model-selected="true"]');
    expect(selected()?.getAttribute('data-unified-anchor')).toBe('model::xd::gpt-5.5');
    await act(async () => {
      updateModelFavorite(uid, { fast: true });
    });
    expect(selected()?.getAttribute('data-unified-anchor')).toBe('model::xd::gpt-5.5');
    expect(onFastModeChange).not.toHaveBeenCalled();
    const favorite = screen
      .getByRole('listbox')
      .querySelector(`[data-unified-anchor="fav::${uid}"]`) as HTMLElement;
    const flyout = await openFlyoutForRow(favorite);
    expect(fastChecked(flyout)).toBe(true);
    await act(async () => {
      fireEvent.click(favorite);
    });
    expect(onFastModeChange).toHaveBeenCalledWith(true);
    expect(onSessionFavoriteAnchorChange).toHaveBeenCalledWith(expect.objectContaining({ uid }));
  });

  it('连续点击不同模型只应用第一笔，失败后可以重试', async () => {
    let finish!: (value: boolean) => void;
    const change = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    renderPanel({ onProviderChange: change });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.5'));
      fireEvent.click(rowFor('GPT-5.6'));
    });
    expect(change).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish(false);
    });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.6'));
    });
    expect(change).toHaveBeenCalledTimes(2);
    await act(async () => {
      finish(true);
    });
  });

  it('编辑收藏的异步 Fast 写入期间，改深度与删除收藏排队，落定后按顺序执行', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    const fastWrites: Array<(value: boolean) => void> = [];
    const onFastModeChange = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          fastWrites.push(resolve);
        }),
    );
    const onEffortChange = vi.fn();
    renderPanel({
      vendorKey: 'codex',
      modelId: 'gpt-5.5',
      currentProviderId: 'xd',
      effort: 'low',
      fastMode: false,
      selectedFavoriteUid: uid,
      onFastModeChange,
      onEffortChange,
    });
    const favorite = screen
      .getByRole('listbox')
      .querySelector(`[data-unified-anchor="fav::${uid}"]`) as HTMLElement;
    const flyout = await openFlyoutForRow(favorite);
    await act(async () => {
      toggleFast(flyout);
      fireEvent.keyDown(flyout.querySelector('[role="slider"]') as HTMLElement, {
        key: 'ArrowRight',
      });
      fireEvent.click(within(favorite).getByRole('button', { name: '取消收藏' }));
    });
    // 同一时刻只提交一笔:Fast 写入在途时,深度与删除都还没发出。
    expect(onFastModeChange).toHaveBeenCalledTimes(1);
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(listModelFavorites()).toHaveLength(1);
    await act(async () => {
      fastWrites[0]?.(true);
    });
    // Fast 落定、收藏副本写入后,才按点击顺序提交排队的深度,最后执行删除;
    // 全程没有第二笔并发写入。
    await waitFor(() => expect(listModelFavorites()).toHaveLength(0));
    expect(onFastModeChange).toHaveBeenCalledTimes(1);
  });
});

describe('统一面板 · 重选与草稿失败恢复', () => {
  it('重选同模型收藏仍经过来源修复，并原样带上深度和 Fast', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
      fast: true,
    });
    const onEffortChange = vi.fn();
    const onFastModeChange = vi.fn();
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({
      vendorKey: 'codex',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'high',
      reselectEmitsChange: true,
      onEffortChange,
      onFastModeChange,
      onSessionFavoriteAnchorChange,
    });
    const row = document.querySelector(`[data-unified-anchor="fav::${uid}"]`) as HTMLElement;
    await act(async () => {
      fireEvent.click(row);
    });
    expect(onProviderChange).toHaveBeenCalledWith('xd', 'gpt-5.5', 'low', true);
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onFastModeChange).not.toHaveBeenCalled();
    expect(onSessionFavoriteAnchorChange).toHaveBeenCalledWith(expect.objectContaining({ uid }));
  });

  it.each(['select', 'reset', 'engine', 'remove'] as const)(
    '草稿 %s 等待写入；失败保留偏好、收藏与面板，随后可以重试',
    async (operation) => {
      const uid =
        operation === 'remove'
          ? addModelFavorite({
              providerId: 'xd',
              modelId: 'gpt-5.5',
              agent: 'codex',
              effort: 'low',
              fast: true,
            })
          : null;
      setModelEngineOverride('xd', 'gpt-5.5', 'cc');
      let finish!: (value: boolean) => void;
      const onUnifiedSelect = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            finish = resolve;
          }),
      );
      const onDismiss = vi.fn();
      renderPanel({
        vendorKey: 'codex',
        currentProviderId: 'xd',
        modelId: 'gpt-5.5',
        effort: 'low',
        fastMode: true,
        selectedFavoriteUid: uid,
        onUnifiedSelect,
        onDismiss,
      });
      const modelRow = document.querySelector(
        '[data-unified-anchor="model::xd::gpt-5.5"]',
      ) as HTMLElement;
      let click: () => void;
      if (operation === 'select') click = () => fireEvent.click(rowFor('GPT-5.6'));
      else if (operation === 'remove') {
        const favorite = document.querySelector(
          `[data-unified-anchor="fav::${uid}"]`,
        ) as HTMLElement;
        click = () => fireEvent.click(within(favorite).getByRole('button', { name: '取消收藏' }));
      } else {
        const flyout = await openFlyoutForRow(modelRow);
        click =
          operation === 'reset'
            ? () => fireEvent.click(within(flyout).getByText('恢复推荐'))
            : () =>
                fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
      }
      await act(async () => {
        click();
      });
      expect(onUnifiedSelect).toHaveBeenCalledTimes(1);
      expect(onDismiss).not.toHaveBeenCalled();
      expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
      if (uid) expect(listModelFavorites()[0]?.uid).toBe(uid);
      await act(async () => {
        finish(false);
      });
      expect(onDismiss).not.toHaveBeenCalled();
      expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
      if (uid) expect(listModelFavorites()[0]?.uid).toBe(uid);
      await act(async () => {
        click();
      });
      expect(onUnifiedSelect).toHaveBeenCalledTimes(2);
      await act(async () => {
        finish(true);
      });
      expect(onDismiss).toHaveBeenCalledTimes(operation === 'select' ? 1 : 0);
      if (operation === 'reset') expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
      if (uid) expect(listModelFavorites()).toHaveLength(0);
    },
  );
});

describe('统一面板 · 推理滑杆一次拖动只写最终档', () => {
  it.each(['pointerup', 'pointercancel'] as const)('%s 正确提交或取消拖动', async (eventType) => {
    const onEffortChange = vi.fn(() => Promise.resolve(true));
    renderPanel({
      vendorKey: 'codex',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      onEffortChange,
    });
    const flyout = await openRowFlyout('GPT-5.5');
    const slider = flyout.querySelector('[role="slider"]') as HTMLElement;
    slider.getBoundingClientRect = () => ({ left: 0, width: 100 }) as DOMRect;
    const pointer = (target: HTMLElement | Document, type: string, x: number) => {
      fireEvent(target, new MouseEvent(type, { bubbles: true, button: 0, clientX: x }));
    };
    await act(async () => {
      pointer(slider, 'pointerdown', 50);
    });
    expect(onEffortChange).not.toHaveBeenCalled();
    await act(async () => {
      pointer(document, 'pointermove', 100);
    });
    expect(onEffortChange).not.toHaveBeenCalled();
    await act(async () => {
      pointer(document, eventType, 100);
    });
    if (eventType === 'pointerup') {
      expect(onEffortChange).toHaveBeenCalledTimes(1);
      expect(onEffortChange).toHaveBeenCalledWith('high', FROM_PANEL);
    } else expect(onEffortChange).not.toHaveBeenCalled();
  });
});

describe('统一面板 · 清收藏锚点也等待回执', () => {
  it('普通模型改档后，草稿锚点写入失败不产生未处理错误，解锁后可重试', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'codex',
      effort: 'low',
    });
    let reject!: (reason: Error) => void;
    const onUnifiedSelect = vi.fn(
      () =>
        new Promise<boolean>((_resolve, fail) => {
          reject = fail;
        }),
    );
    const onEffortChange = vi.fn(() => true);
    const onFastModeChange = vi.fn();
    const onDismiss = vi.fn();
    renderPanel({
      vendorKey: 'codex',
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      effort: 'low',
      selectedFavoriteUid: uid,
      onUnifiedSelect,
      onEffortChange,
      onFastModeChange,
      onDismiss,
    });
    const row = document.querySelector('[data-unified-anchor="model::xd::gpt-5.5"]') as HTMLElement;
    const flyout = await openFlyoutForRow(row);
    const slider = flyout.querySelector('[role="slider"]') as HTMLElement;
    await act(async () => {
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
    });
    expect(onUnifiedSelect).toHaveBeenCalledWith(
      expect.objectContaining({ favoriteUid: null, effort: 'high' }),
    );
    await act(async () => {
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
    });
    expect(onEffortChange).toHaveBeenCalledTimes(1);
    await act(async () => {
      reject(new Error('draft write failed'));
    });
    expect(onDismiss).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
    });
    expect(onEffortChange).toHaveBeenCalledTimes(2);
    await act(async () => {
      reject(new Error('draft write failed'));
    });
  });
});

describe('global default A contract', () => {
  it.each([false, ['pi'] as const])('hides Fast when this entry cannot dispatch it (%s)', async (fastModeConfigurable) => {
    const select = vi.fn();
    renderPanel({ vendorKey: 'codex', modelId: 'gpt-5.5', currentProviderId: 'xd',
      onUnifiedSelect: select, onFastModeChange: undefined, fastModeConfigurable });
    const flyout = await openRowFlyout('GPT-5.5');
    expect(speedRadio(flyout, 'fast')).toBeNull();
    await act(async () => { fireEvent.click(rowFor('GPT-5.5')); });
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ engine: 'codex', fast: false }));
  });

  it('defaults to A and limits a model-only settings field to its writable Harness', async () => {
    const change = vi.fn();
    const { container } = renderPanel({ vendorKey: 'cc', onProviderChange: change,
      onFastModeChange: undefined });
    expect(container.querySelector('[data-unified-model-panel]')).not.toBeNull();
    await act(async () => { fireEvent.click(rowFor('GPT-5.5')); });
    // The same model also has Codex/high/Fast, but this field can only write cc.
    expect(change).toHaveBeenLastCalledWith('xd', 'gpt-5.5', 'medium', false);
  });

  it('respects the authoritative allowlist and awaits automatic-route writes', async () => {
    const dismiss = vi.fn();
    const follow = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    renderPanel({ providersOverride: [], followSession: { active: false, label: 'Automatic', onFollow: follow }, onDismiss: dismiss });
    expect(screen.queryByText('Opus 5')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText('Automatic')); });
    expect(dismiss).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByText('Automatic')); });
    expect(dismiss).toHaveBeenCalledTimes(1);
  });
});

describe('settings configuration without shared memory', () => {
  it('applies a non-selected model with its effort and Fast, keeping the menu open on success or failure', async () => {
    const change = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const dismiss = vi.fn();
    renderPanel({ vendorKey: 'codex', modelId: 'gpt-5.6', currentProviderId: 'openai',
      onProviderChange: change, onDismiss: dismiss, modelMemory: undefined });
    const flyout = await openRowFlyout('GPT-5.5');
    const slider = flyout.querySelector('[role="slider"]') as HTMLElement;
    await act(async () => { fireEvent.keyDown(slider, { key: 'ArrowLeft' }); });
    expect(change).toHaveBeenLastCalledWith('xd', 'gpt-5.5', 'low', false);
    expect(screen.getByTestId('unified-model-config-flyout')).toBe(flyout);
    await act(async () => { fireEvent.keyDown(slider, { key: 'ArrowLeft' }); });
    expect(change).toHaveBeenCalledTimes(2);
    expect(dismiss).not.toHaveBeenCalled();
    expect(screen.getByTestId('unified-model-config-flyout')).toBe(flyout);
    const fast = speedRadio(flyout, 'fast') as HTMLElement;
    await act(async () => { fireEvent.click(fast); });
    expect(change).toHaveBeenLastCalledWith('xd', 'gpt-5.5', 'high', true);
    expect(dismiss).not.toHaveBeenCalled();
  });
});

// #4286: the old Worker form mocked ModelSelector and selectWorkerModels, so it could
// not detect SSH removing Pi from the visible union. Unit/jsdom exercises the real
// popover -> picker -> onCreate route, plus its existing SSH and empty-set guards.
describe('Worker creation with the real model picker', () => {
  const originalProviders = providersRef.providers;
  const apiModel = { id: 'kimi-k2.5', name: 'Worker Pi API', contextWindow: 200000,
    efforts: ['high'], defaultEffort: 'high' };
  const subscriptionModels = [
    { ...apiModel, id: 'chatgpt/gpt-5.6', name: 'Worker ChatGPT subscription' },
    { ...apiModel, id: 'xai/grok-4', name: 'Worker xAI subscription' },
  ];
  const bridgedModel = { ...apiModel, id: 'bridge-only', name: 'Worker local Chat bridge' };

  beforeEach(() => {
    window.localStorage.removeItem('workerCreationPrefs');
    window.localStorage.removeItem('xdt:modelPickerLayout:v1');
    providersRef.providers = [
      { id: 'worker-api', name: 'Worker API', source: 'user', connected: true, auth: { method: 'api-key' },
        agents: ['pi'], routing: { pi: {} }, models: { pi: [apiModel] } },
      { id: 'worker-subscription', name: 'Worker subscriptions', source: 'builtin', connected: true, auth: { method: 'api-key' },
        agents: ['pi'], routing: { pi: {} }, models: { pi: subscriptionModels } },
      { id: 'worker-bridge', name: 'Worker bridge', source: 'user', connected: true, auth: { method: 'api-key' },
        agents: ['codex'], routing: { codex: { wireProtocol: 'openai-chat' } },
        models: { codex: [bridgedModel] } },
    ];
    for (const [agent, models] of Object.entries({ pi: [apiModel, ...subscriptionModels], codex: [bridgedModel] })) {
      workerCapabilities.byAgent[agent] = {
        hasFastMode: false, effortLevels: [], permissionModes: [],
        availableModels: models.map(({ name, ...model }) => ({ ...model, displayName: name })),
      };
    }
  });
  afterEach(() => {
    providersRef.providers = originalProviders;
    workerCapabilities.byAgent = {};
    window.localStorage.removeItem('workerCreationPrefs');
    window.localStorage.removeItem('xdt:modelPickerLayout:v1');
  });

  function renderWorker(sshRemote: boolean, onCreate = vi.fn()) {
    const view = render(<MemoryRouter><ConfirmDialogProvider>
      <CreateWorkerPopover open sshRemote={sshRemote} onClose={vi.fn()} onCreate={onCreate} />
    </ConfirmDialogProvider></MemoryRouter>);
    fireEvent.click(view.baseElement.querySelector('button[aria-haspopup="listbox"]')!);
    return onCreate;
  }

  it.each([true, false])('selects and submits a Pi API route (SSH: %s)', async (sshRemote) => {
    const onCreate = renderWorker(sshRemote);
    const list = await screen.findByRole('listbox');
    const allTab = document.querySelector<HTMLElement>('[data-rail-item="all"]');
    if (allTab && allTab.getAttribute('aria-pressed') !== 'true') fireEvent.click(allTab);
    for (const restricted of [...subscriptionModels, bridgedModel]) {
      expect(within(list).queryByText(restricted.name) !== null).toBe(!sshRemote);
    }
    await act(async () => { fireEvent.click(within(list).getByText(apiModel.name)); });
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.submit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      agent: 'pi', model: apiModel.id, providerId: 'worker-api', effort: 'high', fast: undefined,
    })));
  });

  it('cannot submit an SSH Worker when only prohibited routes remain', async () => {
    providersRef.providers = providersRef.providers.slice(1);
    const onCreate = renderWorker(true);
    const list = await screen.findByRole('listbox');
    expect(within(list).queryByText(apiModel.name)).toBeNull();
    for (const restricted of [...subscriptionModels, bridgedModel]) {
      expect(within(list).queryByText(restricted.name)).toBeNull();
    }
    fireEvent.keyDown(list, { key: 'Escape' });
    const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(submit);
    expect(onCreate).not.toHaveBeenCalled();
  });
});

// Teammate settings and Worker creation use the real picker, including portaled config.
vi.mock('@/hooks/useAvailableAgents', () => ({
  useModelPickerAgents: () => ['claude-code', 'codex', 'pi'],
  useAvailableAgents: () => ({
  availableVendors: new Set(['cc', 'codex', 'pi']), loaded: true,
}) }));
vi.mock('@/features/bots/botStore', () => ({ useBotProfiles: () => [], hasLoadedBotProfiles: () => true, ensureBotProfilesLoaded: async () => {}, getEffectiveBotModelSettings: () => ({
  model: 'claude-opus-5', providerId: 'anthropic', effort: 'medium', fastMode: false,
}) }));
vi.mock('@/features/bots/botPronounContext', () => ({ useBotTranslation: () => ({ t: (key: string) => key }) }));

describe('teammate settings selected location catalog', () => {
  const originalProviders = providersRef.providers;
  const share = 'share:settings-test';
  const models = [
    { id: 'google/gemini-4-argon', name: 'Shared Gemini', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' },
    { id: 'gpt-6.1-terra', name: 'Shared Terra', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' },
  ];
  beforeEach(() => {
    remoteProvidersRef.providers = [{
      id: 'xd', name: 'Shared gateway', source: 'builtin', connected: true, remoteInvocationEnabled: true,
      agents: ['codex'], auth: { method: 'api-key' }, routing: { codex: {} },
      models: { codex: models },
    }];
    workerCapabilities.byAgent.codex = {
      availableModels: models.map(({ name, ...model }) => ({ ...model, displayName: name })),
      hasFastMode: false, effortLevels: [], permissionModes: [],
    };
  });
  afterEach(() => {
    providersRef.providers = originalProviders;
    remoteProvidersRef.providers = [];
    workerCapabilities.byAgent = {};
  });

  // 伙伴只用一个模型(2026-11-26)：原先也测备用位置，备用取消后只剩主模型这一处。
  it('shows shared-only Gemini and Terra in the model picker', async () => {
    for (const model of models) {
      const route = { harness: 'codex' as const, providerId: 'xd', model: model.id,
        effort: 'high', fastMode: false, agentDeviceId: share };
      const view = render(<BotModelChainEditor value={[route]} onChange={vi.fn()} />);
      const picker = view.container.querySelectorAll('button[aria-haspopup="listbox"]')[0]!;
      expect(picker.textContent).toContain(model.name);
      expect(picker.textContent).not.toContain('settings.auxiliaryModels.unavailable');
      expect(picker.getAttribute('title')).toContain(model.name);
      expect(picker.textContent).toContain('高');
      fireEvent.click(picker);
      const menu = await screen.findByRole('listbox');
      expect(within(menu).getAllByText(model.name).length).toBeGreaterThan(0);
      view.unmount();
    }
  });

  it('uses the selected shared name rather than a same-ID local model', () => {
    const model = models[0]!;
    providersRef.providers = [{
      id: 'xd', name: 'Local gateway', source: 'builtin', connected: true,
      agents: ['codex'], auth: { method: 'api-key' }, routing: { codex: {} },
      models: { codex: [{ ...model, name: 'Local Gemini', efforts: ['low'], defaultEffort: 'low' }] },
    }];
    const view = render(<BotModelChainEditor value={[{ harness: 'codex', providerId: 'xd', model: model.id,
      effort: 'high', fastMode: false, agentDeviceId: share }]} onChange={vi.fn()} />);
    const picker = view.container.querySelector('button[aria-haspopup="listbox"]')!;
    expect(picker.textContent).toContain('Shared Gemini');
    expect(picker.textContent).not.toContain('Local Gemini');
    expect(picker.textContent).toContain('高');
  });
});

describe('Teammate settings with the real model picker', () => {
  // PR #11683 reviews (model-groups.md §6.2), unit, real editor + picker in a controlled form like the settings
  // pages: picking a group records it at once (an immediate Create keeps it); the preview only swaps in the group's
  // source while the entry still holds that group. Minimal inputs: resolve late after re-picking the same plain model.
  it('records a model group at once, fills in its source from the preview, and drops a late preview after a plain pick', async () => {
    type Route = { harness: 'codex'; providerId: string; model: string; effort: string; fastMode: boolean; modelGroup?: string };
    const route: Route = { harness: 'codex', providerId: 'xd', model: 'gpt-5.5', effort: 'high', fastMode: false };
    const previews: Array<(value: unknown) => void> = [];
    let previewing = false;
    vi.stubGlobal('electronAPI', { ...window.electronAPI, modelGroups: {
      get: vi.fn(async () => ({ routes: [{ id: 'grp', name: 'Late group', strategy: 'order',
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.6' }] }] })),
      // The open picker also reads each route's balance through the same look-only resolve (mixed balance on the rail,
      // 2026-11-30); only what is asked once a group has been picked is the preview this test holds back.
      resolve: vi.fn(() => (previewing ? new Promise((resolve) => { previews.push(resolve); }) : Promise.resolve(null))),
    } });
    // The client caches the config per account: leave it empty for the following tests.
    onTestFinished(async () => {
      vi.stubGlobal('electronAPI', { ...window.electronAPI, modelGroups: { get: async () => ({ routes: [] }) } });
      await act(async () => { await refreshModelGroups(); });
    });
    const routed = { outcome: 'routed', groupName: 'Late group', route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.6', effort: 'low' },
      modelName: 'GPT-5.6', sourceName: 'OpenAI', why: 'order', quota: null, trace: [] };
    const saved: Route[][] = [];
    let setChain!: (next: Route[]) => void;
    function Form() {
      const [chain, setState] = React.useState<Route[]>([route]);
      setChain = setState;
      return <BotModelChainEditor value={chain} onChange={(next) => { saved.push(next as Route[]); setState(next as Route[]); }} />;
    }
    const view = render(<Form />);
    const chooseGroup = async () => {
      previewing = false;
      fireEvent.click(view.container.querySelector('button[aria-haspopup="listbox"]')!);
      const rail = await waitFor(() => {
        const item = document.querySelector('[data-rail-item="model-groups"]');
        if (!item) throw new Error('model groups rail not shown');
        return item;
      });
      await act(async () => fireEvent.click(rail));
      previewing = true;
      await act(async () => fireEvent.click(screen.getByText('Late group')));
    };

    await chooseGroup();
    // Recorded before the preview returns: submitting now keeps the group, with the previous model as its fallback.
    expect(saved.at(-1)).toEqual([{ ...route, modelGroup: 'grp' }]);
    await act(async () => previews.shift()!(routed));
    // The group's effort comes with its source; the previous model's 'high' is not kept (review r4640307228).
    expect(saved.at(-1)).toEqual([expect.objectContaining({ providerId: 'openai', model: 'gpt-5.6', effort: 'low', modelGroup: 'grp' })]);

    await act(async () => setChain([route]));
    await chooseGroup();
    const count = saved.length;
    // The same plain model is picked again before the preview returns: the final chain equals the original one.
    await act(async () => setChain([route]));
    await act(async () => previews.shift()!(routed));
    expect(saved.length).toBe(count);
  });

  // PR #11683 review r4640307222, unit, real editor + picker: the "choose a model first" page starts with no entry
  // and drops changes without a model, so recording the group alone is lost; the preview must create the entry.
  // Minimal input: an empty chain and a routed preview.
  it('creates the first entry from the group preview when the chain is empty', async () => {
    vi.stubGlobal('electronAPI', { ...window.electronAPI, modelGroups: {
      get: vi.fn(async () => ({ routes: [{ id: 'grp', name: 'First group', strategy: 'order',
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.6' }] }] })),
      resolve: vi.fn(async () => ({ outcome: 'routed', groupName: 'First group', route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.6', effort: 'low' },
        modelName: 'GPT-5.6', sourceName: 'OpenAI', why: 'order', quota: null, trace: [] })),
    } });
    onTestFinished(async () => {
      vi.stubGlobal('electronAPI', { ...window.electronAPI, modelGroups: { get: async () => ({ routes: [] }) } });
      await act(async () => { await refreshModelGroups(); });
    });
    const saved: unknown[][] = [];
    function Form() {
      const [chain, setState] = React.useState<Array<{ model: string }>>([]);
      return <BotModelChainEditor value={chain as never} onChange={(next) => {
        if (!next[0]?.model) return; // like BotsHomeView's model-selection page
        saved.push(next); setState(next);
      }} />;
    }
    const view = render(<Form />);
    fireEvent.click(view.container.querySelector('button[aria-haspopup="listbox"]')!);
    const rail = await waitFor(() => {
      const item = document.querySelector('[data-rail-item="model-groups"]');
      if (!item) throw new Error('model groups rail not shown');
      return item;
    });
    await act(async () => fireEvent.click(rail));
    await act(async () => fireEvent.click(screen.getByText('First group')));
    await waitFor(() => expect(saved.at(-1)).toEqual([expect.objectContaining({
      harness: 'codex', providerId: 'openai', model: 'gpt-5.6', effort: 'low', modelGroup: 'grp' })]));
  });

  // model-groups.md §6.2, user 2026-11-20「漏了补全客户端」, unit, real editor + picker: editing a companion on
  // another computer offers that computer's groups (from its settings form). Choosing one only records it — that
  // computer fills the source on save — and there is no manage entry for this computer's settings.
  it('offers the host computer\'s groups for a remote companion and records a choice without a local preview', async () => {
    const route = { harness: 'codex' as const, providerId: 'xd', model: 'gpt-5.5', effort: 'high', fastMode: false };
    const resolve = vi.fn();
    vi.stubGlobal('electronAPI', { ...window.electronAPI, modelGroups: { get: vi.fn(async () => ({ routes: [] })), resolve } });
    const hostModelGroups = { routes: [{ id: 'host-grp', name: 'Host group', strategy: 'order' as const,
      candidates: [{ agentKind: 'pi' as const, providerId: 'xd', model: 'a' }] }] };
    const change = vi.fn();
    const view = render(<BotModelChainEditor deviceId="mac-2" hostModelGroups={hostModelGroups} value={[route]} onChange={change} />);
    fireEvent.click(view.container.querySelector('button[aria-haspopup="listbox"]')!);
    const rail = await waitFor(() => {
      const item = document.querySelector('[data-rail-item="model-groups"]');
      if (!item) throw new Error('model groups rail not shown');
      return item;
    });
    await act(async () => fireEvent.click(rail));
    expect(document.querySelector('[data-model-groups-manage]')).toBeNull();
    await act(async () => fireEvent.click(screen.getByText('Host group')));
    expect(change).toHaveBeenLastCalledWith([{ ...route, modelGroup: 'host-grp' }]);
    expect(resolve).not.toHaveBeenCalled();
  });

  // PR #11683 review r4641455507, unit, real editor + picker: a companion on another computer with no model yet
  // (backups were removed 2026-11-26; this was first written for a new backup) must still reach the form when a host
  // group is chosen — the host replaces the placeholder source on save. Minimal input: empty chain, pick a host group.
  it('submits a host model group chosen for a remote companion that has no model yet', async () => {
    vi.stubGlobal('electronAPI', { ...window.electronAPI, modelGroups: { get: vi.fn(async () => ({ routes: [] })), resolve: vi.fn() } });
    const hostModelGroups = { routes: [{ id: 'host-grp', name: 'Host group', strategy: 'order' as const, effort: 'low',
      candidates: [{ agentKind: 'codex' as const, providerId: 'host-openai', model: 'gpt-6', off: true },
        { agentKind: 'codex' as const, providerId: 'host-xd', model: 'gpt-5.6' }] }] };
    const change = vi.fn();
    const view = render(<BotModelChainEditor deviceId="mac-2" hostModelGroups={hostModelGroups} value={[]} onChange={change} />);
    fireEvent.click(view.container.querySelector('button[aria-haspopup="listbox"]')!);
    const rail = await waitFor(() => {
      const item = document.querySelector('[data-rail-item="model-groups"]');
      if (!item) throw new Error('model groups rail not shown');
      return item;
    });
    await act(async () => fireEvent.click(rail));
    await act(async () => fireEvent.click(screen.getByText('Host group')));
    expect(change).toHaveBeenLastCalledWith([expect.objectContaining({
      harness: 'codex', providerId: 'host-xd', model: 'gpt-5.6', effort: 'low', modelGroup: 'host-grp' })]);
  });

  // PR #11683 review r4641455511, unit, real editor + picker: switching an entry from one group to another whose
  // preview finds nothing keeps the group it had, instead of leaving a plain model. Minimal input: G1 entry, G2 unavailable.
  it('keeps the previous group when another group has nothing usable', async () => {
    const route = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.6', effort: 'low', fastMode: false, modelGroup: 'g1' };
    vi.stubGlobal('electronAPI', { ...window.electronAPI, modelGroups: {
      get: vi.fn(async () => ({ routes: [
        { id: 'g1', name: 'Day group', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.6' }] },
        { id: 'g2', name: 'Empty group', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'gone', model: 'x' }] }] })),
      resolve: vi.fn(async () => ({ outcome: 'none', groupName: 'Empty group', trace: [] })),
    } });
    onTestFinished(async () => {
      vi.stubGlobal('electronAPI', { ...window.electronAPI, modelGroups: { get: async () => ({ routes: [] }) } });
      await act(async () => { await refreshModelGroups(); });
    });
    const saved: unknown[][] = [];
    function Form() {
      const [chain, setState] = React.useState<typeof route[]>([route]);
      return <BotModelChainEditor value={chain} onChange={(next) => { saved.push(next); setState(next as typeof route[]); }} />;
    }
    const view = render(<Form />);
    fireEvent.click(view.container.querySelector('button[aria-haspopup="listbox"]')!);
    const rail = await waitFor(() => {
      const item = document.querySelector('[data-rail-item="model-groups"]');
      if (!item) throw new Error('model groups rail not shown');
      return item;
    });
    await act(async () => fireEvent.click(rail));
    await act(async () => fireEvent.click(await screen.findByText('Empty group')));
    await waitFor(() => expect(saved.at(-1)).toEqual([route]));
  });

  // #10207, unit: existing picker tests only supplied ready catalogs. A missing local
  // snapshot must show loading, then update the open picker without rewriting the
  // saved route. The real BotModelChainEditor -> ModelRouteSelector -> ModelSelector
  // -> UnifiedModelPanel path runs here; only the catalog input is controlled.
  it('shows a pending local catalog and updates the open teammate picker when it becomes ready', async () => {
    const readyProviders = providersRef.providers;
    const route = { harness: 'codex' as const, providerId: 'xd', model: 'gpt-5.5', effort: 'high', fastMode: false };
    const change = vi.fn();
    providersRef.providers = [];
    providersRef.loading = true;
    onTestFinished(() => { providersRef.providers = readyProviders; providersRef.loading = false; });
    const view = render(<BotModelChainEditor value={[route]} onChange={change} />);
    const picker = view.container.querySelector('button[aria-haspopup="listbox"]')!;
    fireEvent.click(picker);
    expect((await screen.findByRole('status')).textContent).toContain('newChat.modelSelector.trigger.loading');
    expect(screen.queryByText('无匹配模型')).toBeNull();
    expect(change).not.toHaveBeenCalled();

    providersRef.providers = readyProviders;
    providersRef.loading = false;
    view.rerender(<BotModelChainEditor value={[route]} onChange={change} />);
    expect(picker.textContent).toContain('GPT-5.5');
    expect(screen.queryByText('newChat.modelSelector.trigger.loading')).toBeNull();
    expect(rowFor('GPT-5.5')).toBeTruthy();
    expect(change).not.toHaveBeenCalled();

    // The same mounted picker loses its usable snapshot on an owner switch.
    providersRef.providers = [];
    providersRef.loading = true;
    view.rerender(<BotModelChainEditor value={[route]} onChange={change} />);
    expect(screen.getByRole('status').textContent).toContain('newChat.modelSelector.trigger.loading');
    expect(screen.queryByText('GPT-5.6')).toBeNull();
    providersRef.providers = readyProviders;
    providersRef.loading = false;
    view.rerender(<BotModelChainEditor value={[route]} onChange={change} />);
    await act(async () => { fireEvent.click(document.querySelector('[data-rail-item="all"]')!); });
    await act(async () => { fireEvent.click(within(rowFor('GPT-5.6')).getByText('GPT-5.6')); });
    expect(change).toHaveBeenLastCalledWith([expect.objectContaining({ providerId: 'openai', model: 'gpt-5.6' })]);
  });

  it('keeps a successful empty local catalog distinct from an initial failure and retry', async () => {
    const readyProviders = providersRef.providers;
    providersRef.providers = [];
    onTestFinished(() => {
      providersRef.providers = readyProviders;
      providersRef.loading = false;
      providersRef.error = null;
      providersRef.refetch.mockClear();
    });
    const route = { harness: 'codex' as const, providerId: 'xd', model: 'gpt-5.5', effort: 'high', fastMode: false };
    const change = vi.fn();
    const view = render(<BotModelChainEditor value={[route]} onChange={change} />);
    fireEvent.click(view.container.querySelector('button[aria-haspopup="listbox"]')!);
    expect(await screen.findByText('无匹配模型')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();

    providersRef.loading = true;
    providersRef.error = { reason: 'owner-pending' };
    view.rerender(<BotModelChainEditor value={[route]} onChange={change} />);
    expect(screen.getByRole('status').textContent).toContain('settings.providers.catalogRecovery.pending');
    expect(screen.queryByText('无匹配模型')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.providers.catalogRecovery.retry' })); });
    expect(providersRef.refetch).toHaveBeenCalledOnce();

    providersRef.error = null;
    providersRef.loading = false;
    providersRef.providers = readyProviders;
    view.rerender(<BotModelChainEditor value={[route]} onChange={change} />);
    expect(rowFor('GPT-5.5')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    expect(change).not.toHaveBeenCalled();
  });

  it('keeps the healthy local catalog selectable when another model source is offline', async () => {
    const select = vi.fn();
    renderPanel({ unifiedPanel: true, onUnifiedSelect: select,
      remoteAgent: { devices: [{ deviceId: 'offline-computer', name: 'Offline computer' }], selectedDeviceId: null },
    });
    expect(screen.queryByText('newChat.modelSelector.trigger.loading')).toBeNull();
    await act(async () => { fireEvent.click(within(rowFor('GPT-5.5')).getByText('GPT-5.5')); });
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'xd', modelId: 'gpt-5.5' }));
  });

  it('opens the real config and saves the selected source, harness, effort and Fast as one route', async () => {
    const change = vi.fn();
    function Editor() {
      const [routes, setRoutes] = React.useState<React.ComponentProps<typeof BotModelChainEditor>['value']>([{
        harness: 'claude', providerId: 'anthropic', model: 'claude-opus-5', effort: 'medium', fastMode: false,
      }]);
      return <BotModelChainEditor value={routes} onChange={(next) => { change(next); setRoutes(next); }} />;
    }
    const view = render(<Editor />);
    fireEvent.click(view.container.querySelector('button[aria-haspopup="listbox"]')!);
    await screen.findByRole('listbox');
    await act(async () => { fireEvent.click(document.querySelector('[data-rail-item="all"]')!); });
    const flyout = await openRowFlyout('GPT-5.5');
    const fast = await waitFor(() => { const radio = speedRadio(flyout, 'fast'); expect(radio).not.toBeNull(); return radio!; });
    await act(async () => { fireEvent.click(fast); });
    await act(async () => { fireEvent.keyDown(within(flyout).getByRole('slider'), { key: 'ArrowLeft' }); });
    await act(async () => { fireEvent.click(within(rowFor('GPT-5.5')).getByText('GPT-5.5')); });
    await waitFor(() => expect(change).toHaveBeenCalled());
    expect(change).toHaveBeenLastCalledWith([expect.objectContaining({
      harness: 'codex', providerId: 'xd', model: 'gpt-5.5', effort: 'low', fastMode: true,
    })]);
  });
});

// 原为备用模型的 Harness 选择；伙伴只用一个模型(2026-11-26)后改测这唯一的模型。
it('teammate model exposes supported Harness choices', async () => {
  const change = vi.fn();
  function Editor() {
    const [routes, setRoutes] = React.useState<React.ComponentProps<typeof BotModelChainEditor>['value']>([{ harness: 'codex', providerId: 'xd', model: 'gpt-5.5', effort: 'medium', fastMode: false }]);
    return <BotModelChainEditor value={routes} onChange={(next) => { change(next); setRoutes(next); }} />;
  }
  const view = render(<Editor />);
  fireEvent.click(view.container.querySelector('button[aria-haspopup="listbox"]')!);
  await screen.findByRole('listbox');
  await act(async () => { fireEvent.click(document.querySelector('[data-rail-item="all"]')!); });
  const flyout = await openRowFlyout('GPT-5.6');
  const cc = flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement;
  const codex = flyout.querySelector('[data-engine-capsule="codex"]');
  expect(cc).toBeTruthy(); expect(codex).toBeTruthy();
  await act(async () => { fireEvent.click(cc); });
  await act(async () => { fireEvent.click(within(rowFor('GPT-5.6')).getByText('GPT-5.6')); });
  expect(change).toHaveBeenLastCalledWith([expect.objectContaining({ harness: 'claude', providerId: 'openai', model: 'chatgpt/gpt-5.6' })]);
});

describe('harness configuration keeps the model menu open', () => {
  it.each(['success', 'cancel', 'error'] as const)('%s keeps both menus available', async (outcome) => {
    let finish!: (value: boolean) => void;
    let fail!: (error: Error) => void;
    const change = vi.fn(() => new Promise<boolean>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    }));
    function Picker() {
      const [pendingTarget, setPendingTarget] = React.useState<'claude-code' | undefined>();
      return <ModelSelector purpose="chat" remoteAgent={undefined}
        modelId="gpt-5.5" effort="high" vendorKey="codex"
        currentProviderId="xd" onModelChange={vi.fn()} onEffortChange={vi.fn()}
        sessionEngineFilter={{
          currentAgent: 'codex',
          runtimeAgent: 'codex',
          pendingTarget,
          onCrossEngineSelect: async ({ targetAgent }) => {
            const applied = await change();
            if (applied) setPendingTarget(targetAgent === 'claude-code' ? targetAgent : undefined);
            return applied;
          },
        }}
      />;
    }
    render(<Picker />);
    await act(async () => { fireEvent.click(screen.getByRole('button')); });
    await act(async () => { fireEvent.click((document.querySelector('[data-rail-item="all"]') as HTMLElement)); });
    const flyout = await openRowFlyout('GPT-5.5');
    await act(async () => {
      fireEvent.click(flyout.querySelector('[data-engine-capsule="cc"]') as HTMLElement);
    });
    expect(change).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('listbox')).toBeTruthy();
    await act(async () => {
      if (outcome === 'error') fail(new Error('switch failed'));
      else finish(outcome === 'success');
    });
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(screen.getByTestId('unified-model-config-flyout')).toBeTruthy();
    if (outcome === 'success') {
      expect(screen.getByTestId('unified-model-config-flyout')
        .querySelector('[data-engine-capsule="cc"]')?.getAttribute('aria-pressed')).toBe('true');
      // Switching back must clear the pending intent through the same transaction.
      await act(async () => {
        fireEvent.click(screen.getByTestId('unified-model-config-flyout')
          .querySelector('[data-engine-capsule="codex"]') as HTMLElement);
      });
      expect(change).toHaveBeenCalledTimes(2);
      await act(async () => { finish(true); });
    }
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(screen.getByTestId('unified-model-config-flyout')
      .querySelector('[data-engine-capsule="codex"]')?.getAttribute('aria-pressed')).toBe('true');
  });
});

// 外层 ModelSelector 打开的面板必须把「当前选中的是哪条收藏」带进去(2026-10-10 @greptileai P1:
// 上一次修复的注释把那行的属性透传一起注释掉了,面板恒收到 selectedFavoriteUid=null)。
describe('外层 ModelSelector · 取消当前选中的收藏先应用默认配置', () => {
  it('selectedFavoriteUid 透传到面板:删它是回落默认 + 清锚点,不是直接删记录', async () => {
    const uid = addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'cc', effort: 'low' });
    const onUnifiedSelect = vi.fn();
    const onSessionFavoriteAnchorChange = vi.fn();
    function Picker() {
      return (
        <ModelSelector purpose="chat" remoteAgent={undefined}
          modelId="gpt-5.5"
          effort="low"
          fastMode={false}
          vendorKey="cc"
          currentProviderId="xd"
          onModelChange={vi.fn()}
          onEffortChange={vi.fn()}
          onUnifiedSelect={onUnifiedSelect}
          onSessionFavoriteAnchorChange={onSessionFavoriteAnchorChange}
          selectedFavoriteUid={uid}
        />
      );
    }
    render(<Picker />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button'));
    });
    const star = within(screen.getAllByRole('group')[0]).getByRole('button', { name: '取消收藏' });
    await act(async () => {
      fireEvent.click(star);
    });
    // 属性丢了只会走到「直接删记录」那一支:没有先应用默认配置,也不清锚点。
    expect(onUnifiedSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      engine: 'codex',
      effort: 'high',
      fast: false,
      favoriteUid: null,
      resetToRecommended: true,
    });
    expect(listModelFavorites()).toHaveLength(0);
  });
});

// 2026-12-02 用户裁决(取代 2026-11-30「停在上次那一格」，model-selector-unified.md §1.6)：
// 每次打开选择器默认定位到当前选中项所在的那一栏（含对应二级菜单）；未选中/跟随默认/当前供应商不在左栏时回落「全部」。
// 同时验证：托管中的自定义路由在列表只亮自定义路由行且停在「智能路由 → 自定义路由」；多账号插件引擎（如 Antigravity）
// 合成的合并路由归进「智能路由」二级页签，同时 Antigravity 本身照常留在左栏。Tier: unit。
describe('统一面板 · 打开时定位到当前选中项所在栏', () => {
  const pressed = () => document.querySelector('[data-rail-item][aria-pressed="true"]')?.getAttribute('data-rail-item');
  const pressedSub = () => document.querySelector('[data-picker-sub-tab][aria-pressed="true"]')?.getAttribute('data-picker-sub-tab');
  const railCell = (key: string) => document.querySelector<HTMLElement>(`[data-rail-item="${key}"]`)!;

  it('每次打开定位到当前选中模型所在供应商栏，不受上次浏览切过的格或 localStorage 影响', async () => {
    window.localStorage.setItem('xdt:modelPickerView:v1', JSON.stringify({ rail: { kind: 'provider', providerId: 'openai' }, subs: {} }));
    const first = renderPanel({ recordRecentUsage: true, currentProviderId: 'anthropic', modelId: 'claude-opus-5' }, { keepInitialRail: true });
    expect(pressed()).toBe('provider:anthropic');
    expect(document.querySelector('[data-group-provider="openai"]')).toBeNull();
    // 用户手动切到别的栏后，不再被拉回。
    await act(async () => { fireEvent.click(railCell('provider:openai')); });
    expect(pressed()).toBe('provider:openai');
    first.unmount();

    // 重开且当前选中仍是 anthropic：重新定位回 anthropic；换选 openai 则定位到 openai。
    const reopenAnthropic = renderPanel({ recordRecentUsage: true, currentProviderId: 'anthropic', modelId: 'claude-opus-5' }, { keepInitialRail: true });
    expect(pressed()).toBe('provider:anthropic');
    reopenAnthropic.unmount();

    const reopenOpenAi = renderPanel({ recordRecentUsage: true, currentProviderId: 'openai', modelId: 'gpt-5.6' }, { keepInitialRail: true });
    expect(pressed()).toBe('provider:openai');
    reopenOpenAi.unmount();

    // 跟随默认 / 当前供应商不在左栏时回落「全部」。
    const fallback = renderPanel({ currentProviderId: 'gone-provider', modelId: 'unknown' }, { keepInitialRail: true });
    expect(pressed()).toBe('all');
    expect(screen.getAllByRole('option').length).toBeGreaterThan(0);
    fallback.unmount();
  });

  it('聚合供应商打开时直接落在当前模型对应的厂商二级页签', () => {
    const prevProviders = providersRef.providers;
    providersRef.providers = [
      ...(prevProviders as ProviderView[]).filter((provider) => provider.id !== 'xd'),
      {
        id: 'xd',
        name: 'Cindy AI',
        source: 'builtin',
        logoKind: 'xd',
        agents: ['claude-code'],
        auth: { method: 'api-key' },
        connected: true,
        routing: { 'claude-code': { enabled: true } },
        models: {
          'claude-code': [
            { id: 'anthropic/claude-opus-5', name: 'Claude Opus 5', group: 'claude', sortOrder: 0, contextWindow: 200_000, efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: false },
            { id: 'openai/gpt-5.6', name: 'GPT-5.6', group: 'gpt', sortOrder: 1, contextWindow: 200_000, efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: false },
            { id: 'google/gemini-3-pro', name: 'Gemini 3 Pro', group: 'gemini', sortOrder: 2, contextWindow: 200_000, efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: false },
          ],
        },
      },
    ];
    onTestFinished(() => { providersRef.providers = prevProviders; });

    renderPanel({ currentProviderId: 'xd', modelId: 'google/gemini-3-pro' }, { keepInitialRail: true });
    expect(pressed()).toBe('provider:xd');
    expect(pressedSub()).toBe('google');
  });

  it('远端/分享任务打开时定位到对应远端供应商栏', () => {
    const shareProviders = [
      { ...(providersRef.providers as ProviderView[]).find((provider) => provider.id === 'anthropic')!, remoteInvocationEnabled: true },
    ] as ProviderView[];
    const prevRemote = remoteProvidersRef.providers;
    remoteProvidersRef.providers = shareProviders;
    onTestFinished(() => { remoteProvidersRef.providers = prevRemote; });

    renderPanel({
      recordRecentUsage: true,
      remoteAgent: { devices: [{ deviceId: 'share:s1', name: '来自朋友的分享' }], selectedDeviceId: 'share:s1' },
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
    }, { keepInitialRail: true });
    expect(pressed()).toBe('remote:share:s1:anthropic');
  });

  it('自定义路由托管时打开停在「智能路由 → 自定义路由」且不亮具体模型；合并插件引擎归进「智能路由」且左栏保留 Antigravity', async () => {
    const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const agyEngine = {
      key: '_root__cindy-antigravity-acp:agy',
      ghostId: '_root__cindy-antigravity-acp',
      harnessId: 'agy',
      providerId: agyProviderId,
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['medium' as const, 'high' as const] }],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: true,
    };
    const config = {
      routes: [
        {
          id: 'my-route',
          name: '顶级主力',
          strategy: 'expiring' as const,
          candidates: [{ agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-opus-5' }],
        },
        {
          id: 'src:agy:gemini-4-neon',
          name: 'Gemini 4 Neon',
          strategy: 'expiring' as const,
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp' as const, providerId: agyProviderId, accountId: 'a1', model: 'gemini-4-neon' },
            { agentKind: 'acp' as const, providerId: agyProviderId, accountId: 'a2', model: 'gemini-4-neon' },
          ],
        },
      ],
      sourceRoutes: [
        {
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'expiring' as const,
          auto: true as const,
          sources: [
            { providerId: agyProviderId, accountId: 'a1' },
            { providerId: agyProviderId, accountId: 'a2' },
          ],
        },
      ],
    };

    // 1) 托管中的自定义智能路由：停在「智能路由 → 自动」（原「自定义路由」改名），且不重复渲染「智能路由」分组标题；
    //    切回 Anthropic 栏时具体模型不再打勾。
    const managedSelection = { type: 'route' as const, id: 'my-route' };
    const managed = renderPanel({
      currentProviderId: 'anthropic',
      modelId: 'claude-opus-5',
      pluginEngines: { engines: [agyEngine], active: null, onSelect: vi.fn() },
      modelGroups: {
        config,
        active: managedSelection,
        managedMeta: { selection: managedSelection, routeName: '顶级主力', isSourceRoute: false, autoSwitch: true },
        onSelect: vi.fn(),
        onPickMerged: vi.fn(),
      },
    }, { keepInitialRail: true });
    expect(pressed()).toBe('model-groups');
    expect(pressedSub()).toBe(':groups');
    expect(document.querySelector('[data-picker-sub-tab=":groups"]')?.textContent).toContain('modelGroups.picker.autoTab');
    expect(document.querySelector('[role="group"][aria-label="modelGroups.title"]')?.textContent).not.toContain('modelGroups.title');
    // Antigravity 本身仍在左栏独立显示，合并路由作为二级页签出现在「智能路由」里。
    expect(document.querySelector(`[data-rail-item="plugin-engine:${agyProviderId}"]`)).toBeTruthy();
    expect(document.querySelector('[data-picker-sub-tab="sroute:auto:antigravity"]')).toBeTruthy();
    // 切到 Anthropic 栏，底下被路由挑出的 claude-opus-5 不再显示选中态。
    await act(async () => { fireEvent.click(railCell('provider:anthropic')); });
    expect(rowFor('Opus 5').getAttribute('aria-selected')).toBe('false');
    managed.unmount();

    // 2) 选中 Antigravity 合并路由下的模型时，打开直接定位到「智能路由 → Antigravity 合并路由」二级页签。
    const mergedSelection = { type: 'route' as const, id: 'src:agy:gemini-4-neon' };
    const mergedAgy = renderPanel({
      currentProviderId: agyProviderId,
      modelId: 'gemini-4-neon',
      pluginEngines: {
        engines: [agyEngine],
        active: { providerId: agyProviderId, modelId: 'gemini-4-neon', effort: 'high' },
        onSelect: vi.fn(),
      },
      modelGroups: {
        config,
        active: mergedSelection,
        managedMeta: { selection: mergedSelection, routeName: 'Antigravity', isSourceRoute: true, autoSwitch: true },
        onSelect: vi.fn(),
        onPickMerged: vi.fn(),
      },
    }, { keepInitialRail: true });
    expect(pressed()).toBe('model-groups');
    expect(pressedSub()).toBe('sroute:auto:antigravity');
    expect(document.querySelector(`[data-rail-item="plugin-engine:${agyProviderId}"]`)).toBeTruthy();
    mergedAgy.unmount();

    // 3) 直接选 Antigravity 插件引擎（无合并路由绑定）时，打开直接定位到左栏 Antigravity 格。
    const directAgy = renderPanel({
      currentProviderId: agyProviderId,
      modelId: 'gemini-4-neon',
      pluginEngines: {
        engines: [agyEngine],
        active: { providerId: agyProviderId, modelId: 'gemini-4-neon', effort: 'high' },
        onSelect: vi.fn(),
      },
      modelGroups: {
        config,
        active: null,
        managedMeta: null,
        onSelect: vi.fn(),
        onPickMerged: vi.fn(),
      },
    }, { keepInitialRail: true });
    expect(pressed()).toBe(`plugin-engine:${agyProviderId}`);
    directAgy.unmount();
  });

  it('「智能路由 → 全部」置顶显示这一格里的收藏，不混入其它供应商的收藏', async () => {
    const config = {
      routes: [
        { id: 'my-route', name: '顶级主力', strategy: 'expiring' as const,
          candidates: [{ agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-opus-5' }] },
        { id: 'src:gpt-5.6', name: 'GPT-5.6', strategy: 'expiring' as const,
          parent: { id: 'auto:openai', name: 'OpenAI' },
          candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.6' }] },
      ],
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring' as const, auto: true as const,
        sources: [{ providerId: 'openai' }] }],
    };
    const routeUid = addModelFavorite({ providerId: 'sroute:auto:openai', modelId: 'gpt-5.6', agent: 'codex' });
    const otherUid = addModelFavorite({ providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc' });
    renderPanel({ modelGroups: { config, active: null, onSelect: vi.fn(), onPickMerged: vi.fn() } });
    await act(async () => { fireEvent.click(railCell('model-groups')); });
    expect(pressedSub()).toBe(':all');

    const routeFavorite = document.querySelector<HTMLElement>(`[data-unified-anchor="fav::${routeUid}"]`);
    expect(routeFavorite).toBeTruthy();
    expect(document.querySelector(`[data-unified-anchor="fav::${otherUid}"]`)).toBeNull();
    // 收藏压在自己排的路由与合并后的供应商分组之前。
    const customRoute = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((row) => row.textContent?.includes('顶级主力'));
    const mergedRow = document.querySelector<HTMLElement>('[data-unified-anchor="model::sroute:auto:openai::gpt-5.6"]');
    expect(customRoute && mergedRow).toBeTruthy();
    expect(routeFavorite!.compareDocumentPosition(customRoute!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(routeFavorite!.compareDocumentPosition(mergedRow!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('「智能路由 → 全部」收藏里列合并后插件引擎的模型，不列没合并的插件引擎', async () => {
    const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const otherProviderId = 'acp-plugin:_root__other-acp:oth';
    const engineOf = (providerId: string, name: string, modelId: string) => {
      const [, ghostId, harnessId] = providerId.split(':');
      return {
        key: `${ghostId}:${harnessId}`, ghostId: ghostId!, harnessId: harnessId!, providerId, name,
        availability: { state: 'available' as const },
        models: [{ id: modelId, displayName: modelId, efforts: ['medium' as const, 'high' as const] }],
        permissionModes: [], defaultPermissionMode: 'ask' as const, defaultModelAllowed: true,
      };
    };
    const config = {
      routes: [{
        id: 'src:agy:gemini-4-neon', name: 'Gemini 4 Neon', strategy: 'expiring' as const,
        parent: { id: 'auto:antigravity', name: 'Antigravity' },
        candidates: [
          { agentKind: 'acp' as const, providerId: agyProviderId, accountId: 'a1', model: 'gemini-4-neon' },
          { agentKind: 'acp' as const, providerId: agyProviderId, accountId: 'a2', model: 'gemini-4-neon' },
        ],
      }],
      sourceRoutes: [{
        id: 'auto:antigravity', name: 'Antigravity', strategy: 'expiring' as const, auto: true as const,
        sources: [{ providerId: agyProviderId, accountId: 'a1' }, { providerId: agyProviderId, accountId: 'a2' }],
      }],
    };
    renderPanel({
      pluginEngines: {
        engines: [engineOf(agyProviderId, 'Antigravity', 'gemini-4-neon'), engineOf(otherProviderId, 'Other', 'oth-1')],
        active: null,
        onSelect: vi.fn(),
      },
      modelGroups: { config, active: null, onSelect: vi.fn(), onPickMerged: vi.fn() },
    });
    const star = (rowKey: string) => {
      const row = document.querySelector<HTMLElement>(`[data-plugin-engine-model="${rowKey}"]`);
      expect(row).toBeTruthy();
      const button = row!.querySelector<HTMLElement>('[aria-label="存为收藏"]');
      expect(button).toBeTruthy();
      return button!;
    };
    // 在「智能路由 → 全部」收藏合并后插件引擎的模型；再到没合并的插件引擎那一格收藏一条。
    await act(async () => { fireEvent.click(railCell('model-groups')); });
    expect(pressedSub()).toBe(':all');
    await act(async () => { fireEvent.click(star('sroute:auto:antigravity#gemini-4-neon')); });
    await act(async () => { fireEvent.click(railCell(`plugin-engine:${otherProviderId}`)); });
    await act(async () => { fireEvent.click(star(`${otherProviderId}#oth-1`)); });
    const favorites = listModelFavorites();
    expect(favorites).toHaveLength(2);
    const mergedFavorite = favorites.find((item) => item.modelId === 'gemini-4-neon');
    expect(mergedFavorite).toBeTruthy();

    await act(async () => { fireEvent.click(railCell('model-groups')); });
    expect(pressedSub()).toBe(':all');
    expect([...document.querySelectorAll('[data-unified-anchor^="fav::"]')].map((row) => row.getAttribute('data-unified-anchor')))
      .toEqual([`fav::${mergedFavorite!.uid}`]);
  });

  it('「全部」顶上可切「最近 / 收藏」，不跨次污染下次按当前选中定位', async () => {
    const first = renderPanel({ recordRecentUsage: true });
    expect(document.querySelector('[data-rail-item="recent"]')).toBeNull();
    expect(document.querySelector('[data-rail-item="favorites"]')).toBeNull();
    expect([...document.querySelectorAll('[data-picker-sub-tab]')].map((el) => el.getAttribute('data-picker-sub-tab'))).toEqual([
      ':all',
      ':recent',
      ':favorites',
    ]);
    await act(async () => { fireEvent.click(document.querySelector('[data-picker-sub-tab=":favorites"]')!); });
    expect(pressedSub()).toBe(':favorites');
    first.unmount();

    // 重开：回到当前选中的 anthropic，不再被上次停在「全部 → 收藏」带偏。
    const second = renderPanel({ recordRecentUsage: true, currentProviderId: 'anthropic', modelId: 'claude-opus-5' }, { keepInitialRail: true });
    expect(pressed()).toBe('provider:anthropic');
    second.unmount();
  });

  it('二级页签固定在滚动区上方不随滚动消失，搜索框在右侧滚动区内且不进入 listbox，输入搜索不丢焦点', async () => {
    renderPanel({ recordRecentUsage: true });
    const pinned = document.querySelector('[data-pinned-sub-tabs]') as HTMLElement;
    const scroller = document.querySelector('[data-model-list-scroll]') as HTMLElement;
    const searchRow = document.querySelector('[data-model-search-row]') as HTMLElement;
    const listbox = screen.getByRole('listbox');
    const searchInput = screen.getByRole('textbox') as HTMLInputElement;

    expect(pinned).toBeTruthy();
    expect(scroller).toBeTruthy();
    expect(searchRow).toBeTruthy();
    // 二级页签在滚动容器之外(固定顶部)，搜索框在右侧滚动容器之内、但在 role="listbox" 之外。
    expect(scroller.contains(pinned)).toBe(false);
    expect(pinned.contains(document.querySelector('[data-picker-sub-tabs]'))).toBe(true);
    expect(scroller.contains(searchRow)).toBe(true);
    expect(scroller.contains(listbox)).toBe(true);
    expect(listbox.contains(searchRow)).toBe(false);

    // 搜索时二级页签收起、搜索框节点保持不变且不丢焦点。
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);
    await act(async () => { fireEvent.change(searchInput, { target: { value: 'GPT' } }); });
    expect(document.querySelector('[data-pinned-sub-tabs]')).toBeNull();
    expect(screen.getByRole('textbox')).toBe(searchInput);
    expect(document.activeElement).toBe(searchInput);

    // 清空搜索后二级页签恢复固定在顶部，焦点仍在搜索框。
    await act(async () => { fireEvent.change(searchInput, { target: { value: '' } }); });
    expect(document.querySelector('[data-pinned-sub-tabs]')).toBeTruthy();
    expect(screen.getByRole('textbox')).toBe(searchInput);
    expect(document.activeElement).toBe(searchInput);

    // 二级页签锁定单行横向滚动(不换行挤压列表)，竖向滚轮在溢出时转为横向 scrollLeft。
    const tabs = document.querySelector('[data-picker-sub-tabs]') as HTMLElement;
    expect(tabs.className).toContain('flex-nowrap');
    expect(tabs.className).toContain('overflow-x-auto');
    Object.defineProperty(tabs, 'clientWidth', { configurable: true, value: 200 });
    Object.defineProperty(tabs, 'scrollWidth', { configurable: true, value: 480 });
    tabs.scrollLeft = 0;
    const wheel = new WheelEvent('wheel', { deltaY: 60, bubbles: true, cancelable: true });
    tabs.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    expect(tabs.scrollLeft).toBe(60);
  });
});

describe('统一面板 · 最近使用记录与陈列', () => {
  it('默认不记录(非对话入口不开 recordRecentUsage)', async () => {
    renderPanel();
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.5'));
    });
    expect(listRecentModels()).toEqual([]);
    expect(document.querySelector('[data-group-label="最近"]')).toBeNull();
  });

  it('开启后选择成功即记(归一化行身份),但常规视图不陈列最近区', async () => {
    renderPanel({ recordRecentUsage: true });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.6'));
    });
    expect(listRecentModels().map((item) => `${item.providerId}:${item.modelId}`)).toEqual([
      'openai:gpt-5.6',
    ]);
    // 最近只作为侧栏「最近」格的独立视图,不再混进全部 / 供应商列表(2026-09-16 实测裁决)。
    expect(document.querySelector('[data-group-label="最近"]')).toBeNull();
  });

  it('选择失败(false)不记', async () => {
    onProviderChange.mockImplementationOnce(() => false);
    renderPanel({ recordRecentUsage: true });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.5'));
    });
    expect(listRecentModels()).toEqual([]);
  });

  it('收藏行(存的是旧 wire id)记的是归一化行身份', async () => {
    addModelFavorite({ providerId: 'openai', modelId: 'chatgpt/gpt-5.6', agent: 'cc' });
    renderPanel({ recordRecentUsage: true });
    const favRow = document.querySelector('[data-unified-anchor^="fav::"]');
    expect(favRow).not.toBeNull();
    await act(async () => {
      fireEvent.click(favRow as HTMLElement);
    });
    expect(listRecentModels().map((item) => item.modelId)).toEqual(['gpt-5.6']);
  });

  it('选择在途时切换归属:不把记录写进新分区(2026-09-17 review P1 跨账号串写)', async () => {
    let settle: ((applied: boolean) => void) | null = null;
    const pending = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    renderPanel({
      recordRecentUsage: true,
      onProviderChange: vi.fn(() => pending),
      currentProviderId: 'openai',
      modelId: 'gpt-5.5',
    });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.6'));
    });
    // 选择还在飞:用户登出 / 切到本地模式(另一个分区)。
    await act(async () => {
      setRecentModelsOwner('user-b');
    });
    await act(async () => {
      settle?.(true);
      await pending;
    });
    // 异步链条(选模回调 → 记录判定)还要再让一拍,避免 act 警告。
    await act(async () => {
      await Promise.resolve();
    });
    // 旧 Promise 落地时归属已变 → 整条丢弃,新分区看不到这条记录。
    expect(listRecentModels()).toEqual([]);
  });

  it('设置类入口(configurationEnabled=false)不渲染无响应的自定义按钮 / 不宣告 ←', async () => {
    renderPanel({ configurationEnabled: false });
    const row = rowFor('GPT-5.5');
    // 之前只靠面板层 noop 中和,按钮与快捷键仍宣告存在(点了没反应)。
    expect(row.querySelector('[data-row-customize]')).toBeNull();
    expect(row.getAttribute('aria-keyshortcuts')).toBeNull();
    const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    row.dispatchEvent(contextMenu);
    expect(contextMenu.defaultPrevented).toBe(false);
    await act(async () => {
      fireEvent.keyDown(row, { key: 'ArrowLeft' });
    });
    expect(screen.queryByTestId('unified-model-config-flyout')).toBeNull();
    // 选模型本身不受影响。
    await act(async () => {
      fireEvent.click(row);
    });
    expect(onProviderChange).toHaveBeenCalledWith('xd', 'gpt-5.5', 'high', false);
  });

  it('「全部」顶上的「最近」页签排在「收藏」之前,点击后只留最近区', async () => {
    recordRecentModel({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'codex' }, 1000);
    renderPanel();
    const subKeys = [...document.querySelectorAll('[data-picker-sub-tab]')].map((el) =>
      el.getAttribute('data-picker-sub-tab'),
    );
    expect(subKeys).toEqual([':all', ':recent', ':favorites']);
    expect(document.querySelector('[data-rail-item="recent"]')).toBeNull();
    expect(document.querySelector('[data-rail-item="favorites"]')).toBeNull();

    await act(async () => {
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":recent"]') as HTMLElement);
    });
    const list = screen.getByRole('listbox');
    expect(within(list).getByText('GPT-5.6')).toBeTruthy();
    expect(within(list).queryByText('GPT-5.5')).toBeNull();
    // 最近面板与收藏面板一致:L2 显示 provider 来源(来源详情行),不是模型描述。
    const sourceRow = list.querySelector('[data-model-source-details]');
    expect(sourceRow?.textContent).toContain('OpenAI');
    expect(within(list).queryByText(/A very long English description/)).toBeNull();
  });

  it('最近视图为空时显示引导空态', async () => {
    renderPanel();
    await act(async () => {
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":recent"]') as HTMLElement);
    });
    expect(screen.getByText('还没有最近使用的模型')).toBeTruthy();
  });

  it('远程目录(device-link / 浏览另一台)不展示本机「最近」(2026-10-17 review P1)', async () => {
    // 远程目录与本地同源(同 provider+modelId):不设门时本机历史会解析成远端快捷方式
    // (点去另一台跑、点星改远端收藏)。记录没有设备字段,读侧与写侧同一道 deviceId 门。
    // providersRef 的元素类型是 unknown(与本文件 295 行既有写法同构,需 as object)。
    remoteProvidersRef.providers = providersRef.providers.map((provider) => ({
      ...(provider as object),
      remoteInvocationEnabled: true,
    }));
    try {
      recordRecentModel(
        { providerId: 'openai', modelId: 'gpt-5.6', agent: 'cc', effort: 'high' },
        1000,
      );
      renderPanel({ deviceId: 'device-b' });
      expect(document.querySelector('[data-picker-sub-tab=":recent"]')).toBeNull();
      const list = screen.getByRole('listbox');
      expect(list.querySelector('[data-unified-anchor^="recent::"]')).toBeNull();
    } finally {
      remoteProvidersRef.providers = [];
    }
    // 本机历史不丢:回到本机目录仍在。
    expect(listRecentModels()).toHaveLength(1);
  });

  it('点最近行按该副本的完整配置回调(引擎 / 深度一并带出)', async () => {
    recordRecentModel(
      { providerId: 'openai', modelId: 'gpt-5.6', agent: 'cc', effort: 'high' },
      1000,
    );
    renderPanel();
    await act(async () => {
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":recent"]') as HTMLElement);
    });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.6'));
    });
    // 副本存的是 cc 引擎 → 按 cc 的 wire id 与 high 档发出。
    expect(onProviderChange).toHaveBeenCalledWith(
      'openai',
      'chatgpt/gpt-5.6',
      'high',
      expect.any(Boolean),
    );
  });

  it('最近行的星标按配置副本匹配收藏:未收藏点星新增,已收藏点星取消', async () => {
    recordRecentModel({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'codex' }, 1000);
    renderPanel();
    await act(async () => {
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":recent"]') as HTMLElement);
    });
    // 未收藏:悬停星是「存为收藏」,点一下把这份副本存进收藏。
    await act(async () => {
      fireEvent.click(within(screen.getByRole('listbox')).getByRole('button', { name: '存为收藏' }));
    });
    expect(listModelFavorites()).toHaveLength(1);
    expect(listModelFavorites()[0]).toMatchObject({
      providerId: 'openai',
      modelId: 'gpt-5.6',
      agent: 'codex',
    });
    // 星标点亮(按钮语义变为「取消收藏」)。
    expect(
      within(screen.getByRole('listbox')).getByRole('button', { name: '取消收藏' }),
    ).toBeTruthy();

    // 再点一次 → 移除匹配的那条收藏,星灭。
    await act(async () => {
      fireEvent.click(within(screen.getByRole('listbox')).getByRole('button', { name: '取消收藏' }));
    });
    expect(listModelFavorites()).toHaveLength(0);
    expect(within(screen.getByRole('listbox')).getByRole('button', { name: '存为收藏' })).toBeTruthy();
  });

  it('已收藏的副本在最近视图里直接亮星,点星移除对应收藏', async () => {
    addModelFavorite({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'codex' });
    recordRecentModel({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'codex' }, 1000);
    renderPanel();
    await act(async () => {
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":recent"]') as HTMLElement);
    });
    await act(async () => {
      fireEvent.click(within(screen.getByRole('listbox')).getByRole('button', { name: '取消收藏' }));
    });
    expect(listModelFavorites()).toHaveLength(0);
  });

  it('星标先圈定来源 + 模型:另一型号的收藏即使三元组巧合一致也不误命中(2026-09-16 review P0)', async () => {
    // gpt-5.5 的收藏解析后与 gpt-5.6 的这条副本同引擎 / 同档 / 同 Fast —— 只有模型不同。
    addModelFavorite({ providerId: 'openai', modelId: 'gpt-5.5', agent: 'codex' });
    recordRecentModel({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'codex' }, 1000);
    renderPanel();
    await act(async () => {
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":recent"]') as HTMLElement);
    });
    const list = screen.getByRole('listbox');
    // 不能点亮:本行并没有被收藏。
    expect(within(list).getByRole('button', { name: '存为收藏' })).toBeTruthy();
    // 点星只能新增 gpt-5.6 这条,绝不能把 gpt-5.5 的收藏删掉。
    await act(async () => {
      fireEvent.click(within(list).getByRole('button', { name: '存为收藏' }));
    });
    expect(
      listModelFavorites()
        .map((item) => item.modelId)
        .sort(),
    ).toEqual(['gpt-5.5', 'gpt-5.6']);
  });

  it('点已标星的最近行 = 按收藏副本选中(锚点带上那条收藏的 uid)', async () => {
    const uid = addModelFavorite({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'codex' });
    expect(uid).not.toBe('');
    recordRecentModel({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'codex' }, 1000);
    const onSessionFavoriteAnchorChange = vi.fn();
    renderPanel({ onSessionFavoriteAnchorChange });
    await act(async () => {
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":recent"]') as HTMLElement);
    });
    await act(async () => {
      fireEvent.click(rowFor('GPT-5.6'));
    });
    // 选择真的应用(同引擎链路回调拿到行配置)……
    expect(onProviderChange).toHaveBeenCalledWith('openai', 'gpt-5.6', 'medium', false);
    // ……锚点才记上命中的那条收藏(与收藏行同构;不传就是「选中态回落到模型行」)。
    expect(onSessionFavoriteAnchorChange).toHaveBeenCalledWith(
      expect.objectContaining({ uid, engine: 'codex', providerId: 'openai' }),
    );
  });

  it('最近行不提供配置入口:不宣告 ← / 不抢右键 / 按 ← 不开浮层(2026-09-16 review P1)', async () => {
    recordRecentModel({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'codex' }, 1000);
    renderPanel();
    await act(async () => {
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":recent"]') as HTMLElement);
    });
    const row = rowFor('GPT-5.6');
    expect(row.getAttribute('aria-keyshortcuts')).toBeNull();
    expect(row.querySelector('[data-row-customize]')).toBeNull();
    // 右键不 preventDefault(不吞原生菜单),也不开浮层。
    const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => {
      row.dispatchEvent(contextMenu);
    });
    expect(contextMenu.defaultPrevented).toBe(false);
    expect(screen.queryByTestId('unified-model-config-flyout')).toBeNull();
    await act(async () => {
      fireEvent.keyDown(row, { key: 'ArrowLeft' });
    });
    expect(screen.queryByTestId('unified-model-config-flyout')).toBeNull();
  });

  it('在最近视图取消「当前选中的那份收藏」:与收藏视图同一口径——先把默认配置应用出去再删', async () => {
    const uid = addModelFavorite({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      agent: 'cc',
      effort: 'low',
    });
    recordRecentModel({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'cc', effort: 'low' }, 1000);
    const onUnifiedSelect = vi.fn();
    renderPanel({
      onUnifiedSelect,
      selectedFavoriteUid: uid,
      currentProviderId: 'xd',
      modelId: 'gpt-5.5',
      vendorKey: 'cc',
      effort: 'low',
      fastMode: false,
    });
    await act(async () => {
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":recent"]') as HTMLElement);
    });
    await act(async () => {
      fireEvent.click(within(screen.getByRole('listbox')).getByRole('button', { name: '取消收藏' }));
    });
    // 删的正是正在跑的那一份 → 先把默认配置应用出去(与收藏视图逐字同一条链路),
    // 再删记录;否则配置与选中态会分家。
    expect(onUnifiedSelect).toHaveBeenCalledWith({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      engine: 'codex',
      effort: 'high',
      fast: false,
      favoriteUid: null,
      resetToRecommended: true,
    });
    expect(listModelFavorites()).toHaveLength(0);
  });

  it('会话跨引擎:点已标星的最近行仍走切换事务,并把命中的收藏 uid 带过去', async () => {
    const uid = addModelFavorite({
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
      agent: 'cc',
    });
    recordRecentModel({ providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc' }, 1000);
    const onCrossEngineSelect = vi.fn();
    renderPanel({
      sessionEngineFilter: {
        currentAgent: 'codex' as const,
        onCrossEngineSelect,
      },
      vendorKey: 'codex',
      currentProviderId: 'openai',
      modelId: 'codex/gpt-5.6',
    });
    await act(async () => {
      fireEvent.click(document.querySelector('[data-picker-sub-tab=":recent"]') as HTMLElement);
    });
    await act(async () => {
      fireEvent.click(rowFor('Opus 5'));
    });
    // 跨引擎不走 onProviderChange(selectRow 内改道),锚点随事务一起交出去。
    expect(onProviderChange).not.toHaveBeenCalled();
    expect(onCrossEngineSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'anthropic',
        targetAgent: 'claude-code',
        favoriteUid: uid,
      }),
    );
  });
});

describe('模态对话框滚动锁下的面板滚轮放行', () => {
  // 回归(2026-10-22 用户报告:添加伙伴对话框里服务商一多,左侧 rail 任何方式都滚不到,
  // 右侧列表只能拖滚动条)。根因:Radix 模态 Dialog 用 react-remove-scroll 锁背景滚动,
  // 其 document 冒泡段 wheel 监听把落在对话框内容(shard)之外的事件一律 preventDefault;
  // 面板 portal 到 body,不在 shard 内,滚轮全灭。修复 = 面板各滚动面上 stopPropagation,
  // 事件到不了 document 就不会被拦,原生滚动照常。这里挂 document 级 wheel 监听模拟
  // react-remove-scroll 的挂载点:修复前这些 wheel 全部到达 document(断言失败),
  // 修复后一个都不该到达。
  it('列表、rail 与配置浮层的 wheel 事件不泄露到 document', async () => {
    renderPanel();
    const reachedDocument = vi.fn();
    document.addEventListener('wheel', reachedDocument);
    try {
      fireEvent.wheel(screen.getByRole('listbox'), { deltaY: 240 });
      fireEvent.wheel(document.querySelector('[data-rail-item="all"]')!, { deltaY: 240 });
      const flyout = await openRowFlyout('Opus 5');
      fireEvent.wheel(flyout, { deltaY: 120 });
      expect(reachedDocument).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('wheel', reachedDocument);
    }
  });
});

describe('verified DeepSeek aliases in the actual model panel', () => {
  const originalProviders = providersRef.providers;
  afterEach(() => { providersRef.providers = originalProviders; });
  const models = () => ['deepseek-flash', 'deepseek-v4-flash'].map((id) => ({
    id, name: 'DeepSeek V4.1 Flash', selectionAliasKey: 'deepseek-flash',
    contextWindow: id === 'deepseek-flash' ? 1_048_576 : 1_000_000,
    efforts: ['low', 'high'], defaultEffort: 'high', supportsImageInput: true,
  }));
  it('renders one row, inherits the legacy effort, and selects a real canonical wire ID', async () => {
    providersRef.providers = [{ id: 'direct-ds', name: 'DeepSeek', source: 'user', agents: ['codex'], auth: { method: 'api-key' },
      routing: { codex: { upstream: 'https://api.deepseek.com', wireProtocol: 'openai-chat' } }, connected: true, models: { codex: models() } }];
    const change = vi.fn();
    renderPanel({ vendorKey: 'codex', currentProviderId: 'other', modelId: 'other', onProviderChange: change,
      modelMemory: { getEffort: (_, __, id) => id === 'deepseek-v4-flash' ? 'low' : undefined,
        getFast: () => undefined, setEffort: vi.fn(), setFast: vi.fn(), editMany: () => true } });
    expect(within(screen.getByRole('listbox')).getAllByText('DeepSeek V4.1 Flash')).toHaveLength(1);
    await act(async () => { fireEvent.click(rowFor('DeepSeek V4.1 Flash')); });
    expect(change).toHaveBeenCalledWith('direct-ds', 'deepseek-flash', 'low', false);
  });
  it('retains the exact old ID when the existing task is already using it', async () => {
    providersRef.providers = [{ id: 'direct-ds', name: 'DeepSeek', source: 'user', agents: ['codex'], auth: { method: 'api-key' },
      routing: { codex: {} }, connected: true, models: { codex: models() } }];
    const change = vi.fn();
    renderPanel({ actualRoute: true, vendorKey: 'codex', currentProviderId: 'direct-ds', modelId: 'deepseek-v4-flash', onProviderChange: change,
      modelMemory: { getEffort: () => undefined, getFast: () => undefined, setEffort: vi.fn(), setFast: vi.fn(), editMany: () => true } });
    expect(within(screen.getByRole('listbox')).getAllByText('DeepSeek V4.1 Flash')).toHaveLength(1);
    await act(async () => { fireEvent.click(rowFor('DeepSeek V4.1 Flash')); });
    expect(change).toHaveBeenCalledWith('direct-ds', 'deepseek-v4-flash', expect.any(String), false);
  });
});

// Integration: chosen design C has one source average, and inspecting a reset
// reminder must never select a model or allocate an account. Existing cases had
// only an unconfigured pool; this uses two logged-in accounts in the real panel.
it('shows one account-pool overview and opens reset details without changing the model', async () => {
  const onModelChange = vi.fn();
  const command = vi.fn(async ({providerId}: {providerId:string}) => ({
    providerId,configured:providerId==='anthropic',accounts:providerId==='anthropic' ? [
      {id:'a',identity:'first@example.test',paused:false,status:'ready',running:0,limit:4,
        usage:{claude:{sevenDay:{utilization:66,resetsAt:Date.now()/1000+3*86400}}}},
      {id:'b',identity:'soon@example.test',paused:false,status:'ready',running:0,limit:4,
        usage:{claude:{sevenDay:{utilization:20,resetsAt:Date.now()/1000+6*3600}}}},
    ] : [],
  }));
  Object.assign(window.electronAPI.subscriptionAccounts,{command});
  const view = renderPanel({onModelChange});
  await act(async()=>{});
  fireEvent.click(document.querySelector('[data-rail-item="provider:anthropic"]')!);
  await act(async()=>{});
  expect(view.container.querySelectorAll('[data-pool-quota-summary]')).toHaveLength(1);
  const summary=view.container.querySelector('[data-pool-quota-summary]')!;
  expect(summary.textContent).toContain('57%');
  expect(summary.textContent).not.toContain('subscriptionAccounts.quotaAverage');
  expect(view.container.querySelector('[data-weekly-remaining="57"]')).not.toBeNull();
  expect(summary.textContent).toMatch(/80%.*6h/);
  // 2026-12-05：到重置时用不完是「尽情用」的邀请，时间用青绿，不用黄红。
  expect(summary.querySelector('[data-pool-reset-time]')?.className).toContain('quota-bar-spare');
  expect(summary.getAttribute('aria-label')).toContain('后重置');
  expect(summary.textContent).not.toContain('subscriptionAccounts.quotaResetSoon');
  expect(summary.getAttribute('aria-label')).toContain('subscriptionAccounts.quotaResetSoon');
  expect(view.container.querySelector('[data-model-source-details]')?.textContent ?? '').not.toContain('%');
  fireEvent.click(summary);
  expect(screen.getByRole('tooltip').textContent).toContain('soon@example.test');
  expect(onModelChange).not.toHaveBeenCalled();
  expect(command.mock.calls.every(([value])=>['preview','read'].includes((value as any).action))).toBe(true);
});

// Bug: a one-account source repeated its account under the title that already names it
// ("OpenAI · a@x" then "a@x · Remaining 14%"). Review #11003: a generated name truncated to
// 50 characters holds only part of a long account, so the full account line must stay.
it.each([
  { identity: 'only@example.test', truncated: false },
  { identity: 'a-very-long-subscription-account-name@example.test', truncated: true },
])('shows the full single account exactly once in the source rail tooltip: $identity', async ({ identity, truncated }) => {
  const originalProviders = providersRef.providers;
  if (truncated) providersRef.providers = (originalProviders as ProviderView[]).map(provider => provider.id === 'anthropic'
    ? { ...provider, name: `Anthropic · ${identity}`.slice(0, 50) } : provider);
  try {
    const command = vi.fn(async ({providerId}: {providerId:string}) => ({
      providerId,configured:providerId==='anthropic',accounts:providerId==='anthropic' ? [
        {id:'a',identity,paused:false,status:'ready',running:0,limit:4,
          usage:{claude:{sevenDay:{utilization:86,resetsAt:Date.now()/1000+3*3600}}}},
      ] : [],
    }));
    Object.assign(window.electronAPI.subscriptionAccounts,{command});
    renderPanel();
    await act(async()=>{});
    fireEvent.focus(document.querySelector('[data-rail-item="provider:anthropic"]')!);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('14%');
    expect(tooltip.textContent!.split(identity)).toHaveLength(2);
  } finally {
    providersRef.providers = originalProviders;
  }
});

// Rule (model-selector-unified.md「已隐藏区」): hiding a provider only folds it out of the regular
// list; it must stay reachable. The gap: every existing case builds the list from visible
// providers, so a regression that drops hidden providers from the panel's data (the obvious way
// to implement hiding) leaves the user unable to pick them and loses their favorites. Minimal
// failing input: one listed provider plus one with `hidden: true`. Tier: component (real
// ModelSelectorContent + UnifiedModelPanel, catalog from the providers mock).
describe('providers hidden from the picker stay reachable', () => {
  const originalProviders = providersRef.providers;
  afterEach(() => { providersRef.providers = originalProviders; });
  const source = (id: string, name: string, model: string, extra: Record<string, unknown> = {}) => ({
    id, name, source: 'user', agents: ['codex'], auth: { method: 'api-key' }, routing: { codex: {} },
    connected: true, models: { codex: [{ id: `${id}-model`, name: model, contextWindow: 200_000,
      efforts: ['high'], defaultEffort: 'high' }] }, ...extra });
  const memory = { getEffort: () => undefined, getFast: () => undefined, setEffort: vi.fn(), setFast: vi.fn() };

  it('folds them under one disclosure that expands, and a click selects the hidden model', async () => {
    providersRef.providers = [source('shown', 'Shown', 'Listed Model'), source('tucked', 'Tucked', 'Hidden Model', { hidden: true })] as never;
    const change = vi.fn();
    renderPanel({ vendorKey: 'codex', currentProviderId: 'shown', modelId: 'shown-model', onProviderChange: change, modelMemory: memory });
    const list = within(screen.getByRole('listbox'));
    expect(list.getByText('Listed Model')).toBeTruthy();
    expect(list.queryByText('Hidden Model')).toBeNull();
    // The rail offers no entry for it either: hiding is about the picker's regular surface.
    expect(document.querySelector('[data-rail-item="provider:tucked"]')).toBeNull();
    const toggle = document.querySelector('[data-hidden-models-toggle]') as HTMLElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => { fireEvent.click(toggle); });
    expect(document.querySelector('[data-hidden-models-toggle]')!.getAttribute('aria-expanded')).toBe('true');
    await act(async () => { fireEvent.click(rowFor('Hidden Model')); });
    expect(change).toHaveBeenCalledWith('tucked', 'tucked-model', expect.any(String), false);
  });

  // PR #11565 review: a model whose own picker switch is off lives only in the hidden fold. Its
  // star worked there, but favorites resolved against the regular list, so the saved favorite
  // never appeared. Minimal input: one listed model, one switched off, starred from the fold.
  it('a model starred inside the hidden fold shows up under favorites', async () => {
    hiddenModelIds.add('quiet-model');
    try {
      providersRef.providers = [source('shown', 'Shown', 'Listed Model'), source('quiet', 'Quiet', 'Switched Off Model')] as never;
      renderPanel({ vendorKey: 'codex', currentProviderId: 'shown', modelId: 'shown-model', modelMemory: memory });
      await act(async () => { fireEvent.click(document.querySelector('[data-hidden-models-toggle]') as HTMLElement); });
      await act(async () => {
        fireEvent.click(within(rowFor('Switched Off Model')).getByRole('button', { name: '存为收藏' }));
      });
      const favorites = screen.getAllByRole('group').find((group) => group.getAttribute('aria-label') === '收藏');
      expect(favorites && within(favorites).getByText('Switched Off Model')).toBeTruthy();
    } finally { hiddenModelIds.delete('quiet-model'); }
  });

  // #13137, unit: expanding individually hidden models must bound interactive rows
  // and include offscreen long names when measuring the picker.
  it('windows a large hidden section and sizes for its widest model', async () => {
    const provider = source('quiet', 'Quiet', 'Listed Model');
    const wideName = 'Long hidden model name '.repeat(5).trim();
    const models = Array.from({ length: 100 }, (_, index) => ({
      ...provider.models.codex[0]!, id: `quiet-${index}`, name: index === 99 ? wideName : `Hidden model ${index}`,
    }));
    for (const model of models) hiddenModelIds.add(model.id);
    onTestFinished(() => { for (const model of models) hiddenModelIds.delete(model.id); });
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-model-list-scroll') || this.getAttribute('role') === 'listbox' ? 400 : 40;
    });
    onTestFinished(() => height.mockRestore());
    providersRef.providers = [{ ...provider, models: { codex: [...provider.models.codex, ...models] } }] as never;
    renderPanel({ vendorKey: 'codex', currentProviderId: 'quiet', modelId: 'quiet-model', modelMemory: memory });
    await waitFor(() => expect(document.querySelector('[data-hidden-models-toggle]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-hidden-models-toggle]')!);
    const list = within(screen.getByRole('listbox'));
    await waitFor(() => expect(list.getByText('Hidden model 0')).toBeTruthy());
    expect(list.getAllByRole('option').length).toBeLessThan(30);
    expect(document.querySelector('[data-width-sizer]')?.textContent).toContain(wideName);
  });

  it('opens the fold by itself when the task is already using a hidden provider', () => {
    providersRef.providers = [source('shown', 'Shown', 'Listed Model'), source('tucked', 'Tucked', 'Hidden Model', { hidden: true })] as never;
    renderPanel({ vendorKey: 'codex', currentProviderId: 'tucked', modelId: 'tucked-model', modelMemory: memory });
    expect(within(screen.getByRole('listbox')).getByText('Hidden Model')).toBeTruthy();
    expect(document.querySelector('[data-hidden-models-toggle]')!.getAttribute('aria-expanded')).toBe('true');
  });
});

/**
 * 测试价值(行尾强度标 · 对话入口单击即收起)
 * - 生产入口与可观察结果:真实 ModelSelectorContent → UnifiedModelPanel → UnifiedModelRow / PluginEnginesSection
 *   → EffortQuickMenu。点行尾的强度标就地弹出「拉杆 + 速度档」,写入真的落到草稿或任务并回显在那一行上,
 *   不选中这一行、不收面板;单击 / Enter / 空格选中一行即收起且只写一次;对话入口的底栏只剩左侧入口
 *   (「配置模型」/ 远程电脑名),没有拉杆与速度按钮。
 * - Bug／规则依据:2026-11-30 用户裁决 —— 面板里不要双击、底栏不放拉杆与速度,强度和速度改从行尾标调
 *   (docs/product-rules/model-selector-unified.md §1.2)。此前 #13878 的单击留面板 + 底栏拉杆与输入框旁的
 *   强度菜单(#12952)并存,同一件事有两套入口。
 * - 现有覆盖缺口:既有用例只覆盖配置浮层(「自定义」按钮)与旧底栏,没有行尾标这一入口。
 * - 最小失败输入:草稿选中 Opus 5(中)→ 点它行尾的强度标 → 拉杆 ArrowRight;Codex 的 GPT-5.5 → 行尾标 → 快速。
 * - tier:unit(jsdom 真组件,写入用内存回调,无网络 / 计时)。
 */
describe('统一面板 · 行尾强度标与对话入口', () => {
  type DraftSelection = { providerId: string; modelId: string; effort?: Effort; engine: 'cc' | 'codex' | 'pi'; fast: FastMode };
  function QuickDraft({ select, dismiss, quick = true }: {
    select: (selection: DraftSelection) => void;
    dismiss: () => void;
    quick?: boolean;
  }) {
    const [current, setCurrent] = React.useState<DraftSelection>({
      providerId: 'anthropic', modelId: 'claude-opus-5', effort: 'medium', engine: 'cc', fast: false,
    });
    return (
      <ModelSelectorContent purpose="chat"
        remoteAgent={undefined}
        vendorKey={current.engine}
        currentProviderId={current.providerId}
        modelId={current.modelId}
        effort={current.effort ?? 'medium'}
        fastMode={current.fast}
        onModelChange={vi.fn()}
        onEffortChange={(effort) => setCurrent((value) => ({ ...value, effort }))}
        onFastModeChange={(fast) => setCurrent((value) => ({ ...value, fast }))}
        onProviderChange={vi.fn()}
        onUnifiedSelect={(selection) => {
          const next = { providerId: selection.providerId, modelId: selection.modelId, effort: selection.effort,
            engine: selection.engine as DraftSelection['engine'], fast: selection.fast };
          select(next);
          setCurrent(next);
          return true;
        }}
        onDismiss={dismiss}
        {...(quick ? { quickConfig: {} } : {})}
      />
    );
  }
  const footer = () => document.querySelector('[data-model-quick-config]') as HTMLElement | null;
  const menuSlider = (menu: HTMLElement) => menu.querySelector('[role="slider"]') as HTMLElement;

  it('行尾强度标:拉杆写入草稿并当场回显,不选中、不收面板;底栏没有拉杆', async () => {
    const select = vi.fn();
    const dismiss = vi.fn();
    render(<QuickDraft select={select} dismiss={dismiss} />);
    expect(footer()!.querySelector('[role="slider"], [data-quick-config-controls]')).toBeNull();
    const menu = await openRowQuickMenu(rowFor('Opus 5'));
    expect(menuSlider(menu).getAttribute('aria-valuenow')).toBe('1');
    await act(async () => fireEvent.keyDown(menuSlider(menu), { key: 'ArrowRight' }));
    // 松手后停在新档,不弹回推荐档;行尾标跟着变。
    await waitFor(() => expect(menuSlider(menu).getAttribute('aria-valuenow')).toBe('2'));
    expect(rowFor('Opus 5').querySelector('[data-unified-triple]')?.getAttribute('title')).toContain('高');
    // Opus 5 不支持快速:小浮层里没有速度档。
    expect(speedRadio(menu, 'fast')).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
    // 再点一次行尾标 = 收起小浮层,面板还在。
    await act(async () => fireEvent.click(rowFor('Opus 5').querySelector('[data-row-quick-config]') as HTMLElement));
    await waitFor(() => expect(document.querySelector('[data-row-quick-menu]')).toBeNull());
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('行尾强度标:速度档写实时 Fast,面板不收', async () => {
    const onFastModeChange = vi.fn();
    const dismiss = vi.fn();
    renderPanel({ vendorKey: 'codex', modelId: 'gpt-5.5', currentProviderId: 'xd',
      onUnifiedSelect: vi.fn(), onFastModeChange, onDismiss: dismiss, quickConfig: {} });
    const menu = await openRowQuickMenu(rowFor('GPT-5.5'));
    expect(fastChecked(menu)).toBe(false);
    await act(async () => { toggleFast(menu); });
    expect(onFastModeChange).toHaveBeenCalledExactlyOnceWith(true);
    // 写入在途时先停在目标档,不弹回。
    expect(fastChecked(menu)).toBe(true);
    expect(dismiss).not.toHaveBeenCalled();
  });

  it.each([
    ['单击', 'click'],
    ['Enter', 'enter'],
    ['空格', 'space'],
  ] as const)('%s 选中一次并收起', async (_label, gesture) => {
    const select = vi.fn();
    const dismiss = vi.fn();
    render(<QuickDraft select={select} dismiss={dismiss} />);
    await act(async () => fireEvent.click(document.querySelector('[data-rail-item="all"]')!));
    const row = rowFor('GPT-5.6');
    await act(async () => {
      if (gesture === 'click') fireEvent.click(row, { detail: 1 });
      else fireEvent.keyDown(row, { key: gesture === 'enter' ? 'Enter' : ' ' });
    });
    await waitFor(() => expect(select).toHaveBeenCalledTimes(1));
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'openai', modelId: expect.stringContaining('gpt-5.6') }));
    await waitFor(() => expect(dismiss).toHaveBeenCalledTimes(1));
  });

  it('其它入口不传 quickConfig:没有底栏,行尾强度标照样可点,单击即选中收起', async () => {
    const select = vi.fn();
    const dismiss = vi.fn();
    render(<QuickDraft select={select} dismiss={dismiss} quick={false} />);
    expect(footer()).toBeNull();
    const menu = await openRowQuickMenu(rowFor('Opus 5'));
    expect(menuSlider(menu)).toBeTruthy();
    await act(async () => fireEvent.click(rowFor('Opus 5').querySelector('[data-row-quick-config]') as HTMLElement));
    await act(async () => fireEvent.click(document.querySelector('[data-rail-item="all"]')!));
    await act(async () => fireEvent.click(rowFor('GPT-5.6')));
    await waitFor(() => expect(dismiss).toHaveBeenCalledTimes(1));
  });

  it('已有任务:行尾强度标的拉杆写实时深度,不换模型、不收面板', async () => {
    const change = vi.fn();
    const effortChange = vi.fn();
    const dismiss = vi.fn();
    function QuickSession() {
      const [current, setCurrent] = React.useState({ providerId: 'openai', modelId: 'gpt-5.6', effort: 'medium' as Effort });
      return (
        <ModelSelectorContent purpose="chat"
          remoteAgent={undefined}
          vendorKey="codex"
          currentProviderId={current.providerId}
          modelId={current.modelId}
          effort={current.effort}
          fastMode={false}
          onModelChange={vi.fn()}
          onEffortChange={(effort, options) => { effortChange(effort, options); setCurrent((value) => ({ ...value, effort })); }}
          onFastModeChange={vi.fn()}
          onProviderChange={change}
          actualRoute
          sessionEngineFilter={{ currentAgent: 'codex', runtimeAgent: 'codex', onCrossEngineSelect: vi.fn() }}
          onDismiss={dismiss}
          quickConfig={{}}
        />
      );
    }
    render(<QuickSession />);
    const menu = await openRowQuickMenu(rowFor('GPT-5.6'));
    const before = Number(menuSlider(menu).getAttribute('aria-valuenow'));
    await act(async () => fireEvent.keyDown(menuSlider(menu), { key: before > 0 ? 'ArrowLeft' : 'ArrowRight' }));
    expect(effortChange).toHaveBeenLastCalledWith(expect.any(String), FROM_PANEL);
    await waitFor(() => expect(Number(menuSlider(menu).getAttribute('aria-valuenow'))).not.toBe(before));
    expect(change).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });

  // unit: 插件引擎的行没有速度档,行尾强度标只出拉杆;写入走选择器的调档出口(缺省 onSelect),
  // 之后从配置浮层再改,行尾标与小浮层跟着同一个值。Repro: 运行中的引擎在「中」,待切换的另一个引擎在「低」。
  it('插件引擎的行:行尾强度标调待切换目标的档位,与配置浮层同一个值', async () => {
    const engines = ['running', 'target'].map((id) => ({
      key: id,
      providerId: `acp-plugin:${id}`,
      ghostId: id,
      harnessId: id,
      name: id,
      availability: { state: 'available' as const },
      models: [{ id, displayName: id, efforts: ['low', 'medium', 'high'] as PluginEngineEffort[] }],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
    }));
    const onSelect = vi.fn();
    function PendingPluginPicker() {
      const [effort, setEffort] = React.useState<PluginEngineEffort>('low');
      return (
        <ModelSelectorContent purpose="chat"
          remoteAgent={undefined}
          modelId="claude-opus-5"
          effort="medium"
          onModelChange={vi.fn()}
          onEffortChange={vi.fn()}
          quickConfig={{}}
          pluginEngines={{
            engines,
            active: { providerId: engines[1]!.providerId, modelId: 'target', effort },
            running: { providerId: engines[0]!.providerId, modelId: 'running', effort: 'medium' },
            onSelect: (selection) => {
              onSelect(selection);
              if (selection.effort) setEffort(selection.effort);
            },
          }}
        />
      );
    }
    render(<PendingPluginPicker />);
    expect(footer()!.querySelector('[role="slider"]')).toBeNull();
    const targetRow = document.querySelector('[data-plugin-engine-model="acp-plugin:target#target"]') as HTMLElement;
    const menu = await openRowQuickMenu(targetRow);
    expect(speedRadio(menu, 'fast')).toBeNull();
    expect(menuSlider(menu).getAttribute('aria-valuenow')).toBe('0');
    await act(async () => fireEvent.keyDown(menuSlider(menu), { key: 'ArrowRight' }));
    expect(onSelect).toHaveBeenCalledWith({ providerId: engines[1]!.providerId, modelId: 'target', effort: 'medium' });
    await waitFor(() => expect(targetRow.querySelector('[data-plugin-engine-effort]')?.getAttribute('data-plugin-engine-effort')).toBe('medium'));

    // 打开配置浮层会收起小浮层;浮层里的拉杆从同一个值接着调。
    await act(async () => fireEvent.click(targetRow.querySelector<HTMLElement>('[data-row-customize]')!));
    expect(document.querySelector('[data-row-quick-menu]')).toBeNull();
    const flyout = await screen.findByTestId('unified-model-config-flyout');
    expect(menuSlider(flyout).getAttribute('aria-valuenow')).toBe('1');
    await act(async () => fireEvent.keyDown(menuSlider(flyout), { key: 'ArrowRight' }));
    expect(onSelect).toHaveBeenLastCalledWith({ providerId: engines[1]!.providerId, modelId: 'target', effort: 'high' });
    await waitFor(() => expect(targetRow.querySelector('[data-plugin-engine-effort]')?.getAttribute('data-plugin-engine-effort')).toBe('high'));
  });

  it.each([true, false])('远程控制:左侧写那台电脑的名字,不给「配置模型」(在线=%s)', (online) => {
    remoteProvidersRef.providers = providersRef.providers;
    linkedDevices.list = [{ deviceId: 'device-b', name: 'Studio Mac', online }];
    onTestFinished(() => { remoteProvidersRef.providers = []; linkedDevices.list = null; });
    renderPanel({ deviceId: 'device-b', onNavigateToProviders: vi.fn(), quickConfig: { device: { deviceId: 'device-b', name: null } } });
    const label = footer()!.querySelector('[data-quick-config-device]') as HTMLElement;
    expect(label.textContent).toContain('Studio Mac');
    expect(label.getAttribute('title')).toBe('newChat.modelSelector.unified.deviceCatalog');
    expect(label.textContent?.includes('taskMove.offline')).toBe(!online);
    expect(footer()!.textContent).not.toContain('newChat.modelSelector.source.connect');
  });

  // 2026-12-06 用户反馈：远程控制时改那台电脑的供应商只能开远程桌面；底栏给直达那台远程设置的入口。
  // 同日用户裁决：入口与本机同一个「＋ 配置模型」按钮，紧跟电脑名成一组，悬停/读屏说清是哪台。
  it.each([true, false])('远程控制:电脑名旁的「配置模型」打开那台电脑的远程设置,离线置灰(在线=%s)', (online) => {
    remoteProvidersRef.providers = providersRef.providers;
    linkedDevices.list = [{ deviceId: 'device-b', name: 'Studio Mac', online }];
    onTestFinished(() => { remoteProvidersRef.providers = []; linkedDevices.list = null; });
    const onManageDeviceProviders = vi.fn();
    renderPanel({
      deviceId: 'device-b',
      onNavigateToProviders: vi.fn(),
      quickConfig: { device: { deviceId: 'device-b', name: null }, onManageDeviceProviders },
    });
    const manage = footer()!.querySelector('[data-quick-config-manage-providers]') as HTMLButtonElement;
    expect(manage.textContent).toBe('newChat.modelSelector.source.connect');
    expect(manage.getAttribute('aria-label')).toBe('newChat.modelSelector.unified.manageDeviceProvidersAria');
    expect(manage.closest('[data-quick-config-device-group]')?.querySelector('[data-quick-config-device]')).toBeTruthy();
    expect(manage.disabled).toBe(!online);
    fireEvent.click(manage);
    expect(onManageDeviceProviders.mock.calls).toEqual(online ? [['device-b']] : []);
  });

  it('不传 onManageDeviceProviders 时电脑名旁不显示「配置模型」', () => {
    remoteProvidersRef.providers = providersRef.providers;
    linkedDevices.list = [{ deviceId: 'device-b', name: 'Studio Mac', online: true }];
    onTestFinished(() => { remoteProvidersRef.providers = []; linkedDevices.list = null; });
    renderPanel({ deviceId: 'device-b', quickConfig: { device: { deviceId: 'device-b', name: null } } });
    expect(footer()!.querySelector('[data-quick-config-manage-providers]')).toBeNull();
  });

  // PR #16085 评审:遥控 B 时浏览第三台 C 的目录,底栏仍写 B;入口若还在,点进去改的是 B 而不是眼前的 C。
  it.each([
    ['被控电脑自己的目录', null, true],
    ['第三台电脑的目录', 'desk-3', false],
  ] as const)('遥控时浏览%s:「配置模型」只在列表就是底栏那台时出现', async (_label, selectedDeviceId, shown) => {
    remoteProvidersRef.providers = providersRef.providers.map((provider) => ({ ...provider as object, remoteInvocationEnabled: true }));
    linkedDevices.list = [
      { deviceId: 'device-b', name: 'Studio Mac', online: true },
      { deviceId: 'desk-3', name: 'Mini', online: true },
    ];
    onTestFinished(() => { remoteProvidersRef.providers = []; linkedDevices.list = null; });
    renderPanel({
      remoteAgent: { homeDeviceId: 'device-b', devices: [{ deviceId: 'desk-3', name: 'Mini' }], selectedDeviceId },
      onUnifiedSelect: vi.fn(),
      quickConfig: { device: { deviceId: 'device-b', name: 'Studio Mac' }, onManageDeviceProviders: vi.fn() },
    });
    await waitFor(() => expect(footer()!.querySelector('[data-quick-config-device]')?.textContent).toContain('Studio Mac'));
    expect(!!footer()!.querySelector('[data-quick-config-manage-providers]')).toBe(shown);
  });

  // 2026-11-30 实机核对：Agent 在自己另一台电脑上(不是远程控制)时，底栏左侧原来留空；和远程控制一样写那台的名字。
  it('names the other computer when the draft runs its agent there', async () => {
    remoteProvidersRef.providers = providersRef.providers.map((provider) => ({ ...provider as object, remoteInvocationEnabled: true }));
    linkedDevices.list = [{ deviceId: 'desk-2', name: 'Studio Mac', online: true }];
    onTestFinished(() => { remoteProvidersRef.providers = []; linkedDevices.list = null; });
    renderPanel({
      remoteAgent: { devices: [{ deviceId: 'desk-2', name: 'Studio Mac' }], selectedDeviceId: 'desk-2' },
      onUnifiedSelect: vi.fn(),
      quickConfig: {},
    });
    await waitFor(() => expect(footer()!.querySelector('[data-quick-config-device]')?.textContent).toContain('Studio Mac'));
  });
});

/**
 * 测试价值(非路由 w-max 入口测宽稳定 · #14947)
 * - 生产入口与可观察结果:真实 ModelSelectorContent → UnifiedModelPanel。
 *   所有非固定宽(`!quickConfig` / `w-max`)模型选择器在「全部」视图跨 400px 分界时持续保留单行
 *   `data-width-sizer`，避免 `narrowRows` 反复挂载/卸载测宽行导致浮层左右高频振荡
 *   (窄排法 `< 400px` 下来源行真实布局宽度与防溢出由 Chromium fixture `model-selector-entries/ui-page.mjs` 验证)。
 * - Bug／规则依据:#14947(继 #14740 / #14775 仅修 `route-source` 后，Subagent Claude Code 等其余
 *   `!quickConfig` 入口仍复现)；`docs/product-rules/model-selector-unified.md` §1.2 定宽规则。
 * - 现有覆盖缺口:既有测宽用例只测默认 chat 视图切回「全部」，未覆盖 `ResizeObserver` 跨 400px
 *   往返及其他 `purpose`。
 * - 最小失败输入:`purpose="model-only"`(`!quickConfig`) 在「全部」视图收到 `ResizeObserver`
 *   388px → 442px 切换时 `data-width-sizer` 卸载。
 * - tier:unit(jsdom 真组件 + 受控 `ResizeObserver` 回调，无网络 / 真实等待)。
 */
describe('统一面板 · 非路由 w-max 入口测宽稳定 (#14947)', () => {
  function stubResizeObserver() {
    const callbacks = new Map<Element, ResizeObserverCallback>();
    const Original = globalThis.ResizeObserver;
    class ControlledResizeObserver implements ResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; }
      observe(target: Element) { callbacks.set(target, this.cb); }
      unobserve(target: Element) { callbacks.delete(target); }
      disconnect() {
        for (const [el, cb] of callbacks) {
          if (cb === this.cb) callbacks.delete(el);
        }
      }
    }
    globalThis.ResizeObserver = ControlledResizeObserver;
    onTestFinished(() => { globalThis.ResizeObserver = Original; });
    return {
      resize(width: number) {
        for (const [target, cb] of callbacks) {
          cb([{ target, contentRect: { width, height: 420 } as DOMRectReadOnly } as ResizeObserverEntry], {} as ResizeObserver);
        }
      },
    };
  }

  it.each(['model-only', 'task-config', 'im-config', 'one-shot', 'route-source'] as const)(
    '%s (!quickConfig) 在全部视图跨 400px 切换时持续保留单行 data-width-sizer',
    async (purpose) => {
      const ro = stubResizeObserver();
      const { container } = render(
        <ModelSelectorContent
          purpose={purpose}
          remoteAgent={undefined}
          modelId=""
          currentProviderId={null}
          effort="medium"
          onModelChange={vi.fn()}
          onEffortChange={vi.fn()}
          {...(purpose === 'model-only' ? { configurationEnabled: false } : {})}
          {...(purpose === 'route-source' ? { configurationEnabled: 'harness' as const, unifiedSelectionPolicy: 'official' as const } : {})}
        />,
      );
      const expectSingleSizer = () => {
        const sizer = container.querySelector('[data-width-sizer]');
        expect(sizer).toBeTruthy();
        expect(sizer?.querySelectorAll('[data-unified-triple]').length).toBe(1);
      };
      expectSingleSizer();
      await act(async () => { ro.resize(388); });
      expectSingleSizer();
      await act(async () => { ro.resize(442); });
      expectSingleSizer();
      await act(async () => { ro.resize(388); });
      expectSingleSizer();
    },
  );
});
