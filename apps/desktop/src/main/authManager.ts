import { bindLoginLeave, type LeaveCheck } from './device-link/accountLeaveCore.js';
import { delegatedHostAuth, readDelegatedAccountDevice } from './delegatedHostAuth.js';
import { getActiveAttachedClientData, resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { createScopedTtlCache } from './authSnapshotCache.js';
import { isDefinitiveRefreshError } from './authRefreshError.js';
import { clearActiveDesktopOrgSplash, syncDesktopOrgSplashCache } from './orgSplashCache.js';
import { mapMembershipToAuthUser, type User, type CurrentUser } from '../shared/authUser.js';
import type { HostUnavailable } from '../shared/hostStartFailure.js';
import { syncSavedAccountsCore } from './authAccountVaultCore.js';
import { createIpcError } from '../shared/ipc-errors.js';
export type { User } from '../shared/authUser.js';
import {
  isFreshCloudDesktopProfile,
  resolveRuntimeDeviceIdentity,
  writeReplacementDeviceId,
} from './deviceId.js';

import { BrowserWindow, net, safeStorage, app, shell, powerMonitor } from 'electron';
import { getInstanceConfig, instanceRefreshDelay } from './instance-runtime/config.js';
import { scheduleUnrefTimeout } from './utils/scheduleDeadline';
import { managedAuthRetryEpoch } from './instance-runtime/authRetryEpoch.js';
import { acknowledgeInstanceLogin, assertInstanceAuthMutationAllowed, getInstanceSession, instanceAuthReady } from './instance-runtime/host.js';
import type { InstanceRecoveryOptions } from './instance-runtime/session.js';
import { projectCommittedAuthIdentity, type CommittedAuthIdentity } from './authCommittedIdentity.js';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { machineIdSync } from 'node-machine-id';
import { initializeCloudDeviceLinkDefaults } from './instance-runtime/device-link-defaults.js';
import {
  cloudGuestAuthorization,
  cloudGuestFailureReason,
  cloudGuestSaved,
  confirmCloudGuestWhenOnline,
  markCloudGuestSaved,
  readCloudGuest,
  watchCloudGuestReconnect,
} from '@cindy/auth-client/linux-cloud';
import { enrollTestCloudDesktop } from './cloudDesktopTestEnrollment';
import {
  AuthApiError,
  CindyAuthClient,
  retryAfterDeadline,
  discoverEmailLogin,
  discoverPersonalLoginOrganization,
  discoverSsoOrgRealm,
  encodeQrLoginUrl,
  parseAuthSessionRecord,
  reduceAuthFlow,
  serializeAccountDeletionReceiptRecord,
  ssoOrgDiscoveryToMethods,
  serializeAuthSessionRecord,
  SIGNUP_CONFIRMATION_CAPABILITY,
  type AuthFlowState,
  type AuthMembership,
  type AuthRegion,
  type AuthTokenPair,
  type AccountMembership,
  type AccountDeletionAvailability,
  type AccountDeletionStatus,
  type LoginMethod,
  type LoginOutcome,
  type ProviderConfig,
  type QrRequesterInfo,
  type SocialProvider,
} from '@cindy/auth-client';
import { readReloginFlag, clearReloginFlag, enableUncustomizedBetaChannel } from './updateService';
import { linuxCredentialFailureFields } from './linuxPasswordStore.js';
import { probeBetaManifest } from './manifestService';
import { isEnableBetaUserCustomized, readUpdateChannelSettings } from './updateChannelStore';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import * as canaryFlagStore from './canaryFlagStore';
import { accessTokenRefreshDelayMs, decodeAccessTokenOrgSlug } from './authTokenClaims';
import { AuthRefreshBackoff } from './authRefreshBackoff';
import {
  ACCOUNT_DELETION_RECEIPT_KEY,
  AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
  AUTH_ACCOUNT_VAULT_KEY,
  AUTH_SESSION_KEY,
  LEGACY_ACCOUNT_REFRESH_TOKEN_KEY,
  LEGACY_REFRESH_TOKEN_KEY,
  LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
  PERSISTED_AUTH_CREDENTIAL_KEYS,
} from './authCredentialKeys';
import { getProviderSecretStore } from './secrets/providerSecretStore.js';
import {
  isDefinitiveRefreshFailure,
  isForeignDeviceRefreshFailure,
  runRefreshWithReplacementRetry,
  resolveSessionExpiredReason,
  type RefreshFailureAction,
  type RefreshFailureInfo,
  type RefreshFetchResult,
  type SessionExpiredReason,
} from './authRefreshFailure';
import {
  awaitLoginProvidersWithPreparingGate,
  awaitWithStartupTimeout,
  mapLoginProvidersLoadFailure,
  ColdStartAuthFallbackRegistry,
  commitColdStartRefreshIfCurrent,
  resolveColdStartTimeoutRecovery,
} from './authStartupGate';
import { syncCanaryFlagAfterAuth } from './canaryFlagSync';
import {
  maybeEnableNonXdOrgBetaDefault,
  maybeEnableXdOrgBetaDefault,
  shouldAttemptOrgBetaDefault,
} from './xdOrgBetaDefault';
import { canRestoreAuthSessionForMembership } from './authRealmPolicy';
import {
  closeAuthLoopbackServer,
  createAuthBrowserAuthorizationSlot,
  createAuthLoopbackDevBridgeSlot,
  handleAuthLoopbackRequest,
  raceAuthBrowserCancellation,
  renderAuthLoopbackPage,
  type AuthLoopbackDevBridge,
} from './authLoopbackCallback';
import { deviceName as localDeviceName } from './device-link/deviceName';
import { launchAuthBrowser } from './authBrowserLaunch';
import { reconcileSavedAccountMetadata, type StoredAccountMetadata } from './authAccountMetadata';
import {
  isLoggedOutVaultAccount,
  loggedOutAccountKeySet,
  removeLoggedOutVaultAccount,
  restoreLoggedOutVaultAccount,
  type LoggedOutAccountIdentity,
} from './authAccountLogoutPolicy';
import {
  applyRefreshedCredentialsToVault,
  AUTH_ACCOUNT_VAULT_LOCK_FILE,
  AUTH_ACCOUNT_VAULT_VERSION,
  writeResourceSessionToVault,
  type ActiveRefreshCredentialCommit,
  type AuthAccountVault,
  type StoredPassportSession,
  type StoredResourceSession,
} from './authRefreshCommit';
import { resolveLoginScenarioFetch } from '@cindy/auth-client/fixtures';

import { createLogger } from './logger';
import { requestErrorMessage } from './requestErrorMessage';
import { withProviderResponseDiagnostics } from './authProviderResponse';
import { AuthOwnerChangeShellGate } from './authOwnerChangeShellGate';
import {
  isGhostSkillProjectionBoundaryStableForOwner,
  withGhostSkillProjectionOwnerCommit,
  withGhostSkillProjectionReadOnlyOwner,
  withStableOwnerBoundaryMutation,
} from './authBoundaryQuarantine.js';
import { buildFocusDeepLink } from './deepLink';
import { getResolvedMainLocale, t } from './i18n.desktop';
import { assertLifecycleWriteCurrent, commitLifecycleMutation, withLifecycleWriteCheck, withoutLifecycleWriteCheck, createLifecycleQrDecisions } from './accountLifecycleMutationCore.js';
import { readLifecycleContactSession, readLifecycleDeletionReceipt, queryLifecycleDeletionStatus } from './accountLifecycleReadCore.js';
import { atomicWriteFileSync, readAtomicFileSync } from './utils/atomicWriteFile.js';
import {
  activateClientEndpointRealm,
  getClientEndpoint,
  getClientEndpointForRealm,
  getClientEndpointRealmConfig,
  loadClientEndpointsForRealm,
  resetClientEndpointRealm,
} from './clientEndpointsService.js';
import {
  parseDesktopLoginAction,
  loginPreparingErrorState,
  parseDesktopAccountKey,
  type DesktopAccountDeletionChallenge,
  type DesktopAccountSwitcherSnapshot,
  type DesktopSavedAccount,
  type DesktopLoginAction,
  type DesktopLoginActionResult,
  type DesktopLoginState,
  type DesktopQrHandoffDecisionResult,
  type DesktopQrHandoffResult,
  type DesktopQrHandoffStateResult,
} from '../shared/authIpc';
import { LOGIN_CAPTCHA_PAGE_PATH } from '../shared/webviewPartition';
import {
  activeOwnerScopeKey,
  beginAppSessionBoundary,
  commitActiveAppSession,
  commitVolatileAppSession,
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  LOCAL_DATA_OWNER_ID,
  type AppSessionMode,
} from './appSessionState.js';
import {
  claimLegacyOwnerNamespace,
  recordLegacyGhostMigrationResult,
} from './ownerNamespaceMigration.js';
import {
  migrateLocalNativeProviderAuthBindings,
  readLegacyNativeProviderAuthOwner,
  recoverPendingLegacyNativeProviderAuthOwner,
  releaseLegacyNativeProviderAuthOwner,
  reserveCommittedLegacyNativeProviderAuthOwner,
  reserveLegacyNativeProviderAuthOwnerDetailed,
} from './maker-host/nativeProviderAuthBinding.js';
import {
  recoverPendingLocalProfileDataOwner,
  releaseLocalProfileDataOwner,
  reserveCommittedLocalProfileDataOwnerDetailed,
  reserveLocalProfileDataOwnerDetailed,
} from './localProfileDataMigration.js';
import { shouldDeferLocalNativeProviderTransfer } from './guestAdoption.js';
import {
  buildSafeStorageIssueMeta,
  type SafeStorageIssueExtra,
} from './safeStorageIssueLog.js';
import {
  clearUnreadableLoginBackupsInDir,
  evaluateColdStartCredentialReadFailure,
  evaluateExplicitLoginVaultRecovery,
  isUndecryptableCredentialError,
  probeSafeStorageRoundTrip,
  readAtomicSafeRecord,
  UndecryptableCredentialError,
  type AtomicSafeReadResult,
  type SafeStorageProbeResult,
} from './authSafeStorageHealth.js';
import { createCredentialStoreHealth } from './authCredentialStoreHealth';
import { withCrossProcessLock } from './device-link/crossProcessLock';
import { watchNetworkChanges } from './device-link/networkChanges';
import {
  StableOwnerPostCommitCoordinator,
  type StableOwnerPostCommitTask,
} from './stableOwnerPostCommit.js';

const log = createLogger('authManager');

const credentialStoreHealth = createCredentialStoreHealth();

async function claimLegacyNamespaceForVerifiedUser(userId: string): Promise<void> {
  try {
    const result = await claimLegacyOwnerNamespace({
      mode: 'cloud',
      dataOwnerId: userId,
      user: { id: userId },
    });
    recordLegacyGhostMigrationResult(userId, result);
  } catch (error) {
    recordLegacyGhostMigrationResult(userId, { status: 'partial', moved: 0, conflicts: 0 });
    log.warn('legacy owner namespace claim failed; continuing with scoped storage', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const AUTH_REGION: AuthRegion =
  import.meta.env.VITE_CINDY_AUTH_REGION === 'global' ? 'global' : 'cn';
function authServerUrl(realm: AuthRegion = activeAuthRealm): string {
  return getClientEndpointForRealm(realm, 'authApiBaseUrl');
}
const AUTH_ACCOUNT_LOGOUT_TOMBSTONES_VERSION = 1 as const;


export interface AuthState {
  user: User | null;
  mode: AppSessionMode;
  dataOwnerId: string | null;
  ownerGeneration: number;
  ownerBoundaryPending?: boolean;
  canEnterApp: boolean;
  isAuthenticated: boolean;
  isCanary: boolean;
  deviceId: string;
  hasAccountDeletionReceipt: boolean;
  accountDeletionRestored: boolean;
  credentialStoreUnavailable: boolean;
  recoveringSession?: boolean;
  localSessionBlock?: 'other-instance' | 'unavailable';
  hostUnavailable?: HostUnavailable | null;
}

export interface AuthInitializeOptions {
  onColdStartPending?: (completion: Promise<AuthState>) => void;
}

type RefreshResponse = AuthTokenPair;

interface AuthErrorResponse {
  error?: {
    code?: string;
    message?: string;
  };
}

type AuthRefreshResult = RefreshFetchResult<RefreshResponse | AuthErrorResponse>;

type AccountSwitchTeardown = (context: {
  previousUserId: string;
  nextUserId: string;
}) => void | Promise<void>;

type AuthSessionTeardown = (reason: string) => void | Promise<void>;
type ProjectionRepairTeardown = (reason: string) => void | Promise<void>;

let accountSwitchTeardown: AccountSwitchTeardown | null = null;
let authSessionTeardown: AuthSessionTeardown | null = null;
let projectionRepairTeardown: ProjectionRepairTeardown | null = null;

const stableOwnerPostCommitCoordinator = new StableOwnerPostCommitCoordinator({
  snapshot: () => {
    const session = getActiveAppSession();
    return {
      scopeKey: activeOwnerScopeKey(),
      dataOwnerId: session.dataOwnerId,
      stable:
        !isAppSessionBoundaryPending() &&
        isGhostSkillProjectionBoundaryStableForOwner(session.dataOwnerId),
    };
  },
  warn: (message, meta) => log.warn(message, meta),
});

export function requestStableOwnerPostCommit(reason: string): void {
  if (authRefreshOverride !== null) return;
  if (isPassiveSharedUserDataInstance()) return;
  void stableOwnerPostCommitCoordinator.ensure(reason);
}

let accessToken: string | null = null;
let currentUser: CurrentUser | null = null;
let activeAuthRealm: AuthRegion = AUTH_REGION;
let pendingAuthRealm: AuthRegion | null = null;
let refreshTimer: (() => void) | null = null;
let refreshPromise: Promise<boolean> | null = null;
const refreshBackoff = new AuthRefreshBackoff();
let sessionInvalidationPromise: Promise<void> | null = null;
const ownerChangeShellGate = new AuthOwnerChangeShellGate();

function enterOwnerChangeShellPending(): void {
  ownerChangeShellGate.enter();
}

function leaveOwnerChangeShellPending(): void {
  ownerChangeShellGate.leave();
}

function isOwnerChangeShellPending(): boolean {
  return ownerChangeShellGate.isPending();
}
const deviceIdentity = resolveDesktopDeviceIdentity();
const deviceId = deviceIdentity.deviceId;

function resolveDesktopDeviceIdentity() {
  const profileDir = profileDirForDeviceIdentity();
  return resolveRuntimeDeviceIdentity(machineIdSync, undefined, profileDir, {
    shouldProvisionReplacement: () =>
      Boolean(profileDir) && !isPassiveSharedUserDataInstance() && isFreshCloudDesktopProfile(profileDir!),
  });
}

function profileDirForDeviceIdentity(): string | undefined {
  try {
    const dir = app.getPath('userData');
    return typeof dir === 'string' && dir ? dir : undefined;
  } catch {
    return undefined;
  }
}

let loginFlowState: Exclude<DesktopLoginState, { step: 'entry' }> | null = null;
let providerConfig: ProviderConfig | null = null;
let discoveredMethods: LoginMethod[] = [];
let handledLoginEmail: string | null = null;
let pendingPersonalLogin: {
  outcome: Extract<LoginOutcome, { status: 'ok' }>;
  realm: AuthRegion;
} | null = null;
let pendingAccountToken: string | null = null;
let pendingAccountRefreshToken: string | null = null;
let pendingAccountMemberships: AuthMembership[] = [];
let pendingLoginTicket: string | null = null;
let pendingBindTicket: string | null = null;
let pendingSsoVerificationTicket: string | null = null;
let pendingSignupTicket: string | null = null;
let loginActionPromise: Promise<DesktopLoginActionResult> | null = null;
let loginActionPromiseEpoch: number | null = null;
let loginFlowEpoch = 0;
let loginLeave: ReturnType<typeof bindLoginLeave> | undefined;

let loginPreviewRevision = 0;
export function loginEpoch() { return loginFlowEpoch + loginPreviewRevision; }

export function acceptsLoginDocument(source?: AbortSignal) {
  return !loginLeave || loginLeave.epoch !== loginFlowEpoch || loginLeave.accepts(source);
}

export async function readLoginForDocument(source?: AbortSignal): Promise<DesktopLoginActionResult> {
  const revision = loginEpoch();
  const valid = () => revision === loginEpoch() && acceptsLoginDocument(source) && !source?.aborted;
  const stale = { success: false as const, code: 'AUTH_FLOW_SUPERSEDED', state: null };
  if (!valid()) return stale;
  try {
    const result = await getLoginState();
    return valid() ? result : stale;
  } catch (error) {
    if (!valid()) return stale;
    throw error;
  }
}
let sharedExecution: { running: () => boolean; hold: () => () => void } | undefined;

export function configureSharedExecution(running: () => boolean, hold: () => () => void) {
  sharedExecution = { running, hold };
}

function checkExplicitLoginImpact(epoch: number) {
  const leave = loginLeave;
  const check = leave?.epoch === epoch ? leave.check : undefined;
  if (check) {
    try { check(); }
    catch (error) {
      const code = (error as { code?: string }).code === 'RUNNING_TURNS_CONFIRMATION_REQUIRED'
        ? 'RUNNING_TURNS_CONFIRMATION_REQUIRED' : 'AUTH_FLOW_SUPERSEDED';
      throw new AuthApiError(code, 409, code);
    }
  } else if (sharedExecution?.running()) {
    throw new AuthApiError('RUNNING_TURNS_CONFIRMATION_REQUIRED', 409, 'Confirmation required');
  }
}
const sealedLoginFlowCommitDepths = new Map<number, number>();
let settledLoginCommitCount = 0;
let pendingAccountDeletionRestored = false;
let accountDeletionRestoredNoticePending = false;
let confirmedAccountDeletionCredential: {
  epoch: number;
  identity: string;
  realm: AuthRegion;
} | null = null;

const desktopAuthFetch: typeof fetch = (input, init) => net.fetch(input instanceof URL ? input.href : input, init);

function createAuthClient(
  realm: AuthRegion = pendingAuthRealm ?? activeAuthRealm,
  baseUrl: string = authServerUrl(realm),
): CindyAuthClient {
  const scenarioFetch = resolveLoginScenarioFetch({
    devModeActive: !app.isPackaged,
    scenario: process.env.XDT_LOGIN_SCENARIO,
    region: realm,
  });
  return new CindyAuthClient({
    baseUrl,
    region: realm,
    deviceId,
    clientType: 'desktop',
    locale: getResolvedMainLocale(),
    capabilities: [SIGNUP_CONFIRMATION_CAPABILITY],
    fetch: withProviderResponseDiagnostics(
      scenarioFetch ?? desktopAuthFetch,
      (diagnostic) => log.warn('login providers non-JSON response', diagnostic),
    ),
    onRequestError: (apiPath, status, error) => {
      if (/^\/api\/(?:me(?:$|\/identities|\/contact\/)|auth\/(?:qr-login\/|account\/(?:refresh|deletion)))/.test(apiPath)) {
        log.warn('account lifecycle request failed', { realm, status });
        return;
      }
      log.warn('auth request failed', apiPath, { realm, status }, requestErrorMessage(error));
    },
  });
}

export function isPassiveSharedUserDataInstance(): boolean {
  return !app.isPackaged && process.env.XDT_PASSIVE_SHARED_USER_DATA === '1';
}

let authRefreshOverride: ((options?: { serverRejectedToken?: boolean }) => Promise<AuthState>) | null = null;
export function setAuthRefreshOverride(
  fn: ((options?: { serverRejectedToken?: boolean }) => Promise<AuthState>) | null,
): void {
  authRefreshOverride = fn;
  delegatedHostAuth.state = null;
}

function assertNotClientModeLocalAuthWrite(operation: string): void {
  if (authRefreshOverride !== null) {
    throw new AuthApiError(
      'CLIENT_MODE_AUTH_DELEGATED',
      409,
      `Local auth write (${operation}) is disabled in host client mode`,
    );
  }
}

export function resolveDelegatedHostOwnerId(state: AuthState | null | undefined): string | null {
  if (state?.isAuthenticated && state.user?.id) return state.user.id;
  if (
    state &&
    !state.isAuthenticated &&
    state.mode === 'local' &&
    state.dataOwnerId === LOCAL_DATA_OWNER_ID &&
    state.canEnterApp !== false
  ) {
    return LOCAL_DATA_OWNER_ID;
  }
  return null;
}

export function receiveHostAuthState(state: AuthState): void {
  if (!authRefreshOverride) throw new Error('Host auth state requires explicit client mode');
  const delegatedOwner = (candidate: AuthState | null | undefined): string | null => {
    if (candidate?.isAuthenticated && candidate.user?.id) return candidate.user.id;
    if (
      candidate &&
      !candidate.isAuthenticated &&
      candidate.mode === 'local' &&
      candidate.dataOwnerId === LOCAL_DATA_OWNER_ID &&
      candidate.canEnterApp !== false
    ) {
      return LOCAL_DATA_OWNER_ID;
    }
    return null;
  };
  const previousOwnerId = delegatedOwner(delegatedHostAuth.state);
  const nextOwnerId = delegatedOwner(state);
  const ownerChanged = previousOwnerId !== nextOwnerId;
  if (ownerChanged) {
    currentUser = null;
    accessToken = null;
    pendingAuthRealm = null;
    pendingAccountToken = null;
    pendingAccountRefreshToken = null;
    pendingAccountMemberships = [];
    confirmedAccountDeletionCredential = null;
    accountDeletionRestoredNoticePending = false;
    loginFlowState = null;
    canaryFlagStore.clear();
    invalidateCanaryFlagCache();
  }
  if (state.isAuthenticated && state.user?.id) {
    commitVolatileAppSession('cloud', state.user.id);
  } else if (nextOwnerId === LOCAL_DATA_OWNER_ID) {
    commitVolatileAppSession('local');
  } else {
    commitVolatileAppSession('signed-out');
  }
  delegatedHostAuth.state = state;
  notifyRenderer();
  if (ownerChanged) {
    notifyAuthListeners();
  }
}

let passiveLocalSignOut = false;

let foreignDeviceLocalSignOut = false;

const SAFE_STORAGE_DIR = () => path.join(app.getPath('userData'), 'safe-storage');

const SNAPSHOT_DISK_CACHE_TTL_MS = 2_000;
const accountDeletionReceiptPresenceCache = createScopedTtlCache<boolean>(SNAPSHOT_DISK_CACHE_TTL_MS);
const canaryFlagCache = createScopedTtlCache<boolean>(SNAPSHOT_DISK_CACHE_TTL_MS);

function invalidateAccountDeletionReceiptPresenceCache(): void {
  accountDeletionReceiptPresenceCache.invalidate();
}

function invalidateCanaryFlagCache(): void {
  canaryFlagCache.invalidate();
}

function readCachedCanaryFlag(): boolean {
  const userData = app.getPath('userData');
  const layout = getActiveAttachedClientData();
  const profileDir = resolveBusinessUserDataDir(userData, layout);
  const scopeKey = `${userData}\0${profileDir}\0${layout?.scope ?? ''}\0${getActiveAppSession().generation}`;
  return canaryFlagCache.read(scopeKey, () => canaryFlagStore.read());
}

function hasCachedAccountDeletionReceipt(): boolean {
  const scopeKey = `${SAFE_STORAGE_DIR()}\0${AUTH_REGION}\0${getActiveAppSession().generation}`;
  return accountDeletionReceiptPresenceCache.read(scopeKey, () => readPersistedAccountDeletionReceipt() !== null);
}

const safeStorageIssueLogged = new Set<string>();
let credentialEncryptionUnavailable = false;
let credentialBackendProbeFailed = false;
let credentialEncryptionFailureLogged = false;

function noteCredentialBackendOperational(): void {
  credentialBackendProbeFailed = false;
  if (app.isReady()) credentialEncryptionUnavailable = false;
}

function isCredentialEncryptionAvailable(): boolean {
  const available = safeStorage.isEncryptionAvailable();
  if (app.isReady()) credentialEncryptionUnavailable = !available || credentialBackendProbeFailed;
  if (!available && !credentialEncryptionFailureLogged) {
    credentialEncryptionFailureLogged = true;
    let screenState = 'unknown';
    try {
      if (app.isReady()) screenState = powerMonitor.getSystemIdleState(1);
    } catch {
    }
    let backend: string | undefined;
    try {
      backend = (
        safeStorage as { getSelectedStorageBackend?: () => string }
      ).getSelectedStorageBackend?.();
    } catch {
      backend = 'unavailable';
    }
    let passwordStoreSwitch: string | undefined;
    try {
      const commandLine = (app as {
        commandLine?: {
          hasSwitch?: (name: string) => boolean;
          getSwitchValue?: (name: string) => string;
        };
      }).commandLine;
      if (commandLine?.hasSwitch?.('password-store')) {
        const fromCommandLine = commandLine.getSwitchValue?.('password-store');
        if (typeof fromCommandLine === 'string') passwordStoreSwitch = fromCommandLine;
      }
    } catch {
      passwordStoreSwitch = undefined;
    }
    if (passwordStoreSwitch === undefined) {
      const prefix = '--password-store=';
      const arg = process.argv.find((item) => item.startsWith(prefix));
      if (arg) passwordStoreSwitch = arg.slice(prefix.length);
    }
    log.warn('credential encryption backend unavailable', {
      appReady: app.isReady(),
      screenState,
      electronVersion: process.versions.electron,
      ...linuxCredentialFailureFields({
        platform: process.platform,
        env: process.env,
        backend,
        passwordStoreSwitch,
      }),
    });
  }
  return available;
}

function probeCredentialEncryptionBackend(): SafeStorageProbeResult {
  if (!isCredentialEncryptionAvailable()) {
    return { ok: false, reason: 'unavailable' };
  }
  const probe = probeSafeStorageRoundTrip(safeStorage);
  if (probe.ok) {
    noteCredentialBackendOperational();
    return probe;
  }
  credentialBackendProbeFailed = true;
  if (app.isReady()) credentialEncryptionUnavailable = true;
  logSafeStorageIssueOnce('encryption probe failed', AUTH_ACCOUNT_VAULT_KEY, probe.error, {
    stage: 'backend',
    probeOk: false,
  });
  return probe;
}

export function needsCredentialProcessRecovery(): boolean {
  return (
    credentialEncryptionUnavailable &&
    accessToken === null &&
    getActiveAppSession().mode === 'signed-out' &&
    !isPassiveSharedUserDataInstance()
  );
}

export function isAuthFlowBusy(): boolean {
  return loginActionPromise !== null || loginFlowState?.step === 'browser-redirect';
}

function logSafeStorageIssueOnce(
  reason: string,
  key: string,
  err?: unknown,
  extra?: SafeStorageIssueExtra,
): void {
  const issueKey = `${reason}:${key}:${extra?.stage ?? ''}`;
  if (safeStorageIssueLogged.has(issueKey)) return;
  safeStorageIssueLogged.add(issueKey);
  log.warn(`safeStorage ${reason}`, buildSafeStorageIssueMeta(key, err, extra));
}

function readSafe(key: string): string | null {
  if (!isCredentialEncryptionAvailable()) {
    logSafeStorageIssueOnce('encryption unavailable (read)', key, undefined, {
      stage: 'backend',
      probeOk: false,
    });
    return null;
  }
  const filepath = path.join(SAFE_STORAGE_DIR(), `${key}.enc`);
  let content: string | null;
  try {
    content = readAtomicFileSync(filepath, { repair: !isPassiveSharedUserDataInstance() });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    logSafeStorageIssueOnce('read io failed', key, err, { stage: 'io' });
    return null;
  }
  if (content === null) return null;
  try {
    const decrypted = safeStorage.decryptString(Buffer.from(content, 'base64'));
    noteCredentialBackendOperational();
    return decrypted;
  } catch (err) {
    logSafeStorageIssueOnce('decrypt failed', key, err, { stage: 'decrypt' });
    return null;
  }
}

function hasPotentiallyPersistedAuthCredentials(): boolean {
  return PERSISTED_AUTH_CREDENTIAL_KEYS.some((key) =>
    ['', '.bak'].some((suffix) => {
      try {
        fs.accessSync(path.join(SAFE_STORAGE_DIR(), `${key}.enc${suffix}`), fs.constants.F_OK);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
      }
    }),
  );
}

function isPersistedSecretAbsent(key: string): boolean {
  if (!isCredentialEncryptionAvailable()) return false;
  const filepath = path.join(SAFE_STORAGE_DIR(), `${key}.enc`);
  for (const candidate of [filepath, `${filepath}.bak`]) {
    try {
      fs.accessSync(candidate, fs.constants.F_OK);
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      return false;
    }
  }
  return true;
}

function writeSafe(key: string, value: string): boolean {
  assertNotClientModeLocalAuthWrite('writeSafe');
  if (!isCredentialEncryptionAvailable()) {
    logSafeStorageIssueOnce('encryption unavailable (write)', key, undefined, {
      stage: 'backend',
      probeOk: false,
    });
    return false;
  }
  let encoded: string;
  try {
    encoded = safeStorage.encryptString(value).toString('base64');
    noteCredentialBackendOperational();
  } catch (err) {
    credentialBackendProbeFailed = true;
    if (app.isReady()) credentialEncryptionUnavailable = true;
    logSafeStorageIssueOnce('encrypt failed', key, err, { stage: 'backend', probeOk: false });
    return false;
  }
  try {
    assertLifecycleWriteCurrent();
    atomicWriteFileSync(path.join(SAFE_STORAGE_DIR(), `${key}.enc`), encoded, { durable: true });
    if (key === ACCOUNT_DELETION_RECEIPT_KEY) invalidateAccountDeletionReceiptPresenceCache();
    return true;
  } catch (err) {
    logSafeStorageIssueOnce('persist failed', key, err, { stage: 'io' });
    return false;
  }
}

function readLifecycleStoredSecret(key: string): AtomicSafeReadResult {
  return readAtomicSafeRecord({
    filepath: path.join(SAFE_STORAGE_DIR(), `${key}.enc`),
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    readFileUtf8: file => fs.readFileSync(file, 'utf8'),
    decryptBase64: value => safeStorage.decryptString(Buffer.from(value, 'base64')),
  });
}

function readAtomicSafeDetailed(key: string, recoverFromBackup = false): AtomicSafeReadResult {
  const result = readAtomicSafeRecord({
    recoverFromBackup,
    isEncryptionAvailable: () => isCredentialEncryptionAvailable(),
    readFileUtf8: (filepath) => fs.readFileSync(filepath, 'utf-8'),
    decryptBase64: (base64Ciphertext) =>
      safeStorage.decryptString(Buffer.from(base64Ciphertext, 'base64')),
    filepath: path.join(SAFE_STORAGE_DIR(), `${key}.enc`),
  });
  if (result.status === 'ok') {
    noteCredentialBackendOperational();
  } else if (result.status === 'backend-unavailable') {
    logSafeStorageIssueOnce('encryption unavailable (atomic read)', key, undefined, {
      stage: 'backend',
      probeOk: false,
    });
  } else if (result.status === 'io-error') {
    logSafeStorageIssueOnce('atomic read io failed', key, result.error, { stage: 'io' });
  } else if (result.status === 'decrypt-failed') {
    logSafeStorageIssueOnce('atomic decrypt failed', key, result.error, { stage: 'decrypt' });
  }
  return result;
}

function readAtomicSafe(key: string, recoverFromBackup = false): string | null {
  const result = readAtomicSafeDetailed(key, recoverFromBackup);
  return result.status === 'ok' ? result.value : null;
}

function readAtomicSafeCiphertext(key: string): string | null {
  try {
    if (!isCredentialEncryptionAvailable()) return null;
    return readAtomicFileSync(path.join(SAFE_STORAGE_DIR(), `${key}.enc`));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    logSafeStorageIssueOnce('atomic ciphertext snapshot failed', key, err);
    return null;
  }
}

function writeAtomicSafeCiphertext(key: string, ciphertext: string): boolean {
  assertNotClientModeLocalAuthWrite('writeAtomicSafeCiphertext');
  try {
    assertLifecycleWriteCurrent();
    atomicWriteFileSync(path.join(SAFE_STORAGE_DIR(), `${key}.enc`), ciphertext);
    return true;
  } catch (err) {
    logSafeStorageIssueOnce('atomic ciphertext restore failed', key, err);
    return false;
  }
}

function isAtomicPersistedSecretAbsent(key: string): boolean {
  if (!isCredentialEncryptionAvailable()) return false;
  return atomicPersistedSecretPresence(key) === 'absent';
}

function atomicPersistedSecretPresence(key: string): 'absent' | 'present' | 'unknown' {
  const filepath = path.join(SAFE_STORAGE_DIR(), key + '.enc');
  for (const candidate of [filepath, filepath + '.bak']) {
    try {
      fs.accessSync(candidate, fs.constants.F_OK);
      return 'present';
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return 'unknown';
    }
  }
  return 'absent';
}

function logUnreadableEncryptedRecord(
  key: string,
  presentMessage: string,
  absentMessage: string,
): void {
  const absentAndUnavailable =
    !isCredentialEncryptionAvailable() && atomicPersistedSecretPresence(key) === 'absent';
  log.warn(absentAndUnavailable ? absentMessage : presentMessage);
}

function writeAtomicSafe(
  key: string,
  value: string,
  preserveExistingBackup = false,
): boolean {
  assertNotClientModeLocalAuthWrite('writeAtomicSafe');
  if (!isCredentialEncryptionAvailable()) {
    logSafeStorageIssueOnce('encryption unavailable (atomic write)', key, undefined, {
      stage: 'backend',
      probeOk: false,
    });
    return false;
  }
  let encoded: string;
  try {
    encoded = safeStorage.encryptString(value).toString('base64');
    noteCredentialBackendOperational();
  } catch (err) {
    credentialBackendProbeFailed = true;
    if (app.isReady()) credentialEncryptionUnavailable = true;
    logSafeStorageIssueOnce('atomic encrypt failed', key, err, {
      stage: 'backend',
      probeOk: false,
    });
    return false;
  }
  try {
    assertLifecycleWriteCurrent();
    atomicWriteFileSync(path.join(SAFE_STORAGE_DIR(), `${key}.enc`), encoded, {
      preserveExistingBackup,
      durable: true,
    });
    return true;
  } catch (err) {
    logSafeStorageIssueOnce('atomic persist failed', key, err, { stage: 'io' });
    return false;
  }
}

function removeAtomicSafeOrThrow(key: string): void {
  assertNotClientModeLocalAuthWrite('removeAtomicSafeOrThrow');
  const filepath = path.join(SAFE_STORAGE_DIR(), `${key}.enc`);
  try {
    for (const candidate of [`${filepath}.bak`, filepath]) {
      assertLifecycleWriteCurrent();
      try {
        fs.unlinkSync(candidate);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
    }
  } catch (error) {
    logSafeStorageIssueOnce('atomic delete failed', key, error);
    throw new AuthApiError(
      'CREDENTIAL_STORE_UNAVAILABLE',
      503,
      'Could not clear saved account credentials',
    );
  }
}

function removeSafe(key: string): void {
  assertNotClientModeLocalAuthWrite('removeSafe');
  const filepath = path.join(SAFE_STORAGE_DIR(), `${key}.enc`);
  for (const candidate of [`${filepath}.bak`, filepath]) {
    assertLifecycleWriteCurrent();
    try {
      fs.unlinkSync(candidate);
    } catch {
    }
  }
  if (key === ACCOUNT_DELETION_RECEIPT_KEY) invalidateAccountDeletionReceiptPresenceCache();
}

function commitWithClearedAccountDeletionReceipt(commit: () => void): void {
  assertNotClientModeLocalAuthWrite('commitWithClearedAccountDeletionReceipt');
  if (isPassiveSharedUserDataInstance()) return commit();
  const primary = path.join(SAFE_STORAGE_DIR(), `${ACCOUNT_DELETION_RECEIPT_KEY}.enc`);
  const removed = new Map<string, string>();
  try {
    for (const filepath of [`${primary}.bak`, primary]) {
      try {
        const previousEncrypted = fs.readFileSync(filepath, 'utf8');
        assertLifecycleWriteCurrent();
        fs.unlinkSync(filepath);
        removed.set(filepath, previousEncrypted);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          logSafeStorageIssueOnce('account transition receipt clear failed', ACCOUNT_DELETION_RECEIPT_KEY, error);
          throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'Could not clear the previous account deletion receipt');
        }
      }
    }
    return commit();
  } catch (error) {
    try {
      for (const [filepath, previousEncrypted] of [...removed].reverse()) {
        atomicWriteFileSync(filepath, previousEncrypted);
      }
    } catch (restoreError) {
      logSafeStorageIssueOnce('account transition receipt restore failed', ACCOUNT_DELETION_RECEIPT_KEY, restoreError);
      throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'Could not restore the previous account deletion receipt');
    }
    throw error;
  } finally {
    invalidateAccountDeletionReceiptPresenceCache();
  }
}

function emptyAuthAccountVault(): AuthAccountVault {
  return {
    version: AUTH_ACCOUNT_VAULT_VERSION,
    activeAccountKey: null,
    resources: {},
    passports: {},
  };
}

function readAuthAccountLogoutTombstones(
  options: { recoverInvalid?: boolean; previousRead?: AtomicSafeReadResult } = {},
): string[] {
  const read = options.previousRead;
  const raw = read
    ? (read.status === 'ok' ? read.value : null)
    : readAtomicSafe(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, isPassiveSharedUserDataInstance());
  if (raw === null) {
    if (
      read?.status === 'absent' ||
      ((!read || read.status === 'backend-unavailable') &&
        isAtomicPersistedSecretAbsent(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY))
    ) {
      return [];
    }
    logUnreadableEncryptedRecord(
      AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
      'encrypted auth logout tombstones are temporarily unreadable',
      'encrypted auth logout tombstones are absent and the credential backend is unavailable',
    );
    if (options.recoverInvalid) return [];
    throw new AuthApiError(
      'CREDENTIAL_STORE_UNAVAILABLE',
      503,
      'Saved account logout state is temporarily unavailable',
    );
  }
  try {
    const parsed = JSON.parse(raw) as {
      version?: unknown;
      accountKeys?: unknown;
    };
    if (
      parsed.version !== AUTH_ACCOUNT_LOGOUT_TOMBSTONES_VERSION ||
      !Array.isArray(parsed.accountKeys)
    ) {
      throw new Error('unsupported auth logout tombstones');
    }
    const accountKeys = parsed.accountKeys.filter(
      (key): key is string => parseDesktopAccountKey(key) !== null,
    );
    if (accountKeys.length !== parsed.accountKeys.length) {
      throw new Error('invalid auth logout tombstone key');
    }
    return [...new Set(accountKeys)];
  } catch (error) {
    log.warn(
      'encrypted auth logout tombstones are invalid; refusing to read saved accounts',
      error,
    );
    if (options.recoverInvalid) return [];
    throw new AuthApiError(
      'CREDENTIAL_STORE_UNAVAILABLE',
      503,
      'Saved account logout state could not be read safely',
    );
  }
}

function writeAuthAccountLogoutTombstones(
  vault: AuthAccountVault,
  preserveExistingBackup = false,
): boolean {
  const accountKeys = [...new Set(vault.loggedOutAccountKeys ?? [])];
  if (accountKeys.length === 0) {
    try {
      removeAtomicSafeOrThrow(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
      return true;
    } catch {
      return false;
    }
  }
  return writeAtomicSafe(
    AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
    JSON.stringify({ version: AUTH_ACCOUNT_LOGOUT_TOMBSTONES_VERSION, accountKeys }),
    preserveExistingBackup,
  );
}

function accountVaultKey(realm: AuthRegion, membershipId: string): string {
  return JSON.stringify([realm, membershipId]);
}

function passportVaultKey(realm: AuthRegion, passportId: string): string {
  return JSON.stringify([realm, passportId]);
}

function isStoredAccountMetadata(value: unknown): value is StoredAccountMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Partial<StoredAccountMetadata>;
  return (
    typeof item.membershipId === 'string' &&
    typeof item.passportId === 'string' &&
    typeof item.displayName === 'string' &&
    (item.email === null || typeof item.email === 'string') &&
    (item.avatarUrl === null || typeof item.avatarUrl === 'string') &&
    (item.kind === 'personal' || item.kind === 'org') &&
    (item.role === 'owner' || item.role === 'admin' || item.role === 'member') &&
    (item.orgId === null || typeof item.orgId === 'string') &&
    (item.orgName === null || typeof item.orgName === 'string') &&
    (item.orgLogoUrl === null || typeof item.orgLogoUrl === 'string')
  );
}

function readAuthAccountVault(
  options: {
    allowUnreadable?: boolean;
    recoverInvalid?: boolean;
    previousRead?: AtomicSafeReadResult;
    previousLogoutRead?: AtomicSafeReadResult;
    allowUndecryptableReplacement?: boolean;
    allowUnreadableLogoutTombstones?: boolean;
  } = {},
): AuthAccountVault {
  let persistedLogoutKeys: string[];
  try {
    persistedLogoutKeys = readAuthAccountLogoutTombstones({
      recoverInvalid: options.recoverInvalid,
      previousRead: options.previousLogoutRead,
    });
  } catch (error) {
    if (options.allowUnreadableLogoutTombstones) {
      persistedLogoutKeys = [];
    } else if (options.allowUnreadable) {
      return emptyAuthAccountVault();
    } else {
      throw error;
    }
  }
  const read = options.previousRead;
  const raw = read
    ? (read.status === 'ok' ? read.value : null)
    : readAtomicSafe(AUTH_ACCOUNT_VAULT_KEY, isPassiveSharedUserDataInstance());
  if (raw === null) {
    if (
      read?.status === 'absent' ||
      ((!read || read.status === 'backend-unavailable') && isAtomicPersistedSecretAbsent(AUTH_ACCOUNT_VAULT_KEY))
    ) {
      return persistedLogoutKeys.length > 0
        ? { ...emptyAuthAccountVault(), loggedOutAccountKeys: persistedLogoutKeys }
        : emptyAuthAccountVault();
    }
    if (options.recoverInvalid && options.allowUndecryptableReplacement) {
      return persistedLogoutKeys.length > 0
        ? { ...emptyAuthAccountVault(), loggedOutAccountKeys: persistedLogoutKeys }
        : emptyAuthAccountVault();
    }
    logUnreadableEncryptedRecord(
      AUTH_ACCOUNT_VAULT_KEY,
      'encrypted auth account vault exists but is temporarily unreadable',
      'encrypted auth account vault is absent and the credential backend is unavailable',
    );
    if (options.allowUnreadable) return emptyAuthAccountVault();
    throw new AuthApiError(
      'CREDENTIAL_STORE_UNAVAILABLE',
      503,
      'Saved account credentials are temporarily unavailable',
    );
  }
  try {
    const parsed = JSON.parse(raw) as Partial<AuthAccountVault>;
    const persistedVersion = (parsed as { version?: unknown }).version;
    if (
      (persistedVersion !== 1 && persistedVersion !== AUTH_ACCOUNT_VAULT_VERSION) ||
      !parsed.resources ||
      typeof parsed.resources !== 'object' ||
      Array.isArray(parsed.resources) ||
      !parsed.passports ||
      typeof parsed.passports !== 'object' ||
      Array.isArray(parsed.passports) ||
      (parsed.loggedOutAccountKeys !== undefined && !Array.isArray(parsed.loggedOutAccountKeys)) ||
      (parsed.signedOutAt !== undefined && typeof parsed.signedOutAt !== 'number')
    ) {
      throw new Error('unsupported auth account vault');
    }
    const resources: Record<string, StoredResourceSession> = {};
    for (const [key, candidate] of Object.entries(parsed.resources)) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        if (options.allowUnreadable || options.recoverInvalid) continue;
        throw new Error('invalid saved resource credential');
      }
      const item = candidate as Partial<StoredResourceSession>;
      if (
        (item.realm !== 'cn' && item.realm !== 'global') ||
        typeof item.refreshToken !== 'string' ||
        !isStoredAccountMetadata(item.metadata) ||
        typeof item.lastUsedAt !== 'number'
      ) {
        if (options.allowUnreadable || options.recoverInvalid) continue;
        throw new Error('invalid saved resource credential');
      }
      resources[key] = item as StoredResourceSession;
    }
    const passports: Record<string, StoredPassportSession> = {};
    for (const [key, candidate] of Object.entries(parsed.passports)) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        if (options.allowUnreadable || options.recoverInvalid) continue;
        throw new Error('invalid saved Passport credential');
      }
      const item = candidate as Partial<StoredPassportSession>;
      if (
        (item.realm !== 'cn' && item.realm !== 'global') ||
        typeof item.passportId !== 'string' ||
        typeof item.accountRefreshToken !== 'string' ||
        !Array.isArray(item.memberships)
      ) {
        if (options.allowUnreadable || options.recoverInvalid) continue;
        throw new Error('invalid saved Passport credential');
      }
      const memberships = item.memberships.filter(isStoredAccountMetadata);
      if (
        !options.allowUnreadable &&
        !options.recoverInvalid &&
        memberships.length !== item.memberships.length
      ) {
        throw new Error('invalid saved Passport membership');
      }
      passports[key] = {
        realm: item.realm,
        passportId: item.passportId,
        accountRefreshToken: item.accountRefreshToken,
        memberships,
      };
    }
    const embeddedLogoutKeys = (parsed.loggedOutAccountKeys ?? []).filter(
      (key): key is string => parseDesktopAccountKey(key) !== null,
    );
    if (
      !options.allowUnreadable &&
      !options.recoverInvalid &&
      embeddedLogoutKeys.length !== (parsed.loggedOutAccountKeys?.length ?? 0)
    ) {
      throw new Error('invalid logged-out account key');
    }
    const loggedOutKeys = new Set([...persistedLogoutKeys, ...embeddedLogoutKeys]);
    const active = typeof parsed.activeAccountKey === 'string' ? parsed.activeAccountKey : null;
    const loggedOutAccountKeys = [...loggedOutKeys];
    return {
      version: AUTH_ACCOUNT_VAULT_VERSION,
      activeAccountKey: active && resources[active] && !loggedOutKeys.has(active) ? active : null,
      resources,
      passports,
      ...(loggedOutAccountKeys.length > 0 ? { loggedOutAccountKeys } : {}),
      ...(typeof parsed.signedOutAt === 'number' ? { signedOutAt: parsed.signedOutAt } : {}),
    };
  } catch (error) {
    if (options.recoverInvalid) {
      log.warn('encrypted auth account vault is invalid; recovering it for explicit login', error);
      return persistedLogoutKeys.length > 0
        ? { ...emptyAuthAccountVault(), loggedOutAccountKeys: persistedLogoutKeys }
        : emptyAuthAccountVault();
    }
    log.warn('encrypted auth account vault is invalid; ignoring it without deleting', error);
    if (options.allowUnreadable) return emptyAuthAccountVault();
    throw new AuthApiError(
      'CREDENTIAL_STORE_UNAVAILABLE',
      503,
      'Saved account credentials could not be read safely',
    );
  }
}

