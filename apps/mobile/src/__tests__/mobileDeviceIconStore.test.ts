import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => new Map<string, string>());

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      storage.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      storage.delete(key);
    }),
  },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { invalidateMobileAuthOwnerForSwitch, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  __resetMobileDeviceIconStoreForTests,
  forgetMobileDeviceCustomIcon,
  getMobileDeviceCustomIcon,
  getMobileDeviceIconMetadata,
  hydrateMobileDeviceIcons,
  recordMobileDeviceIconMetadata,
  resolveMobileDeviceSfSymbol,
  setMobileDeviceCustomIcon,
} from '@/device-link/mobileDeviceIconStore';
import type { DeviceView } from '@cindy/device-link';

const VALID_48X48_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwAAAA';

type ReportedDevice = Parameters<typeof recordMobileDeviceIconMetadata>[0][number];

const FULL_DEVICE: ReportedDevice = {
  deviceId: 'dev-1',
  name: 'Studio A',
  platform: 'darwin',
  app: 'desktop',
  deviceInfo: { modelLabel: 'Mac Studio (M2 Ultra)', osVersion: 'macOS 15.4' },
};
const NAME_ONLY = { deviceId: 'dev-1', name: 'Box B' } as ReportedDevice;

function holdWrite(method: 'setItem' | 'removeItem'): () => void {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  if (method === 'setItem') {
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
      await gate;
      storage.set(key, value);
    });
  } else {
    vi.mocked(AsyncStorage.removeItem).mockImplementationOnce(async (key) => {
      await gate;
      storage.delete(key);
    });
  }
  return release;
}

