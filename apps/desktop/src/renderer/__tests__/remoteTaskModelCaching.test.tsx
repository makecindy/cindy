// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { PLUGIN_ENGINES_INVOKE, type PluginEngineView } from '../../shared/pluginEngines';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, modelCatalogKey } from '../../shared/controlledModelCatalog';

const fixtures = vi.hoisted(() => ({
  localProviders: [] as ProviderView[],
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
    t: (key: string, options?: Record<string, string>) => {
      const translations: Record<string, string> = {
        'newChat.modelSelector.remoteLoading': '正在从远程设备读取模型…',
        'newChat.modelSelector.remoteLoadFailedShort': '模型读取失败',
        'newChat.modelSelector.trigger.loading': '正在读取模型…',
        'newChat.modelSelector.trigger.unresolved': '不可用的模型',
        'newChat.modelSelector.trigger.aria': `当前模型：${options?.model ?? ''}`,
        'newChat.modelSelector.trigger.ariaWithEffort': `当前模型：${options?.model ?? ''}，${options?.effort ?? ''}`,
        'newChat.modelSelector.unified.remoteLoading': '正在读取那台电脑的模型…',
        'newChat.modelSelector.modelListAria': '模型列表',
        'newChat.modelSelector.search.placeholderAll': '搜索模型…',
        'newChat.modelSelector.search.noResults': '无匹配模型',
        'newChat.pluginEngines.defaultModel': '默认模型',
        'effortLevels.high': '高',
        'effortLevels.medium': '中',
        'effortLevels.low': '低',
        'effortLevels.xhigh': '极高',
        'effortLevels.ultra': '极致',
        'effortLevels.persistent': '持久',
      };
      return translations[key] ?? options?.defaultValue ?? key;
    },
  }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: fixtures.localProviders, providerOrder: [], loading: false }),
}));
vi.mock('@/hooks/useApiKey', () => ({ useApiKey: () => ({ hasSavedKey: true }) }));
vi.mock('@/hooks/useConnectedSource', () => ({
  useConnectedSource: () => ({ hasConnectedSource: true, loading: false }),
}));
vi.mock('@/hooks/useModelAccessStatus', () => ({
  useModelAccessStatus: () => ({ accountTier: null }),
}));
vi.mock('@/hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => null,
  useReferenceModelPricing: () => null,
}));
vi.mock('@/features/provider-group/useLocalProviderGroups', () => ({
  useLocalProviderGroups: () => ({}),
}));
vi.mock('@/hooks/useRemoteDeviceUsage', () => ({
  useRemoteCodexAccountUsage: () => null,
  useRemoteXaiSubscriptionUsage: () => null,
}));
vi.mock('@/hooks/useRemoteClaudeSubscriptionUsage', () => ({
  useRemoteClaudeSubscriptionUsage: () => null,
}));
vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: vi.fn() }));

import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { BotTaskModelMetadata } from '@/features/right-sidebar/plugins/bot-glance/BotTaskModelMetadata';
import type { Session } from '@/lib/ccAgent.types';
import {
  evictAllRemoteCapabilities,
  evictDeviceCapabilities,
  prefetchDeviceCapabilities,
  useAgentCapabilities,
} from '@/hooks/useAgentCapabilities';
import {
  __resetAvailableAgentsCacheForTest,
  useAvailableAgents,
} from '@/hooks/useAvailableAgents';
import {
  evictAllDeviceProviders,
  evictDeviceProviders,
  prefetchDeviceProviders,
  useDeviceProviders,
} from '@/hooks/useDeviceProviders';
import {
  resetPluginEnginesStoreForTests,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import {
  getDataOwnerGeneration,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  getModelDisplayNameCacheGeneration,
  readCachedModelDisplayName,
  recordModelDisplayName,
  setModelDisplayNameCacheOwner,
} from '@/state/modelDisplayNameCache';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  commitRemoteSessionHandoff,
  previewRemoteCreation,
} from '@/features/cc-agent/remoteSessionHandoff';
import { buildDeviceLinkCreateArgs } from '@/features/cc-agent/deviceLinkCreateArgs';
import { useControlledShareIds } from '@/features/provider-share/useControlledShareIds';
import {
  resetRemoteClaudeSessionRouteCacheForTest,
  useRemoteClaudeSessionRoute,
} from '@/hooks/useRemoteClaudeSessionRoute';
import { useRemoteHostProjectOrders } from '@/features/cc-agent/hooks/useRemoteHostProjectOrders';
import { SIDEBAR_GET_PROJECT_ORDER_CHANNEL } from '@cindy/maker-shared/project-order-sync';
import {
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  REMOTE_CATALOG_FRESH_MS,
  type ProviderShareReceived,
} from '@cindy/device-link';

