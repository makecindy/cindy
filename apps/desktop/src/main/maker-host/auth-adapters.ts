import { chatgptAccountIdFromIdToken, chatgptAccountIdFromTokens, currentCodexCredentialGeneration, captureCodexOAuthDispatchProof, parseCodexCredentialGeneration } from './codexCredentialRead.js';
export { chatgptAccountIdFromIdToken, chatgptAccountIdFromTokens } from './codexCredentialRead.js';
import { readCodexLocalAuthState } from './codex-local-auth-state.js';
import { cindyManagedSkillRoots, listCindyManagedSkills } from './managed-skills.js';
import { retainInvalidatedProviderPresentation, retainProviderPresentationAfterAuthChange } from './provider-presentation-store.js';
import { subscriptionAccountKind, subscriptionAccountState } from './subscription-account-auth.js';
import { attachDefaultSubscriptionPool, disconnectSubscriptionPool } from '../subscription-accounts/runtime.js';
import { readPool as readSubscriptionPoolConfig } from '../subscription-accounts/store.js';
import { getCodexHome } from './codex-home-path.js';
export { getCodexHome } from './codex-home-path.js';

import { app, safeStorage } from 'electron';
import { isCodexAccountProvider, codexAccountState, codexAccountHome, prepareCodexAccountHome, parseCodexAccountIdentity } from './codex-account-auth.desktop.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { promises as fsp, existsSync } from 'node:fs';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

import type {
  AgentLoginMode,
  AuthAdapter,
  AuthAdapterOptions,
  AuthLoginOptions,
  AuthState,
} from '@cindy/maker-core';
import { getCachedBinaryStatus, isVettedAgentBinaryPath } from '../agent-binaries/index.js';
import { codexSharedAuthLinkUnavailableReason } from '../../shared/codexAuthReason.js';
import { createLogger } from '../logger.js';
import { codexGlobalSkillsPaths, prepareCodexGlobalSkillsLinks } from './codex-global-skills.js';
import { prepareCodexGlobalRulesCopy } from './codex-global-rules.js';
import { prepareCodexGlobalPluginsBridge } from './codex-global-plugins.js';
import { DESKTOP_CAPABILITY_ROUTING_POLICY } from './capability-routing.js';
import { markClaudeSessionObserved } from './shared-global-skills.js';
import { PreparationCache } from './preparation-cache.js';
import { resolveBundledSystemSkillsRoot } from './built-in-skills.js';
import { createSharedGlobalSkillsPreparation, preparationScope } from './sharedGlobalSkillsPreparationCore.js';
import {
  type CodexAuthLinkBackoff,
  copyCodexAuthSnapshotWithRetry,
  inspectCodexAuthLink,
  reconcileSharedCodexAuth,
  relinkSharedCodexAuth,
  removeLegacyCodexAuthAlias,
  resolveWindowsAclPrincipal,
  codexAuthLinkAcceptanceFor,
  codexAuthPathsShareIdentity,
  codexAuthPathsShareEntry,
} from './codex-auth-link.js';
import { getCodexCliAuthPath, getPreferredSharedCodexAuthPath, getReleaseCodexAuthPath } from './codex-shared-auth.js';
import { haveSameStableFileIdentity } from './localCliCredentialShare.js';
import { codexWorkspaceIdFromTokens, readChatgptIdTokenClaims } from './codex-auth-identity.js';

export { resolveWindowsAclPrincipal } from './codex-auth-link.js';
import {
  CODEX_USER_DISCONNECT_REASON,
  clearInvalidatedSystemCodexAuthMarker,
  currentCodexAuthMarker,
  currentSystemCodexAuthMarker,
  getActiveInvalidatedSystemCodexAuthMarker,
  isDurableDisconnectMarker,
  markerMatchesCurrentSystemCodexAuth,
  readInvalidatedSystemCodexAuthMarker,
  restoreInvalidationStateOnStartup,
  settleInvalidationMarkerAfterLogin,
  shouldSuppressLocalCodexAuth,
  updateInvalidatedSystemCodexAuthMarkerCredentialScope,
  writeInvalidatedSystemCodexAuthMarker,
  writeUnprovenCodexAuthSuppressionMarker,
  type CodexAuthFileFingerprint,
  type InvalidatedSystemCodexAuthMarker,
} from './codex-auth-invalidation.js';
import {
  codexLoginArgs,
  requireCodexOAuthLoginState,
  resolveCodexLoginCleanupPreflight,
  resolveCodexLoginExitState,
  terminateCodexLoginProcess,
} from './codex-auth-state.js';
import {
  CODEX_GATEWAY_ENV_KEY,
  CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY,
} from './codex-gateway-config.desktop.js';
import { CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY, isAnthropicWireModel } from './claude-gateway-config.js';
import { hasClaudeNativeLogin } from './claude-native-auth.js';
import { peekClaudeCliLoginStatus } from './claude-native-cli-status.js';
import { disconnectClaudeNativeLogin, readClaudeNativeLogin } from './claude-native-connection.js';
import { claudeCliNetworkEnv } from './claude-native-cli.desktop.js';
import { ensureLegacyClaudeConfigMigrated } from './claude-legacy-config-migration.js';
import { isAnthropicCompatProxyHandleReady } from './anthropic-compat-proxy-host.js';
import { claudeUpstreamEndpoint } from './runtime-configs.js';
import { getProviderSecretStore } from '../secrets/providerSecretStore.js';
import { getAppCapabilities } from '../appCapabilities.js';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  type ActiveAppSession,
} from '../appSessionState.js';
import { withSharedGlobalSkillProjectionMutation } from '../authBoundaryQuarantine.js';
import {
  bindNativeProviderAuth,
  claimDetectedNativeProviderAuth,
  isNativeProviderAuthBound,
  captureNativeProviderAuthorizationGeneration,
  isNativeProviderAuthRevoked,
  isNativeProviderAuthSelfAuthorized,
  isNativeProviderAuthSharedSystemCredential,
  markNativeProviderAuthSharedSystemCredential,
  migrateLegacyExplicitNativeProviderAuthToInstanceIsolated,
  readExplicitNativeProviderAuthOwner,
  readLegacyExplicitNativeProviderAuthOwner,
  restoreNativeProviderAuthForRecovery,
  unbindNativeProviderAuth,
} from './nativeProviderAuthBinding.js';
import { getGhostSetupChangeBus } from '../cindy-brain/ghostSetupChangeBus.js';

const execFileP = promisify(execFile);
const log = createLogger('auth-adapters');
const assetPrepLog = createLogger('auth-adapters:asset-prep');

const credPathLog = createLogger('auth-adapters:cred-path');

export { CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY } from './claude-gateway-config.js';

const ISOLATED_CODEX_ACCOUNT_HOME_NAME = /^\.codex-cindy-[a-f0-9]{12}-[a-f0-9-]{36}$/;

