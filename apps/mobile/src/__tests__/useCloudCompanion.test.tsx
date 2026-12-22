// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  owner: 'owner:1:global', current: true, readDeviceList: vi.fn(),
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
vi.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove() {} }) } }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]) };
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
  vi.resetAllMocks(); h.owner = 'owner:1:global'; h.current = true;
  h.cindyCompanionIds.mockResolvedValue([]);
  h.capabilities.mockResolvedValue({ companionHome: true }); h.actors.mockResolvedValue([actor]);
  h.readDeviceList.mockResolvedValue({ devices: [{ deviceId: 'studio', name: 'Mac Studio' }] });
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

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
