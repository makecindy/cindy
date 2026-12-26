import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { Scheduler, type Schedule, type ScheduleRun } from '@cindy/maker-scheduler';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy';
import {
  createDbTransportError,
  DB_TRANSPORT_NOT_SENT,
  DB_TRANSPORT_OUTCOME_UNKNOWN,
  type DbTransport,
} from '../../localDb/client/DbTransport';
import { DrizzleScheduleStorage, type SchedulerDrizzleDb } from '../storage';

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
      expire_at INTEGER,
      lifecycle TEXT NOT NULL DEFAULT 'oneshot',
      resident_config TEXT,
      resident_lease TEXT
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

interface DbCall {
  op: string;
  sql: string;
  params: unknown[];
}

interface FailRule {
  fired: boolean;
  match: (call: DbCall, history: DbCall[]) => boolean;
  error: Error;
}

function createOverloadHarness() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  for (const statement of SCHEDULER_DDL) sqlite.exec(statement);
  const calls: DbCall[] = [];
  const rules: FailRule[] = [];
  const transport = {
    async send(op: string, args?: unknown) {
      const { sql = '', params = [] } = (args ?? {}) as { sql?: string; params?: unknown[] };
      const call: DbCall = { op, sql, params };
      const history = calls.slice();
      calls.push(call);
      const rule = rules.find((candidate) => !candidate.fired && candidate.match(call, history));
      if (rule) {
        rule.fired = true;
        throw rule.error;
      }
      const statement = sqlite.prepare(sql);
      if (op === 'rawAll') return statement.raw().all(...params);
      if (op === 'rawGet') return statement.raw().get(...params);
      if (op === 'run' || op === 'exec') return statement.run(...params);
      throw new Error(`unexpected db op: ${op}`);
    },
    on() {},
    onVecStatus() {},
    onTerminated() {},
    async close() {},
  } as unknown as DbTransport;
  const db = createDrizzleProxy(transport) as unknown as SchedulerDrizzleDb;
  const broadcast = vi.fn();
  const storage = new DrizzleScheduleStorage(() => db, broadcast);
  const failNext = (match: FailRule['match'], error: Error = overloadError()): FailRule => {
    const rule: FailRule = { fired: false, match, error };
    rules.push(rule);
    return rule;
  };
  return { sqlite, db, storage, calls, rules, failNext, close: () => sqlite.close() };
}

function overloadError(
  code: typeof DB_TRANSPORT_NOT_SENT | typeof DB_TRANSPORT_OUTCOME_UNKNOWN = DB_TRANSPORT_NOT_SENT,
  message = 'db worker RPC queue overloaded: op="rawAll" inFlight=64 queued=0 backgroundInFlight=0 backgroundQueued=0',
): Error {
  return createDbTransportError(code, message);
}

const normalizeSql = (sql: string) => sql.replace(/\s+/g, ' ').trim().toLowerCase();

const isGetSchedule = (call: DbCall) =>
  call.op === 'rawAll' &&
  normalizeSql(call.sql).startsWith('select ') &&
  normalizeSql(call.sql).includes('from "schedules" left join "sessions"');

const isUpdateScheduleWithExpected = (call: DbCall) => {
  const sql = normalizeSql(call.sql);
  return call.op === 'rawAll' && sql.startsWith('update "schedules" set ') && sql.includes(' returning ');
};

const isInsertScheduleRun = (call: DbCall) =>
  call.op === 'run' && normalizeSql(call.sql).startsWith('insert into "schedule_runs"');

const isUpdateScheduleRun = (call: DbCall) =>
  call.op === 'run' && normalizeSql(call.sql).startsWith('update "schedule_runs" set ');

const isSelectScheduleRun = (call: DbCall) =>
  call.op === 'rawAll' &&
  normalizeSql(call.sql).startsWith('select ') &&
  normalizeSql(call.sql).includes('from "schedule_runs" where ');

const isInsertRunVerifyRead = (call: DbCall, history: DbCall[]) =>
  isSelectScheduleRun(call) &&
  history.some((entry) => isInsertScheduleRun(entry)) &&
  !history.some((entry) => isUpdateScheduleRun(entry));

