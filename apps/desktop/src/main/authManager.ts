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
/**
 * authManager.ts
 * ---------------------------------------------------------------------------
 * All authentication logic lives here in the main process:
 *
 * - auth-server login flow (verification codes, PKCE browser redirects, account selection)
 * - Token storage (safeStorage for refresh token, in-memory for access token)
 * - Automatic access token refresh scheduling
 * - Logout (API + state cleanup)
 * - Auth state notification to renderer via IPC
 *
 * The renderer never touches tokens directly — it calls IPC endpoints
 * exposed by this module and receives state updates via 'auth:state-change'.
 */

import { BrowserWindow, net, safeStorage, app, shell, powerMonitor } from 'electron';
import { getInstanceConfig, instanceRefreshDelay } from './instance-runtime/config.js';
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
import { writeDeviceLinkSetting } from './device-link/settings-store.desktop';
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
  parseAccountDeletionReceiptRecord,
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
  createAuthBrowserAuthorizationSlot,
  createAuthLoopbackDevBridgeSlot,
  parseAuthLoopbackCallback,
  raceAuthBrowserCancellation,
  renderAuthLoopbackPage,
  type AuthLoopbackDevBridge,
} from './authLoopbackCallback';
import { createDesktopPollCredentials, runHostedCallbackPolling } from './authHostedCallback';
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
// dev-only 登录 scenario harness(implementation-plan Step 0 WHAT4):静态 import
// (main 禁运行时动态 import),生产构建由 vite alias 把整模块替换为空 stub
// (vite.main.config.ts),运行时另有 app.isPackaged guard 双保险。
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
import {
  buildSafeStorageIssueMeta,
  type SafeStorageIssueExtra,
} from './safeStorageIssueLog.js';
import {
  evaluateExplicitLoginVaultRecovery,
  probeSafeStorageRoundTrip,
  readAtomicSafeRecord,
  type AtomicSafeReadResult,
  type SafeStorageProbeResult,
} from './authSafeStorageHealth.js';
import { createCredentialStoreHealth } from './authCredentialStoreHealth';
import { withCrossProcessLock } from './device-link/crossProcessLock';
import {
  StableOwnerPostCommitCoordinator,
  type StableOwnerPostCommitTask,
} from './stableOwnerPostCommit.js';

const log = createLogger('authManager');

// #1687:持久凭证库(safeStorage)故障升级状态机。运行时刷新的 transient-unreadable
// 分支喂失败,成功读到持久会话喂恢复;连续跨过阈值才置 unavailable 并随 AuthState
// 广播,renderer 据此显示可操作提示(检查钥匙串授权 / 重新登录)。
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

// ── Config ──────────────────────────────────────────────────────────────────

const AUTH_REGION: AuthRegion =
  import.meta.env.VITE_CINDY_AUTH_REGION === 'global' ? 'global' : 'cn';
// 端点惰性读取(勿固化成模块级常量):远程清单在 app.ready 内解析,
// 顶层求值会把值钉死在烘焙值上。clientEndpointsService 的烘焙值已含 dev fallback。
// 默认读取构建区域；组织 SSO 发现后按冻结的 session realm 读取对应清单。
function authServerUrl(realm: AuthRegion = activeAuthRealm): string {
  return getClientEndpointForRealm(realm, 'authApiBaseUrl');
}
const AUTH_ACCOUNT_LOGOUT_TOMBSTONES_VERSION = 1 as const;


// ── Types ───────────────────────────────────────────────────────────────────

// 2026-07 产品侧 me 路由退役:身份完全以 auth-server membership 为准,不再
// 请求主 server `/api/user/me`。原产品增强字段的去向:
//  - isCanary → 登录后从 oauth-broker `/api/user/feature-flags` 单独读取,
//    落 main 进程本地标记并通过 AuthState 独立投影给 renderer,不混入 User;
//  - feishuOpenId → 退役,飞书登录已整体下线,身份锚(identityAnchor)只写 email;
//  - role(产品级 admin)→ 退役,唯一消费是侧栏头像角标(纯装饰),一并移除。

export interface AuthState {
  user: User | null;
  /** Stable application session. Local is an app session, not cloud authentication. */
  mode: AppSessionMode;
  /** Owner for local databases and owner-scoped private state. */
  dataOwnerId: string | null;
  /** Main-owned owner boundary generation used to fence late renderer pushes. */
  ownerGeneration: number;
  /** True only for the transient signed-out projection published before an owner boundary commits. */
  ownerBoundaryPending?: boolean;
  /** Local and cloud sessions may enter the main application. */
  canEnterApp: boolean;
  isAuthenticated: boolean;
  /** 当前账号是否加入 Canary 发布通道；不属于身份资料。 */
  isCanary: boolean;
  /** SkillHub 跨设备识别：本机 deviceId（machineIdSync 结果），登录前后都会有值 */
  deviceId: string;
  /** Main has an encrypted receipt that can query a pending deletion without auth. */
  hasAccountDeletionReceipt: boolean;
  /** One-shot successful-login notice for a deletion that was cancelled by signing in. */
  accountDeletionRestored: boolean;
  /**
   * 持久凭证库(safeStorage)连续多个刷新周期不可用(#1687)。true 时登录态无法
   * 续期持久化,renderer 应显示可操作提示;成功读写一次后自动回 false。
   */
  credentialStoreUnavailable: boolean;
  /**
   * Client mode only, from the Host: why the Host serving this window did not start (shared/hostStartFailure.ts).
   * Absent in every state this process produces itself and in an ordinary signed-out Host state.
   */
  hostUnavailable?: HostUnavailable | null;
}

export interface AuthInitializeOptions {
  /**
   * 冷启动 refresh 超过 UI 等待上限时触发。renderer 仍会先拿到未登录兜底态，
   * 但 dev restart 必须继续等待这个最终结果：迟到登录后还要观察 localDb migration。
   */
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

/** Releases every account-scoped runtime before terminal local sign-out. */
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

/** Queue optional owner-scoped provisioning without holding authentication or the app shell. */
export function requestStableOwnerPostCommit(reason: string): void {
  if (authRefreshOverride !== null) return; // Host is the only durable owner writer.
  if (isPassiveSharedUserDataInstance()) return;
  void stableOwnerPostCommitCoordinator.ensure(reason);
}

// ── Module-level state ──────────────────────────────────────────────────────

let accessToken: string | null = null;
let currentUser: CurrentUser | null = null;
/** 已登录会话区域；安装包区域 AUTH_REGION 始终不变。 */
let activeAuthRealm: AuthRegion = AUTH_REGION;
/**
 * 当前登录流使用的区域。个人登录固定为安装包区域，企业发现后改为组织区域；
 * 账号选择、绑定等后续步骤继续复用，reset/cancel/失败回收时清除。
 */
let pendingAuthRealm: AuthRegion | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshPromise: Promise<boolean> | null = null;
const refreshBackoff = new AuthRefreshBackoff();
let sessionInvalidationPromise: Promise<void> | null = null;
// Real owner change / logout: keep the renderer fail-closed even if a late
// notifyRenderer() races the teardown. Same-owner Ghost repair must not set
// this — that was the 55-minute /login flash.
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
/**
 * 设备标识。默认绑定物理机(machineIdSync)。
 *
 * dev-only 覆盖:设了 `XDT_DEVICE_ID_OVERRIDE` 则用它——用于在同一台机器上跑多个
 * desktop 实例模拟「多设备」(device-link 跨设备远程控制本地联调)。deviceId 只是
 * 同账号下区分设备的标识、非鉴权凭证(鉴权走 auth-server 签发的 JWT),覆盖无安全风险。
 *
 * 用户在设备身份冲突提示里给这台电脑换过身份，或全新 Linux 云桌面在首次报到前自动
 * 分配每次安装独立的随机身份时，用 profile 根下记录的新身份
 * (deviceId.ts `DEVICE_IDENTITY_FILE`，只在原硬件身份上生效)。
 */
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

// The offline entry is a renderer landing page, not an auth-server flow step.
let loginFlowState: Exclude<DesktopLoginState, { step: 'entry' }> | null = null;
let providerConfig: ProviderConfig | null = null;
let discoveredMethods: LoginMethod[] = [];
// These live only within the current fresh-login flow; no credentials reach Renderer.
let handledLoginEmail: string | null = null;
let pendingPersonalLogin: {
  outcome: Extract<LoginOutcome, { status: 'ok' }>;
  realm: AuthRegion;
} | null = null;
// Account token 仅在一次登录的 Membership 选择阶段存活；兑换 resource token
// 后立即清空，不持久化、不续期，也不参与业务请求或正常登出。
let pendingAccountToken: string | null = null;
let pendingAccountRefreshToken: string | null = null;
let pendingAccountMemberships: AuthMembership[] = [];
let pendingLoginTicket: string | null = null;
let pendingBindTicket: string | null = null;
let pendingSsoVerificationTicket: string | null = null;
// 「创建新账号」确认票据：只在本进程内存，确认或放弃后清空。
let pendingSignupTicket: string | null = null;
let loginActionPromise: Promise<DesktopLoginActionResult> | null = null;
let loginActionPromiseEpoch: number | null = null;
// Separate from authStateEpoch: closing an add-account surface must invalidate
// its requests without expiring the still-active account's runtime refresh.
let loginFlowEpoch = 0;
// Once an accepted login starts its durable owner transaction, renderer teardown
// may unmount the add-account route as part of the boundary-pending projection.
// That lifecycle cleanup must not supersede the transaction it just triggered.
// A depth map keeps the guard correct even if two same-epoch commits briefly
// overlap before authStateEpoch rejects the stale one.
const sealedLoginFlowCommitDepths = new Map<number, number>();
// Monotonic count of accepted login commits that have fully settled (including
// the post-commit notifications in completeLogin). A sibling initialize()
// snapshots this at entry: a startup timer firing after the snapshot must not
// run signed-out recovery over a login that landed while it was pending, even
// though the login reuses the epoch the sibling snapshotted at its entry.
let settledLoginCommitCount = 0;
// `accountDeletionRestored` may arrive before membership selection. Keep it
// main-only until the final resource-token login commits.
let pendingAccountDeletionRestored = false;
let accountDeletionRestoredNoticePending = false;
// Set only after auth-server has accepted deletion. The credential guard keeps a
// late confirmation from tearing down another account or realm selected meanwhile.
let confirmedAccountDeletionCredential: {
  identity: string;
  realm: AuthRegion;
} | null = null;

const desktopAuthFetch: typeof fetch = (input, init) => net.fetch(input instanceof URL ? input.href : input, init);

function createAuthClient(
  realm: AuthRegion = pendingAuthRealm ?? activeAuthRealm,
): CindyAuthClient {
  // 登录 scenario harness 注入点(仅 client 构造参数,不替换 client、不 fake 方法;
  // zod schema/错误归一/REGION_MISMATCH 路径全真)。guard:!app.isPackaged +
  // XDT_LOGIN_SCENARIO(值域见 implementation-plan 附录 A,经 restart 脚本
  // devEnvPrefix 白名单透传)。
  const scenarioFetch = resolveLoginScenarioFetch({
    devModeActive: !app.isPackaged,
    scenario: process.env.XDT_LOGIN_SCENARIO,
    region: realm,
  });
  return new CindyAuthClient({
    baseUrl: authServerUrl(realm),
    region: realm,
    deviceId,
    clientType: 'desktop',
    locale: getResolvedMainLocale(),
    // 桌面登录页能处理「创建新账号」确认；cindy-host CLI 等其它调用方不声明。
    capabilities: [SIGNUP_CONFIRMATION_CAPABILITY],
    fetch: withProviderResponseDiagnostics(
      scenarioFetch ?? desktopAuthFetch,
      (diagnostic) => log.warn('login providers non-JSON response', diagnostic),
    ),
    onRequestError: (apiPath, status, error) => {
      log.warn('auth request failed', apiPath, { realm, status }, requestErrorMessage(error));
    },
  });
}

// ── passive 共享实例闸门 ────────────────────────────────────────────────────

/**
 * 共享 userData 的 passive dev 实例(`--preserve-running` / `--passive` 非 isolated)。
 *
 * 这类实例复用 primary 的登录态,但**不得销毁整机共享的 auth 持久状态**——与
 * owner-namespace 迁移(ownerNamespaceMigration.ts)、localDb schema
 * (localDb/index.ts)同一条契约。受约束的是「删除 / 作废 / 消费」这类破坏性动作:
 *   1. 磁盘 refresh token 文件(整机一份,删了 primary 下次续期就被踢);
 *   2. 服务端 refresh token(按 (user, device) 一对一存,passive 与 primary 共用
 *      同一 deviceId,调登出会把 primary 的那份一起作废);
 *   3. relogin marker(一次性、整机一份,被 passive 消费掉 primary 就再也看不到);
 *   4. canary flag 与账号删除 receipt(账号派生状态,删掉会让 primary 拉错 manifest
 *      或丢掉进行中的删除挑战)。
 *
 * **续期不在约束内**:passive 照常排 refresh timer,轮换后正常 writeSafe 写回新
 * token。轮换写入的是有效凭证,primary 侧由 replacement-retry 消化;停掉续期反而
 * 会让 passive 的 access token 过期后无自愈路径(详见 scheduleRefresh 的注释)。
 *
 * 2026-07-27 事故:两个 MIGRATE_FAILED 的 passive 实例在 LocalDbGate fatal 界面点
 * 「返回登录」,logout 删掉整机 refresh token,正在使用的 primary 在下一个 refresh
 * 周期(隔了 19 / 46 分钟)被判定 credential-lost 强制重登。同源事故 2026-07-23 已
 * 发生过一次,当时只把静默半死改成明确弹重登(见 authSessionExpiredDetection.test.ts),
 * 没有堵住 passive 的销毁权。
 *
 * packaged 恒不设置该 env(index.ts 启动时对 packaged / isolated-sandbox 显式
 * delete 兜底,防 ambient env 污染),线上零影响。env 由解析后的 profileKind
 * 不是 isolated-sandbox 且 passive 落地,覆盖正式目录与非隔离 custom 共库。
 */
export function isPassiveSharedUserDataInstance(): boolean {
  return !app.isPackaged && process.env.XDT_PASSIVE_SHARED_USER_DATA === '1';
}

let delegatedAuthState: AuthState | null = null;
let authRefreshOverride: ((options?: { serverRejectedToken?: boolean }) => Promise<AuthState>) | null = null;
/**
 * In host client mode, the background cindy-host is the single writer that
 * owns token refresh and rotation. This override delegates refresh without
 * touching persisted credentials on disk.
 */
export function setAuthRefreshOverride(
  fn: ((options?: { serverRejectedToken?: boolean }) => Promise<AuthState>) | null,
): void {
  authRefreshOverride = fn;
  delegatedAuthState = null;
}

/**
 * Second line of defense in host client mode (docs/host/client-mode-account-switch.md S6 #2):
 * once the Host refresh override is installed, Electron main must never execute a local login
 * commit, session write, account-vault mutation, or durable owner commit.
 */
function assertNotClientModeLocalAuthWrite(operation: string): void {
  if (authRefreshOverride !== null) {
    throw new AuthApiError(
      'CLIENT_MODE_AUTH_DELEGATED',
      409,
      `Local auth write (${operation}) is disabled in host client mode`,
    );
  }
}

export function receiveHostAuthState(state: AuthState): void {
  if (!authRefreshOverride) throw new Error('Host auth state requires explicit client mode');
  const previousOwnerId =
    delegatedAuthState?.isAuthenticated && delegatedAuthState.user?.id
      ? delegatedAuthState.user.id
      : null;
  const nextOwnerId =
    state.isAuthenticated && state.user?.id
      ? state.user.id
      : null;
  const ownerChanged = previousOwnerId !== nextOwnerId;
  // Clear per-account main-process state whenever the Host switches owners or signs out (§8.6).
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
  }
  // The Host owns durable credentials and owner selection. This client only
  // commits its in-memory owner so local readers never fall back to a stale
  // account (and a remote logout clears that owner before notifying windows).
  if (state.isAuthenticated && state.user?.id) {
    commitVolatileAppSession('cloud', state.user.id);
  } else {
    commitVolatileAppSession('signed-out');
  }
  delegatedAuthState = state;
  notifyRenderer();
  if (ownerChanged) {
    notifyAuthListeners();
  }
}

/**
 * passive 实例「本进程已登出」的墓碑(进程内,不落盘)。
 *
 * passive 登出保留磁盘 token(那是 primary 的),于是登出后任何 initialize() ——
 * 副窗 mount、右侧栏子窗口、renderer reload —— 都会读到仍在的 token 把本进程
 * 冷启动登回去,还顺手轮换一次共享 token。有了墓碑,「只登出本进程」才是稳定的:
 * 直到用户在本进程显式登录或重启进程为止。
 */
let passiveLocalSignOut = false;

/**
 * DEVICE_MISMATCH 后本进程已确认配不上磁盘 token。token 留给真正的设备,
 * 但 initialize() 不能反复拿同一枚去撞 401。直到显式登录或进程重启为止。
 */
let foreignDeviceLocalSignOut = false;

// ── safeStorage helpers ─────────────────────────────────────────────────────

const SAFE_STORAGE_DIR = () => path.join(app.getPath('userData'), 'safe-storage');

