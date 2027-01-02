// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostedRemoteCollectionItem, RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { REMOTE_RESOURCE_RECOVERY_PENDING_MS, REMOTE_RESOURCE_STARTUP_TIMEOUT_MS } from '@/device-link/remoteResourceAvailability';
const h = vi.hoisted(() => ({
  auth: { user: { id: 'owner' }, accountGeneration: 1 }, focused: true,
  link: { connectionEpoch: 1, status: 'online', presenceVersion: 1, getPresenceAvailability: vi.fn((_deviceId: string) => true as boolean | null),
    getSubscriptionIdentity: vi.fn(() => 1 as number | null), invoke: vi.fn(), openLink: vi.fn(), onRemoteResourceChanged: vi.fn((_listener: (deviceId: string, payload: { collectionId: string }) => void) => () => {}),
    subscribe: vi.fn<(owner: string, deviceId: string, topics: string[]) => Promise<void>>(async () => undefined), unsubscribe: vi.fn(async () => undefined) },
  app: { currentState: 'active', listeners: new Set<(state: string) => void>() },
  translation: { t: (key: string) => key, i18n: { language: 'en' } },
  list: vi.fn(), cached: [] as HostedRemoteCollectionItem[], persist: vi.fn(), snapshot: vi.fn(),
}));
vi.mock('react-native', () => ({ AppState: { get currentState() { return h.app.currentState; }, addEventListener: (_event: string, listener: (state: string) => void) => { h.app.listeners.add(listener); return { remove() { h.app.listeners.delete(listener); } }; } } }));
vi.mock('expo-router', async () => { const { useEffect } = await import('react'); return { useFocusEffect: (effect: () => void | (() => void)) => useEffect(() => h.focused ? effect() : undefined, [effect, h.focused]) }; });
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => h.translation }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/device-link/remoteStatus', async () => ({ ...await vi.importActual<typeof import('@/device-link/remoteStatus')>('@/device-link/remoteStatus'), formatRemoteError: (error: unknown) => String(error) }));
vi.mock('@/device-link/remoteResourceCache', () => ({
  readRemoteResourceSnapshot: h.snapshot, cacheRemoteResourceItems: h.persist,
  peekRemoteResourceSnapshot: () => undefined,
  subscribeRemoteResourceCache: () => () => {}, remoteResourceCacheRevision: () => 0,
}));
vi.mock('@/device-link/remoteResourceAvailability', async (original) => ({
  ...await original<typeof import('@/device-link/remoteResourceAvailability')>(), readRemoteCollectionCache: () => [], writeRemoteCollectionCache: () => {},
}));
vi.mock('@/device-link/remoteResources', async (original) => ({
  ...await original<typeof import('@/device-link/remoteResources')>(), listRemoteCollection: h.list,
}));
import { useRemoteResourceList } from '@/session/useRemoteResourceList';
import { botGroupViewTopic } from '@cindy/device-link';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const targets = [{ deviceId: 'mac', deviceName: 'Mac' }, { deviceId: 'pc', deviceName: 'PC' }];
const item = (id: string) => ({ ref: { collectionId: 'teammates', kind: 'bot', id }, display: { title: id, preview: 'Last real reply', lastReplyAt: 200 }, revision: '1', links: [] });
const cached = (host: RemoteResourceHostTarget, id: string): HostedRemoteCollectionItem => ({ key: `${host.deviceId}:${id}`, host, item: item(id) });
let root: Root | undefined;
let result: ReturnType<typeof useRemoteResourceList>;
function Probe({ enabled, collectionId, listTargets = targets }: {
  enabled: boolean;
  collectionId: string;
  listTargets?: readonly RemoteResourceHostTarget[];
}) {
  result = useRemoteResourceList(collectionId, listTargets, enabled); return null;
}
async function render(enabled = true, collectionId = 'teammates', listTargets: readonly RemoteResourceHostTarget[] = targets) {
  root ??= createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(Probe, { enabled, collectionId, listTargets })));
}
beforeEach(() => {
  vi.clearAllMocks(); h.app.currentState = 'active'; h.app.listeners.clear(); h.auth.accountGeneration = 1; h.auth.user.id = 'owner'; h.cached = []; h.focused = true;
  h.link.getSubscriptionIdentity.mockReturnValue(1); h.link.status = 'online'; h.link.connectionEpoch = 1; h.link.getPresenceAvailability.mockReturnValue(true);
  h.list.mockResolvedValue({ items: [] }); h.link.openLink.mockResolvedValue(undefined);
  h.snapshot.mockImplementation(async () => ({ home: [], items: { teammates: h.cached }, read: {} }));
});
afterEach(() => { act(() => root?.unmount()); root = undefined; vi.useRealTimers(); });
describe('shared real resource list', () => {
  it('re-registers focused topics after an account switch with the same hosts', async () => {
    await render(true, 'bot-groups');
    const before = h.link.subscribe.mock.calls.slice();
    h.auth.accountGeneration++;
    h.auth.user.id = 'next-owner';
    await render(true, 'bot-groups');
    const after = h.link.subscribe.mock.calls.slice(before.length);
    expect(before).toHaveLength(4);
    expect(after.map(call => call.slice(1))).toEqual(before.map(call => call.slice(1)));
    expect(after.map(call => call[0])).not.toEqual(before.map(call => call[0]));
    expect(h.link.unsubscribe.mock.calls).toEqual(expect.arrayContaining(before));
  });
  it('holds group list interest only during a focused foreground interval', async () => {
    vi.useFakeTimers();
    await render(true, 'bot-groups');
    const topic = botGroupViewTopic();
    const groupCalls = (calls: unknown[][]) => calls.filter(call => (call[2] as string[]).includes(topic));
    expect(groupCalls(h.link.subscribe.mock.calls).map(call => call[1])).toEqual(['mac', 'pc']);
    const reads = h.list.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(120_001); });
    expect(h.list).toHaveBeenCalledTimes(reads);
    await act(async () => { h.app.currentState = 'background'; h.app.listeners.forEach(fn => fn('background')); });
    expect(groupCalls(h.link.unsubscribe.mock.calls).map(call => call[1])).toEqual(['mac', 'pc']);
    h.focused = false; await render(true, 'bot-groups');
    await act(async () => { h.app.currentState = 'active'; h.app.listeners.forEach(fn => fn('active')); });
    expect(groupCalls(h.link.subscribe.mock.calls)).toHaveLength(2);
  });
  it('fills a slow disk shard after another computer replied, without reviving its deleted rows', async () => {
    vi.useFakeTimers();
    let finish!: (snapshot: unknown) => void;
    h.snapshot.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    h.list.mockImplementation(async (_invoke, host) => host.deviceId === 'mac'
      ? { items: [] } : new Promise(() => {}));
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    await act(async () => finish({ home: [], items: { teammates: [cached(targets[0], 'deleted'), cached(targets[1], 'saved-pc')] }, read: {} }));
    expect(result.items.map(row => row.item.ref.id)).toEqual(['saved-pc']);
    expect(result.isOnline(targets[1])).toBe(false);
  });
  it('keeps known offline computers without reporting a failed refresh and reads them on return', async () => {
    h.cached = [cached(targets[1], 'sleeping')];
    h.link.getPresenceAvailability.mockImplementation(id => id !== 'pc');
    h.list.mockResolvedValue({ items: [item('fresh')] });
    await render();
    expect(result.items.map(row => row.item.ref.id)).toEqual(['fresh', 'sleeping']);
    expect(result.error).toBeNull();
    expect(result.isOnline(targets[1])).toBe(false);
    expect(h.link.openLink.mock.calls.map(([id]) => id)).toEqual(['mac']);
    h.link.getPresenceAvailability.mockReturnValue(true);
    h.link.presenceVersion++;
    await render();
    expect(result.items.map(row => row.item.ref.id)).toEqual(['fresh', 'fresh']);
    expect(result.isOnline(targets[1])).toBe(true);
  });
  it('reconciles deletion from a successful host, retains a failed host as offline, and reports partial failures', async () => {
    h.cached = [cached(targets[0], 'deleted'), cached(targets[1], 'offline')];
    h.list.mockImplementation(async (_invoke, host) => {
      if (host.deviceId === 'pc') throw new Error('host unavailable');
      return { items: [item('fresh')] };
    });
    await render();
    expect(result.items.map((row) => row.item.ref.id)).toEqual(['fresh', 'offline']);
    expect(result.isOnline(targets[0])).toBe(true);
    expect(result.isOnline(targets[1])).toBe(false);
    expect(result.error).toContain('host unavailable');
    expect(h.persist).toHaveBeenCalledWith('owner', 'teammates', result.items);
  });
  it('attributes a partial resource-list failure to its source device', async () => {
    h.list.mockImplementation(async (_invoke, host) => {
      if (host.deviceId === 'pc') throw new Error('[CHANNEL_NOT_ALLOWED] legacy host');
      return { items: [] };
    });
    await render();
    expect(result.items).toEqual([]);
    expect(result.error).toContain('CHANNEL_NOT_ALLOWED');
    expect(result.errorForDevice('mac')).toBeNull();
    expect(result.errorForDevice('pc')).toContain('CHANNEL_NOT_ALLOWED');
  });
  it('bounds cache hydration and never resurrects stale entries when a late cache arrives after live deletion', async () => {
    vi.useFakeTimers();
    let finish!: (snapshot: unknown) => void;
    h.snapshot.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await render(); expect(h.list).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(h.list).toHaveBeenCalledTimes(2); expect(result.items).toEqual([]);
    await act(async () => finish({ items: { teammates: [cached(targets[0], 'deleted')] } }));
    expect(result.items).toEqual([]);
  });
  it('preserves the roster offline without claiming it can open or issuing requests', async () => {
    h.cached = [cached(targets[0], 'cached')]; h.link.status = 'offline';
    await render();
    expect(result.items[0].item.ref.id).toBe('cached');
    expect(result.isOnline(targets[0])).toBe(false);
    expect(h.list).not.toHaveBeenCalled();
    expect(result.loading).toBe(false);
    expect(result.error).toContain('devices.resources.hostOffline');
    expect(result.errorForDevice('mac')).toContain('devices.resources.hostOffline');
  });
  it('does not treat a malformed response as authoritative deletion', async () => {
    h.cached = [cached(targets[0], 'keep')]; h.list.mockResolvedValue({ unexpected: true });
    await render();
    expect(result.items[0].item.ref.id).toBe('keep');
    expect(result.error).toContain('devices.resources.loadFailed');
  });
  it('fences late old-account replies and never paints the old profile for the new account', async () => {
    let settle!: (value: unknown) => void;
    h.list.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    h.cached = [cached(targets[0], 'private')];
    await render();
    h.cached = []; h.auth.accountGeneration = 2; h.auth.user.id = 'next-owner';
    h.list.mockResolvedValue({ items: [] });
    await render();
    expect(result.items).toEqual([]);
    await act(async () => settle({ items: [item('old-account-reply')] }));
    expect(result.items).toEqual([]);
    expect(h.persist.mock.calls.some(([owner, , rows]) => owner === 'next-owner' && rows.some((row: HostedRemoteCollectionItem) => row.item.ref.id === 'old-account-reply'))).toBe(false);
  });
  it('refreshes from an offline cache after reconnect and cancels requests while the picker is closed', async () => {
    h.cached = [cached(targets[0], 'old')];
    await render(false); expect(h.list).not.toHaveBeenCalled();
    h.list.mockResolvedValue({ items: [item('new')] });
    await render(true);
    expect(result.items[0].item.ref.id).toBe('new');
    h.link.status = 'offline'; h.link.connectionEpoch = 2;
    await render(); expect(result.isOnline(targets[0])).toBe(false);
    h.link.status = 'online'; await render();
    expect(result.isOnline(targets[0])).toBe(true);
  });
});

