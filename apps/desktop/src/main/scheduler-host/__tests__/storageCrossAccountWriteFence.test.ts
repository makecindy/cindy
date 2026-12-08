import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule, ScheduleRun } from '@cindy/maker-scheduler';

import {
  beginAppSessionBoundary,
  commitVolatileAppSession,
  ownerScopedUserDataPath,
} from '../../appSessionState.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';

const hooks = vi.hoisted(() => ({
  onBeforePruneFeishu: null as null | (() => Promise<void> | void),
  onAfterPruneFeishu: null as null | (() => Promise<void> | void),
  onPruneGroupCalled: null as null | (() => void),
  onInspectFeishuGrant: null as null | (() => void),
  onInspectGroupGrant: null as null | (() => void),
}));

vi.mock('../feishuDeliveryStore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../feishuDeliveryStore.js')>();
  return {
    ...actual,
    inspectScheduleGrant: (id: string) => {
      hooks.onInspectFeishuGrant?.();
      return actual.inspectScheduleGrant(id);
    },
    pruneOrphanScheduleGrants: async (check: () => void, limit?: number) => {
      await hooks.onBeforePruneFeishu?.();
      const result = await actual.pruneOrphanScheduleGrants(check, limit);
      await hooks.onAfterPruneFeishu?.();
      return result;
    },
  };
});

vi.mock('../cindyGroupDeliveryStore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../cindyGroupDeliveryStore.js')>();
  return {
    ...actual,
    inspectGroupScheduleGrant: (id: string) => {
      hooks.onInspectGroupGrant?.();
      return actual.inspectGroupScheduleGrant(id);
    },
    pruneOrphanGroupScheduleGrants: async (check: () => void, limit?: number) => {
      hooks.onPruneGroupCalled?.();
      return actual.pruneOrphanGroupScheduleGrants(check, limit);
    },
  };
});

import { readGroupScheduleGrant, writeGroupScheduleGrant } from '../cindyGroupDeliveryStore.js';
import { writeScheduleGrant } from '../feishuDeliveryStore.js';
import { withScheduleReplyOrigin } from '../replyOrigin.js';
import { scheduleReplyOrigins } from '../replyOrigin.desktop.js';
import { DrizzleScheduleStorage, type SchedulerDrizzleDb } from '../storage.desktop.js';
import { DrizzleScheduleStorage as CoreDrizzleScheduleStorage } from '../storage.js';

const GROUP_A = '10000000-0000-4000-8000-000000000001';
const GROUP_B = '10000000-0000-4000-8000-000000000002';
const FINGERPRINT_64 = 'a'.repeat(64);

