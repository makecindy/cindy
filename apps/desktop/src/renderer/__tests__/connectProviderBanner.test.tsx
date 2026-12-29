// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';
import type { PluginEngineView } from '../../shared/pluginEngines';

const { providersState, authState, exitLocalModeMock } = vi.hoisted(() => ({
  providersState: { providers: [] as unknown[], loading: false },
  authState: { mode: 'cloud' as string },
  exitLocalModeMock: vi.fn(async () => undefined),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ ...providersState, refetch: vi.fn() }),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ ...authState, exitLocalMode: exitLocalModeMock }),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => new Map() },
}));

import { ConnectProviderBanner } from '@/components/onboarding/ConnectProviderBanner';
import { SessionNavigationModeProvider } from '@/features/cc-agent/embeddedSessionNavigation';
import { SplitPaneFocusContext } from '@/features/cc-agent/splitPaneFocus';
import {
  dismissProviderOnboarding,
  resetProviderOnboardingDismissal,
} from '@/state/providerOnboardingDismissal';

const disconnectedXd = {
  id: 'xd',
  name: 'Cindy AI',
  source: 'builtin',
  agents: ['claude-code', 'codex'],
  auth: { method: 'managed' },
  routing: {},
  models: { 'claude-code': [], codex: [] },
  connected: false,
} as unknown as ProviderView;

const pluginEngine: PluginEngineView = {
  key: 'fixture:acp',
  providerId: 'acp-plugin:fixture:acp',
  ghostId: 'fixture',
  harnessId: 'acp',
  name: 'Fixture ACP',
  availability: { state: 'available' },
  models: [{ id: 'fixture-model', displayName: 'Fixture Model' }],
  defaultPermissionMode: 'default',
  permissionModes: [],
};

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname + location.search}</div>;
}

function renderBanner() {
  return render(
    <MemoryRouter initialEntries={['/cc-agent/session/1']}>
      <Routes>
        <Route
          path="*"
          element={
            <>
              <ConnectProviderBanner />
              <LocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  providersState.providers = [disconnectedXd];
  providersState.loading = false;
  authState.mode = 'cloud';
});

afterEach(() => {
  cleanup();
  resetProviderOnboardingDismissal();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('ConnectProviderBanner', () => {
  it('远程执行时隐藏本机引导，切回本机后恢复', () => {
    const { rerender } = render(
      <MemoryRouter><ConnectProviderBanner remote /></MemoryRouter>,
    );
    expect(screen.queryByTestId('connect-provider-banner')).toBeNull();
    expect(localStorage.getItem('providerOnboarding.dismissedAt')).toBeNull();

    rerender(<MemoryRouter><ConnectProviderBanner remote={false} /></MemoryRouter>);
    expect(screen.getByTestId('connect-provider-banner')).not.toBeNull();

    rerender(<MemoryRouter><ConnectProviderBanner remote /></MemoryRouter>);
    expect(screen.queryByTestId('connect-provider-banner')).toBeNull();
  });

  it('零连接 + cloud → 渲染,CTA 落 /settings?tab=providers', () => {
    renderBanner();

    expect(screen.getByTestId('connect-provider-banner')).not.toBeNull();
    fireEvent.click(screen.getByText('onboarding.connectProvider.banner.connectCta'));
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=providers');
  });

  it('local 模式 CTA 变登录,落 /login', async () => {
    authState.mode = 'local';
    renderBanner();

    fireEvent.click(screen.getByText('onboarding.connectProvider.banner.loginCta'));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/login'));
    expect(exitLocalModeMock).toHaveBeenCalledTimes(1);
  });

  it('有已连接来源 → 渲染 null', () => {
    providersState.providers = [{ ...disconnectedXd, connected: true } as unknown as ProviderView];
    renderBanner();

    expect(screen.queryByTestId('connect-provider-banner')).toBeNull();
  });

  it('等插件引擎目录加载，插件模型可用时隐藏引导，暂停引擎后恢复', async () => {
    let publishEngines: ((engines: PluginEngineView[]) => void) | undefined;
    let finishListing: ((engines: PluginEngineView[]) => void) | undefined;
    vi.stubGlobal('electronAPI', {
      maker: {
        listPluginEngines: () => new Promise<PluginEngineView[]>((resolve) => { finishListing = resolve; }),
        onPluginEnginesChanged: (publish: (engines: PluginEngineView[]) => void) => {
          publishEngines = publish;
          return () => { publishEngines = undefined; };
        },
      },
    });

    renderBanner();
    expect(screen.queryByTestId('connect-provider-banner')).toBeNull();

    await act(async () => finishListing?.([pluginEngine]));
    expect(screen.queryByTestId('connect-provider-banner')).toBeNull();

    act(() => publishEngines?.([{ ...pluginEngine, suspended: true }]));
    expect(screen.getByTestId('connect-provider-banner')).not.toBeNull();

    act(() => publishEngines?.([{ ...pluginEngine, availability: { state: 'unavailable' } }]));
    expect(screen.getByTestId('connect-provider-banner')).not.toBeNull();

    act(() => publishEngines?.([{ ...pluginEngine, models: [], defaultModelAllowed: false }]));
    expect(screen.getByTestId('connect-provider-banner')).not.toBeNull();

    act(() => publishEngines?.([{ ...pluginEngine, models: [] }]));
    expect(screen.queryByTestId('connect-provider-banner')).toBeNull();

    act(() => publishEngines?.([]));
    expect(screen.getByTestId('connect-provider-banner')).not.toBeNull();
  });

  it('X dismiss 写共享 key;卡片侧 dismiss 也会让 banner 消失(同 key 同订阅)', () => {
    renderBanner();

    fireEvent.click(screen.getByLabelText('onboarding.connectProvider.banner.dismissAria'));
    expect(screen.queryByTestId('connect-provider-banner')).toBeNull();
    expect(localStorage.getItem('providerOnboarding.dismissedAt')).not.toBeNull();

    cleanup();
    act(() => resetProviderOnboardingDismissal());
    renderBanner();
    expect(screen.getByTestId('connect-provider-banner')).not.toBeNull();
    act(() => dismissProviderOnboarding());
    expect(screen.queryByTestId('connect-provider-banner')).toBeNull();
  });

  it('侧边任务与非焦点分屏不重复渲染全局引导横幅', () => {
    render(
      <MemoryRouter>
        <SessionNavigationModeProvider mode="sidebar-embedded">
          <ConnectProviderBanner />
        </SessionNavigationModeProvider>
        <SplitPaneFocusContext.Provider value={false}>
          <SessionNavigationModeProvider mode="split-pane">
            <ConnectProviderBanner />
          </SessionNavigationModeProvider>
        </SplitPaneFocusContext.Provider>
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('connect-provider-banner')).toBeNull();
  });
});
