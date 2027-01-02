// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  auth: { user: { id: 'owner' }, accountGeneration: 1 }, revoked: new Set<string>(),
  snapshot: vi.fn(),
  app: { state: 'active' as 'active' | 'inactive' | 'background', listeners: new Set<(state: 'active' | 'inactive' | 'background') => void>() },
  translation: { t: (key: string) => key, i18n: { language: 'en' } },
  link: { status: 'online', connectionEpoch: 1, presenceVersion: 1, availabilityVersion: 1, invoke: vi.fn(), openLink: vi.fn(), readDeviceList: vi.fn() },
  list: {
    items: [] as import('@/device-link/remoteResources').HostedRemoteCollectionItem[],
    loading: false,
    refreshing: false,
    error: null,
    isOnline: vi.fn((_host?: import('@/device-link/remoteResources').RemoteResourceHostTarget) => true),
    isHostPending: vi.fn((_host?: import('@/device-link/remoteResources').RemoteResourceHostTarget) => false),
    connectionState: vi.fn(() => null as boolean | null),
    refresh: vi.fn(),
  },
}));
vi.mock('react-native', () => ({ AppState: { get currentState() { return h.app.state; }, addEventListener: () => ({ remove() {} }) } }));
vi.mock('@/platform/appForegroundState', () => ({
  getEffectiveAppState: () => h.app.state,
  subscribeAppForegroundState: (listener: (state: 'active' | 'inactive' | 'background') => void) => {
    h.app.listeners.add(listener);
    return { remove: () => h.app.listeners.delete(listener) };
  },
}));
vi.mock('expo-router', async () => { const { useEffect } = await import('react'); return { useFocusEffect: (effect: any) => useEffect(effect, [effect]) }; });
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => h.translation }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/device-link/devices', () => ({ toDeviceListItems: (devices: unknown) => devices }));
vi.mock('@/device-link/revokedDevicesStore', () => ({ useRevokedDevices: () => h.revoked }));
vi.mock('@/device-link/remoteStatus', async () => ({ ...await vi.importActual<typeof import('@/device-link/remoteStatus')>('@/device-link/remoteStatus'), formatRemoteError: String }));
vi.mock('@/device-link/remoteResourceCache', () => ({ cacheRemoteResourceHome: vi.fn(), readRemoteResourceSnapshot: h.snapshot }));
vi.mock('@/session/useRemoteResourceList', () => ({ useRemoteResourceList: () => h.list }));
import { REMOTE_MANIFEST_REUSE_MS, REMOTE_RESOURCE_RECOVERY_PENDING_MS, REMOTE_RESOURCE_STARTUP_TIMEOUT_MS } from '@/device-link/remoteResourceAvailability';
import { useTeammateRoster } from '@/session/useTeammateRoster';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let result: ReturnType<typeof useTeammateRoster>;
function Probe({ enabled = true }: { enabled?: boolean }) { result = useTeammateRoster(enabled); return null; }
async function render(enabled = true) { root ??= createRoot(document.createElement('div')); await act(async () => root!.render(createElement(Probe, { enabled }))); }
beforeEach(() => {
  h.app.state = 'active';
  vi.clearAllMocks(); h.list.items = []; h.revoked.clear(); h.link.openLink.mockResolvedValue(undefined); h.link.status = 'online'; h.link.connectionEpoch = 1; h.link.presenceVersion = 1; h.link.availabilityVersion = 1; h.auth.accountGeneration = 1;
  h.list.isOnline.mockReturnValue(true);
  h.list.isHostPending.mockReturnValue(false);
  h.list.connectionState.mockReturnValue(null);
  h.snapshot.mockResolvedValue({ home: [], items: {}, read: {} });
  h.link.readDeviceList.mockResolvedValue({ devices: ['old', 'new'].map(deviceId => ({ device: { deviceId, name: deviceId }, canOpen: true, state: 'online' })) });
  h.link.invoke.mockImplementation(async (deviceId) => ({ protocolVersion: 1, collections: [{ id: 'teammates', title: "Buddies", resourceKind: 'bot', placement: 'home-scope', ...(deviceId === 'new' ? { actions: [{ id: 'open-create', label: 'Create' }] } : {}) }] }));
});
afterEach(() => { act(() => root?.unmount()); root = undefined; vi.useRealTimers(); });
it('offers only real online hosts advertising create, including a host with an empty roster', async () => {
  await render();
  expect(result.targets.map(host => host.deviceId)).toEqual(['old', 'new']);
  expect(result.createTargets).toEqual([{ deviceId: 'new', deviceName: 'Unnamed computer (1)' }]);
  expect(h.link.invoke).toHaveBeenCalledTimes(2);
  expect(result.authoritative).toBe(true);
  h.list.isOnline.mockReturnValue(false); await render(); expect(result.createTargets).toEqual([]);
  expect(result.authoritative).toBe(false);
});
it('does not treat initial offline discovery as authoritative; recovers on connection', async () => {
  h.link.status = 'offline'; await render(); expect(result.authoritative).toBe(false); expect(result.createTargets).toEqual([]);
  h.link.status = 'online'; h.link.connectionEpoch++; await render();
  expect(result.authoritative).toBe(true); expect(result.createTargets[0].deviceId).toBe('new');
});

