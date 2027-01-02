// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  owner: 'owner:1:global', current: true, focused: true, foreground: 'active',
  foregroundListeners: new Set<(state: string) => void>(), readDeviceList: vi.fn(),
  capabilities: vi.fn(), actors: vi.fn(), cindyCompanionIds: vi.fn(), deleteCompanion: vi.fn(),
  actorListeners: new Set<() => void>(),
  disk: new Map<string, string>(),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => h.disk.get(key) ?? null,
  setItem: async (key: string, value: string) => { h.disk.set(key, value); },
  removeItem: async (key: string) => { h.disk.delete(key); },
  getAllKeys: async () => [...h.disk.keys()],
  multiRemove: async (keys: string[]) => { keys.forEach(key => h.disk.delete(key)); },
} }));
vi.mock('react-native', () => ({ AppState: {
  get currentState() { return h.foreground; },
  addEventListener: (_: string, listener: (state: string) => void) => {
    h.foregroundListeners.add(listener);
    return { remove: () => h.foregroundListeners.delete(listener) };
  },
} }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (effect: () => void | (() => void)) => useEffect(() => h.focused ? effect() : undefined, [effect, h.focused]) };
});
vi.mock('@/chat/useChatServer', async () => {
  const { useMemo } = await import('react');
  return { useChatClient: () => useMemo(() => ({ owner: h.owner, enabled: true,
    userId: h.owner.split(':')[0], realm: h.owner.split(':')[2],
    subscribeActorsChanged(listener: () => void) {
      h.actorListeners.add(listener);
      return () => { h.actorListeners.delete(listener); };
    },
    current: () => h.current, client: { capabilities: h.capabilities, actors: h.actors, cindyCompanionIds: h.cindyCompanionIds, deleteCompanion: h.deleteCompanion } }), [h.owner]) };
});
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ readDeviceList: h.readDeviceList }) }));
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { clearRemoteResourceCache, cacheChatRoster, patchCachedCloudHome } from '@/device-link/remoteResourceCache';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let result: ReturnType<typeof useCloudCompanionHome>;
let renders = 0;
function Probe() { renders++; result = useCloudCompanionHome(true); return null; }
const render = () => act(async () => root.render(createElement(Probe)));
const actor = { id: 'actor', kind: 'bot', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'studio' };
beforeEach(async () => {
  await clearRemoteResourceCache();
  vi.resetAllMocks(); h.owner = 'owner:1:global'; h.current = true; h.focused = true; h.foreground = 'active';
  h.cindyCompanionIds.mockResolvedValue([]);
  h.capabilities.mockResolvedValue({ companionHome: true }); h.actors.mockResolvedValue([actor]);
  h.readDeviceList.mockResolvedValue({ devices: [{ deviceId: 'studio', name: 'Mac Studio' }] });
  root = createRoot(document.createElement('div'));
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });

it('keeps the whole cloud roster on remount while HTTP and the optional directory are unavailable', async () => {
  await render();
  expect(result.actors).toEqual([actor]);
  act(() => root.unmount()); root = createRoot(document.createElement('div'));
  h.capabilities.mockImplementation(() => new Promise(() => {}));
  await render();
  expect(result.supported).toBe(true);
  expect(result.actors).toEqual([actor]);
  expect(result.deviceNames.get('studio')).toBe('Mac Studio');
});

it('publishes the companion roster before a slow optional computer-name request completes', async () => {
  h.readDeviceList.mockImplementation(() => new Promise(() => {}));
  await render();
  expect(result.actors).toEqual([actor]);
  expect(result.error).toBeNull();
});

it('retains known names on directory failure while accepting a changed home, without leaking across accounts', async () => {
  await render();
  expect(result.deviceNames.get('studio')).toBe('Mac Studio');
  h.readDeviceList.mockRejectedValue(new Error('directory unavailable'));
  h.actors.mockResolvedValue([{ ...actor, homeDeviceId: 'laptop' }]);
  await act(async () => result.refresh());
  expect(result.deviceNames.get('studio')).toBe('Mac Studio');
  expect(result.actors[0].homeDeviceId).toBe('laptop');
  h.owner = 'another:2:global';
  await render();
  expect(result.deviceNames.size).toBe(0);
  h.readDeviceList.mockResolvedValue({ devices: [{ deviceId: 'laptop', name: 'Renamed laptop' }] });
  await act(async () => result.refresh());
  expect([...result.deviceNames]).toEqual([['laptop', 'Renamed laptop']]);
});

