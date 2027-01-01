import { describe, expect, it } from 'vitest';
import { deviceShareGuestPeer, deviceShareHostPeer } from '../../../device-link/src/deviceSharePeer.js';
import { providerShareGuestPeer, providerShareHostPeer } from '../../../device-link/src/providerSharePeer.js';
import { sharedTaskGuestPeer, sharedTaskHostPeer } from '../../../device-link/src/sharedTaskPeer.js';
import {
  buildDeviceListPresentation,
  cloudComputerEntry,
  deviceAccessState,
  deviceDisplayName,
  isControllableDevice,
  platformLabel,
  toDeviceListItem,
  toDeviceListItems,
  type DeviceListDeviceLike,
  visibleDeviceListItems,
} from '../deviceList.js';

function device(patch: Partial<DeviceListDeviceLike> = {}): DeviceListDeviceLike {
  return {
    deviceId: 'dev-1',
    name: 'Mac',
    platform: 'darwin',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    online: true,
    busy: false,
    remoteControlEnabled: true,
    isSelf: false,
    ...patch,
  };
}

describe('shared device list presentation model', () => {
  it.each([undefined, 'cindy', 'cindy-friend', 'other-app'])('routes app=%s without offering other Apps as controllable computers', (app) => {
    const peer = device({ app });
    const cindy = app === undefined || app === 'cindy';
    expect(isControllableDevice(peer)).toBe(cindy);
    expect(toDeviceListItems([peer])).toHaveLength(cindy ? 1 : 0);
  });

  it('requires online, remoteControlEnabled and not self', () => {
    expect(isControllableDevice(device())).toBe(true);
    expect(isControllableDevice(device({ busy: true }))).toBe(true);
    expect(isControllableDevice(device({ online: false }))).toBe(false);
    expect(isControllableDevice(device({ remoteControlEnabled: false }))).toBe(false);
    expect(isControllableDevice(device({ isSelf: true }))).toBe(false);
    expect(isControllableDevice(device({ platform: 'ios' }))).toBe(false);
    expect(isControllableDevice(device({ platform: 'android' }))).toBe(false);
  });

  it.each([
    sharedTaskHostPeer('task', 'dev'), sharedTaskGuestPeer('task', 'member', 'dev'),
    deviceShareHostPeer('share', 'dev'), deviceShareGuestPeer('share', 'member', 'dev'),
    providerShareHostPeer('share', 'dev'), providerShareGuestPeer('share', 'member', 'dev'),
  ])('never opens scoped peer %# as a full Host', deviceId => {
    const peer = device({ deviceId });
    expect(isControllableDevice(peer)).toBe(false);
    expect(toDeviceListItem(peer).canOpen).toBe(false);
    expect(toDeviceListItems([peer, { ...peer, online: false }])).toEqual([]);
  });

  it('accepts a full-length Host ID but rejects blank or oversized IDs', () => {
    expect(isControllableDevice(device({ deviceId: 'a'.repeat(128) }))).toBe(true);
    for (const deviceId of ['', ' ', 'a'.repeat(129)]) {
      expect(isControllableDevice(device({ deviceId }))).toBe(false);
      expect(toDeviceListItems([device({ deviceId })])).toEqual([]);
    }
  });

  it('applies the same access checks to official cloud Hosts', () => {
    const deviceId = 'cloud-device-0123456789abcdef01234567';
    const cloud = device({ deviceId, busy: true });
    expect(isControllableDevice(cloud)).toBe(true);
    expect(toDeviceListItem(cloud, 0, new Set([deviceId]))).toMatchObject({ state: 'access_revoked', canOpen: false });
    expect(isControllableDevice({ ...cloud, online: false })).toBe(false);
  });

  it('does not repair invalid IDs into an existing Host in a mixed roster', () => {
    const valid = device({ deviceId: 'device/1' });
    const offline = device({ deviceId: 'desk:cn', online: false });
    const invalid = [' device/1', 'device/1 ', 'desk cn', 'de\0sk', 'de\u007fsk', 'de\u009fsk']
      .map(deviceId => device({ deviceId }));
    for (const peer of invalid) {
      expect(isControllableDevice(peer)).toBe(false);
      expect(toDeviceListItem(peer).canOpen).toBe(false);
    }
    const rows = toDeviceListItems([offline, ...invalid, valid]);
    expect(rows.map(row => [row.device.deviceId, row.canOpen])).toEqual([['device/1', true], ['desk:cn', false]]);
  });

  it('uses user-facing platform labels', () => {
    expect(platformLabel('darwin')).toBe('macOS');
    expect(platformLabel('win32')).toBe('Windows');
    expect(platformLabel('linux')).toBe('Linux');
    expect(platformLabel('ios')).toBe('iOS');
    expect(platformLabel('android')).toBe('Android');
    expect(platformLabel('harmonyos')).toBe('HarmonyOS');
    expect(platformLabel(null)).toBe('Unknown');
  });

  it('maps device access states without treating busy as unavailable', () => {
    expect(deviceAccessState(device())).toBe('ready');
    expect(deviceAccessState(device({ busy: true }))).toBe('busy');
    expect(deviceAccessState(device({ deviceId: 'revoked' }), new Set(['revoked']))).toBe('access_revoked');
    expect(deviceAccessState(device({ online: false }))).toBe('offline');
    expect(deviceAccessState(device({ online: false, remoteControlEnabled: false }))).toBe('offline');
    expect(deviceAccessState(device({ remoteControlEnabled: false }))).toBe('remote_disabled');
    expect(deviceAccessState(device({ isSelf: true }))).toBe('self');
  });

  it('keeps ready mobile clients closed while preserving desktop ready and busy projections', () => {
    expect(toDeviceListItem(device({ platform: 'ios' }))).toMatchObject({ state: 'ready', canOpen: false });
    expect(toDeviceListItem(device({ platform: 'android' }))).toMatchObject({ state: 'ready', canOpen: false });
    expect(toDeviceListItem(device({ platform: 'harmonyos' }))).toMatchObject({ state: 'ready', canOpen: false });
    expect(toDeviceListItem(device())).toMatchObject({ state: 'ready', canOpen: true });
    expect(toDeviceListItem(device({ busy: true }))).toMatchObject({ state: 'busy', canOpen: true });
  });

  it('omits the current mobile device and other mobile clients while keeping unavailable peers with actionable details', () => {
    const now = new Date('2026-01-01T00:10:00.000Z').getTime();
    const items = toDeviceListItems([
      device({ deviceId: 'self', isSelf: true }),
      device({ deviceId: 'phone', platform: 'ios' }),
      device({ deviceId: 'tablet', platform: 'android' }),
      device({ deviceId: 'harmony-phone', platform: 'harmonyos', remoteControlEnabled: false }),
      device({ deviceId: 'disabled', name: 'Charlie', remoteControlEnabled: false }),
      device({ deviceId: 'busy', name: 'Alpha', busy: true }),
      device({ deviceId: 'revoked', name: 'Delta' }),
      device({ deviceId: 'offline', name: 'Echo', online: false, lastSeenAt: '2026-01-01T00:00:00.000Z' }),
      device({ deviceId: 'ready', name: 'Beta' }),
    ], now, new Set(['revoked']));

    expect(items.map((item) => [item.device.deviceId, item.state, item.canOpen])).toEqual([
      ['busy', 'busy', true],
      ['ready', 'ready', true],
      ['disabled', 'remote_disabled', false],
      ['revoked', 'access_revoked', false],
      ['offline', 'offline', false],
    ]);
    expect(items.find((item) => item.device.deviceId === 'ready')?.statusDetail).toBe('已允许远程控制');
    expect(items.find((item) => item.device.deviceId === 'busy')?.statusDetail).toBe('电脑端正在处理任务');
    expect(items.find((item) => item.device.deviceId === 'revoked')?.statusDetail).toContain('恢复');
    expect(items.find((item) => item.device.deviceId === 'disabled')?.statusDetail).toContain('打开允许远程控制');
    expect(items.find((item) => item.device.deviceId === 'offline')?.statusDetail).toContain('10 分钟前在线');
  });

  it('defaults the visible list to controllable devices while keeping unavailable diagnostics behind a toggle', () => {
    const items = toDeviceListItems([
      device({ deviceId: 'disabled', name: 'A disabled', remoteControlEnabled: false }),
      device({ deviceId: 'busy', name: 'B busy', busy: true }),
      device({ deviceId: 'offline', name: 'C offline', online: false }),
      device({ deviceId: 'ready', name: 'D ready' }),
    ]);

    expect(visibleDeviceListItems(items, false)).toMatchObject({
      availableCount: 2,
      hiddenUnavailableCount: 2,
      unavailableCount: 2,
    });
    expect(visibleDeviceListItems(items, false).visibleItems.map((item) => item.device.deviceId)).toEqual([
      'busy',
      'ready',
    ]);
    expect(visibleDeviceListItems(items, true).visibleItems.map((item) => item.device.deviceId)).toEqual([
      'busy',
      'ready',
      'disabled',
      'offline',
    ]);
  });

  it('shows unavailable devices by default when there is no controllable peer', () => {
    const items = toDeviceListItems([
      device({ deviceId: 'disabled', remoteControlEnabled: false }),
      device({ deviceId: 'offline', online: false }),
    ]);

    const visibility = visibleDeviceListItems(items, false);
    expect(visibility.availableCount).toBe(0);
    expect(visibility.hiddenUnavailableCount).toBe(0);
    expect(visibility.visibleItems.map((item) => item.device.deviceId)).toEqual(['disabled', 'offline']);
  });

  it('sorts same-bucket devices by stable identity instead of lastSeenAt or caller order', () => {
    const items = toDeviceListItems([
      device({ deviceId: 'second', name: 'Beta', lastSeenAt: '2026-01-01T00:00:00.000Z' }),
      device({ deviceId: 'first', name: 'Alpha', lastSeenAt: '2026-01-01T00:10:00.000Z' }),
    ]);

    expect(items.map((item) => item.device.deviceId)).toEqual(['first', 'second']);
  });

  it('keeps bucket order stable when ready and busy states change', () => {
    const readyBusy = toDeviceListItems([
      device({ deviceId: 'beta', name: 'Beta', busy: false }),
      device({ deviceId: 'alpha', name: 'Alpha', busy: true }),
    ]);
    const busyReady = toDeviceListItems([
      device({ deviceId: 'beta', name: 'Beta', busy: true }),
      device({ deviceId: 'alpha', name: 'Alpha', busy: false }),
    ]);

    expect(readyBusy.map((item) => [item.device.deviceId, item.state])).toEqual([
      ['alpha', 'busy'],
      ['beta', 'ready'],
    ]);
    expect(busyReady.map((item) => [item.device.deviceId, item.state])).toEqual([
      ['alpha', 'ready'],
      ['beta', 'busy'],
    ]);
  });

  it('keeps available devices before unavailable devices while sorting within each bucket by stable identity', () => {
    const items = toDeviceListItems([
      device({ deviceId: 'unavailable-a', name: 'A unavailable', online: false }),
      device({ deviceId: 'available-b', name: 'B available' }),
      device({ deviceId: 'unavailable-c', name: 'C unavailable', remoteControlEnabled: false }),
      device({ deviceId: 'available-d', name: 'D available', busy: true }),
    ]);

    expect(items.map((item) => [item.device.deviceId, item.canOpen])).toEqual([
      ['available-b', true],
      ['available-d', true],
      ['unavailable-a', false],
      ['unavailable-c', false],
    ]);
  });

  it('builds header, filter, toggle, and empty-state copy from the same visibility model', () => {
    const hiddenUnavailable = buildDeviceListPresentation({
      availableCount: 2,
      hiddenUnavailableCount: 3,
      unavailableCount: 3,
    }, false);
    expect(hiddenUnavailable).toMatchObject({
      headerSubtitle: '2 台电脑可控制',
      filterTitle: '可控制设备',
      filterMeta: '2 台可进入 · 3 台需处理',
      toggleAccessibilityLabel: '显示不可用电脑',
      toggleLabel: '不可用 3',
    });

    const shownUnavailable = buildDeviceListPresentation({
      availableCount: 2,
      hiddenUnavailableCount: 0,
      unavailableCount: 3,
    }, true);
    expect(shownUnavailable).toMatchObject({
      toggleAccessibilityLabel: '隐藏不可用电脑',
      toggleLabel: '只看可用',
    });

    const empty = buildDeviceListPresentation({
      availableCount: 0,
      hiddenUnavailableCount: 0,
      unavailableCount: 0,
    }, false);
    expect(empty.headerSubtitle).toBe('等待电脑端上线');
    expect(empty.filterMeta).toBe('等待电脑端上线');
    expect(empty.toggleLabel).toBeNull();
    expect(empty.emptyTitle).toBe('还没有可显示的电脑');
  });
});

