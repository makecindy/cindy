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