it('keeps a cold launch loading while the relay is starting, without reporting cached hosts offline', async () => {
  const cached = { key: 'old:bot', host: { deviceId: 'old', deviceName: 'Old' }, item: {
    ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, revision: '1', display: { title: 'Cached' }, links: [],
  } };
  h.link.status = 'stopped';
  h.list.items = [cached];
  h.snapshot.mockResolvedValue({ home: [], items: { teammates: [cached] }, read: {} });
  h.link.readDeviceList.mockRejectedValue(new Error('should wait for relay'));
  await render();
  expect(result.items).toEqual([cached]);
  expect(result.loading).toBe(true);
  expect(result.error).toBeNull();
  expect(h.link.readDeviceList).not.toHaveBeenCalled();
});
it('falls back to the cached roster after a stalled relay startup and recovers on reconnect', async () => {
  vi.useFakeTimers();
  const cached = { key: 'old:bot', host: { deviceId: 'old', deviceName: 'Old' }, item: {
    ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, revision: '1', display: { title: 'Cached' }, links: [],
  } };
  h.link.status = 'connecting';
  h.list.items = [cached];
  h.snapshot.mockResolvedValue({ home: [], items: { teammates: [cached] }, read: {} });
  await render();
  expect(result.loading).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_STARTUP_TIMEOUT_MS));
  expect(result.loading).toBe(false);
  expect(result.items).toEqual([cached]);
  expect(result.error).toContain('devices.resources.hostOffline');
  h.link.status = 'online'; h.link.connectionEpoch++;
  await render();
  expect(h.link.readDeviceList).toHaveBeenCalled();
});
it('expires reconnect pending after a successful sync and starts a fresh deadline on the next reconnect', async () => {
  vi.useFakeTimers();
  const host = { deviceId: 'old', deviceName: 'Old' };
  await render();
  expect(result.isOnline(host)).toBe(true);

  h.link.status = 'connecting';
  h.link.connectionEpoch++;
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(true);
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_STARTUP_TIMEOUT_MS - 1));
  expect(result.isHostPending(host)).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(result.isHostPending(host)).toBe(false);

  h.link.status = 'online';
  h.list.isOnline.mockReturnValue(true);
  await render();
  expect(result.isOnline(host)).toBe(true);

  h.link.status = 'connecting';
  h.link.connectionEpoch++;
  h.list.isOnline.mockReturnValue(false);
  await render();
  expect(result.isHostPending(host)).toBe(true);
});

it('gives the foreground reconnect a fresh deadline after the relay stops in the background', async () => {
  vi.useFakeTimers();
  const host = { deviceId: 'old', deviceName: 'Old' };
  await render();
  const setAppState = (state: 'active' | 'background') => act(async () => {
    h.app.state = state;
    h.app.listeners.forEach(listener => listener(state));
  });

  await setAppState('background');
  h.link.status = 'stopped';
  h.list.isOnline.mockReturnValue(false);
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(2 * REMOTE_RESOURCE_STARTUP_TIMEOUT_MS));
  expect(result.isHostPending(host)).toBe(true);

  h.link.status = 'connecting';
  await setAppState('active');
  expect(result.isHostPending(host)).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_STARTUP_TIMEOUT_MS - 1));
  expect(result.isHostPending(host)).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(result.isHostPending(host)).toBe(false);
});

it('drops old account discovery replies', async () => {
  let finish!: (value: unknown) => void;
  h.link.readDeviceList.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render(); h.auth.accountGeneration++; h.link.readDeviceList.mockResolvedValue({ devices: [] }); await render();
  await act(async () => finish({ devices: [{ device: { deviceId: 'old-owner', name: 'Private' }, canOpen: true, state: 'online' }] }));
  expect(result.targets).toEqual([]); expect(result.createTargets).toEqual([]);
});

it('clears prior-account create and group capabilities before the new directory answers', async () => {
  h.link.invoke.mockResolvedValue({ protocolVersion: 1, collections: [
    { id: 'teammates', title: "Buddies", resourceKind: 'bot', placement: 'home-scope', actions: [{ id: 'open-create', label: 'Create' }] },
    { id: 'bot-groups', title: 'Groups', resourceKind: 'bot-group' },
  ] });
  await render();
  expect(result.createTargets).not.toEqual([]);
  expect(result.groupTargets).not.toEqual([]);
  h.auth.accountGeneration++;
  h.link.readDeviceList.mockReturnValue(new Promise(() => {}));
  await render();
  expect(result.createTargets).toEqual([]);
  expect(result.groupTargets).toEqual([]);
  expect(result.targets).toEqual([]);
});

it('does not request the manifest until the host link is established', async () => {
  const release: Array<() => void> = [];
  h.link.openLink.mockImplementation(() => new Promise<void>(resolve => release.push(resolve)));
  await render(); expect(h.link.invoke).not.toHaveBeenCalled();
  await act(async () => release.forEach(resolve => resolve()));
  expect(result.targets.map(host => host.deviceId)).toEqual(['old', 'new']);
  expect(result.createTargets.map(host => host.deviceId)).toEqual(['new']);
});

it('shows cached teammates while host discovery is pending, then removes revoked hosts', async () => {
  h.list.items = [{ key: 'old:bot', host: { deviceId: 'old', deviceName: 'Old' }, item: {
    ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, revision: '1', display: { title: 'Cached' }, links: [],
  } }];
  h.link.readDeviceList.mockReturnValue(new Promise(() => {}));
  h.snapshot.mockResolvedValue({ home: [], items: { teammates: h.list.items }, read: {} });
  h.list.isOnline.mockReturnValue(false);
  await render();
  expect(result.items).toHaveLength(1); expect(result.loading).toBe(true);
  expect(result.authoritative).toBe(false); expect(result.isOnline(h.list.items[0].host)).toBe(false);
  h.revoked = new Set(['old']); await render();
  expect(result.items).toEqual([]);
});

it('exposes only computers whose manifest advertises group chats, keeping them through a failed read', async () => {
  const manifest = (groups: boolean) => ({ protocolVersion: 1, collections: [
    { id: 'teammates', title: "Buddies", resourceKind: 'bot', placement: 'home-scope' },
    ...(groups ? [{ id: 'bot-groups', title: 'Group Chats', resourceKind: 'bot-group' }] : []),
  ] });
  h.link.invoke.mockImplementation(async (deviceId) => manifest(deviceId === 'new'));
  await render();
  expect(result.groupTargets).toEqual([{ deviceId: 'new', deviceName: 'Unnamed computer (1)' }]);
  h.link.invoke.mockImplementation(async (deviceId) => { if (deviceId === 'new') throw new Error('timeout'); return manifest(false); });
  h.link.connectionEpoch++; await render();
  expect(result.groupTargets.map((host) => host.deviceId)).toEqual(['new']);
  h.link.invoke.mockImplementation(async () => manifest(false));
  h.link.connectionEpoch++; await render();
  expect(result.groupTargets).toEqual([]);
});

