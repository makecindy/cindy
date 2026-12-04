// @vitest-environment jsdom
/**
 * modelSelectorChangeCue.test.tsx
 * ---------------------------------------------------------------------------
 * 依据：切换工作目录自动恢复模型记忆时，ModelSelector 胶囊需要播放一次性强调色描边轻提示，
 * 且首次挂载/重挂载不重播旧提示、动画结束后自动卸载覆盖层（DESIGN.md §14.4）。
 * 覆盖缺口：新增 `ModelSelector.changeCue` prop 及单胶囊 / 拆分强度胶囊两种外壳挂载路径，
 * 现有 ModelSelector 测试未覆盖。
 * 最小失败输入：1) 初始挂载传入 `changeCue={2}` 错误渲染提示层；2) `changeCue` 递增后提示层未出现或
 * `animationend` 后未清除；3) 拆分强度胶囊（`showEffortShortcut` + `useMorphPopover`）下提示层重复或缺失。
 * Tier: component (jsdom)
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom 未实现 AnimationEvent；在 react-dom 初始化事件委托前补齐标准构造器，使 onAnimationEnd
// 按与 Chromium 相同的标准 `animationend` 事件名工作，避免落入 webkitAnimationEnd 分支。
vi.hoisted(() => {
  if (typeof window !== 'undefined' && typeof window.AnimationEvent === 'undefined') {
    (window as unknown as { AnimationEvent: typeof Event }).AnimationEvent = Event;
  }
});

vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null, useOptionalAuthDeviceId: () => null }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string | number>) => (options?.defaultValue as string | undefined) ?? key,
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
  // jsdom 缺少 ResizeObserver 时为工具条尾段折叠测量提供最小空实现。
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
});