async function reloadIcons(accountId: string): Promise<void> {
  __resetMobileDeviceIconStoreForTests();
  setMobileAuthOwner(accountId, 'global');
  await hydrateMobileDeviceIcons();
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('mobileDeviceIconStore', () => {
  beforeEach(() => {
    storage.clear();
    vi.clearAllMocks();
    __resetMobileDeviceIconStoreForTests();
    setMobileAuthOwner('user-a', 'global');
  });

  it('persists custom preset and valid image data URLs per account without leaking across accounts', async () => {
    await setMobileDeviceCustomIcon('dev-1', 'mac-studio');
    await setMobileDeviceCustomIcon('dev-2', VALID_48X48_PNG);
    expect(getMobileDeviceCustomIcon('dev-1')).toBe('mac-studio');
    expect(getMobileDeviceCustomIcon('dev-2')).toBe(VALID_48X48_PNG);

    setMobileAuthOwner('user-b', 'global');
    await hydrateMobileDeviceIcons();
    expect(getMobileDeviceCustomIcon('dev-1')).toBeNull();
    expect(getMobileDeviceCustomIcon('dev-2')).toBeNull();

    __resetMobileDeviceIconStoreForTests();
    setMobileAuthOwner('user-a', 'global');
    await hydrateMobileDeviceIcons();
    expect(getMobileDeviceCustomIcon('dev-1')).toBe('mac-studio');
    expect(getMobileDeviceCustomIcon('dev-2')).toBe(VALID_48X48_PNG);
  });

  it('keeps other stored icons when saving while the first load is pending', async () => {
    const account = 'loading';
    const key = `cindy.mobile.deviceIcons.v1:${account}`;
    let finishRead!: (raw: string) => void;
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(
      () => new Promise<string>((resolve) => { finishRead = resolve; }),
    );
    const reading = hydrateMobileDeviceIcons(account);
    const saving = setMobileDeviceCustomIcon('new', 'rocket', account);
    finishRead(JSON.stringify({ previous: 'nas' }));
    await Promise.all([reading, saving]);
    expect(JSON.parse(storage.get(key)!)).toEqual({ previous: 'nas', new: 'rocket' });
  });

  it('keeps the stored map intact after a read failure and saves after recovery', async () => {
    const account = 'failed-read';
    const key = `cindy.mobile.deviceIcons.v1:${account}`;
    const stored = JSON.stringify({ previous: 'nas' });
    storage.set(key, stored);
    vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('storage unavailable'));

    const applied = await setMobileDeviceCustomIcon('new', 'rocket', account);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    expect(storage.get(key)).toBe(stored);
    expect(applied).toBe(false);

    expect(await setMobileDeviceCustomIcon('new', 'rocket', account)).toBe(true);
    expect(JSON.parse(storage.get(key)!)).toEqual({ previous: 'nas', new: 'rocket' });
  });

  it('rejects invalid icon values and removes entries on reset or forget', async () => {
    await setMobileDeviceCustomIcon('dev-1', 'rocket');
    await setMobileDeviceCustomIcon('dev-1', 'data:image/svg+xml;base64,PHN2Zz4=' as never);
    expect(getMobileDeviceCustomIcon('dev-1')).toBe('rocket');

    await setMobileDeviceCustomIcon('dev-1', null);
    expect(getMobileDeviceCustomIcon('dev-1')).toBeNull();

    await setMobileDeviceCustomIcon('dev-2', 'nas');
    await forgetMobileDeviceCustomIcon('dev-2');
    expect(getMobileDeviceCustomIcon('dev-2')).toBeNull();
  });

  it('records device hardware metadata and resolves hardware, cloud, and custom SF Symbols', async () => {
    const devices: DeviceView[] = [
      {
        deviceId: 'mac-studio-1',
        name: 'Dash Studio',
        online: true,
        platform: 'darwin',
        appVersion: '1.0.0',
        lastSeenAt: null,
        busy: false,
        isSelf: false,
        remoteControlEnabled: true,
        deviceInfo: { modelLabel: 'Mac Studio (M2 Ultra)', osVersion: 'macOS 15.4' },
      },
      {
        deviceId: 'ubuntu-1',
        name: 'Build Box',
        online: true,
        platform: 'linux',
        appVersion: '1.0.0',
        lastSeenAt: null,
        busy: false,
        isSelf: false,
        remoteControlEnabled: true,
        deviceInfo: { modelLabel: 'x86_64', osVersion: 'Ubuntu 24.04 LTS' },
      },
      {
        deviceId: 'cloud-host-1',
        name: 'Cindy Cloud',
        online: true,
        platform: 'linux',
        appVersion: '1.0.0',
        lastSeenAt: null,
        busy: false,
        isSelf: false,
        remoteControlEnabled: true,
      },
    ];
    recordMobileDeviceIconMetadata(devices);

    expect(getMobileDeviceIconMetadata('mac-studio-1')).toMatchObject({
      platform: 'darwin',
      modelLabel: 'Mac Studio (M2 Ultra)',
      osVersion: 'macOS 15.4',
    });
    expect(resolveMobileDeviceSfSymbol({ deviceId: 'mac-studio-1' })).toBe('macstudio');
    expect(resolveMobileDeviceSfSymbol({ deviceId: 'ubuntu-1' })).toBe('terminal');
    expect(resolveMobileDeviceSfSymbol({ deviceId: 'cloud-host-1', isCloudHost: true })).toBe('cloud');
    expect(resolveMobileDeviceSfSymbol({ deviceId: 'harmony-phone-1', platform: 'harmonyos' })).toBe('iphone');

    await setMobileDeviceCustomIcon('mac-studio-1', 'rocket');
    expect(resolveMobileDeviceSfSymbol({ deviceId: 'mac-studio-1' })).toBe('paperplane');
  });

  it.each([
    ['a switch in progress', () => invalidateMobileAuthOwnerForSwitch()],
    ['a direct switch', () => setMobileAuthOwner('user-b', 'global')],
  ])('drops the previous account device details on %s', (_name, leave) => {
    setMobileAuthOwner('user-b', 'global');
    recordMobileDeviceIconMetadata([NAME_ONLY]);
    const cleanSymbol = resolveMobileDeviceSfSymbol({ deviceId: 'dev-1' });
    setMobileAuthOwner('user-a', 'global');
    recordMobileDeviceIconMetadata([FULL_DEVICE]);

    leave();
    expect(getMobileDeviceIconMetadata('dev-1')).toBeNull();
    setMobileAuthOwner('user-b', 'global');
    expect(getMobileDeviceIconMetadata('dev-1')).toBeNull();
    recordMobileDeviceIconMetadata([NAME_ONLY]);

    expect(getMobileDeviceIconMetadata('dev-1')).toEqual({
      deviceId: 'dev-1',
      name: 'Box B',
      platform: null,
      modelLabel: null,
      osVersion: null,
      app: null,
    });
    expect(resolveMobileDeviceSfSymbol({ deviceId: 'dev-1' })).toBe(cleanSymbol);
  });

  it('keeps known details across a partial update of the same account', () => {
    recordMobileDeviceIconMetadata([FULL_DEVICE]);
    recordMobileDeviceIconMetadata([{ ...NAME_ONLY, name: 'Studio renamed' }]);
    expect(getMobileDeviceIconMetadata('dev-1')).toMatchObject({
      name: 'Studio renamed',
      platform: 'darwin',
      modelLabel: 'Mac Studio (M2 Ultra)',
      osVersion: 'macOS 15.4',
      app: 'desktop',
    });
  });

  it('does not restore a deleted icon when the older save settles late', async () => {
    await hydrateMobileDeviceIcons();
    const release = holdWrite('setItem');
    const saving = setMobileDeviceCustomIcon('dev-1', 'rocket');
    const deleting = forgetMobileDeviceCustomIcon('dev-1');
    await flush();
    release();
    await Promise.all([saving, deleting]);

    expect(getMobileDeviceCustomIcon('dev-1')).toBeNull();
    await reloadIcons('user-a');
    expect(getMobileDeviceCustomIcon('dev-1')).toBeNull();
  });

  it('keeps only the remaining icon when two writes are released in reverse order', async () => {
    await setMobileDeviceCustomIcon('dev-2', 'nas');
    const releaseSave = holdWrite('setItem');
    const releaseDelete = holdWrite('setItem');
    const saving = setMobileDeviceCustomIcon('dev-1', 'rocket');
    const deleting = forgetMobileDeviceCustomIcon('dev-1');
    releaseDelete();
    await flush();
    releaseSave();
    await Promise.all([saving, deleting]);

    await reloadIcons('user-a');
    expect(getMobileDeviceCustomIcon('dev-1')).toBeNull();
    expect(getMobileDeviceCustomIcon('dev-2')).toBe('nas');
  });

  it('keeps a new icon when the removal of the last one settles late', async () => {
    setMobileAuthOwner('user-b', 'global');
    await setMobileDeviceCustomIcon('dev-1', 'server');
    setMobileAuthOwner('user-a', 'global');
    await setMobileDeviceCustomIcon('dev-1', 'rocket');

    const release = holdWrite('removeItem');
    const deleting = forgetMobileDeviceCustomIcon('dev-1');
    const saving = setMobileDeviceCustomIcon('dev-2', 'nas');
    await flush();
    release();
    await Promise.all([deleting, saving]);

    await reloadIcons('user-a');
    expect(getMobileDeviceCustomIcon('dev-1')).toBeNull();
    expect(getMobileDeviceCustomIcon('dev-2')).toBe('nas');
    await reloadIcons('user-b');
    expect(getMobileDeviceCustomIcon('dev-1')).toBe('server');
  });
});