it('waits for each host link before reading and recovers a failed handshake without losing cached items', async () => {
  h.cached = [cached(targets[0], 'cached')];
  let connect!: () => void;
  h.link.openLink.mockImplementation((deviceId: string) => deviceId === 'mac'
    ? new Promise<void>(resolve => { connect = resolve; }) : Promise.reject(new Error('handshake failed')));
  await render(); expect(h.list).not.toHaveBeenCalled();
  h.list.mockResolvedValue({ items: [item('fresh')] });
  await act(async () => connect());
  expect(h.list).toHaveBeenCalledTimes(1);
  expect(result.items.map(row => row.item.ref.id)).toEqual(['fresh']);
  expect(result.isOnline(targets[1])).toBe(false);
  h.link.openLink.mockResolvedValue(undefined); h.link.connectionEpoch++;
  await render();
  expect(result.isOnline(targets[1])).toBe(true);
});


it.each([false, true])('coalesces generation invalidations while reading and drains the latest roster (failed=%s)', async (failed) => {
  let settle!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  h.list.mockReturnValue(new Promise((resolve, fail) => { settle = resolve; reject = fail; }));
  await render();
  const notify = h.link.onRemoteResourceChanged.mock.calls.at(-1)![0];
  await act(async () => { for (let n = 0; n < 20; n++) notify('mac', { collectionId: 'teammates' }); });
  expect(h.list).toHaveBeenCalledTimes(2);
  h.list.mockResolvedValue({ items: [item('latest-final')] });
  await act(async () => failed ? reject(new Error('stale read failed')) : settle({ items: [item('old-phase')] }));
  expect(h.list).toHaveBeenCalledTimes(4);
  expect(result.items.map(row => row.item.ref.id)).toEqual(['latest-final', 'latest-final']);
  expect(result.loading).toBe(false);
});

