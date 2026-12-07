/**
 * apps/desktop/src/main/maker-ipc/usage.ts
 *
 * maker:usage:* IPC 的 Electron adapter。
 * handler body 在 usageHandlers.ts；host-level usage 依赖在这里注入，避免测试 import
 * handler 时拉起 Electron / runtime config 副作用。
 */

import { captureScheduledBillingRecovery } from '../scheduler-host/billingHolds.js';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import type { XaiSubscriptionUsageSnapshot } from '../../shared/xaiSubscriptionUsage.js';
import { createHash } from 'node:crypto';
import { readSubscriptionAccountUsage, triggerSubscriptionAccountUsage, syncSubscriptionAccountUsage, setSubscriptionAccountUsageBroadcaster } from '../usage/subscriptionAccountUsage.js';
import { broadcastSubscriptionAccountUsage, clearXaiRateLimitSnapshot } from '../usageBroadcaster.js';
import { subscriptionAccountKind } from '../maker-host/subscription-account-auth.js';
import { setClaudeRateLimitInfoListener, type Maker } from '@cindy/maker-core';
import { createLogger } from '../logger.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { cloudManagementProviderRegistry } from '../host-settings/managementCalls.js';
import {
  readClaudeAccountUsageSnapshot,
  readClaudeAccountQuotaClear,
  triggerClaudeAccountUsageRefresh,
} from '../usage/claudeAccountUsage.js';
import {
  parseClaudeOAuthUsageResponse,
  parseClaudeSdkRateLimitInfo,
} from '../../shared/claudeSubscriptionUsage.js';
import { createClaudeSubscriptionUsageReader } from '../usage/claudeSubscriptionUsageRefresh.js';
import {
  XaiSubscriptionUsageRateLimitedError,
  XaiSubscriptionUsageUnauthorizedError,
  fetchXaiSubscriptionUsageSnapshot,
} from '../usage/xaiSubscriptionUsage.js';
import { createXaiSubscriptionUsageReader } from '../usage/xaiSubscriptionUsageRefresh.js';
import { createCodexAccountUsageSnapshotReader } from '../usage/codexAccountUsageRefresh.js';
import { getGatewayModelPricing } from '../usage/modelPricing.js';
import { getDisplayReferenceModelPricing } from '../usage/referenceModelPricing.js';
import {
  CodexWebUsageUnauthorizedError,
  fetchCodexWebUsageSnapshot,
} from '../usage/codexWebUsage.js';
import { app } from 'electron';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import { requireAppCapability } from '../appCapabilities.js';
import { emptyUsageHistoryPayload, readUsageHistory } from '../usage/usageHistory.js';
import { createUsageTaskDeltaCache, readUsageDeviceRows } from '../usage/usageDeviceRows.js';
import {
  configurePeerUsageSync,
  peerUsageCacheFilePath,
  withPeerUsageAccessGate,
  readPeerUsageCacheFile,
  writePeerUsageCacheFile,
} from '../usage/peerUsageSync.js';
import { getAllSpendDays, localDayKey } from '../localDb/dailySpend.js';
import { getModelUsageSince } from '../localDb/dailyModelUsage.js';
import { getSessionUsageSince } from '../localDb/dailySessionUsage.js';
import { readRemoteBotSessionAccessBatch } from '../localDb/ipc/botRemoteSessionAccess.js';
import { getCurrentDbClientUserId } from '../localDb/client/current.js';
import { getSelfDeviceId, remoteBackgroundInvoke } from '../device-link/index.js';
import { handleListDevices, defaultDeps as deviceDirectoryDeps } from '../device-link/ipc.js';
import {
  clearClaudeSubscriptionUsageSnapshot,
  clearCodexAccountUsageSnapshot,
  clearXaiSubscriptionUsageSnapshot,
  readAgentTodayUsage,
  readClaudeSubscriptionUsageSnapshot,
  readCodexAccountUsageSnapshot,
  readXaiSubscriptionUsageSnapshot,
  recordClaudeSubscriptionUsageSnapshot,
  recordCodexAccountUsageSnapshot,
  recordXaiSubscriptionUsageSnapshot,
} from '../usageBroadcaster.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isOpenAiSubscriptionProviderId } from '../maker-host/codex-account-auth.desktop.js';
import { desktopCodexAuthAdapter } from '../maker-host/auth-adapters.js';
import { hasClaudeNativeLogin } from '../maker-host/claude-native-auth.js';
import { peekClaudeCliLoginStatus } from '../maker-host/claude-native-cli-status.js';
import { readClaudeCliPlanUsage } from '../maker-host/claude-native-cli.desktop.js';
import {
  codexPoolResetAccountGone,
  codexResetProviderIdForAccount,
  observeSubscriptionAccountUsage,
  onSubscriptionAccountsChanged,
  pooledCodexResetTarget,
  refreshCodexSubscriptionAccountAfterReset,
} from '../subscription-accounts/runtime.js';
import { getGrokAccessToken, hasGrokOAuthLogin } from '../maker-host/grok-oauth-login.desktop.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import {
  CodexResetAutoUse,
  parseCodexResetAutoUse,
  resolveCodexAutoUseAccountChangeAction,
} from '../usage/codexResetAutoUse.js';
import {
  detachedDefaultCodexHome,
  readCodexWebUsageCredentials,
  readDefaultCodexHomeIdentity,
  withDetachedDefaultCodexHome,
} from '../usage/codexDefaultAccountHome.js';
import { codexResetAutoUseStore, codexResetAccountKey } from '../usage/codexResetAutoUseStore.js';
import { observeUsageChanges } from '../usageBroadcaster.js';
import type { CodexResetAutoUseSettings } from '@cindy/maker-shared/device-link-contract';
import { createCodexRateLimitResetService } from '../usage/codexRateLimitReset.js';

