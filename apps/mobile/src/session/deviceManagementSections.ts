import type { DeviceListItem, DeviceListDeviceLike } from '@cindy/maker-shared/device-list';

export const DEVICE_MANAGEMENT_OFFLINE_PREVIEW_COUNT = 3;

export interface DeviceManagementSections<TDevice extends DeviceListDeviceLike> {
  online: DeviceListItem<TDevice>[];
  offline: DeviceListItem<TDevice>[];
}

function lastSeenMs(iso: string | null): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

export function buildDeviceManagementSections<TDevice extends DeviceListDeviceLike>(
  rows: readonly DeviceListItem<TDevice>[],
): DeviceManagementSections<TDevice> {
  const online: DeviceListItem<TDevice>[] = [];
  const offline: DeviceListItem<TDevice>[] = [];
  for (const row of rows) {
    if (!row.device.online) offline.push(row);
    else online.push(row);
  }
  offline.sort((a, b) =>
    lastSeenMs(b.device.lastSeenAt) - lastSeenMs(a.device.lastSeenAt)
    || a.device.name.localeCompare(b.device.name)
    || a.device.deviceId.localeCompare(b.device.deviceId));
  return { online, offline };
}

export function visibleOfflineDeviceRows<T>(offline: readonly T[], expanded: boolean): readonly T[] {
  return expanded ? offline : offline.slice(0, DEVICE_MANAGEMENT_OFFLINE_PREVIEW_COUNT);
}

export function deviceManagementStatusText(row: Pick<DeviceListItem, 'state' | 'statusDetail' | 'statusLabel'>): string {
  return row.state === 'offline' ? row.statusDetail : `${row.statusLabel} · ${row.statusDetail}`;
}

export function deviceManagementDotToken(row: Pick<DeviceListItem, 'canOpen' | 'state'>, isLiveBusy: boolean) {
  if (row.canOpen) return isLiveBusy ? 'statusAccent' : 'statusReady';
  if (row.state === 'offline' || row.state === 'access_revoked') return 'statusUnavailable';
  return 'borderStrong';
}
