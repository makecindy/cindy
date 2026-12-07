// @vitest-environment jsdom
/**
 * 远程控制的被控电脑上的任务也能选到第三台电脑的远程供应商(2026-10-09 用户反馈:A 远控 B 的
 * 任务时选不到 C 的远程供应商,而手机远控 B 能选到)。
 *
 * 场景:同账号 A(本机,控制端)、B(被控电脑,任务在这台)、C(开了「允许被远程调用」的电脑)。
 * 锁住模型面板的几件事:
 *   1. 任务所在电脑那一格列 B 的目录(照远程控制列全部供应商),不拿 A 本机的目录顶替;
 *   2. 其他电脑一段列 C 开放了远程调用的供应商,没开放的不列;
 *   3. 点 C 的格浏览 C 的目录,选中那里的模型 = 带着 C 换 Agent 位置;
 *   4. 不传 homeDeviceId 的本机任务照旧用本机目录。
 */
import type { ModelSelectorContentBaseProps } from '../components/new-chat/ModelSelector';
import type { Effort } from '@/lib/userPreferences.types';
import {
  modelGroupsConfigForRemote,
  modelGroupsConfigFromRemote,
  type ModelGroupsConfig,
} from '../../shared/modelGroups';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The shared-quota rail observes auth; this component fixture has no auth host.
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null, useOptionalAuthDeviceId: () => null }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      const table: Record<string, string> = {
        'newChat.modelSelector.modelListAria': '模型列表',
        'newChat.modelSelector.search.placeholderAll': '搜索模型…',
        'newChat.modelSelector.unified.favoritesGroup': '收藏',
        'newChat.modelSelector.unified.customize': '自定义',
        'newChat.modelSelector.unified.railAll': '全部',
        'newChat.modelSelector.unified.railRemoteProvider': `${options?.provider ?? ''} · ${options?.device ?? ''}`,
        'modelGroups.picker.mergedLabel': `${options?.name ?? ''} · 路由（${options?.count ?? ''} 个来源）`,
        'effortLevels.low': '低',
        'effortLevels.medium': '中',
        'effortLevels.high': '高',
      };
      return table[key] ?? options?.defaultValue ?? key;
    },
  }),
}));

vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: vi.fn() }));

vi.mock('@/hooks/useAgentCapabilities', () => ({
  evictDeviceCapabilities: vi.fn(),
  prefetchDeviceCapabilities: vi.fn(async () => {}),
  useAgentCapabilities: (agent: string) => ({
    capabilities: { hasFastMode: agent === 'codex', effortLevels: [], availableModels: [] },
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

const catalogs = vi.hoisted(() => {
  const provider = (
    id: string,
    name: string,
    models: readonly (readonly [string, string])[],
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    name,
    source: 'user',
    agents: ['claude-code'],
    auth: { method: 'api-key' },
    routing: { 'claude-code': {} },
    connected: true,
    models: {
      'claude-code': models.map(([modelId, modelName]) => ({
        id: modelId,
        name: modelName,
        contextWindow: 200000,
        efforts: ['low', 'high'],
        defaultEffort: 'high',
      })),
    },
    ...extra,
  });
  return {
    /** 读不到目录的电脑(离线)。 */
    offline: new Set<string>(),
    /** A:本机(控制端)自己的目录。 */
    local: [provider('a-local', 'A Local', [['a-model', 'A Model']])] as unknown[],
    byDevice: {
      // B:被控电脑。远程控制照常看到全部供应商,有没有开放远程调用都列。
      'device-b': [
        provider('b-main', 'B Main', [['b-model', 'B Model']]),
        provider('b-closed', 'B Closed', [['b-closed-model', 'B Closed Model']], {
          remoteInvocationEnabled: false,
        }),
      ],
      // C:开了「允许被远程调用」的电脑,只有一个供应商开放。
      'device-c': [
        provider('c-open', 'C Open', [['c-model', 'C Model']], { remoteInvocationEnabled: true }),
        provider('c-closed', 'C Closed', [['c-hidden-model', 'C Hidden Model']], {
          remoteInvocationEnabled: false,
        }),
      ],
      // 分享来的供应商:控制端经自己的分享通道读到的目录(分享者已收窄到被分享的供应商)。
      'share:abc': [
        provider('s-shared', 'S Shared', [['s-model', 'S Model']], { remoteInvocationEnabled: true }),
      ],
      'memory-device': [provider('memory-provider', 'Remembered', [], {
        remoteInvocationEnabled: true,
        agents: ['codex'],
        routing: { codex: {} },
        models: { codex: [{
          id: 'memory-model', name: 'Remembered Model', contextWindow: 200000,
          efforts: ['low', 'high'], defaultEffort: 'high', supportsFastMode: true,
        }] },
      })],
    } as Record<string, unknown[]>,
  };
});

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: catalogs.local, providerOrder: [] }),
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  evictDeviceProviders: vi.fn(),
  prefetchDeviceProviders: vi.fn(async (deviceId: string) =>
    catalogs.offline.has(deviceId) ? null : { providers: catalogs.byDevice[deviceId] ?? [] }),
  useDeviceProviders: (deviceId?: string) =>
    deviceId && catalogs.offline.has(deviceId)
      ? { providers: [], loading: false, error: 'DEVICE_LINK_UNREACHABLE', unsupported: false }
      : {
          providers: deviceId ? (catalogs.byDevice[deviceId] ?? []) : [],
          loading: false,
          error: null,
          unsupported: false,
        },
}));
vi.mock('@/hooks/useDevicesProviders', () => ({
  useDevicesProviders: (deviceIds: readonly string[]) =>
    new Map(
      deviceIds.map((deviceId) => [
        deviceId,
        catalogs.offline.has(deviceId)
          ? { providers: [], loading: false, error: 'DEVICE_LINK_UNREACHABLE' }
          : { providers: catalogs.byDevice[deviceId] ?? [], loading: false, error: null },
      ]),
    ),
}));
vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: () => true,
  useModelVisibilityVersion: () => 0,
}));
vi.mock('@/state/deviceLinkModelMirror', () => ({
  useDeviceLinkModelMirrorVersion: () => 0,
}));
vi.mock('@/hooks/useRemoteDeviceUsage', () => ({
  useRemoteCodexAccountUsage: () => null,
  useRemoteXaiSubscriptionUsage: () => null,
}));
vi.mock('@/hooks/useRemoteClaudeSubscriptionUsage', () => ({
  useRemoteClaudeSubscriptionUsage: () => null,
}));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: ({ leadAgentDeviceId }: { leadAgentDeviceId?: string | null }) => ({
    leadAgentDeviceId: leadAgentDeviceId ?? null,
    devices: [{ deviceId: 'memory-device', name: 'Remote' }],
  }),
}));

