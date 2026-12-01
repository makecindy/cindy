import { randomUUID } from 'node:crypto';
import type { AgentKind, AccountRateLimitsResponse, ConsumeAccountRateLimitResetCreditParams, ConsumeAccountRateLimitResetCreditResponse } from '@cindy/maker-core';
import {
  isProviderSharePeer,
  isScopedPeer,
  MODEL_FAVORITES_APPLY,
  MODEL_FAVORITES_CHANGED,
  MODEL_FAVORITES_GET,
  type InvokeResultPayload,
  type RemoteModelFavorite,
} from '@cindy/device-link';
import type {
  MobileCodexRateLimitAccount,
  MobileCodexRateLimitResetResult,
  MobileCodexRateLimitsResult,
} from '@cindy/maker-shared/device-link-contract';
import { RICH_ANSWER_CALL_CHANNEL } from '@cindy/maker-shared/rich-answer';
import { matchScopedWindowForModel } from '@cindy/maker-shared/subscription-usage';
import { CLAUDE_QUOTA_STATE_READ, type ClaudeQuotaClear } from '../../desktop/src/shared/claudeQuotaState.js';
import type { ClaudeSubscriptionUsageSnapshot } from '../../desktop/src/shared/claudeSubscriptionUsage.js';
import type { XaiSubscriptionUsageSnapshot } from '../../desktop/src/shared/xaiSubscriptionUsage.js';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, type ControlledModelLocation } from '../../desktop/src/shared/controlledModelCatalog.js';
import type { InstalledGhost } from '../../desktop/src/shared/ghost.js';
import { GHOST_COMPOSER_LIST_CHANNEL } from '../../desktop/src/shared/ghostComposer.js';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../desktop/src/shared/pluginEngines.js';
import {
  codexResetScope,
  isPluginEngineProviderIdShape,
  isSubscriptionPoolProviderIdShape,
  isSubscriptionProvider,
  pluginLoginErrorKeys,
  SUBSCRIPTION_ACCOUNTS_CHANGED,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  type SubscriptionAccountCommand,
  type SubscriptionAccountUsage,
  type SubscriptionAccountView,
  type SubscriptionPoolScheduling,
  type SubscriptionPoolView,
  type SubscriptionProvider,
  type SubscriptionSessionAccountQuery,
  type SubscriptionSessionAccountView,
} from '../../desktop/src/shared/subscriptionAccounts.js';
import type { BotToolsetContext } from '../../desktop/src/shared/botRemoteCapabilities.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../desktop/src/main/appSessionState.js';
import {
  finishRemoteGhostComposerList,
  prepareRemoteGhostComposerListRequest,
} from '../../desktop/src/main/cindy-brain/ghostComposerIpcCore.js';
import { listDisabledGhostIdsForWorkdir } from '../../desktop/src/main/cindy-brain/ghostWorkdirPrefs.js';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke, type DeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.js';
import type { createInvokeRegistry } from '../../desktop/src/main/device-link/invokeRegistryCore.js';
import { getAllSpendDays, localDayKey } from '../../desktop/src/main/localDb/dailySpend.js';
import { getModelUsageSince } from '../../desktop/src/main/localDb/dailyModelUsage.js';
import { getSessionUsageSince } from '../../desktop/src/main/localDb/dailySessionUsage.js';
import { readRemoteBotSessionAccessBatch } from '../../desktop/src/main/localDb/ipc/botRemoteSessionAccess.js';
import { onClaudeSessionRouteChange, readClaudeSessionRoute } from '../../desktop/src/main/maker-host/claude-session-route-registry.js';
import { isNativeProviderAuthBound } from '../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { codexAccountDisplayKey } from '../../desktop/src/main/maker-host/codex-auth-identity.js';
import { readCodexLocalAuthState } from '../../desktop/src/main/maker-host/codex-local-auth-state.js';
import { copyProviderDisableOverrides } from '../../desktop/src/main/maker-host/model-disable-store.js';
import { subscriptionImageModelId } from '../../desktop/src/main/cindy-media/sharedSubscriptionImage.js';
import { readLegacySubscriptionQuota } from '../../desktop/src/main/subscription-accounts/legacyQuota.js';
import { createPluginRegistry, type PluginRegistry } from '../../desktop/src/main/maker-host/plugins/index.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../../desktop/src/main/maker-ipc/channels.js';
import { createControlledModelCatalogReader } from '../../desktop/src/main/maker-ipc/controlledModelCatalog.js';
import { registerPluginListHandler } from '../../desktop/src/main/maker-ipc/pluginListHandler.js';
import {
  onPluginEngineAccountsChanged,
  readPluginEngineSessionAccount,
  runPluginEngineAccountCommand,
} from '../../desktop/src/main/plugin-engine-accounts/runtime.js';
import { isAccountServiceUnreachable } from '../../desktop/src/main/subscription-accounts/accountServiceError.js';
import {
  parseSubscriptionAccountCommand,
  parseSubscriptionSessionAccountQuery,
} from '../../desktop/src/main/subscription-accounts/commands.js';
import {
  accountDirectory,
  defaultPool,
  readAccountBinding,
  readLegacyCodexAccountId,
  readLegacyCodexProviderId,
  readPool,
  updatePool,
} from '../../desktop/src/main/subscription-accounts/store.js';
import {
  accountOwnProvider,
  accountProviderId,
  createSubscriptionProvider,
  deleteCreatedSubscriptionProvider,
  pinnedOwnAccount,
  placeSubscriptionAccount,
  providerAccounts,
  readProviderStrategy,
  readSubscriptionAccountName,
  resolveSubscriptionPoolProvider,
  writeProviderStrategy,
  writeSubscriptionAccountName,
} from '../../desktop/src/main/subscription-accounts/placement.js';
import { subscriptionUsageView } from '../../desktop/src/main/subscription-accounts/usageView.js';
import {
  providerGroupCodexUsageFromReads,
  providerGroupCodexUsageSnapshot,
  providerGroupMemberUsageState,
  type ProviderGroupCodexUsageSnapshot,
} from '../../desktop/src/main/provider-group/usage.js';
import {
  readStoredAccountUsage,
  readStoredLegacyAccountUsage,
  writeStoredAccountUsage,
} from '../../desktop/src/main/usage/accountUsageStorage.js';
import type { ClaudeAccountUsageSnapshot } from '../../desktop/src/main/usage/claudeAccountUsage.js';
import {
  CodexRateLimitResetRejectedError,
  createCodexRateLimitResetService,
  type CodexRateLimitAccountIdentity,
} from '../../desktop/src/main/usage/codexRateLimitReset.js';
import { codexResetAccountKey, codexResetAutoUseStore } from '../../desktop/src/main/usage/codexResetAutoUseStore.js';
import {
  createUsageTaskDeltaCache,
  parseUsageDeviceRowsRequest,
  readUsageDeviceRows,
  type UsageDeviceRowsRequest,
  type UsageDeviceRowsResponse,
} from '../../desktop/src/main/usage/usageDeviceRows.js';
import {
  readAgentTodayUsage,
  readClaudeSubscriptionUsageSnapshot,
  readCodexAccountUsageSnapshot,
  readXaiSubscriptionUsageSnapshot,
  recordCodexAccountUsageSnapshot,
  type AgentTodayUsage,
  type RateLimitSnapshot,
} from '../../desktop/src/main/usageBroadcasterCore.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { requireString, throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { applyHostModelFavorite, getHostModelFavorites } from './agent/model-favorites.js';

const log = createLogger('host-device-link-usage-plugins');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CODEX_RESET_AUTO_USE_KEYS = new Set(['enabled', 'lowQuota', 'minimumDays', 'expiring', 'expiryMinutes']);
export const CODEX_POOL_RESET_PREFIX = 'openai-account:';

/**
 * Resolve `openai-account:<accountId>` strictly against the current owner's saved OpenAI
 * subscription pool. Never accepts caller-supplied paths and never falls back to default.
 */
export function resolveHostPooledCodexResetAccount(
  providerId: string,
): { accountId: string; directory: string } | null {
  if (!providerId.startsWith(CODEX_POOL_RESET_PREFIX)) return null;
  const accountId = providerId.slice(CODEX_POOL_RESET_PREFIX.length);
  if (!accountId || accountId === 'default') {
    throwIpcError('PRECONDITION_FAILED', 'Subscription account unavailable');
  }
  if (readLegacyCodexProviderId(accountId)) {
    throwIpcError('PRECONDITION_FAILED', 'Use the original account connection');
  }
  const pool = readPool('openai');
  const placedProvider = accountProviderId('openai', accountId);
  const disconnected = placedProvider === 'openai' && Boolean(pool?.disconnected);
  if (!pool || disconnected || !pool.accounts.some(account => account.id === accountId)) {
    throwIpcError('PRECONDITION_FAILED', 'Subscription account unavailable');
  }
  let directory: string;
  try {
    directory = accountDirectory('openai', accountId);
  } catch {
    throwIpcError('PRECONDITION_FAILED', 'Subscription account unavailable');
  }
  return { accountId, directory };
}

/**
 * Auth-adapter `getState` helper for `openai-account:<accountId>` (used by Host's
 * `createCodexLocalCliAuth` so Codex preflight checks resolve the exact same pool member
 * directory as `getAuthEnv` and `readHostCodexAccountIdentity`).
 */
export async function resolveHostPooledCodexAuthState(providerId: string) {
  try {
    const resolved = resolveHostPooledCodexResetAccount(providerId);
    if (!resolved) return { authenticated: false as const, errorReason: 'not_connected' };
    return await readCodexLocalAuthState(resolved.directory);
  } catch {
    return { authenticated: false as const, errorReason: 'not_connected' };
  }
}

