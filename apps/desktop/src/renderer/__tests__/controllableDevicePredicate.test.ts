import { describe, it, expect } from 'vitest';

import {
  isControllableDevice,
  toControllableDevices,
  sameControllableList,
  isSelectableDevice,
  toSelectableDevices,
  sameSelectableList,
} from '@/hooks/useControllableDevices';

function dev(over: Partial<DeviceLinkDeviceView>): DeviceLinkDeviceView {
  return {
    deviceId: 'd',
    name: 'Mac',
    platform: 'darwin',
    appVersion: '0.0.0-test',
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: true,
    controlEnabled: true,
    isSelf: false,
    ...over,
  };
}

describe('isControllableDevice', () => {
  it.each([undefined, 'cindy', 'cindy-friend', 'other-app'])('routes app=%s consistently in online and offline target lists', app => {
    const peer = dev({ app });
    const cindy = app === undefined || app === 'cindy';
    expect(isControllableDevice(peer)).toBe(cindy);
    expect(toControllableDevices([peer])).toHaveLength(cindy ? 1 : 0);
    expect(toSelectableDevices([{ ...peer, online: false }])).toHaveLength(cindy ? 1 : 0);
  });
  it('在线 + 已开被控 + 非本机 → 可控', () => {
    expect(isControllableDevice(dev({}))).toBe(true);
    expect(isControllableDevice(dev({ busy: true }))).toBe(true);
  });
  it('离线 / 未开被控 / 本机关闭控制 / 本机 / 手机 → 不可控', () => {
    expect(isControllableDevice(dev({ online: false }))).toBe(false);
    expect(isControllableDevice(dev({ remoteControlEnabled: false }))).toBe(false);
    expect(isControllableDevice(dev({ controlEnabled: false }))).toBe(false);
    expect(isControllableDevice(dev({ isSelf: true }))).toBe(false);
    expect(isControllableDevice(dev({ platform: 'ios' }))).toBe(false);
    expect(isControllableDevice(dev({ platform: 'android' }))).toBe(false);
  });
});

describe('toControllableDevices', () => {
  it('过滤可控目标 + 投影成 {deviceId,name,platform}(丢弃离线/未开被控/本机/手机)', () => {
    const out = toControllableDevices([
      dev({ deviceId: 'ok', name: 'OK', platform: 'darwin' }),
      dev({ deviceId: 'off', online: false }),
      dev({ deviceId: 'noctl', remoteControlEnabled: false }),
      dev({ deviceId: 'local-off', controlEnabled: false }),
      dev({ deviceId: 'self', isSelf: true }),
      dev({ deviceId: 'iphone', platform: 'ios' }),
      dev({ deviceId: 'android', platform: 'android' }),
    ]);
    expect(out).toEqual([{ deviceId: 'ok', name: 'OK', platform: 'darwin' }]);
  });
  it('空列表 → 空', () => {
    expect(toControllableDevices([])).toEqual([]);
  });
});

describe('isSelectableDevice(设备切换器,含离线)', () => {
  it('在线 + 已开被控 → 可选', () => {
    expect(isSelectableDevice(dev({}))).toBe(true);
    expect(isSelectableDevice(dev({ busy: true }))).toBe(true);
  });

  it('离线仍可选(列出后由 UI 置灰禁用)', () => {
    expect(isSelectableDevice(dev({ online: false }))).toBe(true);
  });

  it('离线时 remoteControlEnabled=false 不作数 —— 只有 online 的 false 才权威', () => {
    expect(isSelectableDevice(dev({ online: false, remoteControlEnabled: false }))).toBe(true);
    expect(isSelectableDevice(dev({ online: true, remoteControlEnabled: false }))).toBe(false);
  });

  it('本机关闭了对它的控制 / 是本机 → 任何时候都不可选', () => {
    expect(isSelectableDevice(dev({ controlEnabled: false }))).toBe(false);
    expect(isSelectableDevice(dev({ controlEnabled: false, online: false }))).toBe(false);
    expect(isSelectableDevice(dev({ isSelf: true }))).toBe(false);
    expect(isSelectableDevice(dev({ isSelf: true, online: false }))).toBe(false);
  });

  it('手机只能作为控制端,在线或离线都不进入设备选择', () => {
    expect(isSelectableDevice(dev({ platform: 'ios' }))).toBe(false);
    expect(isSelectableDevice(dev({ platform: 'android' }))).toBe(false);
    expect(
      isSelectableDevice(
        dev({ platform: 'ios', online: false, remoteControlEnabled: false }),
      ),
    ).toBe(false);
    expect(
      isSelectableDevice(
        dev({ platform: 'android', online: false, remoteControlEnabled: false }),
      ),
    ).toBe(false);
  });
});

describe('toSelectableDevices', () => {
  it('保留离线电脑并带上 online 标记,过滤本机、已关控制与手机', () => {
    const out = toSelectableDevices([
      dev({ deviceId: 'on', name: 'On', platform: 'darwin' }),
      dev({ deviceId: 'off', name: 'Off', online: false, remoteControlEnabled: false }),
      dev({ deviceId: 'noctl', online: true, remoteControlEnabled: false }),
      dev({ deviceId: 'local-off', controlEnabled: false }),
      dev({ deviceId: 'self', isSelf: true }),
      dev({ deviceId: 'iphone', platform: 'ios' }),
      dev({ deviceId: 'android', platform: 'android', online: false }),
    ]);
    expect(out).toEqual([
      { deviceId: 'on', name: 'On', platform: 'darwin', online: true },
      { deviceId: 'off', name: 'Off', platform: 'darwin', online: false },
    ]);
  });
});

describe('sameSelectableList(掉线/上线必须触发重渲染)', () => {
  const a = { deviceId: 'd1', name: 'Mac', platform: 'darwin', online: true };
  it('全等 → true', () => {
    expect(sameSelectableList([a], [{ ...a }])).toBe(true);
    expect(sameSelectableList([], [])).toBe(true);
  });
  it('online 翻转 → false(否则状态点不更新、离线行点不动却看着可点)', () => {
    expect(sameSelectableList([a], [{ ...a, online: false }])).toBe(false);
  });
});

describe('sameControllableList(presence churn 去抖)', () => {
  const a = { deviceId: 'd1', name: 'Mac', platform: 'darwin' };
  const b = { deviceId: 'd2', name: 'PC', platform: 'win32' };
  it('内容/顺序全等 → true(跳过 setState,保留旧引用)', () => {
    expect(sameControllableList([a, b], [{ ...a }, { ...b }])).toBe(true);
    expect(sameControllableList([], [])).toBe(true);
  });
  it('长度 / 字段 / 顺序任一不同 → false', () => {
    expect(sameControllableList([a], [a, b])).toBe(false);
    expect(sameControllableList([a], [{ ...a, name: 'Mac2' }])).toBe(false);
    expect(sameControllableList([a], [{ ...a, platform: 'linux' }])).toBe(false);
    expect(sameControllableList([a, b], [b, a])).toBe(false);
  });
});