it('drops queued invalidations when the picker closes', async () => {
  let settle!: (value: unknown) => void;
  h.list.mockReturnValue(new Promise(resolve => { settle = resolve; }));
  await render();
  const notify = h.link.onRemoteResourceChanged.mock.calls.at(-1)![0];
  await act(async () => notify('mac', { collectionId: 'teammates' }));
  await render(false);
  await act(async () => settle({ items: [item('late')] }));
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(result.items).toEqual([]);
});

it('rechecks only the notified host when a newer change read is interrupted by blur', async () => {
  await render();
  h.list.mockClear();
  let finishFirst!: (value: unknown) => void;
  let finishInterrupted!: (value: unknown) => void;
  h.list.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
  h.list.mockImplementationOnce(() => new Promise(resolve => { finishInterrupted = resolve; }));
  h.list.mockResolvedValue({ items: [item('latest')] });
  const notify = h.link.onRemoteResourceChanged.mock.calls.at(-1)![0];
  await act(async () => notify('mac', { collectionId: 'teammates' }));
  await act(async () => notify('mac', { collectionId: 'teammates' }));
  await act(async () => finishFirst({ items: [item('before-newer-change')] }));
  expect(h.list.mock.calls.map(([, host]) => host.deviceId)).toEqual(['mac', 'mac']);
  h.focused = false;
  await render();
  h.focused = true;
  await render();
  await act(async () => finishInterrupted({ items: [item('late')] }));
  expect(h.list.mock.calls.map(([, host]) => host.deviceId)).toEqual(['mac', 'mac', 'mac']);
  expect(result.items.map(row => row.item.ref.id)).toEqual(['latest']);
});

