// @vitest-environment jsdom
import { openFirstRunGuide, parkFirstRunGuide, getFirstRunGuideState } from '@/features/first-run-guide/firstRunGuideStore';

import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { GuestRoute } from '@/components/auth/GuestRoute';
import { LoginPage } from '@/components/login/LoginPage';
import { AppShellCoverProvider } from '@/contexts/AppShellCoverContext';
import { LocalDbGate } from '@/components/auth/LocalDbGate';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { AuthState, DesktopLoginActionResult } from '@/lib/authService';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  service: {
    initialize: vi.fn<() => Promise<unknown>>(),
    onAuthStateChange: vi.fn<(listener: (state: AuthState) => void) => () => void>(() => () => {}),
    dispose: vi.fn(),
    getLoginState: vi.fn<() => Promise<DesktopLoginActionResult>>(),
    dispatchLoginAction: vi.fn<() => Promise<DesktopLoginActionResult>>(),
    beginAddAccount: vi.fn<() => Promise<DesktopLoginActionResult>>(),
    cancelAddAccount: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    enterLocalMode: vi.fn<() => Promise<never>>(),
  },
  logError: vi.fn(),
  unhandled: [] as unknown[],
}));

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/lib/authService', () => ({ createAuthService: () => mocks.service }));
vi.mock('@/lib/makerChatStore', () => ({
  cancelRemoteOptimisticSendsForDataOwnerBoundary: vi.fn(),
  setCurrentUserName: vi.fn(),
}));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { reset: vi.fn() } }));
vi.mock('@/features/cc-agent/hooks/useWorkers', () => ({ clearWorkersCache: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => null,
  useConfirmDialog: () => ({ confirm: vi.fn(async () => {}) }),
}));
vi.mock('@/contexts/EnvCheckContext', () => ({ useEnvCheck: () => ({ status: 'passed' }) }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: mocks.logError,
    fatal: vi.fn(),
  }),
}));

import { AuthProvider, useAuth, useOptionalAuthDeviceId } from '../AuthContext';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { useLogin } from '@/hooks/useLogin';
import { prefetchDeviceProviders, useDeviceProviders } from '@/hooks/useDeviceProviders';
import { prefetchDeviceCapabilities, useAgentCapabilities } from '@/hooks/useAgentCapabilities';

function AuthProbe() {
  const { isInitializing, isAuthenticated, user, loginState } = useAuth();
  return (
    <div data-testid="auth-probe">
      {`init=${isInitializing};authed=${isAuthenticated};user=${user ? user.id : 'null'};login=${
        loginState ? 'set' : 'null'
      }`}
    </div>
  );
}

const onUnhandled = (reason: unknown) => {
  mocks.unhandled.push(reason);
};

beforeEach(() => {
  mocks.service.initialize.mockReset();
  mocks.service.onAuthStateChange.mockImplementation(() => () => {});
  mocks.logError.mockClear();
  mocks.unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    onAuthSessionExpired: () => () => {},
  };
});

afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  cleanup();
  setCurrentAuthDeviceId(null);
  vi.clearAllMocks();
});

