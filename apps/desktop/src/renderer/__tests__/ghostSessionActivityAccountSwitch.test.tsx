// @vitest-environment jsdom

import type { PropsWithChildren } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  let authStateListener: ((state: unknown) => void) | undefined;
  let activityListener: ((payload: { sessionId: string; busy: boolean }) => void) | undefined;
  let expiredListener: ((payload: { message?: string }) => void) | undefined;
  const service = {
    initialize: vi.fn(),
    getLoginState: vi.fn(),
    dispatchLoginAction: vi.fn(),
    logout: vi.fn<() => Promise<void>>(async () => undefined),
    switchAccount: vi.fn<(accountKey: string, options?: { interruptConfirmed?: boolean }) => Promise<void>>(),
    listAccounts: vi.fn(),
    syncAccounts: vi.fn(),
    beginAddAccount: vi.fn(),
    cancelAddAccount: vi.fn(async () => undefined),
    enterLocalMode: vi.fn(),
    exitLocalMode: vi.fn(),
    consumeAccountDeletionRestoredNotice: vi.fn(async () => true),
    onAuthStateChange: vi.fn((listener: (state: unknown) => void) => {
      authStateListener = listener;
      return () => {
        authStateListener = undefined;
      };
    }),
    dispose: vi.fn(),
  };
  return {
    service,
    reset: vi.fn(),
    cancelRemoteOptimisticSendsForDataOwnerBoundary: vi.fn(),
    reconcileSessionsAfterDataOwnerRollback: vi.fn(async () => undefined),
    getMe: vi.fn(async () => ({ role: 'user' })),
    clearWorkersCache: vi.fn(),
    setModelVisibilityOwner: vi.fn(),
    invalidateProvidersSnapshot: vi.fn(),
    preloadLocalCatalogSnapshot: vi.fn(async () => undefined),
    setMemorySettingsOwner: vi.fn(),
    bootstrapMemorySettingsFromMain: vi.fn(async () => undefined),
    confirm: vi.fn(async () => true),
    emitAuth(state: unknown) {
      authStateListener?.(state);
    },
    registerActivity(listener: (payload: { sessionId: string; busy: boolean }) => void) {
      activityListener = listener;
      return () => {
        activityListener = undefined;
      };
    },
    emitActivity(payload: { sessionId: string; busy: boolean }) {
      activityListener?.(payload);
    },
    registerExpired(listener: (payload: { message?: string }) => void) {
      expiredListener = listener;
      return () => {
        expiredListener = undefined;
      };
    },
    emitExpired(payload: { message?: string } = {}) {
      expiredListener?.(payload);
    },
  };
});

vi.mock('@/lib/authService', () => ({
  createAuthService: () => mocks.service,
}));
vi.mock('@/lib/makerChatStore', () => ({
  cancelRemoteOptimisticSendsForDataOwnerBoundary:
    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary,
  reconcileSessionsAfterDataOwnerRollback: mocks.reconcileSessionsAfterDataOwnerRollback,
  setCurrentUserName: vi.fn(),
}));
vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: { reset: mocks.reset },
}));
vi.mock('@/lib/meService', () => ({ getMe: mocks.getMe }));
vi.mock('@/features/cc-agent/hooks/useWorkers', () => ({
  clearWorkersCache: mocks.clearWorkersCache,
}));
vi.mock('@/state/modelVisibilityPrefs', () => ({
  setModelVisibilityOwner: mocks.setModelVisibilityOwner,
}));
vi.mock('@/lib/providersSnapshotStore', () => ({
  invalidateProvidersSnapshot: mocks.invalidateProvidersSnapshot,
}));
vi.mock('@/lib/localCatalogSnapshot', () => ({
  preloadLocalCatalogSnapshot: mocks.preloadLocalCatalogSnapshot,
}));
vi.mock('@/lib/memorySettingsStore', () => ({
  setMemorySettingsOwner: mocks.setMemorySettingsOwner,
  bootstrapMemorySettingsFromMain: mocks.bootstrapMemorySettingsFromMain,
  observeMemorySettingsChanges: () => () => {},
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));
const translate = vi.hoisted(() => (key: string) => key);
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));
vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { AuthProvider, useAuth } from '@/contexts/AuthContext';
import {
  __testing as dataOwnerGenerationTesting,
  getDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  __resetGhostSessionActivityForTest,
  useGhostSessionBusy,
} from '@/cindy-brain/ghostSessionActivityStore';

function user(id: string) {
  return {
    id,
    name: id,
    avatar: null,
    email: `${id}@example.com`,
    defaultModel: 'model',
    defaultEffort: 'medium',
    membershipKind: 'personal' as const,
    membershipRole: 'owner' as const,
    orgId: null,
    orgName: null,
    orgSlug: null,
    passportId: `${id}-passport`,
  };
}

function authState(id: string) {
  return {
    user: user(id),
    mode: 'cloud' as const,
    dataOwnerId: id,
    ownerGeneration: 1,
    canEnterApp: true,
    isAuthenticated: true,
    isCanary: false,
    deviceId: 'device',
    hasAccountDeletionReceipt: false,
    accountDeletionRestored: false,
  };
}

const wrapper = ({ children }: PropsWithChildren) => <AuthProvider>{children}</AuthProvider>;

