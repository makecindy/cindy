// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { PROVIDER_LOGO_PATHS } from '@cindy/model-providers/branding';
import { SourceRouteModelMark } from '../components/new-chat/ModelIconMark';
import { OPENAI_MARK_PATH } from '../../shared/brandMarkPaths';
import type { ModelGroupsConfig } from '../../shared/modelGroups';
import { ToastContainer } from '../components/ui/toast/ToastContainer';
import { followedAccountSourceProvider } from '../components/new-chat/sourceSwitch';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '@/lib/pluginEngineSelection';

vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null, useOptionalAuthDeviceId: () => null, useOptionalDataOwnerGeneration: () => 0 }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      const translations: Record<string, string> = {
        'settings.providers.anthropic.title': 'Anthropic',
        'settings.providers.tasksInUse.smartRouting': '智能路由',
        'modelGroups.picker.sourceCount': `${options?.name} · ${options?.count} 个来源`,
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
  getCachedCapabilities: () => null,
  prefetchDeviceCapabilities: vi.fn(async () => {}),
  useAgentCapabilities: (_agent: string, deviceId?: string) => ({ capabilities: deviceId === 'fixture-host' ? { models: [] } : null, loading: false, error: null }),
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

const remoteCatalogs = vi.hoisted(() => new Map<string, { providers: unknown[]; loading: boolean; error: null }>());
vi.mock('@/hooks/useDevicesProviders', () => ({
  useDevicesProviders: (keys: readonly string[]) => new Map(keys.flatMap((key) => {
    const catalog = remoteCatalogs.get(key);
    return catalog ? [[key, catalog] as const] : [];
  })),
}));

const visibleModelsRef = vi.hoisted(() => ({ models: [] as unknown[] }));
vi.mock('@/lib/providerModels', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/providerModels')>(),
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
  remoteCatalogs.clear();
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

  it('falls back to the pending member route only while all its sources are off', () => {
    providersRef.providers = [provider];
    const selection = { type: 'route' as const, id: 'writing-model' };
    const currentSelection = { agentKind: 'codex' as const, model: props.modelId, providerId: 'openai', effort: 'high', fastMode: false };
    const preview = (sources: boolean[], purpose: 'task-config' | 'chat' = 'task-config') => (
      <ModelSelector {...props} remoteAgent={undefined} purpose={purpose} triggerVariant="field" engineIconOnly
        currentSelection={currentSelection} modelGroups={{
          config: { routes: [{ id: selection.id, name: 'GPT-5.4', strategy: 'order',
            parent: { id: 'pool', name: 'Writing', model: 'gpt-5.4' },
            candidates: sources.map((enabled, index) => ({ agentKind: 'codex', providerId: 'demo-' + index, model: 'gpt-5.4', off: !enabled })),
          }] },
          active: selection,
          managedMeta: { selection, routeName: 'Writing', isSourceRoute: true, autoSwitch: true, pendingSwitch: true },
          onSelect: vi.fn(), onPickMerged: vi.fn(),
        }} />
    );
    const expectPreview = (name: string) => {
      const button = trigger();
      expect(button.textContent).toContain(name);
      for (const attribute of ['title', 'aria-label']) {
        expect(button.getAttribute(attribute)).toContain('Codex · GPT-6 · OpenAI');
        expect(button.getAttribute(attribute)).toContain('→ ' + name);
        expect(button.querySelector('[role="img"]')?.getAttribute(attribute)).toBe(name);
        if (name === 'Writing') expect(button.getAttribute(attribute)).not.toContain('GPT-5.4');
      }
    };
    const view = render(preview([false, true]));
    expectPreview('GPT-5.4');
    view.rerender(preview([false, false]));
    expectPreview('Writing');
    view.rerender(preview([]));
    expectPreview('Writing');
    view.rerender(preview([true]));
    expectPreview('GPT-5.4');
    view.rerender(preview([false], 'chat'));
    expectPreview('Writing');
  });

  it('falls back to the parent route name for a pending ACP member without an enabled source', () => {
    providersRef.providers = [provider];
    const selection = { type: 'route' as const, id: 'writing-model' };
    const pluginEngineSession = {
      providerId: 'acp-plugin:test:engine', engine: null, engineName: 'Test Plugin Engine',
      modelId: 'plugin-model', onSelectModel: vi.fn(),
    };
    const preview = (sources: boolean[], purpose: 'task-config' | 'chat' = 'task-config') => (
      <ModelSelector {...props} remoteAgent={undefined} purpose={purpose} triggerVariant="field" engineIconOnly
        currentSelection={undefined} pluginEngineSession={pluginEngineSession}
        modelGroups={{
          config: { routes: [{ id: selection.id, name: 'GPT-5.4', strategy: 'order',
            parent: { id: 'pool', name: 'Writing', model: 'gpt-5.4' },
            candidates: sources.map((enabled, index) => ({ agentKind: 'codex', providerId: 'demo-' + index, model: 'gpt-5.4', off: !enabled })),
          }] },
          active: selection,
          managedMeta: { selection, routeName: 'Writing', isSourceRoute: true, autoSwitch: true, pendingSwitch: true },
          onSelect: vi.fn(), onPickMerged: vi.fn(),
        }} />
    );
    const expectPreview = (name: string) => {
      const button = trigger();
      expect(button.textContent).toContain(name);
      for (const attribute of ['title', 'aria-label']) {
        expect(button.getAttribute(attribute)).toContain('Test Plugin Engine');
        expect(button.getAttribute(attribute)).toContain('→ ' + name);
        expect(button.querySelector('[role="img"]')?.getAttribute(attribute)).toBe(name);
        if (name === 'Writing') expect(button.getAttribute(attribute)).not.toContain('GPT-5.4');
      }
    };
    const view = render(preview([false, true]));
    expectPreview('GPT-5.4');
    view.rerender(preview([false, false]));
    expectPreview('Writing');
    view.rerender(preview([]));
    expectPreview('Writing');
    view.rerender(preview([true]));
    expectPreview('GPT-5.4');
    view.rerender(preview([], 'chat'));
    expectPreview('Writing');
  });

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
    fireEvent.keyDown(row, { key: 'ArrowLeft' });
  });
}

async function waitForSearchInputFocus(): Promise<HTMLElement> {
  const searchInput = screen.getByRole('textbox');
  await waitFor(() => expect(document.activeElement).toBe(searchInput));
  return searchInput;
}

