import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory';
import { runMigrationReplay } from '../../localDb/migrationRunner';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy';
import type { DbTransport, WorkerMessage } from '../../localDb/client/DbTransport';

import { Scheduler, RUN_HEARTBEAT_INTERVAL_MS, type Schedule, type ScheduleRun } from '@cindy/maker-scheduler';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import * as schema from '../../localDb/schema';
import { buildDbWorkerBundle, createMigratedSmokeDb } from '../../localDb/__tests__/dbWorkerTestUtils';
import { sanitizeSqlFingerprint, WorkerThreadTransport } from '../../localDb/client/WorkerThreadTransport';
import { createDbClient } from '../../localDb/client/DbClient';
import type { DbClient } from '../../localDb/client/DbClient';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import { applyAgentSwitchToSessionRowWithPorts } from '../../localDb/agentSwitchRows';
import { recordScheduleRunCostDirect, applyScheduleRunCostMetaChange } from '../runCostLedger';
import {
  COMPACT_SIDEBAR_INDEX_ERROR_MSG_MAX_CHARS,
  COMPACT_SIDEBAR_INDEX_RECENT_ARCHIVED_LIMIT,
  DrizzleScheduleStorage as CoreDrizzleScheduleStorage,
  type ScheduleSidebarIndexRun,
} from '../storage';
import { isMissedOnceRunId } from '@cindy/maker-shared/schedule-model';
import { buildOnceScheduleTiming } from '@cindy/maker-shared/schedule-form';
import { projectScheduleSidebarIndex } from '../../../renderer/features/scheduler/lib/projectScheduleSidebarIndex';
import { updateScheduleOnDevice } from '../../../renderer/features/scheduler/lib/schedulerTransport';
import { createScheduleOperations, settleMovedSchedule } from '../../maker-ipc/scheduleOperationsCore';
import { DrizzleScheduleStorage, type SchedulerDrizzleDb } from '../storage.desktop';
import { failureRecoveredSql, scheduleUnreadSessionStatus } from '../scheduleUnread.js';
import { queryAutoRunTimings } from '../../localDb/autoRunTimings';
import { installScheduleIndexWriteCounters } from '../../localDb/scheduleIndexWrites';

function actualMoneyFromLegacyUsd(amountUsd: number) {
  return {
    amount: expect.closeTo(amountUsd, 10),
    currency: 'USD' as const,
    approximate: false,
    kind: 'actual-cost' as const,
  };
}

function estimatedMoneyFromLegacyUsd(amountUsd: number) {
  return {
    amount: expect.closeTo(amountUsd, 10),
    currency: 'USD' as const,
    approximate: true,
    kind: 'value-estimate' as const,
    estimateReasons: ['subscription-value'] as const,
  };
}

const ZERO_ACTUAL_MONEY = {
  amount: 0,
  currency: 'USD' as const,
  approximate: false,
  kind: 'actual-cost' as const,
};

const ZERO_ESTIMATED_MONEY = {
  amount: 0,
  currency: 'USD' as const,
  approximate: true,
  kind: 'value-estimate' as const,
  estimateReasons: ['subscription-value'] as const,
};

function baseSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sch-1',
    scheduleRevision: 0,
    name: 'daily standup',
    prompt: '/standup',
    jobType: 'prompt',
    jobConfig: undefined,
    source: 'user',
    projectConfigId: undefined,
    kind: 'cron',
    cronExpr: '0 9 * * 1-5',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    intervalMs: undefined,
    agentKind: 'claude-code',
    executionMode: 'agent',
    scriptConfig: undefined,
    fastMode: false,
    workspaceKind: 'project',
    useWorktree: false,
    persistentSession: false,
    silentWhenIdle: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastFinishedAt: undefined,
    nextFireAt: 1_700_000_060_000,
    ...overrides,
  };
}

const SCHEDULER_DDL = [
  `
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'desktop',
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      model TEXT,
      provider_id TEXT,
      sdk_session_id TEXT,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      agent_device_id TEXT,
      effort TEXT,
      fast_mode INTEGER,
      scheduled_model_baseline TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      working_dir TEXT,
      user_send_at INTEGER,
      active_turn_started_at INTEGER,
      last_turn_ended_at INTEGER,
      last_turn_inbox_policy TEXT,
      cleared_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL,
      total_cost_usd_is_approximate INTEGER DEFAULT 0,
      total_cost_amount REAL NOT NULL DEFAULT 0,
      total_cost_currency TEXT,
      total_cost_is_approximate INTEGER NOT NULL DEFAULT 0
    )
  `,
  `
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    )
  `,
  `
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
      target_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      persistent_session INTEGER NOT NULL DEFAULT 0,
      silent_when_idle INTEGER NOT NULL DEFAULT 0,
      pre_run_hook_command TEXT,
      pre_run_hook_timeout_ms INTEGER,
      pre_run_plugin_id TEXT,
      primary_host_key TEXT,
      pre_run_plugin_on_failure TEXT,
      skip_log_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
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
    )
  `,
  'CREATE INDEX idx_schedules_active_next ON schedules(status, next_fire_at)',
  'CREATE INDEX idx_schedules_target_session ON schedules(target_session_id)',
  `
    CREATE TABLE schedule_runs (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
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
    )
  `,
  'CREATE INDEX idx_schedule_runs_schedule ON schedule_runs(schedule_id, fired_at)',
  'CREATE INDEX idx_schedule_runs_session_latest ON schedule_runs(session_id, fired_at, id) WHERE session_id IS NOT NULL',
  `CREATE INDEX idx_schedule_runs_unread_terminal ON schedule_runs(schedule_id, status, fired_at)
    WHERE read_at IS NULL AND status IN ('success', 'failed', 'aborted', 'interrupted')`,
  `
    CREATE TABLE schedule_session_latest_runs (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL UNIQUE REFERENCES schedule_runs(id) ON DELETE CASCADE,
      fired_at INTEGER NOT NULL
    )
  `,
  `
    CREATE TRIGGER schedule_session_latest_run_insert
    AFTER INSERT ON schedule_runs
    WHEN NEW.session_id IS NOT NULL
    BEGIN
      INSERT INTO schedule_session_latest_runs (session_id, run_id, fired_at)
      VALUES (NEW.session_id, NEW.id, NEW.fired_at)
      ON CONFLICT(session_id) DO UPDATE SET
        run_id = excluded.run_id,
        fired_at = excluded.fired_at
      WHERE excluded.fired_at > schedule_session_latest_runs.fired_at
        OR (excluded.fired_at = schedule_session_latest_runs.fired_at
          AND excluded.run_id > schedule_session_latest_runs.run_id);
    END
  `,
  `
    CREATE TRIGGER schedule_session_latest_run_delete
    AFTER DELETE ON schedule_runs
    WHEN OLD.session_id IS NOT NULL
    BEGIN
      DELETE FROM schedule_session_latest_runs
      WHERE session_id = OLD.session_id AND run_id = OLD.id;
      INSERT INTO schedule_session_latest_runs (session_id, run_id, fired_at)
      SELECT OLD.session_id, id, fired_at
      FROM schedule_runs
      WHERE session_id = OLD.session_id
      ORDER BY fired_at DESC, id DESC
      LIMIT 1
      ON CONFLICT(session_id) DO UPDATE SET
        run_id = excluded.run_id,
        fired_at = excluded.fired_at;
    END
  `,
  `
    CREATE TRIGGER schedule_session_latest_run_update
    AFTER UPDATE OF session_id, fired_at ON schedule_runs
    BEGIN
      DELETE FROM schedule_session_latest_runs
      WHERE session_id = OLD.session_id AND run_id = OLD.id;
      INSERT INTO schedule_session_latest_runs (session_id, run_id, fired_at)
      SELECT OLD.session_id, id, fired_at
      FROM schedule_runs
      WHERE OLD.session_id IS NOT NULL AND session_id = OLD.session_id
      ORDER BY fired_at DESC, id DESC
      LIMIT 1
      ON CONFLICT(session_id) DO UPDATE SET
        run_id = excluded.run_id,
        fired_at = excluded.fired_at;
      INSERT INTO schedule_session_latest_runs (session_id, run_id, fired_at)
      SELECT NEW.session_id, NEW.id, NEW.fired_at
      WHERE NEW.session_id IS NOT NULL
      ON CONFLICT(session_id) DO UPDATE SET
        run_id = excluded.run_id,
        fired_at = excluded.fired_at
      WHERE excluded.fired_at > schedule_session_latest_runs.fired_at
        OR (excluded.fired_at = schedule_session_latest_runs.fired_at
          AND excluded.run_id > schedule_session_latest_runs.run_id);
    END
  `,
];

function createStorageHarness(queries?: { query: string; params: unknown[] }[], dbPath = ':memory:', groupExists?: (id: string) => boolean) {
  const sqlite = new Database(dbPath);
  sqlite.pragma('foreign_keys = ON');
  for (const statement of SCHEDULER_DDL) sqlite.exec(statement);

  const db = drizzle(sqlite, {
    schema,
    logger: queries ? { logQuery: (query, params) => queries.push({ query, params }) } : undefined,
  }) as SchedulerDrizzleDb;
  return {
    close: () => sqlite.close(),
    sqlite,
    db,
    storage: new DrizzleScheduleStorage(() => db, groupExists),
  };
}

it('keeps on-time SQLite run bytes unchanged and adds a plain note only for a sleep catch-up', async () => {
  const plannedAt = Date.parse('2026-12-14T14:05:00Z');
  const resultText = '原始结果  \n第二行';
  const note = 'Catch-up after sleep. Originally scheduled for 2026-12-14 14:05:00 UTC.';
  const run = async (canTick?: ConstructorParameters<typeof Scheduler>[0]['canTick'], lateMs = 0) => {
    const h = createStorageHarness();
    let now = plannedAt - 60_000;
    const scheduler = new Scheduler({
      canTick, storage: h.storage, clock: { now: () => now }, suspendGapMs: 0, generateId: () => 'run-id',
      runner: { fire: async () => ({ sessionId: '', resultText }) },
    });
    try {
      await h.storage.insert(baseSchedule({ cronExpr: '* * * * *', timezone: 'UTC',
        createdAt: now, updatedAt: now, nextFireAt: plannedAt,
      }));
      await scheduler.start();
      now = plannedAt + lateMs;
      await scheduler.tick();
      return h.sqlite.prepare('SELECT * FROM schedule_runs').get();
    } finally {
      await scheduler.stop();
      h.close();
    }
  };
  const baseline = await run();
  expect(baseline).toMatchObject({ status: 'success', result_text: resultText, error_msg: null });
  expect(await run(() => true)).toEqual(baseline);
  const backgroundDelay = await run(() => true, 180_000);
  expect(backgroundDelay).toMatchObject({ result_text: resultText, fired_at: plannedAt + 180_000 });
  expect(await run(due => due ? 'sleep-catch-up' : true, 180_000)).toEqual({
    ...(backgroundDelay as object), result_text: resultText + '\n\n' + note,
  });
});

it('bounds timed-out replans and restores a claimed interval through the worker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scheduler-replan-'));
  const dbPath = join(dir, 'scheduler.db');
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const posted = new Set<number>();
  const writeIds = new Set<number>();
  const workerReplies = new Map<number, boolean>();
  let envelopePeak = 0;
  const portPost = Worker.prototype.postMessage;
  const observePost = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, req, transfers) {
    if (req.startState) {
      if (!posted.size) this.on('message', (msg: WorkerMessage) => {
        if ('id' in msg && posted.has(msg.id)) workerReplies.set(msg.id, msg.ok);
      });
      posted.add(req.id);
      if (/^update /i.test(req.args.sql)) writeIds.add(req.id);
      envelopePeak = Math.max(envelopePeak, posted.size - workerReplies.size);
    }
    return portPost.call(this, req, transfers);
  });
  let transport: WorkerThreadTransport | undefined;
  let scheduler: Scheduler | undefined;
  try {
    await buildDbWorkerBundle(join(dir, 'bundle'));
    createMigratedSmokeDb(dbPath);
    const h = createStorageHarness(undefined, dbPath);
    let now = Date.now();
    try {
      await h.storage.insert(baseSchedule({ createdAt: now, updatedAt: now, intervalMs: 60_000, nextFireAt: now + 60_000 }));
    } finally { h.close(); }
    transport = new WorkerThreadTransport({
      dbPath, drizzleDir: dir, rpcTimeoutMs: 500,
      workerScriptPath: join(__dirname, 'fixtures/gated-replan-worker.cjs'),
      betterSqliteModulePath: join(__dirname, 'fixtures/replan-sqlite.cjs'),
    });
    const db = createDrizzleProxy(transport);
    const storage = new DrizzleScheduleStorage(() => db);
    const arrivals = Array.from({ length: 6 }, () => Promise.withResolvers<void>());
    const entered: number[] = [];
    const finished: number[] = [];
    const sqlStarts: number[] = [];
    const timedOut: number[] = [];
    const cancelled = new Set<number>();
    const lateReplies: { id: number; ok?: boolean }[] = [];
    let peak = 0;
    transport.on('log', ({ scope, payload }) => {
      const e = payload as { event: string; id: number; ok?: boolean; nextFireAt: number; cancelledBeforeStart?: boolean };
      if (scope === 'replan-test' && e.event === 'sqlite-start') sqlStarts.push(e.nextFireAt);
      if (scope === 'replan-test' && e.event === 'entered') {
        arrivals[entered.length]?.resolve();
        entered.push(e.id);
        peak = Math.max(peak, entered.length - cancelled.size - finished.length);
      }
      if (scope === 'db-rpc' && e.event === 'rpc.lateReply' && timedOut.includes(e.id)) {
        lateReplies.push({ id: e.id, ok: e.ok });
      }
      if (scope === 'replan-test' && e.event === 'finished') finished.push(e.id);
      if (scope === 'db-rpc' && e.event === 'rpc.timeout' && entered.includes(e.id)) {
        timedOut.push(e.id);
        if (e.cancelledBeforeStart) cancelled.add(e.id);
      }
    });
    const retryErrors: string[] = [];
    const fire = vi.fn(() => new Promise<never>(() => {}));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    scheduler = new Scheduler({
      storage, runner: { fire }, clock: { now: () => now },
      logger: { warn(message, meta) {
        if (message.includes('replan after stalled run failed')) retryErrors.push((meta as { error: string }).error);
      } },
      tickIntervalMs: 3_600_000, runStallMs: 1, runStallAbortGraceMs: 1, suspendGapMs: 0,
    });
    await scheduler.start();
    now = (await storage.get('sch-1'))!.nextFireAt!;
    void scheduler.tick();
    await vi.waitFor(() => expect(fire).toHaveBeenCalledOnce());
    expect((await storage.get('sch-1'))?.nextFireAt).toBeUndefined();
    await transport.send('armReplans');
    for (let beat = 0; beat < 2; beat++) {
      now += RUN_HEARTBEAT_INTERVAL_MS;
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await storage.listActive();
    }
    let retry: Promise<void> | undefined;
    for (let attempt = 1; attempt <= 5; attempt++) {
      await arrivals[attempt - 1].promise;
      await vi.advanceTimersByTimeAsync(500);
      await retry;
      expect(timedOut).toEqual(entered.slice(0, attempt));
      expect(timedOut).toHaveLength(attempt);
      expect(retryErrors[attempt - 1]).toContain(`RPC timeout: op="rawAll" id=${timedOut[attempt - 1]} `);
      expect((await storage.listActive())[0].nextFireAt).toBeUndefined();
      now += 30_000;
      if (attempt < 5) retry = scheduler.tick();
    }
    for (let probe = 0; probe < 2; probe++) {
      await scheduler.tick();
      expect(entered).toHaveLength(5);
      expect(posted.size - workerReplies.size).toBe(5);
    }
    expect(sqlStarts).toEqual([]);
    await transport.send('releaseReplans', { count: 1 });
    await transport.send('blockWorker', { gate });
    const beforeRead = posted.size;
    retry = scheduler.tick();
    await vi.waitFor(() => expect(posted.size).toBe(beforeRead + 1));
    await vi.advanceTimersByTimeAsync(500);
    await retry;
    const overBudget = scheduler.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(posted.size).toBe(beforeRead + 1);
    await overBudget;
    expect(retryErrors.at(-1)).toContain('replan RPC limit reached');
    expect(posted.size - workerReplies.size).toBe(5);
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    await storage.listActive();
    await scheduler.tick();
    expect(entered).toHaveLength(6);
    await vi.waitFor(() => expect(finished).toEqual([entered[5]]));
    expect(peak).toBe(1);
    expect(envelopePeak).toBe(5);
    expect(sqlStarts).toEqual([now + 60_000]);
    expect((await storage.get('sch-1'))?.nextFireAt).toBe(now + 60_000);
    await transport.send('releaseReplans');
    expect(lateReplies).toEqual(timedOut.map(id => ({ id, ok: false })));
    expect([...writeIds]).toEqual(entered);
    expect(workerReplies.size).toBe(posted.size);
    expect(sqlStarts).toEqual([now + 60_000]);
    expect((await storage.get('sch-1'))?.nextFireAt).toBe(now + 60_000);
  } finally {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    observePost.mockRestore();
    await scheduler?.stop();
    vi.useRealTimers();
    await transport?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['late write', 'pause/resume'] as const)('preserves the shared cron slot after %s', async scenario => {
  const dir = mkdtempSync(join(tmpdir(), 'scheduler-replan-'));
  const path = join(dir, 'schedule.sqlite');
  const first = createStorageHarness(undefined, path);
  const second = new Database(path);
  const secondDb = drizzle(second, { schema });
  const peer = new DrizzleScheduleStorage(() => secondDb);
  const minute = 60_000;
  const start = Date.UTC(2026, 0, 1, 0, 0, 30);
  let now = start;
  first.sqlite.function('unixepoch', (_subsec: unknown) => now / 1000);
  const clock = { now: () => now };
  const fireA = vi.fn(() => new Promise<{ sessionId: string }>(() => {}));
  const fireB = vi.fn(() => new Promise<{ sessionId: string }>(() => {}));
  const opts = { clock, runStallMs: 10_000, runStallAbortGraceMs: 1000,
    suspendGapMs: 0, preGateStorageTimeoutMs: 30 };
  const a = new Scheduler({ ...opts, storage: first.storage, runner: { fire: fireA } });
  const b = new Scheduler({ ...opts, storage: peer, runner: { fire: fireB } });
  vi.useFakeTimers();
  try {
    const schedule = await a.create({ name: 'Cron', prompt: 'test', kind: 'cron',
      cronExpr: '* * * * *', timezone: 'UTC', recurring: true, agentKind: 'claude-code',
      useWorktree: false, notify: { desktop: false, feishu: false } });
    now += 30_000;
    void a.tick();
    await vi.advanceTimersByTimeAsync(1);
    expect(fireA).toHaveBeenCalledTimes(1);
    now += 10_001;
    await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
    first.storage.get = vi.fn(first.storage.get.bind(first.storage))
      .mockRejectedValueOnce(new Error('storage offline'));
    now += 1001;
    await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
    expect(a.getRuntimeSnapshot().slotsInUse).toBe(0);

    const update = first.storage.update.bind(first.storage);
    let oldSlot: number | undefined;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    first.storage.update = vi.fn(update).mockImplementationOnce(async (id, patch, expected, mode) => {
      oldSlot = patch.nextFireAt;
      await gate;
      return update(id, patch, expected, mode);
    });
    void a.tick();
    await vi.advanceTimersByTimeAsync(100);
    expect(oldSlot).toBe(start + 90_000);
    if (scenario === 'pause/resume') {
      await b.pause(schedule.id);
      expect((await b.resume(schedule.id)).nextFireAt).toBe(oldSlot);
    }
    now = start + minute;
    vi.spyOn(first.storage, 'listActive').mockRejectedValueOnce(new Error('offline'));
    await a.tick();
    now = scenario === 'pause/resume' ? oldSlot! : start + 3 * minute + 30_000;
    let releaseReplacement!: () => void;
    if (scenario === 'late write') {
      const replacement = new Promise<void>(resolve => { releaseReplacement = resolve; });
      first.storage.update = vi.fn(update).mockImplementationOnce(async (...args) => {
        await replacement;
        return update(...args);
      });
    }
    void a.tick();
    await vi.advanceTimersByTimeAsync(100);
    if (scenario === 'late write') {
      expect(first.storage.update).toHaveBeenCalledTimes(1);
      release();
      await vi.advanceTimersByTimeAsync(1);
      void b.tick();
      await vi.advanceTimersByTimeAsync(1);
      releaseReplacement();
      await vi.advanceTimersByTimeAsync(1);
      expect(fireB).toHaveBeenCalledTimes(0);
      expect((await peer.get(schedule.id))?.nextFireAt).toBe(now + minute);
    } else {
      void b.tick();
      await vi.advanceTimersByTimeAsync(1);
      expect(fireA.mock.calls.length + fireB.mock.calls.length).toBe(2);
      release();
      await vi.advanceTimersByTimeAsync(1);
    }
  } finally {
    vi.useRealTimers();
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['new task', 'existing task', 'ordinary session', 'bound schedule'] as const)('verifies the original standalone run during recovery: %s', async mode => {
  const h = createStorageHarness();
  const task = 'continued-task';
  const runId = 'interrupted-run';
  const schedule = baseSchedule({ targetSessionId: mode === 'bound schedule' ? task : undefined });
  const active = () => scheduler.isActiveStandaloneRun(schedule.id, runId, task);
  const checks: boolean[] = [];
  const scheduler = new Scheduler({
    storage: h.storage, generateId: () => 'unexpected', clock: { now: () => schedule.createdAt + 50 },
    runner: { fire: async (_, ctx) => {
      checks.push(active());
      await ctx.onSessionBound?.(task);
      checks.push(active(), scheduler.isActiveStandaloneRun(schedule.id, runId, 'other'));
      ctx.onTurnActive?.(task);
      checks.push(active());
      return { sessionId: task, resultText: 'continued' };
    } },
  });
  try {
    h.sqlite.prepare(`INSERT INTO sessions (id, title, source, created_at, active_turn_started_at, last_turn_ended_at, status)
      VALUES (?, 'task', ?, ?, 20, 0, 'active')`).run(task, mode === 'ordinary session' ? 'desktop' : 'scheduler', mode === 'existing task' ? 5 : 12);
    await h.storage.insert(schedule);
    await h.storage.insertRun({ id: runId, scheduleId: schedule.id, sessionId: task,
      firedAt: 10, finishedAt: 25, status: 'interrupted', errorMsg: 'app restarted' });
    h.sqlite.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES ('input', 'input', ?, 'user', 'continue', ?, 15)`).run(task, JSON.stringify({ origin: { kind: 'scheduler', scheduleId: schedule.id, runId } }));
    await scheduler.start();
    const resumed = await scheduler.resumeInterruptedRun(task, undefined, runId);
    await expect(resumed!.completion).resolves.toMatchObject({ runId });
    expect(checks).toEqual([false, mode === 'new task', false, mode === 'new task']);
    expect(active()).toBe(false);
  } finally {
    await scheduler.stop();
    h.close();
  }
});

it.each(['eligible', 'paused', 'archived', 'finished', 'manual-continue', 'running-owner', 'newer-other-task', 'script'])('claims only resumable interrupted runs: %s', async (mode) => {
  const h = createStorageHarness();
  try {
    h.sqlite.prepare(`INSERT INTO sessions (id, title, active_turn_started_at, last_turn_ended_at, status)
      VALUES ('task', 'task', 20, ?, ?)`).run(mode === 'finished' ? 30 : 0, mode === 'archived' ? 'archived' : 'active');
    await h.storage.insert(baseSchedule({ status: mode === 'paused' ? 'paused' : 'active',
      executionMode: mode === 'script' ? 'script' : 'agent' }));
    await h.storage.insertRun({ id: 'interrupted', scheduleId: 'sch-1', sessionId: 'task',
      firedAt: 10, finishedAt: 25, status: 'interrupted', errorMsg: 'app restarted' });
    const origin = mode === 'manual-continue' ? {} : { origin: { kind: 'scheduler', scheduleId: 'sch-1', runId: 'interrupted' } };
    h.sqlite.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES ('input', 'input', 'task', 'user', 'continue', ?, 15)`).run(JSON.stringify(origin));
    if (mode === 'running-owner' || mode === 'newer-other-task') await h.storage.insertRun({
      id: 'newer', scheduleId: 'sch-1', sessionId: mode === 'running-owner' ? 'task' : undefined,
      firedAt: 40, status: 'running',
    });
    expect(await h.storage.claimInterruptedRun('another-task', 49)).toBeNull();
    const claimed = await h.storage.claimInterruptedRun('task', 50);
    if (mode === 'eligible' || mode === 'newer-other-task') {
      expect(claimed).toMatchObject({ id: 'interrupted', sessionId: 'task', firedAt: 10, status: 'running', heartbeatAt: 50 });
      expect(claimed?.errorMsg).toBeUndefined();
      expect(await h.storage.claimInterruptedRun('task', 51)).toBeNull();
    } else expect(claimed).toBeNull();
  } finally { h.close(); }
});

it.each([
  'unchanged', 'interval edited after inserting run', 'interval edited during runner', 'prompt edited during runner',
  'nearby next check for multiple PRs', 'next check stretched for multiple PRs', 'webhook',
] as const)('settles PR watch dispatch failure when the schedule is %s', async mode => {
  const h = createStorageHarness();
  const now = 1_700_000_000_000;
  const sessionId = 'task';
  const url = 'https://github.com/o/r/pull/1';
  const error = 'schedule route unavailable: remote invoke expired before dispatch';
  const notify = vi.fn();
  const scheduler = new Scheduler({
    storage: h.storage, clock: { now: () => now }, generateId: () => 'pr-watch-run',
    runner: { fire: async (schedule, ctx) => {
      const dispatched = await h.storage.get(schedule.id);
      expect(dispatched).toMatchObject({
        lastFiredAt: now, updatedAt: schedule.updatedAt,
        scheduleRevision: schedule.scheduleRevision! + (mode === 'interval edited after inserting run' ? 2 : 1),
      });
      if (mode === 'interval edited after inserting run') {
        expect(schedule.intervalMs).toBe(300_000);
        expect(dispatched?.intervalMs).toBe(240_000);
      } else if (mode === 'interval edited during runner') {
        const edited = await scheduler.update(schedule.id, { intervalMs: 240_000 });
        expect(edited.scheduleRevision).toBe(dispatched!.scheduleRevision! + 1);
      } else if (mode === 'prompt edited during runner') {
        const edited = await scheduler.update(schedule.id, { prompt: 'Follow the new instructions' });
        expect(edited.prompt).not.toBe(schedule.prompt);
        expect(edited).toMatchObject({ scheduleRevision: dispatched!.scheduleRevision, updatedAt: dispatched!.updatedAt });
      }
      await ctx.onPreRunHookCompleted?.({
        status: 'passed', decision: 'run', exitCode: 0, checkSucceeded: true, recheckPending: true, durationMs: 1,
        stdout: 'gate passed', stderr: '', stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
      });
      if (!await ctx.tryQuietRecheckDispatchFailure?.(sessionId, error)) notify(ctx.runId, error);
      throw new Error(error);
    } },
  });
  try {
    h.sqlite.exec("INSERT INTO sessions (id, title) VALUES ('task', 'PR follow-up')");
    const schedule = await h.storage.insert(baseSchedule({
      targetSessionId: sessionId, intervalMs: 300_000, createdAt: now, updatedAt: now,
      nextFireAt: now + 300_000,
      ...(mode.endsWith('multiple PRs')
        ? { preRunHook: { command: `gate ${url} https://github.com/o/r/pull/2` } }
        : { prTrigger: { url, change: 'any' }, preRunHook: { command: 'gate' } }),
    }));
    await scheduler.start();
    if (mode === 'next check stretched for multiple PRs') {
      await h.storage.update(schedule.id, { nextFireAt: now + 3_600_000 });
      expect((await h.storage.get(schedule.id))?.nextFireAt).toBe(now + 3_600_000);
    }
    if (mode === 'interval edited after inserting run') {
      const insertRun = h.storage.insertRun.bind(h.storage);
      vi.spyOn(h.storage, 'insertRun').mockImplementation(async run => {
        const inserted = await insertRun(run);
        expect((await h.storage.get(schedule.id))?.lastFiredAt).toBeUndefined();
        await scheduler.update(schedule.id, { intervalMs: 240_000 });
        return inserted;
      });
    }
    await scheduler.dispatchEvent(schedule.id, mode === 'webhook' ? {
      kind: 'webhook', webhook: { events: [], omitted: 0 },
    } : {
      kind: 'watch', trigger: { kind: 'watch', source: 'pr-status', detail: url },
      expectedSchedule: (await h.storage.get(schedule.id))!,
    });
    const [run] = await h.storage.listRuns(schedule.id);
    expect(run).toMatchObject({ status: 'failed', triggerSource: mode === 'webhook' ? 'webhook' : 'pr-status', errorMsg: error });
    if (mode === 'unchanged' || mode === 'nearby next check for multiple PRs') {
      expect(notify).not.toHaveBeenCalled();
      expect(run.preRunHookResult?.transientQuiet).toBe(true);
      expect(run.readAt).toBe(run.finishedAt);
    } else {
      expect(notify).toHaveBeenCalledExactlyOnceWith(run.id, error);
      expect(run.preRunHookResult?.transientQuiet).toBeUndefined();
      expect(run.readAt).toBeUndefined();
    }
  } finally {
    await scheduler.stop();
    h.close();
  }
});

describe.each(['timer', 'PR watch'] as const)('replanning after a quiet dispatch failure (%s)', trigger => {
  it.each(['write fails after user edit', 'restore unread also fails', 'notification pending'] as const)('%s', async fault => {
    const h = createStorageHarness();
    let now = 1_700_000_000_000;
    const url = 'https://github.com/o/r/pull/1';
    const error = 'original pre-dispatch timeout';
    const notification = Promise.withResolvers<void>();
    const notifyForcedFailure = vi.fn(() => fault === 'notification pending' ? notification.promise : Promise.resolve());
    const failed = vi.fn();
    let settled: Promise<unknown> | undefined;
    const update = h.storage.update.bind(h.storage);
    const updateRun = h.storage.updateRun.bind(h.storage);
    let replans = 0;
    let restoreWrites = 0;
    const scheduler = new Scheduler({
      storage: h.storage, clock: { now: () => now }, suspendGapMs: 0,
      generateId: () => 'recheck-run', notifyForcedFailure,
      runner: { fire: async (_schedule, ctx) => {
        await ctx.onPreRunHookCompleted?.({
          status: 'passed', decision: 'run', exitCode: 0, checkSucceeded: true, recheckPending: true,
          durationMs: 1, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
          timedOut: false, aborted: false,
        });
        expect(await ctx.tryQuietRecheckDispatchFailure?.('task', error)).toBe(true);
        throw new Error(error);
      } },
    });
    try {
      h.sqlite.exec("INSERT INTO sessions (id, title) VALUES ('task', 'Recheck')");
      const schedule = await h.storage.insert(baseSchedule({
        targetSessionId: 'task', intervalMs: 300_000, createdAt: now, updatedAt: now,
        nextFireAt: now + 300_000,
        ...(trigger === 'PR watch' && { prTrigger: { url, change: 'any' } }),
        preRunHook: { command: 'check' },
      }));
      await scheduler.start();
      scheduler.on('failed', failed);
      const userNextFireAt = now + 900_000;
      vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected, mode) => {
        if (patch.lastFinishedAt !== undefined && (++replans === 1 || fault !== 'write fails after user edit')) {
          if (fault === 'write fails after user edit') await update(id, { nextFireAt: userNextFireAt });
          throw new Error('cannot write next fire time');
        }
        return update(id, patch, expected, mode);
      });
      vi.spyOn(h.storage, 'updateRun').mockImplementation(async (id, patch) => {
        if (Object.hasOwn(patch, 'readAt') && patch.readAt === undefined) {
          restoreWrites++;
          if (fault === 'restore unread also fails') throw new Error('cannot restore unread');
        }
        return updateRun(id, patch);
      });
      if (trigger === 'timer') now = (await h.storage.get(schedule.id))!.nextFireAt!;
      const dispatch = trigger === 'timer' ? scheduler.tick() : scheduler.dispatchEvent(schedule.id, {
        kind: 'watch', trigger: { kind: 'watch', source: 'pr-status', detail: url },
        expectedSchedule: (await h.storage.get(schedule.id))!,
      });
      settled = dispatch.catch(error => error);
      if (fault === 'notification pending') await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
      await expect(settled).resolves.toMatchObject({ message: 'cannot write next fire time' });
      expect(replans).toBe(1);
      const [run] = await h.storage.listRuns(schedule.id);
      const remainsQuiet = fault === 'restore unread also fails';
      expect(run).toMatchObject({ status: 'failed', errorMsg: error, sessionId: 'task' });
      expect(run.readAt).toBe(remainsQuiet ? run.finishedAt : undefined);
      expect(run.preRunHookResult?.transientQuiet).toBe(remainsQuiet ? true : undefined);
      expect(restoreWrites).toBe(remainsQuiet ? 2 : 1);
      expect(failed).toHaveBeenCalledOnce();
      expect(failed.mock.lastCall?.[0]).toMatchObject({ error });
      expect(failed.mock.lastCall?.[0].silenced).toBeUndefined();
      expect(notifyForcedFailure).toHaveBeenCalledExactlyOnceWith({ scheduleId: schedule.id, runId: run.id, errorMsg: error });
      if (fault === 'write fails after user edit') {
        expect((await h.storage.get(schedule.id))?.nextFireAt).toBe(userNextFireAt);
      }
    } finally {
      notification.resolve();
      await settled;
      await scheduler.stop();
      h.close();
    }
  });
});

