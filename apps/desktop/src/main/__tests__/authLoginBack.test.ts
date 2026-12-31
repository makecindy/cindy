import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import { AuthApiError, reduceAuthFlow, type ProviderConfig } from '@cindy/auth-client';
import { describe, expect, it, vi } from 'vitest';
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
  const cancelActive = vi.fn();
  const logout = vi.fn();
  const deps = {
    assertNotClientModeLocalAuthWrite: () => {},
    bindLoginLeave,
    AuthApiError,
    reduceAuthFlow,
    parseDesktopLoginAction,
    loginPreparingErrorState,
    getInstanceConfig: () => null,
    createAuthClient: () => ({ getProviders, logout }),
    awaitLoginProvidersWithPreparingGate: (promise: Promise<ProviderConfig>) => promise,
    browserAuthorizationSlot: { cancelActive },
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
    ${functionSource('async function completeLogin(', 'async function acceptLoginOutcome(')}
    ${functionSource('function checkExplicitLoginImpact(', 'const sealedLoginFlowCommitDepths')}
    ${functionSource('export function cancelAddAccountLogin(', 'export function getCurrentDataOwnerId(').replace('export function', 'function')}
    ${functionSource('async function runLoginAction(', 'export async function refresh(')}
    return {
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
    logout,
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
  expect(main.logout.mock.calls).toEqual([['issued']]);
});
