import { chooseAvatarFile } from '../profileEdit';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthRefreshBackoff } from '../authRefreshBackoff';
import {
  accountVaultKey,
  AuthApiError,
  parseAuthSessionRecord,
  passportVaultKey,
  retryAfterDeadline,
  serializeAuthSessionRecord,
} from '@cindy/auth-client';
import { cloudGuestFailureReason } from '@cindy/auth-client/linux-cloud';
import {
  isDefinitiveRefreshFailure,
  isForeignDeviceRefreshFailure,
  runRefreshWithReplacementRetry,
  resolveSessionExpiredReason,
} from '../authRefreshFailure';
import {
  applyRefreshedCredentialsToVault,
  AUTH_ACCOUNT_VAULT_VERSION,
  writeResourceSessionToVault,
} from '../authRefreshCommit';
import { loggedOutAccountKeySet } from '../authAccountLogoutPolicy';
import { reconcileSavedAccountMetadata } from '../authAccountMetadata';
import { isDefinitiveRefreshError } from '../authRefreshError';
import { scheduleUnrefTimeout } from '../utils/scheduleDeadline';
import {
  awaitWithStartupTimeout,
  resolveColdStartTimeoutRecovery,
  ColdStartAuthFallbackRegistry,
  commitColdStartRefreshIfCurrent,
} from '../authStartupGate';
import { loginPreparingErrorState, parseDesktopAccountKey, parseDesktopLoginAction } from '../../shared/authIpc';
import { HOST_NOT_STARTED, readHostUnavailableReason } from '../../shared/hostStartFailure';
import { createIpcError } from '../../shared/ipc-errors';
import { accessTokenRefreshDelayMs } from '../authTokenClaims';
import {
  AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
  AUTH_ACCOUNT_VAULT_KEY,
  AUTH_SESSION_KEY,
} from '../authCredentialKeys';
import {
  isUndecryptableCredentialError,
  UndecryptableCredentialError,
} from '../authSafeStorageHealth';

