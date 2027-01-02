// @vitest-environment jsdom
import { GOOGLE_GEMINI_MARK_DATA_URL } from '@cindy/maker-shared/branding';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { toast } from '@/lib/toast';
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
        'quotaCard.resetIn': `quotaCard.resetIn ${o.duration}`,
        'newChat.modelSelector.modelListAria': 'Models',
        'newChat.modelSelector.options': 'Options',
        'newChat.modelSelector.search.placeholderAll': 'Search models',
        'newChat.modelSelector.unified.railAll': 'All',
        'newChat.modelSelector.unified.railFavorites': 'Favorites',
        'newChat.modelSelector.unified.favoritesGroup': 'Favorites',
        'newChat.modelSelector.unified.favoritesEmpty': 'No favorites yet',
        'newChat.modelSelector.unified.addFavorite': 'Add favorite',
        'newChat.modelSelector.speed.label': 'Speed',
        'newChat.modelSelector.speed.standard': 'Standard',
        'newChat.modelSelector.speed.fast': 'Fast',
        'newChat.modelSelector.speed.ultrafast': 'Ultrafast',
        'newChat.modelSelector.unified.removeFavorite': 'Remove favorite',
        'newChat.modelSelector.unified.favoriteConfig': 'Favorite configuration',
        'newChat.modelSelector.unified.recommendedConfig': 'Recommended',
        'newChat.modelSelector.unified.customized': 'Customized',
        'newChat.modelSelector.unified.reset': 'Reset',
        'newChat.modelSelector.unified.customize': 'Customize',
        'newChat.modelSelector.unified.favoritesSaveFailed': 'Failed to save favorites',
        'newChat.modelSelector.unified.railRemoteProvider': `${o.provider} · ${o.device}`,
        'newChat.modelSelector.trigger.aria': `Select model. Current: ${o.model}`,
        'newChat.modelSelector.trigger.pendingAria': `Select model. Next message: ${o.agent} · ${o.model}`,
        'newChat.modelSelector.trigger.agent.pending': `Next: ${o.agent}`,
        'newChat.modelSelector.trigger.agent.claudeCode': 'Claude Code',
        'newChat.modelSelector.trigger.unresolved': 'Model details unavailable',
        'pluginUi.settings': 'Plugin settings',
        'newChat.pluginEngines.group': 'Plugin engines',
        'newChat.pluginEngines.genericName': 'Plugin engine',
        'newChat.pluginEngines.defaultModel': 'Default model',
        'newChat.pluginEngines.defaultModelHint': 'Uses the engine’s own default',
        'newChat.pluginEngines.unavailable': 'Unavailable',
        'newChat.pluginEngines.byokRetryInstall': 'Retry installation',
        'newChat.pluginEngines.byokInstallFailed': 'Plugin installation failed',
        'newChat.pluginEngines.byokReviewInstall': 'Review and install',
        'newChat.pluginEngines.byokPermissionsBlocked': 'Unavailable: this plugin requests additional permissions.',
        'newChat.pluginEngines.byokBindingUnconfirmed': 'Could not confirm the provider binding. Try again later.',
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
const catalog = vi.hoisted((): ProviderView[] => [{
  id: 'anthropic',
  name: 'Anthropic',
  source: 'builtin',
  agents: ['claude-code'],
  auth: { method: 'oauth' },
  routing: { 'claude-code': { upstream: 'https://api.example.test', authStrategy: 'api-key-header' } },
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
const visibility = vi.hoisted(() => ({ hiddenModels: new Set<string>() }));
vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: (_agent: AgentKind, _providerId: string, model: Pick<CatalogModel, 'id' | 'defaultEnabled'>) =>
    !visibility.hiddenModels.has(model.id) && model.defaultEnabled !== false,
  useModelVisibilityVersion: () => 0,
}));
vi.mock('@/state/deviceLinkModelMirror', () => ({ useDeviceLinkModelMirrorVersion: () => 0 }));
vi.mock('@/hooks/useDevicesProviders', () => {
  const directories = new Map();
  return { useDevicesProviders: () => directories };
});

import { ModelSelector, ModelSelectorContent } from '../ModelSelector';
import { PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS } from '../UnifiedModelRail';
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
  type PluginEngineSelection,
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
import { __resetForTest as resetRecentModelsForTest, listRecentModels, recordRecentModel } from '@/state/recentModels';
import { agentDeviceFavoriteSource, PLUGIN_ENGINE_FAVORITE_WIRE_AGENT, providerShareFavoriteSource } from '@cindy/device-link';
import { engineIconKindOf } from '@/components/sidebar/VendorIcon';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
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
  usePluginEngines,
  usePluginEngineIdentity,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import { matchingHostRoutedPluginHarnesses, PLUGIN_ENGINES_INVOKE, pluginEngineHostRoutedProviderId, type PluginEngineView } from '../../../../shared/pluginEngines';
import { configurePluginHarnessRegistry } from '../../../../main/cindy-brain/pluginHarnesses';
import { listPluginEngineViews } from '../../../../main/maker-ipc/pluginEnginesIpc';
import { installedGhostStoragePart } from '../../../../shared/pluginIdentity';
import type { InstalledGhost } from '../../../../shared/ghost';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
import { createIpcError } from '../../../../shared/ipc-errors';
import { BUILTIN_PROVIDERS, type AgentKind, type CatalogModel, type ProviderView } from '@cindy/model-providers';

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
const leveled = engine('dsh-plugin:dsh', 'DeepSeek Harness', {
  models: [
    { id: 'pro', displayName: 'Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
    { id: 'flash', displayName: 'Flash', efforts: ['low', 'high'], defaultEffort: 'low' },
    { id: 'plain', displayName: 'Plain' },
  ],
});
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

const showAllModels = () => fireEvent.click(document.querySelector<HTMLElement>('[data-rail-item="all"]')!);
const showFavorites = () => {
  showAllModels();
  fireEvent.click(document.querySelector<HTMLElement>('[data-picker-sub-tab=":favorites"]')!);
};

afterEach(() => {
  cleanup();
  resetModelFavoritesForTest();
  resetRecentModelsForTest();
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

    const second = renderHook(() => useRemotePluginEngines('computer-b', 'once'));
    await act(async () => { await Promise.resolve(); });
    expect(second.result.current.engines).toEqual([initialDsh]);
    expect(invoke).toHaveBeenCalledTimes(1);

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

    await act(async () => {
      first.result.current.refresh();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_REFRESH_REREAD_MS);
    });
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls.filter((call) => call[1] === PLUGIN_ENGINES_INVOKE.REFRESH)).toHaveLength(1);

    markRemotePluginEnginesStale('computer-b');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_REFRESH_MS);
      first.result.current.refresh();
      await Promise.resolve();
    });
    expect(invoke.mock.calls.filter((call) => call[1] === PLUGIN_ENGINES_INVOKE.REFRESH)).toHaveLength(2);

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

