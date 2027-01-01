import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../localDb/schema.js';

const mocks = vi.hoisted(() => ({
  dbClient: null as {
    drizzle: ReturnType<typeof drizzle>;
    sqlite: Database.Database;
    exec: (sql: string, params: unknown[], beforeCommit?: () => void) => Promise<void>;
  } | null,
  events: [] as string[],
  clearSessionContextInDb: vi.fn(async (sessionId: string, atMs?: number) => {
    mocks.events.push(`db-clear:${sessionId}:${atMs}`);
    const db = mocks.dbClient?.sqlite;
    if (!db || typeof atMs !== 'number') return;
    db.prepare('UPDATE sessions SET cleared_at = MAX(COALESCE(cleared_at, 0), ?), updated_at = MAX(COALESCE(updated_at, 0), ?), sdk_session_id = NULL WHERE id = ?')
      .run(atMs, atMs, sessionId);
  }),
}));

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => mocks.dbClient!,
  getCurrentDbClientSnapshot: () => ({ client: mocks.dbClient!, userId: 'test-user', clientEpoch: 1 }),
}));

vi.mock('../../localDb/ipc/sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../localDb/ipc/sessions.js')>();
  return {
    ...actual,
    clearSessionContextInDb: mocks.clearSessionContextInDb,
  };
});

import { createCompanionCloudHost } from '../host.js';
import { CloudClearRuntimeCoordinator } from '../clearSessionRuntimeCore.js';
import { tryBeginSessionWrite } from '../../maker-ipc/clearSessionBoundary.js';

function createTestDb() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cleared_at INTEGER,
      updated_at INTEGER NOT NULL,
      sdk_session_id TEXT
    );
    CREATE TABLE agent_input_queue_snapshots (
      session_id TEXT PRIMARY KEY,
      items_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const db = drizzle(sqlite, { schema });
  mocks.dbClient = {
    drizzle: db,
    sqlite,
    async exec(sql: string, params: unknown[], beforeCommit?: () => void) {
      beforeCommit?.();
      mocks.events.push('queue-snapshot-clear');
      sqlite.prepare(sql).run(...params);
    },
  };
  return sqlite;
}

