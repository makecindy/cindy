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

describe('ModelSelector · changeCue 一次性描边轻提示', () => {
  it('首次挂载即使传入非零 changeCue 也不播放；仅在递增后播放并在对应 animationend 后卸载', () => {
    const { rerender } = render(<ModelSelector {...createProps({ changeCue: 2 })} />);
    expect(screen.queryByTestId('model-selector-change-cue')).toBeNull();

    rerender(<ModelSelector {...createProps({ changeCue: 3 })} />);
    const cue = screen.getByTestId('model-selector-change-cue');
    expect(cue.getAttribute('aria-hidden')).toBe('true');
    expect(cue.className).toContain('model-selector-change-cue');

    const unrelatedEnd = new Event('animationend', { bubbles: true });
    Object.defineProperty(unrelatedEnd, 'animationName', { value: 'other-animation' });
    fireEvent(cue, unrelatedEnd);
    expect(screen.getByTestId('model-selector-change-cue')).toBe(cue);

    const matchedEnd = new Event('animationend', { bubbles: true });
    Object.defineProperty(matchedEnd, 'animationName', { value: 'model-selector-change-cue' });
    fireEvent(cue, matchedEnd);
    expect(screen.queryByTestId('model-selector-change-cue')).toBeNull();
  });

  it('names the current and next model when a manual choice is pending beside a separate effort control', () => {
    render(<ModelSelector {...createProps({
      useMorphPopover: true,
      showEffortShortcut: true,
      selectionPreparation: 'pending',
      currentSelection: { agentKind: 'claude-code', model: 'claude-sonnet-4-6', providerId: 'previous-source', effort: null, fastMode: false },
    })} />);

    expect(screen.getByRole('button', { name: /Current: .*previous-source.*Next message: .*Claude Sonnet 4.6.*Anthropic/ })).toBeTruthy();
  });

  it('拆分强度胶囊（useMorphPopover + showEffortShortcut）下仅在外壳渲染单个提示层', () => {
    const { rerender } = render(
      <ModelSelector {...createProps({ useMorphPopover: true, showEffortShortcut: true, changeCue: 0 })} />,
    );
    expect(screen.queryByTestId('model-selector-change-cue')).toBeNull();

    rerender(
      <ModelSelector {...createProps({ useMorphPopover: true, showEffortShortcut: true, changeCue: 1 })} />,
    );
    const cues = screen.getAllByTestId('model-selector-change-cue');
    expect(cues).toHaveLength(1);
    expect(cues[0]?.parentElement?.tagName).toBe('SPAN');
  });

  it('减弱动效下跳过提示层，切回普通动效不补播旧提示；动画取消或中途开启减弱动效时立即清理', () => {
    let reduced = true;
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    const matchMediaStub = vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? reduced : false,
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
        if (query === '(prefers-reduced-motion: reduce)') listeners.add(cb);
      },
      removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
        listeners.delete(cb);
      },
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const originalMatchMedia = window.matchMedia;
    vi.stubGlobal('matchMedia', matchMediaStub);
    const setReducedMotion = (next: boolean) => {
      reduced = next;
      act(() => {
        for (const listener of listeners) {
          listener({ matches: next, media: '(prefers-reduced-motion: reduce)' } as MediaQueryListEvent);
        }
      });
    };

    try {
      const { rerender } = render(<ModelSelector {...createProps({ changeCue: 0 })} />);

      rerender(<ModelSelector {...createProps({ changeCue: 1 })} />);
      expect(screen.queryByTestId('model-selector-change-cue')).toBeNull();

      setReducedMotion(false);
      expect(screen.queryByTestId('model-selector-change-cue')).toBeNull();

      rerender(<ModelSelector {...createProps({ changeCue: 2 })} />);
      const cue2 = screen.getByTestId('model-selector-change-cue');
      expect(cue2).toBeTruthy();

      setReducedMotion(true);
      expect(screen.queryByTestId('model-selector-change-cue')).toBeNull();
      setReducedMotion(false);
      expect(screen.queryByTestId('model-selector-change-cue')).toBeNull();

      rerender(<ModelSelector {...createProps({ changeCue: 3 })} />);
      const cue3 = screen.getByTestId('model-selector-change-cue');
      const cancelEvent = new Event('animationcancel', { bubbles: true });
      Object.defineProperty(cancelEvent, 'animationName', { value: 'model-selector-change-cue' });
      fireEvent(cue3, cancelEvent);
      expect(screen.queryByTestId('model-selector-change-cue')).toBeNull();
    } finally {
      vi.stubGlobal('matchMedia', originalMatchMedia);
    }
  });

  it('hides dormant model name, engine mark, and effort shortcut during local/remote draftModelPending', () => {
    const { container, rerender } = render(
      <ModelSelector
        {...createProps({
          draftModelPending: true,
          engineMarkVendor: 'cc',
          showEffortShortcut: true,
          useMorphPopover: true,
        })}
      />,
    );
    expect(container.textContent).toContain('newChat.modelSelector.trigger.loading');
    expect(container.textContent).not.toContain('newChat.modelSelector.remoteLoading');
    expect(container.textContent).not.toContain('Claude Sonnet 4.6');
    expect(container.querySelector('[data-composer-engine-mark]')).toBeNull();

    rerender(
      <ModelSelector
        {...createProps({
          deviceId: 'studio-mac',
          draftModelPending: true,
          engineMarkVendor: 'cc',
          showEffortShortcut: true,
          useMorphPopover: true,
        })}
      />,
    );
    expect(container.textContent).toContain('newChat.modelSelector.remoteLoading');
    expect(container.textContent).not.toContain('Claude Sonnet 4.6');
    expect(container.querySelector('[data-composer-engine-mark]')).toBeNull();

    rerender(
      <ModelSelector
        {...createProps({
          draftModelPending: false,
          engineMarkVendor: 'cc',
          showEffortShortcut: true,
          useMorphPopover: true,
        })}
      />,
    );
    expect(container.textContent).toContain('Claude Sonnet 4.6');
    expect(container.querySelector('[data-composer-engine-mark="cc"]')).not.toBeNull();
  });
});