it('ignores a late directory result after a newer refresh wins', async () => {
  await render();
  let complete!: (value: unknown) => void;
  h.readDeviceList.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  let pending!: Promise<void>;
  await act(async () => { pending = result.refresh(); });
  h.readDeviceList.mockResolvedValue({ devices: [{ deviceId: 'studio', name: 'New name' }] });
  await act(async () => result.refresh());
  await act(async () => { complete({ devices: [{ deviceId: 'studio', name: 'Old name' }] }); await pending; });
  expect(result.deviceNames.get('studio')).toBe('New name');
});

it('retains preset identities alongside computer labels and drops them across accounts', async () => {
  let finish: (ids: string[]) => void = () => {};
  h.cindyCompanionIds.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await render();
  expect(result.actors).toEqual([actor]);
  expect(result.deviceNames.get('studio')).toBe('Mac Studio');
  await act(async () => finish(['writer']));
  expect(result.cindyIds).toEqual(['writer']);
  expect(result.deviceNames.get('studio')).toBe('Mac Studio');
  h.owner = 'another:2:global';
  h.capabilities.mockImplementation(() => new Promise(() => {}));
  await render();
  expect(result.cindyIds).toEqual([]);
});

it('isolates companion renders from ten unrelated roster updates and still publishes real changes', async () => {
  await render();
  const before = renders;
  for (let i = 0; i < 10; i++) await act(async () => cacheChatRoster('owner', 'global', [], [String(i)]));
  expect(renders - before).toBe(0);
  await act(async () => patchCachedCloudHome('owner', 'global', { deviceNames: [['studio', 'Renamed']] }, () => true));
  expect(result.deviceNames.get('studio')).toBe('Renamed');
  await act(async () => clearRemoteResourceCache());
  expect(result.actors).toEqual([]);
});

it('evicts the deleted companion immediately from cached cloud home', async () => {
  h.deleteCompanion.mockResolvedValueOnce(undefined);
  await render();
  expect(result.actors).toEqual([actor]);
  h.actors.mockResolvedValue([]);
  await act(async () => result.deleteCompanion('actor', { keepLocalProject: true }));
  expect(h.deleteCompanion).toHaveBeenCalledWith('actor', 'keep_project');
  expect(result.actors).toEqual([]);
  expect([...result.retiredBotIds]).toEqual(['writer']);
});

it('filters cached copies after a cloud retirement and restores the actor when enabled again', async () => {
  await render();
  let finishStaleRead!: (value: typeof actor[]) => void;
  h.actors.mockImplementationOnce(() => new Promise(resolve => { finishStaleRead = resolve; }));
  let staleRead!: Promise<void>;
  await act(async () => { staleRead = result.refresh(); });
  h.actors.mockResolvedValue([{ ...actor, homeDeviceId: null, retired: true }]);
  await act(async () => { h.actorListeners.forEach(listener => listener()); });
  expect(h.actors).toHaveBeenLastCalledWith({ includeRetiredCompanions: true });
  await act(async () => { finishStaleRead([actor]); await staleRead; });
  expect(result.actors).toEqual([]);
  expect([...result.retiredBotIds]).toEqual(['writer']);

  h.actors.mockResolvedValue([actor]);
  await act(async () => result.refresh());
  expect(result.actors).toEqual([actor]);
  expect(result.retiredBotIds.size).toBe(0);
});

function SessionHome({ deviceId, botId }: { deviceId: string; botId: string }) {
  result = useCloudCompanionHome(true, { deviceId, botId });
  return null;
}

const openSession = (deviceId = 'studio', botId = 'writer') =>
  act(async () => root.render(createElement(SessionHome, { deviceId, botId })));
const project = (deviceId = 'studio', payload: unknown = {}) =>
  remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:created', payload);
const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(500); }); };

it('rechecks a foreground companion after a burst of anonymous host projections without a Home reader', async () => {
  vi.useFakeTimers();
  await openSession();
  h.actors.mockClear().mockResolvedValue([{ ...actor, name: 'Unrelated edit', homeDeviceId: 'laptop' }]);
  for (let i = 0; i < 5; i++) project();
  await settle();
  expect(result.actors).toEqual([{ ...actor, homeDeviceId: 'laptop' }]);
  expect(h.actors).toHaveBeenCalledOnce();
  expect(h.readDeviceList).toHaveBeenCalledOnce();
  expect(h.cindyCompanionIds).toHaveBeenCalledOnce();
  h.actors.mockResolvedValue([actor]);
  project();
  await settle();
  expect(result.actors[0].homeDeviceId).toBe('studio');
  expect(h.actors).toHaveBeenCalledTimes(2);
});