function isManagedIsolatedCodexAccountHome(configDir: string): boolean {
  const resolved = path.resolve(configDir);
  if (!ISOLATED_CODEX_ACCOUNT_HOME_NAME.test(path.basename(resolved))) return false;
  if (resolved === path.resolve(os.homedir(), '.codex')) return false;
  try {
    if (fs.lstatSync(resolved, { bigint: true }).isSymbolicLink()) return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  return true;
}

function getSystemCodexAuthPath(): string {
  return getPreferredSharedCodexAuthPath(getActiveAppSession().dataOwnerId);
}

async function readCodexAccountId(authPath: string): Promise<string | null> {
  try {
    const raw = await fsp.readFile(authPath, 'utf-8');
    return codexAccountIdFromAuthJson(raw);
  } catch {
  }
  return null;
}

function codexAccountIdFromAuthJson(raw: string): string | null {
  try {
    const obj = JSON.parse(raw) as { tokens?: { account_id?: unknown; id_token?: unknown } };
    return codexWorkspaceIdFromTokens(obj.tokens);
  } catch {
  }
  return null;
}

type CodexRecoveryVerificationProof = {
  ownerScopeKey: string;
  reason: string;
  credentialScope: NonNullable<AuthState['credentialScope']>;
  markerPersistence: 'persisted' | 'memory-only';
  markerFingerprint: string;
  credentialSha256: string;
  accountId: string | null;
};

function readCodexRecoveryCredentialProof(
  authPath: string,
): Pick<CodexRecoveryVerificationProof, 'credentialSha256' | 'accountId'> | null {
  try {
    const raw = fs.readFileSync(authPath, 'utf-8');
    return {
      credentialSha256: createHash('sha256').update(raw).digest('hex'),
      accountId: codexAccountIdFromAuthJson(raw),
    };
  } catch {
    return null;
  }
}

function readCodexOneShotCredsFromDisk(providerId?: string): { accessToken: string; accountId: string } | null {
  const independent = !!providerId && providerId !== 'openai';
  if (independent ? !codexAccountState(providerId!).authenticated : !isNativeProviderAuthBound('openai')) return null;
  try {
    const codexHome = independent ? codexAccountHome(providerId!) : getCodexHome();
    const authPath = path.join(codexHome, 'auth.json');
    if (!independent && shouldSuppressLocalCodexAuth(codexHome, authPath)) return null;
    const raw = fs.readFileSync(authPath, 'utf-8');
    const obj = JSON.parse(raw) as {
      tokens?: { access_token?: unknown; account_id?: unknown; id_token?: unknown };
    };
    const accessToken = obj.tokens?.access_token;
    if (typeof accessToken !== 'string' || accessToken.length === 0) return null;
    let accountId: string | null =
      typeof obj.tokens?.account_id === 'string' && obj.tokens.account_id.length > 0
        ? obj.tokens.account_id
        : null;
    if (!accountId && typeof obj.tokens?.id_token === 'string') {
      accountId = chatgptAccountIdFromIdToken(obj.tokens.id_token);
    }
    if (!accountId) return null;
    return { accessToken, accountId };
  } catch {
    return null;
  }
}

export { haveSameStableFileIdentity };

function pathsReferToSameFileSync(left: string, right: string): boolean {
  return haveSameStableFileIdentity(
    fs.statSync(left, { bigint: true }),
    fs.statSync(right, { bigint: true }),
  );
}

async function pathsReferToSameFile(left: string, right: string): Promise<boolean> {
  const [leftStat, rightStat] = await Promise.all([
    fsp.stat(left, { bigint: true }),
    fsp.stat(right, { bigint: true }),
  ]);
  return haveSameStableFileIdentity(leftStat, rightStat);
}

function detectCodexCredentialScope(codexHome: string): NonNullable<AuthState['credentialScope']> {
  try {
    const localAuth = path.join(codexHome, 'auth.json');
    if (!existsSync(localAuth)) return 'unknown';
    const systemAuth = getSystemCodexAuthPath();
    if (existsSync(systemAuth) && pathsReferToSameFileSync(localAuth, systemAuth)) {
      return 'system-shared';
    }
    if (isNativeProviderAuthBound('openai')) {
      if (isNativeProviderAuthSharedSystemCredential('openai')) return 'system-shared';
      if (isNativeProviderAuthSelfAuthorized('openai')) return 'instance-isolated';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

function detectFinalizedCodexLoginCredentialScope(
  codexHome: string,
): NonNullable<AuthState['credentialScope']> {
  try {
    if (pathsReferToSameFileSync(path.join(codexHome, 'auth.json'), getSystemCodexAuthPath())) {
      return 'system-shared';
    }
  } catch {
  }
  return 'instance-isolated';
}

async function removeDesktopCodexModelsCache(codexHome: string): Promise<boolean> {
  const cachePath = path.join(codexHome, 'models_cache.json');
  try {
    await fsp.rm(cachePath, { force: true });
  } catch (err) {
    credPathLog.warn('remove stale Codex models_cache.json failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return !existsSync(cachePath);
}

export async function clearCodexAuthBoundaryStateBeforeLogin(
  codexHome: string = getCodexHome(),
  options?: { forceRemoveAuth?: boolean },
): Promise<boolean> {
  const authPath = path.join(codexHome, 'auth.json');
  if (options?.forceRemoveAuth || shouldSuppressLocalCodexAuth(codexHome, authPath)) {
    try {
      await fsp.rm(authPath, { force: true });
    } catch (err) {
      credPathLog.warn('remove suppressed Codex auth.json before login failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const authReady = options?.forceRemoveAuth
    ? !existsSync(authPath)
    : !shouldSuppressLocalCodexAuth(codexHome, authPath);
  const cacheReady = await removeDesktopCodexModelsCache(codexHome);
  return authReady && cacheReady;
}

async function tightenAclWindows(file: string): Promise<void> {
  const principal = resolveWindowsAclPrincipal();
  try {
    await execFileP('icacls', [file, '/grant:r', `${principal}:F`]);
    await execFileP('icacls', [file, '/inheritance:r']);
  } catch (err) {
    credPathLog.warn('icacls failed', { file, error: (err as Error).message });
  }
}

const CODEX_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

export function readOwnerScopedXdGatewayKey(): string | null {
  return getProviderSecretStore().get('xd');
}

export function readClaudeApiKey(): string | null {
  if (!getAppCapabilities().canUseCindyGateway) return null;
  return readOwnerScopedXdGatewayKey();
}

const CLAUDE_CLI_STATUS_MAX_AGE_MS = 60_000;

async function claudeNativeLoginState(): Promise<AuthState> {
  const login = await readClaudeNativeLogin(
    peekClaudeCliLoginStatus() !== null
      ? { maxAgeMs: CLAUDE_CLI_STATUS_MAX_AGE_MS, staleWhileRevalidate: true }
      : { maxAgeMs: CLAUDE_CLI_STATUS_MAX_AGE_MS },
  );
  return login
    ? { authenticated: true, identity: 'Claude.ai · OAuth', authSource: 'oauth' }
    : { authenticated: false, errorReason: 'no_oauth' };
}

function claudeSubscriptionServesModel(model: string | undefined): boolean {
  return model === undefined || isAnthropicWireModel(model);
}

export class DesktopClaudeAuthAdapter implements AuthAdapter {
  private readonly sharedGlobalSkills = createSharedGlobalSkillsPreparation({
    preparationScope,
    bundledSystemSkillsRoot: () => resolveBundledSystemSkillsRoot({
      isPackaged: app.isPackaged,
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
    }),
    userDataDir: () => app.getPath('userData'),
    appDataDir: () => app.getPath('appData'),
  });

  private onInvalidatedBroadcast?: (reason: string) => void;

  setOnInvalidatedBroadcast(cb: (reason: string) => void): void {
    this.onInvalidatedBroadcast = cb;
  }

  async invalidate(reason: string): Promise<void> {
    log.warn('claude auth invalidated', { reason });
    const presentation = retainInvalidatedProviderPresentation('anthropic');
    if (this.onInvalidatedBroadcast) {
      try {
        this.onInvalidatedBroadcast(reason);
      } catch (e) {
        log.warn('onInvalidatedBroadcast threw', { error: (e as Error).message });
      }
    }
    await presentation;
  }

  async ensureSharedGlobalSkills(): Promise<void> {
    await this.sharedGlobalSkills.ensureSharedGlobalSkills();
  }

  async getState(options?: AuthAdapterOptions): Promise<AuthState> {
    if (options?.nativeSubscriptionAccount && options.providerId === 'openai' && !isAnthropicCompatProxyHandleReady())
      return { authenticated: false, errorReason: 'proxy_not_ready' };
    if (options?.nativeSubscriptionAccount) return options.nativeSubscriptionAccount.readState();
    if (options?.providerId && subscriptionAccountKind(options.providerId)) {
      if (!isAnthropicCompatProxyHandleReady()) {
        return { authenticated: false, errorReason: 'proxy_not_ready' };
      }
      return subscriptionAccountState(options.providerId);
    }
    if (!safeStorage.isEncryptionAvailable()) {
      return { authenticated: false, errorReason: 'no_encryption' };
    }
    if (options?.credentialMode === 'gateway-key') {
      const apiKey = readClaudeApiKey();
      return apiKey
        ? { authenticated: true, identity: 'API Key · Cindy AI', authSource: 'api-key' }
        : { authenticated: false, errorReason: 'no_key' };
    }
    if (options?.credentialMode === 'provider-oauth') {
      if (!isAnthropicCompatProxyHandleReady()) {
        return { authenticated: false, errorReason: 'proxy_not_ready' };
      }
      return { authenticated: true, identity: 'Provider · Proxy', authSource: 'api-key' };
    }
    if (options?.credentialMode === 'oauth-bearer') {
      return claudeNativeLoginState();
    }
    if (readClaudeApiKey()) return { authenticated: true };
    const native = await claudeNativeLoginState();
    if (!native.authenticated) return { authenticated: false, errorReason: 'no_key' };
    return claudeSubscriptionServesModel(options?.model) ? native : { authenticated: true };
  }

  async triggerLogin(): Promise<AuthState> {
    throw new Error('use renderer (useApiKey / Claude Code login in Settings) to trigger Claude login');
  }

  async logout(): Promise<void> {
    if (readSubscriptionPoolConfig('anthropic') || isNativeProviderAuthBound('anthropic') || isNativeProviderAuthRevoked('anthropic')) {
      await disconnectSubscriptionPool('anthropic');
      await disconnectClaudeNativeLogin();
      return;
    }
    const removed = getProviderSecretStore().remove('xd');
    if (!removed.success) {
      throw new Error(`failed to remove XD gateway key: ${removed.error ?? 'unknown'}`);
    }
    getGhostSetupChangeBus().emitAll({
      source: 'host_config',
      ref: 'model-provider',
    });
  }

  async getAuthEnv(options?: AuthAdapterOptions): Promise<Record<string, string>> {
    markClaudeSessionObserved();
    if (options?.nativeSubscriptionAccount) {
      const account = options.nativeSubscriptionAccount;
      account.assertCurrent();
      await this.ensureSharedGlobalSkills();
      account.assertCurrent();
      return { ...(await claudeCliNetworkEnv()), ...(!account.defaultProfile ? { CLAUDE_CONFIG_DIR: account.configDir } : {}) };
    }
    await this.ensureSharedGlobalSkills();
    const env: Record<string, string> = {};
    if (options?.providerId && subscriptionAccountKind(options.providerId) === 'claude') {
    } else if (options?.credentialMode === 'gateway-key') {
      const apiKey = readClaudeApiKey();
      if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
    } else if (options?.credentialMode === 'provider-oauth') {
      env.ANTHROPIC_API_KEY = CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY;
    } else if (options?.credentialMode === 'oauth-bearer') {
      Object.assign(env, await claudeCliNetworkEnv());
    } else {
      const apiKey = readClaudeApiKey();
      if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
      else if (hasClaudeNativeLogin()) {
        if (claudeSubscriptionServesModel(options?.model)) Object.assign(env, await claudeCliNetworkEnv());
        else env.ANTHROPIC_API_KEY = CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY;
      }
    }
    await ensureLegacyClaudeConfigMigrated();
    return env;
  }

  async getOneShotAuth(): Promise<{ apiKey: string; baseURL?: string } | null> {
    if (!hasClaudeNativeLogin()) return null;
    const apiKey = readClaudeApiKey();
    if (!apiKey) return null;
    return { apiKey, baseURL: claudeUpstreamEndpoint() };
  }

}

type PendingCodexLogin = {
  mode: AgentLoginMode;
  promise: Promise<AuthState>;
  progressListeners: Set<NonNullable<AuthLoginOptions['onProgress']>>;
  progressHistory: string[];
  progressHistoryChars: number;
  cancelled: boolean;
};

type CodexDisconnectIntent = {
  ownerScopeKey: string;
  explicitRequested: boolean;
  invalidationMarkerCommitted: boolean;
  explicitBoundaryCommitted: boolean;
  acceptingIntent: boolean;
  devReadOnly: boolean;
};

const MAX_COALESCED_LOGIN_PROGRESS_CHARS = 64 * 1024;
const ISOLATED_AUTH_LAUNCH_PROOF_FILE = '.isolated-auth-launch-proof.json';
const MAX_ISOLATED_AUTH_PROOF_BYTES = 4096;
const MAX_ISOLATED_AUTH_PROOF_TTL_MS = 10 * 60_000;

function canonicalizeIsolatedAuthProofDir(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

function consumeIsolatedAuthLaunchProof(): boolean {
  const expectedNonce = process.env.XDT_ISOLATED_AUTH_PROOF;
  delete process.env.XDT_ISOLATED_AUTH_PROOF;
  if (!expectedNonce || !/^[a-f0-9]{64}$/.test(expectedNonce)) return false;
  const userDataDir = app.getPath('userData');
  const proofPath = path.join(userDataDir, ISOLATED_AUTH_LAUNCH_PROOF_FILE);
  try {
    const stat = fs.lstatSync(proofPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_ISOLATED_AUTH_PROOF_BYTES) {
      return false;
    }
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) return false;
    if (process.getuid && stat.uid !== process.getuid()) return false;
    const proof = JSON.parse(fs.readFileSync(proofPath, 'utf8')) as Record<string, unknown>;
    const nonce = typeof proof.nonce === 'string' ? proof.nonce : '';
    const expected = Buffer.from(expectedNonce, 'hex');
    const actual = /^[a-f0-9]{64}$/.test(nonce) ? Buffer.from(nonce, 'hex') : Buffer.alloc(0);
    const now = Date.now();
    return (
      actual.length === expected.length &&
      timingSafeEqual(actual, expected) &&
      proof.version === 1 &&
      proof.profileKind === 'isolated-sandbox' &&
      proof.epoch === 1 &&
      proof.isolationName === (process.env.XDT_ISOLATED_NAME ?? '') &&
      typeof proof.userDataDir === 'string' &&
      canonicalizeIsolatedAuthProofDir(proof.userDataDir) ===
        canonicalizeIsolatedAuthProofDir(userDataDir) &&
      typeof proof.issuedAtMs === 'number' &&
      typeof proof.expiresAtMs === 'number' &&
      proof.issuedAtMs <= now &&
      proof.expiresAtMs >= now &&
      proof.expiresAtMs - proof.issuedAtMs <= MAX_ISOLATED_AUTH_PROOF_TTL_MS
    );
  } catch {
    return false;
  } finally {
    try {
      fs.unlinkSync(proofPath);
    } catch {
    }
  }
}

export class DesktopCodexAuthAdapter implements AuthAdapter {
  private currentLoginProc: ChildProcess | null = null;
  private pendingLogin: PendingCodexLogin | null = null;
  private logoutOperation: Promise<void> | null = null;
  private logoutIntent: CodexDisconnectIntent | null = null;
  private loginAborted = false;
  private loginCancellationOpen = false;
  private onLogoutSuccess?: () => void | Promise<void>;

  private onLoginSuccess?: () => void | Promise<void>;

  private onInvalidatedBroadcast?: (
    reason: string,
    credentialScope: NonNullable<AuthState['credentialScope']>,
    oauthWritesBlocked?: boolean,
  ) => void | Promise<void>;

  private onOAuthBindingClaimed?: () => void | Promise<void>;
  private oauthInvalidatedReason: string | null = null;
  private oauthInvalidatedCredentialScope: AuthState['credentialScope'] = undefined;
  private oauthRecoveryRequiredReason: string | null = null;
  private oauthRecoveryCredentialScope: AuthState['credentialScope'] = undefined;
  private suppressSystemCodexReconcile = false;
  private lastOrphanRepair: NonNullable<AuthState['credentialDiagnostics']>['orphanRepair'] =
    'none';
  private devReadOnlyDetached = false;
  private memoryOnlyInvalidatedSystemCredential: InvalidatedSystemCodexAuthMarker | null = null;
  private devOAuthWriteOverrideWarned = false;
  private isolatedAuthSanitized = false;
  private isolatedAuthLaunchProofTrusted: boolean | null = null;
  private lastKnownCodexCredentialScope: AuthState['credentialScope'] = undefined;
  private sharedAuthLinkUnavailable = false;
  private linkBackoff?: CodexAuthLinkBackoff;

  private readonly pendingAssetsPrep = new PreparationCache(0);

  private readonly listingSkillsPrep = new PreparationCache(60_000);

  private pendingReconcile: Promise<void> | null = null;

  private pendingReconcileIgnoresBackoff = false;

  private invalidationMarkerLoaded = false;

  private get codexHome(): string {
    return getCodexHome();
  }

  private trustedDevOAuthWriteOverride(): boolean {
    const declared =
      !app.isPackaged &&
      process.env.XDT_ISOLATED === '1' &&
      process.env.XDT_ISOLATED_AUTH === '1' &&
      process.env.XDT_USER_DATA_DIR_EPOCH === '1' &&
      process.env.XDT_ALLOW_DEV_OAUTH_WRITE === '1';
    if (!declared) return false;
    this.isolatedAuthLaunchProofTrusted ??= consumeIsolatedAuthLaunchProof();
    return this.isolatedAuthLaunchProofTrusted;
  }

  private devOAuthWritesBlocked(): boolean {
    return !app.isPackaged && !this.trustedDevOAuthWriteOverride();
  }

  private shouldSnapshotReleaseCodexAuth(systemAuth: string, myAuth: string): boolean {
    if (!this.devOAuthWritesBlocked()) return false;
    if (!codexAuthPathsShareEntry(systemAuth, getReleaseCodexAuthPath())) return false;
    return !codexAuthPathsShareEntry(systemAuth, myAuth);
  }

  private warnDevOAuthWriteOverride(action: string): void {
    if (!this.trustedDevOAuthWriteOverride()) return;
    if (this.devOAuthWriteOverrideWarned) return;
    this.devOAuthWriteOverrideWarned = true;
    log.warn(`DEV OAUTH WRITE OVERRIDE ENABLED (${action}): local ChatGPT/Codex login can change`);
  }

  private ensureInvalidationMarkerLoaded(): void {
    if (this.invalidationMarkerLoaded) return;
    this.invalidationMarkerLoaded = true;
    const restored = restoreInvalidationStateOnStartup(
      this.codexHome,
      getSystemCodexAuthPath(),
      path.join(this.codexHome, 'auth.json'),
    );
    this.suppressSystemCodexReconcile = restored.suppressReconcile;
    this.oauthInvalidatedReason = restored.invalidatedReason;
    this.oauthInvalidatedCredentialScope = restored.invalidatedReason
      ? (restored.credentialScope ?? 'unknown')
      : undefined;
    this.oauthRecoveryRequiredReason = restored.recoveryRequiredReason ?? null;
    this.oauthRecoveryCredentialScope = restored.recoveryRequiredReason
      ? (restored.credentialScope ?? 'unknown')
      : undefined;
    if (restored.credentialScope && restored.credentialScope !== 'unknown') {
      this.lastKnownCodexCredentialScope = restored.credentialScope;
    }
    if (!this.suppressSystemCodexReconcile && isNativeProviderAuthRevoked('openai')) {
      this.suppressSystemCodexReconcile = true;
    }
  }

  warmUp(): Promise<void> {
    this.ensureInvalidationMarkerLoaded();
    return this.reconcileWithSystemCodex().catch(() => undefined);
  }

  private reconcileWithSystemCodex(options?: {
    allowCurrentLogin?: boolean;
    ignoreBackoff?: boolean;
  }): Promise<void> {
    if (!options?.allowCurrentLogin && (this.pendingLogin || this.loginCancellationOpen)) {
      return Promise.resolve();
    }
    const ignoreBackoff = options?.ignoreBackoff === true;
    if (this.pendingReconcile) {
      if (!ignoreBackoff || this.pendingReconcileIgnoresBackoff) {
        return this.pendingReconcile;
      }
      const inflight = this.pendingReconcile;
      return inflight.catch(() => undefined).then(() => this.reconcileWithSystemCodex(options));
    }
    const sessionAtStart = getActiveAppSession();
    this.pendingReconcileIgnoresBackoff = ignoreBackoff;
    const run = this.runReconcileWithSystemCodex({ ignoreBackoff })
      .then((reconciledReleaseSnapshot) =>
        this.claimDetectedCodexOAuthBinding(sessionAtStart, reconciledReleaseSnapshot),
      )
      .finally(() => {
        if (this.pendingReconcile === run) {
          this.pendingReconcile = null;
          this.pendingReconcileIgnoresBackoff = false;
        }
      });
    this.pendingReconcile = run;
    return run;
  }

  private claimDetectedCodexOAuthBinding(
    sessionAtStart: ActiveAppSession,
    markSharedSystemCredential = false,
  ): void {
    if (this.pendingLogin || this.loginCancellationOpen) return;
    const authPath = path.join(this.codexHome, 'auth.json');
    if (
      this.devOAuthWritesBlocked() &&
      codexAuthPathsShareEntry(getSystemCodexAuthPath(), authPath)
    ) {
      return;
    }
    const session = getActiveAppSession();
    if (isAppSessionBoundaryPending()) return;
    if (
      session.generation !== sessionAtStart.generation ||
      session.dataOwnerId !== sessionAtStart.dataOwnerId
    ) {
      return;
    }
    if (this.oauthInvalidatedReason) return;
    if (shouldSuppressLocalCodexAuth(this.codexHome, authPath)) return;
    const recoveryMarker = readInvalidatedSystemCodexAuthMarker(this.codexHome);
    const recoveryOwnerId =
      recoveryMarker?.credentialScope === 'system-shared' &&
      typeof recoveryMarker.recoveryOwnerId === 'string'
        ? recoveryMarker.recoveryOwnerId
        : null;
    let claimed = false;
    try {
      if (recoveryOwnerId) {
        if (
          getActiveInvalidatedSystemCodexAuthMarker(
            this.codexHome,
            getSystemCodexAuthPath(),
            path.join(this.codexHome, 'auth.json'),
          ) !== null
        ) {
          return;
        }
        claimed = restoreNativeProviderAuthForRecovery('openai', recoveryOwnerId, () =>
          this.hasCodexOAuthLoginUnbound(),
        );
        if (claimed) {
          log.info('renewed shared Codex OAuth credential restored to invalidated owner');
        }
      } else {
        claimed = claimDetectedNativeProviderAuth('openai', () => this.hasCodexOAuthLoginUnbound());
        if (claimed) log.info('codex OAuth credential auto-bound to current owner after reconcile');
      }
    } catch (err) {
      log.warn('codex OAuth binding claim failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (!claimed) return;
    if (markSharedSystemCredential) {
      try {
        markNativeProviderAuthSharedSystemCredential('openai');
      } catch (err) {
        log.warn('codex OAuth shared credential provenance mark failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    try {
      const result = this.onOAuthBindingClaimed?.();
      if (result) {
        void result.catch?.((err: unknown) => {
          log.warn('codex OAuth binding claim follow-up failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    } catch (err) {
      log.warn('codex OAuth binding claim follow-up threw', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async reconcileWithSystemCodexAfterLogin(): Promise<void> {
    const inflight = this.pendingReconcile;
    if (inflight) await inflight.catch(() => undefined);
    this.linkBackoff = undefined;
    await this.reconcileWithSystemCodex();
  }

  private async runReconcileWithSystemCodex(options?: { ignoreBackoff?: boolean }): Promise<boolean> {
    const previous = this.linkBackoff;
    this.linkBackoff = undefined;
    this.sharedAuthLinkUnavailable = false;
    if (!app.isPackaged && process.env.XDT_ISOLATED_AUTH === '1') {
      if (!this.trustedDevOAuthWriteOverride()) {
        log.warn('isolated-auth: ignored untrusted cleanup request');
        return false;
      }
      if (this.isolatedAuthSanitized) return false;
      const isolatedMyAuth = path.join(this.codexHome, 'auth.json');
      try {
        await fsp.rm(isolatedMyAuth, { force: true });
        this.isolatedAuthSanitized = true;
        log.info('isolated-auth: removed local Codex auth so sandbox starts clean');
      } catch (err) {
        log.warn('isolated-auth: failed to remove local Codex auth', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return false;
    }
    this.ensureInvalidationMarkerLoaded();
    const reconcileOwner = getActiveAppSession();
    const systemAuth = getSystemCodexAuthPath();
    const myAuth = path.join(this.codexHome, 'auth.json');

    const marker = this.suppressSystemCodexReconcile
      ? readInvalidatedSystemCodexAuthMarker(this.codexHome)
      : null;
    const markerActive = this.suppressSystemCodexReconcile
      ? !marker ||
        !!getActiveInvalidatedSystemCodexAuthMarker(this.codexHome, systemAuth, myAuth)
      : false;

    if (!existsSync(systemAuth)) return false;

    if (markerActive) {
      if (!this.devOAuthWritesBlocked() && marker && !marker.unprovenCredentialAttribution) {
        removeLegacyCodexAuthAlias(systemAuth, myAuth);
      }
      return false;
    }
    if (this.suppressSystemCodexReconcile) {
      this.suppressSystemCodexReconcile = false;
      this.oauthInvalidatedReason = null;
      this.oauthInvalidatedCredentialScope = undefined;
      this.oauthRecoveryRequiredReason = marker?.reason ?? null;
      this.oauthRecoveryCredentialScope = marker?.credentialScope ?? 'unknown';
    }

    if (codexAuthPathsShareEntry(systemAuth, myAuth)) {
      this.lastKnownCodexCredentialScope = 'system-shared';
      return false;
    }

    const topology = await inspectCodexAuthLink(systemAuth, myAuth);
    if (topology.healthy && topology.linkType === 'hardlink') {
      markNativeProviderAuthSharedSystemCredential('openai');
    }
    if (topology.healthy && topology.linkType === 'symlink') {
      if (this.shouldSnapshotReleaseCodexAuth(systemAuth, myAuth)) {
        const snapshot = await copyCodexAuthSnapshotWithRetry(systemAuth, myAuth);
        if (snapshot.kind === 'copied') {
          markNativeProviderAuthSharedSystemCredential('openai');
          this.lastKnownCodexCredentialScope = 'system-shared';
          log.info('codex auth.json detached into a read-only Release snapshot');
        } else {
          credPathLog.warn('failed to detach Release auth snapshot; shared link left intact', {
            error: snapshot.error?.message,
          });
          throw snapshot.error ?? new Error('Failed to detach Release auth snapshot');
        }
        return true;
      }
      this.lastKnownCodexCredentialScope = 'system-shared';
      return false;
    }

    const hasLocalEntry = topology.linkType !== 'missing';
    const wasSharedLegacyCredential =
      topology.linkType === 'file' &&
      isNativeProviderAuthSharedSystemCredential('openai');
    const explicitIsolatedOwner =
      topology.linkType === 'file' && !wasSharedLegacyCredential
        ? readExplicitNativeProviderAuthOwner('openai')
        : null;
    const legacyExplicitOwner =
      topology.linkType === 'file' && !wasSharedLegacyCredential && !explicitIsolatedOwner
        ? readLegacyExplicitNativeProviderAuthOwner('openai')
        : null;
    if (explicitIsolatedOwner) {
      log.info('keeping explicitly authorized instance-isolated Codex auth', {
        ownerMatchesActive: explicitIsolatedOwner === getActiveAppSession().dataOwnerId,
      });
      return false;
    }

    const sysAccount = await readCodexAccountId(systemAuth);
    if (!sysAccount && topology.linkType !== 'hardlink') return false;

    const myAccount = hasLocalEntry ? await readCodexAccountId(myAuth) : null;
    if (legacyExplicitOwner && myAccount && myAccount !== sysAccount) {
      const migrated = migrateLegacyExplicitNativeProviderAuthToInstanceIsolated(
        'openai',
        legacyExplicitOwner,
      );
      log.info('keeping account-distinct legacy explicit Codex auth', {
        provenanceMigrated: migrated,
        ownerMatchesActive: legacyExplicitOwner === getActiveAppSession().dataOwnerId,
      });
      return false;
    }

    if (
      process.platform === 'win32' && topology.linkType === 'file' &&
      !this.shouldSnapshotReleaseCodexAuth(systemAuth, myAuth)
    ) {
      if (legacyExplicitOwner) {
        migrateLegacyExplicitNativeProviderAuthToInstanceIsolated('openai', legacyExplicitOwner);
      }
      return false;
    }

    if (this.pendingLogin || this.loginCancellationOpen) return false;

    const warnOrphanRepairCandidate = () => {
      credPathLog.warn('unproven Codex auth is an orphan repair candidate', {
        linkType: topology.linkType,
        accountMatch: myAccount ? myAccount === sysAccount : 'unknown',
        dryRunCandidate: true,
      });
    };

    await fsp.mkdir(this.codexHome, { recursive: true }).catch(() => undefined);
    if (this.shouldSnapshotReleaseCodexAuth(systemAuth, myAuth)) {
      const authorization = captureNativeProviderAuthorizationGeneration('openai');
      const revoked = isNativeProviderAuthRevoked('openai');
      let authorizationChanged = false;
      const assertCurrent = () => {
        const owner = getActiveAppSession();
        if (isAppSessionBoundaryPending() || owner.dataOwnerId !== reconcileOwner.dataOwnerId
          || owner.generation !== reconcileOwner.generation
          || this.pendingLogin || this.loginCancellationOpen
          || authorization !== captureNativeProviderAuthorizationGeneration('openai')
          || revoked !== isNativeProviderAuthRevoked('openai')
          || getSystemCodexAuthPath() !== systemAuth
          || !this.shouldSnapshotReleaseCodexAuth(systemAuth, myAuth)
          || getActiveInvalidatedSystemCodexAuthMarker(this.codexHome, systemAuth, myAuth)) {
          authorizationChanged = true;
          throw new Error('Release auth snapshot authorization changed');
        }
      };
      const snapshot = await copyCodexAuthSnapshotWithRetry(
        systemAuth, myAuth, process.platform, undefined, assertCurrent,
      );
      if (snapshot.kind === 'copied') assertCurrent();
      const unprovenOrphanReplacement =
        hasLocalEntry &&
        !topology.healthy &&
        !wasSharedLegacyCredential &&
        !authorizationChanged &&
        !snapshot.unchanged;
      if (unprovenOrphanReplacement) {
        warnOrphanRepairCandidate();
        this.lastOrphanRepair = snapshot.kind === 'copied' ? 'relinked' : 'failed';
      }
      if (snapshot.kind === 'copied') {
        markNativeProviderAuthSharedSystemCredential('openai');
        this.lastKnownCodexCredentialScope = 'system-shared';
        if (!snapshot.unchanged) log.info('codex auth.json copied from Release login for read-only Dev use');
      } else {
        credPathLog.warn('Release auth snapshot failed, auth.json left intact', {
          error: snapshot.error?.message,
        });
        throw snapshot.error ?? new Error('Failed to copy Release auth snapshot');
      }
      return true;
    }
    if (hasLocalEntry) {
      warnOrphanRepairCandidate();
    }
    const { kind, error, linkType, backoff, deferred } = await reconcileSharedCodexAuth(
      systemAuth, myAuth, topology, reconcileOwner.generation, previous,
      options?.ignoreBackoff ? { ignoreBackoff: true } : undefined,
    );
    this.linkBackoff = backoff;
    if (hasLocalEntry && !topology.healthy) {
      this.lastOrphanRepair = kind === 'linked' ? 'relinked' : 'failed';
    }
    switch (kind) {
      case 'same-entry':
        this.lastKnownCodexCredentialScope = 'system-shared';
        break;
      case 'linked':
        this.lastKnownCodexCredentialScope = 'system-shared';
        log.info('codex auth.json linked with shared OpenAI login', { linkType });
        break;
      case 'link-unsupported':
        if (!deferred) {
          credPathLog.warn('shared OpenAI auth link unavailable; use independent login', {
            error: error?.message,
          });
        }
        this.sharedAuthLinkUnavailable = true;
        break;
      case 'swap-failed-intact':
        credPathLog.warn('reconcile swap failed, auth.json left intact', { error: error?.message });
        break;
      case 'recovered':
        credPathLog.warn('reconcile swap failed but auth.json recovered from shared source', {
          error: error?.message,
        });
        break;
      case 'lost':
        credPathLog.error('reconcile swap failed and auth.json lost; user must re-login', {
          error: error?.message,
        });
        break;
    }
    return false;
  }

  async ensureGlobalCodexAssets(home = this.codexHome, sourceCodexHome?: string): Promise<void> {
    const scope = preparationScope();
    await this.pendingAssetsPrep.ensure(JSON.stringify([scope.key, home, sourceCodexHome]), async () => {
      const [skillsResult, pluginsResult] = await Promise.allSettled([
        this.runEnsureGlobalCodexSkills(scope.ownerId, home, sourceCodexHome),
        this.runEnsureGlobalCodexPlugins(home, sourceCodexHome),
      ]);
      if (skillsResult.status === 'rejected') throw skillsResult.reason;
      if (pluginsResult.status === 'rejected') throw pluginsResult.reason;
      return true;
    });
  }

  async ensureGlobalCodexSkillsForListing(): Promise<void> {
    const scope = preparationScope();
    await desktopClaudeAuthAdapter.ensureSharedGlobalSkills();
    const paths = codexGlobalSkillsPaths(this.codexHome);
    const [managedSkills, dirStamps] = await Promise.all([
      listCindyManagedSkills(),
      Promise.all([
        { dir: paths.skillsDir, followSymlink: false },
        { dir: paths.legacyCodexSkillsDir, followSymlink: true },
        { dir: paths.sharedAgentsSkillsDir, followSymlink: true },
      ].map(async ({ dir, followSymlink }) => {
        try {
          const stat = followSymlink
            ? await fsp.stat(dir, { bigint: true })
            : await fsp.lstat(dir, { bigint: true });
          return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
        } catch {
          return null;
        }
      })),
    ]);
    const key = JSON.stringify([
      scope.key,
      paths.codexHome,
      dirStamps,
      managedSkills.map((skill) => [skill.claudeCommandName, skill.path ?? null]),
    ]);
    await this.listingSkillsPrep.ensure(key, async () => {
      const outcome = await withSharedGlobalSkillProjectionMutation(scope.ownerId, async () =>
        prepareCodexGlobalSkillsLinks(this.codexHome, {
          managedRoots: await cindyManagedSkillRoots(),
          appDataDir: app.getPath('appData') || undefined,
          managedSkills,
        }),
      );
      for (const warning of outcome.warnings) {
        assetPrepLog.warn('Codex global asset warning', { asset: 'skills', warning });
      }
      return outcome.warnings.length === 0 && scope.current();
    });
  }

  private async runEnsureGlobalCodexSkills(ownerId: string | null, home: string, sourceCodexHome?: string): Promise<boolean> {
    await desktopClaudeAuthAdapter.ensureSharedGlobalSkills();

    const [skillsOutcome, rulesOutcome] = await Promise.all([
      withSharedGlobalSkillProjectionMutation(ownerId, async () =>
        prepareCodexGlobalSkillsLinks(home, {
          sourceCodexHome,
          managedRoots: await cindyManagedSkillRoots(),
          appDataDir: app.getPath('appData') || undefined,
          managedSkills: await listCindyManagedSkills(),
        }),
      ).then(
        (r) => ({ ok: true as const, label: 'skills' as const, warnings: r.warnings }),
        (err: Error) => ({ ok: false as const, label: 'skills' as const, err }),
      ),
      prepareCodexGlobalRulesCopy(home, { sourceCodexHome }).then(
        (r) => ({ ok: true as const, label: 'rules' as const, warnings: r.warnings }),
        (err: Error) => ({ ok: false as const, label: 'rules' as const, err }),
      ),
    ]);

    const outcomes = [skillsOutcome, rulesOutcome];
    if (!skillsOutcome.ok) throw skillsOutcome.err;
    for (const outcome of outcomes) {
      if (!outcome.ok) {
        assetPrepLog.warn('prepare Codex global asset failed', {
          asset: outcome.label,
          error: outcome.err.message,
        });
        continue;
      }
      for (const warning of outcome.warnings) {
        assetPrepLog.warn('Codex global asset warning', { asset: outcome.label, warning });
      }
    }
    return outcomes.every((outcome) => outcome.ok && outcome.warnings.length === 0);
  }

  private async runEnsureGlobalCodexPlugins(home: string, sourceCodexHome?: string): Promise<void> {
    const pluginsOutcome = await prepareCodexGlobalPluginsBridge(home, {
      sourceCodexHome,
      capabilityRouting: DESKTOP_CAPABILITY_ROUTING_POLICY,
    }).then(
      (r) => ({ ok: true as const, warnings: r.warnings, routingFailures: r.routingFailures }),
      (err: Error) => ({ ok: false as const, err }),
    );
    if (pluginsOutcome.ok) {
      for (const warning of pluginsOutcome.warnings) {
        assetPrepLog.warn('Codex global asset warning', { asset: 'plugins', warning });
      }
    }
    if (!pluginsOutcome.ok) {
      throw new Error(
        `Cannot start Codex safely because Cindy could not inspect downstream plugin capabilities: ${pluginsOutcome.err.message}`,
      );
    }
    if (pluginsOutcome.ok && pluginsOutcome.routingFailures.length > 0) {
      for (const failure of pluginsOutcome.routingFailures) {
        assetPrepLog.error('Codex capability routing enforcement failed', { failure });
      }
      throw new Error(
        `Cannot start Codex safely because Cindy could not isolate a downstream plugin capability: ${pluginsOutcome.routingFailures.join('; ')}`,
      );
    }
  }

  setOnLogoutSuccess(cb: () => void | Promise<void>): void {
    this.onLogoutSuccess = cb;
  }

  setOnLoginSuccess(cb: () => void | Promise<void>): void {
    this.onLoginSuccess = cb;
  }

  setOnInvalidatedBroadcast(
    cb: (
      reason: string,
      credentialScope: NonNullable<AuthState['credentialScope']>,
      oauthWritesBlocked?: boolean,
    ) => void | Promise<void>,
  ): void {
    this.onInvalidatedBroadcast = cb;
  }

  setOnOAuthBindingClaimed(cb: () => void | Promise<void>): void {
    this.onOAuthBindingClaimed = cb;
  }

  async getState(options?: AuthAdapterOptions): Promise<AuthState> {
    if (options?.nativeSubscriptionAccount) return options.nativeSubscriptionAccount.readState();
    if (isCodexAccountProvider(options?.providerId)) return codexAccountState(options!.providerId!);
    const state = await this.readState({
      credentialMode: options?.credentialMode,
      retrySharedLink: options?.retrySharedLink,
    });
    const stateWithWritePolicy = this.devOAuthWritesBlocked()
      ? { ...state, oauthWritesBlocked: true }
      : state;
    if (!state.credentialScope && state.authSource !== 'oauth') return stateWithWritePolicy;
    const diagnostics = await inspectCodexAuthLink(
      getSystemCodexAuthPath(),
      path.join(this.codexHome, 'auth.json'),
    );
    return {
      ...stateWithWritePolicy,
      credentialDiagnostics: {
        ...diagnostics,
        healthy:
          diagnostics.healthy ||
          (state.credentialScope === 'instance-isolated' && diagnostics.linkType === 'file'),
        devReadOnly: this.devOAuthWritesBlocked(),
        orphanRepair: this.lastOrphanRepair,
      },
    };
  }

  private codexSharedAuthLinkUnavailableReason(): string | undefined {
    return codexSharedAuthLinkUnavailableReason({
      linkUnavailable: this.sharedAuthLinkUnavailable,
      systemAuthPresent: existsSync(getSystemCodexAuthPath()),
    });
  }

  private async readState(options?: {
    skipReconcile?: boolean;
    credentialMode?: AuthAdapterOptions['credentialMode'];
    retrySharedLink?: boolean;
  }): Promise<AuthState> {
    this.ensureInvalidationMarkerLoaded();
    if (options?.credentialMode === 'gateway-key') {
      return readClaudeApiKey()
        ? { authenticated: true, identity: 'API Key · Cindy AI', authSource: 'api-key' }
        : { authenticated: false, errorReason: 'no_key' };
    }
    if (options?.credentialMode === 'provider-oauth') {
      return { authenticated: true, identity: 'Provider OAuth · Proxy', authSource: 'api-key' };
    }
    let reconciled = false;
    if (this.oauthInvalidatedReason) {
      reconciled = await this.clearStaleInvalidationIfSystemCodexChanged();
    }
    if (this.oauthInvalidatedReason) {
      return {
        authenticated: false,
        errorReason: this.oauthInvalidatedReason,
        credentialScope: this.oauthInvalidatedCredentialScope ?? 'unknown',
      };
    }

    if (!options?.skipReconcile && !reconciled) {
      await this.reconcileWithSystemCodex(options?.retrySharedLink ? { ignoreBackoff: true } : undefined);
    }
    if (options?.credentialMode === 'oauth-bearer') {
      const rawLocalState = await this.readLocalCodexAuthState();
      const localState =
        rawLocalState.authSource === 'oauth'
          ? { ...rawLocalState, credentialScope: this.readCodexCredentialScope() }
          : rawLocalState;
      if (localState.authenticated) {
        const accessToken = await this.readDefaultAccessToken({ skipReconcile: true });
        if (accessToken) return this.withCodexRecoveryRequirement(localState);
      }
      if (this.oauthRecoveryRequiredReason) return this.codexRecoveryRequiredErrorState();
      if (this.suppressSystemCodexReconcile && !localState.authenticated && !localState.errorReason) {
        const marker = getActiveInvalidatedSystemCodexAuthMarker(
          this.codexHome, getSystemCodexAuthPath(), path.join(this.codexHome, 'auth.json'),
        );
        if (marker?.reason === CODEX_USER_DISCONNECT_REASON) {
          return { authenticated: false, errorReason: CODEX_USER_DISCONNECT_REASON };
        }
      }
      return {
        authenticated: false,
        errorReason: localState.errorReason
          ?? this.codexSharedAuthLinkUnavailableReason()
          ?? (localState.authenticated ? 'oauth_not_bound' : 'no_oauth'),
      };
    }
    const rawLocalState = await this.readLocalCodexAuthState();
    const localState =
      rawLocalState.authSource === 'oauth'
        ? { ...rawLocalState, credentialScope: this.readCodexCredentialScope() }
        : rawLocalState;
    if (
      localState.authenticated &&
      localState.authSource === 'oauth' &&
      !isNativeProviderAuthBound('openai')
    ) {
      if (readClaudeApiKey()) {
        return { authenticated: true, identity: 'API Key · Cindy AI', authSource: 'api-key' };
      }
      return { authenticated: false, errorReason: 'oauth_not_bound' };
    }
    if (localState.authenticated) {
      if (!localState.authSource && readClaudeApiKey()) {
        return { ...localState, authSource: 'api-key' };
      }
      return this.withCodexRecoveryRequirement(localState);
    }
    if (this.oauthRecoveryRequiredReason) return this.codexRecoveryRequiredErrorState();
    if (readClaudeApiKey()) {
      return { authenticated: true, identity: 'API Key · Cindy AI', authSource: 'api-key' };
    }
    const sharedLinkReason = this.codexSharedAuthLinkUnavailableReason();
    return sharedLinkReason ? { ...localState, errorReason: sharedLinkReason } : localState;
  }

  private async clearStaleInvalidationIfSystemCodexChanged(): Promise<boolean> {
    if (!this.oauthInvalidatedReason) return false;
    const persistedMarker = readInvalidatedSystemCodexAuthMarker(this.codexHome);
    const marker = persistedMarker ?? this.memoryOnlyInvalidatedSystemCredential;
    if (!marker) return false;
    const systemAuthPath = getSystemCodexAuthPath();
    const localAuthPath = path.join(this.codexHome, 'auth.json');
    if (persistedMarker) {
      if (
        getActiveInvalidatedSystemCodexAuthMarker(
          this.codexHome,
          systemAuthPath,
          localAuthPath,
        )
      ) {
        if (!this.devOAuthWritesBlocked() && !persistedMarker.unprovenCredentialAttribution) {
          removeLegacyCodexAuthAlias(systemAuthPath, localAuthPath);
        }
        return false;
      }
    } else {
      if (!currentSystemCodexAuthMarker(systemAuthPath, marker.reason)) return false;
      if (markerMatchesCurrentSystemCodexAuth(marker, systemAuthPath)) return false;
    }
    this.oauthInvalidatedReason = null;
    this.oauthInvalidatedCredentialScope = undefined;
    this.oauthRecoveryRequiredReason = marker.reason;
    this.oauthRecoveryCredentialScope = marker.credentialScope ?? 'unknown';
    this.devReadOnlyDetached = false;
    this.suppressSystemCodexReconcile = false;
    await this.reconcileWithSystemCodex();
    return true;
  }

  private withCodexRecoveryRequirement(state: AuthState): AuthState {
    if (!this.oauthRecoveryRequiredReason || state.authSource !== 'oauth') return state;
    return {
      ...state,
      recoveryRequiredReason: this.oauthRecoveryRequiredReason,
      credentialScope: this.oauthRecoveryCredentialScope ?? state.credentialScope ?? 'unknown',
    };
  }

  private codexRecoveryRequiredErrorState(): AuthState {
    return {
      authenticated: false,
      errorReason: this.oauthRecoveryRequiredReason ?? 'token_revoked',
      credentialScope: this.oauthRecoveryCredentialScope ?? 'unknown',
    };
  }

  private captureRecoveryVerificationProof(): CodexRecoveryVerificationProof | null {
    this.ensureInvalidationMarkerLoaded();
    if (
      !this.oauthRecoveryRequiredReason ||
      this.pendingLogin !== null ||
      this.logoutOperation !== null ||
      isAppSessionBoundaryPending()
    ) {
      return null;
    }
    const persistedMarker = readInvalidatedSystemCodexAuthMarker(this.codexHome);
    const marker = persistedMarker ?? this.memoryOnlyInvalidatedSystemCredential;
    const credential = readCodexRecoveryCredentialProof(path.join(this.codexHome, 'auth.json'));
    if (!marker || !credential) return null;
    const credentialScope =
      this.oauthRecoveryCredentialScope ?? marker?.credentialScope ?? 'unknown';
    return {
      ownerScopeKey: activeOwnerScopeKey(),
      reason: this.oauthRecoveryRequiredReason,
      credentialScope,
      markerPersistence: persistedMarker ? 'persisted' : 'memory-only',
      markerFingerprint: JSON.stringify(marker),
      ...credential,
    };
  }

  private confirmRecoveryVerified(proof: CodexRecoveryVerificationProof): boolean {
    const current = this.captureRecoveryVerificationProof();
    if (!current || JSON.stringify(current) !== JSON.stringify(proof)) return false;

    const credentialScope = proof.credentialScope;
    if (proof.markerPersistence === 'memory-only') {
      if (credentialScope !== 'system-shared') return false;
      this.suppressSystemCodexReconcile = false;
    } else if (credentialScope === 'system-shared') {
      if (!clearInvalidatedSystemCodexAuthMarker(this.codexHome)) {
        log.error('failed to clear verified Codex recovery marker');
        return false;
      }
      this.suppressSystemCodexReconcile = false;
    } else {
      const persisted = writeInvalidatedSystemCodexAuthMarker(
        this.codexHome,
        getSystemCodexAuthPath(),
        CODEX_USER_DISCONNECT_REASON,
        undefined,
        credentialScope,
      );
      if (!persisted) {
        log.error('failed to persist verified Codex isolation boundary', { credentialScope });
        return false;
      }
      this.suppressSystemCodexReconcile = true;
    }
    this.memoryOnlyInvalidatedSystemCredential = null;
    this.oauthRecoveryRequiredReason = null;
    this.oauthRecoveryCredentialScope = undefined;
    return true;
  }

  captureCredentialGeneration(): string | null {
    const fingerprint = currentCodexCredentialGeneration(path.join(this.codexHome, 'auth.json'));
    return fingerprint ? JSON.stringify(fingerprint) : null;
  }

  captureOAuthDispatchProof(accessToken: string, accountId: string | null, providerId = 'openai'): (() => boolean) | null {
    const independent = providerId !== 'openai';
    const authenticated = () => independent
      ? codexAccountState(providerId).authenticated : this.hasCodexOAuthLoginReadOnly();
    if (!authenticated()) return null;
    const home = independent ? codexAccountHome(providerId) : this.codexHome;
    return captureCodexOAuthDispatchProof({ home, accessToken, accountId, authenticated,
      authorization: () => independent
        ? JSON.stringify(currentCodexCredentialGeneration(path.join(home, 'account.json')))
        : captureNativeProviderAuthorizationGeneration('openai'),
    });
  }

  async verifyRecoveryWithAccountRpc<T>(read: () => Promise<T>): Promise<T> {
    const proof = this.captureRecoveryVerificationProof();
    const result = await read();
    if (!proof) return result;
    try {
      this.confirmRecoveryVerified(proof);
    } catch (err) {
      log.error('failed to confirm verified Codex recovery', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return result;
  }

  private readCodexCredentialScope(): NonNullable<AuthState['credentialScope']> {
    const detected = detectCodexCredentialScope(this.codexHome);
    if (detected !== 'unknown') {
      this.lastKnownCodexCredentialScope = detected;
      return detected;
    }
    return this.lastKnownCodexCredentialScope ?? 'unknown';
  }

  private async readLocalCodexAuthState(): Promise<AuthState> {
    return readCodexLocalAuthState(this.codexHome, this.devReadOnlyDetached);
  }

  triggerLogin(opts?: AuthLoginOptions): Promise<AuthState> {
    if (opts?.mode !== 'local' && this.devOAuthWritesBlocked()) {
      return Promise.resolve({
        authenticated: false,
        errorReason: 'dev_oauth_write_blocked',
        oauthWritesBlocked: true,
      });
    }
    this.warnDevOAuthWriteOverride('login');
    this.devReadOnlyDetached = false;
    this.memoryOnlyInvalidatedSystemCredential = null;
    const mode = opts?.mode ?? 'browser';
    if (this.pendingLogin) {
      if (this.pendingLogin.mode === mode && !this.pendingLogin.cancelled) {
        if (opts?.onProgress && !this.pendingLogin.progressListeners.has(opts.onProgress)) {
          this.pendingLogin.progressListeners.add(opts.onProgress);
          for (const message of this.pendingLogin.progressHistory) {
            try {
              opts.onProgress(message);
            } catch {
            }
          }
        }
        return this.pendingLogin.promise;
      }
      const previous = this.pendingLogin.promise;
      if (!this.pendingLogin.cancelled) this.cancelLogin();
      const waits = [previous, ...(this.logoutOperation ? [this.logoutOperation] : [])];
      const barrier = Promise.all(waits.map((operation) => operation.catch(() => undefined)));
      return this.startTrackedLogin(opts, barrier);
    }
    return this.startTrackedLogin(opts, this.logoutOperation ?? undefined);
  }

  private startTrackedLogin(
    opts?: AuthLoginOptions,
    waitFor?: Promise<unknown>,
  ): Promise<AuthState> {
    const mode = opts?.mode ?? 'browser';
    const operation: PendingCodexLogin = {
      mode,
      promise: null as unknown as Promise<AuthState>,
      progressListeners: new Set(opts?.onProgress ? [opts.onProgress] : []),
      progressHistory: [],
      progressHistoryChars: 0,
      cancelled: false,
    };
    const emitProgress = (message: string): void => {
      operation.progressHistory.push(message);
      operation.progressHistoryChars += message.length;
      while (
        operation.progressHistoryChars > MAX_COALESCED_LOGIN_PROGRESS_CHARS &&
        operation.progressHistory.length > 1
      ) {
        operation.progressHistoryChars -= operation.progressHistory.shift()?.length ?? 0;
      }
      for (const listener of operation.progressListeners) {
        try {
          listener(message);
        } catch {
        }
      }
    };
    const start = (): Promise<AuthState> => {
      if (operation.cancelled) {
        return Promise.resolve({ authenticated: false, errorReason: 'login_cancelled' });
      }
      return this.runTriggerLogin(
        { ...opts, mode, onProgress: emitProgress },
        () => operation.cancelled,
      );
    };
    const execution = waitFor ? waitFor.catch(() => undefined).then(start) : start();
    const run = execution.finally(() => {
      if (this.pendingLogin?.promise !== run) return;
      this.pendingLogin = null;
      this.loginCancellationOpen = false;
    });
    operation.promise = run;
    this.pendingLogin = operation;
    return run;
  }

  private async runTriggerLogin(
    opts?: AuthLoginOptions,
    isCancelled: () => boolean = () => false,
  ): Promise<AuthState> {
    const loginOwner = getActiveAppSession();
    this.ensureInvalidationMarkerLoaded();
    this.loginAborted = false;
    this.loginCancellationOpen = true;
    const inflightReconcile = this.pendingReconcile;
    if (inflightReconcile) await inflightReconcile.catch(() => undefined);
    this.linkBackoff = undefined;
    if (this.loginAborted || isCancelled()) {
      return { authenticated: false, errorReason: 'login_cancelled' };
    }
    if (!app.isPackaged && process.env.XDT_ISOLATED_AUTH === '1' && !this.isolatedAuthSanitized) {
      await this.reconcileWithSystemCodex({ allowCurrentLogin: true });
      if (this.loginAborted || isCancelled()) {
        return { authenticated: false, errorReason: 'login_cancelled' };
      }
      if (!this.isolatedAuthSanitized) {
        return { authenticated: false, errorReason: 'isolated_auth_cleanup_failed' };
      }
    }
    localLogin: if (opts?.mode === 'local') {
      const owner = getActiveAppSession();
      const systemAuth = getSystemCodexAuthPath();
      const localAuth = path.join(this.codexHome, 'auth.json');
      const ownerCurrent = () => {
        const current = getActiveAppSession();
        return !isAppSessionBoundaryPending() &&
          !!owner.dataOwnerId && current.generation === loginOwner.generation &&
          current.dataOwnerId === loginOwner.dataOwnerId;
      };
      const stillCurrent = () => ownerCurrent() && !this.loginAborted && !isCancelled();
      try {
        if (!stillCurrent()) {
          return { authenticated: false, errorReason: 'login_cancelled' };
        }
        const invalidated = getActiveInvalidatedSystemCodexAuthMarker(this.codexHome, systemAuth, localAuth);
        if (invalidated && invalidated.reason !== CODEX_USER_DISCONNECT_REASON) {
          return { authenticated: false, errorReason: invalidated.reason };
        }
        const raw = fs.readFileSync(systemAuth, 'utf8');
        const identity = parseCodexAccountIdentity(raw);
        const tokens = JSON.parse(raw).tokens;
        if (typeof tokens?.access_token !== 'string' || !tokens.access_token) return { authenticated: false, errorReason: 'no_oauth' };
        const topology = await inspectCodexAuthLink(systemAuth, localAuth);
        if (
          !codexAuthPathsShareEntry(localAuth, systemAuth) &&
          !(topology.linkType === 'symlink' && await codexAuthPathsShareIdentity(localAuth, systemAuth))
        ) {
          fs.mkdirSync(this.codexHome, { recursive: true, mode: 0o700 });
          if (this.shouldSnapshotReleaseCodexAuth(systemAuth, localAuth)) {
            const result = await copyCodexAuthSnapshotWithRetry(systemAuth, localAuth);
            if (result.kind !== 'copied') throw new Error('Local auth snapshot failed');
          } else {
            const relink = await relinkSharedCodexAuth(systemAuth, localAuth);
            const finalTopology = await inspectCodexAuthLink(systemAuth, localAuth);
            const sharesSystemCredential = codexAuthPathsShareEntry(localAuth, systemAuth) ||
              (finalTopology.linkType === 'symlink' &&
                await codexAuthPathsShareIdentity(localAuth, systemAuth));
            const acceptance = codexAuthLinkAcceptanceFor(relink.kind, sharesSystemCredential, process.platform);
            if (acceptance === 'accept-shared' && relink.kind !== 'linked') {
              credPathLog.warn('codex auth.json link recovered with the shared system credential', {
                relink: relink.kind,
                error: relink.error?.message,
              });
            }
            if (acceptance === 'reject') {
              throw new Error('Local auth link failed');
            }
            if (acceptance === 'independent-login') {
              if (!stillCurrent()) return { authenticated: false, errorReason: 'login_cancelled' };
              break localLogin;
            }
          }
        }
        if (!stillCurrent()) {
          return { authenticated: false, errorReason: 'login_cancelled' };
        }
        bindNativeProviderAuth('openai', { sharedSystem: true });
        await attachDefaultSubscriptionPool('openai');
        if (!clearInvalidatedSystemCodexAuthMarker(this.codexHome)) {
          unbindNativeProviderAuth('openai', { revoked: true });
          return { authenticated: false, errorReason: 'auth_boundary_clear_failed' };
        }
        this.devReadOnlyDetached = false;
        this.suppressSystemCodexReconcile = false;
        this.oauthInvalidatedReason = null;
        this.oauthInvalidatedCredentialScope = undefined;
        this.oauthRecoveryRequiredReason = null;
        this.oauthRecoveryCredentialScope = undefined;
        this.memoryOnlyInvalidatedSystemCredential = null;
        this.lastKnownCodexCredentialScope = 'system-shared';
        this.loginCancellationOpen = false;
        await retainProviderPresentationAfterAuthChange('openai');
        if (!ownerCurrent()) return { authenticated: false, errorReason: 'login_cancelled' };
        if (!stillCurrent()) return this.disconnectCodexOAuth().then(() => ({
          authenticated: false, errorReason: 'login_cancelled',
        }));
        await this.notifyCodexLoginSuccess();
        if (!ownerCurrent()) return { authenticated: false, errorReason: 'login_cancelled' };
        if (!stillCurrent()) return this.disconnectCodexOAuth().then(() => ({
          authenticated: false, errorReason: 'login_cancelled',
        }));
        return { authenticated: true, authSource: 'oauth', identity: identity?.label, credentialScope: 'system-shared' };
      } catch {
        if (!stillCurrent()) return { authenticated: false, errorReason: 'login_cancelled' };
        this.suppressSystemCodexReconcile = true;
        writeInvalidatedSystemCodexAuthMarker(this.codexHome, systemAuth, CODEX_USER_DISCONNECT_REASON, localAuth);
        return { authenticated: false, errorReason: 'local_auth_unavailable' };
      }
    }
    if (this.devOAuthWritesBlocked()) {
      return { authenticated: false, errorReason: 'dev_oauth_write_blocked', oauthWritesBlocked: true };
    }
    await this.ensureGlobalCodexAssets();

    const cached = getCachedBinaryStatus('codex');
    if (!cached.binaryReady || !cached.binaryPath) {
      return { authenticated: false, errorReason: 'codex_binary_missing' };
    }
    if (this.loginAborted) {
      return { authenticated: false, errorReason: 'login_cancelled' };
    }
    const cleanupFailure = await resolveCodexLoginCleanupPreflight(
      () =>
        clearCodexAuthBoundaryStateBeforeLogin(this.codexHome, {
          forceRemoveAuth:
            this.suppressSystemCodexReconcile &&
            readInvalidatedSystemCodexAuthMarker(this.codexHome) === null,
        }),
      () => this.loginAborted,
    );
    if (cleanupFailure) return cleanupFailure;

    const binaryPath = cached.binaryPath;
    if (!isVettedAgentBinaryPath('codex', binaryPath)) {
      return { authenticated: false, errorReason: 'codex_binary_missing' };
    }

    if (opts?.mode === 'local') {
      try {
        const local = fs.lstatSync(path.join(this.codexHome, 'auth.json'), { bigint: true });
        if (!local.isFile() || local.nlink !== 1n) {
          return { authenticated: false, errorReason: 'local_auth_unavailable' };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return { authenticated: false, errorReason: 'local_auth_unavailable' };
        }
      }
    }

    return new Promise<AuthState>((resolve) => {
      const mode = opts?.mode === 'device-code' ? 'device-code' : 'browser';
      const proc = spawn(binaryPath, codexLoginArgs(mode), {
        shell: false,
        env: { ...process.env, CODEX_HOME: this.codexHome },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      this.currentLoginProc = proc;
      let settled = false;
      let timedOut = false;
      let timeout: ReturnType<typeof setTimeout> | null = null;

      const stderrTail: string[] = [];
      proc.stdout?.on('data', (chunk: Buffer) => {
        opts?.onProgress?.(`stdout:${String(chunk)}`);
      });
      proc.stderr?.on('data', (chunk: Buffer) => {
        const raw = String(chunk);
        stderrTail.push(raw.trim());
        if (stderrTail.length > 5) stderrTail.shift();
        opts?.onProgress?.(`stderr:${raw}`);
      });

      const complete = (state: AuthState): void => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (this.currentLoginProc === proc) this.currentLoginProc = null;
        resolve(state);
      };

      timeout = setTimeout(() => {
        timedOut = true;
        this.loginCancellationOpen = false;
        terminateCodexLoginProcess(proc);
      }, CODEX_LOGIN_TIMEOUT_MS);
      timeout.unref?.();

      proc.once('exit', (code) => {
        if (timeout) clearTimeout(timeout);
        if (this.currentLoginProc === proc) this.currentLoginProc = null;
        const cancelled = this.loginAborted || isCancelled();
        const exitState = resolveCodexLoginExitState({
          cancelled,
          timedOut,
          exitCode: code,
          stderr: stderrTail.join(' | '),
        });
        if (exitState) {
          complete(exitState);
          return;
        }
        const noOAuthFallback: AuthState | undefined = cancelled
          ? { authenticated: false, errorReason: 'login_cancelled' }
          : timedOut
            ? { authenticated: false, errorReason: 'login_timeout' }
            : undefined;
        void this.finishSuccessfulCodexLogin(
          noOAuthFallback,
          () => this.loginAborted || isCancelled(),
        ).then(complete, (err: unknown) => {
          complete({
            authenticated: false,
            errorReason: `login_finalize_error:${err instanceof Error ? err.message : String(err)}`,
          });
        });
      });

      proc.once('error', (err) => {
        this.loginCancellationOpen = false;
        complete({ authenticated: false, errorReason: `spawn_error:${err.message}` });
      });
    });
  }

  private async finishSuccessfulCodexLogin(
    noOAuthFallback?: AuthState,
    isCancelled: () => boolean = () => false,
  ): Promise<AuthState> {
    const cancelFinalization = (): Promise<AuthState> | null => {
      if (!isCancelled()) return null;
      return this.disconnectCodexOAuth().then(() => ({
        authenticated: false,
        errorReason: 'login_cancelled',
      }));
    };
    const cancelledBeforeFinalize = cancelFinalization();
    if (cancelledBeforeFinalize) return cancelledBeforeFinalize;

    const authPath = path.join(this.codexHome, 'auth.json');
    if (existsSync(authPath) && detectCodexCredentialScope(this.codexHome) !== 'system-shared') {
      if (process.platform === 'win32') {
        await tightenAclWindows(authPath).catch((e: unknown) => {
          credPathLog.warn('icacls auth.json failed', { error: String(e) });
        });
      } else {
        await fsp.chmod(authPath, 0o600).catch((e: unknown) => {
          credPathLog.warn('chmod auth.json failed', { error: String(e) });
        });
      }
    }
    const localOAuthState = requireCodexOAuthLoginState(await this.readLocalCodexAuthState());
    const cancelledAfterLocalRead = cancelFinalization();
    if (cancelledAfterLocalRead) return cancelledAfterLocalRead;
    if (!localOAuthState.authenticated) return noOAuthFallback ?? localOAuthState;

    const priorRecoveryRequiredReason =
      this.oauthInvalidatedReason ?? this.oauthRecoveryRequiredReason;
    const finalizedCredentialScope = detectFinalizedCodexLoginCredentialScope(this.codexHome);
    const missingMarkerFailClosed =
      this.suppressSystemCodexReconcile &&
      readInvalidatedSystemCodexAuthMarker(this.codexHome) === null;
    const recoveryRequiredReason =
      priorRecoveryRequiredReason ?? (missingMarkerFailClosed ? 'token_revoked' : null);
    if (missingMarkerFailClosed) {
      const restored = writeInvalidatedSystemCodexAuthMarker(
        this.codexHome,
        getSystemCodexAuthPath(),
        recoveryRequiredReason ?? 'token_revoked',
        undefined,
        'unknown',
      );
      if (!restored) {
        log.error('failed to persist Codex reconcile-suppression sentinel after login');
        return {
          authenticated: false,
          errorReason: 'login_finalize_error:failed_to_persist_auth_boundary',
        };
      }
    }
    if (recoveryRequiredReason) {
      const marker = readInvalidatedSystemCodexAuthMarker(this.codexHome);
      if (
        marker?.credentialScope !== finalizedCredentialScope &&
        !updateInvalidatedSystemCodexAuthMarkerCredentialScope(
          this.codexHome,
          finalizedCredentialScope,
        )
      ) {
        log.error('failed to persist finalized Codex recovery credential scope', {
          credentialScope: finalizedCredentialScope,
        });
        return {
          authenticated: false,
          errorReason: 'login_finalize_error:failed_to_persist_auth_boundary',
        };
      }
    }
    this.oauthInvalidatedReason = null;
    this.oauthInvalidatedCredentialScope = undefined;
    this.lastKnownCodexCredentialScope = finalizedCredentialScope;
    if (recoveryRequiredReason) {
      this.oauthRecoveryRequiredReason = recoveryRequiredReason;
      this.oauthRecoveryCredentialScope = finalizedCredentialScope;
    }
    const { keepSuppressed } = settleInvalidationMarkerAfterLogin(
      this.codexHome,
      getSystemCodexAuthPath(),
      path.join(this.codexHome, 'auth.json'),
    );
    this.suppressSystemCodexReconcile = keepSuppressed || missingMarkerFailClosed;
    bindNativeProviderAuth('openai', {
      instanceIsolated: finalizedCredentialScope === 'instance-isolated',
    });
    if (this.suppressSystemCodexReconcile) {
      log.warn(
        'system codex auth.json marker still active; keeping reconcile suppressed after login',
      );
    } else {
      await this.reconcileWithSystemCodexAfterLogin();
    }
    const cancelledAfterReconcile = cancelFinalization();
    if (cancelledAfterReconcile) return cancelledAfterReconcile;
    const state = requireCodexOAuthLoginState(
      await this.readState({ skipReconcile: true, credentialMode: 'oauth-bearer' }),
    );
    const cancelledAfterStateRead = cancelFinalization();
    if (cancelledAfterStateRead) return cancelledAfterStateRead;
    if (!state.authenticated) return state;

    await this.notifyCodexLoginSuccess();
    const cancelledAfterHostRestart = cancelFinalization();
    if (cancelledAfterHostRestart) return cancelledAfterHostRestart;
    await retainProviderPresentationAfterAuthChange('openai');
    const cancelledAfterPresentation = cancelFinalization();
    if (cancelledAfterPresentation) return cancelledAfterPresentation;
    return state;
  }

  private async notifyCodexLoginSuccess(): Promise<void> {
    if (this.onLoginSuccess) {
      try {
        await this.onLoginSuccess();
      } catch (e) {
        log.warn('onLoginSuccess threw', { error: (e as Error).message });
      }
    }
  }

  cancelLogin(): void {
    if (!this.pendingLogin) return;
    this.pendingLogin.cancelled = true;
    if (!this.loginCancellationOpen) return;
    this.loginAborted = true;
    if (this.currentLoginProc) terminateCodexLoginProcess(this.currentLoginProc);
  }

  logout(opts?: {
    preserveInvalidatedReason?: boolean;
    invalidationMarkerCommitted?: boolean;
  }): Promise<void> {
    const explicitRequested = !opts?.preserveInvalidatedReason;
    this.linkBackoff = undefined;
    if (this.logoutOperation) {
      if (this.logoutIntent && !this.isCodexDisconnectCurrent(this.logoutIntent)) {
        const requestedOwner = activeOwnerScopeKey();
        return this.logoutOperation.catch(() => undefined).then(() => {
          if (!isAppSessionBoundaryPending() && activeOwnerScopeKey() === requestedOwner) return this.logout(opts);
        });
      }
      this.cancelLogin();
      if (this.logoutIntent) {
        if (explicitRequested) {
          this.logoutIntent.explicitRequested = true;
          this.logoutIntent.explicitBoundaryCommitted = false;
        }
        if (opts?.preserveInvalidatedReason) {
          if (this.logoutIntent.explicitRequested) {
            this.logoutIntent.explicitBoundaryCommitted = false;
          }
          if (opts.invalidationMarkerCommitted) {
            this.logoutIntent.invalidationMarkerCommitted = true;
          }
        }
        if (!this.logoutIntent.acceptingIntent && this.logoutIntent.explicitRequested) {
          if (this.logoutIntent.devReadOnly) {
            this.commitExplicitCodexDisconnectBoundary(this.logoutIntent);
            unbindNativeProviderAuth('openai', { revoked: true });
            this.oauthInvalidatedReason = null;
            this.oauthInvalidatedCredentialScope = undefined;
            this.oauthRecoveryRequiredReason = null;
            this.oauthRecoveryCredentialScope = undefined;
            this.memoryOnlyInvalidatedSystemCredential = null;
            return this.logoutOperation;
          }
          this.commitExplicitCodexDisconnectBoundary(this.logoutIntent);
          try {
            unbindNativeProviderAuth('openai', { revoked: true });
          } catch (err) {
            log.warn('late Codex logout intent upgrade failed to revoke provider binding', {
              error: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
        }
      }
      return this.logoutOperation;
    }
    const intent: CodexDisconnectIntent = {
      ownerScopeKey: activeOwnerScopeKey(),
      explicitRequested,
      invalidationMarkerCommitted: opts?.invalidationMarkerCommitted === true,
      explicitBoundaryCommitted: false,
      acceptingIntent: true,
      devReadOnly: !explicitRequested && this.devOAuthWritesBlocked(),
    };
    this.logoutIntent = intent;
    if (!intent.devReadOnly) this.warnDevOAuthWriteOverride('logout');
    const operation = intent.devReadOnly
      ? this.runDevReadOnlyLogout(intent)
      : this.runLogout(intent);
    const run = operation.finally(async () => {
      try {
        if (intent.explicitRequested && this.isCodexDisconnectCurrent(intent))
          await disconnectSubscriptionPool('openai');
      } finally {
        if (this.logoutOperation === run) {
          this.logoutOperation = null;
          this.logoutIntent = null;
        }
      }
    });
    this.logoutOperation = run;
    return run;
  }

  private async runLogout(intent: CodexDisconnectIntent): Promise<void> {
    if (!this.isCodexDisconnectCurrent(intent)) return;
    const pendingLogin = this.pendingLogin?.promise;
    if (pendingLogin) this.cancelLogin();
    if (intent.explicitRequested) await disconnectSubscriptionPool('openai');
    this.ensureInvalidationMarkerLoaded();
    if (pendingLogin) {
      await pendingLogin.catch(() => undefined);
    }
    if (!this.isCodexDisconnectCurrent(intent)) return;
    await this.disconnectCodexOAuth(intent);
  }

  private async runDevReadOnlyLogout(intent: CodexDisconnectIntent): Promise<void> {
    if (!this.isCodexDisconnectCurrent(intent)) return;
    const pendingLogin = this.pendingLogin?.promise;
    if (pendingLogin) this.cancelLogin();
    if (intent.explicitRequested) await disconnectSubscriptionPool('openai');
    if (pendingLogin) {
      await pendingLogin.catch(() => undefined);
    }
    if (!this.isCodexDisconnectCurrent(intent)) return;
    this.devReadOnlyDetached = true;
    this.suppressSystemCodexReconcile = true;
    if (intent.explicitRequested) {
      this.commitExplicitCodexDisconnectBoundary(intent);
      unbindNativeProviderAuth('openai', { revoked: true });
      this.oauthInvalidatedReason = null;
      this.oauthInvalidatedCredentialScope = undefined;
      this.oauthRecoveryRequiredReason = null;
      this.oauthRecoveryCredentialScope = undefined;
      this.memoryOnlyInvalidatedSystemCredential = null;
    }
    if (this.onLogoutSuccess) {
      try {
        await this.onLogoutSuccess();
      } catch (error) {
        log.warn('onLogoutSuccess threw during dev read-only detach', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!this.isCodexDisconnectCurrent(intent)) return;
    intent.acceptingIntent = false;
    if (intent.explicitRequested) {
      this.commitExplicitCodexDisconnectBoundary(intent);
      unbindNativeProviderAuth('openai', { revoked: true });
      this.oauthInvalidatedReason = null;
      this.oauthInvalidatedCredentialScope = undefined;
      this.oauthRecoveryRequiredReason = null;
      this.oauthRecoveryCredentialScope = undefined;
      this.memoryOnlyInvalidatedSystemCredential = null;
    }
    log.info('dev read-only Codex auth detached in memory; durable credentials unchanged');
  }

  private isCodexDisconnectCurrent(intent: CodexDisconnectIntent): boolean {
    return !isAppSessionBoundaryPending() && intent.ownerScopeKey === activeOwnerScopeKey();
  }

  private commitExplicitCodexDisconnectBoundary(intent: CodexDisconnectIntent): boolean {
    if (!this.isCodexDisconnectCurrent(intent)) return false;
    if (!intent.explicitRequested || intent.explicitBoundaryCommitted) return false;
    const persisted = writeInvalidatedSystemCodexAuthMarker(
      this.codexHome,
      getSystemCodexAuthPath(),
      CODEX_USER_DISCONNECT_REASON,
      path.join(this.codexHome, 'auth.json'),
    );
    if (!persisted) {
      throw new Error('failed to persist Codex disconnect state');
    }
    intent.explicitBoundaryCommitted = true;
    intent.invalidationMarkerCommitted = true;
    this.oauthInvalidatedReason = null;
    this.oauthInvalidatedCredentialScope = undefined;
    this.oauthRecoveryRequiredReason = null;
    this.oauthRecoveryCredentialScope = undefined;
    this.lastKnownCodexCredentialScope = undefined;
    this.suppressSystemCodexReconcile = true;
    return true;
  }

  private async disconnectCodexOAuth(intent?: CodexDisconnectIntent): Promise<void> {
    const activeIntent: CodexDisconnectIntent = intent ?? {
      ownerScopeKey: activeOwnerScopeKey(),
      explicitRequested: true,
      invalidationMarkerCommitted: false,
      explicitBoundaryCommitted: false,
      acceptingIntent: true,
      devReadOnly: false,
    };
    if (!this.isCodexDisconnectCurrent(activeIntent)) return;
    this.commitExplicitCodexDisconnectBoundary(activeIntent);
    const authPath = path.join(this.codexHome, 'auth.json');
    const cliAuthPath = getCodexCliAuthPath();
    try {
      if (!activeIntent.explicitRequested && !codexAuthPathsShareEntry(authPath, cliAuthPath)) {
        await fsp.rm(authPath, { force: true });
      } else if (activeIntent.explicitRequested && !this.devOAuthWritesBlocked()) {
        removeLegacyCodexAuthAlias(getSystemCodexAuthPath(), authPath);
        removeLegacyCodexAuthAlias(cliAuthPath, authPath);
      }
    } catch (err) {
      log.warn(
        activeIntent.invalidationMarkerCommitted
          ? 'remove Codex auth.json after committed disconnect failed; credential remains suppressed'
          : 'remove Codex auth.json after uncommitted invalidation failed; keeping process fail-closed',
        {
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
    if (!this.isCodexDisconnectCurrent(activeIntent)) return;
    if (this.onLogoutSuccess) {
      try {
        await this.onLogoutSuccess();
      } catch (e) {
        log.warn('onLogoutSuccess threw', { error: (e as Error).message });
      }
    }
    if (!this.isCodexDisconnectCurrent(activeIntent)) return;
    await removeDesktopCodexModelsCache(this.codexHome);
    if (!this.isCodexDisconnectCurrent(activeIntent)) return;
    activeIntent.acceptingIntent = false;
    this.commitExplicitCodexDisconnectBoundary(activeIntent);
    try {
      unbindNativeProviderAuth(
        'openai',
        activeIntent.explicitRequested ? { revoked: true } : undefined,
      );
    } catch (err) {
      log.warn('unbind Codex OAuth provider after disconnect failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      if (activeIntent.explicitRequested) throw err;
    }
  }

  async getAuthEnv(options?: AuthAdapterOptions): Promise<Record<string, string>> {
    if (isCodexAccountProvider(options?.providerId)) {
      const ownerId = getActiveAppSession().dataOwnerId;
      await desktopClaudeAuthAdapter.ensureSharedGlobalSkills();
      return { CODEX_HOME: await withSharedGlobalSkillProjectionMutation(ownerId, async () =>
        prepareCodexAccountHome(
          options!.providerId!,
          await cindyManagedSkillRoots(),
          await listCindyManagedSkills(),
          app.getPath('appData') || undefined,
        ),
      ) };
    }
    if (options?.nativeSubscriptionAccount) {
      const account = options.nativeSubscriptionAccount;
      account.assertCurrent();
      if (account.historyDir) {
        await this.ensureGlobalCodexAssets(account.historyDir, account.configDir);
        account.assertCurrent();
      } else if (isManagedIsolatedCodexAccountHome(account.configDir)) {
        try {
          const rules = await prepareCodexGlobalRulesCopy(account.configDir);
          for (const warning of rules.warnings) {
            assetPrepLog.warn('Codex global asset warning', { asset: 'rules', warning });
          }
        } catch (err) {
          assetPrepLog.warn('prepare Codex global asset failed', {
            asset: 'rules',
            error: err instanceof Error ? err.message : String(err),
          });
        }
        account.assertCurrent();
      }
      return { CODEX_HOME: account.configDir };
    }
    this.ensureInvalidationMarkerLoaded();
    await this.ensureGlobalCodexAssets();
    const env: Record<string, string> = { CODEX_HOME: this.codexHome };
    const apiKey = readClaudeApiKey();
    if (apiKey) env[CODEX_GATEWAY_ENV_KEY] = apiKey;
    if (options?.credentialMode === 'provider-oauth') {
      env[CODEX_GATEWAY_ENV_KEY] = apiKey || CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY;
      return env;
    }
    if (options?.credentialMode === 'gateway-key') {
      return env;
    }
    let reconciled = false;
    if (this.oauthInvalidatedReason) {
      reconciled = await this.clearStaleInvalidationIfSystemCodexChanged();
    }
    if (!this.oauthInvalidatedReason && !reconciled) {
      await this.reconcileWithSystemCodex(options?.retrySharedLink ? { ignoreBackoff: true } : undefined);
    }
    return env;
  }

  async hasCodexOAuthLogin(): Promise<boolean> {
    return (await this.getAccessToken()) != null;
  }

  hasCodexOAuthLoginReadOnly(): boolean {
    if (this.devReadOnlyDetached) return false;
    if (this.oauthInvalidatedReason) return false;
    if (!isNativeProviderAuthBound('openai')) return false;
    const authPath = path.join(this.codexHome, 'auth.json');
    if (shouldSuppressLocalCodexAuth(this.codexHome, authPath)) return false;
    return this.hasCodexOAuthLoginUnbound();
  }

  async readAccountPresentationState(): Promise<AuthState> {
    const credentialScope = this.readCodexCredentialScope();
    if (!this.hasCodexOAuthLoginReadOnly()) return {
      authenticated: false, credentialScope,
      ...(this.oauthInvalidatedReason ? { errorReason: this.oauthInvalidatedReason } : {}),
    };
    const owner = getActiveAppSession().generation;
    const state = await this.readLocalCodexAuthState();
    if (getActiveAppSession().generation !== owner) return { authenticated: false };
    return { ...state, credentialScope };
  }

  hasCodexOAuthLoginUnbound(): boolean {
    if (this.devReadOnlyDetached) return false;
    try {
      const raw = fs.readFileSync(path.join(this.codexHome, 'auth.json'), 'utf-8');
      const parsed = JSON.parse(raw) as { tokens?: { access_token?: unknown } };
      return (
        typeof parsed.tokens?.access_token === 'string' && parsed.tokens.access_token.length > 0
      );
    } catch {
      return false;
    }
  }

  readOneShotCreds(providerId?: string): { accessToken: string; accountId: string } | null {
    if ((!providerId || providerId === 'openai') && this.devReadOnlyDetached) return null;
    return readCodexOneShotCredsFromDisk(providerId);
  }

  private async readDefaultAccessToken(options?: { skipReconcile?: boolean }): Promise<string | null> {
    this.ensureInvalidationMarkerLoaded();
    let reconciled = false;
    if (!options?.skipReconcile && this.oauthInvalidatedReason) {
      reconciled = await this.clearStaleInvalidationIfSystemCodexChanged();
    }
    if (this.devReadOnlyDetached) return null;
    if (this.oauthInvalidatedReason) return null;
    if (!options?.skipReconcile && !reconciled) {
      await this.reconcileWithSystemCodex();
    }
    if (!isNativeProviderAuthBound('openai')) return null;
    const authPath = path.join(this.codexHome, 'auth.json');
    if (shouldSuppressLocalCodexAuth(this.codexHome, authPath)) return null;
    try {
      const raw = await fsp.readFile(authPath, 'utf-8');
      const obj = JSON.parse(raw) as { tokens?: { access_token?: unknown } };
      return typeof obj.tokens?.access_token === 'string' && obj.tokens.access_token.length > 0
        ? obj.tokens.access_token
        : null;
    } catch {
      return null;
    }
  }

  async getAccessToken(providerId?: string): Promise<string | null> {
    if (providerId && providerId !== 'openai') return readCodexOneShotCredsFromDisk(providerId)?.accessToken ?? null;
    return this.readDefaultAccessToken();
  }

  async getAccountId(providerId?: string): Promise<string | null> {
    if (providerId && providerId !== 'openai') return readCodexOneShotCredsFromDisk(providerId)?.accountId ?? null;
    this.ensureInvalidationMarkerLoaded();
    let reconciled = false;
    if (this.oauthInvalidatedReason) {
      reconciled = await this.clearStaleInvalidationIfSystemCodexChanged();
    }
    if (this.devReadOnlyDetached) return null;
    if (this.oauthInvalidatedReason) return null;
    if (!reconciled) {
      await this.reconcileWithSystemCodex();
    }
    if (!isNativeProviderAuthBound('openai')) return null;
    const authPath = path.join(this.codexHome, 'auth.json');
    if (shouldSuppressLocalCodexAuth(this.codexHome, authPath)) return null;
    return readCodexAccountId(authPath);
  }

  async invalidate(
    reason: string,
    context?: {
      credentialGeneration?: string | null;
      credentialAttribution?: 'unproven';
      providerId?: string;
    },
  ): Promise<void> {
    if (context?.providerId && isCodexAccountProvider(context.providerId)) {
      return;
    }
    const capturedFingerprint = parseCodexCredentialGeneration(context?.credentialGeneration);
    if (this.devOAuthWritesBlocked()) {
      log.warn('codex auth invalidated in dev read-only mode; durable credentials unchanged', {
        reason,
      });
      const credentialScope = this.readCodexCredentialScope();
      const localAuthPath = path.join(this.codexHome, 'auth.json');
      this.memoryOnlyInvalidatedSystemCredential =
        credentialScope === 'system-shared'
          ? capturedFingerprint
            ? {
                reason,
                credentialScope,
                dev: Number(capturedFingerprint.dev),
                ino: Number(capturedFingerprint.ino),
                size: capturedFingerprint.size,
                mtimeMs: capturedFingerprint.mtimeMs,
                sha256: capturedFingerprint.sha256,
              }
            : currentCodexAuthMarker(localAuthPath, reason, credentialScope)
          : null;
      this.oauthInvalidatedReason = reason;
      this.oauthInvalidatedCredentialScope = credentialScope;
      this.oauthRecoveryRequiredReason = null;
      this.oauthRecoveryCredentialScope = undefined;
      this.suppressSystemCodexReconcile = true;
      await this.logout({ preserveInvalidatedReason: true });
      if (
        this.oauthInvalidatedReason === reason &&
        this.oauthInvalidatedCredentialScope === credentialScope &&
        this.onInvalidatedBroadcast
      ) {
        try {
          await this.onInvalidatedBroadcast(reason, credentialScope, true);
        } catch (error) {
          log.warn('onInvalidatedBroadcast threw', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return;
    }
    if (context?.credentialAttribution === 'unproven') {
      this.ensureInvalidationMarkerLoaded();
      const existingMarker = readInvalidatedSystemCodexAuthMarker(this.codexHome);
      if (existingMarker && isDurableDisconnectMarker(existingMarker)) {
        log.info('ignoring unproven Codex invalidation after explicit disconnect', { reason });
        return;
      }
      if (this.pendingLogin || this.loginCancellationOpen) {
        log.info('ignoring unproven Codex invalidation while a tracked login is active', { reason });
        return;
      }
      const credentialScope = this.readCodexCredentialScope();
      const localAuthPath = path.join(this.codexHome, 'auth.json');
      const activeOwnerId = getActiveAppSession().dataOwnerId;
      const recoveryOwnerId =
        credentialScope === 'system-shared' && activeOwnerId && isNativeProviderAuthBound('openai')
          ? activeOwnerId
          : undefined;
      const markerCommitted = writeUnprovenCodexAuthSuppressionMarker(
        this.codexHome,
        getSystemCodexAuthPath(),
        localAuthPath,
        reason,
        credentialScope,
        recoveryOwnerId,
      );
      let durableFallbackCommitted = false;
      let effectiveCredentialScope = credentialScope;
      if (!markerCommitted) {
        log.error('failed to persist unproven Codex suppression marker; revoking provider claim', {
          reason,
          credentialScope,
        });
        try {
          unbindNativeProviderAuth('openai', { revoked: true });
          durableFallbackCommitted = isNativeProviderAuthRevoked('openai');
          if (durableFallbackCommitted) effectiveCredentialScope = 'unknown';
        } catch (err) {
          log.error('failed to persist fallback Codex provider revocation', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      this.memoryOnlyInvalidatedSystemCredential = markerCommitted
        ? null
        : credentialScope === 'system-shared'
          ? currentCodexAuthMarker(localAuthPath, reason, credentialScope)
          : null;
      this.oauthInvalidatedReason = reason;
      this.oauthInvalidatedCredentialScope = effectiveCredentialScope;
      this.oauthRecoveryRequiredReason = null;
      this.oauthRecoveryCredentialScope = undefined;
      this.suppressSystemCodexReconcile = true;
      log.warn('codex child auth invalidated without credential attribution; preserving auth.json', {
        reason,
        credentialScope,
        markerCommitted,
        durableFallbackCommitted,
      });
      if (this.onInvalidatedBroadcast) {
        try {
          await this.onInvalidatedBroadcast(
            reason,
            effectiveCredentialScope,
            this.devOAuthWritesBlocked(),
          );
        } catch (error) {
          log.warn('onInvalidatedBroadcast threw', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return;
    }
    this.warnDevOAuthWriteOverride('invalidation');
    this.ensureInvalidationMarkerLoaded();
    log.warn('codex auth invalidated', { reason });
    const localAuthPath = path.join(this.codexHome, 'auth.json');
    const existingMarker = readInvalidatedSystemCodexAuthMarker(this.codexHome);
    if (
      existingMarker !== null &&
      isDurableDisconnectMarker(existingMarker) &&
      (!existsSync(localAuthPath) || shouldSuppressLocalCodexAuth(this.codexHome, localAuthPath))
    ) {
      log.info('ignoring stale Codex invalidation after explicit disconnect', { reason });
      return;
    }
    const currentLocalFingerprint = currentCodexCredentialGeneration(localAuthPath);
    const loginCleanupOwnsMissingCredential = Boolean(
      this.pendingLogin &&
      this.loginCancellationOpen &&
      capturedFingerprint &&
      !currentLocalFingerprint,
    );
    if (loginCleanupOwnsMissingCredential) {
      log.info('ignoring stale Codex invalidation during login credential cleanup', { reason });
      return;
    }
    const credentialContentChanged = Boolean(
      capturedFingerprint &&
      currentLocalFingerprint &&
      capturedFingerprint.sha256 !== currentLocalFingerprint.sha256,
    );
    const credentialIdentityChanged = Boolean(
      credentialContentChanged &&
      capturedFingerprint &&
      currentLocalFingerprint &&
      capturedFingerprint.ino !== '0' &&
      currentLocalFingerprint.ino !== '0' &&
      (capturedFingerprint.dev !== currentLocalFingerprint.dev ||
        capturedFingerprint.ino !== currentLocalFingerprint.ino),
    );
    if (credentialContentChanged && (credentialIdentityChanged || this.loginCancellationOpen)) {
      log.info('ignoring stale Codex invalidation from an older credential generation', {
        reason,
      });
      return;
    }
    const invalidatedFingerprint: CodexAuthFileFingerprint | null =
      credentialContentChanged || !capturedFingerprint
        ? null
        : {
            dev: Number(capturedFingerprint.dev),
            ino: Number(capturedFingerprint.ino),
            size: capturedFingerprint.size,
            mtimeMs: capturedFingerprint.mtimeMs,
            sha256: capturedFingerprint.sha256,
          };
    const detectedCredentialScope = this.readCodexCredentialScope();
    const credentialScope =
      context && detectedCredentialScope === 'system-shared' && !invalidatedFingerprint
        ? 'unknown'
        : detectedCredentialScope;
    const activeOwnerId = getActiveAppSession().dataOwnerId;
    const recoveryOwnerId =
      credentialScope === 'system-shared' && activeOwnerId && isNativeProviderAuthBound('openai')
        ? activeOwnerId
        : undefined;
    this.oauthInvalidatedReason = reason;
    this.oauthInvalidatedCredentialScope = credentialScope;
    this.oauthRecoveryRequiredReason = null;
    this.oauthRecoveryCredentialScope = undefined;
    this.suppressSystemCodexReconcile = true;
    const markerCommitted = writeInvalidatedSystemCodexAuthMarker(
      this.codexHome,
      getSystemCodexAuthPath(),
      reason,
      localAuthPath,
      credentialScope,
      recoveryOwnerId,
      invalidatedFingerprint ?? undefined,
    );
    let durableFallbackCommitted = false;
    let effectiveCredentialScope = credentialScope;
    if (!markerCommitted) {
      log.error('failed to persist Codex invalidation marker; keeping process fail-closed', {
        reason,
        credentialScope,
      });
      try {
        unbindNativeProviderAuth('openai', { revoked: true });
        durableFallbackCommitted = isNativeProviderAuthRevoked('openai');
        if (durableFallbackCommitted) {
          effectiveCredentialScope = 'unknown';
          this.oauthInvalidatedCredentialScope = effectiveCredentialScope;
        }
      } catch (err) {
        log.error('failed to persist fallback Codex provider revocation', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    try {
      unbindNativeProviderAuth('openai');
    } catch (err) {
      log.warn('early unbind after Codex invalidation failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      await this.logout({
        preserveInvalidatedReason: true,
        invalidationMarkerCommitted: markerCommitted || durableFallbackCommitted,
      });
    } catch (err) {
      log.warn('Codex invalidation cleanup did not fully settle', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (
      this.oauthInvalidatedReason !== reason ||
      this.oauthInvalidatedCredentialScope !== effectiveCredentialScope
    ) {
      return;
    }
    if (this.onInvalidatedBroadcast) {
      try {
        await this.onInvalidatedBroadcast(reason, effectiveCredentialScope);
      } catch (e) {
        log.warn('onInvalidatedBroadcast threw', { error: (e as Error).message });
      }
    }
  }
}

export const desktopClaudeAuthAdapter = new DesktopClaudeAuthAdapter();
export const desktopCodexAuthAdapter = new DesktopCodexAuthAdapter();

export function readCodexOneShotCreds(
  adapter: DesktopCodexAuthAdapter = desktopCodexAuthAdapter,
  providerId?: string,
): { accessToken: string; accountId: string } | null {
  return adapter.readOneShotCreds(providerId);
}
