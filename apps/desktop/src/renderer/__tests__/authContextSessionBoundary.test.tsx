// @vitest-environment jsdom

import type { PropsWithChildren } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  let authStateListener: ((state: unknown) => void) | undefined;
  let expiredListener: ((payload: { message?: string }) => void) | undefined;
  const service = {
    initialize: vi.fn(),
    getLoginState: vi.fn(),
    dispatchLoginAction: vi.fn(),
    logout: vi.fn<() => Promise<void>>(async () => undefined),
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
    registerExpired(listener: (payload: { message?: string }) => void) {
      expiredListener = listener;
      return () => {
        expiredListener = undefined;
      };
    },
    emitExpired() {
      expiredListener?.({ message: 'expired' });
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
const unsupportedToast = vi.hoisted(() => vi.fn());
const restoredToast = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({
  toast: { success: restoredToast, error: unsupportedToast },
}));

import { AuthProvider, useAuth } from '@/contexts/AuthContext';
import {
  __testing as dataOwnerGenerationTesting,
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { recentWorkdirsStore } from '@/lib/recentWorkdirsStore';
import {
  __resetForTest as resetEnginePrefs,
  getModelEngineOverride,
  setModelEngineOverride,
} from '@/state/modelEnginePrefs';
import {
  __resetForTest as resetFavorites,
  addModelFavorite,
  listModelFavorites,
} from '@/state/modelFavorites';
import {
  __resetForTest as resetRecentModels,
  listRecentModels,
  recordRecentModel,
} from '@/state/recentModels';
import { __testing as ssoOrgHistoryTesting } from '@/state/ssoOrgHistory';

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

function authState(id: string | null, isCanary = false) {
  return {
    user: id ? user(id) : null,
    mode: id ? ('cloud' as const) : ('signed-out' as const),
    dataOwnerId: id,
    ownerGeneration: id ? 1 : 2,
    canEnterApp: id !== null,
    isAuthenticated: id !== null,
    isCanary,
    deviceId: 'device',
    hasAccountDeletionReceipt: false,
    accountDeletionRestored: false,
  };
}

function localAuthState() {
  return {
    user: null,
    mode: 'local' as const,
    dataOwnerId: 'local-v1',
    ownerGeneration: 3,
    canEnterApp: true,
    isAuthenticated: false,
    isCanary: false,
    deviceId: 'device',
    hasAccountDeletionReceipt: false,
    accountDeletionRestored: false,
  };
}

describe('AuthContext session cache boundaries', () => {
  const wrapper = ({ children }: PropsWithChildren) => <AuthProvider>{children}</AuthProvider>;

  beforeEach(() => {
    mocks.reset.mockClear();
    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();
    mocks.reconcileSessionsAfterDataOwnerRollback.mockClear();
    mocks.getMe.mockClear();
    mocks.clearWorkersCache.mockClear();
    mocks.setModelVisibilityOwner.mockClear();
    mocks.invalidateProvidersSnapshot.mockClear();
    mocks.preloadLocalCatalogSnapshot.mockClear();
    mocks.setMemorySettingsOwner.mockClear();
    mocks.bootstrapMemorySettingsFromMain.mockClear();
    dataOwnerGenerationTesting.reset();
    mocks.service.consumeAccountDeletionRestoredNotice.mockClear();
    restoredToast.mockClear();
    mocks.confirm.mockClear();
    mocks.service.initialize.mockResolvedValue(authState('account-a'));
    mocks.service.dispatchLoginAction.mockReset();
    mocks.service.logout.mockResolvedValue(undefined);
    mocks.service.enterLocalMode.mockResolvedValue(localAuthState());
    mocks.service.exitLocalMode.mockResolvedValue(authState(null));
    (
      window as unknown as { electronAPI: { onAuthSessionExpired: typeof mocks.registerExpired } }
    ).electronAPI = {
      onAuthSessionExpired: mocks.registerExpired,
    };
    window.localStorage.clear();
    ssoOrgHistoryTesting.reset();
  });

  afterEach(() => {
    cleanup();
    mocks.service.dispose.mockClear();
  });

  it('resets sessions when auth state switches accounts or logs out', async () => {
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));
    expect(mocks.reset).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateProvidersSnapshot).toHaveBeenCalledTimes(1);
    expect(mocks.setModelVisibilityOwner).toHaveBeenLastCalledWith('account-a', 1, 'cloud');

    act(() => mocks.emitAuth(authState('account-b')));
    expect(mocks.reset).toHaveBeenCalledTimes(2);
    expect(mocks.invalidateProvidersSnapshot).toHaveBeenCalledTimes(2);
    expect(mocks.setModelVisibilityOwner).toHaveBeenLastCalledWith('account-b', 1, 'cloud');

    act(() => mocks.emitAuth(authState('account-b')));
    expect(mocks.reset).toHaveBeenCalledTimes(2);
    expect(mocks.invalidateProvidersSnapshot).toHaveBeenCalledTimes(2);

    act(() => mocks.emitAuth(authState(null)));
    expect(mocks.reset).toHaveBeenCalledTimes(3);
    expect(mocks.invalidateProvidersSnapshot).toHaveBeenCalledTimes(3);
    expect(mocks.setModelVisibilityOwner).toHaveBeenLastCalledWith(null, 2, 'signed-out');

    await act(async () => {
      await view.result.current.logout();
    });
    expect(mocks.reset).toHaveBeenCalledTimes(4);
  });

  it('does not finalize restored turns during the first owner hydration', async () => {
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('account-a'));

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenCalledWith({
      finalizeSessions: false,
    });
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).not.toHaveBeenCalledWith({
      finalizeSessions: true,
    });

    act(() => mocks.emitAuth(authState('account-b')));
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: true,
    });
  });

  it('preserves the owner when the first snapshot is a boundary-pending projection', async () => {
    setDataOwnerGeneration('account-a', 1);
    mocks.service.initialize.mockResolvedValue({ ...authState(null), ownerGeneration: 1 });
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBeNull());

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: false,
    });

    act(() => mocks.emitAuth(authState('account-a')));

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: false,
    });
    expect(mocks.reconcileSessionsAfterDataOwnerRollback).toHaveBeenCalledOnce();
    expect(view.result.current.dataOwnerId).toBe('account-a');
    expect(mocks.setMemorySettingsOwner).toHaveBeenLastCalledWith('account-a');
    expect(mocks.bootstrapMemorySettingsFromMain).toHaveBeenCalled();
  });

  it('preserves a pending rollback when the first snapshot has no owner stamp', async () => {
    mocks.service.initialize.mockResolvedValue({ ...authState(null), ownerGeneration: 1 });
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBeNull());

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).not.toHaveBeenCalledWith({
      finalizeSessions: true,
    });
    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();

    act(() => mocks.emitAuth(authState('account-a')));

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: false,
    });
    expect(mocks.reconcileSessionsAfterDataOwnerRollback).toHaveBeenCalledOnce();
    expect(view.result.current.dataOwnerId).toBe('account-a');
  });

  it('preserves a generation-zero pending rollback from a startup-local boundary', async () => {
    mocks.service.initialize.mockResolvedValue({
      ...authState(null),
      ownerGeneration: 0,
      ownerBoundaryPending: true,
    });
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBeNull());

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).not.toHaveBeenCalledWith({
      finalizeSessions: true,
    });
    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();

    act(() => mocks.emitAuth({ ...localAuthState(), ownerGeneration: 0 }));

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: false,
    });
    expect(mocks.reconcileSessionsAfterDataOwnerRollback).toHaveBeenCalledOnce();
    expect(view.result.current.dataOwnerId).toBe('local-v1');
  });

  it('finalizes a committed owner change after a first pending snapshot', async () => {
    mocks.service.initialize.mockResolvedValue({
      ...authState(null),
      ownerGeneration: 1,
      ownerBoundaryPending: true,
    });
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBeNull());

    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();
    act(() => mocks.emitAuth({ ...authState('account-b'), ownerGeneration: 2 }));

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: true,
    });
    expect(view.result.current.dataOwnerId).toBe('account-b');
  });

  it('finalizes a fresh renderer when a pending projection commits to null', async () => {
    mocks.service.initialize.mockResolvedValue({
      ...authState(null),
      ownerGeneration: 1,
      ownerBoundaryPending: true,
    });
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBeNull());

    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();
    act(() => mocks.emitAuth({ ...authState(null), ownerGeneration: 2 }));

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: true,
    });
    expect(mocks.reset).toHaveBeenCalled();
    expect(mocks.clearWorkersCache).toHaveBeenCalled();
    expect(mocks.setMemorySettingsOwner).toHaveBeenLastCalledWith(null);
    expect(mocks.bootstrapMemorySettingsFromMain).toHaveBeenCalled();
    expect(view.result.current.dataOwnerId).toBeNull();
  });

  it('resets sessions when authentication expires', async () => {
    renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(mocks.service.initialize).toHaveBeenCalled());

    mocks.reset.mockClear();
    act(() => mocks.emitExpired());
    await waitFor(() => expect(mocks.reset).toHaveBeenCalledTimes(1));
  });

  describe('when an expiry prompt is still open', () => {
    const signedInAgain = (id: string) => ({ ...authState(id), ownerGeneration: 3 });

    async function openPrompt() {
      const confirmed: Array<() => void> = [];
      mocks.confirm.mockImplementation(() => new Promise<boolean>(resolve => { confirmed.push(() => resolve(true)); }));
      const view = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));
      act(() => mocks.emitAuth(authState(null)));
      act(() => mocks.emitExpired());
      expect(confirmed).toHaveLength(1);
      mocks.reset.mockClear();
      mocks.clearWorkersCache.mockClear();
      const click = (index = 0) => act(async () => { confirmed[index]!(); });
      return { view, confirmed, click };
    }

    afterEach(() => { mocks.confirm.mockImplementation(async () => true); });

    it.each([
      ['the same account', signedInAgain('account-a'), 'account-a'],
      ['another account', signedInAgain('account-b'), 'account-b'],
      ['local mode', localAuthState(), 'local-v1'],
    ])('keeps the newer sign-in when another window already entered %s', async (_label, next, ownerId) => {
      const { view, confirmed, click } = await openPrompt();
      act(() => mocks.emitAuth(next));
      mocks.reset.mockClear();
      mocks.clearWorkersCache.mockClear();
      await click();
      expect(view.result.current).toMatchObject({
        canEnterApp: true, dataOwnerId: ownerId, mode: next.mode, isAuthenticated: next.isAuthenticated,
      });
      expect(view.result.current.user?.id ?? null).toBe(next.user?.id ?? null);
      expect(getDataOwnerGeneration()).toMatchObject({ dataOwnerId: ownerId, generation: 3 });
      expect(mocks.reset).not.toHaveBeenCalled();
      expect(mocks.clearWorkersCache).not.toHaveBeenCalled();

      act(() => mocks.emitExpired());
      expect(confirmed).toHaveLength(2);
      await click(1);
      expect(view.result.current).toMatchObject({ canEnterApp: false, mode: 'signed-out', dataOwnerId: null });
    });

    it('still signs out when the newer sign-in has expired as well', async () => {
      const { view, confirmed, click } = await openPrompt();
      act(() => mocks.emitAuth(signedInAgain('account-a')));
      act(() => mocks.emitExpired());
      expect(confirmed).toHaveLength(1);
      expect(getDataOwnerGeneration().dataOwnerId).toBeNull();
      await click();
      expect(view.result.current).toMatchObject({ canEnterApp: false, mode: 'signed-out', dataOwnerId: null });
    });

    it('still signs out while the account teardown has not finished', async () => {
      const { view, click } = await openPrompt();
      act(() => mocks.emitAuth({ ...authState('account-a'), user: null, isAuthenticated: false }));
      await click();
      expect(view.result.current).toMatchObject({ canEnterApp: false, mode: 'signed-out', dataOwnerId: null });
    });
  });

  it.each([
    ['logout', 'account-a', authState('account-a')],
    ['enterLocalMode', 'account-a', authState('account-a')],
    ['exitLocalMode', 'local-v1', localAuthState()],
  ] as const)(
    'restores and reloads the current owner snapshot when %s fails',
    async (action, expectedOwner, initialState) => {
      mocks.service.initialize.mockResolvedValue(initialState);
      mocks.service[action].mockRejectedValueOnce(new Error(`${action} failed`));
      const view = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(view.result.current.dataOwnerId).toBe(expectedOwner));
      const recoveryEpochBeforeFailure = view.result.current.dataOwnerRecoveryEpoch;

      await act(async () => {
        await expect(view.result.current[action]!()).rejects.toThrow(`${action} failed`);
      });

      expect(view.result.current.dataOwnerId).toBe(expectedOwner);
      expect(view.result.current.dataOwnerRecoveryEpoch).toBe(recoveryEpochBeforeFailure + 1);
      expect(getDataOwnerGeneration().dataOwnerId).toBe(expectedOwner);
      expect(mocks.preloadLocalCatalogSnapshot).toHaveBeenCalledOnce();
    },
  );

  it('does not finalize on a same-owner push while an auth boundary is pending', async () => {
    let rejectLogout!: (error: Error) => void;
    mocks.service.logout.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        rejectLogout = reject;
      }),
    );
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('account-a'));
    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();

    let logout!: Promise<void>;
    act(() => {
      logout = view.result.current.logout();
    });
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenCalledWith({
      finalizeSessions: false,
    });

    act(() => mocks.emitAuth({ ...authState('account-a'), ownerGeneration: 2 }));
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: false,
    });

    await act(async () => {
      rejectLogout(new Error('logout failed'));
      await expect(logout).rejects.toThrow('logout failed');
    });
  });

  it('finalizes once when a successful logout commits the null owner after the pending projection', async () => {
    let resolveLogout!: () => void;
    mocks.service.logout.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveLogout = resolve;
      }),
    );
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('account-a'));
    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();

    let logout!: Promise<void>;
    act(() => {
      logout = view.result.current.logout();
    });
    act(() => mocks.emitAuth({ ...authState(null), ownerGeneration: 1 }));
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: false,
    });

    act(() => {
      mocks.emitAuth(authState(null));
      resolveLogout();
    });
    await act(async () => {
      await logout;
    });

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: true,
    });
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenCalledTimes(2);

    act(() => mocks.emitAuth(authState(null)));
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('finalizes exitLocalMode once with a preceding commit push: %s', async (pushCommit) => {
    mocks.service.initialize.mockResolvedValue(localAuthState());
    const committedState = { ...authState(null), ownerGeneration: 4 };
    mocks.service.exitLocalMode.mockImplementationOnce(async () => {
      mocks.emitAuth({ ...authState(null), ownerGeneration: 3 });
      expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenCalledTimes(1);
      expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
        finalizeSessions: false,
      });
      if (pushCommit) mocks.emitAuth(committedState);
      return committedState;
    });
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('local-v1'));
    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();

    await act(async () => {
      await view.result.current.exitLocalMode();
    });

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: true,
    });
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenCalledTimes(2);
    expect(getDataOwnerGeneration()).toEqual({ dataOwnerId: null, generation: 4 });
    act(() => mocks.emitAuth(committedState));
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenCalledTimes(2);
  });

  it('applies a completed native local exit even when a login action starts before it returns', async () => {
    mocks.service.initialize.mockResolvedValue(localAuthState());
    const exited = { ...authState(null), ownerGeneration: 4 };
    const reply = Promise.withResolvers<typeof exited>();
    mocks.service.exitLocalMode.mockImplementationOnce(() => reply.promise);
    Object.assign(mocks.service, { cancelAddAccount: vi.fn(async () => undefined) });
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('local-v1'));

    let exit!: Promise<void>;
    act(() => { exit = view.result.current.exitLocalMode(); });
    await act(async () => { await view.result.current.cancelAddAccount(); });
    reply.resolve(exited);
    await act(async () => { await exit; });

    expect(view.result.current.mode).toBe('signed-out');
    expect(view.result.current.dataOwnerId).toBeNull();
    expect(getDataOwnerGeneration()).toEqual({ dataOwnerId: null, generation: 4 });
  });

  it('does not consume the rollback marker on a same-owner push during teardown', async () => {
    let rejectLogout!: (error: Error) => void;
    mocks.service.logout.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        rejectLogout = reject;
      }),
    );
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('account-a'));
    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();

    let logout!: Promise<void>;
    act(() => {
      logout = view.result.current.logout();
    });

    act(() => mocks.emitAuth({ ...authState(null), ownerGeneration: 1 }));
    act(() => mocks.emitAuth({ ...authState('account-a'), ownerGeneration: 1 }));
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: false,
    });
    expect(mocks.reconcileSessionsAfterDataOwnerRollback).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectLogout(new Error('logout failed'));
      await expect(logout).rejects.toThrow('logout failed');
    });
    expect(mocks.reconcileSessionsAfterDataOwnerRollback).toHaveBeenCalledTimes(2);
    expect(getDataOwnerGeneration().dataOwnerId).toBe('account-a');
  });

  it('keeps a newer renderer pending marker when an older boundary settles first', async () => {
    let resolveLogout!: () => void;
    mocks.service.logout.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveLogout = resolve;
      }),
    );
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('account-a'));
    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();
    mocks.reconcileSessionsAfterDataOwnerRollback.mockClear();

    let logout!: Promise<void>;
    act(() => {
      logout = view.result.current.logout();
    });
    act(() =>
      mocks.emitAuth({ ...authState(null), ownerGeneration: 1, ownerBoundaryPending: true }),
    );
    act(() => mocks.emitAuth({ ...authState('account-b'), ownerGeneration: 2 }));
    act(() =>
      mocks.emitAuth({ ...authState(null), ownerGeneration: 2, ownerBoundaryPending: true }),
    );

    await act(async () => {
      resolveLogout();
      await logout;
    });
    act(() => mocks.emitAuth({ ...authState('account-b'), ownerGeneration: 2 }));

    expect(mocks.reconcileSessionsAfterDataOwnerRollback).toHaveBeenCalledOnce();
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).not.toHaveBeenLastCalledWith({
      finalizeSessions: true,
    });
  });

  it('reconciles Main runtime on IPC rejection without a rollback push', async () => {
    let rejectLogout!: (error: Error) => void;
    mocks.service.logout.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        rejectLogout = reject;
      }),
    );
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('account-a'));
    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();

    let logout!: Promise<void>;
    act(() => {
      logout = view.result.current.logout();
    });
    act(() => mocks.emitAuth({ ...authState(null), ownerGeneration: 1 }));
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: false,
    });

    await act(async () => {
      rejectLogout(new Error('logout failed'));
      await expect(logout).rejects.toThrow('logout failed');
    });

    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenLastCalledWith({
      finalizeSessions: false,
    });
    expect(mocks.reconcileSessionsAfterDataOwnerRollback).toHaveBeenCalledTimes(1);
    expect(getDataOwnerGeneration().dataOwnerId).toBe('account-a');
  });

  it('keeps a newer pushed owner when an older auth boundary later rejects', async () => {
    let rejectLogout!: (error: Error) => void;
    mocks.service.logout.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        rejectLogout = reject;
      }),
    );
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('account-a'));

    let logout!: Promise<void>;
    act(() => {
      logout = view.result.current.logout();
    });
    act(() => mocks.emitAuth(authState('account-b')));
    await act(async () => {
      rejectLogout(new Error('logout failed'));
      await expect(logout).rejects.toThrow('logout failed');
    });

    expect(view.result.current.dataOwnerId).toBe('account-b');
    expect(getDataOwnerGeneration().dataOwnerId).toBe('account-b');
    expect(mocks.preloadLocalCatalogSnapshot).toHaveBeenCalledOnce();
  });

  it('restores the stable owner after overlapping auth boundaries both reject', async () => {
    let rejectFirst!: (error: Error) => void;
    let rejectSecond!: (error: Error) => void;
    mocks.service.logout
      .mockReturnValueOnce(
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
      )
      .mockReturnValueOnce(
        new Promise<void>((_resolve, reject) => {
          rejectSecond = reject;
        }),
      );
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('account-a'));

    const first = view.result.current.logout();
    const second = view.result.current.logout();
    await act(async () => {
      rejectFirst(new Error('first logout failed'));
      await expect(first).rejects.toThrow('first logout failed');
    });
    await act(async () => {
      rejectSecond(new Error('second logout failed'));
      await expect(second).rejects.toThrow('second logout failed');
    });

    expect(getDataOwnerGeneration().dataOwnerId).toBe('account-a');
    expect(mocks.preloadLocalCatalogSnapshot).toHaveBeenCalledTimes(2);
  });

  it('keeps the rollback marker for each overlapping boundary rejection', async () => {
    let rejectFirst!: (error: Error) => void;
    let rejectSecond!: (error: Error) => void;
    mocks.service.logout
      .mockReturnValueOnce(
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
      )
      .mockReturnValueOnce(
        new Promise<void>((_resolve, reject) => {
          rejectSecond = reject;
        }),
      );
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('account-a'));
    mocks.reconcileSessionsAfterDataOwnerRollback.mockClear();

    const first = view.result.current.logout();
    const second = view.result.current.logout();
    act(() => mocks.emitAuth({ ...authState(null), ownerGeneration: 1 }));
    act(() => mocks.emitAuth({ ...authState(null), ownerGeneration: 1 }));

    await act(async () => {
      rejectFirst(new Error('first logout failed'));
      await expect(first).rejects.toThrow('first logout failed');
    });
    expect(mocks.reconcileSessionsAfterDataOwnerRollback).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectSecond(new Error('second logout failed'));
      await expect(second).rejects.toThrow('second logout failed');
    });
    expect(mocks.reconcileSessionsAfterDataOwnerRollback).toHaveBeenCalledTimes(2);
  });

  it('restores a locally committed owner when the next boundary fails before an auth push', async () => {
    mocks.service.initialize.mockResolvedValue(authState(null));
    mocks.service.exitLocalMode.mockRejectedValueOnce(new Error('exit failed'));
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBeNull());

    await act(async () => {
      await view.result.current.enterLocalMode!();
    });
    expect(view.result.current.dataOwnerId).toBe('local-v1');

    await act(async () => {
      await expect(view.result.current.exitLocalMode()).rejects.toThrow('exit failed');
    });
    expect(getDataOwnerGeneration().dataOwnerId).toBe('local-v1');
    expect(mocks.preloadLocalCatalogSnapshot).toHaveBeenCalledOnce();
  });

  it('keeps a successful overlapping owner transition when a sibling later rejects', async () => {
    let resolveFirst!: (state: ReturnType<typeof authState>) => void;
    let rejectSecond!: (error: Error) => void;
    mocks.service.initialize.mockResolvedValue(localAuthState());
    mocks.service.exitLocalMode
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectSecond = reject;
        }),
      );
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.dataOwnerId).toBe('local-v1'));

    const first = view.result.current.exitLocalMode();
    const second = view.result.current.exitLocalMode();
    await act(async () => {
      resolveFirst(authState(null));
      await first;
    });
    await act(async () => {
      rejectSecond(new Error('second exit failed'));
      await expect(second).rejects.toThrow('second exit failed');
    });

    expect(view.result.current.dataOwnerId).toBeNull();
    expect(getDataOwnerGeneration().dataOwnerId).toBeNull();
    expect(mocks.preloadLocalCatalogSnapshot).toHaveBeenCalledOnce();
  });

  it('exposes the pushed owner generation so same-owner repairs are observable (#4469)', async () => {
    const { result } = renderHook(() => useAuth(), { wrapper });
    act(() => {
      mocks.emitAuth({ ...authState('a'), ownerGeneration: 1 });
    });
    await waitFor(() => expect(result.current.dataOwnerGeneration).toBe(1));
    const epochBefore = result.current.dataOwnerRecoveryEpoch;
    mocks.reset.mockClear();

    act(() => {
      mocks.emitAuth({ ...authState('a'), ownerGeneration: 2 });
    });
    await waitFor(() => expect(result.current.dataOwnerGeneration).toBe(2));
    expect(result.current.dataOwnerId).toBe('a');
    expect(result.current.dataOwnerRecoveryEpoch).toBe(epochBefore);
    expect(getDataOwnerGeneration()).toEqual({ dataOwnerId: 'a', generation: 2 });
    expect(mocks.reset).not.toHaveBeenCalled();
  });

  it('updates Canary state without treating it as an account switch', async () => {
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));

    mocks.reset.mockClear();
    act(() => mocks.emitAuth(authState('account-a', true)));

    expect(view.result.current.isCanary).toBe(true);
    expect(mocks.reset).not.toHaveBeenCalled();
  });

  it('keeps the login page and reports a Host without local mode support', async () => {
    mocks.service.initialize.mockResolvedValue(authState(null));
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.mode).toBe('signed-out'));
    mocks.service.enterLocalMode.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] The Host request failed'));
    await act(async () => {
      await expect(view.result.current.enterLocalMode!()).rejects.toThrow('UNSUPPORTED_CAPABILITY');
    });
    expect(unsupportedToast).toHaveBeenCalledWith('logic.errors.remoteCapabilityUnavailable');
    expect(view.result.current.mode).toBe('signed-out');
  });

  it('clears an in-progress login flow when entering local mode', async () => {
    mocks.service.initialize.mockResolvedValue(authState(null));
    mocks.service.getLoginState.mockResolvedValueOnce({
      success: true,
      state: { step: 'browser-redirect', label: 'Google' },
    });
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.mode).toBe('signed-out'));

    await act(async () => {
      await view.result.current.loadLoginState();
    });
    expect(view.result.current.loginState).toEqual({
      step: 'browser-redirect',
      label: 'Google',
    });

    act(() => mocks.emitAuth(localAuthState()));

    expect(view.result.current.mode).toBe('local');
    expect(view.result.current.loginState).toBeNull();
  });

  it('remembers successful organization discovery before sole-SSO browser auth settles', async () => {
    const providers = { email: true, phone: false, social: [] };
    const identifierState = { step: 'identifier' as const, providers };
    const methodChoiceState = {
      step: 'method-choice' as const,
      email: '',
      methods: [
        {
          type: 'sso' as const,
          connectionId: 'conn-1',
          protocol: 'oidc' as const,
          orgName: 'Example Corp',
          connectionName: 'Example SSO',
          ssoRequired: false,
        },
      ],
    };
    let resolveBrowser!: (result: unknown) => void;
    mocks.service.initialize.mockResolvedValue(authState(null));
    mocks.service.dispatchLoginAction
      .mockResolvedValueOnce({ success: true, state: methodChoiceState })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveBrowser = resolve;
        }),
      );

    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.mode).toBe('signed-out'));

    let pending!: ReturnType<typeof view.result.current.dispatchLoginAction>;
    act(() => {
      pending = view.result.current.dispatchLoginAction({
        type: 'discover-sso-org',
        org: 'Example-Corp',
      });
    });
    await waitFor(() =>
      expect(mocks.service.dispatchLoginAction).toHaveBeenCalledTimes(2),
    );
    expect(
      JSON.parse(
        window.localStorage.getItem(ssoOrgHistoryTesting.storageKey) ?? '{}',
      ),
    ).toEqual({
      version: 1,
      entries: ['Example-Corp'],
    });

    await act(async () => {
      resolveBrowser({
        success: false,
        code: 'USER_CANCELLED',
        state: identifierState,
      });
      await expect(pending).resolves.toMatchObject({
        success: false,
        code: 'USER_CANCELLED',
      });
    });
  });

  it('does not remember an organization when discovery itself fails', async () => {
    const providers = { email: true, phone: false, social: [] };
    mocks.service.initialize.mockResolvedValue(authState(null));
    mocks.service.dispatchLoginAction.mockResolvedValueOnce({
      success: false,
      code: 'ORG_SSO_NOT_FOUND',
      state: { step: 'identifier', providers },
    });

    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.mode).toBe('signed-out'));
    await act(async () => {
      await view.result.current.dispatchLoginAction({
        type: 'discover-sso-org',
        org: 'missing-corp',
      });
    });

    expect(
      window.localStorage.getItem(ssoOrgHistoryTesting.storageKey),
    ).toBeNull();
  });

  it('repartitions unified-picker favorites, recents and engine overrides across local mode', async () => {
    resetFavorites();
    resetEnginePrefs();
    resetRecentModels();
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));
    const cloudUid = addModelFavorite({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' });
    setModelEngineOverride('xd', 'gpt-5.5', 'cc');
    recordRecentModel({ providerId: 'xd', modelId: 'gpt-5.5', agent: 'codex' }, 1000);
    expect(cloudUid).not.toBe('');

    await act(async () => {
      await view.result.current.enterLocalMode!();
    });
    expect(listModelFavorites()).toHaveLength(0);
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBeUndefined();
    expect(listRecentModels()).toHaveLength(0);
    const localUid = addModelFavorite({
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
      agent: 'cc',
    });
    setModelEngineOverride('anthropic', 'claude-opus-5', 'codex');
    recordRecentModel({ providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc' }, 2000);
    expect(listModelFavorites().map((item) => item.uid)).toEqual([localUid]);

    mocks.service.exitLocalMode.mockResolvedValue(authState('account-a'));
    await act(async () => {
      await view.result.current.exitLocalMode();
    });
    expect(listModelFavorites().map((item) => item.uid)).toEqual([cloudUid]);
    expect(getModelEngineOverride('xd', 'gpt-5.5')).toBe('cc');
    expect(getModelEngineOverride('anthropic', 'claude-opus-5')).toBeUndefined();
    expect(listRecentModels().map((item) => item.modelId)).toEqual(['gpt-5.5']);
    resetFavorites();
    resetEnginePrefs();
    resetRecentModels();
    window.localStorage.clear();
  });

  it('shows a restored notice once when the Host clears the flag before the consume reply', async () => {
    const reply = Promise.withResolvers<boolean>();
    mocks.service.consumeAccountDeletionRestoredNotice.mockReturnValueOnce(reply.promise);
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));

    act(() => mocks.emitAuth({ ...authState('account-a'), accountDeletionRestored: true }));
    expect(mocks.service.consumeAccountDeletionRestoredNotice).toHaveBeenCalledTimes(1);
    act(() => mocks.emitAuth(authState('account-a')));
    expect(restoredToast).not.toHaveBeenCalled();
    await act(async () => {
      reply.resolve(true);
      await reply.promise;
    });
    expect(restoredToast).toHaveBeenCalledTimes(1);
    expect(restoredToast).toHaveBeenCalledWith('accountDeletion.restoredNotice', { duration: 5000 });
    expect(mocks.service.consumeAccountDeletionRestoredNotice).toHaveBeenCalledTimes(1);
  });

  it('keeps restored notice consumption single-flight across duplicate true events for the same session', async () => {
    const reply = Promise.withResolvers<boolean>();
    mocks.service.consumeAccountDeletionRestoredNotice.mockReturnValueOnce(reply.promise);
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));

    act(() => mocks.emitAuth({ ...authState('account-a'), accountDeletionRestored: true }));
    act(() => mocks.emitAuth({ ...authState('account-a'), accountDeletionRestored: true }));
    expect(mocks.service.consumeAccountDeletionRestoredNotice).toHaveBeenCalledTimes(1);

    await act(async () => {
      reply.resolve(true);
      await reply.promise;
    });
    expect(restoredToast).toHaveBeenCalledTimes(1);
    expect(mocks.service.consumeAccountDeletionRestoredNotice).toHaveBeenCalledTimes(1);
  });

  it('shows no restored notice when consume returns false or rejects', async () => {
    const falseReply = Promise.withResolvers<boolean>();
    const failedReply = Promise.withResolvers<boolean>();
    mocks.service.consumeAccountDeletionRestoredNotice
      .mockReturnValueOnce(falseReply.promise)
      .mockReturnValueOnce(failedReply.promise)
      .mockResolvedValueOnce(true);
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));

    act(() => mocks.emitAuth({ ...authState('account-a'), accountDeletionRestored: true }));
    await act(async () => {
      falseReply.resolve(false);
      await falseReply.promise;
    });
    expect(restoredToast).not.toHaveBeenCalled();

    act(() => mocks.emitAuth({ ...authState('account-a'), accountDeletionRestored: true }));
    await act(async () => {
      failedReply.reject(new Error('ipc failed'));
      await failedReply.promise.catch(() => undefined);
    });
    expect(restoredToast).not.toHaveBeenCalled();

    act(() => mocks.emitAuth({ ...authState('account-a'), accountDeletionRestored: true }));
    await waitFor(() => expect(restoredToast).toHaveBeenCalledTimes(1));
  });

  it('discards late restored notice replies on account switch, generation advance, same-value switch-back, and unmount', async () => {
    const switchReply = Promise.withResolvers<boolean>();
    const genReply = Promise.withResolvers<boolean>();
    const roundTripReply = Promise.withResolvers<boolean>();
    const unmountReply = Promise.withResolvers<boolean>();
    mocks.service.consumeAccountDeletionRestoredNotice
      .mockReturnValueOnce(switchReply.promise)
      .mockReturnValueOnce(genReply.promise)
      .mockReturnValueOnce(roundTripReply.promise)
      .mockReturnValueOnce(unmountReply.promise);

    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));

    act(() => mocks.emitAuth({ ...authState('account-a'), accountDeletionRestored: true }));
    act(() => mocks.emitAuth({ ...authState('account-b'), ownerGeneration: 2 }));
    await act(async () => {
      switchReply.resolve(true);
      await switchReply.promise;
    });
    expect(restoredToast).not.toHaveBeenCalled();

    act(() => mocks.emitAuth({ ...authState('account-b'), ownerGeneration: 2, accountDeletionRestored: true }));
    act(() => mocks.emitAuth({ ...authState('account-b'), ownerGeneration: 3 }));
    await act(async () => {
      genReply.resolve(true);
      await genReply.promise;
    });
    expect(restoredToast).not.toHaveBeenCalled();

    act(() => mocks.emitAuth({ ...authState('account-a'), ownerGeneration: 4, accountDeletionRestored: true }));
    act(() => mocks.emitAuth({ ...authState('account-b'), ownerGeneration: 5 }));
    act(() => mocks.emitAuth({ ...authState('account-a'), ownerGeneration: 4 }));
    await act(async () => {
      roundTripReply.resolve(true);
      await roundTripReply.promise;
    });
    expect(restoredToast).not.toHaveBeenCalled();

    act(() => mocks.emitAuth({ ...authState('account-a'), ownerGeneration: 4, accountDeletionRestored: true }));
    view.unmount();
    await act(async () => {
      unmountReply.resolve(true);
      await unmountReply.promise;
    });
    expect(restoredToast).not.toHaveBeenCalled();
  });

  it('does not consume or toast restored notices in secondary or sidebar windows', async () => {
    const originalUrl = window.location.href;
    try {
      for (const query of ['/?secondaryWindow=1', '/?sidebarWindow=1']) {
        window.history.replaceState(null, '', query);
        const view = renderHook(() => useAuth(), { wrapper });
        await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));
        act(() => mocks.emitAuth({ ...authState('account-a'), accountDeletionRestored: true }));
        expect(mocks.service.consumeAccountDeletionRestoredNotice).not.toHaveBeenCalled();
        expect(restoredToast).not.toHaveBeenCalled();
        expect(view.result.current.accountDeletionRestored).toBe(false);
        view.unmount();
      }
    } finally {
      window.history.replaceState(null, '', originalUrl);
    }
  });

  it('consumes the restored account-deletion notice once', async () => {
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));

    act(() =>
      mocks.emitAuth({
        ...authState('account-a'),
        accountDeletionRestored: true,
      }),
    );

    await waitFor(() => {
      expect(mocks.service.consumeAccountDeletionRestoredNotice).toHaveBeenCalledTimes(1);
    });
    expect(view.result.current.accountDeletionRestored).toBe(false);
  });

  it('cleans up A state and discards stale A responses on a direct Host-pushed A to B auth_changed event (§8.6)', async () => {
    resetFavorites();
    resetEnginePrefs();
    resetRecentModels();
    const view = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(view.result.current.user?.id).toBe('account-a'));

    addModelFavorite({ providerId: 'xd', modelId: 'model-a', agent: 'cc' });
    setModelEngineOverride('xd', 'model-a', 'cc');
    recordRecentModel({ providerId: 'xd', modelId: 'model-a', agent: 'cc' }, 1000);
    const generationUnderA = getDataOwnerGeneration();
    expect(generationUnderA.dataOwnerId).toBe('account-a');

    let resolveWorkdirsA!: (entries: Array<{ path: string; lastUsedAt: string; exists: boolean }>) => void;
    const prevElectronApi = window.electronAPI;
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      ...(prevElectronApi ?? {}),
      localDb: {
        recentWorkdirs: {
          list: () =>
            new Promise((resolve) => {
              resolveWorkdirsA = resolve;
            }),
        },
      },
    };
    try {
      const inflightA = recentWorkdirsStore.ensure();

      mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockClear();
      mocks.reset.mockClear();
      mocks.clearWorkersCache.mockClear();
      mocks.invalidateProvidersSnapshot.mockClear();
      mocks.setModelVisibilityOwner.mockClear();
      mocks.setMemorySettingsOwner.mockClear();

      act(() => {
        mocks.emitAuth({
          ...authState('account-b'),
          ownerGeneration: generationUnderA.generation + 1,
        });
      });

      await waitFor(() => expect(view.result.current.user?.id).toBe('account-b'));
      expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenCalledWith({
        finalizeSessions: true,
      });
      expect(mocks.reset).toHaveBeenCalledOnce();
      expect(mocks.clearWorkersCache).toHaveBeenCalledOnce();
      expect(mocks.invalidateProvidersSnapshot).toHaveBeenCalledOnce();
      expect(mocks.setModelVisibilityOwner).toHaveBeenCalledWith(
        'account-b',
        generationUnderA.generation + 1,
        'cloud',
      );
      expect(mocks.setMemorySettingsOwner).toHaveBeenCalledWith('account-b');

      expect(listModelFavorites()).toHaveLength(0);
      expect(getModelEngineOverride('xd', 'model-a')).toBeUndefined();
      expect(listRecentModels()).toHaveLength(0);
      expect(isDataOwnerGenerationCurrent(generationUnderA)).toBe(false);

      resolveWorkdirsA([{ path: '/private/account-a-project', lastUsedAt: '2026-12-05T00:00:00Z', exists: true }]);
      await inflightA;
      expect(recentWorkdirsStore.get()).toBeNull();
    } finally {
      (window as unknown as { electronAPI: unknown }).electronAPI = prevElectronApi;
      resetFavorites();
      resetEnginePrefs();
      resetRecentModels();
      window.localStorage.clear();
    }
  });
});