it.each(['quiet write readback', 'quiet rollback write', 'history lookup'] as const)(
  'keeps PR dispatch failures visible after a %s error', async fault => {
    const h = createStorageHarness();
    const sessionId = 'task';
    let now = 1_700_000_000_000;
    const error = 'schedule route unavailable: remote invoke expired before dispatch';
    const notify = vi.fn();
    let rollbackWrites = 0;
    const hook = {
      status: 'passed', decision: 'run', exitCode: 0, checkSucceeded: true, recheckPending: true, durationMs: 1,
      stdout: 'gate passed', stderr: '', stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
    } as const;
    if (fault !== 'history lookup') {
      const updateRun = h.storage.updateRun.bind(h.storage);
      vi.spyOn(h.storage, 'updateRun').mockImplementation(async (id, patch) => {
        if (fault === 'quiet rollback write' && patch.status === undefined && Object.hasOwn(patch, 'readAt')) {
          rollbackWrites++;
          throw new Error('rollback write failed');
        }
        const result = await updateRun(id, patch);
        if (patch.preRunHookResult?.transientQuiet) throw new Error('row readback failed');
        return result;
      });
    } else {
      vi.spyOn(h.storage, 'hasFailureSinceSuccess').mockRejectedValueOnce(new Error('history unavailable'));
    }
    const scheduler = new Scheduler({
      storage: h.storage, clock: { now: () => now }, suspendGapMs: 0,
      generateId: vi.fn().mockReturnValueOnce('first').mockReturnValueOnce('second'),
      runner: { fire: async (schedule, ctx) => {
        await ctx.onPreRunHookCompleted?.(hook);
        if (!await ctx.tryQuietRecheckDispatchFailure?.(sessionId, error)) {
          const [beforeNotice] = await h.storage.listRuns(schedule.id);
          notify(ctx.runId, beforeNotice, error);
        }
        throw new Error(error);
      } },
    });
    try {
      h.sqlite.exec("INSERT INTO sessions (id, title) VALUES ('task', 'PR follow-up')");
      const schedule = await h.storage.insert(baseSchedule({
        targetSessionId: sessionId, intervalMs: 300_000, createdAt: now, updatedAt: now, nextFireAt: now + 300_000,
        prTrigger: { url: 'https://github.com/o/r/pull/1', change: 'any' }, preRunHook: { command: 'gate' },
      }));
      await scheduler.start();
      const due = async () => {
        now = (await h.storage.get(schedule.id))!.nextFireAt!;
        await scheduler.tick();
      };
      await due();
      expect(notify).toHaveBeenCalledTimes(1);
      if (fault === 'quiet rollback write') {
        expect(rollbackWrites).toBe(2);
      } else {
        expect(notify.mock.calls[0]?.[1].readAt).toBeUndefined();
        expect(notify.mock.calls[0]?.[1].preRunHookResult?.transientQuiet).toBeUndefined();
      }
      const [first] = await h.storage.listRuns(schedule.id);
      expect(notify).toHaveBeenCalledWith(first.id, expect.anything(), error);
      expect(first).toMatchObject({ status: 'failed', errorMsg: error, preRunHookResult: { stdout: 'gate passed' } });
      expect(first.preRunHookResult?.transientQuiet).toBeUndefined();
      expect(first.readAt).toBeUndefined();
      if (fault === 'history lookup') {
        await due();
        expect(notify).toHaveBeenCalledTimes(2);
        const [second] = await h.storage.listRuns(schedule.id);
        expect(second).toMatchObject({ status: 'failed', errorMsg: error });
        expect(second.preRunHookResult?.transientQuiet).toBeUndefined();
        expect(second.readAt).toBeUndefined();
      }
    } finally {
      await scheduler.stop();
      h.close();
    }
  },
);

it('counts failed and interrupted runs across skips, scoped to the schedule and reset by success', async () => {
  const h = createStorageHarness();
  try {
    await h.storage.insert(baseSchedule());
    await h.storage.insert(baseSchedule({ id: 'other' }));
    const quietHook = {
      status: 'passed', decision: 'run', exitCode: 0, transientQuiet: true, durationMs: 1,
      stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
    } as const;
    await h.storage.insertRun({ id: 'other-first', scheduleId: 'other', firedAt: 2, status: 'failed',
      triggerSource: 'pr-check', preRunHookResult: quietHook });
    expect(await h.storage.hasFailureSinceSuccess('sch-1', 3)).toBe(false);
    await h.storage.insertRun({ id: 'precheck', scheduleId: 'sch-1', firedAt: 1, status: 'failed',
      triggerSource: 'pr-check', preRunHookResult: { ...quietHook, status: 'failed', decision: 'block' } });
    expect(await h.storage.hasFailureSinceSuccess('sch-1', 3)).toBe(true);
    await h.storage.insertRun({ id: 'first', scheduleId: 'sch-1', firedAt: 4, status: 'failed',
      triggerSource: 'pr-check', preRunHookResult: quietHook, errorMsg: 'same timeout' });
    await h.storage.insertRun({ id: 'skip', scheduleId: 'sch-1', firedAt: 5, status: 'skipped',
      triggerSource: 'pr-status', preRunHookResult: { ...quietHook, decision: 'skip', transientQuiet: undefined, checkSucceeded: true } });
    expect(await h.storage.hasFailureSinceSuccess('sch-1', 6)).toBe(true);
    expect(await h.storage.hasUnrecoveredMatchingFailure({
      id: 'second', scheduleId: 'sch-1', firedAt: 6, status: 'failed', errorMsg: 'same timeout',
    })).toBe(false);
    await h.storage.insertRun({ id: 'success', scheduleId: 'sch-1', firedAt: 8, status: 'success',
      triggerSource: 'pr-status' });
    expect(await h.storage.hasFailureSinceSuccess('sch-1', 9)).toBe(false);
    expect(await h.storage.hasFailureSinceSuccess('other', 9)).toBe(true);
    await h.storage.insertRun({ id: 'interrupted', scheduleId: 'sch-1', firedAt: 10, status: 'interrupted' });
    expect(await h.storage.hasFailureSinceSuccess('sch-1', 11)).toBe(true);
  } finally {
    h.close();
  }
});

it.each(['message', 'tool-only'])('reads both native estimates for a %s turn after repeated reads', async mode => {
  const h = createStorageHarness();
  try {
    setCurrentDbClient({ drizzle: h.db } as unknown as DbClient, 'test-user');
    h.sqlite.exec("INSERT INTO sessions (id, title) VALUES ('task', 'mixed')");
    await h.storage.insert(baseSchedule({ targetSessionId: 'task' }));
    await h.storage.insertRun({ id: 'run', scheduleId: 'sch-1', sessionId: 'task', firedAt: 1, status: 'success' });
    const dollars = { currency: 'USD', amount: 2, approximate: true, kind: 'value-estimate' } as const;
    const yuan = { ...dollars, currency: 'CNY', amount: 7 } as const;
    const estimatedAmounts = [dollars, yuan];
    if (mode === 'message') {
      const meta = { origin: { kind: 'scheduler', scheduleId: 'sch-1', runId: 'run' },
        turnCost: dollars, turnCostIsEstimate: true, turnUsageDetails: { estimatedAmounts } };
      h.sqlite.prepare("INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES ('m','m','task','assistant','',?,2)").run(JSON.stringify(meta));
      await applyScheduleRunCostMetaChange({}, meta);
      await applyScheduleRunCostMetaChange(meta, meta);
    } else {
      await recordScheduleRunCostDirect({ runId: 'run', money: dollars, estimatedAmounts });
    }
    for (let read = 0; read < 2; read++) {
      expect(await h.storage.listRuns('sch-1')).toMatchObject([{ estimatedValueAmounts: [dollars, yuan], costMoney: { amount: 0 } }]);
      expect(await h.storage.listCostSummaries()).toMatchObject([{ totalEstimatedValueAmounts: [dollars, yuan], totalMoney: { amount: 0 } }]);
    }
  } finally { clearCurrentDbClient(); h.close(); }
});

it('reads run costs and totals through the visible and rewind indexes without losing historical costs', async () => {
  const queries: { query: string; params: unknown[] }[] = [];
  const h = createStorageHarness(queries);
  try {
    h.sqlite.exec(`
      CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
      CREATE INDEX idx_messages_session_visible ON messages(session_id, created_at)
        WHERE role IN ('user','assistant') AND rewind_at IS NULL;
      CREATE INDEX idx_messages_rewind_at ON messages(rewind_at) WHERE rewind_at IS NOT NULL;
      INSERT INTO sessions (id, title, created_at, updated_at) VALUES ('task', 'task', 1, 1);
      WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 5000)
      INSERT INTO messages (id, client_id, session_id, role, content, created_at)
        SELECT x, x, 'task', 'tool_result', '', x FROM seq;
    `);
    await h.storage.insert(baseSchedule({ targetSessionId: 'task' }));
    await h.storage.insertRun({ id: 'run', scheduleId: 'sch-1', sessionId: 'task',
      firedAt: 10, status: 'success', costAttribution: 'exact' });
    const insert = h.sqlite.prepare(`INSERT INTO messages
      (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at)
      VALUES (?, ?, 'task', ?, '', ?, 10, ?)`);
    const meta = JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'sch-1', runId: 'run' }, turnCostUsd: 0.25 });
    insert.run('user', 'user', 'user', meta, null);
    insert.run('old', 'old', 'assistant', meta, 0);
    insert.run('bad', 'bad', 'assistant', '{', null);
    insert.run('tool', 'tool', 'tool_result', meta, null);
    for (const analyze of [false, true]) {
      if (analyze) h.sqlite.exec('ANALYZE');
      queries.length = 0;
      expect(await h.storage.listRuns('sch-1')).toMatchObject([{ costMoney: { amount: 0.5 } }]);
      expect(await h.storage.listCostSummaries()).toMatchObject([{ totalMoney: { amount: 0.5 } }]);
      const reads = queries.filter(q => q.query.includes('from "messages"') && q.query.includes('"agent_meta"'));
      expect(reads).toHaveLength(2);
      for (const { query, params } of reads) {
        const plan = h.sqlite.prepare<unknown[], { detail: string }>('EXPLAIN QUERY PLAN ' + query)
          .all(...params).map(row => row.detail).join(' ');
        expect(plan).toContain('idx_messages_session_visible');
        expect(plan).toContain('idx_messages_rewind_at');
        expect(plan).not.toContain('idx_messages_session_created');
      }
    }
  } finally { h.close(); }
});

it('keeps paged run costs scoped through the worker when other sessions have more rewinds', async () => {
  const client = await createDbClient({ useInlineWorker: true });
  try {
    for (const statement of SCHEDULER_DDL) await client.exec(statement);
    const storage = new DrizzleScheduleStorage(() => client.drizzle);
    await client.exec(`
      INSERT INTO sessions (id, title, created_at, updated_at) VALUES ('task', 'task', 1, 1), ('elsewhere', 'elsewhere', 1, 1);
    `);
    await client.exec(`
      INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES
        ('a', 'a', 'task', 'assistant', '', '{"origin":{"kind":"scheduler","scheduleId":"sch-1","runId":"current"},"turnCostUsd":0.5}', 10, 1),
        ('b', 'b', 'task', 'assistant', '', '{"origin":{"kind":"scheduler","scheduleId":"sch-1","runId":"older"},"turnCostUsd":2}', 5, NULL);
    `);
    await storage.insert(baseSchedule({ targetSessionId: 'task' }));
    for (const [id, firedAt] of [['older', 5], ['current', 10]] as const) {
      await storage.insertRun({ id, scheduleId: 'sch-1', sessionId: 'task', firedAt, status: 'success', costAttribution: 'exact' });
    }
    const verify = async () => {
      expect(await storage.listRuns('sch-1', 1)).toMatchObject([{ id: 'current', costMoney: { amount: 0.5 } }]);
      expect(await storage.listCostSummaries()).toMatchObject([{ totalMoney: { amount: 2.5 } }]);
    };
    await verify();
    await client.exec(`
      INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at)
        SELECT id || '-copy', client_id, 'elsewhere', role, content, agent_meta, created_at, 1 FROM messages;
    `);
    await verify();
  } finally { await client.dispose(); }
});

it.each(['api', 'subscription', 'tool-only'])('includes media in both run history and schedule totals for %s runs', async (mode) => {
  const harness = createStorageHarness();
  try {
    harness.sqlite.prepare(`INSERT INTO sessions (id, title, created_at, updated_at)
      VALUES ('sess-media', 'media task', 1, 1)`).run();
    await harness.storage.insert(baseSchedule({ targetSessionId: 'sess-media' }));
    await harness.storage.insertRun({ id: 'run-media', scheduleId: 'sch-1', sessionId: 'sess-media',
      firedAt: 10, status: 'success', costAttribution: 'exact' });
    const origin = { kind: 'scheduler', scheduleId: 'sch-1', runId: 'run-media' };
    const insert = harness.sqlite.prepare(`INSERT INTO messages
      (id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES (?, ?, 'sess-media', ?, '{}', ?, ?)`);
    insert.run('user-media', 'user-media', 'user', JSON.stringify({ origin,
      mediaCosts: [{ amount: 0.75, currency: 'USD', approximate: false, kind: 'actual-cost' }],
    }), 10);
    if (mode !== 'tool-only') {
      insert.run('answer-media', 'answer-media', 'assistant', JSON.stringify({ origin,
        turnCostUsd: 0.25, turnCostIsEstimate: mode === 'subscription',
        userTurnCostUsd: 1,
      }), 11);
    }
    const actual = mode === 'api' ? 1 : 0.75;
    const estimated = mode === 'subscription' ? 0.25 : 0;
    for (let read = 0; read < 2; read++) {
      expect(await harness.storage.listRuns('sch-1')).toMatchObject([{
        costMoney: { amount: actual }, estimatedValueMoney: { amount: estimated }, costAttribution: 'exact',
      }]);
      expect(await harness.storage.listCostSummaries()).toMatchObject([{
        scheduleId: 'sch-1', totalMoney: { amount: actual },
        totalEstimatedValueMoney: { amount: estimated },
      }]);
    }
  } finally { harness.close(); }
});

function enableLegacySessionFallback(
  harness: ReturnType<typeof createStorageHarness>,
  scheduleId: string,
): void {
  harness.db.run(sql`
    UPDATE schedules
    SET legacy_session_fallback = 1
    WHERE id = ${scheduleId}
  `);
}

