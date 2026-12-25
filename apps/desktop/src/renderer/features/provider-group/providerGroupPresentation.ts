import { useState, useSyncExternalStore } from 'react';
import type { ProviderView } from '@cindy/model-providers';
import type { useTranslation } from 'react-i18next';

import { formatQuotaResetAt, formatQuotaResetCountdown } from '@/components/status/usageCardModel';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import { useProviders } from '@/hooks/useProviders';

import {
  providerGroupPhysicalDeviceKey,
  type ProviderGroupConfig,
  type ProviderGroupMember,
  type ProviderGroupMemberStatus,
  type ProviderGroupPhysicalMember,
} from '../../../shared/providerGroup';
import { groupMemberQuotaTarget, type GroupMemberQuotaTarget } from './GroupMemberQuota';

export const PROVIDER_GROUP_DEFAULT_EXPAND_MAX_ACCOUNTS = 4;

type QuotaProviderTarget = Exclude<GroupMemberQuotaTarget, { kind: 'share' }>;
type AccountCatalogEntry = Pick<ProviderView, 'subscriptionPoolAlias' | 'subscriptionAccountKeys'
  | 'subscriptionPool' | 'subscriptionAccountPool'>;

export function providerGroupAccountCount(
  targets: readonly GroupMemberQuotaTarget[],
  providerOf: (target: QuotaProviderTarget) => AccountCatalogEntry | undefined,
): number | null {
  const seen = new Set<string>();
  let count = 0;
  for (const target of targets) {
    if (target.kind === 'share') return null;
    const key = JSON.stringify([target.kind === 'device' ? target.deviceId : null, target.providerId]);
    if (seen.has(key)) continue;
    seen.add(key);
    const provider = providerOf(target);
    if (!provider) return null;
    if (provider.subscriptionPoolAlias === true) {
      count += 1;
    } else if (Array.isArray(provider.subscriptionAccountKeys) && provider.subscriptionAccountKeys.length > 0) {
      count += provider.subscriptionAccountKeys.length;
    } else if (provider.subscriptionPool || provider.subscriptionAccountPool) {
      return null;
    } else {
      count += 1;
    }
  }
  return count;
}

export function shouldExpandProviderGroupByDefault(count: number | null): boolean {
  return count !== null && count > 0 && count <= PROVIDER_GROUP_DEFAULT_EXPAND_MAX_ACCOUNTS;
}

export function useProviderGroupQuotaExpansion(
  config: ProviderGroupConfig | null,
  providerId: string,
  ownerDeviceId: string | null,
) {
  const selfDeviceId = useOptionalAuthDeviceId();
  const members = config?.members ?? [];
  const targets = members.map(member => groupMemberQuotaTarget(member, ownerDeviceId, selfDeviceId));
  if (config?.localAccountIds?.length) {
    const ids = members.some(member => member.kind === 'local')
      ? config.localAccountIds
      : [providerId, ...config.localAccountIds];
    for (const id of ids) {
      targets.push(groupMemberQuotaTarget({ kind: 'local', agentDeviceId: null, providerId: id }, ownerDeviceId, selfDeviceId));
    }
  }
  const remoteDeviceIds = [...new Set(targets.flatMap(target => target.kind === 'device' ? [target.deviceId] : []))].sort();
  const { providers: localProviders } = useProviders();
  const remoteProviders = useDevicesProviders(remoteDeviceIds, { retainDisplaySnapshot: true });
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const [initialExpansion, setInitialExpansion] = useState<boolean | null>(null);
  const [manualOpen, setManualOpen] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [previousOwner, setPreviousOwner] = useState(owner);
  if (previousOwner !== owner) {
    setPreviousOwner(owner);
    setInitialExpansion(null);
    setManualOpen(new Map());
  } else if (initialExpansion === null && targets.length > 0) {
    const count = providerGroupAccountCount(targets, (target) => {
      const providers = target.kind === 'local' ? localProviders : remoteProviders.get(target.deviceId)?.providers;
      return providers?.find(provider => provider.id === target.providerId);
    });
    if (count !== null) setInitialExpansion(shouldExpandProviderGroupByDefault(count));
  }

  return {
    isOpen: (key: string) => manualOpen.get(key) ?? initialExpansion ?? false,
    toggle: (key: string) => setManualOpen(previous => {
      const open = previous.get(key) ?? initialExpansion ?? false;
      return new Map(previous).set(key, !open);
    }),
  };
}

export interface ProviderGroupDeviceBucket<T> {
  key: string;
  items: T[];
}

export function groupProviderGroupItems<T extends ProviderGroupPhysicalMember>(
  items: readonly T[],
): ProviderGroupDeviceBucket<T>[] {
  const buckets = new Map<string, ProviderGroupDeviceBucket<T>>();
  for (const item of items) {
    const key = providerGroupPhysicalDeviceKey(item);
    const bucket = buckets.get(key);
    if (bucket) bucket.items.push(item);
    else buckets.set(key, { key, items: [item] });
  }
  return [...buckets.values()];
}

export function providerGroupAccountName(
  member: Pick<ProviderGroupMember, 'providerName'>,
  status: Pick<ProviderGroupMemberStatus, 'providerName'> | undefined,
): string | null {
  return status?.providerName || member.providerName || null;
}

type VersionStatus = Pick<ProviderGroupMemberStatus, 'appVersion' | 'guestSupport'>;

export function providerGroupDeviceVersion(
  statuses: readonly (VersionStatus | undefined)[],
): VersionStatus | undefined {
  const known = statuses.filter((status): status is VersionStatus => status != null);
  if (known.length === 0) return undefined;
  const appVersion = known.find((status) => status.appVersion)?.appVersion;
  const guestSupport = known.some((status) => status.guestSupport === 'needs-update')
    ? 'needs-update' as const
    : known[0].guestSupport;
  return { ...(appVersion ? { appVersion } : {}), ...(guestSupport ? { guestSupport } : {}) };
}

export function memberStatusText(
  t: ReturnType<typeof useTranslation>['t'],
  status: ProviderGroupMemberStatus | undefined,
  locale: string,
  nowMs: number = Date.now(),
): string {
  if (!status) return t('providerGroup.member.status.checking');
  switch (status.state) {
    case 'available':
      if (status.running > 0) return t('providerGroup.member.runningCount', { count: status.running });
      return status.quotaSnapshotStale
        ? t('providerGroup.member.status.quotaSnapshotStale')
        : t('providerGroup.member.status.idle');
    case 'full':
      return t('providerGroup.member.status.full');
    case 'paused':
      return t('providerGroup.member.status.paused');
    case 'cooling': {
      if (status.usageLimit) {
        const time = formatQuotaResetCountdown(
          status.usageLimit.resetAtMs === null ? null : status.usageLimit.resetAtMs / 1000,
          nowMs,
          t,
        );
        const reason = t('providerGroup.member.status.quotaExhausted');
        return time ? `${reason} · ${time}` : reason;
      }
      const time = status.coolingUntil ? formatQuotaResetAt(status.coolingUntil / 1000, nowMs, locale) : null;
      return time
        ? t('providerGroup.member.status.coolingUntil', { time })
        : t('providerGroup.member.status.cooling');
    }
    case 'offline':
      return t('providerGroup.member.status.offline');
    case 'unavailable':
    default:
      return t(`providerGroup.member.status.unavailable.${status.reason ?? 'disconnected'}`);
  }
}