/** Auth-adapter `getAuthEnv` helper for `openai-account:<accountId>`. */
export function resolveHostPooledCodexAuthEnv(providerId: string): { CODEX_HOME: string } {
  const resolved = resolveHostPooledCodexResetAccount(providerId);
  if (!resolved) throw new Error('PRECONDITION_FAILED: Subscription account unavailable');
  return { CODEX_HOME: resolved.directory };
}

const KNOWN_SUBSCRIPTION_FAILURE_REASONS = new Set([
  ...pluginLoginErrorKeys.keys(),
  'login_cancelled', 'login_failed', 'login_in_progress', 'not_a_subscription',
  'codex_provider_managed_auth', 'account_mismatch', 'account_identity_unknown', 'account_signed_in_elsewhere',
  'timeout', 'local_unavailable', 'not_signed_in', 'token_not_permitted', 'token_unsupported',
  'Account is in use', 'Account not found', 'Too many subscription accounts',
  'Subscription accounts changed', 'Codex CLI unavailable',
]);

export interface HostCodexRateLimitsPorts {
  readRateLimits(providerId?: string): Promise<AccountRateLimitsResponse>;
  consumeResetCredit(
    params: ConsumeAccountRateLimitResetCreditParams,
    providerId?: string,
  ): Promise<ConsumeAccountRateLimitResetCreditResponse>;
  readAccountIdentity(providerId?: string): Promise<CodexRateLimitAccountIdentity>;
  isOpenAiSubscriptionProviderId?(providerId: string): boolean;
}

export interface HostUsagePorts {
  readApiKey?(): string | null;
  readAgentTodayUsage?(agentKind: AgentKind): Promise<AgentTodayUsage>;
  readCodexAccountUsageSnapshot?(providerId?: string): Promise<RateLimitSnapshot | null>;
  readClaudeAccountUsageSnapshot?(): ClaudeAccountUsageSnapshot | null;
  readClaudeAccountQuotaClear?(): ClaudeQuotaClear | null;
  triggerClaudeAccountUsageRefresh?(force: boolean): Promise<void>;
  readClaudeSubscriptionUsageSnapshot?(providerId?: string, options?: { fresh?: boolean }): Promise<ClaudeSubscriptionUsageSnapshot | null>;
  readXaiSubscriptionUsageSnapshot?(providerId?: string, options?: { fresh?: boolean }): Promise<XaiSubscriptionUsageSnapshot | null>;
  readUsageDeviceRows?(request: UsageDeviceRowsRequest): Promise<UsageDeviceRowsResponse>;
  codexRateLimits?: HostCodexRateLimitsPorts;
  readCodexRateLimitsOverride?(providerId?: string): Promise<MobileCodexRateLimitsResult>;
  consumeCodexRateLimitResetOverride?(idempotencyKey: string, providerId?: string): Promise<MobileCodexRateLimitResetResult>;
  setCodexResetAutoUseOverride?(
    patch: Record<string, unknown> | null,
    accountKey: string,
    providerId?: string,
  ): Promise<MobileCodexRateLimitsResult>;
}

export interface HostSubscriptionAccountsPorts {
  isPluginEngineRemoteOffered?(providerId: string, model?: string): boolean;
  readSessionAccount?(
    provider: SubscriptionProvider,
    query: SubscriptionSessionAccountQuery,
    options: { remote: boolean; ownComputer: boolean },
  ): Promise<SubscriptionSessionAccountView>;
  readUsage?(providerId?: string): Promise<{ scope: 'local'; accounts: unknown[] }>;
  executeCommand?(command: SubscriptionAccountCommand): Promise<SubscriptionPoolView>;
  readPoolUsage?(providerId: string): Promise<unknown>;
  readPoolModelAvailability?(providerId: string, model: string, options: { remote: boolean; ownComputer: boolean }): Promise<boolean>;
  readPoolScheduling?(
    providerId: string,
    model: string,
    options: { remote: boolean; ownComputer: boolean; capability?: 'image.generate' },
  ): Promise<SubscriptionPoolScheduling>;
}

export interface HostModelCatalogPorts {
  locations?(): Promise<{ status: 'complete' | 'degraded'; locations: ControlledModelLocation[] }>;
  retryShareDirectory?(agentDeviceId: string): Promise<{ receivedChangeSequence?: number }>;
  invoke?(deviceId: string, channel: string, args: unknown[], assertOwner: () => void): Promise<InvokeResultPayload>;
}

export interface HostModelFavoritesPorts {
  get(): Promise<RemoteModelFavorite[]>;
  apply(mutation: unknown): Promise<RemoteModelFavorite[]>;
}

export interface HostComposerPluginsPorts {
  listAvailableGhosts(): Promise<InstalledGhost[]>;
  disabledIds?(workingDir: string): string[];
}

export interface HostPluginListPorts {
  getPluginRegistry?(): Pick<PluginRegistry, 'listPlugins'>;
  isBotToolsetAvailable?(input: BotToolsetContext & { toolsetId: string }): boolean;
}

export interface HostUsageAndPluginsRegisterArgs {
  registry: ReturnType<typeof createInvokeRegistry>;
  current(): boolean;
  assertCurrent(): void;
  refuseWhileHeld(): void;
  /** Coexistence plan A: true while a desktop holds this profile. */
  isProfileHeld(): boolean;
  /** Live controller authorization check (false once remote control is off or the controller is revoked). */
  isControllerAuthorized(controllerDeviceId: string): boolean;
  emitScoped(channel: string, payload: unknown): void;
  defaultCatalogLocations(): Promise<{ status: 'complete' | 'degraded'; locations: ControlledModelLocation[] }>;
  defaultCatalogInvoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    assertOwner: () => void,
  ): Promise<InvokeResultPayload>;
  usage?: HostUsagePorts;
  subscriptionAccounts?: HostSubscriptionAccountsPorts;
  modelCatalog?: HostModelCatalogPorts;
  modelFavorites?: HostModelFavoritesPorts;
  composerPlugins?: HostComposerPluginsPorts;
  pluginList?: HostPluginListPorts;
  answerPluginCall?(caller: string, sessionId: string, raw: unknown): Promise<unknown>;
  setRemoteSubscriptionUsageReaders(readers: {
    claude: ((providerId?: string, options?: { fresh?: boolean }) => Promise<unknown>) | null;
    xai: ((providerId?: string, options?: { fresh?: boolean }) => Promise<unknown>) | null;
  }): void;
  setRemoteSubscriptionPoolQuotaReader?(
    reader: ((channel: string, args: unknown[]) => Promise<unknown | undefined>) | null,
  ): void;
}

function isOwnComputerContext(context: DeviceLinkInvokeContext | null): boolean {
  return !!context && !context.sharedTask && !isProviderSharePeer(context.controllerDeviceId);
}

function assertSameAccountOwner(message = 'An authorized same-account device link is required'): DeviceLinkInvokeContext {
  const source = getDeviceLinkInvokeContext();
  if (!source || source.sharedTask || isScopedPeer(source.controllerDeviceId)) {
    throwIpcError('PERMISSION_DENIED', message);
  }
  return source;
}

function mapSubscriptionError(error: unknown, action: string, providerId: string): never {
  const reason = error instanceof Error ? error.message : '';
  const unreachable = isAccountServiceUnreachable(error);
  if (reason !== 'login_cancelled') {
    log.warn('subscription account command failed', {
      action,
      providerId,
      reason: unreachable
        ? 'account_service_unreachable'
        : KNOWN_SUBSCRIPTION_FAILURE_REASONS.has(reason)
          ? reason
          : error instanceof Error ? error.name : typeof error,
    });
  }
  if (reason === 'Account not found' || reason === 'Unknown subscription provider') {
    throwIpcError('NOT_FOUND', 'Subscription account not found');
  }
  if (unreachable) {
    throwIpcError(
      'SUBSCRIPTION_ACCOUNT_UNREACHABLE',
      'The account service could not be reached; the sign-in could not be confirmed',
    );
  }
  if (reason === 'codex_provider_managed_auth') {
    throwIpcError('SUBSCRIPTION_CODEX_PROVIDER_AUTH', 'The active Codex provider does not expose a ChatGPT account');
  }
  if (reason === 'account_mismatch') {
    throwIpcError('SUBSCRIPTION_CLAUDE_ACCOUNT_MISMATCH', 'Sign in again with the selected Claude account');
  }
  if (reason === 'account_signed_in_elsewhere') {
    throwIpcError(
      'SUBSCRIPTION_ACCOUNT_SIGNED_IN_ELSEWHERE',
      'The CLI is still signed in as another account; sign it out before signing in again',
    );
  }
  if (reason === 'account_identity_unknown') {
    throwIpcError('SUBSCRIPTION_CLAUDE_IDENTITY_UNKNOWN', 'The selected Claude account identity could not be confirmed');
  }
  if (reason === 'not_signed_in') {
    throwIpcError('SUBSCRIPTION_CLAUDE_TOKEN_NEEDS_LOGIN', 'Sign in to the Claude account before creating its long-lived token');
  }
  if (reason === 'token_not_permitted') {
    throwIpcError('SUBSCRIPTION_CLAUDE_TOKEN_NOT_PERMITTED', 'The organization does not permit long-lived Claude tokens');
  }
  if (reason === 'token_unsupported') {
    throwIpcError('SUBSCRIPTION_CLAUDE_TOKEN_UNSUPPORTED', 'This account cannot use a long-lived Claude token here');
  }
  throwIpcError(
    reason === 'login_cancelled' ? 'SUBSCRIPTION_LOGIN_CANCELLED' : 'SUBSCRIPTION_ACCOUNT_FAILED',
    'Could not update the subscription account',
  );
}

