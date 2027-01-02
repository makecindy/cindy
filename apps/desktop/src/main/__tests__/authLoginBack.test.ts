import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import { AuthApiError, reduceAuthFlow, type ProviderConfig } from '@cindy/auth-client';
import { describe, expect, it, vi } from 'vitest';
import { createAuthBrowserAuthorizationSlot, raceAuthBrowserCancellation } from '../authLoopbackCallback';
import { bindLoginLeave, createAccountLeaveGuard } from '../device-link/accountLeaveCore';
import { loginPreparingErrorState, parseDesktopLoginAction } from '../../shared/authIpc';

const source = readFileSync(new URL('../authManager.ts', import.meta.url), 'utf8');
const instanceHostSource = readFileSync(new URL('../instance-runtime/host.ts', import.meta.url), 'utf8');
const identityGuardSource = instanceHostSource.slice(
  instanceHostSource.indexOf('export function assertInstanceAuthMutationAllowed('),
  instanceHostSource.indexOf('export function instanceLoginRequired('),
).replace('export function', 'function');
function functionSource(start: string, end: string): string {
  const offset = source.indexOf(start);
  return source
    .slice(offset, source.indexOf(end, offset))
    .replaceAll('export async function', 'async function');
}

const providers: ProviderConfig = {
  region: 'global',
  attribution: 'email',
  email: true,
  phone: false,
  social: ['google'],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function setup({ cached = false, sealed = false, credentialStoreUnavailable = false } = {}) {
  const getProviders = vi.fn<() => Promise<ProviderConfig>>();
  const slot = createAuthBrowserAuthorizationSlot();
  const cancelActive = vi.fn(slot.cancelActive);
  const exchangeAuthorizationCode = vi.fn();
  const logout = vi.fn();
  const verifyCode = vi.fn();
  const deps = {
    assertNotClientModeLocalAuthWrite: () => {},
    parseDesktopAccountKey: (key: string) => key,
    isPassiveSharedUserDataInstance: () => false,
    accountVaultKey: (_realm: string, id: string) => id,
    readAuthAccountVault: () => ({ resources: { B: { realm: 'global', metadata: {} } } }),
    savedAccountSummaries: () => [{ accountKey: 'B' }],
    isLoggedOutVaultAccount: () => false,
    isRetryableSavedAccountSwitchError: () => false,
    isUnavailableSavedAccountError: () => false,
    loadClientEndpointsForRealm: async () => {},
    refreshSavedResourceSession: async () => { throw new Error('SAVED_REFRESH_STARTED'); },
    authServerUrl: () => 'https://auth.example.invalid',
    authStateEpoch: 1,
    currentUser: { id: 'D' },
    bindLoginLeave,
    AuthApiError,
    reduceAuthFlow,
    parseDesktopLoginAction,
    loginPreparingErrorState,
    getInstanceConfig: () => null,
    createAuthClient: () => ({ getProviders, logout, verifyCode, exchangeAuthorizationCode }),
    generatePKCE: () => ({ codeVerifier: 'v', codeChallenge: 'c' }),
    openSystemBrowserAuthorization: async () => ({ code: 'callback' }),
    raceAuthBrowserCancellation,
    probeCredentialEncryptionBackend: () => ({ ok: true }),
    mapLoginProvidersLoadFailure: () => ({ success: false, code: 'AUTH_SERVICE_UNAVAILABLE', state: null }),
    awaitLoginProvidersWithPreparingGate: (promise: Promise<ProviderConfig>) => promise,
    browserAuthorizationSlot: { ...slot, cancelActive },
    isLoginFlowCommitSealed: () => sealed,
    isOwnerChangeShellPending: () => false,
    hostNotStartedInClientMode: () => false,
    stopColdStartRecovery: () => {},
    localSessionBlock: undefined,
    coldStartAuthInFlight: null,
    readPersistedAuthSession: () => null,
    hasPotentiallyPersistedAuthCredentials: () => false,
    notifyRenderer: () => {},
    credentialStoreUnavailable,
    log: { warn: vi.fn() },
    cachedProviders: cached ? providers : null,
  };
  const compiled = transpileModule(
    `
    let loginLeave, loginPreviewRevision = 0;
    let loginFlowEpoch = 1, loginFlowState = { step: 'error', code: 'REQUEST_TIMEOUT', recoverTo: 'identifier' };
    let providerConfig = cachedProviders, sessionInvalidationPromise = null;
    let loginActionPromise = null, loginActionPromiseEpoch = null, accessToken = null;
    let authRefreshOverride = null;
    const session = null;
    ${identityGuardSource}
    const AUTH_REGION = 'global', activeAuthRealm = 'global';
    const credentialStoreHealth = { unavailable: credentialStoreUnavailable };
    let handledLoginEmail = null, pendingPersonalLogin = null, discoveredMethods = [];
    let pendingAccountToken = null, pendingAccountRefreshToken = null, pendingAccountMemberships = [];
    let pendingSignupTicket = null;
    let pendingLoginTicket = 'old-ticket', pendingBindTicket = null, pendingSsoVerificationTicket = null;
    let pendingAuthRealm = null, pendingAccountDeletionRestored = false;
    ${functionSource('export function loginEpoch()', 'let sharedExecution:').replaceAll('export function', 'function')}
    ${functionSource('function resetLoginFlowState()', 'function sealLoginFlowCommit(')}
    ${functionSource('async function loadLoginProviders(', 'async function discoverOrganizationRealm(')}
    ${functionSource('export async function getLoginState()', 'async function completeLogin(')}
    ${functionSource('async function completeLogin(', 'async function finishFreshLogin(')}
    ${functionSource('function checkExplicitLoginImpact(', 'const sealedLoginFlowCommitDepths')}
    ${functionSource('export async function switchSavedAccount(', 'export function cancelAddAccountLogin(')}
    ${functionSource('export async function logout()', 'export function handleResume(')}
    ${functionSource('export function cancelAddAccountLogin(', 'export function getCurrentDataOwnerId(').replace('export function', 'function')}
    ${functionSource('async function runLoginAction(', 'export async function refresh(')}
    return {
      begin: beginAddAccountLogin,
      code: () => { loginFlowState = { step: 'code', identifier: 'a@example.invalid' }; },
      switchSavedAccount,
      logout,
      cancel: cancelAddAccountLogin,
      refuse: (token) => {
        accessToken = 'active';
        return completeLogin({ status: 'ok', accessToken: token }, loginFlowEpoch, { recoverInvalidForExplicitLogin: true });
      },
      dispatch: dispatchLoginAction,
      read: readLoginForDocument,
      accepts: acceptsLoginDocument,
      bind: check => { loginLeave = bindLoginLeave(loginFlowEpoch, check); },
      reset: () => { loginFlowEpoch++; resetLoginFlowState(); },
      snapshot: () => ({ state: loginFlowState, ticket: pendingLoginTicket, epoch: loginFlowEpoch }),
    };
  `,
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText;
  return {
    exchangeAuthorizationCode,
    revoke: logout,
    verifyCode,
    ...new Function(...Object.keys(deps), compiled)(...Object.values(deps)),
    getProviders,
    cancelActive,
  };
}

describe('login Back without an auth-server round trip', () => {
  it.each([false, true])(
    'preserves credential recovery and private progress (cached=%s)',
    async (cached) => {
      const main = setup({ cached, credentialStoreUnavailable: true });
      expect(await main.dispatch({ type: 'back' })).toEqual({
        success: false,
        code: 'CREDENTIAL_STORE_UNAVAILABLE',
        state: { step: 'error', code: 'CREDENTIAL_STORE_UNAVAILABLE', recoverTo: 'identifier' },
      });
      expect(main.snapshot().ticket).toBe('old-ticket');
      expect(main.snapshot().epoch).toBe(1);
      expect(main.cancelActive).not.toHaveBeenCalled();
      expect(main.getProviders).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'returns locally and clears private progress (cached=%s)',
    async (cached) => {
      const main = setup({ cached });
      const result = await main.dispatch({ type: 'back' });
      expect(result).toEqual({
        success: true,
        state: cached ? { step: 'identifier', providers } : { step: 'entry' },
      });
      expect(main.getProviders).not.toHaveBeenCalled();
      expect(main.snapshot().ticket).toBeNull();
      expect(main.snapshot().epoch).toBe(2);
      expect(main.cancelActive).toHaveBeenCalledOnce();
    },
  );

  it.each(['resolve', 'reject'] as const)(
    'abandons a retry and ignores its late %s',
    async (settle) => {
      const main = setup();
      const old = deferred<ProviderConfig>();
      main.getProviders.mockReturnValueOnce(old.promise);
      const retry = main.dispatch({ type: 'reset' });
      expect(await main.dispatch({ type: 'back' })).toEqual({
        success: true,
        state: { step: 'entry' },
      });
      const next = deferred<ProviderConfig>();
      main.getProviders.mockReturnValueOnce(next.promise);
      const nextRetry = main.dispatch({ type: 'reset' });
      if (settle === 'resolve') old.resolve(providers);
      else old.reject(new AuthApiError('REQUEST_TIMEOUT', 0, 'timeout'));
      expect(await retry).toMatchObject({ success: false, code: 'AUTH_FLOW_SUPERSEDED' });
      expect(main.snapshot().state).toBeNull();
      expect(await main.dispatch({ type: 'reset' })).toMatchObject({ code: 'LOGIN_BUSY' });
      next.resolve(providers);
      expect(await nextRetry).toEqual({ success: true, state: { step: 'identifier', providers } });
      expect(main.getProviders).toHaveBeenCalledTimes(2);
    },
  );

  it('does not interrupt an accepted credential commit', async () => {
    const main = setup({ sealed: true });
    expect(await main.dispatch({ type: 'back' })).toMatchObject({
      success: false,
      code: 'LOGIN_BUSY',
    });
    expect(main.snapshot().epoch).toBe(1);
    expect(main.cancelActive).not.toHaveBeenCalled();
  });
});

it('binds embedded login actions, state reads and cancellation admission to the confirming document', async () => {
  const main = setup({ cached: true });
  const doc = new AbortController();
  const other = new AbortController().signal;
  let owner = 'D:1';
  const guard = createAccountLeaveGuard(() => owner, () => true);
  const bind = () => {
    const preview = guard.preview({ leaveAction: 'add-account' }, doc.signal);
    main.bind(guard.start('add-account', { sharedExecutionConfirmed: true,
      sharedExecutionReceipt: preview.sharedExecutionReceipt }, doc.signal));
  };
  bind();
  const stale = { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
  for (const source of [other, undefined]) {
    expect(main.accepts(source)).toBe(false);
    expect(await main.dispatch({ type: 'back' }, source)).toEqual(stale);
    expect(await main.read(source)).toEqual(stale);
  }
  expect(main.cancelActive).not.toHaveBeenCalled();
  expect(main.accepts(doc.signal)).toBe(true);
  expect((await main.read(doc.signal)).success).toBe(true);
  const bootstrap = readFileSync(new URL('../bootstrap-electron.ts', import.meta.url), 'utf8');
  const start = bootstrap.indexOf("ipcMain.handle('auth:accounts:cancel-add'");
  const cancel = new Function('authManager', 'embeddedDocument', 'assertTrustedAppRendererEvent', 'throwIpcError', 'accountLeave',
    'let handler; const ipcMain = { handle: (_, fn) => { handler = fn; } };' +
    bootstrap.slice(start, bootstrap.indexOf('\n  });', start) + 6) + ';return handler;');
  const clear = vi.fn();
  const invoke = cancel({ acceptsLoginDocument: main.accepts, cancelAddAccountLogin: main.cancel },
    (source?: AbortSignal) => source, () => {}, (code: string) => { throw new Error(code); }, { cancelAdd: clear });
  for (const sender of [other, undefined]) expect(() => invoke({ sender })).toThrow(/AUTH_FLOW_SUPERSEDED/);
  expect(clear).not.toHaveBeenCalled();
  expect(main.cancelActive).not.toHaveBeenCalled();
  invoke({ sender: doc.signal });
  expect(clear).toHaveBeenCalledTimes(1);
  expect(main.cancelActive).toHaveBeenCalledTimes(1);
  bind();
  main.getProviders.mockResolvedValue(providers);
  const read = main.read(doc.signal);
  main.reset();
  expect(await read).toEqual(stale);
  bind();
  owner = 'D:3';
  expect(await main.dispatch({ type: 'back' }, doc.signal)).toEqual(stale);
  bind();
  doc.abort();
  expect(main.accepts(other)).toBe(false);
  expect(main.accepts(doc.signal)).toBe(false);
  expect(() => invoke({ sender: other })).toThrow(/AUTH_FLOW_SUPERSEDED/);
  expect(() => invoke({ sender: doc.signal })).toThrow(/AUTH_FLOW_SUPERSEDED/);
  expect(clear).toHaveBeenCalledTimes(1);
  main.cancel();
  expect(main.cancelActive).toHaveBeenCalledTimes(2);
  expect(main.accepts(undefined)).toBe(true);
});

it('ends only the newly issued session when the final shared execution check refuses login', async () => {
  const main = setup();
  for (const token of ['issued', 'active']) {
    main.bind(() => { throw Object.assign(new Error('busy'), { code: 'RUNNING_TURNS_CONFIRMATION_REQUIRED' }); });
    await expect(main.refuse(token)).rejects.toMatchObject({ code: 'RUNNING_TURNS_CONFIRMATION_REQUIRED' });
  }
  expect(main.revoke.mock.calls).toEqual([['issued']]);
});

it.each(['expired', 'reloaded'])('retires an %s add flow before saved-account switch and logout', async reason => {
  vi.useFakeTimers();
  try {
    for (const operation of ['logout', 'switchSavedAccount']) {
      const main = setup({ cached: true });
      const doc = new AbortController();
      main.bind(Object.assign(() => {}, { source: doc.signal }));
      if (reason === 'expired') vi.advanceTimersByTime(300_001);
      else doc.abort();
      expect(main.accepts(doc.signal)).toBe(false);
      await expect(main[operation]('B')).rejects.toThrow('SAVED_REFRESH_STARTED');
      expect(main.snapshot()).toEqual({ state: null, ticket: null, epoch: 2 });
    }
  } finally { vi.useRealTimers(); }
});

it('keeps stale login state private when a refused session is retired after reload', async () => {
  const main = setup({ cached: true });
  const doc = new AbortController();
  main.bind(Object.assign(() => {}, { source: doc.signal }));
  const reply = deferred<unknown>();
  main.verifyCode.mockReturnValueOnce(reply.promise);
  main.code();
  const pending = main.dispatch({ type: 'verify-code', kind: 'email', identifier: 'a@example.invalid', code: '123456' }, doc.signal);
  expect(main.verifyCode).toHaveBeenCalledTimes(1);
  doc.abort();
  reply.resolve({ status: 'ok', accessToken: 'issued' });
  await expect(pending).resolves.toEqual({ success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null });
  expect(main.revoke.mock.calls).toEqual([['issued']]);
  expect(await main.read(new AbortController().signal)).toEqual({ success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null });
  expect(main.snapshot().state).toBeNull();
});

it('allows a fresh unconfirmed begin after a failed confirmed provider load', async () => {
  const main = setup();
  const doc = new AbortController();
  main.getProviders.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(providers);
  expect((await main.begin(Object.assign(() => {}, { source: doc.signal }))).success).toBe(false);
  expect((await main.begin()).success).toBe(true);
});

it.each([false, true])('discards old provider completion after reset, failure=%s', async failed => {
  const main = setup();
  const doc = new AbortController();
  const slow = deferred<ProviderConfig>();
  main.getProviders.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(providers);
  const old = main.begin(Object.assign(() => {}, { source: doc.signal }));
  expect((await main.dispatch({ type: 'reset' }, doc.signal)).success).toBe(true);
  main.code();
  if (failed) slow.reject(new Error('unavailable'));
  else slow.resolve(providers);
  expect(await old).toEqual({ success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null });
  expect(main.snapshot().state.step).toBe('code');
  expect(main.accepts(undefined)).toBe(false);
});

it.each(['cancel', 'reopen'])('revokes a late successful browser exchange after confirmed add %s', async operation => {
  const main = setup({ cached: true });
  const doc = new AbortController();
  main.bind(Object.assign(() => {}, { source: doc.signal }));
  const started = deferred<void>();
  const reply = deferred<unknown>();
  main.exchangeAuthorizationCode.mockImplementationOnce(() => { started.resolve(); return reply.promise; });
  const pending = main.dispatch({ type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' }, doc.signal);
  await started.promise;
  if (operation === 'cancel') main.cancel();
  else {
    main.getProviders.mockResolvedValueOnce(providers);
    await main.begin(Object.assign(() => {}, { source: doc.signal }));
    main.code();
  }
  expect(await pending).toEqual({ success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null });
  const current = main.snapshot();
  reply.resolve({ status: 'ok', accessToken: 'late' });
  await reply.promise;
  expect(main.revoke.mock.calls).toEqual([['late']]);
  expect(main.snapshot()).toEqual(current);
});

it('returns to identifier providers on cancel-browser in add-account flow and revokes late exchange', async () => {
  const main = setup({ cached: true });
  const doc = new AbortController();
  main.bind(Object.assign(() => {}, { source: doc.signal }));
  const started = deferred<void>();
  const reply = deferred<unknown>();
  main.exchangeAuthorizationCode.mockImplementationOnce(() => { started.resolve(); return reply.promise; });
  const pending = main.dispatch({ type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' }, doc.signal);
  await started.promise;
  expect(await main.dispatch({ type: 'cancel-browser' }, doc.signal)).toMatchObject({
    success: true,
    state: { step: 'identifier', providers },
  });
  expect(await pending).toEqual({ success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null });
  reply.resolve({ status: 'ok', accessToken: 'late-cancel' });
  await reply.promise;
  expect(main.revoke.mock.calls).toEqual([['late-cancel']]);
  expect(main.accepts(undefined)).toBe(true);
});
