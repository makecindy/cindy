// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureLocaleResources, i18n } from '@/i18n';
import { SUPPORTED_LOCALES } from '@/i18n/locale';
import { sharedTaskHostPeer, type DeviceView } from '@cindy/device-link';
import { deviceDisplayName, knownMobileDeviceName, mergeDeviceNameSources } from '@/device-link/deviceName';
import { getRecentTasks, rememberRecentTask } from '@/session/recentTasks';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { loadDeviceIdentityCache, type DeviceIdentityCache } from '@/device-link/deviceIdentityStore';

const h = vi.hoisted(() => ({
  auth: { user: { id: 'user-1' } as { id: string } | null, accountGeneration: 1 },
  identityCache: { names: {} as Record<string, string>, nextOrder: 0, order: {} as Record<string, number> },
  resourceSnapshot: undefined as {
    home: Array<{ targets: Array<{ deviceId: string; deviceName: string }> }>;
    items: Record<string, Array<{ host: { deviceId: string; deviceName: string } }>>;
    cloudHomes?: Record<string, { deviceNames: Array<[string, string]> }>;
  } | undefined,
  resourceRevision: 0,
  resourceListeners: new Set<() => void>(),
  readResourceSnapshot: vi.fn<() => Promise<unknown>>(),
}));

vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/device-link/deviceIdentityStore', () => ({
  loadDeviceIdentityCache: vi.fn(async () => h.identityCache),
}));
vi.mock('@/device-link/remoteResourceCache', () => ({
  peekRemoteResourceSnapshot: () => h.resourceSnapshot,
  readRemoteResourceSnapshot: () => h.readResourceSnapshot(),
  remoteResourceCacheRevision: () => h.resourceRevision,
  subscribeRemoteResourceCache: (listener: () => void) => {
    h.resourceListeners.add(listener);
    return () => { h.resourceListeners.delete(listener); };
  },
}));