it('reuses unchanged rows on return, refreshes a hidden invalidation, and retains an empty result', async () => {
  h.list.mockResolvedValue({ items: [item('visible')] });
  await render();
  const previous = result.items;
  h.focused = false; await render();
  let finish!: (value: unknown) => void;
  h.list.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  h.focused = true; await render();
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(result.syncing).toBe(false);
  h.focused = false; await render();
  const notify = h.link.onRemoteResourceChanged.mock.calls.at(-1)![0];
  await act(async () => notify('mac', { collectionId: 'teammates' }));
  expect(h.list).toHaveBeenCalledTimes(2);
  h.focused = true; await render();
  expect(result.items).toBe(previous); expect(result.loading).toBe(false); expect(result.syncing).toBe(true);
  expect(result.refreshing).toBe(false);
  await act(async () => finish({ items: [] }));
  expect(result.items).toEqual([]); expect(result.loading).toBe(false);
  h.focused = false; await render();
  h.list.mockReturnValue(new Promise(() => {}));
  h.focused = true; await render();
  expect(result.items).toEqual([]); expect(result.loading).toBe(false); expect(result.syncing).toBe(false);
  expect(h.list).toHaveBeenCalledTimes(4);
});
it('shows disk-cached rows during the first slow network read without claiming authority', async () => {
  h.cached = [cached(targets[0], 'cached-visible')];
  h.list.mockReturnValue(new Promise(() => {}));
  await render();
  expect(result.items[0].item.ref.id).toBe('cached-visible');
  expect(result.loading).toBe(true); expect(result.syncing).toBe(true);
  expect(result.isOnline(targets[0])).toBe(false);
});

it('ends a stalled cold relay wait with cached rows and retries after reconnect', async () => {
  vi.useFakeTimers();
  h.cached = [cached(targets[0], 'cached-startup')];
  h.link.status = 'connecting';
  await render();
  expect(h.list).not.toHaveBeenCalled();
  expect(result.loading).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_STARTUP_TIMEOUT_MS));
  expect(result.loading).toBe(false);
  expect(result.error).toContain('devices.resources.hostOffline');
  expect(result.items.map(row => row.item.ref.id)).toEqual(['cached-startup']);
  h.link.status = 'online'; h.link.connectionEpoch++;
  h.list.mockResolvedValue({ items: [item('fresh-after-reconnect')] });
  await render();
  expect(h.list).toHaveBeenCalled();
  expect(result.error).toBeNull();
});

it('commits and persists a successful host before a slow sibling settles', async () => {
  let finish!: (value: unknown) => void;
  h.list.mockImplementation(async (_invoke, host) => host.deviceId === 'mac' ? { items: [item('fresh-mac')] }
    : new Promise(resolve => { finish = resolve; }));
  await render();
  expect(result.items.map(row => row.item.ref.id)).toEqual(['fresh-mac']);
  expect(result.isOnline(targets[0])).toBe(true);
  expect(result.syncing).toBe(true);
  expect(result.loading).toBe(true);
  expect(h.persist).toHaveBeenCalledWith('owner', 'teammates', result.items);
  await act(async () => finish({ items: [] }));
  expect(result.syncing).toBe(false);
});

it('keeps current-epoch evidence through a failed refresh, retries only failures, then stops on success', async () => {
  vi.useFakeTimers();
  h.list.mockResolvedValue({ items: [item('previous')] }); await render();
  h.list.mockImplementation(async (_invoke, host) => {
    if (host.deviceId === 'mac') throw new Error('INVOKE_TIMEOUT');
    return { items: [item('fresh-pc')] };
  });
  await act(async () => { void result.refresh(); });
  await act(async () => vi.advanceTimersByTimeAsync(7750));
  expect(result.isOnline(targets[0])).toBe(true);
  expect(result.items.map(row => row.item.ref.id)).toEqual(['previous', 'fresh-pc']);
  const before = h.list.mock.calls.length;
  h.list.mockResolvedValue({ items: [item('recovered')] });
  await act(async () => vi.advanceTimersByTimeAsync(900));
  expect(h.list.mock.calls.slice(before).map(([, host]) => host.deviceId)).toEqual(['mac']);
  expect(result.items.map(row => row.item.ref.id)).toEqual(['recovered', 'fresh-pc']);
  expect(result.errorForDevice('mac')).toBeNull();
  expect(result.error).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(h.list).toHaveBeenCalledTimes(before + 1);
});

it('retains an unselected computer error across a retry of another computer', async () => {
  vi.useFakeTimers();
  await render();
  h.list.mockImplementation(async (_invoke, host) => {
    throw new Error(host.deviceId === 'mac' ? 'CHANNEL_NOT_ALLOWED' : 'INVOKE_TIMEOUT');
  });
  await act(async () => { void result.refresh(); });
  await act(async () => vi.advanceTimersByTimeAsync(7750));
  h.list.mockImplementation(async (_invoke, host) => host.deviceId === 'pc'
    ? { items: [item('recovered-pc')] } : Promise.reject(new Error('CHANNEL_NOT_ALLOWED')));
  await act(async () => vi.advanceTimersByTimeAsync(900));
  expect(h.list.mock.calls.filter(([, host]) => host.deviceId === 'mac')).toHaveLength(2);
  expect(h.list.mock.calls.filter(([, host]) => host.deviceId === 'pc').length).toBeGreaterThan(2);
  expect(result.errorForDevice('mac')).toContain('CHANNEL_NOT_ALLOWED');
  expect(result.error).toContain('CHANNEL_NOT_ALLOWED');
  expect(result.errorForDevice('pc')).toBeNull();
  const macReads = h.list.mock.calls.filter(([, host]) => host.deviceId === 'mac').length;
  await render(false);
  await render(true);
  expect(h.list.mock.calls.filter(([, host]) => host.deviceId === 'mac').length).toBeGreaterThan(macReads);
});

