// @vitest-environment jsdom

import { transferableAbortController } from 'node:util';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthState } from '@/lib/authService';

const mocks = vi.hoisted(() => {
  let listener: ((state: unknown) => void) | undefined;
  return {
    service: {
      initialize: vi.fn(),
      dispatchLoginAction: vi.fn(),
      beginAddAccount: vi.fn(),
      cancelAddAccount: vi.fn(async () => undefined),
      onAuthStateChange: vi.fn((next: (state: unknown) => void) => {
        listener = next;
        return () => { listener = undefined; };
      }),
    },
    emit: (state: unknown) => listener?.(state),
    translate: (key: string) => key,
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.translate }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));
vi.mock('@/lib/authService', () => ({ createAuthService: () => mocks.service }));
vi.mock('@/lib/toast', () => ({
  toast: { loading: vi.fn(() => 'progress'), dismiss: vi.fn(), error: vi.fn(), success: vi.fn() },
}));
vi.mock('@/lib/makerChatStore', () => ({
  cancelRemoteOptimisticSendsForDataOwnerBoundary: vi.fn(),
  reconcileSessionsAfterDataOwnerRollback: vi.fn(async () => undefined),
  setCurrentUserName: vi.fn(),
}));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { reset: vi.fn() } }));
vi.mock('@/features/cc-agent/hooks/useWorkers', () => ({ clearWorkersCache: vi.fn() }));
vi.mock('@/state/modelVisibilityPrefs', () => ({ setModelVisibilityOwner: vi.fn() }));
vi.mock('@/lib/providersSnapshotStore', () => ({ invalidateProvidersSnapshot: vi.fn() }));
vi.mock('@/lib/localCatalogSnapshot', () => ({ preloadLocalCatalogSnapshot: vi.fn(async () => undefined) }));
vi.mock('@/lib/memorySettingsStore', () => ({
  setMemorySettingsOwner: vi.fn(),
  bootstrapMemorySettingsFromMain: vi.fn(async () => undefined),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));
vi.mock('@/contexts/AppShellCoverContext', () => {
  const cover = { reportLocalDbGate: vi.fn() };
  return { useAppShellCover: () => cover };
});
vi.mock('@/components/error/RouteErrorFallback', () => ({ RouteErrorFallback: () => <div data-testid="route-error" /> }));
vi.mock('@/components/layout/MainLayout', async () => {
  const { Outlet } = await import('react-router-dom');
  return { MainLayout: Outlet };
});
vi.mock('@/components/auth/LocalDbGate', async () => {
  const { Outlet } = await import('react-router-dom');
  return { LocalDbGate: Outlet };
});
vi.mock('@/features/cc-agent/CCAgentFeatureLayout', async () => {
  const { Outlet } = await import('react-router-dom');
  return { CCAgentFeatureLayout: Outlet };
});
vi.mock('@/features/cc-agent/CCAgentIndexRedirect', () => ({ CCAgentIndexRedirect: () => null }));
vi.mock('@/features/cc-agent/SecondaryWindowBootGate', () => ({ SecondaryWindowBootGate: () => null }));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({ CCAgentSessionView: () => null }));
vi.mock('@/features/cc-agent/NewMakerDraftRoute', () => ({ NewMakerDraftRoute: () => null }));
vi.mock('@/features/cc-agent/OrcaWorkflowRoute', () => ({ OrcaWorkflowRoute: () => null }));
vi.mock('@/features/skillhub/LegacySkillDetailRedirect', () => ({ LegacySkillDetailRedirect: () => null }));
vi.mock('@/features/plugin/GhostPluginRoute', () => ({ loadPluginPage: vi.fn() }));
vi.mock('@/features/bots/botRoutePreload', () => ({
  loadBotGroupChatView: vi.fn(),
  loadBotsFeatureLayout: vi.fn(),
  loadBotsHomeView: vi.fn(),
  loadBotSessionView: vi.fn(),
  loadRemoteBotSessionView: vi.fn(),
}));
vi.mock('@/components/settings/SettingsView', () => ({ SettingsView: () => <div data-testid="settings-page" /> }));
vi.mock('@/components/login/LoginPage', async () => {
  const { useAuth } = await import('@/contexts/AuthContext');
  return {
    LoginPage: ({ intent = 'sign-in', onClose }: { intent?: string; onClose?: () => void }) => {
      const { dispatchLoginAction } = useAuth();
      return (
        <div data-testid={`login-${intent}`}>
          <button onClick={() => void dispatchLoginAction({ type: 'reset' })}>complete login</button>
          <button onClick={onClose}>cancel login</button>
        </div>
      );
    },
  };
});

