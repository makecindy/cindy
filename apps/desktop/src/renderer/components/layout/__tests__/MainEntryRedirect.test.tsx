// @vitest-environment jsdom
import { transferableAbortController } from 'node:util';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { cleanup, render, screen, act, fireEvent } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider, useLocation } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MainViewHistoryProvider } from '@/contexts/MainViewHistoryContext';
import { readMainEntryRoute, rememberMainEntry } from '@/lib/mainEntryPreference';
import {
  beginPendingCreatedTaskWorkspace,
  endPendingCreatedTaskWorkspace,
  rememberCreatedTaskWorkspace,
  resetPendingCreatedTaskWorkspacesForTests,
} from '@/state/lastCreatedTaskWorkspace';
import { useActiveMainView } from '@/hooks/useActiveMainView';
import { consumeAutomaticSessionRouteRestore } from '@/state/pendingProjectFocus';
import en from '@/i18n/locales/en/common.json';
import { MainEntryRedirect, useRememberMainEntry } from '../MainEntryRedirect';

const auth = vi.hoisted(() => ({ dataOwnerId: 'account-a' as string | null }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => auth }));
const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
});

function Layout() {
  useRememberMainEntry();
  const { navigateToView } = useActiveMainView();
  const location = useLocation();
  return <><button onClick={() => navigateToView('bots')}>Partners</button><button onClick={() => navigateToView('cc-agent')}>Tasks</button><output data-testid="route">{location.pathname}{location.search}</output><output data-testid="route-state">{JSON.stringify(location.state ?? null)}</output><Outlet /></>;
}
function launch(path = '/') {
  const router = createMemoryRouter([{ element: <Layout />, children: [
    { path: '/', element: <MainEntryRedirect /> },
    { path: '/bots', children: [{ index: true, element: <div data-testid="teammate-entry" /> }] },
    { path: '*', element: <div /> },
  ] }], { initialEntries: [path] });
  const tree = () => <I18nextProvider i18n={i18n}><MainViewHistoryProvider ownerKey={auth.dataOwnerId ?? 'signed-out'} locationKey={router.state.location.key}>
    <RouterProvider key={auth.dataOwnerId} router={router} />
  </MainViewHistoryProvider></I18nextProvider>;
  const view = render(tree());
  return { router, rerender: () => view.rerender(tree()) };
}
const NativeAbortController = transferableAbortController().constructor;
beforeEach(() => {
  vi.stubGlobal('AbortController', NativeAbortController);
  localStorage.clear();
  resetPendingCreatedTaskWorkspacesForTests();
  auth.dataOwnerId = 'account-a';
});
afterEach(() => { cleanup(); consumeAutomaticSessionRouteRestore('__reset__'); resetPendingCreatedTaskWorkspacesForTests(); vi.unstubAllGlobals(); });

