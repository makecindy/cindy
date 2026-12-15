import { describe, expect, it, vi } from 'vitest';
import { Scheduler } from '../engine/scheduler.js';
import type { ScheduleStorage } from '../interfaces/schedule-storage.js';
import type { ScheduleRunner } from '../interfaces/schedule-runner.js';
import type { Schedule, ScheduleRun } from '../types.js';
import { WORKTREE_HIBERNATING_DEFER_REASON } from '../types.js';

function createMemoryStorage() {
  const schedules = new Map<string, Schedule>();
  const runs = new Map<string, ScheduleRun>();
  let insertGate: { promise: Promise<void>; release: () => void } | null = null;
  let insertStarted: (() => void) | null = null;

  const storage: ScheduleStorage = {
    async insert(schedule) {
      insertStarted?.();
      if (insertGate) await insertGate.promise;
      const copy = { ...schedule };
      schedules.set(copy.id, copy);
      return { ...copy };
    },
    async get(id) {
      const s = schedules.get(id);
      return s ? { ...s } : null;
    },
    async list() {
      return [...schedules.values()].map((s) => ({ ...s }));
    },
    async update(id, patch) {
      const current = schedules.get(id);
      if (!current) return null;
      const updated = { ...current, ...patch };
      schedules.set(id, updated);
      return { ...updated };
    },
    async delete(id) {
      schedules.delete(id);
    },
    async claimDueFire(id) {
      const current = schedules.get(id);
      if (!current) return null;
      const next = { ...current, nextFireAt: undefined };
      schedules.set(id, next);
      return { ...next };
    },
    async insertRun(run) {
      runs.set(run.id, { ...run });
      return { ...run };
    },
    async updateRun(id, patch) {
      const current = runs.get(id);
      if (!current) return null;
      const next = { ...current, ...patch };
      runs.set(id, next);
      return { ...next };
    },
    async deleteRun(id) {
      const current = runs.get(id) ?? null;
      runs.delete(id);
      return current ? { ...current } : null;
    },
    async listRuns() {
      return [...runs.values()];
    },
    async getRun(id) {
      const run = runs.get(id);
      return run ? { ...run } : null;
    },
    async markRunRead(runId) {
      const row = runs.get(runId);
      if (!row || row.readAt != null) return null;
      if (!['success', 'failed', 'aborted', 'interrupted'].includes(row.status)) return null;
      row.readAt = Date.now();
      return row.scheduleId;
    },
    async listActive() {
      return [...schedules.values()].filter((s) => s.status === 'active');
    },
    async markRunningAsInterrupted() {
      return [];
    },
    async touchRunHeartbeats() {},
    async hasRunningRuns() {
      return false;
    },
    async hasFreshRunningRuns() {
      return false;
    },
    async hasUnfinishedRuns() {
      return false;
    },
  };

  return {
    storage,
    schedules,
    runs,
    holdInserts(onStart: () => void) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      insertGate = { promise, release };
      insertStarted = onStart;
      return () => {
        insertGate = null;
        insertStarted = null;
        release();
      };
    },
  };
}

function makeBaseInput(overrides: Partial<Parameters<Scheduler['create']>[0]> = {}): Parameters<Scheduler['create']>[0] {
  return {
    name: 'Test Schedule',
    prompt: 'check',
    kind: 'cron',
    cronExpr: '0 * * * *',
    timezone: 'UTC',
    recurring: true,
    agentKind: 'claude-code',
    useWorktree: false,
    notify: { desktop: false, feishu: false },
    ...overrides,
  };
}