it('publishes a discovered teammate host without waiting for an unrelated manifest', async () => {
  let finish!: (value: unknown) => void;
  h.link.invoke.mockImplementation(async device => device === 'old'
    ? { protocolVersion: 1, collections: [{ id: 'teammates', resourceKind: 'bot', title: "Buddies", placement: 'home-scope' }] }
    : new Promise(resolve => { finish = resolve; }));
  await render();
  expect(result.targets.map(host => host.deviceId)).toEqual(['old']);
  expect(result.authoritative).toBe(false);
  await act(async () => finish({ protocolVersion: 1, collections: [] }));
  expect(result.targets.map(host => host.deviceId)).toEqual(['old']);
  expect(result.authoritative).toBe(true);
});

it.each(['add', 'remove'] as const)('retains a completed capability update (%s) when leaving Home interrupts a sibling manifest', async update => {
  const manifest = { protocolVersion: 1, collections: [
    { id: 'teammates', resourceKind: 'bot', title: 'Buddies', placement: 'home-scope', actions: [{ id: 'open-create', label: 'Create' }] },
    { id: 'bot-groups', resourceKind: 'bot-group', title: 'Groups' },
  ] };
  const empty = { protocolVersion: 1, collections: [] };
  if (update === 'remove') {
    h.link.invoke.mockImplementation(async device => device === 'old' ? manifest : empty);
    await render();
    expect(result.createTargets.map(host => host.deviceId)).toEqual(['old']);
    expect(result.groupTargets.map(host => host.deviceId)).toEqual(['old']);
    h.link.availabilityVersion++;
  }
  let finishInterrupted!: (value: unknown) => void;
  h.link.invoke.mockImplementation(async device => device === 'old'
    ? (update === 'add' ? manifest : empty) : new Promise(resolve => { finishInterrupted = resolve; }));
  await render();
  const expected = update === 'add' ? ['old'] : [];
  expect(result.targets.map(host => host.deviceId)).toEqual(expected);
  expect(result.authoritative).toBe(false);

  await render(false);
  h.link.invoke.mockClear();
  h.link.invoke.mockResolvedValue(empty);
  await render();
  await act(async () => finishInterrupted(manifest));

  expect(h.link.invoke.mock.calls.map(([device]) => device)).toEqual(['new']);
  expect(result.createTargets.map(host => host.deviceId)).toEqual(expected);
  expect(result.groupTargets.map(host => host.deviceId)).toEqual(expected);
  expect(result.authoritative).toBe(true);
});

it('retries only failed manifests while preserving healthy capabilities and stable list targets', async () => {
  vi.useFakeTimers();
  h.link.invoke.mockImplementation(async device => {
    if (device === 'new') throw new Error('INVOKE_TIMEOUT');
    return { protocolVersion: 1, collections: [
      { id: 'teammates', title: "Buddies", resourceKind: 'bot', placement: 'home-scope', actions: [{ id: 'open-create', label: 'Create' }] },
      { id: 'bot-groups', title: 'Groups', resourceKind: 'bot-group' },
    ] };
  });
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(7750));
  const stableTargets = result.targets;
  expect(h.link.openLink.mock.calls.filter(([device]) => device === 'old')).toHaveLength(1);
  const before = h.link.openLink.mock.calls.length;
  h.link.invoke.mockImplementation(async device => device === 'new'
    ? { protocolVersion: 1, collections: [] }
    : { protocolVersion: 1, collections: [
      { id: 'teammates', title: "Buddies", resourceKind: 'bot', placement: 'home-scope', actions: [{ id: 'open-create', label: 'Create' }] },
      { id: 'bot-groups', title: 'Groups', resourceKind: 'bot-group' },
    ] });
  await act(async () => vi.advanceTimersByTimeAsync(900));
  expect(h.link.openLink.mock.calls.slice(before)).toEqual([['new']]);
  expect(result.targets).toBe(stableTargets);
  expect(h.link.openLink.mock.calls.filter(([device]) => device === 'old')).toHaveLength(1);
  expect(result.createTargets.map(host => host.deviceId)).toEqual(['old']);
  expect(result.groupTargets.map(host => host.deviceId)).toEqual(['old']);
  const recovered = h.link.openLink.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(h.link.openLink).toHaveBeenCalledTimes(recovered);
});

it('does not restore a removed capability from cached rows on a sibling retry', async () => {
  vi.useFakeTimers();
  const cached = { key: 'old:bot', host: { deviceId: 'old', deviceName: 'Old' }, item: {
    ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, revision: '1', display: { title: 'Cached' }, links: [],
  } };
  h.snapshot.mockResolvedValue({ home: [], items: { teammates: [cached] }, read: {} });
  h.list.items = [cached];
  h.link.invoke.mockImplementation(async device => {
    if (device === 'new') throw new Error('INVOKE_TIMEOUT');
    return { protocolVersion: 1, collections: [] };
  });
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(7750));
  expect(result.targets).toEqual([]); expect(result.items).toEqual([]);
  const before = h.link.openLink.mock.calls.length;
  h.link.invoke.mockResolvedValue({ protocolVersion: 1, collections: [] });
  await act(async () => vi.advanceTimersByTimeAsync(900));
  expect(h.link.openLink.mock.calls.slice(before)).toEqual([['new']]);
  expect(result.targets).toEqual([]); expect(result.items).toEqual([]);
});

it('ignores relay/direct path presenceVersion bumps when availabilityVersion is unchanged', async () => {
  await render();
  expect(h.link.readDeviceList).toHaveBeenCalledTimes(1);
  expect(h.link.invoke).toHaveBeenCalledTimes(2);
  h.link.presenceVersion += 1;
  await render();
  expect(h.link.readDeviceList).toHaveBeenCalledTimes(1);
  expect(h.link.invoke).toHaveBeenCalledTimes(2);
  h.link.availabilityVersion += 1;
  await render();
  expect(h.link.readDeviceList).toHaveBeenCalledTimes(2);
});