import { ModelSelector, ModelSelectorContent } from '@/components/new-chat/ModelSelector';
import { ModelRouteSelectorContent } from '@/components/new-chat/ModelRouteSelector';
import { prefetchDeviceCapabilities } from '@/hooks/useAgentCapabilities';
import { prefetchDeviceProviders } from '@/hooks/useDeviceProviders';
import {
  agentDeviceModelMemoryAccessors,
  __resetForTest as resetDeviceMemory,
} from '@/state/agentDeviceModelMemory';
import { __resetForTest as resetEnginePrefs } from '@/state/modelEnginePrefs';
import { __resetForTest as resetFavorites } from '@/state/modelFavorites';
import { __resetForTest as resetRecentModels, listRecentModels } from '@/state/recentModels';

const devices = [{ deviceId: 'device-c', name: 'Studio' }];

function renderControlledTaskPanel(
  remoteAgent: Partial<React.ComponentProps<typeof ModelSelectorContent>['remoteAgent']> = {},
  props: Partial<ModelSelectorContentBaseProps> = {},
) {
  const onRelocate = vi.fn(async () => true);
  const onProviderChange = vi.fn();
  render(
    React.createElement(ModelSelectorContent, { purpose: 'chat',
      modelId: 'b-model',
      effort: 'high',
      onModelChange: vi.fn(),
      onEffortChange: vi.fn(),
      currentProviderId: 'b-main',
      onProviderChange,
      actualRoute: true,
      vendorKey: 'cc',
      // 被控电脑上的任务:ChatInput 传的 deviceId 是模型目录所在电脑(此处 Agent 在 B)。
      deviceId: 'device-b',
      remoteAgent: {
        devices,
        selectedDeviceId: null,
        homeDeviceId: 'device-b',
        onRelocate,
        ...remoteAgent,
      },
      ...props,
    }),
  );
  return { onRelocate, onProviderChange };
}

const list = () => screen.getByRole('listbox');

beforeEach(() => {
  resetEnginePrefs();
  resetFavorites();
  resetDeviceMemory();
  resetRecentModels();
});

afterEach(() => {
  cleanup();
});

// #8010, unit/jsdom: B can use A and a share absent from A's received list.
// Previous cases only tested a third computer read directly by the controller.
it.each(['device-a', 'share:b-only'])('reads %s from B and preserves the selected execution location', async (source) => {
  const key = 'model-catalog:' + JSON.stringify(['device-b', source]);
  catalogs.byDevice[key] = catalogs.byDevice['device-c'];
  try {
    const { onRelocate } = renderControlledTaskPanel({
      devices: [{ deviceId: source, name: 'Source on B' }],
      selectedDeviceId: null,
      catalogHostDeviceId: 'device-b',
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'C Open · Source on B' })); });
    expect(within(list()).getByText('C Model')).toBeTruthy();
    expect(within(list()).queryByText('C Hidden Model')).toBeNull();
    await act(async () => {
      fireEvent.click(within(list()).getByText('C Model').closest('[data-unified-anchor]')!);
    });
    // Selecting this source must never normalize A to null (which would execute on B).
    expect(onRelocate).toHaveBeenCalledWith(expect.objectContaining({
      modelId: 'c-model', agentDevice: { deviceId: source, name: 'Source on B' },
    }));
    cleanup();
    // The closed trigger must resolve the same metadata, not report an unknown model.
    render(<ModelSelector purpose="chat" remoteAgent={undefined}
      modelId="c-model" effort="high" currentProviderId="c-open" vendorKey="cc"
      deviceId={key} onModelChange={vi.fn()} onEffortChange={vi.fn()}
    />);
    expect(screen.getByText('C Model')).toBeTruthy();
  } finally {
    delete catalogs.byDevice[key];
  }
});