describe('initial auth decision', () => {
  it.each([undefined, 'desktop', 'browser'] as const)('projects local entry for client %s', async (client) => {
    Object.assign(window.electronAPI, { hostConnection: client ? { client } : undefined });
    mocks.service.initialize.mockResolvedValue({ isAuthenticated: false, isCanary: false });
    const hook = renderHook(() => ({ auth: useAuth(), login: useLogin({ autoLoad: false }) }), {
      wrapper: AuthProvider,
    });
    await waitFor(() => expect(hook.result.current.auth.isInitializing).toBe(false));
    if (client === 'browser') {
      expect(hook.result.current.auth.enterLocalMode).toBeNull();
      expect(hook.result.current.login.enterLocalMode).toBeNull();
    } else {
      expect(hook.result.current.auth.enterLocalMode).toBeTypeOf('function');
      expect(hook.result.current.login.enterLocalMode).toBeTypeOf('function');
    }
  });

  const signedOut: AuthState = {
    user: null, mode: 'signed-out', dataOwnerId: null, ownerGeneration: 1,
    ownerBoundaryPending: false, canEnterApp: false, isAuthenticated: false,
    isCanary: false, deviceId: 'device', hasAccountDeletionReceipt: false,
    accountDeletionRestored: false, credentialStoreUnavailable: false,
  };
  it.each([true, false])('enters local mode from GuestRoute when reset unlocks a stable local boundary (online=%s)', async (online) => {
    let push!: (state: AuthState) => void;
    mocks.service.onAuthStateChange.mockImplementation((listener) => {
      push = listener;
      return () => {};
    });
    mocks.service.initialize.mockResolvedValue({
      ...signedOut, localSessionBlock: 'other-instance', recoveringSession: true,
    });
    mocks.service.dispatchLoginAction.mockImplementationOnce(async () => {
      push({ ...signedOut, mode: 'local', dataOwnerId: 'local', ownerGeneration: 2, canEnterApp: true });
      return online
        ? {
            success: true,
            state: {
              step: 'identifier',
              providers: { region: 'global', attribution: 'email', email: true, phone: false, social: [] },
            },
          }
        : {
            success: false,
            code: 'AUTH_REQUEST_FAILED',
            state: { step: 'error', code: 'AUTH_REQUEST_FAILED', recoverTo: 'identifier' },
          };
    });
    function RetryButton() {
      const auth = useAuth();
      return (
        <button onClick={() => void auth.dispatchLoginAction({ type: 'reset' })}>
          {auth.localSessionBlock ?? 'none'}
        </button>
      );
    }
    render(
      <AuthProvider>
        <MemoryRouter initialEntries={['/login']}>
          <Routes>
            <Route path="/login" element={<GuestRoute />}>
              <Route index element={<RetryButton />} />
            </Route>
            <Route path="/" element={<div>local-home</div>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>,
    );
    const retry = await screen.findByRole('button', { name: 'other-instance' });
    fireEvent.click(retry);
    expect(await screen.findByText('local-home')).toBeTruthy();
  });

  it('keeps a newer lock push when reset resolves with stale closure state', async () => {
    let push!: (state: AuthState) => void;
    mocks.service.onAuthStateChange.mockImplementation((listener) => {
      push = listener;
      return () => {};
    });
    mocks.service.initialize.mockResolvedValue({
      ...signedOut, localSessionBlock: 'other-instance', recoveringSession: true,
    });
    const hook = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(hook.result.current.localSessionBlock).toBe('other-instance'));
    mocks.service.dispatchLoginAction.mockImplementationOnce(async () => {
      push({ ...signedOut, ownerGeneration: 2, localSessionBlock: 'unavailable', recoveringSession: true });
      return {
        success: true,
        state: {
          step: 'identifier',
          providers: { region: 'global', attribution: 'email', email: true, phone: false, social: [] },
        },
      };
    });
    await act(async () => {
      await hook.result.current.dispatchLoginAction({ type: 'reset' });
    });
    expect(hook.result.current.localSessionBlock).toBe('unavailable');
    expect(hook.result.current.recoveringSession).toBe(true);
  });

  it('returns to sign-in when reset finds no saved session and sends no auth event', async () => {
    mocks.service.initialize.mockRejectedValue(new Error(
      "Error invoking remote method 'auth:initialize': Error: Ghost skill projection boundary lock is busy or unavailable",
    ));
    mocks.service.dispatchLoginAction.mockResolvedValueOnce({
      success: true,
      state: {
        step: 'identifier',
        providers: { region: 'global', attribution: 'email', email: true, phone: false, social: [] },
      },
    });
    const hook = renderHook(() => ({ auth: useAuth(), login: useLogin({ autoLoad: false }) }), {
      wrapper: AuthProvider,
    });
    await waitFor(() => expect(hook.result.current.auth.localSessionBlock).toBe('unavailable'));
    await act(async () => {
      expect(await hook.result.current.login.dispatch({ type: 'reset' })).toBe(true);
    });
    expect(hook.result.current.auth.loginState?.step).toBe('identifier');
    expect(hook.result.current.auth.recoveringSession).toBe(false);
    expect(hook.result.current.auth.localSessionBlock).toBeUndefined();
  });

  it('keeps a rejected boundary initialization retryable', async () => {
    mocks.service.initialize.mockRejectedValue(new Error(
      "Error invoking remote method 'auth:initialize': Error: Ghost skill projection boundary lock is busy or unavailable",
    ));
    const ensureReady = vi.fn(async () => ({ ready: true }));
    Object.assign(window.electronAPI, { localDb: { ensureReady }, appReadyForBot: vi.fn(async () => {}) });
    let push!: (state: AuthState) => void;
    mocks.service.onAuthStateChange.mockImplementation((listener) => {
      push = listener;
      return () => {};
    });
    mocks.service.dispatchLoginAction.mockImplementationOnce(async () => {
      push({ ...signedOut, mode: 'cloud', isAuthenticated: true, canEnterApp: true,
        dataOwnerId: 'original', ownerGeneration: 2, user: {
          id: 'original', name: 'Original', avatar: null, email: null, defaultModel: '', defaultEffort: 'medium',
          membershipKind: 'personal', membershipRole: 'owner', orgId: null, orgName: null,
          orgSlug: null, orgLogoUrl: null, passportId: 'original',
        } });
      return { success: true, state: { step: 'entry' } };
    });
    function RecoveryGate() {
      const auth = useAuth();
      if (auth.recoveringSession) {
        return <button onClick={() => void auth.dispatchLoginAction({ type: 'reset' })}>{auth.localSessionBlock}</button>;
      }
      return auth.canEnterApp ? <LocalDbGate /> : null;
    }
    render(<AuthProvider><MemoryRouter><Routes>
      <Route element={<RecoveryGate />}><Route index element={<div>ready</div>} /></Route>
    </Routes></MemoryRouter></AuthProvider>);
    const retry = await screen.findByRole('button', { name: 'unavailable' });
    expect(ensureReady).not.toHaveBeenCalled();
    fireEvent.click(retry);
    expect(await screen.findByText('ready')).toBeTruthy();
    expect(ensureReady).toHaveBeenCalledExactlyOnceWith('original');
  });

  it('publishes the real provider device identity to readers outside AuthProvider', async () => {
    setCurrentAuthDeviceId(null);
    let push!: (state: AuthState) => void;
    mocks.service.onAuthStateChange.mockImplementation(listener => {
      push = listener;
      return () => {};
    });
    mocks.service.initialize.mockResolvedValue({ ...signedOut, deviceId: 'self-a' });
    const outside = renderHook(() => useOptionalAuthDeviceId());
    expect(outside.result.current).toBeNull();
    const inside = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await act(async () => {});
    expect(inside.result.current.deviceId).toBe('self-a');
    expect(outside.result.current).toBe('self-a');

    act(() => push({ ...signedOut, deviceId: 'self-b' }));
    expect(outside.result.current).toBe('self-b');
  });
  it('passes the Host start-failure reason through and clears it with the next state', async () => {
    let push!: (state: AuthState) => void;
    mocks.service.onAuthStateChange.mockImplementation((listener) => {
      push = listener;
      return () => {};
    });
    mocks.service.initialize.mockResolvedValue({ ...signedOut, hostUnavailable: { reason: 'HOST_ACCOUNT_MISMATCH' } });
    const hook = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(hook.result.current.hostUnavailableReason).toBe('HOST_ACCOUNT_MISMATCH'));

    act(() => push({ ...signedOut, ownerGeneration: 2 }));
    expect(hook.result.current.hostUnavailableReason).toBeNull();
  });

  it('leaves the reconnecting page as soon as the Host reports another state', async () => {
    let push!: (state: AuthState) => void;
    mocks.service.onAuthStateChange.mockImplementation((listener) => {
      push = listener;
      return () => {};
    });
    const waiting = { ...signedOut, hostUnavailable: { reason: 'HOST_SIGN_IN_SERVICE_UNREACHABLE' as const } };
    mocks.service.initialize.mockResolvedValue(waiting);
    mocks.service.getLoginState.mockResolvedValue({
      success: true,
      state: { step: 'identifier', providers: { region: 'global', attribution: 'email', email: true, phone: false, social: [] } },
    });
    render(
      <AuthProvider>
        <AppShellCoverProvider>
          <MemoryRouter initialEntries={['/login']}>
            <Routes>
              <Route path="/login" element={<GuestRoute />}><Route index element={<LoginPage />} /></Route>
              <Route path="/" element={<div>home</div>} />
            </Routes>
          </MemoryRouter>
        </AppShellCoverProvider>
      </AuthProvider>,
    );
    expect(await screen.findByText('login.recoveringTitle')).toBeTruthy();
    act(() => push({ ...signedOut, ownerGeneration: 2, hostUnavailable: { reason: 'HOST_SIGN_IN_UNREADABLE' } }));
    expect(screen.queryByText('login.recoveringTitle')).toBeNull();
    expect(screen.getByText('login.hostUnavailable.reasons.HOST_SIGN_IN_UNREADABLE.title')).toBeTruthy();
    act(() => push({ ...waiting, ownerGeneration: 3 }));
    expect(await screen.findByText('login.recoveringTitle')).toBeTruthy();
    act(() => push({ ...signedOut, ownerGeneration: 4 }));
    expect(screen.queryByText('login.recoveringTitle')).toBeNull();
    expect(await screen.findByRole('textbox')).toBeTruthy();
    act(() => push({
      ...signedOut, ownerGeneration: 5, mode: 'cloud', dataOwnerId: 'u1', canEnterApp: true, isAuthenticated: true,
      user: { id: 'u1', name: 'User' } as AuthState['user'],
    }));
    expect(await screen.findByText('home')).toBeTruthy();
  });

  it.each(['cloud', 'local', 'signed-out'] as const)('waits for stable %s after a pending initialize response', async (mode) => {
    let push!: (state: AuthState) => void;
    mocks.service.onAuthStateChange.mockImplementation((listener) => {
      push = listener;
      return () => {};
    });
    mocks.service.initialize.mockResolvedValue({ ...signedOut, ownerBoundaryPending: true });
    const hook = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await act(async () => {});
    expect(hook.result.current.isInitializing).toBe(true);
    expect(hook.result.current.ownerBoundaryPending).toBe(true);
    const stable = { ...signedOut, mode, ownerGeneration: 2,
      dataOwnerId: mode === 'signed-out' ? null : 'owner', canEnterApp: mode !== 'signed-out' };
    act(() => push(stable));
    expect(hook.result.current.isInitializing).toBe(false);
    expect(hook.result.current.ownerBoundaryPending).toBe(false);
    act(() => push({ ...signedOut, ownerGeneration: 2, ownerBoundaryPending: true }));
    expect(hook.result.current.ownerBoundaryPending).toBe(true);
    expect(hook.result.current.isInitializing).toBe(false);
  });

  it.each(['resolve', 'reject'] as const)('does not finish a newer pending push when old initialize %ss', async (completion) => {
    let push!: (state: AuthState) => void;
    let resolve!: (state: AuthState) => void;
    let reject!: (error: Error) => void;
    mocks.service.onAuthStateChange.mockImplementation((listener) => {
      push = listener;
      return () => {};
    });
    mocks.service.initialize.mockReturnValue(new Promise<AuthState>((done, fail) => {
      resolve = done;
      reject = fail;
    }));
    const hook = renderHook(() => useAuth(), { wrapper: AuthProvider });
    act(() => push({ ...signedOut, ownerBoundaryPending: true }));
    await act(async () => {
      if (completion === 'resolve') resolve(signedOut);
      else reject(new Error('old initialization failed'));
    });
    expect(hook.result.current.isInitializing).toBe(true);
    expect(hook.result.current.ownerBoundaryPending).toBe(true);
    act(() => push({ ...signedOut, ownerGeneration: 2 }));
    expect(hook.result.current.isInitializing).toBe(false);
    hook.unmount();
    expect(mocks.service.dispose).not.toHaveBeenCalled();
  });
});

