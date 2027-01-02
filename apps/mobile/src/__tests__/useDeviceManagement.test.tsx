// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { DeviceView } from '@cindy/device-link';
import { i18n } from '@/i18n';
import { ApiError, apiFetchRaw, registerAccountUnavailableHandler } from '@/api/client';
import { useDeviceConnectionReadings } from '@/device-link/useDeviceConnectionReadings';
import { useDeviceManagement } from '@/device-link/useDeviceManagement';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import {
  readHomeViewPreferences,
  saveHomeViewPreferences,
  subscribeHomeViewPreferences,
  __testing as homeViewPreferencesTesting,
} from '@/session/homeViewPreferenceStore';
import {
  cacheHomeListSnapshot,
  flushHomeListSnapshotPersist,
  getHomeDeviceDeletions,
  getHomeDeviceDirectoryScopeKey,
  getCachedHomeListSnapshot,
} from '@/session/mobileHomeListCache';
import type { RemoteSession } from '@/session/types';
import {
  getMobileAuthOwner,
  setMobileAuthOwner,
  __testing as authOwnerTesting,
} from '@/auth/authOwnerGeneration';

const mocks = vi.hoisted(() => ({
  encryptedOnly: false,
  agentNetGeneration: 0,
  renameDevice: vi.fn(),
  removeDevice: vi.fn(),
  removeDeviceFromDirectory: vi.fn(),
  clearRevoked: vi.fn(),
  getDeviceIdentity: vi.fn(),
  setDeviceIdentity: vi.fn(),
}));
const lifecycle = vi.hoisted(() => ({ currentState: 'active', change: (_state: string) => {} }));
const homeStorage = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => homeStorage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { homeStorage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { homeStorage.delete(key); }),
  },
}));
vi.mock('react-native', () => ({ AppState: {
  get currentState() { return lifecycle.currentState; },
  addEventListener: (_event: string, change: (state: string) => void) => {
    lifecycle.change = change;
    return { remove() { lifecycle.change = () => {}; } };
  },
} }));
vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: vi.fn(),
  setSecureItem: vi.fn(),
}));
vi.mock('@/device-link/revokedDevicesStore', () => ({
  revokedDevicesStore: mocks,
}));
vi.mock('@/config/env', () => ({
  DEVICE_LINK_API_BASE_URL: 'https://relay.example.invalid',
  MOBILE_VISUAL_MOCK_ENABLED: false,
  setDeviceLinkApiBaseOverride: vi.fn(),
}));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: mocks }));
vi.mock('@/device-link/agentNetPreferences', () => ({
  getMobileAgentNetPreferences: () => ({ generation: mocks.agentNetGeneration }),
  mobileAgentNetRequiresEncryption: () => mocks.encryptedOnly,
}));

const device: DeviceView = {
  deviceId: 'mac/1',
  name: 'MacBook',
  platform: 'darwin',
  appVersion: null,
  lastSeenAt: null,
  online: true,
  busy: false,
  remoteControlEnabled: true,
  isSelf: false,
};
const apiFetch = vi.fn();
let root: Root;
let state: ReturnType<typeof useDeviceManagement>;
function Harness({ focused }: { focused: boolean }) {
  state = useDeviceManagement(apiFetch, focused);
  return null;
}
async function render(key = 'account-a', focused = true) {
  await act(async () => root.render(createElement(Harness, { key, focused })));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function cachedDeviceTask(accountId: string, deviceId: string, title: string): RemoteSession {
  return {
    id: `task-${deviceId}`,
    userId: accountId,
    deviceLinkDeviceId: deviceId,
    deviceLinkDeviceName: deviceId,
    title,
    workingDir: null,
    workspaceKind: 'dialogue',
    model: '',
    effort: '',
    permissionMode: '',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}
beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  mocks.encryptedOnly = false;
  mocks.agentNetGeneration = 0;
  authOwnerTesting.reset();
  setActiveSelfHostedRelay(null);
  mocks.getDeviceIdentity.mockReturnValue([]);
  mocks.setDeviceIdentity.mockImplementation((items) =>
    mocks.getDeviceIdentity.mockReturnValue(items),
  );
  apiFetch.mockReset().mockResolvedValue({ devices: [device] });
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('samples current readings on focus and foreground, and stops while hidden', async () => {
  vi.useFakeTimers();
  const ids = ['studio'];
  let rttMs = 18;
  const read = vi.fn(() => new Map([['studio', { path: 'direct' as const, rttMs }]]));
  const Meter = ({ focused }: { focused: boolean }) => {
    const reading = useDeviceConnectionReadings(focused, ids, read).get('studio');
    return createElement('span', null, reading?.rttMs);
  };
  const container = document.createElement('div');
  const meter = createRoot(container);
  try {
    await act(async () => meter.render(createElement(Meter, { focused: true })));
    expect(container.textContent).toBe('18');
    act(() => { lifecycle.currentState = 'background'; lifecycle.change('background'); });
    rttMs = 142;
    act(() => vi.advanceTimersByTime(7000));
    expect(read).toHaveBeenCalledTimes(1);
    act(() => { lifecycle.currentState = 'active'; lifecycle.change('active'); });
    expect(container.textContent).toBe('142');
    rttMs = 220;
    act(() => vi.advanceTimersByTime(2000));
    expect(container.textContent).toBe('220');
    await act(async () => meter.render(createElement(Meter, { focused: false })));
    const visibleReads = read.mock.calls.length;
    act(() => vi.advanceTimersByTime(7000));
    expect(read).toHaveBeenCalledTimes(visibleReads);
  } finally {
    act(() => meter.unmount());
    lifecycle.currentState = 'active';
  }
});

it('localizes a device directory timeout and clears its temporary failure on recovery', async () => {
  apiFetch.mockRejectedValueOnce(new ApiError('AGENT_NET_REQUEST_TIMEOUT', 0, 'AGENT_NET_REQUEST_TIMEOUT'));
  await render();
  expect(state.error).toBe(i18n.t('apiErrors.requestTimeout'));
  expect(state.transientError).toBe(true);
  await act(async () => state.refresh());
  expect(state.transientError).toBe(false);
  expect(state.error).toBeNull();
});

it('keeps the last device list on refresh failure and can retry', async () => {
  await render();
  apiFetch.mockRejectedValueOnce(new Error('offline'));
  await act(async () => state.refresh());
  expect(state.devices).toEqual([device]);
  expect(state.error).toBe('offline');
  expect(state.loading).toBe(false);
  await act(async () => state.refresh());
  expect(state.error).toBeNull();
});

it('saves a trimmed device name once, then uses the authoritative returned name', async () => {
  await render();
  const save = deferred<{ name: string; deviceId: string }>();
  await act(async () => state.openRename(device));
  act(() => state.setRenameDraft('  Office Mac  '));
  apiFetch.mockImplementation((_path, options) =>
    options.method === 'PATCH'
      ? save.promise
      : Promise.resolve({ devices: [{ ...device, name: 'Office Mac' }] }),
  );
  let request!: Promise<void>;
  act(() => {
    request = state.confirmRename();
    void state.confirmRename();
    state.refresh();
    state.closeRename();
  });
  expect(state.renameTarget).toEqual(device);
  expect(
    apiFetch.mock.calls.filter(([, options]) => options.method === 'PATCH'),
  ).toHaveLength(1);
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/device-link/devices/mac%2F1',
    expect.objectContaining({
      method: 'PATCH',
      body: { name: 'Office Mac' },
      baseUrl: 'https://relay.example.invalid',
    }),
  );
  await act(async () => {
    save.resolve({ deviceId: device.deviceId, name: 'Office Mac' });
    await request;
  });
  expect(state.devices[0]?.name).toBe('Office Mac');
  expect(mocks.renameDevice).toHaveBeenCalledWith(
    device.deviceId,
    'Office Mac',
  );
  expect(state.renameTarget).toBeNull();
  expect(state.renameSaving).toBe(false);
});

it('saves the final device name even before the input has rerendered', async () => {
  await render();
  act(() => state.openRename(device));
  act(() => state.setRenameDraft('Office'));
  apiFetch.mockRejectedValueOnce(new Error('offline'));
  await act(async () => {
    state.setRenameDraft('  Office Mac  ');
    await state.confirmRename();
  });
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/device-link/devices/mac%2F1',
    expect.objectContaining({ method: 'PATCH', body: { name: 'Office Mac' } }),
  );
  expect(state.renameDraft).toBe('  Office Mac  ');
  expect(state.renameError?.message).toBe('offline');
  apiFetch.mockResolvedValueOnce({ deviceId: device.deviceId, name: 'Office Mac' });
  await act(async () => state.confirmRename());
  expect(state.devices[0]?.name).toBe('Office Mac');
  expect(state.renameTarget).toBeNull();
});