import { createElectronIpcHandlerRegistry } from './electronIpcRegistry.js';
import { registerMakerUsageHandlers } from './usageHandlers.js';
import {
  clearClaudeAccountCapacity,
  clearCodexProviderCapacityQuota,
  flushSubscriptionCapacityStore,
  observeClaudeCapacityQuota,
  observeCodexProviderCapacityQuota,
  observeXaiCapacityQuota,
  readSubscriptionCapacityForTarget,
} from '../usage/subscriptionCapacityQuota.js';

const log = createLogger('maker-ipc:usage');

/**
 * 当前 Claude 账号的快照归属指纹(CLI 登录邮箱的 sha256 截断,不含邮箱原文)。同机在
 * CLI 里换号时据此丢弃上一个账号的持久化快照。未登录 / CLI 没报邮箱时为 null。
 */
function currentClaudeAccountFingerprint(): string | null {
  const email = peekClaudeCliLoginStatus()?.email;
  return email ? createHash('sha256').update(`claude-usage:${email}`).digest('hex').slice(0, 16) : null;
}

/**
 * 内置 Claude 订阅的余量 reader。订阅会话由内置 CLI 用自己的登录直连 Anthropic,Cindy
 * 不持有订阅 token。完整余量(5h / 周 / 分模型周限 / extra usage)由 CLI 的 `get_usage`
 * 控制请求查询(CLI 自己发请求,节流 / 退避在 reader 内部);会话里 CLI 上报的 SDK
 * `rate_limit_event`(见 registerMakerUsageIpc 的 setClaudeRateLimitInfoListener)按
 * headers 源口径增量合并,补 turn 内的实时性。
 */
const claudeSubscriptionUsageReader = createClaudeSubscriptionUsageReader({
  readAccount: () => (hasClaudeNativeLogin() ? currentClaudeAccountFingerprint() ?? '' : null),
  fetchSnapshot: async () => {
    const usage = await readClaudeCliPlanUsage();
    if (!usage) return 'empty';
    const snapshot = parseClaudeOAuthUsageResponse(usage.rateLimits, Date.now());
    // get_usage 是 Experimental:解析不出窗口按形状变化处理,抛错退避并保留已有缓存。
    if (!snapshot) throw new Error('claude get_usage returned unrecognized rate_limits');
    const subscriptionType = usage.subscriptionType ?? peekClaudeCliLoginStatus()?.subscriptionType;
    const planTier = peekClaudeCliLoginStatus()?.planTier;
    const planDisplayName = peekClaudeCliLoginStatus()?.planDisplayName ?? null;
    return { ...snapshot, ...(subscriptionType ? { subscriptionType } : {}), ...(planTier ? { planTier } : {}), planDisplayName };
  },
  recordSnapshot: async (snapshot) => {
    observeClaudeCapacityQuota('default', snapshot, snapshot.updatedAt ?? Date.now());
    await recordClaudeSubscriptionUsageSnapshot(snapshot);
  },
  clearSnapshot: async () => {
    clearClaudeAccountCapacity('default');
    await clearClaudeSubscriptionUsageSnapshot();
  },
  readCachedSnapshot: readClaudeSubscriptionUsageSnapshot,
  now: () => Date.now(),
  onRefreshError: (err) => {
    log.warn('claude subscription usage refresh failed:', err instanceof Error ? err.message : String(err));
  },
});

