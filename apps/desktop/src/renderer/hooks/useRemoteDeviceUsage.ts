import { useEffect, useMemo } from 'react';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
import { localDeviceControl } from '@/features/device-link/localDeviceControl';
import { extractIpcError } from '@/utils/ipcError';
import { useDeviceLinkReconnectEpoch } from '../features/device-link/useDeviceLinkReconnectEpoch';
import { CLAUDE_QUOTA_STATE_READ, isClaudeQuotaClear } from '../../shared/claudeQuotaState';

import {
  matchCodexBucketForModel,
  splitCodexAccountUsagePayload,
  type CodexQuotaSource,
  type RateLimitSnapshot,
} from '@/hooks/useAccountUsage';
import type { ClaudeAccountUsageSnapshot } from '@/hooks/useClaudeAccountUsage';

import { createRemoteDeviceUsageMirror } from './remoteDeviceUsageMirror';
import { DEFAULT_ACCOUNT_USAGE_SCOPE } from '../../shared/subscriptionAccounts';

import type { XaiRateLimitSnapshot } from '../../shared/xaiRateLimit';
import type { XaiSubscriptionUsageSnapshot } from '../../shared/xaiSubscriptionUsage';

export type RemoteCodexAccountUsagePayload = RateLimitSnapshot & {
  refreshFailed?: boolean;
  webSnapshot?: RateLimitSnapshot | null;
  appServerBuckets?: Record<string, RateLimitSnapshot> | null;
};

const nativeQuotaReads = new Map<string, { promise: Promise<unknown>; stop: () => void }>();
function readRemoteCodexNativeQuota(deviceId: string, providerId = 'openai', scheduling?: { background?: boolean }): Promise<unknown> {
  const owner = getDataOwnerGeneration();
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, deviceId, localDeviceControl().epoch(deviceId), providerId, scheduling?.background === true]);
  const pending = nativeQuotaReads.get(key);
  if (pending) return pending.promise;
  const api = window.electronAPI.deviceLink;
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const response = new Promise<unknown>((done, fail) => { resolve = done; reject = fail; });
  const entry = { promise: response.finally(() => {
    entry.stop();
    if (nativeQuotaReads.get(key) === entry) nativeQuotaReads.delete(key);
  }), stop: () => {} };
  nativeQuotaReads.set(key, entry);
  entry.stop = api.onRemotePush((push, ownerStamp) => {
    if (push.deviceId !== deviceId || !isDataOwnerGenerationCurrent(owner)
      || !isDeviceLinkRemotePushCurrent(push, ownerStamp)) return;
    const cleared = providerId === 'openai' && push.channel === 'usage:codex-account-changed' && push.payload === null
      || push.channel === 'usage:codex-provider-account-changed' && push.payload !== null
        && typeof push.payload === 'object' && 'providerId' in push.payload && push.payload.providerId === providerId
        && 'snapshot' in push.payload && push.payload.snapshot === null;
    if (cleared && nativeQuotaReads.get(key) === entry) nativeQuotaReads.delete(key);
  });
  try {
    void api.invoke(deviceId, 'maker:usage:codex-rate-limits', providerId === 'openai'
      ? [providerId, DEFAULT_ACCOUNT_USAGE_SCOPE] : [providerId],
    ...(scheduling ? [scheduling] : [])).then(resolve, reject);
  } catch (error) { reject(error); }
  return entry.promise;
}

const codexAccountMirror = createRemoteDeviceUsageMirror<RemoteCodexAccountUsagePayload>({
  invokeChannel: 'maker:usage:account',
  read: (deviceId, providerId = 'openai', scheduling) => {
    const args = providerId === 'openai'
      ? ['codex', providerId, DEFAULT_ACCOUNT_USAGE_SCOPE] : ['codex', providerId];
    return scheduling
      ? window.electronAPI.deviceLink.invoke(deviceId, 'maker:usage:account', args, scheduling)
      : window.electronAPI.deviceLink.invoke(deviceId, 'maker:usage:account', args);
  },
  pushChannel: 'usage:codex-account-changed',
  defaultProviderId: 'openai',
  providerPushChannel: 'usage:codex-provider-account-changed',
});
const codexNativeRateLimitsMirror = createRemoteDeviceUsageMirror<MobileCodexRateLimitsResult>({
  refreshOnReconnect: true,
  invokeChannel: 'maker:usage:codex-rate-limits',
  read: readRemoteCodexNativeQuota,
  pushChannel: 'usage:codex-account-changed',
  defaultProviderId: 'openai',
  providerPushChannel: 'usage:codex-provider-account-changed',
  clearOnReadFailure: true,
  decodeRead: (value) => {
    if (value === null) return null;
    if (
      !value ||
      typeof value !== 'object' ||
      !('account' in value) ||
      !('rateLimits' in value) ||
      !value.account ||
      typeof value.account !== 'object' ||
      !value.rateLimits ||
      typeof value.rateLimits !== 'object'
    )
      return undefined;
    return value as MobileCodexRateLimitsResult;
  },
  decodePush: (value) => (value === null ? null : undefined),
});