describe('DrizzleScheduleStorage (in-memory)', () => {
  it('persists a remote explicit model-group clear while preserving omitted fields and binding', async () => {
    const h = createStorageHarness(undefined, ':memory:', () => true);
    const scheduler = new Scheduler({ storage: h.storage, runner: { fire: vi.fn() } });
    const operations = createScheduleOperations({
      withScheduler: (run) => run({ scheduler, storage: h.storage }),
      isRemoteInvoke: () => true,
      hookPathDeps: {
        resolveSessionWorkDir: async () => undefined,
        stabilizeCommand: async ({ command }) => command,
      },
      broadcast: vi.fn(),
      warn: vi.fn(),
    });
    vi.stubGlobal('window', {
      electronAPI: { deviceLink: {
        invoke: (_device: string, channel: string, args: unknown[]) => {
          expect(channel).toBe('maker:schedule:update');
          const [id, wire] = JSON.parse(JSON.stringify(args));
          return operations['maker:schedule:update'](id, wire);
        },
      } },
    });

    try {
      h.sqlite.exec("INSERT INTO sessions (id, title, agent_kind) VALUES ('bound', 'Fixture', 'codex')");
      const saved = await h.storage.insert(baseSchedule({
        workspaceKind: 'dialogue', agentKind: 'codex', targetSessionId: 'bound', modelGroup: 'daily',
      }));
      const save = (patch: Parameters<typeof updateScheduleOnDevice>[2]) =>
        updateScheduleOnDevice('fixture-host', saved.id, patch);
      const read = () => h.storage.get(saved.id);

      await save({ name: 'Renamed' });
      expect(await read()).toMatchObject({ name: 'Renamed', modelGroup: 'daily', targetSessionId: 'bound' });
      await save({ modelGroup: 'weekly' });
      expect(await read()).toMatchObject({ modelGroup: 'weekly', targetSessionId: 'bound' });

      await save({ targetSessionId: undefined });
      expect(await read()).toMatchObject({ modelGroup: 'weekly', targetSessionId: undefined });
      await save({ targetSessionId: 'bound' });
      expect(await read()).toMatchObject({ modelGroup: 'weekly', targetSessionId: 'bound' });

      await save({ modelGroup: undefined });
      expect(await read()).toMatchObject({ name: 'Renamed', modelGroup: undefined, targetSessionId: 'bound' });
      expect(h.sqlite.prepare('SELECT model_group, target_session_id FROM schedules WHERE id = ?').get(saved.id))
        .toEqual({ model_group: null, target_session_id: 'bound' });
    } finally {
      vi.unstubAllGlobals();
      h.close();
    }
  });

  it('persists a remote follow clear of every concrete model field while keeping the binding', async () => {
    const h = createStorageHarness();
    const scheduler = new Scheduler({ storage: h.storage, runner: { fire: vi.fn() } });
    const operations = createScheduleOperations({
      withScheduler: (run) => run({ scheduler, storage: h.storage }),
      isRemoteInvoke: () => true,
      hookPathDeps: { resolveSessionWorkDir: async () => undefined, stabilizeCommand: async ({ command }) => command },
      broadcast: vi.fn(),
      warn: vi.fn(),
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke: (_d: string, _c: string, args: unknown[]) => {
      const [id, wire] = JSON.parse(JSON.stringify(args));
      return operations['maker:schedule:update'](id, wire);
    } } } });
    try {
      h.sqlite.exec("INSERT INTO sessions (id, title, agent_kind) VALUES ('bound', 'Fixture', 'codex')");
      const saved = await h.storage.insert(baseSchedule({
        workspaceKind: 'dialogue', agentKind: 'codex', targetSessionId: 'bound', modelAgentKind: 'codex',
        model: 'saved-model', providerId: 'openai', effort: 'high', modelAgentDeviceId: 'peer-device', fastMode: true,
      }));
      const row = () => h.sqlite.prepare(
        'SELECT model_agent_kind, model_agent_device_id, model, provider_id, effort, target_session_id FROM schedules WHERE id = ?').get(saved.id);
      expect(await h.storage.get(saved.id)).toMatchObject({ modelAgentDeviceId: 'peer-device', fastMode: true });
      await updateScheduleOnDevice('fixture-host', saved.id, { name: 'Renamed', model: undefined, providerId: undefined,
        modelAgentKind: undefined, modelAgentDeviceId: undefined, effort: undefined, fastMode: undefined, targetSessionId: 'bound' }, saved);
      expect(row()).toEqual({ model_agent_kind: null, model_agent_device_id: null, model: null, provider_id: null, effort: null, target_session_id: 'bound' });
      expect((await h.storage.get(saved.id))?.fastMode).toBeFalsy();
      await updateScheduleOnDevice('fixture-host', saved.id, { name: 'Again', model: undefined, providerId: undefined },
        { ...saved, model: undefined, providerId: undefined });
      expect(await h.storage.get(saved.id)).toMatchObject({ name: 'Again', targetSessionId: 'bound' });
    } finally {
      vi.unstubAllGlobals();
      h.close();
    }
  });

  it('persists remote clears of the pre-run script, script config and legacy agent device', async () => {
    const h = createStorageHarness();
    const scheduler = new Scheduler({ storage: h.storage, runner: { fire: vi.fn() } });
    const operations = createScheduleOperations({
      withScheduler: (run) => run({ scheduler, storage: h.storage }),
      isRemoteInvoke: () => true,
      hookPathDeps: { resolveSessionWorkDir: async () => undefined, stabilizeCommand: async ({ command }) => command },
      broadcast: vi.fn(),
      warn: vi.fn(),
    });
    const send = (args: unknown[]) => {
      const [id, wire] = JSON.parse(JSON.stringify(args));
      return operations['maker:schedule:update'](id, wire);
    };
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke: (_d: string, _c: string, args: unknown[]) => send(args) } } });
    try {
      const saved = await h.storage.insert(baseSchedule({
        workingDir: '/repo', model: 'saved-model', agentDeviceId: 'studio',
        preRunHook: { command: 'node check.mjs', timeoutMs: 5_000 },
      }));
      await send([saved.id, { name: 'Older client' }]);
      expect(await h.storage.get(saved.id)).toMatchObject({ name: 'Older client', preRunHook: saved.preRunHook });

      await updateScheduleOnDevice('fixture-host', saved.id, { preRunHook: undefined }, saved);
      expect(h.sqlite.prepare('SELECT pre_run_hook_command, pre_run_hook_timeout_ms FROM schedules WHERE id = ?').get(saved.id))
        .toEqual({ pre_run_hook_command: null, pre_run_hook_timeout_ms: null });

      const scripted = await updateScheduleOnDevice('fixture-host', saved.id, {
        executionMode: 'script', scriptConfig: { command: 'node job.mjs', capabilities: [] }, agentDeviceId: undefined,
      }, saved);
      expect(scripted).toMatchObject({ executionMode: 'script', agentDeviceId: undefined });

      await updateScheduleOnDevice('fixture-host', saved.id, { executionMode: 'agent', scriptConfig: undefined }, scripted);
      expect(h.sqlite.prepare('SELECT execution_mode, script_config FROM schedules WHERE id = ?').get(saved.id))
        .toEqual({ execution_mode: 'agent', script_config: null });
    } finally {
      vi.unstubAllGlobals();
      h.close();
    }
  });

  it('ignores stale group previews even after deletion, without changing definitions', async () => {
    const groups = new Set(['daily']);
    const queries: { query: string; params: unknown[] }[] = [];
    const h = createStorageHarness(queries, ':memory:', id => groups.has(id));
    try {
      h.sqlite.exec("INSERT INTO sessions (id, title, source, agent_kind) VALUES ('companion', 'Fixture', 'bot', 'acp')");
      await h.storage.insert(baseSchedule({ targetSessionId: 'companion', modelGroup: ' daily ',
        modelAgentKind: 'codex', model: 'fallback', modelAgentDeviceId: 'fallback-device', fastMode: 'ultrafast' }));
      const before = h.sqlite.prepare('SELECT * FROM schedules').all();
      queries.length = 0;
      expect(await h.storage.get('sch-1')).not.toHaveProperty('modelSelectionWarning');
      expect(await h.storage.list()).toEqual([expect.not.objectContaining({ modelSelectionWarning: expect.anything() })]);
      expect(queries).toHaveLength(2);
      expect(queries.every(({ query }) => query.startsWith('select '))).toBe(true);
      groups.clear();
      expect(await h.storage.get('sch-1')).not.toHaveProperty('modelSelectionWarning');
      expect(await h.storage.list()).toEqual([expect.not.objectContaining({ modelSelectionWarning: expect.anything() })]);
      groups.add('daily');
      expect(await h.storage.get('sch-1')).not.toHaveProperty('modelSelectionWarning');
      expect(h.sqlite.prepare('SELECT * FROM schedules').all()).toEqual(before);
    } finally { h.close(); }
  });

  it.each([{ fastMode: true }, { fastMode: 'ultrafast' }, { modelAgentDeviceId: 'retained-device' }] as const)(
    'warns about a standalone retained companion override %j until cleared', async override => {
      const h = createStorageHarness();
      try {
        h.sqlite.exec("INSERT INTO sessions (id, title, source, agent_kind) VALUES ('companion', 'Fixture', 'bot', 'acp')");
        await h.storage.insert(baseSchedule({ targetSessionId: 'companion', ...override }));
        expect(await h.storage.get('sch-1')).toHaveProperty('modelSelectionWarning');
        expect(await h.storage.list()).toEqual([expect.objectContaining({ modelSelectionWarning: expect.any(String) })]);
        await h.storage.update('sch-1', { fastMode: false, modelAgentDeviceId: undefined });
        expect(await h.storage.get('sch-1')).not.toHaveProperty('modelSelectionWarning');
      } finally { h.close(); }
    },
  );

  it('does not warn for unused model fields on ACP companion script schedules', async () => {
    const h = createStorageHarness();
    try {
      h.sqlite.exec("INSERT INTO sessions (id, title, source, agent_kind) VALUES ('companion', 'Fixture', 'bot', 'acp')");
      await h.storage.insert(baseSchedule({ targetSessionId: 'companion', executionMode: 'script',
        modelAgentKind: 'codex', model: 'retained-model' }));
      expect(await h.storage.get('sch-1')).not.toHaveProperty('modelSelectionWarning');
      expect(await h.storage.list()).toEqual([expect.not.objectContaining({ modelSelectionWarning: expect.anything() })]);
      await h.storage.update('sch-1', { executionMode: 'agent' });
      expect(await h.storage.get('sch-1')).toHaveProperty('modelSelectionWarning');
    } finally { h.close(); }
  });

  it('reports stale ACP companion overrides on reads without writing definitions, and clears the warning after repair', async () => {
    const queries: { query: string; params: unknown[] }[] = [];
    const h = createStorageHarness(queries);
    try {
      h.sqlite.exec("INSERT INTO sessions (id, title, source, agent_kind) VALUES ('companion', 'Fixture', 'bot', 'codex')");
      await h.storage.insert(baseSchedule({ targetSessionId: 'companion', modelAgentKind: 'codex', model: 'fixture-model' }));
      expect(await h.storage.get('sch-1')).not.toHaveProperty('modelSelectionWarning');
      h.sqlite.exec("UPDATE sessions SET agent_kind = 'acp' WHERE id = 'companion'");
      const before = h.sqlite.prepare('SELECT * FROM schedules').all();
      queries.length = 0;
      expect(await h.storage.get('sch-1')).toMatchObject({ modelSelectionWarning: expect.stringContaining('Clear the model override') });
      expect(await h.storage.list()).toEqual([expect.objectContaining({ modelSelectionWarning: expect.any(String) })]);
      expect(queries).toHaveLength(2);
      expect(queries.every(({ query }) => query.startsWith('select '))).toBe(true);
      expect(h.sqlite.prepare('SELECT * FROM schedules').all()).toEqual(before);
      await h.storage.update('sch-1', { modelAgentKind: undefined, model: undefined, providerId: undefined, effort: undefined, fastMode: false });
      expect(await h.storage.get('sch-1')).not.toHaveProperty('modelSelectionWarning');
    } finally { h.close(); }
  });

  it('round-trips edited Fast and Ultrafast speeds through scheduler storage', async () => {
    const harness = createStorageHarness();
    try {
      await harness.storage.insert(baseSchedule({ agentKind: 'codex', model: 'gpt-6.1-sol' }));
      for (const fastMode of [true, 'ultrafast', false] as const) {
        await harness.storage.update('sch-1', { fastMode });
        const reopened = new DrizzleScheduleStorage(() => harness.db);
        expect(await reopened.get('sch-1')).toMatchObject({ fastMode });
      }
    } finally {
      harness.close();
    }
  });

  it.each([undefined, 100])('guards recovery schedule writes against a changed watermark (%s)', async (lastFiredAt) => {
    const harness = createStorageHarness();
    try {
      const original = await harness.storage.insert(baseSchedule({ lastFiredAt }));
      const newer = await harness.storage.update(original.id, { lastFiredAt: 200, nextFireAt: 400 });
      expect(await harness.storage.update(original.id, {
        lastFiredAt: 50, nextFireAt: undefined, status: 'expired',
      }, original)).toBeNull();
      expect(await harness.storage.get(original.id)).toEqual(newer);
      expect(await harness.storage.update(original.id, {}, original)).toBeNull();
      expect(await harness.storage.update(original.id, { lastFinishedAt: 300 }, newer!))
        .toMatchObject({ lastFiredAt: 200, nextFireAt: 400, status: 'active', lastFinishedAt: 300 });
      expect(await harness.storage.update(original.id, { lastFinishedAt: 250 }))
        .toMatchObject({ lastFinishedAt: 300 });
      expect(await harness.storage.update(original.id, { lastFinishedAt: 350 }))
        .toMatchObject({ lastFinishedAt: 350 });
    } finally { harness.close(); }
  });

  it('round-trips schedule and run CRUD through SQLite', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({
      id: 'sch-storage',
      name: 'storage smoke',
      primaryHostKey: 'public/cindy-contacts',
      inheritedProjectDir: '/projects/app',
      workingDir: '/checkouts/pr',
      nextFireAt: 1_700_000_120_000,
      providerId: 'anthropic',
    });
    const run: ScheduleRun = {
      id: 'run-storage',
      scheduleId: schedule.id,
      firedAt: 1_700_000_100_000,
      status: 'running',
    };

    try {
      const inserted = await harness.storage.insert(schedule);
      expect(inserted).toEqual(schedule);

      expect(await harness.storage.get(schedule.id)).toEqual(schedule);
      expect((await harness.storage.listActive()).map((item) => item.id)).toEqual([schedule.id]);

      const updated = await harness.storage.update(schedule.id, {
        nextFireAt: undefined,
        status: 'paused',
        updatedAt: 1_700_000_200_000,
      });
      expect(updated?.inheritedProjectDir).toBe('/projects/app');
      expect(updated?.workingDir).toBe('/checkouts/pr');
      expect(updated?.primaryHostKey).toBe(schedule.primaryHostKey);
      expect(updated?.status).toBe('paused');
      expect(updated?.nextFireAt).toBeUndefined();
      expect(await harness.storage.listActive()).toEqual([]);

      await expect(harness.storage.insertRun(run)).resolves.toEqual({
        ...run,
        costUsd: 0,
        estimatedValueUsd: 0,
        costMoney: ZERO_ACTUAL_MONEY,
        estimatedValueMoney: ZERO_ESTIMATED_MONEY,
        costAttribution: 'exact',
      });
      const completed = await harness.storage.updateRun(run.id, {
        finishedAt: 1_700_000_110_000,
        resultText: 'done',
        status: 'success',
      });
      expect(completed).toMatchObject({
        id: run.id,
        resultText: 'done',
        status: 'success',
      });
      expect((await harness.storage.listRuns(schedule.id)).map((item) => item.id)).toEqual([
        run.id,
      ]);

      await expect(harness.storage.deleteRun(run.id)).resolves.toMatchObject({
        id: run.id,
      });
      await harness.storage.delete(schedule.id);
      await expect(harness.storage.get(schedule.id)).resolves.toBeNull();
    } finally {
      harness.close();
    }
  });

  it('returns one latest session mapping plus bounded running and unread rows', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({ id: 'sch-sidebar-index' });
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at)
        VALUES ('sess-sidebar-index', 'Persistent schedule session', 'desktop', 'dialogue', 1, 1)
      `);
      await harness.storage.insert(schedule);
      await harness.storage.insertRun({
        id: 'run-old-read',
        scheduleId: schedule.id,
        sessionId: 'sess-sidebar-index',
        firedAt: 10,
        finishedAt: 11,
        status: 'success',
        readAt: 11,
      });
      await harness.storage.insertRun({
        id: 'run-old-running',
        scheduleId: schedule.id,
        sessionId: 'sess-sidebar-index',
        firedAt: 12,
        status: 'running',
      });
      await harness.storage.insertRun({
        id: 'run-old-unread',
        scheduleId: schedule.id,
        sessionId: 'sess-sidebar-index',
        firedAt: 15,
        finishedAt: 16,
        status: 'failed',
      });
      await harness.storage.insertRun({
        id: 'run-latest-read',
        scheduleId: schedule.id,
        sessionId: 'sess-sidebar-index',
        firedAt: 20,
        finishedAt: 21,
        status: 'success',
        readAt: 21,
      });

      const initial = new Map(
        (await harness.storage.listSidebarIndexRuns()).map((run) => [run.runId, run]),
      );
      expect([...initial.keys()]).toEqual(['run-old-unread', 'run-old-running', 'run-latest-read']);
      expect(initial.get('run-latest-read')?.sessionId).toBe('sess-sidebar-index');
      expect(initial.get('run-old-unread')?.sessionId).toBe('sess-sidebar-index');
      expect(initial.get('run-old-running')?.sessionId).toBeUndefined();

      await harness.storage.deleteRun('run-latest-read');
      const afterDelete = new Map(
        (await harness.storage.listSidebarIndexRuns()).map((run) => [run.runId, run]),
      );
      expect(afterDelete.get('run-old-unread')?.sessionId).toBe('sess-sidebar-index');

      await harness.storage.updateRun('run-old-running', { firedAt: 30 });
      const afterUpdate = new Map(
        (await harness.storage.listSidebarIndexRuns()).map((run) => [run.runId, run]),
      );
      expect(afterUpdate.get('run-old-running')?.sessionId).toBe('sess-sidebar-index');
      expect(afterUpdate.get('run-old-unread')?.sessionId).toBe('sess-sidebar-index');
      expect([...afterUpdate.keys()]).toEqual(['run-old-unread', 'run-old-running']);

      harness.db.run(sql`DELETE FROM sessions WHERE id = 'sess-sidebar-index'`);
      await expect(harness.db.select().from(schema.scheduleSessionLatestRuns)).resolves.toEqual([]);
      expect(
        (await harness.storage.listSidebarIndexRuns()).every((run) => run.sessionId === undefined),
      ).toBe(true);
    } finally {
      harness.close();
    }
  });

  it('retains the latest read interruption and real failure per session alongside unread runs and latest ownership', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({ id: 'sch-failure-history' });
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at)
        VALUES ('sess-failure-history', 'Failure history', 'desktop', 'dialogue', 1, 1)
      `);
      await harness.storage.insert(schedule);
      await harness.storage.insert(baseSchedule({ id: 'sch-latest-owner' }));
      for (const [id, status, firedAt, readAt] of [
        ['old-unread', 'failed', 10, undefined],
        ['old-read', 'failed', 20, 21],
        ['latest-failure', 'interrupted', 30, undefined],
        ['aborted', 'aborted', 40, 41],
      ] as const) {
        await harness.storage.insertRun({
          id,
          status,
          firedAt,
          readAt,
          scheduleId: schedule.id,
          sessionId: 'sess-failure-history',
        });
      }
      await harness.storage.insertRun({
        id: 'latest-success',
        status: 'success',
        firedAt: 50,
        readAt: 51,
        scheduleId: 'sch-latest-owner',
        sessionId: 'sess-failure-history',
      });
      expect((await harness.storage.listSidebarIndexRuns()).map((run) => run.runId)).toEqual([
        'old-unread',
        'latest-failure',
        'old-read',
        'latest-success',
      ]);

      await harness.storage.updateRun('latest-failure', { readAt: 60 });
      await harness.storage.updateRun('old-unread', { readAt: 60 });
      const afterRead = await harness.storage.listSidebarIndexRuns();
      expect(afterRead.map((run) => run.runId)).toEqual(['latest-failure', 'old-read', 'latest-success']);
      expect(afterRead[0]).toMatchObject({
        status: 'interrupted',
        readAt: 60,
        sessionId: 'sess-failure-history',
      });
      expect(afterRead[1]).toMatchObject({ status: 'failed', runId: 'old-read' });
      expect(afterRead[2]).toMatchObject({ scheduleId: 'sch-latest-owner' });
      expect(await harness.storage.listSidebarIndexRuns()).toEqual(afterRead);
      await harness.storage.insertRun({
        id: 'quiet', sessionId: 'sess-failure-history', scheduleId: schedule.id, status: 'failed',
        firedAt: 70, readAt: 71, preRunHookResult: {
          status: 'failed', decision: 'block', transientQuiet: true, exitCode: 1, durationMs: 10,
          stdout: '', stderr: 'gh: HTTP 504', stdoutTruncated: false, stderrTruncated: false,
          timedOut: false, aborted: false,
        },
      });
      for (const compact of [false, true]) {
        const runs = await harness.storage.listSidebarIndexRuns({ compact });
        expect(runs.map((run) => run.runId)).toEqual(['latest-failure', 'old-read', 'quiet']);
        expect(runs[2]).toMatchObject({ status: 'failed', preRunTransientQuiet: true });
      }
    } finally {
      harness.close();
    }
  });

  it('keeps a read execution failure when a newer restart interruption shares its session', async () => {
    const harness = createStorageHarness();
    try {
      harness.db.run(sql`INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at)
        VALUES ('restart-session', 'Restart', 'desktop', 'dialogue', 1, 1)`);
      await harness.storage.insert(baseSchedule({ id: 'restart-schedule' }));
      await harness.storage.insertRun({ id: 'real-failure', scheduleId: 'restart-schedule',
        sessionId: 'restart-session', firedAt: 10, status: 'failed', readAt: 11 });
      await harness.storage.insertRun({ id: 'restart-interruption', scheduleId: 'restart-schedule',
        sessionId: 'restart-session', firedAt: 20, status: 'interrupted', readAt: 21,
        errorMsg: 'app restarted' });
      expect((await harness.storage.listSidebarIndexRuns()).map((run) => run.runId))
        .toEqual(['real-failure', 'restart-interruption']);
    } finally { harness.close(); }
  });

  it('caps unread terminal runs so the sidebar index stays bounded', async () => {
    const harness = createStorageHarness();
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at)
        VALUES ('sess-unread-cap', 'Unread cap', 'desktop', 'dialogue', 1, 1)
      `);
      await harness.storage.insert(baseSchedule({ id: 'sch-unread-cap' }));
      for (let i = 0; i < 250; i += 1) {
        await harness.storage.insertRun({
          id: `unread-${i}`,
          scheduleId: 'sch-unread-cap',
          sessionId: 'sess-unread-cap',
          status: 'failed',
          firedAt: i,
        });
      }
      await harness.storage.insertRun({
        id: 'latest-read',
        scheduleId: 'sch-unread-cap',
        sessionId: 'sess-unread-cap',
        status: 'success',
        firedAt: 1000,
        readAt: 1001,
      });
      const runs = await harness.storage.listSidebarIndexRuns();
      expect(runs.some((run) => run.runId === 'latest-read')).toBe(true);
      expect(runs.filter((run) => run.runId.startsWith('unread-'))).toHaveLength(200);
      expect(runs).toHaveLength(201);
    } finally {
      harness.close();
    }
  });

  it('opens the native unread window only for historical candidates and only once per batch', async () => {
    const { sqlite, db, storage, close } = createStorageHarness();
    try {
      for (const id of ['result', 'failure', 'noise']) await storage.insert(baseSchedule({ id }));
      sqlite.exec(`INSERT INTO sessions (id, title) VALUES ('plain',''), ('latest',''), ('failed',''), ('a',''), ('b','');
        INSERT INTO schedule_runs (id, schedule_id, session_id, fired_at, status, read_at) VALUES
          ('old-success', 'result', 'latest', 1, 'success', 0),
          ('old-failure', 'failure', 'failed', 1, 'failed', NULL),
          ('new-skip', 'failure', 'failed', 2, 'skipped', NULL),
          ('tie-a', 'failure', 'a', 3, 'interrupted', NULL),
          ('read-failure', 'failure', 'a', 4, 'failed', 5),
          ('tie-b', 'result', 'b', 3, 'success', NULL),
          ('read-success', 'result', 'b', 4, 'success', 5);
        WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 199)
        INSERT INTO schedule_runs (id, schedule_id, fired_at, status)
        SELECT 'noise-' || x, 'noise', 10 + x, 'aborted' FROM n;`);
      let windowReads = 0;
      sqlite.function('observe_source', (id, source) => {
        if (id === 'noise') windowReads++;
        return source;
      });
      sqlite.exec('CREATE TEMP VIEW schedules AS SELECT id, observe_source(id, source) AS source FROM main.schedules');
      const read = (ids: string[]) => db.select({ status: scheduleUnreadSessionStatus }).from(schema.sessions)
        .where(inArray(schema.sessions.id, ids)).orderBy(schema.sessions.id);
      expect(await read(['failed', 'latest', 'plain'])).toEqual([{ status: 'error' }, { status: 'done' }, { status: null }]);
      expect(windowReads).toBe(0);
      expect(await read(['b'])).toEqual([{ status: 'done' }]);
      const oneScan = windowReads;
      expect(oneScan).toBeGreaterThan(0);
      windowReads = 0;
      expect(await read(['a', 'b'])).toEqual([{ status: null }, { status: 'done' }]);
      expect(windowReads).toBe(oneScan);
      sqlite.exec("UPDATE schedule_runs SET read_at = 1000 WHERE id = 'noise-1'");
      expect(await read(['a'])).toEqual([{ status: 'error' }]);

      sqlite.exec(`DROP VIEW temp.schedules;
        UPDATE schedule_runs SET status = 'interrupted', read_at = 1000 WHERE id = 'new-skip'`);
      const nativeRuns = await storage.listSidebarIndexRuns();
      expect(nativeRuns.filter(run => run.sessionId === 'failed').map(run => run.runId)).toEqual(['old-failure', 'new-skip']);
      expect(await read(['failed'])).toEqual([{ status: 'error' }]);
      sqlite.exec("UPDATE schedule_runs SET read_at = 1000 WHERE id = 'old-failure'");
      expect(await read(['failed'])).toEqual([{ status: null }]);
    } finally { close(); }
  });

  it('leaves tasks with an unrecovered automation failure out of the automatic-run hold, read or not', async () => {
    const { sqlite, db, storage, close } = createStorageHarness();
    try {
      sqlite.exec("INSERT INTO sessions (id, title) VALUES ('fine',''), ('broken',''), ('recovered',''), ('headless','')");
      for (const [id, targetSessionId] of [['ok', 'fine'], ['bad', 'broken'], ['healed', 'recovered'], ['nosession', 'headless']] as const) {
        await storage.insert(baseSchedule({ id, targetSessionId, nextFireAt: 5_000 }));
      }
      sqlite.exec(`INSERT INTO schedule_runs (id, schedule_id, session_id, fired_at, status, read_at) VALUES
          ('bad-read', 'bad', 'broken', 1, 'failed', 2),
          ('healed-fail', 'healed', 'recovered', 1, 'failed', 2),
          ('healed-ok', 'healed', 'recovered', 3, 'success', 4),
          ('headless-fail', 'nosession', NULL, 1, 'failed', 2)`);
      const timings = await queryAutoRunTimings(db as unknown as Parameters<typeof queryAutoRunTimings>[0]);
      expect([...timings.keys()].sort()).toEqual(['fine', 'recovered']);
      expect([...(await queryAutoRunTimings(db as never, 'broken')).keys()]).toEqual([]);
      expect([...(await queryAutoRunTimings(db as never, 'headless')).keys()]).toEqual([]);
    } finally { close(); }
  });

  it('limits hook evaluation to the newest eligible unread runs across schedules', async () => {
    const harness = createStorageHarness();
    const nativeJson = new Database(':memory:');
    try {
      for (const [id, source] of [
        ['public', 'user'], ['project', 'project'], ['legacy', 'user'], ['routine', 'bot'],
      ] as const) {
        await harness.storage.insert(baseSchedule({ id, source }));
      }
      harness.sqlite.prepare("UPDATE schedules SET source = NULL WHERE id = 'legacy'").run();
      const insert = harness.sqlite.prepare(`INSERT INTO schedule_runs
        (id, schedule_id, fired_at, status, read_at, pre_run_hook_result) VALUES (?, ?, ?, ?, ?, ?)`);
      const runIds = Array.from({ length: 201 }, (_, i) => `bounded-${String(i).padStart(3, '0')}`);
      const statuses = ['success', 'failed', 'aborted', 'interrupted'] as const;
      harness.sqlite.transaction(() => {
        for (const [i, id] of runIds.entries()) {
          insert.run(id, ['public', 'project', 'legacy'][i % 3], Math.floor(i / 2),
            statuses[i % 4], null, JSON.stringify({ runId: id, decision: 'allow' }));
          insert.run(`routine-${i}`, 'routine', 1000 + i, 'success', null, null);
        }
        insert.run('read', 'public', 2000, 'success', 2001, null);
        insert.run('skipped', 'public', 2002, 'skipped', null, null);
      })();
      const evaluatedHooks = new Set<string>();
      const jsonValid = nativeJson.prepare<[string | null], { valid: number }>('SELECT json_valid(?) AS valid');
      harness.sqlite.function('json_valid', { deterministic: true }, (value: string | null) => {
        if (value !== null) evaluatedHooks.add(value);
        return jsonValid.get(value)!.valid;
      });

      const runs = await harness.storage.listSidebarIndexRuns();
      expect(runs.map((run) => run.runId)).toEqual(runIds.slice(1));
      expect(new Set(runs.map((run) => run.status))).toEqual(new Set(statuses));
      expect(new Set(runs.map((run) => run.scheduleId))).toEqual(new Set(['public', 'project', 'legacy']));
      expect(evaluatedHooks).toEqual(new Set(runIds.slice(1).map((runId) =>
        JSON.stringify({ runId, decision: 'allow' }))));
    } finally {
      harness.close();
      nativeJson.close();
    }
  });

  it.each([
    { precheckContext: { script: 'check.mjs', failures: 4, code: 'HTTP 404' } },
    { missingPlugin: { ghostId: 'cindy-github', pluginId: 'p1', name: 'GitHub' } },
    { prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', failures: 3, retryAt: 1_800_000, device: 'Build Mac' } },
  ])('projects the blocked check diagnosis into the sidebar index: %j', async (diagnosis) => {
    const harness = createStorageHarness();
    try {
      harness.sqlite.exec(`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at)
        VALUES ('sess-missing-plugin', 'PR follow-up', 'desktop', 'dialogue', 1, 1)
      `);
      await harness.storage.insert(baseSchedule({ id: 'sch-missing-plugin' }));
      await harness.storage.insertRun({
        id: 'blocked-missing-plugin',
        scheduleId: 'sch-missing-plugin',
        sessionId: 'sess-missing-plugin',
        status: 'failed',
        firedAt: 1,
        errorMsg: 'pre-run hook failed: plugin "GitHub" (cindy-github) is not installed',
        preRunHookResult: {
          status: 'failed', decision: 'block', exitCode: 1, durationMs: 1, stdout: '', stderr: 'MODULE_NOT_FOUND',
          stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
          ...diagnosis,
        },
      });
      const [run] = await harness.storage.listSidebarIndexRuns();
      const [compact] = await harness.storage.listSidebarIndexRuns({ compact: true });
      expect(compact).toMatchObject(diagnosis);
      expect(run).toMatchObject({
        runId: 'blocked-missing-plugin',
        failureKind: 'precheck',
        preRunBlocked: true,
        ...diagnosis,
      });
    } finally {
      harness.close();
    }
  });

  it('counts incomplete error skips but stops at healthy checks, ordinary skips and other automations', async () => {
    const h = createStorageHarness();
    try {
      await h.storage.insert(baseSchedule());
      await h.storage.insert(baseSchedule({ id: 'other' }));
      const skip = { status: 'skipped', decision: 'skip', exitCode: 2, durationMs: 1,
        stdout: JSON.stringify({ incomplete: true, error: 'HTTP 404' }), stderr: '',
        stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false } as const;
      const add = (at: number, hook: NonNullable<ScheduleRun['preRunHookResult']>, scheduleId = 'sch-1') =>
        h.storage.insertRun({ id: 'r' + at, scheduleId, firedAt: at, status: hook.decision === 'block' ? 'failed' : 'skipped', preRunHookResult: hook });
      await add(1, skip);
      await add(2, { ...skip, stdout: '' });
      await add(3, skip);
      await add(4, { ...skip, checkSucceeded: true }, 'other');
      await add(5, skip);
      await add(6, skip);
      expect(await h.storage.previousPrecheckFailures('sch-1', 7)).toBe(3);
      await add(7, { ...skip, status: 'failed', decision: 'block', exitCode: 1, precheckContext: { failures: 4 } });
      expect(await h.storage.previousPrecheckFailures('sch-1', 8)).toBe(4);
      await add(8, { ...skip, checkSucceeded: true });
      expect(await h.storage.previousPrecheckFailures('sch-1', 9)).toBe(0);
    } finally {
      h.close();
    }
  });

  it('reuses the sidebar index snapshot until runs change', async () => {
    const harness = createStorageHarness();
    try {
      await harness.storage.insert(baseSchedule({ id: 'sch-cache' }));
      await harness.storage.insertRun({
        id: 'run-cache-1',
        scheduleId: 'sch-cache',
        status: 'success',
        firedAt: 1,
        readAt: 2,
      });
      const first = await harness.storage.listSidebarIndexRuns();
      const second = await harness.storage.listSidebarIndexRuns();
      expect(second).toBe(first);
      await harness.storage.insertRun({
        id: 'run-cache-2',
        scheduleId: 'sch-cache',
        status: 'failed',
        firedAt: 3,
      });
      const third = await harness.storage.listSidebarIndexRuns();
      expect(third).not.toBe(first);
      expect(third.some((run) => run.runId === 'run-cache-2')).toBe(true);
    } finally {
      harness.close();
    }
  });

  it('validates a cached sidebar index without scanning scheduler tables', async () => {
    const queries: Array<{ query: string; params: unknown[] }> = [];
    const harness = createStorageHarness(queries);
    try {
      await harness.storage.insert(baseSchedule({ id: 'sch-revision' }));
      await harness.storage.insertRun({
        id: 'run-revision',
        scheduleId: 'sch-revision',
        status: 'skipped',
        firedAt: 1,
      });
      const first = await harness.storage.listSidebarIndexRuns();
      queries.length = 0;
      const second = await harness.storage.listSidebarIndexRuns();
      expect(second).toBe(first);
      expect(queries.map((entry) => entry.query)).toEqual([expect.stringMatching(/pragma_data_version/i)]);
    } finally {
      harness.close();
    }
  });

  it('rebuilds the sidebar index after another connection changes scheduler rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sidebar-index-revision-'));
    const path = join(dir, 'schedule.sqlite');
    const first = createStorageHarness(undefined, path);
    const second = new Database(path);
    try {
      await first.storage.insert(baseSchedule({ id: 'sch-other-connection', nextFireAt: 100 }));
      await first.storage.insertRun({
        id: 'run-other-connection',
        scheduleId: 'sch-other-connection',
        status: 'running',
        firedAt: 1,
      });
      const cached = await first.storage.listSidebarIndexRuns();
      expect(await first.storage.listSidebarIndexRuns()).toBe(cached);

      second.prepare(
        "UPDATE schedule_runs SET status = 'success', finished_at = 2 WHERE id = 'run-other-connection'",
      ).run();
      const afterRun = await first.storage.listSidebarIndexRuns();
      expect(afterRun).not.toBe(cached);
      expect(afterRun.find((run) => run.runId === 'run-other-connection')?.status).toBe('success');

      second.prepare(
        "UPDATE schedules SET next_fire_at = 200 WHERE id = 'sch-other-connection'",
      ).run();
      const afterSchedule = await first.storage.listSidebarIndexRuns();
      expect(afterSchedule).not.toBe(afterRun);
      expect(afterSchedule.find((run) => run.runId === 'run-other-connection')?.nextFireAt).toBe(200);
    } finally {
      second.close();
      first.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('coalesces concurrent listSidebarIndexRuns reads without parallel fan-out and isolates post-write reads', async () => {
    const harness = createStorageHarness();
    try {
      await harness.storage.insert(baseSchedule({ id: 'sch-sf' }));
      await harness.storage.insertRun({
        id: 'run-sf-1',
        scheduleId: 'sch-sf',
        status: 'success',
        firedAt: 1,
      });

      let rawAllCalls = 0;
      let active = 0;
      let peak = 0;
      let gate: PromiseWithResolvers<void> | null = null;
      const oldRowsCaptured = Promise.withResolvers<void>();
      const releaseOldRows = Promise.withResolvers<void>();
      let pauseOldRows = false;
      let failNextRawAll = false;
      const transport: DbTransport = {
        async send<R>(op: string, args: unknown): Promise<R> {
          const { sql: querySql, params } = args as { sql: string; params: unknown[] };
          if (op === 'rawAll') {
            rawAllCalls += 1;
            if (failNextRawAll) {
              failNextRawAll = false;
              throw new Error('transient worker read error');
            }
            peak = Math.max(peak, ++active);
            try {
              if (gate) {
                const currentGate = gate;
                gate = null;
                await currentGate.promise;
              }
              const rows = harness.sqlite.prepare(querySql).raw().all(...params);
              if (pauseOldRows && rows.some((row) => Array.isArray(row) && row[0] === 'run-sf-1')) {
                pauseOldRows = false;
                oldRowsCaptured.resolve();
                await releaseOldRows.promise;
              }
              await new Promise<void>((resolve) => setImmediate(resolve));
              return rows as R;
            } finally {
              active -= 1;
            }
          }
          if (op === 'run' || op === 'rawRun') {
            const info = harness.sqlite.prepare(querySql).run(...params);
            return { changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid) } as R;
          }
          throw new Error(`unexpected operation: ${op}`);
        },
        on() {},
        onTerminated() {},
        async close() {},
      };
      const db = createDrizzleProxy(transport) as SchedulerDrizzleDb;
      const coalescingStorage = new DrizzleScheduleStorage(() => db);

      const firstGate = Promise.withResolvers<void>();
      gate = firstGate;
      const concurrent = Array.from({ length: 8 }, () => coalescingStorage.listSidebarIndexRuns());
      await new Promise<void>((resolve) => setImmediate(resolve));
      firstGate.resolve();
      const results = await Promise.all(concurrent);
      for (const runs of results) expect(runs).toBe(results[0]);
      expect(results[0].map((r) => r.runId)).toEqual(['run-sf-1']);
      const singlePassCalls = rawAllCalls;
      expect(singlePassCalls).toBeLessThanOrEqual(12);
      expect(peak).toBe(1);

      const storage = new DrizzleScheduleStorage(() => db);
      pauseOldRows = true;
      const preWriteRead = storage.listSidebarIndexRuns();
      let postWriteRuns: ScheduleSidebarIndexRun[];
      try {
        await Promise.race([
          oldRowsCaptured.promise,
          preWriteRead.then(() => {
            throw new Error('old read completed before capturing unread rows');
          }),
        ]);

        await storage.insertRun({
          id: 'run-sf-2',
          scheduleId: 'sch-sf',
          status: 'failed',
          firedAt: 3,
        });
        const callsBeforeQueue = rawAllCalls;
        const postWriteReads = Array.from({ length: 4 }, () => storage.listSidebarIndexRuns());
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(rawAllCalls).toBe(callsBeforeQueue);
        releaseOldRows.resolve();
        postWriteRuns = await postWriteReads[0];
        for (const read of postWriteReads) expect(await read).toBe(postWriteRuns);
        expect(rawAllCalls - callsBeforeQueue).toBeLessThanOrEqual(2 * singlePassCalls);
        expect(postWriteRuns.some((r) => r.runId === 'run-sf-2')).toBe(true);
      } finally {
        releaseOldRows.resolve();
        await preWriteRead;
      }

      expect((await preWriteRead).map((r) => r.runId)).toEqual(['run-sf-1']);
      const afterSettled = await storage.listSidebarIndexRuns();
      expect(afterSettled).toBe(postWriteRuns);

      failNextRawAll = true;
      await expect(storage.listSidebarIndexRuns()).rejects.toThrow('transient worker read error');
      const recovered = await storage.listSidebarIndexRuns();
      expect(recovered.some((r) => r.runId === 'run-sf-2')).toBe(true);
    } finally {
      harness.close();
    }
  });

  it('rebuilds sidebar index when another writer changes run status or nextFireAt', async () => {
    const harness = createStorageHarness();
    try {
      await harness.storage.insert(baseSchedule({ id: 'sch-ext', nextFireAt: 9_000 }));
      await harness.storage.insertRun({
        id: 'run-ext',
        scheduleId: 'sch-ext',
        status: 'running',
        firedAt: 1,
      });
      const cached = await harness.storage.listSidebarIndexRuns();
      expect(cached.find((run) => run.runId === 'run-ext')).toMatchObject({
        status: 'running',
        nextFireAt: 9_000,
      });
      expect(await harness.storage.listSidebarIndexRuns()).toBe(cached);

      harness.db.run(sql`
        UPDATE schedule_runs SET status = 'success', finished_at = 2 WHERE id = 'run-ext'
      `);
      const afterFinish = await harness.storage.listSidebarIndexRuns();
      expect(afterFinish).not.toBe(cached);
      expect(afterFinish.find((run) => run.runId === 'run-ext')?.status).toBe('success');

      harness.db.run(sql`UPDATE schedules SET next_fire_at = 12000 WHERE id = 'sch-ext'`);
      const afterReschedule = await harness.storage.listSidebarIndexRuns();
      expect(afterReschedule).not.toBe(afterFinish);
      expect(afterReschedule.find((run) => run.runId === 'run-ext')?.nextFireAt).toBe(12_000);

      await harness.storage.insertRun({
        id: 'run-ext-interrupted',
        scheduleId: 'sch-ext',
        status: 'interrupted',
        firedAt: 1,
        finishedAt: 1,
      });
      await harness.storage.insertRun({
        id: 'run-ext-newer',
        scheduleId: 'sch-ext',
        status: 'skipped',
        firedAt: 5,
        finishedAt: 10,
      });
      const cachedWithInterrupted = await harness.storage.listSidebarIndexRuns();
      expect(cachedWithInterrupted.find((run) => run.runId === 'run-ext-interrupted')?.status).toBe('interrupted');
      harness.db.run(sql`
        UPDATE schedule_runs SET status = 'success', finished_at = 5 WHERE id = 'run-ext-interrupted'
      `);
      const afterCrossProcessRecovery = await harness.storage.listSidebarIndexRuns();
      expect(afterCrossProcessRecovery).not.toBe(cachedWithInterrupted);
      expect(afterCrossProcessRecovery.find((run) => run.runId === 'run-ext-interrupted')?.status).toBe('success');
    } finally {
      harness.close();
    }
  });

  it('refreshes plugin eligibility when another writer changes a persistent schedule binding', async () => {
    const { db, storage, close } = createStorageHarness();
    const other = new DrizzleScheduleStorage(() => db);
    try {
      await storage.insert(baseSchedule({ id: 'run-rule' }));
      for (const id of ['old-target', 'new-target']) {
        db.run(sql`INSERT INTO sessions (id, title, source) VALUES (${id}, ${id}, 'scheduler')`);
        await storage.insertRun({
          id, scheduleId: 'run-rule', sessionId: id, firedAt: 1, finishedAt: 2, status: 'success',
        });
      }
      await other.insert(baseSchedule({ id: 'binding', targetSessionId: 'old-target', persistentSession: true }));
      const picker = async (id: string) =>
        (await storage.listSidebarIndexRuns()).findLast(run => run.sessionId === id)?.canSwitchPluginEngine === true;
      await expect(picker('old-target')).resolves.toBe(false);
      await expect(picker('new-target')).resolves.toBe(true);

      await other.update('binding', { targetSessionId: 'new-target' });
      await expect(storage.canSwitchCompletedAutomationSession('old-target')).resolves.toBe(true);
      await expect(storage.canSwitchCompletedAutomationSession('new-target')).resolves.toBe(false);
      await expect(picker('old-target')).resolves.toBe(true);
      await expect(picker('new-target')).resolves.toBe(false);
    } finally {
      close();
    }
  });

  it('recovers warnings per automation without erasing unread history; healthy skips only recover checks', async () => {
    const harness = createStorageHarness();
    try {
      harness.db.run(sql`INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at)
        VALUES ('recovery-session', 'Recovery', 'desktop', 'dialogue', 1, 1)`);
      await harness.storage.insert(baseSchedule({ id: 'recovery-a' }));
      await harness.storage.insert(baseSchedule({ id: 'recovery-b' }));
      const hook = { status: 'failed', decision: 'block', exitCode: 1, durationMs: 1,
        stdout: '', stderr: 'API rate limit already exceeded', stdoutTruncated: false,
        stderrTruncated: false, timedOut: false, aborted: false } as const;
      const insert = (id: string, scheduleId: string, firedAt: number, status: ScheduleRun['status'], extra: Partial<ScheduleRun> = {}) =>
        harness.storage.insertRun({ id, scheduleId, firedAt, status, sessionId: 'recovery-session', ...extra });
      await insert('execution-a', 'recovery-a', 1, 'failed', { readAt: 2, errorMsg: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });
      expect((await harness.storage.listSidebarIndexRuns()).find((r) => r.runId === 'execution-a'))
        .toMatchObject({ errorMsg: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });
      await insert('check-b', 'recovery-b', 3, 'failed', { preRunHookResult: hook });
      const before = await harness.storage.listSidebarIndexRuns();
      expect(before.find((r) => r.runId === 'check-b')).toMatchObject({ failureKind: 'rate-limit', failureRecovered: false });
      await insert('backoff-b', 'recovery-b', 4, 'skipped');
      expect((await harness.storage.listSidebarIndexRuns()).find((r) => r.runId === 'check-b')?.failureRecovered).toBe(false);
      await insert('healthy-b', 'recovery-b', 5, 'skipped', { preRunHookResult: { ...hook, status: 'skipped', decision: 'skip', exitCode: 2, checkSucceeded: true } });
      const recovered = await harness.storage.listSidebarIndexRuns();
      expect(recovered.find((r) => r.runId === 'check-b')).toMatchObject({ status: 'failed', readAt: undefined, failureRecovered: true });
      expect(recovered.find((r) => r.runId === 'execution-a')?.failureRecovered).toBe(false);
      await insert('healthy-a', 'recovery-a', 6, 'skipped', { preRunHookResult: { ...hook, status: 'skipped', decision: 'skip', exitCode: 2, checkSucceeded: true } });
      expect((await harness.storage.listSidebarIndexRuns()).find((r) => r.runId === 'execution-a')).toBeDefined();
      const previousFailure = { firedAt: 1, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', laterRunSucceeded: false };
      expect(await harness.storage.latestClosureFailure('recovery-a', 'recovery-session')).toEqual(previousFailure);
      expect(await harness.storage.latestClosureFailure('recovery-a', 'another-session')).toBeUndefined();
      await insert('success-a', 'recovery-a', 7, 'success', { readAt: 8 });
      expect((await harness.storage.listSidebarIndexRuns()).some((r) => r.runId === 'execution-a')).toBe(false);
      expect((await harness.storage.listRuns('recovery-a', 50)).find((r) => r.id === 'execution-a'))
        .toMatchObject({ status: 'failed', failureRecovered: true });
      expect(await harness.storage.latestClosureFailure('recovery-a', 'recovery-session'))
        .toEqual({ ...previousFailure, laterRunSucceeded: true });
      await insert('new-a', 'recovery-a', 9, 'failed');
      expect((await harness.storage.listSidebarIndexRuns()).find((r) => r.runId === 'new-a')).toMatchObject({ failureRecovered: false, failureKind: 'execution' });
      await harness.storage.insertRun({ id: 'restart-pre-session', scheduleId: 'recovery-b', firedAt: 10, status: 'interrupted', errorMsg: 'app restarted', costAttribution: 'unavailable' });
      await harness.storage.insertRun({ id: 'restart-script', scheduleId: 'recovery-b', firedAt: 10, status: 'interrupted', errorMsg: 'app restarted', costAttribution: 'zero' });
      await harness.storage.insertRun({ id: 'restart-post-check', scheduleId: 'recovery-b', firedAt: 10, status: 'interrupted', errorMsg: 'app restarted', costAttribution: 'unavailable', preRunHookResult: { ...hook, decision: 'run', checkSucceeded: true } });
      await harness.storage.insertRun({ id: 'restart-in-session', scheduleId: 'recovery-b', sessionId: 'recovery-session', firedAt: 10, status: 'interrupted', errorMsg: 'app restarted' });
      await harness.storage.insertRun({ id: 'healthy-after-restart', scheduleId: 'recovery-b', firedAt: 11, status: 'skipped',
        preRunHookResult: { ...hook, status: 'skipped', decision: 'skip', exitCode: 2, checkSucceeded: true } });
      const afterRestartCheck = await harness.storage.listSidebarIndexRuns();
      expect(afterRestartCheck.find((r) => r.runId === 'restart-pre-session')).toMatchObject({ status: 'interrupted', failureRecovered: true });
      expect(afterRestartCheck.find((r) => r.runId === 'restart-script')).toMatchObject({ status: 'interrupted', failureRecovered: false });
      expect(afterRestartCheck.find((r) => r.runId === 'restart-post-check')).toMatchObject({ status: 'interrupted', failureRecovered: false });
      expect(afterRestartCheck.find((r) => r.runId === 'restart-in-session')).toMatchObject({ status: 'interrupted', failureRecovered: false });
      await insert('latest-backoff-b', 'recovery-b', 12, 'skipped');
      expect(await harness.storage.pruneOldSkippedRuns(13, 1)).toBe(2);
      const afterPrune = await harness.storage.listRuns('recovery-b', 50);
      expect(afterPrune.find((run) => run.id === 'check-b')).toMatchObject({ failureRecovered: true });
      expect(afterPrune.find((run) => run.id === 'restart-pre-session')).toMatchObject({ failureRecovered: true });
    } finally { harness.close(); }
  });

  it.each([null, '{broken', '{}', '{"decision":"skip"}'])('classifies and recovers legacy precheck errors when hook metadata is %s', async (hookJson) => {
    const harness = createStorageHarness();
    try {
      harness.db.run(sql`INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at)
        VALUES ('legacy-check-session', 'Check', 'desktop', 'dialogue', 1, 1)`);
      await harness.storage.insert(baseSchedule());
      await harness.storage.insertRun({ id: 'legacy-check', scheduleId: 'sch-1', firedAt: 1,
        status: 'failed', sessionId: 'legacy-check-session', errorMsg: 'pre-run hook blocked: unavailable' });
      harness.db.run(sql`UPDATE schedule_runs SET pre_run_hook_result = ${hookJson} WHERE id = 'legacy-check'`);
      expect(await harness.storage.listSidebarIndexRuns()).toEqual([
        expect.objectContaining({ runId: 'legacy-check', failureKind: 'precheck' }),
      ]);
      expect((await harness.storage.listSidebarIndexRuns())[0]).not.toHaveProperty('preRunBlocked');
      await harness.storage.insertRun({ id: 'execution', scheduleId: 'sch-1', firedAt: 2,
        status: 'failed', sessionId: 'legacy-check-session', errorMsg: 'agent failed' });
      await harness.storage.insertRun({ id: 'healthy', scheduleId: 'sch-1', firedAt: 3, status: 'skipped',
        preRunHookResult: { status: 'skipped', decision: 'skip', exitCode: 2, durationMs: 1,
          stdout: 'CINDY_PRECHECK_OK', stderr: '', stdoutTruncated: false, stderrTruncated: false,
          timedOut: false, aborted: false, checkSucceeded: true } });
      const rows = await harness.storage.listSidebarIndexRuns();
      expect(rows.find((r) => r.runId === 'legacy-check')).toMatchObject({ failureRecovered: true, readAt: undefined });
      expect(rows.find((r) => r.runId === 'execution')).toMatchObject({ failureRecovered: false });
      await harness.storage.updateRun('legacy-check', { readAt: 4 });
      await harness.storage.updateRun('execution', { readAt: 4 });
      await harness.storage.insertRun({ id: 'latest', scheduleId: 'sch-1', firedAt: 5,
        status: 'skipped', sessionId: 'legacy-check-session', readAt: 6 });
      const readRows = await harness.storage.listSidebarIndexRuns();
      expect(readRows.some((r) => r.runId === 'legacy-check')).toBe(false);
      expect(readRows.some((r) => r.runId === 'execution')).toBe(true);
      expect((await harness.storage.listRuns('sch-1', 50)).some((r) => r.id === 'legacy-check')).toBe(true);
    } finally { harness.close(); }
  });

  it('recovers legacy plugin-gate and PR-lookup failures on matching healthy skips without recovering execution failures', async () => {
    const harness = createStorageHarness();
    try {
      harness.db.run(sql`INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at)
        VALUES ('gate-session', 'Gate', 'desktop', 'dialogue', 1, 1)`);
      await harness.storage.insert(baseSchedule({ id: 'gate-sched' }));
      const insert = (id: string, firedAt: number, status: ScheduleRun['status'], extra: Partial<ScheduleRun> = {}) =>
        harness.storage.insertRun({ id, scheduleId: 'gate-sched', firedAt, status, sessionId: 'gate-session', ...extra });
      await insert('legacy-plugin-stop', 1, 'failed', { errorMsg: 'Stopped by plugin "Gate": maintenance' });
      await insert('legacy-plugin-down', 2, 'failed', { errorMsg: 'Plugin "Gate" was unavailable or did not answer; handled by this task\'s failure setting' });
      await insert('legacy-pr-lookup', 3, 'failed', { errorMsg: 'PR status lookup is unavailable on this host' });
      await insert('execution-fail', 4, 'failed', { errorMsg: 'agent turn failed' });
      await insert('fallback-skip', 5, 'skipped', {
        preRunHookResult: {
          status: 'skipped', decision: 'skip', exitCode: 2, durationMs: 1,
          stdout: 'fallback', stderr: '', stdoutTruncated: false, stderrTruncated: false,
          timedOut: false, aborted: false,
        },
      });
      const before = await harness.storage.listSidebarIndexRuns();
      for (const id of ['legacy-plugin-stop', 'legacy-plugin-down', 'legacy-pr-lookup', 'execution-fail']) {
        expect(before.find((r) => r.runId === id)?.failureRecovered).toBe(false);
      }

      const healthy = (id: string, firedAt: number, checkSource?: 'plugin' | 'pr-status') =>
        insert(id, firedAt, 'skipped', {
          preRunHookResult: {
            status: 'skipped', decision: 'skip', exitCode: checkSource ? null : 2, durationMs: 1,
            stdout: 'ok', stderr: '', stdoutTruncated: false, stderrTruncated: false,
            timedOut: false, aborted: false, checkSucceeded: true, checkSource,
          },
        });
      await insert('structured-pr-lookup', 5, 'failed', {
        preRunHookResult: {
          status: 'failed', decision: 'block', checkSource: 'pr-status', exitCode: null, durationMs: 1,
          stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
          timedOut: false, aborted: false, error: 'gh auth expired',
        },
      });
      await healthy('healthy-script', 6);
      const failuresAfter = async () => (await harness.storage.listRuns('gate-sched', 50))
        .filter((run) => run.status === 'failed' && !run.failureRecovered).map((run) => run.id).sort();
      expect(await failuresAfter()).toEqual([
        'execution-fail', 'legacy-plugin-down', 'legacy-plugin-stop', 'legacy-pr-lookup', 'structured-pr-lookup',
      ]);
      await insert('script-failure', 7, 'failed', { errorMsg: 'pre-run hook failed: script unavailable' });
      await healthy('healthy-plugin', 8, 'plugin');
      expect(await failuresAfter()).toEqual(['execution-fail', 'legacy-pr-lookup', 'script-failure', 'structured-pr-lookup']);
      await healthy('healthy-pr', 9, 'pr-status');
      expect(await failuresAfter()).toEqual(['execution-fail', 'script-failure']);
      await healthy('script-retry', 10);
      expect(await failuresAfter()).toEqual(['execution-fail']);
      await insert('later-plain-skip', 11, 'skipped');
      await harness.storage.pruneOldSkippedRuns(12, 1);
      expect(await failuresAfter()).toEqual(['execution-fail']);
      const fullRows = await harness.storage.listSidebarIndexRuns();
      expect(fullRows.find((r) => r.runId === 'legacy-plugin-stop')?.failureRecovered).toBe(true);
      expect(fullRows.find((r) => r.runId === 'legacy-plugin-down')?.failureRecovered).toBe(true);
      expect(fullRows.find((r) => r.runId === 'legacy-pr-lookup')?.failureRecovered).toBe(true);
      expect(fullRows.find((r) => r.runId === 'execution-fail')?.failureRecovered).toBe(false);

      const compactRows = await harness.storage.listSidebarIndexRuns({ compact: true });
      expect(compactRows.find((r) => r.runId === 'legacy-plugin-stop')).toBeUndefined();
      expect(compactRows.find((r) => r.runId === 'legacy-plugin-down')).toBeUndefined();
      expect(compactRows.find((r) => r.runId === 'legacy-pr-lookup')).toBeUndefined();
      expect(compactRows.find((r) => r.runId === 'execution-fail')).toMatchObject({
        runId: 'execution-fail',
        status: 'failed',
      });
      expect(compactRows.find((r) => r.runId === 'execution-fail')?.failureRecovered).not.toBe(true);
    } finally { harness.close(); }
  });

  it('recovers legacy primary-host plugin-gate and PR-lookup failures that persisted the host-only verification result', async () => {
    const harness = createStorageHarness();
    try {
      harness.db.run(sql`INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at)
        VALUES ('host-gate-session', 'Host gate', 'desktop', 'dialogue', 1, 1)`);
      await harness.storage.insert(baseSchedule({ id: 'host-gate-sched', primaryHostKey: 'public/cindy-contacts' }));
      const hostOnly = {
        status: 'passed', decision: 'run', exitCode: 0, durationMs: 0,
        stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
        timedOut: false, aborted: false,
        automationHost: { reason: 'HOST_VERIFIED', hostOnly: true },
      } as const;
      const insert = (id: string, firedAt: number, status: ScheduleRun['status'], extra: Partial<ScheduleRun> = {}) =>
        harness.storage.insertRun({ id, scheduleId: 'host-gate-sched', firedAt, status, sessionId: 'host-gate-session', ...extra });
      await insert('host-plugin-stop', 1, 'failed', {
        errorMsg: 'Stopped by plugin "Gate": maintenance', preRunHookResult: hostOnly,
      });
      await insert('host-pr-lookup', 2, 'failed', {
        errorMsg: 'PR status lookup is unavailable on this host', preRunHookResult: hostOnly,
      });
      await insert('host-exec-fail', 3, 'failed', {
        errorMsg: 'agent turn failed', preRunHookResult: hostOnly,
      });
      const healthy = (id: string, firedAt: number, checkSource?: 'plugin' | 'pr-status') =>
        insert(id, firedAt, 'skipped', {
          preRunHookResult: {
            status: 'skipped', decision: 'skip', exitCode: checkSource ? null : 2, durationMs: 1,
            stdout: 'ok', stderr: '', stdoutTruncated: false, stderrTruncated: false,
            timedOut: false, aborted: false, checkSucceeded: true, checkSource,
            automationHost: { reason: 'HOST_VERIFIED', hostOnly: true },
          },
        });
      const failuresAfter = async () => (await harness.storage.listRuns('host-gate-sched', 50))
        .filter((run) => run.status === 'failed' && !run.failureRecovered).map((run) => run.id).sort();
      await healthy('healthy-script', 4);
      expect(await failuresAfter()).toEqual(['host-exec-fail', 'host-plugin-stop', 'host-pr-lookup']);
      await healthy('healthy-plugin', 5, 'plugin');
      expect(await failuresAfter()).toEqual(['host-exec-fail', 'host-pr-lookup']);
      await healthy('healthy-pr', 6, 'pr-status');
      expect(await failuresAfter()).toEqual(['host-exec-fail']);
    } finally { harness.close(); }
  });

  it('recovers an unbound interrupted app-restart row that persisted only the host-only verification result', async () => {
    const harness = createStorageHarness();
    try {
      await harness.storage.insert(baseSchedule({ id: 'host-restart-sched', primaryHostKey: 'public/cindy-contacts' }));
      const hostOnly = {
        status: 'passed', decision: 'run', exitCode: 0, durationMs: 0,
        stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
        timedOut: false, aborted: false,
        automationHost: { reason: 'HOST_VERIFIED', hostOnly: true },
      } as const;
      await harness.storage.insertRun({ id: 'host-restart', scheduleId: 'host-restart-sched', firedAt: 1,
        status: 'interrupted', errorMsg: 'app restarted', costAttribution: 'unavailable', preRunHookResult: hostOnly });
      const scriptHook = {
        status: 'passed', decision: 'run', exitCode: 0, durationMs: 0,
        stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
        timedOut: false, aborted: false,
      } as const;
      await harness.storage.insertRun({ id: 'script-restart', scheduleId: 'host-restart-sched', firedAt: 2,
        status: 'interrupted', errorMsg: 'app restarted', costAttribution: 'unavailable', preRunHookResult: scriptHook });
      await harness.storage.insertRun({ id: 'healthy-script', scheduleId: 'host-restart-sched', firedAt: 3, status: 'skipped',
        preRunHookResult: {
          status: 'skipped', decision: 'skip', exitCode: 2, durationMs: 1,
          stdout: 'ok', stderr: '', stdoutTruncated: false, stderrTruncated: false,
          timedOut: false, aborted: false, checkSucceeded: true,
          automationHost: { reason: 'HOST_VERIFIED', hostOnly: true },
        } });
      const remaining = (await harness.storage.listRuns('host-restart-sched', 50))
        .filter((run) => run.status === 'interrupted' && !run.failureRecovered).map((run) => run.id);
      expect(remaining).toEqual(['script-restart']);
    } finally { harness.close(); }
  });

  it('projects public unread runs for the requested session and observes recovery on the same automation', async () => {
    const harness = createStorageHarness();
    try {
      harness.sqlite.exec("INSERT INTO sessions (id, title) VALUES ('task', 'Task'), ('other', 'Other')");
      await harness.storage.insert(baseSchedule({ id: 'public' }));
      await harness.storage.insert(baseSchedule({ id: 'legacy' }));
      await harness.storage.insert(baseSchedule({ id: 'routine', source: 'bot' }));
      harness.sqlite.exec(`UPDATE schedules SET source = NULL WHERE id = 'legacy';
        INSERT INTO schedule_runs (id, schedule_id, session_id, fired_at, status, error_msg, pre_run_hook_result) VALUES
          ('result', 'public', 'task', 1, 'success', NULL, NULL),
          ('check', 'legacy', 'task', 2, 'failed', 'pre-run hook failed: old format', '{broken'),
          ('aborted', 'public', 'task', 3, 'aborted', NULL, NULL),
          ('private', 'routine', 'task', 4, 'failed', NULL, NULL),
          ('unrelated', 'public', 'other', 5, 'interrupted', NULL, NULL)`);
      const read = async () => {
        const [row] = await harness.db.select({ status: scheduleUnreadSessionStatus }).from(schema.sessions)
          .where(eq(schema.sessions.id, 'task'));
        return row.status;
      };
      expect(await read()).toBe('error');
      harness.sqlite.exec(`INSERT INTO schedule_runs (id, schedule_id, session_id, fired_at, status, pre_run_hook_result)
        VALUES ('recheck', 'legacy', 'other', 2, 'skipped', '{"checkSucceeded":true}')`);
      expect(await read()).toBe('done');
      await harness.storage.markRunRead('result');
      expect(await read()).toBeNull();
    } finally { harness.close(); }
  });

  it.each([
    ['single PR', 'PR merged; follow-up ended: https://github.com/makecindy/cindy/pull/17412'],
    ['multiple PRs', 'All followed PRs merged; follow-up ended: https://github.com/makecindy/cindy/pull/1 https://github.com/makecindy/cindy/pull/2'],
  ])('recovers precheck warnings on merged PR follow-up end (%s), preserves recovery across pruning, and keeps execution failures unresolved', async (_label, endedText) => {
    const harness = createStorageHarness();
    try {
      harness.db.run(sql`INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at)
        VALUES ('pr-only-check', 'PR Check Only', 'desktop', 'project', 1, 1),
               ('pr-with-exec', 'PR With Exec', 'desktop', 'project', 1, 1)`);
      await harness.storage.insert(baseSchedule({
        id: 'sch-pr-check',
        targetSessionId: 'pr-only-check',
        status: 'expired',
        expireAt: 50,
      }));
      await harness.storage.insert(baseSchedule({
        id: 'sch-pr-exec',
        targetSessionId: 'pr-with-exec',
        status: 'expired',
        expireAt: 50,
      }));
      const blockedHook = {
        status: 'failed',
        decision: 'block',
        exitCode: null,
        durationMs: 1,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
        spawnError: 'spawn /bin/sh ENOENT',
        error: 'spawn /bin/sh ENOENT',
      } as const;

      await harness.storage.insertRun({
        id: 'pr-precheck-fail',
        scheduleId: 'sch-pr-check',
        sessionId: 'pr-only-check',
        firedAt: 10,
        finishedAt: 11,
        status: 'failed',
        errorMsg: 'pre-run hook failed: spawn /bin/sh ENOENT',
        preRunHookResult: blockedHook,
      });
      await harness.storage.insertRun({
        id: 'pr-spoofed-hook-skip',
        scheduleId: 'sch-pr-check',
        firedAt: 15,
        finishedAt: 16,
        status: 'skipped',
        resultText: endedText,
        preRunHookResult: { ...blockedHook, status: 'skipped', decision: 'skip', exitCode: 2, error: undefined, spawnError: undefined },
      });

      const readSidebarStatus = async (sessionId: string) => {
        const [row] = await harness.db.select({ status: scheduleUnreadSessionStatus }).from(schema.sessions)
          .where(eq(schema.sessions.id, sessionId));
        return row.status;
      };
      expect(await readSidebarStatus('pr-only-check')).toBe('error');
      expect((await harness.storage.listSidebarIndexRuns()).find((r) => r.runId === 'pr-precheck-fail')?.failureRecovered).toBe(false);

      await harness.storage.insertRun({
        id: 'pr-follow-ended',
        scheduleId: 'sch-pr-check',
        firedAt: 20,
        finishedAt: 21,
        status: 'skipped',
        costAttribution: 'zero',
        resultText: endedText,
        readAt: 21,
      });

      expect(await readSidebarStatus('pr-only-check')).toBeNull();
      expect((await harness.storage.listSidebarIndexRuns()).find((r) => r.runId === 'pr-precheck-fail')).toMatchObject({
        status: 'failed',
        failureRecovered: true,
      });
      expect((await harness.storage.listSidebarIndexRuns({ compact: true })).find((r) => r.runId === 'pr-precheck-fail')).toMatchObject({
        status: 'failed',
        failureRecovered: true,
      });
      expect((await harness.storage.listRuns('sch-pr-check', 50)).find((r) => r.id === 'pr-precheck-fail')).toMatchObject({
        failureRecovered: true,
      });

      await harness.storage.insertRun({
        id: 'later-plain-skip',
        scheduleId: 'sch-pr-check',
        firedAt: 30,
        finishedAt: 31,
        status: 'skipped',
        readAt: 31,
      });
      expect(await harness.storage.pruneOldSkippedRuns(40, 1)).toBe(1);
      const afterPrune = await harness.storage.listRuns('sch-pr-check', 50);
      expect(afterPrune.some((r) => r.id === 'pr-spoofed-hook-skip')).toBe(false);
      expect(afterPrune.some((r) => r.id === 'pr-follow-ended')).toBe(true);
      expect(afterPrune.find((r) => r.id === 'pr-precheck-fail')).toMatchObject({ failureRecovered: true });

      await harness.storage.insertRun({
        id: 'pr-fail-after-end',
        scheduleId: 'sch-pr-check',
        sessionId: 'pr-only-check',
        firedAt: 45,
        finishedAt: 46,
        status: 'failed',
        errorMsg: 'pre-run hook failed: manual retry',
        preRunHookResult: blockedHook,
      });
      expect((await harness.storage.listSidebarIndexRuns()).find((r) => r.runId === 'pr-fail-after-end')?.failureRecovered).toBe(false);

      await harness.storage.insert(baseSchedule({
        id: 'sch-pr-host-only',
        targetSessionId: 'pr-only-check',
        status: 'expired',
        expireAt: 50,
      }));
      await harness.storage.insertRun({
        id: 'host-only-rate-limit',
        scheduleId: 'sch-pr-host-only',
        sessionId: 'pr-only-check',
        firedAt: 10,
        finishedAt: 11,
        status: 'failed',
        errorMsg: 'pre-run hook failed with exit code 1: rate limit',
        preRunHookResult: { ...blockedHook, stderr: 'API rate limit exceeded' },
      });
      await harness.storage.insertRun({
        id: 'host-only-unbound-restart',
        scheduleId: 'sch-pr-host-only',
        firedAt: 12,
        status: 'interrupted',
        errorMsg: 'app restarted',
        costAttribution: 'unavailable',
      });
      await harness.storage.insertRun({
        id: 'host-only-ended',
        scheduleId: 'sch-pr-host-only',
        firedAt: 20,
        finishedAt: 21,
        status: 'skipped',
        costAttribution: 'zero',
        resultText: endedText,
        readAt: 21,
        preRunHookResult: {
          status: 'passed',
          decision: 'run',
          exitCode: 0,
          durationMs: 0,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          automationHost: { reason: 'HOST_VERIFIED', hostOnly: true },
        },
      });
      const hostOnlyRuns = await harness.storage.listRuns('sch-pr-host-only', 50);
      expect(hostOnlyRuns.find((r) => r.id === 'host-only-rate-limit')?.failureRecovered).toBe(true);
      expect(hostOnlyRuns.find((r) => r.id === 'host-only-unbound-restart')?.failureRecovered).toBe(true);
      await harness.storage.insertRun({
        id: 'host-only-plain-skip',
        scheduleId: 'sch-pr-host-only',
        firedAt: 30,
        finishedAt: 31,
        status: 'skipped',
        readAt: 31,
      });
      await harness.storage.pruneOldSkippedRuns(40, 1);
      expect((await harness.storage.listRuns('sch-pr-host-only', 50)).some((r) => r.id === 'host-only-ended')).toBe(true);

      await harness.storage.insertRun({
        id: 'pr-exec-fail',
        scheduleId: 'sch-pr-exec',
        sessionId: 'pr-with-exec',
        firedAt: 10,
        finishedAt: 11,
        status: 'failed',
        errorMsg: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
        readAt: 12,
      });
      await harness.storage.insertRun({
        id: 'pr-exec-precheck-fail',
        scheduleId: 'sch-pr-exec',
        sessionId: 'pr-with-exec',
        firedAt: 20,
        finishedAt: 21,
        status: 'failed',
        errorMsg: 'pre-run hook failed: spawn /bin/sh ENOENT',
        preRunHookResult: blockedHook,
        readAt: 22,
      });
      await harness.storage.insertRun({
        id: 'pr-exec-ended',
        scheduleId: 'sch-pr-exec',
        firedAt: 30,
        finishedAt: 31,
        status: 'skipped',
        costAttribution: 'zero',
        resultText: endedText,
        readAt: 31,
      });

      const execIndex = await harness.storage.listSidebarIndexRuns();
      expect(execIndex.find((r) => r.runId === 'pr-exec-precheck-fail')?.failureRecovered).toBe(true);
      expect(execIndex.find((r) => r.runId === 'pr-exec-fail')?.failureRecovered).toBe(false);
      const compactExecIndex = await harness.storage.listSidebarIndexRuns({ compact: true });
      expect(compactExecIndex.find((r) => r.runId === 'pr-exec-precheck-fail')?.failureRecovered).toBe(true);
      expect(compactExecIndex.find((r) => r.runId === 'pr-exec-fail')).toMatchObject({
        errorMsg: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
        failureKind: 'execution',
      });
      expect(await harness.storage.latestClosureFailure('sch-pr-exec', 'pr-with-exec')).toEqual({
        firedAt: 10,
        errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
        laterRunSucceeded: false,
      });
    } finally { harness.close(); }
  });

  it('keeps renamed legacy aliases from the latest-session projection', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({
      id: 'sch-renamed-legacy',
      name: 'new automation name',
      workingDir: '/repo',
    });
    try {
      harness.db.run(sql`
        INSERT INTO sessions (
          id, title, source, workspace_kind, working_dir, created_at, updated_at
        ) VALUES
          (
            'sess-renamed-anchor', '[Schedule] old automation name', 'scheduler',
            'project', '/repo', 1, 1
          ),
          (
            'sess-renamed-orphan', '[Schedule] old automation name', 'scheduler',
            'project', '/repo', 2, 2
          )
      `);
      await harness.storage.insert(schedule);
      enableLegacySessionFallback(harness, schedule.id);
      await harness.storage.insertRun({
        id: 'run-renamed-anchor',
        scheduleId: schedule.id,
        sessionId: 'sess-renamed-anchor',
        firedAt: 10,
        finishedAt: 11,
        status: 'success',
        readAt: 11,
      });

      const runs = await harness.storage.listSidebarIndexRuns();

      expect(runs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            runId: 'run-renamed-anchor',
            scheduleId: schedule.id,
            sessionId: 'sess-renamed-anchor',
          }),
          expect.objectContaining({
            runId: 'legacy-session:sess-renamed-orphan',
            scheduleId: schedule.id,
            sessionId: 'sess-renamed-orphan',
          }),
        ]),
      );
      expect(runs).toHaveLength(2);
    } finally {
      harness.close();
    }
  });

  it('hydrates exact run cost from persisted assistant runId metadata', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({ id: 'sch-run-cost' });
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at, total_cost_usd)
        VALUES ('sess-run-cost', 'Persistent schedule session', 'desktop', 'dialogue', 1, 1, 0)
      `);
      await harness.storage.insert(schedule);
      await harness.storage.insertRun({
        id: 'run-exact',
        scheduleId: schedule.id,
        sessionId: 'sess-run-cost',
        firedAt: 10,
        finishedAt: 20,
        status: 'success',
      });
      harness.db.run(sql`
        INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES
          ('run-exact-assistant-1', 'run-exact-assistant-1', 'sess-run-cost', 'assistant', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-run-cost","runId":"run-exact"},"turnCostUsd":0.42,"turnUsageDetails":{"inputTokens":100,"outputTokens":20,"cacheReadTokens":30,"cacheCreateTokens":5}}', 11),
          ('run-exact-assistant-2', 'run-exact-assistant-2', 'sess-run-cost', 'assistant', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-run-cost","runId":"run-exact"},"turnCostUsd":0.29,"turnCostIsEstimate":true,"turnUsageDetails":{"inputTokens":200,"outputTokens":25,"cacheReadTokens":50,"cacheCreateTokens":0}}', 12)
      `);

      await expect(harness.storage.listRuns(schedule.id)).resolves.toEqual([
        expect.objectContaining({
          id: 'run-exact',
          costUsd: 0,
          estimatedValueUsd: 0,
          costMoney: actualMoneyFromLegacyUsd(0.42),
          estimatedValueMoney: estimatedMoneyFromLegacyUsd(0.29),
          totalTokens: 430,
          costAttribution: 'exact',
        }),
      ]);
    } finally {
      harness.close();
    }
  });

  it('isolates two schedules and manual turns inside one persistent session', async () => {
    const harness = createStorageHarness();
    const scheduleA = baseSchedule({ id: 'sch-a', targetSessionId: 'sess-shared' });
    const scheduleB = baseSchedule({ id: 'sch-b', targetSessionId: 'sess-shared' });
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at, total_cost_usd)
        VALUES ('sess-shared', 'Shared persistent session', 'desktop', 'dialogue', 1, 1, 1.1)
      `);
      await harness.storage.insert(scheduleA);
      await harness.storage.insert(scheduleB);
      for (const run of [
        { id: 'run-a1', scheduleId: 'sch-a', firedAt: 10 },
        { id: 'run-b1', scheduleId: 'sch-b', firedAt: 30 },
        { id: 'run-a2', scheduleId: 'sch-a', firedAt: 50 },
      ]) {
        await harness.storage.insertRun({
          ...run,
          sessionId: 'sess-shared',
          finishedAt: run.firedAt + 5,
          status: 'success',
        });
      }
      harness.db.run(sql`
        INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES
          ('user-a1', 'user-a1', 'sess-shared', 'user', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-a","runId":"run-a1"}}', 10),
          ('assistant-a1', 'assistant-a1', 'sess-shared', 'assistant', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-a","runId":"run-a1"},"turnCostUsd":0.1}', 11),
          ('manual-user', 'manual-user', 'sess-shared', 'user', '{}', NULL, 20),
          ('manual-assistant', 'manual-assistant', 'sess-shared', 'assistant', '{}',
            '{"turnCostUsd":0.5}', 21),
          ('user-b1', 'user-b1', 'sess-shared', 'user', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-b","runId":"run-b1"}}', 30),
          ('assistant-b1', 'assistant-b1', 'sess-shared', 'assistant', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-b","runId":"run-b1"},"turnCostUsd":0.2}', 31),
          ('user-a2', 'user-a2', 'sess-shared', 'user', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-a","runId":"run-a2"}}', 50),
          ('assistant-a2', 'assistant-a2', 'sess-shared', 'assistant', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-a","runId":"run-a2"},"turnCostUsd":0.3}', 51)
      `);

      const summaries = new Map(
        (await harness.storage.listCostSummaries()).map((summary) => [summary.scheduleId, summary]),
      );
      expect(summaries.get('sch-a')).toMatchObject({
        totalMoney: actualMoneyFromLegacyUsd(0.4),
        totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
        totalCostUsd: expect.closeTo(0.4, 10),
        totalEstimatedValueUsd: 0,
      });
      expect(summaries.get('sch-b')).toMatchObject({
        totalMoney: actualMoneyFromLegacyUsd(0.2),
        totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
        totalCostUsd: expect.closeTo(0.2, 10),
        totalEstimatedValueUsd: 0,
      });
      expect(await harness.storage.listRuns('sch-a')).toEqual([
        expect.objectContaining({
          id: 'run-a2',
          costMoney: actualMoneyFromLegacyUsd(0.3),
        }),
        expect.objectContaining({
          id: 'run-a1',
          costMoney: actualMoneyFromLegacyUsd(0.1),
        }),
      ]);
      expect(await harness.storage.listRuns('sch-b')).toEqual([
        expect.objectContaining({
          id: 'run-b1',
          costMoney: actualMoneyFromLegacyUsd(0.2),
        }),
      ]);
    } finally {
      harness.close();
    }
  });

  it('matches expireAt before applying a guarded status update', async () => {
    const harness = createStorageHarness();
    try {
      const original = await harness.storage.insert(baseSchedule({ expireAt: 1_800_000_000_000 }));
      await harness.storage.update(original.id, { expireAt: original.expireAt! + 60_000 });
      expect(await harness.storage.update(original.id, { status: 'expired', nextFireAt: undefined }, original)).toBeNull();
      expect((await harness.storage.get(original.id))?.status).toBe('active');
    } finally { harness.close(); }
  });

  it('rejects a PR expiry write after the PR binding changed', async () => {
    const harness = createStorageHarness();
    try {
      const original = await harness.storage.insert(baseSchedule({
        prTrigger: { url: 'https://github.com/owner/repo/pull/7', change: 'any' },
      }));
      const replacement = { url: 'https://github.com/owner/repo/pull/8', change: 'any' } as const;
      await harness.storage.update(original.id, { prTrigger: replacement });
      expect(await harness.storage.update(original.id, { expireAt: 1_800_000_000_000 },
        original, 'pr-follow-expiry')).toBeNull();
      const current = await harness.storage.get(original.id);
      expect(current).toMatchObject({ prTrigger: replacement, status: 'active', expireAt: undefined });
      const expireAt = 1_800_000_000_000;
      expect(await harness.storage.update(original.id, { expireAt }, current!, 'pr-follow-expiry'))
        .toMatchObject({ prTrigger: replacement, expireAt });
    } finally { harness.close(); }
  });

  it('claimDueFire: CAS 命中时置空 next_fire_at 并返回行;不命中不动行', async () => {
    const harness = createStorageHarness();
    const due = 1_700_000_060_000;
    try {
      await harness.storage.insert(baseSchedule({ id: 'sch-claim', nextFireAt: due }));

      expect(await harness.storage.claimDueFire('sch-claim', due + 1)).toBeNull();
      expect((await harness.storage.get('sch-claim'))?.nextFireAt).toBe(due);

      const beforeEdit = await harness.storage.get('sch-claim');
      await harness.storage.update('sch-claim', {
        preRunHook: { command: 'exit 1' }, updatedAt: beforeEdit!.updatedAt + 1,
      });
      expect(await harness.storage.claimDueFire('sch-claim', due, beforeEdit!.updatedAt)).toBeNull();
      expect((await harness.storage.get('sch-claim'))?.nextFireAt).toBe(due);

      const claimed = await harness.storage.claimDueFire('sch-claim', due);
      expect(claimed?.id).toBe('sch-claim');
      expect(claimed?.nextFireAt).toBeUndefined();

      expect(await harness.storage.claimDueFire('sch-claim', due)).toBeNull();
    } finally {
      harness.close();
    }
  });

  it('rejects a stale CAS scheduling write after a concurrent preRunHook config edit even in the same millisecond', async () => {
    const harness = createStorageHarness();
    const due = 1_700_000_060_000;
    try {
      await harness.storage.insert(baseSchedule({
        id: 'sch-cas-hook',
        nextFireAt: due,
        preRunHook: { command: 'node /skills/broken.mjs' },
      }));
      const claimed = await harness.storage.claimDueFire('sch-cas-hook', due);
      expect(claimed).not.toBeNull();
      const edited = await harness.storage.update('sch-cas-hook', {
        preRunHook: { command: 'node /skills/fixed.mjs' },
      });
      expect(edited?.scheduleRevision).toBe((claimed!.scheduleRevision ?? 0) + 1);
      expect(await harness.storage.update('sch-cas-hook', {
        nextFireAt: due + 15 * 60_000,
      }, claimed!)).toBeNull();
    } finally {
      harness.close();
    }
  });

  it('ownsPersistedPersistentBackoff ignores arbitrary hostOnly runs and respects newer healthy skip/run authority', async () => {
    const harness = createStorageHarness();
    const baseAt = 1_700_000_000_000;
    const backoffUntil = baseAt + 15 * 60_000;
    try {
      await harness.storage.insert(baseSchedule({
        id: 'sch-backoff-sql',
        nextFireAt: backoffUntil,
        preRunHook: { command: 'node /skills/check.mjs' },
      }));
      await harness.storage.insertRun({
        id: 'run-backoff',
        scheduleId: 'sch-backoff-sql',
        firedAt: baseAt,
        finishedAt: baseAt + 100,
        status: 'failed',
        preRunHookResult: {
          status: 'failed',
          decision: 'block',
          exitCode: null,
          durationMs: 100,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          spawnError: 'working directory does not exist: /removed',
          persistentBackoffUntil: backoffUntil,
        },
      });
      for (let i = 1; i <= 12; i += 1) {
        await harness.storage.insertRun({
          id: `run-host-only-${i}`,
          scheduleId: 'sch-backoff-sql',
          firedAt: baseAt + i * 1_000,
          finishedAt: baseAt + i * 1_000 + 50,
          status: 'failed',
          preRunHookResult: {
            status: 'failed',
            decision: 'block',
            exitCode: null,
            durationMs: 50,
            stdout: '',
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
            timedOut: false,
            aborted: false,
            automationHost: { reason: 'HOST_UNAVAILABLE', hostOnly: true },
          },
        });
      }
      await harness.storage.insertRun({
        id: 'run-manual-fail',
        scheduleId: 'sch-backoff-sql',
        firedAt: baseAt + 20_000,
        finishedAt: baseAt + 20_050,
        status: 'failed',
        preRunHookResult: {
          status: 'failed',
          decision: 'block',
          exitCode: null,
          durationMs: 50,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          spawnError: 'working directory does not exist: /removed',
        },
      });

      expect(await harness.storage.ownsPersistedPersistentBackoff('sch-backoff-sql', backoffUntil)).toBe(true);
      expect(await harness.storage.ownsPersistedPersistentBackoff('sch-backoff-sql', backoffUntil + 1)).toBe(false);

      await harness.storage.insertRun({
        id: 'run-healthy-skip',
        scheduleId: 'sch-backoff-sql',
        firedAt: baseAt + 30_000,
        finishedAt: baseAt + 30_050,
        status: 'skipped',
        preRunHookResult: {
          status: 'skipped',
          decision: 'skip',
          exitCode: 2,
          durationMs: 50,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          checkSucceeded: true,
          nextCheckAt: baseAt + 6 * 60 * 60_000,
        },
      });
      expect(await harness.storage.ownsPersistedPersistentBackoff('sch-backoff-sql', backoffUntil)).toBe(false);
      expect(
        await harness.storage.ownsPersistedPersistentBackoff('sch-backoff-sql', backoffUntil, 'run-healthy-skip'),
      ).toBe(true);
    } finally {
      harness.close();
    }
  });

  it('getTransientPrecheckOutageState treats transient spawnError errnos as transient without misclassifying workdir-unavailable paths', async () => {
    const harness = createStorageHarness();
    const baseAt = 1_700_000_000_000;
    try {
      await harness.storage.insert(baseSchedule({
        id: 'sch-spawn-sql',
        preRunHook: { command: 'node /skills/check.mjs' },
      }));
      await harness.storage.insertRun({
        id: 'run-workdir-eagain',
        scheduleId: 'sch-spawn-sql',
        firedAt: baseAt,
        finishedAt: baseAt + 50,
        status: 'failed',
        preRunHookResult: {
          status: 'failed',
          decision: 'block',
          exitCode: null,
          durationMs: 50,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          spawnError: 'working directory does not exist: /tmp/EAGAIN',
        },
      });
      expect(await harness.storage.getTransientPrecheckOutageState('sch-spawn-sql', 'next-1')).toEqual({
        firstUnrecoveredFiredAt: null,
        lastEscalatedFiredAt: null,
      });

      await harness.storage.insertRun({
        id: 'run-exe-eagain-enoent',
        scheduleId: 'sch-spawn-sql',
        firedAt: baseAt + 5_000,
        finishedAt: baseAt + 5_050,
        status: 'failed',
        preRunHookResult: {
          status: 'failed',
          decision: 'block',
          exitCode: null,
          durationMs: 50,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          spawnError: 'spawn /tmp/EAGAIN/nonexistent-review-shell ENOENT',
        },
      });
      expect(await harness.storage.getTransientPrecheckOutageState('sch-spawn-sql', 'next-1b')).toEqual({
        firstUnrecoveredFiredAt: null,
        lastEscalatedFiredAt: null,
      });

      await harness.storage.insertRun({
        id: 'run-spawn-etimedout',
        scheduleId: 'sch-spawn-sql',
        firedAt: baseAt + 10_000,
        finishedAt: baseAt + 10_050,
        status: 'failed',
        preRunHookResult: {
          status: 'failed',
          decision: 'block',
          exitCode: null,
          durationMs: 50,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          spawnError: 'spawn /bin/sh ETIMEDOUT',
          transientQuiet: true,
        },
      });
      expect(await harness.storage.getTransientPrecheckOutageState('sch-spawn-sql', 'next-2')).toEqual({
        firstUnrecoveredFiredAt: baseAt + 10_000,
        lastEscalatedFiredAt: null,
      });

      await harness.storage.insertRun({
        id: 'run-uv-recovery-skip',
        scheduleId: 'sch-spawn-sql',
        firedAt: baseAt + 15_000,
        finishedAt: baseAt + 15_050,
        status: 'skipped',
        preRunHookResult: {
          status: 'skipped',
          decision: 'skip',
          exitCode: 2,
          durationMs: 50,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          checkSucceeded: true,
        },
      });
      await harness.storage.insertRun({
        id: 'run-uv-eagain',
        scheduleId: 'sch-spawn-sql',
        firedAt: baseAt + 20_000,
        finishedAt: baseAt + 20_050,
        status: 'failed',
        preRunHookResult: {
          status: 'failed',
          decision: 'block',
          exitCode: null,
          durationMs: 50,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          spawnError: "EAGAIN: resource temporarily unavailable, spawn '/bin/sh'",
          transientQuiet: true,
        },
      });
      expect(await harness.storage.getTransientPrecheckOutageState('sch-spawn-sql', 'next-3')).toEqual({
        firstUnrecoveredFiredAt: baseAt + 20_000,
        lastEscalatedFiredAt: null,
      });

      await harness.storage.insertRun({
        id: 'run-uv-recovery-skip-2',
        scheduleId: 'sch-spawn-sql',
        firedAt: baseAt + 25_000,
        finishedAt: baseAt + 25_050,
        status: 'skipped',
        preRunHookResult: {
          status: 'skipped',
          decision: 'skip',
          exitCode: 2,
          durationMs: 50,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          checkSucceeded: true,
        },
      });
      await harness.storage.insertRun({
        id: 'run-multiline-workdir-eagain',
        scheduleId: 'sch-spawn-sql',
        firedAt: baseAt + 30_000,
        finishedAt: baseAt + 30_050,
        status: 'failed',
        preRunHookResult: {
          status: 'failed',
          decision: 'block',
          exitCode: null,
          durationMs: 50,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          spawnError: 'cannot access /foo\nworking directory EAGAIN',
        },
      });
      expect(await harness.storage.getTransientPrecheckOutageState('sch-spawn-sql', 'next-4')).toEqual({
        firstUnrecoveredFiredAt: null,
        lastEscalatedFiredAt: null,
      });

      await harness.storage.insertRun({
        id: 'run-hyphen-path-eagain',
        scheduleId: 'sch-spawn-sql',
        firedAt: baseAt + 35_000,
        finishedAt: baseAt + 35_050,
        status: 'failed',
        preRunHookResult: {
          status: 'failed',
          decision: 'block',
          exitCode: null,
          durationMs: 50,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          spawnError: 'spawn /tmp/cannot access-working directory EAGAIN',
          transientQuiet: true,
        },
      });
      expect(await harness.storage.getTransientPrecheckOutageState('sch-spawn-sql', 'next-5')).toEqual({
        firstUnrecoveredFiredAt: baseAt + 35_000,
        lastEscalatedFiredAt: null,
      });
    } finally {
      harness.close();
    }
  });

  it('claimDueFire: 经 DbClient drizzleProxy(worker RPC)也能拿到 changes 完成 CAS', async () => {
    const client = await createDbClient({ useInlineWorker: true });
    const due = 1_700_000_060_000;
    try {
      for (const statement of SCHEDULER_DDL) await client.exec(statement);
      const storage = new DrizzleScheduleStorage(() => client.drizzle as SchedulerDrizzleDb);
      await storage.insert(baseSchedule({ id: 'sch-proxy', nextFireAt: due }));

      expect(await storage.claimDueFire('sch-proxy', due + 1)).toBeNull();

      const claimed = await storage.claimDueFire('sch-proxy', due);
      expect(claimed?.id).toBe('sch-proxy');
      expect(claimed?.nextFireAt).toBeUndefined();

      expect(await storage.claimDueFire('sch-proxy', due)).toBeNull();
      const stale = (await storage.get('sch-proxy'))!;
      const newer = await storage.update('sch-proxy', { lastFiredAt: due, nextFireAt: due + 1000 });
      expect(await storage.update('sch-proxy', { status: 'expired' }, stale)).toBeNull();
      expect(await storage.update('sch-proxy', { lastFinishedAt: due + 1 }, newer!))
        .toMatchObject({ status: 'active', lastFiredAt: due, nextFireAt: due + 1000 });
      expect(await storage.update('sch-proxy', { lastFinishedAt: due }))
        .toMatchObject({ lastFinishedAt: due + 1 });
    } finally {
      await client.dispose();
    }
  });

  it('markRunningAsInterrupted: 只回收心跳过期的 running 行,排除名单与新鲜心跳都不动', async () => {
    const harness = createStorageHarness();
    const now = 1_700_000_300_000;
    const stale = now - 61_000;
    try {
      await harness.storage.insert(baseSchedule({ id: 'sch-a' }));
      await harness.storage.insert(baseSchedule({ id: 'sch-b', name: 'other' }));
      await harness.storage.insertRun({
        id: 'run-alive',
        scheduleId: 'sch-a',
        firedAt: now - 300_000,
        status: 'running',
        heartbeatAt: now - 5_000,
      });
      await harness.storage.insertRun({
        id: 'run-dead',
        scheduleId: 'sch-a',
        firedAt: now - 300_000,
        status: 'running',
        heartbeatAt: now - 120_000,
      });
      await harness.storage.insertRun({
        id: 'run-legacy',
        scheduleId: 'sch-b',
        firedAt: now - 120_000,
        status: 'running',
      });
      await harness.storage.insertRun({
        id: 'run-mine',
        scheduleId: 'sch-b',
        firedAt: now - 300_000,
        status: 'running',
        heartbeatAt: now - 120_000,
      });
      await harness.storage.insertRun({
        id: 'run-done',
        scheduleId: 'sch-a',
        firedAt: now - 300_000,
        finishedAt: now - 200_000,
        status: 'success',
      });

      const affected = await harness.storage.markRunningAsInterrupted(stale, ['run-mine']);
      expect(affected.sort()).toEqual(['sch-a', 'sch-b']);

      const byId = new Map(
        [
          ...(await harness.storage.listRuns('sch-a')),
          ...(await harness.storage.listRuns('sch-b')),
        ].map((r) => [r.id, r]),
      );
      expect(byId.get('run-alive')?.status).toBe('running');
      expect(byId.get('run-mine')?.status).toBe('running');
      expect(byId.get('run-done')?.status).toBe('success');
      expect(byId.get('run-dead')?.status).toBe('interrupted');
      expect(byId.get('run-dead')?.errorMsg).toBe('app restarted');
      expect(byId.get('run-legacy')?.status).toBe('interrupted');

      expect(await harness.storage.markRunningAsInterrupted(stale, ['run-mine'])).toEqual([]);

      await harness.storage.insertRun({
        id: 'run-old-version',
        scheduleId: 'sch-a',
        firedAt: now - 300_000,
        status: 'running',
      });
      expect(
        await harness.storage.markRunningAsInterrupted(stale, ['run-mine'], {
          legacyStaleBefore: now - 600_000,
        }),
      ).toEqual([]);
      expect(
        await harness.storage.markRunningAsInterrupted(stale, ['run-mine'], {
          legacyStaleBefore: now - 200_000,
        }),
      ).toEqual(['sch-a']);
    } finally {
      harness.close();
    }
  });

  it('hasRunningRuns: 支持 schedule 范围查询,不受行数影响', async () => {
    const harness = createStorageHarness();
    const now = 1_700_000_300_000;
    try {
      await harness.storage.insert(baseSchedule({ id: 'sch-x' }));
      await harness.storage.insert(baseSchedule({ id: 'sch-y', name: 'other' }));
      await harness.storage.insertRun({
        id: 'run-live',
        scheduleId: 'sch-x',
        firedAt: now - 900_000,
        status: 'running',
        heartbeatAt: now,
      });
      for (let i = 0; i < 15; i++) {
        await harness.storage.insertRun({
          id: `run-done-${i}`,
          scheduleId: 'sch-x',
          firedAt: now - 500_000 + i * 1_000,
          finishedAt: now - 499_000 + i * 1_000,
          status: 'success',
        });
      }
      expect(await harness.storage.hasRunningRuns('sch-x')).toBe(true);
      expect(await harness.storage.hasRunningRuns('sch-y')).toBe(false);
      expect(await harness.storage.hasRunningRuns()).toBe(true);
      expect(await harness.storage.listRunningRunSessionIds()).toEqual([null]);
      harness.sqlite.prepare("INSERT INTO sessions (id, title) VALUES ('sched-sess', 'scheduled')").run();
      await harness.storage.insertRun({
        id: 'run-session',
        scheduleId: 'sch-y',
        sessionId: 'sched-sess',
        firedAt: now - 10_000,
        status: 'running',
        heartbeatAt: now,
      });
      expect((await harness.storage.listRunningRunSessionIds()).sort()).toEqual(['sched-sess', null].sort());
    } finally {
      harness.close();
    }
  });

  it.each(['running', 'interrupted'] as const)('finds unfinished %s runs beyond the history window', async (status) => {
    const harness = createStorageHarness();
    try {
      await harness.storage.insert(baseSchedule({ id: 'unfinished-once', recurring: false }));
      await harness.storage.insert(baseSchedule({ id: 'other-once', recurring: false }));
      harness.sqlite.prepare("INSERT INTO sessions (id, title) VALUES ('unfinished-task', 'task')").run();
      await harness.storage.insertRun({ id: 'unfinished', scheduleId: 'unfinished-once', sessionId: 'unfinished-task', firedAt: 1, status });
      harness.sqlite.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES ('accepted', 'accepted', 'unfinished-task', 'user', 'prompt', ?, 1)`)
        .run(JSON.stringify({ origin: { kind: 'scheduler', runId: 'unfinished' } }));
      for (let i = 0; i < 60; i++) {
        await harness.storage.insertRun({ id: `finished-${i}`, scheduleId: 'unfinished-once', firedAt: i + 2, status: 'success' });
      }
      expect(await harness.storage.hasUnfinishedRuns('unfinished-once')).toBe(true);
      expect(await harness.storage.hasUnfinishedRuns('other-once')).toBe(false);
      await harness.storage.updateRun('unfinished', { status: 'success' });
      expect(await harness.storage.hasUnfinishedRuns('unfinished-once')).toBe(false);
    } finally { harness.close(); }
  });

  it.each(['absent', 'accepted', 'other-run', 'other-task', 'later-input', 'invalid-json'] as const)(
    'only accepted input keeps a swept Once claimed: %s', async (mode) => {
      const h = createStorageHarness();
      try {
        h.sqlite.prepare(`INSERT INTO sessions (id, title, active_turn_started_at)
          VALUES ('once-task', 'task', 20), ('other-task', 'other', 20)`).run();
        await h.storage.insert(baseSchedule({ recurring: false, nextFireAt: undefined }));
        await h.storage.insertRun({ id: 'pending-once', scheduleId: 'sch-1', sessionId: 'once-task',
          firedAt: 10, heartbeatAt: 10, status: 'running' });
        if (mode !== 'absent') {
          const meta = mode === 'invalid-json' ? '{' : JSON.stringify({
            origin: { kind: 'scheduler', runId: mode === 'other-run' ? 'other' : 'pending-once' },
          });
          h.sqlite.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
            VALUES ('input', 'input', ?, 'user', 'prompt', ?, 15)`)
            .run(mode === 'other-task' ? 'other-task' : 'once-task', meta);
        }
        if (mode === 'later-input') h.sqlite.prepare(`INSERT INTO messages
          (id, client_id, session_id, role, content, created_at)
          VALUES ('later', 'later', 'once-task', 'user', 'manual input', 30)`).run();
        expect(await h.storage.hasUnfinishedRuns('sch-1')).toBe(true);
        expect(await h.storage.markRunningAsInterrupted(11)).toEqual(['sch-1']);
        expect(await h.storage.hasUnfinishedRuns('sch-1')).toBe(mode === 'accepted' || mode === 'later-input');
        const claimed = await h.storage.claimInterruptedRun('once-task', 40);
        if (mode === 'accepted') expect(claimed?.id).toBe('pending-once');
        else expect(claimed).toBeNull();
      } finally { h.close(); }
    },
  );

  it('touchRunHeartbeats: 只给 running 行续心跳,终态行不补写', async () => {
    const harness = createStorageHarness();
    const now = 1_700_000_300_000;
    try {
      await harness.storage.insert(baseSchedule({ id: 'sch-hb' }));
      await harness.storage.insertRun({
        id: 'run-going',
        scheduleId: 'sch-hb',
        firedAt: now - 30_000,
        status: 'running',
        heartbeatAt: now - 30_000,
      });
      await harness.storage.insertRun({
        id: 'run-over',
        scheduleId: 'sch-hb',
        firedAt: now - 30_000,
        finishedAt: now - 10_000,
        status: 'success',
        heartbeatAt: now - 30_000,
      });
      await harness.storage.touchRunHeartbeats(['run-going', 'run-over'], now);
      const byId = new Map((await harness.storage.listRuns('sch-hb')).map((r) => [r.id, r]));
      expect(byId.get('run-going')?.heartbeatAt).toBe(now);
      expect(byId.get('run-over')?.heartbeatAt).toBe(now - 30_000);
      await expect(harness.storage.touchRunHeartbeats([], now)).resolves.toBeUndefined();
    } finally {
      harness.close();
    }
  });

  it('claimDueFire: 非 active 状态不可认领', async () => {
    const harness = createStorageHarness();
    const due = 1_700_000_060_000;
    try {
      await harness.storage.insert(
        baseSchedule({ id: 'sch-paused', status: 'paused', nextFireAt: due }),
      );
      expect(await harness.storage.claimDueFire('sch-paused', due)).toBeNull();
      expect((await harness.storage.get('sch-paused'))?.nextFireAt).toBe(due);
    } finally {
      harness.close();
    }
  });

  it('script 任务的能力清单经 DB 往返不丢项(回归:mapper 曾私自维护白名单漏掉 feishu.read)', async () => {
    const harness = createStorageHarness();
    const capabilities: NonNullable<Schedule['scriptConfig']>['capabilities'] = [
      'jira.read',
      'jira.comment',
      'sessions.dispatch',
      'feishu.read',
    ];
    try {
      await harness.storage.insert(
        baseSchedule({
          id: 'sch-script-caps',
          prompt: '',
          executionMode: 'script',
          scriptConfig: { command: 'python demo.py', capabilities, timeoutMs: 30_000 },
        }),
      );
      const back = await harness.storage.get('sch-script-caps');
      expect(back?.executionMode).toBe('script');
      expect(back?.scriptConfig).toEqual({
        command: 'python demo.py',
        capabilities,
        timeoutMs: 30_000,
      });
    } finally {
      harness.close();
    }
  });

  it('no-break: 不设 providerId 的 schedule 往返为 undefined(= 原生默认来源)', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({ id: 'sch-no-provider' });
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at, total_cost_usd)
        VALUES ('sess-subscription', 'Subscription session', 'desktop', 'dialogue', 1, 1, 0)
      `);
      await harness.storage.insert(schedule);
      const got = await harness.storage.get(schedule.id);
      expect(got?.providerId).toBeUndefined();
    } finally {
      harness.close();
    }
  });

  it('summarizes automation cost from scheduler turns instead of whole bound session cost', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({
      id: 'sch-cost',
      name: 'PR followup',
      targetSessionId: 'sess-bound',
    });

    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, working_dir, created_at, updated_at, total_cost_usd)
        VALUES ('sess-bound', 'Existing PR session', 'desktop', 'project', '/repo', 1, 1, 303.26)
      `);
      await harness.storage.insert(schedule);
      await harness.storage.insertRun({
        id: 'run-cost-1',
        scheduleId: schedule.id,
        sessionId: 'sess-bound',
        firedAt: 10,
        finishedAt: 40,
        status: 'success',
      });

      harness.db.run(sql`
        INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at)
        VALUES
          ('m1', 'm1', 'sess-bound', 'assistant', '{}', '{"turnCostUsd":123.45}', 1, NULL),
          ('z-user', 'z-user', 'sess-bound', 'user', '{}', '{"origin":{"kind":"scheduler","scheduleId":"sch-cost","scheduleName":"PR followup"}}', 10, NULL),
          ('a-assistant', 'a-assistant', 'sess-bound', 'assistant', '{}', '{"turnCostUsd":0.42}', 10, NULL),
          ('m4', 'm4', 'sess-bound', 'assistant', '{}', '{"turnCostUsd":0.08}', 30, NULL),
          ('m4-estimate', 'm4-estimate', 'sess-bound', 'assistant', '{}', '{"turnCostUsd":9.99,"turnCostIsEstimate":true}', 35, NULL),
          ('rewound-user', 'rewound-user', 'sess-bound', 'user', '{}', '{"origin":{"kind":"scheduler","scheduleId":"sch-cost","scheduleName":"PR followup"}}', 36, 60),
          ('rewound-assistant', 'rewound-assistant', 'sess-bound', 'assistant', '{}', '{"turnCostUsd":0.25}', 37, 60),
          ('m5', 'm5', 'sess-bound', 'user', '{}', NULL, 40, NULL),
          ('m6', 'm6', 'sess-bound', 'assistant', '{}', '{"turnCostUsd":44}', 50, NULL)
      `);

      await expect(harness.storage.listCostSummaries()).resolves.toEqual([
        {
          scheduleId: schedule.id,
          totalMoney: actualMoneyFromLegacyUsd(0.75),
          totalEstimatedValueMoney: estimatedMoneyFromLegacyUsd(9.99),
          totalCostUsd: expect.closeTo(0.75, 10),
          totalEstimatedValueUsd: expect.closeTo(9.99, 10),
          sessionCount: 1,
          sessions: [
            {
              sessionId: 'sess-bound',
              totalMoney: actualMoneyFromLegacyUsd(0.75),
              totalEstimatedValueMoney: estimatedMoneyFromLegacyUsd(9.99),
              totalCostUsd: expect.closeTo(0.75, 10),
              totalEstimatedValueUsd: expect.closeTo(9.99, 10),
            },
          ],
        },
      ]);
    } finally {
      harness.close();
    }
  });

  it('summarizes subscription value separately from billable cost', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({ id: 'sch-subscription', targetSessionId: 'sess-subscription' });
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at, total_cost_usd)
        VALUES ('sess-subscription', 'Subscription session', 'desktop', 'dialogue', 1, 1, 0)
      `);
      await harness.storage.insert(schedule);
      await harness.storage.insertRun({
        id: 'run-subscription',
        scheduleId: schedule.id,
        sessionId: 'sess-subscription',
        firedAt: 10,
        finishedAt: 20,
        status: 'success',
      });
      harness.db.run(sql`
        INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES
          ('subscription-user', 'subscription-user', 'sess-subscription', 'user', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-subscription"}}', 10),
          ('subscription-assistant', 'subscription-assistant', 'sess-subscription', 'assistant', '{}',
            '{"turnCostUsd":0.29,"turnCostIsEstimate":true}', 11)
      `);

      await expect(harness.storage.listCostSummaries()).resolves.toEqual([
        {
          scheduleId: schedule.id,
          totalMoney: ZERO_ACTUAL_MONEY,
          totalEstimatedValueMoney: estimatedMoneyFromLegacyUsd(0.29),
          totalCostUsd: 0,
          totalEstimatedValueUsd: expect.closeTo(0.29, 10),
          sessionCount: 1,
          sessions: [
            {
              sessionId: 'sess-subscription',
              totalMoney: ZERO_ACTUAL_MONEY,
              totalEstimatedValueMoney: estimatedMoneyFromLegacyUsd(0.29),
              totalCostUsd: 0,
              totalEstimatedValueUsd: expect.closeTo(0.29, 10),
            },
          ],
        },
      ]);
    } finally {
      harness.close();
    }
  });

  it('keeps API cost in the billable field', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({ id: 'sch-api', targetSessionId: 'sess-api' });
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at, total_cost_usd)
        VALUES ('sess-api', 'API session', 'desktop', 'dialogue', 1, 1, 0)
      `);
      await harness.storage.insert(schedule);
      await harness.storage.insertRun({
        id: 'run-api',
        scheduleId: schedule.id,
        sessionId: 'sess-api',
        firedAt: 10,
        finishedAt: 20,
        status: 'success',
      });
      harness.db.run(sql`
        INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES
          ('api-user', 'api-user', 'sess-api', 'user', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-api"}}', 10),
          ('api-assistant', 'api-assistant', 'sess-api', 'assistant', '{}',
            '{"turnCostUsd":0.42}', 11)
      `);

      await expect(harness.storage.listCostSummaries()).resolves.toEqual([
        {
          scheduleId: schedule.id,
          totalMoney: actualMoneyFromLegacyUsd(0.42),
          totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
          totalCostUsd: expect.closeTo(0.42, 10),
          totalEstimatedValueUsd: 0,
          sessionCount: 1,
          sessions: [
            {
              sessionId: 'sess-api',
              totalMoney: actualMoneyFromLegacyUsd(0.42),
              totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
              totalCostUsd: expect.closeTo(0.42, 10),
              totalEstimatedValueUsd: 0,
            },
          ],
        },
      ]);
    } finally {
      harness.close();
    }
  });

  it('includes direct run ledger costs when no assistant message can carry origin', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({ id: 'sch-direct', targetSessionId: 'sess-direct' });
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at, total_cost_usd)
        VALUES ('sess-direct', 'Direct cost session', 'desktop', 'dialogue', 1, 1, 0.42)
      `);
      await harness.storage.insert(schedule);
      await harness.storage.insertRun({
        id: 'run-direct',
        scheduleId: schedule.id,
        sessionId: 'sess-direct',
        firedAt: 10,
        finishedAt: 20,
        status: 'success',
        costUsd: 0.42,
        costAttribution: 'exact',
      });

      await expect(harness.storage.listCostSummaries()).resolves.toEqual([
        {
          scheduleId: schedule.id,
          totalMoney: actualMoneyFromLegacyUsd(0.42),
          totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
          totalCostUsd: expect.closeTo(0.42, 10),
          totalEstimatedValueUsd: 0,
          sessionCount: 1,
          sessions: [
            {
              sessionId: 'sess-direct',
              totalMoney: actualMoneyFromLegacyUsd(0.42),
              totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
              totalCostUsd: expect.closeTo(0.42, 10),
              totalEstimatedValueUsd: 0,
            },
          ],
        },
      ]);
    } finally {
      harness.close();
    }
  });

  it('accumulates multiple direct run ledger segments', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({ id: 'sch-direct-segments' });
    const dbClient = { drizzle: harness.db } as unknown as DbClient;
    try {
      await harness.storage.insert(schedule);
      await harness.storage.insertRun({
        id: 'run-direct-segments',
        scheduleId: schedule.id,
        firedAt: 10,
        finishedAt: 20,
        status: 'success',
        costAttribution: 'unavailable',
      });
      setCurrentDbClient(dbClient, 'test-user');

      await recordScheduleRunCostDirect({
        runId: 'run-direct-segments',
        money: { amount: 0.42, currency: 'CNY', approximate: false, kind: 'actual-cost' },
      });
      await recordScheduleRunCostDirect({
        runId: 'run-direct-segments',
        money: { amount: 0.18, currency: 'CNY', approximate: false, kind: 'actual-cost' },
      });
      await recordScheduleRunCostDirect({
        runId: 'run-direct-segments',
        money: { amount: 0, currency: 'CNY', approximate: false, kind: 'actual-cost' },
      });

      await expect(harness.storage.listRuns(schedule.id)).resolves.toEqual([
        expect.objectContaining({
          id: 'run-direct-segments',
          costMoney: {
            amount: expect.closeTo(0.6, 10),
            currency: 'CNY',
            approximate: false,
            kind: 'actual-cost',
          },
          costAttribution: 'direct',
        }),
      ]);
    } finally {
      clearCurrentDbClient(dbClient);
      harness.close();
    }
  });

  it('keeps direct ledger remainder when a run also has message costs', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({ id: 'sch-mixed-ledger', targetSessionId: 'sess-mixed-ledger' });
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at, total_cost_usd)
        VALUES ('sess-mixed-ledger', 'Mixed ledger session', 'desktop', 'dialogue', 1, 1, 0)
      `);
      await harness.storage.insert(schedule);
      await harness.storage.insertRun({
        id: 'run-mixed-ledger',
        scheduleId: schedule.id,
        sessionId: 'sess-mixed-ledger',
        firedAt: 10,
        finishedAt: 20,
        status: 'success',
        costUsd: 0.6,
        costAttribution: 'mixed',
      });
      harness.db.run(sql`
        INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES
          ('mixed-user', 'mixed-user', 'sess-mixed-ledger', 'user', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-mixed-ledger","runId":"run-mixed-ledger"}}', 10),
          ('mixed-assistant', 'mixed-assistant', 'sess-mixed-ledger', 'assistant', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-mixed-ledger","runId":"run-mixed-ledger"},"turnCostUsd":0.42}', 11)
      `);

      await expect(harness.storage.listCostSummaries()).resolves.toEqual([
        {
          scheduleId: schedule.id,
          totalMoney: actualMoneyFromLegacyUsd(0.6),
          totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
          totalCostUsd: expect.closeTo(0.6, 10),
          totalEstimatedValueUsd: 0,
          sessionCount: 1,
          sessions: [
            {
              sessionId: 'sess-mixed-ledger',
              totalMoney: actualMoneyFromLegacyUsd(0.6),
              totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
              totalCostUsd: expect.closeTo(0.6, 10),
              totalEstimatedValueUsd: 0,
            },
          ],
        },
      ]);
    } finally {
      harness.close();
    }
  });

  it('merges direct-only snapshot with a later message ledger update', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({
      id: 'sch-direct-only-snapshot',
      targetSessionId: 'sess-direct-only',
    });
    const dbClient = { drizzle: harness.db } as unknown as DbClient;
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at, total_cost_usd)
        VALUES ('sess-direct-only', 'Direct-only snapshot session', 'desktop', 'dialogue', 1, 1, 0)
      `);
      await harness.storage.insert(schedule);
      await harness.storage.insertRun({
        id: 'run-direct-only-snapshot',
        scheduleId: schedule.id,
        sessionId: 'sess-direct-only',
        firedAt: 10,
        finishedAt: 20,
        status: 'success',
        costAttribution: 'unavailable',
      });
      setCurrentDbClient(dbClient, 'test-user');
      await recordScheduleRunCostDirect({
        runId: 'run-direct-only-snapshot',
        money: {
          amount: 0.6,
          currency: 'USD',
          approximate: false,
          kind: 'actual-cost',
        },
      });
      harness.db.run(sql`
        INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES
          ('direct-only-user', 'direct-only-user', 'sess-direct-only', 'user', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-direct-only-snapshot","runId":"run-direct-only-snapshot"}}', 10),
          ('direct-only-assistant', 'direct-only-assistant', 'sess-direct-only', 'assistant', '{}',
            '{"origin":{"kind":"scheduler","scheduleId":"sch-direct-only-snapshot","runId":"run-direct-only-snapshot"},"turnCostUsd":0.4}', 11)
      `);

      await expect(harness.storage.listRuns(schedule.id)).resolves.toEqual([
        expect.objectContaining({
          id: 'run-direct-only-snapshot',
          costMoney: actualMoneyFromLegacyUsd(1),
          costAttribution: 'exact',
        }),
      ]);
      await expect(harness.storage.listCostSummaries()).resolves.toEqual([
        {
          scheduleId: schedule.id,
          totalMoney: actualMoneyFromLegacyUsd(1),
          totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
          totalCostUsd: expect.closeTo(1, 10),
          totalEstimatedValueUsd: 0,
          sessionCount: 1,
          sessions: [
            {
              sessionId: 'sess-direct-only',
              totalMoney: actualMoneyFromLegacyUsd(1),
              totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
              totalCostUsd: expect.closeTo(1, 10),
              totalEstimatedValueUsd: 0,
            },
          ],
        },
      ]);
    } finally {
      clearCurrentDbClient(dbClient);
      harness.close();
    }
  });

  it('marks runs with no reliable pricing as unavailable instead of zero', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({ id: 'sch-unavailable', targetSessionId: 'sess-unavailable' });
    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, created_at, updated_at, total_cost_usd)
        VALUES ('sess-unavailable', 'Unavailable cost session', 'desktop', 'dialogue', 1, 1, 0)
      `);
      await harness.storage.insert(schedule);
      await harness.storage.insertRun({
        id: 'run-unavailable',
        scheduleId: schedule.id,
        sessionId: 'sess-unavailable',
        firedAt: 10,
        finishedAt: 20,
        status: 'success',
        costAttribution: 'unavailable',
      });

      await expect(harness.storage.listCostSummaries()).resolves.toEqual([
        {
          scheduleId: schedule.id,
          totalMoney: ZERO_ACTUAL_MONEY,
          totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
          totalCostUsd: 0,
          totalEstimatedValueUsd: 0,
          hasUnavailableCost: true,
          sessionCount: 1,
          sessions: [
            {
              sessionId: 'sess-unavailable',
              totalMoney: ZERO_ACTUAL_MONEY,
              totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
              totalCostUsd: 0,
              totalEstimatedValueUsd: 0,
            },
          ],
        },
      ]);
    } finally {
      harness.close();
    }
  });

  it('keeps a confirmed zero-cost run distinct from unavailable pricing', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({ id: 'sch-zero', executionMode: 'script' });
    try {
      await harness.storage.insert(schedule);
      await harness.storage.insertRun({
        id: 'run-zero',
        scheduleId: schedule.id,
        firedAt: 10,
        finishedAt: 20,
        status: 'success',
        costAttribution: 'zero',
      });

      await expect(harness.storage.listCostSummaries()).resolves.toEqual([
        {
          scheduleId: schedule.id,
          totalMoney: ZERO_ACTUAL_MONEY,
          totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
          totalCostUsd: 0,
          totalEstimatedValueUsd: 0,
          sessionCount: 0,
          sessions: [],
        },
      ]);
    } finally {
      harness.close();
    }
  });

  it('preserves legacy baseline when a scheduler session later gains turn costs', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({
      id: 'sch-mixed',
      name: 'legacy task',
      workspaceKind: 'project',
      workingDir: '/repo',
      persistentSession: true,
      targetSessionId: 'sess-legacy',
    });

    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, working_dir, created_at, updated_at, total_cost_usd)
        VALUES ('sess-legacy', '[Schedule] legacy task', 'scheduler', 'project', '/repo', 1, 60, 4.25)
      `);
      await harness.storage.insert(schedule);
      enableLegacySessionFallback(harness, schedule.id);
      harness.db.run(sql`
        INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES
          ('mixed-user', 'mixed-user', 'sess-legacy', 'user', '{}', '{"origin":{"kind":"scheduler","scheduleId":"sch-mixed","scheduleName":"legacy task"}}', 40),
          ('mixed-assistant', 'mixed-assistant', 'sess-legacy', 'assistant', '{}', '{"turnCostUsd":1.25}', 50),
          ('structured-assistant', 'structured-assistant', 'sess-legacy', 'assistant', '{}', '{"turnCost":{"amount":5,"currency":"USD","approximate":false,"kind":"actual-cost"}}', 52),
          ('manual-user', 'manual-user', 'sess-legacy', 'user', '{}', NULL, 55),
          ('manual-assistant', 'manual-assistant', 'sess-legacy', 'assistant', '{}', '{"turnCostUsd":2}', 60)
      `);

      await expect(harness.storage.listCostSummaries()).resolves.toEqual([
        {
          scheduleId: schedule.id,
          totalMoney: {
            ...actualMoneyFromLegacyUsd(2.25),
            amount: expect.closeTo(2.25 + 5, 10),
          },
          totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
          totalCostUsd: expect.closeTo(2.25 + 5, 10),
          totalEstimatedValueUsd: 0,
          sessionCount: 1,
          sessions: [
            {
              sessionId: 'sess-legacy',
              totalMoney: {
                ...actualMoneyFromLegacyUsd(2.25),
                amount: expect.closeTo(2.25 + 5, 10),
              },
              totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
              totalCostUsd: expect.closeTo(2.25 + 5, 10),
              totalEstimatedValueUsd: 0,
            },
          ],
        },
      ]);
    } finally {
      harness.close();
    }
  });

  it('subtracts post-metadata manual costs from unlinked legacy sessions', async () => {
    const harness = createStorageHarness();
    const schedule = baseSchedule({
      id: 'sch-unlinked',
      name: 'unlinked legacy',
      workspaceKind: 'project',
      workingDir: '/repo',
      persistentSession: true,
    });

    try {
      harness.db.run(sql`
        INSERT INTO sessions (id, title, source, workspace_kind, working_dir, created_at, updated_at, total_cost_usd)
        VALUES ('sess-unlinked', '[Schedule] unlinked legacy', 'scheduler', 'project', '/repo', 1, 60, 3.5)
      `);
      await harness.storage.insert(schedule);
      enableLegacySessionFallback(harness, schedule.id);

      harness.db.run(sql`
        INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES
          ('unlinked-manual-user', 'unlinked-manual-user', 'sess-unlinked', 'user', '{}', NULL, 40),
          ('unlinked-manual-assistant', 'unlinked-manual-assistant', 'sess-unlinked', 'assistant', '{}', '{"turnCostUsd":2}', 50)
      `);

      await expect(harness.storage.listCostSummaries()).resolves.toEqual([
        {
          scheduleId: schedule.id,
          totalMoney: actualMoneyFromLegacyUsd(1.5),
          totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
          totalCostUsd: expect.closeTo(1.5, 10),
          totalEstimatedValueUsd: 0,
          sessionCount: 1,
          sessions: [
            {
              sessionId: 'sess-unlinked',
              totalMoney: actualMoneyFromLegacyUsd(1.5),
              totalEstimatedValueMoney: ZERO_ESTIMATED_MONEY,
              totalCostUsd: expect.closeTo(1.5, 10),
              totalEstimatedValueUsd: 0,
            },
          ],
        },
      ]);
    } finally {
      harness.close();
    }
  });

  it('does not attach retained legacy sessions to a deleted and recreated same-name schedule', async () => {
    const harness = createStorageHarness();
    const oldSchedule = baseSchedule({
      id: 'sch-old-generation',
      name: 'weekly summary',
      workingDir: '/repo',
    });
    const newSchedule = baseSchedule({
      id: 'sch-new-generation',
      name: oldSchedule.name,
      workingDir: oldSchedule.workingDir,
      createdAt: oldSchedule.createdAt + 10_000,
      updatedAt: oldSchedule.updatedAt + 10_000,
    });

    try {
      await harness.storage.insert(oldSchedule);
      enableLegacySessionFallback(harness, oldSchedule.id);
      harness.db.run(sql`
        INSERT INTO sessions (
          id, title, source, workspace_kind, working_dir, created_at, updated_at, total_cost_usd
        ) VALUES
          (
            'sess-old-retained', '[Schedule] weekly summary', 'scheduler', 'project', '/repo',
            ${oldSchedule.createdAt + 1}, ${oldSchedule.createdAt + 2}, 4.25
          ),
          (
            'sess-old-archived', '[Schedule] weekly summary', 'scheduler', 'project', '/repo',
            ${oldSchedule.createdAt + 3}, ${oldSchedule.createdAt + 4}, 2.5
          ),
          (
            'sess-old-deleted', '[Schedule] weekly summary', 'scheduler', 'project', '/repo',
            ${oldSchedule.createdAt + 5}, ${oldSchedule.createdAt + 6}, 1.25
          )
      `);

      expect((await harness.storage.listRuns(oldSchedule.id)).map((run) => run.sessionId)).toEqual(
        expect.arrayContaining(['sess-old-retained', 'sess-old-archived', 'sess-old-deleted']),
      );

      await harness.storage.delete(oldSchedule.id);
      harness.db.run(sql`UPDATE sessions SET status = 'archived' WHERE id = 'sess-old-archived'`);
      harness.db.run(sql`DELETE FROM sessions WHERE id = 'sess-old-deleted'`);
      await harness.storage.insert(newSchedule);

      await expect(harness.storage.listRuns(newSchedule.id)).resolves.toEqual([]);
      expect(await harness.storage.listSidebarIndexRuns()).toEqual([]);
      expect(await harness.storage.listCostSummaries()).toEqual([]);
    } finally {
      harness.close();
    }
  });

  it('keeps legacy sessions owned by the fallback schedule when a duplicate is added', async () => {
    const harness = createStorageHarness();
    const legacySchedule = baseSchedule({
      id: 'sch-legacy-owner',
      name: 'weekly summary',
      workingDir: '/repo',
    });
    const duplicate = baseSchedule({
      id: 'sch-new-duplicate',
      name: legacySchedule.name,
      workingDir: legacySchedule.workingDir,
      createdAt: legacySchedule.createdAt + 10_000,
      updatedAt: legacySchedule.updatedAt + 10_000,
    });

    try {
      await harness.storage.insert(legacySchedule);
      enableLegacySessionFallback(harness, legacySchedule.id);
      harness.db.run(sql`
        INSERT INTO sessions (
          id, title, source, workspace_kind, working_dir, created_at, updated_at, total_cost_usd
        ) VALUES (
          'sess-legacy-owner', '[Schedule] weekly summary', 'scheduler', 'project', '/repo',
          ${legacySchedule.createdAt + 1}, ${legacySchedule.createdAt + 2}, 4.25
        )
      `);
      await harness.storage.insert(duplicate);

      await expect(harness.storage.listRuns(legacySchedule.id)).resolves.toEqual([
        expect.objectContaining({
          scheduleId: legacySchedule.id,
          sessionId: 'sess-legacy-owner',
        }),
      ]);
      await expect(harness.storage.listRuns(duplicate.id)).resolves.toEqual([]);
      await expect(harness.storage.listSidebarIndexRuns()).resolves.toEqual([
        expect.objectContaining({
          scheduleId: legacySchedule.id,
          sessionId: 'sess-legacy-owner',
        }),
      ]);
      await expect(harness.storage.listCostSummaries()).resolves.toEqual([
        expect.objectContaining({
          scheduleId: legacySchedule.id,
          sessionCount: 1,
        }),
      ]);
    } finally {
      harness.close();
    }
  });
});

