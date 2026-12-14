// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => {
  const provider = (id: string, name: string, modelId: string, modelName: string) => ({
    id,
    name,
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'oauth' },
    routing: { 'claude-code': {} },
    connected: true,
    models: {
      'claude-code': [{
        id: modelId,
        name: modelName,
        group: 'anthropic',
        sortOrder: 1,
        contextWindow: 200000,
        efforts: ['low', 'medium'],
        defaultEffort: 'medium',
      }],
    },
  });
  return {
    localProviders: [provider('task-provider', 'Task computer provider', 'local-model', 'Local model')],
    cloudProviders: [provider('cloud-provider', 'Cloud provider', 'cloud-model', 'Cloud model')],
    favoritesErrorCode: null as string | null,
    cloudOnline: false,
    invoke: vi.fn(),
  };
});

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      const translations: Record<string, string> = {
        'newChat.modelSelector.remoteLoading': '正在读取远程设备上的模型…',
        'newChat.modelSelector.remoteLoadFailed': '无法读取远程设备上的模型。请检查连接后重试。',
        'newChat.modelSelector.retryRemoteModels': '重新读取模型',
        'newChat.modelSelector.modelListAria': '模型列表',
        'newChat.modelSelector.search.placeholderAll': '搜索模型…',
        'newChat.modelSelector.search.noResults': '无匹配模型',
        'newChat.modelSelector.unified.railAll': '全部',
        'newChat.modelSelector.unified.railFavorites': '收藏',
        'newChat.modelSelector.unified.railSameEngine': `仅 ${options?.agent ?? ''}`,
        'newChat.modelSelector.unified.favoritesGroup': '收藏',
        'newChat.modelSelector.unified.favoritesSyncFailedUnreachable': '收藏暂不可达',
        'newChat.modelSelector.unified.favoritesSyncFailed': '收藏同步失败',
        'settings.providers.anthropic.title': 'Anthropic',
        'effortLevels.medium': '中',
        'effortLevels.low': '低',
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
vi.mock('@/hooks/useDevicesProviders', () => ({
  useDevicesProviders: () => new Map(),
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

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { ModelSelector, type RemoteAgentRelocation } from '@/components/new-chat/ModelSelector';
import { evictDeviceCapabilities } from '@/hooks/useAgentCapabilities';
import { evictDeviceProviders } from '@/hooks/useDeviceProviders';
import { refreshRemoteCatalogSnapshot } from '@/lib/remoteCatalogSnapshot';
import { makerApiForDevice } from '@/lib/makerTransport';
import { MODEL_FAVORITES_GET } from '@cindy/device-link';
import {
  MODEL_DISPLAY_NAME_STORAGE_PREFIX,
  flushModelDisplayNameCache,
  readCachedModelDisplayName,
  setModelDisplayNameCacheOwner,
} from '@/state/modelDisplayNameCache';

const remoteError = () => new Error('[DEVICE_LINK_TIMEOUT] remote device did not respond');
const capabilities = (modelId: string, modelName: string) => ({
  availableModels: [{
    id: modelId,
    displayName: modelName,
    contextWindow: 200000,
    efforts: ['low', 'medium'],
    defaultEffort: 'medium',
  }],
  hasFastMode: false,
  effortLevels: [{ id: 'low', displayName: 'Low' }, { id: 'medium', displayName: 'Medium' }],
  permissionModes: [],
  supportsSessionAgentSwitch: true,
  supportsSessionAgentSwitchCas: true,
});

function renderRemoteAgentPicker(onRelocate: (selection: RemoteAgentRelocation) => Promise<boolean>) {
  return render(
    <ModelSelector purpose="chat"
      modelId="cloud-model"
      effort="medium"
      vendorKey="cc"
      currentProviderId="cloud-provider"
      onModelChange={vi.fn()}
      onEffortChange={vi.fn()}
      onProviderChange={vi.fn()}
      remoteAgent={{
        devices: [{ deviceId: 'cloud-device', name: 'Cloud computer' }],
        selectedDeviceId: 'cloud-device',
        homeDeviceId: 'task-device',
        onRelocate,
      }}
    />,
  );
}

function renderRemoteDevicePicker(deviceId = 'cloud-device', providerId = 'cloud-provider') {
  return render(
    <ModelSelector purpose="chat" remoteAgent={undefined}
      modelId="cloud-model"
      effort="medium"
      vendorKey="cc"
      deviceId={deviceId}
      currentProviderId={providerId}
      onModelChange={vi.fn()}
      onEffortChange={vi.fn()}
      onProviderChange={vi.fn()}
    />,
  );
}

async function openPicker() {
  fireEvent.click(screen.getByRole('button'));
  await screen.findByRole('listbox');
}

beforeEach(() => {
  fixtures.cloudOnline = false;
  fixtures.favoritesErrorCode = null;
  fixtures.invoke.mockReset().mockImplementation(async (deviceId: string, channel: string) => {
    if (channel === 'maker:get-capabilities') {
      if (deviceId === 'cloud-device' && !fixtures.cloudOnline) throw remoteError();
      return deviceId === 'cloud-device'
        ? capabilities('cloud-model', 'Cloud model')
        : capabilities('local-model', 'Local model');
    }
    if (channel === 'maker:provider:list') {
      if (deviceId === 'cloud-device' && !fixtures.cloudOnline) throw remoteError();
      return { providers: deviceId === 'cloud-device' ? fixtures.cloudProviders : fixtures.localProviders };
    }
    if (channel === MODEL_FAVORITES_GET) {
      if (fixtures.favoritesErrorCode) {
        throw new Error(`[${fixtures.favoritesErrorCode}] favorite list failed`);
      }
      return [];
    }
    if (channel === 'maker:switch-session-agent') return { switched: true };
    return null;
  });
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        invoke: fixtures.invoke,
        onRemotePush: () => vi.fn(),
        onStatusChanged: () => vi.fn(),
        onPeerLinkReset: () => vi.fn(),
        onResponsivenessChanged: () => vi.fn(),
      },
    },
  });
  for (const deviceId of ['cloud-device', 'task-device']) {
    evictDeviceCapabilities(deviceId);
    evictDeviceProviders(deviceId);
  }
});