// PR #6830 / Greptile r4359506145: existing panel cases inject remoteAgent directly,
// so they missed the route wrapper dropping remembered effort/Fast. Exercise the
// real wrapper and model selection callback (unit/jsdom), with an override that
// differs from the catalog, both while browsing and when reopening that source.
describe('统一入口保留远程模型偏好', () => {
  it.each([null, 'memory-device'])('当前来源为 %s 时选择远程模型沿用其偏好', async (agentDeviceId) => {
    const memory = agentDeviceModelMemoryAccessors('memory-device');
    memory.setEffort('codex', 'memory-provider', 'memory-model', 'low');
    memory.setFast('codex', 'memory-provider', 'memory-model', true);
    // A matching local provider/model must not borrow this device's memory.
    memory.setEffort('claude-code', 'a-local', 'a-model', 'low');
    const onUnifiedSelect = vi.fn(async () => true);
    render(<ModelRouteSelectorContent purpose="chat"
      agentDeviceId={agentDeviceId}
      vendorKey="codex" modelId="" effort="high" fastMode={false}
      onModelChange={vi.fn()} onEffortChange={vi.fn()}
      onUnifiedSelect={onUnifiedSelect}
    />);
    if (!agentDeviceId) {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Remembered · Remote' }));
      });
    }
    await act(async () => {
      fireEvent.click(within(list()).getByText('Remembered Model').closest('[data-unified-anchor]')!);
    });
    expect(onUnifiedSelect).toHaveBeenLastCalledWith(expect.objectContaining({
      modelId: 'memory-model', providerId: 'memory-provider', engine: 'codex',
      effort: 'low', fast: true, agentDevice: { deviceId: 'memory-device', name: 'Remote' },
    }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'A Local' }));
    });
    await act(async () => {
      fireEvent.click(within(list()).getByText('A Model').closest('[data-unified-anchor]')!);
    });
    expect(onUnifiedSelect).toHaveBeenLastCalledWith(expect.objectContaining({
      modelId: 'a-model', providerId: 'a-local', effort: 'high', fast: false,
    }));
  });
});

describe('被控电脑上的任务:模型面板列出第三台电脑的远程供应商', () => {
  it('任务所在电脑那一格列被控电脑的全部供应商,不拿本机目录顶替', () => {
    renderControlledTaskPanel();
    expect(screen.getByRole('button', { name: 'B Main' })).toBeTruthy();
    // 远程控制不按「允许被远程调用」裁剪被控电脑自己的目录。
    expect(screen.getByRole('button', { name: 'B Closed' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'A Local' })).toBeNull();
    expect(within(list()).getByText('B Model')).toBeTruthy();
    expect(within(list()).queryByText('A Model')).toBeNull();
  });

  it('其他电脑一段只列开放了远程调用的供应商', () => {
    renderControlledTaskPanel();
    const remote = screen.getByRole('button', { name: 'C Open · Studio' });
    expect(remote.querySelector('[data-remote-source-mark]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'C Closed · Studio' })).toBeNull();
  });

  it('任务仍用 B 本机模型、没有第三台电脑时，也能选择尚未用过的分享供应商', async () => {
    const shareDevice = { deviceId: 'share:abc', name: '来自 Magi 的分享' };
    const { onRelocate, onProviderChange } = renderControlledTaskPanel({ devices: [shareDevice] });
    expect(within(list()).getByText('B Model')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'S Shared · 来自 Magi 的分享' }));
    });
    expect(within(list()).queryByText('B Model')).toBeNull();
    await act(async () => {
      fireEvent.click(within(list()).getByText('S Model').closest('[data-unified-anchor]')!);
    });
    expect(onRelocate).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 's-shared', modelId: 's-model', agent: 'claude-code', agentDevice: shareDevice,
    }));
    expect(onProviderChange).not.toHaveBeenCalled();
  });

  it('浏览第三台电脑的目录,选中那里的模型 = 带着那台电脑换 Agent 位置', async () => {
    const { onRelocate, onProviderChange } = renderControlledTaskPanel();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'C Open · Studio' }));
    });
    expect(within(list()).getByText('C Model')).toBeTruthy();
    expect(within(list()).queryByText('C Hidden Model')).toBeNull();
    expect(within(list()).queryByText('B Model')).toBeNull();

    const row = within(list()).getByText('C Model').closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(row);
    });
    expect(onRelocate).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'c-open',
        modelId: 'c-model',
        agent: 'claude-code',
        agentDevice: { deviceId: 'device-c', name: 'Studio' },
      }),
    );
    // 不经同一台电脑内换模型的链路(那条会把 C 的模型塞给被控电脑)。
    expect(onProviderChange).not.toHaveBeenCalled();
  });

  it('Agent 已在第三台电脑:打开时停在那台的目录,任务所在电脑一格仍是被控电脑', () => {
    renderControlledTaskPanel(
      { selectedDeviceId: 'device-c' },
      { deviceId: 'device-c', modelId: 'c-model', currentProviderId: 'c-open' },
    );
    expect(within(list()).getByText('C Model')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'C Open · Studio' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.getByRole('button', { name: 'B Main' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'A Local' })).toBeNull();
  });

  // 2026-10-10 用户反馈:A 远控 B 上 Agent 在分享上的任务,模型显示「模型信息暂不可用」。
  // 会话视图把本机也收到的那条分享并进候选、目录指向 `share:abc`(判定见 controlledTaskAgentLocation)。
  it('Agent 在本机也收到了的分享上:打开时停在分享的目录,不显示被控电脑的模型', async () => {
    const shareDevice = { deviceId: 'share:abc', name: 'Mac Mini · 来自 Magi 的分享' };
    const { onRelocate } = renderControlledTaskPanel(
      { devices: [...devices, shareDevice], selectedDeviceId: 'share:abc' },
      { deviceId: 'share:abc', modelId: 's-model', currentProviderId: 's-shared' },
    );
    expect(within(list()).getByText('S Model')).toBeTruthy();
    expect(within(list()).queryByText('B Model')).toBeNull();
    expect(
      screen
        .getByRole('button', { name: 'S Shared · Mac Mini · 来自 Magi 的分享' })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    // 被控电脑那一格还在,选它的模型 = 改回被控电脑运行。
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'B Main' }));
    });
    const row = within(list()).getByText('B Model').closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(row);
    });
    expect(onRelocate).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'b-main', modelId: 'b-model', agentDevice: null }),
    );
  });

  it('Agent 所在的第三台电脑离线:仍能回到被控电脑的目录,选中即改回被控电脑运行', async () => {
    catalogs.offline.add('device-c');
    try {
      const { onRelocate } = renderControlledTaskPanel(
        { selectedDeviceId: 'device-c' },
        { deviceId: 'device-c', modelId: 'c-model', currentProviderId: 'c-open' },
      );
      // 那台的目录读不到:它的供应商格不出现,但被控电脑那一格还在。
      expect(screen.queryByRole('button', { name: 'C Open · Studio' })).toBeNull();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'B Main' }));
      });
      const row = within(list()).getByText('B Model').closest('[data-unified-anchor]') as HTMLElement;
      await act(async () => {
        fireEvent.click(row);
      });
      expect(onRelocate).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'b-main', modelId: 'b-model', agentDevice: null }),
      );
    } finally {
      catalogs.offline.clear();
    }
  });
});

