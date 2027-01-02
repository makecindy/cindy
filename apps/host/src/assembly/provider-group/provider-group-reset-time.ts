import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import { isXaiWeeklyUsageCurrent } from '@cindy/maker-shared/subscription-usage';
import { NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS, type AgentKind, type NativeSubscriptionAuth } from '@cindy/model-providers';
import { activeOwnerScopeKey } from '../../../../desktop/src/main/appSessionState.js';
import { readStructuredUsageResetAt } from '../../../../desktop/src/main/goal-host/usageLimit.js';
import { getSessionRowSnapshot } from '../../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { getActiveCatalog } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { getSessionProvider } from '../../../../desktop/src/main/maker-host/session-provider-store.js';
import type { InterruptedTurnErrorSignals } from '../../../../desktop/src/main/maker-ipc/interruptedTurnAutoResume.js';
import { resolveSessionUsageReset } from '../../../../desktop/src/main/maker-ipc/sessionUsageReset.js';
import { readDeviceProviderViews } from '../../../../desktop/src/main/remote-agent/controller/deviceCatalog.js';
import { readPoolExecutionRoute } from '../../../../desktop/src/main/subscription-accounts/session.js';
import type { CodexAccountUsagePayload } from '../../../../desktop/src/main/usageBroadcasterCore.js';
import { accountUsageLimitFromWindows, claudeAccountUsageLimit, type AccountUsageLimit } from '../../../../desktop/src/shared/accountUsageLimit.js';
import { dbToMakerAgentKind } from '../../../../desktop/src/shared/agentKindConversion.js';
import type { ClaudeSubscriptionUsageSnapshot } from '../../../../desktop/src/shared/claudeSubscriptionUsage.js';
import { isProviderShareAgentDeviceId } from '../../../../desktop/src/shared/providerShare.js';
import { DEFAULT_ACCOUNT_USAGE_SCOPE } from '../../../../desktop/src/shared/subscriptionAccounts.js';
import type { XaiSubscriptionUsageSnapshot } from '../../../../desktop/src/shared/xaiSubscriptionUsage.js';
import type { HostSubscriptionAccounts } from '../../agent/subscriptionAccountsCore.js';
import type { HostUsageService } from '../../agent/usage-service.js';

export const HOST_USAGE_RESET_NOTES = {
  order: '重置时间的取法与桌面共用 resolveSessionUsageReset：先认服务返回的时间，再读这个账号当前的用量窗口。读不到就返回 null，不猜时间，任务照常显示错误。',
  account: '任务绑定了某个订阅账号时，读那个账号自己的用量；没有绑定才读供应商级的用量。',
  remote: '在别的电脑上跑的任务读那台电脑的用量。别人分享来的电脑不能读，只认错误里带的时间。',
  owner: '每次远程读取发出前复核账号没有变。',
} as const;

type UsageReads = Pick<HostUsageService, 'readClaudeSubscription' | 'readAccount' | 'readXaiSubscription'>;
type Reply = { ok: boolean; result?: unknown };

export interface HostUsageResetSources {
  usage(): UsageReads | null;
  taskUsage?: HostSubscriptionAccounts['readTaskUsage'];
  deviceLink(): { invokeRemoteAgent(deviceId: string, channel: string, args: unknown[], options: { beforeDispatch(): void }): Promise<Reply> } | null;
  log: { info(message: string, meta?: Record<string, unknown>): void };
  now?(): number;
}

function subscriptionFamily(agentKind: AgentKind, providerId: string | null): NativeSubscriptionAuth | null {
  if (!providerId) return agentKind === 'codex' ? 'codex' : null;
  const native = Object.entries(NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS).find(([, id]) => id === providerId)?.[0];
  if (native) return native as NativeSubscriptionAuth;
  const provider = getActiveCatalog().providers.find(entry => entry.id === providerId);
  return provider?.auth.native
    ?? (provider?.subscriptionPool === 'anthropic' ? 'claude' : provider?.subscriptionPool === 'openai' ? 'codex' : null);
}