import { RouterProvider } from 'react-router-dom';
import { AuthProvider, useAuth } from '@/contexts/AuthContext';
import { MainViewHistoryProvider } from '@/contexts/MainViewHistoryContext';

const SETTINGS_ROUTE = '/settings?tab=providers';
const SESSION_ROUTE = '/cc-agent/account-a-session';
let router: typeof import('@/router')['router'];

function signedIn(id: string, ownerGeneration: number): AuthState {
  return {
    user: { id, name: id, email: `${id}@example.com` } as AuthState['user'],
    mode: 'cloud',
    dataOwnerId: id,
    ownerGeneration,
    ownerBoundaryPending: false,
    canEnterApp: true,
    isAuthenticated: true,
    isCanary: false,
    deviceId: 'device',
    hasAccountDeletionReceipt: false,
    accountDeletionRestored: false,
    credentialStoreUnavailable: false,
  };
}

const ownerChangePending: AuthState = {
  ...signedIn('account-a', 1),
  user: null,
  mode: 'signed-out',
  dataOwnerId: null,
  ownerBoundaryPending: true,
  canEnterApp: false,
  isAuthenticated: false,
};

function OwnerScopedRouter() {
  const { dataOwnerId, dataOwnerRecoveryEpoch } = useAuth();
  const ownerKey = `${dataOwnerId ?? 'signed-out'}:${dataOwnerRecoveryEpoch}`;
  return (
    <MainViewHistoryProvider ownerKey={ownerKey} locationKey={router.state.location.key}>
      <RouterProvider key={ownerKey} router={router} />
    </MainViewHistoryProvider>
  );
}

function currentRoute() {
  return `${router.state.location.pathname}${router.state.location.search}`;
}

async function openAddAccount(returnTo: string) {
  await act(() => router.navigate(returnTo));
  render(<AuthProvider><OwnerScopedRouter /></AuthProvider>);
  await waitFor(() => expect(currentRoute()).toBe(returnTo));
  await act(() => router.navigate('/add-account', { state: { returnTo } }));
  await screen.findByTestId('login-add-account');
  await waitFor(() => expect(mocks.service.beginAddAccount).toHaveBeenCalledOnce());
}

async function completeWithNewAccount() {
  let commit!: () => void;
  mocks.service.dispatchLoginAction.mockImplementationOnce(async () => {
    mocks.emit(ownerChangePending);
    await new Promise<void>((resolve) => { commit = resolve; });
    mocks.emit(signedIn('account-b', 2));
    return { success: true, state: { step: 'completed' } };
  });
  await act(async () => { fireEvent.click(screen.getByText('complete login')); });
  await waitFor(() => expect(currentRoute()).toBe('/login'));
  await act(async () => { commit(); });
  await waitFor(() => expect(currentRoute()).not.toBe('/login'));
}

beforeAll(async () => {
  vi.stubGlobal('AbortController', transferableAbortController().constructor);
  Object.assign(window, { electronAPI: { onAuthSessionExpired: () => () => {} } });
  ({ router } = await import('@/router'));
});

beforeEach(() => {
  mocks.service.initialize.mockResolvedValue(signedIn('account-a', 1));
  mocks.service.beginAddAccount.mockResolvedValue({ success: true, state: { step: 'identifier' } });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('add-account return route', () => {
  it('returns to the originating settings page after a new account signs in', async () => {
    await openAddAccount(SETTINGS_ROUTE);
    await completeWithNewAccount();
    expect(currentRoute()).toBe(SETTINGS_ROUTE);
  });

  it('does not reopen the previous account session after a new account signs in', async () => {
    await openAddAccount(SESSION_ROUTE);
    await completeWithNewAccount();
    expect(currentRoute()).toBe('/cc-agent/new');
  });

  it.each([SETTINGS_ROUTE, SESSION_ROUTE])('returns to %s when adding an account is cancelled', async (route) => {
    await openAddAccount(route);
    await act(async () => { fireEvent.click(screen.getByText('cancel login')); });
    await waitFor(() => expect(currentRoute()).toBe(route));
  });

  it('returns to the originating settings page when the same account signs in again', async () => {
    await openAddAccount(SETTINGS_ROUTE);
    mocks.service.dispatchLoginAction.mockImplementationOnce(async () => {
      mocks.emit(signedIn('account-a', 1));
      return { success: true, state: { step: 'completed' } };
    });
    await act(async () => { fireEvent.click(screen.getByText('complete login')); });
    await waitFor(() => expect(currentRoute()).toBe(SETTINGS_ROUTE));
  });
});
