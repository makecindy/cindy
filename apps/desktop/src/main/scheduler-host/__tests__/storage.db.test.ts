import { createDrizzleProxy } from '../../localDb/client/drizzleProxy';
import type { DbTransport, WorkerMessage } from '../../localDb/client/DbTransport';
/**
 * scheduler storage DB-tier smoke。
 *
 * 这里覆盖 DrizzleScheduleStorage 的 public CRUD 路径，需要 better-sqlite3，
 * 因此由 test-workspaces 的 db tier 运行，不放进 fast unit tier。
 */

import { Scheduler, RUN_HEARTBEAT_INTERVAL_MS, type Schedule, type ScheduleRun } from '@cindy/maker-scheduler';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import * as schema from '../../localDb/schema';
import { buildDbWorkerBundle, createMigratedSmokeDb } from '../../localDb/__tests__/dbWorkerTestUtils';
import { WorkerThreadTransport } from '../../localDb/client/WorkerThreadTransport';
import { createDbClient } from '../../localDb/client/DbClient';
import type { DbClient } from '../../localDb/client/DbClient';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import { applyAgentSwitchToSessionRowWithPorts } from '../../localDb/agentSwitchRows';
import { recordScheduleRunCostDirect, applyScheduleRunCostMetaChange } from '../runCostLedger';
import { DrizzleScheduleStorage as CoreDrizzleScheduleStorage, type ScheduleSidebarIndexRun } from '../storage';
import { DrizzleScheduleStorage, type SchedulerDrizzleDb } from '../storage.desktop';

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