const codexRateLimitsMirror = createRemoteDeviceUsageMirror<RemoteCodexAccountUsagePayload>({
  invokeChannel: 'maker:usage:codex-rate-limits',
  pushChannel: 'usage:codex-account-changed',
  providerPushChannel: 'usage:codex-provider-account-changed',
  defaultProviderId: 'openai',
  refreshIntervalMs: 60_000,
  refreshOnReconnect: true,
  minimumRequestIntervalMs: 5_000,
  failureBackoffMs: 60_000,
  isStale: snapshot => snapshot.refreshFailed === true,
  decodePush: value => value === null ? null : undefined,
  async read(deviceId, providerId = 'openai', scheduling) {
    const owner = getDataOwnerGeneration();
    const control = localDeviceControl();
    const epoch = control.epoch(deviceId);
    const matchesProvider = (value: { providerId?: string }) =>
      value.providerId === providerId || (value.providerId === undefined && providerId === 'openai');
    try {
      const result = await readRemoteCodexNativeQuota(deviceId, providerId, scheduling) as MobileCodexRateLimitsResult | null;
      if (result && matchesProvider(result) && result.rateLimits && result.account) {
        const updatedAt = Date.now();
        const buckets = result.rateLimitsByLimitId ?? {
          [result.rateLimits.limitId ?? 'codex']: result.rateLimits,
        };
        return {
          ...(Object.keys(buckets).length ? result.rateLimits : {}),
          providerId,
          webSnapshot: null,
          planType: result.account.planType ?? result.rateLimits.planType,
          updatedAt,
          appServerBuckets: Object.fromEntries(Object.entries(buckets).map(([id, bucket]) => [id, {
            ...bucket, planType: result.account.planType ?? bucket.planType, updatedAt,
          }])),
        };
      }
    } catch (error) {
      if (extractIpcError(error)?.code === 'DEVICE_LINK_CONTROL_DISABLED') throw error;
    }
    if (!isDataOwnerGenerationCurrent(owner) || control.epoch(deviceId) !== epoch) return undefined;
    const fallback = await window.electronAPI.deviceLink.invoke(
      deviceId, 'maker:usage:account', providerId === 'openai'
        ? ['codex', providerId, DEFAULT_ACCOUNT_USAGE_SCOPE] : ['codex', providerId],
      ...(scheduling ? [scheduling] as const : []),
    ) as (RemoteCodexAccountUsagePayload & { providerId?: string }) | null;
    if (fallback === null) return null;
    if (!fallback || !matchesProvider(fallback)) throw new Error('Remote Codex quota unavailable');
    return { ...fallback, refreshFailed: true };
  },
});

const claudeAccountMirror = createRemoteDeviceUsageMirror<ClaudeAccountUsageSnapshot>({
  invokeChannel: 'maker:usage:account',
  invokeArgs: ['claude-code', CLAUDE_QUOTA_STATE_READ],
  decodeRead: (value) => {
    if (isClaudeQuotaClear(value)) return null;
    if (!value || typeof value !== 'object' || !('maxBudget' in value)) return undefined;
    return value as ClaudeAccountUsageSnapshot;
  },
  pushChannel: 'usage:claude-account-changed',
});
const xaiSubscriptionMirror = createRemoteDeviceUsageMirror<XaiSubscriptionUsageSnapshot>({
  invokeChannel: 'maker:usage:xai-subscription',
  pushChannel: 'usage:xai-subscription-changed',
  defaultProviderId: 'xai',
  providerPushChannel: 'usage:subscription-provider-account-changed',
});
const xaiRateLimitMirror = createRemoteDeviceUsageMirror<XaiRateLimitSnapshot>({
  invokeChannel: null,
  pushChannel: 'usage:xai-rate-limit-changed',
  defaultProviderId: 'xai',
  providerPushChannel: 'usage:xai-provider-rate-limit-changed',
});