it('never submits the previous name after clearing or cancelling in the same turn', async () => {
  await render();
  act(() => state.openRename(device));
  act(() => state.setRenameDraft('Office'));
  apiFetch.mockClear();
  await act(async () => {
    state.setRenameDraft('  ');
    await state.confirmRename();
  });
  expect(state.renameTarget).toEqual(device);
  expect(state.renameDraft).toBe('  ');
  act(() => state.setRenameDraft('New name'));
  await act(async () => {
    state.closeRename();
    await state.confirmRename();
  });
  expect(state.renameTarget).toBeNull();
  expect(apiFetch).not.toHaveBeenCalled();
});

it.each([device, { ...device, deviceId: 'pc/2' }])(
  'ignores callbacks from a closed editor after reopening $deviceId',
  async (next) => {
    await render();
    act(() => state.openRename(device));
    act(() => state.setRenameDraft('Office'));
    const old = state;
    act(() => state.closeRename());
    act(() => state.openRename(next));
    act(() => state.setRenameDraft('Current'));
    apiFetch.mockClear();
    await act(async () => {
      old.setRenameDraft('Stale');
      await old.confirmRename();
      old.closeRename();
    });
    expect(state.renameTarget).toEqual(next);
    expect(state.renameDraft).toBe('Current');
    expect(apiFetch).not.toHaveBeenCalled();
  },
);

it('keeps the rename editor and original name after a failed save', async () => {
  await render();
  act(() => state.openRename(device));
  act(() => state.setRenameDraft('New name'));
  apiFetch.mockRejectedValueOnce(new Error('rename failed'));
  await act(async () => state.confirmRename());
  expect(state.renameError?.message).toBe('rename failed');
  expect(state.renameTarget).toEqual(device);
  expect(state.renameDraft).toBe('New name');
  expect(state.devices[0]?.name).toBe('MacBook');
  expect(mocks.renameDevice).not.toHaveBeenCalled();
});

it('ignores an old list response after switching accounts', async () => {
  const oldList = deferred<{ devices: DeviceView[] }>();
  apiFetch.mockReturnValueOnce(oldList.promise);
  await render();
  const otherDevice = { ...device, deviceId: 'other', name: 'Other account' };
  apiFetch.mockResolvedValue({ devices: [otherDevice] });
  await render('account-b');
  await act(async () => oldList.resolve({ devices: [device] }));
  expect(state.devices).toEqual([otherDevice]);
});

it('does not let a previous account rename update the new account or shared store', async () => {
  await render();
  act(() => state.openRename(device));
  act(() => state.setRenameDraft('Old account name'));
  const save = deferred<{ deviceId: string; name: string }>();
  apiFetch.mockReturnValueOnce(save.promise);
  let request!: Promise<void>;
  act(() => {
    request = state.confirmRename();
  });
  apiFetch.mockResolvedValue({ devices: [] });
  await render('account-b');
  await act(async () => {
    save.resolve({ deviceId: device.deviceId, name: 'Old account name' });
    await request;
  });
  expect(state.devices).toEqual([]);
  expect(state.renameTarget).toBeNull();
  expect(mocks.renameDevice).not.toHaveBeenCalled();
});

