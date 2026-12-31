// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __testing as authOwnerTesting,
  invalidateMobileAuthOwnerForSwitch,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';

const mocks = vi.hoisted(() => ({
  appState: 'active',
  appStateListeners: new Set<(state: string) => void>(),
  storage: new Map<string, string>(),
  realm: 'global' as 'global' | 'cn',
  baseUrl: 'https://model-access.example.test',
  auth: {
    isAuthenticated: true,
    accountGeneration: 1,
    user: {
      id: 'member-a',
      membershipKind: 'org' as 'personal' | 'org',
      orgId: 'org-a' as string | null,
    },
    apiFetch: vi.fn(),
  },
}));

vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return mocks.appState;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mocks.appStateListeners.add(listener);
      return {
        remove: () => {
          mocks.appStateListeners.delete(listener);
        },
      };
    },
  },
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => mocks.storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      mocks.storage.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      mocks.storage.delete(key);
    }),
  },
}));

vi.mock('@/config/env', () => ({
  APP_SCHEME: 'cindy',
  getActiveMobileSessionRealm: () => mocks.realm,
  getMobileEndpointForRealm: () => mocks.baseUrl,
}));

vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => mocks.auth,
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  __testing as cloudEntryTesting,
  buildCloudComputerUrl,
  clearCloudComputerEntryCache,
  cloudComputerActions,
  prefetchCloudComputerEntry,
  useCloudComputerEntry,
  type CloudComputerApiFetch,
  type CloudComputerEntry,
  type CloudComputerUserIdentity,
} from '@/device-link/cloudComputerEntry';
import { CloudComputerEntryPrefetchBridge } from '@/device-link/CloudComputerEntryPrefetchBridge';

const CLOUD_URL = 'https://auth.example.test/console/orgs/org-a/personal/cloud';
const ORG_USER_A: CloudComputerUserIdentity = {
  id: 'member-a',
  membershipKind: 'org',
  orgId: 'org-a',
};
const ORG_USER_B: CloudComputerUserIdentity = {
  id: 'member-b',
  membershipKind: 'org',
  orgId: 'org-b',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function serverPayload(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    membershipId: 'member-a',
    organizationId: 'org-a',
    url: CLOUD_URL,
    computer: null,
    ...overrides,
  };
}

const ENTRY_B: CloudComputerEntry = {
  url: 'https://auth.example.test/console/orgs/org-b/personal/cloud',
  action: 'manageCloud',
  canAdd: true,
};

function payloadForB() {
  return serverPayload({
    membershipId: ORG_USER_B.id,
    organizationId: ORG_USER_B.orgId,
    url: ENTRY_B.url,
    computer: { status: 'linked' },
    canAdd: true,
  });
}

function switchToAccountB() {
  invalidateMobileAuthOwnerForSwitch();
  setMobileAuthOwner('acct-b', 'global');
}

function flush() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function holdStorage(method: 'setItem' | 'removeItem') {
  const gate = deferred<void>();
  if (method === 'setItem') {
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
      await gate.promise;
      mocks.storage.set(key, value);
    });
  } else {
    vi.mocked(AsyncStorage.removeItem).mockImplementationOnce(async (key) => {
      await gate.promise;
      mocks.storage.delete(key);
    });
  }
  return () => gate.resolve();
}

async function readColdOffline(user: CloudComputerUserIdentity) {
  cloudEntryTesting.reset();
  const offline = vi.fn<CloudComputerApiFetch>().mockRejectedValue(new Error('offline'));
  await prefetchCloudComputerEntry(offline, user);
  await flush();
  return prefetchCloudComputerEntry(offline, user);
}

function emitAppState(state: string) {
  mocks.appState = state;
  for (const listener of [...mocks.appStateListeners]) listener(state);
}