function makeProvider(id: string, name: string, modelId: string, modelName: string): ProviderView {
  return {
    id,
    name,
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'oauth' },
    routing: {
      'claude-code': { upstream: 'https://example.invalid', authStrategy: 'none' },
    },
    connected: true,
    models: {
      'claude-code': [
        {
          id: modelId,
          name: modelName,
          group: 'anthropic',
          sortOrder: 1,
          contextWindow: 200_000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
    },
  };
}

function makeCapabilities(modelId: string, displayName: string) {
  return {
    availableModels: [
      {
        id: modelId,
        displayName,
        contextWindow: 200_000,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
    ],
    hasFastMode: false,
    effortLevels: [
      { id: 'low', displayName: 'Low' },
      { id: 'medium', displayName: 'Medium' },
      { id: 'high', displayName: 'High' },
    ],
    permissionModes: [],
  };
}

function makePluginEngine(key: string, name: string, modelId: string, displayName: string): PluginEngineView {
  const [ghostId, harnessId] = key.split(':');
  return {
    key,
    providerId: `acp-plugin:${key}`,
    ghostId: ghostId!,
    harnessId: harnessId!,
    name,
    availability: { state: 'available' },
    models: [
      {
        id: modelId,
        displayName,
        efforts: ['medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      },
    ],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  };
}

function installElectronApi(deviceLink: Record<string, unknown>, maker?: Record<string, unknown>): void {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: {
      deviceLink: {
        onRemotePush: () => () => {},
        onPresenceChanged: () => () => {},
        onStatusChanged: () => () => {},
        ...deviceLink,
      },
      ...(maker ? { maker } : {}),
    },
  });
}

let ownerCounter = 0;

beforeEach(() => {
  ownerCounter += 1;
  fixtures.localProviders = [];
  evictAllDeviceProviders();
  evictAllRemoteCapabilities();
  __resetAvailableAgentsCacheForTest();
  resetPluginEnginesStoreForTests();
  resetRemoteClaudeSessionRouteCacheForTest();
  setModelDisplayNameCacheOwner(`remote-task-caching-owner-${ownerCounter}`);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  evictAllDeviceProviders();
  evictAllRemoteCapabilities();
  __resetAvailableAgentsCacheForTest();
  resetPluginEnginesStoreForTests();
  remoteProjectsStore.clearCreationPreview('remote-sess-binding');
  remoteProjectsStore.removeDevice('dev-studio');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('remote task model caching and loading avoidance', () => {
  it('keeps task metadata through a remote catalog refresh only while that device retains its snapshot', async () => {
    const provider = makeProvider('source', 'Studio', 'model-a', 'Model A');
    const invoke = vi.fn()
      .mockResolvedValueOnce({ providers: [provider] })
      .mockRejectedValueOnce(new Error('DEVICE_LINK_TIMEOUT'));
    installElectronApi({ invoke });
    await prefetchDeviceProviders('dev-studio');
    const session = { agentKind: 'cc', model: 'model-a', providerId: 'source' } as Session;
    const detail = (deviceId: string) => <dl><BotTaskModelMetadata session={session} deviceId={deviceId} /></dl>;
    const view = render(detail('dev-studio'));
    expect(screen.getByTitle('Model A · Studio')).toBeTruthy();

    act(() => { evictDeviceProviders('dev-studio', { retainDisplaySnapshot: true }); });
    expect(screen.getByTitle('Model A · Studio')).toBeTruthy();
    await act(async () => { await prefetchDeviceProviders('dev-studio'); });
    expect(screen.getByTitle('Model A · Studio')).toBeTruthy();
    view.rerender(detail('other-device'));
    expect(screen.getByTitle('model-a')).toBeTruthy();
    view.rerender(detail('dev-studio'));
    expect(screen.getByTitle('Model A · Studio')).toBeTruthy();
    act(() => { evictDeviceProviders('dev-studio'); });
    expect(screen.getByTitle('model-a')).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('returns cached providers and capabilities synchronously when switching deviceId without a loading flash', async () => {
    const studioProvider = makeProvider('xd', 'XD', 'claude-opus-4-7', 'Claude Opus 4.7');
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:provider:list') return { providers: [studioProvider] };
      if (channel === 'maker:get-capabilities') return makeCapabilities('claude-opus-4-7', 'Claude Opus 4.7');
      return [];
    });
    installElectronApi({ invoke });

    await prefetchDeviceProviders('dev-studio');
    await prefetchDeviceCapabilities('dev-studio');
    const callsAfterPrefetch = invoke.mock.calls.length;

    const frames: Array<{
      deviceId: string | undefined;
      providerIds: string[];
      providersLoading: boolean;
      capModel: string | null;
      capsLoading: boolean;
    }> = [];

    function Probe({ deviceId }: { deviceId?: string }) {
      const providers = useDeviceProviders(deviceId);
      const caps = useAgentCapabilities('claude-code', deviceId);
      frames.push({
        deviceId,
        providerIds: providers.providers.map((item) => item.id),
        providersLoading: providers.loading,
        capModel: caps.capabilities?.availableModels[0]?.displayName ?? null,
        capsLoading: caps.loading,
      });
      return null;
    }

    const view = render(<Probe deviceId={undefined} />);
    frames.length = 0;

    view.rerender(<Probe deviceId="dev-studio" />);
    expect(frames[0]).toEqual({
      deviceId: 'dev-studio',
      providerIds: ['xd'],
      providersLoading: false,
      capModel: 'Claude Opus 4.7',
      capsLoading: false,
    });
    expect(invoke).toHaveBeenCalledTimes(callsAfterPrefetch);

    act(() => {
      evictDeviceProviders('dev-studio', { retainDisplaySnapshot: true });
      evictDeviceCapabilities('dev-studio', { retainDisplaySnapshot: true });
    });
    invoke.mockImplementation(() => new Promise(() => {}));

    view.rerender(<Probe deviceId={undefined} />);
    frames.length = 0;
    view.rerender(<Probe deviceId="dev-studio" />);
    expect(frames[0]).toEqual({
      deviceId: 'dev-studio',
      providerIds: ['xd'],
      providersLoading: true,
      capModel: 'Claude Opus 4.7',
      capsLoading: true,
    });
  });

  it('reuses cached remote available agents across remounts, switches deviceId synchronously, clears on owner change, and retains capabilities display snapshot on roster push', async () => {
    const pushListeners = new Set<(payload: { deviceId: string; channel: string; payload: unknown }) => void>();
    const studioCaps = makeCapabilities('claude-opus-4-7', 'Claude Opus 4.7');
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:list-available-agents') return ['claude-code', 'codex'];
      if (channel === 'maker:get-capabilities') return studioCaps;
      return [];
    });
    installElectronApi(
      {
        invoke,
        onRemotePush: (cb: (payload: { deviceId: string; channel: string; payload: unknown }) => void) => {
          pushListeners.add(cb);
          return () => pushListeners.delete(cb);
        },
        onPresenceChanged: () => () => {},
        onStatusChanged: () => () => {},
      },
      {
        listAvailableAgents: vi.fn(async () => ['pi']),
        onAgentsChanged: () => () => {},
      },
    );

    const draftHook = renderHook(() => useAvailableAgents('dev-studio'));
    await waitFor(() => expect(draftHook.result.current.loaded).toBe(true));
    expect(draftHook.result.current.availableVendors).toEqual(new Set(['cc', 'codex']));
    expect(invoke.mock.calls.filter(([, ch]) => ch === 'maker:list-available-agents')).toHaveLength(1);
    draftHook.unmount();

    const agentFrames: Array<{
      deviceId: string | undefined;
      vendors: string[];
      loaded: boolean;
      loading: boolean;
    }> = [];
    function AgentProbe({ deviceId }: { deviceId?: string }) {
      const state = useAvailableAgents(deviceId);
      agentFrames.push({
        deviceId,
        vendors: [...state.availableVendors].sort(),
        loaded: state.loaded,
        loading: state.loading,
      });
      return null;
    }

    const probeView = render(<AgentProbe deviceId={undefined} />);
    await waitFor(() => expect(agentFrames.at(-1)).toEqual({
      deviceId: undefined,
      vendors: ['pi'],
      loaded: true,
      loading: false,
    }));

    agentFrames.length = 0;
    probeView.rerender(<AgentProbe deviceId="dev-studio" />);
    expect(agentFrames[0]).toEqual({
      deviceId: 'dev-studio',
      vendors: ['cc', 'codex'],
      loaded: true,
      loading: false,
    });
    expect(invoke.mock.calls.filter(([, ch]) => ch === 'maker:list-available-agents')).toHaveLength(1);

    await prefetchDeviceCapabilities('dev-studio');
    const capsHook = renderHook(() => useAgentCapabilities('claude-code', 'dev-studio'));
    expect(capsHook.result.current.capabilities?.availableModels[0]?.displayName).toBe('Claude Opus 4.7');

    let resolveRefreshedCaps!: (value: ReturnType<typeof makeCapabilities>) => void;
    invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === 'maker:list-available-agents') return Promise.resolve(['claude-code', 'codex', 'pi']);
      if (channel === 'maker:get-capabilities') {
        return new Promise((resolve) => {
          resolveRefreshedCaps = resolve;
        });
      }
      return Promise.resolve([]);
    });

    act(() => {
      for (const listener of pushListeners) {
        listener({ deviceId: 'dev-studio', channel: 'maker:agents:changed', payload: {} });
      }
    });
    expect(capsHook.result.current.capabilities?.availableModels[0]?.displayName).toBe('Claude Opus 4.7');

    await act(async () => {
      resolveRefreshedCaps(makeCapabilities('claude-opus-4-7', 'Claude Opus 4.7'));
      await Promise.resolve();
    });
    await waitFor(() => expect(agentFrames.at(-1)?.vendors).toEqual(['cc', 'codex', 'pi']));

    const previousOwner = getDataOwnerGeneration();
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:list-available-agents') return ['codex'];
      return [];
    });
    act(() => {
      setDataOwnerGeneration(`switched-owner-${ownerCounter}`);
    });
    await waitFor(() => expect(agentFrames.at(-1)?.vendors).toEqual(['codex']));
    act(() => {
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation + 10);
    });
    probeView.unmount();
    capsHook.unmount();
  });

  it('keeps cached remote plugin engines visible during awaitingCreation and avoids refetching on activation', async () => {
    const dsh = makePluginEngine('dsh-plugin:dsh', 'DeepSeek Harness', 'deepseek-v4', 'DeepSeek V4');
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === PLUGIN_ENGINES_INVOKE.LIST) return [dsh];
      return undefined;
    });
    installElectronApi({ invoke });

    const draft = renderHook(() => useRemotePluginEngines('dev-studio', 'once', true));
    await waitFor(() => expect(draft.result.current.engines).toEqual([dsh]));
    expect(invoke.mock.calls.filter(([, ch]) => ch === PLUGIN_ENGINES_INVOKE.LIST)).toHaveLength(1);
    draft.unmount();

    const task = renderHook(
      ({ awaitingCreation }: { awaitingCreation: boolean }) =>
        useRemotePluginEngines('dev-studio', !awaitingCreation ? 'once' : false, !awaitingCreation),
      { initialProps: { awaitingCreation: true } },
    );
    expect(task.result.current.engines).toEqual([dsh]);
    expect(invoke.mock.calls.filter(([, ch]) => ch === PLUGIN_ENGINES_INVOKE.LIST)).toHaveLength(1);

    task.rerender({ awaitingCreation: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(task.result.current.engines).toEqual([dsh]);
    expect(invoke.mock.calls.filter(([, ch]) => ch === PLUGIN_ENGINES_INVOKE.LIST)).toHaveLength(1);
  });

  it('never shows remote loading text or spinner on an actual task trigger pill while keeping dropdown loading intact', async () => {
    const invoke = vi.fn(() => new Promise(() => {}));
    installElectronApi({ invoke });

    recordModelDisplayName(
      {
        deviceId: 'dev-studio',
        providerId: 'xd',
        agentKind: 'claude-code',
        modelId: 'claude-opus-4-7',
      },
      'Claude Opus 4.7',
      getModelDisplayNameCacheGeneration(),
    );

    const view = render(
      <ModelSelector
        purpose="chat"
        remoteAgent={undefined}
        actualRoute
        deviceId="dev-studio"
        vendorKey="cc"
        currentProviderId="xd"
        modelId="claude-opus-4-7"
        effort="high"
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
      />,
    );

    const trigger = screen.getByRole('button');
    expect(trigger.textContent).toContain('Claude Opus 4.7');
    expect(trigger.textContent).not.toContain('正在从远程设备读取模型…');
    expect(trigger.getAttribute('aria-label')).not.toContain('正在从远程设备读取模型…');
    expect(trigger.querySelector('.animate-spinner')).toBeNull();

    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(screen.getByText('正在从远程设备读取模型…')).toBeTruthy();
    view.unmount();

    fixtures.localProviders = [makeProvider('local-anthropic', 'Anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6')];
    const coldView = render(
      <ModelSelector
        purpose="chat"
        remoteAgent={undefined}
        actualRoute
        deviceId="dev-cold"
        vendorKey="cc"
        currentProviderId="xd"
        modelId="claude-sonnet-4-6"
        effort="medium"
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
      />,
    );
    const coldTrigger = screen.getByRole('button');
    expect(coldTrigger.textContent).toContain('Claude Sonnet 4.6');
    expect(coldTrigger.textContent).not.toContain('正在从远程设备读取模型…');
    expect(coldTrigger.textContent).not.toContain('不可用的模型');
    expect(coldTrigger.querySelector('.animate-spinner')).toBeNull();
    coldView.unmount();
  });

  it.each(['推理强度', '模型名称'])('远程任务漏收目录推送时，打开%s补齐持久档并保留当前极致档', async (entry) => {
    const modelId = 'gpt-6.3-astra';
    const name = 'GPT-6.3 Astra';
    const catalog = (persistent: boolean): { providers: ProviderView[] } => ({
      providers: [{
        ...makeProvider('openai', 'OpenAI', modelId, name),
        agents: ['codex'],
        routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'none' } },
        models: {
          codex: [{
            id: modelId, name, group: 'gpt', sortOrder: 1, contextWindow: 272_000,
            efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', ...(persistent ? ['persistent' as const] : [])],
            defaultEffort: 'high',
          }],
        },
      }],
    });
    const refreshed = Promise.withResolvers<ReturnType<typeof catalog>>();
    const list = vi.fn().mockResolvedValueOnce(catalog(false)).mockReturnValue(refreshed.promise);
    const autoRefresh = vi.fn().mockResolvedValue({ ok: true });
    installElectronApi({
      invoke: async (_device: string, channel: string) => {
        if (channel === 'maker:provider:list') return list();
        if (channel === 'maker:provider:models-auto-refresh') return autoRefresh();
        if (channel === 'maker:get-capabilities') return makeCapabilities(modelId, name);
        return [];
      },
    });
    await prefetchDeviceProviders('dev-studio');
    await prefetchDeviceCapabilities('dev-studio');
    const onEffortChange = vi.fn();
    render(
      <ModelSelector
        purpose="chat"
        remoteAgent={undefined}
        actualRoute
        deviceId="dev-studio"
        vendorKey="codex"
        currentProviderId="openai"
        modelId={modelId}
        effort="ultra"
        useMorphPopover
        showEffortShortcut
        onModelChange={vi.fn()}
        onEffortChange={onEffortChange}
      />,
    );
    expect(list).toHaveBeenCalledTimes(1);
    expect(autoRefresh).not.toHaveBeenCalled();
    const trigger = screen.getByText('极致');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + REMOTE_CATALOG_FRESH_MS + 1);
    if (entry === '模型名称') {
      await act(async () => { fireEvent.click(screen.getByText(name)); });
      expect(list).toHaveBeenCalledTimes(2);
    }
    await act(async () => { fireEvent.click(trigger); });
    expect(autoRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('slider').getAttribute('aria-valuemax')).toBe('5');
    await act(async () => { refreshed.resolve(catalog(true)); });
    const slider = screen.getByRole('slider');
    expect(slider.getAttribute('aria-valuemax')).toBe('6');
    expect(slider.getAttribute('aria-valuetext')).toBe('极致');
    expect(list).toHaveBeenCalledTimes(2);
    expect(onEffortChange).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(slider, { key: 'ArrowRight' }); });
    expect(onEffortChange).toHaveBeenCalledWith('persistent');
  });

  it.each([
    { source: '本地任务', host: undefined },
    { source: '受控任务', host: 'task-host' },
  ])('$source 浏览远端供应商时只补读该目录漏收的模型变更', async ({ host }) => {
    const local = makeProvider('local', 'Local', 'local-model', 'Local Model');
    fixtures.localProviders = [local];
    const provider = { ...makeProvider('studio', 'Studio', 'old', 'Old Model'), remoteInvocationEnabled: true };
    const updated = makeProvider('studio', 'Studio', 'new', 'New Model');
    const refreshed = Promise.withResolvers<{ providers: ProviderView[] }>();
    let peerCatalog: Promise<{ providers: ProviderView[] }> = Promise.resolve({ providers: [provider] });
    const reads = vi.fn();
    const invoke = async (device: string, channel: string, args: unknown[]) => {
      const route = channel === CONTROLLED_MODEL_CATALOG_CHANNEL
        ? args[0] as { channel: string; agentDeviceId: string } : null;
      if ((route?.channel ?? channel) === 'maker:provider:list') {
        if (device === host && !route) return { providers: [local] };
        reads(device, route?.agentDeviceId);
        if ((route?.agentDeviceId ?? device) === 'other') return { providers: [] };
        return peerCatalog;
      }
      if ((route?.channel ?? channel) === 'maker:get-capabilities') return makeCapabilities('old', 'Old Model');
      return [];
    };
    installElectronApi({ invoke, getState: async () => ({ linkStatus: 'online' }) }, {
      requestProviderModelsAutoRefresh: async () => ({ ok: true }),
      listAvailableAgents: async () => ['claude-code'],
      getCapabilities: async () => makeCapabilities('local-model', 'Local Model'),
    });
    await prefetchDeviceProviders(modelCatalogKey('peer', host)!);
    await prefetchDeviceProviders(modelCatalogKey('other', host)!);
    peerCatalog = refreshed.promise;
    reads.mockClear();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + REMOTE_CATALOG_FRESH_MS + 1);
    render(
      <ModelSelector
        purpose="chat"
        actualRoute
        deviceId={host}
        vendorKey="cc"
        currentProviderId="local"
        modelId="local-model"
        effort="medium"
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        remoteAgent={{
          devices: [{ deviceId: 'peer', name: 'Studio PC' }, { deviceId: 'other', name: 'Other PC' }],
          selectedDeviceId: null,
          homeDeviceId: host,
          catalogHostDeviceId: host,
          onRelocate: vi.fn(async () => true),
        }}
      />,
    );
    await act(async () => { fireEvent.click(screen.getByRole('button')); });
    const browse = () => fireEvent.click(document.querySelector('[data-rail-item="remote:peer:studio"]')!);
    expect(reads).not.toHaveBeenCalled();
    await act(async () => { browse(); });
    const models = () => screen.getByLabelText('模型列表').textContent;
    expect(models()).toContain('Old Model');
    expect(models()).not.toContain('New Model');
    expect(reads).toHaveBeenCalledExactlyOnceWith(host ?? 'peer', host ? 'peer' : undefined);
    await act(async () => {
      refreshed.resolve({ providers: [{
        ...provider,
        models: { 'claude-code': [...provider.models['claude-code']!, ...updated.models['claude-code']!] },
      }] });
    });
    expect(models()).toContain('New Model');
    await act(async () => { fireEvent.click(document.querySelector('[data-rail-item="all"]')!); });
    await act(async () => { browse(); });
    expect(models()).toContain('New Model');
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('scopes closed remote ModelSelector capability reads, skips mount-time peer warming on tasks, and avoids built-in RPCs for standalone plugin tasks', async () => {
    const studioProvider = makeProvider('xd', 'XD', 'claude-opus-4-7', 'Claude Opus 4.7');
    const invoke = vi.fn(async (_deviceId: string, channel: string, _args?: unknown[]) => {
      if (channel === 'maker:provider:list') return { providers: [studioProvider] };
      if (channel === 'maker:get-capabilities') return makeCapabilities('claude-opus-4-7', 'Claude Opus 4.7');
      if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL) return { providers: [studioProvider] };
      return [];
    });
    installElectronApi({ invoke });

    const taskView = render(
      <ModelSelector
        purpose="chat"
        actualRoute
        deviceId="dev-studio"
        vendorKey="cc"
        currentProviderId="xd"
        modelId="claude-opus-4-7"
        effort="high"
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        remoteAgent={{
          devices: [
            { deviceId: 'peer-2', name: 'Peer 2' },
            { deviceId: 'share:s1', name: 'Share 1' },
          ],
          selectedDeviceId: null,
          homeDeviceId: 'dev-studio',
          catalogHostDeviceId: 'dev-studio',
          onRelocate: vi.fn(async () => true),
        }}
      />,
    );

    await waitFor(() => expect(screen.getByRole('button').textContent).toContain('Claude Opus 4.7'));
    const capabilityKinds = invoke.mock.calls
      .filter(([, ch]) => ch === 'maker:get-capabilities')
      .map(([, , args]) => (args as unknown[])[0]);
    expect(capabilityKinds).toEqual(['claude-code']);
    expect(invoke.mock.calls.some(([, ch]) => ch === CONTROLLED_MODEL_CATALOG_CHANNEL)).toBe(false);

    await act(async () => {
      fireEvent.pointerEnter(screen.getByRole('button'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invoke.mock.calls.some(([, ch]) => ch === CONTROLLED_MODEL_CATALOG_CHANNEL)).toBe(true);
    taskView.unmount();

    invoke.mockClear();
    evictAllDeviceProviders();
    evictAllRemoteCapabilities();

    const antigravity = makePluginEngine('antigravity:ag', 'Antigravity', 'gemini-4-neon', 'Gemini 4 Neon');
    const pluginView = render(
      <ModelSelector
        purpose="chat"
        remoteAgent={undefined}
        actualRoute
        deviceId="dev-studio"
        vendorKey="cc"
        currentProviderId={antigravity.providerId}
        modelId="gemini-4-neon"
        effort="high"
        configurationEnabled
        showEffortShortcut
        useMorphPopover
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        pluginEngineSession={{
          engine: antigravity,
          engineName: antigravity.name,
          providerId: antigravity.providerId,
          modelId: 'gemini-4-neon',
          effort: 'xhigh',
          onSelectModel: vi.fn(async () => true),
        }}
        pluginEngines={{
          engines: [antigravity],
          active: null,
          onSelect: vi.fn(),
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const pluginButtons = screen.getAllByRole('button');
    expect(pluginButtons).toHaveLength(2);
    expect(pluginButtons[0]?.textContent).toContain('Gemini 4 Neon');
    expect(pluginButtons[0]?.getAttribute('aria-label')).toContain('Antigravity');
    expect(pluginButtons[1]?.textContent).toContain('极高');
    expect(invoke).not.toHaveBeenCalled();
    pluginView.unmount();

    invoke.mockClear();
    evictAllDeviceProviders();
    evictAllRemoteCapabilities();

    const byokHostProvider = makeProvider('byok-custom', 'Custom BYOK', 'custom-model', 'Custom Model');
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:provider:list') return { providers: [byokHostProvider] };
      if (channel === 'maker:get-capabilities') return makeCapabilities('custom-model', 'Custom Model');
      return [];
    });
    const byokEngine = makePluginEngine('grok:grok', 'Grok Harness', 'custom-model', 'Custom Model');
    const byokProviderId = `${byokEngine.providerId}@byok-custom`;
    const byokView = render(
      <ModelSelector
        purpose="chat"
        remoteAgent={undefined}
        actualRoute
        deviceId="dev-studio"
        vendorKey="cc"
        currentProviderId={byokProviderId}
        modelId="custom-model"
        effort="high"
        configurationEnabled
        showEffortShortcut
        useMorphPopover
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        pluginEngineSession={{
          engine: byokEngine,
          engineName: byokEngine.name,
          providerId: byokProviderId,
          modelId: 'custom-model',
          effort: 'xhigh',
          onSelectModel: vi.fn(async () => true),
        }}
        pluginEngines={{
          engines: [byokEngine],
          active: null,
          onSelect: vi.fn(),
        }}
      />,
    );
    await waitFor(() => expect(invoke.mock.calls.some(([, ch]) => ch === 'maker:provider:list')).toBe(true));
    expect(invoke.mock.calls.some(([, ch]) => ch === 'maker:get-capabilities')).toBe(false);
    expect(screen.getAllByRole('button')).toHaveLength(2);
    byokView.unmount();
  });

  it('records resolved provider display names from a default-provider draft for task handoff and preserves provisional modelGroupBinding', async () => {
    const studioProvider = makeProvider('xd', 'XD', 'claude-opus-4-7', 'Claude Opus 4.7');
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:provider:list') return { providers: [studioProvider] };
      if (channel === 'maker:get-capabilities') return makeCapabilities('claude-opus-4-7', 'Claude Opus 4.7');
      return [];
    });
    installElectronApi({ invoke });

    const draftView = render(
      <ModelSelector
        purpose="chat"
        remoteAgent={undefined}
        deviceId="dev-studio"
        vendorKey="cc"
        currentProviderId={null}
        modelId="claude-opus-4-7"
        effort="high"
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByRole('button').textContent).toContain('Claude Opus 4.7'));
    expect(
      readCachedModelDisplayName({
        deviceId: 'dev-studio',
        providerId: 'xd',
        agentKind: 'claude-code',
        modelId: 'claude-opus-4-7',
      }),
    ).toBe('Claude Opus 4.7');
    draftView.unmount();

    const createArgs = buildDeviceLinkCreateArgs({
      agentKind: 'cc',
      id: 'remote-sess-binding',
      workingDir: '/Users/dash/Code/Cindy',
      model: 'claude-opus-4-7',
      effort: 'high',
      permissionMode: 'ask',
      fastMode: false,
      providerId: 'xd',
    });
    const nowIso = '2026-12-12T00:00:00.000Z';

    Object.assign(window.electronAPI!, { remoteOutbox: { list: async () => [], upsert: async () => {}, remove: async () => {}, removeSession: async () => {} } });
    await previewRemoteCreation(
      {
        deviceId: 'dev-studio',
        deviceName: 'Mac Studio',
        remoteSessionId: 'remote-sess-binding',
        workDir: '/Users/dash/Code/Cindy',
        createArgs,
        nowIso,
        logTag: 'test',
        modelDisplayName: 'Claude Opus 4.7',
        catalogDeviceId: 'model-catalog:["dev-studio","peer-b"]',
        modelGroupPreview: {
          selection: { type: 'route', id: 'work-main', deviceId: 'dev-studio' },
          config: {
            routes: [
              {
                id: 'work-main',
                name: '工作主力',
                strategy: 'order',
                candidates: [
                  { agentKind: 'cc', providerId: 'xd', model: 'claude-opus-4-7' },
                ],
              },
            ],
          },
          routeResult: {
            outcome: 'routed',
            groupName: '工作主力',
            route: { agentKind: 'cc', providerId: 'xd', model: 'claude-opus-4-7', accountId: 'acct-1' },
            modelName: 'Claude Opus 4.7',
            sourceName: 'XD',
            why: 'order',
            quota: null,
            trace: [],
          },
          taskEffortLevel: 'high',
        },
      },
      'New task',
      { clientId: 'c1', role: 'user', content: 'hi', createdAt: nowIso },
    );
    const expectedBinding = {
      selection: { type: 'route', id: 'work-main' },
      routeName: '工作主力',
      autoSwitch: true,
      currentAccountId: 'acct-1',
      taskEffort: true,
      taskEffortLevel: 'high',
    };
    expect(remoteProjectsStore.getCreationPreview('remote-sess-binding')?.row.modelGroupBinding).toEqual(
      expectedBinding,
    );
    expect(
      readCachedModelDisplayName({
        deviceId: 'model-catalog:["dev-studio","peer-b"]',
        providerId: 'xd',
        agentKind: 'claude-code',
        modelId: 'claude-opus-4-7',
      }),
    ).toBe('Claude Opus 4.7');
    expect(
      readCachedModelDisplayName({
        deviceId: 'model-catalog:["dev-studio","peer-b"]',
        providerId: 'other-provider',
        agentKind: 'claude-code',
        modelId: 'claude-opus-4-7',
      }),
    ).toBeUndefined();

    commitRemoteSessionHandoff({
      deviceId: 'dev-studio',
      deviceName: 'Mac Studio',
      remoteSessionId: 'remote-sess-binding',
      workDir: '/Users/dash/Code/Cindy',
      createArgs,
      nowIso,
      logTag: 'test',
    });
    expect(
      remoteProjectsStore.getDeviceSessions('dev-studio').find((row) => row.id === 'remote-sess-binding')
        ?.modelGroupBinding,
    ).toEqual(expectedBinding);
  });

  it('skips remote provider and capability RPCs while closed on an active static fallback label', () => {
    const invoke = vi.fn(async () => []);
    installElectronApi({ invoke });

    const view = render(
      <ModelSelector
        purpose="chat"
        remoteAgent={undefined}
        deviceId="dev-studio"
        vendorKey="cc"
        currentProviderId={null}
        modelId=""
        effort=""
        fallbackOption={{ active: true, label: '跟随会话模型', onSelect: vi.fn() }}
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
      />,
    );

    expect(screen.getByRole('button').textContent).toContain('跟随会话模型');
    expect(invoke).not.toHaveBeenCalled();
    view.unmount();
  });

  it('deduplicates concurrent useControlledShareIds callers, avoids controlEnabled wedge, and clears on empty received', async () => {
    let resolveShareList!: (value: unknown) => void;
    let onControlTarget: ((event: { deviceId: string; enabled: boolean }) => void) | null = null;
    const invoke = vi.fn(
      (_deviceId: string, channel: string) => {
        if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) {
          return new Promise((resolve) => {
            resolveShareList = resolve;
          });
        }
        return Promise.resolve([]);
      },
    );
    installElectronApi({
      invoke,
      onControlTargetChanged: (cb: (event: { deviceId: string; enabled: boolean }) => void) => {
        onControlTarget = cb;
        return () => {
          onControlTarget = null;
        };
      },
      onPeerLinkReset: () => () => {},
      onPeerLinkReopened: () => () => {},
    });
    const received: ProviderShareReceived[] = [
      {
        shareId: 's1',
        memberId: 'm1',
        providerId: 'xd',
        providerLabel: 'Cindy AI',
        hostDeviceId: 'host-1',
        deviceName: 'Mac Studio',
        owner: { displayName: 'Dash', avatarUrl: null, region: 'global' },
        status: 'active',
        hostOnline: true,
        hostCapable: true,
      },
    ];

    const secondReceived = [...received];
    const thirdReceived = [...received];
    const first = renderHook(
      ({ list }: { list: ProviderShareReceived[] }) => useControlledShareIds('dev-studio', list),
      { initialProps: { list: received } },
    );
    const second = renderHook(() => useControlledShareIds('dev-studio', secondReceived));
    expect(
      invoke.mock.calls.filter(([, ch]) => ch === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL),
    ).toHaveLength(1);

    await act(async () => {
      resolveShareList({
        shares: [{ shareId: 's1', status: 'active', agentDeviceId: 'share:s1' }],
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(first.result.current.has('share:s1')).toBe(true));
    expect(second.result.current.has('share:s1')).toBe(true);

    const third = renderHook(() => useControlledShareIds('dev-studio', thirdReceived));
    expect(third.result.current.has('share:s1')).toBe(true);
    expect(
      invoke.mock.calls.filter(([, ch]) => ch === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL),
    ).toHaveLength(1);
    third.unmount();

    act(() => {
      onControlTarget?.({ deviceId: 'dev-studio', enabled: false });
    });
    expect(first.result.current.size).toBe(0);
    first.unmount();
    second.unmount();

    invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) {
        return Promise.resolve({
          shares: [{ shareId: 's1', status: 'active', agentDeviceId: 'share:s1' }],
        });
      }
      return Promise.resolve([]);
    });
    const remount = renderHook(
      ({ list }: { list: ProviderShareReceived[] }) => useControlledShareIds('dev-studio', list),
      { initialProps: { list: received } },
    );
    await waitFor(() => expect(remount.result.current.has('share:s1')).toBe(true));
    let resolveRefresh!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    remount.rerender({ list: [{ ...received[0]!, deviceName: 'Mac Studio Renamed' }] });
    expect(remount.result.current.has('share:s1')).toBe(true);
    await act(async () => {
      resolveRefresh({ shares: [{ shareId: 's1', status: 'active', agentDeviceId: 'share:s1' }] });
      await Promise.resolve();
    });
    expect(remount.result.current.has('share:s1')).toBe(true);
    remount.rerender({ list: [] });
    await waitFor(() => expect(remount.result.current.size).toBe(0));
    remount.unmount();
  });

  it('projects cached remote Claude session routes synchronously, prevents pre-reset races, and isolates owner switches', async () => {
    let resolveFirst!: (value: string) => void;
    let resolveSecond!: (value: string) => void;
    let onPeerReset: ((event: { deviceId: string }) => void) | null = null;
    let routeReads = 0;
    const invoke = vi.fn((_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:claude-session-route:get' && args[0] === 'sess-a') {
        routeReads += 1;
        if (routeReads === 1) {
          return new Promise<string>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return new Promise<string>((resolve) => {
          resolveSecond = resolve;
        });
      }
      return Promise.resolve('gateway');
    });
    let onStatusChanged: ((event: { status: string }) => void) | null = null;
    installElectronApi({
      invoke,
      onPeerLinkReset: (cb: (event: { deviceId: string }) => void) => {
        onPeerReset = cb;
        return () => {
          onPeerReset = null;
        };
      },
      onPeerLinkReopened: () => () => {},
      onStatusChanged: (cb: (event: { status: string }) => void) => {
        onStatusChanged = cb;
        return () => {
          onStatusChanged = null;
        };
      },
    });

    const first = renderHook(() => useRemoteClaudeSessionRoute('dev-studio', 'sess-a'));
    const second = renderHook(() => useRemoteClaudeSessionRoute('dev-studio', 'sess-a'));
    expect(
      invoke.mock.calls.filter(([, ch]) => ch === 'maker:claude-session-route:get'),
    ).toHaveLength(1);

    act(() => {
      onPeerReset?.({ deviceId: 'dev-studio' });
    });
    expect(
      invoke.mock.calls.filter(([, ch]) => ch === 'maker:claude-session-route:get'),
    ).toHaveLength(2);

    await act(async () => {
      resolveFirst('gateway');
      await Promise.resolve();
    });
    expect(first.result.current).toBeNull();

    await act(async () => {
      resolveSecond('subscription');
      await Promise.resolve();
    });
    await waitFor(() => expect(first.result.current).toBe('subscription'));
    expect(second.result.current).toBe('subscription');

    let rejectPreReset!: (err: Error) => void;
    let resolvePostReset!: (value: string) => void;
    invoke
      .mockImplementationOnce(() => new Promise<string>((_res, rej) => { rejectPreReset = rej; }))
      .mockImplementationOnce(() => new Promise<string>((res) => { resolvePostReset = res; }));
    act(() => {
      onPeerReset?.({ deviceId: 'dev-studio' });
    });
    act(() => {
      onPeerReset?.({ deviceId: 'dev-studio' });
    });
    await act(async () => {
      rejectPreReset(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] old'));
      resolvePostReset('gateway');
      await Promise.resolve();
    });
    await waitFor(() => expect(first.result.current).toBe('gateway'));
    invoke.mockResolvedValueOnce('subscription');
    act(() => {
      onPeerReset?.({ deviceId: 'dev-studio' });
    });
    await waitFor(() => expect(first.result.current).toBe('subscription'));

    let resolveDuringOffline!: (value: string) => void;
    invoke.mockImplementationOnce(() => new Promise<string>((res) => { resolveDuringOffline = res; }));
    act(() => {
      onPeerReset?.({ deviceId: 'dev-studio' });
    });
    act(() => {
      onStatusChanged?.({ status: 'offline' });
    });
    await act(async () => {
      resolveDuringOffline('gateway');
      await Promise.resolve();
    });
    await waitFor(() => expect(first.result.current).toBe('gateway'));
    invoke.mockResolvedValueOnce('subscription');
    const probeAfterOffline = renderHook(() => useRemoteClaudeSessionRoute('dev-studio', 'sess-a'));
    await waitFor(() => expect(probeAfterOffline.result.current).toBe('subscription'));
    probeAfterOffline.unmount();

    invoke.mockResolvedValueOnce('subscription');
    act(() => {
      onStatusChanged?.({ status: 'online' });
    });
    await waitFor(() => expect(first.result.current).toBe('subscription'));

    const frames: Array<{ sessionId: string | undefined; route: string | null }> = [];
    function RouteProbe({ sessionId }: { sessionId: string | undefined }) {
      const route = useRemoteClaudeSessionRoute('dev-studio', sessionId);
      frames.push({ sessionId, route });
      return null;
    }

    const view = render(<RouteProbe sessionId={undefined} />);
    frames.length = 0;
    view.rerender(<RouteProbe sessionId="sess-a" />);
    expect(frames[0]).toEqual({ sessionId: 'sess-a', route: 'subscription' });
    const readsAfterWarm = invoke.mock.calls.filter(([, ch]) => ch === 'maker:claude-session-route:get').length;
    expect(readsAfterWarm).toBe(8);

    const previousOwner = getDataOwnerGeneration();
    invoke.mockImplementation(() => new Promise(() => {}));
    act(() => {
      setDataOwnerGeneration(`route-owner-switch-${ownerCounter}`);
    });
    await waitFor(() => expect(first.result.current).toBeNull());
    act(() => {
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation + 10);
    });

    first.unmount();
    second.unmount();
    view.unmount();

    let resolvePreDisconnectRoute!: (value: string) => void;
    let resolvePostReconnectRoute!: (value: string) => void;
    invoke
      .mockImplementationOnce(() => new Promise<string>((res) => { resolvePreDisconnectRoute = res; }))
      .mockImplementationOnce(() => new Promise<string>((res) => { resolvePostReconnectRoute = res; }));
    const beforeRemountCalls = invoke.mock.calls.filter(([, ch]) => ch === 'maker:claude-session-route:get').length;
    const remountA = renderHook(() => useRemoteClaudeSessionRoute('dev-studio', 'sess-remount'));
    expect(
      invoke.mock.calls.filter(([, ch]) => ch === 'maker:claude-session-route:get').length - beforeRemountCalls,
    ).toBe(1);
    act(() => {
      onStatusChanged?.({ status: 'offline' });
    });
    remountA.unmount();
    const remountB = renderHook(() => useRemoteClaudeSessionRoute('dev-studio', 'sess-remount'));
    expect(
      invoke.mock.calls.filter(([, ch]) => ch === 'maker:claude-session-route:get').length - beforeRemountCalls,
    ).toBe(2);
    await act(async () => {
      resolvePreDisconnectRoute('gateway');
      await Promise.resolve();
    });
    expect(remountB.result.current).toBeNull();
    await act(async () => {
      resolvePostReconnectRoute('subscription');
      await Promise.resolve();
    });
    await waitFor(() => expect(remountB.result.current).toBe('subscription'));
    const remountC = renderHook(() => useRemoteClaudeSessionRoute('dev-studio', 'sess-remount'));
    expect(remountC.result.current).toBe('subscription');
    expect(
      invoke.mock.calls.filter(([, ch]) => ch === 'maker:claude-session-route:get').length - beforeRemountCalls,
    ).toBe(2);
    remountB.unmount();
    remountC.unmount();
  });

  describe('remote project order subscriptions', () => {
    const initial = {
      authoritative: true, available: true, projectOrder: 'custom', manualProjectOrder: ['local:/a', 'local:/b'],
    };
    const reordered = { ...initial, manualProjectOrder: ['local:/b', 'local:/a'] };

    it('reads changes made on the host while another machine was selected', async () => {
      const invoke = vi.fn().mockResolvedValueOnce(initial).mockResolvedValue(reordered);
      installElectronApi({ invoke });
      const view = renderHook((ids: string[]) => useRemoteHostProjectOrders(ids), { initialProps: ['host'] });
      await waitFor(() => expect(view.result.current.orders.get('host')).toMatchObject(initial));
      view.rerender(['local']);
      view.rerender(['host']);
      await waitFor(() => expect(view.result.current.orders.get('host')).toMatchObject(reordered));
      expect(invoke).toHaveBeenCalledTimes(2);
    });

    it('keeps the last custom order while refreshing and after a timeout', async () => {
      let fail!: (error: Error) => void;
      const invoke = vi.fn().mockResolvedValueOnce(reordered)
        .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
      installElectronApi({ invoke });
      const view = renderHook((ids: string[]) => useRemoteHostProjectOrders(ids), { initialProps: ['host'] });
      await waitFor(() => expect(view.result.current.orders.get('host')).toMatchObject(reordered));
      view.rerender(['local']);
      view.rerender(['host']);
      expect(view.result.current.orders.get('host')).toMatchObject(reordered);
      await act(async () => { fail(new Error('timeout')); });
      expect(view.result.current.orders.get('host')).toMatchObject(reordered);
      expect(invoke).toHaveBeenCalledTimes(2);
    });

    it.each(['success', 'missing channel'])('refreshes after a late apply reply (%s)', async (reply) => {
      const original = { ...initial, ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 } };
      const latest = { ...original, manualProjectOrder: ['local:/c', 'local:/a', 'local:/b'] };
      let finish!: () => void;
      const invoke = vi.fn().mockResolvedValueOnce(original)
        .mockImplementationOnce(() => new Promise((resolve, reject) => {
          finish = () => reply === 'success'
            ? resolve({ ...reordered, ownerStamp: original.ownerStamp })
            : reject(new Error('[CHANNEL_NOT_ALLOWED]'));
        }))
        .mockResolvedValue(latest);
      installElectronApi({ invoke });
      const view = renderHook((ids: string[]) => useRemoteHostProjectOrders(ids), { initialProps: ['host'] });
      await waitFor(() => expect(view.result.current.orders.get('host')).toMatchObject(original));
      const pending = view.result.current.apply('host', {
        projectOrder: 'custom', manualProjectOrder: ['device:host:/b', 'device:host:/a'],
      });
      view.rerender(['local']);
      await act(async () => {
        finish();
        await pending;
      });
      view.rerender(['host']);
      await act(async () => {});
      expect(view.result.current.orders.get('host')).toMatchObject(latest);
      expect(invoke).toHaveBeenCalledTimes(3);
    });

    it('does not join a read started before the last sidebar subscriber left', async () => {
      let finish!: (snapshot: typeof initial) => void;
      const invoke = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
        .mockResolvedValue(reordered);
      installElectronApi({ invoke });
      const first = renderHook(() => useRemoteHostProjectOrders(['host']));
      first.unmount();
      const next = renderHook(() => useRemoteHostProjectOrders(['host']));
      await act(async () => { finish(initial); });
      expect(next.result.current.orders.get('host')).toMatchObject(reordered);
      const menu = renderHook(() => useRemoteHostProjectOrders(['host']));
      expect(menu.result.current.orders.get('host')).toMatchObject(reordered);
      await act(async () => {});
      expect(invoke).toHaveBeenCalledTimes(2);
    });

    it('keeps sharing the read and snapshot while the sidebar remains mounted', async () => {
      const invoke = vi.fn().mockResolvedValue(initial);
      installElectronApi({ invoke });
      const sidebar = renderHook(() => useRemoteHostProjectOrders(['host']));
      const menu = renderHook(() => useRemoteHostProjectOrders(['host']));
      await waitFor(() => expect(sidebar.result.current.orders.get('host')).toMatchObject(initial));
      menu.unmount();
      const reopened = renderHook(() => useRemoteHostProjectOrders(['host']));
      expect(reopened.result.current.orders.get('host')).toMatchObject(initial);
      await act(async () => {});
      expect(invoke).toHaveBeenCalledTimes(1);
    });
  });

  it('useRemoteHostProjectOrders clears in-flight reads on peer reset and fences stale cache writes', async () => {
    let resolveStale!: (value: unknown) => void;
    let resolveFresh!: (value: unknown) => void;
    const invoke = vi
      .fn()
      .mockImplementationOnce(() => new Promise((res) => { resolveStale = res; }))
      .mockImplementationOnce(() => new Promise((res) => { resolveFresh = res; }));
    let onPeerReset: ((event: { deviceId: string }) => void) | null = null;
    let onStatusChanged: ((event: { status: string }) => void) | null = null;
    installElectronApi({
      invoke,
      onRemotePush: () => () => {},
      onPeerLinkReset: (cb: (event: { deviceId: string }) => void) => {
        onPeerReset = cb;
        return () => {
          onPeerReset = null;
        };
      },
      onPeerLinkReopened: () => () => {},
      onStatusChanged: (cb: (event: { status: string }) => void) => {
        onStatusChanged = cb;
        return () => {
          onStatusChanged = null;
        };
      },
    });

    const first = renderHook(() => useRemoteHostProjectOrders(['dev-studio']));
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([, ch]) => ch === SIDEBAR_GET_PROJECT_ORDER_CHANNEL),
      ).toHaveLength(1),
    );

    act(() => {
      onPeerReset?.({ deviceId: 'dev-studio' });
    });
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([, ch]) => ch === SIDEBAR_GET_PROJECT_ORDER_CHANNEL),
      ).toHaveLength(2),
    );

    await act(async () => {
      resolveFresh({
        authoritative: true,
        available: true,
        manualProjectOrder: ['local:/proj-fresh'],
        projectOrder: 'custom',
      });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(first.result.current.orders.get('dev-studio')?.manualProjectOrder).toEqual(['local:/proj-fresh']),
    );

    await act(async () => {
      resolveStale({
        authoritative: true,
        available: true,
        manualProjectOrder: ['local:/proj-stale'],
        projectOrder: 'custom',
      });
      await Promise.resolve();
    });
    expect(first.result.current.orders.get('dev-studio')?.manualProjectOrder).toEqual(['local:/proj-fresh']);

    const second = renderHook(() => useRemoteHostProjectOrders(['dev-studio']));
    expect(second.result.current.orders.get('dev-studio')?.manualProjectOrder).toEqual(['local:/proj-fresh']);
    expect(
      invoke.mock.calls.filter(([, ch]) => ch === SIDEBAR_GET_PROJECT_ORDER_CHANNEL),
    ).toHaveLength(2);

    let resolvePreDisconnect!: (value: unknown) => void;
    invoke
      .mockImplementationOnce(() => new Promise((res) => { resolvePreDisconnect = res; }))
      .mockResolvedValueOnce({
        authoritative: true,
        available: true,
        manualProjectOrder: ['local:/proj-post-disconnect'],
        projectOrder: 'custom',
      });
    act(() => {
      onPeerReset?.({ deviceId: 'dev-studio' });
    });
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([, ch]) => ch === SIDEBAR_GET_PROJECT_ORDER_CHANNEL),
      ).toHaveLength(3),
    );
    act(() => {
      onStatusChanged?.({ status: 'offline' });
    });
    first.unmount();
    second.unmount();
    await act(async () => {
      resolvePreDisconnect({
        authoritative: true,
        available: true,
        manualProjectOrder: ['local:/proj-pre-disconnect'],
        projectOrder: 'custom',
      });
      await Promise.resolve();
    });

    const third = renderHook(() => useRemoteHostProjectOrders(['dev-studio']));
    await waitFor(() =>
      expect(third.result.current.orders.get('dev-studio')?.manualProjectOrder).toEqual(['local:/proj-post-disconnect']),
    );
    expect(
      invoke.mock.calls.filter(([, ch]) => ch === SIDEBAR_GET_PROJECT_ORDER_CHANNEL),
    ).toHaveLength(4);
    third.unmount();
  });
});
