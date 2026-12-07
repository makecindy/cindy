/**
 * 测试价值
 * - 生产入口与可观察结果：mobileDeviceIconStore（set/get/hydrate/forget/recordMetadata/resolveMobileDeviceSfSymbol）；验证账号隔离持久化、非法图片拦截与硬件形态 SF Symbol 映射。
 * - Bug／规则依据：手机端一期本地设备图标自定义 + 自动硬件/云主机识别（Phase 1 Plan A）。
 * - 现有覆盖缺口：新增移动端账号级图标存储尚无行为单测。
 * - 最小失败输入：切账号后旧账号的自定义图标不得串到新账号；非法 data URI 不得落盘。
 * - tier：unit（内存 AsyncStorage fake，无真实 I/O）。
 */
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
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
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

    // Switch to another account: account A's icons must not leak.
    setMobileAuthOwner('user-b', 'global');
    await hydrateMobileDeviceIcons();
    expect(getMobileDeviceCustomIcon('dev-1')).toBeNull();
    expect(getMobileDeviceCustomIcon('dev-2')).toBeNull();

    // Switch back after clearing in-memory cache: AsyncStorage restores account A's icons.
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

  // A failed initial read cannot authorize a write. A later save can retry the read.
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
    // Invalid preset / SVG XSS data URL must be ignored rather than corrupting stored icons.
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

    await setMobileDeviceCustomIcon('mac-studio-1', 'rocket');
    expect(resolveMobileDeviceSfSymbol({ deviceId: 'mac-studio-1' })).toBe('paperplane');
  });
});
