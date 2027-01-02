// @vitest-environment jsdom
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, createElement, StrictMode, useRef, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, setMobileAuthOwner, __testing as authOwnerTesting } from '@/auth/authOwnerGeneration';
import {
  getSelfHostedRelayRouteGeneration,
  setActiveSelfHostedRelay,
  setSelfHostedRelayLoading,
  subscribeSelfHostedRelayRoute,
  __testing as relayTesting,
  type SelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { getHomeDeviceDirectoryScopeKey } from '@/session/homeDeviceDirectoryScope';
import {
  clearHomeDeviceSelection,
  clearHomeViewPreferences,
  readHomeViewPreferences,
  saveHomeViewPreferences,
} from '@/session/homeViewPreferenceStore';
import * as preferenceStore from '@/session/homeViewPreferenceStore';
import { getHomeViewSession } from '@/session/homeViewSession';
import { buildMobileHomePresentation } from '@/session/mobileHome';
import { useVisibleMemo } from '@/utils/useVisibleMemo';
import { useHomeDeviceSelectionCleanup, useHomeDeviceSelectionSync } from '@/session/useHomeDeviceSelectionSync';
import { useMobileHomeFilterContext, type MobileHomeFilterContext } from '@/widgets/useMobileHomeFilterContext';

const storage = vi.hoisted(() => new Map<string, string>());
const emptyDeletions: ReadonlyMap<string, symbol> = new Map();
const emptyAliases = {};

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { storage.delete(key); }),
  },
}));
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => undefined }),
  },
}));
vi.mock('@/config/env', () => ({
  DEVICE_LINK_API_BASE_URL: 'https://official.example.invalid',
  getActiveMobileSessionRealm: () => 'global',
  getOfficialDeviceLinkApiBaseUrl: () => 'https://official.example.invalid',
  setDeviceLinkApiBaseOverride: vi.fn(),
}));
vi.mock('@/device-link/remoteResourceCache', () => ({
  peekCachedCloudHome: () => undefined,
  subscribeRemoteResourceCache: () => () => undefined,
}));
vi.mock('@/session/remoteProjectAliases', () => ({
  useRemoteProjectAliases: () => emptyAliases,
}));

const ACCOUNT_ID = 'selection-sync-account';
const PREF_OWNER = `user:${ACCOUNT_ID}`;
const RELAY_A: SelfHostedRelayRoute = {
  relayId: 'relay-a',
  name: 'Relay A',
  baseUrl: 'https://relay-a.example.invalid',
  credential: null,
  signing: null,
};

let root: Root | null = null;
let homeState!: ReturnType<typeof useHomeDeviceSelectionSync>;
let filterState!: MobileHomeFilterContext;
let restoredUnvalidatedRef!: { current: boolean };

function Harness({
  snapshot,
  hydrated = true,
  onInitialCapture,
  onSelection,
}: {
  snapshot?: { ids: string[]; route: number | null; visible: boolean };
  hydrated?: boolean;
  onSelection?: (selection: typeof homeState) => void;
  onInitialCapture?: (expected: { relayRouteGeneration: number; directoryScopeKey: string; writeSeq: number }) => void;
}) {
  const viewSession = getHomeViewSession();
  const homeAuthOwner = getMobileAuthOwner();
  const homeRelayRouteGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
  );
  const homeDeviceDirectoryScopeKey = getHomeDeviceDirectoryScopeKey(homeAuthOwner.accountKey);
  const preferenceOwnerRef = useRef(PREF_OWNER);
  const homeAccountGenerationRef = useRef(homeAuthOwner.generation);
  const restoredSelectionUnvalidatedRef = useRef(false);
  restoredUnvalidatedRef = restoredSelectionUnvalidatedRef;

  homeState = useHomeDeviceSelectionSync({
    viewSession,
    preferenceOwnerRef,
    homeAuthOwner,
    homeCacheUserId: ACCOUNT_ID,
    homeAccountGenerationRef,
    homeRelayRouteGeneration,
    homeDeviceDirectoryScopeKey,
    homeViewPreferencesHydrated: hydrated,
    homeDeviceDeletions: emptyDeletions,
    restoredSelectionUnvalidatedRef,
  });

  onSelection?.(homeState);
  const listVisible = snapshot?.visible ?? false;
  const devices = useVisibleMemo(listVisible, () => (snapshot?.ids ?? []).map(deviceId => ({
    deviceId, name: deviceId, canOpen: true, state: 'online',
  })), [snapshot]);
  const home = buildMobileHomePresentation({ devices, selectedDeviceId: homeState.selectedDeviceId, sessions: [] });
  useHomeDeviceSelectionCleanup({
    selection: homeState, viewSession, homeAuthOwner, homeCacheUserId: ACCOUNT_ID, homeDeviceDirectoryScopeKey,
    completeRosterRoute: snapshot?.route ?? null,
    home, initialHomeSettled: !!snapshot, listVisible, restoredSelectionUnvalidatedRef,
  });

  filterState = useMobileHomeFilterContext({
    enabled: true,
    accountId: ACCOUNT_ID,
    preferenceOwner: PREF_OWNER,
    accountGeneration: homeAuthOwner.generation,
  });

  if (onInitialCapture) {
    onInitialCapture({
      relayRouteGeneration: homeRelayRouteGeneration,
      directoryScopeKey: homeDeviceDirectoryScopeKey,
      writeSeq: homeState.selectedDeviceWriteSeqRef.current,
    });
  }

  return null;
}

