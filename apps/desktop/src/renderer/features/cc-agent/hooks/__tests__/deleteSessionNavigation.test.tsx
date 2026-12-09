// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Outlet, RouterProvider, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MenuButton } from '@/components/title-bar/MenuButton';
import { useSessionLifecycleActions } from '../useSessionLifecycleActions';
import { CCAgentIndexRedirect } from '../../CCAgentIndexRedirect';
import { useClearSessionRouteIntent, useDeletedSessionExit } from '../../lib/sessionRemovalNavigation';
import { callbacksFromSessionModule } from '../../__tests__/loadSidebarCallback';
import { setStatus } from '@/lib/sessionService';
import type { Session } from '@/lib/ccAgent.types';

const { patchLocal, sessions } = vi.hoisted(() => ({
  patchLocal: vi.fn(),
  sessions: [
    { id: 'first', status: 'active' },
    { id: 'second', status: 'active' },
    { id: 'neighbor', status: 'active' },
  ],
}));
vi.mock('@/lib/sessionService', () => ({ setStatus: vi.fn() }));
vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({ patchLocal, sessions }) }));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { closeSessionQuery: vi.fn(), purgeSession: vi.fn() },
}));
vi.mock('@/features/device-link/useSharedTaskTasks', () => ({ useSharedTaskTasks: vi.fn() }));
vi.mock('@/features/device-link/SharedTaskEndedNotice', () => ({
  SharedTaskEndedNotice: () => null,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function DeleteTask({ id, redirect }: { id: string; redirect: string }) {
  const { runSessionAction } = useSessionLifecycleActions();
  return <button onClick={() => void runSessionAction(id, 'delete', {
    activeSessionId: id, statusWriteTarget: { kind: 'local' }, deleteRedirectRoute: redirect,
  })}>Delete task</button>;
}

const sessionCallback = callbacksFromSessionModule('CCAgentSessionView.tsx');

function FinishRouteIntent({ worker = false }: { worker?: boolean }) {
  const location = useLocation();
  const clearRouteIntent = useClearSessionRouteIntent();
  const finish = () => worker
    ? sessionCallback('clearConsumedIntent', {
        location, clearRouteIntent, routeWorkerHint: { hasWorkerParam: true }, workerSearchJump: true,
      })()
    : sessionCallback('clearSearchJumpState', { location, clearRouteIntent, searchJumpProp: undefined })();
  return <button onClick={finish}>Finish jump</button>;
}

it.each([
  ['index loading', '/cc-agent/neighbor'],
  ['index destination loading', '/cc-agent/neighbor'],
  ['search jump consumed', '/cc-agent/neighbor'],
  ['worker jump consumed', '/cc-agent/neighbor'],
  ['index destination open', '/cc-agent/neighbor'],
  ['a second deletion push', '/cc-agent/neighbor'],
  ['Settings loading', '/settings'],
  ['Settings open', '/settings'],
  ['Back from Settings', '/cc-agent/first'],
] as const)('deletion push before the receipt, with %s', async (visit, expectedRoute) => {
  const write = Promise.withResolvers<Session>();
  const page = Promise.withResolvers<void>();
  const previousSessions = [...sessions];
  vi.mocked(setStatus).mockReturnValueOnce(write.promise);
  vi.stubGlobal('electronAPI', { cleanupSessionImages: vi.fn(async () => {}) });

  function Task() {
    const exitDeletedSession = useDeletedSessionExit();
    return (
      <>
        <DeleteTask id="active" redirect="/cc-agent/neighbor" />
        <FinishRouteIntent worker={visit === 'worker jump consumed'} />
        <button onClick={exitDeletedSession}>Deliver deletion push</button>
      </>
    );
  }

  function FirstTask() {
    const exitDeletedSession = useDeletedSessionExit();
    return <button onClick={() => {
      sessions.shift();
      exitDeletedSession();
    }}>Deliver next deletion push</button>;
  }

  const router = createMemoryRouter([
    { path: '/cc-agent/active', element: <Task /> },
    { path: '/cc-agent', lazy: async () => {
      if (visit === 'index loading') await page.promise;
      return { Component: CCAgentIndexRedirect };
    } },
    { path: '/cc-agent/first', lazy: async () => {
      if (visit === 'index destination loading') await page.promise;
      return { Component: FirstTask };
    } },
    { path: '/cc-agent/second', element: <p>Second task</p> },
    { path: '/cc-agent/neighbor', element: <p>Neighbor</p> },
    { path: '/settings', lazy: async () => {
      if (visit === 'Settings loading') await page.promise;
      return { Component: () => <h1>Settings</h1> };
    } },
  ], { initialEntries: [{
    pathname: '/cc-agent/active', search: visit === 'worker jump consumed' ? '?view=chat&worker=W&workerAgent=A' : '?view=chat',
    state: { searchJump: { sessionId: 'active' }, from: 'search' },
  }] });

  try {
    render(<RouterProvider router={router} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete task' }));
    if (visit === 'search jump consumed' || visit === 'worker jump consumed') {
      const initialKey = router.state.location.key;
      await user.click(screen.getByRole('button', { name: 'Finish jump' }));
      expect(router.state.location.search).toBe('?view=chat');
      expect(router.state.location.state.from).toBe('search');
      expect(router.state.location.state.searchJump).toBeUndefined();
      expect(router.state.location.key).not.toBe(initialKey);
    }
    await user.click(screen.getByRole('button', { name: 'Deliver deletion push' }));
    if (visit === 'index loading' || visit === 'index destination loading') {
      await waitFor(() => expect(router.state.navigation.location?.pathname).toBe(
        visit === 'index loading' ? '/cc-agent' : '/cc-agent/first',
      ));
    } else {
      await screen.findByRole('button', { name: 'Deliver next deletion push' });
      expect(router.state.location.pathname).toBe('/cc-agent/first');
    }

    if (visit === 'a second deletion push') {
      await user.click(screen.getByRole('button', { name: 'Deliver next deletion push' }));
      await screen.findByText('Second task');
      expect(router.state.location.pathname).toBe('/cc-agent/second');
    } else if (visit === 'Settings loading') {
      await act(async () => { void router.navigate('/settings'); });
      expect(router.state.navigation.location?.pathname).toBe('/settings');
    } else if (visit === 'Settings open' || visit === 'Back from Settings') {
      await act(() => router.navigate('/settings'));
      if (visit === 'Back from Settings') await act(() => router.navigate(-1));
    }

    const deleted = { id: 'active', status: 'deleted' } as Session;
    await act(async () => write.resolve(deleted));
    expect(patchLocal).toHaveBeenCalledExactlyOnceWith('active', deleted);
    await act(async () => page.resolve());
    await waitFor(() => expect(router.state.location.pathname).toBe(expectedRoute));
  } finally {
    sessions.splice(0, sessions.length, ...previousSessions);
    router.dispose();
  }
});

it.each(['loading', 'open', 'loading during jump cleanup'] as const)(
  'keeps Settings %s when the last task deletion finishes',
  async (settingsState) => {
    const user = userEvent.setup();
    const write = Promise.withResolvers<Session>();
    const settings = Promise.withResolvers<void>();
    const deleted = { id: 'last', status: 'deleted' } as Session;
    vi.mocked(setStatus).mockReturnValueOnce(write.promise);
    vi.stubGlobal('electronAPI', { cleanupSessionImages: vi.fn(async () => {}) });

    const router = createMemoryRouter([{
      element: <><MenuButton /><Outlet /></>,
      children: [
        { path: '/cc-agent/last', element: <><DeleteTask id="last" redirect="/cc-agent/new" /><FinishRouteIntent /></> },
        { path: '/cc-agent/new', element: <p>New task</p> },
        { path: '/settings', lazy: async () => {
          await settings.promise;
          return { Component: () => <h1>Settings</h1> };
        } },
      ],
    }], { initialEntries: [{ pathname: '/cc-agent/last', state: { searchJump: { sessionId: 'last' } } }] });

    try {
      render(<RouterProvider router={router} />);
      await user.click(screen.getByRole('button', { name: 'Delete task' }));
      expect(setStatus).toHaveBeenCalledWith('last', 'deleted', { kind: 'local' });
      await user.click(screen.getByRole('button', { name: 'titleBar.menu' }));
      await user.click(screen.getByRole('menuitem', { name: 'titleBar.menuItems.settings' }));
      expect(router.state.navigation.location?.pathname).toBe('/settings');
      if (settingsState === 'loading during jump cleanup') {
        await user.click(screen.getByRole('button', { name: 'Finish jump' }));
        expect(router.state.navigation.location?.pathname).toBe('/settings');
      }
      if (settingsState === 'open') {
        await act(async () => settings.resolve());
        expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy();
      }
      await act(async () => write.resolve(deleted));
      expect(patchLocal).toHaveBeenCalledExactlyOnceWith('last', deleted);
      await act(async () => settings.resolve());
      expect(router.state.location.pathname).toBe('/settings');
      expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy();
    } finally {
      router.dispose();
    }
  },
);