async function renderBusyPluginSession() {
  const view = renderHook(() => ({ auth: useAuth(), busy: useGhostSessionBusy('plugin-session') }), {
    wrapper,
  });
  await waitFor(() => expect(view.result.current.auth.dataOwnerId).toBe('account-a'));
  act(() => mocks.emitActivity({ sessionId: 'plugin-session', busy: true }));
  await waitFor(() => expect(view.result.current.busy).toBe(true));
  return view;
}

describe('plugin session activity across account switches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.confirm.mockReset();
    mocks.confirm.mockResolvedValue(true);
    dataOwnerGenerationTesting.reset();
    __resetGhostSessionActivityForTest();
    mocks.service.initialize.mockResolvedValue(authState('account-a'));
    mocks.service.switchAccount.mockReset();
    window.localStorage.clear();
    (
      window as unknown as {
        electronAPI: {
          onAuthSessionExpired: typeof mocks.registerExpired;
          ghosts: { onSessionActivity: typeof mocks.registerActivity };
        };
      }
    ).electronAPI = {
      onAuthSessionExpired: mocks.registerExpired,
      ghosts: { onSessionActivity: mocks.registerActivity },
    };
  });

  afterEach(() => {
    cleanup();
    __resetGhostSessionActivityForTest();
    dataOwnerGenerationTesting.reset();
  });

  it('keeps the plugin session busy when an interrupted account switch is cancelled', async () => {
    mocks.service.switchAccount.mockRejectedValueOnce(
      Object.assign(new Error('RUNNING_TURNS_CONFIRMATION_REQUIRED'), {
        code: 'RUNNING_TURNS_CONFIRMATION_REQUIRED',
      }),
    );
    const view = await renderBusyPluginSession();

    await act(async () => {
      await expect(view.result.current.auth.switchAccount('account-b')).rejects.toThrow(
        'RUNNING_TURNS_CONFIRMATION_REQUIRED',
      );
    });

    expect(view.result.current.auth.dataOwnerId).toBe('account-a');
    expect(getDataOwnerGeneration().dataOwnerId).toBe('account-a');
    expect(view.result.current.busy).toBe(true);
  });

  it('keeps the plugin session busy when an account switch fails', async () => {
    mocks.service.switchAccount.mockRejectedValueOnce(new Error('switch failed'));
    const view = await renderBusyPluginSession();

    await act(async () => {
      await expect(view.result.current.auth.switchAccount('account-b')).rejects.toThrow(
        'switch failed',
      );
    });

    expect(view.result.current.auth.dataOwnerId).toBe('account-a');
    expect(getDataOwnerGeneration().dataOwnerId).toBe('account-a');
    expect(view.result.current.busy).toBe(true);
  });

  it('clears the old account busy state after a switch completes and switching back', async () => {
    mocks.service.switchAccount.mockImplementationOnce(async () => {
      mocks.emitAuth(authState('account-b'));
    });
    const view = await renderBusyPluginSession();

    await act(async () => {
      await view.result.current.auth.switchAccount('account-b');
    });

    await waitFor(() => expect(view.result.current.auth.dataOwnerId).toBe('account-b'));
    expect(view.result.current.busy).toBe(false);

    act(() => mocks.emitAuth({ ...authState('account-a'), ownerGeneration: 3 }));
    await waitFor(() => expect(view.result.current.auth.dataOwnerId).toBe('account-a'));
    expect(view.result.current.busy).toBe(false);
  });

  it('clears the plugin session busy state when logout completes', async () => {
    const view = await renderBusyPluginSession();

    await act(async () => {
      await view.result.current.auth.logout();
    });

    expect(view.result.current.busy).toBe(false);
  });

  it('keeps the plugin session busy when logout fails', async () => {
    mocks.service.logout.mockRejectedValueOnce(new Error('logout failed'));
    const view = await renderBusyPluginSession();

    await act(async () => {
      await expect(view.result.current.auth.logout()).rejects.toThrow('logout failed');
    });

    expect(view.result.current.auth.dataOwnerId).toBe('account-a');
    expect(getDataOwnerGeneration().dataOwnerId).toBe('account-a');
    expect(view.result.current.busy).toBe(true);
  });

  it('clears the plugin session busy state when session expiration signs out', async () => {
    const view = await renderBusyPluginSession();

    await act(async () => {
      mocks.emitExpired();
      await Promise.resolve();
    });

    await waitFor(() => expect(view.result.current.auth.dataOwnerId).toBeNull());
    expect(view.result.current.busy).toBe(false);
  });

  it('keeps the newer sign-in busy state when an older expiration prompt resolves', async () => {
    let resolveConfirm!: (confirmed: boolean) => void;
    mocks.confirm.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveConfirm = resolve; }),
    );
    const view = await renderBusyPluginSession();

    act(() => mocks.emitExpired());
    expect(view.result.current.busy).toBe(true);
    act(() => mocks.emitAuth({ ...authState('account-a'), ownerGeneration: 3 }));
    await waitFor(() => expect(getDataOwnerGeneration().generation).toBe(3));
    await act(async () => {
      resolveConfirm(true);
      await Promise.resolve();
    });

    expect(view.result.current.auth.dataOwnerId).toBe('account-a');
    expect(view.result.current.busy).toBe(true);
  });
});
