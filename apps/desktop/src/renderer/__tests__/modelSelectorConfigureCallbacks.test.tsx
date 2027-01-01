// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  if (typeof window !== 'undefined' && typeof window.AnimationEvent === 'undefined') {
    (window as unknown as { AnimationEvent: typeof Event }).AnimationEvent = Event;
  }
});

vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null, useOptionalAuthDeviceId: () => null }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string | number>) =>
      key === 'newChat.modelSelector.trigger.currentAndNext'
        ? `Current: ${options?.current} · Next message: ${options?.next}`
        : (options?.defaultValue as string | undefined) ?? key,
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));

vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: vi.fn() }));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  evictDeviceCapabilities: vi.fn(),
  prefetchDeviceCapabilities: vi.fn(async () => {}),
  useAgentCapabilities: () => ({
    capabilities: { hasFastMode: false, effortLevels: ['low', 'high'], availableModels: [] },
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

const localProviders = vi.hoisted(() => [
  {
    id: 'anthropic',
    name: 'Anthropic',
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'api-key' },
    routing: { 'claude-code': {} },
    connected: true,
    models: {
      'claude-code': [
        {
          id: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          contextWindow: 200000,
          efforts: ['low', 'high'],
          defaultEffort: 'high',
        },
        {
          id: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          contextWindow: 200000,
          efforts: ['low', 'high'],
          defaultEffort: 'high',
        },
      ],
    },
  },
]);

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: localProviders, providerOrder: [] }),
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  evictDeviceProviders: vi.fn(),
  prefetchDeviceProviders: vi.fn(async () => {}),
  useDeviceProviders: () => ({ providers: [], loading: false, error: null, unsupported: false }),
}));
vi.mock('@/hooks/useDevicesProviders', () => ({
  useDevicesProviders: () => new Map(),
}));
vi.mock('@/features/provider-group/useLocalProviderGroups', () => ({
  useLocalProviderGroups: () => ({}),
}));
vi.mock('@/features/provider-share/providerShareStore', () => ({
  ensureProviderShareReceivedStarted: vi.fn(),
  requestProviderShareFavoriteRegions: vi.fn(),
  useProviderShareReceived: () => ({ received: [], loaded: true }),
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

import { ModelSelector } from '@/components/new-chat/ModelSelector';

beforeEach(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  }
});

afterEach(() => {
  cleanup();
});

function createProps(overrides: Record<string, unknown> = {}) {
  return {
    purpose: 'chat' as const,
    remoteAgent: undefined,
    modelId: 'claude-sonnet-4-6',
    effort: 'high' as const,
    onModelChange: vi.fn(),
    onEffortChange: vi.fn(),
    currentProviderId: 'anthropic',
    vendorKey: 'cc' as const,
    ...overrides,
  };
}


describe('ModelSelector · 配置面板不触发选择回调', () => {
  it('调整非当前模型的强度时走 configure 回调而不是选择回调', async () => {
    const onProviderChange = vi.fn();
    const onProviderConfigure = vi.fn();
    const onModelChange = vi.fn();
    const onModelConfigure = vi.fn();
    render(
      <ModelSelector
        purpose="chat"
        remoteAgent={undefined}
        modelId="claude-sonnet-4-6"
        effort="high"
        unifiedPanel={false}
        currentProviderId="anthropic"
        vendorKey="cc"
        onModelChange={onModelChange}
        onModelConfigure={onModelConfigure}
        onProviderChange={onProviderChange}
        onProviderConfigure={onProviderConfigure}
        onEffortChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getAllByRole('button')[0]!);
    const label = await screen.findByText('Claude Opus 4.6');
    const row = label.closest('[role="option"]') as HTMLElement;
    act(() => {
      fireEvent.focus(row);
    });
    const effortOptions = await screen.findAllByRole('option');
    const low = effortOptions.find((o) => /low/i.test(o.textContent ?? ''));
    expect(low).toBeTruthy();
    fireEvent.click(low!);
    expect(onProviderConfigure.mock.calls.length + onModelConfigure.mock.calls.length).toBe(1);
    expect(onProviderChange).not.toHaveBeenCalled();
    expect(onModelChange).not.toHaveBeenCalled();
  });
});