it('ignores a list response after leaving the page and refreshes on return', async () => {
  const oldList = deferred<{ devices: DeviceView[] }>();
  apiFetch.mockReturnValueOnce(oldList.promise);
  await render();
  await render('account-a', false);
  await act(async () => oldList.resolve({ devices: [device] }));
  expect(state.devices).toEqual([]);
  await render();
  expect(state.devices).toEqual([device]);
});

it.each([false, true])('clears only the confirmed deletion scope (encryptedOnly=%s)', async encryptedOnly => {
  mocks.encryptedOnly = encryptedOnly;
  const accountId = `device-management-encrypted-${encryptedOnly}`;
  const selectedDevice = { deviceId: device.deviceId, name: device.name };
  setMobileAuthOwner(accountId);
  const selectedDeviceOwner = getMobileAuthOwner().accountKey;
  await saveHomeViewPreferences({ selectedDevice, selectedDeviceOwner });
  await render();
  act(() => state.openDelete(device));
  const removal = deferred<{ deviceId: string; deleted: boolean }>();
  apiFetch.mockImplementation((_path, options) =>
    options.method === 'DELETE'
      ? removal.promise
      : Promise.resolve({ devices: [] }),
  );
  let request!: Promise<boolean>;
  act(() => {
    request = state.confirmDelete();
    void state.confirmDelete();
    state.closeDelete();
    state.openRename(device);
  });
  expect(state.deleteTarget).toEqual(device);
  expect(state.renameTarget).toBeNull();
  expect(mocks.removeDevice).not.toHaveBeenCalled();
  expect(
    apiFetch.mock.calls.filter(([, options]) => options.method === 'DELETE'),
  ).toHaveLength(1);
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/device-link/devices/mac%2F1',
    expect.objectContaining({ method: 'DELETE' }),
  );
  await act(async () => {
    removal.resolve({ deviceId: device.deviceId, deleted: true });
    expect(await request).toBe(true);
  });
  expect(state.devices).toEqual([]);
  expect(mocks.removeDevice).toHaveBeenCalledWith(device.deviceId);
  expect(mocks.removeDeviceFromDirectory.mock.calls).toEqual(encryptedOnly ? [] : [[device.deviceId]]);
  expect(mocks.clearRevoked).toHaveBeenCalledWith(device.deviceId);
  expect((await readHomeViewPreferences(accountId, selectedDeviceOwner)).selectedDevice).toEqual(encryptedOnly ? selectedDevice : null);
});

it('ignores a deletion receipt after switching directories and keeps the new route tasks and selection', async () => {
  const accountId = 'relay-switch-delete-account';
  const selectedDevice = { deviceId: 'new-choice', name: 'New choice' };
  setMobileAuthOwner(accountId, 'cn');
  const accountKey = getMobileAuthOwner().accountKey;
  const officialScope = getHomeDeviceDirectoryScopeKey(accountKey);
  const officialTask = cachedDeviceTask(accountId, device.deviceId, 'Official task');
  await cacheHomeListSnapshot(accountId, [officialTask], officialScope);
  await saveHomeViewPreferences({ selectedDevice: { deviceId: device.deviceId, name: device.name }, selectedDeviceOwner: accountKey });
  await render();
  act(() => state.openDelete(device));
  const removal = deferred<{ deviceId: string; deleted: boolean }>();
  apiFetch.mockReturnValueOnce(removal.promise);
  let request!: Promise<boolean>;
  act(() => { request = state.confirmDelete(); });

  const relay = {
    relayId: 'relay-a',
    name: 'Relay A',
    baseUrl: 'https://relay-a.example.invalid',
    credential: null,
    signing: null,
  };
  try {
    setActiveSelfHostedRelay(relay);
    const relayScope = getHomeDeviceDirectoryScopeKey(accountKey);
    const relayTask = cachedDeviceTask(accountId, device.deviceId, 'Relay task');
    const offlineTask = cachedDeviceTask(accountId, 'offline-mac', 'Relay offline task');
    await cacheHomeListSnapshot(accountId, [relayTask, offlineTask], relayScope);
    await saveHomeViewPreferences({ selectedDevice, selectedDeviceOwner: accountKey });

    await act(async () => {
      removal.resolve({ deviceId: device.deviceId, deleted: true });
      expect(await request).toBe(false);
    });

    expect(state.devices).toEqual([device]);
    expect(state.deleteSaving).toBe(false);
    expect(mocks.removeDevice).not.toHaveBeenCalled();
    expect(mocks.removeDeviceFromDirectory).not.toHaveBeenCalled();
    expect(mocks.clearRevoked).not.toHaveBeenCalled();
    expect((await readHomeViewPreferences(accountId, accountKey)).selectedDevice).toEqual(selectedDevice);
    expect((await getCachedHomeListSnapshot(accountId, relayScope)).map(({ deviceId }) => deviceId))
      .toEqual([device.deviceId, 'offline-mac']);

    setActiveSelfHostedRelay(null);
    expect((await getCachedHomeListSnapshot(accountId, officialScope)).map(({ deviceId }) => deviceId))
      .toEqual([device.deviceId]);
  } finally {
    setActiveSelfHostedRelay(null);
  }
});

