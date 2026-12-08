// @vitest-environment jsdom

import { transferableAbortController } from 'node:util';
import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { act, useEffect, useState } from 'react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  isInitializing: false,
  canEnterApp: false,
  ownerBoundaryPending: false,
  dataOwnerId: 'owner',
  dataOwnerGeneration: 1,
}));
const env = vi.hoisted(() => ({ status: 'passed' }));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => auth,
}));
vi.mock('@/contexts/EnvCheckContext', () => ({ useEnvCheck: () => env }));

vi.mock('@/lib/secondaryWindow', () => ({
  isSecondaryWindow: () => false,
}));
vi.mock('@/lib/sidebarWindow', () => ({
  isSidebarWindow: () => false,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { RouteErrorFallback } from '@/components/error/RouteErrorFallback';
import { LoginHandoffProvider, useLoginHandoff } from '../LoginHandoffContext';
import { AppShellCoverProvider, useAppShellCover } from '../AppShellCoverContext';

const NativeAbortController = transferableAbortController().constructor;

function Probe() {
  const { coverHeld, localDbGateStatus } = useAppShellCover();
  return (
    <div>
      <span data-testid="cover">{coverHeld ? 'held' : 'open'}</span>
      <span data-testid="gate">{localDbGateStatus}</span>
    </div>
  );
}

function renderCover() {
  return render(
    <AppShellCoverProvider>
      <Probe />
    </AppShellCoverProvider>,
  );
}

describe('AppShellCover', () => {
  beforeEach(() => vi.stubGlobal('AbortController', NativeAbortController));
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    auth.isInitializing = false;
    auth.canEnterApp = false;
    auth.ownerBoundaryPending = false;
    auth.dataOwnerId = 'owner';
    auth.dataOwnerGeneration = 1;
    env.status = 'passed';
  });

  it('未登录不持盖,让 splash 退到登录页', () => {
    auth.canEnterApp = false;
    renderCover();
    expect(screen.getByTestId('cover').textContent).toBe('open');
  });

  it('已可进应用且 LocalDbGate 仍 pending 时持盖', () => {
    auth.canEnterApp = true;
    renderCover();
    expect(screen.getByTestId('cover').textContent).toBe('held');
    expect(screen.getByTestId('gate').textContent).toBe('pending');
  });

  it('LocalDbGate ready 后放行', () => {
    auth.canEnterApp = true;
    function ReadyProbe() {
      const { reportLocalDbGate, coverHeld } = useAppShellCover();
      return (
        <button type="button" onClick={() => reportLocalDbGate('ready')}>
          {coverHeld ? 'held' : 'open'}
        </button>
      );
    }
    render(
      <AppShellCoverProvider>
        <ReadyProbe />
      </AppShellCoverProvider>,
    );
    expect(screen.getByRole('button').textContent).toBe('held');
    act(() => {
      screen.getByRole('button').click();
    });
    expect(screen.getByRole('button').textContent).toBe('open');
  });

  it('auth 仍在初始化时不持盖,交给 splash 自己的 auth 锚', () => {
    auth.isInitializing = true;
    auth.canEnterApp = true;
    renderCover();
    expect(screen.getByTestId('cover').textContent).toBe('open');
  });

  it.each(['ready', 'fatal'] as const)('does not reuse or accept an old generation’s %s', (status) => {
    auth.canEnterApp = true;
    const hook = renderHook(() => useAppShellCover(), { wrapper: AppShellCoverProvider });
    const oldReport = hook.result.current.reportLocalDbGate;
    act(() => oldReport(status));
    expect(hook.result.current.startupTarget).toBe(status === 'ready' ? 'app' : 'database-error');
    auth.dataOwnerGeneration = 2;
    hook.rerender();
    expect(hook.result.current.startupTarget).toBe('splash');
    act(() => hook.result.current.reportLocalDbGate('ready'));
    expect(hook.result.current.startupTarget).toBe('app');
    act(() => oldReport(status));
    expect(hook.result.current.startupTarget).toBe('app');
  });

  it('derives the destination from environment, auth boundary and the current owner database', () => {
    const hook = renderHook(() => useAppShellCover(), { wrapper: AppShellCoverProvider });
    expect(hook.result.current.startupTarget).toBe('login');
    auth.ownerBoundaryPending = true;
    hook.rerender();
    expect(hook.result.current.startupTarget).toBe('splash');
    auth.ownerBoundaryPending = false;
    auth.canEnterApp = true;
    hook.rerender();
    act(() => hook.result.current.reportLocalDbGate('fatal'));
    expect(hook.result.current.startupTarget).toBe('database-error');
    expect(hook.result.current.coverHeld).toBe(false);
    env.status = 'failed';
    hook.rerender();
    expect(hook.result.current.startupTarget).toBe('splash');
    env.status = 'passed';
    auth.isInitializing = true;
    hook.rerender();
    expect(hook.result.current.startupTarget).toBe('splash');
  });

  it('keeps splash cover and brand stage released when a fullscreen route crash unmounts LocalDbGate, and restores normal gating after recovery', () => {
    auth.canEnterApp = true;
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      function GateShell() {
        const { reportLocalDbGate } = useAppShellCover();
        useEffect(() => {
          reportLocalDbGate('ready');
          return () => reportLocalDbGate('pending');
        }, [reportLocalDbGate]);
        return <Outlet />;
      }

      function CrashableView() {
        const [boom, setBoom] = useState(false);
        if (boom) throw new Error('sidebar crash');
        return (
          <button type="button" onClick={() => setBoom(true)}>
            trigger-crash
          </button>
        );
      }

      function HandoffBridge({ children }: { children: React.ReactNode }) {
        const { startupTarget } = useAppShellCover();
        return <LoginHandoffProvider target={startupTarget}>{children}</LoginHandoffProvider>;
      }

      function StatusProbe() {
        const { coverHeld, startupTarget, localDbGateStatus } = useAppShellCover();
        const { phase, brandStageMounted, reportSplashExited, reportSplashExitCompleted } = useLoginHandoff();
        return (
          <div>
            <span data-testid="cover">{coverHeld ? 'held' : 'open'}</span>
            <span data-testid="target">{startupTarget}</span>
            <span data-testid="gate">{localDbGateStatus}</span>
            <span data-testid="handoff-phase">{phase}</span>
            <span data-testid="brand-mounted">{brandStageMounted ? 'yes' : 'no'}</span>
            <button
              type="button"
              onClick={() => {
                reportSplashExited();
                reportSplashExitCompleted();
              }}
            >
              finish-splash
            </button>
          </div>
        );
      }

      const router = createMemoryRouter(
        [
          {
            path: '/',
            errorElement: <RouteErrorFallback />,
            element: <GateShell />,
            children: [
              { index: true, element: <CrashableView /> },
              { path: 'cc-agent/new', element: <div data-testid="recovered-view">new-task</div> },
            ],
          },
        ],
        { initialEntries: ['/'] },
      );

      vi.useFakeTimers();
      try {
        render(
          <AppShellCoverProvider>
            <HandoffBridge>
              <StatusProbe />
              <RouterProvider router={router} />
            </HandoffBridge>
          </AppShellCoverProvider>,
        );

        fireEvent.click(screen.getByText('finish-splash'));
        act(() => {
          vi.advanceTimersByTime(1_000);
        });
        expect(screen.getByTestId('target').textContent).toBe('app');
        expect(screen.getByTestId('cover').textContent).toBe('open');
        expect(screen.getByTestId('handoff-phase').textContent).toBe('done');
        expect(screen.getByTestId('brand-mounted').textContent).toBe('no');

        fireEvent.click(screen.getByText('trigger-crash'));
        expect(screen.getByText('appError.title')).toBeTruthy();
        expect(screen.getByTestId('target').textContent).toBe('route-error');
        expect(screen.getByTestId('cover').textContent).toBe('open');
        expect(screen.getByTestId('gate').textContent).toBe('pending');
        expect(screen.getByTestId('handoff-phase').textContent).toBe('done');
        expect(screen.getByTestId('brand-mounted').textContent).toBe('no');

        fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
        fireEvent.click(screen.getByRole('button', { name: /chat\.errorBanner\.diagnose/ }));
        expect(screen.getByTestId('recovered-view')).toBeTruthy();
        expect(screen.getByTestId('target').textContent).toBe('app');
        expect(screen.getByTestId('cover').textContent).toBe('open');
        expect(screen.getByTestId('gate').textContent).toBe('ready');
      } finally {
        vi.useRealTimers();
      }
    } finally {
      silence.mockRestore();
    }
  });

  it('does not override startupTarget for section RouteErrorFallback and releases enterRouteErrorFallback idempotently', () => {
    auth.canEnterApp = true;
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      function GateShell() {
        const { reportLocalDbGate } = useAppShellCover();
        useEffect(() => {
          reportLocalDbGate('ready');
        }, [reportLocalDbGate]);
        return <Outlet />;
      }
      function Bomb(): never {
        throw new Error('section boom');
      }
      const router = createMemoryRouter(
        [
          {
            path: '/',
            element: <GateShell />,
            children: [
              { index: true, element: <Bomb />, errorElement: <RouteErrorFallback variant="section" /> },
            ],
          },
        ],
        { initialEntries: ['/'] },
      );
      function TargetProbe() {
        const { startupTarget, coverHeld } = useAppShellCover();
        return <span data-testid="section-target">{`${startupTarget}:${coverHeld ? 'held' : 'open'}`}</span>;
      }
      render(
        <AppShellCoverProvider>
          <TargetProbe />
          <RouterProvider router={router} />
        </AppShellCoverProvider>,
      );
      expect(screen.getByText('appError.title')).toBeTruthy();
      expect(screen.getByTestId('section-target').textContent).toBe('app:open');
      cleanup();

      const hook = renderHook(() => useAppShellCover(), { wrapper: AppShellCoverProvider });
      expect(hook.result.current.startupTarget).toBe('splash');
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      act(() => {
        releaseFirst = hook.result.current.enterRouteErrorFallback();
        releaseSecond = hook.result.current.enterRouteErrorFallback();
      });
      expect(hook.result.current.startupTarget).toBe('route-error');
      expect(hook.result.current.coverHeld).toBe(false);
      // Repeated calls to the same disposer must not release another active fallback.
      act(() => {
        releaseFirst();
        releaseFirst();
      });
      expect(hook.result.current.startupTarget).toBe('route-error');
      act(() => releaseSecond());
      expect(hook.result.current.startupTarget).toBe('splash');
      expect(hook.result.current.coverHeld).toBe(true);
    } finally {
      silence.mockRestore();
    }
  });
});
