// @vitest-environment jsdom

/**
 * modelSelectorProviderGroups.test.tsx
 * ---------------------------------------------------------------------------
 * 验证模型选择器按供应商分组渲染:
 *   1. 两个供应商分别显示自己的分组标题
 *   2. 每个模型出现在正确的供应商下
 *   3. flat 模式(不传 onProviderChange)不显示供应商标题
 *   4. 分割线只出现在组间,不出现在第一组之前
 *   5. 长供应商名称不撑破弹层(truncate)
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import type { ModelGroupsConfig } from '../../shared/modelGroups';
import { ToastContainer } from '../components/ui/toast/ToastContainer';
import { followedAccountSourceProvider } from '../components/new-chat/sourceSwitch';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '@/lib/pluginEngineSelection';

// The shared-quota rail observes auth; this component fixture has no auth host.
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null, useOptionalAuthDeviceId: () => null, useOptionalDataOwnerGeneration: () => 0 }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      const translations: Record<string, string> = {
        'settings.providers.anthropic.title': 'Anthropic',
        'settings.providers.xd.title': 'Cindy AI',
        'settings.providers.xd.accountTier.free': '免费版',
        'newChat.modelSelector.trigger.placeholder': '选择模型',
        'newChat.modelSelector.trigger.loading': '正在读取模型…',
        'newChat.modelSelector.trigger.unresolved': '模型信息暂不可用',
        'newChat.modelSelector.trigger.aria': `Select model. Current: ${options?.model ?? ''}`,
        'newChat.modelSelector.trigger.ariaWithEffort': `Select model. Current: ${options?.model ?? ''}, effort: ${options?.effort ?? ''}`,
        'newChat.modelSelector.modelListAria': '模型列表',
        'newChat.modelSelector.search.noResults': '无匹配模型',
        'newChat.modelSelector.pricing.free': '限时免费',
        'newChat.modelSelector.source.disconnected': '已断开',
        'newChat.modelSelector.trigger.agent.claudeCode': 'Claude Code',
        'newChat.modelSelector.trigger.agent.codex': 'Codex',
        'newChat.modelSelector.trigger.currentAndNext': `${options?.current} → ${options?.next}`,
        'newChat.pluginEngines.defaultModel': '默认模型',
        'effortLevels.high': '最高',
      };
      return translations[key] ?? options?.defaultValue ?? key;
    },
  }),
}));

const floatingUiMocks = vi.hoisted(() => {
  const limitShiftResult = { fn: () => ({ x: 0, y: 0 }), options: {} };
  return {
    autoUpdate: vi.fn(() => () => {}),
    flip: vi.fn((options: unknown) => ({ name: 'flip', options })),
    limitShift: vi.fn(() => limitShiftResult),
    limitShiftResult,
    offset: vi.fn((options: unknown) => ({ name: 'offset', options })),
    shift: vi.fn((options: unknown) => ({ name: 'shift', options })),
    size: vi.fn((options: unknown) => ({ name: 'size', options })),
    useFloating: vi.fn(),
  };
});

vi.mock('@floating-ui/react-dom', () => ({
  autoUpdate: floatingUiMocks.autoUpdate,
  flip: floatingUiMocks.flip,
  limitShift: floatingUiMocks.limitShift,
  offset: floatingUiMocks.offset,
  shift: floatingUiMocks.shift,
  size: floatingUiMocks.size,
  useFloating: (options: unknown) => {
    floatingUiMocks.useFloating(options);
    return {
      refs: { setFloating: () => {} },
      floatingStyles: { position: 'fixed', left: 120, top: 24 },
      isPositioned: true,
      placement: 'left',
    };
  },
}));

vi.mock('@/components/ui/popover', async () => {
  const React = await import('react');
  const OpenContext = React.createContext<{
    open: boolean;
    onOpenChange?: (open: boolean) => void;
  }>({ open: true });
  return {
    Popover: ({
      children,
      open,
      onOpenChange,
    }: {
      children: React.ReactNode;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
    }) =>
      React.createElement(
        OpenContext.Provider,
        { value: { open: open ?? true, onOpenChange } },
        children,
      ),
    PopoverTrigger: ({ children }: { children: React.ReactNode }) => {
      const state = React.useContext(OpenContext);
      const child = children as React.ReactElement<{ onClick?: React.MouseEventHandler }>;
      return React.cloneElement(child, {
        onClick: (event: React.MouseEvent) => {
          child.props.onClick?.(event);
          state.onOpenChange?.(!state.open);
        },
      });
    },
    PopoverAnchor: ({ children }: { children: React.ReactNode }) => children,
    PopoverContent: React.forwardRef<
      HTMLDivElement,
      {
        children: React.ReactNode;
        className?: string;
        collisionPadding?:
          | number
          | {
              top?: number;
              right?: number;
              bottom?: number;
              left?: number;
            };
      }
    >(({ children, className, collisionPadding }, ref) => {
      const state = React.useContext(OpenContext);
      const collisionPaddingTop =
        typeof collisionPadding === 'number' ? collisionPadding : collisionPadding?.top;
      return state.open
        ? React.createElement(
            'div',
            {
              ref,
              'data-testid': 'model-options-popover',
              'data-collision-padding-top': collisionPaddingTop,
              className,
            },
            children,
          )
        : null;
    }),
  };
});

vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: vi.fn() }));

vi.mock('@/hooks/useAgentCapabilities', () => ({
  evictDeviceCapabilities: vi.fn(),
  prefetchDeviceCapabilities: vi.fn(async () => {}),
  useAgentCapabilities: () => ({ capabilities: null, loading: false, error: null }),
}));

vi.mock('@/hooks/useApiKey', () => ({
  useApiKey: () => ({ hasSavedKey: true }),
}));

vi.mock('@/hooks/useConnectedSource', () => ({
  useConnectedSource: () => ({ hasConnectedSource: true, loading: false }),
}));

vi.mock('@/hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => ({}),
  useReferenceModelPricing: () => ({}),
}));

const modelAccessState = vi.hoisted(() => ({
  accountTier: null as 'free' | 'paid' | 'not_applicable' | null,
}));
vi.mock('@/hooks/useModelAccessStatus', () => ({
  useModelAccessStatus: () => ({
    state: 'ok',
    source: 'server',
    endpoint: 'https://gateway.example.com',
    accountTier: modelAccessState.accountTier,
  }),
}));

const providersRef = vi.hoisted(() => {
  const DEFAULT_PROVIDERS = [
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
            id: 'claude-opus-4-8',
            name: 'Opus 4.8',
            contextWindow: 200000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
          },
          {
            id: 'claude-sonnet-4-6',
            name: 'Sonnet 4.6',
            contextWindow: 200000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
        ],
      },
    },
    {
      id: 'custom-dashscope',
      name: '阿里云百炼',
      source: 'user',
      agents: ['claude-code'],
      auth: { method: 'api-key' },
      routing: { 'claude-code': {} },
      connected: true,
      models: {
        'claude-code': [
          {
            id: 'qwen3.7-plus',
            name: 'qwen3.7-plus',
            contextWindow: 131072,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
        ],
      },
    },
  ] as unknown[];
  return { DEFAULT_PROVIDERS, providers: DEFAULT_PROVIDERS, loading: false, loadFailed: false,
    error: null as { reason: 'legacy-busy' } | null, refetch: vi.fn(async () => true) };
});
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: providersRef.providers, providerOrder: [],
    loading: providersRef.loading, loadFailed: providersRef.loadFailed, error: providersRef.error, refetch: providersRef.refetch }),
}));

vi.mock('@/hooks/useDeviceProviders', () => ({
  evictDeviceProviders: vi.fn(),
  getCachedDeviceProviders: () => null,
  prefetchDeviceProviders: vi.fn(async () => {}),
  subscribeDeviceProviders: () => () => {},
  useDeviceProviders: () => ({
    providers: [],
    loading: false,
    error: null,
    unsupported: false,
  }),
}));

// selectVisibleModels 只喂 trigger 的 currentModel(分组列表另有来源),既有用例一律按
// 空清单跑 —— trigger 显示占位符。pill 形态的用例需要一个**真实模型名 + 档位**才能验,
// 故走 hoisted ref 逐用例开洞,默认值不动,既有用例行为逐字节不变。
const visibleModelsRef = vi.hoisted(() => ({ models: [] as unknown[] }));
vi.mock('@/lib/providerModels', () => ({
  providerMonogram: (name: string) => name.slice(0, 1).toUpperCase(),
  isLocalOnlyProviderForAgent: () => false,
  filterChatBridgedCodexProviders: (providers: unknown[]) => providers,
  resolveVisibleModelAgentKind: ({ agentKind }: { agentKind: string | null }) =>
    agentKind ?? 'claude-code',
  selectVisibleModels: () => visibleModelsRef.models,
}));

vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: () => true,
  useModelVisibilityVersion: () => 0,
}));

vi.mock('@/state/providerModelMemory', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/state/providerModelMemory')>(),
  useProviderModelMemoryVersion: () => 0,
}));

vi.mock('@/state/deviceLinkModelMirror', () => ({
  useDeviceLinkModelMirrorVersion: () => 0,
}));

import { ModelSelector, ModelSelectorContent } from '@/components/new-chat/ModelSelector';

const requestProviderModelsAutoRefresh = vi.fn(async () => ({ ok: true as const }));

beforeEach(() => {
  requestProviderModelsAutoRefresh.mockClear();
  floatingUiMocks.autoUpdate.mockClear();
  floatingUiMocks.flip.mockClear();
  floatingUiMocks.limitShift.mockClear();
  floatingUiMocks.offset.mockClear();
  floatingUiMocks.shift.mockClear();
  floatingUiMocks.size.mockClear();
  floatingUiMocks.useFloating.mockClear();
  providersRef.providers = providersRef.DEFAULT_PROVIDERS;
  providersRef.loading = false;
  providersRef.loadFailed = false;
  providersRef.error = null;
  providersRef.refetch.mockClear();
  modelAccessState.accountTier = null;
  visibleModelsRef.models = [];
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { requestProviderModelsAutoRefresh },
  };
});

function renderSelector(props: Partial<React.ComponentProps<typeof ModelSelector>> = {}) {
  return render(
    React.createElement(ModelSelector, { purpose: 'chat',
      // Compatibility renderer for capabilities-only remote hosts.
      unifiedPanel: false,
      modelId: 'claude-opus-4-8',
      effort: 'high',
      onModelChange: vi.fn(),
      onEffortChange: vi.fn(),
      vendorKey: 'cc',
      currentProviderId: 'anthropic',
      onProviderChange: vi.fn(),
      ...props,
    }),
  );
}

async function openDropdown(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Select model/ }));
  });
}

// #9840: a native compaction can keep the switch request pending. Exercise the
// real model row and picker lifetime, including a rejected switch after it closed.
it('closes the picker while an in-flight model switch waits for compaction', async () => {
  let finishSwitch!: (applied: boolean) => void;
  const pending = new Promise<boolean>((resolve) => { finishSwitch = resolve; });
  const switchModel = vi.fn<(selection: unknown) => Promise<boolean>>(() => pending);

  function Picker() {
    const [switching, setSwitching] = React.useState(false);
    return (
      <ModelSelector
        purpose="chat"
        remoteAgent={undefined}
        modelId="gpt-6"
        vendorKey="codex"
        effort="high"
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        disabled={switching}
        switchWaitingForCompaction={switching}
        sessionEngineFilter={{
          currentAgent: 'codex',
          onCrossEngineSelect: async (selection) => {
            setSwitching(true);
            try {
              return await switchModel(selection);
            } finally {
              setSwitching(false);
            }
          },
        }}
      />
    );
  }

  render(<><Picker /><ToastContainer /></>);
  await openDropdown();
  await act(async () => {
    fireEvent.click(screen.getByRole('option', { name: /Opus 4.8/ }));
  });

  expect(switchModel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    targetAgent: 'claude-code', modelId: 'claude-opus-4-8',
  }));
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(screen.getByText('newChat.chatInput.agentSwitch.waitingForCompaction')).toBeTruthy();

  await act(async () => { finishSwitch(false); });
  expect(screen.queryByRole('listbox')).toBeNull();
  await openDropdown();
  expect(screen.getByRole('listbox')).toBeTruthy();
});

// Unit: the terminal recovery dialog uses this same picker rather than a
// second route editor. An open request must expose actual selectable models.
it('opens the real model picker from a recovery request and waits while disabled', async () => {
  const props = { remoteAgent: undefined, unifiedPanel: false, modelId: 'claude-opus-4-8', effort: 'high', vendorKey: 'cc' as const,
    onModelChange: vi.fn(), onEffortChange: vi.fn(), onProviderChange: vi.fn() };
  const consumed = vi.fn();
  const h = render(<ModelSelector purpose="chat" {...props} disabled openRequest={1} onOpenRequestConsumed={consumed} />);
  expect(screen.queryByRole('listbox')).toBeNull();
  await act(async () => h.rerender(<ModelSelector purpose="chat" {...props} openRequest={1} onOpenRequestConsumed={consumed} />));
  expect(consumed).toHaveBeenCalledExactlyOnceWith(1);
  await waitFor(() => expect(requestProviderModelsAutoRefresh).toHaveBeenCalledOnce());
  expect(screen.getByRole('listbox')).toBeTruthy();
});

describe('model selector display identity during switches', () => {
  it('does not replay a consumed recovery request after the picker unmounts while its parent remains', async () => {
    function Parent({ visible }: { visible: boolean }) {
      const [request, setRequest] = React.useState(1);
      return visible ? <ModelSelector purpose="chat" remoteAgent={undefined} unifiedPanel={false} modelId="claude-opus-4-8"
        effort="high" vendorKey="cc" onModelChange={vi.fn()} onEffortChange={vi.fn()}
        onProviderChange={vi.fn()} openRequest={request} onOpenRequestConsumed={() => setRequest(0)} /> : null;
    }
    const h = render(<Parent visible />);
    await waitFor(() => expect(screen.getByRole('listbox')).toBeTruthy());
    h.rerender(<Parent visible={false} />);
    h.rerender(<Parent visible />);
    expect(screen.queryByRole('listbox')).toBeNull();
  });
  const props = {
    unifiedPanel: false,
    modelId: 'chatgpt/gpt-6',
    effort: 'high',
    vendorKey: 'codex' as const,
    currentProviderId: 'openai',
    actualRoute: true,
    onModelChange: vi.fn(),
    onEffortChange: vi.fn(),
  };
  const provider = {
    id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'],
    auth: { method: 'oauth' }, routing: { codex: {} }, connected: true,
    models: { codex: [{ id: 'gpt-6', name: 'GPT-6', efforts: ['high'] }] },
  };
  const trigger = () => screen.getByRole('button');

  // PR #10560, unit: the composer fixture mocks this picker. Exercise its real trigger and
  // popup with an emptied source and a disabled current model; other models stay on the owner.
  it('keeps only the existing task model on a followed source in the real picker', async () => {
    const source = { ...provider, connected: false, models: { codex: [{ id: 'gpt-6', name: 'Saved GPT', disabled: true }] } };
    const owner = { ...provider, id: 'openai-sub-1a2b3c4d', name: 'Split account', models: { codex: [
      { id: 'gpt-6', name: 'Owner GPT' }, { id: 'other-model', name: 'Other model' },
    ] } };
    providersRef.providers = [source, owner];
    const taskSourceProvider = followedAccountSourceProvider({
      providers: providersRef.providers as unknown as ProviderView[], providerId: 'openai', agent: 'codex', modelId: 'gpt-6',
      account: { state: 'bound', account: { paused: false, status: 'ready', ownerProviderId: owner.id } },
    });
    const onProviderChange = vi.fn();
    render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} modelId="gpt-6"
      taskSourceProvider={taskSourceProvider!} onProviderChange={onProviderChange} />);
    expect(trigger().textContent).toContain('Saved GPT');
    expect(trigger().textContent).not.toContain('已断开');
    await openDropdown();
    const selected = screen.getAllByRole('option').filter(row => row.getAttribute('aria-selected') === 'true');
    expect(selected.some(row => row.textContent?.includes('Saved GPT'))).toBe(true);
    const other = screen.getByRole('option', { name: /Other model/ });
    await act(async () => { fireEvent.click(other); });
    expect(onProviderChange.mock.calls[0]?.[0]).toBe(owner.id);
  });

  it.each([false, true])('resolves implicit aliases using the eligible default source (session=%s)', (actualRoute) => {
    const gateway = { ...provider, id: 'xd', models: { codex: [{ id: 'gpt-6', name: 'Gateway GPT' }] } };
    providersRef.providers = [gateway, provider];
    const implicit = { ...props, currentProviderId: null, actualRoute };
    const { rerender } = render(<ModelSelector purpose="chat" remoteAgent={undefined} {...implicit} switching />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().textContent).not.toContain('Gateway GPT');
    providersRef.providers = [gateway, { ...provider, connected: false }];
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...implicit} />);
    expect(trigger().textContent).toContain('Gateway GPT');
  });

  it.each([false, true])('preserves disabled-model eligibility for implicit sources (session=%s)', (actualRoute) => {
    const gateway = { ...provider, id: 'xd', models: { codex: [{ id: 'gpt-6', name: 'Gateway GPT' }] } };
    const disabled = { ...provider, models: { codex: [{ id: 'gpt-6', name: 'Saved GPT', disabled: true }] } };
    providersRef.providers = [gateway, disabled];
    render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} currentProviderId={null} actualRoute={actualRoute} />);
    expect(trigger().textContent).toContain(actualRoute ? 'Saved GPT' : 'Gateway GPT');
  });

  it('resolves an implicit current model in the pending tooltip', () => {
    providersRef.providers = [provider];
    render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} currentProviderId={null}
      agentIdentity={{ vendorKey: 'codex', state: 'pending' }}
      currentSelection={{ agentKind: 'codex', model: props.modelId, providerId: null, effort: 'high', fastMode: false }} />);
    expect(trigger().title).toContain('Codex · GPT-6 · OpenAI');
    expect(trigger().title).not.toContain(props.modelId);
  });

  // #14535, unit: the real trigger must consume the host's deferred route binding.
  // Existing intent tests don't cover an accepted route coexisting with a stale
  // runtime mutation, or ACP's lack of a built-in current selection.
  // Minimal input: a staged route for Terra and a stale GPT-6 runtime mutation.
  it('shows the accepted route before sending, then restores current or settled model identity', () => {
    providersRef.providers = [{ ...provider, models: { codex: [...provider.models.codex,
      { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', efforts: ['high'] }] } }];
    const selection = { type: 'route' as const, id: 'next-model' };
    const modelGroups = {
      config: { routes: [{ id: selection.id, name: 'GPT-6.1 Terra', strategy: 'order' as const, effort: 'low' as const,
        parent: { id: 'openai-route', name: 'OpenAI' },
        candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6.1-terra' }] }] },
      active: selection,
      managedMeta: { selection, routeName: 'OpenAI', isSourceRoute: true, autoSwitch: true, pendingSwitch: true },
      onSelect: vi.fn(), onPickMerged: vi.fn(),
    };
    const currentSelection = { agentKind: 'codex' as const, model: props.modelId, providerId: 'openai', effort: 'high' as const, fastMode: false };
    const view = render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props}
      currentSelection={currentSelection} modelGroups={modelGroups} />);
    expect(trigger().textContent).toContain('GPT-6.1 Terra');
    expect(trigger().querySelector('[data-model-group-trigger-effort]')).toBeNull();
    expect(trigger().textContent).not.toContain('GPT-6 ·');
    for (const attribute of ['title', 'aria-label']) {
      expect(trigger().getAttribute(attribute)).toContain('Codex · GPT-6 · OpenAI');
      expect(trigger().getAttribute(attribute)).toContain('→ GPT-6.1 Terra');
      expect(trigger().getAttribute(attribute)).not.toContain('managedBy');
    }
    view.rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props}
      modelGroups={modelGroups}
      pluginEngineSession={{ providerId: 'acp-plugin:test:engine', engine: null, engineName: 'Test Plugin Engine',
        modelId: 'plugin-model', onSelectModel: vi.fn() }} />);
    expect(trigger().textContent).toContain('GPT-6.1 Terra');
    for (const attribute of ['title', 'aria-label']) {
      expect(trigger().getAttribute(attribute)).toContain('Test Plugin Engine');
      expect(trigger().getAttribute(attribute)).toContain('→ GPT-6.1 Terra');
      expect(trigger().getAttribute(attribute)).not.toContain('Codex');
    }
    view.rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props}
      modelGroups={modelGroups}
      pluginEngineSession={{ providerId: 'acp-plugin:test:engine', engine: null, engineName: 'Test Plugin Engine',
        modelId: PLUGIN_ENGINE_DEFAULT_MODEL, onSelectModel: vi.fn() }} />);
    for (const attribute of ['title', 'aria-label']) {
      expect(trigger().getAttribute(attribute)).toContain('Test Plugin Engine · 默认模型 → GPT-6.1 Terra');
    }
    const routeWithEffort = { ...modelGroups, managedMeta: { ...modelGroups.managedMeta, deferredEffort: 'high' } };
    view.rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props}
      currentSelection={currentSelection} modelGroups={routeWithEffort}
      agentIdentity={{ vendorKey: 'codex', state: 'pending' }} />);
    expect(trigger().textContent).toContain('GPT-6.1 Terra');
    expect(trigger().querySelector('[data-model-group-trigger-effort]')?.textContent).toContain('最高');
    for (const attribute of ['title', 'aria-label']) {
      expect(trigger().getAttribute(attribute)).toContain('→ GPT-6.1 Terra · 最高');
    }
    view.rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props}
      currentSelection={currentSelection} modelGroups={modelGroups}
      selectionPreparation="pending"
      agentIdentity={{ vendorKey: 'codex', state: 'pending' }} />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().textContent).not.toContain('Terra');
    view.rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props}
      currentSelection={currentSelection} modelGroups={modelGroups} optimisticModelSelection
      agentIdentity={{ vendorKey: 'codex', state: 'pending' }} />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().textContent).not.toContain('Terra');
    view.rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().textContent).not.toContain('Terra');
    view.rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props}
      modelId="gpt-6.1-terra"
      modelGroups={{ ...modelGroups, managedMeta: { ...modelGroups.managedMeta, pendingSwitch: false } }} />);
    expect(trigger().textContent).toContain('GPT-6.1 Terra');
    expect(trigger().title).not.toContain('→');
    expect(trigger().title).toContain('managedBy');
  });

  it.each([false, true])('keeps the long-context product when choosing an implicit source (session=%s)', (actualRoute) => {
    providersRef.providers = [
      { ...provider, models: { codex: [{ id: 'glm-5.2', name: 'Standard GLM' }] } },
      { ...provider, id: 'xd', name: 'Gateway', models: { codex: [{ id: 'glm-5.2[1m]', name: 'GLM 1M' }] } },
    ];
    render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} modelId="glm-5.2[1m]" currentProviderId={null} actualRoute={actualRoute}
      agentIdentity={{ vendorKey: 'codex', state: 'pending' }}
      currentSelection={{ agentKind: 'codex', model: 'glm-5.2[1m]', providerId: null, effort: 'high', fastMode: false }} />);
    expect(trigger().textContent).toContain('GLM 1M');
    expect(trigger().title).toContain('Codex · GLM 1M · Cindy AI');
    expect(trigger().title).not.toContain('Standard GLM');
    expect(trigger().title).not.toContain('OpenAI');
  });

  it('resolves a wire alias immediately, including while the switch is in flight', () => {
    providersRef.providers = [provider];
    const { rerender } = render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} switching />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().getAttribute('aria-label')).not.toContain(props.modelId);
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} switching={false} />);
    expect(trigger().textContent).toContain('GPT-6');
  });

  it('retains the selected name when discovery loses the catalog, then accepts updated names', () => {
    providersRef.providers = [provider];
    const { rerender } = render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} switching />);
    providersRef.providers = [];
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} switching sourceDisconnected />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().textContent).not.toContain(props.modelId);
    // A failed switch/refresh must not leave the wire ID behind once in-flight ends.
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} sourceDisconnected />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().textContent).toContain('已断开');
    providersRef.providers = [{ ...provider, models: { codex: [{ id: 'gpt-6', name: 'Custom GPT label' }] } }];
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} />);
    expect(trigger().textContent).toContain('Custom GPT label');
  });

  it.each([
    { modelId: 'chatgpt/unknown-model' },
    { currentProviderId: 'another-account' },
    { vendorKey: 'pi' as const },
    { deviceId: 'another-device' },
  ])('does not reuse the previous name across a selection boundary: %j', (change) => {
    providersRef.providers = [provider];
    const { rerender } = render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} />);
    expect(trigger().textContent).toContain('GPT-6');
    providersRef.providers = [];
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} {...change} />);
    expect(trigger().textContent).not.toContain('GPT-6');
    expect(trigger().textContent).not.toContain(change.modelId ?? props.modelId);
  });

  it.each([false, true])('distinguishes an unknown saved model from an empty selection (disconnected=%s)', (sourceDisconnected) => {
    providersRef.providers = [];
    render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} sourceDisconnected={sourceDisconnected} />);
    expect(trigger().textContent).toContain('模型信息暂不可用');
    expect(trigger().textContent).not.toContain('选择模型');
    expect(trigger().textContent).not.toContain(props.modelId);
    expect(trigger().getAttribute('title')).not.toContain(props.modelId);
    expect(trigger().getAttribute('aria-label')).not.toContain(props.modelId);
  });

  it('shows loading for a selected model until its catalog arrives, and keeps the name through refresh', () => {
    providersRef.providers = [];
    providersRef.loading = true;
    const { rerender } = render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} />);
    expect(trigger().textContent).toContain('正在读取模型…');
    providersRef.providers = [provider];
    providersRef.loading = false;
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} />);
    expect(trigger().textContent).toContain('GPT-6');
    providersRef.providers = [];
    providersRef.loading = true;
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().textContent).not.toContain('正在读取模型…');
  });

  it('still prompts for a model when there is no selection', () => {
    render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} modelId="" />);
    expect(trigger().textContent).toContain('选择模型');
  });

  it('settles a failed first catalog load, then recovers through retry without clearing the selection', () => {
    providersRef.providers = [];
    providersRef.loading = true;
    const { rerender } = render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} />);
    expect(trigger().textContent).toContain('正在读取模型…');

    providersRef.loadFailed = true;
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} />);
    expect(trigger().textContent).toContain('模型信息暂不可用');
    expect(trigger().textContent).not.toContain('正在读取模型…');
    expect(trigger().textContent).not.toContain('选择模型');

    providersRef.loadFailed = false;
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} />);
    expect(trigger().textContent).toContain('正在读取模型…');
    providersRef.providers = [provider];
    providersRef.loading = false;
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} />);
    expect(trigger().textContent).toContain('GPT-6');

    providersRef.providers = [];
    providersRef.loadFailed = true;
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} />);
    expect(trigger().textContent).toContain('GPT-6');
  });

  it('preserves an explicitly supplied diagnostic label', () => {
    providersRef.providers = [];
    render(<ModelSelector purpose="chat" remoteAgent={undefined} {...props} unknownModelLabel={() => 'Unavailable saved model'} sourceDisconnected />);
    expect(trigger().textContent).toContain('Unavailable saved model');
  });

  it('uses display names in the pending selection tooltip and accessibility label', () => {
    providersRef.providers = [provider];
    const pendingProps = {
      ...props,
      agentIdentity: { vendorKey: 'codex' as const, state: 'pending' as const },
      currentSelection: { agentKind: 'codex' as const, model: 'chatgpt/missing', providerId: 'openai', effort: 'high', fastMode: false },
    };
    const { rerender } = render(<ModelSelector purpose="chat" remoteAgent={undefined} {...pendingProps} />);
    providersRef.providers = [];
    rerender(<ModelSelector purpose="chat" remoteAgent={undefined} {...pendingProps} />);
    for (const attribute of ['title', 'aria-label']) {
      expect(trigger().getAttribute(attribute)).toContain('GPT-6');
      expect(trigger().getAttribute(attribute)).toContain('选择模型');
      expect(trigger().getAttribute(attribute)).not.toContain('chatgpt/');
    }
  });
});

type FloatingOptions = {
  strategy: string;
  placement: string;
  transform: boolean;
  open: boolean;
  elements: { reference: HTMLElement };
  whileElementsMounted: (
    reference: HTMLElement,
    floating: HTMLElement,
    update: () => void,
  ) => () => void;
};

function floatingOptionsForReference(reference: HTMLElement): FloatingOptions {
  // React/Floating UI 可能因并发重渲染产生多次调用；按「当前连接锚点 + open」取值，
  // 守护实际生效的浮层，而不是把调用顺序误当成契约。
  const options = floatingUiMocks.useFloating.mock.calls
    .map(([call]) => call as FloatingOptions)
    .findLast((call) => call.open && call.elements?.reference === reference);
  expect(options).toBeDefined();
  if (!options) throw new Error('Floating UI options for the active model row were not found');
  return options;
}

function sizeOptionsForFloatingPanel(): {
  apply: (args: { elements: { floating: HTMLElement }; availableHeight: number }) => void;
} {
  // size middleware 的行为由其稳定参数和 apply 回调表达；匹配参数可避开其它渲染留下的调用。
  const options = floatingUiMocks.size.mock.calls
    .map(
      ([call]) =>
        call as {
          padding?: number;
          boundary?: Element[];
          altBoundary?: boolean;
          apply?: (args: { elements: { floating: HTMLElement }; availableHeight: number }) => void;
        },
    )
    .findLast(
      (call) =>
        call.padding === 8 &&
        Array.isArray(call.boundary) &&
        call.boundary.length === 0 &&
        call.altBoundary === false &&
        typeof call.apply === 'function',
    );
  expect(options).toBeDefined();
  if (!options?.apply) throw new Error('Floating UI size middleware was not configured');
  return { apply: options.apply };
}

async function openModelOptionsPanel(row: HTMLElement): Promise<void> {
  await act(async () => {
    // ArrowLeft 是模型行公开支持的配置入口；调用前由用例等待 MorphPopover 的 settle 焦点，
    // 避免把异步焦点交接顺序误当成浮层锚点契约。
    fireEvent.keyDown(row, { key: 'ArrowLeft' });
  });
}

async function waitForSearchInputFocus(): Promise<HTMLElement> {
  const searchInput = screen.getByRole('textbox');
  // MorphPopover settle 后才把焦点交给搜索框；先等这个最终状态，避免后续 ArrowLeft
  // reveal 与尚未完成的焦点交接竞态。
  await waitFor(() => expect(document.activeElement).toBe(searchInput));
  return searchInput;
}

describe('ModelSelector provider groups', () => {
  it.each([false, true])('offers recovery instead of an empty local catalog (unified=%s)', async (unifiedPanel) => {
    providersRef.providers = [];
    providersRef.loading = true;
    providersRef.error = { reason: 'legacy-busy' };
    renderSelector({ unifiedPanel });
    await openDropdown();
    expect(screen.getByRole('status').textContent).toContain('catalogRecovery.legacy');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.catalogRecovery.retry' }));
    });
    expect(providersRef.refetch).toHaveBeenCalledOnce();
  });

  it('retains the usable local list when a subsequent refresh fails', async () => {
    providersRef.error = { reason: 'legacy-busy' };
    renderSelector();
    await openDropdown();
    expect(screen.getByRole('status').textContent).toContain('catalogRecovery.legacy');
    expect(screen.getAllByRole('option').length).toBeGreaterThan(0);
  });

  it('keeps classic-picker recovery visible when the snapshot has no connected source for the current engine', async () => {
    providersRef.providers = [{
      id: 'gemini', name: 'Gemini', source: 'builtin', connected: true,
      agents: [], models: {}, auth: { method: 'api-key' },
    }];
    providersRef.error = { reason: 'legacy-busy' };
    renderSelector({ onNavigateToProviders: vi.fn() });
    await openDropdown();
    expect(screen.getByRole('status').textContent).toContain('catalogRecovery.legacy');
    expect(screen.getByRole('button', { name: 'newChat.modelSelector.source.connectCta' })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.catalogRecovery.retry' }));
    });
    expect(providersRef.refetch).toHaveBeenCalledOnce();
  });

  it('never presents the local recovery action in a remote device picker', async () => {
    providersRef.loading = true;
    providersRef.error = { reason: 'legacy-busy' };
    renderSelector({ deviceId: 'remote-device' });
    await openDropdown();
    expect(screen.queryByText('settings.providers.catalogRecovery.legacy')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.providers.catalogRecovery.retry' })).toBeNull();
  });

  it('offers source navigation with only a connected media provider and no chat candidates', async () => {
    providersRef.providers = [{
      id: 'gemini', name: 'Gemini', source: 'builtin', connected: true,
      agents: [], models: {}, auth: { method: 'api-key' },
    }];
    const onNavigateToProviders = vi.fn();
    renderSelector({
      unifiedPanel: true, unifiedAgents: ['pi', 'codex'],
      vendorKey: 'pi', modelId: '', currentProviderId: null,
      onProviderChange: undefined, onUnifiedSelect: vi.fn(), onNavigateToProviders,
    });
    await openDropdown();
    fireEvent.click(screen.getByRole('button', { name: 'newChat.modelSelector.source.connect' }));
    expect(onNavigateToProviders).toHaveBeenCalledOnce();
  });

  it('仅在本机经典 Cindy AI 分组旁显示免费版标签', async () => {
    providersRef.providers = [
      ...(providersRef.DEFAULT_PROVIDERS as unknown[]),
      {
        id: 'xd',
        name: 'Cindy AI',
        source: 'builtin',
        agents: ['claude-code'],
        auth: { method: 'apiKey' },
        routing: { 'claude-code': {} },
        connected: true,
        models: {
          'claude-code': [
            {
              id: 'cindy-free-model',
              name: 'Cindy Free Model',
              contextWindow: 200000,
              efforts: ['high'],
              defaultEffort: 'high',
            },
          ],
        },
      },
    ] as unknown[];
    modelAccessState.accountTier = 'free';

    const view = renderSelector();
    await openDropdown();
    const badge = screen.getByTestId('cindy-ai-model-group-free-tier-badge');
    expect(badge.textContent).toBe('免费版');
    expect(badge.classList.contains('ml-auto')).toBe(true);

    view.unmount();
    modelAccessState.accountTier = 'paid';
    const paidView = renderSelector();
    await openDropdown();
    expect(screen.queryByTestId('cindy-ai-model-group-free-tier-badge')).toBeNull();

    paidView.unmount();
    modelAccessState.accountTier = 'not_applicable';
    renderSelector();
    await openDropdown();
    expect(screen.queryByTestId('cindy-ai-model-group-free-tier-badge')).toBeNull();
  });

  it('renders a group heading for each provider', async () => {
    renderSelector();
    await openDropdown();
    const popover = screen.getByTestId('model-options-popover');
    const groups = within(popover).getAllByRole('group');
    expect(groups).toHaveLength(2);
    expect(within(groups[0]).getByText('Anthropic')).toBeTruthy();
    expect(within(groups[1]).getByText('阿里云百炼')).toBeTruthy();
  });

  it('places each model under the correct provider group', async () => {
    renderSelector();
    await openDropdown();
    const popover = screen.getByTestId('model-options-popover');
    const groups = within(popover).getAllByRole('group');
    const anthropicGroup = groups[0];
    const dashscopeGroup = groups[1];
    expect(within(anthropicGroup).getByText('Opus 4.8')).toBeTruthy();
    expect(within(anthropicGroup).getByText('Sonnet 4.6')).toBeTruthy();
    expect(within(dashscopeGroup).getByText('qwen3.7-plus')).toBeTruthy();
    expect(within(dashscopeGroup).queryByText('Opus 4.8')).toBeNull();
  });

  it('hides effort summaries when the entry only supports selecting a model id', async () => {
    renderSelector({ configurationEnabled: false });
    await openDropdown();

    const popover = screen.getByTestId('model-options-popover');
    expect(within(popover).queryByTitle('high')).toBeNull();
    expect(within(popover).queryByTitle('medium')).toBeNull();
  });

  it('keeps the create-agent secondary panel at the original left/center position with layout coordinates', async () => {
    renderSelector({ visualVariant: 'create-agent', useMorphPopover: true });
    await openDropdown();
    await waitForSearchInputFocus();

    const modelList = screen.getByRole('listbox', { name: '模型列表' });
    const row = within(modelList).getByRole('option', { name: /Opus 4\.8/ });
    await openModelOptionsPanel(row);

    const secondaryPanel = await screen.findByTestId('model-options-floating-panel');
    const positioner = secondaryPanel.closest<HTMLElement>('[data-radix-popper-content-wrapper]');
    expect(positioner).not.toBeNull();
    expect(positioner?.parentElement).toBe(document.body);
    expect(positioner?.style.position).toBe('fixed');
    expect(positioner?.style.left).toBe('120px');
    expect(positioner?.style.top).toBe('24px');
    // Electron app-region 依赖布局矩形，定位层不能通过 translate 重新定位；这里只守护
    // no-translate 行为，不锁定 jsdom 对空 transform 的具体序列化。
    expect(positioner?.style.transform ?? '').not.toMatch(/translate/);
    expect(
      (positioner?.style as CSSStyleDeclaration & { WebkitAppRegion: string }).WebkitAppRegion,
    ).toBe('no-drag');
    expect(secondaryPanel.className).toContain('overflow-hidden');
    expect(secondaryPanel.className).not.toContain('max-h-[');
    expect(secondaryPanel.className).not.toContain('overflow-y-auto');

    const floatingOptions = floatingOptionsForReference(row);
    expect(floatingOptions).toMatchObject({
      strategy: 'fixed',
      placement: 'left',
      transform: false,
      open: true,
    });
    expect(floatingOptions.elements.reference).toBe(row);
    const floatingElement = document.createElement('div');
    const cleanup = floatingOptions.whileElementsMounted(row, floatingElement, vi.fn());
    // autoUpdate 必须绑定当前行与浮层元素；按参数匹配，避免其它重渲染的调用顺序影响断言。
    const autoUpdateCall = floatingUiMocks.autoUpdate.mock.calls.findLast(
      (call: unknown[]) => call[0] === row && call[1] === floatingElement,
    );
    expect(autoUpdateCall).toEqual([
      row,
      floatingElement,
      expect.any(Function),
      { animationFrame: false },
    ]);
    cleanup();

    // middleware 参数保留左侧贴边、碰撞留白和可用高度回归；按参数匹配而非取最后调用，
    // 避免 React 并发重渲染改变 mock 调用顺序。
    const offsetOptions = floatingUiMocks.offset.mock.calls
      .map(([call]) => call)
      .findLast(
        (call) =>
          (call as { mainAxis?: number; alignmentAxis?: number })?.mainAxis === 8 &&
          (call as { mainAxis?: number; alignmentAxis?: number })?.alignmentAxis === 0,
      );
    expect(offsetOptions).toEqual({ mainAxis: 8, alignmentAxis: 0 });
    const shiftOptions = floatingUiMocks.shift.mock.calls
      .map(([call]) => call)
      .findLast(
        (call) =>
          (call as { mainAxis?: boolean; crossAxis?: boolean; padding?: number })?.mainAxis ===
            true &&
          (call as { mainAxis?: boolean; crossAxis?: boolean; padding?: number })?.crossAxis ===
            false &&
          (call as { mainAxis?: boolean; crossAxis?: boolean; padding?: number })?.padding === 8,
      );
    expect(shiftOptions).toEqual(
      expect.objectContaining({
        mainAxis: true,
        crossAxis: false,
        limiter: floatingUiMocks.limitShiftResult,
        padding: 8,
        boundary: [],
        altBoundary: false,
      }),
    );
    const flipOptions = floatingUiMocks.flip.mock.calls
      .map(([call]) => call)
      .findLast(
        (call) =>
          (call as { padding?: number; boundary?: Element[]; altBoundary?: boolean })?.padding ===
            8 &&
          Array.isArray(
            (call as { padding?: number; boundary?: Element[]; altBoundary?: boolean })?.boundary,
          ) &&
          (call as { padding?: number; boundary?: Element[]; altBoundary?: boolean })?.boundary
            ?.length === 0 &&
          (call as { padding?: number; boundary?: Element[]; altBoundary?: boolean })
            ?.altBoundary === false,
      );
    expect(flipOptions).toEqual({ padding: 8, boundary: [], altBoundary: false });
    const sizeOptions = sizeOptionsForFloatingPanel();
    sizeOptions.apply({ elements: { floating: floatingElement }, availableHeight: 180 });
    expect(floatingElement.style.getPropertyValue('--radix-popover-content-available-height')).toBe(
      '180px',
    );

    const panelOptions = within(secondaryPanel).getAllByRole('option');
    const firstPanelOption = panelOptions[0];
    const lastPanelOption = panelOptions.at(-1);
    expect(lastPanelOption).toBeDefined();
    lastPanelOption?.focus();
    fireEvent.keyDown(lastPanelOption as HTMLElement, { key: 'Tab' });
    expect(document.activeElement).toBe(firstPanelOption);
    fireEvent.keyDown(firstPanelOption, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(lastPanelOption);

    fireEvent.keyDown(row, { key: 'Escape' });
    // Escape 关闭的是行级浮层，一级模型列表仍保持打开；等待两个最终 DOM 状态而非依赖
    // keydown 后 React 同步 flush 的具体顺序。
    await waitFor(() => {
      expect(screen.queryByTestId('model-options-floating-panel')).toBeNull();
      expect(screen.getByRole('listbox', { name: '模型列表' })).toBeTruthy();
    });
  });

  it('refreshes the create-agent floating anchor after search remounts the active model row', async () => {
    renderSelector({ visualVariant: 'create-agent', useMorphPopover: true });
    await openDropdown();

    const searchInput = await waitForSearchInputFocus();

    const modelList = screen.getByRole('listbox', { name: '模型列表' });
    const originalRow = within(modelList).getByRole('option', { name: /Opus 4\.8/ });
    await openModelOptionsPanel(originalRow);
    await screen.findByTestId('model-options-floating-panel');

    const originalFloatingOptions = floatingOptionsForReference(originalRow);
    expect(originalFloatingOptions.elements.reference).toBe(originalRow);

    await act(async () => {
      fireEvent.change(searchInput, { target: { value: 'qwen' } });
    });
    // 搜索过滤会卸载旧行，行级浮层必须随之关闭，不能继续引用 detached DOM；这是行为契约，
    // 不依赖 useFloating 的渲染/调用次数。
    await waitFor(() => {
      expect(originalRow.isConnected).toBe(false);
      expect(screen.queryByTestId('model-options-floating-panel')).toBeNull();
    });

    await act(async () => {
      fireEvent.change(searchInput, { target: { value: '' } });
    });
    // 清空搜索会重新挂载新行，但旧 editing 状态不能让浮层自动复活或把新行误标 active。
    await waitFor(() => {
      const restoredRow = within(modelList).getByRole('option', { name: /Opus 4\.8/ });
      expect(restoredRow).not.toBe(originalRow);
      expect(restoredRow.getAttribute('data-model-options-active')).toBeNull();
      expect(screen.queryByTestId('model-options-floating-panel')).toBeNull();
    });
    const restoredRow = within(modelList).getByRole('option', { name: /Opus 4\.8/ });

    await openModelOptionsPanel(restoredRow);
    await screen.findByTestId('model-options-floating-panel');

    const restoredFloatingOptions = floatingOptionsForReference(restoredRow);
    expect(restoredFloatingOptions.elements.reference).toBe(restoredRow);
    expect(restoredFloatingOptions.elements.reference.isConnected).toBe(true);
  });

  it('keeps the existing Radix secondary popover outside the create-agent variant', async () => {
    renderSelector();
    await openDropdown();

    const popover = screen.getByTestId('model-options-popover');
    const row = within(popover).getByRole('option', { name: /Opus 4\.8/ });
    await act(async () => {
      fireEvent.pointerEnter(row);
    });

    const details = screen.getByRole('group', { name: /Opus 4\.8/ });
    const secondaryPanel = details.closest('[data-testid="model-options-popover"]');
    expect(secondaryPanel?.getAttribute('data-collision-padding-top')).toBe('8');
    expect(screen.queryByTestId('model-options-floating-panel')).toBeNull();
  });

  it('does not mark another account selected when the stored source is disconnected', async () => {
    const modelId = 'claude-fable-5';
    const model = {
      id: modelId,
      name: 'Fable 5',
      contextWindow: 200000,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    };
    providersRef.providers = [
      {
        id: 'anthropic',
        name: 'Anthropic',
        source: 'builtin',
        agents: ['claude-code'],
        auth: { method: 'oauth' },
        routing: { 'claude-code': {} },
        connected: false,
        models: { 'claude-code': [model] },
      },
      {
        id: 'xd',
        name: 'Cindy AI',
        source: 'builtin',
        agents: ['claude-code'],
        auth: { method: 'api-key' },
        routing: { 'claude-code': {} },
        connected: true,
        models: { 'claude-code': [model] },
      },
    ] as unknown[];
    const onProviderChange = vi.fn();

    renderSelector({
      modelId,
      effort: 'high',
      currentProviderId: 'anthropic',
      sourceDisconnected: true,
      reselectEmitsChange: true,
      onProviderChange,
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /已断开/ }));
    });

    const popover = screen.getByTestId('model-options-popover');
    const xdGroup = within(popover).getByRole('group', { name: 'Cindy AI' });
    const fallbackRow = within(xdGroup).getByRole('option', { name: /Fable 5/ });
    expect(fallbackRow.getAttribute('aria-selected')).toBe('false');

    fireEvent.click(fallbackRow);
    expect(onProviderChange).toHaveBeenCalledWith('xd', modelId, 'high');
    // This is a new account selection, not a click on the currently selected row.
    expect(screen.queryByRole('group', { name: /Fable 5/ })).toBeNull();
  });

  it('returns the target provider effort for the same model id', async () => {
    const modelId = 'shared-model';
    const anthropicModel = {
      id: modelId,
      name: 'Shared Model',
      contextWindow: 200000,
      efforts: ['low', 'high'],
      defaultEffort: 'high',
    };
    const xdModel = {
      ...anthropicModel,
      efforts: ['low'],
      defaultEffort: 'low',
    };
    providersRef.providers = [
      {
        ...(providersRef.DEFAULT_PROVIDERS[0] as Record<string, unknown>),
        models: { 'claude-code': [anthropicModel] },
      },
      {
        id: 'xd',
        name: 'Cindy AI',
        source: 'builtin',
        agents: ['claude-code'],
        auth: { method: 'api-key' },
        routing: { 'claude-code': {} },
        connected: true,
        models: { 'claude-code': [xdModel] },
      },
    ] as unknown[];
    const onProviderChange = vi.fn();

    try {
      renderSelector({ modelId, effort: 'high', currentProviderId: 'anthropic', onProviderChange });
      await openDropdown();
      const xdGroup = within(screen.getByTestId('model-options-popover')).getByRole('group', {
        name: 'Cindy AI',
      });
      fireEvent.click(within(xdGroup).getByRole('option', { name: /Shared Model/ }));
      expect(onProviderChange).toHaveBeenCalledWith('xd', modelId, 'low');
    } finally {
      providersRef.providers = providersRef.DEFAULT_PROVIDERS;
    }
  });

  it('does not render group headings in flat mode (no onProviderChange)', async () => {
    renderSelector({ currentProviderId: undefined, onProviderChange: undefined });
    await openDropdown();
    const popover = screen.getByTestId('model-options-popover');
    expect(within(popover).queryAllByRole('group')).toHaveLength(0);
  });

  it('renders separator between groups but not before the first', async () => {
    renderSelector();
    await openDropdown();
    const popover = screen.getByTestId('model-options-popover');
    const groups = within(popover).getAllByRole('group');
    expect(groups).toHaveLength(2);
    const firstGroupSeparators = groups[0].querySelectorAll('[class*="h-px"]');
    expect(firstGroupSeparators).toHaveLength(0);
  });

  it('truncates long provider names', async () => {
    providersRef.providers = [
      {
        id: 'long-name-provider',
        name: 'A Very Long Provider Name That Should Definitely Be Truncated In The Dropdown',
        source: 'user',
        agents: ['claude-code'],
        auth: { method: 'api-key' },
        routing: { 'claude-code': {} },
        connected: true,
        models: {
          'claude-code': [
            {
              id: 'some-model',
              name: 'Some Model',
              contextWindow: 100000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      },
    ] as unknown[];
    renderSelector({ modelId: 'some-model', currentProviderId: 'long-name-provider' });
    await openDropdown();
    const popover = screen.getByTestId('model-options-popover');
    const heading = within(popover).getByText(/A Very Long Provider Name/);
    expect(heading.className).toContain('truncate');
  });
});

/**
 * composer pill 的引擎表达(model-selector-unified §1.1,Chris 2026-08-12 裁决 / bug7)。
 *
 * 旧形态把 harness 名字写成文本前缀:「Codex · GPT-5.6-Luna · 最高」—— 三段并列,
 * 用户第一眼读到的是 harness 而不是模型。新形态只在 composer 生效:模型名在前,
 * 引擎小标与深度档字挨在一起收尾;其余 7 个入口(scheduler / IM / Hook / Subagent /
 * Worker / GhostErrand / 设置)不传 engineMarkVendor,展示逐像素不变。
 */