describe('mobile cloudComputerEntry cache and hook', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.appState = 'active';
    mocks.appStateListeners.clear();
    mocks.storage.clear();
    mocks.realm = 'global';
    mocks.baseUrl = 'https://model-access.example.test';
    mocks.auth.isAuthenticated = true;
    mocks.auth.accountGeneration = 1;
    mocks.auth.user = { ...ORG_USER_A };
    mocks.auth.apiFetch = vi.fn();
    vi.mocked(AsyncStorage.getItem).mockClear();
    vi.mocked(AsyncStorage.setItem).mockClear();
    vi.mocked(AsyncStorage.removeItem).mockClear();
    cloudEntryTesting.reset();
    authOwnerTesting.reset();
    setMobileAuthOwner('acct-a', 'global');
  });

  afterEach(() => {
    cloudEntryTesting.reset();
    authOwnerTesting.reset();
    vi.unstubAllGlobals();
  });

  it('renders cached entry on first frame after prefetch and keeps it stable across focus and AppState changes', async () => {
    const firstFetch = deferred<unknown>();
    const revalidation = deferred<unknown>();
    const resumeFetch = deferred<unknown>();
    const apiFetch = vi
      .fn<CloudComputerApiFetch>()
      .mockReturnValueOnce(firstFetch.promise)
      .mockReturnValueOnce(revalidation.promise)
      .mockReturnValueOnce(resumeFetch.promise);

    const prefetchPromise = prefetchCloudComputerEntry(apiFetch, ORG_USER_A);
    firstFetch.resolve(serverPayload());
    await prefetchPromise;

    const observed: Array<CloudComputerEntry | null> = [];
    function Probe({ active }: { active: boolean }) {
      const entry = useCloudComputerEntry({ user: ORG_USER_A, apiFetch, active });
      observed.push(entry);
      return createElement('div', { 'data-action': entry?.action ?? 'none' });
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(Probe, { active: true }));
      });
      expect(observed[0]).toEqual({ url: CLOUD_URL, action: 'addCloud' });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('addCloud');

      await act(async () => {
        root.render(createElement(Probe, { active: false }));
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('addCloud');

      await act(async () => {
        emitAppState('inactive');
        emitAppState('background');
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('addCloud');

      await act(async () => {
        root.render(createElement(Probe, { active: true }));
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('addCloud');

      await act(async () => {
        revalidation.resolve(serverPayload({ computer: { status: 'awaiting_device' } }));
        await Promise.resolve();
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('preparingCloud');

      await act(async () => {
        emitAppState('active');
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('preparingCloud');

      await act(async () => {
        resumeFetch.resolve(serverPayload({ computer: { status: 'linked' }, canAdd: true }));
        await Promise.resolve();
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('manageCloud');
      expect(observed.every((entry) => entry !== null)).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps cached entry on transient network failure and clears it when server disables access', async () => {
    const apiFetch = vi
      .fn<CloudComputerApiFetch>()
      .mockResolvedValueOnce(serverPayload())
      .mockRejectedValueOnce(new Error('network offline'))
      .mockResolvedValueOnce(serverPayload({ enabled: false }));

    await prefetchCloudComputerEntry(apiFetch, ORG_USER_A);
    expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(true);

    const afterFailure = await prefetchCloudComputerEntry(apiFetch, ORG_USER_A);
    expect(afterFailure).toEqual({ url: CLOUD_URL, action: 'addCloud' });
    expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(true);

    const afterDisable = await prefetchCloudComputerEntry(apiFetch, ORG_USER_A);
    expect(afterDisable).toBeNull();
    expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(false);
  });

  it('clears cached entry and persisted storage on definitive 403/404 responses while keeping it on 503', async () => {
    const httpError = (status: number, code: string) =>
      Object.assign(new Error(code), { name: 'ApiError', code, status });
    const apiFetch = vi
      .fn<CloudComputerApiFetch>()
      .mockResolvedValueOnce(serverPayload())
      .mockRejectedValueOnce(httpError(503, 'HTTP_503'))
      .mockRejectedValueOnce(httpError(403, 'FORBIDDEN'))
      .mockResolvedValueOnce(serverPayload({ computer: { status: 'linked' } }))
      .mockRejectedValueOnce(httpError(404, 'NOT_FOUND'));

    await prefetchCloudComputerEntry(apiFetch, ORG_USER_A);
    expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(true);

    function Probe() {
      const entry = useCloudComputerEntry({ user: ORG_USER_A, apiFetch, active: false });
      return createElement('div', { 'data-action': entry?.action ?? 'none' });
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(Probe));
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('addCloud');

      await act(async () => {
        expect(await prefetchCloudComputerEntry(apiFetch, ORG_USER_A)).toEqual({
          url: CLOUD_URL,
          action: 'addCloud',
        });
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('addCloud');
      expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(true);

      await act(async () => {
        expect(await prefetchCloudComputerEntry(apiFetch, ORG_USER_A)).toBeNull();
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('none');
      expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(false);

      await act(async () => {
        expect(await prefetchCloudComputerEntry(apiFetch, ORG_USER_A)).toEqual({
          url: CLOUD_URL,
          action: 'manageCloud',
        });
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('manageCloud');
      expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(true);

      await act(async () => {
        expect(await prefetchCloudComputerEntry(apiFetch, ORG_USER_A)).toBeNull();
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('none');
      expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('ignores a late 403/404 response after auth owner switch', async () => {
    const staleReject = deferred<unknown>();
    const apiFetch = vi
      .fn<CloudComputerApiFetch>()
      .mockReturnValueOnce(staleReject.promise)
      .mockResolvedValueOnce(
        serverPayload({
          membershipId: ORG_USER_B.id,
          organizationId: ORG_USER_B.orgId,
          url: 'https://auth.example.test/console/orgs/org-b/personal/cloud',
          computer: { status: 'linked' },
        }),
      );

    const staleRequest = prefetchCloudComputerEntry(apiFetch, ORG_USER_A);

    invalidateMobileAuthOwnerForSwitch();
    setMobileAuthOwner('acct-b', 'global');
    const bEntry = await prefetchCloudComputerEntry(apiFetch, ORG_USER_B);
    expect(bEntry).toEqual({
      url: 'https://auth.example.test/console/orgs/org-b/personal/cloud',
      action: 'manageCloud',
    });
    expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(true);

    staleReject.reject(Object.assign(new Error('FORBIDDEN'), { name: 'ApiError', status: 403 }));
    expect(await staleRequest).toBeNull();

    const readB = vi.fn<CloudComputerApiFetch>().mockRejectedValueOnce(new Error('offline'));
    expect(await prefetchCloudComputerEntry(readB, ORG_USER_B)).toEqual({
      url: 'https://auth.example.test/console/orgs/org-b/personal/cloud',
      action: 'manageCloud',
    });
    expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(true);
  });

  it('hydrates persisted entry on cold start without overwriting a faster network response', async () => {
    const seedFetch = vi.fn<CloudComputerApiFetch>().mockResolvedValueOnce(serverPayload());
    await prefetchCloudComputerEntry(seedFetch, ORG_USER_A);
    expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(true);

    cloudEntryTesting.reset();

    const network = deferred<unknown>();
    const apiFetch = vi.fn<CloudComputerApiFetch>().mockReturnValueOnce(network.promise);

    function Probe() {
      const entry = useCloudComputerEntry({ user: ORG_USER_A, apiFetch, active: true });
      return createElement('div', { 'data-action': entry?.action ?? 'none' });
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(Probe));
        await Promise.resolve();
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('addCloud');

      await act(async () => {
        network.resolve(serverPayload({ computer: { status: 'linked' } }));
        await Promise.resolve();
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('manageCloud');
    } finally {
      await act(async () => root.unmount());
    }

    cloudEntryTesting.reset();
    const slowStorage = deferred<string | null>();
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(() => slowStorage.promise);
    const fastNetwork = vi
      .fn<CloudComputerApiFetch>()
      .mockResolvedValueOnce(serverPayload({ computer: { status: 'awaiting_device' } }));

    const pending = prefetchCloudComputerEntry(fastNetwork, ORG_USER_A);
    expect(await pending).toEqual({ url: CLOUD_URL, action: 'preparingCloud' });

    slowStorage.resolve(mocks.storage.get(cloudEntryTesting.storageKey) ?? null);
    await Promise.resolve();

    const readAfterSlowStorage = vi.fn<CloudComputerApiFetch>().mockRejectedValueOnce(new Error('offline'));
    expect(await prefetchCloudComputerEntry(readAfterSlowStorage, ORG_USER_A)).toEqual({
      url: CLOUD_URL,
      action: 'preparingCloud',
    });
  });

  it('clears cache on auth owner switch and isolates persisted cache across accounts and realms', async () => {
    const apiFetch = vi.fn<CloudComputerApiFetch>().mockResolvedValueOnce(serverPayload());
    await prefetchCloudComputerEntry(apiFetch, ORG_USER_A);
    const persistedForA = mocks.storage.get(cloudEntryTesting.storageKey);
    expect(persistedForA).toBeTruthy();

    let lastEntry: CloudComputerEntry | null = null;
    const inflight = deferred<unknown>();
    let aborted = false;
    const switchFetch = vi.fn<CloudComputerApiFetch>((_path, options) => {
      options.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return inflight.promise;
    });

    function Probe({ user }: { user: CloudComputerUserIdentity }) {
      lastEntry = useCloudComputerEntry({ user, apiFetch: switchFetch, active: true });
      return createElement('div', { 'data-action': lastEntry?.action ?? 'none' });
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(Probe, { user: ORG_USER_A }));
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('addCloud');

      await act(async () => {
        invalidateMobileAuthOwnerForSwitch();
      });
      expect(aborted).toBe(true);
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('none');

      setMobileAuthOwner('acct-b', 'global');
      const fetchForB = vi.fn<CloudComputerApiFetch>().mockReturnValueOnce(new Promise(() => {}));
      await act(async () => {
        root.render(
          createElement(() => {
            const entry = useCloudComputerEntry({ user: ORG_USER_B, apiFetch: fetchForB, active: true });
            return createElement('div', { 'data-action': entry?.action ?? 'none' });
          }),
        );
        await Promise.resolve();
      });
      expect(container.firstElementChild?.getAttribute('data-action')).toBe('none');
    } finally {
      await act(async () => root.unmount());
    }

    await clearCloudComputerEntryCache();
    expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(false);
  });

  it('prefetches only for authenticated org members in CloudComputerEntryPrefetchBridge', async () => {
    const apiFetch = vi.fn<CloudComputerApiFetch>().mockResolvedValue(serverPayload());
    mocks.auth.apiFetch = apiFetch;
    mocks.auth.user = { id: 'personal-1', membershipKind: 'personal', orgId: null };

    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(CloudComputerEntryPrefetchBridge));
      });
      expect(apiFetch).not.toHaveBeenCalled();

      mocks.auth.user = { ...ORG_USER_A };
      await act(async () => {
        root.render(createElement(CloudComputerEntryPrefetchBridge));
        await Promise.resolve();
      });
      expect(apiFetch).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps the next account entry when an older save settles late', async () => {
    const release = holdStorage('setItem');
    await prefetchCloudComputerEntry(vi.fn<CloudComputerApiFetch>().mockResolvedValueOnce(serverPayload()), ORG_USER_A);
    switchToAccountB();

    const observed: Array<CloudComputerEntry | null> = [];
    const fetchForB = vi.fn<CloudComputerApiFetch>().mockResolvedValue(payloadForB());
    function Probe() {
      const entry = useCloudComputerEntry({ user: ORG_USER_B, apiFetch: fetchForB, active: true });
      observed.push(entry);
      return createElement('div');
    }
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => {
        root.render(createElement(Probe));
      });
      await act(async () => {
        release();
        await flush();
      });
      expect(observed.at(-1)).toEqual(ENTRY_B);
      expect(observed.every((entry) => entry === null || entry.url === ENTRY_B.url)).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
    expect(await readColdOffline(ORG_USER_B)).toEqual(ENTRY_B);
  });

  it.each([
    ['403', () => Promise.reject(Object.assign(new Error('FORBIDDEN'), { status: 403 }))],
    ['404', () => Promise.reject(Object.assign(new Error('NOT_FOUND'), { status: 404 }))],
    ['enabled:false', () => Promise.resolve(serverPayload({ enabled: false }))],
  ])('keeps the next account entry when a removal after %s settles late', async (_name, response) => {
    await prefetchCloudComputerEntry(vi.fn<CloudComputerApiFetch>().mockResolvedValueOnce(serverPayload()), ORG_USER_A);
    const release = holdStorage('removeItem');
    expect(await prefetchCloudComputerEntry(vi.fn<CloudComputerApiFetch>(response), ORG_USER_A)).toBeNull();
    expect(AsyncStorage.removeItem).toHaveBeenCalledTimes(1);

    switchToAccountB();
    await prefetchCloudComputerEntry(vi.fn<CloudComputerApiFetch>().mockResolvedValueOnce(payloadForB()), ORG_USER_B);
    release();
    await flush();

    const offline = vi.fn<CloudComputerApiFetch>().mockRejectedValueOnce(new Error('offline'));
    expect(await prefetchCloudComputerEntry(offline, ORG_USER_B)).toEqual(ENTRY_B);
    expect(await readColdOffline(ORG_USER_B)).toEqual(ENTRY_B);
  });

  it('keeps the next account entry when cleanup settles late and drops the old request', async () => {
    await prefetchCloudComputerEntry(vi.fn<CloudComputerApiFetch>().mockResolvedValueOnce(serverPayload()), ORG_USER_A);
    const oldResponse = deferred<unknown>();
    const oldRequest = prefetchCloudComputerEntry(vi.fn<CloudComputerApiFetch>(() => oldResponse.promise), ORG_USER_A);
    const release = holdStorage('removeItem');
    const clearing = clearCloudComputerEntryCache();

    switchToAccountB();
    await prefetchCloudComputerEntry(vi.fn<CloudComputerApiFetch>().mockResolvedValueOnce(payloadForB()), ORG_USER_B);
    release();
    await clearing;
    oldResponse.resolve(serverPayload());
    await oldRequest;
    await flush();

    expect(await readColdOffline(ORG_USER_B)).toEqual(ENTRY_B);
  });

  it('does not hold cleanup behind a save that has not returned and still ends empty', async () => {
    const release = holdStorage('setItem');
    await prefetchCloudComputerEntry(vi.fn<CloudComputerApiFetch>().mockResolvedValueOnce(serverPayload()), ORG_USER_A);
    await clearCloudComputerEntryCache();
    release();
    await flush();

    expect(mocks.storage.has(cloudEntryTesting.storageKey)).toBe(false);
    expect(await readColdOffline(ORG_USER_A)).toBeNull();
  });

  it('does not read back a disabled entry while its removal is pending', async () => {
    await prefetchCloudComputerEntry(vi.fn<CloudComputerApiFetch>().mockResolvedValueOnce(serverPayload()), ORG_USER_A);
    const release = holdStorage('removeItem');
    await prefetchCloudComputerEntry(
      vi.fn<CloudComputerApiFetch>().mockResolvedValueOnce(serverPayload({ enabled: false })),
      ORG_USER_A,
    );
    switchToAccountB();
    invalidateMobileAuthOwnerForSwitch();
    setMobileAuthOwner('acct-a', 'global');

    const offline = vi.fn<CloudComputerApiFetch>().mockRejectedValue(new Error('offline'));
    await prefetchCloudComputerEntry(offline, ORG_USER_A);
    await flush();
    expect(await prefetchCloudComputerEntry(offline, ORG_USER_A)).toBeNull();
    release();
    await flush();
    expect(await readColdOffline(ORG_USER_A)).toBeNull();
  });

  it('builds cloud computer actions and URLs consistently', () => {
    const multi: CloudComputerEntry = { url: CLOUD_URL, action: 'manageCloud', canAdd: true };
    expect(cloudComputerActions(multi)).toEqual(['manageCloud', 'addCloud']);
    expect(buildCloudComputerUrl(multi, 'manageCloud')).toBe(`${CLOUD_URL}?app=cindy`);
    expect(buildCloudComputerUrl(multi, 'addCloud')).toBe(`${CLOUD_URL}?app=cindy&add=1`);
  });
});