afterEach(() => {
  setModelDisplayNameCacheOwner(null);
  window.localStorage.clear();
  remoteProjectsStore.removeDevice('cloud-device');
  for (const deviceId of ['cloud-device', 'task-device']) {
    evictDeviceCapabilities(deviceId);
    evictDeviceProviders(deviceId);
  }
});

describe('Agent 所在电脑离线时的真实模型面板(协同任务与普通任务同一套)', () => {
  it('不把远端能力目录的回退名写到未提供该模型的显式来源', async () => {
    setModelDisplayNameCacheOwner('owner-1');
    fixtures.cloudOnline = true;
    const defaultInvoke = fixtures.invoke.getMockImplementation()!;
    fixtures.invoke.mockImplementation(async (deviceId: string, channel: string) =>
      deviceId === 'cloud-device' && channel === 'maker:provider:list'
        ? { providers: [...fixtures.localProviders, ...fixtures.cloudProviders] }
        : defaultInvoke(deviceId, channel),
    );

    renderRemoteDevicePicker('cloud-device', 'task-provider');
    await waitFor(() => expect(screen.getByRole('button').textContent).toContain('Cloud model'));
    await flushModelDisplayNameCache();
    expect(readCachedModelDisplayName({
      deviceId: 'cloud-device', providerId: 'task-provider', agentKind: 'claude-code', modelId: 'cloud-model',
    })).toBeUndefined();
  });

  it('云端目录超时后显示错误与重试；点本机供应商格选本机模型，切换 IPC 带 agentDeviceId=null', async () => {
    const relocate = vi.fn(async (selection) => {
      await makerApiForDevice('task-device').switchSessionAgent(
        'session-1',
        selection.agent,
        selection.modelId,
        selection.providerId,
        selection.effort,
        selection.fast,
        { agentDeviceId: selection.agentDevice?.deviceId ?? null },
      );
      return true;
    });
    renderRemoteAgentPicker(relocate);
    await openPicker();

    expect((await screen.findByRole('alert')).textContent).toContain('无法读取远程设备上的模型');
    expect(screen.getByRole('button', { name: '重新读取模型' })).toBeTruthy();

    fixtures.invoke.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '重新读取模型' }));
    await waitFor(() =>
      expect(fixtures.invoke).toHaveBeenCalledWith(
        'cloud-device',
        'maker:provider:list',
        expect.any(Array),
      ),
    );

    const taskProviderCell = await screen.findByRole('button', { name: 'Task computer provider' });
    expect(taskProviderCell.getAttribute('data-rail-item')).toBe('provider:task-provider');
    fireEvent.click(taskProviderCell);
    const localModel = await within(screen.getByRole('listbox')).findByText('Local model');
    fireEvent.click(localModel.closest('[data-unified-anchor]') as HTMLElement);

    await waitFor(() => expect(relocate).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'task-provider',
      modelId: 'local-model',
      agent: 'claude-code',
      agentDevice: null,
    })));
    expect(fixtures.invoke).toHaveBeenCalledWith('task-device', 'maker:switch-session-agent', [
      'session-1',
      'claude-code',
      'local-model',
      'task-provider',
      'medium',
      false,
      { agentDeviceId: null },
    ]);
  });

  it.each([
    ['DEVICE_LINK_TIMEOUT', '收藏暂不可达'],
    ['DEVICE_LINK_CHANNEL_NOT_ALLOWED', '收藏同步失败'],
  ])('收藏读取错误 %s 映射为对应用户文案', async (errorCode, expectedText) => {
    fixtures.cloudOnline = true;
    fixtures.favoritesErrorCode = errorCode;
    renderRemoteDevicePicker();
    await openPicker();

    expect((await screen.findByRole('status')).textContent).toContain(expectedText);
  });

  it('旧被控端只提供能力目录时仍可选用远程模型', async () => {
    fixtures.cloudOnline = true;
    const invoke = fixtures.invoke.getMockImplementation()!;
    fixtures.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (deviceId === 'cloud-device' && channel === 'maker:provider:list') {
        throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] provider:list is unsupported');
      }
      return invoke(deviceId, channel);
    });
    const onModelChange = vi.fn();
    render(
      <ModelSelector purpose="chat" remoteAgent={undefined}
        modelId=""
        effort="medium"
        vendorKey="cc"
        deviceId="cloud-device"
        onModelChange={onModelChange}
        onEffortChange={vi.fn()}
      />,
    );

    await openPicker();
    const option = await within(screen.getByRole('listbox')).findByRole('option', { name: /Cloud model/ });
    expect(option.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(option);
    expect(onModelChange).toHaveBeenCalledExactlyOnceWith('cloud-model');
  });

  it('远程电脑短暂断链或后台重同步时保留已缓存模型并保持可选，重连后静默更新', async () => {
    fixtures.cloudOnline = true;
    const onModelChange = vi.fn();
    const first = render(
      <ModelSelector purpose="chat" remoteAgent={undefined}
        modelId="cloud-model"
        effort="medium"
        vendorKey="cc"
        deviceId="cloud-device"
        currentProviderId="cloud-provider"
        onModelChange={onModelChange}
        onEffortChange={vi.fn()}
        onProviderChange={vi.fn()}
      />,
    );
    await openPicker();
    expect(await within(screen.getByRole('listbox')).findByText('Cloud model')).toBeTruthy();

    fixtures.cloudOnline = false;
    fixtures.favoritesErrorCode = 'DEVICE_LINK_TIMEOUT';
    remoteProjectsStore.setDeviceSessions('cloud-device', 'Cloud computer', []);
    remoteProjectsStore.markDeviceDisconnected('cloud-device');
    fixtures.invoke.mockClear();
    act(() => {
      evictDeviceCapabilities('cloud-device', { retainDisplaySnapshot: true, keepIdle: true });
      evictDeviceProviders('cloud-device', { retainDisplaySnapshot: true, keepIdle: true });
    });
    expect(within(screen.getByRole('listbox')).getByText('Cloud model')).toBeTruthy();
    expect(screen.queryByText('正在读取远程设备上的模型…')).toBeNull();
    first.unmount();

    const reopened = render(
      <ModelSelector purpose="chat" remoteAgent={undefined}
        modelId="cloud-model"
        effort="medium"
        vendorKey="cc"
        deviceId="cloud-device"
        currentProviderId="cloud-provider"
        onModelChange={onModelChange}
        onEffortChange={vi.fn()}
        onProviderChange={vi.fn()}
      />,
    );
    await openPicker();
    expect((await screen.findByRole('status')).textContent).toContain('收藏暂不可达');
    const cachedRow = await within(screen.getByRole('listbox')).findByText('Cloud model');
    expect(screen.queryByText('正在读取远程设备上的模型…')).toBeNull();
    const anchor = cachedRow.closest('[data-unified-anchor]') as HTMLElement;
    expect(anchor.getAttribute('aria-disabled')).not.toBe('true');
    expect(fixtures.invoke.mock.calls.filter(([, channel]) =>
      channel === 'maker:provider:list' || channel === 'maker:get-capabilities',
    )).toEqual([]);

    fixtures.cloudOnline = true;
    fixtures.favoritesErrorCode = null;
    remoteProjectsStore.setDeviceSessions('cloud-device', 'Cloud computer', []);
    let releaseRefresh!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const prevImpl = fixtures.invoke.getMockImplementation()!;
    fixtures.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (deviceId === 'cloud-device' && (channel === 'maker:provider:list' || channel === 'maker:get-capabilities')) {
        await gate;
        return channel === 'maker:provider:list'
          ? {
              providers: [{
                ...fixtures.cloudProviders[0],
                models: {
                  'claude-code': [{
                    ...fixtures.cloudProviders[0].models['claude-code']![0],
                    id: 'cloud-model-v2',
                    name: 'Cloud model v2',
                  }],
                },
              }],
            }
          : capabilities('cloud-model-v2', 'Cloud model v2');
      }
      return prevImpl(deviceId, channel);
    });
    let refreshDone!: Promise<void>;
    act(() => { refreshDone = refreshRemoteCatalogSnapshot('cloud-device'); });
    expect(within(screen.getByRole('listbox')).getByText('Cloud model')).toBeTruthy();
    expect(screen.queryByText('正在读取远程设备上的模型…')).toBeNull();

    releaseRefresh();
    await act(async () => { await refreshDone; });
    expect(await within(screen.getByRole('listbox')).findByText('Cloud model v2')).toBeTruthy();

    fixtures.invoke.mockImplementation(prevImpl);
    act(() => {
      evictDeviceCapabilities('cloud-device');
      evictDeviceProviders('cloud-device');
    });
    expect(within(screen.getByRole('listbox')).queryByText('Cloud model v2')).toBeNull();
    reopened.unmount();
  });

  it('冷启动时远程目录未返回先显示缓存的可读名；读取失败、换来源、换账号不借用', async () => {
    setModelDisplayNameCacheOwner('owner-1');
    fixtures.cloudOnline = true;
    const online = renderRemoteDevicePicker();
    await waitFor(() => expect(screen.getByRole('button').textContent).toContain('Cloud model'));
    online.unmount();
    await flushModelDisplayNameCache();
    expect(window.localStorage.getItem(MODEL_DISPLAY_NAME_STORAGE_PREFIX + 'owner-1')).toContain('Cloud model');

    evictDeviceCapabilities('cloud-device');
    evictDeviceProviders('cloud-device');
    const prevImpl = fixtures.invoke.getMockImplementation()!;
    fixtures.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (deviceId === 'cloud-device' && (channel === 'maker:provider:list' || channel === 'maker:get-capabilities')) {
        return new Promise(() => {});
      }
      return prevImpl(deviceId, channel);
    });
    const pending = renderRemoteDevicePicker();
    expect(screen.getByRole('button').textContent).toContain('Cloud model');
    expect(screen.queryByText('正在读取远程设备上的模型…')).toBeNull();
    pending.unmount();

    const otherSource = render(
      <ModelSelector purpose="chat" remoteAgent={undefined}
        modelId="cloud-model"
        effort="medium"
        vendorKey="cc"
        deviceId="cloud-device"
        currentProviderId="another-provider"
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        onProviderChange={vi.fn()}
      />,
    );
    expect(screen.getByRole('button').textContent).toContain('正在读取远程设备上的模型…');
    otherSource.unmount();
    const otherDevice = renderRemoteDevicePicker('other-device');
    expect(screen.getByRole('button').textContent).not.toContain('Cloud model');
    otherDevice.unmount();

    evictDeviceCapabilities('cloud-device');
    evictDeviceProviders('cloud-device');
    fixtures.cloudOnline = false;
    fixtures.invoke.mockImplementation(prevImpl);
    const failed = renderRemoteDevicePicker();
    await waitFor(() =>
      expect(screen.getByRole('button').textContent).toContain('newChat.modelSelector.remoteLoadFailedShort'));
    expect(screen.getByRole('button').textContent).not.toContain('Cloud model');
    failed.unmount();

    evictDeviceCapabilities('cloud-device');
    evictDeviceProviders('cloud-device');
    fixtures.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (deviceId === 'cloud-device' && (channel === 'maker:provider:list' || channel === 'maker:get-capabilities')) {
        return new Promise(() => {});
      }
      return prevImpl(deviceId, channel);
    });
    setModelDisplayNameCacheOwner('owner-2');
    await flushModelDisplayNameCache();
    expect(window.localStorage.getItem(MODEL_DISPLAY_NAME_STORAGE_PREFIX + 'owner-1')).toBeNull();
    const switched = renderRemoteDevicePicker();
    expect(screen.getByRole('button').textContent).toContain('正在读取远程设备上的模型…');
    switched.unmount();

    evictDeviceCapabilities('cloud-device');
    evictDeviceProviders('cloud-device');
    fixtures.cloudOnline = true;
    fixtures.invoke.mockImplementation(prevImpl);
    const element = () => (
      <ModelSelector purpose="chat" remoteAgent={undefined}
        modelId="cloud-model"
        effort="medium"
        vendorKey="cc"
        deviceId="cloud-device"
        currentProviderId="cloud-provider"
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        onProviderChange={vi.fn()}
      />
    );
    const mounted = render(element());
    await waitFor(() => expect(screen.getByRole('button').textContent).toContain('Cloud model'));
    setModelDisplayNameCacheOwner('owner-3');
    mounted.rerender(element());
    await flushModelDisplayNameCache();
    expect(window.localStorage.getItem(MODEL_DISPLAY_NAME_STORAGE_PREFIX + 'owner-3')).toBeNull();
  });

  it('suppresses remoteLoadFailedShort on auto-switch merged supplier routes while keeping it when autoSwitch is off', async () => {
    evictDeviceCapabilities('cloud-device');
    evictDeviceProviders('cloud-device');
    fixtures.cloudOnline = false;
    fixtures.localProviders = [{
      id: 'local-anthropic',
      name: 'Local Anthropic',
      source: 'builtin',
      agents: ['claude-code'],
      auth: { method: 'oauth' },
      routing: { 'claude-code': {} },
      connected: true,
      models: {
        'claude-code': [{
          id: 'cloud-model',
          name: 'Cloud model',
          group: 'anthropic',
          sortOrder: 1,
          contextWindow: 200000,
          efforts: ['low', 'medium'],
          defaultEffort: 'medium',
        }],
      },
    }];

    const routeConfig = {
      routes: [{
        id: 'src:anthropic-cloud',
        name: 'Cloud model',
        parent: { id: 'auto:anthropic', name: 'Anthropic' },
        strategy: 'order' as const,
        candidates: [],
      }],
    };
    const renderManaged = (autoSwitch: boolean) => render(
      <ModelSelector
        purpose="chat"
        remoteAgent={undefined}
        actualRoute
        modelId="cloud-model"
        effort="medium"
        vendorKey="cc"
        deviceId="cloud-device"
        currentProviderId="cloud-provider"
        modelGroups={{
          config: routeConfig,
          active: { type: 'route', id: 'src:anthropic-cloud' },
          managedMeta: {
            selection: { type: 'route', id: 'src:anthropic-cloud' },
            routeName: 'Anthropic',
            parentId: 'auto:anthropic',
            parentName: 'Anthropic',
            isSourceRoute: true,
            autoSwitch,
          },
          onSelect: vi.fn(),
        }}
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        onProviderChange={vi.fn()}
      />,
    );

    const managed = renderManaged(true);
    await waitFor(() => expect(fixtures.invoke).toHaveBeenCalled());
    expect(screen.getByRole('button').textContent).toContain('Cloud model');
    expect(screen.getByRole('button').textContent).not.toContain('newChat.modelSelector.remoteLoadFailedShort');
    managed.unmount();

    const fixed = renderManaged(false);
    await waitFor(() =>
      expect(screen.getByRole('button').textContent).toContain('newChat.modelSelector.remoteLoadFailedShort'));
    fixed.unmount();

    setModelDisplayNameCacheOwner('managed-route-owner');
    fixtures.cloudOnline = true;
    remoteProjectsStore.setDeviceSessions('cloud-device', 'Cloud computer', []);
    evictDeviceCapabilities('cloud-device');
    evictDeviceProviders('cloud-device');
    const online = renderManaged(true);
    const nameKey = { deviceId: 'cloud-device', providerId: 'cloud-provider', agentKind: 'claude-code' as const, modelId: 'cloud-model' };
    await waitFor(() => expect(readCachedModelDisplayName(nameKey)).toBe('Cloud model'));

    const priorInvoke = fixtures.invoke.getMockImplementation()!;
    fixtures.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (deviceId === 'cloud-device' && channel === 'maker:get-capabilities') {
        return capabilities('replacement-model', 'Replacement model');
      }
      if (deviceId === 'cloud-device' && channel === 'maker:provider:list') return { providers: [] };
      return priorInvoke(deviceId, channel);
    });
    await act(async () => { await refreshRemoteCatalogSnapshot('cloud-device'); });
    expect(screen.getByRole('button').textContent).toContain('newChat.modelSelector.trigger.unresolved');
    online.unmount();

    expect(readCachedModelDisplayName(nameKey)).toBe('Cloud model');
    renderManaged(true);
    expect(screen.getByRole('button').textContent).toContain('newChat.modelSelector.trigger.unresolved');
  });
});
