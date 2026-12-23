import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __testing,
  cacheHomeListSnapshot,
  getCachedHomeListSnapshot,
  getHomeDeviceDeletions,
  getHomeDeviceDirectoryScopeKey,
  reconcileHomeDeviceDeletions,
  removeDeletedHomeDevice,
} from '@/session/mobileHomeListCache';
import type { RemoteSession } from '@/session/types';

const storageState = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { store.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { store.delete(key); }),
    getAllKeys: vi.fn(async () => [...store.keys()]),
    multiRemove: vi.fn(async (keys: readonly string[]) => { for (const key of keys) store.delete(key); }),
  };
});

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: storageState.getItem,
    setItem: storageState.setItem,
    removeItem: storageState.removeItem,
    getAllKeys: storageState.getAllKeys,
    multiRemove: storageState.multiRemove,
  },
}));

function isoAt(index: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
}

function makeSession(id: string, deviceId: string): RemoteSession {
  return {
    id,
    userId: 'user-1',
    title: `会话 ${id}`,
    workingDir: '/repo/demo',
    workspaceKind: 'project',
    model: 'claude-sonnet',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: isoAt(1),
    updatedAt: isoAt(1),
    deviceLinkDeviceId: deviceId,
    deviceLinkDeviceName: `电脑 ${deviceId}`,
    preview: '上次的回复预览',
  } as RemoteSession;
}

describe('mobileHomeListCache storage failure recovery', () => {
  beforeEach(() => {
    storageState.store.clear();
    storageState.getItem.mockReset().mockImplementation(async (key: string) => storageState.store.get(key) ?? null);
    storageState.setItem.mockReset().mockImplementation(async (key: string, value: string) => { storageState.store.set(key, value); });
    storageState.removeItem.mockReset().mockImplementation(async (key: string) => { storageState.store.delete(key); });
    storageState.getAllKeys.mockReset().mockImplementation(async () => [...storageState.store.keys()]);
    storageState.multiRemove.mockReset().mockImplementation(async (keys: readonly string[]) => { for (const key of keys) storageState.store.delete(key); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['scope-owner', 'legacy-copy'] as const)(
    'retries a confirmed deletion after a transient %s migration write error and keeps it deleted after the live filter clears',
    async (failurePoint) => {
      const accountId = `migration-retry-${failurePoint}`;
      const scopeKey = getHomeDeviceDirectoryScopeKey(`global:${accountId}`);
      const legacyKey = `xdt.mobileHomeListCache.v2.${accountId}`;
      const scopedKey = __testing.storageKeyForUser(accountId, scopeKey);
      storageState.store.set(legacyKey, JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        devices: [{
          deviceId: 'removed-device',
          deviceName: 'Removed device',
          sessions: [makeSession('removed-task', 'removed-device')],
        }],
      }));

      const failedKey = failurePoint === 'scope-owner' ? legacyKey : scopedKey;
      let failedOnce = false;
      storageState.setItem.mockImplementation(async (key: string, value: string) => {
        if (key === failedKey && !failedOnce) {
          failedOnce = true;
          throw new Error('temporary storage failure');
        }
        storageState.store.set(key, value);
      });

      await removeDeletedHomeDevice(accountId, 'removed-device', scopeKey);

      expect(failedOnce).toBe(true);
      expect(JSON.parse(storageState.store.get(scopedKey)!)).toMatchObject({
        devices: [],
        scopeOwner: expect.any(String),
      });

      const deletionSnapshot = getHomeDeviceDeletions(scopeKey);
      reconcileHomeDeviceDeletions(scopeKey, [{ deviceId: 'removed-device' }], deletionSnapshot);
      await expect(getCachedHomeListSnapshot(accountId, scopeKey)).resolves.toEqual([]);
    },
  );

  it('does not migrate legacy data when the first cold read of a persisted empty scope fails', async () => {
    const accountId = 'cold-read-storage-failure';
    const scopeKey = getHomeDeviceDirectoryScopeKey(`global:${accountId}`);
    const scopedKey = __testing.storageKeyForUser(accountId, scopeKey);
    const legacyKey = `xdt.mobileHomeListCache.v2.${accountId}`;
    await cacheHomeListSnapshot(accountId, [], scopeKey);
    const emptySnapshot = storageState.store.get(scopedKey)!;
    const scopeOwner = JSON.parse(emptySnapshot).scopeOwner as string;
    storageState.store.set(legacyKey, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      scopeOwner,
      devices: [{
        deviceId: 'removed-device',
        deviceName: 'Removed device',
        sessions: [makeSession('removed-task', 'removed-device')],
      }],
    }));

    storageState.getItem.mockImplementationOnce(async (key: string) => {
      if (key === scopedKey) throw new Error('temporary storage read failure');
      return storageState.store.get(key) ?? null;
    });
    await expect(getCachedHomeListSnapshot(accountId, scopeKey)).resolves.toEqual([]);
    expect(storageState.store.get(scopedKey)).toBe(emptySnapshot);

    await expect(getCachedHomeListSnapshot(accountId, scopeKey)).resolves.toEqual([]);
  });
});