describe('createCompanionCloudHost applySessionClearedAt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.events.length = 0;
  });

  it('delegates persistClear inside clearSessionRuntime without issuing a duplicate queue clear', async () => {
    const sqlite = createTestDb();
    try {
      sqlite.prepare('INSERT INTO sessions (id, cleared_at, updated_at, sdk_session_id) VALUES (?, ?, ?, ?)')
        .run('sess-1', 1000, 1000, 'sdk-old');
      sqlite.prepare('INSERT INTO agent_input_queue_snapshots (session_id, items_json, updated_at) VALUES (?, ?, ?)')
        .run('sess-1', JSON.stringify([{ clientId: 'q-new', text: 'newly queued after clear' }]), 5100);

      const clearSessionRuntime = vi.fn(async (
        sessionId: string,
        clearedAtMs: number,
        recheckBoundary: () => Promise<boolean>,
        persistClear: () => Promise<void>,
      ) => {
        mocks.events.push(`runtime-start:${sessionId}:${clearedAtMs}`);
        if (!(await recheckBoundary())) return false;
        await persistClear();
        mocks.events.push(`runtime-seal:${sessionId}:${clearedAtMs}`);
        return true;
      });
      const observeClearBoundary = vi.fn();
      const host = createCompanionCloudHost({
        deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'sess-1',
        rebuildContext: async () => 'rebuilt',
        listDevices: async () => [],
        observeClearBoundary,
        clearSessionRuntime,
      });

      const applied = await host.materializer!.applySessionClearedAt!('sess-1', 5000, { assertCurrent() {} });

      expect(applied).toBe(true);
      expect(observeClearBoundary).not.toHaveBeenCalled();
      expect(mocks.events).toEqual([
        'runtime-start:sess-1:5000',
        'db-clear:sess-1:5000',
        'runtime-seal:sess-1:5000',
      ]);
      expect(sqlite.prepare('SELECT cleared_at, sdk_session_id FROM sessions WHERE id = ?').get('sess-1')).toEqual({
        cleared_at: 5000,
        sdk_session_id: null,
      });
      expect(sqlite.prepare('SELECT COUNT(*) AS c FROM agent_input_queue_snapshots WHERE session_id = ?').get('sess-1')).toEqual({ c: 1 });
    } finally {
      sqlite.close();
    }
  });

  it('leaves sessions.cleared_at untouched when clearSessionRuntime fails before persistClear so retry re-runs cleanup', async () => {
    const sqlite = createTestDb();
    try {
      sqlite.prepare('INSERT INTO sessions (id, cleared_at, updated_at, sdk_session_id) VALUES (?, ?, ?, ?)')
        .run('sess-retry', 1000, 1000, 'sdk-old');

      let failOnce = true;
      const clearSessionRuntime = vi.fn(async (
        _sessionId: string,
        _clearedAtMs: number,
        recheckBoundary: () => Promise<boolean>,
        persistClear: () => Promise<void>,
      ) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('GOAL_CLEAR_TRANSIENT');
        }
        if (!(await recheckBoundary())) return false;
        await persistClear();
        return true;
      });
      const host = createCompanionCloudHost({
        deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'sess-retry',
        rebuildContext: async () => 'rebuilt',
        listDevices: async () => [],
        clearSessionRuntime,
      });

      await expect(
        host.materializer!.applySessionClearedAt!('sess-retry', 5000, { assertCurrent() {} }),
      ).rejects.toThrow('GOAL_CLEAR_TRANSIENT');
      expect(sqlite.prepare('SELECT cleared_at FROM sessions WHERE id = ?').get('sess-retry')).toEqual({ cleared_at: 1000 });
      expect(mocks.clearSessionContextInDb).not.toHaveBeenCalled();

      const retried = await host.materializer!.applySessionClearedAt!('sess-retry', 5000, { assertCurrent() {} });
      expect(retried).toBe(true);
      expect(sqlite.prepare('SELECT cleared_at FROM sessions WHERE id = ?').get('sess-retry')).toEqual({ cleared_at: 5000 });
    } finally {
      sqlite.close();
    }
  });

  it('preserves post-clear queue state when local clear boundary already covers cloud clear', async () => {
    const sqlite = createTestDb();
    try {
      sqlite.prepare('INSERT INTO sessions (id, cleared_at, updated_at, sdk_session_id) VALUES (?, ?, ?, ?)')
        .run('sess-2', 9000, 9000, 'sdk-new');
      sqlite.prepare('INSERT INTO agent_input_queue_snapshots (session_id, items_json, updated_at) VALUES (?, ?, ?)')
        .run('sess-2', JSON.stringify([{ clientId: 'q2', text: 'post-clear queued' }]), 9500);

      const clearSessionRuntime = vi.fn();
      const observeClearBoundary = vi.fn();
      const host = createCompanionCloudHost({
        deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'sess-2',
        rebuildContext: async () => 'rebuilt',
        listDevices: async () => [],
        observeClearBoundary,
        clearSessionRuntime,
      });

      const applied = await host.materializer!.applySessionClearedAt!('sess-2', 5000, { assertCurrent() {} });

      expect(applied).toBe(false);
      expect(mocks.clearSessionContextInDb).not.toHaveBeenCalled();
      expect(clearSessionRuntime).not.toHaveBeenCalled();
      expect(observeClearBoundary).toHaveBeenCalledWith('sess-2', 9000);
      expect(sqlite.prepare('SELECT COUNT(*) AS c FROM agent_input_queue_snapshots WHERE session_id = ?').get('sess-2')).toEqual({ c: 1 });
    } finally {
      sqlite.close();
    }
  });

  it('clears persisted queue snapshot before persisting DB clear when clearSessionRuntime is not provided', async () => {
    const sqlite = createTestDb();
    try {
      sqlite.prepare('INSERT INTO sessions (id, cleared_at, updated_at, sdk_session_id) VALUES (?, ?, ?, ?)')
        .run('sess-3', null, 1000, 'sdk-old');
      sqlite.prepare('INSERT INTO agent_input_queue_snapshots (session_id, items_json, updated_at) VALUES (?, ?, ?)')
        .run('sess-3', JSON.stringify([{ clientId: 'q3', text: 'stale queued' }]), 1000);

      const observeClearBoundary = vi.fn();
      const host = createCompanionCloudHost({
        deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'sess-3',
        rebuildContext: async () => 'rebuilt',
        listDevices: async () => [],
        observeClearBoundary,
      });

      const applied = await host.materializer!.applySessionClearedAt!('sess-3', 7000, { assertCurrent() {} });

      expect(applied).toBe(true);
      expect(observeClearBoundary).toHaveBeenCalledWith('sess-3', 7000);
      expect(mocks.events).toEqual(['queue-snapshot-clear', 'db-clear:sess-3:7000']);
      expect(sqlite.prepare('SELECT COUNT(*) AS c FROM agent_input_queue_snapshots WHERE session_id = ?').get('sess-3')).toEqual({ c: 0 });
    } finally {
      sqlite.close();
    }
  });

  it('aborts older cloud clear when a newer local clear advances sessions.cleared_at during async cleanup', async () => {
    const sqlite = createTestDb();
    try {
      sqlite.prepare('INSERT INTO sessions (id, cleared_at, updated_at, sdk_session_id) VALUES (?, ?, ?, ?)')
        .run('sess-race', 1000, 1000, 'sdk-old');
      const observeClearBoundary = vi.fn();
      const clearSessionRuntime = vi.fn(async (
        sessionId: string,
        _clearedAtMs: number,
        recheckBoundary: () => Promise<boolean>,
        persistClear: () => Promise<void>,
      ) => {
        sqlite.prepare('UPDATE sessions SET cleared_at = 9000, sdk_session_id = ? WHERE id = ?')
          .run('sdk-newer', sessionId);
        if (!(await recheckBoundary())) return false;
        await persistClear();
        return true;
      });
      const host = createCompanionCloudHost({
        deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'sess-race',
        rebuildContext: async () => 'rebuilt',
        listDevices: async () => [],
        observeClearBoundary,
        clearSessionRuntime,
      });

      const applied = await host.materializer!.applySessionClearedAt!('sess-race', 5000, { assertCurrent() {} });

      expect(applied).toBe(false);
      expect(mocks.clearSessionContextInDb).not.toHaveBeenCalled();
      expect(observeClearBoundary).toHaveBeenCalledWith('sess-race', 9000);
      expect(sqlite.prepare('SELECT cleared_at, sdk_session_id FROM sessions WHERE id = ?').get('sess-race')).toEqual({
        cleared_at: 9000,
        sdk_session_id: 'sdk-newer',
      });
    } finally {
      sqlite.close();
    }
  });
});