it('retains in-memory teammates if the disk capability read stalls', async () => {
  vi.useFakeTimers();
  const { readRemoteCollectionCache, writeRemoteCollectionCache } = await import('@/device-link/remoteResourceAvailability');
  const cached = { key: 'old:bot', host: { deviceId: 'old', deviceName: 'Old' }, item: {
    ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, revision: '1', display: { title: 'Cached' }, links: [],
  } };
  readRemoteCollectionCache('owner:1', 'teammates');
  writeRemoteCollectionCache('owner:1', 'teammates', [cached]);
  h.list.items = [cached];
  h.snapshot.mockReturnValue(new Promise(() => {}));
  h.link.readDeviceList.mockReturnValue(new Promise(() => {}));
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(result.targets.map(host => host.deviceId)).toEqual(['old']);
  expect(result.items).toEqual([cached]);
  expect(result.loading).toBe(true);
});

it('keeps every cached roster host in the list targets while a partial home manifest catches up', async () => {
  const hosts = ['old', 'new'].map(deviceId => ({ deviceId, deviceName: deviceId }));
  const rows = hosts.map(host => ({ key: host.deviceId, host, item: {
    ref: { collectionId: 'teammates', kind: 'bot', id: host.deviceId }, revision: '1', display: { title: host.deviceId }, links: [],
  } }));
  h.snapshot.mockResolvedValue({ home: [{ id: 'teammates', title: "Buddies", resourceKind: 'bot', placement: 'home-scope', targets: [hosts[0]] }],
    items: { teammates: rows }, read: {} });
  h.list.items = rows;
  let finish!: (value: unknown) => void;
  h.link.invoke.mockImplementation(async device => device === 'old'
    ? { protocolVersion: 1, collections: [{ id: 'teammates', title: "Buddies", resourceKind: 'bot', placement: 'home-scope' }] }
    : new Promise(resolve => { finish = resolve; }));
  await render();
  expect(result.targets.map(host => host.deviceId)).toEqual(['old', 'new']);
  expect(result.items).toEqual(rows);
  await act(async () => finish({ protocolVersion: 1, collections: [] }));
  expect(result.targets.map(host => host.deviceId)).toEqual(['old']);
  expect(result.items).toEqual([rows[0]]);
});

it('reuses discovered hosts through 20 switches, with explicit, expired and reconnect refreshes', async () => {
  vi.useFakeTimers(); await render();
  const groups = result.groupTargets;
  for (let n = 0; n < 20; n++) { await render(false); await render(true); }
  expect(h.link.readDeviceList).toHaveBeenCalledTimes(1);
  expect(h.link.invoke).toHaveBeenCalledTimes(2);
  expect(result.groupTargets).toBe(groups);
  await act(async () => result.refresh());
  expect(h.link.invoke).toHaveBeenCalledTimes(4);
  const directoryReads = h.link.readDeviceList.mock.calls.length;
  await render(false); await act(async () => vi.advanceTimersByTimeAsync(30001)); await render(true);
  expect(h.link.readDeviceList).toHaveBeenCalledTimes(directoryReads + 1);
  expect(h.link.invoke).toHaveBeenCalledTimes(4);
  expect(result.groupTargets).toEqual(groups);
  await render(false); await act(async () => vi.advanceTimersByTimeAsync(REMOTE_MANIFEST_REUSE_MS)); await render(true);
  expect(h.link.invoke).toHaveBeenCalledTimes(6);
  h.link.connectionEpoch++; await render();
  expect(h.link.invoke).toHaveBeenCalledTimes(8);
});

it('reuses validated healthy hosts on Home focus return when one sibling manifest fails', async () => {
  vi.useFakeTimers();
  h.link.invoke.mockImplementation(async device => {
    if (device === 'new') throw new Error('INVOKE_TIMEOUT');
    return { protocolVersion: 1, collections: [
      { id: 'teammates', title: 'Buddies', resourceKind: 'bot', placement: 'home-scope', actions: [{ id: 'open-create', label: 'Create' }] },
      { id: 'bot-groups', title: 'Groups', resourceKind: 'bot-group' },
    ] };
  });
  await render(true);
  await act(async () => vi.advanceTimersByTimeAsync(7750));
  const oldCallsAfterFirst = h.link.invoke.mock.calls.filter(([device]) => device === 'old').length;
  const newCallsAfterFirst = h.link.invoke.mock.calls.filter(([device]) => device === 'new').length;
  expect(oldCallsAfterFirst).toBe(1);
  expect(result.targets.map(host => host.deviceId)).toEqual(['old']);
  expect(result.createTargets.map(host => host.deviceId)).toEqual(['old']);
  expect(result.groupTargets.map(host => host.deviceId)).toEqual(['old']);

  await render(false);
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  await render(true);
  await act(async () => vi.advanceTimersByTimeAsync(7750));
  expect(h.link.invoke.mock.calls.filter(([device]) => device === 'old')).toHaveLength(oldCallsAfterFirst);
  expect(h.link.invoke.mock.calls.filter(([device]) => device === 'new').length).toBeGreaterThan(newCallsAfterFirst);
  expect(result.targets.map(host => host.deviceId)).toEqual(['old']);
  expect(result.createTargets.map(host => host.deviceId)).toEqual(['old']);
  expect(result.groupTargets.map(host => host.deviceId)).toEqual(['old']);

  await act(async () => { void result.refresh(); });
  await act(async () => vi.advanceTimersByTimeAsync(7750));
  expect(h.link.invoke.mock.calls.filter(([device]) => device === 'old')).toHaveLength(oldCallsAfterFirst + 1);
});

it.each(['unsupported', 'unusable'] as const)('reuses a completed %s manifest without restoring removed capabilities', async outcome => {
  const empty = { protocolVersion: 1, collections: [] };
  h.link.invoke.mockImplementation(async device => device === 'new' ? empty : { protocolVersion: 1, collections: [
    { id: 'teammates', title: 'Buddies', resourceKind: 'bot', placement: 'home-scope', actions: [{ id: 'open-create', label: 'Create' }] },
    { id: 'bot-groups', title: 'Groups', resourceKind: 'bot-group' },
  ] });
  await render();
  expect(result.createTargets.map(host => host.deviceId)).toEqual(['old']);
  expect(result.groupTargets.map(host => host.deviceId)).toEqual(['old']);

  await render(false);
  h.link.availabilityVersion++;
  h.link.invoke.mockImplementation(async device => {
    if (device === 'new') throw new Error('manifest read failed');
    if (outcome === 'unsupported') throw Object.assign(new Error('old desktop'), { code: 'CHANNEL_NOT_ALLOWED' });
    return null;
  });
  await render();
  await render(false);
  h.link.invoke.mockClear();
  await render();

  expect(h.link.invoke.mock.calls.map(([device]) => device)).toEqual(['new']);
  expect(result.targets).toEqual([]);
  expect(result.createTargets).toEqual([]);
  expect(result.groupTargets).toEqual([]);
  expect(result.error).toContain('manifest read failed');

  h.link.invoke.mockClear();
  await act(async () => result.refresh());
  expect(h.link.invoke.mock.calls.map(([device]) => device)).toEqual(['old', 'new']);
});