describe('Scheduler workingDir fence and immutable inflight attribution', () => {
  it('synchronously rejects create and update targeting a fenced worktree and drains in-flight writes', async () => {
    const mem = createMemoryStorage();
    const fire = vi.fn(async () => ({ sessionId: 's1', resultText: 'ok' }));
    const runner: ScheduleRunner = { fire };
    const scheduler = new Scheduler({
      storage: mem.storage,
      runner,
      clock: { now: () => 1_700_000_000_000 },
    });

    const other = await scheduler.create(makeBaseInput({ workingDir: '/repo/other' }));

    let insertEntered!: () => void;
    const insertEnteredPromise = new Promise<void>((resolve) => {
      insertEntered = resolve;
    });
    const releaseInsert = mem.holdInserts(insertEntered);

    const inflightCreate = scheduler.create(makeBaseInput({ name: 'PreFence', workingDir: '/repo/.cindy-worktrees/wt-1' }));
    await insertEnteredPromise;

    let fenceCallbackStarted = false;
    const fencePromise = scheduler.withWorkingDirFence(
      {
        targetSessionId: 'target-1',
        matchesWorkingDir: (dir) => dir === '/repo/.cindy-worktrees/wt-1' || dir.startsWith('/repo/.cindy-worktrees/wt-1/'),
      },
      async () => {
        fenceCallbackStarted = true;
        expect([...mem.schedules.values()].some((s) => s.name === 'PreFence')).toBe(true);
        await expect(
          scheduler.create(makeBaseInput({ name: 'BlockedCreate', workingDir: '/repo/.cindy-worktrees/wt-1' })),
        ).rejects.toThrow('hibernating');
        await expect(
          scheduler.update(other.id, { workingDir: '/repo/.cindy-worktrees/wt-1/sub' }),
        ).rejects.toThrow('hibernating');
        const unrelated = await scheduler.create(makeBaseInput({ name: 'Unrelated', workingDir: '/repo/unrelated' }));
        expect(unrelated.name).toBe('Unrelated');
      },
    );

    await Promise.resolve();
    expect(fenceCallbackStarted).toBe(false);
    releaseInsert();
    await inflightCreate;
    await fencePromise;
    expect(fenceCallbackStarted).toBe(true);

    const afterFence = await scheduler.create(makeBaseInput({ name: 'AfterFence', workingDir: '/repo/.cindy-worktrees/wt-1' }));
    expect(afterFence.name).toBe('AfterFence');
  });

  it('defers runNow without invoking runner when fenced and exposes immutable inflight attributions', async () => {
    const mem = createMemoryStorage();
    let releaseRunner!: () => void;
    let runnerEntered!: () => void;
    const runnerEnteredPromise = new Promise<void>((resolve) => {
      runnerEntered = resolve;
    });
    const fire = vi.fn(async () => {
      runnerEntered();
      await new Promise<void>((resolve) => {
        releaseRunner = resolve;
      });
      return { sessionId: 'target-2', resultText: 'ok' };
    });
    const scheduler = new Scheduler({
      storage: mem.storage,
      runner: { fire },
      clock: { now: () => 1_700_000_000_000 },
    });

    const bound = await scheduler.create(makeBaseInput({
      name: 'Bound',
      targetSessionId: 'target-1',
      workingDir: '/repo/.cindy-worktrees/wt-1',
    }));
    const standalone = await scheduler.create(makeBaseInput({
      name: 'Standalone',
      workingDir: '/repo/.cindy-worktrees/wt-1/nested',
    }));
    const deferredEvents: Array<{ deferReason?: string }> = [];
    scheduler.on('deferred', (event) => {
      deferredEvents.push(event);
    });

    await scheduler.withWorkingDirFence(
      {
        targetSessionId: 'target-1',
        matchesWorkingDir: (dir) => dir === '/repo/.cindy-worktrees/wt-1' || dir.startsWith('/repo/.cindy-worktrees/wt-1/'),
      },
      async () => {
        const resBound = await scheduler.runNow(bound.id);
        expect(resBound.deferred).toBe(true);
        const resStandalone = await scheduler.runNow(standalone.id);
        expect(resStandalone.deferred).toBe(true);
      },
    );
    expect(fire).not.toHaveBeenCalled();
    expect(deferredEvents).toHaveLength(2);
    expect(deferredEvents.every((e) => e.deferReason === WORKTREE_HIBERNATING_DEFER_REASON)).toBe(true);

    const liveSchedule = await scheduler.create(makeBaseInput({
      name: 'LiveRun',
      targetSessionId: 'target-2',
      workingDir: '/repo/.cindy-worktrees/wt-2',
    }));
    const runPromise = scheduler.runNow(liveSchedule.id);
    await runnerEnteredPromise;

    await scheduler.update(liveSchedule.id, { workingDir: '/repo/moved-elsewhere', targetSessionId: undefined });
    const attributions = scheduler.getInflightRunAttributions();
    expect(attributions).toHaveLength(1);
    expect(attributions[0]).toMatchObject({
      scheduleId: liveSchedule.id,
      scheduleAttributed: true,
      targetSessionId: 'target-2',
      workingDir: '/repo/.cindy-worktrees/wt-2',
    });

    releaseRunner();
    await runPromise;
    expect(scheduler.getInflightRunAttributions()).toHaveLength(0);
  });

  it('verifies only a live standalone turn against its original run and session', async () => {
    const mem = createMemoryStorage();
    let entered!: () => void;
    const active = new Promise<void>(resolve => { entered = resolve; });
    let runId = '';
    const checks: boolean[] = [];
    const scheduler = new Scheduler({
      storage: mem.storage,
      clock: { now: () => 1_700_000_000_000 },
      runner: { fire: async (schedule, ctx) => {
        runId = ctx.runId;
        const sessionId = schedule.targetSessionId ?? 'fresh';
        const verify = () => scheduler.isActiveStandaloneRun(schedule.id, runId, sessionId);
        await ctx.onSessionBound?.(sessionId);
        checks.push(verify());
        ctx.onTurnActive?.(sessionId);
        if (schedule.targetSessionId) {
          await scheduler.update(schedule.id, { targetSessionId: undefined });
          checks.push(verify());
        } else {
          checks.push(verify());
          ctx.onQueueWaitStart?.();
          checks.push(verify());
          ctx.endQueueWait?.(true);
          entered();
          await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
          checks.push(verify());
        }
        return { sessionId, resultText: 'ok' };
      } },
    });
    const schedule = await scheduler.create(makeBaseInput({ targetSessionId: 'old' }));
    await scheduler.runNow(schedule.id);
    expect(checks).toEqual([false, false]);
    const running = scheduler.runNow(schedule.id);
    await active;
    try {
      expect(checks.slice(2)).toEqual([false, true, false]);
      expect(scheduler.isActiveStandaloneRun(schedule.id, runId, 'fresh')).toBe(true);
      expect(scheduler.isActiveStandaloneRun(schedule.id, runId, 'old')).toBe(false);
      expect(scheduler.isActiveStandaloneRun(schedule.id, 'forged', 'fresh')).toBe(false);
      expect(scheduler.isActiveStandaloneRun('other', runId, 'fresh')).toBe(false);
    } finally {
      await scheduler.pause(schedule.id);
      await running;
    }
    expect(checks.at(-1)).toBe(false);
    expect(scheduler.isActiveStandaloneRun(schedule.id, runId, 'fresh')).toBe(false);
  });

  it('tracks in-flight runs per session with excludeRunId, bound per-round sessions, and unattributed loading checks', async () => {
    const mem = createMemoryStorage();
    let releaseRunner!: () => void;
    let runnerEntered!: () => void;
    let capturedRunId = '';
    const resetGate = () => {
      const entered = new Promise<void>((resolve) => {
        runnerEntered = resolve;
      });
      return entered;
    };
    let enteredPromise = resetGate();
    const fire = vi.fn(async (schedule: Schedule, ctx: { runId: string; onSessionBound?: (sessionId: string) => Promise<void> | void }) => {
      capturedRunId = ctx.runId;
      if (!schedule.targetSessionId) {
        await ctx.onSessionBound?.('ephemeral-session');
      }
      runnerEntered();
      await new Promise<void>((resolve) => {
        releaseRunner = resolve;
      });
      return { sessionId: schedule.targetSessionId ?? 'ephemeral-session', resultText: 'ok' };
    });
    const scheduler = new Scheduler({
      storage: mem.storage,
      runner: { fire },
      clock: { now: () => 1_700_000_000_000 },
    });

    const bound = await scheduler.create(makeBaseInput({
      name: 'BoundTarget',
      targetSessionId: 'target-a',
    }));
    const boundRun = scheduler.runNow(bound.id);
    await enteredPromise;
    expect(scheduler.hasInflightRunForSession('target-a')).toBe(true);
    expect(scheduler.hasInflightRunForSession('target-other')).toBe(false);
    expect(scheduler.hasInflightRunForSession('target-a', capturedRunId)).toBe(false);
    expect(scheduler.hasInflightRunForSession('target-a', 'other-run')).toBe(true);
    releaseRunner();
    await boundRun;
    expect(scheduler.hasInflightRunForSession('target-a')).toBe(false);

    const perRound = await scheduler.create(makeBaseInput({
      name: 'PerRoundTarget',
    }));
    enteredPromise = resetGate();
    const perRoundRun = scheduler.runNow(perRound.id);
    await enteredPromise;
    expect(scheduler.hasInflightRunForSession('ephemeral-session')).toBe(true);
    expect(scheduler.hasInflightRunForSession('ephemeral-session', capturedRunId)).toBe(false);
    releaseRunner();
    await perRoundRun;
    expect(scheduler.hasInflightRunForSession('ephemeral-session')).toBe(false);

    const originalGet = mem.storage.get.bind(mem.storage);
    const holdNextGet = () => {
      let release!: () => void;
      let entered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mem.storage.get = async (id) => {
        mem.storage.get = originalGet;
        entered();
        await gate;
        return originalGet(id);
      };
      return { enteredPromise, release };
    };
    const knownGet = holdNextGet();
    enteredPromise = resetGate();
    const loadingKnown = scheduler.runNow(bound.id);
    await knownGet.enteredPromise;
    expect(scheduler.hasInflightRunForSession('target-a')).toBe(true);
    expect(scheduler.hasInflightRunForSession('target-other')).toBe(false);
    knownGet.release();
    await enteredPromise;
    releaseRunner();
    await loadingKnown;

    const unknownGet = holdNextGet();
    const loadingUnknown = scheduler.runNow('unknown-schedule').catch(() => undefined);
    await unknownGet.enteredPromise;
    expect(scheduler.hasInflightRunForSession('any-session')).toBe(true);
    unknownGet.release();
    await loadingUnknown;
    expect(scheduler.hasInflightRunForSession('any-session')).toBe(false);
  });
});
