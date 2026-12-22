import { describe, expect, it } from 'vitest';
import { deviceInstanceSuffixes, isDevelopmentDevice } from '../deviceInstanceIdentity';

describe('device instance display', () => {
  it('uses unique versions and extends colliding ID suffixes for duplicate versions', () => {
    const devices = [
      { deviceId: 'release-a123456', name: ' Workstation ', appVersion: 'v0.1.190' },
      { deviceId: 'release-b123456', name: 'workstation', appVersion: '0.1.190' },
      { deviceId: 'dev-workstation-987654', name: 'Workstation', appVersion: '0.0.0' },
      { deviceId: 'legacy-555555', name: 'Workstation' },
      { deviceId: 'other', name: 'Laptop', appVersion: '0.1.190' },
    ];
    expect(deviceInstanceSuffixes(devices)).toEqual(new Map([
      ['release-a123456', '…a123456'],
      ['release-b123456', '…b123456'],
      ['dev-workstation-987654', 'v0.0.0'],
      ['legacy-555555', '…555555'],
    ]));
  });

  it('keeps an eight-character tail when it distinguishes the devices', () => {
    const devices = ['a1234567', 'b1234567'].map((tail) => ({ deviceId: `office-${tail}`, name: 'Office' }));
    expect(deviceInstanceSuffixes(devices)).toEqual(new Map([
      ['office-a1234567', '…a1234567'],
      ['office-b1234567', '…b1234567'],
    ]));
  });

  it('keeps long matching tails compact and distinct across collisions and list reordering', () => {
    const devices = ['alpha', 'beta', 'gamma', 'omega'].map((profile, index) => ({
      deviceId: `dev-${profile}-${(index < 2 ? '12' : '34').repeat(20)}`,
      name: 'Studio',
      appVersion: '0.0.0',
    }));
    const release = { deviceId: 'stable', name: 'Studio', appVersion: '1.0.0' };
    const expected = new Map(devices.map(({ deviceId }, index) => [deviceId, `(${index + 1})`]));
    expected.set(release.deviceId, 'v1.0.0');
    expect(deviceInstanceSuffixes([release, ...devices])).toEqual(expected);
    expect(deviceInstanceSuffixes([...devices].reverse().concat(release))).toEqual(expected);
  });

  it.each([
    ['dev-workstation', null, 'win32', true],
    ['workstation', 'v0.0.0', 'win32', true],
    ['workstation', '1.2.3-dev.4', 'linux', true],
    ['workstation', '1.2.3-beta.4', 'linux', false],
    ['workstation', '0.0.0', 'android', false],
    ['workstation', null, 'darwin', false],
  ] as const)('classifies %s at %s on %s from existing device metadata', (deviceId, appVersion, platform, expected) => {
    expect(isDevelopmentDevice({ deviceId, name: 'Workstation', appVersion, platform })).toBe(expected);
  });
});
