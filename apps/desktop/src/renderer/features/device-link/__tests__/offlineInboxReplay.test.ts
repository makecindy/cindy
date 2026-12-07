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

/**
 * 测试价值
 * - 生产入口与可观察结果：remoteProjectsStore 的离线意图投影、queue/remove 持久化失败回滚与抛错，
 *   以及 replayOfflineInboxIntentsForDevice 重连后的 fail-closed 安全重放（宿主机 imAttached、
 *   自动化绑定、共享任务、worktree 预检与瞬时断线保留队列）。
 * - Bug／规则依据：docs/product-rules/task-inbox.md「离线电脑任务的待同步处理」。
 * - 现有覆盖缺口：既有 remoteProjectsStore 测试只验证在线 pendingStatus，不覆盖离线收件箱意图投影、
 *   持久化失败回滚与重连 fail-closed 重放。
 * - 最小失败输入：宿主机离线期间被 IM 接管/开启共享/自动化检查失败/worktree 预检不可用仍静默归档，
 *   或本地落盘失败却吞错导致 UI 假成功。
 * - tier：unit（纯 node、内存注入依赖，无真实 Electron/IPC）。
 */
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

    // Save failure -> rolls back to active and rejects
    upsert.mockRejectedValueOnce(new Error('ENOSPC'));
    await expect(queueOfflineInboxComplete('dev-1', 'sess-1', hostSession)).rejects.toThrow('ENOSPC');
    expect(getOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.status).toBe('active');

    // Save succeeds, then undo persistence fails -> restores queued complete and rejects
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

    // 1. Target host reports imAttached: true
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

    // 2. Older host omits imAttached (undefined) -> fails closed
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

    // 3. Automation lookup fails -> fails closed (never archives)
    notifyRejected.mockClear();
    await queueOfflineInboxComplete('dev-1', 'sess-1', hostSession);
    await replayOfflineInboxIntentsForDevice(
      'dev-1',
      makeDeps({
        checkActiveBoundAutomation: async () => 'unknown',
        patchMeta,
        notifyRejected,
      }),
    );
    expect(patchMeta).not.toHaveBeenCalled();
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1' }), 'preflight-unknown');

    // 4. Shared task check active / unknown -> fails closed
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

    // 5. Dirty worktree -> bounces back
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

  // 2026-12-05 user decision: reading never settles a task, so an offline Done on a bound task must
  // also record the handled time on a host that keeps it (inboxHandledAt present, even null);
  // otherwise the task returns to Pending after reconnecting. A host without the field settles on read.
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

  // Explicit sidebar archive while offline (2026-12-03): unlike inbox Done it must archive a pinned
  // task, and must not archive past an active automation the user was never asked about
  // (archive-pauses-automations.md invariant 1).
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

  // archive-pauses-automations.md invariant 1: the production reconnect path must protect
  // a lead whose only bound automation targets a worker on another computer (unit, fake IPC).
  // The direct-binding test above injects the check and cannot catch missed worker discovery.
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

  // Production reconnect path: a no-op offline Done syncs the remote schedule index once,
  // and a superseded refresh is treated as transient so the queued intent is preserved.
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

    // When markAutomationTaskRead hits a superseded schedule refresh, keep the intent queued.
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
});