it('discovers newly enabled remote engines after an initially empty list, stops in-flight refresh on leave, and keeps cross-engine default effort', async () => {
  vi.useFakeTimers();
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

    hasEngineOnPeer = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_REREAD_MS);
      draft.result.current.refresh();
      await Promise.resolve();
    });
    const branding = { name: 'Google Gemini', iconDataUrl: GOOGLE_GEMINI_MARK_DATA_URL, harnessBrand: 'antigravity' };
    expect(draft.result.current.engines).toEqual([{ ...newlyEnabled, ...branding }]);
    expect(invoke.mock.calls.filter((call) => call[1] === PLUGIN_ENGINES_INVOKE.REFRESH)).toHaveLength(1);

    const callsWhenLeaving = invoke.mock.calls.length;
    draft.rerender({ active: false });
    await act(async () => {
      finishRefresh();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(DEVICE_PLUGIN_ENGINES_REFRESH_REREAD_MS);
    });
    expect(invoke.mock.calls).toHaveLength(callsWhenLeaving);

    draft.rerender({ active: true });
    await act(async () => { await Promise.resolve(); });
    expect(draft.result.current.engines).toEqual([{ ...newlyPublished, ...branding }]);
    expect(invoke.mock.calls).toHaveLength(callsWhenLeaving + 1);
    expect(invoke.mock.calls.filter((call) => call[1] === PLUGIN_ENGINES_INVOKE.REFRESH)).toHaveLength(1);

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

  it('gives each engine its own rail tab with the plugin icon, listing only that engine', () => {
    const onSelect = vi.fn();
    renderDraftPicker({ engines: [dsh, gemini, known], active: null, onSelect });
    const list = () => screen.getByRole('listbox', { name: 'Models' });
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic' }));
    expect(within(list()).queryByRole('group', { name: 'Plugin engines' })).toBeNull();
    expect(within(list()).getByText('Opus 5')).toBeTruthy();

    const dshTab = screen.getByRole('button', { name: 'DeepSeek Harness' });
    expect(dshTab.querySelector('img')?.getAttribute('src')).toBe(DSH_ICON);
    expect(screen.getByRole('button', { name: 'OpenCode' }).querySelector('img')).toBeNull();

    fireEvent.click(dshTab);
    expect(screen.getByRole('button', { name: 'DeepSeek Harness' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(list()).queryByText('Opus 5')).toBeNull();
    expect(within(list()).queryByRole('group', { name: 'OpenCode' })).toBeNull();
    fireEvent.click(within(within(list()).getByRole('group', { name: 'DeepSeek Harness' })).getByRole('option'));
    expect(onSelect).toHaveBeenCalledWith({ providerId: dsh.providerId, modelId: PLUGIN_ENGINE_DEFAULT_MODEL });
  });

  it('hides unavailable engines from the picker unless one is already the active task choice, and selects the engine default', () => {
    const onSelect = vi.fn();
    const view = renderDraftPicker({ engines: [dsh, gemini, known], active: null, onSelect });
    showAllModels();
    const group = screen.getByRole('group', { name: 'Plugin engines' });

    expect(within(group).queryByRole('group', { name: 'Gemini CLI' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Gemini CLI' })).toBeNull();

    const ocGroup = within(group).getByRole('group', { name: 'OpenCode' });
    expect(within(ocGroup).getAllByRole('option').map((row) => row.textContent)).toEqual(['OC LargeOpenCode', 'OC SmallOpenCode']);
    expect(ocGroup.querySelector('img')).toBeNull();

    const dshGroup = within(group).getByRole('group', { name: 'DeepSeek Harness' });
    expect(dshGroup.querySelector('[role="option"] img')?.getAttribute('src')).toBe(DSH_ICON);
    fireEvent.click(within(dshGroup).getByRole('option', { name: /Default model/ }));
    expect(onSelect).toHaveBeenCalledWith({ providerId: 'acp-plugin:dsh-plugin:dsh', modelId: PLUGIN_ENGINE_DEFAULT_MODEL });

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

  it('omits the standalone default of a BYOK relay-only engine in All and search', async () => {
    const droid = engine('_ns__test__droid:droid', 'Factory Droid', { byokModelRelay: true, hostModelRouting: { protocols: ['anthropic-messages'] } });
    const ordinary = { ...agy, hostModelRouting: { protocols: ['openai-chat' as const] } };
    renderDraftPicker({ engines: [droid, ordinary], active: null, onSelect: vi.fn() });
    showAllModels();
    const list = within(screen.getByRole('listbox', { name: 'Models' }));
    const droidInAll = list.queryByRole('group', { name: 'Factory Droid' });
    const ordinaryGroup = list.getByRole('group', { name: 'Antigravity' });
    expect(within(ordinaryGroup).getByRole('option', { name: /Default model/ })).toBeTruthy();

    const search = screen.getByRole('textbox', { name: 'Search models' });
    await act(async () => { fireEvent.change(search, { target: { value: 'Factory Droid' } }); });
    expect(list.queryByRole('group', { name: 'Factory Droid' })).toBeNull();
    expect(droidInAll).toBeNull();
  });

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
    expect(within(there).getByRole('option').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'DeepSeek Harness' }));
    const here = within(list).getByRole('group', { name: 'DeepSeek Harness' });
    expect(within(here).getByRole('option').getAttribute('aria-selected')).not.toBe('true');
    expect(screen.getByRole('button', { name: 'DeepSeek Harness' }).querySelector('[data-remote-source-mark]')).toBeNull();
    expect(screen.getByRole('button', { name: 'DeepSeek Harness · Studio Mac' }).querySelector('[data-remote-source-mark]')).not.toBeNull();

    fireEvent.click(within(here).getByRole('option'));
    expect(onSelect).toHaveBeenLastCalledWith({ providerId: dsh.providerId, modelId: PLUGIN_ENGINE_DEFAULT_MODEL });
    fireEvent.click(screen.getByRole('button', { name: 'DeepSeek Harness · Studio Mac' }));
    fireEvent.click(within(within(list).getByRole('group', { name: 'DeepSeek Harness · Studio Mac' })).getByRole('option'));
    expect(onSelect).toHaveBeenLastCalledWith({ providerId: dsh.providerId, modelId: PLUGIN_ENGINE_DEFAULT_MODEL, deviceId: 'computer-b' });
  });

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

  it('offers the engines of the task computer’s sources under remote control, read through that computer', async () => {
    const shared = { ...engine('dsh-acp:dsh', 'DeepSeek Harness'), remoteUse: { supported: true, shareSupported: true, enabled: true } };
    const sources = controlledPluginEngineSources('device-b', [
      { deviceId: 'device-a', name: 'Studio' },
      { deviceId: 'share:p', name: 'DSH · Magi', favoriteSource: { providerId: shared.providerId } },
      { deviceId: 'share:builtin', name: 'Anthropic · Magi', favoriteSource: { providerId: 'anthropic' } },
    ], (id) => (id === 'share:p' ? '来自 Magi 的分享' : null));
    expect(sources.map((source) => [source.deviceId, source.name])).toEqual([['device-a', 'Studio'], ['share:p', '来自 Magi 的分享']]);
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

  it('offers another computer’s and a friend’s shared plugin engines install-free, hides an unauthenticated local copy, and never falls back to this computer’s engine', () => {
    const offered = { supported: true, enabled: true };
    const remoteCatalogues = new Map<string, readonly PluginEngineView[] | null>([
      ['computer-b', [
        { ...engine('_root__dsh-plugin:dsh', 'DeepSeek Harness'), remoteUse: offered },
        { ...engine('cursor-plugin:cursor', 'Cursor'), remoteUse: offered },
        { ...known, remoteUse: { supported: true, enabled: false } },
        { ...agy, remoteUse: { supported: false, enabled: false } },
        { ...gemini, remoteUse: offered },
        engine('old-plugin:old', 'Older Cindy'),
      ]],
      ['share:s1', [
        { ...engine('dsh-acp:dsh', 'DeepSeek Harness'), remoteUse: { supported: true, shareSupported: true, enabled: true } },
      ]],
      ['share:empty', [
        { ...engine('agy-acp:agy', 'Antigravity'), models: [], defaultModelAllowed: false, remoteUse: { supported: true, shareSupported: true, enabled: true } },
      ]],
      ['computer-c', null],
    ]);
    const devices = [
      { deviceId: 'computer-b', name: 'Studio Mac' },
      { deviceId: 'share:s1', name: '来自 Magi 的分享' },
      { deviceId: 'share:empty', name: '来自 Lizi 的分享' },
      { deviceId: 'computer-c', name: null },
    ];

    const choices = remotePluginEngineChoices(devices, remoteCatalogues, (id, name) => name ?? id, []);
    expect(choices.map((choice) => [choice.providerId, choice.deviceId, choice.deviceName])).toEqual([
      ['acp-plugin:_root__dsh-plugin:dsh', 'computer-b', 'Studio Mac'],
      ['acp-plugin:cursor-plugin:cursor', 'computer-b', 'Studio Mac'],
      ['acp-plugin:dsh-acp:dsh', 'share:s1', '来自 Magi 的分享'],
    ]);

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
      agentKind: 'acp', providerId: 'acp-plugin:dsh-acp:dsh', model: 'default', effort: '', fastMode: false, agentDeviceId: 'share:s1',
    });
    const remote = resolveActivePluginEngine([dsh, ...choices], {
      providerId: 'acp-plugin:_root__dsh-plugin:dsh', deviceId: 'computer-b', modelId: 'default',
    });
    expect(pluginEngineSessionCreateFields(remote!)).toEqual({
      agentKind: 'acp', providerId: 'acp-plugin:_root__dsh-plugin:dsh', model: 'default', effort: '', fastMode: false, agentDeviceId: 'computer-b',
    });
    expect(resolveActivePluginEngine([dsh], {
      providerId: 'acp-plugin:_root__dsh-plugin:dsh', deviceId: 'computer-b', modelId: 'default',
    })).toBeNull();
    expect(pluginEngineSessionCreateFields(resolveActivePluginEngine([dsh, ...choices], { providerId: dsh.providerId, modelId: 'default' })!))
      .not.toHaveProperty('agentDeviceId');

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
    expect(rows.map(levelOf)).toEqual(['max', 'low', null]);
    expect(rows[2]!.querySelector('[data-row-customize]')).toBeNull();

    await act(async () => {
      fireEvent.click(rows[0]!.querySelector<HTMLElement>('[data-row-customize]')!);
    });
    const slider = await screen.findByRole('slider', { hidden: true });
    expect(slider.getAttribute('aria-valuetext')).toBe('max');
    await act(async () => {
      fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    });
    expect(onSelect).toHaveBeenLastCalledWith({ providerId: leveled.providerId, modelId: 'pro', effort: 'high' });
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

  const speedy = engine('dsh-plugin:dsh', 'DeepSeek Harness', {
    models: [
      { id: 'two', displayName: 'Two', speeds: ['standard', 'fast'] },
      { id: 'three', displayName: 'Three', efforts: ['low', 'high'], defaultEffort: 'high', speeds: ['standard', 'fast', 'ultrafast'] },
      { id: 'skip', displayName: 'Skip', speeds: ['standard', 'ultrafast'] },
      { id: 'plain', displayName: 'Plain' },
    ],
  });
  const speedRows = () => within(within(screen.getByRole('listbox', { name: 'Models' }))
    .getByRole('group', { name: 'DeepSeek Harness' })).getAllByRole('option');

  it.each([
    [0, ['Standard', 'Fast']],
    [1, ['Standard', 'Fast', 'Ultrafast']],
    [2, ['Standard', 'Ultrafast']],
  ] as const)('offers only the speeds row %i declares', async (index, labels) => {
    renderDraftPicker({ engines: [speedy], active: { providerId: speedy.providerId, modelId: 'plain' }, speedConfigurable: true, onSelect: vi.fn() });
    await act(async () => fireEvent.click(speedRows()[index]!.querySelector<HTMLElement>('[data-row-quick-config]')!));
    const speeds = await screen.findByRole('radiogroup', { name: 'Speed', hidden: true });
    expect(within(speeds).getAllByRole('radio', { hidden: true }).map((item) => item.textContent)).toEqual(labels);
  });

  it('hides speed where the model has none or the surface cannot carry it', () => {
    const view = renderDraftPicker({ engines: [speedy], active: { providerId: speedy.providerId, modelId: 'plain' }, speedConfigurable: true, onSelect: vi.fn() });
    expect(speedRows()[3]!.querySelector('[data-row-quick-config], [data-row-customize]')).toBeNull();
    view.unmount();
    renderDraftPicker({ engines: [speedy], active: { providerId: speedy.providerId, modelId: 'two', fastMode: true }, onSelect: vi.fn() });
    expect(speedRows()[0]!.querySelector('[data-row-quick-config], [data-plugin-engine-speed]')).toBeNull();
  });

  it('carries a speed to a model that offers it and resets it on one that does not', async () => {
    const onSelect = vi.fn();
    renderDraftPicker({
      engines: [speedy], speedConfigurable: true, onSelect,
      active: { providerId: speedy.providerId, modelId: 'two', fastMode: true },
    });
    expect(speedRows()[0]!.querySelector('[data-plugin-engine-speed]')?.getAttribute('data-plugin-engine-speed')).toBe('fast');
    await act(async () => fireEvent.click(speedRows()[1]!));
    expect(onSelect).toHaveBeenLastCalledWith({ providerId: speedy.providerId, modelId: 'three', fastMode: true });
    await act(async () => fireEvent.click(speedRows()[2]!));
    expect(onSelect).toHaveBeenLastCalledWith({ providerId: speedy.providerId, modelId: 'skip', fastMode: false });
    await act(async () => fireEvent.click(speedRows()[3]!));
    expect(onSelect).toHaveBeenLastCalledWith({ providerId: speedy.providerId, modelId: 'plain' });
  });

  it('keeps the level when only the speed changes and saves both in a favorite', async () => {
    const onSelectEffort = vi.fn();
    renderDraftPicker({
      engines: [speedy], speedConfigurable: true, onSelect: vi.fn(), onSelectEffort,
      active: { providerId: speedy.providerId, modelId: 'three', effort: 'low', fastMode: 'ultrafast' },
    });
    await act(async () => fireEvent.click(within(speedRows()[1]!).getByRole('button', { name: 'Add favorite' })));
    expect(listModelFavorites()).toMatchObject([{ modelId: 'three', effort: 'low', fast: 'ultrafast' }]);
    await act(async () => fireEvent.click(speedRows()[1]!.querySelector<HTMLElement>('[data-row-quick-config]')!));
    await act(async () => fireEvent.click(await screen.findByRole('radio', { name: 'Fast', hidden: true })));
    expect(onSelectEffort).toHaveBeenCalledWith({ providerId: speedy.providerId, modelId: 'three', effort: 'low', fastMode: true });
  });

  it('shows the speed chosen for a source route that takes effect with the next message', () => {
    const selection = { type: 'route' as const, id: 'src:three' };
    const parent = { id: 'auto:speedy', name: 'Speedy' };
    render(React.createElement(ModelSelector, {
      purpose: 'chat' as const, modelId: 'claude-opus-5', effort: 'high' as const, onModelChange: vi.fn(), onEffortChange: vi.fn(),
      currentProviderId: 'anthropic', onProviderChange: vi.fn(), onUnifiedSelect: vi.fn(), vendorKey: 'cc' as const, remoteAgent: undefined,
      actualRoute: true, useMorphPopover: true, showEffortShortcut: true,
      pluginEngines: { engines: [speedy], speedConfigurable: true, active: null, running: null, onSelect: vi.fn() },
      modelGroups: {
        config: { sourceRoutes: [{ id: parent.id, name: 'Speedy', strategy: 'expiring' as const, sources: [{ providerId: speedy.providerId }] }],
          routes: [{ id: selection.id, name: 'Three', strategy: 'expiring' as const, parent,
          candidates: [{ agentKind: 'acp' as const, providerId: speedy.providerId, model: 'three' }] }] },
        active: selection,
        managedMeta: { selection, routeName: 'Speedy', parentId: parent.id, parentName: parent.name,
          isSourceRoute: true, autoSwitch: true, pendingSwitch: true, deferredFastMode: 'ultrafast' as const },
        onSelect: vi.fn(), onPickMerged: vi.fn(async () => true),
      },
    }));
    fireEvent.click(document.querySelector<HTMLElement>('button[aria-haspopup="listbox"]')!);
    const row = document.querySelector('[data-plugin-engine-model="sroute:auto:speedy#three"]');
    expect(row?.getAttribute('aria-selected')).toBe('true');
    expect(row?.querySelector('[data-plugin-engine-speed="ultrafast"]')).toBeTruthy();
  });

  it('changes only the speed of the running model without selecting the model again', async () => {
    const onSelect = vi.fn();
    const onSelectSpeed = vi.fn();
    renderDraftPicker({
      engines: [speedy], speedConfigurable: true, onSelect, onSelectSpeed,
      active: { providerId: speedy.providerId, modelId: 'two' },
    });
    await act(async () => fireEvent.click(speedRows()[0]!.querySelector<HTMLElement>('[data-row-quick-config]')!));
    await act(async () => fireEvent.click(await screen.findByRole('radio', { name: 'Fast', hidden: true })));
    expect(onSelectSpeed).toHaveBeenCalledExactlyOnceWith(true);
    expect(onSelect).not.toHaveBeenCalled();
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
    expect(pluginEngineSessionCreateFields(active!)).toEqual({ agentKind: 'acp', providerId: view.providerId, model, effort: '', fastMode: false });
  });

  it.each([
    ['unavailable engine', { providerId: gemini.providerId, modelId: 'default' }],
    ['plugin removed', { providerId: 'acp-plugin:gone:gone', modelId: 'default' }],
    ['not a plugin engine id', { providerId: 'anthropic', modelId: 'claude-opus-5' }],
  ] as const)('falls back to the built-in model when the remembered engine cannot run: %s', (_label, selection) => {
    expect(resolveActivePluginEngine([dsh, gemini, known], selection)).toBeNull();
  });
});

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
    expect(start(undefined, 'bypassPermissions')).toBe('bypassPermissions');
    expect(start(undefined, 'auto')).toBe('auto');
    expect(start('bypassPermissions', 'auto')).toBe('auto');
    expect(start(undefined, 'acceptEdits')).toBe('acceptEdits');
    expect(start('ask')).toBe('default');
    expect(start(undefined, 'ask')).toBe('default');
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

  const agy = engine('fixture:agy', 'Google Gemini', {
    harnessBrand: 'antigravity', iconDataUrl: GOOGLE_GEMINI_MARK_DATA_URL, standaloneProvider: true,
    hostModelRouting: { protocols: ['google-generative-ai'] },
    models: [{ id: 'neon', displayName: 'Subscription Neon' }],
  });
  const custom: ProviderView = {
    id: 'custom-host', name: 'Orchid API', source: 'user', agents: ['pi'], connected: true,
    auth: { method: 'apiKey' },
    routing: { pi: { wireProtocol: 'google-generative-ai', upstream: 'https://fixture.invalid', authStrategy: 'api-key-header' } },
    models: { pi: [{ ...row('neon', 'Gemini Neon'), piApi: 'google-generative-ai' }] },
  };

  it.each(['draft', 'session', 'pending'])('identifies the custom Antigravity source on the %s trigger', state => {
    const selection = { providerId: pluginEngineHostRoutedProviderId(agy.key, custom.id), modelId: 'neon' };
    const selected = { ...selection, engine: agy, engineName: agy.name };
    render(<ModelSelector purpose="chat" modelId="neon" effort="" vendorKey="pi" remoteAgent={undefined}
      onModelChange={vi.fn()} onEffortChange={vi.fn()}
      providersOverride={[{ ...custom, id: 'other', name: 'Other API' }, custom]}
      pluginEngines={state === 'draft' ? { engines: [agy], active: selection, onSelect: vi.fn() } : undefined}
      pluginEngineSession={state === 'session' ? { ...selected, onSelectModel: vi.fn() } : undefined}
      pluginEnginePending={state === 'pending' ? selected : undefined}
    />);
    const trigger = screen.getByRole('button', { name: /Antigravity · Orchid API.*Gemini Neon/ });
    expect(trigger.textContent).toContain('Orchid API');
    expect(trigger.textContent).toContain('Gemini Neon');
    expect(trigger.title).toContain('Antigravity · Orchid API');
    expect(trigger.title).not.toMatch(/Google Gemini|Other API|custom-host/);
  });

  it('does not infer an Antigravity account from a matching model on a different source', () => {
    renderTrigger(agy, 'removed-provider', 'neon', [custom]);
    const trigger = screen.getByRole('button', { name: 'Select model. Current: Antigravity · Model details unavailable' });
    expect(trigger.textContent).not.toMatch(/Google Gemini|Orchid API|removed-provider/);
  });

  it('shows the active custom Antigravity route in its provider row and keeps it on selection', async () => {
    const selection = { providerId: pluginEngineHostRoutedProviderId(agy.key, custom.id), modelId: 'neon' };
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    render(<ModelSelector purpose="chat" modelId="neon" effort="" vendorKey="pi" remoteAgent={undefined}
      onModelChange={onModelChange} onEffortChange={vi.fn()} providersOverride={[custom]}
      pluginEngines={{ engines: [agy], active: selection, onSelect }}
    />);
    fireEvent.click(screen.getByRole('button', { name: /Select model/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Orchid API' }));
    const model = await screen.findByRole('option', { name: /Gemini Neon/ });
    expect(model.querySelector('[data-unified-triple]')?.textContent).toBe('Antigravity');
    fireEvent.click(model);
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(expect.objectContaining(selection)));
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it('keeps the direct Google Gemini subscription separate from the custom Antigravity source', () => {
    render(<ModelSelector purpose="chat" modelId="neon" effort="" vendorKey="pi" remoteAgent={undefined}
      onModelChange={vi.fn()} onEffortChange={vi.fn()} providersOverride={[custom]}
      pluginEngines={{ engines: [agy], active: { providerId: agy.providerId, modelId: 'neon' }, onSelect: vi.fn() }}
    />);
    const trigger = screen.getByRole('button', { name: 'Select model. Current: Google Gemini · Subscription Neon' });
    expect(trigger.textContent).toBe('Subscription Neon');
  });

  it('shows the selected model name from the chosen host provider', () => {
    const unrelated = source('other-source', row(grokId, 'Wrong source name'), 'user');
    renderTrigger(grok, xai.id, grokId, [unrelated, xai]);
    const trigger = screen.getByRole('button', { name: 'Select model. Current: Grok · Grok 4.7' });
    expect(trigger.textContent).toBe('Grok 4.7');
  });

  it('restores a selected non-prefixed xAI account from a BYOK and xAI allowlist', () => {
    const provider: ProviderView = {
      ...source('grok-account', row(grokId, 'Grok 4.7'), 'user'),
      auth: { method: 'oauth', native: 'xai' },
    };
    const view = engine('grok-plugin:grok', 'Grok', {
      hostModelRouting: { protocols: ['openai-responses'], providers: ['byok', 'xai'] },
    });
    const [picked] = matchingHostRoutedPluginHarnesses([view], {
      providerId: provider.id,
      capabilities: { codex: { outboundApi: 'openai-responses' } },
    }, null, provider);
    expect(picked).toBe(view);
    const saved = { providerId: pluginEngineHostRoutedProviderId(picked!.key, provider.id), modelId: grokId };
    const restored = resolveActivePluginEngine([view], saved, undefined, [provider]);
    expect.soft(restored).toMatchObject({ engine: { providerId: saved.providerId }, modelId: grokId });

    renderTrigger(view, provider.id, grokId, [provider]);
    expect(screen.getByRole('button', { name: 'Select model. Current: Grok · Grok 4.7' }).textContent).toBe('Grok 4.7');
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

  it('shows the catalog name for the saved wire ID of the host model interface', () => {
    const provider = source('custom-host', boundModel('fixture-catalog-id', 'Host catalog model'), 'user');
    renderTrigger(grok, provider.id, wireModelId, [provider]);
    const trigger = screen.getByRole('button', { name: 'Select model. Current: Grok · Host catalog model' });
    expect(trigger.textContent).toBe('Host catalog model');
  });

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

  const hostRoutedFlyoutProvider = (): ProviderView => ({
    ...source('xai', { ...row(grokId, 'Grok 4.7'), efforts: ['low', 'high'], defaultEffort: 'high' }, 'builtin'),
    auth: { method: 'oauth', native: 'xai' },
    models: {
      codex: [
        { ...row(grokId, 'Grok 4.7'), efforts: ['low', 'high'], defaultEffort: 'high' },
        { ...row('grok-small', 'Grok Small'), efforts: ['low', 'high'], defaultEffort: 'high' },
      ],
    },
  });

  it('shows a saved Grok harness in its host provider favorites after reopening the picker', async () => {
    const provider: ProviderView = {
      ...BUILTIN_PROVIDERS.find(item => item.id === 'xai')!,
      auth: { method: 'oauth', native: 'xai' }, connected: true,
    };
    const otherAccount = { ...provider, id: 'xai-second', name: 'Second xAI', source: 'user' as const };
    const view = { ...grok, iconDataUrl: DSH_ICON };
    const onSelect = vi.fn<(selection: PluginEngineSelection) => void>();
    const onModelChange = vi.fn();
    const openProvider = (active: PluginEngineSelection | null) => {
      render(<ModelSelectorContent purpose="chat" modelId={grokId} effort="high" vendorKey="pi"
        currentProviderId={provider.id} remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()}
        providersOverride={[provider, otherAccount]} pluginEngines={{ engines: [view], active, onSelect }}
      />);
      fireEvent.click(document.querySelector('[data-rail-item="provider:xai"]')!);
    };
    const customize = async () => {
      const option = screen.getByRole('option', { name: /Grok 4\.7/ });
      fireEvent.click(within(option).getByRole('button', { name: 'Customize' }));
      return within(await screen.findByRole('group', { name: 'Grok 4.7 Options' }));
    };
    openProvider(null);
    const options = await customize();
    await act(async () => { fireEvent.click(options.getByRole('button', { name: 'Grok' })); });
    const selected = onSelect.mock.calls[0]![0];
    expect(selected.providerId).toBe(pluginEngineHostRoutedProviderId(view.key, provider.id));
    cleanup();
    openProvider(selected);
    const activeOptions = await customize();
    await act(async () => { fireEvent.click(activeOptions.getByRole('button', { name: 'Add favorite' })); });
    expect(listModelFavorites()).toEqual([expect.objectContaining({ providerId: selected.providerId, modelId: selected.modelId })]);
    cleanup();
    openProvider(null);
    const favorites = screen.getByRole('group', { name: 'Favorites' });
    const favorite = within(favorites).getByRole('option');
    expect(favorite.querySelector(`img[src="${DSH_ICON}"]`)).toBeTruthy();
    await act(async () => { fireEvent.click(favorite); });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith({ providerId: selected.providerId, modelId: selected.modelId, effort: selected.effort });
    expect(onModelChange).not.toHaveBeenCalled();
    fireEvent.click(document.querySelector('[data-rail-item="provider:xai-second"]')!);
    expect(screen.getByRole('option', { name: /Grok 4\.7/ })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Favorites' })).toBeNull();
  });

  it('filters host-routed favorites by model brand without including a different computer', () => {
    const provider: ProviderView = {
      ...source('custom-host', row(grokId, 'Grok 4.7'), 'user'),
      models: { codex: [row(grokId, 'Grok 4.7'), row('gpt-5.5', 'GPT'), row('gemini-3-pro', 'Gemini')] },
    };
    const providerId = pluginEngineHostRoutedProviderId(grok.key, provider.id);
    const remote = { ...grok, deviceId: 'computer-b' };
    addModelFavorite(pluginEngineFavoriteConfig({ providerId }, grokId, 'high')!);
    addModelFavorite(pluginEngineFavoriteConfig({ providerId, deviceId: remote.deviceId }, grokId, 'low')!);
    render(<ModelSelectorContent purpose="chat" modelId={grokId} effort="high" vendorKey="codex"
      currentProviderId={provider.id} remoteAgent={undefined} onModelChange={vi.fn()} onEffortChange={vi.fn()}
      providersOverride={[provider]} pluginEngines={{ engines: [grok, remote], active: null, onSelect: vi.fn() }}
    />);
    showFavorites();
    expect(screen.getAllByRole('option')).toHaveLength(2);
    fireEvent.click(document.querySelector('[data-rail-item="provider:custom-host"]')!);
    fireEvent.click(document.querySelector('[data-picker-sub-tab="openai"]')!);
    expect(screen.queryByRole('group', { name: 'Favorites' })).toBeNull();
    fireEvent.click(document.querySelector('[data-picker-sub-tab="xai"]')!);
    const favorites = screen.getByRole('group', { name: 'Favorites' });
    expect(levelOf(within(favorites).getByRole('option'))).toBe('high');
  });

  it('saves the active host-routed plugin from the ordinary model flyout and reselects it after rebuild', async () => {
    const view = { ...grok, iconDataUrl: DSH_ICON };
    const provider = hostRoutedFlyoutProvider();
    const routedProviderId = pluginEngineHostRoutedProviderId(view.key, provider.id);
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    function Picker({ active }: { active: boolean }) {
      return <ModelSelectorContent purpose="chat" modelId={grokId} effort="low" vendorKey="codex"
        currentProviderId={provider.id} remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()}
        providersOverride={[provider]}
        pluginEngines={{ engines: [view], active: active ? { providerId: routedProviderId, modelId: grokId, effort: 'low' } : null, onSelect }}
      />;
    }
    render(<Picker active />);
    showAllModels();
    const option = screen.getByRole('option', { name: /Grok 4\.7/ });
    fireEvent.click(within(option).getByRole('button', { name: 'Customize' }));
    const flyout = within(await screen.findByRole('group', { name: 'Grok 4.7 Options' }));
    expect(flyout.getByRole('button', { name: 'Grok' }).getAttribute('aria-pressed')).toBe('true');
    const sliderValue = flyout.getByRole('slider').getAttribute('aria-valuetext');
    expect(sliderValue).toBeTruthy();
    await act(async () => { fireEvent.click(flyout.getByRole('button', { name: 'Add favorite' })); });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onModelChange).not.toHaveBeenCalled();
    expect(listModelFavorites()).toEqual([expect.objectContaining({
      providerId: routedProviderId, modelId: grokId, agent: PLUGIN_ENGINE_FAVORITE_WIRE_AGENT, effort: sliderValue,
    })]);
    const [saved] = listModelFavorites();
    expect(resolvePluginEngineFavorite(saved!, [view], { providers: [provider] })?.engine.providerId).toBe(routedProviderId);
    expect(resolvePluginEngineFavorite({ ...saved!, modelId: 'grok-small' }, [view], { providers: [provider] })?.row.id).toBe('grok-small');
    expect(resolvePluginEngineFavorite({ ...saved!, modelId: 'unknown-model' }, [view], { providers: [provider] })).toBeNull();
    expect(resolvePluginEngineFavorite(saved!, [{ ...view, deviceId: 'computer-b' }], { providers: [provider] })).toBeNull();
    expect(resolvePluginEngineFavorite(saved!, [{ ...view, availability: { state: 'unavailable', reason: 'not-installed', message: 'Missing' } }], { providers: [provider] })).toBeNull();
    cleanup();
    render(<Picker active={false} />);
    showFavorites();
    const favorite = screen.getByRole('option', { name: /grok-4\.7/ });
    expect(favorite.querySelector(`img[src="${DSH_ICON}"]`)).toBeTruthy();
    expect(favorite.querySelector('[data-plugin-engine-effort]')?.getAttribute('data-plugin-engine-effort')).toBe(sliderValue);
    await act(async () => { fireEvent.click(favorite); });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      providerId: routedProviderId, modelId: grokId, effort: sliderValue,
    });
    await act(async () => { fireEvent.click(within(favorite).getByRole('button', { name: 'Remove favorite' })); });
    expect(listModelFavorites()).toEqual([]);
  });

  it('saves the active host-routed plugin from the ordinary model row star', async () => {
    const view = { ...grok, iconDataUrl: DSH_ICON };
    const provider = hostRoutedFlyoutProvider();
    const routedProviderId = pluginEngineHostRoutedProviderId(view.key, provider.id);
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    function Picker({ active }: { active: boolean }) {
      return <ModelSelectorContent purpose="chat" modelId={grokId} effort="low" vendorKey="codex"
        currentProviderId={provider.id} remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()}
        providersOverride={[provider]}
        pluginEngines={{ engines: [view], active: active ? { providerId: routedProviderId, modelId: grokId, effort: 'low' } : null, onSelect }}
      />;
    }
    render(<Picker active />);
    showAllModels();
    const option = screen.getByRole('option', { name: /Grok 4\.7/ });
    await act(async () => { fireEvent.click(within(option).getByRole('button', { name: 'Add favorite' })); });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onModelChange).not.toHaveBeenCalled();
    expect(listModelFavorites()).toEqual([expect.objectContaining({
      providerId: routedProviderId, modelId: grokId, agent: PLUGIN_ENGINE_FAVORITE_WIRE_AGENT, effort: 'high',
    })]);
    cleanup();
    render(<Picker active={false} />);
    showFavorites();
    const favorite = screen.getByRole('option', { name: /grok-4\.7/ });
    await act(async () => { fireEvent.click(favorite); });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      providerId: routedProviderId, modelId: grokId, effort: 'high',
    });
  });

  it('does not show or dispatch a host-routed favorite after its host provider is removed', async () => {
    const view = { ...grok, iconDataUrl: DSH_ICON };
    const provider = hostRoutedFlyoutProvider();
    const routedProviderId = pluginEngineHostRoutedProviderId(view.key, provider.id);
    const onSelect = vi.fn();
    function Picker({ providers, active }: { providers: ProviderView[]; active: boolean }) {
      return <ModelSelectorContent purpose="chat" modelId={grokId} effort="low" vendorKey="codex"
        currentProviderId={provider.id} remoteAgent={undefined} onModelChange={vi.fn()} onEffortChange={vi.fn()}
        providersOverride={providers}
        pluginEngines={{ engines: [view], active: active ? { providerId: routedProviderId, modelId: grokId, effort: 'low' } : null, onSelect }}
      />;
    }
    render(<Picker providers={[provider]} active />);
    showAllModels();
    const option = screen.getByRole('option', { name: /Grok 4\.7/ });
    fireEvent.click(within(option).getByRole('button', { name: 'Customize' }));
    const flyout = within(await screen.findByRole('group', { name: 'Grok 4.7 Options' }));
    await act(async () => { fireEvent.click(flyout.getByRole('button', { name: 'Add favorite' })); });
    const [saved] = listModelFavorites();
    expect(saved?.providerId).toBe(routedProviderId);
    expect(resolvePluginEngineFavorite(saved!, [view], { providers: [] })).toBeNull();
    expect(resolvePluginEngineFavorite(saved!, [view])).toBeNull();
    cleanup();
    render(<Picker providers={[]} active={false} />);
    showFavorites();
    expect(screen.queryByRole('option', { name: /grok-4\.7/ })).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('keeps the ordinary flyout on the built-in favorite without an active plugin for that model', async () => {
    const view = { ...grok, iconDataUrl: DSH_ICON };
    const provider = hostRoutedFlyoutProvider();
    const routedProviderId = pluginEngineHostRoutedProviderId(view.key, provider.id);
    const onSelect = vi.fn();
    function Picker({ activeModelId }: { activeModelId: string | null }) {
      return <ModelSelectorContent purpose="chat" modelId={grokId} effort="low" vendorKey="codex"
        currentProviderId={provider.id} remoteAgent={undefined} onModelChange={vi.fn()} onEffortChange={vi.fn()}
        providersOverride={[provider]}
        pluginEngines={{ engines: [view], active: activeModelId ? { providerId: routedProviderId, modelId: activeModelId, effort: 'low' } : null, onSelect }}
      />;
    }
    render(<Picker activeModelId={grokId} />);
    showAllModels();
    const small = screen.getByRole('option', { name: /Grok Small/ });
    fireEvent.click(within(small).getByRole('button', { name: 'Customize' }));
    const flyout = within(await screen.findByRole('group', { name: 'Grok Small Options' }));
    const sliderValue = flyout.getByRole('slider').getAttribute('aria-valuetext');
    await act(async () => { fireEvent.click(flyout.getByRole('button', { name: 'Add favorite' })); });
    expect(onSelect).not.toHaveBeenCalled();
    expect(listModelFavorites()).toEqual([expect.objectContaining({
      providerId: provider.id, modelId: 'grok-small', agent: 'codex', effort: sliderValue,
    })]);
    cleanup();
    render(<Picker activeModelId={null} />);
    showFavorites();
    const favorite = screen.getByRole('option', { name: /Grok Small/ });
    await act(async () => { fireEvent.click(within(favorite).getByRole('button', { name: 'Remove favorite' })); });
    expect(listModelFavorites()).toEqual([]);
  });

  it('does not fall back to a built-in favorite while the active host-routed plugin is unavailable', async () => {
    const view = { ...grok, availability: { state: 'unavailable', reason: 'not-installed', message: 'Missing' } as PluginEngineView['availability'] };
    const provider = hostRoutedFlyoutProvider();
    const routedProviderId = pluginEngineHostRoutedProviderId(view.key, provider.id);
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    render(<ModelSelectorContent purpose="chat" modelId={grokId} effort="low" vendorKey="codex"
      currentProviderId={provider.id} remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()}
      providersOverride={[provider]}
      pluginEngines={{ engines: [view], active: { providerId: routedProviderId, modelId: grokId, effort: 'low' }, onSelect }}
    />);
    showAllModels();
    const option = screen.getByRole('option', { name: /Grok 4\.7/ });
    fireEvent.click(within(option).getByRole('button', { name: 'Customize' }));
    const flyout = within(await screen.findByRole('group', { name: 'Grok 4.7 Options' }));
    await act(async () => { fireEvent.click(flyout.getByRole('button', { name: 'Add favorite' })); });
    expect(listModelFavorites()).toEqual([]);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it('does not save a built-in favorite from the ordinary model row star while the active host-routed plugin is unavailable', async () => {
    const view = { ...grok, availability: { state: 'unavailable', reason: 'not-installed', message: 'Missing' } as PluginEngineView['availability'] };
    const provider = hostRoutedFlyoutProvider();
    const routedProviderId = pluginEngineHostRoutedProviderId(view.key, provider.id);
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    render(<ModelSelectorContent purpose="chat" modelId={grokId} effort="low" vendorKey="codex"
      currentProviderId={provider.id} remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()}
      providersOverride={[provider]}
      pluginEngines={{ engines: [view], active: { providerId: routedProviderId, modelId: grokId, effort: 'low' }, onSelect }}
    />);
    showAllModels();
    const option = screen.getByRole('option', { name: /Grok 4\.7/ });
    await act(async () => { fireEvent.click(within(option).getByRole('button', { name: 'Add favorite' })); });
    expect(listModelFavorites()).toEqual([]);
    expect(within(option).getByRole('button', { name: 'Add favorite' })).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it('saves a built-in favorite from the ordinary model row star for a model without the active host-routed plugin', async () => {
    const view = { ...grok, iconDataUrl: DSH_ICON };
    const provider = hostRoutedFlyoutProvider();
    const routedProviderId = pluginEngineHostRoutedProviderId(view.key, provider.id);
    const onSelect = vi.fn();
    render(<ModelSelectorContent purpose="chat" modelId={grokId} effort="low" vendorKey="codex"
      currentProviderId={provider.id} remoteAgent={undefined} onModelChange={vi.fn()} onEffortChange={vi.fn()}
      providersOverride={[provider]}
      pluginEngines={{ engines: [view], active: { providerId: routedProviderId, modelId: grokId, effort: 'low' }, onSelect }}
    />);
    showAllModels();
    const small = screen.getByRole('option', { name: /Grok Small/ });
    await act(async () => { fireEvent.click(within(small).getByRole('button', { name: 'Add favorite' })); });
    expect(listModelFavorites()).toEqual([expect.objectContaining({
      providerId: provider.id, modelId: 'grok-small', agent: 'codex', effort: 'high',
    })]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each([true, false])('saves a recent row star as the built-in recent configuration when a host-routed plugin is active (available: %s)', async (available) => {
    const view = available ? { ...grok, iconDataUrl: DSH_ICON } : {
      ...grok, availability: { state: 'unavailable', reason: 'not-installed', message: 'Missing' } as PluginEngineView['availability'],
    };
    const provider = hostRoutedFlyoutProvider();
    const routedProviderId = pluginEngineHostRoutedProviderId(view.key, provider.id);
    const onSelect = vi.fn();
    recordRecentModel({ providerId: provider.id, modelId: grokId, agent: 'codex', effort: 'low' }, 1000);
    render(<ModelSelectorContent purpose="chat" modelId={grokId} effort="low" vendorKey="codex"
      currentProviderId={provider.id} remoteAgent={undefined} onModelChange={vi.fn()} onEffortChange={vi.fn()}
      providersOverride={[provider]}
      pluginEngines={{ engines: [view], active: { providerId: routedProviderId, modelId: grokId, effort: 'low' }, onSelect }}
    />);
    showAllModels();
    await act(async () => { fireEvent.click(document.querySelector<HTMLElement>('[data-picker-sub-tab=":recent"]')!); });
    const option = screen.getByRole('option', { name: /Grok 4\.7/ });
    await act(async () => { fireEvent.click(within(option).getByRole('button', { name: 'Add favorite' })); });
    expect(listModelFavorites()).toEqual([expect.objectContaining({
      providerId: provider.id, modelId: grokId, agent: 'codex', effort: 'low',
    })]);
    expect(within(option).getByRole('button', { name: 'Remove favorite' })).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe('BYOK host-routed plugin engine trigger', () => {
  const droid = engine('_ns__test__droid:droid', 'Factory Droid', { byokModelRelay: true, hostModelRouting: { protocols: ['anthropic-messages'] } });
  const sonnetId = 'byok-claude-code/claude-sonnet-5-5';
  const row = (id: string, name: string): CatalogModel => ({
    id, name, contextWindow: 200_000, efforts: [], defaultEffort: null,
  });
  const source = (id: string, agent: AgentKind, wireProtocol: 'anthropic-messages' | 'openai-responses',
    model: CatalogModel, source: ProviderView['source']): ProviderView => ({
    id, name: id, source, agents: [agent], auth: { method: 'oauth' }, connected: true,
    routing: { [agent]: { wireProtocol, upstream: 'https://fixture.invalid', authStrategy: 'api-key-header' } },
    models: { [agent]: [model] },
  });
  const byok = source('byok-claude-code', 'claude-code', 'anthropic-messages', row(sonnetId, 'Sonnet 5.5'), 'organization');
  const pluginOnlyProvider: ProviderView = {
    ...byok, agents: [], routing: {}, models: {}, byokPluginInstallState: 'installed',
    byokPluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Factory Droid' },
    byokPluginModels: [{
      ...row(sonnetId, 'Bound Sonnet'),
      byokPluginOnly: true,
      efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high',
      byokPluginEngine: { wireProtocol: 'anthropic-messages' },
    }],
  };
  const boundDroid = { ...droid, boundByokModels: { [byok.id]: [sonnetId] } };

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

  it.each([
    { view: droid, host: byok, modelId: sonnetId, displayName: 'Sonnet 5.5' },
  ])('shows the selected catalog model for $view.name', ({ view, host, modelId, displayName }) => {
    const unrelated = source('other-source', 'claude-code', 'anthropic-messages', row(modelId, 'Wrong source name'), 'user');
    renderTrigger(view, host.id, modelId, [unrelated, host]);
    const trigger = screen.getByRole('button', { name: `Select model. Current: ${view.name} · ${displayName}` });
    expect(trigger.textContent).toBe(displayName);
  });

  it.each([true, false])('keeps the bound BYOK route from the draft effort shortcut (dedicated callback: %s)', async (dedicated) => {
    const providerId = pluginEngineHostRoutedProviderId(droid.key, byok.id);
    const onSelect = vi.fn();
    const onSelectEffort = vi.fn();
    render(<ModelSelector purpose="chat" modelId="claude-opus-5" effort="" vendorKey="cc" remoteAgent={undefined}
      onModelChange={vi.fn()} onEffortChange={vi.fn()} providersOverride={[pluginOnlyProvider]}
      useMorphPopover showEffortShortcut
      pluginEngines={{
        engines: [boundDroid], active: { providerId, modelId: sonnetId },
        onSelect, ...(dedicated ? { onSelectEffort } : {}),
      }} />);
    const shortcut = document.querySelector<HTMLElement>('[data-composer-effort-trigger]');
    expect(shortcut).toBeTruthy();
    await act(async () => { fireEvent.click(shortcut!); });
    const slider = await screen.findByRole('slider');
    expect(slider.getAttribute('aria-valuetext')).toBe('high');
    await act(async () => { fireEvent.keyDown(slider, { key: 'End' }); });
    expect(dedicated ? onSelectEffort : onSelect).toHaveBeenCalledExactlyOnceWith({
      providerId, modelId: sonnetId, effort: 'max',
    });
    expect(dedicated ? onSelect : onSelectEffort).not.toHaveBeenCalled();
  });

  it('selects the only available BYOK engine once the open model options receive its ready state', async () => {
    const secondId = 'droid-2';
    const view = { ...droid, boundByokModels: { [byok.id]: [sonnetId, secondId, 'disabled-droid'] } };
    const provider: ProviderView = {
      ...byok,
      models: { 'claude-code': [row('normal', 'Built-in Sonnet')] },
      byokPluginInstallState: 'installed',
      byokPluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Factory Droid' },
      byokPluginModels: [
        { ...row(sonnetId, 'Bound Sonnet'), sortOrder: 1, efforts: ['low', 'high', 'max'] as CatalogModel['efforts'], defaultEffort: 'high' as const }, row(secondId, 'Second Droid'),
        { ...row('disabled-droid', 'Disabled Droid'), disabled: true },
      ].map(model => ({ ...model, byokPluginEngine: { wireProtocol: 'anthropic-messages' } })),
    };
    const onSelect = vi.fn();
    const setupMessage = 'Confirm data flow in plugin settings';
    let publish: (engines: PluginEngineView[]) => void = () => {};
    const previous = window.electronAPI;
    window.electronAPI = { ...previous, maker: {
      ...previous?.maker,
      listPluginEngines: async () => [{
        ...view, availability: { state: 'unavailable', message: setupMessage },
      }],
      onPluginEnginesChanged: (callback: typeof publish) => {
        publish = callback;
        return () => {};
      },
    } } as typeof window.electronAPI;
    function Picker() {
      const engines = usePluginEngines();
      return <ModelSelectorContent purpose="chat" modelId="claude-opus-5" effort="high" vendorKey="cc"
        remoteAgent={undefined} onModelChange={vi.fn()} onEffortChange={vi.fn()} providersOverride={[provider]}
        pluginEngines={{ engines, active: null, onSelect }} />;
    }
    try {
      await act(async () => { render(<Picker />); });
      showAllModels();
      const list = within(screen.getByRole('listbox', { name: 'Models' }));
      const options = within(list.getByRole('group', { name: provider.name }));
      expect(options.getAllByRole('option')).toHaveLength(3);
      expect(options.getByRole('option', { name: /Built-in Sonnet/ })).toBeTruthy();
      expect(options.getByRole('option', { name: /Second Droid/ })).toBeTruthy();
      expect(options.queryByRole('option', { name: /Disabled Droid/ })).toBeNull();
      const bound = options.getByRole('option', { name: /Bound Sonnet/ });
      expect(within(bound).getByText(sonnetId)).toBeTruthy();
      fireEvent.click(bound);
      const flyout = within(await screen.findByRole('group', { name: 'Bound Sonnet Options' }));
      expect(flyout.getByText(setupMessage)).toBeTruthy();
      expect(flyout.queryByRole('button', { name: /Claude Code/ })).toBeNull();
      act(() => { publish([view]); });
      expect(flyout.queryByText(setupMessage)).toBeNull();
      expect(within(bound).getByText('high', { exact: true })).toBeTruthy();
      expect(flyout.getByRole('slider').getAttribute('aria-valuetext')).toBe('high');
      expect(flyout.getByRole<HTMLButtonElement>('button', { name: 'Factory Droid' }).disabled).toBe(false);
      expect(onSelect).not.toHaveBeenCalled();
      await act(async () => { fireEvent.keyDown(bound, { key: 'Enter' }); });
      expect(onSelect).toHaveBeenCalledExactlyOnceWith({
        providerId: pluginEngineHostRoutedProviderId(view.key, byok.id), modelId: sonnetId, permissionMode: 'ask', effort: 'high',
      });
    } finally {
      cleanup();
      window.electronAPI = previous;
      resetPluginEnginesStoreForTests();
    }
  });

  it('uses directory levels for the plugin route of a mixed model while preserving built-in levels', async () => {
    const view = { ...droid, boundByokModels: { [byok.id]: [sonnetId] } };
    const provider: ProviderView = {
      ...byok,
      models: { 'claude-code': [{ ...row(sonnetId, 'Mixed Sonnet'), efforts: ['medium', 'max'], defaultEffort: 'medium' }] },
      byokPluginModels: [{
        ...row(sonnetId, 'Mixed Sonnet'), efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high',
        byokPluginEngine: { wireProtocol: 'anthropic-messages' },
      }],
    };
    const onSelect = vi.fn();
    const providerId = pluginEngineHostRoutedProviderId(view.key, byok.id);
    function Picker({ bound }: { bound: boolean }) {
      return <ModelSelectorContent purpose="chat" modelId={sonnetId} effort="medium" vendorKey="cc"
        currentProviderId={byok.id} remoteAgent={undefined} onModelChange={vi.fn()} onEffortChange={vi.fn()}
        providersOverride={[provider]}
        pluginEngines={{ engines: [view], active: bound ? { providerId, modelId: sonnetId } : null, onSelect }}
      />;
    }
    const result = render(<Picker bound={false} />);
    showAllModels();
    const mixed = () => screen.getByRole('option', { name: /Mixed Sonnet/ });
    expect(within(mixed()).getByRole('button', { name: /Claude · medium/ })).toBeTruthy();
    result.rerender(<Picker bound />);
    fireEvent.click(within(mixed()).getByRole('button', { name: 'Customize' }));
    const slider = await screen.findByRole('slider');
    expect(slider.getAttribute('aria-valuetext')).toBe('high');
    await act(async () => { fireEvent.keyDown(slider, { key: 'End' }); });
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ providerId, modelId: sonnetId, effort: 'xhigh' }));
  });

  it('saves the active host-routed plugin from a mixed model flyout and reselects it after rebuild', async () => {
    const view = { ...droid, boundByokModels: { [byok.id]: [sonnetId] }, iconDataUrl: DSH_ICON };
    const provider: ProviderView = {
      ...byok,
      models: { 'claude-code': [{ ...row(sonnetId, 'Mixed Sonnet'), efforts: ['medium', 'max'], defaultEffort: 'medium' }] },
      byokPluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Factory Droid' },
      byokPluginInstallState: 'installed',
      byokPluginModels: [{
        ...row(sonnetId, 'Mixed Sonnet'), efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high',
        byokPluginEngine: { wireProtocol: 'anthropic-messages' },
      }],
    };
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    const routedProviderId = pluginEngineHostRoutedProviderId(view.key, byok.id);
    function Picker({ bound }: { bound: boolean }) {
      return <ModelSelectorContent purpose="chat" modelId={sonnetId} effort="medium" vendorKey="cc"
        currentProviderId={byok.id} remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()}
        providersOverride={[provider]}
        pluginEngines={{ engines: [view], active: bound ? { providerId: routedProviderId, modelId: sonnetId, effort: 'xhigh' } : null, onSelect }}
      />;
    }
    render(<Picker bound />);
    showAllModels();
    const mixed = screen.getByRole('option', { name: /Mixed Sonnet/ });
    fireEvent.click(within(mixed).getByRole('button', { name: 'Customize' }));
    const flyout = within(await screen.findByRole('group', { name: 'Mixed Sonnet Options' }));
    expect(flyout.getByRole('slider').getAttribute('aria-valuetext')).toBe('xhigh');
    await act(async () => { fireEvent.click(flyout.getByRole('button', { name: 'Add favorite' })); });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onModelChange).not.toHaveBeenCalled();
    expect(listModelFavorites()).toEqual([expect.objectContaining({
      providerId: routedProviderId, modelId: sonnetId, agent: PLUGIN_ENGINE_FAVORITE_WIRE_AGENT, effort: 'xhigh',
    })]);
    cleanup();
    render(<Picker bound={false} />);
    showFavorites();
    const favorite = screen.getByRole('option', { name: /Mixed Sonnet/ });
    expect(within(favorite).getByText('xhigh')).toBeTruthy();
    expect(favorite.querySelector(`img[src="${DSH_ICON}"]`)).toBeTruthy();
    await act(async () => { fireEvent.click(favorite); });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      providerId: routedProviderId, modelId: sonnetId, permissionMode: 'ask', effort: 'xhigh',
    });
  });

  it('does not restore hidden BYOK models as plugin-only rows', () => {
    const memberHidden = row('member-hidden-sonnet', 'Member-hidden Sonnet');
    const defaultHidden = { ...row('default-hidden-sonnet', 'Default-hidden Sonnet'), defaultEnabled: false };
    const visible = row(sonnetId, 'Visible bound Sonnet');
    const provider: ProviderView = {
      ...byok,
      models: { 'claude-code': [memberHidden, defaultHidden] },
      byokPluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Factory Droid' },
      byokPluginModels: [memberHidden, defaultHidden, {
        ...row('plugin-only-default-hidden', 'Default-hidden plugin-only Sonnet'), defaultEnabled: false,
      }, visible].map(model => ({ ...model, byokPluginEngine: { wireProtocol: 'anthropic-messages' } })),
    };
    const view = { ...droid, boundByokModels: { [byok.id]: provider.byokPluginModels!.map(model => model.id) } };
    catalog.push(provider);
    visibility.hiddenModels.add(memberHidden.id);
    try {
      renderDraftPicker({ engines: [view], active: null, onSelect: vi.fn() });
      showAllModels();
      const list = within(screen.getByRole('listbox', { name: 'Models' }));
      expect(list.getByText('Visible bound Sonnet')).toBeTruthy();
      expect(list.queryByText('Member-hidden Sonnet')).toBeNull();
      expect(list.queryByText('Default-hidden Sonnet')).toBeNull();
      expect(list.queryByText('Default-hidden plugin-only Sonnet')).toBeNull();
    } finally {
      visibility.hiddenModels.delete(memberHidden.id);
      catalog.splice(catalog.indexOf(provider), 1);
    }
  });

  it.each([false, true])('only opens the application when access changes while engine options are open (mixed=%s)', async mixed => {
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    const applyUrl = 'https://apply.example.test';
    const initialModel = pluginOnlyProvider.byokPluginModels![0];
    const preview = (locked: boolean) => {
      const model: CatalogModel = { ...initialModel, byokPluginOnly: !mixed, ...(locked ? { availability: 'requires_payment',
        upstreamAccess: { state: 'requires_application', reason: 'revoked', applyUrl } } : {}) };
      const provider: ProviderView = { ...pluginOnlyProvider, byokPluginModels: [model], ...(mixed ? {
        agents: byok.agents, routing: byok.routing, models: { 'claude-code': [model] },
      } : {}) };
      return <ConfirmDialogProvider><ModelSelectorContent purpose="chat" modelId="claude-opus-5" effort="high" vendorKey="cc"
        remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()} providersOverride={[provider]}
        pluginEngines={{ engines: [boundDroid], active: null, onSelect }} /></ConfirmDialogProvider>;
    };
    const previousRecent = listRecentModels();
    const mounted = render(preview(false));
    showAllModels();
    const option = () => screen.getByRole('option', { name: /Bound Sonnet/ });
    fireEvent.click(within(option()).getByRole('button', { name: 'Customize' }));
    const options = await screen.findByRole('group', { name: 'Bound Sonnet Options' });
    if (mixed) {
      expect(within(options).getByRole('button', { name: /Claude Code/ })).toBeTruthy();
      expect(within(options).getByRole('button', { name: /Factory Droid/ })).toBeTruthy();
    }
    mounted.rerender(preview(true));
    expect(screen.queryByRole('group', { name: 'Bound Sonnet Options' })).toBeNull();
    expect(option().hasAttribute('data-upstream-application-row')).toBe(true);
    expect(within(option()).queryByRole('button', { name: 'Customize' })).toBeNull();
    expect(within(option()).queryByRole('button', { name: 'Add favorite' })).toBeNull();
    const rail = document.querySelector<HTMLElement>(`[data-rail-item="provider:${byok.id}"]`)!;
    expect(rail).toBeTruthy();
    fireEvent.click(rail);
    expect(option().hasAttribute('data-upstream-application-row')).toBe(true);
    const list = screen.getByRole('listbox', { name: 'Models' });
    expect(list.querySelectorAll('[data-upstream-application-guide="group"]')).toHaveLength(1);
    expect(list.querySelector('[data-upstream-application-guide="row"]')).toBeNull();
    fireEvent.contextMenu(option());
    expect(screen.queryByRole('group', { name: 'Bound Sonnet Options' })).toBeNull();
    expect(option().getAttribute('aria-selected')).toBe('false');
    await act(async () => { fireEvent.keyDown(option(), { key: 'Enter' }); });
    const dialog = within(screen.getByRole('alertdialog'));
    expect(dialog.getByText('newChat.modelSelector.upstreamApplication.' + (mixed ? 'pluginPreparationMixed' : 'pluginPreparation'))).toBeTruthy();
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'newChat.modelSelector.upstreamApplication.dismiss' })); });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onModelChange).not.toHaveBeenCalled();
    expect(listModelFavorites()).toEqual([]);
    expect(listRecentModels()).toEqual(previousRecent);
  });

  it('does not restore a mixed model as a plugin-only option while the credential is pending', () => {
    const provider: ProviderView = { ...pluginOnlyProvider, connected: false, byokPluginModels: [{
      ...pluginOnlyProvider.byokPluginModels![0]!, byokPluginOnly: false, availability: 'requires_payment',
      upstreamAccess: { state: 'requires_application', reason: 'revoked' },
    }] };
    render(<ModelSelectorContent purpose="chat" modelId="claude-opus-5" effort="high" vendorKey="cc"
      remoteAgent={undefined} onModelChange={vi.fn()} onEffortChange={vi.fn()} providersOverride={[provider]}
      pluginEngines={{ engines: [], active: null, onSelect: vi.fn() }} />);
    showAllModels();
    expect(screen.queryByRole('option', { name: /Bound Sonnet/ })).toBeNull();
  });

  it('keeps the locked plugin model and application guide when the catalog is disconnected and no engines are reported', async () => {
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    const provider: ProviderView = { ...pluginOnlyProvider, connected: false, byokPluginModels: [{
      ...pluginOnlyProvider.byokPluginModels![0]!, availability: 'requires_payment',
      upstreamAccess: { state: 'requires_application', reason: 'revoked' },
    }] };
    render(<ConfirmDialogProvider><ModelSelectorContent purpose="chat" modelId="claude-opus-5" effort="high" vendorKey="cc"
      remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()} providersOverride={[provider]}
      pluginEngines={{ engines: [], active: null, onSelect }} /></ConfirmDialogProvider>);
    showAllModels();
    const row = screen.getByRole('option', { name: /Bound Sonnet/ });
    expect(row.hasAttribute('data-upstream-application-row')).toBe(true);
    expect(within(row).queryByRole('button', { name: 'Customize' })).toBeNull();
    await act(async () => { fireEvent.click(row); });
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText('newChat.modelSelector.upstreamApplication.pluginPreparation')).toBeTruthy();
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'newChat.modelSelector.upstreamApplication.dismiss' })); });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it('offers only the directory reasoning levels for a bound Droid model', async () => {
    const onSelect = vi.fn();
    render(<ModelSelectorContent purpose="chat" modelId="claude-opus-5" effort="high" vendorKey="cc"
      remoteAgent={undefined} onModelChange={vi.fn()} onEffortChange={vi.fn()} providersOverride={[pluginOnlyProvider]}
      pluginEngines={{ engines: [boundDroid], active: null, onSelect }} />);
    showAllModels();
    const option = screen.getByRole('option', { name: /Bound Sonnet/ });
    expect(option.querySelector('[data-row-quick-config]')).toBeNull();
    fireEvent.click(within(option).getByRole('button', { name: 'Customize' }));
    const flyout = within(await screen.findByRole('group', { name: 'Bound Sonnet Options' }));
    const slider = flyout.getByRole('slider');
    expect(slider.getAttribute('aria-valuetext')).toBe('high');
    expect(flyout.queryByRole('switch')).toBeNull();
    await act(async () => { fireEvent.keyDown(slider, { key: 'End' }); });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      providerId: pluginEngineHostRoutedProviderId(droid.key, byok.id), modelId: sonnetId, permissionMode: 'ask', effort: 'max',
    });
  });

  it('stars the exact Droid route and keeps an invalidated favorite visible and removable', async () => {
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    const makePicker = (engines?: PluginEngineView[], active: { providerId: string; modelId: string } | null = null) =>
      <ModelSelectorContent purpose="chat" modelId="claude-opus-5" effort="high" vendorKey="cc"
        remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()} providersOverride={[pluginOnlyProvider]}
        {...(engines ? { pluginEngines: { engines, active, onSelect } } : {})} />;
    const routedProviderId = pluginEngineHostRoutedProviderId(droid.key, byok.id);
    const mounted = render(makePicker([boundDroid]));
    showAllModels();
    const option = screen.getByRole('option', { name: /Bound Sonnet/ });
    await act(async () => { fireEvent.click(within(option).getByRole('button', { name: 'Add favorite' })); });
    expect(onSelect).not.toHaveBeenCalled();
    expect(listModelFavorites()).toEqual([expect.objectContaining({
      agent: PLUGIN_ENGINE_FAVORITE_WIRE_AGENT, providerId: routedProviderId, modelId: sonnetId,
    })]);
    expect(within(option).getByRole('button', { name: 'Remove favorite' })).toBeTruthy();
    fireEvent.click(document.querySelector('[data-rail-item="provider:byok-claude-code"]')!);
    const providerFavorites = screen.getByRole('group', { name: 'Favorites' });
    expect(within(providerFavorites).getByRole('option', { name: /Bound Sonnet/ })).toBeTruthy();
    showFavorites();
    const favorite = () => screen.getByRole('option', { name: /Bound Sonnet/ });
    await act(async () => { fireEvent.click(favorite()); });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({ providerId: routedProviderId, modelId: sonnetId, permissionMode: 'ask', effort: 'high' });
    mounted.rerender(makePicker([boundDroid], { providerId: routedProviderId, modelId: sonnetId }));
    expect(favorite().getAttribute('aria-selected')).toBe('true');
    expect(favorite().getAttribute('data-model-selected')).toBe('true');
    const otherDroid = engine('other-droid:droid', 'Other Droid', {
      byokModelRelay: true, hostModelRouting: { protocols: ['anthropic-messages'] }, boundByokModels: boundDroid.boundByokModels,
    });
    mounted.rerender(makePicker([boundDroid, otherDroid], {
      providerId: pluginEngineHostRoutedProviderId(otherDroid.key, byok.id), modelId: sonnetId,
    }));
    expect(favorite().getAttribute('aria-selected')).not.toBe('true');
    mounted.rerender(makePicker([{ ...boundDroid, boundByokModels: { [byok.id]: [] } }, otherDroid]));
    expect(within(favorite()).getByText('Unavailable')).toBeTruthy();
    expect(favorite().getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      fireEvent.click(favorite());
      fireEvent.keyDown(favorite(), { key: 'Enter' });
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onModelChange).not.toHaveBeenCalled();
    mounted.rerender(makePicker());
    expect(within(favorite()).getByText('Unavailable')).toBeTruthy();
    await act(async () => { fireEvent.click(within(favorite()).getByRole('button', { name: 'Remove favorite' })); });
    expect(screen.queryByRole('option', { name: /Bound Sonnet/ })).toBeNull();
    expect(listModelFavorites()).toEqual([]);
  });

  it('keeps an unbound BYOK host-routed favorite selectable until its engine is unavailable', async () => {
    const view: PluginEngineView = { ...droid, iconDataUrl: DSH_ICON };
    const provider: ProviderView = {
      ...byok,
      access: { kind: 'managed' },
      models: { 'claude-code': [{ ...row(sonnetId, 'Sonnet 5.5'), efforts: ['low', 'high'], defaultEffort: 'high' }] },
    };
    const routedProviderId = pluginEngineHostRoutedProviderId(view.key, provider.id);
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    const makePicker = (engines: PluginEngineView[], active: { providerId: string; modelId: string; effort?: 'high' } | null) =>
      <ModelSelectorContent purpose="chat" modelId={sonnetId} effort="high" vendorKey="cc"
        currentProviderId={provider.id} remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()}
        providersOverride={[provider]}
        pluginEngines={{ engines, active, onSelect }} />;
    const mounted = render(makePicker([view], { providerId: routedProviderId, modelId: sonnetId, effort: 'high' }));
    showAllModels();
    const option = screen.getByRole('option', { name: /Sonnet 5\.5/ });
    await act(async () => { fireEvent.click(within(option).getByRole('button', { name: 'Add favorite' })); });
    expect(listModelFavorites()).toEqual([expect.objectContaining({
      agent: PLUGIN_ENGINE_FAVORITE_WIRE_AGENT, providerId: routedProviderId, modelId: sonnetId, effort: 'high',
    })]);
    mounted.rerender(makePicker([view], null));
    showFavorites();
    const favorite = screen.getByRole('option', { name: new RegExp(sonnetId) });
    expect(favorite.getAttribute('aria-disabled')).not.toBe('true');
    expect(within(favorite).queryByText('Unavailable')).toBeNull();
    expect(favorite.querySelector(`img[src="${DSH_ICON}"]`)).toBeTruthy();
    await act(async () => { fireEvent.click(favorite); });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({ providerId: routedProviderId, modelId: sonnetId, effort: 'high' });
    expect(onModelChange).not.toHaveBeenCalled();
    mounted.rerender(makePicker([{ ...view, availability: { state: 'unavailable', reason: 'not-installed', message: 'Missing' } }], null));
    const unavailable = screen.getByRole('option', { name: new RegExp(sonnetId) });
    expect(within(unavailable).getByText('Unavailable')).toBeTruthy();
    expect(unavailable.getAttribute('aria-disabled')).toBe('true');
    await act(async () => { fireEvent.click(within(unavailable).getByRole('button', { name: 'Remove favorite' })); });
    expect(listModelFavorites()).toEqual([]);
  });

  it.each([
    {
      label: 'unbound engine on plugin-only provider',
      engines: () => [droid],
      provider: (): ProviderView => ({ ...pluginOnlyProvider, access: { kind: 'managed' } }),
    },
    {
      label: 'unbound engine after binding moved to another plugin',
      engines: () => [droid, engine('other-droid:droid', 'Other Droid', {
        byokModelRelay: true, hostModelRouting: { protocols: ['anthropic-messages'] }, boundByokModels: boundDroid.boundByokModels,
      })],
      provider: (): ProviderView => ({ ...pluginOnlyProvider, access: { kind: 'managed' } }),
    },
    {
      label: 'disconnected normal BYOK provider',
      engines: () => [droid],
      provider: (): ProviderView => ({ ...byok, access: { kind: 'managed' }, connected: false }),
    },
    {
      label: 'suspended normal BYOK provider',
      engines: () => [droid],
      provider: (): ProviderView => ({ ...byok, access: { kind: 'managed' }, suspended: true }),
    },
    {
      label: 'revoked normal BYOK model',
      engines: () => [droid],
      provider: (): ProviderView => ({
        ...byok,
        access: { kind: 'managed' },
        models: {
          'claude-code': [{
            ...row(sonnetId, 'Sonnet 5.5'),
            upstreamAccess: { state: 'requires_application', reason: 'revoked' },
          }],
        },
      }),
    },
  ])('keeps an unbound BYOK favorite unavailable for $label', async ({ engines, provider }) => {
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    const initialProvider: ProviderView = { ...pluginOnlyProvider, access: { kind: 'managed' } };
    const makePicker = (nextEngines: PluginEngineView[], nextProvider: ProviderView) => (
      <ModelSelectorContent purpose="chat" modelId="claude-opus-5" effort="high" vendorKey="cc"
        remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()}
        providersOverride={[nextProvider]}
        pluginEngines={{ engines: nextEngines, active: null, onSelect }} />
    );
    const mounted = render(makePicker([boundDroid], initialProvider));
    showAllModels();
    const option = screen.getByRole('option', { name: /Bound Sonnet/ });
    await act(async () => { fireEvent.click(within(option).getByRole('button', { name: 'Add favorite' })); });
    showFavorites();
    mounted.rerender(makePicker(engines(), provider()));
    const favorite = screen.getByRole('option', { name: new RegExp(`${sonnetId}|Bound Sonnet`) });
    expect(within(favorite).getByText('Unavailable')).toBeTruthy();
    expect(favorite.getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      fireEvent.click(favorite);
      fireEvent.keyDown(favorite, { key: 'Enter' });
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onModelChange).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(within(favorite).getByRole('button', { name: 'Remove favorite' })); });
    expect(listModelFavorites()).toEqual([]);
  });

  it.each([
    { label: 'default-disabled normal BYOK model', defaultEnabled: false, memberHidden: false },
    { label: 'member-hidden normal BYOK model', defaultEnabled: true, memberHidden: true },
  ])('keeps an unbound BYOK favorite unavailable for $label', async ({ defaultEnabled, memberHidden }) => {
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    const initialProvider: ProviderView = { ...pluginOnlyProvider, access: { kind: 'managed' } };
    const nextProvider: ProviderView = {
      ...byok,
      access: { kind: 'managed' },
      models: { 'claude-code': [{ ...row(sonnetId, 'Sonnet 5.5'), defaultEnabled }] },
    };
    const makePicker = (nextEngines: PluginEngineView[]) => (
      <ModelSelectorContent purpose="chat" modelId="claude-opus-5" effort="high" vendorKey="cc"
        remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()}
        pluginEngines={{ engines: nextEngines, active: null, onSelect }} />
    );
    catalog.push(initialProvider);
    try {
      const mounted = render(makePicker([boundDroid]));
      showAllModels();
      const option = screen.getByRole('option', { name: /Bound Sonnet/ });
      await act(async () => { fireEvent.click(within(option).getByRole('button', { name: 'Add favorite' })); });
      mounted.unmount();
      catalog.splice(catalog.indexOf(initialProvider), 1, nextProvider);
      if (memberHidden) visibility.hiddenModels.add(sonnetId);
      render(makePicker([droid]));
      showFavorites();
      const favorite = screen.getByRole('option', { name: new RegExp(`${sonnetId}|Bound Sonnet`) });
      expect(within(favorite).getByText('Unavailable')).toBeTruthy();
      expect(favorite.getAttribute('aria-disabled')).toBe('true');
      await act(async () => {
        fireEvent.click(favorite);
        fireEvent.keyDown(favorite, { key: 'Enter' });
      });
      expect(onSelect).not.toHaveBeenCalled();
      expect(onModelChange).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(within(favorite).getByRole('button', { name: 'Remove favorite' })); });
      expect(listModelFavorites()).toEqual([]);
    } finally {
      if (memberHidden) visibility.hiddenModels.delete(sonnetId);
      const index = catalog.findIndex(item => item.id === byok.id);
      if (index >= 0) catalog.splice(index, 1);
    }
  });

  it('checks host-routed eligibility when resolving unbound BYOK plugin favorites', () => {
    const routedProviderId = pluginEngineHostRoutedProviderId(droid.key, byok.id);
    const saved = { uid: 'fav-byok', agent: PLUGIN_ENGINE_FAVORITE_WIRE_AGENT, providerId: routedProviderId, modelId: sonnetId };
    const managedByok: ProviderView = { ...byok, access: { kind: 'managed' } };
    const managedPluginOnly: ProviderView = { ...pluginOnlyProvider, access: { kind: 'managed' } };
    expect(resolvePluginEngineFavorite(saved, [droid], { providers: [managedByok] })?.engine.providerId).toBe(routedProviderId);
    expect(resolvePluginEngineFavorite(saved, [droid], { providers: [byok] })).toBeNull();
    expect(resolvePluginEngineFavorite(saved, [droid], { providers: [managedPluginOnly] })).toBeNull();
    expect(resolvePluginEngineFavorite(saved, [droid], { providers: [{ ...managedByok, connected: false }] })).toBeNull();
    expect(resolvePluginEngineFavorite(saved, [droid], { providers: [{ ...managedByok, suspended: true }] })).toBeNull();
    expect(resolvePluginEngineFavorite(saved, [droid], {
      providers: [{ ...managedByok, routing: { 'claude-code': { ...managedByok.routing!['claude-code']!, disabled: true } } }],
    })).toBeNull();
    expect(resolvePluginEngineFavorite(saved, [droid], {
      providers: [{
        ...managedByok,
        models: { 'claude-code': [{ ...row(sonnetId, 'Sonnet 5.5'), upstreamAccess: { state: 'requires_application', reason: 'revoked' } }] },
      }],
    })).toBeNull();
  });

  it('opens the revoked bound plugin favorite guide by mouse and keyboard and allows removal', async () => {
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    const description = 'Contact your organization to restore model access.';
    const revokedProvider: ProviderView = {
      ...pluginOnlyProvider,
      byokPluginModels: pluginOnlyProvider.byokPluginModels!.map(model => ({
        ...model,
        availability: 'requires_payment',
        upstreamAccess: { state: 'requires_application', reason: 'revoked' },
        upstreamGuide: { description },
      })),
    };
    const picker = (provider: ProviderView) => (
      <ConfirmDialogProvider>
        <ModelSelectorContent purpose="chat" modelId="claude-opus-5" effort="high" vendorKey="cc"
          remoteAgent={undefined} onModelChange={onModelChange} onEffortChange={vi.fn()} providersOverride={[provider]}
          pluginEngines={{ engines: [boundDroid], active: null, onSelect }} />
      </ConfirmDialogProvider>
    );
    const view = render(picker(pluginOnlyProvider));
    showAllModels();
    const optionName = { name: /Bound Sonnet/ };
    const option = screen.getByRole('option', optionName);
    await act(async () => { fireEvent.click(within(option).getByRole('button', { name: 'Add favorite' })); });
    expect(listModelFavorites()).toEqual([expect.objectContaining({
      providerId: pluginEngineHostRoutedProviderId(droid.key, byok.id), modelId: sonnetId,
    })]);
    showFavorites();
    view.rerender(picker(revokedProvider));
    const row = screen.getByRole('option', optionName);
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(within(row).getByText('newChat.modelSelector.upstreamApplication.customHint')).toBeTruthy();
    expect(within(row).getAllByRole('button').map(button => button.getAttribute('aria-label')))
      .toEqual(['Remove favorite']);
    for (const openGuide of [() => fireEvent.click(row), () => fireEvent.keyDown(row, { key: 'Enter' })]) {
      await act(async () => { openGuide(); });
      const dialog = await screen.findByRole('alertdialog');
      expect(within(dialog).getByText('newChat.modelSelector.upstreamApplication.customTitle')).toBeTruthy();
      expect(within(dialog).getByText(description)).toBeTruthy();
      const buttons = within(dialog).getAllByRole('button');
      expect(buttons.map(button => button.textContent)).toEqual(['newChat.modelSelector.upstreamApplication.dismiss']);
      await act(async () => { fireEvent.click(buttons[0]); });
    }
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: 'Remove favorite' })); });
    expect(listModelFavorites()).toEqual([]);
    expect(screen.queryByRole('option', optionName)).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    showAllModels();
    fireEvent.click(document.querySelector<HTMLElement>('[data-picker-sub-tab=":all"]')!);
    expect(screen.getByRole('option', optionName).hasAttribute('data-upstream-application-row')).toBe(true);
    expect(onModelChange).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'not-installed', message: '未找到 Droid。请先通过 Factory 官方渠道安装 Droid 1.27.0 或更高版本。', settings: true },
    { reason: 'not-signed-in', message: 'Droid 尚未登录。请在终端运行 droid 并选择 Login，然后重试。 <a href="https://example.invalid">Login</a>', settings: false },
    { reason: 'not-signed-in', message: '<b>Sign in</b> ' + 'x'.repeat(185), settings: true, builtIn: true },
    { reason: 'not-signed-in', message: undefined, settings: true },
    { reason: 'not-installed', message: 'Droid CLI missing', settings: true, failed: true },
  ])('shows an unavailable bound Droid ($reason, settings=$settings, message=$message)', async ({ reason, message, settings, failed, builtIn }) => {
    const bindingModelId = builtIn ? 'claude-sonnet-5-5' : sonnetId;
    const wrongScopeId = 'byok-unrelated';
    const ghost: InstalledGhost = {
      manifest: { schemaVersion: 3, id: 'droid', name: 'Factory Droid', version: '1.0.0', kind: 'chip',
        entry: 'main.js', launch: 'resident',
        node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'on-demand', entries: ['node/entry.cjs'] },
        ...(settings ? { settingsHtml: 'settings.html' } : {}),
        harnesses: [{ id: 'droid', name: 'Factory Droid', protocol: 'acp', entry: 'node/entry.cjs',
          byokModelRelay: { protocol: 'anthropic-messages' } }],
      },
      dir: 'plugins/_ns/acme/droid', namespace: 'acme', namespaceState: 'confirmed',
      iconDataUrl: 'data:image/png;base64,ZmFrZS1kcm9pZC1pY29u',
      enabled: true, approval: { state: 'approved', revision: 'droid' }, approvedHarnesses: ['droid'],
    };
    const decoy: InstalledGhost = { ...ghost, dir: 'plugins/_ns/other/droid', namespace: 'other',
      manifest: { ...ghost.manifest, settingsHtml: 'settings.html' } };
    const instanceId = installedGhostStoragePart(ghost);
    const makeProvider = (id: string, models: CatalogModel[]): ProviderView => ({
      ...byok, id, name: id,
      ...(builtIn && id === byok.id
        ? { models: { 'claude-code': models } }
        : { agents: [], routing: {}, models: {} }),
      byokPluginInstallState: failed && id === byok.id ? 'failed' : 'installed',
      byokPluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Factory Droid' },
      byokPluginModels: models.map(model => ({ ...model, byokPluginEngine: { wireProtocol: 'anthropic-messages' } })),
    });
    const previous = window.electronAPI;
    const retryByok = vi.fn(async () => ({ state: 'ready' as const, providers: [] }));
    window.electronAPI = { ...previous, modelAccess: { ...previous?.modelAccess, retryByok }, ghosts: {
      ...previous?.ghosts,
      listSync: () => ({ ghosts: [decoy, ghost] }),
      onChanged: () => () => {},
    } } as typeof window.electronAPI;
    __resetInstalledGhostsStoreForTest();
    const readAvailability = (id: string) => ({ harnesses: [{ id: 'droid', available: false,
      reason, message: id === instanceId ? message : 'Different instance', }] });
    const registry = {
      listGhosts: () => [decoy, ghost], isAvailable: () => true, uiLocale: () => 'en',
      readAvailability, spawn: vi.fn(async () => { throw new Error('Unexpected engine spawn'); }),
      boundByokModels: (id: string) => id === instanceId ? { [byok.id]: [bindingModelId] } : { [wrongScopeId]: ['other-model'] },
    };
    configurePluginHarnessRegistry(registry);
    const onSelect = vi.fn();
    function Location() {
      const location = useLocation();
      return <output aria-label="location">{location.pathname + location.search}</output>;
    }
    try {
      const mounted = render(<MemoryRouter>
        <ModelSelectorContent purpose="chat" modelId="claude-opus-5" effort="high" vendorKey="cc"
          onModelChange={vi.fn()} onEffortChange={vi.fn()} remoteAgent={undefined}
          providersOverride={[
            makeProvider(byok.id, [row(bindingModelId, 'Bound Sonnet'), row('other-model', 'Other model')]),
            makeProvider(wrongScopeId, [row(bindingModelId, 'Other provider')]),
          ]}
          pluginEngines={{ engines: listPluginEngineViews(), active: null, onSelect }}
        />
        <Location />
      </MemoryRouter>);
      showAllModels();
      const list = within(screen.getByRole('listbox', { name: 'Models' }));
      expect(list.getByText('Bound Sonnet')).toBeTruthy();
      const boundOption = list.getByRole('option', { name: /Bound Sonnet/ });
      fireEvent.click(builtIn ? within(boundOption).getByRole('button', { name: 'Customize' }) : boundOption);
      const scope = within(await screen.findByRole('group', { name: 'Bound Sonnet Options' }));
      if (failed) {
        expect(scope.getByText('Factory Droid · Plugin installation failed')).toBeTruthy();
        expect(list.queryByText(message!, { exact: false })).toBeNull();
        await act(async () => { fireEvent.click(scope.getByRole('button', { name: 'Retry installation' })); });
        expect(retryByok).toHaveBeenCalledExactlyOnceWith('c' + 'a'.repeat(24));
      } else {
        const droidRow = scope.getByRole('group', { name: 'Factory Droid' });
        const droidOption = within(droidRow).getByRole<HTMLButtonElement>('button', { name: 'Factory Droid' });
        expect(droidOption.disabled).toBe(true);
        const reasonText = within(droidRow).getByText(message?.slice(0, 200) ?? 'Unavailable');
        expect(reasonText.id).toBe(droidOption.getAttribute('aria-describedby'));
        expect(droidOption.querySelector('img')?.getAttribute('src')).toBe(ghost.iconDataUrl);
        expect(droidRow.querySelector('a, b')).toBeNull();
        if (builtIn) {
          const claude = scope.getByRole('button', { name: /Claude Code/ });
          expect(claude.getAttribute('aria-pressed')).toBe('true');
          expect(claude.parentElement?.parentElement).toBe(droidRow.parentElement);
          expect(claude.parentElement?.contains(droidRow)).toBe(false);
        }
        fireEvent.click(droidOption);
        expect(scope.queryByRole('button', { name: 'Retry installation' })).toBeNull();
      }
      expect(list.getByText('Other model')).toBeTruthy();
      expect(list.getByText('Other provider')).toBeTruthy();
      expect(list.queryByText(/Different instance/)).toBeNull();
      expect(list.queryByRole('link')).toBeNull();
      expect(list.queryByRole('option', { name: 'Factory Droid' })).toBeNull();
      if (settings && !failed) {
        const droidRow = scope.getByRole('group', { name: 'Factory Droid' });
        fireEvent.click(within(droidRow).getByRole('button', { name: 'Plugin settings' }));
        expect(screen.getByLabelText('location').textContent).toBe(`/plugins?ghost=${instanceId}&section=settings&device=local`);
      } else {
        expect(scope.queryByRole('button', { name: 'Plugin settings' })).toBeNull();
      }
      expect(onSelect).not.toHaveBeenCalled();
      expect(registry.spawn).not.toHaveBeenCalled();
      mounted.unmount();
    } finally {
      configurePluginHarnessRegistry({ ...registry, listGhosts: () => [] });
      window.electronAPI = previous;
      __resetInstalledGhostsStoreForTest();
    }
  });

  it.each([true, false])('reviews the exact plugin binding from a BYOK model row (confirmed=%s)', async confirmed => {
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => '');
    const retryByok = vi.fn(async () => ({ state: 'ready' as const, providers: [],
      ...(confirmed ? {} : { bindingRetry: 'unconfirmed' as const }),
    }));
    const prevApi = window.electronAPI;
    window.electronAPI = { ...prevApi, modelAccess: { ...prevApi?.modelAccess, retryByok } } as typeof window.electronAPI;
    const pluginId = 'c' + 'a'.repeat(24);
    const provider: ProviderView = {
      ...byok, agents: [], routing: {}, models: {}, byokPluginInstallState: 'confirmation-required',
      byokPluginEngine: { market: 'organization', pluginId, ghostId: 'droid', name: 'Factory Droid' },
      byokPluginModels: [{ ...row(sonnetId, 'Bound Sonnet'), byokPluginEngine: { wireProtocol: 'anthropic-messages' } }],
    };
    try {
      render(React.createElement(ModelSelectorContent, {
        purpose: 'chat', modelId: 'claude-opus-5', effort: 'high', vendorKey: 'cc', remoteAgent: undefined,
        onModelChange: vi.fn(), onEffortChange: vi.fn(), providersOverride: [provider],
        pluginEngines: { engines: [{ ...droid, boundByokModels: { [byok.id]: [sonnetId] } }], active: null, onSelect: vi.fn() },
      }));
      showAllModels();
      const list = within(screen.getByRole('listbox', { name: 'Models' }));
      fireEvent.click(list.getByRole('option', { name: /Bound Sonnet/ }));
      const flyout = within(await screen.findByRole('group', { name: 'Bound Sonnet Options' }));
      expect(flyout.queryByRole('button', { name: 'Factory Droid' })).toBeNull();
      await act(async () => { fireEvent.click(flyout.getByRole('button', { name: 'Review and install' })); });
      expect(retryByok).toHaveBeenCalledExactlyOnceWith(pluginId);
      if (confirmed) expect(warning).not.toHaveBeenCalled();
      else expect(warning).toHaveBeenCalledExactlyOnceWith('Could not confirm the provider binding. Try again later.');
    } finally {
      warning.mockRestore();
      window.electronAPI = prevApi;
    }
  });

  it('explains a blocked bridge without offering member approval or selecting its engine', async () => {
    const provider: ProviderView = {
      ...byok, agents: [], routing: {}, models: {}, byokPluginInstallState: 'permissions-blocked',
      byokPluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Factory Droid' },
      byokPluginModels: [{ ...row(sonnetId, 'Bound Sonnet'), byokPluginEngine: { wireProtocol: 'anthropic-messages' } }],
    };
    render(React.createElement(ModelSelectorContent, {
      purpose: 'chat', modelId: 'claude-opus-5', effort: 'high', vendorKey: 'cc', remoteAgent: undefined,
      onModelChange: vi.fn(), onEffortChange: vi.fn(), providersOverride: [provider],
      pluginEngines: { engines: [], active: null, onSelect: vi.fn() },
    }));
    showAllModels();
    const list = within(screen.getByRole('listbox', { name: 'Models' }));
    fireEvent.click(list.getByRole('option', { name: /Bound Sonnet/ }));
    const flyout = within(await screen.findByRole('group', { name: 'Bound Sonnet Options' }));
    expect(flyout.getByText(/Unavailable: this plugin requests additional permissions/)).toBeTruthy();
    expect(flyout.queryByRole('button', { name: 'Review and install' })).toBeNull();
    expect(list.queryByRole('option', { name: 'Factory Droid' })).toBeNull();
  });

  it('keeps the unavailable label when only another source knows the model', () => {
    const unrelated = source('other-source', 'claude-code', 'anthropic-messages', row(sonnetId, 'Wrong source name'), 'user');
    renderTrigger(droid, byok.id, sonnetId, [unrelated]);
    const trigger = screen.getByRole('button', { name: 'Select model. Current: Factory Droid · Model details unavailable' });
    expect(trigger.textContent).not.toContain(sonnetId);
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

    await act(async () => {
      fireEvent.click(within(list).getByRole('option', { name: /Plain/ }));
    });
    expect(onSelectModel).toHaveBeenLastCalledWith('plain');
  });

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
    {
      configurationEnabled: 'harness' as const,
      purpose: 'route-source' as const,
      showsEffort: false,
    },
    {
      configurationEnabled: false as const,
      purpose: 'model-only' as const,
      showsEffort: false,
    },
    {
      configurationEnabled: true as const,
      purpose: 'chat' as const,
      showsEffort: true,
    },
  ])('gates plugin engine default effort on trigger and official panel when configurationEnabled=$configurationEnabled', async ({
    configurationEnabled,
    purpose,
    showsEffort,
  }) => {
    const neon = engine('_root__cindy-antigravity-acp:agy', 'Antigravity', {
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      ],
    });
    const mergedRouteId = 'src:google-gemini:gemini-4-neon';
    const mergedConfig = {
      routes: [{
        id: mergedRouteId,
        name: 'Gemini 4 Neon',
        strategy: 'expiring' as const,
        effort: 'xhigh',
        parent: { id: 'google-gemini', name: 'Google Gemini', model: 'gemini-4-neon' },
        candidates: [{ agentKind: 'acp' as const, providerId: neon.providerId, model: 'gemini-4-neon' }],
      }],
      sourceRoutes: [{
        id: 'google-gemini',
        name: 'Google Gemini',
        strategy: 'expiring' as const,
        sources: [{ agentKind: 'acp' as const, providerId: neon.providerId }],
      }],
    };
    render(
      React.createElement(ModelSelector, {
        purpose,
        modelId: '',
        effort: '',
        onModelChange: () => false,
        onEffortChange: () => undefined,
        configurationEnabled,
        unifiedSelectionPolicy: 'official',
        triggerVariant: 'field',
        remoteAgent: undefined,
        pluginEngines: {
          engines: [neon],
          active: { providerId: neon.providerId, modelId: 'gemini-4-neon' },
          onSelect: vi.fn(),
        },
        modelGroups: {
          config: mergedConfig,
          active: { type: 'route', id: mergedRouteId },
          onSelect: () => undefined,
          onPickMerged: vi.fn(),
          listMembers: true,
        },
      }),
    );

    const trigger = screen.getByRole('button', { name: /Gemini 4 Neon/ });
    if (showsEffort) {
      expect(trigger.querySelector('[data-plugin-engine-trigger-effort]')?.textContent).toBe('High');
      expect(trigger.getAttribute('title')).toContain('high');
    } else {
      expect(trigger.querySelector('[data-plugin-engine-trigger-effort]')).toBeNull();
      expect(trigger.textContent).toBe('Gemini 4 Neon');
      expect(trigger.getAttribute('title')).not.toContain('high');
      expect(trigger.getAttribute('aria-label')).not.toContain('high');
    }

    await act(async () => {
      fireEvent.click(trigger);
    });
    showAllModels();
    const rows = within(await screen.findByRole('listbox', { name: 'Models' })).getAllByRole('option', { name: /Gemini 4 Neon/ });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      if (showsEffort) {
        expect(levelOf(row)).toBe('high');
        expect(row.querySelector('[data-row-customize]')).not.toBeNull();
      } else {
        expect(levelOf(row)).toBeNull();
        expect(row.querySelector('[data-row-customize]')).toBeNull();
      }
    }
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
      const quotaHeader = await screen.findByLabelText(/Gemini · 89%/);
      expect(quotaHeader.getAttribute('data-plugin-engine-quota')).toBe(agy.providerId);
      expect(within(quotaHeader).queryByRole('progressbar')).toBeNull();

      const groupParts = [...quotaHeader.querySelectorAll('[data-plugin-engine-quota-group]')];
      expect(groupParts).toHaveLength(1);
      expect(groupParts[0]?.textContent).toContain('Gemini');
      expect(groupParts[0]?.textContent).toContain('89%');
      expect(groupParts[0]?.textContent).toContain('subscriptionAccounts.quotaFiveHourRemaining');
      expect(groupParts[0]?.textContent).not.toContain('Claude & GPT');
      expect(groupParts[0]?.querySelector('[data-quota-warning]')).toBeTruthy();

      const geminiRow = screen.getByRole('option', { name: /Gemini 4 Neon/ });
      const claudeRow = screen.getByRole('option', { name: /Claude Sonnet 5\.5/ });
      expect(geminiRow.querySelector('[data-model-source-details]')?.textContent).toContain('89%');
      expect(claudeRow.querySelector('[data-model-source-details]')?.textContent).toContain('84%');
      expect(claudeRow.querySelector('[data-model-source-details]')?.textContent).not.toContain('89%');

      const railTab = screen.getByRole('button', { name: 'Antigravity' });
      const railBars = [...railTab.querySelectorAll('[data-weekly-remaining]')];
      expect(railBars).toHaveLength(1);
      expect(railBars[0]?.getAttribute('data-weekly-remaining')).toBe('84');
      expect(railTab.querySelector('[data-quota-warning="low"]')).toBeTruthy();
      expect(railTab.getAttribute('aria-description')).toContain('Gemini');
      expect(railTab.getAttribute('aria-description')).toContain('Claude and GPT models');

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

  it('shows the enabled plugin account quota instead of the paused default in the session panel', async () => {
    const now = Date.now();
    const usage = (remainingPercent: number) => ({
      updatedAt: now,
      windows: [{ label: 'Gemini Models · weekly', remainingPercent, windowMinutes: 10080, models: ['gemini-4-neon'] }],
    });
    const reporting = engine('_root__cindy-antigravity-acp:agy', 'Antigravity', {
      reportsUsage: true,
      accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
    });
    const previous = window.electronAPI;
    const getPluginEngineUsage = vi.fn(async () => usage(15));
    const invoke = vi.fn(async (_device: string, channel: string, args: { providerId: string }[]) => {
      if (channel !== 'maker:subscription-accounts') return usage(15);
      return {
        providerId: args[0]?.providerId,
        configured: true,
        accounts: [
          { id: 'default', paused: true, status: 'ready', running: 0, limit: 1, usage: { plugin: usage(15) } },
          { id: 'second', paused: false, status: 'ready', running: 0, limit: 1, usage: { plugin: usage(73) } },
        ],
      };
    });
    window.electronAPI = {
      ...previous,
      maker: { ...previous?.maker, getPluginEngineUsage },
      deviceLink: {
        ...previous?.deviceLink,
        invoke,
        onRemotePush: () => () => {},
        onStatusChanged: () => () => {},
      },
    } as unknown as typeof window.electronAPI;
    try {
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
            providerId: reporting.providerId,
            engine: reporting,
            engineName: reporting.name,
            modelId: 'gemini-4-neon',
            readCatalogue: vi.fn(),
            onSelectModel: vi.fn(),
          },
        }),
      );
      fireEvent.click(screen.getByRole('button', { name: /Select model/ }));
      expect(await screen.findByLabelText(/Gemini · 73%/)).toBeTruthy();
      expect(screen.queryByLabelText(/Gemini · 15%/)).toBeNull();
      expect(invoke).toHaveBeenCalledWith('device-remote-host', 'maker:subscription-accounts', [
        { action: 'read', providerId: reporting.providerId },
      ]);
      expect(getPluginEngineUsage).not.toHaveBeenCalled();
    } finally {
      window.electronAPI = previous;
    }
  });

  it('advances the local clock for pooled account quotas in the session panel without re-fetching', async () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-11-23T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    const pooledUsage = {
      updatedAt: baseNow,
      windows: [
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 8, resetsAt: baseNow + 90_000, models: ['gemini-4-neon'] },
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 73, resetsAt: baseNow + 3 * 3_600_000, models: ['gemini-4-neon'] },
      ],
    };
    const reporting = engine('_root__cindy-antigravity-acp:clock', 'Antigravity', {
      reportsUsage: true,
      accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
    });
    const previous = window.electronAPI;
    const getPluginEngineUsage = vi.fn(async () => ({ updatedAt: baseNow, windows: [] }));
    const invoke = vi.fn(async (_device: string, channel: string, args: { providerId: string }[]) => {
      if (channel !== 'maker:subscription-accounts') return null;
      return {
        providerId: args[0]?.providerId,
        configured: true,
        accounts: [
          { id: 'default', paused: true, status: 'ready', running: 0, limit: 1, usage: { plugin: { updatedAt: baseNow, windows: [] } } },
          { id: 'second', paused: false, status: 'ready', running: 0, limit: 1, usage: { plugin: pooledUsage } },
        ],
      };
    });
    window.electronAPI = {
      ...previous,
      maker: { ...previous?.maker, getPluginEngineUsage },
      deviceLink: {
        ...previous?.deviceLink,
        invoke,
        onRemotePush: () => () => {},
        onStatusChanged: () => () => {},
      },
    } as unknown as typeof window.electronAPI;
    try {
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
            providerId: reporting.providerId,
            engine: reporting,
            engineName: reporting.name,
            modelId: 'gemini-4-neon',
            readCatalogue: vi.fn(),
            onSelectModel: vi.fn(),
          },
        }),
      );
      fireEvent.click(screen.getByRole('button', { name: /Select model/ }));
      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      const quotaButton = screen.getByLabelText(/Gemini · 73%/);
      expect(quotaButton.querySelector('[data-quota-warning]')).toBeTruthy();

      await act(async () => {
        vi.advanceTimersByTime(95_000);
      });
      expect(screen.getByLabelText(/Gemini · 73%/).querySelector('[data-quota-warning]')).toBeNull();
      const accountReads = invoke.mock.calls.filter(([, channel]) => channel === 'maker:subscription-accounts');
      expect(accountReads).toEqual([
        ['device-remote-host', 'maker:subscription-accounts', [{ action: 'read', providerId: reporting.providerId }]],
      ]);
      expect(getPluginEngineUsage).not.toHaveBeenCalled();
    } finally {
      window.electronAPI = previous;
      vi.useRealTimers();
    }
  });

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
      const quotaButton = screen.getByLabelText(/Weekly · 82%/);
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
      const railButton = screen.getByRole('button', { name: 'Antigravity' });
      await act(async () => { await Promise.resolve(); });
      expect(railButton.querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining')).toBe('60');
      expect(railButton.querySelector('[data-weekly-remaining]')?.getAttribute('data-cycle-remaining')).toBeNull();
      expect(railButton.querySelector('[data-quota-warning="low"]')).toBeTruthy();

      const headerQuota = screen.getByLabelText(/Gemini · 95%/);
      expect(headerQuota.tagName).toBe('BUTTON');
      expect(headerQuota.hasAttribute('data-pool-quota-summary')).toBe(true);
      expect(headerQuota.textContent).toContain('95%');
      expect(headerQuota.textContent).not.toContain('Claude & GPT');
      const poolParts = [...headerQuota.querySelectorAll('[data-plugin-engine-quota-group]')];
      expect(poolParts).toHaveLength(1);
      expect(poolParts[0]?.querySelector('[data-quota-warning]')).toBeNull();

      const list = screen.getByRole('listbox', { name: 'Models' });
      const agyGroup = within(list).getByRole('group', { name: 'Antigravity' });
      const geminiRow = within(agyGroup).getByRole('option', { name: /Gemini 4 Neon/ });
      const claudeRow = within(agyGroup).getByRole('option', { name: /Claude Opus 4\.7/ });
      const unmatchedRow = within(agyGroup).getByRole('option', { name: /Orchestrator \(Neon\)/ });
      expect(geminiRow.querySelector('[data-model-source-details]')?.textContent).toContain('95%');
      expect(geminiRow.querySelector('[data-model-source-details]')?.textContent).not.toContain('60%');
      expect(claudeRow.querySelector('[data-model-source-details]')?.textContent).toContain('60%');
      expect(unmatchedRow.querySelector('[data-model-source-details]')?.textContent).toBe('Antigravity');

      showFavorites();
      const favGroup = within(list).getByRole('group', { name: 'Favorites' });
      const favRow = within(favGroup).getByRole('option', { name: /Gemini 4 Neon/ });
      const unmatchedFavRow = within(favGroup).getByRole('option', { name: /Orchestrator \(Neon\)/ });
      await act(async () => { await Promise.resolve(); });
      expect(favRow.querySelector('[data-model-source-details]')?.textContent).toContain('95%');
      expect(unmatchedFavRow.querySelector('[data-model-source-details]')?.textContent).toBe('Antigravity');

      fireEvent.click(railButton);
      const singleGroup = within(screen.getByRole('listbox', { name: 'Models' })).getByRole('group', { name: 'Antigravity' });
      expect(within(singleGroup).getByRole('option', { name: /Gemini 4 Neon/ }).querySelector('[data-model-source-details]')).toBeNull();

      expect(invoke).not.toHaveBeenCalled();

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

  it('switches the header and open details between model windows with the same group label', async () => {
    const now = Date.now();
    const reporting = engine('scoped-header:dsh', 'Scoped Header', {
      reportsUsage: true,
      models: [
        { id: 'alpha', displayName: 'Alpha' },
        { id: 'beta', displayName: 'Beta' },
        { id: 'other', displayName: 'Other' },
      ],
    });
    const getPluginEngineUsage = vi.fn(async () => ({
      updatedAt: now,
      windows: [
        { label: 'Pool · weekly', remainingPercent: 78, resetsAt: now + 2 * 3_600_000, models: ['alpha'] },
        { label: 'Pool · 5h', remainingPercent: 0, resetsAt: now + 3_600_000, models: ['beta'] },
      ],
    }));
    const prevApi = window.electronAPI;
    window.electronAPI = { ...prevApi, maker: { ...prevApi?.maker, getPluginEngineUsage } } as typeof window.electronAPI;
    try {
      const picker = (modelId: string) => draftPickerElement({
        engines: [reporting], active: { providerId: reporting.providerId, modelId }, onSelect: vi.fn(),
      });
      const view = render(picker('alpha'));
      fireEvent.click(screen.getByRole('button', { name: 'Scoped Header' }));
      const header = await screen.findByLabelText(/Pool · 78%/);
      expect(header.textContent).toContain('78%');
      fireEvent.click(header);
      const details = await screen.findByRole('tooltip');
      expect(details.textContent).toContain('quotaCard.weeklyLabel');
      expect(details.textContent).toContain('quotaCard.resetIn 2h');
      expect(details.textContent).not.toContain('quotaCard.fiveHourLabel');

      view.rerender(picker('beta'));
      expect(header.getAttribute('aria-label')).toBe('quotaCard.fiveHourLabel · quotaCard.exhausted · quotaCard.resetIn 1h');
      expect(header.textContent).not.toContain('78%');
      expect(details.textContent).toContain('quotaCard.fiveHourLabel · quotaCard.exhausted · quotaCard.resetIn 1h');
      expect(details.textContent).not.toContain('quotaCard.weeklyLabel');

      view.rerender(picker('alpha'));
      expect(header.textContent).toContain('78%');
      expect(details.textContent).not.toContain('quotaCard.exhausted');
      view.rerender(picker('other'));
      expect(document.querySelector('[data-plugin-engine-quota]')).toBeNull();
      expect(getPluginEngineUsage).toHaveBeenCalledTimes(1);
    } finally {
      window.electronAPI = prevApi;
    }
  });

  it.each([
    ['iris-max', 'Iris-Max', 'nova'],
    ['Iris-Max', 'iris-max', 'nova'],
    ['iris-max', 'iris-max', 'IRIS-MAX'],
    ['IRIS-MAX', 'IRIS-MAX', 'iris-max'],
  ])('matches %s to the %s window without limiting %s', async (modelId, reportedId, otherId) => {
    const now = Date.now();
    const reporting = engine('case-' + reportedId + '-' + otherId + ':dsh', 'Case Picker', {
      reportsUsage: true,
      models: [{ id: modelId, displayName: 'First model' }, { id: otherId, displayName: 'Other model' }],
    });
    const windows = [
      { label: 'Pool · weekly', remainingPercent: 64, resetsAt: now + 2 * 3_600_000 },
      { label: 'Pool · 5h', remainingPercent: 0, models: [reportedId], resetsAt: now + 3_600_000 },
    ];
    const getPluginEngineUsage = vi.fn(async () => ({ updatedAt: now, windows }));
    const prevApi = window.electronAPI;
    window.electronAPI = { ...prevApi, maker: { ...prevApi?.maker, getPluginEngineUsage } } as typeof window.electronAPI;
    try {
      const picker = (id: string) => draftPickerElement({
        engines: [reporting], active: { providerId: reporting.providerId, modelId: id }, onSelect: vi.fn(),
      });
      const view = render(picker(modelId));
      fireEvent.click(screen.getByRole('button', { name: 'Case Picker' }));
      const header = await screen.findByLabelText(/quotaCard\.fiveHourLabel · quotaCard\.exhausted · quotaCard\.resetIn 1h · Cycle 64%/);
      expect(header.textContent).toBe('quotaCard.fiveHourLabel · quotaCard.exhausted · quotaCard.resetIn 1h');
      const warning = (name: RegExp) => screen.getByRole('option', { name }).querySelector('[data-plugin-model-exhausted]');
      expect(warning(/First model/)?.textContent).toBe(header.textContent);
      expect(warning(/Other model/)).toBeNull();
      view.rerender(picker(otherId));
      expect(header.textContent).toContain('64%');
      expect(header.textContent).not.toContain('quotaCard.exhausted');
      expect(windows[1]?.models).toEqual([reportedId]);
      expect(getPluginEngineUsage).toHaveBeenCalledTimes(1);
    } finally {
      window.electronAPI = prevApi;
    }
  });

  it.each([
    ['NOVA', 'NOVA', false],
    ['NOVA', 'Nova', false],
    ['NOVA', 'nova', true],
    ['jade', 'Nova', true],
    [null, 'NOVA', false],
    [null, 'nova', true],
  ] as const)('checks disabled model %s before matching window %s to nova', async (disabledId, reportedId, exhausted) => {
    const reporting = engine('hidden-' + disabledId + '-' + reportedId + ':dsh', 'Quota catalogue', {
      reportsUsage: true, defaultModelAllowed: false,
      models: [{ id: 'nova', displayName: 'Enabled model' }],
      disabledModels: disabledId ? [{ id: disabledId, displayName: 'Disabled model' }] : undefined,
    });
    const getPluginEngineUsage = vi.fn(async () => ({
      updatedAt: Date.now(),
      windows: [
        { label: 'Pool · weekly', remainingPercent: 64 },
        { label: 'Pool · 5h', remainingPercent: 0, models: [reportedId], resetsAt: Date.now() + 3_600_000 },
      ],
    }));
    const prevApi = window.electronAPI;
    window.electronAPI = { ...prevApi, maker: { ...prevApi?.maker, getPluginEngineUsage } } as typeof window.electronAPI;
    try {
      renderDraftPicker({
        engines: [reporting], active: { providerId: reporting.providerId, modelId: 'nova' }, onSelect: vi.fn(),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Quota catalogue' }));
      const header = await screen.findByLabelText(/64%/);
      const row = screen.getByRole('option', { name: /Enabled model/ });
      expect(header.textContent?.includes('quotaCard.exhausted')).toBe(exhausted);
      expect(!!row.querySelector('[data-plugin-model-exhausted]')).toBe(exhausted);
      expect(screen.queryByRole('option', { name: /Disabled model/ })).toBeNull();
      expect(getPluginEngineUsage).toHaveBeenCalledTimes(1);
    } finally {
      window.electronAPI = prevApi;
    }
  });

  it('keeps the shared limit and balance when the only scoped window belongs to another model', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const reporting = engine('single-cap:dsh', 'Single Cap', {
      reportsUsage: true, models: [{ id: 'alpha', displayName: 'Alpha' }, { id: 'beta', displayName: 'Beta' }],
    });
    const getPluginEngineUsage = vi.fn(async () => ({
      updatedAt: now,
      windows: [
        { label: 'Pool · 5h', remainingPercent: 0, resetsAt: now + 90_000 },
        { label: 'Pool · weekly', remainingPercent: 78, models: ['beta'] },
      ],
      balances: [{ currency: 'USD', amount: '12' }],
    }));
    const prevApi = window.electronAPI;
    window.electronAPI = { ...prevApi, maker: { ...prevApi?.maker, getPluginEngineUsage } } as typeof window.electronAPI;
    try {
      renderDraftPicker({
        engines: [reporting], active: { providerId: reporting.providerId, modelId: 'alpha' }, onSelect: vi.fn(),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Single Cap' }));
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByLabelText(/quotaCard.fiveHourLabel · quotaCard.exhausted/).getAttribute('aria-label'))
        .not.toContain('78%');
      await act(async () => { vi.advanceTimersByTime(90_000); });
      expect(screen.getByLabelText('providerAccountUsage.deepSeek.chipBalance').hasAttribute('data-plugin-engine-quota')).toBe(true);
      expect(getPluginEngineUsage).toHaveBeenCalledTimes(1);
    } finally {
      window.electronAPI = prevApi;
      vi.useRealTimers();
    }
  });

  it('shows an exhausted account cap in the focused header and model row until it resets', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const model = { id: 'gemini-pro', displayName: 'Gemini Pro' };
    const reporting = engine('shared-quota:agy', 'Shared Quota', { reportsUsage: true, models: [model] });
    const getPluginEngineUsage = vi.fn(async () => ({
      updatedAt: now,
      windows: [
        { label: 'Weekly', remainingPercent: 0, resetsAt: now + 90_000 },
        { label: 'Gemini Models · 5h', remainingPercent: 90, models: [model.id], resetsAt: now + 3_600_000 },
      ],
    }));
    const prevApi = window.electronAPI;
    window.electronAPI = { ...prevApi, maker: { ...prevApi?.maker, getPluginEngineUsage } } as typeof window.electronAPI;
    try {
      renderDraftPicker({
        engines: [reporting], active: { providerId: reporting.providerId, modelId: model.id }, onSelect: vi.fn(),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Shared Quota' }));
      await act(async () => { await Promise.resolve(); });
      const row = () => screen.getByRole('option', { name: /Gemini Pro/ }).querySelector('[data-plugin-model-exhausted]');
      const header = screen.getByLabelText(/Gemini.*quotaCard\.weeklyLabel.*quotaCard\.exhausted/);
      expect(header.textContent).not.toContain('90%');
      expect(row()?.textContent).toBe(header.querySelector('[data-quota-warning]')?.textContent);
      expect(row()?.textContent).toContain('quotaCard.resetIn');

      await act(async () => { vi.advanceTimersByTime(95_000); });
      expect(screen.getByLabelText(/Gemini · 90%/).querySelector('[data-quota-warning]')).toBeNull();
      expect(row()).toBeNull();
      expect(getPluginEngineUsage).toHaveBeenCalledTimes(1);
    } finally {
      window.electronAPI = prevApi;
      vi.useRealTimers();
    }
  });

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

      expect(railTab.querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining')).toBe('19');
      expect(railTab.querySelector('[data-quota-warning]')).toBeNull();
      expect(railTab.innerHTML).not.toContain('quota-bar-crit');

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

      fireEvent.click(quotaHeader);
      await waitFor(() => {
        expect(document.querySelector('[data-plugin-engine-quota-pool-details="label:gemini models"]')).not.toBeNull();
      });
      expect(document.querySelector('[data-plugin-engine-quota-pool-details="label:claude and gpt models"]')).toBeNull();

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

  it('handles search pool switching, all-pools exhausted earliest recovery, explicit single-pool models, and resetSoon', async () => {
    const now = Date.now();
    const getPluginEngineUsage = vi.fn(async (key: string) => {
      if (key === 'all-exhausted:agy') {
        return {
          updatedAt: now,
          windows: [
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
      expect(railTab.querySelector('[data-quota-warning]')).toBeNull();
      expect(railTab.getAttribute('aria-description')).toContain('Gemini · subscriptionAccounts.quotaRecoverIn');
      const list = screen.getByRole('listbox', { name: 'Models' });
      expect(list.querySelectorAll('[data-plugin-model-exhausted]')).toHaveLength(2);
      const searchInput = screen.getByRole('textbox');
      fireEvent.change(searchInput, { target: { value: 'claude' } });
      const switchedHeader = await screen.findByLabelText(/Claude & GPT.*quotaCard\.exhausted/);
      expect(switchedHeader.textContent).not.toContain('Gemini');
      v1.unmount();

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

describe('UnifiedModelRail multi-pool quota rotation', () => {
  const flushAsync = async () => {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };

  it('rotates 5 OpenCode provider pools every 8s including 0% pools without monopolizing, updates tooltip and quiet ARIA', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-21T12:00:00Z').getTime();
    vi.setSystemTime(now);
    const prevApi = window.electronAPI;
    const getPluginEngineUsage = vi.fn(async () => ({
      updatedAt: now,
      windows: [
        { label: 'OpenCode Go · 5h', remainingPercent: 82, windowMinutes: 300, resetsAt: now + 3_600_000, models: ['go-fast'] },
        { label: 'Kimi · 5h', remainingPercent: 60, windowMinutes: 300, resetsAt: now + 4_000_000, models: ['kimi-k2'] },
        { label: 'Zhipu GLM · 5h', remainingPercent: 35, windowMinutes: 300, resetsAt: now + 5_000_000, models: ['glm-5'] },
        { label: 'MiniMax · 5h', remainingPercent: 48, windowMinutes: 300, resetsAt: now + 6_000_000, models: ['minimax-m1'] },
        { label: 'Copilot · premium', remainingPercent: 0, resetsAt: now + 7_200_000, models: ['gpt-5'] },
      ],
    }));
    window.electronAPI = {
      ...(prevApi ?? {}),
      maker: { ...(prevApi?.maker ?? {}), getPluginEngineUsage },
    } as typeof window.electronAPI;
    try {
      const openCodeEngine = engine('oc-rot-5:opencode', 'OpenCode Provider', {
        reportsUsage: true,
        models: [
          { id: 'go-fast', displayName: 'OpenCode Go / Fast' },
          { id: 'kimi-k2', displayName: 'Kimi / K2' },
          { id: 'glm-5', displayName: 'Zhipu GLM / GLM-5' },
          { id: 'minimax-m1', displayName: 'MiniMax / M1' },
          { id: 'gpt-5', displayName: 'GitHub Copilot / GPT-5' },
        ],
      });
      renderDraftPicker({
        engines: [openCodeEngine],
        active: { providerId: openCodeEngine.providerId, modelId: 'glm-5' },
        onSelect: vi.fn(),
      });
      await flushAsync();

      const railTab = screen.getByRole('button', { name: 'OpenCode Provider' });
      expect(railTab.getAttribute('aria-live')).toBeNull();
      expect(railTab.closest('[aria-live]')).toBeNull();

      const expectedSequence = [
        { label: 'Zhipu GLM', remaining: '35' },
        { label: 'MiniMax', remaining: '48' },
        { label: 'Copilot', remaining: '0' },
        { label: 'OpenCode Go', remaining: '82' },
        { label: 'Kimi', remaining: '60' },
        { label: 'Zhipu GLM', remaining: '35' },
      ];
      for (let step = 0; step < expectedSequence.length; step += 1) {
        const current = expectedSequence[step]!;
        expect(railTab.getAttribute('data-quota-pool-label')).toBe(current.label);
        expect(railTab.querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining')).toBe(current.remaining);
        expect(railTab.getAttribute('aria-description')).toContain(current.label);
        if (step < expectedSequence.length - 1) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS);
          });
        }
      }

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS * 2);
      });
      expect(railTab.getAttribute('data-quota-pool-label')).toBe('Copilot');
      fireEvent.focus(railTab);
      await flushAsync();
      const tooltip = screen.getByRole('tooltip');
      expect(tooltip.querySelector('[data-plugin-active-pool]')?.textContent).toContain('Copilot');
      expect(tooltip.textContent).toContain('OpenCode Go');
      expect(tooltip.textContent).toContain('Kimi');
      expect(tooltip.textContent).toContain('Zhipu GLM');
      expect(tooltip.textContent).toContain('MiniMax');
      expect(tooltip.textContent).toContain('Copilot');
    } finally {
      cleanup();
      window.electronAPI = prevApi;
      vi.useRealTimers();
    }
  });

  it('keeps single-pool and all-expired engines static without rotation timers and clears timer when shrinking 2 -> 1', async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const now = new Date('2026-12-21T12:00:00Z').getTime();
    vi.setSystemTime(now);
    const prevApi = window.electronAPI;
    let phase: 'single' | 'expired' | 'two' | 'one-left' = 'single';
    const getPluginEngineUsage = vi.fn(async () => {
      const currentNow = Date.now();
      if (phase === 'single') {
        return {
          updatedAt: currentNow,
          windows: [{ label: 'Weekly', remainingPercent: 72, windowMinutes: 10080, resetsAt: currentNow + 86_400_000 }],
        };
      }
      if (phase === 'expired') {
        return {
          updatedAt: currentNow,
          windows: [
            { label: 'Kimi · 5h', remainingPercent: 20, resetsAt: currentNow - 1_000 },
            { label: 'MiniMax · 5h', remainingPercent: 10, resetsAt: currentNow - 2_000 },
          ],
        };
      }
      if (phase === 'two') {
        return {
          updatedAt: currentNow,
          windows: [
            { label: 'OpenCode Go · 5h', remainingPercent: 40, resetsAt: currentNow + 10_000, models: ['go-fast'] },
            { label: 'Kimi · 5h', remainingPercent: 80, resetsAt: currentNow + 3_600_000, models: ['kimi-k2'] },
          ],
        };
      }
      return {
        updatedAt: currentNow,
        windows: [
          { label: 'OpenCode Go · 5h', remainingPercent: 40, resetsAt: currentNow - 1_000, models: ['go-fast'] },
          { label: 'Kimi · 5h', remainingPercent: 80, resetsAt: currentNow + 3_600_000, models: ['kimi-k2'] },
        ],
      };
    });
    window.electronAPI = {
      ...(prevApi ?? {}),
      maker: { ...(prevApi?.maker ?? {}), getPluginEngineUsage },
    } as typeof window.electronAPI;
    try {
      const singleEngine = engine('oc-rot-single:opencode', 'Single Pool', {
        reportsUsage: true,
        models: [{ id: 'm1', displayName: 'M1' }],
      });
      const singleView = renderDraftPicker({
        engines: [singleEngine],
        active: { providerId: singleEngine.providerId, modelId: 'm1' },
        onSelect: vi.fn(),
      });
      await flushAsync();
      const singleBtn = screen.getByRole('button', { name: 'Single Pool' });
      expect(singleBtn.getAttribute('data-quota-pool-id')).toBeNull();
      expect(singleBtn.querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining')).toBe('72');
      expect(setIntervalSpy.mock.calls.filter((c) => c[1] === PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS)).toHaveLength(0);
      singleView.unmount();

      phase = 'expired';
      const expiredEngine = engine('oc-rot-exp:opencode', 'Expired Engine', {
        reportsUsage: true,
        models: [{ id: 'm2', displayName: 'M2' }],
      });
      const expiredView = renderDraftPicker({
        engines: [expiredEngine],
        active: { providerId: expiredEngine.providerId, modelId: 'm2' },
        onSelect: vi.fn(),
      });
      await flushAsync();
      const expiredBtn = screen.getByRole('button', { name: 'Expired Engine' });
      expect(expiredBtn.querySelector('[data-weekly-remaining]')).toBeNull();
      expect(expiredBtn.getAttribute('data-quota-pool-id')).toBeNull();
      expect(setIntervalSpy.mock.calls.filter((c) => c[1] === PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS)).toHaveLength(0);
      expiredView.unmount();

      phase = 'two';
      const shrinkEngine = engine('oc-rot-shrink:opencode', 'Shrink Engine', {
        reportsUsage: true,
        models: [
          { id: 'go-fast', displayName: 'OpenCode Go / Fast' },
          { id: 'kimi-k2', displayName: 'Kimi / K2' },
        ],
      });
      const shrinkProps = {
        engines: [shrinkEngine],
        active: { providerId: shrinkEngine.providerId, modelId: 'go-fast' },
        onSelect: vi.fn(),
      };
      const shrinkView = renderDraftPicker(shrinkProps);
      await flushAsync();
      const shrinkBtn = screen.getByRole('button', { name: 'Shrink Engine' });
      expect(shrinkBtn.getAttribute('data-quota-pool-label')).toBe('OpenCode Go');
      const rotationTimerCalls = setIntervalSpy.mock.results.filter(
        (_r, idx) => setIntervalSpy.mock.calls[idx]?.[1] === PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS,
      );
      expect(rotationTimerCalls).toHaveLength(1);
      const timerHandle = rotationTimerCalls[0]!.value;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS);
      });
      expect(shrinkBtn.getAttribute('data-quota-pool-label')).toBe('Kimi');

      phase = 'one-left';
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
        window.dispatchEvent(new Event('focus'));
      });
      await flushAsync();
      expect(clearIntervalSpy).toHaveBeenCalledWith(timerHandle);
      expect(shrinkBtn.getAttribute('data-quota-pool-id')).toBeNull();
      expect(shrinkBtn.querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining')).toBe('80');
      shrinkView.unmount();
    } finally {
      cleanup();
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
      window.electronAPI = prevApi;
      vi.useRealTimers();
    }
  });

  it('keeps timer stability across non-structural re-renders and cleans up on engine change or unmount', async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const now = new Date('2026-12-21T12:00:00Z').getTime();
    vi.setSystemTime(now);
    const prevApi = window.electronAPI;
    const getPluginEngineUsage = vi.fn(async (key: string) => {
      if (key === 'oc-rot-next:opencode') {
        return {
          updatedAt: Date.now(),
          windows: [
            { label: 'Zhipu GLM · 5h', remainingPercent: 50, resetsAt: now + 3_600_000 },
            { label: 'MiniMax · 5h', remainingPercent: 90, resetsAt: now + 3_600_000 },
          ],
        };
      }
      return {
        updatedAt: Date.now(),
        windows: [
          { label: 'OpenCode Go · 5h', remainingPercent: 30, resetsAt: now + 3_600_000 },
          { label: 'Kimi · 5h', remainingPercent: 75, resetsAt: now + 3_600_000 },
        ],
      };
    });
    window.electronAPI = {
      ...(prevApi ?? {}),
      maker: { ...(prevApi?.maker ?? {}), getPluginEngineUsage },
    } as typeof window.electronAPI;
    try {
      const firstEngine = engine('oc-rot-stable:opencode', 'Stable One', {
        reportsUsage: true,
        models: [{ id: 'm1', displayName: 'M1' }],
      });
      const secondEngine = engine('oc-rot-next:opencode', 'Stable Two', {
        reportsUsage: true,
        models: [{ id: 'm2', displayName: 'M2' }],
      });
      const view = renderDraftPicker({
        engines: [firstEngine],
        active: { providerId: firstEngine.providerId, modelId: 'm1' },
        onSelect: vi.fn(),
      });
      await flushAsync();
      const firstBtn = screen.getByRole('button', { name: 'Stable One' });
      expect(firstBtn.getAttribute('data-quota-pool-label')).toBe('OpenCode Go');
      const initialRotIntervals = setIntervalSpy.mock.calls.filter((c) => c[1] === PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS).length;
      expect(initialRotIntervals).toBe(1);
      const firstHandle = setIntervalSpy.mock.results.find(
        (_r, idx) => setIntervalSpy.mock.calls[idx]?.[1] === PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS,
      )!.value;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      view.rerender(draftPickerElement({
        engines: [{
          ...firstEngine,
          models: [...firstEngine.models, { id: 'm1b', displayName: 'M1b' }],
        }],
        active: { providerId: firstEngine.providerId, modelId: 'm1b' },
        onSelect: vi.fn(),
      }));
      await flushAsync();
      expect(setIntervalSpy.mock.calls.filter((c) => c[1] === PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS)).toHaveLength(1);
      expect(firstBtn.getAttribute('data-quota-pool-label')).toBe('OpenCode Go');
      expect(firstBtn.querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining')).toBe('30');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(firstBtn.getAttribute('data-quota-pool-label')).toBe('Kimi');

      view.rerender(draftPickerElement({
        engines: [secondEngine],
        active: { providerId: secondEngine.providerId, modelId: 'm2' },
        onSelect: vi.fn(),
      }));
      await flushAsync();
      expect(clearIntervalSpy).toHaveBeenCalledWith(firstHandle);
      const allRotHandles = setIntervalSpy.mock.results
        .filter((_r, idx) => setIntervalSpy.mock.calls[idx]?.[1] === PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS)
        .map((r) => r.value);
      expect(allRotHandles).toHaveLength(2);
      view.unmount();
      expect(clearIntervalSpy).toHaveBeenCalledWith(allRotHandles[1]);
    } finally {
      cleanup();
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
      window.electronAPI = prevApi;
      vi.useRealTimers();
    }
  });

  it('preserves Antigravity 2-pool short labels, warning markers, and full tooltip while rotating', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-21T12:00:00Z').getTime();
    vi.setSystemTime(now);
    const prevApi = window.electronAPI;
    const getPluginEngineUsage = vi.fn(async () => ({
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 8, windowMinutes: 300, resetsAt: now + 4.5 * 3_600_000 },
        { label: 'Claude and GPT models · weekly', remainingPercent: 84, windowMinutes: 10080, resetsAt: now + 6 * 86_400_000 },
      ],
    }));
    window.electronAPI = {
      ...(prevApi ?? {}),
      maker: { ...(prevApi?.maker ?? {}), getPluginEngineUsage },
    } as typeof window.electronAPI;
    try {
      const agyRot = engine('agy-rot:agy', 'Antigravity', {
        reportsUsage: true,
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
          { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
        ],
      });
      renderDraftPicker({
        engines: [agyRot],
        active: { providerId: agyRot.providerId, modelId: 'gemini-4-neon' },
        onSelect: vi.fn(),
      });
      await flushAsync();
      const railTab = screen.getByRole('button', { name: 'Antigravity' });
      expect(railTab.getAttribute('data-quota-pool-label')).toBe('Gemini');
      expect(railTab.querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining')).toBe('8');
      expect(railTab.querySelector('[data-quota-warning="low"]')).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS);
      });
      expect(railTab.getAttribute('data-quota-pool-label')).toBe('Claude & GPT');
      expect(railTab.querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining')).toBe('84');
      expect(railTab.querySelector('[data-quota-warning="low"]')).toBeTruthy();

      fireEvent.focus(railTab);
      await flushAsync();
      const tooltip = screen.getByRole('tooltip');
      expect(tooltip.querySelector('[data-plugin-active-pool]')?.textContent).toContain('Claude & GPT');
      expect(tooltip.textContent).toContain('Gemini Models');
      expect(tooltip.textContent).toContain('Claude and GPT models');
    } finally {
      cleanup();
      window.electronAPI = prevApi;
      vi.useRealTimers();
    }
  });
});