function createTestDb() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'Task',
      source TEXT NOT NULL DEFAULT 'desktop',
      status TEXT NOT NULL DEFAULT 'active',
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      working_dir TEXT,
      worktree_path TEXT,
      remote_host_id TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'prompt',
      job_config TEXT,
      execution_mode TEXT NOT NULL DEFAULT 'agent',
      script_config TEXT,
      webhook_trigger TEXT,
      pr_trigger TEXT,
      source TEXT DEFAULT 'user',
      project_config_id TEXT,
      legacy_session_fallback INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'cron',
      cron_expr TEXT NOT NULL,
      timezone TEXT NOT NULL,
      recurring INTEGER NOT NULL DEFAULT 1,
      manual INTEGER NOT NULL DEFAULT 0,
      interval_ms INTEGER,
      agent_kind TEXT NOT NULL,
      model_agent_kind TEXT,
      model_agent_device_id TEXT,
      inherited_project_dir TEXT,
      model TEXT,
      provider_id TEXT,
      agent_device_id TEXT,
      effort TEXT,
      model_group TEXT,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      working_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      use_worktree INTEGER NOT NULL DEFAULT 0,
      target_session_id TEXT,
      persistent_session INTEGER NOT NULL DEFAULT 0,
      silent_when_idle INTEGER NOT NULL DEFAULT 0,
      pre_run_hook_command TEXT,
      pre_run_hook_timeout_ms INTEGER,
      pre_run_plugin_id TEXT,
      primary_host_key TEXT,
      pre_run_plugin_on_failure TEXT,
      skip_log_session_id TEXT,
      notify_desktop INTEGER NOT NULL DEFAULT 1,
      notify_feishu INTEGER NOT NULL DEFAULT 0,
      notify_wecom_group INTEGER NOT NULL DEFAULT 0,
      group_delivery TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      schedule_revision INTEGER NOT NULL DEFAULT 0,
      last_fired_at INTEGER,
      last_finished_at INTEGER,
      next_fire_at INTEGER,
      expire_at INTEGER
    );
    CREATE TABLE schedule_runs (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      session_id TEXT,
      fired_at INTEGER NOT NULL,
      finished_at INTEGER,
      status TEXT NOT NULL,
      error_msg TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      estimated_value_usd REAL NOT NULL DEFAULT 0,
      cost_amount REAL NOT NULL DEFAULT 0,
      estimated_value_amount REAL NOT NULL DEFAULT 0,
      other_estimated_value_amount REAL NOT NULL DEFAULT 0,
      cost_currency TEXT,
      cost_is_approximate INTEGER NOT NULL DEFAULT 0,
      cost_attribution TEXT NOT NULL DEFAULT 'legacy',
      result_text TEXT,
      pre_run_hook_result TEXT,
      trigger_source TEXT,
      mr_observation TEXT,
      read_at INTEGER,
      heartbeat_at INTEGER
    );
  `);
  const db = drizzle(sqlite, { schema }) as unknown as SchedulerDrizzleDb;
  return { sqlite, db };
}

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'same-id',
    scheduleRevision: 0,
    name: 'Watch PR',
    prompt: 'check',
    jobType: 'prompt',
    source: 'user',
    kind: 'cron',
    cronExpr: '*/5 * * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    executionMode: 'agent',
    workspaceKind: 'project',
    useWorktree: false,
    targetSessionId: 'task-a',
    persistentSession: false,
    silentWhenIdle: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeRun(overrides: Partial<ScheduleRun> = {}): ScheduleRun {
  return {
    id: 'run-a-1',
    scheduleId: 'same-id',
    firedAt: 1_700_000_100_000,
    status: 'running',
    costUsd: 0,
    estimatedValueUsd: 0,
    costAttribution: 'unavailable',
    ...overrides,
  };
}

describe('DrizzleScheduleStorage cross-account write fencing', () => {
  let tmpDir: string;
  let previousUserDataDir: string;
  let ownerA: ReturnType<typeof createTestDb>;
  let ownerB: ReturnType<typeof createTestDb>;
  let activeDb: SchedulerDrizzleDb;
  let sharedStorage: DrizzleScheduleStorage;

  function activateAccount(accountId: 'owner-a' | 'owner-b', db: SchedulerDrizzleDb): void {
    activeDb = db;
    commitVolatileAppSession('cloud', accountId);
    setCurrentDbClient({ drizzle: db } as unknown as DbClient, accountId);
  }

  async function armPendingSweepOnSharedStorage(): Promise<void> {
    activateAccount('owner-a', ownerA.db);
    await sharedStorage.insert(makeSchedule({ id: 'seed-sweep', targetSessionId: 'task-a' }));
    const grantsFile = ownerScopedUserDataPath('scheduled-feishu-grants.json');
    await fs.mkdir(path.dirname(grantsFile), { recursive: true });
    await fs.writeFile(grantsFile, '{invalid-json');
    await sharedStorage.delete('seed-sweep');
    await fs.rm(grantsFile, { force: true });
  }

  beforeEach(async () => {
    hooks.onBeforePruneFeishu = null;
    hooks.onAfterPruneFeishu = null;
    hooks.onPruneGroupCalled = null;
    hooks.onInspectFeishuGrant = null;
    hooks.onInspectGroupGrant = null;
    previousUserDataDir = getUserDataDir();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-schedule-fence-'));
    configureUserDataDir(tmpDir);
    ownerA = createTestDb();
    ownerB = createTestDb();
    ownerA.sqlite.exec("INSERT INTO sessions (id, title) VALUES ('task-a', 'Task A'), ('task-a-2', 'Task A2')");
    ownerB.sqlite.exec("INSERT INTO sessions (id, title) VALUES ('task-b', 'Task B')");
    activeDb = ownerA.db;
    sharedStorage = new DrizzleScheduleStorage(() => activeDb);
  });

  afterEach(async () => {
    hooks.onBeforePruneFeishu = null;
    hooks.onAfterPruneFeishu = null;
    hooks.onPruneGroupCalled = null;
    hooks.onInspectFeishuGrant = null;
    hooks.onInspectGroupGrant = null;
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out');
    configureUserDataDir(previousUserDataDir);
    ownerA.sqlite.close();
    ownerB.sqlite.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('does not overwrite account B reply-origin to pending when account switches A->B during update sweepOrphanGrants', async () => {
    activateAccount('owner-b', ownerB.db);
    await withScheduleReplyOrigin(
      { targetSessionId: 'task-b', request: { sessionId: 'task-b', clientId: 'client-b' } },
      () => sharedStorage.insert(makeSchedule({ id: 'same-id', targetSessionId: 'task-b' })),
    );
    expect(await scheduleReplyOrigins.read('same-id', 'task-b')).toEqual({
      sessionId: 'task-b',
      clientId: 'client-b',
    });

    activateAccount('owner-a', ownerA.db);
    await sharedStorage.insert(makeSchedule({ id: 'same-id', targetSessionId: 'task-a' }));
    await armPendingSweepOnSharedStorage();

    hooks.onAfterPruneFeishu = () => {
      activateAccount('owner-b', ownerB.db);
    };

    await expect(
      sharedStorage.update('same-id', { targetSessionId: 'task-a-2' }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');

    activateAccount('owner-b', ownerB.db);
    expect(await scheduleReplyOrigins.read('same-id', 'task-b')).toEqual({
      sessionId: 'task-b',
      clientId: 'client-b',
    });
    expect((await sharedStorage.get('same-id'))?.targetSessionId).toBe('task-b');

    activateAccount('owner-a', ownerA.db);
    expect((await sharedStorage.get('same-id'))?.targetSessionId).toBe('task-a');
  });

  it('does not overwrite account B reply-origin during insert when account switches A->B during sweepOrphanGrants', async () => {
    activateAccount('owner-b', ownerB.db);
    await withScheduleReplyOrigin(
      { targetSessionId: 'task-b', request: { sessionId: 'task-b', clientId: 'client-b' } },
      () => sharedStorage.insert(makeSchedule({ id: 'same-id', targetSessionId: 'task-b' })),
    );

    await armPendingSweepOnSharedStorage();
    hooks.onAfterPruneFeishu = () => {
      activateAccount('owner-b', ownerB.db);
    };

    await expect(
      withScheduleReplyOrigin(
        { targetSessionId: 'task-a', request: { sessionId: 'task-a', clientId: 'client-a' } },
        () => sharedStorage.insert(makeSchedule({ id: 'same-id', targetSessionId: 'task-a' })),
      ),
    ).rejects.toThrow('[PRECONDITION_FAILED]');

    activateAccount('owner-b', ownerB.db);
    expect(await scheduleReplyOrigins.read('same-id', 'task-b')).toEqual({
      sessionId: 'task-b',
      clientId: 'client-b',
    });
    activateAccount('owner-a', ownerA.db);
    expect(await sharedStorage.get('same-id')).toBeNull();
  });

  it('does not revoke account B group schedule grant when account switches A->B during update sweepOrphanGrants', async () => {
    activateAccount('owner-b', ownerB.db);
    await sharedStorage.insert(
      makeSchedule({
        id: 'same-id',
        targetSessionId: 'task-b',
        groupDelivery: { groupId: GROUP_B, sender: 'assistant' },
      }),
    );
    await writeGroupScheduleGrant('same-id', FINGERPRINT_64, () => {});
    expect(readGroupScheduleGrant('same-id')?.fingerprint).toBe(FINGERPRINT_64);

    activateAccount('owner-a', ownerA.db);
    await sharedStorage.insert(
      makeSchedule({
        id: 'same-id',
        targetSessionId: 'task-a',
        groupDelivery: { groupId: GROUP_A, sender: 'assistant' },
      }),
    );
    await armPendingSweepOnSharedStorage();

    hooks.onAfterPruneFeishu = () => {
      activateAccount('owner-b', ownerB.db);
    };

    await expect(
      sharedStorage.update('same-id', {
        groupDelivery: { groupId: GROUP_B, sender: 'assistant' },
      }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');

    activateAccount('owner-b', ownerB.db);
    expect(readGroupScheduleGrant('same-id')?.fingerprint).toBe(FINGERPRINT_64);
    expect((await sharedStorage.get('same-id'))?.groupDelivery).toEqual({
      groupId: GROUP_B,
      sender: 'assistant',
    });

    activateAccount('owner-a', ownerA.db);
    expect((await sharedStorage.get('same-id'))?.groupDelivery).toEqual({
      groupId: GROUP_A,
      sender: 'assistant',
    });
  });

  it('rejects Desktop insertRun without inserting into account B DB when account switches A->B during sweepOrphanGrants', async () => {
    activateAccount('owner-b', ownerB.db);
    await sharedStorage.insert(makeSchedule({ id: 'same-id', targetSessionId: 'task-b' }));

    activateAccount('owner-a', ownerA.db);
    await sharedStorage.insert(makeSchedule({ id: 'same-id', targetSessionId: 'task-a' }));
    await armPendingSweepOnSharedStorage();

    hooks.onAfterPruneFeishu = () => {
      activateAccount('owner-b', ownerB.db);
    };

    await expect(sharedStorage.insertRun(makeRun({ id: 'run-cross-1', scheduleId: 'same-id' })))
      .rejects.toThrow('[PRECONDITION_FAILED]');

    const countB = ownerB.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get() as { n: number };
    const countA = ownerA.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get() as { n: number };
    expect(countB.n).toBe(0);
    expect(countA.n).toBe(0);
  });

  it('rejects reply-origin staging when same-account DB client is replaced while queued in replyOrigin serialize', async () => {
    const ownerA2 = createTestDb();
    try {
      activateAccount('owner-a', ownerA.db);
      await withScheduleReplyOrigin(
        { targetSessionId: 'task-a', request: { sessionId: 'task-a', clientId: 'client-a-orig' } },
        () => sharedStorage.insert(makeSchedule({ id: 'same-id', targetSessionId: 'task-a' })),
      );
      expect(await scheduleReplyOrigins.read('same-id', 'task-a')).toEqual({
        sessionId: 'task-a',
        clientId: 'client-a-orig',
      });

      const originalOpen = fs.open;
      let blockedFirst = false;
      const blocker = Promise.withResolvers<void>();
      const enteredOpen = Promise.withResolvers<void>();
      const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
        if (!blockedFirst && String(args[0]).includes('scheduler-reply-origins')) {
          blockedFirst = true;
          enteredOpen.resolve();
          await blocker.promise;
        }
        return originalOpen(...args);
      }) as typeof fs.open);

      const enteredSecondPrepare = Promise.withResolvers<void>();
      const origPrepare = scheduleReplyOrigins.prepare.bind(scheduleReplyOrigins);
      let prepareCalls = 0;
      const prepareSpy = vi.spyOn(scheduleReplyOrigins, 'prepare').mockImplementation((...args) => {
        prepareCalls += 1;
        if (prepareCalls === 2) enteredSecondPrepare.resolve();
        return origPrepare(...args);
      });

      try {
        const queuedAhead = withScheduleReplyOrigin(
          { targetSessionId: 'task-a', request: { sessionId: 'task-a', clientId: 'client-other' } },
          () => scheduleReplyOrigins.prepare('other-schedule', 'task-a'),
        );
        await enteredOpen.promise;

        const racedUpdate = withScheduleReplyOrigin(
          { targetSessionId: 'task-a-2', request: { sessionId: 'task-a-2', clientId: 'client-a-new' } },
          () => sharedStorage.update('same-id', { targetSessionId: 'task-a-2' }),
        );
        const racedOutcome = racedUpdate.then(
          () => null,
          (error: unknown) => error,
        );

        await enteredSecondPrepare.promise;
        activeDb = ownerA2.db;
        setCurrentDbClient({ drizzle: ownerA2.db } as unknown as DbClient, 'owner-a');
        blocker.resolve();

        await queuedAhead;
        const racedError = await racedOutcome;
        expect(racedError).toBeInstanceOf(Error);
        expect((racedError as Error).message).toContain('[PRECONDITION_FAILED]');
      } finally {
        prepareSpy.mockRestore();
        openSpy.mockRestore();
      }

      expect(await scheduleReplyOrigins.read('same-id', 'task-a')).toEqual({
        sessionId: 'task-a',
        clientId: 'client-a-orig',
      });
      expect((await new CoreDrizzleScheduleStorage(() => ownerA.db, () => {}).get('same-id'))?.targetSessionId).toBe('task-a');
    } finally {
      ownerA2.sqlite.close();
    }
  });

  it('isolates non-owned or null-client storage from active-owner sidecars and rejects explicit sidecar writes', async () => {
    activateAccount('owner-b', ownerB.db);
    await withScheduleReplyOrigin(
      { targetSessionId: 'task-b', request: { sessionId: 'task-b', clientId: 'client-b' } },
      () => sharedStorage.insert(
        makeSchedule({
          id: 'same-id',
          targetSessionId: 'task-b',
          groupDelivery: { groupId: GROUP_B, sender: 'assistant' },
        }),
      ),
    );
    await writeGroupScheduleGrant('same-id', FINGERPRINT_64, () => {});

    const isolatedA = new DrizzleScheduleStorage(() => ownerA.db);
    await isolatedA.insert(makeSchedule({ id: 'same-id', targetSessionId: 'task-a' }));

    await isolatedA.update('same-id', { targetSessionId: 'task-a-2' });
    expect(await scheduleReplyOrigins.read('same-id', 'task-b')).toEqual({
      sessionId: 'task-b',
      clientId: 'client-b',
    });

    await expect(
      withScheduleReplyOrigin(
        { targetSessionId: 'task-a', request: { sessionId: 'task-a', clientId: 'client-a' } },
        () => isolatedA.update('same-id', { targetSessionId: 'task-a' }),
      ),
    ).rejects.toThrow('[PRECONDITION_FAILED]');

    await expect(
      isolatedA.update('same-id', { groupDelivery: { groupId: GROUP_A, sender: 'assistant' } }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(readGroupScheduleGrant('same-id')?.fingerprint).toBe(FINGERPRINT_64);

    clearCurrentDbClient();
    await isolatedA.update('same-id', { targetSessionId: 'task-a' });
    expect(await scheduleReplyOrigins.read('same-id', 'task-b')).toEqual({
      sessionId: 'task-b',
      clientId: 'client-b',
    });

    await expect(
      withScheduleReplyOrigin(
        { targetSessionId: 'task-a-2', request: { sessionId: 'task-a-2', clientId: 'client-a' } },
        () => isolatedA.update('same-id', { targetSessionId: 'task-a-2' }),
      ),
    ).rejects.toThrow('[PRECONDITION_FAILED]');

    await expect(
      isolatedA.update('same-id', { groupDelivery: { groupId: GROUP_A, sender: 'assistant' } }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(readGroupScheduleGrant('same-id')?.fingerprint).toBe(FINGERPRINT_64);
  });

  it('rejects writes unconditionally while an app session boundary is pending even when currentDbClient is null', async () => {
    clearCurrentDbClient();
    const isolatedA = new DrizzleScheduleStorage(() => ownerA.db);
    await isolatedA.insert(makeSchedule({ id: 'boundary-sch', targetSessionId: 'task-a' }));

    const endBoundary = beginAppSessionBoundary();
    try {
      await expect(isolatedA.update('boundary-sch', { prompt: 'blocked' })).rejects.toThrow('[PRECONDITION_FAILED]');
      await expect(isolatedA.insertRun(makeRun({ id: 'boundary-run', scheduleId: 'boundary-sch' })))
        .rejects.toThrow('[PRECONDITION_FAILED]');
    } finally {
      endBoundary();
    }
  });

  it('rechecks admission between Feishu and group orphan prunes and before post-delete grant inspection', async () => {
    activateAccount('owner-a', ownerA.db);
    await sharedStorage.insert(makeSchedule({ id: 'del-sch', targetSessionId: 'task-a' }));
    await writeScheduleGrant('orphan-a', FINGERPRINT_64, () => {});
    await armPendingSweepOnSharedStorage();

    let groupPruneInvoked = false;
    hooks.onAfterPruneFeishu = () => {
      activateAccount('owner-b', ownerB.db);
    };
    hooks.onPruneGroupCalled = () => {
      groupPruneInvoked = true;
    };

    await expect(sharedStorage.update('del-sch', { prompt: 'stale' })).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(groupPruneInvoked).toBe(false);

    hooks.onAfterPruneFeishu = null;
    hooks.onPruneGroupCalled = null;
    activateAccount('owner-a', ownerA.db);
    let inspectedAfterSwitch = false;
    const origDelete = CoreDrizzleScheduleStorage.prototype.delete;
    const deleteSpy = vi.spyOn(CoreDrizzleScheduleStorage.prototype, 'delete').mockImplementationOnce(async function (this: CoreDrizzleScheduleStorage, id: string) {
      await origDelete.call(this, id);
      activateAccount('owner-b', ownerB.db);
    });
    hooks.onInspectFeishuGrant = () => { inspectedAfterSwitch = true; };
    hooks.onInspectGroupGrant = () => { inspectedAfterSwitch = true; };
    try {
      await sharedStorage.delete('del-sch');
    } finally {
      deleteSpy.mockRestore();
    }
    expect(inspectedAfterSwitch).toBe(false);
  });
});
