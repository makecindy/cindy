import { formatQuotaResetAt, formatQuotaResetCountdown } from '@/components/status/usageCardModel';
import type { useTranslation } from 'react-i18next';

import {
  providerGroupPhysicalDeviceKey,
  type ProviderGroupMember,
  type ProviderGroupMemberStatus,
  type ProviderGroupPhysicalMember,
} from '../../../shared/providerGroup';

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