// 2026-10-09 用户反馈:远程控制下新建任务(选了另一台电脑当任务电脑)时模型列表里选不到远程供应商,
// 只有选本机才选得到。草稿走 onUnifiedSelect 直通,不经 onRelocate。
describe('远程控制下新建任务:草稿的模型面板同样列出第三台电脑的远程供应商', () => {
  function renderControlledDraftPanel(
    remoteAgent: Partial<React.ComponentProps<typeof ModelSelectorContent>['remoteAgent']> = {},
    props: Partial<ModelSelectorContentBaseProps> = {},
  ) {
    const onUnifiedSelect = vi.fn(async () => true);
    const onProviderChange = vi.fn();
    render(
      React.createElement(ModelSelectorContent, { purpose: 'chat',
        modelId: 'b-model',
        effort: 'high',
        onModelChange: vi.fn(),
        onEffortChange: vi.fn(),
        currentProviderId: 'b-main',
        onProviderChange,
        actualRoute: false,
        vendorKey: 'cc',
        deviceId: 'device-b',
        onUnifiedSelect,
        remoteAgent: {
          devices,
          selectedDeviceId: null,
          homeDeviceId: 'device-b',
          ...remoteAgent,
        },
        ...props,
      }),
    );
    return { onUnifiedSelect, onProviderChange };
  }

  it('先列被控电脑的全部供应商,再列第三台电脑开放了远程调用的供应商', () => {
    renderControlledDraftPanel();
    expect(screen.getByRole('button', { name: 'B Main' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'B Closed' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'A Local' })).toBeNull();
    expect(screen.getByRole('button', { name: 'C Open · Studio' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'C Closed · Studio' })).toBeNull();
  });

  it('选中第三台电脑的模型:把那台电脑交给草稿层,不走换位置', async () => {
    const { onUnifiedSelect, onProviderChange } = renderControlledDraftPanel();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'C Open · Studio' }));
    });
    const row = within(list()).getByText('C Model').closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(row);
    });
    expect(onUnifiedSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'c-open',
        modelId: 'c-model',
        engine: 'cc',
        agentDevice: { deviceId: 'device-c', name: 'Studio' },
      }),
    );
    expect(onProviderChange).not.toHaveBeenCalled();
  });

  it('新建到 B 的任务可直接选分享模型，提交分享身份供 B 创建远程 Agent', async () => {
    const shareDevice = { deviceId: 'share:abc', name: '来自 Magi 的分享' };
    const { onUnifiedSelect, onProviderChange } = renderControlledDraftPanel({ devices: [shareDevice] });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'S Shared · 来自 Magi 的分享' }));
    });
    await act(async () => {
      fireEvent.click(within(list()).getByText('S Model').closest('[data-unified-anchor]')!);
    });
    expect(onUnifiedSelect).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 's-shared', modelId: 's-model', engine: 'cc', agentDevice: shareDevice,
    }));
    expect(onProviderChange).not.toHaveBeenCalled();
  });

  it('Agent 已选在第三台电脑:选回被控电脑的模型带 agentDevice: null', async () => {
    const { onUnifiedSelect } = renderControlledDraftPanel(
      { selectedDeviceId: 'device-c' },
      { deviceId: 'device-c', modelId: 'c-model', currentProviderId: 'c-open' },
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'B Main' }));
    });
    const row = within(list()).getByText('B Model').closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(row);
    });
    expect(onUnifiedSelect).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'b-main', modelId: 'b-model', agentDevice: null }),
    );
  });
});

