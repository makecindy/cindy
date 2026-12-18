import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SessionRouteLock } from '../localDb/sessionRouteLock.js';

type SessionRouteLockMock = SessionRouteLock &
  MockInstance<(sessionId: string, task: () => Promise<unknown>) => Promise<unknown>>;

const h = vi.hoisted(() => ({
  tx: vi.fn(),
  query: vi.fn(),
  queryOne: vi.fn(),
  tapWindowBroadcast: vi.fn(),
  webContentsSend: vi.fn(),
  closeSession: vi.fn(),
  isSessionAlive: vi.fn(),
  withSendToSessionLock: vi.fn(async <T>(_sessionId: string, task: () => Promise<T>): Promise<T> =>
    task(),
  ) as SessionRouteLockMock,
  isSessionStillRemovable: vi.fn(),
  runtimeCleanup: vi.fn(),
  closeSharedTask: vi.fn(),
  removeSessionRefs: vi.fn(),
  hasRegisteredWorktreeForSession: vi.fn(),
  recycleWorktreeForRemovedSession: vi.fn(),
  isOwnerScopeCurrent: vi.fn(),
  isTurnRunning: vi.fn<(id: string) => boolean>(),
  upsertRecentWorkdir: vi.fn(async () => true),
  captureOwnerScope: false,
  drizzle: {},
  readBindings: vi.fn(),
  getRemoteWorkerByProxySession: vi.fn(),
  requestRecycle: vi.fn(),
  userDataPath: '',
  agentIslandService: {
    handleSessionMetadataPatch: vi.fn(),
  },
}));

vi.mock('electron', () => ({
  app: { getPath: () => h.userDataPath },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: h.webContentsSend } }],
  },
}));
vi.mock('../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
  isTrustedAppRendererWindow: (w: { isDestroyed: () => boolean }) => !w.isDestroyed(),
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../localDb/orcaTeamStore.js', () => ({ getRemoteWorkerByProxySession: h.getRemoteWorkerByProxySession }));
vi.mock('../localDb/client/current', () => ({
  getDbClient: () => ({ tx: h.tx, query: h.query, queryOne: h.queryOne, drizzle: h.drizzle }),
}));
vi.mock('../cindy-media/ledger', () => ({
  removeSessionRefsIfDeleted: h.removeSessionRefs,
}));
vi.mock('../localDb/dialogueWorkspace', () => ({ ensureDialogueWorkspaceDir: vi.fn() }));
vi.mock('../device-link/sharedTaskRuntime.js', () => ({ closeSharedTaskForTask: h.closeSharedTask }));
vi.mock('../git-context/prRefsStore', () => ({ recomputePrRefsForSession: vi.fn() }));
vi.mock('../localDb/ipc/recentWorkdirs', () => ({
  upsertRecentWorkdir: h.upsertRecentWorkdir,
}));
vi.mock('../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() =>
    h.captureOwnerScope ? { ownerStamp: { dataOwnerId: 'owner-a', generation: 1 } } : null,
  ),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  isDataOwnerBroadcastScopeCurrent: h.isOwnerScopeCurrent,
  tapWindowBroadcast: h.tapWindowBroadcast,
}));
vi.mock('../agent-island/service.js', () => ({
  getAgentIslandService: () => h.agentIslandService,
}));
vi.mock('../imageCacheStore.desktop', () => ({ removeSession: vi.fn() }));
vi.mock('../maker-host/index.js', () => ({
  getMakerIfReady: () => ({ closeSession: h.closeSession, isSessionAlive: h.isSessionAlive }),
}));
vi.mock('../maker-ipc/register.js', () => ({
  withSendToSessionLock: h.withSendToSessionLock,
}));
vi.mock('../worktree/sessionRemovalRecycle.js', () => ({
  isSessionStillRemovable: h.isSessionStillRemovable,
  hasRegisteredWorktreeForSession: h.hasRegisteredWorktreeForSession,
  recycleWorktreeForRemovedSession: h.recycleWorktreeForRemovedSession,
}));
import {
  recycleSessionWorktreeForStatusChange,
  scheduleWorktreeRecycleForStatusChange,
  setSessionWorktreeRecycle,
  setSessionRuntimeCleanup,
  setSessionsStatusInDb as writeSessionStatuses,
} from '../localDb/ipc/sessions.js';
import { setSessionRouteLockImplementation } from '../localDb/sessionRouteLock.js';
import { setSessionRestoreObserver } from '../localDb/sessionRestoreRetention.js';
import { queueSessionWorktreeRecycle } from '../worktree/recycleQueue';
import { admitTaskAction, assertTaskActionCurrent } from '../maker-ipc/taskActionAuthorization.js';
import {
  archiveSessionsSafely,
  configureTaskArchivePlatform,
  configureTaskArchiveRuntime,
  isTaskBusyForArchive,
} from '../task-management/service.js';

function setSessionsStatusInDb(
  sessionIds: string[],
  status: 'active' | 'archived',
  beforeMutation?: () => Promise<void>,
) {
  return writeSessionStatuses(sessionIds, status, { isBusyForArchive: isTaskBusyForArchive, beforeMutation });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-set-sessions-status-'));
  h.closeSession.mockResolvedValue(undefined);
  h.isSessionAlive.mockReturnValue(false);
  h.isSessionStillRemovable.mockResolvedValue(true);
  h.removeSessionRefs.mockResolvedValue(0);
  h.hasRegisteredWorktreeForSession.mockReturnValue(true);
  h.recycleWorktreeForRemovedSession.mockResolvedValue(undefined);
  h.isOwnerScopeCurrent.mockReturnValue(true);
  h.upsertRecentWorkdir.mockResolvedValue(true);
  h.captureOwnerScope = false;
  h.readBindings.mockReset().mockResolvedValue([]);
  h.getRemoteWorkerByProxySession.mockReset().mockResolvedValue(null);
  h.requestRecycle.mockReset().mockResolvedValue(undefined);
  h.isTurnRunning.mockReset().mockReturnValue(false);
  configureTaskArchiveRuntime({
    busy: h.isTurnRunning,
    waiting: () => false,
    pending: async () => false,
  });
  Object.assign(h.drizzle, {
    select: () => ({ from: () => ({ where: () => ({ limit: h.readBindings }) }) }),
  });
  setSessionWorktreeRecycle(h.requestRecycle);
  setSessionRuntimeCleanup(h.runtimeCleanup);
  setSessionRouteLockImplementation(h.withSendToSessionLock);
});