it('does not authorize an old epoch while a new read is pending and cancels retry when hidden', async () => {
  vi.useFakeTimers(); await render();
  h.link.connectionEpoch++;
  h.list.mockRejectedValue(new Error('INVOKE_TIMEOUT'));
  await render(); expect(result.isOnline(targets[0])).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(7750));
  h.focused = false; await render();
  const before = h.list.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(h.list).toHaveBeenCalledTimes(before);
});

it('cancels foreground retries and late replies in the background and resumes on return', async () => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  h.list.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await render();
  h.app.currentState = 'background';
  await act(async () => h.app.listeners.forEach(listener => listener('background')));
  await act(async () => finish({ items: [item('background-late')] }));
  expect(result.items).toEqual([]);
  const before = h.list.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(h.list).toHaveBeenCalledTimes(before);
  h.list.mockResolvedValue({ items: [item('foreground-fresh')] });
  h.app.currentState = 'active';
  await act(async () => h.app.listeners.forEach(listener => listener('active')));
  expect(result.items.map(row => row.item.ref.id)).toEqual(['foreground-fresh', 'foreground-fresh']);
});

it('resumes list reads when effective foreground recovers while raw AppState stays background', async () => {
  vi.useFakeTimers();
  const { getEffectiveAppState, noteUserForegroundInteraction, resetAppForegroundStateForTests } = await import('@/platform/appForegroundState');
  try {
    h.list.mockResolvedValue({ items: [item('before')] });
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.items.map(row => row.item.ref.id)).toEqual(['before', 'before']);
    const readsBefore = h.list.mock.calls.length;
    h.list.mockResolvedValue({ items: [item('after')] });
    await act(async () => {
      h.app.currentState = 'background';
      for (const listener of [...h.app.listeners]) listener('background');
      expect(getEffectiveAppState()).toBe('background');
      vi.advanceTimersByTime(600);
      expect(noteUserForegroundInteraction('touch')).toBe(true);
    });
    expect(h.app.currentState).toBe('background');
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(h.list.mock.calls.length).toBeGreaterThan(readsBefore);
    expect(result.items.map(row => row.item.ref.id)).toEqual(['after', 'after']);
  } finally {
    h.app.currentState = 'active';
    h.app.listeners.clear();
    resetAppForegroundStateForTests();
  }
});

it('resubscribes group topics when effective foreground recovers while raw AppState stays background', async () => {
  vi.useFakeTimers();
  const { getEffectiveAppState, noteUserForegroundInteraction, resetAppForegroundStateForTests } = await import('@/platform/appForegroundState');
  const topic = botGroupViewTopic();
  const groupSubscriptions = () => h.link.subscribe.mock.calls.filter(call => (call[2] as string[]).includes(topic));
  try {
    await render(true, 'bot-groups');
    expect(groupSubscriptions()).toHaveLength(2);
    await act(async () => {
      h.app.currentState = 'background';
      for (const listener of [...h.app.listeners]) listener('background');
      expect(getEffectiveAppState()).toBe('background');
      vi.advanceTimersByTime(600);
      expect(noteUserForegroundInteraction('touch')).toBe(true);
    });
    expect(h.app.currentState).toBe('background');
    expect(groupSubscriptions()).toHaveLength(4);
  } finally {
    h.app.currentState = 'active';
    h.app.listeners.clear();
    resetAppForegroundStateForTests();
  }
});

it('does no roster RPC for 20 quick returns, but refreshes an expired hidden subscription gap', async () => {
  vi.useFakeTimers(); await render();
  for (let n = 0; n < 20; n++) { await render(false); await render(true); }
  expect(h.list).toHaveBeenCalledTimes(2);
  await render(false);
  await act(async () => vi.advanceTimersByTimeAsync(30001));
  await render(true);
  expect(h.list).toHaveBeenCalledTimes(4);
});

it('refreshes immediately after a hidden subscription gap even inside the reuse window', async () => {
  await render(); await render(false);
  h.link.getSubscriptionIdentity.mockReturnValue(null);
  await render(); expect(h.list).toHaveBeenCalledTimes(4);
  await render(false); h.link.getSubscriptionIdentity.mockReturnValue(2);
  await render(); expect(h.list).toHaveBeenCalledTimes(6);
});

it('refreshes only the changed computer on a single-host resource-changed push', async () => {
  let listener: ((deviceId: string, payload: { collectionId: string }) => void) | undefined;
  h.link.onRemoteResourceChanged.mockImplementation((cb) => { listener = cb; return () => { listener = undefined; }; });
  h.list.mockImplementation(async (_invoke, host) => ({ items: [item(`${host.deviceId}-v1`)] }));
  await render();
  expect(h.list).toHaveBeenCalledTimes(2);
  const before = h.list.mock.calls.length;
  h.list.mockImplementation(async (_invoke, host) => ({ items: [item(`${host.deviceId}-v2`)] }));
  await act(async () => { listener?.('pc', { collectionId: 'teammates' }); });
  expect(h.list.mock.calls.slice(before).map(([, host]) => host.deviceId)).toEqual(['pc']);
  expect(result.items.map(row => row.item.ref.id)).toEqual(['mac-v1', 'pc-v2']);
});