const source = ts.createSourceFile(
  'authManager.ts',
  readFileSync(new URL('../authManager.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);
const names = new Set([
  'assertNotClientModeLocalAuthWrite',
  'snapshotAuthState',
  'snapshotLoggedOutAuthState',
  'apiFetch',
  'clearAuth',
  'recoverAccountFreeOwnerAtStartup',
  'withAccountFreeOwnerCommit',
  'finishColdStartSignedOut',
  'recoverActiveResourceSession',
  'readStoredRefreshTokenCandidates',
  'refreshPassportSessionSingleFlight',
  'replacePassportSessionIfCurrent',
  'assertPassportReplacementStored',
  'removePassportSessionIfCurrent',
  'writePassportSessionToVault',
  'isStoredAccountMetadata',
  'metadataFromMembership',
  'commitDesktopRefreshCredentials',
  'initialize',
  'receiveHostAuthState',
  'getCurrentUserId',
  'getDeviceId',
  'getRetiredDeviceIds',
  'invalidateSession',
  'refresh',
  'scheduleRefresh',
  'scheduleRefreshRetry',
  'scheduleRefreshRetryAfterTransientFailure',
  'getRefreshErrorCode',
  'runColdStartRefreshFlow',
  'runColdStartCredentialReconcileFlow',
  'runAuthRefreshWithReplacementRetry',
  'isRecoveringSavedSession',
  'clearColdStartNetworkWatch',
  'ensureColdStartNetworkWatch',
  'nudgeColdStartNetworkRecovery',
  'startColdStartRecoveryTask',
  'waitForColdStartRetry',
  'stopColdStartRecovery',
  'handleResume',
  'runLoginAction',
  'getLoginState',
  'acceptsLoginDocument',
  'dispatchLoginAction',
  'enterLocalMode',
  'refreshSavedResourceSession',
  'bindResourcePairToSavedAccount',
  'replaceResourceSessionIfCurrent',
  'removeRejectedResourceSession',
  'mutateAuthAccountVault',
  'startCloudGuestReconnect',
  'cloudGuestSignedOut',
  'cloudGuestStore',
]);
const compiled = ts.transpileModule(
  `
let loginLeave, loginPreviewRevision = 0, loginActionPromise = null, loginActionPromiseEpoch = null;
let authStateEpoch = 0, loginFlowEpoch = 0, accessToken = null, currentUser = null;
let activeAuthRealm = 'global', pendingAuthRealm = null, loginFlowState = null, providerConfig = null;
let pendingAccountToken = null, pendingAccountRefreshToken = null, pendingAccountMemberships = [];
let accountDeletionRestoredNoticePending = false, confirmedAccountDeletionCredential = null;
let coldStartAuthInFlight = null, coldStartRetryWait = null, refreshTimer = null;
let enterpriseGuestSignIn = null, cloudGuestReconnectStarted = false;
let coldStartRecoveryStopped = false, coldStartRetryState = null;
let localSessionBlock, coldStartRecoveryActive = false, coldStartGateTimedOut = false, coldStartRefreshAccepted = false, stopColdStartNetworkWatch = null;
const COLD_START_CREDENTIAL_RECOVERY_KEY = '__reconcile__';
let credentialEncryptionUnavailable = false;
let lastAcceptedRefreshToken = null, persistedRefreshTokenNeedsIdentityCheck = false;
let foreignDeviceLocalSignOut = false;
let refreshPromise = null, sessionInvalidationPromise = null;
let authRefreshOverride = null;
const delegatedHostAuth = { state: null };
const refreshBackoff = new AuthRefreshBackoff();
const uncertainResourceRefreshTokens = new Map();
const pendingResourcePassportRecoveries = new Map();
const unsavedSameAccountRotations = new Map();
const passportAccountRefreshFlights = new Map();
const pendingPassportAccountRotations = new Map();
let passiveLocalSignOut = false;
const settledLoginCommitCount = 0;
const API_FETCH_TIMEOUT_MS = 15000;
const AUTH_REGION = 'global';
const COLD_START_AUTH_GATE_TIMEOUT_MS = 20000;
const LEGACY_RESOURCE_REFRESH_TOKEN_KEY = 'legacy-resource';
const LEGACY_REFRESH_TOKEN_KEY = 'legacy', LEGACY_ACCOUNT_REFRESH_TOKEN_KEY = 'legacy-account';
const REFRESH_TOKEN_REPLACEMENT_RETRY_LIMIT = 2;
const COLD_START_REFRESH_TOKEN_REPLACEMENT_RECHECK_DELAYS_MS = [100, 250];
const RUNTIME_REFRESH_TOKEN_REPLACEMENT_RECHECK_DELAYS_MS = [250, 1000];
const credentialStoreHealth = {
  unavailable: false,
  noteRecovered() {
    const wasUnavailable = this.unavailable;
    this.unavailable = false;
    return wasUnavailable;
  },
  reset() { this.unavailable = false; },
  noteStartupFailure() { this.unavailable = true; },
};
const coldStartTimeoutFallbacks = new ColdStartAuthFallbackRegistry();
resetLoginFlowState.mockImplementation(() => { loginFlowState = null; providerConfig = null; });
const hasCachedAccountDeletionReceipt = () => false;
const readCachedCanaryFlag = () => false;
const decodeAccessTokenOrgSlug = () => undefined;
const snapshotAuthState = useRealSnapshots ? productionSnapshotAuthState : () => ({ isAuthenticated: !!accessToken, user: currentUser, localSessionBlock, recoveringSession: isRecoveringSavedSession() });
const snapshotLoggedOutAuthState = useRealSnapshots ? productionSnapshotLoggedOutAuthState : (ownerBoundaryPending = false) => ({
  isAuthenticated: false,
  user: null,
  localSessionBlock, recoveringSession: !ownerBoundaryPending && isRecoveringSavedSession(),
});
const readPersistedAuthSession = () => saved.session;
let readStoredRefreshTokenCandidates = () => [saved.session?.refreshToken];
const assertLoginFlowCurrent = (epoch) => { if (epoch !== loginFlowEpoch) throw new Error('superseded'); };
${source.statements
  .filter((node) => ts.isFunctionDeclaration(node) && names.has(node.name?.text ?? ''))
  .map((node) => node.getText(source).replace(/^export /, '')
    .replace('function snapshotAuthState(', 'function productionSnapshotAuthState(')
    .replace('function snapshotLoggedOutAuthState(', 'function productionSnapshotLoggedOutAuthState(')
    .replace('function withAccountFreeOwnerCommit(', 'function productionAccountFreeOwnerCommit(')
    .replace('function refreshPassportSessionSingleFlight(', 'function productionRefreshPassportSessionSingleFlight(')
    .replace('function readStoredRefreshTokenCandidates(', 'function productionReadStoredRefreshTokenCandidates('))
  .join('\n')}
return {
  productionAccountFreeOwnerCommit,
  fetch: apiFetch, start: initialize, getLoginState, dispatchLoginAction, runLoginAction, enterLocalMode, runtimeRefresh: refresh, reset: () => runLoginAction({ type: 'reset' }),
  manualLogin: () => runLoginAction({ type: 'discover', identifier: 'test@example.invalid' }),
  state: snapshotAuthState,
  useProductionCandidates: () => { readStoredRefreshTokenCandidates = productionReadStoredRefreshTokenCandidates; },
  useProductionPassport: () => { refreshPassportSessionSingleFlight = productionRefreshPassportSessionSingleFlight; },
  vaultRecovery: () => runColdStartRefreshFlow('test-refresh', 'global', {
    expectedActiveVaultAccountKey: accountVaultKey('global', 'original'),
  }),
  strictResourceRecovery: () => recoverActiveResourceSession('global', 'test-refresh'),
  clearRuntimeAuth: () => clearAuth({ preservePersistedRefreshToken: true }),
  renewPassport: (client) => productionRefreshPassportSessionSingleFlight(client, 'global', 'passport-original'),
  hostAuth: (reader) => { authRefreshOverride = reader; },
  getCurrentUserId, getDeviceId, getRetiredDeviceIds, receiveHostAuthState,
  seedStalePerAccountState: () => {
    currentUser = { id: 'stale-a' };
    accessToken = 'stale-token-a';
    pendingAuthRealm = 'cn';
    pendingAccountToken = 'stale-account-token';
    pendingAccountRefreshToken = 'stale-account-refresh';
    pendingAccountMemberships = [{ membershipId: 'stale-a' }];
    confirmedAccountDeletionCredential = { token: 'stale' };
    accountDeletionRestoredNoticePending = true;
    loginFlowState = { step: 'identifier' };
  },
  inspectPerAccountState: () => ({
    currentUser,
    accessToken,
    pendingAuthRealm,
    pendingAccountToken,
    pendingAccountRefreshToken,
    pendingAccountMemberships,
    confirmedAccountDeletionCredential,
    accountDeletionRestoredNoticePending,
    loginFlowState,
    delegatedAuthState: delegatedHostAuth.state,
  }),
  invalidateSession,
  activateRuntime: () => { accessToken = 'test-expired'; currentUser = { id: 'original' }; },
  backoff: refreshBackoff,
  fallback: () => { coldStartTimeoutFallbacks.record(authStateEpoch, authStateEpoch + 1); authStateEpoch++; loginFlowEpoch++; },
  changeOwner: () => {
    authStateEpoch++; accessToken = 'test-new-login'; currentUser = { id: 'other' };
    saved.session = { version: 1, realm: 'global', refreshToken: 'other-refresh' };
    vault.activeAccountKey = '["global","other"]';
    vault.resources['["global","other"]'] = { realm: 'global', refreshToken: 'other-refresh' };
  },
  cancelRecovery: () => { loginFlowEpoch++; },
  stop: stopColdStartRecovery,
  handleResume,
  setCredentialEncryptionUnavailable: (value) => { credentialEncryptionUnavailable = value; },
  isNetworkWatchActive: () => stopColdStartNetworkWatch !== null,
  credentialStoreHealth,
  renewSavedAccount: (input) => refreshSavedResourceSession({ ...input, expectedLoginFlowEpoch: loginFlowEpoch }),
  logoutForTest: () => { stopColdStartRecovery(); authStateEpoch++; saved.session = null;
    vault.resources = {}; vault.activeAccountKey = null; vault.signedOutAt = Date.now(); },
};`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

const ORIGINAL_KEY = accountVaultKey('global', 'original');

function setup(random = 0, useRealSnapshots = false) {
  const saved: { session: any } = {
    session: { version: 1, realm: 'global', refreshToken: 'test-refresh' },
  };
  const membership = { id: 'original', kind: 'personal', passportId: 'passport-original' };
  const vault: any = {
    activeAccountKey: ORIGINAL_KEY,
    resources: { [ORIGINAL_KEY]: { realm: 'global', refreshToken: 'test-refresh' } },
  };
  const ok = {
    ok: true,
    status: 200,
    data: { accessToken: 'test-access', refreshToken: 'test-rotated', membership },
  };
  const request = vi
    .fn<(...args: unknown[]) => Promise<any>>()
    .mockResolvedValue({ ok: false, status: 0, data: null });
  const loadProviders = vi.fn(async () => ({ step: 'identifier' }));
  const transaction = vi.fn(async (mutate: any, afterPersist: any) => {
    const result = mutate(vault);
    await afterPersist(result);
    return result;
  });
  const clear = vi.fn(async () => {
    saved.session.refreshToken = '';
  });
  const authClient = {
    discover: vi.fn(),
    verifyCode: vi.fn(async () => ({ status: 'ok', accessToken: 'test-access', refreshToken: 'test-refresh', membership })),
    refreshAccount: vi.fn(async () => ({ accountToken: 'test-passport-access', accountRefreshToken: 'test-passport-rotated' })),
    exchangeAccountMembership: vi.fn(async () => ok.data),
  };
  let networkChangeListener: (() => void) | null = null;
  const stopNetworkWatch = vi.fn(() => {
    networkChangeListener = null;
  });
  const watchNetworkChanges = vi.fn((onChange: () => void) => {
    networkChangeListener = onChange;
    return stopNetworkWatch;
  });
  const reconcileDesktopActiveAuthSession = vi.fn(async () => saved.session);
  const hasPotentiallyPersistedAuthCredentials = vi.fn(() => !!saved.session);
  const onStartupFallback = vi.fn(async () => {});
  const deps = {
    useRealSnapshots,
    process: { platform: 'linux', env: {} },
    watchNetworkChanges,
    reconcileDesktopActiveAuthSession,
    hasPotentiallyPersistedAuthCredentials,
    isUndecryptableCredentialError,
    writePersistedAuthSession: (refreshToken: string, realm: string) => {
      saved.session = { version: 1, realm, refreshToken };
      return true;
    },
    deviceId: 'test-device',
    desktopAuthFetch: vi.fn(),
    readCloudGuest: vi.fn<() => Promise<object | null>>(async () => null),
    cloudGuestSaved: vi.fn(async () => false),
    cloudGuestAuthorization: vi.fn<(...args: unknown[]) => Promise<{ code: string; verifier: string }>>(),
    cloudGuestFailureReason,
    watchCloudGuestReconnect: vi.fn<(...args: any[]) => Promise<void>>(async () => {}),
    markCloudGuestSaved: vi.fn(async () => {}),
    completeLogin: vi.fn(async () => ({ step: 'completed' })),
    acceptLoginOutcome: vi.fn(async () => ({ step: 'completed' })),
    probeCredentialEncryptionBackend: vi.fn(() => ({ ok: true })),
    isAuthFlowBusy: () => false,
    AUTH_SESSION_KEY,
    isPersistedSecretAbsent: (key: string) => key !== AUTH_SESSION_KEY || !saved.session,
    isAtomicPersistedSecretAbsent: () => true,
    writeAtomicSafe: () => true,
    confirmCloudGuestWhenOnline: vi.fn<(base: () => string, token: () => string | null, transport: typeof fetch) => void>(),
    activateClientEndpointRealm: vi.fn(),
    getClientEndpointForRealm: (realm: string) => 'https://model-access.' + realm + '.example.invalid',
    getAccessToken: () => null,
    saved,
    vault,
    getInstanceConfig: () => null,
    instanceAuthReady: () => { throw new Error('managed instance path'); },
    authenticateManagedInstance: () => { throw new Error('managed instance path'); },
    assertInstanceAuthMutationAllowed: () => {},
    onStartupFallback,
    assertLifecycleWriteCurrent: vi.fn(),
    isGhostSkillProjectionBoundaryStableForOwner: vi.fn<(ownerId: string | null) => boolean>(() => false),
    withGhostSkillProjectionOwnerCommit: async (hooks: {
      assertTransitionCurrent(): void;
      prepareTransition(input: { ownerChanged: boolean }): Promise<void>;
      prepareCommit(): Promise<void>;
      commit(): void;
    }) => {
      await onStartupFallback();
      hooks.assertTransitionCurrent();
      await hooks.prepareTransition({ ownerChanged: false });
      await hooks.prepareCommit();
      hooks.commit();
    },
    notifyRendererAuthBoundaryPending: vi.fn(),
    enterOwnerChangeShellPending: vi.fn(),
    leaveOwnerChangeShellPending: vi.fn(),
    beginAppSessionBoundary: () => () => {},
    projectionRepairTeardown: vi.fn(async () => {}),
    requestStableOwnerPostCommit: vi.fn(),
    LOCAL_DATA_OWNER_ID: 'test-local',
    transactAuthAccountVault: transaction,
    accountVaultKey,
    passportVaultKey,
    loggedOutAccountKeySet,
    reconcileSavedAccountMetadata,
    isLoggedOutVaultAccount: (value: any, key: string) => loggedOutAccountKeySet(value).has(key),
    refreshPassportSessionSingleFlight: vi.fn(async () => ({ accountToken: "test-passport-access" })),
    expireRuntimeAuth: vi.fn(async () => { saved.session = null; vault.activeAccountKey = null; }),
    applyRefreshedCredentialsToVault,
    writeResourceSessionToVault,
    isDefinitiveRefreshError,
    readAuthAccountVault: () => vault,
    readSafe: vi.fn((): string | null => null),
    readPersistedRefreshToken: (realm: string) => saved.session?.realm === realm ? saved.session.refreshToken : null,
    writePersistedAuthSessionOrThrow: (refreshToken: string, realm: string) => {
      saved.session = { version: 1, realm, refreshToken };
    },
    accessTokenRefreshDelayMs,
    scheduleUnrefTimeout,
    AuthRefreshBackoff: class extends AuthRefreshBackoff {
      constructor() {
        super(
          () => Date.now(),
          () => random,
        );
      }
    },
    AuthApiError,
    retryAfterDeadline,
    authServerUrl: () => 'https://auth.example.invalid',
    net: { fetch: vi.fn() },
    requestErrorMessage: String,
    ColdStartAuthFallbackRegistry,
    commitColdStartRefreshIfCurrent,
    awaitWithStartupTimeout,
    resolveColdStartTimeoutRecovery,
    readReloginFlag: () => null,
    removeSafe: vi.fn(),
    resetLoginFlowState: vi.fn(),
    canaryFlagStore: { clear: vi.fn() },
    invalidateCanaryFlagCache: vi.fn(),
    invalidateAccountDeletionReceiptPresenceCache: vi.fn(),
    clearPerAccountIntegrationsInBackground: vi.fn(),
    commitActiveAppSession: vi.fn(),
    prepareAppSessionInvalidation: vi.fn(),
    isOwnerChangeShellPending: vi.fn(() => false),
    isLoginFlowCommitSealed: () => false,
    ownerChangeShellGate: { isPending: () => false },
    sealedLoginFlowCommitDepths: new Set(),
    runRefreshWithReplacementRetry,
    isDefinitiveRefreshFailure,
    isForeignDeviceRefreshFailure,
    resolveSessionExpiredReason,
    loginPreparingErrorState,
    requestAuthRefresh: request,
    loadClientEndpointsForRealm: vi.fn(async () => {}),
    loadLoginProviders: loadProviders,
    createAuthClient: () => authClient,
    log: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    readActiveVaultRefreshCandidate: vi.fn((): { accountKey: string; realm: string; refreshToken: string } | null => null),
    clearConfirmedDeadRefreshTokens: clear,
    resetActiveAuthRealmToBuild: vi.fn(),
    app: { getPath: () => 'test-user-data' },
    clearActiveDesktopOrgSplash: vi.fn(),
    isPassiveSharedUserDataInstance: vi.fn(() => false),
    canRestoreAuthSessionForMembership: () => true,
    getActiveAppSession: vi.fn(() => ({ mode: 'signed-out', dataOwnerId: null })),
    withCloudOwnerCommit: vi.fn(async (options: any) => {
      await options.prepareTransition();
      await options.prepareCommit?.();
      options.commit();
    }),
    accountSwitchTeardown: vi.fn(async () => {}),
    claimLegacyNamespaceForVerifiedUser: vi.fn(async () => {}),
    mapMembershipToAuthUser: (value: unknown) => value,
    commitCloudAppSession: vi.fn(),
    commitVolatileAppSession: vi.fn(),
    clearReplacementIntegrationReloadTimers: vi.fn(),
    migrateLocalProviderBindingsAfterCloudCommit: vi.fn(async () => {}),
    scheduleCanaryFlagSync: vi.fn(),
    scheduleXdOrgBetaDefault: vi.fn(),
    scheduleDesktopOrgSplashSync: vi.fn(),
    notifyAccessTokenRefreshed: vi.fn(),
    mergeMembershipWithExisting: (membership: unknown) => membership,
    getProviderSecretStore: () => ({ reconcileOwner: vi.fn(), invalidateCaches: vi.fn() }),
    HOST_NOT_STARTED,
    readHostUnavailableReason,
    createIpcError,
    parseDesktopLoginAction,
    browserAuthorizationSlot: { cancelActive: vi.fn(() => false) },
    withAccountFreeOwnerCommit: vi.fn(async () => {}),
    notifyRenderer: vi.fn(),
    notifyAuthListeners: vi.fn(),
  };
  const main = new Function(...Object.keys(deps), compiled)(...Object.values(deps));
  deps.withAccountFreeOwnerCommit.mockImplementation(main.productionAccountFreeOwnerCommit);
  return {
    ...main,
    saved,
    vault,
    request,
    ok,
    transaction,
    clear,
    loadProviders,
    deps,
    authClient,
    triggerNetworkChange: () => {
      networkChangeListener?.();
    },
    stopNetworkWatch,
  };
}

describe('saved login recovery after startup network failure', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('unlocks the startup screen while one guest enrollment continues and discards a superseded grant', async () => {
    const h = setup();
    h.saved.session = null;
    h.deps.readCloudGuest.mockResolvedValue({ requestId: 'pilot-order' });
    let grant!: (value: { code: string; verifier: string }) => void;
    h.deps.cloudGuestAuthorization.mockImplementation(() => new Promise((resolve) => { grant = resolve; }));
    const onColdStartPending = vi.fn<(completion: Promise<unknown>) => void>();
    const startup = h.start({ onColdStartPending });
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(startup).resolves.toMatchObject({ isAuthenticated: false });
    expect(h.deps.cloudGuestAuthorization).toHaveBeenCalledExactlyOnceWith(
      { requestId: 'pilot-order' }, 'test-device', 'https://auth.example.invalid', expect.any(Object), h.deps.desktopAuthFetch,
      { persistent: true, stopped: expect.any(Function), onRetrying: expect.any(Function) },
    );
    expect(onColdStartPending).toHaveBeenCalledTimes(1);
    const { stopped } = h.deps.cloudGuestAuthorization.mock.calls[0][5] as { stopped: () => boolean };
    expect(stopped()).toBe(false);
    h.cancelRecovery();
    expect(stopped()).toBe(true);
    grant({ code: 'test-code', verifier: 'test-verifier' });
    await expect(onColdStartPending.mock.calls[0][0]).resolves.toMatchObject({ isAuthenticated: false });
  });

  it('starts one silent reconnect for a cloud desktop that signed in before and signs it in only while signed out', async () => {
    const h = setup();
    h.saved.session = null;
    const guest = { requestId: 'pilot-order', membershipId: 'original', organizationId: 'org' };
    h.deps.readCloudGuest.mockResolvedValue(guest);
    h.deps.cloudGuestSaved.mockResolvedValue(true);
    await h.start();
    await h.start();
    await vi.waitFor(() => expect(h.deps.watchCloudGuestReconnect).toHaveBeenCalledOnce());
    expect(h.deps.cloudGuestAuthorization).not.toHaveBeenCalled();
    const [watched, device, base, , transport, options] = h.deps.watchCloudGuestReconnect.mock.calls[0];
    expect([watched, device, base, transport]).toEqual([guest, 'test-device', 'https://auth.example.invalid', h.deps.desktopAuthFetch]);
    const exchange = vi.fn(async () => ({ status: 'ok', accessToken: 'test-access', membership: { kind: 'org', id: 'original', orgId: 'org' } }));
    const logout = vi.fn(async () => {});
    Object.assign(h.authClient, { exchangeAuthorizationCode: exchange, logout });

    const late = options.prepare();
    h.cancelRecovery();
    await late({ code: 'test-code', verifier: 'test-verifier' });
    expect(exchange).not.toHaveBeenCalled();

    exchange.mockResolvedValueOnce({ status: 'ok', accessToken: 'test-other', membership: { kind: 'org', id: 'other', orgId: 'org' } });
    await expect(options.prepare()({ code: 'test-code', verifier: 'test-verifier' })).rejects.toThrow('owner changed');
    expect(logout).toHaveBeenCalledExactlyOnceWith('test-other');
    expect(h.deps.completeLogin).not.toHaveBeenCalled();

    await options.prepare()({ code: 'test-code', verifier: 'test-verifier' });
    expect(exchange).toHaveBeenLastCalledWith('test-code', 'test-verifier');
    expect(h.deps.completeLogin).toHaveBeenCalledOnce();
    expect(h.deps.markCloudGuestSaved).toHaveBeenCalledExactlyOnceWith(guest, expect.any(Object));

    h.activateRuntime();
    expect(options.prepare()).toBeNull();
  });

  it('allows cloud guest reconnect after a saved cold-start session is revoked', async () => {
    const h = setup();
    h.deps.readCloudGuest.mockResolvedValue({ requestId: 'pilot-order', membershipId: 'original' });
    h.request.mockResolvedValue({
      ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } },
    });
    h.clear.mockImplementation(async () => { h.saved.session = null; });

    const startup = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(startup).resolves.toMatchObject({ isAuthenticated: false });
    await vi.waitFor(() => expect(h.deps.watchCloudGuestReconnect).toHaveBeenCalledOnce());
    const options = h.deps.watchCloudGuestReconnect.mock.calls[0][5];
    expect(options.prepare()).toEqual(expect.any(Function));
    await expect(h.getLoginState()).resolves.toEqual({ success: true, state: { step: 'identifier' } });
  });

  it.each(['before-timeout', 'while-queued'] as const)('keeps a restored login published %s when the startup deadline fires', async timing => {
    const h = setup();
    const refresh = Promise.withResolvers<typeof h.ok>();
    const lock = Promise.withResolvers<void>();
    const migration = Promise.withResolvers<void>();
    h.request.mockReturnValueOnce(refresh.promise);
    h.deps.onStartupFallback.mockReturnValueOnce(lock.promise);
    h.deps.migrateLocalProviderBindingsAfterCloudCommit.mockReturnValueOnce(migration.promise);
    const startup = h.start();
    if (timing === 'before-timeout') refresh.resolve(h.ok);
    await vi.advanceTimersByTimeAsync(20_000);
    if (timing === 'before-timeout') {
      expect(h.deps.onStartupFallback).not.toHaveBeenCalled();
    } else {
      expect(h.deps.onStartupFallback).toHaveBeenCalledOnce();
      refresh.resolve(h.ok);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(h.deps.commitCloudAppSession).toHaveBeenCalledOnce();
    expect(h.state().isAuthenticated).toBe(true);
    lock.resolve();
    await expect(startup).resolves.toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    migration.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.deps.projectionRepairTeardown).not.toHaveBeenCalled();
    expect(h.deps.clearPerAccountIntegrationsInBackground).not.toHaveBeenCalled();
    expect(h.deps.commitVolatileAppSession).not.toHaveBeenCalled();
    expect(h.deps.commitActiveAppSession).not.toHaveBeenCalled();
    expect(h.state().isAuthenticated).toBe(true);
    expect(h.saved.session.refreshToken).toBe('test-rotated');
  });

  it('leaves an explicit logout alone when an earlier timeout acquires the owner lock', async () => {
    const h = setup();
    const lock = Promise.withResolvers<void>();
    h.deps.onStartupFallback.mockReturnValueOnce(lock.promise);
    const startup = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.deps.onStartupFallback).toHaveBeenCalledOnce();
    h.logoutForTest();
    lock.resolve();
    await expect(startup).resolves.toMatchObject({ isAuthenticated: false, recoveringSession: false });
    expect(h.deps.projectionRepairTeardown).not.toHaveBeenCalled();
    expect(h.deps.commitVolatileAppSession).not.toHaveBeenCalled();
    expect(h.deps.commitActiveAppSession).not.toHaveBeenCalled();
    expect(h.saved.session).toBeNull();
  });

  it('keeps lock recovery visible until the credential store fallback can commit', async () => {
    const h = setup();
    h.setCredentialEncryptionUnavailable(true);
    h.deps.reconcileDesktopActiveAuthSession.mockRejectedValue(
      new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'unavailable'),
    );
    const busy = Object.assign(new Error('boundary busy'), { localSessionBlock: 'other-instance' });
    h.deps.onStartupFallback.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    const blocked = { localSessionBlock: 'other-instance', recoveringSession: true };
    await expect(h.start()).resolves.toMatchObject(blocked);
    await expect(h.reset()).resolves.toMatchObject({ success: false, code: 'AUTH_SERVICE_UNAVAILABLE' });
    expect(h.state()).toMatchObject(blocked);
    await expect(h.reset()).resolves.toMatchObject({ success: false, code: 'CREDENTIAL_STORE_UNAVAILABLE' });
    expect(h.state().localSessionBlock).toBeUndefined();
    expect(h.loadProviders).not.toHaveBeenCalled();
  });

  it.each([
    { mode: 'local', online: true },
    { mode: 'local', online: false },
    { mode: 'first-use', online: false },
    { mode: 'revoked', online: false },
  ] as const)('notifies renderer when a blocked $mode boundary becomes stable on reset (online=$online)', async ({ mode, online }) => {
    const h = setup(0, true);
    if (mode === 'local') {
      h.saved.session = null;
      h.deps.getActiveAppSession.mockReturnValue({ mode: 'local', dataOwnerId: 'test-local' });
    } else if (mode === 'first-use') {
      h.saved.session = null;
    } else {
      h.request.mockResolvedValue({
        ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } },
      });
      h.clear.mockImplementation(async () => { h.saved.session = null; });
    }
    const block = mode === 'first-use' ? 'unavailable' : 'other-instance';
    const busy = Object.assign(new Error('boundary busy'), { localSessionBlock: block });
    h.deps.onStartupFallback.mockRejectedValueOnce(busy);
    const startup = h.start();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(startup).resolves.toMatchObject({
      mode: 'signed-out', canEnterApp: false, localSessionBlock: block, recoveringSession: true,
    });
    const pushed: unknown[] = [];
    h.deps.notifyRenderer.mockClear();
    h.deps.notifyRenderer.mockImplementation(() => { pushed.push(h.state()); });
    h.deps.isGhostSkillProjectionBoundaryStableForOwner.mockReturnValue(true);
    if (!online) h.loadProviders.mockRejectedValueOnce(new Error('offline'));
    const resetResult = await h.reset();
    expect(resetResult.success).toBe(online);
    const expected = mode === 'local'
      ? { mode: 'local', dataOwnerId: 'test-local', canEnterApp: true, recoveringSession: false }
      : { mode: 'signed-out', canEnterApp: false, recoveringSession: false };
    expect(pushed.length).toBeGreaterThan(0);
    expect(pushed.at(-1)).toMatchObject(expected);
    expect((pushed.at(-1) as { localSessionBlock?: string }).localSessionBlock).toBeUndefined();
    expect(h.state()).toMatchObject(expected);
    expect(h.state().localSessionBlock).toBeUndefined();
  });

  it.each(['back', 'discover'])('keeps a locked local session out of the app after %s', async (action) => {
    const h = setup(0, true);
    h.deps.getActiveAppSession.mockReturnValue({ mode: 'local', dataOwnerId: 'test-local' });
    const busy = Object.assign(new Error('boundary busy'), { localSessionBlock: 'other-instance' });
    h.deps.onStartupFallback.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    const snapshots: unknown[] = [];
    h.deps.notifyRenderer.mockImplementation(() => { snapshots.push(h.state()); });
    const signedOut = { mode: 'signed-out', canEnterApp: false };
    await expect(h.start()).resolves.toMatchObject({ ...signedOut, recoveringSession: true });
    snapshots.length = 0;
    if (action === 'back') {
      await expect(h.dispatchLoginAction({ type: 'back' })).resolves.toMatchObject({ success: true });
    } else {
      await h.manualLogin();
    }
    expect(snapshots.length).toBeGreaterThan(0);
    for (const state of snapshots) expect(state).toMatchObject({ ...signedOut, recoveringSession: false });
    expect(h.state()).toMatchObject(signedOut);
    expect(h.state().localSessionBlock).toBeUndefined();
    const retry = h.reset();
    expect(h.state()).toMatchObject(signedOut);
    await expect(retry).resolves.toMatchObject({ success: false });
    expect(h.state()).toMatchObject({ ...signedOut, recoveringSession: true });
    expect(h.deps.commitActiveAppSession).not.toHaveBeenCalled();
    await expect(h.reset()).resolves.toMatchObject({ success: true });
    expect(h.deps.commitActiveAppSession).toHaveBeenCalledWith('local');
    expect(h.state()).toMatchObject({ mode: 'local', canEnterApp: true });
  });

  it.each(['local', 'first-use', 'revoked', 'guest', 'foreign'])('rechecks the blocked %s boundary on reset', async (mode) => {
    const h = setup();
    if (mode === 'foreign') {
      h.request.mockResolvedValue({ ok: false, status: 401, data: { error: { code: 'DEVICE_MISMATCH' } } });
    } else if (mode === 'revoked') {
      h.request.mockResolvedValue({
        ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } },
      });
      h.clear.mockImplementation(async () => { h.saved.session = null; });
    } else {
      h.saved.session = null;
    }
    if (mode === 'local') {
      h.deps.getActiveAppSession.mockReturnValue({ mode: 'local', dataOwnerId: 'test-local' });
    }
    if (mode === 'guest') h.deps.readCloudGuest.mockResolvedValue({ requestId: 'pilot-order' });
    const block = mode === 'first-use' ? 'unavailable' : 'other-instance';
    const busy = Object.assign(new Error('boundary busy'), { localSessionBlock: block });
    h.deps.onStartupFallback.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    const blocked = { localSessionBlock: block, recoveringSession: true };
    const startup = h.start();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(startup).resolves.toMatchObject(blocked);
    if (mode === 'guest') expect(h.deps.watchCloudGuestReconnect.mock.calls[0][5].prepare()).toBeNull();
    expect(h.state()).toMatchObject(blocked);
    expect(h.deps.cloudGuestAuthorization).not.toHaveBeenCalled();
    h.deps.readCloudGuest.mockResolvedValue(null);
    await expect(h.reset()).resolves.toMatchObject({ success: false });
    expect(h.state()).toMatchObject(blocked);
    expect(h.deps.onStartupFallback).toHaveBeenCalledTimes(2);
    expect(h.loadProviders).not.toHaveBeenCalled();
    await expect(h.reset()).resolves.toMatchObject({ success: true, state: { step: 'identifier' } });
    expect(h.deps.onStartupFallback).toHaveBeenCalledTimes(3);
    expect(h.state().localSessionBlock).toBeUndefined();
    expect(h.state().recoveringSession).toBe(false);
  });

  it('preserves reset recovery result through dispatchLoginAction when localSessionBlock clears and rejects aborted document', async () => {
    const h = setup();
    h.saved.session = null;
    const busy = Object.assign(new Error('boundary busy'), { localSessionBlock: 'other-instance' as const });
    h.deps.onStartupFallback.mockRejectedValueOnce(busy);
    const startup = h.start();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(startup).resolves.toMatchObject({ localSessionBlock: 'other-instance', recoveringSession: true });
    const live = new AbortController();
    await expect(h.dispatchLoginAction({ type: 'reset' }, live.signal)).resolves.toMatchObject({
      success: true,
      state: { step: 'identifier' },
    });
    expect(h.state().localSessionBlock).toBeUndefined();
    expect(h.state().recoveringSession).toBe(false);
    const aborted = new AbortController();
    aborted.abort();
    await expect(h.dispatchLoginAction({ type: 'reset' }, aborted.signal)).resolves.toEqual({
      success: false,
      code: 'AUTH_FLOW_SUPERSEDED',
      state: null,
    });
  });

  it.each(['other-instance', 'unavailable'] as const)(
    'surfaces localSessionBlock=%s from manual login commit failure and clears it on reset',
    async (block) => {
      const h = setup(0, true);
      h.saved.session = null;
      await h.start();
      const lockError = Object.assign(
        new Error('Ghost skill projection boundary lock is busy or unavailable'),
        { localSessionBlock: block },
      );
      h.deps.acceptLoginOutcome.mockRejectedValueOnce(lockError);
      const pushed: ReturnType<typeof h.state>[] = [];
      h.deps.notifyRenderer.mockClear();
      h.deps.notifyRenderer.mockImplementation(() => {
        pushed.push(h.state());
      });

      const result = await h.runLoginAction({
        type: 'verify-code',
        kind: 'email',
        identifier: 'user@example.invalid',
        code: '123456',
      });

      expect(result).toEqual({
        success: false,
        code: 'AUTH_SERVICE_UNAVAILABLE',
        state: { step: 'error', code: 'AUTH_SERVICE_UNAVAILABLE', recoverTo: 'identifier' },
      });
      expect(h.state()).toMatchObject({
        mode: 'signed-out',
        canEnterApp: false,
        recoveringSession: true,
        localSessionBlock: block,
      });
      expect(pushed.at(-1)).toMatchObject({
        mode: 'signed-out',
        recoveringSession: true,
        localSessionBlock: block,
      });
      expect(h.deps.log.warn).toHaveBeenCalledWith(
        `login action failed action=verify-code status=0 code=AUTH_SERVICE_UNAVAILABLE serverCode=none retryKnown=no requestId=none localSessionBlock=${block}`,
      );

      h.deps.isGhostSkillProjectionBoundaryStableForOwner.mockReturnValue(true);
      await expect(h.reset()).resolves.toMatchObject({ success: true, state: { step: 'identifier' } });
      expect(h.state().localSessionBlock).toBeUndefined();
      expect(h.state().recoveringSession).toBe(false);
    },
  );

  it('logs a controlled errorName without raw error text for unexpected non-AuthApiError login failures', async () => {
    const h = setup(0, true);
    h.saved.session = null;
    await h.start();
    const secretMarker = 'sensitive-path-or-token';
    h.deps.acceptLoginOutcome.mockRejectedValueOnce(new TypeError(secretMarker));

    const result = await h.runLoginAction({
      type: 'verify-code',
      kind: 'email',
      identifier: 'user@example.invalid',
      code: '123456',
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe('AUTH_REQUEST_FAILED');
    const warnLine = h.deps.log.warn.mock.calls.at(-1)?.[0] as string;
    expect(warnLine).toBe(
      'login action failed action=verify-code status=0 code=AUTH_REQUEST_FAILED serverCode=none retryKnown=no requestId=none errorName=TypeError',
    );
    expect(warnLine).not.toContain(secretMarker);

    const unsafeNameError = new Error('boom');
    unsafeNameError.name = 'Custom Error /Users/secret\nnewline';
    h.deps.acceptLoginOutcome.mockRejectedValueOnce(unsafeNameError);
    await h.runLoginAction({
      type: 'verify-code',
      kind: 'email',
      identifier: 'user@example.invalid',
      code: '123456',
    });
    const sanitizedWarnLine = h.deps.log.warn.mock.calls.at(-1)?.[0] as string;
    expect(sanitizedWarnLine).toBe(
      'login action failed action=verify-code status=0 code=AUTH_REQUEST_FAILED serverCode=none retryKnown=no requestId=none errorName=unknown',
    );
    expect(sanitizedWarnLine).not.toContain('/Users/secret');
  });

  it('keeps active local mode intact when add-account login hits localSessionBlock', async () => {
    const h = setup(0, true);
    h.saved.session = null;
    h.deps.getActiveAppSession.mockReturnValue({ mode: 'local', dataOwnerId: 'test-local' });
    h.deps.isGhostSkillProjectionBoundaryStableForOwner.mockReturnValue(true);
    await h.start();
    expect(h.state()).toMatchObject({ mode: 'local', dataOwnerId: 'test-local', canEnterApp: true });

    const lockError = Object.assign(
      new Error('Ghost skill projection boundary lock is busy or unavailable'),
      { localSessionBlock: 'other-instance' },
    );
    h.deps.acceptLoginOutcome.mockRejectedValueOnce(lockError);
    h.deps.notifyRenderer.mockClear();

    const result = await h.runLoginAction({
      type: 'verify-code',
      kind: 'email',
      identifier: 'user@example.invalid',
      code: '123456',
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe('AUTH_SERVICE_UNAVAILABLE');
    expect(h.deps.notifyRenderer).not.toHaveBeenCalled();
    expect(h.state()).toMatchObject({
      mode: 'local',
      dataOwnerId: 'test-local',
      canEnterApp: true,
      recoveringSession: false,
    });
    expect(h.state().localSessionBlock).toBeUndefined();
  });

  it('does not leave orphaned localSessionBlock when coldStartAuthInFlight is still settling', async () => {
    const h = setup(0, true);
    let resolvePendingRefresh!: (value: { ok: false; status: 0; data: null }) => void;
    h.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePendingRefresh = resolve;
        }),
    );
    const startup = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await startup;

    const lockError = Object.assign(
      new Error('Ghost skill projection boundary lock is busy or unavailable'),
      { localSessionBlock: 'unavailable' },
    );
    h.deps.acceptLoginOutcome.mockRejectedValueOnce(lockError);
    h.deps.notifyRenderer.mockClear();

    const result = await h.runLoginAction({
      type: 'verify-code',
      kind: 'email',
      identifier: 'user@example.invalid',
      code: '123456',
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe('AUTH_SERVICE_UNAVAILABLE');
    expect(h.state().localSessionBlock).toBeUndefined();
    expect(h.state().recoveringSession).toBe(false);
    expect(h.deps.log.warn).toHaveBeenCalledWith(
      'login action failed action=verify-code status=0 code=AUTH_SERVICE_UNAVAILABLE serverCode=none retryKnown=no requestId=none localSessionBlock=unavailable',
    );

    resolvePendingRefresh({ ok: false, status: 0, data: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.state().localSessionBlock).toBeUndefined();
  });

  it.each([false, true])('drops only the resolved lock warning during offline retries (stable=%s)', async (stable) => {
    const h = setup(0, true);
    const busy = Object.assign(new Error('boundary busy'), { localSessionBlock: 'other-instance' });
    h.deps.onStartupFallback.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    const startup = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(startup).resolves.toMatchObject({ localSessionBlock: 'other-instance' });
    const retryOffline = async () => {
      const retry = h.reset();
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(retry).resolves.toMatchObject({ success: false, code: 'AUTH_SERVICE_UNAVAILABLE' });
    };
    await retryOffline();
    expect(h.state().localSessionBlock).toBe('other-instance');
    h.deps.isGhostSkillProjectionBoundaryStableForOwner.mockReturnValue(stable);
    const pushed: ReturnType<typeof h.state>[] = [];
    h.deps.notifyRenderer.mockImplementation(() => { pushed.push(h.state()); });
    for (let attempt = 1; attempt <= 3; attempt++) {
      pushed.length = 0;
      await retryOffline();
      expect(h.deps.onStartupFallback).toHaveBeenCalledTimes(stable ? 2 : 2 + attempt);
      expect(h.state().localSessionBlock).toBeUndefined();
      expect(pushed.length).toBeGreaterThan(0);
      for (const state of [h.state(), ...pushed]) {
        expect(state).toMatchObject({ recoveringSession: true, canEnterApp: false, isAuthenticated: false });
        expect(state.localSessionBlock).toBeUndefined();
      }
    }
    await h.manualLogin();
    expect(h.state()).toMatchObject({ recoveringSession: false, canEnterApp: false });
    expect(h.state().localSessionBlock).toBeUndefined();
    expect(h.saved.session.refreshToken).toBe('test-refresh');
  });

  it.each([false, true])('keeps a blocked saved login retryable (timeout=%s)', async (timeout) => {
    const h = setup();
    const busy = Object.assign(new Error('Ghost skill projection boundary lock is busy or unavailable'), {
      localSessionBlock: 'other-instance',
    });
    const refresh = Promise.withResolvers<typeof h.ok>();
    h.request.mockReturnValueOnce(refresh.promise).mockResolvedValue(h.ok);
    h.deps.withCloudOwnerCommit.mockRejectedValueOnce(busy);
    if (timeout) h.deps.onStartupFallback.mockRejectedValueOnce(busy);
    const startup = h.start();
    if (timeout) {
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(startup).resolves.toMatchObject({ localSessionBlock: 'other-instance' });
    }
    refresh.resolve(h.ok);
    await vi.advanceTimersByTimeAsync(0);
    await expect(startup).resolves.toMatchObject({ recoveringSession: true });
    expect(h.state()).toMatchObject({ localSessionBlock: 'other-instance', recoveringSession: true });
    expect(h.deps.onStartupFallback).toHaveBeenCalledTimes(timeout ? 1 : 0);
    expect(h.saved.session.refreshToken).toBe('test-rotated');
    await expect(h.reset()).resolves.toMatchObject({ success: true, state: { step: 'completed' } });
    expect(h.state()).toMatchObject({ user: { id: 'original' }, recoveringSession: false });
    expect(h.state().localSessionBlock).toBeUndefined();
    expect(h.deps.notifyAuthListeners).toHaveBeenCalled();
  });

  it('retains the volatile fallback when the timeout itself fails to commit signed-out mode', async () => {
    const h = setup();
    const failure = new Error('synthetic session write failure');
    h.deps.commitActiveAppSession.mockImplementationOnce(() => { throw failure; });
    const startup = expect(h.start()).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(20_000);
    await startup;
    expect(h.deps.commitVolatileAppSession).toHaveBeenCalledWith('signed-out');
    expect(h.saved.session.refreshToken).toBe('test-refresh');
  });

  it('keeps slowly retrying beyond three failures and restores the original account after the startup fallback', async () => {
    const h = setup();
    const pending = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.deps.confirmCloudGuestWhenOnline).not.toHaveBeenCalled();
    await expect(pending).resolves.toMatchObject({ isAuthenticated: false });
    await vi.advanceTimersByTimeAsync(400_000);
    expect(h.request.mock.calls.length).toBeGreaterThan(3);
    expect(h.clear).not.toHaveBeenCalled();
    expect(h.saved.session.refreshToken).toBe('test-refresh');
    h.request.mockResolvedValue(h.ok);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(h.saved.session.refreshToken).toBe('test-rotated');
    expect(h.deps.notifyAuthListeners).toHaveBeenCalled();
  });

  it('confirms registration only after restoring the stored enterprise realm', async () => {
    const h = setup();
    h.saved.session.realm = 'cn';
    const memberKey = accountVaultKey('cn', 'original');
    h.vault.activeAccountKey = memberKey;
    h.vault.resources = { [memberKey]: { realm: 'cn', refreshToken: 'test-refresh' } };
    const startup = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await startup;
    expect(h.deps.confirmCloudGuestWhenOnline).not.toHaveBeenCalled();
    h.request.mockResolvedValue({ ...h.ok, data: { ...h.ok.data, membership: { ...h.ok.data.membership, kind: 'org' } } });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.deps.activateClientEndpointRealm).toHaveBeenCalledWith('cn');
    expect(h.deps.confirmCloudGuestWhenOnline).toHaveBeenCalledTimes(1);
    const [base, , transport] = h.deps.confirmCloudGuestWhenOnline.mock.calls[0];
    expect(base()).toBe('https://model-access.cn.example.invalid');
    expect(transport).toBe(h.deps.desktopAuthFetch);
  });

  it('retry restores the saved login instead of fetching fresh login providers', async () => {
    const h = setup();
    h.request.mockResolvedValue(h.ok);
    await expect(h.reset()).resolves.toMatchObject({ success: true, state: { step: 'completed' } });
    expect(h.loadProviders).not.toHaveBeenCalled();
    expect(h.saved.session.refreshToken).toBe('test-rotated');
  });

  it('manual login stops the waiting recovery without clearing the saved credential', async () => {
    const h = setup();
    const pending = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await h.manualLogin();
    const attempts = h.request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(180_000);
    await pending;
    await expect(h.start()).resolves.toMatchObject({ isAuthenticated: false });
    expect(h.request).toHaveBeenCalledTimes(attempts);
    expect(h.saved.session.refreshToken).toBe('test-refresh');
  });

  it('shows ordinary sign-in on first use and immediately after logout during recovery', async () => {
    const ordinary = { success: true, state: { step: 'identifier' } };
    const firstUse = setup();
    firstUse.saved.session = null;
    await expect(firstUse.getLoginState()).resolves.toEqual(ordinary);

    const h = setup();
    const pending = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await pending;
    h.logoutForTest();
    await expect(h.getLoginState()).resolves.toEqual(ordinary);
  });

  it('retry wakes a network backoff and reuses the saved session immediately', async () => {
    const h = setup();
    void h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.request).toHaveBeenCalledTimes(4);
    await expect(h.getLoginState()).resolves.toMatchObject({ state: { step: 'identifier', canRetrySavedLogin: true } });
    h.loadProviders.mockClear();
    h.request.mockResolvedValue(h.ok);
    await expect(h.reset()).resolves.toMatchObject({ success: true, state: { step: 'completed' } });
    expect(h.request).toHaveBeenCalledTimes(5);
    expect(h.loadProviders).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.request).toHaveBeenCalledTimes(5);
  });

  it('preserves only the old saved account rotation after an owner change', async () => {
    const h = setup();
    let resolve!: (value: unknown) => void;
    h.request.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const pending = h.start();
    await vi.advanceTimersByTimeAsync(0);
    h.changeOwner();
    resolve(h.ok);
    await expect(pending).resolves.toMatchObject({ user: { id: 'other' } });
    expect(h.saved.session.refreshToken).toBe('other-refresh');
    expect(h.vault.resources[ORIGINAL_KEY].refreshToken).toBe('test-rotated');
    expect(h.vault.activeAccountKey).toBe(accountVaultKey('global', 'other'));
    expect(h.deps.notifyAuthListeners).not.toHaveBeenCalled();
  });

  it.each(['network', 'vault'])(
    'keeps the rotation when manual login stops publication during %s',
    async (phase) => {
      const h = setup();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (phase === 'network')
        h.request.mockImplementationOnce(async () => {
          await gate;
          return h.ok;
        });
      else {
        h.request.mockResolvedValue(h.ok);
        h.transaction.mockImplementationOnce(async (mutate: any, afterPersist: any) => {
          await gate;
          const result = mutate(h.vault);
          await afterPersist(result);
          return result;
        });
      }
      const pending = h.start();
      await vi.advanceTimersByTimeAsync(0);
      await h.manualLogin();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.deps.onStartupFallback).not.toHaveBeenCalled();
      release();
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      expect(h.saved.session.refreshToken).toBe('test-rotated');
      expect(h.state()).toMatchObject({ isAuthenticated: false });
      expect(h.deps.notifyAuthListeners).not.toHaveBeenCalled();
    },
  );

  it.each(['logout', 'newer-token'])(
    'does not resurrect or overwrite credentials after %s',
    async (change) => {
      const h = setup();
      let resolve!: (value: unknown) => void;
      h.request.mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r;
          }),
      );
      const pending = h.start();
      await vi.advanceTimersByTimeAsync(0);
      if (change === 'logout') h.logoutForTest();
      else {
        h.stop();
        h.saved.session.refreshToken = 'newer-refresh';
        h.vault.resources[ORIGINAL_KEY].refreshToken = 'newer-refresh';
      }
      resolve(h.ok);
      await pending;
      expect(h.saved.session?.refreshToken).toBe(change === 'logout' ? undefined : 'newer-refresh');
      expect(h.vault.resources[ORIGINAL_KEY]?.refreshToken).toBe(
        change === 'logout' ? undefined : 'newer-refresh',
      );
    },
  );

  it('continues a retry requested before the stopped request fails without offering new login', async () => {
    const h = setup();
    let resolve!: (value: unknown) => void;
    h.request.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    void h.start();
    await vi.advanceTimersByTimeAsync(0);
    await h.manualLogin();
    h.loadProviders.mockClear();
    const reset = h.reset();
    resolve({ ok: false, status: 0, data: null });
    h.request.mockResolvedValue(h.ok);
    await vi.advanceTimersByTimeAsync(20_000);
    await reset;
    expect(h.loadProviders).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.state()).toMatchObject({ isAuthenticated: true });
  });

  it.each([false, true])(
    'retains the server deadline across stopping and restarting (late=%s)',
    async (late) => {
      const h = setup(0.5);
      const failure = { ok: false, status: 503, data: {}, retryAt: Date.now() + 120_000 };
      let resolve!: (value: unknown) => void;
      h.request.mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r;
          }),
      );
      void h.start();
      await vi.advanceTimersByTimeAsync(0);
      if (!late) {
        resolve(failure);
        await vi.advanceTimersByTimeAsync(0);
      }
      h.stop();
      if (late) resolve(failure);
      await vi.advanceTimersByTimeAsync(0);
      const reset = h.reset();
      h.request.mockResolvedValue(h.ok);
      await vi.advanceTimersByTimeAsync(20_000);
      await reset;
      await vi.advanceTimersByTimeAsync(129_999);
      expect(h.request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.state()).toMatchObject({ isAuthenticated: true });
    },
  );

  it.each([
    { status: 429, resume: false },
    { status: 503, resume: true },
  ])('keeps replacement-token backoff ($status, resume=$resume)', async ({ status, resume }) => {
    const h = setup(0.5);
    h.request
      .mockResolvedValueOnce({ ok: false, status: 503, data: {} })
      .mockImplementationOnce(async () => {
        h.saved.session.refreshToken = 'test-replacement';
        h.vault.resources[ORIGINAL_KEY].refreshToken = 'test-replacement';
        return { ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } } };
      })
      .mockImplementationOnce(async () => ({
        ok: false,
        status,
        data: {},
        retryAt: Date.now() + 240_000,
      }))
      .mockResolvedValue(h.ok);
    void h.start();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(h.request.mock.calls.map(([token]: unknown[]) => token)).toEqual([
      'test-refresh',
      'test-refresh',
      'test-replacement',
    ]);
    if (resume) {
      h.stop();
      await vi.advanceTimersByTimeAsync(0);
      const reset = h.reset();
      await vi.advanceTimersByTimeAsync(20_000);
      await reset;
      expect(h.loadProviders).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(299_999 - (resume ? 20_000 : 0));
    expect(h.request).toHaveBeenCalledTimes(3);
    expect(h.saved.session.refreshToken).toBe('test-replacement');
    await vi.advanceTimersByTimeAsync(1);
    expect(h.request).toHaveBeenLastCalledWith('test-replacement', 'global');
    expect(h.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(h.saved.session.refreshToken).toBe('test-rotated');
    expect(h.clear).not.toHaveBeenCalled();
  });

  it('coalesces multiple retry clicks and runtime refresh behind the pending request', async () => {
    const h = setup();
    let resolve!: (value: unknown) => void;
    h.request.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    void h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    const first = h.reset();
    const second = h.reset();
    await vi.advanceTimersByTimeAsync(0);
    await expect(h.runtimeRefresh()).resolves.toBe(false);
    expect(h.request).toHaveBeenCalledTimes(1);
    resolve(h.ok);
    await expect(first).resolves.toMatchObject({ success: true });
    await expect(second).resolves.toMatchObject({ success: true });
    expect(h.loadProviders).not.toHaveBeenCalled();
  });

  it.each([
    { status: 429, serverWait: undefined },
    { status: 429, serverWait: 120_000 },
    { status: 503, serverWait: 120_000 },
  ])(
    'keeps server cooldown and jitter across retry clicks ($status, $serverWait)',
    async ({ status, serverWait }) => {
      const h = setup(0.5);
      h.deps.net.fetch.mockResolvedValue(
        new Response('{}', {
          status,
          headers: serverWait === undefined ? {} : { 'Retry-After': String(serverWait / 1000) },
        }),
      );
      h.request.mockImplementation(() => h.fetch('/api/auth/refresh', { timeoutMs: 0 }));
      void h.start();
      await vi.advanceTimersByTimeAsync(20_000);
      const retry = h.reset();
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(retry).resolves.toMatchObject({
        success: false,
        code: 'AUTH_SERVICE_UNAVAILABLE',
      });
      expect(h.request).toHaveBeenCalledTimes(1);
      h.request.mockResolvedValue(h.ok);
      await vi.advanceTimersByTimeAsync((serverWait ?? 60_000) + 30_000 - 40_001);
      expect(h.request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.state()).toMatchObject({ isAuthenticated: true });
    },
  );

  it('retries endpoint discovery without sending the credential to a fallback realm', async () => {
    const h = setup();
    h.deps.loadClientEndpointsForRealm.mockRejectedValue(new Error('offline'));
    void h.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.request).not.toHaveBeenCalled();
    h.deps.loadClientEndpointsForRealm.mockResolvedValue();
    h.request.mockResolvedValue(h.ok);
    await vi.advanceTimersByTimeAsync(75_000);
    expect(h.state()).toMatchObject({ isAuthenticated: true });
  });

  it('recovers automatically within the startup gate after brief boot offline via short ramp', async () => {
    const h = setup();
    h.request
      .mockResolvedValueOnce({ ok: false, status: 0, data: null })
      .mockResolvedValueOnce({ ok: false, status: 0, data: null })
      .mockResolvedValueOnce(h.ok);
    const startup = h.start();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(startup).resolves.toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      user: { id: 'original' },
    });
    expect(h.deps.onStartupFallback).not.toHaveBeenCalled();
    expect(h.request).toHaveBeenCalledTimes(3);
    expect(h.isNetworkWatchActive()).toBe(false);
  });

  it.each(['network-change', 'system-resume', 'providers-reachable'] as const)(
    'keeps recoveringSession on timeout and wakes pure-network wait on %s',
    async (trigger) => {
      const h = setup(0.5);
      const startup = h.start();
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(startup).resolves.toMatchObject({
        isAuthenticated: false,
        recoveringSession: true,
      });
      expect(h.isNetworkWatchActive()).toBe(true);
      const attemptsBeforeTrigger = h.request.mock.calls.length;
      expect(attemptsBeforeTrigger).toBe(4);
      h.request.mockResolvedValue(h.ok);

      if (trigger === 'network-change') {
        h.triggerNetworkChange();
      } else if (trigger === 'system-resume') {
        h.handleResume();
      } else {
        await h.getLoginState();
      }

      await vi.advanceTimersByTimeAsync(1_999);
      expect(h.request).toHaveBeenCalledTimes(attemptsBeforeTrigger);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.state()).toMatchObject({
        isAuthenticated: true,
        recoveringSession: false,
        user: { id: 'original' },
      });
      expect(h.isNetworkWatchActive()).toBe(false);
    },
  );

  it.each([
    { status: 429, retryAfterMs: 120_000 },
    { status: 503, retryAfterMs: undefined },
  ])(
    'never shortens server cooldown ($status) on network change, resume, or provider fetch',
    async ({ status, retryAfterMs }) => {
      const h = setup(0.5);
      h.request.mockResolvedValueOnce({
        ok: false,
        status,
        data: {},
        ...(retryAfterMs === undefined ? {} : { retryAt: Date.now() + retryAfterMs }),
      });
      const startup = h.start();
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(startup).resolves.toMatchObject({
        isAuthenticated: false,
        recoveringSession: true,
      });
      expect(h.request).toHaveBeenCalledTimes(1);
      h.request.mockResolvedValue(h.ok);

      h.triggerNetworkChange();
      h.handleResume();
      await h.getLoginState();

      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.request).toHaveBeenCalledTimes(1);
      expect(h.state()).toMatchObject({ isAuthenticated: false, recoveringSession: true });

      const remaining = (retryAfterMs ?? 60_000) + 30_000 - 30_000;
      await vi.advanceTimersByTimeAsync(remaining - 1);
      expect(h.request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.state()).toMatchObject({ isAuthenticated: true, recoveringSession: false });
    },
  );

  it('retries transient credential reconciliation lock failures without dropping login', async () => {
    const h = setup();
    h.deps.reconcileDesktopActiveAuthSession
      .mockRejectedValueOnce(new Error('lock busy'))
      .mockRejectedValueOnce(new Error('lock busy'))
      .mockResolvedValue(h.saved.session);
    h.request.mockResolvedValue(h.ok);

    const startup = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(startup).resolves.toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      user: { id: 'original' },
    });
    expect(h.deps.reconcileDesktopActiveAuthSession).toHaveBeenCalledTimes(3);
    expect(h.clear).not.toHaveBeenCalled();
    expect(h.deps.onStartupFallback).not.toHaveBeenCalled();
  });

  it('reuses a single credential-reconciliation recovery task across concurrent initialize calls', async () => {
    const h = setup();
    let rejectFirst!: (error: Error) => void;
    let rejectSecond!: (error: Error) => void;
    h.deps.reconcileDesktopActiveAuthSession
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectSecond = reject; }))
      .mockResolvedValue(h.saved.session);
    h.request.mockResolvedValue(h.ok);

    const first = h.start();
    const second = h.start();
    rejectFirst(new Error('lock busy'));
    rejectSecond(new Error('lock busy'));

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(first).resolves.toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      user: { id: 'original' },
    });
    await expect(second).resolves.toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      user: { id: 'original' },
    });
    expect(h.deps.watchNetworkChanges).toHaveBeenCalledTimes(1);
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.isNetworkWatchActive()).toBe(false);
  });

  it('keeps recoveringSession across timeout when credential reconciliation stays temporarily locked, then recovers', async () => {
    const h = setup();
    h.deps.reconcileDesktopActiveAuthSession.mockRejectedValue(new Error('lock busy'));

    const startup = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(startup).resolves.toMatchObject({
      isAuthenticated: false,
      recoveringSession: true,
    });
    expect(h.clear).not.toHaveBeenCalled();

    h.deps.reconcileDesktopActiveAuthSession.mockResolvedValue(h.saved.session);
    h.request.mockResolvedValue(h.ok);
    h.triggerNetworkChange();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.state()).toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      user: { id: 'original' },
    });
  });

  it('notifies renderer and leaves recoveringSession if backend becomes unavailable or token is revoked after timeout', async () => {
    const unavailableHarness = setup();
    unavailableHarness.deps.reconcileDesktopActiveAuthSession.mockRejectedValue(new Error('lock busy'));
    const unavailableStart = unavailableHarness.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(unavailableStart).resolves.toMatchObject({ recoveringSession: true });
    unavailableHarness.deps.notifyRenderer.mockClear();

    unavailableHarness.setCredentialEncryptionUnavailable(true);
    unavailableHarness.deps.reconcileDesktopActiveAuthSession.mockRejectedValue(
      new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'unavailable'),
    );
    unavailableHarness.triggerNetworkChange();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(unavailableHarness.state()).toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
    });
    expect(unavailableHarness.credentialStoreHealth.unavailable).toBe(true);
    expect(unavailableHarness.deps.notifyRenderer).toHaveBeenCalled();

    const expiredHarness = setup();
    const expiredStart = expiredHarness.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(expiredStart).resolves.toMatchObject({ recoveringSession: true });
    expiredHarness.deps.notifyRenderer.mockClear();

    expiredHarness.request.mockResolvedValue({
      ok: false,
      status: 401,
      data: { error: { code: 'REFRESH_TOKEN_EXPIRED' } },
    });
    expiredHarness.triggerNetworkChange();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(expiredHarness.state()).toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
    });
    expect(expiredHarness.deps.notifyRenderer).toHaveBeenCalled();

    const undecryptableHarness = setup();
    undecryptableHarness.deps.reconcileDesktopActiveAuthSession.mockRejectedValue(
      new Error('lock busy'),
    );
    const undecryptableStart = undecryptableHarness.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(undecryptableStart).resolves.toMatchObject({ recoveringSession: true });
    undecryptableHarness.deps.notifyRenderer.mockClear();

    undecryptableHarness.deps.reconcileDesktopActiveAuthSession.mockRejectedValue(
      new UndecryptableCredentialError(),
    );
    undecryptableHarness.triggerNetworkChange();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(undecryptableHarness.state()).toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
    });
    expect(undecryptableHarness.credentialStoreHealth.unavailable).toBe(false);
    expect(undecryptableHarness.deps.notifyRenderer).toHaveBeenCalled();
  });

  it('exits cold-start recovery immediately on permanently undecryptable credentials without clearing files or blocking login', async () => {
    const h = setup();
    h.deps.reconcileDesktopActiveAuthSession.mockRejectedValue(new UndecryptableCredentialError());

    await expect(h.start()).resolves.toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
    });
    expect(h.credentialStoreHealth.unavailable).toBe(false);
    expect(h.isNetworkWatchActive()).toBe(false);
    expect(h.clear).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.deps.reconcileDesktopActiveAuthSession).toHaveBeenCalledTimes(1);
    expect(h.request).not.toHaveBeenCalled();
  });

  it.each(['cancel-recovery', 'stop-recovery', 'local-mode'] as const)(
    'ignores a late UndecryptableCredentialError when initial reconcile is superseded by %s',
    async (action) => {
      const h = setup();
      let rejectReconcile!: (error: Error) => void;
      h.deps.reconcileDesktopActiveAuthSession.mockImplementationOnce(
        () => new Promise((_, reject) => { rejectReconcile = reject; }),
      );

      const startup = h.start();
      await vi.advanceTimersByTimeAsync(0);
      if (action === 'cancel-recovery') {
        h.cancelRecovery();
      } else if (action === 'stop-recovery') {
        h.stop();
      } else {
        await h.enterLocalMode();
      }
      h.deps.onStartupFallback.mockClear();
      h.clear.mockClear();

      rejectReconcile(new UndecryptableCredentialError());
      await expect(startup).resolves.toMatchObject({
        isAuthenticated: false,
        recoveringSession: false,
      });
      expect(h.deps.onStartupFallback).not.toHaveBeenCalled();
      expect(h.clear).not.toHaveBeenCalled();
    },
  );

  it('back action stops recovery, clears recoveringSession, preserves credentials, and notifies renderer', async () => {
    const h = setup();
    const startup = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(startup).resolves.toMatchObject({
      isAuthenticated: false,
      recoveringSession: true,
    });
    h.deps.notifyRenderer.mockClear();

    await expect(h.dispatchLoginAction({ type: 'back' })).resolves.toMatchObject({
      success: true,
      state: { step: 'entry' },
    });
    expect(h.state()).toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
    });
    expect(h.isNetworkWatchActive()).toBe(false);
    expect(h.deps.notifyRenderer).toHaveBeenCalledOnce();
    expect(h.saved.session?.refreshToken).toBe('test-refresh');
    expect(h.clear).not.toHaveBeenCalled();
  });

  it('back action supersedes a pending recovery retry without firing a late startup fallback', async () => {
    const h = setup();
    let resolveHungRequest!: (value: unknown) => void;
    h.request.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveHungRequest = resolve;
        }),
    );
    const startup = h.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(startup).resolves.toMatchObject({ recoveringSession: true });
    h.deps.onStartupFallback.mockClear();
    h.deps.notifyRenderer.mockClear();

    const retry = h.reset();
    await vi.advanceTimersByTimeAsync(0);

    await expect(h.dispatchLoginAction({ type: 'back' })).resolves.toMatchObject({
      success: true,
      state: { step: 'entry' },
    });
    expect(h.state()).toMatchObject({ isAuthenticated: false, recoveringSession: false });
    expect(h.deps.notifyRenderer).toHaveBeenCalledOnce();
    h.deps.notifyRenderer.mockClear();

    await vi.advanceTimersByTimeAsync(20_000);
    await expect(retry).resolves.toMatchObject({
      success: false,
      code: 'AUTH_FLOW_SUPERSEDED',
    });
    expect(h.deps.onStartupFallback).not.toHaveBeenCalled();
    expect(h.deps.notifyRenderer).not.toHaveBeenCalled();

    resolveHungRequest({ ok: false, status: 0, data: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.state()).toMatchObject({ isAuthenticated: false, recoveringSession: false });
  });

  it.each(['REFRESH_TOKEN_EXPIRED', 'DEVICE_MISMATCH'])(
    'stops after terminal response %s',
    async (code) => {
      const h = setup();
      h.request.mockResolvedValue({ ok: false, status: 401, data: { error: { code } } });
      await expect(h.start()).resolves.toMatchObject({ isAuthenticated: false });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(h.request).toHaveBeenCalledTimes(1);
      expect(h.clear).toHaveBeenCalledTimes(code === 'REFRESH_TOKEN_EXPIRED' ? 1 : 0);
    },
  );
});