function storedUsageToAccountUsage(provider: SubscriptionProvider, raw: unknown): SubscriptionAccountUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (provider === 'anthropic') {
    return { claude: raw as ClaudeSubscriptionUsageSnapshot };
  }
  const codex = raw as Record<string, unknown>;
  const rawBuckets = codex.appServerBuckets;
  const buckets: NonNullable<SubscriptionAccountUsage['codex']>['buckets'] = {};
  if (rawBuckets && typeof rawBuckets === 'object' && !Array.isArray(rawBuckets)) {
    for (const [id, entry] of Object.entries(rawBuckets as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const bucket = entry as Record<string, unknown>;
      buckets[id] = {
        ...(typeof bucket.planType === 'string' ? { planType: bucket.planType } : {}),
        limitId: typeof bucket.limitId === 'string' ? bucket.limitId : null,
        limitName: typeof bucket.limitName === 'string' ? bucket.limitName : null,
        updatedAt: typeof bucket.updatedAt === 'number' ? bucket.updatedAt : null,
        primary: (bucket.primary ?? null) as NonNullable<SubscriptionAccountUsage['codex']>['buckets'][string]['primary'],
        secondary: (bucket.secondary ?? null) as NonNullable<SubscriptionAccountUsage['codex']>['buckets'][string]['secondary'],
      };
    }
  }
  if (Object.keys(buckets).length === 0) return undefined;
  const credits = codex.credits && typeof codex.credits === 'object' && !Array.isArray(codex.credits)
    ? codex.credits as NonNullable<SubscriptionAccountUsage['codex']>['credits']
    : null;
  return {
    codex: {
      ...(typeof codex.planType === 'string' ? { planType: codex.planType } : {}),
      buckets,
      credits,
    },
  };
}

async function readDefaultSubscriptionPoolView(
  providerId: string,
  taskId?: string,
): Promise<SubscriptionPoolView> {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) throw new Error('Unknown subscription provider');
  const pool = readPool(ref.kind);
  const effectivePool = pool ?? defaultPool();
  const members = providerAccounts(ref.kind, effectivePool.accounts, ref.providerId);
  const isBuiltInDisconnected = Boolean(effectivePool.disconnected && ref.providerId === ref.kind);
  const accounts: SubscriptionAccountView[] = await Promise.all(members.map(async (account) => {
    const label = readSubscriptionAccountName(ref.kind, account.id);
    const legacyKeys = account.id === 'default'
      ? [ref.kind === 'anthropic' ? 'claude-code' : 'codex']
      : [];
    const stored = (await readStoredAccountUsage(ref.kind, account.id, legacyKeys).catch(() => null))
      ?? (account.id === 'default'
        ? await readStoredLegacyAccountUsage(ref.kind, account.id, legacyKeys).catch(() => null)
        : null);
    const usage = storedUsageToAccountUsage(ref.kind, stored);
    const accountDisconnected = Boolean(effectivePool.disconnected && accountProviderId(ref.kind, account.id) === ref.kind);
    const authenticated = account.id === 'default'
      ? !accountDisconnected && isNativeProviderAuthBound(ref.kind)
      : Boolean(account.linkedLogin || account.lastConfirmedIdentity || usage);
    let directory = '';
    try { directory = accountDirectory(ref.kind, account.id); } catch { /* empty */ }
    const {
      lastConfirmedIdentity: _lci,
      reloginIdentity: _ri,
      linkedLogin: _ll,
      longLivedToken: _llt,
      ...baseAccount
    } = account;
    return {
      ...baseAccount,
      ...(label ? { label } : {}),
      ...(account.lastConfirmedIdentity ? { identity: account.lastConfirmedIdentity } : {}),
      directory,
      status: authenticated ? 'ready' : 'signed-out',
      running: 0,
      ...(ref.kind === 'openai'
        ? { codexResetProviderId: readLegacyCodexProviderId(account.id) ?? codexResetScope(account.id) }
        : {}),
      ...(usage ? { usage } : {}),
    };
  }));
  const boundAccountId = taskId
    ? readAccountBinding(`task:${taskId}`, ref.kind)?.accountId ?? null
    : undefined;
  return {
    providerId: ref.providerId,
    kind: ref.kind,
    configured: Boolean(pool && !isBuiltInDisconnected && members.length > 0),
    strategy: ref.providerId === ref.kind
      ? effectivePool.strategy
      : (readProviderStrategy(ref.providerId) ?? effectivePool.strategy),
    ...(boundAccountId !== undefined ? { boundAccountId } : {}),
    accounts,
  };
}

async function readDefaultSubscriptionUsage(providerId?: string): Promise<{ scope: 'local'; accounts: unknown[] }> {
  const now = Date.now();
  const accounts: unknown[] = [];
  for (const provider of ['anthropic', 'openai'] as const) {
    const pool = readPool(provider) ?? defaultPool();
    for (const account of pool.accounts) {
      const targetProviderId = accountProviderId(provider, account.id);
      // Disconnecting the built-in provider affects only accounts still placed in that built-in provider;
      // independent created providers stay visible and usable.
      if (pool.disconnected && targetProviderId === provider) continue;
      if (providerId && targetProviderId !== providerId) continue;
      if (account.id === 'default' && !isNativeProviderAuthBound(provider)) continue;
      const legacyKeys = account.id === 'default'
        ? [provider === 'anthropic' ? 'claude-code' : 'codex']
        : [];
      const stored = (await readStoredAccountUsage(provider, account.id, legacyKeys).catch(() => null))
        ?? (account.id === 'default'
          ? await readStoredLegacyAccountUsage(provider, account.id, legacyKeys).catch(() => null)
          : null);
      const usage = storedUsageToAccountUsage(provider, stored);
      const authenticated = account.id === 'default'
        ? isNativeProviderAuthBound(provider)
        : Boolean(account.linkedLogin || account.lastConfirmedIdentity || usage);
      const updatedAt = stored && typeof stored === 'object' && typeof (stored as { updatedAt?: unknown }).updatedAt === 'number'
        ? (stored as { updatedAt: number }).updatedAt
        : undefined;
      accounts.push(subscriptionUsageView({
        providerId: targetProviderId,
        provider,
        accountId: account.id,
        authenticated,
        usage,
        updatedAt,
      }, now));
    }
  }
  return { scope: 'local', accounts };
}

async function readDefaultSubscriptionSessionAccount(
  provider: SubscriptionProvider,
  keys: SubscriptionSessionAccountQuery,
): Promise<SubscriptionSessionAccountView> {
  const pool = readPool(provider);
  if (!pool) return { providerId: provider, state: 'legacy' };
  const requestedRoute = keys.routeProviderId ?? keys.legacyProviderId ?? provider;
  const requestedRef = resolveSubscriptionPoolProvider(requestedRoute);
  if (!requestedRef || requestedRef.kind !== provider) return { providerId: provider, state: 'unavailable' };
  const routeEcho = keys.routeProviderId || keys.legacyProviderId ? { routeProviderId: requestedRoute } : {};
  const legacyAccountId = provider === 'openai' && keys.legacyProviderId
    ? readLegacyCodexAccountId(keys.legacyProviderId) : undefined;
  const binding = [
    keys.sessionId ? `task:${keys.sessionId}` : '',
    keys.nativeSessionId ? `native:${keys.nativeSessionId}` : '',
  ]
    .filter(Boolean)
    .map(key => readAccountBinding(key, provider))
    .find(Boolean)
    ?? (legacyAccountId ? { accountId: legacyAccountId } : undefined)
    ?? ((requestedRef.providerId !== provider || keys.nativeSessionId) && pinnedOwnAccount(requestedRef)
      ? { accountId: pinnedOwnAccount(requestedRef)! }
      : undefined);
  const members = providerAccounts(provider, pool.accounts, requestedRoute);
  const requestedDisconnected = Boolean(pool.disconnected && requestedRef.providerId === provider);
  const onlyDefault = !requestedDisconnected && members.length === 1 && members[0].id === 'default' && !members[0].paused;
  if (!binding) {
    return {
      providerId: provider,
      ...routeEcho,
      state: onlyDefault || keys.nativeSessionId ? 'legacy' : 'unassigned',
    };
  }
  const index = members.findIndex(account => account.id === binding.accountId);
  const member = index >= 0 ? members[index] : pool.accounts.find(account => account.id === binding.accountId);
  const memberDisconnected = Boolean(member && pool.disconnected && accountProviderId(provider, member.id) === provider);
  if (!member || memberDisconnected) {
    return { providerId: provider, ...routeEcho, state: 'unavailable' };
  }
  const legacyKeys = member.id === 'default' ? [provider === 'anthropic' ? 'claude-code' : 'codex'] : [];
  const stored = (await readStoredAccountUsage(provider, member.id, legacyKeys).catch(() => null))
    ?? (member.id === 'default'
      ? await readStoredLegacyAccountUsage(provider, member.id, legacyKeys).catch(() => null)
      : null);
  const usage = storedUsageToAccountUsage(provider, stored);
  const authenticated = member.id === 'default'
    ? isNativeProviderAuthBound(provider)
    : Boolean(member.linkedLogin || member.lastConfirmedIdentity || usage);
  return {
    providerId: provider,
    ...routeEcho,
    state: 'bound',
    account: {
      isDefault: member.id === 'default',
      number: index >= 0 ? index + 1 : 1,
      ...(member.lastConfirmedIdentity ? { identity: member.lastConfirmedIdentity } : {}),
      paused: member.paused,
      status: authenticated ? 'ready' : 'signed-out',
      ...(usage ? { usage } : {}),
    },
  };
}