export function hostCodexUsageLimit(payload: CodexAccountUsagePayload | null, agentKind: string, modelId: string | null, now: number): AccountUsageLimit | null {
  if (!payload) return null;
  const buckets = payload.appServerBuckets;
  const snapshot = agentKind !== 'codex' && !payload.nativeAccountPool ? payload.webSnapshot ?? null
    : buckets && Object.keys(buckets).length > 0
      ? matchCodexBucketForModel(buckets, payload.nativeAccountPool ? modelId?.replace(/^chatgpt\//, '') : modelId, now) : payload;
  const windows = [snapshot?.primary, snapshot?.secondary]
    .flatMap(window => window && typeof window.usedPercent === 'number' ? [{ usedPercent: window.usedPercent, resetsAtSec: window.resetsAt }] : []);
  return windows.length ? accountUsageLimitFromWindows(windows, now) : null;
}

const claudeLimit = (snapshot: ClaudeSubscriptionUsageSnapshot | null, modelId: string | null, now: number) => claudeAccountUsageLimit(snapshot, modelId, now);

const xaiLimit = (snapshot: XaiSubscriptionUsageSnapshot | null, now: number) => snapshot && isXaiWeeklyUsageCurrent(snapshot, now)
  ? accountUsageLimitFromWindows([{ usedPercent: snapshot.creditUsagePercent as number, resetsAtSec: snapshot.resetsAt }], now) : null;

export function createHostUsageReset(sources: HostUsageResetSources) {
  const now = () => sources.now?.() ?? Date.now();
  const invokeRemote = (deviceId: string, channel: string, args: unknown[]): Promise<Reply> => {
    const scope = activeOwnerScopeKey();
    const link = sources.deviceLink();
    if (!link) return Promise.reject(new Error('Device link is unavailable'));
    return link.invokeRemoteAgent(deviceId, channel, args, {
      beforeDispatch() { if (scope !== activeOwnerScopeKey()) throw new Error('Account changed'); },
    });
  };
  return async (sessionId: string, signals: InterruptedTurnErrorSignals): Promise<number | null> => {
    if (signals.providerGroupUsageLimit) return signals.providerGroupUsageLimit.resetAtMs;
    const row = await getSessionRowSnapshot(sessionId);
    if (row?.agentKind === 'acp') return readStructuredUsageResetAt(signals);
    if (!row?.agentKind) return null;
    const reset = await resolveSessionUsageReset({
      sessionId,
      agentKind: dbToMakerAgentKind(row.agentKind) as AgentKind,
      providerId: readPoolExecutionRoute(sessionId)?.connectionId ?? getSessionProvider(sessionId) ?? row.providerId ?? null,
      modelId: row.model ?? null,
      agentDeviceId: row.agentDeviceId ?? null,
      remoteHostId: row.remoteHostId ?? null,
      sdkSessionId: row.sdkSessionId ?? null,
    }, signals, {
      now,
      scopeKey: activeOwnerScopeKey,
      localFamilyOf: subscriptionFamily,
      readRemoteProviders: deviceId => readDeviceProviderViews(invokeRemote, deviceId),
      async readLocalLimit({ agentKind, providerId, modelId, sdkSessionId }, family) {
        if (family !== 'xai') {
          const own = await sources.taskUsage?.(family === 'claude' ? 'anthropic' : 'openai', { sessionId, nativeSessionId: sdkSessionId });
          if (own === null) return null;
          if (own) return family === 'claude' ? claudeLimit(own.claudeUsage ?? null, modelId, now())
            : hostCodexUsageLimit(own.codexUsage ? { ...own.codexUsage, nativeAccountPool: true } as unknown as CodexAccountUsagePayload : null, agentKind, modelId, now());
        }
        const usage = sources.usage();
        if (!usage) return null;
        const id = providerId ?? undefined;
        if (family === 'claude') return claudeLimit(await usage.readClaudeSubscription(id, { fresh: true }), modelId, now());
        if (family === 'codex') return hostCodexUsageLimit(await usage.readAccount('codex', id) as CodexAccountUsagePayload | null, agentKind, modelId, now());
        return family === 'xai' ? xaiLimit(await usage.readXaiSubscription(id, { fresh: true }), now()) : null;
      },
      async readRemoteLimit({ agentDeviceId, agentKind, providerId, modelId, sdkSessionId }, family) {
        if (isProviderShareAgentDeviceId(agentDeviceId)) return null;
        const scope = sdkSessionId ? { subscriptionSessionId: sdkSessionId } : DEFAULT_ACCOUNT_USAGE_SCOPE;
        const [channel, args] = family === 'codex' ? ['maker:usage:account', ['codex', providerId, scope]] as const
          : family === 'claude' ? ['maker:usage:claude-subscription', [providerId, true, scope]] as const
            : ['maker:usage:xai-subscription', [providerId, true]] as const;
        const reply = await invokeRemote(agentDeviceId, channel, [...args]);
        if (!reply.ok || !reply.result || typeof reply.result !== 'object') return null;
        const { providerId: answered } = reply.result as { providerId?: unknown };
        if (answered !== undefined ? answered !== providerId : providerId !== NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS[family]) return null;
        if (family === 'claude') return claudeLimit(reply.result as ClaudeSubscriptionUsageSnapshot, modelId, now());
        if (family === 'codex') return hostCodexUsageLimit(reply.result as CodexAccountUsagePayload, agentKind, modelId, now());
        return xaiLimit(reply.result as XaiSubscriptionUsageSnapshot, now());
      },
      unavailable: () => sources.log.info('usage reset lookup unavailable; keeping the time given by the error', { sessionId }),
    });
    return reset !== null && typeof reset === 'object' ? reset.resetAt : reset;
  };
}