export function useRemoteCodexAccountUsage(
  deviceId: string | null,
  providerId?: string,
  { live = false, web = false, groupLive = false, refreshEpoch, poll }: { live?: boolean; web?: boolean; groupLive?: boolean; refreshEpoch?: number; poll?: boolean } = {},
): RemoteCodexAccountUsagePayload | null {
  const target = live && isProviderShareAgentDeviceId(deviceId) ? null : deviceId;
  const snapshot = codexAccountMirror.useMirror(live && !web ? null : target, providerId, { live: groupLive, refreshEpoch });
  const realtime = codexRateLimitsMirror.useMirror(live ? target : null, providerId, { poll });
  return useMemo(() => {
    if (!live) return snapshot;
    if (!web) return realtime;
    if (!realtime && !snapshot?.webSnapshot) return null;
    return { ...realtime, webSnapshot: snapshot?.webSnapshot };
  }, [live, web, realtime, snapshot]);
}

export function requestRemoteCodexAccountRefresh(
  deviceId: string,
  providerId?: string,
  queueIfPending = false,
  scheduling?: { background?: boolean },
): void {
  codexAccountMirror.request(deviceId, providerId, queueIfPending, scheduling);
}

export function useRemoteCodexRefreshState(deviceId: string | null, providerId?: string) {
  return codexRateLimitsMirror.useReadState(isProviderShareAgentDeviceId(deviceId) ? null : deviceId, providerId);
}

export function requestRemoteCodexLiveRefresh(deviceId: string, providerId?: string): void {
  if (!isProviderShareAgentDeviceId(deviceId)) codexRateLimitsMirror.request(deviceId, providerId, false, undefined, true);
}

export function useRemoteCodexRateLimits(
  deviceId: string | null,
  providerId?: string,
): MobileCodexRateLimitsResult | null {
  return codexNativeRateLimitsMirror.useMirror(deviceId, providerId);
}

export const requestRemoteCodexRateLimitsRefresh = codexNativeRateLimitsMirror.request;

export function useRemoteClaudeAccountUsage(
  deviceId: string | null,
): ClaudeAccountUsageSnapshot | null {
  const epoch = useDeviceLinkReconnectEpoch(deviceId ?? undefined);
  const usage = claudeAccountMirror.useMirror(deviceId);
  useEffect(() => {
    if (deviceId && epoch > 0) claudeAccountMirror.request(deviceId, undefined, true);
  }, [deviceId, epoch]);
  return usage;
}

export function useRemoteXaiSubscriptionUsage(
  deviceId: string | null,
  providerId?: string,
  options: { live?: boolean; refreshEpoch?: number } = {},
): XaiSubscriptionUsageSnapshot | null {
  return xaiSubscriptionMirror.useMirror(deviceId, providerId, options);
}

export function requestRemoteXaiSubscriptionRefresh(
  deviceId: string,
  providerId?: string,
  queueIfPending = false,
  scheduling?: { background?: boolean },
): void {
  xaiSubscriptionMirror.request(deviceId, providerId, queueIfPending, scheduling);
}

export function useRemoteXaiRateLimit(
  deviceId: string | null,
  providerId?: string,
): XaiRateLimitSnapshot | null {
  return xaiRateLimitMirror.useMirror(deviceId, providerId);
}

export function selectRemoteCodexAccountUsage(
  payload: RemoteCodexAccountUsagePayload | null,
  quotaSource: CodexQuotaSource,
  modelId?: string | null,
): RateLimitSnapshot | null {
  if (!payload) return null;
  const parts = splitCodexAccountUsagePayload(payload);
  if (quotaSource === 'openai-web') return parts.web ?? null;
  const buckets = parts.appServerBuckets;
  if (buckets && Object.keys(buckets).length > 0) {
    return matchCodexBucketForModel(buckets, modelId);
  }
  return parts.appServer ?? null;
}

export function resetRemoteDeviceUsageMirrorsForTest(): void {
  for (const entry of nativeQuotaReads.values()) entry.stop();
  nativeQuotaReads.clear();
  codexAccountMirror.resetForTest();
  codexRateLimitsMirror.resetForTest();
  codexNativeRateLimitsMirror.resetForTest();
  claudeAccountMirror.resetForTest();
  xaiSubscriptionMirror.resetForTest();
  xaiRateLimitMirror.resetForTest();
}