it('offers the same plugin switch eligibility in the sidebar and send guard', async () => {
  const harness = createStorageHarness();
  const { db, storage } = harness;
  try {
    await storage.insert(baseSchedule({ id: 'fresh-rule' }));
    db.run(sql`INSERT INTO sessions (id, title, source) VALUES ('fresh-task', 'fresh task', 'scheduler')`);
    await storage.insertRun({
      id: 'first-run', scheduleId: 'fresh-rule', sessionId: 'fresh-task', firedAt: 1, status: 'running',
    });
    const eligibility = async () => ({
      switch: await storage.canSwitchCompletedAutomationSession('fresh-task'),
      picker: (await storage.listSidebarIndexRuns())
        .findLast(run => run.sessionId === 'fresh-task')?.canSwitchPluginEngine === true,
    });
    await expect(eligibility()).resolves.toEqual({ switch: false, picker: false });
    await storage.updateRun('first-run', { status: 'success', finishedAt: 2 });
    await expect(eligibility()).resolves.toEqual({ switch: true, picker: true });
    await storage.update('fresh-rule', { persistentSession: true });
    await expect(eligibility()).resolves.toEqual({ switch: true, picker: true });

    await storage.insert(baseSchedule({ id: 'bound-rule', targetSessionId: 'fresh-task', persistentSession: true }));
    await expect(eligibility()).resolves.toEqual({ switch: false, picker: false });
    await storage.delete('bound-rule');

    await storage.insertRun({
      id: 'interrupted-run', scheduleId: 'fresh-rule', sessionId: 'fresh-task',
      firedAt: 3, finishedAt: 4, status: 'interrupted',
    });
    await expect(eligibility()).resolves.toEqual({ switch: false, picker: false });
  } finally {
    harness.close();
  }
});