describe('本机任务不受影响', () => {
  it('不传 homeDeviceId 时任务所在电脑一格仍是本机目录', () => {
    renderControlledTaskPanel(
      { homeDeviceId: undefined },
      { deviceId: undefined, modelId: 'a-model', currentProviderId: 'a-local' },
    );
    expect(screen.getByRole('button', { name: 'A Local' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'B Main' })).toBeNull();
    expect(within(list()).getByText('A Model')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'C Open · Studio' })).toBeTruthy();
  });
});

// 「最近使用」记录没有设备字段:浏览其他电脑的目录时选中不得写进本机流水(2026-10-08 review P1)。
// 任务归属判不出草稿 —— 本机草稿的 deviceLinkDeviceId 是 null,所以按**当前浏览的目录**再禁一次。
describe('本机草稿:浏览其他电脑的目录后选中不写本机「最近」', () => {
  function renderLocalDraftPanel(
    remoteAgent: Partial<React.ComponentProps<typeof ModelSelectorContent>['remoteAgent']> = {},
    props: Partial<ModelSelectorContentBaseProps> = {},
  ) {
    const onUnifiedSelect = vi.fn(async () => true);
    render(
      React.createElement(ModelSelectorContent, { purpose: 'chat',
        modelId: 'a-model',
        effort: 'high',
        onModelChange: vi.fn(),
        onEffortChange: vi.fn(),
        currentProviderId: 'a-local',
        onProviderChange: vi.fn(),
        onUnifiedSelect,
        // 对话入口开的记录开关(草稿 / 已建任务 / 任务内切换都开;定时任务 / IM 等不开)。
        recordRecentUsage: true,
        remoteAgent: { devices, selectedDeviceId: null, ...remoteAgent },
        ...props,
      }),
    );
    return { onUnifiedSelect };
  }

  it('Agent 落在第三台电脑:浏览那台的目录并选中不记本机历史', async () => {
    // Agent 在那台电脑 = 目录也跟着那台(deviceId 指向被浏览的电脑)。
    const { onUnifiedSelect } = renderLocalDraftPanel({ selectedDeviceId: 'device-c' }, {
      deviceId: 'device-c',
      modelId: 'c-model',
      currentProviderId: 'c-open',
    });
    expect(within(list()).getByText('C Model')).toBeTruthy();
    const row = within(list()).getByText('C Model').closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(row);
    });
    // 选择本身照常生效(那条模型就在那台电脑跑),只是不落本机「最近」:两台电脑若有同来源
    // 同模型 id,回到本机会把这条远程记录解析成本机模型,点击就用错运行位置。
    expect(onUnifiedSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'c-open',
        modelId: 'c-model',
        agentDevice: { deviceId: 'device-c', name: 'Studio' },
      }),
    );
    expect(listRecentModels()).toEqual([]);
  });

  it('对照:Agent 在本机,选本机目录里的模型照常记(禁记只针对浏览的远程目录)', async () => {
    renderLocalDraftPanel({ selectedDeviceId: null });
    const row = within(list()).getByText('A Model').closest('[data-unified-anchor]') as HTMLElement;    await act(async () => {
      fireEvent.click(row);
    });
    expect(listRecentModels().map((item) => `${item.providerId}:${item.modelId}`)).toEqual([
      'a-local:a-model',
    ]);
  });
});

