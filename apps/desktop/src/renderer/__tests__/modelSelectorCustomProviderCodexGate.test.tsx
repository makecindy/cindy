// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { __resetForTest as resetRecent, recordRecentModel } from '../state/recentModels';
import { __resetForTest as resetFavorites, addModelFavorite } from '../state/modelFavorites';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useOptionalDataOwnerGeneration: () => 0, useOptionalAuthUser: () => null, useOptionalAuthDeviceId: () => null }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      const translations: Record<string, string> = {
        'settings.providers.xd.title': 'Cindy AI',
        'newChat.modelSelector.trigger.placeholder': '选择模型',
        'newChat.modelSelector.trigger.aria': `Select model. Current: ${options?.model ?? ''}`,
        'newChat.modelSelector.trigger.ariaWithEffort': `Select model. Current: ${options?.model ?? ''}, effort: ${options?.effort ?? ''}`,
        'newChat.modelSelector.search.noResults': '无匹配模型',
        'newChat.modelSelector.pricing.free': '限时免费',
        'newChat.modelSelector.source.disconnected': '已断开',
      };
      return translations[key] ?? options?.defaultValue ?? (options?.model && key.includes('upstreamApplication.description') ? key + ' ' + options.model : key);
    },
  }),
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
    PopoverContent: ({ children }: { children: React.ReactNode }) => {
      const state = React.useContext(OpenContext);
      return state.open
        ? React.createElement('div', { 'data-testid': 'model-options-popover' }, children)
        : null;
    },
  };
});

vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: vi.fn() }));

vi.mock('@/hooks/useAgentCapabilities', () => ({
  evictDeviceCapabilities: vi.fn(),
  prefetchDeviceCapabilities: vi.fn(async () => {}),
  useAgentCapabilities: () => ({ capabilities: null, loading: false, error: null }),
}));

vi.mock('@/hooks/useApiKey', () => ({
  useApiKey: () => ({ hasSavedKey: false }),
}));

vi.mock('@/hooks/useConnectedSource', () => ({
  useConnectedSource: () => ({ hasConnectedSource: true, loading: false }),
}));

vi.mock('@/hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => ({}),
  useReferenceModelPricing: () => ({}),
}));

const providersRef = vi.hoisted(() => {
  const codexModel = (id: string, name: string) => ({
    id,
    name,
    contextWindow: 200000,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
  });
  const DEFAULT_PROVIDERS = [
    {
      id: 'xd',
      name: 'Cindy AI',
      source: 'builtin',
      agents: ['codex'],
      auth: { method: 'api-key' },
      routing: { codex: {} },
      connected: true,
      models: { codex: [codexModel('codex/gpt-5.5', 'GPT-5.5')] },
    },
    {
      id: 'custom-litellm',
      name: '自建 LiteLLM',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'api-key' },
      routing: { codex: {} },
      connected: true,
      models: { codex: [codexModel('codex/gpt-5.6-sol', 'codex/gpt-5.6-sol')] },
    },
  ] as unknown[];
  return { DEFAULT_PROVIDERS, providers: DEFAULT_PROVIDERS };
});
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: providersRef.providers, providerOrder: [] }),
}));

vi.mock('@/hooks/useDeviceProviders', () => ({
  evictDeviceProviders: vi.fn(),
  prefetchDeviceProviders: vi.fn(async () => {}),
  useDeviceProviders: () => ({
    providers: [],
    loading: false,
    error: null,
    unsupported: false,
  }),
}));

vi.mock('@/lib/providerModels', () => ({
  providerMonogram: (name: string) => name.slice(0, 1).toUpperCase(),
  isLocalOnlyProviderForAgent: () => false,
  filterChatBridgedCodexProviders: (providers: unknown[]) => providers,
  resolveVisibleModelAgentKind: ({ agentKind }: { agentKind: string | null }) =>
    agentKind ?? 'codex',
  selectVisibleModels: () => [],
}));

vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: () => true,
  useModelVisibilityVersion: () => 0,
}));

vi.mock('@/state/providerModelMemory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/state/providerModelMemory')>()),
  useProviderModelMemoryVersion: () => 0,
}));

vi.mock('@/state/deviceLinkModelMirror', () => ({
  useDeviceLinkModelMirrorVersion: () => 0,
}));

import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { useSshCodexProviders } from '@/hooks/useSshCodexProviders';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';