it('keeps a confirmed deletion scoped when a relay still authorizes the same device', async () => {
  const accountId = 'confirmed-delete-relay-switch-account';
  setMobileAuthOwner(accountId, 'cn');
  const accountKey = getMobileAuthOwner().accountKey;
  setActiveSelfHostedRelay(null);
  const officialScope = getHomeDeviceDirectoryScopeKey(accountKey);
  const relay = {
    relayId: 'relay-a',
    name: 'Relay A',
    baseUrl: 'https://relay-a.example.invalid',
    credential: null,
    signing: null,
  };
  setActiveSelfHostedRelay(relay);
  const relayScope = getHomeDeviceDirectoryScopeKey(accountKey);
  setActiveSelfHostedRelay(null);

  await cacheHomeListSnapshot(accountId, [
    cachedDeviceTask(accountId, device.deviceId, 'Official task'),
    cachedDeviceTask(accountId, 'official-offline', 'Official offline task'),
  ], officialScope);
  await cacheHomeListSnapshot(accountId, [
    cachedDeviceTask(accountId, device.deviceId, 'Relay task'),
    cachedDeviceTask(accountId, 'relay-offline', 'Relay offline task'),
  ], relayScope);
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: device.deviceId, name: device.name },
    selectedDeviceOwner: accountKey,
  });
  await render();
  act(() => state.openDelete(device));
  apiFetch.mockResolvedValueOnce({ deviceId: device.deviceId, deleted: true });
  let request!: Promise<boolean>;
  act(() => { request = state.confirmDelete(); });
  await act(async () => { expect(await request).toBe(true); });

  expect(getHomeDeviceDeletions(officialScope).has(device.deviceId)).toBe(true);
  expect(getHomeDeviceDeletions(relayScope).has(device.deviceId)).toBe(false);
  expect((await getCachedHomeListSnapshot(accountId, officialScope)).map(({ deviceId }) => deviceId))
    .toEqual(['official-offline']);

  const selectedDevice = { deviceId: 'new-choice', name: 'New choice' };
  await saveHomeViewPreferences({ selectedDevice, selectedDeviceOwner: accountKey });
  try {
    setActiveSelfHostedRelay(relay);
    await act(async () => { await state.refresh(); });
    expect(state.devices).toEqual([device]);
    expect(getHomeDeviceDeletions(relayScope).has(device.deviceId)).toBe(false);
    expect((await getCachedHomeListSnapshot(accountId, relayScope)).map(({ deviceId }) => deviceId))
      .toEqual([device.deviceId, 'relay-offline']);
    expect((await readHomeViewPreferences(accountId, accountKey)).selectedDevice).toEqual(selectedDevice);
  } finally {
    setActiveSelfHostedRelay(null);
  }
});

it('cleans the active relay scope after a confirmed relay deletion', async () => {
  const accountId = 'active-relay-delete-account';
  setMobileAuthOwner(accountId, 'cn');
  const accountKey = getMobileAuthOwner().accountKey;
  setActiveSelfHostedRelay(null);
  const officialScope = getHomeDeviceDirectoryScopeKey(accountKey);
  await cacheHomeListSnapshot(accountId, [
    cachedDeviceTask(accountId, device.deviceId, 'Official task'),
  ], officialScope);
  const relay = {
    relayId: 'relay-active-delete',
    name: 'Relay Active Delete',
    baseUrl: 'https://relay-active-delete.example.invalid',
    credential: null,
    signing: null,
  };
  setActiveSelfHostedRelay(relay);
  try {
    const relayScope = getHomeDeviceDirectoryScopeKey(accountKey);
    await cacheHomeListSnapshot(accountId, [
      cachedDeviceTask(accountId, device.deviceId, 'Relay task'),
      cachedDeviceTask(accountId, 'relay-offline', 'Relay offline task'),
    ], relayScope);
    await saveHomeViewPreferences({
      selectedDevice: { deviceId: device.deviceId, name: device.name },
      selectedDeviceOwner: accountKey,
      selectedDeviceDirectory: relayScope,
    });
    await render();
    act(() => state.openDelete(device));
    apiFetch.mockResolvedValueOnce({ deviceId: device.deviceId, deleted: true });
    await act(async () => { expect(await state.confirmDelete()).toBe(true); });

    expect((await getCachedHomeListSnapshot(accountId, relayScope)).map(({ deviceId }) => deviceId))
      .toEqual(['relay-offline']);
    expect((await getCachedHomeListSnapshot(accountId, officialScope)).map(({ deviceId }) => deviceId))
      .toEqual([device.deviceId]);
    expect((await readHomeViewPreferences(accountId, accountKey)).selectedDevice).toBeNull();
  } finally {
    setActiveSelfHostedRelay(null);
  }
});

it('keeps a device selected in another directory when deleting it through a relay', async () => {
  const accountId = 'relay-delete-official-selection-account';
  setMobileAuthOwner(accountId, 'cn');
  const accountKey = getMobileAuthOwner().accountKey;
  setActiveSelfHostedRelay(null);
  const officialScope = getHomeDeviceDirectoryScopeKey(accountKey);
  const selectedDevice = { deviceId: device.deviceId, name: device.name };
  await cacheHomeListSnapshot(accountId, [
    cachedDeviceTask(accountId, device.deviceId, 'Official task'),
  ], officialScope);
  await saveHomeViewPreferences({
    selectedDevice,
    selectedDeviceOwner: accountKey,
    selectedDeviceDirectory: officialScope,
  });
  const relay = {
    relayId: 'relay-delete-official-selection',
    name: 'Relay Delete Official Selection',
    baseUrl: 'https://relay-delete-official-selection.example.invalid',
    credential: null,
    signing: null,
  };
  const listener = vi.fn();
  const unsubscribe = subscribeHomeViewPreferences(accountId, listener, accountKey);
  setActiveSelfHostedRelay(relay);
  try {
    const relayScope = getHomeDeviceDirectoryScopeKey(accountKey);
    await cacheHomeListSnapshot(accountId, [
      cachedDeviceTask(accountId, device.deviceId, 'Relay task'),
      cachedDeviceTask(accountId, 'relay-offline', 'Relay offline task'),
    ], relayScope);
    await render();
    act(() => state.openDelete(device));
    apiFetch.mockResolvedValueOnce({ deviceId: device.deviceId, deleted: true });
    await act(async () => { expect(await state.confirmDelete()).toBe(true); });

    expect(getHomeDeviceDeletions(relayScope).has(device.deviceId)).toBe(true);
    expect((await getCachedHomeListSnapshot(accountId, relayScope)).map(({ deviceId }) => deviceId))
      .toEqual(['relay-offline']);
    expect((await getCachedHomeListSnapshot(accountId, officialScope)).map(({ deviceId }) => deviceId))
      .toEqual([device.deviceId]);
    await saveHomeViewPreferences({ sortBy: 'priority' });
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ selectedDevice: null, sortBy: 'priority' }));
    expect((await readHomeViewPreferences(accountId, accountKey)).selectedDevice).toBeNull();

    setActiveSelfHostedRelay(null);
    await saveHomeViewPreferences({ sortBy: 'created' });
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ selectedDevice, sortBy: 'created' }));
    expect((await readHomeViewPreferences(accountId, accountKey)).selectedDevice).toEqual(selectedDevice);
  } finally {
    unsubscribe();
    setActiveSelfHostedRelay(null);
  }
});