import { useResolvedDeviceName } from '@/device-link/useResolvedDeviceName';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('mobile device name resolution and cache hygiene', () => {
  let root: Root;
  let host: HTMLDivElement;

  let ownerSeq = 0;

  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    setMobileAuthOwner(`test-owner-${++ownerSeq}`, 'cn');
    remoteSessionStore.clear();
    h.auth = { user: { id: 'user-1' }, accountGeneration: 1 };
    h.identityCache = { names: {}, nextOrder: 0, order: {} };
    h.resourceSnapshot = undefined;
    h.resourceRevision = 0;
    h.resourceListeners.clear();
    h.readResourceSnapshot.mockResolvedValue({ home: [], items: {}, read: {} });
    host = document.createElement('div');
    root = createRoot(host);
  });

  afterEach(async () => {
    act(() => root.unmount());
    remoteSessionStore.clear();
    await i18n.changeLanguage('zh-CN');
  });

  it('filters all current and legacy unknown-device placeholders across locales', () => {
    const legacyPlaceholders = [
      'another computer',
      'Another computer',
      'ein anderer Computer',
      'otra computadora',
      'un autre ordinateur',
      'komputer lain',
      '別のパソコン',
      '다른 컴퓨터',
      'outro computador',
      '另一台电脑',
      '另一台電腦',
      '另一机',
      '另一機',
      '另一台电脑 (2)',
      'another computer (2)',
      'unknown',
      ' NO ',
      'Unknown (2)',
    ];
    for (const label of legacyPlaceholders) {
      expect(knownMobileDeviceName('mac-1', label)).toBeUndefined();
    }
    for (const locale of SUPPORTED_LOCALES) {
      ensureLocaleResources(locale);
      const resource = i18n.getResource(locale, 'common', 'devices.cloudCompanion.unknownDevice');
      expect(typeof resource).toBe('string');
      expect(knownMobileDeviceName('mac-1', resource)).toBeUndefined();
      expect(knownMobileDeviceName('mac-1', `${resource} (2)`)).toBeUndefined();
    }
    expect(deviceDisplayName('mac-1', '另一台电脑', [{ deviceId: 'mac-1', name: 'Company Mac Studio' }]))
      .toBe('Company Mac Studio');
    expect(deviceDisplayName('mac-1', undefined)).toBe('未命名电脑');
    expect(knownMobileDeviceName('mac-1', 'another computer', [{ deviceId: 'mac-1', name: 'Company Mac Studio' }]))
      .toBe('Company Mac Studio');
    expect(mergeDeviceNameSources([{ deviceId: 'mac-1', name: '另一台电脑' }], [{ deviceId: 'mac-1', name: 'Company Mac Studio' }]))
      .toEqual([{ deviceId: 'mac-1', name: 'Company Mac Studio' }]);
    expect(knownMobileDeviceName('mac-1', undefined, mergeDeviceNameSources(
      [{ deviceId: 'mac-1', name: 'unknown' }],
      [{ deviceId: 'mac-1', name: 'no' }],
      [{ deviceId: 'mac-1', name: 'Saved name' }],
    ))).toBe('Saved name');
  });

  it.each([
    { stale: false, diskFirst: true },
    { stale: true, diskFirst: true },
    { stale: false, diskFirst: false },
    { stale: true, diskFirst: false },
  ])('reconciles names in either arrival order (stale: $stale, disk first: $diskFirst)', async ({ stale, diskFirst }) => {
    const deviceId = 'mac-1';
    const identity = Promise.withResolvers<DeviceIdentityCache>();
    vi.mocked(loadDeviceIdentityCache).mockReturnValueOnce(identity.promise);
    const discovery = Promise.withResolvers<{ devices: DeviceView[]; stale: boolean }>();
    const readDeviceList = vi.fn(() => discovery.promise);

    function Probe() {
      const { deviceName } = useResolvedDeviceName({ deviceId, status: 'online', readDeviceList });
      return createElement('span', null, deviceName);
    }

    const finishIdentity = () => act(async () => identity.resolve({
      names: { [deviceId]: 'Cached Mac Studio' }, nextOrder: 1, order: { [deviceId]: 0 },
    }));
    const finishDiscovery = () => act(async () => discovery.resolve({
      devices: [{ deviceId, name: 'Discovered Mac Studio', online: true, busy: false, remoteControlEnabled: true,
        isSelf: false, lastSeenAt: null, platform: 'darwin', appVersion: '1.0.0' }],
      stale,
    }));

    await act(async () => root.render(createElement(Probe)));
    expect(host.textContent).toBe('未命名电脑');
    if (diskFirst) {
      await finishIdentity();
      expect(host.textContent).toBe('Cached Mac Studio');
      await finishDiscovery();
    } else {
      await finishDiscovery();
      expect(host.textContent).toBe('Discovered Mac Studio');
      await finishIdentity();
    }
    expect(host.textContent).toBe(stale ? 'Cached Mac Studio' : 'Discovered Mac Studio');
    expect(loadDeviceIdentityCache).toHaveBeenCalledTimes(1);
    expect(readDeviceList).toHaveBeenCalledTimes(1);
  });

  it('resolves real device names reactively from directory, caches, and readDeviceList when route deviceName is absent', async () => {
    let latest: ReturnType<typeof useResolvedDeviceName> | null = null;
    const readDeviceList = vi.fn(async () => ({
      devices: [{
        deviceId: 'mac-1',
        name: 'Company Mac Studio',
        online: true,
        busy: false,
        remoteControlEnabled: true,
        isSelf: false,
        lastSeenAt: null,
        platform: 'darwin',
        appVersion: '1.0.0',
      }],
    }));

    function Probe(props: Parameters<typeof useResolvedDeviceName>[0]) {
      latest = useResolvedDeviceName(props);
      return createElement('span', null, latest.deviceName);
    }

    await act(async () => {
      root.render(createElement(Probe, {
        deviceId: 'mac-1',
        routeDeviceName: null,
        sessionDeviceName: null,
        readDeviceList,
        status: 'connecting',
        connectionEpoch: 1,
      }));
    });
    expect(latest!.knownDeviceName).toBeUndefined();
    expect(latest!.deviceName).toBe('未命名电脑');
    expect(readDeviceList).not.toHaveBeenCalled();

    await act(async () => {
      root.render(createElement(Probe, {
        deviceId: 'mac-1',
        routeDeviceName: null,
        sessionDeviceName: null,
        readDeviceList,
        status: 'online',
        connectionEpoch: 1,
      }));
    });
    expect(readDeviceList).toHaveBeenCalledTimes(1);
    expect(latest!.knownDeviceName).toBe('Company Mac Studio');
    expect(latest!.deviceName).toBe('Company Mac Studio');

    await act(async () => {
      remoteSessionStore.setDeviceDirectory([
        { deviceId: 'mac-1', name: 'Renamed Studio', online: true, isSelf: false },
      ], true);
    });
    expect(latest!.knownDeviceName).toBe('Renamed Studio');
    expect(latest!.deviceName).toBe('Renamed Studio');

    await act(async () => {
      h.auth = { user: { id: 'user-2' }, accountGeneration: 2 };
      remoteSessionStore.clear();
      root.render(createElement(Probe, {
        deviceId: 'mac-1',
        routeDeviceName: '另一台电脑',
        sessionDeviceName: null,
        status: 'connecting',
        connectionEpoch: 2,
      }));
    });
    expect(latest!.knownDeviceName).toBeUndefined();
    expect(latest!.deviceName).toBe('未命名电脑');
  });

  it('resolves from persisted device identity cache on cold start and skips readDeviceList for shared task peers', async () => {
    let latest: ReturnType<typeof useResolvedDeviceName> | null = null;
    h.identityCache = { names: { 'mac-cached': 'Cached Mac Studio' }, nextOrder: 1, order: { 'mac-cached': 0 } };
    const readDeviceList = vi.fn(async () => ({ devices: [] }));

    function Probe(props: Parameters<typeof useResolvedDeviceName>[0]) {
      latest = useResolvedDeviceName(props);
      return null;
    }

    await act(async () => {
      root.render(createElement(Probe, {
        deviceId: 'mac-cached',
        routeDeviceName: undefined,
        readDeviceList,
        status: 'connecting',
      }));
    });
    expect(latest!.knownDeviceName).toBe('Cached Mac Studio');

    await act(async () => {
      root.render(createElement(Probe, {
        deviceId: sharedTaskHostPeer('task-1', 'host-1'),
        routeDeviceName: undefined,
        readDeviceList,
        status: 'online',
      }));
    });
    expect(readDeviceList).not.toHaveBeenCalled();
  });

  it('reads each translation once however many computer names a list resolves', () => {
    const devices = Array.from({ length: 30 }, (_, index) => ({ deviceId: `mac-${index}`, name: `Mac ${index}` }));
    deviceDisplayName('mac-1', 'Mac 1', devices);
    const read = vi.spyOn(i18n, 'getResource');
    try {
      for (const { deviceId, name } of devices) expect(deviceDisplayName(deviceId, name, devices)).toBe(name);
      expect(read).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it.each(['de', 'ja'])('resolves a %s remote lead route from disk when its computer name is missing', async locale => {
    ensureLocaleResources(locale);
    const routeDeviceName = i18n.t('session.collab.otherComputer', { lng: locale });
    h.identityCache.names['mac-1'] = 'Studio';
    function Probe() {
      const { deviceName } = useResolvedDeviceName({ deviceId: 'mac-1', routeDeviceName });
      return createElement('span', null, deviceName);
    }
    await act(async () => root.render(createElement(Probe)));
    expect(host.textContent).toBe('Studio');
  });

  it('keeps the recent task name when a collaboration route supplies a fallback', () => {
    const params = { deviceId: 'mac-1', sessionId: 'lead', deviceName: 'Studio' };
    rememberRecentTask({ pathname: '/sessions/[sessionId]', params });
    ensureLocaleResources('de');
    rememberRecentTask({ pathname: '/sessions/[sessionId]', params: {
      ...params, deviceName: i18n.t('session.collab.otherComputer', { lng: 'de' }),
    } });
    expect(getRecentTasks().at(-1)?.params.deviceName).toBe('Studio');
  });

  it('does not rename sibling sessions after a collaboration fallback arrives', () => {
    const session = { title: 'Task', status: 'active', createdAt: 1, updatedAt: 1 };
    remoteSessionStore.upsertDeviceSession('mac-1', 'Studio', { ...session, id: 'first' } as never);
    ensureLocaleResources('ja');
    remoteSessionStore.upsertDeviceSession('mac-1', i18n.t('session.collab.otherComputer', { lng: 'ja' }),
      { ...session, id: 'lead' } as never);
    expect(remoteSessionStore.getSessions().find(item => item.id === 'first')?.deviceLinkDeviceName).toBe('Studio');
  });

  it('prevents unknown-device placeholders from poisoning recentTasks or remoteSessionStore', () => {
    rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: 'mac-1', deviceName: '未命名电脑', sessionId: 's1' } });
    expect(getRecentTasks().at(-1)?.params.deviceName).toBe('');

    rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: 'mac-1', deviceName: 'Company Mac Studio', sessionId: 's1' } });
    expect(getRecentTasks().at(-1)?.params.deviceName).toBe('Company Mac Studio');

    rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: 'mac-1', deviceName: '另一台电脑', sessionId: 's1' } });
    expect(getRecentTasks().at(-1)?.params.deviceName).toBe('Company Mac Studio');

    remoteSessionStore.upsertDeviceSession('mac-1', 'Company Mac Studio', {
      id: 's1',
      title: 'Filo',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    } as never);
    remoteSessionStore.upsertDeviceSession('mac-1', '未命名电脑', {
      id: 's1',
      title: 'Filo',
      status: 'active',
      createdAt: 1,
      updatedAt: 2,
    } as never);
    remoteSessionStore.renameDevice('mac-1', 'another computer');
    expect(remoteSessionStore.getSessions().find((item) => item.id === 's1')?.deviceLinkDeviceName)
      .toBe('Company Mac Studio');
  });
});
