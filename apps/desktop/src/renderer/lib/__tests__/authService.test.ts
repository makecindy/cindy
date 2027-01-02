import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthService, getDataOwnerAuthMode, type AuthState } from '../authService';

const route = vi.hoisted(() => ({ navigate: vi.fn(), error: vi.fn(), exitLocalMode: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: route.error } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => route.navigate }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ mode: 'local', exitLocalMode: route.exitLocalMode }) }));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn() }),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => new Map() },
}));

const signedOut: AuthState = {
  user: null,
  mode: 'signed-out',
  dataOwnerId: null,
  ownerGeneration: 0,
  ownerBoundaryPending: false,
  canEnterApp: false,
  isAuthenticated: false,
  isCanary: false,
  deviceId: 'device',
  hasAccountDeletionReceipt: false,
  accountDeletionRestored: false,
  credentialStoreUnavailable: false,
  recoveringSession: false,
};
const local: AuthState = {
  ...signedOut,
  mode: 'local',
  dataOwnerId: 'local',
  ownerGeneration: 1,
  canEnterApp: true,
};

let push: (state: AuthState) => void;
let resolve: (state: AuthState) => void;
let reject: (error: Error) => void;
let initialize: ReturnType<typeof vi.fn>;
let unsubscribe: ReturnType<typeof vi.fn>;

beforeEach(() => {
  initialize = vi.fn(() => new Promise<AuthState>((done, fail) => {
    resolve = done;
    reject = fail;
  }));
  unsubscribe = vi.fn();
  vi.stubGlobal('window', {
    electronAPI: {
      authInitialize: initialize,
      onAuthStateChange: vi.fn((listener) => {
        push = listener;
        return unsubscribe;
      }),
    },
  });
});

afterEach(() => {
  createAuthService().dispose();
  vi.unstubAllGlobals();
});