it('keeps an authorized offline device in the home cache when a pre-delete write finishes late', async () => {
  const accountId = 'home-delete-account';
  const otherAccountId = 'other-home-account';
  const offlineDeviceId = 'offline-mac';
  const deletedTask = cachedDeviceTask(accountId, device.deviceId, 'Deleted device task');
  const offlineTask = cachedDeviceTask(accountId, offlineDeviceId, 'Authorized offline device task');
  setMobileAuthOwner(accountId);
  const accountScope = getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
  const otherAccountScope = getHomeDeviceDirectoryScopeKey(`global:${otherAccountId}`);
  await cacheHomeListSnapshot(accountId, [deletedTask, offlineTask], accountScope);
  await cacheHomeListSnapshot(otherAccountId, [{ ...deletedTask, userId: otherAccountId }], otherAccountScope);
  await render();
  const writeStarted = deferred<void>();
  const releaseWrite = deferred<void>();
  vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
    writeStarted.resolve();
    await releaseWrite.promise;
    homeStorage.set(key, value);
  });
  const staleWrite = cacheHomeListSnapshot(accountId, [deletedTask, { ...offlineTask, title: 'Updated offline task' }], accountScope);
  await writeStarted.promise;
  let deletion!: Promise<boolean>;
  try {
    act(() => state.openDelete(device));
    apiFetch.mockResolvedValueOnce({ deviceId: device.deviceId, deleted: true });
    await act(async () => { deletion = state.confirmDelete(); });
  } finally {
    releaseWrite.resolve();
    await staleWrite;
  }
  await act(async () => expect(await deletion).toBe(true));
  await flushHomeListSnapshotPersist();

  expect((await getCachedHomeListSnapshot(accountId, accountScope)).map(({ deviceId }) => deviceId)).toEqual([offlineDeviceId]);
  expect((await getCachedHomeListSnapshot(otherAccountId, otherAccountScope)).map(({ deviceId }) => deviceId)).toEqual([device.deviceId]);
});

it('cleans the current account after a confirmed deletion outlives the management page', async () => {
  const accountId = 'delete-from-left-page';
  const offlineDeviceId = 'still-authorized';
  setMobileAuthOwner(accountId);
  const accountScope = getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
  await saveHomeViewPreferences({ selectedDevice: { deviceId: device.deviceId, name: device.name } });
  await cacheHomeListSnapshot(accountId, [
    cachedDeviceTask(accountId, device.deviceId, 'Deleted device task'),
    cachedDeviceTask(accountId, offlineDeviceId, 'Authorized offline task'),
  ], accountScope);
  await render();
  act(() => state.openDelete(device));
  const removal = deferred<{ deviceId: string; deleted: boolean }>();
  apiFetch.mockReturnValueOnce(removal.promise);
  let request!: Promise<boolean>;
  act(() => { request = state.confirmDelete(); });
  await act(async () => root.render(null));
  await act(async () => {
    removal.resolve({ deviceId: device.deviceId, deleted: true });
    expect(await request).toBe(false);
  });
  expect(mocks.removeDeviceFromDirectory).toHaveBeenCalledWith(device.deviceId);
  expect((await getCachedHomeListSnapshot(accountId, accountScope)).map(({ deviceId }) => deviceId)).toEqual([offlineDeviceId]);
  expect((await readHomeViewPreferences(accountId)).selectedDevice).toBeNull();
});

it.each([false, true])(
  'clears the chosen device before a cold Home read (first preference write fails: %s)',
  async (failFirstWrite) => {
    const accountId = `cold-home-after-confirmed-delete-${failFirstWrite}`;
    const selectedDevice = { deviceId: device.deviceId, name: device.name };
    setMobileAuthOwner(accountId);
    await saveHomeViewPreferences({ selectedDevice, sortBy: 'priority' });
    await render();
    act(() => state.openDelete(device));
    apiFetch.mockResolvedValueOnce({ deviceId: device.deviceId, deleted: true });

    const storageWrite = vi.mocked(AsyncStorage.setItem);
    const persist = storageWrite.getMockImplementation()!;
    let preferenceWrites = 0;
    storageWrite.mockImplementation(async (key, value) => {
      if (key === homeViewPreferencesTesting.storageKey) {
        preferenceWrites += 1;
        expect(state.deleteTarget).toEqual(device);
        if (failFirstWrite && preferenceWrites === 1) throw new Error('temporary preference write failure');
      }
      await persist(key, value);
    });
    try {
      await act(async () => expect(await state.confirmDelete()).toBe(true));

      expect(await readHomeViewPreferences(accountId)).toMatchObject({ selectedDevice: null, sortBy: 'priority' });
      expect(preferenceWrites).toBe(failFirstWrite ? 2 : 1);
    } finally {
      storageWrite.mockImplementation(persist);
    }
  },
);

it('keeps a newer Home choice when the earlier deletion receipt arrives', async () => {
  const accountId = 'newer-home-choice';
  setMobileAuthOwner(accountId);
  const selectedDeviceOwner = getMobileAuthOwner().accountKey;
  await saveHomeViewPreferences({ selectedDevice: { deviceId: device.deviceId, name: device.name }, selectedDeviceOwner });
  await render();
  act(() => state.openDelete(device));
  const removal = deferred<{ deviceId: string; deleted: boolean }>();
  apiFetch.mockReturnValueOnce(removal.promise);
  let request!: Promise<boolean>;
  act(() => { request = state.confirmDelete(); });
  const selectedDevice = { deviceId: 'another-mac', name: 'Another Mac' };
  await saveHomeViewPreferences({ selectedDevice, selectedDeviceOwner });
  await act(async () => {
    removal.resolve({ deviceId: device.deviceId, deleted: true });
    expect(await request).toBe(true);
  });
  expect((await readHomeViewPreferences(accountId, selectedDeviceOwner)).selectedDevice).toEqual(selectedDevice);
});

