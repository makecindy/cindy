import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import {
  isXaiWeeklyUsageCurrent,
} from '@cindy/maker-shared/subscription-usage';
import {
  NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS,
  type NativeSubscriptionAuth,
} from '@cindy/model-providers';
import {
  accountUsageLimitFromWindows as fromWindows,
  claudeAccountUsageLimit,
  type AccountUsageLimit,
  type UsageWindow,
} from '../../shared/accountUsageLimit.js';
export { claudeAccountUsageLimit, type AccountUsageLimit } from '../../shared/accountUsageLimit.js';
import type { ClaudeSubscriptionUsageSnapshot } from '../../shared/claudeSubscriptionUsage.js';
import type { XaiSubscriptionUsageSnapshot } from '../../shared/xaiSubscriptionUsage.js';
import type { ProviderGroupCodexUsageSnapshot } from '../provider-group/usage.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import {
  readClaudeSubscriptionUsageSnapshot,
  readCodexAccountUsageSnapshot,
  readXaiSubscriptionUsageSnapshot,
  type CodexAccountUsagePayload,
  type RateLimitSnapshot,
} from '../usageBroadcaster.js';
import { readSubscriptionAccountUsage } from './subscriptionAccountUsage.js';
import { DEFAULT_ACCOUNT_USAGE_SCOPE } from '../../shared/subscriptionAccounts.js';

function codexWindows(snapshot: RateLimitSnapshot | null | undefined): UsageWindow[] {
  if (!snapshot) return [];
  return [snapshot.primary, snapshot.secondary]
    .filter((w): w is NonNullable<typeof w> => !!w && typeof w.usedPercent === 'number')
    .map((w) => ({ usedPercent: w.usedPercent, resetsAtSec: w.resetsAt }));
}