describe('CloudClearRuntimeCoordinator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.events.length = 0;
  });

  it('does not re-run destructive runtime or goal cleanup when retrying same boundary after persistClear fails', async () => {
    const sqlite = createTestDb();
    try {
      sqlite.prepare('INSERT INTO sessions (id, cleared_at, updated_at, sdk_session_id) VALUES (?, ?, ?, ?)')
        .run('sess-persist-retry', 1000, 1000, 'sdk-old');

      let inMemoryBoundary: number | undefined = 1000;
      let queuedItems: string[] = ['pre-clear-msg'];
      let activeGoal: string | null = 'pre-clear-goal';
      let clearGoalCalls = 0;
      let clearRuntimeCalls = 0;
      let snapshotWaitCalls = 0;
      let persistFailuresRemaining = 1;

      mocks.clearSessionContextInDb.mockImplementation(async (sessionId: string, atMs?: number) => {
        if (persistFailuresRemaining > 0) {
          persistFailuresRemaining -= 1;
          throw new Error('SQLITE_BUSY_TRANSIENT');
        }
        mocks.events.push(`db-clear:${sessionId}:${atMs}`);
        const db = mocks.dbClient?.sqlite;
        if (!db || typeof atMs !== 'number') return;
        db.prepare('UPDATE sessions SET cleared_at = MAX(COALESCE(cleared_at, 0), ?), updated_at = MAX(COALESCE(updated_at, 0), ?), sdk_session_id = NULL WHERE id = ?')
          .run(atMs, atMs, sessionId);
      });

      const coordinator = new CloudClearRuntimeCoordinator({
        getInMemoryClearBoundaryMs: () => inMemoryBoundary,
        confirmClearBoundaryPersisted: (_sid, boundaryMs) => {
          mocks.events.push(`confirm:${boundaryMs}`);
        },
        beginRemoteInputClearGate: () => {},
        endRemoteInputClearGate: () => {},
        clearGoal: async () => {
          clearGoalCalls += 1;
          activeGoal = null;
        },
        clearRuntimeState: (_sid, clearedAtMs) => {
          clearRuntimeCalls += 1;
          inMemoryBoundary = clearedAtMs;
          queuedItems = [];
        },
        awaitQueueSnapshotPersistence: async () => {
          snapshotWaitCalls += 1;
        },
        sealClearBoundary: () => {
          mocks.events.push('seal');
        },
      });

      const host = createCompanionCloudHost({
        deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'sess-persist-retry',
        rebuildContext: async () => 'rebuilt',
        listDevices: async () => [],
        clearSessionRuntime: (sid, atMs, recheck, persist) => coordinator.runCloudClear(sid, atMs, recheck, persist),
      });

      await expect(
        host.materializer!.applySessionClearedAt!('sess-persist-retry', 5000, { assertCurrent() {} }),
      ).rejects.toThrow('SQLITE_BUSY_TRANSIENT');

      expect(clearGoalCalls).toBe(1);
      expect(clearRuntimeCalls).toBe(1);
      expect(snapshotWaitCalls).toBe(1);
      expect(queuedItems).toEqual([]);
      expect(activeGoal).toBeNull();
      expect(coordinator.shouldDeferPendingBoundaryPersist('sess-persist-retry', 5000, 1000)).toBe(false);

      queuedItems.push('post-clear-msg');
      activeGoal = 'post-clear-goal';

      const retried = await host.materializer!.applySessionClearedAt!('sess-persist-retry', 5000, { assertCurrent() {} });
      expect(retried).toBe(true);
      expect(clearGoalCalls).toBe(1);
      expect(clearRuntimeCalls).toBe(1);
      expect(snapshotWaitCalls).toBe(1);
      expect(queuedItems).toEqual(['post-clear-msg']);
      expect(activeGoal).toBe('post-clear-goal');
      expect(sqlite.prepare('SELECT cleared_at FROM sessions WHERE id = ?').get('sess-persist-retry')).toEqual({
        cleared_at: 5000,
      });
    } finally {
      sqlite.close();
    }
  });

  it('defers pending boundary persistence while queue snapshot persistence has not completed', async () => {
    let inMemoryBoundary: number | undefined = 1000;
    const coordinator = new CloudClearRuntimeCoordinator({
      getInMemoryClearBoundaryMs: () => inMemoryBoundary,
      confirmClearBoundaryPersisted: () => {},
      beginRemoteInputClearGate: () => {},
      endRemoteInputClearGate: () => {},
      clearGoal: async () => {},
      clearRuntimeState: (_sid, clearedAtMs) => {
        inMemoryBoundary = clearedAtMs;
      },
      awaitQueueSnapshotPersistence: async () => {
        throw new Error('SNAPSHOT_WRITE_FAILED');
      },
      sealClearBoundary: () => {},
    });

    await expect(
      coordinator.runCloudClear('sess-snap-fail', 5000, async () => true, async () => {}),
    ).rejects.toThrow('SNAPSHOT_WRITE_FAILED');

    expect(coordinator.shouldDeferPendingBoundaryPersist('sess-snap-fail', 5000, 1000)).toBe(true);
    expect(coordinator.shouldDeferPendingBoundaryPersist('sess-snap-fail', 9000, 1000)).toBe(false);
  });

  it('serializes local and cloud clears and checks boundary before clearGoal so stale cloud clears never wipe newer goals', async () => {
    const sqlite = createTestDb();
    try {
      sqlite.prepare('INSERT INTO sessions (id, cleared_at, updated_at, sdk_session_id) VALUES (?, ?, ?, ?)')
        .run('sess-goal-race', 1000, 1000, 'sdk-old');

      let inMemoryBoundary: number | undefined = 1000;
      let activeGoal: string | null = 'old-goal';
      const clearGoalLog: string[] = [];
      let releaseLocalClear!: () => void;
      let notifyLocalEntered!: () => void;
      const localStarted = new Promise<void>((resolve) => {
        notifyLocalEntered = resolve;
      });
      const localGate = new Promise<void>((resolve) => {
        releaseLocalClear = resolve;
      });

      const coordinator = new CloudClearRuntimeCoordinator({
        getInMemoryClearBoundaryMs: () => inMemoryBoundary,
        confirmClearBoundaryPersisted: () => {},
        beginRemoteInputClearGate: () => {},
        endRemoteInputClearGate: () => {},
        clearGoal: async (sid) => {
          clearGoalLog.push(`cloud-clear-goal:${sid}:${activeGoal ?? 'none'}`);
          activeGoal = null;
        },
        clearRuntimeState: (_sid, clearedAtMs) => {
          inMemoryBoundary = clearedAtMs;
        },
        awaitQueueSnapshotPersistence: async () => {},
        sealClearBoundary: () => {},
      });

      const localClearPromise = coordinator.runLocalClear('sess-goal-race', async () => {
        notifyLocalEntered();
        coordinator.noteLocalClear('sess-goal-race', 9000);
        inMemoryBoundary = 9000;
        activeGoal = null;
        await localGate;
        sqlite.prepare('UPDATE sessions SET cleared_at = 9000, sdk_session_id = NULL WHERE id = ?').run('sess-goal-race');
        activeGoal = 'new-goal-after-local-clear';
      });

      await localStarted;

      const staleCloudClearPromise = coordinator.runCloudClear(
        'sess-goal-race',
        5000,
        async () => {
          const row = sqlite.prepare('SELECT cleared_at FROM sessions WHERE id = ?').get('sess-goal-race') as { cleared_at: number };
          return row.cleared_at < 5000;
        },
        async () => {
          throw new Error('stale cloud clear must not persist');
        },
      );

      releaseLocalClear();
      await localClearPromise;
      const applied = await staleCloudClearPromise;

      expect(applied).toBe(false);
      expect(clearGoalLog).toEqual([]);
      expect(activeGoal).toBe('new-goal-after-local-clear');
      expect(sqlite.prepare('SELECT cleared_at FROM sessions WHERE id = ?').get('sess-goal-race')).toEqual({
        cleared_at: 9000,
      });
    } finally {
      sqlite.close();
    }
  });

  it('resumes only unfinished snapshot and db persistence after queue snapshot write failure without wiping post-clear work', async () => {
    const sqlite = createTestDb();
    try {
      sqlite.prepare('INSERT INTO sessions (id, cleared_at, updated_at, sdk_session_id) VALUES (?, ?, ?, ?)')
        .run('sess-snap-retry', 1000, 1000, 'sdk-old');

      let inMemoryBoundary: number | undefined = 1000;
      let queuedItems = ['pre-clear-msg'];
      let activeGoal: string | null = 'pre-clear-goal';
      let clearGoalCalls = 0;
      let clearRuntimeCalls = 0;
      let snapshotWaitCalls = 0;
      let snapshotFailuresRemaining = 1;
      let persistFailuresRemaining = 1;

      mocks.clearSessionContextInDb.mockImplementation(async (sessionId: string, atMs?: number) => {
        if (persistFailuresRemaining > 0) {
          persistFailuresRemaining -= 1;
          throw new Error('SQLITE_BUSY_TRANSIENT');
        }
        const db = mocks.dbClient?.sqlite;
        if (!db || typeof atMs !== 'number') return;
        db.prepare('UPDATE sessions SET cleared_at = MAX(COALESCE(cleared_at, 0), ?), updated_at = MAX(COALESCE(updated_at, 0), ?), sdk_session_id = NULL WHERE id = ?')
          .run(atMs, atMs, sessionId);
      });

      const coordinator = new CloudClearRuntimeCoordinator({
        getInMemoryClearBoundaryMs: () => inMemoryBoundary,
        confirmClearBoundaryPersisted: () => {},
        beginRemoteInputClearGate: () => {},
        endRemoteInputClearGate: () => {},
        clearGoal: async () => {
          clearGoalCalls += 1;
          activeGoal = null;
        },
        clearRuntimeState: (_sid, clearedAtMs) => {
          clearRuntimeCalls += 1;
          inMemoryBoundary = clearedAtMs;
          queuedItems = [];
        },
        awaitQueueSnapshotPersistence: async () => {
          snapshotWaitCalls += 1;
          if (snapshotFailuresRemaining > 0) {
            snapshotFailuresRemaining -= 1;
            throw new Error('SNAPSHOT_WRITE_FAILED');
          }
        },
        sealClearBoundary: () => {},
      });

      const host = createCompanionCloudHost({
        deliverToCanonical: async () => ({ ok: true }),
        ensureCanonicalSession: async () => 'sess-snap-retry',
        rebuildContext: async () => 'rebuilt',
        listDevices: async () => [],
        clearSessionRuntime: (sid, atMs, recheck, persist) => coordinator.runCloudClear(sid, atMs, recheck, persist),
      });

      await expect(
        host.materializer!.applySessionClearedAt!('sess-snap-retry', 5000, { assertCurrent() {} }),
      ).rejects.toThrow('SNAPSHOT_WRITE_FAILED');

      expect(clearGoalCalls).toBe(1);
      expect(clearRuntimeCalls).toBe(1);
      expect(snapshotWaitCalls).toBe(1);
      expect(coordinator.shouldDeferPendingBoundaryPersist('sess-snap-retry', 5000, 1000)).toBe(true);

      queuedItems.push('post-clear-msg');
      activeGoal = 'post-clear-goal';

      await expect(
        host.materializer!.applySessionClearedAt!('sess-snap-retry', 5000, { assertCurrent() {} }),
      ).rejects.toThrow('SQLITE_BUSY_TRANSIENT');

      expect(clearGoalCalls).toBe(1);
      expect(clearRuntimeCalls).toBe(1);
      expect(snapshotWaitCalls).toBe(2);
      expect(queuedItems).toEqual(['post-clear-msg']);
      expect(activeGoal).toBe('post-clear-goal');
      expect(coordinator.shouldDeferPendingBoundaryPersist('sess-snap-retry', 5000, 1000)).toBe(false);

      const retried = await host.materializer!.applySessionClearedAt!('sess-snap-retry', 5000, { assertCurrent() {} });
      expect(retried).toBe(true);
      expect(clearGoalCalls).toBe(1);
      expect(clearRuntimeCalls).toBe(1);
      expect(snapshotWaitCalls).toBe(2);
      expect(queuedItems).toEqual(['post-clear-msg']);
      expect(activeGoal).toBe('post-clear-goal');
      expect(sqlite.prepare('SELECT cleared_at FROM sessions WHERE id = ?').get('sess-snap-retry')).toEqual({
        cleared_at: 5000,
      });
    } finally {
      sqlite.close();
    }
  });

  it('blocks companion handover while a local clear is waiting on the per-session coordinator lock', async () => {
    let releaseCloudGoal!: () => void;
    let notifyCloudGoalEntered!: () => void;
    const cloudGoalEntered = new Promise<void>((resolve) => {
      notifyCloudGoalEntered = resolve;
    });
    const cloudGoalGate = new Promise<void>((resolve) => {
      releaseCloudGoal = resolve;
    });

    const coordinator = new CloudClearRuntimeCoordinator({
      getInMemoryClearBoundaryMs: () => 1000,
      confirmClearBoundaryPersisted: () => {},
      beginRemoteInputClearGate: () => {},
      endRemoteInputClearGate: () => {},
      clearGoal: async () => {
        notifyCloudGoalEntered();
        await cloudGoalGate;
      },
      clearRuntimeState: () => {},
      awaitQueueSnapshotPersistence: async () => {},
      sealClearBoundary: () => {},
    });

    const cloudPromise = coordinator.runCloudClear('sess-handover-fence', 5000, async () => true, async () => {});
    await cloudGoalEntered;

    const releaseClear = tryBeginSessionWrite('sess-handover-fence', 'clear');
    expect(releaseClear).not.toBeNull();
    let localRan = false;
    const localPromise = (async () => {
      try {
        return await coordinator.runLocalClear('sess-handover-fence', async () => {
          localRan = true;
          expect(tryBeginSessionWrite('sess-handover-fence', 'handover')).toBeNull();
        });
      } finally {
        releaseClear!();
      }
    })();

    expect(localRan).toBe(false);
    expect(tryBeginSessionWrite('sess-handover-fence', 'handover')).toBeNull();

    releaseCloudGoal();
    await Promise.all([cloudPromise, localPromise]);

    expect(localRan).toBe(true);
    const handoverAfterClear = tryBeginSessionWrite('sess-handover-fence', 'handover');
    expect(handoverAfterClear).not.toBeNull();
    handoverAfterClear!();
  });
});
