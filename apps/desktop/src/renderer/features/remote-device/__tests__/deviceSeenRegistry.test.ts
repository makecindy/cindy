import { describe, expect, it } from 'vitest';
import { sharedTaskGuestPeer } from '@cindy/device-link';

import {
  markDevicesSeen,
  reconcileSeenDevices,
  removeSeenDevice,
  type SeenDeviceAccountState,
} from '../deviceSeenRegistry';

function makeDevice(
  deviceId: string,
  name: string,
  overrides: Partial<DeviceLinkDeviceView> = {},
): DeviceLinkDeviceView {
  return {
    deviceId,
    name,
    platform: 'darwin',
    appVersion: '0.1.155',
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: true,
    controlEnabled: true,
    isSelf: false,
    ...overrides,
  };
}

describe('deviceSeenRegistry (once-per-new-device ledger)', () => {
  it('silently seeds existing devices on the first authoritative read without prompting', () => {
    const initial: SeenDeviceAccountState = { initialized: false, seenIds: [] };
    const devices = [
      makeDevice('self', 'This Mac', { isSelf: true }),
      makeDevice('mac-1', 'MacBook 16'),
      makeDevice('host-1', 'US Host', { online: false }),
    ];

    const stale = reconcileSeenDevices(initial, {
      devices,
      authoritative: false,
      controlledBy: [],
    });
    expect(stale.stateChanged).toBe(false);
    expect(stale.newArrivals).toEqual([]);

    const seeded = reconcileSeenDevices(initial, {
      devices,
      authoritative: true,
      controlledBy: [],
    });
    expect(seeded.stateChanged).toBe(true);
    expect(seeded.nextState.initialized).toBe(true);
    expect(seeded.nextState.seenIds).toEqual(['mac-1', 'host-1']);
    expect(seeded.newArrivals).toEqual([]);
  });

  it('surfaces an unseen online or controlling device once, then stays silent after acknowledgement', () => {
    const baseline: SeenDeviceAccountState = {
      initialized: true,
      seenIds: ['mac-1'],
    };
    const devices = [
      makeDevice('self', 'This Mac', { isSelf: true }),
      makeDevice('mac-1', 'MacBook 16'),
      makeDevice('mba-new', 'MacBook Air (M4)'),
      makeDevice('offline-new', 'Offline iPad', { online: false, platform: 'ios' }),
    ];

    const first = reconcileSeenDevices(baseline, {
      devices,
      authoritative: true,
      controlledBy: [{ deviceId: 'mba-new', name: 'MacBook Air (M4)' }],
    });
    expect(first.newArrivals).toEqual([
      {
        deviceId: 'mba-new',
        name: 'MacBook Air (M4)',
        platform: 'darwin',
        controlling: true,
      },
    ]);

    const acked = markDevicesSeen(baseline, ['mba-new']);
    const afterAck = reconcileSeenDevices(acked, {
      devices,
      authoritative: true,
      controlledBy: [{ deviceId: 'mba-new', name: 'MacBook Air (M4)' }],
    });
    expect(afterAck.newArrivals).toEqual([]);

    const forgotten = removeSeenDevice(acked, 'mba-new');
    const rejoined = reconcileSeenDevices(forgotten, {
      devices,
      authoritative: true,
      controlledBy: [],
    });
    expect(rejoined.newArrivals.map((d) => d.deviceId)).toEqual(['mba-new']);
  });

  it('ignores scoped cross-account shared-task peers in controlledBy so guests never trigger new-device notices', () => {
    const baseline: SeenDeviceAccountState = {
      initialized: true,
      seenIds: ['mac-1'],
    };
    const scopedGuest = sharedTaskGuestPeer('task-1', 'member-1', 'device-1');
    const result = reconcileSeenDevices(baseline, {
      devices: [makeDevice('mac-1', 'MacBook 16')],
      authoritative: true,
      controlledBy: [{ deviceId: scopedGuest, name: 'Colleague Mac' }],
    });
    expect(result.newArrivals).toEqual([]);

    const seeded = reconcileSeenDevices(
      { initialized: false, seenIds: [] },
      {
        devices: [makeDevice('mac-1', 'MacBook 16')],
        authoritative: true,
        controlledBy: [{ deviceId: scopedGuest, name: 'Colleague Mac' }],
      },
    );
    expect(seeded.nextState.seenIds).toEqual(['mac-1']);
  });
});