export function codexAccountUsageLimit(
  payload: CodexAccountUsagePayload | null,
  session: { agentKind: string; modelId?: string | null },
  nowMs = Date.now(),
): AccountUsageLimit | null {
  if (!payload) return null;
  let snapshot: RateLimitSnapshot | null;
  if (session.agentKind === 'codex' || payload.nativeAccountPool) {
    const buckets = payload.appServerBuckets;
    snapshot =
      buckets && Object.keys(buckets).length > 0
        ? matchCodexBucketForModel(buckets, payload.nativeAccountPool ? session.modelId?.replace(/^chatgpt\//, '') : session.modelId, nowMs)
        : payload;
  } else {
    snapshot = payload.webSnapshot ?? null;
  }
  const windows = codexWindows(snapshot);
  if (!snapshot || windows.length === 0) return null;
  return fromWindows(windows, nowMs);
}

export function xaiAccountUsageLimit(
  snapshot: XaiSubscriptionUsageSnapshot | null,
  nowMs = Date.now(),
): AccountUsageLimit | null {
  if (!snapshot || !isXaiWeeklyUsageCurrent(snapshot, nowMs)) return null;
  return fromWindows(
    [{ usedPercent: snapshot.creditUsagePercent as number, resetsAtSec: snapshot.resetsAt }],
    nowMs,
  );
}

export function subscriptionFamilyOf(
  agentKind: string,
  providerId: string | null | undefined,
): NativeSubscriptionAuth | null {
  if (!providerId) return agentKind === 'codex' ? 'codex' : null;
  for (const [family, id] of Object.entries(NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS)) {
    if (id === providerId) return family as NativeSubscriptionAuth;
  }
  const provider = getActiveCatalog().providers.find((p) => p.id === providerId);
  if (provider?.auth.native) return provider.auth.native;
  if (provider?.subscriptionPool === 'anthropic') return 'claude';
  if (provider?.subscriptionPool === 'openai') return 'codex';
  return null;
}

export function subscriptionPoolAccountUsageLimit(
  family: 'claude' | 'codex',
  usage: {
    claudeUsage?: ClaudeSubscriptionUsageSnapshot | null;
    codexUsage?: ProviderGroupCodexUsageSnapshot | null;
  } | null,
  session: { agentKind: string; modelId?: string | null },
  nowMs = Date.now(),
): AccountUsageLimit | null {
  if (!usage) return null;
  if (family === 'claude') return claudeAccountUsageLimit(usage.claudeUsage ?? null, session.modelId, nowMs);
  if (!usage.codexUsage) return null;
  return codexAccountUsageLimit(
    { ...usage.codexUsage, nativeAccountPool: true } as unknown as CodexAccountUsagePayload,
    session,
    nowMs,
  );
}

export function sessionUsesOtherMachineAccount(
  row: { remoteHostId?: string | null; agentDeviceId?: string | null } | null | undefined,
): boolean {
  return Boolean(row?.remoteHostId || row?.agentDeviceId);
}

export async function readAccountUsageLimit(
  agentKind: string,
  providerId: string | null | undefined,
  modelId?: string | null,
): Promise<AccountUsageLimit | null | undefined> {
  const family = subscriptionFamilyOf(agentKind, providerId);
  switch (family) {
    case 'codex':
      return codexAccountUsageLimit(await readCodexAccountUsageSnapshot(providerId ?? undefined), {
        agentKind,
        modelId,
      });
    case 'claude':
      return providerId === 'anthropic' || !providerId
        ? claudeAccountUsageLimit(await readClaudeSubscriptionUsageSnapshot(), modelId)
        : null;
    case 'xai':
      return xaiAccountUsageLimit(
        !providerId || providerId === 'xai'
          ? await readXaiSubscriptionUsageSnapshot()
          : ((await readSubscriptionAccountUsage(
              providerId,
            )) as XaiSubscriptionUsageSnapshot | null),
      );
    default:
      return undefined;
  }
}

export async function readRemoteAccountUsageLimit(
  route: { deviceId: string; providerId: string; family: NativeSubscriptionAuth; agentKind: string; modelId?: string | null; sdkSessionId?: string | null },
  invoke: (deviceId: string, channel: string, args: unknown[]) => Promise<{ ok: boolean; result?: unknown }>,
): Promise<AccountUsageLimit | null> {
  const channel = route.family === 'claude' ? 'maker:usage:claude-subscription'
    : route.family === 'codex' ? 'maker:usage:account' : 'maker:usage:xai-subscription';
  const scope = route.sdkSessionId ? { subscriptionSessionId: route.sdkSessionId } : DEFAULT_ACCOUNT_USAGE_SCOPE;
  const args = route.family === 'codex' ? ['codex', route.providerId, scope]
    : route.family === 'claude' ? [route.providerId, true, scope] : [route.providerId, true];
  const reply = await invoke(route.deviceId, channel, args);
  if (!reply.ok || !reply.result || typeof reply.result !== 'object') return null;
  const data = reply.result as { providerId?: unknown };
  const defaultId = NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS[route.family];
  if (data.providerId !== undefined ? data.providerId !== route.providerId : route.providerId !== defaultId) return null;
  if (route.family === 'claude') return claudeAccountUsageLimit(data as import('../../shared/claudeSubscriptionUsage.js').ClaudeSubscriptionUsageSnapshot, route.modelId);
  if (route.family === 'codex') return codexAccountUsageLimit(data as CodexAccountUsagePayload, route);
  return xaiAccountUsageLimit(data as XaiSubscriptionUsageSnapshot);
}

export async function readRemotePoolUsageLimit(
  route: { deviceId: string; providerId: string; family: NativeSubscriptionAuth; agentKind: string; modelId?: string | null },
  invoke: (deviceId: string, channel: string, args: unknown[]) => Promise<{ ok: boolean; result?: unknown }>,
): Promise<AccountUsageLimit | null> {
  if (route.family !== 'claude' && route.family !== 'codex') return null;
  const channel = route.family === 'claude' ? 'maker:usage:claude-subscription' : 'maker:usage:account';
  const args = route.family === 'codex' ? ['codex', route.providerId] : [route.providerId, true];
  const reply = await invoke(route.deviceId, channel, args);
  if (!reply.ok || !reply.result || typeof reply.result !== 'object') return null;
  const data = reply.result as {
    providerId?: unknown;
    appServerBuckets?: unknown;
    nativeAccountPool?: unknown;
    webSnapshot?: unknown;
  };
  const defaultId = NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS[route.family];
  if (data.providerId !== undefined ? data.providerId !== route.providerId : route.providerId !== defaultId) return null;
  if (route.family === 'claude') {
    return claudeAccountUsageLimit(data as import('../../shared/claudeSubscriptionUsage.js').ClaudeSubscriptionUsageSnapshot, route.modelId);
  }
  const codexPayload = data.appServerBuckets && (
    data.nativeAccountPool === true
    || (route.providerId === defaultId && data.providerId === defaultId && data.webSnapshot == null)
  )
    ? ({ ...data, nativeAccountPool: true } as unknown as CodexAccountUsagePayload)
    : (data as CodexAccountUsagePayload);
  return codexAccountUsageLimit(codexPayload, route);
}
