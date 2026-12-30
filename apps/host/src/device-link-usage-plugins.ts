import type {
  AgentKind,
  AccountRateLimitsResponse,
  ConsumeAccountRateLimitResetCreditParams,
  ConsumeAccountRateLimitResetCreditResponse,
  SessionMeta,
} from '@cindy/maker-core';
import type { Provider } from '@cindy/model-providers';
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
  MobileCodexRateLimitsResult,
} from '@cindy/maker-shared/device-link-contract';
import { createDeviceAnswer, type DeviceAnswerBinding } from './agent/wave4/plugin43/deviceAnswer.js';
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
  isSubscriptionProvider,
  pluginLoginErrorKeys,
  SUBSCRIPTION_ACCOUNTS_CHANGED,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  PROVIDER_ACCOUNT_USAGE_CHANNEL,
  type SubscriptionAccountUsage,
  type SubscriptionAccountConfig,
  type SubscriptionAccountView,
  type SubscriptionPoolView,
  type SubscriptionProvider,
  type SubscriptionSessionAccountQuery,
  type SubscriptionSessionAccountView,
} from '../../desktop/src/shared/subscriptionAccounts.js';
import { parseProviderAccountUsageQuery, type ProviderAccountQuotaResult } from '../../desktop/src/shared/providerAccountQuota.js';
import type { BotToolsetContext } from '../../desktop/src/shared/botRemoteCapabilities.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../desktop/src/main/appSessionState.js';
import {
  finishRemoteGhostComposerList,
  prepareRemoteGhostComposerListRequest,
} from '../../desktop/src/main/cindy-brain/ghostComposerIpcCore.js';
import { readGhostComposerOrderHints } from '../../desktop/src/main/cindy-brain/ghostOrderMetadata.js';
import { listDisabledGhostIdsForWorkdir } from '../../desktop/src/main/cindy-brain/ghostWorkdirPrefs.js';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke, type DeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.js';
import type { createInvokeRegistry } from '../../desktop/src/main/device-link/invokeRegistryCore.js';
import { getAllSpendDays, localDayKey } from '../../desktop/src/main/localDb/dailySpend.js';
import { getModelUsageSince } from '../../desktop/src/main/localDb/dailyModelUsage.js';
import { getSessionUsageSince } from '../../desktop/src/main/localDb/dailySessionUsage.js';
import { readRemoteBotSessionAccessBatch } from '../../desktop/src/main/localDb/ipc/botRemoteSessionAccess.js';
import { getActiveCatalog } from '../../desktop/src/main/maker-host/active-catalog.js';
import { onClaudeSessionRouteChange, readClaudeSessionRoute } from '../../desktop/src/main/maker-host/claude-session-route-registry.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { readCodexLocalAuthPreview } from '../../desktop/src/main/maker-host/codex-local-auth-state.js';
import { getSessionProvider } from '../../desktop/src/main/maker-host/session-provider-store.js';
import { projectOpenAiGroupApiRoutes } from '../../desktop/src/main/provider-group/openAiAccountProjection.js';
import { userDataPath } from '../../desktop/src/main/userDataPath.js';
import { readLegacySubscriptionQuota } from '../../desktop/src/main/subscription-accounts/legacyQuota.js';
import { createSubscriptionPoolQuotaReader } from './subscription-pool-quota.js';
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
import { apiKeyPoolMember, apiKeyPoolMembers, poolSessionAccountNumber, poolDispatchOrder } from '../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { isIpcError } from '../../desktop/src/shared/ipc-errors.js';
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
} from '../../desktop/src/main/subscription-accounts/store.js';
import {
  accountProviderId,
  pinnedOwnAccount,
  providerAccounts,
  readProviderStrategy,
  readSubscriptionAccountName,
  resolveSubscriptionPoolProvider,
} from '../../desktop/src/main/subscription-accounts/placement.js';
import { subscriptionUsageView } from '../../desktop/src/main/subscription-accounts/usageView.js';
import {
  providerGroupCodexUsageFromReads,
  providerGroupCodexUsageSnapshot,
  providerGroupMemberUsageState,
  providerGroupUsageSnapshot,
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
import { codexResetAccountKey } from '../../desktop/src/main/usage/codexResetAutoUseStore.js';
import {
  createUsageTaskDeltaCache,
  parseUsageDeviceRowsRequest,
  readUsageDeviceRows,
} from '../../desktop/src/main/usage/usageDeviceRows.js';
import {
  readAgentTodayUsage,
  readClaudeSubscriptionUsageSnapshot,
  readXaiSubscriptionUsageSnapshot,
  recordCodexAccountUsageSnapshot,
} from '../../desktop/src/main/usageBroadcasterCore.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { requireString, throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { applyHostModelFavorite, getHostModelFavorites } from './agent/model-favorites.js';
import { currentCodexUsageRecord } from './agent/codexAccountUsageCore.js';
import { activeHostSubscriptionAccounts, subscriptionAccountStatus } from './agent/subscriptionAccountsCore.js';
import type { HostSubscriptionAccountFacts } from './agent/wave4/providerGroup/subscriptionAccountFactsCore.js';
import {
  CODEX_POOL_RESET_PREFIX,
  createHostUsageService,
  resolveHostPooledCodexAuthEnv,
  resolveHostPooledCodexAuthState,
  resolveHostPooledCodexResetAccount,
  type HostCodexRateLimitsPorts,
  type HostUsagePorts,
  type HostUsageService,
} from './agent/usage-service.js';

export {
  CODEX_POOL_RESET_PREFIX,
  resolveHostPooledCodexAuthEnv,
  resolveHostPooledCodexAuthState,
  resolveHostPooledCodexResetAccount,
  type HostCodexRateLimitsPorts,
  type HostUsagePorts,
};

const log = createLogger('host-device-link-usage-plugins');

const KNOWN_SUBSCRIPTION_FAILURE_REASONS = new Set([
  ...pluginLoginErrorKeys.keys(),
  'login_cancelled', 'login_failed', 'login_in_progress', 'not_a_subscription',
  'codex_provider_managed_auth', 'account_mismatch', 'account_identity_unknown', 'account_signed_in_elsewhere',
  'timeout', 'local_unavailable', 'not_signed_in', 'token_not_permitted', 'token_unsupported',
  'Account is in use', 'Account not found', 'Too many subscription accounts',
  'Subscription accounts changed', 'Codex CLI unavailable',
]);

export interface HostSubscriptionAccountsPorts {
  readProviderAccountUsage(providerId?: string): Promise<ProviderAccountQuotaResult>;
  isPluginEngineRemoteOffered?(providerId: string, model?: string): boolean;
  runPluginEngineAccountCommand?: typeof runPluginEngineAccountCommand;
}

export interface HostModelCatalogPorts {
  assertReceivedShareNotRemoved(shareId: string): void;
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

export interface HostDefaultClaudeSubscriptionUsageDeps {
  activeOwnerScopeKey(): string;
  isProfileHeld(): boolean;
  hasClaudeNativeLogin(): boolean;
  currentAccountFingerprint(): string | null;
  readCachedSnapshot(): Promise<ClaudeSubscriptionUsageSnapshot | null>;
  readLive(options?: { fresh?: boolean; background?: boolean; cacheOnly?: boolean }): Promise<ClaudeSubscriptionUsageSnapshot | null>;
  syncForCredentialChange(): Promise<void>;
  markActivity(): void;
  triggerRefresh(options: { manual?: boolean; activity?: boolean }): void;
}

export function createHostDefaultClaudeSubscriptionUsagePort(
  deps: HostDefaultClaudeSubscriptionUsageDeps,
) {
  let lastOwner = deps.activeOwnerScopeKey();
  let lastFingerprint: string | null | undefined;
  let invalidationPending = false;

  const noteRecorded = () => {
    lastOwner = deps.activeOwnerScopeKey();
    lastFingerprint = deps.hasClaudeNativeLogin() ? (deps.currentAccountFingerprint() ?? '') : null;
  };

  const syncIfAccountChanged = async (): Promise<void> => {
    const currentOwner = deps.activeOwnerScopeKey();
    const currentFp = deps.hasClaudeNativeLogin() ? (deps.currentAccountFingerprint() ?? '') : null;
    const ownerChanged = currentOwner !== lastOwner;
    const fpChanged = lastFingerprint !== undefined && currentFp !== lastFingerprint;
    if (ownerChanged || fpChanged) {
      invalidationPending = true;
    }
    if (invalidationPending) {
      if (deps.isProfileHeld()) return;
      lastOwner = currentOwner;
      lastFingerprint = currentFp;
      invalidationPending = false;
      await deps.syncForCredentialChange().catch(() => {});
      return;
    }
    lastOwner = currentOwner;
    lastFingerprint = currentFp;
  };

  const readSnapshot = async (
    providerId?: string,
    options?: { fresh?: boolean; background?: boolean; cacheOnly?: boolean },
  ): Promise<ClaudeSubscriptionUsageSnapshot | null> => {
    if (providerId && providerId !== 'anthropic') return null;
    const currentOwner = deps.activeOwnerScopeKey();
    const loggedIn = deps.hasClaudeNativeLogin();
    const currentFp = loggedIn ? deps.currentAccountFingerprint() : null;
    if (lastFingerprint === undefined) {
      lastOwner = currentOwner;
      lastFingerprint = loggedIn ? (currentFp ?? '') : null;
    }
    if (deps.isProfileHeld()) {
      if (
        !loggedIn
        || !currentFp
        || invalidationPending
        || currentOwner !== lastOwner
        || currentFp !== lastFingerprint
      ) {
        invalidationPending = true;
        return null;
      }
      if (options?.fresh === true) return null;
      const cached = await deps.readCachedSnapshot();
      if (!cached || !cached.accountFingerprint || cached.accountFingerprint !== currentFp) {
        return null;
      }
      return cached;
    }
    if (options?.cacheOnly === true) {
      if (
        !loggedIn
        || !currentFp
        || invalidationPending
        || currentOwner !== lastOwner
        || currentFp !== lastFingerprint
      ) {
        if (currentOwner !== lastOwner || currentFp !== lastFingerprint) {
          invalidationPending = true;
        }
        return null;
      }
      return deps.readLive({ cacheOnly: true });
    }
    await syncIfAccountChanged();
    return deps.readLive(options);
  };

  const triggerRefresh = (
    providerId?: string,
    options?: { source?: 'turn' | 'poll' | 'manual' },
  ): void => {
    if (providerId && providerId !== 'anthropic') return;
    if (deps.isProfileHeld()) return;
    const source = options?.source ?? 'turn';
    const refreshOpts = source === 'manual' ? { manual: true } : { activity: source === 'turn' };
    void syncIfAccountChanged().then(() => {
      if (deps.isProfileHeld()) return;
      if (source === 'turn') deps.markActivity();
      deps.triggerRefresh(refreshOpts);
    });
  };

  return { noteRecorded, syncIfAccountChanged, readSnapshot, triggerRefresh };
}

export interface HostUsageAndPluginsRegisterArgs {
  registry: ReturnType<typeof createInvokeRegistry>;
  current(): boolean;
  assertCurrent(): void;
  refuseWhileHeld(): void;
  isProfileHeld(): boolean;
  isControllerAuthorized(controllerDeviceId: string): boolean;
  captureControllerRead(controllerDeviceId: string): () => void;
  emitScoped(channel: string, payload: unknown): void;
  defaultCatalogLocations(): Promise<{ status: 'complete' | 'degraded'; locations: ControlledModelLocation[] }>;
  defaultCatalogInvoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    assertOwner: () => void,
  ): Promise<InvokeResultPayload>;
  usage?: HostUsagePorts;
  usageService?: HostUsageService;
  subscriptionAccounts?: HostSubscriptionAccountsPorts;
  modelCatalog?: HostModelCatalogPorts;
  modelFavorites?: HostModelFavoritesPorts;
  onModelFavoritesChanged?(): void;
  composerPlugins?: HostComposerPluginsPorts;
  pluginList?: HostPluginListPorts;
  deviceAnswer?: DeviceAnswerBinding;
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
    throwIpcError('SUBSCRIPTION_CLAUDE_ACCOUNT_MISMATCH', 'Sign in again with the selected account');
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

function storedObservationTime(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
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
  const { hasCredits, unlimited, balance = null, observedAtMs } = codex.credits && typeof codex.credits === 'object'
    ? codex.credits as Record<string, unknown> : {};
  const credits = typeof hasCredits === 'boolean' && typeof unlimited === 'boolean' && (balance === null || typeof balance === 'string')
    ? { hasCredits, unlimited, balance, ...(observedAtMs === undefined ? {} : { observedAtMs: storedObservationTime(observedAtMs) }) }
    : null;
  if (Object.keys(buckets).length === 0 && !credits) return undefined;
  return {
    codex: {
      ...(typeof codex.planType === 'string' ? { planType: codex.planType } : {}),
      buckets,
      credits,
    },
  };
}

function liveAccountUsage(provider: SubscriptionProvider, info: HostSubscriptionAccountFacts | null | undefined): SubscriptionAccountUsage | undefined {
  if (!info?.authenticated) return undefined;
  return storedUsageToAccountUsage(provider, provider === 'anthropic' ? info.usage?.claudeUsage : info.usage?.codexUsage);
}

function poolAccountUsage(
  provider: SubscriptionProvider,
  info: HostSubscriptionAccountFacts | null | undefined,
  stored: Record<string, unknown> | null,
  knownOnly: boolean,
) {
  const active = liveAccountUsage(provider, info);
  const savedAt = storedObservationTime(stored?.updatedAt);
  if (!active) {
    const mismatched = knownOnly && provider === 'openai' && info && stored?.accountFingerprint !== undefined
      && stored.accountFingerprint !== info.accountKey;
    return { usage: mismatched ? undefined : storedUsageToAccountUsage(provider, stored), usageUpdatedAt: savedAt };
  }
  if (!active.codex) return { usage: active, usageUpdatedAt: storedObservationTime(active.claude?.updatedAt) };
  const saved = knownOnly && info?.accountKey && stored?.accountFingerprint === info.accountKey
    ? storedUsageToAccountUsage(provider, stored)?.codex : undefined;
  if (saved) {
    for (const [id, bucket] of Object.entries(saved.buckets)) {
      const at = storedObservationTime(bucket.updatedAt);
      if (at && savedAt && at <= savedAt && at > (active.codex.buckets[id]?.updatedAt ?? 0)) active.codex.buckets[id] = bucket;
    }
    const { credits } = saved;
    if (credits) active.codex.credits = credits.observedAtMs === undefined ? { ...credits, observedAtMs: savedAt } : credits;
  }
  const latest = Object.values(active.codex.buckets).reduce((at, bucket) => Math.max(at, bucket.updatedAt ?? 0), 0);
  return { usage: active, usageUpdatedAt: storedObservationTime(latest) };
}

function storedSubscriptionDisplayIdentity(account: SubscriptionAccountConfig, localView: boolean): string | undefined {
  return account.lastConfirmedIdentity || (localView ? account.linkedLogin?.identity.trim() || undefined : undefined);
}

export async function readDefaultSubscriptionPoolView(
  providerId: string,
  { taskId, previewDefault = false, localView = false, accountRead = 'refresh', readTask }: {
    taskId?: string; previewDefault?: boolean; localView?: boolean;
    accountRead?: 'refresh' | 'known';
    readTask?: (id: string) => Promise<(Pick<SessionMeta, 'sdkSessionId' | 'agentDeviceId' | 'remoteHostId' | 'providerId'>
      & { agentKind: SessionMeta['agentKind'] | 'cc' }) | null | undefined> | undefined;
  } = {},
): Promise<SubscriptionPoolView> {
  const assertCurrent = captureSubscriptionReadOwner();
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) throw new Error('Unknown subscription provider');
  const pool = readPool(ref.kind);
  const effectivePool = pool ?? defaultPool();
  const providerMembers = providerAccounts(ref.kind, effectivePool.accounts, ref.providerId);
  let binding = taskId ? readAccountBinding(`task:${taskId}`, ref.kind) : undefined;
  let canAssign = true;
  if (!binding && taskId && readTask) {
    const task = await readTask(taskId);
    assertCurrent();
    canAssign = !!task && !task.sdkSessionId && !task.remoteHostId && !task.agentDeviceId;
    if (task?.sdkSessionId) {
      const taskProviderId = getSessionProvider(taskId) ?? task.providerId;
      const taskAgent = task.agentKind === 'cc' ? 'claude-code' : task.agentKind;
      if (!task.remoteHostId && !task.agentDeviceId && (!taskProviderId || taskProviderId === providerId)
        && taskAgent === (ref.kind === 'openai' ? 'codex' : 'claude-code')) {
        binding = readAccountBinding(`native:${task.sdkSessionId}`, ref.kind);
      }
    }
  }
  const boundApiKey = binding && localView && ref.kind === 'openai' ? apiKeyPoolMember(binding.accountId) : undefined;
  const boundAccountId = binding && (!readTask || ref.providerId === (binding.via ?? ref.kind)
    || (boundApiKey?.providerId ?? accountProviderId(ref.kind, binding.accountId)) === ref.providerId)
    ? binding.accountId : taskId && canAssign && !binding ? null : undefined;
  const defaultAccount = effectivePool.accounts.find(account => account.id === 'default');
  const defaultProvider = accountProviderId(ref.kind, 'default');
  const ownsDefault = defaultProvider === ref.providerId;
  const boundNative = readTask && boundAccountId ? effectivePool.accounts.find(account => account.id === boundAccountId) : undefined;
  const members = [...providerMembers];
  if (boundNative && !members.includes(boundNative)) members.push(boundNative);
  if (previewDefault && ownsDefault && !members.some(account => account.id === 'default')) {
    members.unshift(defaultAccount ?? defaultPool().accounts[0]!);
  }
  const isBuiltInDisconnected = Boolean(effectivePool.disconnected && ref.providerId === ref.kind);
  const defaultDisconnected = effectivePool.disconnected && defaultProvider === ref.kind;
  const nativeBound = isNativeProviderAuthBound(ref.kind, { repair: false });
  const sharedCodex = previewDefault && ref.kind === 'openai' && nativeBound
    && isNativeProviderAuthSharedSystemCredential('openai', { repair: false });
  const legacyCodex = ref.kind === 'openai' && (pool ? pool.legacyCodexDefault === true : nativeBound && !sharedCodex);
  const codexPreview = previewDefault && ref.kind === 'openai' && nativeBound
    ? await readCodexLocalAuthPreview(userDataPath('codex-home'))
    : undefined;
  assertCurrent();
  const previewIdentity = previewDefault && ref.kind === 'anthropic' && nativeBound
    ? defaultAccount?.lastConfirmedIdentity?.trim().toLowerCase() : undefined;
  const defaultAdded = ownsDefault && (pool === null || !!defaultAccount) && !defaultDisconnected && nativeBound
    && (ref.kind === 'anthropic' || legacyCodex || sharedCodex);
  const duplicateLogin = previewDefault && effectivePool.accounts.some(account => account.id !== 'default'
    && !(effectivePool.disconnected && accountProviderId(ref.kind, account.id) === ref.kind)
    && (ref.kind === 'openai'
      ? !!codexPreview?.accountKey && codexPreview.accountKey === account.linkedLogin?.accountKey
      : !!previewIdentity && [account.lastConfirmedIdentity, account.linkedLogin?.identity]
        .some(identity => identity?.trim().toLowerCase() === previewIdentity)));
  const live = pool && !previewDefault ? activeHostSubscriptionAccounts() : null;
  const accounts: SubscriptionAccountView[] = await Promise.all(members.map(async (account) => {
    const label = readSubscriptionAccountName(ref.kind, account.id);
    const [stored, info] = await Promise.all([
      readSubscriptionUsageSnapshot(ref.kind, account.id, assertCurrent),
      accountRead === 'known' ? live?.facts.known(ref.kind, account.id) : live?.read(ref.kind, account.id),
    ]);
    assertCurrent();
    const { usage, usageUpdatedAt } = poolAccountUsage(ref.kind, info, stored, accountRead === 'known');
    const cooling = live?.cooling(ref.kind, account.id);
    const accountDisconnected = Boolean(effectivePool.disconnected && accountProviderId(ref.kind, account.id) === ref.kind);
    const preview = previewDefault && account.id === 'default';
    const authenticated = account.id === 'default'
      ? preview && ref.kind === 'openai' ? codexPreview?.authSource === 'oauth' : !accountDisconnected && nativeBound
      : Boolean(account.linkedLogin || account.lastConfirmedIdentity || usage);
    let directory = '';
    try { directory = accountDirectory(ref.kind, account.id); } catch { }
    const {
      lastConfirmedIdentity: _lci,
      reloginIdentity: _ri,
      linkedLogin: _ll,
      longLivedToken: _llt,
      ...baseAccount
    } = account;
    const identity = preview && ref.kind === 'openai' && codexPreview?.authSource === 'oauth'
      ? codexPreview.identity : storedSubscriptionDisplayIdentity(account, localView);
    return {
      ...baseAccount,
      ...(label ? { label } : {}),
      ...(identity ? { identity } : {}),
      directory,
      status: info && !accountDisconnected ? subscriptionAccountStatus(ref.kind, info) : authenticated ? 'ready' : 'signed-out',
      running: live?.running(ref.kind, account.id) ?? 0,
      ...(cooling ? { coolingScopes: cooling } : {}),
      ...(ref.kind === 'openai'
        ? { codexResetProviderId: readLegacyCodexProviderId(account.id) ?? codexResetScope(account.id) }
        : {}),
      ...(!preview && usage ? { usage,
        ...(usageUpdatedAt === null ? {} : { usageUpdatedAt }),
      } : {}),
    };
  }));
  assertCurrent();
  const apiKeyMembers = localView && ref.kind === 'openai' && !previewDefault
    ? apiKeyPoolMembers(ref.providerId) : [];
  if (boundApiKey?.id === boundAccountId && boundApiKey && !apiKeyMembers.some(member => member.id === boundApiKey.id)) {
    apiKeyMembers.push(boundApiKey);
  }
  if (apiKeyMembers.length) {
    const providers = getActiveCatalog().providers;
    for (const member of apiKeyMembers) {
      const connection = providers.find(provider => provider.id === member.connectionId);
      accounts.push({
        id: member.id, paused: member.paused, limit: member.limit, limitSet: member.limitSet,
        weight: member.weight, identity: connection?.name ?? member.connectionId,
        directory: '', ...projectSubscriptionApiKey(member.connectionId, connection), running: 0,
      });
    }
  }
  return {
    providerId: ref.providerId,
    kind: ref.kind,
    configured: apiKeyMembers.length > 0 || Boolean(pool && !isBuiltInDisconnected && (providerMembers.length > 0 || boundNative)),
    ...(previewDefault ? { defaultAdded: defaultAdded || duplicateLogin } : {}),
    strategy: ref.providerId === ref.kind
      ? effectivePool.strategy
      : (readProviderStrategy(ref.providerId) ?? effectivePool.strategy),
    ...(boundAccountId !== undefined ? { boundAccountId } : {}),
    accounts: previewDefault ? accounts : poolDispatchOrder(ref.providerId, accounts),
  };
}

function projectSubscriptionApiKey(connectionId: string, connection: Provider | undefined) {
  const checks = connection ? projectOpenAiGroupApiRoutes(connection) : [];
  const status = checks.length > 0 ? 'ready' as const : 'unavailable' as const;
  return { apiKey: { connectionId, checks }, status };
}

function captureSubscriptionReadOwner(): () => void {
  const owner = activeOwnerScopeKey();
  const assertCurrent = () => {
    if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()) {
      throwIpcError('OWNER_CHANGED', 'The active account changed; try again');
    }
  };
  assertCurrent();
  return assertCurrent;
}