afterEach(async () => {
  configureTaskArchivePlatform(null);
  configureTaskArchiveRuntime(null);
  setSessionRestoreObserver(null);
  await queueSessionWorktreeRecycle(async () => {});
  setSessionWorktreeRecycle(null);
  setSessionRuntimeCleanup(null);
  setSessionRouteLockImplementation(null);
  fs.rmSync(h.userDataPath, { recursive: true, force: true });
});

describe('setSessionsStatusInDb', () => {
  it('binds the task-management restore observer only while the platform is configured', async () => {
    h.tx.mockResolvedValueOnce([]);
    await expect(setSessionsStatusInDb(['target'], 'active')).resolves.toEqual([]);
    expect(h.tx).toHaveBeenCalledTimes(1);

    configureTaskArchivePlatform({
      canRun: () => false,
      protection: () => ({ ready: false, viewed: new Set(), drafts: new Set(), remoteUnknown: false }),
      notice: () => {},
      settingsChanged: () => {},
    });
    await expect(setSessionsStatusInDb(['target'], 'active')).rejects.toThrow(
      '[PRECONDITION_FAILED] Task owner is not ready',
    );
    expect(h.tx).toHaveBeenCalledTimes(1);

    configureTaskArchivePlatform(null);
    h.tx.mockResolvedValueOnce([]);
    await expect(setSessionsStatusInDb(['target'], 'active')).resolves.toEqual([]);
    expect(h.tx).toHaveBeenCalledTimes(2);
  });

  it('rejects an entire archive batch containing a remote Orca Worker proxy before side effects', async () => {
    h.getRemoteWorkerByProxySession.mockImplementation(async id =>
      id === 'worker-proxy' ? { workerId: 'worker', deviceId: 'execution', remoteSessionId: 'remote' } : null);
    await expect(setSessionsStatusInDb(['ordinary', 'worker-proxy'], 'archived')).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('archive_worker'),
    });
    expect(h.getRemoteWorkerByProxySession.mock.calls).toEqual([['ordinary'], ['worker-proxy']]);
    expect(h.requestRecycle).not.toHaveBeenCalled();
    expect(h.tx).not.toHaveBeenCalled();
    expect(h.runtimeCleanup).not.toHaveBeenCalled();
    expect(h.closeSharedTask).not.toHaveBeenCalled();
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('does not look up remote Worker mappings for restoration', async () => {
    h.tx.mockResolvedValueOnce([]);
    await expect(setSessionsStatusInDb(['ordinary'], 'active')).resolves.toEqual([]);
    expect(h.getRemoteWorkerByProxySession).not.toHaveBeenCalled();
  });

  it('rejects the whole batch when a target starts running during archive preparation', async () => {
    h.readBindings.mockImplementationOnce(async () => {
      h.isTurnRunning.mockImplementation(id => id === 'running');
      return [];
    });
    h.tx.mockImplementationOnce(async () => []);

    try {
      await expect(setSessionsStatusInDb(['finished', 'running'], 'archived')).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: expect.stringContaining('still running'),
      });
      expect(h.requestRecycle).not.toHaveBeenCalled();
      expect(h.tx).not.toHaveBeenCalled();
      expect(h.runtimeCleanup).not.toHaveBeenCalled();
      expect(h.closeSharedTask).not.toHaveBeenCalled();
      expect(h.closeSession).not.toHaveBeenCalled();
      expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    } finally {
      h.tx.mockReset();
    }
  });

  it('rechecks authorization after persisting restore retention', async () => {
    let current = true;
    setSessionRestoreObserver(async () => { current = false; });
    await expect(setSessionsStatusInDb(['target'], 'active', async () => {
      if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
    })).rejects.toThrow('PRECONDITION_FAILED');
    expect(current).toBe(false);
    expect(h.tx).not.toHaveBeenCalled();
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });
  it.each([
    ['archived', 'read'],
    ['active', 'read'],
    ['archived', 'recycle'],
  ] as const)('rejects %s after authorization changes during %s', async (status, phase) => {
    let current = true;
    const decision = await admitTaskAction(
      { server: 'cindy_helper', tool: status === 'active' ? 'unarchive_sessions' : 'archive_sessions', sessionId: 'caller', args: {} },
      { key: 'input', ownerInput: true, delegated: false, assertCurrent: async () => {
        if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
      } },
    );
    if (!decision.ok || !decision.run) throw new Error('Expected admission');
    if (phase === 'read') h.readBindings.mockImplementationOnce(async () => { current = false; return []; });
    else h.requestRecycle.mockImplementationOnce(async () => { current = false; });
    h.tx.mockResolvedValueOnce([]);
    await expect(decision.run(() => setSessionsStatusInDb(['target'], status, assertTaskActionCurrent)))
      .rejects.toThrow();
    expect(h.tx).not.toHaveBeenCalled();
    if (phase === 'read') expect(h.requestRecycle).not.toHaveBeenCalled();
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    h.tx.mockReset();
  });

  it('returns batch status changes promptly and serializes their cleanup chains', async () => {
    const ids = ['one', 'two', 'three'];
    const archivedAtMs = 1_786_500_000_000;
    h.tx.mockResolvedValueOnce(
      ids.map((sessionId) => ({
        sessionId,
        status: 'archived',
        workingDir: null,
        archivedAt: archivedAtMs,
      })),
    );
    let finish!: () => void;
    h.recycleWorktreeForRemovedSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await setSessionsStatusInDb(ids, 'archived');
    expect(h.closeSharedTask.mock.calls.map(([id]) => id)).toEqual(ids);
    try {
      await vi.waitFor(() => expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledOnce());
      expect(h.closeSession).toHaveBeenCalledExactlyOnceWith('one');
      for (const sessionId of ids)
        expect(h.webContentsSend).toHaveBeenCalledWith('local-db:sessions:patched', {
          sessionId,
          patch: {
            status: 'archived',
            snoozedUntil: null,
            snoozedAt: null,
            archivedAt: new Date(archivedAtMs).toISOString(),
          },
        });
    } finally {
      finish?.();
    }
    await queueSessionWorktreeRecycle(async () => {});
    expect(h.recycleWorktreeForRemovedSession.mock.calls.map(([id]) => id)).toEqual(ids);
  });

  it('rechecks a queued task restored to active while an earlier cleanup runs', async () => {
    let finish!: () => void;
    h.recycleWorktreeForRemovedSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const first = recycleSessionWorktreeForStatusChange('one', 'archived');
    const second = recycleSessionWorktreeForStatusChange('two', 'archived');
    try {
      await vi.waitFor(() => expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledOnce());
      h.isSessionStillRemovable.mockImplementation(async (id) => id !== 'two');
    } finally {
      finish?.();
    }
    await Promise.all([first, second]);
    expect(h.closeSession).toHaveBeenCalledExactlyOnceWith('one');
  });

  it('retains the captured database while cleanup waits in the queue', async () => {
    let finish!: () => void;
    const savedDb = h.drizzle;
    h.recycleWorktreeForRemovedSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const first = recycleSessionWorktreeForStatusChange('one', 'archived');
    const second = recycleSessionWorktreeForStatusChange('two', 'archived');
    try {
      await vi.waitFor(() => expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledOnce());
      h.drizzle = {};
      finish();
      await Promise.all([first, second]);
      expect(h.closeSession).toHaveBeenCalledExactlyOnceWith('one');
    } finally {
      finish?.();
      h.drizzle = savedDb;
    }
  });

  it('persists shared resource intent before the terminal transaction', async () => {
    const worktree = path.join(h.userDataPath, 'repo', '.cindy-worktrees', 'one');
    h.readBindings.mockResolvedValue([
      { workingDir: path.join(worktree, 'src'), worktreePath: null, remoteHostId: null },
    ]);
    const order: string[] = [];
    h.requestRecycle.mockImplementation(async (_id, resources) => {
      expect(resources).toEqual([worktree]);
      order.push('request');
    });
    h.tx.mockImplementationOnce(async () => {
      order.push('status');
      return [];
    });
    await setSessionsStatusInDb(['borrower'], 'archived');
    expect(order).toEqual(['request', 'status']);
  });

  it('preserves task status when recovery intent cannot be persisted', async () => {
    h.requestRecycle.mockRejectedValue(new Error('private internal path'));
    await expect(setSessionsStatusInDb(['owner'], 'archived')).rejects.toThrow(
      'PRECONDITION_FAILED',
    );
    expect(h.tx).not.toHaveBeenCalled();
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('does not treat an unreadable reference query as an empty binding', async () => {
    h.readBindings.mockRejectedValue(new Error('database unavailable'));
    await expect(setSessionsStatusInDb(['owner'], 'archived')).rejects.toThrow(
      'PRECONDITION_FAILED',
    );
    expect(h.tx).not.toHaveBeenCalled();
  });
  it('runs one sessions.setStatus tx and broadcasts per session after commit', async () => {
    h.tx.mockResolvedValueOnce([
      {
        sessionId: 's1',
        title: 'T1',
        workingDir: '/repo',
        workspaceKind: 'project',
        archivedAt: null,
        status: 'active',
      },
      {
        sessionId: 's2',
        title: 'T2',
        workingDir: null,
        workspaceKind: 'dialogue',
        archivedAt: null,
        status: 'active',
      },
    ]);

    const result = await setSessionsStatusInDb(['s1', 's2'], 'active');

    expect(h.tx).toHaveBeenCalledWith('sessions.setStatus', {
      sessionIds: ['s1', 's2'],
      status: 'active',
    });
    expect(h.tapWindowBroadcast).toHaveBeenCalledTimes(2);
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
      sessionId: 's1',
      patch: { status: 'active', snoozedUntil: null, snoozedAt: null, archivedAt: null, lastTurnInboxPolicy: null },
    });
    expect(h.webContentsSend).toHaveBeenCalledTimes(2);
    expect(result).toEqual([
      { sessionId: 's1', title: 'T1', workingDir: '/repo', status: 'active' },
      { sessionId: 's2', title: 'T2', workingDir: null, status: 'active' },
    ]);
  });

  it('does not broadcast anything when the tx rolls back (NOT_FOUND)', async () => {
    h.tx.mockRejectedValueOnce(
      Object.assign(new Error('Session 不存在: ghost'), { code: 'NOT_FOUND' }),
    );

    await expect(setSessionsStatusInDb(['s1', 'ghost'], 'archived')).rejects.toThrow('NOT_FOUND');

    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
    expect(h.webContentsSend).not.toHaveBeenCalled();
  });

  it('short-circuits empty input without touching the db', async () => {
    const result = await setSessionsStatusInDb([], 'active');
    expect(result).toEqual([]);
    expect(h.tx).not.toHaveBeenCalled();
  });

  it('does not schedule recycle when batch restores sessions to active', async () => {
    h.tx.mockResolvedValueOnce([
      {
        sessionId: 's1',
        title: 'T1',
        workingDir: '/repo',
        workspaceKind: 'project',
        status: 'active',
      },
    ]);

    await setSessionsStatusInDb(['s1'], 'active');

    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.recycleWorktreeForRemovedSession).not.toHaveBeenCalled();
    expect(h.upsertRecentWorkdir).not.toHaveBeenCalled();
  });

  it.each(['desktop', 'plugin'] as const)(
    'preserves retained local %s project activity when batch archiving',
    async (source) => {
      h.tx.mockResolvedValueOnce([
        {
          sessionId: 's1',
          title: 'T1',
          workingDir: '/repo',
          workspaceKind: 'project',
          remoteHostId: null,
          source,
          status: 'archived',
        },
      ]);
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_786_500_200_000);

      try {
        await setSessionsStatusInDb(['s1'], 'archived');
      } finally {
        now.mockRestore();
      }

      expect(h.upsertRecentWorkdir).not.toHaveBeenCalled();
      expect(h.webContentsSend).not.toHaveBeenCalledWith(
        'local-db:recent-workdirs:changed',
        expect.anything(),
      );
    },
  );

  it('does not retain remote, dialogue, or scheduler workdirs during batch archive', async () => {
    h.tx.mockResolvedValueOnce([
      {
        sessionId: 'remote',
        title: 'Remote',
        workingDir: '/remote/repo',
        workspaceKind: 'project',
        remoteHostId: 'host-a',
        source: 'desktop',
        status: 'archived',
      },
      {
        sessionId: 'dialogue',
        title: 'Dialogue',
        workingDir: '/managed/dialogue',
        workspaceKind: 'dialogue',
        remoteHostId: null,
        source: 'desktop',
        status: 'archived',
      },
      {
        sessionId: 'scheduled',
        title: 'Scheduled',
        workingDir: '/scheduled/repo',
        workspaceKind: 'project',
        remoteHostId: null,
        source: 'scheduler',
        status: 'archived',
      },
    ]);

    await setSessionsStatusInDb(['remote', 'dialogue', 'scheduled'], 'archived');

    expect(h.upsertRecentWorkdir).not.toHaveBeenCalled();
    expect(h.webContentsSend).not.toHaveBeenCalledWith(
      'local-db:recent-workdirs:changed',
      expect.anything(),
    );
  });

  it('preserves project activity and suppresses the batch refresh after an owner switch', async () => {
    h.captureOwnerScope = true;
    h.tx.mockImplementationOnce(async () => {
      h.isOwnerScopeCurrent.mockReturnValue(false);
      return [
        {
          sessionId: 's1',
          title: 'T1',
          workingDir: '/repo',
          workspaceKind: 'project',
          remoteHostId: null,
          source: 'desktop',
          status: 'archived',
        },
      ];
    });

    await setSessionsStatusInDb(['s1'], 'archived');

    expect(h.upsertRecentWorkdir).not.toHaveBeenCalled();
    expect(h.webContentsSend).not.toHaveBeenCalledWith(
      'local-db:recent-workdirs:changed',
      expect.anything(),
    );
  });

  it('acquires overlapping batch route locks once in stable order', async () => {
    h.tx.mockResolvedValueOnce([]);

    await setSessionsStatusInDb(['s2', 's1', 's2'], 'active');

    expect(h.withSendToSessionLock.mock.calls.map(([sessionId]) => sessionId)).toEqual([
      's1',
      's2',
    ]);
    expect(h.tx).toHaveBeenCalledWith('sessions.setStatus', {
      sessionIds: ['s2', 's1', 's2'],
      status: 'active',
    });
  });

  it('cleans archived runtime state before releasing the batch route locks', async () => {
    const order: string[] = [];
    h.isSessionStillRemovable.mockResolvedValueOnce(false);
    h.tx.mockImplementationOnce(async () => {
      order.push('status-commit');
      return [
        {
          sessionId: 's1',
          title: 'T1',
          workingDir: null,
          workspaceKind: 'dialogue',
          status: 'archived',
        },
      ];
    });
    h.runtimeCleanup.mockImplementationOnce(() => order.push('runtime-cleanup'));
    h.withSendToSessionLock.mockImplementationOnce(async (_sessionId, task) => {
      const result = await task();
      order.push('lock-released');
      return result;
    });

    await setSessionsStatusInDb(['s1'], 'archived');
    await vi.waitFor(() => {
      expect(h.isSessionStillRemovable).toHaveBeenCalledWith('s1', h.drizzle);
    });

    expect(order).toEqual(['status-commit', 'runtime-cleanup', 'lock-released']);
    expect(h.runtimeCleanup).toHaveBeenCalledWith('s1');
  });

  it('rechecks current status before closing a session from a delayed archive task', async () => {
    h.tx.mockResolvedValueOnce([
      {
        sessionId: 's1',
        title: 'T1',
        workingDir: '/repo',
        workspaceKind: 'project',
        status: 'archived',
      },
    ]);
    h.isSessionStillRemovable.mockResolvedValueOnce(false);

    await setSessionsStatusInDb(['s1'], 'archived');
    await vi.waitFor(() => {
      expect(h.isSessionStillRemovable).toHaveBeenCalledWith('s1', h.drizzle);
    });

    expect(h.withSendToSessionLock).toHaveBeenCalledTimes(1);
    expect(h.withSendToSessionLock).toHaveBeenCalledWith('s1', expect.any(Function));
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.recycleWorktreeForRemovedSession).not.toHaveBeenCalled();
  });

  it('serializes archive-driven close with the session route lock', async () => {
    h.tx.mockResolvedValueOnce([
      {
        sessionId: 's1',
        title: 'T1',
        workingDir: '/repo',
        workspaceKind: 'project',
        status: 'archived',
      },
    ]);

    await setSessionsStatusInDb(['s1'], 'archived');
    await vi.waitFor(() => {
      expect(h.closeSession).toHaveBeenCalledWith('s1');
    });

    expect(h.withSendToSessionLock).toHaveBeenCalledWith('s1', expect.any(Function));
    expect(h.isSessionStillRemovable).toHaveBeenCalledTimes(3);
    expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        scanOwners: true,
        recycleOwner: expect.any(Function),
        db: h.drizzle,
        isOwnerCurrent: expect.any(Function),
      }),
    );
  });

  it('broadcasts worktree:changed only after the recycle chain finishes', async () => {
    h.tx.mockResolvedValueOnce([
      {
        sessionId: 's1',
        title: 'T1',
        workingDir: '/repo',
        workspaceKind: 'project',
        status: 'archived',
      },
    ]);
    let finishRecycle!: () => void;
    h.recycleWorktreeForRemovedSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRecycle = () => resolve();
        }),
    );

    await setSessionsStatusInDb(['s1'], 'archived');
    await vi.waitFor(() => {
      expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({
          scanOwners: true,
          recycleOwner: expect.any(Function),
          db: h.drizzle,
          isOwnerCurrent: expect.any(Function),
        }),
      );
    });

    expect(h.webContentsSend).not.toHaveBeenCalledWith('worktree:changed', expect.anything());

    finishRecycle();
    await vi.waitFor(() => {
      expect(h.webContentsSend).toHaveBeenCalledWith('worktree:changed', { sessionId: 's1' });
    });
  });

  it('still broadcasts worktree:changed when the recycle chain fails', async () => {
    h.tx.mockResolvedValueOnce([
      {
        sessionId: 's1',
        title: 'T1',
        workingDir: '/repo',
        workspaceKind: 'project',
        status: 'archived',
      },
    ]);
    h.recycleWorktreeForRemovedSession.mockRejectedValueOnce(
      new Error('git worktree remove failed'),
    );

    await setSessionsStatusInDb(['s1'], 'archived');

    await vi.waitFor(() => {
      expect(h.webContentsSend).toHaveBeenCalledWith('worktree:changed', { sessionId: 's1' });
    });
  });

  it('does not broadcast worktree:changed for a session without a registered worktree', async () => {
    h.hasRegisteredWorktreeForSession.mockReturnValue(false);

    await recycleSessionWorktreeForStatusChange('notification', 'archived');

    expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledWith(
      'notification',
      expect.objectContaining({ scanOwners: true }),
    );
    expect(h.webContentsSend).not.toHaveBeenCalledWith('worktree:changed', expect.anything());
  });

  it('does not broadcast worktree:changed when restoring to active', async () => {
    h.tx.mockResolvedValueOnce([
      {
        sessionId: 's1',
        title: 'T1',
        workingDir: '/repo',
        workspaceKind: 'project',
        status: 'active',
      },
    ]);

    await setSessionsStatusInDb(['s1'], 'active');

    expect(h.webContentsSend).not.toHaveBeenCalledWith('worktree:changed', expect.anything());
  });

  it('keeps batch archived status wired to worktree recycle scheduling', () => {
    const source = fs.readFileSync(new URL('../localDb/ipc/sessions.ts', import.meta.url), 'utf8');
    const batchBody = source.match(
      /export async function setSessionsStatusInDb[\s\S]*return applied\.map/,
    )?.[0];
    expect(batchBody).toContain(
      'scheduleWorktreeRecycleForStatusChange(item.sessionId, item.status, {',
    );
    expect(batchBody).toContain('ownerScope,');
    expect(batchBody).toContain('mediaDb: dbClient.drizzle,');
  });
});