describe('runtime token rejection after an offline backoff', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('requires fresh 401 evidence for every quick attempt and retains its tier across an offline wait', async () => {
    const h = setup(0.5);
    h.activateRuntime();
    await h.runtimeRefresh();
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.request).toHaveBeenCalledTimes(3);
    const longDeadline = Date.now() + h.backoff.remaining(0);
    await h.runtimeRefresh({ serverRejectedToken: true });
    await vi.advanceTimersByTimeAsync(1_000);
    for (let i = 0; i < 4; i++) await h.runtimeRefresh({ serverRejectedToken: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.request).toHaveBeenCalledTimes(4);
    expect(Date.now() + h.backoff.remaining(0)).toBe(longDeadline);

    await vi.advanceTimersByTimeAsync(65_000);
    expect(h.request).toHaveBeenCalledTimes(4);
    expect(Date.now() + h.backoff.runtimeRemaining(0)).toBe(longDeadline);
    await h.runtimeRefresh({ serverRejectedToken: true });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.request).toHaveBeenCalledTimes(5);
    expect(Date.now() + h.backoff.remaining(0)).toBe(longDeadline);

    let finish!: (result: unknown) => void;
    h.request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await h.runtimeRefresh({ serverRejectedToken: true });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.request).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.request).toHaveBeenCalledTimes(6);
    const concurrent = [h.runtimeRefresh(), h.runtimeRefresh({ serverRejectedToken: true })];
    finish({ ok: false, status: 0, data: null });
    await expect(Promise.all(concurrent)).resolves.toEqual([false, false]);
    h.request.mockResolvedValue(h.ok);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(h.request).toHaveBeenCalledTimes(7);
    expect(h.saved.session.refreshToken).toBe('test-rotated');
    expect(h.backoff.remaining(0)).toBe(0);
    expect(h.deps.notifyAccessTokenRefreshed).toHaveBeenCalled();
    expect(h.clear).not.toHaveBeenCalled();
  });

  it.each([503, 0])('keeps Retry-After despite 401s after leaving the quick retry path (status=%s)', async status => {
    const h = setup(0.5);
    h.activateRuntime();
    await h.runtimeRefresh();
    await h.runtimeRefresh({ serverRejectedToken: true });
    await vi.advanceTimersByTimeAsync(1_500);
    const retryAt = Date.now() + 600_000;
    h.request.mockResolvedValue({ ok: false, status, retryAt, data: null });
    await h.runtimeRefresh({ serverRejectedToken: true });
    await vi.advanceTimersByTimeAsync(2_250);
    expect(h.request).toHaveBeenCalledTimes(3);
    const deadline = retryAt + 60_000;
    expect(Date.now() + h.backoff.remaining(0)).toBe(deadline);
    for (let i = 0; i < 5; i++) await h.runtimeRefresh({ serverRejectedToken: true });
    await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
    expect(h.request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.request).toHaveBeenCalledTimes(4);
  });
});

