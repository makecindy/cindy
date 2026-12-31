import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceView } from '@cindy/device-link';
import type { RemoteSchedule } from '@cindy/maker-shared/schedule-types';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { MachineStatusInvoker } from '@/device-link/machineStatusStore';
import type { PeerAppUpdateInvoker } from '@/device-link/peerAppUpdateStore';

const mockAsyncStorage = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    getAllKeys: vi.fn(async () => [...store.keys()]),
    multiRemove: vi.fn(async (keys: readonly string[]) => {
      for (const key of keys) store.delete(key);
    }),
  };
});

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: mockAsyncStorage,
}));

vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => null,
}));

import {
  getMobileAuthOwner,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  activateDeviceDirectoryScope,
  clearDeviceDirectoryAccount,
  clearDeviceDirectoryCache,
  clearPersistedDeviceDirectoryCache,
  flushDeviceDirectoryCache,
  getCachedDeviceDirectory,
  installDeviceDirectoryStorage,
  putCachedDeviceDirectory,
  removeCachedDeviceDirectoryEntry,
  renameCachedDeviceDirectoryEntry,
} from '@/device-link/deviceDirectoryCache';
import {
  getSelfHostedRelayRouteGeneration,
  setActiveSelfHostedRelay,
  type SelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import {
  machineStatusStore,
  probeMachineStatus,
} from '@/device-link/machineStatusStore';
import {
  peerAppUpdateStore,
  probeMobilePeerUpdate,
} from '@/device-link/peerAppUpdateStore';
import {
  mobileWolStore,
  probeMobileWolProxy,
} from '@/device-link/wolStore';
import {
  cacheRemoteResourceHome,
  clearRemoteResourceCache,
  peekRemoteResourceSnapshot,
  readRemoteResourceSnapshot,
} from '@/device-link/remoteResourceCache';
import {
  activateAutomationsCacheScope,
  clearAutomationsMemoryCache,
  clearPersistedAutomationsCache,
  flushAutomationsCache,
  installAutomationsCacheStorage,
  readAutomationsMemoryCache,
  readDetailRunsCache,
  syncAutomationsMemoryCache,
  writeDetailRunsCache,
} from '@/scheduler/automationsCacheStore';
import {
  buildComposerPaletteCacheKey,
  readAtResourceScanCache,
  readSlashCommandCache,
  resetComposerPaletteCache,
  writeAtResourceScanCache,
  writeSlashCommandCache,
} from '@/session/composerPaletteCache';
import {
  __testing as fileBrowserTesting,
  clearFileBrowserCache,
  getCachedDocSnippetSync,
  getCachedExportEntry,
  getCachedExportUpload,
  getCachedListingSync,
  getCachedPreviewText,
  loadAllFilesIndex,
  loadDocSnippet,
  readCachedListing,
  storeCachedExportUpload,
  storeCachedExportUrl,
  storeCachedListing,
  storeCachedPreviewText,
} from '@/session/fileBrowserCache';
import {
  __testing as homeSessionPrTesting,
  clearHomeSessionPrCache,
  homeSessionPrCacheKey,
  hydrateHomeSessionPr,
  readHomeSessionPr,
  refreshHomeSessionPr,
} from '@/session/homeSessionPrStore';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import {
  __testing as homeListTesting,
  cacheHomeListSnapshot,
  clearCachedHomeListSnapshot,
  getCachedHomeListSnapshot,
} from '@/session/mobileHomeListCache';
import {
  activateRegisteredProjectsScope,
  captureRegisteredProjectsScope,
  clearPersistedRegisteredProjectsCache,
  flushRegisteredProjectsCache,
  getCachedRegisteredProjects,
  installRegisteredProjectsStorage,
  putCachedRegisteredProjects,
  removeCachedRegisteredProjectRow,
  resetRegisteredProjectsCacheForTests,
} from '@/session/registeredProjectsCache';
import {
  captureSideChatsCacheScope,
  clearSideChatsCache,
  getCachedSideChats,
  putCachedSideChats,
  removeCachedSideChatRow,
  upsertCachedSideChatRow,
} from '@/session/sideChatsCache';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { mergeRecentWorkspaceOptions } from '@/session/remoteRecentWorkdirs';
import type { RemoteSession } from '@/session/types';
import {
  captureWorktreeRepoCacheScope,
  clearWorktreeRepoCache,
  getCachedBranchSyncStatus,
  getCachedCheckoutStatus,
  getCachedWorktreeBranches,
  getCachedWorktreeDetectCwd,
  invalidateWorktreeRepoCache,
  putCachedBranchSyncStatus,
  putCachedCheckoutStatus,
  putCachedWorktreeBranches,
  putCachedWorktreeDetectCwd,
} from '@/session/worktreeRepoCache';
import {
  clearPersistedUsageWidgetFallback,
  clearUsageWidgetState,
  hydrateUsageWidgetFallbackStore,
  installUsageWidgetFallbackStorage,
  readUsageWidgetStore,
  writeUsageWidgetStore,
} from '@/widgets/usageWidgetSync';

const RELAY_A: SelfHostedRelayRoute = {
  relayId: 'relay-alpha',
  name: 'Alpha Relay',
  baseUrl: 'https://relay-a.example.invalid',
  credential: 'cred-a',
  signing: null,
};

const RELAY_B: SelfHostedRelayRoute = {
  relayId: 'relay-beta',
  name: 'Beta Relay',
  baseUrl: 'https://relay-b.example.invalid',
  credential: 'cred-b',
  signing: null,
};

function makeDevice(deviceId: string, name: string): DeviceView {
  return {
    deviceId,
    name,
    platform: 'darwin',
    app: 'cindy',
    appVersion: '1.2.3',
    online: true,
    isSelf: false,
    remoteControlEnabled: true,
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  } as unknown as DeviceView;
}

function makeSession(overrides: Partial<RemoteSession>): RemoteSession {
  return {
    id: overrides.id ?? 'sess-1',
    userId: overrides.userId ?? 'user-a',
    title: overrides.title ?? 'Session',
    workingDir: overrides.workingDir ?? '/repo',
    workspaceKind: 'project',
    model: 'claude-sonnet',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    status: overrides.status ?? 'active',
    agentKind: 'cc',
    userSendAt: null,
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deviceLinkDeviceId: overrides.deviceLinkDeviceId ?? 'dev-1',
    deviceLinkDeviceName: overrides.deviceLinkDeviceName ?? 'Mac Studio',
    ...overrides,
  };
}

function makeSchedule(id: string, name: string): RemoteSchedule {
  return {
    id,
    name,
    enabled: true,
    trigger: { type: 'interval', everyMs: 60_000 },
    target: { kind: 'dialogue' },
    prompt: 'check build',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as RemoteSchedule;
}

describe('Step 5 caches and account/relay isolation', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockAsyncStorage.store.clear();
    setActiveSelfHostedRelay(null);
    setMobileAuthOwner('user-a', 'cn');
    installDeviceDirectoryStorage(mockAsyncStorage);
    installRegisteredProjectsStorage(mockAsyncStorage);
    installAutomationsCacheStorage(mockAsyncStorage);
    installUsageWidgetFallbackStorage(mockAsyncStorage);
    clearDeviceDirectoryCache();
    clearWorktreeRepoCache();
    clearSideChatsCache();
    clearAutomationsMemoryCache();
    resetComposerPaletteCache();
    machineStatusStore.resetForTests();
    peerAppUpdateStore.resetForTests();
    mobileWolStore.resetForTests();
    homeSessionPrTesting.reset();
    remoteSessionStore.clear();
    await clearFileBrowserCache();
    await clearCachedHomeListSnapshot();
    await clearRemoteResourceCache();
    await clearPersistedUsageWidgetFallback();
  });

  afterEach(() => {
    setActiveSelfHostedRelay(null);
    setMobileAuthOwner(null);
    resetRegisteredProjectsCacheForTests();
    installUsageWidgetFallbackStorage(null);
  });

  it('keeps old lists across restart without reviving online status or treating project paths as current', async () => {
    const owner = getMobileAuthOwner();
    const relayKey = coldStartRelayKey(null);
    const relayGen = getSelfHostedRelayRouteGeneration();
    const old = Date.now() - 365 * 24 * 60 * 60_000;
    await activateDeviceDirectoryScope(owner.accountKey, relayKey);
    await activateRegisteredProjectsScope(owner.accountKey, relayKey);
    putCachedDeviceDirectory(owner, relayGen, [makeDevice('dev-1', 'Studio')], old);
    putCachedRegisteredProjects(captureRegisteredProjectsScope(), 'dev-1', [
      { path: '/repo', lastUsedAt: '2025-01-01', exists: true },
    ], old);
    putCachedSideChats(captureSideChatsCacheScope('dev-1'), 'dev-1', 'parent', {
      rows: [makeSession({ id: 'child', source: 'side-chat', parentSessionId: 'parent' })], count: 1,
    }, old);
    expect(getCachedSideChats('dev-1', 'parent')?.rows.map(row => row.id)).toEqual(['child']);
    await Promise.all([flushDeviceDirectoryCache(), flushRegisteredProjectsCache()]);
    clearDeviceDirectoryCache();
    await activateRegisteredProjectsScope('', '');
    await activateDeviceDirectoryScope(owner.accountKey, relayKey);
    await activateRegisteredProjectsScope(owner.accountKey, relayKey);
    expect(getCachedDeviceDirectory()).toBeNull();
    expect(getCachedDeviceDirectory(Date.now(), true)?.[0]).toMatchObject({
      name: 'Studio', online: false, busy: false, remoteControlEnabled: false, remoteDesktopEnabled: false,
    });
    expect(getCachedRegisteredProjects('dev-1')).toMatchObject({ stale: true, rows: [{ path: '/repo' }] });
    expect(getCachedRegisteredProjects('dev-1')?.allRows[0].exists).toBeUndefined();
    putCachedRegisteredProjects(captureRegisteredProjectsScope(), 'dev-1', []);
    expect(getCachedRegisteredProjects('dev-1')?.rows).toEqual([]);
    putCachedDeviceDirectory(owner, relayGen, []);
    expect(getCachedDeviceDirectory(Date.now(), true)).toEqual([]);
  });

  it('keeps project directories already known to be missing disabled in stale snapshots', async () => {
    const owner = getMobileAuthOwner();
    const relayKey = coldStartRelayKey(null);
    const old = Date.now() - 365 * 24 * 60 * 60_000;
    await activateRegisteredProjectsScope(owner.accountKey, relayKey);
    putCachedRegisteredProjects(captureRegisteredProjectsScope(), 'dev-1', [
      { path: '/repo', lastUsedAt: '2025-01-01', exists: true },
      { path: '/gone', lastUsedAt: '2025-01-01', exists: false },
    ], old);
    const stale = getCachedRegisteredProjects('dev-1');
    expect(stale?.stale).toBe(true);
    expect(stale?.rows).toEqual([{ path: '/repo', lastUsedAt: '2025-01-01' }]);
    const merged = mergeRecentWorkspaceOptions({
      sessionWorkspaces: [],
      hostRecentWorkdirs: stale?.allRows ?? [],
      hostAuthoritative: !stale?.stale,
      deviceId: 'dev-1',
    });
    expect(merged.find((item) => item.workingDir === '/repo')?.exists).toBeUndefined();
    expect(merged.find((item) => item.workingDir === '/gone')?.exists).toBe(false);
  });

  describe('deviceDirectoryCache', () => {
    it('persists, hydrates, scrubs secret fields, mutates, and isolates across account and relay switches', async () => {
      const ownerA = getMobileAuthOwner();
      const relayKeyOfficial = coldStartRelayKey(null);
      await activateDeviceDirectoryScope(ownerA.accountKey, relayKeyOfficial);

      const dirtyDevice = {
        ...makeDevice('dev-1', 'Workstation'),
        authToken: 'Bearer secret-token',
      } as unknown as DeviceView;
      putCachedDeviceDirectory(ownerA, getSelfHostedRelayRouteGeneration(), [dirtyDevice]);
      expect(getCachedDeviceDirectory()?.map((d) => d.deviceId)).toEqual(['dev-1']);

      renameCachedDeviceDirectoryEntry(ownerA, getSelfHostedRelayRouteGeneration(), 'dev-1', 'Studio Pro');
      expect(getCachedDeviceDirectory()?.[0]?.name).toBe('Studio Pro');

      await flushDeviceDirectoryCache();
      const persistedValues = [...mockAsyncStorage.store.values()];
      expect(persistedValues.length).toBe(1);
      expect(persistedValues[0]).not.toContain('Bearer secret-token');
      expect(persistedValues[0]).toContain('Studio Pro');

      clearDeviceDirectoryCache();
      expect(getCachedDeviceDirectory()).toBeNull();
      await activateDeviceDirectoryScope(ownerA.accountKey, relayKeyOfficial);
      expect(getCachedDeviceDirectory()?.[0]?.name).toBe('Studio Pro');

      const staleOwner = ownerA;
      const staleRelayGen = getSelfHostedRelayRouteGeneration();
      setActiveSelfHostedRelay(RELAY_A);
      expect(getCachedDeviceDirectory()).toBeNull();

      putCachedDeviceDirectory(staleOwner, staleRelayGen, [makeDevice('dev-stale', 'Stale')]);
      expect(getCachedDeviceDirectory()).toBeNull();

      const ownerOnRelayA = getMobileAuthOwner();
      await activateDeviceDirectoryScope(ownerOnRelayA.accountKey, coldStartRelayKey(RELAY_A));
      putCachedDeviceDirectory(ownerOnRelayA, getSelfHostedRelayRouteGeneration(), [makeDevice('dev-relay', 'Relay Box')]);
      expect(getCachedDeviceDirectory()?.map((d) => d.deviceId)).toEqual(['dev-relay']);
      removeCachedDeviceDirectoryEntry(ownerOnRelayA, getSelfHostedRelayRouteGeneration(), 'dev-relay');
      expect(getCachedDeviceDirectory()).toEqual([]);

      setMobileAuthOwner('user-b', 'cn');
      expect(getCachedDeviceDirectory()).toBeNull();

      await clearDeviceDirectoryAccount(ownerA.accountKey);
      await clearPersistedDeviceDirectoryCache();
      expect(mockAsyncStorage.store.size).toBe(0);
    });
  });

  describe('fileBrowserCache', () => {
    it('isolates exportUrlKey and caches by account and relay, and clearFileBrowserCache wipes all 8 memory maps plus persisted keys', async () => {
      const futureExpiry = new Date(Date.now() + 10 * 60_000).toISOString();
      const keyUserAOfficial = fileBrowserTesting.exportUrlKey('dev-1', '/repo', 'a.txt', 100, '');

      storeCachedListing('scope', '/repo', 'dir', [{ name: 'a.txt', kind: 'file', size: 10, mtimeMs: 1 } as never]);
      storeCachedPreviewText('scope', '/repo', 'a.txt', 1, { lines: ['hello'], totalLines: 1, truncated: false }, 'dev-1');
      storeCachedExportUrl('dev-1', '/repo', 'a.txt', 100, 'https://dl.example/a', futureExpiry);
      storeCachedExportUpload('dev-1', '/repo', 'a.txt', 100, { ossKey: 'k1', mimeType: 'text/plain', size: 10 });

      const maker = {
        fileBrowser: {
          cacheScope: 'scope',
          readFile: vi.fn(async () => ({ ok: true as const, data: { content: 'snippet body' } })),
          listAllFiles: vi.fn(async () => ({ files: ['a.txt'], truncated: false })),
        },
      } as unknown as Pick<MobileMakerTransport, 'fileBrowser'>;
      expect(await loadDocSnippet(maker, '/repo', 'a.txt', 1, 10)).toBe('snippet body');
      expect(await loadAllFilesIndex(maker, '/repo', 50)).toEqual({ files: ['a.txt'], truncated: false });
      await setImmediate();

      expect(getCachedListingSync('scope', '/repo', 'dir')).toHaveLength(1);
      expect(getCachedDocSnippetSync('scope', '/repo', 'a.txt', 1)).toBe('snippet body');
      expect(getCachedPreviewText('scope', '/repo', 'a.txt', 1, 'dev-1')?.lines).toEqual(['hello']);
      expect(getCachedExportEntry('dev-1', '/repo', 'a.txt', 100)?.url).toBe('https://dl.example/a');
      expect(getCachedExportUpload('dev-1', '/repo', 'a.txt', 100)?.ossKey).toBe('k1');
      expect([...mockAsyncStorage.store.keys()].some((k) => k.startsWith('xdt.fileBrowserListing.v2.'))).toBe(true);
      expect([...mockAsyncStorage.store.keys()].some((k) => k.startsWith('xdt.fileBrowserSnippet.v2.'))).toBe(true);

      setActiveSelfHostedRelay(RELAY_A);
      const keyUserARelayA = fileBrowserTesting.exportUrlKey('dev-1', '/repo', 'a.txt', 100, '');
      expect(keyUserARelayA).not.toBe(keyUserAOfficial);
      expect(getCachedListingSync('scope', '/repo', 'dir')).toBeNull();
      expect(await readCachedListing('scope', '/repo', 'dir')).toBeNull();
      expect(getCachedExportEntry('dev-1', '/repo', 'a.txt', 100)).toBeNull();

      setMobileAuthOwner('user-b', 'cn');
      const keyUserBRelayA = fileBrowserTesting.exportUrlKey('dev-1', '/repo', 'a.txt', 100, '');
      expect(keyUserBRelayA).not.toBe(keyUserARelayA);

      fileBrowserTesting.allFilesInflight.set('scan', {
        cap: 10,
        result: Promise.resolve({ files: [], truncated: false }),
        invalidated: false,
      });
      storeCachedListing('scope', '/repo', 'b', []);
      await setImmediate();

      await clearFileBrowserCache();
      expect(fileBrowserTesting.listingMemory.size).toBe(0);
      expect(fileBrowserTesting.snippetMemory.size).toBe(0);
      expect(fileBrowserTesting.previewTextMemory.size).toBe(0);
      expect(fileBrowserTesting.exportUrlMemory.size).toBe(0);
      expect(fileBrowserTesting.exportUploadMemory.size).toBe(0);
      expect(fileBrowserTesting.allFilesMemory.size).toBe(0);
      expect(fileBrowserTesting.allFilesInflight.size).toBe(0);
      expect(
        [...mockAsyncStorage.store.keys()].filter(
          (k) => k.startsWith('xdt.fileBrowserListing.v2') || k.startsWith('xdt.fileBrowserSnippet.v2'),
        ),
      ).toEqual([]);
    });

    it('drops stale in-flight snippet and allFiles writebacks after account switch', async () => {
      const gate = Promise.withResolvers<void>();
      const maker = {
        fileBrowser: {
          cacheScope: 'scope',
          readFile: vi.fn(async () => {
            await gate.promise;
            return { ok: true as const, data: { content: 'stale-secret' } };
          }),
          listAllFiles: vi.fn(async () => {
            await gate.promise;
            return { files: ['secret.env'], truncated: false };
          }),
        },
      } as unknown as Pick<MobileMakerTransport, 'fileBrowser'>;
      const snippetPromise = loadDocSnippet(maker, '/repo', 'secret.env', 7, 12);
      const filesPromise = loadAllFilesIndex(maker, '/repo', 50);

      setMobileAuthOwner('user-b', 'cn');
      gate.resolve();
      await Promise.all([snippetPromise, filesPromise]);

      expect(fileBrowserTesting.snippetMemory.size).toBe(0);
      expect(fileBrowserTesting.allFilesMemory.size).toBe(0);
    });
  });

  describe('worktreeRepoCache and registeredProjectsCache', () => {
    it('caches worktree state, invalidates on mutation, and clears on auth and relay switch', () => {
      const scope = captureWorktreeRepoCacheScope();
      putCachedWorktreeDetectCwd(scope, 'dev-1', '/repo', {
        isGitRepo: true,
        isInsideWorktree: false,
        gitInstalled: true,
        repoRoot: '/repo',
        currentBranch: 'main',
      });
      putCachedWorktreeBranches(scope, 'dev-1', '/repo', {
        branches: ['main', 'feat/cache'],
        remoteDefaultBranch: 'main',
      });
      putCachedBranchSyncStatus(scope, 'dev-1', '/repo', 'main', {
        ok: true,
        ahead: 0,
        behind: 2,
        dirty: false,
        hasUpstream: true,
      } as never);
      putCachedCheckoutStatus(scope, 'dev-1', '/repo', {
        branch: 'main',
        dirty: false,
        files: [],
        sessions: [],
        occupied: [],
        stashes: [],
      } as never);

      expect(getCachedWorktreeDetectCwd('dev-1', '/repo')?.currentBranch).toBe('main');
      expect(getCachedWorktreeBranches('dev-1', '/repo')?.branches).toEqual(['main', 'feat/cache']);
      expect(getCachedBranchSyncStatus('dev-1', '/repo', 'main')).not.toBeNull();
      expect(getCachedCheckoutStatus('dev-1', '/repo')).not.toBeNull();

      invalidateWorktreeRepoCache('dev-1', '/repo');
      expect(getCachedWorktreeBranches('dev-1', '/repo')).toBeNull();
      expect(getCachedBranchSyncStatus('dev-1', '/repo', 'main')).toBeNull();
      expect(getCachedCheckoutStatus('dev-1', '/repo')).toBeNull();
      expect(getCachedWorktreeDetectCwd('dev-1', '/repo')).not.toBeNull();

      setActiveSelfHostedRelay(RELAY_A);
      expect(getCachedWorktreeDetectCwd('dev-1', '/repo')).toBeNull();

      putCachedWorktreeDetectCwd(scope, 'dev-1', '/repo', {
        isGitRepo: true,
        isInsideWorktree: false,
        gitInstalled: true,
        repoRoot: '/repo',
        currentBranch: 'stale',
      });
      expect(getCachedWorktreeDetectCwd('dev-1', '/repo')).toBeNull();
    });

    it('persists registered projects per account and relay and supports row removal', async () => {
      const owner = getMobileAuthOwner();
      await activateRegisteredProjectsScope(owner.accountKey, coldStartRelayKey(null));
      const scope = captureRegisteredProjectsScope();
      putCachedRegisteredProjects(scope, 'dev-1', [
        { path: '/repo-a', lastUsedAt: '2026-01-02T00:00:00.000Z', exists: true },
        { path: '/repo-b', lastUsedAt: '2026-01-01T00:00:00.000Z', exists: true },
      ]);
      expect(getCachedRegisteredProjects('dev-1')?.rows.map((r) => r.path)).toEqual(['/repo-a', '/repo-b']);

      removeCachedRegisteredProjectRow('dev-1', '/repo-a');
      expect(getCachedRegisteredProjects('dev-1')?.rows.map((r) => r.path)).toEqual(['/repo-b']);

      await flushRegisteredProjectsCache();
      setActiveSelfHostedRelay(RELAY_A);
      expect(getCachedRegisteredProjects('dev-1')).toBeNull();

      setActiveSelfHostedRelay(null);
      await activateRegisteredProjectsScope(getMobileAuthOwner().accountKey, coldStartRelayKey(null));
      expect(getCachedRegisteredProjects('dev-1')?.rows.map((r) => r.path)).toEqual(['/repo-b']);

      await clearPersistedRegisteredProjectsCache();
      expect(getCachedRegisteredProjects('dev-1')).toBeNull();
    });
  });

  describe('automationsCacheStore', () => {
    it('persists schedules and retains detail/runs per account and relay, clearing on switch', async () => {
      const owner = getMobileAuthOwner();
      const relayKey = coldStartRelayKey(null);
      const relayGen = getSelfHostedRelayRouteGeneration();
      await activateAutomationsCacheScope(owner.accountKey, relayKey);

      const schedule = makeSchedule('sched-1', 'Nightly CI');
      syncAutomationsMemoryCache(
        owner,
        relayKey,
        relayGen,
        [{ deviceId: 'dev-1', deviceName: 'Mac', online: true }],
        {
          'dev-1': { schedules: [schedule], loading: false, loadedOnce: true, error: null },
        },
      );
      writeDetailRunsCache(owner, relayKey, relayGen, {
        details: { 'dev-1::sched-1': { schedule, loading: false, error: null } },
        runs: {
          'dev-1::sched-1': {
            runs: [],
            loading: false,
            loadingMore: false,
            error: null,
            limit: 15,
            hasMore: false,
          },
        },
      });
      await flushAutomationsCache();

      clearAutomationsMemoryCache();
      expect(readAutomationsMemoryCache(owner, relayKey, relayGen)).toBeNull();
      expect(readDetailRunsCache(owner, relayKey, relayGen)).toBeNull();

      await activateAutomationsCacheScope(owner.accountKey, relayKey);
      const hydrated = readAutomationsMemoryCache(owner, relayKey, relayGen);
      expect(hydrated?.byDevice['dev-1']?.schedules.map((s) => s.id)).toEqual(['sched-1']);

      clearAutomationsMemoryCache();
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.now() + 366 * 24 * 60 * 60_000);
        await activateAutomationsCacheScope(owner.accountKey, relayKey);
        const old = readAutomationsMemoryCache(owner, relayKey, relayGen);
        expect(old?.targets[0]).toMatchObject({ deviceName: 'Mac', online: false });
        expect(old?.byDevice['dev-1']?.schedules.map(s => s.id)).toEqual(['sched-1']);
      } finally {
        vi.useRealTimers();
      }

      setActiveSelfHostedRelay(RELAY_A);
      expect(readAutomationsMemoryCache(getMobileAuthOwner(), coldStartRelayKey(RELAY_A), getSelfHostedRelayRouteGeneration())).toBeNull();

      await clearPersistedAutomationsCache();
      expect([...mockAsyncStorage.store.keys()].filter((k) => k.startsWith('xdt.mobileAutomations.v1.'))).toEqual([]);
    });
  });

  describe('sideChatsCache', () => {
    it('keeps the latest page total across detail reads, partial rows and local drafts until a confirmed refresh', () => {
      const parent = makeSession({ id: 'parent-1', deviceLinkDeviceId: 'dev-1' });
      const child = makeSession({ id: 'side-1', deviceLinkDeviceId: 'dev-1', source: 'side-chat', parentSessionId: parent.id });
      const scope = captureSideChatsCacheScope();
      const total = () => remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)?.sideChatCount;
      remoteSessionStore.setDeviceSessions('dev-1', 'Mac Studio', [parent]);
      putCachedSideChats(scope, 'dev-1', parent.id, { confirmedHostIds: [child.id, 'side-2'], count: 2 });
      expect(total()).toBe(2);
      remoteSessionStore.setDeviceSessions('dev-1', 'Mac Studio', [{ ...parent, sideChatCount: 3 }]);
      remoteSessionStore.setDeviceSessions('dev-1', 'Mac Studio', [parent]);
      upsertCachedSideChatRow('dev-1', parent.id, child);
      upsertCachedSideChatRow('dev-1', parent.id, { ...child, id: 'draft', pendingLocalCreation: true });
      removeCachedSideChatRow('dev-1', parent.id, 'draft');
      expect(total()).toBe(3);
      remoteSessionStore.setDeviceSessions('dev-1', 'Mac Studio', [{ ...parent, sideChatCount: 0 }]);
      expect(total()).toBe(0);
    });

    it('rejects late side chat totals after a newer task page even when its count is unchanged', () => {
      const parent = makeSession({ id: 'main', deviceLinkDeviceId: 'dev-1', sideChatCount: 2 });
      const page = (sideChatCount: number) =>
        remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [{ ...parent, sideChatCount }]);
      const total = () => remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)?.sideChatCount;
      const read = () => {
        const scope = captureSideChatsCacheScope('dev-1', parent.id);
        return () => putCachedSideChats(scope, 'dev-1', parent.id, { confirmedHostIds: ['a', 'b'], count: 2 });
      };
      page(2);
      const beforeDelete = read();
      page(1);
      beforeDelete();
      expect(total()).toBe(1);
      const beforeRefresh = read();
      page(1);
      beforeRefresh();
      expect(total()).toBe(1);
      const afterRefresh = read();
      afterRefresh();
      expect(total()).toBe(2);
    });

    it('preserves confirmed side chat totals across legacy list refreshes that omit sideChatCount', () => {
      const parent = makeSession({ id: 'legacy-main', deviceLinkDeviceId: 'dev-1' });
      const total = () => remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)?.sideChatCount;

      remoteSessionStore.setDeviceSessions('dev-1', 'Legacy Computer', [parent]);
      const scopeDuringIdenticalRefresh = captureSideChatsCacheScope('dev-1', parent.id);
      remoteSessionStore.setDeviceSessions('dev-1', 'Legacy Computer', [parent]);
      putCachedSideChats(scopeDuringIdenticalRefresh, 'dev-1', parent.id, {
        confirmedHostIds: ['s1', 's2'],
        count: 2,
      });
      expect(total()).toBe(2);

      const scopeDuringChangedRefresh = captureSideChatsCacheScope('dev-1', parent.id);
      remoteSessionStore.setDeviceSessions('dev-1', 'Legacy Computer', [
        { ...parent, title: 'Renamed on legacy host' },
        makeSession({ id: 'other-task', deviceLinkDeviceId: 'dev-1' }),
      ]);
      putCachedSideChats(scopeDuringChangedRefresh, 'dev-1', parent.id, {
        confirmedHostIds: ['s1', 's2', 's3'],
        count: 3,
      });
      expect(total()).toBe(3);

      const lateParent = makeSession({ id: 'legacy-late', deviceLinkDeviceId: 'dev-1' });
      const scopeBeforeLegacyHydration = captureSideChatsCacheScope('dev-1', lateParent.id);
      remoteSessionStore.setDeviceSessions('dev-1', 'Legacy Computer', [parent, lateParent]);
      putCachedSideChats(scopeBeforeLegacyHydration, 'dev-1', lateParent.id, {
        confirmedHostIds: ['s4'],
        count: 1,
      });
      expect(remoteSessionStore.getHomeSessions().find(row => row.id === lateParent.id)?.sideChatCount).toBe(1);
    });

    it('advances the side chat count epoch on unchanged confirmations so older overlapping reads cannot regress Home', () => {
      const parent = makeSession({ id: 'main', deviceLinkDeviceId: 'dev-1', sideChatCount: 1 });
      const total = () => remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)?.sideChatCount;
      remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [parent]);

      const olderScope = captureSideChatsCacheScope('dev-1', parent.id);
      const newerScope = captureSideChatsCacheScope('dev-1', parent.id);
      const unchangedMutationEpoch = remoteSessionStore.captureDeviceSessionListMutationEpoch('dev-1');

      putCachedSideChats(newerScope, 'dev-1', parent.id, {
        confirmedHostIds: ['a'],
        count: 1,
      });
      expect(total()).toBe(1);
      expect(remoteSessionStore.isDeviceSessionListMutationEpochCurrent('dev-1', unchangedMutationEpoch)).toBe(true);

      putCachedSideChats(olderScope, 'dev-1', parent.id, {
        confirmedHostIds: ['a', 'b'],
        count: 2,
      });
      expect(total()).toBe(1);

      const freshScope = captureSideChatsCacheScope('dev-1', parent.id);
      putCachedSideChats(freshScope, 'dev-1', parent.id, {
        confirmedHostIds: ['a', 'b'],
        count: 2,
      });
      expect(total()).toBe(2);
    });

    it('preserves newer overlapping side chat confirmations when an older read completes first', () => {
      const parent = makeSession({ id: 'main', deviceLinkDeviceId: 'dev-1', sideChatCount: 2 });
      const total = () => remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)?.sideChatCount;
      remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [parent]);

      const olderScope = captureSideChatsCacheScope('dev-1', parent.id);
      const newerScope = captureSideChatsCacheScope('dev-1', parent.id);
      const unchangedMutationEpoch = remoteSessionStore.captureDeviceSessionListMutationEpoch('dev-1');

      putCachedSideChats(olderScope, 'dev-1', parent.id, {
        confirmedHostIds: ['a', 'b'],
        count: 2,
      });
      expect(total()).toBe(2);
      expect(remoteSessionStore.isDeviceSessionListMutationEpochCurrent('dev-1', unchangedMutationEpoch)).toBe(true);

      putCachedSideChats(newerScope, 'dev-1', parent.id, {
        confirmedHostIds: ['a'],
        count: 1,
      });
      expect(total()).toBe(1);

      const secondOlderScope = captureSideChatsCacheScope('dev-1', parent.id);
      const secondNewerScope = captureSideChatsCacheScope('dev-1', parent.id);
      putCachedSideChats(secondOlderScope, 'dev-1', parent.id, {
        confirmedHostIds: ['a', 'b', 'c'],
        count: 3,
      });
      expect(total()).toBe(3);

      putCachedSideChats(secondNewerScope, 'dev-1', parent.id, {
        confirmedHostIds: ['a'],
        count: 1,
      });
      expect(total()).toBe(1);

      const prePageOlderScope = captureSideChatsCacheScope('dev-1', parent.id);
      const prePageNewerScope = captureSideChatsCacheScope('dev-1', parent.id);
      remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [{ ...parent, sideChatCount: 4 }]);
      putCachedSideChats(prePageOlderScope, 'dev-1', parent.id, {
        confirmedHostIds: ['a'],
        count: 1,
      });
      putCachedSideChats(prePageNewerScope, 'dev-1', parent.id, {
        confirmedHostIds: ['a', 'b'],
        count: 2,
      });
      expect(total()).toBe(4);
    });

    it('orders task pages and side chat reads by start even when the page installs first', () => {
      const parent = makeSession({ id: 'main', deviceLinkDeviceId: 'dev-1', sideChatCount: 2 });
      remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [parent]);
      const sideChatCountOrder = remoteSessionStore.captureSideChatCountOrder();
      const newer = captureSideChatsCacheScope('dev-1', parent.id);
      remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [parent], {
        status: 'active', subscription: 1, sideChatCountOrder,
      });
      putCachedSideChats(newer, 'dev-1', parent.id, { confirmedHostIds: ['a'], count: 1 });
      expect(remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)?.sideChatCount).toBe(1);
    });

    it.each(['append', 'refresh', 'legacy'] as const)('keeps a newer ID confirmation before parent arrival via %s', (mode) => {
      const parent = makeSession({ id: 'late', deviceLinkDeviceId: 'dev-1' });
      const child = makeSession({ id: 'a', source: 'side-chat', parentSessionId: parent.id, deviceLinkDeviceId: 'dev-1' });
      const pages = { filter: 'all' as const, cursors: [], legacy: false };
      remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [child], undefined, pages);
      const sideChatCountOrder = remoteSessionStore.captureSideChatCountOrder();
      const older = captureSideChatsCacheScope('dev-1', parent.id);
      const newer = captureSideChatsCacheScope('dev-1', parent.id);
      putCachedSideChats(newer, 'dev-1', parent.id, { confirmedHostIds: ['a'] });
      putCachedSideChats(older, 'dev-1', parent.id, { confirmedHostIds: ['a', 'b'] });
      const stale = { ...parent, sideChatCount: 2 };
      if (mode === 'append') {
        expect(remoteSessionStore.appendDeviceTaskPage('dev-1', pages, { ...pages }, [stale], sideChatCountOrder)).toBe(true);
      } else {
        remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [mode === 'legacy' ? parent : stale], {
          status: 'active', subscription: 1, sideChatCountOrder,
        });
      }
      const total = () => remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)?.sideChatCount;
      expect(total()).toBe(1);
      putCachedSideChats(older, 'dev-1', parent.id, { confirmedHostIds: [] });
      expect(total()).toBe(1);
      remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [{ ...parent, sideChatCount: 3 }]);
      expect(total()).toBe(3);
    });

    it.each(['refresh', 'legacy', 'append', 'append legacy'] as const)(
      'orders side chat confirmations before and after a re-linked device takes over via %s', (mode) => {
        const parent = makeSession({ id: 'main', deviceLinkDeviceId: 'retired' });
        const pages = { filter: 'all' as const, cursors: [], legacy: false };
        remoteSessionStore.setDeviceIdentity([{ deviceId: 'current', name: 'Computer' }]);
        remoteSessionStore.setDeviceSessions('retired', 'Computer', [parent]);
        remoteSessionStore.setDeviceSessions('current', 'Computer', [], undefined, pages);
        const sideChatCountOrder = remoteSessionStore.captureSideChatCountOrder();
        const older = captureSideChatsCacheScope('current', parent.id);
        remoteSessionStore.setSideChatCount('current', parent.id, 1);
        const newer = captureSideChatsCacheScope('current', parent.id);
        const stale = { ...parent, sideChatCount: 2 };
        const row = mode.includes('legacy') ? parent : stale;
        const list = { status: 'active' as const, subscription: 1, sideChatCountOrder };
        if (mode.startsWith('append')) {
          expect(remoteSessionStore.appendDeviceTaskPage('current', pages, { ...pages }, [row], sideChatCountOrder)).toBe(true);
        } else {
          remoteSessionStore.setDeviceSessions('current', 'Computer', [row], list);
        }
        const current = () => remoteSessionStore.getHomeSessions().find(row => row.id === parent.id);
        expect(current()).toMatchObject({ deviceLinkDeviceId: 'current', sideChatCount: 1 });
        expect(older?.isCountCurrent?.()).toBe(false);
        putCachedSideChats(newer, 'current', parent.id, { confirmedHostIds: ['a', 'b', 'c'], count: 3 });
        expect(current()?.sideChatCount).toBe(3);
        remoteSessionStore.setDeviceSessions('current', 'Computer', [stale], list);
        expect(current()?.sideChatCount).toBe(3);
        remoteSessionStore.setDeviceSessions('current', 'Computer', [{ ...parent, sideChatCount: 0 }]);
        expect(current()?.sideChatCount).toBe(0);
      },
    );

    it('does not carry a side chat confirmation between unrelated devices with the same parent id', () => {
      const parent = makeSession({ id: 'main' });
      remoteSessionStore.setDeviceIdentity([{ deviceId: 'current', name: 'Computer' }]);
      remoteSessionStore.setDeviceSessions('other', 'Other computer', [parent]);
      const sideChatCountOrder = remoteSessionStore.captureSideChatCountOrder();
      remoteSessionStore.setSideChatCount('other', parent.id, 4);
      const inFlight = captureSideChatsCacheScope('other', parent.id);
      remoteSessionStore.setDeviceSessions('current', 'Computer', [{ ...parent, sideChatCount: 2 }], {
        status: 'active', subscription: 1, sideChatCountOrder,
      });
      expect(inFlight?.isCountCurrent?.()).toBe(false);
      expect(remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)).toMatchObject({
        deviceLinkDeviceId: 'current', sideChatCount: 2,
      });
    });

    it('bounds pending side chat confirmations to their device, cache scope and request order', () => {
      const parent = makeSession({ id: 'late', deviceLinkDeviceId: 'dev-1', sideChatCount: 2 });
      const confirm = (device: string) => putCachedSideChats(captureSideChatsCacheScope(device, parent.id), device, parent.id, {
        confirmedHostIds: [],
      });
      const install = (sideChatCountOrder: number) => {
        remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [parent], { status: 'active', subscription: 1, sideChatCountOrder });
        expect(remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)?.sideChatCount).toBe(2);
        remoteSessionStore.setDeviceSessions('dev-1', 'Computer', []);
      };
      const oldPage = remoteSessionStore.captureSideChatCountOrder();
      confirm('dev-2');
      install(oldPage);
      confirm('dev-1');
      clearSideChatsCache();
      install(oldPage);
      confirm('dev-1');
      install(remoteSessionStore.captureSideChatCountOrder());
    });

    it('keeps a newer unchanged count when a delayed task page updates other fields', () => {
      const parent = makeSession({ id: 'main', deviceLinkDeviceId: 'dev-1', sideChatCount: 1 });
      remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [parent]);
      const sideChatCountOrder = remoteSessionStore.captureSideChatCountOrder();
      const newer = captureSideChatsCacheScope('dev-1', parent.id);
      putCachedSideChats(newer, 'dev-1', parent.id, { confirmedHostIds: ['a'], count: 1 });
      remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [{ ...parent, title: 'Updated', sideChatCount: 2 }], {
        status: 'active', subscription: 1, sideChatCountOrder,
      });
      expect(remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)).toMatchObject({
        title: 'Updated', sideChatCount: 1,
      });
    });

    it('invalidates pending task-page mutations when installing a changed confirmed side chat total', () => {
      const parent = makeSession({ id: 'main', deviceLinkDeviceId: 'dev-1', sideChatCount: 2 });
      remoteSessionStore.setDeviceSessions('dev-1', 'Computer', [parent]);
      const unchangedEpoch = remoteSessionStore.captureDeviceSessionListMutationEpoch('dev-1');
      putCachedSideChats(captureSideChatsCacheScope('dev-1', parent.id), 'dev-1', parent.id, {
        confirmedHostIds: ['a', 'b'],
        count: 2,
      });
      expect(remoteSessionStore.isDeviceSessionListMutationEpochCurrent('dev-1', unchangedEpoch)).toBe(true);

      const pendingPageEpoch = remoteSessionStore.captureDeviceSessionListMutationEpoch('dev-1');
      putCachedSideChats(captureSideChatsCacheScope('dev-1', parent.id), 'dev-1', parent.id, {
        confirmedHostIds: ['a'],
        count: 1,
      });
      expect(remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)?.sideChatCount).toBe(1);
      expect(remoteSessionStore.isDeviceSessionListMutationEpochCurrent('dev-1', pendingPageEpoch)).toBe(false);
    });

    it('reseeds without double-decrementing deferred closes or overwriting fresher totals from an older cache', () => {
      const parent = makeSession({ id: 'parent-2', deviceLinkDeviceId: 'dev-1', title: 'Main Task', sideChatCount: 2 });
      const first = makeSession({ id: 'side-1', deviceLinkDeviceId: 'dev-1', source: 'side-chat', parentSessionId: parent.id });
      const second = makeSession({ id: 'side-2', deviceLinkDeviceId: 'dev-1', source: 'side-chat', parentSessionId: parent.id });
      const scope = captureSideChatsCacheScope();
      const total = () => remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)?.sideChatCount;
      const reseed = vi.fn();
      const offReseed = remoteSessionStore.registerReseedHandler('dev-1', reseed);

      try {
        remoteSessionStore.setDeviceSessions('dev-1', 'Mac Studio', [parent, first, second]);
        putCachedSideChats(scope, 'dev-1', parent.id, { rows: [first, second], parent, confirmedHostIds: ['side-1', 'side-2'], count: 2 });
        removeCachedSideChatRow('dev-1', parent.id, 'side-1', scope);
        expect(reseed).toHaveBeenCalledTimes(1);
        remoteSessionStore.setDeviceSessions('dev-1', 'Mac Studio', [{ ...parent, sideChatCount: 1 }]);
        remoteSessionStore.applySessionPatch('dev-1', 'side-1', { status: 'deleted' });
        expect(total()).toBe(1);
        expect(reseed).toHaveBeenCalledTimes(2);

        remoteSessionStore.setDeviceSessions('dev-1', 'Mac Studio', [{ ...parent, sideChatCount: 3 }, first]);
        putCachedSideChats(scope, 'dev-1', parent.id, { rows: [first, second], parent, confirmedHostIds: ['side-1', 'side-2'], count: 2 });
        remoteSessionStore.setDeviceSessions('dev-1', 'Mac Studio', [{ ...parent, sideChatCount: 3 }, first]);
        remoteSessionStore.applySessionPatch('dev-1', 'side-1', { status: 'deleted' });
        expect(total()).toBe(3);
        expect(reseed).toHaveBeenCalledTimes(3);
        removeCachedSideChatRow('dev-1', parent.id, 'side-1', scope);
        expect(total()).toBe(3);
        expect(reseed).toHaveBeenCalledTimes(4);
        removeCachedSideChatRow('dev-1', parent.id, 'side-2', scope);
        expect(total()).toBe(3);
        expect(reseed).toHaveBeenCalledTimes(5);
        const created = makeSession({ id: 'side-4', deviceLinkDeviceId: 'dev-1', source: 'side-chat', parentSessionId: parent.id });
        upsertCachedSideChatRow('dev-1', parent.id, created, scope);
        expect(total()).toBe(3);
        expect(reseed).toHaveBeenCalledTimes(6);
      } finally {
        offReseed();
      }
    });

    it('hydrates from remoteSessionStore, syncs optimistic upsert/remove, and clears on auth and relay switches', () => {
      const parent = makeSession({ id: 'parent-1', deviceLinkDeviceId: 'dev-1', title: 'Main Task' });
      const childFromStore = makeSession({
        id: 'side-1',
        deviceLinkDeviceId: 'dev-1',
        source: 'side-chat',
        parentSessionId: 'parent-1',
        title: 'Quick Check',
      });
      remoteSessionStore.setDeviceSessions('dev-1', 'Mac Studio', [parent, childFromStore]);

      const fromStore = getCachedSideChats('dev-1', 'parent-1');
      expect(fromStore?.parent?.id).toBe('parent-1');
      expect(fromStore?.rows.map((r) => r.id)).toEqual(['side-1']);

      const scope = captureSideChatsCacheScope();
      putCachedSideChats(scope, 'dev-1', 'parent-1', {
        rows: [childFromStore],
        parent,
        confirmedHostIds: ['side-1'],
        count: 1,
      });

      const created = makeSession({
        id: 'side-2',
        deviceLinkDeviceId: 'dev-1',
        source: 'side-chat',
        parentSessionId: 'parent-1',
        title: 'Follow-up',
      });
      const total = () => remoteSessionStore.getHomeSessions().find(row => row.id === parent.id)?.sideChatCount;
      expect(total()).toBe(1);
      upsertCachedSideChatRow('dev-1', 'parent-1', created);
      expect(total()).toBe(1);
      expect(getCachedSideChats('dev-1', 'parent-1')?.rows.map((r) => r.id)).toEqual(['side-1', 'side-2']);
      expect(getCachedSideChats('dev-1', 'parent-1')?.count).toBe(2);

      removeCachedSideChatRow('dev-1', 'parent-1', 'side-1');
      expect(getCachedSideChats('dev-1', 'parent-1')?.rows.map((r) => r.id)).toEqual(['side-2']);
      expect(getCachedSideChats('dev-1', 'parent-1')?.count).toBe(1);
      expect(total()).toBe(1);
      removeCachedSideChatRow('dev-1', 'parent-1', 'side-2');
      expect(total()).toBe(1);

      remoteSessionStore.clear();
      setActiveSelfHostedRelay(RELAY_A);
      expect(getCachedSideChats('dev-1', 'parent-1')).toBeNull();

      putCachedSideChats(scope, 'dev-1', 'parent-1', { rows: [created], parent, count: 1 });
      expect(getCachedSideChats('dev-1', 'parent-1')).toBeNull();
    });
  });

  describe('sideChatsCache scope fencing', () => {
    it('does not write a row captured under the previous owner into the new owner scope', () => {
      const parent = makeSession({ id: 'parent-1', deviceLinkDeviceId: 'dev-1', title: 'Main Task' });
      const existing = makeSession({ id: 'side-1', deviceLinkDeviceId: 'dev-1', source: 'side-chat', parentSessionId: 'parent-1' });
      const created = makeSession({ id: 'side-2', deviceLinkDeviceId: 'dev-1', source: 'side-chat', parentSessionId: 'parent-1' });
      const scope = captureSideChatsCacheScope();
      putCachedSideChats(scope, 'dev-1', 'parent-1', { rows: [existing], parent, confirmedHostIds: ['side-1'], count: 1 });

      setMobileAuthOwner('user-b', 'cn');
      const nextScope = captureSideChatsCacheScope();
      putCachedSideChats(nextScope, 'dev-1', 'parent-1', { rows: [existing], parent, confirmedHostIds: ['side-1'], count: 1 });

      upsertCachedSideChatRow('dev-1', 'parent-1', created, scope);
      removeCachedSideChatRow('dev-1', 'parent-1', 'side-1', scope);
      expect(getCachedSideChats('dev-1', 'parent-1')?.rows.map((r) => r.id)).toEqual(['side-1']);

      upsertCachedSideChatRow('dev-1', 'parent-1', created, nextScope);
      expect(getCachedSideChats('dev-1', 'parent-1')?.rows.map((r) => r.id)).toEqual(['side-1', 'side-2']);
    });
  });

  describe('relay-switch isolation across hardened mobile stores', () => {
    it('isolates mobileHomeListCache storage keys and clears memory on relay switch', async () => {
      expect(homeListTesting.storageKeyForUser('user-a')).toBe('xdt.mobileHomeListCache.v2.user-a');
      await cacheHomeListSnapshot('user-a', [makeSession({ id: 's-official' })]);
      expect((await getCachedHomeListSnapshot('user-a'))[0]?.sessions.map((s) => s.id)).toEqual(['s-official']);

      setActiveSelfHostedRelay(RELAY_A);
      expect(homeListTesting.storageKeyForUser('user-a')).toBe(
        `xdt.mobileHomeListCache.v2.user-a.${coldStartRelayKey(RELAY_A)}`,
      );
      expect(await getCachedHomeListSnapshot('user-a')).toEqual([]);

      await cacheHomeListSnapshot('user-a', [makeSession({ id: 's-relay-a' })]);
      expect((await getCachedHomeListSnapshot('user-a'))[0]?.sessions.map((s) => s.id)).toEqual(['s-relay-a']);

      setActiveSelfHostedRelay(RELAY_B);
      expect(await getCachedHomeListSnapshot('user-a')).toEqual([]);

      setActiveSelfHostedRelay(null);
      expect((await getCachedHomeListSnapshot('user-a'))[0]?.sessions.map((s) => s.id)).toEqual(['s-official']);
    });

    it('isolates remoteResourceCache keys and clears snapshots on relay switch', async () => {
      await cacheRemoteResourceHome('user-a', [
        {
          id: 'teammates',
          title: 'Teammates',
          resourceKind: 'bot',
          placement: 'home-scope',
          targets: [{ deviceId: 'dev-1', deviceName: 'Mac' }],
        },
      ]);
      expect(mockAsyncStorage.store.has('cindy.remoteResources.v1.user-a')).toBe(true);
      expect(peekRemoteResourceSnapshot('user-a')?.home).toHaveLength(1);

      setActiveSelfHostedRelay(RELAY_A);
      expect(peekRemoteResourceSnapshot('user-a')).toBeUndefined();
      expect((await readRemoteResourceSnapshot('user-a')).home).toEqual([]);

      await cacheRemoteResourceHome('user-a', [
        {
          id: 'teammates',
          title: 'Relay Teammates',
          resourceKind: 'bot',
          placement: 'home-scope',
          targets: [{ deviceId: 'dev-relay', deviceName: 'Relay Mac' }],
        },
      ]);
      expect(mockAsyncStorage.store.has(`cindy.remoteResources.v1.user-a.${coldStartRelayKey(RELAY_A)}`)).toBe(true);

      setActiveSelfHostedRelay(null);
      expect(peekRemoteResourceSnapshot('user-a')).toBeUndefined();
      expect((await readRemoteResourceSnapshot('user-a')).home[0]?.title).toBe('Teammates');
    });

    it('isolates homeSessionPrStore keys and clears in-memory entries on relay switch', async () => {
      expect(homeSessionPrTesting.storageKeyForUser('user-a')).toBe('cindy.mobile.homeSessionPr.v1.user-a');
      const key = homeSessionPrCacheKey('scope', 'dev-1', 'sess-1');
      refreshHomeSessionPr(
        key,
        () => Promise.resolve({
          ref: {
            id: 'pr-42',
            url: 'https://github.com/acme/app/pull/42',
            owner: 'acme',
            repo: 'app',
            prNumber: 42,
            sessionId: 'sess-1',
            firstSeenAt: 1,
            lastSeenAt: 10,
          },
          status: null,
        }),
        { now: 1000 },
      );
      await setImmediate();
      expect(readHomeSessionPr(key)?.ref.prNumber).toBe(42);

      setActiveSelfHostedRelay(RELAY_A);
      expect(homeSessionPrTesting.storageKeyForUser('user-a')).toBe(
        `cindy.mobile.homeSessionPr.v1.user-a.${coldStartRelayKey(RELAY_A)}`,
      );
      expect(readHomeSessionPr(key)).toBeNull();
      await hydrateHomeSessionPr('scope', 'user-a');
      expect(readHomeSessionPr(key)).toBeNull();
      await clearHomeSessionPrCache();
    });

    it('resets composerPaletteCache, machineStatusStore, peerAppUpdateStore, and wolStore on relay switch and fences stale probes', async () => {
      const paletteKey = buildComposerPaletteCacheKey('dev-1', 'cc', '/repo', 'sess-1');
      writeAtResourceScanCache(paletteKey, { items: [], truncated: false });
      writeSlashCommandCache(paletteKey, []);
      expect(readAtResourceScanCache(paletteKey)).not.toBeNull();
      expect(readSlashCommandCache(paletteKey)).not.toBeNull();

      const gate = Promise.withResolvers<void>();
      const slowMachineInvoke = vi.fn(async () => {
        await gate.promise;
        return {
          cpuPercent: 12,
          memoryUsedBytes: 1024,
          memoryTotalBytes: 4096,
          diskUsedBytes: 100,
          diskTotalBytes: 200,
          uptimeSec: 50,
          loadAvg1m: 0.5,
        };
      });
      const slowUpdateInvoke = vi.fn(async () => {
        await gate.promise;
        return { state: 'up-to-date', currentVersion: '1.2.3' };
      });
      const slowWolInvoke = vi.fn(async () => {
        await gate.promise;
        return { wakeableTargets: [{ deviceId: 'dev-sleep' }], remotePowerEnabled: true };
      });

      const p1 = probeMachineStatus(slowMachineInvoke as unknown as MachineStatusInvoker, 'dev-1');
      const p2 = probeMobilePeerUpdate(slowUpdateInvoke as unknown as PeerAppUpdateInvoker, 'dev-1');
      const p3 = probeMobileWolProxy(slowWolInvoke as unknown as MachineStatusInvoker, 'dev-1');

      setActiveSelfHostedRelay(RELAY_A);
      expect(readAtResourceScanCache(paletteKey)).toBeNull();
      expect(readSlashCommandCache(paletteKey)).toBeNull();

      gate.resolve();
      await Promise.all([p1, p2, p3]);

      expect(machineStatusStore.getSnapshot().entries.size).toBe(0);
      expect(peerAppUpdateStore.getSnapshot().entries.size).toBe(0);
      expect(mobileWolStore.getSnapshot().proxyEntries.size).toBe(0);
    });

    it('persists usageWidgetSync fallback via AsyncStorage when native module is absent and clears on relay switch', async () => {
      writeUsageWidgetStore({
        version: 2,
        accountId: 'user-a',
        autoDeviceId: 'dev-1',
        computers: [{ id: 'dev-1', name: 'Mac Mini' }],
        states: {},
      });
      expect(readUsageWidgetStore()?.computers.map((c) => c.id)).toEqual(['dev-1']);
      await setImmediate();
      expect([...mockAsyncStorage.store.keys()].some((k) => k.startsWith('xdt.mobileUsageWidgetStore.v1.'))).toBe(true);

      setActiveSelfHostedRelay(RELAY_A);
      expect(readUsageWidgetStore()).toBeNull();
      await hydrateUsageWidgetFallbackStore();
      expect(readUsageWidgetStore()).toBeNull();

      setActiveSelfHostedRelay(null);
      await hydrateUsageWidgetFallbackStore();
      expect(readUsageWidgetStore()?.computers.map((c) => c.id)).toEqual(['dev-1']);

      clearUsageWidgetState();
      expect(readUsageWidgetStore()).toBeNull();
    });
  });
});