it('re-queries only the device whose presence epoch changed when per-device presence epochs are available', async () => {
  const epochs: Record<string, number> = { old: 1, new: 1 };
  const linkWithEpochs = h.link as typeof h.link & { getDevicePresenceEpoch?: (deviceId: string) => number };
  linkWithEpochs.getDevicePresenceEpoch = (deviceId: string) => epochs[deviceId] ?? 0;
  try {
    await render();
    expect(h.link.invoke.mock.calls.map(([device]) => device)).toEqual(['old', 'new']);
    h.link.invoke.mockClear();

    epochs.new = 2;
    h.link.availabilityVersion += 1;
    await render();
    expect(h.link.invoke.mock.calls.map(([device]) => device)).toEqual(['new']);
  } finally {
    delete linkWithEpochs.getDevicePresenceEpoch;
  }
});

it('reports hosts as pending during discovery unless explicitly offline or already online', async () => {
  const host = { deviceId: 'old', deviceName: 'Old' };
  let finishReadDevices!: (value: unknown) => void;
  h.list.isOnline.mockReturnValue(false);
  h.list.connectionState.mockReturnValue(null);
  h.list.isHostPending.mockReturnValue(false);
  h.link.readDeviceList.mockImplementation(() => new Promise(resolve => { finishReadDevices = resolve; }));
  await render();
  expect(result.isHostPending(host)).toBe(true);

  h.list.connectionState.mockReturnValue(false);
  await render();
  expect(result.isHostPending(host)).toBe(false);

  h.list.connectionState.mockReturnValue(true);
  await render();
  expect(result.isHostPending(host)).toBe(true);

  await act(async () => finishReadDevices({
    devices: [{ device: { deviceId: 'old', name: 'Old' }, canOpen: true, state: 'online' }],
  }));
  expect(result.isHostPending(host)).toBe(false);

  h.list.isHostPending.mockReturnValue(true);
  await render();
  expect(result.isHostPending(host)).toBe(true);

  h.list.isOnline.mockReturnValue(true);
  await render();
  expect(result.isHostPending(host)).toBe(false);
});

it('keeps hosts pending during bounded auto-recovery retries for transient directory or manifest failures', async () => {
  vi.useFakeTimers();
  const host = { deviceId: 'mac', deviceName: 'Mac' };
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  h.link.readDeviceList.mockRejectedValue(new Error('[DEVICE_UNRESPONSIVE] fast fail'));
  await render();
  expect(result.isHostPending(host)).toBe(true);

  h.list.connectionState.mockReturnValue(false);
  await render();
  expect(result.isHostPending(host)).toBe(false);

  h.list.connectionState.mockReturnValue(null);
  await render();
  expect(result.isHostPending(host)).toBe(true);

  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS - 1));
  expect(result.isHostPending(host)).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(result.isHostPending(host)).toBe(false);

  h.link.connectionEpoch += 1;
  h.link.readDeviceList.mockResolvedValue({ devices: [], stale: true });
  await render();
  expect(result.isHostPending(host)).toBe(true);
  h.link.readDeviceList.mockResolvedValue({
    devices: [{ device: { deviceId: 'mac', name: 'Mac' }, canOpen: true, state: 'online' }],
  });
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(result.targets.map(target => target.deviceId)).toEqual(['mac']);
  expect(result.isHostPending(host)).toBe(false);
});

it('keeps hosts pending across foreground return until the new discovery round settles', async () => {
  const host = { deviceId: 'old', deviceName: 'Old' };
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  await render();
  expect(result.isHostPending(host)).toBe(false);

  let finishResumeRead!: (value: unknown) => void;
  h.link.readDeviceList.mockImplementation(() => new Promise(resolve => { finishResumeRead = resolve; }));
  await act(async () => {
    h.app.state = 'background';
    h.app.listeners.forEach(listener => listener('background'));
  });
  await act(async () => {
    h.app.state = 'active';
    h.app.listeners.forEach(listener => listener('active'));
  });
  expect(result.isHostPending(host)).toBe(true);

  await act(async () => finishResumeRead({
    devices: [{ device: { deviceId: 'old', name: 'Old' }, canOpen: true, state: 'online' }],
  }));
  expect(result.isHostPending(host)).toBe(false);
});

it('settles foreground pending cleanly when background and active arrive in a single React batch', async () => {
  const host = { deviceId: 'cloud-home', deviceName: 'Cloud Home' };
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  await render();
  expect(result.isHostPending(host)).toBe(false);

  h.link.readDeviceList.mockResolvedValue({ devices: [] });
  await act(async () => {
    h.app.state = 'background';
    h.app.listeners.forEach(listener => listener('background'));
    h.app.state = 'active';
    h.app.listeners.forEach(listener => listener('active'));
  });
  expect(result.isHostPending(host)).toBe(false);
});

