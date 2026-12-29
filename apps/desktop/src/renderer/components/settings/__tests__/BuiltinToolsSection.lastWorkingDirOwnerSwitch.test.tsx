// @vitest-environment jsdom

import { useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => {
  let listener: ((state: unknown) => void) | undefined;
  return {
    service: {
      initialize: vi.fn(),
      switchAccount: vi.fn(),
      logout: vi.fn(),
      enterLocalMode: vi.fn(),
      consumeAccountDeletionRestoredNotice: vi.fn(async () => false),
      onAuthStateChange: vi.fn((next: (state: unknown) => void) => {
        listener = next;
        return () => { listener = undefined; };
      }),
      dispose: vi.fn(),
    },
    emit(state: unknown) { listener?.(state); },
  };
});

vi.mock('@/lib/authService', () => ({ createAuthService: () => auth.service }));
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
  observeMemorySettingsChanges: () => () => {},
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));
vi.mock('react-i18next', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  const value = { t };
  return { useTranslation: () => value, initReactI18next: { type: '3rdParty', init: vi.fn() } };
});
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { AuthProvider, useAuth, type AuthContextValue } from '@/contexts/AuthContext';
import { __testing as dataOwnerGenerationTesting } from '@/contexts/dataOwnerGeneration';
import {
  getLastWorkingDir,
  setLastWorkingDir,
  subscribeToLastWorkingDir,
  useLastLocalWorkingDir,
} from '@/state/lastWorkingDir';
import { BuiltinToolsSection } from '../BuiltinToolsSection';

const ACCOUNT_A_PROJECT = '/fake/account-a/project';
const PLUGIN_ID = 'fake-tool';

function authState(id: string | null, ownerGeneration: number, mode: 'cloud' | 'local' = 'cloud') {
  return {
    user: id && mode === 'cloud'
      ? { id, name: id, avatar: null, email: `${id}@example.com`, membershipKind: 'personal', passportId: id }
      : null,
    mode: id ? mode : 'signed-out',
    dataOwnerId: id,
    ownerGeneration,
    canEnterApp: id !== null,
    isAuthenticated: id !== null && mode === 'cloud',
    isCanary: false,
    deviceId: 'fake-device',
    hasAccountDeletionReceipt: false,
    accountDeletionRestored: false,
  };
}

function ProjectSession() {
  useLastLocalWorkingDir(true, { workspaceKind: 'project', workingDir: ACCOUNT_A_PROJECT });
  return null;
}

function SettingsRoute() {
  const workingDir = useSyncExternalStore(subscribeToLastWorkingDir, getLastWorkingDir);
  return <BuiltinToolsSection workingDir={workingDir ?? undefined} />;
}

let currentAuth: AuthContextValue;

function OwnerScopedApp({ page }: { page: 'session' | 'settings' }) {
  currentAuth = useAuth();
  const { canEnterApp, dataOwnerId, dataOwnerRecoveryEpoch } = currentAuth;
  if (!canEnterApp) return null;
  const Page = page === 'session' ? ProjectSession : SettingsRoute;
  return <Page key={`${dataOwnerId}:${dataOwnerRecoveryEpoch}`} />;
}

const plugins = {
  list: vi.fn(),
  setEnabled: vi.fn(async () => undefined),
  setProjectEnabled: vi.fn(async () => undefined),
};

async function openSettingsAfterAccountAProject() {
  const app = (page: 'session' | 'settings') => <AuthProvider><OwnerScopedApp page={page} /></AuthProvider>;
  const view = render(app('session'));
  await waitFor(() => expect(getLastWorkingDir()).toBe(ACCOUNT_A_PROJECT));
  view.rerender(app('settings'));
  await screen.findByRole('switch');
  expect(plugins.list).toHaveBeenLastCalledWith(ACCOUNT_A_PROJECT);
}

async function toggleTool() {
  fireEvent.click(await screen.findByRole('switch'));
  await waitFor(() => expect(
    plugins.setEnabled.mock.calls.length + plugins.setProjectEnabled.mock.calls.length,
  ).toBe(1));
}

beforeEach(() => {
  vi.clearAllMocks();
  dataOwnerGenerationTesting.reset();
  setLastWorkingDir(null);
  window.localStorage.clear();
  plugins.list.mockResolvedValue([{
    id: PLUGIN_ID, name: PLUGIN_ID, description: PLUGIN_ID, effectiveEnabled: true,
    source: 'builtin', essential: false, productDefaultEnabled: true,
  }]);
  auth.service.initialize.mockResolvedValue(authState('account-a', 1));
  auth.service.switchAccount.mockImplementation(async () => auth.emit(authState('account-b', 2)));
  auth.service.logout.mockImplementation(async () => auth.emit(authState(null, 2)));
  auth.service.enterLocalMode.mockResolvedValue(authState('local-v1', 3, 'local'));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onAuthSessionExpired: () => () => {},
      localDb: { recentWorkdirs: { list: async () => [] } },
      maker: { plugins },
    },
  });
});

afterEach(() => {
  cleanup();
  setLastWorkingDir(null);
});

describe('BuiltinToolsSection project scope across data owners', () => {
  it.each([
    ['switching directly to another account', 'account-b', async () => {
      await currentAuth.switchAccount('account-b');
    }],
    ['logging out and signing in to another account', 'account-b', async () => {
      await currentAuth.logout();
      auth.emit(authState('account-b', 3));
    }],
    ['logging out and entering local mode', 'local-v1', async () => {
      await currentAuth.logout();
      await currentAuth.enterLocalMode!();
    }],
  ] as const)('does not write the previous owner project after %s', async (_path, nextOwner, transition) => {
    await openSettingsAfterAccountAProject();

    await act(transition);
    await waitFor(() => expect(currentAuth.dataOwnerId).toBe(nextOwner));
    await toggleTool();

    expect(plugins.setProjectEnabled).not.toHaveBeenCalled();
    expect(plugins.setEnabled).toHaveBeenCalledExactlyOnceWith(PLUGIN_ID, false);
  });

  it('keeps the project scope when the same account refreshes its generation', async () => {
    await openSettingsAfterAccountAProject();

    act(() => auth.emit(authState('account-a', 2)));
    await waitFor(() => expect(currentAuth.dataOwnerGeneration).toBe(2));
    await toggleTool();

    expect(plugins.setProjectEnabled).toHaveBeenCalledExactlyOnceWith(ACCOUNT_A_PROJECT, PLUGIN_ID, false);
    expect(plugins.setEnabled).not.toHaveBeenCalled();
  });

  it('keeps the project scope when switching accounts fails and the current account stays', async () => {
    auth.service.switchAccount.mockRejectedValue(new Error('switch failed'));
    await openSettingsAfterAccountAProject();

    await act(async () => {
      await expect(currentAuth.switchAccount('account-b')).rejects.toThrow('switch failed');
    });
    expect(currentAuth.dataOwnerId).toBe('account-a');
    await toggleTool();

    expect(plugins.setProjectEnabled).toHaveBeenCalledExactlyOnceWith(ACCOUNT_A_PROJECT, PLUGIN_ID, false);
    expect(plugins.setEnabled).not.toHaveBeenCalled();
  });
});