describe('device display names', () => {
  it('recovers missing or cached ID names from the roster, otherwise uses localized copy', () => {
    const id = 'eb2ad08b24c63a9e818609e29057ca8d1a4';
    expect(deviceDisplayName(id, id, '未命名设备', [{ deviceId: id, name: ' Mac Studio ' }])).toBe('Mac Studio');
    expect(deviceDisplayName(id, ' ', '未命名设备')).toBe('未命名设备');
    expect(deviceDisplayName(id, id, '未命名设备')).toBe('未命名设备');
  });
  it('uses deterministic ordinals for distinct duplicate hosts without changing routing identities', () => {
    const devices = [{ deviceId: 'b', name: 'Studio' }, { deviceId: 'a', name: ' studio ' }];
    expect(deviceDisplayName('b', 'Studio', 'Computer', devices)).toBe('Studio (2)');
    expect(deviceDisplayName('b', 'Studio', 'Computer', [...devices].reverse())).toBe('Studio (2)');
    expect(deviceDisplayName('b', 'Studio', 'Computer', [devices[0], devices[0]])).toBe('Studio');
    expect(devices.map((device) => device.deviceId)).toEqual(['b', 'a']);
  });
});

it('shows the cloud computer action only for the authorized owner and a current provisioning state', () => {
  const url = 'https://auth.example.test/console/orgs/org-a/personal/cloud';
  const allowed = {enabled:true, membershipId:'member-a', organizationId:'org-a', url, computer:null};
  const action = (row:unknown) => cloudComputerEntry(row,'member-a','org-a')?.action;
  expect(action(allowed)).toBe('addCloud');
  expect(cloudComputerEntry({...allowed,computer:{status:'linked'},canAdd:true},'member-a','org-a')).toMatchObject({action:'manageCloud',canAdd:true});
  expect(action({...allowed,computer:{status:'awaiting_device'}})).toBe('preparingCloud');
  for (const status of ['linked', 'deleting', 'reinstalling']) {
    expect(action({...allowed,computer:{status}})).toBe('manageCloud');
  }
  for (const patch of [{enabled:false},{membershipId:'member-b'},{organizationId:'org-b'},
    {url:url+'?token=demo'},{url:'file:///console/orgs/org-a/personal/cloud'},{computer:{status:'unknown'}}]) {
    expect(action({...allowed,...patch})).toBeUndefined();
  }
});
