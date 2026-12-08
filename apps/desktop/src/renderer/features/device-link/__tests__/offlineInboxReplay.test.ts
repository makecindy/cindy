import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '@cindy/maker-shared/device-link-contract';
import type { OfflineInboxIntent } from '@cindy/maker-shared/offline-inbox-intent';
import { toast } from '@/lib/toast';
import type { Session } from '@/lib/ccAgent.types';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  getOfflineInboxIntent,
  getOfflineInboxIntentsForDevice,
  queueOfflineInboxComplete,
  queueOfflineInboxSnooze,
  queueOfflineSessionArchive,
  removeOfflineInboxIntent,
  resetOfflineInboxIntents,
} from '../offlineInboxIntentsStore';
import {
  replayOfflineInboxIntentsForDevice,
  type OfflineInboxReplayDeps,
} from '../offlineInboxReplay';
import { remoteProjectsStore } from '../remoteProjectsStore';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    title: 'Offline task',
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
    workingDir: '/repo/project',
    imAttached: false,
    ...overrides,
  } as Session;
}

function makeDeps(overrides: Partial<OfflineInboxReplayDeps> = {}): OfflineInboxReplayDeps {
  return {
    getIntents: getOfflineInboxIntentsForDevice,
    getCurrentIntent: getOfflineInboxIntent,
    removeIntent: removeOfflineInboxIntent,
    isDeviceConnected: () => true,
    getCachedFreshSession: (deviceId, sessionId) =>
      remoteProjectsStore.getDeviceSessions(deviceId).find((s) => s.id === sessionId),
    fetchFreshSession: async (deviceId, sessionId) => {
      const found = remoteProjectsStore.getDeviceSessions(deviceId).find((s) => s.id === sessionId);
      return found ? { ...found, imAttached: found.imAttached ?? false } : null;
    },
    isRunning: () => false,
    checkActiveBoundAutomation: async () => 'none',
    checkActiveOwnedSharedTask: async () => 'inactive',
    preflightWorktree: async () => 'clean',
    patchMeta: async (_deviceId, _sessionId, patch) => makeSession(patch as Partial<Session>),
    applyPatchedSession: (deviceId, sessionId, patch) =>
      remoteProjectsStore.applyPatch(deviceId, sessionId, patch),
    markAutomationTaskRead: async () => true,
    notifyRejected: vi.fn(),
    notifySnoozeFailed: vi.fn(),
    nowMs: () => Date.parse('2026-11-26T11:00:00.000Z'),
    ...overrides,
  };
}