describe('recycleSessionWorktreeForStatusChange', () => {
  it('schedules the cleanup chain without making the status reply wait for it', async () => {
    let finish!: () => void;
    h.recycleWorktreeForRemovedSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    expect(scheduleWorktreeRecycleForStatusChange('s1', 'archived')).toBeUndefined();
    try {
      await vi.waitFor(() => expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledOnce());
      expect(h.closeSession).toHaveBeenCalledWith('s1');
    } finally {
      finish?.();
    }
    await queueSessionWorktreeRecycle(async () => {});
  });

  it('runs the full runtime cleanup chain for archived sessions', async () => {
    await recycleSessionWorktreeForStatusChange('s1', 'archived');

    expect(h.withSendToSessionLock).toHaveBeenCalledWith('s1', expect.any(Function));
    expect(h.closeSession).toHaveBeenCalledWith('s1');
  });

  it('awaits the shared close and worktree recycle chain for deleted sessions', async () => {
    const order: string[] = [];
    h.removeSessionRefs.mockImplementationOnce(async () => {
      order.push('remove-media-refs');
      return 1;
    });
    h.recycleWorktreeForRemovedSession.mockImplementationOnce(async () => {
      order.push('recycle-worktree');
    });

    await recycleSessionWorktreeForStatusChange('s1', 'deleted');

    expect(h.withSendToSessionLock).toHaveBeenCalledWith('s1', expect.any(Function));
    expect(h.isSessionStillRemovable).toHaveBeenCalledTimes(3);
    expect(h.closeSession).toHaveBeenCalledWith('s1');
    expect(h.removeSessionRefs).toHaveBeenCalledWith('s1', h.drizzle);
    expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        scanOwners: true,
        recycleOwner: expect.any(Function),
        db: h.drizzle,
        isOwnerCurrent: expect.any(Function),
      }),
    );
    expect(h.webContentsSend).toHaveBeenCalledWith('worktree:changed', { sessionId: 's1' });
    expect(order).toEqual(['remove-media-refs', 'recycle-worktree']);
  });

  it('keeps media and worktree deletion inside the task route lock', async () => {
    let lockHeld = false;
    h.withSendToSessionLock.mockImplementationOnce(
      async <T>(_sessionId: string, task: () => Promise<T>): Promise<T> => {
        lockHeld = true;
        try {
          return await task();
        } finally {
          lockHeld = false;
        }
      },
    );
    h.removeSessionRefs.mockImplementationOnce(async () => {
      expect(lockHeld).toBe(true);
      return 1;
    });
    h.recycleWorktreeForRemovedSession.mockImplementationOnce(async () => {
      expect(lockHeld).toBe(true);
    });

    await recycleSessionWorktreeForStatusChange('s1', 'deleted');

    expect(lockHeld).toBe(false);
    expect(h.removeSessionRefs).toHaveBeenCalledWith('s1', h.drizzle);
    expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledOnce();
  });

  it('does not touch the runtime or worktree for active sessions', async () => {
    await recycleSessionWorktreeForStatusChange('s1', 'active');

    expect(h.isSessionStillRemovable).not.toHaveBeenCalled();
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.recycleWorktreeForRemovedSession).not.toHaveBeenCalled();
    expect(h.webContentsSend).not.toHaveBeenCalledWith('worktree:changed', expect.anything());
  });

  it('routes scanned owners through lock and close before low-level recycle', async () => {
    const order: string[] = [];
    h.withSendToSessionLock.mockImplementation(
      async (sessionId: string, task: () => Promise<unknown>) => {
        order.push(`lock:${sessionId}`);
        const result = await task();
        order.push(`unlock:${sessionId}`);
        return result;
      },
    );
    h.closeSession.mockImplementation(async (sessionId: string) => {
      order.push(`close:${sessionId}`);
    });
    h.recycleWorktreeForRemovedSession.mockImplementation(
      async (
        sessionId: string,
        options?: { recycleOwner?: (ownerId: string) => Promise<void> },
      ) => {
        order.push(`remove:${sessionId}`);
        if (sessionId === 'shared') await options?.recycleOwner?.('owner');
      },
    );
    h.hasRegisteredWorktreeForSession.mockImplementation(
      (sessionId: string) => sessionId === 'owner',
    );

    await recycleSessionWorktreeForStatusChange('shared', 'archived');

    expect(order).toEqual([
      'lock:shared',
      'close:shared',
      'remove:shared',
      'lock:owner',
      'close:owner',
      'remove:owner',
      'unlock:owner',
      'unlock:shared',
    ]);
    expect(h.recycleWorktreeForRemovedSession).toHaveBeenNthCalledWith(
      2,
      'owner',
      expect.objectContaining({
        scanOwners: false,
        isSessionRuntimeAlive: expect.any(Function),
        recycleOwner: expect.any(Function),
      }),
    );
    expect(h.webContentsSend).toHaveBeenCalledWith('worktree:changed', {
      sessionId: 'owner',
    });
    expect(h.webContentsSend).not.toHaveBeenCalledWith('worktree:changed', {
      sessionId: 'shared',
    });
  });

  it('passes current Maker runtime liveness into the low-level live-reference guard', async () => {
    h.isSessionAlive.mockImplementation((sessionId: string) => sessionId === 'borrower');

    await recycleSessionWorktreeForStatusChange('owner', 'archived');

    const options = h.recycleWorktreeForRemovedSession.mock.calls[0]?.[1] as
      { isSessionRuntimeAlive?: (sessionId: string) => boolean | undefined } | undefined;
    expect(options?.isSessionRuntimeAlive?.('borrower')).toBe(true);
    expect(options?.isSessionRuntimeAlive?.('closed')).toBe(false);
  });

  it('still recycles a scanned owner when its runtime close throws (error is swallowed)', async () => {
    h.closeSession.mockImplementation(async (sessionId: string) => {
      if (sessionId === 'owner') throw new Error('runtime still alive');
    });
    h.recycleWorktreeForRemovedSession.mockImplementation(
      async (
        sessionId: string,
        options?: { recycleOwner?: (ownerId: string) => Promise<void> },
      ) => {
        if (sessionId === 'shared') await options?.recycleOwner?.('owner');
      },
    );

    await recycleSessionWorktreeForStatusChange('shared', 'archived');

    expect(h.closeSession).toHaveBeenCalledWith('owner');
    expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledTimes(2);
    expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledWith(
      'shared',
      expect.objectContaining({ scanOwners: true, recycleOwner: expect.any(Function) }),
    );
    expect(h.recycleWorktreeForRemovedSession).toHaveBeenCalledWith(
      'owner',
      expect.objectContaining({ scanOwners: false, recycleOwner: expect.any(Function) }),
    );
    expect(h.webContentsSend).toHaveBeenCalledWith('worktree:changed', {
      sessionId: 'shared',
    });
  });

  it('does not dynamically import the Simulator Host from the recycle path', () => {
    const source = fs.readFileSync(new URL('../localDb/ipc/sessions.ts', import.meta.url), 'utf8');
    expect(source).not.toContain("import('../../mcp-integrations/ios-simulator.js')");
  });

  it('does not let a stale status write clean the next owner database', async () => {
    h.isOwnerScopeCurrent.mockReturnValue(false);

    await recycleSessionWorktreeForStatusChange('shared-session-id', 'deleted', {
      ownerScope: { ownerStamp: 'old-owner' } as never,
      mediaDb: h.drizzle as never,
    });

    expect(h.isSessionStillRemovable).not.toHaveBeenCalled();
    expect(h.removeSessionRefs).not.toHaveBeenCalled();
    expect(h.recycleWorktreeForRemovedSession).not.toHaveBeenCalled();
  });

  it('stops after Agent close when the captured owner changes mid-cleanup', async () => {
    h.closeSession.mockImplementationOnce(async () => {
      h.isOwnerScopeCurrent.mockReturnValue(false);
    });

    await recycleSessionWorktreeForStatusChange('shared-session-id', 'deleted', {
      ownerScope: { ownerStamp: 'old-owner' } as never,
      mediaDb: h.drizzle as never,
    });

    expect(h.closeSession).toHaveBeenCalledWith('shared-session-id');
    expect(h.removeSessionRefs).not.toHaveBeenCalled();
    expect(h.recycleWorktreeForRemovedSession).not.toHaveBeenCalled();
  });
});