it('keeps an already-settled absent home host non-pending while an unrelated host retries its manifest', async () => {
  vi.useFakeTimers();
  const absentHome = { deviceId: 'cloud-home', deviceName: 'Cloud Home' };
  const failingOther = { deviceId: 'other-pc', deviceName: 'Other PC' };
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  h.link.readDeviceList.mockResolvedValue({
    devices: [{ device: { deviceId: 'other-pc', name: 'Other PC' }, canOpen: true, state: 'online' }],
  });
  h.link.invoke.mockRejectedValue(new Error('[DEVICE_UNRESPONSIVE] fast fail'));

  await render();
  expect(result.isHostPending(failingOther)).toBe(true);
  expect(result.isHostPending(absentHome)).toBe(false);

  let finishRetryManifest!: (value: unknown) => void;
  h.link.invoke.mockImplementation(() => new Promise(resolve => { finishRetryManifest = resolve; }));
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(result.isHostPending(failingOther)).toBe(true);
  expect(result.isHostPending(absentHome)).toBe(false);

  await act(async () => finishRetryManifest({ protocolVersion: 1, collections: [] }));
  expect(result.isHostPending(absentHome)).toBe(false);
});

it('tracks recovery pending deadlines per host so an expired host does not cut short another host in the same epoch', async () => {
  vi.useFakeTimers();
  const hostA = { deviceId: 'host-a', deviceName: 'Host A' };
  const hostB = { deviceId: 'host-b', deviceName: 'Host B' };
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  h.link.readDeviceList.mockResolvedValue({
    devices: [{ device: { deviceId: 'host-a', name: 'Host A' }, canOpen: true, state: 'online' }],
  });
  h.link.invoke.mockRejectedValue(new Error('[DEVICE_UNRESPONSIVE] fast fail'));

  await render();
  expect(result.isHostPending(hostA)).toBe(true);

  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS));
  expect(result.isHostPending(hostA)).toBe(false);

  h.link.readDeviceList.mockResolvedValue({
    devices: [
      { device: { deviceId: 'host-a', name: 'Host A' }, canOpen: true, state: 'online' },
      { device: { deviceId: 'host-b', name: 'Host B' }, canOpen: true, state: 'online' },
    ],
  });
  h.link.availabilityVersion += 1;
  await render();
  expect(result.isHostPending(hostA)).toBe(false);
  expect(result.isHostPending(hostB)).toBe(true);

  h.link.invoke.mockImplementation(async (device) => {
    if (device === 'host-b') {
      return {
        protocolVersion: 1,
        collections: [{ id: 'teammates', title: 'Buddies', resourceKind: 'bot', placement: 'home-scope' }],
      };
    }
    throw new Error('[DEVICE_UNRESPONSIVE] fast fail');
  });
  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS - 1));
  expect(result.targets.map(target => target.deviceId)).toEqual(['host-b']);
  expect(result.isHostPending(hostA)).toBe(false);
  expect(result.isHostPending(hostB)).toBe(false);
});

it('retries a provisional directory even when another host has a non-retryable manifest error and probes newly appeared hosts', async () => {
  vi.useFakeTimers();
  const mainMac = { deviceId: 'main-mac', deviceName: 'Main Mac' };
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  h.link.readDeviceList.mockResolvedValueOnce({
    devices: [{ device: { deviceId: 'other-pc', name: 'Other PC' }, canOpen: true, state: 'online' }],
    partial: true,
  });
  h.link.invoke.mockImplementation(async (device) => {
    if (device === 'other-pc') throw new Error('manifest read failed');
    return {
      protocolVersion: 1,
      collections: [{ id: 'teammates', title: 'Buddies', resourceKind: 'bot', placement: 'home-scope' }],
    };
  });

  await render();
  expect(result.isHostPending(mainMac)).toBe(true);
  const otherPcInvokesAfterFirst = h.link.invoke.mock.calls.filter(([device]) => device === 'other-pc').length;

  h.link.readDeviceList.mockResolvedValue({
    devices: [
      { device: { deviceId: 'other-pc', name: 'Other PC' }, canOpen: true, state: 'online' },
      { device: { deviceId: 'main-mac', name: 'Main Mac' }, canOpen: true, state: 'online' },
    ],
  });
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(result.targets.map(target => target.deviceId)).toEqual(['main-mac']);
  expect(result.isHostPending(mainMac)).toBe(false);
  expect(h.link.invoke.mock.calls.filter(([device]) => device === 'other-pc')).toHaveLength(otherPcInvokesAfterFirst);
});

it('keeps a newly discovered host pending via list layer even after provisional directory recovery has expired', async () => {
  vi.useFakeTimers();
  const mainMac = { deviceId: 'main-mac', deviceName: 'Main Mac' };
  const absentMac = { deviceId: 'absent-mac', deviceName: 'Absent Mac' };
  const listPendingHosts = new Set<string>();
  const listOnlineHosts = new Set<string>();
  h.list.isOnline.mockImplementation((host) => Boolean(host && listOnlineHosts.has(host.deviceId)));
  h.list.isHostPending.mockImplementation((host) => Boolean(host && listPendingHosts.has(host.deviceId)));
  h.link.readDeviceList.mockResolvedValue({ devices: [], partial: true });

  await render();
  expect(result.isHostPending(mainMac)).toBe(true);
  expect(result.isHostPending(absentMac)).toBe(true);

  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS));
  expect(result.isHostPending(mainMac)).toBe(false);
  expect(result.isHostPending(absentMac)).toBe(false);

  listPendingHosts.add('main-mac');
  let resolveMainManifest!: (value: unknown) => void;
  h.link.invoke.mockImplementation((device) => device === 'main-mac'
    ? new Promise(resolve => { resolveMainManifest = resolve; })
    : Promise.resolve({ protocolVersion: 1, collections: [] }));
  h.link.readDeviceList.mockResolvedValue({
    devices: [{ device: { deviceId: 'main-mac', name: 'Main Mac' }, canOpen: true, state: 'online' }],
    partial: true,
  });
  await act(async () => vi.advanceTimersByTimeAsync(8_000));
  expect(result.targets).toEqual([]);
  expect(result.isHostPending(mainMac)).toBe(true);
  expect(result.isHostPending(absentMac)).toBe(false);

  await act(async () => resolveMainManifest({
    protocolVersion: 1,
    collections: [{ id: 'teammates', title: 'Buddies', resourceKind: 'bot', placement: 'home-scope' }],
  }));
  expect(result.targets.map(target => target.deviceId)).toEqual(['main-mac']);
  expect(result.isHostPending(mainMac)).toBe(true);
  expect(result.isHostPending(absentMac)).toBe(false);

  listPendingHosts.delete('main-mac');
  listOnlineHosts.add('main-mac');
  await render();
  expect(result.isOnline(mainMac)).toBe(true);
  expect(result.isHostPending(mainMac)).toBe(false);
  expect(result.isHostPending(absentMac)).toBe(false);
});

