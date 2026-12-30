import type Database from 'better-sqlite3';
import { is } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { Scheduler, type CreateScheduleInput } from '@cindy/maker-scheduler';
import { GoalController } from '../../../desktop/src/main/goal-host/controller.js';
import { GoalStorage } from '../../../desktop/src/main/goal-host/storage.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createScheduleOperations, pauseSchedule, settleMovedSchedule } from '../../../desktop/src/main/maker-ipc/scheduleOperationsCore.js';
import { readTaskMoveStateSafely } from '../../../desktop/src/main/task-migration/moveFence.js';
import { DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/storage.js';
import type { TaskBindingOwners } from '../agent/wave4/taskBindingsCore.js';

export function createBindingTables(raw: Database.Database) {
  for (const table of Object.values(schema)) {
    if (!is(table, SQLiteTable)) continue;
    const { name, columns } = getTableConfig(table);
    if (!/^schedule|^session_goals$/.test(name)) continue;
    raw.exec('CREATE TABLE IF NOT EXISTS "' + name + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType() +
      (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  }
}

export interface SeededBindings { weekly: string; once: string; idle: string; pendingFireAt: number }

export function createTestBindingOwners(raw: Database.Database, log: string[]): TaskBindingOwners & {
  edit(id: string, name: string): Promise<void>;
  editGoal(sessionId: string, objective: string): Promise<void>;
  resumeThenPauseGoal(sessionId: string): Promise<void>;
  add(sessionId: string, name: string, extra?: Partial<CreateScheduleInput>): Promise<string>;
  drop(id: string): Promise<void>;
  tick(at: number): Promise<void>;
  dispose(): Promise<void>; seed(sessionId: string): Promise<SeededBindings>;
} {
  createBindingTables(raw);
  const db = drizzle(raw, { schema });
  const storage = new DrizzleScheduleStorage(() => db as never, () => {});
  const clock = { at: Date.now(), now: () => clock.at };
  const scheduler = new Scheduler({
    storage, tickIntervalMs: 3_600_000, clock,
    runner: { fire: async (schedule: { id: string; targetSessionId?: string }) => {
      const fenced = schedule.targetSessionId ? readTaskMoveStateSafely(schedule.targetSessionId) : null;
      log.push((fenced ? 'blocked:' : 'fire:') + schedule.id);
      throw new Error('scheduled run recorded by the test');
    } },
  } as never);
  const services = { scheduler, storage, broadcast() {} };
  const goalStorage = new GoalStorage(() => db as never);
  const goals = new GoalController({
    storage: goalStorage, getSession: () => undefined, continuationDebounceMs: 3_600_000,
    ensureSession: async id => { log.push('ensure:' + id); return { isTurnRunning: () => false } as never; },
    isSessionInTurn: () => false, stopActiveGoalTurn() {}, ensureInputReady: async () => false,
    emitStatus: update => { log.push('goal:' + update.sessionId + ':' + (update.goal?.status ?? 'none')); },
    getDefaults: () => ({ maxTurns: 3, budgetTokens: null, noProgressLimit: 3 }),
    logger: { info() {}, warn() {}, error() {} },
    async commitEdit(edit, assertCurrent, noteCommitted) {
      assertCurrent();
      const state = await goalStorage.updateIf(edit.expected, { ...edit.normalized, updatedAt: edit.at });
      if (!state) throw new Error('Goal changed before the edit was committed');
      noteCommitted();
      log.push('goal-edit:' + edit.expected.sessionId);
      return { state, retireTurn: false, resume: null };
    },
  });
  const step = async <T>(check: () => void, work: () => Promise<T>) => {
    check();
    const result = await work();
    check();
    return result;
  };
  return {
    schedules: {
      restore: (input, move, check) => step(check, () => scheduler.restoreMovedSchedule(input, move)),
      settle: (id, decide, check) => step(check, () => settleMovedSchedule(fn => fn(services as never), { broadcast() {}, warn() {} },
        id, current => {
          const decision = decide(current);
          if (decision === 'delete') log.push('remove:' + id);
          if (decision === 'pause') log.push('pause:' + id);
          return decision;
        })),
    },
    goals: {
      get: (id, check) => step(check, () => goals.getStatus(id)),
      importMoved: (state, check) => step(check, () => goals.importMovedGoal(state)),
      settle: (id, decide, reason, check) => {
        let noted = false;
        return step(check, () => goals.settleMovedGoal(id, state => {
          const decision = decide(state);
          if (decision === 'pause' && !noted) { noted = true; log.push('goal-pause:' + id); }
          return decision;
        }, reason));
      },
      resume: (id, check) => step(check, async () => { log.push('goal-resume:' + id); await goals.resumeGoal(id, { auto: true }); }),
    },
    async edit(id, name) {
      const actions = createScheduleOperations({ withScheduler: fn => fn(services as never),
        isRemoteInvoke: () => false, hookPathDeps: {} as never, broadcast() {}, warn() {} });
      await actions['maker:schedule:update'](id, { name });
    },
    async editGoal(sessionId, objective) {
      await goals.updateGoal(sessionId, { objective });
    },
    async resumeThenPauseGoal(sessionId) {
      await goals.resumeGoal(sessionId);
      log.push('goal-user-resume:' + sessionId);
      await goals.pauseGoal(sessionId, 'paused: stopped by user');
    },
    async add(sessionId, name, extra = {}) {
      const added = await scheduler.create({ prompt: 'later', kind: 'cron', timezone: 'UTC', agentKind: 'acp', useWorktree: false,
        targetSessionId: sessionId, notify: { desktop: false, feishu: false }, name, cronExpr: '0 9 * * 3', recurring: true, ...extra });
      return added.id;
    },
    async drop(id) {
      const actions = createScheduleOperations({ withScheduler: fn => fn(services as never),
        isRemoteInvoke: () => false, hookPathDeps: {} as never, broadcast() {}, warn() {} });
      await actions['maker:schedule:delete'](id);
    },
    async tick(at) {
      clock.at = at;
      await scheduler.tick();
      for (let i = 0; i < 500 && scheduler.getInflightRunAttributions().length; i++) await new Promise(done => setTimeout(done, 10));
    },
    dispose: async () => { await goals.dispose(); await scheduler.stop(); },
    async seed(sessionId) {
      const base = { prompt: 'check in', kind: 'cron', timezone: 'UTC', agentKind: 'acp', useWorktree: false,
        targetSessionId: sessionId, notify: { desktop: false, feishu: false } } as const;
      const weekly = await scheduler.create({ ...base, name: 'Weekly', cronExpr: '0 9 * * 1', recurring: true });
      const once = await scheduler.create({ ...base, name: 'Once', cronExpr: '0 9 1 1 *', recurring: false });
      const idle = await scheduler.create({ ...base, name: 'Idle', cronExpr: '0 9 * * 2', recurring: true });
      await pauseSchedule(fn => fn(services as never), { broadcast() {}, warn() {} }, idle.id);
      await goalStorage.upsert({ sessionId, objective: 'ship it', status: 'active', budgetTokens: null, maxTurns: 5,
        noProgressLimit: 3, turnsUsed: 2, tokensUsed: 40, noProgressStreak: 0, usageResetAt: null,
        networkFirstFailedAt: null, networkOnlineAttempts: 0, lastReason: null, agentKind: 'acp', startedAt: 10, updatedAt: 10 });
      return { weekly: weekly.id, once: once.id, idle: idle.id, pendingFireAt: once.nextFireAt! };
    },
  };
}