describe('archiveSessionsSafely', () => {
  const baseRow = (id: string, patch: Record<string, unknown> = {}) => ({
    id,
    status: 'active',
    updatedAt: 1_000,
    lastActivityAt: 1_000,
    pinnedAt: null,
    hiddenAt: null,
    source: 'desktop',
    workingDir: null,
    worktreePath: null,
    remoteHostId: null,
    agentDeviceId: null,
    orcaRole: null,
    orcaRemoteLead: null,
    activeTurnStartedAt: null,
    lastTurnEndedAt: 1_000,
    automation: 0,
    goal: 0,
    shared: 0,
    queued: 0,
    attached: 0,
    ...patch,
  });

  it('archives only safe sessions and reports exact skip reasons for protected ones', async () => {
    configureTaskArchiveRuntime({
      busy: () => false,
      waiting: () => false,
      pending: async () => false,
    });
    configureTaskArchivePlatform({
      canRun: () => true,
      protection: () => ({ ready: true, viewed: new Set(), drafts: new Set(), remoteUnknown: false }),
      notice: vi.fn(),
      settingsChanged: vi.fn(),
    });
    const handoffMeta = JSON.stringify({ origin: { kind: 'session', senderSessionId: 'bot-main' } });
    const rows: Record<string, ReturnType<typeof baseRow>> = {
      clean: baseRow('clean'),
      pinned: baseRow('pinned', { pinnedAt: 500 }),
      takenOver: baseRow('takenOver'),
      errored: baseRow('errored'),
    };
    h.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
      const id = String(params?.[0] ?? '');
      if (sql.includes('FROM sessions s')) return rows[id];
      if (sql.includes('SELECT role FROM messages')) {
        return { role: id === 'errored' ? 'error' : 'assistant' };
      }
      return undefined;
    });
    h.query.mockImplementation(async (_sql: string, params: unknown[]) => {
      const id = String(params?.[0] ?? '');
      if (id === 'takenOver') return [{ agentMeta: handoffMeta }, { agentMeta: null }];
      return [{ agentMeta: handoffMeta }];
    });
    h.tx.mockResolvedValueOnce([
      { sessionId: 'clean', title: 'Done', workingDir: '/tmp/p', status: 'archived', workspaceKind: 'project', archivedAt: 2_000 },
    ]);

    const result = await archiveSessionsSafely(['clean', 'pinned', 'takenOver', 'errored']);

    expect(result.changed).toEqual([
      { sessionId: 'clean', title: 'Done', workingDir: '/tmp/p', status: 'archived' },
    ]);
    expect(result.skipped).toEqual([
      { sessionId: 'pinned', reason: 'pinned' },
      { sessionId: 'takenOver', reason: 'user_engaged' },
      { sessionId: 'errored', reason: 'error' },
    ]);
    expect(h.tx).toHaveBeenCalledWith('sessions.setStatus', {
      sessionIds: ['clean'],
      status: 'archived',
      closeSharedTasks: true,
    });
    expect(h.webContentsSend).toHaveBeenCalledWith(
      'local-db:sessions:patched',
      expect.objectContaining({
        sessionId: 'clean',
        patch: expect.objectContaining({ status: 'archived' }),
      }),
    );
  });

  it('revalidates safety predicates under the route lock and skips tasks that race after preflight', async () => {
    const drafts = new Set<string>();
    let racedQueued = 0;
    configureTaskArchiveRuntime({
      busy: () => false,
      waiting: () => false,
      pending: async () => false,
    });
    configureTaskArchivePlatform({
      canRun: () => true,
      protection: () => ({ ready: true, viewed: new Set(), drafts, remoteUnknown: false }),
      notice: vi.fn(),
      settingsChanged: vi.fn(),
    });
    const handoffMeta = JSON.stringify({ origin: { kind: 'session', senderSessionId: 'bot-main' } });
    h.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
      const id = String(params?.[0] ?? '');
      if (sql.includes('FROM sessions s')) {
        return id === 'raced-queued' ? baseRow(id, { queued: racedQueued }) : baseRow(id);
      }
      if (sql.includes('SELECT role FROM messages')) return { role: 'assistant' };
      return undefined;
    });
    h.query.mockResolvedValue([{ agentMeta: handoffMeta }]);
    let beforeMutationCount = 0;
    h.tx.mockResolvedValueOnce([
      { sessionId: 'clean', title: 'Done', workingDir: '/tmp/p', status: 'archived', workspaceKind: 'project', archivedAt: 2_000 },
    ]);

    const result = await archiveSessionsSafely(['clean', 'raced-draft', 'raced-queued'], {
      beforeMutation: async () => {
        beforeMutationCount++;
        if (beforeMutationCount === 1) {
          drafts.add('raced-draft');
          racedQueued = 1;
        }
      },
    });

    expect(result.changed).toEqual([
      { sessionId: 'clean', title: 'Done', workingDir: '/tmp/p', status: 'archived' },
    ]);
    expect(result.skipped).toEqual([
      { sessionId: 'raced-draft', reason: 'draft' },
      { sessionId: 'raced-queued', reason: 'pending' },
    ]);
    expect(h.tx.mock.calls.filter(([op]) => op === 'sessions.setStatus')).toEqual([
      [
        'sessions.setStatus',
        {
          sessionIds: ['clean'],
          status: 'archived',
          closeSharedTasks: true,
        },
      ],
    ]);
  });

  it('skips borrowed managed worktrees during archiveSessionsSafely, handles post-preflight worktree races, and fails closed on lookup errors', async () => {
    configureTaskArchiveRuntime({
      busy: () => false,
      waiting: () => false,
      pending: async () => false,
    });
    configureTaskArchivePlatform({
      canRun: () => true,
      protection: () => ({ ready: true, viewed: new Set(), drafts: new Set(), remoteUnknown: false }),
      notice: vi.fn(),
      settingsChanged: vi.fn(),
    });
    const handoffMeta = JSON.stringify({ origin: { kind: 'session', senderSessionId: 'bot-main' } });
    const borrowedWorktree = path.join(h.userDataPath, 'repo', '.cindy-worktrees', 'borrowed-1');
    const symlinkTarget = path.join(h.userDataPath, 'repo', '.cindy-worktrees', 'borrowed-link');
    const symlinkSubTarget = path.join(symlinkTarget, 'src');
    const symlinkAlias = path.join(h.userDataPath, 'alias-link');
    const symlinkSubAlias = path.join(h.userDataPath, 'alias-sub');
    const danglingAlias = path.join(h.userDataPath, 'alias-dangling');
    const trailingSpaceAlias = path.join(h.userDataPath, 'alias-space ');
    const unverifiableDir = path.join(h.userDataPath, 'unverifiable-dir');
    fs.mkdirSync(symlinkSubTarget, { recursive: true });
    fs.mkdirSync(unverifiableDir, { recursive: true });
    fs.symlinkSync(symlinkTarget, symlinkAlias, process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(symlinkSubTarget, symlinkSubAlias, process.platform === 'win32' ? 'junction' : 'dir');
    if (process.platform !== 'win32') {
      fs.symlinkSync(symlinkTarget, trailingSpaceAlias, 'dir');
      fs.symlinkSync(path.join(h.userDataPath, 'repo', '.cindy-worktrees', 'removed-wt'), danglingAlias, 'dir');
    }
    const racedWorkingDir = '/tmp/plain';
    const realpathOriginal = fsPromises.realpath.bind(fsPromises);
    const realpathSpy = vi.spyOn(fsPromises, 'realpath').mockImplementation(async (target, ...rest) => {
      if (String(target).startsWith(unverifiableDir)) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return realpathOriginal(target, ...rest);
    });
    h.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
      const id = String(params?.[0] ?? '');
      if (sql.includes('FROM sessions s')) {
        if (id === 'clean') return baseRow(id, { workingDir: '/tmp/p' });
        if (id === 'borrowed') return baseRow(id, { workingDir: path.join(borrowedWorktree, 'src') });
        if (id === 'symlinked') return baseRow(id, { workingDir: symlinkAlias });
        if (id === 'symlinked-parent') return baseRow(id, { workingDir: `${symlinkSubAlias}${path.sep}..` });
        if (id === 'symlinked-space') return baseRow(id, { workingDir: trailingSpaceAlias });
        if (id === 'symlinked-dangling') return baseRow(id, { workingDir: danglingAlias });
        if (id === 'symlinked-missing-child') return baseRow(id, { workingDir: path.join(symlinkAlias, 'deleted-sub') });
        if (id === 'unverifiable-fs') return baseRow(id, { workingDir: unverifiableDir });
        if (id === 'raced-borrower' || id === 'raced-symlink') return baseRow(id, { workingDir: racedWorkingDir });
        return baseRow(id);
      }
      if (sql.includes('SELECT role FROM messages')) return { role: 'assistant' };
      return undefined;
    });
    h.query.mockResolvedValue([{ agentMeta: handoffMeta }]);
    const savedSelect = (h.drizzle as { select?: unknown }).select;
    const extractBoundId = (clause: unknown): string => {
      const chunks = (clause as { queryChunks?: Array<{ value?: unknown }> } | null)?.queryChunks;
      const param = chunks?.find((chunk) => typeof chunk?.value === 'string');
      return typeof param?.value === 'string' ? param.value : '';
    };
    const lookupSessionRow = async (id: string) => {
      if (id === 'clean') {
        return [{ workingDir: '/tmp/p', worktreePath: null, remoteHostId: null }];
      }
      if (id === 'unreadable') throw new Error('database unavailable');
      if (id === 'unverifiable-explicit') {
        return [{ workingDir: unverifiableDir, worktreePath: null, remoteHostId: null }];
      }
      if (id === 'raced-borrower') {
        return [{ workingDir: path.join(borrowedWorktree, 'sub'), worktreePath: null, remoteHostId: null }];
      }
      if (id === 'raced-symlink') {
        return [{ workingDir: path.join(symlinkAlias, 'deleted-sub'), worktreePath: null, remoteHostId: null }];
      }
      return [];
    };
    Object.assign(h.drizzle, {
      select: () => ({
        from: () => ({
          where: (clause: unknown) => {
            const run = () => lookupSessionRow(extractBoundId(clause));
            return {
              limit: run,
              then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
                Promise.resolve([]).then(resolve, reject),
            };
          },
        }),
      }),
    });
    h.tx.mockResolvedValueOnce([
      { sessionId: 'clean', title: 'Done', workingDir: '/tmp/p', status: 'archived', workspaceKind: 'project', archivedAt: 2_000 },
    ]);

    const posixOnlyIds = process.platform !== 'win32'
      ? ['symlinked-parent', 'symlinked-space', 'symlinked-dangling']
      : [];
    const inputIds = [
      'clean',
      'borrowed',
      'symlinked',
      ...posixOnlyIds,
      'symlinked-missing-child',
      'unverifiable-fs',
      'raced-borrower',
      'raced-symlink',
      'unreadable',
    ];
    let result: Awaited<ReturnType<typeof archiveSessionsSafely>>;
    try {
      result = await archiveSessionsSafely(inputIds);
      h.tx.mockResolvedValueOnce([
        { sessionId: 'unverifiable-explicit', title: 'Archived', workingDir: unverifiableDir, status: 'archived', workspaceKind: 'project', archivedAt: 3_000 },
      ]);
      await expect(setSessionsStatusInDb(['unverifiable-explicit'], 'archived')).resolves.toEqual([
        { sessionId: 'unverifiable-explicit', title: 'Archived', workingDir: unverifiableDir, status: 'archived' },
      ]);
    } finally {
      realpathSpy.mockRestore();
      Object.assign(h.drizzle, { select: savedSelect });
    }

    expect(result.changed).toEqual([
      { sessionId: 'clean', title: 'Done', workingDir: '/tmp/p', status: 'archived' },
    ]);
    expect(result.skipped).toEqual([
      { sessionId: 'borrowed', reason: 'worktree' },
      { sessionId: 'symlinked', reason: 'worktree' },
      ...(process.platform !== 'win32'
        ? [
            { sessionId: 'symlinked-parent', reason: 'worktree' },
            { sessionId: 'symlinked-space', reason: 'worktree' },
            { sessionId: 'symlinked-dangling', reason: 'unknown' },
          ]
        : []),
      { sessionId: 'symlinked-missing-child', reason: 'worktree' },
      { sessionId: 'unverifiable-fs', reason: 'unknown' },
      { sessionId: 'raced-borrower', reason: 'worktree' },
      { sessionId: 'raced-symlink', reason: 'worktree' },
      { sessionId: 'unreadable', reason: 'unknown' },
    ]);
    for (const skippedId of [
      'borrowed',
      'symlinked',
      ...posixOnlyIds,
      'symlinked-missing-child',
      'unverifiable-fs',
      'raced-borrower',
      'raced-symlink',
      'unreadable',
    ]) {
      expect(h.requestRecycle).not.toHaveBeenCalledWith(skippedId, expect.anything());
    }
    expect(h.tx.mock.calls.filter(([op]) => op === 'sessions.setStatus')).toEqual([
      [
        'sessions.setStatus',
        {
          sessionIds: ['clean'],
          status: 'archived',
          closeSharedTasks: true,
          expectedLocalWorkingDirs: { clean: '/tmp/p' },
        },
      ],
      [
        'sessions.setStatus',
        {
          sessionIds: ['unverifiable-explicit'],
          status: 'archived',
          closeSharedTasks: true,
        },
      ],
    ]);
  });
});