describe('offlineInboxIntents projection & replay', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    setDataOwnerGeneration('owner-1', 1);
    resetOfflineInboxIntents();
    remoteProjectsStore.clear();
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it('projects offline complete & snooze onto visible sessions without mutating raw shard', async () => {
    const hostSession = makeSession();
    remoteProjectsStore.hydrateFromCache([
      { deviceId: 'dev-1', deviceName: 'Office Mac', sessions: [hostSession] },
    ]);
    remoteProjectsStore.markDeviceDisconnected('dev-1');

    const until = '2026-11-27T09:00:00.000Z';
    await queueOfflineInboxSnooze('dev-1', 'sess-1', hostSession, until);
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.snoozedUntil).toBe(until);
    expect(remoteProjectsStore.getDeviceSessions('dev-1')[0]?.snoozedUntil).toBeNull();

    await queueOfflineInboxComplete('dev-1', 'sess-1', hostSession);
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.status).toBe('archived');
    expect(remoteProjectsStore.getDeviceSessions('dev-1')[0]?.status).toBe('active');

    await removeOfflineInboxIntent('dev-1', 'sess-1');
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.status).toBe('active');
  });

  it('rolls back optimistic UI state and rejects when persistence fails on save or undo', async () => {
    const hostSession = makeSession();
    remoteProjectsStore.hydrateFromCache([
      { deviceId: 'dev-1', deviceName: 'Office Mac', sessions: [hostSession] },
    ]);
    remoteProjectsStore.markDeviceDisconnected('dev-1');

    const upsert = vi.fn<() => Promise<OfflineInboxIntent[]>>();
    const remove = vi.fn<() => Promise<OfflineInboxIntent[]>>();
    (globalThis as { window?: unknown }).window = {
      electronAPI: { deviceLink: { offlineInboxIntents: { upsert, remove } } },
    };

    upsert.mockRejectedValueOnce(new Error('ENOSPC'));
    await expect(queueOfflineInboxComplete('dev-1', 'sess-1', hostSession)).rejects.toThrow('ENOSPC');
    expect(getOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.status).toBe('active');

    upsert.mockImplementationOnce(async () => [getOfflineInboxIntent('dev-1', 'sess-1')!]);
    await queueOfflineInboxComplete('dev-1', 'sess-1', hostSession);
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.status).toBe('archived');

    remove.mockRejectedValueOnce(new Error('EIO'));
    await expect(removeOfflineInboxIntent('dev-1', 'sess-1')).rejects.toThrow('EIO');
    expect(getOfflineInboxIntent('dev-1', 'sess-1')?.kind).toBe('complete');
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.status).toBe('archived');
  });

  it('replays clean offline complete as archive on reconnect', async () => {
    const hostSession = makeSession({ imAttached: false });
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [hostSession], 'active');
    await queueOfflineInboxComplete('dev-1', 'sess-1', hostSession);

    const patchMeta = vi.fn(async () => makeSession({ status: 'archived' }));
    const deps = makeDeps({ patchMeta });
    await replayOfflineInboxIntentsForDevice('dev-1', deps);

    expect(patchMeta).toHaveBeenCalledWith('dev-1', 'sess-1', { status: 'archived', pinnedAt: null });
    expect(getOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
    expect(deps.notifyRejected).not.toHaveBeenCalled();
  });

  it('fails closed when host session is IM-attached, shared, dirty, or precondition checks are unknown', async () => {
    const hostSession = makeSession();
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [hostSession], 'active');

    await queueOfflineInboxComplete('dev-1', 'sess-1', hostSession);
    const patchMeta = vi.fn();
    const notifyRejected = vi.fn();
    await replayOfflineInboxIntentsForDevice(
      'dev-1',
      makeDeps({
        fetchFreshSession: async () => makeSession({ imAttached: true }),
        patchMeta,
        notifyRejected,
      }),
    );
    expect(patchMeta).not.toHaveBeenCalled();
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1' }), 'attached');

    notifyRejected.mockClear();
    await queueOfflineInboxComplete('dev-1', 'sess-1', hostSession);
    await replayOfflineInboxIntentsForDevice(
      'dev-1',
      makeDeps({
        fetchFreshSession: async () => makeSession({ imAttached: undefined }),
        patchMeta,
        notifyRejected,
      }),
    );
    expect(patchMeta).not.toHaveBeenCalled();
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1' }), 'preflight-unknown');

    notifyRejected.mockClear();
    await queueOfflineInboxComplete('dev-1', 'sess-1', makeSession({ inboxHandledAt: null }));
    const markAutomationTaskRead = vi.fn(async () => true);
    const handledPatch = vi.fn(async () => makeSession({ inboxHandledAt: '2026-11-26T11:00:00.000Z' }));
    await replayOfflineInboxIntentsForDevice(
      'dev-1',
      makeDeps({
        fetchFreshSession: async () => makeSession({ inboxHandledAt: null, imAttached: false }),
        checkActiveBoundAutomation: async () => 'unknown',
        patchMeta: handledPatch,
        markAutomationTaskRead,
        notifyRejected,
      }),
    );
    expect(markAutomationTaskRead).toHaveBeenCalledWith('dev-1', 'sess-1');
    expect(handledPatch).toHaveBeenCalledWith('dev-1', 'sess-1', { inboxHandled: hostSession.lastActivityAt });
    expect(notifyRejected).not.toHaveBeenCalled();

    notifyRejected.mockClear();
    await queueOfflineInboxComplete('dev-1', 'sess-1', hostSession);
    await replayOfflineInboxIntentsForDevice(
      'dev-1',
      makeDeps({
        checkActiveOwnedSharedTask: async () => 'active',
        patchMeta,
        notifyRejected,
      }),
    );
    expect(patchMeta).not.toHaveBeenCalled();
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1' }), 'attached');

    notifyRejected.mockClear();
    await queueOfflineInboxComplete('dev-1', 'sess-1', hostSession);
    await replayOfflineInboxIntentsForDevice(
      'dev-1',
      makeDeps({ preflightWorktree: async () => 'dirty', patchMeta, notifyRejected }),
    );
    expect(patchMeta).not.toHaveBeenCalled();
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.status).toBe('active');
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1' }), 'dirty-worktree');
  });

  it('bounces offline complete back when task had new activity while offline', async () => {
    const cachedSession = makeSession({ lastActivityAt: '2026-11-26T10:00:00.000Z' });
    await queueOfflineInboxComplete('dev-1', 'sess-1', cachedSession);

    const fresherHostSession = makeSession({ lastActivityAt: '2026-11-26T10:30:00.000Z', imAttached: false });
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [fresherHostSession], 'active');

    const patchMeta = vi.fn();
    const notifyRejected = vi.fn();
    await replayOfflineInboxIntentsForDevice('dev-1', makeDeps({ patchMeta, notifyRejected }));

    expect(patchMeta).not.toHaveBeenCalled();
    expect(getOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1' }), 'new-activity');
  });

  it.each([
    { name: 'records Done on a host that keeps the handled time', host: { inboxHandledAt: null }, records: true },
    { name: 'only marks read on a host without the field', host: {}, records: false },
  ])('keeps a task bound to an active automation open on replay: $name', async ({ host, records }) => {
    const hostSession = makeSession({ imAttached: false, ...host });
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [hostSession], 'active');
    await queueOfflineInboxComplete('dev-1', 'sess-1', hostSession);

    const handledAt = '2026-11-26T11:00:00.000Z';
    const patchMeta = vi.fn(async () => makeSession({ inboxHandledAt: handledAt }));
    const markAutomationTaskRead = vi.fn(async () => true);
    await replayOfflineInboxIntentsForDevice(
      'dev-1',
      makeDeps({ checkActiveBoundAutomation: async () => 'active', patchMeta, markAutomationTaskRead }),
    );

    expect(markAutomationTaskRead).toHaveBeenCalledWith('dev-1', 'sess-1');
    if (records) {
      expect(patchMeta).toHaveBeenCalledWith('dev-1', 'sess-1', { inboxHandled: hostSession.lastActivityAt });
      expect(remoteProjectsStore.getDeviceSessions('dev-1')[0]?.inboxHandledAt).toBe(handledAt);
    } else {
      expect(patchMeta).not.toHaveBeenCalled();
    }
    expect(remoteProjectsStore.getDeviceSessions('dev-1')[0]?.status).toBe('active');
    expect(getOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
  });

  it.each([
    { error: '[DEVICE_LINK_TIMEOUT] invoke timed out', queued: true },
    { error: 'PRECONDITION_FAILED', queued: false },
  ])('handles a failed offline Done receipt: $error', async ({ error, queued }) => {
    const hostSession = makeSession({ pinnedAt: '2026-11-26T09:00:00.000Z', inboxHandledAt: null });
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [hostSession], 'active');
    await queueOfflineInboxComplete('dev-1', hostSession.id, hostSession);

    const patchMeta = vi.fn(async () => { throw new Error(error); });
    const notifyRejected = vi.fn();
    await replayOfflineInboxIntentsForDevice('dev-1', makeDeps({ patchMeta, notifyRejected }));

    expect(patchMeta).toHaveBeenCalledWith('dev-1', hostSession.id, { inboxHandled: hostSession.lastActivityAt });
    expect(Boolean(getOfflineInboxIntent('dev-1', hostSession.id))).toBe(queued);
    if (queued) expect(notifyRejected).not.toHaveBeenCalled();
    else expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: hostSession.id }), 'complete-failed');
    expect(remoteProjectsStore.getDeviceSessions('dev-1')[0]?.inboxHandledAt).toBeNull();
  });

  it.each([
    {
      name: 'archives a pinned task and unpins it',
      host: { pinnedAt: '2026-11-26T08:00:00.000Z' },
      automation: 'none' as const,
      patched: true,
      rejected: null,
    },
    {
      name: 'bounces back when an active automation is bound',
      host: {},
      automation: 'active' as const,
      patched: false,
      rejected: 'automation',
    },
  ])('replays explicit offline archive: $name', async ({ host, automation, patched, rejected }) => {
    const hostSession = makeSession({ imAttached: false, ...host });
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [hostSession], 'active');
    await queueOfflineSessionArchive('dev-1', 'sess-1', hostSession);
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.status).toBe('archived');

    const patchMeta = vi.fn(async () => makeSession({ status: 'archived' }));
    const markAutomationTaskRead = vi.fn(async () => true);
    const notifyRejected = vi.fn();
    await replayOfflineInboxIntentsForDevice(
      'dev-1',
      makeDeps({
        checkActiveBoundAutomation: async () => automation,
        patchMeta,
        markAutomationTaskRead,
        notifyRejected,
      }),
    );

    expect(markAutomationTaskRead).not.toHaveBeenCalled();
    expect(getOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
    if (patched) {
      expect(patchMeta).toHaveBeenCalledWith('dev-1', 'sess-1', { status: 'archived', pinnedAt: null });
    } else {
      expect(patchMeta).not.toHaveBeenCalled();
    }
    if (rejected) {
      expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ kind: 'archive' }), rejected);
    } else {
      expect(notifyRejected).not.toHaveBeenCalled();
    }
  });

  it.each(['bound', 'unavailable'] as const)(
    'returns a lead to Active when cross-device worker bindings are %s',
    async (workerBindings) => {
      const hostSession = makeSession({ orcaRole: 'lead' });
      remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [hostSession], 'active');
      await queueOfflineSessionArchive('dev-1', 'sess-1', hostSession);
      const invoke = vi.fn(async (deviceId: string, channel: string) => {
        switch (channel) {
          case 'local-db:sessions:get':
            return hostSession;
          case 'local-db:orca-workflows:list-workers-by-lead':
            return [{
              id: 'worker-1',
              sessionId: 'proxy-1',
              executionDevice: { deviceId: 'dev-2', remoteSessionId: 'remote-worker' },
            }];
          case 'maker:schedule:list':
            if (deviceId !== 'dev-2') return [];
            if (workerBindings === 'unavailable') throw new Error('lookup failed');
            return [{ status: 'active', targetSessionId: 'remote-worker' }];
          case 'worktree:removal-preview':
            return { hasWorktree: false };
          case 'local-db:sessions:patch-meta':
            return { ...hostSession, status: 'archived' };
          default:
            return null;
        }
      });
      (globalThis as { window?: unknown }).window = { electronAPI: { deviceLink: { invoke } } };
      const warning = vi.spyOn(toast, 'warning').mockImplementation(() => '');
      try {
        await replayOfflineInboxIntentsForDevice('dev-1');
        expect(getOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
        expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.status).toBe('active');
        expect(invoke).not.toHaveBeenCalledWith('dev-1', 'local-db:sessions:patch-meta', expect.anything());
        expect(warning).toHaveBeenCalledOnce();
      } finally {
        warning.mockRestore();
      }
    },
  );

  it.each(['bound', 'unavailable'] as const)(
    'protects offline Done on an Orca lead when cross-device worker bindings are %s',
    async (workerBindings) => {
      const hostSession = makeSession({ orcaRole: 'lead', inboxHandledAt: null });
      remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [hostSession], 'active');
      await queueOfflineInboxComplete('dev-1', 'sess-1', hostSession);
      const invoke = vi.fn(async (deviceId: string, channel: string) => {
        switch (channel) {
          case 'local-db:sessions:get':
            return hostSession;
          case 'local-db:orca-workflows:list-workers-by-lead':
            return [{
              id: 'worker-1',
              sessionId: 'proxy-1',
              executionDevice: { deviceId: 'dev-2', remoteSessionId: 'remote-worker' },
            }];
          case 'maker:schedule:list':
            if (deviceId !== 'dev-2') return [];
            if (workerBindings === 'unavailable') throw new Error('lookup failed');
            return [{ status: 'active', targetSessionId: 'remote-worker' }];
          case 'maker:schedule:list-sidebar-index-runs':
            return { runs: [] };
          case 'local-db:sessions:patch-meta':
            return { ...hostSession, inboxHandledAt: '2026-11-26T11:00:00.000Z' };
          default:
            return null;
        }
      });
      (globalThis as { window?: unknown }).window = { electronAPI: { deviceLink: { invoke } } };
      const warning = vi.spyOn(toast, 'warning').mockImplementation(() => '');
      try {
        await replayOfflineInboxIntentsForDevice('dev-1');
        expect(getOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
        expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.status).toBe('active');
        expect(invoke).not.toHaveBeenCalledWith(
          'dev-1',
          'local-db:sessions:patch-meta',
          ['sess-1', expect.objectContaining({ status: 'archived' })],
        );
        expect(invoke).toHaveBeenCalledWith(
          'dev-1',
          'local-db:sessions:patch-meta',
          ['sess-1', { inboxHandled: hostSession.lastActivityAt }],
        );
        expect(warning).not.toHaveBeenCalled();
      } finally {
        warning.mockRestore();
      }
    },
  );

  it('keeps intent queued when replay hits transient errors', async () => {
    const hostSession = makeSession({ imAttached: false });
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [hostSession], 'active');
    const until = '2026-11-27T09:00:00.000Z';
    await queueOfflineInboxSnooze('dev-1', 'sess-1', hostSession, until);

    const notifySnoozeFailed = vi.fn();
    await replayOfflineInboxIntentsForDevice(
      'dev-1',
      makeDeps({
        patchMeta: async () => {
          throw new Error('[DEVICE_OFFLINE] peer disconnected');
        },
        notifySnoozeFailed,
      }),
    );

    const stillQueued: OfflineInboxIntent | undefined = getOfflineInboxIntent('dev-1', 'sess-1');
    expect(stillQueued?.kind).toBe('snooze');
    expect(stillQueued?.snoozedUntil).toBe(until);
    expect(notifySnoozeFailed).not.toHaveBeenCalled();
  });

  it('reports running rejection when patchMeta refuses archive due to busy background work', async () => {
    const hostSession = makeSession({ imAttached: false });
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [hostSession], 'active');
    await queueOfflineInboxComplete('dev-1', 'sess-1', hostSession);

    const notifyRejected = vi.fn();
    await replayOfflineInboxIntentsForDevice(
      'dev-1',
      makeDeps({
        patchMeta: async () => {
          throw new Error(`[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`);
        },
        notifyRejected,
      }),
    );

    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1' }), 'running');
    expect(getOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
  });

  it('syncs a no-op offline Done in one schedule index read and preserves superseded refreshes for retry', async () => {
    const pinnedSession = makeSession({
      pinnedAt: '2026-11-26T09:00:00.000Z',
      inboxHandledAt: null,
      imAttached: false,
    });
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [pinnedSession], 'active');
    await queueOfflineInboxComplete('dev-1', pinnedSession.id, pinnedSession);

    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      switch (channel) {
        case 'local-db:sessions:get':
          return pinnedSession;
        case 'maker:schedule:list-sidebar-index-runs':
          return { runs: [] };
        case 'local-db:sessions:patch-meta':
          return { ...pinnedSession, inboxHandledAt: '2026-11-26T11:00:00.000Z' };
        default:
          return null;
      }
    });
    (globalThis as { window?: unknown }).window = { electronAPI: { deviceLink: { invoke } } };

    await replayOfflineInboxIntentsForDevice('dev-1');
    expect(getOfflineInboxIntent('dev-1', pinnedSession.id)).toBeUndefined();
    expect(
      invoke.mock.calls.filter(([, ch]) => ch === 'maker:schedule:list-sidebar-index-runs'),
    ).toHaveLength(1);
    expect(invoke.mock.calls.filter(([, ch]) => ch === 'maker:schedule:list')).toHaveLength(0);

    await queueOfflineInboxComplete('dev-1', pinnedSession.id, pinnedSession);
    const notifyRejected = vi.fn();
    await replayOfflineInboxIntentsForDevice(
      'dev-1',
      makeDeps({
        markAutomationTaskRead: async () => {
          throw new Error('Remote schedule refresh: superseded');
        },
        notifyRejected,
      }),
    );
    expect(getOfflineInboxIntent('dev-1', pinnedSession.id)?.kind).toBe('complete');
    expect(notifyRejected).not.toHaveBeenCalled();
  });

  it.each([
    { response: new Error('[LINK_NOT_OPEN] peer disconnected'), retry: true },
    { response: new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] index unavailable'), retry: false },
    { response: { runs: null }, retry: false },
  ])('replays Done according to the actual post-write mirror error (retry: $retry)', async ({ response, retry }) => {
    const pinned = makeSession({ pinnedAt: '2026-11-26T09:00:00.000Z', inboxHandledAt: null });
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [pinned], 'active');
    await queueOfflineInboxComplete('dev-1', pinned.id, pinned);
    let indexReads = 0;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:get') return pinned;
      if (channel === 'maker:schedule:list') return [];
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        if (++indexReads === 1) return { runs: [{
          sessionId: pinned.id, runId: 'unread', scheduleId: 'schedule', scheduleName: 'Daily',
          scheduleStatus: 'active', status: 'failed', firedAt: 1,
        }] };
        if (response instanceof Error) throw response;
        return response;
      }
      return null;
    });
    (globalThis as { window?: unknown }).window = { electronAPI: { deviceLink: { invoke } } };
    const warning = vi.spyOn(toast, 'warning');
    try {
      await replayOfflineInboxIntentsForDevice('dev-1');
      expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:schedule:mark-run-read', ['unread']);
      expect(invoke.mock.calls.map(([, channel]) => channel)).not.toContain('local-db:sessions:patch-meta');
      expect(getOfflineInboxIntent('dev-1', pinned.id)?.kind).toBe(retry ? 'complete' : undefined);
      expect(warning).toHaveBeenCalledTimes(retry ? 0 : 1);
    } finally {
      warning.mockRestore();
    }
  });

  it.each([
    { label: 'channel denied', scheduleResult: new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] denied') },
    { label: 'malformed schedule entry', scheduleResult: [{ status: 'bogus', targetSessionId: 'sess-1' }] },
  ])('fails closed by marking handled only on offline Done when schedule query returns $label', async ({ scheduleResult }) => {
    const hostSession = makeSession({ imAttached: false, inboxHandledAt: null });
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [hostSession], 'active');
    await queueOfflineInboxComplete('dev-1', hostSession.id, hostSession);

    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:get') return hostSession;
      if (channel === 'maker:schedule:list') {
        if (scheduleResult instanceof Error) throw scheduleResult;
        return scheduleResult;
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      if (channel === 'local-db:sessions:patch-meta') {
        return { ...hostSession, inboxHandledAt: '2026-11-26T11:00:00.000Z' };
      }
      if (channel === 'worktree:removal-preview') return { hasWorktree: false };
      return null;
    });
    (globalThis as { window?: unknown }).window = { electronAPI: { deviceLink: { invoke } } };
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => '');
    try {
      await replayOfflineInboxIntentsForDevice('dev-1');
      expect(getOfflineInboxIntent('dev-1', hostSession.id)).toBeUndefined();
      expect(invoke).not.toHaveBeenCalledWith(
        'dev-1',
        'local-db:sessions:patch-meta',
        ['sess-1', expect.objectContaining({ status: 'archived' })],
      );
      expect(invoke).toHaveBeenCalledWith(
        'dev-1',
        'local-db:sessions:patch-meta',
        ['sess-1', { inboxHandled: hostSession.lastActivityAt }],
      );
      expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.status).toBe('active');
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it('keeps explicit offline archive working on older hosts where maker:schedule:list is not allowed', async () => {
    const hostSession = makeSession({ imAttached: false });
    remoteProjectsStore.setDeviceSessions('dev-1', 'Office Mac', [hostSession], 'active');
    await queueOfflineSessionArchive('dev-1', hostSession.id, hostSession);

    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:get') return hostSession;
      if (channel === 'maker:schedule:list') throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] unsupported');
      if (channel === 'worktree:removal-preview') return { hasWorktree: false };
      if (channel === 'local-db:sessions:patch-meta') return { ...hostSession, status: 'archived' };
      return null;
    });
    (globalThis as { window?: unknown }).window = { electronAPI: { deviceLink: { invoke } } };
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => '');
    try {
      await replayOfflineInboxIntentsForDevice('dev-1');
      expect(invoke).toHaveBeenCalledWith(
        'dev-1',
        'local-db:sessions:patch-meta',
        [hostSession.id, { status: 'archived', pinnedAt: null }],
      );
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });
});
