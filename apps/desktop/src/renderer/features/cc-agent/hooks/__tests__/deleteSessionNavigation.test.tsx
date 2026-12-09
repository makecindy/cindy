// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MenuButton } from '@/components/title-bar/MenuButton';
import { useSessionLifecycleActions } from '../useSessionLifecycleActions';
import { setStatus } from '@/lib/sessionService';
import type { Session } from '@/lib/ccAgent.types';

const { patchLocal } = vi.hoisted(() => ({ patchLocal: vi.fn() }));
vi.mock('@/lib/sessionService', () => ({ setStatus: vi.fn() }));
vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({ patchLocal }) }));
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

it.each(['loading', 'open'] as const)(
  'keeps Settings %s when the last task deletion finishes',
  async (settingsState) => {
    const user = userEvent.setup();
    const write = Promise.withResolvers<Session>();
    const settings = Promise.withResolvers<void>();
    const deleted = { id: 'last', status: 'deleted' } as Session;
    vi.mocked(setStatus).mockReturnValueOnce(write.promise);
    vi.stubGlobal('electronAPI', { cleanupSessionImages: vi.fn(async () => {}) });

    function Task() {
      const { runSessionAction } = useSessionLifecycleActions();
      return (
        <button
          onClick={() =>
            void runSessionAction('last', 'delete', {
              activeSessionId: 'last',
              statusWriteTarget: { kind: 'local' },
              deleteRedirectRoute: '/cc-agent/new',
            })
          }
        >
          Delete task
        </button>
      );
    }
    const router = createMemoryRouter(
      [
        {
          element: (
            <>
              <MenuButton />
              <Outlet />
            </>
          ),
          children: [
            { path: '/cc-agent/last', element: <Task /> },
            { path: '/cc-agent/new', element: <p>New task</p> },
            {
              path: '/settings',
              lazy: async () => {
                await settings.promise;
                return { Component: () => <h1>Settings</h1> };
              },
            },
          ],
        },
      ],
      { initialEntries: ['/cc-agent/last'] },
    );

    try {
      render(<RouterProvider router={router} />);
      await user.click(screen.getByRole('button', { name: 'Delete task' }));
      expect(setStatus).toHaveBeenCalledWith('last', 'deleted', { kind: 'local' });
      await user.click(screen.getByRole('button', { name: 'titleBar.menu' }));
      await user.click(screen.getByRole('menuitem', { name: 'titleBar.menuItems.settings' }));
      expect(router.state.navigation.location?.pathname).toBe('/settings');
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