describe('Telegram group model selection', () => {
  it.for(['merged source', 'plugin engine'])('keeps Telegram group effort on the followed companion with a %s', async (kind, { onTestFinished }) => {
    const plugin = kind === 'plugin engine';
    const model = plugin ? 'gemini-4-neon' : 'gpt-6-luna';
    const engine = {
      key: 'antigravity:agy', ghostId: 'antigravity', harnessId: 'agy', providerId: 'acp-plugin:antigravity',
      name: 'Antigravity', availability: { state: 'available' as const },
      models: [{ id: model, displayName: 'Gemini Neon', efforts: ['low' as const, 'medium' as const, 'high' as const] }],
      permissionModes: [], defaultPermissionMode: 'ask' as const, defaultModelAllowed: true,
    };
    providersRef.providers = plugin ? [] : [{
      id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], connected: true,
      auth: { method: 'api-key' }, routing: { codex: {} },
      models: { codex: [{ id: model, name: model, efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }] },
    }];
    const parent = { id: 'auto:openai', name: 'OpenAI' };
    const candidate = { agentKind: 'codex', providerId: 'openai', model } as const;
    const config: ModelGroupsConfig = plugin ? { routes: [] } : {
      sourceRoutes: [{ ...parent, strategy: 'order', auto: true, sources: [{ providerId: 'openai' }] }],
      routes: [{ id: 'src:luna', name: model, strategy: 'order', parent, candidates: [candidate] }],
    };
    const { ImChatSettingsCard } = await import('@/components/settings/ImChatSettingsSection');
    const { ConfirmDialogProvider } = await import('@/components/ui/confirm-dialog-provider');
    const hooks = [
      vi.spyOn(await import('@/hooks/useAvailableAgents'), 'useModelPickerAgents').mockReturnValue(['codex']),
      vi.spyOn(await import('@/hooks/useModelRouteDevices'), 'useModelRouteDevices').mockReturnValue({ devices: [], leadAgentDeviceId: null }),
      vi.spyOn(await import('@/components/settings/useSettingsPluginEngines'), 'useSettingsPluginEngines')
        .mockReturnValue({ engines: plugin ? [engine] : [], hasSources: plugin, readCatalogue: vi.fn() }),
      vi.spyOn(await import('@/features/model-groups/modelGroupsClient'), 'useModelGroups')
        .mockReturnValue({ config, loaded: true, loadFailed: false }),
    ];
    onTestFinished(() => hooks.forEach(hook => hook.mockRestore()));
    const chat = { chatId: '-123', kind: 'group', name: 'Test group', avatarUrl: null, project: null,
      route: null, permissionMode: null, members: false, membersPaused: false };
    const route = plugin
      ? { agentKind: 'acp', providerId: engine.providerId, model, agentDeviceId: null, effort: 'medium', modelGroup: null }
      : { ...candidate, agentDeviceId: null, effort: 'medium', modelGroup: 'src:luna' };
    const save = vi.fn(async (_channel, _id, patch) => ({ ...chat, ...patch }));
    Object.assign(window.electronAPI.maker, {
      getModelContextLimit: async () => ({ limit: null }),
      imChatSettingsList: async () => ({
        channel: 'telegram', connected: true, source: 'local', listError: null, chats: [chat], projects: [],
        channelProject: null, companionDefaults: { botId: 'bot', name: 'Cindy', route, permissionMode: 'auto' },
      }),
      imChatSettingsSet: save,
    });
    render(<ConfirmDialogProvider>
      <ImChatSettingsCard channel="telegram" companionId="bot" connectionId="conn" variant="embedded" />
    </ConfirmDialogProvider>);
    fireEvent.click(await screen.findByText(chat.name));
    await screen.findByRole('button', { name: /Select model/ });
    await openDropdown();
    const row = () => screen.getAllByRole('option').find(item =>
      plugin ? item.hasAttribute('data-plugin-engine-model') : item.getAttribute('data-unified-anchor')?.includes('sroute:auto:openai'))!;
    expect(row().getAttribute('aria-selected')).toBe('false');
    fireEvent.click(row().querySelector<HTMLElement>('[data-row-quick-config], [data-row-customize]')!);
    const slider = await screen.findByRole('slider');
    expect(slider.getAttribute('aria-valuenow')).toBe('1');
    await act(async () => { fireEvent.keyDown(slider, { key: 'ArrowLeft' }); });
    await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(
      'telegram', chat.chatId, { route: null, inheritedEffort: 'low' }, chat.name, 'conn',
    ));
    expect(screen.getAllByRole('option', { selected: true })).toHaveLength(1);
    expect(document.querySelector('[data-follow-session-row]')?.getAttribute('aria-selected')).toBe('true');
    await act(async () => { fireEvent.click(row()); });
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(
      'telegram', chat.chatId, { route: { ...route, effort: 'low' } }, chat.name, 'conn',
    ));
    await openDropdown();
    fireEvent.click(screen.getByRole('option', { name: /followCompanion/ }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(
      'telegram', chat.chatId, { route: null }, chat.name, 'conn',
    ));
  });
});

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
    await waitFor(() => {
      expect(originalRow.isConnected).toBe(false);
      expect(screen.queryByTestId('model-options-floating-panel')).toBeNull();
    });

    await act(async () => {
      fireEvent.change(searchInput, { target: { value: '' } });
    });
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
    expect(screen.queryByRole('group', { name: /Fable 5/ })).toBeNull();
  });

  it('emits a reselect of the highlighted model only when reselectEmitsChange is enabled', async () => {
    const onProviderChange = vi.fn();
    const first = renderSelector({ onProviderChange, reselectEmitsChange: true });
    await openDropdown();
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /Opus 4\.8/ }));
    });
    expect(onProviderChange).toHaveBeenCalledWith('anthropic', 'claude-opus-4-8', 'high');
    first.unmount();

    const ignored = vi.fn();
    renderSelector({ onProviderChange: ignored });
    await openDropdown();
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /Opus 4\.8/ }));
    });
    expect(ignored).not.toHaveBeenCalled();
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

  it('selects the explicit custom source when an organization model has the same ID', async () => {
    const modelId = 'byok-acme/astra';
    const model = { id: modelId, name: 'Astra', contextWindow: 200_000, efforts: ['high'], defaultEffort: 'high' };
    const connection = { agents: ['claude-code'], routing: { 'claude-code': {} }, connected: true, models: { 'claude-code': [model] } };
    providersRef.providers = [
      { ...connection, id: 'custom-acme', name: 'Private connection', source: 'user', auth: { method: 'api-key' } },
      { ...connection, id: 'byok-acme', name: 'Organization connection', source: 'organization', auth: { method: 'managed' } },
    ];
    const onUnifiedSelect = vi.fn();
    renderSelector({ unifiedPanel: true, modelId, currentProviderId: 'byok-acme', onUnifiedSelect });
    await openDropdown();

    const popover = screen.getByTestId('model-options-popover');
    const customSource = popover.querySelector('[data-rail-item="provider:custom-acme"]')!;
    fireEvent.click(customSource);
    const customModel = await within(popover).findByRole('option', { name: /Astra/ });
    expect(customModel.querySelector('[data-byok-group-quota]')).toBeNull();
    fireEvent.click(customModel);
    expect(onUnifiedSelect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      providerId: 'custom-acme',
      modelId,
    }));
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