// Unit: closing the two-stage loading gap for controlled-host shared models and remote sources.
describe('远程/共享模型目录预热', () => {
  beforeEach(() => {
    vi.mocked(prefetchDeviceProviders).mockClear();
    vi.mocked(prefetchDeviceCapabilities).mockClear();
  });

  it('远控被控电脑的闭合选择器自动预热共享模型的 providers 与 capabilities', async () => {
    const routedShare = 'model-catalog:' + JSON.stringify(['device-b', 'share:b-only']);
    catalogs.byDevice[routedShare] = catalogs.byDevice['share:abc'];
    try {
      render(
        <ModelSelector purpose="chat"
          modelId="b-model"
          effort="high"
          currentProviderId="b-main"
          vendorKey="cc"
          deviceId="device-b"
          onModelChange={vi.fn()}
          onEffortChange={vi.fn()}
          remoteAgent={{
            devices: [{ deviceId: 'share:b-only', name: 'Shared on B' }],
            selectedDeviceId: null,
            homeDeviceId: 'device-b',
            catalogHostDeviceId: 'device-b',
            onRelocate: vi.fn(async () => true),
          }}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(prefetchDeviceProviders).toHaveBeenCalledWith(routedShare);
      expect(prefetchDeviceCapabilities).toHaveBeenCalledWith(routedShare);
    } finally {
      delete catalogs.byDevice[routedShare];
    }
  });

  it('本机闭合选择器不在挂载时扇出预热，悬停触发器时才预热远程/共享来源', async () => {
    render(
      <ModelSelector purpose="chat"
        modelId="a-model"
        effort="high"
        currentProviderId="a-local"
        vendorKey="cc"
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        remoteAgent={{
          devices: [{ deviceId: 'share:abc', name: 'Local Share' }],
          selectedDeviceId: null,
          onRelocate: vi.fn(async () => true),
        }}
      />,
    );
    await act(async () => { await Promise.resolve(); });
    expect(prefetchDeviceProviders).not.toHaveBeenCalled();

    const trigger = screen.getByRole('button');
    await act(async () => {
      fireEvent.pointerEnter(trigger);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prefetchDeviceProviders).toHaveBeenCalledWith('share:abc');
    expect(prefetchDeviceCapabilities).toHaveBeenCalledWith('share:abc');
  });

  it('面板展开后为左栏已有模型的远程来源预取 capabilities', async () => {
    renderControlledTaskPanel({
      devices: [{ deviceId: 'device-c', name: 'Studio' }],
      selectedDeviceId: null,
    });
    await act(async () => { await Promise.resolve(); });
    expect(prefetchDeviceCapabilities).toHaveBeenCalledWith('device-c');
  });
});

// 2026-11-27 用户录屏：新任务选着合并供应商路由下的模型、草稿记的成员是分享来的(Agent 随之在那个分享上)时，
// 配置浮层的推理强度滑杆显示推荐档而不是草稿实际的档位；拖动松手后草稿的档位改了，滑杆却弹回推荐档。
// 生产入口：真实 ModelSelectorContent 的合并条目选中行 → 配置浮层滑杆 → 草稿的 onEffortChange。
// 已有覆盖只有不进 CI 的单页场景，且只看选中行、不看滑杆。最小失败输入：成员都在分享上、草稿档位不是推荐档。tier：unit/jsdom。
describe('合并供应商路由的成员在分享上：选中行按草稿实际的推理强度显示', () => {
  const shares = ['share:route-1', 'share:route-2'];
  const memberCatalog = () => [{
    id: 'r-brand', name: 'R Brand', source: 'user', agents: ['claude-code'], auth: { method: 'api-key' },
    routing: { 'claude-code': {} }, connected: true, remoteInvocationEnabled: true,
    models: { 'claude-code': [{
      id: 'r-opus', name: 'R Opus', contextWindow: 200000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium',
    }] },
  }];
  const routeConfig: ModelGroupsConfig = {
    sourceRoutes: [{ id: 'auto:r-brand', name: 'R Brand', strategy: 'expiring', auto: true,
      sources: shares.map((agentDeviceId) => ({ providerId: 'r-brand', agentDeviceId })) }],
    routes: [{ id: 'src:r-opus', name: 'R Opus', strategy: 'expiring', parent: { id: 'auto:r-brand', name: 'R Brand' },
      candidates: shares.map((agentDeviceId) => ({ agentKind: 'cc' as const, providerId: 'r-brand', model: 'r-opus', agentDeviceId })) }],
  };
  beforeEach(() => { for (const id of shares) catalogs.byDevice[id] = memberCatalog(); });
  afterEach(() => { for (const id of shares) delete catalogs.byDevice[id]; });

  it('打开浮层显示草稿的档位，改档后停在新档并交给草稿', async () => {
    const onEffortChange = vi.fn();
    function Draft() {
      const [effort, setEffort] = React.useState<Effort>('high');
      return (
        <ModelSelectorContent purpose="chat"
          modelId="r-opus" effort={effort} currentProviderId="r-brand" vendorKey="cc" actualRoute={false}
          onModelChange={vi.fn()}
          onEffortChange={(next: Effort) => { onEffortChange(next); setEffort(next); }}
          onUnifiedSelect={vi.fn(async () => true)}
          remoteAgent={{ devices: shares.map((deviceId, index) => ({ deviceId, name: `R · ${index + 1}` })), selectedDeviceId: shares[0] }}
          modelGroups={{ config: routeConfig, active: { type: 'route', id: 'src:r-opus' }, onSelect: vi.fn(), onAttach: vi.fn() }}
        />
      );
    }
    render(<Draft />);
    const row = within(list()).getByText('R Opus').closest('[data-unified-anchor]') as HTMLElement;
    expect(row.getAttribute('aria-selected')).toBe('true');
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '自定义' })); });
    const slider = () => screen.getByRole('slider', { hidden: true });
    expect(slider().getAttribute('aria-valuetext')).toBe('高');
    await act(async () => { fireEvent.keyDown(slider(), { key: 'Home' }); });
    expect(onEffortChange).toHaveBeenCalledWith('low');
    expect(slider().getAttribute('aria-valuetext')).toBe('低');
  });
});