it('restores a deleted device ID only for the other account that selected it', async () => {
  setMobileAuthOwner('previous-home-account');
  const previousOwner = getMobileAuthOwner();
  const selectedDevice = { deviceId: device.deviceId, name: device.name };
  await saveHomeViewPreferences({ selectedDevice, selectedDeviceOwner: previousOwner.accountKey });
  setMobileAuthOwner('current-home-account');
  const currentOwner = getMobileAuthOwner();
  await render();
  act(() => state.openDelete(device));
  apiFetch.mockResolvedValueOnce({ deviceId: device.deviceId, deleted: true });
  await act(async () => expect(await state.confirmDelete()).toBe(true));
  expect((await readHomeViewPreferences(currentOwner.accountId, currentOwner.accountKey)).selectedDevice).toBeNull();

  setMobileAuthOwner(previousOwner.accountId);
  expect((await readHomeViewPreferences(previousOwner.accountId, previousOwner.accountKey)).selectedDevice).toEqual(selectedDevice);
});

it('keeps the Home choice if the device route changes while reading preferences', async () => {
  const accountId = 'change-route-during-home-preference-read';
  const selectedDevice = { deviceId: device.deviceId, name: device.name };
  setMobileAuthOwner(accountId);
  const selectedDeviceOwner = getMobileAuthOwner().accountKey;
  await saveHomeViewPreferences({ selectedDevice, selectedDeviceOwner });
  await render();
  const storageRead = vi.mocked(AsyncStorage.getItem);
  const read = storageRead.getMockImplementation()!;
  storageRead.mockImplementation(async (key) => {
    if (key === homeViewPreferencesTesting.storageKey) mocks.agentNetGeneration += 1;
    return read(key);
  });
  try {
    act(() => state.openDelete(device));
    apiFetch.mockResolvedValueOnce({ deviceId: device.deviceId, deleted: true });
    await act(async () => expect(await state.confirmDelete()).toBe(true));
  } finally {
    storageRead.mockImplementation(read);
  }
  expect((await readHomeViewPreferences(accountId, selectedDeviceOwner)).selectedDevice).toEqual(selectedDevice);
});

it('keeps device records and access state when deletion fails, including an online race', async () => {
  await render();
  act(() => state.openDelete(device));
  apiFetch.mockRejectedValueOnce(
    Object.assign(new Error('online'), { code: 'ALREADY_EXISTS' }),
  );
  await act(async () => {
    expect(await state.confirmDelete()).toBe(false);
  });
  expect(state.deleteError).toBeTruthy();
  expect(state.devices).toEqual([device]);
  expect(state.deleteTarget).toEqual(device);
  expect(mocks.removeDevice).not.toHaveBeenCalled();
  expect(mocks.clearRevoked).not.toHaveBeenCalled();
});

it('does not clear shared device state after an old-account deletion completes', async () => {
  setMobileAuthOwner('account-a');
  await render();
  act(() => state.openDelete(device));
  const removal = deferred<{ deviceId: string; deleted: boolean }>();
  apiFetch.mockReturnValueOnce(removal.promise);
  let request!: Promise<boolean>;
  act(() => {
    request = state.confirmDelete();
  });
  apiFetch.mockResolvedValue({ devices: [] });
  setMobileAuthOwner('account-b');
  await render('account-b');
  await act(async () => {
    removal.resolve({ deviceId: device.deviceId, deleted: true });
    expect(await request).toBe(false);
  });
  expect(mocks.removeDevice).not.toHaveBeenCalled();
  expect(mocks.clearRevoked).not.toHaveBeenCalled();
});

it.each([
  { deviceId: device.deviceId, deleted: false },
  { deviceId: 'another-device', deleted: true },
])('keeps device records without a successful deletion receipt for the target (%o)', async (receipt) => {
  await render();
  act(() => state.openDelete(device));
  apiFetch.mockResolvedValueOnce(receipt);
  await act(async () => {
    expect(await state.confirmDelete()).toBe(false);
  });
  expect(state.devices).toEqual([device]);
  expect(mocks.removeDevice).not.toHaveBeenCalled();
});

it('does not reload after cancelling rename and immediately allows deleting the same device', async () => {
  await render();
  const requestCount = apiFetch.mock.calls.length;
  act(() => state.openRename(device));
  act(() => state.closeRename());
  expect(state.loading).toBe(false);
  expect(apiFetch).toHaveBeenCalledTimes(requestCount);
  act(() => state.openDelete(device));
  expect(state.deleteTarget).toEqual(device);
});

it('rejects repeated oversized names without a request, then saves a 64-character name', async () => {
  await render();
  act(() => state.openRename(device));
  const oversized = 'x'.repeat(65);
  await act(async () => state.confirmRename(oversized));
  const firstError = state.renameError;
  expect(firstError?.message).toContain('64');
  expect(state.renameDraft).toBe(oversized);
  expect(apiFetch).toHaveBeenCalledTimes(1);
  await act(async () => state.confirmRename(oversized));
  expect(state.renameError).not.toBe(firstError);
  expect(apiFetch).toHaveBeenCalledTimes(1);
  const valid = 'x'.repeat(64);
  apiFetch.mockResolvedValueOnce({ deviceId: device.deviceId, name: valid });
  await act(async () => state.confirmRename(valid));
  expect(state.renameTarget).toBeNull();
  expect(state.devices[0]?.name).toBe(valid);
});

it('reuses known names for placeholder snapshots and keeps a successful rename across refreshes', async () => {
  mocks.getDeviceIdentity.mockReturnValue([
    { deviceId: device.deviceId, name: 'Known Mac' },
  ]);
  apiFetch.mockResolvedValue({
    devices: [{ ...device, online: false, name: 'unknown' }],
  });
  await render();
  expect(state.devices[0]?.name).toBe('Known Mac');
  act(() => state.openRename(state.devices[0]!));
  apiFetch.mockResolvedValueOnce({
    deviceId: device.deviceId,
    name: 'Renamed Mac',
  });
  await act(async () => state.confirmRename('Renamed Mac'));
  expect(mocks.getDeviceIdentity()).toEqual([
    { deviceId: device.deviceId, name: 'Renamed Mac' },
  ]);
  apiFetch.mockResolvedValue({
    devices: [{ ...device, online: false, name: 'no' }],
  });
  await act(async () => state.refresh());
  expect(state.devices[0]?.name).toBe('Renamed Mac');
  act(() => state.openDelete(state.devices[0]!));
  apiFetch.mockResolvedValueOnce({ deviceId: device.deviceId, deleted: true });
  await act(async () => state.confirmDelete());
  expect(mocks.getDeviceIdentity()).toEqual([]);
});