it('pauses recovery deadlines during inactive intervals and resumes cleanly on active return', async () => {
  vi.useFakeTimers();
  const host = { deviceId: 'old', deviceName: 'Old' };
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  h.link.readDeviceList.mockResolvedValue({
    devices: [{ device: { deviceId: 'old', name: 'Old' }, canOpen: true, state: 'online' }],
  });
  h.link.invoke.mockRejectedValue(new Error('[DEVICE_UNRESPONSIVE] fast fail'));

  await render();
  expect(result.isHostPending(host)).toBe(true);

  await act(async () => {
    h.app.state = 'inactive';
    h.app.listeners.forEach(listener => listener('inactive'));
  });
  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS * 2));

  let finishResumeRead!: (value: unknown) => void;
  h.link.readDeviceList.mockImplementation(() => new Promise(resolve => { finishResumeRead = resolve; }));
  await act(async () => {
    h.app.state = 'active';
    h.app.listeners.forEach(listener => listener('active'));
  });
  expect(result.isHostPending(host)).toBe(true);

  await act(async () => finishResumeRead({ devices: [] }));
  expect(result.isHostPending(host)).toBe(false);
});

it('re-probes a previously validated host if a provisional directory omits it before a later complete directory includes it again', async () => {
  vi.useFakeTimers();
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  h.link.readDeviceList
    .mockResolvedValueOnce({
      devices: [{ device: { deviceId: 'host-a', name: 'Host A' }, canOpen: true, state: 'online' }],
      partial: true,
    })
    .mockResolvedValueOnce({ devices: [], partial: true })
    .mockResolvedValue({
      devices: [{ device: { deviceId: 'host-a', name: 'Host A' }, canOpen: true, state: 'online' }],
    });
  h.link.invoke.mockResolvedValue({
    protocolVersion: 1,
    collections: [{ id: 'teammates', title: 'Buddies', resourceKind: 'bot', placement: 'home-scope' }],
  });

  await render();
  expect(result.targets.map(target => target.deviceId)).toEqual(['host-a']);

  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(result.targets).toEqual([]);

  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(result.targets.map(target => target.deviceId)).toEqual(['host-a']);
  expect(h.link.invoke.mock.calls.filter(([device]) => device === 'host-a')).toHaveLength(2);
});

it('hands an expired host over to list.isHostPending as soon as its manifest succeeds even while another host is still retrying', async () => {
  vi.useFakeTimers();
  const hostA = { deviceId: 'host-a', deviceName: 'Host A' };
  const hostB = { deviceId: 'host-b', deviceName: 'Host B' };
  const listPendingHosts = new Set<string>();
  const listOnlineHosts = new Set<string>();
  h.list.isOnline.mockImplementation((host) => Boolean(host && listOnlineHosts.has(host.deviceId)));
  h.list.isHostPending.mockImplementation((host) => Boolean(host && listPendingHosts.has(host.deviceId)));
  h.link.readDeviceList.mockResolvedValue({
    devices: [
      { device: { deviceId: 'host-a', name: 'Host A' }, canOpen: true, state: 'online' },
      { device: { deviceId: 'host-b', name: 'Host B' }, canOpen: true, state: 'online' },
    ],
  });
  h.link.invoke.mockRejectedValue(new Error('[DEVICE_UNRESPONSIVE] fast fail'));

  await render();
  expect(result.isHostPending(hostA)).toBe(true);
  expect(result.isHostPending(hostB)).toBe(true);

  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS));
  expect(result.isHostPending(hostA)).toBe(false);
  expect(result.isHostPending(hostB)).toBe(false);

  listPendingHosts.add('host-a');
  let resolveHostB!: (value: unknown) => void;
  h.link.invoke.mockImplementation((device) => {
    if (device === 'host-a') {
      return Promise.resolve({
        protocolVersion: 1,
        collections: [{ id: 'teammates', title: 'Buddies', resourceKind: 'bot', placement: 'home-scope' }],
      });
    }
    return new Promise(resolve => { resolveHostB = resolve; });
  });

  await act(async () => vi.advanceTimersByTimeAsync(8_000));
  expect(result.targets.map(target => target.deviceId)).toEqual(['host-a']);
  expect(result.isHostPending(hostA)).toBe(true);
  expect(result.isHostPending(hostB)).toBe(false);

  listPendingHosts.delete('host-a');
  listOnlineHosts.add('host-a');
  await render();
  expect(result.isOnline(hostA)).toBe(true);
  expect(result.isHostPending(hostA)).toBe(false);

  await act(async () => resolveHostB({ protocolVersion: 1, collections: [] }));
  expect(result.isOnline(hostA)).toBe(true);
  expect(result.isHostPending(hostB)).toBe(false);
});