/**
 * 测试价值（engineering-conventions §3.2）
 * - 生产入口与可观察结果：真实 `ModelSelectorContent` + `modelGroupsConfigForRemote` / `modelGroupsConfigFromRemote`
 *   渲染远控另一台电脑（`deviceId="mac-studio"`, `homeDeviceId="mac-studio"`, `catalogHostDeviceId="mac-studio"`）时的
 *   左栏合并供应商格、点击合并模型行触发真实成员选择与 `onAttach` 绑定，以及打开面板触发 `readDevices` 刷新。
 * - 规则／Bug 依据：2026-11-28 远控 Mac Studio 反馈供应商聚合未显示/不可选，排查确认远端选择器打开未触发
 *   `deviceModelGroups.read` 刷新，同时需锁住新旧被控端 `includeSourceRoutes` 协议回包与远控合并选路链路。
 * - 现有覆盖缺口：本文件既有测试仅覆盖本机草稿下分享成员的合并路由，未覆盖远控另一台电脑（`homeDeviceId` +
 *   `catalogHostDeviceId`）同时含本机多连接与跨机成员的合并供应商路由端到端解析与选择。
 * - 最小失败输入：被控端返回 `modelGroupsConfigForRemote(hostConfig, { includeSourceRoutes: true })` 后，
 *   3 个 OpenAI 连接仍分散成 3 格、点选未触发 `onAttach`，或首次读取失败（没有配置）后
 *   重开面板不能继续读取路由。
 * - tier：unit/jsdom。
 */