it('ignores a rename response when the auth owner changes before React remounts', async () => {
  setMobileAuthOwner('account-a');
  await render();
  act(() => state.openRename(device));
  const save = deferred<{ deviceId: string; name: string }>();
  apiFetch.mockReturnValueOnce(save.promise);
  let request!: Promise<void>;
  act(() => {
    request = state.confirmRename('Old name');
  });
  setMobileAuthOwner('account-b');
  await act(async () => {
    save.resolve({ deviceId: device.deviceId, name: 'Old name' });
    await request;
  });
  expect(mocks.renameDevice).not.toHaveBeenCalled();
  expect(mocks.setDeviceIdentity).not.toHaveBeenCalled();
  expect(state.devices[0]?.name).toBe('MacBook');
});

it('uses a newly learned shared name even when the current view still contains a placeholder', async () => {
  apiFetch.mockResolvedValue({
    devices: [{ ...device, online: false, name: 'unknown' }],
  });
  await render();
  mocks.getDeviceIdentity.mockReturnValue([
    { deviceId: device.deviceId, name: 'Known Mac' },
  ]);
  await act(async () => state.refresh());
  expect(state.devices[0]?.name).toBe('Known Mac');
  mocks.getDeviceIdentity.mockReturnValue([
    { deviceId: device.deviceId, name: 'Latest Mac' },
  ]);
  await act(async () => state.refresh());
  expect(state.devices[0]?.name).toBe('Latest Mac');
});

it.each(['rename', 'delete'] as const)(
  'does not submit an old %s dialog after the auth owner changes',
  async (action) => {
    setMobileAuthOwner('account-a');
    await render();
    act(() =>
      action === 'rename' ? state.openRename(device) : state.openDelete(device),
    );
    setMobileAuthOwner('account-b');
    await act(async () => {
      if (action === 'rename') await state.confirmRename('Old account name');
      else expect(await state.confirmDelete()).toBe(false);
    });
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(mocks.setDeviceIdentity).not.toHaveBeenCalled();
  },
);

it.each([
  [false, 'offline', 'deleteRejectedWhileOffline'],
  [true, 'offline', 'deleteRejectedWhileOffline'],
  [false, 'online', 'deleteOnline'],
  [false, 'missing', 'deleteFailed'],
  [false, 'failure', 'deleteOnline'],
  [false, 'timeout', 'deleteOnline'],
] as const)(
  'explains rejected deletion from the fresh list (%s -> %s)',
  async (online, outcome, message) => {
    const target = { ...device, online, name: 'Known Mac' };
    apiFetch.mockResolvedValueOnce({ devices: [target] });
    await render();
    act(() => state.openDelete(target));
    apiFetch.mockRejectedValueOnce(
      Object.assign(new Error('online'), { code: 'ALREADY_EXISTS' }),
    );
    const refreshed =
      outcome === 'missing'
        ? []
        : [{ ...target, online: outcome === 'online', name: 'unknown' }];
    const failed = outcome === 'failure' || outcome === 'timeout';
    if (failed)
      apiFetch.mockRejectedValueOnce(
        Object.assign(new Error(outcome), {
          code:
            outcome === 'timeout' ? 'REQUEST_TIMEOUT' : 'NETWORK_UNAVAILABLE',
        }),
      );
    else apiFetch.mockResolvedValueOnce({ devices: refreshed });
    await act(async () => expect(await state.confirmDelete()).toBe(false));
    expect(apiFetch).toHaveBeenCalledTimes(3);
    expect(apiFetch).toHaveBeenLastCalledWith(
      '/api/device-link/devices',
      expect.objectContaining({
        baseUrl: 'https://relay.example.invalid',
        timeoutMs: 5_000,
      }),
    );
    expect(state.deleteError).toBe(i18n.t(`devices.management.${message}`));
    expect(state.deleteTarget).toEqual(target);
    expect(state.deleteSaving).toBe(false);
    expect(state.devices).toEqual(
      failed
        ? [target]
        : refreshed.map((item) => ({ ...item, name: 'Known Mac' })),
    );
    expect(mocks.removeDevice).not.toHaveBeenCalled();
    expect(mocks.clearRevoked).not.toHaveBeenCalled();
    expect(mocks.setDeviceIdentity).not.toHaveBeenCalled();
  },
);

it('keeps the rejected-delete refresh bounded to one request while the dialog is busy', async () => {
  await render();
  act(() => state.openDelete(device));
  const list = deferred<{ devices: DeviceView[] }>();
  apiFetch
    .mockRejectedValueOnce(
      Object.assign(new Error('online'), { code: 'ALREADY_EXISTS' }),
    )
    .mockReturnValueOnce(list.promise);
  let request!: Promise<boolean>;
  await act(async () => {
    request = state.confirmDelete();
  });
  expect(state.deleteSaving).toBe(true);
  await act(async () => {
    expect(await state.confirmDelete()).toBe(false);
    state.refresh();
    state.closeDelete();
  });
  expect(apiFetch).toHaveBeenCalledTimes(3);
  expect(state.deleteTarget).toEqual(device);
  await act(async () => {
    list.resolve({ devices: [{ ...device, online: false }] });
    expect(await request).toBe(false);
  });
  expect(state.deleteError).toBe(
    i18n.t('devices.management.deleteRejectedWhileOffline'),
  );
  expect(state.deleteSaving).toBe(false);
});