describe('main entry startup', () => {
  it.each([
    '/bots/remote/other-computer/partner',
    '/cc-agent/task-a?message=one',
  ])('returns from settings to the current destination %s', async (destination) => {
    const app = launch(destination);
    await act(() => app.router.navigate('/settings?tab=providers'));
    await act(() => app.router.navigate('/settings?tab=general'));
    await act(() => app.router.navigate('/'));
    expect(screen.getByTestId('route').textContent).toBe(destination);
  });

  it('always lands on new conversation on cold start even after visiting a partner chat or group', async () => {
    const app = launch();
    expect(screen.getByTestId('route').textContent).toBe('/cc-agent/new');
    await act(() => app.router.navigate('/bots/private-bot/session/private-task'));
    cleanup();
    launch();
    expect(screen.getByTestId('route').textContent).toBe('/cc-agent/new');
    expect(screen.queryByTestId('teammate-entry')).toBeNull();
    expect(JSON.stringify(localStorage)).not.toContain('private-bot');
    expect(JSON.stringify(localStorage)).not.toContain('private-task');
  });
  it('ignores legacy persisted bots entry preference on cold start', () => {
    localStorage.setItem('cindy.mainEntry.v1.owner.account-a', 'bots');
    launch();
    expect(screen.getByTestId('route').textContent).toBe('/cc-agent/new');
    expect(readMainEntryRoute('account-a')).toBe('/cc-agent/new');
  });
  it('opens the teammate entry resolver after restarting from tasks', () => {
    launch('/bots/dash/session/dash-main');
    fireEvent.click(screen.getByText('Tasks'));
    expect(screen.getByTestId('route').textContent).toBe('/cc-agent');
    cleanup();
    launch();
    expect(screen.getByTestId('route').textContent).toBe('/cc-agent/new');
    fireEvent.click(screen.getByText('Partners'));
    expect(screen.getByTestId('route').textContent).toBe('/bots');
    expect(screen.getByTestId('teammate-entry')).toBeTruthy();
  });
  it('returns to the selected partner when switching areas without restarting', () => {
    launch('/bots/dash/session/dash-main');
    fireEvent.click(screen.getByText('Tasks'));
    fireEvent.click(screen.getByText('Partners'));
    expect(screen.getByTestId('route').textContent).toBe('/bots/dash/session/dash-main');
  });
  it('tags the restored task destination as an automatic route restore', async () => {
    const app = launch('/cc-agent/target?message=one');
    await act(() => app.router.navigate('/settings'));
    fireEvent.click(screen.getByText('Tasks'));
    expect(screen.getByTestId('route').textContent).toBe('/cc-agent/target?message=one');
    expect(consumeAutomaticSessionRouteRestore('/cc-agent/target?message=one')).toBe(true);
  });
  it('does not restore the previous account partner through the area switcher', async () => {
    const app = launch('/bots/dash/session/dash-main');
    auth.dataOwnerId = 'account-b';
    app.rerender();
    await act(() => app.router.navigate('/cc-agent'));
    fireEvent.click(screen.getByText('Partners'));
    expect(screen.getByTestId('route').textContent).toBe('/bots');
  });
  it.each(['/cc-agent/target?message=one', '/bots/target/session/chat', '/settings'])('preserves explicit startup route %s', (path) => {
    rememberMainEntry('account-a', '/bots');
    launch(path);
    expect(screen.getByTestId('route').textContent).toBe(path);
  });
  it('never redirects a notification arriving after startup', async () => {
    rememberMainEntry('account-a', '/bots');
    const app = launch();
    await act(() => app.router.navigate('/cc-agent/notification-target'));
    expect(screen.getByTestId('route').textContent).toBe('/cc-agent/notification-target');
  });
  it('always resolves to new conversation across account switches when history is empty', async () => {
    const app = launch('/bots/private-bot/session/private-task');
    auth.dataOwnerId = 'account-b';
    app.rerender();
    expect(readMainEntryRoute('account-b')).toBe('/cc-agent/new');
    await act(() => app.router.navigate('/'));
    expect(screen.getByTestId('route').textContent).toBe('/cc-agent/new');
    auth.dataOwnerId = 'account-a';
    app.rerender();
    await act(() => app.router.navigate('/'));
    expect(screen.getByTestId('route').textContent).toBe('/cc-agent/new');
  });
  it('keeps signed-out and invalid preferences on the default new-conversation route', () => {
    rememberMainEntry(null, '/bots');
    expect(readMainEntryRoute(null)).toBe('/cc-agent/new');
    localStorage.setItem('cindy.mainEntry.v1.owner.account-a', '/bots/specific');
    expect(readMainEntryRoute('account-a')).toBe('/cc-agent/new');
  });
  it('degrades to the default when browser storage is unavailable', () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(readMainEntryRoute('account-a')).toBe('/cc-agent/new');
    expect(() => rememberMainEntry('account-a', '/bots')).not.toThrow();
    get.mockRestore();
  });

  it('passes restoreLastCreatedWorkspace on cold start when a persisted or pending created workspace exists', () => {
    launch();
    expect(JSON.parse(screen.getByTestId('route-state').textContent || 'null')).toEqual({
      workspacePrompt: 'generic',
    });
    cleanup();

    rememberCreatedTaskWorkspace('account-a', {
      deviceId: 'studio-mac',
      deviceName: 'Studio Mac',
      remoteHostId: null,
      workingDir: '/remote/repo',
    });
    launch();
    expect(JSON.parse(screen.getByTestId('route-state').textContent || 'null')).toEqual({
      workspacePrompt: 'generic',
      restoreLastCreatedWorkspace: true,
    });
    cleanup();

    localStorage.clear();
    const pending = beginPendingCreatedTaskWorkspace('account-a', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/inflight-repo',
    });
    launch();
    expect(JSON.parse(screen.getByTestId('route-state').textContent || 'null')).toEqual({
      workspacePrompt: 'generic',
      restoreLastCreatedWorkspace: true,
    });
    endPendingCreatedTaskWorkspace(pending);
  });
});