describe('远控另一台电脑时的供应商聚合路由（sourceRoutes）', () => {
  const hostId = 'mac-studio';
  const peerId = 'mac-peer';
  const peerCatalogKey = `model-catalog:${JSON.stringify([hostId, peerId])}`;
  const openAiProvider = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id,
    name,
    source: 'user',
    logoKind: 'openai',
    agents: ['codex'],
    auth: { method: 'oauth' },
    routing: { codex: {} },
    connected: true,
    models: {
      codex: [{
        id: 'gpt-6.2-astra',
        name: 'GPT-6.2-Astra',
        contextWindow: 200000,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
      }],
    },
    ...extra,
  });
  const hostFullConfig: ModelGroupsConfig = {
    routes: [
      {
        id: 'auto-task',
        name: '自动化任务',
        strategy: 'expiring',
        candidates: [{ agentKind: 'codex', providerId: 'openai-1', model: 'gpt-6.2-astra' }],
      },
      {
        id: 'src:gpt-6-2',
        name: 'GPT-6.2-Astra',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai-1', model: 'gpt-6.2-astra' },
          { agentKind: 'codex', providerId: 'openai-2', model: 'gpt-6.2-astra' },
          { agentKind: 'codex', providerId: 'openai-3', model: 'gpt-6.2-astra' },
          { agentKind: 'codex', providerId: 'openai-peer', model: 'gpt-6.2-astra', agentDeviceId: peerId },
        ],
      },
    ],
    sourceRoutes: [
      {
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId: 'openai-1' },
          { providerId: 'openai-2' },
          { providerId: 'openai-3' },
          { providerId: 'openai-peer', agentDeviceId: peerId },
        ],
      },
    ],
  };

  beforeEach(() => {
    catalogs.byDevice[hostId] = [
      openAiProvider('openai-1', 'OpenAI 1'),
      openAiProvider('openai-2', 'OpenAI 2'),
      openAiProvider('openai-3', 'OpenAI 3'),
    ];
    catalogs.byDevice[peerCatalogKey] = [
      openAiProvider('openai-peer', 'OpenAI Peer', { remoteInvocationEnabled: true }),
    ];
  });

  afterEach(() => {
    delete catalogs.byDevice[hostId];
    delete catalogs.byDevice[peerCatalogKey];
  });

  it('首次读取失败后重开面板可补读并选中合并供应商路由', async () => {
    const wire = modelGroupsConfigForRemote(hostFullConfig, { includeSourceRoutes: true });
    const received = modelGroupsConfigFromRemote(wire);
    const onUnifiedSelect = vi.fn(async () => true);
    const onAttach = vi.fn();
    const readDevices = vi.fn();

    const panel = (config?: ModelGroupsConfig) => (
      <ModelSelectorContent purpose="chat"
        deviceId={hostId}
        modelId="gpt-6.2-astra"
        effort="high"
        currentProviderId="openai-1"
        vendorKey="codex"
        actualRoute={false}
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        onUnifiedSelect={onUnifiedSelect}
        remoteAgent={{
          homeDeviceId: hostId,
          catalogHostDeviceId: hostId,
          devices: [{ deviceId: peerId, name: 'Mac Peer' }],
          selectedDeviceId: null,
        }}
        readModelGroupDevices={readDevices}
        modelGroups={config ? { config, active: null, onSelect: vi.fn(), onAttach } : undefined}
      />
    );

    const firstOpen = render(panel());
    expect(readDevices).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-rail-item="provider:sroute:auto:openai"]')).toBeNull();
    firstOpen.unmount();

    const secondOpen = render(panel());
    expect(readDevices).toHaveBeenCalledTimes(2);
    secondOpen.rerender(panel(received));
    expect(readDevices).toHaveBeenCalledTimes(2);
    const railKeys = Array.from(document.querySelectorAll('[data-rail-item]')).map((el) => el.getAttribute('data-rail-item'));
    expect(railKeys).toContain('model-groups');
    expect(railKeys).not.toContain('provider:sroute:auto:openai');
    expect(railKeys).toEqual(expect.arrayContaining(['provider:openai-1', 'provider:openai-2', 'provider:openai-3']));
    expect(railKeys.some((key) => key?.startsWith('remote:') && key.endsWith(':openai-peer'))).toBe(true);

    fireEvent.click(document.querySelector('[data-rail-item="model-groups"]')!);
    const mergedTab = document.querySelector('[data-picker-sub-tab="sroute:auto:openai"]');
    expect(mergedTab).not.toBeNull();
    fireEvent.click(mergedTab!);
    expect(mergedTab!.textContent?.trim()).toBe('OpenAI');
    expect(mergedTab!.getAttribute('aria-label')).toBe('OpenAI · 路由（4 个来源）');
    const row = within(list()).getByText('GPT-6.2-Astra').closest('[data-unified-anchor]') as HTMLElement;
    await act(async () => {
      fireEvent.click(row);
    });
    expect(onUnifiedSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'openai-1',
        modelId: 'gpt-6.2-astra',
        agentDevice: null,
      }),
    );
    expect(onAttach).toHaveBeenCalledWith({ type: 'route', id: 'src:gpt-6-2' });
  });

  it('旧版被控端未下发 sourceRoutes 时保留自定义路由，供应商回退为各自独立显示', () => {
    const legacyWire = modelGroupsConfigForRemote(hostFullConfig);
    const received = modelGroupsConfigFromRemote(legacyWire);

    render(
      <ModelSelectorContent purpose="chat"
        deviceId={hostId}
        modelId="gpt-6.2-astra"
        effort="high"
        currentProviderId="openai-1"
        vendorKey="codex"
        actualRoute={false}
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        onUnifiedSelect={vi.fn(async () => true)}
        remoteAgent={{
          homeDeviceId: hostId,
          catalogHostDeviceId: hostId,
          devices: [{ deviceId: peerId, name: 'Mac Peer' }],
          selectedDeviceId: null,
        }}
        modelGroups={{
          config: received,
          active: null,
          onSelect: vi.fn(),
          onAttach: vi.fn(),
        }}
      />,
    );

    expect(received.sourceRoutes).toBeUndefined();
    // 面板按当前选中模型默认停在对应供应商栏；切到「全部」可同时看到自定义路由与全部独立供应商。
    fireEvent.click(document.querySelector('[data-rail-item="all"]')!);
    expect(within(list()).getByText('自动化任务')).toBeTruthy();
    expect(within(list()).getAllByText('GPT-6.2-Astra').length).toBe(3);
  });

  it('老会话原远程供应商关闭远程调用（即使同台仍有其他可用供应商）时自动回退浏览本机，不触发 onRelocate，且仍可切到可用远程项', async () => {
    const onRelocate = vi.fn(async () => true);

    render(
      <ModelSelectorContent
        purpose="chat"
        modelId="c-hidden-model"
        effort="high"
        currentProviderId="c-closed"
        vendorKey="cc"
        actualRoute
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        remoteAgent={{
          devices: [{ deviceId: 'device-c', name: 'Device C' }],
          selectedDeviceId: 'device-c',
          onRelocate,
        }}
      />,
    );

    // c-closed 已关闭 remoteInvocationEnabled，即使 device-c 还有 c-open，也自动回退浏览本机，不写回会话。
    const aModelRow = within(list()).getByText('A Model');
    expect(aModelRow).toBeTruthy();
    expect(within(list()).queryByText('C Hidden Model')).toBeNull();
    expect(onRelocate).not.toHaveBeenCalled();

    // 左侧栏仍保留 device-c 上开放远程调用的 C Open，点击后可浏览 C Model。
    const remoteButton = screen.getByRole('button', { name: 'C Open · Device C' });
    fireEvent.click(remoteButton);
    expect(within(list()).getByText('C Model')).toBeTruthy();

    // 切回本机选中 A Model 才真正触发跨设备 onRelocate（agentDevice: null）。
    fireEvent.click(screen.getByRole('button', { name: 'A Local' }));
    await act(async () => {
      fireEvent.click(within(list()).getByText('A Model'));
    });
    expect(onRelocate).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'a-local',
        modelId: 'a-model',
        agentDevice: null,
      }),
    );
  });

  it('老会话原远程设备处于临时错误时保持现状不误回退浏览本机', () => {
    catalogs.offline.add('device-c');
    try {
      render(
        <ModelSelectorContent
          purpose="chat"
          modelId="c-model"
          effort="high"
          currentProviderId="c-open"
          vendorKey="cc"
          actualRoute
          onModelChange={vi.fn()}
          onEffortChange={vi.fn()}
          remoteAgent={{
            devices: [{ deviceId: 'device-c', name: 'Device C' }],
            selectedDeviceId: 'device-c',
            onRelocate: vi.fn(async () => true),
          }}
        />,
      );

      expect(screen.queryByText('A Model')).toBeNull();
    } finally {
      catalogs.offline.delete('device-c');
    }
  });
});