function writeAuthAccountVault(
  vault: AuthAccountVault,
  options: {
    replaceUnreadableLogoutTombstones?: boolean;
    preserveExistingBackup?: boolean;
    preserveExistingLogoutBackup?: boolean;
  } = {},
): boolean {
  assertNotClientModeLocalAuthWrite('writeAuthAccountVault');
  const previousLogoutRaw = readAtomicSafe(
    AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
    isPassiveSharedUserDataInstance(),
  );
  const previousLogoutWasAbsent =
    previousLogoutRaw === null && isAtomicPersistedSecretAbsent(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
  const previousLogoutUnreadable = previousLogoutRaw === null && !previousLogoutWasAbsent;
  const previousLogoutCiphertext = previousLogoutUnreadable
    ? readAtomicSafeCiphertext(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY)
    : null;
  if (
    previousLogoutUnreadable &&
    (!options.replaceUnreadableLogoutTombstones || previousLogoutCiphertext === null)
  ) {
    return false;
  }
  if (!writeAuthAccountLogoutTombstones(vault, options.preserveExistingLogoutBackup)) return false;
  if (
    writeAtomicSafe(
      AUTH_ACCOUNT_VAULT_KEY,
      JSON.stringify({ ...vault, version: 1 }),
      options.preserveExistingBackup,
    )
  ) {
    return true;
  }
  try {
    if (previousLogoutWasAbsent) {
      removeAtomicSafeOrThrow(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
    } else if (
      previousLogoutRaw !== null &&
      !writeAtomicSafe(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, previousLogoutRaw)
    ) {
      log.warn('failed to restore auth logout tombstones after vault write failure');
    } else if (
      previousLogoutUnreadable &&
      previousLogoutCiphertext !== null &&
      !writeAtomicSafeCiphertext(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, previousLogoutCiphertext)
    ) {
      log.warn('failed to restore unreadable auth logout tombstones after vault write failure');
    }
  } catch (error) {
    log.warn('failed to restore auth logout tombstones after vault write failure', error);
  }
  return false;
}

function writeAuthAccountVaultOrThrow(
  vault: AuthAccountVault,
  options: {
    replaceUnreadableLogoutTombstones?: boolean;
    preserveExistingBackup?: boolean;
    preserveExistingLogoutBackup?: boolean;
  } = {},
): undefined {
  if (writeAuthAccountVault(vault, options)) return;
  throw new AuthApiError(
    'CREDENTIAL_STORE_UNAVAILABLE',
    503,
    'Could not persist saved account credentials',
  );
}

function authAccountVaultLockPath(): string {
  return path.join(app.getPath('userData'), AUTH_ACCOUNT_VAULT_LOCK_FILE);
}

function accountVaultLockError(reason: 'busy' | 'unavailable'): AuthApiError {
  return new AuthApiError(
    'CREDENTIAL_STORE_UNAVAILABLE',
    503,
    `Saved account credentials are temporarily ${reason}`,
  );
}

async function transactAuthAccountVault<T>(
  operation: (vault: AuthAccountVault) => T | Promise<T>,
  afterPersist: (result: T) => void | Promise<void> = () => undefined,
  options: {
    recoverInvalidForExplicitLogin?: boolean;
    allowUnreadableLogoutTombstones?: boolean;
    replaceUnreadableLogoutTombstones?: boolean;
    waitWhileBusyAfterRotation?: boolean;
    commitLogout?: (persist: () => void) => void;
  } = {},
): Promise<T> {
  assertNotClientModeLocalAuthWrite('transactAuthAccountVault');
  type Attempt = { kind: 'busy' } | { kind: 'committed'; result: T };
  let reportedBusyWait = false;
  for (;;) {
    const attempt: Attempt = await withCrossProcessLock(
      authAccountVaultLockPath(),
      { label: 'auth-account-vault', waitMs: 5_000 },
      async (status) => {
        if (!status.held) {
          if (status.reason === 'busy' && options.waitWhileBusyAfterRotation) {
            return { kind: 'busy' };
          }
          throw accountVaultLockError(status.reason);
        }
        assertLifecycleWriteCurrent();
        const recoverVaultFromBackup = Boolean(
          options.recoverInvalidForExplicitLogin || isPassiveSharedUserDataInstance(),
        );
        const previousVaultRead = readAtomicSafeDetailed(
          AUTH_ACCOUNT_VAULT_KEY,
          recoverVaultFromBackup,
        );
        const previousRaw = previousVaultRead.status === 'ok' ? previousVaultRead.value : null;
        const previousWasAbsent = previousVaultRead.status === 'absent';
        const undecryptableVaultRecovery =
          options.recoverInvalidForExplicitLogin &&
          previousVaultRead.status === 'decrypt-failed'
            ? evaluateExplicitLoginVaultRecovery(
                previousVaultRead,
                probeCredentialEncryptionBackend,
              )
            : null;
        if (previousVaultRead.status === 'decrypt-failed' && undecryptableVaultRecovery?.recover) {
          log.warn(
            'replacing permanently undecryptable auth account vault during explicit login',
            buildSafeStorageIssueMeta(AUTH_ACCOUNT_VAULT_KEY, previousVaultRead.error, {
              stage: undecryptableVaultRecovery.stage,
              probeOk: undecryptableVaultRecovery.probeOk,
            }),
          );
        }
        const previousVaultCiphertext = undecryptableVaultRecovery?.recover
          ? undecryptableVaultRecovery.previousCiphertext
          : null;
        const previousLogoutRead = readAtomicSafeDetailed(
          AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
          isPassiveSharedUserDataInstance(),
        );
        const previousLogoutRaw = previousLogoutRead.status === 'ok' ? previousLogoutRead.value : null;
        const previousLogoutWasAbsent =
          previousLogoutRead.status === 'absent' ||
          (previousLogoutRead.status === 'backend-unavailable' &&
            isAtomicPersistedSecretAbsent(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY));
        const previousLogoutUnreadable = previousLogoutRaw === null && !previousLogoutWasAbsent;
        const previousLogoutCiphertext = previousLogoutUnreadable
          ? readAtomicSafeCiphertext(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY)
          : null;
        const vault = readAuthAccountVault({
          previousRead: previousVaultRead,
          previousLogoutRead,
          recoverInvalid: options.recoverInvalidForExplicitLogin,
          allowUndecryptableReplacement: undecryptableVaultRecovery?.recover === true,
          allowUnreadableLogoutTombstones: options.allowUnreadableLogoutTombstones,
        });
        const persist = () => writeAuthAccountVaultOrThrow(vault, {
          preserveExistingBackup:
            previousVaultRead.status === 'ok' && previousVaultRead.recoveredFromBackup === true,
          preserveExistingLogoutBackup:
            previousLogoutRead.status === 'ok' && previousLogoutRead.recoveredFromBackup === true,
          replaceUnreadableLogoutTombstones:
            options.replaceUnreadableLogoutTombstones || options.recoverInvalidForExplicitLogin,
        });
        const result = await commitLifecycleMutation(() => operation(vault), () => {
          if (options.commitLogout) options.commitLogout(persist);
          else persist();
        });
        try {
          await afterPersist(result);
          return { kind: 'committed', result };
        } catch (error) {
          if (previousWasAbsent) {
            removeAtomicSafeOrThrow(AUTH_ACCOUNT_VAULT_KEY);
          } else if (
            previousRaw !== null &&
            !writeAtomicSafe(AUTH_ACCOUNT_VAULT_KEY, previousRaw)
          ) {
            throw new AuthApiError(
              'CREDENTIAL_STORE_UNAVAILABLE',
              503,
              'Could not restore saved account credentials after a failed account switch',
            );
          } else if (
            previousVaultCiphertext !== null &&
            !writeAtomicSafeCiphertext(AUTH_ACCOUNT_VAULT_KEY, previousVaultCiphertext)
          ) {
            throw new AuthApiError(
              'CREDENTIAL_STORE_UNAVAILABLE',
              503,
              'Could not restore unreadable account credentials after a failed account switch',
            );
          }
          if (previousLogoutWasAbsent) {
            removeAtomicSafeOrThrow(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
          } else if (
            previousLogoutRaw !== null &&
            !writeAtomicSafe(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, previousLogoutRaw)
          ) {
            throw new AuthApiError(
              'CREDENTIAL_STORE_UNAVAILABLE',
              503,
              'Could not restore saved account logout state after a failed account switch',
            );
          } else if (
            previousLogoutUnreadable &&
            previousLogoutCiphertext !== null &&
            !writeAtomicSafeCiphertext(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, previousLogoutCiphertext)
          ) {
            throw new AuthApiError(
              'CREDENTIAL_STORE_UNAVAILABLE',
              503,
              'Could not restore unreadable account logout state after a failed account switch',
            );
          }
          throw error;
        }
      },
    );
    if (attempt.kind === 'committed') return attempt.result;
    if (!reportedBusyWait) {
      reportedBusyWait = true;
      log.warn('waiting for the account vault lock to persist a rotated credential');
    }
  }
}

async function mutateAuthAccountVault<T>(
  operation: (vault: AuthAccountVault) => T | Promise<T>,
  options: {
    allowUnreadableLogoutTombstones?: boolean;
    replaceUnreadableLogoutTombstones?: boolean;
    waitWhileBusyAfterRotation?: boolean;
    commitLogout?: (persist: () => void) => void;
  } = {},
): Promise<T> {
  return transactAuthAccountVault(operation, () => undefined, options);
}

async function clearAuthAccountVault(
  customize: (vault: AuthAccountVault) => void = () => undefined,
  afterPersist: () => void | Promise<void> = () => undefined,
): Promise<void> {
  assertNotClientModeLocalAuthWrite('clearAuthAccountVault');
  await withCrossProcessLock(
    authAccountVaultLockPath(),
    { label: 'auth-account-vault-clear', waitMs: 5_000 },
    async (status) => {
      if (!status.held) throw accountVaultLockError(status.reason);
      const vault = emptyAuthAccountVault();
      vault.activeAccountKey = null;
      vault.resources = {};
      vault.passports = {};
      vault.signedOutAt = Date.now();
      customize(vault);
      writeAuthAccountVaultOrThrow(vault, { replaceUnreadableLogoutTombstones: true });
      clearUnreadableLoginBackupsInDir(SAFE_STORAGE_DIR());
      pendingPassportAccountRotations.clear();
      await afterPersist();
    },
  );
}

async function persistLogoutTombstoneOnly(accountKey: string): Promise<void> {
  assertNotClientModeLocalAuthWrite('persistLogoutTombstoneOnly');
  const current = captureLifecycleSession();
  await withCrossProcessLock(
    authAccountVaultLockPath(),
    { label: 'auth-account-logout-tombstone', waitMs: 5_000 },
    async (status) => {
      if (!status.held) throw accountVaultLockError(status.reason);
      const existingKeys = readAuthAccountLogoutTombstones({ recoverInvalid: true });
      const vault = emptyAuthAccountVault();
      vault.loggedOutAccountKeys = [...new Set([...existingKeys, accountKey])];
      assertLifecycleSession(current);
      commitWithClearedAccountDeletionReceipt(() => {
        if (writeAuthAccountLogoutTombstones(vault)) return;
        throw new AuthApiError(
          'CREDENTIAL_STORE_UNAVAILABLE',
          503,
          'Could not persist saved account logout state',
        );
      });
    },
  );
}

function metadataFromMembership(
  membership: AuthMembership | AccountMembership,
  passportId: string,
): StoredAccountMetadata {
  return {
    membershipId: membership.id,
    passportId,
    displayName: membership.displayName,
    email: membership.email,
    avatarUrl: membership.avatarUrl ?? null,
    kind: membership.kind,
    role: membership.role,
    orgId: membership.orgId,
    orgName: membership.orgName,
    orgLogoUrl: membership.orgLogoUrl ?? null,
  };
}

async function rememberResourceSession(
  pair: AuthTokenPair,
  realm: AuthRegion,
  options: {
    markActive?: boolean;
    lastUsedAt?: number;
    validateBeforeWrite?: () => void;
  } = {},
): Promise<void> {
  const passportId = pair.membership.passportId;
  if (!passportId) {
    log.warn('resource session omitted passportId; keeping only the active compatibility record');
    return;
  }
  await mutateAuthAccountVault(
    (vault) => {
      options.validateBeforeWrite?.();
      writeResourceSessionToVault(vault, pair, realm, passportId, options);
    },
    { waitWhileBusyAfterRotation: true },
  );
}

function scheduleDesktopOrgSplashSync(
  membership: AuthMembership | null,
  expectedAuthEpoch: number,
  expectedUserId?: string,
  assertCurrent?: () => void,
): void {
  if (isPassiveSharedUserDataInstance()) return;
  if (authStateEpoch !== expectedAuthEpoch) return;
  if (expectedUserId && currentUser?.id !== expectedUserId) return;
  let userDataPath: string;
  try {
    userDataPath = app.getPath('userData');
  } catch {
    return;
  }
  if (!userDataPath) return;
  void syncDesktopOrgSplashCache({
    assertCurrent,
    userDataPath,
    membership,
    fetchImpl: (input, init) => desktopAuthFetch(input, { ...init, credentials: 'omit' }),
  });
}

type ResourceSessionReplacementResult = 'stored' | 'stale' | 'missing';

async function replaceResourceSessionIfCurrent(input: {
  accountKey: string;
  expectedRefreshToken: string;
  pair: AuthTokenPair;
  realm: AuthRegion;
  passportId: string;
  validateBeforeWrite?: () => void;
}): Promise<ResourceSessionReplacementResult> {
  return mutateAuthAccountVault(
    (vault) => {
      input.validateBeforeWrite?.();
      const current = vault.resources[input.accountKey];
      if (!current) return 'missing';
      if (current.refreshToken !== input.expectedRefreshToken) return 'stale';
      writeResourceSessionToVault(vault, input.pair, input.realm, input.passportId, {
        markActive: false,
      });
      return 'stored';
    },
    { waitWhileBusyAfterRotation: true },
  );
}

type RejectedResourceSessionRemovalResult = 'removed' | 'stale' | 'missing';

async function removeRejectedResourceSession(input: {
  accountKey: string;
  rejectedRefreshTokens: readonly string[];
  validateBeforeWrite?: () => void;
}): Promise<RejectedResourceSessionRemovalResult> {
  const rejectedRefreshTokens = new Set(input.rejectedRefreshTokens);
  return mutateAuthAccountVault((vault) => {
    input.validateBeforeWrite?.();
    const current = vault.resources[input.accountKey];
    if (!current) return 'missing';
    if (!rejectedRefreshTokens.has(current.refreshToken)) return 'stale';
    delete vault.resources[input.accountKey];
    if (vault.activeAccountKey === input.accountKey) vault.activeAccountKey = null;
    return 'removed';
  });
}

async function rememberPassportSession(input: {
  realm: AuthRegion;
  passportId: string;
  accountRefreshToken: string;
  memberships?: readonly (AuthMembership | AccountMembership | StoredAccountMetadata)[];
}): Promise<void> {
  await mutateAuthAccountVault((vault) => {
    writePassportSessionToVault(vault, input);
  });
}

function writePassportSessionToVault(
  vault: AuthAccountVault,
  input: {
    realm: AuthRegion;
    passportId: string;
    accountRefreshToken: string;
    memberships?: readonly (AuthMembership | AccountMembership | StoredAccountMetadata)[];
  },
): void {
  const key = passportVaultKey(input.realm, input.passportId);
  const previous = vault.passports[key];
  const loggedOutKeys = loggedOutAccountKeySet(vault);
  const memberships = (input.memberships ?? previous?.memberships ?? [])
    .map((membership) =>
      isStoredAccountMetadata(membership)
        ? membership
        : metadataFromMembership(membership, input.passportId),
    )
    .filter(
      (membership) => !loggedOutKeys.has(accountVaultKey(input.realm, membership.membershipId)),
    );
  vault.passports[key] = {
    realm: input.realm,
    passportId: input.passportId,
    accountRefreshToken: input.accountRefreshToken,
    memberships,
  };
  reconcileSavedAccountMetadata(vault, {
    realm: input.realm,
    passportId: input.passportId,
    memberships,
    passportMode: 'replace-passport',
  });
}

async function commitDesktopLoginSessions(
  input: {
    pair: AuthTokenPair;
    realm: AuthRegion;
    passportId?: string;
    accountRefreshToken?: string | null;
    memberships: readonly (AuthMembership | AccountMembership | StoredAccountMetadata)[];
    recoverInvalidForExplicitLogin?: boolean;
    restoreLoggedOutAccount?: boolean;
    accountToLogOut?: LoggedOutAccountIdentity;
    onLoggedOutPassportRemoved?: (session: StoredPassportSession) => void;
  },
  transition: {
    commit: () => void | Promise<void>;
    rollback: () => void | Promise<void>;
  },
): Promise<void> {
  await transactAuthAccountVault(
    (vault) => {
      const targetAccountKey = accountVaultKey(input.realm, input.pair.membership.id);
      if (input.accountToLogOut?.accountKey === targetAccountKey) {
        throw new AuthApiError(
          'INVALID_AUTH_ACTION',
          400,
          'Cannot activate and log out the same saved account',
        );
      }
      if (!input.passportId) {
        if (input.restoreLoggedOutAccount) {
          restoreLoggedOutVaultAccount(vault, targetAccountKey);
        }
        delete vault.signedOutAt;
        return;
      }
      writeResourceSessionToVault(vault, input.pair, input.realm, input.passportId, {
        restoreLoggedOutAccount: input.restoreLoggedOutAccount,
      });
      if (input.accountRefreshToken) {
        writePassportSessionToVault(vault, {
          realm: input.realm,
          passportId: input.passportId,
          accountRefreshToken: input.accountRefreshToken,
          memberships: input.memberships,
        });
      }
      if (input.accountToLogOut) {
        const removedPassport = removeLoggedOutVaultAccount(vault, input.accountToLogOut);
        if (removedPassport) input.onLoggedOutPassportRemoved?.(removedPassport);
      }
    },
    async () => {
      try {
        await transition.commit();
      } catch (error) {
        await transition.rollback();
        throw error;
      }
    },
    {
      recoverInvalidForExplicitLogin: input.recoverInvalidForExplicitLogin,
      waitWhileBusyAfterRotation: true,
    },
  );
}

type PassportSessionReplacementResult = 'stored' | 'stale' | 'write-failed';

async function replacePassportSessionIfCurrent(input: {
  realm: AuthRegion;
  passportId: string;
  expectedAccountRefreshToken: string;
  accountRefreshToken: string;
  memberships?: readonly (AuthMembership | AccountMembership | StoredAccountMetadata)[];
}): Promise<PassportSessionReplacementResult> {
  try {
    return await mutateAuthAccountVault(
      (vault) => {
        const key = passportVaultKey(input.realm, input.passportId);
        if (vault.passports[key]?.accountRefreshToken !== input.expectedAccountRefreshToken) {
          return 'stale';
        }
        writePassportSessionToVault(vault, input);
        return 'stored';
      },
      { waitWhileBusyAfterRotation: true },
    );
  } catch (error) {
    if (error instanceof AuthApiError && error.code === 'CREDENTIAL_STORE_UNAVAILABLE') {
      return 'write-failed';
    }
    throw error;
  }
}

async function removePassportSessionIfCurrent(
  realm: AuthRegion,
  passportId: string,
  expectedAccountRefreshToken: string,
): Promise<boolean> {
  return mutateAuthAccountVault((vault) => {
    const key = passportVaultKey(realm, passportId);
    if (vault.passports[key]?.accountRefreshToken !== expectedAccountRefreshToken) return false;
    delete vault.passports[key];
    return true;
  });
}

type PassportAccountRefreshPair = Awaited<ReturnType<CindyAuthClient['refreshAccount']>>;

const passportAccountRefreshFlights = new Map<string, Promise<PassportAccountRefreshPair>>();
const pendingPassportAccountRotations = new Map<string, {
  expectedAccountRefreshToken: string;
  accountRefreshToken: string;
}>();

function assertPassportReplacementStored(result: PassportSessionReplacementResult): void {
  if (result === 'stored') return;
  if (result === 'stale') {
    throw new AuthApiError(
      'AUTH_FLOW_SUPERSEDED',
      409,
      'Saved Passport session changed while it was being refreshed',
    );
  }
  throw new AuthApiError(
    'CREDENTIAL_STORE_UNAVAILABLE',
    503,
    'Could not persist the refreshed Passport session',
  );
}

async function commitDesktopRefreshCredentials(
  pair: AuthTokenPair,
  realm: AuthRegion,
  requestedRefreshToken: string,
  options: {
    allowUnclaimedVault?: boolean;
    expectedVaultRefreshToken?: string | null;
    validateBeforeWrite?: () => void;
  } = {},
): Promise<ActiveRefreshCredentialCommit> {
  const key = accountVaultKey(realm, pair.membership.id);
  let lostToSameAccount = false;
  return transactAuthAccountVault(
    (vault) => {
      options.validateBeforeWrite?.();
      const stored = vault.resources[key]?.refreshToken;
      const parked = unsavedSameAccountRotations.get(realm);
      const effectiveRequestedToken =
        parked?.accountKey === key &&
        parked.refreshToken === requestedRefreshToken &&
        stored !== undefined &&
        parked.rejectedSavedToken === stored
          ? stored
          : requestedRefreshToken;
      const sameAccountStillActive =
        vault.activeAccountKey === key &&
        typeof vault.signedOutAt !== 'number' &&
        !isLoggedOutVaultAccount(vault, key);
      let commit: ActiveRefreshCredentialCommit;
      if (
        options.expectedVaultRefreshToken !== undefined &&
        ((stored ?? null) !== options.expectedVaultRefreshToken ||
          typeof vault.signedOutAt === 'number' ||
          isLoggedOutVaultAccount(vault, key))
      ) {
        commit = 'discarded';
      } else {
        commit = applyRefreshedCredentialsToVault(vault, {
          pair,
          realm,
          requestedRefreshToken: effectiveRequestedToken,
          allowUnclaimedVault: options.allowUnclaimedVault,
          buildRegion: AUTH_REGION,
          readStoredSession: readPersistedAuthSession,
          readLegacyResourceRefreshToken: () => readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY),
        });
      }
      lostToSameAccount =
        commit !== 'active' &&
        sameAccountStillActive &&
        vault.resources[key]?.refreshToken !== pair.refreshToken;
      return commit;
    },
    (commit) => {
      if (commit === 'active') {
        writePersistedAuthSessionOrThrow(pair.refreshToken, realm);
      }
    },
    { waitWhileBusyAfterRotation: true },
  ).then((commit) => {
    if (commit === 'active') {
      if (unsavedSameAccountRotations.get(realm)?.accountKey === key) {
        unsavedSameAccountRotations.delete(realm);
      }
    } else if (lostToSameAccount) {
      unsavedSameAccountRotations.set(realm, { accountKey: key, refreshToken: pair.refreshToken });
    }
    const pending = pendingResourcePassportRecoveries.get(realm);
    if (pending) {
      if (commit === 'active' && pending.accountKey === accountVaultKey(realm, pair.membership.id)) {
        pendingResourcePassportRecoveries.delete(realm);
      } else if (commit !== 'active') {
        pending.completedTokens = [...new Set([...pending.completedTokens, requestedRefreshToken])];
      }
    }
    return commit;
  }).catch((error) => {
    log.warn('refresh credential save failed', { realm }, requestErrorMessage(error));
    throw error;
  });
}

async function refreshPassportSessionSingleFlight(
  client: CindyAuthClient,
  realm: AuthRegion,
  passportId: string,
  assertCurrent?: () => void,
): Promise<PassportAccountRefreshPair> {
  const key = passportVaultKey(realm, passportId);
  const existing = passportAccountRefreshFlights.get(key);
  if (existing) return existing;

  const flight = (async () => {
    const vault = readAuthAccountVault();
    for (const [pendingKey, pending] of pendingPassportAccountRotations) {
      if (vault.passports[pendingKey]?.accountRefreshToken !== pending.expectedAccountRefreshToken) {
        pendingPassportAccountRotations.delete(pendingKey);
      }
    }
    let current = vault.passports[key];
    const pending = pendingPassportAccountRotations.get(key);
    if (pending && current) {
      const result = await replacePassportSessionIfCurrent({
        realm,
        passportId,
        ...pending,
        memberships: current.memberships,
      });
      if (result !== 'write-failed') pendingPassportAccountRotations.delete(key);
      assertPassportReplacementStored(result);
      current = readAuthAccountVault().passports[key];
    }
    if (!current) {
      throw new AuthApiError('ACCOUNT_REAUTH_REQUIRED', 401, 'Saved account requires login');
    }
    try {
      assertCurrent?.();
      const pair = await client.refreshAccount(current.accountRefreshToken);
      const pending = {
        expectedAccountRefreshToken: current.accountRefreshToken,
        accountRefreshToken: pair.accountRefreshToken,
      };
      pendingPassportAccountRotations.set(key, pending);
      assertCurrent?.();
      const result = await replacePassportSessionIfCurrent({
        realm,
        passportId,
        ...pending,
        memberships: current.memberships,
      });
      if (result !== 'write-failed') pendingPassportAccountRotations.delete(key);
      assertPassportReplacementStored(result);
      return pair;
    } catch (error) {
      if (error instanceof AuthApiError &&
        (error.code === 'DEVICE_MISMATCH' || error.code === 'MEMBERSHIP_DISABLED')) {
        throw error;
      }
      if (isDefinitiveRefreshError(error)) {
        try {
          await removePassportSessionIfCurrent(realm, passportId, current.accountRefreshToken);
        } catch (cleanupError) {
          log.warn('failed to remove rejected Passport from saved-account vault', cleanupError);
        }
      }
      throw error;
    }
  })();
  passportAccountRefreshFlights.set(key, flight);
  try {
    return await flight;
  } finally {
    if (passportAccountRefreshFlights.get(key) === flight) {
      passportAccountRefreshFlights.delete(key);
    }
  }
}

async function rememberUpdatedMembershipMetadata(
  membership: AuthMembership,
  realm: AuthRegion,
  passportId: string,
): Promise<void> {
  if (isPassiveSharedUserDataInstance()) return;
  await mutateAuthAccountVault((vault) => {
    reconcileSavedAccountMetadata(vault, {
      realm,
      passportId,
      memberships: [metadataFromMembership(membership, passportId)],
      passportMode: 'patch-known',
    });
  });
}

async function removeVaultAccount(accountKey: string): Promise<void> {
  await mutateAuthAccountVault((vault) => {
    delete vault.resources[accountKey];
    if (vault.activeAccountKey === accountKey) vault.activeAccountKey = null;
  });
}

function bindResourcePairToSavedAccount(
  pair: AuthTokenPair,
  realm: AuthRegion,
  metadata: StoredAccountMetadata,
): AuthTokenPair {
  if (
    accountVaultKey(realm, pair.membership.id) !== accountVaultKey(realm, metadata.membershipId) ||
    (pair.membership.passportId !== undefined && pair.membership.passportId !== metadata.passportId)
  ) {
    throw new AuthApiError(
      'INVALID_RESPONSE',
      502,
      'Refreshed resource session does not match the selected saved account',
    );
  }
  return pair.membership.passportId
    ? pair
    : {
        ...pair,
        membership: { ...pair.membership, passportId: metadata.passportId },
      };
}


async function refreshSavedResourceSession(input: {
  client: CindyAuthClient;
  accountKey: string;
  realm: AuthRegion;
  metadata: StoredAccountMetadata;
  initialRefreshToken: string;
  expectedLoginFlowEpoch: number;
}): Promise<AuthTokenPair | null> {
  type RefreshAttemptData = AuthTokenPair | { error: { code: string } };
  const refreshError: { value: AuthApiError | null } = { value: null };
  const run = await runRefreshWithReplacementRetry<RefreshAttemptData>(input.initialRefreshToken, {
    doRefresh: async (refreshToken) => {
      assertLoginFlowCurrent(input.expectedLoginFlowEpoch);
      try {
        const pair = await input.client.refresh(refreshToken);
        return { ok: true, status: 200, data: pair };
      } catch (error) {
        if (!(error instanceof AuthApiError)) throw error;
        refreshError.value = error;
        return {
          ok: false,
          status: error.statusCode,
          data: { error: { code: error.code } },
        };
      }
    },
    readLatestStoredTokens: () => [
      readAuthAccountVault().resources[input.accountKey]?.refreshToken,
    ],
    maxReplacementRetries: REFRESH_TOKEN_REPLACEMENT_RETRY_LIMIT,
    replacementRecheck: {
      delaysMs: COLD_START_REFRESH_TOKEN_REPLACEMENT_RECHECK_DELAYS_MS,
      onBeforeRecheck: ({ delayMs }) =>
        log.warn(
          `saved Resource refresh lost a token rotation race — re-reading the vault after ${delayMs}ms`,
        ),
    },
    onReplacementRetry: () =>
      log.warn(
        'saved Resource refresh is retrying the replacement written by another app instance',
      ),
  });
  assertLoginFlowCurrent(input.expectedLoginFlowEpoch);

  if (run.result.ok) {
    const pair = bindResourcePairToSavedAccount(
      run.result.data as AuthTokenPair,
      input.realm,
      input.metadata,
    );
    const replacement = await replaceResourceSessionIfCurrent({
      accountKey: input.accountKey,
      expectedRefreshToken: run.requestedToken,
      pair,
      realm: input.realm,
      passportId: input.metadata.passportId,
      validateBeforeWrite: () => assertLoginFlowCurrent(input.expectedLoginFlowEpoch),
    });
    if (replacement === 'stored') return pair;
    throw new AuthApiError(
      'AUTH_FLOW_SUPERSEDED',
      409,
      'Saved Resource session changed while it was being refreshed',
    );
  }

  const lastRefreshError = refreshError.value;
  if (!lastRefreshError) {
    throw new AuthApiError(
      'INVALID_RESPONSE',
      502,
      'Saved Resource refresh failed without an error',
    );
  }
  if (!isDefinitiveRefreshError(lastRefreshError)) throw lastRefreshError;
  if (lastRefreshError.code === 'DEVICE_MISMATCH') throw lastRefreshError;

  const removal = await removeRejectedResourceSession({
    accountKey: input.accountKey,
    rejectedRefreshTokens: run.rejectedTokens,
    validateBeforeWrite: () => assertLoginFlowCurrent(input.expectedLoginFlowEpoch),
  });
  if (removal === 'stale') {
    throw new AuthApiError(
      'AUTH_FLOW_SUPERSEDED',
      409,
      'Saved Resource session was replaced by another app instance',
    );
  }
  return null;
}

function readPersistedAuthSession() {
  const raw = isPassiveSharedUserDataInstance()
    ? readAtomicSafe(AUTH_SESSION_KEY, true)
    : readSafe(AUTH_SESSION_KEY);
  return parseAuthSessionRecord(raw);
}

async function reconcileDesktopActiveAuthSession(): Promise<
  ReturnType<typeof readPersistedAuthSession>
> {
  const throwIfPermanentlyUndecryptable = (
    entries: readonly { key: string; read: AtomicSafeReadResult }[],
  ): void => {
    const decision = evaluateColdStartCredentialReadFailure(
      entries.map((entry) => entry.read),
      probeCredentialEncryptionBackend,
    );
    if (decision.action !== 'abandon-recovery') return;
    const failedKey =
      entries.find((entry) => entry.read.status === 'decrypt-failed')?.key ??
      entries[0]?.key ??
      AUTH_ACCOUNT_VAULT_KEY;
    log.warn(
      'persisted auth credentials are permanently undecryptable with the active encryption key; skipping cold-start recovery',
      buildSafeStorageIssueMeta(failedKey, decision.error, {
        stage: decision.stage,
        probeOk: decision.probeOk,
      }),
    );
    throw new UndecryptableCredentialError();
  };
  const repairRecoveredBackupOrThrow = (
    key: string,
    read: AtomicSafeReadResult,
    errorMessage: string,
  ): void => {
    if (
      isPassiveSharedUserDataInstance() ||
      read.status !== 'ok' ||
      read.recoveredFromBackup !== true
    ) {
      return;
    }
    if (!writeAtomicSafe(key, read.value, true)) {
      throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, errorMessage);
    }
  };
  return withCrossProcessLock(
    authAccountVaultLockPath(),
    { label: 'auth-account-vault-reconcile', waitMs: 5_000 },
    async (status) => {
      if (!status.held) throw accountVaultLockError(status.reason);
      const tombstonesRead = readAtomicSafeDetailed(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, true);
      const vaultRead = readAtomicSafeDetailed(AUTH_ACCOUNT_VAULT_KEY, true);
      let vault: AuthAccountVault;
      try {
        vault = readAuthAccountVault({
          previousRead: vaultRead,
          previousLogoutRead: tombstonesRead,
        });
      } catch (error) {
        if (error instanceof AuthApiError && error.code === 'CREDENTIAL_STORE_UNAVAILABLE') {
          throwIfPermanentlyUndecryptable([
            { key: AUTH_ACCOUNT_VAULT_KEY, read: vaultRead },
            { key: AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, read: tombstonesRead },
          ]);
        }
        throw error;
      }
      repairRecoveredBackupOrThrow(
        AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
        tombstonesRead,
        'Could not repair saved account logout state from backup',
      );
      repairRecoveredBackupOrThrow(
        AUTH_ACCOUNT_VAULT_KEY,
        vaultRead,
        'Could not repair saved account credentials from backup',
      );
      const sessionRead = readAtomicSafeDetailed(AUTH_SESSION_KEY, true);
      const session =
        sessionRead.status === 'ok' ? parseAuthSessionRecord(sessionRead.value) : null;
      if (typeof vault.signedOutAt === 'number') {
        if (!isPassiveSharedUserDataInstance()) {
          removeSafe(AUTH_SESSION_KEY);
          removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
          removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);
          removeSafe(LEGACY_REFRESH_TOKEN_KEY);
        }
        return null;
      }
      const activeResource = vault.activeAccountKey
        ? vault.resources[vault.activeAccountKey]
        : undefined;
      if (!activeResource) {
        if (sessionRead.status === 'ok') {
          if (session !== null) {
            repairRecoveredBackupOrThrow(
              AUTH_SESSION_KEY,
              sessionRead,
              'Could not repair saved account session from backup',
            );
          }
          return session;
        }
        const legacyRead = readAtomicSafeDetailed(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, true);
        if (legacyRead.status === 'ok') {
          if (
            sessionRead.status === 'io-error' ||
            sessionRead.status === 'backend-unavailable' ||
            (sessionRead.status === 'decrypt-failed' && !probeCredentialEncryptionBackend().ok)
          ) {
            throw new AuthApiError(
              'CREDENTIAL_STORE_UNAVAILABLE',
              503,
              'Saved account session is temporarily unavailable',
            );
          }
          repairRecoveredBackupOrThrow(
            LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
            legacyRead,
            'Could not repair legacy account session from backup',
          );
          return session;
        }
        if (sessionRead.status !== 'absent' || legacyRead.status !== 'absent') {
          throwIfPermanentlyUndecryptable([
            { key: AUTH_SESSION_KEY, read: sessionRead },
            { key: LEGACY_RESOURCE_REFRESH_TOKEN_KEY, read: legacyRead },
          ]);
          throw new AuthApiError(
            'CREDENTIAL_STORE_UNAVAILABLE',
            503,
            'Saved account session is temporarily unavailable',
          );
        }
        return session;
      }
      if (!session) {
        if (sessionRead.status === 'io-error' || sessionRead.status === 'backend-unavailable') {
          throw new AuthApiError(
            'CREDENTIAL_STORE_UNAVAILABLE',
            503,
            'Saved account session is temporarily unavailable',
          );
        }
        if (isPassiveSharedUserDataInstance()) return null;
        writePersistedAuthSessionOrThrow(activeResource.refreshToken, activeResource.realm);
        return {
          version: 1,
          realm: activeResource.realm,
          refreshToken: activeResource.refreshToken,
        };
      }
      repairRecoveredBackupOrThrow(
        AUTH_SESSION_KEY,
        sessionRead,
        'Could not repair saved account session from backup',
      );
      return session;
    },
  );
}