it('keeps changed-host reads separate from recovery on another computer', async () => {
  vi.useFakeTimers();
  h.list.mockImplementation(async (_invoke, host) => {
    if (host.deviceId === 'pc') throw new Error('DEVICE_UNRESPONSIVE');
    return { items: [item('mac-v1')] };
  });
  await render();
  expect(result.errorForDevice('pc')).toContain('DEVICE_UNRESPONSIVE');
  const notify = h.link.onRemoteResourceChanged.mock.calls.at(-1)![0];
  h.list.mockClear().mockResolvedValue({ items: [item('v2')] });
  await act(async () => notify('mac', { collectionId: 'teammates' }));
  expect(h.list.mock.calls.map(([, host]) => host.deviceId)).toEqual(['mac']);
  expect(result.items.map(row => row.item.ref.id)).toEqual(['v2']);
  expect(result.errorForDevice('pc')).toContain('DEVICE_UNRESPONSIVE');
  await act(async () => vi.advanceTimersByTimeAsync(900));
  expect(h.list.mock.calls.map(([, host]) => host.deviceId)).toEqual(['mac', 'pc']);
  expect(result.errorForDevice('pc')).toBeNull();
});

it('does not restart subscriptions or re-read when targets has a new array reference with identical hosts', async () => {
  h.list.mockResolvedValue({ items: [item('plugin-1')] });
  await render(true, 'plugins', targets.map(host => ({ ...host })));
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(h.link.subscribe).toHaveBeenCalledTimes(2);
  expect(h.link.unsubscribe).not.toHaveBeenCalled();

  for (let i = 0; i < 5; i++) {
    await render(true, 'plugins', targets.map(host => ({ ...host })));
  }
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(h.link.subscribe).toHaveBeenCalledTimes(2);
  expect(h.link.unsubscribe).not.toHaveBeenCalled();
});

it('re-reads only failed hosts on Home focus return while reusing validated healthy siblings', async () => {
  vi.useFakeTimers();
  h.list.mockImplementation(async (_invoke, host) => {
    if (host.deviceId === 'pc') throw new Error('CHANNEL_NOT_ALLOWED');
    return { items: [item('healthy-mac')] };
  });
  await render();
  expect(h.list.mock.calls.filter(([, host]) => host.deviceId === 'mac')).toHaveLength(1);
  expect(h.list.mock.calls.filter(([, host]) => host.deviceId === 'pc')).toHaveLength(1);
  expect(result.isOnline(targets[0])).toBe(true);
  expect(result.errorForDevice('pc')).toContain('CHANNEL_NOT_ALLOWED');

  h.focused = false;
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  h.focused = true;
  await render();
  expect(h.list.mock.calls.filter(([, host]) => host.deviceId === 'mac')).toHaveLength(1);
  expect(h.list.mock.calls.filter(([, host]) => host.deviceId === 'pc')).toHaveLength(2);
  expect(result.items.map(row => row.item.ref.id)).toEqual(['healthy-mac']);
  expect(result.isOnline(targets[0])).toBe(true);

  await act(async () => { await result.refresh(); });
  expect(h.list.mock.calls.filter(([, host]) => host.deviceId === 'mac')).toHaveLength(2);
  expect(h.list.mock.calls.filter(([, host]) => host.deviceId === 'pc')).toHaveLength(3);
});

it('reuses focused topic subscriptions across brief drawer close and reopen, then releases after grace or background', async () => {
  vi.useFakeTimers();
  await render(true, 'bot-groups');
  expect(h.link.subscribe).toHaveBeenCalledTimes(4);
  expect(h.link.unsubscribe).not.toHaveBeenCalled();

  await render(false, 'bot-groups');
  await act(async () => vi.advanceTimersByTimeAsync(3_000));
  expect(h.link.unsubscribe).not.toHaveBeenCalled();

  await render(true, 'bot-groups');
  expect(h.link.subscribe).toHaveBeenCalledTimes(4);
  expect(h.link.unsubscribe).not.toHaveBeenCalled();

  await render(false, 'bot-groups');
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(h.link.unsubscribe).toHaveBeenCalledTimes(4);

  await render(true, 'bot-groups');
  expect(h.link.subscribe).toHaveBeenCalledTimes(8);
  await render(false, 'bot-groups');
  await act(async () => { h.app.currentState = 'background'; h.app.listeners.forEach(fn => fn('background')); });
  expect(h.link.unsubscribe).toHaveBeenCalledTimes(8);
});

it('marks a host pending during initial sync and reconnect, but not when explicitly offline or failed', async () => {
  vi.useFakeTimers();
  let resolveMac!: (value: unknown) => void;
  h.list.mockImplementation((_invoke, host) => host.deviceId === 'mac'
    ? new Promise(resolve => { resolveMac = resolve; })
    : Promise.resolve({ items: [item('pc-live')] }));
  await render();
  expect(result.isOnline(targets[0])).toBe(false);
  expect(result.isHostPending(targets[0])).toBe(true);
  expect(result.isOnline(targets[1])).toBe(true);
  expect(result.isHostPending(targets[1])).toBe(false);

  await act(async () => resolveMac({ items: [item('mac-live')] }));
  expect(result.isOnline(targets[0])).toBe(true);
  expect(result.isHostPending(targets[0])).toBe(false);

  h.link.connectionEpoch += 1;
  let resolveMacReconnect!: (value: unknown) => void;
  h.list.mockImplementation((_invoke, host) => host.deviceId === 'mac'
    ? new Promise(resolve => { resolveMacReconnect = resolve; })
    : Promise.reject(new Error('CHANNEL_NOT_ALLOWED')));
  await render();
  expect(result.isOnline(targets[0])).toBe(false);
  expect(result.isHostPending(targets[0])).toBe(true);

  await act(async () => resolveMacReconnect({ items: [item('mac-live-2')] }));
  expect(result.isOnline(targets[0])).toBe(true);
  expect(result.isHostPending(targets[0])).toBe(false);
  expect(result.isOnline(targets[1])).toBe(false);
  expect(result.isHostPending(targets[1])).toBe(false);

  h.link.getPresenceAvailability.mockImplementation((deviceId) => deviceId !== 'mac');
  h.link.presenceVersion += 1;
  h.link.connectionEpoch += 1;
  h.list.mockReturnValue(new Promise(() => {}));
  await render();
  expect(result.isHostPending(targets[0])).toBe(false);
  expect(result.isHostPending(targets[1])).toBe(true);
});