function maskCodexEmail(email: string | null): string | null {
  if (!email) return null;
  const at = email.indexOf('@');
  if (at <= 0 || at === email.length - 1) return null;
  const local = email.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length))}***${email.slice(at)}`;
}

function maskCodexAccountId(accountId: string | null): string | null {
  if (!accountId) return null;
  return `…${accountId.slice(-6)}`;
}

function buildReadOnlyHeldCodexRateLimits(
  providerId: string,
  identity: CodexRateLimitAccountIdentity,
  cached: unknown,
): MobileCodexRateLimitsResult {
  const projected = providerGroupCodexUsageSnapshot(cached);
  const buckets = projected?.appServerBuckets ?? null;
  const general = buckets?.codex ?? buckets?.__default__ ?? projected?.webSnapshot ?? null;
  const rawPlanType = cached && typeof cached === 'object' && typeof (cached as { planType?: unknown }).planType === 'string'
    ? (cached as { planType: string }).planType
    : null;
  const planType = general?.planType ?? rawPlanType ?? null;
  const account: MobileCodexRateLimitAccount = {
    email: maskCodexEmail(identity.email),
    accountId: maskCodexAccountId(identity.accountId),
    planType,
  };
  const toDisplayWindow = (w: { usedPercent?: number | null; windowMinutes?: number | null; resetsAt?: number | null } | null | undefined) => (
    w
      ? {
          usedPercent: typeof w.usedPercent === 'number' ? w.usedPercent : 0,
          windowMinutes: w.windowMinutes ?? null,
          resetsAt: w.resetsAt ?? null,
        }
      : null
  );
  const toDisplaySnapshot = (bucket: NonNullable<typeof general>) => ({
    limitId: bucket.limitId ?? null,
    limitName: bucket.limitName ?? null,
    primary: toDisplayWindow(bucket.primary),
    secondary: toDisplayWindow(bucket.secondary),
    planType: bucket.planType ?? null,
  });
  return {
    providerId,
    account,
    rateLimits: general
      ? toDisplaySnapshot(general)
      : { limitId: null, limitName: null, primary: null, secondary: null, planType },
    rateLimitsByLimitId: buckets
      ? Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, toDisplaySnapshot(v)]))
      : null,
    rateLimitResetCredits: null,
    resetOffer: null,
  };
}

interface ProjectedPoolUsage {
  claudeUsage?: ClaudeSubscriptionUsageSnapshot | null;
  codexUsage?: ProviderGroupCodexUsageSnapshot | null;
}

/**
 * Read-only subscription-pool quota projection for `providerId` (built-in or created
 * `anthropic-sub-*` / `openai-sub-*`), returning Desktop's protocol shape
 * (`{ claudeUsage }` or `{ codexUsage: { appServerBuckets, webSnapshot, nativeAccountPool: true } }`).
 * Returns `undefined` if `providerId` is not a configured pool, or `null` if the pool is
 * off/has no cached member usage.
 */
async function readDefaultSubscriptionPoolUsage(
  providerId: string,
): Promise<ProjectedPoolUsage | null | undefined> {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return undefined;
  const pool = readPool(ref.kind);
  if (!pool) return undefined;
  if (pool.disconnected && ref.providerId === ref.kind) return null;
  const members = providerAccounts(ref.kind, pool.accounts, ref.providerId);
  const now = Date.now();
  const entries = await Promise.all(members.map(async (account) => {
    const legacyKeys = account.id === 'default'
      ? [ref.kind === 'anthropic' ? 'claude-code' : 'codex']
      : [];
    const stored = (await readStoredAccountUsage(ref.kind, account.id, legacyKeys).catch(() => null))
      ?? (account.id === 'default'
        ? await readStoredLegacyAccountUsage(ref.kind, account.id, legacyKeys).catch(() => null)
        : null);
    const claudeUsage = ref.kind === 'anthropic' && stored && typeof stored === 'object' && !Array.isArray(stored)
      ? stored as ClaudeSubscriptionUsageSnapshot
      : null;
    const codexUsage = ref.kind === 'openai' ? providerGroupCodexUsageSnapshot(stored) : null;
    const authenticated = account.id === 'default'
      ? isNativeProviderAuthBound(ref.kind)
      : Boolean(account.linkedLogin || account.lastConfirmedIdentity || claudeUsage || codexUsage);
    return { account, authenticated, claudeUsage, codexUsage };
  }));

  const eligible = entries.filter(entry => !entry.account.paused && entry.authenticated);
  if (eligible.length === 0) return null;

  const pickBest = (
    usageOf: (entry: (typeof eligible)[number]) => ReturnType<typeof providerGroupMemberUsageState>,
  ): (typeof eligible)[number] | undefined => {
    const evaluated = eligible.map((entry, index) => ({ entry, index, state: usageOf(entry) }));
    const usable = evaluated.filter(item => !item.state.limited);
    const candidates = usable.length > 0 ? usable : evaluated;
    candidates.sort((a, b) => {
      const aUrgency = a.state.urgency ?? -1;
      const bUrgency = b.state.urgency ?? -1;
      if (aUrgency !== bUrgency) return bUrgency - aUrgency;
      return a.index - b.index;
    });
    return candidates[0]?.entry;
  };

  if (ref.kind === 'anthropic') {
    const withUsage = eligible.filter(entry => entry.claudeUsage !== null);
    if (withUsage.length === 0) return null;
    const base = pickBest(entry =>
      providerGroupMemberUsageState({ claudeUsage: entry.claudeUsage }, undefined, now, 'claude-code'),
    );
    const baseUsage = base?.claudeUsage ?? withUsage[0].claudeUsage!;
    const models = new Set(
      eligible.flatMap(entry => entry.claudeUsage?.scoped?.map(w => w.modelId ?? w.modelDisplayName) ?? []),
    );
    const scoped = [...models].flatMap((model) => {
      const selected = pickBest(entry =>
        providerGroupMemberUsageState({ claudeUsage: entry.claudeUsage }, model, now, 'claude-code'),
      );
      const win = matchScopedWindowForModel(selected?.claudeUsage?.scoped, model);
      return win ? [win] : [];
    });
    return { claudeUsage: { ...baseUsage, scoped } };
  }

  const keys = new Set(
    eligible.flatMap(entry => Object.keys(entry.codexUsage?.appServerBuckets ?? {})),
  );
  const buckets = Object.fromEntries(
    [...keys].flatMap((key) => {
      const selected = pickBest(entry =>
        providerGroupMemberUsageState(
          {
            codexUsage: {
              appServerBuckets: null,
              webSnapshot: entry.codexUsage?.appServerBuckets?.[key] ?? null,
            },
          },
          undefined,
          now,
          'pi',
        ),
      );
      const bucket = selected?.codexUsage?.appServerBuckets?.[key];
      return bucket ? [[key, bucket]] : [];
    }),
  );
  const fallbackWeb = eligible.find(entry => entry.codexUsage?.webSnapshot)?.codexUsage?.webSnapshot ?? null;
  if (Object.keys(buckets).length === 0 && !fallbackWeb) return null;
  return {
    codexUsage: {
      appServerBuckets: buckets,
      webSnapshot: buckets.codex ?? buckets.__default__ ?? fallbackWeb,
      nativeAccountPool: true,
    },
  };
}

async function readSingleAccountProjectedUsage(
  provider: SubscriptionProvider,
  accountId: string,
): Promise<ProjectedPoolUsage | null> {
  const legacyKeys = accountId === 'default'
    ? [provider === 'anthropic' ? 'claude-code' : 'codex']
    : [];
  const stored = (await readStoredAccountUsage(provider, accountId, legacyKeys).catch(() => null))
    ?? (accountId === 'default'
      ? await readStoredLegacyAccountUsage(provider, accountId, legacyKeys).catch(() => null)
      : null);
  if (!stored) return null;
  if (provider === 'anthropic') {
    return typeof stored === 'object' && !Array.isArray(stored)
      ? { claudeUsage: stored as ClaudeSubscriptionUsageSnapshot }
      : null;
  }
  const codexUsage = providerGroupCodexUsageSnapshot(stored);
  return codexUsage ? { codexUsage } : null;
}

/**
 * Native-session-scoped account usage for `{ subscriptionSessionId }` queries
 * (matching Desktop `readSubscriptionSessionUsage` in `subscription-accounts/runtime.ts:2267-2283`).
 * - Returns `undefined` when unbound (retains legacy reader on built-in provider; fails closed to
 *   `null` on created providers via `legacyQuota.ts`).
 * - Returns `null` when bound account was removed, disconnected, or unbound from native auth.
 */
async function readDefaultSubscriptionSessionUsage(
  provider: SubscriptionProvider,
  nativeSessionId: string,
): Promise<ProjectedPoolUsage | null | undefined> {
  const binding = readAccountBinding(`native:${nativeSessionId}`, provider);
  if (!binding) return undefined;
  const pool = readPool(provider);
  const disconnected = Boolean(pool?.disconnected && accountProviderId(provider, binding.accountId) === provider);
  if (
    !pool
    || disconnected
    || !pool.accounts.some(account => account.id === binding.accountId)
    || (binding.accountId === 'default' && !isNativeProviderAuthBound(provider))
  ) {
    return null;
  }
  return readSingleAccountProjectedUsage(provider, binding.accountId);
}

/**
 * Legacy-controller pool quota routing (matching Desktop `readLegacySubscriptionPoolUsage` +
 * `provider-multi-subscription-accounts.md#L218-L230`).
 * - Unconfigured pool or single unpaused default account on built-in provider -> `undefined` (fall back to handler).
 * - Disconnected built-in pool -> `null` (never revive stale default snapshot).
 * - Created provider with pinned account -> that account's projected usage.
 * - Multi-account / non-default pool -> pool-available projected usage.
 */