describe('renderer auth service', () => {
  it('only exposes the mode of a matching, settled owner without booting authentication', () => {
    const owner = { dataOwnerId: 'local', generation: 1 };
    expect(getDataOwnerAuthMode(owner)).toBeUndefined();
    expect(window.electronAPI.onAuthStateChange).not.toHaveBeenCalled();
    createAuthService();
    push(local);
    expect(getDataOwnerAuthMode(owner)).toBe('local');
    expect(getDataOwnerAuthMode({ ...owner, generation: 2 })).toBeUndefined();
    expect(getDataOwnerAuthMode({ ...owner, dataOwnerId: 'other' })).toBeUndefined();
    push({ ...local, ownerBoundaryPending: true });
    expect(getDataOwnerAuthMode(owner)).toBeUndefined();
    expect(initialize).not.toHaveBeenCalled();
  });

  it('shares one initialization and replays the accepted snapshot to late observers', async () => {
    const service = createAuthService();
    const first = service.initialize();
    const second = createAuthService().initialize();
    expect(initialize).toHaveBeenCalledTimes(1);
    resolve(local);
    await expect(first).resolves.toEqual(local);
    await expect(second).resolves.toEqual(local);
    const listener = vi.fn();
    service.onAuthStateChange(listener);
    expect(listener).toHaveBeenCalledWith(local, 'snapshot');
    expect(service.getSnapshot()).toEqual(local);
    await expect(service.initialize()).resolves.toEqual(local);
    expect(initialize).toHaveBeenCalledTimes(1);
  });

  it.each(['resolve', 'reject'] as const)('keeps a newer push when an older initialize %ss', async (completion) => {
    const service = createAuthService();
    const pending = service.initialize();
    const listener = vi.fn();
    service.onAuthStateChange(listener);
    push(local);
    if (completion === 'resolve') resolve(signedOut);
    else reject(new Error('old request failed'));
    await expect(pending).resolves.toEqual(local);
    expect(service.getSnapshot()).toEqual(local);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('preserves a pending boundary until a subsequent stable push', async () => {
    const service = createAuthService();
    const pending = service.initialize();
    resolve({ ...signedOut, ownerBoundaryPending: true });
    expect((await pending).ownerBoundaryPending).toBe(true);
    const listener = vi.fn();
    service.onAuthStateChange(listener);
    expect(listener.mock.lastCall?.[0].ownerBoundaryPending).toBe(true);
    push(local);
    expect(service.getSnapshot()).toEqual(local);
  });

  it.each(['local', 'signed-out'] as const)('accepts a newer committed %s generation after a pending push', async (mode) => {
    const service = createAuthService();
    const pending = service.initialize();
    const listener = vi.fn();
    service.onAuthStateChange(listener);
    push({ ...signedOut, ownerBoundaryPending: true });
    const committed = mode === 'local' ? local : { ...signedOut, ownerGeneration: 1 };
    resolve(committed);
    await expect(pending).resolves.toEqual(committed);
    expect(service.getSnapshot()).toEqual(committed);
    expect(listener).toHaveBeenLastCalledWith(committed, 'initialize');
  });

  it('does not replace a newer pending transition with a reply from its outgoing generation', async () => {
    const service = createAuthService();
    const pending = service.initialize();
    const boundary = { ...signedOut, ownerGeneration: local.ownerGeneration, ownerBoundaryPending: true };
    push(boundary);
    resolve(local);
    await expect(pending).resolves.toEqual(boundary);
    expect(service.getSnapshot()).toEqual(boundary);
  });

  it('only removes the departing observer; renderer disposal releases IPC and the cache', () => {
    const service = createAuthService();
    const first = vi.fn();
    const second = vi.fn();
    const stop = service.onAuthStateChange(first);
    service.onAuthStateChange(second);
    stop();
    push(local);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(local, 'push');
    expect(unsubscribe).not.toHaveBeenCalled();
    service.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(createAuthService().getSnapshot()).toBeNull();
  });

  it('keeps the Host start-failure reason, and only that, across normalization', async () => {
    const service = createAuthService();
    const listener = vi.fn();
    service.onAuthStateChange(listener);
    push({ ...signedOut, hostUnavailable: { reason: 'HOST_DATABASE_LOCKED' } });
    push({ ...signedOut, hostUnavailable: { reason: 'HOST_SIGN_IN_UNREADABLE', hasMultipleAccounts: true } });
    push({ ...signedOut, hostUnavailable: { reason: 'HOST_SOME_FUTURE_CODE' } } as unknown as AuthState);
    push(signedOut);
    expect(listener.mock.calls.map(([state]) => state.hostUnavailable)).toEqual([
      { reason: 'HOST_DATABASE_LOCKED' },
      { reason: 'HOST_SIGN_IN_UNREADABLE', hasMultipleAccounts: true },
      { reason: 'HOST_START_FAILED' },
      undefined,
    ]);
    expect(listener.mock.calls[3][0]).toStrictEqual(signedOut);
  });

  it('preserves recoveringSession across normalization', () => {
    const service = createAuthService();
    const listener = vi.fn();
    service.onAuthStateChange(listener);
    push({ ...signedOut, recoveringSession: true });
    push(signedOut);
    expect(listener.mock.calls.map(([state]) => state.recoveringSession)).toEqual([true, false]);
  });

  it('propagates a real initialization failure without inventing an auth snapshot', async () => {
    const service = createAuthService();
    const pending = service.initialize();
    reject(new Error('unavailable'));
    await expect(pending).rejects.toThrow('unavailable');
    expect(service.getSnapshot()).toBeNull();
  });
});

it('keeps the local page on a refused exit and navigates with returnTo only after the retry succeeds', async () => {
  const { useSignInToCindy } = await import('../../hooks/useSignInToCindy');
  const service = createAuthService();
  const exit = vi.fn().mockRejectedValueOnce(Error('Window retired')).mockRejectedValueOnce(Error('Exit refused')).mockResolvedValueOnce(signedOut);
  Object.assign(window.electronAPI, { authExitLocal: exit });
  route.exitLocalMode.mockImplementation(() => service.exitLocalMode());
  let click!: () => Promise<unknown>;
  function SignIn() { click = useSignInToCindy('/plugins'); return null; }
  renderToStaticMarkup(createElement(SignIn));
  await expect(click()).rejects.toThrow('Window retired');
  const notified = new Promise<void>(resolve => { route.error.mockImplementationOnce(resolve); });
  void click();
  await notified;
  expect(route.error.mock.calls).toEqual([['login.errors.AUTH_REQUEST_FAILED'], ['login.errors.AUTH_REQUEST_FAILED']]);
  expect(route.navigate).not.toHaveBeenCalled();
  await click();
  expect(route.navigate.mock.calls).toEqual([['/login', { state: { returnTo: '/plugins' } }]]);
});