async function readStoredUsageRecord(provider: SubscriptionProvider, accountId: string, assertCurrent = () => {}) {
  if (accountId !== 'default') {
    const legacyId = provider === 'openai' ? readLegacyCodexProviderId(accountId) : undefined;
    const record = await readStoredAccountUsage(provider, accountId, []).catch(() => null);
    assertCurrent();
    return legacyId ? currentCodexUsageRecord(record, legacyId) : record;
  }
  const legacyKeys = [provider === 'anthropic' ? 'claude-code' : 'codex'];
  for (const read of [readStoredAccountUsage, readStoredLegacyAccountUsage]) {
    const record = await read(provider, accountId, legacyKeys).catch(() => null);
    const current = provider === 'openai' ? await currentCodexUsageRecord(record) : record;
    assertCurrent();
    if (current) return current;
  }
  return null;
}

async function readSubscriptionUsageSnapshot(provider: SubscriptionProvider, accountId: string, assertCurrent: () => void) {
  assertCurrent();
  const stored = await readStoredUsageRecord(provider, accountId, assertCurrent);
  assertCurrent();
  return stored;
}

export async function readDefaultSubscriptionUsage(providerId?: string): Promise<{ scope: 'local'; accounts: unknown[] }> {
  const assertCurrent = captureSubscriptionReadOwner();
  const now = Date.now();
  const accounts: unknown[] = [];
  for (const provider of ['anthropic', 'openai'] as const) {
    const pool = readPool(provider) ?? defaultPool();
    for (const account of pool.accounts) {
      const targetProviderId = accountProviderId(provider, account.id);
      if (pool.disconnected && targetProviderId === provider) continue;
      if (providerId && targetProviderId !== providerId) continue;
      if (account.id === 'default' && !isNativeProviderAuthBound(provider, { repair: false })) continue;
      const stored = await readSubscriptionUsageSnapshot(provider, account.id, assertCurrent);
      assertCurrent();
      const usage = storedUsageToAccountUsage(provider, stored);
      const authenticated = account.id === 'default'
        ? isNativeProviderAuthBound(provider, { repair: false })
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

export async function readDefaultSubscriptionSessionAccount(
  provider: SubscriptionProvider,
  keys: SubscriptionSessionAccountQuery,
  { localView = false }: { localView?: boolean } = {},
): Promise<SubscriptionSessionAccountView> {
  const assertCurrent = captureSubscriptionReadOwner();
  const pool = readPool(provider);
  if (!pool && !localView) return { providerId: provider, state: 'legacy' };
  const requestedRoute = keys.routeProviderId ?? keys.legacyProviderId ?? provider;
  const requestedRef = resolveSubscriptionPoolProvider(requestedRoute);
  if (!requestedRef || requestedRef.kind !== provider) return { providerId: provider, state: 'unavailable' };
  const routeEcho = keys.routeProviderId || keys.legacyProviderId ? { routeProviderId: requestedRoute } : {};
  const legacyAccountId = provider === 'openai' && keys.legacyProviderId
    ? readLegacyCodexAccountId(keys.legacyProviderId) : undefined;
  const routeAccountId = legacyAccountId ?? ((requestedRef.providerId !== provider || keys.nativeSessionId)
    ? pinnedOwnAccount(requestedRef) : undefined);
  const binding = [
    keys.sessionId ? `task:${keys.sessionId}` : '',
    keys.nativeSessionId ? `native:${keys.nativeSessionId}` : '',
  ]
    .filter(Boolean)
    .map(key => readAccountBinding(key, provider))
    .find(Boolean)
    ?? (routeAccountId ? { accountId: routeAccountId } : undefined);
  const bindingRoute = binding && 'via' in binding ? binding.via ?? provider : provider;
  const explicitRoute = Boolean(keys.routeProviderId || keys.legacyProviderId);
  const admitsBoundAccount = (destination: string) => !localView || !explicitRoute
    || requestedRoute === bindingRoute || requestedRoute === destination
    || (!!routeAccountId && binding?.accountId === routeAccountId);
  if (provider === 'openai' && localView && binding) {
    const api = apiKeyPoolMember(binding.accountId);
    if (api) {
      if (!admitsBoundAccount(api.providerId)) {
        return { providerId: provider, ...routeEcho, state: 'unavailable' };
      }
      const native = providerAccounts(provider, pool?.accounts ?? [], requestedRoute);
      const number = poolSessionAccountNumber(api.providerId, api.id, native, apiKeyPoolMembers(api.providerId));
      return { providerId: provider, ...routeEcho, state: 'bound',
        account: { kind: 'apiKey', isDefault: false, number, paused: api.paused, status: 'ready' } };
    }
  }
  if (!pool) return { providerId: provider, ...routeEcho, state: binding ? 'unavailable' : 'legacy' };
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
  const member = pool.accounts.find(account => account.id === binding.accountId);
  if (!member) {
    return { providerId: provider, ...routeEcho, state: 'unavailable' };
  }
  const destination = accountProviderId(provider, member.id);
  if ((pool.disconnected && destination === provider) || !admitsBoundAccount(destination)) {
    return { providerId: provider, ...routeEcho, state: 'unavailable' };
  }
  const [stored, info] = await Promise.all([
    readSubscriptionUsageSnapshot(provider, member.id, assertCurrent),
    activeHostSubscriptionAccounts()?.read(provider, member.id),
  ]);
  assertCurrent();
  const currentDestination = localView ? accountProviderId(provider, member.id) : destination;
  const currentPool = localView ? readPool(provider) : pool;
  const currentMember = currentPool?.accounts.find(account => account.id === member.id);
  if (!currentMember || (currentPool?.disconnected && currentDestination === provider) || !admitsBoundAccount(currentDestination)) {
    return { providerId: provider, ...routeEcho, state: 'unavailable' };
  }
  const accountRows = localView && currentPool ? providerAccounts(provider, currentPool.accounts, currentDestination) : members;
  const number = poolSessionAccountNumber(localView ? currentDestination : requestedRoute, currentMember.id, accountRows,
    localView && provider === 'openai' ? apiKeyPoolMembers(currentDestination) : []);
  const usage = liveAccountUsage(provider, info) ?? storedUsageToAccountUsage(provider, stored);
  const authenticated = currentMember.id === 'default'
    ? isNativeProviderAuthBound(provider, { repair: false })
    : Boolean(currentMember.linkedLogin || currentMember.lastConfirmedIdentity || usage);
  const identity = storedSubscriptionDisplayIdentity(currentMember, localView);
  return {
    providerId: provider,
    ...routeEcho,
    state: 'bound',
    account: {
      ...(localView && provider === 'openai' ? { kind: 'subscription' as const } : {}),
      isDefault: currentMember.id === 'default',
      number: number || 1,
      ...(identity ? { identity } : {}),
      paused: currentMember.paused,
      status: info ? subscriptionAccountStatus(provider, info, keys.model) : authenticated ? 'ready' : 'signed-out',
      ...(usage ? { usage } : {}),
      ...(localView && currentDestination !== requestedRoute ? { ownerProviderId: currentDestination } : {}),
    },
  };
}

interface ProjectedPoolUsage {
  claudeUsage?: ClaudeSubscriptionUsageSnapshot | null;
  codexUsage?: ProviderGroupCodexUsageSnapshot | null;
}

async function readPoolMemberUsageEntries(
  kind: SubscriptionProvider,
  members: NonNullable<ReturnType<typeof readPool>>['accounts'],
) {
  return Promise.all(members.map(async (account) => {
    const stored = await readStoredUsageRecord(kind, account.id);
    const claudeUsage = kind === 'anthropic' && stored && typeof stored === 'object' && !Array.isArray(stored)
      ? stored as ClaudeSubscriptionUsageSnapshot
      : null;
    const codexUsage = kind === 'openai' ? providerGroupCodexUsageSnapshot(stored) : null;
    const authenticated = account.id === 'default'
      ? isNativeProviderAuthBound(kind, { repair: false })
      : Boolean(account.linkedLogin || account.lastConfirmedIdentity || claudeUsage || codexUsage);
    return { account, authenticated, claudeUsage, codexUsage };
  }));
}

export async function readDefaultSubscriptionPoolModelAvailability(
  providerId: string,
  model: string,
): Promise<boolean | null> {
  if (isAppSessionBoundaryPending()) return null;
  const owner = activeOwnerScopeKey();
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return null;
  const pool = readPool(ref.kind);
  if (!pool) return null;
  const members = providerAccounts(ref.kind, pool.accounts, ref.providerId);
  if (members.length < 2) return null;
  if (pool.disconnected && ref.providerId === ref.kind) return false;
  const entries = await readPoolMemberUsageEntries(ref.kind, members);
  if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) return null;
  const latest = readPool(ref.kind);
  if (!latest || (latest.disconnected && ref.providerId === ref.kind)) return false;
  const current = providerAccounts(ref.kind, latest.accounts, ref.providerId);
  if (current.length < 2) return false;
  const byId = new Map(entries.map(entry => [entry.account.id, entry]));
  const eligible = current
    .map(account => {
      const loaded = byId.get(account.id);
      return loaded ? { ...loaded, account } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null && !entry.account.paused && entry.authenticated);
  if (eligible.length === 0) return false;
  const now = Date.now();
  let hasUnknown = false;
  for (const entry of eligible) {
    if (ref.kind === 'openai') {
      if (!entry.codexUsage) {
        hasUnknown = true;
        continue;
      }
      const usage = providerGroupMemberUsageState(
        { codexUsage: entry.codexUsage },
        model.replace(/^chatgpt\//, ''),
        now,
        'codex',
      );
      const limited = usage.limited || ('quotaSpent' in usage && usage.quotaSpent === true);
      if (limited) continue;
      if (usage.quota !== null) return true;
      hasUnknown = true;
      continue;
    }
    const snap = providerGroupUsageSnapshot(entry.claudeUsage, now);
    if (!snap) {
      hasUnknown = true;
      continue;
    }
    const usage = providerGroupMemberUsageState({ claudeUsage: snap }, model, now, 'claude-code');
    if (usage.limited) continue;
    if (usage.quota !== null) return true;
    const scoped = matchScopedWindowForModel(snap.scoped, model);
    if (scoped && scoped.utilization < 100 && scoped.resetsAt != null && scoped.resetsAt * 1000 > now) {
      return true;
    }
    hasUnknown = true;
  }
  return hasUnknown ? null : false;
}

export async function readDefaultSubscriptionPoolUsage(
  providerId: string,
): Promise<ProjectedPoolUsage | null | undefined> {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return undefined;
  const pool = readPool(ref.kind);
  if (!pool) return undefined;
  if (pool.disconnected && ref.providerId === ref.kind) return null;
  const members = providerAccounts(ref.kind, pool.accounts, ref.providerId);
  const now = Date.now();
  const entries = await readPoolMemberUsageEntries(ref.kind, members);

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

export async function readHostBoundSubscriptionBelowReserve(
  providerId: string,
  sessionId: string,
  model: string,
  reservePercent: number,
  nativeSessionId?: string | null,
): Promise<boolean | undefined> {
  if (reservePercent <= 0) return false;
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return undefined;
  if (ref.apiKey) return false;
  const pool = readPool(ref.kind) ?? defaultPool();
  if (pool.disconnected && ref.providerId === ref.kind) return undefined;
  const binding = [
    sessionId ? `task:${sessionId}` : '',
    nativeSessionId ? `native:${nativeSessionId}` : '',
  ]
    .filter(Boolean)
    .map(key => readAccountBinding(key, ref.kind))
    .find(Boolean);
  const routeAccountId = ref.providerId !== ref.kind ? pinnedOwnAccount(ref) : undefined;
  const accountId = binding?.accountId ?? routeAccountId ?? 'default';
  if (ref.kind === 'openai' && apiKeyPoolMember(accountId)) return false;
  const member = pool.accounts.find(account => account.id === accountId);
  if (!member) return undefined;
  const live = await activeHostSubscriptionAccounts()?.belowReserve(ref.kind, accountId, model, reservePercent).catch(() => undefined);
  if (live !== undefined) return live;
  const entries = await readPoolMemberUsageEntries(ref.kind, [member]);
  const entry = entries[0];
  if (!entry) return undefined;
  const now = Date.now();
  const usage = ref.kind === 'openai'
    ? providerGroupMemberUsageState({ codexUsage: entry.codexUsage }, model.replace(/^chatgpt\//, ''), now, 'codex')
    : providerGroupMemberUsageState({ claudeUsage: providerGroupUsageSnapshot(entry.claudeUsage, now) }, model, now, 'claude-code');
  const limited = usage.limited || ('quotaSpent' in usage && usage.quotaSpent === true);
  if (limited) return true;
  return usage.minWindowLeft != null ? usage.minWindowLeft <= reservePercent : undefined;
}

async function readSingleAccountProjectedUsage(
  provider: SubscriptionProvider,
  accountId: string,
): Promise<ProjectedPoolUsage | null> {
  const stored = await readStoredUsageRecord(provider, accountId);
  if (!stored) return null;
  if (provider === 'anthropic') {
    return typeof stored === 'object' && !Array.isArray(stored)
      ? { claudeUsage: stored as ClaudeSubscriptionUsageSnapshot }
      : null;
  }
  const codexUsage = providerGroupCodexUsageSnapshot(stored);
  return codexUsage ? { codexUsage } : null;
}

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

export function registerHostUsageAndPluginChannels(args: HostUsageAndPluginsRegisterArgs): { dispose(): void } {
  const { registry, current, assertCurrent, refuseWhileHeld, isProfileHeld, emitScoped } = args;
  const readRemoteSubscription = async <Result>(read: () => Promise<Result>): Promise<Result> => {
    const owner = activeOwnerScopeKey();
    const isCurrent = () => current() && owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
    try {
      const result = await read();
      if (isCurrent()) return result;
    } catch (error) {
      if (isCurrent() && !(isIpcError(error) && error.code === 'OWNER_CHANGED')) throw error;
    }
    throwIpcError('PERMISSION_DENIED', 'Account owner changed');
  };
  const usageService = args.usageService ?? createHostUsageService({
    current,
    assertCurrent,
    refuseWhileHeld,
    isProfileHeld,
    emitScoped,
    usage: args.usage,
    readSubscriptionPoolUsage: readDefaultSubscriptionPoolUsage,
  });

  registry.register(MAKER_INVOKE.USAGE_TODAY, async ([agentKind]) => usageService.readToday(agentKind));

  registry.register(MAKER_INVOKE.USAGE_ACCOUNT, async ([agentKind, providerId]) =>
    usageService.readAccount(agentKind, providerId),
  );

  registry.register(MAKER_INVOKE.USAGE_DEVICE_ROWS, async ([request]) =>
    usageService.readDeviceRows(request),
  );

  registry.register(MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS, async ([providerId]) =>
    usageService.readCodexRateLimits(providerId),
  );

  registry.register(MAKER_INVOKE.USAGE_CODEX_RATE_LIMIT_RESET, async ([idempotencyKey, providerId]) => {
    const source = assertSameAccountOwner('Codex rate limit reset requires the owner');
    return usageService.consumeCodexRateLimitReset(idempotencyKey, providerId, () => {
      if (!args.isControllerAuthorized(source.controllerDeviceId)) {
        throwIpcError('PERMISSION_DENIED', 'Controller access has been revoked');
      }
    });
  });

  registry.register(MAKER_INVOKE.USAGE_CODEX_RESET_AUTO_USE, async ([patch, accountKey, providerId]) => {
    assertSameAccountOwner('Automatic reset settings require the owner');
    return usageService.setCodexResetAutoUse(patch, accountKey, providerId);
  });

  registry.register(MAKER_INVOKE.CLAUDE_SESSION_ROUTE_GET, ([sessionId]) => {
    assertCurrent();
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    return readClaudeSessionRoute(sessionId);
  });

  registry.register(MAKER_INVOKE.API_KEY_PRESENT, () => usageService.readApiKeyPresent());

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
    claude: (providerId, options) => usageService.readClaudeSubscription(providerId, options),
    xai: (providerId, options) => usageService.readXaiSubscription(providerId, options),
  });

  const subPorts = args.subscriptionAccounts;
  const offPluginEngineAccounts = onPluginEngineAccountsChanged((providerId, change) => {
    emitScoped(SUBSCRIPTION_ACCOUNTS_CHANGED, { providerId, ...(change ? { change } : {}) });
  });

  registry.register('maker:subscription-pool:quota', async (args) => {
    assertCurrent();
    const context = getDeviceLinkInvokeContext();
    if (context?.sharedTask) throwIpcError('PERMISSION_DENIED', 'Account quota requires the owner');
    return createSubscriptionPoolQuotaReader({
      readUsage: readDefaultSubscriptionPoolUsage,
      assertCurrent,
      schedulingAllowed: !context || isOwnComputerContext(context),
    })(args);
  });

  registry.register(PROVIDER_ACCOUNT_USAGE_CHANNEL, async (params) => {
    assertCurrent();
    const caller = assertSameAccountOwner('Provider account usage requires the owner');
    const checkAccess = args.captureControllerRead(caller.controllerDeviceId);
    checkAccess();
    const request = params.length === 1 && parseProviderAccountUsageQuery(params[0]);
    if (!request) throwIpcError('INVALID_PARAMS', 'Invalid provider account usage query');
    if (!subPorts) throwIpcError('UNSUPPORTED_CAPABILITY', 'Provider account usage is unavailable');
    const result = await readRemoteSubscription(() => subPorts.readProviderAccountUsage(request.providerId));
    checkAccess();
    return result;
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
          return await readRemoteSubscription(() => readPluginEngineSessionAccount(session.providerId, session, {
            remote: true,
            ownComputer: isOwnComputerContext(context),
            isRemoteOffered: (providerId, model) =>
              subPorts?.isPluginEngineRemoteOffered?.(providerId, model ?? PLUGIN_ENGINE_DEFAULT_MODEL) ?? false,
          }));
        } catch (error) {
          if (isIpcError(error) && error.code === 'PERMISSION_DENIED') throw error;
          throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not read the task account');
        }
      }
      try {
        return await readRemoteSubscription(() => readDefaultSubscriptionSessionAccount(
          session.providerId as SubscriptionProvider,
          session as SubscriptionSessionAccountQuery,
        ));
      } catch (error) {
        if (isIpcError(error) && error.code === 'PERMISSION_DENIED') throw error;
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
      return readRemoteSubscription(() => readDefaultSubscriptionUsage(providerId));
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
        const executePluginCommand = subPorts?.runPluginEngineAccountCommand ?? runPluginEngineAccountCommand;
        if (readOnly) return await readRemoteSubscription(() => executePluginCommand(command));
        const result = await executePluginCommand(command);
        assertCurrent();
        return result;
      }
      if (command.action === 'read' || command.action === 'preview') {
        return await readRemoteSubscription(() => readDefaultSubscriptionPoolView(
          command.providerId,
          command.action === 'read' ? { taskId: command.taskId } : undefined,
        ));
      }
      throwIpcError(
        'UNSUPPORTED_CAPABILITY',
        'Subscription account pool changes are unavailable on Node Host',
      );
    } catch (error) {
      if (readOnly && isIpcError(error) && error.code === 'PERMISSION_DENIED') throw error;
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'UNSUPPORTED_CAPABILITY') {
        throw error;
      }
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'PRECONDITION_FAILED') {
        throw error;
      }
      mapSubscriptionError(error, command.action, command.providerId);
    }
  });

  const catalogOwner = activeOwnerScopeKey();
  let controlledLocationsRead: {
    owner: string;
    promise: Promise<{ status: 'complete' | 'degraded'; locations: ControlledModelLocation[] }>;
  } | undefined;

  const readControlledCatalog = createControlledModelCatalogReader({
    assertReceivedShareNotRemoved: args.modelCatalog ? shareId => args.modelCatalog!.assertReceivedShareNotRemoved(shareId) : null,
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
    const result = args.modelFavorites?.apply
      ? await args.modelFavorites.apply(mutation)
      : await applyHostModelFavorite(mutation, refuseWhileHeld);
    assertCurrent();
    emitScoped(MODEL_FAVORITES_CHANGED, {});
    args.onModelFavoritesChanged?.();
    return result;
  });

  registry.register(GHOST_COMPOSER_LIST_CHANNEL, async ([workingDir, options]) => {
    assertCurrent();
    const request = prepareRemoteGhostComposerListRequest(workingDir, options);
    const ghosts = args.composerPlugins ? await args.composerPlugins.listAvailableGhosts() : [];
    assertCurrent();
    const disabledIds = args.composerPlugins?.disabledIds ?? listDisabledGhostIdsForWorkdir;
    return finishRemoteGhostComposerList(ghosts, request, disabledIds, readGhostComposerOrderHints(ghosts));
  });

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

  const answer = args.deviceAnswer !== undefined || args.answerPluginCall ? createDeviceAnswer(args) : null;
  if (answer) registry.register(RICH_ANSWER_CALL_CHANNEL, answer.invoke);

  return {
    dispose() {
      answer?.dispose();
      offClaudeSessionRoute();
      offPluginEngineAccounts();
      args.setRemoteSubscriptionPoolQuotaReader?.(null);
      args.setRemoteSubscriptionUsageReaders({ claude: null, xai: null });
    },
  };
}