async function mount(props: { hydrated?: boolean; strictMode?: boolean } = {}) {
  const container = document.createElement('div');
  root = createRoot(container);
  const element = props.strictMode
    ? createElement(StrictMode, null, createElement(Harness, { hydrated: props.hydrated }))
    : createElement(Harness, { hydrated: props.hydrated });
  await act(async () => {
    root!.render(element);
    await flushAsync();
  });
}

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  storage.clear();
  relayTesting.reset();
  authOwnerTesting.reset();
  await clearHomeViewPreferences();
  setMobileAuthOwner(ACCOUNT_ID, 'global');
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  relayTesting.reset();
  authOwnerTesting.reset();
  storage.clear();
});

it('keeps home selection and filter context aligned when switching away to a relay without the device and back to official', async () => {
  const owner = getMobileAuthOwner();
  const officialScope = getHomeDeviceDirectoryScopeKey(owner.accountKey);
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: 'dev-x', name: 'Mac X' },
    selectedDeviceOwner: owner.accountKey,
    selectedDeviceDirectory: officialScope,
  });

  await mount();
  expect(homeState.selectedDeviceId).toBe('dev-x');
  expect(filterState.preferences.selectedDevice).toEqual({ deviceId: 'dev-x', name: 'Mac X' });
  expect(filterState.filtersActive).toBe(true);

  await act(async () => {
    setActiveSelfHostedRelay(RELAY_A);
    await flushAsync();
  });

  expect(homeState.selectedDeviceId).toBeNull();
  expect(filterState.preferences.selectedDevice).toBeNull();
  expect(filterState.filtersActive).toBe(false);

  const relayScope = getHomeDeviceDirectoryScopeKey(owner.accountKey);
  await clearHomeDeviceSelection(owner.accountKey, 'dev-x', () => true, relayScope);

  await act(async () => {
    setActiveSelfHostedRelay(null);
    await flushAsync();
  });

  expect(homeState.selectedDeviceId).toBe('dev-x');
  expect(homeState.restoredDeviceName).toBe('Mac X');
  expect(restoredUnvalidatedRef.current).toBe(true);
  expect(filterState.preferences.selectedDevice).toEqual({ deviceId: 'dev-x', name: 'Mac X' });
  expect(filterState.filtersActive).toBe(true);
});

it('keeps home selection and filter context aligned on a single relay switch when the same device id exists in both directories', async () => {
  const owner = getMobileAuthOwner();
  const officialScope = getHomeDeviceDirectoryScopeKey(owner.accountKey);
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: 'shared-x', name: 'Shared X' },
    selectedDeviceOwner: owner.accountKey,
    selectedDeviceDirectory: officialScope,
  });

  await mount();
  expect(homeState.selectedDeviceId).toBe('shared-x');
  expect(filterState.preferences.selectedDevice?.deviceId).toBe('shared-x');

  await act(async () => {
    setActiveSelfHostedRelay(RELAY_A);
    await flushAsync();
  });

  expect(homeState.selectedDeviceId).toBeNull();
  expect(filterState.preferences.selectedDevice).toBeNull();
  expect(filterState.filtersActive).toBe(false);
});

it('preserves a legacy selection without directory across relay switches in both home and filter context', async () => {
  const owner = getMobileAuthOwner();
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: 'legacy-x', name: 'Legacy X' },
    selectedDeviceOwner: owner.accountKey,
  });

  await mount();
  expect(homeState.selectedDeviceId).toBe('legacy-x');
  expect(filterState.preferences.selectedDevice?.deviceId).toBe('legacy-x');

  await act(async () => {
    setActiveSelfHostedRelay(RELAY_A);
    await flushAsync();
  });

  expect(homeState.selectedDeviceId).toBe('legacy-x');
  expect(filterState.preferences.selectedDevice?.deviceId).toBe('legacy-x');
});