describe('login recovery ignores abandoned IPC results', () => {
  it('clears mounted remote model lists at the logout boundary', async () => {
    mocks.service.initialize.mockResolvedValue({
      isAuthenticated: true, isCanary: false, dataOwnerId: 'member-a', ownerGeneration: 1,
      deviceId: 'device', user: { id: 'member-a', name: 'Member A' },
    });
    const auth = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(auth.result.current.isInitializing).toBe(false));
    Object.assign(window.electronAPI, { deviceLink: { invoke: vi.fn(async (_device: string, channel: string) => (
      channel === 'maker:provider:list'
        ? { providers: [{ id: 'openai', name: 'OpenAI', agents: ['codex'], connected: true,
            models: { codex: [{ id: 'member-a', name: 'Member A', contextWindow: 200000, efforts: [] }] } }] }
        : { availableModels: [{ id: 'member-a', displayName: 'Member A', contextWindow: 200000,
            efforts: [], defaultEffort: null }], hasFastMode: false, effortLevels: [], permissionModes: [] }
    )) } });
    await Promise.all([prefetchDeviceProviders('share:common'), prefetchDeviceCapabilities('share:common')]);
    const catalog = renderHook(() => ({
      providers: useDeviceProviders('share:common'),
      capabilities: useAgentCapabilities('codex', 'share:common'),
    }));
    expect(catalog.result.current.providers.providers).toHaveLength(1);
    expect(catalog.result.current.capabilities.capabilities?.availableModels[0].id).toBe('member-a');
    act(() => {
      openFirstRunGuide({ manual: true, migration: true, legacyMigrated: true });
      parkFirstRunGuide();
    });
    await act(async () => { await auth.result.current.logout(); });
    expect(getFirstRunGuideState()).toMatchObject({ open: false, parked: false });
    expect(mocks.service.logout).toHaveBeenCalledOnce();
    expect(catalog.result.current.providers.providers).toEqual([]);
    expect(catalog.result.current.capabilities.capabilities).toBeNull();
  });

  it.each(['resolve', 'reject'] as const)(
    'recovers a failed skip while the abandoned provider request later %ss',
    async (settlement) => {
      mocks.service.initialize.mockResolvedValue({ isAuthenticated: false, isCanary: false });
      let finishLoad!: (result: DesktopLoginActionResult) => void;
      let failLoad!: (error: Error) => void;
      mocks.service.getLoginState.mockReturnValueOnce(new Promise((resolve, reject) => {
        finishLoad = resolve;
        failLoad = reject;
      }));
      const hook = renderHook(() => ({ auth: useAuth(), login: useLogin() }), {
        wrapper: AuthProvider,
      });
      await waitFor(() => expect(hook.result.current.auth.isInitializing).toBe(false));
      expect(hook.result.current.login.isLoading).toBe(true);
      mocks.service.enterLocalMode.mockRejectedValueOnce(new Error('IPC unavailable'));
      await act(async () => {
        await expect(hook.result.current.login.enterLocalMode!()).rejects.toThrow('IPC unavailable');
      });
      expect(hook.result.current.auth.loginState).toEqual({
        step: 'error', code: 'AUTH_REQUEST_FAILED', recoverTo: 'identifier',
      });
      expect(hook.result.current.login.isLoading).toBe(false);

      let finishRetry!: (result: DesktopLoginActionResult) => void;
      mocks.service.dispatchLoginAction.mockReturnValueOnce(new Promise((resolve) => {
        finishRetry = resolve;
      }));
      let retry!: Promise<boolean>;
      act(() => { retry = hook.result.current.login.dispatch({ type: 'reset' }); });
      await act(async () => {
        if (settlement === 'resolve') finishLoad({ success: true, state: { step: 'entry' } });
        else failLoad(new Error('late failure'));
      });
      expect(hook.result.current.auth.loginState?.step).toBe('error');
      expect(hook.result.current.login.errorCode).toBeNull();
      expect(hook.result.current.login.isLoading).toBe(true);
      await act(async () => {
        finishRetry({ success: true, state: { step: 'entry' } });
        await retry;
      });
      expect(hook.result.current.auth.loginState?.step).toBe('entry');
      expect(hook.result.current.login.isLoading).toBe(false);
    },
  );

  it.each(['load', 'reset', 'add-account'] as const)(
    'keeps the entry and the new loading state when an earlier %s finishes',
    async (kind) => {
      mocks.service.initialize.mockResolvedValue({ isAuthenticated: false, isCanary: false });
      const hook = renderHook(() => ({ auth: useAuth(), login: useLogin({ autoLoad: false }) }), {
        wrapper: AuthProvider,
      });
      await waitFor(() => expect(hook.result.current.auth.isInitializing).toBe(false));
      let finishOld!: (result: DesktopLoginActionResult) => void;
      const old = new Promise<DesktopLoginActionResult>((resolve) => {
        finishOld = resolve;
      });
      const service =
        kind === 'load'
          ? mocks.service.getLoginState
          : kind === 'add-account'
            ? mocks.service.beginAddAccount
            : mocks.service.dispatchLoginAction;
      service.mockReturnValueOnce(old);
      let oldAction!: Promise<unknown>;
      act(() => {
        oldAction =
          kind === 'load'
            ? hook.result.current.auth.loadLoginState()
            : kind === 'add-account'
              ? hook.result.current.auth.beginAddAccount()
              : hook.result.current.login.dispatch({ type: 'reset' });
      });
      mocks.service.dispatchLoginAction.mockResolvedValueOnce({
        success: true,
        state: { step: 'entry' },
      });
      await act(async () => {
        await hook.result.current.login.dispatch({ type: 'back' });
      });
      expect(hook.result.current.auth.loginState).toEqual({ step: 'entry' });
      expect(hook.result.current.login.isLoading).toBe(false);

      let finishNext!: (result: DesktopLoginActionResult) => void;
      mocks.service.dispatchLoginAction.mockReturnValueOnce(
        new Promise((resolve) => {
          finishNext = resolve;
        }),
      );
      let nextAction!: Promise<boolean>;
      act(() => {
        nextAction = hook.result.current.login.dispatch({ type: 'reset' });
      });
      await act(async () => {
        finishOld({
          success: false,
          code: 'REQUEST_TIMEOUT',
          state: { step: 'error', code: 'REQUEST_TIMEOUT', recoverTo: 'identifier' },
        });
        await oldAction;
      });
      expect(hook.result.current.auth.loginState).toEqual({ step: 'entry' });
      expect(hook.result.current.login.errorCode).toBeNull();
      expect(hook.result.current.login.isLoading).toBe(true);
      await act(async () => {
        finishNext({ success: true, state: { step: 'entry' } });
        await nextAction;
      });
      expect(hook.result.current.login.isLoading).toBe(false);
    },
  );

  it('does not reopen add-account login after it was closed', async () => {
    mocks.service.initialize.mockResolvedValue({ isAuthenticated: false, isCanary: false });
    const hook = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(hook.result.current.isInitializing).toBe(false));
    let finish!: (result: DesktopLoginActionResult) => void;
    mocks.service.beginAddAccount.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    let begin!: Promise<DesktopLoginActionResult>;
    act(() => {
      begin = hook.result.current.beginAddAccount();
    });
    await act(async () => {
      await hook.result.current.cancelAddAccount();
    });
    await act(async () => {
      finish({
        success: false,
        code: 'REQUEST_TIMEOUT',
        state: { step: 'error', code: 'REQUEST_TIMEOUT', recoverTo: 'identifier' },
      });
      await begin;
    });
    expect(hook.result.current.loginState).toBeNull();
  });

  it('preserves a usable form when skipping fails and ignores a superseded skip failure', async () => {
    mocks.service.initialize.mockResolvedValue({ isAuthenticated: false, isCanary: false });
    const hook = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(hook.result.current.isInitializing).toBe(false));
    const form = { step: 'verification-code', kind: 'email', identifier: 'test@example.invalid' } as const;
    mocks.service.dispatchLoginAction.mockResolvedValueOnce({ success: true, state: form });
    await act(async () => { await hook.result.current.dispatchLoginAction({ type: 'reset' }); });
    mocks.service.enterLocalMode.mockRejectedValueOnce(new Error('skip failed'));
    await act(async () => {
      await expect(hook.result.current.enterLocalMode!()).rejects.toThrow('skip failed');
    });
    expect(hook.result.current.loginState).toEqual(form);

    let failSkip!: (error: Error) => void;
    mocks.service.enterLocalMode.mockReturnValueOnce(new Promise((_, reject) => { failSkip = reject; }));
    let skip!: Promise<void>;
    act(() => { skip = hook.result.current.enterLocalMode!(); });
    await act(async () => { await hook.result.current.cancelAddAccount(); });
    await act(async () => {
      failSkip(new Error('old skip failed'));
      await expect(skip).rejects.toThrow('old skip failed');
    });
    expect(hook.result.current.loginState).toBeNull();
  });
});

