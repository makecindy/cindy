import type { DeviceLinkStatus } from '@cindy/device-link';

import { i18n } from '@/i18n';

export interface MobileSettingsOverviewInput {
  authBaseUrl: string;
  authRegion: 'cn' | 'global' | 'dev';
  deviceId: string | null;
  deviceName: string;
  lastSyncedAt?: number | null;
  platform: string;
  relayStatus: DeviceLinkStatus;
  userEmail?: string | null;
  userId?: string | null;
  userName?: string | null;
}

export interface MobileSettingsRow {
  copyValue?: string;
  id: string;
  label: string;
  value: string;
}

export interface MobileSettingsSection {
  footer?: string;
  id: 'about' | 'debug';
  rows: MobileSettingsRow[];
  title: string;
}

export interface MobileSettingsHeader {
  deviceName: string;
  email?: string;
  name: string;
  relayDetail: string;
  relayLabel: string;
  relayTone: 'ready' | 'busy' | 'off';
}

export interface MobileSettingsOverview {
  header: MobileSettingsHeader;
  sections: MobileSettingsSection[];
}

export function buildMobileSettingsOverview(input: MobileSettingsOverviewInput): MobileSettingsOverview {
  const relayLabel = relayStatusLabel(input.relayStatus);
  const relayDetail = relayStatusHint(input.relayStatus, input.lastSyncedAt ?? null);
  const name = input.userName?.trim() || input.userEmail?.trim() || i18n.t('settings.header.notSignedIn');
  const deviceName = input.deviceName.trim() || i18n.t('settings.header.thisPhone');
  const email = input.userEmail?.trim();
  return {
    header: {
      deviceName,
      email: email && email !== name ? email : undefined,
      name,
      relayDetail,
      relayLabel,
      relayTone: relayStatusTone(input.relayStatus),
    },
    sections: [
      {
        footer: i18n.t('settings.about.deviceNameDetail'),
        id: 'about',
        title: i18n.t('settings.about.sectionTitle'),
        rows: compactRows([
          {
            id: 'about.deviceName',
            label: i18n.t('settings.about.deviceName'),
            value: deviceName,
          },
          {
            id: 'about.platform',
            label: i18n.t('settings.about.platform'),
            value: platformLabel(input.platform),
          },
        ]),
      },
      {
        id: 'debug',
        title: i18n.t('settings.debug.sectionTitle'),
        rows: buildMobileDebugRows(input),
      },
    ],
  };
}

export type MobileDebugRowsInput = Pick<MobileSettingsOverviewInput, 'authBaseUrl' | 'authRegion' | 'deviceId' | 'userId'>;

export function buildMobileDebugRows(input: MobileDebugRowsInput): MobileSettingsRow[] {
  return compactRows([
    {
      id: 'debug.userId',
      label: i18n.t('settings.debug.userId'),
      value: input.userId?.trim() || i18n.t('settings.debug.notSynced'),
      copyValue: input.userId?.trim() || undefined,
    },
    {
      id: 'debug.deviceId',
      label: i18n.t('settings.debug.deviceId'),
      value: input.deviceId?.trim() || i18n.t('settings.debug.initializing'),
      copyValue: input.deviceId?.trim() || undefined,
    },
    {
      id: 'debug.authBaseUrl',
      label: i18n.t('settings.debug.authServer'),
      value: input.authBaseUrl,
      copyValue: input.authBaseUrl,
    },
    {
      id: 'debug.authRegion',
      label: i18n.t('settings.debug.authRegion'),
      value: input.authRegion === 'global' ? 'Global' : 'CN',
    },
  ]);
}

export function relayStatusTone(status: DeviceLinkStatus): 'ready' | 'busy' | 'off' {
  if (status === 'online') return 'ready';
  if (status === 'connecting') return 'busy';
  return 'off';
}

function relayStatusLabel(status: DeviceLinkStatus): string {
  if (status === 'online') return i18n.t('settings.relay.online');
  if (status === 'connecting') return i18n.t('settings.relay.connecting');
  return i18n.t('settings.relay.stopped');
}

function relayStatusHint(status: DeviceLinkStatus, lastSyncedAt: number | null): string {
  if (status === 'online') {
    return lastSyncedAt
      ? i18n.t('settings.relay.lastSynced', { time: formatClock(lastSyncedAt) })
      : i18n.t('settings.relay.canSync');
  }
  if (status === 'connecting') return i18n.t('settings.relay.reconnectHint');
  return i18n.t('settings.relay.resumeHint');
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  return [
    date.getHours().toString().padStart(2, '0'),
    date.getMinutes().toString().padStart(2, '0'),
    date.getSeconds().toString().padStart(2, '0'),
  ].join(':');
}

function compactRows(rows: MobileSettingsRow[]): MobileSettingsRow[] {
  return rows.filter((row) => row.value.length > 0);
}

function platformLabel(platform: string): string {
  if (platform === 'ios') return 'iOS';
  if (platform === 'android') return 'Android';
  if (platform === 'web') return 'Web';
  return platform || 'Unknown';
}
