import { describe, expect, it } from 'vitest';

import { toDeviceProjectOptions } from '@/hooks/useDeviceLinkProjects';
import { resolveDeviceLabel } from '@/components/new-chat/DeviceSwitcherPill';
import { sortDevicesByOnlineAndRecency } from '@/features/device-link/deviceSort';
import { getProjectPickerDisplayName } from '@/hooks/useProjectPickerOptions';

describe('device-link project picker options', () => {
  it('key 带 deviceId:同一路径在不同设备上不撞 key', () => {
    const a = toDeviceProjectOptions('dev-a', 'Studio Mac', [{ path: '/work/app', name: 'app' }]);
    const b = toDeviceProjectOptions('dev-b', 'Build PC', [{ path: '/work/app', name: 'app' }]);

    expect(a[0].key).toBe('device-link:dev-a:/work/app');
    expect(b[0].key).toBe('device-link:dev-b:/work/app');
    expect(a[0].key).not.toBe(b[0].key);
  });

  it('exists === false 透传成 missing(行置灰 + 「目录不存在」提示)', () => {
    const [opt] = toDeviceProjectOptions('dev-a', 'Studio Mac', [
      { path: '/work/gone', name: 'gone', exists: false },
    ]);
    expect(opt).toMatchObject({
      path: '/work/gone',
      name: 'gone',
      description: '/work/gone',
      missing: true,
      remoteDevice: { deviceId: 'dev-a', deviceName: 'Studio Mac' },
    });
  });

  it('exists 缺省(老被控端不报存在性)时不标 missing —— 不能把未知当成不存在', () => {
    const [opt] = toDeviceProjectOptions('dev-a', 'Studio Mac', [
      { path: '/work/app', name: 'app' },
    ]);
    expect(opt.missing).toBe(false);
  });

  it('设备名缺失时回落到 deviceId,remoteDevice 始终可用', () => {
    const [opt] = toDeviceProjectOptions('dev-a', null, [{ path: '/work/app', name: 'app' }]);
    expect(opt.remoteDevice).toEqual({ deviceId: 'dev-a', deviceName: 'dev-a' });
  });

  it('空列表 → 空选项(空态由 picker 渲染「浏览文件夹」入口,不在这里造假行)', () => {
    expect(toDeviceProjectOptions('dev-a', 'Studio Mac', [])).toEqual([]);
  });

  it('显示名按所属设备消歧:同路径不同设备解析出各自的名字', () => {
    const options = [
      ...toDeviceProjectOptions('dev-a', 'Studio Mac', [{ path: '/work/app', name: 'studio/app' }]),
      ...toDeviceProjectOptions('dev-b', 'Build PC', [{ path: '/work/app', name: 'build/app' }]),
    ];

    expect(getProjectPickerDisplayName('/work/app', options, 'dev-b')).toBe('build/app');
    expect(getProjectPickerDisplayName('/work/app', options, 'dev-a')).toBe('studio/app');
  });

  describe('resolveDeviceLabel', () => {
    const devices = [
      { deviceId: 'dev-a', name: 'Studio Mac', platform: 'darwin', online: true },
      { deviceId: 'dev-b', name: 'Mac mini', platform: 'darwin', online: false },
    ];

    it('本机(value=null)→ 本机文案', () => {
      expect(resolveDeviceLabel(devices, null, '本机')).toBe('本机');
    });

    it('命中列表 → 该设备名(在线与离线都一样取名字)', () => {
      expect(resolveDeviceLabel(devices, 'dev-a', '本机')).toBe('Studio Mac');
      expect(resolveDeviceLabel(devices, 'dev-b', '本机')).toBe('Mac mini');
    });

    it('设备已从列表消失 → 显示 deviceId,不得回落成本机文案', () => {
      expect(resolveDeviceLabel(devices, 'dev-gone', '本机')).toBe('dev-gone');
      expect(resolveDeviceLabel([], 'dev-gone', '本机')).toBe('dev-gone');
    });
  });

  describe('sortDevicesByOnlineAndRecency', () => {
    it('在线优先于离线,同组内按最近使用倒序,无记录时按名称升序(再按 deviceId 兜底)', () => {
      const input = [
        { deviceId: 'dev-1', name: 'cindy-dash-us-desktop-99be44', online: false },
        { deviceId: 'dev-2', name: 'dashflow', online: false },
        { deviceId: 'dev-3', name: 'Dash Macbook Pro', online: false },
        { deviceId: 'dev-4', name: 'Studio', online: true },
        { deviceId: 'dev-5', name: 'Mac mini', online: true },
        { deviceId: 'dev-6', name: 'Alpha', online: true },
        { deviceId: 'dev-7', name: 'Alpha', online: true },
      ];
      const snapshot = input.map((d) => ({ ...d }));

      const sorted = sortDevicesByOnlineAndRecency(input, {
        'dev-3': 5000,
        'dev-5': 3000,
        'dev-4': 1000,
        'dev-2': Number.NaN,
        'dev-1': -10,
      });

      expect(sorted.map((d) => d.deviceId)).toEqual([
        'dev-5',
        'dev-4',
        'dev-6',
        'dev-7',
        'dev-3',
        'dev-1',
        'dev-2',
      ]);
      expect(input).toEqual(snapshot);
    });

    it('未传使用记录时仍保证在线在前、名称升序', () => {
      const sorted = sortDevicesByOnlineAndRecency([
        { deviceId: 'a', name: 'cindy-offline', online: false },
        { deviceId: 'z', name: 'Mac mini', online: true },
        { deviceId: 'b', name: 'Alpha Online', online: true },
      ]);
      expect(sorted.map((d) => d.deviceId)).toEqual(['b', 'z', 'a']);
    });
  });
});
