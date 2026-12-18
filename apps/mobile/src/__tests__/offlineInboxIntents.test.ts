import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '@cindy/maker-shared/device-link-contract';

const { storage, asyncStorageMock } = vi.hoisted(() => {
  const storage = new Map<string, string>();
  const asyncStorageMock = {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      storage.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      storage.delete(key);
    }),
    getAllKeys: vi.fn(async () => [...storage.keys()]),
    multiRemove: vi.fn(async (keys: string[]) => {
      for (const k of keys) storage.delete(k);
    }),
  };
  return { storage, asyncStorageMock };
});
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: asyncStorageMock,
}));

import {
  __testing,
  clearAllMobileOfflineInboxIntents,
  clearMobileOfflineInboxIntentsForDevice,
  getMobileOfflineInboxIntent,
  getMobileOfflineInboxIntentsForDevice,
  hydrateMobileOfflineInboxIntents,
  queueMobileOfflineInboxComplete,
  queueMobileOfflineInboxSnooze,
  removeMobileOfflineInboxIntent,
  replayMobileOfflineInboxIntentsForDevice,
  subscribeMobileOfflineInboxIntents,
  upsertMobileOfflineInboxIntent,
} from '@/session/offlineInboxIntents';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';

function makeSession(overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id: 'sess-1',
    title: 'Mobile offline task',
    status: 'active',
    source: 'desktop',
    createdAt: '2026-11-26T09:00:00.000Z',
    updatedAt: '2026-11-26T10:00:00.000Z',
    lastActivityAt: '2026-11-26T10:00:00.000Z',
    userSendAt: '2026-11-26T09:55:00.000Z',
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    agentKind: 'codex',
    workspaceKind: 'project',
    workingDir: '/repo/app',
    deviceLinkDeviceId: 'dev-1',
    deviceLinkDeviceName: 'Studio',
    imAttached: false,
    ...overrides,
  } as RemoteSession;
}