const requestProviderModelsAutoRefresh = vi.fn(async () => ({ ok: true as const }));

beforeEach(() => {
  requestProviderModelsAutoRefresh.mockClear();
  providersRef.providers = providersRef.DEFAULT_PROVIDERS;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { requestProviderModelsAutoRefresh },
  };
});

function renderSelector(
  props: Partial<React.ComponentProps<typeof ModelSelector>> = {},
  withConfirmDialog = false,
) {
  const selector = React.createElement(ModelSelector, { purpose: 'chat',
    modelId: 'codex/gpt-5.5',
    effort: 'high',
    onModelChange: vi.fn(),
    onEffortChange: vi.fn(),
    vendorKey: 'codex',
    currentProviderId: 'xd',
    onProviderChange: vi.fn(),
    ...props,
  });
  return render(
    withConfirmDialog ? <ConfirmDialogProvider>{selector}</ConfirmDialogProvider> : selector,
  );
}

async function openDropdown(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Select model/ }));
  });
}

describe('ModelSelector codex/ key gate scope (#1568)', () => {
  it('keeps custom-provider codex/ models selectable without a saved gateway key', async () => {
    renderSelector();
    await openDropdown();
    fireEvent.click(document.querySelector<HTMLElement>('[data-rail-item="all"]')!);
    const popover = screen.getByTestId('model-options-popover');
    const options = within(popover).getAllByRole('option');
    const customRow = options.find((row) =>
      within(row).queryByText('codex/gpt-5.6-sol'),
    );
    expect(customRow).toBeTruthy();
    expect(customRow?.hasAttribute('aria-disabled')).toBe(false);
  });

  it('still disables XD gateway codex/ models without a saved gateway key', async () => {
    renderSelector();
    await openDropdown();
    const popover = screen.getByTestId('model-options-popover');
    const options = within(popover).getAllByRole('option');
    const gatewayRow = options.find((row) => within(row).queryByText('GPT-5.5'));
    expect(gatewayRow).toBeTruthy();
    expect(gatewayRow?.getAttribute('aria-disabled')).toBe('true');
  });

  it.each([
    ['XD gateway codex/ model keeps budget gradient', 'xd', 'codex/gpt-5.5', 'GPT-5.5', true],
    ['custom user provider codex/ model uses normal text', 'custom-litellm', 'codex/gpt-5.6-sol', 'codex/gpt-5.6-sol', false],
    ['organization provider openai-codex/ model uses normal text', 'org-relay', 'openai-codex/gpt-6.1-terra', 'GPT-6.1 Terra · ChatGPT', false],
  ] as const)('%s', (_label, currentProviderId, modelId, expectedText, expectGradient) => {
    providersRef.providers = [
      ...providersRef.DEFAULT_PROVIDERS,
      {
        id: 'org-relay',
        name: 'T-Relay',
        source: 'organization',
        agents: ['codex'],
        auth: { method: 'api-key' },
        routing: { codex: {} },
        connected: true,
        models: {
          codex: [{
            id: 'openai-codex/gpt-6.1-terra',
            name: 'GPT-6.1 Terra · ChatGPT',
            contextWindow: 200000,
            efforts: ['medium'],
            defaultEffort: 'medium',
          }],
        },
      },
    ];
    try {
      renderSelector({ currentProviderId, modelId });
      const trigger = screen.getByRole('button', { name: /Select model/ });
      const labelSpan = within(trigger).getByText(expectedText);
      const hasGradient = labelSpan.getAttribute('style')?.includes('--model-budget-gradient') ?? false;
      expect(hasGradient).toBe(expectGradient);
    } finally {
      cleanup();
    }
  });
});

