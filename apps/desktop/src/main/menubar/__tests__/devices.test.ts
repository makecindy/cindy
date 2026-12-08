import { afterEach, describe, expect, it } from 'vitest';

import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc';
import {
  acceptMenubarDeviceIconPrefs,
  menubarDeviceIconPrefs,
  resetMenubarDeviceIconPrefsForTests,
} from '../deviceIcons';
import { buildMenubarDevices, type MenubarDeviceInput } from '../devices';
import { MENUBAR_CINDY_LOGO } from '../logos';

const OWNER = { dataOwnerId: 'user-1', generation: 3 };
const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAw${'A'.repeat(44)}`;

function device(deviceId: string, extra: Partial<DeviceLinkDeviceView> = {}): DeviceLinkDeviceView {
  return {
    deviceId,
    name: deviceId,
    platform: 'darwin',
    appVersion: null,
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: true,
    controlEnabled: true,
    isSelf: false,
    ...extra,
  };
}

function build(directory: DeviceLinkDeviceView[], extra: Partial<MenubarDeviceInput> = {}) {
  return buildMenubarDevices({
    directory,
    controllers: [],
    selfName: 'This Mac',
    selfPlatform: 'darwin',
    selfDeviceId: 'studio',
    iconPrefs: menubarDeviceIconPrefs(OWNER),
    privacy: false,
    t: (key) => key,
    ...extra,
  });
}

function push(icons: Record<string, string>, cloudIds: string[] = [], stamp = OWNER) {
  return acceptMenubarDeviceIconPrefs(
    { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.generation, icons, cloudIds },
    OWNER,
  );
}

afterEach(() => resetMenubarDeviceIconPrefsForTests());

describe('menu bar device icons', () => {
  it('draws the same automatic icon the app shows, each document sent once', () => {
    const { devices, deviceIcons } = build([
      device('studio', { isSelf: true, selfName: 'Dash 的 Mac Studio' }),
      device('mini-a', { deviceInfo: { modelLabel: 'Mac mini (M4, 2024)' } }),
      device('mini-b', { deviceInfo: { modelLabel: 'Mac mini (M2, 2023)' } }),
      device('phone', { platform: 'ios', name: 'iPhone' }),
      device('cloud-device-0123456789abcdef01234567', { platform: 'linux' }),
      device('box', { platform: 'linux', deviceInfo: { osVersion: 'Ubuntu 24.04 LTS' } }),
      device('old', { platform: null }),
    ]);
    const iconOf = Object.fromEntries(devices.map((row) => [row.id, row.icon]));
    expect(iconOf).toEqual({
      studio: 'preset:mac-studio',
      'mini-a': 'preset:mac-mini',
      'mini-b': 'preset:mac-mini',
      phone: 'platform:apple',
      'cloud-device-0123456789abcdef01234567': 'preset:cindy',
      box: 'preset:ubuntu',
      old: undefined,
    });
    expect(Object.keys(deviceIcons).sort()).toEqual(
      ['platform:apple', 'preset:cindy', 'preset:mac-mini', 'preset:mac-studio', 'preset:ubuntu'],
    );
    expect(deviceIcons['preset:cindy']).toBe(MENUBAR_CINDY_LOGO);
    expect(deviceIcons['preset:mac-studio']).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*>.*<\/svg>$/);
    expect(deviceIcons['preset:mac-studio']).not.toContain('currentColor');
  });

  it('follows the user\'s own icon, hiding an uploaded picture under Hide personal information', () => {
    expect(push({ studio: 'rocket', mini: PNG, controller: 'home' }, ['managed-host'])).toBe(true);
    const directory = [
      device('studio', { deviceInfo: { modelLabel: 'Mac Studio' } }),
      device('mini', { deviceInfo: { modelLabel: 'Mac mini' } }),
      device('managed-host', { platform: 'linux', app: 'cindy-host' }),
    ];
    const controllers = [{ deviceId: 'controller', name: 'Laptop' }];

    const shown = build(directory, { controllers });
    expect(Object.fromEntries(shown.devices.map((row) => [row.id, row.icon]))).toMatchObject({
      studio: 'preset:rocket',
      mini: 'image:mini',
      'managed-host': 'preset:cindy',
      controller: 'preset:home',
    });
    expect(shown.deviceIcons['image:mini']).toBe(PNG);

    const unlisted = build([], { controllers });
    expect(unlisted.devices.find((row) => row.isSelf)).toMatchObject({ id: 'self', icon: 'preset:rocket' });

    const hidden = build(directory, { controllers, privacy: true });
    expect(hidden.devices.find((row) => row.id === 'mini')?.icon).toBe('preset:mac-mini');
    expect(hidden.devices.find((row) => row.id === 'studio')?.icon).toBe('preset:rocket');
    expect(Object.values(hidden.deviceIcons)).not.toContain(PNG);
  });

  it('keeps choices only for the account that pushed them and rejects malformed pushes', () => {
    expect(() => push({ studio: 'not-a-preset' })).toThrow();
    expect(() => push({ studio: 'data:image/png;base64,AAAA' })).toThrow();
    expect(() => push({}, [''])).toThrow();
    expect(() => acceptMenubarDeviceIconPrefs({ icons: {}, cloudIds: [] }, OWNER)).toThrow();

    expect(push({ studio: 'rocket' }, [], { dataOwnerId: 'user-0', generation: 3 })).toBe(false);
    expect(push({ studio: 'rocket' }, [], { dataOwnerId: 'user-1', generation: 2 })).toBe(false);
    expect(menubarDeviceIconPrefs(OWNER)).toBeNull();

    expect(push({ studio: 'rocket' })).toBe(true);
    expect(push({ studio: 'rocket' })).toBe(false);
    expect(menubarDeviceIconPrefs({ ...OWNER, generation: 4 })).toBeNull();
  });
});