it('syncs a retained view session when the relay changed while home was unmounted', async () => {
  const owner = getMobileAuthOwner();
  const officialScope = getHomeDeviceDirectoryScopeKey(owner.accountKey);
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: 'dev-x', name: 'Mac X' },
    selectedDeviceOwner: owner.accountKey,
    selectedDeviceDirectory: officialScope,
  });

  await mount();
  expect(homeState.selectedDeviceId).toBe('dev-x');

  await act(async () => {
    root!.unmount();
    root = null;
  });

  setActiveSelfHostedRelay(RELAY_A);
  await mount();
  expect(homeState.selectedDeviceId).toBeNull();
  expect(filterState.preferences.selectedDevice).toBeNull();
  expect(filterState.filtersActive).toBe(false);
});

it('restores selection across relay switches under React StrictMode', async () => {
  const owner = getMobileAuthOwner();
  const officialScope = getHomeDeviceDirectoryScopeKey(owner.accountKey);
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: 'dev-strict', name: 'Strict Mac' },
    selectedDeviceOwner: owner.accountKey,
    selectedDeviceDirectory: officialScope,
  });

  await mount({ strictMode: true });
  expect(homeState.selectedDeviceId).toBe('dev-strict');
  expect(filterState.preferences.selectedDevice?.deviceId).toBe('dev-strict');

  await act(async () => {
    setActiveSelfHostedRelay(RELAY_A);
    await flushAsync();
  });
  expect(homeState.selectedDeviceId).toBeNull();
  expect(filterState.preferences.selectedDevice).toBeNull();

  await act(async () => {
    setActiveSelfHostedRelay(null);
    await flushAsync();
  });
  expect(homeState.selectedDeviceId).toBe('dev-strict');
  expect(filterState.preferences.selectedDevice?.deviceId).toBe('dev-strict');
});

it('keeps a manual selection when another home surface finishes its relay read late', async () => {
  const owner = getMobileAuthOwner();
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: 'dev-x', name: 'Mac X' },
    selectedDeviceOwner: owner.accountKey,
  });
  let retained!: typeof homeState;
  let drawer!: typeof homeState;
  root = createRoot(document.createElement('div'));
  await act(async () => {
    root!.render([
      createElement(Harness, { key: 'home', onSelection: value => { retained = value; } }),
      createElement(Harness, { key: 'drawer', onSelection: value => { drawer = value; } }),
    ]);
  });

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const read = readHomeViewPreferences;
  const spy = vi.spyOn(preferenceStore, 'readHomeViewPreferences').mockImplementationOnce(async (...args) => {
    const preferences = await read(...args);
    await gate;
    return preferences;
  });
  try {
    await act(async () => { setActiveSelfHostedRelay(RELAY_A); });
    expect(drawer.selectedDeviceId).toBe('dev-x');
    await act(async () => { drawer.selectDevice('dev-y'); });
    await act(async () => { release(); });
    expect(retained.selectedDeviceId).toBe('dev-y');
    expect(drawer.selectedDeviceId).toBe('dev-y');
  } finally {
    spy.mockRestore();
  }
});

it('does not let an in-flight relay preference read overwrite a manual selection', async () => {
  const owner = getMobileAuthOwner();
  const officialScope = getHomeDeviceDirectoryScopeKey(owner.accountKey);
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: 'dev-x', name: 'Mac X' },
    selectedDeviceOwner: owner.accountKey,
    selectedDeviceDirectory: officialScope,
  });

  await mount();
  expect(homeState.selectedDeviceId).toBe('dev-x');

  setSelfHostedRelayLoading(true);
  await act(async () => {
    setActiveSelfHostedRelay(RELAY_A);
    await flushAsync();
  });
  await act(async () => {
    setActiveSelfHostedRelay(null);
    await flushAsync();
  });

  await act(async () => {
    homeState.selectDevice('dev-manual');
    setSelfHostedRelayLoading(false);
    await flushAsync();
  });

  expect(homeState.selectedDeviceId).toBe('dev-manual');
});

it('skips a stale initial apply when the relay changed during startup and restores the active relay selection once hydrated', async () => {
  const owner = getMobileAuthOwner();
  setActiveSelfHostedRelay(RELAY_A);
  const relayScope = getHomeDeviceDirectoryScopeKey(owner.accountKey);
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: 'relay-mac', name: 'Relay Mac' },
    selectedDeviceOwner: owner.accountKey,
    selectedDeviceDirectory: relayScope,
  });
  setActiveSelfHostedRelay(null);

  let initialExpected: { relayRouteGeneration: number; directoryScopeKey: string; writeSeq: number } | undefined;
  const container = document.createElement('div');
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(Harness, {
      hydrated: false,
      onInitialCapture: (expected) => { initialExpected ??= expected; },
    }));
    await flushAsync();
  });

  await act(async () => {
    setActiveSelfHostedRelay(RELAY_A);
    homeState.applyInitialSelectedDevice({ deviceId: 'stale-official', name: 'Official Mac' }, initialExpected!);
    await flushAsync();
  });
  expect(homeState.selectedDeviceId).toBeNull();

  await act(async () => {
    root!.render(createElement(Harness, { hydrated: true }));
    await flushAsync();
  });
  expect(homeState.selectedDeviceId).toBe('relay-mac');
  expect(filterState.preferences.selectedDevice).toEqual({ deviceId: 'relay-mac', name: 'Relay Mac' });
});