function readPersistedRefreshToken(realm = activeAuthRealm): string | null {
  const session = readPersistedAuthSession();
  return session?.realm === realm ? session.refreshToken : null;
}

function writePersistedAuthSession(refreshToken: string, realm = activeAuthRealm): boolean {
  assertNotClientModeLocalAuthWrite('writePersistedAuthSession');
  const written = writeSafe(AUTH_SESSION_KEY, serializeAuthSessionRecord(realm, refreshToken));
  if (written) mirrorLegacyResourceRefreshToken(refreshToken, realm);
  return written;
}

function writePersistedAuthSessionOrThrow(refreshToken: string, realm = activeAuthRealm): void {
  if (writePersistedAuthSession(refreshToken, realm)) return;
  throw new AuthApiError(
    'CREDENTIAL_STORE_UNAVAILABLE',
    503,
    'Could not persist the active account session',
  );
}

function restorePersistedAuthSessionIfCurrent(
  expectedRefreshToken: string,
  expectedRealm: AuthRegion,
  previousSession: ReturnType<typeof readPersistedAuthSession>,
): void {
  const expected = serializeAuthSessionRecord(expectedRealm, expectedRefreshToken);
  if (readSafe(AUTH_SESSION_KEY) !== expected) return;
  if (previousSession) {
    if (!writePersistedAuthSession(previousSession.refreshToken, previousSession.realm)) {
      log.warn('failed to restore the previous persisted auth session after login rollback');
    }
    return;
  }
  const removed = removeSafeIfUnchanged(AUTH_SESSION_KEY, expected);
  if (removed === 'deleted' && expectedRealm === AUTH_REGION) {
    removeSafeIfUnchanged(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, expectedRefreshToken);
  }
}

function mirrorLegacyResourceRefreshToken(refreshToken: string, realm: AuthRegion): void {
  if (realm !== AUTH_REGION) return;
  if (isPersistedSecretAbsent(LEGACY_RESOURCE_REFRESH_TOKEN_KEY)) return;
  if (readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY) === refreshToken) return;
  if (!writeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, refreshToken)) {
    log.warn(
      'failed to mirror the rotated refresh token into the legacy credential file; older shared-userData instances may not catch up until the next rotation',
    );
    return;
  }
  const rollBackMirror = (reason: string): void => {
    const rolledBack = removeSafeIfUnchanged(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, refreshToken);
    log.warn(
      `${reason} while mirroring the legacy refresh token — rolled back the mirror (${rolledBack})`,
    );
  };
  if (isPersistedSecretAbsent(AUTH_SESSION_KEY)) {
    rollBackMirror('persisted auth session disappeared');
    return;
  }
  const latestSession = readSafe(AUTH_SESSION_KEY);
  if (latestSession !== null && latestSession !== serializeAuthSessionRecord(realm, refreshToken)) {
    rollBackMirror('persisted auth session advanced past the mirrored token');
  }
}

async function clearConfirmedDeadRefreshTokens(
  realm: AuthRegion,
  deadTokens: readonly string[],
): Promise<void> {
  try {
    await mutateAuthAccountVault((vault) => {
      const activeKey = vault.activeAccountKey;
      const activeResource = activeKey ? vault.resources[activeKey] : undefined;
      if (
        !activeKey ||
        activeResource?.realm !== realm ||
        !deadTokens.includes(activeResource.refreshToken)
      ) {
        return;
      }
      delete vault.resources[activeKey];
      vault.activeAccountKey = null;
    });
  } catch (error) {
    log.error(
      'cold-start refresh: failed to remove the confirmed-dead active Resource from the account vault',
      error,
    );
  }
  let sessionOutcome: RemoveIfUnchangedResult = 'changed';
  for (const token of deadTokens) {
    sessionOutcome = removeSafeIfUnchanged(
      AUTH_SESSION_KEY,
      serializeAuthSessionRecord(realm, token),
    );
    if (sessionOutcome !== 'changed') break;
  }
  switch (sessionOutcome) {
    case 'deleted':
      log.warn(
        'cold-start refresh: definitive credential failure — cleared persisted auth session',
      );
      break;
    case 'changed':
      log.warn(
        'cold-start refresh: definitive credential failure, but the persisted auth session changed meanwhile — keeping the replacement',
      );
      break;
    case 'failed':
      log.error(
        'cold-start refresh: definitive credential failure, but deleting the persisted auth session failed — it is still on disk',
      );
      break;
  }

  if (realm !== AUTH_REGION) return;
  let legacyOutcome: RemoveIfUnchangedResult = 'changed';
  for (const token of deadTokens) {
    legacyOutcome = removeSafeIfUnchanged(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, token);
    if (legacyOutcome !== 'changed') break;
  }
  if (legacyOutcome === 'changed') {
    log.warn(
      'cold-start refresh: legacy refresh token is none of the tokens rejected this run — keeping the replacement written by another app instance',
    );
    return;
  }
  if (legacyOutcome === 'failed') {
    log.error(
      'cold-start refresh: failed to delete the mirrored legacy refresh token — it is still on disk and older instances may keep retrying it',
    );
  }
}

function readStoredRefreshTokenCandidates(realm: AuthRegion): readonly (string | null)[] {
  const vault = readAuthAccountVault();
  const activeResource = vault.activeAccountKey
    ? vault.resources[vault.activeAccountKey]
    : undefined;
  return [
    readPersistedRefreshToken(realm),
    activeResource?.realm === realm ? activeResource.refreshToken : null,
    realm === AUTH_REGION ? readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY) : null,
  ];
}

function readActiveVaultRefreshCandidate(): {
  accountKey: string;
  realm: AuthRegion;
  refreshToken: string;
} | null {
  const vault = readAuthAccountVault();
  const accountKey = vault.activeAccountKey;
  const resource = accountKey ? vault.resources[accountKey] : undefined;
  return accountKey && resource
    ? { accountKey, realm: resource.realm, refreshToken: resource.refreshToken }
    : null;
}

function readPersistedAccountDeletionReceipt() {
  const result = readLifecycleStoredSecret(ACCOUNT_DELETION_RECEIPT_KEY);
  return readLifecycleDeletionReceipt(() => result.status === 'ok' ? result.value : null, AUTH_REGION);
}

function writePersistedAccountDeletionReceipt(
  receiptToken: string,
  realm: AuthRegion,
  authIdentity: string,
): boolean {
  return writeSafe(
    ACCOUNT_DELETION_RECEIPT_KEY,
    serializeAccountDeletionReceiptRecord(realm, receiptToken, authIdentity),
  );
}

type RemoveIfUnchangedResult =
  | 'deleted'
  | 'changed'
  | 'failed';

function removeSafeIfUnchanged(key: string, expected: string): RemoveIfUnchangedResult {
  assertNotClientModeLocalAuthWrite('removeSafeIfUnchanged');
  const filepath = path.join(SAFE_STORAGE_DIR(), `${key}.enc`);
  type Identity = { kind: 'ok'; id: string } | { kind: 'absent' } | { kind: 'error' };
  const identity = (): Identity => {
    try {
      const s = fs.statSync(filepath);
      return { kind: 'ok', id: `${s.ino}:${s.mtimeMs}:${s.size}` };
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
        ? { kind: 'absent' }
        : { kind: 'error' };
    }
  };
  const before = identity();
  if (before.kind === 'absent') return 'deleted';
  if (before.kind === 'error') return 'failed';
  if (readSafe(key) !== expected) return 'changed';
  const after = identity();
  if (after.kind === 'absent') return 'deleted';
  if (after.kind === 'error') return 'failed';
  if (after.id !== before.id) return 'changed';
  try {
    fs.unlinkSync(filepath);
    try {
      fs.unlinkSync(`${filepath}.bak`);
    } catch {
    }
    if (key === ACCOUNT_DELETION_RECEIPT_KEY) invalidateAccountDeletionReceiptPresenceCache();
    return 'deleted';
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'deleted';
    logSafeStorageIssueOnce('delete failed', key, err);
    return 'failed';
  }
}

