import type { CurrentlyRunningInfo } from 'expo-updates';

import { i18n } from '@/i18n';

export const OTA_VERIFY_MARKER = 'ota-check-20260707-2';

export interface MobileUpdateInfoRow {
  id: string;
  label: string;
  value: string;
}

type MobileUpdateInfoInput = Pick<
  CurrentlyRunningInfo,
  'updateId' | 'channel' | 'createdAt' | 'isEmbeddedLaunch' | 'runtimeVersion'
> & Partial<Pick<CurrentlyRunningInfo, 'isEmergencyLaunch' | 'emergencyLaunchReason'>>;

export function currentMobileOtaVersion(
  currentlyRunning: Pick<CurrentlyRunningInfo, 'updateId' | 'isEmbeddedLaunch'>
    & Partial<Pick<CurrentlyRunningInfo, 'isEmergencyLaunch'>>,
): string {
  if (currentlyRunning.isEmbeddedLaunch) return i18n.t('settings.updateInfo.embedded');
  const shortId = currentlyRunning.updateId?.trim().slice(0, 8);
  if (shortId) return shortId;
  if (currentlyRunning.isEmergencyLaunch) return i18n.t('settings.updateInfo.embeddedFallback');
  return i18n.t('settings.updateInfo.unknown');
}

export function buildMobileUpdateInfoRows(currentlyRunning: MobileUpdateInfoInput): MobileUpdateInfoRow[] {
  const updateId = currentlyRunning.updateId;
  const createdAt = currentlyRunning.createdAt;
  const emergencyReason = currentlyRunning.emergencyLaunchReason?.trim();
  return [
    {
      id: 'source',
      label: i18n.t('settings.updateInfo.source'),
      value: currentlyRunning.isEmbeddedLaunch
        ? i18n.t('settings.updateInfo.sourceEmbedded')
        : currentlyRunning.isEmergencyLaunch
          ? i18n.t('settings.updateInfo.sourceEmergencyFallback')
          : i18n.t('settings.updateInfo.sourceOta'),
    },
    { id: 'updateId', label: i18n.t('settings.updateInfo.updateId'), value: updateId ? updateId.slice(0, 8) : '—' },
    { id: 'updatedAt', label: i18n.t('settings.updateInfo.updatedAt'), value: createdAt ? formatMobileUpdateTime(createdAt) : '—' },
    { id: 'channel', label: i18n.t('settings.updateInfo.channel'), value: currentlyRunning.channel?.trim() || '—' },
    { id: 'runtimeVersion', label: i18n.t('settings.updateInfo.runtime'), value: currentlyRunning.runtimeVersion?.trim() || '—' },
    { id: 'otaMarker', label: i18n.t('settings.updateInfo.otaMarker'), value: OTA_VERIFY_MARKER },
    ...(currentlyRunning.isEmergencyLaunch
      ? [{
        id: 'emergencyLaunch',
        label: i18n.t('settings.updateInfo.emergencyLaunch'),
        value: emergencyReason || i18n.t('settings.updateInfo.emergencyLaunchYes'),
      }]
      : []),
  ];
}

function formatMobileUpdateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