const isUpdateRunVerifyRead = (call: DbCall, history: DbCall[]) =>
  isSelectScheduleRun(call) && history.some((entry) => isUpdateScheduleRun(entry));

const isSessionsUpdatedAt = (call: DbCall) =>
  call.op === 'run' && normalizeSql(call.sql).startsWith('update "sessions" set "updated_at"');

const plannedAt = Date.UTC(2026, 0, 1, 0, 1, 0);
const startNow = plannedAt - 60_000;

function seedScheduledRun(harness: ReturnType<typeof createOverloadHarness>, sessionId = 'sess-run') {
  harness.sqlite.prepare(
    `INSERT INTO sessions (id, title, source, agent_kind, status, created_at, updated_at)
     VALUES (?, 'Task', 'desktop', 'claude-code', 'active', ?, ?)`,
  ).run(sessionId, startNow, startNow);
  return harness.storage.insert(baseSchedule({
    createdAt: startNow,
    updatedAt: startNow,
    nextFireAt: plannedAt,
    cronExpr: '* * * * *',
    timezone: 'UTC',
  }));
}

async function runScheduledTick(
  installInjection?: (harness: ReturnType<typeof createOverloadHarness>) => FailRule,
) {
  const harness = createOverloadHarness();
  try {
    await seedScheduledRun(harness);
    let now = startNow;
    const scheduler = new Scheduler({
      storage: harness.storage,
      runner: { fire: async () => ({ sessionId: 'sess-run', resultText: 'done' }) },
      clock: { now: () => now },
      tickIntervalMs: 60_000_000,
      suspendGapMs: 0,
    });
    await scheduler.start();
    const rule = installInjection?.(harness);
    now = plannedAt;
    await scheduler.tick();
    await scheduler.stop();
    const runs = harness.sqlite.prepare(
      'SELECT id, schedule_id, session_id, status, error_msg, finished_at, read_at FROM schedule_runs',
    ).all() as Array<Record<string, unknown>>;
    const schedule = harness.sqlite.prepare(
      'SELECT status, next_fire_at FROM schedules WHERE id = ?',
    ).get('sch-1') as { status: string; next_fire_at: number | null };
    const session = harness.sqlite.prepare(
      'SELECT updated_at FROM sessions WHERE id = ?',
    ).get('sess-run') as { updated_at: number };
    return { harness, rule, runs, schedule, session };
  } catch (error) {
    harness.close();
    throw error;
  }
}