// 这段 SQL 是 ../../localDb/schema.ts 中 scheduler 相关表的最小投影；
// 修改 schedules / schedule_runs 或这些方法会读取的 sessions 列时，需要同步这里。
// 按语句拆成数组:直连 harness 一次 exec,drizzleProxy 回归用例经 client.exec
// 逐条下发(worker 'exec' op 单语句)。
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
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      schedule_revision INTEGER NOT NULL DEFAULT 0,
      claimed_revision INTEGER,
      claimed_at INTEGER,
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
      heartbeat_at INTEGER,
      claimed_revision INTEGER
    )
  `,
  'CREATE INDEX idx_schedule_runs_schedule ON schedule_runs(schedule_id, fired_at)',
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

function createStorageHarness(queries?: { query: string; params: unknown[] }[], dbPath = ':memory:') {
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
    storage: new DrizzleScheduleStorage(() => db),
  };
}

// #12161, DB tier. A stalled automatic run must regain its interval without
// restart. Caller timeouts and promises in the engine tests cannot tell us how
// many envelopes the worker still owns, or whether an UPDATE really ran.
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
    // SQLite checks the proposed slot against its own wall clock.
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
      await storage.listActive(); // Let the heartbeat write return before advancing the RPC clock.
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
    // Healthy reads and more ticks cannot post a sixth envelope to this path.
    for (let probe = 0; probe < 2; probe++) {
      await scheduler.tick();
      expect(entered).toHaveLength(5);
      expect(posted.size - workerReplies.size).toBe(5);
    }
    expect(sqlStarts).toEqual([]);
    await transport.send('releaseReplans', { count: 1 });
    // Now stall the entire port. Its one free slot admits a replan read, which
    // times out before the worker can receive it. Further ticks must stay bounded.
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
    await storage.listActive(); // FIFO barrier after the blocked read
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

// #12160, DB tier. A retired replan and a second active scheduler race on
// the same cron slot. Each scheduler has its own connection and receipt book.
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

// DB-tier regression for app-exit recovery: claim the original run exactly once,
// and respect user takeover/stop and the current task owner. The old storage had no
// recovery claim; a successful continuation could never repair its failed run.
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

// DB tier: one scheduler turn has two native subscription quotes, including the path without an assistant row.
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
        // Display totals must not be counted a second time by scheduler billing.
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
  // Automation speed-menu regression: the UI fixture checks visibility and
  // submitted values, but its JSON save boundary cannot prove SQLite retains
  // Ultrafast rather than coercing it to a boolean. DB tier, real public CRUD.
  // Windows standalone: 11.47s total, 412ms tests; the existing storage/schema
  // imports account for 10.76s collection (loaded once, no per-case reset).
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

  // discussion_r4419060204: public UPDATE must reject an old completion after
  // another writer changes its nullable/non-null trigger watermark. DB tier.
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
      // discussion_r4419409168: a late older completion (including CAS fallback)
      // must not regress the latest completion, even through an ordinary update.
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
      // DB tier: a PR checkout retains the creator project across insert/get/update.
      inheritedProjectDir: '/projects/app',
      workingDir: '/checkouts/pr',
      nextFireAt: 1_700_000_120_000,
      // providerId 钉到非原生来源,断言往返保真(insert → get 都带回 'anthropic')。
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
      // 独立重查仍保留失败记录，已读并未删除历史。
      expect(await harness.storage.listSidebarIndexRuns()).toEqual(afterRead);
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

  // #10011, DB tier: the existing cap test only checks returned rows. One extra
  // eligible row must not have its hook parsed by listSidebarIndexRuns. Delegate
  // the instrumented function to native SQLite so JSON semantics stay unchanged.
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
          // Newer private history must not consume the public 200-row budget.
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
      // Equal fired_at values at the cutoff are resolved by id, not insertion or
      // schedule order. The returned unread rows remain oldest first.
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

  // The in-task banner reads this projection; without missingPlugin it can only say
  // "checks blocked" when a plugin uninstall removed the check script.
  // Unit: the desktop sidebar reads a bounded SQL projection, not the full hook record.
  it.each([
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
              // The sessionless terminal fixture appears only in the unread rows.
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

      // 1) 8 concurrent callers share a single read pass and keep peak DB RPC concurrency at 1.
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

      // 2) Start cold so the old flight captures unread rows rather than reusing the cache.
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
        postWriteRuns = await storage.listSidebarIndexRuns();
        expect(postWriteRuns.some((r) => r.runId === 'run-sf-2')).toBe(true);
      } finally {
        releaseOldRows.resolve();
        await preWriteRead;
      }

      expect((await preWriteRead).map((r) => r.runId)).toEqual(['run-sf-1']);
      // Stale pre-write flight must not overwrite the fresher post-write cache entry.
      // Compare identity: a revision check would otherwise silently rebuild an overwritten cache.
      const afterSettled = await storage.listSidebarIndexRuns();
      expect(afterSettled).toBe(postWriteRuns);

      // 3) A failed in-flight read does not stick; the next caller recovers cleanly.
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
    } finally {
      harness.close();
    }
  });

  // #12397, DB tier. A second writer repoints one persistent rule without changing the
  // count, status, or due time. Both affected picker entries must refresh.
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
      // Only an unbound agent interrupted before hook completion recovers from a healthy check.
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

  // #8886 / db: a stale expiry scan must not undo another instance's extension.
  it('matches expireAt before applying a guarded status update', async () => {
    const harness = createStorageHarness();
    try {
      const original = await harness.storage.insert(baseSchedule({ expireAt: 1_800_000_000_000 }));
      await harness.storage.update(original.id, { expireAt: original.expireAt! + 60_000 });
      expect(await harness.storage.update(original.id, { status: 'expired', nextFireAt: undefined }, original)).toBeNull();
      expect((await harness.storage.get(original.id))?.status).toBe('active');
    } finally { harness.close(); }
  });

  // DB, PR #14017: PR edits can preserve timing and happen in the same clock tick.
  // The expiry CAS test above covers edited deadlines, not an edited PR binding.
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

      // 期望值对不上(模拟另一进程已改期/已认领)→ 输,行原样
      expect(await harness.storage.claimDueFire('sch-claim', due + 1)).toBeNull();
      expect((await harness.storage.get('sch-claim'))?.nextFireAt).toBe(due);

      // An execution edit retains the slot but invalidates the Host's prior capability check.
      const beforeEdit = await harness.storage.get('sch-claim');
      await harness.storage.update('sch-claim', {
        preRunHook: { command: 'exit 1' }, updatedAt: beforeEdit!.updatedAt + 1,
      });
      expect(await harness.storage.claimDueFire('sch-claim', due, beforeEdit!.updatedAt)).toBeNull();
      expect((await harness.storage.get('sch-claim'))?.nextFireAt).toBe(due);

      // 期望值精确匹配 → 赢,next_fire_at 被置空
      const claimed = await harness.storage.claimDueFire('sch-claim', due);
      expect(claimed?.id).toBe('sch-claim');
      expect(claimed?.nextFireAt).toBeUndefined();

      // 同一到点第二次认领(模拟双开另一进程紧随其后)→ 输
      expect(await harness.storage.claimDueFire('sch-claim', due)).toBeNull();
    } finally {
      harness.close();
    }
  });

  it('claimDueFire: 经 DbClient drizzleProxy(worker RPC)也能拿到 changes 完成 CAS', async () => {
    // 回归测试 — 防退化:主进程生产链路的 db 是 drizzleProxy,不是直连
    // better-sqlite3 drizzle。代理对隐式 await 的写操作丢弃 { changes },
    // claimDueFire 曾因此每次认领都 throw"driver did not report changes count",
    // 任务到点后无限重试、永不触发(2026-07-04 dev 实测)。此用例保证认领
    // 走真代理链路时胜负语义完整。
    const client = await createDbClient({ useInlineWorker: true });
    const due = 1_700_000_060_000;
    try {
      for (const statement of SCHEDULER_DDL) await client.exec(statement);
      const storage = new DrizzleScheduleStorage(() => client.drizzle as SchedulerDrizzleDb);
      await storage.insert(baseSchedule({ id: 'sch-proxy', nextFireAt: due }));

      // 期望值不匹配 → 判负返回 null(而不是 throw)
      expect(await storage.claimDueFire('sch-proxy', due + 1)).toBeNull();

      // 精确匹配 → 判胜,next_fire_at 置空
      const claimed = await storage.claimDueFire('sch-proxy', due);
      expect(claimed?.id).toBe('sch-proxy');
      expect(claimed?.nextFireAt).toBeUndefined();
      // Guarded INSERT ... SELECT ... RETURNING also works over real worker RPC.
      const inserted = await storage.insertRun({
        id: 'run-proxy-ok',
        scheduleId: 'sch-proxy',
        firedAt: due + 100,
        status: 'running',
        costAttribution: 'unavailable',
        heartbeatAt: due + 100,
        claimedRevision: claimed!.claimedRevision,
      });
      expect(inserted.claimedRevision).toBe(claimed!.claimedRevision);
      await expect(storage.insertRun({
        id: 'run-proxy-stale',
        scheduleId: 'sch-proxy',
        firedAt: due + 200,
        status: 'running',
        costAttribution: 'unavailable',
        heartbeatAt: due + 200,
        claimedRevision: claimed!.claimedRevision! + 99,
      })).rejects.toThrow(/Automatic claim lost/);
      expect((await storage.findRunByClaimRevision('sch-proxy', claimed!.claimedRevision!))?.id).toBe('run-proxy-ok');
      expect(await storage.confirmClaimDispatch('sch-proxy', 'run-proxy-ok', claimed!.claimedRevision!, due + 500)).toBe(true);
      expect(await storage.confirmClaimDispatch('sch-proxy', 'run-proxy-ok', claimed!.claimedRevision! + 1, due + 600)).toBe(false);

      // 二次认领 → 判负
      expect(await storage.claimDueFire('sch-proxy', due)).toBeNull();
      // Recovery completion uses the same UPDATE RETURNING through real RPC.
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
      // 另一活实例正在跑:心跳新鲜 → 不许动
      await harness.storage.insertRun({
        id: 'run-alive',
        scheduleId: 'sch-a',
        firedAt: now - 300_000,
        status: 'running',
        heartbeatAt: now - 5_000,
      });
      // 真僵尸:心跳过期 → 回收
      await harness.storage.insertRun({
        id: 'run-dead',
        scheduleId: 'sch-a',
        firedAt: now - 300_000,
        status: 'running',
        heartbeatAt: now - 120_000,
      });
      // 老版本行(无心跳):按 fired_at 兜底 → 回收
      await harness.storage.insertRun({
        id: 'run-legacy',
        scheduleId: 'sch-b',
        firedAt: now - 120_000,
        status: 'running',
      });
      // 本进程 in-flight(心跳虽然过期也在排除名单里)→ 不许动
      await harness.storage.insertRun({
        id: 'run-mine',
        scheduleId: 'sch-b',
        firedAt: now - 300_000,
        status: 'running',
        heartbeatAt: now - 120_000,
      });
      // 终态行无论心跳如何都不受影响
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

      // 再扫一遍(同样的排除名单):已回收的行不重复计入 → 空结果(调用方据此不广播)
      expect(await harness.storage.markRunningAsInterrupted(stale, ['run-mine'])).toEqual([]);

      // legacyStaleBefore(运行期清扫模式):NULL 心跳行(老版本实例写入)按
      // fired_at 走独立宽窗口 —— 窗口内跳过(可能是跨版本活实例正在跑),
      // 窗口外照收(否则老版本崩溃残留永久卡死 busy probe)。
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
      // sch-x:一条最老的活 run + 大量更新的终态行(挤出任何展示窗口都不影响)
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
    } finally {
      harness.close();
    }
  });

  // discussion_r4420812422 / db: startup checks the real SQLite statuses, not
  // a bounded history page. Newer finished runs cannot hide an unfinished Once.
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

  // discussion_r4420988894 / db: a pre-accept crash must not consume Once
  // forever. Use the same persisted run/message and stale sweep as production;
  // a later manual input blocks Continue but must not replay an accepted prompt.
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
        // Fresh running owners remain protected even before their input commit.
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
      // 空名单是 no-op(引擎 inflight 清空后的防御调用)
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
      // 模拟 0079 migration：升级时已经存在的任务保留 legacy fallback 资格。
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

      // 分别模拟删除弹窗的三种会话处置：保留、归档、删除。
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

// #12397, DB tier. The sidebar and switch handler share the completed-run
// predicate. A run resumed or a different automation bound to the same task
// must no longer let that task pick a plugin engine.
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

// 2026-11-27 (docs/plans/acp-plugin-bridge.md), DB tier. Persistent and
// teammate-routine bindings are now fully supported on plugin-engine tasks in
// either commit order (bind-first or switch-first, via insert or update).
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

// 2026-11-27 (docs/plans/acp-plugin-bridge.md), DB tier. Bound automations on
// scheduler-created plugin-engine tasks (non-persistent follow-ups, persistent
// session upgrades, and bot routines) all persist cleanly via insert and update.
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

    // PR auto-follow (persistentSession=false, source='user') binds via insert and update.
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

    // Non-persistent bound follow-ups do not revoke plugin switch eligibility or block restoring ACP.
    await expect(storage.canSwitchCompletedAutomationSession('sched-acp-task')).resolves.toBe(true);
    expect((await storage.listSidebarIndexRuns()).findLast(run => run.sessionId === 'sched-acp-task')?.canSwitchPluginEngine).toBe(true);
    await applyAgentSwitchToSessionRowWithPorts(
      'sched-acp-task', { agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai' }, owner,
    );
    await applyAgentSwitchToSessionRowWithPorts(
      'sched-acp-task', { agentKind: 'acp', model: 'gemini-4-neon', providerId: 'acp-plugin:agy:agy' }, owner,
    );

    // Upgrading an existing binding on an ACP task to persistentSession=true and binding a bot routine succeed.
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
    }
    harness.db.run(sql`UPDATE schedules SET source = NULL WHERE id = 'legacy'`);
    for (let i = 0; i < 128; i++) {
      await harness.storage.insertRun({ id: `routine-unread-${i}`, scheduleId: 'routine-owned', sessionId: 'routine-owned', firedAt: i + 4, status: 'success' });
    }
    queries.length = 0;
    const runs = await harness.storage.listSidebarIndexRuns();
    expect(new Set(runs.map((run) => run.scheduleId))).toEqual(new Set(['public', 'legacy']));

    // Execute the captured SQL directly: a final JS filter alone cannot pass this assertion.
    const indexQueries = queries.filter(({ query }) =>
      query.startsWith('select "schedule_runs"."id", "schedules"."id",'),
    );
    expect(indexQueries).toHaveLength(5);
    for (const { query, params } of indexQueries) {
      const rows = harness.sqlite.prepare(query).all(...params) as { source: string | null }[];
      expect(rows.every((row) => row.source !== 'bot')).toBe(true);
    }
    expect(await harness.storage.listRuns('routine-owned', 131)).toHaveLength(131);
  } finally {
    harness.close();
  }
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


// #11309, database: recovery must distinguish a completed PR execution from a later timed lookup.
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

// Read the durable receipt using the same SQLite run insert/update path as the scheduler.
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
    // More than a UI page of skipped/backoff checks must not reset the error fingerprint.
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
    // Historical malformed IDs must not match a valid cancellation either.
    for (const [index, id] of ['0', '-1', '1.5', '9007199254740992', '1) private', '01', ''].entries()) {
      await h.storage.insertRun({ ...first, id: `malformed-${index}`, errorMsg: error('user_stop', id) });
    }
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next,
      errorMsg: error('user_stop', '2') })).toBe(false);
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...next,
      errorMsg: error('wake_contract_unfulfilled', '9007199254740991') })).toBe(true);
    // An ordinary error containing an ID remains an exact match only.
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

// 心跳持续权限失配：引擎把失败与放行的 gate 结果写进同一条 run，runner 的失败通知
// 也必须带同一份 gate 结果，否则 stderr 不同会让每一轮都重新通知。
it('deduplicates a persistent permission mismatch until the heartbeat succeeds', async () => {
  const h = createStorageHarness();
  try {
    await h.storage.insert(baseSchedule());
    const gate = {
      status: 'passed', decision: 'run', exitCode: 0, timedOut: false, aborted: false, checkSucceeded: true,
      durationMs: 1, stdout: 'CINDY_PRECHECK_OK', stderr: 'gate warning on stderr', stdoutTruncated: false, stderrTruncated: false,
    } as unknown as NonNullable<ScheduleRun['preRunHookResult']>;
    const errorMsg = '[SCHEDULED_TASK_PERMISSION_MISMATCH] The bound task task-1 is saved as auto, Plan off but its running session uses bypassPermissions, Plan off; the heartbeat was not dispatched. It runs again once the task runs with its saved setting.';
    // 第一次告警：此前没有同样的失败，通知照发。
    const first: ScheduleRun = { id: 'mismatch-1', scheduleId: 'sch-1', firedAt: 10, status: 'failed', errorMsg, preRunHookResult: gate };
    expect(await h.storage.hasUnrecoveredMatchingFailure(first)).toBe(false);
    await h.storage.insertRun(first);
    // 下一轮同样失配：runner 通知时的 run 尚未落库，按同文案同 gate 结果命中去重。
    const second: ScheduleRun = { ...first, id: 'mismatch-2', firedAt: 20 };
    expect(await h.storage.hasUnrecoveredMatchingFailure(second)).toBe(true);
    // 不带 gate 结果的通知对不上 stderr，去重失效（这就是 runner 要带上它的原因）。
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...second, preRunHookResult: undefined })).toBe(false);
    await h.storage.insertRun(second);
    // gate 跳过（无变化）不算恢复：执行类失败只认 success。
    await h.storage.insertRun({ id: 'idle-skip', scheduleId: 'sch-1', firedAt: 25, status: 'skipped', preRunHookResult: { ...gate, status: 'skipped', decision: 'skip', exitCode: 2 } as never });
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...first, id: 'mismatch-3', firedAt: 30 })).toBe(true);
    // 真实恢复：一次成功执行之后，再出现同样的失配重新通知。
    await h.storage.insertRun({ id: 'recovered', scheduleId: 'sch-1', firedAt: 40, status: 'success' });
    expect(await h.storage.hasUnrecoveredMatchingFailure({ ...first, id: 'mismatch-4', firedAt: 50 })).toBe(false);
  } finally { h.close(); }
});

it('tracks transient precheck outage duration in SQLite, skips session bump for quiet failures, and keeps banner visible', async () => {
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

    // 1) Quiet transient failure: born-read, does NOT bump sessions.updatedAt or broadcast,
    //    leaves unread count at 0, yet keeps latestFailedRun visible in listSidebarIndexRuns.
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

    // 2) Outage state reports rl-1 as firstUnrecoveredFiredAt and null lastEscalatedFiredAt;
    //    hasUnrecoveredMatchingFailure ignores transientQuiet rows so the 24h fallback still notifies.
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

    // 3) Backoff skip without checkSucceeded keeps the outage open.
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

    // 4) Escalated failure (no transientQuiet, unread) bumps sessions.updatedAt, records lastEscalatedFiredAt,
    //    and deduplicates subsequent matching notifications.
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
    // 4b) After another full 24h (T = 48h) with the same errorMsg/stderr, the next fallback
    //     escalation is NOT suppressed by Day 1's escalated row (Greptile P1).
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
    // Non-transient failures (e.g. auth) keep full unrecovered dedup even beyond 24h.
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

    // 5) Healthy CINDY_PRECHECK_OK clears the outage state cleanly.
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

    // 6) Non-PR transient stderr tokens (truncated JSON / EAI_AGAIN) track outages in SQL
    //    identically to JS without SQLite LIKE wildcard false positives on `_`.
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
  } finally { h.close(); }
});

// 2026-12-02 review (#11999 16:48Z #6155207887), DB tier (two real Schedulers sharing real SQLite
// DrizzleScheduleStorage):
// (1) Same-cronExpr reschedule + new claim (B) vs stale skipped claim (A): A must NOT expire B's
//     in-flight claim; B's 30s defer retry must still run v2 once.
// (2) Same-cronExpr reschedule + new claim (B) vs stale deferred claim (A): A must NOT write a
//     retry slot that causes B's v2 prompt to execute a second time.
// (3) Mid-run edits that keep nextFireAt empty (extend expireAt before defer, recurring false->true,
//     recurring true->false) preserve the active claim's scheduleRevision on SQLite and complete cleanly.
it('preserves claim ownership on SQLite across same-cron reschedule/reclaim and mid-run claim-preserving edits', async () => {
  const h = createStorageHarness();
  try {
    const baseOneShot = {
      name: 'one-shot-job',
      kind: 'cron' as const,
      cronExpr: '* * * * *',
      timezone: 'UTC',
      recurring: false,
      agentKind: 'claude-code' as const,
      useWorktree: false,
      notify: { desktop: false, feishu: false },
    };

    // --- Scenario 1: A claims -> pauses before skipped; B saves SAME cronExpr + v2 -> B claims -> pauses before deferred;
    //     A resumes skipped -> must NOT expire B; B resumes deferred -> retries at +30s and runs v2 once. ---
    {
      let now = Date.UTC(2026, 5, 1, 9, 0, 0);
      let releaseA!: () => void;
      const aWaiting = new Promise<void>((r) => { releaseA = r; });
      let notifyAEntered!: () => void;
      const aEntered = new Promise<void>((r) => { notifyAEntered = r; });

      let releaseB!: () => void;
      const bWaiting = new Promise<void>((r) => { releaseB = r; });
      let notifyBEntered!: () => void;
      const bEntered = new Promise<void>((r) => { notifyBEntered = r; });
      let bCalls = 0;
      const bPrompts: string[] = [];

      const schedulerA = new Scheduler({
        storage: h.storage,
        clock: { now: () => now },
        runner: {
          fire: async () => {
            notifyAEntered();
            await aWaiting;
            return { sessionId: '', skipped: true };
          },
        },
      });
      const schedulerB = new Scheduler({
        storage: h.storage,
        clock: { now: () => now },
        runner: {
          fire: async (schedule) => {
            bCalls += 1;
            if (bCalls === 1) {
              notifyBEntered();
              await bWaiting;
              return { sessionId: '', deferred: true, deferRetryMs: 30_000, deferReason: 'guard-unreadable' };
            }
            bPrompts.push(schedule.prompt);
            return { sessionId: 'sess-b-v2' };
          },
        },
      });
      try {
        await schedulerA.start();
        await schedulerB.start();
        const sch = await schedulerA.create({ ...baseOneShot, prompt: 'v1' });
        now = sch.nextFireAt! + 1_000;
        const tickA = schedulerA.tick();
        await aEntered;

        // B updates with the EXACT SAME cronExpr + new prompt v2 -> new nextFireAt.
        const updatedByB = await schedulerB.update(sch.id, { cronExpr: '* * * * *', prompt: 'v2' });
        expect(updatedByB.nextFireAt).toBeGreaterThan(now);

        // Advance to B's new due time: B claims (clearing nextFireAt again) and waits before returning deferred.
        now = updatedByB.nextFireAt! + 1_000;
        const tickB1 = schedulerB.tick();
        await bEntered;

        // Release A (returns skipped): must NOT mark B's active claimed row as expired!
        releaseA();
        await tickA;
        expect((await h.storage.get(sch.id))?.status).toBe('active');
        expect((await h.storage.get(sch.id))?.prompt).toBe('v2');

        // Now release B (returns deferred 30s): B must write nextFireAt = now + 30s and retry once.
        releaseB();
        await tickB1;
        const deferredB = await h.storage.get(sch.id);
        expect(deferredB?.status).toBe('active');
        expect(deferredB?.nextFireAt).toBe(now + 30_000);

        now += 31_000;
        await schedulerB.tick();
        expect(bPrompts).toEqual(['v2']);
        expect((await h.storage.get(sch.id))?.status).toBe('expired');
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // --- Scenario 2 (reverse): A claims -> waits before deferred; B saves SAME cronExpr + v2 -> B claims & succeeds
    //     (or holds claim while A wakes up) -> releasing A must NEVER cause v2 to execute a second time. ---
    {
      let now = Date.UTC(2026, 5, 1, 10, 0, 0);
      let releaseA!: () => void;
      const aWaiting = new Promise<void>((r) => { releaseA = r; });
      let notifyAEntered!: () => void;
      const aEntered = new Promise<void>((r) => { notifyAEntered = r; });
      let releaseB!: () => void;
      const bWaiting = new Promise<void>((r) => { releaseB = r; });
      let notifyBEntered!: () => void;
      const bEntered = new Promise<void>((r) => { notifyBEntered = r; });
      const bPrompts: string[] = [];

      const schedulerA = new Scheduler({
        storage: h.storage,
        clock: { now: () => now },
        runner: {
          fire: async () => {
            notifyAEntered();
            await aWaiting;
            return { sessionId: '', deferred: true, deferRetryMs: 30_000, deferReason: 'guard-unreadable' };
          },
        },
      });
      const schedulerB = new Scheduler({
        storage: h.storage,
        clock: { now: () => now },
        runner: {
          fire: async (schedule) => {
            bPrompts.push(schedule.prompt);
            if (bPrompts.length === 1) {
              notifyBEntered();
              await bWaiting;
            }
            return { sessionId: `sess-rev-${bPrompts.length}` };
          },
        },
      });
      try {
        await schedulerA.start();
        await schedulerB.start();
        const sch = await schedulerA.create({ ...baseOneShot, prompt: 'rev-v1' });
        now = sch.nextFireAt! + 1_000;
        const tickA = schedulerA.tick();
        await aEntered;

        const updatedByB = await schedulerB.update(sch.id, { cronExpr: '* * * * *', prompt: 'rev-v2' });
        now = updatedByB.nextFireAt! + 1_000;
        const tickB = schedulerB.tick();
        await bEntered;

        // Release A while B holds the new claim: A must NOT overwrite nextFireAt with +30s!
        releaseA();
        await tickA;
        expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();

        // Now B completes v2 -> expires cleanly.
        releaseB();
        await tickB;
        expect((await h.storage.get(sch.id))?.status).toBe('expired');
        expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();

        // Advance past +30s and tick both schedulers: v2 must NOT run a second time.
        now += 60_000;
        await schedulerA.tick();
        await schedulerB.tick();
        expect(bPrompts).toEqual(['rev-v2']);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // --- Scenario 3: Real SQLite mid-run edits (extend expireAt before defer, recurring false->true, true->false) ---
    {
      let now = Date.UTC(2026, 5, 1, 11, 0, 0);
      let calls = 0;
      let mode: 'extend-defer' | 'once-to-rec' | 'rec-to-once' = 'extend-defer';
      const ref: { scheduler?: Scheduler } = {};
      const scheduler = new Scheduler({
        storage: h.storage,
        clock: { now: () => now },
        runner: {
          fire: async (schedule) => {
            calls += 1;
            if (mode === 'extend-defer' && calls === 1) {
              const edited = await ref.scheduler!.update(schedule.id, { expireAt: now + 3_600_000 });
              expect(edited.nextFireAt).toBeUndefined();
              return { sessionId: '', deferred: true, deferRetryMs: 30_000, deferReason: 'guard-unreadable' };
            }
            if (mode === 'once-to-rec' && calls === 1) {
              const edited = await ref.scheduler!.update(schedule.id, { recurring: true });
              expect(edited.nextFireAt).toBeUndefined();
            }
            if (mode === 'rec-to-once' && calls === 1) {
              const edited = await ref.scheduler!.update(schedule.id, { recurring: false });
              expect(edited.nextFireAt).toBeUndefined();
            }
            return { sessionId: `sess-s3-${calls}` };
          },
        },
      });
      ref.scheduler = scheduler;
      try {
        await scheduler.start();
        // 3a: extend expireAt before defer -> retries at +30s and succeeds
        const s3a = await scheduler.create({ ...baseOneShot, prompt: 's3a', expireAt: now + 600_000 });
        now = s3a.nextFireAt! + 1_000;
        await scheduler.tick();
        expect((await h.storage.get(s3a.id))?.nextFireAt).toBe(now + 30_000);
        now += 31_000;
        await scheduler.tick();
        expect(calls).toBe(2);
        expect((await h.storage.get(s3a.id))?.status).toBe('expired');

        // 3b: recurring false -> true mid-run -> replans next cycle and runs again
        mode = 'once-to-rec';
        calls = 0;
        const s3b = await scheduler.create({ ...baseOneShot, prompt: 's3b', recurring: false });
        now = s3b.nextFireAt! + 1_000;
        await scheduler.tick();
        const after3b = await h.storage.get(s3b.id);
        expect(after3b?.status).toBe('active');
        expect(after3b?.nextFireAt).toBeGreaterThan(now);
        now = after3b!.nextFireAt! + 1_000;
        await scheduler.tick();
        expect(calls).toBe(2);
        await scheduler.delete(s3b.id);

        // 3c: recurring true -> false mid-run -> expires with lastFiredAt, restart does NOT re-run
        mode = 'rec-to-once';
        calls = 0;
        const s3c = await scheduler.create({ ...baseOneShot, prompt: 's3c', recurring: true });
        now = s3c.nextFireAt! + 1_000;
        await scheduler.tick();
        const after3c = await h.storage.get(s3c.id);
        expect(after3c?.status).toBe('expired');
        expect(after3c?.lastFiredAt).toBeDefined();
        await scheduler.stop();

        const restartedFire = vi.fn(async () => ({ sessionId: 'dup' }));
        const restarted = new Scheduler({
          storage: h.storage,
          clock: { now: () => now },
          runner: { fire: restartedFire },
        });
        try {
          await restarted.start();
          now += 120_000;
          await restarted.tick();
          expect(restartedFire).not.toHaveBeenCalled();
        } finally {
          await restarted.stop();
        }
      } finally {
        await scheduler.stop();
      }
    }
  } finally {
    h.close();
  }
});

// 2026-12-02 review (#11999 17:43Z #6155932842), integration (real SQLite + dual production Schedulers):
// - claimDueFire must atomically return its written row via UPDATE ... RETURNING so a concurrent
//   reschedule + reclaim between UPDATE and a separate get(id) cannot leak the newer prompt/revision.
// - Completion ownership must rely strictly on persisted scheduleRevision (no field-equality heuristics):
//   explicit reschedules (same cron + same prompt + new expireAt, or pause -> extend expireAt -> resume)
//   revoke the active claim so a late success cannot expire the new slot, while a deadline-only edit
//   (no reschedule) preserves the active claim so it still consumes the one-shot.
it('enforces atomic claim RETURNING and persisted ownership across explicit reschedules vs deadline-only edits on SQLite', async () => {
  const h = createStorageHarness();
  try {
    let now = Date.UTC(2026, 5, 1, 9, 0, 0);
    const clock = { now: () => now };
    const baseOneShot = {
      name: 'atomic-claim-ownership',
      prompt: 'v1',
      kind: 'cron' as const,
      cronExpr: '* * * * *',
      timezone: 'UTC',
      recurring: false,
      agentKind: 'claude-code' as const,
      workdir: '/tmp',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
    };

    // Scenario 1 (P1-1): If claimDueFire performs a separate get(id) after UPDATE, intercepting
    // get(id) lets B reschedule (same cron + new prompt) and reclaim before A reads back.
    // With atomic UPDATE ... RETURNING, claimDueFire never calls get(id) and returns A's own row.
    {
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      const promptsSeenByA: string[] = [];
      const promptsSeenByB: string[] = [];
      let releaseA!: () => void;
      const aRunning = new Promise<void>((r) => { releaseA = r; });
      let aEntered!: () => void;
      const aStarted = new Promise<void>((r) => { aEntered = r; });
      let releaseB!: () => void;
      const bHolding = new Promise<void>((r) => { releaseB = r; });
      let bEntered!: () => void;
      const bStarted = new Promise<void>((r) => { bEntered = r; });
      let bDeferOnce = true;

      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: {
          fire: async (sch) => {
            promptsSeenByA.push(sch.prompt);
            aEntered();
            await aRunning;
            return { sessionId: '', skipped: true };
          },
        },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: {
          fire: async (sch) => {
            promptsSeenByB.push(sch.prompt);
            if (bDeferOnce) {
              bDeferOnce = false;
              bEntered();
              await bHolding;
              return { sessionId: '', deferred: true, deferRetryMs: 30_000, deferReason: 'guard-unreadable' };
            }
            return { sessionId: 'sess-b-retried' };
          },
        },
      });

      const origGetA = storageA.get.bind(storageA);
      const origClaimA = storageA.claimDueFire.bind(storageA);
      let inClaimA = false;
      let getCallsDuringClaim = 0;
      let bTickPromise: Promise<void> | undefined;
      let injectedBetweenUpdateAndRead = false;

      storageA.claimDueFire = async (id, expectedNextFireAt, expectedUpdatedAt) => {
        inClaimA = true;
        try {
          return await origClaimA(id, expectedNextFireAt, expectedUpdatedAt);
        } finally {
          inClaimA = false;
        }
      };
      storageA.get = async (id) => {
        if (inClaimA) {
          getCallsDuringClaim += 1;
          if (!injectedBetweenUpdateAndRead) {
            injectedBetweenUpdateAndRead = true;
            // Reproduces exact race: UPDATE already cleared nextFireAt; B reschedules + reclaims before get(id).
            const rescheduled = await schedulerB.update(id, { cronExpr: '* * * * *', prompt: 'v2' });
            now = rescheduled.nextFireAt! + 1_000;
            bTickPromise = schedulerB.tick();
            await bStarted;
          }
        }
        return origGetA(id);
      };

      try {
        await schedulerA.start();
        await schedulerB.start();
        const created = await schedulerA.create(baseOneShot);
        now = created.nextFireAt! + 1_000;

        const tickA = schedulerA.tick();
        await aStarted;

        // With atomic RETURNING, get(id) was never called inside claimDueFire; still run B's
        // reschedule + reclaim now to verify A's returned snapshot stays fenced from B's new claim.
        if (!injectedBetweenUpdateAndRead) {
          const rescheduled = await schedulerB.update(created.id, { cronExpr: '* * * * *', prompt: 'v2' });
          now = rescheduled.nextFireAt! + 1_000;
          bTickPromise = schedulerB.tick();
          await bStarted;
        }

        // Release A (skipped): must NOT expire B's active claim, and A must have seen its own 'v1' prompt.
        releaseA();
        await tickA;
        expect(getCallsDuringClaim).toBe(0);
        expect(promptsSeenByA).toEqual(['v1']);

        const afterASkip = await h.storage.get(created.id);
        expect(afterASkip?.status).toBe('active');
        expect(afterASkip?.prompt).toBe('v2');
        expect(afterASkip?.nextFireAt).toBeUndefined();

        // Release B (deferred 30s): schedules 30s retry, which must actually fire 'v2' and consume.
        releaseB();
        await bTickPromise;
        const afterBDefer = await h.storage.get(created.id);
        expect(afterBDefer?.status).toBe('active');
        expect(afterBDefer?.nextFireAt).toBe(now + 30_000);

        now += 31_000;
        await schedulerB.tick();
        expect(promptsSeenByB).toEqual(['v2', 'v2']);
        expect((await h.storage.get(created.id))?.status).toBe('expired');
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // Scenario 2a (P1-2): Explicit reschedule with SAME cronExpr, SAME prompt, NEW expireAt while A is running.
    // A finishes with success -> must NOT expire B's newly scheduled slot; B dispatches once at new nextFireAt.
    {
      now = Date.UTC(2026, 5, 1, 10, 0, 0);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseA!: () => void;
      const aHolding = new Promise<void>((r) => { releaseA = r; });
      let aEntered!: () => void;
      const aStarted = new Promise<void>((r) => { aEntered = r; });
      const bRuns: string[] = [];

      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: {
          fire: async () => {
            aEntered();
            await aHolding;
            return { sessionId: 'sess-a-ok' };
          },
        },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: {
          fire: async (sch) => {
            bRuns.push(sch.prompt);
            return { sessionId: 'sess-b-ok' };
          },
        },
      });

      try {
        await schedulerA.start();
        await schedulerB.start();
        const created = await schedulerA.create({
          ...baseOneShot,
          prompt: 'same-prompt',
          expireAt: now + 600_000,
        });
        now = created.nextFireAt! + 1_000;

        const tickA = schedulerA.tick();
        await aStarted;

        // B explicitly reschedules with the same cronExpr + same prompt + new expireAt.
        const extended = now + 3_600_000;
        const rescheduled = await schedulerB.update(created.id, {
          cronExpr: '* * * * *',
          prompt: 'same-prompt',
          expireAt: extended,
        });
        expect(rescheduled.status).toBe('active');
        expect(rescheduled.nextFireAt).toBeDefined();

        // A completes with success: must NOT consume/expire B's rescheduled slot.
        releaseA();
        await tickA;
        const afterA = await h.storage.get(created.id);
        expect(afterA?.status).toBe('active');
        expect(afterA?.nextFireAt).toBe(rescheduled.nextFireAt);

        // Advance to B's scheduled slot: B must dispatch exactly once and consume.
        now = rescheduled.nextFireAt! + 1_000;
        await schedulerB.tick();
        expect(bRuns).toEqual(['same-prompt']);
        expect((await h.storage.get(created.id))?.status).toBe('expired');
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // Scenario 2b (P1-2): B pauses -> extends expireAt -> resumes while A is running.
    // A finishes with success -> must NOT expire B's resumed slot; B dispatches once at resumed nextFireAt.
    {
      now = Date.UTC(2026, 5, 1, 11, 0, 0);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseA!: () => void;
      const aHolding = new Promise<void>((r) => { releaseA = r; });
      let aEntered!: () => void;
      const aStarted = new Promise<void>((r) => { aEntered = r; });
      const bRuns: string[] = [];

      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: {
          fire: async () => {
            aEntered();
            await aHolding;
            return { sessionId: 'sess-a-ok-2' };
          },
        },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: {
          fire: async (sch) => {
            bRuns.push(sch.prompt);
            return { sessionId: 'sess-b-ok-2' };
          },
        },
      });

      try {
        await schedulerA.start();
        await schedulerB.start();
        const created = await schedulerA.create({
          ...baseOneShot,
          prompt: 'pause-extend-resume',
          expireAt: now + 600_000,
        });
        now = created.nextFireAt! + 1_000;

        const tickA = schedulerA.tick();
        await aStarted;

        // B pauses -> extends expireAt -> resumes (producing a fresh nextFireAt).
        await schedulerB.pause(created.id);
        await schedulerB.update(created.id, { expireAt: now + 3_600_000 });
        const resumed = await schedulerB.resume(created.id);
        expect(resumed.status).toBe('active');
        expect(resumed.nextFireAt).toBeDefined();

        // A completes with success: must NOT consume/expire B's resumed slot.
        releaseA();
        await tickA;
        const afterA = await h.storage.get(created.id);
        expect(afterA?.status).toBe('active');
        expect(afterA?.nextFireAt).toBe(resumed.nextFireAt);

        // Advance to B's resumed slot: B must dispatch exactly once and consume.
        now = resumed.nextFireAt! + 1_000;
        await schedulerB.tick();
        expect(bRuns).toEqual(['pause-extend-resume']);
        expect((await h.storage.get(created.id))?.status).toBe('expired');
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // Scenario 2c (Control): Deadline-only edit (no cronExpr / pause / resume) from another instance
    // while A is running preserves A's active claim so A's success still consumes the one-shot.
    {
      now = Date.UTC(2026, 5, 1, 12, 0, 0);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseA!: () => void;
      const aHolding = new Promise<void>((r) => { releaseA = r; });
      let aEntered!: () => void;
      const aStarted = new Promise<void>((r) => { aEntered = r; });
      const bRuns: string[] = [];

      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: {
          fire: async () => {
            aEntered();
            await aHolding;
            return { sessionId: 'sess-a-consume' };
          },
        },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: {
          fire: async (sch) => {
            bRuns.push(sch.prompt);
            return { sessionId: 'sess-b-unexpected' };
          },
        },
      });

      try {
        await schedulerA.start();
        await schedulerB.start();
        const created = await schedulerA.create({
          ...baseOneShot,
          prompt: 'deadline-only-preserve',
          expireAt: now + 600_000,
        });
        now = created.nextFireAt! + 1_000;

        const tickA = schedulerA.tick();
        await aStarted;

        // B edits ONLY expireAt (no reschedule): must preserve A's in-flight claim.
        const extended = now + 3_600_000;
        const edited = await schedulerB.update(created.id, { expireAt: extended });
        expect(edited.status).toBe('active');
        expect(edited.nextFireAt).toBeUndefined();
        expect(edited.expireAt).toBe(extended);

        // A completes with success: A still owns the claim and consumes the one-shot.
        releaseA();
        await tickA;
        const afterA = await h.storage.get(created.id);
        expect(afterA?.status).toBe('expired');
        expect(afterA?.nextFireAt).toBeUndefined();
        expect(afterA?.lastFiredAt).toBeDefined();
        expect(afterA?.expireAt).toBe(extended);

        now += 180_000;
        await schedulerB.tick();
        expect(bRuns).toEqual([]);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }
  } finally {
    h.close();
  }
});

// 2026-12-02 review (#11999 19:14Z #6157210728), integration (real SQLite + dual production Schedulers):
// Cross-instance deadline-only edits must recognize the persisted automatic claim (`claimed_revision === schedule_revision`)
// across the ENTIRE automatic claim lifecycle — including before insertRun (P1 gap a) and after terminal updateRun
// before finishRunSchedule (P1 gap b) — while NEVER treating a manual runNow as an automatic claim (P2).
it('persists claimed_revision across pre-run/post-run gaps and keeps manual runNow separate on SQLite', async () => {
  const h = createStorageHarness();
  try {
    let now = Date.UTC(2026, 5, 1, 13, 0, 0);
    const clock = { now: () => now };
    const baseInput = {
      name: 'claimed-revision-lifecycle',
      prompt: 'run-once',
      kind: 'cron' as const,
      cronExpr: '* * * * *',
      timezone: 'UTC',
      recurring: false,
      agentKind: 'claude-code' as const,
      workdir: '/tmp',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
    };

    // P1 gap (a): A commits claimDueFire and pauses BEFORE insertRun; B extends expireAt only.
    // B must preserve A's persisted automatic claim (nextFireAt stays undefined, revision unchanged),
    // so A completes and consumes the one-shot exactly once; B must dispatch 0 times.
    {
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseBeforeInsertRun!: () => void;
      const beforeInsertRunGate = new Promise<void>((r) => { releaseBeforeInsertRun = r; });
      let hitInsertRun!: () => void;
      const reachedInsertRun = new Promise<void>((r) => { hitInsertRun = r; });
      let pausedOnce = false;
      const origInsertRun = storageA.insertRun.bind(storageA);
      storageA.insertRun = async (run) => {
        if (!pausedOnce) {
          pausedOnce = true;
          hitInsertRun();
          await beforeInsertRunGate;
        }
        return origInsertRun(run);
      };
      const aRuns: string[] = [];
      const bRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        await schedulerA.start();
        await schedulerB.start();
        const created = await schedulerA.create({ ...baseInput, expireAt: now + 600_000 });
        now = created.nextFireAt! + 1_000;

        const tickA = schedulerA.tick();
        await reachedInsertRun;

        // No running run row exists yet, but claimDueFire has committed claimed_revision = schedule_revision.
        expect(await h.storage.hasRunningRuns(created.id)).toBe(false);
        const extended = now + 3_600_000;
        const edited = await schedulerB.update(created.id, { expireAt: extended });
        expect(edited.status).toBe('active');
        expect(edited.nextFireAt).toBeUndefined();
        expect(edited.expireAt).toBe(extended);

        releaseBeforeInsertRun();
        await tickA;

        const settled = await h.storage.get(created.id);
        expect(settled?.status).toBe('expired');
        expect(settled?.nextFireAt).toBeUndefined();
        expect(settled?.lastFiredAt).toBeDefined();
        expect(settled?.expireAt).toBe(extended);
        expect(aRuns).toEqual(['run-once']);

        now += 180_000;
        await schedulerB.tick();
        expect(bRuns).toEqual([]);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // P1 gap (b): A commits updateRun({ status: 'success' }) and pauses BEFORE finishRunSchedule's
    // schedule UPDATE; B extends expireAt only. B must preserve A's persisted automatic claim so A
    // settles and consumes the one-shot exactly once; B must dispatch 0 times.
    {
      now = Date.UTC(2026, 5, 1, 14, 0, 0);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseBeforeFinish!: () => void;
      const beforeFinishGate = new Promise<void>((r) => { releaseBeforeFinish = r; });
      let hitFinish!: () => void;
      const reachedFinish = new Promise<void>((r) => { hitFinish = r; });
      let pausedOnce = false;
      const origUpdateA = storageA.update.bind(storageA);
      storageA.update = async (id, patch, expected, mode) => {
        if (!pausedOnce && patch.lastFinishedAt !== undefined) {
          pausedOnce = true;
          hitFinish();
          await beforeFinishGate;
        }
        return origUpdateA(id, patch, expected, mode);
      };
      const aRuns: string[] = [];
      const bRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        await schedulerA.start();
        await schedulerB.start();
        const created = await schedulerA.create({ ...baseInput, expireAt: now + 600_000 });
        now = created.nextFireAt! + 1_000;

        const tickA = schedulerA.tick();
        await reachedFinish;

        // Run row is already terminal 'success' (hasRunningRuns === false), yet schedule settlement hasn't run.
        // Non-rescheduling update settles the completed one-shot first so it stays expired with lastFiredAt set.
        expect(await h.storage.hasRunningRuns(created.id)).toBe(false);
        const extended = now + 3_600_000;
        const edited = await schedulerB.update(created.id, { expireAt: extended });
        expect(edited.status).toBe('expired');
        expect(edited.nextFireAt).toBeUndefined();
        expect(edited.lastFiredAt).toBeDefined();
        expect(edited.expireAt).toBe(extended);

        releaseBeforeFinish();
        await tickA;

        const settled = await h.storage.get(created.id);
        expect(settled?.status).toBe('expired');
        expect(settled?.nextFireAt).toBeUndefined();
        expect(settled?.lastFiredAt).toBeDefined();
        expect(settled?.expireAt).toBe(extended);
        expect(aRuns).toEqual(['run-once']);

        now += 180_000;
        await schedulerB.tick();
        expect(bRuns).toEqual([]);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // P2: Periodic every-minute schedule with initial expireAt 15s from now has nextFireAt === undefined.
    // While A executes a manual runNow, B extends expireAt by 1h. Manual runNow does NOT own an automatic
    // claim, so B must immediately recompute nextFireAt and automatically dispatch once at the next minute.
    {
      now = Date.UTC(2026, 5, 1, 15, 0, 10);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseManualA!: () => void;
      const manualGate = new Promise<void>((r) => { releaseManualA = r; });
      let hitManualA!: () => void;
      const manualEntered = new Promise<void>((r) => { hitManualA = r; });
      const bAutoRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: {
          fire: async () => {
            hitManualA();
            await manualGate;
            return { sessionId: '' };
          },
        },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: {
          fire: async (sch) => {
            bAutoRuns.push(sch.prompt);
            return { sessionId: '' };
          },
        },
      });
      try {
        await schedulerA.start();
        await schedulerB.start();
        const periodic = await schedulerA.create({
          ...baseInput,
          prompt: 'periodic-recover',
          recurring: true,
          expireAt: now + 15_000,
        });
        expect(periodic.status).toBe('active');
        expect(periodic.nextFireAt).toBeUndefined();

        const manualPromise = schedulerA.runNow(periodic.id);
        await manualEntered;
        expect(await h.storage.hasRunningRuns(periodic.id)).toBe(true);

        // B extends expireAt by 1 hour while A's manual runNow is in progress.
        const extended = now + 3_600_000;
        const edited = await schedulerB.update(periodic.id, { expireAt: extended });
        expect(edited.status).toBe('active');
        expect(edited.nextFireAt).toBe(Date.UTC(2026, 5, 1, 15, 1, 0));

        // Finish manual runNow: must keep the restored nextFireAt intact.
        releaseManualA();
        await manualPromise;
        const afterManual = await h.storage.get(periodic.id);
        expect(afterManual?.status).toBe('active');
        expect(afterManual?.nextFireAt).toBe(Date.UTC(2026, 5, 1, 15, 1, 0));

        // Advance past next minute: B automatically dispatches once.
        now = Date.UTC(2026, 5, 1, 15, 1, 1);
        await schedulerB.tick();
        expect(bAutoRuns).toEqual(['periodic-recover']);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }
  } finally {
    h.close();
  }
});

// 2026-12-03 review (#11999 03:00Z #6162979897), integration (real SQLite + dual production Schedulers):
// When an automatic claim exits BEFORE dispatching to the runner (insertRun throws transiently, or
// scheduler stops while awaiting insertRun), it must conditionally release its own claimed_revision
// and restore an eligible next slot via CAS (without overwriting a concurrent reschedule/reclaim).
it('releases undispatched automatic claims on insertRun error and pre-dispatch stop on SQLite', async () => {
  const h = createStorageHarness();
  try {
    let now = Date.UTC(2026, 5, 1, 16, 0, 0);
    const clock = { now: () => now };
    const basePeriodic = {
      name: 'undispatched-claim-release',
      prompt: 'every-minute',
      kind: 'cron' as const,
      cronExpr: '* * * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'claude-code' as const,
      workdir: '/tmp',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
    };

    // Scenario 1: SQLite rejects insertRun ONCE then recovers. A exits in insertRun catch without
    // dispatching or leaving a run row. B extends expireAt only -> must recover and dispatch 4 cycles.
    {
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let failOnce = true;
      const origInsertRun = storageA.insertRun.bind(storageA);
      storageA.insertRun = async (run) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('SQLITE_BUSY: transient insertRun rejection');
        }
        return origInsertRun(run);
      };
      const aRuns: string[] = [];
      const bRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        await schedulerA.start();
        await schedulerB.start();
        // Expire 15s after first fire so even if next slot is cut off before B extends expireAt,
        // releasing claimed_revision lets B's deadline-only edit recover cleanly.
        const created = await schedulerA.create({
          ...basePeriodic,
          expireAt: Date.UTC(2026, 5, 1, 16, 1, 15),
        });
        now = created.nextFireAt! + 1_000; // 16:01:01

        await schedulerA.tick();
        expect(aRuns).toEqual([]);
        expect(await h.storage.listRuns(created.id, 10)).toEqual([]);
        const afterFail = await h.storage.get(created.id);
        expect(afterFail?.claimedRevision).toBeUndefined();

        // B extends expireAt only -> nextFireAt is restored and B dispatches across 4 consecutive cycles.
        const edited = await schedulerB.update(created.id, { expireAt: now + 3_600_000 });
        expect(edited.status).toBe('active');
        expect(edited.nextFireAt).toBe(Date.UTC(2026, 5, 1, 16, 2, 0));

        for (let cycle = 1; cycle <= 4; cycle += 1) {
          now = Date.UTC(2026, 5, 1, 16, 1 + cycle, 1);
          await schedulerB.tick();
        }
        expect(bRuns).toHaveLength(4);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // Scenario 2: SQLite writes succeed, but A stops cleanly while awaiting insertRun.
    // Once insertRun resolves, A marks the undispatched run 'aborted' and releases its claim.
    // B extends expireAt only -> advancing 10 minutes dispatches cleanly.
    {
      now = Date.UTC(2026, 5, 1, 17, 0, 0);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseInsertRun!: () => void;
      const insertRunGate = new Promise<void>((r) => { releaseInsertRun = r; });
      let enteredInsertRun!: () => void;
      const reachedInsertRun = new Promise<void>((r) => { enteredInsertRun = r; });
      let heldOnce = false;
      const origInsertRun = storageA.insertRun.bind(storageA);
      storageA.insertRun = async (run) => {
        const inserted = await origInsertRun(run);
        if (!heldOnce) {
          heldOnce = true;
          enteredInsertRun();
          await insertRunGate;
        }
        return inserted;
      };
      const aRuns: string[] = [];
      const bRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        await schedulerA.start();
        await schedulerB.start();
        const created = await schedulerA.create({
          ...basePeriodic,
          prompt: 'stop-during-insert',
          expireAt: Date.UTC(2026, 5, 1, 17, 1, 15),
        });
        now = created.nextFireAt! + 1_000; // 17:01:01

        const tickA = schedulerA.tick();
        await reachedInsertRun;

        // A stops cleanly while waiting for insertRun to return.
        await schedulerA.stop({ interrupted: true });
        releaseInsertRun();
        await tickA;

        expect(aRuns).toEqual([]);
        const runs = await h.storage.listRuns(created.id, 10);
        expect(runs).toHaveLength(1);
        expect(runs[0]?.status).toBe('aborted');
        expect((await h.storage.get(created.id))?.claimedRevision).toBeUndefined();

        // B extends expireAt only -> nextFireAt is restored and advancing 10 minutes dispatches.
        const edited = await schedulerB.update(created.id, { expireAt: now + 3_600_000 });
        expect(edited.status).toBe('active');
        expect(edited.nextFireAt).toBe(Date.UTC(2026, 5, 1, 17, 2, 0));

        now += 10 * 60_000;
        await schedulerB.tick();
        expect(bRuns).toEqual(['stop-during-insert']);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // Scenario 3 (CAS guard): If B explicitly reschedules while A is paused in insertRun before
    // failing/stopping, A's claim release must NOT overwrite B's newer schedule or revision.
    {
      now = Date.UTC(2026, 5, 1, 18, 0, 0);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseInsertRun!: () => void;
      const insertRunGate = new Promise<void>((r) => { releaseInsertRun = r; });
      let enteredInsertRun!: () => void;
      const reachedInsertRun = new Promise<void>((r) => { enteredInsertRun = r; });
      let heldOnce = false;
      const origInsertRun = storageA.insertRun.bind(storageA);
      storageA.insertRun = async (run) => {
        if (!heldOnce) {
          heldOnce = true;
          enteredInsertRun();
          await insertRunGate;
          throw new Error('SQLITE_BUSY: delayed failure after takeover');
        }
        return origInsertRun(run);
      };
      const bRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: { fire: async () => ({ sessionId: '' }) },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        await schedulerA.start();
        await schedulerB.start();
        const created = await schedulerA.create({
          ...basePeriodic,
          prompt: 'old-v1',
          cronExpr: '* * * * *',
        });
        now = created.nextFireAt! + 1_000; // 18:01:01

        const tickA = schedulerA.tick();
        await reachedInsertRun;

        // B explicitly changes cadence to every 10 minutes + new prompt before A fails insertRun.
        const rescheduled = await schedulerB.update(created.id, {
          cronExpr: '*/10 * * * *',
          prompt: 'new-v2',
        });
        expect(rescheduled.nextFireAt).toBe(Date.UTC(2026, 5, 1, 18, 10, 0));

        releaseInsertRun();
        await tickA;

        // A's release must yield to B's revision and preserve B's 18:10:00 slot & prompt.
        const afterA = await h.storage.get(created.id);
        expect(afterA?.status).toBe('active');
        expect(afterA?.prompt).toBe('new-v2');
        expect(afterA?.nextFireAt).toBe(Date.UTC(2026, 5, 1, 18, 10, 0));
        expect(afterA?.scheduleRevision).toBe(rescheduled.scheduleRevision);

        now = Date.UTC(2026, 5, 1, 18, 10, 1);
        await schedulerB.tick();
        expect(bRuns).toEqual(['new-v2']);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }
  } finally {
    h.close();
  }
});

// 2026-12-03 review (#11999 03:33Z #6163266259), integration (real SQLite + dual production Schedulers):
// start() normalization and sweep recovery (rescheduleAfterSweep) must NEVER revoke a fresh
// in-flight automatic claim (claimed_at within RUN_HEARTBEAT_STALE_MS), whether tight or wide
// expireAt, before insertRun or after updateRun('success'), or after sweeping an older run of
// the same schedule — while still recovering a genuinely crashed claim once its lease expires (>60s).
it('protects fresh claimed_at leases during start/sweep and recovers stale crashed claims on SQLite', async () => {
  const h = createStorageHarness();
  try {
    let now = Date.UTC(2026, 5, 1, 9, 0, 0);
    const clock = { now: () => now };
    const baseOneShot = {
      name: 'claim-lease-guard',
      prompt: 'once-only',
      kind: 'cron' as const,
      cronExpr: '* * * * *',
      timezone: 'UTC',
      recurring: false,
      agentKind: 'claude-code' as const,
      workdir: '/tmp',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
    };

    // Scenarios 1 & 2: B.start() while A is paused BEFORE insertRun — both tight (09:01:15) and wide (09:10:00) expireAt.
    for (const [idx, expireOffsetMs] of ([15_000, 600_000] as const).entries()) {
      now = Date.UTC(2026, 5, 1, 9 + idx, 0, 0);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseBeforeInsert!: () => void;
      const beforeInsertGate = new Promise<void>((r) => { releaseBeforeInsert = r; });
      let enteredInsert!: () => void;
      const reachedInsert = new Promise<void>((r) => { enteredInsert = r; });
      let pausedOnce = false;
      const origInsertRun = storageA.insertRun.bind(storageA);
      storageA.insertRun = async (run) => {
        if (!pausedOnce) {
          pausedOnce = true;
          enteredInsert();
          await beforeInsertGate;
        }
        return origInsertRun(run);
      };
      const aRuns: string[] = [];
      const bRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        await schedulerA.start();
        const created = await schedulerA.create({
          ...baseOneShot,
          expireAt: Date.UTC(2026, 5, 1, 9 + idx, 1, 0) + expireOffsetMs,
        });
        now = created.nextFireAt! + 1_000; // XX:01:01

        const tickA = schedulerA.tick();
        await reachedInsert;

        // B starts while A holds a fresh claim (before insertRun): must NOT clear claimedRevision or set nextFireAt.
        await schedulerB.start();
        const afterBStart = await h.storage.get(created.id);
        expect(afterBStart?.claimedRevision).toBe(afterBStart?.scheduleRevision);
        expect(afterBStart?.nextFireAt).toBeUndefined();

        // B extends expireAt only -> preserves A's active claim.
        const extended = now + 3_600_000;
        const edited = await schedulerB.update(created.id, { expireAt: extended });
        expect(edited.nextFireAt).toBeUndefined();

        // Release A -> A finishes and consumes the one-shot once; B dispatches 0 times at XX:02.
        releaseBeforeInsert();
        await tickA;
        expect(aRuns).toEqual(['once-only']);
        expect((await h.storage.get(created.id))?.status).toBe('expired');

        now = Date.UTC(2026, 5, 1, 9 + idx, 2, 1);
        await schedulerB.tick();
        expect(bRuns).toEqual([]);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // Scenario 3: B's public tick() sweeps an OLD zombie run of the same schedule while A is paused
    // before insertRun (tight 09:01:15 deadline). B must NOT clear A's fresh claim; extending expireAt
    // preserves A's claim and total dispatches stay 1.
    {
      now = Date.UTC(2026, 5, 1, 10, 59, 50);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseBeforeInsert!: () => void;
      const beforeInsertGate = new Promise<void>((r) => { releaseBeforeInsert = r; });
      let enteredInsert!: () => void;
      const reachedInsert = new Promise<void>((r) => { enteredInsert = r; });
      let pausedOnce = false;
      const origInsertRun = storageA.insertRun.bind(storageA);
      storageA.insertRun = async (run) => {
        if (!pausedOnce) {
          pausedOnce = true;
          enteredInsert();
          await beforeInsertGate;
        }
        return origInsertRun(run);
      };
      const aRuns: string[] = [];
      const bRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        // Start B at 10:59:50 so sweep warmup (60s) finishes at 11:00:50 and DB sync aligns with 11:01:01.
        await schedulerA.start();
        await schedulerB.start();
        now = Date.UTC(2026, 5, 1, 11, 0, 10);
        await schedulerB.tick();
        const created = await schedulerA.create({
          ...baseOneShot,
          expireAt: Date.UTC(2026, 5, 1, 11, 1, 15),
        });
        // Seed an old stale running run for the same schedule (e.g. crashed prior runNow).
        await h.storage.insertRun({
          id: 'old-zombie-run',
          scheduleId: created.id,
          firedAt: Date.UTC(2026, 5, 1, 10, 50, 0),
          heartbeatAt: Date.UTC(2026, 5, 1, 10, 50, 0),
          status: 'running',
          costAttribution: 'unavailable',
        });

        // Advance B in <=30s steps so 11:00:30 syncs (still in warmup) and 11:01:01 triggers sync + sweep.
        now = Date.UTC(2026, 5, 1, 11, 0, 30);
        await schedulerB.tick();
        now = Date.UTC(2026, 5, 1, 11, 0, 50);
        await schedulerB.tick();

        now = created.nextFireAt! + 1_000; // 11:01:01
        const tickA = schedulerA.tick();
        await reachedInsert;

        // Public tick() on B sweeps old-zombie-run -> interrupted, calls rescheduleAfterSweep.
        await schedulerB.tick();
        const runsAfterSweep = await h.storage.listRuns(created.id, 10);
        expect(runsAfterSweep.find((r) => r.id === 'old-zombie-run')?.status).toBe('interrupted');

        const afterSweep = await h.storage.get(created.id);
        expect(afterSweep?.claimedRevision).toBe(afterSweep?.scheduleRevision);
        expect(afterSweep?.nextFireAt).toBeUndefined();

        // B extends expireAt only -> preserves A's claim.
        const edited = await schedulerB.update(created.id, { expireAt: now + 3_600_000 });
        expect(edited.nextFireAt).toBeUndefined();

        releaseBeforeInsert();
        await tickA;
        expect(aRuns).toEqual(['once-only']);
        expect((await h.storage.get(created.id))?.status).toBe('expired');

        now = Date.UTC(2026, 5, 1, 11, 2, 1);
        await schedulerB.tick();
        expect(bRuns).toEqual([]);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // Scenario 4: Long-running (>60s) healthy run finishes updateRun('success') and pauses before
    // finishRunSchedule (gap b). Because pre-finalizing refreshes claimed_at, B.start() at >60s
    // after initial claim still sees a fresh lease and does NOT revoke A's claim.
    {
      now = Date.UTC(2026, 5, 1, 12, 0, 0);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseFinish!: () => void;
      const finishGate = new Promise<void>((r) => { releaseFinish = r; });
      let enteredFinish!: () => void;
      const reachedFinish = new Promise<void>((r) => { enteredFinish = r; });
      let pausedOnce = false;
      const origUpdateA = storageA.update.bind(storageA);
      storageA.update = async (id, patch, expected, mode) => {
        if (!pausedOnce && patch.lastFinishedAt !== undefined) {
          pausedOnce = true;
          enteredFinish();
          await finishGate;
        }
        return origUpdateA(id, patch, expected, mode);
      };
      const aRuns: string[] = [];
      const bRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: {
          fire: async (sch) => {
            aRuns.push(sch.prompt);
            // Simulate a 2-minute healthy run (>60s past initial claim).
            now += 120_000;
            return { sessionId: '' };
          },
        },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        await schedulerA.start();
        const created = await schedulerA.create({
          ...baseOneShot,
          expireAt: Date.UTC(2026, 5, 1, 12, 10, 0),
        });
        now = created.nextFireAt! + 1_000; // 12:01:01

        const tickA = schedulerA.tick();
        await reachedFinish; // now = 12:03:01, updateRun('success') committed

        await schedulerB.start();
        const afterBStart = await h.storage.get(created.id);
        expect(afterBStart?.claimedRevision).toBe(afterBStart?.scheduleRevision);
        expect(afterBStart?.claimedAt).toBe(Date.UTC(2026, 5, 1, 12, 3, 1));
        expect(afterBStart?.nextFireAt).toBeUndefined();

        releaseFinish();
        await tickA;
        expect(aRuns).toEqual(['once-only']);
        expect((await h.storage.get(created.id))?.status).toBe('expired');

        now += 120_000;
        await schedulerB.tick();
        expect(bRuns).toEqual([]);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // Scenario 5: True hard crash (no stop(), no heartbeat refresh) — once claimed_at ages past
    // RUN_HEARTBEAT_STALE_MS (60s), B.start() confirms the lease expired, clears claimedRevision,
    // restores nextFireAt, and dispatches on the next slot.
    {
      now = Date.UTC(2026, 5, 1, 13, 0, 0);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      const bRuns: string[] = [];
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        const periodic = await h.storage.insert(baseSchedule({
          id: 'sch-hard-crash',
          prompt: 'recovered-after-crash',
          cronExpr: '* * * * *',
          timezone: 'UTC',
          recurring: true,
          nextFireAt: Date.UTC(2026, 5, 1, 13, 1, 0),
          expireAt: Date.UTC(2026, 5, 1, 13, 1, 15),
        }));
        // Simulate process A claiming at 13:01:01 and dying with SIGKILL before insertRun.
        const claimed = await h.storage.claimDueFire(periodic.id, periodic.nextFireAt!, undefined, Date.UTC(2026, 5, 1, 13, 1, 1));
        expect(claimed?.claimedRevision).toBe(claimed?.scheduleRevision);

        // 65s later (13:02:06): extend expireAt isn't needed before stale recovery; B starts with extended deadline.
        now = Date.UTC(2026, 5, 1, 13, 2, 6);
        // Suppose deadline was far ahead (13:10:00) so next slot exists on restart recovery:
        await h.storage.update(periodic.id, { expireAt: Date.UTC(2026, 5, 1, 13, 10, 0) }, claimed!, 'preserve-claim');
        await schedulerB.start();

        const recovered = await h.storage.get(periodic.id);
        expect(recovered?.claimedRevision).toBeUndefined();
        expect(recovered?.claimedAt).toBeUndefined();
        expect(recovered?.nextFireAt).toBe(Date.UTC(2026, 5, 1, 13, 3, 0));

        now = Date.UTC(2026, 5, 1, 13, 3, 1);
        await schedulerB.tick();
        expect(bRuns).toEqual(['recovered-after-crash']);
      } finally {
        await schedulerB.stop();
      }
    }
  } finally {
    h.close();
  }
});

// PR #11999 review (05:34Z, db tier): cover runtime recovery of expired run-less claims after fast restart
// (only tick(), no second restart) and all three lease-reclaim races + concurrent runNow negative control:
// (1) fast restart before lease expiry then tick-only recovery across 4 cycles,
// (2) A lease renewal commits before B's stale-claim reclaim UPDATE (reclaim must fail CAS on claimed_at),
// (3) B's reclaim commits before A's insertRun (A's guarded insertRun must reject and drop dispatch),
// (4) A persists terminal success then pauses >60s before finishRunSchedule (B settles one-shot via schedule_runs.claimed_revision),
// (5) A crashes before insertRun while manual runNow succeeds (B must not consume the one-shot from runNow).
it('recovers expired run-less claims on tick and prevents double-dispatch across lease renewal, reclaim, and persisted success on SQLite', async () => {
  const h = createStorageHarness();
  try {
    let now = Date.UTC(2026, 5, 1, 9, 0, 0);
    const clock = { now: () => now };
    const baseOneShot = {
      name: 'reclaim-race-once',
      prompt: 'once-only',
      kind: 'cron' as const,
      cronExpr: '* * * * *',
      timezone: 'UTC',
      recurring: false,
      manual: false,
      agentKind: 'claude-code' as const,
      workspaceKind: 'project' as const,
      workingDir: '/tmp/reclaim-race',
      useWorktree: false,
      persistentSession: false,
      notify: { desktop: false, feishu: false },
    };

    // 1. P1 #1: A claims recurring schedule and crashes before insertRun. B restarts at +5s (fresh lease,
    // keeps nextFireAt empty), then advances ONLY via tick(). Once the 60s lease expires, runtime sweep
    // recovers the run-less expired claim and dispatches 4 consecutive cycles.
    {
      now = Date.UTC(2026, 5, 1, 9, 0, 0);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      const bRuns: string[] = [];
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        const periodic = await h.storage.insert(baseSchedule({
          id: 'sch-tick-only-recovery',
          prompt: 'periodic-tick',
          cronExpr: '* * * * *',
          timezone: 'UTC',
          recurring: true,
          nextFireAt: Date.UTC(2026, 5, 1, 9, 1, 0),
        }));
        // A claims at 09:01:01 and crashes before insertRun (no schedule_runs row).
        const claimed = await h.storage.claimDueFire(periodic.id, periodic.nextFireAt!, undefined, Date.UTC(2026, 5, 1, 9, 1, 1));
        expect(claimed?.claimedRevision).toBe(1);

        // B starts 5s later (09:01:06): lease is fresh (5s < 60s), so nextFireAt stays empty.
        now = Date.UTC(2026, 5, 1, 9, 1, 6);
        await schedulerB.start();
        expect((await h.storage.get(periodic.id))?.nextFireAt).toBeUndefined();

        // Advance only via tick() in 20s steps across 6 minutes (no second restart).
        for (let step = 1; step <= 18; step += 1) {
          now = Date.UTC(2026, 5, 1, 9, 1, 6) + step * 20_000;
          await schedulerB.tick();
        }
        expect(bRuns.length).toBeGreaterThanOrEqual(4);
      } finally {
        await schedulerB.stop();
        await h.storage.delete('sch-tick-only-recovery');
      }
    }

    // 2. P1 #2a: A pauses before insertRun; at +65s B reads stale snapshot in start() and pauses before
    // its recovery UPDATE; A's touchClaimLeases commits first -> B's recovery UPDATE matches 0 rows ->
    // A resumes and dispatches once, B dispatches 0 times.
    {
      now = Date.UTC(2026, 5, 1, 10, 0, 0);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseAInsert!: () => void;
      const aInsertGate = new Promise<void>((r) => { releaseAInsert = r; });
      let aAtInsert!: () => void;
      const reachedAInsert = new Promise<void>((r) => { aAtInsert = r; });
      let pausedA = false;
      const origInsertA = storageA.insertRun.bind(storageA);
      storageA.insertRun = async (run) => {
        if (!pausedA) {
          pausedA = true;
          aAtInsert();
          await aInsertGate;
        }
        return origInsertA(run);
      };

      let releaseBReclaim!: () => void;
      const bReclaimGate = new Promise<void>((r) => { releaseBReclaim = r; });
      let bAtReclaim!: () => void;
      const reachedBReclaim = new Promise<void>((r) => { bAtReclaim = r; });
      let pausedB = false;
      const origUpdateB = storageB.update.bind(storageB);
      storageB.update = async (id, patch, expected, mode) => {
        if (!pausedB && expected && expected.claimedRevision !== undefined) {
          pausedB = true;
          bAtReclaim();
          await bReclaimGate;
        }
        return origUpdateB(id, patch, expected, mode);
      };

      const aRuns: string[] = [];
      const bRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        await schedulerA.start();
        const created = await schedulerA.create({
          ...baseOneShot,
          expireAt: Date.UTC(2026, 5, 1, 10, 10, 0),
        });
        now = created.nextFireAt! + 1_000; // 10:01:01

        const tickA = schedulerA.tick();
        await reachedAInsert;
        const claimed = await h.storage.get(created.id);
        expect(claimed?.claimedRevision).toBe(1);

        // 65s later B starts, reads stale snapshot (claimedAt = 10:01:01), pauses before recovery UPDATE.
        now = Date.UTC(2026, 5, 1, 10, 2, 6);
        const startB = schedulerB.start();
        await reachedBReclaim;

        // A's lease renewal commits FIRST.
        await storageA.touchClaimLeases([{ scheduleId: created.id, claimedRevision: claimed!.claimedRevision! }], now);

        // Now release B's stale recovery UPDATE: must fail CAS because claimed_at advanced.
        releaseBReclaim();
        await startB;
        const afterBStart = await h.storage.get(created.id);
        expect(afterBStart?.claimedRevision).toBe(1);
        expect(afterBStart?.claimedAt).toBe(now);
        expect(afterBStart?.nextFireAt).toBeUndefined();

        // Release A -> A inserts run, dispatches once, and consumes the one-shot.
        releaseAInsert();
        await tickA;
        expect(aRuns).toEqual(['once-only']);
        expect((await h.storage.get(created.id))?.status).toBe('expired');

        now = Date.UTC(2026, 5, 1, 10, 3, 1);
        await schedulerB.tick();
        expect(bRuns).toEqual([]);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // 3. P1 #2b: B reclaims and reschedules FIRST while A is paused before insertRun. When A wakes up
    // (still in A's in-memory registry), A's guarded insertRun detects lost ownership and drops dispatch
    // without inserting a run or calling runner.fire(). B dispatches once at 11:03.
    {
      now = Date.UTC(2026, 5, 1, 11, 0, 0);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseAInsert!: () => void;
      const aInsertGate = new Promise<void>((r) => { releaseAInsert = r; });
      let aAtInsert!: () => void;
      const reachedAInsert = new Promise<void>((r) => { aAtInsert = r; });
      let pausedA = false;
      const origInsertA = storageA.insertRun.bind(storageA);
      storageA.insertRun = async (run) => {
        if (!pausedA) {
          pausedA = true;
          aAtInsert();
          await aInsertGate;
        }
        return origInsertA(run);
      };
      const aRuns: string[] = [];
      const bRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        await schedulerA.start();
        const created = await schedulerA.create({
          ...baseOneShot,
          expireAt: Date.UTC(2026, 5, 1, 11, 10, 0),
        });
        now = created.nextFireAt! + 1_000; // 11:01:01

        const tickA = schedulerA.tick();
        await reachedAInsert;

        // 65s later B reclaims and schedules 11:03:00.
        now = Date.UTC(2026, 5, 1, 11, 2, 6);
        await schedulerB.start();
        const afterReclaim = await h.storage.get(created.id);
        expect(afterReclaim?.claimedRevision).toBeUndefined();
        expect(afterReclaim?.nextFireAt).toBe(Date.UTC(2026, 5, 1, 11, 3, 0));

        // Release A -> A must NOT insert a run and must NOT invoke runner.fire().
        releaseAInsert();
        await tickA;
        expect(aRuns).toEqual([]);
        expect(await h.storage.listRuns(created.id, 10)).toEqual([]);

        // At 11:03:01 B dispatches once and consumes the one-shot.
        now = Date.UTC(2026, 5, 1, 11, 3, 1);
        await schedulerB.tick();
        expect(bRuns).toEqual(['once-only']);
        expect((await h.storage.get(created.id))?.status).toBe('expired');
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // 4. P1 #2c: A dispatches one-shot and persists status='success', then pauses before finishRunSchedule.
    // 65s later B starts -> B sees the terminal success run for this claimed_revision and settles the
    // one-shot as expired without re-dispatching. Total dispatches = 1, total success runs = 1.
    {
      now = Date.UTC(2026, 5, 1, 12, 0, 0);
      const storageA = new DrizzleScheduleStorage(() => h.db);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      let releaseAFinish!: () => void;
      const aFinishGate = new Promise<void>((r) => { releaseAFinish = r; });
      let aAtFinish!: () => void;
      const reachedAFinish = new Promise<void>((r) => { aAtFinish = r; });
      let pausedA = false;
      const origUpdateA = storageA.update.bind(storageA);
      storageA.update = async (id, patch, expected, mode) => {
        if (!pausedA && patch.lastFinishedAt !== undefined) {
          pausedA = true;
          aAtFinish();
          await aFinishGate;
        }
        return origUpdateA(id, patch, expected, mode);
      };
      const aRuns: string[] = [];
      const bRuns: string[] = [];
      const schedulerA = new Scheduler({
        storage: storageA,
        clock,
        runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        await schedulerA.start();
        const created = await schedulerA.create({
          ...baseOneShot,
          expireAt: Date.UTC(2026, 5, 1, 12, 10, 0),
        });
        now = created.nextFireAt! + 1_000; // 12:01:01

        const tickA = schedulerA.tick();
        await reachedAFinish;

        // 65s later (lease expired) B starts -> must settle one-shot as expired, NOT re-schedule.
        now = Date.UTC(2026, 5, 1, 12, 2, 6);
        await schedulerB.start();
        const settled = await h.storage.get(created.id);
        expect(settled?.status).toBe('expired');
        expect(settled?.nextFireAt).toBeUndefined();
        expect(settled?.claimedRevision).toBeUndefined();
        expect(settled?.lastFiredAt).toBe(Date.UTC(2026, 5, 1, 12, 1, 1));

        releaseAFinish();
        await tickA;

        now = Date.UTC(2026, 5, 1, 12, 3, 1);
        await schedulerB.tick();
        expect(aRuns).toEqual(['once-only']);
        expect(bRuns).toEqual([]);
        const runs = await h.storage.listRuns(created.id, 10);
        expect(runs.filter((r) => r.status === 'success')).toHaveLength(1);
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
      }
    }

    // 5. Negative control: A claims one-shot and crashes before insertRun; manual runNow() succeeds on B
    // (claimed_revision IS NULL); 65s later B starts -> must NOT confuse manual runNow's success with
    // A's un-dispatched automatic claim -> restores nextFireAt and dispatches the automatic one-shot once.
    {
      now = Date.UTC(2026, 5, 1, 13, 0, 0);
      const storageB = new DrizzleScheduleStorage(() => h.db);
      const bRuns: string[] = [];
      const schedulerB = new Scheduler({
        storage: storageB,
        clock,
        runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
      });
      try {
        const once = await h.storage.insert(baseSchedule({
          id: 'sch-runnow-negative-control',
          prompt: 'auto-after-runnow',
          cronExpr: '* * * * *',
          timezone: 'UTC',
          recurring: false,
          nextFireAt: Date.UTC(2026, 5, 1, 13, 1, 0),
          expireAt: Date.UTC(2026, 5, 1, 13, 10, 0),
        }));
        // A claims at 13:01:01 and crashes before insertRun.
        const claimed = await h.storage.claimDueFire(once.id, once.nextFireAt!, undefined, Date.UTC(2026, 5, 1, 13, 1, 1));
        expect(claimed?.claimedRevision).toBe(1);

        // At 13:01:05 B executes manual runNow -> succeeds (claimedRevision undefined), preserves claim.
        now = Date.UTC(2026, 5, 1, 13, 1, 5);
        await schedulerB.start();
        await schedulerB.runNow(once.id);
        expect(bRuns).toEqual(['auto-after-runnow']);
        await schedulerB.stop();

        // 65s after A's claim (13:02:06) B restarts -> must reclaim (not expire) and schedule 13:03:00.
        now = Date.UTC(2026, 5, 1, 13, 2, 6);
        await schedulerB.start();
        const recovered = await h.storage.get(once.id);
        expect(recovered?.status).toBe('active');
        expect(recovered?.claimedRevision).toBeUndefined();
        expect(recovered?.nextFireAt).toBe(Date.UTC(2026, 5, 1, 13, 3, 0));

        // Automatic one-shot fires once at 13:03:01 and expires.
        now = Date.UTC(2026, 5, 1, 13, 3, 1);
        await schedulerB.tick();
        expect(bRuns).toEqual(['auto-after-runnow', 'auto-after-runnow']);
        expect((await h.storage.get(once.id))?.status).toBe('expired');
      } finally {
        await schedulerB.stop();
      }
    }
  } finally {
    h.close();
  }
});

// PR #11999 review (08:57Z, db tier): eliminate remaining reclaim-vs-dispatch races and
// deadline/expiry/startup-query-error revocations of already-completed one-shots:
// (1) B reads expired run-less claim -> pauses before reclaim UPDATE -> A inserts run & enters runner.fire -> B's reclaim must fail atomically via NOT EXISTS run check,
// (2) A finishes insertRun -> pauses before dispatch confirmation -> B sweeps & reclaims -> A's conditional write confirmClaimDispatch must reject and never call runner.fire,
// (3) A persists success -> pauses before finishRunSchedule -> 65s later B extends expireAt -> settles one-shot as expired instead of rescheduling,
// (4) A persists success -> old expireAt passes -> B ticks (expires with lastFiredAt) -> B extends expireAt -> one-shot stays expired (does not resurrect),
// (5) A persists success -> 65s later B.start() hits transient findRunByClaimRevision error -> must preserve claim (not quarantine/clear) -> later B.update(expireAt) settles as expired with 1 total dispatch.
it('linearizes reclaim vs dispatch and settles completed one-shots across deadline edits, expiry sweeps, and startup lookup errors on SQLite', async () => {
  const baseOneShot = {
    name: 'linearized-claim-once',
    prompt: 'once-only',
    kind: 'cron' as const,
    cronExpr: '* * * * *',
    timezone: 'UTC',
    recurring: false,
    manual: false,
    agentKind: 'claude-code' as const,
    workspaceKind: 'project' as const,
    workingDir: '/tmp/linearized-claim',
    useWorktree: false,
    persistentSession: false,
    notify: { desktop: false, feishu: false },
  };

  // Scenario 1 (P1 #1a): B reads expired run-less claim and pauses before reclaim UPDATE;
  // A inserts the run for that revision and enters runner.fire BEFORE B's reclaim UPDATE runs.
  // B's reclaim UPDATE must atomically verify NOT EXISTS (run for claimed_revision) and fail CAS.
  {
    const h = createStorageHarness();
    let now = Date.UTC(2026, 5, 1, 9, 0, 0);
    const clock = { now: () => now };
    const storageA = new DrizzleScheduleStorage(() => h.db);
    const storageB = new DrizzleScheduleStorage(() => h.db);
    let releaseAInsert!: () => void;
    const aInsertGate = new Promise<void>((r) => { releaseAInsert = r; });
    let aAtInsert!: () => void;
    const reachedAInsert = new Promise<void>((r) => { aAtInsert = r; });
    let pausedA = false;
    const origInsertA = storageA.insertRun.bind(storageA);
    storageA.insertRun = async (run) => {
      if (!pausedA) {
        pausedA = true;
        aAtInsert();
        await aInsertGate;
      }
      return origInsertA(run);
    };

    let releaseAConfirm!: () => void;
    const aConfirmGate = new Promise<void>((r) => { releaseAConfirm = r; });
    let aAtConfirm!: () => void;
    const reachedAConfirm = new Promise<void>((r) => { aAtConfirm = r; });
    let pausedAConfirm = false;
    const origConfirmA = storageA.confirmClaimDispatch.bind(storageA);
    storageA.confirmClaimDispatch = async (scheduleId, runId, claimedRevision, heartbeatAt) => {
      if (!pausedAConfirm) {
        pausedAConfirm = true;
        aAtConfirm();
        await aConfirmGate;
      }
      return origConfirmA(scheduleId, runId, claimedRevision, heartbeatAt);
    };

    let releaseBReclaim!: () => void;
    const bReclaimGate = new Promise<void>((r) => { releaseBReclaim = r; });
    let bAtReclaim!: () => void;
    const reachedBReclaim = new Promise<void>((r) => { bAtReclaim = r; });
    let pausedB = false;
    const origUpdateB = storageB.update.bind(storageB);
    storageB.update = async (id, patch, expected, mode) => {
      if (!pausedB && expected && expected.claimedRevision !== undefined) {
        pausedB = true;
        bAtReclaim();
        await bReclaimGate;
      }
      return origUpdateB(id, patch, expected, mode);
    };

    let aInFire!: () => void;
    const reachedAFire = new Promise<void>((r) => { aInFire = r; });
    let releaseAFire!: () => void;
    const aFireGate = new Promise<void>((r) => { releaseAFire = r; });
    const aRuns: string[] = [];
    const bRuns: string[] = [];
    const schedulerA = new Scheduler({
      storage: storageA,
      clock,
      runner: {
        fire: async (sch) => {
          aRuns.push(sch.prompt);
          aInFire();
          await aFireGate;
          return { sessionId: '' };
        },
      },
    });
    const schedulerB = new Scheduler({
      storage: storageB,
      clock,
      runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
    });
    try {
      await schedulerA.start();
      const created = await schedulerA.create({
        ...baseOneShot,
        expireAt: Date.UTC(2026, 5, 1, 9, 10, 0),
      });
      now = created.nextFireAt! + 1_000; // 09:01:01
      const tickA = schedulerA.tick();
      await reachedAInsert;

      // 65s later B starts, sees expired run-less claim, pauses right before reclaim UPDATE.
      now = Date.UTC(2026, 5, 1, 9, 2, 6);
      const startB = schedulerB.start();
      await reachedBReclaim;

      // Release A to insertRun ONLY, pausing right before confirmClaimDispatch (so claimed_at
      // is still unchanged!): B's reclaim UPDATE must STILL match 0 rows via SQL NOT EXISTS.
      releaseAInsert();
      await reachedAConfirm;

      // Now let B execute its stale reclaim UPDATE: must match 0 rows!
      releaseBReclaim();
      await startB;
      const midRow = await h.storage.get(created.id);
      expect(midRow?.claimedRevision).toBe(1);
      expect(midRow?.nextFireAt).toBeUndefined();

      // Release A to confirm dispatch and finish -> consumes one-shot once; B dispatches 0 times.
      releaseAConfirm();
      await reachedAFire;
      releaseAFire();
      await tickA;
      expect(aRuns).toEqual(['once-only']);
      expect((await h.storage.get(created.id))?.status).toBe('expired');

      now = Date.UTC(2026, 5, 1, 9, 3, 1);
      await schedulerB.tick();
      expect(bRuns).toEqual([]);
      expect((await h.storage.listRuns(created.id, 10)).filter((r) => r.status === 'success')).toHaveLength(1);
    } finally {
      await schedulerA.stop();
      await schedulerB.stop();
      h.close();
    }
  }

  // Scenario 2 (P1 #1b): A inserts run, then pauses right before dispatch confirmation (e.g. during
  // validateTargetSession / pre-dispatch check); meanwhile >60s passes and B sweeps the stale running
  // run and reclaims the schedule. A's pre-dispatch confirmation must be an atomic conditional write
  // (not a stale read) that rejects and prevents A from calling runner.fire().
  {
    const h = createStorageHarness();
    let now = Date.UTC(2026, 5, 1, 10, 0, 0);
    const clock = { now: () => now };
    const storageA = new DrizzleScheduleStorage(() => h.db);
    const storageB = new DrizzleScheduleStorage(() => h.db);
    const confirmSpyA = vi.spyOn(storageA, 'confirmClaimDispatch');
    let releaseAValidate!: () => void;
    const aValidateGate = new Promise<void>((r) => { releaseAValidate = r; });
    let aInValidate!: () => void;
    const reachedAValidate = new Promise<void>((r) => { aInValidate = r; });
    let pausedValidate = false;
    const aRuns: string[] = [];
    const bRuns: string[] = [];
    const schedulerA = new Scheduler({
      storage: storageA,
      clock,
      validateTargetSession: async (_sessionId, phase) => {
        if (phase === 'fire' && !pausedValidate) {
          pausedValidate = true;
          aInValidate();
          await aValidateGate;
        }
      },
      runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
    });
    const schedulerB = new Scheduler({
      storage: storageB,
      clock,
      runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
    });
    try {
      // Seed a real session row so targetSessionId FK is valid.
      h.sqlite.prepare(`INSERT INTO sessions (id, title, agent_kind, status, workspace_kind, created_at, updated_at)
        VALUES ('sess-pre-dispatch', 't', 'claude-code', 'active', 'project', 1, 1)`).run();
      await schedulerA.start();
      const created = await schedulerA.create({
        ...baseOneShot,
        targetSessionId: 'sess-pre-dispatch',
        expireAt: Date.UTC(2026, 5, 1, 10, 10, 0),
      });
      now = created.nextFireAt! + 1_000; // 10:01:01
      const tickA = schedulerA.tick();
      await reachedAValidate;

      // 65s later B starts -> sweeps A's stale running run to interrupted and reclaims the schedule.
      now = Date.UTC(2026, 5, 1, 10, 2, 6);
      await schedulerB.start();
      const afterBReclaim = await h.storage.get(created.id);
      expect(afterBReclaim?.claimedRevision).toBeUndefined();
      expect(afterBReclaim?.nextFireAt).toBe(Date.UTC(2026, 5, 1, 10, 3, 0));

      // Release A -> A's conditional write dispatch check must fail and NEVER call runner.fire().
      releaseAValidate();
      await tickA;
      expect(confirmSpyA).toHaveBeenCalledTimes(1);
      expect(aRuns).toEqual([]);

      // B dispatches once at 10:03:01.
      now = Date.UTC(2026, 5, 1, 10, 3, 1);
      await schedulerB.tick();
      expect(bRuns).toEqual(['once-only']);
      expect((await h.storage.get(created.id))?.status).toBe('expired');
      expect((await h.storage.listRuns(created.id, 10)).filter((r) => r.status === 'success')).toHaveLength(1);
    } finally {
      await schedulerA.stop();
      await schedulerB.stop();
      h.close();
    }
  }

  // Scenario 3 (P1 #2a): A persists success and pauses before finishRunSchedule; 65s later B ONLY
  // extends expireAt via update(). B must settle the completed one-shot first (status='expired',
  // lastFiredAt set) instead of clearing the claim and scheduling a second run.
  {
    const h = createStorageHarness();
    let now = Date.UTC(2026, 5, 1, 11, 0, 0);
    const clock = { now: () => now };
    const storageA = new DrizzleScheduleStorage(() => h.db);
    const storageB = new DrizzleScheduleStorage(() => h.db);
    let releaseAFinish!: () => void;
    const aFinishGate = new Promise<void>((r) => { releaseAFinish = r; });
    let aAtFinish!: () => void;
    const reachedAFinish = new Promise<void>((r) => { aAtFinish = r; });
    let pausedA = false;
    const origUpdateA = storageA.update.bind(storageA);
    storageA.update = async (id, patch, expected, mode) => {
      if (!pausedA && patch.lastFinishedAt !== undefined) {
        pausedA = true;
        aAtFinish();
        await aFinishGate;
      }
      return origUpdateA(id, patch, expected, mode);
    };
    const aRuns: string[] = [];
    const bRuns: string[] = [];
    const schedulerA = new Scheduler({
      storage: storageA,
      clock,
      runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
    });
    const schedulerB = new Scheduler({
      storage: storageB,
      clock,
      runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
    });
    try {
      await schedulerA.start();
      await schedulerB.start();
      const created = await schedulerA.create({
        ...baseOneShot,
        expireAt: Date.UTC(2026, 5, 1, 11, 10, 0),
      });
      now = created.nextFireAt! + 1_000; // 11:01:01
      const tickA = schedulerA.tick();
      await reachedAFinish;

      // 65s later B only extends expireAt (still before old expireAt).
      now = Date.UTC(2026, 5, 1, 11, 2, 6);
      const edited = await schedulerB.update(created.id, { expireAt: Date.UTC(2026, 5, 1, 11, 30, 0) });
      expect(edited.status).toBe('expired');
      expect(edited.nextFireAt).toBeUndefined();
      expect(edited.lastFiredAt).toBe(Date.UTC(2026, 5, 1, 11, 1, 1));

      releaseAFinish();
      await tickA;

      now = Date.UTC(2026, 5, 1, 11, 3, 1);
      await schedulerB.tick();
      expect(aRuns).toEqual(['once-only']);
      expect(bRuns).toEqual([]);
      expect((await h.storage.listRuns(created.id, 10)).filter((r) => r.status === 'success')).toHaveLength(1);
    } finally {
      await schedulerA.stop();
      await schedulerB.stop();
      h.close();
    }
  }

  // Scenario 4 (P1 #2b): A persists success and pauses before finishRunSchedule; old expireAt passes;
  // B ticks (expiring the schedule -> must settle lastFiredAt from A's success run); B then extends
  // expireAt -> consumed one-shot must stay expired and NOT resurrect.
  {
    const h = createStorageHarness();
    let now = Date.UTC(2026, 5, 1, 12, 0, 0);
    const clock = { now: () => now };
    const storageA = new DrizzleScheduleStorage(() => h.db);
    const storageB = new DrizzleScheduleStorage(() => h.db);
    let releaseAFinish!: () => void;
    const aFinishGate = new Promise<void>((r) => { releaseAFinish = r; });
    let aAtFinish!: () => void;
    const reachedAFinish = new Promise<void>((r) => { aAtFinish = r; });
    let pausedA = false;
    const origUpdateA = storageA.update.bind(storageA);
    storageA.update = async (id, patch, expected, mode) => {
      if (!pausedA && patch.lastFinishedAt !== undefined) {
        pausedA = true;
        aAtFinish();
        await aFinishGate;
      }
      return origUpdateA(id, patch, expected, mode);
    };
    const aRuns: string[] = [];
    const bRuns: string[] = [];
    const schedulerA = new Scheduler({
      storage: storageA,
      clock,
      runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
    });
    const schedulerB = new Scheduler({
      storage: storageB,
      clock,
      runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
    });
    try {
      await schedulerA.start();
      await schedulerB.start();
      const created = await schedulerA.create({
        ...baseOneShot,
        expireAt: Date.UTC(2026, 5, 1, 12, 1, 15),
      });
      now = created.nextFireAt! + 1_000; // 12:01:01
      const tickA = schedulerA.tick();
      await reachedAFinish;

      // Old expireAt (12:01:15) passes; B ticks and expires the schedule (must preserve lastFiredAt).
      now = Date.UTC(2026, 5, 1, 12, 1, 35);
      await schedulerB.tick();
      const expiredRow = await h.storage.get(created.id);
      expect(expiredRow?.status).toBe('expired');
      expect(expiredRow?.lastFiredAt).toBe(Date.UTC(2026, 5, 1, 12, 1, 1));

      // Extending expireAt after expiry must NOT resurrect the already-consumed one-shot.
      const extended = await schedulerB.update(created.id, { expireAt: Date.UTC(2026, 5, 1, 12, 30, 0) });
      expect(extended.status).toBe('expired');
      expect(extended.nextFireAt).toBeUndefined();

      releaseAFinish();
      await tickA;

      now = Date.UTC(2026, 5, 1, 12, 3, 1);
      await schedulerB.tick();
      expect(aRuns).toEqual(['once-only']);
      expect(bRuns).toEqual([]);
      expect((await h.storage.listRuns(created.id, 10)).filter((r) => r.status === 'success')).toHaveLength(1);
    } finally {
      await schedulerA.stop();
      await schedulerB.stop();
      h.close();
    }
  }

  // Scenario 5 (P1 #2c): A persists success and pauses before finishRunSchedule; 65s later B.start()
  // hits a transient findRunByClaimRevision error -> B must preserve the claim untouched (NOT enter
  // invalid-cron clear branch). When DB recovers and B extends expireAt, B settles one-shot as expired.
  {
    const h = createStorageHarness();
    let now = Date.UTC(2026, 5, 1, 13, 0, 0);
    const clock = { now: () => now };
    const storageA = new DrizzleScheduleStorage(() => h.db);
    const storageB = new DrizzleScheduleStorage(() => h.db);
    let releaseAFinish!: () => void;
    const aFinishGate = new Promise<void>((r) => { releaseAFinish = r; });
    let aAtFinish!: () => void;
    const reachedAFinish = new Promise<void>((r) => { aAtFinish = r; });
    let pausedA = false;
    const origUpdateA = storageA.update.bind(storageA);
    storageA.update = async (id, patch, expected, mode) => {
      if (!pausedA && patch.lastFinishedAt !== undefined) {
        pausedA = true;
        aAtFinish();
        await aFinishGate;
      }
      return origUpdateA(id, patch, expected, mode);
    };
    let failLookupOnce = true;
    const origFindB = storageB.findRunByClaimRevision.bind(storageB);
    storageB.findRunByClaimRevision = async (scheduleId, rev) => {
      if (failLookupOnce) {
        failLookupOnce = false;
        throw new Error('SQLITE_BUSY: transient read error');
      }
      return origFindB(scheduleId, rev);
    };
    const aRuns: string[] = [];
    const bRuns: string[] = [];
    const schedulerA = new Scheduler({
      storage: storageA,
      clock,
      runner: { fire: async (sch) => { aRuns.push(sch.prompt); return { sessionId: '' }; } },
    });
    const schedulerB = new Scheduler({
      storage: storageB,
      clock,
      runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
    });
    try {
      await schedulerA.start();
      const created = await schedulerA.create({
        ...baseOneShot,
        expireAt: Date.UTC(2026, 5, 1, 13, 10, 0),
      });
      now = created.nextFireAt! + 1_000; // 13:01:01
      const tickA = schedulerA.tick();
      await reachedAFinish;

      // 65s later B starts and hits transient findRunByClaimRevision error -> must keep claimedRevision!
      now = Date.UTC(2026, 5, 1, 13, 2, 6);
      await schedulerB.start();
      const afterFailedStart = await h.storage.get(created.id);
      expect(afterFailedStart?.claimedRevision).toBe(1);
      expect(afterFailedStart?.nextFireAt).toBeUndefined();

      // DB recovers; B extends expireAt -> settles one-shot as expired (no second dispatch).
      const extended = await schedulerB.update(created.id, { expireAt: Date.UTC(2026, 5, 1, 13, 30, 0) });
      expect(extended.status).toBe('expired');
      expect(extended.nextFireAt).toBeUndefined();
      expect(extended.lastFiredAt).toBe(Date.UTC(2026, 5, 1, 13, 1, 1));

      releaseAFinish();
      await tickA;

      now = Date.UTC(2026, 5, 1, 13, 3, 1);
      await schedulerB.tick();
      expect(aRuns).toEqual(['once-only']);
      expect(bRuns).toEqual([]);
      expect((await h.storage.listRuns(created.id, 10)).filter((r) => r.status === 'success')).toHaveLength(1);
    } finally {
      await schedulerA.stop();
      await schedulerB.stop();
      h.close();
    }
  }
});

// 2026-12-03 review (#11999 10:00Z #6167497428), integration (real SQLite + dual production Schedulers):
// - Shortening expireAt to the past while a one-shot run is in flight must preserve the claim when
//   still running and atomically guard against the run turning terminal ('success') before the write
//   commits, so re-extending expireAt can never resurrect an already-executed one-shot.
// - Approval-guarded edits (`expected`) on a schedule with pending terminal-claim settlement must
//   merge settlement + edit into a single atomic conditional write bound to the full approved snapshot,
//   rejecting if another storage instance changes definition fields (e.g. prompt) mid-flight.
it('guards shortened expireAt against running->success transitions and preserves expected approval guards across claim settlement on SQLite', async () => {
  const baseOneShot = {
    name: 'shorten-and-approval-once',
    prompt: 'once-only',
    kind: 'cron' as const,
    cronExpr: '* * * * *',
    timezone: 'UTC',
    recurring: false,
    manual: false,
    agentKind: 'claude-code' as const,
    workspaceKind: 'project' as const,
    workingDir: '/tmp/shorten-approval',
    useWorktree: false,
    persistentSession: false,
    notify: { desktop: false, feishu: false },
  };

  // Scenario 1 (P1 #1a): A enters runner; B shortens expireAt to the past and reads run='running';
  // BEFORE B's schedule UPDATE commits, A persists run='success' and pauses before finishRunSchedule.
  // B's write must fail CAS and settle the completed one-shot with lastFiredAt; re-extending expireAt
  // must keep status='expired' and NEVER dispatch a second run.
  {
    const h = createStorageHarness();
    let now = Date.UTC(2026, 5, 1, 14, 0, 0);
    const clock = { now: () => now };
    const storageA = new DrizzleScheduleStorage(() => h.db);
    const storageB = new DrizzleScheduleStorage(() => h.db);

    let aEnteredRunner!: () => void;
    const reachedARunner = new Promise<void>((r) => { aEnteredRunner = r; });
    let releaseARunner!: () => void;
    const aRunnerGate = new Promise<void>((r) => { releaseARunner = r; });

    let aAtFinish!: () => void;
    const reachedAFinish = new Promise<void>((r) => { aAtFinish = r; });
    let releaseAFinish!: () => void;
    const aFinishGate = new Promise<void>((r) => { releaseAFinish = r; });
    let pausedAFinish = false;
    const origUpdateA = storageA.update.bind(storageA);
    storageA.update = async (id, patch, expected, mode, options) => {
      if (!pausedAFinish && patch.lastFinishedAt !== undefined) {
        pausedAFinish = true;
        aAtFinish();
        await aFinishGate;
      }
      return origUpdateA(id, patch, expected, mode, options);
    };

    let bBeforeWrite!: () => void;
    const reachedBWrite = new Promise<void>((r) => { bBeforeWrite = r; });
    let releaseBWrite!: () => void;
    const bWriteGate = new Promise<void>((r) => { releaseBWrite = r; });
    let pausedBWrite = false;
    const origUpdateB = storageB.update.bind(storageB);
    storageB.update = async (id, patch, expected, mode, options) => {
      if (!pausedBWrite && patch.expireAt !== undefined) {
        pausedBWrite = true;
        bBeforeWrite();
        await bWriteGate;
      }
      return origUpdateB(id, patch, expected, mode, options);
    };

    const aRuns: string[] = [];
    const bRuns: string[] = [];
    const schedulerA = new Scheduler({
      storage: storageA,
      clock,
      runner: {
        fire: async (sch) => {
          aRuns.push(sch.prompt);
          aEnteredRunner();
          await aRunnerGate;
          return { sessionId: '' };
        },
      },
    });
    const schedulerB = new Scheduler({
      storage: storageB,
      clock,
      runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
    });
    try {
      await schedulerA.start();
      await schedulerB.start();
      const created = await schedulerA.create({
        ...baseOneShot,
        expireAt: Date.UTC(2026, 5, 1, 14, 10, 0),
      });
      now = created.nextFireAt! + 1_000; // 14:01:01
      const tickA = schedulerA.tick();
      await reachedARunner;

      // B shortens expireAt to the past while A's run is still 'running', pausing right before UPDATE.
      const pastExpireAt = now - 5_000;
      const shortenPromise = schedulerB.update(created.id, { expireAt: pastExpireAt });
      await reachedBWrite;

      // Before B's UPDATE commits, A writes status='success' to schedule_runs and pauses before finishRunSchedule.
      releaseARunner();
      await reachedAFinish;

      // Now let B finish its shortened-deadline edit -> must settle the completed one-shot (lastFiredAt set)!
      releaseBWrite();
      const shortened = await shortenPromise;
      expect(shortened.status).toBe('expired');
      expect(shortened.nextFireAt).toBeUndefined();
      expect(shortened.lastFiredAt).toBe(Date.UTC(2026, 5, 1, 14, 1, 1));
      expect(shortened.expireAt).toBe(pastExpireAt);

      // B re-extends expireAt -> must NOT resurrect the already-consumed one-shot!
      const extended = await schedulerB.update(created.id, { expireAt: Date.UTC(2026, 5, 1, 14, 30, 0) });
      expect(extended.status).toBe('expired');
      expect(extended.nextFireAt).toBeUndefined();

      releaseAFinish();
      await tickA;

      now = Date.UTC(2026, 5, 1, 14, 2, 1);
      await schedulerB.tick();
      expect(aRuns).toEqual(['once-only']);
      expect(bRuns).toEqual([]);
      expect((await h.storage.listRuns(created.id, 10)).filter((r) => r.status === 'success')).toHaveLength(1);
    } finally {
      await schedulerA.stop();
      await schedulerB.stop();
      h.close();
    }
  }

  // Scenario 2 (P1 #1b): A is still 'running' when B commits shortened expireAt -> B preserves
  // claimedRevision (status stays 'active'); A then finishes 'success'; B re-extends expireAt ->
  // one-shot settles as expired and NEVER runs twice.
  {
    const h = createStorageHarness();
    let now = Date.UTC(2026, 5, 1, 15, 0, 0);
    const clock = { now: () => now };
    const storageA = new DrizzleScheduleStorage(() => h.db);
    const storageB = new DrizzleScheduleStorage(() => h.db);

    let aEnteredRunner!: () => void;
    const reachedARunner = new Promise<void>((r) => { aEnteredRunner = r; });
    let releaseARunner!: () => void;
    const aRunnerGate = new Promise<void>((r) => { releaseARunner = r; });

    const aRuns: string[] = [];
    const bRuns: string[] = [];
    const schedulerA = new Scheduler({
      storage: storageA,
      clock,
      runner: {
        fire: async (sch) => {
          aRuns.push(sch.prompt);
          aEnteredRunner();
          await aRunnerGate;
          return { sessionId: '' };
        },
      },
    });
    const schedulerB = new Scheduler({
      storage: storageB,
      clock,
      runner: { fire: async (sch) => { bRuns.push(sch.prompt); return { sessionId: '' }; } },
    });
    try {
      await schedulerA.start();
      await schedulerB.start();
      const created = await schedulerA.create({
        ...baseOneShot,
        expireAt: Date.UTC(2026, 5, 1, 15, 10, 0),
      });
      now = created.nextFireAt! + 1_000; // 15:01:01
      const tickA = schedulerA.tick();
      await reachedARunner;

      const shortened = await schedulerB.update(created.id, { expireAt: now - 5_000 });
      expect(shortened.status).toBe('active');
      expect(shortened.claimedRevision).toBe(1);
      expect(shortened.expireAt).toBe(now - 5_000);

      releaseARunner();
      await tickA;

      const settled = await h.storage.get(created.id);
      expect(settled?.status).toBe('expired');
      expect(settled?.lastFiredAt).toBe(Date.UTC(2026, 5, 1, 15, 1, 1));

      const extended = await schedulerB.update(created.id, { expireAt: Date.UTC(2026, 5, 1, 15, 30, 0) });
      expect(extended.status).toBe('expired');
      expect(extended.nextFireAt).toBeUndefined();

      now = Date.UTC(2026, 5, 1, 15, 2, 1);
      await schedulerB.tick();
      expect(aRuns).toEqual(['once-only']);
      expect(bRuns).toEqual([]);
      expect((await h.storage.listRuns(created.id, 10)).filter((r) => r.status === 'success')).toHaveLength(1);
    } finally {
      await schedulerA.stop();
      await schedulerB.stop();
      h.close();
    }
  }

  // Scenario 3 (P1 #2): Approval-guarded updateFromCurrent (`expected`) on a schedule with pending
  // terminal-claim settlement must reject if another storage instance modifies prompt mid-flight
  // (never overwriting the newer prompt), and must commit settlement + edit atomically in one write
  // when the approved snapshot still matches.
  {
    const h = createStorageHarness();
    let now = Date.UTC(2026, 5, 1, 16, 0, 0);
    const clock = { now: () => now };
    const storageA = new DrizzleScheduleStorage(() => h.db);
    const storageB = new DrizzleScheduleStorage(() => h.db);
    const storageC = new DrizzleScheduleStorage(() => h.db);

    let aAtFinish!: () => void;
    const reachedAFinish = new Promise<void>((r) => { aAtFinish = r; });
    let releaseAFinish!: () => void;
    const aFinishGate = new Promise<void>((r) => { releaseAFinish = r; });
    let pausedAFinish = false;
    const origUpdateA = storageA.update.bind(storageA);
    storageA.update = async (id, patch, expected, mode, options) => {
      if (!pausedAFinish && patch.lastFinishedAt !== undefined) {
        pausedAFinish = true;
        aAtFinish();
        await aFinishGate;
      }
      return origUpdateA(id, patch, expected, mode, options);
    };

    const schedulerA = new Scheduler({
      storage: storageA,
      clock,
      runner: { fire: async () => ({ sessionId: '' }) },
    });
    const schedulerB = new Scheduler({
      storage: storageB,
      clock,
      runner: { fire: async () => ({ sessionId: '' }) },
    });
    try {
      await schedulerA.start();
      await schedulerB.start();
      const created = await schedulerA.create({
        ...baseOneShot,
        expireAt: Date.UTC(2026, 5, 1, 16, 10, 0),
      });
      now = created.nextFireAt! + 1_000; // 16:01:01
      const tickA = schedulerA.tick();
      await reachedAFinish;

      // Capture approved snapshot while A's success run is persisted but schedule is unsettled.
      const approved = (await schedulerB.get(created.id))!;
      expect(approved.claimedRevision).toBe(1);
      expect(approved.prompt).toBe('once-only');

      // Intercept storageB right before its first update (after approval guard passed on initial read)
      // and mutate prompt via another storage instance C without bumping updatedAt or scheduleRevision.
      let injectedPromptChange = false;
      let bUpdateCalls = 0;
      const origUpdateB = storageB.update.bind(storageB);
      storageB.update = async (id, patch, expected, mode, options) => {
        bUpdateCalls += 1;
        if (!injectedPromptChange) {
          injectedPromptChange = true;
          await storageC.update(id, { prompt: 'edited-by-other-instance' });
        }
        return origUpdateB(id, patch, expected, mode, options);
      };

      await expect(
        schedulerB.updateFromCurrent(
          created.id,
          async () => ({ prompt: 'stale-approved-prompt', expireAt: Date.UTC(2026, 5, 1, 16, 30, 0) }),
          approved,
        ),
      ).rejects.toThrow('Schedule changed; refresh before executing the approved action');

      const afterReject = await h.storage.get(created.id);
      expect(afterReject?.prompt).toBe('edited-by-other-instance');

      // Re-approving with the fresh snapshot must settle + apply edit in ONE atomic write!
      bUpdateCalls = 0;
      const freshApproved = (await schedulerB.get(created.id))!;
      const applied = await schedulerB.updateFromCurrent(
        created.id,
        async () => ({ expireAt: Date.UTC(2026, 5, 1, 16, 30, 0) }),
        freshApproved,
      );
      expect(bUpdateCalls).toBe(1);
      expect(applied.status).toBe('expired');
      expect(applied.lastFiredAt).toBe(Date.UTC(2026, 5, 1, 16, 1, 1));
      expect(applied.prompt).toBe('edited-by-other-instance');
      expect(applied.expireAt).toBe(Date.UTC(2026, 5, 1, 16, 30, 0));

      releaseAFinish();
      await tickA;
    } finally {
      await schedulerA.stop();
      await schedulerB.stop();
      h.close();
    }
  }
});

// 2026-12-03 review (#11999 10:30Z #6167985244), integration (real SQLite + production Scheduler):
// - matchDefinition must use fastModeToStorage (0/1/2) so 'ultrafast' approvals succeed and a
//   same-millisecond downgrade ('ultrafast' -> true) by another storage instance rejects stale approval.
// - Disabled preRunHook rows ({ command: '', timeoutMs: 1500 }) and legacy non-canonical JSON must
//   compare using the same normalization rules as scheduleToCamel so untouched approved rows succeed.
// - updateUnlocked and resumeUnlocked must throw an explicit error instead of looping infinitely
//   when a conditional write persistently rejects an unchanged snapshot.
it('matches fastModeToStorage, disabled preRunHook, full definition round-trip, and bounds stuck approval retries on SQLite', async () => {
  const baseDef = {
    name: 'approval-roundtrip',
    prompt: 'check build',
    kind: 'cron' as const,
    cronExpr: '0 * * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    agentKind: 'codex' as const,
    workspaceKind: 'project' as const,
    workingDir: '/tmp/approval-roundtrip',
    useWorktree: false,
    persistentSession: false,
    notify: { desktop: false, feishu: false },
  };

  // 1. P1: 'ultrafast' (stored as 2) approval succeeds on updateFromCurrent & resume;
  //    same-millisecond downgrade to fast (stored as 1) rejects stale 'ultrafast' approval.
  {
    const h = createStorageHarness();
    const now = Date.UTC(2026, 5, 1, 17, 0, 0);
    const clock = { now: () => now };
    const storageA = new DrizzleScheduleStorage(() => h.db);
    const storageB = new DrizzleScheduleStorage(() => h.db);
    let aUpdateCalls = 0;
    const origUpdateA = storageA.update.bind(storageA);
    storageA.update = async (...args) => {
      aUpdateCalls += 1;
      if (aUpdateCalls > 6) throw new Error('infinite retry guard tripped in test');
      return origUpdateA(...args);
    };
    const schedulerA = new Scheduler({
      storage: storageA,
      clock,
      runner: { fire: async () => ({ sessionId: '' }) },
    });
    try {
      await schedulerA.start();
      const created = await schedulerA.create({
        ...baseDef,
        fastMode: 'ultrafast',
      });
      expect(created.fastMode).toBe('ultrafast');
      expect((h.sqlite.prepare('SELECT fast_mode FROM schedules WHERE id = ?').get(created.id) as { fast_mode: number }).fast_mode).toBe(2);

      // Valid untouched 'ultrafast' approval must succeed in a single write.
      aUpdateCalls = 0;
      const approved = (await schedulerA.get(created.id))!;
      const renamed = await schedulerA.updateFromCurrent(
        created.id,
        async () => ({ name: 'ultrafast-approved' }),
        approved,
      );
      expect(aUpdateCalls).toBe(1);
      expect(renamed.name).toBe('ultrafast-approved');
      expect(renamed.fastMode).toBe('ultrafast');

      // Approved resume on 'ultrafast' must also succeed in a single write.
      await schedulerA.pause(created.id);
      aUpdateCalls = 0;
      const approvedPaused = (await schedulerA.get(created.id))!;
      const resumed = await schedulerA.resume(created.id, approvedPaused);
      expect(aUpdateCalls).toBe(1);
      expect(resumed.status).toBe('active');
      expect(resumed.fastMode).toBe('ultrafast');

      // Cross-instance same-millisecond downgrade 'ultrafast' -> true (same updatedAt, same scheduleRevision):
      // stale 'ultrafast' approval must be REJECTED and must NOT rename the schedule.
      const staleUltraApproved = (await schedulerA.get(created.id))!;
      let downgradedOnce = false;
      storageA.update = async (...args) => {
        if (!downgradedOnce) {
          downgradedOnce = true;
          await storageB.update(created.id, { fastMode: true });
        }
        return origUpdateA(...args);
      };
      await expect(
        schedulerA.updateFromCurrent(
          created.id,
          async () => ({ name: 'stale-rename-should-fail' }),
          staleUltraApproved,
        ),
      ).rejects.toThrow('Schedule changed; refresh before executing the approved action');

      const afterReject = await h.storage.get(created.id);
      expect(afterReject?.name).toBe('ultrafast-approved');
      expect(afterReject?.fastMode).toBe(true);
    } finally {
      await schedulerA.stop();
      h.close();
    }
  }

  // 2. P2a: Disabled preRunHook ({ command: '', timeoutMs: 1500 }) + full definition fields +
  //    legacy non-canonical JSON round-trip all pass approved updateFromCurrent & resume.
  {
    const h = createStorageHarness();
    const now = Date.UTC(2026, 5, 1, 18, 0, 0);
    const clock = { now: () => now };
    const storageA = new DrizzleScheduleStorage(() => h.db);
    let aUpdateCalls = 0;
    const origUpdateA = storageA.update.bind(storageA);
    storageA.update = async (...args) => {
      aUpdateCalls += 1;
      if (aUpdateCalls > 6) throw new Error('infinite retry guard tripped in test');
      return origUpdateA(...args);
    };
    const schedulerA = new Scheduler({
      storage: storageA,
      clock,
      resolvePreRunPlugin: (pluginId) => pluginId,
      runner: { fire: async () => ({ sessionId: '' }) },
    });
    try {
      await schedulerA.start();
      const disabledHook = await schedulerA.create({
        ...baseDef,
        name: 'disabled-hook-task',
        preRunHook: { command: '', timeoutMs: 1500 },
      });
      const rawHookRow = h.sqlite
        .prepare('SELECT pre_run_hook_command, pre_run_hook_timeout_ms FROM schedules WHERE id = ?')
        .get(disabledHook.id) as { pre_run_hook_command: string | null; pre_run_hook_timeout_ms: number | null };
      expect(rawHookRow.pre_run_hook_command).toBe('');
      expect(rawHookRow.pre_run_hook_timeout_ms).toBe(1500);
      expect(disabledHook.preRunHook).toBeUndefined();

      aUpdateCalls = 0;
      const approvedHook = (await schedulerA.get(disabledHook.id))!;
      const updatedHook = await schedulerA.updateFromCurrent(
        disabledHook.id,
        async () => ({ name: 'disabled-hook-renamed' }),
        approvedHook,
      );
      expect(aUpdateCalls).toBe(1);
      expect(updatedHook.name).toBe('disabled-hook-renamed');

      // Richly populated schedule covering every definition field + legacy non-canonical webhook JSON.
      const rich = await schedulerA.create({
        ...baseDef,
        name: 'rich-def',
        prompt: 'full fields',
        cronExpr: '*/15 * * * *',
        intervalMs: 900_000,
        timezone: 'Asia/Shanghai',
        expireAt: now + 86_400_000,
        fastMode: 'ultrafast',
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'high',
        modelGroup: 'default-group',
        agentDeviceId: 'dev-1',
        modelAgentKind: 'codex',
        modelAgentDeviceId: 'dev-2',
        useWorktree: true,
        persistentSession: true,
        silentWhenIdle: true,
        preRunHook: { command: 'echo ok', timeoutMs: 2500 },
        preRunPlugin: { pluginId: 'plug-1', onFailure: 'skip' },
        webhookTrigger: { events: ['push'] },
        notify: { desktop: true, feishu: true, wecomGroup: true },
      });
      // Inject legacy non-canonical JSON (empty events array) while domain value matches scheduleToCamel.
      h.sqlite
        .prepare(`UPDATE schedules SET webhook_trigger = '{"events":[],"endpointId":"ep-legacy"}' WHERE id = ?`)
        .run(rich.id);

      aUpdateCalls = 0;
      const approvedRich = (await schedulerA.get(rich.id))!;
      const updatedRich = await schedulerA.updateFromCurrent(
        rich.id,
        async () => ({ name: 'rich-def-approved' }),
        approvedRich,
      );
      expect(updatedRich.name).toBe('rich-def-approved');
      expect(updatedRich.fastMode).toBe('ultrafast');
      expect(updatedRich.preRunHook).toEqual({ command: 'echo ok', timeoutMs: 2500 });
      expect(updatedRich.preRunPlugin).toEqual({ pluginId: 'plug-1', onFailure: 'skip' });
      expect(updatedRich.notify).toEqual({ desktop: true, feishu: true, wecomGroup: true });

      // Also verify PR-triggered + script executionMode round-trip approval.
      const prScript = await schedulerA.create({
        ...baseDef,
        name: 'pr-script-def',
        executionMode: 'script',
        scriptConfig: { command: 'echo hi', capabilities: ['feishu.read'], timeoutMs: 5000 },
        prTrigger: { url: 'https://github.com/makecindy/cindy/pull/1', change: 'any' },
      });
      aUpdateCalls = 0;
      const approvedPrScript = (await schedulerA.get(prScript.id))!;
      const updatedPrScript = await schedulerA.updateFromCurrent(
        prScript.id,
        async () => ({ name: 'pr-script-approved' }),
        approvedPrScript,
      );
      expect(aUpdateCalls).toBe(1);
      expect(updatedPrScript.name).toBe('pr-script-approved');
      expect(updatedPrScript.scriptConfig).toEqual({ command: 'echo hi', capabilities: ['feishu.read'], timeoutMs: 5000 });
      expect(updatedPrScript.prTrigger).toEqual({ url: 'https://github.com/makecindy/cindy/pull/1', change: 'any' });
    } finally {
      await schedulerA.stop();
      h.close();
    }
  }

  // 3. P2b: Persistently failing conditional write on an unchanged snapshot throws an explicit error
  //    in both update() and resume() instead of retrying infinitely.
  {
    const h = createStorageHarness();
    const now = Date.UTC(2026, 5, 1, 19, 0, 0);
    const clock = { now: () => now };
    const storageA = new DrizzleScheduleStorage(() => h.db);
    const schedulerA = new Scheduler({
      storage: storageA,
      clock,
      runner: { fire: async () => ({ sessionId: '' }) },
    });
    try {
      await schedulerA.start();
      const created = await schedulerA.create({ ...baseDef, name: 'stuck-guard' });
      await schedulerA.pause(created.id);
      const approved = (await schedulerA.get(created.id))!;

      const updateSpy = vi.spyOn(storageA, 'update').mockResolvedValue(null);
      await expect(
        schedulerA.update(created.id, { name: 'never-persists' }, approved),
      ).rejects.toThrow(/conditional write rejected an unchanged snapshot/);
      expect(updateSpy).toHaveBeenCalledTimes(1);

      updateSpy.mockClear();
      await expect(
        schedulerA.resume(created.id, approved),
      ).rejects.toThrow(/conditional write rejected an unchanged snapshot/);
      expect(updateSpy).toHaveBeenCalledTimes(1);
    } finally {
      await schedulerA.stop();
      h.close();
    }
  }
});