it('keeps a paid-model cancellation on the current route, then confirms the billing hash route', async () => {
  const originalHref = window.location.href;
  const originalHistoryState = window.history.state;
  vi.useFakeTimers();
  window.location.hash = '#/model-selector';
  const onModelChange = vi.fn();
  const onProviderChange = vi.fn();
  providersRef.providers = [{
    ...(providersRef.DEFAULT_PROVIDERS[1] as Record<string, unknown>),
    models: {
      codex: [{
        id: 'codex/gpt-paid',
        name: 'Paid model',
        contextWindow: 200000,
        efforts: ['high'],
        defaultEffort: 'high',
        availability: 'requires_payment',
      }],
    },
  }];

  try {
    renderSelector({ onModelChange, onProviderChange }, true);
    await openDropdown();
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /Paid model/ }));
    });
    expect(window.location.hash).toBe('#/model-selector');
    await act(async () => {
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', {
        name: 'commonUi.confirmDialog.cancel',
      }));
    });
    expect(window.location.hash).toBe('#/model-selector');
    expect(screen.queryByRole('alertdialog')).toBeNull();

    await act(async () => { vi.advanceTimersByTime(200); });
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /Paid model/ }));
    });
    await act(async () => {
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', {
        name: 'newChat.modelSelector.paymentRequired.action',
      }));
    });
    expect(window.location.hash).toBe('#/settings?tab=billing');
    expect(onModelChange).not.toHaveBeenCalled();
    expect(onProviderChange).not.toHaveBeenCalled();
  } finally {
    cleanup();
    vi.useRealTimers();
    window.history.replaceState(originalHistoryState, '', originalHref);
  }
});

const upstreamGuide = { hint: 'Complete model training', description: 'Review the training guide.\nThen submit the application.' };
it.each([
  ['directory', 'https://apply.example.test/22', undefined],
  ['provider', undefined, undefined],
  ['recent', 'https://apply.example.test/22', upstreamGuide],
  ['favorites', 'https://apply.example.test/22', upstreamGuide],
  ['favorites', undefined, { hint: undefined, description: upstreamGuide.description }],
  ['current-in-all', 'https://apply.example.test/22', undefined],
  ['mixed', 'https://apply.example.test/22', undefined],
  ['legacy', 'https://apply.example.test/22', upstreamGuide],
] as const)(
  'shows the application guide in %s (%s)',
  async (view, applyUrl, customGuide) => {
    const originalHref = window.location.href;
    const openExternal = vi.fn(async () => ({ success: true }));
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      maker: { requestProviderModelsAutoRefresh },
      openExternal,
    };
    window.location.hash = '#/model-selector';
    const onModelChange = vi.fn();
    providersRef.providers = [{
      ...(providersRef.DEFAULT_PROVIDERS[1] as Record<string, unknown>),
      id: 'byok-pool',
      name: 'Pool',
      source: 'organization',
      models: {
        codex: [{
          id: 'codex/gpt-pool',
          name: 'Pool model',
          contextWindow: 200000,
          efforts: ['high'],
          defaultEffort: 'high',
          availability: 'requires_payment',
          upstreamGuide: customGuide,
          upstreamAccess: {
            state: 'requires_application', reason: 'not_listed', ...(applyUrl ? { applyUrl } : {}),
          },
        }, ...(view === 'mixed' ? [{
          id: 'codex/gpt-5.6', name: 'Available model', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high',
        }] : [])],
      },
    }];
    const opensOnlyDescriptionFromFavorites = view === 'favorites' && !applyUrl && Boolean(customGuide?.description);
    const saved = { providerId: 'byok-pool', modelId: 'codex/gpt-pool', agent: 'codex' as const };
    try {
      if (view === 'recent') recordRecentModel(saved);
      if (view === 'favorites') addModelFavorite(saved);
      renderSelector({
        onModelChange,
        ...(view === 'legacy' ? { unifiedPanel: false } : {}),
        ...(opensOnlyDescriptionFromFavorites ? { useMorphPopover: true } : {}),
        ...(view === 'current-in-all' ? { actualRoute: true, modelId: saved.modelId, currentProviderId: saved.providerId } : {}),
      }, true);
      await openDropdown();
      const trigger = opensOnlyDescriptionFromFavorites ? screen.getByRole('button', { name: /Select model/ }) : undefined;
      if (view === 'provider') fireEvent.click(document.querySelector('[data-rail-item="provider:byok-pool"]')!);
      if (view === 'recent' || view === 'favorites') fireEvent.click(document.querySelector('[data-picker-sub-tab=":' + view + '"]')!);
      if (view === 'current-in-all') fireEvent.click(document.querySelector('[data-rail-item="all"]')!);
      const option = screen.getByRole('option', { name: /Pool model/ });
      const grouped = view === 'directory' || view === 'provider' || view === 'current-in-all' || view === 'legacy';
      if (view === 'current-in-all') {
        const providerGroup = screen.getByRole('group', { name: 'Pool' });
        expect(within(providerGroup).getByRole('option', { name: /Pool model/ })).toBe(option);
      }
      if (view === 'mixed') expect(screen.getByRole('option', { name: /Available model/ })).toBeTruthy();
      const guide = document.querySelector('[data-upstream-application-guide="' + (grouped ? 'group' : 'row') + '"]') as HTMLElement;
      expect(guide).toBeTruthy();
      if (customGuide?.hint) expect(within(guide).getByText(customGuide.hint)).toBeTruthy();
      if (opensOnlyDescriptionFromFavorites) {
        expect(within(guide).getByText('newChat.modelSelector.upstreamApplication.customHint')).toBeTruthy();
      }
      expect(option.querySelector('[data-upstream-application-guide]') !== null).toBe(!grouped);
      expect(option.querySelector('[data-payment-required-badge]')).toBeNull();
      const action = within(guide).queryByRole('button', { name: 'newChat.modelSelector.upstreamApplication.action' });
      if (applyUrl) {
        expect(action).toBeTruthy();
        fireEvent.click(action!);
        expect(openExternal).toHaveBeenCalledExactlyOnceWith(applyUrl);
        expect(screen.queryByRole('alertdialog')).toBeNull();
        openExternal.mockClear();
      } else {
        expect(action).toBeNull();
      }
      await act(async () => {
        if (opensOnlyDescriptionFromFavorites) fireEvent.click(option);
        else fireEvent.keyDown(option, { key: 'Enter' });
      });
      const dialog = screen.getByRole('alertdialog');
      expect(within(dialog).getByText('newChat.modelSelector.upstreamApplication.' + (customGuide ? 'customTitle' : 'title'))).toBeTruthy();
      const description = customGuide?.description
        ?? 'newChat.modelSelector.upstreamApplication.' + (applyUrl ? 'description' : 'descriptionNoLink') + ' Pool model';
      expect(dialog.querySelector('[aria-live]')?.textContent ?? dialog.textContent).toContain(description);
      if (opensOnlyDescriptionFromFavorites) {
        const dismiss = within(dialog).getByRole('button', { name: 'newChat.modelSelector.upstreamApplication.dismiss' });
        await waitFor(() => {
          expect(trigger?.getAttribute('aria-expanded')).toBe('false');
          expect(document.activeElement).toBe(dismiss);
        });
      }
      const buttons = within(dialog).getAllByRole('button').map((button) => button.textContent);
      expect(buttons).toEqual(applyUrl
        ? ['newChat.modelSelector.upstreamApplication.dismiss', 'newChat.modelSelector.upstreamApplication.action']
        : ['newChat.modelSelector.upstreamApplication.dismiss']);
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', {
          name: applyUrl
            ? 'newChat.modelSelector.upstreamApplication.action'
            : 'newChat.modelSelector.upstreamApplication.dismiss',
        }));
      });
      expect(openExternal.mock.calls).toEqual(applyUrl ? [[applyUrl]] : []);
      expect(window.location.hash).toBe('#/model-selector');
      expect(onModelChange).not.toHaveBeenCalled();
    } finally {
      cleanup();
      resetRecent();
      resetFavorites();
      window.history.replaceState(window.history.state, '', originalHref);
    }
  },
);