it('does not turn ordinary sessions, other devices, malformed pushes or local reseeds into actor reads', async () => {
  vi.useFakeTimers();
  await openSession();
  h.actors.mockClear();
  project('laptop');
  for (const payload of [null, [], '', { id: 'other' }, { sessionId: 'other' }, { error: 'failed' }]) project('studio', payload);
  remoteSessionStore.requestReseed('studio');
  await settle();
  expect(h.actors).not.toHaveBeenCalled();
  await openSession('studio', 'not-a-cloud-bot');
  h.actors.mockClear();
  project();
  await settle();
  expect(h.actors).not.toHaveBeenCalled();
});

it('drops a redundant projection when an actor notification already refreshed the home', async () => {
  vi.useFakeTimers();
  await openSession();
  h.actors.mockClear().mockResolvedValue([{ ...actor, homeDeviceId: 'laptop' }]);
  project();
  await act(async () => { h.actorListeners.forEach(listener => listener()); });
  await settle();
  expect(h.actors).toHaveBeenCalledOnce();
  expect(result.actors[0].homeDeviceId).toBe('laptop');
});

it('cancels a pending home recheck on blur, changing task or leaving the foreground', async () => {
  vi.useFakeTimers();
  await openSession();
  h.actors.mockClear();
  project();
  h.focused = false;
  await openSession();
  project();
  await settle();
  expect(h.actors).not.toHaveBeenCalled();
  h.focused = true;
  await openSession();
  project();
  await openSession('other-host');
  h.actors.mockClear();
  project();
  project('other-host');
  h.foreground = 'background';
  h.foregroundListeners.forEach(listener => listener('background'));
  await settle();
  expect(h.actors).not.toHaveBeenCalled();
});

it('does not let a delayed move override the next home projection', async () => {
  vi.useFakeTimers();
  await openSession();
  let finish!: (rows: typeof actor[]) => void;
  h.actors.mockClear().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  project();
  await settle();
  expect(h.actors).toHaveBeenCalledOnce();
  project();
  await settle();
  await act(async () => { finish([{ ...actor, homeDeviceId: 'laptop' }]); });
  expect(h.actors).toHaveBeenCalledTimes(2);
  expect(result.actors[0].homeDeviceId).toBe('studio');
});

it.each(['missing', 'replaced', 'unassigned', 'other companion', 'read failure'] as const)(
  'treats an anonymous projection as a hint, not a change of identity: %s',
  async reason => {
    vi.useFakeTimers();
    await openSession();
    h.actors.mockClear();
    if (reason === 'read failure') h.actors.mockRejectedValue(new Error('unavailable'));
    else h.actors.mockResolvedValue(reason === 'missing' ? [] : [{
      ...actor, homeDeviceId: reason === 'unassigned' ? null : 'laptop',
      id: reason === 'replaced' ? 'new-actor' : actor.id,
      externalId: reason === 'other companion' ? 'other' : actor.externalId,
    }]);
    project();
    await settle();
    expect(h.actors).toHaveBeenCalledOnce();
    expect(result.actors).toEqual([actor]);
    expect(result.retiredBotIds.size).toBe(0);
  },
);

it.each(['background', 'returning home', 'task switch', 'account switch'] as const)(
  'ignores an in-flight projection immediately after %s',
  async change => {
    vi.useFakeTimers();
    await openSession();
    let finish!: (rows: typeof actor[]) => void;
    h.actors.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    project();
    await settle();
    expect(finish).toBeTypeOf('function');
    if (change === 'background') {
      h.foreground = 'background';
      h.foregroundListeners.forEach(listener => listener('background'));
    } else if (change === 'account switch') { h.owner = 'other:2:global'; await openSession(); }
    else if (change === 'task switch') await openSession('other');
    else project();
    await act(async () => { finish([{ ...actor, homeDeviceId: 'laptop' }]); });
    expect(result.actors[0].homeDeviceId).toBe('studio');
  },
);

it('keeps the verified home when the session screen answers after its header', async () => {
  vi.useFakeTimers();
  await openSession();
  let finish!: (rows: typeof actor[]) => void;
  h.actors.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  function ScreenAndHeader() {
    useCloudCompanionHome(true);
    result = useCloudCompanionHome(true, { deviceId: 'studio', botId: 'writer' });
    return null;
  }
  await act(async () => root.render(createElement(ScreenAndHeader)));
  h.actors.mockResolvedValue([{ ...actor, homeDeviceId: 'laptop' }]);
  project();
  await settle();
  expect(result.actors[0].homeDeviceId).toBe('laptop');
  await act(async () => { finish([actor]); });
  expect(result.actors[0].homeDeviceId).toBe('laptop');
});