it.each(['owner change', 'unmount'] as const)(
  'ignores a rejected-delete refresh after %s',
  async (change) => {
    setMobileAuthOwner('account-a');
    await render();
    act(() => state.openDelete(device));
    const list = deferred<{ devices: DeviceView[] }>();
    apiFetch
      .mockRejectedValueOnce(
        Object.assign(new Error('online'), { code: 'ALREADY_EXISTS' }),
      )
      .mockReturnValueOnce(list.promise);
    let request!: Promise<boolean>;
    await act(async () => {
      request = state.confirmDelete();
    });
    expect(apiFetch).toHaveBeenCalledTimes(3);
    if (change === 'owner change') setMobileAuthOwner('account-b');
    else {
      apiFetch.mockResolvedValue({ devices: [] });
      await render('account-b');
    }
    await act(async () => {
      list.resolve({
        devices: [{ ...device, name: 'Old account', online: false }],
      });
      expect(await request).toBe(false);
    });
    expect(state.devices).toEqual(change === 'owner change' ? [device] : []);
    expect(state.deleteError).toBeNull();
    expect(mocks.setDeviceIdentity).not.toHaveBeenCalled();
    expect(mocks.removeDevice).not.toHaveBeenCalled();
  },
);

it('does not refresh after a non-conflict deletion failure', async () => {
  await render();
  act(() => state.openDelete(device));
  apiFetch.mockRejectedValueOnce(new Error('network unavailable'));
  await act(async () => expect(await state.confirmDelete()).toBe(false));
  expect(apiFetch).toHaveBeenCalledTimes(2);
  expect(state.deleteError).toBe('network unavailable');
});

it('ends the rejected-delete wait after five seconds and ignores a late list through the real API client', async () => {
  const target = { ...device, online: false };
  const late = deferred<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
  }>();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ devices: [target] }),
    })
    .mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({
        error: { code: 'ALREADY_EXISTS', message: 'online' },
      }),
    })
    .mockReturnValueOnce(late.promise);
  vi.stubGlobal('fetch', fetch);
  apiFetch.mockImplementation(apiFetchRaw);
  await render();
  act(() => state.openDelete(target));
  vi.useFakeTimers();
  let request!: Promise<boolean>;
  await act(async () => {
    request = state.confirmDelete();
  });
  expect(state.deleteSaving).toBe(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4_999);
  });
  expect(state.deleteSaving).toBe(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
    expect(await request).toBe(false);
  });
  expect(state.deleteSaving).toBe(false);
  expect(state.deleteError).toBe(i18n.t('devices.management.deleteOnline'));
  await act(async () => {
    late.resolve({
      ok: true,
      status: 200,
      json: async () => ({ devices: [] }),
    });
  });
  expect(state.devices).toEqual([target]);
  expect(state.deleteTarget).toEqual(target);
  expect(mocks.removeDevice).not.toHaveBeenCalled();
});

it('does not terminate the new account when the rejected-delete refresh returns a stale auth failure', async () => {
  setMobileAuthOwner('account-a');
  const late = deferred<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
  }>();
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ devices: [device] }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({
          error: { code: 'ALREADY_EXISTS', message: 'online' },
        }),
      })
      .mockReturnValueOnce(late.promise),
  );
  apiFetch.mockImplementation(apiFetchRaw);
  const terminate = vi.fn();
  const unregister = registerAccountUnavailableHandler(terminate);
  try {
    await render();
    act(() => state.openDelete(device));
    let request!: Promise<boolean>;
    await act(async () => {
      request = state.confirmDelete();
    });
    setMobileAuthOwner('account-b');
    await act(async () => {
      late.resolve({
        ok: false,
        status: 401,
        json: async () => ({
          error: {
            code: 'ACCOUNT_UNAVAILABLE',
            message: 'account unavailable',
          },
        }),
      });
      expect(await request).toBe(false);
    });
    expect(terminate).not.toHaveBeenCalled();
    expect(state.devices).toEqual([device]);
    expect(state.deleteError).toBeNull();
  } finally {
    unregister();
  }
});

it('keeps refresh() pending until the latest roster fetch settles and returns the reconciled list', async () => {
  await render();
  const first = deferred<{ devices: DeviceView[] }>();
  const second = deferred<{ devices: DeviceView[] }>();
  apiFetch
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);

  let settledFirst = false;
  let settledSecond = false;
  let firstPromise!: Promise<DeviceView[] | null>;
  let secondPromise!: Promise<DeviceView[] | null>;
  act(() => {
    firstPromise = state.refresh().then((res) => {
      settledFirst = true;
      return res;
    });
  });
  await Promise.resolve();
  expect(settledFirst).toBe(false);

  act(() => {
    secondPromise = state.refresh().then((res) => {
      settledSecond = true;
      return res;
    });
  });
  await act(async () => {
    first.resolve({ devices: [{ ...device, appVersion: '1.0.0' }] });
    await Promise.resolve();
  });
  expect(settledFirst).toBe(false);
  expect(settledSecond).toBe(false);

  const upgraded: DeviceView = { ...device, appVersion: '2.0.0' };
  await act(async () => {
    second.resolve({ devices: [upgraded] });
    expect(await firstPromise).toEqual([upgraded]);
    expect(await secondPromise).toEqual([upgraded]);
  });
  expect(state.devices).toEqual([upgraded]);
  expect(state.loading).toBe(false);
});

it('settles refresh() with null when skipped while editing, failed, or blurred mid-flight', async () => {
  await render();
  const callsBeforeEdit = apiFetch.mock.calls.length;
  act(() => state.openRename(device));
  await act(async () => {
    expect(await state.refresh()).toBeNull();
  });
  expect(apiFetch.mock.calls.length).toBe(callsBeforeEdit);
  act(() => state.closeRename());

  const inflight = deferred<{ devices: DeviceView[] }>();
  apiFetch.mockReturnValueOnce(inflight.promise);
  let pending!: Promise<DeviceView[] | null>;
  act(() => {
    pending = state.refresh();
  });
  await render('account-a', false);
  expect(await pending).toBeNull();
  await act(async () => {
    inflight.resolve({ devices: [{ ...device, appVersion: '9.9.9' }] });
  });
  expect(state.devices).toEqual([device]);
});