describe('AuthContext initialize .catch 归一未登录', () => {
  it.each(['load', 'add-account', 'dispatch'] as const)(
    'keeps Retry-After with the %s result through retries, success, rejection and cancellation',
    async (entry) => {
      mocks.service.initialize.mockResolvedValue({ isAuthenticated: false, isCanary: false });
      const failure: DesktopLoginActionResult = {
        success: false,
        code: 'RATE_LIMITED',
        retryAt: 1_800_000_000_000,
        state: { step: 'error', code: 'RATE_LIMITED', recoverTo: 'identifier' },
      };
      const result = renderHook(
        () => ({
          auth: useAuth(),
          login: useLogin({ autoLoad: false }),
        }),
        { wrapper: AuthProvider },
      );
      await waitFor(() => expect(result.result.current.auth.isInitializing).toBe(false));
      const invoke = () =>
        entry === 'load'
          ? result.result.current.auth.loadLoginState()
          : entry === 'add-account'
            ? result.result.current.auth.beginAddAccount()
            : result.result.current.login.dispatch({ type: 'reset' });
      const service =
        entry === 'load'
          ? mocks.service.getLoginState
          : entry === 'add-account'
            ? mocks.service.beginAddAccount
            : mocks.service.dispatchLoginAction;
      service.mockResolvedValue(failure);
      await act(async () => {
        await invoke();
      });
      expect(result.result.current.login.retryAt).toBe(failure.retryAt);
      mocks.service.getLoginState.mockResolvedValue({
        success: true,
        state: { ...failure.state!, retryAt: failure.retryAt },
      });
      await act(async () => {
        await result.result.current.auth.loadLoginState();
      });
      expect(result.result.current.login.retryAt).toBe(failure.retryAt);
      service.mockResolvedValue({ ...failure, retryAt: undefined });
      await act(async () => {
        await invoke();
      });
      expect(result.result.current.login.retryAt).toBeUndefined();
      service.mockResolvedValue(failure);
      await act(async () => {
        await invoke();
      });
      mocks.service.dispatchLoginAction.mockResolvedValue({
        success: false,
        code: 'CREDENTIAL_STORE_UNAVAILABLE',
        state: { step: 'error', code: 'CREDENTIAL_STORE_UNAVAILABLE', recoverTo: 'identifier' },
      });
      await act(async () => {
        await result.result.current.login.dispatch({ type: 'reset' });
      });
      expect(result.result.current.login.retryAt).toBeUndefined();
      service.mockResolvedValue(failure);
      await act(async () => {
        await invoke();
      });
      mocks.service.dispatchLoginAction.mockResolvedValue({
        success: true,
        state: { step: 'browser-redirect', label: 'Example SSO' },
      });
      await act(async () => {
        await result.result.current.login.dispatch({ type: 'reset' });
      });
      expect(result.result.current.login.retryAt).toBeUndefined();
      service.mockResolvedValue(failure);
      await act(async () => {
        await invoke();
      });
      mocks.service.dispatchLoginAction.mockRejectedValueOnce(new Error('IPC unavailable'));
      await act(async () => {
        await result.result.current.login.dispatch({ type: 'reset' });
      });
      expect(result.result.current.login.retryAt).toBeUndefined();
      service.mockResolvedValue(failure);
      await act(async () => {
        await invoke();
      });
      await act(async () => {
        await result.result.current.auth.cancelAddAccount();
      });
      expect(result.result.current.auth.loginState).toBeNull();
      expect(result.result.current.login.retryAt).toBeUndefined();
    },
  );

  it('service.initialize 真实 reject → 无 unhandled rejection,统一 logger 记录,落 unauthenticated snapshot', async () => {
    const boom = new Error('main auth channel exploded');
    mocks.service.initialize.mockRejectedValue(boom);

    render(
      <AuthProvider>
        <AuthProbe />
      </AuthProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByTestId('auth-probe').textContent).toBe(
      'init=false;authed=false;user=null;login=null',
    );
    expect(mocks.logError).toHaveBeenCalled();
    expect(mocks.logError.mock.calls[0].some((arg) => arg === boom)).toBe(true);
    expect(mocks.unhandled).toEqual([]);
  });

  it('initialize resolve 正常路径不受影响(catch 不吞正常快照)', async () => {
    mocks.service.initialize.mockResolvedValue({
      isAuthenticated: true,
      isCanary: false,
      deviceId: 'd1',
      user: { id: 'u1', name: 'Tester' },
    });
    render(
      <AuthProvider>
        <AuthProbe />
      </AuthProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('auth-probe').textContent).toBe(
      'init=false;authed=true;user=u1;login=null',
    );
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it('discards preparedAdd across an owner change instead of reusing the prior owner result', async () => {
    let emitAuthState: ((state: AuthState) => void) | null = null;
    mocks.service.onAuthStateChange.mockImplementation((listener) => {
      emitAuthState = listener;
      return () => { emitAuthState = null; };
    });
    mocks.service.initialize.mockResolvedValue({
      isAuthenticated: true,
      mode: 'cloud',
      canEnterApp: true,
      dataOwnerId: 'owner-a',
      ownerGeneration: 1,
      user: { id: 'owner-a', name: 'A' },
    });
    const staleResult: DesktopLoginActionResult = { success: true, state: { step: 'entry' } };
    const freshResult: DesktopLoginActionResult = { success: true, state: { step: 'browser-redirect', label: 'SSO' } };
    mocks.service.beginAddAccount
      .mockResolvedValueOnce(staleResult)
      .mockResolvedValueOnce(freshResult);

    const hook = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(hook.result.current.isInitializing).toBe(false));
    await act(async () => {
      await hook.result.current.prepareAddAccount({ sharedExecutionConfirmed: true, sharedExecutionReceipt: 'ticket-a' });
    });
    await act(async () => {
      emitAuthState?.({
        isAuthenticated: true,
        isCanary: false,
        deviceId: 'd1',
        mode: 'cloud',
        canEnterApp: true,
        dataOwnerId: 'owner-b',
        ownerGeneration: 2,
        hasAccountDeletionReceipt: false,
        accountDeletionRestored: false,
        credentialStoreUnavailable: false,
        user: { id: 'owner-b', name: 'B' } as AuthState['user'],
      });
    });
    let begun: DesktopLoginActionResult | undefined;
    await act(async () => {
      begun = await hook.result.current.beginAddAccount();
    });
    expect(begun).toEqual(freshResult);
    expect(mocks.service.beginAddAccount).toHaveBeenCalledTimes(2);
    expect(mocks.service.beginAddAccount).toHaveBeenLastCalledWith();
  });
});