describe('mobile offlineInboxIntents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storage.clear();
    __testing.reset();
    remoteSessionStore.clear();
  });

  it('persists per account, notifies subscribers on hydration, and clears on logout', async () => {
    const raw = makeSession();
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [raw]);

    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-1', raw);
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('archived');
    expect(remoteSessionStore.getSessions()[0]?.status).toBe('active');

    __testing.reset();
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('active');
    const onChange = vi.fn();
    const off = subscribeMobileOfflineInboxIntents(onChange);
    await hydrateMobileOfflineInboxIntents('user-a');
    off();
    expect(onChange).toHaveBeenCalled();
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-1')?.kind).toBe('complete');
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('archived');

    await hydrateMobileOfflineInboxIntents('user-b');
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('active');

    await clearAllMobileOfflineInboxIntents();
    expect([...storage.keys()]).toEqual([]);
  });

  it('does not restore a resolved completion from a late storage read', async () => {
    const raw = makeSession();
    const other = makeSession({ id: 'sess-other' });
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', raw.id, raw);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', other.id, other);
    const snapshot = [...storage.values()][0]!;
    __testing.reset();
    await hydrateMobileOfflineInboxIntents('user-a');
    let finish!: (value: string) => void;
    const delayed = new Promise<string>(resolve => { finish = resolve; });
    asyncStorageMock.getItem.mockReturnValueOnce(delayed);
    const hydration = hydrateMobileOfflineInboxIntents('user-a');
    await removeMobileOfflineInboxIntent('user-a', 'dev-1', raw.id);
    finish(snapshot);
    await hydration;
    expect(getMobileOfflineInboxIntentsForDevice('dev-1').map(item => item.sessionId)).toEqual([other.id]);
  });

  it.each(['current', 'stale', 'switched'] as const)(
    'protects new activity on reconnect with a %s home snapshot', async state => {
      const raw = makeSession({ inboxHandledAt: null });
      const fresh = { ...raw, lastActivityAt: '2026-11-26T10:15:00.000Z' };
      await queueMobileOfflineInboxComplete('user-a', 'dev-1', raw.id, raw);
      remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [fresh]);
      expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('archived');
      const notifyRejected = vi.fn();
      const requestReseed = vi.fn();
      let current = true;
      const deps = {
        userId: 'user-a',
        deviceId: 'dev-1',
        getIntents: getMobileOfflineInboxIntentsForDevice,
        getCurrentIntent: getMobileOfflineInboxIntent,
        removeIntent: async (...args: Parameters<typeof removeMobileOfflineInboxIntent>) => {
          await removeMobileOfflineInboxIntent(...args);
          if (state === 'switched') current = false;
        },
        isStillCurrent: () => current,
        getCachedFreshSession: () => state === 'current' ? fresh : raw,
        requestReseed,
        fetchFreshSession: vi.fn(async () => fresh),
        isRunning: () => false,
        checkActiveBoundAutomation: vi.fn(),
        checkActiveOwnedSharedTask: vi.fn(),
        preflightWorktree: vi.fn(),
        patchMeta: vi.fn(),
        applyPatchedSession: vi.fn(),
        markAutomationTaskRead: vi.fn(),
        notifyRejected,
        notifySnoozeFailed: vi.fn(),
      };
      await Promise.all([replayMobileOfflineInboxIntentsForDevice(deps), replayMobileOfflineInboxIntentsForDevice(deps)]);
      await replayMobileOfflineInboxIntentsForDevice(deps);
      expect(deps.fetchFreshSession).toHaveBeenCalledOnce();
      expect(deps.patchMeta).not.toHaveBeenCalled();
      expect(deps.markAutomationTaskRead).not.toHaveBeenCalled();
      expect(requestReseed).toHaveBeenCalledTimes(state === 'stale' ? 1 : 0);
      if (state === 'switched') {
        expect(notifyRejected).not.toHaveBeenCalled();
        return;
      }
      expect(notifyRejected).toHaveBeenCalledOnce();
      expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: raw.id }), 'new-activity');
      expect(remoteSessionStore.getHomeSessions()[0]).toMatchObject({
        status: 'active', lastActivityAt: fresh.lastActivityAt, inboxHandledAt: null,
      });
    },
  );

  it.each(['undo', 'replace'] as const)('does not restore an older offline inbox action during %s', async (kind) => {
    const raw = makeSession();
    const other = makeSession({ id: 'sess-other' });
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [raw, other]);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', raw.id, raw);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', other.id, other);
    expect(remoteSessionStore.getHomeSessions().find(({ id }) => id === raw.id)?.status).toBe('archived');

    const previous = getMobileOfflineInboxIntent('dev-1', raw.id)!;
    let releaseRead!: () => void;
    asyncStorageMock.getItem.mockImplementationOnce((key) => {
      const snapshot = storage.get(key) ?? null;
      return new Promise((resolve) => { releaseRead = () => resolve(snapshot); });
    });
    const hydrating = hydrateMobileOfflineInboxIntents('user-a');
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    const save = kind === 'undo'
      ? removeMobileOfflineInboxIntent('user-a', 'dev-1', raw.id)
      : upsertMobileOfflineInboxIntent('user-a', {
        ...previous, kind: 'snooze', snoozedUntil: '9999-12-31T23:59:59.999Z',
      });
    expect(getMobileOfflineInboxIntent('dev-1', raw.id)?.kind).toBe(kind === 'undo' ? undefined : 'snooze');
    await save;
    releaseRead();
    await hydrating;

    expect(getMobileOfflineInboxIntent('dev-1', raw.id)?.kind).toBe(kind === 'undo' ? undefined : 'snooze');
    expect(remoteSessionStore.getHomeSessions().find(({ id }) => id === raw.id)?.status).toBe('active');
    expect(getMobileOfflineInboxIntent('dev-1', other.id)?.kind).toBe('complete');
    expect(remoteSessionStore.getHomeSessions().find(({ id }) => id === other.id)?.status).toBe('archived');
  });

  it.each(['undo', 'replace'] as const)('restores the saved row after a failed %s before cold hydration delivers it', async (kind) => {
    const raw = makeSession();
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [raw]);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', raw.id, raw);
    const previous = getMobileOfflineInboxIntent('dev-1', raw.id)!;
    const saved = [...storage.values()];
    __testing.reset();

    let releaseRead!: () => void;
    asyncStorageMock.getItem.mockImplementationOnce((key) => {
      const snapshot = storage.get(key) ?? null;
      return new Promise((resolve) => { releaseRead = () => resolve(snapshot); });
    });
    const hydrating = hydrateMobileOfflineInboxIntents('user-a');
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));

    const failure = new Error('fixture persistence error');
    const action = () => {
      if (kind === 'undo') {
        asyncStorageMock.removeItem.mockRejectedValueOnce(failure);
        return removeMobileOfflineInboxIntent('user-a', 'dev-1', raw.id);
      }
      asyncStorageMock.setItem.mockRejectedValueOnce(failure);
      return upsertMobileOfflineInboxIntent('user-a', {
        ...previous, kind: 'snooze', snoozedUntil: '9999-12-31T23:59:59.999Z',
      });
    };
    await expect(action()).rejects.toBe(failure);
    expect(getMobileOfflineInboxIntent('dev-1', raw.id)).toBeUndefined();
    expect([...storage.values()]).toEqual(saved);
    releaseRead();
    await hydrating;

    expect(getMobileOfflineInboxIntent('dev-1', raw.id)).toEqual(previous);
    expect(getMobileOfflineInboxIntentsForDevice('dev-1')).toEqual([previous]);
    expect(remoteSessionStore.getHomeSessions().find(({ id }) => id === raw.id)?.status).toBe('archived');
  });

  it('does not restore a saved row after a later same-key undo succeeds', async () => {
    const raw = makeSession();
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', raw.id, raw);
    const previous = getMobileOfflineInboxIntent('dev-1', raw.id)!;
    __testing.reset();
    let releaseRead!: () => void;
    asyncStorageMock.getItem.mockImplementationOnce((key) => {
      const snapshot = storage.get(key) ?? null;
      return new Promise((resolve) => { releaseRead = () => resolve(snapshot); });
    });
    const hydrating = hydrateMobileOfflineInboxIntents('user-a');
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    asyncStorageMock.setItem.mockRejectedValueOnce(new Error('fixture changes not saved'));
    const replace = upsertMobileOfflineInboxIntent('user-a', {
      ...previous, kind: 'snooze', snoozedUntil: '9999-12-31T23:59:59.999Z',
    });
    const failed = expect(replace).rejects.toThrow('fixture changes not saved');
    await Promise.resolve();
    await removeMobileOfflineInboxIntent('user-a', 'dev-1', raw.id);
    await failed;
    releaseRead();
    await hydrating;
    expect(getMobileOfflineInboxIntent('dev-1', raw.id)).toBeUndefined();
    expect([...storage.values()]).toEqual([]);
  });

  it.each(['undo', 'replace'] as const)('keeps an in-flight %s visible and restores A when persistence then fails', async (kind) => {
    const raw = makeSession();
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', raw.id, raw);
    const previous = getMobileOfflineInboxIntent('dev-1', raw.id)!;
    __testing.reset();
    let releaseRead!: () => void;
    let rejectWrite!: (error: Error) => void;
    asyncStorageMock.getItem.mockImplementationOnce((key) => {
      const snapshot = storage.get(key) ?? null;
      return new Promise((resolve) => { releaseRead = () => resolve(snapshot); });
    });
    const hydrating = hydrateMobileOfflineInboxIntents('user-a');
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    const pending = () => new Promise<void>((_resolve, reject) => { rejectWrite = reject; });
    if (kind === 'undo') asyncStorageMock.removeItem.mockImplementationOnce(pending);
    else asyncStorageMock.setItem.mockImplementationOnce(pending);
    const action = kind === 'undo'
      ? removeMobileOfflineInboxIntent('user-a', 'dev-1', raw.id)
      : upsertMobileOfflineInboxIntent('user-a', {
        ...previous, kind: 'snooze', snoozedUntil: '9999-12-31T23:59:59.999Z',
      });
    const failed = expect(action).rejects.toThrow('fixture disk error');
    await vi.waitFor(() => expect(rejectWrite).toBeTypeOf('function'));
    releaseRead();
    await hydrating;
    expect(getMobileOfflineInboxIntent('dev-1', raw.id)?.kind).toBe(kind === 'undo' ? undefined : 'snooze');
    rejectWrite(new Error('fixture disk error'));
    await failed;
    expect(getMobileOfflineInboxIntent('dev-1', raw.id)).toEqual(previous);
  });

  it('skips a failed optimistic predecessor when both same-key offline writes reject', async () => {
    const raw = makeSession();
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', raw.id, raw);
    const previous = getMobileOfflineInboxIntent('dev-1', raw.id)!;
    __testing.reset();
    let releaseRead!: () => void;
    let rejectWrite!: (error: Error) => void;
    asyncStorageMock.getItem.mockImplementationOnce((key) => {
      const snapshot = storage.get(key) ?? null;
      return new Promise((resolve) => { releaseRead = () => resolve(snapshot); });
    });
    const hydrating = hydrateMobileOfflineInboxIntents('user-a');
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    asyncStorageMock.setItem.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => { rejectWrite = reject; }),
    );
    const replace = upsertMobileOfflineInboxIntent('user-a', {
      ...previous, kind: 'snooze', snoozedUntil: '9999-12-31T23:59:59.999Z',
    });
    const firstFailed = expect(replace).rejects.toThrow('replace failed');
    await vi.waitFor(() => expect(rejectWrite).toBeTypeOf('function'));
    asyncStorageMock.removeItem.mockRejectedValueOnce(new Error('undo failed'));
    const undo = removeMobileOfflineInboxIntent('user-a', 'dev-1', raw.id);
    const secondFailed = expect(undo).rejects.toThrow('undo failed');
    rejectWrite(new Error('replace failed'));
    await Promise.all([firstFailed, secondFailed]);
    releaseRead();
    await hydrating;
    expect(getMobileOfflineInboxIntent('dev-1', raw.id)).toEqual(previous);
  });

  it('keeps a successful undo after the next write fails while the same stale hydrate is pending', async () => {
    const raw = makeSession();
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', raw.id, raw);
    const previous = getMobileOfflineInboxIntent('dev-1', raw.id)!;
    __testing.reset();
    let releaseRead!: () => void;
    asyncStorageMock.getItem.mockImplementationOnce((key) => {
      const snapshot = storage.get(key) ?? null;
      return new Promise((resolve) => { releaseRead = () => resolve(snapshot); });
    });
    const hydrating = hydrateMobileOfflineInboxIntents('user-a');
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    await removeMobileOfflineInboxIntent('user-a', 'dev-1', raw.id);
    asyncStorageMock.setItem.mockRejectedValueOnce(new Error('replace failed'));
    await expect(upsertMobileOfflineInboxIntent('user-a', {
      ...previous, kind: 'snooze', snoozedUntil: '9999-12-31T23:59:59.999Z',
    })).rejects.toThrow('replace failed');
    releaseRead();
    await hydrating;
    expect(getMobileOfflineInboxIntent('dev-1', raw.id)).toBeUndefined();
    expect([...storage.values()]).toEqual([]);
  });

  it('waits for an already queued undo before reloading the persisted inbox', async () => {
    const raw = makeSession();
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', raw.id, raw);
    let releaseRemove!: () => void;
    asyncStorageMock.removeItem.mockImplementationOnce((key) => new Promise((resolve) => {
      releaseRemove = () => { storage.delete(key); resolve(); };
    }));
    const undo = removeMobileOfflineInboxIntent('user-a', 'dev-1', raw.id);
    await vi.waitFor(() => expect(releaseRemove).toBeTypeOf('function'));

    const hydrating = hydrateMobileOfflineInboxIntents('user-a');
    await Promise.resolve();
    const readBeforeUndo = asyncStorageMock.getItem.mock.calls.length;
    releaseRemove();
    await Promise.all([undo, hydrating]);

    expect(readBeforeUndo).toBe(0);
    expect(asyncStorageMock.getItem).toHaveBeenCalledOnce();
    expect(getMobileOfflineInboxIntent('dev-1', raw.id)).toBeUndefined();
  });

  it('does not resurrect a cleared device row from a storage read already in flight', async () => {
    const row = makeSession();
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', row.id, row);
    let releaseRead!: () => void;
    asyncStorageMock.getItem.mockImplementationOnce((key) => {
      const snapshot = storage.get(key) ?? null;
      return new Promise((resolve) => { releaseRead = () => resolve(snapshot); });
    });
    const hydration = hydrateMobileOfflineInboxIntents('user-a');
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    await clearMobileOfflineInboxIntentsForDevice('user-a', 'dev-1');
    releaseRead();
    await hydration;
    expect(getMobileOfflineInboxIntent('dev-1', row.id)).toBeUndefined();
  });

  it('rolls back optimistic UI state and rejects when AsyncStorage write or undo fails', async () => {
    const raw = makeSession();
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [raw]);

    asyncStorageMock.setItem.mockRejectedValueOnce(new Error('disk full'));
    await expect(queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-1', raw)).rejects.toThrow('disk full');
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('active');

    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-1', raw);
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('archived');

    asyncStorageMock.removeItem.mockRejectedValueOnce(new Error('io error'));
    await expect(removeMobileOfflineInboxIntent('user-a', 'dev-1', 'sess-1')).rejects.toThrow('io error');
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-1')?.kind).toBe('complete');
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('archived');
  });

  it.each([
    { error: null, queued: false },
    { error: 'TIMEOUT', queued: true },
    { error: 'PRECONDITION_FAILED', queued: false },
    { error: '[IPC_ERROR] [PRECONDITION_FAILED] Inbox activity changed before completion', queued: false, changed: true },
  ])('replays snooze and enforces fail-closed host checks on reconnect complete ($error)', async ({ error, queued, changed = false }) => {
    const raw1 = makeSession({ id: 'sess-1' });
    const raw2 = makeSession({ id: 'sess-2', title: 'Dirty task' });
    const raw3 = makeSession({ id: 'sess-3', title: 'Shared task' });
    const raw4 = makeSession({ id: 'sess-4', title: 'Unknown preflight task' });
    const raw5 = makeSession({ id: 'sess-5', title: 'Automation task' });
    const raw6 = makeSession({ id: 'sess-6', title: 'Automation task, current host', inboxHandledAt: null });
    const raws = [raw1, raw2, raw3, raw4, raw5, raw6];
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', raws);

    const until = '2026-11-27T09:00:00.000Z';
    await queueMobileOfflineInboxSnooze('user-a', 'dev-1', 'sess-1', raw1, until);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-2', raw2);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-3', raw3);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-4', raw4);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-5', raw5);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-6', raw6);

    const handledAt = '2026-11-26T11:00:00.000Z';
    const patchMeta = vi.fn(async (_dev: string, id: string, patch: Record<string, unknown>) => {
      if (id === raw6.id && error) throw new Error(error);
      return makeSession({ id, ...(id === raw6.id ? { inboxHandledAt: handledAt } : patch as Partial<RemoteSession>) });
    });
    const requestReseed = vi.fn();
    const markAutomationTaskRead = vi.fn(async () => undefined);
    const notifyRejected = vi.fn();

    await replayMobileOfflineInboxIntentsForDevice({
      userId: 'user-a',
      deviceId: 'dev-1',
      getIntents: getMobileOfflineInboxIntentsForDevice,
      getCurrentIntent: getMobileOfflineInboxIntent,
      removeIntent: removeMobileOfflineInboxIntent,
      isStillCurrent: () => true,
      getCachedFreshSession: (_dev, id) => raws.find((s) => s.id === id),
      fetchFreshSession: async (_dev, id) => raws.find((s) => s.id === id) ?? null,
      isRunning: () => false,
      checkActiveBoundAutomation: async (_dev, session) => (session.id === 'sess-5' || session.id === 'sess-6' ? 'active' : 'none'),
      checkActiveOwnedSharedTask: async (_dev, id) => (id === 'sess-3' ? 'active' : 'inactive'),
      preflightWorktree: async (_dev, id) => (id === 'sess-2' ? 'dirty' : 'unknown'),
      patchMeta,
      applyPatchedSession: (dev, id, patch) => remoteSessionStore.applySessionPatch(dev, id, patch),
      markAutomationTaskRead,
      requestReseed,
      notifyRejected,
      notifySnoozeFailed: vi.fn(),
      nowMs: () => Date.parse('2026-11-26T11:00:00.000Z'),
    });

    expect(patchMeta).toHaveBeenCalledTimes(2);
    expect(patchMeta).toHaveBeenCalledWith('dev-1', 'sess-1', { snoozedUntil: until });
    expect(markAutomationTaskRead).toHaveBeenCalledWith('dev-1', raw5);
    expect(markAutomationTaskRead.mock.calls).toEqual(error ? [['dev-1', raw5]] : [['dev-1', raw5], ['dev-1', raw6]]);
    expect(requestReseed).toHaveBeenCalledTimes(changed ? 1 : 0);
    expect(patchMeta).toHaveBeenCalledWith('dev-1', 'sess-6', { inboxHandled: raw6.lastActivityAt });
    const home = remoteSessionStore.getHomeSessions();
    if (!queued) {
      expect(home.find((s) => s.id === 'sess-6')).toMatchObject({ status: 'active', inboxHandledAt: error ? null : handledAt });
    }
    expect(home.find((s) => s.id === 'sess-5')?.inboxHandledAt).toBeUndefined();
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-2' }), 'dirty-worktree');
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-3' }), 'attached');
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-4' }), 'preflight-unknown');
    expect(getMobileOfflineInboxIntentsForDevice('dev-1').map(intent => intent.sessionId)).toEqual(queued ? [raw6.id] : []);
    if (error && !queued) expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: raw6.id }), changed ? 'new-activity' : 'complete-failed');
    else expect(notifyRejected).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: raw6.id }), expect.anything());
  });

  it('reports running rejection when patchMeta fails with busy-archive precondition', async () => {
    const raw = makeSession({ id: 'sess-busy', title: 'Busy background task' });
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [raw]);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-busy', raw);

    const notifyRejected = vi.fn();
    await replayMobileOfflineInboxIntentsForDevice({
      userId: 'user-a',
      deviceId: 'dev-1',
      getIntents: getMobileOfflineInboxIntentsForDevice,
      getCurrentIntent: getMobileOfflineInboxIntent,
      removeIntent: removeMobileOfflineInboxIntent,
      isStillCurrent: () => true,
      getCachedFreshSession: () => raw,
      fetchFreshSession: async () => raw,
      isRunning: () => false,
      checkActiveBoundAutomation: async () => 'none',
      checkActiveOwnedSharedTask: async () => 'inactive',
      preflightWorktree: async () => 'clean',
      patchMeta: async () => {
        throw new Error(`[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`);
      },
      applyPatchedSession: (dev, id, patch) => remoteSessionStore.applySessionPatch(dev, id, patch),
      markAutomationTaskRead: vi.fn(async () => undefined),
      notifyRejected,
      notifySnoozeFailed: vi.fn(),
      nowMs: () => Date.parse('2026-11-26T11:00:00.000Z'),
    });

    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-busy' }), 'running');
    expect(getMobileOfflineInboxIntentsForDevice('dev-1')).toEqual([]);
  });

  it('persists and replays captured completionToken on offline complete without adopting a newer desktop manual unread token', async () => {
    const pinned = makeSession({
      id: 'sess-pinned',
      title: 'Pinned task',
      pinnedAt: '2026-11-26T08:00:00.000Z',
    });
    const legacy = makeSession({
      id: 'sess-legacy',
      title: 'Legacy offline complete',
      pinnedAt: '2026-11-26T08:00:00.000Z',
    });
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [pinned, legacy]);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-pinned', pinned, {
      expectedCompletionToken: 'turn-before-offline',
    });
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-legacy', legacy);

    await hydrateMobileOfflineInboxIntents('user-a');
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-pinned')?.expectedCompletionToken).toBe(
      'turn-before-offline',
    );
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-legacy')?.expectedCompletionToken).toBeUndefined();

    remoteSessionStore.applySessionActivity('dev-1', {
      sessionId: 'sess-pinned',
      phase: 'completed',
      attention: true,
      compactDetail: '',
      completionToken: 'manual:desktop-new-1',
      completionNotification: 'silent',
    });
    remoteSessionStore.applySessionActivity('dev-1', {
      sessionId: 'sess-legacy',
      phase: 'completed',
      attention: true,
      compactDetail: '',
      completionToken: 'manual:desktop-new-2',
      completionNotification: 'silent',
    });

    const received: Array<{ id: string; token?: string }> = [];
    await replayMobileOfflineInboxIntentsForDevice({
      userId: 'user-a',
      deviceId: 'dev-1',
      getIntents: getMobileOfflineInboxIntentsForDevice,
      getCurrentIntent: getMobileOfflineInboxIntent,
      removeIntent: removeMobileOfflineInboxIntent,
      isStillCurrent: () => true,
      getCachedFreshSession: (_dev, id) => (id === 'sess-pinned' ? pinned : legacy),
      fetchFreshSession: async (_dev, id) => (id === 'sess-pinned' ? pinned : legacy),
      isRunning: () => false,
      checkActiveBoundAutomation: async () => 'active',
      checkActiveOwnedSharedTask: async () => 'inactive',
      preflightWorktree: async () => 'clean',
      patchMeta: async (_dev, id) => (id === 'sess-pinned' ? pinned : legacy),
      applyPatchedSession: () => undefined,
      markAutomationTaskRead: async (_dev, session, token) => {
        received.push({ id: session.id, token });
      },
      notifyRejected: vi.fn(),
      notifySnoozeFailed: vi.fn(),
      nowMs: () => Date.parse('2026-11-26T11:00:00.000Z'),
    });

    expect(received).toEqual(
      expect.arrayContaining([
        { id: 'sess-pinned', token: 'turn-before-offline' },
        { id: 'sess-legacy', token: undefined },
      ]),
    );
  });
});