it('keeps hosts pending while connecting until the startup timeout expires', async () => {
  vi.useFakeTimers();
  h.link.status = 'connecting';
  await render();
  expect(result.isOnline(targets[0])).toBe(false);
  expect(result.isHostPending(targets[0])).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_STARTUP_TIMEOUT_MS));
  expect(result.isHostPending(targets[0])).toBe(false);
});


it('skips host refresh attempts while link is connecting or stopped after roster is settled and refreshes once online', async () => {
  h.list.mockImplementation(async (_invoke, host) => ({ items: [item(`${host.deviceId}-settled`)] }));
  await render();
  expect(result.items.map(row => row.item.ref.id)).toEqual(['mac-settled', 'pc-settled']);
  const readsBefore = h.list.mock.calls.length;
  const openBefore = h.link.openLink.mock.calls.length;

  h.link.status = 'connecting';
  await render();
  h.app.currentState = 'background';
  await act(async () => h.app.listeners.forEach(listener => listener('background')));
  h.app.currentState = 'active';
  await act(async () => h.app.listeners.forEach(listener => listener('active')));
  await render();

  expect(h.list).toHaveBeenCalledTimes(readsBefore);
  expect(h.link.openLink).toHaveBeenCalledTimes(openBefore);
  expect(result.error).toBeNull();
  expect(result.items.map(row => row.item.ref.id)).toEqual(['mac-settled', 'pc-settled']);

  h.link.status = 'stopped';
  await render();
  expect(h.list).toHaveBeenCalledTimes(readsBefore);
  expect(result.error).toBeNull();

  h.link.status = 'online';
  h.link.connectionEpoch++;
  h.list.mockImplementation(async (_invoke, host) => ({ items: [item(`${host.deviceId}-resumed`)] }));
  await render();
  expect(h.list.mock.calls.length).toBeGreaterThan(readsBefore);
  expect(result.items.map(row => row.item.ref.id)).toEqual(['mac-resumed', 'pc-resumed']);
});

it('reuses healthy online hosts across focus returns even when another host is offline without a subscription', async () => {
  vi.useFakeTimers();
  h.link.getPresenceAvailability.mockImplementation(id => id !== 'pc');
  h.link.getSubscriptionIdentity.mockImplementation((id?: string) => (id === 'pc' ? null : 1));
  h.list.mockImplementation(async (_invoke, host) => ({ items: [item(`${host.deviceId}-fresh`)] }));
  await render();
  expect(h.list.mock.calls.map(([, host]) => host.deviceId)).toEqual(['mac']);

  for (let i = 0; i < 5; i += 1) {
    h.focused = false;
    await render();
    h.focused = true;
    await render();
  }
  expect(h.list).toHaveBeenCalledTimes(1);
});

it('keeps hosts pending during bounded auto-recovery retries and expires when recovery keeps failing', async () => {
  vi.useFakeTimers();
  h.list.mockImplementation((_invoke, host) => host.deviceId === 'mac'
    ? Promise.reject(new Error('[DEVICE_UNRESPONSIVE] fast fail'))
    : Promise.resolve({ items: [item('pc-live')] }));
  await render();
  expect(result.isOnline(targets[0])).toBe(false);
  expect(result.isHostPending(targets[0])).toBe(true);
  expect(result.isOnline(targets[1])).toBe(true);
  expect(result.isHostPending(targets[1])).toBe(false);

  h.link.getPresenceAvailability.mockImplementation(id => id !== 'mac');
  h.link.presenceVersion += 1;
  await render();
  expect(result.isHostPending(targets[0])).toBe(false);

  h.link.getPresenceAvailability.mockReturnValue(true);
  h.link.connectionEpoch += 1;
  h.link.presenceVersion += 1;
  await render();
  expect(result.isHostPending(targets[0])).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS - 1));
  expect(result.isHostPending(targets[0])).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(result.isHostPending(targets[0])).toBe(false);
});

it('marks newly added target hosts as pending before their first read settles in the same connection epoch', async () => {
  let resolveMac!: (value: unknown) => void;
  h.list.mockImplementation((_invoke, host) => host.deviceId === 'mac'
    ? new Promise(resolve => { resolveMac = resolve; })
    : Promise.resolve({ items: [item('pc-live')] }));

  await render(true, 'teammates', []);
  expect(result.error).toBe('devices.resources.noHosts');

  await render(true, 'teammates', [targets[0]]);
  expect(result.isHostPending(targets[0])).toBe(true);

  await act(async () => resolveMac({ items: [item('mac-live')] }));
  expect(result.isOnline(targets[0])).toBe(true);
  expect(result.isHostPending(targets[0])).toBe(false);
});