it.each(['create', 'update'])('allows plugin switching alongside a persistent binding from another connection (%s)', async operation => {
  const dir = mkdtempSync(join(tmpdir(), 'cindy-schedule-route-'));
  const dbPath = join(dir, 'schedule.sqlite');
  const { db, storage, close } = createStorageHarness(undefined, dbPath);
  const second = new Database(dbPath);
  const routes = drizzle(second, { schema });
  setCurrentDbClient({ drizzle: routes } as unknown as DbClient, 'test-user');
  const owner = {
    captureOwnerScope: () => true,
    isOwnerScopeCurrent: () => true,
    broadcastSessionPatched: () => {},
  };
  try {
    await storage.insert(baseSchedule({ id: 'run-rule' }));
    for (const sessionId of ['bind-first', 'switch-first']) {
      db.run(sql`INSERT INTO sessions (id, title, source) VALUES (${sessionId}, 'task', 'scheduler')`);
      await storage.insertRun({
        id: sessionId, scheduleId: 'run-rule', sessionId, firedAt: 1, finishedAt: 2, status: 'success',
      });
      const rule = baseSchedule({ id: `rule-${sessionId}`, persistentSession: true });
      if (operation === 'update') await storage.insert(rule);
      expect(await storage.canSwitchCompletedAutomationSession(sessionId)).toBe(true);
      expect(second.prepare('SELECT agent_kind FROM sessions WHERE id = ?').pluck().get(sessionId)).toBe('cc');
      const bind = () => operation === 'create'
        ? storage.insert({ ...rule, targetSessionId: sessionId })
        : storage.update(rule.id, { targetSessionId: sessionId });
      const switchRoute = () => applyAgentSwitchToSessionRowWithPorts(
        sessionId, { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:test:engine' }, owner,
      );

      if (sessionId === 'bind-first') {
        await expect(bind()).resolves.toMatchObject({ targetSessionId: sessionId, persistentSession: true });
        await expect(switchRoute()).resolves.toBeUndefined();
        expect(second.prepare('SELECT agent_kind FROM sessions WHERE id = ?').pluck().get(sessionId)).toBe('acp');
      } else {
        await switchRoute();
        await expect(bind()).resolves.toMatchObject({ targetSessionId: sessionId, persistentSession: true });
        expect((await storage.get(rule.id))?.targetSessionId).toBe(sessionId);
        expect(second.prepare('SELECT agent_kind FROM sessions WHERE id = ?').pluck().get(sessionId)).toBe('acp');
      }
    }
  } finally {
    clearCurrentDbClient();
    second.close();
    close();
    rmSync(dbPath);
    rmdirSync(dir);
  }
});

it('allows non-persistent, persistent, and bot routine bindings on scheduler-created plugin tasks', async () => {
  const { db, storage, close } = createStorageHarness();
  setCurrentDbClient({ drizzle: db } as unknown as DbClient, 'test-user');
  const owner = {
    captureOwnerScope: () => true,
    isOwnerScopeCurrent: () => true,
    broadcastSessionPatched: () => {},
  };
  try {
    await storage.insert(baseSchedule({ id: 'parent-acp-rule', agentKind: 'acp', modelAgentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon' }));
    db.run(sql`INSERT INTO sessions (id, title, source, agent_kind, provider_id, model)
      VALUES ('sched-acp-task', '#13254', 'scheduler', 'acp', 'acp-plugin:agy:agy', 'gemini-4-neon')`);
    await storage.insertRun({
      id: 'parent-run', scheduleId: 'parent-acp-rule', sessionId: 'sched-acp-task',
      firedAt: 1, finishedAt: 2, status: 'success',
    });

    const prFollow = await storage.insert(baseSchedule({
      id: 'pr-follow-insert',
      name: 'PR #13254',
      targetSessionId: 'sched-acp-task',
      persistentSession: false,
    }));
    expect(prFollow).toMatchObject({ id: 'pr-follow-insert', targetSessionId: 'sched-acp-task', persistentSession: false });

    await storage.insert(baseSchedule({ id: 'pr-follow-update', persistentSession: false }));
    const updatedFollow = await storage.update('pr-follow-update', { targetSessionId: 'sched-acp-task' });
    expect(updatedFollow).toMatchObject({ id: 'pr-follow-update', targetSessionId: 'sched-acp-task', persistentSession: false });

    await expect(storage.canSwitchCompletedAutomationSession('sched-acp-task')).resolves.toBe(true);
    expect((await storage.listSidebarIndexRuns()).findLast(run => run.sessionId === 'sched-acp-task')?.canSwitchPluginEngine).toBe(true);
    await applyAgentSwitchToSessionRowWithPorts(
      'sched-acp-task', { agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai' }, owner,
    );
    await applyAgentSwitchToSessionRowWithPorts(
      'sched-acp-task', { agentKind: 'acp', model: 'gemini-4-neon', providerId: 'acp-plugin:agy:agy' }, owner,
    );

    await expect(storage.update('pr-follow-insert', { persistentSession: true })).resolves.toMatchObject({
      id: 'pr-follow-insert',
      targetSessionId: 'sched-acp-task',
      persistentSession: true,
    });
    await expect(storage.insert(baseSchedule({
      id: 'bot-routine-bind', source: 'bot', targetSessionId: 'sched-acp-task', persistentSession: false,
    }))).resolves.toMatchObject({
      id: 'bot-routine-bind',
      source: 'bot',
      targetSessionId: 'sched-acp-task',
    });
  } finally {
    clearCurrentDbClient();
    close();
  }
});

it('excludes internal routine rows in SQLite before materializing the public sidebar index', async () => {
  const queries: { query: string; params: unknown[] }[] = [];
  const harness = createStorageHarness(queries);
  try {
    for (const id of ['public', 'legacy', 'routine-owned']) {
      await harness.storage.insert(baseSchedule({ id, source: id === 'routine-owned' ? 'bot' : 'user' }));
      harness.db.run(sql`INSERT INTO sessions (id, title) VALUES (${id}, ${id})`);
      await harness.storage.insertRun({ id: `${id}-failed`, scheduleId: id, sessionId: id, firedAt: 1, status: 'failed', readAt: 2 });
      await harness.storage.insertRun({ id: `${id}-running`, scheduleId: id, sessionId: id, firedAt: 2, status: 'running' });
      await harness.storage.insertRun({ id: `${id}-latest`, scheduleId: id, sessionId: id, firedAt: 3, status: 'success', readAt: 4 });
      await harness.storage.insertRun({ id: `${id}-interrupted`, scheduleId: id, sessionId: id, firedAt: 200, status: 'interrupted', readAt: 201 });
    }
    harness.db.run(sql`UPDATE schedules SET source = NULL WHERE id = 'legacy'`);
    for (let i = 0; i < 128; i++) {
      await harness.storage.insertRun({ id: `routine-unread-${i}`, scheduleId: 'routine-owned', sessionId: 'routine-owned', firedAt: i + 4, status: 'success' });
    }
    queries.length = 0;
    const runs = await harness.storage.listSidebarIndexRuns();
    expect(new Set(runs.map((run) => run.scheduleId))).toEqual(new Set(['public', 'legacy']));

    const indexQueries = queries.filter(({ query }) =>
      query.startsWith('select "schedule_runs"."id", "schedules"."id",'),
    );
    expect(indexQueries).toHaveLength(4);
    for (const { query, params } of indexQueries) {
      const rows = harness.sqlite.prepare(query).all(...params) as { source: string | null }[];
      expect(rows.every((row) => row.source !== 'bot')).toBe(true);
    }
    expect(await harness.storage.listRuns('routine-owned', 133)).toHaveLength(132);
  } finally {
    harness.close();
  }
});

it('distinguishes sidebar queries in the truncated worker diagnostics', async () => {
  const queries: { query: string; params: unknown[] }[] = [];
  const h = createStorageHarness(queries);
  try {
    await h.storage.listSidebarIndexRuns();
    await h.storage.listSidebarIndexRuns({ compact: true });
    const targets = queries.filter(({ query }) => query.startsWith('select "schedule_runs"."id", "schedules"."id",'))
      .map(({ query }) => sanitizeSqlFingerprint(query));
    expect(targets).toHaveLength(9);
    expect(new Set(targets).size).toBe(9);
  } finally { h.close(); }
});

describe('batch read of schedule runs', () => {
  function setup() {
    const h = createStorageHarness();
    const scheduler = new Scheduler({ storage: h.storage, runner: { fire: vi.fn() } });
    const broadcast = vi.fn();
    const warn = vi.fn();
    const options: Parameters<typeof createScheduleOperations>[0] = {
      withScheduler: run => run({ scheduler, storage: h.storage }),
      isRemoteInvoke: () => false,
      hookPathDeps: {
        resolveSessionWorkDir: async () => undefined,
        stabilizeCommand: async ({ command }) => command,
      },
      broadcast, warn,
    };
    const operations = createScheduleOperations(options);
    h.sqlite.exec(`
      INSERT INTO schedules (id, name, prompt, cron_expr, timezone, agent_kind, created_at, updated_at, source)
      VALUES ('one', 'one', '', '', 'UTC', 'codex', 1, 1, 'user'),
             ('two', 'two', '', '', 'UTC', 'codex', 1, 1, NULL),
             ('hidden', 'hidden', '', '', 'UTC', 'codex', 1, 1, 'bot');
      WITH RECURSIVE runs(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM runs WHERE n < 1100)
      INSERT INTO schedule_runs (id, schedule_id, fired_at, status)
      SELECT 'ok-' || n, 'one', 1, 'success' FROM runs;
      INSERT INTO schedule_runs (id, schedule_id, fired_at, status, read_at) VALUES
        ('other', 'two', 1, 'failed', NULL), ('bot', 'hidden', 1, 'success', NULL),
        ('old', 'one', 1, 'aborted', 0), ('skip', 'one', 1, 'skipped', NULL),
        ('stop', 'one', 1, 'aborted', NULL), ('broken', 'one', 1, 'interrupted', NULL),
        ('active', 'one', 1, 'running', NULL);
    `);
    const mark = (global: boolean) => global
      ? operations['maker:schedule:mark-all-runs-read']()
      : operations['maker:schedule:mark-schedule-runs-read']('one');
    const count = () => h.sqlite.prepare('SELECT count(*) FROM schedule_runs WHERE read_at > 0').pluck().get() as number;
    return { ...h, options, mark, count, broadcast, warn };
  }

  it.each([true, false])('yields between commits and leaves new unread results alone (global=%s)', async (global) => {
    const h = setup();
    try {
      const progress: number[] = [];
      const observe = () => {
        progress.push(h.count());
        if (progress.length === 1) {
          h.sqlite.exec(`
            INSERT INTO schedule_runs (id, schedule_id, fired_at, status) VALUES ('new', 'one', 1, 'success');
            UPDATE schedule_runs SET status = 'success' WHERE id = 'active';
          `);
        }
        turn = setImmediate(observe);
      };
      let turn = setImmediate(observe);
      const updated = await h.mark(global).finally(() => clearImmediate(turn));
      expect(progress.length).toBeGreaterThan(0);
      expect(Math.max(...progress.map((n, i) => n - (progress[i - 1] ?? 0)))).toBeLessThanOrEqual(256);
      expect(updated).toBe(global ? 1103 : 1102);
      expect(h.count()).toBe(updated);
      expect(h.sqlite.prepare('SELECT id FROM schedule_runs WHERE read_at IS NULL ORDER BY id').pluck().all())
        .toEqual(global ? ['active', 'bot', 'new', 'skip'] : ['active', 'bot', 'new', 'other', 'skip']);
      expect(h.broadcast.mock.calls).toEqual([[global ? { type: 'all-read' } : { type: 'read', scheduleId: 'one' }]]);
      expect(await h.mark(global)).toBe(2);
      expect(await h.mark(global)).toBe(0);
      expect(h.broadcast).toHaveBeenCalledTimes(2);
    } finally { h.close(); }
  });

  it.each([true, false])('leaves a resumed run result unread when it completes between batches (global=%s)', async (global) => {
    const h = setup();
    const sessionId = 'continued-task';
    const runId = 'resumed-run';
    const scheduler = new Scheduler({
      storage: h.storage, clock: { now: () => 50 },
      runner: { fire: async () => ({ sessionId, resultText: 'continued' }) },
    });
    try {
      h.sqlite.exec(`
        UPDATE schedules SET cron_expr = '* * * * *' WHERE id = 'one';
        UPDATE schedule_runs SET status = 'interrupted' WHERE schedule_id = 'one' AND status = 'success';
        INSERT INTO sessions (id, title, active_turn_started_at) VALUES ('continued-task', 'task', 20);
      `);
      await h.storage.insertRun({ id: runId, scheduleId: 'one', sessionId,
        firedAt: 10, finishedAt: 25, status: 'interrupted', errorMsg: 'app restarted' });
      h.sqlite.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES ('input', 'input', ?, 'user', 'continue', ?, 15)`)
        .run(sessionId, JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'one', runId } }));
      await scheduler.start();

      const resume = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
        expect(h.count()).toBe(256);
        expect((await h.storage.listRuns('one', 1))[0]).toMatchObject({ id: runId, status: 'interrupted', readAt: undefined });
        const resumed = await scheduler.resumeInterruptedRun(sessionId, undefined, runId);
        await expect(resumed?.completion).resolves.toMatchObject({ runId });
        expect((await h.storage.listRuns('one', 1))[0]).toMatchObject({ id: runId, status: 'success', finishedAt: 50, readAt: undefined });
      });
      const [updated] = await Promise.all([h.mark(global), resume]);

      expect((await h.storage.listRuns('one', 1))[0]).toMatchObject({ id: runId, status: 'success', readAt: undefined });
      expect(updated).toBe(global ? 1103 : 1102);
      expect(await h.mark(global)).toBe(1);
    } finally {
      await scheduler.stop();
      h.close();
    }
  });

  it('skips restored failures and replacement runs that reuse a deleted rowid', async () => {
    const h = setup();
    try {
      h.sqlite.exec(`
        INSERT INTO schedule_runs (id, schedule_id, fired_at, status, read_at) VALUES
          ('quiet', 'one', 1, 'failed', 1), ('tail', 'one', 1, 'success', NULL);
      `);
      const change = setImmediate(() => h.sqlite.exec(`
        UPDATE schedule_runs SET read_at = NULL WHERE id = 'quiet';
        DELETE FROM schedule_runs WHERE id = 'tail';
        INSERT INTO schedule_runs (id, schedule_id, fired_at, status) VALUES ('replacement', 'one', 1, 'success');
      `));
      await h.mark(false).finally(() => clearImmediate(change));
      expect(h.sqlite.prepare("SELECT id FROM schedule_runs WHERE id IN ('quiet', 'replacement') AND read_at IS NULL ORDER BY id")
        .pluck().all()).toEqual(['quiet', 'replacement']);
    } finally { h.close(); }
  });

  it.each(['global', 'single', 'pause', 'move'])('refreshes committed batches after a later write fails (%s)', async (entry) => {
    const h = setup();
    try {
      const fail = setImmediate(() => h.sqlite.pragma('query_only = ON'));
      try {
        if (entry === 'pause') {
          await createScheduleOperations(h.options)['maker:schedule:pause']('one');
        } else if (entry === 'move') {
          await settleMovedSchedule(h.options.withScheduler, h.options, 'one', () => 'pause');
        } else {
          await expect(h.mark(entry === 'global')).rejects.toThrow(/readonly/);
        }
      } finally {
        clearImmediate(fail);
        h.sqlite.pragma('query_only = OFF');
      }
      expect(h.count()).toBeGreaterThan(0);
      expect(h.count()).toBeLessThanOrEqual(256);
      expect(h.broadcast.mock.calls).toEqual([[entry === 'global' ? { type: 'all-read' } : { type: 'read', scheduleId: 'one' }]]);
      if (entry === 'pause' || entry === 'move') expect(h.warn).toHaveBeenCalledTimes(1);
      const remaining = (entry === 'global' ? 1103 : 1102) - h.count();
      expect(await h.mark(entry === 'global')).toBe(remaining);
    } finally { h.close(); }
  });
});

it('excludes internal routine history from public indexes, unread counts and deletion', async () => {
  const harness = createStorageHarness();
  try {
    await harness.storage.insert(baseSchedule({ id: 'public' }));
    await harness.storage.insert(baseSchedule({ id: 'routine-owned', source: 'bot', manual: true }));
    await harness.storage.insertRun({ id: 'public-run', scheduleId: 'public', firedAt: 1, finishedAt: 2, status: 'success' });
    await harness.storage.insertRun({ id: 'routine-run', scheduleId: 'routine-owned', firedAt: 1, finishedAt: 2, status: 'success' });
    expect((await harness.storage.listSidebarIndexRuns()).map((run) => run.runId)).toEqual(['public-run']);
    expect(await harness.storage.getUnreadRunCount()).toBe(1);
    await expect(harness.storage.deleteRun('routine-run', { excludeBotSchedules: true })).resolves.toBeNull();
    expect(await harness.storage.listRuns('routine-owned')).toHaveLength(1);
    await harness.storage.markAllUnreadRuns();
    expect(await harness.storage.getUnreadRunCount()).toBe(0);
    expect((await harness.storage.listRuns('routine-owned'))[0].readAt).toBeUndefined();
    await expect(harness.storage.deleteRun('routine-run')).resolves.toMatchObject({ id: 'routine-run' });
    await expect(harness.storage.deleteRun('public-run', { excludeBotSchedules: true })).resolves.toMatchObject({ id: 'public-run' });
  } finally {
    harness.close();
  }
});


it('bounds history chunk reads while preserving run costs and schedule totals', async () => {
  const harness = createStorageHarness();
  try {
    await harness.storage.insert(baseSchedule());
    const session = harness.sqlite.prepare("INSERT INTO sessions (id,title,source) VALUES (?, 'scheduled', 'scheduler')");
    const run = harness.sqlite.prepare("INSERT INTO schedule_runs (id,schedule_id,session_id,fired_at,status,cost_attribution) VALUES (?, 'sch-1', ?, ?, 'success', 'exact')");
    const message = harness.sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?, ?, ?, 'assistant', '{}', ?, 1)");
    harness.sqlite.transaction(() => {
      for (let i = 0; i < 1001; i++) {
        const id = `s-${i}`;
        const runId = `r-${i}`;
        session.run(id);
        run.run(runId, id, i);
        message.run(id, id, id, JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'sch-1', runId }, turnCostUsd: 1 }));
      }
    })();
    let active = 0;
    let peak = 0;
    let messageReads = 0;
    const transport: DbTransport = {
      async send<R>(op: string, args: unknown): Promise<R> {
        if (op !== 'rawAll') throw new Error(`unexpected read operation: ${op}`);
        const { sql, params } = args as { sql: string; params: unknown[] };
        peak = Math.max(peak, ++active);
        if (sql.includes('from "messages"')) messageReads++;
        try {
          const rows = harness.sqlite.prepare(sql).raw().all(...params);
          await new Promise<void>((resolve) => setImmediate(resolve));
          return rows as R;
        } finally { active--; }
      },
      on() {}, onTerminated() {}, async close() {},
    };
    const storage = new DrizzleScheduleStorage(() => createDrizzleProxy(transport) as SchedulerDrizzleDb);
    const runs = await storage.listRuns('sch-1', 1001);
    expect(runs).toHaveLength(1001);
    for (const run of runs) expect(run.costMoney).toEqual(actualMoneyFromLegacyUsd(1));
    expect(messageReads).toBe(3);
    expect(peak).toBe(1);
    peak = messageReads = 0;
    const summaries = await storage.listCostSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ sessionCount: 1001, totalMoney: actualMoneyFromLegacyUsd(1001) });
    expect(messageReads).toBe(3);
    expect(peak).toBe(1);
  } finally { harness.close(); }
});


it('only counts successful PR-triggered runs since the merge when reconciling', async () => {
  const h = createStorageHarness();
  try {
    await h.storage.insert(baseSchedule());
    await h.storage.insertRun({ id: 'check', scheduleId: 'sch-1', firedAt: 30, status: 'failed', triggerSource: 'pr-check' });
    await h.storage.insertRun({ id: 'skipped', scheduleId: 'sch-1', firedAt: 40, status: 'skipped', triggerSource: 'pr-check' });
    expect(await h.storage.hasSuccessfulPrRunSince('sch-1', 20)).toBe(false);
    await h.storage.insertRun({ id: 'watch', scheduleId: 'sch-1', firedAt: 50, status: 'success', triggerSource: 'pr-status' });
    expect(await h.storage.hasSuccessfulPrRunSince('sch-1', 20)).toBe(true);
    expect(await h.storage.hasSuccessfulPrRunSince('sch-1', 51)).toBe(false);
  } finally { h.close(); }
});

it('recovers the latest successful MR observation of this schedule', async () => {
  const h = createStorageHarness();
  try {
    await h.storage.insert(baseSchedule());
    const run = { scheduleId: 'sch-1', triggerSource: 'pr-status' as const };
    const url = 'https://git.example.test/group/project/-/merge_requests/7';
    await h.storage.insertRun({ ...run, id: 'legacy', firedAt: 1, status: 'success' });
    expect(await h.storage.lastSuccessfulMrObservation('sch-1')).toBeNull();
    const previous = { url, signature: 'old' };
    await h.storage.insertRun({ ...run, id: 'previous', firedAt: 2, status: 'success', mrObservation: previous });
    const latest = { url, signature: 'new' };
    await h.storage.insertRun({ ...run, id: 'latest', firedAt: 3, status: 'running', mrObservation: latest });
    await h.storage.insertRun({ ...run, id: 'failed', firedAt: 4, status: 'failed', mrObservation: latest });
    expect(await h.storage.lastSuccessfulMrObservation('sch-1')).toEqual(previous);
    await h.storage.updateRun('latest', { status: 'success' });
    expect(await h.storage.lastSuccessfulMrObservation('sch-1')).toEqual(latest);
    expect(await h.storage.lastSuccessfulMrObservation('other')).toBeNull();
  } finally { h.close(); }
});

it('deduplicates only identical unrecovered failures across persistent history', async () => {
  const h = createStorageHarness();
  try {
    await h.storage.insert(baseSchedule());
    const failed: ScheduleRun = { id: 'failure', scheduleId: 'sch-1', firedAt: 1, status: 'failed', errorMsg: 'pre-run hook failed with exit code 1' };
    await h.storage.insertRun(failed);
    const next = { ...failed, id: 'next', firedAt: 1000 };
    expect(await h.storage.hasUnrecoveredMatchingFailure(failed)).toBe(false);
    expect(await h.storage.hasUnrecoveredMatchingFailure(next)).toBe(true);
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next, errorMsg: 'different failure' })).toBe(false);
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next, scheduleId: 'another' })).toBe(false);
    for (let i = 2; i < 65; i++) await h.storage.insertRun({ id: `skip-${i}`, scheduleId: 'sch-1', firedAt: i, status: 'skipped' });
    expect(await h.storage.hasUnrecoveredMatchingFailure(next)).toBe(true);
    await h.storage.insertRun({ id: 'healthy', scheduleId: 'sch-1', firedAt: 66, status: 'skipped', preRunHookResult: {
      status: 'skipped', decision: 'skip', exitCode: 2, timedOut: false, aborted: false, checkSucceeded: true, durationMs: 1, stdout: 'CINDY_PRECHECK_OK', stderr: '', stdoutTruncated: false, stderrTruncated: false,
    } });
    expect(await h.storage.hasUnrecoveredMatchingFailure(next)).toBe(false);
    await h.storage.insertRun({ ...failed, id: 'execution', firedAt: 67, errorMsg: 'model unavailable' });
    await h.storage.insertRun({ id: 'recovered', scheduleId: 'sch-1', firedAt: 68, status: 'success' });
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next, errorMsg: 'model unavailable' })).toBe(false);
  } finally { h.close(); }
});

it('deduplicates continuation cancellation by reason without losing per-run IDs (#10547)', async () => {
  const h = createStorageHarness();
  try {
    await h.storage.insert(baseSchedule());
    const error = (reason: string, id: string) =>
      `Scheduled turn continuation was cancelled (reason: ${reason}, continuationId: ${id})`;
    const first: ScheduleRun = { id: 'cancel-1', scheduleId: 'sch-1', firedAt: 1,
      status: 'failed', errorMsg: error('wake_contract_unfulfilled', '1') };
    await h.storage.insertRun(first);
    const next = { ...first, id: 'cancel-2', firedAt: 2,
      errorMsg: error('wake_contract_unfulfilled', '2') };
    expect(await h.storage.hasUnrecoveredMatchingFailure(next)).toBe(true);
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next,
      errorMsg: error('user_stop', '2') })).toBe(false);
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next,
      errorMsg: error('wake_contract_unfulfilled', 'unknown') })).toBe(true);
    for (const id of ['0', '-1', '1.5', '9007199254740992', '1) private']) {
      expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next,
        errorMsg: error('wake_contract_unfulfilled', id) })).toBe(false);
    }
    for (const [index, id] of ['0', '-1', '1.5', '9007199254740992', '1) private', '01', ''].entries()) {
      await h.storage.insertRun({ ...first, id: `malformed-${index}`, errorMsg: error('user_stop', id) });
    }
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next,
      errorMsg: error('user_stop', '2') })).toBe(false);
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next,
      errorMsg: error('wake_contract_unfulfilled', '9007199254740991') })).toBe(true);
    await h.storage.insertRun({ ...first, id: 'ordinary', errorMsg: 'other continuationId: 1' });
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next,
      errorMsg: 'other continuationId: 2' })).toBe(false);
    await h.storage.insertRun(next);
    expect((await h.storage.listRuns('sch-1')).find(run => run.id === next.id)?.errorMsg)
      .toBe(error('wake_contract_unfulfilled', '2'));
    await h.storage.insertRun({ id: 'recovered-cancel', scheduleId: 'sch-1', firedAt: 3, status: 'success' });
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next, id: 'cancel-3', firedAt: 4 })).toBe(false);
  } finally { h.close(); }
});

it('deduplicates a persistent permission mismatch until the heartbeat succeeds', async () => {
  const h = createStorageHarness();
  try {
    await h.storage.insert(baseSchedule());
    const gate = {
      status: 'passed', decision: 'run', exitCode: 0, timedOut: false, aborted: false, checkSucceeded: true,
      durationMs: 1, stdout: 'CINDY_PRECHECK_OK', stderr: 'gate warning on stderr', stdoutTruncated: false, stderrTruncated: false,
    } as unknown as NonNullable<ScheduleRun['preRunHookResult']>;
    const errorMsg = '[SCHEDULED_TASK_PERMISSION_MISMATCH] The bound task task-1 is saved as auto, Plan off but its running session uses bypassPermissions, Plan off; the heartbeat was not dispatched. It runs again once the task runs with its saved setting.';
    const first: ScheduleRun = { id: 'mismatch-1', scheduleId: 'sch-1', firedAt: 10, status: 'failed', errorMsg, preRunHookResult: gate };
    expect(await h.storage.hasUnrecoveredMatchingFailure(first)).toBe(false);
    await h.storage.insertRun(first);
    const second: ScheduleRun = { ...first, id: 'mismatch-2', firedAt: 20 };
    expect(await h.storage.hasUnrecoveredMatchingFailure(second)).toBe(true);
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...second, preRunHookResult: undefined })).toBe(false);
    await h.storage.insertRun(second);
    await h.storage.insertRun({ id: 'idle-skip', scheduleId: 'sch-1', firedAt: 25, status: 'skipped', preRunHookResult: { ...gate, status: 'skipped', decision: 'skip', exitCode: 2 } as never });
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...first, id: 'mismatch-3', firedAt: 30 })).toBe(true);
    await h.storage.insertRun({ id: 'recovered', scheduleId: 'sch-1', firedAt: 40, status: 'success' });
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...first, id: 'mismatch-4', firedAt: 50 })).toBe(false);
  } finally { h.close(); }
});

it('tracks transient precheck outage duration in SQLite, skips session bump for quiet failures and escalates after 24 hours', async () => {
  const h = createStorageHarness();
  const broadcastSessionPatched = vi.fn();
  const storage = new CoreDrizzleScheduleStorage(() => h.db, broadcastSessionPatched);
  try {
    h.sqlite
      .prepare(
        `INSERT INTO sessions (id, title, agent_kind, working_dir, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run('sess-pr', 'PR #1', 'claude-code', '/tmp/proj', 1_000, 1_000);
    await storage.insert(baseSchedule({ targetSessionId: 'sess-pr' }));
    const sessionUnread = h.db.select({ status: scheduleUnreadSessionStatus }).from(schema.sessions)
      .where(eq(schema.sessions.id, 'sess-pr'));

    const rateLimitHook = {
      status: 'failed' as const,
      decision: 'block' as const,
      exitCode: 1,
      durationMs: 15,
      stdout: '',
      stderr: 'GitHub API rate limit reached',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      aborted: false,
      prCheckDiagnosis: { kind: 'rate-limit' as const, device: 'Dash的Mac Studio', failures: 1, retryAt: 50_000 },
    };
    const quietHook = { ...rateLimitHook, transientQuiet: true as const };

    await storage.insertRun({ id: 'rl-1', scheduleId: 'sch-1', firedAt: 10_000, status: 'running' });
    await storage.updateRun('rl-1', { preRunHookResult: quietHook });
    await storage.updateRun('rl-1', {
      status: 'failed',
      finishedAt: 10_500,
      readAt: 10_500,
      errorMsg: 'pre-run hook failed: rate limit',
      sessionId: 'sess-pr',
    });
    const sessionAfterQuiet = h.sqlite.prepare('SELECT updated_at FROM sessions WHERE id = ?').get('sess-pr') as { updated_at: number };
    expect(sessionAfterQuiet.updated_at).toBe(1_000);
    expect(broadcastSessionPatched).not.toHaveBeenCalled();
    expect(await storage.getUnreadRunCount()).toBe(0);
    expect(sessionUnread.get()).toEqual({ status: null });
    const indexAfterQuiet = await storage.listSidebarIndexRuns();
    expect(indexAfterQuiet.find((r) => r.runId === 'rl-1')).toMatchObject({
      runId: 'rl-1',
      status: 'failed',
      readAt: 10_500,
      failureRecovered: false,
      failureKind: 'rate-limit',
      preRunTransientQuiet: true,
      prCheckDiagnosis: { kind: 'rate-limit', device: 'Dash的Mac Studio', failures: 1, retryAt: 50_000 },
    });

    expect(await storage.getTransientPrecheckOutageState('sch-1', 'rl-next')).toEqual({
      firstUnrecoveredFiredAt: 10_000,
      lastEscalatedFiredAt: null,
    });
    expect(
      await storage.hasUnrecoveredMatchingFailure({
        id: 'rl-24h',
        scheduleId: 'sch-1',
        firedAt: 10_000 + 86_400_000,
        status: 'failed',
        errorMsg: 'pre-run hook failed: rate limit',
        preRunHookResult: rateLimitHook,
      }),
    ).toBe(false);

    await storage.insertRun({
      id: 'skip-backoff',
      scheduleId: 'sch-1',
      firedAt: 20_000,
      status: 'skipped',
      readAt: 20_000,
      preRunHookResult: { ...rateLimitHook, status: 'skipped', decision: 'skip', exitCode: 2 },
    });
    expect(await storage.getTransientPrecheckOutageState('sch-1', 'rl-24h')).toEqual({
      firstUnrecoveredFiredAt: 10_000,
      lastEscalatedFiredAt: null,
    });

    const escalatedAt = 10_000 + 86_400_000;
    await storage.insertRun({ id: 'rl-24h', scheduleId: 'sch-1', firedAt: escalatedAt, status: 'running' });
    await storage.updateRun('rl-24h', { preRunHookResult: rateLimitHook });
    await storage.updateRun('rl-24h', {
      status: 'failed',
      finishedAt: escalatedAt + 500,
      errorMsg: 'pre-run hook failed: rate limit',
      sessionId: 'sess-pr',
    });
    const sessionAfterEscalation = h.sqlite.prepare('SELECT updated_at FROM sessions WHERE id = ?').get('sess-pr') as { updated_at: number };
    expect(sessionAfterEscalation.updated_at).toBe(escalatedAt + 500);
    expect(broadcastSessionPatched).toHaveBeenCalledWith('sess-pr', {
      updatedAt: new Date(escalatedAt + 500).toISOString(),
    });
    expect(await storage.getUnreadRunCount()).toBe(1);
    expect(sessionUnread.get()).toEqual({ status: 'error' });
    const indexAfterEscalation = await storage.listSidebarIndexRuns();
    const escalatedRow = indexAfterEscalation.find((r) => r.runId === 'rl-24h');
    expect(escalatedRow).toMatchObject({
      runId: 'rl-24h',
      status: 'failed',
      failureRecovered: false,
      failureKind: 'rate-limit',
    });
    expect(escalatedRow?.preRunTransientQuiet).toBeUndefined();
    expect(await storage.getTransientPrecheckOutageState('sch-1', 'rl-after')).toEqual({
      firstUnrecoveredFiredAt: 10_000,
      lastEscalatedFiredAt: escalatedAt,
    });
    expect(
      await storage.hasUnrecoveredMatchingFailure({
        id: 'rl-after',
        scheduleId: 'sch-1',
        firedAt: escalatedAt + 1_000,
        status: 'failed',
        errorMsg: 'pre-run hook failed: rate limit',
        preRunHookResult: rateLimitHook,
      }),
    ).toBe(true);
    expect(
      await storage.hasUnrecoveredMatchingFailure({
        id: 'rl-48h',
        scheduleId: 'sch-1',
        firedAt: escalatedAt + 86_400_000,
        status: 'failed',
        errorMsg: 'pre-run hook failed: rate limit',
        preRunHookResult: rateLimitHook,
      }),
    ).toBe(false);
    await storage.insertRun({
      id: 'rl-quiet-retry', scheduleId: 'sch-1', sessionId: 'sess-pr', status: 'failed',
      firedAt: escalatedAt + 2_000, finishedAt: escalatedAt + 2_500, readAt: escalatedAt + 2_500,
      preRunHookResult: quietHook,
    });
    expect(sessionUnread.get()).toEqual({ status: 'error' });
    const authHook = {
      ...rateLimitHook,
      stderr: 'GitHub auth token expired',
      prCheckDiagnosis: { kind: 'auth', device: 'Dash的Mac Studio', failures: 1 },
    };
    await storage.insertRun({
      id: 'auth-1',
      scheduleId: 'sch-1',
      firedAt: escalatedAt + 10_000,
      finishedAt: escalatedAt + 10_500,
      status: 'failed',
      errorMsg: 'pre-run hook failed: auth',
      preRunHookResult: authHook,
    });
    expect(
      await storage.hasUnrecoveredMatchingFailure({
        id: 'auth-48h',
        scheduleId: 'sch-1',
        firedAt: escalatedAt + 10_000 + 86_400_000,
        status: 'failed',
        errorMsg: 'pre-run hook failed: auth',
        preRunHookResult: authHook,
      }),
    ).toBe(true);

    await storage.insertRun({
      id: 'skip-ok',
      scheduleId: 'sch-1',
      firedAt: escalatedAt + 20_000,
      status: 'skipped',
      readAt: escalatedAt + 20_000,
      preRunHookResult: { ...rateLimitHook, status: 'skipped', decision: 'skip', exitCode: 2, checkSucceeded: true },
    });
    expect(await storage.getTransientPrecheckOutageState('sch-1', 'rl-fresh')).toEqual({
      firstUnrecoveredFiredAt: null,
      lastEscalatedFiredAt: null,
    });
    expect(sessionUnread.get()).toEqual({ status: null });

    await storage.insertRun({
      id: 'json-glitch',
      scheduleId: 'sch-1',
      firedAt: escalatedAt + 30_000,
      finishedAt: escalatedAt + 30_500,
      readAt: escalatedAt + 30_500,
      status: 'failed',
      errorMsg: 'pre-run hook failed with exit code 1: main-scan failed (status 1): unexpected end of JSON input',
      preRunHookResult: {
        status: 'failed',
        decision: 'block',
        exitCode: 1,
        durationMs: 25,
        stdout: '',
        stderr: 'main-scan failed (status 1): unexpected end of JSON input',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
        transientQuiet: true,
      },
    });
    expect(await storage.getTransientPrecheckOutageState('sch-1', 'json-next')).toEqual({
      firstUnrecoveredFiredAt: escalatedAt + 30_000,
      lastEscalatedFiredAt: null,
    });
    await storage.insertRun({
      id: 'skip-ok-2',
      scheduleId: 'sch-1',
      firedAt: escalatedAt + 35_000,
      status: 'skipped',
      readAt: escalatedAt + 35_000,
      preRunHookResult: { ...rateLimitHook, status: 'skipped', decision: 'skip', exitCode: 2, checkSucceeded: true },
    });
    for (const [id, stderr, offset] of [
      ['non-transient-underscore', 'custom EAIXAGAIN error', 40_000],
      ['shell-syntax-error', 'bash: -c: line 1: unexpected EOF while looking for matching quote', 50_000],
    ] as const) {
      await storage.insertRun({
        id,
        scheduleId: 'sch-1',
        firedAt: escalatedAt + offset,
        finishedAt: escalatedAt + offset + 500,
        status: 'failed',
        errorMsg: 'pre-run hook failed',
        preRunHookResult: {
          status: 'failed',
          decision: 'block',
          exitCode: 1,
          durationMs: 10,
          stdout: '',
          stderr,
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
        },
      });
      expect(await storage.getTransientPrecheckOutageState('sch-1', 'next-run')).toEqual({
        firstUnrecoveredFiredAt: null,
        lastEscalatedFiredAt: null,
      });
    }

    const routeOutageAt = escalatedAt + 60_000;
    await storage.insertRun({
      id: 'pr-unknown-no-route',
      scheduleId: 'sch-1',
      firedAt: routeOutageAt,
      finishedAt: routeOutageAt + 500,
      readAt: routeOutageAt + 500,
      status: 'failed',
      errorMsg: 'pre-run hook failed with exit code 1: [pr-heartbeat-gate] Network error reaching GitHub: dial tcp 4.237.22.34:443: connect: no route to host',
      preRunHookResult: {
        status: 'failed',
        decision: 'block',
        exitCode: 1,
        durationMs: 30,
        stdout: '',
        stderr: '[pr-heartbeat-gate] Network error reaching GitHub: dial tcp 4.237.22.34:443: connect: no route to host; PR snapshot failed 3 consecutive rounds.',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
        transientQuiet: true,
        prCheckDiagnosis: { kind: 'unknown' as const, device: 'Dash的MacBook Pro', failures: 3, retryAt: routeOutageAt + 1_800_000 },
      },
    });
    expect(await storage.getTransientPrecheckOutageState('sch-1', 'pr-unknown-next')).toEqual({
      firstUnrecoveredFiredAt: routeOutageAt,
      lastEscalatedFiredAt: null,
    });
    await storage.insertRun({
      id: 'skip-ok-3',
      scheduleId: 'sch-1',
      firedAt: routeOutageAt + 5_000,
      status: 'skipped',
      readAt: routeOutageAt + 5_000,
      preRunHookResult: { ...rateLimitHook, status: 'skipped', decision: 'skip', exitCode: 2, checkSucceeded: true },
    });
    for (const [id, diagnosisKind, stderr, offset] of [
      ['pr-unknown-404', 'unknown', '[pr-heartbeat-gate] HTTP 404 Not Found', 10_000],
      ['pr-auth-with-route-stderr', 'auth', 'dial tcp 4.237.22.34:443: connect: no route to host', 20_000],
    ] as const) {
      await storage.insertRun({
        id,
        scheduleId: 'sch-1',
        firedAt: routeOutageAt + offset,
        finishedAt: routeOutageAt + offset + 500,
        status: 'failed',
        errorMsg: 'pre-run hook failed',
        preRunHookResult: {
          status: 'failed',
          decision: 'block',
          exitCode: 1,
          durationMs: 10,
          stdout: '',
          stderr,
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          prCheckDiagnosis: { kind: diagnosisKind, device: 'Dash的MacBook Pro', failures: 1, retryAt: routeOutageAt + offset + 1_800_000 },
        },
      });
      expect(await storage.getTransientPrecheckOutageState('sch-1', 'next-run')).toEqual({
        firstUnrecoveredFiredAt: null,
        lastEscalatedFiredAt: null,
      });
    }
  } finally { h.close(); }
});

it('round-trips schedule groupDelivery through SQLite and clears it on update', async () => {
  const h = createStorageHarness();
  try {
    const storage = h.storage;
    const roomA = '20000000-0000-4000-8000-000000000001';
    const roomB = '20000000-0000-4000-8000-000000000002';
    const threadRoot = '30000000-0000-4000-8000-000000000001';
    const created = baseSchedule({
      id: 'sch-group-1',
      groupDelivery: {
        groupId: roomA,
        threadRootId: threadRoot,
        sender: 'bot',
        botId: 'bot-1',
        groupName: 'Feedback',
      },
    });
    await storage.insert(created);
    expect((await storage.get('sch-group-1'))?.groupDelivery).toEqual(created.groupDelivery);

    await storage.update('sch-group-1', {
      groupDelivery: { groupId: roomB, sender: 'assistant' },
    });
    expect((await storage.get('sch-group-1'))?.groupDelivery).toEqual({
      groupId: roomB,
      sender: 'assistant',
    });

    await storage.update('sch-group-1', { groupDelivery: undefined });
    expect((await storage.get('sch-group-1'))?.groupDelivery).toBeUndefined();
  } finally {
    h.close();
  }
});

it('prunes only dormant expired user schedules and their runs, retaining the original conversation', async () => {
  const { sqlite, storage, close } = createStorageHarness();
  try {
    const cutoff = 1_800_000_000_000;
    sqlite.exec("INSERT INTO sessions(id, title) VALUES ('original', 'Original task')");
    const expired = (id: string, overrides: Partial<Schedule> = {}) => storage.insert(baseSchedule({
      id, status: 'expired', nextFireAt: undefined, targetSessionId: 'original', ...overrides,
    }));
    await expired('expired-once', { recurring: false, lastFinishedAt: cutoff });
    await expired('passed-deadline', { expireAt: cutoff });
    await expired('read-failure');
    await expired('updated', { updatedAt: cutoff + 1 });
    await expired('recent-deadline', { expireAt: cutoff + 1 });
    await expired('recent-finish', { lastFinishedAt: cutoff + 1 });
    await expired('active', { status: 'active' });
    await expired('paused', { status: 'paused' });
    await expired('project', { source: 'project' });
    await expired('bot', { source: 'bot' });
    await expired('inflight');
    await expired('failed');
    await expired('interrupted');
    await expired('recent-run');
    await expired('running');
    await expired('missed', { recurring: false });
    const run = sqlite.prepare(`INSERT INTO schedule_runs
      (id, schedule_id, session_id, fired_at, finished_at, status, read_at)
      VALUES (?, ?, 'original', ?, ?, ?, ?)`);
    run.run('one', 'expired-once', cutoff - 1, cutoff, 'success', null);
    run.run('seen', 'read-failure', cutoff - 1, cutoff, 'failed', cutoff);
    run.run('error', 'failed', cutoff - 30, cutoff - 20, 'failed', null);
    run.run('later', 'failed', cutoff - 10, cutoff, 'success', cutoff);
    run.run('restart', 'interrupted', cutoff - 1, cutoff, 'interrupted', 0);
    run.run('recent', 'recent-run', cutoff - 1, cutoff + 1, 'success', null);
    run.run('busy', 'running', cutoff - 1, null, 'running', null);
    run.run('once-missed-missed-1', 'missed', cutoff - 9, cutoff - 8, 'failed', cutoff - 7);
    const prune = () => storage.pruneExpiredSchedules(cutoff, 2, ['inflight']);
    const first = await prune();
    expect(first).toHaveLength(2);
    expect([...first, ...await prune()].sort()).toEqual(['expired-once', 'passed-deadline', 'read-failure']);
    expect(await prune()).toEqual([]);
    expect(sqlite.prepare('SELECT id FROM schedule_runs ORDER BY id').pluck().all())
      .toEqual(['busy', 'error', 'later', 'once-missed-missed-1', 'recent', 'restart']);
    expect(sqlite.prepare('SELECT id FROM sessions').pluck().all()).toEqual(['original']);
    await storage.update('inflight', { status: 'active' });
    expect(await storage.pruneExpiredSchedules(cutoff, 2, [])).toEqual([]);
    sqlite.exec("UPDATE schedule_runs SET read_at = 1 WHERE id = 'error'");
    expect(await prune()).toEqual(['failed']);
    sqlite.exec("UPDATE schedule_runs SET status = 'skipped' WHERE id = 'once-missed-missed-1'");
    expect(await prune()).toEqual(['missed']);
  } finally { close(); }
});

it('keeps distinct skipped runs when a retained row moves across the pruning cursor', async () => {
  const h = createStorageHarness();
  try {
    await h.storage.insert(baseSchedule());
    h.sqlite.exec(`
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 320)
      INSERT INTO schedule_runs (id, schedule_id, fired_at, status)
      SELECT printf('run-%03d', i), 'sch-1', i, 'skipped' FROM n
    `);
    let pageReads = 0;
    const db = drizzle(h.sqlite, { schema, logger: { logQuery(query) {
      if (query.startsWith('select') && query.includes('schedule_runs.rowid') && ++pageReads === 2) {
        h.sqlite.exec("UPDATE schedule_runs SET fired_at = 64 WHERE id = 'run-320'");
        h.sqlite.exec("UPDATE schedule_runs SET fired_at = 63 WHERE id = 'run-319'");
      }
    } } });
    const storage = new DrizzleScheduleStorage(() => db);
    expect(await storage.pruneOldSkippedRuns(321, 2)).toBe(318);
    expect(h.sqlite.prepare('SELECT id FROM schedule_runs ORDER BY id').pluck().all()).toEqual(['run-064', 'run-320']);
  } finally { h.close(); }
});

it('serves foreground session reads and writes between startup pruning batches on the migrated worker database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scheduler-prune-'));
  const dbPath = join(dir, 'history.db');
  const desktopRoot = join(__dirname, '../../../..');
  const drizzleDir = join(desktopRoot, 'drizzle');
  const sqliteVecExtPath = join(desktopRoot, 'native/sqlite-vec', `${process.platform}-${process.arch}`,
    process.platform === 'win32' ? 'vec0.dll' : process.platform === 'linux' ? 'vec0.so' : 'vec0.dylib');
  const now = Date.now();
  const cutoff = now - 8 * 24 * 3_600_000;
  let worker: WorkerThreadTransport | undefined;
  let scheduler: Scheduler | undefined;
  try {
    const seed = createBetterSqliteDatabase(dbPath);
    try {
      seed.loadExtension(sqliteVecExtPath);
      runMigrationReplay(seed, { drizzleDir });
      const storage = new DrizzleScheduleStorage(() => drizzle(seed, { schema }));
      for (const id of ['a', 'b']) await storage.insert(baseSchedule({ id, status: 'paused' }));
      seed.prepare('INSERT INTO sessions (id, created_at, updated_at) VALUES (?, ?, ?)').run('existing', now, now);
      await storage.insert(baseSchedule({
        id: 'expired-worker', status: 'expired', recurring: false, nextFireAt: undefined,
        createdAt: cutoff - 5, updatedAt: cutoff - 5, lastFinishedAt: cutoff - 3, targetSessionId: 'existing',
      }));
      seed.prepare(`INSERT INTO schedule_runs (id, schedule_id, session_id, fired_at, finished_at, status)
        VALUES ('old-run', 'expired-worker', 'existing', ?, ?, 'success')`).run(cutoff - 4, cutoff - 3);
      const insert = seed.prepare('INSERT INTO schedule_runs (id, schedule_id, fired_at, status, pre_run_hook_result) VALUES (?, ?, ?, ?, ?)');
      seed.transaction(() => {
        for (const scheduleId of ['a', 'b']) {
          for (let i = 4095; i >= 0; i--) {
            const hook = scheduleId === 'a' && (i === 2 || i === 3) ? '{"checkSucceeded":true}' : '{invalid';
            insert.run(`${scheduleId}-${String(i).padStart(4, '0')}`, scheduleId, cutoff - 2, 'skipped', hook);
          }
          insert.run(`${scheduleId}-recent`, scheduleId, cutoff, 'skipped', null);
          insert.run(`${scheduleId}-success`, scheduleId, cutoff - 3, 'success', null);
        }
      })();
    } finally { seed.close(); }
    const workerScriptPath = await buildDbWorkerBundle(join(dir, 'bundle'));
    const transport = new WorkerThreadTransport({
      dbPath, drizzleDir, sqliteVecExtPath, workerScriptPath, betterSqliteModulePath: require.resolve('better-sqlite3'),
    });
    worker = transport;
    const firstDelete = Promise.withResolvers<{ sql: string; params: unknown[] }>();
    const db = createDrizzleProxy({
      send<R>(op: string, args?: unknown) {
        const reply = transport.send<R>(op, args);
        const statement = args as { sql: string; params: unknown[] };
        if (op === 'run' && /^delete from "schedule_runs"/i.test(statement.sql)) firstDelete.resolve(statement);
        return reply;
      },
    });
    const storage = new DrizzleScheduleStorage(() => db);
    const prune = vi.spyOn(storage, 'pruneOldSkippedRuns');
    const pruneExpired = vi.spyOn(storage, 'pruneExpiredSchedules');
    scheduler = new Scheduler({ storage, runner: { fire: vi.fn() }, clock: { now: () => now }, tickIntervalMs: 3_600_000 });
    await scheduler.start();
    await scheduler.tick();
    const pruning = prune.mock.results[0].value as Promise<number>;
    const statement = await Promise.race([firstDelete.promise, pruning.then(() => { throw new Error('Expected a pruning batch'); })]);
    const started = performance.now();
    const [existing, receipt] = await Promise.all([
      db.select({ id: schema.sessions.id }).from(schema.sessions).where(eq(schema.sessions.id, 'existing')),
      db.insert(schema.sessions).values({ id: 'created', createdAt: now, updatedAt: now }).run(),
    ]);
    expect(existing).toEqual([{ id: 'existing' }]);
    expect(receipt.changes).toBe(1);
    expect(await db.select({ id: schema.sessions.id }).from(schema.sessions).where(eq(schema.sessions.id, 'created')))
      .toEqual([{ id: 'created' }]);
    expect(performance.now() - started).toBeLessThan(3000);
    const remaining = await db.select({ n: sql<number>`count(*)` }).from(schema.scheduleRuns);
    expect(remaining[0].n).toBeGreaterThan(103);
    expect(await pruning).toBe(2 * 4098 - 103);
    expect(await pruneExpired.mock.results[0].value).toEqual(['expired-worker']);
    expect(await storage.get('expired-worker')).toBeNull();
    expect(await storage.listRuns('expired-worker', 1)).toEqual([]);
    expect(await db.select({ id: schema.sessions.id }).from(schema.sessions).where(eq(schema.sessions.id, 'existing')))
      .toEqual([{ id: 'existing' }]);
    const plan = await transport.send<{ detail: string }[]>('query', { sql: 'EXPLAIN QUERY PLAN ' + statement.sql, params: statement.params });
    expect(plan.map(row => row.detail).join('\n')).not.toMatch(/CORRELATED|SCAN (?:schedule_runs|r)\b/);
    const recoveryQuery = db.select({ recovered: failureRecoveredSql('schedule_runs') })
      .from(schema.scheduleRuns).where(eq(schema.scheduleRuns.id, 'a-0001')).toSQL();
    const recoveryPlan = await transport.send<{ detail: string }[]>('query', {
      sql: 'EXPLAIN QUERY PLAN ' + recoveryQuery.sql, params: recoveryQuery.params,
    });
    expect(recoveryPlan.map(row => row.detail).join('\n')).toMatch(/SEARCH recovered USING INDEX idx_schedule_runs_schedule\b/);
    for (const scheduleId of ['a', 'b']) {
      const kept = await db.select({ id: schema.scheduleRuns.id }).from(schema.scheduleRuns)
        .where(eq(schema.scheduleRuns.scheduleId, scheduleId)).orderBy(schema.scheduleRuns.id);
      const expected = Array.from({ length: 49 }, (_, i) => `${scheduleId}-${4047 + i}`);
      if (scheduleId === 'a') expected.unshift('a-0003');
      expect(kept.map(row => row.id)).toEqual([...expected, `${scheduleId}-recent`, `${scheduleId}-success`]);
    }
    expect(await storage.pruneOldSkippedRuns(cutoff)).toBe(0);
  } finally {
    await scheduler?.stop();
    await worker?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it('pruneOldSkippedRuns preserves all skipped runs within the retention window and trims older rows beyond keepPerSchedule', async () => {
  const h = createStorageHarness();
  try {
    const storage = h.storage;
    const now = Date.UTC(2026, 6, 10, 12, 0, 0);
    const cutoff = now - 8 * 24 * 3_600_000;
    await storage.insert(baseSchedule({ id: 'sch-a', createdAt: now - 30 * 24 * 3_600_000, updatedAt: now }));
    await storage.insert(baseSchedule({ id: 'sch-b', createdAt: now - 30 * 24 * 3_600_000, updatedAt: now }));

    for (let i = 1; i <= 4; i++) {
      await storage.insertRun({
        id: `a-old-skip-${i}`,
        scheduleId: 'sch-a',
        firedAt: cutoff - (5 - i) * 3_600_000,
        finishedAt: cutoff - (5 - i) * 3_600_000 + 50,
        status: 'skipped',
      });
    }
    for (let i = 1; i <= 3; i++) {
      await storage.insertRun({
        id: `a-recent-skip-${i}`,
        scheduleId: 'sch-a',
        firedAt: cutoff + i * 60_000,
        finishedAt: cutoff + i * 60_000 + 50,
        status: 'skipped',
      });
    }
    await storage.insertRun({
      id: 'a-old-success',
      scheduleId: 'sch-a',
      firedAt: cutoff - 10 * 3_600_000,
      finishedAt: cutoff - 10 * 3_600_000 + 500,
      status: 'success',
    });

    for (let i = 1; i <= 3; i++) {
      await storage.insertRun({
        id: `b-old-skip-${i}`,
        scheduleId: 'sch-b',
        firedAt: cutoff - (4 - i) * 3_600_000,
        finishedAt: cutoff - (4 - i) * 3_600_000 + 50,
        status: 'skipped',
      });
    }

    const removed = await storage.pruneOldSkippedRuns(cutoff, 2);
    expect(removed).toBe(5);

    const aRuns = (await storage.listRuns('sch-a', 20)).map((r) => r.id).sort();
    expect(aRuns).toEqual(['a-old-success', 'a-recent-skip-1', 'a-recent-skip-2', 'a-recent-skip-3']);

    const bRuns = (await storage.listRuns('sch-b', 20)).map((r) => r.id).sort();
    expect(bRuns).toEqual(['b-old-skip-2', 'b-old-skip-3']);
  } finally {
    h.close();
  }
});

it('rechecks compact legacy bindings after restore, archive and deletion without a schedule write', async () => {
  const harness = createStorageHarness();
  try {
    const schedule = baseSchedule({ id: 'legacy-compact', name: 'Legacy', workingDir: '/repo' });
    await harness.storage.insert(schedule);
    enableLegacySessionFallback(harness, schedule.id);
    harness.db.run(sql`
      INSERT INTO sessions (id, title, source, status, workspace_kind, working_dir, created_at, updated_at)
      VALUES ('legacy-task', '[Schedule] Legacy', 'scheduler', 'archived', 'project', '/repo', 1, 2)
    `);
    const load = () => harness.storage.listSidebarIndexRuns({ compact: true });
    expect(await load()).toEqual([]);

    harness.db.run(sql`UPDATE sessions SET status = 'active' WHERE id = 'legacy-task'`);
    const restored = await load();
    expect(restored).toEqual([expect.objectContaining({ sessionId: 'legacy-task', scheduleId: schedule.id })]);
    expect(await load()).toBe(restored);

    harness.db.run(sql`UPDATE sessions SET status = 'archived' WHERE id = 'legacy-task'`);
    expect(await load()).toEqual([]);
    harness.db.run(sql`UPDATE sessions SET status = 'active' WHERE id = 'legacy-task'`);
    expect(await load()).toEqual(restored);
    harness.db.run(sql`DELETE FROM sessions WHERE id = 'legacy-task'`);
    expect(await load()).toEqual([]);
  } finally {
    harness.close();
  }
});

it('keeps the sidebar index cached across writes that cannot change it', async () => {
  const queries: { query: string; params: unknown[] }[] = [];
  const h = createStorageHarness(queries);
  try {
    installScheduleIndexWriteCounters(h.sqlite);
    h.sqlite.exec("INSERT INTO sessions (id, title, source) VALUES ('task', '[Schedule] daily standup', 'scheduler')");
    await h.storage.insert(baseSchedule());
    await h.storage.insertRun({ id: 'run', scheduleId: 'sch-1', sessionId: 'task', status: 'running', firedAt: 1 });
    const full = await h.storage.listSidebarIndexRuns();
    const compact = await h.storage.listSidebarIndexRuns({ compact: true });

    h.sqlite.exec(`
      INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('m', 'm', 'task', 'user', 'x', 1);
      UPDATE messages SET content = 'y';
      UPDATE sessions SET updated_at = 9, context_tokens = 5;
      UPDATE schedules SET last_fired_at = 9, last_finished_at = 9, updated_at = 9;
      UPDATE schedule_runs SET cost_amount = 1, status = status;
    `);
    await h.storage.touchRunHeartbeats(['run'], 10);
    queries.length = 0;
    expect(await h.storage.listSidebarIndexRuns()).toBe(full);
    expect(await h.storage.listSidebarIndexRuns({ compact: true })).toBe(compact);
    expect(queries.filter(({ query }) => /schedule_runs|"schedules"|"sessions"/.test(query))).toEqual([]);
  } finally {
    h.close();
  }
});

it('rebuilds both sidebar index views after every write that can change them', async () => {
  const h = createStorageHarness();
  try {
    installScheduleIndexWriteCounters(h.sqlite);
    await h.storage.insert(baseSchedule({ id: 'legacy', name: 'Legacy', workingDir: '/repo' }));
    enableLegacySessionFallback(h, 'legacy');
    await h.storage.insert(baseSchedule({ id: 'bot', source: 'bot' }));
    await h.storage.insert(baseSchedule({ id: 'plain', name: 'Plain' }));
    const views = async (storage: DrizzleScheduleStorage) => ({
      full: await storage.listSidebarIndexRuns(),
      compact: await storage.listSidebarIndexRuns({ compact: true }),
    });
    const legacyTask = (id: string) => `INSERT INTO sessions (id, title, source, working_dir, updated_at)
      VALUES ('${id}', '[Schedule] Legacy', 'scheduler', '/repo', 1)`;
    const run = (id: string, schedule: string, task: string | null, status: string, firedAt: number) =>
      `INSERT INTO schedule_runs (id, schedule_id, session_id, status, fired_at, read_at)
       VALUES ('${id}', '${schedule}', ${task ? `'${task}'` : 'NULL'}, '${status}', ${firedAt}, 1)`;
    let previous = await views(h.storage);
    for (const write of [
      legacyTask('task'),
      "UPDATE sessions SET updated_at = 2 WHERE id = 'task'",
      "INSERT OR REPLACE INTO sessions (id, title, source) VALUES ('task', 'Chat', 'desktop')",
      legacyTask('task').replace('INSERT', 'INSERT OR REPLACE'),
      run('public-run', 'legacy', 'task', 'success', 10),
      run('bot-run', 'bot', 'task', 'success', 20),
      "UPDATE sessions SET updated_at = 3 WHERE id = 'task'",
      "UPDATE sessions SET title = '[Schedule] Other' WHERE id = 'task'",
      "UPDATE sessions SET title = '[Schedule] Legacy' WHERE id = 'task'",
      "UPDATE sessions SET source = 'desktop' WHERE id = 'task'",
      "UPDATE sessions SET source = 'scheduler', updated_at = 4 WHERE id = 'task'",
      "UPDATE sessions SET working_dir = '/else' WHERE id = 'task'",
      "DELETE FROM schedules WHERE id = 'bot'",
      legacyTask('plain-task'),
      run('plain-run', 'plain', 'plain-task', 'running', 30),
      "UPDATE schedule_runs SET status = 'failed', finished_at = 31, error_msg = 'boom' WHERE id = 'plain-run'",
      "UPDATE schedule_runs SET error_msg = 'other' WHERE id = 'plain-run'",
      "UPDATE schedule_runs SET read_at = NULL WHERE id = 'plain-run'",
      "UPDATE schedules SET next_fire_at = 77 WHERE id = 'plain'",
      "UPDATE schedules SET name = 'Renamed' WHERE id = 'plain'",
      run('recovery', 'plain', null, 'success', 40),
      "DELETE FROM schedule_runs WHERE id = 'recovery'",
      "UPDATE sessions SET status = 'archived' WHERE id = 'plain-task'",
      "DELETE FROM sessions WHERE id = 'plain-task'",
      "DELETE FROM schedules WHERE id = 'plain'",
    ]) {
      h.sqlite.exec(write);
      const next = await views(h.storage);
      expect(next, write).toEqual(await views(new DrizzleScheduleStorage(() => h.db)));
      expect(next, write).not.toEqual(previous);
      previous = next;
    }
  } finally {
    h.close();
  }
});

it('does not reuse a sidebar index snapshot across database connections that count the same writes', async () => {
  const [a, b] = [createStorageHarness(), createStorageHarness()];
  try {
    for (const [h, name] of [[a, 'first'], [b, 'second']] as const) {
      installScheduleIndexWriteCounters(h.sqlite);
      await h.storage.insert(baseSchedule());
      await h.storage.insertRun({ id: name, scheduleId: 'sch-1', status: 'success', firedAt: 1 });
    }
    let current = a.db;
    const storage = new DrizzleScheduleStorage(() => current);
    const ids = async () => (await storage.listSidebarIndexRuns()).map((run) => run.runId);
    expect(await ids()).toEqual(['first']);
    current = b.db;
    expect(await ids()).toEqual(['second']);

    current = a.db;
    const reads = [ids(), ids()];
    current = b.db;
    reads.push(ids());
    expect(await Promise.all(reads)).toEqual([['first'], ['first'], ['second']]);

    let sqlite = a.sqlite;
    const restarting = createDrizzleProxy({
      async send<R>(_op: string, args: unknown): Promise<R> {
        const { sql: text, params } = args as { sql: string; params: unknown[] };
        return sqlite.prepare(text).raw().all(...params) as R;
      },
    }) as SchedulerDrizzleDb;
    const restarted = new DrizzleScheduleStorage(() => restarting);
    expect((await restarted.listSidebarIndexRuns()).map((run) => run.runId)).toEqual(['first']);
    sqlite = b.sqlite;
    expect((await restarted.listSidebarIndexRuns()).map((run) => run.runId)).toEqual(['second']);
  } finally {
    a.close();
    b.close();
  }
});

it('runs the queued sidebar index read after the one before it fails', async () => {
  const h = createStorageHarness();
  try {
    await h.storage.insert(baseSchedule());
    await h.storage.insertRun({ id: 'run', scheduleId: 'sch-1', status: 'success', firedAt: 1 });
    let fail = true;
    const db = new Proxy(h.db, { get(target, prop) {
      if (prop === 'select' && fail) {
        fail = false;
        throw new Error('read failed');
      }
      return Reflect.get(target, prop);
    } });
    const storage = new DrizzleScheduleStorage(() => db);
    const [first, queued] = await Promise.allSettled([storage.listSidebarIndexRuns(), storage.listSidebarIndexRuns()]);
    expect(first).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'read failed' }) });
    expect(queued).toMatchObject({ status: 'fulfilled', value: [expect.objectContaining({ runId: 'run' })] });
  } finally {
    h.close();
  }
});

it.each([undefined, { compact: true }])('never lists a settled interruption as history when it settles between index queries: %o', async (options) => {
  for (let settleAfter = 1, queries = Infinity; settleAfter <= queries; settleAfter++) {
    const h = createStorageHarness();
    try {
      await h.storage.insert(baseSchedule());
      h.sqlite.exec("INSERT INTO sessions (id, title, source) VALUES ('task', 'task', 'scheduler')");
      for (const [id, status, firedAt] of [['settling', 'interrupted', 1], ['latest', 'aborted', 2]] as const) {
        await h.storage.insertRun({ id, scheduleId: 'sch-1', sessionId: 'task', status, firedAt, finishedAt: firedAt, readAt: firedAt });
      }
      let sent = 0;
      const db = createDrizzleProxy({
        async send<R>(_op: string, args: unknown): Promise<R> {
          const { sql: text, params } = args as { sql: string; params: unknown[] };
          const rows = h.sqlite.prepare(text).raw().all(...params);
          if (++sent === settleAfter) h.sqlite.exec("UPDATE schedule_runs SET status = 'success' WHERE id = 'settling'");
          return rows as R;
        },
      }) as SchedulerDrizzleDb;
      const storage = new DrizzleScheduleStorage(() => db);
      const during = (await storage.listSidebarIndexRuns(options)).map(({ runId, status }) => `${runId}:${status}`);
      queries = sent;
      expect(during, `settled after query ${settleAfter}`).not.toContain('settling:success');
      expect((await storage.listSidebarIndexRuns(options)).map((run) => run.runId)).toEqual(['latest']);
    } finally {
      h.close();
    }
  }
});

it('keeps the failure behind an interruption visible, in task order, without reading internal rows', async () => {
  const queries: { query: string; params: unknown[] }[] = [];
  const h = createStorageHarness(queries);
  try {
    for (const id of ['a', 'b', 'c']) await h.storage.insert(baseSchedule({ id }));
    await h.storage.insert(baseSchedule({ id: 'bot', source: 'bot' }));
    for (const id of ['failed-only', 'interrupted', 'bot-interrupted']) {
      h.sqlite.prepare("INSERT INTO sessions (id, title, source) VALUES (?, ?, 'scheduler')").run(id, id);
    }
    const add = (id: string, scheduleId: string, sessionId: string, status: 'failed' | 'interrupted' | 'aborted', firedAt: number) =>
      h.storage.insertRun({ id, scheduleId, sessionId, status, firedAt, finishedAt: firedAt, readAt: firedAt });
    await add('a-failed', 'a', 'failed-only', 'failed', 1);
    await add('a-latest', 'a', 'failed-only', 'aborted', 9);
    await add('b-failed', 'b', 'interrupted', 'failed', 1);
    await add('b-interrupted', 'b', 'interrupted', 'interrupted', 2);
    await add('b-latest', 'b', 'interrupted', 'aborted', 9);
    await add('c-failed', 'c', 'bot-interrupted', 'failed', 1);
    await add('c-bot', 'bot', 'bot-interrupted', 'interrupted', 2);
    for (const options of [undefined, { compact: true }]) {
      queries.length = 0;
      const ids = (await h.storage.listSidebarIndexRuns(options)).map((run) => run.runId);
      expect(ids).toEqual(['a-failed', 'b-interrupted', 'c-failed', 'b-failed', 'a-latest', 'b-latest']);
      for (const { query, params } of queries.filter(({ query }) => query.includes('"schedule_runs"."error_msg"'))) {
        const rows = h.sqlite.prepare(query).raw().all(...params) as unknown[][];
        expect(rows.some((row) => row.includes('c-bot'))).toBe(false);
      }
      for (const { query, params } of queries.filter(({ query }) => query.includes('AS failure'))) {
        const plan = h.sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as { detail: string }[];
        expect(plan.map(({ detail }) => detail).filter((detail) => /^SCAN (schedule_runs|newest)/.test(detail))).toEqual([]);
      }
    }
  } finally {
    h.close();
  }
});

it('limits legacy archive binding candidates and aliases to the requested page keys', async () => {
  const queries: { query: string; params: unknown[] }[] = [];
  const harness = createStorageHarness(queries);
  try {
    await harness.storage.insert(baseSchedule({ id: 'renamed', name: 'New name', workingDir: '/qa' }));
    enableLegacySessionFallback(harness, 'renamed');
    const insert = harness.sqlite.prepare(
      "INSERT INTO sessions (id,title,source,status,workspace_kind,working_dir,created_at,updated_at) VALUES (?,?,'scheduler','archived','project','/qa',1,2)",
    );
    for (let i = 0; i < 100; i++) {
      const id = `prior-${i}`;
      insert.run(id, i === 0 ? '[Schedule] Old name' : `[Schedule] Unrelated ${i}`);
      await harness.storage.insertRun({ id: `run-${i}`, scheduleId: 'renamed', sessionId: id, status: 'success', firedAt: i+1 });
    }
    queries.length = 0;
    const row = { id: 'unbound', workspaceKind: 'project' as const, workingDir: '/qa', source: 'scheduler' as const, title: '[Schedule] Old name' };
    const duplicates = Array.from({ length: 38 }, (_, i) => ({ ...row, id: `unbound-${i}`, title: '[Schedule]  Old name ' }));
    const bindings = await DrizzleScheduleStorage.archivedPageBindings(harness.db, [
      row, ...duplicates, { ...row, id: 'different-dir', workingDir: '/elsewhere' },
    ]);
    expect([...bindings]).toEqual([row, ...duplicates].map(({ id }) => [id, { id: 'renamed', name: 'New name' }]));
    const legacyQueries = queries.filter(entry => entry.query.includes('order by'));
    expect(legacyQueries).toHaveLength(2);
    for (const query of legacyQueries) {
      expect(query.params).toEqual(expect.arrayContaining(['Old name', '/qa', '/elsewhere']));
      expect(query.params.filter(param => param === 'Old name')).toHaveLength(2);
    }
  } finally {
    harness.close();
  }
});

it('skips the legacy alias join for archived pages when no schedule keeps the legacy session fallback', async () => {
  const queries: { query: string; params: unknown[] }[] = [];
  const harness = createStorageHarness(queries);
  try {
    await harness.storage.insert(baseSchedule({ id: 'renamed', name: 'New name', workingDir: '/qa' }));
    harness.sqlite.prepare(
      "INSERT INTO sessions (id,title,source,status,workspace_kind,working_dir,created_at,updated_at) VALUES ('prior','[Schedule] Old name','scheduler','archived','project','/qa',1,2)",
    ).run();
    await harness.storage.insertRun({ id: 'run-prior', scheduleId: 'renamed', sessionId: 'prior', status: 'success', firedAt: 1 });
    queries.length = 0;
    const rows = Array.from({ length: 39 }, (_, i) => ({
      id: `unbound-${i}`, workspaceKind: 'project' as const, workingDir: '/qa', source: 'scheduler' as const, title: '[Schedule] Old name',
    }));

    expect(await DrizzleScheduleStorage.archivedPageBindings(harness.db, rows)).toEqual(new Map());
    expect(queries.filter(entry => entry.query.includes('order by'))).toEqual([]);
    expect(queries.filter(entry => /legacy_session_fallback/.test(entry.query))).toHaveLength(1);
  } finally {
    harness.close();
  }
});

it('slims listSidebarIndexRuns({ compact: true }) while preserving active badges, failure notices, and archive-driven cache invalidation', async () => {
  const harness = createStorageHarness();
  try {
    const activeSchedule = baseSchedule({
      id: 'sch-compact-active',
      name: 'PR Watch',
      status: 'active',
      nextFireAt: 9_999_000,
      workingDir: '/Users/dev/workspace/really/long/monorepo/path',
      projectConfigId: 'cfg-compact',
    });
    const botSchedule = baseSchedule({ id: 'sch-compact-bot', name: 'Routine', source: 'bot' });
    await harness.storage.insert(activeSchedule);
    await harness.storage.insert(botSchedule);

    const insertSession = harness.sqlite.prepare(
      `INSERT INTO sessions (id, title, source, status, workspace_kind, working_dir, created_at, updated_at)
       VALUES (?, ?, 'scheduler', ?, 'project', '/Users/dev/workspace/really/long/monorepo/path', ?, ?)`,
    );
    harness.sqlite.transaction(() => {
      insertSession.run('sess-active-running', 'Active running', 'active', 100, 100);
      insertSession.run('sess-active-unread', 'Active unread', 'active', 101, 101);
      insertSession.run('sess-active-failed', 'Active failed', 'active', 102, 102);
      insertSession.run('sess-active-recovered', 'Active recovered', 'active', 103, 103);
      insertSession.run('sess-bot', 'Active bot', 'active', 104, 104);
      for (let i = 0; i < 120; i += 1) {
        insertSession.run(`sess-archived-${String(i).padStart(3, '0')}`, `Archived ${i}`, 'archived', 1000 + i, 2000 + i);
      }
      for (let i = 0; i < 5; i += 1) {
        insertSession.run(`sess-deleted-${i}`, `Deleted ${i}`, 'deleted', 500 + i, 500 + i);
      }
    })();

    const longError = 'X'.repeat(COMPACT_SIDEBAR_INDEX_ERROR_MSG_MAX_CHARS + 1500);
    await harness.storage.insertRun({
      id: 'run-active-running',
      scheduleId: activeSchedule.id,
      sessionId: 'sess-active-running',
      status: 'running',
      firedAt: 9_000,
    });
    await harness.storage.insertRun({
      id: 'run-active-unread-1',
      scheduleId: activeSchedule.id,
      sessionId: 'sess-active-unread',
      status: 'success',
      firedAt: 8_000,
      finishedAt: 8_010,
    });
    await harness.storage.insertRun({
      id: 'run-active-unread-2',
      scheduleId: activeSchedule.id,
      sessionId: 'sess-active-unread',
      status: 'success',
      firedAt: 8_100,
      finishedAt: 8_110,
      readAt: 8_120,
    });
    await harness.storage.insertRun({
      id: 'run-active-failed',
      scheduleId: activeSchedule.id,
      sessionId: 'sess-active-failed',
      status: 'failed',
      firedAt: 8_600,
      finishedAt: 8_610,
      errorMsg: longError,
      preRunHookResult: {
        status: 'failed',
        decision: 'block',
        exitCode: 1,
        durationMs: 12,
        stdout: '',
        stderr: 'dns lookup failed',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
        prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', device: 'Mac', failures: 3, retryAt: 9_500_000 },
        missingPlugin: { ghostId: 'cindy-github', name: 'GitHub' },
      },
    });
    await harness.storage.insertRun({
      id: 'run-active-recovered-fail',
      scheduleId: activeSchedule.id,
      sessionId: 'sess-active-recovered',
      status: 'failed',
      firedAt: 7_000,
      finishedAt: 7_010,
      errorMsg: longError,
    });
    await harness.storage.insertRun({
      id: 'run-active-recovered-ok',
      scheduleId: activeSchedule.id,
      sessionId: 'sess-active-recovered',
      status: 'success',
      firedAt: 8_300,
      finishedAt: 8_310,
      readAt: 8_320,
    });
    await harness.storage.insertRun({
      id: 'run-unbound-aborted',
      scheduleId: activeSchedule.id,
      status: 'aborted',
      firedAt: 8_400,
      finishedAt: 8_405,
    });
    await harness.storage.insertRun({
      id: 'run-bot',
      scheduleId: botSchedule.id,
      sessionId: 'sess-bot',
      status: 'success',
      firedAt: 8_500,
      finishedAt: 8_505,
    });

    const insertRunStmt = harness.sqlite.prepare(
      `INSERT INTO schedule_runs (id, schedule_id, session_id, fired_at, finished_at, status, read_at, error_msg)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    harness.sqlite.transaction(() => {
      for (let i = 0; i < 120; i += 1) {
        const sid = `sess-archived-${String(i).padStart(3, '0')}`;
        insertRunStmt.run(`run-arch-unread-${i}`, activeSchedule.id, sid, 1000 + i, 1001 + i, 'failed', null, longError);
        insertRunStmt.run(`run-arch-latest-${i}`, activeSchedule.id, sid, 2000 + i, 2001 + i, 'success', 2002 + i, null);
      }
      for (let i = 0; i < 5; i += 1) {
        insertRunStmt.run(`run-del-${i}`, activeSchedule.id, `sess-deleted-${i}`, 3000 + i, 3001 + i, 'failed', null, longError);
      }
    })();

    const fullRuns = await harness.storage.listSidebarIndexRuns();
    const compactRuns = await harness.storage.listSidebarIndexRuns({ compact: true });
    expect(await harness.storage.listSidebarIndexRuns()).toBe(fullRuns);
    expect(await harness.storage.listSidebarIndexRuns({ compact: true })).toBe(compactRuns);

    const fullBytes = Buffer.byteLength(JSON.stringify(fullRuns));
    const compactBytes = Buffer.byteLength(JSON.stringify(compactRuns));
    expect(compactBytes).toBeLessThan(fullBytes * 0.25);

    const byRunId = new Map(compactRuns.map((run) => [run.runId, run]));
    expect(byRunId.has('run-active-running')).toBe(true);
    expect(byRunId.has('run-active-unread-1')).toBe(true);
    expect(byRunId.has('run-active-unread-2')).toBe(true);
    expect(byRunId.has('run-active-recovered-ok')).toBe(true);
    expect(byRunId.has('run-active-recovered-fail')).toBe(false);
    expect(byRunId.has('run-unbound-aborted')).toBe(false);
    expect(byRunId.has('run-bot')).toBe(false);
    expect(compactRuns.some((run) => run.sessionId?.startsWith('sess-deleted-'))).toBe(false);

    const failedRow = byRunId.get('run-active-failed')!;
    expect(failedRow).toMatchObject({
      runId: 'run-active-failed',
      scheduleId: activeSchedule.id,
      scheduleName: 'PR Watch',
      scheduleStatus: 'active',
      nextFireAt: 9_999_000,
      sessionId: 'sess-active-failed',
      status: 'failed',
      failureKind: 'precheck',
      preRunBlocked: true,
      errorMsg: 'X'.repeat(COMPACT_SIDEBAR_INDEX_ERROR_MSG_MAX_CHARS),
      prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', device: 'Mac', failures: 3, retryAt: 9_500_000 },
      missingPlugin: { ghostId: 'cindy-github', name: 'GitHub' },
    });
    expect(failedRow).not.toHaveProperty('workingDir');
    expect(failedRow).not.toHaveProperty('projectConfigId');
    expect(failedRow).not.toHaveProperty('scheduleSource');
    expect(failedRow).not.toHaveProperty('costAttribution');
    expect(failedRow).not.toHaveProperty('canSwitchPluginEngine');
    expect(failedRow).not.toHaveProperty('failureRecovered');

    const archivedRows = compactRuns.filter((run) => run.sessionId?.startsWith('sess-archived-'));
    expect(archivedRows).toHaveLength(COMPACT_SIDEBAR_INDEX_RECENT_ARCHIVED_LIMIT);
    expect(archivedRows.every((run) => run.runId.startsWith('run-arch-latest-'))).toBe(true);
    expect(archivedRows.some((run) => run.sessionId === 'sess-archived-119')).toBe(true);
    expect(archivedRows.some((run) => run.sessionId === 'sess-archived-000')).toBe(false);

    harness.sqlite.prepare("UPDATE sessions SET status = 'archived', updated_at = 99999 WHERE id = 'sess-active-failed'").run();
    const afterArchive = await harness.storage.listSidebarIndexRuns({ compact: true });
    expect(afterArchive).not.toBe(compactRuns);
    expect(afterArchive.find((run) => run.runId === 'run-active-failed')).not.toHaveProperty('errorMsg');

    harness.sqlite.prepare("UPDATE sessions SET status = 'active', updated_at = 100000 WHERE id = 'sess-active-failed'").run();
    const afterRestore = await harness.storage.listSidebarIndexRuns({ compact: true });
    expect(afterRestore.find((run) => run.runId === 'run-active-failed')?.errorMsg)
      .toBe('X'.repeat(COMPACT_SIDEBAR_INDEX_ERROR_MSG_MAX_CHARS));
  } finally {
    harness.close();
  }
});

it('keeps a one-time run that an older version moved to next year waiting in its task until it is answered', async () => {
  const h = createStorageHarness();
  const cst = (iso: string) => Date.parse(`${iso}+08:00`);
  const planned = cst('2026-12-29T15:05:00');
  let now = cst('2027-01-02T12:00:00');
  const fire = vi.fn(async () => ({ sessionId: 'task-run' }));
  const scheduler = new Scheduler({
    storage: h.storage, clock: { now: () => now }, suspendGapMs: 0, generateId: () => 'catch-up', runner: { fire },
  });
  const operations = createScheduleOperations({
    withScheduler: (run) => run({ scheduler, storage: h.storage }),
    isRemoteInvoke: () => false,
    hookPathDeps: {
      resolveSessionWorkDir: async () => undefined,
      stabilizeCommand: async ({ command }) => command,
    },
    broadcast: vi.fn(),
    warn: vi.fn(),
  });
  const failureIn = async (task: string) => {
    return projectScheduleSidebarIndex(await h.storage.listSidebarIndexRuns()).get(task);
  };
  try {
    for (const name of ['run', 'move', 'again', 'drop', 'future']) {
      h.sqlite.prepare('INSERT INTO sessions (id, title) VALUES (?, ?)').run(`task-${name}`, name);
      await h.storage.insert(baseSchedule({
        id: name, name, recurring: false, targetSessionId: `task-${name}`,
        cronExpr: name === 'future' ? '0 10 9 1 *' : '5 15 29 12 *',
        createdAt: cst('2026-12-28T15:05:10'), updatedAt: cst('2026-12-28T15:05:10'),
        nextFireAt: name === 'future' ? cst('2027-01-09T10:00:00') : cst('2027-12-29T15:05:00'),
      }));
    }
    await scheduler.start();
    await scheduler.tick();
    expect(fire).not.toHaveBeenCalled();
    expect(await h.storage.get('future')).toMatchObject({ status: 'active', nextFireAt: cst('2027-01-09T10:00:00') });
    expect(await failureIn('task-future')).toBeUndefined();
    for (const name of ['run', 'move', 'again', 'drop']) {
      expect(await h.storage.get(name)).toMatchObject({ status: 'expired', nextFireAt: undefined });
      const info = await failureIn(`task-${name}`);
      expect(info).toMatchObject({
        hasUnreadFailedRun: true,
        latestFailedRun: { scheduleId: name, scheduleName: name, firedAt: planned },
      });
      expect(isMissedOnceRunId(info!.latestFailedRun!.runId)).toBe(true);
    }

    now += 60_000;
    await operations['maker:schedule:run-now']('run');
    expect(fire).toHaveBeenCalledOnce();
    await operations['maker:schedule:update']('move', { ...buildOnceScheduleTiming(new Date(2027, 0, 4, 9, 30)) });
    expect(await h.storage.get('move')).toMatchObject({
      status: 'active', nextFireAt: new Date(2027, 0, 4, 9, 30).getTime(),
    });
    await operations['maker:schedule:update']('again', buildOnceScheduleTiming(new Date(2027, 11, 29, 15, 5), 'Asia/Shanghai'));
    expect(await h.storage.get('again')).toMatchObject({ status: 'active', nextFireAt: cst('2027-12-29T15:05:00') });
    const [dropped] = await h.storage.listRuns('drop');
    await operations['maker:schedule:delete-run'](dropped!.id);
    expect(await h.storage.get('drop')).toMatchObject({ status: 'expired', nextFireAt: undefined });
    for (const name of ['run', 'move', 'again', 'drop']) {
      expect((await failureIn(`task-${name}`))?.latestFailedRun).toBeUndefined();
    }

    await scheduler.stop();
    await scheduler.start();
    expect(await h.storage.get('again')).toMatchObject({ status: 'active', nextFireAt: cst('2027-12-29T15:05:00') });
    expect(await h.storage.listRuns('drop')).toEqual([]);
    expect((await h.storage.listRuns('run')).map((run) => run.status).sort()).toEqual(['skipped', 'success']);
  } finally {
    await scheduler.stop();
    h.close();
  }
});