/**
 * Claude turn done / 面板轮询后的订阅余量刷新钩子 (register.ts / quota-overview 消费) ——
 * fire-and-forget, 活跃度自适应节流 / 退避在 reader 内部。未连订阅时 no-op。
 */
export function triggerClaudeSubscriptionUsageRefresh(
  providerId?: string,
  options?: { source?: 'turn' | 'poll' | 'manual' },
): void {
  if (providerId && providerId !== 'anthropic') { triggerSubscriptionAccountUsage(providerId, options); return; }
  const source = options?.source ?? 'turn';
  claudeSubscriptionUsageReader.triggerRefresh(
    source === 'manual' ? { manual: true } : { activity: source === 'turn' },
  );
}

/**
 * Claude 订阅登录态变化(CLI 登录 / 登出 / 换号 / Cindy 断开)后的余量同步钩子(bootstrap
 * 的 CLAUDE_OAUTH_LOGIN / LOGOUT handler 与 CLI 登录态监听消费):
 *   - 未连接 → 清快照并广播 null(chip 立即回占位态);
 *   - 登录 / 换号 → 指纹校验清掉旧账号快照,并经 CLI `get_usage` 拉取新账号余量。
 * renderer 不需要感知 auth 事件, 全靠既有 usage:claude-subscription-changed push。
 */
export function syncClaudeSubscriptionUsageForAuthChange(providerId?: string): void {
  if (providerId && providerId !== 'anthropic') { void syncSubscriptionAccountUsage(providerId); return; }
  void claudeSubscriptionUsageReader.syncForCredentialChange().catch(() => {
    /* reader 内部已把错误交给 onRefreshError, 这里只兜底 promise 拒绝。 */
  });
}

async function readXaiCredentialsInfo(): Promise<{ accessToken: string } | null> {
  if (!hasGrokOAuthLogin()) return null;
  try {
    const accessToken = await getGrokAccessToken();
    return accessToken ? { accessToken } : null;
  } catch {
    return null;
  }
}

const xaiSubscriptionUsageReader = createXaiSubscriptionUsageReader({
  captureBillingRecovery: () => captureScheduledBillingRecovery('xai'),
  readCredentials: readXaiCredentialsInfo,
  fetchSnapshot: (credentials) =>
    fetchXaiSubscriptionUsageSnapshot({
      accessToken: credentials.accessToken,
      fetchFn: outboundFetch,
    }),
  recordSnapshot: async (snapshot) => {
    observeXaiCapacityQuota('xai', snapshot, snapshot.updatedAt ?? Date.now());
    await recordXaiSubscriptionUsageSnapshot(snapshot);
  },
  clearSnapshot: clearXaiSubscriptionUsageSnapshot,
  readCachedSnapshot: readXaiSubscriptionUsageSnapshot,
  now: () => Date.now(),
  isUnauthorizedError: (err) => err instanceof XaiSubscriptionUsageUnauthorizedError,
  isRateLimitedError: (err) => err instanceof XaiSubscriptionUsageRateLimitedError,
  onRefreshError: (err) => {
    log.warn(
      'xAI subscription usage refresh failed:',
      err instanceof Error ? err.message : String(err),
    );
  },
});

/** SuperGrok 周用量:turn-done / 面板轮询钩子,节流 / 退避 / 未登录 no-op 都在 reader 内。 */
export function triggerXaiSubscriptionUsageRefresh(
  providerId?: string,
  options?: { source?: 'turn' | 'poll' | 'manual' },
): void {
  if (providerId && providerId !== 'xai') { triggerSubscriptionAccountUsage(providerId, options); return; }
  const source = options?.source ?? 'turn';
  xaiSubscriptionUsageReader.triggerRefresh(
    source === 'manual' ? { manual: true } : { activity: source === 'turn' },
  );
}