it.each(['background', 'inactive'] as const)(
  'pauses the recovery pending deadline while %s and starts a fresh window on foreground return',
  async (pausedState) => {
    vi.useFakeTimers();
    h.list.mockImplementation((_invoke, host) => host.deviceId === 'mac'
      ? Promise.reject(new Error('[DEVICE_UNRESPONSIVE] fast fail'))
      : Promise.resolve({ items: [item('pc-live')] }));
    await render();
    expect(result.isHostPending(targets[0])).toBe(true);

    await act(async () => {
      h.app.currentState = pausedState;
      h.app.listeners.forEach(fn => fn(pausedState));
    });
    await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS * 2));
    expect(result.isHostPending(targets[0])).toBe(true);

    let resolveResumedMac!: (value: unknown) => void;
    h.list.mockImplementation((_invoke, host) => host.deviceId === 'mac'
      ? new Promise(resolve => { resolveResumedMac = resolve; })
      : Promise.resolve({ items: [item('pc-live')] }));
    await act(async () => {
      h.app.currentState = 'active';
      h.app.listeners.forEach(fn => fn('active'));
    });
    expect(result.isHostPending(targets[0])).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS - 1));
    expect(result.isHostPending(targets[0])).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(result.isHostPending(targets[0])).toBe(false);

    await act(async () => resolveResumedMac({ items: [item('mac-recovered')] }));
    expect(result.isOnline(targets[0])).toBe(true);
  },
);

it('tracks recovery pending deadlines per host so an expired host does not expire a newly recovering host in the same epoch', async () => {
  vi.useFakeTimers();
  h.link.getPresenceAvailability.mockImplementation(id => id !== 'pc');
  h.list.mockRejectedValue(new Error('[DEVICE_UNRESPONSIVE] fast fail'));

  await render();
  expect(result.isHostPending(targets[0])).toBe(true);
  expect(result.isHostPending(targets[1])).toBe(false);

  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS));
  expect(result.isHostPending(targets[0])).toBe(false);

  h.link.getPresenceAvailability.mockReturnValue(true);
  h.link.presenceVersion += 1;
  await render();
  expect(result.isHostPending(targets[0])).toBe(false);
  expect(result.isHostPending(targets[1])).toBe(true);

  h.list.mockImplementation((_invoke, host) => host.deviceId === 'pc'
    ? Promise.resolve({ items: [item('pc-recovered')] })
    : Promise.reject(new Error('[DEVICE_UNRESPONSIVE] fast fail')));
  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS - 1));
  expect(result.isHostPending(targets[0])).toBe(false);
  expect(result.isOnline(targets[1])).toBe(true);
  expect(result.isHostPending(targets[1])).toBe(false);
});

it('starts a host recovery deadline immediately on initial read and expires it after 5s while a sibling read never finishes', async () => {
  vi.useFakeTimers();
  let resolvePc!: (value: unknown) => void;
  h.list.mockImplementation((_invoke, host) => {
    if (host.deviceId === 'mac') return Promise.reject(new Error('[DEVICE_UNRESPONSIVE] fast fail'));
    return new Promise((resolve) => { resolvePc = resolve; });
  });

  await render();
  expect(result.errorForDevice('mac')).toContain('DEVICE_UNRESPONSIVE');
  expect(result.errorForDevice('pc')).toBeNull();
  expect(result.isHostPending(targets[0])).toBe(true);
  expect(result.isHostPending(targets[1])).toBe(true);

  await act(async () => vi.advanceTimersByTimeAsync(REMOTE_RESOURCE_RECOVERY_PENDING_MS - 1));
  expect(result.isHostPending(targets[0])).toBe(true);
  expect(result.isHostPending(targets[1])).toBe(true);

  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(result.isHostPending(targets[0])).toBe(false);
  expect(result.isHostPending(targets[1])).toBe(true);

  await act(async () => resolvePc({ items: [item('pc-live')] }));
  expect(result.isOnline(targets[1])).toBe(true);
  expect(result.isHostPending(targets[1])).toBe(false);
  expect(result.isHostPending(targets[0])).toBe(false);
});

it('ends pending immediately on a non-recoverable host read error while a sibling read is still in flight', async () => {
  let resolvePc!: (value: unknown) => void;
  h.list.mockImplementation((_invoke, host) => {
    if (host.deviceId === 'mac') return Promise.reject(new Error('CHANNEL_NOT_ALLOWED'));
    return new Promise((resolve) => { resolvePc = resolve; });
  });

  await render();
  expect(result.errorForDevice('mac')).toContain('CHANNEL_NOT_ALLOWED');
  expect(result.errorForDevice('pc')).toBeNull();
  expect(result.isHostPending(targets[0])).toBe(false);
  expect(result.isHostPending(targets[1])).toBe(true);

  await act(async () => resolvePc({ items: [item('pc-live')] }));
  expect(result.isOnline(targets[1])).toBe(true);
  expect(result.isHostPending(targets[1])).toBe(false);
  expect(result.isHostPending(targets[0])).toBe(false);
});