function generatePKCE(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

const API_FETCH_TIMEOUT_MS = 15_000;

async function apiFetch<T>(
  apiPath: string,
  options?: {
    method?: string;
    body?: unknown;
    token?: string | null;
    timeoutMs?: number;
    baseUrl?: string;
  },
): Promise<{ ok: boolean; status: number; data: T; retryAt?: number }> {
  const url = (options?.baseUrl ?? authServerUrl()) + apiPath;
  const method = options?.method ?? 'GET';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options?.token) {
    headers['Authorization'] = 'Bearer ' + options.token;
  }
  const effectiveTimeout = options?.timeoutMs ?? API_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer =
    effectiveTimeout > 0 ? setTimeout(() => controller.abort(), effectiveTimeout) : undefined;
  try {
    const response = await net.fetch(url, {
      method,
      headers,
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: effectiveTimeout > 0 ? controller.signal : undefined,
    });
    const retryAt =
      response.status === 429 || response.status === 503 ? retryAfterDeadline(response) : undefined;
    let data: T;
    try {
      data = (await response.json()) as T;
    } catch (error) {
      log.warn(
        'auth response read failed',
        apiPath,
        { status: response.status },
        requestErrorMessage(error),
      );
      return { ok: false, status: response.status, data: null as T, retryAt };
    }
    const errorCode = (data as AuthErrorResponse | null)?.error?.code;
    if (response.status === 401 && errorCode === 'ACCOUNT_UNAVAILABLE' && currentUser) {
      void invalidateSession('account-unavailable');
    }
    return {
      ok: response.ok,
      status: response.status,
      data,
      ...(retryAt !== undefined ? { retryAt } : {}),
    };
  } catch (error) {
    log.warn('auth request failed', apiPath, requestErrorMessage(error));
    return { ok: false, status: 0, data: null as T };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function requestAuthRefresh(
  refreshToken: string,
  realm = activeAuthRealm,
): Promise<AuthRefreshResult> {
  return apiFetch<RefreshResponse | AuthErrorResponse>('/api/auth/refresh', {
    method: 'POST',
    body: { refreshToken, deviceId },
    timeoutMs: 0,
    baseUrl: authServerUrl(realm),
  });
}

function getRefreshErrorCode(result: { data: unknown }): string | undefined {
  return (result.data as AuthErrorResponse | null)?.error?.code;
}


function mergeMembershipWithExisting(
  membership: AuthMembership,
  existing: CurrentUser | null,
): CurrentUser {
  const mapped = mapMembershipToAuthUser(membership);
  if (!existing || existing.id !== mapped.id) return mapped;
  return {
    ...mapped,
    avatar: mapped.avatar ?? existing.avatar,
    defaultModel: existing.defaultModel,
    defaultEffort: existing.defaultEffort,
    passportId: mapped.passportId || existing.passportId,
  };
}

async function withCloudOwnerCommit<T>(opts: {
  explicitLogin?: boolean;
  previousOwnerId: string | null;
  nextOwnerId: string;
  prepareTransition: () => Promise<void>;
  prepareCommit?: () => Promise<void>;
  commit: () => T | Promise<T>;
}): Promise<T> {
  assertNotClientModeLocalAuthWrite('withCloudOwnerCommit');
  if (isPassiveSharedUserDataInstance()) {
    return withGhostSkillProjectionReadOnlyOwner(opts.nextOwnerId, opts.commit);
  }
  let releaseBoundary: (() => void) | null = null;
  let heldOwnerChangeShell = false;
  let forceBumpGeneration = false;
  let result!: T;
  let committed = false;
  let commitApplied = false;
  let rollbackReservation: CloudOwnerDataReservation | null = null;
  try {
    result = await withGhostSkillProjectionOwnerCommit({
      previousOwnerId: opts.previousOwnerId,
      nextOwnerId: opts.nextOwnerId,
      prepareTransition: async ({ ownerChanged }) => {
        if (ownerChanged) {
          notifyRendererAuthBoundaryPending();
          enterOwnerChangeShellPending();
          heldOwnerChangeShell = true;
        }
        releaseBoundary = beginAppSessionBoundary();
        if (ownerChanged) {
          await opts.prepareTransition();
        } else {
          if (!projectionRepairTeardown) {
            throw new Error('Ghost projection repair requires a teardown hook');
          }
          forceBumpGeneration = true;
          await projectionRepairTeardown('same-owner-projection-recovery');
        }
      },
      prepareCommit: async () => {
        rollbackReservation = reserveCloudOwnerData(opts.nextOwnerId, opts.previousOwnerId, opts.explicitLogin);
        await opts.prepareCommit?.();
      },
      commit: async () => {
        const result = await opts.commit();
        commitApplied = true;
        const reservation = rollbackReservation as CloudOwnerDataReservation | null;
        if (reservation && !reservation.finalize()) {
          throw new Error('cloud owner data reservation finalization remains pending');
        }
        rollbackReservation = null;
        if (forceBumpGeneration) {
          const session = getActiveAppSession();
          commitActiveAppSession(session.mode, session.dataOwnerId ?? undefined, true);
        }
        return result;
      },
      onCommitFailure: ({ commitApplied: boundaryCommitApplied }) => {
        if (boundaryCommitApplied || commitApplied) return;
        const reservation = rollbackReservation as CloudOwnerDataReservation | null;
        if (!reservation) return;
        if (!reservation.rollback()) {
          throw new Error('cloud owner data reservation rollback remains pending');
        }
        rollbackReservation = null;
      },
    });
    committed = true;
  } finally {
    if (!committed && !commitApplied) {
      const reservation = rollbackReservation as CloudOwnerDataReservation | null;
      if (reservation?.rollback()) rollbackReservation = null;
    }
    const release = releaseBoundary as (() => void) | null;
    release?.();
    if (heldOwnerChangeShell) leaveOwnerChangeShellPending();
    if (release) notifyRenderer();
  }
  if (committed) requestStableOwnerPostCommit('owner-commit');
  return result;
}

async function withAccountFreeOwnerCommit(opts: {
  reason: string;
  nextMode: Extract<AppSessionMode, 'signed-out' | 'local'>;
  credentialStoreUnavailable?: boolean;
  preservePersistedRefreshToken?: boolean;
  notify?: boolean;
  clearOnFailure?: boolean;
  authAlreadyCleared?: boolean;
  validateBeforeCommit?: () => boolean;
  shouldClearOnFailure?: () => boolean;
  coldStartTimeoutRecovery?: boolean;
  preserveResourceRefreshUncertainty?: boolean;
}): Promise<void> {
  assertNotClientModeLocalAuthWrite('withAccountFreeOwnerCommit');
  let authCleared = opts.authAlreadyCleared ?? false;
  let releaseBoundary: (() => void) | null = null;
  let heldOwnerChangeShell = false;
  let forceBumpGeneration = false;
  const notify = opts.notify ?? true;
  const previousOwnerId = getActiveAppSession().dataOwnerId;
  if (isPassiveSharedUserDataInstance()) {
    if (opts.validateBeforeCommit && !opts.validateBeforeCommit()) {
      throw new AuthApiError(
        'AUTH_FLOW_SUPERSEDED',
        409,
        'Account-free owner transition was superseded before commit',
      );
    }
    if (!authCleared) {
      clearAuth({
        notify: false,
        nextMode: opts.nextMode,
        preservePersistedRefreshToken: true,
        credentialStoreUnavailable: opts.credentialStoreUnavailable,
        deferSessionCommit: true,
        coldStartTimeoutRecovery: opts.coldStartTimeoutRecovery,
        preserveResourceRefreshUncertainty: opts.preserveResourceRefreshUncertainty,
      });
      authCleared = true;
    }
    commitVolatileAppSession(opts.nextMode);
    if (notify) {
      notifyRenderer();
      notifyAuthListeners();
    }
    return;
  }
  const assertTransitionCurrent = () => {
    assertLifecycleWriteCurrent();
    if (opts.validateBeforeCommit && !opts.validateBeforeCommit()) {
      throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Account-free owner transition was superseded before commit');
    }
  };
  try {
    await withGhostSkillProjectionOwnerCommit({
      previousOwnerId,
      nextOwnerId: opts.nextMode === 'local' ? LOCAL_DATA_OWNER_ID : null,
      assertTransitionCurrent,
      prepareTransition: async ({ ownerChanged }) => {
        notifyRendererAuthBoundaryPending();
        enterOwnerChangeShellPending();
        heldOwnerChangeShell = true;
        releaseBoundary = beginAppSessionBoundary();
        if (ownerChanged) {
          if (!authSessionTeardown) {
            throw new Error('account-free owner transition requires a teardown hook');
          }
          await authSessionTeardown(opts.reason);
        } else {
          if (!projectionRepairTeardown) {
            throw new Error('account-free projection repair requires a teardown hook');
          }
          forceBumpGeneration = true;
          await projectionRepairTeardown(opts.reason);
        }
      },
      prepareCommit: async () => assertTransitionCurrent(),
      commit: () => {
        assertTransitionCurrent();
        if (!authCleared) {
          clearAuth({
            notify: false,
            nextMode: opts.nextMode,
            preservePersistedRefreshToken: opts.preservePersistedRefreshToken,
            credentialStoreUnavailable: opts.credentialStoreUnavailable,
            deferSessionCommit: true,
            coldStartTimeoutRecovery: opts.coldStartTimeoutRecovery,
            preserveResourceRefreshUncertainty: opts.preserveResourceRefreshUncertainty,
          });
          authCleared = true;
        }
        commitActiveAppSession(opts.nextMode);
        if (forceBumpGeneration) {
          commitActiveAppSession(opts.nextMode, undefined, true);
        }
        if (opts.coldStartTimeoutRecovery) localSessionBlock = undefined;
      },
    });
  } catch (error) {
    if (opts.clearOnFailure && (opts.shouldClearOnFailure?.() ?? true)) {
      assertLifecycleWriteCurrent();
      if (!authCleared) {
        clearAuth({
          notify: false,
          nextMode: 'signed-out',
          preservePersistedRefreshToken: opts.preservePersistedRefreshToken,
          credentialStoreUnavailable: opts.credentialStoreUnavailable,
          deferSessionCommit: true,
          coldStartTimeoutRecovery: opts.coldStartTimeoutRecovery,
          preserveResourceRefreshUncertainty: opts.preserveResourceRefreshUncertainty,
        });
        authCleared = true;
      }
      try {
        commitVolatileAppSession('signed-out');
      } catch (sessionError) {
        log.error('failed to commit volatile signed-out fallback', sessionError);
      }
    }
    throw error;
  } finally {
    const release = releaseBoundary as (() => void) | null;
    release?.();
    if (heldOwnerChangeShell) leaveOwnerChangeShellPending();
    if (release) notifyRenderer();
  }

  requestStableOwnerPostCommit('owner-commit');
  if (notify) {
    notifyRenderer();
    notifyAuthListeners();
  }
}

async function recoverAccountFreeOwnerAtStartup(
  mode: Extract<AppSessionMode, 'signed-out' | 'local'>,
  reason: string,
  credentialStoreUnavailable = false,
  opts: {
    coldStartTimeoutRecovery?: boolean;
    preserveResourceRefreshUncertainty?: boolean;
    captureLocalBlock?: boolean;
  } = {},
): Promise<void> {
  const hadLocalSessionBlock = Boolean((opts.captureLocalBlock || opts.coldStartTimeoutRecovery) && localSessionBlock);
  if (opts.captureLocalBlock && mode !== 'local') localSessionBlock = undefined;
  const startEpoch = authStateEpoch;
  const timeoutStillCurrent = opts.coldStartTimeoutRecovery
    ? () =>
        coldStartTimeoutFallbacks.containsOnlyFallbacks(startEpoch, authStateEpoch) &&
        !coldStartRecoveryStopped &&
        !coldStartRefreshAccepted &&
        accessToken === null &&
        currentUser === null
    : undefined;
  if (timeoutStillCurrent && !timeoutStillCurrent()) return;
  const ownerId = mode === 'local' ? LOCAL_DATA_OWNER_ID : null;
  if (isGhostSkillProjectionBoundaryStableForOwner(ownerId)) {
    if (hadLocalSessionBlock) localSessionBlock = undefined;
    if (credentialStoreUnavailable) credentialStoreHealth.noteStartupFailure();
    if (getActiveAppSession().mode !== mode || getActiveAppSession().dataOwnerId !== ownerId) {
      if (isPassiveSharedUserDataInstance()) {
        commitVolatileAppSession(mode);
      } else {
        commitActiveAppSession(mode);
      }
    }
    requestStableOwnerPostCommit('owner-already-stable');
    if (hadLocalSessionBlock) notifyRenderer();
    return;
  }
  await withAccountFreeOwnerCommit({
    reason,
    nextMode: mode,
    credentialStoreUnavailable,
    notify: false,
    clearOnFailure: mode === 'signed-out',
    preservePersistedRefreshToken: true,
    validateBeforeCommit: timeoutStillCurrent,
    shouldClearOnFailure: timeoutStillCurrent,
    coldStartTimeoutRecovery: opts.coldStartTimeoutRecovery,
    preserveResourceRefreshUncertainty: opts.preserveResourceRefreshUncertainty,
  }).catch((error: unknown) => {
    const block = error instanceof Error && 'localSessionBlock' in error && error.localSessionBlock;
    if (opts.captureLocalBlock && (block === 'other-instance' || block === 'unavailable')) {
      if (!coldStartRecoveryStopped && !accessToken && !currentUser) {
        localSessionBlock = block;
        if (!coldStartGateTimedOut) notifyRenderer();
      }
      return;
    }
    if (
      timeoutStillCurrent &&
      !timeoutStillCurrent() &&
      error instanceof AuthApiError &&
      error.code === 'AUTH_FLOW_SUPERSEDED'
    ) return;
    throw error;
  });
}

interface CloudOwnerDataReservation {
  rollback(): boolean;
  finalize(): boolean;
}

function recoverCloudOwnerDataReservations(
  committedOwnerId: string | null,
  nativeCommittedOwnerId: string | null = committedOwnerId,
): boolean {
  const profileRecovery = recoverPendingLocalProfileDataOwner(
    committedOwnerId,
    app.getPath('userData'),
    BRAND_IDENTITY.dbFilePrefix,
  );
  const nativeRecovery = recoverPendingLegacyNativeProviderAuthOwner(nativeCommittedOwnerId);
  return profileRecovery !== 'failed' && nativeRecovery !== 'failed';
}

function resolveProfileReservationOwnerId(ownerId: string): { id: string; firstOwner: boolean } {
  const nativeOwner = readLegacyNativeProviderAuthOwner();
  if (nativeOwner.status === 'failed') {
    throw new Error('native provider ownership could not be read before profile reservation');
  }
  return { id: nativeOwner.status === 'owned' ? nativeOwner.ownerId : ownerId, firstOwner: nativeOwner.status === 'none' };
}

function reserveCloudOwnerData(
  ownerId: string,
  previousOwnerId: string | null,
  explicitLogin = false,
): CloudOwnerDataReservation {
  const rollbackActions: Array<() => void> = [];
  try {
    if (!recoverCloudOwnerDataReservations(previousOwnerId)) {
      throw new Error('pending cloud owner data reservation recovery failed');
    }
    const profileOwner = resolveProfileReservationOwnerId(ownerId);
    const profileReservation = reserveLocalProfileDataOwnerDetailed(
      profileOwner.id,
      app.getPath('userData'),
      BRAND_IDENTITY.dbFilePrefix,
      explicitLogin && (previousOwnerId === null || previousOwnerId === LOCAL_DATA_OWNER_ID) && profileOwner.firstOwner,
    );
    if (profileReservation.status === 'failed') {
      throw new Error('local profile data reservation failed before cloud owner commit');
    }
    if (profileReservation.status === 'claimed' && profileReservation.claimToken) {
      rollbackActions.push(() => {
        releaseLocalProfileDataOwner(
          profileOwner.id,
          app.getPath('userData'),
          BRAND_IDENTITY.dbFilePrefix,
          profileReservation.claimToken!,
        );
      });
    }

    const authoritativeOwnerId = profileReservation.ownerId;
    if (!authoritativeOwnerId) {
      throw new Error('local profile data reservation did not identify its durable owner');
    }
    const nativeReservation = reserveLegacyNativeProviderAuthOwnerDetailed(authoritativeOwnerId);
    if (nativeReservation.status === 'failed') {
      throw new Error('native provider ownership reservation failed before cloud owner commit');
    }
    let nativeOwnerId = authoritativeOwnerId;
    if (nativeReservation.status === 'owned-by-other') {
      const nativeOwner = readLegacyNativeProviderAuthOwner();
      if (nativeOwner.status !== 'owned') {
        throw new Error('native provider ownership could not be verified before cloud owner commit');
      }
      nativeOwnerId = nativeOwner.ownerId;
    }
    if (nativeReservation.status === 'claimed' && nativeReservation.claimToken) {
      rollbackActions.push(() => {
        releaseLegacyNativeProviderAuthOwner(authoritativeOwnerId, nativeReservation.claimToken!);
      });
    }
    if (authoritativeOwnerId !== ownerId) {
      log.info('cloud owner committed without adopting legacy local data', {
        ownerId,
        authoritativeOwnerId,
        profileReservation: profileReservation.status,
        nativeReservation: nativeReservation.status,
      });
    }
    return {
      rollback: () => {
        for (const rollback of rollbackActions.reverse()) rollback();
        return recoverCloudOwnerDataReservations(previousOwnerId);
      },
      finalize: () => recoverCloudOwnerDataReservations(authoritativeOwnerId, nativeOwnerId),
    };
  } catch (error) {
    for (const rollback of rollbackActions.reverse()) rollback();
    throw error;
  }
}

function repairStableCloudOwnerDataReservationsWhileLocked(ownerId: string): boolean {
  let profileReservation: ReturnType<typeof reserveCommittedLocalProfileDataOwnerDetailed> = {
    status: 'failed',
  };
  let nativeReservation: ReturnType<typeof reserveCommittedLegacyNativeProviderAuthOwner> =
    'failed';

  if (!recoverCloudOwnerDataReservations(ownerId)) {
    log.error('stable cloud owner reservation recovery failed', { ownerId });
    return false;
  }
  try {
    const profileOwner = resolveProfileReservationOwnerId(ownerId);
    profileReservation = reserveCommittedLocalProfileDataOwnerDetailed(
      profileOwner.id,
      app.getPath('userData'),
      BRAND_IDENTITY.dbFilePrefix,
    );
  } catch (error) {
    log.warn('stable cloud owner local profile reservation repair failed', {
      ownerId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (profileReservation.status === 'failed' || !profileReservation.ownerId) {
    log.warn('stable cloud owner remains authenticated with local adoption fail-closed', {
      ownerId,
      profileReservation: profileReservation.status,
      nativeReservation,
    });
    return false;
  }
  const authoritativeOwnerId = profileReservation.ownerId;
  try {
    nativeReservation = reserveCommittedLegacyNativeProviderAuthOwner(authoritativeOwnerId);
  } catch (error) {
    log.warn('stable cloud owner native provider reservation repair failed', {
      ownerId,
      authoritativeOwnerId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (nativeReservation === 'failed') {
    log.warn('stable cloud owner remains authenticated with local adoption fail-closed', {
      ownerId,
      authoritativeOwnerId,
      profileReservation: profileReservation.status,
      nativeReservation,
    });
    return false;
  }
  if (nativeReservation === 'owned-by-other') {
    const nativeOwner = readLegacyNativeProviderAuthOwner();
    return nativeOwner.status === 'owned' && nativeOwner.ownerId === ownerId;
  }
  return authoritativeOwnerId === ownerId;
}

async function repairStableCloudOwnerDataReservations(ownerId: string): Promise<boolean> {
  try {
    return await withStableOwnerBoundaryMutation(ownerId, async () =>
      repairStableCloudOwnerDataReservationsWhileLocked(ownerId),
    );
  } catch (error) {
    log.warn('stable cloud owner reservation repair could not enter owner transaction', {
      ownerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

function commitCloudAppSession(ownerId: string, authRealmChanged = false): void {
  if (isPassiveSharedUserDataInstance()) {
    commitVolatileAppSession('cloud', ownerId, authRealmChanged);
  } else {
    commitActiveAppSession('cloud', ownerId, authRealmChanged);
  }
  if (authRealmChanged && !isAppSessionBoundaryPending()) notifyRenderer();
}

async function migrateLocalProviderBindingsAfterCloudCommit(ownerId: string): Promise<void> {
  if (isPassiveSharedUserDataInstance()) return;
  try {
    if (!(await repairStableCloudOwnerDataReservations(ownerId))) return;
    if (shouldDeferLocalNativeProviderTransfer(ownerId)) return;
    if (migrateLocalNativeProviderAuthBindings(ownerId)) {
      log.info('migrated local native provider bindings to first cloud owner', { ownerId });
    }
  } catch (error) {
    log.warn('local native provider binding migration failed', {
      ownerId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function finishColdStartSignedOut(
  reason: string,
  credentialStoreUnavailable = false,
  opts: { preserveResourceRefreshUncertainty?: boolean } = {},
): Promise<AuthState> {
  coldStartRecoveryActive = false;
  await recoverAccountFreeOwnerAtStartup('signed-out', reason, credentialStoreUnavailable, {
    ...opts,
    captureLocalBlock: true,
  });
  return snapshotLoggedOutAuthState();
}

export function setAccountSwitchTeardown(teardown: AccountSwitchTeardown | null): void {
  accountSwitchTeardown = teardown;
}

export function setAuthSessionTeardown(teardown: AuthSessionTeardown | null): void {
  authSessionTeardown = teardown;
}

export function setProjectionRepairTeardown(teardown: ProjectionRepairTeardown | null): void {
  projectionRepairTeardown = teardown;
}

export function setStableOwnerPostCommitTask(task: StableOwnerPostCommitTask | null): void {
  stableOwnerPostCommitCoordinator.setTask(task);
}

const BROWSER_AUTH_TIMEOUT_MS = 5 * 60_000;
const browserAuthorizationSlot = createAuthBrowserAuthorizationSlot();

const authLoopbackDevBridgeSlot = createAuthLoopbackDevBridgeSlot(() => app.isPackaged);

export function registerAuthLoopbackDevBridge(bridge: AuthLoopbackDevBridge): boolean {
  return authLoopbackDevBridgeSlot.register(bridge);
}

interface BrowserAuthorizationInput {
  kind: 'social' | 'sso';
  providerOrConnectionId: string;
  codeChallenge: string;
  state: string;
}

async function openSystemBrowserAuthorization(
  client: CindyAuthClient,
  loginRealm: AuthRegion,
  input: BrowserAuthorizationInput,
  signal: AbortSignal,
): Promise<{ code: string } | { error: string }> {
  const authApiBaseUrl = getClientEndpointForRealm(loginRealm, 'authApiBaseUrl');
  return new Promise((resolve) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const launchCancellation = new AbortController();
    const renderCallbackPage = (result: { code: string } | { error: string }): string => {
      const isError = 'error' in result;
      return renderAuthLoopbackPage({
        htmlLang: getResolvedMainLocale(),
        variant: isError ? 'error' : 'success',
        title: t(
          isError ? 'login.browserCallback.errorTitle' : 'login.browserCallback.successTitle',
        ),
        body: t(isError ? 'login.browserCallback.errorBody' : 'login.browserCallback.successBody'),
        detail: isError ? result.error : undefined,
        closeCountdown: isError ? undefined : t('login.browserCallback.closeCountdown'),
        action: isError
          ? {
              href: buildFocusDeepLink('desktop-login'),
              label: t('login.browserCallback.returnButton'),
            }
          : undefined,
      });
    };
    const server = createServer((req, res) => {
      const result = handleAuthLoopbackRequest(req, res, { state: input.state, authApiBaseUrl });
      if (!result || settled) return;
      authLoopbackDevBridgeSlot.notifyHtml(renderCallbackPage(result));
      finish(result);
    });

    const finish = (result: { code: string } | { error: string }) => {
      if (settled) return;
      settled = true;
      launchCancellation.abort();
      signal.removeEventListener('abort', cancel);
      if (timeout !== null) clearTimeout(timeout);
      closeAuthLoopbackServer(server);
      resolve(result);
    };

    const cancel = () => finish({ error: 'USER_CANCELLED' });
    signal.addEventListener('abort', cancel, { once: true });

    server.once('error', (error) => {
      log.warn('auth loopback listener failed', error);
      finish({ error: 'CALLBACK_LISTENER_FAILED' });
    });
    if (signal.aborted) {
      cancel();
      return;
    }
    timeout = setTimeout(() => finish({ error: 'REQUEST_TIMEOUT' }), BROWSER_AUTH_TIMEOUT_MS);
    server.listen(0, '127.0.0.1', () => {
      if (settled) {
        server.close();
        return;
      }
      const address = server.address() as AddressInfo;
      const redirectUri = `http://127.0.0.1:${address.port}/auth/callback`;
      const authUrl = client.buildAuthorizeUrl({ ...input, redirectUri });
      authLoopbackDevBridgeSlot.attach(finish, renderCallbackPage);
      if (settled) return;
      void launchAuthBrowser(() => shell.openExternal(authUrl), launchCancellation.signal).then(
        (launched) => {
          if (!launched.opened) finish({ error: launched.error });
        },
      );
    });
  });
}

function scheduleRefresh(token: string): void {
  refreshBackoff.clear();
  if (refreshTimer !== null) {
    refreshTimer();
    refreshTimer = null;
  }
  if (getInstanceConfig()) {
    refreshTimer = scheduleUnrefTimeout(() => { void refresh(); }, instanceRefreshDelay(token));
    return;
  }
  try {
    const delay = accessTokenRefreshDelayMs(token, Date.now());
    if (delay <= 0) {
      refresh();
    } else {
      refreshTimer = scheduleUnrefTimeout(() => refresh(), delay);
    }
  } catch {
  }
}

const REFRESH_TOKEN_REPLACEMENT_RETRY_LIMIT = 2;
const COLD_START_REFRESH_TOKEN_REPLACEMENT_RECHECK_DELAYS_MS = [100, 250] as const;
const RUNTIME_REFRESH_TOKEN_REPLACEMENT_RECHECK_DELAYS_MS = [250, 1000] as const;
const REPLACEMENT_INTEGRATION_RELOAD_RETRY_DELAYS_MS = [250, 1000, 3000] as const;

let persistedRefreshTokenNeedsIdentityCheck = false;
let lastAcceptedRefreshToken: string | null = null;
let replacementIntegrationReloadTimers: ReturnType<typeof setTimeout>[] = [];

const COLD_START_AUTH_GATE_TIMEOUT_MS = 20_000;

let authStateEpoch = 0;

const coldStartTimeoutFallbacks = new ColdStartAuthFallbackRegistry();

function scheduleCanaryFlagSync(input: {
  token: string;
  expectedAuthEpoch: number;
  expectedUserId: string;
}): void {
  void syncCanaryFlagAfterAuth(input, {
    fetchFeatureFlags: (token) =>
      apiFetch('/api/user/feature-flags', {
        token,
        baseUrl: getClientEndpoint('oauthBrokerApiBaseUrl'),
      }),
    readCurrentAuthIdentity: () => ({
      authEpoch: authStateEpoch,
      userId: currentUser?.id ?? null,
    }),
    persistFlag: (isCanary: boolean) => {
      canaryFlagStore.sync(isCanary);
      invalidateCanaryFlagCache();
    },
  })
    .then((outcome) => {
      scheduleNonXdOrgBetaDefault({
        expectedAuthEpoch: input.expectedAuthEpoch,
        expectedUserId: input.expectedUserId,
        defaultEnableBeta: outcome.defaultEnableBeta,
      });
      if (outcome.kind === 'synced') {
        log.info('canary feature flag synced: isCanary=%s', outcome.isCanary);
        notifyRenderer();
        return;
      }
      if (outcome.reason === 'stale-auth') {
        log.debug('discarded stale canary feature-flags response');
        return;
      }
      log.warn(
        'canary feature flag sync preserved local value: reason=%s status=%s',
        outcome.reason,
        outcome.status ?? '<none>',
      );
    })
    .catch((err) => {
      log.error('canary feature flag sync threw unexpectedly', err);
    });
}

function scheduleXdOrgBetaDefault(input: {
  expectedAuthEpoch: number;
  expectedUserId: string;
}): void {
  if (isPassiveSharedUserDataInstance()) return;
  const user = currentUser;
  if (!user) return;
  void maybeEnableXdOrgBetaDefault(
    {
      expectedAuthEpoch: input.expectedAuthEpoch,
      expectedUserId: input.expectedUserId,
      user: {
        membershipKind: user.membershipKind,
        orgName: user.orgName,
        orgSlug: decodeAccessTokenOrgSlug(accessToken),
      },
    },
    {
      readCurrentAuthIdentity: () => ({
        authEpoch: authStateEpoch,
        userId: currentUser?.id ?? null,
      }),
      readChannelState: () => ({
        enableBeta: readUpdateChannelSettings().enableBeta,
        isCustomized: isEnableBetaUserCustomized(),
      }),
      probeBetaManifest,
      enableBeta: () =>
        enableUncustomizedBetaChannel(
          () =>
            authStateEpoch === input.expectedAuthEpoch && currentUser?.id === input.expectedUserId,
        ),
    },
  )
    .then((outcome) => {
      if (outcome.kind === 'enabled') {
        log.info('xd org beta channel default enabled');
        return;
      }
      if (outcome.reason === 'stale-auth') {
        log.debug('discarded stale xd org beta default');
        return;
      }
      log.debug('xd org beta channel default skipped: reason=%s', outcome.reason);
    })
    .catch((err) => {
      log.error('xd org beta channel default threw unexpectedly', err);
    });
}

function scheduleNonXdOrgBetaDefault(input: {
  expectedAuthEpoch: number;
  expectedUserId: string;
  defaultEnableBeta?: boolean;
}): void {
  if (isPassiveSharedUserDataInstance()) return;
  const user = currentUser;
  if (!user) return;
  const request = {
    expectedAuthEpoch: input.expectedAuthEpoch,
    expectedUserId: input.expectedUserId,
    user: {
      membershipKind: user.membershipKind,
      orgName: user.orgName,
      orgSlug: decodeAccessTokenOrgSlug(accessToken),
    },
  } as const;
  if (
    shouldAttemptOrgBetaDefault({
      user: request.user,
      defaultEnableBeta: input.defaultEnableBeta,
    }) !== 'flag-enable'
  ) {
    return;
  }
  void maybeEnableNonXdOrgBetaDefault(request, {
    readCurrentAuthIdentity: () => ({
      authEpoch: authStateEpoch,
      userId: currentUser?.id ?? null,
    }),
    readChannelState: () => ({
      enableBeta: readUpdateChannelSettings().enableBeta,
      isCustomized: isEnableBetaUserCustomized(),
    }),
    probeBetaManifest,
    enableBeta: () =>
      enableUncustomizedBetaChannel(
        () =>
          authStateEpoch === input.expectedAuthEpoch && currentUser?.id === input.expectedUserId,
      ),
  })
    .then((outcome) => {
      if (outcome.kind === 'enabled') log.info('feature-flag beta channel default enabled');
      else if (outcome.reason === 'stale-auth') log.debug('discarded stale non-xd beta default');
      else log.debug('non-xd beta channel default skipped: reason=%s', outcome.reason);
    })
    .catch((err) => log.error('non-xd beta channel default threw unexpectedly', err));
}

let coldStartAuthInFlight: Promise<AuthState> | null = null;
let localSessionBlock: AuthState['localSessionBlock'];
let coldStartRecoveryActive = false;
let coldStartGateTimedOut = false;
let coldStartRefreshAccepted = false;
let coldStartRecoveryStopped = false;
let stopColdStartNetworkWatch: (() => void) | null = null;
const COLD_START_CREDENTIAL_RECOVERY_KEY = '__reconcile__';
type ColdStartRetryState = {
  refreshToken: string;
  realm: AuthRegion;
  backoff: AuthRefreshBackoff;
  failure?: AuthRefreshResult;
};
let coldStartRetryState: ColdStartRetryState | null = null;

let coldStartRetryWait: ((cancel?: boolean) => void) | null = null;

function isRecoveringSavedSession(): boolean {
  return (
    accessToken === null &&
    !coldStartRecoveryStopped &&
    (localSessionBlock !== undefined ||
      (coldStartRecoveryActive && coldStartAuthInFlight !== null && !credentialStoreHealth.unavailable))
  );
}

function clearColdStartNetworkWatch(): void {
  stopColdStartNetworkWatch?.();
  stopColdStartNetworkWatch = null;
}

function ensureColdStartNetworkWatch(): void {
  if (stopColdStartNetworkWatch !== null) return;
  stopColdStartNetworkWatch = watchNetworkChanges(() => {
    nudgeColdStartNetworkRecovery();
  });
}

function nudgeColdStartNetworkRecovery(): boolean {
  if (
    accessToken !== null ||
    coldStartRecoveryStopped ||
    coldStartAuthInFlight === null ||
    coldStartRetryState === null
  ) {
    return false;
  }
  if (!coldStartRetryState.backoff.nudgeColdStartNetworkRecovery(0)) return false;
  coldStartRetryWait?.();
  return true;
}

function startColdStartRecoveryTask(run: () => Promise<AuthState>): Promise<AuthState> {
  const clearedLocalSessionBlock = localSessionBlock !== undefined;
  localSessionBlock = undefined;
  coldStartRecoveryActive = true;
  coldStartGateTimedOut = false;
  coldStartRefreshAccepted = false;
  ensureColdStartNetworkWatch();
  const task = run().finally(() => {
    const shouldNotify =
      accessToken === null &&
      !coldStartRecoveryStopped &&
      (coldStartGateTimedOut || (clearedLocalSessionBlock && localSessionBlock === undefined));
    clearColdStartNetworkWatch();
    coldStartTimeoutFallbacks.clear();
    if (coldStartAuthInFlight === task) {
      coldStartAuthInFlight = null;
      coldStartRecoveryActive = false;
      coldStartGateTimedOut = false;
      coldStartRefreshAccepted = false;
    }
    if (shouldNotify) {
      notifyRenderer();
    }
  });
  coldStartAuthInFlight = task;
  return task;
}

function waitForColdStartRetry(retry: ColdStartRetryState): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (coldStartRetryWait === wake) coldStartRetryWait = null;
      resolve();
    };
    const tick = () => {
      const remaining = retry.backoff.runtimeRemaining(0);
      if (remaining <= 0) finish();
      else {
        timer = setTimeout(tick, Math.min(remaining, 2_147_483_647));
        timer.unref?.();
      }
    };
    const wake = (cancel = false) => {
      if (cancel) {
        finish();
        return;
      }
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      tick();
    };
    coldStartRetryWait = wake;
    tick();
  });
}

function stopColdStartRecovery(notify = true): void {
  const wasRecovering = isRecoveringSavedSession();
  if (localSessionBlock && getActiveAppSession().mode !== 'local') localSessionBlock = undefined;
  coldStartRecoveryStopped = true;
  coldStartRecoveryActive = false;
  coldStartRefreshAccepted = false;
  clearColdStartNetworkWatch();
  coldStartRetryWait?.(true);
  if (notify && wasRecovering) {
    notifyRenderer();
  }
}

function scheduleRefreshRetryAfterTransientFailure(
  epoch: number,
  retryAt?: number,
  networkFailure = false,
): void {
  if (epoch !== authStateEpoch) return;
  refreshBackoff.defer(epoch, retryAt, networkFailure);
  scheduleRefreshRetry(epoch);
}

function scheduleRefreshRetry(epoch: number): void {
  const delay = refreshBackoff.runtimeRemaining(epoch);
  if (refreshTimer !== null) {
    refreshTimer();
    refreshTimer = null;
  }
  const retry = () => {
    if (authStateEpoch !== epoch) return;
    const remaining = refreshBackoff.runtimeRemaining(epoch);
    if (remaining > 0) refreshTimer = scheduleUnrefTimeout(retry, remaining);
    else {
      refreshTimer = null;
      void refresh();
    }
  };
  refreshTimer = scheduleUnrefTimeout(retry, delay);
}

function clearReplacementIntegrationReloadTimers(): void {
  for (const timer of replacementIntegrationReloadTimers) {
    clearTimeout(timer);
  }
  replacementIntegrationReloadTimers = [];
}

const uncertainResourceRefreshTokens = new Map<AuthRegion, {
  accountKey: string;
  refreshToken: string;
  invalidConfirmed: boolean;
}>();
const pendingResourcePassportRecoveries = new Map<AuthRegion, {
  refreshToken: string;
  accountKey: string;
  rejectedTokens: readonly string[];
  completedTokens: readonly string[];
}>();
const unsavedSameAccountRotations = new Map<AuthRegion, {
  accountKey: string;
  refreshToken: string;
  rejectedSavedToken?: string;
}>();

async function recoverActiveResourceSession(
  realm: AuthRegion,
  rejectedRefreshToken: string,
  expectedActiveVaultAccountKey?: string,
): Promise<AuthTokenPair | null> {
  if (isPassiveSharedUserDataInstance()) return null;
  const vault = readAuthAccountVault();
  const key = vault.activeAccountKey;
  const resource = key ? vault.resources[key] : undefined;
  if (
    !key ||
    (expectedActiveVaultAccountKey !== undefined && key !== expectedActiveVaultAccountKey) ||
    !resource?.metadata ||
    resource.realm !== realm ||
    resource.refreshToken !== rejectedRefreshToken ||
    typeof vault.signedOutAt === 'number' ||
    isLoggedOutVaultAccount(vault, key)
  )
    return null;
  const metadata = resource.metadata;
  if (!vault.passports[passportVaultKey(realm, metadata.passportId)]) return null;
  const vaultOwnsRecovery = expectedActiveVaultAccountKey === key;
  const epoch = authStateEpoch;
  const loginEpoch = loginFlowEpoch;
  const assertCurrent = (retryAt?: number): void => {
    const latest = readAuthAccountVault();
    const session = readPersistedAuthSession();
    if (
      epoch !== authStateEpoch ||
      loginEpoch !== loginFlowEpoch ||
      latest.activeAccountKey !== key ||
      typeof latest.signedOutAt === 'number' ||
      isLoggedOutVaultAccount(latest, key) ||
      latest.resources[key]?.refreshToken !== rejectedRefreshToken ||
      (!vaultOwnsRecovery &&
        (session?.realm !== realm || session.refreshToken !== rejectedRefreshToken))
    ) {
      throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Saved session recovery was superseded', retryAt);
    }
  };
  assertCurrent();
  const client = createAuthClient(realm);
  let account: PassportAccountRefreshPair;
  try {
    account = await refreshPassportSessionSingleFlight(client, realm, metadata.passportId);
  } catch (error) {
    assertCurrent(error instanceof AuthApiError ? error.retryAt : undefined);
    throw error;
  }
  assertCurrent();
  let pair: AuthTokenPair;
  try {
    pair = await client.exchangeAccountMembership(account.accountToken, metadata.membershipId);
  } catch (error) {
    assertCurrent(error instanceof AuthApiError ? error.retryAt : undefined);
    throw error;
  }
  return bindResourcePairToSavedAccount(pair, realm, metadata);
}

async function runAuthRefreshWithReplacementRetry(
  initialRefreshToken: string,
  opts: {
    phase: 'cold-start' | 'runtime';
    realm: AuthRegion;
    withTransientRetry: boolean;
    expectedActiveVaultAccountKey?: string;
    rejectedRefreshTokens?: Set<string>;
    rateLimitDelayMs?: number;
    onFailure?: (info: RefreshFailureInfo) => void;
  },
): Promise<{
  result: AuthRefreshResult;
  attempts: number;
  requestedToken: string;
  replacementRetries: number;
  replacementRetryExhausted: boolean;
  failureAction?: RefreshFailureAction;
  rejectedTokens: readonly string[];
  expectedVaultRefreshToken?: string | null;
  expectedActiveVaultAccountKey?: string;
}> {
  let expectedVaultRefreshToken: string | null | undefined;
  let expectedActiveVaultAccountKey = opts.expectedActiveVaultAccountKey;
  const invalidRefreshTokens = new Set<string>();
  let pendingRecovery = pendingResourcePassportRecoveries.get(opts.realm);
  if (pendingRecovery) {
    const vault = readAuthAccountVault();
    if (vault.activeAccountKey === pendingRecovery.accountKey &&
      vault.resources[pendingRecovery.accountKey]?.realm === opts.realm &&
      vault.resources[pendingRecovery.accountKey]?.refreshToken === pendingRecovery.refreshToken &&
      typeof vault.signedOutAt !== 'number' && !isLoggedOutVaultAccount(vault, pendingRecovery.accountKey)) {
      initialRefreshToken = pendingRecovery.refreshToken;
      if (opts.phase === 'cold-start') expectedActiveVaultAccountKey ??= pendingRecovery.accountKey;
    } else {
      pendingResourcePassportRecoveries.delete(opts.realm);
      pendingRecovery = undefined;
    }
  }
  const run = await runRefreshWithReplacementRetry(initialRefreshToken, {
    doRefresh: async (refreshToken) => {
      if (pendingRecovery?.refreshToken === refreshToken) {
        invalidRefreshTokens.add(refreshToken);
        return { ok: false, status: 401, data: { error: { code: 'INVALID_REFRESH_TOKEN' } } };
      }
      const vault = readAuthAccountVault();
      const vaultTokens = new Map(
        Object.entries(vault.resources).map(
          ([key, resource]) => [key, resource.refreshToken] as const,
        ),
      );
      if (!expectedActiveVaultAccountKey && opts.phase === 'cold-start' && refreshToken !== initialRefreshToken) {
        const key = vault.activeAccountKey;
        const resource = key ? vault.resources[key] : undefined;
        if (key && resource?.realm === opts.realm && resource.refreshToken === refreshToken &&
          typeof vault.signedOutAt !== 'number' && !isLoggedOutVaultAccount(vault, key)) {
          expectedActiveVaultAccountKey = key;
        }
      }
      if (opts.phase === 'cold-start') log.info('cold-start auth stage', { stage: 'refresh-request-start' });
      const result = await requestAuthRefresh(refreshToken, opts.realm);
      if (opts.phase === 'cold-start') log.info('cold-start auth stage', { stage: 'refresh-response' });
      const code = getRefreshErrorCode(result);
      const terminal = isDefinitiveRefreshFailure(result) || isForeignDeviceRefreshFailure(result);
      if (code === 'INVALID_REFRESH_TOKEN') {
        invalidRefreshTokens.add(refreshToken);
        opts.rejectedRefreshTokens?.add(refreshToken);
        const parked = unsavedSameAccountRotations.get(opts.realm);
        if (parked?.refreshToken === refreshToken) {
          unsavedSameAccountRotations.delete(opts.realm);
        } else if (parked && vault.resources[parked.accountKey]?.refreshToken === refreshToken) {
          parked.rejectedSavedToken = refreshToken;
        }
      } else if (terminal) {
        invalidRefreshTokens.delete(refreshToken);
        opts.rejectedRefreshTokens?.delete(refreshToken);
      }
      const uncertain = uncertainResourceRefreshTokens.get(opts.realm);
      if (uncertain && uncertain.accountKey === vault.activeAccountKey &&
        uncertain.refreshToken === refreshToken &&
        vault.resources[uncertain.accountKey]?.refreshToken === refreshToken &&
        typeof vault.signedOutAt !== 'number' && !isLoggedOutVaultAccount(vault, uncertain.accountKey)) {
        if (code === 'INVALID_REFRESH_TOKEN') {
          uncertain.invalidConfirmed = true;
        } else if (terminal) {
          uncertainResourceRefreshTokens.delete(opts.realm);
          const pending = pendingResourcePassportRecoveries.get(opts.realm);
          if (pending?.accountKey === uncertain.accountKey && pending.refreshToken === refreshToken) {
            pendingResourcePassportRecoveries.delete(opts.realm);
          }
        }
      }
      if (result.ok || result.status === 0 || (result.status >= 200 && result.status < 300)) {
        const key = vault.activeAccountKey;
        if (key && vault.resources[key]?.realm === opts.realm &&
          vault.resources[key]?.refreshToken === refreshToken &&
          typeof vault.signedOutAt !== 'number' && !isLoggedOutVaultAccount(vault, key)) {
          const previous = uncertainResourceRefreshTokens.get(opts.realm);
          uncertainResourceRefreshTokens.set(opts.realm, {
            accountKey: key, refreshToken,
            invalidConfirmed: previous?.accountKey === key &&
              previous.refreshToken === refreshToken && previous.invalidConfirmed,
          });
        }
      }
      if (result.ok) {
        const pair = result.data as RefreshResponse;
        expectedVaultRefreshToken =
          vaultTokens.get(accountVaultKey(opts.realm, pair.membership.id)) ?? null;
      }
      return result;
    },
    readLatestStoredTokens: () => {
      if (expectedActiveVaultAccountKey) {
        const vault = readAuthAccountVault();
        if (vault.activeAccountKey !== expectedActiveVaultAccountKey) return [];
      }
      const parked = unsavedSameAccountRotations.get(opts.realm);
      const parkedCandidate = parked && readAuthAccountVault().activeAccountKey === parked.accountKey
        ? parked.refreshToken : null;
      return [...readStoredRefreshTokenCandidates(opts.realm), parkedCandidate].filter(
        (token) => !token || (!opts.rejectedRefreshTokens?.has(token) &&
          !pendingRecovery?.rejectedTokens.includes(token) &&
          !pendingRecovery?.completedTokens.includes(token)),
      );
    },
    transientRetry: opts.withTransientRetry
      ? {
          rateLimitDelayMs: opts.rateLimitDelayMs,
          onFailure: opts.onFailure,
        }
      : undefined,
    maxReplacementRetries: REFRESH_TOKEN_REPLACEMENT_RETRY_LIMIT,
    replacementRecheck: {
      delaysMs:
        opts.phase === 'cold-start'
          ? COLD_START_REFRESH_TOKEN_REPLACEMENT_RECHECK_DELAYS_MS
          : RUNTIME_REFRESH_TOKEN_REPLACEMENT_RECHECK_DELAYS_MS,
      onBeforeRecheck: ({ status, code, delayMs }) =>
        log.warn(
          `${opts.phase} refresh: stale refresh token failed status=${status} code=${code ?? '<none>'}, no replacement token on disk yet — re-reading after ${delayMs}ms before clearing auth`,
        ),
    },
    onReplacementRetry: ({ status, code }) =>
      log.warn(
        `${opts.phase} refresh: replacement-retry supersedes definitive failure status=${status} code=${code ?? '<none>'} — retrying with token written by another app instance`,
      ),
  });

  if (run.replacementRetryExhausted) {
    log.warn(
      `${opts.phase} refresh: stale refresh token kept being replaced after ${run.replacementRetries} replacement retries; keeping latest token on disk`,
    );
  }

  const uncertain = uncertainResourceRefreshTokens.get(opts.realm);
  const uncertainRefreshToken = pendingRecovery?.refreshToken ?? (
    uncertain && readAuthAccountVault().activeAccountKey === uncertain.accountKey
      ? uncertain.refreshToken : undefined
  );
  if (
    run.failureAction?.kind === 'definitive-failure' &&
    uncertainRefreshToken &&
    (invalidRefreshTokens.has(uncertainRefreshToken) ||
      (!run.rejectedTokens.includes(uncertainRefreshToken) &&
        (uncertain?.invalidConfirmed || opts.rejectedRefreshTokens?.has(uncertainRefreshToken))))
  ) {
    try {
      const pair = await recoverActiveResourceSession(
        opts.realm, uncertainRefreshToken, expectedActiveVaultAccountKey,
      );
      if (pair) {
        const vault = readAuthAccountVault();
        const key = accountVaultKey(opts.realm, pair.membership.id);
        if (vault.activeAccountKey === key && vault.resources[key]?.refreshToken === uncertainRefreshToken &&
          typeof vault.signedOutAt !== 'number' && !isLoggedOutVaultAccount(vault, key)) {
          pendingResourcePassportRecoveries.set(opts.realm, {
            refreshToken: uncertainRefreshToken, accountKey: key,
            rejectedTokens: [...new Set([...pendingRecovery?.rejectedTokens ?? [], ...run.rejectedTokens])],
            completedTokens: pendingRecovery?.completedTokens ?? [],
          });
        }
        return {
          ...run,
          requestedToken: uncertainRefreshToken,
          result: { ok: true, status: 200, data: pair },
          failureAction: undefined,
          expectedVaultRefreshToken: uncertainRefreshToken,
          expectedActiveVaultAccountKey,
        };
      }
      pendingResourcePassportRecoveries.delete(opts.realm);
    } catch (error) {
      if (!(error instanceof AuthApiError)) throw error;
      const vault = readAuthAccountVault();
      const key = vault.activeAccountKey;
      if (!isDefinitiveRefreshError(error) && key &&
        vault.resources[key]?.realm === opts.realm && vault.resources[key]?.refreshToken === uncertainRefreshToken &&
        typeof vault.signedOutAt !== 'number' && !isLoggedOutVaultAccount(vault, key)) {
        pendingResourcePassportRecoveries.set(opts.realm, {
          refreshToken: uncertainRefreshToken, accountKey: key,
          rejectedTokens: [...new Set([...pendingRecovery?.rejectedTokens ?? [], ...run.rejectedTokens])],
          completedTokens: pendingRecovery?.completedTokens ?? [],
        });
      } else {
        pendingResourcePassportRecoveries.delete(opts.realm);
      }
      return {
        ...run,
        requestedToken: uncertainRefreshToken,
        expectedActiveVaultAccountKey,
        result: {
          ok: false,
          status: error.statusCode,
          retryAt: error.retryAt,
          data: { error: { code: error.code, message: 'Saved session recovery failed' } },
        },
        failureAction: {
          kind: error.code === 'DEVICE_MISMATCH'
            ? 'foreign-device'
            : isDefinitiveRefreshError(error) ? 'definitive-failure' : 'transient-failure',
        },
      };
    }
  }
  return { ...run, expectedVaultRefreshToken, expectedActiveVaultAccountKey };
}

function broadcastToRenderers(channel: string, payload: unknown): void {
  const ownerStamp = getActiveDataOwnerPushStamp();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      if (ownerStamp === undefined) win.webContents.send(channel, payload);
      else win.webContents.send(channel, payload, ownerStamp);
    } catch (err) {
      log.warn(`broadcast '${channel}' to window failed (non-fatal)`, err);
    }
  }
}

function snapshotAuthState(): AuthState {
  if (delegatedHostAuth.state) return delegatedHostAuth.state;
  const appSession = getActiveAppSession();
  if (localSessionBlock && (appSession.mode === 'local' || isRecoveringSavedSession())) {
    return snapshotLoggedOutAuthState();
  }
  const isCloudAuthenticated =
    appSession.mode === 'cloud' && accessToken !== null && currentUser !== null;
  return {
    user: currentUser
      ? {
          id: currentUser.id,
          name: currentUser.name,
          avatar: currentUser.avatar,
          email: currentUser.email,
          defaultModel: currentUser.defaultModel,
          defaultEffort: currentUser.defaultEffort,
          membershipKind: currentUser.membershipKind,
          membershipRole: currentUser.membershipRole,
          orgId: currentUser.orgId,
          orgName: currentUser.orgName,
          orgSlug: decodeAccessTokenOrgSlug(accessToken),
          orgLogoUrl: currentUser.orgLogoUrl,
          tapdbChargeAlias: currentUser.tapdbChargeAlias,
          tapdbUsageAlias: currentUser.tapdbUsageAlias,
          passportId: currentUser.passportId,
        }
      : null,
    mode: appSession.mode,
    dataOwnerId: appSession.dataOwnerId,
    ownerGeneration: appSession.generation,
    canEnterApp: appSession.mode !== 'signed-out' && !isOwnerChangeShellPending(),
    isAuthenticated: isCloudAuthenticated,
    isCanary: currentUser !== null && readCachedCanaryFlag(),
    deviceId,
    hasAccountDeletionReceipt: hasCachedAccountDeletionReceipt(),
    accountDeletionRestored: accountDeletionRestoredNoticePending,
    credentialStoreUnavailable: credentialStoreHealth.unavailable,
    recoveringSession: appSession.mode === 'signed-out' && isRecoveringSavedSession(),
  };
}

function snapshotLoggedOutAuthState(ownerBoundaryPending = false): AuthState {
  const appSession = getActiveAppSession();
  return {
    user: null,
    mode: 'signed-out',
    dataOwnerId: null,
    ownerGeneration: appSession.generation,
    ownerBoundaryPending,
    canEnterApp: false,
    isAuthenticated: false,
    isCanary: false,
    deviceId,
    hasAccountDeletionReceipt: hasCachedAccountDeletionReceipt(),
    accountDeletionRestored: false,
    credentialStoreUnavailable: false,
    ...(!ownerBoundaryPending && !coldStartRecoveryStopped && localSessionBlock ? { localSessionBlock } : {}),
    recoveringSession: !ownerBoundaryPending && isRecoveringSavedSession(),
  };
}

function notifyRenderer(): void {
  broadcastToRenderers('auth:state-change', snapshotAuthState());
}

function notifyRendererAuthBoundaryPending(): void {
  broadcastToRenderers('auth:state-change', snapshotLoggedOutAuthState(true));
}

function notifySessionExpired(reason: SessionExpiredReason = 'unknown'): void {
  broadcastToRenderers('auth:session-expired', { message: '', reason });
}

type AuthListener = (state: AuthState) => void;
const authStateListeners = new Set<AuthListener>();

export function onAuthStateChange(listener: AuthListener): () => void {
  authStateListeners.add(listener);
  return () => authStateListeners.delete(listener);
}

function notifyAuthListeners(): void {
  const state = snapshotAuthState();
  for (const l of authStateListeners) {
    try {
      l(state);
    } catch (err) {
      log.error('auth state listener threw (non-fatal)', err);
    }
  }
}

const accessTokenRefreshListeners = new Set<() => void>();

export function onAccessTokenRefreshed(listener: () => void): () => void {
  accessTokenRefreshListeners.add(listener);
  return () => accessTokenRefreshListeners.delete(listener);
}

function notifyAccessTokenRefreshed(): void {
  for (const listener of accessTokenRefreshListeners) {
    try {
      listener();
    } catch (err) {
      log.error('access token refresh listener threw (non-fatal)', err);
    }
  }
}

async function clearPerAccountIntegrations(): Promise<void> {
}

function clearPerAccountIntegrationsInBackground(): void {
  void clearPerAccountIntegrations().catch((err) => {
    log.error('clear per-account integrations failed', err);
  });
}

function resetLoginFlowState(): void {
  loginLeave = undefined;
  handledLoginEmail = null;
  pendingPersonalLogin = null;
  loginFlowState = null;
  providerConfig = null;
  discoveredMethods = [];
  pendingAccountToken = null;
  pendingAccountRefreshToken = null;
  pendingAccountMemberships = [];
  pendingLoginTicket = null;
  pendingBindTicket = null;
  pendingSsoVerificationTicket = null;
  pendingSignupTicket = null;
  pendingAuthRealm = null;
  pendingAccountDeletionRestored = false;
}

function assertLoginFlowCurrent(expectedEpoch: number): void {
  if (loginFlowEpoch === expectedEpoch && (!loginLeave || loginLeave.epoch !== expectedEpoch || loginLeave.current())) return;
  throw new AuthApiError(
    'AUTH_FLOW_SUPERSEDED',
    409,
    'Login was cancelled or superseded by a newer flow',
  );
}

function sealLoginFlowCommit(expectedEpoch: number): () => void {
  sealedLoginFlowCommitDepths.set(
    expectedEpoch,
    (sealedLoginFlowCommitDepths.get(expectedEpoch) ?? 0) + 1,
  );
  return () => {
    const depth = sealedLoginFlowCommitDepths.get(expectedEpoch) ?? 0;
    if (depth <= 1) {
      sealedLoginFlowCommitDepths.delete(expectedEpoch);
      return;
    }
    sealedLoginFlowCommitDepths.set(expectedEpoch, depth - 1);
  };
}

function isLoginFlowCommitSealed(expectedEpoch: number): boolean {
  return (sealedLoginFlowCommitDepths.get(expectedEpoch) ?? 0) > 0;
}

function resetActiveAuthRealmToBuild(): void {
  activeAuthRealm = AUTH_REGION;
  resetClientEndpointRealm();
}

async function reloadPerAccountIntegrationsFromDisk(_accessToken: string | null): Promise<void> {
  void _accessToken;
}

function scheduleReplacementIntegrationReloadRetries(userId: string): void {
  clearReplacementIntegrationReloadTimers();
  const timers: ReturnType<typeof setTimeout>[] = [];
  for (const delayMs of REPLACEMENT_INTEGRATION_RELOAD_RETRY_DELAYS_MS) {
    const timer = setTimeout(() => {
      replacementIntegrationReloadTimers = replacementIntegrationReloadTimers.filter(
        (candidate) => candidate !== timer,
      );
      void (async () => {
        if (currentUser?.id !== userId || !accessToken) return;
        await reloadPerAccountIntegrationsFromDisk(accessToken);
      })().catch((err) => {
        log.error(
          `delayed integration reload after replacement account switch failed delayMs=${delayMs}`,
          err,
        );
      });
    }, delayMs);
    timers.push(timer);
  }
  replacementIntegrationReloadTimers = timers;
}

function clearAuth(
  opts: {
    notify?: boolean;
    nextMode?: Extract<AppSessionMode, 'signed-out' | 'local'>;
    credentialStoreUnavailable?: boolean;
    preservePersistedRefreshToken?: boolean;
    deferSessionCommit?: boolean;
    coldStartTimeoutRecovery?: boolean;
    preserveResourceRefreshUncertainty?: boolean;
  } = {},
): void {
  const notify = opts.notify ?? true;
  const epochBeforeClear = authStateEpoch;
  authStateEpoch += 1;
  if (opts.coldStartTimeoutRecovery) {
    coldStartTimeoutFallbacks.record(epochBeforeClear, authStateEpoch);
  } else {
    coldStartTimeoutFallbacks.clear();
    localSessionBlock = undefined;
    coldStartRecoveryActive = false;
    clearColdStartNetworkWatch();
    coldStartRetryWait?.(true);
    if (!opts.preserveResourceRefreshUncertainty) {
      uncertainResourceRefreshTokens.clear();
      pendingResourcePassportRecoveries.clear();
      unsavedSameAccountRotations.clear();
    }
  }
  refreshBackoff.clear();
  loginFlowEpoch += 1;
  credentialStoreHealth.reset();
  if (opts.credentialStoreUnavailable) credentialStoreHealth.noteStartupFailure();
  accessToken = null;
  pendingAccountToken = null;
  pendingAccountRefreshToken = null;
  pendingAccountMemberships = [];
  currentUser = null;
  accountDeletionRestoredNoticePending = false;
  confirmedAccountDeletionCredential = null;
  resetLoginFlowState();
  persistedRefreshTokenNeedsIdentityCheck = false;
  lastAcceptedRefreshToken = null;
  clearReplacementIntegrationReloadTimers();
  if (refreshTimer !== null) {
    refreshTimer();
    refreshTimer = null;
  }
  if (!opts.preservePersistedRefreshToken) {
    if (isPassiveSharedUserDataInstance()) {
      passiveLocalSignOut = true;
      log.info(
        'passive shared-userData instance keeps the persisted refresh token (local sign-out only)',
      );
    } else {
      removeSafe(AUTH_SESSION_KEY);
      removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
      removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);
      removeSafe(LEGACY_REFRESH_TOKEN_KEY);
    }
  }
  resetActiveAuthRealmToBuild();
  if (!isPassiveSharedUserDataInstance()) {
    clearActiveDesktopOrgSplash(app.getPath('userData'));
    canaryFlagStore.clear();
    invalidateCanaryFlagCache();
  }
  clearPerAccountIntegrationsInBackground();
  if (!opts.deferSessionCommit) {
    commitActiveAppSession(opts.nextMode ?? 'signed-out');
  }
  if (notify) {
    notifyRenderer();
    notifyAuthListeners();
  }
}

async function expireRuntimeAuth(
  previousUserId: string,
  reason: SessionExpiredReason = 'unknown',
  opts: { preservePersistedRefreshToken?: boolean } = {},
): Promise<void> {
  const expiredAccountKey = currentUser ? accountVaultKey(activeAuthRealm, currentUser.id) : null;
  if (
    expiredAccountKey &&
    !opts.preservePersistedRefreshToken &&
    !isPassiveSharedUserDataInstance()
  ) {
    try {
      await removeVaultAccount(expiredAccountKey);
    } catch (error) {
      log.warn('failed to remove expired account from saved-account vault', error);
    }
  }
  const releaseBoundary = beginAppSessionBoundary();
  clearAuth({
    notify: false,
    nextMode: 'signed-out',
    preservePersistedRefreshToken: opts.preservePersistedRefreshToken,
    deferSessionCommit: true,
  });
  try {
    await withAccountFreeOwnerCommit({
      reason,
      nextMode: 'signed-out',
      preservePersistedRefreshToken: opts.preservePersistedRefreshToken,
      notify: false,
      clearOnFailure: true,
      authAlreadyCleared: true,
    });
  } catch (err) {
    log.error('runtime auth expiry owner transition failed', err);
  } finally {
    releaseBoundary();
    notifyRenderer();
    notifyAuthListeners();
    notifySessionExpired(reason);
  }
}

export function invalidateSession(reason: string): Promise<void> {
  if (getInstanceConfig() && reason !== 'instance-grant-invalid') return Promise.resolve();
  if (sessionInvalidationPromise) return sessionInvalidationPromise;
  if (authRefreshOverride !== null) {
    const run = refresh().then(() => undefined, error => {
      log.warn('Host auth recheck unavailable; keeping delegated owner state', error);
    });
    sessionInvalidationPromise = run;
    void run.finally(() => {
      if (sessionInvalidationPromise === run) sessionInvalidationPromise = null;
    });
    return run;
  }

  assertLifecycleWriteCurrent();
  const rejectedAccountKey =
    currentUser && !isPassiveSharedUserDataInstance()
      ? accountVaultKey(activeAuthRealm, currentUser.id)
      : null;

  const releaseBoundary = beginAppSessionBoundary();
  clearAuth({ notify: false, nextMode: 'signed-out', deferSessionCommit: true });

  const afterClear = captureLifecycleSession();
  const run = Promise.resolve().then(async () => {
    if (rejectedAccountKey) {
      try {
        await withLifecycleWriteCheck(() => requireLifecycleSession(afterClear), () => removeVaultAccount(rejectedAccountKey));
      } catch (error) {
        log.warn('failed to remove rejected account from saved-account vault', error);
      }
    }
    try {
      assertLifecycleSession(afterClear);
      await withAccountFreeOwnerCommit({
        validateBeforeCommit: afterClear,
        shouldClearOnFailure: afterClear,
        reason,
        nextMode: 'signed-out',
        notify: false,
        clearOnFailure: true,
        authAlreadyCleared: true,
      });
    } catch (error) {
      log.error(`auth session owner transition on ${reason} failed`, error);
    } finally {
      releaseBoundary();
    }
    notifyRenderer();
    notifyAuthListeners();
  });
  sessionInvalidationPromise = run;
  notifySessionExpired(reason === 'account-unavailable' ? 'account-unavailable' : 'unknown');

  const clearIfCurrent = (): void => {
    if (sessionInvalidationPromise === run) sessionInvalidationPromise = null;
  };
  void run.then(clearIfCurrent, clearIfCurrent);
  return run;
}

export async function waitForSessionInvalidation(): Promise<void> {
  if (sessionInvalidationPromise) await sessionInvalidationPromise;
}

export function getAccessToken(): string | null {
  if (getInstanceConfig() && !instanceAuthReady(accessToken)) return null;
  return accessToken;
}

export function getActiveAuthRealm(): AuthRegion {
  return activeAuthRealm;
}

export function getLoginCaptchaChallengeUrl(): string {
  return authServerUrl(AUTH_REGION) + LOGIN_CAPTCHA_PAGE_PATH;
}

export function getSignedInAccountDevice(): ReturnType<typeof readDelegatedAccountDevice> {
  if (authRefreshOverride) return readDelegatedAccountDevice();
  return currentUser ? { realm: activeAuthRealm, membership: currentUser.id, authDevice: getDeviceId() } : null;
}

export function getCurrentUserId(): string | null {
  return currentUser?.id ?? null;
}

export function getCurrentOrganizationId(): string | null {
  return (delegatedHostAuth.state ? delegatedHostAuth.state.user?.orgId : currentUser?.orgId) ?? null;
}

export function peekCommittedAuthIdentity(): CommittedAuthIdentity | null {
  return projectCommittedAuthIdentity(currentUser, accessToken);
}

export function getCurrentMembershipDisplayName(): string | undefined {
  const displayName = currentUser?.membershipDisplayName.trim();
  return displayName || undefined;
}

export function getDeviceId(): string {
  return delegatedHostAuth.state?.deviceId || deviceId;
}

export function getRetiredDeviceIds(): readonly string[] {
  if (getDeviceId() !== deviceId) return [];
  return deviceIdentity.retiredDeviceIds ?? [];
}

export function replaceDeviceIdentityForNextStart(): void {
  const profileDir = profileDirForDeviceIdentity();
  if (deviceIdentity.source === 'override' || !deviceIdentity.hardwareId || !profileDir) {
    throw new Error('DEVICE_IDENTITY_NOT_REPLACEABLE');
  }
  writeReplacementDeviceId(profileDir, deviceIdentity.hardwareId, deviceId);
}

export function getAuthState(): AuthState {
  return snapshotAuthState();
}

function accountSummaryFromMetadata(
  accountKey: string,
  metadata: StoredAccountMetadata,
  activeAccountKey: string | null,
): DesktopSavedAccount {
  return {
    accountKey,
    displayName: metadata.displayName || metadata.email || 'Cindy',
    email: metadata.email,
    avatarUrl: metadata.avatarUrl,
    kind: metadata.kind,
    orgName: metadata.orgName,
    orgLogoUrl: metadata.orgLogoUrl,
    isCurrent: accountKey === activeAccountKey,
  };
}

function savedAccountSummaries(
  vault: AuthAccountVault,
  activeAccountKey: string | null,
): DesktopSavedAccount[] {
  const loggedOutKeys = loggedOutAccountKeySet(vault);
  const byKey = new Map<string, StoredAccountMetadata>();
  for (const [key, resource] of Object.entries(vault.resources)) {
    if (!loggedOutKeys.has(key)) byKey.set(key, resource.metadata);
  }
  for (const passport of Object.values(vault.passports)) {
    for (const membership of passport.memberships) {
      const key = accountVaultKey(passport.realm, membership.membershipId);
      if (!loggedOutKeys.has(key) && !byKey.has(key)) byKey.set(key, membership);
    }
  }
  return [...byKey.entries()]
    .map(([key, metadata]) => accountSummaryFromMetadata(key, metadata, activeAccountKey))
    .sort((left, right) => {
      if (left.isCurrent !== right.isCurrent) return left.isCurrent ? -1 : 1;
      const leftUsed = vault.resources[left.accountKey]?.lastUsedAt ?? 0;
      const rightUsed = vault.resources[right.accountKey]?.lastUsedAt ?? 0;
      return rightUsed - leftUsed || left.displayName.localeCompare(right.displayName);
    });
}

export function listSavedAccounts(): DesktopAccountSwitcherSnapshot {
  const vault = readAuthAccountVault({ allowUnreadable: true });
  const activeKey = currentUser ? accountVaultKey(activeAuthRealm, currentUser.id) : null;
  return {
    accounts: savedAccountSummaries(vault, activeKey),
    mutationAllowed: !isPassiveSharedUserDataInstance(),
  };
}

export async function syncSavedAccounts(): Promise<DesktopAccountSwitcherSnapshot> {
  assertNotClientModeLocalAuthWrite('syncSavedAccounts');
  if (isPassiveSharedUserDataInstance()) return listSavedAccounts();
  await syncSavedAccountsCore({
    readVault: readAuthAccountVault,
    refreshPassport: async (passport) => {
      await loadClientEndpointsForRealm(passport.realm);
      const client = createAuthClient(passport.realm);
      const pair = await refreshPassportSessionSingleFlight(
        client,
        passport.realm,
        passport.passportId,
      );
      return {
        accountToken: pair.accountToken,
        expectedAccountRefreshToken: pair.accountRefreshToken,
        accountRefreshToken: pair.accountRefreshToken,
      };
    },
    getMemberships: async (realm, accountToken) => {
      await loadClientEndpointsForRealm(realm);
      return createAuthClient(realm).getAccountMemberships(accountToken);
    },
    replacePassportIfCurrent: async (input) => {
      assertPassportReplacementStored(await replacePassportSessionIfCurrent(input));
      return 'stored';
    },
    onTransientError: (_realm, error) => {
      log.warn('saved account membership sync failed transiently', error);
    },
  });
  return listSavedAccounts();
}

export async function switchSavedAccount(
  rawAccountKey: unknown,
  options: {
    accountToLogOut?: LoggedOutAccountIdentity;
    onLoggedOutPassportRemoved?: (session: StoredPassportSession) => void;
    validateBeforeCommit?: (loginEpoch: number) => void;
  } = {},
): Promise<void> {
  assertNotClientModeLocalAuthWrite('switchSavedAccount');
  assertInstanceAuthMutationAllowed();
  const parsedKey = parseDesktopAccountKey(rawAccountKey);
  if (!parsedKey) throw new AuthApiError('INVALID_AUTH_ACTION', 400, 'Invalid account key');
  if (isPassiveSharedUserDataInstance()) {
    throw new AuthApiError(
      'PASSIVE_AUTH_MUTATION_BLOCKED',
      409,
      'This shared-data instance cannot switch accounts',
    );
  }
  if (currentUser && parsedKey === accountVaultKey(activeAuthRealm, currentUser.id)) return;

  let vault = readAuthAccountVault();
  if (isLoggedOutVaultAccount(vault, parsedKey)) {
    throw new AuthApiError('ACCOUNT_NOT_FOUND', 404, 'Saved account was logged out');
  }
  let resource: StoredResourceSession | undefined = vault.resources[parsedKey];
  let metadata = resource?.metadata;
  if (!metadata) {
    for (const passport of Object.values(vault.passports)) {
      const candidate = passport.memberships.find(
        (membership) => accountVaultKey(passport.realm, membership.membershipId) === parsedKey,
      );
      if (candidate) {
        metadata = candidate;
        break;
      }
    }
  }
  if (!metadata) throw new AuthApiError('ACCOUNT_NOT_FOUND', 404, 'Saved account not found');

  const realm =
    resource?.realm ??
    Object.values(vault.passports).find((passport) =>
      passport.memberships.some(
        (membership) => accountVaultKey(passport.realm, membership.membershipId) === parsedKey,
      ),
    )?.realm;
  if (!realm) throw new AuthApiError('ACCOUNT_NOT_FOUND', 404, 'Saved account realm missing');
  if (loginLeave) {
    if (isLoginFlowCommitSealed(loginFlowEpoch)) throw new AuthApiError('LOGIN_BUSY', 409, 'Login in progress');
    cancelAddAccountLogin();
  }
  const switchLoginFlowEpoch = loginFlowEpoch;
  stopColdStartRecovery();
  await loadClientEndpointsForRealm(realm);
  assertLoginFlowCurrent(switchLoginFlowEpoch);
  const client = createAuthClient(realm);
  let pair: AuthTokenPair | null = null;

  if (resource) {
    pair = await refreshSavedResourceSession({
      client,
      accountKey: parsedKey,
      realm,
      metadata,
      initialRefreshToken: resource.refreshToken,
      expectedLoginFlowEpoch: switchLoginFlowEpoch,
    });
    if (!pair) {
      resource = undefined;
      vault = readAuthAccountVault();
    }
  }

  if (!pair) {
    const passport = vault.passports[passportVaultKey(realm, metadata.passportId)];
    if (!passport) {
      throw new AuthApiError('ACCOUNT_REAUTH_REQUIRED', 401, 'Saved account requires login');
    }
    const accountPair = await refreshPassportSessionSingleFlight(
      client,
      realm,
      passport.passportId,
    );
    assertLoginFlowCurrent(switchLoginFlowEpoch);
    pair = await client.exchangeAccountMembership(accountPair.accountToken, metadata.membershipId);
    assertLoginFlowCurrent(switchLoginFlowEpoch);
    pair = bindResourcePairToSavedAccount(pair, realm, metadata);
    await rememberResourceSession(pair, realm, {
      markActive: false,
      validateBeforeWrite: () => assertLoginFlowCurrent(switchLoginFlowEpoch),
    });
  }

  if (!canRestoreAuthSessionForMembership(AUTH_REGION, realm, pair.membership.kind)) {
    throw new AuthApiError(
      'REGION_MISMATCH',
      409,
      'Personal accounts must match the installed build region',
    );
  }

  pendingAuthRealm = realm;
  pendingAccountRefreshToken = null;
  pendingAccountMemberships = [];
  try {
    await completeLogin({ status: 'ok', ...pair }, switchLoginFlowEpoch, {
      restoreLoggedOutAccount: false,
      accountToLogOut: options.accountToLogOut,
      onLoggedOutPassportRemoved: options.onLoggedOutPassportRemoved,
      validateBeforeCommit: options.validateBeforeCommit,
    });
  } catch (error) {
    pendingAuthRealm = null;
    throw error;
  }
}

export async function beginAddAccountLogin(check?: LeaveCheck): Promise<DesktopLoginActionResult> {
  assertNotClientModeLocalAuthWrite('beginAddAccountLogin');
  assertInstanceAuthMutationAllowed();
  if (isLoginFlowCommitSealed(loginFlowEpoch)) return { success: false, code: 'LOGIN_BUSY', state: null };
  if (loginLeave?.current() && !acceptsLoginDocument(check?.source)) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
  if (isPassiveSharedUserDataInstance()) {
    throw new AuthApiError(
      'PASSIVE_AUTH_MUTATION_BLOCKED',
      409,
      'This shared-data instance cannot add accounts',
    );
  }
  stopColdStartRecovery();
  loginFlowEpoch += 1;
  browserAuthorizationSlot.cancelActive();
  resetLoginFlowState();
  const epoch = loginFlowEpoch;
  const revision = loginPreviewRevision;
  loginLeave = check && bindLoginLeave(epoch, check);
  const result = await getLoginState();
  if (epoch !== loginFlowEpoch || revision !== loginPreviewRevision || !acceptsLoginDocument(check?.source)) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
  if (!result.success) {
    loginPreviewRevision++;
    if (check?.source) cancelAddAccountLogin();
    else loginLeave?.invalidate();
  }
  return result;
}

export function cancelAddAccountLogin(): void {
  if (isLoginFlowCommitSealed(loginFlowEpoch)) {
    log.info('add-account close ignored after accepted login commit began');
    return;
  }
  loginFlowEpoch += 1;
  browserAuthorizationSlot.cancelActive();
  resetLoginFlowState();
}

export function getCurrentDataOwnerId(): string | null {
  return getActiveAppSession().dataOwnerId;
}

export function isLocalMode(): boolean {
  return getActiveAppSession().mode === 'local';
}

export function hasNoPersistedAuthCredentials(): boolean {
  return (
    isPersistedSecretAbsent(AUTH_SESSION_KEY) &&
    isPersistedSecretAbsent(LEGACY_RESOURCE_REFRESH_TOKEN_KEY) &&
    isPersistedSecretAbsent(AUTH_ACCOUNT_VAULT_KEY)
  );
}

export async function enterLocalMode(validateBeforeCommit?: () => boolean): Promise<AuthState> {
  assertNotClientModeLocalAuthWrite('enterLocalMode');
  assertInstanceAuthMutationAllowed();
  stopColdStartRecovery();
  browserAuthorizationSlot.cancelActive();
  getProviderSecretStore().invalidateCaches();
  await withAccountFreeOwnerCommit({
    reason: 'enter-local-mode',
    nextMode: 'local',
    validateBeforeCommit,
  });
  return snapshotAuthState();
}

export async function exitLocalMode(validateBeforeCommit?: () => boolean): Promise<AuthState> {
  assertNotClientModeLocalAuthWrite('exitLocalMode');
  if (getActiveAppSession().mode !== 'local') return snapshotAuthState();
  await withAccountFreeOwnerCommit({
    reason: 'exit-local-mode',
    nextMode: 'signed-out',
    validateBeforeCommit,
  });
  return snapshotAuthState();
}

function requireAccountDeletionAccessToken(): string {
  if (!accessToken || !currentUser) {
    throw new AuthApiError('UNAUTHENTICATED', 401, 'Account deletion requires an active login');
  }
  return accessToken;
}

function currentAccountDeletionAuthIdentity(): string | null {
  if (!accessToken || !currentUser) return null;
  return currentUser.passportId || currentUser.id;
}

function commitAccountDeletionConfirmation(
  expectedIdentity: string,
  expectedRealm: AuthRegion,
  status: AccountDeletionStatus,
): AccountDeletionStatus {
  if (
    currentAccountDeletionAuthIdentity() !== expectedIdentity ||
    activeAuthRealm !== expectedRealm
  ) {
    throw new AuthApiError(
      'AUTH_FLOW_SUPERSEDED',
      409,
      'Account deletion was superseded by a newer auth action',
    );
  }
  confirmedAccountDeletionCredential = {
    epoch: authStateEpoch,
    identity: expectedIdentity,
    realm: expectedRealm,
  };
  return status;
}

async function runProtectedAuthRequest<T>(
  request: () => Promise<T>,
  ownsCurrentSession: () => boolean,
): Promise<T> {
  try {
    const result = await request();
    if (!ownsCurrentSession()) throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Auth session changed');
    return result;
  } catch (error) {
    if (
      error instanceof AuthApiError &&
      error.statusCode === 401 &&
      error.code === 'ACCOUNT_UNAVAILABLE' &&
      ownsCurrentSession()
    ) {
      void withoutLifecycleWriteCheck(() => invalidateSession('account-unavailable'));
    }
    throw error;
  }
}

function qrHandoffFailureCode(error: unknown): string {
  return error instanceof AuthApiError ? error.code : 'AUTH_REQUEST_FAILED';
}

function assertLifecycleSession(isCurrent: () => boolean): void {
  assertLifecycleWriteCurrent();
  requireLifecycleSession(isCurrent);
}

function requireLifecycleSession(isCurrent: () => boolean): void {
  if (!isCurrent()) throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Auth session changed');
}

function captureLifecycleSession(): () => boolean {
  const epoch = authStateEpoch;
  const realm = activeAuthRealm;
  const userId = currentUser?.id;
  return () => authStateEpoch === epoch && activeAuthRealm === realm && currentUser?.id === userId;
}

export async function createQrLoginHandoff(): Promise<DesktopQrHandoffResult> {
  try {
    if (!accessToken || !currentUser) throw new AuthApiError('UNAUTHENTICATED', 401, 'QR handoff requires login');
    const token = accessToken;
    const realm = activeAuthRealm;
    const created = await runProtectedAuthRequest(
      () => createAuthClient(realm).createQrHandoff(token),
      captureLifecycleSession(),
    );
    const name = localDeviceName().trim().slice(0, 64);
    const payload = encodeQrLoginUrl(qrLoginDownloadPageUrl(), {
      kind: 'handoff',
      region: created.region,
      id: created.handoffId,
      scanToken: created.scanToken,
      ...(name ? { deviceName: name } : {}),
      platform: process.platform,
    });
    return { success: true, handoffId: created.handoffId, payload, expiresAt: created.expiresAt };
  } catch (error) {
    const code = qrHandoffFailureCode(error);
    log.warn(`qr handoff create failed code=${code}`);
    return { success: false, code };
  }
}

export async function getQrLoginHandoffState(handoffId: string): Promise<DesktopQrHandoffStateResult> {
  try {
    if (!accessToken) throw new AuthApiError('UNAUTHENTICATED', 401, 'QR handoff requires login');
    const token = accessToken;
    const state = await runProtectedAuthRequest(
      () => createAuthClient(activeAuthRealm).qrHandoffState(token, handoffId),
      captureLifecycleSession(),
    );
    if (state.status === 'expired') return { success: true, status: 'expired' };
    const requester: QrRequesterInfo | undefined = state.requester;
    return {
      success: true,
      status: state.status,
      expiresAt: state.expiresAt,
      ...(requester ? { requester } : {}),
    };
  } catch (error) {
    const retryAt = error instanceof AuthApiError ? error.retryAt : undefined;
    return { success: false, code: qrHandoffFailureCode(error), ...(retryAt !== undefined ? { retryAt } : {}) };
  }
}

const decideLifecycleQr = createLifecycleQrDecisions();

export async function decideQrLoginHandoff(
  handoffId: string,
  approve: boolean,
): Promise<DesktopQrHandoffDecisionResult> {
  try {
    if (!accessToken) throw new AuthApiError('UNAUTHENTICATED', 401, 'QR handoff requires login');
    const token = accessToken;
    const isCurrent = captureLifecycleSession();
    const client = createAuthClient(activeAuthRealm);
    await decideLifecycleQr(authStateEpoch, handoffId, approve,
      () => runProtectedAuthRequest(() => client.decideQrHandoff(token, handoffId, approve), isCurrent),
      () => runProtectedAuthRequest(() => client.qrHandoffState(token, handoffId), isCurrent),
      isCurrent,
    );
    log.info(`qr handoff decided approve=${approve}`);
    return { success: true };
  } catch (error) {
    const code = qrHandoffFailureCode(error);
    log.warn(`qr handoff decision failed code=${code}`);
    return { success: false, code };
  }
}

export function getAccountDeletionAvailability(): Promise<AccountDeletionAvailability> {
  const token = requireAccountDeletionAccessToken();
  if (pendingAuthRealm !== null && pendingAuthRealm !== activeAuthRealm) {
    throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Auth realm changed');
  }
  return runProtectedAuthRequest(() => createAuthClient().getAccountDeletionAvailability(token), captureLifecycleSession());
}

async function withLifecycleReceiptLock<T>(current: () => boolean, operation: () => T): Promise<T> {
  assertLifecycleSession(current);
  return withCrossProcessLock(authAccountVaultLockPath(), { label: 'auth-account-vault', waitMs: 5_000 }, async lock => {
    if (!lock.held) throw accountVaultLockError(lock.reason);
    assertLifecycleSession(current);
    return operation();
  });
}

export async function requestAccountDeletionChallenge(): Promise<DesktopAccountDeletionChallenge> {
  confirmedAccountDeletionCredential = null;
  const token = requireAccountDeletionAccessToken();
  const expectedIdentity = currentAccountDeletionAuthIdentity();
  const expectedRealm = activeAuthRealm;
  if (!expectedIdentity) {
    throw new AuthApiError('UNAUTHENTICATED', 401, 'Account deletion requires an active login');
  }
  const isCurrent = captureLifecycleSession();
  const challenge = await runProtectedAuthRequest(() =>
    createAuthClient(expectedRealm).requestAccountDeletionChallenge(token),
    isCurrent,
  );
  if (
    currentAccountDeletionAuthIdentity() !== expectedIdentity ||
    activeAuthRealm !== expectedRealm
  ) {
    throw new AuthApiError(
      'AUTH_FLOW_SUPERSEDED',
      409,
      'Account deletion was superseded by a newer auth action',
    );
  }
  assertLifecycleSession(isCurrent);
  if (
    !await withLifecycleReceiptLock(isCurrent, () => writePersistedAccountDeletionReceipt(challenge.receiptToken, expectedRealm, expectedIdentity))
  ) {
    throw new AuthApiError(
      'ACCOUNT_DELETION_RECEIPT_STORE_FAILED',
      0,
      'Could not securely store the account deletion receipt',
    );
  }
  assertLifecycleSession(isCurrent);
  return {
    challengeId: challenge.challengeId,
    channel: challenge.channel,
    maskedTarget: challenge.maskedTarget,
    expiresAt: challenge.expiresAt,
  };
}

export async function confirmAccountDeletion(input: {
  challengeId: string;
  code: string;
}): Promise<AccountDeletionStatus> {
  const token = requireAccountDeletionAccessToken();
  const expectedIdentity = currentAccountDeletionAuthIdentity();
  if (!expectedIdentity) {
    throw new AuthApiError('UNAUTHENTICATED', 401, 'Account deletion requires an active login');
  }
  confirmedAccountDeletionCredential = null;
  const receipt = readPersistedAccountDeletionReceipt();
  if (!receipt) {
    throw new AuthApiError(
      'ACCOUNT_DELETION_RECEIPT_MISSING',
      400,
      'Request a new account deletion challenge',
    );
  }
  if (
    receipt.version !== 2 ||
    receipt.authIdentity !== expectedIdentity ||
    receipt.realm !== activeAuthRealm
  ) {
    throw new AuthApiError(
      'ACCOUNT_DELETION_RECEIPT_MISSING',
      400,
      'Request a new account deletion challenge',
    );
  }
  const client = createAuthClient(receipt.realm);
  const isCurrent = captureLifecycleSession();
  let status: AccountDeletionStatus;
  try {
    status = await runProtectedAuthRequest(() =>
      client.confirmAccountDeletion(token, {
        ...input,
        receiptToken: receipt.receiptToken,
        acknowledged: true,
      }),
      isCurrent,
    );
  } catch (error) {
    const ambiguous =
      error instanceof AuthApiError &&
      ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'INVALID_RESPONSE'].includes(error.code);
    if (!ambiguous || !isCurrent()) throw error;
    const recovered = await client.getAccountDeletionStatus(receipt.receiptToken).catch(() => null);
    if (!isCurrent() || !recovered || recovered.status === 'cancelled') throw error;
    status = recovered;
  }
  assertLifecycleSession(isCurrent);
  return commitAccountDeletionConfirmation(expectedIdentity, receipt.realm, status);
}

export async function getAccountDeletionStatus(): Promise<AccountDeletionStatus | null> {
  const isCurrent = captureLifecycleSession();
  return queryLifecycleDeletionStatus({
    readReceipt: readPersistedAccountDeletionReceipt,
    identity: currentAccountDeletionAuthIdentity(),
    realm: activeAuthRealm,
    isCurrent,
    query: async receipt => {
      const endpoints = await loadClientEndpointsForRealm(receipt.realm, 'read-only');
      requireLifecycleSession(isCurrent);
      return createAuthClient(receipt.realm, endpoints.authApiBaseUrl).getAccountDeletionStatus(receipt.receiptToken);
    },
  });
}

export function clearAccountDeletionReceipt(): Promise<void> {
  const current = captureLifecycleSession();
  const receipt = readPersistedAccountDeletionReceipt();
  const identity = currentAccountDeletionAuthIdentity();
  if (!receipt || (identity && (receipt.version !== 2 || receipt.authIdentity !== identity || receipt.realm !== activeAuthRealm))) return Promise.resolve();
  return withLifecycleReceiptLock(current, () => {
    const stored = readPersistedAccountDeletionReceipt();
    if (stored?.receiptToken !== receipt.receiptToken || stored.realm !== receipt.realm || stored.version !== receipt.version
      || (stored.version === 2 && receipt.version === 2 && stored.authIdentity !== receipt.authIdentity)) return;
    removeSafe(ACCOUNT_DELETION_RECEIPT_KEY);
  });
}

export function consumeAccountDeletionRestoredNotice(): boolean {
  if (!accountDeletionRestoredNoticePending) return false;
  assertLifecycleWriteCurrent();
  accountDeletionRestoredNoticePending = false;
  return true;
}

export function isConfirmedAccountDeletionSessionCurrent(): boolean {
  return (
    confirmedAccountDeletionCredential !== null &&
    confirmedAccountDeletionCredential.epoch === authStateEpoch &&
    currentAccountDeletionAuthIdentity() === confirmedAccountDeletionCredential.identity &&
    activeAuthRealm === confirmedAccountDeletionCredential.realm
  );
}

export async function clearLocalSessionAfterAccountDeletion(): Promise<boolean> {
  if (!isConfirmedAccountDeletionSessionCurrent()) return false;
  const expectedCredential = confirmedAccountDeletionCredential;
  const stillConfirmed = () => confirmedAccountDeletionCredential === expectedCredential && isConfirmedAccountDeletionSessionCurrent();
  const deletedPassportId = currentUser?.passportId ?? null;
  const deletedRealm = activeAuthRealm;
  if (deletedPassportId && !isPassiveSharedUserDataInstance()) {
    try {
      await withLifecycleWriteCheck(() => requireLifecycleSession(stillConfirmed), () => mutateAuthAccountVault((vault) => {
        for (const [key, resource] of Object.entries(vault.resources)) {
          if (
            resource.realm === deletedRealm &&
            resource.metadata.passportId === deletedPassportId
          ) {
            delete vault.resources[key];
            if (vault.activeAccountKey === key) vault.activeAccountKey = null;
          }
        }
        delete vault.passports[passportVaultKey(deletedRealm, deletedPassportId)];
      }));
    } catch {
      log.warn('failed to remove deleted account from saved-account vault');
    }
  }
  assertLifecycleSession(stillConfirmed);
  await withAccountFreeOwnerCommit({
    reason: 'account-deletion',
    nextMode: 'signed-out',
    clearOnFailure: true,
    validateBeforeCommit: () =>
      expectedCredential !== null &&
      confirmedAccountDeletionCredential === expectedCredential &&
      isConfirmedAccountDeletionSessionCurrent(),
    shouldClearOnFailure: () =>
      expectedCredential !== null &&
      confirmedAccountDeletionCredential === expectedCredential &&
      isConfirmedAccountDeletionSessionCurrent(),
  }).catch(() => { throw new Error('Account deletion cleanup unavailable'); });
  return true;
}

export function getServerProfile(): { name: string; avatar: string | null } | null {
  if (!currentUser) return null;
  return { name: currentUser.name, avatar: currentUser.avatar };
}

export interface ServerProfilePatch {
  displayName?: string;
  avatarUrl?: string | null;
}

interface PatchProfileResponse {
  membership?: AuthMembership;
  error?: { code?: string; message?: string };
}

export type UpdateServerProfileResult =
  | { ok: true; profile: { name: string; avatar: string | null } }
  | { ok: false; status: number; code?: string };

export async function updateServerProfile(
  patch: ServerProfilePatch,
): Promise<UpdateServerProfileResult> {
  if (!accessToken || !currentUser) {
    return { ok: false, status: 0, code: 'NOT_AUTHENTICATED' };
  }
  const epochAtStart = authStateEpoch;
  const result = await apiFetch<PatchProfileResponse>('/api/me/profile', {
    method: 'PATCH',
    body: patch,
    token: accessToken,
  });
  if (!result.ok) {
    const code = result.data?.error?.code;
    if (result.status === 401 && code === 'ACCOUNT_UNAVAILABLE') {
      void invalidateSession('account-unavailable');
    }
    return { ok: false, status: result.status, ...(code !== undefined ? { code } : {}) };
  }
  const membership = result.data?.membership;
  if (
    membership &&
    authStateEpoch === epochAtStart &&
    currentUser !== null &&
    currentUser.id === membership.id
  ) {
    currentUser = {
      ...currentUser,
      name: membership.displayName || currentUser.name,
      membershipDisplayName: membership.displayName,
      avatar: membership.avatarUrl ?? null,
    };
    await rememberUpdatedMembershipMetadata(
      membership,
      activeAuthRealm,
      membership.passportId ?? currentUser.passportId,
    );
    notifyRenderer();
    notifyAuthListeners();
    return { ok: true, profile: { name: currentUser.name, avatar: currentUser.avatar } };
  }
  return {
    ok: true,
    profile: {
      name: membership?.displayName ?? '',
      avatar: membership?.avatarUrl ?? null,
    },
  };
}

export function getContactChangeSession(): { realm: AuthRegion; passportId: string; epoch: number } | null {
  if (!accessToken || !currentUser?.passportId || isPassiveSharedUserDataInstance()) return null;
  return readLifecycleContactSession(
    { realm: activeAuthRealm, passportId: currentUser.passportId, membershipId: currentUser.id, epoch: authStateEpoch },
    () => readLifecycleStoredSecret(AUTH_ACCOUNT_VAULT_KEY), () => readLifecycleStoredSecret(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY),
  );
}

export function isContactChangeSessionCurrent(session: {
  realm: AuthRegion;
  passportId: string;
  epoch: number;
}): boolean {
  return (
    accessToken !== null &&
    currentUser?.passportId === session.passportId &&
    activeAuthRealm === session.realm &&
    authStateEpoch === session.epoch
  );
}

export async function issuePassportAccountToken(realm: AuthRegion, passportId: string): Promise<string> {
  const isCurrent = captureLifecycleSession();
  const pair = await withLifecycleWriteCheck(() => requireLifecycleSession(isCurrent), () =>
    refreshPassportSessionSingleFlight(createAuthClient(realm), realm, passportId, assertLifecycleWriteCurrent));
  assertLifecycleSession(isCurrent);
  return pair.accountToken;
}

export function createContactChangeAuthClient(realm: AuthRegion): CindyAuthClient {
  return createAuthClient(realm);
}

export function runProtectedAccountRequest<T>(
  session: { realm: AuthRegion; passportId: string; epoch: number },
  request: () => Promise<T>,
): Promise<T> {
  return runProtectedAuthRequest(request, () => isContactChangeSessionCurrent(session));
}

export async function reloadCurrentMembershipProfile(): Promise<void> {
  if (!accessToken || !currentUser) return;
  const token = accessToken;
  const epochAtStart = authStateEpoch;
  const realm = activeAuthRealm;
  const isCurrent = captureLifecycleSession();
  const me = await runProtectedAuthRequest(() => createAuthClient(realm).getMe(token), isCurrent);
  assertLifecycleSession(isCurrent);
  const membership = me.membership;
  scheduleDesktopOrgSplashSync(membership, epochAtStart, membership.id, () => assertLifecycleSession(isCurrent));
  if (
    authStateEpoch !== epochAtStart ||
    currentUser === null ||
    currentUser.id !== membership.id ||
    currentUser.email === membership.email
  ) {
    return;
  }
  currentUser = {
    ...currentUser,
    email: membership.email,
    name: currentUser.membershipDisplayName || membership.email || currentUser.name,
  };
  const passportId = currentUser.passportId;
  await withLifecycleWriteCheck(() => requireLifecycleSession(isCurrent), () => rememberUpdatedMembershipMetadata(membership, realm, passportId));
  assertLifecycleSession(isCurrent);
  notifyRenderer();
  notifyAuthListeners();
}

let enterpriseGuestSignIn: Promise<AuthState> | null = null;
let cloudGuestReconnectStarted = false;
let cloudDesktopTestEnrollment: Promise<void> | null = null;

function cloudGuestStore() {
  return {
    read(key: string) {
      const value = readAtomicSafe(key);
      if (value === null && !isAtomicPersistedSecretAbsent(key))
        throw new Error('Cloud guest credential storage is unavailable');
      return value;
    },
    write(key: string, value: string) {
      if (!writeAtomicSafe(key, value)) throw new Error('Cloud guest credential storage is unavailable');
    },
    remove: removeSafe,
    withLock<T>(task: () => Promise<T>) {
      return withCrossProcessLock(authAccountVaultLockPath(), { label: 'cloud-guest-pkce', waitMs: 5_000 }, async (lock) => {
        if (!lock.held) throw accountVaultLockError(lock.reason);
        return task();
      });
    },
  };
}

function cloudGuestSignedOut(): boolean {
  return !localSessionBlock && !currentUser && !accessToken && !pendingAuthRealm && !enterpriseGuestSignIn && !coldStartAuthInFlight &&
    !isAuthFlowBusy() && !isOwnerChangeShellPending() && !credentialStoreHealth.unavailable &&
    getActiveAppSession().mode !== 'local' &&
    isPersistedSecretAbsent(AUTH_SESSION_KEY) && isPersistedSecretAbsent(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
}

function startCloudGuestReconnect(): void {
  if (process.platform !== 'linux' || cloudGuestReconnectStarted || isPassiveSharedUserDataInstance()) return;
  cloudGuestReconnectStarted = true;
  void (async () => {
    const guest = await readCloudGuest();
    if (!guest) return;
    const store = cloudGuestStore();
    await watchCloudGuestReconnect(guest, deviceId, authServerUrl(AUTH_REGION), store, desktopAuthFetch, {
      prepare: () => {
        if (!cloudGuestSignedOut()) return null;
        const epoch = loginFlowEpoch;
        const authEpoch = authStateEpoch;
        const superseded = () => epoch !== loginFlowEpoch || authEpoch !== authStateEpoch || !cloudGuestSignedOut();
        return async (grant) => {
          if (superseded()) return;
          const client = createAuthClient(AUTH_REGION);
          const pair = await client.exchangeAuthorizationCode(grant.code, grant.verifier);
          if (pair.status !== 'ok') throw new Error('Cloud guest reconnect did not complete');
          if (pair.membership.kind !== 'org' || pair.membership.id !== guest.membershipId ||
            pair.membership.orgId !== guest.organizationId || superseded()) {
            await client.logout(pair.accessToken);
            throw new Error('Cloud guest owner changed');
          }
          await completeLogin(pair, epoch);
          await markCloudGuestSaved(guest, store);
          log.info('Cloud guest reconnected its device');
        };
      },
      onRetrying: (reason) => log.warn('Cloud guest reconnect did not complete', reason),
    });
  })().catch((error: unknown) => {
    log.warn('Cloud guest reconnect stopped', cloudGuestFailureReason(error));
  });
}
let managedAuthFlight: Promise<void> | null = null;

export async function recoverManagedInstanceLogin(
  requestId: string,
  refreshToken: string,
  options: InstanceRecoveryOptions = {},
): Promise<void> {
  if (!getInstanceConfig()) throw new Error('INSTANCE_NOT_CONFIGURED');
  if (managedAuthFlight) await managedAuthFlight.catch(() => undefined);
  if (managedAuthFlight) throw new Error('INSTANCE_RECOVERY_BUSY');
  managedAuthFlight = (async () => {
    const managed = getInstanceSession(authServerUrl(AUTH_REGION), AUTH_REGION, hasNoPersistedAuthCredentials);
    const pair = await managed.recover(requestId, refreshToken, options);
    await completeLogin({ status: 'ok', ...pair });
  })().finally(() => { managedAuthFlight = null; });
  return managedAuthFlight;
}

function authenticateManagedInstance(): Promise<void> {
  if (managedAuthFlight) return managedAuthFlight;
  managedAuthFlight = (async () => {
    const epoch = authStateEpoch;
    let beforeCommit: number | null = null;
    try {
      const managed = getInstanceSession(authServerUrl(AUTH_REGION), AUTH_REGION, hasNoPersistedAuthCredentials);
      const pair = await managed.rotate();
      beforeCommit = authStateEpoch;
      await completeLogin({ status: 'ok', ...pair });
    } catch (error) {
      if (error instanceof AuthApiError && [401, 403].includes(error.statusCode)) {
        await invalidateSession('instance-grant-invalid');
      } else {
        scheduleRefreshRetryAfterTransientFailure(managedAuthRetryEpoch(epoch, beforeCommit, authStateEpoch));
      }
      const code = error instanceof Error && /^INSTANCE_[A-Z_]+$/.test(error.message) ? error.message : 'INSTANCE_AUTH_DEPENDENCY_FAILED';
      log.warn('instance authentication not ready', { code });
      throw new Error('INSTANCE_AUTH_NOT_READY');
    }
  })().finally(() => { managedAuthFlight = null; });
  return managedAuthFlight;
}

export async function initialize(options: AuthInitializeOptions = {}): Promise<AuthState> {
  if (authRefreshOverride) {
    receiveHostAuthState(await authRefreshOverride());
    return delegatedHostAuth.state!;
  }
  log.info('cold-start auth stage', { stage: 'initialize-enter' });
  const logInitializeReturn = () =>
    log.info('cold-start auth stage', { stage: 'initialize-return' });
  const initializeStartEpoch = authStateEpoch;
  const settledLoginsAtInitialize = settledLoginCommitCount;
  if (isOwnerChangeShellPending()) {
    logInitializeReturn();
    return snapshotLoggedOutAuthState(true);
  }
  if (getInstanceConfig()) {
    if (!instanceAuthReady(accessToken)) await authenticateManagedInstance();
    logInitializeReturn();
    return snapshotAuthState();
  }

  if (getActiveAppSession().mode === 'local') {
    await recoverAccountFreeOwnerAtStartup('local', 'cold-start-local-recovery', false, { captureLocalBlock: true });
    logInitializeReturn();
    return snapshotAuthState();
  }
  if (accessToken && currentUser) {
    const ownerTransitionNeeded = !isGhostSkillProjectionBoundaryStableForOwner(currentUser.id);
    if (ownerTransitionNeeded) {
      const previousSession = getActiveAppSession();
      log.info('cold-start auth stage', { stage: 'owner-transition-start' });
      await withCloudOwnerCommit({
        previousOwnerId: previousSession.dataOwnerId,
        nextOwnerId: currentUser.id,
        prepareTransition: async () => {
          if (!accountSwitchTeardown) {
            throw new Error('active cloud owner recovery requires a teardown hook');
          }
          await accountSwitchTeardown({
            previousUserId: previousSession.dataOwnerId ?? previousSession.mode,
            nextUserId: currentUser!.id,
          });
        },
        commit: () => commitCloudAppSession(currentUser!.id),
      });
    } else {
      if (!isPassiveSharedUserDataInstance()) {
        await repairStableCloudOwnerDataReservations(currentUser.id);
      }
      commitCloudAppSession(currentUser.id);
    }
    if (ownerTransitionNeeded) {
      log.info('cold-start auth stage', { stage: 'owner-transition-end' });
    }
    await migrateLocalProviderBindingsAfterCloudCommit(currentUser.id);
    requestStableOwnerPostCommit('auth-initialize-stable-cloud');
    logInitializeReturn();
    return snapshotAuthState();
  }

  startCloudGuestReconnect();
  if (passiveLocalSignOut) {
    log.info('passive shared-userData instance stays signed out locally (tombstone)');
    commitVolatileAppSession('signed-out');
    logInitializeReturn();
    return snapshotLoggedOutAuthState();
  }
  if (foreignDeviceLocalSignOut) {
    if (localSessionBlock) {
      const state = await finishColdStartSignedOut('cold-start-refresh-foreign-device');
      logInitializeReturn();
      return state;
    }
    log.info('foreign-device instance stays signed out locally (tombstone)');
    commitVolatileAppSession('signed-out');
    logInitializeReturn();
    return snapshotLoggedOutAuthState();
  }
  if (coldStartRecoveryStopped) {
    logInitializeReturn();
    return snapshotLoggedOutAuthState();
  }

  const reloginFlag = readReloginFlag();
  if (reloginFlag && reloginFlag.version === app.getVersion()) {
    if (isPassiveSharedUserDataInstance()) {
      log.info(
        'relogin marker hit for v%s — passive shared-userData instance stays signed out, leaving the marker and token to the primary',
        reloginFlag.version,
      );
      passiveLocalSignOut = true;
      commitVolatileAppSession('signed-out');
      logInitializeReturn();
      return snapshotLoggedOutAuthState();
    }
    log.info('relogin marker hit for v%s — clearing persisted auth', reloginFlag.version);
    lastAcceptedRefreshToken = null;
    removeSafe(AUTH_SESSION_KEY);
    await clearAuthAccountVault();
    removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
    pendingAccountToken = null;
    removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);
    removeSafe(LEGACY_REFRESH_TOKEN_KEY);
    clearReloginFlag();
    const reloginState = await finishColdStartSignedOut('cold-start-relogin-required');
    logInitializeReturn();
    return reloginState;
  }

  const awaitColdStartCompletion = async (coldStartCompletion: Promise<AuthState>): Promise<AuthState> => {
    const startupTimeoutEpoch = initializeStartEpoch;
    const state = await awaitWithStartupTimeout(coldStartCompletion, {
      timeoutMs: COLD_START_AUTH_GATE_TIMEOUT_MS,
      onTimeout: async () => {
        if (coldStartRecoveryStopped) return snapshotAuthState();
        coldStartGateTimedOut = true;
        options.onColdStartPending?.(coldStartCompletion);
        log.warn(
          `cold-start auth still pending after ${COLD_START_AUTH_GATE_TIMEOUT_MS}ms — recovering the account-free projection before startup continues`,
        );
        const recovery = await resolveColdStartTimeoutRecovery({
          ownerTransitionPending: ownerChangeShellGate.isPending(),
          loginCommitPending: sealedLoginFlowCommitDepths.size > 0,
          authChangedSinceInitialize: authStateEpoch !== initializeStartEpoch,
          loginCommittedSinceInitialize: settledLoginCommitCount !== settledLoginsAtInitialize,
          refreshAccepted: coldStartRefreshAccepted,
          isStartupFallbackEpoch: (epoch) =>
            epoch > initializeStartEpoch &&
            coldStartTimeoutFallbacks.containsOnlyFallbacks(initializeStartEpoch, epoch),
          timeoutStartEpoch: startupTimeoutEpoch,
          currentEpoch: authStateEpoch,
          currentState: snapshotAuthState(),
          pendingState: snapshotLoggedOutAuthState(true),
          recover: () =>
            recoverAccountFreeOwnerAtStartup('signed-out', 'cold-start-timeout-recovery', false, {
              coldStartTimeoutRecovery: true,
            }).then(() => snapshotAuthState(), (error: unknown) => {
              const block = error instanceof Error && 'localSessionBlock' in error && error.localSessionBlock;
              if (block !== 'other-instance' && block !== 'unavailable') throw error;
              if (coldStartAuthInFlight !== coldStartCompletion || coldStartRecoveryStopped || accessToken ||
                !coldStartTimeoutFallbacks.containsOnlyFallbacks(initializeStartEpoch, authStateEpoch)) {
                return snapshotAuthState();
              }
              localSessionBlock = block;
              notifyRenderer();
              return snapshotLoggedOutAuthState();
            }),
        });
        if (recovery.ownerBoundaryPending) {
          log.warn(
            'cold-start startup deadline reached during owner transition; keeping the shell fail-closed',
          );
        }
        return recovery;
      },
      onLateResult: (state) =>
        log.info(
          `cold-start auth settled after startup gate timeout — isAuthenticated=${state.isAuthenticated}`,
        ),
      onLateError: (err) => log.error('cold-start auth flow threw after startup gate timeout', err),
    });
    log.info('cold-start auth stage', { stage: 'initialize-return' });
    return state;
  };

  if (coldStartAuthInFlight !== null) {
    if (coldStartRecoveryStopped || authStateEpoch !== initializeStartEpoch) {
      logInitializeReturn();
      return snapshotAuthState();
    }
    coldStartRecoveryActive = true;
    ensureColdStartNetworkWatch();
    return awaitColdStartCompletion(coldStartAuthInFlight);
  }

  if (!isPassiveSharedUserDataInstance()) {
    removeSafe(LEGACY_REFRESH_TOKEN_KEY);
    removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);
  }
  const initializeStartLoginFlowEpoch = loginFlowEpoch;
  let persistedSession: ReturnType<typeof readPersistedAuthSession>;
  log.info('cold-start auth stage', { stage: 'reconcile-start' });
  try {
    persistedSession = await reconcileDesktopActiveAuthSession();
    log.info('cold-start auth stage', { stage: 'reconcile-end' });
    credentialStoreHealth.noteRecovered();
  } catch (error) {
    log.info('cold-start auth stage', { stage: 'reconcile-end' });
    if (isUndecryptableCredentialError(error)) {
      if (
        coldStartRecoveryStopped ||
        authStateEpoch !== initializeStartEpoch ||
        loginFlowEpoch !== initializeStartLoginFlowEpoch ||
        accessToken !== null
      ) {
        logInitializeReturn();
        return snapshotAuthState();
      }
      log.warn(
        'cold-start active credential reconciliation found permanently undecryptable credentials; falling back to explicit login',
        error,
      );
      const recoveredFromUnavailable = credentialStoreHealth.noteRecovered();
      const state = await finishColdStartSignedOut('cold-start-credential-undecryptable', false);
      if (recoveredFromUnavailable) notifyRenderer();
      logInitializeReturn();
      return state;
    }
    log.warn(
      'cold-start active credential reconciliation failed; preserving credentials for retry',
      error,
    );
    const hasCredentials = hasPotentiallyPersistedAuthCredentials();
    const backendUnavailable =
      credentialEncryptionUnavailable &&
      error instanceof AuthApiError &&
      error.code === 'CREDENTIAL_STORE_UNAVAILABLE' &&
      hasCredentials;
    if (!backendUnavailable && hasCredentials) {
      if (coldStartRecoveryStopped || authStateEpoch !== initializeStartEpoch || accessToken !== null) {
        logInitializeReturn();
        return snapshotAuthState();
      }
      const recovery =
        coldStartAuthInFlight ??
        startColdStartRecoveryTask(() => runColdStartCredentialReconcileFlow());
      return awaitColdStartCompletion(recovery);
    }
    const unavailableState = await finishColdStartSignedOut(
      'cold-start-credential-reconcile-unavailable',
      credentialEncryptionUnavailable &&
        error instanceof AuthApiError &&
        error.code === 'CREDENTIAL_STORE_UNAVAILABLE' &&
        hasPotentiallyPersistedAuthCredentials(),
    );
    logInitializeReturn();
    return unavailableState;
  }
  if (!persistedSession) {
    const legacyToken = readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
    if (legacyToken && isPassiveSharedUserDataInstance()) {
      log.warn(
        'passive shared-userData instance found an unscoped legacy refresh token; refusing to assign a realm or rotate it',
      );
      passiveLocalSignOut = true;
      commitActiveAppSession('signed-out');
      logInitializeReturn();
      return snapshotLoggedOutAuthState();
    }
    if (legacyToken) {
      if (writePersistedAuthSession(legacyToken, AUTH_REGION)) {
        removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
        persistedSession = { version: 1, realm: AUTH_REGION, refreshToken: legacyToken };
      } else if (credentialEncryptionUnavailable) {
        const migrationUnavailableState = await finishColdStartSignedOut(
          'cold-start-legacy-session-migration-unavailable',
          true,
        );
        logInitializeReturn();
        return migrationUnavailableState;
      } else {
        if (
          coldStartRecoveryStopped ||
          authStateEpoch !== initializeStartEpoch ||
          loginFlowEpoch !== initializeStartLoginFlowEpoch ||
          accessToken !== null
        ) {
          logInitializeReturn();
          return snapshotAuthState();
        }
        const recovery =
          coldStartAuthInFlight ??
          startColdStartRecoveryTask(() => runColdStartCredentialReconcileFlow());
        return awaitColdStartCompletion(recovery);
      }
    }
  }
  if (!persistedSession) {
    if (process.platform === 'linux' && !isPassiveSharedUserDataInstance()) {
      const guest=await readCloudGuest();
      if (guest && !await cloudGuestSaved(guest)) {
        if (!enterpriseGuestSignIn &&
          (coldStartRecoveryStopped || authStateEpoch !== initializeStartEpoch || pendingAuthRealm || currentUser)) {
          logInitializeReturn();
          return snapshotAuthState();
        }
        enterpriseGuestSignIn ??= (async () => {
          const state = await finishColdStartSignedOut('cold-start-cloud-guest');
          if (state.localSessionBlock) return state;
          if (coldStartRecoveryStopped || pendingAuthRealm || currentUser) return snapshotAuthState();
          const epoch = loginFlowEpoch;
          const authEpoch = authStateEpoch;
          const superseded = () => coldStartRecoveryStopped || epoch !== loginFlowEpoch ||
            authEpoch !== authStateEpoch || pendingAuthRealm || currentUser;
          const store = cloudGuestStore();
          const grant = await cloudGuestAuthorization(guest, deviceId, authServerUrl(AUTH_REGION), store, desktopAuthFetch,
            {
              persistent: true,
              stopped: () => Boolean(superseded()),
              onRetrying: (reason) => log.warn('Cloud guest sign-in still retrying', reason),
            });
          if (superseded()) return snapshotAuthState();
          const client = createAuthClient(AUTH_REGION);
          const pair = await client.exchangeAuthorizationCode(grant.code, grant.verifier);
          if (pair.status !== 'ok') throw new Error('Cloud guest sign-in did not complete');
          if (pair.membership.kind !== 'org' || pair.membership.id !== guest.membershipId ||
            pair.membership.orgId !== guest.organizationId || superseded()) {
            await client.logout(pair.accessToken);
            throw new Error('Cloud guest owner changed');
          }
          initializeCloudDeviceLinkDefaults(app.getPath('userData'));
          await completeLogin(pair, epoch);
          await markCloudGuestSaved(guest, store);
          confirmCloudGuestWhenOnline(
            () => getClientEndpointForRealm(AUTH_REGION, 'modelAccessApiBaseUrl'), getAccessToken, desktopAuthFetch,
          );
          return snapshotAuthState();
        })().catch((error: unknown) => {
          log.warn('Cloud guest sign-in did not complete', cloudGuestFailureReason(error));
          return snapshotAuthState();
        }).finally(() => { enterpriseGuestSignIn = null; });
        const completion = enterpriseGuestSignIn;
        const guestState = await awaitWithStartupTimeout(completion, {
          timeoutMs: COLD_START_AUTH_GATE_TIMEOUT_MS,
          onTimeout: () => {
            options.onColdStartPending?.(completion);
            if (ownerChangeShellGate.isPending() || sealedLoginFlowCommitDepths.size > 0)
              return snapshotLoggedOutAuthState(true);
            return snapshotAuthState();
          },
        });
        logInitializeReturn();
        return guestState;
      }
    }
    const socket = process.env.CINDY_CLOUD_DESKTOP_TEST_SOCKET;
    if (socket && !app.isPackaged && process.platform === 'linux' && process.getuid && !isPassiveSharedUserDataInstance()) {
      const epoch = loginFlowEpoch;
      cloudDesktopTestEnrollment ??= enrollTestCloudDesktop(socket, process.getuid(), deviceId, async (code, verifier, id) => {
        const client = createAuthClient(AUTH_REGION);
        const pair = await client.exchangeAuthorizationCode(code, verifier);
        if (pair.status !== 'ok') throw new Error('Cloud desktop authorization did not complete');
        if (pair.membership.kind !== 'personal' || pair.membership.id !== id || pendingAuthRealm || currentUser) {
          await client.logout(pair.accessToken);
          throw new Error('Cloud desktop test identity changed');
        }
        await completeLogin(pair, epoch);
      });
      try {
        await cloudDesktopTestEnrollment;
        logInitializeReturn();
        return snapshotAuthState();
      } catch {
        log.warn('Cloud desktop test enrollment unavailable');
      }
    }
    const noSessionState = await finishColdStartSignedOut('cold-start-no-persisted-session');
    logInitializeReturn();
    return noSessionState;
  }
  const storedToken = persistedSession.refreshToken;
  if (coldStartRecoveryStopped || authStateEpoch !== initializeStartEpoch || accessToken !== null) {
    logInitializeReturn();
    return snapshotAuthState();
  }

  const coldStartCompletion =
    coldStartAuthInFlight ??
    startColdStartRecoveryTask(() => runColdStartRefreshFlow(storedToken, persistedSession.realm));
  return awaitColdStartCompletion(coldStartCompletion);
}

async function runColdStartCredentialReconcileFlow(): Promise<AuthState> {
  const epochAtStart = authStateEpoch;
  let flowAuthEpoch = epochAtStart;
  const epochChanged = (point: string): boolean => {
    if (coldStartRecoveryStopped) return true;
    if (accessToken !== null && currentUser !== null) return true;
    const resolution = commitColdStartRefreshIfCurrent({
      registry: coldStartTimeoutFallbacks,
      flowEpoch: flowAuthEpoch,
      currentEpoch: authStateEpoch,
      commit: () => undefined,
    });
    if (!resolution.superseded) {
      flowAuthEpoch = resolution.flowEpoch;
      return false;
    }
    log.warn(`cold-start credential reconciliation superseded (${point})`);
    coldStartTimeoutFallbacks.clear();
    return true;
  };
  if (
    coldStartRetryState?.refreshToken !== COLD_START_CREDENTIAL_RECOVERY_KEY ||
    coldStartRetryState.realm !== AUTH_REGION
  ) {
    coldStartRetryState = {
      refreshToken: COLD_START_CREDENTIAL_RECOVERY_KEY,
      realm: AUTH_REGION,
      backoff: new AuthRefreshBackoff(),
    };
  }
  const retry = coldStartRetryState;
  retry.failure = { ok: false, status: 0, data: {} };
  retry.backoff.deferColdStartNetwork(0);
  for (;;) {
    if (epochChanged('before-credential-reconcile-wait')) return snapshotAuthState();
    await waitForColdStartRetry(retry);
    if (epochChanged('after-credential-reconcile-wait')) return snapshotAuthState();
    retry.backoff.startRuntimeAttempt(0);
    let persistedSession: ReturnType<typeof readPersistedAuthSession>;
    log.info('cold-start auth stage', { stage: 'reconcile-start' });
    try {
      persistedSession = await reconcileDesktopActiveAuthSession();
      log.info('cold-start auth stage', { stage: 'reconcile-end' });
      credentialStoreHealth.noteRecovered();
    } catch (error) {
      log.info('cold-start auth stage', { stage: 'reconcile-end' });
      if (epochChanged('after-credential-reconcile-error')) return snapshotAuthState();
      if (isUndecryptableCredentialError(error)) {
        log.warn(
          'cold-start credential reconciliation found permanently undecryptable credentials; falling back to explicit login',
          error,
        );
        coldStartRetryState = null;
        const recoveredFromUnavailable = credentialStoreHealth.noteRecovered();
        const state = await finishColdStartSignedOut('cold-start-credential-undecryptable', false);
        if (recoveredFromUnavailable && !coldStartGateTimedOut) notifyRenderer();
        return state;
      }
      const hasCredentials = hasPotentiallyPersistedAuthCredentials();
      if (
        credentialEncryptionUnavailable &&
        error instanceof AuthApiError &&
        error.code === 'CREDENTIAL_STORE_UNAVAILABLE' &&
        hasCredentials
      ) {
        log.warn('cold-start credential reconciliation observed unavailable encryption backend', error);
        return finishColdStartSignedOut('cold-start-credential-reconcile-unavailable', true);
      }
      if (!hasCredentials) {
        return finishColdStartSignedOut('cold-start-no-persisted-session');
      }
      retry.failure = { ok: false, status: 0, data: {} };
      retry.backoff.deferColdStartNetwork(0);
      log.warn('cold-start credential reconciliation still failing; keeping saved login for retry', error);
      continue;
    }
    if (!persistedSession) {
      const legacyToken = readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
      if (legacyToken && isPassiveSharedUserDataInstance()) {
        passiveLocalSignOut = true;
        commitActiveAppSession('signed-out');
        return snapshotLoggedOutAuthState();
      }
      if (legacyToken) {
        if (writePersistedAuthSession(legacyToken, AUTH_REGION)) {
          removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
          persistedSession = { version: 1, realm: AUTH_REGION, refreshToken: legacyToken };
        } else if (credentialEncryptionUnavailable) {
          return finishColdStartSignedOut('cold-start-legacy-session-migration-unavailable', true);
        } else {
          retry.failure = { ok: false, status: 0, data: {} };
          retry.backoff.deferColdStartNetwork(0);
          log.warn('cold-start legacy session migration failed; keeping saved login for retry');
          continue;
        }
      }
    }
    if (epochChanged('after-credential-reconcile-success')) return snapshotAuthState();
    if (!persistedSession) {
      coldStartRetryState = null;
      return finishColdStartSignedOut('cold-start-no-persisted-session');
    }
    coldStartRetryState = null;
    return runColdStartRefreshFlow(persistedSession.refreshToken, persistedSession.realm);
  }
}

async function runColdStartRefreshFlow(
  storedToken: string,
  storedRealm: AuthRegion,
  ownershipRecovery: {
    attemptedTokens?: ReadonlySet<string>;
    rejectedRefreshTokens?: ReadonlySet<string>;
    expectedActiveVaultAccountKey?: string;
    hopsRemaining?: number;
  } = {},
): Promise<AuthState> {
  const attemptedOwnershipTokens = new Set(ownershipRecovery.attemptedTokens);
  attemptedOwnershipTokens.add(storedToken);
  const rejectedRefreshTokens = new Set(ownershipRecovery.rejectedRefreshTokens);
  const epochAtStart = authStateEpoch;
  let expectedActiveVaultAccountKey = ownershipRecovery.expectedActiveVaultAccountKey;
  let flowAuthEpoch = epochAtStart;
  let publishedByThisFlow = false;
  coldStartRefreshAccepted = false;
  const epochChanged = (point: string): boolean => {
    if (coldStartRecoveryStopped) return true;
    if (!publishedByThisFlow && accessToken !== null && currentUser !== null) {
      log.warn(
        `cold-start refresh flow superseded by a session published elsewhere (${point}) — discarding late result`,
      );
      return true;
    }
    const resolution = commitColdStartRefreshIfCurrent({
      registry: coldStartTimeoutFallbacks,
      flowEpoch: flowAuthEpoch,
      currentEpoch: authStateEpoch,
      commit: () => undefined,
    });
    if (!resolution.superseded) {
      flowAuthEpoch = resolution.flowEpoch;
      return false;
    }
    log.warn(
      `cold-start refresh flow superseded by manual auth change (${point}) — discarding late result`,
    );
    coldStartTimeoutFallbacks.clear();
    return true;
  };

  try {
    let run: Awaited<ReturnType<typeof runAuthRefreshWithReplacementRetry>>;
    log.info('cold-start auth stage', { stage: 'refresh-start' });
    for (;;) {
      if (epochChanged('before-recovery-attempt')) return snapshotAuthState();
      if (!expectedActiveVaultAccountKey) {
        const latest = readPersistedAuthSession();
        if (!latest || latest.realm !== storedRealm) {
          return finishColdStartSignedOut('cold-start-persisted-session-changed');
        }
        storedToken = latest.refreshToken;
      }
      if (
        coldStartRetryState?.refreshToken !== storedToken ||
        coldStartRetryState.realm !== storedRealm
      ) {
        coldStartRetryState = {
          refreshToken: storedToken,
          realm: storedRealm,
          backoff: new AuthRefreshBackoff(),
        };
      }
      const retry = coldStartRetryState;
      await waitForColdStartRetry(retry);
      if (epochChanged('after-recovery-wait')) return snapshotAuthState();
      if (!expectedActiveVaultAccountKey) {
        const latest = readPersistedAuthSession();
        if (latest?.realm !== storedRealm || latest.refreshToken !== storedToken) continue;
      }
      retry.backoff.startRuntimeAttempt(0);
      try {
        await loadClientEndpointsForRealm(storedRealm);
      } catch (error) {
        retry.failure = { ok: false, status: 0, data: {} };
        retry.backoff.deferColdStartNetwork(0);
        if (epochChanged('after-realm-discovery')) return snapshotAuthState();
        log.warn('persisted auth realm manifest unavailable; keeping session for retry', error);
        continue;
      }
      log.info('cold-start auth stage', { stage: 'realm-ready' });
      if (epochChanged('before-refresh')) return snapshotAuthState();
      if (refreshPromise !== null) {
        log.info('cold-start refresh waiting for the in-flight runtime refresh of the saved session');
        await refreshPromise.catch(() => false);
        if (epochChanged('after-runtime-refresh')) return snapshotAuthState();
        continue;
      }
      run = await runAuthRefreshWithReplacementRetry(storedToken, {
        phase: 'cold-start',
        realm: storedRealm,
        withTransientRetry: false,
        expectedActiveVaultAccountKey,
        rejectedRefreshTokens,
      });
      expectedActiveVaultAccountKey = run.expectedActiveVaultAccountKey ?? expectedActiveVaultAccountKey;
      storedToken = run.requestedToken;
      retry.refreshToken = storedToken;
      if (run.result.ok) break;
      const transient =
        run.failureAction?.kind === 'transient-failure' ||
        run.failureAction?.kind === 'replacement-retry';
      if (transient) {
        retry.failure = run.result;
        if (run.result.status === 0 && !Number.isFinite(run.result.retryAt)) {
          retry.backoff.deferColdStartNetwork(0);
        } else {
          retry.backoff.defer(0, run.result.retryAt);
        }
      }
      if (epochChanged('after-recovery-attempt')) return snapshotAuthState();
      if (!transient) break;
      log.warn(
        `cold-start refresh failed status=${run.result.status} — keeping saved login and retrying in the background`,
      );
    }
    const { result: refreshResult, attempts, failureAction, rejectedTokens, requestedToken } = run;
    if (refreshResult.ok) {
      coldStartRefreshAccepted = true;
      log.info('cold-start auth stage', { stage: 'credential-commit-start' });
    }
    const credentialCommit = refreshResult.ok
      ? await commitDesktopRefreshCredentials(
          refreshResult.data as RefreshResponse,
          storedRealm,
          requestedToken,
          {
            allowUnclaimedVault: true,
            expectedVaultRefreshToken: run.expectedVaultRefreshToken,
          },
        )
      : undefined;
    if (refreshResult.ok) log.info('cold-start auth stage', { stage: 'credential-commit-end' });
    if (
      refreshResult.ok &&
      coldStartRetryState?.refreshToken === storedToken &&
      coldStartRetryState.realm === storedRealm
    ) {
      coldStartRetryState = null;
    }
    if (epochChanged('after-cold-start-credential-commit')) return snapshotAuthState();
    const latestSession = readPersistedAuthSession();
    if (
      latestSession &&
      latestSession.realm !== storedRealm &&
      !expectedActiveVaultAccountKey
    ) {
      log.warn('cold-start auth realm changed on disk; discarding stale refresh result');
      return finishColdStartSignedOut('cold-start-realm-changed');
    }
    if (!refreshResult.ok) {
      const action: RefreshFailureAction = failureAction ?? { kind: 'transient-failure' };
      if (action.kind === 'definitive-failure') {
        lastAcceptedRefreshToken = null;
        const confirmedDeadTokens = rejectedTokens.length > 0 ? rejectedTokens : [storedToken];
        const nextActiveCandidate = readActiveVaultRefreshCandidate();
        const hopsRemaining = ownershipRecovery.hopsRemaining ?? 3;
        if (
          nextActiveCandidate &&
          hopsRemaining > 0 &&
          !attemptedOwnershipTokens.has(nextActiveCandidate.refreshToken)
        ) {
          if (isPassiveSharedUserDataInstance()) {
            log.warn(
              'cold-start refresh: passive shared-userData instance keeps rejected compatibility tokens while retrying the vault active account',
            );
          } else {
            await clearConfirmedDeadRefreshTokens(storedRealm, confirmedDeadTokens);
            if (epochChanged('after-clearing-confirmed-dead-tokens')) {
              return snapshotAuthState();
            }
          }
          log.info(
            'cold-start refresh rejected a stale compatibility token; continuing with the vault active account',
          );
          return runColdStartRefreshFlow(
            nextActiveCandidate.refreshToken,
            nextActiveCandidate.realm,
            {
              attemptedTokens: attemptedOwnershipTokens,
              rejectedRefreshTokens,
              expectedActiveVaultAccountKey: nextActiveCandidate.accountKey,
              hopsRemaining: hopsRemaining - 1,
            },
          );
        }
        if (isPassiveSharedUserDataInstance()) {
          log.warn(
            'cold-start refresh: definitive credential failure — passive shared-userData instance starts logged out and keeps the persisted refresh token',
          );
        } else {
          await clearConfirmedDeadRefreshTokens(storedRealm, confirmedDeadTokens);
        }
        resetActiveAuthRealmToBuild();
      } else if (action.kind === 'foreign-device') {
        log.warn(
          'cold-start refresh: DEVICE_MISMATCH — this process starts logged out and keeps the persisted refresh token',
        );
        foreignDeviceLocalSignOut = true;
      } else if (action.kind === 'replacement-retry') {
        log.warn(
          `cold-start refresh failed for a stale token after ${attempts} attempt(s) — keeping latest refresh token, starting logged out`,
        );
      } else {
        log.warn(
          `cold-start refresh still failing after ${attempts} attempt(s) — keeping refresh token, starting logged out`,
        );
      }
      return finishColdStartSignedOut(`cold-start-refresh-${action.kind}`);
    }

    const refreshData = refreshResult.data as RefreshResponse;
    attemptedOwnershipTokens.add(requestedToken);
    if (credentialCommit !== 'active') {
      log.warn(
        `cold-start refresh lost active credential ownership (${credentialCommit}); preserved only the still-saved account token`,
      );
      const nextActiveCandidate = readActiveVaultRefreshCandidate();
      const hopsRemaining = ownershipRecovery.hopsRemaining ?? 3;
      if (
        nextActiveCandidate &&
        hopsRemaining > 0 &&
        (!attemptedOwnershipTokens.has(nextActiveCandidate.refreshToken) ||
          (pendingResourcePassportRecoveries.get(storedRealm)?.accountKey === nextActiveCandidate.accountKey &&
            pendingResourcePassportRecoveries.get(storedRealm)?.refreshToken === nextActiveCandidate.refreshToken))
      ) {
        log.info(
          'cold-start refresh preserved a non-active rotation; continuing with the vault active account',
        );
        return runColdStartRefreshFlow(
          nextActiveCandidate.refreshToken,
          nextActiveCandidate.realm,
          {
            attemptedTokens: attemptedOwnershipTokens,
            rejectedRefreshTokens,
            expectedActiveVaultAccountKey: nextActiveCandidate.accountKey,
            hopsRemaining: hopsRemaining - 1,
          },
        );
      }
      return finishColdStartSignedOut('cold-start-credential-ownership-lost');
    }
    lastAcceptedRefreshToken = refreshData.refreshToken;
    if (
      !canRestoreAuthSessionForMembership(AUTH_REGION, storedRealm, refreshData.membership.kind)
    ) {
      resetActiveAuthRealmToBuild();
      log.warn(
        `cold-start refresh rejected cross-realm personal session realm=${storedRealm} buildRegion=${AUTH_REGION}`,
      );
      return finishColdStartSignedOut('cold-start-incompatible-membership');
    }
    const previousSession = getActiveAppSession();
    log.info('cold-start auth stage', { stage: 'owner-transition-start' });
    await withCloudOwnerCommit({
      previousOwnerId: previousSession.dataOwnerId,
      nextOwnerId: refreshData.membership.id,
      prepareTransition: async () => {
        if (!accountSwitchTeardown) {
          throw new Error('cold-start cloud owner transition requires a teardown hook');
        }
        await accountSwitchTeardown({
          previousUserId: previousSession.dataOwnerId ?? previousSession.mode,
          nextUserId: refreshData.membership.id,
        });
        if (epochChanged('after-cold-start-teardown')) {
          throw new Error('cold-start cloud owner transition was superseded');
        }
      },
      prepareCommit: async () => {
        await claimLegacyNamespaceForVerifiedUser(refreshData.membership.id);
        if (epochChanged('after-owner-namespace-claim')) {
          throw new Error('cold-start cloud owner commit was superseded');
        }
      },
      commit: () => {
        const authRealmChanged = storedRealm !== activeAuthRealm;
        if (authRealmChanged) {
          activateClientEndpointRealm(storedRealm);
          activeAuthRealm = storedRealm;
        }
        localSessionBlock = undefined;
        coldStartRecoveryActive = false;
        accessToken = refreshData.accessToken;
        currentUser = mapMembershipToAuthUser(refreshData.membership);
        publishedByThisFlow = true;
        loginFlowState = { step: 'completed', membership: refreshData.membership };
        commitCloudAppSession(currentUser.id, authRealmChanged);
        persistedRefreshTokenNeedsIdentityCheck = false;
        clearReplacementIntegrationReloadTimers();
      },
    });
    log.info('cold-start auth stage', { stage: 'owner-transition-end' });
    if (process.platform === 'linux' && refreshData.membership.kind === 'org' &&
      activeAuthRealm === storedRealm && currentUser?.id === refreshData.membership.id) {
      confirmCloudGuestWhenOnline(
        () => getClientEndpointForRealm(storedRealm, 'modelAccessApiBaseUrl'),
        () => activeAuthRealm === storedRealm ? getAccessToken() : null,
        desktopAuthFetch,
      );
    }
    await migrateLocalProviderBindingsAfterCloudCommit(refreshData.membership.id);
    scheduleCanaryFlagSync({
      token: refreshData.accessToken,
      expectedAuthEpoch: flowAuthEpoch,
      expectedUserId: refreshData.membership.id,
    });
    scheduleXdOrgBetaDefault({
      expectedAuthEpoch: flowAuthEpoch,
      expectedUserId: refreshData.membership.id,
    });
    scheduleDesktopOrgSplashSync(refreshData.membership, flowAuthEpoch, refreshData.membership.id);
    scheduleRefresh(refreshData.accessToken);
    getProviderSecretStore().reconcileOwner(refreshData.membership.id);
    notifyRenderer();
    notifyAuthListeners();
    return snapshotAuthState();
  } catch (err) {
    log.error(
      'cold-start auth initialize threw after refresh — keeping persisted refresh token',
      err,
    );
    if (!epochChanged('catch')) {
      accessToken = null;
      currentUser = null;
      if (refreshTimer !== null) {
        refreshTimer();
        refreshTimer = null;
      }
      resetActiveAuthRealmToBuild();
    }
    if (epochChanged('catch-return')) return snapshotAuthState();
    const block = err instanceof Error && 'localSessionBlock' in err && err.localSessionBlock;
    if (!publishedByThisFlow && (block === 'other-instance' || block === 'unavailable')) {
      localSessionBlock = block;
      if (!coldStartGateTimedOut) notifyRenderer();
      return snapshotLoggedOutAuthState();
    }
    await finishColdStartSignedOut('cold-start-local-state-sync-failed', false, {
      preserveResourceRefreshUncertainty: true,
    });
    return snapshotLoggedOutAuthState();
  }
}

async function loadLoginProviders(expectedLoginFlowEpoch = loginFlowEpoch): Promise<AuthFlowState> {
  const revision = loginPreviewRevision;
  handledLoginEmail = null;
  pendingPersonalLogin = null;
  discoveredMethods = [];
  pendingAccountToken = null;
  pendingAccountRefreshToken = null;
  pendingAccountMemberships = [];
  pendingLoginTicket = null;
  pendingBindTicket = null;
  pendingSsoVerificationTicket = null;
  pendingSignupTicket = null;
  pendingAccountDeletionRestored = false;
  pendingAuthRealm = null;
  const providers = await awaitLoginProvidersWithPreparingGate(
    createAuthClient(AUTH_REGION).getProviders(),
    log,
  );
  assertLoginFlowCurrent(expectedLoginFlowEpoch);
  if (revision !== loginPreviewRevision) throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Login changed');
  providerConfig = providers;
  loginFlowState = reduceAuthFlow(loginFlowState, {
    type: 'providers-loaded',
    providers: providerConfig,
  });
  return loginFlowState;
}

async function discoverOrganizationRealm(
  org: string,
  expectedLoginFlowEpoch = loginFlowEpoch,
  options: { allowPartialSuccess?: boolean } = {},
) {
  pendingAuthRealm = null;
  const discovery = await lookupOrganizationRealm(org, expectedLoginFlowEpoch, options);
  assertLoginFlowCurrent(expectedLoginFlowEpoch);
  pendingAuthRealm = discovery.region;
  return discovery;
}

async function lookupOrganizationRealm(
  org: string,
  expectedLoginFlowEpoch: number,
  options: { allowPartialSuccess?: boolean } = {},
) {
  const realmConfig = getClientEndpointRealmConfig();
  if (!realmConfig.crossRealmOrgLoginEnabled || !realmConfig.realmManifestBaseUrls) {
    const discovery = await createAuthClient(AUTH_REGION).discoverSsoOrg(org);
    assertLoginFlowCurrent(expectedLoginFlowEpoch);
    return discovery;
  }

  try {
    await Promise.all([loadClientEndpointsForRealm('cn'), loadClientEndpointsForRealm('global')]);
    assertLoginFlowCurrent(expectedLoginFlowEpoch);
  } catch {
    throw new AuthApiError(
      'ORG_REALM_UNAVAILABLE',
      503,
      'Unable to load both enterprise auth region manifests',
    );
  }
  const selected = await discoverSsoOrgRealm(org, {
    cn: createAuthClient('cn'),
    global: createAuthClient('global'),
  }, options);
  assertLoginFlowCurrent(expectedLoginFlowEpoch);
  return selected.discovery;
}

export async function getLoginState(): Promise<DesktopLoginActionResult> {
  while (isOwnerChangeShellPending()) {
    await ownerChangeShellGate.waitForSettled();
  }
  const expectedLoginFlowEpoch = loginFlowEpoch;
  const revision = loginPreviewRevision;
  try {
    if (!accessToken && credentialStoreHealth.unavailable) {
      return {
        success: false,
        code: 'CREDENTIAL_STORE_UNAVAILABLE',
        state: { step: 'error', code: 'CREDENTIAL_STORE_UNAVAILABLE', recoverTo: 'identifier' },
      };
    }
    const loadedFreshProviders = loginFlowState === null;
    const state = loginFlowState ?? await loadLoginProviders(expectedLoginFlowEpoch);
    if (state.step === 'identifier' && coldStartAuthInFlight && !coldStartRecoveryStopped && !accessToken) {
      if (loadedFreshProviders) nudgeColdStartNetworkRecovery();
      return { success: true, state: { ...state, canRetrySavedLogin: true } };
    }
    return { success: true, state };
  } catch (error) {
    if (loginFlowEpoch !== expectedLoginFlowEpoch || revision !== loginPreviewRevision) {
      return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    }
    const failure = mapLoginProvidersLoadFailure(error);
    log.warn(`load login providers failed code=${failure.code}`);
    loginFlowState = failure.state;
    return failure;
  }
}

async function completeLogin(
  outcome: Extract<LoginOutcome, { status: 'ok' }>,
  expectedLoginFlowEpoch = loginFlowEpoch,
  options: {
    recoverInvalidForExplicitLogin?: boolean;
    restoreLoggedOutAccount?: boolean;
    accountToLogOut?: LoggedOutAccountIdentity;
    onLoggedOutPassportRemoved?: (session: StoredPassportSession) => void;
    validateBeforeCommit?: (loginEpoch: number) => void;
  } = {},
): Promise<AuthFlowState> {
  assertNotClientModeLocalAuthWrite('completeLogin');
  assertInstanceAuthMutationAllowed(outcome);
  if (options.recoverInvalidForExplicitLogin) {
    try {
      assertLoginFlowCurrent(expectedLoginFlowEpoch);
      checkExplicitLoginImpact(expectedLoginFlowEpoch);
    } catch (error) {
      await discardRefusedLogin(outcome, pendingAuthRealm ?? AUTH_REGION, expectedLoginFlowEpoch);
      throw error;
    }
  } else assertLoginFlowCurrent(expectedLoginFlowEpoch);
  const loginEpoch = ++authStateEpoch;
  const deletionWasRestored =
    outcome.accountDeletionRestored === true || pendingAccountDeletionRestored;
  const nextUser = mapMembershipToAuthUser(outcome.membership);
  const previousSession = getActiveAppSession();
  const assertTransitionCurrent = (): void => {
    if (authStateEpoch !== loginEpoch || loginFlowEpoch !== expectedLoginFlowEpoch) {
      throw new AuthApiError(
        'AUTH_FLOW_SUPERSEDED',
        409,
        'Login was superseded by a newer auth action',
      );
    }
  };
  assertTransitionCurrent();
  const releaseLoginFlowCommit = sealLoginFlowCommit(expectedLoginFlowEpoch);
  let releaseExecution: (() => void) | undefined;

  try {
    if (options.recoverInvalidForExplicitLogin) releaseExecution = sharedExecution?.hold();
    const committedRealm = pendingAuthRealm ?? AUTH_REGION;
    const accountRefreshToken = outcome.accountRefreshToken ?? pendingAccountRefreshToken;
    let previousPersistedSession: ReturnType<typeof readPersistedAuthSession> = null;
    let activeSessionWritten = false;
    await commitDesktopLoginSessions(
      {
        recoverInvalidForExplicitLogin: options.recoverInvalidForExplicitLogin,
        pair: outcome,
        realm: committedRealm,
        passportId: nextUser.passportId || undefined,
        accountRefreshToken,
        memberships:
          pendingAccountMemberships.length > 0 ? pendingAccountMemberships : [outcome.membership],
        restoreLoggedOutAccount: options.restoreLoggedOutAccount ?? true,
        accountToLogOut: options.accountToLogOut,
        onLoggedOutPassportRemoved: options.onLoggedOutPassportRemoved,
      },
      {
        commit: async () => {
          assertTransitionCurrent();
          if (options.recoverInvalidForExplicitLogin) {
            try { checkExplicitLoginImpact(expectedLoginFlowEpoch); }
            catch (error) {
              await discardRefusedLogin(outcome, committedRealm, expectedLoginFlowEpoch);
              throw error;
            }
          }
          options.validateBeforeCommit?.(loginEpoch);
          previousPersistedSession = readPersistedAuthSession();
          writePersistedAuthSessionOrThrow(outcome.refreshToken, committedRealm);
          activeSessionWritten = true;
          assertTransitionCurrent();
          await withCloudOwnerCommit({
            explicitLogin: true,
            previousOwnerId: previousSession.dataOwnerId,
            nextOwnerId: nextUser.id,
            prepareTransition: async () => {
              assertTransitionCurrent();
              if (!accountSwitchTeardown) {
                throw new Error('login cloud owner transition requires a teardown hook');
              }
              await accountSwitchTeardown({
                previousUserId: previousSession.dataOwnerId ?? previousSession.mode,
                nextUserId: nextUser.id,
              });
              assertTransitionCurrent();
            },
            prepareCommit: async () => {
              assertTransitionCurrent();
              await claimLegacyNamespaceForVerifiedUser(nextUser.id);
              assertTransitionCurrent();
            },
            commit: () =>
              commitWithClearedAccountDeletionReceipt(() => {
                assertTransitionCurrent();
                pendingAccountToken = null;
                pendingAccountRefreshToken = null;
                pendingAccountMemberships = [];
                pendingAccountDeletionRestored = false;
                accessToken = outcome.accessToken;
                persistedRefreshTokenNeedsIdentityCheck = false;
                clearReplacementIntegrationReloadTimers();
                const authRealmChanged = committedRealm !== activeAuthRealm;
                activateClientEndpointRealm(committedRealm);
                activeAuthRealm = committedRealm;
                if (!isPassiveSharedUserDataInstance()) {
                  removeSafe(LEGACY_REFRESH_TOKEN_KEY);
                }
                lastAcceptedRefreshToken = outcome.refreshToken;
                if (!isPassiveSharedUserDataInstance()) {
                  clearReloginFlag();
                }
                accountDeletionRestoredNoticePending = deletionWasRestored;
                passiveLocalSignOut = false;
                foreignDeviceLocalSignOut = false;
                currentUser = nextUser;
                credentialStoreHealth.noteRecovered();
                acknowledgeInstanceLogin(outcome);
                if (!isPassiveSharedUserDataInstance()) {
                  canaryFlagStore.clear();
                  invalidateCanaryFlagCache();
                }
                commitCloudAppSession(currentUser.id, authRealmChanged);
                pendingAuthRealm = null;
              }),
          });
        },
        rollback: () => {
          if (!activeSessionWritten) return;
          restorePersistedAuthSessionIfCurrent(
            outcome.refreshToken,
            committedRealm,
            previousPersistedSession,
          );
        },
      },
    );
    await migrateLocalProviderBindingsAfterCloudCommit(nextUser.id);
    scheduleCanaryFlagSync({
      token: outcome.accessToken,
      expectedAuthEpoch: loginEpoch,
      expectedUserId: nextUser.id,
    });
    scheduleXdOrgBetaDefault({
      expectedAuthEpoch: loginEpoch,
      expectedUserId: nextUser.id,
    });
    scheduleDesktopOrgSplashSync(outcome.membership, loginEpoch, nextUser.id);
    scheduleRefresh(outcome.accessToken);
    getProviderSecretStore().reconcileOwner(outcome.membership.id);
    pendingLoginTicket = null;
    pendingBindTicket = null;
    pendingSsoVerificationTicket = null;
    pendingSignupTicket = null;
    pendingPersonalLogin = null;
    handledLoginEmail = null;
    loginFlowState = reduceAuthFlow(loginFlowState, { type: 'outcome', outcome });
    notifyRenderer();
    notifyAuthListeners();
    if (loginLeave?.epoch === expectedLoginFlowEpoch) loginLeave = undefined;
    settledLoginCommitCount += 1;
    return loginFlowState;
  } finally {
    if (options.recoverInvalidForExplicitLogin && loginLeave?.epoch === expectedLoginFlowEpoch) loginLeave.invalidate();
    releaseExecution?.();
    releaseLoginFlowCommit();
  }
}

async function discardRefusedLogin(outcome: Extract<LoginOutcome, { status: 'ok' }>, realm: AuthRegion, epoch: number) {
  if (epoch === loginFlowEpoch) {
    const binding = loginLeave;
    resetLoginFlowState();
    binding?.invalidate();
    loginLeave = binding;
  }
  await revokeUncommittedLogin(outcome, realm);
}

async function revokeUncommittedLogin(outcome: LoginOutcome, realm: AuthRegion) {
  if (outcome.status !== 'ok' || outcome.accessToken === accessToken) return;
  try { await createAuthClient(realm).logout(outcome.accessToken); } catch { }
}

async function acceptLoginOutcome(
  outcome: LoginOutcome,
  expectedLoginFlowEpoch = loginFlowEpoch,
  issuedRealm = pendingAuthRealm ?? AUTH_REGION,
): Promise<AuthFlowState> {
  try { assertLoginFlowCurrent(expectedLoginFlowEpoch); }
  catch (error) {
    if (outcome.status === 'ok') await discardRefusedLogin(outcome, issuedRealm, expectedLoginFlowEpoch);
    throw error;
  }
  if (
    (outcome.status === 'ok' || outcome.status === 'select_account') &&
    outcome.accountDeletionRestored === true
  ) {
    pendingAccountDeletionRestored = true;
  }
  pendingAccountToken = outcome.status === 'select_account' ? (outcome.accountToken ?? null) : null;
  pendingAccountRefreshToken =
    outcome.status === 'ok' || outcome.status === 'select_account'
      ? (outcome.accountRefreshToken ?? null)
      : null;
  pendingAccountMemberships =
    outcome.status === 'select_account'
      ? outcome.accounts
      : outcome.status === 'ok'
        ? [outcome.membership]
        : [];

  if (outcome.status === 'ok') return finishFreshLogin(outcome, expectedLoginFlowEpoch);
  pendingSignupTicket = null;
  if (outcome.status === 'select_account') {
    pendingLoginTicket = outcome.loginTicket;
    pendingBindTicket = null;
    pendingSsoVerificationTicket = null;
  } else if (outcome.status === 'binding_required') {
    pendingBindTicket = outcome.bindTicket;
    pendingLoginTicket = null;
    pendingSsoVerificationTicket = null;
  } else if (outcome.status === 'signup_required') {
    pendingSignupTicket = outcome.signupTicket;
    pendingLoginTicket = null;
    pendingBindTicket = null;
    pendingSsoVerificationTicket = null;
  } else {
    pendingSsoVerificationTicket = outcome.verificationTicket;
    pendingLoginTicket = null;
    pendingBindTicket = null;
  }
  loginFlowState = reduceAuthFlow(loginFlowState, { type: 'outcome', outcome });
  return loginFlowState;
}

async function finishFreshLogin(
  outcome: Extract<LoginOutcome, { status: 'ok' }>,
  expectedLoginFlowEpoch: number,
): Promise<AuthFlowState> {
  const personalRealm = pendingAuthRealm ?? AUTH_REGION;
  const discovery = await discoverPersonalLoginOrganization(outcome.membership, {
    handledEmail: handledLoginEmail,
    discoverOrganization: (domain) => lookupOrganizationRealm(domain, expectedLoginFlowEpoch),
  });
  try { assertLoginFlowCurrent(expectedLoginFlowEpoch); }
  catch (error) {
    await discardRefusedLogin(outcome, personalRealm, expectedLoginFlowEpoch);
    throw error;
  }
  if (discovery && providerConfig) {
    pendingPersonalLogin = { outcome, realm: personalRealm };
    discoveredMethods = [];
    loginFlowState = reduceAuthFlow(loginFlowState, {
      type: 'realm-switch-required',
      targetRegion: discovery.region,
      personalLoginAvailable: true,
      providers: providerConfig,
      methods: ssoOrgDiscoveryToMethods(discovery),
    });
    return loginFlowState;
  }
  return completeLogin(outcome, expectedLoginFlowEpoch, { recoverInvalidForExplicitLogin: true });
}

function qrLoginDownloadPageUrl(): string {
  return new URL('/download/', getClientEndpoint('websiteUrl')).toString();
}

async function runLoginAction(
  action: Exclude<DesktopLoginAction, { type: 'back' }>,
): Promise<DesktopLoginActionResult> {
  if (action.type !== 'reset') stopColdStartRecovery();
  const actionLoginFlowEpoch = loginFlowEpoch;
  const startsBuildRealmFlow =
    action.type === 'discover' ||
    action.type === 'request-code' ||
    action.type === 'verify-code' ||
    (action.type === 'start-browser' && action.kind === 'social');
  const loginRealm = startsBuildRealmFlow ? AUTH_REGION : (pendingAuthRealm ?? activeAuthRealm);
  const client = createAuthClient(loginRealm);
  const stateBeforeAction = loginFlowState?.step === 'error' ? null : loginFlowState;
  const assertLoginCredentialStoreReady = (): void => {
    if (probeCredentialEncryptionBackend().ok) return;
    throw new AuthApiError(
      'CREDENTIAL_STORE_UNAVAILABLE',
      503,
      'Saved account credentials are temporarily unavailable',
    );
  };
  try {
    if (action.type === 'cancel-browser') {
      throw new AuthApiError('INVALID_AUTH_ACTION', 400, 'Unexpected browser cancellation');
    }
    if (action.type === 'reset') {
      loginPreviewRevision++;
      loginLeave?.invalidate();
      if (
        !accessToken &&
        (coldStartAuthInFlight ||
          localSessionBlock ||
          credentialStoreHealth.unavailable ||
          readPersistedAuthSession() ||
          hasPotentiallyPersistedAuthCredentials())
      ) {
        coldStartRecoveryStopped = false;
        if (
          coldStartRetryState?.failure?.status === 0 &&
          !Number.isFinite(coldStartRetryState.failure.retryAt)
        ) {
          coldStartRetryState.backoff.release(0);
        }
        const boundaryEpoch = localSessionBlock ? authStateEpoch : undefined;
        coldStartRetryWait?.();
        await initialize();
        if (coldStartRecoveryStopped) assertLoginFlowCurrent(actionLoginFlowEpoch);
        if (!accessToken && !localSessionBlock && credentialStoreHealth.unavailable) return getLoginState();
        if (!accessToken && (coldStartAuthInFlight || localSessionBlock)) {
          notifyRenderer();
          return {
            success: false,
            code: 'AUTH_SERVICE_UNAVAILABLE',
            state: loginPreparingErrorState(),
          };
        }
        if (
          boundaryEpoch !== undefined &&
          authStateEpoch === boundaryEpoch + 1 &&
          loginFlowEpoch === actionLoginFlowEpoch + 1 &&
          !accessToken && !coldStartRecoveryStopped && !loginFlowState
        ) {
          return getLoginState();
        }
        assertLoginFlowCurrent(actionLoginFlowEpoch);
        if (accessToken && loginFlowState?.step === 'completed') {
          return { success: true, state: loginFlowState };
        }
      }
      return { success: true, state: await loadLoginProviders(actionLoginFlowEpoch) };
    }
    if (!accessToken && credentialStoreHealth.unavailable) return getLoginState();
    if (action.type === 'confirm-sso-realm') {
      const confirmation = loginFlowState;
      if (
        confirmation?.step !== 'realm-confirmation' ||
        (confirmation.personalLoginAvailable
          ? !pendingPersonalLogin
          : pendingAuthRealm !== confirmation.targetRegion)
      ) {
        throw new AuthApiError(
          'INVALID_AUTH_ACTION',
          400,
          'No enterprise region switch is waiting for confirmation',
        );
      }
      if (confirmation.personalLoginAvailable) {
        pendingPersonalLogin = null;
        pendingAccountToken = null;
        pendingAccountRefreshToken = null;
        pendingAccountMemberships = [];
        pendingLoginTicket = null;
        pendingBindTicket = null;
        pendingSsoVerificationTicket = null;
        pendingAccountDeletionRestored = false;
        pendingAuthRealm = confirmation.targetRegion;
      }
      discoveredMethods = confirmation.methods;
      loginFlowState = reduceAuthFlow(loginFlowState, {
        type: 'discovery-loaded',
        email: confirmation.email ?? '',
        methods: confirmation.methods,
      });
      return { success: true, state: loginFlowState };
    }
    if (action.type === 'cancel-sso-realm') {
      const confirmation = loginFlowState;
      if (confirmation?.step !== 'realm-confirmation') {
        throw new AuthApiError(
          'INVALID_AUTH_ACTION',
          400,
          'No enterprise region switch is waiting for cancellation',
        );
      }
      if (confirmation.personalLoginAvailable) {
        const personal = pendingPersonalLogin;
        if (!personal)
          throw new AuthApiError('INVALID_AUTH_ACTION', 400, 'Personal login unavailable');
        pendingAuthRealm = personal.realm;
        const state = await completeLogin(personal.outcome, actionLoginFlowEpoch, { recoverInvalidForExplicitLogin: true });
        pendingPersonalLogin = null;
        return { success: true, state };
      }
      pendingAuthRealm = null;
      discoveredMethods = [];
      loginFlowState = reduceAuthFlow(loginFlowState, {
        type: 'providers-loaded',
        providers: confirmation.providers,
      });
      return { success: true, state: loginFlowState };
    }
    if (!providerConfig) await loadLoginProviders(actionLoginFlowEpoch);
    assertLoginFlowCurrent(actionLoginFlowEpoch);
    if (startsBuildRealmFlow && action.type !== 'request-code') pendingAuthRealm = loginRealm;
    if (action.type === 'start-browser' && action.kind === 'social') handledLoginEmail = null;

    if (action.type === 'discover') {
      discoveredMethods = [];
      const { email, methods, region } = await discoverEmailLogin(action.email, {
        buildRegion: AUTH_REGION,
        discoverOrganization: (domain) => discoverOrganizationRealm(domain, actionLoginFlowEpoch),
        discoverPersonal: (email) => client.discover(email),
      });
      assertLoginFlowCurrent(actionLoginFlowEpoch);
      handledLoginEmail = email;
      pendingAuthRealm = region;
      if (region !== AUTH_REGION) {
        if (!providerConfig) {
          throw new AuthApiError('AUTH_SERVICE_UNAVAILABLE', 503, 'Login providers unavailable');
        }
        loginFlowState = reduceAuthFlow(loginFlowState, {
          type: 'realm-switch-required',
          targetRegion: region,
          email,
          providers: providerConfig,
          methods,
        });
        return { success: true, state: loginFlowState };
      }
      discoveredMethods = methods;
      loginFlowState = reduceAuthFlow(loginFlowState, {
        type: 'discovery-loaded',
        email,
        methods: discoveredMethods,
      });
      return { success: true, state: loginFlowState };
    }

    if (action.type === 'discover-sso-org') {
      const discovery = await discoverOrganizationRealm(
        action.org.trim().toLowerCase(),
        actionLoginFlowEpoch,
        { allowPartialSuccess: true },
      );
      const methods = ssoOrgDiscoveryToMethods(discovery);
      if (discovery.region !== AUTH_REGION) {
        if (!providerConfig) {
          throw new AuthApiError(
            'AUTH_SERVICE_UNAVAILABLE',
            503,
            'Login provider configuration is unavailable',
          );
        }
        discoveredMethods = [];
        loginFlowState = reduceAuthFlow(loginFlowState, {
          type: 'realm-switch-required',
          targetRegion: discovery.region,
          providers: providerConfig,
          methods,
        });
        return { success: true, state: loginFlowState };
      }
      discoveredMethods = methods;
      loginFlowState = reduceAuthFlow(loginFlowState, {
        type: 'discovery-loaded',
        email: '',
        methods: discoveredMethods,
      });
      return { success: true, state: loginFlowState };
    }

    if (action.type === 'request-code') {
      if (action.kind === 'phone' && !providerConfig?.phone) {
        throw new AuthApiError('PHONE_LOGIN_DISABLED', 400, 'Phone login is disabled');
      }
      assertLoginCredentialStoreReady();
      await client.requestCode(action.kind, action.identifier, {
        captchaToken: action.captchaToken,
      });
      assertLoginFlowCurrent(actionLoginFlowEpoch);
      pendingAuthRealm = AUTH_REGION;
      discoveredMethods = [];
      loginFlowState = reduceAuthFlow(loginFlowState, {
        type: 'code-requested',
        kind: action.kind,
        identifier: action.identifier,
      });
      return { success: true, state: loginFlowState };
    }

    if (action.type === 'verify-code') {
      assertLoginCredentialStoreReady();
      return {
        success: true,
        state: await acceptLoginOutcome(
          await client.verifyCode(action.kind, action.identifier, action.code),
          actionLoginFlowEpoch, loginRealm,
        ),
      };
    }

    if (action.type === 'start-browser') {
      assertLoginCredentialStoreReady();
      if (action.kind === 'social') {
        const provider = action.providerOrConnectionId as SocialProvider;
        if (!providerConfig?.social.includes(provider)) {
          throw new AuthApiError('SOCIAL_PROVIDER_DISABLED', 400, 'Provider is disabled');
        }
      } else if (
        !discoveredMethods.some(
          (method) =>
            method.type === 'sso' && method.connectionId === action.providerOrConnectionId,
        )
      ) {
        throw new AuthApiError('CONNECTION_NOT_FOUND', 404, 'SSO connection is unavailable');
      }
      const { codeVerifier, codeChallenge } = generatePKCE();
      const state = crypto.randomUUID();
      loginFlowState = reduceAuthFlow(loginFlowState, {
        type: 'browser-started',
        label: action.label,
      });
      const cancellation = new AbortController();
      const browserSignal = loginLeave?.source ? AbortSignal.any([cancellation.signal, loginLeave.source]) : cancellation.signal;
      const deactivateCancellation = browserAuthorizationSlot.activate(() => cancellation.abort());
      try {
        const callback = await openSystemBrowserAuthorization(
          client,
          loginRealm,
          {
            kind: action.kind,
            providerOrConnectionId: action.providerOrConnectionId,
            codeChallenge,
            state,
          },
          browserSignal,
        );
        assertLoginFlowCurrent(actionLoginFlowEpoch);
        if ('error' in callback) {
          throw new AuthApiError(callback.error, 0, 'Browser authorization did not complete');
        }
        const bound = !!loginLeave?.source;
        const issued = client.exchangeAuthorizationCode(callback.code, codeVerifier);
        const exchange = await raceAuthBrowserCancellation(issued, browserSignal);
        if (exchange.cancelled) {
          if (bound) void issued.then(outcome => revokeUncommittedLogin(outcome, loginRealm), () => {});
          throw new AuthApiError('USER_CANCELLED', 0, 'Browser authorization was cancelled');
        }
        return {
          success: true,
          state: await acceptLoginOutcome(exchange.value, actionLoginFlowEpoch, loginRealm),
        };
      } finally {
        deactivateCancellation();
      }
    }

    if (action.type === 'confirm-signup') {
      assertLoginCredentialStoreReady();
      const signupTicket = pendingSignupTicket;
      if (!signupTicket || loginFlowState?.step !== 'signup-confirmation') {
        throw new AuthApiError('INVALID_SIGNUP_TICKET', 401, 'Missing signup ticket');
      }
      const outcome = await createAuthClient(AUTH_REGION).signup(signupTicket);
      if (actionLoginFlowEpoch === loginFlowEpoch) pendingSignupTicket = null;
      return { success: true, state: await acceptLoginOutcome(outcome, actionLoginFlowEpoch, AUTH_REGION) };
    }

    if (action.type === 'select-account') {
      const accountToken = pendingAccountToken;
      if (accountToken) {
        const pair = await client.exchangeAccountMembership(accountToken, action.accountId);
        try { assertLoginFlowCurrent(actionLoginFlowEpoch); }
        catch (error) {
          await discardRefusedLogin({ status: 'ok', ...pair }, loginRealm, actionLoginFlowEpoch);
          throw error;
        }
        pendingAccountToken = null;
        return {
          success: true,
          state: await finishFreshLogin({ status: 'ok', ...pair }, actionLoginFlowEpoch),
        };
      }
      if (!pendingLoginTicket) {
        throw new AuthApiError('INVALID_LOGIN_TICKET', 401, 'Missing login ticket');
      }
      return {
        success: true,
        state: await acceptLoginOutcome(
          await client.selectAccount(pendingLoginTicket, action.accountId),
          actionLoginFlowEpoch, loginRealm,
        ),
      };
    }

    if (action.type === 'request-sso-verification-code') {
      if (!pendingSsoVerificationTicket || loginFlowState?.step !== 'sso-verification') {
        throw new AuthApiError(
          'INVALID_SSO_VERIFICATION_TICKET',
          401,
          'Missing SSO verification ticket',
        );
      }
      await client.requestSsoVerificationCode(pendingSsoVerificationTicket);
      assertLoginFlowCurrent(actionLoginFlowEpoch);
      loginFlowState = reduceAuthFlow(loginFlowState, {
        type: 'sso-verification-code-requested',
        channel: loginFlowState.channel,
        targetMasked: loginFlowState.targetMasked,
      });
      return { success: true, state: loginFlowState };
    }

    if (action.type === 'verify-sso-verification') {
      if (!pendingSsoVerificationTicket || loginFlowState?.step !== 'sso-verification') {
        throw new AuthApiError(
          'INVALID_SSO_VERIFICATION_TICKET',
          401,
          'Missing SSO verification ticket',
        );
      }
      return {
        success: true,
        state: await acceptLoginOutcome(
          await client.verifySsoVerification(pendingSsoVerificationTicket, action.code),
          actionLoginFlowEpoch, loginRealm,
        ),
      };
    }

    if (action.type === 'request-binding-code') {
      if (!pendingBindTicket || loginFlowState?.step !== 'binding') {
        throw new AuthApiError('INVALID_BIND_TICKET', 401, 'Missing binding ticket');
      }
      await client.requestBindingCode(pendingBindTicket, loginFlowState.bindType, action.contact);
      assertLoginFlowCurrent(actionLoginFlowEpoch);
      loginFlowState = reduceAuthFlow(loginFlowState, {
        type: 'binding-code-requested',
        bindType: loginFlowState.bindType,
        contact: action.contact,
      });
      return { success: true, state: loginFlowState };
    }

    if (!pendingBindTicket || loginFlowState?.step !== 'binding') {
      throw new AuthApiError('INVALID_BIND_TICKET', 401, 'Missing binding ticket');
    }
    return {
      success: true,
      state: await acceptLoginOutcome(
        await client.verifyBinding(
          pendingBindTicket,
          loginFlowState.bindType,
          action.contact,
          action.code,
        ),
        actionLoginFlowEpoch, loginRealm,
      ),
    };
  } catch (error) {
    if (loginFlowEpoch !== actionLoginFlowEpoch || (loginLeave && !loginLeave.current())) {
      return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    }
    loginPreviewRevision++;
    if (loginLeave?.epoch === actionLoginFlowEpoch) loginLeave.invalidate();
    const isSubagentBoundaryBlocked =
      error instanceof Error &&
      (error.name === 'PiSubagentAccountBoundaryError' ||
        (error as { code?: unknown }).code === 'SUBAGENT_BOUNDARY_BLOCKED');
    const errorLocalSessionBlock =
      error instanceof Error &&
      'localSessionBlock' in error &&
      (error.localSessionBlock === 'other-instance' ||
        error.localSessionBlock === 'unavailable')
        ? error.localSessionBlock
        : null;
    const code = error instanceof AuthApiError
      ? error.code
      : isSubagentBoundaryBlocked
        ? 'SUBAGENT_BOUNDARY_BLOCKED'
        : errorLocalSessionBlock
          ? 'AUTH_SERVICE_UNAVAILABLE'
          : 'AUTH_REQUEST_FAILED';
    const status = error instanceof AuthApiError ? error.statusCode : 0;
    const serverCode = error instanceof AuthApiError ? (error.serverCode ?? 'none') : 'none';
    const retryKnown = error instanceof AuthApiError && error.retryAt !== undefined ? 'yes' : 'no';
    const requestId = error instanceof AuthApiError ? (error.requestId ?? 'none') : 'none';
    const rawErrorName = error instanceof Error ? error.name : '';
    const safeErrorName = /^[A-Za-z0-9_]{1,64}$/.test(rawErrorName) ? rawErrorName : 'unknown';
    const nonApiDiagnostic = errorLocalSessionBlock
      ? ` localSessionBlock=${errorLocalSessionBlock}`
      : !(error instanceof AuthApiError) && !isSubagentBoundaryBlocked
        ? ` errorName=${safeErrorName}`
        : '';
    log.warn(
      `login action failed action=${action.type} status=${status} code=${code} serverCode=${serverCode} retryKnown=${retryKnown} requestId=${requestId}${nonApiDiagnostic}`,
    );
    if (
      errorLocalSessionBlock &&
      !accessToken &&
      !coldStartAuthInFlight &&
      getActiveAppSession().mode === 'signed-out'
    ) {
      localSessionBlock = errorLocalSessionBlock;
      coldStartRecoveryStopped = false;
      loginFlowState = loginPreparingErrorState(code);
      notifyRenderer();
      return {
        success: false,
        code,
        state: loginFlowState,
      };
    }
    const flowCannotRetry = [
      'INVALID_LOGIN_TICKET',
      'INVALID_BIND_TICKET',
      'INVALID_SSO_VERIFICATION_TICKET',
      'INVALID_SIGNUP_TICKET',
      'INVALID_AUTH_CODE',
      'INVALID_TOKEN',
      'TOKEN_EXPIRED',
      'USER_CANCELLED',
    ].includes(code);
    if (flowCannotRetry) {
      pendingPersonalLogin = null;
      handledLoginEmail = null;
      pendingAccountToken = null;
      pendingLoginTicket = null;
      pendingBindTicket = null;
      pendingSsoVerificationTicket = null;
      pendingSignupTicket = null;
      pendingAuthRealm = null;
    }
    const errorState = loginPreparingErrorState(
      code,
      error instanceof AuthApiError ? error.retryAt : undefined,
      code === 'INVALID_RESPONSE' && status >= 400 && status <= 599 ? status : undefined,
    );
    loginFlowState =
      flowCannotRetry ||
      code === 'CREDENTIAL_STORE_UNAVAILABLE' ||
      code === 'SUBAGENT_BOUNDARY_BLOCKED'
        ? errorState
        : (stateBeforeAction ?? errorState);
    return {
      success: false,
      code,
      state: loginFlowState,
      ...(errorState.retryAt !== undefined ? { retryAt: errorState.retryAt } : {}),
    };
  }
}

export async function dispatchLoginAction(action: unknown, source?: AbortSignal): Promise<DesktopLoginActionResult> {
  if (authRefreshOverride !== null) {
    return { success: false, code: 'CLIENT_MODE_AUTH_DELEGATED', state: null };
  }
  assertInstanceAuthMutationAllowed();
  const dispatchLoginFlowEpoch = loginFlowEpoch;
  if (!acceptsLoginDocument(source)) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
  if (sessionInvalidationPromise) await sessionInvalidationPromise;
  if (loginFlowEpoch !== dispatchLoginFlowEpoch || !acceptsLoginDocument(source)) {
    return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
  }
  const parsedAction = parseDesktopLoginAction(action);
  if (!parsedAction) {
    return { success: false, code: 'INVALID_AUTH_ACTION', state: loginFlowState };
  }
  if (parsedAction.type === 'back') {
    if (isLoginFlowCommitSealed(loginFlowEpoch)) {
      return { success: false, code: 'LOGIN_BUSY', state: loginFlowState };
    }
    stopColdStartRecovery();
    if (!accessToken && credentialStoreHealth.unavailable) return getLoginState();
    const providers = providerConfig;
    loginFlowEpoch += 1;
    browserAuthorizationSlot.cancelActive();
    resetLoginFlowState();
    if (providers) {
      providerConfig = providers;
      loginFlowState = reduceAuthFlow(null, { type: 'providers-loaded', providers });
      return { success: true, state: loginFlowState };
    }
    return { success: true, state: { step: 'entry' } };
  }
  if (parsedAction.type === 'cancel-browser') {
    if (isLoginFlowCommitSealed(loginFlowEpoch)) return { success: false, code: 'LOGIN_BUSY', state: null };
    if (loginLeave) {
      const providers = providerConfig;
      cancelAddAccountLogin();
      if (providers) {
        providerConfig = providers;
        loginFlowState = reduceAuthFlow(null, { type: 'providers-loaded', providers });
        return { success: true, state: loginFlowState };
      }
      return { success: true, state: { step: 'entry' } };
    }
    const pendingAction = loginActionPromiseEpoch === loginFlowEpoch ? loginActionPromise : null;
    const cancelled = browserAuthorizationSlot.cancelActive();
    if (!cancelled && !pendingAction) {
      return { success: false, code: 'NO_BROWSER_AUTH_IN_PROGRESS', state: loginFlowState };
    }
    const settled = pendingAction ? await pendingAction : null;
    if (loginFlowEpoch !== dispatchLoginFlowEpoch) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    const state = settled?.state ?? loginFlowState ?? (await loadLoginProviders());
    if (loginFlowEpoch !== dispatchLoginFlowEpoch || source?.aborted) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    return { success: true, state };
  }
  if (loginActionPromise && loginActionPromiseEpoch === loginFlowEpoch) {
    return { success: false, code: 'LOGIN_BUSY', state: loginFlowState };
  }
  const run = runLoginAction(parsedAction);
  loginActionPromise = run;
  loginActionPromiseEpoch = loginFlowEpoch;
  try {
    const result = await run;
    if ((parsedAction.type !== 'reset' && loginFlowEpoch !== dispatchLoginFlowEpoch) || !acceptsLoginDocument(source) || source?.aborted)
      return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    return result;
  } finally {
    if (loginActionPromise === run) {
      loginActionPromise = null;
      loginActionPromiseEpoch = null;
    }
  }
}

export async function refresh(options?: { serverRejectedToken?: boolean }): Promise<boolean> {
  if (authRefreshOverride !== null) {
    receiveHostAuthState(await authRefreshOverride(options));
    return delegatedHostAuth.state!.isAuthenticated;
  }
  if (getInstanceConfig()) {
    try {
      await authenticateManagedInstance();
      return true;
    } catch {
      return false;
    }
  }
  if (getActiveAppSession().mode === 'local') {
    log.debug('runtime refresh skipped in local mode');
    return false;
  }
  if (coldStartAuthInFlight !== null && (!accessToken || !currentUser)) return false;
  if (options?.serverRejectedToken && refreshBackoff.serverRejectedToken(authStateEpoch)) {
    scheduleRefreshRetry(authStateEpoch);
  }
  if (refreshPromise !== null) return refreshPromise;
  if (refreshBackoff.runtimeRemaining(authStateEpoch) > 0) return false;
  if (refreshTimer !== null) {
    refreshTimer();
    refreshTimer = null;
  }

  refreshBackoff.startRuntimeAttempt(authStateEpoch);
  refreshPromise = (async () => {
    const refreshEpoch = authStateEpoch;
    const refreshWasSuperseded = (point: string): boolean => {
      if (authStateEpoch === refreshEpoch) return false;
      log.warn(
        `runtime refresh superseded by logout or a newer login (${point}) — discarding late result`,
      );
      return true;
    };
    const persistedSession = readPersistedAuthSession();
    if (persistedSession !== null && credentialStoreHealth.noteRecovered()) {
      log.info('credential store recovered — clearing the persistent-unavailability state');
      notifyRenderer();
    }
    const refreshRealm = persistedSession?.realm ?? activeAuthRealm;
    if (persistedSession && persistedSession.realm !== activeAuthRealm) {
      try {
        await loadClientEndpointsForRealm(persistedSession.realm);
      } catch (error) {
        log.warn('runtime auth realm manifest unavailable; retrying later', error);
        scheduleRefreshRetryAfterTransientFailure(refreshEpoch);
        return false;
      }
    }
    const storedToken =
      persistedSession?.realm === refreshRealm ? persistedSession.refreshToken : null;
    if (!storedToken) {
      if (currentUser !== null) {
        if (refreshWasSuperseded('missing-persisted-token')) return false;
        if (!isPersistedSecretAbsent(AUTH_SESSION_KEY)) {
          log.warn(
            'runtime refresh: refresh token unreadable but file still present (or encryption unavailable) — treating as transient',
          );
          if (credentialStoreHealth.noteReadFailure()) {
            log.warn(
              'credential store persistently unavailable — surfacing credentialStoreUnavailable to renderer',
            );
            notifyRenderer();
          }
          scheduleRefreshRetryAfterTransientFailure(refreshEpoch);
          return false;
        }
        const previousUserId = currentUser.id;
        log.warn(
          'runtime refresh: persisted refresh token missing while session is live — expiring session (credential removed externally)',
        );
        await expireRuntimeAuth(previousUserId, 'credential-lost', {
          preservePersistedRefreshToken: true,
        });
        return false;
      }
      log.debug('runtime refresh skipped: no persisted refresh token');
      return false;
    }
    const diskTokenChangedBeforeRefresh =
      currentUser !== null &&
      lastAcceptedRefreshToken !== null &&
      storedToken !== lastAcceptedRefreshToken;
    if (diskTokenChangedBeforeRefresh) {
      log.warn(
        'runtime refresh detected refresh token changed on disk before request; will verify identity before accepting result',
      );
    }

    try {
      const { result, failureAction, replacementRetries, requestedToken, expectedVaultRefreshToken } =
        await runAuthRefreshWithReplacementRetry(storedToken, {
          phase: 'runtime',
          realm: refreshRealm,
          withTransientRetry: false,
        });
      const credentialCommit = result.ok
        ? await commitDesktopRefreshCredentials(result.data as RefreshResponse, refreshRealm,
            requestedToken, { expectedVaultRefreshToken })
        : undefined;
      if (refreshWasSuperseded('after-refresh')) return false;
      const latestSession = readPersistedAuthSession();
      const stillOwnsRequestedSession =
        latestSession?.realm === refreshRealm && latestSession.refreshToken === requestedToken;
      if (!result.ok && !stillOwnsRequestedSession) {
        log.warn('runtime auth session changed on disk; discarding stale refresh failure');
        scheduleRefreshRetryAfterTransientFailure(refreshEpoch);
        return false;
      }
      if (!result.ok) {
        const action: RefreshFailureAction = failureAction ?? { kind: 'transient-failure' };
        const code = getRefreshErrorCode(result);
        if (action.kind === 'definitive-failure') {
          log.warn(
            `runtime refresh: definitive credential failure code=${code} — clearing auth, notifying session expired`,
          );
          const previousUserId =
            currentUser?.id ?? getActiveAppSession().dataOwnerId ?? 'signed-out';
          await expireRuntimeAuth(previousUserId, resolveSessionExpiredReason(code));
        } else if (action.kind === 'foreign-device') {
          log.warn(
            'runtime refresh: DEVICE_MISMATCH — expiring this process and keeping the persisted refresh token',
          );
          foreignDeviceLocalSignOut = true;
          const previousUserId =
            currentUser?.id ?? getActiveAppSession().dataOwnerId ?? 'signed-out';
          await expireRuntimeAuth(previousUserId, 'device-mismatch', {
            preservePersistedRefreshToken: true,
          });
        } else if (action.kind === 'replacement-retry') {
          log.warn(
            `runtime refresh failed for a stale token after replacement retries status=${result.status} code=${code ?? '<none>'} — scheduling retry`,
          );
          scheduleRefreshRetryAfterTransientFailure(refreshEpoch, result.retryAt, result.status === 0);
        } else {
          log.warn(
            `runtime refresh failed transiently status=${result.status} code=${code ?? '<none>'} — scheduling retry`,
          );
          scheduleRefreshRetryAfterTransientFailure(refreshEpoch, result.retryAt, result.status === 0);
        }
        return false;
      }

      const authRealmChanged = refreshRealm !== activeAuthRealm;
      const data = result.data as RefreshResponse;
      if (credentialCommit !== 'active') {
        log.warn(
          `runtime refresh lost active credential ownership (${credentialCommit}); preserved only the still-saved account token and will reconcile from disk`,
        );
        scheduleRefreshRetryAfterTransientFailure(refreshEpoch);
        return false;
      }
      lastAcceptedRefreshToken = data.refreshToken;
      if (!canRestoreAuthSessionForMembership(AUTH_REGION, refreshRealm, data.membership.kind)) {
        log.warn(
          `runtime refresh rejected cross-realm personal session realm=${refreshRealm} buildRegion=${AUTH_REGION}`,
        );
        if (currentUser !== null) {
          await expireRuntimeAuth(currentUser.id, 'replaced-elsewhere', {
            preservePersistedRefreshToken: true,
          });
        } else {
          resetActiveAuthRealmToBuild();
          await recoverAccountFreeOwnerAtStartup('signed-out', 'runtime-incompatible-membership');
        }
        return false;
      }
      const needsIdentityCheck =
        replacementRetries > 0 ||
        persistedRefreshTokenNeedsIdentityCheck ||
        diskTokenChangedBeforeRefresh;
      if (needsIdentityCheck) {
        persistedRefreshTokenNeedsIdentityCheck = true;
        const previousUserId = currentUser?.id ?? null;
        const previousMembershipKind = currentUser?.membershipKind ?? null;
        const nextUser = mergeMembershipWithExisting(data.membership, currentUser);
        const accountSwitched = previousUserId !== null && previousUserId !== nextUser.id;
        const membershipKindChanged = previousMembershipKind !== nextUser.membershipKind;
        if (accountSwitched) {
          log.warn(
            `runtime replacement refresh switched authenticated user from ${previousUserId} to ${nextUser.id}; reconciling auth state`,
          );
        }
        await withCloudOwnerCommit({
          previousOwnerId: getActiveAppSession().dataOwnerId,
          nextOwnerId: nextUser.id,
          prepareTransition: async () => {
            if (!accountSwitchTeardown) {
              throw new Error('runtime cloud owner transition requires a teardown hook');
            }
            await accountSwitchTeardown({
              previousUserId: previousUserId ?? getActiveAppSession().mode,
              nextUserId: nextUser.id,
            });
            if (refreshWasSuperseded('after-account-switch-teardown')) {
              throw new Error('runtime cloud owner transition was superseded');
            }
          },
          prepareCommit: async () => {
            await claimLegacyNamespaceForVerifiedUser(nextUser.id);
            if (refreshWasSuperseded('after-owner-namespace-claim')) {
              throw new Error('runtime cloud owner commit was superseded');
            }
          },
          commit: () => {
            if (authRealmChanged) {
              activateClientEndpointRealm(refreshRealm);
              activeAuthRealm = refreshRealm;
            }
            accessToken = data.accessToken;
            currentUser = nextUser;
            commitCloudAppSession(currentUser.id, authRealmChanged);
          },
        });
        await migrateLocalProviderBindingsAfterCloudCommit(nextUser.id);
        persistedRefreshTokenNeedsIdentityCheck = false;
        getProviderSecretStore().reconcileOwner(nextUser.id);
        if (accountSwitched) {
          try {
            await clearPerAccountIntegrations();
            await reloadPerAccountIntegrationsFromDisk(accessToken);
          } catch (err) {
            log.error(
              'reload per-account integrations after replacement account switch failed',
              err,
            );
          }
          if (refreshWasSuperseded('after-integration-reload')) return false;
          scheduleReplacementIntegrationReloadRetries(nextUser.id);
        }
        scheduleCanaryFlagSync({
          token: data.accessToken,
          expectedAuthEpoch: refreshEpoch,
          expectedUserId: nextUser.id,
        });
        scheduleXdOrgBetaDefault({
          expectedAuthEpoch: refreshEpoch,
          expectedUserId: nextUser.id,
        });
        scheduleDesktopOrgSplashSync(data.membership, refreshEpoch, nextUser.id);
        scheduleRefresh(data.accessToken);
        notifyAccessTokenRefreshed();
        notifyRenderer();
        if (previousUserId !== nextUser.id || authRealmChanged || membershipKindChanged) {
          notifyAuthListeners();
        }
        return true;
      }

      const previousMembershipKind = currentUser?.membershipKind ?? null;
      const nextUser = mergeMembershipWithExisting(data.membership, currentUser);
      const membershipKindChanged = previousMembershipKind !== nextUser.membershipKind;
      await withCloudOwnerCommit({
        previousOwnerId: getActiveAppSession().dataOwnerId,
        nextOwnerId: nextUser.id,
        prepareTransition: async () => {
          if (!accountSwitchTeardown) {
            throw new Error('runtime cloud owner transition requires a teardown hook');
          }
          await accountSwitchTeardown({
            previousUserId: getActiveAppSession().dataOwnerId ?? getActiveAppSession().mode,
            nextUserId: nextUser.id,
          });
        },
        commit: () => {
          if (authRealmChanged) {
            activateClientEndpointRealm(refreshRealm);
            activeAuthRealm = refreshRealm;
          }
          accessToken = data.accessToken;
          currentUser = nextUser;
          commitCloudAppSession(currentUser.id, authRealmChanged);
        },
      });
      await migrateLocalProviderBindingsAfterCloudCommit(nextUser.id);
      persistedRefreshTokenNeedsIdentityCheck = false;
      scheduleDesktopOrgSplashSync(data.membership, refreshEpoch, nextUser.id);
      scheduleRefresh(data.accessToken);
      notifyAccessTokenRefreshed();
      notifyRenderer();
      if (authRealmChanged || membershipKindChanged) {
        notifyAuthListeners();
      }
      return true;
    } catch (err) {
      if (refreshWasSuperseded('catch')) return false;
      log.error('runtime refresh threw — retrying later', err);
      scheduleRefreshRetryAfterTransientFailure(refreshEpoch);
      return false;
    }
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

function isUnavailableSavedAccountError(error: unknown): boolean {
  return (
    error instanceof AuthApiError &&
    (isDefinitiveRefreshError(error) ||
      ['ACCOUNT_NOT_FOUND', 'ACCOUNT_REAUTH_REQUIRED', 'REGION_MISMATCH'].includes(error.code))
  );
}

function isLogoutBlockingError(error: unknown): boolean {
  return (
    error instanceof AuthApiError &&
    (error.code === 'CREDENTIAL_STORE_UNAVAILABLE' || error.code === 'AUTH_FLOW_SUPERSEDED')
  );
}

function isRetryableSavedAccountSwitchError(error: unknown): boolean {
  if (!(error instanceof AuthApiError) || isLogoutBlockingError(error)) return false;
  return (
    error.statusCode >= 500 ||
    error.statusCode === 429 ||
    [
      'NETWORK_ERROR',
      'REQUEST_TIMEOUT',
      'INVALID_RESPONSE',
      'ORG_REALM_UNAVAILABLE',
      'RATE_LIMITED',
    ].includes(error.code)
  );
}

function revokeLoggedOutAccountBestEffort(input: {
  accessToken: string | null;
  authBaseUrl: string;
  passport: StoredPassportSession | null;
}): void {
  if (input.passport) {
    pendingPassportAccountRotations.delete(passportVaultKey(input.passport.realm, input.passport.passportId));
  }
  void (async () => {
    if (input.accessToken) {
      apiFetch('/api/auth/logout', {
        method: 'POST',
        body: { deviceId },
        token: input.accessToken,
        baseUrl: input.authBaseUrl,
      }).catch(() => {});
    }
    if (input.passport) {
      try {
        await loadClientEndpointsForRealm(input.passport.realm);
        const client = createAuthClient(input.passport.realm);
        const pair = await client.refreshAccount(input.passport.accountRefreshToken);
        await client.logoutAccount(pair.accountToken);
      } catch {
      }
    }
  })();
}

export async function logout(): Promise<void> {
  assertNotClientModeLocalAuthWrite('logout');
  assertInstanceAuthMutationAllowed();
  if (isPassiveSharedUserDataInstance()) {
    throw new AuthApiError(
      'PASSIVE_AUTH_MUTATION_BLOCKED',
      409,
      'This shared-data instance cannot log out the current account',
    );
  }
  const currentAccessToken = accessToken;
  const currentAuthRealm = activeAuthRealm;
  const currentAuthBaseUrl = authServerUrl(currentAuthRealm);
  const activeUser = currentUser;
  if (!activeUser) {
    throw new AuthApiError('UNAUTHENTICATED', 401, 'No current account to log out');
  }
  stopColdStartRecovery(false);
  const logoutAuthEpoch = authStateEpoch;
  const logoutFlowEpoch = loginFlowEpoch;
  let ownAuthEpoch = logoutAuthEpoch;
  const isLogoutStillCurrent = (expectedAuthEpoch = ownAuthEpoch): boolean =>
    authStateEpoch === expectedAuthEpoch &&
    currentUser?.id === activeUser.id &&
    activeAuthRealm === currentAuthRealm;
  const assertLogoutStillCurrent = (expectedAuthEpoch = ownAuthEpoch): void => {
    if (isLogoutStillCurrent(expectedAuthEpoch)) return;
    throw new AuthApiError(
      'AUTH_FLOW_SUPERSEDED',
      409,
      'Logout was superseded by a newer auth action',
    );
  };
  const assertLogoutTransitionStillCurrent = (expectedAuthEpoch: number): void => {
    if (authStateEpoch === expectedAuthEpoch) return;
    throw new AuthApiError(
      'AUTH_FLOW_SUPERSEDED',
      409,
      'Logout was superseded by a newer auth action',
    );
  };

  let savedVault: AuthAccountVault;
  let savedVaultWasUnreadable = false;
  let savedVaultHasUnreadableLogoutTombstones = false;
  try {
    savedVault = readAuthAccountVault();
  } catch (error) {
    if (!(error instanceof AuthApiError && error.code === 'CREDENTIAL_STORE_UNAVAILABLE')) {
      throw error;
    }
    try {
      savedVault = readAuthAccountVault({ allowUnreadableLogoutTombstones: true });
      savedVaultHasUnreadableLogoutTombstones = true;
    } catch {
      savedVault = emptyAuthAccountVault();
      savedVaultWasUnreadable = true;
    }
  }
  const currentAccountKey = accountVaultKey(currentAuthRealm, activeUser.id);
  const currentIdentity: LoggedOutAccountIdentity = {
    accountKey: currentAccountKey,
    realm: currentAuthRealm,
    passportId:
      activeUser.passportId || savedVault.resources[currentAccountKey]?.metadata.passportId || '',
  };
  const candidateAccountKeys = savedVaultHasUnreadableLogoutTombstones
    ? []
    : savedAccountSummaries(savedVault, currentAccountKey)
        .filter((account) => account.accountKey !== currentAccountKey)
        .map((account) => account.accountKey);
  let removedPassport: StoredPassportSession | null = null;

  for (const candidateAccountKey of candidateAccountKeys) {
    assertLogoutStillCurrent();
    let candidateRemovedPassport: StoredPassportSession | null = null;
    let candidateTransitionEpoch: number | null = null;
    try {
      await switchSavedAccount(candidateAccountKey, {
        accountToLogOut: currentIdentity,
        onLoggedOutPassportRemoved: (session) => {
          candidateRemovedPassport = session;
        },
        validateBeforeCommit: (loginEpoch) => {
          assertLogoutStillCurrent(loginEpoch);
          candidateTransitionEpoch = loginEpoch;
        },
      });
      if (candidateTransitionEpoch === null) {
        throw new AuthApiError(
          'AUTH_FLOW_SUPERSEDED',
          409,
          'Logout was superseded by a newer auth action',
        );
      }
      assertLogoutTransitionStillCurrent(candidateTransitionEpoch);
      removedPassport = candidateRemovedPassport;
      revokeLoggedOutAccountBestEffort({
        accessToken: currentAccessToken,
        authBaseUrl: currentAuthBaseUrl,
        passport: removedPassport,
      });
      return;
    } catch (error) {
      if (isLogoutBlockingError(error)) throw error;
      assertLoginFlowCurrent(logoutFlowEpoch);
      if (candidateTransitionEpoch !== null) {
        if (!isLogoutStillCurrent(candidateTransitionEpoch)) throw error;
        ownAuthEpoch = candidateTransitionEpoch;
        log.warn('switching accounts during logout failed; signing out completely', {
          operation: 'logout',
          stage: 'switch-after-transition',
          code: 'ACCOUNT_SWITCH_FAILED',
        });
        break;
      }
      if (isUnavailableSavedAccountError(error)) continue;
      if (isRetryableSavedAccountSwitchError(error)) continue;
      log.warn('saved account refused the switch during logout; trying the next one', {
        operation: 'logout',
        stage: 'switch-before-transition',
        code: 'ACCOUNT_SWITCH_REFUSED',
      });
    }
  }

  assertLogoutStillCurrent();

  if (savedVaultWasUnreadable) {
    await persistLogoutTombstoneOnly(currentIdentity.accountKey);
  } else {
    await mutateAuthAccountVault(
      (vault) => {
        assertLogoutStillCurrent();
        removedPassport = removeLoggedOutVaultAccount(vault, currentIdentity);
        vault.signedOutAt = Date.now();
      },
      {
        allowUnreadableLogoutTombstones: savedVaultHasUnreadableLogoutTombstones,
        replaceUnreadableLogoutTombstones: savedVaultHasUnreadableLogoutTombstones,
        commitLogout: persist => {
          assertLogoutStillCurrent();
          commitWithClearedAccountDeletionReceipt(persist);
        },
      },
    );
  }
  assertLogoutStillCurrent();
  removeSafe(AUTH_SESSION_KEY);
  removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
  removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);
  removeSafe(LEGACY_REFRESH_TOKEN_KEY);
  let localTransitionError: unknown = null;
  try {
    await withAccountFreeOwnerCommit({
      reason: 'logout',
      nextMode: 'signed-out',
      clearOnFailure: true,
      preservePersistedRefreshToken: true,
      validateBeforeCommit: isLogoutStillCurrent,
      shouldClearOnFailure: isLogoutStillCurrent,
    });
  } catch (error) {
    localTransitionError = error;
  }

  revokeLoggedOutAccountBestEffort({
    accessToken: currentAccessToken,
    authBaseUrl: currentAuthBaseUrl,
    passport: removedPassport,
  });
  if (localTransitionError) throw localTransitionError;
}

export function handleResume(): void {
  if (accessToken === null) {
    nudgeColdStartNetworkRecovery();
    return;
  }
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64').toString('utf-8'));
    if (payload.exp * 1000 - Date.now() <= 5 * 60 * 1000) {
      refresh();
    }
  } catch {
  }
}

export function dispose(): void {
  stopColdStartRecovery(false);
  clearColdStartNetworkWatch();
  browserAuthorizationSlot.cancelActive();
  if (refreshTimer !== null) {
    refreshTimer();
    refreshTimer = null;
  }
  clearReplacementIntegrationReloadTimers();
}