describe('ModelSelector composer pill 引擎小标', () => {
  const triggerOf = (): HTMLElement => screen.getByRole('button', { name: /Select model/ });

  /** 让 trigger 拿到真实的模型名与档位(默认 harness 恒是占位符,见 visibleModelsRef)。 */
  const withRealModel = (): void => {
    visibleModelsRef.models = [
      {
        id: 'claude-opus-4-8',
        displayName: 'Opus 4.8',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        contextWindow: 200000,
      },
    ];
  };

  it('传 engineMarkVendor 时用小标取代 harness 名字文本', () => {
    renderSelector({
      engineMarkVendor: 'codex',
      agentIdentity: { vendorKey: 'codex', state: 'current' },
    });
    const trigger = triggerOf();
    expect(trigger.querySelector('[data-composer-engine-mark="codex"]')).toBeTruthy();
    // 名字文本不再出现在 pill 上(但仍留在 title / aria-label 里,读屏与 hover 不丢信息)。
    expect(trigger.textContent).not.toContain('Codex');
    expect(trigger.getAttribute('title')).toContain('Codex');
    expect(trigger.getAttribute('aria-label')).toContain('Codex');
  });

  it('小标紧跟模型名之后、深度档字之前(图标与档字成组收尾)', () => {
    withRealModel();
    renderSelector({
      engineMarkVendor: 'codex',
      agentIdentity: { vendorKey: 'codex', state: 'current' },
    });
    const trigger = triggerOf();
    const mark = trigger.querySelector('[data-composer-engine-mark="codex"]') as HTMLElement;
    const modelName = within(trigger).getByText('Opus 4.8');
    const effort = within(trigger).getByText('最高');
    // Node.DOCUMENT_POSITION_FOLLOWING = 4
    expect(modelName.compareDocumentPosition(mark) & 4).toBeTruthy();
    expect(mark.compareDocumentPosition(effort) & 4).toBeTruthy();
  });

  it('窄工具条下先截模型名,小标与档字保留', () => {
    withRealModel();
    renderSelector({
      engineMarkVendor: 'codex',
      agentIdentity: { vendorKey: 'codex', state: 'current' },
      compactToolbar: true,
    });
    const trigger = triggerOf();
    expect(trigger.querySelector('[data-composer-engine-mark="codex"]')).toBeTruthy();
    expect(within(trigger).getByText('最高')).toBeTruthy();
    expect(within(trigger).getByText('Opus 4.8').className).toContain('truncate');
  });

  it('不传 engineMarkVendor 的入口维持名字文本形态(其余 7 个消费者不受影响)', () => {
    renderSelector({ agentIdentity: { vendorKey: 'codex', state: 'current' } });
    const trigger = triggerOf();
    expect(trigger.querySelector('[data-composer-engine-mark]')).toBeNull();
    expect(trigger.textContent).toContain('Codex');
  });

  // 2026-11-27 回归：草稿指向被合并进供应商路由的分享/远端成员、但 draft.modelGroup 为空时，
  // 按钮与选择器必须与发送期的 implicitSourceRouteSelection 一致，不能先提示「Agent 在分享上运行」
  // 发出后又被智能路由切到本地来源；用户隐藏该路由后恢复按原分享来源展示。
  it('shows routeDecides on trigger when draft holds a shared member of an active source route without explicit active group', () => {
    const shareDeviceId = 'share:yan-1';
    const makeConfig = (hidden = false) => ({
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI-local',
        strategy: 'expiring' as const,
        auto: true as const,
        ...(hidden ? { hidden: true as const } : {}),
        sources: [{ providerId: 'openai-local' }, { providerId: 'openai', agentDeviceId: shareDeviceId }],
      }],
      routes: [{
        id: 'src:gpt-6.1-sol',
        name: 'GPT-6.1-Sol',
        strategy: 'expiring' as const,
        parent: { id: 'auto:openai', name: 'OpenAI-local' },
        ...(hidden ? { hidden: true as const } : {}),
        candidates: [
          { agentKind: 'codex' as const, providerId: 'openai-local', model: 'gpt-6.1-sol' },
          { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6.1-sol', agentDeviceId: shareDeviceId },
        ],
      }],
    });
    const sharedDraftProps = {
      modelId: 'gpt-6.1-sol',
      currentProviderId: 'openai',
      agentDevice: { deviceId: shareDeviceId, name: '来自 yan 的分享' },
      remoteAgent: {
        devices: [{ deviceId: shareDeviceId, name: '来自 yan 的分享', online: true }],
        selectedDeviceId: shareDeviceId,
        onSelectLocal: vi.fn(),
        onSelectDevice: vi.fn(),
      },
    };
    const first = renderSelector({
      ...sharedDraftProps,
      vendorKey: 'codex',
      modelGroups: { config: makeConfig(false), active: null, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(triggerOf().getAttribute('title')).toContain('modelGroups.picker.routeDecides');
    expect(triggerOf().getAttribute('title')).not.toContain('来自 yan 的分享');
    first.unmount();

    renderSelector({
      ...sharedDraftProps,
      vendorKey: 'codex',
      modelGroups: { config: makeConfig(true), active: null, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(triggerOf().getAttribute('title')).toContain('newChat.modelSelector.trigger.agentDevice');
    expect(triggerOf().getAttribute('title')).not.toContain('modelGroups.picker.routeDecides');
  });

  // 2026-11-27 回归：草稿处于未隐藏的供应商路由下时，即使当前记着的单个成员被标记 sourceDisconnected，
  // 发送时仍由路由切到其他可用成员，按钮不应误报整条「已断开」错误态。
  it('suppresses false disconnected badge on trigger when draft is covered by an active source route', () => {
    const config = {
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring' as const,
        auto: true as const,
        sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }],
      }],
      routes: [{
        id: 'src:gpt-6',
        name: 'GPT-6',
        strategy: 'expiring' as const,
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6' },
          { agentKind: 'codex' as const, providerId: 'byok-1', model: 'gpt-6' },
        ],
      }],
    };
    const active = renderSelector({
      modelId: 'gpt-6',
      currentProviderId: 'openai',
      vendorKey: 'codex',
      sourceDisconnected: true,
      modelGroups: { config, active: { type: 'route', id: 'src:gpt-6' }, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(triggerOf().getAttribute('title')).not.toContain('已断开');
    expect(triggerOf().getAttribute('title')).toContain('modelGroups.picker.routeDecides');
    active.unmount();

    renderSelector({
      modelId: 'gpt-6',
      currentProviderId: 'openai',
      vendorKey: 'codex',
      sourceDisconnected: true,
      modelGroups: { config: { ...config, sourceRoutes: [{ ...config.sourceRoutes[0], hidden: true }], routes: [{ ...config.routes[0], hidden: true }] }, active: null, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(screen.getByRole('button').getAttribute('title')).toContain('已断开');
  });
});

// Unit / engineering conventions §7: the actual picker must keep its row
// positions if local priorities arrive while it is open. Two models suffice.
it('applies late Auto priorities on the next opening without moving visible rows', async () => {
  const models = [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }]
    .map((model) => ({ ...model, efforts: [], defaultEffort: null }));
  providersRef.providers = [{
    id: 'openai', name: 'OpenAI', source: 'builtin', connected: true,
    agents: ['codex'], models: { codex: models }, routing: { codex: { enabled: true } },
  }];
  const config: ModelGroupsConfig = {
    sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI Auto', strategy: 'expiring', auto: true, sources: [{ providerId: 'openai' }] }],
    routes: models.map(({ id, name }) => ({
      id: 'src:' + id, name, strategy: 'expiring',
      parent: { id: 'auto:openai', name: 'OpenAI Auto' },
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: id }],
    })),
  };
  const props = { modelId: 'model-a', currentProviderId: 'openai', vendorKey: 'codex' as const,
    effort: '', onModelChange: vi.fn(), onEffortChange: vi.fn(), remoteAgent: undefined, onUnifiedSelect: vi.fn() };
  const picker = (next: ModelGroupsConfig) => <ModelSelectorContent purpose="chat" {...props}
    modelGroups={{ config: next, active: null, onSelect: vi.fn(), onAttach: vi.fn() }} />;
  const rowLabels = () => {
    const autoGroup = document.querySelector<HTMLElement>('[data-group-provider="sroute:auto:openai"]')?.closest<HTMLElement>('[role="group"]');
    return (autoGroup ? within(autoGroup).getAllByRole('option') : screen.getAllByRole('option'))
      .map((row) => row.textContent?.match(/Model [AB]/)?.[0]).filter(Boolean);
  };

  const warmConfig = { ...config, autoModelPriorities: { 'model-b': 1 } };
  const get = vi.fn(async () => warmConfig);
  (window as unknown as { electronAPI: unknown }).electronAPI = { modelGroups: { get } };
  const view = render(picker(config));
  expect(rowLabels()).toEqual(['Model A', 'Model B']);
  await waitFor(() => expect(get).toHaveBeenCalledOnce());
  view.rerender(picker(warmConfig));
  expect(rowLabels()).toEqual(['Model A', 'Model B']);
  view.unmount();
  render(picker(warmConfig));
  expect(rowLabels()).toEqual(['Model B', 'Model A']);
});

/**
 * 用户建的路由：保存下来的选择显示路由名与推理强度，不被预览命中的插件引擎盖掉。
 * 回归(2026-11-29)：设置里选「大神」后，路由此刻挑中插件引擎里的模型，按钮被引擎那一支盖成
 * 「Gemini 4 Neon · 高」，看起来像选的是具体模型。
 * unit：真实 ModelSelector 入口，按钮文字是用户直接看到的结果。
 */
describe('saved user routes', () => {
  const routeConfig: ModelGroupsConfig = {
    routes: [{
      id: 'dashen',
      name: '大神',
      strategy: 'expiring',
      effort: 'high',
      candidates: [
        { agentKind: 'acp', providerId: 'acp-plugin:antigravity', model: 'gemini-4-neon' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-4-8' },
      ],
    }],
  };

  it('labels a saved route by its name and effort even when it currently resolves to a plugin engine', () => {
    renderSelector({
      triggerVariant: 'field',
      modelGroups: { config: routeConfig, active: { type: 'route', id: 'dashen' }, onSelect: vi.fn() },
      pluginEngines: {
        engines: [],
        active: { providerId: 'acp-plugin:antigravity', modelId: 'gemini-4-neon' },
        onSelect: vi.fn(),
      },
    });
    const trigger = screen.getByRole('button', { name: /大神/ });
    expect(trigger.textContent).toContain('大神');
    expect(trigger.querySelector('[data-model-group-trigger-effort]')?.textContent).toBeTruthy();
    expect(trigger.textContent).not.toContain('gemini-4-neon');
  });

  // model-groups.md §推理强度：按钮显示所有启用来源共同的档位。旧用例只覆盖路由本身设档；
  // 最小回归输入是路由未设档、两个来源都设 low。unit：从真实 ModelSelector 读取按钮。
  it('shows the sources’ common effort on a saved route without a route default', () => {
    const route = routeConfig.routes[0];
    renderSelector({
      modelGroups: {
        config: { routes: [{ ...route, effort: undefined, candidates: route.candidates.map((candidate) => ({ ...candidate, effort: 'low' })) }] },
        active: { type: 'route', id: route.id },
        onSelect: vi.fn(),
      },
    });
    const trigger = screen.getByRole('button', { name: /大神/ });
    expect(trigger.querySelector('[data-model-group-trigger-effort]')?.textContent).toBe('low');
  });

  // 2026-11-29 用户裁决「只改这一个任务」：草稿选中路由时调的是这个任务的推理强度，按钮跟着写它，路由本身不动。
  // 2026-11-30 入口从面板底栏的拉杆挪到胶囊右侧的强度按钮（底栏不再放拉杆）。
  // 最小失败输入：输入框形态（useMorphPopover + showEffortShortcut）选中「大神」，点强度按钮后 ArrowRight。
  it('lets a route draft set its own effort from the effort button and shows it on the button', async () => {
    const onChange = vi.fn();
    const routeDraft = (value: string | null, shortcut: boolean) => renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      ...(shortcut ? { useMorphPopover: true, showEffortShortcut: true } : {}),
      modelGroups: { config: routeConfig, active: { type: 'route', id: 'dashen' }, onSelect: vi.fn(), taskEffort: { value, onChange } },
    });
    const effortOf = () => screen.getByRole('button', { name: /大神/ }).querySelector('[data-model-group-trigger-effort]')?.textContent;
    // 不拆出强度按钮的入口：强度写在胶囊里，记下路由自己的写法。
    const plain = routeDraft(null, false);
    const routeLabel = effortOf();
    plain.unmount();
    const view = routeDraft(null, true);
    const effortButton = document.querySelector('[data-composer-effort-trigger]') as HTMLElement;
    expect(effortButton).toBeTruthy();
    await act(async () => fireEvent.click(effortButton));
    const slider = await waitFor(() => {
      const found = document.querySelector('[data-effort-quick-menu] [role="slider"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    // 路由只有强度，没有速度档。
    expect(document.querySelector('[data-effort-quick-menu] [role="radio"]')).toBeNull();
    await act(async () => fireEvent.keyDown(slider, { key: 'ArrowRight' }));
    expect(onChange).toHaveBeenLastCalledWith('xhigh');
    view.unmount();
    routeDraft('low', false);
    expect(effortOf()).toBeTruthy();
    expect(effortOf()).not.toBe(routeLabel);
  });

  // 2026-12-02 用户裁决：自定义智能路由托管态（含内置模型与插件引擎）收起态显示 `路由名 (极简模型短名)`，
  // 拆出仅含思考强度的快捷按钮，调整思考强度直接走会话/插件引擎回调且带作用域提示；展开后选中路由行尾同样带统一强度按钮。
  it('shows compact model name in parens and unified effort controls for settled custom managed routes (builtin and plugin engine)', async () => {
    const onEffortChange = vi.fn();
    const onPluginEffort = vi.fn();
    const selection = { type: 'route' as const, id: 'dashen' };

    const builtinView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      effort: 'medium',
      onEffortChange,
      modelGroups: {
        config: routeConfig,
        active: selection,
        managedMeta: { selection, routeName: '大神', autoSwitch: true },
        onSelect: vi.fn(),
      },
    });
    const builtinTrigger = screen.getByRole('button', { name: /大神/ });
    expect(builtinTrigger.querySelector('[data-model-group-trigger-model]')?.textContent).toBe('(Opus 4.8)');
    const effortBtn = document.querySelector('[data-composer-effort-trigger]') as HTMLElement;
    expect(effortBtn).toBeTruthy();
    await act(async () => fireEvent.click(effortBtn));
    const slider = await waitFor(() => {
      const found = document.querySelector('[data-effort-quick-menu] [role="slider"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(document.querySelector('[data-effort-quick-menu] [role="radio"]')).toBeNull();
    expect(document.querySelector('[data-effort-quick-hint]')?.textContent).toBeTruthy();
    await act(async () => fireEvent.keyDown(slider, { key: 'ArrowRight' }));
    expect(onEffortChange).toHaveBeenCalledWith('high');
    // 打开主面板：选中的自定义路由行尾同样带统一快捷按钮。
    await act(async () => fireEvent.click(builtinTrigger));
    await waitFor(() => {
      expect(document.querySelector('[data-model-group="route:dashen"] [data-model-group-row-effort]')).toBeTruthy();
    });
    builtinView.unmount();

    // 插件引擎托管态（如 Antigravity Gemini 4 Neon）：同样显示 (Gemini 4 Neon) 并通过 onSelectEffort 调强度。
    const agyEngine = {
      key: 'antigravity:agy',
      ghostId: 'antigravity',
      harnessId: 'agy',
      providerId: 'acp-plugin:antigravity',
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [{ id: 'gemini-4-neon', displayName: 'Google Gemini 4 Neon (Thinking)', efforts: ['low' as const, 'medium' as const, 'high' as const] }],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: true,
    };
    renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      modelGroups: {
        config: routeConfig,
        active: selection,
        managedMeta: { selection, routeName: '大神', autoSwitch: true },
        onSelect: vi.fn(),
      },
      pluginEngines: {
        engines: [agyEngine],
        active: null,
        onSelect: vi.fn(),
      },
      pluginEngineSession: {
        engine: agyEngine,
        engineName: 'Antigravity',
        providerId: 'acp-plugin:antigravity',
        modelId: 'gemini-4-neon',
        effort: 'medium',
        onSelectModel: vi.fn(),
        onSelectEffort: onPluginEffort,
      },
    });
    const pluginTrigger = screen.getByRole('button', { name: /大神/ });
    expect(pluginTrigger.querySelector('[data-model-group-trigger-model]')?.textContent).toBe('(Gemini 4 Neon)');
    const pluginEffortBtn = document.querySelector('[data-composer-effort-trigger]') as HTMLElement;
    await act(async () => fireEvent.click(pluginEffortBtn));
    const pluginSlider = await waitFor(() => {
      const found = document.querySelector('[data-effort-quick-menu] [role="slider"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    await act(async () => fireEvent.keyDown(pluginSlider, { key: 'ArrowRight' }));
    expect(onPluginEffort).toHaveBeenCalledWith('high');
  });

  // 规则依据：docs/product-rules/model-groups.md — 仅调插件模型强度时必须保留已选的合并路由，
  // 而在合并路由下操作具体成员行时须解绑并钉选具体成员。
  // 覆盖缺口：此前无用例覆盖合并插件引擎路由草稿通过胶囊右侧快捷按钮或面板内行尾滑杆调强度的路由分派。
  // 最小失败输入：草稿选中合并插件引擎路由 `src:antigravity|gemini-4-neon`（2 个成员源），分别从收起态
  // 快捷按钮、面板合并行、面板具体成员行调强度；tier: unit（真实 ModelSelector 渲染入口）。
  it('routes merged plugin engine effort adjustments through onSelectEffort without detaching the merged route, and detaches only from a concrete member row', async () => {
    const agyLocal = {
      key: 'antigravity:agy',
      ghostId: 'antigravity',
      harnessId: 'agy',
      providerId: 'acp-plugin:antigravity:agy',
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low' as const, 'medium' as const, 'high' as const], defaultEffort: 'medium' as const }],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: true,
    };
    const agySeoul = {
      ...agyLocal,
      deviceId: 'dev-seoul',
      deviceName: '首尔桌面',
    };
    const mergedPluginConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:antigravity',
        name: 'Antigravity',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'dev-seoul' },
          { providerId: 'acp-plugin:antigravity:agy' },
        ],
      }],
      routes: [{
        id: 'src:antigravity|gemini-4-neon',
        name: 'Gemini 4 Neon',
        strategy: 'expiring',
        parent: { id: 'auto:antigravity', name: 'Antigravity' },
        candidates: [
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon', agentDeviceId: 'dev-seoul' },
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
        ],
      }],
    };
    const onSelect = vi.fn();
    const onSelectEffort = vi.fn();
    const onAttach = vi.fn();

    const view = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      onUnifiedSelect: vi.fn(),
      modelGroups: {
        config: mergedPluginConfig,
        active: { type: 'route', id: 'src:antigravity|gemini-4-neon' },
        onSelect: vi.fn(),
        onAttach,
      },
      pluginEngines: {
        engines: [agyLocal, agySeoul],
        active: { providerId: 'acp-plugin:antigravity:agy', deviceId: 'dev-seoul', modelId: 'gemini-4-neon', effort: 'medium' },
        onSelect,
        onSelectEffort,
      },
    });

    // 1. 收起态胶囊右侧快捷按钮：直走 onSelectEffort，不触发 onSelect（保留 modelGroup / sourcePinned）。
    const effortBtn = document.querySelector('[data-composer-effort-trigger]') as HTMLElement;
    expect(effortBtn).toBeTruthy();
    await act(async () => fireEvent.click(effortBtn));
    const quickSlider = await waitFor(() => {
      const found = document.querySelector('[data-effort-quick-menu] [role="slider"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    await act(async () => fireEvent.keyDown(quickSlider, { key: 'ArrowRight' }));
    expect(onSelectEffort).toHaveBeenCalledExactlyOnceWith({
      providerId: 'acp-plugin:antigravity:agy',
      deviceId: 'dev-seoul',
      modelId: 'gemini-4-neon',
      effort: 'high',
    });
    expect(onSelect).not.toHaveBeenCalled();
    view.unmount();

    // 2. 打开主面板，在合并路由行调强度：把虚拟 sroute: 还原为真实候选后走 onSelectEffort，并继续挂接合并路由。
    onSelectEffort.mockClear();
    onAttach.mockClear();
    render(
      <ModelSelectorContent
        purpose="chat"
        modelId="claude-opus-4-8"
        currentProviderId="anthropic"
        vendorKey="cc"
        effort="high"
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        remoteAgent={undefined}
        onUnifiedSelect={vi.fn()}
        modelGroups={{
          config: mergedPluginConfig,
          active: { type: 'route', id: 'src:antigravity|gemini-4-neon' },
          onSelect: vi.fn(),
          onAttach,
        }}
        pluginEngines={{
          engines: [agyLocal, agySeoul],
          active: { providerId: 'acp-plugin:antigravity:agy', deviceId: 'dev-seoul', modelId: 'gemini-4-neon', effort: 'medium' },
          onSelect,
          onSelectEffort,
        }}
      />,
    );
    const mergedRow = await waitFor(() => {
      const section = document.querySelector<HTMLElement>('[data-plugin-engines-section]');
      expect(section).toBeTruthy();
      const options = within(section!).getAllByRole('option');
      const found = options.find((el) => el.textContent?.includes('Gemini 4 Neon'));
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    const mergedCustomize = mergedRow.querySelector<HTMLElement>('[data-row-quick-config], [data-row-customize]');
    expect(mergedCustomize).toBeTruthy();
    await act(async () => fireEvent.click(mergedCustomize!));
    const mergedSlider = await waitFor(() => {
      const sliders = Array.from(document.querySelectorAll<HTMLElement>('[role="slider"]'));
      expect(sliders.length).toBeGreaterThan(0);
      return sliders[sliders.length - 1]!;
    });
    await act(async () => fireEvent.keyDown(mergedSlider, { key: 'ArrowRight' }));
    expect(onSelectEffort).toHaveBeenCalledWith({
      providerId: 'acp-plugin:antigravity:agy',
      deviceId: 'dev-seoul',
      modelId: 'gemini-4-neon',
      effort: 'high',
    });
    expect(onAttach).toHaveBeenCalledWith({ type: 'route', id: 'src:antigravity|gemini-4-neon' });
    expect(onSelect).not.toHaveBeenCalled();

    // 3. 在面板的具体成员源 tab 下调强度：显式拉出该成员单用，应走 onSelect 解绑合并路由而非 onSelectEffort。
    onSelectEffort.mockClear();
    onAttach.mockClear();
    const memberTab = document.querySelector<HTMLElement>('[data-rail-item="plugin-engine:dev-seoul:acp-plugin:antigravity:agy"]');
    expect(memberTab).toBeTruthy();
    await act(async () => fireEvent.click(memberTab!));
    const concreteCustomize = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-plugin-engines-section] [role="option"] [data-row-quick-config], [data-plugin-engines-section] [role="option"] [data-row-customize]');
      expect(found).toBeTruthy();
      return found!;
    });
    await act(async () => fireEvent.click(concreteCustomize));
    const concreteSlider = await waitFor(() => {
      const sliders = Array.from(document.querySelectorAll<HTMLElement>('[role="slider"]'));
      expect(sliders.length).toBeGreaterThan(0);
      return sliders[sliders.length - 1]!;
    });
    await act(async () => fireEvent.keyDown(concreteSlider, { key: 'ArrowRight' }));
    expect(onSelect).toHaveBeenCalledWith({
      providerId: 'acp-plugin:antigravity:agy',
      deviceId: 'dev-seoul',
      modelId: 'gemini-4-neon',
      effort: 'high',
    });
    expect(onSelectEffort).not.toHaveBeenCalled();
  });

  /*
   * 测试价值
   * - 生产入口与可观察结果：真实 ModelSelector 在进行中任务暂存合并供应商路由(pendingSwitch: true, deferredEffort: 'medium')
   *   时的下拉面板选中行、行尾力度胶囊、调档回调(taskEffort: true)与旧模型隔离。
   * - Bug／规则依据：2026-12-02 用户反馈「现在选到了，但模型我想选中，总是回到高」——#14603 修好收起态胶囊后，展开面板仍读旧引擎或
   *   running.effort，导致合并插件路由(sroute:auto:antigravity)与合并内置路由(sroute:auto:openai)在菜单内跳回默认高档、
   *   丢失选中态，且就地调档缺少 taskEffort: true。遵循 DESIGN.md §4 Select & Dropdown 与 model-selector-unified.md。
   * - 现有覆盖缺口：此前 #14603 用例只断言收起态 trigger，未展开菜单核对合并插件行与合并内置行的选中态、力度与调档参数。
   * - 最小失败输入：1) Codex 或运行中 ACP(默认 high) 任务暂存 sroute:auto:antigravity + deferredEffort: 'medium'；
   *   2) ACP 任务暂存 sroute:auto:openai + deferredEffort: 'medium'。tier: unit(jsdom)。
   */
  it('preserves pending merged plugin and built-in route selection and deferred effort in the open dropdown', async () => {
    const agyLocal = {
      key: 'antigravity:agy',
      ghostId: 'antigravity',
      harnessId: 'agy',
      providerId: 'acp-plugin:antigravity:agy',
      name: 'Antigravity-HH',
      availability: { state: 'available' as const },
      models: [
        {
          id: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          efforts: ['low' as const, 'medium' as const, 'high' as const],
          defaultEffort: 'high' as const,
          declaredDefaultEffort: 'high' as const,
        },
        {
          id: 'claude-opus-5',
          displayName: 'Claude Opus 5',
          efforts: ['low' as const, 'medium' as const, 'high' as const],
          defaultEffort: 'high' as const,
          declaredDefaultEffort: 'high' as const,
        },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: true,
    };
    const agyRemote = { ...agyLocal, deviceId: 'cloud-sg', deviceName: '新加坡云', name: 'Antigravity_新加坡云' };
    const mergedPluginCfg: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:antigravity',
        name: 'Antigravity',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId: agyLocal.providerId },
          { providerId: agyLocal.providerId, agentDeviceId: 'cloud-sg' },
        ],
      }],
      routes: [
        {
          id: 'src:neon',
          name: 'Gemini 4 Neon',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp', providerId: agyLocal.providerId, model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId: agyLocal.providerId, agentDeviceId: 'cloud-sg', model: 'gemini-4-neon' },
          ],
        },
        {
          id: 'src:opus',
          name: 'Claude Opus 5',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp', providerId: agyLocal.providerId, model: 'claude-opus-5' },
            { agentKind: 'acp', providerId: agyLocal.providerId, agentDeviceId: 'cloud-sg', model: 'claude-opus-5' },
          ],
        },
      ],
    };

    const onPickMerged = vi.fn(async () => true);
    const pendingSelection = { type: 'route' as const, id: 'src:neon' };
    // 场景 A：任务当前跑在 Antigravity(默认 high, effort 未单独记录)，已暂存合并路由 src:neon 且调为 medium。
    const pluginView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      actualRoute: true,
      modelId: 'gemini-4-neon',
      effort: '',
      modelGroups: {
        config: mergedPluginCfg,
        active: pendingSelection,
        managedMeta: {
          selection: pendingSelection,
          routeName: 'Antigravity',
          isSourceRoute: true,
          autoSwitch: true,
          pendingSwitch: true,
          deferredChoiceEditable: true,
          deferredEffort: 'medium',
        },
        onSelect: vi.fn(),
        onPickMerged,
      },
      pluginEngines: {
        engines: [agyLocal, agyRemote],
        active: { providerId: agyLocal.providerId, modelId: 'gemini-4-neon' },
        running: { providerId: agyLocal.providerId, modelId: 'gemini-4-neon' },
        onSelect: vi.fn(),
      },
      pluginEngineSession: {
        providerId: agyLocal.providerId,
        engine: agyLocal,
        engineName: agyLocal.name,
        modelId: 'gemini-4-neon',
        onSelectModel: vi.fn(),
      },
    });
    const pluginTrigger = screen.getByRole('button', { name: /Gemini 4 Neon/ });
    await act(async () => { fireEvent.click(pluginTrigger); });
    const list = await screen.findByRole('listbox', { name: '模型列表' });
    const neonRow = within(list).getByRole('option', { name: /Gemini 4 Neon/ });
    const opusRow = within(list).getByRole('option', { name: /Claude Opus 5/ });
    expect(neonRow.getAttribute('aria-selected')).toBe('true');
    // 选中行保持已暂存的 medium，不因 running.effort 为空而回弹成默认 high；同块兄弟行仍保持其默认 high。
    expect(neonRow.querySelector('[data-plugin-engine-effort]')?.getAttribute('data-plugin-engine-effort')).toBe('medium');
    expect(opusRow.querySelector('[data-plugin-engine-effort]')?.getAttribute('data-plugin-engine-effort')).toBe('high');

    // 在合并插件行上直接调档传 taskEffort: true；点击「恢复推荐」传 taskEffort: false(不钉住默认档)；直接点模型行本身则不带 taskEffort。
    await act(async () => { fireEvent.contextMenu(neonRow); });
    const rowSlider = await screen.findByRole('slider', { hidden: true });
    await act(async () => { fireEvent.keyDown(rowSlider, { key: 'ArrowLeft' }); });
    expect(onPickMerged).toHaveBeenLastCalledWith(pendingSelection, { effort: 'low', taskEffort: true });
    const pluginResetBtn = within(screen.getByTestId('unified-model-config-flyout')).getByText(/恢复推荐|recommended|unified\.reset/i);
    await act(async () => { fireEvent.click(pluginResetBtn); });
    expect(onPickMerged).toHaveBeenLastCalledWith(pendingSelection, { taskEffort: false });

    await act(async () => { fireEvent.click(opusRow); });
    expect(onPickMerged).toHaveBeenLastCalledWith({ type: 'route', id: 'src:opus' }, {});
    pluginView.unmount();

    // 场景 B：ACP 任务暂存合并内置路由(sroute:auto:openai, gpt-6, deferredEffort: 'medium')：
    // 旧 ACP 不抢走选中态，内置合并行显示选中与 medium，调档走 onPickMerged 更新暂存路由而不写旧模型的 onEffortChange。
    providersRef.providers = [
      {
        id: 'openai',
        name: 'OpenAI',
        source: 'builtin',
        connected: true,
        agents: ['codex'],
        routing: { codex: { enabled: true } },
        models: {
          codex: [{ id: 'gpt-6', name: 'GPT-6', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: true }],
        },
      },
      {
        id: 'byok-openai',
        name: 'OpenAI BYOK',
        source: 'organization',
        logoKind: 'openai-spectrum',
        connected: true,
        agents: ['codex'],
        routing: { codex: { enabled: true } },
        models: {
          codex: [{ id: 'gpt-6', name: 'GPT-6', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: true }],
        },
      },
    ];
    const mergedBuiltInCfg: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        auto: true,
        sources: [{ providerId: 'openai' }, { providerId: 'byok-openai' }],
      }],
      routes: [{
        id: 'src:gpt6',
        name: 'GPT-6',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6' },
          { agentKind: 'codex', providerId: 'byok-openai', model: 'gpt-6' },
        ],
      }],
    };
    const onBuiltInPickMerged = vi.fn(async () => true);
    const onLegacyEffortChange = vi.fn();
    const acpBuiltInView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      actualRoute: true,
      vendorKey: undefined,
      modelId: 'gemini-4-neon',
      currentProviderId: agyLocal.providerId,
      effort: 'high',
      fastMode: true,
      onEffortChange: onLegacyEffortChange,
      modelGroups: {
        config: mergedBuiltInCfg,
        active: { type: 'route', id: 'src:gpt6' },
        managedMeta: {
          selection: { type: 'route', id: 'src:gpt6' },
          routeName: 'OpenAI',
          isSourceRoute: true,
          autoSwitch: true,
          pendingSwitch: true,
          deferredChoiceEditable: true,
          deferredEffort: 'medium',
        },
        onSelect: vi.fn(),
        onPickMerged: onBuiltInPickMerged,
      },
      pluginEngines: {
        engines: [agyLocal],
        active: { providerId: agyLocal.providerId, modelId: 'gemini-4-neon', effort: 'high' },
        running: { providerId: agyLocal.providerId, modelId: 'gemini-4-neon', effort: 'high' },
        onSelect: vi.fn(),
      },
      pluginEngineSession: {
        providerId: agyLocal.providerId,
        engine: agyLocal,
        engineName: agyLocal.name,
        modelId: 'gemini-4-neon',
        effort: 'high',
        onSelectModel: vi.fn(),
      },
    });
    const builtInTrigger = screen.getByRole('button', { name: /GPT-6/ });
    await act(async () => { fireEvent.click(builtInTrigger); });
    const builtInList = await screen.findByRole('listbox', { name: '模型列表' });
    const gptRow = within(builtInList).getByRole('option', { name: /GPT-6/ });
    expect(gptRow.getAttribute('aria-selected')).toBe('true');
    // 行上显示已暂存的 medium，且不继承旧会话的 Fast 闪电。
    expect(gptRow.textContent?.toLowerCase()).toContain('medium');
    await act(async () => { fireEvent.contextMenu(gptRow); });
    const builtInSlider = await screen.findByRole('slider', { hidden: true });
    await act(async () => { fireEvent.keyDown(builtInSlider, { key: 'ArrowLeft' }); });
    expect(onBuiltInPickMerged).toHaveBeenCalledWith(
      { type: 'route', id: 'src:gpt6' },
      expect.objectContaining({ effort: 'low', taskEffort: true }),
    );
    expect(onLegacyEffortChange).not.toHaveBeenCalled();
    acpBuiltInView.unmount();

    // 场景 C：真实 Claude 会话(带 sessionEngineFilter: currentAgent/runtimeAgent = 'claude-code'、modelMemory、Fast/Thinking 回调)
    // 暂存跨引擎 OpenAI Codex-only 合并路由(src:gpt6, deferredEffort: 'medium')：
    // 不被旧会话 currentAgent 卡死，GPT-6 仍为 live 选中行并显示 medium，隐藏待切换行上的 Fast 开关防写穿记忆，
    // 调档走 onPickMerged，点「恢复推荐」发 { taskEffort: false } 清暂存覆盖而不写旧会话或 modelMemory。
    providersRef.providers = [
      ...providersRef.providers,
      {
        id: 'anthropic',
        name: 'Anthropic',
        source: 'builtin',
        connected: true,
        agents: ['claude-code'],
        routing: { 'claude-code': { enabled: true } },
        models: {
          'claude-code': [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }],
        },
      },
    ];
    onBuiltInPickMerged.mockClear();
    const setEffortMemory = vi.fn();
    const setFastMemory = vi.fn();
    const setThinkingMemory = vi.fn();
    const onFastModeChange = vi.fn();
    const onThinkingChange = vi.fn();
    const claudeBuiltInView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      actualRoute: true,
      vendorKey: 'cc',
      modelId: 'claude-sonnet-4-6',
      currentProviderId: 'anthropic',
      effort: 'high',
      fastMode: true,
      thinkingEnabled: false,
      onEffortChange: onLegacyEffortChange,
      onFastModeChange,
      onThinkingChange,
      modelMemory: {
        getEffort: () => undefined,
        setEffort: setEffortMemory,
        getFast: () => false,
        setFast: setFastMemory,
        getThinking: () => true,
        setThinking: setThinkingMemory,
      },
      sessionEngineFilter: {
        currentAgent: 'claude-code',
        runtimeAgent: 'claude-code',
        onCrossEngineSelect: vi.fn(),
      },
      modelGroups: {
        config: mergedBuiltInCfg,
        active: { type: 'route', id: 'src:gpt6' },
        managedMeta: {
          selection: { type: 'route', id: 'src:gpt6' },
          routeName: 'OpenAI',
          isSourceRoute: true,
          autoSwitch: true,
          pendingSwitch: true,
          deferredChoiceEditable: true,
          deferredEffort: 'medium',
        },
        onSelect: vi.fn(),
        onPickMerged: onBuiltInPickMerged,
      },
    });
    const claudePendingTrigger = screen.getByRole('button', { name: /GPT-6/ });
    await act(async () => { fireEvent.click(claudePendingTrigger); });
    const claudeList = await screen.findByRole('listbox', { name: '模型列表' });
    const claudeGptRow = within(claudeList).getByRole('option', { name: /GPT-6/ });
    expect(claudeGptRow.getAttribute('aria-selected')).toBe('true');
    expect(claudeGptRow.textContent?.toLowerCase()).toContain('medium');
    await act(async () => { fireEvent.contextMenu(claudeGptRow); });
    // 待切换合并行的快捷菜单不暴露 Fast 开关，防止误写全局 modelMemory 或污染旧会话。
    expect(screen.queryByRole('switch')).toBeNull();
    const claudeSlider = await screen.findByRole('slider', { hidden: true });
    await act(async () => { fireEvent.keyDown(claudeSlider, { key: 'ArrowLeft' }); });
    expect(onBuiltInPickMerged).toHaveBeenCalledWith(
      { type: 'route', id: 'src:gpt6' },
      expect.objectContaining({ effort: 'low', taskEffort: true }),
    );
    const builtInResetBtn = within(screen.getByTestId('unified-model-config-flyout')).getByText(/恢复推荐|recommended|unified\.reset/i);
    await act(async () => { fireEvent.click(builtInResetBtn); });
    expect(onBuiltInPickMerged).toHaveBeenLastCalledWith(
      { type: 'route', id: 'src:gpt6' },
      { taskEffort: false },
    );
    expect(setEffortMemory).not.toHaveBeenCalled();
    expect(setFastMemory).not.toHaveBeenCalled();
    expect(setThinkingMemory).not.toHaveBeenCalled();
    expect(onFastModeChange).not.toHaveBeenCalled();
    expect(onThinkingChange).not.toHaveBeenCalled();
    expect(onLegacyEffortChange).not.toHaveBeenCalled();
    claudeBuiltInView.unmount();

    // 场景 C1b：Pi 目标候选(thinkingToggle: true)在旧会话 thinkingEnabled = false 时，点「恢复推荐」不因卸载 live thinking 回调失败。
    onBuiltInPickMerged.mockClear();
    const piMergedCfg: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        auto: true,
        sources: [{ providerId: 'pi-prov' }],
      }],
      routes: [{
        id: 'src:pi-model',
        name: 'Pi Thinker',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [{ agentKind: 'pi', providerId: 'pi-prov', model: 'pi-thinker' }],
      }],
    };
    providersRef.providers = [
      ...providersRef.providers,
      {
        id: 'pi-prov',
        name: 'Pi Provider',
        source: 'builtin',
        connected: true,
        agents: ['pi'],
        routing: { pi: { enabled: true } },
        models: {
          pi: [{ id: 'pi-thinker', name: 'Pi Thinker', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', thinkingToggle: true }],
        },
      },
    ];
    const piPendingView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      actualRoute: true,
      vendorKey: 'cc',
      modelId: 'claude-sonnet-4-6',
      currentProviderId: 'anthropic',
      effort: 'high',
      thinkingEnabled: false,
      onEffortChange: onLegacyEffortChange,
      onThinkingChange,
      sessionEngineFilter: {
        currentAgent: 'claude-code',
        runtimeAgent: 'claude-code',
        onCrossEngineSelect: vi.fn(),
      },
      modelGroups: {
        config: piMergedCfg,
        active: { type: 'route', id: 'src:pi-model' },
        managedMeta: {
          selection: { type: 'route', id: 'src:pi-model' },
          routeName: 'OpenAI',
          isSourceRoute: true,
          autoSwitch: true,
          pendingSwitch: true,
          deferredChoiceEditable: true,
          deferredEffort: 'medium',
        },
        onSelect: vi.fn(),
        onPickMerged: onBuiltInPickMerged,
      },
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Pi Thinker/ })); });
    const piList = await screen.findByRole('listbox', { name: '模型列表' });
    const piRow = within(piList).getByRole('option', { name: /Pi Thinker/ });
    await act(async () => { fireEvent.contextMenu(piRow); });
    const piResetBtn = within(screen.getByTestId('unified-model-config-flyout')).getByText(/恢复推荐|recommended|unified\.reset/i);
    await act(async () => { fireEvent.click(piResetBtn); });
    expect(onBuiltInPickMerged).toHaveBeenLastCalledWith(
      { type: 'route', id: 'src:pi-model' },
      { taskEffort: false },
    );
    expect(onThinkingChange).not.toHaveBeenCalled();
    piPendingView.unmount();

    // 场景 C2：旧被控端(61d72d0229，pendingSwitch: true 但省略 deferredChoiceEditable)保留暂存高亮与 medium 展示，
    // 待切换行停用原地调档与恢复推荐，不向旧端发送无保护覆盖。
    onBuiltInPickMerged.mockClear();
    onPickMerged.mockClear();
    const legacyHostPluginView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      actualRoute: true,
      modelId: 'gemini-4-neon',
      effort: '',
      modelGroups: {
        config: mergedPluginCfg,
        active: pendingSelection,
        managedMeta: {
          selection: pendingSelection,
          routeName: 'Antigravity',
          isSourceRoute: true,
          autoSwitch: true,
          pendingSwitch: true,
          deferredEffort: 'medium',
        },
        onSelect: vi.fn(),
        onPickMerged,
      },
      pluginEngines: {
        engines: [agyLocal, agyRemote],
        active: { providerId: agyLocal.providerId, modelId: 'gemini-4-neon' },
        running: { providerId: agyLocal.providerId, modelId: 'gemini-4-neon' },
        onSelect: vi.fn(),
      },
    });
    const legacyPluginTrigger = screen.getByRole('button', { name: /Gemini 4 Neon/ });
    await act(async () => { fireEvent.click(legacyPluginTrigger); });
    const legacyPluginList = await screen.findByRole('listbox', { name: '模型列表' });
    const legacyNeonRow = within(legacyPluginList).getByRole('option', { name: /Gemini 4 Neon/ });
    expect(legacyNeonRow.getAttribute('aria-selected')).toBe('true');
    expect(legacyNeonRow.querySelector('[data-plugin-engine-effort]')?.getAttribute('data-plugin-engine-effort')).toBe('medium');
    expect(legacyNeonRow.querySelector('button[data-plugin-engine-effort]')).toBeNull();
    expect(legacyNeonRow.querySelector('[data-row-customize]')).toBeNull();
    // 同一旧被控端下，兄弟合并子路由(src:opus)仍允许直接从行尾配置选择新目标及思考档。
    const legacyOpusRow = within(legacyPluginList).getByRole('option', { name: /Claude Opus 5/ });
    await act(async () => { fireEvent.contextMenu(legacyOpusRow); });
    const legacyOpusSlider = await screen.findByRole('slider', { hidden: true });
    await act(async () => { fireEvent.keyDown(legacyOpusSlider, { key: 'ArrowLeft' }); });
    expect(onPickMerged).toHaveBeenLastCalledWith({ type: 'route', id: 'src:opus' }, { effort: 'medium', taskEffort: true });
    legacyHostPluginView.unmount();

    // 场景 D：直接选具体模型在途(pluginEnginePending / sessionEngineFilter.pendingTarget)压过尚未清掉的旧待切换路由：
    // 面板不得把刚直选的真实成员或内置模型重新劫持回旧 sroute: 合并行。
    const directPluginView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      actualRoute: true,
      modelId: 'gemini-4-neon',
      pluginEnginePending: {
        providerId: agyLocal.providerId,
        engine: agyLocal,
        engineName: agyLocal.name,
        modelId: 'gemini-4-neon',
      },
      modelGroups: {
        config: mergedPluginCfg,
        active: pendingSelection,
        managedMeta: {
          selection: pendingSelection,
          routeName: 'Antigravity',
          isSourceRoute: true,
          autoSwitch: true,
          pendingSwitch: true,
          deferredEffort: 'medium',
        },
        onSelect: vi.fn(),
        onPickMerged,
      },
      pluginEngines: {
        engines: [agyLocal, agyRemote],
        active: { providerId: agyLocal.providerId, modelId: 'gemini-4-neon', effort: 'high' },
        running: { providerId: agyRemote.providerId, deviceId: 'cloud-sg', modelId: 'gemini-4-neon', effort: 'high' },
        onSelect: vi.fn(),
      },
    });
    const directTrigger = screen.getByRole('button', { expanded: false });
    expect(directTrigger.textContent).toContain('Gemini 4 Neon');
    await act(async () => { fireEvent.click(directTrigger); });
    // 左栏落在刚直选的真实插件引擎 Antigravity-HH，而不是智能路由的合并格。
    const directList = await screen.findByRole('listbox', { name: '模型列表' });
    const directRow = within(directList).getByRole('option', { name: /Gemini 4 Neon/ });
    expect(directRow.getAttribute('aria-selected')).toBe('true');
    expect(directRow.querySelector('[data-plugin-engine-effort]')?.getAttribute('data-plugin-engine-effort')).toBe('high');
    directPluginView.unmount();

    // 场景 E：已落地(pendingSwitch 为空)的跨 wire ID 合并插件引擎成员(远端 models/gemini-4-neon vs 代表行 gemini-4-neon)：
    // 打开面板仍准确高亮合并代表行并显示其运行力度。
    const agyCrossWireRemote = {
      ...agyRemote,
      models: [{ ...agyRemote.models[0]!, id: 'models/gemini-4-neon' }],
    };
    const crossWireCfg: ModelGroupsConfig = {
      sourceRoutes: mergedPluginCfg.sourceRoutes,
      routes: [{
        id: 'src:neon',
        name: 'Gemini 4 Neon',
        strategy: 'expiring',
        parent: { id: 'auto:antigravity', name: 'Antigravity' },
        candidates: [
          { agentKind: 'acp', providerId: agyLocal.providerId, model: 'gemini-4-neon' },
          { agentKind: 'acp', providerId: agyCrossWireRemote.providerId, agentDeviceId: 'cloud-sg', model: 'models/gemini-4-neon' },
        ],
      }],
    };
    const crossWireView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      actualRoute: true,
      modelId: 'models/gemini-4-neon',
      modelGroups: {
        config: crossWireCfg,
        active: pendingSelection,
        managedMeta: {
          selection: pendingSelection,
          routeName: 'Antigravity',
          isSourceRoute: true,
          autoSwitch: true,
        },
        onSelect: vi.fn(),
        onPickMerged,
      },
      pluginEngines: {
        engines: [agyLocal, agyCrossWireRemote],
        active: { providerId: agyCrossWireRemote.providerId, deviceId: 'cloud-sg', modelId: 'models/gemini-4-neon', effort: 'medium' },
        running: { providerId: agyCrossWireRemote.providerId, deviceId: 'cloud-sg', modelId: 'models/gemini-4-neon', effort: 'medium' },
        onSelect: vi.fn(),
      },
    });
    const crossWireTrigger = screen.getByRole('button', { name: /Gemini 4 Neon|Antigravity/i });
    await act(async () => { fireEvent.click(crossWireTrigger); });
    const crossWireList = await screen.findByRole('listbox', { name: '模型列表' });
    const crossWireRow = within(crossWireList).getByRole('option', { name: /Gemini 4 Neon/ });
    expect(crossWireRow.getAttribute('aria-selected')).toBe('true');
    expect(crossWireRow.querySelector('[data-plugin-engine-effort]')?.getAttribute('data-plugin-engine-effort')).toBe('medium');
    // 已落地合并 ACP 行从 medium 点「恢复推荐」携带默认档 'high' 与 taskEffort: false，既清覆盖又把运行模型切回默认档，
    // 且 one-shot 插件弹窗识别 taskEffort: false 只更新草稿而不提前提交。
    await act(async () => { fireEvent.contextMenu(crossWireRow); });
    const settledResetBtn = within(screen.getByTestId('unified-model-config-flyout')).getByText(/恢复推荐|recommended|unified\.reset/i);
    await act(async () => { fireEvent.click(settledResetBtn); });
    expect(onPickMerged).toHaveBeenLastCalledWith(pendingSelection, { effort: 'high', taskEffort: false });
    crossWireView.unmount();

    // 场景 G：调用方仅提供 onSelectEffort + onSelect（未提供 onResetEffort，如 PluginModelPickerHost 弹窗或草稿面板）时，
    // 普通插件行与草稿合并插件行点击「恢复推荐」都回退到 onSelectEffort 而不提前触发 onSelect。
    const standaloneOnSelect = vi.fn();
    const standaloneOnSelectEffort = vi.fn();
    const draftAttach = vi.fn();
    const standaloneResetView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      modelId: '',
      modelGroups: {
        config: { routes: [] },
        active: null,
        onSelect: vi.fn(),
        onAttach: draftAttach,
      },
      pluginEngines: {
        engines: [agyLocal],
        active: { providerId: agyLocal.providerId, modelId: 'gemini-4-neon', effort: 'medium' },
        onSelect: standaloneOnSelect,
        onSelectEffort: standaloneOnSelectEffort,
      },
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { expanded: false })); });
    const standaloneList = await screen.findByRole('listbox', { name: '模型列表' });
    const standaloneRow = within(standaloneList).getByRole('option', { name: /Gemini 4 Neon/ });
    await act(async () => { fireEvent.contextMenu(standaloneRow); });
    const standaloneResetBtn = within(screen.getByTestId('unified-model-config-flyout')).getByText(/恢复推荐|recommended|unified\.reset/i);
    await act(async () => { fireEvent.click(standaloneResetBtn); });
    expect(standaloneOnSelect).not.toHaveBeenCalled();
    expect(standaloneOnSelectEffort).toHaveBeenCalledExactlyOnceWith({
      providerId: agyLocal.providerId,
      modelId: 'gemini-4-neon',
      effort: 'high',
    });
    standaloneResetView.unmount();

    const draftOnSelect = vi.fn();
    const draftOnSelectEffort = vi.fn(() => true);
    const draftMergedResetView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      modelId: '',
      onUnifiedSelect: vi.fn(),
      modelGroups: {
        config: mergedPluginCfg,
        active: pendingSelection,
        onSelect: vi.fn(),
        onAttach: draftAttach,
      },
      pluginEngines: {
        engines: [agyLocal, agyRemote],
        active: { providerId: agyLocal.providerId, modelId: 'gemini-4-neon', effort: 'medium' },
        onSelect: draftOnSelect,
        onSelectEffort: draftOnSelectEffort,
      },
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { expanded: false })); });
    const draftMergedList = await screen.findByRole('listbox', { name: '模型列表' });
    const draftMergedRow = within(draftMergedList).getByRole('option', { name: /Gemini 4 Neon/ });
    await act(async () => { fireEvent.contextMenu(draftMergedRow); });
    const draftMergedResetBtn = within(screen.getByTestId('unified-model-config-flyout')).getByText(/恢复推荐|recommended|unified\.reset/i);
    await act(async () => { fireEvent.click(draftMergedResetBtn); });
    expect(draftOnSelect).not.toHaveBeenCalled();
    expect(draftOnSelectEffort).toHaveBeenCalledExactlyOnceWith({
      providerId: agyLocal.providerId,
      modelId: 'gemini-4-neon',
      effort: 'high',
      deviceId: undefined,
    });
    expect(draftAttach).toHaveBeenCalledWith(pendingSelection);
    draftMergedResetView.unmount();

    // 场景 F：同真实 ACP 成员已切到另一模型(claude-opus-5)，旧 child(src:neon)绑定补丁尚未清掉时，
    // mapSelection 按 child 候选精确校验模型 ID，不把 claude-opus-5 误画为旧 child src:neon。
    const staleChildView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      actualRoute: true,
      modelId: 'claude-opus-5',
      modelGroups: {
        config: mergedPluginCfg,
        active: pendingSelection,
        managedMeta: {
          selection: pendingSelection,
          routeName: 'Antigravity',
          isSourceRoute: true,
          autoSwitch: true,
        },
        onSelect: vi.fn(),
        onPickMerged,
      },
      pluginEngines: {
        engines: [agyLocal, agyRemote],
        active: { providerId: agyLocal.providerId, modelId: 'claude-opus-5', effort: 'high' },
        running: { providerId: agyLocal.providerId, modelId: 'claude-opus-5', effort: 'high' },
        onSelect: vi.fn(),
      },
    });
    const staleChildTrigger = screen.getByRole('button', { expanded: false });
    await act(async () => { fireEvent.click(staleChildTrigger); });
    const staleChildList = await screen.findByRole('listbox', { name: '模型列表' });
    // 落在真实成员 Antigravity-HH 的 Claude Opus 5，而不是合并路由下的旧 Gemini 4 Neon。
    const opusDirectRow = within(staleChildList).getByRole('option', { name: /Claude Opus 5/ });
    expect(opusDirectRow.getAttribute('aria-selected')).toBe('true');
    staleChildView.unmount();
  });
});