describe.each([true, false])('SSH model picker hints (unified = %s)', (unifiedPanel) => {
  it.each([
    ['REMOTE_CODEX_NOT_INSTALLED', 'codexNotInstalled'],
    ['REMOTE_CODEX_INCOMPATIBLE', 'codexIncompatible'],
    ['REMOTE_CODEX_NOT_SIGNED_IN', 'codexNotSignedIn'],
    ['REMOTE_CODEX_DAEMON_UNAVAILABLE', 'codexDaemonUnavailable'],
    ['SSH_HOST_UNVERIFIED', 'sshTrustRequired'],
    ['SSH_HOST_KEY_MISMATCH', 'sshTrustRequired'],
    ['SSH_PASSPHRASE_REQUIRED', 'sshPassphraseRequired'],
  ])('shows the translated next step for %s', async (code, messageKey) => {
    const listCodexModels = vi.fn().mockRejectedValue(new Error(`[${code}] Remote failure`));
    Object.assign(window.electronAPI, { remoteSsh: { listCodexModels, onStatusChanged: () => () => {} } });
    function SshPicker() {
      const sshCodex = useSshCodexProviders('fixture');
      return (
        <ModelSelector purpose="chat" remoteAgent={undefined} modelId="codex/gpt-5.5" vendorKey="codex" effort="high"
          onModelChange={vi.fn()} onEffortChange={vi.fn()} sshCodex={sshCodex} unifiedPanel={unifiedPanel} />
      );
    }
    try {
      render(<SshPicker />);
      await openDropdown();
      const notice = within(screen.getByTestId('model-options-popover')).getByRole('alert');
      expect(notice.textContent).toContain(`settings.remote.startSession.${messageKey}`);
      expect(within(notice).getByRole('button', { name: 'newChat.modelSelector.retryRemoteModels' })).toBeTruthy();
      expect(listCodexModels).toHaveBeenCalledWith('fixture');
    } finally {
      cleanup();
    }
  });
});

