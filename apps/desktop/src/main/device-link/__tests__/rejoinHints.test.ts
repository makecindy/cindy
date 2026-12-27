import { describe, expect, it } from 'vitest';
import { deviceRejoinHints } from '../rejoinHints';

const self = { deviceId: 'local-private', isSelf: true, name: 'Studio', platform: 'darwin', online: true };
const phone = { deviceId: 'peer-private', isSelf: false, name: 'Pocket', platform: 'ios', online: true };
const computer = { ...phone, deviceId: 'third-private', name: 'Office', platform: 'win32' };

describe('official directory rejoin guidance', () => {
  it('separates the current computer from other desktop and mobile devices', () => {
    const rows = [self, phone, computer, { ...phone, deviceId: 'another', platform: 'android', name: 'Tablet' }];
    expect(deviceRejoinHints(rows, rows)).toEqual({
      target: 'Studio', phones: ['Pocket', 'Tablet'], computers: ['Office'], uncertain: false,
    });
  });

  it('rejects duplicate identities, missing self and multiple self rows', () => {
    for (const rows of [[], [phone], [self, self], [self, { ...phone, isSelf: true }], [self, phone, phone]]) {
      expect(deviceRejoinHints(rows, rows)).toBeUndefined();
    }
  });

  it('excludes unavailable, unsupported and ambiguous peers even when marked online', () => {
    const rows = [self, phone, { ...computer, name: ' POCKET ', online: false },
      { ...computer, deviceId: 'cloud-device-' + 'a'.repeat(24), name: 'Hosted' },
      { ...phone, deviceId: 'other', name: 'Guest', app: 'cindy-friend' },
      { ...phone, deviceId: 'unknown', name: 'Desk', platform: 'harmonyos' }];
    expect(deviceRejoinHints(rows, rows)).toEqual({ target: 'Studio', phones: [], computers: [], uncertain: true });
    expect(deviceRejoinHints([self, { ...phone, online: false }], [self, phone])?.phones).toEqual([]);
    expect(deviceRejoinHints([self], [self])?.uncertain).toBe(false);
  });

  it.each(['', 'unknown', 'local-private', 'local-pr', 'peer-private', 'ＰＯＣＫＥＴ', 'bad\u202ename'])(
    'does not suggest an unverified target %s', name => {
      const rows = [{ ...self, name }, phone];
      expect(deviceRejoinHints(rows, rows)?.target).toBeUndefined();
    },
  );

  it('does not substitute a cached name, host name or projected presence', () => {
    expect(deviceRejoinHints([{ ...self, name: 'unknown' }], [self])?.target).toBeUndefined();
    expect(deviceRejoinHints([self, phone], [self, { ...phone, online: false }])?.phones).toEqual([]);
  });
});
