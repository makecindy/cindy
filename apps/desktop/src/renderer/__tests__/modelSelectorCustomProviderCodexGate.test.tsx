// @vitest-environment jsdom

/**
 * modelSelectorCustomProviderCodexGate.test.tsx
 * ---------------------------------------------------------------------------
 * #1568 回归:未登录(hasSavedKey=false)时,codex/ 前缀的本机 key gate 只应作用于
 * XD 网关折扣路由;自定义(user)供应商目录里的同前缀模型按其供应商自身状态判定,
 * 不得因缺少 Cindy AI 网关 key 被置灰。
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The shared-quota rail observes auth; this component fixture has no auth host.
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null, useOptionalAuthDeviceId: () => null }));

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
      return translations[key] ?? options?.defaultValue ?? key;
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

// 未登录:本机没有 Cindy AI/XD 网关 key。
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

  // 回归: 自定义/组织供应商目录里带 codex/ 或 openai-codex/ 前缀的模型不得套用 XD 网关
  // 折扣路由的七色彩虹渐变(--model-budget-gradient), 仅 XD 网关折扣模型与无来源兼容态保留。
  // 生产入口: ModelSelector 触发器标签样式; 规则: DESIGN.md Model-budget spectrum; tier: unit (jsdom)。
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

// Production entry/result: a real ModelSelector and ConfirmDialogProvider route
// a requires_payment row to billing only after the user's confirmation.
// Historical bug: modelSelectorPaymentNavigation used to guard the HashRouter
// boundary: pushState(pathname) does not make the Desktop hash router navigate.
// Coverage gap: UnifiedModelPanel tests stop at onPaymentRequired; the removed
// source test never clicked the confirmation or observed the resulting URL.
// Minimal input: one paid model, cancel once, then accept; tier: unit (jsdom).
// Reuse this file's real selector harness; no new environment or real waits.
// Standalone (2026-10-16): 3 passed; pnpm exec vitest run <this file>
// --maxWorkers=1: 5.93s process wall, 4.92s Vitest (3.64s collect, 474ms tests).
// This existing selector harness's module collection dominates the 5s target;
// the new case shares those imports and uses fake time for the provider queue.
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

    // The real provider drains its dismissed-dialog queue after 200ms.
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

// 测试价值
// - 生产入口与可观察结果：真实 ModelSelector + ConfirmDialogProvider 里，组织供应商上游要求本人
//   申请的锁定行显示「需申请」锁定徽标；点击不选中模型，弹出申请提示，主按钮经 openExternal
//   打开 applyUrl；没有链接时只有一个关闭按钮。不走付费文案，也不跳转计费页。
// - 规则依据：docs/dev-rules/protocol-compatibility/model-access-byok-upstream-access.md。
// - 现有覆盖缺口：上一条只覆盖付费锁定行与计费跳转。
// - 最小失败输入：一个 requires_payment + upstreamAccess 的模型，有 / 无 applyUrl 各一次。
// - tier：unit（jsdom；复用本文件的选择器夹具，无真实等待）。
it.each(['https://apply.example.test/22', undefined])(
  'shows a supplier-application lock and opens its apply link (%s)',
  async (applyUrl) => {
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
          upstreamAccess: {
            state: 'requires_application', reason: 'not_listed', ...(applyUrl ? { applyUrl } : {}),
          },
        }],
      },
    }];
    try {
      renderSelector({ onModelChange }, true);
      await openDropdown();
      const option = screen.getByRole('option', { name: /Pool model/ });
      expect(option.getAttribute('aria-label')).toContain('newChat.modelSelector.upstreamApplication.unlock');
      expect(within(option).getByText('newChat.modelSelector.upstreamApplication.badge')
        .closest('[data-payment-required-badge]')).not.toBeNull();
      expect(within(option).queryByText('newChat.modelSelector.paymentRequired.badge')).toBeNull();
      await act(async () => {
        fireEvent.click(option);
      });
      const dialog = screen.getByRole('alertdialog');
      expect(within(dialog).getByText('newChat.modelSelector.upstreamApplication.title')).toBeTruthy();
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
      window.history.replaceState(window.history.state, '', originalHref);
    }
  },
);


// Production hook and picker, with the preload request substituted. A daemon or
// connection refusal must tell the user what to fix on the SSH host. Tier: unit (jsdom).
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