async function readDefaultLegacySubscriptionPoolUsage(
  provider: SubscriptionProvider,
  providerId?: string,
): Promise<ProjectedPoolUsage | null | undefined> {
  const target = providerId ?? provider;
  const ref = resolveSubscriptionPoolProvider(target);
  if (!ref || ref.kind !== provider) return undefined;
  const pool = readPool(ref.kind);
  if (!pool) return undefined;
  if (pool.disconnected && ref.providerId === ref.kind) return null;
  const members = providerAccounts(provider, pool.accounts, ref.providerId);
  if (
    ref.providerId === provider
    && members.length === 1
    && members[0].id === 'default'
    && !members[0].paused
  ) {
    return undefined;
  }
  const pinned = ref.providerId !== provider ? pinnedOwnAccount(ref) : undefined;
  if (pinned) {
    const pinnedDisconnected = Boolean(pool.disconnected && accountProviderId(provider, pinned) === provider);
    if (pinnedDisconnected || !pool.accounts.some(account => account.id === pinned)) return null;
    return readSingleAccountProjectedUsage(provider, pinned);
  }
  return readDefaultSubscriptionPoolUsage(target);
}

/**
 * Registers PR D Device Link channels on the Node Host:
 * - Usage reads & Codex reset control plane (excluding model-pricing channels already in HOST_CONTRACT_CHANNELS)
 * - Subscription accounts & pool quota
 * - Controlled model catalog & model favorites
 * - Composer plugins (`ghosts:composer-list`), built-in plugin list (`maker:plugins:list`, excluding
 *   `maker:plugins:get-state` registered by Orca), and answer-component plugin calls (`maker:answer-plugin-call:v1`).
 */