describe('DrizzleScheduleStorage queue overload retries', () => {
  it('completes a scheduled run normally without injected overloads', async () => {
    const { harness, runs, schedule, session } = await runScheduledTick();
    try {
      expect(runs).toEqual([expect.objectContaining({
        schedule_id: 'sch-1',
        session_id: 'sess-run',
        status: 'success',
        error_msg: null,
        finished_at: plannedAt,
      })]);
      expect(schedule).toEqual({ status: 'active', next_fire_at: plannedAt + 60_000 });
      expect(session.updated_at).toBe(plannedAt);
    } finally {
      harness.close();
    }
  });

  const injectionPoints: Array<[string, FailRule['match'], (call: DbCall) => boolean]> = [
    ['get', isGetSchedule, isGetSchedule],
    ['update with expected', isUpdateScheduleWithExpected, isUpdateScheduleWithExpected],
    ['insertRun insert', isInsertScheduleRun, isInsertScheduleRun],
    ['insertRun verify read', isInsertRunVerifyRead, isSelectScheduleRun],
    ['updateRun terminal write', isUpdateScheduleRun, isUpdateScheduleRun],
    ['updateRun verify read', isUpdateRunVerifyRead, isSelectScheduleRun],
    ['sessions.updatedAt update', isSessionsUpdatedAt, isSessionsUpdatedAt],
  ];

  it.each(injectionPoints)(
    'completes a scheduled run after one recoverable queue overload at %s',
    async (_point, match, countMatch) => {
      const { harness, rule, runs, schedule, session } = await runScheduledTick((current) => current.failNext(match));
      try {
        expect(rule?.fired).toBe(true);
        expect(harness.calls.filter(countMatch).length).toBeGreaterThanOrEqual(2);
        expect(runs).toEqual([expect.objectContaining({
          schedule_id: 'sch-1',
          session_id: 'sess-run',
          status: 'success',
          error_msg: null,
          finished_at: plannedAt,
        })]);
        expect(schedule).toEqual({ status: 'active', next_fire_at: plannedAt + 60_000 });
        expect(session.updated_at).toBe(plannedAt);
      } finally {
        harness.close();
      }
    },
  );

  it('pause during the claim-read retry window does not insert an extra run', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const harness = createOverloadHarness();
    try {
      await seedScheduledRun(harness);
      let now = startNow;
      const scheduler = new Scheduler({
        storage: harness.storage,
        runner: { fire: async () => ({ sessionId: 'sess-run', resultText: 'done' }) },
        clock: { now: () => now },
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
      });
      await scheduler.start();
      const rule = harness.failNext(isGetSchedule);
      const insertRun = vi.spyOn(harness.storage, 'insertRun');
      now = plannedAt;
      const tick = scheduler.tick();
      for (let i = 0; i < 50 && !rule.fired; i += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(rule.fired).toBe(true);

      let pauseSettled = false;
      const pause = scheduler.pause('sch-1').then(() => { pauseSettled = true; });
      await vi.advanceTimersByTimeAsync(0);
      const settledBeforeRetry = pauseSettled;
      await vi.advanceTimersByTimeAsync(200);
      await pause;
      await tick;
      expect(settledBeforeRetry).toBe(false);
      expect(insertRun).not.toHaveBeenCalled();
      expect(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get()).toEqual({ n: 0 });
      expect(harness.sqlite.prepare('SELECT status FROM schedules WHERE id = ?').get('sch-1')).toEqual({ status: 'paused' });
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
      harness.close();
    }
  });

  it('delete during the claim-read retry window waits for the prewarm fire and leaves zero runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const harness = createOverloadHarness();
    try {
      await seedScheduledRun(harness);
      let now = startNow;
      const scheduler = new Scheduler({
        storage: harness.storage,
        runner: { fire: async () => ({ sessionId: 'sess-run', resultText: 'done' }) },
        clock: { now: () => now },
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
      });
      await scheduler.start();
      const rule = harness.failNext(isGetSchedule);
      const insertRun = vi.spyOn(harness.storage, 'insertRun');
      now = plannedAt;
      const tick = scheduler.tick();
      for (let i = 0; i < 50 && !rule.fired; i += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(rule.fired).toBe(true);

      let deleteSettled = false;
      const del = scheduler.delete('sch-1').then(() => { deleteSettled = true; });
      await vi.advanceTimersByTimeAsync(0);
      const settledBeforeRetry = deleteSettled;
      await vi.advanceTimersByTimeAsync(200);
      await del;
      await tick;
      expect(settledBeforeRetry).toBe(false);
      expect(insertRun).not.toHaveBeenCalled();
      expect(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get()).toEqual({ n: 0 });
      expect(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM schedules').get()).toEqual({ n: 0 });
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
      harness.close();
    }
  });

  it('cascades schedule_runs to zero when a schedule is deleted with foreign keys enabled', async () => {
    const harness = createOverloadHarness();
    try {
      await harness.storage.insert(baseSchedule());
      await harness.storage.insertRun({
        id: 'run-1', scheduleId: 'sch-1', firedAt: 1, status: 'success',
      });
      expect(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get()).toEqual({ n: 1 });
      await harness.storage.delete('sch-1');
      expect(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get()).toEqual({ n: 0 });
    } finally {
      harness.close();
    }
  });

  it('does not retry updates without an expected guard', async () => {
    const harness = createOverloadHarness();
    try {
      await harness.storage.insert(baseSchedule());
      harness.calls.length = 0;
      const rule = harness.failNext(isUpdateScheduleWithExpected);
      await expect(harness.storage.update('sch-1', { name: 'renamed' })).rejects.toMatchObject({
        code: DB_TRANSPORT_NOT_SENT,
      });
      expect(rule.fired).toBe(true);
      expect(harness.calls.filter(isUpdateScheduleWithExpected)).toHaveLength(1);
      expect(harness.sqlite.prepare('SELECT name FROM schedules WHERE id = ?').get('sch-1')).toEqual({
        name: 'daily standup',
      });
    } finally {
      harness.close();
    }
  });

  const nonTerminalUpdateRunPatches: Array<[string, Partial<ScheduleRun>]> = [
    ['sessionId binding', { sessionId: 'sess-run' }],
    ['readAt edit', { readAt: 123 }],
    ['non-terminal status', { status: 'running' }],
  ];

  it.each(nonTerminalUpdateRunPatches)(
    'does not retry non-terminal updateRun patch (%s)',
    async (_label, patch) => {
      const harness = createOverloadHarness();
      try {
        await seedScheduledRun(harness);
        await harness.storage.insertRun({
          id: 'run-1', scheduleId: 'sch-1', firedAt: 1, status: 'running',
        });
        harness.calls.length = 0;
        const rule = harness.failNext(isUpdateScheduleRun);
        await expect(harness.storage.updateRun('run-1', patch)).rejects.toMatchObject({
          code: DB_TRANSPORT_NOT_SENT,
        });
        expect(rule.fired).toBe(true);
        expect(harness.calls.filter(isUpdateScheduleRun)).toHaveLength(1);
        expect(harness.sqlite.prepare('SELECT session_id, read_at, status FROM schedule_runs WHERE id = ?').get('run-1')).toEqual({
          session_id: null,
          read_at: null,
          status: 'running',
        });
      } finally {
        harness.close();
      }
    },
  );

  it.each([
    ['outcome unknown with the overload message', overloadError(DB_TRANSPORT_OUTCOME_UNKNOWN)],
    ['closed transport', createDbTransportError(DB_TRANSPORT_NOT_SENT, 'db worker transport is closed')],
    ['other not-sent message', createDbTransportError(DB_TRANSPORT_NOT_SENT, 'RPC queue timeout: op="rawAll"')],
  ])('does not retry %s', async (_label, error) => {
    const harness = createOverloadHarness();
    try {
      await harness.storage.insert(baseSchedule());
      harness.calls.length = 0;
      const rule = harness.failNext(isGetSchedule, error);
      await expect(harness.storage.get('sch-1')).rejects.toBe(error);
      expect(rule.fired).toBe(true);
      expect(harness.calls.filter(isGetSchedule)).toHaveLength(1);
    } finally {
      harness.close();
    }
  });

  it('does not retry an error thrown by admitWrite', async () => {
    const harness = createOverloadHarness();
    try {
      await harness.storage.insert(baseSchedule());
      const admissionError = overloadError(DB_TRANSPORT_NOT_SENT, 'db worker RPC queue overloaded: admission denied');
      const assertWrite = vi.fn(() => { throw admissionError; });
      const storage = new DrizzleScheduleStorage(() => harness.db, () => {}, undefined, assertWrite);
      await expect(storage.insertRun({
        id: 'run-denied', scheduleId: 'sch-1', firedAt: 1, status: 'running',
      })).rejects.toBe(admissionError);
      expect(assertWrite).toHaveBeenCalledTimes(1);
      expect(harness.calls.filter(isInsertScheduleRun)).toHaveLength(0);
      expect(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get()).toEqual({ n: 0 });
    } finally {
      harness.close();
    }
  });

  it('reuses the original db handle and revalidates write admission before retrying a write', async () => {
    const harness = createOverloadHarness();
    try {
      await harness.storage.insert(baseSchedule());
      const assertWrite = vi.fn();
      const getDb = vi.fn(() => harness.db);
      const storage = new DrizzleScheduleStorage(() => getDb(), () => {}, undefined, assertWrite);
      assertWrite.mockClear();
      getDb.mockClear();
      const rule = harness.failNext(isInsertScheduleRun);
      await expect(storage.insertRun({
        id: 'run-1', scheduleId: 'sch-1', firedAt: 1, status: 'running',
      })).resolves.toMatchObject({ id: 'run-1', status: 'running' });
      expect(rule.fired).toBe(true);
      expect(assertWrite).toHaveBeenCalledTimes(2);
      expect(getDb).toHaveBeenCalledTimes(1);
      expect(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get()).toEqual({ n: 1 });
    } finally {
      harness.close();
    }
  });

  it('retries after 100ms and 400ms and succeeds on the third attempt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const harness = createOverloadHarness();
    try {
      await harness.storage.insert(baseSchedule());
      harness.calls.length = 0;
      const first = harness.failNext(isGetSchedule);
      const second = harness.failNext(isGetSchedule);
      const outcome = harness.storage.get('sch-1').then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      );
      const getCalls = () => harness.calls.filter(isGetSchedule).length;
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      expect(first.fired).toBe(true);
      expect(getCalls()).toBe(1);
      await vi.advanceTimersByTimeAsync(99);
      expect(getCalls()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(second.fired).toBe(true);
      expect(getCalls()).toBe(2);
      await vi.advanceTimersByTimeAsync(399);
      expect(getCalls()).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      const result = await outcome;
      expect(result).toMatchObject({ ok: true, value: { id: 'sch-1' } });
      expect(getCalls()).toBe(3);
    } finally {
      vi.useRealTimers();
      harness.close();
    }
  });

  async function waitForRule(rule: FailRule): Promise<void> {
    for (let i = 0; i < 500 && !rule.fired; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(rule.fired).toBe(true);
  }

  it('pause during a manual runNow insert retry waits and cancels dispatch before the task runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const harness = createOverloadHarness();
    try {
      await seedScheduledRun(harness);
      const fire = vi.fn(async () => ({ sessionId: 'sess-run', resultText: 'done' }));
      const scheduler = new Scheduler({
        storage: harness.storage,
        runner: { fire },
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
      });
      await scheduler.start();
      const rule = harness.failNext(isInsertScheduleRun);
      const runNow = scheduler.runNow('sch-1').then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      );
      for (let i = 0; i < 100 && !rule.fired; i += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(rule.fired).toBe(true);
      let pauseSettled = false;
      const pausing = scheduler.pause('sch-1').then((value) => {
        pauseSettled = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(0);
      const settledBeforeRetry = pauseSettled;
      await vi.advanceTimersByTimeAsync(150);
      const paused = await pausing;
      expect(settledBeforeRetry).toBe(false);
      expect(paused.status).toBe('paused');
      const result = await runNow;
      expect(result.ok).toBe(false);
      expect(fire).not.toHaveBeenCalled();
      expect(harness.sqlite.prepare('SELECT status FROM schedule_runs').all()).toEqual([
        { status: 'aborted' },
      ]);
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
      harness.close();
    }
  });

  it('pause during a webhook dispatch get retry defers instead of running the paused schedule', async () => {
    const harness = createOverloadHarness();
    try {
      await seedScheduledRun(harness);
      const fire = vi.fn(async () => ({ sessionId: 'sess-run', resultText: 'done' }));
      const scheduler = new Scheduler({
        storage: harness.storage,
        runner: { fire },
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
      });
      await scheduler.start();
      const rule = harness.failNext(isGetSchedule);
      const webhook = { events: [{ deliveryId: 'd1', event: 'issues', receivedAt: 1 }], omitted: 0 };
      const dispatch = scheduler.dispatchEvent('sch-1', { kind: 'webhook', webhook });
      await waitForRule(rule);
      const paused = await scheduler.pause('sch-1');
      expect(paused.status).toBe('paused');
      await expect(dispatch).resolves.toMatchObject({ deferred: true });
      expect(fire).not.toHaveBeenCalled();
      expect(harness.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get()).toEqual({ n: 0 });
      await scheduler.stop();
    } finally {
      harness.close();
    }
  });

  it('stops after two retries and surfaces a third queue overload', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const harness = createOverloadHarness();
    try {
      await harness.storage.insert(baseSchedule());
      harness.calls.length = 0;
      const first = harness.failNext(isGetSchedule);
      const second = harness.failNext(isGetSchedule);
      const third = harness.failNext(isGetSchedule);
      const outcome = harness.storage.get('sch-1').then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      );
      const getCalls = () => harness.calls.filter(isGetSchedule).length;
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(400);
      const result = await outcome;
      expect(first.fired).toBe(true);
      expect(second.fired).toBe(true);
      expect(third.fired).toBe(true);
      expect(getCalls()).toBe(3);
      expect(result).toMatchObject({ ok: false, error: { code: DB_TRANSPORT_NOT_SENT } });
    } finally {
      vi.useRealTimers();
      harness.close();
    }
  });

});
