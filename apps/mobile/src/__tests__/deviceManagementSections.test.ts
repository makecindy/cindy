import { describe, expect, it } from 'vitest';
import type { DeviceAccessState, DeviceListDeviceLike, DeviceListItem } from '@cindy/maker-shared/device-list';
import { buildDeviceManagementSections, deviceManagementStatusText, withSlowConnectionStatus } from '@/session/deviceManagementSections';

function row(id: string, online: boolean, state: DeviceAccessState, lastSeenAt: string | null = null): DeviceListItem {
  const device: DeviceListDeviceLike = {
    busy: false, deviceId: id, isSelf: false, lastSeenAt, name: `Mac ${id}`, online, platform: 'darwin', remoteControlEnabled: true,
  };
  return { canOpen: state === 'ready', device, state, statusDetail: '', statusLabel: '' };
}

describe('buildDeviceManagementSections', () => {
  it('groups by the device being online, not by the access state label', () => {
    const sections = buildDeviceManagementSections([
      row('ready', true, 'ready'),
      row('revoked-online', true, 'access_revoked'),
      row('revoked-offline', false, 'access_revoked'),
      row('offline', false, 'offline'),
    ]);
    expect(sections.online.map((r) => r.device.deviceId)).toEqual(['ready', 'revoked-online']);
    expect(sections.offline.map((r) => r.device.deviceId).sort()).toEqual(['offline', 'revoked-offline']);
  });

  it('puts the most recently seen offline device first', () => {
    const sections = buildDeviceManagementSections([
      row('old', false, 'offline', '2026-09-01T00:00:00Z'),
      row('never', false, 'offline', null),
      row('new', false, 'offline', '2026-09-28T00:00:00Z'),
    ]);
    expect(sections.offline.map((r) => r.device.deviceId)).toEqual(['new', 'old', 'never']);
  });
});

describe('withSlowConnectionStatus', () => {
  it('replaces only an unconfirmed offline label, never an access or online state', () => {
    const rows = withSlowConnectionStatus([
      { ...row('slow', false, 'offline'), statusLabel: 'Offline', statusDetail: 'Yesterday' },
      { ...row('off', false, 'offline'), statusLabel: 'Offline', statusDetail: 'Yesterday' },
      { ...row('revoked', false, 'access_revoked'), statusLabel: 'Revoked', statusDetail: 'Restore access' },
      { ...row('ready', true, 'ready'), statusLabel: 'Ready', statusDetail: 'Allowed' },
    ], new Set(['slow', 'revoked', 'ready']), 'Slow connection');
    expect(rows.map(deviceManagementStatusText)).toEqual([
      'Slow connection', 'Yesterday', 'Revoked · Restore access', 'Ready · Allowed',
    ]);
  });
});