export function registerHostUsageAndPluginChannels(args: HostUsageAndPluginsRegisterArgs): { dispose(): void } {
  const { registry, current, assertCurrent, refuseWhileHeld, isProfileHeld, emitScoped } = args;
  const usagePorts = args.usage;
  const usageTaskDeltaCache = createUsageTaskDeltaCache();

  // ── 1. Usage reads, Codex reset control plane, session route & API key presence ──
  registry.register(MAKER_INVOKE.USAGE_TODAY, async ([agentKind]) => {
    assertCurrent();
    const kind = requireString(agentKind, 'agentKind') as AgentKind;
    const result = await (usagePorts?.readAgentTodayUsage ?? readAgentTodayUsage)(kind);
    assertCurrent();
    return result;
  });

  registry.register(MAKER_INVOKE.USAGE_ACCOUNT, async ([agentKind, providerId]) => {
    assertCurrent();
    const kind = requireString(agentKind, 'agentKind');
    if (kind === 'codex') {
      const id = providerId === undefined ? undefined : requireString(providerId, 'providerId');
      const snapshot = await (usagePorts?.readCodexAccountUsageSnapshot ?? readCodexAccountUsageSnapshot)(id);
      assertCurrent();
      return snapshot && id && id !== 'openai' ? { ...snapshot, providerId: id } : snapshot;
    }
    if (kind === 'claude-code') {
      if (usagePorts?.triggerClaudeAccountUsageRefresh) {
        const cached = usagePorts.readClaudeAccountUsageSnapshot?.() ?? null;
        const clear = usagePorts.readClaudeAccountQuotaClear?.() ?? null;
        await usagePorts.triggerClaudeAccountUsageRefresh(cached === null && clear?.quotaState !== 'unlimited');
        assertCurrent();
      }
      const snapshot = usagePorts?.readClaudeAccountUsageSnapshot?.() ?? null;
      return snapshot ?? (providerId === CLAUDE_QUOTA_STATE_READ ? usagePorts?.readClaudeAccountQuotaClear?.() ?? null : null);
    }
    return null;
  });

  registry.register(MAKER_INVOKE.USAGE_DEVICE_ROWS, async ([request]) => {
    assertCurrent();
    const parsed = parseUsageDeviceRowsRequest(request);
    if (!parsed) throwIpcError('INVALID_PARAMS', 'sinceDay must be YYYY-MM-DD');
    const result = usagePorts?.readUsageDeviceRows
      ? await usagePorts.readUsageDeviceRows(parsed)
      : await readUsageDeviceRows(
          {
            getAllSpendDays,
            getModelUsageSince,
            getSessionUsageSince,
            remoteVisibleTaskIds: async (ids) => {
              const access = await readRemoteBotSessionAccessBatch(ids, 'session');
              return new Set(ids.filter((id) => (access.get(id) ?? 'hidden') !== 'hidden'));
            },
            todayKey: () => localDayKey(),
            taskDeltaCache: usageTaskDeltaCache,
            scopeKey: activeOwnerScopeKey,
          },
          parsed,
        );
    assertCurrent();
    return result;
  });

  const resetServices = new Map<string, ReturnType<typeof createCodexRateLimitResetService>>();
  let resetServicesOwner = '';

  const normalizeCodexProvider = (providerId?: string): string | undefined => {
    if (providerId === undefined || providerId === 'openai') return undefined;
    if (providerId.startsWith(CODEX_POOL_RESET_PREFIX)) {
      resolveHostPooledCodexResetAccount(providerId);
      return providerId;
    }
    if (usagePorts?.codexRateLimits?.isOpenAiSubscriptionProviderId
      && !usagePorts.codexRateLimits.isOpenAiSubscriptionProviderId(providerId)) {
      throwIpcError('INVALID_PARAMS', 'Unknown OpenAI account provider');
    }
    return providerId;
  };

  const hasAutoUseExecutor = () => Boolean(usagePorts?.setCodexResetAutoUseOverride);

  const getResetService = (rawProviderId?: string) => {
    const codexPorts = usagePorts?.codexRateLimits;
    if (!codexPorts) throwIpcError('PRECONDITION_FAILED', 'Codex rate limits are unavailable');
    const providerId = normalizeCodexProvider(rawProviderId);
    const isPooledAccount = Boolean(providerId?.startsWith(CODEX_POOL_RESET_PREFIX));
    const scope = activeOwnerScopeKey();
    if (scope !== resetServicesOwner) {
      resetServices.clear();
      resetServicesOwner = scope;
    }
    const key = providerId ?? 'openai';
    const existing = resetServices.get(key);
    if (existing) return existing;
    const assertScope = () => {
      if (!current() || isAppSessionBoundaryPending() || scope !== activeOwnerScopeKey()) {
        throw new Error('PRECONDITION_FAILED: Account scope changed');
      }
      if (isPooledAccount) {
        resolveHostPooledCodexResetAccount(providerId!);
      }
    };
    const service = createCodexRateLimitResetService({
      readRateLimits: async () => {
        assertScope();
        const result = await codexPorts.readRateLimits(providerId);
        assertScope();
        return result;
      },
      consumeResetCredit: async (params) => {
        assertScope();
        refuseWhileHeld();
        const result = await codexPorts.consumeResetCredit(params, providerId);
        assertScope();
        return result;
      },
      readAccountIdentity: async () => {
        assertScope();
        const identity = await codexPorts.readAccountIdentity(providerId);
        assertScope();
        return identity;
      },
      // Coexistence plan A: never write shared SQLite while a desktop holds this profile
      // (even if the hold began mid-flight). Pooled accounts keep their own table (Desktop parity).
      recordRateLimitSnapshot: (snapshot) =>
        !isPooledAccount && scope === activeOwnerScopeKey() && current() && !isProfileHeld()
          ? recordCodexAccountUsageSnapshot(snapshot, providerId)
          : Promise.resolve(),
    });
    resetServices.set(key, service);
    return service;
  };

  const accountKeyFor = async (providerId?: string): Promise<string> => {
    const codexPorts = usagePorts?.codexRateLimits;
    if (!codexPorts) return '';
    const scope = activeOwnerScopeKey();
    const id = normalizeCodexProvider(providerId);
    const identity = await codexPorts.readAccountIdentity(id);
    if (!current() || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
      throw new Error('Account scope changed');
    }
    return codexResetAccountKey(identity.email, identity.accountId);
  };

  const readCodexRateLimits = async (providerId?: string): Promise<MobileCodexRateLimitsResult> => {
    if (usagePorts?.readCodexRateLimitsOverride) {
      return usagePorts.readCodexRateLimitsOverride(providerId);
    }
    const scope = activeOwnerScopeKey();
    const normalizedId = normalizeCodexProvider(providerId);
    // Coexistence plan A: while held, answer strictly from read-only cache without issuing
    // app-server RPCs or writing account_usage_snapshots to shared SQLite.
    if (isProfileHeld()) {
      const codexPorts = usagePorts?.codexRateLimits;
      const identity: CodexRateLimitAccountIdentity = codexPorts
        ? await codexPorts.readAccountIdentity(normalizedId)
        : { email: null, accountId: null };
      if (!current() || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
        throw new Error('PRECONDITION_FAILED: Account scope changed');
      }
      const pooled = normalizedId?.startsWith(CODEX_POOL_RESET_PREFIX)
        ? resolveHostPooledCodexResetAccount(normalizedId)
        : null;
      const cached = pooled
        ? await readStoredAccountUsage('openai', pooled.accountId).catch(() => null)
        : await (usagePorts?.readCodexAccountUsageSnapshot ?? readCodexAccountUsageSnapshot)(normalizedId);
      if (!current() || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
        throw new Error('PRECONDITION_FAILED: Account scope changed');
      }
      const accountKey = codexResetAccountKey(identity.email, identity.accountId);
      return {
        ...buildReadOnlyHeldCodexRateLimits(providerId ?? 'openai', identity, cached),
        ...(hasAutoUseExecutor() ? { autoUse: codexResetAutoUseStore.read(providerId ?? 'openai', accountKey) } : {}),
      };
    }
    const accountKey = await accountKeyFor(providerId);
    const service = getResetService(providerId);
    const result = await service.read(false);
    if (!current() || scope !== activeOwnerScopeKey()) throw new Error('PRECONDITION_FAILED: Account scope changed');
    if (accountKey !== await accountKeyFor(providerId)) throw new Error('ChatGPT account changed');
    return {
      ...result,
      providerId: providerId ?? 'openai',
      ...(hasAutoUseExecutor() ? { autoUse: codexResetAutoUseStore.read(providerId ?? 'openai', accountKey) } : {}),
    };
  };

  registry.register(MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS, async ([providerId]) => {
    assertCurrent();
    const id = providerId === undefined ? undefined : requireString(providerId, 'providerId');
    try {
      const result = await readCodexRateLimits(id);
      assertCurrent();
      return result;
    } catch (err) {
      if (err instanceof CodexRateLimitResetRejectedError) {
        throwIpcError('PRECONDITION_FAILED', `${err.reason}: ${err.message}`);
      }
      throw err;
    }
  });

  registry.register(MAKER_INVOKE.USAGE_CODEX_RATE_LIMIT_RESET, async ([idempotencyKey, providerId]) => {
    const source = assertSameAccountOwner('Codex rate limit reset requires the owner');
    const assertResetAuthorized = () => {
      assertCurrent();
      if (!args.isControllerAuthorized(source.controllerDeviceId)) {
        throwIpcError('PERMISSION_DENIED', 'Controller access has been revoked');
      }
      refuseWhileHeld();
    };
    assertResetAuthorized();
    const key = requireString(idempotencyKey, 'idempotencyKey');
    if (!UUID_RE.test(key)) {
      throwIpcError('INVALID_PARAMS', 'idempotencyKey must be a UUID');
    }
    const id = providerId === undefined ? undefined : requireString(providerId, 'providerId');
    try {
      if (usagePorts?.consumeCodexRateLimitResetOverride) {
        assertResetAuthorized();
        const result = await usagePorts.consumeCodexRateLimitResetOverride(key, id);
        assertCurrent();
        return result;
      }
      const scope = activeOwnerScopeKey();
      const accountKey = await accountKeyFor(id);
      assertResetAuthorized();
      // Pass pre-dispatch guard into service.consume so controller revocation or a profile hold
      // acquired during the async identity lookup aborts BEFORE offer.attempted=true and BEFORE
      // dispatching irreversible consumeResetCredit.
      const result = await getResetService(id).consume(key, () => {
        if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
          throwIpcError('PRECONDITION_FAILED', 'Account scope changed');
        }
        assertResetAuthorized();
        return true;
      });
      if (!current() || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
        throwIpcError('PRECONDITION_FAILED', 'Account scope changed');
      }
      if (accountKey !== await accountKeyFor(id)) {
        throwIpcError('PRECONDITION_FAILED', 'ChatGPT account changed');
      }
      // Refresh & persist pooled Codex account buckets after reset redemption with accountFingerprint
      // matching Desktop's restoreUsage verification, and emit resetAccountId so settings cards refresh.
      if (
        id?.startsWith(CODEX_POOL_RESET_PREFIX)
        && (result.outcome === 'reset' || result.outcome === 'alreadyRedeemed')
        && current()
        && !isProfileHeld()
      ) {
        try {
          const pooled = resolveHostPooledCodexResetAccount(id);
          const codexPorts = usagePorts?.codexRateLimits;
          if (pooled && codexPorts) {
            const [refreshed, identityAfter] = await Promise.all([
              codexPorts.readRateLimits(id),
              codexPorts.readAccountIdentity(id),
            ]);
            if (current() && scope === activeOwnerScopeKey() && !isProfileHeld()) {
              const now = Date.now();
              const projected = providerGroupCodexUsageFromReads(null, refreshed, now);
              const accountFingerprint = identityAfter.email && identityAfter.accountId
                ? codexAccountDisplayKey(identityAfter.email, identityAfter.accountId)
                : undefined;
              if (projected) {
                await writeStoredAccountUsage('openai', pooled.accountId, {
                  ...projected,
                  ...(accountFingerprint ? { accountFingerprint } : {}),
                  updatedAt: now,
                });
              }
              emitScoped(SUBSCRIPTION_ACCOUNTS_CHANGED, {
                providerId: 'openai',
                resetAccountId: pooled.accountId,
              });
            }
          }
        } catch (refreshError) {
          log.warn('pooled Codex post-reset bucket refresh failed', {
            error: refreshError instanceof Error ? refreshError.message : String(refreshError),
          });
        }
      }
      return {
        ...result,
        providerId: id ?? 'openai',
        rateLimits: result.rateLimits
          ? {
              ...result.rateLimits,
              providerId: id ?? 'openai',
              ...(hasAutoUseExecutor() ? { autoUse: codexResetAutoUseStore.read(id ?? 'openai', accountKey) } : {}),
            }
          : null,
      };
    } catch (err) {
      if (err instanceof CodexRateLimitResetRejectedError) {
        throwIpcError('PRECONDITION_FAILED', `${err.reason}: ${err.message}`);
      }
      throw err;
    }
  });

  registry.register(MAKER_INVOKE.USAGE_CODEX_RESET_AUTO_USE, async ([patch, accountKey, providerId]) => {
    assertSameAccountOwner('Automatic reset settings require the owner');
    refuseWhileHeld();
    assertCurrent();
    if (
      patch !== null &&
      (!patch || typeof patch !== 'object' || Array.isArray(patch)
        || Object.keys(patch).some(key => !CODEX_RESET_AUTO_USE_KEYS.has(key)))
    ) {
      throwIpcError('INVALID_PARAMS', 'Invalid reset settings');
    }
    const expectedKey = requireString(accountKey, 'accountKey');
    const id = providerId === undefined ? 'openai' : requireString(providerId, 'providerId');
    if (usagePorts?.setCodexResetAutoUseOverride) {
      const result = await usagePorts.setCodexResetAutoUseOverride(
        patch as Record<string, unknown> | null,
        expectedKey,
        id,
      );
      assertCurrent();
      return result;
    }
    // The Node Host does not run Desktop's CodexResetAutoUse background checker, so never persist
    // rules or claim automatic redemption is enabled without an active executor.
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Automatic reset settings unavailable');
  });

  registry.register(MAKER_INVOKE.CLAUDE_SESSION_ROUTE_GET, ([sessionId]) => {
    assertCurrent();
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    return readClaudeSessionRoute(sessionId);
  });

  registry.register(MAKER_INVOKE.API_KEY_PRESENT, () => {
    assertCurrent();
    return { present: Boolean(usagePorts?.readApiKey?.()) };
  });

  const offClaudeSessionRoute = onClaudeSessionRouteChange((sessionId, route) => {
    emitScoped(MAKER_PUSH.CLAUDE_SESSION_ROUTE_CHANGED, { sessionId, route });
  });

  args.setRemoteSubscriptionPoolQuotaReader?.((channel, invokeArgs) => {
    if (!current()) return Promise.resolve(undefined);
    return readLegacySubscriptionQuota(
      readDefaultLegacySubscriptionPoolUsage,
      channel,
      invokeArgs,
      readDefaultSubscriptionSessionUsage,
    );
  });

  args.setRemoteSubscriptionUsageReaders({
    claude: async (providerId, options) => {
      assertCurrent();
      if (!providerId || providerId === 'anthropic') {
        if (usagePorts?.readClaudeSubscriptionUsageSnapshot) {
          return usagePorts.readClaudeSubscriptionUsageSnapshot(providerId, options);
        }
        // Never pretend a stale cached snapshot is a fresh live read when no live reader is wired.
        if (options?.fresh === true) return null;
        return readClaudeSubscriptionUsageSnapshot();
      }
      if (usagePorts?.readClaudeSubscriptionUsageSnapshot) {
        const direct = await usagePorts.readClaudeSubscriptionUsageSnapshot(providerId, options);
        if (direct !== null) return direct;
      }
      if (options?.fresh === true) return null;
      const ref = resolveSubscriptionPoolProvider(providerId);
      if (ref?.kind === 'anthropic') {
        return (await readDefaultSubscriptionPoolUsage(providerId))?.claudeUsage ?? null;
      }
      return null;
    },
    xai: async (providerId, options) => {
      assertCurrent();
      if (usagePorts?.readXaiSubscriptionUsageSnapshot) {
        return usagePorts.readXaiSubscriptionUsageSnapshot(providerId, options);
      }
      if (options?.fresh === true) return null;
      if (!providerId || providerId === 'xai') {
        return readXaiSubscriptionUsageSnapshot();
      }
      return null;
    },
  });

  // ── 2. Subscription accounts & pool quota ──
  const subPorts = args.subscriptionAccounts;
  const offPluginEngineAccounts = onPluginEngineAccountsChanged((providerId, change) => {
    emitScoped(SUBSCRIPTION_ACCOUNTS_CHANGED, { providerId, ...(change ? { change } : {}) });
  });

  registry.register('maker:subscription-pool:quota', async ([providerId, model, scope]) => {
    assertCurrent();
    const context = getDeviceLinkInvokeContext();
    if (context?.sharedTask) throwIpcError('PERMISSION_DENIED', 'Account quota requires the owner');
    const scheduling = scope && typeof scope === 'object' && !Array.isArray(scope)
      ? scope as { scheduling?: unknown; ownComputer?: unknown; capability?: unknown }
      : null;
    if (scheduling?.scheduling === 1) {
      if (context && !isOwnComputerContext(context)) {
        throwIpcError('PERMISSION_DENIED', 'Account scheduling requires the owner');
      }
      if (
        !isSubscriptionPoolProviderIdShape(providerId)
        || typeof model !== 'string' || !model.trim() || model.length > 512
        || typeof scheduling.ownComputer !== 'boolean'
        || (scheduling.capability !== undefined && scheduling.capability !== 'image.generate')
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid subscription scheduling query');
      }
      // Without real runtime scheduling ports, return null so controllers fall back to physical
      // member scheduling rather than trusting fabricated running counts or account capacity.
      const result: SubscriptionPoolScheduling | null = subPorts?.readPoolScheduling
        ? await subPorts.readPoolScheduling(providerId, model, {
            remote: true,
            ownComputer: isOwnComputerContext(context) && scheduling.ownComputer === true,
            ...(scheduling.capability === 'image.generate' ? { capability: scheduling.capability } : {}),
          })
        : null;
      assertCurrent();
      return { providerId, model, scheduling: result };
    }
    if (!isSubscriptionPoolProviderIdShape(providerId)) {
      throwIpcError('INVALID_PARAMS', 'Invalid subscription provider');
    }
    if (model !== undefined) {
      if (typeof model !== 'string' || !model.trim() || model.length > 512) {
        throwIpcError('INVALID_PARAMS', 'Invalid subscription model');
      }
      // Without real runtime model-admission ports (auth, remote allowlist, cooldown, known windows),
      // return null (unknown) rather than fabricating available: true.
      const available = subPorts?.readPoolModelAvailability
        ? await subPorts.readPoolModelAvailability(providerId, model, {
            remote: true,
            ownComputer: isOwnComputerContext(context),
          })
        : null;
      assertCurrent();
      return { providerId, model, available };
    }
    if (subPorts?.readPoolUsage) {
      const usage = await subPorts.readPoolUsage(providerId);
      assertCurrent();
      return {
        providerId,
        pooled: usage !== undefined,
        usage: usage ?? null,
        ...(usage !== undefined && subPorts.readPoolScheduling ? { schedulingVersion: 1 } : {}),
      };
    }
    const usage = await readDefaultSubscriptionPoolUsage(providerId);
    assertCurrent();
    return {
      providerId,
      pooled: usage !== undefined,
      usage: usage ?? null,
      ...(usage !== undefined && subPorts?.readPoolScheduling ? { schedulingVersion: 1 } : {}),
    };
  });

  registry.register(SUBSCRIPTION_ACCOUNTS_CHANNEL, async ([raw]) => {
    assertCurrent();
    const context = getDeviceLinkInvokeContext();
    if (context?.sharedTask) {
      throwIpcError('PERMISSION_DENIED', 'Account management requires the owner');
    }
    const session = parseSubscriptionSessionAccountQuery(raw);
    if (session) {
      if (isPluginEngineProviderIdShape(session.providerId)) {
        if (context && !isOwnComputerContext(context)) {
          throwIpcError('PERMISSION_DENIED', 'Account management requires the owner');
        }
        try {
          const result = await readPluginEngineSessionAccount(session.providerId, session, {
            remote: true,
            ownComputer: isOwnComputerContext(context),
            isRemoteOffered: (providerId, model) =>
              subPorts?.isPluginEngineRemoteOffered?.(providerId, model ?? PLUGIN_ENGINE_DEFAULT_MODEL) ?? false,
          });
          assertCurrent();
          return result;
        } catch {
          throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not read the task account');
        }
      }
      try {
        const result = subPorts?.readSessionAccount
          ? await subPorts.readSessionAccount(session.providerId as SubscriptionProvider, session as SubscriptionSessionAccountQuery, {
              remote: true,
              ownComputer: isOwnComputerContext(context),
            })
          : await readDefaultSubscriptionSessionAccount(
              session.providerId as SubscriptionProvider,
              session as SubscriptionSessionAccountQuery,
            );
        assertCurrent();
        return result;
      } catch {
        throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not read the task account');
      }
    }

    if (raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { action?: unknown }).action === 'usage') {
      if (context && !isOwnComputerContext(context)) {
        throwIpcError('PERMISSION_DENIED', 'Subscription usage requires the owner');
      }
      const value = raw as Record<string, unknown>;
      const providerId = value.providerId;
      if (
        !Object.keys(value).every(key => key === 'action' || key === 'providerId')
        || (providerId !== undefined && (typeof providerId !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(providerId)))
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid subscription usage query');
      }
      const owner = activeOwnerScopeKey();
      const result = subPorts?.readUsage
        ? await subPorts.readUsage(providerId)
        : await readDefaultSubscriptionUsage(providerId);
      if (!current() || owner !== activeOwnerScopeKey()) {
        throwIpcError('PERMISSION_DENIED', 'Account owner changed');
      }
      return result;
    }

    if (
      raw && typeof raw === 'object' && 'action' in raw
      && (raw.action === 'discover-logins' || raw.action === 'attach-login' || raw.action === 'pick-login')
    ) {
      if (context && !isOwnComputerContext(context)) {
        throwIpcError('PERMISSION_DENIED', 'Existing logins require the owner');
      }
      if (!('providerId' in raw) || !isSubscriptionProvider(raw.providerId)) {
        throwIpcError('INVALID_PARAMS', 'Invalid provider');
      }
      if (raw.action !== 'discover-logins') refuseWhileHeld();
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Existing subscription login discovery is unavailable on Node Host');
    }

    const command = parseSubscriptionAccountCommand(raw, false);
    if (context && 'secret' in command && command.secret !== undefined) {
      throwIpcError('PERMISSION_DENIED', 'Enter the key on the computer that has the plugin');
    }
    const readOnly = command.action === 'read' || command.action === 'preview';
    if (!readOnly) {
      if (context && !isOwnComputerContext(context)) {
        throwIpcError('PERMISSION_DENIED', 'Account management requires the owner');
      }
      refuseWhileHeld();
    }

    try {
      if (isPluginEngineProviderIdShape(command.providerId)) {
        const result = await runPluginEngineAccountCommand(command);
        assertCurrent();
        return result;
      }
      if (subPorts?.executeCommand) {
        const result = await subPorts.executeCommand(command);
        assertCurrent();
        return result;
      }
      if (command.action === 'read' || command.action === 'preview' || command.action === 'cancel') {
        const result = await readDefaultSubscriptionPoolView(
          command.providerId,
          command.action === 'read' ? command.taskId : undefined,
        );
        assertCurrent();
        return result;
      }
      if (command.action === 'configure') {
        const ref = resolveSubscriptionPoolProvider(command.providerId);
        if (!ref) throw new Error('Account not found');
        // A provider manages only its own accounts: verify current ownership before mutating
        // strategy, label, or member settings, and re-verify inside the atomic pool write.
        const assertOwnedAccount = (accountId: string) => {
          if (accountProviderId(ref.kind, accountId) !== ref.providerId) {
            throw new Error('Account not found');
          }
          const latestPool = readPool(ref.kind);
          if (!latestPool?.accounts.some(account => account.id === accountId)) {
            throw new Error('Account not found');
          }
        };
        if (command.accountId !== undefined) {
          assertOwnedAccount(command.accountId);
        }
        if (command.strategy !== undefined) {
          if (ref.providerId === ref.kind) {
            await updatePool(ref.kind, pool => {
              if (command.accountId !== undefined) {
                if (accountProviderId(ref.kind, command.accountId) !== ref.providerId
                  || !pool.accounts.some(account => account.id === command.accountId)) {
                  throw new Error('Account not found');
                }
              }
              return { ...pool, strategy: command.strategy! };
            });
          } else {
            if (command.accountId !== undefined) assertOwnedAccount(command.accountId);
            await writeProviderStrategy(ref.providerId, command.strategy);
          }
        }
        if (command.accountId !== undefined) {
          if (command.paused !== undefined || command.limit !== undefined || command.weight !== undefined) {
            await updatePool(ref.kind, pool => {
              if (accountProviderId(ref.kind, command.accountId!) !== ref.providerId) {
                throw new Error('Account not found');
              }
              const found = pool.accounts.some(account => account.id === command.accountId);
              if (!found) throw new Error('Account not found');
              return {
                ...pool,
                accounts: pool.accounts.map(account => {
                  if (account.id !== command.accountId) return account;
                  return {
                    ...account,
                    ...(command.paused !== undefined ? { paused: command.paused } : {}),
                    ...(command.limit === null
                      ? { limit: 4, limitSet: undefined }
                      : command.limit !== undefined
                        ? { limit: command.limit, limitSet: true as const }
                        : {}),
                    ...(command.weight !== undefined ? { weight: command.weight } : {}),
                  };
                }),
              };
            });
          }
          if (command.label !== undefined) {
            assertOwnedAccount(command.accountId);
            await writeSubscriptionAccountName(ref.kind, [command.accountId], command.label);
          }
        }
        assertCurrent();
        emitScoped(SUBSCRIPTION_ACCOUNTS_CHANGED, { providerId: ref.providerId });
        return readDefaultSubscriptionPoolView(ref.providerId);
      }
      if (command.action === 'reorder') {
        const ref = resolveSubscriptionPoolProvider(command.providerId);
        if (!ref) throw new Error('Account not found');
        await updatePool(ref.kind, pool => {
          const ownedMembers = providerAccounts(ref.kind, pool.accounts, ref.providerId);
          const ownedIds = new Set(ownedMembers.map(account => account.id));
          const submitted = new Set(command.accountIds);
          if (
            command.accountIds.length !== ownedIds.size
            || submitted.size !== ownedIds.size
            || command.accountIds.some(id => !ownedIds.has(id))
          ) {
            throw new Error('Subscription accounts changed');
          }
          const byId = new Map(ownedMembers.map(account => [account.id, account]));
          const reorderedOwned = command.accountIds.map(id => byId.get(id)!);
          let cursor = 0;
          // Reorder ONLY this provider's owned slots; other providers' accounts stay untouched.
          const accounts = pool.accounts.map(account =>
            ownedIds.has(account.id) ? reorderedOwned[cursor++] : account,
          );
          return { ...pool, accounts };
        });
        assertCurrent();
        emitScoped(SUBSCRIPTION_ACCOUNTS_CHANGED, { providerId: ref.kind });
        return readDefaultSubscriptionPoolView(ref.providerId);
      }
      if (command.action === 'place') {
        const ref = resolveSubscriptionPoolProvider(command.providerId);
        if (!ref) throw new Error('Account not found');
        const assertCanPlace = (targetProviderId: string | null) => {
          const latestPool = readPool(ref.kind);
          if (!latestPool?.accounts.some(account => account.id === command.accountId)) {
            throw new Error('Account not found');
          }
          if (accountProviderId(ref.kind, command.accountId) !== ref.providerId) {
            throw new Error('Account not found');
          }
          if (targetProviderId !== null) {
            const targetRef = resolveSubscriptionPoolProvider(targetProviderId);
            if (!targetRef || targetRef.kind !== ref.kind) {
              throw new Error('Unknown subscription provider');
            }
            if (targetRef.providerId === ref.kind && latestPool.disconnected) {
              throw new Error('Unknown subscription provider');
            }
          }
        };
        assertCanPlace(command.target);
        let resultProviderId = ref.providerId;
        if (command.target === null) {
          const copyOverrides = (targetProviderId: string) => {
            if (ref.kind !== 'openai') {
              copyProviderDisableOverrides(ref.providerId, targetProviderId);
              return;
            }
            copyProviderDisableOverrides(ref.providerId, targetProviderId, {
              source: subscriptionImageModelId(ref.providerId),
              target: subscriptionImageModelId(targetProviderId),
            });
          };
          const own = accountOwnProvider(ref.kind, command.accountId);
          if (own && own !== ref.kind && own !== ref.providerId) {
            await placeSubscriptionAccount(
              ref.kind,
              command.accountId,
              own,
              () => {
                assertCanPlace(own);
                copyOverrides(own);
              },
            );
            resultProviderId = own;
          } else {
            const currentPool = readPool(ref.kind);
            const currentMembers = currentPool ? providerAccounts(ref.kind, currentPool.accounts, ref.providerId) : [];
            if (ref.providerId !== ref.kind && currentMembers.every(account => account.id === command.accountId)) {
              throw new Error('The account already has its own provider');
            }
            const fallbackName = readSubscriptionAccountName(ref.kind, command.accountId)
              ?? (ref.kind === 'anthropic' ? 'Claude' : 'Codex');
            const createdId = await createSubscriptionProvider(
              ref.kind,
              command.accountId,
              fallbackName,
              () => randomUUID().replace(/-/g, '').slice(0, 8),
              (newProviderId) => {
                assertCanPlace(null);
                copyOverrides(newProviderId);
              },
            );
            resultProviderId = createdId;
          }
        } else {
          const targetRef = resolveSubscriptionPoolProvider(command.target)!;
          await placeSubscriptionAccount(
            ref.kind,
            command.accountId,
            targetRef.providerId,
            () => assertCanPlace(targetRef.providerId),
          );
          resultProviderId = targetRef.providerId;
        }
        assertCurrent();
        emitScoped(SUBSCRIPTION_ACCOUNTS_CHANGED, { providerId: ref.kind });
        return readDefaultSubscriptionPoolView(resultProviderId);
      }
      if (command.action === 'remove-provider') {
        const ref = resolveSubscriptionPoolProvider(command.providerId);
        if (!ref) throw new Error('Account not found');
        if (!ref.created) {
          throw new Error('Only providers created for subscription accounts can be deleted here');
        }
        // Deleting a created provider revokes Cindy scheduling for its members (so they are never
        // silently adopted into the built-in OpenAI/Anthropic pool) while keeping their CLI logins
        // and histories intact (subscription-account-pools.md + Desktop runtime.ts:4453-4473).
        const removed = new Set<string>();
        await updatePool(ref.kind, currentPool => {
          const members = providerAccounts(ref.kind, currentPool.accounts, ref.providerId);
          for (const account of members) removed.add(account.id);
          return {
            ...currentPool,
            accounts: currentPool.accounts.filter(account => !removed.has(account.id)),
          };
        });
        assertCurrent();
        for (const id of removed) {
          await writeStoredAccountUsage(ref.kind, id, null);
          assertCurrent();
        }
        await deleteCreatedSubscriptionProvider(ref.providerId);
        assertCurrent();
        emitScoped(SUBSCRIPTION_ACCOUNTS_CHANGED, { providerId: ref.kind });
        return readDefaultSubscriptionPoolView(ref.kind);
      }
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Interactive subscription sign-in is unavailable on Node Host');
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'UNSUPPORTED_CAPABILITY') {
        throw error;
      }
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'PRECONDITION_FAILED') {
        throw error;
      }
      mapSubscriptionError(error, command.action, command.providerId);
    }
  });

  // ── 3. Controlled model catalog & model favorites ──
  const catalogOwner = activeOwnerScopeKey();
  let controlledLocationsRead: {
    owner: string;
    promise: Promise<{ status: 'complete' | 'degraded'; locations: ControlledModelLocation[] }>;
  } | undefined;

  const readControlledCatalog = createControlledModelCatalogReader({
    assertCaller: () => {
      const caller = getDeviceLinkInvokeContext();
      if (!caller || caller.sharedTask || isScopedPeer(caller.controllerDeviceId)) {
        throwIpcError('PRECONDITION_FAILED', 'Same-account remote control required');
      }
    },
    captureOwner: () => {
      const owner = activeOwnerScopeKey();
      return () => {
        if (!current() || owner !== catalogOwner || activeOwnerScopeKey() !== owner) {
          throwIpcError('PRECONDITION_FAILED', 'Model catalog account changed');
        }
      };
    },
    retryShareDirectory: async (deviceId) => {
      if (args.modelCatalog?.retryShareDirectory) {
        return args.modelCatalog.retryShareDirectory(deviceId);
      }
      return {};
    },
    locations: () => {
      const owner = activeOwnerScopeKey();
      if (controlledLocationsRead?.owner === owner) return controlledLocationsRead.promise;
      const readLocations = args.modelCatalog?.locations ?? args.defaultCatalogLocations;
      const promise = readLocations().finally(() => {
        if (controlledLocationsRead?.promise === promise) controlledLocationsRead = undefined;
      });
      controlledLocationsRead = { owner, promise };
      return promise;
    },
    invoke: (deviceId, channel, invokeArgs, assertOwner) => {
      const invoker = args.modelCatalog?.invoke ?? args.defaultCatalogInvoke;
      return invoker(deviceId, channel, invokeArgs, assertOwner);
    },
  });

  registry.register(CONTROLLED_MODEL_CATALOG_CHANNEL, async ([request]) => {
    assertCurrent();
    const result = await readControlledCatalog(request);
    assertCurrent();
    return result;
  });

  registry.register(MODEL_FAVORITES_GET, async () => {
    assertSameAccountOwner('Model favorites require a same-account controller');
    assertCurrent();
    const result = await (args.modelFavorites?.get ?? getHostModelFavorites)();
    assertCurrent();
    return result;
  });

  registry.register(MODEL_FAVORITES_APPLY, async ([mutation]) => {
    assertSameAccountOwner('Model favorites require a same-account controller');
    refuseWhileHeld();
    assertCurrent();
    if (mutation === undefined) throwIpcError('INVALID_PARAMS', 'Favorite operation required');
    const result = await (args.modelFavorites?.apply ?? applyHostModelFavorite)(mutation);
    assertCurrent();
    emitScoped(MODEL_FAVORITES_CHANGED, {});
    return result;
  });

  // ── 4. Composer plugins, built-in plugin list & answer-component plugin calls ──
  registry.register(GHOST_COMPOSER_LIST_CHANNEL, async ([workingDir, options]) => {
    assertCurrent();
    const request = prepareRemoteGhostComposerListRequest(workingDir, options);
    const ghosts = args.composerPlugins ? await args.composerPlugins.listAvailableGhosts() : [];
    assertCurrent();
    const disabledIds = args.composerPlugins?.disabledIds ?? listDisabledGhostIdsForWorkdir;
    return finishRemoteGhostComposerList(ghosts, request, disabledIds);
  });

  // Note: `maker:plugins:get-state` is already registered by `apps/host/src/agent/orca.ts`.
  // Register only `maker:plugins:list` here to avoid double-registration.
  registerPluginListHandler(
    {
      handle: (channel, handler) => {
        registry.register(channel, async (invokeArgs) => {
          assertCurrent();
          const result = await handler(undefined, ...invokeArgs);
          assertCurrent();
          return result;
        });
      },
    },
    {
      getPluginRegistry: args.pluginList?.getPluginRegistry ?? createPluginRegistry,
      isBotToolsetAvailable: args.pluginList?.isBotToolsetAvailable ?? (() => false),
      assertBotQuery: () => {
        if (!isDeviceLinkInvoke()) {
          throwIpcError('PERMISSION_DENIED', 'Bot toolset query requires an authorized device link');
        }
      },
    },
  );

  if (args.answerPluginCall) {
    const answerPluginCall = args.answerPluginCall;
    registry.register(RICH_ANSWER_CALL_CHANNEL, async ([sessionId, raw]) => {
      refuseWhileHeld();
      assertCurrent();
      const source = getDeviceLinkInvokeContext();
      if (!source || source.sharedTask || isScopedPeer(source.controllerDeviceId)) {
        throwIpcError('PRECONDITION_FAILED', 'ANSWER_CALL_OWNER_ONLY');
      }
      if (typeof sessionId !== 'string') {
        throwIpcError('INVALID_PARAMS', 'ANSWER_CALL_INVALID_REQUEST');
      }
      const result = await answerPluginCall(`device:${source.controllerDeviceId}`, sessionId, raw);
      assertCurrent();
      return result;
    });
  }

  return {
    dispose() {
      offClaudeSessionRoute();
      offPluginEngineAccounts();
      args.setRemoteSubscriptionPoolQuotaReader?.(null);
      args.setRemoteSubscriptionUsageReaders({ claude: null, xai: null });
    },
  };
}