describe('SSH non-Codex model selector isolation (#25472)', () => {
  const codeagentProvider = {
    id: 'codeagent',
    name: 'Remote Codeagent',
    source: 'user',
    agents: ['claude-code'],
    auth: { method: 'api-key' },
    routing: { 'claude-code': {} },
    connected: true,
    models: {
      'claude-code': [
        {
          id: 'codeagent/maas-qwen4-max-aliyun-codeagent',
          name: 'Qwen4 Max',
          contextWindow: 200000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
        },
        {
          id: 'codeagent/claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          contextWindow: 200000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
        },
      ],
    },
  };

  it.each([
    [true, ['claude-code'] as const],
    [false, undefined],
  ] as const)(
    'skips remote Codex refresh and hides its error banner when Codex is not selectable (unified=%s)',
    async (unifiedPanel, unifiedAgents) => {
      const refresh = vi.fn();
      const onProviderChange = vi.fn(async () => true);
      providersRef.providers = [codeagentProvider];
      try {
        renderSelector({
          modelId: 'codeagent/maas-qwen4-max-aliyun-codeagent',
          vendorKey: 'cc',
          currentProviderId: 'codeagent',
          unifiedPanel,
          ...(unifiedAgents ? { unifiedAgents: [...unifiedAgents] } : {}),
          sshCodex: { providers: [], status: 'error', refresh },
          onProviderChange,
          actualRoute: true,
        });
        await openDropdown();
        const popover = screen.getByTestId('model-options-popover');
        expect(refresh).not.toHaveBeenCalled();
        expect(within(popover).queryByRole('alert')).toBeNull();
        const option = within(popover).getAllByRole('option').find((row) =>
          within(row).queryByText('Claude Sonnet 4.6'),
        );
        expect(option).toBeTruthy();
        expect(option?.getAttribute('aria-disabled')).not.toBe('true');
        await act(async () => {
          fireEvent.click(option!);
        });
        expect(onProviderChange).toHaveBeenCalledWith(
          'codeagent',
          'codeagent/claude-sonnet-4-6',
          'high',
          ...(unifiedPanel ? [false] : []),
        );
      } finally {
        cleanup();
      }
    },
  );

  it('keeps Codex failure alert non-blocking and commits Claude Code selection when Codex is also in the unified picker', async () => {
    const refresh = vi.fn();
    const onUnifiedSelect = vi.fn(async () => true);
    providersRef.providers = [codeagentProvider];
    try {
      renderSelector({
        modelId: 'codeagent/maas-qwen4-max-aliyun-codeagent',
        vendorKey: 'cc',
        currentProviderId: 'codeagent',
        unifiedPanel: true,
        unifiedAgents: ['claude-code', 'codex', 'pi'],
        sshCodex: { providers: [], status: 'error', refresh },
        onUnifiedSelect,
      });
      await openDropdown();
      const popover = screen.getByTestId('model-options-popover');
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(within(popover).getByRole('alert')).toBeTruthy();
      const option = within(popover).getAllByRole('option').find((row) =>
        within(row).queryByText('Claude Sonnet 4.6'),
      );
      expect(option).toBeTruthy();
      await act(async () => {
        fireEvent.click(option!);
      });
      expect(onUnifiedSelect).toHaveBeenCalledWith(expect.objectContaining({
        providerId: 'codeagent',
        modelId: 'codeagent/claude-sonnet-4-6',
        engine: 'cc',
      }));
    } finally {
      cleanup();
    }
  });
});