it('waits for the returning relay roster before validating or clearing the restored home filter', async () => {
  const owner = getMobileAuthOwner();
  setActiveSelfHostedRelay(RELAY_A);
  const selectedDevice = { deviceId: 'dev-x', name: 'Mac X' };
  await saveHomeViewPreferences({
    selectedDevice, selectedDeviceOwner: owner.accountKey,
    selectedDeviceDirectory: getHomeDeviceDirectoryScopeKey(owner.accountKey),
  });
  await mount();
  const show = async (ids: string[], route: number | null, visible = true) => {
    await act(async () => {
      root!.render(createElement(Harness, { snapshot: { ids, route, visible } }));
    });
  };
  const checkSelection = async (expected: typeof selectedDevice | null) => {
    expect(homeState.selectedDeviceId).toBe(expected?.deviceId ?? null);
    expect(filterState.preferences.selectedDevice).toEqual(expected);
    expect(filterState.filtersActive).toBe(!!expected);
    expect((await readHomeViewPreferences(PREF_OWNER, owner.accountKey)).selectedDevice).toEqual(expected);
  };
  const first = getSelfHostedRelayRouteGeneration();
  await show(['dev-x'], first);
  await checkSelection(selectedDevice);
  await show(['dev-x'], first, false);
  await act(async () => { setActiveSelfHostedRelay(null); });
  const official = getSelfHostedRelayRouteGeneration();
  await show(['dev-y'], official);
  await checkSelection(null);
  await act(async () => { await clearHomeDeviceSelection(owner.accountKey, 'dev-x', () => true,
    getHomeDeviceDirectoryScopeKey(owner.accountKey)); });
  await show(['dev-y'], official, false);
  await act(async () => { setActiveSelfHostedRelay(RELAY_A); });
  await show(['dev-y'], official);
  await checkSelection(selectedDevice);
  await show([], null);
  await checkSelection(selectedDevice);
  const current = getSelfHostedRelayRouteGeneration();
  await show(['dev-x'], current);
  await checkSelection(selectedDevice);
  expect(restoredUnvalidatedRef.current).toBe(false);
  await show([], current);
  await checkSelection(null);
});

it('restores the original directory when returning before the relay read completes', async () => {
  const { accountKey } = getMobileAuthOwner();
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: 'dev-x', name: 'Mac X' },
    selectedDeviceOwner: accountKey,
    selectedDeviceDirectory: getHomeDeviceDirectoryScopeKey(accountKey),
  });
  await mount();
  setSelfHostedRelayLoading(true);
  await act(async () => { setActiveSelfHostedRelay(RELAY_A); });
  expect(homeState.selectedDeviceId).toBeNull();
  await act(async () => { setActiveSelfHostedRelay(null); });
  await act(async () => { setSelfHostedRelayLoading(false); });
  expect(homeState.selectedDeviceId).toBe('dev-x');
  expect(filterState.preferences.selectedDevice?.deviceId).toBe('dev-x');
});

it('restores the selection queued behind another preference write on a directory round trip', async () => {
  const { accountKey } = getMobileAuthOwner();
  const directory = getHomeDeviceDirectoryScopeKey(accountKey);
  await saveHomeViewPreferences({
    selectedDevice: { deviceId: 'dev-x', name: 'Mac X' },
    selectedDeviceOwner: accountKey,
    selectedDeviceDirectory: directory,
  });
  await mount();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
    await gate;
    storage.set(key, value);
  });
  const pending = saveHomeViewPreferences({ hideIm: true });
  let saved!: Promise<void>;
  try {
    await act(async () => {
      homeState.selectDevice('dev-y');
      saved = saveHomeViewPreferences({
        selectedDevice: { deviceId: 'dev-y', name: 'Mac Y' },
        selectedDeviceOwner: accountKey,
        selectedDeviceDirectory: directory,
      });
    });
    await act(async () => { setActiveSelfHostedRelay(RELAY_A); });
    await act(async () => { setActiveSelfHostedRelay(null); });
  } finally {
    await act(async () => {
      release();
      await Promise.all([pending, saved]);
    });
  }
  expect(homeState.selectedDeviceId).toBe('dev-y');
  expect(filterState.preferences.selectedDevice?.deviceId).toBe('dev-y');
});