/**
 * device-link dispatch 专用的 xAI 订阅余量读取出口。ipcMain 面的
 * USAGE_XAI_SUBSCRIPTION 挂了 assertTrustedSender(合成 event 必然不可信,那道闸
 * 不为远程放宽)—— 与 device-link:telegram:* 同先例,被控端 dispatch 过三道 gate
 * (被控开关 + 撤销黑名单 + allowlist)后直读本函数,不进 ipcMain。cached-first,
 * 与本机 renderer 读到的快照同形。
 */
export async function readXaiSubscriptionUsageSnapshotForDeviceLink(providerId?: string): Promise<XaiSubscriptionUsageSnapshot | null> {
  if (!providerId || providerId === 'xai') return xaiSubscriptionUsageReader.read();
  if (subscriptionAccountKind(providerId) !== 'xai') return null;
  return await readSubscriptionAccountUsage(providerId) as XaiSubscriptionUsageSnapshot | null;
}

export async function readClaudeSubscriptionUsageSnapshotForDeviceLink(providerId?: string, options?: { fresh?: boolean }): Promise<import('../../shared/claudeSubscriptionUsage.js').ClaudeSubscriptionUsageSnapshot | null> {
  if (!providerId || providerId === 'anthropic') return claudeSubscriptionUsageReader.read(options);
  if (subscriptionAccountKind(providerId) !== 'claude') return null;
  return await readSubscriptionAccountUsage(providerId) as import('../../shared/claudeSubscriptionUsage.js').ClaudeSubscriptionUsageSnapshot | null;
}

/** SuperGrok 登录 / 登出 / 换号后强制同步(先清再拉)。调用方应 await 后再广播连接态。 */
export function syncXaiSubscriptionUsageForAuthChange(providerId?: string): Promise<void> {
  if (providerId && providerId !== 'xai') return syncSubscriptionAccountUsage(providerId);
  return xaiSubscriptionUsageReader.syncForCredentialChange().catch(() => {
    /* reader 内部已把错误交给 onRefreshError */
  });
}

function normalizeCodexUsageProvider(providerId?: string): string | undefined {
  if (providerId === undefined || providerId === 'openai') return undefined;
  if (!isOpenAiSubscriptionProviderId(providerId)) throw new Error('Unknown OpenAI account provider');
  return providerId;
}
function normalizeCodexResetProvider(providerId?: string): string | undefined {
  if (providerId && pooledCodexResetTarget(providerId)) return providerId;
  return normalizeCodexUsageProvider(providerId);
}
let codexReadersOwner = '';
const codexUsageReaders = new Map<string, ReturnType<typeof createCodexAccountUsageSnapshotReader>>();
export function readCodexAccountUsageSnapshotWithWebRefresh(
  requestedProviderId?: string,
  options?: { fresh?: boolean; activity?: boolean; manual?: boolean },
) {
  const providerId = normalizeCodexUsageProvider(requestedProviderId);
  const scope = activeOwnerScopeKey();
  if (scope !== codexReadersOwner) { codexUsageReaders.clear(); codexReadersOwner = scope; }
  const key = providerId ?? 'openai';
  const existing = codexUsageReaders.get(key);
  if (existing) return existing(options);
  const reader = createCodexAccountUsageSnapshotReader({
    readCredentials: async () => {
      const current = () => scope === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
      if (!current()) throw new Error('Account scope changed');
      const credentials = await readCodexWebUsageCredentials(providerId, desktopCodexAuthAdapter);
      if (!current()) throw new Error('Account scope changed');
      return credentials;
    },
    fetchWebUsageSnapshot: fetchCodexWebUsageSnapshot,
    recordSnapshot: (snapshot) => {
      if (scope !== activeOwnerScopeKey()) return Promise.resolve();
      observeCodexProviderCapacityQuota(providerId, snapshot, snapshot.updatedAt ?? Date.now());
      return recordCodexAccountUsageSnapshot(snapshot, providerId);
    },
    clearSnapshot: () => {
      if (scope !== activeOwnerScopeKey()) return Promise.resolve();
      clearCodexProviderCapacityQuota(providerId);
      return clearCodexAccountUsageSnapshot(providerId);
    },
    readCachedSnapshot: () => !isAppSessionBoundaryPending() && scope === activeOwnerScopeKey() ? readCodexAccountUsageSnapshot(providerId) : Promise.resolve(null),
    now: () => Date.now(),
    isUnauthorizedError: (err) => err instanceof CodexWebUsageUnauthorizedError,
    onRefreshError: (err) => {
      log.warn('codex web usage refresh failed:', err instanceof Error ? err.message : String(err));
    },
  });

  codexUsageReaders.set(key, reader);
  return reader(options);
}