describe('plugin engine favorites', () => {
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
    fireEvent.click(within(proRow).getByRole('button', { name: 'Add favorite' }));
    expect(onSelect).not.toHaveBeenCalled();

    expect(listModelFavorites()).toEqual([
      expect.objectContaining({
        providerId: leveled.providerId,
        modelId: 'pro',
        agent: 'cc',
        effort: 'max',
      }),
    ]);

    addModelFavorite({ providerId: leveled.providerId, modelId: 'pro', agent: 'cc', effort: 'low' });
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

    fireEvent.click(favoriteRows[1]!);
    expect(onSelect).toHaveBeenLastCalledWith({
      providerId: leveled.providerId,
      modelId: 'pro',
      effort: 'low',
    });

    fireEvent.click(screen.getByRole('button', { name: 'DeepSeek Harness' }));
    expect(within(within(list()).getByRole('group', { name: 'Favorites' })).getAllByRole('option')).toHaveLength(2);
    expect(within(list()).getByRole('group', { name: 'DeepSeek Harness' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Anthropic' }));
    expect(within(list()).queryByRole('group', { name: 'Favorites' })).toBeNull();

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
    await act(async () => {
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
    });
    expect(onSelect).toHaveBeenCalledWith({
      providerId: leveled.providerId,
      modelId: 'pro',
      effort: 'max',
    });
    expect(listModelFavorites().map((item) => item.effort)).toEqual(['max', 'low']);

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
    expect(favRows).toHaveLength(1);
    expect(favRows[0]!.getAttribute('data-plugin-engine-model')).toBe(`${hiddenLeveled.providerId}#pro`);
    expect(listModelFavorites()).toHaveLength(3);
    view.unmount();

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
    expect(resolvePluginEngineFavorite(
      { uid: 'fav-r1', ...remoteConfig! }, [leveled, remoteEngine], { localOnly: true, homeDeviceId: 'computer-b' },
    )?.engine).toBe(leveled);

    const resolvedShared = resolvePluginEngineFavorite(
      { uid: 'fav-s1', ...sharedConfig! },
      [leveled, remoteEngine, sharedEngine],
      { sharedFavoriteSources },
    );
    expect(resolvedShared?.engine.deviceId).toBe('share:s1');
    expect(resolvedShared?.effort).toBe('low');
    expect(resolvePluginEngineFavorite(
      { uid: 'fav-s1', ...sharedConfig! }, [leveled, sharedEngine], { localOnly: true, sharedFavoriteSources },
    )).toBeNull();

    expect(
      resolvePluginEngineFavorite({ uid: 'fav-s1', ...sharedConfig! }, [leveled, remoteEngine, sharedEngine]),
    ).toBeNull();
  });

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
    const routeFavGroup = within(list()).getByRole('group', { name: 'Favorites' });
    const routeFavRow = within(routeFavGroup).getByRole('option', { name: /Gemini 4 Neon/ });
    expect(routeFavRow.getAttribute('data-plugin-engine-model')).toBe('sroute:auto:antigravity#gemini-4-neon');
    expect(routeFavRow.querySelector('[data-route-source-mark]')).toBeTruthy();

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
    expect(document.querySelector('button[aria-haspopup="listbox"] [data-route-source-mark]')).toBeTruthy();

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

    onPickMerged.mockClear();
    const reopenedFavRow = within(within(list()).getByRole('group', { name: 'Favorites' })).getByRole('option', { name: /Gemini 4 Neon/ });
    await act(async () => {
      fireEvent.click(reopenedFavRow);
    });
    expect(onPickMerged).toHaveBeenCalledWith(routeSelection, { effort: 'high', taskEffort: true });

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

  it('passes a merged ACP model and its route through one settings callback', async () => {
    const local = { ...agy, models: [
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
    ], defaultModelAllowed: false };
    const remote = { ...local, deviceId: 'mac-studio', deviceName: 'Mac Studio' };
    const sourceRoute = { id: 'auto:antigravity', name: 'Antigravity' };
    const sources = [
      { providerId: local.providerId, agentDeviceId: remote.deviceId },
      { providerId: local.providerId },
    ];
    const onSelect = vi.fn();
    const onSelectMerged = vi.fn();
    const onAttach = vi.fn();
    render(React.createElement(ModelSelector, {
      purpose: 'task-config',
      modelId: 'claude-opus-5',
      effort: '',
      onModelChange: vi.fn(),
      onEffortChange: vi.fn(),
      currentProviderId: 'anthropic',
      onUnifiedSelect: vi.fn(),
      vendorKey: 'cc',
      actualRoute: true,
      remoteAgent: undefined,
      pluginEngines: { engines: [local, remote], active: null, onSelect, onSelectMerged },
      modelGroups: {
        config: {
          sourceRoutes: [{ ...sourceRoute, sources, strategy: 'expiring', auto: true }],
          routes: [{
            id: 'src:agy-neon',
            name: 'Gemini 4 Neon',
            strategy: 'expiring',
            parent: sourceRoute,
            candidates: sources.map(source => ({ ...source, agentKind: 'acp' as const, model: 'gemini-4-neon' })),
          }],
        },
        active: null,
        onSelect: vi.fn(),
        onAttach,
      },
    }));

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Select model/ })); });
    fireEvent.click(document.querySelector<HTMLElement>('[data-rail-item="model-groups"]')!);
    fireEvent.click(document.querySelector<HTMLElement>('[data-picker-sub-tab="sroute:auto:antigravity"]')!);
    const row = screen.getByRole('option', { name: /Gemini 4 Neon/ });
    await act(async () => { fireEvent.click(row); });

    expect(onSelectMerged).toHaveBeenCalledExactlyOnceWith({
      providerId: local.providerId, modelId: 'gemini-4-neon', deviceId: 'mac-studio',
    }, 'src:agy-neon');
    expect(onSelect).not.toHaveBeenCalled();
    expect(onAttach).not.toHaveBeenCalled();
  });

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