describe('delegated Host owner state', () => {
  it('incidental client 401 cannot sign out the Host or write its credentials', async () => {
    const h = setup();
    const reader = vi.fn(async (): Promise<{ isAuthenticated: boolean; user: { id: string } | null }> => ({ isAuthenticated: true, user: { id: 'host-owner' } }));
    h.hostAuth(reader);
    await h.start();
    const original = structuredClone(h.saved);
    await Promise.all([h.invalidateSession('resource-unauthorized-after-refresh'), h.invalidateSession('account-unavailable')]);
    expect(reader).toHaveBeenCalledTimes(2);
    expect(h.deps.commitVolatileAppSession).toHaveBeenLastCalledWith('cloud', 'host-owner');
    expect(h.saved).toEqual(original);
    expect(h.clear).not.toHaveBeenCalled();
    expect(h.transaction).not.toHaveBeenCalled();
    reader.mockRejectedValueOnce(new Error('offline'));
    await expect(h.invalidateSession('resource-unauthorized-after-refresh')).resolves.toBeUndefined();
    expect(h.deps.commitVolatileAppSession).toHaveBeenLastCalledWith('cloud', 'host-owner');
    reader.mockResolvedValueOnce({ isAuthenticated: false, user: null });
    await h.invalidateSession('resource-unauthorized-after-refresh');
    expect(h.deps.commitVolatileAppSession).toHaveBeenLastCalledWith('signed-out');
    expect(h.saved).toEqual(original);
  });
  it('reports the connected Host device without importing the desktop identity into its history', async () => {
    const h = setup();
    expect(h.getDeviceId()).toBe('test-device');
    h.hostAuth(async () => ({ isAuthenticated: true, user: { id: 'host-owner' }, deviceId: 'service-device' }));
    await h.start();
    expect(h.getDeviceId()).toBe('service-device');
    expect(h.getRetiredDeviceIds()).toEqual([]);
    h.receiveHostAuthState({ isAuthenticated: false, user: null, deviceId: null });
    expect(h.getDeviceId()).toBe('test-device');
  });

  it('commits the remote owner at startup and clears it on a logout event', async () => {
    const h = setup();
    const state = { isAuthenticated: true, user: { id: 'host-owner' } };
    const refreshHost = vi.fn(async () => state);
    h.hostAuth(refreshHost);
    await expect(h.start()).resolves.toEqual(state);
    expect(refreshHost).toHaveBeenCalledOnce();
    expect(h.deps.commitVolatileAppSession).toHaveBeenLastCalledWith('cloud', 'host-owner');
    h.receiveHostAuthState({ isAuthenticated: false, user: null });
    expect(h.deps.commitVolatileAppSession).toHaveBeenLastCalledWith('signed-out');
    expect(h.request).not.toHaveBeenCalled();
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.deps.commitCloudAppSession).not.toHaveBeenCalled();
  });

  it('runtime refresh commits the same owner projection as startup', async () => {
    const h = setup();
    h.hostAuth(async () => ({ isAuthenticated: true, user: { id: 'host-owner' } }));
    await expect(h.runtimeRefresh()).resolves.toBe(true);
    expect(h.deps.commitVolatileAppSession).toHaveBeenCalledWith('cloud', 'host-owner');
  });

  it('replaces hostNotStartedInClientMode with S6 CLIENT_MODE_AUTH_DELEGATED refusal in client mode', async () => {
    const h = setup();
    h.hostAuth(async () => ({ isAuthenticated: false, user: null }));
    h.receiveHostAuthState({ isAuthenticated: false, user: null, hostUnavailable: { reason: 'HOST_DATABASE_UNAVAILABLE' } });

    await expect(h.dispatchLoginAction({ type: 'not-an-action' }))
      .resolves.toMatchObject({ success: false, code: 'CLIENT_MODE_AUTH_DELEGATED', state: null });
    await expect(h.enterLocalMode())
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    expect(h.deps.withAccountFreeOwnerCommit).not.toHaveBeenCalled();
  });

  it('clears per-account main-process state on direct A to B receiveHostAuthState push', () => {
    const h = setup();
    h.hostAuth(async () => ({ isAuthenticated: true, user: { id: 'owner-a' } }));
    h.receiveHostAuthState({ isAuthenticated: true, user: { id: 'owner-a' } });
    h.seedStalePerAccountState();
    h.deps.canaryFlagStore.clear.mockClear();
    h.deps.notifyRenderer.mockClear();
    h.deps.notifyAuthListeners.mockClear();

    h.receiveHostAuthState({ isAuthenticated: true, user: { id: 'owner-b' } });

    expect(h.inspectPerAccountState()).toMatchObject({
      currentUser: null,
      accessToken: null,
      pendingAuthRealm: null,
      pendingAccountToken: null,
      pendingAccountRefreshToken: null,
      pendingAccountMemberships: [],
      confirmedAccountDeletionCredential: null,
      accountDeletionRestoredNoticePending: false,
      loginFlowState: null,
      delegatedAuthState: { isAuthenticated: true, user: { id: 'owner-b' } },
    });
    expect(h.deps.canaryFlagStore.clear).toHaveBeenCalledOnce();
    expect(h.deps.commitVolatileAppSession).toHaveBeenLastCalledWith('cloud', 'owner-b');
    expect(h.deps.notifyRenderer).toHaveBeenCalledOnce();
    expect(h.deps.notifyAuthListeners).toHaveBeenCalledOnce();
  });

  it('signs in and skips sign-in as before outside client mode', async () => {
    const h = setup();
    await expect(h.dispatchLoginAction({ type: 'not-an-action' }))
      .resolves.toMatchObject({ success: false, code: 'INVALID_AUTH_ACTION' });
    const documentCurrent = () => true;
    await h.enterLocalMode(documentCurrent);
    expect(h.deps.withAccountFreeOwnerCommit).toHaveBeenCalledOnce();
    expect(h.deps.withAccountFreeOwnerCommit).toHaveBeenCalledWith(expect.objectContaining({
      nextMode: 'local', validateBeforeCommit: documentCurrent,
    }));
  });

  it('rejects an event without explicit Host mode', () => {
    const h = setup();
    expect(() => h.receiveHostAuthState({ isAuthenticated: true, user: { id: 'foreign' } }))
      .toThrow('explicit client mode');
    expect(h.deps.commitVolatileAppSession).not.toHaveBeenCalled();
  });

  it('S6 second line of defense refuses every local auth write and owner commit in client mode', async () => {
    const guardNames = new Set([
      'assertNotClientModeLocalAuthWrite',
      'writeSafe',
      'writeAtomicSafeCiphertext',
      'writeAtomicSafe',
      'removeAtomicSafeOrThrow',
      'removeSafe',
      'commitWithClearedAccountDeletionReceipt',
      'removeSafeIfUnchanged',
      'writePersistedAuthSession',
      'writeAuthAccountVault',
      'transactAuthAccountVault',
      'clearAuthAccountVault',
      'persistLogoutTombstoneOnly',
      'withCloudOwnerCommit',
      'withAccountFreeOwnerCommit',
      'syncSavedAccounts',
      'switchSavedAccount',
      'beginAddAccountLogin',
      'completeLogin',
      'enterLocalMode',
      'exitLocalMode',
      'dispatchLoginAction',
      'logout',
    ]);
    const guardParts = source.statements
      .filter((node) => ts.isFunctionDeclaration(node) && guardNames.has(node.name?.text ?? ''))
      .map((node) => node.getText(source).replace(/^export /, ''));
    const guardCompiled = ts.transpileModule(`
let authRefreshOverride = async () => ({ isAuthenticated: true, user: { id: 'host' } });
let activeAuthRealm = 'global';
let loginFlowEpoch = 0;
${guardParts.join('\n')}
return {
  writeSafe,
  writeAtomicSafeCiphertext,
  writeAtomicSafe,
  removeAtomicSafeOrThrow,
  removeSafe,
  commitWithClearedAccountDeletionReceipt,
  removeSafeIfUnchanged,
  writePersistedAuthSession,
  writeAuthAccountVault,
  transactAuthAccountVault,
  clearAuthAccountVault,
  persistLogoutTombstoneOnly,
  withCloudOwnerCommit,
  withAccountFreeOwnerCommit,
  syncSavedAccounts,
  switchSavedAccount,
  beginAddAccountLogin,
  completeLogin,
  enterLocalMode,
  exitLocalMode,
  dispatchLoginAction,
  logout,
};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const fsStub = {
      writeFileSync: vi.fn(),
      unlinkSync: vi.fn(),
      statSync: vi.fn(),
      readFileSync: vi.fn(),
      mkdirSync: vi.fn(),
    };
    const atomicWriteFileSync = vi.fn();
    const withCrossProcessLock = vi.fn(async () => undefined);
    const withGhostSkillProjectionOwnerCommit = vi.fn(async () => undefined);
    const assertInstanceAuthMutationAllowed = vi.fn();
    const isCredentialEncryptionAvailable = vi.fn(() => true);
    const guarded = new Function(
      'AuthApiError', 'fs', 'path', 'SAFE_STORAGE_DIR', 'atomicWriteFileSync',
      'isCredentialEncryptionAvailable', 'withCrossProcessLock',
      'withGhostSkillProjectionOwnerCommit', 'assertInstanceAuthMutationAllowed',
      guardCompiled,
    )(
      AuthApiError, fsStub, { join: (...p: string[]) => p.join('/') }, () => '/tmp/unused',
      atomicWriteFileSync, isCredentialEncryptionAvailable, withCrossProcessLock,
      withGhostSkillProjectionOwnerCommit, assertInstanceAuthMutationAllowed,
    );

    expect(() => guarded.writeSafe('k', 'v'))
      .toThrow(expect.objectContaining({ code: 'CLIENT_MODE_AUTH_DELEGATED' }));
    expect(() => guarded.writeAtomicSafeCiphertext('k', 'ct'))
      .toThrow(expect.objectContaining({ code: 'CLIENT_MODE_AUTH_DELEGATED' }));
    expect(() => guarded.writeAtomicSafe('k', 'v'))
      .toThrow(expect.objectContaining({ code: 'CLIENT_MODE_AUTH_DELEGATED' }));
    expect(() => guarded.removeAtomicSafeOrThrow('k'))
      .toThrow(expect.objectContaining({ code: 'CLIENT_MODE_AUTH_DELEGATED' }));
    expect(() => guarded.removeSafe('k'))
      .toThrow(expect.objectContaining({ code: 'CLIENT_MODE_AUTH_DELEGATED' }));
    expect(() => guarded.commitWithClearedAccountDeletionReceipt(() => {}))
      .toThrow(expect.objectContaining({ code: 'CLIENT_MODE_AUTH_DELEGATED' }));
    expect(() => guarded.removeSafeIfUnchanged('k', 'v'))
      .toThrow(expect.objectContaining({ code: 'CLIENT_MODE_AUTH_DELEGATED' }));
    expect(() => guarded.writePersistedAuthSession('tok', 'global'))
      .toThrow(expect.objectContaining({ code: 'CLIENT_MODE_AUTH_DELEGATED' }));
    expect(() => guarded.writeAuthAccountVault({ version: 2, activeAccountKey: null, resources: {}, passports: {}, loggedOutAccountKeys: [] }))
      .toThrow(expect.objectContaining({ code: 'CLIENT_MODE_AUTH_DELEGATED' }));
    await expect(guarded.transactAuthAccountVault(() => undefined))
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    await expect(guarded.clearAuthAccountVault())
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    await expect(guarded.persistLogoutTombstoneOnly('["global","a"]'))
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    await expect(guarded.withCloudOwnerCommit({ previousOwnerId: null, nextOwnerId: 'a', prepareTransition: async () => {}, commit: () => {} }))
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    await expect(guarded.withAccountFreeOwnerCommit({ reason: 'test', nextMode: 'signed-out' }))
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    await expect(guarded.syncSavedAccounts())
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    await expect(guarded.switchSavedAccount('["global","a"]'))
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    await expect(guarded.beginAddAccountLogin())
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    await expect(guarded.completeLogin({ status: 'ok', accessToken: 'a', refreshToken: 'r', membership: { id: 'a' } }))
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    await expect(guarded.enterLocalMode())
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    await expect(guarded.exitLocalMode())
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });
    await expect(guarded.dispatchLoginAction({ type: 'reset' }))
      .resolves.toMatchObject({ success: false, code: 'CLIENT_MODE_AUTH_DELEGATED', state: null });
    await expect(guarded.logout())
      .rejects.toMatchObject({ code: 'CLIENT_MODE_AUTH_DELEGATED' });

    expect(fsStub.writeFileSync).not.toHaveBeenCalled();
    expect(fsStub.unlinkSync).not.toHaveBeenCalled();
    expect(atomicWriteFileSync).not.toHaveBeenCalled();
    expect(isCredentialEncryptionAvailable).not.toHaveBeenCalled();
    expect(withCrossProcessLock).not.toHaveBeenCalled();
    expect(withGhostSkillProjectionOwnerCommit).not.toHaveBeenCalled();
    expect(assertInstanceAuthMutationAllowed).not.toHaveBeenCalled();
  });
});

describe('a login the Host renewed, then used by the desktop', () => {
  const hostRefreshModule = '../../../../host/src/auth/refresh.mjs';
  type RefreshHostSession = (deps: Record<string, unknown>) => Promise<unknown>;
  let refreshHostSession: RefreshHostSession;
  beforeEach(async () => {
    ({ refreshHostSession } = (await import(/* @vite-ignore */ hostRefreshModule)) as { refreshHostSession: RefreshHostSession });
    vi.useFakeTimers();
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  const membership = { id: 'original', kind: 'personal', role: 'owner', displayName: 'Fixture', email: null,
    orgId: null, orgName: null, passportId: 'passport-original' };

  function fakeServer() {
    let current = 'test-refresh';
    let next = 0;
    const rotate = (token: string) => {
      if (token !== current) return null;
      current = `rotated-${++next}`;
      return { accessToken: `access-${next}`, refreshToken: current, membership };
    };
    return {
      current: () => current,
      desktop: async (token: string) => {
        const pair = rotate(token);
        return pair ? { ok: true, status: 200, data: pair }
          : { ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN', message: 'rotated' } } };
      },
      client: {
        refresh: async (token: string) => {
          const pair = rotate(token);
          if (!pair) throw new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'rotated');
          return pair;
        },
      },
    };
  }

  async function hostRenews(h: ReturnType<typeof setup>, server: ReturnType<typeof fakeServer>, times: number) {
    const store = {
      read: (key: string) => {
        if (key === AUTH_SESSION_KEY) return h.saved.session ? serializeAuthSessionRecord(h.saved.session.realm, h.saved.session.refreshToken) : null;
        if (key === AUTH_ACCOUNT_VAULT_KEY) return JSON.stringify({ version: 1, passports: {}, ...h.vault });
        return null;
      },
      write: (key: string, raw: string) => {
        if (key === AUTH_SESSION_KEY) {
          const record = parseAuthSessionRecord(raw)!;
          h.saved.session = { version: 1, realm: record.realm, refreshToken: record.refreshToken };
        } else if (key === AUTH_ACCOUNT_VAULT_KEY) {
          const next = JSON.parse(raw);
          h.vault.activeAccountKey = next.activeAccountKey;
          h.vault.resources = next.resources;
        } else throw new Error(`unexpected Host write ${key}`);
      },
    };
    for (let i = 0; i < times; i++) {
      await refreshHostSession({ store, refresh: server.client.refresh, withVaultLock: (task: () => unknown) => task(),
        buildRegion: 'global', sleep: async () => {} });
    }
  }

  it('scenario 1: switching back to the account from its vault copy still works after Host renewals', async () => {
    const server = fakeServer();
    const h = setup();
    await hostRenews(h, server, 3);
    expect(h.vault.resources[ORIGINAL_KEY].refreshToken).toBe('rotated-3');
    const pair = await h.renewSavedAccount({
      client: server.client, accountKey: ORIGINAL_KEY, realm: 'global',
      metadata: { membershipId: 'original', passportId: 'passport-original' },
      initialRefreshToken: h.vault.resources[ORIGINAL_KEY].refreshToken,
    });
    expect(pair).toMatchObject({ refreshToken: 'rotated-4', membership: { id: 'original' } });
    expect(h.vault.resources[ORIGINAL_KEY].refreshToken).toBe('rotated-4');
    expect(server.current()).toBe('rotated-4');
  });

  it('scenario 2: the desktop cold start after Host renewals finds v1 and the vault current', async () => {
    const server = fakeServer();
    const h = setup();
    h.request.mockImplementation((token: unknown) => server.desktop(String(token)));
    await hostRenews(h, server, 3);
    expect([h.saved.session.refreshToken, h.vault.resources[ORIGINAL_KEY].refreshToken]).toEqual(['rotated-3', 'rotated-3']);
    await expect(h.start()).resolves.toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(h.request).toHaveBeenCalledTimes(1);
    expect([h.saved.session.refreshToken, h.vault.resources[ORIGINAL_KEY].refreshToken]).toEqual(['rotated-4', 'rotated-4']);
  });

  it('an account signed in only on the Host is taken over by the desktop cold start, which claims the empty vault', async () => {
    const server = fakeServer();
    const h = setup();
    h.vault.activeAccountKey = null;
    h.vault.resources = {};
    h.request.mockImplementation((token: unknown) => server.desktop(String(token)));
    await hostRenews(h, server, 2);
    expect(h.saved.session.refreshToken).toBe('rotated-2');
    expect(h.vault.resources).toEqual({});
    await expect(h.start()).resolves.toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(h.vault.activeAccountKey).toBe(ORIGINAL_KEY);
    expect([h.saved.session.refreshToken, h.vault.resources[ORIGINAL_KEY].refreshToken]).toEqual(['rotated-3', 'rotated-3']);
  });
});

describe('the saved-account vault after a Host renewal', () => {
  const hostRefreshModule = '../../../../host/src/auth/refresh.mjs';
  const vaultNames = new Set([
    'assertNotClientModeLocalAuthWrite',
    'readAuthAccountVault', 'readAuthAccountLogoutTombstones', 'writeAuthAccountVault',
    'writeAuthAccountLogoutTombstones', 'emptyAuthAccountVault', 'writePassportSessionToVault',
    'isStoredAccountMetadata', 'savedAccountSummaries', 'accountSummaryFromMetadata', 'listSavedAccounts',
    'metadataFromMembership', 'accountVaultKey', 'passportVaultKey',
  ]);
  const vaultParts = source.statements
    .filter((node) => (ts.isFunctionDeclaration(node) && vaultNames.has(node.name?.text ?? ''))
      || (ts.isVariableStatement(node) && node.declarationList.declarations
        .some((d) => d.name.getText(source) === 'AUTH_ACCOUNT_LOGOUT_TOMBSTONES_VERSION')))
    .map((node) => node.getText(source).replace(/^export /, '')
    .replace('function refreshPassportSessionSingleFlight(', 'function productionRefreshPassportSessionSingleFlight(')
    .replace('function readStoredRefreshTokenCandidates(', 'function productionReadStoredRefreshTokenCandidates('));
  const vaultCompiled = ts.transpileModule(`
let currentUser = { id: 'member-a' };
let authRefreshOverride = null;
const activeAuthRealm = 'global';
const isPassiveSharedUserDataInstance = () => false;
${vaultParts.join('\n')}
return { readAuthAccountVault, writeAuthAccountVault, emptyAuthAccountVault, writePassportSessionToVault, listSavedAccounts };
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

  const records = new Map<string, string>();
  const desktop = new Function(
    'readAtomicSafe', 'isAtomicPersistedSecretAbsent', 'writeAtomicSafe', 'removeAtomicSafeOrThrow',
    'readAtomicSafeCiphertext', 'writeAtomicSafeCiphertext', 'logUnreadableEncryptedRecord', 'log', 'AuthApiError',
    'AUTH_ACCOUNT_VAULT_KEY', 'AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY', 'AUTH_ACCOUNT_VAULT_VERSION',
    'parseDesktopAccountKey', 'reconcileSavedAccountMetadata', 'loggedOutAccountKeySet', 'writeResourceSessionToVault',
    vaultCompiled,
  )(
    (key: string) => records.get(key) ?? null, (key: string) => !records.has(key),
    (key: string, value: string) => { records.set(key, value); return true; }, (key: string) => { records.delete(key); },
    () => null, () => false, () => undefined, { warn: () => undefined }, AuthApiError,
    AUTH_ACCOUNT_VAULT_KEY, AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, AUTH_ACCOUNT_VAULT_VERSION,
    parseDesktopAccountKey, reconcileSavedAccountMetadata, loggedOutAccountKeySet, writeResourceSessionToVault,
  );

  const member = (id: string, displayName: string) => ({ id, passportId: 'passport-1', kind: 'personal' as const, role: 'owner' as const,
    displayName, email: `${id}@example.invalid`, avatarUrl: null, orgId: null, orgName: null, orgLogoUrl: null });
  const keyOf = (id: string) => accountVaultKey('global', id);

  it('keeps every other account, the passport, unknown fields and the tombstones byte for byte', async () => {
    const { refreshHostSession } = (await import(/* @vite-ignore */ hostRefreshModule)) as {
      refreshHostSession: (deps: Record<string, unknown>) => Promise<unknown> };
    records.clear();
    const vault = desktop.emptyAuthAccountVault();
    vault.loggedOutAccountKeys = [keyOf('member-c')];
    writeResourceSessionToVault(vault, { accessToken: 'a', refreshToken: 'a-token', membership: member('member-a', 'A') },
      'global', 'passport-1', { lastUsedAt: 200 });
    writeResourceSessionToVault(vault, { accessToken: 'b', refreshToken: 'b-token', membership: member('member-b', 'B') },
      'global', 'passport-1', { markActive: false, lastUsedAt: 100 });
    desktop.writePassportSessionToVault(vault, { realm: 'global', passportId: 'passport-1', accountRefreshToken: 'passport-token',
      memberships: [member('member-a', 'A'), member('member-b', 'B'), member('member-c', 'C')] });
    expect(desktop.writeAuthAccountVault(vault)).toBe(true);
    const written = JSON.parse(records.get(AUTH_ACCOUNT_VAULT_KEY)!);
    written.laterTopLevelField = { kept: true };
    written.resources[keyOf('member-b')].laterResourceField = 'kept';
    records.set(AUTH_ACCOUNT_VAULT_KEY, JSON.stringify(written));
    records.set(AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'a-token'));
    const vaultBefore = records.get(AUTH_ACCOUNT_VAULT_KEY)!;
    const tombstonesBefore = records.get(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
    expect(JSON.parse(tombstonesBefore!).accountKeys).toEqual([keyOf('member-c')]);
    const accountsBefore = desktop.listSavedAccounts().accounts;
    expect(accountsBefore.map((account: { accountKey: string }) => account.accountKey)).toEqual([keyOf('member-a'), keyOf('member-b')]);

    await refreshHostSession({
      store: { read: (key: string) => records.get(key) ?? null, write: (key: string, value: string) => records.set(key, value) },
      refresh: async (token: string) => {
        expect(token).toBe('a-token');
        return { accessToken: 'access', refreshToken: 'a-rotated', membership: { ...member('member-a', 'A renamed') } };
      },
      withVaultLock: (task: () => unknown) => task(), buildRegion: 'global',
    });

    const after = JSON.parse(records.get(AUTH_ACCOUNT_VAULT_KEY)!);
    const renewed = after.resources[keyOf('member-a')];
    expect(renewed.refreshToken).toBe('a-rotated');
    expect(renewed.metadata.displayName).toBe('A renamed');
    const expected = JSON.parse(vaultBefore);
    Object.assign(expected.resources[keyOf('member-a')],
      { refreshToken: renewed.refreshToken, metadata: renewed.metadata, lastUsedAt: renewed.lastUsedAt });
    expect(records.get(AUTH_ACCOUNT_VAULT_KEY)).toBe(JSON.stringify(expected));
    expect(after.laterTopLevelField).toEqual({ kept: true });
    expect(after.resources[keyOf('member-b')]).toMatchObject({ refreshToken: 'b-token', laterResourceField: 'kept' });
    expect(Object.values(after.passports)).toMatchObject([{ accountRefreshToken: 'passport-token' }]);
    expect(records.get(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY)).toBe(tombstonesBefore);

    const readBack = desktop.readAuthAccountVault();
    expect(readBack.activeAccountKey).toBe(keyOf('member-a'));
    expect(readBack.resources[keyOf('member-a')].refreshToken).toBe('a-rotated');
    expect(readBack.loggedOutAccountKeys).toEqual([keyOf('member-c')]);
    expect(desktop.listSavedAccounts().accounts.map((account: { accountKey: string; isCurrent: boolean }) =>
      [account.accountKey, account.isCurrent])).toEqual(accountsBefore.map((account: { accountKey: string; isCurrent: boolean }) =>
      [account.accountKey, account.isCurrent]));
  });
});

describe('active Passport recovery after an uncertain Resource rotation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  function recoverySetup() {
    const h = setup();
    h.activateRuntime();
    h.vault.resources[ORIGINAL_KEY].metadata = {
      membershipId: 'original',
      passportId: 'passport-original',
      kind: 'personal',
    };
    h.vault.passports = {
      [passportVaultKey('global', 'passport-original')]: { passportId: 'passport-original' },
    };
    const exchange = h.authClient.exchangeAccountMembership;
    return { h, exchange };
  }

  async function rejectAfterLoss(h: ReturnType<typeof setup>) {
    await h.runtimeRefresh();
    h.request.mockResolvedValue({
      ok: false,
      status: 401,
      data: { error: { code: 'INVALID_REFRESH_TOKEN' } },
    });
    await vi.advanceTimersByTimeAsync(61_250);
  }

  it.each([['runtime', 'legacy'], ['cold-start', 'legacy'], ['cold-start', 'projection']] as const)('keeps active uncertainty when a candidate also loses its response (%s/%s)', async (phase, target) => {
    const { h } = recoverySetup();
    const fresh = phase === 'runtime' ? h : setup();
    fresh.vault.resources[ORIGINAL_KEY].metadata = h.vault.resources[ORIGINAL_KEY].metadata;
    fresh.vault.passports = h.vault.passports;
    fresh.useProductionCandidates();
    const seen = new Set<unknown>();
    fresh.request.mockImplementation(async (token: unknown) => {
      if (!seen.has(token)) {
        seen.add(token);
        if (target === 'projection') fresh.saved.session.refreshToken = 'test-other-candidate';
        else fresh.deps.readSafe.mockReturnValue('test-other-candidate');
        return { ok: false, status: 0, data: null };
      }
      return { ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } } };
    });
    if (phase === 'runtime') await fresh.runtimeRefresh();
    else void fresh.start();
    await vi.advanceTimersByTimeAsync(185_000);
    expect(fresh.request.mock.calls.map(([token]: unknown[]) => token)).toEqual(target === 'projection'
      ? ['test-refresh', 'test-other-candidate', 'test-other-candidate', 'test-refresh']
      : ['test-refresh', 'test-refresh', 'test-other-candidate', 'test-refresh', 'test-other-candidate']);
    expect(fresh.authClient.exchangeAccountMembership).toHaveBeenCalledWith('test-passport-access', 'original');
    expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
    expect(fresh.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
  });

  it.each([
    ['runtime', 'MEMBERSHIP_DISABLED', 'legacy'], ['cold-start', 'MEMBERSHIP_DISABLED', 'legacy'],
    ['runtime', 'REFRESH_TOKEN_EXPIRED', 'legacy'], ['cold-start', 'REFRESH_TOKEN_EXPIRED', 'legacy'],
    ['cold-start', 'MEMBERSHIP_DISABLED', 'projection'], ['cold-start', 'REFRESH_TOKEN_EXPIRED', 'projection'],
  ] as const)('recovers an INVALID active owner after a candidate returns %s/%s/%s', async (phase, code, target) => {
    const { h } = recoverySetup();
    const fresh = phase === 'runtime' ? h : setup();
    fresh.vault.resources[ORIGINAL_KEY].metadata = h.vault.resources[ORIGINAL_KEY].metadata;
    fresh.vault.passports = h.vault.passports;
    fresh.useProductionCandidates();
    let first = true;
    fresh.request.mockImplementation(async (token: unknown) => {
      if (first) { first = false; return { ok: false, status: 0, data: null }; }
      if (target === 'projection') fresh.saved.session.refreshToken = 'test-other-candidate';
      else fresh.deps.readSafe.mockReturnValue('test-other-candidate');
      return { ok: false, status: 401, data: { error: { code: token === 'test-refresh' ? 'INVALID_REFRESH_TOKEN' : code } } };
    });
    if (phase === 'runtime') await fresh.runtimeRefresh();
    else void fresh.start();
    await vi.advanceTimersByTimeAsync(62_500);
    expect(fresh.request.mock.calls.map(([token]: unknown[]) => token)).toEqual([
      'test-refresh', 'test-refresh', 'test-other-candidate',
    ]);
    expect(fresh.authClient.exchangeAccountMembership).toHaveBeenCalledWith('test-passport-access', 'original');
    expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
    expect(fresh.deps.expireRuntimeAuth).not.toHaveBeenCalled();
    expect(fresh.clear).not.toHaveBeenCalled();
  });

  it.each([
    ['MEMBERSHIP_DISABLED', false], ['REFRESH_TOKEN_EXPIRED', false], ['INVALID_REFRESH_TOKEN', false],
    ['MEMBERSHIP_DISABLED', true], ['REFRESH_TOKEN_EXPIRED', true],
  ] as const)('keeps the active rejection across a candidate outage (%s, active responds again=%s)', async (code, activeRespondsAgain) => {
    const { h } = recoverySetup();
    const fresh = setup();
    fresh.vault.resources[ORIGINAL_KEY].metadata = h.vault.resources[ORIGINAL_KEY].metadata;
    fresh.vault.passports = h.vault.passports;
    fresh.useProductionCandidates();
    fresh.deps.readActiveVaultRefreshCandidate.mockReturnValue({
      accountKey: ORIGINAL_KEY, realm: 'global', refreshToken: 'test-refresh',
    });
    let activeCalls = 0, candidateCalls = 0;
    fresh.request.mockImplementation(async (token: unknown) => {
      if (token === 'test-refresh') {
        activeCalls++;
        if (activeCalls === 1) return { ok: false, status: 0, data: null };
        if (activeCalls === 2) {
          fresh.saved.session.refreshToken = 'test-other-candidate';
          return { ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } } };
        }
        return { ok: false, status: 401, data: { error: { code } } };
      }
      candidateCalls++;
      if (candidateCalls === 1) {
        if (activeRespondsAgain) fresh.saved.session.refreshToken = 'test-refresh';
        return { ok: false, status: 0, data: null };
      }
      return { ok: false, status: 401, data: { error: { code } } };
    });
    void fresh.start();
    await vi.advanceTimersByTimeAsync(185_000);
    expect(fresh.request.mock.calls.map(([token]: unknown[]) => token)).toEqual([
      'test-refresh', 'test-refresh', 'test-other-candidate',
      activeRespondsAgain ? 'test-refresh' : 'test-other-candidate',
    ]);
    if (activeRespondsAgain) {
      expect(fresh.deps.refreshPassportSessionSingleFlight).not.toHaveBeenCalled();
      expect(fresh.clear).toHaveBeenCalled();
    } else {
      expect(fresh.authClient.exchangeAccountMembership).toHaveBeenCalledWith('test-passport-access', 'original');
      expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
      expect(fresh.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
      expect(fresh.clear).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['MEMBERSHIP_DISABLED', false], ['REFRESH_TOKEN_EXPIRED', false],
    ['MEMBERSHIP_DISABLED', true], ['REFRESH_TOKEN_EXPIRED', true],
  ] as const)('retains runtime rejection across candidate outage (%s, active responds again=%s)', async (code, activeRespondsAgain) => {
    const { h } = recoverySetup();
    h.useProductionCandidates();
    let activeCalls = 0, candidateCalls = 0;
    h.request.mockImplementation(async (token: unknown) => {
      if (token === 'test-refresh') {
        activeCalls++;
        if (activeCalls === 1) return { ok: false, status: 0, data: null };
        if (activeCalls === 2) {
          h.saved.session.refreshToken = 'test-other-candidate';
          return { ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } } };
        }
        return { ok: false, status: 401, data: { error: { code } } };
      }
      candidateCalls++;
      if (candidateCalls === 1) {
        if (activeRespondsAgain) h.saved.session.refreshToken = 'test-refresh';
        return { ok: false, status: 0, data: null };
      }
      return { ok: false, status: 401, data: { error: { code } } };
    });
    await h.runtimeRefresh();
    await vi.advanceTimersByTimeAsync(185_000);
    expect(h.request.mock.calls.map(([token]: unknown[]) => token)).toEqual([
      'test-refresh', 'test-refresh', 'test-other-candidate',
      activeRespondsAgain ? 'test-refresh' : 'test-other-candidate',
    ]);
    if (activeRespondsAgain) {
      expect(h.deps.expireRuntimeAuth).toHaveBeenCalled();
      expect(h.authClient.exchangeAccountMembership).not.toHaveBeenCalled();
    } else {
      expect(h.deps.expireRuntimeAuth).not.toHaveBeenCalled();
      expect(h.vault.activeAccountKey).toBe(ORIGINAL_KEY);
      expect(h.vault.resources[ORIGINAL_KEY].refreshToken).toBe('test-refresh');
      expect(h.authClient.exchangeAccountMembership).not.toHaveBeenCalled();
      h.saved.session.refreshToken = 'test-refresh';
      await vi.advanceTimersByTimeAsync(500_000);
      expect(h.authClient.exchangeAccountMembership).toHaveBeenCalledWith('test-passport-access', 'original');
      expect(h.saved.session?.refreshToken).toBe('test-rotated');
      expect(h.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    }
  });

  it.each(['MEMBERSHIP_DISABLED', 'REFRESH_TOKEN_EXPIRED'] as const)('revokes old runtime rejection when projection changes during a newer %s', async code => {
    const { h } = recoverySetup();
    h.useProductionCandidates();
    let activeCalls = 0, candidateCalls = 0;
    h.request.mockImplementation(async (token: unknown) => {
      if (token === 'test-refresh') {
        activeCalls++;
        if (activeCalls === 1) return { ok: false, status: 0, data: null };
        h.saved.session.refreshToken = 'test-other-candidate';
        return { ok: false, status: 401, data: { error: {
          code: activeCalls === 2 ? 'INVALID_REFRESH_TOKEN' : code,
        } } };
      }
      candidateCalls++;
      if (candidateCalls === 1) {
        h.saved.session.refreshToken = 'test-refresh';
        return { ok: false, status: 0, data: null };
      }
      return { ok: false, status: 401, data: { error: { code: 'REFRESH_TOKEN_EXPIRED' } } };
    });
    await h.runtimeRefresh();
    await vi.advanceTimersByTimeAsync(185_000);
    expect(h.request.mock.calls.map(([token]: unknown[]) => token)).toEqual([
      'test-refresh', 'test-refresh', 'test-other-candidate', 'test-refresh',
    ]);
    expect(h.saved.session?.refreshToken).toBe('test-other-candidate');
    expect(h.deps.expireRuntimeAuth).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250_000);
    expect(h.request).toHaveBeenLastCalledWith('test-other-candidate', 'global');
    expect(h.authClient.exchangeAccountMembership).not.toHaveBeenCalled();
    h.saved.session = { version: 1, realm: 'global', refreshToken: 'test-refresh' };
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.authClient.exchangeAccountMembership).not.toHaveBeenCalled();
    expect(h.deps.expireRuntimeAuth).toHaveBeenCalled();
  });

  it.each(['MEMBERSHIP_DISABLED', 'REFRESH_TOKEN_EXPIRED'] as const)('does not reinterpret the active owner\'s own %s as INVALID', async code => {
    const { h } = recoverySetup();
    await h.runtimeRefresh();
    h.request.mockResolvedValue({ ok: false, status: 401, data: { error: { code } } });
    await vi.advanceTimersByTimeAsync(62_500);
    expect(h.deps.refreshPassportSessionSingleFlight).not.toHaveBeenCalled();
    expect(h.deps.expireRuntimeAuth).toHaveBeenCalled();
  });

  it('restores and persists the original account instead of expiring a recoverable login', async () => {
    const { h, exchange } = recoverySetup();
    await rejectAfterLoss(h);
    expect(exchange).toHaveBeenCalledWith('test-passport-access', 'original');
    expect(h.saved.session?.refreshToken).toBe('test-rotated');
    expect(h.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(h.deps.expireRuntimeAuth).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps the account when the add-account lifecycle cancels recovery (rejected=%s)', async rejected => {
    const { h, exchange } = recoverySetup();
    h.deps.refreshPassportSessionSingleFlight.mockImplementationOnce(async () => {
      h.cancelRecovery();
      if (rejected) throw new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'rejected');
      return { accountToken: 'test-passport-access' };
    });
    await rejectAfterLoss(h);
    expect(exchange).not.toHaveBeenCalled();
    expect(h.saved.session?.refreshToken).toBe('test-refresh');
    expect(h.deps.expireRuntimeAuth).not.toHaveBeenCalled();
    expect(h.backoff.remaining(0)).toBeGreaterThan(0);
  });

  it('honors the Passport recovery server cooldown without expiring or re-requesting', async () => {
    const { h, exchange } = recoverySetup();
    h.deps.refreshPassportSessionSingleFlight.mockRejectedValueOnce(
      new AuthApiError('AUTH_REQUEST_FAILED', 503, 'busy', Date.now() + 600_000),
    );
    await rejectAfterLoss(h);
    expect(exchange).not.toHaveBeenCalled();
    expect(h.deps.expireRuntimeAuth).not.toHaveBeenCalled();
    const count = h.request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500_000);
    expect(h.request).toHaveBeenCalledTimes(count);
    expect(h.saved.session?.refreshToken).toBe('test-refresh');
  });

  it.each(['runtime', 'cold-start'] as const)('resumes pending Passport recovery without replaying a dead Resource (%s)', async phase => {
    const { h } = recoverySetup();
    const fresh = phase === 'runtime' ? h : setup();
    if (phase === 'cold-start') {
      fresh.vault.resources[ORIGINAL_KEY].metadata = h.vault.resources[ORIGINAL_KEY].metadata;
      fresh.vault.passports = h.vault.passports;
    }
    fresh.deps.refreshPassportSessionSingleFlight.mockRejectedValueOnce(
      new AuthApiError('AUTH_REQUEST_FAILED', 503, 'busy', Date.now() + 180_000),
    );
    if (phase === 'runtime') await rejectAfterLoss(fresh);
    else {
      void fresh.start();
      await vi.advanceTimersByTimeAsync(1);
      fresh.request.mockResolvedValue({ ok: false, status: 401,
        data: { error: { code: 'INVALID_REFRESH_TOKEN' } } });
      await vi.advanceTimersByTimeAsync(61_250);
    }
    expect(fresh.deps.refreshPassportSessionSingleFlight).toHaveBeenCalledTimes(1);
    const resourceRequests = fresh.request.mock.calls.length;
    fresh.request.mockResolvedValue({ ok: false, status: 0, data: null });
    await vi.advanceTimersByTimeAsync(122_500);
    expect(fresh.deps.refreshPassportSessionSingleFlight).toHaveBeenCalledTimes(2);
    expect(fresh.request).toHaveBeenCalledTimes(resourceRequests);
    expect(fresh.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
  });

  it.each(['inactive', 'discarded'] as const)('preserves pending active recovery after a compatibility rotation commits %s', async commit => {
    const { h } = recoverySetup();
    const fresh = setup();
    fresh.vault.resources[ORIGINAL_KEY].metadata = h.vault.resources[ORIGINAL_KEY].metadata;
    fresh.vault.passports = h.vault.passports;
    const otherKey = accountVaultKey('global', 'other');
    fresh.vault.resources[otherKey] = { realm: 'global', refreshToken: 'test-other', metadata: {
      membershipId: 'other', passportId: 'passport-other', kind: 'personal',
    } };
    fresh.useProductionCandidates();
    fresh.deps.readActiveVaultRefreshCandidate.mockImplementation(() => ({
      accountKey: ORIGINAL_KEY, realm: 'global', refreshToken: fresh.vault.resources[ORIGINAL_KEY].refreshToken,
    }));
    fresh.deps.refreshPassportSessionSingleFlight.mockRejectedValueOnce(
      new AuthApiError('AUTH_REQUEST_FAILED', 503, 'busy', Date.now() + 180_000),
    );
    void fresh.start();
    await vi.advanceTimersByTimeAsync(1);
    fresh.request.mockResolvedValue({ ok: false, status: 401,
      data: { error: { code: 'INVALID_REFRESH_TOKEN' } } });
    await vi.advanceTimersByTimeAsync(61_250);
    expect(fresh.deps.refreshPassportSessionSingleFlight).toHaveBeenCalledTimes(1);
    const previousRequests = fresh.request.mock.calls.length;
    fresh.saved.session.refreshToken = 'test-other';
    fresh.request.mockImplementation(async (token: unknown) => {
      if (token === 'test-other') {
        if (commit === 'discarded') fresh.vault.resources[otherKey].refreshToken = 'test-other-concurrent';
        return { ...fresh.ok, data: { ...fresh.ok.data, refreshToken: 'test-other-rotated',
          membership: { id: 'other', kind: 'personal', passportId: 'passport-other' } } };
      }
      return { ok: false, status: 0, data: null };
    });
    await vi.advanceTimersByTimeAsync(122_500);
    expect(fresh.vault.resources[otherKey].refreshToken).toBe(
      commit === 'inactive' ? 'test-other-rotated' : 'test-other-concurrent',
    );
    expect(fresh.deps.refreshPassportSessionSingleFlight).toHaveBeenCalledTimes(2);
    expect(fresh.request.mock.calls.slice(previousRequests).map(([token]: unknown[]) => token)).toEqual(['test-other']);
    expect(fresh.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
    expect(fresh.clear).not.toHaveBeenCalled();
  });

  it.each(['newer', 'cleared'] as const)('checks the current Resource before resuming Passport (%s)', async state => {
    const { h } = recoverySetup();
    h.deps.refreshPassportSessionSingleFlight.mockRejectedValueOnce(
      new AuthApiError('AUTH_REQUEST_FAILED', 429, 'busy', Date.now() + 180_000),
    );
    await rejectAfterLoss(h);
    const count = h.request.mock.calls.length;
    if (state === 'newer') {
      h.saved.session.refreshToken = 'test-newer-resource';
      h.request.mockResolvedValue(h.ok);
    } else {
      h.deps.clearActiveDesktopOrgSplash.mockClear();
      h.clearRuntimeAuth();
      expect(h.deps.clearActiveDesktopOrgSplash).toHaveBeenCalledExactlyOnceWith('test-user-data');
      h.request.mockResolvedValue({ ok: false, status: 0, data: null });
    }
    await vi.advanceTimersByTimeAsync(122_500);
    expect(h.deps.refreshPassportSessionSingleFlight).toHaveBeenCalledTimes(1);
    if (state === 'newer') {
      expect(h.request).toHaveBeenCalledTimes(count + 1);
      expect(h.request).toHaveBeenLastCalledWith('test-newer-resource', 'global');
      expect(h.state().isAuthenticated).toBe(true);
    } else {
      expect(h.request).toHaveBeenCalledTimes(count);
      expect(h.state().isAuthenticated).toBe(false);
    }
  });

  it.each([['passport', 503], ['exchange', 429]] as const)(
    'keeps the server cooldown when cancellation supersedes %s with status %s',
    async (stage, status) => {
      const { h, exchange } = recoverySetup();
      const rejectDuringCancellation = async () => {
        h.cancelRecovery();
        throw new AuthApiError('AUTH_REQUEST_FAILED', status, 'busy', Date.now() + 600_000);
      };
      if (stage === 'passport') {
        h.deps.refreshPassportSessionSingleFlight.mockImplementationOnce(rejectDuringCancellation);
      } else {
        exchange.mockImplementationOnce(rejectDuringCancellation);
      }
      await rejectAfterLoss(h);
      expect(h.deps.expireRuntimeAuth).not.toHaveBeenCalled();
      const count = h.request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(500_000);
      expect(h.request).toHaveBeenCalledTimes(count);
      expect(h.saved.session?.refreshToken).toBe('test-refresh');
    },
  );

  it.each([['passport', 403], ['passport', 401], ['exchange', 403]] as const)(
    'reports the disabled member but keeps its sibling Passport when %s rejects recovery (%s)',
    async (stage, status) => {
      const { h, exchange } = recoverySetup();
      const passportKey = passportVaultKey('global', 'passport-original');
      h.vault.passports[passportKey].accountRefreshToken = 'test-passport-old';
      h.vault.passports[passportKey].memberships = ['original', 'sibling'].map(id => ({
        id, kind: 'personal', displayName: id, email: null, avatarUrl: null,
        role: 'member', orgId: null, orgName: null, orgLogoUrl: null,
      }));
      h.useProductionPassport();
      const error = new AuthApiError('MEMBERSHIP_DISABLED', status, 'disabled');
      if (stage === 'passport') {
        h.authClient.refreshAccount.mockRejectedValueOnce(error);
      } else {
        exchange.mockRejectedValueOnce(error);
      }
      await rejectAfterLoss(h);
      expect(h.deps.expireRuntimeAuth).toHaveBeenCalledWith('original', 'account-unavailable');
      expect(h.saved.session).toBeNull();
      expect(h.vault.passports[passportKey]?.accountRefreshToken).toBe(
        stage === 'passport' ? 'test-passport-old' : 'test-passport-rotated',
      );
      expect(h.vault.passports[passportKey]?.memberships).toHaveLength(2);
    },
  );

  it.each(['INVALID_REFRESH_TOKEN', 'REFRESH_TOKEN_EXPIRED', 'ACCOUNT_UNAVAILABLE', 'DEVICE_MISMATCH'])(
    'only removes a rejected Passport when its own credential is unusable (%s)',
    async code => {
      const { h } = recoverySetup();
      const passportKey = passportVaultKey('global', 'passport-original');
      h.vault.passports[passportKey].accountRefreshToken = 'test-passport-old';
      const client = { refreshAccount: vi.fn(async () => {
        throw new AuthApiError(code, 401, 'rejected');
      }) };
      await expect(h.renewPassport(client)).rejects.toMatchObject({ code });
      if (code === 'DEVICE_MISMATCH') {
        expect(h.vault.passports[passportKey]?.accountRefreshToken).toBe('test-passport-old');
      } else {
        expect(h.vault.passports[passportKey]).toBeUndefined();
      }
    },
  );

  it('persists a pending Passport rotation before refreshing it again, without reusing its stale access token', async () => {
    const { h } = recoverySetup();
    const passportKey = passportVaultKey('global', 'passport-original');
    h.vault.passports[passportKey].accountRefreshToken = 'test-passport-old';
    h.vault.passports[passportKey].memberships = ['original', 'sibling'].map(id => ({
      id, kind: 'personal', displayName: id, email: null, avatarUrl: null,
      role: 'member', orgId: null, orgName: null, orgLogoUrl: null,
    }));
    const client = { refreshAccount: vi.fn(async (token: string) => {
      if (token === 'test-passport-old' && client.refreshAccount.mock.calls.length > 1) {
        throw new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'consumed');
      }
      return { accountToken: token === 'test-passport-old' ? 'test-stale-access' : 'test-fresh-access',
        accountRefreshToken: token === 'test-passport-old' ? 'test-passport-pending' : 'test-passport-latest' };
    }) };
    h.transaction.mockRejectedValueOnce(new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'disk'));
    await expect(h.renewPassport(client)).rejects.toMatchObject({ code: 'CREDENTIAL_STORE_UNAVAILABLE' });
    const results = await Promise.all([h.renewPassport(client), h.renewPassport(client)]);
    expect(client.refreshAccount.mock.calls.map(([token]) => token)).toEqual(['test-passport-old', 'test-passport-pending']);
    expect(results.every(pair => pair.accountToken === 'test-fresh-access')).toBe(true);
    expect(h.vault.passports[passportKey].accountRefreshToken).toBe('test-passport-latest');
    expect(h.vault.passports[passportKey].memberships.map((member: { membershipId: string }) => member.membershipId)).toEqual(['original', 'sibling']);
  });

  it.each(['removed', 'newer'] as const)('cannot restore an unpersisted Passport over a %s saved generation', async state => {
    const { h } = recoverySetup();
    const passportKey = passportVaultKey('global', 'passport-original');
    h.vault.passports[passportKey].accountRefreshToken = 'test-passport-old';
    const client = { refreshAccount: vi.fn(async () => ({
      accountToken: 'test-new-access', accountRefreshToken: 'test-new-refresh',
    })) };
    h.transaction.mockRejectedValueOnce(new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'disk'));
    await expect(h.renewPassport(client)).rejects.toMatchObject({ code: 'CREDENTIAL_STORE_UNAVAILABLE' });
    if (state === 'removed') {
      delete h.vault.passports[passportKey];
      await expect(h.renewPassport(client)).rejects.toMatchObject({ code: 'ACCOUNT_REAUTH_REQUIRED' });
      expect(h.vault.passports[passportKey]).toBeUndefined();
      expect(client.refreshAccount).toHaveBeenCalledTimes(1);
    } else {
      h.vault.passports[passportKey].accountRefreshToken = 'test-concurrent-newer';
      await h.renewPassport(client);
      expect(client.refreshAccount).toHaveBeenLastCalledWith('test-concurrent-newer');
    }
  });

  it('carries the vault owner discovered by real cold-start replacement retry across a lost response', async () => {
    const { h } = recoverySetup();
    const fresh = setup();
    fresh.vault.resources[ORIGINAL_KEY].metadata = h.vault.resources[ORIGINAL_KEY].metadata;
    fresh.vault.passports = h.vault.passports;
    fresh.saved.session.refreshToken = 'test-stale-projection';
    fresh.useProductionCandidates();
    let vaultRequests = 0;
    fresh.request.mockImplementation(async (token: unknown) => {
      if (token === 'test-refresh' && vaultRequests++ === 0) return { ok: false, status: 0, data: null };
      return { ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } } };
    });
    const startup = fresh.start();
    await vi.advanceTimersByTimeAsync(62_500);
    await startup;
    expect(fresh.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(fresh.request.mock.calls.map(([token]: unknown[]) => token)).toEqual([
      'test-stale-projection', 'test-refresh', 'test-refresh',
    ]);
    expect(fresh.authClient.exchangeAccountMembership).toHaveBeenCalledWith('test-passport-access', 'original');
    expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
  });

  it('keeps a valid compatibility rotation instead of preferring an older vault token', async () => {
    const fresh = setup();
    fresh.saved.session.refreshToken = 'test-newer-projection';
    fresh.useProductionCandidates();
    fresh.request.mockResolvedValue(fresh.ok);
    await fresh.start();
    expect(fresh.request).toHaveBeenCalledTimes(1);
    expect(fresh.request).toHaveBeenCalledWith('test-newer-projection', 'global');
    expect(fresh.state().isAuthenticated).toBe(true);
    expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
  });

  it.each(['projection', 'legacy'] as const)('follows a new %s rotation written during the selected vault request', async target => {
    const fresh = setup();
    fresh.saved.session.refreshToken = 'test-stale-projection';
    fresh.useProductionCandidates();
    fresh.request.mockImplementation(async (token: unknown) => {
      if (token === 'test-refresh') {
        if (target === 'projection') fresh.saved.session.refreshToken = 'test-new-compatibility';
        else fresh.deps.readSafe.mockReturnValue('test-new-compatibility');
      }
      if (token === 'test-new-compatibility') return fresh.ok;
      return { ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } } };
    });
    const startup = fresh.start();
    await vi.advanceTimersByTimeAsync(1_250);
    await startup;
    expect(fresh.state().isAuthenticated).toBe(true);
    expect(fresh.request.mock.calls.map(([token]: unknown[]) => token)).toEqual([
      'test-stale-projection', 'test-refresh', 'test-new-compatibility',
    ]);
    expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
    expect(fresh.clear).not.toHaveBeenCalled();
  });

  it.each(['projection', 'legacy'] as const)('tries an unrequested %s credential already present at a cross-realm vault handoff', async target => {
    const fresh = setup();
    fresh.saved.session = { version: 1, realm: 'cn', refreshToken: 'test-stale-cn' };
    fresh.useProductionCandidates();
    fresh.deps.readActiveVaultRefreshCandidate.mockReturnValue({
      accountKey: ORIGINAL_KEY, realm: 'global', refreshToken: 'test-refresh',
    });
    fresh.clear.mockImplementation(async () => {
      fresh.saved.session = { version: 1, realm: 'global', refreshToken: target === 'projection'
        ? 'test-handoff-compatibility' : 'test-stale-cn' };
      if (target === 'legacy') fresh.deps.readSafe.mockReturnValue('test-handoff-compatibility');
    });
    fresh.request.mockImplementation(async (token: unknown) => token === 'test-handoff-compatibility'
      ? fresh.ok
      : { ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } } });
    const startup = fresh.start();
    await vi.advanceTimersByTimeAsync(2_500);
    await startup;
    expect(fresh.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(fresh.request.mock.calls.map(([token]: unknown[]) => token)).toEqual([
      'test-stale-cn', 'test-refresh', 'test-handoff-compatibility',
    ]);
    expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
  });

  it.each(['absent', 'stale'] as const)('recovers the authoritative vault account with an %s compatibility projection', async projection => {
    const { h } = recoverySetup();
    const fresh = setup();
    fresh.vault.resources[ORIGINAL_KEY].metadata = h.vault.resources[ORIGINAL_KEY].metadata;
    fresh.vault.passports = h.vault.passports;
    fresh.saved.session = projection === 'absent' ? null : {
      version: 1, realm: 'global', refreshToken: 'test-stale-projection',
    };
    const pending = fresh.vaultRecovery();
    await vi.advanceTimersByTimeAsync(1);
    fresh.request.mockResolvedValue({
      ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } },
    });
    await vi.advanceTimersByTimeAsync(61_250);
    expect(fresh.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    await pending;
    expect(fresh.authClient.exchangeAccountMembership).toHaveBeenCalledWith('test-passport-access', 'original');
    expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
  });

  it('still rejects recovery without a projection outside the explicit vault-owned path', async () => {
    const { h } = recoverySetup();
    h.saved.session = null;
    await expect(h.strictResourceRecovery()).rejects.toMatchObject({ code: 'AUTH_FLOW_SUPERSEDED' });
    expect(h.deps.refreshPassportSessionSingleFlight).not.toHaveBeenCalled();
  });

  it.each([false, true])('preserves cold-start write-failure evidence unless explicitly cleared (clear=%s)', async explicitClear => {
    const { h } = recoverySetup();
    const fresh = setup();
    fresh.vault.resources[ORIGINAL_KEY].metadata = h.vault.resources[ORIGINAL_KEY].metadata;
    fresh.vault.passports = h.vault.passports;
    fresh.request.mockResolvedValueOnce(fresh.ok).mockResolvedValue({
      ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } },
    });
    fresh.transaction.mockRejectedValueOnce(new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'disk'));
    const first = fresh.start();
    await vi.advanceTimersByTimeAsync(1_250);
    await first;
    expect(fresh.deps.onStartupFallback).toHaveBeenCalledTimes(1);
    expect(fresh.saved.session?.refreshToken).toBe('test-refresh');
    if (explicitClear) fresh.clearRuntimeAuth();
    const second = fresh.start();
    await vi.advanceTimersByTimeAsync(1_250);
    await second;
    if (explicitClear) {
      expect(fresh.state().isAuthenticated).toBe(false);
      expect(fresh.deps.refreshPassportSessionSingleFlight).not.toHaveBeenCalled();
      expect(fresh.clear).toHaveBeenCalled();
    } else {
      expect(fresh.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
      expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
      expect(fresh.clear).not.toHaveBeenCalled();
    }
  });

  it('recovers an already-rejected Resource after real 20s timeout cleanup and a transport failure', async () => {
    const { h } = recoverySetup();
    const fresh = setup();
    fresh.vault.resources[ORIGINAL_KEY].metadata = h.vault.resources[ORIGINAL_KEY].metadata;
    fresh.vault.passports = h.vault.passports;
    void fresh.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fresh.deps.onStartupFallback).toHaveBeenCalledTimes(1);
    fresh.request.mockResolvedValue({
      ok: false,
      status: 401,
      data: { error: { code: 'INVALID_REFRESH_TOKEN' } },
    });
    await vi.advanceTimersByTimeAsync(51_750);
    expect(fresh.saved.session?.refreshToken).toBe('test-rotated');
    expect(fresh.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(fresh.clear).not.toHaveBeenCalled();
  });

  it('does not overwrite a vault generation advanced during membership exchange', async () => {
    const { h, exchange } = recoverySetup();
    exchange.mockImplementationOnce(async () => {
      h.vault.resources[ORIGINAL_KEY].refreshToken = 'test-newer-generation';
      return h.ok.data;
    });
    await rejectAfterLoss(h);
    expect(h.vault.resources[ORIGINAL_KEY].refreshToken).toBe('test-newer-generation');
    expect(h.saved.session?.refreshToken).toBe('test-refresh');
    expect(h.deps.expireRuntimeAuth).not.toHaveBeenCalled();
  });

  it.each(['logout', 'switch'])('does not reactivate the original account after %s during exchange', async action => {
    const { h, exchange } = recoverySetup();
    exchange.mockImplementationOnce(async () => {
      if (action === 'logout') h.logoutForTest();
      else h.changeOwner();
      return h.ok.data;
    });
    await rejectAfterLoss(h);
    if (action === 'logout') {
      expect(h.saved.session).toBeNull();
      expect(h.vault.resources[ORIGINAL_KEY]).toBeUndefined();
    } else {
      expect(h.saved.session?.refreshToken).toBe('other-refresh');
      expect(h.vault.activeAccountKey).toBe(accountVaultKey('global', 'other'));
      expect(h.vault.resources[ORIGINAL_KEY].refreshToken).toBe('test-rotated');
    }
    expect(h.deps.expireRuntimeAuth).not.toHaveBeenCalled();
  });

  it.each(['passive', 'tombstone', 'missing-passport'])('does not recover an ineligible %s account', async condition => {
    const { h, exchange } = recoverySetup();
    if (condition === 'passive') h.deps.isPassiveSharedUserDataInstance.mockReturnValue(true);
    if (condition === 'tombstone') h.vault.loggedOutAccountKeys = [ORIGINAL_KEY];
    if (condition === 'missing-passport') h.vault.passports = {};
    await rejectAfterLoss(h);
    expect(exchange).not.toHaveBeenCalled();
    expect(h.deps.refreshPassportSessionSingleFlight).not.toHaveBeenCalled();
  });

  it.each(['INVALID_REFRESH_TOKEN', 'MEMBERSHIP_DISABLED', 'DEVICE_MISMATCH'])(
    'does not use Passport to override a fresh %s rejection',
    async (code) => {
      const { h, exchange } = recoverySetup();
      h.request.mockResolvedValue({ ok: false, status: 401, data: { error: { code } } });
      const pending = h.runtimeRefresh();
      await vi.advanceTimersByTimeAsync(1_250);
      await pending;
      expect(exchange).not.toHaveBeenCalled();
      expect(h.deps.refreshPassportSessionSingleFlight).not.toHaveBeenCalled();
      expect(h.deps.expireRuntimeAuth).toHaveBeenCalled();
    },
  );
});