// #871 可观测性:safeStorage 不可用 / 解密失败此前被静默折叠成 null,用户在系统
// 钥匙串弹窗点「拒绝」后的降级完全不可诊断。按「原因 × key」各记一次(readSafe 在
// 热路径上高频调用,不能每次都写;只按原因去重会掩盖「单个凭证损坏 vs 整个后端
// 不可用」的区分,review 反馈)。错误只记 code/name,不记 message——fs 错误的
// message 携带 userData 绝对路径,不该进保留 30 天的日志;密文/明文更不落。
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
  // Only consume a real credential operation after Electron is ready. Filesystem
  // contention and an individual bad ciphertext do not require a process restart.
  if (app.isReady()) credentialEncryptionUnavailable = !available || credentialBackendProbeFailed;
  if (!available && !credentialEncryptionFailureLogged) {
    credentialEncryptionFailureLogged = true;
    let screenState = 'unknown';
    try {
      if (app.isReady()) screenState = powerMonitor.getSystemIdleState(1);
    } catch {
      // Diagnostics must not change credential read behavior.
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

/**
 * In-memory round-trip check invoked only on explicit user login actions (never
 * on startup). On macOS, `safeStorage.isEncryptionAvailable()` can stay true
 * even after OSCrypt fails to read the Keychain; this probe catches that before
 * requesting codes or committing a login, and surfaces the failure to single-shot
 * process recovery without deleting saved credentials.
 */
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

/** Main-process recovery signal; never expose credentials or probe the keychain. */
export function needsCredentialProcessRecovery(): boolean {
  return (
    credentialEncryptionUnavailable &&
    accessToken === null &&
    getActiveAppSession().mode === 'signed-out' &&
    !isPassiveSharedUserDataInstance()
  );
}

/** Prevent automatic process recovery from racing an explicit login action. */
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
  let content: string;
  try {
    if (!fs.existsSync(filepath)) return null;
    content = fs.readFileSync(filepath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    logSafeStorageIssueOnce('read io failed', key, err, { stage: 'io' });
    return null;
  }
  try {
    const decrypted = safeStorage.decryptString(Buffer.from(content, 'base64'));
    noteCredentialBackendOperational();
    return decrypted;
  } catch (err) {
    logSafeStorageIssueOnce('decrypt failed', key, err, { stage: 'decrypt' });
    return null;
  }
}

// Startup recovery must preserve existing records, including atomic backups and
// logout tombstones. Only definite absence permits the fresh-profile login UI;
// checking filenames does not probe the encryption backend or decrypt anything.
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

/**
 * 区分「凭证文件确实不存在」与「暂时读不出来」。
 *
 * `readSafe` 把三种情况都折叠成 null:加密不可用、文件不存在、读取/解密抛错。
 * 只有「加密可用且文件确实不在」才能作为「凭证被外部实例清除」的判据;其余
 * (密钥链暂时不可用、瞬时 I/O、解密失败)必须按瞬时失败处理——否则一次
 * 密钥链抖动就会把仍持有有效会话的用户强制登出。
 *
 * 注意不能用 existsSync:它对 EPERM/EACCES 等访问错误同样返回 false,会把
 * 「没权限读」误判成「已被删除」。这里用 accessSync 并只认 ENOENT(文件或
 * 父目录确定不存在)为真缺席,其它错误一律按瞬时故障。
 */
function isPersistedSecretAbsent(key: string): boolean {
  try {
    if (!isCredentialEncryptionAvailable()) return false;
    fs.accessSync(path.join(SAFE_STORAGE_DIR(), `${key}.enc`), fs.constants.F_OK);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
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
    const dir = SAFE_STORAGE_DIR();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${key}.enc`), encoded, 'utf-8');
    return true;
  } catch (err) {
    logSafeStorageIssueOnce('persist failed', key, err, { stage: 'io' });
    return false;
  }
}

/**
 * The aggregate account vault needs atomic replacement because one partial
 * write would otherwise discard every saved resource and Passport session.
 * During the Windows backup-swap fallback, readers use the old backup rather
 * than trying to restore it while the writer still owns the vault lock.
 */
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

function readAtomicSafe(key: string): string | null {
  const result = readAtomicSafeDetailed(key);
  return result.status === 'ok' ? result.value : null;
}

/**
 * Keep an unreadable encrypted record available for an explicit replacement
 * to roll back to. The payload is still ciphertext; it is never parsed or
 * exposed to the renderer.
 */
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

/** File presence only. Encryption availability must not turn a missing file into an existing one. */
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
    atomicWriteFileSync(path.join(SAFE_STORAGE_DIR(), `${key}.enc`), encoded, {
      preserveExistingBackup,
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
    // Remove the backup first so deleting the main file cannot resurrect an
    // older vault on the next atomic write.
    for (const candidate of [`${filepath}.bak`, filepath]) {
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
  try {
    fs.unlinkSync(path.join(SAFE_STORAGE_DIR(), `${key}.enc`));
  } catch {
    // ENOENT is fine
  }
}

/**
 * Delete the previous owner's account-deletion receipt as the final fallible
 * step of an account transition. The encrypted bytes are restored if the
 * synchronous owner publication throws, while an unlink failure prevents the
 * new owner from being published at all.
 */
function commitWithClearedAccountDeletionReceipt(commit: () => void): void {
  assertNotClientModeLocalAuthWrite('commitWithClearedAccountDeletionReceipt');
  if (isPassiveSharedUserDataInstance()) return commit();
  const filepath = path.join(SAFE_STORAGE_DIR(), `${ACCOUNT_DELETION_RECEIPT_KEY}.enc`);
  let previousEncrypted: string | null;
  try {
    previousEncrypted = fs.readFileSync(filepath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      previousEncrypted = null;
    } else {
      logSafeStorageIssueOnce(
        'account transition receipt snapshot failed',
        ACCOUNT_DELETION_RECEIPT_KEY,
        error,
      );
      throw new AuthApiError(
        'CREDENTIAL_STORE_UNAVAILABLE',
        503,
        'Could not read the previous account deletion receipt',
      );
    }
  }
  try {
    fs.unlinkSync(filepath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logSafeStorageIssueOnce(
        'account transition receipt delete failed',
        ACCOUNT_DELETION_RECEIPT_KEY,
        error,
      );
      throw new AuthApiError(
        'CREDENTIAL_STORE_UNAVAILABLE',
        503,
        'Could not clear the previous account deletion receipt',
      );
    }
  }
  try {
    return commit();
  } catch (error) {
    if (previousEncrypted !== null) {
      try {
        atomicWriteFileSync(filepath, previousEncrypted);
      } catch (restoreError) {
        logSafeStorageIssueOnce(
          'account transition receipt restore failed',
          ACCOUNT_DELETION_RECEIPT_KEY,
          restoreError,
        );
        throw new AuthApiError(
          'CREDENTIAL_STORE_UNAVAILABLE',
          503,
          'Could not restore the previous account deletion receipt',
        );
      }
    }
    throw error;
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

function readAuthAccountLogoutTombstones(options: { recoverInvalid?: boolean } = {}): string[] {
  const raw = readAtomicSafe(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
  if (raw === null) {
    if (isAtomicPersistedSecretAbsent(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY)) return [];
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

function writeAuthAccountLogoutTombstones(vault: AuthAccountVault): boolean {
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
    allowUndecryptableReplacement?: boolean;
    allowUnreadableLogoutTombstones?: boolean;
  } = {},
): AuthAccountVault {
  let persistedLogoutKeys: string[];
  try {
    persistedLogoutKeys = readAuthAccountLogoutTombstones({
      recoverInvalid: options.recoverInvalid,
    });
  } catch (error) {
    if (options.allowUnreadableLogoutTombstones) {
      // An explicit logout may replace the damaged tombstone record, but must
      // retain every still-readable account in the aggregate vault.
      persistedLogoutKeys = [];
    } else if (options.allowUnreadable) {
      return emptyAuthAccountVault();
    } else {
      throw error;
    }
  }
  const read = options.previousRead;
  const raw = read ? (read.status === 'ok' ? read.value : null) : readAtomicSafe(AUTH_ACCOUNT_VAULT_KEY);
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
    // Never infer an explicit restore from an active Resource projection: a
    // crash between the tombstone write and aggregate replacement can leave
    // that projection stale. Only an explicit login transaction may clear a
    // logout tombstone.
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
  options: { replaceUnreadableLogoutTombstones?: boolean; preserveExistingBackup?: boolean } = {},
): boolean {
  assertNotClientModeLocalAuthWrite('writeAuthAccountVault');
  const previousLogoutRaw = readAtomicSafe(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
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
  // Persist the tombstone before the legacy-compatible aggregate. If the
  // process stops between these writes, a new client fails closed instead of
  // briefly re-enumerating an account that was explicitly logged out.
  if (!writeAuthAccountLogoutTombstones(vault)) return false;
  // Keep the aggregate payload at the legacy version so an older client can
  // still recover an explicit login without discarding the other saved
  // accounts. New clients continue to read the optional logout tombstones,
  // while logout removes the signed-out membership from the stored Passport
  // projection so older clients cannot enumerate it from local data.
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
  options: { replaceUnreadableLogoutTombstones?: boolean; preserveExistingBackup?: boolean } = {},
): void {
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

/**
 * Every saved-account read/modify/write goes through one shared-userData lock.
 * Resource refresh is intentionally allowed in passive instances, so an
 * in-process queue alone cannot prevent it from overwriting a primary
 * instance's concurrently added account or rotated Passport.
 */
async function transactAuthAccountVault<T>(
  operation: (vault: AuthAccountVault) => T | Promise<T>,
  afterPersist: (result: T) => void | Promise<void> = () => undefined,
  options: {
    recoverInvalidForExplicitLogin?: boolean;
    allowUnreadableLogoutTombstones?: boolean;
    replaceUnreadableLogoutTombstones?: boolean;
    waitWhileBusyAfterRotation?: boolean;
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
        const previousVaultRead = readAtomicSafeDetailed(AUTH_ACCOUNT_VAULT_KEY, options.recoverInvalidForExplicitLogin);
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
        const previousLogoutRaw = readAtomicSafe(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
        const previousLogoutWasAbsent =
          previousLogoutRaw === null &&
          isAtomicPersistedSecretAbsent(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
        const previousLogoutUnreadable = previousLogoutRaw === null && !previousLogoutWasAbsent;
        const previousLogoutCiphertext = previousLogoutUnreadable
          ? readAtomicSafeCiphertext(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY)
          : null;
        const vault = readAuthAccountVault({
          previousRead: previousVaultRead,
          recoverInvalid: options.recoverInvalidForExplicitLogin,
          allowUndecryptableReplacement: undecryptableVaultRecovery?.recover === true,
          allowUnreadableLogoutTombstones: options.allowUnreadableLogoutTombstones,
        });
        const result = await operation(vault);
        writeAuthAccountVaultOrThrow(vault, {
          preserveExistingBackup:
            previousVaultRead.status === 'ok' && previousVaultRead.recoveredFromBackup === true,
          replaceUnreadableLogoutTombstones:
            options.replaceUnreadableLogoutTombstones || options.recoverInvalidForExplicitLogin,
        });
        try {
          // Keep the shared-userData lock through the active-session write,
          // runtime teardown and final owner commit. Cancellation or any local
          // boundary failure restores the complete pre-transition vault before
          // another process can observe or extend the partial account switch.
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
    // A refresh token has already rotated on the server, so a busy lock is not
    // a retryable failure: abandoning the replacement would strand that saved
    // account on the consumed generation. Keep yielding until the current
    // owner releases the lock; unavailable storage still fails immediately.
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
      // Explicit logout must remain available even if an old vault is
      // undecryptable. Replace it with a fresh fail-closed owner record rather
      // than reading or deleting it first.
      const vault = emptyAuthAccountVault();
      vault.activeAccountKey = null;
      vault.resources = {};
      vault.passports = {};
      vault.signedOutAt = Date.now();
      customize(vault);
      writeAuthAccountVaultOrThrow(vault, { replaceUnreadableLogoutTombstones: true });
      pendingPassportAccountRotations.clear();
      await afterPersist();
    },
  );
}

/**
 * Persist an explicit logout tombstone without replacing an aggregate vault
 * whose ciphertext cannot currently be decrypted. The opaque vault remains
 * available for a later retry or recovery, while the new client still fails
 * closed for the account being logged out.
 */
async function persistLogoutTombstoneOnly(accountKey: string): Promise<void> {
  assertNotClientModeLocalAuthWrite('persistLogoutTombstoneOnly');
  await withCrossProcessLock(
    authAccountVaultLockPath(),
    { label: 'auth-account-logout-tombstone', waitMs: 5_000 },
    async (status) => {
      if (!status.held) throw accountVaultLockError(status.reason);
      const existingKeys = readAuthAccountLogoutTombstones({ recoverInvalid: true });
      const vault = emptyAuthAccountVault();
      vault.loggedOutAccountKeys = [...new Set([...existingKeys, accountKey])];
      if (!writeAuthAccountLogoutTombstones(vault)) {
        throw new AuthApiError(
          'CREDENTIAL_STORE_UNAVAILABLE',
          503,
          'Could not persist saved account logout state',
        );
      }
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
    userDataPath,
    membership,
    fetchImpl: (input, init) => desktopAuthFetch(input, { ...init, credentials: 'omit' }),
  });
}

type ResourceSessionReplacementResult = 'stored' | 'stale' | 'missing';

/** Persist a rotated Resource token only while the request still owns its consumed generation. */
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

/** Remove only a Resource generation that this refresh run actually proved unusable. */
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
        // Legacy login responses may only be able to persist the compatibility
        // session. They are still an explicit login and must supersede a prior
        // signed-out marker so cold start can migrate the Resource later.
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
        // `transactAuthAccountVault` still owns the cross-process lock here.
        // Restore the compatibility session before the vault rollback can
        // finish and release that lock, so a passive peer cannot consume the
        // failed target account's token in the gap between the two restores.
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

/** Persist a rotated Passport only while the request still owns the token it consumed. */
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

/** Delete a rejected Passport only if no concurrent refresh has replaced it. */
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
// Keep only an unpersisted refresh-token rotation, never a cached account JWT.
// The next flight first retries its CAS write, then obtains a fresh account JWT.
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
      // This pair renewed a parked rotation after the saved token it lost to was
      // rejected. It replaces that dead token exactly as a rotation of it would.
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
        // This response did not finish recovery for the active owner. After
        // its CAS outcome, do not repeatedly chase the same compatibility copy.
        pending.completedTokens = [...new Set([...pending.completedTokens, requestedRefreshToken])];
      }
    }
    return commit;
  }).catch((error) => {
    log.warn('refresh credential save failed', { realm }, requestErrorMessage(error));
    throw error;
  });
}

/**
 * Account refresh tokens have no replay grace. Every consumer of one Passport
 * must share the same request until its rotated replacement is durable.
 */
async function refreshPassportSessionSingleFlight(
  client: CindyAuthClient,
  realm: AuthRegion,
  passportId: string,
): Promise<PassportAccountRefreshPair> {
  const key = passportVaultKey(realm, passportId);
  const existing = passportAccountRefreshFlights.get(key);
  if (existing) return existing;

  const flight = (async () => {
    const vault = readAuthAccountVault();
    // A removed or superseded Passport cannot be restored from memory. Prune
    // against a successful vault read; temporary unreadability must retain it.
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
      const pair = await client.refreshAccount(current.accountRefreshToken);
      const pending = {
        expectedAccountRefreshToken: current.accountRefreshToken,
        accountRefreshToken: pair.accountRefreshToken,
      };
      pendingPassportAccountRotations.set(key, pending);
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
      // A device mismatch only proves that this process is using a different
      // device identity. The encrypted Passport can still be valid for the
      // device that owns the shared vault, so it cannot authorize deletion.
      // A disabled membership likewise does not invalidate its Passport or
      // the saved credentials for sibling memberships.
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


/**
 * Refresh a saved Resource session across shared-userData app instances.
 *
 * The network request deliberately runs outside the vault lock. A losing
 * process catches up to a winner's disk generation after INVALID_REFRESH_TOKEN,
 * while success and cleanup both use compare-and-swap under that lock.
 */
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
  // A device mismatch says nothing about whether the shared on-disk token is
  // valid for its owning device, so it must never authorize credential deletion.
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
  return parseAuthSessionRecord(readSafe(AUTH_SESSION_KEY));
}

/**
 * Repair a missing compatibility projection from the aggregate vault. When
 * both exist but diverge, preserve both: a rollback build can rotate only the
 * compatibility session, while an interrupted new-build commit can leave the
 * vault newer. The refresh retry path asks the server which one is stale.
 */
async function reconcileDesktopActiveAuthSession(): Promise<
  ReturnType<typeof readPersistedAuthSession>
> {
  return withCrossProcessLock(
    authAccountVaultLockPath(),
    { label: 'auth-account-vault-reconcile', waitMs: 5_000 },
    async (status) => {
      if (!status.held) throw accountVaultLockError(status.reason);
      const vault = readAuthAccountVault();
      const session = readPersistedAuthSession();
      if (typeof vault.signedOutAt === 'number') {
        // Account logout persists this owner tombstone before removing the
        // compatibility projection. If the process stopped between those
        // writes, finish the projection cleanup without ever refreshing it.
        removeSafe(AUTH_SESSION_KEY);
        removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
        removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);
        removeSafe(LEGACY_REFRESH_TOKEN_KEY);
        return null;
      }
      const activeResource = vault.activeAccountKey
        ? vault.resources[vault.activeAccountKey]
        : undefined;
      if (!activeResource) return session;
      if (!session) {
        writePersistedAuthSessionOrThrow(activeResource.refreshToken, activeResource.realm);
        return {
          version: 1,
          realm: activeResource.realm,
          refreshToken: activeResource.refreshToken,
        };
      }
      // A rollback build can rotate only the compatibility session. When the
      // two durable projections disagree, preserve both as refresh candidates;
      // the server's definitive response decides which generation is stale.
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
  // v1 记录是唯一权威;legacy 只是给尚未升级的实例看的从属副本,写成功才镜像。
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

/**
 * 过渡期镜像:把轮换出的新 refresh token 同步回写 legacy 凭证文件。
 *
 * 服务端 refresh token 按 (user, device) 一对一存,共享 userData 的双开实例共用
 * 同一 deviceId——任一实例续期,另一实例手上那枚立刻作废。这本该由
 * replacement-retry 兜住(「磁盘上已有别人写的新 token」就追上去重试),但
 * `LEGACY_RESOURCE_REFRESH_TOKEN_KEY` → `AUTH_SESSION_KEY` 的格式迁移打断了这条
 * 兜底:新版轮换后只写 v1,旧版实例只会读 legacy,于是它读到的永远是自己那枚死
 * token,把可自愈的竞态判成确定性失效并强制重登。
 *
 * 2026-07-29 事故:packaged 0.1.20(legacy)与含 #748 的 dev(v1)共享 userData 双开,
 * dev 在 07:42 续期,packaged 07:46 的 refresh 拿 INVALID_REFRESH_TOKEN,两次
 * replacement recheck 读 legacy 都读到自己那枚旧 token,弹「登录已过期」。
 *
 * 只在 legacy 文件**已经存在**时镜像:它不在就说明没有旧版实例在消费它(或已被
 * 独占启动的新版清理),不要凭空复活一份凭证文件。
 *
 * 只镜像 realm === AUTH_REGION 的 session:legacy 格式是裸 token、不带 realm,旧版
 * 按自己的构建区解释。把对端区域的 token 写进去,旧版会拿它去请求本区 auth-server,
 * 比不镜像更糟。
 *
 * 「检查存在 → 写入」不是原子的(与 writeSafe / removeSafeIfUnchanged 同一限制,见
 * removeSafeIfUnchanged 的注释):另一个共享 userData 的实例可能刚好在这中间登出、或者
 * 再轮换一次。写完回头核对权威记录是否仍是本次写入的那一条:
 *   - 已被清掉(登出)→ 从属副本不能比权威记录活得更久;
 *   - 已前进到更新的一枚 → 本次镜像的那枚此刻已经失效,留着正是这个 PR 要消灭的
 *     「旧版只读 legacy → 拿到死 token → 被强制重登」。
 * 两种情况都按 compare-and-delete 撤回(只删自己刚写的那一枚)。
 *
 * 读不出权威记录但文件还在(密钥链抖动 / 瞬时 IO)时**不撤回**:那是不确定状态,而本模块
 * 对不确定一律不做破坏性动作(同 isPersistedSecretAbsent / removeSafeIfUnchanged)。
 */
function mirrorLegacyResourceRefreshToken(refreshToken: string, realm: AuthRegion): void {
  if (realm !== AUTH_REGION) return;
  if (isPersistedSecretAbsent(LEGACY_RESOURCE_REFRESH_TOKEN_KEY)) return;
  // 已经是同一枚就不写:省一次落盘,也不因无意义的 mtime 变化干扰 CAS 删除的身份校验。
  if (readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY) === refreshToken) return;
  if (!writeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, refreshToken)) {
    // 密钥链暂时不可用 / 权限 / 磁盘:v1 已经是最新的,但只读 legacy 的旧版实例这轮
    // 追不上,下次轮换会再镜像一次。如实记录,不要让它变成静默的半可用状态。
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
  // 读不出来(null 但文件在)→ 不确定,保留镜像。
  if (latestSession !== null && latestSession !== serializeAuthSessionRecord(realm, refreshToken)) {
    rollBackMirror('persisted auth session advanced past the mirrored token');
  }
}

/**
 * 确定性失效后清掉磁盘上所有「已确认死掉」的 refresh token —— account vault、
 * v1 兼容记录与 legacy 从属副本各清一次。
 *
 * `deadTokens` 是本轮被服务端拒过的全部 token(按首次尝试顺序)。必须逐一比对而不是只
 * 认最初那一枚:本轮一旦从另一个来源追赶过,磁盘上现存的就是清单里较晚的那一枚,只拿
 * 最初的 token 做 compare-and-delete 会一律 `changed`,把已确认失效的凭证留在盘上——
 * 只读 legacy 的旧版实例继续拿它撞 INVALID_REFRESH_TOKEN 被强制重登,本进程的读侧回退
 * 也会把它当成替换候选。
 *
 * compare-and-delete 语义不变:内容不在清单里就说明另一个实例刚写入了替换凭证,不属于
 * 本次清理范围,保留。
 *
 * 运行期 `clearAuth` 已经会删这两个文件(那是显式登出 / 会话过期的整体清理),所以这里
 * 只补冷启动确定性失效这一条路径;passive 实例的守卫在调用点。
 */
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
      // 磁盘会话不是本轮判定过的任何一枚(另一个实例写入了新 token 或 realm):不能删。
      log.warn(
        'cold-start refresh: definitive credential failure, but the persisted auth session changed meanwhile — keeping the replacement',
      );
      break;
    case 'failed':
      // 删除真的失败了:凭证仍在盘上,下次启动会再判一次。不能报成已清理。
      log.error(
        'cold-start refresh: definitive credential failure, but deleting the persisted auth session failed — it is still on disk',
      );
      break;
  }

  // legacy 从属副本只在与安装包区域一致时才由本进程镜像 / 解释。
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

/**
 * replacement-retry 的读侧对偶:交出磁盘上**全部**凭证来源的当前值,按优先级排列。
 *
 * 镜像只能解决「新版轮换 → 旧版追赶」;反向(旧版实例轮换后只写 legacy,本进程读 v1
 * 读到的仍是已作废的旧值)同样会误判确定性失效,所以读侧也必须认 legacy。v1 排前面:
 * 它带 realm、是本版本的权威记录;legacy 仅在与安装包区域一致时才可解释。
 *
 * 这里刻意**不**折叠成单个候选。选择要在 `runRefreshWithReplacementRetry` 里做——只有
 * 它知道本轮哪些 token 已经被服务端拒过。在这里先按优先级挑一枚,会让 v1 里那枚已失效
 * 的 token 挤掉 legacy 里真正有效的那枚,最终以确定性失效收场并连带删掉有效凭证。
 */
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
  const raw = readSafe(ACCOUNT_DELETION_RECEIPT_KEY);
  const record = parseAccountDeletionReceiptRecord(raw);
  if (record) return record;
  // Older builds stored the opaque receipt directly. Those receipts could only
  // have been issued by the build region, so preserve that deterministic
  // migration rule without trying another region.
  return raw && !raw.trimStart().startsWith('{')
    ? { version: 1 as const, realm: AUTH_REGION, receiptToken: raw }
    : null;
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

/**
 * 只在磁盘内容仍等于 `expected` 时删除(compare-and-delete)。
 *
 * 共享 userData 下,「判定这枚 token 已失效」与「执行删除」之间存在窗口:另一个
 * 实例可能刚好在这中间写入了有效的替换 token。无条件删就会把别人刚写的有效凭证
 * 删掉——正是本 PR 要防的失败模式。冷启动路径尤其危险:它带 transient 重试与
 * replacement recheck,从判定到删除可能隔了数秒。
 *
 * 读不出来(加密不可用 / IO 抖动 / 解密失败)时一律不删:宁可留一枚已失效的
 * token(下次 refresh 自然会再判一次),也不能误删有效凭证。
 *
 * 内容比对之外再校验一次文件身份(inode / mtime / size),把「读到的是旧值、删掉的
 * 却是刚写入的新文件」这段 TOCTOU 收紧到两次 stat 之间。
 *
 * **这不是真正原子的 compare-and-delete**:POSIX 没有按路径的 CAS unlink,而本模块
 * 的写入侧(writeSafe 直接 writeFileSync 覆盖)同样不原子。要彻底消除竞态,得把整个
 * safeStorage 层改成「临时文件 + rename 写入 + 跨进程锁」,那是独立重构,不在本次
 * 范围内。当前收益是把窗口从数秒级压到一次 syscall,且真正高频的那条路径
 * (passive)已经完全不删。
 */
type RemoveIfUnchangedResult =
  /** 确实删掉了(或删除时文件已不在,目标状态达成)。 */
  | 'deleted'
  /** 磁盘上的已经不是本次判定的那一枚,按约定不删。 */
  | 'changed'
  /** 删除真的失败了(权限 / IO):凭证还在盘上,调用方不得当成已清理。 */
  | 'failed';

function removeSafeIfUnchanged(key: string, expected: string): RemoveIfUnchangedResult {
  assertNotClientModeLocalAuthWrite('removeSafeIfUnchanged');
  const filepath = path.join(SAFE_STORAGE_DIR(), `${key}.enc`);
  // 三态:拿到身份 / 文件确定不在(ENOENT) / stat 本身失败。后两者必须分开——
  // 「已经不在」是目标状态达成,「读不到状态」是我们不敢动它。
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
  // 读内容期间文件被换掉(另一个实例写入了替换凭证)→ 那枚不在本次判定范围内。
  const after = identity();
  if (after.kind === 'absent') return 'deleted';
  if (after.kind === 'error') return 'failed';
  if (after.id !== before.id) return 'changed';
  try {
    // 不走 removeSafe():它吞掉所有 unlink 错误,会让调用方把「没删成」当成
    // 「已清理」并据此打日志。这里必须如实区分。
    fs.unlinkSync(filepath);
    return 'deleted';
  } catch (err) {
    // 这一瞬别人已经删掉了 → 目标状态达成,算成功。
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'deleted';
    // EPERM / EACCES / EBUSY 等:凭证仍在盘上。与读写路径同一 helper——只记
    // code/name,fs 错误的 message 携带 userData 绝对路径,不进长期日志。
    logSafeStorageIssueOnce('delete failed', key, err);
    return 'failed';
  }
}

// ── PKCE (Node.js native crypto) ────────────────────────────────────────────

function generatePKCE(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

// ── net.fetch helper ────────────────────────────────────────────────────────

/**
 * Per-request timeout for auth API calls (ms). Prevents net.fetch from hanging
 * indefinitely on black-hole / captive-portal networks. Pass `timeoutMs: 0` to
 * disable (required for token-rotating endpoints where aborting mid-flight can
 * cause permanent logout).
 */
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
      // Internal auth-server calls (profile/feature flags/refresh) do not pass
      // through serverApiClient, but share the same terminal auth contract.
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
  // refresh 是 token-rotating 端点,禁用 abort timeout——若服务端已轮换但
  // 客户端 abort,重试旧 token 会触发 INVALID_REFRESH_TOKEN。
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
    // membership 自助头像优先;未设置时保留既有展示值。
    avatar: mapped.avatar ?? existing.avatar,
    defaultModel: existing.defaultModel,
    defaultEffort: existing.defaultEffort,
    passportId: mapped.passportId || existing.passportId,
  };
}

/** Serialize a verified cloud owner commit with the shared Ghost projection. */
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
  // A same-owner projection repair tears down the owner-bound Ghost runtime but
  // keeps the same mode/owner, so commitActiveAppSession's same-owner early
  // return would NOT advance the owner generation — stale async work that
  // captured the pre-repair scope key would then pass the post-release guard.
  // Force a generation bump so the scope key changes across the teardown.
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
        // Same-owner Ghost repair (token refresh when the durable projection is
        // unstable) is not a logout. Broadcasting snapshotLoggedOutAuthState()
        // here bounced ProtectedRoute to /login every ~55 minutes.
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
        // Same-owner repair: advance the owner generation after the real commit
        // so activeOwnerScopeKey() changes and stale captured scopes are rejected.
        if (forceBumpGeneration) {
          const session = getActiveAppSession();
          commitActiveAppSession(session.mode, session.dataOwnerId ?? undefined, true, 'projection-repair');
        }
        return result;
      },
      onCommitFailure: ({ commitApplied: boundaryCommitApplied }) => {
        // The cloud session/token commit is already durable at this point. A
        // later projection-state publication failure must keep the first-owner
        // reservations so another account cannot inherit the same local data.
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

/**
 * Publish an account-free owner only after the same global Ghost projection
 * transition used by cloud login and account replacement has completed.
 *
 * The auth fields are cleared in the commit callback, after the durable
 * pending marker and teardown. If the transition cannot be persisted or the
 * sweep fails, the local session is still made account-free, but the durable
 * boundary remains non-stable so a later cloud owner cannot commit without a
 * fresh sweep.
 */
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
  /** 本次收敛是冷启动启动闸超时兜底;转发给 clearAuth 以便同步登记兜底代际。 */
  coldStartTimeoutRecovery?: boolean;
  /** Retain consumed-token evidence during local startup failure cleanup. */
  preserveResourceRefreshUncertainty?: boolean;
}): Promise<void> {
  assertNotClientModeLocalAuthWrite('withAccountFreeOwnerCommit');
  let authCleared = opts.authAlreadyCleared ?? false;
  let releaseBoundary: (() => void) | null = null;
  let heldOwnerChangeShell = false;
  // Same-owner account-free repair tears down the owner-bound Ghost runtime but
  // keeps the same mode/owner, so commitActiveAppSession's same-owner early
  // return would NOT advance the owner generation — stale async work that
  // captured the pre-repair scope key would then pass the post-release guard.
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
  try {
    await withGhostSkillProjectionOwnerCommit({
      previousOwnerId,
      nextOwnerId: opts.nextMode === 'local' ? LOCAL_DATA_OWNER_ID : null,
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
      prepareCommit: async () => {
        if (opts.validateBeforeCommit && !opts.validateBeforeCommit()) {
          throw new AuthApiError(
            'AUTH_FLOW_SUPERSEDED',
            409,
            'Account-free owner transition was superseded before commit',
          );
        }
      },
      commit: () => {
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
        // Same-owner account-free repair: advance the owner generation after the
        // real commit so activeOwnerScopeKey() changes and stale captured scopes
        // are rejected across the teardown.
        if (forceBumpGeneration) {
          commitActiveAppSession(opts.nextMode, undefined, true, 'projection-repair');
        }
      },
    });
  } catch (error) {
    // A terminal auth path must not leave an in-memory cloud owner active. The
    // durable state is intentionally left missing/pending so future cloud
    // publication remains fail-closed until another full transition succeeds.
    if (opts.clearOnFailure && (opts.shouldClearOnFailure?.() ?? true)) {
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
      // The durable app-session write may be the operation that failed. Keep
      // the process account-free without retrying that write on this path.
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
    // prepareTransition already published a pending projection. Even silent
    // cold-start recovery must settle it: renderer auth initialization keeps a
    // newer push over the IPC response, otherwise startup stays pending forever.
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
  /**
   * 本次收敛是冷启动启动闸超时兜底。必须由调用方显式声明并透传到 clearAuth:
   * 兜底代际要在推进代际的同一同步时刻登记,不能等本函数返回(PR #6273 review P1)。
   * 本地提交失败仅保留轮换证据,不把清理代际当作超时兜底接续。
   */
  opts: { coldStartTimeoutRecovery?: boolean; preserveResourceRefreshUncertainty?: boolean } = {},
): Promise<void> {
  const ownerId = mode === 'local' ? LOCAL_DATA_OWNER_ID : null;
  if (isGhostSkillProjectionBoundaryStableForOwner(ownerId)) {
    if (credentialStoreUnavailable) credentialStoreHealth.noteStartupFailure();
    if (getActiveAppSession().mode !== mode || getActiveAppSession().dataOwnerId !== ownerId) {
      if (isPassiveSharedUserDataInstance()) {
        commitVolatileAppSession(mode);
      } else {
        commitActiveAppSession(mode);
      }
    }
    requestStableOwnerPostCommit('owner-already-stable');
    return;
  }
  await withAccountFreeOwnerCommit({
    reason,
    nextMode: mode,
    credentialStoreUnavailable,
    notify: false,
    clearOnFailure: mode === 'signed-out',
    preservePersistedRefreshToken: true,
    coldStartTimeoutRecovery: opts.coldStartTimeoutRecovery,
    preserveResourceRefreshUncertainty: opts.preserveResourceRefreshUncertainty,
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
    // Older builds could durably assign only the native-provider namespace.
    // Preserve that first owner when introducing the profile marker: a
    // different currently persisted account may authenticate, but must not
    // reinterpret the still-shared local database as its own.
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
    // Keep this reservation provisional until the same cloud commit finalizes
    // both namespaces. Even when the profile marker was already durable, a
    // missing native marker must remain rollback-able if this auth transition
    // is superseded before commit.
    const nativeReservation = reserveLegacyNativeProviderAuthOwnerDetailed(authoritativeOwnerId);
    if (nativeReservation.status === 'failed') {
      throw new Error('native provider ownership reservation failed before cloud owner commit');
    }
    let nativeOwnerId = authoritativeOwnerId;
    if (nativeReservation.status === 'owned-by-other') {
      // Older installations can already have distinct, committed owners for
      // retained data and native credentials. Preserve both authorities; their
      // consumers enforce ownership independently. Only a readable, committed
      // native claim permits this path, never an uncertain/provisional claim.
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
    // Cloud commits already hold this cross-process owner lock from reservation
    // through finalize/rollback. Stable-owner repair must join the same lock so
    // it cannot settle one namespace while a concurrent login settles the other.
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
  // Saved identities are [realm, membershipId]. Same-id realm moves must fence old API work too.
  if (isPassiveSharedUserDataInstance()) {
    commitVolatileAppSession('cloud', ownerId, authRealmChanged);
  } else {
    commitActiveAppSession('cloud', ownerId, authRealmChanged);
  }
  // Publish the new generation in the same synchronous commit as the token
  // and endpoint switch, before any post-commit migration/projection await.
  // Same-id realm moves do not necessarily enter a Ghost owner boundary.
  if (authRealmChanged) notifyRenderer();
}

/**
 * Complete the one-way local → cloud native-provider ownership handoff after
 * the durable owner boundary is stable. The binding layer keeps this
 * fail-closed for other cloud owners and corrupted state.
 */
async function migrateLocalProviderBindingsAfterCloudCommit(ownerId: string): Promise<void> {
  if (isPassiveSharedUserDataInstance()) return;
  try {
    // Recover both namespaces, preserving independently committed legacy owners.
    // This gate only grants native migration to the native namespace's owner;
    // local database adoption still checks its own profile marker.
    if (!(await repairStableCloudOwnerDataReservations(ownerId))) return;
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
  await recoverAccountFreeOwnerAtStartup('signed-out', reason, credentialStoreUnavailable, opts);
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

/** Register the owner-scoped work that must settle after the durable boundary is stable. */
export function setStableOwnerPostCommitTask(task: StableOwnerPostCommitTask | null): void {
  stableOwnerPostCommitCoordinator.setTask(task);
}

// ── User-level API key sync ─────────────────────────────────────────────────
//
// 已移除。XD 网关 key / Mivo key 均为 **本地 only**(Electron safeStorage),
// 从不同步到服务器,因此登录 / 冷启动不再从服务器拉 key 写本地。新设备 / 新登录
// 需用户在本机重新填入 key。renderer 侧 useApiKey / useMivoApiKey 同为本地 only。

// ── System-browser OAuth / SSO ─────────────────────────────────────────────
//
// 两条回调链路,由端点清单的 authDesktopCallbackUrl 决定走哪条:
//  - 非空 → 托管回调(hosted):redirect_uri 指向 auth-server 自有域名下的固定
//    地址,服务端暂存授权码、客户端轮询取回。浏览器全程停在自有域名上,地址栏
//    与浏览历史里不再出现 127.0.0.1 和授权码,唤起 app 的系统弹框显示的也是域名。
//  - 空 → RFC 8252 loopback(现状):本机起随机端口 HTTP server 接回调。
//
// 清单字段同时充当灰度与回滚开关:服务端侧出问题时清空该字段即可回到 loopback,
// 客户端不必发版。两条链路共用同一套取消 / 超时预算与返回契约。

const BROWSER_AUTH_TIMEOUT_MS = 5 * 60_000;
const browserAuthorizationSlot = createAuthBrowserAuthorizationSlot();

// Dev-only loopback bridge seam(v6.13,PR3):可注入纯 helper 形态,slot 逻辑在
// authLoopbackCallback.ts(可单测),此处静态注入 app.isPackaged——packaged 构建
// register 拒绝、attach/notify 全 no-op,整条路径不可达。fixture 经 register
// 注入后只拿得到 ①进程内 error 触发入口 ②渲染完成的 HTML;state/授权码不经
// bridge 落盘(state 仅进程内内存传递)。
const authLoopbackDevBridgeSlot = createAuthLoopbackDevBridgeSlot(() => app.isPackaged);

/** 附录 A browser-callback bridge fixture 的唯一注入入口(dev-only)。 */
export function registerAuthLoopbackDevBridge(bridge: AuthLoopbackDevBridge): boolean {
  return authLoopbackDevBridgeSlot.register(bridge);
}

interface BrowserAuthorizationInput {
  kind: 'social' | 'sso';
  providerOrConnectionId: string;
  codeChallenge: string;
  state: string;
}

/** 可被 abort 提前唤醒的等待(轮询间隔用;取消后立即 resolve,不 reject)。 */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    // finish 幂等:abort 与 timeout 都可能触发它,重复 resolve 无副作用但仍显式挡掉。
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    // 注册后再查一次。当前 executor 全程同步、abort 插不进来,但这层防御让「将来有人
    // 在中间加了 await」不会静默退化成「取消要等满一个轮询间隔」。
    if (signal.aborted) finish();
  });
}

/**
 * 托管回调链路:打开系统浏览器后轮询 auth-server 取回授权码。
 *
 * 这里不起本地监听、也不渲染回调页——结果页由服务端在自有域名下托管。
 * redirect_uri 原样使用清单值(必须与服务端 allowlist 逐字符一致,不做拼接)。
 *
 * 注意本链路**不复用**调用方传进来的 `state`:那个值会进浏览器地址栏与导航历史,
 * 拿它当取回凭据就能被旁观者抢先消费(见 createDesktopPollCredentials 的说明)。
 * 这里另生成一对凭据,只把哈希后的 clientState 交给 authorize。
 */
async function openHostedBrowserAuthorization(
  client: CindyAuthClient,
  input: BrowserAuthorizationInput,
  redirectUri: string,
  signal: AbortSignal,
): Promise<{ code: string } | { error: string }> {
  if (signal.aborted) return { error: 'USER_CANCELLED' };

  const { clientState, pollSecret } = createDesktopPollCredentials();
  const authUrl = client.buildAuthorizeUrl({ ...input, state: clientState, redirectUri });

  // 整次尝试共用一个截止时间:唤起浏览器与随后的轮询都从这份预算里花,和 loopback
  // 分支「先起 timer 再 openExternal」的语义对齐。
  const deadline = Date.now() + BROWSER_AUTH_TIMEOUT_MS;

  // Opening the OS handler gets its own short budget; it is not the time the
  // user spends authorizing. Do not hide a stuck launch as USER_CANCELLED.
  const launched = await launchAuthBrowser(() => shell.openExternal(authUrl), signal);
  if (!launched.opened) return { error: launched.error };

  return runHostedCallbackPolling({
    poll: async () => {
      try {
        return await client.pollDesktopAuthorization(pollSecret, { signal });
      } catch (error) {
        // 单次失败不等于登录失败(轮询本身有连续失败预算),但静默会让线上登录
        // 问题无从排查。取消引发的中断不是故障,不记。错误对象只含固定文案与
        // 错误码,不含 state / 授权码。
        if (!signal.aborted) log.warn('hosted auth callback poll failed', error);
        throw error;
      }
    },
    sleep: (ms) => sleepUnlessAborted(ms, signal),
    now: () => Date.now(),
    signal,
    // 扣掉唤起浏览器已经花掉的时间,整次尝试仍只有一个五分钟预算。
    timeoutMs: Math.max(0, deadline - Date.now()),
  });
}

/** 按端点清单分流到托管回调或 loopback(语义见本节顶部注释)。 */
async function openSystemBrowserAuthorization(
  client: CindyAuthClient,
  loginRealm: AuthRegion,
  input: BrowserAuthorizationInput,
  signal: AbortSignal,
): Promise<{ code: string } | { error: string }> {
  const hostedCallbackUrl = getClientEndpointForRealm(loginRealm, 'authDesktopCallbackUrl');
  return hostedCallbackUrl
    ? openHostedBrowserAuthorization(client, input, hostedCallbackUrl, signal)
    : openLoopbackBrowserAuthorization(client, input, signal);
}

async function openLoopbackBrowserAuthorization(
  client: CindyAuthClient,
  input: BrowserAuthorizationInput,
  signal: AbortSignal,
): Promise<{ code: string } | { error: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const launchCancellation = new AbortController();
    // 回调页语言跟随 app 当前 UI 语言(main 迷你 i18n 复用 renderer 五语文案,
    // {{appName}} 由 t() 注入品牌名);成功 / 失败分别渲染,失败附原始错误码。
    // 抽成局部渲染器供真实 HTTP 回调与 dev bridge 触发路径共用(同一 HTML)。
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
        // The success page is self-closing when the browser permits it, so it
        // only needs the return CTA on error pages where the user must retry.
        action: isError
          ? {
              href: buildFocusDeepLink('desktop-login'),
              label: t('login.browserCallback.returnButton'),
            }
          : undefined,
      });
    };
    const server = createServer((req, res) => {
      if (settled || !req.url) {
        res.writeHead(404).end();
        return;
      }
      const result = parseAuthLoopbackCallback(req.url, input.state);
      if (!result) {
        res.writeHead(404).end();
        return;
      }
      const html = renderCallbackPage(result);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      authLoopbackDevBridgeSlot.notifyHtml(html);
      finish(result);
    });

    const finish = (result: { code: string } | { error: string }) => {
      if (settled) return;
      settled = true;
      launchCancellation.abort();
      signal.removeEventListener('abort', cancel);
      if (timeout !== null) clearTimeout(timeout);
      if (server.listening) {
        // The browser may keep the callback connection alive briefly after
        // rendering "return to Cindy". Closing belongs to cleanup; do not hold
        // authorization-code exchange or cancellation behind its callback.
        server.close();
      }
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
      // dev bridge 挂接(packaged no-op):fixture 触发与真实回调走同一渲染/finish。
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

// ── Refresh scheduling ──────────────────────────────────────────────────────

function scheduleRefresh(token: string): void {
  refreshBackoff.clear();
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  if (getInstanceConfig()) {
    refreshTimer = setTimeout(() => { void refresh(); }, instanceRefreshDelay(token));
    return;
  }
  // 续期节奏对 passive 实例不设闸门。本 PR 的契约是「passive 不写/不删共享的
  // auth 持久状态」;「谁负责续期」是正交问题,不在这里解决。让 passive 停止续期
  // 会让它的 access token 过期后再无替换途径(primary 的续期只更新磁盘 token,
  // 不更新本进程内存态),而 updateServerProfile 等直接走 apiFetch 的路径没有
  // 401 refresh/retry,会一直失败到进程重启——resume 也救不了,系统不休眠就不触发。
  // 轮换本身不会踢人:2026-07-27 两个实例每 55 分钟互刷一次,primary 每次都靠
  // replacement-retry 恢复,一次没掉线;把 primary 踢下线的是删除凭证。
  try {
    const delay = accessTokenRefreshDelayMs(token, Date.now());
    if (delay <= 0) {
      refresh();
    } else {
      refreshTimer = setTimeout(() => refresh(), delay);
    }
  } catch {
    // Invalid JWT format — skip scheduling
  }
}

/**
 * 运行时 refresh 瞬时失败后的补救重排。
 *
 * 正常路径的 refreshTimer 在触发时即消耗;若这次 refresh 因网络抖动 / 429 / 5xx 失败,
 * 不重排的话就再没有下一次尝试,access token 会在几分钟后静默过期(下一次自愈要等
 * 系统 resume 或冷启动)。失败采用带随机抖动的指数退避,避免全体客户端集中重试;
 * 确定性凭据失效不走这里(直接 clearAuth + 弹重登)。
 */
const REFRESH_TOKEN_REPLACEMENT_RETRY_LIMIT = 2;
const COLD_START_REFRESH_TOKEN_REPLACEMENT_RECHECK_DELAYS_MS = [100, 250] as const;
const RUNTIME_REFRESH_TOKEN_REPLACEMENT_RECHECK_DELAYS_MS = [250, 1000] as const;
const REPLACEMENT_INTEGRATION_RELOAD_RETRY_DELAYS_MS = [250, 1000, 3000] as const;

// 运行时 replacement refresh 成功后,会先持久化新 refresh token 再做 /me 身份核对。
// 如果 /me 或账号切换 teardown 瞬时失败,下一轮 refresh 读到的 token 已不再表现为
// replacementRetries > 0;用这个进程内标记强制下一轮继续 /me,避免 accessToken 切到 B
// 但 currentUser/renderer 仍停在 A。
let persistedRefreshTokenNeedsIdentityCheck = false;
// 当前进程最后一次接受/写入的 refresh token。运行时 refresh 开始前如果磁盘 token
// 已经被另一个共享 userData 实例换掉,即使本轮没有走 replacement-retry,也必须 /me
// 核对身份,避免 currentUser 仍是 A 但 accessToken 已切到 B。
let lastAcceptedRefreshToken: string | null = null;
let replacementIntegrationReloadTimers: ReturnType<typeof setTimeout>[] = [];

/**
 * 冷启动 auth 流程最多阻塞 splash 的时长。refresh 是 token-rotating 端点,禁止
 * per-request abort(见 requestAuthRefresh),黑洞 / captive-portal 网络下请求会
 * 无限挂起——没有这道闸,initialize() 永不 resolve,splash 永不淡出。超时后先以
 * 未登录返回解锁 UI,流程继续后台跑:迟到成功会正常广播登录态,renderer 的
 * GuestRoute 自动把用户从登录页带回主界面。网络失败后的分钟级持续重试不阻塞 splash。
 */
const COLD_START_AUTH_GATE_TIMEOUT_MS = 20_000;

/**
 * auth 状态代际计数:login / clearAuth(logout、会话过期、账号切换)
 * 每次改写全局登录态时 +1。冷启动流程在开跑时快照代际,超时转后台后的每个状态
 * 写入点都先核对代际——用户在流程挂起期间手动登录 / 登出过,则迟到结果整体丢弃,
 * 绝不覆盖更新的登录态或删除新写入的 refresh token。
 */
let authStateEpoch = 0;

/**
 * 启动闸超时兜底(`cold-start-timeout-recovery`)自己造成的代际推进:从 `from`
 * 推到 `to`,在 clearAuth 推进代际的**同一同步时刻**记录。
 *
 * 记成一对(而不是只记新代际)才能把豁免绑定到「这次兜底」:冷启动流程只在自己
 * 当前代际等于 `from` 且现值为 `to` 时被豁免。若用户在该兜底之前已经显式登录过,
 * 兜底的 `from` 就不等于流程起始代际,旧流程仍被正常作废(不会反过来覆盖新登录)。
 * 见 authStartupGate 的 ColdStartAuthFallbackRegistry。
 */
const coldStartTimeoutFallbacks = new ColdStartAuthFallbackRegistry();

/**
 * 登录态落地后异步同步灰度标记，不阻塞 renderer 进入主界面。
 *
 * expectedAuthEpoch + expectedUserId 防止慢响应在登出或换账号之后覆盖新身份；
 * 请求失败/响应非法则保留旧值，遵守 feature-flags 服务端契约。
 */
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
    persistFlag: canaryFlagStore.sync,
  })
    .then((outcome) => {
      scheduleNonXdOrgBetaDefault({
        expectedAuthEpoch: input.expectedAuthEpoch,
        expectedUserId: input.expectedUserId,
        defaultEnableBeta: outcome.defaultEnableBeta,
      });
      if (outcome.kind === 'synced') {
        log.info('canary feature flag synced: isCanary=%s', outcome.isCanary);
        // feature-flags 在登录态落地后异步返回；立即推送新快照，让 renderer
        // 的 Canary 装饰不必等到下一次 refresh / 重启才更新。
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
      // persistFlag currently absorbs filesystem errors, but keep this boundary
      // non-fatal if that implementation changes later.
      log.error('canary feature flag sync threw unexpectedly', err);
    });
}

/**
 * 登录态落地后为 xd 组织补一次设备级 beta 默认值,不阻塞进主界面。
 *
 * expectedAuthEpoch + expectedUserId 防止探测完成时已经登出 / 换号。
 * 用户手动关过(isCustomized)后不再打开;probe 失败也不写盘,下次登录再试。
 */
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

/** feature-flags 返回后，仅为非 xd 组织补一次设备级 beta 默认值。 */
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

/**
 * 冷启动流程的进程内去重:主窗超时转后台之后,副窗 / 右侧栏窗口 mount 再调
 * initialize() 时复用同一个 in-flight promise(各自套各自的超时),避免两条流程
 * 并发轮换同一枚 refresh token 互相打成 INVALID_REFRESH_TOKEN。
 */
let coldStartAuthInFlight: Promise<AuthState> | null = null;
// A newly mounted window must not restart recovery after the user took over.
let coldStartRecoveryStopped = false;
// The saved credential owns the deadline, not the login page/recovery invocation.
// Returning to the page must keep both Retry-After and its random spread.
type ColdStartRetryState = {
  refreshToken: string;
  realm: AuthRegion;
  backoff: AuthRefreshBackoff;
  failure?: AuthRefreshResult;
};
let coldStartRetryState: ColdStartRetryState | null = null;

// Wakes only the delay between attempts, never aborts a rotating refresh request.
let coldStartRetryWait: ((cancel?: boolean) => void) | null = null;

function waitForColdStartRetry(retry: ColdStartRetryState): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const finish = () => {
      clearTimeout(timer);
      if (coldStartRetryWait === wake) coldStartRetryWait = null;
      resolve();
    };
    const wake = (cancel = false) => {
      if (cancel || retry.backoff.remaining(0) === 0) finish();
    };
    const tick = () => {
      const remaining = retry.backoff.remaining(0);
      if (remaining <= 0) finish();
      else {
        timer = setTimeout(tick, Math.min(remaining, 2_147_483_647));
        timer.unref?.();
      }
    };
    coldStartRetryWait = wake;
    tick();
  });
}

function stopColdStartRecovery(): void {
  coldStartRecoveryStopped = true;
  // Pause publication/retries without poisoning an in-flight rotation. A reset
  // can resume that same request; actual login/logout still advance auth epochs.
  coldStartRetryWait?.(true);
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
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  // A long server deadline must not overflow Node's timer into an immediate
  // retry; re-arm it in bounded chunks without extending the original wait.
  const retry = () => {
    if (authStateEpoch !== epoch) return;
    const remaining = refreshBackoff.runtimeRemaining(epoch);
    if (remaining > 0) refreshTimer = setTimeout(retry, Math.min(remaining, 2_147_483_647));
    else {
      refreshTimer = null;
      void refresh();
    }
  };
  refreshTimer = setTimeout(retry, Math.min(delay, 2_147_483_647));
}

function clearReplacementIntegrationReloadTimers(): void {
  for (const timer of replacementIntegrationReloadTimers) {
    clearTimeout(timer);
  }
  replacementIntegrationReloadTimers = [];
}

// At most one admitted active Resource generation per realm; no credential is persisted here.
// A successful response may also fail to save locally, so retain its consumed generation
// until a later request advances it. Logout/switch admission is always rechecked in the vault.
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
/**
 * A successful rotation that could not be saved because the saved token for the same
 * active account changed while the request was in flight (another refresh consumed the
 * same generation). Kept in memory only. The server's grace replay makes exactly one of
 * the two replacements live; this one is tried only after the saved competitor has been
 * rejected with INVALID_REFRESH_TOKEN, so a lost race no longer clears a live login.
 */
const unsavedSameAccountRotations = new Map<AuthRegion, {
  accountKey: string;
  refreshToken: string;
  /** The saved token this rotation lost to, once the server rejected it. Kept across rounds. */
  rejectedSavedToken?: string;
}>();

/** Recover only the still-active, same-account Resource using its saved Passport. */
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
  // Only the explicit vault-owned cold-start path may repair a missing or
  // stale compatibility projection. Runtime refresh still requires both.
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
      // Cancellation is not evidence that the Resource is irrecoverable.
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
  // Preserve a minted result even after a switch: the caller commits under the vault
  // lock using the rejected generation, without reactivating a switched/logout owner.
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
      // This generation was already rejected. Re-enter replacement discovery
      // without another network request, then resume Passport if none is newer.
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
          // Replacement retry discovered the authoritative owner. Carry it
          // through transient attempts instead of returning to a stale projection.
          expectedActiveVaultAccountKey = key;
        }
      }
      const result = await requestAuthRefresh(refreshToken, opts.realm);
      const code = getRefreshErrorCode(result);
      const terminal = isDefinitiveRefreshFailure(result) || isForeignDeviceRefreshFailure(result);
      if (code === 'INVALID_REFRESH_TOKEN') {
        invalidRefreshTokens.add(refreshToken);
        opts.rejectedRefreshTokens?.add(refreshToken);
        const parked = unsavedSameAccountRotations.get(opts.realm);
        if (parked?.refreshToken === refreshToken) {
          unsavedSameAccountRotations.delete(opts.realm);
        } else if (parked && vault.resources[parked.accountKey]?.refreshToken === refreshToken) {
          // Remember the rejection beyond this run: a transient failure of the parked
          // rotation's own request must not make a later success forget it.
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
          // A newer terminal response supersedes the old uncertainty/INVALID
          // fact even if this caller later discards it after a projection change.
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
      // Keep every source: a rollback build may rotate only its compatibility
      // record. Reject known stale generations, not the source that held them.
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

  // Candidate errors do not describe the admitted active owner. Recover only
  // its own uncertain generation that actually received INVALID in this flow.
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

// ── Renderer notification ───────────────────────────────────────────────────

/**
 * 广播到所有未销毁的 BrowserWindow。
 *
 * 不能用 `BrowserWindow.getAllWindows()[0]` —— voice-input overlay
 * (`voice-input/global.ts:prewarmGlobalVoiceInputOverlay`) 启动期就 prewarm
 * 出一个 hidden + skipTaskbar + focusable:false 的 BrowserWindow,[0] 经常
 * 是它。这条踩坑在 `bootstrap-electron.ts:557-559` 已经为 `focusMainWindow`
 * 显式记录过;这里曾经用 [0] 发 'auth:state-change',结果是登出后真正的
 * 主窗 renderer 永远收不到 state-change,`isAuthenticated` 留在 true,
 * ProtectedRoute 不跳 /login —— 表现就是"settings 里点退出后界面没反应"。
 *
 * 项目内 IM / spend / maker / mcp-integrations 等广播器都是 forEach 全部
 * 窗口,本函数沿用同样语义;overlay 等无 listener 的窗口会忽略该事件,无副作用。
 */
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

/**
 * 当前登录态快照(所有状态出口共用)。
 *
 * `currentUser` 即服务端真值的合并展示态(auth-server membership 为主、
 * product /me 增强字段与头像回落)。2026-07 自助资料上线后,名字/头像
 * 修改直接写 auth-server(updateServerProfile),本地覆写层已退役。
 */
function snapshotAuthState(): AuthState {
  if (delegatedAuthState) return delegatedAuthState;
  const appSession = getActiveAppSession();
  const isCloudAuthenticated =
    appSession.mode === 'cloud' && accessToken !== null && currentUser !== null;
  return {
    // orgSlug 在出口处统一从当前 access token 解码注入(token 与 currentUser
    // 总是成对更新,快照读取时两者一致)。这里显式投影公开字段,避免 main-only
    // membershipDisplayName 意外透传到 renderer。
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
    // IPC pending is not a logout. Real owner change / logout still holds the
    // shell closed so a late notifyRenderer() cannot remount the outgoing owner.
    canEnterApp: appSession.mode !== 'signed-out' && !isOwnerChangeShellPending(),
    isAuthenticated: isCloudAuthenticated,
    isCanary: currentUser !== null && canaryFlagStore.read(),
    deviceId,
    hasAccountDeletionReceipt: readPersistedAccountDeletionReceipt() !== null,
    accountDeletionRestored: accountDeletionRestoredNoticePending,
    credentialStoreUnavailable: credentialStoreHealth.unavailable,
  };
}

/** Logged-out projection used by stale/timeout paths that must not expose newer auth state. */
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
    hasAccountDeletionReceipt: readPersistedAccountDeletionReceipt() !== null,
    accountDeletionRestored: false,
    // Startup recovery errors are returned by getLoginState; this projection
    // also serves stale/timeout paths and must not expose another owner's health.
    credentialStoreUnavailable: false,
  };
}

function notifyRenderer(): void {
  broadcastToRenderers('auth:state-change', snapshotAuthState());
}

function notifyRendererAuthBoundaryPending(): void {
  broadcastToRenderers('auth:state-change', snapshotLoggedOutAuthState(true));
}

/**
 * Preserve the dedicated forced-logout UX while leaving copy localization to
 * the renderer. Never expose auth-server messages or internal reason codes —
 * `reason` is a client-side classification enum (SessionExpiredReason), not a
 * server string, so the renderer can pick a localized "signed out elsewhere /
 * expired / account unavailable" copy without leaking internals.
 */
function notifySessionExpired(reason: SessionExpiredReason = 'unknown'): void {
  broadcastToRenderers('auth:session-expired', { message: '', reason });
}

// ── In-process auth state subscription ─────────────────────────────────────
//
// In addition to renderer broadcast (auth:state-change), main-process modules
// can subscribe to auth state transitions here. Used by main/im to
// disconnect the IM channel on logout and re-init / re-sync whitelist on
// login. Listeners are called synchronously after `currentUser` is updated;
// they MUST NOT throw.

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

// Token rotation does not imply an identity change. Connections rejected with 401
// need this synchronous signal even when the retry was started by our timer.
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

// ── Auth state management ───────────────────────────────────────────────────

async function clearPerAccountIntegrations(): Promise<void> {
  // 登录账号级集成清单当前为空(2026-07-17 起):
  // - 飞书 token 链随 refresh-feishu 退役——xd-feishu 意识改走 OAuth broker,
  //   凭证是机器级意识保险库,登出不清(与 Atlassian / Slack / Google 同语义);
  // - Jira/Confluence 清理已随 lizi_jira 退役(2026-07-14);
  // - Slack 官方 MCP 清理已随 slack-official 退役(2026-07-15)。
  // 骨架保留:未来出现真正跟登录账号绑定的集成时在此登记,refresh() 的
  // 账号切换 teardown 守卫链依赖本函数的调用位。
}

function clearPerAccountIntegrationsInBackground(): void {
  void clearPerAccountIntegrations().catch((err) => {
    log.error('clear per-account integrations failed', err);
  });
}

/** Clear renderer-safe login progress and all main-only login tickets. */
function resetLoginFlowState(): void {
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
  if (loginFlowEpoch === expectedEpoch) return;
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
  // 登录账号级集成清单当前为空(见 clearPerAccountIntegrations 顶注)。
  // 骨架与重试调度保留:替换式刷新的账号切换路径依赖本函数的调用位与
  // 'after-integration-reload' 守卫点。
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
    /** Preserve the reason a saved login could not be restored through owner cleanup. */
    credentialStoreUnavailable?: boolean;
    /**
     * 为 true 时不删除磁盘上的 refresh token 文件。仅用于「凭证已确认缺席」的
     * 过期路径(credential-lost):此刻磁盘上没有属于本进程的 token 可清,而共享
     * userData 的另一个实例可能刚好在登出→重登间隙写入了新 token——无条件
     * removeSafe 会把别人的新 token 删掉,把对方也踢成半死。
     */
    preservePersistedRefreshToken?: boolean;
    /**
     * Clear auth fields immediately, but defer publishing the signed-out
     * owner until the enclosing teardown completes. Owner-bound consumers are
     * blocked while the boundary is pending so they cannot enter a temporary
     * namespace during teardown.
     */
    deferSessionCommit?: boolean;
    /**
     * 本次清理是冷启动启动闸超时的兜底(不是用户动作)。为 true 时在**推进代际的
     * 同一同步时刻**记下该代际,让触发兜底的冷启动流程即使在本函数外层还没返回、
     * 锁还没释放时也能认出「这一代是我自己的兜底」而不是用户改过登录态。
     * 见 authStartupGate 的 ColdStartAuthFallbackRegistry。
     */
    coldStartTimeoutRecovery?: boolean;
    /** Local startup cleanup must retain evidence of a possibly consumed token. */
    preserveResourceRefreshUncertainty?: boolean;
  } = {},
): void {
  const notify = opts.notify ?? true;
  const epochBeforeClear = authStateEpoch;
  authStateEpoch += 1; // 迟到的冷启动流程从此作废(见 authStateEpoch 注释)
  // 必须与上一行同步记录:兜底流程外层还有 await commit / 释放锁 / 多层异步返回,
  // 期间并发的刷新已经能看到新代际;若等到外层返回才登记,它仍会被误判为
  // 「用户改过登录态」而丢弃(PR #6273 review P1)。
  if (opts.coldStartTimeoutRecovery) {
    coldStartTimeoutFallbacks.record(epochBeforeClear, authStateEpoch);
  } else {
    // A user logout/login or any non-timeout clear breaks the fallback chain even
    // when no refresh guard ran between that action and a sibling window timeout.
    coldStartTimeoutFallbacks.clear();
    coldStartRetryWait?.(true);
    if (!opts.preserveResourceRefreshUncertainty) {
      uncertainResourceRefreshTokens.clear();
      pendingResourcePassportRecoveries.clear();
      unsavedSameAccountRotations.clear();
    }
  }
  refreshBackoff.clear();
  loginFlowEpoch += 1;
  // Explicit logout clears health. Failed startup keeps its recovery reason
  // in the same synchronous commit, so owner cleanup cannot erase the error.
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
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  if (!opts.preservePersistedRefreshToken) {
    if (isPassiveSharedUserDataInstance()) {
      // passive 共享实例无权删整机凭证:它的登出只清本进程内存态,磁盘 token 留给
      // primary(见 isPassiveSharedUserDataInstance 的事故记录)。同时立墓碑,否则
      // 下一次 initialize() 会拿 primary 的 token 把本进程登回去。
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
  // 未登录时固定使用 stable；同步中的旧请求会被 authStateEpoch 守卫丢弃。
  // canary-flag.json 同样是整机一份的账号派生状态:passive 清掉它,packaged primary
  // 下次更新轮询就会把自己当 stable 用户,拉到错误的 manifest(见 manifestService
  // fetchManifest)。passive 只登出本进程,不改这个共享文件。
  if (!isPassiveSharedUserDataInstance()) {
    // Startup artwork belongs to the active owner, not the persisted token.
    clearActiveDesktopOrgSplash(app.getPath('userData'));
    canaryFlagStore.clear();
  }
  // provider key(XD / Mivo)是绑定账号的本机密钥,**不在登出时清** —— 同账号重新登录 /
  // 会话过期重登需保留,避免每次都重填(本地 only 后服务器已无副本可拉回)。换账号导致的
  // 串号边界改由 login / 冷启动时 providerSecretStore.reconcileOwner 处理:owner 变了才清。
  // clearAuth 必须保持同步(大量调用方依赖立即 notify),但 promise rejection 仍要吞掉并记日志。
  clearPerAccountIntegrationsInBackground();
  if (!opts.deferSessionCommit) {
    commitActiveAppSession(opts.nextMode ?? 'signed-out');
  }
  if (notify) {
    notifyRenderer();
    notifyAuthListeners();
  }
}

/**
 * Expire a live cloud session after a definitive refresh failure.
 *
 * Auth expiry is an owner boundary just like logout: clear the auth state
 * before awaiting teardown so no new owner-bound work can start, then stop
 * every account-scoped runtime and publish the final signed-out state.
 */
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
  // Raise the owner boundary before clearing auth so queued owner-scoped
  // continuations see the pending boundary and fail closed, rather than
  // executing between token clearance and the async teardown (P1,
  // PRRT_kwDOTgdRUs6YaakC).  beginAppSessionBoundary is ref-counted;
  // withAccountFreeOwnerCommit will extend it, and the finally block
  // releases the outer reference after teardown completes.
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
    // A teardown or durable-state failure must not restore an expired
    // credential. The helper has already cleared the in-memory owner; leave
    // the durable boundary non-stable for the next recovery attempt.
    log.error('runtime auth expiry owner transition failed', err);
  } finally {
    releaseBoundary();
    notifyRenderer();
    notifyAuthListeners();
    notifySessionExpired(reason);
  }
}

/**
 * Terminal auth rejection (deleted/disabled account or definitively invalid
 * credentials) must cross the same full account boundary as an explicit
 * logout. The single-flight guard prevents parallel API/refresh failures from
 * racing teardown and local credential deletion.
 */
export function invalidateSession(reason: string): Promise<void> {
  if (getInstanceConfig() && reason !== 'instance-grant-invalid') return Promise.resolve();
  if (sessionInvalidationPromise) return sessionInvalidationPromise;
  if (authRefreshOverride !== null) {
    // A UI-only client holds no resource credential. Its incidental 401 cannot
    // delete the Host's credentials, commit signed-out to the shared profile or
    // tear down the Host's owner. Re-read the authority; offline keeps its last
    // projection and the connection banner rather than fabricating a logout.
    const run = refresh().then(() => undefined, error => {
      log.warn('Host auth recheck unavailable; keeping delegated owner state', error);
    });
    sessionInvalidationPromise = run;
    void run.finally(() => {
      if (sessionInvalidationPromise === run) sessionInvalidationPromise = null;
    });
    return run;
  }

  const rejectedAccountKey =
    currentUser && !isPassiveSharedUserDataInstance()
      ? accountVaultKey(activeAuthRealm, currentUser.id)
      : null;

  // Raise the owner boundary before clearing auth (same P1 fix as
  // expireRuntimeAuth — see PRRT_kwDOTgdRUs6YaakC).
  const releaseBoundary = beginAppSessionBoundary();
  clearAuth({ notify: false, nextMode: 'signed-out', deferSessionCommit: true });

  // Schedule teardown one microtask later so the single-flight promise can be
  // published and credentials can be cleared synchronously first. API calls
  // that detect the rejection may themselves run inside a scheduler/service
  // being torn down; they must be able to unwind without a stop-await cycle.
  const run = Promise.resolve().then(async () => {
    if (rejectedAccountKey) {
      try {
        await removeVaultAccount(rejectedAccountKey);
      } catch (error) {
        log.warn('failed to remove rejected account from saved-account vault', error);
      }
    }
    try {
      await withAccountFreeOwnerCommit({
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
  // invalidateSession 的 reason 是调用方语境串而非服务端失效码,这里只把
  // 「账号不可用」显式归类,其余统一走通用过期文案。
  notifySessionExpired(reason === 'account-unavailable' ? 'account-unavailable' : 'unknown');

  const clearIfCurrent = (): void => {
    if (sessionInvalidationPromise === run) sessionInvalidationPromise = null;
  };
  void run.then(clearIfCurrent, clearIfCurrent);
  return run;
}

/** Ensure a terminal auth teardown has finished before a new local owner commits. */
export async function waitForSessionInvalidation(): Promise<void> {
  if (sessionInvalidationPromise) await sessionInvalidationPromise;
}

// ── Public API ──────────────────────────────────────────────────────────────

export function getAccessToken(): string | null {
  if (getInstanceConfig() && !instanceAuthReady(accessToken)) return null;
  return accessToken;
}

/** 当前已认证会话的数据区域；主进程长连接据此识别同账号的跨区切换。 */
export function getActiveAuthRealm(): AuthRegion {
  return activeAuthRealm;
}

/**
 * 登录页人机验证托管挑战页地址(不含 query)。邮箱发码固定走构建区域的 auth
 * 部署(与 runLoginAction 的 startsBuildRealmFlow 口径一致),不看 activeAuthRealm。
 * 惰性求值:端点清单可能在 app.ready 后被远程 manifest 回填,不得固化。
 */
export function getLoginCaptchaChallengeUrl(): string {
  return authServerUrl(AUTH_REGION) + LOGIN_CAPTCHA_PAGE_PATH;
}

/** SkillHub v0.2.1: 返回当前登录用户 id（cuid），未登录时返回 null */
export function getCurrentUserId(): string | null {
  return currentUser?.id ?? null;
}

/** 只投影现有内存身份；不初始化鉴权、不读凭据，也不返回令牌或用户资料。 */
export function peekCommittedAuthIdentity(): CommittedAuthIdentity | null {
  return projectCommittedAuthIdentity(currentUser, accessToken);
}

/**
 * Public issue attribution may only use the raw auth membership display name.
 * UI fallbacks (`email` / "Cindy") are intentionally excluded for privacy.
 */
export function getCurrentMembershipDisplayName(): string | undefined {
  const displayName = currentUser?.membershipDisplayName.trim();
  return displayName || undefined;
}

/** SkillHub 跨设备识别：本机 deviceId（machineIdSync 结果），登录前后都可用 */
export function getDeviceId(): string {
  return deviceId;
}

/**
 * 这台电脑主动让出的设备身份，包括多次换身份时的旧设备号。
 * 仅用于识别留在本地的旧记录，例如 Agent-Net 证书。
 */
export function getRetiredDeviceIds(): readonly string[] {
  return deviceIdentity.retiredDeviceIds ?? [];
}

/**
 * 设备身份冲突时，用户确认后给这台电脑换一个新身份，下次启动生效。不调用服务端登出：
 * 旧身份的续期凭证与另一台电脑共用，作废它会把那台电脑一起登出。新身份首次续期得到
 * DEVICE_MISMATCH 后按既有路径以未登录启动，用户重新登录。
 */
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
  const switchLoginFlowEpoch = loginFlowEpoch;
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

export async function beginAddAccountLogin(): Promise<DesktopLoginActionResult> {
  assertNotClientModeLocalAuthWrite('beginAddAccountLogin');
  assertInstanceAuthMutationAllowed();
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
  return getLoginState();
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

/**
 * 本机是否**确定**没有任何可用于恢复登录的持久凭证(只读判定:不解密、不轮换、不写盘)。
 *
 * 唯一消费者是 analytics 的存量同意迁移关窗判定(见
 * analyticsSettingsService.noteAuthColdStartState)。它必须区分两种「冷启动未登录」:
 *   - 真的没有账号(新装 / 跳过登录已清凭证)→ 本机不是存量账号,可以永久关窗;
 *   - 有账号但本次 initialize() **刻意保留了 token**:对端区域清单暂不可用、或
 *     cold-start refresh 瞬态失败(见本文件那两处 `keeping ... token, starting
 *     logged out`)。这类用户下一次冷启动就会恢复成真实的存量账号,一旦被关窗就
 *     永远拿不到本该有的同意迁移。
 *
 * 判定复用 `isPersistedSecretAbsent`(只认 ENOENT 为真缺席,密钥链不可用 / EPERM /
 * 解密失败一律按瞬时故障),所以任何不确定都会让本函数返回 false = 「可能还有凭证」
 * → 调用方不关窗。取舍方向是刻意的:宁可让一台机器多留一次迁移机会,也不要把真存量
 * 用户永久误判(未同意侧另有 probe / override / 协议门三道闸兜底)。
 */
export function hasNoPersistedAuthCredentials(): boolean {
  return (
    isPersistedSecretAbsent(AUTH_SESSION_KEY) &&
    isPersistedSecretAbsent(LEGACY_RESOURCE_REFRESH_TOKEN_KEY) &&
    isPersistedSecretAbsent(AUTH_ACCOUNT_VAULT_KEY)
  );
}

/** Enter the account-free local session through the shared projection boundary. */
export async function enterLocalMode(): Promise<AuthState> {
  assertNotClientModeLocalAuthWrite('enterLocalMode');
  assertInstanceAuthMutationAllowed();
  stopColdStartRecovery();
  browserAuthorizationSlot.cancelActive();
  // Local mode has a different data owner. Drop process-local generic OAuth
  // tokens before switching the committed owner so cloud credentials cannot
  // be reused by the account-free session.
  getProviderSecretStore().invalidateCaches();
  await withAccountFreeOwnerCommit({
    reason: 'enter-local-mode',
    nextMode: 'local',
  });
  return snapshotAuthState();
}

/** Leave local mode without deleting its owner-scoped data. */
export async function exitLocalMode(): Promise<AuthState> {
  assertNotClientModeLocalAuthWrite('exitLocalMode');
  if (getActiveAppSession().mode !== 'local') return snapshotAuthState();
  await withAccountFreeOwnerCommit({
    reason: 'exit-local-mode',
    nextMode: 'signed-out',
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
    identity: expectedIdentity,
    realm: expectedRealm,
  };
  return status;
}

/**
 * Run an authenticated auth-client request through the terminal auth boundary.
 * `ownsCurrentSession` is checked when the rejection arrives: a request that
 * started under another sign-in must not tear down the account that is current now.
 */
async function runProtectedAuthRequest<T>(
  request: () => Promise<T>,
  ownsCurrentSession: () => boolean = () => true,
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (
      error instanceof AuthApiError &&
      error.statusCode === 401 &&
      error.code === 'ACCOUNT_UNAVAILABLE' &&
      ownsCurrentSession()
    ) {
      void invalidateSession('account-unavailable');
    }
    throw error;
  }
}

// ── 扫码登录：本机已登录，为另一台设备出码（「远程控制 Cindy」弹窗）─────────────

function qrHandoffFailureCode(error: unknown): string {
  return error instanceof AuthApiError ? error.code : 'AUTH_REQUEST_FAILED';
}

/**
 * 记下请求发起时的登录态：弹窗轮询期间用户可能已换号，旧请求迟到的 401 只能让
 * 发起它的那个登录态失效，不能登出之后切换到的账号。
 */
function captureQrHandoffSession(): () => boolean {
  const epoch = authStateEpoch;
  const realm = activeAuthRealm;
  const userId = currentUser?.id;
  return () => authStateEpoch === epoch && activeAuthRealm === realm && currentUser?.id === userId;
}

/** 生成一次性出码；二维码同时是本版本官网下载页链接。凭据只在 main 与 auth-server 之间。 */
export async function createQrLoginHandoff(): Promise<DesktopQrHandoffResult> {
  try {
    if (!accessToken || !currentUser) throw new AuthApiError('UNAUTHENTICATED', 401, 'QR handoff requires login');
    const token = accessToken;
    const realm = activeAuthRealm;
    const created = await runProtectedAuthRequest(
      () => createAuthClient(realm).createQrHandoff(token),
      captureQrHandoffSession(),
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

/** 弹窗打开期间轮询；到期即停，由用户手动刷新。 */
export async function getQrLoginHandoffState(handoffId: string): Promise<DesktopQrHandoffStateResult> {
  try {
    if (!accessToken) throw new AuthApiError('UNAUTHENTICATED', 401, 'QR handoff requires login');
    const token = accessToken;
    const state = await runProtectedAuthRequest(
      () => createAuthClient(activeAuthRealm).qrHandoffState(token, handoffId),
      captureQrHandoffSession(),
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

export async function decideQrLoginHandoff(
  handoffId: string,
  approve: boolean,
): Promise<DesktopQrHandoffDecisionResult> {
  try {
    if (!accessToken) throw new AuthApiError('UNAUTHENTICATED', 401, 'QR handoff requires login');
    const token = accessToken;
    await runProtectedAuthRequest(
      () => createAuthClient(activeAuthRealm).decideQrHandoff(token, handoffId, approve),
      captureQrHandoffSession(),
    );
    log.info(`qr handoff decided approve=${approve}`);
    return { success: true };
  } catch (error) {
    const code = qrHandoffFailureCode(error);
    log.warn(`qr handoff decision failed code=${code}`);
    return { success: false, code };
  }
}

/** Server-controlled visibility and verification channel for personal-account deletion. */
export function getAccountDeletionAvailability(): Promise<AccountDeletionAvailability> {
  const token = requireAccountDeletionAccessToken();
  return runProtectedAuthRequest(() => createAuthClient().getAccountDeletionAvailability(token));
}

/**
 * Request an OTP and persist its receipt before returning display-safe challenge
 * data. The receipt never crosses into renderer and survives the initiating
 * desktop's immediate local logout after confirmation.
 */
export async function requestAccountDeletionChallenge(): Promise<DesktopAccountDeletionChallenge> {
  confirmedAccountDeletionCredential = null;
  const token = requireAccountDeletionAccessToken();
  const expectedIdentity = currentAccountDeletionAuthIdentity();
  const expectedRealm = activeAuthRealm;
  if (!expectedIdentity) {
    throw new AuthApiError('UNAUTHENTICATED', 401, 'Account deletion requires an active login');
  }
  const challenge = await runProtectedAuthRequest(() =>
    createAuthClient(expectedRealm).requestAccountDeletionChallenge(token),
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
  if (
    !writePersistedAccountDeletionReceipt(challenge.receiptToken, expectedRealm, expectedIdentity)
  ) {
    throw new AuthApiError(
      'ACCOUNT_DELETION_RECEIPT_STORE_FAILED',
      0,
      'Could not securely store the account deletion receipt',
    );
  }
  return {
    challengeId: challenge.challengeId,
    channel: challenge.channel,
    maskedTarget: challenge.maskedTarget,
    expiresAt: challenge.expiresAt,
  };
}

/**
 * Confirm deletion with the main-only receipt. If the response is ambiguous,
 * query that receipt to distinguish an accepted request from a retryable error.
 */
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
    if (!isPassiveSharedUserDataInstance()) {
      removeSafe(ACCOUNT_DELETION_RECEIPT_KEY);
    }
    throw new AuthApiError(
      'ACCOUNT_DELETION_RECEIPT_MISSING',
      400,
      'Request a new account deletion challenge',
    );
  }
  const client = createAuthClient(receipt.realm);
  let status: AccountDeletionStatus;
  try {
    status = await runProtectedAuthRequest(() =>
      client.confirmAccountDeletion(token, {
        ...input,
        receiptToken: receipt.receiptToken,
        acknowledged: true,
      }),
    );
  } catch (error) {
    const ambiguous =
      error instanceof AuthApiError &&
      ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'INVALID_RESPONSE'].includes(error.code);
    if (!ambiguous) throw error;
    const recovered = await client.getAccountDeletionStatus(receipt.receiptToken).catch(() => null);
    if (!recovered || recovered.status === 'cancelled') throw error;
    status = recovered;
  }
  return commitAccountDeletionConfirmation(expectedIdentity, receipt.realm, status);
}

/** Query the persisted receipt without requiring an authenticated session. */
export async function getAccountDeletionStatus(): Promise<AccountDeletionStatus | null> {
  const receipt = readPersistedAccountDeletionReceipt();
  if (!receipt) return null;
  await loadClientEndpointsForRealm(receipt.realm);
  return createAuthClient(receipt.realm).getAccountDeletionStatus(receipt.receiptToken);
}

/**
 * 显式清除账号删除 receipt。
 *
 * 注意这不只是 logout 的内部步骤:它经 `auth:account-deletion:clear-receipt`
 * (bootstrap-electron.ts)暴露给 renderer,用户在登录页处理无效/已取消的挑战、
 * 或 dismiss 已完成的删除状态时会直接调到。这类显式清理在 passive 实例上必须
 * 照常生效 —— 否则 receipt 永远留在盘上,`snapshotAuthState()` 每次启动又把它
 * 报出来,dismiss 不掉。
 *
 * 需要保护的只有「passive 登出顺带清掉 primary 的 receipt」那条隐式路径,闸门
 * 因此加在 logout() 的调用点上,不在这里。
 */
export function clearAccountDeletionReceipt(): void {
  removeSafe(ACCOUNT_DELETION_RECEIPT_KEY);
}

/** Consume the successful-login recovery notice exactly once per main process. */
export function consumeAccountDeletionRestoredNotice(): boolean {
  if (!accountDeletionRestoredNoticePending) return false;
  accountDeletionRestoredNoticePending = false;
  return true;
}

/**
 * Clear only local auth after the server accepted deletion. Ordinary logout is
 * deliberately skipped because the refresh family is already revoked and the
 * receipt must remain available on the login screen.
 */
export function isConfirmedAccountDeletionSessionCurrent(): boolean {
  return (
    confirmedAccountDeletionCredential !== null &&
    currentAccountDeletionAuthIdentity() === confirmedAccountDeletionCredential.identity &&
    activeAuthRealm === confirmedAccountDeletionCredential.realm
  );
}

export async function clearLocalSessionAfterAccountDeletion(): Promise<boolean> {
  if (!isConfirmedAccountDeletionSessionCurrent()) return false;
  const expectedCredential = confirmedAccountDeletionCredential;
  const deletedPassportId = currentUser?.passportId ?? null;
  const deletedRealm = activeAuthRealm;
  if (deletedPassportId && !isPassiveSharedUserDataInstance()) {
    try {
      await mutateAuthAccountVault((vault) => {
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
      });
    } catch (error) {
      // The server has already accepted deletion and revoked this credential
      // family. Vault cleanup is best-effort; runtime teardown must still run.
      log.warn('failed to remove deleted account from saved-account vault', error);
    }
  }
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
  });
  return true;
}

/**
 * 当前展示资料(profileEdit 弹窗预填用)。未登录返回 null。
 */
export function getServerProfile(): { name: string; avatar: string | null } | null {
  if (!currentUser) return null;
  return { name: currentUser.name, avatar: currentUser.avatar };
}

/** PATCH /api/me/profile 的入参(至少提供一个字段;avatarUrl null = 清除头像)。 */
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

/**
 * 自助修改昵称/头像:PATCH auth-server /api/me/profile(2026-07 上线,替代
 * 旧的本地覆写方案)。成功后用响应 membership 就地更新 currentUser 并广播
 * 登录态;头像清除(avatarUrl:null)后 UI 回落首字母兜底(产品资料头像
 * 回落已随 /api/user/me 退役)。
 * 网络/服务端失败返回 ok:false(status 0 = 网络层失败),不抛异常——
 * IPC 错误语义由调用方 profileEdit 统一映射。
 */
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
  // 请求期间登出/换号则不回写全局态(服务端已改成功,下次登录自然拉到新值)。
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

// ── 换绑登录联系方式(流程见 accountContactChange.ts) ──

/**
 * 当前可换绑联系方式的 Passport 会话。换绑走 Passport 级 account 凭据:企业 SSO 会话
 * 没有 account 凭据,被动共享实例不能轮换保存的凭据,二者都返回 null。只读本地状态,
 * 不发网络请求。
 */
export function getContactChangeSession(): { realm: AuthRegion; passportId: string; epoch: number } | null {
  if (!accessToken || !currentUser?.passportId || isPassiveSharedUserDataInstance()) return null;
  const vault = readAuthAccountVault({ allowUnreadable: true });
  if (!vault.passports[passportVaultKey(activeAuthRealm, currentUser.passportId)]) return null;
  return { realm: activeAuthRealm, passportId: currentUser.passportId, epoch: authStateEpoch };
}

/**
 * 流程进行中的轻量校验:仍是发起换绑时的那个登录态(未登出、未换 Passport)。
 * 只比较内存状态,不读加密 vault,供每一步之间调用。
 */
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

/** 用保存的 Passport 会话换取 account access token(refresh token 轮换后立即持久化)。 */
export async function issuePassportAccountToken(realm: AuthRegion, passportId: string): Promise<string> {
  const pair = await refreshPassportSessionSingleFlight(createAuthClient(realm), realm, passportId);
  return pair.accountToken;
}

export function createContactChangeAuthClient(realm: AuthRegion): CindyAuthClient {
  return createAuthClient(realm);
}

/**
 * 受鉴权边界保护的换绑请求:账号已不可用时让本地会话失效。只在发起请求的登录态仍是
 * 当前登录态时才失效——旧账号的迟到 401 不能登出用户之后切换到的账号。
 */
export function runProtectedAccountRequest<T>(
  session: { realm: AuthRegion; passportId: string; epoch: number },
  request: () => Promise<T>,
): Promise<T> {
  return runProtectedAuthRequest(request, () => isContactChangeSessionCurrent(session));
}

/**
 * 换绑邮箱后从 /api/me 重读当前身份,更新展示邮箱。个人身份的邮箱随换绑更新,
 * 企业身份的邮箱来自企业断言、不变;请求期间登出或换号则不回写。
 */
export async function reloadCurrentMembershipProfile(): Promise<void> {
  if (!accessToken || !currentUser) return;
  const token = accessToken;
  const epochAtStart = authStateEpoch;
  const realm = activeAuthRealm;
  const me = await runProtectedAuthRequest(() => createAuthClient(realm).getMe(token));
  const membership = me.membership;
  scheduleDesktopOrgSplashSync(membership, epochAtStart, membership.id);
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
  await rememberUpdatedMembershipMetadata(membership, realm, currentUser.passportId);
  notifyRenderer();
  notifyAuthListeners();
}

let enterpriseGuestSignIn: Promise<AuthState> | null = null;
let cloudGuestReconnectStarted = false;
let cloudDesktopTestEnrollment: Promise<void> | null = null;

/** Where a Linux cloud guest keeps its PKCE verifier between attempts: the encrypted credential store. */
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

/**
 * Signed out with nothing that could still sign this desktop in: no account in memory, no saved session, no
 * startup recovery, guest enrollment or sign-in under way, and not a deliberate account-free session.
 */
function cloudGuestSignedOut(): boolean {
  // A saved session still waiting for a startup retry keeps its credential on disk (checked below). The retry state
  // itself is left behind when a revoked session ends the startup signed out, so it must not count here.
  return !currentUser && !accessToken && !pendingAuthRealm && !enterpriseGuestSignIn && !coldStartAuthInFlight &&
    !isAuthFlowBusy() && !isOwnerChangeShellPending() && !credentialStoreHealth.unavailable &&
    getActiveAppSession().mode !== 'local' &&
    isPersistedSecretAbsent(AUTH_SESSION_KEY) && isPersistedSecretAbsent(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
}

/**
 * A cloud desktop that signed in once may lose every sign-in later (a revoked session), and then nobody can reach
 * it: remote access depends on this Cindy. Its owner can then reopen enrollment from the console for a few minutes,
 * and this asks, about every five minutes while signed out, whether it may sign the same device in again. Refusals
 * are the normal answer and stay silent; a signed-in desktop sends nothing. Started once per process.
 */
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

/** Only the Pod-local CIS control calls this; never exposed through account IPC. */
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
    // Transient retries belong to the auth state that started this attempt.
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
    return delegatedAuthState!;
  }
  const initializeStartEpoch = authStateEpoch;
  const settledLoginsAtInitialize = settledLoginCommitCount;
  // A renderer can mount after the boundary-pending broadcast. Keep startup
  // fail-closed until the serialized owner transition settles instead of
  // restoring the outgoing owner's credentials and turns from disk.
  if (isOwnerChangeShellPending()) {
    return snapshotLoggedOutAuthState(true);
  }
  if (getInstanceConfig()) {
    if (!instanceAuthReady(accessToken)) await authenticateManagedInstance();
    return snapshotAuthState();
  }
  // A renderer can mount after the boundary-pending broadcast. Keep startup
  // fail-closed until the serialized owner transition settles instead of
  // restoring the outgoing owner's credentials and turns from disk.

  // Local mode is a committed account-free session. It must win before any
  // persisted cloud refresh token is inspected or any auth network call runs.
  if (getActiveAppSession().mode === 'local') {
    await recoverAccountFreeOwnerAtStartup('local', 'cold-start-local-recovery');
    return snapshotAuthState();
  }
  // 进程内已登录快路径:auth 状态是 main 进程全局的,主窗登录后其它 renderer
  // (会话多开副窗 / 右侧栏子窗口)mount 时各自都会调一次 auth:initialize ——
  // 没有这条快路径,每个新窗口都会重跑一整轮网络 refresh(token 轮换 + /me),
  // 期间该窗口 isAuthenticated=false,慢网/瞬时失败会闪现登录页;且冗余的
  // refresh 轮换还有并发失效风险。已登录时直接回缓存态,零网络、无闪屏。
  // 冷启动时 accessToken/currentUser 必为空,不影响下方完整初始化流程
  // (relogin marker 消费、持久化 refresh_token 校验)。
  if (accessToken && currentUser) {
    if (!isGhostSkillProjectionBoundaryStableForOwner(currentUser.id)) {
      const previousSession = getActiveAppSession();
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
      // This owner is already durably authenticated. Repair missing first-owner
      // reservations best-effort, but never turn malformed local metadata into
      // a renderer-visible logout while main remains signed in.
      if (!isPassiveSharedUserDataInstance()) {
        await repairStableCloudOwnerDataReservations(currentUser.id);
      }
      commitCloudAppSession(currentUser.id);
    }
    await migrateLocalProviderBindingsAfterCloudCommit(currentUser.id);
    requestStableOwnerPostCommit('auth-initialize-stable-cloud');
    return snapshotAuthState();
  }

  startCloudGuestReconnect();
  // passive 实例在本进程登出过:磁盘上的 token 是 primary 的,不能拿它把自己登回去
  // （副窗 mount / renderer reload 都会走到这里）。直到显式登录或进程重启为止。
  if (passiveLocalSignOut) {
    log.info('passive shared-userData instance stays signed out locally (tombstone)');
    commitVolatileAppSession('signed-out');
    return snapshotLoggedOutAuthState();
  }
  if (foreignDeviceLocalSignOut) {
    log.info('foreign-device instance stays signed out locally (tombstone)');
    commitVolatileAppSession('signed-out');
    return snapshotLoggedOutAuthState();
  }
  if (coldStartRecoveryStopped) return snapshotLoggedOutAuthState();

  // release-relogin-on-update: if the auto-updater dropped a relogin marker
  // for *this* version, wipe persisted auth and force the user back to the
  // OAuth flow. The flag is one-shot: once consumed, subsequent launches
  // see no marker and no refresh_token, so the user stays logged out
  // naturally until they sign in (rather than getting kicked every launch).
  //
  // marker 是一次性的、整机一份:passive 若消费它,primary 就再也看不到这次
  // requireRelogin 更新的标记,而 passive 顺带删掉的又正是 primary 的 token ——
  // 本 PR 要防的失败被原样重现。
  //
  // 但「不消费」不等于「可以无视」:marker 命中说明这个版本要求重新登录,passive
  // 跑的是同一个版本,拿旧 token 冷启动登录正是 marker 想避免的事。所以 passive
  // 照样保持登出(复用 passiveLocalSignOut 墓碑,避免副窗 initialize() 又绕回来),
  // 只是不动磁盘 token、不消费 marker —— 那两件事留给 primary。
  const reloginFlag = readReloginFlag();
  if (reloginFlag && reloginFlag.version === app.getVersion()) {
    if (isPassiveSharedUserDataInstance()) {
      log.info(
        'relogin marker hit for v%s — passive shared-userData instance stays signed out, leaving the marker and token to the primary',
        reloginFlag.version,
      );
      passiveLocalSignOut = true;
      commitVolatileAppSession('signed-out');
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
    return finishColdStartSignedOut('cold-start-relogin-required');
  }

  // Old Feishu-auth refresh tokens are intentionally not portable to auth-server.
  // 早期测试版曾持久化 account refresh token；该会话现已收窄为登录期内存态。
  //
  // 三个 legacy 凭证文件同样是整机一份,而 dev + packaged 共库双开是受支持的场景
  // (--preserve-running):老构建的 primary 可能还在消费它们,passive 只是启动一下
  // 就把它们删掉,等于删了对方的活凭证。清理属于「搬家式迁移」,留给独占启动的
  // 非 passive 实例做。
  if (!isPassiveSharedUserDataInstance()) {
    removeSafe(LEGACY_REFRESH_TOKEN_KEY);
    removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);
  }
  let persistedSession: ReturnType<typeof readPersistedAuthSession>;
  try {
    persistedSession = await reconcileDesktopActiveAuthSession();
    credentialStoreHealth.noteRecovered();
  } catch (error) {
    log.warn(
      'cold-start active credential reconciliation failed; preserving credentials for retry',
      error,
    );
    return finishColdStartSignedOut(
      'cold-start-credential-reconcile-unavailable',
      credentialEncryptionUnavailable &&
        error instanceof AuthApiError &&
        error.code === 'CREDENTIAL_STORE_UNAVAILABLE' &&
        hasPotentiallyPersistedAuthCredentials(),
    );
  }
  if (!persistedSession) {
    // 旧版只保存裸 refresh token，没有 realm 可供校验。只有独占 userData 的
    // primary 才能按当前构建区域迁移它；passive 若猜 AUTH_REGION，恰好会在旧
    // cn / global 共库时把对端 token 认领成本区会话，随后 refresh 轮换并改写
    // primary 的凭证。这里 fail closed：保留旧文件，本进程稳定保持登出，等
    // 同区域的独占实例完成原子迁移。
    const legacyToken = readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
    if (legacyToken && isPassiveSharedUserDataInstance()) {
      log.warn(
        'passive shared-userData instance found an unscoped legacy refresh token; refusing to assign a realm or rotate it',
      );
      passiveLocalSignOut = true;
      commitActiveAppSession('signed-out');
      return snapshotLoggedOutAuthState();
    }
    if (legacyToken && writePersistedAuthSession(legacyToken, AUTH_REGION)) {
      removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
      persistedSession = { version: 1, realm: AUTH_REGION, refreshToken: legacyToken };
    }
  }
  if (!persistedSession) {
    if (process.platform === 'linux' && !isPassiveSharedUserDataInstance()) {
      const guest=await readCloudGuest();
      if (guest && !await cloudGuestSaved(guest)) {
        if (!enterpriseGuestSignIn &&
          (coldStartRecoveryStopped || authStateEpoch !== initializeStartEpoch || pendingAuthRealm || currentUser))
          return snapshotAuthState();
        enterpriseGuestSignIn ??= (async () => {
          // Recover the account-free projection before exposing a sign-in screen.
          await finishColdStartSignedOut('cold-start-cloud-guest');
          if (coldStartRecoveryStopped || pendingAuthRealm || currentUser) return snapshotAuthState();
          const epoch = loginFlowEpoch;
          const authEpoch = authStateEpoch;
          const superseded = () => coldStartRecoveryStopped || epoch !== loginFlowEpoch ||
            authEpoch !== authStateEpoch || pendingAuthRealm || currentUser;
          const store = cloudGuestStore();
          // Keep trying while this guest stays signed out: after the first-boot window only a restart used to retry.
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
          // The account owner chose a controllable desktop at checkout. Apply this on the freshly bound guest.
          await writeDeviceLinkSetting('remoteControlEnabled', true);
          await writeDeviceLinkSetting('remoteDesktopEnabled', true);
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
        return awaitWithStartupTimeout(completion, {
          timeoutMs: COLD_START_AUTH_GATE_TIMEOUT_MS,
          onTimeout: () => {
            options.onColdStartPending?.(completion);
            if (ownerChangeShellGate.isPending() || sealedLoginFlowCommitDepths.size > 0)
              return snapshotLoggedOutAuthState(true);
            return snapshotAuthState();
          },
        });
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
        return snapshotAuthState();
      } catch {
        log.warn('Cloud desktop test enrollment unavailable');
      }
    }
    return finishColdStartSignedOut('cold-start-no-persisted-session');
  }
  const storedToken = persistedSession.refreshToken;
  // Credential reconciliation above can yield to a manual login or owner change.
  if (coldStartRecoveryStopped || authStateEpoch !== initializeStartEpoch)
    return snapshotAuthState();

  // 进程内去重:主窗流程还挂着(黑洞网络)时,副窗 / 右侧栏窗口 mount 触发的
  // initialize() 复用同一个 in-flight promise,避免并发轮换同一枚 refresh token。
  if (coldStartAuthInFlight === null) {
    coldStartAuthInFlight = runColdStartRefreshFlow(storedToken, persistedSession.realm).finally(() => {
      coldStartTimeoutFallbacks.clear();
      coldStartAuthInFlight = null;
    });
  }
  // 黑洞 / captive-portal 网络护栏:限时等待,超时先以未登录返回解锁 splash,
  // 流程继续后台跑;迟到成功由流程内部广播登录态(renderer 自动跳回主界面)。
  const coldStartCompletion = coldStartAuthInFlight;
  const startupTimeoutEpoch = initializeStartEpoch;
  return awaitWithStartupTimeout(coldStartCompletion, {
    timeoutMs: COLD_START_AUTH_GATE_TIMEOUT_MS,
    onTimeout: async () => {
      // A stopped recovery must not clear a newly opened manual login form,
      // even if sibling windows previously recorded startup fallback epochs.
      if (coldStartRecoveryStopped) return snapshotAuthState();
      options.onColdStartPending?.(coldStartCompletion);
      log.warn(
        `cold-start auth still pending after ${COLD_START_AUTH_GATE_TIMEOUT_MS}ms — recovering the account-free projection before startup continues`,
      );
      // A signed-out fallback is not safe until the shared Ghost projection
      // has been swept. Otherwise the previous cloud owner's links remain
      // available to local/anonymous Agent processes during a slow refresh.
      // The refresh may already have crossed into its owner teardown while the
      // startup deadline fires. That teardown owns the user-data boundary, so
      // never wait on it here (its awaits are unbounded) and never start a
      // competing account-free cleanup: return a fail-closed projection and let
      // the transition's own commit/rollback broadcast publish the settled state.
      const recovery = await resolveColdStartTimeoutRecovery({
        ownerTransitionPending: ownerChangeShellGate.isPending(),
        loginCommitPending: sealedLoginFlowCommitDepths.size > 0,
        authChangedSinceInitialize: authStateEpoch !== initializeStartEpoch,
        // A login that committed after this initialize() entered reuses the
        // epoch snapshotted at entry (completeLogin increments before awaiting
        // the durable commit), so the epoch guards above cannot see it. Treat a
        // settled login as an auth change that must never be cleared by the
        // startup deadline; its own commit already published the settled state.
        loginCommittedSinceInitialize: settledLoginCommitCount !== settledLoginsAtInitialize,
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
          }).then(() => snapshotLoggedOutAuthState()),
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
}

/**
 * 冷启动 refresh 流程本体(从 initialize() 提取)。超时护栏可能把它转入后台继续
 * 执行——彼时用户已能操作登录页,因此每个全局状态写入点之前都必须核对
 * authStateEpoch:用户手动登录 / 登出过就整体丢弃迟到结果,绝不覆盖更新的登录态、
 * 不删除新登录写入的 refresh token(见 authStateEpoch 常量注释)。
 */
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
  /**
   * 本流程当前认可的代际。接受「自己的启动闸超时兜底」后前移到兜底那一代:
   * 提交后的灰度/组织默认同步必须用这个代际,否则本次恢复登录会被自己的兜底
   * 判成 stale-auth 而跳过同步(PR #6273 review P2);之后任何真实用户动作仍会
   * 再次推进代际,继续正确作废这些任务。
   */
  let flowAuthEpoch = epochAtStart;
  /** Set once this flow itself publishes the refreshed identity (see commit below). */
  let publishedByThisFlow = false;
  const epochChanged = (point: string): boolean => {
    if (coldStartRecoveryStopped) return true;
    if (!publishedByThisFlow && accessToken !== null && currentUser !== null) {
      // Another path in this process (a runtime refresh started by a startup caller)
      // already published a live session. This flow's late result, and above all its
      // failure for an older token, must never replace or clear that newer session.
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
      // A committed result means the epoch is unchanged or every transition is
      // this flow's startup fallback. Adopt the committed epoch before post-login sync.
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
    // Keep the shared recovery alive beyond the splash deadline. A network outage
    // must not turn a saved session into a fresh-login requirement. Each failed
    // attempt uses jittered exponential backoff; manual auth always wins.
    let run: Awaited<ReturnType<typeof runAuthRefreshWithReplacementRetry>>;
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
      // Another shared-data instance may have rotated/switched while we waited.
      // Re-enter admission with its current credential instead of sending the old one.
      if (!expectedActiveVaultAccountKey) {
        const latest = readPersistedAuthSession();
        if (latest?.realm !== storedRealm || latest.refreshToken !== storedToken) continue;
      }
      try {
        // Realm discovery can fail while offline too. Never fall back to sending
        // a saved credential to a different realm's refresh endpoint.
        await loadClientEndpointsForRealm(storedRealm);
      } catch (error) {
        retry.failure = { ok: false, status: 0, data: {} };
        retry.backoff.defer(0);
        if (epochChanged('after-realm-discovery')) return snapshotAuthState();
        log.warn('persisted auth realm manifest unavailable; keeping session for retry', error);
        continue;
      }
      if (epochChanged('before-refresh')) return snapshotAuthState();
      if (refreshPromise !== null) {
        // A startup caller (webhooks, IM, device-link token getters) may have asked
        // refresh() for a token before the renderer called initialize(). That request
        // is consuming the same saved refresh token right now. Sending it a second
        // time makes the server's grace replay rotate the first replacement away; the
        // two results then race and the loser clears the only live session
        // (2026-11-28 cloud desktop sign-out). Let the in-flight rotation finish,
        // adopt its published session, or re-read the saved session and continue.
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
      // Replacement recovery may have consumed a newer credential. Keep this
      // attempt's deadline and failure history attached to the actual request,
      // including when a paused flow resumes from that credential on disk.
      expectedActiveVaultAccountKey = run.expectedActiveVaultAccountKey ?? expectedActiveVaultAccountKey;
      storedToken = run.requestedToken;
      retry.refreshToken = storedToken;
      // A successful rotation must become durable even when publication was
      // stopped while the request was in flight. Credential ownership is checked
      // inside the existing vault transaction below, separately from UI epochs.
      if (run.result.ok) break;
      const transient =
        run.failureAction?.kind === 'transient-failure' ||
        run.failureAction?.kind === 'replacement-retry';
      if (transient) {
        retry.failure = run.result;
        retry.backoff.defer(0, run.result.retryAt);
      }
      if (epochChanged('after-recovery-attempt')) return snapshotAuthState();
      if (!transient) break;
      log.warn(
        `cold-start refresh failed status=${run.result.status} — keeping saved login and retrying in the background`,
      );
    }
    const { result: refreshResult, attempts, failureAction, rejectedTokens, requestedToken } = run;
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
      // 共享 userData 的另一个实例已切到其它区域。旧区域请求无论成功失败都不能
      // 覆盖/删除新原子记录；本实例本次以未登录返回，后续 initialize 可加载新清单。
      log.warn('cold-start auth realm changed on disk; discarding stale refresh result');
      return finishColdStartSignedOut('cold-start-realm-changed');
    }
    if (!refreshResult.ok) {
      // 只在「确定性凭据失效」时清除 token。429 限流 / 5xx / 断网等瞬时失败保留 token,
      // 让下次启动(或后续 refresh)能恢复登录,避免冷启动撞限流 / 网络抖动即被永久登出。
      // 与运行时 refresh() 的清除条件保持一致(共用 authRefreshFailure)。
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
          // A crash can leave the compatibility projection on the previous
          // account after the vault has already committed a switch. Never let
          // the stale projection win cold start: discard only the rejected
          // token(s), then retry the vault's active account.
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
          // passive 只对本进程判定失效:磁盘 token 是整机共用的,而 passive 冷启动拿到
          // INVALID_REFRESH_TOKEN 最常见的原因恰恰是 primary 刚轮换过它。删掉就是把
          // primary 踢下线。
          log.warn(
            'cold-start refresh: definitive credential failure — passive shared-userData instance starts logged out and keeps the persisted refresh token',
          );
        } else {
          // 必须逐一比对本轮被拒过的**每一枚** token,不能只认最初那枚:一旦本轮从另一个
          // 来源追赶过(replacement-retry),磁盘上现存的就是清单里较晚的那一枚,只拿最初
          // 的 token 做 compare-and-delete 会一律 changed,把已确认失效的凭证留在盘上,
          // 只读 legacy 的旧版实例继续拿它撞 INVALID_REFRESH_TOKEN 被强制重登。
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
      // The credential transaction above already preserved the rotated token
      // in its issuing realm. This process must not publish that identity.
      resetActiveAuthRealmToBuild();
      log.warn(
        `cold-start refresh rejected cross-realm personal session realm=${storedRealm} buildRegion=${AUTH_REGION}`,
      );
      return finishColdStartSignedOut('cold-start-incompatible-membership');
    }
    const previousSession = getActiveAppSession();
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
        accessToken = refreshData.accessToken;
        currentUser = mapMembershipToAuthUser(refreshData.membership);
        publishedByThisFlow = true;
        loginFlowState = { step: 'completed', membership: refreshData.membership };
        commitCloudAppSession(currentUser.id, authRealmChanged);
        persistedRefreshTokenNeedsIdentityCheck = false;
        clearReplacementIntegrationReloadTimers();
      },
    });
    if (process.platform === 'linux' && refreshData.membership.kind === 'org' &&
      activeAuthRealm === storedRealm && currentUser?.id === refreshData.membership.id) {
      confirmCloudGuestWhenOnline(
        () => getClientEndpointForRealm(storedRealm, 'modelAccessApiBaseUrl'),
        () => activeAuthRealm === storedRealm ? getAccessToken() : null,
        desktopAuthFetch,
      );
    }
    await migrateLocalProviderBindingsAfterCloudCommit(refreshData.membership.id);
    // Schedule with the epoch this flow actually commits under (flowAuthEpoch, which
    // moves forward when the flow accepts its own startup-gate fallback) — passing the
    // original epochAtStart would make these tasks treat a recovery login as stale-auth
    // and skip the canary flag / org beta sync (PR #6273 review P2).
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
    // XD / Mivo key 均为本地 only,不再在冷启动从服务器同步到本地。
    // 账号边界对账:换账号则清掉上一个账号留在本机的 provider key,同账号保留(不必重填)。
    getProviderSecretStore().reconcileOwner(refreshData.membership.id);
    // 自动登录(冷启动)也广播到 renderer,和 login() / refresh() / clearAuth() 一致。
    // AuthContext 是从 service.initialize() 的 IPC return value 拿初始 state 的,这条
    // 广播对它是"幂等的重复事件";但 renderer 侧晚到的订阅者(如 tapdb 上报)只能从
    // 广播拿到冷启动状态——不广播就永远收不到 auto-login 事件。
    notifyRenderer();
    notifyAuthListeners();
    return snapshotAuthState();
  } catch (err) {
    // 网络类失败都在 apiFetch 内部消化(返回 status 0),能走到这里的是 refresh 成功
    // **之后**的本地状态同步代码(writeSafe / provider owner reconcile 等)抛异常——
    // 此时新 refresh token 已轮换,但本地提交可能尚未落盘。保留现存 token 与轮换证据、记录
    // 错误,本次以未登录返回,留待下次启动自愈。
    log.error(
      'cold-start auth initialize threw after refresh — keeping persisted refresh token',
      err,
    );
    // 迟到守卫③:异常清理同样不能覆盖用户手动登录后的状态。
    if (!epochChanged('catch')) {
      accessToken = null;
      currentUser = null;
      if (refreshTimer !== null) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      resetActiveAuthRealmToBuild();
    }
    if (epochChanged('catch-return')) return snapshotAuthState();
    await finishColdStartSignedOut('cold-start-local-state-sync-failed', false, {
      preserveResourceRefreshUncertainty: true,
    });
    return snapshotLoggedOutAuthState();
  }
}

async function loadLoginProviders(expectedLoginFlowEpoch = loginFlowEpoch): Promise<AuthFlowState> {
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
  // 与冷启动 splash 同一把闸:限时等待,超时先以 AUTH_SERVICE_UNAVAILABLE 解锁
  // preparing UI,getProviders 继续后台跑;不 abort(net.fetch 本就可能无视 abort)。
  const providers = await awaitLoginProvidersWithPreparingGate(
    createAuthClient(AUTH_REGION).getProviders(),
    log,
  );
  assertLoginFlowCurrent(expectedLoginFlowEpoch);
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
  // 新的一次组织发现不得复用上一轮成功结果；只有本轮双区判定成功后才重新冻结。
  pendingAuthRealm = null;
  const discovery = await lookupOrganizationRealm(org, expectedLoginFlowEpoch, options);
  assertLoginFlowCurrent(expectedLoginFlowEpoch);
  pendingAuthRealm = discovery.region;
  return discovery;
}

/** Read-only realm lookup also serves optional hints after successful personal authentication. */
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

  // 先并行加载/校验两区清单，再并行发现企业区域；清单不可用仍阻断。
  // 只有显式企业标识入口允许单侧发现成功，邮箱发现与登录后提示保持严格策略。
  // 发现结果跨出安装包区域时，后续状态机仍要求用户确认。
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
  // A logout publishes the signed-out shell before its owner transition has
  // finished. Start provider discovery only after that transition settles so
  // this request captures the post-logout login epoch instead of reporting a
  // recoverable supersession as a terminal login-page error.
  while (isOwnerChangeShellPending()) {
    await ownerChangeShellGate.waitForSettled();
  }
  const expectedLoginFlowEpoch = loginFlowEpoch;
  try {
    if (!accessToken && credentialStoreHealth.unavailable) {
      return {
        success: false,
        code: 'CREDENTIAL_STORE_UNAVAILABLE',
        state: { step: 'error', code: 'CREDENTIAL_STORE_UNAVAILABLE', recoverTo: 'identifier' },
      };
    }
    const state = loginFlowState ?? await loadLoginProviders(expectedLoginFlowEpoch);
    // Only a still-running restoration owns a saved login. A rejected credential
    // may leave retry history behind after the recovery has already settled.
    if (state.step === 'identifier' && coldStartAuthInFlight && !coldStartRecoveryStopped && !accessToken) {
      return { success: true, state: { ...state, canRetrySavedLogin: true } };
    }
    return { success: true, state };
  } catch (error) {
    if (loginFlowEpoch !== expectedLoginFlowEpoch) {
      return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: loginFlowState };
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
  assertLoginFlowCurrent(expectedLoginFlowEpoch);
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

  try {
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
          // The aggregate account vault, compatibility active session, old-owner
          // teardown and final owner publication are one epoch-owned transaction.
          // Any cancellation before commit restores both durable records while
          // the cross-process vault lock is still held.
          assertTransitionCurrent();
          options.validateBeforeCommit?.(loginEpoch);
          // Capture the compatibility session only after entering the same
          // cross-process ownership window as the vault write. A concurrent
          // passive refresh may have rotated it while this login waited on the
          // lock; rollback must restore that latest generation, not a stale one.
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
                // 显式登录解除本进程登出墓碑(passive / foreign-device)。
                passiveLocalSignOut = false;
                foreignDeviceLocalSignOut = false;
                currentUser = nextUser;
                credentialStoreHealth.noteRecovered();
                acknowledgeInstanceLogin(outcome);
                if (!isPassiveSharedUserDataInstance()) {
                  canaryFlagStore.clear();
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
    settledLoginCommitCount += 1;
    return loginFlowState;
  } finally {
    releaseLoginFlowCommit();
  }
}

async function acceptLoginOutcome(
  outcome: LoginOutcome,
  expectedLoginFlowEpoch = loginFlowEpoch,
): Promise<AuthFlowState> {
  assertLoginFlowCurrent(expectedLoginFlowEpoch);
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
    // 只有本机声明了注册确认才会收到；票据留在 main，renderer 只看到脱敏展示值。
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

/** Offer enterprise login before committing a fresh personal identity, never during refresh/switch. */
async function finishFreshLogin(
  outcome: Extract<LoginOutcome, { status: 'ok' }>,
  expectedLoginFlowEpoch: number,
): Promise<AuthFlowState> {
  const personalRealm = pendingAuthRealm ?? AUTH_REGION;
  const discovery = await discoverPersonalLoginOrganization(outcome.membership, {
    handledEmail: handledLoginEmail,
    discoverOrganization: (domain) => lookupOrganizationRealm(domain, expectedLoginFlowEpoch),
  });
  assertLoginFlowCurrent(expectedLoginFlowEpoch);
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

/** 扫码登录二维码落到本机所属版本的官网下载页：系统相机扫码即可下载对应版本。 */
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
  // User-triggered check of the already selected backend. Empty desktop identity
  // is not itself a reason to refuse a code request or browser login, but a
  // broken or denied Keychain must fail fast before sending codes or launching
  // browser OAuth.
  const assertLoginCredentialStoreReady = (): void => {
    if (probeCredentialEncryptionBackend().ok) return;
    throw new AuthApiError(
      'CREDENTIAL_STORE_UNAVAILABLE',
      503,
      'Saved account credentials are temporarily unavailable',
    );
  };
  try {
    // Cancellation is intercepted by dispatchLoginAction so it can settle the
    // already-running browser action instead of starting a second action.
    if (action.type === 'cancel-browser') {
      throw new AuthApiError('INVALID_AUTH_ACTION', 400, 'Unexpected browser cancellation');
    }
    if (action.type === 'reset') {
      // Retry restoration before offering a new login. A temporary credential
      // failure must never make the user replace their still-saved session.
      if (
        !accessToken &&
        (coldStartAuthInFlight || credentialStoreHealth.unavailable || readPersistedAuthSession())
      ) {
        coldStartRecoveryStopped = false;
        // Only a deliberate retry of a transport failure can release a deadline;
        // returning to the page must never erase server cooldown or failure count.
        if (
          coldStartRetryState?.failure?.status === 0 &&
          !Number.isFinite(coldStartRetryState.failure.retryAt)
        ) {
          coldStartRetryState.backoff.release(0);
        }
        coldStartRetryWait?.();
        await initialize();
        // Startup may itself clear an obsolete owner generation. Its current
        // recovery error is still safe to return, even when that cleared the
        // original login flow; successful/newer auth keeps the epoch guard.
        if (!accessToken && credentialStoreHealth.unavailable) return getLoginState();
        if (!accessToken && coldStartAuthInFlight) {
          return {
            success: false,
            code: 'AUTH_SERVICE_UNAVAILABLE',
            state: loginPreparingErrorState(),
          };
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
        // The user chose a fresh enterprise authentication, not reuse of the personal token.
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
    // loadLoginProviders clears transient login state. Pin a new personal login
    // afterwards so account selection and binding cannot inherit the active
    // organization's realm. The active account remains untouched until commit.
    // Keep the confirmed SSO realm if a personal code request fails and returns to method choice.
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

    // 企业 SSO 入口（按组织 ID/slug/已验证域名）：同区域进入连接选择；
    // 跨区域先进入确认状态，确认后才把连接写入 start-browser 白名单。
    // 唯一 SSO 由 renderer 接到 method-choice 后直接派发 start-browser，
    // 以便立刻投影 browser-redirect（确认框消失、露出取消）。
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
          actionLoginFlowEpoch,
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
      // 这个 state 只服务 loopback 链路:纯 CSRF 校验值,回调回来比对一次即弃。
      // randomUUID 的 122 bit 随机量对该用途足够,也不动存量 client_state 的格式。
      //
      // 托管回调链路**不用它** —— openHostedBrowserAuthorization 会另生成一对
      // (pollSecret, clientState = base64url(sha256(pollSecret))),把哈希交给
      // authorize、原像留作取回凭据。原因是这里的值会进浏览器地址栏与导航历史,
      // 拿它取回就能被旁观者抢先消费(见 createDesktopPollCredentials 的说明)。
      // 两条链路的值都只存在于本进程内存中,不落盘、不进日志。
      const state = crypto.randomUUID();
      loginFlowState = reduceAuthFlow(loginFlowState, {
        type: 'browser-started',
        label: action.label,
      });
      const cancellation = new AbortController();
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
          cancellation.signal,
        );
        assertLoginFlowCurrent(actionLoginFlowEpoch);
        if ('error' in callback) {
          throw new AuthApiError(callback.error, 0, 'Browser authorization did not complete');
        }
        const exchange = await raceAuthBrowserCancellation(
          client.exchangeAuthorizationCode(callback.code, codeVerifier),
          cancellation.signal,
        );
        if (exchange.cancelled) {
          throw new AuthApiError('USER_CANCELLED', 0, 'Browser authorization was cancelled');
        }
        return {
          success: true,
          state: await acceptLoginOutcome(exchange.value, actionLoginFlowEpoch),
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
      // 个人登录与注册确认始终在构建区域完成（与 startsBuildRealmFlow 同口径）。
      const outcome = await createAuthClient(AUTH_REGION).signup(signupTicket);
      assertLoginFlowCurrent(actionLoginFlowEpoch);
      pendingSignupTicket = null;
      return { success: true, state: await acceptLoginOutcome(outcome, actionLoginFlowEpoch) };
    }

    if (action.type === 'select-account') {
      const accountToken = pendingAccountToken;
      if (accountToken) {
        const pair = await client.exchangeAccountMembership(accountToken, action.accountId);
        assertLoginFlowCurrent(actionLoginFlowEpoch);
        pendingAccountToken = null;
        return {
          success: true,
          state: await finishFreshLogin({ status: 'ok', ...pair }, actionLoginFlowEpoch),
        };
      }
      // 纯社交/SSO 等没有 account 会话的历史路径仍用一次性 loginTicket。
      if (!pendingLoginTicket) {
        throw new AuthApiError('INVALID_LOGIN_TICKET', 401, 'Missing login ticket');
      }
      return {
        success: true,
        state: await acceptLoginOutcome(
          await client.selectAccount(pendingLoginTicket, action.accountId),
          actionLoginFlowEpoch,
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
          actionLoginFlowEpoch,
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
        actionLoginFlowEpoch,
      ),
    };
  } catch (error) {
    if (loginFlowEpoch !== actionLoginFlowEpoch) {
      return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: loginFlowState };
    }
    const isSubagentBoundaryBlocked =
      error instanceof Error &&
      (error.name === 'PiSubagentAccountBoundaryError' ||
        (error as { code?: unknown }).code === 'SUBAGENT_BOUNDARY_BLOCKED');
    const code = error instanceof AuthApiError
      ? error.code
      : isSubagentBoundaryBlocked
        ? 'SUBAGENT_BOUNDARY_BLOCKED'
        : 'AUTH_REQUEST_FAILED';
    const status = error instanceof AuthApiError ? error.statusCode : 0;
    // #9356: keep RATE_LIMITED as the category, and record whether the server
    // named its own code, gave a usable wait, and a correlation id. Missing
    // fields stay explicit so a later log can be matched to the auth request
    // without guessing a window or copying the response body.
    const serverCode = error instanceof AuthApiError ? (error.serverCode ?? 'none') : 'none';
    const retryKnown = error instanceof AuthApiError && error.retryAt !== undefined ? 'yes' : 'no';
    const requestId = error instanceof AuthApiError ? (error.requestId ?? 'none') : 'none';
    log.warn(
      `login action failed action=${action.type} status=${status} code=${code} serverCode=${serverCode} retryKnown=${retryKnown} requestId=${requestId}`,
    );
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
    // Storage failures need recovery guidance, not another verification-code
    // submission. Preserve private tickets and saved credentials; only change
    // the presentation. Ordinary validation/network failures keep their form.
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

export async function dispatchLoginAction(action: unknown): Promise<DesktopLoginActionResult> {
  if (authRefreshOverride !== null) {
    return { success: false, code: 'CLIENT_MODE_AUTH_DELEGATED', state: null };
  }
  assertInstanceAuthMutationAllowed();
  const dispatchLoginFlowEpoch = loginFlowEpoch;
  // Terminal logout clears credentials synchronously, then tears down the old
  // account boundary in the background so the rejecting request can unwind.
  // Do not let a fast re-login open a new account DB that the old teardown
  // would subsequently close.
  if (sessionInvalidationPromise) await sessionInvalidationPromise;
  if (loginFlowEpoch !== dispatchLoginFlowEpoch) {
    return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: loginFlowState };
  }
  const parsedAction = parseDesktopLoginAction(action);
  if (!parsedAction) {
    return { success: false, code: 'INVALID_AUTH_ACTION', state: loginFlowState };
  }
  if (parsedAction.type === 'back') {
    // Navigation must not wait for the provider request it is abandoning.
    // Keep an accepted credential commit atomic, just like cancelAddAccountLogin.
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
    const pendingAction = loginActionPromiseEpoch === loginFlowEpoch ? loginActionPromise : null;
    const cancelled = browserAuthorizationSlot.cancelActive();
    if (!cancelled && !pendingAction) {
      return { success: false, code: 'NO_BROWSER_AUTH_IN_PROGRESS', state: loginFlowState };
    }
    const settled = pendingAction ? await pendingAction : null;
    const state = settled?.state ?? loginFlowState ?? (await loadLoginProviders());
    return { success: true, state };
  }
  if (loginActionPromise && loginActionPromiseEpoch === loginFlowEpoch) {
    return { success: false, code: 'LOGIN_BUSY', state: loginFlowState };
  }
  const run = runLoginAction(parsedAction);
  loginActionPromise = run;
  loginActionPromiseEpoch = loginFlowEpoch;
  try {
    return await run;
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
    return delegatedAuthState!.isAuthenticated;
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
  // Cold-start recovery owns rotation until it settles. Runtime callers must
  // not consume the same saved refresh token concurrently, or wait indefinitely.
  if (coldStartAuthInFlight !== null && (!accessToken || !currentUser)) return false;
  // Explicit callers (including chat polling and resume) share the same wait
  // as the retry timer; skipped calls must not move the deadline forward.
  if (options?.serverRejectedToken && refreshBackoff.serverRejectedToken(authStateEpoch)) {
    scheduleRefreshRetry(authStateEpoch);
  }
  if (refreshPromise !== null) return refreshPromise;
  if (refreshBackoff.runtimeRemaining(authStateEpoch) > 0) return false;
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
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
    // #1687:成功读到持久会话 = 凭证库读取工作正常,连续失败计数清零;
    // 若此前已升级为 unavailable,立即广播恢复(banner 自动消失)。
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
      // 磁盘 refresh token 消失但本进程仍持有活会话:本进程内 logout 会同步清内存态
      // 并取消 refresh timer,冷启动 / 已登出时 currentUser 为 null —— 所以这个组合
      // 只会来自共享 userData 的外部实例登出 / 清凭证(同机互踢的一种)。按确定性
      // 失效走会话过期出口让用户明确感知;此前只打 debug 静默跳过,进程会进入
      // 「自以为登录、实际已死」的半死状态(模型源消失、device-link 无限 401)。
      if (currentUser !== null) {
        if (refreshWasSuperseded('missing-persisted-token')) return false;
        if (!isPersistedSecretAbsent(AUTH_SESSION_KEY)) {
          // 文件还在但读/解密失败(或加密暂不可用):瞬时故障,不能按凭证丢失
          // 强踢用户;保留会话,等下个 refresh 周期或 device-link 自救重试。
          log.warn(
            'runtime refresh: refresh token unreadable but file still present (or encryption unavailable) — treating as transient',
          );
          // #1687:单次仍按瞬时处理(绝不 expireRuntimeAuth),但连续跨过阈值后
          // 升级为持久凭证库故障并广播——此前这条路径无论失败多少轮都完全静默,
          // 用户面对的是假登录态 + 全部鉴权请求 401 而无任何可操作提示。
          if (credentialStoreHealth.noteReadFailure()) {
            log.warn(
              'credential store persistently unavailable — surfacing credentialStoreUnavailable to renderer',
            );
            notifyRenderer();
          }
          // 正常 refresh timer 已经触发过,这里不重排的话,一次密钥链/IO 抖动
          // 会让有效会话在 access token 到期前没有任何后续 refresh(半死)。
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
      // Save a rotation before publication guards; the vault CAS preserves only
      // the still-saved account, never a logged-out or newer generation.
      const credentialCommit = result.ok
        ? await commitDesktopRefreshCredentials(result.data as RefreshResponse, refreshRealm,
            requestedToken, { expectedVaultRefreshToken })
        : undefined;
      if (refreshWasSuperseded('after-refresh')) return false;
      const latestSession = readPersistedAuthSession();
      const stillOwnsRequestedSession =
        latestSession?.realm === refreshRealm && latestSession.refreshToken === requestedToken;
      if (!result.ok && !stillOwnsRequestedSession) {
        // Another shared-userData instance advanced the active session while
        // this request was in flight. Its failure cannot expire or delete the
        // newer owner, even when both accounts live in the same realm.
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
        // The credential transaction above preserves the rotated token in its
        // issuing realm, but this process never publishes the incompatible
        // personal identity or activates that realm's business endpoints.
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
        // The replacement token may have been written by another shared-userData
        // instance. Verify / reconcile the account before accepting its access token,
        // otherwise renderer state could still show account A while API calls use B.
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
      // apiFetch 消化了网络错误(status 0 走上面 !ok 分支),这里是本地状态同步异常;
      // 与瞬时失败同等对待:记录并重排,避免刷新链就此断掉。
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

function isRetryableSavedAccountSwitchError(error: unknown): boolean {
  if (!(error instanceof AuthApiError)) return false;
  if (error.code === 'CREDENTIAL_STORE_UNAVAILABLE' || error.code === 'AUTH_FLOW_SUPERSEDED') {
    return false;
  }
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
        // Logout is local-first. Offline/expired remote sessions age out normally.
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
  stopColdStartRecovery();
  const logoutAuthEpoch = authStateEpoch;
  const isLogoutStillCurrent = (expectedAuthEpoch = logoutAuthEpoch): boolean =>
    authStateEpoch === expectedAuthEpoch &&
    currentUser?.id === activeUser.id &&
    activeAuthRealm === currentAuthRealm;
  const assertLogoutStillCurrent = (expectedAuthEpoch = logoutAuthEpoch): void => {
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
      // A damaged tombstone must not make logout discard an otherwise readable
      // aggregate vault. The explicit action below replaces that tombstone
      // while retaining every other saved account.
      savedVault = readAuthAccountVault({ allowUnreadableLogoutTombstones: true });
      savedVaultHasUnreadableLogoutTombstones = true;
    } catch {
      // The active in-memory session is still authoritative for this explicit
      // user action. Replace an unreadable vault with a fresh fail-closed record
      // below instead of making logout depend on decrypting stale saved accounts.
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
      if (isUnavailableSavedAccountError(error)) continue;
      if (isRetryableSavedAccountSwitchError(error)) continue;
      throw error;
    }
  }

  // A concurrent renderer may have completed an account switch while the
  // candidate refreshes above were in flight. Never let this stale logout
  // continue into the terminal local-sign-out path and clear the new owner.
  assertLogoutStillCurrent();

  if (savedVaultWasUnreadable) {
    // The aggregate vault may contain other accounts whose ciphertext is still
    // recoverable later. Never replace that opaque payload with an empty vault;
    // persist only the independent tombstone and then clear local sessions.
    await persistLogoutTombstoneOnly(currentIdentity.accountKey);
  } else {
    await mutateAuthAccountVault(
      (vault) => {
        assertLogoutStillCurrent();
        removedPassport = removeLoggedOutVaultAccount(vault, currentIdentity);
        // Commit the signed-out owner before clearing compatibility records. If the
        // process stops between the writes, cold start must not restore this account.
        vault.signedOutAt = Date.now();
      },
      {
        allowUnreadableLogoutTombstones: savedVaultHasUnreadableLogoutTombstones,
        replaceUnreadableLogoutTombstones: savedVaultHasUnreadableLogoutTombstones,
      },
    );
  }
  assertLogoutStillCurrent();
  removeSafe(AUTH_SESSION_KEY);
  removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);
  removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);
  removeSafe(LEGACY_REFRESH_TOKEN_KEY);
  // The shared projection state machine owns the full teardown and only then
  // publishes the signed-out owner. The bootstrap IPC handler must not wrap a
  // second independent boundary around this transition.
  // Ordinary logout abandons an unconfirmed challenge. Confirmed deletion uses
  // clearLocalSessionAfterAccountDeletion() and intentionally preserves receipt.
  //
  // receipt 也是整机一份:primary 发起账号删除挑战后,passive 一次本地登出就会删掉
  // 它,primary 随后 confirmAccountDeletion() 直接 ACCOUNT_DELETION_RECEIPT_MISSING。
  // 闸门只加在这条隐式路径上——renderer 主动调的显式清理仍照常生效(见
  // clearAccountDeletionReceipt 的注释)。
  clearAccountDeletionReceipt();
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

/**
 * Called on system resume (powerMonitor 'resume' event).
 * If the app JWT is expired or expiring within 5 minutes, trigger a refresh.
 */
export function handleResume(): void {
  if (accessToken === null) return;
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64').toString('utf-8'));
    if (payload.exp * 1000 - Date.now() <= 5 * 60 * 1000) {
      refresh();
    }
  } catch {
    // Invalid JWT format — skip
  }
}

export function dispose(): void {
  stopColdStartRecovery();
  browserAuthorizationSlot.cancelActive();
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  clearReplacementIntegrationReloadTimers();
}
