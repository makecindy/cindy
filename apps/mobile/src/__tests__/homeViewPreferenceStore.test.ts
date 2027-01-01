import { beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';

const store = vi.hoisted(() => new Map<string, string>());

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  },
}));

const OWNER = 'owner-a';
const defaultTaskInfo = ['time', 'project'];
const defaultPrefs = {
  groupDevice: true, pinnedView: 'list', pinnedSort: 'manual', pinnedOrder: [],
  groupByProject: true,
  groupDialogue: true,
  groupAutomation: true,
  groupIm: true,
  selectedDevice: null,
  sortBy: 'recency',
  statusFilter: 'active',
  projectOrder: 'activity',
  manualProjectOrder: [],
  projectFilter: 'all',
  projectFilterOwner: '',
  teammateFilter: 'all',
  teammateFilterOwner: '',
  vendorFilter: 'all',
  lastActivityFilter: 'all',
  taskListMode: 'tasks',
  viewMode: 'list',
  taskInfoFields: [...defaultTaskInfo],
} as const;

describe('homeViewPreferenceStore', () => {
  it('round-trips independent inbox and task-list filters', async () => {
    const { __testing, saveHomeViewPreferences, readHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    store.set(__testing.storageKey, JSON.stringify({ vendorFilter: 'pi' }));
    expect((await readHomeViewPreferences(OWNER)).inboxFilters).toBeUndefined();
    const reset = {
      projectFilter: { owner: OWNER, value: 'all' }, teammateFilter: { owner: OWNER, value: 'all' },
      vendorFilter: 'all', lastActivityFilter: 'all', hideAutomations: false, hideTaskCreated: false, hideGroupChat: false,
    } as const;
    const inbox = {
      projectFilter: { owner: OWNER, value: ['inbox-project'] }, teammateFilter: { owner: OWNER, value: 'none' },
      vendorFilter: ['codex'], lastActivityFilter: '1d', hideAutomations: true, hideTaskCreated: true, hideGroupChat: true,
    } as const;
    await Promise.all([
      saveHomeViewPreferences(inbox, 'inbox'),
      saveHomeViewPreferences({ lastActivityFilter: '30d' }, 'tasks'),
    ]);
    const loaded = await readHomeViewPreferences(OWNER);
    expect(loaded).toMatchObject({ vendorFilter: ['pi'], lastActivityFilter: '30d', inboxFilters: {
      vendorFilter: ['codex'], lastActivityFilter: '1d', hideAutomations: true, hideTaskCreated: true, hideGroupChat: true,
      projectFilter: ['inbox-project'], teammateFilter: 'none',
    } });
    expect((await readHomeViewPreferences('owner-b')).inboxFilters).toMatchObject({ projectFilter: 'all', teammateFilter: 'all' });
    await saveHomeViewPreferences(reset, 'tasks');
    expect((await readHomeViewPreferences(OWNER)).inboxFilters).toEqual(loaded.inboxFilters);
    await saveHomeViewPreferences({ vendorFilter: ['cc'], hideAutomations: true, hideTaskCreated: true, hideGroupChat: true });
    await saveHomeViewPreferences(reset, 'inbox');
    expect(await readHomeViewPreferences(OWNER)).toEqual({ ...defaultPrefs, vendorFilter: ['cc'], hideAutomations: true, hideTaskCreated: true, hideGroupChat: true });
  });

  it('persists multi-select and plugin harnesses as arrays and single built-in as legacy string', async () => {
    const { __testing, saveHomeViewPreferences, readHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    await saveHomeViewPreferences({ vendorFilter: ['cc', 'acp-plugin:demo:e1'], hideTaskCreated: true });
    expect(JSON.parse(store.get(__testing.storageKey) ?? '{}')).toEqual({
      vendorFilter: ['cc', 'acp-plugin:demo:e1'],
      hideTaskCreated: true,
    });
    expect(await readHomeViewPreferences(OWNER)).toMatchObject({
      vendorFilter: ['cc', 'acp-plugin:demo:e1'],
      hideTaskCreated: true,
    });
    await saveHomeViewPreferences({ vendorFilter: ['codex'], hideTaskCreated: false });
    expect(JSON.parse(store.get(__testing.storageKey) ?? '{}')).toEqual({ vendorFilter: 'codex' });
    expect(await readHomeViewPreferences(OWNER)).toMatchObject({ vendorFilter: ['codex'] });
  });

  it('keeps legacy row settings in the ordinary list and restores each mode after interleaved edits', async () => {
    const { __testing, saveHomeViewPreferences, readHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    store.set(__testing.storageKey, JSON.stringify({
      viewMode: 'text', taskInfoFields: ['cost', 'pr'], inboxFilters: { hideAutomations: true },
    }));
    expect(await readHomeViewPreferences(OWNER)).toMatchObject({
      viewMode: 'text', taskInfoFields: ['cost', 'pr', 'project'],
      inboxFilters: { viewMode: 'list', taskInfoFields: [...defaultTaskInfo], hideAutomations: true },
    });
    await Promise.all([
      saveHomeViewPreferences({ viewMode: 'text', taskInfoFields: [] }, 'inbox'),
      saveHomeViewPreferences({ viewMode: 'list', taskInfoFields: ['pr', 'time'] }, 'tasks'),
      saveHomeViewPreferences({ hideAutomations: false }, 'inbox'),
    ]);
    expect(await readHomeViewPreferences(OWNER)).toMatchObject({
      viewMode: 'list', taskInfoFields: ['pr', 'time'], inboxFilters: { viewMode: 'text', taskInfoFields: [] },
    });
  });

  it('persists teammate multi-selection and explicit hide-none for its owner and migrates legacy v2 none to all', async () => {
    const { __testing, saveHomeViewPreferences, readHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    await saveHomeViewPreferences({ teammateFilter: { owner: OWNER, value: ['cindy', 'filo'] }, projectFilter: { owner: OWNER, value: ['project'] } });
    expect((await readHomeViewPreferences(OWNER)).teammateFilter).toEqual(['cindy', 'filo']);
    expect((await readHomeViewPreferences('another-owner')).teammateFilter).toBe('all');
    await saveHomeViewPreferences({ teammateFilter: { owner: OWNER, value: 'none' } });
    expect((await readHomeViewPreferences(OWNER)).teammateFilter).toBe('none');
    expect((await readHomeViewPreferences('another-owner')).teammateFilter).toBe('all');
    await saveHomeViewPreferences({ teammateFilter: { owner: OWNER, value: 'all' } });
    expect(await readHomeViewPreferences(OWNER)).toMatchObject({ teammateFilter: 'all', projectFilter: ['project'] });
    store.set(__testing.storageKey, JSON.stringify({
      teammateFilter: 'none',
      teammateFilterOwner: OWNER,
      teammateFilterVersion: 2,
    }));
    expect((await readHomeViewPreferences(OWNER)).teammateFilter).toBe('all');
  });
  it('does not overwrite saved grouping when the merge read fails', async () => {
    const { saveHomeViewPreferences, readHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    await saveHomeViewPreferences({ groupByProject: false, groupDialogue: true });
    vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('read failed'));
    await expect(saveHomeViewPreferences({ selectedDevice: null })).rejects.toThrow('read failed');
    expect(await readHomeViewPreferences(OWNER)).toMatchObject({ groupByProject: false, groupDialogue: true });
  });

  it('reports a failed write and lets a subsequent save succeed', async () => {
    const { saveHomeViewPreferences, readHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    await saveHomeViewPreferences({ groupDialogue: false });
    vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));
    await expect(saveHomeViewPreferences({ groupDialogue: true })).rejects.toThrow('disk full');
    expect((await readHomeViewPreferences(OWNER)).groupDialogue).toBe(false);
    await saveHomeViewPreferences({ groupDialogue: true });
    expect((await readHomeViewPreferences(OWNER)).groupDialogue).toBe(true);
  });

  it('replaces corrupt stored JSON so a later device switch can still save', async () => {
    const { __testing, readHomeViewPreferences, saveHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    store.set(__testing.storageKey, 'broken');
    await saveHomeViewPreferences({ sortBy: 'priority', selectedDevice: { deviceId: 'devA', name: 'Mac A' } });
    await expect(readHomeViewPreferences(OWNER)).resolves.toMatchObject({
      sortBy: 'priority',
      selectedDevice: { deviceId: 'devA', name: 'Mac A' },
    });
    await saveHomeViewPreferences({
      selectedDevice: { deviceId: 'devB', name: 12 as unknown as string },
    });
    await expect(readHomeViewPreferences(OWNER)).resolves.toMatchObject({
      selectedDevice: { deviceId: 'devB', name: 'devB' },
    });
  });

  it('applies the account realm to stored and subscribed device selections', async () => {
    const { readHomeViewPreferences, saveHomeViewPreferences, subscribeHomeViewPreferences } =
      await import('@/session/homeViewPreferenceStore');
    const globalOwner = 'global/account-a';
    const cnOwner = 'cn/account-a';
    const selectedDevice = { deviceId: 'shared-id', name: 'Authorized Mac' };
    const onGlobalPreferences = vi.fn();
    const onCnPreferences = vi.fn();
    const stopGlobal = subscribeHomeViewPreferences(OWNER, onGlobalPreferences, globalOwner);
    const stopCn = subscribeHomeViewPreferences(OWNER, onCnPreferences, cnOwner);
    try {
      await saveHomeViewPreferences({ selectedDevice, selectedDeviceOwner: globalOwner, sortBy: 'priority' });
      expect(onGlobalPreferences).toHaveBeenLastCalledWith(expect.objectContaining({ selectedDevice, sortBy: 'priority' }));
      expect(onCnPreferences).toHaveBeenLastCalledWith(expect.objectContaining({ selectedDevice: null, sortBy: 'priority' }));
      await expect(readHomeViewPreferences(OWNER)).resolves.toMatchObject({ selectedDevice: null });
      await expect(readHomeViewPreferences(OWNER, cnOwner)).resolves.toMatchObject({ selectedDevice: null });
      await expect(readHomeViewPreferences(OWNER, globalOwner)).resolves.toMatchObject({ selectedDevice });
    } finally {
      stopGlobal();
      stopCn();
    }
  });

  it('clears a missing device selection only while the stored owner and device still match', async () => {
    const { clearHomeDeviceSelection, readHomeViewPreferences, saveHomeViewPreferences } =
      await import('@/session/homeViewPreferenceStore');
    const selectedDevice = { deviceId: 'shared-id', name: 'Authorized Mac' };
    const currentOwner = 'global/owner-a';
    const savedOwner = 'global/owner-b';
    await saveHomeViewPreferences({ selectedDevice, selectedDeviceOwner: savedOwner, sortBy: 'priority' });
    vi.mocked(AsyncStorage.setItem).mockClear();

    await clearHomeDeviceSelection(currentOwner, selectedDevice.deviceId, () => true);
    await clearHomeDeviceSelection(savedOwner, 'previous-id', () => true);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    await expect(readHomeViewPreferences(OWNER, savedOwner)).resolves.toMatchObject({ selectedDevice });

    await clearHomeDeviceSelection(savedOwner, selectedDevice.deviceId, () => true);
    expect(AsyncStorage.setItem).toHaveBeenCalledTimes(1);
    await expect(readHomeViewPreferences(OWNER, savedOwner)).resolves.toMatchObject({ selectedDevice: null, sortBy: 'priority' });
  });

  it('clears a stored device selection only for the directory that saved it', async () => {
    const { clearHomeDeviceSelection, readHomeViewPreferences, saveHomeViewPreferences } =
      await import('@/session/homeViewPreferenceStore');
    const selectedDevice = { deviceId: 'shared-id', name: 'Authorized Mac' };
    const savedOwner = 'global/owner-a';
    const officialDirectory = JSON.stringify([savedOwner, 'official']);
    const relayDirectory = JSON.stringify([savedOwner, 'relay-a']);
    await saveHomeViewPreferences({
      selectedDevice, selectedDeviceOwner: savedOwner, selectedDeviceDirectory: officialDirectory, sortBy: 'priority',
    });
    vi.mocked(AsyncStorage.setItem).mockClear();

    await clearHomeDeviceSelection(savedOwner, selectedDevice.deviceId, () => true, relayDirectory);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    await expect(readHomeViewPreferences(OWNER, savedOwner)).resolves.toMatchObject({ selectedDevice, sortBy: 'priority' });

    await clearHomeDeviceSelection(savedOwner, selectedDevice.deviceId, () => true, officialDirectory);
    expect(AsyncStorage.setItem).toHaveBeenCalledTimes(1);
    await expect(readHomeViewPreferences(OWNER, savedOwner)).resolves.toMatchObject({ selectedDevice: null, sortBy: 'priority' });

    await saveHomeViewPreferences({ selectedDevice, selectedDeviceOwner: savedOwner, sortBy: 'priority' });
    vi.mocked(AsyncStorage.setItem).mockClear();
    await clearHomeDeviceSelection(savedOwner, selectedDevice.deviceId, () => true, relayDirectory);
    expect(AsyncStorage.setItem).toHaveBeenCalledTimes(1);
    await expect(readHomeViewPreferences(OWNER, savedOwner)).resolves.toMatchObject({ selectedDevice: null });
  });

  it('waits for the self-hosted relay route to finish loading before matching a saved device directory', async () => {
    const { readHomeViewPreferences, saveHomeViewPreferences } =
      await import('@/session/homeViewPreferenceStore');
    const { getHomeDeviceDirectoryScopeKey } = await import('@/session/homeDeviceDirectoryScope');
    const { setActiveSelfHostedRelay, setSelfHostedRelayLoading } =
      await import('@/device-link/selfHostedRelayRouting');
    const selectedDevice = { deviceId: 'relay-mac', name: 'Relay Mac' };
    const savedOwner = 'global/owner-a';
    const relay = {
      relayId: 'relay-loading-test',
      name: 'Relay Loading Test',
      baseUrl: 'https://relay-loading-test.example.invalid',
      credential: null,
      signing: null,
    };

    try {
      setActiveSelfHostedRelay(relay);
      const relayDirectory = getHomeDeviceDirectoryScopeKey(savedOwner);
      await saveHomeViewPreferences({
        selectedDevice,
        selectedDeviceOwner: savedOwner,
        selectedDeviceDirectory: relayDirectory,
      });

      setActiveSelfHostedRelay(null);
      setSelfHostedRelayLoading(true);
      const readPromise = readHomeViewPreferences(OWNER, savedOwner);
      let settled = false;
      void readPromise.finally(() => { settled = true; });
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(false);

      setActiveSelfHostedRelay(relay);
      setSelfHostedRelayLoading(false);
      await expect(readPromise).resolves.toMatchObject({ selectedDevice });

      setActiveSelfHostedRelay(null);
      setSelfHostedRelayLoading(true);
      const officialRead = readHomeViewPreferences(OWNER, savedOwner);
      setSelfHostedRelayLoading(false);
      await expect(officialRead).resolves.toMatchObject({ selectedDevice: null });
    } finally {
      setSelfHostedRelayLoading(false);
      setActiveSelfHostedRelay(null);
    }
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    store.clear();
    const { clearHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    await clearHomeViewPreferences();
    store.clear();
  });

  it('stores the selected device filter and display-menu toggles', async () => {
    const {
      __testing,
      readHomeViewPreferences,
      saveHomeViewPreferences,
    } = await import('@/session/homeViewPreferenceStore');

    await saveHomeViewPreferences({
      selectedDevice: { deviceId: 'devA', name: 'Mac A' },
    });
    await saveHomeViewPreferences({
      groupByProject: true,
      groupDialogue: true,
      groupAutomation: true,
      sortBy: 'priority',
      statusFilter: 'archived',
      projectOrder: 'custom',
      manualProjectOrder: ['proj-b', 'proj-a'],
    });
    await saveHomeViewPreferences({
      sortBy: 'created',
      projectFilter: { owner: OWNER, value: ['proj-a', 'dialogue'] },
      vendorFilter: ['codex'],
      lastActivityFilter: '7d',
      viewMode: 'text',
      taskInfoFields: ['cost', 'pr'],
    });

    const expected = {
      groupByProject: true,
      groupDialogue: true,
      groupAutomation: true,
      sortBy: 'created',
      statusFilter: 'archived',
      projectOrder: 'custom',
      manualProjectOrder: ['proj-b', 'proj-a'],
      projectFilter: ['proj-a', 'dialogue'],
      projectFilterOwner: OWNER,
      vendorFilter: ['codex'],
      lastActivityFilter: '7d',
      viewMode: 'text',
      taskInfoFields: ['cost', 'pr'],
    };
    await expect(readHomeViewPreferences(OWNER)).resolves.toEqual({
      ...defaultPrefs,
      ...expected,
      taskListMode: 'tasks',
      teammateFilter: 'all',
      teammateFilterOwner: '',
      selectedDevice: { deviceId: 'devA', name: 'Mac A' },
    });
    expect(JSON.parse(store.get(__testing.storageKey) ?? '{}')).toEqual({
      ...expected,
      vendorFilter: 'codex',
      taskInfoVersion: 3,
      deviceId: 'devA',
      deviceName: 'Mac A',
    });
  });

  it('persists only user overrides and drops a filter when it is reset to all', async () => {
    const { __testing, readHomeViewPreferences, saveHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    await saveHomeViewPreferences({ groupDialogue: true });
    expect(JSON.parse(store.get(__testing.storageKey) ?? '{}')).toEqual({ groupDialogue: true });
    await expect(readHomeViewPreferences(OWNER)).resolves.toEqual({ ...defaultPrefs, groupDialogue: true });

    await saveHomeViewPreferences({
      lastActivityFilter: '7d',
      projectFilter: { owner: OWNER, value: ['proj-a'] },
      vendorFilter: ['codex'],
    });
    await saveHomeViewPreferences({
      lastActivityFilter: 'all',
      projectFilter: { owner: OWNER, value: 'all' },
      vendorFilter: 'all',
    });
    expect(JSON.parse(store.get(__testing.storageKey) ?? '{}')).toEqual({ groupDialogue: true });
  });

  it('only restores a project filter for the account identity that saved it', async () => {
    const { readHomeViewPreferences, saveHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    await saveHomeViewPreferences({ projectFilter: { owner: OWNER, value: ['proj-a'] }, vendorFilter: ['pi'] });
    await expect(readHomeViewPreferences(OWNER)).resolves.toMatchObject({ projectFilter: ['proj-a'], vendorFilter: ['pi'] });
    await expect(readHomeViewPreferences('owner-b')).resolves.toMatchObject({ projectFilter: 'all', vendorFilter: ['pi'] });
    await expect(readHomeViewPreferences('')).resolves.toMatchObject({ projectFilter: 'all' });
  });

  it('keeps an explicit empty task-info selection, migrates untouched v2 defaults to v3, and drops unknown values', async () => {
    const { __testing, readHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    store.set(__testing.storageKey, JSON.stringify({
      taskInfoVersion: 2,
      taskInfoFields: [],
      projectFilter: [],
      vendorFilter: 'gemini',
      lastActivityFilter: '2d',
      viewMode: 'cards',
      sortBy: 'manual',
    }));
    await expect(readHomeViewPreferences(OWNER)).resolves.toEqual({ ...defaultPrefs, taskInfoFields: [] });

    store.set(__testing.storageKey, JSON.stringify({
      taskInfoVersion: 2,
      taskInfoFields: ['time', 'harness', 'project', 'teammate'],
    }));
    await expect(readHomeViewPreferences(OWNER)).resolves.toEqual({ ...defaultPrefs, taskInfoFields: ['time', 'project'] });

    store.set(__testing.storageKey, JSON.stringify({
      taskInfoVersion: 2,
      taskInfoFields: ['time', 'harness', 'cost'],
    }));
    await expect(readHomeViewPreferences(OWNER)).resolves.toEqual({ ...defaultPrefs, taskInfoFields: ['time', 'harness', 'cost'] });

    store.set(__testing.storageKey, JSON.stringify({ taskInfoFields: ['tokens', 'bogus', 'tokens', 'time'] }));
    await expect(readHomeViewPreferences(OWNER)).resolves.toEqual({ ...defaultPrefs, taskInfoFields: ['tokens', 'time', 'project'] });
  });

  it('defaults all five grouping switches on while honoring explicit false overrides', async () => {
    const { __testing, readHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    await expect(readHomeViewPreferences(OWNER)).resolves.toMatchObject({
      groupDevice: true,
      groupByProject: true,
      groupDialogue: true,
      groupAutomation: true,
      groupIm: true,
    });
    store.set(__testing.storageKey, JSON.stringify({
      groupDevice: false,
      groupDialogue: false,
      groupAutomation: false,
      groupIm: false,
    }));
    await expect(readHomeViewPreferences(OWNER)).resolves.toMatchObject({
      groupDevice: false,
      groupByProject: true,
      groupDialogue: false,
      groupAutomation: false,
      groupIm: false,
    });
  });

  it('remembers the pin layout and scopes its manual order to the signed-in account', async () => {
    const { readHomeViewPreferences, saveHomeViewPreferences } = await import('@/session/homeViewPreferenceStore');
    await saveHomeViewPreferences({ groupDevice: false, pinnedView: 'card', pinnedSort: 'manual',
      pinnedOrder: { owner: OWNER, keys: ['b', 'a'] } });
    await saveHomeViewPreferences({ pinnedSort: 'activity' });
    expect(await readHomeViewPreferences(OWNER)).toMatchObject({
      groupDevice: false, pinnedView: 'card', pinnedSort: 'activity', pinnedOrder: ['b', 'a'],
    });
    expect((await readHomeViewPreferences('another-owner')).pinnedOrder).toEqual([]);
  });

  it('treats explicit null selectedDevice as switching back to all sessions', async () => {
    const { readHomeViewPreferences, saveHomeViewPreferences } =
      await import('@/session/homeViewPreferenceStore');

    await saveHomeViewPreferences({
      groupByProject: true,
      selectedDevice: { deviceId: 'devA', name: 'Mac A' },
    });
    await saveHomeViewPreferences({ selectedDevice: null });

    await expect(readHomeViewPreferences(OWNER)).resolves.toEqual({
      ...defaultPrefs,
      selectedDevice: null,
    });
  });

  it('serializes concurrent saves so neither patch overwrites the other', async () => {
    const { readHomeViewPreferences, saveHomeViewPreferences } =
      await import('@/session/homeViewPreferenceStore');

    await Promise.all([
      saveHomeViewPreferences({ selectedDevice: { deviceId: 'devA', name: 'Mac A' } }),
      saveHomeViewPreferences({ groupByProject: true }),
    ]);

    await expect(readHomeViewPreferences(OWNER)).resolves.toEqual({
      ...defaultPrefs,
      selectedDevice: { deviceId: 'devA', name: 'Mac A' },
    });
  });

  it('keeps group collapse per account, merges patches, and bounds stored keys', async () => {
    const { readHomeCollapsePreferences, saveHomeCollapsePreferences } = await import('@/session/homeViewPreferenceStore');
    await saveHomeCollapsePreferences(OWNER, { pinnedCollapsed: true, collapsedProjectKeys: ['dev:/a'] });
    await saveHomeCollapsePreferences(OWNER, { expandedAutomationGroups: ['auto-1'] });
    await expect(readHomeCollapsePreferences(OWNER)).resolves.toEqual({
      pinnedCollapsed: true, collapsedProjectKeys: ['dev:/a'], expandedAutomationGroups: ['auto-1'],
    });
    await expect(readHomeCollapsePreferences('another-owner')).resolves.toEqual({});
    const keys = Array.from({ length: 250 }, (_, index) => `dev:/p${index}`);
    await saveHomeCollapsePreferences(OWNER, { collapsedProjectKeys: keys });
    expect((await readHomeCollapsePreferences(OWNER)).collapsedProjectKeys).toEqual(keys.slice(-200));
  });

  it('keeps old-blob defaults: all grouping on, time sort, active', async () => {
    const { __testing, readHomeViewPreferences } =
      await import('@/session/homeViewPreferenceStore');

    store.set(__testing.storageKey, JSON.stringify({
      groupByProject: 'yes',
      deviceId: '  devB  ',
      deviceName: '',
    }));

    await expect(readHomeViewPreferences(OWNER)).resolves.toEqual({
      ...defaultPrefs,
      selectedDevice: { deviceId: 'devB', name: 'devB' },
    });

    store.set(__testing.storageKey, 'not-json');
    await expect(readHomeViewPreferences(OWNER)).resolves.toEqual({ ...defaultPrefs });
  });
});

it('persists task mode across reload without changing grouping', async () => {
  const prefs = await import('@/session/homeViewPreferenceStore');
  await prefs.saveHomeViewPreferences({ taskListMode: 'inbox', groupByProject: false, viewMode: 'text' });
  // reset-modules: simulate an app restart so persisted mode is read without the module's in-memory state.
  vi.resetModules();
  const reloaded = await import('@/session/homeViewPreferenceStore');
  expect(await reloaded.readHomeViewPreferences(OWNER)).toMatchObject({ taskListMode: 'inbox', groupByProject: false, viewMode: 'text' });
  await reloaded.saveHomeViewPreferences({ taskListMode: 'tasks' });
  expect(await reloaded.readHomeViewPreferences(OWNER)).toMatchObject({ taskListMode: 'tasks', groupByProject: false, viewMode: 'text' });
});