/**
 * 触发 ChatGPT 订阅额度(wham/usage)后台刷新 —— 复用带 web-refresh 的 reader:拉到新快照即
 * recordSnapshot → 广播 usage:codex-account-changed(reader 内部活跃度自适应节流 + in-flight 去重)。
 * 供 claude-code / pi 订阅轮结束后调用 (`source: 'turn'`)，以及菜单栏/概览轮询 (`source: 'poll'`)。
 * fire-and-forget。
 */
export function triggerCodexAccountUsageRefresh(
  providerId?: string,
  options?: { source?: 'turn' | 'poll' | 'manual' },
): void {
  const source = options?.source ?? 'turn';
  const readOptions = source === 'manual'
    ? { manual: true }
    : source === 'turn'
      ? { activity: true }
      : undefined;
  void readCodexAccountUsageSnapshotWithWebRefresh(providerId, readOptions).catch(() => {
    /* best-effort: 失败保留上一次快照, 不影响 turn 收尾 */
  });
}

type CodexRateLimitsReader = (providerId?: string) => Promise<MobileCodexRateLimitsResult>;
let codexRateLimitsReader: CodexRateLimitsReader | null = null;

/**
 * Codex 限额与重置次数的同一次读取(与设置页、用量 chip 同一个 reset service)。供菜单栏等
 * 主进程消费方使用；IPC 尚未注册时返回 null。
 */
export async function readCodexRateLimitsForHost(providerId?: string): Promise<MobileCodexRateLimitsResult | null> {
  return codexRateLimitsReader ? codexRateLimitsReader(providerId) : null;
}

const resetRestoredListeners = new Set<(providerId: string) => Promise<void>>();
export function onCodexAutoResetRestored(listener: (providerId: string) => Promise<void>): () => void {
  resetRestoredListeners.add(listener);
  return () => resetRestoredListeners.delete(listener);
}