it('does not re-probe a host with a non-retryable manifest error while another host auto-retries', async () => {
  vi.useFakeTimers();
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  h.link.readDeviceList.mockResolvedValue({
    devices: [
      { device: { deviceId: 'host-a', name: 'Host A' }, canOpen: true, state: 'online' },
      { device: { deviceId: 'host-b', name: 'Host B' }, canOpen: true, state: 'online' },
    ],
  });
  h.link.invoke.mockImplementation(async (device) => {
    if (device === 'host-a') throw new Error('[DEVICE_UNRESPONSIVE] fast fail');
    throw new Error('manifest read failed');
  });

  await render();
  const hostAInvokesAfterFirst = h.link.invoke.mock.calls.filter(([device]) => device === 'host-a').length;
  const hostBOpenLinksAfterFirst = h.link.openLink.mock.calls.filter(([device]) => device === 'host-b').length;
  const hostBInvokesAfterFirst = h.link.invoke.mock.calls.filter(([device]) => device === 'host-b').length;
  expect(hostBOpenLinksAfterFirst).toBe(1);
  expect(hostBInvokesAfterFirst).toBe(1);

  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(h.link.invoke.mock.calls.filter(([device]) => device === 'host-a').length).toBeGreaterThan(hostAInvokesAfterFirst);
  expect(h.link.openLink.mock.calls.filter(([device]) => device === 'host-b')).toHaveLength(hostBOpenLinksAfterFirst);
  expect(h.link.invoke.mock.calls.filter(([device]) => device === 'host-b')).toHaveLength(hostBInvokesAfterFirst);

  h.link.invoke.mockImplementation(async (device) => {
    if (device === 'host-a') {
      return {
        protocolVersion: 1,
        collections: [{ id: 'teammates', title: 'Buddies', resourceKind: 'bot', placement: 'home-scope' }],
      };
    }
    throw new Error('manifest read failed');
  });
  await act(async () => vi.advanceTimersByTimeAsync(4_000));
  expect(result.targets.map(target => target.deviceId)).toEqual(['host-a']);
  expect(h.link.openLink.mock.calls.filter(([device]) => device === 'host-b')).toHaveLength(hostBOpenLinksAfterFirst);
  expect(h.link.invoke.mock.calls.filter(([device]) => device === 'host-b')).toHaveLength(hostBInvokesAfterFirst);

  await render(false);
  await render(true);
  expect(h.link.invoke.mock.calls.filter(([device]) => device === 'host-b').length).toBe(hostBInvokesAfterFirst + 1);
});

it('probes newly appeared hosts when retrying a provisional directory alongside a retryable manifest failure', async () => {
  vi.useFakeTimers();
  const mainMac = { deviceId: 'main-mac', deviceName: 'Main Mac' };
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  h.link.readDeviceList.mockResolvedValueOnce({
    devices: [{ device: { deviceId: 'other-pc', name: 'Other PC' }, canOpen: true, state: 'online' }],
    partial: true,
  });
  h.link.invoke.mockImplementation(async (device) => {
    if (device === 'other-pc') throw new Error('[DEVICE_UNRESPONSIVE] fast fail');
    return {
      protocolVersion: 1,
      collections: [{ id: 'teammates', title: 'Buddies', resourceKind: 'bot', placement: 'home-scope' }],
    };
  });

  await render();
  expect(result.isHostPending(mainMac)).toBe(true);

  h.link.readDeviceList.mockResolvedValue({
    devices: [
      { device: { deviceId: 'other-pc', name: 'Other PC' }, canOpen: true, state: 'online' },
      { device: { deviceId: 'main-mac', name: 'Main Mac' }, canOpen: true, state: 'online' },
    ],
  });
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(result.targets.map(target => target.deviceId)).toEqual(['main-mac']);
  expect(result.isHostPending(mainMac)).toBe(false);
});

it('starts a failed host recovery deadline immediately and expires it independently while a slow sibling manifest stays pending past 5s', async () => {
  vi.useFakeTimers();
  const hostA = { deviceId: 'host-a', deviceName: 'Host A' };
  const hostB = { deviceId: 'host-b', deviceName: 'Host B' };
  let resolveHostB!: (value: unknown) => void;
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  h.link.readDeviceList.mockResolvedValue({
    devices: [
      { device: { deviceId: 'host-a', name: 'Host A' }, canOpen: true, state: 'online' },
      { device: { deviceId: 'host-b', name: 'Host B' }, canOpen: true, state: 'online' },
    ],
  });
  h.link.invoke.mockImplementation((device) => {
    if (device === 'host-a') return Promise.reject(new Error('[DEVICE_UNRESPONSIVE] fast fail'));
    return new Promise((resolve) => { resolveHostB = resolve; });
  });

  await render();
  expect(result.isHostPending(hostA)).toBe(true);
  expect(result.isHostPending(hostB)).toBe(true);

  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS - 1));
  expect(result.isHostPending(hostA)).toBe(true);
  expect(result.isHostPending(hostB)).toBe(true);

  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(result.isHostPending(hostA)).toBe(false);
  expect(result.isHostPending(hostB)).toBe(true);

  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(result.isHostPending(hostA)).toBe(false);
  expect(result.isHostPending(hostB)).toBe(true);

  await act(async () => resolveHostB({
    protocolVersion: 1,
    collections: [{ id: 'teammates', title: 'Buddies', resourceKind: 'bot', placement: 'home-scope' }],
  }));
  expect(result.targets.map(target => target.deviceId)).toEqual(['host-b']);
  expect(result.isHostPending(hostA)).toBe(false);
  expect(result.isHostPending(hostB)).toBe(false);
});

it('settles a non-retryable manifest failure immediately and expires provisional directory recovery independently while a slow sibling stays pending', async () => {
  vi.useFakeTimers();
  const hostA = { deviceId: 'host-a', deviceName: 'Host A' };
  const hostB = { deviceId: 'host-b', deviceName: 'Host B' };
  const absentC = { deviceId: 'host-c', deviceName: 'Host C' };
  let resolveHostB!: (value: unknown) => void;
  h.list.isOnline.mockReturnValue(false);
  h.list.isHostPending.mockReturnValue(false);
  h.link.readDeviceList.mockResolvedValue({
    devices: [
      { device: { deviceId: 'host-a', name: 'Host A' }, canOpen: true, state: 'online' },
      { device: { deviceId: 'host-b', name: 'Host B' }, canOpen: true, state: 'online' },
    ],
    partial: true,
  });
  h.link.invoke.mockImplementation((device) => {
    if (device === 'host-a') return Promise.reject(new Error('manifest read failed'));
    return new Promise((resolve) => { resolveHostB = resolve; });
  });

  await render();
  expect(result.isHostPending(hostA)).toBe(false);
  expect(result.isHostPending(hostB)).toBe(true);
  expect(result.isHostPending(absentC)).toBe(true);

  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS));
  expect(result.isHostPending(hostA)).toBe(false);
  expect(result.isHostPending(absentC)).toBe(false);
  expect(result.isHostPending(hostB)).toBe(true);

  await act(async () => resolveHostB({ protocolVersion: 1, collections: [] }));
  expect(result.isHostPending(hostA)).toBe(false);
  expect(result.isHostPending(absentC)).toBe(false);
  expect(result.isHostPending(hostB)).toBe(false);
});