describe('ModelSelector composer pill 引擎小标', () => {
  const triggerOf = (): HTMLElement => screen.getByRole('button', { name: /Select model/ });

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

  it.each([
    { first: 'byok', sources: ['byok', 'openai'] },
    { first: 'openai', sources: ['openai', 'byok'] },
    { first: 'byok', sources: ['byok'] },
    { first: 'openai', sources: ['openai'] },
  ])('shows the catalog identity and source count for a route starting with $first ($sources)', async ({ first, sources }) => {
    const model = 'gpt-6.3-astra';
    const wireModel = (providerId: string) => providerId === 'byok' ? `byok/${model}` : model;
    const providers = ['openai', 'byok'].map((providerId) => ({
      id: providerId, name: providerId === 'byok' ? 'BYOK fixture' : 'Subscription fixture',
      source: providerId === 'byok' ? 'user' : 'builtin', agents: ['codex'], connected: true,
      auth: { method: 'api-key' }, logoKind: 'google', routing: { codex: {} },
      models: { codex: [{ id: wireModel(providerId), name: model, contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' }] },
    }));
    providersRef.providers = providers;
    const parent = { id: 'auto:openai', name: 'OpenAI', model };
    const selection = { type: 'route', id: 'src:astra' } as const;
    const config: ModelGroupsConfig = {
      sourceRoutes: [{ id: parent.id, name: parent.name, strategy: 'order', auto: true,
        sources: sources.map((providerId) => ({ providerId })) }],
      routes: [{ id: selection.id, name: model, strategy: 'order', parent,
        candidates: sources.map((providerId) => ({ agentKind: 'codex', providerId, model: wireModel(providerId) })) }],
    };
    const onPickMerged = vi.fn();
    renderSelector({
      modelId: wireModel(first), vendorKey: 'codex', currentProviderId: first, unifiedPanel: true, onUnifiedSelect: vi.fn(),
      modelGroups: { config, active: selection, onSelect: vi.fn(), onPickMerged },
    });
    const brandMark = (element: HTMLElement) =>
      element.querySelector(`[data-route-source-mark] path[d="${OPENAI_MARK_PATH}"]`);
    expect(triggerOf().textContent).toContain('GPT-6.3 Astra');
    expect(brandMark(triggerOf())).not.toBeNull();
    await openDropdown();
    const row = screen.getAllByRole('option').find((item) =>
      item.getAttribute('data-unified-anchor')?.includes('sroute:auto:openai'));
    expect(row).toBeDefined();
    expect(within(row!).getByText('GPT-6.3 Astra')).toBeTruthy();
    expect(within(row!).getByText(`智能路由 · ${sources.length} 个来源`)).toBeTruthy();
    expect(within(row!).queryByText(model)).toBeNull();
    expect(brandMark(row!)).not.toBeNull();
    expect(providers.find((provider) => provider.id === first)?.models.codex[0].name).toBe(model);
  });

  it.each([
    {
      providerId: 'openai',
      parentId: 'auto:openai',
      parentName: 'OpenAI',
      parentModel: 'gpt-6.3-astra',
      wireModel: 'chatgpt/gpt-6.3-astra',
      displayName: 'GPT-6.3 Astra',
      sources: ['openai', 'byok'],
    },
    {
      providerId: 'xai',
      parentId: 'auto:xai',
      parentName: 'xAI',
      parentModel: 'grok-4',
      wireModel: 'xai/grok-4',
      displayName: 'Grok 4',
      sources: ['xai', 'byok'],
    },
  ])('shows the smart routing source count for bridge-prefixed route model $wireModel', async ({
    providerId,
    parentId,
    parentName,
    parentModel,
    wireModel,
    displayName,
    sources,
  }) => {
    const providers = [
      {
        id: providerId,
        name: `${parentName} subscription`,
        source: 'builtin' as const,
        agents: ['claude-code' as const],
        connected: true,
        auth: { method: 'oauth' as const },
        routing: { 'claude-code': {} },
        models: {
          'claude-code': [
            { id: wireModel, name: displayName, contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' },
          ],
        },
      },
      {
        id: 'byok',
        name: 'BYOK fixture',
        source: 'user' as const,
        agents: ['claude-code' as const],
        connected: true,
        auth: { method: 'api-key' as const },
        routing: { 'claude-code': {} },
        models: {
          'claude-code': [
            { id: `byok/${parentModel}`, name: displayName, contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' },
          ],
        },
      },
    ];
    providersRef.providers = providers;
    const parent = { id: parentId, name: parentName, model: parentModel };
    const selection = { type: 'route', id: `src:${parentModel}` } as const;
    const config: ModelGroupsConfig = {
      sourceRoutes: [
        {
          id: parent.id,
          name: parent.name,
          strategy: 'order',
          auto: true,
          sources: sources.map((id) => ({ providerId: id })),
        },
      ],
      routes: [
        {
          id: selection.id,
          name: displayName,
          strategy: 'order',
          parent,
          candidates: [
            { agentKind: 'cc', providerId, model: wireModel },
            { agentKind: 'cc', providerId: 'byok', model: `byok/${parentModel}` },
          ],
        },
      ],
    };
    renderSelector({
      modelId: wireModel,
      vendorKey: 'cc',
      currentProviderId: providerId,
      unifiedPanel: true,
      onUnifiedSelect: vi.fn(),
      modelGroups: { config, active: selection, onSelect: vi.fn(), onPickMerged: vi.fn() },
    });
    await openDropdown();
    const row = screen.getAllByRole('option').find((item) =>
      item.getAttribute('data-unified-anchor')?.includes(`sroute:${parentId}`));
    expect(row).toBeDefined();
    expect(within(row!).getByText(`智能路由 · ${sources.length} 个来源`)).toBeTruthy();
  });

  it.each([
    { name: 'explicit edit without memory', configure: true, remembered: false, optedIn: true },
    { name: 'explicit edit in another caller', configure: true, remembered: false, optedIn: false },
    { name: 'catalog default with no memory', configure: false, remembered: false, optedIn: true },
    { name: 'remembered effort equal to the catalog default', configure: false, remembered: true, optedIn: true },
  ])('carries the merged row effort choice for $name', async ({ configure, remembered, optedIn }) => {
    const model = 'gpt-6-luna';
    providersRef.providers = [...providersRef.DEFAULT_PROVIDERS, {
      id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], connected: true,
      auth: { method: 'api-key' }, routing: { codex: {} },
      models: { codex: [{ id: model, name: model, contextWindow: 200000, efforts: ['low', 'high'], defaultEffort: 'high' }] },
    }];
    const parent = { id: 'auto:openai', name: 'OpenAI' };
    const config: ModelGroupsConfig = {
      sourceRoutes: [{ ...parent, strategy: 'order', auto: true, sources: [{ providerId: 'openai' }] }],
      routes: [{ id: 'src:luna', name: model, strategy: 'order', parent,
        candidates: [{ agentKind: 'codex', providerId: 'openai', model }] }],
    };
    const onAttachSourceModel = vi.fn();
    const onUnifiedSelect = vi.fn();
    renderSelector({ unifiedPanel: true, onUnifiedSelect,
      ...(remembered ? {
        modelMemory: { getEffort: () => 'high', setEffort: vi.fn(), getFast: () => false, setFast: vi.fn() },
      } : {}),
      modelGroups: { config, active: null, onSelect: vi.fn(), onAttach: vi.fn(),
        ...(optedIn ? { onAttachSourceModel } : {}) },
    });
    await openDropdown();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'modelGroups.title' })); });
    const row = screen.getAllByRole('option').find((item) =>
      item.getAttribute('data-unified-anchor')?.includes('sroute:auto:openai'));
    expect(row).toBeDefined();
    if (configure) {
      const quickConfig = row!.querySelector<HTMLElement>('[data-row-quick-config], [data-row-customize]');
      expect(quickConfig).not.toBeNull();
      await act(async () => { fireEvent.click(quickConfig!); });
      const slider = await screen.findByRole('slider');
      await act(async () => { fireEvent.keyDown(slider, { key: 'ArrowLeft' }); });
    } else {
      await act(async () => { fireEvent.click(row!); });
    }

    const effort = configure ? 'low' : 'high';
    const picked = onUnifiedSelect.mock.lastCall?.[0];
    expect(picked).toMatchObject({ providerId: 'openai', modelId: model, effort });
    if (optedIn) {
      expect(onAttachSourceModel).toHaveBeenCalledExactlyOnceWith(
        { type: 'route', id: 'src:luna' },
        expect.objectContaining({ effort }),
      );
      const attached = onAttachSourceModel.mock.lastCall?.[1];
      if (configure || remembered) expect(attached).toHaveProperty('effortChosen', true);
      else expect(attached).not.toHaveProperty('effortChosen');
    } else {
      expect(picked).not.toHaveProperty('effortChosen');
    }
  });

  it.each(['MiniMax-M4', 'byok/MiniMax-M4'])('uses the catalog brand for route model %s', (modelId) => {
    const { container } = render(<SourceRouteModelMark modelId={modelId} />);
    const mark = container.querySelector('[data-route-source-mark]');
    expect(mark?.querySelector('path[fill="currentColor"]')?.getAttribute('d')).toBe(PROVIDER_LOGO_PATHS.minimax);
    expect(mark?.querySelectorAll('svg')).toHaveLength(2);
  });

  it('keeps the route badge for a model without a catalog brand', () => {
    const { container } = render(<SourceRouteModelMark modelId="custom/no-brand-model" />);
    const mark = container.querySelector('[data-route-source-mark]');
    expect(mark?.querySelector('svg.lucide-box')).not.toBeNull();
    expect(mark?.querySelectorAll('svg')).toHaveLength(2);
  });

  it('传 engineMarkVendor 时用小标取代 harness 名字文本', () => {
    renderSelector({
      engineMarkVendor: 'codex',
      agentIdentity: { vendorKey: 'codex', state: 'current' },
    });
    const trigger = triggerOf();
    expect(trigger.querySelector('[data-composer-engine-mark="codex"]')).toBeTruthy();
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

  async function renderManagedTask() {
    const selection = { type: 'route' as const, id: 'dashen' };
    const onSelect = vi.fn();
    const onModelChange = vi.fn();
    const onProviderChange = vi.fn();
    const pending = Promise.withResolvers<boolean>();
    const onDetach = vi.fn(() => pending.promise);
    const picker = (managed: boolean, taskId = 'task-a') => (
      <ModelSelector purpose="chat" remoteAgent={undefined} subscriptionTaskId={taskId} unifiedPanel useMorphPopover
        modelId="claude-opus-4-8" effort="high" vendorKey="cc" currentProviderId="anthropic"
        onModelChange={onModelChange} onProviderChange={onProviderChange} onEffortChange={vi.fn()}
        modelGroups={{
          config: routeConfig, active: managed ? selection : null, onSelect,
          managedMeta: managed ? { selection, routeName: '大神', autoSwitch: true } : null,
          onDetach: managed ? onDetach : undefined,
        }}
      />
    );
    const view = render(picker(true));
    const trigger = screen.getByRole('button', { name: /大神/ });
    await act(async () => fireEvent.click(trigger));
    const detach = () => screen.getByRole('button', { name: 'modelGroups.picker.detach' });
    return {
      trigger, detach, onDetach, onSelect, onModelChange, onProviderChange,
      confirm: (saved: boolean) => act(async () => pending.resolve(saved)),
      update: (managed: boolean, taskId?: string) => view.rerender(picker(managed, taskId)),
    };
  }

  it.each(['patch', 'confirmation'])('closes a managed task picker once confirmed when %s arrives first', async (first) => {
    const task = await renderManagedTask();
    const button = task.detach();
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(document.querySelector('[data-model-group="route:dashen"]')!);
    expect(task.onDetach).toHaveBeenCalledOnce();
    expect(task.onSelect).not.toHaveBeenCalled();
    if (first === 'patch') {
      task.update(false);
      expect(button.isConnected).toBe(false);
      expect(document.querySelector('[data-rail-item="provider:anthropic"][aria-pressed="true"]')).toBeTruthy();
    }
    expect(task.trigger.getAttribute('aria-expanded')).toBe('true');
    await task.confirm(true);
    expect(task.trigger.getAttribute('aria-expanded')).toBe('false');
    if (first === 'confirmation') task.update(false);
    expect(task.trigger.textContent).toContain('Opus 4.8');
    expect(task.onModelChange).not.toHaveBeenCalled();
    expect(task.onProviderChange).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(task.trigger));
    expect(document.querySelector('[data-model-group-managed-banner]')).toBeNull();
    expect(task.trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps the managed picker available for retry after failed or rejected detach', async () => {
    const task = await renderManagedTask();
    fireEvent.click(task.detach());
    await task.confirm(false);
    task.onDetach.mockRejectedValueOnce(new Error('unavailable'));
    await act(async () => fireEvent.click(task.detach()));
    expect(task.trigger.getAttribute('aria-expanded')).toBe('true');
    task.onDetach.mockResolvedValueOnce(true);
    await act(async () => fireEvent.click(task.detach()));
    expect(task.onDetach).toHaveBeenCalledTimes(3);
    expect(task.trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it.each(['reopen', 'switch tasks'])('ignores an old detach confirmation after %s', async (action) => {
    const task = await renderManagedTask();
    fireEvent.click(task.detach());
    if (action === 'reopen') {
      await act(async () => fireEvent.click(task.trigger));
      expect(task.trigger.getAttribute('aria-expanded')).toBe('false');
      await act(async () => fireEvent.click(task.trigger));
    } else {
      task.update(true, 'task-b');
    }
    await task.confirm(true);
    expect(task.trigger.getAttribute('aria-expanded')).toBe('true');
    expect(task.detach()).toBeTruthy();
  });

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

  it.each([[undefined, 'low'], ['max', 'max']] as const)('shows the configured or legacy route default (%s)', (effort, expected) => {
    const route = routeConfig.routes[0];
    renderSelector({
      modelGroups: {
        config: { routes: [{ ...route, effort, candidates: route.candidates.map((candidate) => ({ ...candidate, effort: 'low' })) }] },
        active: { type: 'route', id: route.id },
        onSelect: vi.fn(),
      },
    });
    const trigger = screen.getByRole('button', { name: /大神/ });
    expect(trigger.querySelector('[data-model-group-trigger-effort]')?.textContent).toBe(expected);
  });

  it('lets a route draft set its own effort from the effort button and shows it on the button', async () => {
    const onChange = vi.fn();
    const routeDraft = (value: string | null, shortcut: boolean) => renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      ...(shortcut ? { useMorphPopover: true, showEffortShortcut: true } : {}),
      modelGroups: { config: routeConfig, active: { type: 'route', id: 'dashen' }, onSelect: vi.fn(), taskEffort: { value, onChange } },
    });
    const effortOf = () => screen.getByRole('button', { name: /大神/ }).querySelector('[data-model-group-trigger-effort]')?.textContent;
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
    expect(document.querySelector('[data-effort-quick-menu] [role="radio"]')).toBeNull();
    await act(async () => fireEvent.keyDown(slider, { key: 'ArrowRight' }));
    expect(onChange).toHaveBeenLastCalledWith('xhigh');
    view.unmount();
    routeDraft('low', false);
    expect(effortOf()).toBeTruthy();
    expect(effortOf()).not.toBe(routeLabel);
  });

  it('shows concrete default medium for unset custom route drafts, clears task override on return to route default, and clamps routeDefault badge on settled models', async () => {
    const onChange = vi.fn();
    const onManage = vi.fn();
    const unsetRouteConfig: ModelGroupsConfig = {
      routes: [{ ...routeConfig.routes[0]!, effort: undefined }],
    };
    const draftView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      modelGroups: {
        config: unsetRouteConfig,
        active: { type: 'route', id: 'dashen' },
        onSelect: vi.fn(),
        onManage,
        taskEffort: { value: null, onChange },
      },
    });
    const effortBtn = document.querySelector('[data-composer-effort-trigger]') as HTMLElement;
    expect(effortBtn.textContent).toContain('medium');
    expect(effortBtn.textContent).not.toContain('newChat.modelSelector.effortLabel');
    await act(async () => fireEvent.click(effortBtn));
    const slider = await waitFor(() => {
      const found = document.querySelector('[data-effort-quick-menu] [role="slider"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(document.querySelector('[data-effort-quick-menu]')?.textContent).toContain('modelGroups.picker.routeDefault');
    await act(async () => fireEvent.keyDown(slider, { key: 'ArrowRight' }));
    expect(onChange).toHaveBeenLastCalledWith('high');
    const settingsLink = document.querySelector('[data-effort-quick-action]') as HTMLElement;
    expect(settingsLink).toBeTruthy();
    await act(async () => fireEvent.click(settingsLink));
    expect(onManage).toHaveBeenCalledExactlyOnceWith('dashen');
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
    draftView.unmount();

    onChange.mockClear();
    const overrideView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      modelGroups: {
        config: unsetRouteConfig,
        active: { type: 'route', id: 'dashen' },
        onSelect: vi.fn(),
        taskEffort: { value: 'high', onChange },
      },
    });
    const overrideBtn = document.querySelector('[data-composer-effort-trigger]') as HTMLElement;
    await act(async () => fireEvent.click(overrideBtn));
    const overrideSlider = await waitFor(() => {
      const found = document.querySelector('[data-effort-quick-menu] [role="slider"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    await act(async () => fireEvent.keyDown(overrideSlider, { key: 'ArrowLeft' }));
    expect(onChange).toHaveBeenLastCalledWith(null);
    overrideView.unmount();

    const xhighConfig: ModelGroupsConfig = {
      routes: [{ ...routeConfig.routes[0]!, effort: 'xhigh' }],
    };
    const selection = { type: 'route' as const, id: 'dashen' };
    renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      effort: 'high',
      onEffortChange: vi.fn(),
      modelGroups: {
        config: xhighConfig,
        active: selection,
        managedMeta: { selection, routeName: '大神', autoSwitch: true },
        onSelect: vi.fn(),
      },
    });
    const settledBtn = document.querySelector('[data-composer-effort-trigger]') as HTMLElement;
    await act(async () => fireEvent.click(settledBtn));
    await waitFor(() => {
      const menu = document.querySelector('[data-effort-quick-menu]');
      expect(menu?.textContent).toContain('最高');
      expect(menu?.textContent).toContain('modelGroups.picker.routeDefault');
    });
  });

  it('shows the configured route effort in a draft, supports task overrides and uses the matched source on a settled task', async () => {
    const onChange = vi.fn();
    const mixedConfig: ModelGroupsConfig = {
      routes: [
        {
          id: 'expert',
          name: '专家',
          strategy: 'order',
          effort: 'xhigh',
          candidates: [
            { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-4-8', effort: 'high' },
            { agentKind: 'codex', providerId: 'openai', model: 'gpt-5', effort: 'low' },
          ],
        },
      ],
    };

    const draftView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      modelGroups: {
        config: mixedConfig,
        active: { type: 'route', id: 'expert' },
        onSelect: vi.fn(),
        taskEffort: { value: null, onChange },
      },
    });
    const effortBtn = document.querySelector('[data-composer-effort-trigger]') as HTMLElement;
    expect(effortBtn.textContent).toContain('xhigh');
    await act(async () => fireEvent.click(effortBtn));
    const slider = await waitFor(() => {
      const found = document.querySelector('[data-effort-quick-menu] [role="slider"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(document.querySelector('[data-effort-quick-value="xhigh"]')?.textContent).toContain('modelGroups.picker.routeDefault');
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => fireEvent.keyDown(slider, { key: 'Enter' }));
    expect(onChange).toHaveBeenLastCalledWith('xhigh');
    await act(async () => fireEvent.keyDown(slider, { key: 'ArrowLeft' }));
    expect(onChange).toHaveBeenLastCalledWith('high');
    draftView.unmount();

    onChange.mockClear();
    const overriddenView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      modelGroups: {
        config: mixedConfig,
        active: { type: 'route', id: 'expert' },
        onSelect: vi.fn(),
        taskEffort: { value: 'medium', onChange },
      },
    });
    const overrideBtn = document.querySelector('[data-composer-effort-trigger]') as HTMLElement;
    expect(overrideBtn.textContent).toContain('medium');
    await act(async () => fireEvent.click(overrideBtn));
    const resetBtn = await waitFor(() => {
      const found = document.querySelector('[data-effort-quick-reset]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    await act(async () => fireEvent.click(resetBtn));
    expect(onChange).toHaveBeenLastCalledWith(null);
    overriddenView.unmount();

    const onResetDeferredEffort = vi.fn();
    const pendingSelection = { type: 'route' as const, id: 'expert' };
    const pendingMixedView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      effort: 'low',
      onEffortChange: vi.fn(),
      modelGroups: {
        config: mixedConfig,
        active: pendingSelection,
        managedMeta: {
          selection: pendingSelection,
          routeName: '专家',
          autoSwitch: true,
          pendingSwitch: true,
          deferredEffort: 'high',
        },
        onSelect: vi.fn(),
        onResetDeferredEffort,
      },
    });
    await act(async () => fireEvent.click(document.querySelector('[data-composer-effort-trigger]') as HTMLElement));
    const pendingResetBtn = await waitFor(() => {
      const found = document.querySelector('[data-effort-quick-reset]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(pendingResetBtn.textContent).toContain('modelGroups.picker.restoreCustomEffort');
    await act(async () => fireEvent.click(pendingResetBtn));
    expect(onResetDeferredEffort).toHaveBeenCalledTimes(1);
    pendingMixedView.unmount();

    onResetDeferredEffort.mockClear();
    const onUniformEffortChange = vi.fn();
    const uniformPendingConfig: ModelGroupsConfig = {
      routes: [
        {
          id: 'uniform-expert',
          name: '统一专家',
          strategy: 'order',
          effort: 'high',
          candidates: [
            { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-4-8' },
            { agentKind: 'codex', providerId: 'openai', model: 'gpt-5' },
          ],
        },
      ],
    };
    const uniformSelection = { type: 'route' as const, id: 'uniform-expert' };
    const pendingUniformView = renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      effort: 'low',
      onEffortChange: onUniformEffortChange,
      modelGroups: {
        config: uniformPendingConfig,
        active: uniformSelection,
        managedMeta: {
          selection: uniformSelection,
          routeName: '统一专家',
          autoSwitch: true,
          pendingSwitch: true,
          deferredEffort: 'medium',
        },
        onSelect: vi.fn(),
        onResetDeferredEffort,
      },
    });
    await act(async () => fireEvent.click(document.querySelector('[data-composer-effort-trigger]') as HTMLElement));
    const uniformSlider = await waitFor(() => {
      const found = document.querySelector('[data-effort-quick-menu] [role="slider"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    await act(async () => fireEvent.keyDown(uniformSlider, { key: 'ArrowRight' }));
    expect(onResetDeferredEffort).toHaveBeenCalledTimes(1);
    expect(onUniformEffortChange).not.toHaveBeenCalled();
    pendingUniformView.unmount();

    const mergedSettledConfig: ModelGroupsConfig = {
      sourceRoutes: [{ id: 'auto:anthropic', name: 'Anthropic', strategy: 'order', sources: [{ providerId: 'anthropic' }] }],
      routes: [
        {
          id: 'expert-merged',
          name: '专家',
          strategy: 'order',
          effort: 'low',
          candidates: [
            {
              agentKind: 'cc',
              providerId: 'other-anthropic',
              model: 'claude-opus-4-8',
              effort: 'high',
              merged: { id: 'auto:anthropic', model: 'opus' },
            },
          ],
        },
        {
          id: 'src:auto:anthropic|opus',
          name: 'Opus 4.8',
          strategy: 'order',
          parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'opus' },
          candidates: [
            { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-4-8' },
          ],
        },
      ],
    };
    const selection = { type: 'route' as const, id: 'expert-merged' };
    renderSelector({
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      effort: 'high',
      onEffortChange: vi.fn(),
      modelGroups: {
        config: mergedSettledConfig,
        active: selection,
        managedMeta: { selection, routeName: '专家', autoSwitch: true },
        onSelect: vi.fn(),
      },
    });
    await act(async () => fireEvent.click(document.querySelector('[data-composer-effort-trigger]') as HTMLElement));
    await waitFor(() => {
      const menu = document.querySelector('[data-effort-quick-menu]');
      expect(menu?.textContent).toContain('最高');
      expect(menu?.textContent).toContain('modelGroups.picker.routeDefault');
    });
  });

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
    await act(async () => fireEvent.click(builtinTrigger));
    await waitFor(() => {
      expect(document.querySelector('[data-model-group="route:dashen"] [data-model-group-row-effort]')).toBeTruthy();
    });
    builtinView.unmount();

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

  it.each([false, true])('uses the pending route catalog (remote=%s) and preserves explicit draft plugin effort', async (remoteMember) => {
    const codexProvider = {
      id: 'openai',
      name: 'OpenAI',
      source: 'builtin',
      agents: ['codex'],
      auth: { method: 'api-key' },
      connected: true,
      routing: { codex: {} },
      models: {
        codex: [{ id: 'gpt-6', name: 'GPT-6', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }],
      },
    } as unknown as ProviderView;
    const anthropicProvider = {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'builtin',
      agents: ['claude-code'],
      auth: { method: 'oauth' },
      connected: true,
      remoteInvocationEnabled: true,
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [{ id: 'claude-opus-5', name: 'Claude Opus 5', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium' }],
      },
    } as unknown as ProviderView;
    providersRef.providers = remoteMember ? [codexProvider] : [codexProvider, anthropicProvider];
    const memberLocation = remoteMember ? { agentDeviceId: 'route-member-device' } : {};
    if (remoteMember) remoteCatalogs.set('route-member-device', { providers: [anthropicProvider], loading: false, error: null });
    const onEffortChange = vi.fn(async () => true);
    const selection = { type: 'route' as const, id: 'src:anthropic-opus' };
    const cfg = {
      sourceRoutes: [{
        id: 'auto:anthropic',
        name: 'Anthropic',
        strategy: 'expiring' as const,
        auto: true as const,
        sources: [{ providerId: 'anthropic', ...memberLocation }],
      }],
      routes: [{
        id: selection.id,
        name: 'Claude Opus 5',
        strategy: 'expiring' as const,
        parent: { id: 'auto:anthropic', name: 'Anthropic' },
        candidates: [{ agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-opus-5', ...memberLocation }],
      }],
    };
    const pendingView = renderSelector({
      modelId: 'gpt-6',
      currentProviderId: 'openai',
      vendorKey: 'codex',
      unifiedAgents: ['claude-code', 'codex'],
      effort: 'low',
      onEffortChange,
      actualRoute: true,
      unifiedPanel: true,
      quickConfig: {},
      useMorphPopover: true,
      showEffortShortcut: true,
      sessionEngineFilter: {
        currentAgent: 'codex',
        onCrossEngineSelect: vi.fn(),
      },
      modelGroups: {
        config: cfg,
        active: selection,
        managedMeta: {
          selection,
          routeName: 'Anthropic',
          parentId: 'auto:anthropic',
          parentName: 'Anthropic',
          isSourceRoute: true,
          autoSwitch: true,
          pendingSwitch: true,
          ...(remoteMember ? {} : { deferredEffort: 'high' }),
        },
        onSelect: vi.fn(),
        onPickMerged: vi.fn(),
      },
    });
    const pendingTrigger = screen.getByRole('button', { name: /Claude Opus 5/ });
    expect(pendingTrigger.querySelector('[data-route-source-mark]')).toBeTruthy();
    if (remoteMember) {
      const remoteEffortButton = document.querySelector<HTMLElement>('[data-composer-effort-trigger]');
      expect(remoteEffortButton).toBeTruthy();
      await act(async () => fireEvent.click(remoteEffortButton!));
      const remoteSlider = await screen.findByRole('slider');
      expect(remoteSlider.getAttribute('aria-valuenow')).toBe('1');
      await act(async () => fireEvent.keyDown(remoteSlider, { key: 'ArrowRight' }));
      expect(onEffortChange).toHaveBeenCalledWith('high');
      return;
    }
    await act(async () => {
      fireEvent.click(pendingTrigger);
    });
    const opusRow = await waitFor(() => {
      const row = document.querySelector<HTMLElement>('[data-unified-anchor="model::sroute:auto:anthropic::claude-opus-5"]');
      expect(row).toBeTruthy();
      return row!;
    });
    expect(opusRow.getAttribute('aria-selected')).toBe('true');
    expect(opusRow.querySelector('[data-route-source-mark]')).toBeTruthy();
    expect(document.querySelector('[data-picker-sub-tab="sroute:auto:anthropic"] [data-route-source-mark]')).toBeTruthy();
    const rowQuickBtn = opusRow.querySelector<HTMLElement>('[data-row-quick-config]');
    expect(rowQuickBtn).toBeTruthy();
    await act(async () => {
      fireEvent.click(rowQuickBtn!);
    });
    const rowSlider = await waitFor(() => {
      const sliders = document.querySelectorAll<HTMLElement>('[data-effort-quick-menu] [role="slider"]');
      const slider = sliders[sliders.length - 1];
      expect(slider).toBeTruthy();
      return slider!;
    });
    expect(rowSlider.getAttribute('aria-valuenow')).toBe('2');
    await act(async () => {
      fireEvent.keyDown(rowSlider, { key: 'ArrowRight' });
    });
    expect(onEffortChange).toHaveBeenCalledWith('max', expect.anything());
    pendingView.unmount();

    const agyEngine = {
      key: 'agy:agy',
      ghostId: 'agy',
      harnessId: 'agy',
      providerId: 'acp-plugin:agy:agy',
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low' as const, 'medium' as const, 'high' as const], defaultEffort: 'medium' as const }],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: false,
    };
    const onAttach = vi.fn();
    const onPluginSelect = vi.fn();
    const draftRouteSelection = { type: 'route' as const, id: 'src:agy-neon' };
    renderSelector({
      modelId: 'gpt-6',
      currentProviderId: 'openai',
      useMorphPopover: true,
      showEffortShortcut: true,
      onUnifiedSelect: vi.fn(),
      pluginEngines: {
        engines: [agyEngine],
        active: { providerId: agyEngine.providerId, modelId: 'gemini-4-neon', effort: 'medium' },
        onSelect: onPluginSelect,
      },
      modelGroups: {
        config: {
          sourceRoutes: [{
            id: 'auto:antigravity',
            name: 'Antigravity',
            strategy: 'expiring',
            auto: true,
            sources: [{ providerId: agyEngine.providerId }],
          }],
          routes: [{
            id: draftRouteSelection.id,
            name: 'Gemini 4 Neon',
            strategy: 'expiring',
            parent: { id: 'auto:antigravity', name: 'Antigravity' },
            candidates: [{ agentKind: 'acp', providerId: agyEngine.providerId, model: 'gemini-4-neon' }],
          }],
        },
        active: draftRouteSelection,
        onSelect: vi.fn(),
        onAttach,
      },
    });
    expect(document.querySelector('button[aria-haspopup="listbox"] [data-route-source-mark]')).toBeTruthy();
    const effortBtn = document.querySelector<HTMLElement>('[data-composer-effort-trigger]');
    expect(effortBtn).toBeTruthy();
    await act(async () => {
      fireEvent.click(effortBtn!);
    });
    const triggerSlider = await waitFor(() => {
      const slider = document.querySelector<HTMLElement>('[data-effort-quick-menu] [role="slider"]');
      expect(slider).toBeTruthy();
      return slider!;
    });
    await act(async () => {
      fireEvent.keyDown(triggerSlider, { key: 'ArrowRight' });
    });
    expect(onPluginSelect).toHaveBeenCalledWith({
      providerId: agyEngine.providerId,
      modelId: 'gemini-4-neon',
      effort: 'high',
    });
    expect(onAttach).toHaveBeenCalledWith(draftRouteSelection, 'high');
  });

  it('rejects a poisoned built-in merged route when adjusting draft plugin engine effort from the trigger shortcut', async () => {
    const anthropicProvider = {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'builtin',
      agents: ['claude-code'],
      auth: { method: 'oauth' },
      connected: true,
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [{ id: 'claude-fable-5-2', name: 'Claude Fable 5.2', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
      },
    } as unknown as ProviderView;
    providersRef.providers = [anthropicProvider];
    const agyEngine = {
      key: 'agy:agy',
      ghostId: 'agy',
      harnessId: 'agy',
      providerId: 'acp-plugin:agy:agy',
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low' as const, 'medium' as const, 'high' as const], defaultEffort: 'medium' as const },
        { id: 'gemini-4-direct', displayName: 'Gemini 4 Direct', efforts: ['low' as const, 'medium' as const, 'high' as const], defaultEffort: 'medium' as const },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: false,
    };
    const poisonedAnthropic = { type: 'route' as const, id: 'src:anthropic-fable' };
    const agyRoute = { type: 'route' as const, id: 'src:agy-neon' };
    const cfg = {
      sourceRoutes: [
        {
          id: 'auto:anthropic',
          name: 'Anthropic',
          strategy: 'expiring' as const,
          auto: true as const,
          sources: [{ providerId: 'anthropic' }],
        },
        {
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'expiring' as const,
          auto: true as const,
          sources: [{ providerId: agyEngine.providerId }],
        },
      ],
      routes: [
        {
          id: poisonedAnthropic.id,
          name: 'Claude Fable 5.2',
          strategy: 'expiring' as const,
          parent: { id: 'auto:anthropic', name: 'Anthropic' },
          candidates: [{ agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-fable-5-2' }],
        },
        {
          id: agyRoute.id,
          name: 'Gemini 4 Neon',
          strategy: 'expiring' as const,
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [{ agentKind: 'acp' as const, providerId: agyEngine.providerId, model: 'gemini-4-neon' }],
        },
      ],
    };

    const onAttachMerged = vi.fn();
    const onSelectMerged = vi.fn();
    const mergedView = renderSelector({
      modelId: 'claude-fable-5-2',
      currentProviderId: 'anthropic',
      useMorphPopover: true,
      showEffortShortcut: true,
      onUnifiedSelect: vi.fn(),
      pluginEngines: {
        engines: [agyEngine],
        active: { providerId: agyEngine.providerId, modelId: 'gemini-4-neon', effort: 'medium' },
        onSelect: onSelectMerged,
      },
      modelGroups: {
        config: cfg,
        active: poisonedAnthropic,
        onSelect: vi.fn(),
        onAttach: onAttachMerged,
      },
    });
    expect(document.querySelector('button[aria-haspopup="listbox"] [data-route-source-mark]')).toBeTruthy();
    const mergedEffortBtn = document.querySelector<HTMLElement>('[data-composer-effort-trigger]');
    expect(mergedEffortBtn).toBeTruthy();
    await act(async () => fireEvent.click(mergedEffortBtn!));
    const mergedSlider = await waitFor(() => {
      const slider = document.querySelector<HTMLElement>('[data-effort-quick-menu] [role="slider"]');
      expect(slider).toBeTruthy();
      return slider!;
    });
    await act(async () => fireEvent.keyDown(mergedSlider, { key: 'ArrowRight' }));
    expect(onSelectMerged).toHaveBeenCalledWith({
      providerId: agyEngine.providerId,
      modelId: 'gemini-4-neon',
      effort: 'high',
    });
    expect(onAttachMerged).toHaveBeenCalledWith(agyRoute, 'high');
    expect(onAttachMerged).not.toHaveBeenCalledWith(poisonedAnthropic, expect.anything());
    mergedView.unmount();

    const onAttachDirect = vi.fn();
    const onSelectDirect = vi.fn();
    renderSelector({
      modelId: 'claude-fable-5-2',
      currentProviderId: 'anthropic',
      unifiedPanel: true,
      useMorphPopover: true,
      showEffortShortcut: true,
      onUnifiedSelect: vi.fn(),
      pluginEngines: {
        engines: [agyEngine],
        active: { providerId: agyEngine.providerId, modelId: 'gemini-4-direct', effort: 'medium' },
        onSelect: onSelectDirect,
      },
      modelGroups: {
        config: cfg,
        active: poisonedAnthropic,
        onSelect: vi.fn(),
        onAttach: onAttachDirect,
      },
    });
    const directTrigger = document.querySelector<HTMLElement>('button[aria-haspopup="listbox"]');
    expect(directTrigger).toBeTruthy();
    expect(directTrigger!.querySelector('[data-route-source-mark]')).toBeNull();
    await act(async () => fireEvent.click(directTrigger!));
    const directRow = await waitFor(() => {
      const row = document.querySelector<HTMLElement>(`[data-plugin-engine-model="${agyEngine.providerId}#gemini-4-direct"]`);
      expect(row).toBeTruthy();
      return row!;
    });
    expect(directRow.getAttribute('aria-selected')).toBe('true');
    await act(async () => fireEvent.click(directTrigger!));

    const directEffortBtn = document.querySelector<HTMLElement>('[data-composer-effort-trigger]');
    expect(directEffortBtn).toBeTruthy();
    await act(async () => fireEvent.click(directEffortBtn!));
    const directSlider = await waitFor(() => {
      const slider = document.querySelector<HTMLElement>('[data-effort-quick-menu] [role="slider"]');
      expect(slider).toBeTruthy();
      return slider!;
    });
    await act(async () => fireEvent.keyDown(directSlider, { key: 'ArrowRight' }));
    expect(onSelectDirect).toHaveBeenCalledWith({
      providerId: agyEngine.providerId,
      modelId: 'gemini-4-direct',
      effort: 'high',
    });
    expect(onAttachDirect).not.toHaveBeenCalled();
  });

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

    onSelectEffort.mockClear();
    onAttach.mockClear();
    const onTaskEffort = vi.fn();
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
          taskEffort: { value: null, onChange: onTaskEffort },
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
    expect(onTaskEffort).toHaveBeenCalledExactlyOnceWith('high');
    expect(onAttach).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();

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
});

describe('saved user routes across windows', () => {
  type DraftWindow = typeof import('@/state/newMakerDraft');
  let win1: DraftWindow;
  let win2: DraftWindow;

  beforeAll(async () => {
    const loadDraftWindow = () => {
      // reset-modules: 模拟双 Electron 窗口各自独立的 newMakerDraft 模块单例（共享同一 localStorage）
      vi.resetModules();
      return import('@/state/newMakerDraft');
    };

    win1 = await loadDraftWindow();
    win2 = await loadDraftWindow();
  });

  it('keeps another window’s pinned same-device ACP selection when a stale window adjusts effort from the merged ACP capsule shortcut', async () => {
    const ownerId = 'owner-dual-window-acp-capsule-pin';
    const providerId = 'acp-plugin:antigravity:agy';
    const modelId = 'gemini-4-neon';
    const routeId = 'src:antigravity|gemini-4-neon';
    const agyA = {
      key: 'antigravity:agy',
      ghostId: 'antigravity',
      harnessId: 'agy',
      providerId,
      deviceId: 'computer-a',
      deviceName: 'Computer A',
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [{ id: modelId, displayName: 'Gemini 4 Neon', efforts: ['low' as const, 'medium' as const, 'high' as const], defaultEffort: 'medium' as const }],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: true,
    };
    const agyB = {
      ...agyA,
      deviceId: 'computer-b',
      deviceName: 'Computer B',
    };
    const mergedPluginConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:antigravity',
        name: 'Antigravity',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId, agentDeviceId: 'computer-a' },
          { providerId, agentDeviceId: 'computer-b' },
        ],
      }],
      routes: [{
        id: routeId,
        name: 'Gemini 4 Neon',
        strategy: 'expiring',
        parent: { id: 'auto:antigravity', name: 'Antigravity' },
        candidates: [
          { agentKind: 'acp', providerId, model: modelId, agentDeviceId: 'computer-a' },
          { agentKind: 'acp', providerId, model: modelId, agentDeviceId: 'computer-b' },
        ],
      }],
    };

    try {
      window.localStorage.clear();
      win1.__resetForTest();
      win1.setNewMakerDraftOwner(ownerId);
      win1.patchDraft({
        pluginEngine: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
        modelGroup: { type: 'route', id: routeId },
        sourcePinned: false,
      });

      win2.__resetForTest();
      win2.setNewMakerDraftOwner(ownerId);
      win2.patchDraft({
        pluginEngine: { providerId, deviceId: 'computer-a', modelId, effort: 'low' },
        modelGroup: null,
        sourcePinned: true,
      });

      expect(win1.getDraft().modelGroup).toEqual({ type: 'route', id: routeId });
      expect(win1.getDraft().pluginEngineSourcePinned).toBe(false);

      const onAttachStale = vi.fn((selection: { type: 'route'; id: string; deviceId?: string }) => {
        win1.patchDraft({ modelGroup: selection, sourcePinned: false });
      });
      const onSelectEffortStale = vi.fn((selection: { providerId: string; deviceId?: string; modelId: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' }) => {
        const current = win1.getDraft();
        return win1.updatePluginEngineEffortIfCurrent(selection, {
          modelGroupId: current.modelGroup?.id ?? null,
          modelGroupDeviceId: current.modelGroup?.deviceId ?? null,
          sourcePinned: win1.isDraftSourcePinned(current),
        });
      });

      const staleView = renderSelector({
        unifiedPanel: true,
        quickConfig: {},
        useMorphPopover: true,
        showEffortShortcut: true,
        onUnifiedSelect: vi.fn(),
        modelGroups: {
          config: mergedPluginConfig,
          active: { type: 'route', id: routeId },
          onSelect: vi.fn(),
          onAttach: onAttachStale,
        },
        pluginEngines: {
          engines: [agyA, agyB],
          active: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
          onSelect: vi.fn(),
          onSelectEffort: onSelectEffortStale,
        },
      });

      const staleEffortBtn = document.querySelector<HTMLElement>('[data-composer-effort-trigger]');
      expect(staleEffortBtn).toBeTruthy();
      await act(async () => fireEvent.click(staleEffortBtn!));
      const staleSlider = await waitFor(() => {
        const found = document.querySelector<HTMLElement>('[data-effort-quick-menu] [role="slider"]');
        expect(found).toBeTruthy();
        return found!;
      });
      await act(async () => fireEvent.keyDown(staleSlider, { key: 'ArrowRight' }));

      expect(onSelectEffortStale).toHaveBeenCalledExactlyOnceWith({
        providerId,
        deviceId: 'computer-a',
        modelId,
        effort: 'high',
      });
      expect(onSelectEffortStale.mock.results[0]?.value).toBe(false);
      expect(onAttachStale).not.toHaveBeenCalled();
      staleView.unmount();

      win2.__reloadForTest();
      win2.setNewMakerDraftOwner(ownerId);
      const persistedAfterStale = win2.getDraft();
      expect(persistedAfterStale.pluginEngine).toMatchObject({
        providerId,
        deviceId: 'computer-a',
        modelId,
        effort: 'low',
      });
      expect(persistedAfterStale.modelGroup).toBeNull();
      expect(persistedAfterStale.pluginEngineSourcePinned).toBe(true);
      expect(win2.isDraftSourcePinned(persistedAfterStale)).toBe(true);

      win1.patchDraft({
        pluginEngine: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
        modelGroup: { type: 'route', id: routeId },
        sourcePinned: false,
      });
      const onAttachAfterWriteRace = vi.fn((selection: { type: 'route'; id: string; deviceId?: string }) => {
        win1.patchDraft({ modelGroup: selection, sourcePinned: false });
      });
      const onTaskEffortAfterWriteRace = vi.fn();
      const onSelectEffortAfterWriteRace = vi.fn((selection: { providerId: string; deviceId?: string; modelId: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' }) => {
        const current = win1.getDraft();
        const applied = win1.updatePluginEngineEffortIfCurrent(selection, {
          modelGroupId: current.modelGroup?.id ?? null,
          modelGroupDeviceId: current.modelGroup?.deviceId ?? null,
          sourcePinned: win1.isDraftSourcePinned(current),
        });
        win2.__reloadForTest();
        win2.setNewMakerDraftOwner(ownerId);
        win2.patchDraft({
          pluginEngine: { providerId, deviceId: 'computer-a', modelId, effort: 'low' },
          modelGroup: null,
          sourcePinned: true,
        });
        return applied;
      });
      const interleaveView = renderSelector({
        unifiedPanel: true,
        quickConfig: {},
        useMorphPopover: true,
        showEffortShortcut: true,
        onUnifiedSelect: vi.fn(),
        modelGroups: {
          config: mergedPluginConfig,
          active: { type: 'route', id: routeId },
          onSelect: vi.fn(),
          onAttach: onAttachAfterWriteRace,
          taskEffort: { value: null, onChange: onTaskEffortAfterWriteRace },
        },
        pluginEngines: {
          engines: [agyA, agyB],
          active: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
          onSelect: vi.fn(),
          onSelectEffort: onSelectEffortAfterWriteRace,
        },
      });
      const interleaveEffortBtn = document.querySelector<HTMLElement>('[data-composer-effort-trigger]');
      expect(interleaveEffortBtn).toBeTruthy();
      await act(async () => fireEvent.click(interleaveEffortBtn!));
      const interleaveSlider = await waitFor(() => {
        const found = document.querySelector<HTMLElement>('[data-effort-quick-menu] [role="slider"]');
        expect(found).toBeTruthy();
        return found!;
      });
      await act(async () => fireEvent.keyDown(interleaveSlider, { key: 'ArrowRight' }));
      expect(onSelectEffortAfterWriteRace.mock.results[0]?.value).toBe(true);
      expect(onAttachAfterWriteRace).not.toHaveBeenCalled();
      interleaveView.unmount();

      win2.__reloadForTest();
      win2.setNewMakerDraftOwner(ownerId);
      const persistedAfterInterleave = win2.getDraft();
      expect(persistedAfterInterleave.pluginEngine).toMatchObject({
        providerId,
        deviceId: 'computer-a',
        modelId,
        effort: 'low',
      });
      expect(persistedAfterInterleave.modelGroup).toBeNull();
      expect(persistedAfterInterleave.pluginEngineSourcePinned).toBe(true);
      expect(win2.isDraftSourcePinned(persistedAfterInterleave)).toBe(true);

      win1.patchDraft({
        pluginEngine: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
        modelGroup: { type: 'route', id: routeId },
        sourcePinned: false,
      });
      const onAttachSynced = vi.fn((selection: { type: 'route'; id: string; deviceId?: string }) => {
        win1.patchDraft({ modelGroup: selection, sourcePinned: false });
      });
      const onTaskEffortSynced = vi.fn();
      const onSelectEffortSynced = vi.fn((selection: { providerId: string; deviceId?: string; modelId: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' }) => {
        const current = win1.getDraft();
        return win1.updatePluginEngineEffortIfCurrent(selection, {
          modelGroupId: current.modelGroup?.id ?? null,
          modelGroupDeviceId: current.modelGroup?.deviceId ?? null,
          sourcePinned: win1.isDraftSourcePinned(current),
        });
      });
      const syncedView = renderSelector({
        unifiedPanel: true,
        quickConfig: {},
        useMorphPopover: true,
        showEffortShortcut: true,
        onUnifiedSelect: vi.fn(),
        modelGroups: {
          config: mergedPluginConfig,
          active: { type: 'route', id: routeId },
          onSelect: vi.fn(),
          onAttach: onAttachSynced,
          taskEffort: { value: null, onChange: onTaskEffortSynced },
        },
        pluginEngines: {
          engines: [agyA, agyB],
          active: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
          onSelect: vi.fn(),
          onSelectEffort: onSelectEffortSynced,
        },
      });
      const syncedEffortBtn = document.querySelector<HTMLElement>('[data-composer-effort-trigger]');
      expect(syncedEffortBtn).toBeTruthy();
      await act(async () => fireEvent.click(syncedEffortBtn!));
      const syncedSlider = await waitFor(() => {
        const found = document.querySelector<HTMLElement>('[data-effort-quick-menu] [role="slider"]');
        expect(found).toBeTruthy();
        return found!;
      });
      await act(async () => fireEvent.keyDown(syncedSlider, { key: 'ArrowRight' }));
      expect(onSelectEffortSynced.mock.results[0]?.value).toBe(true);
      expect(onAttachSynced).not.toHaveBeenCalled();
      expect(onTaskEffortSynced).toHaveBeenCalledExactlyOnceWith('high');
      syncedView.unmount();

      win2.__reloadForTest();
      win2.setNewMakerDraftOwner(ownerId);
      const persistedAfterSynced = win2.getDraft();
      expect(persistedAfterSynced.pluginEngine).toMatchObject({
        providerId,
        deviceId: 'computer-a',
        modelId,
        effort: 'high',
      });
      expect(persistedAfterSynced.modelGroup).toEqual({ type: 'route', id: routeId });
      expect(persistedAfterSynced.pluginEngineSourcePinned).toBe(false);
      expect(win2.isDraftSourcePinned(persistedAfterSynced)).toBe(false);

      win1.patchDraft({
        pluginEngine: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
        modelGroup: { type: 'route', id: routeId },
        sourcePinned: false,
      });
      const onAttachPanelInterleave = vi.fn((selection: { type: 'route'; id: string; deviceId?: string }) => {
        win1.patchDraft({ modelGroup: selection, sourcePinned: false });
      });
      const onTaskEffortPanelInterleave = vi.fn();
      const onSelectEffortPanelInterleave = vi.fn((selection: { providerId: string; deviceId?: string; modelId: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' }) => {
        const current = win1.getDraft();
        const applied = win1.updatePluginEngineEffortIfCurrent(selection, {
          modelGroupId: current.modelGroup?.id ?? null,
          modelGroupDeviceId: current.modelGroup?.deviceId ?? null,
          sourcePinned: win1.isDraftSourcePinned(current),
        });
        win2.__reloadForTest();
        win2.setNewMakerDraftOwner(ownerId);
        win2.patchDraft({
          pluginEngine: { providerId, deviceId: 'computer-a', modelId, effort: 'low' },
          modelGroup: null,
          sourcePinned: true,
        });
        return applied;
      });
      const panelInterleaveView = render(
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
            active: { type: 'route', id: routeId },
            onSelect: vi.fn(),
            onAttach: onAttachPanelInterleave,
            taskEffort: { value: null, onChange: onTaskEffortPanelInterleave },
          }}
          pluginEngines={{
            engines: [agyA, agyB],
            active: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
            onSelect: vi.fn(),
            onSelectEffort: onSelectEffortPanelInterleave,
          }}
        />,
      );
      const panelMergedRow = await waitFor(() => {
        const section = document.querySelector<HTMLElement>('[data-plugin-engines-section]');
        expect(section).toBeTruthy();
        const found = within(section!).getAllByRole('option').find((el) => el.textContent?.includes('Gemini 4 Neon'));
        expect(found).toBeTruthy();
        return found as HTMLElement;
      });
      const panelCustomize = panelMergedRow.querySelector<HTMLElement>('[data-row-quick-config], [data-row-customize]');
      expect(panelCustomize).toBeTruthy();
      await act(async () => fireEvent.click(panelCustomize!));
      const panelSlider = await waitFor(() => {
        const sliders = Array.from(document.querySelectorAll<HTMLElement>('[role="slider"]'));
        expect(sliders.length).toBeGreaterThan(0);
        return sliders[sliders.length - 1]!;
      });
      await act(async () => fireEvent.keyDown(panelSlider, { key: 'ArrowRight' }));
      expect(onSelectEffortPanelInterleave).toHaveBeenCalledExactlyOnceWith({
        providerId,
        deviceId: 'computer-a',
        modelId,
        effort: 'high',
      });
      expect(onSelectEffortPanelInterleave.mock.results[0]?.value).toBe(true);
      expect(onAttachPanelInterleave).not.toHaveBeenCalled();
      panelInterleaveView.unmount();

      win2.__reloadForTest();
      win2.setNewMakerDraftOwner(ownerId);
      const persistedAfterPanelInterleave = win2.getDraft();
      expect(persistedAfterPanelInterleave.pluginEngine).toMatchObject({
        providerId,
        deviceId: 'computer-a',
        modelId,
        effort: 'low',
      });
      expect(persistedAfterPanelInterleave.modelGroup).toBeNull();
      expect(persistedAfterPanelInterleave.pluginEngineSourcePinned).toBe(true);
      expect(win2.isDraftSourcePinned(persistedAfterPanelInterleave)).toBe(true);

      const onAttachSwitchToRoute = vi.fn((selection: { type: 'route'; id: string; deviceId?: string }) => {
        win1.patchDraft({ modelGroup: selection, sourcePinned: false });
      });
      const onSelectEffortSwitchToRoute = vi.fn((selection: { providerId: string; deviceId?: string; modelId: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' }) => {
        win1.patchDraft({
          pluginEngine: {
            providerId: selection.providerId,
            ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
            modelId: selection.modelId,
            ...(selection.effort ? { effort: selection.effort } : {}),
          },
        });
        return true;
      });
      const switchView = render(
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
            active: null,
            memberPinned: true,
            onSelect: vi.fn(),
            onAttach: onAttachSwitchToRoute,
          }}
          pluginEngines={{
            engines: [agyA, agyB],
            active: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
            onSelect: vi.fn(),
            onSelectEffort: onSelectEffortSwitchToRoute,
          }}
        />,
      );
      const switchModelGroupsTab = document.querySelector<HTMLElement>('[data-rail-item="model-groups"]');
      expect(switchModelGroupsTab).toBeTruthy();
      await act(async () => fireEvent.click(switchModelGroupsTab!));
      const switchSubTab = document.querySelector<HTMLElement>('[data-picker-sub-tab="sroute:auto:antigravity"]');
      expect(switchSubTab).toBeTruthy();
      await act(async () => fireEvent.click(switchSubTab!));
      const switchMergedRow = await waitFor(() => {
        const section = document.querySelector<HTMLElement>('[data-plugin-engines-section]');
        expect(section).toBeTruthy();
        const found = within(section!).getAllByRole('option').find((el) => el.textContent?.includes('Gemini 4 Neon'));
        expect(found).toBeTruthy();
        return found as HTMLElement;
      });
      const switchCustomize = switchMergedRow.querySelector<HTMLElement>('[data-row-quick-config], [data-row-customize]');
      expect(switchCustomize).toBeTruthy();
      await act(async () => fireEvent.click(switchCustomize!));
      const switchSlider = await waitFor(() => {
        const sliders = Array.from(document.querySelectorAll<HTMLElement>('[role="slider"]'));
        expect(sliders.length).toBeGreaterThan(0);
        return sliders[sliders.length - 1]!;
      });
      await act(async () => fireEvent.keyDown(switchSlider, { key: 'ArrowRight' }));
      expect(onAttachSwitchToRoute).toHaveBeenCalledExactlyOnceWith({ type: 'route', id: routeId }, 'high');
      switchView.unmount();
    } finally {
      win1.__resetForTest();
      win2.__resetForTest();
      window.localStorage.clear();
    }
  });
});

it('picks a standalone Claude Max source in the teammate field separately from its pool and aggregate', async () => {
  const max = 'anthropic-sub-12345678';
  const alias = 'anthropic-sub-87654321';
  const model = 'claude-sonnet';
  const source = (id: string, name: string) => ({
    id, name, source: 'builtin', agents: ['claude-code'], auth: { method: 'oauth' }, connected: true,
    routing: { 'claude-code': {} }, models: { 'claude-code': [{ id: model, name: 'Claude Sonnet', efforts: [] }] },
  });
  providersRef.providers = [
    source('anthropic', 'Team'), { ...source(alias, 'Claude Max'), subscriptionPoolAlias: true, subscriptionPoolTarget: 'anthropic' },
    { ...source(max, 'Claude Max'), subscriptionAccountKeys: ['fixture-max'] },
  ];
  const config: ModelGroupsConfig = {
    sourceRoutes: [{ id: 'auto:anthropic', name: 'Anthropic', strategy: 'order',
      sources: [{ providerId: 'anthropic' }, { providerId: max }, { providerId: 'acp-plugin:test:antigravity', sameModelsOnly: true }] }],
    routes: [{ id: 'src:sonnet', name: 'Claude Sonnet', strategy: 'order', parent: { id: 'auto:anthropic', name: 'Anthropic' },
      candidates: [{ providerId: 'anthropic', agentKind: 'cc', model }, { providerId: max, agentKind: 'cc', model }] }],
  };
  const { BotModelChainEditor } = await import('../features/bots/BotModelChainEditor');
  const catalogs = await import('@/hooks/useDeviceProviders');
  const locations = await import('@/hooks/useModelRouteDevices');
  const devices = vi.spyOn(locations, 'useModelRouteDevices').mockReturnValue({ leadAgentDeviceId: null, devices: undefined });
  const catalog = vi.spyOn(catalogs, 'useDeviceProviders').mockReturnValue({
    providers: providersRef.providers as ProviderView[], loading: false, error: null, unsupported: false,
  });
  try {
    const select = vi.fn();
    const initial = { harness: 'claude' as const, providerId: 'anthropic', model, effort: '', fastMode: false };
    const editor = (value: typeof initial[]) => <BotModelChainEditor deviceId="fixture-host" value={value}
      hostModelGroups={config} onChange={select} />;
    const view = render(editor([initial]));
    await openDropdown();
    const row = (providerId: string) => document.querySelector<HTMLElement>(`[data-unified-anchor="model::${providerId}::${model}"]`);
    const rail = (key: string) => document.querySelector<HTMLElement>(`[data-rail-item="${key}"]`);
    expect(rail('provider:anthropic')).toBeTruthy();
    expect(rail('model-groups')).toBeTruthy();
    expect(rail('provider:' + alias)).toBeNull();
    await act(async () => fireEvent.click(rail('provider:' + max)!));
    expect(row(alias)).toBeNull();
    expect(row(max)).toBeTruthy();
    await act(async () => fireEvent.click(row(max)!));
    expect(select).toHaveBeenCalledWith([{ ...initial, providerId: max }]);
    view.unmount();
    render(editor(select.mock.lastCall![0]));
    expect(screen.getByRole('button', { name: /Select model/ }).querySelector('[data-route-source-mark]')).toBeNull();
  } finally {
    catalog.mockRestore();
    devices.mockRestore();
  }
});