describe('startup refresh callers sharing one saved session', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  function rotatingServer(h: ReturnType<typeof setup>) {
    let live = 'test-refresh';
    let previous: string | null = null;
    let issued = 0;
    const rotate = (token: unknown): string | null => {
      if (token !== live && token !== previous) return null;
      const next = `test-rotated-${++issued}`;
      previous = token === live ? live : null;
      live = next;
      return next;
    };
    h.request.mockImplementation((token: unknown) => {
      const next = rotate(token);
      const result = next
        ? { ...h.ok, data: { ...h.ok.data, refreshToken: next } }
        : { ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } } };
      return new Promise((resolve) => setTimeout(() => resolve(result), 50));
    });
    h.deps.readActiveVaultRefreshCandidate.mockImplementation(() => {
      const key = h.vault.activeAccountKey;
      const resource = key ? h.vault.resources[key] : undefined;
      return key && resource ? { accountKey: key, realm: resource.realm, refreshToken: resource.refreshToken } : null;
    });
    return { live: () => live, rotate };
  }

  it('cold start waits for an in-flight runtime refresh instead of replaying its token', async () => {
    const h = setup();
    const server = rotatingServer(h);
    const runtime = h.runtimeRefresh();
    const startup = h.start();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(runtime).resolves.toBe(true);
    await expect(startup).resolves.toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(h.state()).toMatchObject({ isAuthenticated: true });
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.saved.session.refreshToken).toBe(server.live());
    expect(h.vault.resources[ORIGINAL_KEY].refreshToken).toBe(server.live());
    expect(h.clear).not.toHaveBeenCalled();
  });

  it.each([false, true])('adopts its own lost rotation once the competing saved token is rejected (first renewal 503: %s)', async (transientFirst) => {
    const h = setup();
    const server = rotatingServer(h);
    const serverRequest = h.request.getMockImplementation()!;
    let failed = !transientFirst;
    h.request.mockImplementation((token: unknown) => {
      if (!failed && token === 'test-rotated-2') {
        failed = true;
        return Promise.resolve({ ok: false, status: 503, data: null });
      }
      return serverRequest(token);
    });
    const peer = server.rotate('test-refresh')!;
    setTimeout(() => {
      h.saved.session = { version: 1, realm: 'global', refreshToken: peer };
      h.vault.resources[ORIGINAL_KEY] = { realm: 'global', refreshToken: peer };
    }, 25);
    void h.start();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.state()).toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
    expect(failed).toBe(true);
    expect(h.saved.session.refreshToken).toBe(server.live());
    expect(h.vault.resources[ORIGINAL_KEY].refreshToken).toBe(server.live());
    expect(h.clear).not.toHaveBeenCalled();
  });

  it('a stale cold-start rejection cannot clear a session published meanwhile', async () => {
    const h = setup();
    h.request.mockImplementation(() => new Promise((resolve) => setTimeout(
      () => resolve({ ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } } }), 50)));
    const startup = h.start();
    setTimeout(() => h.activateRuntime(), 25);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(startup).resolves.toMatchObject({ isAuthenticated: true });
    expect(h.clear).not.toHaveBeenCalled();
    expect(h.saved.session.refreshToken).toBe('test-refresh');
  });

  describe('cold-start stage diagnostic', () => {
    const allowedStages = new Set([
      'initialize-enter',
      'reconcile-start',
      'reconcile-end',
      'refresh-start',
      'realm-ready',
      'refresh-request-start',
      'refresh-response',
      'credential-commit-start',
      'credential-commit-end',
      'owner-transition-start',
      'owner-transition-end',
      'initialize-return',
    ]);
    type LogEntry = { at: number; level: 'debug' | 'info' | 'warn' | 'error'; args: unknown[] };
    const recordLogs = (h: ReturnType<typeof setup>) => {
      const entries: LogEntry[] = [];
      for (const level of ['debug', 'info', 'warn', 'error'] as const) {
        h.deps.log[level].mockImplementation((...args: unknown[]) => {
          entries.push({ at: Date.now(), level, args });
        });
      }
      return entries;
    };
    const isStageEntry = (entry: LogEntry) => entry.args[0] === 'cold-start auth stage';
    const stageTimeline = (entries: LogEntry[], startedAt: number) =>
      entries.filter(isStageEntry).map((entry) => [
        (entry.args[1] as { stage: string }).stage,
        entry.at - startedAt,
      ]);
    const legacyTimeline = (entries: LogEntry[], startedAt: number) =>
      entries.filter((entry) => !isStageEntry(entry)).map((entry) => ({
        level: entry.level,
        args: entry.args,
        at: entry.at - startedAt,
      }));
    const stages = (h: ReturnType<typeof setup>): string[] =>
      h.deps.log.info.mock.calls
        .filter((call: unknown[]) => call[0] === 'cold-start auth stage')
        .map((call: unknown[]) => (call[1] as { stage: string }).stage);
    const expectSanitizedStages = (entries: LogEntry[]) => {
      const stageEntries = entries.filter(isStageEntry);
      expect(stageEntries.length).toBeGreaterThan(0);
      for (const entry of stageEntries) {
        expect(entry.level).toBe('info');
        expect(entry.args).toHaveLength(2);
        const payload = entry.args[1] as Record<string, unknown>;
        expect(Object.keys(payload)).toEqual(['stage']);
        expect(allowedStages.has(payload.stage as string)).toBe(true);
        expect(JSON.stringify(payload)).not.toMatch(
          /test-refresh|test-rotated|test-access|original|test-user-data|Error|status/,
        );
      }
    };
    const recordTimeoutScenario = async (
      stall: 'realm-discovery' | 'refresh-request' | 'credential-commit' | 'owner-transition',
    ) => {
      const h = setup();
      const entries = recordLogs(h);
      const startedAt = Date.now();
      if (stall === 'realm-discovery') {
        h.deps.loadClientEndpointsForRealm.mockReturnValueOnce(new Promise<void>(() => {}));
      } else if (stall === 'refresh-request') {
        h.request.mockReturnValueOnce(new Promise<typeof h.ok>(() => {}));
      } else if (stall === 'credential-commit') {
        h.request.mockResolvedValueOnce(h.ok);
        h.transaction.mockReturnValueOnce(new Promise<never>(() => {}));
      } else {
        h.request.mockResolvedValueOnce(h.ok);
        h.deps.withCloudOwnerCommit.mockReturnValueOnce(new Promise<never>(() => {}));
      }
      const startup = h.start();
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(startup).resolves.toMatchObject({ isAuthenticated: false, recoveringSession: true });
      return { h, entries, startedAt };
    };

    it('legacy logs cannot distinguish stalled realm discovery, refresh request, credential commit, or owner transition at the gate timeout', async () => {
      const realm = await recordTimeoutScenario('realm-discovery');
      const refresh = await recordTimeoutScenario('refresh-request');
      const commit = await recordTimeoutScenario('credential-commit');
      const owner = await recordTimeoutScenario('owner-transition');

      const expectedLegacy = [{
        level: 'warn',
        args: ['cold-start auth still pending after 20000ms — recovering the account-free projection before startup continues'],
        at: 20_000,
      }];
      for (const scenario of [realm, refresh, commit, owner]) {
        expect(legacyTimeline(scenario.entries, scenario.startedAt)).toEqual(expectedLegacy);
        expectSanitizedStages(scenario.entries);
      }

      expect(stageTimeline(realm.entries, realm.startedAt)).toEqual([
        ['initialize-enter', 0],
        ['reconcile-start', 0],
        ['reconcile-end', 0],
        ['refresh-start', 0],
        ['initialize-return', 20_000],
      ]);
      expect(stageTimeline(refresh.entries, refresh.startedAt)).toEqual([
        ['initialize-enter', 0],
        ['reconcile-start', 0],
        ['reconcile-end', 0],
        ['refresh-start', 0],
        ['realm-ready', 0],
        ['refresh-request-start', 0],
        ['initialize-return', 20_000],
      ]);
      expect(stageTimeline(commit.entries, commit.startedAt)).toEqual([
        ['initialize-enter', 0],
        ['reconcile-start', 0],
        ['reconcile-end', 0],
        ['refresh-start', 0],
        ['realm-ready', 0],
        ['refresh-request-start', 0],
        ['refresh-response', 0],
        ['credential-commit-start', 0],
        ['initialize-return', 20_000],
      ]);
      expect(stageTimeline(owner.entries, owner.startedAt)).toEqual([
        ['initialize-enter', 0],
        ['reconcile-start', 0],
        ['reconcile-end', 0],
        ['refresh-start', 0],
        ['realm-ready', 0],
        ['refresh-request-start', 0],
        ['refresh-response', 0],
        ['credential-commit-start', 0],
        ['credential-commit-end', 0],
        ['owner-transition-start', 0],
        ['initialize-return', 20_000],
      ]);
    });

    it('marks the first credential reconcile as pending when it outlasts the gate window before the timeout gate is armed', async () => {
      const h = setup();
      const entries = recordLogs(h);
      const startedAt = Date.now();
      const reconcileGate = Promise.withResolvers<typeof h.saved.session>();
      h.deps.reconcileDesktopActiveAuthSession.mockReturnValueOnce(reconcileGate.promise);
      const startup = h.start();
      let settled = false;
      void startup.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(legacyTimeline(entries, startedAt)).toEqual([]);
      expect(stageTimeline(entries, startedAt)).toEqual([
        ['initialize-enter', 0],
        ['reconcile-start', 0],
      ]);
      expect(settled).toBe(false);

      h.request.mockResolvedValueOnce(h.ok);
      reconcileGate.resolve(h.saved.session);
      await vi.advanceTimersByTimeAsync(0);
      await expect(startup).resolves.toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
      expectSanitizedStages(entries);
    });

    it('marks initialize entry and return for early branches and the existing-login owner transition', async () => {
      const shell = setup();
      shell.deps.isOwnerChangeShellPending.mockReturnValue(true);
      const shellEntries = recordLogs(shell);
      const shellAt = Date.now();
      await expect(shell.start()).resolves.toMatchObject({ isAuthenticated: false });
      expect(stageTimeline(shellEntries, shellAt)).toEqual([
        ['initialize-enter', 0],
        ['initialize-return', 0],
      ]);

      const local = setup();
      local.deps.getActiveAppSession.mockReturnValue({ mode: 'local', dataOwnerId: 'test-local' });
      const localEntries = recordLogs(local);
      const localAt = Date.now();
      await expect(local.start()).resolves.toMatchObject({ isAuthenticated: false });
      expect(stageTimeline(localEntries, localAt)).toEqual([
        ['initialize-enter', 0],
        ['initialize-return', 0],
      ]);

      const cloud = setup();
      cloud.activateRuntime();
      const cloudEntries = recordLogs(cloud);
      const cloudAt = Date.now();
      await expect(cloud.start()).resolves.toMatchObject({ isAuthenticated: true, user: { id: 'original' } });
      expect(stageTimeline(cloudEntries, cloudAt)).toEqual([
        ['initialize-enter', 0],
        ['owner-transition-start', 0],
        ['owner-transition-end', 0],
        ['initialize-return', 0],
      ]);
      expectSanitizedStages(shellEntries);
      expectSanitizedStages(localEntries);
      expectSanitizedStages(cloudEntries);
    });

    it('marks the request stage when the gate times out before the refresh response arrives', async () => {
      const h = setup();
      const entries = recordLogs(h);
      const startedAt = Date.now();
      const refreshGate = Promise.withResolvers<typeof h.ok>();
      h.request.mockReturnValueOnce(refreshGate.promise);
      const startup = h.start();
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(startup).resolves.toMatchObject({ isAuthenticated: false, recoveringSession: true });
      expect(stageTimeline(entries, startedAt)).toEqual([
        ['initialize-enter', 0],
        ['reconcile-start', 0],
        ['reconcile-end', 0],
        ['refresh-start', 0],
        ['realm-ready', 0],
        ['refresh-request-start', 0],
        ['initialize-return', 20_000],
      ]);

      refreshGate.resolve(h.ok);
      await vi.advanceTimersByTimeAsync(0);
      const afterLateResponse = stages(h);
      expect(afterLateResponse).toContain('refresh-response');
      expect(afterLateResponse).toContain('owner-transition-end');
      expectSanitizedStages(entries);
    });
  });

});

