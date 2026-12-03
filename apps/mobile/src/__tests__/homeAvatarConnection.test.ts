import { describe, expect, it } from 'vitest';
import { toDeviceListItems } from '@cindy/maker-shared/device-list';
import { resetPresenceAvailabilityForConnection } from '@/device-link/presenceRecovery';
import { resolveHomeAvatarConnection } from '@/session/homeAvatarConnection';

const desktop = {
  deviceId: 'mac', name: 'Mac', platform: 'darwin', online: true,
  remoteControlEnabled: true, isSelf: false, busy: false, lastSeenAt: null,
};

describe('home avatar computer connection', () => {
  it('keeps an old openable roster amber across reconnect until a current host confirms', () => {
    const computers = toDeviceListItems([desktop, { ...desktop, deviceId: 'second', busy: true }]);
    const presence = new Map([['mac', true]]);
    const current = () => resolveHomeAvatarConnection(false, 'online', 'unstable', computers,
      id => presence.get(id) ?? null);
    expect(current()).toBe('connected');
    resetPresenceAvailabilityForConnection(presence, new Set());
    expect(current()).toBe('waiting');
    presence.set('mac', false);
    presence.set('second', true);
    expect(current()).toBe('connected');
  });

  it('requires an executable computer even with a positive presence verdict', () => {
    const computers = toDeviceListItems([
      { ...desktop, isSelf: true }, { ...desktop, platform: 'ios' },
      { ...desktop, deviceId: 'disabled', remoteControlEnabled: false }, desktop,
    ], 0, new Set(['mac']));
    expect(resolveHomeAvatarConnection(false, 'online', undefined, computers, () => true)).toBe('waiting');
  });

  it('accepts a retained live data path during relay recovery and honors an explicit refusal', () => {
    const computers = toDeviceListItems([desktop]);
    const retained = () => ({ status: 'online' as const, usingRetainedDirect: true });
    expect(resolveHomeAvatarConnection(false, 'connecting', undefined, computers, () => null, retained)).toBe('connected');
    expect(resolveHomeAvatarConnection(false, 'connecting', undefined, computers, () => false, retained)).toBe('connecting');
    expect(resolveHomeAvatarConnection(true, 'online', undefined, computers, () => true, retained)).toBe('offline');
  });

  it.each([
    ['connecting', undefined, 'connecting'],
    ['connecting', 'device-removed', 'offline'],
    ['stopped', undefined, 'offline'],
  ] as const)('projects transport %s / %s as %s', (status, issue, expected) => {
    expect(resolveHomeAvatarConnection(false, status, issue, [], () => null)).toBe(expected);
  });
});