export function registerMakerUsageIpc(maker: Maker): void {
  log.info('registering maker:usage:* IPC handlers');

  const resetServices = new Map<string, ReturnType<typeof createCodexRateLimitResetService>>();
  let resetServicesOwner = '';
  function getResetService(providerId?: string) {
    providerId = normalizeCodexResetProvider(providerId);
    const scope = activeOwnerScopeKey();
    if (scope !== resetServicesOwner) { resetServices.clear(); resetServicesOwner = scope; }
    const key = providerId ?? 'openai';
    const existing = resetServices.get(key);
    if (existing) return existing;
    const assertScope = () => {
      if (isAppSessionBoundaryPending() || scope !== activeOwnerScopeKey()) throw new Error('PRECONDITION_FAILED: Account scope changed');
    };
  const nativeTarget: Parameters<typeof withDetachedDefaultCodexHome>[0] = {
    readRateLimits: async () => {
      assertScope();
      const read = () => maker.readAgentAccountRateLimits('codex', providerId);
      // Recovery verification belongs to the credential this native adapter actually reads.
      const result = providerId ? await read()
        : await desktopCodexAuthAdapter.verifyRecoveryWithAccountRpc(read);
      assertScope();
      return result;
    },
    consumeResetCredit: async (params) => { assertScope(); const result = await maker.consumeAgentAccountRateLimitResetCredit('codex', params, providerId); assertScope(); return result; },
    readAccountIdentity: async () => {
      assertScope();
      const state = await desktopCodexAuthAdapter.getState({ providerId });
      assertScope();
      const accountId =
        state.authSource === 'oauth' ? await desktopCodexAuthAdapter.getAccountId(providerId) : null;
      const identity =
        state.authSource === 'oauth' && state.identity?.includes('@') ? state.identity : null;
      assertScope();
      return { email: identity, accountId };
    },
    recordRateLimitSnapshot: (snapshot) => {
      if (scope !== activeOwnerScopeKey()) return Promise.resolve();
      if (snapshot && typeof snapshot === 'object') {
        const typed = snapshot as Parameters<typeof observeCodexProviderCapacityQuota>[1] & { updatedAt?: number };
        observeCodexProviderCapacityQuota(providerId, typed, typed.updatedAt ?? Date.now());
      }
      return recordCodexAccountUsageSnapshot(snapshot, providerId);
    },
  };
  // The built-in target follows the current authorization for the pool's default account.
  const service = createCodexRateLimitResetService(pooledCodexResetTarget(key)
    ?? (providerId ? nativeTarget : withDetachedDefaultCodexHome(nativeTarget, assertScope)));

    resetServices.set(key, service);
    return service;
  }

  async function accountKeyFor(providerId?: string): Promise<string> {
    const scope = activeOwnerScopeKey();
    const id = normalizeCodexResetProvider(providerId);
    const pooled = id && pooledCodexResetTarget(id);
    if (pooled) {
      const identity = await pooled.readAccountIdentity();
      return codexResetAccountKey(identity.email, identity.accountId);
    }
    const defaultHome = id ? null : await detachedDefaultCodexHome();
    if (defaultHome) {
      const identity = await readDefaultCodexHomeIdentity(defaultHome, async () => {
        if (await detachedDefaultCodexHome() !== defaultHome
          || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Account scope changed');
      });
      return codexResetAccountKey(identity.email, identity.accountId);
    }
    const state = await desktopCodexAuthAdapter.getState({ providerId: id });
    const accountId = state.authSource === 'oauth' ? await desktopCodexAuthAdapter.getAccountId(id) : null;
    if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Account scope changed');
    return codexResetAccountKey(state.authSource === 'oauth' ? state.identity ?? null : null, accountId);
  }

  // Account identity and automatic rules belong to the same owner and selected login as the read.
  const readCodexRateLimits = async (providerId?: string, automatic = false): Promise<MobileCodexRateLimitsResult> => {
    const scope = activeOwnerScopeKey();
    const accountKey = await accountKeyFor(providerId);
    const service = getResetService(providerId);
    const result = await service.read(automatic);
    if (scope !== activeOwnerScopeKey()) throw new Error('PRECONDITION_FAILED: Account scope changed');
    if (accountKey !== await accountKeyFor(providerId)) throw new Error('ChatGPT account changed');
    return { ...result, providerId: providerId ?? 'openai', autoUse: codexResetAutoUseStore.read(providerId ?? 'openai', accountKey) };
  };
  codexRateLimitsReader = readCodexRateLimits;

  const selfRefreshingProviders = new Map<string, number>();
  const withSelfRefresh = async (providerId: string, fn: () => Promise<void>) => {
    selfRefreshingProviders.set(providerId, (selfRefreshingProviders.get(providerId) ?? 0) + 1);
    try {
      await fn();
    } finally {
      const remaining = (selfRefreshingProviders.get(providerId) ?? 1) - 1;
      if (remaining > 0) selfRefreshingProviders.set(providerId, remaining);
      else selfRefreshingProviders.delete(providerId);
    }
  };
  const automatic = new CodexResetAutoUse({
    scope: activeOwnerScopeKey, now: Date.now, read: providerId => readCodexRateLimits(providerId, true),
    authorized: (providerId, snapshot) => {
      if (isAppSessionBoundaryPending() || !snapshot.autoUse?.accountKey) return false;
      const current = codexResetAutoUseStore.read(providerId, snapshot.autoUse.accountKey);
      return current.settings.enabled && JSON.stringify(current.settings) === JSON.stringify(snapshot.autoUse.settings);
    },
    consume: (providerId, key, authorized) => getResetService(providerId).consume(key, authorized),
    record: (providerId, snapshot, at) => codexResetAutoUseStore.record(providerId, snapshot.autoUse!.accountKey, at),
    refreshWeb: async (providerId, options) => {
      await withSelfRefresh(providerId, async () => {
        const pooled = pooledCodexResetTarget(providerId);
        if (pooled) await pooled.refresh({ announceReset: options?.redeemed === true });
        else await readCodexAccountUsageSnapshotWithWebRefresh(providerId, { fresh: true });
      });
    },
    restored: async (providerId) => {
      for (const listener of resetRestoredListeners) await listener(providerId);
    },
    warn: (info) => {
      if (!info) {
        log.warn('Codex automatic reset check could not complete');
        return;
      }
      log.warn('Codex automatic reset check could not complete', {
        providerKind: info.providerId.startsWith('openai-account:')
          ? 'pooled'
          : info.providerId === 'openai'
            ? 'default'
            : 'legacy',
        stage: info.stage,
        category: info.category,
        failures: info.failures,
        backoffMs: info.backoffMs,
      });
    },
  });
  const checkProvider = (providerId: string) => {
    if (isAppSessionBoundaryPending()) return;
    // 已删除的订阅池账号(#12390):探针永远失败且不会自愈,按退避上限(15 分钟)持续产生
    // 失败与告警。发现即清掉残留规则并退订,不再调度。
    if (codexPoolResetAccountGone(providerId)) {
      log.info('dropping stale Codex auto-reset rule for a deleted pool account', { providerId });
      codexResetAutoUseStore.remove(providerId)
        .then(() => automatic.resetFailureBackoff(providerId))
        .catch(() => { /* 属主切换时 updateAtomic 会拒写;下一轮枚举自然再清。 */ });
      return;
    }
    void automatic.check(providerId);
  };
  const checkEnabled = () => {
    if (isAppSessionBoundaryPending()) return;
    for (const providerId of codexResetAutoUseStore.providers()) {
      checkProvider(providerId);
    }
  };
  // Checks run on the execution computer even with no renderer or remote phone connected.
  const timer = setInterval(checkEnabled, 60_000);
  timer.unref();
  const unobserve = observeUsageChanges(kind => { if (kind === 'codex') checkEnabled(); });
  const unobservePool = onSubscriptionAccountsChanged((provider, resetAccountId, change) => {
    const action = resolveCodexAutoUseAccountChangeAction(
      provider,
      resetAccountId,
      change,
      codexResetProviderIdForAccount,
    );
    if (action.kind === 'ignore') return;
    if (action.kind === 'reset-provider') {
      if (selfRefreshingProviders.has(action.providerId)) return;
      automatic.resetFailureBackoff(action.providerId);
      if (codexResetAutoUseStore.providers().includes(action.providerId)) {
        checkProvider(action.providerId);
      }
      return;
    }
    automatic.resetFailureBackoff();
  });
  const onResume = () => {
    automatic.resetFailureBackoff();
    checkEnabled();
  };
  const stopResume = onPowerMonitorEvent('resume', onResume);
  app.once('will-quit', () => { clearInterval(timer); unobserve(); unobservePool(); stopResume(); flushSubscriptionCapacityStore(); });
  checkEnabled();

  const usageTaskDeltaCache = createUsageTaskDeltaCache();
  setSubscriptionAccountUsageBroadcaster(broadcastSubscriptionAccountUsage, clearXaiRateLimitSnapshot);
  registerMakerUsageHandlers(cloudManagementProviderRegistry(createElectronIpcHandlerRegistry()), {
    readAgentTodayUsage,
    readCodexAccountUsageSnapshot: readCodexAccountUsageSnapshotWithWebRefresh,
    readCodexRateLimits,
    setCodexResetAutoUse: async (patch, expectedAccountKey, providerId = 'openai') => {
      const scope = activeOwnerScopeKey();
      const key = await accountKeyFor(providerId);
      if (!key || key !== expectedAccountKey) throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
      if (patch !== null) parseCodexResetAutoUse({ ...codexResetAutoUseStore.read(providerId, key).settings, ...patch });
      await codexResetAutoUseStore.write(providerId, key, patch as Partial<CodexResetAutoUseSettings> | null);
      if (scope !== activeOwnerScopeKey() || key !== await accountKeyFor(providerId)) throw new Error('PRECONDITION_FAILED: Account changed');
      automatic.resetFailureBackoff(providerId);
      checkEnabled();
      return readCodexRateLimits(providerId);
    },
    consumeCodexRateLimitReset: async (key, providerId) => {
      const scope = activeOwnerScopeKey();
      const accountKey = await accountKeyFor(providerId);
      const result = await getResetService(providerId).consume(key);
      if (scope !== activeOwnerScopeKey()) throw new Error('PRECONDITION_FAILED: Account scope changed');
      if (accountKey !== await accountKeyFor(providerId)) throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
      if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('PRECONDITION_FAILED: Account scope changed');
      if (result.outcome === 'reset' || result.outcome === 'alreadyRedeemed') {
        // The completed redemption can return while the account pool re-reads its full quota.
        void refreshCodexSubscriptionAccountAfterReset(providerId).catch(() => {
          log.warn('Codex account quota refresh after reset could not complete');
        });
      }
      return { ...result, providerId: providerId ?? 'openai',
        rateLimits: result.rateLimits ? { ...result.rateLimits, providerId: providerId ?? 'openai',
          autoUse: codexResetAutoUseStore.read(providerId ?? 'openai', accountKey) } : null };
    },
    readClaudeSubscriptionUsageSnapshot: readClaudeSubscriptionUsageSnapshotForDeviceLink,
    readXaiSubscriptionUsageSnapshot: readXaiSubscriptionUsageSnapshotForDeviceLink,
    assertTrustedSender: (event) => {
      assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    },
    readClaudeAccountUsageSnapshot,
  readClaudeAccountQuotaClear,
    triggerClaudeAccountUsageRefresh,
    readModelPricing: getGatewayModelPricing,
    readReferenceModelPricing: getDisplayReferenceModelPricing,
    readUsageHistory,
    emptyUsageHistory: emptyUsageHistoryPayload,
    readSubscriptionCapacity: (query) => readSubscriptionCapacityForTarget(query),
    readUsageDeviceRows: (request) =>
      readUsageDeviceRows(
        {
          getAllSpendDays,
          getModelUsageSince,
          getSessionUsageSince,
          // 与 local-db:sessions:list 的远端投影同一判据:hidden(含账号切换中的全拒)不外发。
          remoteVisibleTaskIds: async (ids) => {
            const access = await readRemoteBotSessionAccessBatch(ids, 'session');
            return new Set(ids.filter((id) => (access.get(id) ?? 'hidden') !== 'hidden'));
          },
          todayKey: () => localDayKey(),
          taskDeltaCache: usageTaskDeltaCache,
          scopeKey: activeOwnerScopeKey,
        },
        request,
      ),
  });

  // 用量历史「所有设备」范围:经 device-link 拉同账号其它电脑的原始用量行并按账号缓存。
  // 与设备互联 IPC 入口同一道能力门:未登录或账号切换进行中时,不读设备目录、不开 peer 链路。
  configurePeerUsageSync(withPeerUsageAccessGate(() =>
    requireAppCapability('canUseDeviceLink', 'Device Link requires a Cindy account.'), {
    userId: getCurrentDbClientUserId,
    selfDeviceId: getSelfDeviceId,
    listDevices: () => handleListDevices(deviceDirectoryDeps()),
    // 后台链路:不让被读取的电脑进入受控状态;旧版本在建链后确认不支持时即关闭链路。
    invoke: (deviceId, channel, args) => remoteBackgroundInvoke(deviceId, channel, args),
    readCache: (userId) => readPeerUsageCacheFile(peerUsageCacheFilePath(app.getPath('userData'), userId)),
    writeCache: (userId, contents) =>
      writePeerUsageCacheFile(peerUsageCacheFilePath(app.getPath('userData'), userId), contents),
    now: () => Date.now(),
  }));

  // 订阅会话的 CLI 在会话里上报 SDK rate_limit_event → 落库 + 广播(maker-core 只对本机
  // Claude 订阅会话转发)。事件晚于登出 / 断开到达时丢弃,不复活刚清掉的快照。
  setClaudeRateLimitInfoListener((info, account, longLivedTokenVersion) => {
    if (account) { observeSubscriptionAccountUsage(account, info, { claudeTokenVersion: longLivedTokenVersion }); return; }
    if (!hasClaudeNativeLogin()) return;
    const snapshot = parseClaudeSdkRateLimitInfo(info, Date.now());
    if (!snapshot) return;
    claudeSubscriptionUsageReader.markActivity();
    const fingerprint = currentClaudeAccountFingerprint();
    const subscriptionType = peekClaudeCliLoginStatus()?.subscriptionType;
    const planTier = peekClaudeCliLoginStatus()?.planTier;
    const planDisplayName = peekClaudeCliLoginStatus()?.planDisplayName ?? null;
    const fullSnapshot = {
      ...snapshot,
      ...(fingerprint ? { accountFingerprint: fingerprint } : {}),
      ...(subscriptionType ? { subscriptionType } : {}),
      ...(planTier ? { planTier } : {}),
      planDisplayName,
    };
    observeClaudeCapacityQuota('default', fullSnapshot, fullSnapshot.updatedAt ?? Date.now());
    void recordClaudeSubscriptionUsageSnapshot(fullSnapshot);
  });

  log.info('maker usage IPC handlers registered');
}