describe('delegated profile avatar picker', () => {
  async function signedInPicker() {
    const h = setup();
    const state = {
      isAuthenticated: true, canEnterApp: true, dataOwnerId: 'avatar-owner', ownerGeneration: 1,
      user: { id: 'avatar-owner' },
    };
    h.hostAuth(async () => state);
    expect(await h.start()).toEqual(state);
    expect(h.getCurrentUserId()).toBeNull();
    const readFile = vi.fn(async () => Buffer.from([1, 2, 3]));
    const toSdrAvatar = vi.fn(async (image: { buffer: Buffer; mimeType: string }) => image);
    const owner = { dataOwnerId: state.dataOwnerId, ownerGeneration: state.ownerGeneration };
    const choose = (showAvatarOpenDialog: () => Promise<string | null>, requestedOwner = owner) =>
      chooseAvatarFile({ getCurrentUserId: h.getCurrentUserId, showAvatarOpenDialog, readFile, toSdrAvatar }, {
        requestedOwner,
        readAuth: () => h.inspectPerAccountState().delegatedAuthState,
        isBoundaryPending: () => false,
        assertTrustedSender() {},
      });
    return { h, state, choose, readFile };
  }

  it('opens the native picker after a delegated cold start', async () => {
    const f = await signedInPicker();
    const dialog = vi.fn(async () => 'fixture.png');
    await expect(f.choose(dialog)).resolves.toEqual({ canceled: false, previewDataUrl: 'data:image/png;base64,AQID' });
    expect(dialog).toHaveBeenCalledOnce();
  });

  it('refuses a delayed request from the previous generation before opening the dialog', async () => {
    const f = await signedInPicker();
    const dialog = vi.fn(async () => 'fixture.png');
    f.h.receiveHostAuthState({ ...f.state, ownerGeneration: 2 });
    await expect(f.choose(dialog)).rejects.toThrow('[OWNER_CHANGED]');
    expect(dialog).not.toHaveBeenCalled();
    expect(f.readFile).not.toHaveBeenCalled();
  });

  it('does not read the selected image after the window owner changes', async () => {
    const f = await signedInPicker();
    const selection = Promise.withResolvers<string>();
    const dialog = vi.fn(() => selection.promise);
    const pending = expect(f.choose(dialog)).rejects.toThrow('[OWNER_CHANGED]');
    expect(dialog).toHaveBeenCalledOnce();
    f.h.receiveHostAuthState({ ...f.state, dataOwnerId: 'other', ownerGeneration: 2, user: { id: 'other' } });
    selection.resolve('fixture.png');
    await pending;
    expect(f.readFile).not.toHaveBeenCalled();
  });
});
