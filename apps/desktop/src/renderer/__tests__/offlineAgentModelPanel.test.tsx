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

  // Regression for PR #14296: the offline cases don't cover a reachable legacy host.
  // Unit: exercise the actual picker when only provider:list is unsupported and capabilities succeed.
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

  /**
   * 测试价值
   * - 生产入口与可观察结果：真实 ModelSelector + useDeviceProviders + useAgentCapabilities + refreshRemoteCatalogSnapshot；
   *   远程电脑瞬时断链或后台重新同步期间，面板和药丸保留上次读到的模型列表且保持可点选，重连后再静默换入新模型；
   *   明确撤权 / 硬驱逐仍立即清空。
   * - Bug／规则依据：2026-12-01 远程任务模型突然全部消失回归；docs/dev-rules/remote-and-mobile-adaptation.md。
   * - 现有覆盖缺口：既有测试只覆盖冷启动离线（无缓存）与刷新超时单测，未覆盖「已有缓存 → 断链/刷新 → 面板重开仍可读可点」。
   * - 最小失败输入：在线加载后触发 keepIdle 断链标旧或挂起 refreshRemoteCatalogSnapshot，再重开选择器。
   * - tier：unit（jsdom，真实组件与缓存链路，仅 deviceLink IPC 受控）。
   */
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

    // 1. 瞬时断链（keepIdle 标旧）且对端暂时不可达、收藏同步报不可达：模型仍留在列表且可点选，不退回空白加载态。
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

    // 重新挂载 / 重开选择器（离线状态下）仍立刻用有界展示快照渲染且允许点击，不白屏也不锁死。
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

    // 2. 对端恢复并推送目录变化，在刷新挂起期间旧模型依然保留；刷新落定后静默换入新模型。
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

    // 3. 明确硬驱逐（撤权 / 关闭被控 / 切号）仍立刻清空展示快照。
    fixtures.invoke.mockImplementation(prevImpl);
    act(() => {
      evictDeviceCapabilities('cloud-device');
      evictDeviceProviders('cloud-device');
    });
    expect(within(screen.getByRole('listbox')).queryByText('Cloud model v2')).toBeNull();
    reopened.unmount();
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：真实 ModelSelector + useDeviceProviders + useAgentCapabilities + modelDisplayNameCache；
   *   远程目录还没返回的首帧 trigger 直接显示上次目录查到的可读名，不闪「正在读取」或原始模型 ID；
   *   目录读取失败时仍显示失败态（不被缓存名掩盖），显式换来源、换账号都不借用旧名字。
   * - Bug／规则依据：对标 xdanger/cindy#141 首帧露 slug；ModelSelector 失败态不可被名称回退掩盖（Codex review #9369）。
   * - 现有覆盖缺口：既有用例只覆盖进程内快照（retainDisplaySnapshot），没有跨重启（快照已清空）的首帧展示名。
   * - 最小失败输入：在线读到 Cloud model 后清空进程内目录，再在目录挂起 / 失败 / 换供应商 / 换账号时重新挂载。
   * - tier：unit（jsdom，真实组件与缓存链路，仅 deviceLink IPC 受控）。
   */
  it('冷启动时远程目录未返回先显示缓存的可读名；读取失败、换来源、换账号不借用', async () => {
    setModelDisplayNameCacheOwner('owner-1');
    fixtures.cloudOnline = true;
    const online = renderRemoteDevicePicker();
    await waitFor(() => expect(screen.getByRole('button').textContent).toContain('Cloud model'));
    online.unmount();
    await flushModelDisplayNameCache();
    expect(window.localStorage.getItem(MODEL_DISPLAY_NAME_STORAGE_PREFIX + 'owner-1')).toContain('Cloud model');

    // 模拟重启：进程内目录快照全部清空，远程目录迟迟不返回。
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

    // 显式换了来源 / 换了电脑：同一模型 ID 不借别的供应商或别的电脑的名字。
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

    // 读取失败：显示失败态与重试，而不是缓存名。
    evictDeviceCapabilities('cloud-device');
    evictDeviceProviders('cloud-device');
    fixtures.cloudOnline = false;
    fixtures.invoke.mockImplementation(prevImpl);
    const failed = renderRemoteDevicePicker();
    await waitFor(() =>
      expect(screen.getByRole('button').textContent).toContain('newChat.modelSelector.remoteLoadFailedShort'));
    expect(screen.getByRole('button').textContent).not.toContain('Cloud model');
    failed.unmount();

    // 换账号：上一账号的名字清掉，新账号首帧不借用。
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

    // 仍挂着的选择器在换账号后重渲染:旧账号目录读到的名字不能写进新账号。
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

  // 测试价值
  // - 生产入口与可观察结果：真实 <ModelSelector> 按钮；已建任务受合并供应商路由（isSourceRoute=true）
  //   自动换源托管时，即使当前落点电脑离线、远程目录读取失败，按钮仍保留模型名称而非「模型读取失败」；
  //   关闭自动换源（autoSwitch=false）时则继续如实展示「模型读取失败」。
  // - Bug／规则依据：2026-12-06 合并供应商路由不走 shownModelGroupRow，落点离线直接退回 remoteLoadFailedShort。
  // - 现有覆盖缺口：既有离线按钮用例未传入 modelGroups.managedMeta（isSourceRoute + autoSwitch）。
  // - 最小失败输入：actualRoute=true、deviceId='cloud-device' 离线、managedMeta={isSourceRoute:true, autoSwitch:true|false}。
  // - tier：unit。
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
