import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  Scheduler,
  DEFAULT_MAX_CONCURRENT_RUNS,
  RUN_HEARTBEAT_INTERVAL_MS,
  RUN_HEARTBEAT_STALE_MS,
  RUN_LEGACY_STALE_MS,
  STARTUP_MISFIRE_GRACE_MS,
} from '../engine/scheduler.js';
import { resolveResidentConfig } from '../types.js';
import { SCHEDULE_WEBHOOK_LIMITS, ScheduleWebhookQueue, type ScheduleWebhookQueueState } from '../webhook-queue.js';
import type {
  Schedule,
  ScheduleRun,
  SchedulerEvent,
  CreateScheduleInput,
  ListFilter,
} from '../types.js';
import type { ResidentExecutorEnsureInput, ResidentExecutorReleaseInput } from '../interfaces/schedule-runner.js';
import type { ScheduleStorage } from '../interfaces/schedule-storage.js';
import { buildMobileScheduleInput, createMobileScheduleDraft } from '../../../maker-shared/src/scheduleForm.js';
import { omitScheduleRemoteSource, ScheduleQueueInterruptedError, ScheduleRemoteSourceError, TASK_MOVING_DEFER_REASON, type FireContext, type FireResult, type ScheduleRunner } from '../interfaces/schedule-runner.js';
import type { Logger } from '../interfaces/logger.js';
import {
  classifyPersistentPrecheckHookFailure,
  computePersistentPrecheckBackoffMs,
  isTransientPrecheckHookFailure,
  isTransientPrecheckSpawnError,
  TRANSIENT_PRECHECK_ESCALATION_MS,
  type TransientPrecheckOutageState,
} from '../precheck-transient.js';

class InMemoryStorage implements ScheduleStorage {
  schedules = new Map<string, Schedule>();
  runs = new Map<string, ScheduleRun>();
  claimInterruptedRun?: ScheduleStorage['claimInterruptedRun'];
  latestClosureFailure?: ScheduleStorage['latestClosureFailure'];
  deletedScheduleIds: string[] = [];
  pruneExpiredSchedules?: ScheduleStorage['pruneExpiredSchedules'];
  pruneOldSkippedRuns?: ScheduleStorage['pruneOldSkippedRuns'];
  hasFailureSinceSuccess?: ScheduleStorage['hasFailureSinceSuccess'];

  async list(filter?: ListFilter): Promise<Schedule[]> {
    const all = [...this.schedules.values()];
    return filter?.status ? all.filter((s) => s.status === filter.status) : all;
  }
  async listActive(): Promise<Schedule[]> {
    return [...this.schedules.values()].filter((s) => s.status === 'active');
  }
  async get(id: string): Promise<Schedule | null> {
    const s = this.schedules.get(id);
    return s ? { ...s } : null;
  }
  async insert(schedule: Schedule): Promise<Schedule> {
    this.schedules.set(schedule.id, { ...schedule });
    return { ...schedule };
  }
  async update(id: string, patch: Partial<Schedule>, expected?: Schedule): Promise<Schedule | null> {
    const ex = this.schedules.get(id);
    if (!ex) return null;
    if (expected && (['scheduleRevision', 'lastFiredAt', 'nextFireAt', 'status', 'recurring', 'manual',
      'cronExpr', 'timezone', 'intervalMs', 'expireAt', 'workingDir', 'targetSessionId', 'executionMode'] as const)
      .some((key) => ex[key] !== expected[key])) return null;
    if (expected && (['preRunHook', 'preRunPlugin', 'prTrigger', 'webhookTrigger', 'scriptConfig'] as const)
      .some((key) => JSON.stringify(ex[key] ?? null) !== JSON.stringify(expected[key] ?? null))) return null;
    const merged: Schedule = { ...ex, ...patch };
    if (patch.lastFinishedAt !== undefined) {
      merged.lastFinishedAt = Math.max(ex.lastFinishedAt ?? patch.lastFinishedAt, patch.lastFinishedAt);
    }
    this.schedules.set(id, merged);
    return { ...merged };
  }
  async delete(id: string): Promise<void> {
    this.deletedScheduleIds.push(id);
    this.schedules.delete(id);
  }
  async insertRun(run: ScheduleRun): Promise<ScheduleRun> {
    this.runs.set(run.id, { ...run });
    return { ...run };
  }
  async updateRun(id: string, patch: Partial<ScheduleRun>): Promise<ScheduleRun | null> {
    const ex = this.runs.get(id);
    if (!ex) return null;
    const merged: ScheduleRun = { ...ex, ...patch };
    this.runs.set(id, merged);
    return { ...merged };
  }
  async listRuns(scheduleId: string, limit = 50): Promise<ScheduleRun[]> {
    return [...this.runs.values()]
      .filter((r) => r.scheduleId === scheduleId)
      .sort((a, b) => b.firedAt - a.firedAt)
      .slice(0, limit);
  }
  async hasRunningRuns(scheduleId?: string): Promise<boolean> {
    return [...this.runs.values()].some(
      (r) => r.status === 'running' && (scheduleId === undefined || r.scheduleId === scheduleId),
    );
  }
  async hasFreshRunningRuns(scheduleId: string, staleBefore: number): Promise<boolean> {
    return [...this.runs.values()].some((r) => r.scheduleId === scheduleId && r.status === 'running' &&
      (r.heartbeatAt ?? r.firedAt) >= staleBefore);
  }
  async hasUnfinishedRuns(scheduleId: string): Promise<boolean> {
    return [...this.runs.values()].some((r) => r.scheduleId === scheduleId &&
      (r.status === 'running' || r.status === 'interrupted'));
  }
  async getTransientPrecheckOutageState(
    scheduleId: string,
    excludeRunId: string,
  ): Promise<TransientPrecheckOutageState> {
    const runs = [...this.runs.values()].filter((r) => r.scheduleId === scheduleId);
    let firstUnrecoveredFiredAt: number | null = null;
    let lastEscalatedFiredAt: number | null = null;
    for (const run of runs) {
      if (run.id === excludeRunId) continue;
      if (run.status !== 'failed' && run.status !== 'interrupted') continue;
      if (!isTransientPrecheckHookFailure(run.preRunHookResult)) continue;
      const recovered = runs.some(
        (other) =>
          (other.firedAt > run.firedAt || (other.firedAt === run.firedAt && other.id > run.id)) &&
          (other.status === 'success' ||
            (['skipped', 'success', 'failed'].includes(other.status) &&
              other.preRunHookResult?.checkSucceeded === true)),
      );
      if (recovered) continue;
      if (firstUnrecoveredFiredAt === null || run.firedAt < firstUnrecoveredFiredAt) {
        firstUnrecoveredFiredAt = run.firedAt;
      }
      if (run.preRunHookResult?.transientQuiet !== true) {
        if (lastEscalatedFiredAt === null || run.firedAt > lastEscalatedFiredAt) {
          lastEscalatedFiredAt = run.firedAt;
        }
      }
    }
    return { firstUnrecoveredFiredAt, lastEscalatedFiredAt };
  }
  async deleteRun(id: string, options?: { excludeBotSchedules?: boolean }): Promise<ScheduleRun | null> {
    const ex = this.runs.get(id);
    if (!ex || (options?.excludeBotSchedules && this.schedules.get(ex.scheduleId)?.source === 'bot')) return null;
    this.runs.delete(id);
    return { ...ex };
  }
  async markRunningAsInterrupted(
    staleBefore: number,
    excludeRunIds: readonly string[] = [],
    opts?: { legacyStaleBefore?: number },
  ): Promise<string[]> {
    const exclude = new Set(excludeRunIds);
    const legacyStaleBefore = opts?.legacyStaleBefore ?? staleBefore;
    const affected: string[] = [];
    for (const r of this.runs.values()) {
      if (r.status !== 'running') continue;
      if (exclude.has(r.id)) continue;
      if (r.heartbeatAt !== undefined && r.heartbeatAt >= staleBefore) continue;
      if (r.heartbeatAt === undefined && r.firedAt >= legacyStaleBefore) continue;
      r.status = 'interrupted';
      r.finishedAt = Date.now();
      r.errorMsg = 'app restarted';
      affected.push(r.scheduleId);
    }
    return [...new Set(affected)];
  }
  async touchRunHeartbeats(runIds: readonly string[], heartbeatAt: number): Promise<void> {
    for (const id of runIds) {
      const r = this.runs.get(id);
      if (r && r.status === 'running') r.heartbeatAt = heartbeatAt;
    }
  }
  async claimDueFire(id: string, expectedNextFireAt: number, expectedUpdatedAt?: number): Promise<Schedule | null> {
    const ex = this.schedules.get(id);
    if (!ex || ex.status !== 'active' || ex.nextFireAt !== expectedNextFireAt
      || (expectedUpdatedAt !== undefined && ex.updatedAt !== expectedUpdatedAt)) return null;
    ex.nextFireAt = undefined;
    return { ...ex };
  }
}

it('hands a runNow trigger to the runner and leaves manual runs unmarked', async () => {
  const h = makeHarness();
  await h.scheduler.start();
  const schedule = await h.scheduler.create(baseInput);
  const trigger = { kind: 'watch' as const, source: 'pr-status', detail: 'https://github.com/o/r/pull/1' };
  await h.scheduler.runNow(schedule.id, { trigger });
  await h.scheduler.runNow(schedule.id);
  expect(h.fireCalls.map((call) => call.ctx.trigger)).toEqual([trigger, undefined]);
  await h.scheduler.stop();
});

it('records the MR state that triggered the run alongside its eventual result', async () => {
  const h = makeHarness();
  await h.scheduler.start();
  const url = 'https://git.example.test/team/repo/-/merge_requests/7';
  const schedule = await h.scheduler.create({ ...baseInput, prTrigger: { url, change: 'any' } });
  const mrObservation = { url, signature: 'open|abc||1' };
  await h.scheduler.runNow(schedule.id, { trigger: { kind: 'watch', source: 'pr-status', detail: url }, mrObservation });
  expect(await h.storage.listRuns(schedule.id)).toEqual([expect.objectContaining({ mrObservation, status: 'success' })]);
  await h.scheduler.stop();
});

it('requires periodic checks when creating or updating a GitLab MR trigger', async () => {
  const h = makeHarness();
  const prTrigger = { url: 'https://git.example.test/team/repo/-/merge_requests/7', change: 'any' as const };
  await expect(h.scheduler.create({ ...baseInput, prTrigger, manual: true })).rejects.toThrow(/recurring/i);
  const schedule = await h.scheduler.create({ ...baseInput, prTrigger });
  expect(schedule.nextFireAt).toBeDefined();
  await expect(h.scheduler.update(schedule.id, { manual: true })).rejects.toThrow(/recurring/i);
  await expect(h.scheduler.update(schedule.id, { recurring: false })).rejects.toThrow(/recurring/i);
  expect(await h.storage.get(schedule.id)).toMatchObject({ nextFireAt: schedule.nextFireAt, recurring: true });
});

it('preserves interrupted runs on app exit instead of recording a provider-close failure', async () => {
  let reject!: (error: Error) => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const h = makeHarness({ runnerImpl: async (_schedule, ctx) => {
    await ctx.onSessionBound?.('interrupted-session');
    ctx.onTurnActive?.('interrupted-session');
    entered();
    return new Promise<FireResult>((_resolve, fail) => { reject = fail; });
  } });
  await h.scheduler.start();
  const schedule = await h.scheduler.create(baseInput);
  const pending = h.scheduler.runNow(schedule.id);
  await ready;
  const runId = h.fireCalls[0]!.ctx.runId;
  await h.scheduler.stop({ interrupted: true });
  expect(h.scheduler.isRunAbandoned(runId)).toBe(true);
  expect(h.storage.runs.get(runId)).toMatchObject({ status: 'interrupted', sessionId: 'interrupted-session' });
  reject(new Error('scheduler session ended without a terminal event (closed)'));
  await pending;
  expect(h.storage.runs.get(runId)?.status).toBe('interrupted');
});

it.each(['automatic', 'manual', 'event'])(
  'records a timeout after a transient terminal write failure (%s)',
  async (source) => {
    const h = makeHarness({ runnerImpl: async () => { throw new Error('execution timed out'); } });
    await h.scheduler.start();
    try {
      const schedule = await h.scheduler.create(source === 'event' ? { ...baseInput, webhookTrigger: {} } : baseInput);
      const events: Array<{ runId: string; error: string }> = [];
      h.scheduler.on('failed', (event) => events.push(event));
      const update = h.storage.updateRun.bind(h.storage);
      let failedWrites = 0;
      vi.spyOn(h.storage, 'updateRun').mockImplementation(async (id, patch) => {
        if (patch.status === 'failed' && failedWrites++ === 0) throw new Error('temporary storage failure');
        return update(id, patch);
      });
      if (source === 'automatic') {
        h.clock.setTo(schedule.nextFireAt!);
        await h.scheduler.tick();
      } else if (source === 'event') {
        await h.scheduler.dispatchEvent(schedule.id, {
          kind: 'webhook',
          webhook: { events: [{ deliveryId: 'd1', event: 'issues', receivedAt: 1 }], omitted: 0 },
        });
      } else {
        await h.scheduler.runNow(schedule.id);
      }
      const runs = await h.storage.listRuns(schedule.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: 'failed', errorMsg: 'execution timed out' });
      expect(events).toEqual([expect.objectContaining({ runId: runs[0]!.id, error: 'execution timed out' })]);
      expect(failedWrites).toBe(2);
    } finally {
      await h.scheduler.stop();
    }
  },
);

it('reports the execution failure when terminal persistence remains unavailable', async () => {
  const h = makeHarness({ runnerImpl: async () => { throw new Error('process exited unexpectedly'); } });
  await h.scheduler.start();
  try {
    const schedule = await h.scheduler.create(baseInput);
    const events: Array<{ runId: string; error: string }> = [];
    h.scheduler.on('failed', (event) => events.push(event));
    const update = h.storage.updateRun.bind(h.storage);
    vi.spyOn(h.storage, 'updateRun').mockImplementation(async (id, patch) => {
      if (patch.status === 'failed') throw new Error('storage unavailable');
      return update(id, patch);
    });
    await expect(h.scheduler.runNow(schedule.id)).rejects.toThrow('storage unavailable');
    const runs = await h.storage.listRuns(schedule.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe('running');
    expect(events).toEqual([expect.objectContaining({ runId: runs[0]!.id, error: 'process exited unexpectedly' })]);
  } finally {
    await h.scheduler.stop();
  }
});

it.each([false, true])('drops an old tick after stop (restarted=%s)', async (restarted) => {
  const h = makeHarness();
  await h.scheduler.start();
  await h.scheduler.create({ ...baseInput, intervalMs: 90_000 });
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const list = h.storage.listActive.bind(h.storage);
  vi.spyOn(h.storage, 'listActive').mockImplementationOnce(async () => {
    const snapshot = await list();
    entered();
    await held;
    return snapshot;
  });
  h.clock.advance(90_000);
  const tick = h.scheduler.tick();
  try {
    await ready;
    await h.scheduler.stop({ interrupted: true });
    if (restarted) await h.scheduler.start();
    release();
    await tick;
    expect(h.fireCalls).toHaveLength(0);
    expect(h.storage.runs.size).toBe(0);
    expect(h.scheduler.getRuntimeSnapshot().inFlightRuns).toHaveLength(0);
  } finally {
    release();
    await tick;
    await h.scheduler.stop();
  }
});

it.each(['automatic', 'manual', 'recovery'].flatMap((source) =>
  [false, true].map((failed) => ({ source, failed })),
))('drains terminal persistence before app exit ($source, failed=$failed)', async ({ source, failed }) => {
  vi.useFakeTimers();
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const h = makeHarness({ runnerImpl: async (_schedule, ctx) => {
    await ctx.onSessionBound?.('ending-task');
    ctx.onTurnActive?.('ending-task');
    h.scheduler.silenceRun(ctx.runId);
    if (failed) throw new Error('real execution failure');
    return { sessionId: 'ending-task', resultText: 'finished work' };
  } });
  let running: Promise<unknown> | undefined;
  let stopping: Promise<void> | undefined;
  try {
    await h.scheduler.start();
    const schedule = await h.scheduler.create(baseInput);
    const update = h.storage.updateRun.bind(h.storage);
    vi.spyOn(h.storage, 'updateRun').mockImplementation(async (id, patch) => {
      if (patch.status === 'success' || patch.status === 'failed') { entered(); await held; }
      return update(id, patch);
    });
    if (source === 'recovery') {
      await h.storage.insertRun({ id: 'old-run', scheduleId: schedule.id, sessionId: 'ending-task',
        firedAt: h.clock.now() - 1000, status: 'interrupted' });
      h.storage.claimInterruptedRun = async () => h.storage.updateRun('old-run', { status: 'running' });
      running = (await h.scheduler.resumeInterruptedRun('ending-task'))!.completion;
    } else {
      h.clock.setTo(schedule.nextFireAt!);
      running = source === 'automatic' ? h.scheduler.tick() : h.scheduler.runNow(schedule.id);
    }
    await ready;
    const runId = h.fireCalls[0]!.ctx.runId;
    let stopped = false;
    stopping = h.scheduler.stop({ interrupted: true }).then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    expect(h.storage.runs.get(runId)?.status).toBe('running');
    release();
    await running;
    await vi.advanceTimersByTimeAsync(50);
    await stopping;
    expect(h.storage.runs.get(runId)).toMatchObject({
      status: failed ? 'failed' : 'success',
      ...(failed ? { errorMsg: 'real execution failure' } : { resultText: 'finished work', readAt: h.clock.now() }),
    });
    expect(h.scheduler.getRuntimeSnapshot().inFlightRuns).toHaveLength(0);
  } finally {
    release();
    await running?.catch(() => {});
    await vi.advanceTimersByTimeAsync(50);
    await stopping?.catch(() => {});
    await h.scheduler.stop();
    vi.useRealTimers();
  }
});

it.each(['manual-get', 'manual-insert', 'automatic-claim', 'automatic-insert'] as const)(
  'cancels undispatched work when app exit wins the %s pre-registration window', async (boundary) => {
    const h = makeHarness();
    await h.scheduler.start();
    const schedule = await h.scheduler.create(baseInput);
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const block = async () => { entered(); await held; };
    if (boundary === 'manual-get') {
      const get = h.storage.get.bind(h.storage);
      vi.spyOn(h.storage, 'get').mockImplementationOnce(async (id) => { await block(); return get(id); });
    } else if (boundary === 'automatic-claim') {
      const claim = h.storage.claimDueFire.bind(h.storage);
      vi.spyOn(h.storage, 'claimDueFire').mockImplementationOnce(async (id, at) => { await block(); return claim(id, at); });
    } else {
      const insert = h.storage.insertRun.bind(h.storage);
      vi.spyOn(h.storage, 'insertRun').mockImplementationOnce(async (run) => { await block(); return insert(run); });
    }
    h.clock.setTo(schedule.nextFireAt!);
    const automatic = boundary.startsWith('automatic');
    const pending = automatic ? h.scheduler.tick() : h.scheduler.runNow(schedule.id);
    const settled = pending.catch((error) => {
      if (automatic) throw error;
      expect(String(error)).toContain('scheduler stopped');
    });
    await ready;
    await h.scheduler.stop({ interrupted: true });
    expect(h.storage.runs.size).toBe(0);
    release();
    await settled;
    if (boundary === 'automatic-claim') {
      expect([...h.storage.runs.values()]).toEqual([]);
    } else {
      expect([...h.storage.runs.values()]).toEqual([
        expect.objectContaining({ status: 'aborted', readAt: h.clock.now() }),
      ]);
    }
    expect(h.runner.fire).not.toHaveBeenCalled();
  },
);

it.each(['pr-status', 'webhook', 'manual'] as const)(
  'refuses run-now that arrives after app exit stopped the scheduler (%s)', async (source) => {
    const h = makeHarness();
    await h.scheduler.start();
    const schedule = await h.scheduler.create(baseInput);
    await h.scheduler.stop({ interrupted: true });
    expect(h.scheduler.isStopping()).toBe(true);
    const pending = source === 'pr-status'
      ? h.scheduler.runNow(schedule.id, {
        deferToCaller: true,
        trigger: { kind: 'watch', source: 'pr-status', detail: 'https://github.com/acme/repo/pull/1' },
      })
      : source === 'webhook'
        ? h.scheduler.runNow(schedule.id, {
          deferToCaller: true,
          webhook: { events: [{ deliveryId: 'd1', event: 'issues', receivedAt: 1 }], omitted: 0 },
        })
        : h.scheduler.runNow(schedule.id);
    if (source === 'manual') await expect(pending).rejects.toThrow('scheduler stopped');
    else expect(await pending).toMatchObject({ deferred: true });
    expect(h.storage.runs.size).toBe(0);
    expect(h.runner.fire).not.toHaveBeenCalled();
    expect(h.scheduler.getRuntimeSnapshot().inFlightRuns).toHaveLength(0);
    await h.scheduler.start();
    expect(h.scheduler.isStopping()).toBe(false);
    await h.scheduler.stop();
  },
);

it.each(['automatic', 'manual', 'recovery'] as const)(
  'distinguishes a fresh queued run from its accepted original on exit (%s)', async (source) => {
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const h = makeHarness({ runnerImpl: async (_schedule, ctx) => {
      await ctx.onSessionBound?.('busy-task');
      ctx.onQueueWaitStart?.();
      entered();
      return new Promise<FireResult>((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new Error('provider closed')), { once: true });
      });
    } });
    await h.scheduler.start();
    const schedule = await h.scheduler.create(baseInput);
    if (source === 'recovery') {
      await h.storage.insertRun({ id: 'old-run', scheduleId: schedule.id, sessionId: 'busy-task',
        firedAt: h.clock.now() - 5000, status: 'interrupted', errorMsg: 'app restarted' });
      h.storage.claimInterruptedRun = async () => h.storage.updateRun('old-run', { status: 'running' });
    }
    h.clock.setTo(schedule.nextFireAt!);
    const pending = source === 'recovery'
      ? (await h.scheduler.resumeInterruptedRun('busy-task'))!.completion
      : source === 'automatic' ? h.scheduler.tick() : h.scheduler.runNow(schedule.id);
    await ready;
    await h.scheduler.stop({ interrupted: true });
    await pending;
    expect([...h.storage.runs.values()]).toEqual([expect.objectContaining({
      status: source === 'recovery' ? 'interrupted' : 'aborted', sessionId: 'busy-task',
    })]);
    expect(h.scheduler.resolveInflightRunForSession('busy-task')).toBeUndefined();
  },
);

it('keeps the original fire context while claiming an interrupted run', async () => {
  const storage = new InMemoryStorage();
  let owner = 'a';
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const h = makeHarness({ storage, captureFireContext: () => {
    const captured = owner;
    return () => { if (owner !== captured) throw new Error('owner changed'); };
  } });
  const schedule = await h.scheduler.create(baseInput);
  const oldRun: ScheduleRun = { id: 'old-run', scheduleId: schedule.id,
    sessionId: 'original-task', firedAt: h.clock.now() - 5000, status: 'interrupted' };
  await storage.insertRun(oldRun);
  storage.claimInterruptedRun = vi.fn(async () => {
    entered();
    await gate;
    return storage.updateRun(oldRun.id, { status: 'running' });
  });
  await h.scheduler.start();
  const resume = h.scheduler.resumeInterruptedRun('original-task');
  await started;
  owner = 'b';
  release();
  const result = await resume;
  await expect(result!.completion).rejects.toThrow('owner changed');
  expect(h.fireCalls).toHaveLength(0);
  expect(storage.runs.get(oldRun.id)?.status).toBe('interrupted');
  await h.scheduler.stop();
});

it('keeps a pending interrupted-run claim active when excluding a different run on the same target', async () => {
  const storage = new InMemoryStorage();
  const sessionId = 'shared-task';
  let releaseRun!: (result: FireResult) => void;
  let markRunEntered!: (runId: string) => void;
  const runEntered = new Promise<string>(resolve => { markRunEntered = resolve; });
  const runGate = new Promise<FireResult>(resolve => { releaseRun = resolve; });
  let releaseClaim!: () => void;
  const claimGate = new Promise<void>(resolve => { releaseClaim = resolve; });
  storage.claimInterruptedRun = async () => {
    await claimGate;
    return null;
  };
  const h = makeHarness({ storage, runnerImpl: async (_schedule, ctx) => {
    markRunEntered(ctx.runId);
    return runGate;
  } });
  const schedule = await h.scheduler.create({ ...baseInput, targetSessionId: sessionId });
  await h.scheduler.start();
  const running = h.scheduler.runNow(schedule.id);
  const excludedRunId = await runEntered;
  let resume: ReturnType<Scheduler['resumeInterruptedRun']> | undefined;
  try {
    expect(h.scheduler.hasInflightRunForSession(sessionId, excludedRunId)).toBe(false);
    resume = h.scheduler.resumeInterruptedRun(sessionId);
    expect(h.scheduler.hasInflightRunForSession(sessionId, excludedRunId)).toBe(true);
    releaseClaim();
    expect(await resume).toBeNull();
    expect(h.scheduler.hasInflightRunForSession(sessionId, excludedRunId)).toBe(false);
  } finally {
    releaseClaim();
    releaseRun({ sessionId });
    await Promise.allSettled([running, resume]);
    await h.scheduler.stop();
  }
});

it.each(['none', 'read-rejected', 'schedule-missing', 'pre-enqueue-rejected', 'finish-rejected'] as const)(
  'restores the same run and silence lookup after restart (%s)', async (failure) => {
  const storage = new InMemoryStorage();
  const clock = new FakeClock();
  let finish!: (result: FireResult) => void;
  let rejectedBeforeAccept = false;
  const h = makeHarness({ storage, clock, runnerImpl: async (_schedule, ctx) => {
    if (failure === 'pre-enqueue-rejected' && !rejectedBeforeAccept) {
      rejectedBeforeAccept = true;
      throw new Error('continuation enqueue unavailable');
    }
    await ctx.onSessionBound?.(ctx.resumeSessionId!);
    ctx.onTurnActive?.(ctx.resumeSessionId!);
    return new Promise<FireResult>((resolve) => { finish = resolve; });
  } });
  const schedule = await h.scheduler.create(baseInput);
  const oldRun: ScheduleRun = { id: 'old-run', scheduleId: schedule.id,
    sessionId: 'original-task', firedAt: clock.now() - 5000,
    status: 'interrupted', errorMsg: 'app restarted', costAttribution: 'exact' };
  await storage.insertRun(oldRun);
  storage.claimInterruptedRun = vi.fn(async () => {
    if (storage.runs.get(oldRun.id)?.status !== 'interrupted') return null;
    return storage.updateRun(oldRun.id, { status: 'running', errorMsg: undefined });
  });
  await h.scheduler.start();
  await h.scheduler.tick();
  expect(storage.claimInterruptedRun).not.toHaveBeenCalled();
  expect(h.fireCalls).toHaveLength(0);
  if (failure === 'read-rejected' || failure === 'schedule-missing' || failure === 'pre-enqueue-rejected') {
    const get = vi.spyOn(storage, 'get');
    if (failure === 'read-rejected') get.mockRejectedValueOnce(new Error('storage unavailable'));
    else if (failure === 'schedule-missing') get.mockResolvedValueOnce(null);
    const failed = await h.scheduler.resumeInterruptedRun('original-task');
    await expect(failed!.completion).rejects.toThrow(
      failure === 'read-rejected' ? 'storage unavailable'
        : failure === 'schedule-missing' ? 'Schedule not found' : 'continuation enqueue unavailable',
    );
    expect(storage.runs.get(oldRun.id)).toMatchObject({ status: 'interrupted', sessionId: oldRun.sessionId, costAttribution: 'exact' });
    expect(h.fireCalls).toHaveLength(failure === 'pre-enqueue-rejected' ? 1 : 0);
    expect(h.scheduler.resolveInflightRunForSession('original-task')).toBeUndefined();
  }
  const resumed = await h.scheduler.resumeInterruptedRun('original-task');
  expect(resumed).not.toBeNull();
  await expect(h.scheduler.resumeInterruptedRun('original-task')).rejects.toThrow('already continuing');
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  expect(h.fireCalls[0]!.ctx).toMatchObject({ runId: oldRun.id, firedAt: oldRun.firedAt, resumeSessionId: oldRun.sessionId });
  expect(h.scheduler.resolveInflightRunForSession('original-task')).toBe(oldRun.id);
  expect(h.scheduler.hasInflightRunForSession('original-task', oldRun.id)).toBe(false);
  expect(h.scheduler.silenceRun(oldRun.id)).toBe(true);
  if (failure === 'finish-rejected') {
    vi.spyOn(storage, 'update').mockRejectedValueOnce(new Error('completion metadata unavailable'));
  }
  finish({ sessionId: 'original-task', resultText: 'continued and completed' });
  if (failure === 'finish-rejected') {
    await expect(resumed!.completion).rejects.toThrow('completion metadata unavailable');
    expect(await h.scheduler.resumeInterruptedRun('original-task')).toBeNull();
  } else await resumed!.completion;
  await vi.waitFor(() => expect(storage.runs.get(oldRun.id)?.status).toBe('success'));
  expect(storage.runs.size).toBe(1);
  expect(storage.runs.get(oldRun.id)).toMatchObject({ firedAt: oldRun.firedAt,
    errorMsg: undefined, resultText: 'continued and completed', readAt: clock.now() });
  await h.scheduler.stop();
});

it.each(['running', 'interrupted'] as const)('keeps an unfinished Once idle through startup and sweeps (%s)', async (status) => {
  const h = makeHarness();
  const schedule = await h.scheduler.create({ ...baseInput, recurring: false, intervalMs: 90_000 });
  await h.storage.claimDueFire(schedule.id, schedule.nextFireAt!);
  await h.storage.insertRun({ id: 'original-once', scheduleId: schedule.id, sessionId: 'original-task',
    firedAt: h.clock.now(), heartbeatAt: h.clock.now(), status });
  await h.scheduler.start();
  try {
    for (let step = 0; step < 10; step++) {
      h.clock.advance(30_000);
      await h.scheduler.tick();
    }
    expect(h.fireCalls).toHaveLength(0);
    expect(h.storage.runs.size).toBe(1);
    expect(h.storage.runs.get('original-once')?.status).toBe('interrupted');
    expect(await h.storage.get(schedule.id)).toMatchObject({ status: 'active', nextFireAt: undefined });
  } finally { await h.scheduler.stop(); }
});

it.each([
  ['automatic', false], ['automatic', true],
  ['manual', false], ['manual', true],
] as const)('preserves %s completion scheduling after restart (recurring=%s)', async (source, recurring) => {
  const storage = new InMemoryStorage();
  const clock = new FakeClock();
  let reject!: (error: Error) => void;
  const original = makeHarness({ storage, clock, runnerImpl: async (_schedule, ctx) => {
    await ctx.onSessionBound?.('original-task');
    ctx.onTurnActive?.('original-task');
    return new Promise<FireResult>((_resolve, fail) => { reject = fail; });
  } });
  await original.scheduler.start();
  const schedule = await original.scheduler.create({ ...baseInput, recurring, intervalMs: 120_000 });
  clock.setTo(schedule.nextFireAt!);
  const pending = source === 'automatic'
    ? original.scheduler.tick() : original.scheduler.runNow(schedule.id);
  await vi.waitFor(() => expect(reject).toBeTypeOf('function'));
  const interrupted = original.fireCalls[0]!.ctx;
  await original.scheduler.stop({ interrupted: true });
  reject(new Error('provider closed'));
  await pending;
  storage.claimInterruptedRun = vi.fn(async () =>
    storage.updateRun(interrupted.runId, { status: 'running', errorMsg: undefined }));
  const restarted = makeHarness({ storage, clock });
  await restarted.scheduler.start();
  const nextBefore = (await storage.get(schedule.id))!.nextFireAt;
  if (!recurring) {
    clock.advance(600_000);
    await restarted.scheduler.tick();
    expect(restarted.fireCalls).toHaveLength(0);
    expect(storage.runs.get(interrupted.runId)?.status).toBe('interrupted');
  }
  clock.advance(30_000);
  const resumed = await restarted.scheduler.resumeInterruptedRun('original-task');
  await resumed!.completion;
  const completed = (await storage.get(schedule.id))!;
  expect(completed.lastFiredAt).toBe(interrupted.firedAt);
  expect(completed.lastFinishedAt).toBe(clock.now());
  expect(completed.status).toBe(source === 'automatic' && !recurring ? 'expired' : 'active');
  expect(completed.nextFireAt).toBe(source === 'automatic'
    ? recurring ? clock.now() + 120_000 : undefined
    : nextBefore);
  if (!recurring) {
    clock.advance(600_000);
    await restarted.scheduler.tick();
    expect(restarted.fireCalls).toHaveLength(1);
  }
  expect(storage.runs.size).toBe(1);
  expect(storage.runs.get(interrupted.runId)?.status).toBe('success');
  await restarted.scheduler.stop();
});

it.each([false, true].flatMap((recurring) => [false, true].flatMap((failed) =>
  ['before-read', 'after-read'].map((timing) => ({ recurring, failed, timing })),
)))('keeps newer completion scheduling during recovery ($recurring, $failed, $timing)', async ({ recurring, failed, timing }) => {
  let finishNewer!: () => void;
  let finishRecovery!: () => void;
  const h = makeHarness({ runnerImpl: async (_schedule, ctx) => {
    await ctx.onSessionBound?.(ctx.resumeSessionId ?? 'newer-task');
    ctx.onTurnActive?.(ctx.resumeSessionId ?? 'newer-task');
    if (ctx.resumeSessionId) {
      await new Promise<void>((resolve) => { finishRecovery = resolve; });
      if (failed) throw new Error('continuation failed');
    } else {
      await new Promise<void>((resolve) => { finishNewer = resolve; });
    }
    return { sessionId: ctx.resumeSessionId ?? 'newer-task' };
  } });
  await h.scheduler.start();
  const schedule = await h.scheduler.create({ ...baseInput, recurring, intervalMs: 120_000 });
  const oldRun: ScheduleRun = { id: 'interrupted-run', scheduleId: schedule.id,
    sessionId: 'original-task', firedAt: h.clock.now() - 5000,
    status: 'interrupted', errorMsg: 'app restarted' };
  await h.storage.insertRun(oldRun);
  h.storage.claimInterruptedRun = async () => h.storage.updateRun(oldRun.id, { status: 'running' });
  h.clock.setTo(schedule.nextFireAt!);
  const newer = h.scheduler.tick();
  await vi.waitFor(() => expect(finishNewer).toBeTypeOf('function'));
  const recovered = await h.scheduler.resumeInterruptedRun('original-task');
  await vi.waitFor(() => expect(finishRecovery).toBeTypeOf('function'));
  let newerSchedule!: Schedule;
  const read = h.storage.get.bind(h.storage);
  const completeNewer = async () => {
    if (timing === 'after-read') h.clock.advance(10_000);
    finishNewer();
    await newer;
    newerSchedule = (await read(schedule.id))!;
  };
  if (timing === 'before-read') await completeNewer();
  else vi.spyOn(h.storage, 'get').mockImplementationOnce(async (id) => {
    const stale = await read(id);
    await completeNewer();
    return stale;
  });
  h.clock.advance(30_000);
  finishRecovery();
  await recovered!.completion;
  expect(newerSchedule.lastFiredAt).toBeGreaterThan(oldRun.firedAt);
  expect(await h.storage.get(schedule.id)).toMatchObject({
    lastFiredAt: newerSchedule.lastFiredAt,
    nextFireAt: newerSchedule.nextFireAt,
    status: newerSchedule.status,
    lastFinishedAt: h.clock.now(),
  });
  expect(h.storage.runs.get(oldRun.id)?.status).toBe(failed ? 'failed' : 'success');
  expect(h.storage.runs.size).toBe(2);
  await h.scheduler.stop();
});

class FakeClock {
  current = Date.UTC(2026, 0, 1, 0, 0, 30);
  now(): number {
    return this.current;
  }
  advance(ms: number): void {
    this.current += ms;
  }
  setTo(ms: number): void {
    this.current = ms;
  }
}

const baseInput = {
  name: 'test',
  prompt: 'do thing',
  kind: 'cron',
  cronExpr: '* * * * *',
  timezone: 'UTC',
  recurring: true,
  agentKind: 'claude-code',
  useWorktree: false,
  notify: { desktop: false, feishu: false },
} satisfies CreateScheduleInput;

function makeIdGen(): () => string {
  let n = 0;
  return () => `id-${++n}`;
}

interface FireCall {
  schedule: Schedule;
  ctx: FireContext;
}

interface Harness {
  scheduler: Scheduler;
  storage: InMemoryStorage;
  clock: FakeClock;
  runner: ScheduleRunner & { fire: ReturnType<typeof vi.fn> };
  fireCalls: FireCall[];
}

function makeHarness(opts?: {
  runnerImpl?: (s: Schedule, ctx: FireContext) => Promise<FireResult>;
  runnerOverride?: ScheduleRunner & { fire: (s: Schedule, ctx: FireContext) => Promise<FireResult> };
  residentDeliveryOwner?: 'scheduler' | 'runner';
  ensureResidentExecutor?: (input: ResidentExecutorEnsureInput) => Promise<void>;
  releaseResidentExecutor?: (input: ResidentExecutorReleaseInput) => Promise<void>;
  refreshResidentSchedule?: (schedule: Schedule) => void;
  captureFireContext?: () => () => void;
  isManagedWorkspaceDir?: (dir: string) => boolean;
  validateModelSelection?: (schedule: Schedule, previous?: Schedule) => Promise<void>;
  validateTargetSession?: (
    targetSessionId: string,
    operation: 'create' | 'update' | 'fire',
    selection: Pick<Schedule, 'modelAgentKind'>,
  ) => Promise<void>;
  storage?: InMemoryStorage;
  clock?: FakeClock;
  generateId?: () => string;
  passive?: boolean;
  maxConcurrentRuns?: number;
  getMaxConcurrentRuns?: () => number;
  maxConcurrentPrechecks?: number;
  runStallMs?: number;
  runStallAbortGraceMs?: number;
  suspendGapMs?: number;
  didSystemSuspendSince?: (sinceMs: number) => boolean | undefined;
  preGateStorageTimeoutMs?: number;
  logger?: Logger;
  canTick?: ConstructorParameters<typeof Scheduler>[0]['canTick'];
  releaseScheduleProcesses?: ConstructorParameters<typeof Scheduler>[0]['releaseScheduleProcesses'];
  canManageAutomaticSchedule?: (schedule: Schedule) => boolean;
  assertScheduleAvailable?: (schedule: Schedule) => void;
  resolvePreRunPlugin?: (pluginId: string) => string;
}): Harness {
  const storage = opts?.storage ?? new InMemoryStorage();
  const clock = opts?.clock ?? new FakeClock();
  const fireCalls: FireCall[] = [];
  const impl =
    opts?.runnerImpl ??
    (async (s: Schedule) => ({ sessionId: `sess-${s.id}` }));
  const runner = opts?.runnerOverride ?? {
    fire: vi.fn(async (s: Schedule, ctx: FireContext) => {
      fireCalls.push({ schedule: s, ctx });
      return impl(s, ctx);
    }),
    ...(opts?.ensureResidentExecutor ? { ensureResidentExecutor: opts.ensureResidentExecutor } : {}),
    ...(opts?.releaseResidentExecutor ? { releaseResidentExecutor: opts.releaseResidentExecutor } : {}),
    ...(opts?.refreshResidentSchedule ? { refreshResidentSchedule: opts.refreshResidentSchedule } : {}),
  };
  const scheduler = new Scheduler({
    storage,
    runner,
    residentDeliveryOwner: opts?.residentDeliveryOwner,
    releaseScheduleProcesses: opts?.releaseScheduleProcesses,
    captureFireContext: opts?.captureFireContext,
    clock,
    generateId: opts?.generateId ?? makeIdGen(),
    tickIntervalMs: 60_000_000,
    isManagedWorkspaceDir: opts?.isManagedWorkspaceDir,
    validateTargetSession: opts?.validateTargetSession,
    validateModelSelection: opts?.validateModelSelection,
    passive: opts?.passive,
    maxConcurrentRuns: opts?.maxConcurrentRuns,
    getMaxConcurrentRuns: opts?.getMaxConcurrentRuns,
    maxConcurrentPrechecks: opts?.maxConcurrentPrechecks,
    runStallMs: opts?.runStallMs,
    runStallAbortGraceMs: opts?.runStallAbortGraceMs,
    suspendGapMs: opts?.suspendGapMs ?? 0,
    didSystemSuspendSince: opts?.didSystemSuspendSince,
    preGateStorageTimeoutMs: opts?.preGateStorageTimeoutMs,
    logger: opts?.logger,
    canTick: opts?.canTick,
    canManageAutomaticSchedule: opts?.canManageAutomaticSchedule,
    assertScheduleAvailable: opts?.assertScheduleAvailable,
    resolvePreRunPlugin: opts?.resolvePreRunPlugin,
    instanceId: 'test-scheduler',
    processId: 1234,
  });
  return { scheduler, storage, clock, runner: runner as Harness['runner'], fireCalls };
}

describe('Scheduler', () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it('persists a moved automation paused without arming it, and reuses it after restart', async () => {
    const input = { ...baseInput, targetSessionId: 'moved-task', intervalMs: 1_000 };
    const move = { id: 'task-move-paused', paused: true };
    await h.scheduler.start();
    const insert = vi.spyOn(h.storage, 'insert');
    let saved: Schedule;
    try {
      saved = await h.scheduler.restoreMovedSchedule(input, move);
      expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        id: move.id, status: 'paused', nextFireAt: undefined,
      }));
      h.clock.advance(2_000);
      await h.scheduler.tick();
      expect(h.runner.fire).not.toHaveBeenCalled();
    } finally {
      await h.scheduler.stop();
    }

    const reopened = makeHarness({ storage: h.storage, clock: h.clock });
    await reopened.scheduler.start();
    try {
      expect(await reopened.scheduler.restoreMovedSchedule(input, move)).toEqual(saved);
      expect(insert).toHaveBeenCalledOnce();
      h.clock.advance(2_000);
      await reopened.scheduler.tick();
      expect(reopened.runner.fire).not.toHaveBeenCalled();
    } finally {
      await reopened.scheduler.stop();
    }
  });

  it('settles a moved automation against the version it reads inside the automation lock', async () => {
    const created = await h.scheduler.create({ ...baseInput, name: 'Weekly' });
    const unchanged = (current: Schedule | null) => (current?.name === 'Weekly' ? 'delete' as const : 'keep' as const);
    const edit = h.scheduler.update(created.id, { name: 'Edited' });
    const settle = h.scheduler.settleMovedSchedule(created.id, unchanged);
    await edit;
    expect(await settle).toBe('kept');
    expect(await h.scheduler.get(created.id)).toMatchObject({ name: 'Edited', status: 'active' });
    expect(await h.scheduler.settleMovedSchedule(created.id, () => 'pause')).toBe('paused');
    expect(await h.scheduler.get(created.id)).toMatchObject({ name: 'Edited', status: 'paused' });
    const settleFirst = h.scheduler.settleMovedSchedule(created.id, (current) =>
      current?.name === 'Edited' ? 'delete' : 'keep');
    const lateEdit = h.scheduler.update(created.id, { name: 'Too late' });
    expect(await settleFirst).toBe('deleted');
    await expect(lateEdit).rejects.toThrow();
    expect(await h.scheduler.get(created.id)).toBeNull();
    expect(await h.scheduler.settleMovedSchedule(created.id, () => 'delete')).toBe('kept');
  });

  it('does not accept a moved schedule ID or status from ordinary create input', async () => {
    const input = { ...baseInput, id: 'task-move-attempt', status: 'paused' };
    const created = await h.scheduler.create(input);
    expect(created).toMatchObject({ id: 'id-1', status: 'active' });
    expect(await h.scheduler.get(input.id)).toBeNull();
  });

  it('keeps due-fire alive when the pre-gate DB sync never settles', async () => {
    const warn = vi.fn();
    const local = makeHarness({ logger: { warn }, preGateStorageTimeoutMs: 20 });
    const schedule = await local.scheduler.create(baseInput);
    vi.spyOn(local.storage, 'listActive').mockImplementation(
      () => new Promise<Schedule[]>(() => {}),
    );
    local.clock.setTo(schedule.nextFireAt!);
    const settled = await Promise.race([
      local.scheduler.tick().then(() => 'tick' as const),
      // real-wait: 挂死哨兵 —— 必须显著大于修复路径的 20ms storage 上限,让旧代码的无界 await 稳定判 hung 而非偶发竞态
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(settled).toBe('tick');
    expect(local.fireCalls).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      'scheduler: pre-gate storage await timed out — skipping phase so due-fire can proceed',
      expect.objectContaining({ phase: 'listActive' }),
    );
  });

  it('skips dispatch of an expired schedule when its persist await never settles', async () => {
    const warn = vi.fn();
    const local = makeHarness({ logger: { warn }, preGateStorageTimeoutMs: 20 });
    const expireAt = local.clock.now() + 60_000;
    await local.scheduler.create({ ...baseInput, expireAt });
    vi.spyOn(local.storage, 'update').mockImplementation(
      () => new Promise<Schedule | null>(() => {}),
    );
    local.clock.setTo(expireAt + 1);
    const settled = await Promise.race([
      local.scheduler.tick().then(() => 'tick' as const),
      // real-wait: 挂死哨兵 —— 必须显著大于修复路径的 20ms storage 上限,让旧代码的无界 await 稳定判 hung 而非偶发竞态
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(settled).toBe('tick');
    expect(local.fireCalls).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      'scheduler: pre-gate storage await timed out — skipping phase so due-fire can proceed',
      expect.objectContaining({ phase: 'expireSchedule' }),
    );
  });

  it('bounds the whole expire scan so healthy due schedules still fire', async () => {
    const warn = vi.fn();
    const local = makeHarness({ logger: { warn }, preGateStorageTimeoutMs: 60 });
    const expireAt = local.clock.now() + 60_000;
    for (let i = 0; i < 3; i++) {
      await local.scheduler.create({ ...baseInput, name: `expired-${i}`, expireAt });
    }
    await local.scheduler.create({ ...baseInput, name: 'healthy-due' });
    const realUpdate = local.storage.update.bind(local.storage);
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) =>
      patch.status === 'expired'
        ? new Promise<Schedule | null>(() => {})
        : realUpdate(id, patch, expected),
    );
    local.clock.setTo(expireAt + 1);
    const settled = await Promise.race([
      local.scheduler.tick().then(() => 'tick' as const),
      // real-wait: 挂死哨兵 —— 必须显著大于共享预算(60ms),让旧代码的无界 await 稳定判 hung
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(settled).toBe('tick');
    expect(local.fireCalls).toHaveLength(1);
    expect(local.fireCalls[0]!.schedule.name).toBe('healthy-due');
    expect(warn).toHaveBeenCalledWith(
      'scheduler: pre-gate storage await timed out — skipping phase so due-fire can proceed',
      expect.objectContaining({ phase: 'expireSchedule' }),
    );
  });

  it('emits changed when the expiry write commits after the timeout', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 30 });
    const expireAt = local.clock.now() + 60_000;
    const schedule = await local.scheduler.create({ ...baseInput, expireAt });
    const realUpdate = local.storage.update.bind(local.storage);
    let releaseUpdate!: (value: Schedule | null) => void;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) =>
      patch.status === 'expired'
        ? new Promise<Schedule | null>((resolve) => { releaseUpdate = resolve; })
        : realUpdate(id, patch, expected),
    );
    const changed: string[] = [];
    local.scheduler.on('changed', (e: { scheduleId: string }) => changed.push(e.scheduleId));
    local.clock.setTo(expireAt + 1);
    const settled = await Promise.race([
      local.scheduler.tick().then(() => 'tick' as const),
      // real-wait: 挂死哨兵 —— 修复路径 30ms 内完成,旧代码的无界 await 稳定判 hung
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(settled).toBe('tick');
    expect(changed).not.toContain(schedule.id);
    releaseUpdate(await realUpdate(schedule.id, { status: 'expired', nextFireAt: undefined }, schedule));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(changed).toContain(schedule.id);
  });

  it('keeps one in-flight expiry write per schedule when storage never settles', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 20 });
    const expireAt = local.clock.now() + 60_000;
    await local.scheduler.create({ ...baseInput, expireAt });
    const realUpdate = local.storage.update.bind(local.storage);
    let expiryWrites = 0;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) => {
      if (patch.status === 'expired') {
        expiryWrites += 1;
        return new Promise<Schedule | null>(() => {});
      }
      return realUpdate(id, patch, expected);
    });
    local.clock.setTo(expireAt + 1);
    const runTick = async () => {
      const settled = await Promise.race([
        local.scheduler.tick().then(() => 'tick' as const),
        // real-wait: 挂死哨兵 —— 必须显著大于修复路径的 20ms storage 上限,让旧代码的无界 await 稳定判 hung 而非偶发竞态
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1000)),
      ]);
      expect(settled).toBe('tick');
    };
    await runTick();
    await runTick();
    expect(expiryWrites).toBe(1);
    expect(local.fireCalls).toHaveLength(0);
  });

  it('keeps a schedule that was extended while its expiry reply was still late', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 30 });
    const createdAt = local.clock.now();
    const expireAt = createdAt + 60_000;
    const schedule = await local.scheduler.create({ ...baseInput, intervalMs: 15_000, expireAt });
    const realUpdate = local.storage.update.bind(local.storage);
    let releaseExpire!: (value: Schedule | null) => void;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) =>
      patch.status === 'expired'
        ? new Promise<Schedule | null>((resolve) => { releaseExpire = resolve; })
        : realUpdate(id, patch, expected),
    );
    local.clock.setTo(expireAt + 1);
    const settled = await Promise.race([
      local.scheduler.tick().then(() => 'tick' as const),
      // real-wait: 挂死哨兵 —— 修复路径 30ms 内完成,旧代码的无界 await 稳定判 hung
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(settled).toBe('tick');
    expect(local.fireCalls).toHaveLength(0);

    const extended = await local.scheduler.update(schedule.id, { expireAt: expireAt + 3_600_000 });
    expect(extended.status).toBe('active');

    releaseExpire({ ...schedule, status: 'expired', nextFireAt: undefined, updatedAt: expireAt + 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    local.clock.setTo(expireAt + 2_000);
    await local.scheduler.tick();
    expect(local.fireCalls).toHaveLength(1);
    expect(local.fireCalls[0]!.schedule.id).toBe(schedule.id);
  });

  it('drops an expiry reply that arrives after stop', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 30 });
    const changed: string[] = [];
    local.scheduler.on('changed', (e: { scheduleId: string }) => changed.push(e.scheduleId));
    const expireAt = local.clock.now() + 60_000;
    const schedule = await local.scheduler.create({ ...baseInput, expireAt });
    const realUpdate = local.storage.update.bind(local.storage);
    let releaseExpire!: (value: Schedule | null) => void;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) =>
      patch.status === 'expired'
        ? new Promise<Schedule | null>((resolve) => { releaseExpire = resolve; })
        : realUpdate(id, patch, expected),
    );
    local.clock.setTo(expireAt + 1);
    const settled = await Promise.race([
      local.scheduler.tick().then(() => 'tick' as const),
      // real-wait: 挂死哨兵 —— 修复路径 30ms 内完成,旧代码的无界 await 稳定判 hung
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(settled).toBe('tick');

    await local.scheduler.stop();
    changed.length = 0;

    releaseExpire({ ...schedule, status: 'expired', nextFireAt: undefined, updatedAt: expireAt + 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(changed).toEqual([]);
  });

  it('keeps the in-flight dispatch snapshot when the expiry reply arrives late', async () => {
    const local = makeHarness({
      preGateStorageTimeoutMs: 30,
      runnerImpl: async () => new Promise<FireResult>(() => {}),
    });
    const createdAt = local.clock.now();
    const expireAt = createdAt + 60_000;
    const schedule = await local.scheduler.create({ ...baseInput, intervalMs: 15_000, expireAt });
    const realUpdate = local.storage.update.bind(local.storage);
    let releaseExpire!: (value: Schedule | null) => void;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) =>
      patch.status === 'expired'
        ? new Promise<Schedule | null>((resolve) => { releaseExpire = resolve; })
        : realUpdate(id, patch, expected),
    );
    local.clock.setTo(expireAt + 1);
    const settled = await Promise.race([
      local.scheduler.tick().then(() => 'tick' as const),
      // real-wait: 挂死哨兵 —— 修复路径 30ms 内完成,旧代码的无界 await 稳定判 hung
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(settled).toBe('tick');

    const extended = await local.scheduler.update(schedule.id, { expireAt: expireAt + 3_600_000 });
    expect(extended.status).toBe('active');

    local.clock.setTo(expireAt + 2_000);
    void local.scheduler.tick().catch(() => undefined);
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(local.fireCalls).toHaveLength(1);
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(true);

    releaseExpire({ ...schedule, status: 'expired', nextFireAt: undefined, updatedAt: expireAt + 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(true);

    await local.scheduler.stop();
  });

  it('drops an expiry reply that arrives after a stop during the expiry wait', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 200 });
    const changed: string[] = [];
    local.scheduler.on('changed', (e: { scheduleId: string }) => changed.push(e.scheduleId));
    const expireAt = local.clock.now() + 60_000;
    const schedule = await local.scheduler.create({ ...baseInput, expireAt });
    const realUpdate = local.storage.update.bind(local.storage);
    let releaseExpire!: (value: Schedule | null) => void;
    let expireLaunched = false;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) => {
      if (patch.status === 'expired') {
        expireLaunched = true;
        return new Promise<Schedule | null>((resolve) => { releaseExpire = resolve; });
      }
      return realUpdate(id, patch, expected);
    });
    local.clock.setTo(expireAt + 1);
    const tickPromise = local.scheduler.tick();
    for (let i = 0; i < 100 && !expireLaunched; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(expireLaunched).toBe(true);

    await local.scheduler.stop();
    changed.length = 0;
    await tickPromise;

    releaseExpire({ ...schedule, status: 'expired', nextFireAt: undefined, updatedAt: expireAt + 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(changed).toEqual([]);
  });

  it('refreshes the dispatch guard from the original read when the sync read is late', async () => {
    const local = makeHarness({
      logger: { warn: vi.fn() },
      preGateStorageTimeoutMs: 30,
      runnerImpl: async () => new Promise<FireResult>(() => {}),
    });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    const expireAt = createdAt + 60_000;
    const schedule = await local.scheduler.create({ ...baseInput, intervalMs: 15_000, expireAt });

    local.clock.setTo(schedule.nextFireAt!);
    void local.scheduler.tick().catch(() => undefined);
    for (let i = 0; i < 100 && local.fireCalls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(local.fireCalls).toHaveLength(1);
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(true);

    const expiredRow: Schedule = {
      ...schedule,
      status: 'expired',
      nextFireAt: undefined,
      expireAt: createdAt - 1,
      updatedAt: createdAt + 1,
    };
    local.storage.schedules.set(schedule.id, expiredRow);

    let releaseRead!: (value: Schedule | null) => void;
    const lateRead = new Promise<Schedule | null>((resolve) => { releaseRead = resolve; });
    let reads = 0;
    const realGet = local.storage.get.bind(local.storage);
    vi.spyOn(local.storage, 'get').mockImplementation(async (id: string) => {
      if (id !== schedule.id) return realGet(id);
      reads += 1;
      if (reads > 1) return new Promise<Schedule | null>(() => {});
      return lateRead;
    });

    local.clock.advance(30_000);
    await local.scheduler.tick();

    releaseRead(expiredRow);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(false);
    expect(reads).toBe(1);

    await local.scheduler.stop();
  });

  it('reconciles the expiry cache from the original fallback read when it is late', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 30 });
    const createdAt = local.clock.now();
    const expireAt = createdAt + 2_000;
    const schedule = await local.scheduler.create({ ...baseInput, intervalMs: 1_000, expireAt });
    const realUpdate = local.storage.update.bind(local.storage);
    const realGet = local.storage.get.bind(local.storage);
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) =>
      patch.status === 'expired' ? Promise.resolve(null) : realUpdate(id, patch, expected),
    );
    const extended: Schedule = {
      ...schedule,
      expireAt: createdAt + 3_600_000,
      nextFireAt: createdAt + 1_500,
      updatedAt: createdAt + 1_200,
    };
    let releaseRead!: (value: Schedule | null) => void;
    let reads = 0;
    let reconciled = false;
    vi.spyOn(local.storage, 'get').mockImplementation(async (id: string) => {
      if (id !== schedule.id) return realGet(id);
      reads += 1;
      if (reads === 1) return await new Promise<Schedule | null>((resolve) => { releaseRead = resolve; });
      if (!reconciled) return new Promise<Schedule | null>(() => {});
      return realGet(id);
    });

    await local.scheduler.tick();
    local.storage.schedules.set(schedule.id, extended);
    local.clock.setTo(expireAt);
    await local.scheduler.tick();

    releaseRead(extended);
    await new Promise((resolve) => setTimeout(resolve, 0));
    reconciled = true;
    expect(reads).toBe(1);

    local.clock.setTo(expireAt + 1);
    await local.scheduler.tick();
    expect(local.fireCalls).toHaveLength(1);
  });

  it('keeps a stalled replan single-flight across ticks', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      const realGet = h.storage.get.bind(h.storage);
      let replanReads = 0;
      vi.spyOn(h.storage, 'get').mockImplementation(async (id: string) => {
        if (id !== sch.id) return realGet(id);
        replanReads += 1;
        if (replanReads === 1) throw new Error('storage unavailable');
        return new Promise<Schedule | null>(() => {});
      });
      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a newer run replan past a wedged older one', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      const realGet = h.storage.get.bind(h.storage);
      let replanReads = 0;
      let mode: 'fail' | 'wedge' | 'real' = 'real';
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        replanReads += 1;
        if (mode === 'wedge') return new Promise<Schedule | null>(() => {});
        if (mode === 'fail') return Promise.reject(new Error('storage unavailable'));
        return realGet(id);
      });

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      mode = 'fail';
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      mode = 'wedge';
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      mode = 'real';
      await h.scheduler.update(sch.id, { intervalMs: 1_800_000 });
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toEqual(expect.any(Number));
      h.clock.advance(1_800_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      mode = 'fail';
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      mode = 'real';
      for (let i = 0; i < 3; i += 1) {
        void h.scheduler.tick();
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toEqual(expect.any(Number));

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a wedged replan from re-arming after a newer one concluded', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      const realGet = h.storage.get.bind(h.storage);
      const realUpdate = h.storage.update.bind(h.storage);
      let rejectWedged!: (reason: Error) => void;
      let mode: 'fail' | 'wedge' | 'real' = 'real';
      const replanWrites: (number | undefined)[] = [];
      vi.spyOn(h.storage, 'update').mockImplementation((id, patch, expected) => {
        if (patch.nextFireAt !== undefined) replanWrites.push(patch.nextFireAt);
        return realUpdate(id, patch, expected);
      });
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        if (mode === 'wedge') {
          return new Promise<Schedule | null>((_resolve, reject) => { rejectWedged = reject; });
        }
        if (mode === 'fail') return Promise.reject(new Error('storage unavailable'));
        return realGet(id);
      });

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      mode = 'fail';
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();
      mode = 'wedge';
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      mode = 'real';
      await h.scheduler.update(sch.id, { intervalMs: 1_800_000 });
      h.clock.advance(1_800_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toEqual(expect.any(Number));

      replanWrites.length = 0;
      h.clock.advance(1_800_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      rejectWedged(new Error('storage unavailable'));
      await vi.advanceTimersByTimeAsync(100);
      for (let i = 0; i < 3; i += 1) {
        void h.scheduler.tick();
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(replanWrites).toEqual([]);
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an in-budget expiry completion that lands after a stop', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 5_000 });
    const changed: string[] = [];
    local.scheduler.on('changed', (e: { scheduleId: string }) => changed.push(e.scheduleId));
    const expireAt = local.clock.now() + 60_000;
    const schedule = await local.scheduler.create({ ...baseInput, expireAt });
    const realUpdate = local.storage.update.bind(local.storage);
    let releaseExpire!: (value: Schedule | null) => void;
    let expireLaunched = false;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) => {
      if (patch.status === 'expired') {
        expireLaunched = true;
        return new Promise<Schedule | null>((resolve) => { releaseExpire = resolve; });
      }
      return realUpdate(id, patch, expected);
    });
    local.clock.setTo(expireAt + 1);
    const tickPromise = local.scheduler.tick();
    for (let i = 0; i < 100 && !expireLaunched; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(expireLaunched).toBe(true);

    await local.scheduler.stop();
    changed.length = 0;
    releaseExpire({ ...schedule, status: 'expired', nextFireAt: undefined, updatedAt: expireAt + 1 });
    await tickPromise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(changed).toEqual([]);
  });

  it('rejects a stale CAS-loser fallback read before replacing dispatch guards', async () => {
    const local = makeHarness({
      preGateStorageTimeoutMs: 30,
      runnerImpl: async () => new Promise<FireResult>(() => {}),
    });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    const schedule = await local.scheduler.create({
      ...baseInput, intervalMs: 15_000, expireAt: createdAt + 60_000,
    });

    local.clock.setTo(schedule.nextFireAt!);
    void local.scheduler.tick().catch(() => undefined);
    for (let i = 0; i < 100 && local.fireCalls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(local.fireCalls).toHaveLength(1);
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(true);

    const shortened: Schedule = {
      ...schedule,
      expireAt: createdAt + 16_000,
      updatedAt: createdAt + 5,
    };
    local.storage.schedules.set(schedule.id, shortened);
    local.clock.advance(30_000);

    const realUpdate = local.storage.update.bind(local.storage);
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) =>
      patch.status === 'expired' ? Promise.resolve(null) : realUpdate(id, patch, expected),
    );
    let releaseRead!: (value: Schedule | null) => void;
    let reads = 0;
    const realGet = local.storage.get.bind(local.storage);
    vi.spyOn(local.storage, 'get').mockImplementation(async (id: string) => {
      if (id !== schedule.id) return realGet(id);
      reads += 1;
      if (reads === 1) return await new Promise<Schedule | null>((resolve) => { releaseRead = resolve; });
      return realGet(id);
    });

    await local.scheduler.tick();

    releaseRead({ ...schedule, status: 'active', expireAt: createdAt + 60_000, updatedAt: createdAt });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads).toBe(1);

    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(false);

    await local.scheduler.stop();
  });

  it('keeps later dispatch guards refreshing after an earlier read timeout', async () => {
    const local = makeHarness({
      preGateStorageTimeoutMs: 30,
      logger: { warn: vi.fn() },
      runnerImpl: async () => new Promise<FireResult>(() => {}),
    });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    const first = await local.scheduler.create({
      ...baseInput, intervalMs: 15_000, expireAt: createdAt + 60_000,
    });
    const second = await local.scheduler.create({
      ...baseInput, intervalMs: 15_000, expireAt: createdAt + 60_000,
    });

    local.clock.setTo(first.nextFireAt!);
    void local.scheduler.tick().catch(() => undefined);
    for (let i = 0; i < 200 && local.fireCalls.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(local.fireCalls).toHaveLength(2);
    const guardOf = (id: string) => local.fireCalls.find((c) => c.schedule.id === id)!;
    expect(guardOf(first.id).ctx.canDispatch?.()).toBe(true);
    expect(guardOf(second.id).ctx.canDispatch?.()).toBe(true);

    const expiredRow = (sch: Schedule): Schedule => ({
      ...sch, status: 'expired', nextFireAt: undefined, expireAt: createdAt - 1, updatedAt: createdAt + 1,
    });
    local.storage.schedules.set(first.id, expiredRow(first));
    local.storage.schedules.set(second.id, expiredRow(second));

    const readIds: string[] = [];
    let releaseSecond!: (value: Schedule | null) => void;
    const realGet = local.storage.get.bind(local.storage);
    vi.spyOn(local.storage, 'get').mockImplementation((id: string) => {
      if (id !== first.id && id !== second.id) return realGet(id);
      readIds.push(id);
      if (id === first.id) return new Promise<Schedule | null>(() => {});
      return new Promise<Schedule | null>((resolve) => { releaseSecond = resolve; });
    });

    local.clock.advance(30_000);
    await local.scheduler.tick();

    expect(readIds).toEqual([first.id, second.id]);

    releaseSecond(expiredRow(second));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(guardOf(second.id).ctx.canDispatch?.()).toBe(false);

    await local.scheduler.stop();
  });

  it('reconciles queued dispatch guards when listActive times out', async () => {
    const local = makeHarness({
      preGateStorageTimeoutMs: 30,
      logger: { warn: vi.fn() },
      runnerImpl: async () => new Promise<FireResult>(() => {}),
    });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    const schedule = await local.scheduler.create({
      ...baseInput, intervalMs: 15_000, expireAt: createdAt + 60_000,
    });

    local.clock.setTo(schedule.nextFireAt!);
    void local.scheduler.tick().catch(() => undefined);
    for (let i = 0; i < 100 && local.fireCalls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(local.fireCalls).toHaveLength(1);
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(true);

    const expired: Schedule = {
      ...schedule, status: 'expired', nextFireAt: undefined, expireAt: createdAt - 1, updatedAt: createdAt + 1,
    };
    local.storage.schedules.set(schedule.id, expired);

    let releaseRead!: (value: Schedule | null) => void;
    let reads = 0;
    const realGet = local.storage.get.bind(local.storage);
    vi.spyOn(local.storage, 'listActive').mockImplementation(() => new Promise<Schedule[]>(() => {}));
    vi.spyOn(local.storage, 'get').mockImplementation(async (id: string) => {
      if (id !== schedule.id) return realGet(id);
      reads += 1;
      return await new Promise<Schedule | null>((resolve) => { releaseRead = resolve; });
    });

    local.clock.advance(30_000);
    await local.scheduler.tick();

    expect(reads).toBe(1);

    releaseRead(expired);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(false);

    await local.scheduler.stop();
  });

  it('keeps the active row when an in-budget expiry reply is stale', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 5_000 });
    const createdAt = local.clock.now();
    const expireAt = createdAt + 20_000;
    const schedule = await local.scheduler.create({ ...baseInput, intervalMs: 15_000, expireAt });

    await local.scheduler.tick();

    local.clock.setTo(expireAt + 1);
    const realUpdate = local.storage.update.bind(local.storage);
    let releaseExpire!: (value: Schedule | null) => void;
    let expireLaunched = false;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) => {
      if (patch.status === 'expired') {
        expireLaunched = true;
        return new Promise<Schedule | null>((resolve) => { releaseExpire = resolve; });
      }
      return realUpdate(id, patch, expected);
    });
    const tickPromise = local.scheduler.tick();
    for (let i = 0; i < 100 && !expireLaunched; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(expireLaunched).toBe(true);

    const extended = await local.scheduler.update(schedule.id, { expireAt: createdAt + 3_600_000 });
    expect(extended.expireAt).toBe(createdAt + 3_600_000);

    releaseExpire({ ...schedule, status: 'expired', nextFireAt: undefined, updatedAt: createdAt });
    await tickPromise;

    await local.scheduler.tick();
    expect(local.fireCalls).toHaveLength(1);
  });

  it('keeps the stale-run sweep single-flight across ticks', async () => {
    const local = makeHarness({
      preGateStorageTimeoutMs: 30,
      logger: { warn: vi.fn(), info: vi.fn() },
    });
    await local.scheduler.start();
    await local.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });

    let sweepCalls = 0;
    vi.spyOn(local.storage, 'markRunningAsInterrupted').mockImplementation(
      () => {
        sweepCalls += 1;
        return new Promise<string[]>(() => {});
      },
    );

    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(sweepCalls).toBe(0);

    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(sweepCalls).toBe(1);

    local.clock.advance(30_000);
    await local.scheduler.tick();
    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(sweepCalls).toBe(1);

    await local.scheduler.stop();
  });

  it('expires again after an edit moves the deadline past a stalled write', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 30 });
    const createdAt = local.clock.now();
    const firstDeadline = createdAt + 2_000;
    const schedule = await local.scheduler.create({
      ...baseInput, intervalMs: 3_600_000, expireAt: firstDeadline,
    });

    const realUpdate = local.storage.update.bind(local.storage);
    let expireWrites = 0;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) => {
      if (patch.status === 'expired') {
        expireWrites += 1;
        if (expireWrites === 1) return new Promise<Schedule | null>(() => {});
      }
      return realUpdate(id, patch, expected);
    });

    local.clock.setTo(firstDeadline);
    await local.scheduler.tick();
    expect(expireWrites).toBe(1);

    const extended = createdAt + 120_000;
    const edited = await local.scheduler.update(schedule.id, { expireAt: extended });
    expect(edited.expireAt).toBe(extended);

    local.clock.setTo(extended);
    await local.scheduler.tick();
    expect(expireWrites).toBe(2);

    expect((await local.storage.get(schedule.id))?.status).toBe('expired');

    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(expireWrites).toBe(2);
  });

  it('keeps fallback guard reads single-flight across bulk timeouts', async () => {
    const local = makeHarness({
      preGateStorageTimeoutMs: 30,
      logger: { warn: vi.fn() },
      runnerImpl: async () => new Promise<FireResult>(() => {}),
    });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    const schedule = await local.scheduler.create({
      ...baseInput, intervalMs: 15_000, expireAt: createdAt + 60_000,
    });

    local.clock.setTo(schedule.nextFireAt!);
    void local.scheduler.tick().catch(() => undefined);
    for (let i = 0; i < 100 && local.fireCalls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(local.fireCalls).toHaveLength(1);

    let reads = 0;
    vi.spyOn(local.storage, 'listActive').mockImplementation(() => new Promise<Schedule[]>(() => {}));
    vi.spyOn(local.storage, 'get').mockImplementation((id: string) => {
      if (id !== schedule.id) return Promise.resolve(null);
      reads += 1;
      return new Promise<Schedule | null>(() => {});
    });

    local.clock.advance(30_000);
    await local.scheduler.tick();
    local.clock.advance(30_000);
    await local.scheduler.tick();
    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(reads).toBe(1);

    await local.scheduler.stop();
  });

  it('retires a wedged guard read after listActive recovers', async () => {
    const local = makeHarness({
      preGateStorageTimeoutMs: 30,
      logger: { warn: vi.fn() },
      runnerImpl: async () => new Promise<FireResult>(() => {}),
    });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    const schedule = await local.scheduler.create({
      ...baseInput, intervalMs: 15_000, expireAt: createdAt + 180_000,
    });

    local.clock.setTo(schedule.nextFireAt!);
    void local.scheduler.tick().catch(() => undefined);
    for (let i = 0; i < 100 && local.fireCalls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(local.fireCalls).toHaveLength(1);

    const expiredRow: Schedule = {
      ...schedule,
      status: 'expired',
      nextFireAt: undefined,
      expireAt: createdAt + 60_000,
      updatedAt: createdAt + 90_000,
    };
    let recovered = false;
    let reads = 0;
    vi.spyOn(local.storage, 'listActive').mockImplementation(() =>
      recovered ? Promise.resolve([]) : new Promise<Schedule[]>(() => {}));
    vi.spyOn(local.storage, 'get').mockImplementation((id: string) => {
      if (id !== schedule.id) return Promise.resolve(null);
      reads += 1;
      return recovered
        ? Promise.resolve(expiredRow)
        : new Promise<Schedule | null>(() => {});
    });

    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(reads).toBe(1);
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(true);
    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(reads).toBe(1);

    recovered = true;
    local.storage.schedules.set(schedule.id, expiredRow);
    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(reads).toBe(2);
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(false);

    await local.scheduler.stop();
  });

  it('drops a retired guard read that settles while the replacement is in flight', async () => {
    const local = makeHarness({
      preGateStorageTimeoutMs: 30,
      logger: { warn: vi.fn() },
      runnerImpl: async () => new Promise<FireResult>(() => {}),
    });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    const schedule = await local.scheduler.create({
      ...baseInput, intervalMs: 15_000, expireAt: createdAt + 180_000,
    });

    local.clock.setTo(schedule.nextFireAt!);
    void local.scheduler.tick().catch(() => undefined);
    for (let i = 0; i < 100 && local.fireCalls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(local.fireCalls).toHaveLength(1);

    const expiredRow: Schedule = {
      ...schedule,
      status: 'expired',
      nextFireAt: undefined,
      expireAt: createdAt + 60_000,
      updatedAt: createdAt + 90_000,
    };
    const sameVersionTwin: Schedule = { ...schedule };

    let resolveOrphan!: (value: Schedule | null) => void;
    let resolveReplacement!: (value: Schedule | null) => void;
    let recovered = false;
    let reads = 0;
    vi.spyOn(local.storage, 'listActive').mockImplementation(() =>
      recovered ? Promise.resolve([]) : new Promise<Schedule[]>(() => {}));
    vi.spyOn(local.storage, 'get').mockImplementation((id: string) => {
      if (id !== schedule.id) return Promise.resolve(null);
      reads += 1;
      if (reads === 1) {
        return new Promise<Schedule | null>((resolve) => { resolveOrphan = resolve; });
      }
      return new Promise<Schedule | null>((resolve) => { resolveReplacement = resolve; });
    });

    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(reads).toBe(1);
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(true);

    recovered = true;
    local.storage.schedules.set(schedule.id, expiredRow);
    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(reads).toBe(2);
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(true);

    resolveOrphan(sameVersionTwin);
    await new Promise((resolve) => setTimeout(resolve, 0));
    resolveReplacement(expiredRow);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(false);
    await local.scheduler.stop();
  });

  it('re-issues an expire write after listActive recovers with the row still active', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 30, logger: { warn: vi.fn() } });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    const schedule = await local.scheduler.create({
      ...baseInput, intervalMs: 3_600_000, expireAt: createdAt + 2_000,
    });

    const realUpdate = local.storage.update.bind(local.storage);
    let expireWrites = 0;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) => {
      if (patch.status === 'expired') {
        expireWrites += 1;
        if (expireWrites === 1) return new Promise<Schedule | null>(() => {});
      }
      return realUpdate(id, patch, expected);
    });

    local.clock.setTo(createdAt + 2_000);
    await local.scheduler.tick();
    expect(expireWrites).toBe(1);
    expect((await local.storage.get(schedule.id))?.status).toBe('active');

    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(expireWrites).toBe(2);
    expect((await local.storage.get(schedule.id))?.status).toBe('expired');

    await local.scheduler.stop();
  });

  it('re-starts the stale-run sweep after listActive recovers past a wedged sweep', async () => {
    const local = makeHarness({
      preGateStorageTimeoutMs: 30,
      logger: { warn: vi.fn(), info: vi.fn() },
    });
    await local.scheduler.start();
    await local.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });

    let sweepCalls = 0;
    vi.spyOn(local.storage, 'markRunningAsInterrupted').mockImplementation(() => {
      sweepCalls += 1;
      return new Promise<string[]>(() => {});
    });
    let bulkFailed = false;
    const realListActive = local.storage.listActive.bind(local.storage);
    vi.spyOn(local.storage, 'listActive').mockImplementation(() =>
      bulkFailed ? new Promise<Schedule[]>(() => {}) : realListActive());

    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(sweepCalls).toBe(0);
    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(sweepCalls).toBe(1);

    bulkFailed = true;
    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(sweepCalls).toBe(1);

    bulkFailed = false;
    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(sweepCalls).toBe(2);

    await local.scheduler.stop();
  });

  it('retries the same replan credential after listActive recovers past a wedged attempt', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      const realGet = h.storage.get.bind(h.storage);
      const realListActive = h.storage.listActive.bind(h.storage);
      let replanReads = 0;
      let getMode: 'fail' | 'wedge' | 'retry' | 'real' = 'real';
      let bulkFailed = false;
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!(new Error().stack ?? '').includes('applyStalledClaimReplan')) return realGet(id);
        if (getMode === 'real') return realGet(id);
        replanReads += 1;
        if (getMode === 'fail') {
          getMode = 'wedge';
          return Promise.reject(new Error('storage unavailable'));
        }
        if (getMode === 'wedge') return new Promise<Schedule | null>(() => {});
        return realGet(id);
      });
      vi.spyOn(h.storage, 'listActive').mockImplementation(() =>
        bulkFailed ? new Promise<Schedule[]>(() => {}) : realListActive());

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      getMode = 'fail';
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      bulkFailed = true;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);

      bulkFailed = false;
      getMode = 'retry';
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(3);
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toEqual(expect.any(Number));

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds the outstanding expire writes while the write channel stays wedged', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 30, logger: { warn: vi.fn() } });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    await local.scheduler.create({
      ...baseInput, intervalMs: 3_600_000, expireAt: createdAt + 2_000,
    });

    const realUpdate = local.storage.update.bind(local.storage);
    let expireWrites = 0;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) => {
      if (patch.status === 'expired') {
        expireWrites += 1;
        return new Promise<Schedule | null>(() => {});
      }
      return realUpdate(id, patch, expected);
    });

    local.clock.setTo(createdAt + 2_000);
    await local.scheduler.tick();
    expect(expireWrites).toBe(1);

    for (let i = 0; i < 6; i += 1) {
      local.clock.advance(30_000);
      await local.scheduler.tick();
    }
    expect(expireWrites).toBeLessThanOrEqual(3);

    await local.scheduler.stop();
  });

  it('does not send newer expiry writes beyond the outstanding request cap', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 5, logger: { warn: vi.fn() } });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    const schedule = await local.scheduler.create({
      ...baseInput, intervalMs: 3_600_000, expireAt: createdAt + 1_000,
    });

    const realUpdate = local.storage.update.bind(local.storage);
    let expireWrites = 0;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) => {
      if (patch.status === 'expired') {
        expireWrites += 1;
        return new Promise<Schedule | null>(() => {});
      }
      return realUpdate(id, patch, expected);
    });

    for (let revision = 0; revision < 4; revision += 1) {
      if (revision > 0) {
        const nextDeadline = local.clock.now() + 1_000;
        await local.scheduler.update(schedule.id, { expireAt: nextDeadline });
        local.clock.setTo(nextDeadline);
      } else {
        local.clock.setTo(schedule.expireAt!);
      }
      await local.scheduler.tick();
    }

    expect(expireWrites).toBe(3);
    await local.scheduler.stop();
  });

  it('does not let a retired replan overwrite the schedule written by its replacement', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      const realGet = h.storage.get.bind(h.storage);
      const realUpdate = h.storage.update.bind(h.storage);
      const realListActive = h.storage.listActive.bind(h.storage);
      let releaseWedgedWrite!: () => void;
      let replanReads = 0;
      let replanWrites = 0;
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1) return Promise.reject(new Error('storage unavailable'));
        return realGet(id);
      });
      vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
        if (inReplanPath()) {
          replanWrites += 1;
          if (replanWrites === 1) {
            await new Promise<void>((resolve) => { releaseWedgedWrite = resolve; });
          }
        }
        return realUpdate(id, patch, expected);
      });
      let bulkFailed = false;
      vi.spyOn(h.storage, 'listActive').mockImplementation(() =>
        bulkFailed ? new Promise<Schedule[]>(() => {}) : realListActive());

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);
      expect(replanWrites).toBe(1);

      bulkFailed = true;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanWrites).toBe(1);

      bulkFailed = false;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanWrites).toBe(2);
      const settledNextFireAt = h.storage.schedules.get(sch.id)?.nextFireAt;
      expect(settledNextFireAt).toEqual(expect.any(Number));

      releaseWedgedWrite();
      await vi.advanceTimersByTimeAsync(100);
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBe(settledNextFireAt);

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds the in-flight sweep requests while the sweep channel stays wedged', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 30, logger: { warn: vi.fn() } });
    await local.scheduler.start();
    await local.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });

    let sweepCalls = 0;
    vi.spyOn(local.storage, 'markRunningAsInterrupted').mockImplementation(() => {
      sweepCalls += 1;
      return new Promise<string[]>(() => {});
    });
    const realListActive = local.storage.listActive.bind(local.storage);
    let bulkFailed = false;
    vi.spyOn(local.storage, 'listActive').mockImplementation(() =>
      bulkFailed ? new Promise<Schedule[]>(() => {}) : realListActive());

    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(sweepCalls).toBe(0);
    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(sweepCalls).toBe(1);

    for (let i = 0; i < 6; i += 1) {
      bulkFailed = true;
      local.clock.advance(30_000);
      await local.scheduler.tick();
      bulkFailed = false;
      local.clock.advance(30_000);
      await local.scheduler.tick();
    }
    expect(sweepCalls).toBeLessThanOrEqual(3);

    await local.scheduler.stop();
  });

  it('takes over the overdue schedule written by a retired replan that landed first', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 60_000 });
      const realGet = h.storage.get.bind(h.storage);
      const realUpdate = h.storage.update.bind(h.storage);
      const realListActive = h.storage.listActive.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let releaseOldWrite!: () => void;
      let oldWriteLanded!: () => void;
      const oldWriteLandedPromise = new Promise<void>((resolve) => { oldWriteLanded = resolve; });
      let replanReads = 0;
      let replanWrites = 0;
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1) return Promise.reject(new Error('storage unavailable'));
        return realGet(id);
      });
      vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
        if (!inReplanPath()) return realUpdate(id, patch, expected);
        replanWrites += 1;
        if (replanWrites === 1) {
          await new Promise<void>((resolve) => { releaseOldWrite = resolve; });
          const beforeMetadataEdit = await realGet(id);
          expect(beforeMetadataEdit).not.toBeNull();
          await realUpdate(id, {
            name: 'Renamed by another instance',
            updatedAt: h.clock.now(),
          }, beforeMetadataEdit!);
          const out = await realUpdate(id, patch, expected);
          oldWriteLanded();
          return out;
        }
        if (replanWrites === 2) {
          releaseOldWrite();
          await oldWriteLandedPromise;
          return null;
        }
        return realUpdate(id, patch, expected);
      });
      let bulkFailed = false;
      vi.spyOn(h.storage, 'listActive').mockImplementation(() =>
        bulkFailed ? new Promise<Schedule[]>(() => {}) : realListActive());

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);
      expect(replanWrites).toBe(1);

      h.clock.advance(7_200_000);

      bulkFailed = true;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanWrites).toBe(1);

      bulkFailed = false;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanWrites).toBe(3);
      const persisted = h.storage.schedules.get(sch.id)?.nextFireAt;
      expect(persisted).toEqual(expect.any(Number));
      expect(persisted!).toBeGreaterThan(h.clock.now());

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a settled write from the previous lifecycle free the new expire write budget', async () => {
    const local = makeHarness({ preGateStorageTimeoutMs: 30, logger: { warn: vi.fn() } });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    await local.scheduler.create({
      ...baseInput, intervalMs: 3_600_000, expireAt: createdAt + 2_000,
    });

    const realUpdate = local.storage.update.bind(local.storage);
    const releases: Array<() => void> = [];
    let expireWrites = 0;
    vi.spyOn(local.storage, 'update').mockImplementation((id, patch, expected) => {
      if (patch.status === 'expired') {
        expireWrites += 1;
        return new Promise<Schedule | null>((resolve) => { releases.push(() => resolve(null)); });
      }
      return realUpdate(id, patch, expected);
    });

    local.clock.setTo(createdAt + 2_000);
    await local.scheduler.tick();
    expect(expireWrites).toBe(1);

    await local.scheduler.stop();
    await local.scheduler.start();
    expect(expireWrites).toBe(2);

    for (let i = 0; i < 3; i += 1) {
      local.clock.advance(30_000);
      await local.scheduler.tick();
    }
    const beforeSettle = expireWrites;
    expect(beforeSettle).toBe(4);

    releases[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(expireWrites).toBe(beforeSettle);

    await local.scheduler.stop();
  });

  it('keeps the user-edited row in the cache when the one-shot expiry loses the CAS', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 10_000,
        runStallAbortGraceMs: 1_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, recurring: false });
      const realGet = h.storage.get.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let staleRow: Schedule | null = null;
      vi.spyOn(h.storage, 'get').mockImplementation(async (id: string) => {
        if (id !== sch.id) return realGet(id);
        if (inReplanPath() && staleRow) return { ...staleRow };
        return realGet(id);
      });

      h.clock.advance(60_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      staleRow = { ...(await h.storage.get(sch.id))! };

      await h.scheduler.update(sch.id, { recurring: true, intervalMs: 15_000 });

      h.clock.advance(10_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(1_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));

      const firesBefore = h.fireCalls.length;
      h.clock.advance(15_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(h.fireCalls.length).toBe(firesBefore + 1);

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a due schedule that the user edited during a pending replan to the due loop', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 60_000 });
      const realGet = h.storage.get.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let replanReads = 0;
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1) return Promise.reject(new Error('storage unavailable'));
        return realGet(id);
      });

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      await h.scheduler.update(sch.id, { intervalMs: 45_000 });
      const editedNextFireAt = h.storage.schedules.get(sch.id)?.nextFireAt ?? 0;
      expect(editedNextFireAt).toBeGreaterThan(h.clock.now());

      h.clock.setTo(editedNextFireAt + 1);
      const firesBefore = h.fireCalls.length;
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(h.fireCalls.length).toBe(firesBefore + 1);

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not re-arm the replan credential when a superseded replan fails late', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 60_000 });
      const realGet = h.storage.get.bind(h.storage);
      const realListActive = h.storage.listActive.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let replanReads = 0;
      let rejectWedgedRead!: (err: Error) => void;
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1) return Promise.reject(new Error('storage unavailable'));
        if (replanReads === 2) {
          return new Promise<Schedule | null>((_resolve, reject) => { rejectWedgedRead = reject; });
        }
        return realGet(id);
      });
      let bulkFailed = false;
      vi.spyOn(h.storage, 'listActive').mockImplementation(() =>
        bulkFailed ? new Promise<Schedule[]>(() => {}) : realListActive());

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);

      bulkFailed = true;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      bulkFailed = false;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(3);
      const replannedNextFireAt = h.storage.schedules.get(sch.id)?.nextFireAt;
      expect(replannedNextFireAt).toEqual(expect.any(Number));

      h.clock.setTo(replannedNextFireAt! + 1);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      rejectWedgedRead(new Error('storage unavailable'));
      await vi.advanceTimersByTimeAsync(100);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);

      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('probes a capped replan path once its orphaned requests age out', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 60_000 });
      const realGet = h.storage.get.bind(h.storage);
      const realListActive = h.storage.listActive.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let replanReads = 0;
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1) return Promise.reject(new Error('storage unavailable'));
        if (replanReads <= 4) return new Promise<Schedule | null>(() => {});
        return realGet(id);
      });
      let bulkFailed = false;
      vi.spyOn(h.storage, 'listActive').mockImplementation(() =>
        bulkFailed ? new Promise<Schedule[]>(() => {}) : realListActive());

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);

      for (let i = 0; i < 3; i += 1) {
        bulkFailed = true;
        h.clock.advance(30_000);
        void h.scheduler.tick();
        await vi.advanceTimersByTimeAsync(100);
        bulkFailed = false;
        h.clock.advance(30_000);
        void h.scheduler.tick();
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(replanReads).toBe(4);

      h.clock.advance(11 * 60_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(200);
      expect(replanReads).toBe(5);
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toEqual(expect.any(Number));

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('replans a one-shot the user turned recurring while the expiry lost the CAS', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 10_000,
        runStallAbortGraceMs: 1_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, recurring: false, intervalMs: 60_000 });
      const realGet = h.storage.get.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let staleRow: Schedule | null = null;
      let replanReads = 0;
      vi.spyOn(h.storage, 'get').mockImplementation(async (id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1 && staleRow) return { ...staleRow };
        return realGet(id);
      });

      h.clock.advance(60_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      staleRow = { ...(await h.storage.get(sch.id))! };

      await h.scheduler.update(sch.id, { recurring: true });
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      h.clock.advance(10_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(1_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));

      const replanned = h.storage.schedules.get(sch.id)?.nextFireAt ?? 0;
      expect(replanned).toBeGreaterThan(h.clock.now());

      const firesBefore = h.fireCalls.length;
      h.clock.setTo(replanned + 1);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(h.fireCalls.length).toBe(firesBefore + 1);

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('expires a recurring schedule the user turned into a one-shot while the replan lost the CAS', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 10_000,
        runStallAbortGraceMs: 1_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 60_000 });
      const realGet = h.storage.get.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let staleRow: Schedule | null = null;
      let replanReads = 0;
      vi.spyOn(h.storage, 'get').mockImplementation(async (id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1 && staleRow) return { ...staleRow };
        return realGet(id);
      });

      h.clock.advance(60_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      staleRow = { ...(await h.storage.get(sch.id))! };

      await h.scheduler.update(sch.id, { recurring: false });
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      h.clock.advance(10_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(1_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));

      const settled = h.storage.schedules.get(sch.id)!;
      expect(settled.status).toBe('expired');
      expect(settled.nextFireAt).toBeUndefined();
      expect(settled.lastFiredAt).toEqual(expect.any(Number));

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('replans a recurring row left without a schedule by a concurrent run-now', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 10_000,
        runStallAbortGraceMs: 1_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 60_000 });
      const realGet = h.storage.get.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let staleRow: Schedule | null = null;
      let replanReads = 0;
      vi.spyOn(h.storage, 'get').mockImplementation(async (id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1 && staleRow) return { ...staleRow };
        return realGet(id);
      });

      h.clock.advance(60_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      staleRow = { ...(await h.storage.get(sch.id))! };
      expect(staleRow.nextFireAt).toBeUndefined();

      const claimed = (await realGet(sch.id))!;
      await h.storage.update(sch.id, { lastFiredAt: h.clock.now() }, claimed);
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      h.clock.advance(10_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(1_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));

      const replanned = h.storage.schedules.get(sch.id)?.nextFireAt ?? 0;
      expect(replanned).toBeGreaterThan(h.clock.now());

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the replan credential armed when a second run-now also loses the recovery CAS', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 10_000,
        runStallAbortGraceMs: 1_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 60_000 });
      const realGet = h.storage.get.bind(h.storage);
      const realUpdate = h.storage.update.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let staleRow: Schedule | null = null;
      let replanReads = 0;
      let replanWrites = 0;
      vi.spyOn(h.storage, 'get').mockImplementation(async (id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1 && staleRow) return { ...staleRow };
        return realGet(id);
      });
      vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
        if (!inReplanPath()) return realUpdate(id, patch, expected);
        replanWrites += 1;
        if (replanWrites === 2) {
          const row = await realGet(id);
          if (row) await realUpdate(id, { lastFiredAt: h.clock.now() }, row);
          return null;
        }
        return realUpdate(id, patch, expected);
      });

      h.clock.advance(60_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      staleRow = { ...(await h.storage.get(sch.id))! };
      const claimed = (await realGet(sch.id))!;
      await h.storage.update(sch.id, { lastFiredAt: h.clock.now() }, claimed);

      h.clock.advance(10_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(1_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));

      expect(replanWrites).toBe(2);
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBeUndefined();

      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      const replanned = h.storage.schedules.get(sch.id)?.nextFireAt ?? 0;
      expect(replanned).toBeGreaterThan(h.clock.now());

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the slot a user resumed before the stalled replan retried', async () => {
    vi.useFakeTimers();
    try {
      let runStarts = 0;
      const h = makeHarness({
        runStallMs: 10_000,
        runStallAbortGraceMs: 1_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => {
          runStarts += 1;
          return new Promise<FireResult>(() => {
            ctx.signal.addEventListener('abort', () => {});
          });
        },
      });
      const sch = await h.scheduler.create({ ...baseInput });
      const realGet = h.storage.get.bind(h.storage);
      const realUpdate = h.storage.update.bind(h.storage);
      const realListActive = h.storage.listActive.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let replanReads = 0;
      let replanWrites = 0;
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1) return Promise.reject(new Error('storage unavailable'));
        return realGet(id);
      });
      vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
        if (!inReplanPath()) return realUpdate(id, patch, expected);
        replanWrites += 1;
        if (replanWrites === 1) return new Promise<Schedule | null>(() => {});
        return realUpdate(id, patch, expected);
      });
      let bulkFailed = false;
      vi.spyOn(h.storage, 'listActive').mockImplementation(() =>
        bulkFailed ? new Promise<Schedule[]>(() => {}) : realListActive());

      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(10_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(1_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);
      expect(replanWrites).toBe(1);

      await h.scheduler.pause(sch.id);
      await h.scheduler.resume(sch.id);
      const userSlot = h.storage.schedules.get(sch.id)?.nextFireAt;
      expect(userSlot).toBeGreaterThan(h.clock.now());

      h.clock.advance(30_000);
      bulkFailed = true;
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanWrites).toBe(1);
      bulkFailed = false;

      h.clock.advance(120_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);

      expect(runStarts).toBe(2);

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still takes over a retired replan write after a metadata-only edit', async () => {
    vi.useFakeTimers();
    try {
      let runStarts = 0;
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => {
          runStarts += 1;
          return new Promise<FireResult>(() => {
            ctx.signal.addEventListener('abort', () => {});
          });
        },
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 60_000 });
      const realGet = h.storage.get.bind(h.storage);
      const realUpdate = h.storage.update.bind(h.storage);
      const realListActive = h.storage.listActive.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let releaseOldWrite!: () => void;
      let oldWriteLanded!: () => void;
      const oldWriteLandedPromise = new Promise<void>((resolve) => { oldWriteLanded = resolve; });
      let replanReads = 0;
      let replanWrites = 0;
      let staleValue = 0;
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1) return Promise.reject(new Error('storage unavailable'));
        return realGet(id);
      });
      vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
        if (!inReplanPath()) return realUpdate(id, patch, expected);
        replanWrites += 1;
        if (replanWrites === 1) {
          await new Promise<void>((resolve) => { releaseOldWrite = resolve; });
          const row = (await realGet(id))!;
          const out = await realUpdate(id, patch, row);
          staleValue = out?.nextFireAt ?? 0;
          oldWriteLanded();
          return out;
        }
        if (replanWrites === 2) {
          releaseOldWrite();
          await oldWriteLandedPromise;
          const row = (await realGet(id))!;
          await realUpdate(id, { name: 'renamed by the user', updatedAt: h.clock.now() }, row);
          expect(h.storage.schedules.get(id)?.nextFireAt).toBe(staleValue);
          return null;
        }
        return realUpdate(id, patch, expected);
      });
      let bulkFailed = false;
      vi.spyOn(h.storage, 'listActive').mockImplementation(() =>
        bulkFailed ? new Promise<Schedule[]>(() => {}) : realListActive());

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);
      expect(replanWrites).toBe(1);

      h.clock.advance(7_200_000);

      bulkFailed = true;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanWrites).toBe(1);
      bulkFailed = false;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);

      const persisted = h.storage.schedules.get(sch.id)?.nextFireAt ?? 0;
      expect(runStarts).toBe(1);
      expect(persisted).toEqual(expect.any(Number));
      expect(persisted).toBeGreaterThan(h.clock.now());

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not take over a schedule the user edited into the same next fire time', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 600_000 });
      const realGet = h.storage.get.bind(h.storage);
      const realUpdate = h.storage.update.bind(h.storage);
      const realListActive = h.storage.listActive.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let releaseOldWrite!: () => void;
      let oldWriteLanded!: () => void;
      let oldWriteLandedSignal!: () => void;
      let userEditDone!: () => void;
      const oldWriteLandedPromise = new Promise<void>((resolve) => { oldWriteLanded = resolve; });
      const oldWriteLandedSignalPromise = new Promise<void>((resolve) => { oldWriteLandedSignal = resolve; });
      const userEditDonePromise = new Promise<void>((resolve) => { userEditDone = resolve; });
      let replanReads = 0;
      let replanWrites = 0;
      let retiredValue = 0;
      let performingUserEdit = false;
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1) return Promise.reject(new Error('storage unavailable'));
        return realGet(id);
      });
      vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
        if (performingUserEdit) return realUpdate(id, patch, expected);
        if (!inReplanPath()) return realUpdate(id, patch, expected);
        replanWrites += 1;
        if (replanWrites === 1) {
          retiredValue = patch.nextFireAt ?? 0;
          await new Promise<void>((resolve) => { releaseOldWrite = resolve; });
          const out = await realUpdate(id, patch, expected);
          oldWriteLanded();
          return out;
        }
        if (replanWrites === 2) {
          releaseOldWrite();
          await oldWriteLandedPromise;
          oldWriteLandedSignal();
          await userEditDonePromise;
          return null;
        }
        return realUpdate(id, patch, expected);
      });
      let bulkFailed = false;
      vi.spyOn(h.storage, 'listActive').mockImplementation(() =>
        bulkFailed ? new Promise<Schedule[]>(() => {}) : realListActive());

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);
      expect(replanWrites).toBe(1);

      bulkFailed = true;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanWrites).toBe(1);

      bulkFailed = false;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      await oldWriteLandedSignalPromise;

      const rowBeforeEdit = h.storage.schedules.get(sch.id)!;
      retiredValue = rowBeforeEdit.nextFireAt!;
      h.clock.setTo(retiredValue - 600_000);
      expect(h.clock.now()).toBeGreaterThan(rowBeforeEdit.updatedAt);
      performingUserEdit = true;
      try {
        await h.scheduler.update(sch.id, { intervalMs: 123_000 });
        await h.scheduler.update(sch.id, { intervalMs: 600_000 });
      } finally {
        performingUserEdit = false;
      }
      const userEdited = h.storage.schedules.get(sch.id)!;
      expect(userEdited.nextFireAt).toBe(retiredValue);
      expect(userEdited.intervalMs).toBe(rowBeforeEdit.intervalMs);
      expect(userEdited.updatedAt).toBeGreaterThan(rowBeforeEdit.updatedAt);
      userEditDone();

      await vi.advanceTimersByTimeAsync(200);

      expect(replanWrites).toBe(2);
      expect(h.storage.schedules.get(sch.id)?.nextFireAt).toBe(retiredValue);

      const firesBefore = h.fireCalls.length;
      h.clock.setTo(retiredValue + 1);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(h.fireCalls.length).toBe(firesBefore + 1);

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the real in-flight requests of a wedged path bounded while probing for recovery', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        preGateStorageTimeoutMs: 30,
        logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
        runnerImpl: (_s, ctx) => new Promise<FireResult>(() => {
          ctx.signal.addEventListener('abort', () => {});
        }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 60_000 });
      const realGet = h.storage.get.bind(h.storage);
      const realListActive = h.storage.listActive.bind(h.storage);
      const inReplanPath = () => (new Error().stack ?? '').includes('applyStalledClaimReplan');
      let replanReads = 0;
      let wedgedReads = 0;
      let inFlightReads = 0;
      const wedgedReadResolvers: Array<(value: Schedule | null) => void> = [];
      vi.spyOn(h.storage, 'get').mockImplementation((id: string) => {
        if (id !== sch.id) return realGet(id);
        if (!inReplanPath()) return realGet(id);
        replanReads += 1;
        if (replanReads === 1) return Promise.reject(new Error('storage unavailable'));
        wedgedReads += 1;
        inFlightReads += 1;
        return new Promise<Schedule | null>((resolve) => {
          wedgedReadResolvers.push((value) => {
            inFlightReads -= 1;
            resolve(value);
          });
        });
      });
      let bulkFailed = false;
      vi.spyOn(h.storage, 'listActive').mockImplementation(() =>
        bulkFailed ? new Promise<Schedule[]>(() => {}) : realListActive());

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(replanReads).toBe(1);

      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(replanReads).toBe(2);
      for (let i = 0; i < 3; i += 1) {
        bulkFailed = true;
        h.clock.advance(30_000);
        void h.scheduler.tick();
        await vi.advanceTimersByTimeAsync(100);
        bulkFailed = false;
        h.clock.advance(30_000);
        void h.scheduler.tick();
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(wedgedReads).toBe(3);

      bulkFailed = true;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      bulkFailed = false;
      h.clock.advance(11 * 60_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(wedgedReads).toBe(4);

      bulkFailed = true;
      h.clock.advance(30_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      bulkFailed = false;
      h.clock.advance(6 * 60_000);
      void h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(wedgedReads).toBe(5);
      expect(inFlightReads).toBe(5);

      wedgedReadResolvers[0]!(await realGet(sch.id));
      await vi.advanceTimersByTimeAsync(100);
      expect(inFlightReads).toBe(4);

      for (let i = 0; i < 2; i += 1) {
        bulkFailed = true;
        h.clock.advance(30_000);
        void h.scheduler.tick();
        await vi.advanceTimersByTimeAsync(100);
        bulkFailed = false;
        h.clock.advance(6 * 60_000);
        void h.scheduler.tick();
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(inFlightReads).toBe(5);
      expect(wedgedReads).toBe(6);

      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a dispatch guard read that predates the local snapshot', async () => {
    const local = makeHarness({
      preGateStorageTimeoutMs: 30,
      logger: { warn: vi.fn() },
      runnerImpl: async () => new Promise<FireResult>(() => {}),
    });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    const schedule = await local.scheduler.create({
      ...baseInput, intervalMs: 15_000, expireAt: createdAt + 90_000,
    });

    local.clock.setTo(schedule.nextFireAt!);
    void local.scheduler.tick().catch(() => undefined);
    for (let i = 0; i < 100 && local.fireCalls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(local.fireCalls).toHaveLength(1);

    let releaseRead!: (value: Schedule | null) => void;
    let hangGet = true;
    const realGet = local.storage.get.bind(local.storage);
    vi.spyOn(local.storage, 'listActive').mockImplementation(() => new Promise<Schedule[]>(() => {}));
    vi.spyOn(local.storage, 'get').mockImplementation((id: string) => {
      if (id !== schedule.id || !hangGet) return realGet(id);
      return new Promise<Schedule | null>((resolve) => { releaseRead = resolve; });
    });

    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(true);

    hangGet = false;
    await local.scheduler.update(schedule.id, { expireAt: createdAt + 60_000 });
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(true);

    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(false);

    releaseRead({ ...schedule, status: 'active', expireAt: createdAt + 90_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(local.fireCalls[0]!.ctx.canDispatch?.()).toBe(false);

    await local.scheduler.stop();
  });

  it('reconciles every dispatch guard once the shared budget is spent', async () => {
    const realNow = Date.now.bind(Date);
    let wallOffset = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + wallOffset);
    const local = makeHarness({
      preGateStorageTimeoutMs: 1,
      logger: { warn: vi.fn() },
      runnerImpl: async () => new Promise<FireResult>(() => {}),
    });
    await local.scheduler.start();
    const createdAt = local.clock.now();
    const first = await local.scheduler.create({ ...baseInput, intervalMs: 15_000 });
    const second = await local.scheduler.create({ ...baseInput, intervalMs: 15_000 });

    local.clock.setTo(createdAt + 15_000);
    void local.scheduler.tick().catch(() => undefined);
    for (let i = 0; i < 100 && local.fireCalls.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(local.fireCalls).toHaveLength(2);

    const readIds: string[] = [];
    vi.spyOn(local.storage, 'listActive').mockImplementation(() => {
      wallOffset = 1_000;
      return new Promise<Schedule[]>(() => {});
    });
    vi.spyOn(local.storage, 'get').mockImplementation((id: string) => {
      if (id !== first.id && id !== second.id) return Promise.resolve(null);
      readIds.push(id);
      return Promise.reject(new Error('storage unavailable'));
    });

    local.clock.advance(30_000);
    await local.scheduler.tick();

    expect(readIds).toEqual([first.id, second.id]);

    nowSpy.mockRestore();
    await local.scheduler.stop();
  });

  it('preserves the primary binding on edits and recognizes a Contacts draft returned by an older mobile client', async () => {
    const prompt = '整理我的通讯录（cindy-contacts 插件）。maintenance begin run_id';
    const s = await h.scheduler.create({ ...baseInput, prompt });
    expect(s.primaryHostKey).toBe('public/cindy-contacts');
    expect((await h.scheduler.update(s.id, { name: 'renamed' })).primaryHostKey).toBe(s.primaryHostKey);
    await expect(h.scheduler.update(s.id, { primaryHostKey: undefined })).rejects.toThrow('binding');
    expect((await h.scheduler.create({ ...baseInput, prompt: prompt + '\nnamespace 传「local」。' })).primaryHostKey).toBe('local/cindy-contacts');
    expect((await h.scheduler.create({ ...baseInput, prompt: 'compile a list' })).primaryHostKey).toBeUndefined();
  });

  it('remembers the first local task of a primary persistent schedule for subsequent runs', async () => {
    const saved = await h.scheduler.create({ ...baseInput, primaryHostKey: 'public/cindy-contacts', persistentSession: true });
    await h.scheduler.updateFromCurrent(saved.id, async current =>
      current.persistentSession && !current.targetSessionId ? { targetSessionId: 'first-task' } : {});
    expect(await h.scheduler.get(saved.id)).toMatchObject({ primaryHostKey: saved.primaryHostKey, targetSessionId: 'first-task' });
    await expect(h.scheduler.update(saved.id, { agentDeviceId: 'other' })).rejects.toThrow('host');
    await expect(h.scheduler.create({ ...baseInput, primaryHostKey: saved.primaryHostKey, targetSessionId: 'unrelated-task' })).rejects.toThrow('host');
  });

  it('can rename a primary schedule with an explicit local model and a legacy remote default', async () => {
    const saved = await h.scheduler.create({
      ...baseInput, primaryHostKey: 'public/cindy-contacts', agentDeviceId: 'studio', modelAgentDeviceId: '',
      modelAgentKind: 'codex', model: 'test-model', providerId: 'local-provider',
    });
    expect(await h.scheduler.update(saved.id, { name: 'renamed' })).toMatchObject({
      name: 'renamed', agentDeviceId: 'studio', modelAgentDeviceId: '', primaryHostKey: 'public/cindy-contacts',
    });
    await expect(h.scheduler.update(saved.id, { modelAgentDeviceId: 'other' })).rejects.toThrow('host');
  });

  it('follows the bound task after a fresh ACP schedule changes only its binding', async () => {
    const route = { agentKind: 'acp', modelAgentKind: 'acp', model: 'old-model',
      providerId: 'acp-plugin:test:engine', effort: 'high', agentDeviceId: 'old-device',
      modelAgentDeviceId: 'old-device' } as const;
    const saved = await h.scheduler.create({ ...baseInput, ...route });
    await h.scheduler.update(saved.id, { targetSessionId: 'buddy' });

    const reloaded = makeHarness({ storage: h.storage });
    const follows = { targetSessionId: 'buddy', modelAgentKind: undefined, model: undefined,
      providerId: undefined, effort: undefined, fastMode: false, agentDeviceId: undefined,
      modelAgentDeviceId: undefined };
    expect(await reloaded.scheduler.get(saved.id)).toMatchObject(follows);
    await reloaded.scheduler.runNow(saved.id);
    expect(reloaded.fireCalls.map(call => call.schedule)).toMatchObject([follows]);

    const explicit = await h.scheduler.create({ ...baseInput, ...route });
    await expect(h.scheduler.update(explicit.id, { targetSessionId: 'buddy', ...route }))
      .resolves.toMatchObject(route);
  });

  it.each([
    { modelAgentKind: 'acp', providerId: 'acp-plugin:test:engine', model: 'plugin-model' },
    { modelAgentKind: 'codex', providerId: 'openai', model: 'gpt-5' },
  ] as const)('keeps an explicit $modelAgentKind route when unbinding an ACP schedule', async route => {
    const { id } = await h.scheduler.create({ ...baseInput, agentKind: 'acp', targetSessionId: 'buddy', ...route });
    await h.scheduler.update(id, { targetSessionId: undefined });
    const reloaded = makeHarness({ storage: h.storage });
    const fresh = { ...route, agentKind: route.modelAgentKind, targetSessionId: undefined };
    expect(await reloaded.scheduler.get(id)).toMatchObject(fresh);
    await reloaded.scheduler.runNow(id);
    expect(reloaded.fireCalls.map(call => call.schedule)).toMatchObject([fresh]);
  });

  it('saves a plugin engine as a local or remote fresh/bound automation and rejects unsupported shapes', async () => {
    const engine = { agentKind: 'acp', modelAgentKind: 'acp', providerId: 'acp-plugin:_ns__local__dsh-acp:dsh',
      model: 'deepseek-v4' } as const;
    const saved = await h.scheduler.create({ ...baseInput, ...engine });
    expect(saved).toMatchObject(engine);
    await expect(h.scheduler.create({ ...baseInput, ...engine, useWorktree: true, workspaceKind: 'project', workingDir: '/repo' }))
      .resolves.toMatchObject({ ...engine, useWorktree: true });
    await expect(h.scheduler.create({ ...baseInput, ...engine, agentDeviceId: 'studio-mac', modelAgentDeviceId: 'studio-mac' }))
      .resolves.toMatchObject({ ...engine, agentDeviceId: 'studio-mac', modelAgentDeviceId: 'studio-mac' });
    await expect(h.scheduler.create({ ...baseInput, ...engine, targetSessionId: 'task-1', modelAgentDeviceId: '' }))
      .resolves.toMatchObject({ ...engine, targetSessionId: 'task-1', modelAgentDeviceId: '' });
    await expect(h.scheduler.create({ ...baseInput, ...engine, targetSessionId: 'task-1', modelAgentDeviceId: 'studio-mac' }))
      .resolves.toMatchObject({ ...engine, targetSessionId: 'task-1', modelAgentDeviceId: 'studio-mac' });
    await expect(h.scheduler.create({ ...baseInput, agentKind: 'acp', targetSessionId: 'task-acp', model: undefined, providerId: undefined }))
      .resolves.toMatchObject({ agentKind: 'acp', targetSessionId: 'task-acp' });
    await expect(h.scheduler.create({ ...baseInput, agentKind: 'acp', modelAgentKind: 'codex', model: 'gpt-5', providerId: 'openai', targetSessionId: 'task-acp' }))
      .resolves.toMatchObject({ agentKind: 'acp', modelAgentKind: 'codex', model: 'gpt-5', targetSessionId: 'task-acp' });
    await expect(h.scheduler.create({ ...baseInput, ...engine, persistentSession: true }))
      .resolves.toMatchObject({ ...engine, persistentSession: true });
    await expect(h.scheduler.create({ ...baseInput, ...engine, targetSessionId: 'task-1', persistentSession: true }))
      .resolves.toMatchObject({ ...engine, targetSessionId: 'task-1', persistentSession: true });
    for (const extra of [
      { agentDeviceId: 'invalid/device id' },
      { targetSessionId: 'task-1', modelAgentDeviceId: 'invalid/device id' },
      { primaryHostKey: 'tidy-host', agentDeviceId: 'studio-mac' },
      { providerId: 'anthropic' },
      { modelAgentKind: 'claude-code' as const },
      { executionMode: 'script' as const, scriptConfig: { command: 'echo hi', capabilities: [] } },
    ]) {
      await expect(h.scheduler.create({ ...baseInput, ...engine, ...extra })).rejects.toThrow();
    }
    await expect(h.scheduler.update(saved.id, { agentKind: 'claude-code' })).rejects.toThrow();
    await expect(h.scheduler.update(saved.id, { agentKind: 'claude-code', model: 'deepseek-v4' })).rejects.toThrow(/plugin engine/);
    const builtin = await h.scheduler.update(saved.id, {
      agentKind: 'claude-code', modelAgentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic',
    });
    expect(builtin).toMatchObject({ agentKind: 'claude-code', modelAgentKind: 'claude-code' });
  });

  it('persists an explicit Harness with its model and clears it when following the target', async () => {
    const saved = await h.scheduler.create({ ...baseInput, modelAgentKind: 'pi', model: 'grok-4.6' });
    expect(saved.modelAgentKind).toBe('pi');
    await expect(h.scheduler.update(saved.id, { model: undefined })).rejects.toThrow(/Harness/);
    const followed = await h.scheduler.update(saved.id, { modelAgentKind: undefined, model: undefined });
    expect(followed?.modelAgentKind).toBeUndefined();
    await expect(h.scheduler.create({ ...baseInput, modelAgentKind: 'pi', model: '' })).rejects.toThrow(/Harness/);
  });

  it('preserves a saved shared route on partial edits and validates complete changes', async () => {
    const saved = await h.scheduler.create({ ...baseInput, modelAgentKind: 'pi',
      modelAgentDeviceId: 'shared:owner', providerId: 'shared-provider', model: 'remote-model' });
    expect((await h.scheduler.update(saved.id, { prompt: 'new prompt' })).modelAgentDeviceId).toBe('shared:owner');
    await expect(h.scheduler.update(saved.id, { model: 'other-model' })).rejects.toThrow('newer client');
    await expect(h.scheduler.update(saved.id, { agentDeviceId: 'studio' })).rejects.toThrow('newer client');
    expect((await h.scheduler.get(saved.id))?.model).toBe('remote-model');
    expect((await h.scheduler.update(saved.id, { modelAgentDeviceId: '', model: 'local-model' })).modelAgentDeviceId).toBe('');
    await expect(h.scheduler.create({ ...baseInput, modelAgentDeviceId: 'shared:owner' })).rejects.toThrow('remote model selection');
  });

  it('rejects an incomplete local selection on a bound automation without changing its saved route', async () => {
    const legacy = { ...baseInput, agentKind: 'codex' as const, targetSessionId: 'remote-task', model: 'same-model', providerId: 'openai' };
    const saved = await h.scheduler.create(legacy);
    await expect(h.scheduler.update(saved.id, { modelAgentDeviceId: '' })).rejects.toThrow('bound task');
    expect(await h.scheduler.get(saved.id)).toEqual(saved);
    await expect(h.scheduler.create({ ...legacy, modelAgentDeviceId: '' })).rejects.toThrow('bound task');
    expect(await h.scheduler.update(saved.id, { modelAgentDeviceId: '', modelAgentKind: 'codex' }))
      .toMatchObject({ modelAgentDeviceId: '', modelAgentKind: 'codex', model: 'same-model' });
    const followed = await h.scheduler.update(saved.id, {
      modelAgentDeviceId: undefined, modelAgentKind: undefined, model: undefined, providerId: undefined,
    });
    expect(followed.modelAgentDeviceId).toBeUndefined();
    expect(followed.modelAgentKind).toBeUndefined();
  });

  it('requires an executable local selection before a persistent automation first binds', async () => {
    const persistent = { ...baseInput, persistentSession: true, modelAgentDeviceId: '', model: 'local-model' };
    await expect(h.scheduler.create(persistent)).rejects.toThrow('bound task');
    const saved = await h.scheduler.create({ ...persistent, modelAgentKind: 'codex' });
    expect(await h.scheduler.update(saved.id, { targetSessionId: 'first-run-task' }))
      .toMatchObject({ targetSessionId: 'first-run-task', modelAgentDeviceId: '', modelAgentKind: 'codex' });
  });

  it('applies repeated location changes only to later runs', async () => {
    let finish!: (value: FireResult) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const calls: Schedule[] = [];
    const local = makeHarness({ runnerImpl: async (schedule) => {
      calls.push(schedule);
      if (calls.length > 1) return { sessionId: `task-${calls.length}` };
      entered();
      return new Promise<FireResult>((resolve) => { finish = resolve; });
    } });
    const saved = await local.scheduler.create({ ...baseInput, model: 'original' });
    const run = local.scheduler.runNow(saved.id);
    await started;
    const remote = { modelAgentKind: 'codex' as const, modelAgentDeviceId: 'shared:owner',
      model: 'same-model', providerId: 'same-provider', effort: 'xhigh' as const, fastMode: 'ultrafast' as const };
    const onHost = { ...remote, modelAgentDeviceId: '', effort: undefined, fastMode: false };
    await local.scheduler.update(saved.id, remote);
    expect(calls[0]).toMatchObject({ model: 'original' });
    expect(calls[0].modelAgentDeviceId).toBeUndefined();
    finish({ sessionId: 'original-task' });
    await run;
    await local.scheduler.runNow(saved.id);
    expect(calls[1]).toMatchObject(remote);
    const firstHistory = await local.scheduler.listRuns(saved.id, 10);
    for (const route of [onHost, remote, onHost]) {
      expect(await local.scheduler.update(saved.id, route)).toMatchObject(route);
      await local.scheduler.runNow(saved.id);
      expect(calls.at(-1)).toMatchObject(route);
    }
    expect(calls[0]).toMatchObject({ model: 'original' });
    expect(calls[0].modelAgentDeviceId).toBeUndefined();
    expect(calls[1]).toMatchObject(remote);
    for (const previous of firstHistory) {
      expect((await local.scheduler.listRuns(saved.id, 10)).find((r) => r.id === previous.id)).toEqual(previous);
    }
    expect((await local.scheduler.listRuns(saved.id, 10)).map((r) => r.sessionId).sort())
      .toEqual(['original-task', 'task-2', 'task-3', 'task-4', 'task-5']);
  });

  it('create() computes nextFireAt and adds to active map', async () => {
    const sch = await h.scheduler.create({ ...baseInput });
    expect(sch.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 1, 0));
    expect(sch.status).toBe('active');
    expect(sch.workspaceKind).toBe('dialogue');
    const list = await h.scheduler.list({ status: 'active' });
    expect(list).toHaveLength(1);
  });

  it('Lord Howe 回拨后真实 tick 重排到未来且下一合法槽前不重复', async () => {
    const local = makeHarness();
    local.clock.setTo(Date.UTC(2026, 3, 4, 14, 0, 21));
    const schedule = await local.scheduler.create({
      ...baseInput,
      cronExpr: '0 * * * *',
      timezone: 'Australia/Lord_Howe',
    });
    expect(schedule.nextFireAt).toBe(Date.UTC(2026, 3, 4, 15, 30, 0));

    local.clock.setTo(Date.UTC(2026, 3, 4, 15, 30, 0));
    await local.scheduler.tick();
    expect(local.runner.fire).toHaveBeenCalledTimes(1);
    const run = (await local.storage.listRuns(schedule.id))[0];
    const updated = await local.storage.get(schedule.id);
    expect(run?.finishedAt).toBeDefined();
    expect(updated?.nextFireAt).toBeDefined();
    expect(updated!.nextFireAt!).toBeGreaterThan(run!.finishedAt!);

    local.clock.advance(30_000);
    await local.scheduler.tick();
    expect(local.runner.fire).toHaveBeenCalledTimes(1);
  });

  it('marks skipped child runs as zero-cost', async () => {
    const childHarness = makeHarness({
      runnerImpl: async (_schedule, ctx) => {
        await ctx.createChildRun?.({ status: 'skipped' });
        return { sessionId: '' };
      },
    });
    const sch = await childHarness.scheduler.create({ ...baseInput });

    await childHarness.scheduler.runNow(sch.id);

    const skippedRun = (await childHarness.scheduler.listRuns(sch.id)).find(
      (run) => run.status === 'skipped',
    );
    expect(skippedRun?.costAttribution).toBe('zero');
  });

  it('create() preserves dialogue workspace target', async () => {
    const sch = await h.scheduler.create({ ...baseInput, workspaceKind: 'dialogue' });
    expect(sch.workspaceKind).toBe('dialogue');
  });

  it('create() 未传 workspaceKind 时按目标推断 dialogue/project', async () => {
    const withDir = await h.scheduler.create({ ...baseInput, workingDir: '/repo' });
    expect(withDir.workspaceKind).toBe('project');
    const withWorktree = await h.scheduler.create({ ...baseInput, useWorktree: true });
    expect(withWorktree.workspaceKind).toBe('project');
    const heartbeat = await h.scheduler.create({ ...baseInput, targetSessionId: 's-1' });
    expect(heartbeat.workspaceKind).toBe('project');
    const explicit = await h.scheduler.create({ ...baseInput, workspaceKind: 'project' });
    expect(explicit.workspaceKind).toBe('project');
    const blankDir = await h.scheduler.create({ ...baseInput, workingDir: '  ' });
    expect(blankDir.workspaceKind).toBe('dialogue');
  });

  it('keeps storage unchanged when model admission rejects create or update', async () => {
    const validateModelSelection = vi.fn(async (candidate: Schedule, previous?: Schedule) => {
      if (candidate.model === 'unavailable') throw new Error('invalid model location');
      if (previous) expect(previous.model).toBe('available');
    });
    const h = makeHarness({ validateModelSelection });
    await expect(h.scheduler.create({ ...baseInput, model: 'unavailable' }))
      .rejects.toThrow('invalid model location');
    expect(h.storage.schedules.size).toBe(0);
    const saved = await h.scheduler.create({ ...baseInput, model: 'available' });
    await expect(h.scheduler.update(saved.id, { model: 'unavailable' }))
      .rejects.toThrow('invalid model location');
    expect(await h.storage.get(saved.id)).toEqual(saved);
    await h.scheduler.update(saved.id, { name: 'renamed' });
    expect(validateModelSelection).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'renamed', model: 'available' }), saved);
    expect(h.fireCalls).toHaveLength(0);
  });

  it.each(['manual', 'automatic'] as const)(
    'keeps the original fire context while target validation waits (%s)',
    async (mode) => {
      let owner = 'a';
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      const local = makeHarness({
        captureFireContext: () => {
          const captured = owner;
          return () => { if (owner !== captured) throw new Error('owner changed'); };
        },
        validateTargetSession: async (_id, op) => {
          if (op === 'fire') { entered(); await gate; }
        },
      });
      const schedule = await local.scheduler.create({ ...baseInput, targetSessionId: 'bound' });
      if (mode === 'automatic') local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
      const fire = mode === 'manual' ? local.scheduler.runNow(schedule.id) : local.scheduler.tick();
      await started;
      owner = 'b';
      release();
      await fire;
      expect(local.fireCalls).toHaveLength(0);
      expect([...local.storage.runs.values()].at(-1)).toMatchObject({ status: 'failed', errorMsg: 'owner changed' });
    },
  );

  it.each(['manual', 'automatic'] as const)(
    'keeps script fires independent of the agent owner guard (%s)',
    async (mode) => {
      const local = makeHarness({ captureFireContext: () => () => { throw new Error('owner changed'); } });
      const schedule = await local.scheduler.create({ ...baseInput, executionMode: 'script', workspaceKind: 'project', workingDir: '/repo', scriptConfig: { command: 'echo ok', capabilities: [] } });
      if (mode === 'automatic') {
        local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
        await local.scheduler.tick();
      } else {
        await local.scheduler.runNow(schedule.id);
      }
      expect(local.fireCalls).toHaveLength(1);
    },
  );

  it('passes the complete candidate Harness to host validation before saving and firing', async () => {
    let allowedAgent = 'codex';
    const validateTargetSession = vi.fn(async (
      _target: string,
      _operation: 'create' | 'update' | 'fire',
      selection: Pick<Schedule, 'modelAgentKind'>,
    ) => {
      if (selection.modelAgentKind && selection.modelAgentKind !== allowedAgent) {
        throw new Error('target Harness is fixed');
      }
    });
    const local = makeHarness({ validateTargetSession });
    await expect(local.scheduler.create({ ...baseInput, targetSessionId: 'bound',
      modelAgentKind: 'pi', model: 'test-model' })).rejects.toThrow('Harness is fixed');
    expect(local.storage.schedules.size).toBe(0);
    const schedule = await local.scheduler.create({ ...baseInput, targetSessionId: 'bound',
      modelAgentKind: 'codex', model: 'test-model' });
    await expect(local.scheduler.update(schedule.id, { modelAgentKind: 'pi' }))
      .rejects.toThrow('Harness is fixed');
    expect((await local.storage.get(schedule.id))?.modelAgentKind).toBe('codex');
    await local.scheduler.update(schedule.id, { name: 'same route' });
    expect(validateTargetSession).toHaveBeenLastCalledWith('bound', 'update',
      expect.objectContaining({ modelAgentKind: 'codex' }));

    allowedAgent = 'pi';
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await local.scheduler.tick();
    expect(local.fireCalls).toHaveLength(0);
    expect(validateTargetSession).toHaveBeenLastCalledWith('bound', 'fire',
      expect.objectContaining({ modelAgentKind: 'codex' }));
    await local.scheduler.runNow(schedule.id);
    expect(local.fireCalls).toHaveLength(0);
    const follow = await local.scheduler.update(schedule.id, { modelAgentKind: undefined });
    expect(follow.modelAgentKind).toBeUndefined();
  });

  it('rejects persisted Review targets at create, update, automatic fire, and runNow after restart', async () => {
    const sourceBySessionId = new Map<string, string>([
      ['session-normal', 'desktop'],
      ['session-review', 'review'],
    ]);
    const operations: Array<{ targetSessionId: string; operation: string }> = [];
    const validateTargetSession = async (
      targetSessionId: string,
      operation: 'create' | 'update' | 'fire',
    ): Promise<void> => {
      operations.push({ targetSessionId, operation });
      if (sourceBySessionId.get(targetSessionId) === 'review') {
        throw new Error('Review tasks cannot be targets of scheduled automations');
      }
    };
    const local = makeHarness({ validateTargetSession });

    await expect(
      local.scheduler.create({ ...baseInput, targetSessionId: 'session-review' }),
    ).rejects.toThrow('Review tasks cannot be targets');
    expect(local.storage.schedules.size).toBe(0);

    const schedule = await local.scheduler.create({
      ...baseInput,
      targetSessionId: 'session-normal',
    });
    await expect(
      local.scheduler.update(schedule.id, { targetSessionId: 'session-review' }),
    ).rejects.toThrow('Review tasks cannot be targets');
    expect((await local.storage.get(schedule.id))?.targetSessionId).toBe('session-normal');

    sourceBySessionId.set('session-normal', 'review');
    const restarted = makeHarness({
      storage: local.storage,
      clock: local.clock,
      validateTargetSession,
    });
    await restarted.scheduler.start();
    try {
      local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 0));
      await restarted.scheduler.tick();
      expect(restarted.runner.fire).not.toHaveBeenCalled();
      expect(await restarted.scheduler.listRuns(schedule.id)).toMatchObject([
        {
          status: 'failed',
          errorMsg: 'Review tasks cannot be targets of scheduled automations',
        },
      ]);

      await restarted.scheduler.runNow(schedule.id);
      expect(restarted.runner.fire).not.toHaveBeenCalled();
      const runs = await restarted.scheduler.listRuns(schedule.id);
      expect(runs).toHaveLength(2);
      expect(runs.every((run) => run.status === 'failed')).toBe(true);
    } finally {
      await restarted.scheduler.stop();
    }

    expect(operations.map((entry) => entry.operation)).toEqual([
      'create',
      'create',
      'update',
      'fire',
      'fire',
    ]);
  });

  it('create()/update() 把 app 管理工作区目录归一成对话任务(host 注入谓词)', async () => {
    const h2 = makeHarness({
      isManagedWorkspaceDir: (dir) => dir.startsWith('/managed/'),
    });
    const sch = await h2.scheduler.create({
      ...baseInput,
      workingDir: '/managed/2026-06-12/sess-1',
    });
    expect(sch.workspaceKind).toBe('dialogue');
    expect(sch.workingDir).toBeUndefined();
    const proj = await h2.scheduler.create({ ...baseInput, workingDir: '/repo' });
    expect(proj.workspaceKind).toBe('project');
    expect(proj.workingDir).toBe('/repo');
    const updated = await h2.scheduler.update(proj.id, {
      workingDir: '/managed/2026-06-12/sess-2',
    });
    expect(updated.workspaceKind).toBe('dialogue');
    expect(updated.workingDir).toBeUndefined();
    const plain = await h.scheduler.create({
      ...baseInput,
      workingDir: '/managed/2026-06-12/sess-3',
    });
    expect(plain.workspaceKind).toBe('project');
  });

  it('update() 换 agentKind 时丢弃上一引擎的 model / providerId / effort(回到默认路由)', async () => {
    const sch = await h.scheduler.create({
      ...baseInput,
      agentKind: 'codex',
      model: 'gpt-6-astra',
      providerId: 'openai',
      effort: 'medium',
      fastMode: true,
    });
    const switched = await h.scheduler.update(sch.id, { agentKind: 'claude-code' });
    expect(switched.agentKind).toBe('claude-code');
    expect(switched.model).toBeUndefined();
    expect(switched.providerId).toBeUndefined();
    expect(switched.effort).toBeUndefined();
    expect(switched.fastMode).toBe(false);
    const back = await h.scheduler.update(sch.id, { agentKind: 'codex' });
    expect(back.fastMode).toBe(false);
    expect(back.model).toBeUndefined();
    const stored = h.storage.schedules.get(sch.id)!;
    expect(Object.prototype.hasOwnProperty.call(stored, 'model')).toBe(true);
    expect(stored.model).toBeUndefined();
    expect(stored.providerId).toBeUndefined();

    const sch2 = await h.scheduler.create({
      ...baseInput,
      agentKind: 'codex',
      model: 'gpt-6-astra',
      providerId: 'openai',
      fastMode: true,
    });
    const same = await h.scheduler.update(sch2.id, { agentKind: 'codex', prompt: 'p2' });
    expect(same.model).toBe('gpt-6-astra');
    expect(same.providerId).toBe('openai');
    expect(same.fastMode).toBe(true);
    const untouched = await h.scheduler.update(sch2.id, { prompt: 'p3' });
    expect(untouched.model).toBe('gpt-6-astra');

    const explicit = await h.scheduler.update(sch2.id, {
      agentKind: 'claude-code',
      model: 'claude-fable-5-1',
      providerId: 'anthropic',
    });
    expect(explicit.model).toBe('claude-fable-5-1');
    expect(explicit.providerId).toBe('anthropic');
    expect(explicit.effort).toBeUndefined();
    expect(explicit.fastMode).toBe(false);
    const keepFast = await h.scheduler.update(sch2.id, { agentKind: 'codex', fastMode: true });
    expect(keepFast.fastMode).toBe(true);
  });

  it('update() 改了模型或来源却没带运行位置时回到本机(旧版远程编辑的全量表单)', async () => {
    const sch = await h.scheduler.create({
      ...baseInput,
      modelAgentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'remote-sub',
      agentDeviceId: 'studio',
    });
    expect(sch.agentDeviceId).toBe('studio');
    const renamed = await h.scheduler.update(sch.id, {
      name: 'renamed', agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'remote-sub',
    });
    expect(renamed.agentDeviceId).toBe('studio');
    const moved = await h.scheduler.update(sch.id, { model: 'claude-sonnet-5-5', providerId: 'anthropic' });
    expect(moved.agentDeviceId).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(h.storage.schedules.get(sch.id)!, 'agentDeviceId')).toBe(true);
    await expect(h.scheduler.create({ ...baseInput, agentDeviceId: 'studio' }))
      .rejects.toThrow('agentDeviceId requires an explicit model');
  });

  it('update() 改了具体模型却没提模式时去掉模式，原样回传或显式给了按调用方', async () => {
    const sch = await h.scheduler.create({
      ...baseInput, modelAgentKind: 'codex', agentKind: 'codex', model: 'gpt-saved', providerId: 'openai', modelGroup: '  daily  ',
    });
    expect(sch.modelGroup).toBe('daily');
    const echoed = await h.scheduler.update(sch.id, { name: 'renamed', model: 'gpt-saved', providerId: 'openai' });
    expect(echoed.modelGroup).toBe('daily');
    const kept = await h.scheduler.update(sch.id, { model: 'gpt-other', modelGroup: 'daily' });
    expect(kept.modelGroup).toBe('daily');
    const changed = await h.scheduler.update(sch.id, { model: 'gpt-third' });
    expect(changed.modelGroup).toBeUndefined();
    const again = await h.scheduler.update(sch.id, { modelGroup: 'review' });
    expect(again.modelGroup).toBe('review');
    const cleared = await h.scheduler.update(sch.id, { modelGroup: undefined });
    expect(cleared.modelGroup).toBeUndefined();
    await expect(h.scheduler.create({ ...baseInput, modelGroup: 'x'.repeat(65) })).rejects.toThrow('modelGroup');
  });

  it('update() 只换了运行位置却没提模式时也去掉模式，原样回传保留', async () => {
    const sch = await h.scheduler.create({
      ...baseInput, modelAgentKind: 'codex', agentKind: 'codex', model: 'gpt-saved', providerId: 'openai',
      modelAgentDeviceId: '', modelGroup: 'daily',
    });
    const echoed = await h.scheduler.update(sch.id, { model: 'gpt-saved', providerId: 'openai', modelAgentDeviceId: '' });
    expect(echoed.modelGroup).toBe('daily');
    const moved = await h.scheduler.update(sch.id, { model: 'gpt-saved', providerId: 'openai', modelAgentDeviceId: 'desk-2' });
    expect(moved.modelGroup).toBeUndefined();
    expect(moved.modelAgentDeviceId).toBe('desk-2');
  });

  it('update() 给了真实 workingDir 时翻成 project(与 create 推断对称)', async () => {
    const sch = await h.scheduler.create({ ...baseInput });
    const updated = await h.scheduler.update(sch.id, { workingDir: '/real/project' });
    expect(updated.workspaceKind).toBe('project');
    expect(updated.workingDir).toBe('/real/project');
    const sch2 = await h.scheduler.create({ ...baseInput });
    const updated2 = await h.scheduler.update(sch2.id, {
      workingDir: '/x',
      workspaceKind: 'dialogue',
    });
    expect(updated2.workspaceKind).toBe('dialogue');
  });

  it('update() 解绑 targetSessionId 或无目录非 worktree 更新时将 workspaceKind 归一化为 dialogue', async () => {
    const bound = await h.scheduler.create({ ...baseInput, targetSessionId: 'sess-1' });
    expect(bound.workspaceKind).toBe('project');
    const unbound = await h.scheduler.update(bound.id, { targetSessionId: undefined });
    expect(unbound.targetSessionId).toBeUndefined();
    expect(unbound.workspaceKind).toBe('dialogue');

    const boundWithDir = await h.scheduler.create({
      ...baseInput,
      targetSessionId: 'sess-2',
      workingDir: '/real/project',
    });
    const unboundWithDir = await h.scheduler.update(boundWithDir.id, { targetSessionId: undefined });
    expect(unboundWithDir.workspaceKind).toBe('project');

    const clearedDir = await h.scheduler.update(unboundWithDir.id, { workingDir: undefined });
    expect(clearedDir.workspaceKind).toBe('dialogue');

    const legacyProject = await h.scheduler.create({ ...baseInput, workspaceKind: 'project' });
    expect(legacyProject.workspaceKind).toBe('project');
    const healed = await h.scheduler.update(legacyProject.id, {
      groupDelivery: { groupId: '20000000-0000-4000-8000-000000000001', sender: 'assistant' },
    });
    expect(healed.workspaceKind).toBe('dialogue');

    const explicitProject = await h.scheduler.update(healed.id, { workspaceKind: 'project' });
    expect(explicitProject.workspaceKind).toBe('project');
  });

  it('updateFromCurrent() 返回 null 时不写存储也不推进 updatedAt', async () => {
    const sch = await h.scheduler.create({ ...baseInput });
    h.clock.advance(5_000);
    const unchanged = await h.scheduler.updateFromCurrent(sch.id, async () => null);
    expect(unchanged.updatedAt).toBe(sch.updatedAt);
    expect(unchanged.scheduleRevision).toBe(sch.scheduleRevision);
  });

  it('validates script-only schedule shape before insert/update', async () => {
    await expect(
      h.scheduler.create({
        ...baseInput,
        executionMode: 'script',
        scriptConfig: { command: '  ', capabilities: [] },
        workspaceKind: 'project',
        workingDir: '/repo',
        prompt: '',
      }),
    ).rejects.toThrow('non-empty command');

    const script = await h.scheduler.create({
      ...baseInput,
      executionMode: 'script',
      scriptConfig: {
        command: '  python auto.py  ',
        timeoutMs: 1234.8,
        capabilities: ['jira.read', 'jira.read', 'sessions.dispatch'],
      },
      workspaceKind: 'project',
      workingDir: '/repo',
      prompt: '',
    });
    expect(script.scriptConfig).toEqual({
      command: 'python auto.py',
      timeoutMs: 1234,
      capabilities: ['jira.read', 'sessions.dispatch'],
    });

    await expect(h.scheduler.update(script.id, { useWorktree: true })).rejects.toThrow(
      'does not support worktrees or persistent sessions',
    );
    await expect(h.scheduler.update(script.id, { silentWhenIdle: true })).rejects.toThrow(
      'does not support silentWhenIdle',
    );

    const bound = await h.scheduler.update(script.id, { targetSessionId: 'owner-session' });
    expect(bound.targetSessionId).toBe('owner-session');
    expect(bound.executionMode).toBe('script');

    await expect(
      h.scheduler.update(script.id, { executionMode: 'agent', scriptConfig: null }),
    ).rejects.toThrow('prompt is required for agent execution mode');
    const converted = await h.scheduler.update(script.id, {
      executionMode: 'agent',
      scriptConfig: null,
      prompt: '/standup',
    });
    expect(converted.executionMode).toBe('agent');
    expect(converted.scriptConfig).toBeUndefined();
    const renamed = await h.scheduler.update(script.id, { name: 'renamed' });
    expect(renamed.name).toBe('renamed');

    await expect(
      h.scheduler.create({ ...baseInput, prompt: '   ' }),
    ).rejects.toThrow('prompt is required for agent execution mode');
  });

  it('rejects remote model routes in scripts and preserves the saved automation', async () => {
    const remote = { modelAgentKind: 'codex' as const, modelAgentDeviceId: 'shared:owner',
      model: 'same-model', providerId: 'openai' };
    const script = { executionMode: 'script' as const, workspaceKind: 'project' as const,
      workingDir: '/repo', scriptConfig: { command: 'node run.mjs', capabilities: ['sessions.dispatch' as const] } };
    await expect(h.scheduler.create({ ...baseInput, ...remote, ...script })).rejects.toThrow('script execution does not support remote model sources');
    const saved = await h.scheduler.create({ ...baseInput, ...remote, agentDeviceId: 'legacy-studio' });
    await expect(h.scheduler.update(saved.id, script)).rejects.toThrow('script execution does not support remote model sources');
    expect(await h.scheduler.get(saved.id)).toEqual(saved);
    expect(await h.scheduler.update(saved.id, { ...script, modelAgentDeviceId: '' })).toMatchObject({
      ...script, ...remote, modelAgentDeviceId: '',
    });
  });

  it.each([undefined, 30_000])('stops automatic fires at expireAt (interval=%s)', async (intervalMs) => {
    const expireAt = h.clock.now() + 60_000;
    const sch = await h.scheduler.create({ ...baseInput, intervalMs, expireAt });
    h.clock.setTo(sch.nextFireAt!);
    await h.scheduler.tick();
    expect(h.fireCalls).toHaveLength(1);
    expect((await h.scheduler.get(sch.id))?.nextFireAt).toBeUndefined();
    h.clock.setTo(expireAt);
    await h.scheduler.tick();
    expect(await h.scheduler.get(sch.id)).toMatchObject({ status: 'expired', nextFireAt: undefined });
    h.clock.advance(120_000);
    await h.scheduler.tick();
    expect(h.fireCalls).toHaveLength(1);
  });

  it('expires overdue rows on startup without dispatching them', async () => {
    const sch = await h.scheduler.create(baseInput);
    await h.storage.update(sch.id, { expireAt: h.clock.now() - 1 });
    await h.scheduler.start();
    try {
      expect(await h.scheduler.get(sch.id)).toMatchObject({ status: 'expired', nextFireAt: undefined });
      h.clock.advance(120_000);
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(0);
    } finally { await h.scheduler.stop(); }
  });

  it('does not revive a deadline-expired row on rename or resume, but permits extending it', async () => {
    const sch = await h.scheduler.create({ ...baseInput, expireAt: h.clock.now() - 1 });
    expect(sch.status).toBe('expired');
    expect((await h.scheduler.update(sch.id, { name: 'renamed' })).status).toBe('expired');
    expect((await h.scheduler.resume(sch.id)).status).toBe('expired');
    const renewed = await h.scheduler.update(sch.id, { expireAt: h.clock.now() + 120_000 });
    expect(renewed.status).toBe('active');
    expect(renewed.nextFireAt).toBeGreaterThan(h.clock.now());
  });

  it.each([
    { consumed: false, clear: false }, { consumed: false, clear: true },
    { consumed: true, clear: false }, { consumed: true, clear: true },
  ])('reactivates only an unconsumed one-shot after a deadline edit (%j)', async ({ consumed, clear }) => {
    const expireAt = h.clock.now() + (consumed ? 120_000 : 20_000);
    const sch = await h.scheduler.create({ ...baseInput, recurring: false, expireAt });
    h.clock.setTo(consumed ? sch.nextFireAt! : expireAt);
    await h.scheduler.tick();
    expect((await h.scheduler.get(sch.id))?.status).toBe('expired');
    const updated = await h.scheduler.update(sch.id, { expireAt: clear ? null : h.clock.now() + 120_000 });
    expect(updated.status).toBe(consumed ? 'expired' : 'active');
    if (!consumed) expect(updated.nextFireAt).toBeGreaterThan(h.clock.now());
    else expect(updated.nextFireAt).toBeUndefined();
    h.clock.setTo(updated.nextFireAt ?? h.clock.now() + 60_000);
    await h.scheduler.tick();
    expect(h.fireCalls).toHaveLength(1);
    expect((await h.scheduler.get(sch.id))?.status).toBe('expired');
  });

  it('checks wall time after a due fire waited past its deadline', async () => {
    const sch = await h.scheduler.create({ ...baseInput, expireAt: h.clock.now() + 60_000 });
    h.clock.advance(120_000);
    await h.scheduler.tick();
    expect(h.fireCalls).toHaveLength(0);
    expect((await h.scheduler.get(sch.id))?.status).toBe('expired');
  });

  it('allows an already-started run to finish across the deadline without rescheduling', async () => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const local = makeHarness({ runnerImpl: async (_schedule, ctx) => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      expect(ctx.signal.aborted).toBe(false);
      return { sessionId: 'finished' };
    } });
    const expireAt = local.clock.now() + 60_000;
    const sch = await local.scheduler.create({ ...baseInput, expireAt });
    local.clock.setTo(sch.nextFireAt!);
    const fire = local.scheduler.tick();
    await ready;
    local.clock.setTo(expireAt);
    await local.scheduler.tick();
    release();
    await fire;
    expect(await local.scheduler.get(sch.id)).toMatchObject({ status: 'expired', nextFireAt: undefined });
    expect((await local.scheduler.listRuns(sch.id))[0]?.status).toBe('success');
  });

  it.each(['elapsed', 'shortened', 'cleared'] as const)('checks the latest deadline before queued dispatch (%s)', async (change) => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    let dispatched = false;
    const local = makeHarness({ runnerImpl: async (_schedule, ctx) => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      dispatched = ctx.canDispatch?.() !== false;
      return { sessionId: 'busy-task', deferred: !dispatched };
    } });
    const expireAt = local.clock.now() + 120_000;
    const sch = await local.scheduler.create({ ...baseInput, expireAt });
    local.clock.setTo(sch.nextFireAt!);
    const fire = local.scheduler.tick();
    await ready;
    if (change === 'shortened') await local.scheduler.update(sch.id, { expireAt: local.clock.now() });
    else {
      if (change === 'cleared') await local.scheduler.update(sch.id, { expireAt: null });
      local.clock.setTo(expireAt);
    }
    release();
    await fire;
    expect(dispatched).toBe(change === 'cleared');
  });

  it.each(['shortened', 'cleared'] as const)('syncs another instance deadline into a queued dispatch (%s)', async (change) => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    let dispatched = false;
    const local = makeHarness({ runnerImpl: async (_schedule, ctx) => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      dispatched = ctx.canDispatch?.() !== false;
      return { sessionId: '', deferred: !dispatched };
    } });
    const expireAt = local.clock.now() + 120_000;
    const sch = await local.scheduler.create({ ...baseInput, expireAt });
    local.clock.setTo(sch.nextFireAt!);
    const fire = local.scheduler.tick();
    await ready;
    await local.storage.update(sch.id, change === 'cleared'
      ? { expireAt: undefined }
      : { expireAt: local.clock.now(), status: 'expired' });
    local.clock.setTo(change === 'cleared' ? expireAt : local.clock.now() + 30_000);
    await local.scheduler.tick();
    release();
    await fire;
    expect(dispatched).toBe(change === 'cleared');
  });

  it.each(['failed', 'succeeded'] as const)('preserves a due one-shot when its target move %s', async (outcome) => {
    let moving = true;
    const source = makeHarness({ runnerImpl: async () => moving
      ? { sessionId: 'source-task', deferred: true, deferRetryMs: 2_000, deferReason: TASK_MOVING_DEFER_REASON }
      : { sessionId: 'source-task' } });
    const target = makeHarness({ clock: source.clock });
    const input = { ...baseInput, recurring: false, intervalMs: 1_000 };
    try {
      await source.scheduler.start();
      const schedule = await source.scheduler.create({ ...input, targetSessionId: 'source-task' });
      source.clock.setTo(schedule.nextFireAt!);
      await source.scheduler.tick();
      const pending = await source.scheduler.get(schedule.id);
      expect(pending).toMatchObject({ status: 'active', nextFireAt: source.clock.now() + 2_000 });
      expect(pending?.lastFiredAt).toBeUndefined();
      expect(await source.scheduler.listRuns(schedule.id)).toEqual([]);

      if (outcome === 'succeeded') {
        await target.scheduler.start();
        source.clock.setTo(pending!.nextFireAt! + 1_000);
        const restored = await target.scheduler.restoreMovedSchedule(
          { ...input, targetSessionId: 'target-task' },
          { id: 'moved-once', paused: false, pendingFireAt: pending!.nextFireAt },
        );
        expect(restored.nextFireAt).toBe(pending!.nextFireAt);
        await source.scheduler.delete(schedule.id);
        await source.scheduler.tick();
        await target.scheduler.tick();
        expect(source.fireCalls).toHaveLength(1);
        expect(target.fireCalls).toHaveLength(1);
        expect((await target.scheduler.get(restored.id))?.status).toBe('expired');
      } else {
        moving = false;
        source.clock.setTo(pending!.nextFireAt!);
        await source.scheduler.tick();
        expect(source.fireCalls).toHaveLength(2);
        expect(await source.scheduler.listRuns(schedule.id)).toEqual([expect.objectContaining({ status: 'success' })]);
        expect((await source.scheduler.get(schedule.id))?.status).toBe('expired');
      }
    } finally {
      await source.scheduler.stop();
      await target.scheduler.stop();
    }
  });

  it.each(['future', 'paused', 'manual', 'deadline'] as const)(
    'restores one-shot fire times without changing scheduler eligibility (%s)', async (scenario) => {
      const local = makeHarness();
      const now = local.clock.now();
      const pendingFireAt = now + 10_000;
      const restored = await local.scheduler.restoreMovedSchedule({
        ...baseInput, recurring: false, manual: scenario === 'manual', targetSessionId: 'target-task',
        ...(scenario === 'deadline' ? { expireAt: now } : {}),
      }, { id: 'moved-once', paused: scenario === 'paused', pendingFireAt });

      expect(restored.nextFireAt).toBe(scenario === 'future' ? pendingFireAt : undefined);
      expect(restored.status).toBe(scenario === 'paused' ? 'paused' : scenario === 'deadline' ? 'expired' : 'active');
    },
  );

  it.each([true, false])('does not change a one-shot timer when Run now is blocked by a move (manual=%s)', async (manual) => {
    const local = makeHarness({ runnerImpl: async () => ({
      sessionId: 'moving-task', deferred: true, deferRetryMs: 90_000, deferReason: TASK_MOVING_DEFER_REASON,
    }) });
    const schedule = await local.scheduler.create({ ...baseInput, manual, recurring: false });

    expect(await local.scheduler.runNow(schedule.id)).toMatchObject({ deferred: true });
    expect(await local.scheduler.get(schedule.id)).toMatchObject({ status: 'active' });
    expect((await local.scheduler.get(schedule.id))?.nextFireAt).toBe(schedule.nextFireAt);
    expect((await local.scheduler.get(schedule.id))?.lastFiredAt).toBeUndefined();
    expect(await local.scheduler.listRuns(schedule.id)).toEqual([]);
  });

  it('postpones an already armed manual retry while its task is moving', async () => {
    let moving = false;
    const local = makeHarness({ runnerImpl: async () => local.fireCalls.length === 3
      ? { sessionId: 'source-task' }
      : { sessionId: 'source-task', deferred: true, deferRetryMs: 2_000,
          ...(moving ? { deferReason: TASK_MOVING_DEFER_REASON } : {}) } });
    try {
      await local.scheduler.start();
      const schedule = await local.scheduler.create({ ...baseInput, manual: true, recurring: false });
      expect(schedule.nextFireAt).toBeUndefined();
      await local.scheduler.runNow(schedule.id);
      const firstRetry = (await local.scheduler.get(schedule.id))?.nextFireAt;
      expect(firstRetry).toBe(local.clock.now() + 2_000);
      moving = true;
      local.clock.setTo(firstRetry!);
      await local.scheduler.tick();
      const postponed = (await local.scheduler.get(schedule.id))?.nextFireAt;
      expect(postponed).toBeGreaterThan(local.clock.now());
      expect(await local.scheduler.listRuns(schedule.id)).toEqual([]);
      moving = false;
      local.clock.setTo(postponed!);
      await local.scheduler.tick();
      expect(await local.scheduler.listRuns(schedule.id)).toEqual([expect.objectContaining({ status: 'success' })]);
      expect((await local.scheduler.get(schedule.id))?.nextFireAt).toBeUndefined();
    } finally {
      await local.scheduler.stop();
    }
  });

  it.each([false, true])('bounds a deferred retry by the deadline (manual=%s)', async (manual) => {
    const local = makeHarness({ runnerImpl: async () => ({ sessionId: 'busy', deferred: true, deferRetryMs: 120_000 }) });
    const expireAt = local.clock.now() + 60_000;
    const sch = await local.scheduler.create({ ...baseInput, expireAt });
    local.clock.setTo(sch.nextFireAt!);
    if (manual) await local.scheduler.runNow(sch.id);
    else await local.scheduler.tick();
    expect((await local.scheduler.get(sch.id))?.nextFireAt).toBeUndefined();
    local.clock.setTo(expireAt);
    await local.scheduler.tick();
    expect((await local.scheduler.get(sch.id))?.status).toBe('expired');
    expect(local.fireCalls).toHaveLength(1);
  });

  it('uses the claimed deadline when another instance shortens it after the scan', async () => {
    const sch = await h.scheduler.create({ ...baseInput, expireAt: h.clock.now() + 120_000 });
    const claim = h.storage.claimDueFire.bind(h.storage);
    vi.spyOn(h.storage, 'claimDueFire').mockImplementationOnce(async (id, next) => {
      await h.storage.update(id, { expireAt: h.clock.now() });
      return claim(id, next);
    });
    h.clock.setTo(sch.nextFireAt!);
    await h.scheduler.tick();
    expect(h.fireCalls).toHaveLength(0);
    expect((await h.scheduler.get(sch.id))?.status).toBe('expired');
  });

  it('does not overwrite a deadline extension made during expiration', async () => {
    const sch = await h.scheduler.create({ ...baseInput, expireAt: h.clock.now() + 60_000 });
    const update = h.storage.update.bind(h.storage);
    const extended = h.clock.now() + 180_000;
    vi.spyOn(h.storage, 'update').mockImplementationOnce(async (id, patch, expected) => {
      await update(id, { expireAt: extended });
      return update(id, patch, expected);
    });
    h.clock.advance(60_000);
    await h.scheduler.tick();
    expect(await h.scheduler.get(sch.id)).toMatchObject({ status: 'active', expireAt: extended });
    await h.scheduler.tick();
    expect(h.fireCalls).toHaveLength(1);
  });

  it('clears a deadline over JSON while omission preserves it and manual force-fire stays available', async () => {
    const sch = await h.scheduler.create({ ...baseInput, expireAt: h.clock.now() - 1 });
    await h.scheduler.runNow(sch.id);
    expect(h.fireCalls).toHaveLength(1);
    expect((await h.scheduler.update(sch.id, { name: 'kept' })).expireAt).toBe(sch.expireAt);
    const cleared = await h.scheduler.update(sch.id, JSON.parse('{"expireAt":null}'));
    expect(cleared).toMatchObject({ status: 'active', expireAt: undefined });
    expect(cleared.nextFireAt).toBeGreaterThan(h.clock.now());
  });

  it.each(['shortened', 'cleared'] as const)('tracks deadline edits during insertRun (%s)', async (change) => {
    let dispatched = false;
    const local = makeHarness({ runnerImpl: async (_schedule, ctx) => {
      dispatched = ctx.canDispatch?.() !== false;
      return { sessionId: '', deferred: !dispatched };
    } });
    const expireAt = local.clock.now() + 120_000;
    const sch = await local.scheduler.create({ ...baseInput, expireAt });
    const insertRun = local.storage.insertRun.bind(local.storage);
    vi.spyOn(local.storage, 'insertRun').mockImplementationOnce(async (run) => {
      if (change === 'cleared') local.clock.setTo(expireAt);
      await local.scheduler.update(sch.id, { expireAt: change === 'cleared' ? null : local.clock.now() });
      return insertRun(run);
    });
    local.clock.setTo(sch.nextFireAt!);
    await local.scheduler.tick();
    expect(dispatched).toBe(change === 'cleared');
  });

  it.each([false, true])('preserves completion scheduling during a rename (claimed=%s)', async (claimed) => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const local = makeHarness({ runnerImpl: async () => {
      entered();
      if (claimed) await held;
      return { sessionId: 'completed' };
    } });
    const sch = await local.scheduler.create(baseInput);
    local.clock.setTo(sch.nextFireAt!);
    const fire = claimed ? local.scheduler.tick() : undefined;
    if (claimed) await ready;
    const get = local.storage.get.bind(local.storage);
    let completed!: Schedule;
    vi.spyOn(local.storage, 'get').mockImplementationOnce(async (id) => {
      const snapshot = await get(id);
      release();
      await (fire ?? local.scheduler.tick());
      completed = (await get(id))!;
      return snapshot;
    });
    await local.scheduler.update(sch.id, { name: 'renamed' });
    expect(await local.scheduler.get(sch.id)).toMatchObject({
      name: 'renamed', nextFireAt: completed.nextFireAt, lastFiredAt: completed.lastFiredAt,
    });
    await local.scheduler.tick();
    expect(local.fireCalls).toHaveLength(1);
  });

  it.each([false, true])('recalculates a deferred retry after a deadline edit (manual=%s)', async (manual) => {
    const local = makeHarness({ runnerImpl: async () => {
      local.clock.setTo(expireAt);
      return { sessionId: '', deferred: true };
    } });
    const expireAt = local.clock.now() + 120_000;
    const sch = await local.scheduler.create({ ...baseInput, expireAt });
    const renewed = manual ? undefined : expireAt + 180_000;
    const update = local.storage.update.bind(local.storage);
    let raced = false;
    vi.spyOn(local.storage, 'update').mockImplementation(async (id, patch, expected) => {
      if (!raced && patch.status === 'expired') {
        raced = true;
        await update(id, { expireAt: renewed });
      }
      return update(id, patch, expected);
    });
    local.clock.setTo(sch.nextFireAt!);
    if (manual) await local.scheduler.runNow(sch.id);
    else await local.scheduler.tick();
    expect(raced).toBe(true);
    const after = await local.scheduler.get(sch.id);
    expect(after).toMatchObject({
      status: 'active', expireAt: renewed, nextFireAt: expireAt + 60_000,
    });
    expect(after?.lastFiredAt).toBeUndefined();
  });

  it('fires a rescheduled one-shot exactly once after the original run finishes and the scheduler restarts', async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<FireResult>();
    const generateId = makeIdGen();
    const original = makeHarness({ generateId, runnerImpl: () => {
      started.resolve();
      return finish.promise;
    } });
    const { clock, storage, scheduler } = original;
    const schedule = await scheduler.create({ ...baseInput, recurring: false, targetSessionId: 'bound-task' });
    clock.setTo(schedule.nextFireAt!);
    const pending = scheduler.tick();
    await started.promise;
    const nextFireAt = Date.UTC(2026, 0, 1, 0, 5);
    try {
      expect((await scheduler.get(schedule.id))?.nextFireAt).toBeUndefined();
      await scheduler.update(schedule.id, { cronExpr: '5 0 * * *' });
      expect(await scheduler.get(schedule.id)).toMatchObject({ status: 'active', nextFireAt });
      clock.advance(1000);
    } finally {
      finish.resolve({ sessionId: 'bound-task' });
      await pending;
      await scheduler.stop();
    }
    expect(await storage.get(schedule.id)).toMatchObject({ status: 'active', nextFireAt, lastFinishedAt: clock.now() });
    const restarted = makeHarness({ clock, storage, generateId });
    await restarted.scheduler.start();
    try {
      expect((await restarted.scheduler.get(schedule.id))?.nextFireAt).toBe(nextFireAt);
      clock.setTo(nextFireAt - 1);
      await restarted.scheduler.tick();
      expect(restarted.fireCalls).toHaveLength(0);
      clock.setTo(nextFireAt);
      await restarted.scheduler.tick();
      clock.advance(86_400_000);
      await restarted.scheduler.tick();
      expect(restarted.fireCalls).toHaveLength(1);
      expect(restarted.fireCalls[0].ctx.firedAt).toBe(nextFireAt);
      expect(await storage.get(schedule.id)).toMatchObject({ status: 'expired', nextFireAt: undefined, lastFiredAt: nextFireAt });
      expect((await storage.listRuns(schedule.id)).map(run => run.firedAt)).toEqual([nextFireAt, schedule.nextFireAt]);
    } finally {
      await restarted.scheduler.stop();
    }
  });

  it.each(['rescheduled', 'unchanged', 'deadline'] as const)('recovers an interrupted one-shot after editing (%s)', async (edit) => {
    const { scheduler, clock, storage } = h;
    const sch = await scheduler.create({ ...baseInput, recurring: false, targetSessionId: 'bound-task' });
    clock.setTo(sch.nextFireAt!);
    await storage.claimDueFire(sch.id, sch.nextFireAt!);
    const run = await storage.insertRun({
      id: 'earlier', scheduleId: sch.id, sessionId: 'bound-task', firedAt: clock.now(), status: 'interrupted',
    });
    storage.claimInterruptedRun = async () => storage.updateRun(run.id, { status: 'running' });
    const nextFireAt = Date.UTC(2026, 0, 1, 0, 5);
    const rescheduled = edit === 'rescheduled';
    if (rescheduled) await scheduler.update(sch.id, { cronExpr: '5 0 * * *' });
    const edited = await scheduler.update(sch.id, edit === 'deadline'
      ? { expireAt: nextFireAt + 60_000 }
      : { prompt: 'edited', cronExpr: rescheduled ? '5 0 * * *' : sch.cronExpr, timezone: sch.timezone });
    expect(edited.nextFireAt).toBe(rescheduled ? nextFireAt : undefined);
    const restarted = makeHarness({ storage, clock });
    await restarted.scheduler.start();
    try {
      const resumed = await restarted.scheduler.resumeInterruptedRun('bound-task');
      await resumed!.completion;
      expect(storage.runs.get(run.id)?.status).toBe('success');
      expect(await storage.get(sch.id)).toMatchObject({
        status: rescheduled ? 'active' : 'expired', nextFireAt: edited.nextFireAt,
      });
      clock.setTo(nextFireAt);
      await restarted.scheduler.tick();
      expect(restarted.fireCalls.map(call => call.ctx.firedAt)).toEqual(rescheduled ? [run.firedAt, nextFireAt] : [run.firedAt]);
      expect((await storage.get(sch.id))?.status).toBe('expired');
    } finally {
      await restarted.scheduler.stop();
    }
  });

  it.each([
    { cronExpr: '5 0 * * *', expireAt: undefined, expected: 'active' },
    { cronExpr: baseInput.cronExpr, expireAt: undefined, expected: 'expired' },
    { cronExpr: '5 0 * * *', expireAt: Date.UTC(2026, 0, 1, 0, 5), expected: 'expired' },
  ])('rechecks a one-shot edit racing completion against the claimed time and deadline (%j)', async ({ cronExpr, expireAt, expected }) => {
    const sch = await h.scheduler.create({ ...baseInput, recurring: false });
    const update = h.storage.update.bind(h.storage);
    let raced = false;
    vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, snapshot) => {
      if (!raced && patch.lastFinishedAt !== undefined) {
        raced = true;
        await h.scheduler.update(id, { prompt: 'edited', cronExpr, timezone: sch.timezone, expireAt });
      }
      return update(id, patch, snapshot);
    });
    h.clock.setTo(sch.nextFireAt!);
    await h.scheduler.tick();
    expect(raced).toBe(true);
    expect(await h.scheduler.get(sch.id)).toMatchObject({
      status: expected, nextFireAt: expected === 'active' ? Date.UTC(2026, 0, 1, 0, 5) : undefined,
    });
  });

  it('consumes a one-shot even when its deadline changes during completion', async () => {
    const sch = await h.scheduler.create({ ...baseInput, recurring: false, expireAt: h.clock.now() + 120_000 });
    const update = h.storage.update.bind(h.storage);
    let raced = false;
    vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
      if (!raced && patch.lastFinishedAt !== undefined) {
        raced = true;
        await h.scheduler.update(id, { expireAt: null });
      }
      return update(id, patch, expected);
    });
    h.clock.setTo(sch.nextFireAt!);
    await h.scheduler.tick();
    expect(raced).toBe(true);
    expect(await h.scheduler.get(sch.id)).toMatchObject({
      status: 'expired', nextFireAt: undefined, lastFiredAt: sch.nextFireAt, expireAt: undefined,
    });
    h.clock.advance(180_000);
    await h.scheduler.tick();
    expect(h.fireCalls).toHaveLength(1);
  });

  it('recurring fire updates lastFiredAt and recomputes nextFireAt', async () => {
    const sch = await h.scheduler.create({ ...baseInput });
    const starts: SchedulerEvent[] = [];
    h.scheduler.on('fired', (event) => starts.push(event));
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();
    expect(h.runner.fire).toHaveBeenCalledTimes(1);
    expect(starts).toHaveLength(1);
    expect(starts[0]).not.toHaveProperty('lastFiredAt');
    const after = await h.storage.get(sch.id);
    expect(after?.status).toBe('active');
    expect(after?.lastFiredAt).toBe(Date.UTC(2026, 0, 1, 0, 1, 5));
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 2, 0));
    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('success');
    expect(runs[0].sessionId).toBe(`sess-${sch.id}`);
  });

  it('one-shot schedule moves to expired after fire', async () => {
    const sch = await h.scheduler.create({ ...baseInput, recurring: false });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();
    const after = await h.storage.get(sch.id);
    expect(after?.status).toBe('expired');
    expect(after?.nextFireAt).toBeUndefined();
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 5, 0));
    await h.scheduler.tick();
    expect(h.runner.fire).toHaveBeenCalledTimes(1);
  });

  it('paused schedule is not fired', async () => {
    const sch = await h.scheduler.create({ ...baseInput });
    await h.scheduler.pause(sch.id);
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();
    expect(h.runner.fire).not.toHaveBeenCalled();
    const after = await h.storage.get(sch.id);
    expect(after?.status).toBe('paused');
  });

  it('resume recomputes nextFireAt and re-arms', async () => {
    const sch = await h.scheduler.create({ ...baseInput });
    await h.scheduler.pause(sch.id);
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 5, 30));
    await h.scheduler.resume(sch.id);
    const after = await h.storage.get(sch.id);
    expect(after?.status).toBe('active');
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 6, 0));
    await h.scheduler.tick();
    expect(h.runner.fire).not.toHaveBeenCalled();
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 6, 5));
    await h.scheduler.tick();
    expect(h.runner.fire).toHaveBeenCalledTimes(1);
  });

  it('resume keeps a manual schedule off the timer', async () => {
    const sch = await h.scheduler.create({ ...baseInput, manual: true });
    await h.scheduler.pause(sch.id);
    await h.scheduler.resume(sch.id);
    expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();
    h.clock.setTo(Date.UTC(2026, 0, 2));
    await h.scheduler.tick();
    expect(h.runner.fire).not.toHaveBeenCalled();
  });

  it('generates the webhook route itself and keeps it across edits', async () => {
    const sch = await h.scheduler.create({ ...baseInput, webhookTrigger: { endpointId: 'caller-chosen', events: ['issues'] } });
    const endpointId = sch.webhookTrigger!.endpointId;
    expect(endpointId).not.toBe('caller-chosen');
    const edited = await h.scheduler.update(sch.id, { webhookTrigger: { events: ['pull_request.closed'] } });
    expect(edited.webhookTrigger).toEqual({ endpointId, events: ['pull_request.closed'] });
    const cleared = await h.scheduler.update(sch.id, { webhookTrigger: null });
    expect(cleared.webhookTrigger).toBeUndefined();
    const reopened = await h.scheduler.update(sch.id, { webhookTrigger: {} });
    expect(reopened.webhookTrigger?.endpointId).not.toBe(endpointId);
  });

  it('rejects a webhook on a timed one-shot, which the first event would use up', async () => {
    await expect(h.scheduler.create({ ...baseInput, recurring: false, webhookTrigger: {} })).rejects.toThrow('recurring');
    const manual = await h.scheduler.create({ ...baseInput, recurring: false, manual: true, webhookTrigger: {} });
    expect(manual.webhookTrigger).toBeDefined();
    const sch = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    await expect(h.scheduler.update(sch.id, { recurring: false })).rejects.toThrow('recurring');
  });

  it('preserves GitHub App subscriptions and invalidates queued scope when repositories change', async () => {
    const sch = await h.scheduler.create({ ...baseInput, manual: true,
      webhookTrigger: { source: { preset: 'github-app', repositories: ['Example/Project', 'example/project'] }, events: ['issue_comment.created'] } });
    expect(sch.webhookTrigger?.source).toEqual({ preset: 'github-app', repositories: ['example/project'] });
    const retained = await h.scheduler.update(sch.id, { webhookTrigger: { events: ['issue_comment.created'] } });
    expect(retained.webhookTrigger?.endpointId).toBe(sch.webhookTrigger?.endpointId);
    const changed = await h.scheduler.update(sch.id, { webhookTrigger: {
      source: { preset: 'github-app', repositories: ['other/project'] }, events: ['issue_comment.created'] } });
    expect(changed.webhookTrigger?.endpointId).not.toBe(sch.webhookTrigger?.endpointId);
    await expect(h.scheduler.update(sch.id, { webhookTrigger: { events: ['invoice.paid'] } })).rejects.toThrow('unsupported GitHub App');
    await expect(h.scheduler.update(sch.id, { webhookTrigger: { source: { preset: 'github-app', repositories: ['https://github.com/owner/repo'] } } })).rejects.toThrow('repository');
  });

  it('keeps GitHub App queue identity for equivalent repository and event sets', async () => {
    const source = { preset: 'github-app' as const, repositories: ['example/project', 'other/project'] };
    const events = ['issues.opened', 'release.published'];
    const sch = await h.scheduler.create({ ...baseInput, manual: true, webhookTrigger: { source, events } });
    for (const trigger of [
      { source, events: [...events].reverse() },
      { source: { ...source, repositories: [...source.repositories].reverse() }, events },
      { source: { ...source, repositories: ['Other/Project', 'Example/Project', 'example/project'] }, events: [...events, events[0]!] },
    ]) {
      const updated = await h.scheduler.update(sch.id, { webhookTrigger: trigger });
      expect(updated.webhookTrigger?.endpointId).toBe(sch.webhookTrigger?.endpointId);
    }
    const changed = await h.scheduler.update(sch.id, { webhookTrigger: { source, events: ['issues.opened'] } });
    expect(changed.webhookTrigger?.endpointId).not.toBe(sch.webhookTrigger?.endpointId);
  });

  it('stores plugin event sources, rotates queue identity only on real scope changes', async () => {
    const source = { preset: 'plugin' as const, sources: [
      { plugin: 'public/feishu', events: ['message.received', 'message.received'] },
      { plugin: 'public/mail', filters: [{ field: 'label', operator: 'equals' as const, value: 'inbox' }] },
    ] };
    const sch = await h.scheduler.create({ ...baseInput, manual: true, webhookTrigger: { source } });
    expect(sch.webhookTrigger?.source).toEqual({ preset: 'plugin', sources: [
      { plugin: 'public/feishu', events: ['message.received'] },
      { plugin: 'public/mail', filters: [{ field: 'label', operator: 'equals', value: 'inbox' }] },
    ] });
    const reordered = await h.scheduler.update(sch.id, { webhookTrigger: { source: { preset: 'plugin', sources: [...source.sources].reverse() } } });
    expect(reordered.webhookTrigger?.endpointId).toBe(sch.webhookTrigger?.endpointId);
    const changed = await h.scheduler.update(sch.id, { webhookTrigger: { source: { preset: 'plugin', sources: [{ plugin: 'public/feishu' }] } } });
    expect(changed.webhookTrigger?.endpointId).not.toBe(sch.webhookTrigger?.endpointId);
    await expect(h.scheduler.update(sch.id, { webhookTrigger: { events: ['message.received'] } })).rejects.toThrow('per plugin source');
    await expect(h.scheduler.update(sch.id, { webhookTrigger: { source: { preset: 'plugin', sources: [] } } })).rejects.toThrow('plugin sources');
    await expect(h.scheduler.update(sch.id, { webhookTrigger: { source: { preset: 'plugin', sources: [
      { plugin: 'public/feishu', filters: [{ field: 'chatId', operator: 'regex' as never, value: '.*' }] }] } } })).rejects.toThrow('operator');
  });

  it('validates, preserves on omit, and clears webhookTrigger.maxRuns', async () => {
    const source = { preset: 'plugin' as const, sources: [{ plugin: 'xd/xd-feishu', events: ['message.received'] }] };
    const sch = await h.scheduler.create({ ...baseInput, manual: true, webhookTrigger: { source, maxRuns: 5 } });
    expect(sch.webhookTrigger?.maxRuns).toBe(5);
    const preserved = await h.scheduler.update(sch.id, { webhookTrigger: { source } });
    expect(preserved.webhookTrigger?.maxRuns).toBe(5);
    expect(preserved.webhookTrigger?.endpointId).toBe(sch.webhookTrigger?.endpointId);
    const updated = await h.scheduler.update(sch.id, { webhookTrigger: { maxRuns: 10 } });
    expect(updated.webhookTrigger?.maxRuns).toBe(10);
    const cleared = await h.scheduler.update(sch.id, { webhookTrigger: { maxRuns: null } });
    expect(cleared.webhookTrigger?.maxRuns).toBeUndefined();
    for (const invalid of [0, -1, 1.5, 1001]) {
      await expect(h.scheduler.update(sch.id, { webhookTrigger: { maxRuns: invalid } })).rejects.toThrow('maxRuns');
    }
  });

  it('keeps event filters when a partial webhook edit omits events', async () => {
    const source = { preset: 'github-app' as const, repositories: ['example/project'] };
    const app = await h.scheduler.create({ ...baseInput, manual: true,
      webhookTrigger: { source, events: ['issue_comment.created'], maxRuns: 3 } });
    const endpointId = app.webhookTrigger!.endpointId;
    const capped = await h.scheduler.update(app.id, { webhookTrigger: { maxRuns: 5 } });
    expect(capped.webhookTrigger).toEqual({ endpointId, source, events: ['issue_comment.created'], maxRuns: 5 });
    const uncapped = await h.scheduler.update(app.id, { webhookTrigger: { maxRuns: null } });
    expect(uncapped.webhookTrigger).toEqual({ endpointId, source, events: ['issue_comment.created'] });
    const moved = await h.scheduler.update(app.id, { webhookTrigger: { source: { preset: 'github-app', repositories: ['example/other'] } } });
    expect(moved.webhookTrigger).toEqual({
      endpointId: expect.any(String),
      source: { preset: 'github-app', repositories: ['example/other'] },
      events: ['issue_comment.created'],
    });
    expect(moved.webhookTrigger?.endpointId).not.toBe(endpointId);

    const manual = await h.scheduler.create({ ...baseInput, manual: true,
      webhookTrigger: { events: ['issues.opened'], source: { preset: 'github' } } });
    const manualEndpointId = manual.webhookTrigger!.endpointId;
    const unsigned = await h.scheduler.update(manual.id, { webhookTrigger: { source: { preset: 'github', signed: false } } });
    expect(unsigned.webhookTrigger).toEqual({ endpointId: manualEndpointId, events: ['issues.opened'], source: { preset: 'github', signed: false } });
    const cleared = await h.scheduler.update(manual.id, { webhookTrigger: { events: [] } });
    expect(cleared.webhookTrigger).toEqual({ endpointId: manualEndpointId, source: { preset: 'github', signed: false } });
  });

  it('drops event filters when a webhook edit switches sender type without events', async () => {
    const github = await h.scheduler.create({ ...baseInput, manual: true,
      webhookTrigger: { source: { preset: 'github' }, events: ['issues.opened'] } });
    const pluginSource = { preset: 'plugin' as const, sources: [{ plugin: 'public/feishu', events: ['message.received'] }] };
    const plugin = await h.scheduler.update(github.id, { webhookTrigger: { source: pluginSource } });
    expect(plugin.webhookTrigger).toEqual({ endpointId: expect.any(String), source: pluginSource });

    const stripe = await h.scheduler.create({ ...baseInput, manual: true,
      webhookTrigger: { source: { preset: 'stripe' }, events: ['invoice.paid'] } });
    const swapped = await h.scheduler.update(stripe.id, { webhookTrigger: { source: { preset: 'github-app', repositories: ['example/project'] } } });
    expect(swapped.webhookTrigger).toEqual({
      endpointId: expect.any(String),
      source: { preset: 'github-app', repositories: ['example/project'] },
    });

    const plain = await h.scheduler.create({ ...baseInput, manual: true,
      webhookTrigger: { source: { preset: 'github' }, events: ['issues.opened'] } });
    const plainEndpointId = plain.webhookTrigger!.endpointId;
    const switched = await h.scheduler.update(plain.id, { webhookTrigger: { source: { preset: 'stripe' } } });
    expect(switched.webhookTrigger).toEqual({ endpointId: plainEndpointId, source: { preset: 'stripe' } });
  });

  it('rejects malformed webhook event filters', async () => {
    await expect(h.scheduler.create({ ...baseInput, webhookTrigger: { events: ['a b'] } })).rejects.toThrow('filter');
  });

  it('keeps the webhook sender when an edit omits it, and rejects unknown senders', async () => {
    const source = { preset: 'stripe' as const, signed: false };
    const sch = await h.scheduler.create({ ...baseInput, webhookTrigger: { events: ['invoice.paid'], source } });
    const edited = await h.scheduler.update(sch.id, { webhookTrigger: { events: ['pullrequest:created'] } });
    expect(edited.webhookTrigger).toMatchObject({ events: ['pullrequest:created'], source });
    await expect(
      h.scheduler.update(sch.id, { webhookTrigger: { source: { preset: 'unknown' } as never } }),
    ).rejects.toThrow('invalid webhook source');
    await expect(
      h.scheduler.update(sch.id, { webhookTrigger: { source: { preset: 'custom', format: { version: 1 } } as never } }),
    ).rejects.toThrow('invalid webhook format');
  });

  it('passes webhook events to the runner, marks the run, and leaves retries to the caller', async () => {
    const sch = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const webhook = { events: [{ deliveryId: 'd1', event: 'issues', receivedAt: 1 }], omitted: 0 };
    const onRunCreated = vi.fn(async () => {
      expect((await h.storage.listRuns(sch.id))[0]).toMatchObject({ status: 'running', triggerSource: 'webhook' });
      expect(h.runner.fire).not.toHaveBeenCalled();
    });
    await h.scheduler.dispatchEvent(sch.id, { kind: 'webhook', webhook, onRunCreated });
    expect(onRunCreated).toHaveBeenCalledOnce();
    expect(h.runner.fire.mock.calls[0]![1].webhook).toEqual(webhook);
    expect((await h.storage.listRuns(sch.id))[0]?.triggerSource).toBe('webhook');

    const before = (await h.storage.get(sch.id))?.nextFireAt;
    h.runner.fire.mockResolvedValueOnce({ sessionId: '', deferred: true, deferRetryMs: 1 });
    const result = await h.scheduler.dispatchEvent(sch.id, { kind: 'webhook', webhook });
    expect(result.deferred).toBe(true);
    expect((await h.storage.get(sch.id))?.nextFireAt).toBe(before);
    expect(await h.storage.listRuns(sch.id)).toHaveLength(1);
  });

  it.each(['insert', 'handoff'] as const)('does not dispatch a webhook after %s fails', async (phase) => {
    const sch = await h.scheduler.create({ ...baseInput, manual: true, webhookTrigger: {} });
    const webhook = { events: [{ deliveryId: 'd1', event: 'issues', receivedAt: 1 }], omitted: 0 };
    const onRunCreated = vi.fn(async () => { throw new Error('handoff failed'); });
    if (phase === 'insert') vi.spyOn(h.storage, 'insertRun').mockRejectedValueOnce(new Error('insert failed'));
    await expect(h.scheduler.dispatchEvent(sch.id, { kind: 'webhook', webhook, onRunCreated })).rejects.toThrow(`${phase} failed`);
    expect(onRunCreated).toHaveBeenCalledTimes(phase === 'insert' ? 0 : 1);
    expect(h.runner.fire).not.toHaveBeenCalled();
    expect(await h.storage.listRuns(sch.id)).toHaveLength(0);
    await h.scheduler.runNow(sch.id, { webhook });
    expect(h.runner.fire).toHaveBeenCalledOnce();
  });

  it('gates webhook runs with the shared slots while manual runs bypass admission', async () => {
    const gated = makeHarness({ maxConcurrentRuns: 1 });
    const a = await gated.scheduler.create({ ...baseInput, manual: true, webhookTrigger: {} });
    const b = await gated.scheduler.create({ ...baseInput, manual: true, webhookTrigger: {} });
    const webhook = { events: [{ deliveryId: 'd1', event: 'issues', receivedAt: 1 }], omitted: 0 };
    let finish!: () => void;
    gated.runner.fire.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ sessionId: '' }); }));
    const running = gated.scheduler.dispatchEvent(a.id, { kind: 'webhook', webhook });
    const blocked = await gated.scheduler.dispatchEvent(b.id, { kind: 'webhook', webhook });
    expect(blocked.deferred).toBe(true);
    expect(await gated.storage.listRuns(b.id)).toHaveLength(0);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await gated.scheduler.runNow(b.id);
    expect(gated.runner.fire).toHaveBeenCalledTimes(2);
    finish();
    await running;
    await gated.scheduler.dispatchEvent(b.id, { kind: 'webhook', webhook });
    expect(gated.runner.fire).toHaveBeenCalledTimes(3);
    await gated.scheduler.stop();
  });

  it('rechecks an approved resume inside the serialized schedule mutation', async () => {
    const sch = await h.scheduler.create({ ...baseInput });
    await h.scheduler.pause(sch.id);
    const approved = await h.storage.get(sch.id);
    if (!approved) throw new Error('missing schedule');
    let releaseUpdate!: () => void;
    const updateReleased = new Promise<void>((resolve) => { releaseUpdate = resolve; });
    let enterUpdate!: () => void;
    const updateEntered = new Promise<void>((resolve) => { enterUpdate = resolve; });
    const originalUpdate = h.storage.update.bind(h.storage);
    vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
      if (patch.prompt === 'replacement') {
        enterUpdate();
        await updateReleased;
      }
      return originalUpdate(id, patch, expected);
    });

    const updatePromise = h.scheduler.update(sch.id, { prompt: 'replacement' });
    await updateEntered;
    const resumePromise = h.scheduler.resume(sch.id, approved);
    releaseUpdate();
    await updatePromise;
    await expect(resumePromise).rejects.toThrow('Schedule changed; refresh before executing the approved action');
    expect((await h.storage.get(sch.id))?.status).toBe('paused');
  });

  it('accepts an approval snapshot after the device-link JSON round trip', async () => {
    const sch = await h.scheduler.create({ ...baseInput });
    await h.scheduler.pause(sch.id);
    const approved = await h.storage.get(sch.id);
    if (!approved) throw new Error('missing schedule');
    const roundTripped = JSON.parse(JSON.stringify(approved)) as Schedule;
    const resumed = await h.scheduler.resume(sch.id, roundTripped);
    expect(resumed.status).toBe('active');
  });

  it('runner exception marks run failed but schedule stays active', async () => {
    const local = makeHarness({
      runnerImpl: async () => {
        throw new Error('boom');
      },
    });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await local.scheduler.tick();
    const runs = await local.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('failed');
    expect(runs[0].errorMsg).toBe('boom');
    const after = await local.storage.get(sch.id);
    expect(after?.status).toBe('active');
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 2, 0));
  });

  it('records which remote source failed the run but keeps its name out of the log', async () => {
    const warn = vi.fn();
    const reason = '[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] this provider is not allowed for remote use on this computer';
    const local = makeHarness({
      logger: { warn },
      runnerImpl: async () => {
        throw new ScheduleRemoteSourceError(reason, 'Shared by\nAlex');
      },
    });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await local.scheduler.tick();
    const [run] = await local.scheduler.listRuns(sch.id);
    expect(run.errorMsg).toBe(`${reason}\nSource: Shared by Alex`);
    expect(warn).toHaveBeenCalledWith('schedule fire failed', expect.objectContaining({ error: reason }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Alex');
  });

  it('only drops a trailing source line that follows a remote agent code', () => {
    const reason = '[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] refused';
    expect(omitScheduleRemoteSource(`${reason}\nSource: Office`)).toBe(reason);
    expect(omitScheduleRemoteSource('disk full\nSource: Office')).toBe('disk full\nSource: Office');
    expect(omitScheduleRemoteSource(`${reason}\nSource: Office\nmore`)).toBe(`${reason}\nSource: Office\nmore`);
    expect(omitScheduleRemoteSource('[REMOTE_AGENT_A]'.repeat(50_000))).toHaveLength(16 * 50_000);
  });

  it("script 任务失败消息含 'abort' 字样不误判成 aborted:记 failed 且照常重排(codex review 966)", async () => {
    const local = makeHarness({
      runnerImpl: async () => {
        throw new Error('script exited with code 1: fatal: operation aborted by remote server');
      },
    });
    const sch = await local.scheduler.create({
      ...baseInput,
      executionMode: 'script',
      scriptConfig: { command: 'python auto.py', capabilities: [] },
      workspaceKind: 'project',
      workingDir: '/repo',
      prompt: '',
    });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await local.scheduler.tick();
    const runs = await local.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('failed');
    expect(runs[0].errorMsg).toContain('operation aborted by remote server');
    const after = await local.storage.get(sch.id);
    expect(after?.status).toBe('active');
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 2, 0));
  });

  it("agent 任务错误文本 /abort/i 兜底保持原语义(runner 没接 signal 的存量路径)", async () => {
    const local = makeHarness({
      runnerImpl: async () => {
        throw new Error('session aborted');
      },
    });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await local.scheduler.tick();
    const runs = await local.scheduler.listRuns(sch.id);
    expect(runs[0].status).toBe('aborted');
    const after = await local.storage.get(sch.id);
    expect(after?.nextFireAt).toBeUndefined();
  });

  it('deferred fire 撤销预插 run、不通知、nextFireAt 前移 deferRetryMs、不写 lastFiredAt', async () => {
    const RETRY = 90_000;
    const local = makeHarness({
      runnerImpl: async (s) => ({ sessionId: `sess-${s.id}`, deferred: true, deferRetryMs: RETRY }),
    });
    const events: string[] = [];
    let firedRunId: string | undefined;
    let deferredRunId: string | undefined;
    local.scheduler.on('fired', (e) => { firedRunId = e.runId; });
    local.scheduler.on('completed', () => events.push('completed'));
    local.scheduler.on('failed', () => events.push('failed'));
    local.scheduler.on('changed', () => events.push('changed'));
    local.scheduler.on('deferred', (e) => { events.push('deferred'); deferredRunId = e.runId; });
    const sch = await local.scheduler.create({ ...baseInput });
    const fireTime = Date.UTC(2026, 0, 1, 0, 1, 5);
    local.clock.setTo(fireTime);
    await local.scheduler.tick();

    expect(local.runner.fire).toHaveBeenCalledTimes(1);
    expect(await local.scheduler.listRuns(sch.id)).toHaveLength(0);
    expect(events).not.toContain('completed');
    expect(events).not.toContain('failed');
    expect(events).toContain('deferred');
    expect(events).toContain('changed');
    expect(deferredRunId).toBe(firedRunId);
    const after = await local.storage.get(sch.id);
    expect(after?.status).toBe('active');
    expect(after?.nextFireAt).toBe(fireTime + RETRY);
    expect(after?.lastFiredAt).toBeUndefined();
  });

  it('deferred runNow 同样撤销 run、不通知、nextFireAt 前移、还原 lastFiredAt', async () => {
    const RETRY = 90_000;
    const local = makeHarness({
      runnerImpl: async (s) => ({ sessionId: `sess-${s.id}`, deferred: true, deferRetryMs: RETRY }),
    });
    const events: string[] = [];
    let firedRunId: string | undefined;
    let deferredRunId: string | undefined;
    const deferrals: SchedulerEvent[] = [];
    local.scheduler.on('deferred', (event) => deferrals.push(event));
    local.scheduler.on('fired', (e) => { firedRunId = e.runId; });
    local.scheduler.on('completed', () => events.push('completed'));
    local.scheduler.on('failed', () => events.push('failed'));
    local.scheduler.on('deferred', (e) => { events.push('deferred'); deferredRunId = e.runId; });
    const sch = await local.scheduler.create({ ...baseInput });
    const runAt = Date.UTC(2026, 0, 1, 0, 0, 45);
    local.clock.setTo(runAt);
    await local.scheduler.runNow(sch.id);

    expect(await local.scheduler.listRuns(sch.id)).toHaveLength(0);
    const after = await local.storage.get(sch.id);
    expect(after?.nextFireAt).toBe(runAt + RETRY);
    expect(events).not.toContain('completed');
    expect(events).not.toContain('failed');
    expect(events).toContain('deferred');
    expect(deferredRunId).toBe(firedRunId);
    expect(after?.lastFiredAt).toBeUndefined();
    expect(deferrals).toMatchObject([{ revertedFire: { firedAt: runAt, lastFiredAt: undefined } }]);
  });

  it('escalates retry delay and logs warning on sustained consecutive deferrals, then resets after running', async () => {
    const RETRY = 90_000;
    let shouldDefer = true;
    const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const local = makeHarness({
      logger,
      runnerImpl: async (s) =>
        shouldDefer
          ? { sessionId: `sess-${s.id}`, deferred: true, deferRetryMs: RETRY, deferReason: 'already-queued' }
          : { sessionId: `sess-${s.id}`, resultText: 'ok' },
    });
    const deferredEvents: Array<{ deferReason?: string; consecutiveDeferrals?: number }> = [];
    local.scheduler.on('deferred', (e) => {
      deferredEvents.push({ deferReason: e.deferReason, consecutiveDeferrals: e.consecutiveDeferrals });
    });
    const sch = await local.scheduler.create({ ...baseInput });
    const observedDelays: number[] = [];
    let now = Date.UTC(2026, 0, 1, 0, 1, 5);
    for (let i = 0; i < 11; i += 1) {
      local.clock.setTo(now);
      await local.scheduler.tick();
      const row = await local.storage.get(sch.id);
      const delay = (row?.nextFireAt ?? 0) - now;
      observedDelays.push(delay);
      now = row!.nextFireAt!;
    }
    expect(observedDelays).toEqual([
      90_000, 90_000, 90_000,
      180_000, 180_000, 180_000,
      360_000, 360_000, 360_000, 360_000,
      900_000,
    ]);
    expect(deferredEvents[0]).toEqual({ deferReason: 'already-queued', consecutiveDeferrals: 1 });
    expect(deferredEvents[4]).toEqual({ deferReason: 'already-queued', consecutiveDeferrals: 5 });
    expect(logger.warn).toHaveBeenCalledWith(
      'schedule repeatedly deferred without running',
      expect.objectContaining({
        scheduleId: sch.id,
        consecutiveDeferrals: 5,
        deferReason: 'already-queued',
        nextRetryMs: 180_000,
      }),
    );

    shouldDefer = false;
    local.clock.setTo(now);
    await local.scheduler.tick();
    const afterSuccess = await local.storage.get(sch.id);
    shouldDefer = true;
    const nextDue = afterSuccess!.nextFireAt!;
    local.clock.setTo(nextDue);
    await local.scheduler.tick();
    const afterResetDefer = await local.storage.get(sch.id);
    expect(afterResetDefer!.nextFireAt! - nextDue).toBe(RETRY);
  });

  it('resets deferral streak at stall force-release and ignores late settles of abandoned fireOne and runNow runs', async () => {
    vi.useFakeTimers();
    try {
      const RETRY = 90_000;
      let mode: 'defer' | 'hang' = 'defer';
      const lateResolvers: Array<(result: FireResult) => void> = [];
      const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
      const local = makeHarness({
        logger,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: async (s, ctx) => {
          if (mode === 'defer') {
            return { sessionId: `sess-${s.id}`, deferred: true, deferRetryMs: RETRY, deferReason: 'already-queued' };
          }
          return new Promise<FireResult>((resolve) => {
            ctx.signal.addEventListener('abort', () => {});
            lateResolvers.push(resolve);
          });
        },
      });
      const deferredCounts: number[] = [];
      local.scheduler.on('deferred', (e) => {
        if (e.consecutiveDeferrals !== undefined) deferredCounts.push(e.consecutiveDeferrals);
      });
      const sch = await local.scheduler.create({ ...baseInput });

      const deferOnce = async (at: number): Promise<{ delay: number; nextAt: number; count: number }> => {
        local.clock.setTo(at);
        await local.scheduler.tick();
        const row = await local.storage.get(sch.id);
        return {
          delay: (row?.nextFireAt ?? 0) - at,
          nextAt: row!.nextFireAt!,
          count: deferredCounts[deferredCounts.length - 1]!,
        };
      };

      let now = Date.UTC(2026, 0, 1, 0, 1, 5);
      for (let i = 0; i < 4; i += 1) {
        const res = await deferOnce(now);
        now = res.nextAt;
      }
      expect(deferredCounts.slice(-1)).toEqual([4]);

      mode = 'hang';
      local.clock.setTo(now);
      const stalledAuto = local.scheduler.tick();
      await vi.waitFor(() => expect(local.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      now += 60_001;
      local.clock.setTo(now);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      now += 30_001;
      local.clock.setTo(now);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(local.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));

      mode = 'defer';
      now = (await local.storage.get(sch.id))!.nextFireAt!;
      const autoPost1 = await deferOnce(now);
      expect(autoPost1.count).toBe(1);
      expect(autoPost1.delay).toBe(RETRY);
      now = autoPost1.nextAt;
      const autoPost2 = await deferOnce(now);
      expect(autoPost2.count).toBe(2);
      now = autoPost2.nextAt;

      lateResolvers.shift()!({ sessionId: `sess-${sch.id}`, resultText: 'late-auto' });
      await stalledAuto;

      const autoPost3 = await deferOnce(now);
      expect(autoPost3.count).toBe(3);
      expect(autoPost3.delay).toBe(RETRY);
      now = autoPost3.nextAt;
      const autoPost4 = await deferOnce(now);
      expect(autoPost4.count).toBe(4);
      expect(autoPost4.delay).toBe(RETRY * 2);
      now = autoPost4.nextAt;

      mode = 'hang';
      local.clock.setTo(now - 10_000);
      const stalledManual = local.scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(local.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      local.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      local.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(local.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));

      mode = 'defer';
      now = Math.max(local.clock.now(), (await local.storage.get(sch.id))!.nextFireAt!);
      const manualPost1 = await deferOnce(now);
      expect(manualPost1.count).toBe(1);
      expect(manualPost1.delay).toBe(RETRY);
      now = manualPost1.nextAt;
      const manualPost2 = await deferOnce(now);
      expect(manualPost2.count).toBe(2);
      now = manualPost2.nextAt;

      lateResolvers.shift()!({ sessionId: `sess-${sch.id}`, resultText: 'late-manual' });
      await stalledManual;

      const manualPost3 = await deferOnce(now);
      expect(manualPost3.count).toBe(3);
      expect(manualPost3.delay).toBe(RETRY);
      now = manualPost3.nextAt;
      const manualPost4 = await deferOnce(now);
      expect(manualPost4.count).toBe(4);
      expect(manualPost4.delay).toBe(RETRY * 2);

      await local.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('heartbeat schedule passes targetSessionId through to runner.fire', async () => {
    await h.scheduler.create({
      ...baseInput,
      targetSessionId: 'sess-existing',
    });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();
    expect(h.fireCalls).toHaveLength(1);
    expect(h.fireCalls[0].schedule.targetSessionId).toBe('sess-existing');
  });

  it('pre-bind fire failure persists targetSessionId and emits it on failed (runNow)', async () => {
    h = makeHarness({
      validateTargetSession: async (_id, op) => {
        if (op === 'fire') throw new Error('target session rejected');
      },
    });
    const sch = await h.scheduler.create({
      ...baseInput,
      targetSessionId: 'session-bound',
    });
    const failedEvents: Array<{ type: string; sessionId?: string; error: string }> = [];
    h.scheduler.on('failed', (e) => failedEvents.push(e));

    const { runId } = await h.scheduler.runNow(sch.id);
    const run = (await h.scheduler.listRuns(sch.id)).find((item) => item.id === runId);

    expect(h.fireCalls).toHaveLength(0);
    expect(run?.status).toBe('failed');
    expect(run?.sessionId).toBe('session-bound');
    expect(failedEvents).toEqual([
      {
        type: 'failed',
        scheduleId: sch.id,
        runId,
        error: 'target session rejected',
        sessionId: 'session-bound',
      },
    ]);
  });

  it('pre-bind fire failure persists targetSessionId on the cron path too', async () => {
    h = makeHarness({
      validateTargetSession: async (_id, op) => {
        if (op === 'fire') throw new Error('target session rejected');
      },
    });
    const sch = await h.scheduler.create({
      ...baseInput,
      targetSessionId: 'session-bound',
    });
    const failedEvents: Array<{ sessionId?: string }> = [];
    h.scheduler.on('failed', (e) => failedEvents.push(e));
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();

    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('failed');
    expect(runs[0].sessionId).toBe('session-bound');
    expect(failedEvents[0]?.sessionId).toBe('session-bound');
  });

  it('emits fired/completed/changed events', async () => {
    const events: Array<{ type: string; scheduleId: string }> = [];
    h.scheduler.on('fired', (e) => events.push({ type: e.type, scheduleId: e.scheduleId }));
    h.scheduler.on('completed', (e) => events.push({ type: e.type, scheduleId: e.scheduleId }));
    h.scheduler.on('failed', (e) => events.push({ type: e.type, scheduleId: e.scheduleId }));
    h.scheduler.on('changed', (e) => events.push({ type: e.type, scheduleId: e.scheduleId }));
    const sch = await h.scheduler.create({ ...baseInput });
    expect(events.find((e) => e.type === 'changed' && e.scheduleId === sch.id)).toBeTruthy();
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();
    expect(events.some((e) => e.type === 'fired' && e.scheduleId === sch.id)).toBe(true);
    expect(events.some((e) => e.type === 'completed' && e.scheduleId === sch.id)).toBe(true);
    const completedIndex = events.findIndex((e) => e.type === 'completed' && e.scheduleId === sch.id);
    const changedAfterCompletedIndex = events.findIndex((e, i) =>
      i > completedIndex &&
      e.type === 'changed' &&
      e.scheduleId === sch.id,
    );
    expect(changedAfterCompletedIndex).toBeGreaterThan(completedIndex);
  });

  it('publishes the persisted start while paused and retains it when a manual run is cancelled', async () => {
    const started = Promise.withResolvers<void>();
    const local = makeHarness({
      runnerImpl: (_schedule, ctx) => new Promise((_, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        started.resolve();
      }),
    });
    const sch = await local.scheduler.create(baseInput);
    const paused = await local.scheduler.pause(sch.id);
    const events: SchedulerEvent[] = [];
    local.scheduler.on('fired', (event) => events.push(event));
    local.scheduler.on('changed', (event) => events.push(event));
    const running = local.scheduler.runNow(sch.id);
    await started.promise;
    const during = await local.storage.get(sch.id);
    expect(during).toMatchObject({ status: 'paused', nextFireAt: paused.nextFireAt, lastFiredAt: local.clock.now() });
    expect(events).toMatchObject([{ type: 'fired', scheduleId: sch.id, lastFiredAt: during?.lastFiredAt }]);
    await local.scheduler.pause(sch.id);
    await running;
    expect((await local.scheduler.listRuns(sch.id))[0].status).toBe('aborted');
    expect((await local.storage.get(sch.id))?.lastFiredAt).toBe(during?.lastFiredAt);
  });

  it('runNow updates lastFiredAt but keeps nextFireAt; emits changed', async () => {
    const sch = await h.scheduler.create({ ...baseInput });
    const beforeNext = sch.nextFireAt;
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 0, 45));
    const changed: string[] = [];
    h.scheduler.on('changed', (e) => changed.push(e.scheduleId));
    await h.scheduler.runNow(sch.id);
    const after = await h.storage.get(sch.id);
    expect(after?.nextFireAt).toBe(beforeNext);
    expect(after?.lastFiredAt).toBe(Date.UTC(2026, 0, 1, 0, 0, 45));
    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('success');
    expect(changed).toContain(sch.id);
  });

  it('fireOne marks success even when runner returns empty-string sessionId', async () => {
    const local = makeHarness({ runnerImpl: async () => ({ sessionId: '' }) });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await local.scheduler.tick();
    const runs = await local.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('success');
    expect(runs[0].sessionId).toBe('');
  });

  it('delete removes schedule and emits changed', async () => {
    const sch = await h.scheduler.create({ ...baseInput });
    let sawDelete = false;
    h.scheduler.on('changed', (e) => {
      if (e.scheduleId === sch.id) sawDelete = true;
    });
    await h.scheduler.delete(sch.id);
    expect(await h.storage.get(sch.id)).toBeNull();
    expect(sawDelete).toBe(true);
  });

  it('delete rejects a missing schedule without emitting changed', async () => {
    const changed = vi.fn();
    const missingId = 'does-not-exist';
    h.scheduler.on('changed', changed);

    await expect(h.scheduler.delete(missingId)).rejects.toThrow(/schedule not found/i);
    expect(changed).not.toHaveBeenCalled();
  });

  it('start() loads active schedules and recomputes nextFireAt for stale ones', async () => {
    h.storage.schedules.set('preseeded', {
      id: 'preseeded',
      name: 'old',
      prompt: 'p',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
      nextFireAt: Date.UTC(2020, 0, 1, 0, 0, 0),
    });
    await h.scheduler.start();
    const after = await h.storage.get('preseeded');
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 9, 0, 0));
    await h.scheduler.stop();
  });

  it('leaves a fresh running recurring claim owned by the other engine', async () => {
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    const first = makeHarness({ storage, clock });
    await first.scheduler.start();
    const schedule = await first.scheduler.create(baseInput);
    await storage.update(schedule.id, { nextFireAt: undefined });
    await storage.insertRun({ id: 'other-live-run', scheduleId: schedule.id,
      firedAt: clock.now(), heartbeatAt: clock.now(), status: 'running' });
    const second = makeHarness({ storage, clock });
    await second.scheduler.start();
    expect((await storage.get(schedule.id))?.nextFireAt).toBeUndefined();
    clock.setTo(schedule.nextFireAt!);
    await second.scheduler.tick();
    expect(second.fireCalls).toHaveLength(0);
    await second.scheduler.stop();
    await first.scheduler.stop();
  });

  it('supplies due schedule timing to a shadow tick observer without blocking the run', async () => {
    const canTick = vi.fn(() => true);
    const local = makeHarness({ canTick });
    await local.scheduler.start();
    try {
      const schedule = await local.scheduler.create(baseInput);
      local.clock.setTo(schedule.nextFireAt! + 2_000);
      await local.scheduler.tick();
      expect(canTick).toHaveBeenCalledWith({ scheduleId: schedule.id,
        plannedFireAt: schedule.nextFireAt, lateMs: 2_000 });
      expect(local.fireCalls).toHaveLength(1);
    } finally {
      await local.scheduler.stop();
    }
  });

  it.each(['success', 'skipped', 'failed'] as const)('keeps the sleep note with the original %s outcome', async status => {
    const output = '[QUEUE_WAIT_TIMEOUT] Original output';
    const runnerImpl = vi.fn(async (_schedule: Schedule, ctx: FireContext) => {
      expect((await local.storage.listRuns(_schedule.id))[0]).toMatchObject({ status: 'running', resultText: expect.stringContaining('Catch-up after sleep.') });
      expect(ctx.sleepCatchUpPlannedAt).toBe(local.clock.now() - 180_000);
      if (status === 'failed') throw new Error('pre-run hook timed out after 180000ms');
      return { sessionId: '', resultText: output, skipped: status === 'skipped' };
    });
    const local = makeHarness({ canTick: due => due ? 'sleep-catch-up' : true, runnerImpl });
    await local.scheduler.start();
    try {
      const schedule = await local.scheduler.create(baseInput);
      const plannedAt = schedule.nextFireAt!;
      local.clock.setTo(plannedAt + 180_000);
      await local.scheduler.tick();
      expect(runnerImpl).toHaveBeenCalledOnce();
      const [run] = await local.storage.listRuns(schedule.id);
      const note = `Catch-up after sleep. Originally scheduled for ${new Date(plannedAt).toISOString().slice(0, 19).replace('T', ' ')} UTC.`;
      expect(run.status).toBe(status);
      expect(run.resultText).toBe(status === 'failed' ? note : output + '\n\n' + note);
      expect(run.errorMsg).toBe(status === 'failed' ? 'pre-run hook timed out after 180000ms' : undefined);
    } finally {
      await local.scheduler.stop();
    }
  });

  it('holds missed automatic ticks and coalesces recurring occurrences into one run on wake', async () => {
    let held = true;
    const local = makeHarness({ canTick: () => !held });
    await local.scheduler.start();
    try {
      const schedule = await local.scheduler.create(baseInput);
      const first = schedule.nextFireAt!;
      local.clock.setTo(first + 5 * 60_000);
      await local.scheduler.tick();
      expect(local.fireCalls).toHaveLength(0);
      expect((await local.storage.get(schedule.id))?.nextFireAt).toBe(first);
      held = false;
      await local.scheduler.tick();
      expect(local.fireCalls).toHaveLength(1);
      await local.scheduler.tick();
      expect(local.fireCalls).toHaveLength(1);
      expect((await local.storage.get(schedule.id))?.nextFireAt).toBeGreaterThan(local.clock.now());
    } finally {
      await local.scheduler.stop();
    }
  });

  it('catches up one unexpired one-shot after an automatic hold and still honors an explicit deadline', async () => {
    let held = true;
    const local = makeHarness({ canTick: due => held ? false : due ? 'sleep-catch-up' : true });
    await local.scheduler.start();
    try {
      const once = { ...baseInput, recurring: false, intervalMs: 60_000 };
      const missed = await local.scheduler.create(once);
      const expired = await local.scheduler.create({ ...once, expireAt: local.clock.now() + 120_000 });
      local.clock.advance(180_000);
      await local.scheduler.tick();
      expect(local.fireCalls).toHaveLength(0);
      expect(await local.storage.get(missed.id)).toMatchObject({ status: 'active', nextFireAt: missed.nextFireAt });
      held = false;
      await local.scheduler.tick();
      await local.scheduler.tick();
      expect(local.fireCalls.map(call => call.schedule.id)).toEqual([missed.id]);
      expect(local.fireCalls[0].ctx.sleepCatchUpPlannedAt).toBe(missed.nextFireAt);
      expect(await local.storage.listRuns(missed.id)).toMatchObject([{
        status: 'success',
        resultText: `Catch-up after sleep. Originally scheduled for ${new Date(missed.nextFireAt!).toISOString().slice(0, 19).replace('T', ' ')} UTC.`,
      }]);
      expect(await local.storage.get(missed.id)).toMatchObject({ status: 'expired', nextFireAt: undefined });
      expect(await local.storage.get(expired.id)).toMatchObject({ status: 'expired', nextFireAt: undefined });
      expect(await local.storage.listRuns(expired.id)).toHaveLength(0);
    } finally {
      await local.scheduler.stop();
    }
  });

  it('keeps manual and event-only runs available during an automatic hold', async () => {
    const local = makeHarness({ canTick: () => false });
    await local.scheduler.start();
    try {
      const manual = await local.scheduler.create({ ...baseInput, manual: true });
      const eventOnly = await local.scheduler.create({ ...baseInput, manual: true, webhookTrigger: {} });
      const webhook = { events: [{ deliveryId: 'd1', event: 'issues', receivedAt: 1 }], omitted: 0 };
      await local.scheduler.runNow(manual.id);
      await local.scheduler.runNow(eventOnly.id, { webhook });
      expect(local.fireCalls.map(call => call.schedule.id)).toEqual([manual.id, eventOnly.id]);
      expect(local.fireCalls.map(call => call.ctx.timed)).toEqual([undefined, undefined]);
      expect(local.fireCalls[1]?.ctx.webhook).toEqual(webhook);
      expect((await local.storage.listRuns(eventOnly.id))[0]?.triggerSource).toBe('webhook');
    } finally {
      await local.scheduler.stop();
    }
  });

  it('keeps a gated pre-run schedule eligible without waiting for a storage refresh', async () => {
    let online = false;
    const local = makeHarness({
      canTick: due => !due || online,
      runnerImpl: async () => {
        if (!online) throw new Error('pre-run hook requires outbound network');
        return { sessionId: 'network-ready' };
      },
    });
    await local.scheduler.start();
    try {
      const schedule = await local.scheduler.create({ ...baseInput, preRunHook: { command: 'check-network' } });
      local.clock.setTo(schedule.nextFireAt!);
      await local.scheduler.tick();
      expect(local.fireCalls).toHaveLength(0);
      expect((await local.storage.get(schedule.id))?.nextFireAt).toBe(schedule.nextFireAt);
      local.clock.setTo(schedule.nextFireAt! + 10_000);
      online = true;
      await local.scheduler.tick();
      await local.scheduler.tick();
      expect(local.fireCalls).toHaveLength(1);
      expect((await local.scheduler.listRuns(schedule.id, 1))[0]).toMatchObject({ status: 'success', sessionId: 'network-ready' });
    } finally {
      await local.scheduler.stop();
    }
  });

  it('honors canTick, keeps unsupported plans manageable, and guards the claimed version', async () => {
    let tickAllowed = false;
    const local = makeHarness({ canTick: () => tickAllowed,
      canManageAutomaticSchedule: schedule => schedule.name !== 'desktop-only',
      assertScheduleAvailable: schedule => {
        if (schedule.name === 'desktop-only') throw new Error('unsupported on Host');
      } });
    await local.scheduler.start();
    const ordinary = await local.scheduler.create(baseInput);
    const desktopOnly = await local.storage.insert({ ...ordinary, id: 'desktop-only-existing',
      name: 'desktop-only', manual: true, nextFireAt: undefined });
    await local.scheduler.pause(desktopOnly.id);
    expect((await local.scheduler.resume(desktopOnly.id)).status).toBe('active');
    local.clock.setTo(ordinary.nextFireAt!);
    await local.scheduler.tick();
    expect(local.fireCalls).toHaveLength(0);
    tickAllowed = true;
    const claim = local.storage.claimDueFire.bind(local.storage);
    vi.spyOn(local.storage, 'claimDueFire').mockImplementation(async (id, next, expected) => {
      await local.storage.update(id, { updatedAt: (expected ?? 0) + 1 });
      return claim(id, next, expected);
    });
    await local.scheduler.tick();
    expect(local.fireCalls).toHaveLength(0);
    expect((await local.storage.get(ordinary.id))?.nextFireAt).toBe(ordinary.nextFireAt);
    await local.scheduler.stop();
  });

  it('start() isolates legacy invalid interval cron records instead of blocking valid schedules', async () => {
    const warn = vi.fn();
    const local = makeHarness({ logger: { warn } });
    local.storage.schedules.set('legacy-invalid', {
      id: 'legacy-invalid',
      name: 'legacy invalid cron',
      prompt: 'p',
      kind: 'cron',
      cronExpr: '5abc * * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      intervalMs: 5 * 60_000,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
      nextFireAt: Date.UTC(2020, 0, 1, 0, 0, 0),
    });
    local.storage.schedules.set('valid', {
      id: 'valid',
      name: 'valid cron',
      prompt: 'p',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
      nextFireAt: Date.UTC(2020, 0, 1, 0, 0, 0),
    });

    await expect(local.scheduler.start()).resolves.toBeUndefined();

    expect((await local.storage.get('legacy-invalid'))?.nextFireAt).toBeUndefined();
    expect((await local.storage.get('valid'))?.nextFireAt).toBe(
      Date.UTC(2026, 0, 1, 9, 0, 0),
    );
    expect(warn).toHaveBeenCalledWith(
      'scheduler: skipped invalid active schedule during startup',
      expect.objectContaining({ scheduleId: 'legacy-invalid' }),
    );

    await local.scheduler.stop();
  });

  it('keeps a legacy invalid cron quarantined when clearing its stale fire time fails', async () => {
    const local = makeHarness({ logger: { warn: vi.fn() } });
    const staleFireAt = Date.UTC(2020, 0, 1, 0, 0, 0);
    local.storage.schedules.set('legacy-invalid', {
      id: 'legacy-invalid',
      name: 'legacy invalid cron',
      prompt: 'p',
      kind: 'cron',
      cronExpr: '5abc * * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
      nextFireAt: staleFireAt,
    });
    vi.spyOn(local.storage, 'update').mockRejectedValueOnce(new Error('database is locked'));

    await local.scheduler.start();
    expect((await local.storage.get('legacy-invalid'))?.nextFireAt).toBe(staleFireAt);

    local.clock.advance(30_000);
    await local.scheduler.tick();

    expect(local.runner.fire).not.toHaveBeenCalled();
    expect(await local.scheduler.listRuns('legacy-invalid')).toHaveLength(0);
    await local.scheduler.stop();
  });

  it('quarantines an invalid interval cron first discovered during periodic DB sync', async () => {
    const local = makeHarness({ logger: { warn: vi.fn() } });
    await local.scheduler.start();
    local.storage.schedules.set('late-invalid', {
      id: 'late-invalid',
      name: 'late invalid cron',
      prompt: 'p',
      kind: 'cron',
      cronExpr: '5abc * * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      intervalMs: 5 * 60_000,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
      nextFireAt: Date.UTC(2020, 0, 1, 0, 0, 0),
    });

    local.clock.advance(30_000);
    await local.scheduler.tick();

    expect(local.runner.fire).not.toHaveBeenCalled();
    expect(await local.scheduler.listRuns('late-invalid')).toHaveLength(0);

    await local.storage.update('late-invalid', {
      cronExpr: '* * * * *',
      nextFireAt: local.clock.now(),
    });
    local.clock.advance(30_000);
    await local.scheduler.tick();

    expect(local.runner.fire).toHaveBeenCalledTimes(1);
    await local.scheduler.stop();
  });

  it('does not execute a schedule whose cron becomes malformed after cache sync but before due-fire claim', async () => {
    const local = makeHarness({ logger: { warn: vi.fn() } });
    await local.scheduler.start();
    const sch = await local.scheduler.create({ ...baseInput, intervalMs: 10_000 });

    await local.storage.update(sch.id, { cronExpr: '5abc * * * *' });
    local.clock.advance(10_000);
    await local.scheduler.tick();

    expect(local.runner.fire).not.toHaveBeenCalled();
    expect(await local.scheduler.listRuns(sch.id)).toHaveLength(0);
    expect((await local.storage.get(sch.id))?.nextFireAt).toBeUndefined();
    await local.scheduler.stop();
  });

  it('intervalMs create() schedules first fire at createdAt + intervalMs', async () => {
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 5 * 60_000 });
    expect(sch.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 5, 30));
    expect(sch.intervalMs).toBe(5 * 60_000);
  });

  it('create() rejects invalid cron metadata even when intervalMs controls the first fire', async () => {
    await expect(h.scheduler.create({
      ...baseInput,
      cronExpr: '5abc * * * *',
      intervalMs: 5 * 60_000,
    })).rejects.toThrow();
    expect(h.storage.schedules.size).toBe(0);
  });

  it('rejects enabling a legacy manual interval schedule with malformed cron metadata', async () => {
    const schedule = await h.scheduler.create({
      ...baseInput,
      manual: true,
      intervalMs: 5 * 60_000,
    });
    await h.storage.update(schedule.id, { cronExpr: '5abc * * * *' });

    await expect(h.scheduler.update(schedule.id, { manual: false })).rejects.toThrow();
    expect(await h.storage.get(schedule.id)).toMatchObject({
      manual: true,
      cronExpr: '5abc * * * *',
    });
  });

  it('rejects reactivating an expired interval schedule with malformed cron metadata', async () => {
    const schedule = await h.scheduler.create({
      ...baseInput,
      intervalMs: 5 * 60_000,
    });
    await h.storage.update(schedule.id, {
      status: 'expired',
      cronExpr: '5abc * * * *',
    });

    await expect(h.scheduler.update(schedule.id, { name: 'try to reactivate' })).rejects.toThrow();
    expect(await h.storage.get(schedule.id)).toMatchObject({
      status: 'expired',
      cronExpr: '5abc * * * *',
      name: schedule.name,
    });
  });

  it('resume() keeps an interval schedule paused when legacy cron metadata is invalid', async () => {
    const sch = await h.scheduler.create({
      ...baseInput,
      cronExpr: '*/10 * * * *',
      intervalMs: 10 * 60_000,
    });
    await h.scheduler.pause(sch.id);
    await h.storage.update(sch.id, { cronExpr: '5abc * * * *' });

    await expect(h.scheduler.resume(sch.id)).rejects.toThrow();
    expect((await h.storage.get(sch.id))?.status).toBe('paused');
  });

  it('intervalMs recurring fire schedules nextFireAt at finishedAt + intervalMs', async () => {
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 30 * 60_000 });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 30, 30));
    await h.scheduler.tick();
    const after = await h.storage.get(sch.id);
    expect(after?.lastFinishedAt).toBe(Date.UTC(2026, 0, 1, 0, 30, 30));
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 1, 0, 30));
  });

  it('start() does NOT backfill intervalMs onto interval-shaped cron schedules', async () => {
    h.storage.schedules.set('cron-30m', {
      id: 'cron-30m',
      name: 'pure cron 30m',
      prompt: 'p',
      kind: 'cron',
      cronExpr: '*/30 * * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
      status: 'active',
      createdAt: Date.UTC(2026, 0, 1, 0, 0, 0),
      updatedAt: 0,
      lastFinishedAt: Date.UTC(2026, 0, 1, 0, 0, 17),
      nextFireAt: Date.UTC(2026, 0, 1, 0, 30, 0),
    });
    await h.scheduler.start();
    const after = await h.storage.get('cron-30m');
    expect(after?.intervalMs).toBeUndefined();
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 30, 0));
    await h.scheduler.stop();
  });

  it('start() preserves planned nextFireAt when it is still in the future (no restart-bump)', async () => {
    h.clock.setTo(Date.UTC(2026, 0, 1, 17, 22, 25));
    h.storage.schedules.set('hourly', {
      id: 'hourly',
      name: 'every hour',
      prompt: 'p',
      kind: 'cron',
      cronExpr: '0 * * * *',
      intervalMs: 60 * 60_000,
      timezone: 'UTC',
      recurring: true,
      manual: false,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
      status: 'active',
      createdAt: Date.UTC(2026, 0, 1, 16, 0, 0),
      updatedAt: 0,
      lastFiredAt: Date.UTC(2026, 0, 1, 17, 22, 18),
      lastFinishedAt: Date.UTC(2026, 0, 1, 17, 22, 25),
      nextFireAt: Date.UTC(2026, 0, 1, 18, 22, 25),
    });
    h.clock.setTo(Date.UTC(2026, 0, 1, 18, 11, 0));
    await h.scheduler.start();
    const after = await h.storage.get('hourly');
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 18, 22, 25));
    await h.scheduler.stop();
  });

  it('resume() with intervalMs starts a fresh N countdown from now', async () => {
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 10 * 60_000 });
    await h.scheduler.pause(sch.id);
    h.clock.setTo(Date.UTC(2026, 0, 1, 5, 0, 0));
    await h.scheduler.resume(sch.id);
    const after = await h.storage.get(sch.id);
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 5, 10, 0));
  });

  it('resume() with intervalMs cold-starts from now even when the last run is recent', async () => {
    h.storage.schedules.set('hourly', {
      id: 'hourly',
      name: 'every hour',
      prompt: 'p',
      kind: 'cron',
      cronExpr: '0 * * * *',
      intervalMs: 60 * 60_000,
      timezone: 'UTC',
      recurring: true,
      manual: false,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
      status: 'paused',
      createdAt: Date.UTC(2026, 0, 1, 16, 0, 0),
      updatedAt: 0,
      lastFiredAt: Date.UTC(2026, 0, 1, 17, 22, 18),
      lastFinishedAt: Date.UTC(2026, 0, 1, 17, 22, 25),
      nextFireAt: Date.UTC(2026, 0, 1, 18, 22, 25),
    });
    h.clock.setTo(Date.UTC(2026, 0, 1, 17, 40, 0));
    await h.scheduler.resume('hourly');
    const after = await h.storage.get('hourly');
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 18, 40, 0));
  });

  it('update(intervalMs) cancels pending fire and reschedules from now', async () => {
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 10 * 60_000 });
    expect(sch.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 10, 30));
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 0));
    await h.scheduler.update(sch.id, { intervalMs: 5 * 60_000, cronExpr: '*/5 * * * *' });
    const after = await h.storage.get(sch.id);
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 6, 0));
  });

  it('update(cronExpr) from interval to daily cancels pending fire', async () => {
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 10 * 60_000 });
    expect(sch.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 10, 30));
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 0));
    await h.scheduler.update(sch.id, { cronExpr: '0 9 * * *', intervalMs: undefined });
    const after = await h.storage.get(sch.id);
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 9, 0, 0));
    expect(after?.intervalMs).toBeUndefined();
  });

  it('update(cronExpr only) keeps interval authority and re-arms from now', async () => {
    const sch = await h.scheduler.create({ ...baseInput, cronExpr: '*/10 * * * *', intervalMs: 10 * 60_000 });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 0));
    await h.scheduler.update(sch.id, { cronExpr: '*/30 * * * *' });
    const after = await h.storage.get(sch.id);
    expect(after?.intervalMs).toBe(10 * 60_000);
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 11, 0));
  });

  it('rejects an invalid cronExpr update even when interval scheduling remains authoritative', async () => {
    const sch = await h.scheduler.create({
      ...baseInput,
      cronExpr: '*/10 * * * *',
      intervalMs: 10 * 60_000,
    });

    await expect(h.scheduler.update(sch.id, { cronExpr: '5abc * * * *' })).rejects.toThrow();

    const stored = await h.storage.get(sch.id);
    expect(stored).toMatchObject({
      cronExpr: '*/10 * * * *',
      intervalMs: 10 * 60_000,
    });
  });

  it('rejects interval-only re-arms when legacy cron metadata is malformed', async () => {
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 10 * 60_000 });
    await h.storage.update(sch.id, { cronExpr: '5abc * * * *' });
    const before = await h.storage.get(sch.id);

    await expect(h.scheduler.update(sch.id, { intervalMs: 5 * 60_000 })).rejects.toThrow();
    expect(await h.storage.get(sch.id)).toEqual(before);
  });

  it('update(prompt only) leaves intervalMs and nextFireAt completely untouched', async () => {
    const sch = await h.scheduler.create({ ...baseInput, cronExpr: '*/10 * * * *', intervalMs: 10 * 60_000 });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 0));
    await h.scheduler.update(sch.id, { prompt: 'new prompt' });
    const after = await h.storage.get(sch.id);
    expect(after?.intervalMs).toBe(10 * 60_000);
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 10, 30));
  });

  it('update with explicit intervalMs:undefined key alone clears and falls back to cron slots', async () => {
    const sch = await h.scheduler.create({ ...baseInput, cronExpr: '*/10 * * * *', intervalMs: 10 * 60_000 });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 0));
    await h.scheduler.update(sch.id, { intervalMs: undefined });
    const after = await h.storage.get(sch.id);
    expect(after?.intervalMs).toBeUndefined();
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 10, 0));
  });

  it('update with explicit intervalMs key still wins over cron-derived value', async () => {
    const sch = await h.scheduler.create({ ...baseInput, cronExpr: '*/10 * * * *', intervalMs: 10 * 60_000 });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 0));
    await h.scheduler.update(sch.id, { cronExpr: '*/30 * * * *', intervalMs: 5 * 60_000 });
    const after = await h.storage.get(sch.id);
    expect(after?.intervalMs).toBe(5 * 60_000);
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 6, 0));
  });

  it('update with full form-shaped patch recomputes nextFireAt', async () => {
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 10 * 60_000 });
    expect(sch.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 10, 30));
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 0));
    await h.scheduler.update(sch.id, {
      name: 'test',
      prompt: 'do thing',
      kind: 'cron',
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      intervalMs: 5 * 60_000,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
    });
    const after = await h.storage.get(sch.id);
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 6, 0));
    expect(after?.intervalMs).toBe(5 * 60_000);
  });

  it('update revives an expired one-shot after it becomes recurring and survives restart', async () => {
    const sch = await h.scheduler.create({ ...baseInput, recurring: false });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();
    expect((await h.storage.get(sch.id))?.status).toBe('expired');

    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 2, 10));
    const revived = await h.scheduler.update(sch.id, { recurring: true });
    expect(revived.status).toBe('active');
    expect(revived.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 3, 0));

    const restarted = makeHarness({ storage: h.storage, clock: h.clock });
    await restarted.scheduler.start();
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 3, 0));
    await restarted.scheduler.tick();
    expect(restarted.runner.fire).toHaveBeenCalledTimes(1);
    expect((await h.storage.get(sch.id))?.status).toBe('active');
    await restarted.scheduler.stop();
  });

  it('resolves a newly chosen pre-run plugin and only re-checks it when the plugin changes', async () => {
    const resolve = vi.fn((id: string) => {
      if (id === 'gone') throw new Error('not installed');
      return `${id}@inst`;
    });
    const p = makeHarness({ resolvePreRunPlugin: resolve });
    const sch = await p.scheduler.create({ ...baseInput, preRunPlugin: { pluginId: 'jev', onFailure: 'skip' } });
    expect(sch.preRunPlugin).toEqual({ pluginId: 'jev@inst', onFailure: 'skip' });
    const kept = await p.scheduler.update(sch.id, { preRunPlugin: { pluginId: 'jev@inst', onFailure: 'block' } });
    expect(kept.preRunPlugin).toEqual({ pluginId: 'jev@inst', onFailure: 'block' });
    expect(resolve).toHaveBeenCalledTimes(1);
    await expect(p.scheduler.update(sch.id, { preRunPlugin: { pluginId: 'gone', onFailure: 'block' } })).rejects.toThrow(/not installed/);
    expect((await p.scheduler.update(sch.id, { preRunPlugin: null })).preRunPlugin).toBeUndefined();
    await expect(h.scheduler.create({ ...baseInput, preRunPlugin: { pluginId: 'jev', onFailure: 'skip' } })).rejects.toThrow(/not available/);
  });

  it('updateFromCurrent 把读取、生成 patch 与写入放在同一任务锁内', async () => {
    const sch = await h.scheduler.create({
      ...baseInput,
      preRunHook: { command: 'node old.mjs' },
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });

    const first = h.scheduler.updateFromCurrent(sch.id, async () => {
      firstEntered();
      await firstGate;
      return { preRunHook: { command: 'node new.mjs' } };
    });
    await firstEnteredPromise;

    let secondSnapshot: Schedule | undefined;
    const second = h.scheduler.updateFromCurrent(sch.id, async (current) => {
      secondSnapshot = current;
      return { name: 'renamed', preRunHook: current.preRunHook };
    });
    await Promise.resolve();
    expect(secondSnapshot).toBeUndefined();

    releaseFirst();
    await Promise.all([first, second]);
    expect(secondSnapshot?.preRunHook?.command).toBe('node new.mjs');
    expect((await h.storage.get(sch.id))?.preRunHook?.command).toBe('node new.mjs');
  });

  it('serializes pause behind an expired schedule revival so active cache stays paused', async () => {
    const sch = await h.scheduler.create({ ...baseInput, recurring: false });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();
    expect((await h.storage.get(sch.id))?.status).toBe('expired');

    const storageUpdate = h.storage.update.bind(h.storage);
    let releaseRevival!: () => void;
    const revivalGate = new Promise<void>((resolve) => {
      releaseRevival = resolve;
    });
    let revivalPersisted!: () => void;
    const revivalPersistedPromise = new Promise<void>((resolve) => {
      revivalPersisted = resolve;
    });
    let pauseWriteCalls = 0;
    vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch) => {
      const updated = await storageUpdate(id, patch);
      if (patch.status === 'active') {
        revivalPersisted();
        await revivalGate;
      } else if (patch.status === 'paused') {
        pauseWriteCalls += 1;
      }
      return updated;
    });

    const revivePromise = h.scheduler.update(sch.id, { recurring: true });
    await revivalPersistedPromise;
    const pausePromise = h.scheduler.pause(sch.id);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pauseWriteCalls).toBe(0);

    releaseRevival();
    await Promise.all([revivePromise, pausePromise]);
    expect((await h.storage.get(sch.id))?.status).toBe('paused');
    // @ts-expect-error 访问私有 map 仅用于验证 reviewer 指出的缓存竞态。
    expect(h.scheduler.activeSchedules.has(sch.id)).toBe(false);
  });

  it('update keeps an expired one-shot expired when it remains non-recurring', async () => {
    const sch = await h.scheduler.create({ ...baseInput, recurring: false });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();

    const updated = await h.scheduler.update(sch.id, { name: 'still one-shot' });
    expect(updated.status).toBe('expired');
    expect(updated.nextFireAt).toBeUndefined();
  });

  it('update keeps an expired schedule out of auto scheduling when recurring but manual', async () => {
    const sch = await h.scheduler.create({ ...baseInput, recurring: false });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();

    const updated = await h.scheduler.update(sch.id, { recurring: true, manual: true });
    expect(updated.status).toBe('expired');
    expect(updated.nextFireAt).toBeUndefined();
  });

  it('delete aborts in-flight run, marks status=aborted, leaks no entries', async () => {
    const local = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise<{ sessionId: string }>((_, reject) => {
          ctx.signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tickPromise = local.scheduler.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(local.scheduler.getInflightCount(sch.id)).toBe(1);
    await local.scheduler.delete(sch.id);
    await tickPromise;
    expect(await local.storage.get(sch.id)).toBeNull();
    expect(local.scheduler.getInflightCount(sch.id)).toBe(0);
    const runs = [...local.storage.runs.values()];
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('aborted');
    expect(runs[0].errorMsg).toMatch(/cancelled by user/);
    expect(runs[0].readAt).toBe(runs[0].finishedAt);
  });

  it.each([false, true])('keeps the next timed run after a queue drop (concurrent Run now=%s)', async (runNow) => {
    const local = makeHarness({
      runnerImpl: async (schedule, ctx) => {
        if (!ctx.timed) return { sessionId: 'manual-task' };
        if (runNow) {
          local.clock.advance(1_000);
          await local.scheduler.runNow(schedule.id);
        }
        throw new ScheduleQueueInterruptedError('queued heartbeat prompt was dropped (aborted)');
      },
    });
    const schedule = await local.scheduler.create({ ...baseInput, intervalMs: 60_000 });
    local.clock.setTo(schedule.nextFireAt!);
    await local.scheduler.tick();

    const run = (await local.scheduler.listRuns(schedule.id)).find((entry) => entry.firedAt === schedule.nextFireAt)!;
    expect(run.status).toBe('aborted');
    expect(run.readAt).toBe(run.finishedAt);
    expect(await local.scheduler.get(schedule.id)).toMatchObject({
      status: 'active',
      lastFiredAt: local.clock.now(),
      nextFireAt: local.clock.now() + 60_000,
    });
  });

  it('pause aborts in-flight run, keeps schedule with status=paused', async () => {
    const local = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise<{ sessionId: string }>((_, reject) => {
          ctx.signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tickPromise = local.scheduler.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(local.scheduler.getInflightCount(sch.id)).toBe(1);
    await local.scheduler.pause(sch.id);
    await tickPromise;
    const after = await local.storage.get(sch.id);
    expect(after?.status).toBe('paused');
    expect(after?.lastFinishedAt).toBeUndefined();
    const runs = await local.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('aborted');
    expect(runs[0].readAt).toBe(runs[0].finishedAt);
    expect(local.scheduler.getInflightCount(sch.id)).toBe(0);
  });

  it('getInflightCount tracks 0 → 1 → 0 across a single fire', async () => {
    let resolveRunner!: (v: { sessionId: string }) => void;
    const local = makeHarness({
      runnerImpl: () => new Promise<{ sessionId: string }>((r) => { resolveRunner = r; }),
    });
    const sch = await local.scheduler.create({ ...baseInput });
    expect(local.scheduler.getInflightCount(sch.id)).toBe(0);
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tickPromise = local.scheduler.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(local.scheduler.getInflightCount(sch.id)).toBe(1);
    resolveRunner({ sessionId: 'sess-1' });
    await tickPromise;
    expect(local.scheduler.getInflightCount(sch.id)).toBe(0);
  });

  it('concurrent fires (cron + runNow) all abort cleanly on delete', async () => {
    const local = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise<{ sessionId: string }>((_, reject) => {
          ctx.signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tickPromise = local.scheduler.tick();
    await new Promise((r) => setTimeout(r, 5));
    const runNowPromise = local.scheduler.runNow(sch.id);
    await new Promise((r) => setTimeout(r, 5));
    expect(local.scheduler.getInflightCount(sch.id)).toBe(2);
    await local.scheduler.delete(sch.id);
    await Promise.allSettled([tickPromise, runNowPromise]);
    expect(local.scheduler.getInflightCount(sch.id)).toBe(0);
    const runs = [...local.storage.runs.values()];
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.status === 'aborted')).toBe(true);
  });

  it('releases processes after a completed fire on pause and refuses deletion if release fails', async () => {
    const release = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('not released')).mockResolvedValueOnce(undefined);
    const local = makeHarness({ releaseScheduleProcesses: release });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await local.scheduler.tick();
    expect(local.scheduler.getInflightCount(sch.id)).toBe(0);
    await local.scheduler.pause(sch.id, { exemptRunId: 'exempt' });
    expect(release).toHaveBeenLastCalledWith(sch.id, new Set(['exempt']));
    await expect(local.scheduler.delete(sch.id)).rejects.toThrow('not released');
    expect(await local.storage.get(sch.id)).not.toBeNull();
    await local.scheduler.delete(sch.id);
    expect(await local.storage.get(sch.id)).toBeNull();
  });

  it.each(['pause', 'delete'] as const)('%s keeps failed process release pending across resume and preserves exempt runs', async action => {
    const release = vi.fn().mockRejectedValueOnce(new Error('not released'))
      .mockRejectedValueOnce(new Error('still not released')).mockResolvedValue(undefined);
    let finish!: () => void;
    let aborted = false;
    let fires = 0;
    const local = makeHarness({
      releaseScheduleProcesses: release,
      runnerImpl: (_schedule, ctx) => {
        if (++fires > 1) return Promise.resolve({ sessionId: 'next' });
        return new Promise(resolve => {
          finish = () => resolve({ sessionId: 'caller' });
          ctx.signal.addEventListener('abort', () => { aborted = true; });
        });
      },
    });
    const sch = await local.scheduler.create({ ...baseInput });
    const running = local.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(local.fireCalls).toHaveLength(1));
    const exemptRunId = local.fireCalls[0].ctx.runId;
    try {
      await expect(local.scheduler[action](sch.id, { exemptRunId })).rejects.toThrow('not released');
      expect((await local.storage.get(sch.id))?.status).toBe('paused');
      expect(release).toHaveBeenLastCalledWith(sch.id, new Set([exemptRunId]));
      await expect(local.scheduler.runNow(sch.id)).rejects.toThrow('release is pending');
      await expect(local.scheduler.resume(sch.id)).rejects.toThrow('still not released');
      expect((await local.storage.get(sch.id))?.status).toBe('paused');
      expect(release).toHaveBeenLastCalledWith(sch.id, new Set([exemptRunId]));
      await expect(local.scheduler.runNow(sch.id)).rejects.toThrow('release is pending');
      expect(aborted).toBe(false);
      expect((await local.scheduler.resume(sch.id)).status).toBe('active');
      expect(release).toHaveBeenLastCalledWith(sch.id, new Set([exemptRunId]));
      expect(aborted).toBe(false);
      finish();
      await running;
      await local.scheduler.runNow(sch.id);
      expect(fires).toBe(2);
    } finally {
      finish();
      await running;
    }
  });

  it('uses the new exemption set when deletion retries a failed pause', async () => {
    const release = vi.fn().mockRejectedValueOnce(new Error('not released')).mockResolvedValue(undefined);
    const local = makeHarness({
      releaseScheduleProcesses: release,
      runnerImpl: (_schedule, ctx) => new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    });
    const sch = await local.scheduler.create({ ...baseInput });
    const running = local.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(local.fireCalls).toHaveLength(1));
    const exemptRunId = local.fireCalls[0].ctx.runId;
    await expect(local.scheduler.pause(sch.id, { exemptRunId })).rejects.toThrow('not released');
    await local.scheduler.delete(sch.id);
    await running;
    expect(release).toHaveBeenLastCalledWith(sch.id, new Set());
    expect(local.fireCalls[0].ctx.signal.aborted).toBe(true);
  });

  it.each(['pause', 'delete'] as const)('reclaims an exempt run when expiry arrives during %s release', async action => {
    let finishRelease!: () => void;
    let releaseStarted!: () => void;
    const releasing = new Promise<void>(resolve => { releaseStarted = resolve; });
    const releaseGate = new Promise<void>(resolve => { finishRelease = resolve; });
    const release = vi.fn().mockImplementationOnce(async () => { releaseStarted(); await releaseGate; })
      .mockResolvedValue(undefined);
    const local = makeHarness({
      releaseScheduleProcesses: release,
      runnerImpl: (_schedule, ctx) => new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    });
    const expireAt = local.clock.now() + 10_000;
    const sch = await local.scheduler.create({ ...baseInput, expireAt });
    const running = local.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(local.fireCalls).toHaveLength(1));
    const runId = local.fireCalls[0].ctx.runId;
    let finishExpiry!: () => void;
    let expiryWritten!: () => void;
    const expiryGate = new Promise<void>(resolve => { finishExpiry = resolve; });
    const written = new Promise<void>(resolve => { expiryWritten = resolve; });
    const update = local.storage.update.bind(local.storage);
    vi.spyOn(local.storage, 'update').mockImplementation(async (id, patch, expected) => {
      const result = await update(id, patch, expected);
      if (patch.status === 'expired') { expiryWritten(); await expiryGate; }
      return result;
    });
    local.clock.setTo(expireAt + 1);
    const tick = local.scheduler.tick();
    await written;
    const mutation = local.scheduler[action](sch.id, { exemptRunId: runId });
    await releasing;
    try {
      expect(release).toHaveBeenNthCalledWith(1, sch.id, new Set([runId]));
      finishExpiry();
      await tick;
      expect(local.fireCalls[0].ctx.signal.aborted).toBe(false);
      finishRelease();
      await mutation;
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2));
      expect(release).toHaveBeenNthCalledWith(2, sch.id, new Set());
      await running;
      expect(local.fireCalls[0].ctx.signal.aborted).toBe(true);
    } finally {
      finishExpiry();
      finishRelease();
    }
  });

  it('runs a new expiry cleanup received while the previous retry is releasing', async () => {
    let finishRun!: () => void;
    let finishRelease!: () => void;
    let releaseStarted!: () => void;
    const releasing = new Promise<void>(resolve => { releaseStarted = resolve; });
    const releaseGate = new Promise<void>(resolve => { finishRelease = resolve; });
    const release = vi.fn().mockImplementationOnce(async () => { releaseStarted(); await releaseGate; })
      .mockResolvedValue(undefined);
    const local = makeHarness({
      releaseScheduleProcesses: release,
      runnerImpl: () => new Promise(resolve => { finishRun = () => resolve({ sessionId: 'done' }); }),
    });
    await local.scheduler.start();
    const expireAt = local.clock.now() + 10_000;
    const sch = await local.scheduler.create({ ...baseInput, expireAt });
    const running = local.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(local.fireCalls).toHaveLength(1));
    let finishWrite!: () => void;
    let expiryWritten!: () => void;
    const writeGate = new Promise<void>(resolve => { finishWrite = resolve; });
    const written = new Promise<void>(resolve => { expiryWritten = resolve; });
    const update = local.storage.update.bind(local.storage);
    let gated = false;
    vi.spyOn(local.scheduler as unknown as { waitForRunSettlement: (pending: () => number) => Promise<number> },
      'waitForRunSettlement').mockImplementation(async pending => {
      expect(pending()).toBeGreaterThan(0);
      return pending();
    });
    vi.spyOn(local.storage, 'update').mockImplementation(async (id, patch, expected) => {
      const result = await update(id, patch, expected);
      if (!gated && patch.status === 'expired') {
        gated = true;
        expiryWritten();
        await writeGate;
      }
      return result;
    });
    try {
      local.clock.setTo(expireAt + 1);
      finishRun();
      await written;
      await local.scheduler.tick();
      await releasing;
      finishWrite();
      await running;
      finishRelease();
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2));
      expect(release).toHaveBeenNthCalledWith(2, sch.id, new Set());
    } finally {
      finishWrite();
      finishRelease();
      await local.scheduler.stop();
    }
  });

  it('retries process release after automatic expiry and blocks new runs until confirmed', async () => {
    const release = vi.fn().mockRejectedValueOnce(new Error('not released')).mockResolvedValue(undefined);
    const local = makeHarness({
      releaseScheduleProcesses: release,
      runnerImpl: (_schedule, ctx) => new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    });
    const expireAt = local.clock.now() + 10_000;
    const sch = await local.scheduler.create({ ...baseInput, expireAt });
    const running = local.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(local.fireCalls).toHaveLength(1));
    local.clock.setTo(expireAt + 1);
    await local.scheduler.tick();
    await running;
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    await expect(local.scheduler.runNow(sch.id)).rejects.toThrow('release is pending');
    await local.scheduler.tick();
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2));
    expect((await local.storage.get(sch.id))?.status).toBe('expired');
  });

  it('releases completed run processes when a one-shot schedule expires on settlement', async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const local = makeHarness({ releaseScheduleProcesses: release });
    const sch = await local.scheduler.create({ ...baseInput, recurring: false });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await local.scheduler.tick();
    await vi.waitFor(() => expect(release).toHaveBeenCalledWith(sch.id, new Set()));
    expect((await local.storage.get(sch.id))?.status).toBe('expired');
  });

  it.each(['expiry', 'execution'] as const)('aborts and retries release before committing %s updates', async kind => {
    const release = vi.fn().mockRejectedValueOnce(new Error('not released')).mockResolvedValue(undefined);
    const local = makeHarness({
      releaseScheduleProcesses: release,
      runnerImpl: (_schedule, ctx) => new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    });
    const sch = await local.scheduler.create({ ...baseInput });
    const running = local.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(local.fireCalls).toHaveLength(1));
    const patch = kind === 'expiry' ? { expireAt: local.clock.now() - 1 } : { preRunHook: { command: 'echo updated' } };
    await expect(local.scheduler.update(sch.id, patch)).rejects.toThrow('not released');
    await running;
    expect((await local.storage.get(sch.id))?.status).toBe('active');
    await expect(local.scheduler.runNow(sch.id)).rejects.toThrow('release is pending');
    const updated = await local.scheduler.update(sch.id, patch);
    expect(release).toHaveBeenCalledTimes(3);
    if (kind === 'expiry') expect(updated.status).toBe('expired');
    else expect(updated.preRunHook?.command).toBe('echo updated');
  });

  it('admits one concurrent automatic run after loading and tracks its schedule and slot', async () => {
    const local = makeHarness({ maxConcurrentRuns: 1 });
    const sch = await local.scheduler.create({ ...baseInput, workingDir: '/project', targetSessionId: 'target' });
    const get = local.storage.get.bind(local.storage);
    const load = Promise.withResolvers<void>();
    let loads = 0;
    vi.spyOn(local.storage, 'get').mockImplementation(async id => {
      if (id === sch.id && loads < 2) { loads += 1; await load.promise; }
      return get(id);
    });
    const insert = local.storage.insertRun.bind(local.storage);
    const persisted = Promise.withResolvers<void>();
    const insertGate = Promise.withResolvers<void>();
    vi.spyOn(local.storage, 'insertRun').mockImplementation(async run => {
      persisted.resolve();
      await insertGate.promise;
      return insert(run);
    });
    const options = { webhook: { events: [], omitted: 0 }, deferToCaller: true };
    const first = local.scheduler.runNow(sch.id, options);
    const second = local.scheduler.runNow(sch.id, options);
    expect(loads).toBe(2);
    expect(local.scheduler.hasFreeSlot()).toBe(true);
    load.resolve();
    await persisted.promise;
    const attempts = [...(local.scheduler as unknown as { inflightAttempts: Map<string, unknown> }).inflightAttempts.values()];
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ scheduleAttributed: true, targetSessionId: 'target', workingDir: '/project' });
    expect(local.scheduler.hasFreeSlot()).toBe(false);
    insertGate.resolve();
    const results = await Promise.all([first, second]);
    expect(results.filter(result => result.deferred)).toHaveLength(1);
    expect(local.runner.fire).toHaveBeenCalledTimes(1);
    expect(local.scheduler.hasFreeSlot()).toBe(true);
  });

  it('cancels a run-now blocked before controller registration during execution update', async () => {
    const storage = new InMemoryStorage();
    const insert = storage.insertRun.bind(storage);
    let release!: () => void;
    storage.insertRun = async run => {
      await new Promise<void>(resolve => { release = resolve; });
      return insert(run);
    };
    const local = makeHarness({ storage, releaseScheduleProcesses: async () => {} });
    const sch = await local.scheduler.create({ ...baseInput });
    const running = local.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(release).toBeDefined());
    vi.spyOn(local.scheduler as unknown as { waitForRunSettlement: (pendingCount: () => number) => Promise<number> }, 'waitForRunSettlement').mockResolvedValue(1);
    const update = local.scheduler.update(sch.id, { preRunHook: { command: 'echo new' } });
    await update;
    expect((local.scheduler as unknown as { claimTeardownAbortedRunIds: Set<string> }).claimTeardownAbortedRunIds.size).toBe(1);
    release();
    await running;
    expect(local.runner.fire).not.toHaveBeenCalled();
    expect((await storage.listRuns(sch.id))[0].status).toBe('aborted');
  });

  it('rejects an aborted internal update after the external mutation times out waiting', async () => {
    let resolveRunner!: (value: { sessionId: string }) => void;
    const local = makeHarness({ releaseScheduleProcesses: async () => {}, runnerImpl: () =>
      new Promise(resolve => { resolveRunner = resolve; }) });
    const sch = await local.scheduler.create({ ...baseInput });
    const running = local.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(local.fireCalls).toHaveLength(1));
    let releaseWait!: () => void;
    vi.spyOn(local.scheduler as unknown as { waitForRunSettlement: (pendingCount: () => number) => Promise<number> }, 'waitForRunSettlement').mockImplementation(async () => {
      await new Promise<void>(resolve => { releaseWait = resolve; });
      return 1;
    });
    const external = local.scheduler.update(sch.id, { preRunHook: { command: 'echo new' } });
    await vi.waitFor(() => expect(releaseWait).toBeDefined());
    const internal = local.scheduler.updateFromCurrent(sch.id, async () => ({ name: 'stale' }), undefined,
      { exemptRunId: local.fireCalls[0].ctx.runId });
    const rejected = expect(internal).rejects.toThrow('Invalid update run');
    releaseWait();
    await external;
    await rejected;
    expect((await local.storage.get(sch.id))?.name).not.toBe('stale');
    resolveRunner({ sessionId: 'session' });
    await running;
  });

  it('delete with exemptRunId leaves caller run running; it completes normally', async () => {
    const signalAborted: boolean[] = [];
    let resolveRunner!: (v: { sessionId: string }) => void;
    const local = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise<{ sessionId: string }>((resolve) => {
          ctx.onTurnActive?.('sess-caller');
          resolveRunner = resolve;
          ctx.signal.addEventListener('abort', () => signalAborted.push(true));
        }),
    });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tickPromise = local.scheduler.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(local.scheduler.getInflightCount(sch.id)).toBe(1);
    const callerRunId = local.fireCalls[0].ctx.runId;

    const receipt = { errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED' as const, firedAt: 1, laterRunSucceeded: false };
    local.storage.latestClosureFailure = async (scheduleId, sessionId) =>
      scheduleId === sch.id && sessionId === 'sess-caller' ? receipt : undefined;
    expect(await local.scheduler.delete(sch.id, { exemptRunId: callerRunId })).toEqual(receipt);
    expect(signalAborted).toHaveLength(0);
    expect(await local.storage.get(sch.id)).toBeNull();
    expect(local.scheduler.getInflightCount(sch.id)).toBe(1);
    expect(local.scheduler.listInflightRunIds()).toContain(callerRunId);

    resolveRunner({ sessionId: 'sess-caller' });
    await tickPromise;
    expect(local.scheduler.getInflightCount(sch.id)).toBe(0);
    expect(local.scheduler.listInflightRunIds()).not.toContain(callerRunId);
    const run = local.storage.runs.get(callerRunId);
    expect(run?.status).toBe('success');
    expect(await local.storage.get(sch.id)).toBeNull();
  });

  it.each([{ targetSessionId: 'new-session' }, { workspaceKind: 'dialogue' as const }])(
    'internal execution update %o preserves only its caller', async patch => {
      const release = vi.fn(async () => {});
      const resolvers = new Map<string, (v: { sessionId: string }) => void>();
      const local = makeHarness({ releaseScheduleProcesses: release, runnerImpl: (_s, ctx) =>
        new Promise<{ sessionId: string }>((resolve, reject) => {
          resolvers.set(ctx.runId, resolve);
          ctx.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }) });
      const sch = await local.scheduler.create({ ...baseInput, workspaceKind: 'project' });
      local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
      const tick = local.scheduler.tick();
      await vi.waitFor(() => expect(local.fireCalls).toHaveLength(1));
      const sibling = local.scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(local.fireCalls).toHaveLength(2));
      const callerId = local.fireCalls[0].ctx.runId;
      const siblingId = local.fireCalls[1].ctx.runId;
      await expect(local.scheduler.updateFromCurrent(sch.id, async () => patch, undefined,
        { exemptRunId: 'unrelated' })).rejects.toThrow('Invalid update run');
      await local.scheduler.updateFromCurrent(sch.id, async () => patch, undefined, { exemptRunId: callerId });
      expect(release).toHaveBeenCalledWith(sch.id, new Set([callerId]));
      expect(local.fireCalls[0].ctx.signal.aborted).toBe(false);
      expect(local.fireCalls[1].ctx.signal.aborted).toBe(true);
      resolvers.get(callerId)!({ sessionId: 'session' });
      await Promise.allSettled([tick, sibling]);
      expect(local.storage.runs.get(callerId)?.status).toBe('success');
      expect(local.storage.runs.get(siblingId)?.status).toBe('aborted');
    },
  );

  it('delete with exemptRunId still aborts sibling in-flight runs', async () => {
    const abortedRunIds: string[] = [];
    const resolvers = new Map<string, (v: { sessionId: string }) => void>();
    const local = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise<{ sessionId: string }>((resolve, reject) => {
          resolvers.set(ctx.runId, resolve);
          ctx.signal.addEventListener('abort', () => {
            abortedRunIds.push(ctx.runId);
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tickPromise = local.scheduler.tick();
    await new Promise((r) => setTimeout(r, 5));
    const runNowPromise = local.scheduler.runNow(sch.id);
    await new Promise((r) => setTimeout(r, 5));
    expect(local.scheduler.getInflightCount(sch.id)).toBe(2);
    const callerRunId = local.fireCalls[0].ctx.runId;
    const siblingRunId = local.fireCalls[1].ctx.runId;

    await local.scheduler.delete(sch.id, { exemptRunId: callerRunId });
    expect(abortedRunIds).toEqual([siblingRunId]);
    expect(await local.storage.get(sch.id)).toBeNull();

    resolvers.get(callerRunId)!({ sessionId: 'sess-caller' });
    await Promise.allSettled([tickPromise, runNowPromise]);
    expect(local.scheduler.getInflightCount(sch.id)).toBe(0);
    expect(local.storage.runs.get(siblingRunId)?.status).toBe('aborted');
    expect(local.storage.runs.get(callerRunId)?.status).toBe('success');
  });

  it('delete/pause with exemptRunIds exempts matching caller run and still aborts unexempt sibling runs', async () => {
    const abortedRunIds: string[] = [];
    const resolvers = new Map<string, (v: { sessionId: string }) => void>();
    const receipt = {
      errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED' as const,
      firedAt: Date.UTC(2026, 0, 1, 0, 0, 0),
      laterRunSucceeded: true,
    };
    const local = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise<{ sessionId: string }>((resolve, reject) => {
          resolvers.set(ctx.runId, resolve);
          ctx.onTurnActive?.(ctx.runId === local.fireCalls[0]?.ctx.runId ? 'sess-caller' : 'sess-sibling');
          ctx.signal.addEventListener('abort', () => {
            abortedRunIds.push(ctx.runId);
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    local.storage.latestClosureFailure = vi.fn(async () => receipt);
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tickPromise = local.scheduler.tick();
    await new Promise((r) => setTimeout(r, 5));
    const runNowPromise = local.scheduler.runNow(sch.id);
    await new Promise((r) => setTimeout(r, 5));
    expect(local.scheduler.getInflightCount(sch.id)).toBe(2);
    const callerRunId = local.fireCalls[0].ctx.runId;
    const siblingRunId = local.fireCalls[1].ctx.runId;

    const paused = await local.scheduler.pause(sch.id, { exemptRunIds: ['run-other-schedule', callerRunId] });
    expect(paused.status).toBe('paused');
    expect(abortedRunIds).toEqual([siblingRunId]);
    expect(local.scheduler.getInflightCount(sch.id)).toBe(1);

    expect(await local.scheduler.delete(sch.id, { exemptRunIds: ['run-other-schedule', callerRunId] })).toEqual(receipt);
    expect(local.storage.latestClosureFailure).toHaveBeenCalledWith(sch.id, 'sess-caller');
    expect(abortedRunIds).toEqual([siblingRunId]);
    expect(await local.storage.get(sch.id)).toBeNull();

    resolvers.get(callerRunId)!({ sessionId: 'sess-caller' });
    await Promise.allSettled([tickPromise, runNowPromise]);
    expect(local.scheduler.getInflightCount(sch.id)).toBe(0);
    expect(local.storage.runs.get(siblingRunId)?.status).toBe('aborted');
    expect(local.storage.runs.get(callerRunId)?.status).toBe('success');
  });

  it('delete with an unrelated exemptRunId behaves like plain delete (all aborted)', async () => {
    const local = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise<{ sessionId: string }>((_, reject) => {
          ctx.signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tickPromise = local.scheduler.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(local.scheduler.getInflightCount(sch.id)).toBe(1);

    await local.scheduler.delete(sch.id, { exemptRunId: 'run-of-another-schedule' });
    await tickPromise;
    expect(local.scheduler.getInflightCount(sch.id)).toBe(0);
    const runs = [...local.storage.runs.values()];
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('aborted');
  });

  it('pause with exemptRunId leaves caller run running; run lands success on a paused schedule', async () => {
    const signalAborted: boolean[] = [];
    let resolveRunner!: (v: { sessionId: string }) => void;
    const local = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise<{ sessionId: string }>((resolve) => {
          resolveRunner = resolve;
          ctx.signal.addEventListener('abort', () => signalAborted.push(true));
        }),
    });
    const sch = await local.scheduler.create({ ...baseInput });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tickPromise = local.scheduler.tick();
    await new Promise((r) => setTimeout(r, 10));
    const callerRunId = local.fireCalls[0].ctx.runId;

    const paused = await local.scheduler.pause(sch.id, { exemptRunId: callerRunId });
    expect(paused.status).toBe('paused');
    expect(signalAborted).toHaveLength(0);

    resolveRunner({ sessionId: 'sess-caller' });
    await tickPromise;
    expect(local.storage.runs.get(callerRunId)?.status).toBe('success');
    expect((await local.storage.get(sch.id))?.status).toBe('paused');
    local.clock.setTo(Date.UTC(2026, 0, 2, 0, 1, 5));
    await local.scheduler.tick();
    expect(local.runner.fire).toHaveBeenCalledTimes(1);
  });

  it('one-shot schedule paused by its own run stays paused after run completes', async () => {
    let resolveRunner!: (v: { sessionId: string }) => void;
    const ref: { scheduler?: Scheduler } = {};
    const local = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise<{ sessionId: string }>((resolve) => {
          resolveRunner = resolve;
          void ref.scheduler!.pause(_s.id, { exemptRunId: ctx.runId });
        }),
    });
    ref.scheduler = local.scheduler;
    const sch = await local.scheduler.create({ ...baseInput, recurring: false });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tickPromise = local.scheduler.tick();
    await new Promise((r) => setTimeout(r, 10));
    const callerRunId = local.fireCalls[0].ctx.runId;

    expect((await local.storage.get(sch.id))?.status).toBe('paused');

    resolveRunner({ sessionId: 'sess-one-shot' });
    await tickPromise;
    expect(local.storage.runs.get(callerRunId)?.status).toBe('success');
    expect((await local.storage.get(sch.id))?.status).toBe('paused');
  });

  it('after update, old pending fire time is skipped by tick', async () => {
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 10 * 60_000 });
    expect(sch.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 10, 30));
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 0));
    await h.scheduler.update(sch.id, { intervalMs: 5 * 60_000, cronExpr: '*/5 * * * *' });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 10, 30));
    await h.scheduler.tick();
    expect(h.runner.fire).toHaveBeenCalledTimes(1);
    const after = await h.storage.get(sch.id);
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 15, 30));
  });

  it('mid-run cronExpr update is not clobbered by post-run recompute', async () => {
    const ref: { scheduler?: Scheduler } = {};
    const local = makeHarness({
      runnerImpl: async (s) => {
        await ref.scheduler!.update(s.id, { cronExpr: '0 9 * * *' });
        return { sessionId: 'sess-mid-update' };
      },
    });
    ref.scheduler = local.scheduler;
    const sch = await local.scheduler.create({ ...baseInput, cronExpr: '*/10 * * * *' });
    local.clock.setTo(Date.UTC(2026, 0, 1, 0, 10, 5));
    await local.scheduler.tick();
    const after = await local.storage.get(sch.id);
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 9, 0, 0));
    expect(after?.intervalMs).toBeUndefined();
  });

  it('silenced run lands with readAt set (success path, fireOne)', async () => {
    h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        ctx.onTurnActive?.('sess-x');
        expect(h.scheduler.silenceRun(ctx.runId)).toBe(true);
        expect(h.scheduler.isRunSilenced(ctx.runId)).toBe(true);
        return { sessionId: 'sess-x' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput });
    const events: unknown[] = [];
    h.scheduler.on('silenced', (e) => events.push(e));
    h.scheduler.on('completed', (e) => events.push(e));
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();
    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('success');
    expect(runs[0].readAt).toBe(runs[0].finishedAt);
    expect(events).toEqual([
      { type: 'silenced', scheduleId: sch.id, runId: runs[0].id, sessionId: 'sess-x' },
      {
        type: 'completed',
        scheduleId: sch.id,
        runId: runs[0].id,
        sessionId: 'sess-x',
        silenced: true,
      },
    ]);
    expect(h.scheduler.isRunSilenced(runs[0].id)).toBe(false);
  });

  it('silenced run via runNow also lands read', async () => {
    h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        ctx.onTurnActive?.('sess-x');
        expect(h.scheduler.silenceRun(ctx.runId)).toBe(true);
        return { sessionId: 'sess-x' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput });
    const { runId } = await h.scheduler.runNow(sch.id);
    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs[0].id).toBe(runId);
    expect(runs[0].readAt).toBe(runs[0].finishedAt);
    expect(h.scheduler.isRunSilenced(runId)).toBe(false);
  });

  it('keeps unclassified reminders audible and preserves explicit quiet checks and script mode', async () => {
    const reminder = await h.scheduler.create({ ...baseInput });
    expect(reminder.silentWhenIdle).toBe(false);
    const { runId } = await h.scheduler.runNow(reminder.id);
    expect((await h.scheduler.listRuns(reminder.id)).find((run) => run.id === runId)?.readAt).toBeUndefined();
    expect((await h.scheduler.create({ ...baseInput, preRunHook: { command: 'node check.mjs' } })).silentWhenIdle).toBe(false);
    const check = await h.scheduler.create({ ...baseInput, silentWhenIdle: true });
    expect(check.silentWhenIdle).toBe(true);
    expect((await h.scheduler.create({ ...baseInput, executionMode: 'script', workspaceKind: 'project', workingDir: '/repo', scriptConfig: { command: 'node check.mjs', capabilities: [] } })).silentWhenIdle).toBe(false);
    const scriptPatch = { executionMode: 'script' as const, workspaceKind: 'project' as const, workingDir: '/repo', scriptConfig: { command: 'node check.mjs', capabilities: [] } };
    await expect(h.scheduler.update(check.id, { ...scriptPatch, silentWhenIdle: true })).rejects.toThrow('does not support silentWhenIdle');
    expect((await h.scheduler.update(check.id, scriptPatch)).silentWhenIdle).toBe(false);
  });

  it('silentWhenIdle run is silent by default', async () => {
    h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        await ctx.onSessionBound?.('sess-silent');
        ctx.onTurnActive?.('sess-silent');
        expect(h.scheduler.isRunSilenced(ctx.runId)).toBe(true);
        return { sessionId: 'sess-silent' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput, silentWhenIdle: true });
    const events: unknown[] = [];
    h.scheduler.on('fired', (e) => events.push(e));
    h.scheduler.on('session-bound', (e) => events.push(e));
    h.scheduler.on('silenced', (e) => events.push(e));
    h.scheduler.on('completed', (e) => events.push(e));
    const { runId, silenced } = await h.scheduler.runNow(sch.id);
    expect(silenced).toBe(true);
    const runs = await h.scheduler.listRuns(sch.id);

    expect(runs[0].id).toBe(runId);
    expect(runs[0].readAt).toBe(runs[0].finishedAt);
    expect(events).toEqual([
      { type: 'fired', scheduleId: sch.id, runId, silent: true, lastFiredAt: runs[0].firedAt },
      { type: 'session-bound', scheduleId: sch.id, runId, sessionId: 'sess-silent' },
      { type: 'silenced', scheduleId: sch.id, runId, sessionId: 'sess-silent' },
      { type: 'completed', scheduleId: sch.id, runId, sessionId: 'sess-silent', silenced: true },
    ]);
  });

  it('notifyRun restores notification for a silentWhenIdle run', async () => {
    h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        await ctx.onSessionBound?.('sess-notify');
        ctx.onTurnActive?.('sess-notify');
        expect(h.scheduler.isRunSilenced(ctx.runId)).toBe(true);
        expect(h.scheduler.notifyRun(ctx.runId)).toBe(true);
        expect(h.scheduler.isRunSilenced(ctx.runId)).toBe(false);
        return { sessionId: 'sess-notify' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput, silentWhenIdle: true });
    const events: unknown[] = [];
    h.scheduler.on('notified', (e) => events.push(e));
    h.scheduler.on('completed', (e) => events.push(e));
    const { runId, silenced } = await h.scheduler.runNow(sch.id);
    expect(silenced).not.toBe(true);
    const runs = await h.scheduler.listRuns(sch.id);

    expect(runs[0].id).toBe(runId);
    expect(runs[0].readAt).toBeUndefined();
    expect(events).toEqual([
      { type: 'notified', scheduleId: sch.id, runId, sessionId: 'sess-notify' },
      { type: 'completed', scheduleId: sch.id, runId, sessionId: 'sess-notify' },
    ]);
  });

  it('failed run ignores silence mark (fail-safe: 异常保持未读)', async () => {
    h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        ctx.onTurnActive?.('sess-x');
        expect(h.scheduler.silenceRun(ctx.runId)).toBe(true);
        throw new Error('agent exploded after silencing');
      },
    });
    const sch = await h.scheduler.create({ ...baseInput });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();
    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs[0].status).toBe('failed');
    expect(runs[0].readAt).toBeUndefined();
    expect(h.scheduler.isRunSilenced(runs[0].id)).toBe(false);
  });

  it('silenceRun 只静默指定 run,不误伤同 schedule 的其它并发 run', async () => {
    const gates: Array<() => void> = [];
    h = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise((resolve) => {
          ctx.onTurnActive?.(`sess-${ctx.runId}`);
          if (gates.length === 0) expect(h.scheduler.silenceRun(ctx.runId)).toBe(true);
          gates.push(() => resolve({ sessionId: `sess-${ctx.runId}` }));
        }),
    });
    const sch = await h.scheduler.create({ ...baseInput, silentWhenIdle: false });
    const p1 = h.scheduler.runNow(sch.id);
    const p2 = h.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates.forEach((g) => g());
    const [r1, r2] = await Promise.all([p1, p2]);
    const runs = await h.scheduler.listRuns(sch.id);
    const run1 = runs.find((r) => r.id === r1.runId)!;
    const run2 = runs.find((r) => r.id === r2.runId)!;
    expect(run1.readAt).toBe(run1.finishedAt);
    expect(run2.readAt).toBeUndefined();
  });

  it('silenceRun 对不存在 / 已结束的 runId 返回 false', () => {
    expect(h.scheduler.silenceRun('no-such-run')).toBe(false);
  });

  it('silenceRun 显式 runId 路径不依赖 active turn 映射', async () => {
    h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        await ctx.onSessionBound?.('sess-no-active-turn');
        expect(h.scheduler.silenceRun(ctx.runId)).toBe(true);
        expect(h.scheduler.isRunSilenced(ctx.runId)).toBe(true);
        return { sessionId: 'sess-no-active-turn' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput, silentWhenIdle: false });
    const events: unknown[] = [];
    h.scheduler.on('silenced', (e) => events.push(e));
    const result = await h.scheduler.runNow(sch.id);
    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs[0].readAt).toBe(runs[0].finishedAt);
    expect(events).toEqual([
      {
        type: 'silenced',
        scheduleId: sch.id,
        runId: result.runId,
        sessionId: 'sess-no-active-turn',
      },
    ]);
  });

  it('silenceRun 早于 onSessionBound 时在 session 绑定后广播静默事件', async () => {
    h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        expect(h.scheduler.silenceRun(ctx.runId)).toBe(true);
        await ctx.onSessionBound?.('sess-late-bound');
        return { sessionId: 'sess-late-bound' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput });
    const events: unknown[] = [];
    h.scheduler.on('session-bound', (e) => events.push(e));
    h.scheduler.on('silenced', (e) => events.push(e));
    const result = await h.scheduler.runNow(sch.id);
    const runs = await h.scheduler.listRuns(sch.id);

    expect(runs[0].readAt).toBe(runs[0].finishedAt);
    expect(events).toEqual([
      {
        type: 'session-bound',
        scheduleId: sch.id,
        runId: result.runId,
        sessionId: 'sess-late-bound',
      },
      {
        type: 'silenced',
        scheduleId: sch.id,
        runId: result.runId,
        sessionId: 'sess-late-bound',
      },
    ]);
  });

  it('resolveInflightRunForSession 返回本会话 in-flight runId,run 结束后清空', async () => {
    let gate: (() => void) | undefined;
    let boundRunId: string | undefined;
    h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        boundRunId = ctx.runId;
        ctx.onTurnActive?.('sess-A');
        await new Promise<void>((r) => {
          gate = r;
        });
        return { sessionId: 'sess-A' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput });
    const p = h.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(gate).toBeDefined());
    expect(h.scheduler.resolveInflightRunForSession('sess-A')).toBe(boundRunId);
    gate!();
    await p;
    expect(h.scheduler.resolveInflightRunForSession('sess-A')).toBeUndefined();
  });

  it('按 session 静默:resolve → silenceRun 让本轮落地已读(MCP 工具路径,不靠 agent 传 runId)', async () => {
    h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        ctx.onTurnActive?.('sess-S');
        const rid = h.scheduler.resolveInflightRunForSession('sess-S');
        expect(rid).toBe(ctx.runId);
        expect(h.scheduler.silenceRun(rid!)).toBe(true);
        return { sessionId: 'sess-S' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();
    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs[0].status).toBe('success');
    expect(runs[0].readAt).toBe(runs[0].finishedAt);
  });

  it('同 session 两轮都被接受:映射覆盖为最新 runId,先结束的清理不误删新映射', async () => {
    const gates: Array<() => void> = [];
    const runIds: string[] = [];
    h = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise((resolve) => {
          runIds.push(ctx.runId);
          ctx.onTurnActive?.('sess-D');
          gates.push(() => resolve({ sessionId: 'sess-D' }));
        }),
    });
    const sch = await h.scheduler.create({ ...baseInput });
    const p1 = h.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    const p2 = h.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    expect(h.scheduler.resolveInflightRunForSession('sess-D')).toBe(runIds[1]);
    gates[0]();
    await p1;
    expect(h.scheduler.resolveInflightRunForSession('sess-D')).toBe(runIds[1]);
    gates[1]();
    await p2;
    expect(h.scheduler.resolveInflightRunForSession('sess-D')).toBeUndefined();
  });

  it('同 session 重叠:被拒 run(只 onSessionBound 未 onTurnActive)不污染活跃 run 映射(codex P2)', async () => {
    let releaseA: (() => void) | undefined;
    let runIdA: string | undefined;
    let n = 0;
    h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        n += 1;
        if (n === 1) {
          runIdA = ctx.runId;
          ctx.onTurnActive?.('sess-O');
          await new Promise<void>((r) => {
            releaseA = r;
          });
          return { sessionId: 'sess-O' };
        }
        await ctx.onSessionBound?.('sess-O');
        throw new Error('SESSION_RUNNING: session busy');
      },
    });
    const sch = await h.scheduler.create({ ...baseInput });
    const pA = h.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(runIdA).toBeDefined());
    expect(h.scheduler.resolveInflightRunForSession('sess-O')).toBe(runIdA);
    await h.scheduler.runNow(sch.id);
    expect(h.scheduler.resolveInflightRunForSession('sess-O')).toBe(runIdA);
    releaseA!();
    await pA;
    expect(h.scheduler.resolveInflightRunForSession('sess-O')).toBeUndefined();
  });

  it('stop() 清空 sessionId→runId 映射', async () => {
    let gate: (() => void) | undefined;
    h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        ctx.onTurnActive?.('sess-Z');
        await new Promise<void>((r) => {
          gate = r;
        });
        return { sessionId: 'sess-Z' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput });
    const p = h.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(gate).toBeDefined());
    expect(h.scheduler.resolveInflightRunForSession('sess-Z')).toBeDefined();
    await h.scheduler.stop();
    expect(h.scheduler.resolveInflightRunForSession('sess-Z')).toBeUndefined();
    gate!();
    await p;
  });
});

describe('Scheduler cross-instance dedupe', () => {
  it('两个实例同时 tick 同一到点任务,只有一个真正执行', async () => {
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    const a = makeHarness({ storage, clock, generateId: (() => { let n = 0; return () => `a-${++n}`; })() });
    const b = makeHarness({ storage, clock, generateId: (() => { let n = 0; return () => `b-${++n}`; })() });
    const sch = await a.scheduler.create({ ...baseInput });
    await b.scheduler.start();
    await b.scheduler.stop();
    const fromDb = await storage.get(sch.id);
    // @ts-expect-error 访问私有 map 仅测试用:模拟 B 内存里已有这条任务
    b.scheduler.activeSchedules.set(sch.id, fromDb!);

    clock.advance(60_000);
    await Promise.all([a.scheduler.tick(), b.scheduler.tick()]);

    const totalFires = a.fireCalls.length + b.fireCalls.length;
    expect(totalFires).toBe(1);
    const runs = await storage.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('success');
  });

  it('claimDueFire 输掉 CAS 时:不跑 runner、不留 run 记录、不发 fired 事件', async () => {
    const h = makeHarness();
    const sch = await h.scheduler.create({ ...baseInput });
    const firedEvents: unknown[] = [];
    h.scheduler.on('fired', (e) => firedEvents.push(e));
    vi.spyOn(h.storage, 'claimDueFire').mockResolvedValueOnce(null);
    h.clock.advance(60_000);
    await h.scheduler.tick();
    expect(h.runner.fire).not.toHaveBeenCalled();
    expect(await h.storage.listRuns(sch.id)).toHaveLength(0);
    expect(firedEvents).toHaveLength(0);
  });

  it('claimDueFire 抛错时:放回内存,下个 tick 重试成功', async () => {
    const h = makeHarness();
    const sch = await h.scheduler.create({ ...baseInput });
    vi.spyOn(h.storage, 'claimDueFire').mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    h.clock.advance(60_000);
    await h.scheduler.tick();
    expect(h.runner.fire).not.toHaveBeenCalled();
    await h.scheduler.tick();
    expect(h.runner.fire).toHaveBeenCalledTimes(1);
    expect(await h.storage.listRuns(sch.id)).toHaveLength(1);
  });

  it('周期性 DB 同步:另一实例新建/接管的任务,本实例 30s 后能看到并接管触发', async () => {
    const h = makeHarness();
    await h.scheduler.start();
    await h.scheduler.stop();
    const now = h.clock.now();
    await h.storage.insert({
      ...baseInput,
      id: 'other-created',
      manual: false,
      persistentSession: false,
      silentWhenIdle: false,
      preRunHook: undefined,
      preRunPlugin: undefined,
      scriptConfig: undefined,
      webhookTrigger: undefined,
      workspaceKind: 'dialogue',
      status: 'active',
      createdAt: now,
      updatedAt: now,
      nextFireAt: now + 60_000,
    });
    h.clock.advance(61_000);
    await h.scheduler.tick();
    expect(h.runner.fire).toHaveBeenCalledTimes(1);
    expect(h.fireCalls[0].schedule.id).toBe('other-created');
  });
});

describe('Scheduler passive mode', () => {
  it('reports passive mode so host triggers can stay out', () => {
    expect(makeHarness({ passive: true }).scheduler.isPassive()).toBe(true);
    expect(makeHarness().scheduler.isPassive()).toBe(false);
  });
  it('start() 不清僵尸、不加载 actives、不装时钟;runNow 照常可用', async () => {
    const storage = new InMemoryStorage();
    const h = makeHarness({ storage, passive: true });
    const markSpy = vi.spyOn(storage, 'markRunningAsInterrupted');
    const listActiveSpy = vi.spyOn(storage, 'listActive');
    const sch = await h.scheduler.create({ ...baseInput });
    await h.scheduler.start();
    expect(markSpy).not.toHaveBeenCalled();
    expect(listActiveSpy).not.toHaveBeenCalled();
    await h.scheduler.runNow(sch.id);
    expect(h.runner.fire).toHaveBeenCalledTimes(1);
    await h.scheduler.stop();
  });
  it('passive 实例不接管常驻执行体，runNow 直接报错，不触达 runner', async () => {
    const storage = new InMemoryStorage();
    let ensureCalls = 0;
    const h = makeHarness({
      storage,
      passive: true,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
    });
    const sch = await h.scheduler.create({
      ...baseInput,
      name: 'resident watch',
      executionMode: 'script' as const,
      workspaceKind: 'project' as const,
      workingDir: '/repo',
      scriptConfig: { command: 'node watch.js', capabilities: [] },
      lifecycle: 'resident' as const,
      residentConfig: { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 60_000 },
    });
    await h.scheduler.start();
    const { runId } = await h.scheduler.runNow(sch.id);
    expect(ensureCalls).toBe(0);
    expect(h.runner.fire).not.toHaveBeenCalled();
    const run = h.storage.runs.get(runId);
    expect(run?.status).toBe('failed');
    expect(run?.errorMsg).toContain('passive');
    await h.scheduler.stop();
  });
});

describe('Scheduler preRunHook results', () => {
  it('前置检查结果落库暂时失败时不覆盖 skip 判定', async () => {
    const logger: Logger = { warn: vi.fn() };
    const preRunHookResult: NonNullable<ScheduleRun['preRunHookResult']> = {
      status: 'skipped',
      decision: 'skip',
      exitCode: 2,
      durationMs: 6,
      stdout: 'no work',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      aborted: false,
    };
    const h = makeHarness({
      logger,
      runnerImpl: async (_schedule, ctx) => {
        await ctx.onPreRunHookCompleted?.(preRunHookResult);
        return { sessionId: '', skipped: true, resultText: 'exit 2: no work' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput });
    vi.spyOn(h.storage, 'updateRun').mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    const failedEvents: unknown[] = [];
    h.scheduler.on('failed', (event) => failedEvents.push(event));

    const { runId } = await h.scheduler.runNow(sch.id);
    const run = (await h.scheduler.listRuns(sch.id)).find((item) => item.id === runId);

    expect(run?.status).toBe('skipped');
    expect(run?.readAt).toBeDefined();
    expect(run?.preRunHookResult).toBeUndefined();
    expect(failedEvents).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith('persist pre-run hook result failed', {
      runId,
      error: 'SQLITE_BUSY',
    });
  });

  it('includes the blocked check in the count for both immediate notifications and stored diagnosis', async () => {
    const storage = Object.assign(new InMemoryStorage(), { previousPrecheckFailures: async () => 3 });
    let notified: number | undefined;
    const h = makeHarness({ storage, runnerImpl: async (_schedule, ctx) => {
      const outcome = await ctx.onPreRunHookCompleted?.({
        status: 'failed', decision: 'block', exitCode: 1, durationMs: 1, stdout: '', stderr: 'HTTP 404',
        stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
        precheckContext: { script: 'watch.mjs', code: 'HTTP 404' },
      });
      notified = outcome?.precheckFailures;
      throw new Error('pre-run hook failed');
    } });
    const sch = await h.scheduler.create({ ...baseInput });
    await h.scheduler.runNow(sch.id);
    expect(notified).toBe(4);
    expect((await h.scheduler.listRuns(sch.id))[0]?.preRunHookResult?.precheckContext)
      .toEqual({ script: 'watch.mjs', code: 'HTTP 404', failures: 4 });
  });

  it('runNow fail-closed:检查结果在无 session 时仍落库，run 记 failed 且未读', async () => {
    const preRunHookResult: NonNullable<ScheduleRun['preRunHookResult']> = {
      status: 'failed',
      decision: 'block',
      exitCode: 1,
      durationMs: 6,
      stdout: '',
      stderr: 'syntax error',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      aborted: false,
    };
    const h = makeHarness({
      runnerImpl: async (_schedule, ctx) => {
        await ctx.onPreRunHookCompleted?.(preRunHookResult);
        throw new Error('pre-run hook failed with exit code 1');
      },
    });
    const sch = await h.scheduler.create({ ...baseInput });

    const { runId } = await h.scheduler.runNow(sch.id);
    const run = (await h.scheduler.listRuns(sch.id)).find((item) => item.id === runId);

    expect(run?.status).toBe('failed');
    expect(run?.sessionId).toBeUndefined();
    expect(run?.readAt).toBeUndefined();
    expect(run?.preRunHookResult).toEqual(preRunHookResult);
  });

  it.each([
    'exit 2: no new PRs',
    '[PR_HOOK_STATUS_ONLY] Scheduled round checked PR status only; the pre-run hook was not executed. The hook runs when the selected PR change occurs. Set the trigger to any to run the hook every scheduled round.',
  ])('cron fire skipped with %s: remains read and emits only skipped, not completed or failed', async (resultText) => {
    const h = makeHarness({
      runnerImpl: async () => ({
        sessionId: '',
        skipped: true,
        resultText,
      }),
    });
    const sch = await h.scheduler.create({
      ...baseInput,
      preRunHook: { command: 'node check.mjs' },
    });
    const skippedEvents: Array<{ scheduleId: string; runId: string; sessionId: string }> = [];
    const completedEvents: unknown[] = [];
    const failedEvents: unknown[] = [];
    h.scheduler.on('skipped', (e) => skippedEvents.push(e));
    h.scheduler.on('completed', (e) => completedEvents.push(e));
    h.scheduler.on('failed', (e) => failedEvents.push(e));

    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();

    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('skipped');
    expect(runs[0].readAt).toBe(Date.UTC(2026, 0, 1, 0, 1, 5));
    expect(runs[0].resultText).toBe(resultText);
    expect(runs[0].sessionId).toBeUndefined();

    const after = await h.storage.get(sch.id);
    expect(after?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 2, 0));
    expect(after?.lastFiredAt).toBe(Date.UTC(2026, 0, 1, 0, 1, 5));

    expect(skippedEvents).toHaveLength(1);
    expect(skippedEvents[0].sessionId).toBe('');
    expect(skippedEvents[0]).not.toHaveProperty('preRunCheckSucceeded');
    expect(completedEvents).toHaveLength(0);
    expect(failedEvents).toHaveLength(0);
  });

  it('runNow skipped: run 保留为 skipped,nextFireAt 不被打乱', async () => {
    const h = makeHarness({
      runnerImpl: async () => ({ sessionId: '', skipped: true }),
    });
    const sch = await h.scheduler.create({ ...baseInput });
    const before = await h.storage.get(sch.id);
    const skippedEvents: Array<{ sessionId: string }> = [];
    h.scheduler.on('skipped', (e) => skippedEvents.push(e));

    const { runId } = await h.scheduler.runNow(sch.id);

    const run = (await h.scheduler.listRuns(sch.id)).find((r) => r.id === runId);
    expect(run?.status).toBe('skipped');
    expect(run?.readAt).toBeDefined();
    expect(run?.sessionId).toBeUndefined();
    expect(skippedEvents).toHaveLength(1);
    expect(skippedEvents[0].sessionId).toBe('');
    const after = await h.storage.get(sch.id);
    expect(after?.nextFireAt).toBe(before?.nextFireAt);
  });

  it('suppresses redundant changed on recurring skipped runs, resets intervalMs after automatic watch runs, and tags legacy PR hooks as pr-check', async () => {
    const url = 'https://github.com/makecindy/cindy-official-plugins/pull/324';
    const h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        await ctx.onPreRunHookCompleted?.({
          status: 'skipped',
          decision: 'skip',
          checkSucceeded: true,
          exitCode: 2,
          durationMs: 40,
          stdout: 'CINDY_PRECHECK_OK\n',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
        });
        return { sessionId: '', skipped: true, resultText: 'not-due' };
      },
    });
    const sch = await h.scheduler.create({
      ...baseInput,
      cronExpr: '*/5 * * * *',
      intervalMs: 300_000,
      preRunHook: { command: `node "/skills/pr-heartbeat-gate.mjs" ${url}` },
    });

    const changedEvents: string[] = [];
    const skippedEvents: Array<Record<string, unknown>> = [];
    h.scheduler.on('changed', (e) => changedEvents.push(e.scheduleId));
    h.scheduler.on('skipped', (e) => skippedEvents.push(e as unknown as Record<string, unknown>));

    const watchAt = h.clock.now() + 240_000;
    h.clock.setTo(watchAt);
    await h.scheduler.runNow(sch.id, {
      deferToCaller: true,
      trigger: { kind: 'watch', source: 'pr-status', detail: url },
    });

    expect(changedEvents).toEqual([]);
    expect(skippedEvents).toHaveLength(1);
    expect(skippedEvents[0]).toMatchObject({
      scheduleId: sch.id,
      sessionId: '',
      lastFiredAt: watchAt,
      lastFinishedAt: watchAt,
      nextFireAt: watchAt + 300_000,
      preRunCheckSucceeded: true,
    });

    h.clock.setTo(watchAt + 60_000);
    await h.scheduler.tick();
    expect(await h.scheduler.listRuns(sch.id)).toHaveLength(1);

    h.clock.setTo(watchAt + 300_000);
    await h.scheduler.tick();
    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(2);
    expect(runs.map((r) => r.triggerSource)).toEqual(['pr-check', 'pr-status']);
    expect(changedEvents).toEqual([]);

    const once = await h.scheduler.create({ ...baseInput, recurring: false });
    changedEvents.length = 0;
    h.clock.setTo(once.nextFireAt!);
    await h.scheduler.tick();
    expect((await h.storage.get(once.id))?.status).toBe('expired');
    expect(changedEvents).toEqual([once.id]);
  });

  it('propagates FireResult.preRunCheckSucceeded on skipped automatic and runNow fires without hook callback', async () => {
    let shouldFail = true;
    const h = makeHarness({
      runnerImpl: async () => {
        if (shouldFail) throw new Error('pre-run hook failed: spawn /bin/sh ENOENT');
        return {
          sessionId: '',
          skipped: true,
          resultText: 'PR merged; follow-up ended: https://github.com/makecindy/cindy/pull/17412',
          preRunCheckSucceeded: true,
        };
      },
    });
    const sch = await h.scheduler.create({
      ...baseInput,
      cronExpr: '*/5 * * * *',
      intervalMs: 300_000,
    });

    const skippedEvents: Array<Record<string, unknown>> = [];
    const changedEvents: string[] = [];
    h.scheduler.on('skipped', (e) => skippedEvents.push(e as unknown as Record<string, unknown>));
    h.scheduler.on('changed', (e) => changedEvents.push(e.scheduleId));

    h.clock.setTo((await h.storage.get(sch.id))!.nextFireAt!);
    await h.scheduler.tick();
    shouldFail = false;
    changedEvents.length = 0;

    h.clock.setTo((await h.storage.get(sch.id))!.nextFireAt!);
    await h.scheduler.tick();
    expect(skippedEvents).toHaveLength(1);
    expect(skippedEvents[0]).toMatchObject({
      scheduleId: sch.id,
      preRunCheckSucceeded: true,
    });
    expect(changedEvents).toEqual([sch.id]);

    shouldFail = true;
    await h.scheduler.runNow(sch.id);
    shouldFail = false;
    skippedEvents.length = 0;
    changedEvents.length = 0;

    await h.scheduler.runNow(sch.id);
    expect(skippedEvents).toHaveLength(1);
    expect(skippedEvents[0]).toMatchObject({
      scheduleId: sch.id,
      preRunCheckSucceeded: true,
    });
    expect(changedEvents).toEqual([sch.id]);

    let expireOnSkip = false;
    const hExpire = makeHarness({
      runnerImpl: async (s) => {
        if (expireOnSkip) {
          const current = await hExpire.storage.get(s.id);
          await hExpire.storage.update(s.id, { expireAt: hExpire.clock.now() }, current ?? undefined);
          return {
            sessionId: '',
            skipped: true,
            resultText: 'PR merged; follow-up ended: https://github.com/makecindy/cindy/pull/17412',
            preRunCheckSucceeded: true,
          };
        }
        return { sessionId: '', skipped: true, preRunCheckSucceeded: true };
      },
    });
    const expiring = await hExpire.scheduler.create({
      ...baseInput,
      cronExpr: '*/5 * * * *',
      intervalMs: 300_000,
    });
    const expireSkipped: Array<Record<string, unknown>> = [];
    const expireChanged: string[] = [];
    hExpire.scheduler.on('skipped', (e) => expireSkipped.push(e as unknown as Record<string, unknown>));
    hExpire.scheduler.on('changed', (e) => expireChanged.push(e.scheduleId));

    hExpire.clock.setTo((await hExpire.storage.get(expiring.id))!.nextFireAt!);
    await hExpire.scheduler.tick();
    expireSkipped.length = 0;
    expireChanged.length = 0;
    expireOnSkip = true;

    hExpire.clock.setTo((await hExpire.storage.get(expiring.id))!.nextFireAt!);
    await hExpire.scheduler.tick();
    expect((await hExpire.storage.get(expiring.id))?.status).toBe('expired');
    expect(expireSkipped).toHaveLength(1);
    expect(expireSkipped[0]).toMatchObject({
      scheduleId: expiring.id,
      preRunCheckSucceeded: true,
    });
    expect(expireSkipped[0].nextFireAt).toBeUndefined();
    expect(expireChanged).toEqual([expiring.id]);
  });

  it('keeps independent intervalMs/cron schedules on time across continuous ordinary webhook or non-matching watch runs', async () => {
    const h = makeHarness({
      runnerImpl: async () => ({ sessionId: 'sess-webhook', resultText: 'handled' }),
    });
    const webhookSchedule = await h.scheduler.create({
      ...baseInput,
      cronExpr: '*/5 * * * *',
      intervalMs: 300_000,
      webhookTrigger: { endpointId: 'ep-independent', events: ['push'] },
    });
    const initialNextFireAt = (await h.storage.get(webhookSchedule.id))!.nextFireAt!;

    for (const offsetMs of [60_000, 120_000, 240_000]) {
      h.clock.setTo(initialNextFireAt - 300_000 + offsetMs);
      await h.scheduler.runNow(webhookSchedule.id, {
        webhook: {
          events: [{ deliveryId: `d-${offsetMs}`, event: 'push', receivedAt: h.clock.now() }],
          omitted: 0,
        },
      });
      expect((await h.storage.get(webhookSchedule.id))?.nextFireAt).toBe(initialNextFireAt);
    }

    h.clock.setTo(initialNextFireAt);
    await h.scheduler.tick();
    expect(await h.scheduler.listRuns(webhookSchedule.id)).toHaveLength(4);

    const urlA = 'https://github.com/example/project/pull/1';
    const urlB = 'https://github.com/example/project/pull/2';
    const multiPr = await h.scheduler.create({
      ...baseInput,
      intervalMs: 300_000,
      preRunHook: { command: `node "/skills/multi-gate.mjs" ${urlA} ${urlB}` },
    });
    const multiInitialNext = (await h.storage.get(multiPr.id))!.nextFireAt!;
    h.clock.setTo(multiInitialNext - 60_000);
    await h.scheduler.runNow(multiPr.id, {
      deferToCaller: true,
      trigger: { kind: 'watch', source: 'pr-status', detail: urlA },
    });
    expect((await h.storage.get(multiPr.id))?.nextFireAt).toBe(multiInitialNext);
  });

  it.each(['tick', 'runNow'] as const)('emits a bare skipped event if %s cannot persist the new schedule timing', async (source) => {
    const h = makeHarness({ runnerImpl: async () => ({ sessionId: '', skipped: true }) });
    const schedule = await h.scheduler.create({ ...baseInput, intervalMs: 60_000 });
    const update = h.storage.update.bind(h.storage);
    vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
      if (patch.lastFinishedAt !== undefined) throw new Error('schedule write failed');
      return update(id, patch, expected);
    });
    const fired = vi.fn();
    const skipped = vi.fn();
    const changed = vi.fn();
    h.scheduler.on('fired', fired).on('skipped', skipped).on('changed', changed);
    h.clock.setTo(schedule.nextFireAt!);
    const run = source === 'tick' ? h.scheduler.tick() : h.scheduler.runNow(schedule.id);
    await expect(run).rejects.toThrow('schedule write failed');
    expect(fired).toHaveBeenCalledTimes(1);
    const [record] = await h.scheduler.listRuns(schedule.id);
    expect(record?.status).toBe('skipped');
    expect(skipped).toHaveBeenCalledExactlyOnceWith({
      type: 'skipped', scheduleId: schedule.id, runId: record?.id, sessionId: '',
    });
    expect(changed).toHaveBeenLastCalledWith({ type: 'changed', scheduleId: schedule.id });
  });

  it('emits immediate changed when a healthy skipped run recovers a failure or cold-start unknown check state', async () => {
    let shouldFail = true;
    const h = makeHarness({
      runnerImpl: async (_s, ctx) => {
        if (shouldFail) {
          throw new Error('pre-run check failed');
        }
        await ctx.onPreRunHookCompleted?.({
          status: 'skipped',
          decision: 'skip',
          checkSucceeded: true,
          exitCode: 2,
          durationMs: 20,
          stdout: 'CINDY_PRECHECK_OK\n',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
        });
        return { sessionId: '', skipped: true, resultText: 'unchanged' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 60_000 });
    const changedEvents: string[] = [];
    h.scheduler.on('changed', (e) => changedEvents.push(e.scheduleId));

    h.clock.setTo(sch.nextFireAt!);
    await h.scheduler.tick();
    expect((await h.scheduler.listRuns(sch.id))[0]?.status).toBe('failed');
    changedEvents.length = 0;

    shouldFail = false;
    h.clock.advance(60_000);
    await h.scheduler.tick();
    expect(changedEvents).toEqual([sch.id]);

    changedEvents.length = 0;
    h.clock.advance(60_000);
    await h.scheduler.tick();
    expect(changedEvents).toEqual([]);

    await h.scheduler.stop();
    const coldScheduler = new Scheduler({
      storage: h.storage,
      clock: h.clock,
      tickIntervalMs: 3_600_000,
      runner: {
        fire: async (_s, ctx) => {
          await ctx.onPreRunHookCompleted?.({
            status: 'skipped',
            decision: 'skip',
            checkSucceeded: true,
            exitCode: 2,
            durationMs: 20,
            stdout: 'CINDY_PRECHECK_OK\n',
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
            timedOut: false,
            aborted: false,
          });
          return { sessionId: '', skipped: true, resultText: 'unchanged' };
        },
      },
    });
    const coldChanged: string[] = [];
    coldScheduler.on('changed', (e) => coldChanged.push(e.scheduleId));
    await coldScheduler.start();
    try {
      h.clock.advance(60_000);
      await coldScheduler.tick();
      expect(coldChanged).toEqual([sch.id]);

      coldChanged.length = 0;
      h.clock.advance(60_000);
      await coldScheduler.tick();
      expect(coldChanged).toEqual([]);
    } finally {
      await coldScheduler.stop();
    }
  });

  it('one-shot undispatched skip retains its reason and permits manual recovery after expiry', async () => {
    const reason = '[QUEUE_WAIT_TIMEOUT] queued heartbeat was not dispatched within 30min';
    let recovered = false;
    const h = makeHarness({
      runnerImpl: async () => recovered
        ? { sessionId: 'bound-session', resultText: 'Recovered prompt' }
        : { sessionId: 'bound-session', skipped: true, resultText: reason },
    });
    const sch = await h.scheduler.create({ ...baseInput, recurring: false, targetSessionId: 'bound-session' });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    await h.scheduler.tick();
    const after = await h.storage.get(sch.id);
    expect(after?.status).toBe('expired');
    expect(after?.nextFireAt).toBeUndefined();
    expect(await h.scheduler.listRuns(sch.id)).toMatchObject([{
      status: 'skipped', resultText: reason, sessionId: 'bound-session',
      costAttribution: 'zero', readAt: h.clock.now(),
    }]);
    expect((await h.scheduler.listRuns(sch.id))[0]?.errorMsg).toBeUndefined();
    recovered = true;
    h.clock.advance(60_000);
    await h.scheduler.runNow(sch.id);
    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(2);
    expect(runs.find(run => run.status === 'success')?.resultText).toBe('Recovered prompt');
    expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();
  });

  it.each([
    { recurring: true, manual: false, intervalMs: undefined },
    { recurring: true, manual: false, intervalMs: 600_000 },
    { recurring: false, manual: false, intervalMs: undefined },
    { recurring: false, manual: true, intervalMs: undefined },
  ])('settles an undispatched Stop without losing normal scheduling: %j', async (timing) => {
    const h = makeHarness({
      runnerImpl: async () => ({
        sessionId: 'stopped-session',
        skipped: true,
        resultText: 'Scheduled turn stopped before vendor dispatch',
      }),
    });
    const sch = await h.scheduler.create({ ...baseInput, ...timing });
    const firedAt = sch.nextFireAt ?? h.clock.now();
    h.clock.setTo(firedAt);
    if (timing.manual) await h.scheduler.runNow(sch.id);
    else await h.scheduler.tick();
    const runs = await h.scheduler.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'skipped', sessionId: 'stopped-session', readAt: firedAt });
    const after = await h.storage.get(sch.id);
    if (timing.recurring) {
      expect(after?.status).toBe('active');
      expect(after?.nextFireAt).toBe(firedAt + (timing.intervalMs ?? 60_000));
      h.clock.setTo(after!.nextFireAt!);
      await h.scheduler.tick();
      expect(await h.scheduler.listRuns(sch.id)).toHaveLength(2);
    } else {
      expect(after?.nextFireAt).toBeUndefined();
      if (!timing.manual) expect(after?.status).toBe('expired');
    }
  });

  it('create() 透传 preRunHook 配置', async () => {
    const h = makeHarness();
    const sch = await h.scheduler.create({
      ...baseInput,
      preRunHook: { command: 'python check.py', timeoutMs: 5000 },
    });
    expect(sch.preRunHook).toEqual({ command: 'python check.py', timeoutMs: 5000 });
    const plain = await h.scheduler.create({ ...baseInput });
    expect(plain.preRunHook).toBeUndefined();
  });
});

describe('Scheduler run heartbeat lease & zombie sweep', () => {
  function insertRunningRun(
    storage: InMemoryStorage,
    id: string,
    scheduleId: string,
    firedAt: number,
    heartbeatAt?: number,
  ): void {
    storage.runs.set(id, {
      id,
      scheduleId,
      firedAt,
      status: 'running',
      ...(heartbeatAt !== undefined ? { heartbeatAt } : {}),
    });
  }

  it('start() 只清心跳过期的僵尸;另一活实例心跳新鲜的 in-flight run 不动', async () => {
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    const a = makeHarness({ storage, clock });
    const sch = await a.scheduler.create({ ...baseInput, manual: true });
    const now = clock.now();
    insertRunningRun(storage, 'run-alive', sch.id, now - 300_000, now - 5_000);
    insertRunningRun(storage, 'run-dead', sch.id, now - 300_000, now - RUN_HEARTBEAT_STALE_MS - 1_000);
    insertRunningRun(storage, 'run-legacy', sch.id, now - RUN_HEARTBEAT_STALE_MS - 1_000);

    const b = makeHarness({ storage, clock });
    await b.scheduler.start();
    expect(storage.runs.get('run-alive')?.status).toBe('running');
    expect(storage.runs.get('run-dead')?.status).toBe('interrupted');
    expect(storage.runs.get('run-dead')?.errorMsg).toBe('app restarted');
    expect(storage.runs.get('run-legacy')?.status).toBe('interrupted');
    await b.scheduler.stop();
  });

  it('运行期清扫:暖场窗口后把心跳过期的行改写 interrupted 并广播 changed', async () => {
    const h = makeHarness();
    const sch = await h.scheduler.create({ ...baseInput, manual: true });
    await h.scheduler.start();
    const changedIds: string[] = [];
    h.scheduler.on('changed', (e: { scheduleId: string }) => changedIds.push(e.scheduleId));
    insertRunningRun(h.storage, 'run-dead', sch.id, h.clock.now(), h.clock.now());
    insertRunningRun(h.storage, 'run-old-version', sch.id, h.clock.now());
    h.clock.advance(25_000);
    await h.scheduler.tick();
    h.clock.advance(25_000);
    await h.scheduler.tick();
    expect(h.storage.runs.get('run-dead')?.status).toBe('running');
    h.clock.advance(25_000);
    await h.scheduler.tick();
    h.clock.advance(25_000);
    await h.scheduler.tick();
    expect(h.storage.runs.get('run-dead')?.status).toBe('interrupted');
    expect(h.storage.runs.get('run-old-version')?.status).toBe('running');
    expect(changedIds).toContain(sch.id);
    await h.scheduler.stop();
  });

  it('运行期清扫排除本进程 in-flight run(自家心跳停摆也不自伤)', async () => {
    let gate: (() => void) | undefined;
    const h = makeHarness({
      runnerImpl: async () => {
        await new Promise<void>((r) => {
          gate = r;
        });
        return { sessionId: 'sess-long' };
      },
    });
    const sch = await h.scheduler.create({ ...baseInput, manual: true });
    await h.scheduler.start();
    const p = h.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(gate).toBeDefined());
    for (let i = 0; i < 5; i++) {
      h.clock.advance(25_000);
      await h.scheduler.tick();
    }
    const runs = await h.storage.listRuns(sch.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('running');
    gate!();
    await p;
    expect((await h.storage.listRuns(sch.id))[0].status).toBe('success');
    await h.scheduler.stop();
  });

  it('挂起唤醒(tick 大缺口)后清扫延迟一个完整过期窗口再恢复', async () => {
    const h = makeHarness();
    const sch = await h.scheduler.create({ ...baseInput, manual: true });
    await h.scheduler.start();
    insertRunningRun(h.storage, 'run-dead', sch.id, h.clock.now(), h.clock.now());
    h.clock.advance(600_000);
    await h.scheduler.tick();
    expect(h.storage.runs.get('run-dead')?.status).toBe('running');
    h.clock.advance(25_000);
    await h.scheduler.tick();
    expect(h.storage.runs.get('run-dead')?.status).toBe('running');
    for (let i = 0; i < 3; i++) {
      h.clock.advance(25_000);
      await h.scheduler.tick();
    }
    expect(h.storage.runs.get('run-dead')?.status).toBe('interrupted');
    await h.scheduler.stop();
  });

  it('in-flight 期间周期续心跳;结束后定时器停止', async () => {
    vi.useFakeTimers();
    try {
      let gate: (() => void) | undefined;
      const h = makeHarness({
        runnerImpl: async () => {
          await new Promise<void>((r) => {
            gate = r;
          });
          return { sessionId: 'sess-hb' };
        },
      });
      const touchSpy = vi.spyOn(h.storage, 'touchRunHeartbeats');
      const sch = await h.scheduler.create({ ...baseInput, manual: true });
      const p = h.scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(gate).toBeDefined());
      const runId = (await h.storage.listRuns(sch.id))[0].id;
      const firedAt = (await h.storage.listRuns(sch.id))[0].firedAt;
      expect(h.storage.runs.get(runId)?.heartbeatAt).toBe(firedAt);
      h.clock.advance(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      expect(touchSpy).toHaveBeenCalledWith([runId], h.clock.now());
      expect(h.storage.runs.get(runId)?.heartbeatAt).toBe(h.clock.now());
      gate!();
      await p;
      const callsAfterDone = touchSpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS * 3);
      expect(touchSpy.mock.calls.length).toBe(callsAfterDone);
    } finally {
      vi.useRealTimers();
    }
  });

  async function advancePastSweep(h: Harness): Promise<void> {
    for (let i = 0; i < 4; i++) {
      h.clock.advance(25_000);
      await h.scheduler.tick();
    }
  }

  it('清扫崩溃认领的僵尸后,按 start() 归一语义恢复 nextFireAt', async () => {
    const h = makeHarness();
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
    await h.scheduler.start();
    await h.storage.update(sch.id, { nextFireAt: undefined });
    insertRunningRun(h.storage, 'run-claimed-dead', sch.id, h.clock.now(), h.clock.now());
    await advancePastSweep(h);
    expect(h.storage.runs.get('run-claimed-dead')?.status).toBe('interrupted');
    const after = await h.storage.get(sch.id);
    expect(after?.nextFireAt).toBe(sch.createdAt + 3_600_000);
    await h.scheduler.stop();
  });

  it('清扫后该 schedule 仍有 running 行(另一活实例在执行)→ 不抢排', async () => {
    const h = makeHarness();
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
    await h.scheduler.start();
    await h.storage.update(sch.id, { nextFireAt: undefined });
    insertRunningRun(h.storage, 'run-dead', sch.id, h.clock.now(), h.clock.now());
    insertRunningRun(h.storage, 'run-live', sch.id, h.clock.now(), h.clock.now() + 90_000);
    await advancePastSweep(h);
    expect(h.storage.runs.get('run-dead')?.status).toBe('interrupted');
    expect(h.storage.runs.get('run-live')?.status).toBe('running');
    expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();
    await h.scheduler.stop();
  });

  it('老版本 NULL 心跳残留:60s 窗口内放过,超过 RUN_LEGACY_STALE_MS 后运行期收掉', async () => {
    const h = makeHarness();
    const sch = await h.scheduler.create({ ...baseInput, manual: true });
    await h.scheduler.start();
    const bornAt = h.clock.now();
    insertRunningRun(h.storage, 'run-legacy-zombie', sch.id, bornAt);
    for (let i = 0; i < 4; i++) {
      h.clock.advance(25_000);
      await h.scheduler.tick();
    }
    expect(h.storage.runs.get('run-legacy-zombie')?.status).toBe('running');
    const target = bornAt + RUN_LEGACY_STALE_MS + 120_000;
    while (h.clock.now() < target) {
      h.clock.advance(25_000);
      await h.scheduler.tick();
    }
    expect(h.storage.runs.get('run-legacy-zombie')?.status).toBe('interrupted');
    await h.scheduler.stop();
  });

  it('活 run 被 10+ 条更新的终态行挤出 listRuns 窗口时,守卫仍能看见它、不误补排', async () => {
    const h = makeHarness();
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
    await h.scheduler.start();
    await h.storage.update(sch.id, { nextFireAt: undefined });
    const t0 = h.clock.now();
    insertRunningRun(h.storage, 'run-live-old', sch.id, t0 - 600_000, t0 + 90_000);
    for (let i = 0; i < 12; i++) {
      h.storage.runs.set(`run-done-${i}`, {
        id: `run-done-${i}`,
        scheduleId: sch.id,
        firedAt: t0 - 500_000 + i * 1_000,
        finishedAt: t0 - 499_000 + i * 1_000,
        status: 'success',
      });
    }
    insertRunningRun(h.storage, 'run-dead', sch.id, t0, t0);
    await advancePastSweep(h);
    expect(h.storage.runs.get('run-dead')?.status).toBe('interrupted');
    expect(h.storage.runs.get('run-live-old')?.status).toBe('running');
    expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();
    await h.scheduler.stop();
  });

  it('清扫 runNow 僵尸(排期未被认领置空)→ nextFireAt 原样不动', async () => {
    const h = makeHarness();
    const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
    await h.scheduler.start();
    const plannedNext = (await h.storage.get(sch.id))?.nextFireAt;
    expect(plannedNext).toBeDefined();
    insertRunningRun(h.storage, 'run-manual-dead', sch.id, h.clock.now(), h.clock.now());
    await advancePastSweep(h);
    expect(h.storage.runs.get('run-manual-dead')?.status).toBe('interrupted');
    expect((await h.storage.get(sch.id))?.nextFireAt).toBe(plannedNext);
    await h.scheduler.stop();
  });
});

describe('Scheduler concurrency gate(并发闸门)', () => {
  function makePendingRunner(): {
    impl: (s: Schedule, ctx: FireContext) => Promise<FireResult>;
    resolveNext: () => void;
    pendingCount: () => number;
  } {
    const pending: Array<() => void> = [];
    return {
      impl: (s: Schedule) =>
        new Promise<FireResult>((resolve) => {
          pending.push(() => resolve({ sessionId: `sess-${s.id}` }));
        }),
      resolveNext: () => {
        const r = pending.shift();
        if (r) r();
      },
      pendingCount: () => pending.length,
    };
  }

  it('in-flight 达上限时 tick 扣住到点任务;槽位释放后按等待最久优先接力', async () => {
    const runnerCtl = makePendingRunner();
    const h = makeHarness({ maxConcurrentRuns: 1, runnerImpl: runnerCtl.impl });
    const a = await h.scheduler.create({ ...baseInput, name: 'A' });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 10));
    const b = await h.scheduler.create({ ...baseInput, name: 'B' });
    expect(a.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 1, 0));
    expect(b.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 2, 0));

    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 2, 5));
    const tick1 = h.scheduler.tick();
    await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(1));
    expect(h.fireCalls[0].schedule.id).toBe(a.id);

    await h.scheduler.tick();
    expect(h.runner.fire).toHaveBeenCalledTimes(1);

    runnerCtl.resolveNext();
    await tick1;
    const tick2 = h.scheduler.tick();
    await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(2));
    expect(h.fireCalls[1].schedule.id).toBe(b.id);
    runnerCtl.resolveNext();
    await tick2;
  });

  it('未配置时默认上限 DEFAULT_MAX_CONCURRENT_RUNS,同 tick 只放行上限数量', async () => {
    const runnerCtl = makePendingRunner();
    const h = makeHarness({ runnerImpl: runnerCtl.impl });
    const total = DEFAULT_MAX_CONCURRENT_RUNS + 2;
    for (let i = 0; i < total; i++) {
      await h.scheduler.create({ ...baseInput, name: `S${i}` });
    }
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tick1 = h.scheduler.tick();
    await vi.waitFor(() =>
      expect(h.runner.fire).toHaveBeenCalledTimes(DEFAULT_MAX_CONCURRENT_RUNS),
    );
    await h.scheduler.tick();
    expect(h.runner.fire).toHaveBeenCalledTimes(DEFAULT_MAX_CONCURRENT_RUNS);
    for (let i = 0; i < DEFAULT_MAX_CONCURRENT_RUNS; i++) runnerCtl.resolveNext();
    await tick1;
    const tick2 = h.scheduler.tick();
    await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(total));
    runnerCtl.resolveNext();
    runnerCtl.resolveNext();
    await tick2;
  });

  it('runNow 不受闸门拦截(用户显式动作),但计入 in-flight 占用', async () => {
    const runnerCtl = makePendingRunner();
    const h = makeHarness({ maxConcurrentRuns: 1, runnerImpl: runnerCtl.impl });
    const a = await h.scheduler.create({ ...baseInput, name: 'A' });
    const b = await h.scheduler.create({ ...baseInput, name: 'B' });

    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tick1 = h.scheduler.tick();
    await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(1));
    expect(h.fireCalls[0].schedule.id).toBe(a.id);

    const runNowP = h.scheduler.runNow(b.id);
    await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(2));
    expect(h.fireCalls[1].schedule.id).toBe(b.id);

    runnerCtl.resolveNext();
    runnerCtl.resolveNext();
    await tick1;
    await runNowP;

    const tick2 = h.scheduler.tick();
    await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(3));
    expect(h.fireCalls[2].schedule.id).toBe(b.id);
    runnerCtl.resolveNext();
    await tick2;
  });

  it('runtime snapshot 精确列出 in-flight 来源和真实排队任务', async () => {
    const runnerCtl = makePendingRunner();
    const runtimeEvents: unknown[] = [];
    const info = vi.fn();
    const h = makeHarness({
      maxConcurrentRuns: 1,
      runnerImpl: runnerCtl.impl,
      logger: { info },
    });
    h.scheduler.on('runtime-state', (event) => runtimeEvents.push(event.snapshot));
    const a = await h.scheduler.create({ ...baseInput, name: 'A' });
    const b = await h.scheduler.create({
      ...baseInput,
      name: 'B',
      executionMode: 'script',
      workspaceKind: 'project',
      workingDir: '/repo',
      scriptConfig: { command: 'node task.mjs', capabilities: [] },
    });

    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const tick = h.scheduler.tick();
    await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(1));

    const snapshot = h.scheduler.getRuntimeSnapshot();
    expect(snapshot).toMatchObject({
      schedulerInstanceId: 'test-scheduler',
      processId: 1234,
      inFlight: 1,
      maxConcurrentRuns: 1,
    });
    expect(snapshot.inFlightRuns).toEqual([
      expect.objectContaining({
        scheduleId: a.id,
        scheduleName: 'A',
        source: 'automatic',
        executionMode: 'agent',
        slotWaitMs: 5_000,
        phase: 'running',
      }),
    ]);
    expect(snapshot.waitingSchedules).toEqual([
      { scheduleId: b.id, scheduleName: 'B', waitingSince: b.nextFireAt },
    ]);
    expect(info).toHaveBeenCalledWith(
      'scheduler: concurrency gate holding due fires',
      expect.objectContaining({
        schedulerInstanceId: 'test-scheduler',
        processId: 1234,
        inFlightRuns: [
          expect.objectContaining({ scheduleId: a.id, source: 'automatic', phase: 'claiming' }),
        ],
        gatedSchedules: [expect.objectContaining({ scheduleId: b.id, scheduleName: 'B' })],
      }),
    );
    expect(runtimeEvents.length).toBeGreaterThan(0);

    runnerCtl.resolveNext();
    await tick;
  });

  it('并发闸门状态不变持续拥塞 10 分钟仅输出首次与 5 分钟心跳（含 suppressedCount 且忽略进度/耗时漂移与行序重排）', async () => {
    const activeCtxs: FireContext[] = [];
    const resolvers: Array<() => void> = [];
    const pendingTicks: Array<Promise<void>> = [];
    const infoCalls: Array<[string, unknown]> = [];
    const receiverBoundLogger: Logger = {
      info(this: Logger, msg: string, meta?: unknown) {
        if (this !== receiverBoundLogger) throw new TypeError('logger.info lost receiver');
        infoCalls.push([msg, meta]);
      },
    };
    const h = makeHarness({
      maxConcurrentRuns: 1,
      logger: receiverBoundLogger,
      runnerImpl: (s, ctx) =>
        new Promise<FireResult>((resolve) => {
          activeCtxs.push(ctx);
          resolvers.push(() => resolve({ sessionId: `sess-${s.id}` }));
        }),
    });

    try {
      const a = await h.scheduler.create({ ...baseInput, name: 'A' });
      h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 0));
      pendingTicks.push(h.scheduler.tick());
      await vi.waitFor(() => expect(activeCtxs).toHaveLength(1));

      const b = await h.scheduler.create({ ...baseInput, name: 'B' });
      const c = await h.scheduler.create({ ...baseInput, name: 'C' });
      const congestionStart = Date.UTC(2026, 0, 1, 0, 2, 0);
      h.clock.setTo(congestionStart);

      const origListActive = h.storage.listActive.bind(h.storage);
      let reversedRowSyncExecuted = false;
      await h.scheduler.tick();
      for (let step = 1; step <= 20; step += 1) {
        const t = congestionStart + step * 30_000;
        h.clock.setTo(t);
        if (step === 2) {
          vi.spyOn(h.storage, 'listActive').mockImplementationOnce(async () => {
            reversedRowSyncExecuted = true;
            return (await origListActive()).reverse();
          });
        }
        activeCtxs[0]!.onProgress?.();
        await h.scheduler.tick();
        if (step === 1) {
          h.clock.setTo(t + 1_000);
          await h.scheduler.tick();
          h.clock.setTo(t + 2_000);
          await h.scheduler.tick();
        }
      }

      expect(reversedRowSyncExecuted).toBe(true);
      const gateLogs = infoCalls.filter(
        ([message]) => message === 'scheduler: concurrency gate holding due fires',
      );
      expect(gateLogs).toHaveLength(3);
      expect(gateLogs[0]![1]).toMatchObject({
        schedulerInstanceId: 'test-scheduler',
        processId: 1234,
        inFlight: 1,
        slotsInUse: 1,
        maxConcurrentRuns: 1,
        inFlightRuns: [expect.objectContaining({ scheduleId: a.id, phase: 'running' })],
        gatedSchedules: [
          expect.objectContaining({ scheduleId: b.id, scheduleName: 'B' }),
          expect.objectContaining({ scheduleId: c.id, scheduleName: 'C' }),
        ],
      });
      expect(gateLogs[0]![1]).not.toHaveProperty('suppressedCount');
      expect(gateLogs[1]![1]).toMatchObject({
        suppressedCount: 9,
        inFlightRuns: [expect.objectContaining({ scheduleId: a.id, phase: 'running' })],
        gatedSchedules: [
          expect.objectContaining({ scheduleId: b.id, scheduleName: 'B' }),
          expect.objectContaining({ scheduleId: c.id, scheduleName: 'C' }),
        ],
      });
      expect(gateLogs[2]![1]).toMatchObject({ suppressedCount: 9 });
    } finally {
      await h.scheduler.stop();
      while (resolvers.length > 0) resolvers.shift()?.();
      await Promise.allSettled(pendingTicks);
    }
  });

  it('拥塞期间阶段变化、新任务入队或旧任务顶替在 30s 节流窗后立即输出', async () => {
    const runnerCtl = makePendingRunner();
    const pendingTicks: Array<Promise<void>> = [];
    const info = vi.fn();
    const h = makeHarness({
      maxConcurrentRuns: 1,
      runnerImpl: runnerCtl.impl,
      logger: { info },
    });
    const gateLogs = () =>
      info.mock.calls.filter(
        ([message]) => message === 'scheduler: concurrency gate holding due fires',
      );

    try {
      const a = await h.scheduler.create({ ...baseInput, name: 'A' });
      const b = await h.scheduler.create({ ...baseInput, name: 'B' });
      const t0 = Date.UTC(2026, 0, 1, 0, 1, 0);
      h.clock.setTo(t0);

      const tick1 = h.scheduler.tick();
      pendingTicks.push(tick1);
      await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(1));
      expect(gateLogs()).toHaveLength(1);
      expect(gateLogs()[0]![1]).toMatchObject({
        inFlightRuns: [expect.objectContaining({ scheduleId: a.id, phase: 'claiming' })],
        gatedSchedules: [expect.objectContaining({ scheduleId: b.id })],
      });

      h.clock.setTo(t0 + 15_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(1);

      h.clock.setTo(t0 + 30_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(2);
      expect(gateLogs()[1]![1]).toMatchObject({
        inFlightRuns: [expect.objectContaining({ scheduleId: a.id, phase: 'running' })],
        gatedSchedules: [expect.objectContaining({ scheduleId: b.id })],
      });

      h.clock.setTo(t0 + 60_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(2);

      const c = await h.scheduler.create({ ...baseInput, name: 'C', intervalMs: 1_000 });
      h.clock.setTo(t0 + 90_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(3);
      expect(gateLogs()[2]![1]).toMatchObject({
        suppressedCount: 1,
        inFlightRuns: [expect.objectContaining({ scheduleId: a.id, phase: 'running' })],
        gatedSchedules: [
          expect.objectContaining({ scheduleId: b.id }),
          expect.objectContaining({ scheduleId: c.id }),
        ],
      });

      h.clock.setTo(t0 + 120_000);
      runnerCtl.resolveNext();
      await tick1;
      const tick2 = h.scheduler.tick();
      pendingTicks.push(tick2);
      await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(2));
      expect(gateLogs()).toHaveLength(4);
      expect(gateLogs()[3]![1]).toMatchObject({
        inFlightRuns: [expect.objectContaining({ scheduleId: b.id })],
        gatedSchedules: [expect.objectContaining({ scheduleId: c.id })],
      });
    } finally {
      await h.scheduler.stop();
      while (runnerCtl.pendingCount() > 0) runnerCtl.resolveNext();
      await Promise.allSettled(pendingTicks);
    }
  });

  it('拥塞解除后重入、stop 重启与时钟回拨均正确复位门控日志状态且保留 30s 防抖动保护', async () => {
    const runnerCtl = makePendingRunner();
    const pendingTicks: Array<Promise<void>> = [];
    const info = vi.fn();
    const h = makeHarness({
      maxConcurrentRuns: 1,
      runnerImpl: runnerCtl.impl,
      logger: { info },
    });
    const gateLogs = () =>
      info.mock.calls.filter(
        ([message]) => message === 'scheduler: concurrency gate holding due fires',
      );

    try {
      await h.scheduler.start();
      const a = await h.scheduler.create({ ...baseInput, name: 'A' });
      h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 0));
      const aTick = h.scheduler.tick();
      pendingTicks.push(aTick);
      await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(1));

      const b = await h.scheduler.create({ ...baseInput, name: 'B', intervalMs: 1_000 });
      const t0 = Date.UTC(2026, 0, 1, 0, 1, 10);
      h.clock.setTo(t0);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(1);

      h.clock.setTo(t0 + 30_000);
      await h.scheduler.pause(b.id);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(1);

      h.clock.setTo(t0 + 55_000);
      await h.scheduler.resume(b.id);
      h.clock.setTo(t0 + 60_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(2);
      expect(gateLogs()[1]![1]).not.toHaveProperty('suppressedCount');
      expect(gateLogs()[1]![1]).toMatchObject({
        inFlightRuns: [expect.objectContaining({ scheduleId: a.id, phase: 'running' })],
        gatedSchedules: [expect.objectContaining({ scheduleId: b.id })],
      });

      h.clock.setTo(t0 + 65_000);
      await h.scheduler.pause(b.id);
      await h.scheduler.tick();
      h.clock.setTo(t0 + 68_000);
      await h.scheduler.resume(b.id);
      h.clock.setTo(t0 + 70_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(2);

      h.clock.setTo(t0 + 90_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(3);
      h.clock.setTo(t0 + 120_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(3);
      runnerCtl.resolveNext();
      await aTick;
      h.clock.setTo(t0 + 125_000);
      const bTick = h.scheduler.tick();
      pendingTicks.push(bTick);
      await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(2));
      const c = await h.scheduler.create({ ...baseInput, name: 'C', intervalMs: 1_000 });
      h.clock.setTo(t0 + 130_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(4);
      expect(gateLogs()[3]![1]).not.toHaveProperty('suppressedCount');
      expect(gateLogs()[3]![1]).toMatchObject({
        inFlightRuns: [expect.objectContaining({ scheduleId: b.id, phase: 'running' })],
        gatedSchedules: [expect.objectContaining({ scheduleId: c.id })],
      });

      await h.scheduler.stop();
      runnerCtl.resolveNext();
      await bTick;
      await h.scheduler.pause(a.id);
      await h.scheduler.pause(b.id);
      await h.scheduler.pause(c.id);
      h.clock.setTo(t0 + 135_000);
      await h.scheduler.start();
      const d = await h.scheduler.create({ ...baseInput, name: 'D', intervalMs: 1_000 });
      const e = await h.scheduler.create({ ...baseInput, name: 'E', intervalMs: 1_000 });
      h.clock.setTo(t0 + 136_000);
      const restartTick = h.scheduler.tick();
      pendingTicks.push(restartTick);
      await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(3));
      expect(gateLogs()).toHaveLength(5);
      expect(gateLogs()[4]![1]).not.toHaveProperty('suppressedCount');
      expect(gateLogs()[4]![1]).toMatchObject({
        inFlightRuns: [expect.objectContaining({ scheduleId: d.id })],
        gatedSchedules: [expect.objectContaining({ scheduleId: e.id })],
      });

      h.clock.setTo(t0 + 166_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(6);
      h.clock.setTo(t0 + 150_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(7);
      h.clock.setTo(t0 + 160_000);
      await h.scheduler.tick();
      expect(gateLogs()).toHaveLength(7);
    } finally {
      await h.scheduler.stop();
      while (runnerCtl.pendingCount() > 0) runnerCtl.resolveNext();
      await Promise.allSettled(pendingTicks);
    }
  });

  it('runNow 合法超额时标明来源，完成终态仍配对释放', async () => {
    const info = vi.fn();
    const runnerCtl = makePendingRunner();
    const h = makeHarness({
      maxConcurrentRuns: 1,
      runnerImpl: runnerCtl.impl,
      logger: { info },
    });
    const a = await h.scheduler.create({ ...baseInput, name: 'A' });
    const b = await h.scheduler.create({ ...baseInput, name: 'B' });
    h.clock.setTo(Date.UTC(2026, 0, 1, 0, 1, 5));
    const automatic = h.scheduler.tick();
    await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(1));
    const manual = h.scheduler.runNow(b.id);
    await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(2));

    expect(h.scheduler.getRuntimeSnapshot().inFlightRuns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scheduleId: a.id, source: 'automatic' }),
        expect.objectContaining({ scheduleId: b.id, source: 'run-now' }),
      ]),
    );
    expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(2);

    runnerCtl.resolveNext();
    runnerCtl.resolveNext();
    await automatic;
    await manual;
    expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(0);
    expect(info.mock.calls.filter(([message]) => message === 'scheduler: in-flight run registered')).toHaveLength(2);
    expect(info.mock.calls.filter(([message]) => message === 'scheduler: in-flight run released')).toHaveLength(2);
  });

  it('stop 立即清空结构化占用，迟到 finally 不会把计数减成负数', async () => {
    const runnerCtl = makePendingRunner();
    const h = makeHarness({ runnerImpl: runnerCtl.impl });
    const schedule = await h.scheduler.create({ ...baseInput });
    const run = h.scheduler.runNow(schedule.id);
    await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(1));
    expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(1);

    await h.scheduler.stop();
    expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(0);
    runnerCtl.resolveNext();
    await run;
    expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(0);
  });

  it('runner 抛错时也释放结构化占用', async () => {
    const info = vi.fn();
    const h = makeHarness({
      runnerImpl: async () => {
        throw new Error('runner exploded');
      },
      logger: { info },
    });
    const schedule = await h.scheduler.create({ ...baseInput });

    await expect(h.scheduler.runNow(schedule.id)).resolves.toEqual({ runId: expect.any(String) });
    expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(0);
    expect(info.mock.calls.filter(([message]) => message === 'scheduler: in-flight run registered')).toHaveLength(1);
    expect(info.mock.calls.filter(([message]) => message === 'scheduler: in-flight run released')).toHaveLength(1);
  });
});

describe('Scheduler: 排队不占槽与卡死守卫', () => {
  it("排队中的 run 不占并发槽,闸门照常放行新触发", async () => {
    const queued: FireContext[] = [];
    const h = makeHarness({
      maxConcurrentRuns: 2,
      runnerImpl: (_s, ctx) =>
        new Promise<FireResult>(() => {
          ctx.onQueueWaitStart?.();
          queued.push(ctx);
        }),
    });
    const a = await h.scheduler.create({ ...baseInput, manual: true });
    const b = await h.scheduler.create({ ...baseInput, manual: true });
    void h.scheduler.runNow(a.id);
    void h.scheduler.runNow(b.id);
    await vi.waitFor(() => expect(queued).toHaveLength(2));

    const snap = h.scheduler.getRuntimeSnapshot();
    expect(snap.inFlight).toBe(2);
    expect(snap.slotsInUse).toBe(0);
    expect(snap.inFlightRuns.every((r) => r.phase === 'queued')).toBe(true);

    const c = await h.scheduler.create({ ...baseInput });
    const d = await h.scheduler.create({ ...baseInput });
    h.clock.advance(60_000);
    void h.scheduler.tick();
    await vi.waitFor(() => expect(queued).toHaveLength(4));
    expect(h.fireCalls.map((call) => call.schedule.id)).toContain(c.id);
    expect(h.fireCalls.map((call) => call.schedule.id)).toContain(d.id);
    await h.scheduler.stop();
  });

  it('离开排队等待后重新占槽(不过闸门、不阻塞)', async () => {
    let ctxRef: FireContext | undefined;
    const h = makeHarness({
      maxConcurrentRuns: 1,
      runnerImpl: (_s, ctx) =>
        new Promise<FireResult>(() => {
          ctx.onQueueWaitStart?.();
          ctxRef = ctx;
        }),
    });
    const sch = await h.scheduler.create({ ...baseInput, manual: true });
    void h.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(ctxRef).toBeDefined());
    expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0);

    expect(ctxRef!.endQueueWait?.(true)).toBe(true);
    const snap = h.scheduler.getRuntimeSnapshot();
    expect(snap.slotsInUse).toBe(1);
    expect(snap.inFlightRuns[0]?.phase).toBe('running');
    await h.scheduler.stop();
  });

  it('全部 in-flight 都在排队时,心跳仍然续期(否则被僵尸清扫误标 interrupted)', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctx.onQueueWaitStart?.();
          }),
      });
      const touchSpy = vi.spyOn(h.storage, 'touchRunHeartbeats');
      const sch = await h.scheduler.create({ ...baseInput, manual: true });
      void h.scheduler.runNow(sch.id);
      await vi.waitFor(() =>
        expect(h.scheduler.getRuntimeSnapshot().inFlightRuns[0]?.phase).toBe('queued'),
      );
      const runId = (await h.storage.listRuns(sch.id))[0].id;
      h.clock.advance(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      expect(touchSpy).toHaveBeenCalledWith([runId], h.clock.now());
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('无进展超阈值 → abort;宽限内仍不 settle → 强制收回槽位、run 记 failed、重排下次触发', async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.fn();
      const error = vi.fn();
      let sawAbort = false;
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        logger: { warn, error },
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctx.signal.addEventListener('abort', () => {
              sawAbort = true;
            });
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      const runId = (await h.storage.listRuns(sch.id))[0].id;
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      expect(sawAbort).toBe(true);
      expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1);

      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(0);
      const run = h.storage.runs.get(runId);
      expect(run?.status).toBe('failed');
      expect(run?.errorMsg).toMatch(/stalled/);
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeDefined();
      expect(error).toHaveBeenCalledWith(
        'scheduler: force-releasing stalled run slot (runner never settled)',
        expect.anything(),
      );
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('有进展信号时不触发卡死守卫(判无反馈而非总时长)', async () => {
    vi.useFakeTimers();
    try {
      let sawAbort = false;
      let ctxRef: FireContext | undefined;
      const h = makeHarness({
        runStallMs: 60_000,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctxRef = ctx;
            ctx.signal.addEventListener('abort', () => {
              sawAbort = true;
            });
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, manual: true });
      void h.scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(ctxRef).toBeDefined());
      for (let i = 0; i < 6; i++) {
        h.clock.advance(30_000);
        ctxRef!.onProgress?.();
        await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      }
      expect(sawAbort).toBe(false);
      expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1);
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('排队中的 run 不被卡死守卫判定(等忙会话是正常状态)', async () => {
    vi.useFakeTimers();
    try {
      let sawAbort = false;
      const h = makeHarness({
        runStallMs: 60_000,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctx.signal.addEventListener('abort', () => {
              sawAbort = true;
            });
            ctx.onQueueWaitStart?.();
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, manual: true });
      void h.scheduler.runNow(sch.id);
      await vi.waitFor(() =>
        expect(h.scheduler.getRuntimeSnapshot().inFlightRuns[0]?.phase).toBe('queued'),
      );
      h.clock.advance(600_000);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS * 2);
      expect(sawAbort).toBe(false);
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('强制收口后迟到的 settle 不覆写已呈现的 failed', async () => {
    vi.useFakeTimers();
    try {
      let release: ((r: FireResult) => void) | undefined;
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: () =>
          new Promise<FireResult>((resolve) => {
            release = resolve;
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, manual: true });
      const p = h.scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(release).toBeDefined());
      const runId = (await h.storage.listRuns(sch.id))[0].id;
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.storage.runs.get(runId)?.status).toBe('failed'));
      const finishedAt = h.storage.runs.get(runId)?.finishedAt;

      release!({ sessionId: 'sess-late' });
      await p;
      const run = h.storage.runs.get(runId);
      expect(run?.status).toBe('failed');
      expect(run?.finishedAt).toBe(finishedAt);
      expect(run?.sessionId).toBeUndefined();
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('守卫 abort 被 runner 响应时:记 failed(不是 aborted)且照常重排 nextFireAt', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => {
              reject(new Error('aborted by signal'));
            });
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      const runId = (await h.storage.listRuns(sch.id))[0].id;
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.storage.runs.get(runId)?.status).not.toBe('running'));

      const run = h.storage.runs.get(runId);
      expect(run?.status).toBe('failed');
      expect(run?.errorMsg).toMatch(/stall guard/);
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeDefined();
      expect((await h.storage.get(sch.id))?.status).toBe('active');
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('用户 pause/delete 的 abort 仍记 aborted 且不重排(不被守卫改动波及)', async () => {
    let ctxRef: FireContext | undefined;
    const h = makeHarness({
      runnerImpl: (_s, ctx) =>
        new Promise<FireResult>((_resolve, reject) => {
          ctxRef = ctx;
          ctx.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    const sch = await h.scheduler.create({ ...baseInput, manual: true });
    const p = h.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(ctxRef).toBeDefined());
    const runId = (await h.storage.listRuns(sch.id))[0].id;
    await h.scheduler.pause(sch.id);
    await p;
    expect(h.storage.runs.get(runId)?.status).toBe('aborted');
    expect(h.storage.runs.get(runId)?.errorMsg).toMatch(/cancelled by user/);
  });

  it('stop() 之后迟到的 settle 仍不覆写被强制收口的 run', async () => {
    vi.useFakeTimers();
    try {
      let release: ((r: FireResult) => void) | undefined;
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: () =>
          new Promise<FireResult>((resolve) => {
            release = resolve;
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, manual: true });
      const p = h.scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(release).toBeDefined());
      const runId = (await h.storage.listRuns(sch.id))[0].id;
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.storage.runs.get(runId)?.status).toBe('failed'));

      await h.scheduler.stop();
      release!({ sessionId: 'sess-late-after-stop' });
      await p;

      expect(h.storage.runs.get(runId)?.status).toBe('failed');
      expect(h.storage.runs.get(runId)?.sessionId).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('强制收口时同 schedule 还有 runNow 在跑,也要恢复排期', async () => {
    vi.useFakeTimers();
    try {
      const gates: Array<(r: FireResult) => void> = [];
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: () =>
          new Promise<FireResult>((resolve) => {
            gates.push(resolve);
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      const manual = h.scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(gates).toHaveLength(2));
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);

      await vi.waitFor(async () =>
        expect((await h.storage.get(sch.id))?.nextFireAt).toBeDefined(),
      );
      gates[1]!({ sessionId: 'sess-manual' });
      await manual;
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('强制收口经 notifyForcedFailure 出口投通知', async () => {
    vi.useFakeTimers();
    try {
      const notified: Array<{ scheduleId: string; runId: string; errorMsg: string }> = [];
      const storage = new InMemoryStorage();
      const clock = new FakeClock();
      const scheduler = new Scheduler({
        storage,
        runner: { fire: () => new Promise<FireResult>(() => {}) },
        clock,
        generateId: makeIdGen(),
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        notifyForcedFailure: (input) => {
          notified.push(input);
        },
        instanceId: 'test-notify',
      });
      const sch = await scheduler.create({ ...baseInput, manual: true });
      void scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(notified).toHaveLength(1));
      expect(notified[0]!.scheduleId).toBe(sch.id);
      expect(notified[0]!.errorMsg).toMatch(/stalled/);
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('终态落库失败时不广播 failed(避免 UI 与 DB 分叉)', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: () => new Promise<FireResult>(() => {}),
      });
      const failedEvents: unknown[] = [];
      h.scheduler.on('failed', (e) => failedEvents.push(e));
      const sch = await h.scheduler.create({ ...baseInput, manual: true });
      void h.scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      vi.spyOn(h.storage, 'updateRun').mockRejectedValue(new Error('disk on fire'));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect(failedEvents).toHaveLength(0);
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('script 模式不参与卡死守卫(静默长跑是它的正常形态)', async () => {
    vi.useFakeTimers();
    try {
      let sawAbort = false;
      const h = makeHarness({
        runStallMs: 60_000,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctx.signal.addEventListener('abort', () => {
              sawAbort = true;
            });
          }),
      });
      const sch = await h.scheduler.create({
        ...baseInput,
        manual: true,
        prompt: '',
        executionMode: 'script',
        workspaceKind: 'project',
        workingDir: '/repo',
        scriptConfig: { command: 'node long-sync.mjs', capabilities: [] },
      });
      void h.scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(24 * 3_600_000);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS * 2);
      expect(sawAbort).toBe(false);
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('排队 run 恢复派发时要不到槽 → endQueueWait(true) 返回 false,峰值严格不超上限', async () => {
    const ctxs: FireContext[] = [];
    const h = makeHarness({
      maxConcurrentRuns: 2,
      runnerImpl: (_s, ctx) =>
        new Promise<FireResult>(() => {
          ctxs.push(ctx);
        }),
    });
    const a = await h.scheduler.create({ ...baseInput, manual: true });
    const b = await h.scheduler.create({ ...baseInput, manual: true });
    void h.scheduler.runNow(a.id);
    void h.scheduler.runNow(b.id);
    await vi.waitFor(() => expect(ctxs).toHaveLength(2));

    for (const ctx of ctxs) ctx.onQueueWaitStart?.();
    expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0);

    const c = await h.scheduler.create({ ...baseInput });
    const d = await h.scheduler.create({ ...baseInput });
    h.clock.advance(60_000);
    void h.scheduler.tick();
    await vi.waitFor(() => expect(ctxs).toHaveLength(4));
    expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(2);
    void c;
    void d;

    expect(ctxs[0]!.endQueueWait?.(true)).toBe(false);
    expect(ctxs[1]!.endQueueWait?.(true)).toBe(false);
    expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(2);

    expect(ctxs[0]!.endQueueWait?.(false)).toBe(true);
    expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(2);
    expect(
      h.scheduler.getRuntimeSnapshot().inFlightRuns.filter((r) => r.phase === 'cancelling'),
    ).toHaveLength(1);
    await h.scheduler.stop();
  });

  it('守卫 abort 被 runner 响应时不重复投通知(runner 自己已投过)', async () => {
    vi.useFakeTimers();
    try {
      const notified: unknown[] = [];
      const storage = new InMemoryStorage();
      const clock = new FakeClock();
      const scheduler = new Scheduler({
        storage,
        runner: {
          fire: (_s, ctx) =>
            new Promise<FireResult>((_resolve, reject) => {
              ctx.signal.addEventListener('abort', () => {
                ctx.onRunnerNotified?.('failure');
                reject(new Error('aborted by signal'));
              });
            }),
        },
        clock,
        generateId: makeIdGen(),
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        notifyForcedFailure: (input) => {
          notified.push(input);
        },
        instanceId: 'test-no-dup-notify',
      });
      const sch = await scheduler.create({ ...baseInput, manual: true });
      const p = scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      const runId = (await storage.listRuns(sch.id))[0].id;

      clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await p;

      expect(storage.runs.get(runId)?.status).toBe('failed');
      expect(notified).toHaveLength(0);
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('守卫 abort 落在 runner 投通知之前时补发失败通知', async () => {
    vi.useFakeTimers();
    try {
      const notified: { scheduleId: string; runId: string; errorMsg: string }[] = [];
      const storage = new InMemoryStorage();
      const clock = new FakeClock();
      const scheduler = new Scheduler({
        storage,
        runner: {
          fire: (_s, ctx) =>
            new Promise<FireResult>((_resolve, reject) => {
              ctx.signal.addEventListener('abort', () =>
                reject(new Error('aborted while creating the session')),
              );
            }),
        },
        clock,
        generateId: makeIdGen(),
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        notifyForcedFailure: (input) => {
          notified.push(input);
        },
        instanceId: 'test-notify-unnotified-stall',
      });
      const sch = await scheduler.create({ ...baseInput, manual: true });
      const p = scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      const runId = (await storage.listRuns(sch.id))[0].id;

      clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await p;

      expect(storage.runs.get(runId)?.status).toBe('failed');
      expect(notified).toHaveLength(1);
      expect(notified[0]).toMatchObject({ scheduleId: sch.id, runId });
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('终态落库卡死时保持追踪:controller 缺席不等于这条 fire 结束了', async () => {
    vi.useFakeTimers();
    try {
      const notified: unknown[] = [];
      const storage = new InMemoryStorage();
      const clock = new FakeClock();
      let releaseUpdateRun: (() => void) | null = null;
      const realUpdateRun = storage.updateRun.bind(storage);
      storage.updateRun = (id: string, patch: Partial<ScheduleRun>) =>
        new Promise<ScheduleRun | null>((resolve) => {
          releaseUpdateRun = () => resolve(realUpdateRun(id, patch));
        });
      const scheduler = new Scheduler({
        storage,
        runner: { fire: async (s) => ({ sessionId: `sess-${s.id}` }) },
        clock,
        generateId: makeIdGen(),
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        notifyForcedFailure: (input) => {
          notified.push(input);
        },
        instanceId: 'test-finalizing-stall',
      });
      const sch = await scheduler.create({ ...baseInput, manual: true });
      const p = scheduler.runNow(sch.id);
      const runId = await vi.waitFor(async () => {
        const runs = await storage.listRuns(sch.id);
        expect(releaseUpdateRun).not.toBeNull();
        return runs[0].id;
      });
      expect(scheduler.getRuntimeSnapshot().inFlightRuns[0]?.phase).toBe('finalizing');

      clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);

      expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(1);
      expect(scheduler.getRuntimeSnapshot().inFlightRuns).toHaveLength(1);
      expect(notified).toHaveLength(0);

      releaseUpdateRun!();
      await p;
      expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(0);
      expect(storage.runs.get(runId)?.status).toBe('success');
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('第一拍心跳之前就睡下去,醒来同样不判卡死', async () => {
    vi.useFakeTimers();
    try {
      let sawAbort = false;
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        suspendGapMs: 30_000,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctx.signal.addEventListener('abort', () => { sawAbort = true; });
          }),
      });
      await h.scheduler.create({ ...baseInput, intervalMs: 24 * 3_600_000 });
      h.clock.advance(24 * 3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      h.clock.advance(8 * 3_600_000);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      expect(sawAbort).toBe(false);
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('系统挂起(合盖睡眠)醒来后不把睡着的时间当成无反馈', async () => {
    vi.useFakeTimers();
    try {
      let sawAbort = false;
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        suspendGapMs: 30_000,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctx.signal.addEventListener('abort', () => { sawAbort = true; });
          }),
      });
      await h.scheduler.create({ ...baseInput, intervalMs: 24 * 3_600_000 });
      h.clock.advance(24 * 3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      h.clock.advance(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      expect(sawAbort).toBe(false);

      h.clock.advance(8 * 3_600_000);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      expect(sawAbort).toBe(false);

      h.clock.advance(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      expect(sawAbort).toBe(false);
      for (let i = 0; i < 4; i++) {
        h.clock.advance(RUN_HEARTBEAT_INTERVAL_MS);
        await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      }
      expect(sawAbort).toBe(true);
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('无系统休眠的大时钟跳变记为 event-loop-stall 告警并仍吸收进卡死计时', async () => {
    vi.useFakeTimers();
    try {
      let sawAbort = false;
      const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        suspendGapMs: 30_000,
        didSystemSuspendSince: () => false,
        logger,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctx.signal.addEventListener('abort', () => { sawAbort = true; });
          }),
      });
      await h.scheduler.create({ ...baseInput, intervalMs: 24 * 3_600_000 });
      h.clock.advance(24 * 3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      h.clock.advance(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(60_000);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);

      expect(sawAbort).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(
        'scheduler: absorbed event-loop stall gap into stall accounting',
        { stage: 'stall-accounting', reason: 'event-loop-stall' },
      );
      expect(logger.info).not.toHaveBeenCalledWith(
        'scheduler: absorbed system-suspend gap into stall accounting',
        expect.anything(),
      );
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      signal: '宿主未接入休眠观测',
      didSystemSuspendSince: undefined,
      level: 'info',
      message: 'scheduler: absorbed unobserved gap into stall accounting',
      cause: 'unobserved',
    },
    {
      signal: '休眠观测返回未知',
      didSystemSuspendSince: () => undefined,
      level: 'info',
      message: 'scheduler: absorbed unobserved gap into stall accounting',
      cause: 'unobserved',
    },
    {
      signal: '已确认系统休眠',
      didSystemSuspendSince: () => true,
      level: 'info',
      message: 'scheduler: absorbed system-suspend gap into stall accounting',
      cause: 'system-suspend',
    },
    {
      signal: '已确认未休眠',
      didSystemSuspendSince: () => false,
      level: 'warn',
      message: 'scheduler: absorbed event-loop stall gap into stall accounting',
      cause: 'event-loop-stall',
    },
  ] as const)('$signal 的心跳大间隔只记为 $cause,吸收量和卡死判定不随信号变化', async ({ didSystemSuspendSince, level, message, cause }) => {
    vi.useFakeTimers();
    try {
      let sawAbort = false;
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const probe = didSystemSuspendSince ? vi.fn(didSystemSuspendSince) : undefined;
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        suspendGapMs: 30_000,
        didSystemSuspendSince: probe,
        logger,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctx.signal.addEventListener('abort', () => { sawAbort = true; });
          }),
      });
      await h.scheduler.create({ ...baseInput, intervalMs: 24 * 3_600_000 });
      h.clock.advance(24 * 3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      h.clock.advance(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      const lastHeartbeatAt = h.clock.now();
      h.clock.advance(49 * 60_000);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);

      const gapLogs = (['info', 'warn'] as const).flatMap(logLevel =>
        logger[logLevel].mock.calls
          .filter(([text]) => /absorbed .* gap into stall accounting/.test(String(text)))
          .map(([text, meta]) => ({ level: logLevel, message: text, meta })));
      expect(gapLogs).toEqual([{
        level,
        message,
        meta: { stage: 'stall-accounting', reason: cause },
      }]);
      if (probe) expect(probe.mock.calls).toEqual([[lastHeartbeatAt]]);
      expect(sawAbort).toBe(false);

      let heartbeatsUntilAbort = 0;
      while (!sawAbort && heartbeatsUntilAbort < 20) {
        h.clock.advance(RUN_HEARTBEAT_INTERVAL_MS);
        await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
        heartbeatsUntilAbort += 1;
      }
      expect(heartbeatsUntilAbort).toBe(2);
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('终态落库抛错不吞掉排期恢复', async () => {
    vi.useFakeTimers();
    try {
      const storage = new InMemoryStorage();
      storage.updateRun = () => Promise.reject(new Error('database is locked'));
      const h = makeHarness({
        storage,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(new Error('aborted by signal')));
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);

      await vi.waitFor(async () =>
        expect((await h.storage.get(sch.id))?.nextFireAt).toBeDefined(),
      );
      expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0);
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('补排本身失败时挂进重试队列,后续 tick 就地修好(不停摆到重启)', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: () => new Promise<FireResult>(() => {}),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      const realUpdate = h.storage.update.bind(h.storage);
      let failNextReplanWrite = true;
      h.storage.update = (id: string, patch: Partial<Schedule>) => {
        if (failNextReplanWrite && patch.nextFireAt !== undefined) {
          failNextReplanWrite = false;
          return Promise.reject(new Error('database is locked'));
        }
        return realUpdate(id, patch);
      };

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);

      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();
      expect((await h.storage.get(sch.id))?.status).toBe('active');

      await h.scheduler.tick();
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeDefined();
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('重试发现别的路径已补好排期:凭据必须摘除,不能永久上膛', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: () => new Promise<FireResult>(() => {}),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      const realUpdate = h.storage.update.bind(h.storage);
      let failNextReplanWrite = true;
      h.storage.update = (id: string, patch: Partial<Schedule>) => {
        if (failNextReplanWrite && patch.nextFireAt !== undefined) {
          failNextReplanWrite = false;
          return Promise.reject(new Error('database is locked'));
        }
        return realUpdate(id, patch);
      };

      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));

      const repairedAt = h.clock.now() + 3_600_000;
      await h.storage.update(sch.id, { nextFireAt: repairedAt });
      await h.scheduler.tick();
      expect((await h.storage.get(sch.id))?.nextFireAt).toBe(repairedAt);

      h.clock.advance(3_600_001);
      await h.storage.update(sch.id, { nextFireAt: undefined });
      await h.scheduler.tick();
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('强制收口一次性任务:过期而不是又排一次', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: () => new Promise<FireResult>(() => {}),
      });
      const sch = await h.scheduler.create({ ...baseInput, recurring: false });
      h.clock.advance(60_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      const runId = (await h.storage.listRuns(sch.id))[0].id;

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.storage.runs.get(runId)?.status).toBe('failed'));

      const row = await h.storage.get(sch.id);
      expect(row?.status).toBe('expired');
      expect(row?.nextFireAt).toBeUndefined();
      expect(row?.lastFiredAt).toBeDefined();
      expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0);
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('强制收口的终态落库失败时仍要投失败通知', async () => {
    vi.useFakeTimers();
    try {
      const notified: unknown[] = [];
      const storage = new InMemoryStorage();
      storage.updateRun = () => Promise.resolve(null);
      const clock = new FakeClock();
      const scheduler = new Scheduler({
        storage,
        runner: { fire: () => new Promise<FireResult>(() => {}) },
        clock,
        generateId: makeIdGen(),
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        notifyForcedFailure: (input) => {
          notified.push(input);
        },
        instanceId: 'test-notify-on-persist-fail',
      });
      const sch = await scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      clock.advance(3_600_000);
      void scheduler.tick();
      await vi.waitFor(() => expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);

      await vi.waitFor(() => expect(notified).toHaveLength(1));
      expect((await storage.get(sch.id))?.nextFireAt).toBeDefined();
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('守卫 abort 被响应后终态落库抛错:通知不被外层 catch 一起吞掉', async () => {
    vi.useFakeTimers();
    try {
      const notified: { scheduleId: string; runId: string; errorMsg: string }[] = [];
      const storage = new InMemoryStorage();
      storage.updateRun = () => Promise.reject(new Error('database is locked'));
      const clock = new FakeClock();
      const scheduler = new Scheduler({
        storage,
        runner: {
          fire: (_s, ctx) =>
            new Promise<FireResult>((_resolve, reject) => {
              ctx.signal.addEventListener('abort', () =>
                reject(new Error('aborted while creating the session')),
              );
            }),
        },
        clock,
        generateId: makeIdGen(),
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        notifyForcedFailure: (input) => {
          notified.push(input);
        },
        instanceId: 'test-notify-when-terminal-write-throws',
      });
      const sch = await scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      clock.advance(3_600_000);
      void scheduler.tick();
      await vi.waitFor(() => expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);

      await vi.waitFor(() => expect(notified).toHaveLength(1));
      expect(notified[0]?.scheduleId).toBe(sch.id);
      expect((await storage.get(sch.id))?.nextFireAt).toBeDefined();
      expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(0);
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('runNow 守卫 abort:落库抛错照旧向调用方冒泡,但通知已经投出', async () => {
    vi.useFakeTimers();
    try {
      const notified: { scheduleId: string; runId: string; errorMsg: string }[] = [];
      const storage = new InMemoryStorage();
      storage.updateRun = () => Promise.reject(new Error('database is locked'));
      const clock = new FakeClock();
      const scheduler = new Scheduler({
        storage,
        runner: {
          fire: (_s, ctx) =>
            new Promise<FireResult>((_resolve, reject) => {
              ctx.signal.addEventListener('abort', () =>
                reject(new Error('aborted while creating the session')),
              );
            }),
        },
        clock,
        generateId: makeIdGen(),
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        notifyForcedFailure: (input) => {
          notified.push(input);
        },
        instanceId: 'test-runnow-notify-when-write-throws',
      });
      const sch = await scheduler.create({ ...baseInput, manual: true });
      const settled = scheduler.runNow(sch.id).then(
        () => null,
        (err: unknown) => err,
      );
      await vi.waitFor(() => expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);

      expect(String(await settled)).toMatch(/database is locked/);
      expect(notified).toHaveLength(1);
      expect(notified[0]?.runId).toBeDefined();
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('强制收口已投通知后,迟到 settle 的 runner 不再重复投', async () => {
    vi.useFakeTimers();
    try {
      const notified: unknown[] = [];
      const storage = new InMemoryStorage();
      const clock = new FakeClock();
      let settleRunner: (() => void) | null = null;
      let abandonedSeenByRunner: boolean | null = null;
      const scheduler = new Scheduler({
        storage,
        runner: {
          fire: (_s, ctx) =>
            new Promise<FireResult>((resolve) => {
              settleRunner = () => {
                abandonedSeenByRunner = scheduler.isRunAbandoned(ctx.runId);
                resolve({ sessionId: 'sess-late' });
              };
            }),
        },
        clock,
        generateId: makeIdGen(),
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        notifyForcedFailure: (input) => {
          notified.push(input);
        },
        instanceId: 'test-no-late-dup-notify',
      });
      const sch = await scheduler.create({ ...baseInput, manual: true });
      const p = scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(notified).toHaveLength(1));

      settleRunner!();
      await p;
      expect(abandonedSeenByRunner).toBe(true);
      expect(notified).toHaveLength(1);
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('收口期间迟到的 settle 不得替强制收口删掉 attempt', async () => {
    vi.useFakeTimers();
    try {
      const errorLogs: string[] = [];
      const logger = {
        debug() {}, info() {}, warn() {},
        error(msg: string) { errorLogs.push(msg); },
      } as unknown as Logger;
      const storage = new InMemoryStorage();
      let releaseUpdateRun: (() => void) | null = null;
      const realUpdateRun = storage.updateRun.bind(storage);
      storage.updateRun = (id: string, patch: Partial<ScheduleRun>) =>
        new Promise<ScheduleRun | null>((resolve) => {
          releaseUpdateRun = () => resolve(realUpdateRun(id, patch));
        });
      let settleRunner: (() => void) | null = null;
      const h = makeHarness({
        storage,
        logger,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: () =>
          new Promise<FireResult>((resolve) => {
            settleRunner = () => resolve({ sessionId: 'sess-late' });
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(releaseUpdateRun).not.toBeNull());
      expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1);

      settleRunner!();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1);
      expect(h.scheduler.getRuntimeSnapshot().inFlightRuns).toHaveLength(1);
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      expect(errorLogs.filter((m) => m.includes('storage await appears wedged'))).toHaveLength(1);

      releaseUpdateRun!();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeDefined();
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('强制收口自己的落库卡住时也保持追踪', async () => {
    vi.useFakeTimers();
    try {
      const errorLogs: string[] = [];
      const logger = {
        debug() {}, info() {}, warn() {},
        error(msg: string) { errorLogs.push(msg); },
      } as unknown as Logger;
      const storage = new InMemoryStorage();
      let releaseUpdateRun: (() => void) | null = null;
      const realUpdateRun = storage.updateRun.bind(storage);
      storage.updateRun = (id: string, patch: Partial<ScheduleRun>) =>
        new Promise<ScheduleRun | null>((resolve) => {
          releaseUpdateRun = () => resolve(realUpdateRun(id, patch));
        });
      const h = makeHarness({
        storage,
        logger,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: () => new Promise<FireResult>(() => {}),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(releaseUpdateRun).not.toBeNull());

      expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1);
      expect(h.scheduler.getRuntimeSnapshot().inFlightRuns[0]?.phase).toBe('finalizing');

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      expect(errorLogs.filter((m) => m.includes('storage await appears wedged'))).toHaveLength(1);

      releaseUpdateRun!();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeDefined();
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('守卫 abort 被响应后的正常落库不报存储卡死', async () => {
    vi.useFakeTimers();
    try {
      const errorLogs: string[] = [];
      const logger = {
        debug() {}, info() {}, warn() {},
        error(msg: string) { errorLogs.push(msg); },
      } as unknown as Logger;
      const storage = new InMemoryStorage();
      let releaseUpdateRun: (() => void) | null = null;
      const realUpdateRun = storage.updateRun.bind(storage);
      storage.updateRun = (id: string, patch: Partial<ScheduleRun>) =>
        new Promise<ScheduleRun | null>((resolve) => {
          releaseUpdateRun = () => resolve(realUpdateRun(id, patch));
        });
      const h = makeHarness({
        storage,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        logger,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(new Error('aborted by signal')));
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      const runId = (await h.storage.listRuns(sch.id))[0].id;

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => {
        expect(h.scheduler.getRuntimeSnapshot().inFlightRuns[0]?.phase).toBe('finalizing');
        expect(releaseUpdateRun).not.toBeNull();
      });

      h.clock.advance(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      expect(errorLogs.filter((m) => m.includes('storage await appears wedged'))).toHaveLength(0);

      releaseUpdateRun!();
      await vi.waitFor(() => expect(h.storage.runs.get(runId)?.status).toBe('failed'));
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('强制收口一条手动 run 时不替自动 claim 补排', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: () => new Promise<FireResult>(() => {}),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      await h.storage.update(sch.id, { nextFireAt: undefined });

      const p = h.scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      const runId = (await h.storage.listRuns(sch.id))[0].id;

      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);

      await vi.waitFor(() => expect(h.storage.runs.get(runId)?.status).toBe('failed'));
      expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0);
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeUndefined();
      void p;
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('前置 await 卡死时保持追踪:不删 attempt、不强制收口', async () => {
    vi.useFakeTimers();
    try {
      const notified: unknown[] = [];
      const storage = new InMemoryStorage();
      const clock = new FakeClock();
      let releaseInsert: (() => void) | null = null;
      const realInsertRun = storage.insertRun.bind(storage);
      storage.insertRun = (run: ScheduleRun) =>
        new Promise<ScheduleRun>((resolve) => {
          releaseInsert = () => resolve(realInsertRun(run));
        });
      const errorLogs: string[] = [];
      const logger = {
        debug() {}, info() {}, warn() {},
        error(msg: string) { errorLogs.push(msg); },
      } as unknown as Logger;
      const scheduler = new Scheduler({
        storage,
        runner: { fire: async (s) => ({ sessionId: `sess-${s.id}` }) },
        clock,
        generateId: makeIdGen(),
        tickIntervalMs: 60_000_000,
        suspendGapMs: 0,
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        logger,
        notifyForcedFailure: (input) => {
          notified.push(input);
        },
        instanceId: 'test-pre-registration-stall',
      });
      const sch = await scheduler.create({ ...baseInput, manual: true });
      const p = scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));

      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      expect(errorLogs).toHaveLength(0);

      clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);

      expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(1);
      expect(scheduler.getRuntimeSnapshot().inFlightRuns).toHaveLength(1);
      expect(notified).toHaveLength(0);
      expect(errorLogs.filter((m) => m.includes('before its abort controller'))).toHaveLength(1);

      releaseInsert!();
      await p;
      expect(scheduler.getRuntimeSnapshot().slotsInUse).toBe(0);
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('runStallMs=0 关闭卡死守卫', async () => {
    vi.useFakeTimers();
    try {
      let sawAbort = false;
      const h = makeHarness({
        runStallMs: 0,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctx.signal.addEventListener('abort', () => {
              sawAbort = true;
            });
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, manual: true });
      void h.scheduler.runNow(sch.id);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(24 * 3_600_000);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS * 2);
      expect(sawAbort).toBe(false);
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Scheduler: attempt 生命周期状态机(#1016)', () => {
  function spyLogger(): { logger: Logger; warns: unknown[][] } {
    const warns: unknown[][] = [];
    const logger = {
      info: vi.fn(),
      warn: vi.fn((...args: unknown[]) => warns.push(args)),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as Logger;
    return { logger, warns };
  }

  it('完整生命周期(含排队往返)合法收口:零非法转移、出口零残留告警', async () => {
    const { logger, warns } = spyLogger();
    let ctxRef: FireContext | undefined;
    let release: (() => void) | undefined;
    const h = makeHarness({
      logger,
      runnerImpl: (_s, ctx) =>
        new Promise<FireResult>((resolve) => {
          ctxRef = ctx;
          ctx.onQueueWaitStart?.();
          release = () => {
            expect(ctx.endQueueWait?.(true)).toBe(true);
            resolve({ sessionId: 'sess-full-lifecycle' });
          };
        }),
    });
    const sch = await h.scheduler.create({ ...baseInput, manual: true });
    const p = h.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(ctxRef).toBeDefined());
    expect(h.scheduler.getRuntimeSnapshot().inFlightRuns[0]?.phase).toBe('queued');
    release?.();
    await p;
    const snap = h.scheduler.getRuntimeSnapshot();
    expect(snap.inFlight).toBe(0);
    expect(snap.slotsInUse).toBe(0);
    expect(
      warns.some((args) => String(args[0]).includes('unreaped registrations')),
    ).toBe(false);
    await h.scheduler.stop();
  });

  it('排队中 runner 直接抛错(不经过 endQueueWait)→ queued→finalizing 合法收口为 failed', async () => {
    const { logger, warns } = spyLogger();
    let reject: ((err: Error) => void) | undefined;
    const h = makeHarness({
      logger,
      runnerImpl: (_s, ctx) =>
        new Promise<FireResult>((_resolve, rej) => {
          ctx.onQueueWaitStart?.();
          reject = rej;
        }),
    });
    const sch = await h.scheduler.create({ ...baseInput, manual: true });
    const p = h.scheduler.runNow(sch.id);
    await vi.waitFor(() => expect(reject).toBeDefined());
    reject?.(new Error('queued turn interrupted'));
    await p;
    const runs = await h.storage.listRuns(sch.id);
    expect(runs[0]?.status).toBe('failed');
    expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(0);
    expect(
      warns.some((args) => String(args[0]).includes('unreaped registrations')),
    ).toBe(false);
    await h.scheduler.stop();
  });

  it('强制收口后 runner 迟到调用 onQueueWaitStart → no-op,不抛非法转移(#1016 review)', async () => {
    vi.useFakeTimers();
    try {
      let ctxRef: FireContext | undefined;
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctxRef = ctx;
          }),
      });
      await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(0));
      expect(() => ctxRef?.onQueueWaitStart?.()).not.toThrow();
      expect(() => ctxRef?.endQueueWait?.(true)).not.toThrow();
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('强制收口后迟到的 onTurnActive/onSessionBound 不留悬挂登记(#1016 review)', async () => {
    vi.useFakeTimers();
    try {
      let ctxRef: FireContext | undefined;
      const h = makeHarness({
        runStallMs: 60_000,
        runStallAbortGraceMs: 30_000,
        runnerImpl: (_s, ctx) =>
          new Promise<FireResult>(() => {
            ctxRef = ctx;
          }),
      });
      const sch = await h.scheduler.create({ ...baseInput, intervalMs: 3_600_000 });
      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      h.clock.advance(60_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      h.clock.advance(30_001);
      await vi.advanceTimersByTimeAsync(RUN_HEARTBEAT_INTERVAL_MS);
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(0));
      expect(() => ctxRef?.onTurnActive?.('sess-late-turn')).not.toThrow();
      await ctxRef?.onSessionBound?.('sess-late-bind');
      expect(h.scheduler.resolveInflightRunForSession('sess-late-turn')).toBeUndefined();
      h.clock.advance(3_600_000);
      void h.scheduler.tick();
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1));
      expect(sch.id).toBeTruthy();
      await h.scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop() 清 silencedRuns:静默 run 执行中停机后再 runNow 不被不变量断言误杀(#1016 review)', async () => {
    const h = makeHarness({
      runnerImpl: () => new Promise<FireResult>(() => {}),
    });
    const sch = await h.scheduler.create({ ...baseInput, silentWhenIdle: true });
    const first = h.scheduler.runNow(sch.id);
    first.catch(() => {});
    await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(1));
    const [running] = await h.scheduler.listRuns(sch.id);
    expect(h.scheduler.isRunSilenced(running.id)).toBe(true);
    await h.scheduler.stop();
    expect(h.scheduler.isRunSilenced(running.id)).toBe(false);
    await h.scheduler.start();
    const second = h.scheduler.runNow(sch.id);
    second.catch(() => {});
    await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().inFlight).toBe(1));
    await h.scheduler.stop();
  });

  it('stop() 打在前置 await 期间:恢复的 continuation 不登记悬挂 controller(#1016 review)', async () => {
    const storage = new InMemoryStorage();
    let releaseInsert: (() => void) | null = null;
    let gated = true;
    const realInsertRun = storage.insertRun.bind(storage);
    storage.insertRun = (run: ScheduleRun) => {
      if (!gated) return realInsertRun(run);
      return new Promise<ScheduleRun>((resolve) => {
        releaseInsert = () => resolve(realInsertRun(run));
      });
    };
    const h = makeHarness({
      storage,
      runnerImpl: async () => ({ sessionId: 'sess-after-stop' }),
    });
    const sch = await h.scheduler.create({ ...baseInput });
    const first = h.scheduler.runNow(sch.id);
    const firstOutcome = first.then(
      () => 'resolved',
      (e) => String(e),
    );
    await vi.waitFor(() => expect(releaseInsert).not.toBeNull());
    await h.scheduler.stop();
    gated = false;
    releaseInsert!();
    expect(await firstOutcome).toMatch(/stopped while starting runNow/);
    await h.scheduler.start();
    const second = await h.scheduler.runNow(sch.id);
    expect(second.runId).toBeTruthy();
    await h.scheduler.stop();
  });
});

describe('caller-owned deferred dispatch', () => {
  it('returns deferred without arming a manual schedule or recording a failure', async () => {
    const canDispatch = vi.fn(() => false);
    const h = makeHarness({ runnerImpl: async (_schedule, ctx) => {
      expect(ctx.deferToCaller).toBe(true);
      expect(ctx.canDispatch).toBe(canDispatch);
      expect(ctx.canDispatch?.()).toBe(false);
      return { sessionId: 'bot-task', deferred: true, deferRetryMs: 1000 };
    } });
    const schedule = await h.scheduler.create({ ...baseInput, manual: true });
    await h.scheduler.start();
    const failed = vi.fn();
    h.scheduler.on('failed', failed);
    const result = await h.scheduler.runNow(schedule.id, { deferToCaller: true, canDispatch });
    expect(result.deferred).toBe(true);
    expect(await h.storage.listRuns(schedule.id)).toEqual([]);
    expect(await h.storage.get(schedule.id)).toMatchObject({
      nextFireAt: undefined, lastFiredAt: undefined,
    });
    h.clock.advance(120000);
    await h.scheduler.tick();
    expect(h.runner.fire).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    await h.scheduler.stop();
  });
});

it('keeps internal routine schedules out of public management while retaining host execution and cleanup', async () => {
  const h = makeHarness();
  const publicSchedule = await h.scheduler.create(baseInput);
  const internal = { ...publicSchedule, id: 'routine-owned', source: 'bot' as const, manual: true, nextFireAt: undefined };
  await h.storage.insert(internal);
  expect(await h.scheduler.list()).toEqual([publicSchedule]);
  expect(await h.scheduler.get(internal.id)).toBeNull();
  const buildPatch = vi.fn(async () => ({ name: 'changed' }));
  const actions = [
    () => h.scheduler.listRuns(internal.id),
    () => h.scheduler.update(internal.id, { name: 'changed' }),
    () => h.scheduler.updateFromCurrent(internal.id, buildPatch),
    () => h.scheduler.pause(internal.id),
    () => h.scheduler.resume(internal.id),
    () => h.scheduler.delete(internal.id),
    () => h.scheduler.runNow(internal.id),
  ];
  for (const action of actions) await expect(action()).rejects.toThrow('not found');
  expect(buildPatch).not.toHaveBeenCalled();
  expect(h.runner.fire).not.toHaveBeenCalled();
  expect(await h.storage.get(internal.id)).toEqual(internal);
  const result = await h.scheduler.runNow(internal.id, { internalRoutine: true, deferToCaller: true });
  expect(h.runner.fire).toHaveBeenCalledTimes(1);
  await expect(h.scheduler.deleteRun(result.runId)).rejects.toThrow('not found');
  expect(await h.storage.listRuns(internal.id)).toHaveLength(1);
  await h.scheduler.pause(internal.id, { internalRoutine: true });
  await h.scheduler.delete(internal.id, { internalRoutine: true });
  expect(await h.storage.get(internal.id)).toBeNull();
  await h.scheduler.runNow(publicSchedule.id);
  expect(h.runner.fire).toHaveBeenCalledTimes(2);
  await h.scheduler.stop();
});

describe('interval phase preservation and pr-status watch concurrency guard', () => {
  it('preserves staggered intervalMs phases across restart recovery and overdue backlog drain', async () => {
    const intervalMs = 5 * 60_000;
    const baseCreated = Date.UTC(2026, 0, 1, 0, 0, 0);
    const offsets = [10_000, 110_000, 210_000];
    const local = makeHarness({ runnerImpl: async () => ({ sessionId: '', skipped: true }) });

    for (let i = 0; i < offsets.length; i += 1) {
      const createdAt = baseCreated + offsets[i]!;
      local.storage.schedules.set(`pr-${i}`, {
        id: `pr-${i}`,
        name: `PR #${i}`,
        prompt: 'p',
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        intervalMs,
        timezone: 'UTC',
        recurring: true,
        manual: false,
        agentKind: 'claude-code',
        workspaceKind: 'project',
        useWorktree: false,
        notify: { desktop: false, feishu: false },
        status: 'active',
        createdAt,
        updatedAt: createdAt,
        lastFinishedAt: Date.UTC(2026, 0, 1, 1, 0, 0),
        nextFireAt: Date.UTC(2026, 0, 1, 1, 5, 0),
      });
    }

    const restartAt = Date.UTC(2026, 0, 1, 2, 0, 0);
    local.clock.setTo(restartAt);
    await local.scheduler.start();
    const afterRestart = await Promise.all([0, 1, 2].map((i) => local.storage.get(`pr-${i}`)));
    expect(afterRestart.map((s) => s?.nextFireAt)).toEqual([
      restartAt + 10_000,
      restartAt + 110_000,
      restartAt + 210_000,
    ]);
    await local.scheduler.stop();

    const clumpedDueAt = Date.UTC(2026, 0, 1, 3, 0, 0);
    for (let i = 0; i < offsets.length; i += 1) {
      await local.storage.update(`pr-${i}`, {
        lastFinishedAt: clumpedDueAt - intervalMs,
        nextFireAt: clumpedDueAt,
      });
    }
    local.clock.setTo(clumpedDueAt - 10_000);
    await local.scheduler.start();
    const drainAt = clumpedDueAt + 60_000;
    local.clock.setTo(drainAt);
    await local.scheduler.tick();
    const afterDrain = await Promise.all([0, 1, 2].map((i) => local.storage.get(`pr-${i}`)));
    for (let i = 0; i < offsets.length; i += 1) {
      const next = afterDrain[i]!.nextFireAt!;
      expect(next).toBeGreaterThan(drainAt + intervalMs / 2);
      expect(next).toBeLessThanOrEqual(drainAt + intervalMs * 1.5);
      expect((next - (baseCreated + offsets[i]!)) % intervalMs).toBe(0);
    }
    expect(new Set(afterDrain.map((s) => s!.nextFireAt! % intervalMs)).size).toBe(3);
    await local.scheduler.stop();
  });

  it('retains staggered nextFireAt across immediate and partial-miss restarts after backlog drain', async () => {
    const intervalMs = 5 * 60_000;
    const baseCreated = Date.UTC(2026, 0, 1, 0, 0, 0);
    const offsets = [10_000, 110_000, 210_000];
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    const clumpedDueAt = Date.UTC(2026, 0, 1, 3, 0, 0);

    for (let i = 0; i < offsets.length; i += 1) {
      const createdAt = baseCreated + offsets[i]!;
      storage.schedules.set(`pr-${i}`, {
        id: `pr-${i}`,
        name: `PR #${i}`,
        prompt: 'p',
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        intervalMs,
        timezone: 'UTC',
        recurring: true,
        manual: false,
        agentKind: 'claude-code',
        workspaceKind: 'project',
        useWorktree: false,
        notify: { desktop: false, feishu: false },
        status: 'active',
        createdAt,
        updatedAt: createdAt,
        lastFinishedAt: clumpedDueAt - intervalMs,
        nextFireAt: clumpedDueAt,
      });
    }

    const first = makeHarness({
      storage,
      clock,
      runnerImpl: async () => ({ sessionId: '', skipped: true }),
    });
    clock.setTo(clumpedDueAt - 10_000);
    await first.scheduler.start();
    const drainAt = clumpedDueAt + 60_000;
    clock.setTo(drainAt);
    await first.scheduler.tick();
    const drainedNext = (await Promise.all([0, 1, 2].map((i) => storage.get(`pr-${i}`)))).map(
      (s) => s!.nextFireAt!,
    );
    expect(drainedNext).toEqual([
      Date.UTC(2026, 0, 1, 3, 5, 10),
      Date.UTC(2026, 0, 1, 3, 6, 50),
      Date.UTC(2026, 0, 1, 3, 8, 30),
    ]);
    await first.scheduler.stop();

    clock.setTo(drainAt + 10_000);
    const immediateRestart = makeHarness({ storage, clock });
    await immediateRestart.scheduler.start();
    const afterImmediate = (await Promise.all([0, 1, 2].map((i) => storage.get(`pr-${i}`)))).map(
      (s) => s!.nextFireAt!,
    );
    expect(afterImmediate).toEqual(drainedNext);
    await immediateRestart.scheduler.stop();

    clock.setTo(Date.UTC(2026, 0, 1, 3, 5, 30));
    const partialMissRestart = makeHarness({ storage, clock });
    await partialMissRestart.scheduler.start();
    const afterPartialMiss = (await Promise.all([0, 1, 2].map((i) => storage.get(`pr-${i}`)))).map(
      (s) => s!.nextFireAt!,
    );
    expect(afterPartialMiss).toEqual([
      Date.UTC(2026, 0, 1, 3, 10, 10),
      Date.UTC(2026, 0, 1, 3, 6, 50),
      Date.UTC(2026, 0, 1, 3, 8, 30),
    ]);
    await partialMissRestart.scheduler.stop();

    await storage.update('pr-0', { nextFireAt: Date.UTC(2026, 0, 2, 0, 0, 0) });
    clock.setTo(Date.UTC(2026, 0, 1, 3, 12, 0));
    const clampedRestart = makeHarness({ storage, clock });
    await clampedRestart.scheduler.start();
    expect((await storage.get('pr-0'))?.nextFireAt).toBe(Date.UTC(2026, 0, 1, 3, 15, 10));
    await clampedRestart.scheduler.stop();
  });

  it('enforces maxConcurrentRuns synchronously for automatic pr-status watch runNow without blocking manual runs', async () => {
    const releases: Array<() => void> = [];
    let active = 0;
    let peak = 0;
    const local = makeHarness({
      maxConcurrentRuns: 2,
      runnerImpl: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => {
          releases.push(() => {
            active -= 1;
            resolve();
          });
        });
        return { sessionId: 's' };
      },
    });
    const schedules = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        local.scheduler.create({
          ...baseInput,
          name: `PR #${n}`,
          prTrigger: { url: `https://github.com/acme/repo/pull/${n}`, change: 'any' },
        }),
      ),
    );
    const prRun = (s: typeof schedules[number]) =>
      local.scheduler.runNow(s.id, {
        deferToCaller: true,
        trigger: { kind: 'watch', source: 'pr-status', detail: s.prTrigger!.url },
      });

    const p1 = prRun(schedules[0]!);
    const p2 = prRun(schedules[1]!);
    const p3 = await prRun(schedules[2]!);
    const p4 = await prRun(schedules[3]!);
    const dup = await prRun(schedules[0]!);

    expect(p3.deferred).toBe(true);
    expect(p4.deferred).toBe(true);
    expect(dup.deferred).toBe(true);
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(peak).toBe(2);

    const manual = local.scheduler.runNow(schedules[2]!.id);
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    expect(peak).toBe(3);

    while (releases.length > 0) releases.shift()!();
    await Promise.all([p1, p2, manual]);

    const retry = prRun(schedules[3]!);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    releases.shift()!();
    const retryResult = await retry;
    expect(retryResult.deferred).toBeUndefined();
    expect(retryResult.runId).toBeTruthy();
  });

  it.each([
    {
      name: 'daily cron within grace window catches up once and advances to next day',
      cronExpr: '0 9 * * *',
      recurring: true,
      elapsedAfterFireMs: 10_000,
      expectFires: 1,
      expectStatus: 'active' as const,
      expectNextFireAt: Date.UTC(2026, 11, 3, 9, 0, 0),
    },
    {
      name: 'one-shot within grace window catches up once and finishes instead of slipping a year',
      cronExpr: '0 9 2 12 *',
      recurring: false,
      elapsedAfterFireMs: 10_000,
      expectFires: 1,
      expectStatus: 'expired' as const,
      expectNextFireAt: undefined,
    },
    {
      name: 'daily cron past grace window does not catch up and advances to next day',
      cronExpr: '0 9 * * *',
      recurring: true,
      elapsedAfterFireMs: STARTUP_MISFIRE_GRACE_MS + 1_000,
      expectFires: 0,
      expectStatus: 'active' as const,
      expectNextFireAt: Date.UTC(2026, 11, 3, 9, 0, 0),
    },
    {
      name: 'already-fired slot within grace window does not double fire',
      cronExpr: '0 9 * * *',
      recurring: true,
      elapsedAfterFireMs: 10_000,
      lastFiredOffsetMs: 0,
      expectFires: 0,
      expectStatus: 'active' as const,
      expectNextFireAt: Date.UTC(2026, 11, 3, 9, 0, 0),
    },
    {
      name: 'mismatched persisted nextFireAt inside grace window is recomputed instead of preserved',
      cronExpr: '0 9 * * *',
      recurring: true,
      elapsedAfterFireMs: 10_000,
      nextFireOffsetMs: -60_000,
      expectFires: 0,
      expectStatus: 'active' as const,
      expectNextFireAt: Date.UTC(2026, 11, 3, 9, 0, 0),
    },
    {
      name: 'intervalMs schedule keeps existing phase-alignment semantics without catch-up',
      cronExpr: '*/10 * * * *',
      recurring: true,
      intervalMs: 10 * 60_000,
      elapsedAfterFireMs: 10_000,
      expectFires: 0,
      expectStatus: 'active' as const,
      expectNextFireAt: Date.UTC(2026, 11, 2, 9, 10, 0),
    },
    {
      name: 'expired one-shot within grace window still expires without firing',
      cronExpr: '0 9 * * *',
      recurring: false,
      elapsedAfterFireMs: 10_000,
      expireOffsetMs: 5_000,
      expectFires: 0,
      expectStatus: 'expired' as const,
      expectNextFireAt: undefined,
    },
  ])('startup misfire grace: $name', async (tc) => {
    const fireAt = Date.UTC(2026, 11, 2, 9, 0, 0);
    const restartAt = fireAt + tc.elapsedAfterFireMs;
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    clock.setTo(restartAt);
    const local = makeHarness({ storage, clock });
    storage.schedules.set('misfire-case', {
      id: 'misfire-case',
      name: tc.name,
      prompt: 'p',
      kind: 'cron',
      cronExpr: tc.cronExpr,
      timezone: 'UTC',
      recurring: tc.recurring,
      manual: false,
      intervalMs: tc.intervalMs,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
      status: 'active',
      createdAt: fireAt - 60 * 60_000,
      updatedAt: fireAt - 60 * 60_000,
      nextFireAt: fireAt + (tc.nextFireOffsetMs ?? 0),
      ...(tc.lastFiredOffsetMs !== undefined ? { lastFiredAt: fireAt + tc.lastFiredOffsetMs } : {}),
      ...(tc.expireOffsetMs !== undefined ? { expireAt: fireAt + tc.expireOffsetMs } : {}),
    });

    await local.scheduler.start();
    await local.scheduler.tick();
    await vi.waitFor(() => expect(local.fireCalls).toHaveLength(tc.expectFires));
    const after = await storage.get('misfire-case');
    expect(after?.status).toBe(tc.expectStatus);
    expect(after?.nextFireAt).toBe(tc.expectNextFireAt);
    await local.scheduler.stop();
  });

  it('startup misfire grace deduplicates catch-up across two instances sharing storage', async () => {
    const fireAt = Date.UTC(2026, 11, 2, 9, 0, 0);
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    clock.setTo(fireAt + 10_000);
    storage.schedules.set('shared-misfire', {
      id: 'shared-misfire',
      name: 'shared daily',
      prompt: 'p',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
      status: 'active',
      createdAt: fireAt - 60 * 60_000,
      updatedAt: fireAt - 60 * 60_000,
      nextFireAt: fireAt,
    });
    const a = makeHarness({ storage, clock });
    const b = makeHarness({ storage, clock });
    await Promise.all([a.scheduler.start(), b.scheduler.start()]);
    await Promise.all([a.scheduler.tick(), b.scheduler.tick()]);
    expect(a.fireCalls.length + b.fireCalls.length).toBe(1);
    expect((await storage.get('shared-misfire'))?.nextFireAt).toBe(Date.UTC(2026, 11, 3, 9, 0, 0));
    await Promise.all([a.scheduler.stop(), b.scheduler.stop()]);
  });
});

describe('transient precheck failures stay quiet for 24h and escalate after', () => {
  const baseHook = {
    status: 'failed' as const,
    decision: 'block' as const,
    exitCode: 1,
    durationMs: 12,
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    aborted: false,
  };

  it('only silences the first automatic dispatch failure with a recheck declaration across a skip and restart, then resets on success', async () => {
    const storage = new InMemoryStorage();
    storage.hasFailureSinceSuccess = async (scheduleId, firedAt) => {
      const rows = await storage.listRuns(scheduleId);
      const latest = rows.find(run => run.firedAt <= firedAt && ['success', 'failed', 'interrupted'].includes(run.status));
      return latest?.status === 'failed' || latest?.status === 'interrupted';
    };
    const clock = new FakeClock();
    const options = { storage, clock, generateId: makeIdGen() };
    const error = 'schedule route unavailable: remote invoke expired before dispatch';
    const sessionId = 'pr-task';
    const notify = vi.fn();
    const failed = vi.fn();
    const hook = { ...baseHook, decision: 'run' as const, status: 'passed' as const, exitCode: 0, checkSucceeded: true as const, recheckPending: true as const };
    let mode: 'fail' | 'skip' | 'success' = 'fail';
    const runnerImpl = async (_schedule: Schedule, ctx: FireContext) => {
      if (mode === 'skip') {
        await ctx.onPreRunHookCompleted?.({ ...hook, decision: 'skip', status: 'skipped', exitCode: 2 });
        return { sessionId: '', skipped: true };
      }
      await ctx.onPreRunHookCompleted?.(hook);
      if (mode === 'success') return { sessionId };
      const quiet = await ctx.tryQuietRecheckDispatchFailure?.(sessionId, error);
      if (quiet) {
        expect(storage.runs.get(ctx.runId)).toMatchObject({
          status: 'failed', errorMsg: error, readAt: clock.now(), sessionId,
          preRunHookResult: { ...hook, transientQuiet: true },
        });
      } else notify(ctx.runId);
      throw new Error(error);
    };
    let h = makeHarness({ ...options, runnerImpl });
    clock.setTo(Date.UTC(2026, 11, 21, 3));
    const schedule = await h.scheduler.create({
      ...baseInput, intervalMs: 300_000, targetSessionId: sessionId,
      preRunHook: { command: 'gate' },
    });
    const due = async () => {
      const next = await storage.get(schedule.id);
      expect(next?.nextFireAt).toBeDefined();
      clock.setTo(next!.nextFireAt!);
      await h.scheduler.tick();
    };
    h.scheduler.on('failed', failed);
    await h.scheduler.start();
    try {
      await due();
      expect(notify).not.toHaveBeenCalled();
      expect(failed).toHaveBeenLastCalledWith(expect.objectContaining({ silenced: true }));
      mode = 'skip';
      await due();
      await h.scheduler.stop();
      h = makeHarness({ ...options, runnerImpl });
      h.scheduler.on('failed', failed);
      await h.scheduler.start();
      mode = 'fail';
      await h.scheduler.runNow(schedule.id, {
        trigger: { kind: 'watch', source: 'pr-status', detail: 'https://github.com/o/r/pull/1' },
        deferToCaller: true,
      });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(failed.mock.lastCall?.[0].silenced).toBeUndefined();
      mode = 'success';
      await due();
      mode = 'fail';
      await due();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(failed).toHaveBeenLastCalledWith(expect.objectContaining({ silenced: true }));
    } finally {
      await h.scheduler.stop();
    }
  });

  it.each(['immediate', 'one-shot', 'low-frequency', 'expiry', 'history-error', 'save-error'] as const)(
    'keeps the first recheck dispatch failure audible for %s', async mode => {
      const storage = new InMemoryStorage();
      storage.hasFailureSinceSuccess = async () => {
        if (mode === 'history-error') throw new Error('history unavailable');
        return false;
      };
      const updateRun = storage.updateRun.bind(storage);
      vi.spyOn(storage, 'updateRun').mockImplementation(async (id, patch) => {
        if (mode === 'save-error' && patch.preRunHookResult?.transientQuiet) throw new Error('cannot persist');
        return updateRun(id, patch);
      });
      const notify = vi.fn();
      const h = makeHarness({
        storage,
        runnerImpl: async (_schedule, ctx) => {
          await ctx.onPreRunHookCompleted?.({ ...baseHook, decision: 'run', status: 'passed', exitCode: 0, checkSucceeded: true, recheckPending: true });
          if (!await ctx.tryQuietRecheckDispatchFailure?.('pr-task', 'route timeout')) notify(ctx.runId);
          throw new Error('route timeout');
        },
      });
      h.clock.setTo(Date.UTC(2026, 11, 21, 3));
      const schedule = await h.scheduler.create({
        ...baseInput, intervalMs: mode === 'low-frequency' ? 600_000 : 300_000,
        ...(mode === 'one-shot' ? { recurring: false }
          : { prTrigger: { url: 'https://github.com/o/r/pull/1', change: 'any' } }),
        ...(mode === 'expiry' ? { expireAt: h.clock.now() + 600_000 } : {}),
        targetSessionId: 'pr-task',
        preRunHook: { command: 'gate https://github.com/o/r/pull/1' },
      });
      await h.scheduler.start();
      try {
        if (mode === 'immediate') await h.scheduler.runNow(schedule.id);
        else {
          h.clock.setTo(schedule.nextFireAt!);
          await h.scheduler.tick();
        }
        expect(notify).toHaveBeenCalledTimes(1);
        const [run] = await storage.listRuns(schedule.id);
        expect(run).toMatchObject({ status: 'failed', errorMsg: 'route timeout' });
        expect(run.preRunHookResult?.transientQuiet).toBeUndefined();
      } finally {
        await h.scheduler.stop();
      }
    },
  );

  it.each([
    ['prCheck rate-limit', { ...baseHook, prCheckDiagnosis: { kind: 'rate-limit', device: 'Mac', failures: 1, retryAt: 2000 } }, true],
    ['prCheck timeout', { ...baseHook, prCheckDiagnosis: { kind: 'timeout', device: 'Mac', failures: 3, retryAt: 2000 } }, true],
    ['prCheck dns', { ...baseHook, prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', device: 'Mac', failures: 3, retryAt: 2000 } }, true],
    ['generic stderr rate limit', { ...baseHook, stderr: 'API rate limit exceeded' }, true],
    ['generic stderr truncated JSON', { ...baseHook, stderr: 'main-scan failed (status 1): unexpected end of JSON input' }, true],
    ['generic stderr EAI_AGAIN', { ...baseHook, stderr: 'getaddrinfo EAI_AGAIN api.github.com' }, true],
    ['generic stderr HTTP 503', { ...baseHook, stderr: 'gh: HTTP 503 Service Unavailable' }, true],
    ['bash syntax error with unexpected EOF', { ...baseHook, stderr: 'bash: -c: line 1: unexpected EOF while looking for matching quote' }, false],
    ['network EOF', { ...baseHook, stderr: 'gh: unexpected EOF' }, true],
    ['generic stderr no route to host', { ...baseHook, stderr: 'Get "https://api.github.com/repos/a/b/pulls/1": dial tcp 4.237.22.34:443: connect: no route to host' }, true],
    ['generic stderr network is unreachable', { ...baseHook, stderr: 'Post "https://api.github.com/graphql": dial tcp 4.237.22.34:443: connect: network is unreachable' }, true],
    ['generic stderr network is down', { ...baseHook, stderr: 'dial tcp 140.82.121.6:443: connect: network is down' }, true],
    ['generic stderr host is down', { ...baseHook, stderr: 'dial tcp 140.82.121.6:443: connect: host is down' }, true],
    ['generic stderr connection refused', { ...baseHook, stderr: 'proxyconnect tcp: dial tcp 127.0.0.1:7890: connect: connection refused' }, true],
    ['generic stderr ERR_INTERNET_DISCONNECTED', { ...baseHook, stderr: 'net::ERR_INTERNET_DISCONNECTED' }, true],
    ['prCheck auth', { ...baseHook, prCheckDiagnosis: { kind: 'auth', device: 'Mac', failures: 1, retryAt: 2000 }, stderr: 'rate limit mention' }, false],
    ['prCheck auth with route error stderr', { ...baseHook, prCheckDiagnosis: { kind: 'auth', device: 'Mac', failures: 1, retryAt: 2000 }, stderr: 'dial tcp 4.237.22.34:443: connect: no route to host' }, false],
    ['prCheck unknown', { ...baseHook, prCheckDiagnosis: { kind: 'unknown', device: 'Mac', failures: 3, retryAt: 2000 } }, false],
    ['prCheck unknown with no route to host', { ...baseHook, prCheckDiagnosis: { kind: 'unknown', device: 'Mac', failures: 3, retryAt: 2000 }, stderr: '[pr-heartbeat-gate] Network error reaching GitHub: dial tcp 4.237.22.34:443: connect: no route to host; PR snapshot failed 3 consecutive rounds.' }, true],
    ['prCheck unknown with wrapped broken pipe network summary', { ...baseHook, prCheckDiagnosis: { kind: 'unknown', device: 'Mac', failures: 3, retryAt: 2000 }, stderr: '[pr-heartbeat-gate] Network error reaching GitHub: write tcp 192.168.1.2:55123->140.82.121.6:443: write: broken pipe; PR snapshot failed 3 consecutive rounds.' }, true],
    ['prCheck unknown with HTTP 502', { ...baseHook, prCheckDiagnosis: { kind: 'unknown', device: 'Mac', failures: 3, retryAt: 2000 }, stderr: '[pr-heartbeat-gate] HTTP 502 Bad Gateway; PR snapshot failed 3 consecutive rounds.' }, true],
    ['prCheck unknown with persistent HTTP 404', { ...baseHook, prCheckDiagnosis: { kind: 'unknown', device: 'Mac', failures: 3, retryAt: 2000 }, stderr: '[pr-heartbeat-gate] HTTP 404 Not Found' }, false],
    ['prCheck unknown with shell syntax error', { ...baseHook, prCheckDiagnosis: { kind: 'unknown', device: 'Mac', failures: 3, retryAt: 2000 }, stderr: 'bash: -c: line 1: unexpected EOF while looking for matching quote' }, false],
    ['missingPlugin', { ...baseHook, stderr: 'API rate limit exceeded', missingPlugin: { ghostId: 'cindy-github' } }, false],
    ['aborted hook', { ...baseHook, status: 'aborted' as const, aborted: true, stderr: 'rate limit' }, false],
    ['ordinary precheck error', { ...baseHook, stderr: 'syntax error' }, false],
    ['ordinary auth error', { ...baseHook, stderr: 'HTTP 401 Unauthorized' }, false],
  ])('classifies %s as transient=%s', (_label, hook, expected) => {
    expect(isTransientPrecheckHookFailure(hook)).toBe(expected);
  });

  it('keeps transient precheck failures born-read within 24h, escalates past 24h, and resets after recovery', async () => {
    const rateLimitHook = {
      ...baseHook,
      stderr: 'GitHub API rate limit reached',
      prCheckDiagnosis: { kind: 'rate-limit', device: 'Mac', failures: 1, retryAt: 100_000 },
    };
    const dnsHook = {
      ...baseHook,
      stderr: 'lookup api.github.com: no such host',
      prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', device: 'Mac', failures: 3, retryAt: 200_000 },
    };
    const authHook = {
      ...baseHook,
      stderr: 'gh auth login required',
      prCheckDiagnosis: { kind: 'auth', device: 'Mac', failures: 1, retryAt: 200_000 },
    };
    let nextStep:
      | { kind: 'block'; hook: NonNullable<ScheduleRun['preRunHookResult']>; error: string }
      | { kind: 'skip'; checkSucceeded?: true } = {
        kind: 'block',
        hook: rateLimitHook,
        error: 'pre-run hook failed: rate limit',
      };
    const outcomes: Array<{ quietFailure?: boolean; activeInScheduler: boolean }> = [];
    const failedEvents: Array<Extract<SchedulerEvent, { type: 'failed' }>> = [];

    const h = makeHarness({
      runnerImpl: async (_schedule, ctx) => {
        if (nextStep.kind === 'skip') {
          await ctx.onPreRunHookCompleted?.({
            ...baseHook,
            status: 'skipped',
            decision: 'skip',
            exitCode: 2,
            ...(nextStep.checkSucceeded ? { checkSucceeded: true as const } : {}),
          });
          return { sessionId: '', skipped: true, resultText: 'skip' };
        }
        const outcome = await ctx.onPreRunHookCompleted?.(nextStep.hook);
        outcomes.push({
          quietFailure: outcome?.quietFailure,
          activeInScheduler: h.scheduler.isRunQuietFailure(ctx.runId),
        });
        throw new Error(nextStep.error);
      },
    });
    h.scheduler.on('failed', (ev) => failedEvents.push(ev));

    const sch = await h.scheduler.create({
      ...baseInput,
      targetSessionId: 'task-pr-1',
      preRunHook: { command: 'node gate.mjs' },
    });

    const t0 = Date.UTC(2026, 10, 27, 0, 0, 0);
    h.clock.setTo(t0);
    const r1 = await h.scheduler.runNow(sch.id);
    expect(outcomes.at(-1)).toEqual({ quietFailure: true, activeInScheduler: true });
    expect(h.scheduler.isRunQuietFailure(r1.runId)).toBe(false);
    expect(h.storage.runs.get(r1.runId)).toMatchObject({
      status: 'failed',
      readAt: t0,
      preRunHookResult: { transientQuiet: true },
    });
    expect(failedEvents.at(-1)).toMatchObject({ runId: r1.runId, silenced: true });

    h.clock.setTo(t0 + 6 * 3600_000);
    nextStep = { kind: 'skip' };
    await h.scheduler.runNow(sch.id);

    h.clock.setTo(t0 + 12 * 3600_000);
    nextStep = { kind: 'block', hook: dnsHook, error: 'pre-run hook failed: dns' };
    const r2 = await h.scheduler.runNow(sch.id);
    expect(outcomes.at(-1)).toEqual({ quietFailure: true, activeInScheduler: true });
    expect(h.storage.runs.get(r2.runId)).toMatchObject({
      status: 'failed',
      readAt: t0 + 12 * 3600_000,
      preRunHookResult: { transientQuiet: true },
    });
    expect(failedEvents.at(-1)).toMatchObject({ runId: r2.runId, silenced: true });

    h.clock.setTo(t0 + TRANSIENT_PRECHECK_ESCALATION_MS + 60_000);
    nextStep = { kind: 'block', hook: rateLimitHook, error: 'pre-run hook failed: rate limit 24h' };
    const r3 = await h.scheduler.runNow(sch.id);
    expect(outcomes.at(-1)).toEqual({ quietFailure: false, activeInScheduler: false });
    expect(h.storage.runs.get(r3.runId)?.readAt).toBeUndefined();
    expect(h.storage.runs.get(r3.runId)?.preRunHookResult?.transientQuiet).toBeUndefined();
    expect(failedEvents.at(-1)?.silenced).toBeUndefined();

    h.clock.setTo(t0 + TRANSIENT_PRECHECK_ESCALATION_MS + 30 * 60_000);
    const r4 = await h.scheduler.runNow(sch.id);
    expect(outcomes.at(-1)).toEqual({ quietFailure: true, activeInScheduler: true });
    expect(h.storage.runs.get(r4.runId)?.readAt).toBe(t0 + TRANSIENT_PRECHECK_ESCALATION_MS + 30 * 60_000);

    h.clock.setTo(t0 + 2 * TRANSIENT_PRECHECK_ESCALATION_MS + 60_000);
    const r4b = await h.scheduler.runNow(sch.id);
    expect(outcomes.at(-1)).toEqual({ quietFailure: false, activeInScheduler: false });
    expect(h.storage.runs.get(r4b.runId)?.readAt).toBeUndefined();
    expect(h.storage.runs.get(r4b.runId)?.preRunHookResult?.transientQuiet).toBeUndefined();
    expect(failedEvents.at(-1)?.silenced).toBeUndefined();

    h.clock.setTo(t0 + 50 * 3600_000);
    nextStep = { kind: 'skip', checkSucceeded: true };
    await h.scheduler.runNow(sch.id);

    h.clock.setTo(t0 + 55 * 3600_000);
    nextStep = { kind: 'block', hook: rateLimitHook, error: 'pre-run hook failed: new outage' };
    const r5 = await h.scheduler.runNow(sch.id);
    expect(outcomes.at(-1)).toEqual({ quietFailure: true, activeInScheduler: true });
    expect(h.storage.runs.get(r5.runId)?.readAt).toBe(t0 + 55 * 3600_000);

    h.clock.setTo(t0 + 56 * 3600_000);
    nextStep = { kind: 'block', hook: authHook, error: 'pre-run hook failed: auth' };
    const r6 = await h.scheduler.runNow(sch.id);
    expect(outcomes.at(-1)).toEqual({ quietFailure: false, activeInScheduler: false });
    expect(h.storage.runs.get(r6.runId)?.readAt).toBeUndefined();
    expect(failedEvents.at(-1)?.silenced).toBeUndefined();

    await h.scheduler.stop();
  });

  it('surfaces consecutive deferrals in runtimeSnapshot and clears them on run or pause', async () => {
    let shouldDefer = true;
    const h = makeHarness({
      runnerImpl: async () =>
        shouldDefer
          ? { sessionId: '', deferred: true, deferRetryMs: 60_000, deferReason: 'session-running' }
          : { sessionId: 'sess-busy' },
    });
    const runtimeSnapshots: ReturnType<typeof h.scheduler.getRuntimeSnapshot>[] = [];
    h.scheduler.on('runtime-state', (ev) => {
      runtimeSnapshots.push(ev.snapshot);
    });
    const sch = await h.scheduler.create({
      ...baseInput,
      name: 'Follow PR #122',
      targetSessionId: 'sess-busy',
    });

    const t0 = Date.UTC(2026, 10, 28, 1, 0, 0);
    h.clock.setTo(t0);
    await h.scheduler.runNow(sch.id);
    expect(h.scheduler.getRuntimeSnapshot().deferredSchedules).toEqual([
      {
        scheduleId: sch.id,
        scheduleName: 'Follow PR #122',
        targetSessionId: 'sess-busy',
        count: 1,
        firstAt: t0,
        lastReason: 'session-running',
      },
    ]);
    expect(runtimeSnapshots.at(-1)?.deferredSchedules).toHaveLength(1);

    h.clock.setTo(t0 + 90_000);
    await h.scheduler.runNow(sch.id);
    expect(h.scheduler.getRuntimeSnapshot().deferredSchedules).toEqual([
      {
        scheduleId: sch.id,
        scheduleName: 'Follow PR #122',
        targetSessionId: 'sess-busy',
        count: 2,
        firstAt: t0,
        lastReason: 'session-running',
      },
    ]);

    const beforePause = runtimeSnapshots.length;
    await h.scheduler.pause(sch.id);
    expect(h.scheduler.getRuntimeSnapshot().deferredSchedules).toEqual([]);
    expect(runtimeSnapshots.length).toBeGreaterThan(beforePause);
    expect(runtimeSnapshots.at(-1)?.deferredSchedules).toEqual([]);

    await h.scheduler.resume(sch.id);
    h.clock.setTo(t0 + 180_000);
    await h.scheduler.runNow(sch.id);
    expect(h.scheduler.getRuntimeSnapshot().deferredSchedules?.[0]?.count).toBe(1);

    shouldDefer = false;
    h.clock.setTo(t0 + 240_000);
    await h.scheduler.runNow(sch.id);
    expect(h.scheduler.getRuntimeSnapshot().deferredSchedules).toEqual([]);

    await h.scheduler.stop();
  });

  it('normalizes, updates, and clears groupDelivery on create and update', async () => {
    const h = makeHarness();
    await h.scheduler.start();

    const groupA = '20000000-0000-4000-8000-000000000001';
    const groupB = '20000000-0000-4000-8000-000000000002';
    const threadRoot = '30000000-0000-4000-8000-000000000009';

    const created = await h.scheduler.create({
      ...baseInput,
      groupDelivery: {
        groupId: `  ${groupA}  `,
        threadRootId: ` ${threadRoot} `,
        sender: 'bot',
        botId: ' bot-alpha ',
        groupName: ' Product Feedback ',
      },
    });
    expect(created.groupDelivery).toEqual({
      groupId: groupA,
      threadRootId: threadRoot,
      sender: 'bot',
      botId: 'bot-alpha',
      groupName: 'Product Feedback',
    });

    const updated = await h.scheduler.update(created.id, {
      groupDelivery: {
        groupId: groupB,
        sender: 'assistant',
      },
    });
    expect(updated.groupDelivery).toEqual({
      groupId: groupB,
      sender: 'assistant',
    });

    const cleared = await h.scheduler.update(created.id, { groupDelivery: null });
    expect(cleared.groupDelivery).toBeUndefined();

    await expect(
      h.scheduler.create({
        ...baseInput,
        groupDelivery: { groupId: groupA, sender: 'bot' },
      }),
    ).rejects.toThrow(/botId/i);

    await expect(
      h.scheduler.create({
        ...baseInput,
        groupDelivery: { groupId: 'not-a-uuid', sender: 'assistant' },
      }),
    ).rejects.toThrow(/groupId/i);

    await h.scheduler.stop();
  });

  it('decouples preRunHook precheck pool from heavy Agent slots and promotes via acquireExecutionSlot', async () => {
    const t0 = Date.UTC(2026, 6, 1, 10, 0, 0);
    const agentGate = Promise.withResolvers<void>();
    const precheckStarted = Promise.withResolvers<void>();
    const precheckGate = Promise.withResolvers<void>();
    let promoteMode: 'skip' | 'promote' = 'skip';
    let slotResult: boolean | undefined;

    const h = makeHarness({
      maxConcurrentRuns: 1,
      maxConcurrentPrechecks: 4,
      runnerImpl: async (schedule, ctx) => {
        if (schedule.name === 'Heavy Agent') {
          await agentGate.promise;
          return { sessionId: 'sess-heavy' };
        }
        precheckStarted.resolve();
        await precheckGate.promise;
        if (promoteMode === 'skip') {
          return { sessionId: '', skipped: true, resultText: 'no changes' };
        }
        slotResult = ctx.acquireExecutionSlot?.();
        if (!slotResult) {
          return { sessionId: '', deferred: true, deferRetryMs: 15_000, deferReason: 'concurrency-gate' };
        }
        return { sessionId: 'sess-promoted' };
      },
    });
    h.clock.setTo(t0);
    await h.scheduler.start();

    const heavy = await h.scheduler.create({
      ...baseInput,
      name: 'Heavy Agent',
      cronExpr: '*/5 * * * *',
    });
    const prFollow = await h.scheduler.create({
      ...baseInput,
      name: 'PR Gate',
      cronExpr: '*/5 * * * *',
      preRunHook: { command: 'node gate.mjs' },
    });

    h.clock.setTo(Math.max(heavy.nextFireAt!, prFollow.nextFireAt!) + 1000);
    const tickPromise = h.scheduler.tick();
    await precheckStarted.promise;

    const snap = h.scheduler.getRuntimeSnapshot();
    expect(snap.slotsInUse).toBe(1);
    expect(snap.prechecksInUse).toBe(1);
    expect(snap.maxConcurrentPrechecks).toBe(4);
    expect(h.scheduler.hasFreeSlot()).toBe(false);
    expect(h.scheduler.hasFreePrecheckSlot()).toBe(true);

    precheckGate.resolve();
    await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().prechecksInUse).toBe(0));
    expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1);

    promoteMode = 'promote';
    const deferredRun = await h.scheduler.runNow(prFollow.id, { deferToCaller: true });
    expect(slotResult).toBe(false);
    expect(deferredRun.deferred).toBe(true);
    expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(1);

    agentGate.resolve();
    await tickPromise;
    await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().slotsInUse).toBe(0));
    const promoted = await h.scheduler.runNow(prFollow.id, { deferToCaller: true });
    expect(slotResult).toBe(true);
    expect(promoted.deferred).toBeUndefined();

    await h.scheduler.stop();
  });

  it.each([
    { pool: 'precheck', duplicates: false },
    { pool: 'agent', duplicates: false },
    { pool: 'precheck', duplicates: true },
    { pool: 'agent', duplicates: true },
  ])('atomically admits automatic event arrivals in the $pool pool (duplicates=$duplicates)', async ({ pool, duplicates }) => {
    const cap = 2;
    const total = 6;
    const expectedStarts = duplicates ? 1 : cap;
    const runGate = Promise.withResolvers<void>();
    const readGate = Promise.withResolvers<void>();
    const h = makeHarness({
      maxConcurrentRuns: cap,
      maxConcurrentPrechecks: cap,
      runnerImpl: async () => {
        await runGate.promise;
        return { sessionId: '', skipped: true };
      },
    });
    const input = { ...baseInput, ...(pool === 'precheck' ? { preRunHook: { command: 'gate' } } : {}) };
    const first = await h.scheduler.create(input);
    const schedules = [first];
    for (let index = 1; index < total; index++) {
      schedules.push(duplicates ? first : await h.scheduler.create(input));
    }
    const get = h.storage.get.bind(h.storage);
    const reads = vi.spyOn(h.storage, 'get').mockImplementation(async (id) => {
      const schedule = await get(id);
      await readGate.promise;
      return schedule;
    });
    const webhook = { events: [{ deliveryId: 'delivery', event: 'push', receivedAt: h.clock.now() }], omitted: 0 };
    const watch = { kind: 'watch', source: 'pr-status', detail: 'https://github.com/example/project/pull/1' } as const;
    const runs = schedules.map((schedule, index) => h.scheduler.dispatchEvent(schedule.id, index % 2 === 0
      ? { kind: 'webhook', webhook }
      : { kind: 'watch', trigger: watch, expectedSchedule: schedule }));
    try {
      expect(reads).toHaveBeenCalledTimes(total);
      readGate.resolve();
      await vi.waitFor(() => expect(h.runner.fire).toHaveBeenCalledTimes(expectedStarts));
      const snapshot = h.scheduler.getRuntimeSnapshot();
      expect(snapshot.prechecksInUse).toBe(pool === 'precheck' ? expectedStarts : 0);
      expect(snapshot.slotsInUse).toBe(pool === 'agent' ? expectedStarts : 0);
      runGate.resolve();
      const results = await Promise.all(runs);
      expect(results.filter((result) => !result.deferred)).toHaveLength(expectedStarts);
      expect(h.runner.fire).toHaveBeenCalledTimes(expectedStarts);
      if (duplicates) expect(await h.storage.listRuns(first.id)).toHaveLength(1);
    } finally {
      readGate.resolve();
      runGate.resolve();
      await Promise.all(runs);
      await h.scheduler.stop();
    }
  });

  it.each([
    { pool: 'agent', first: 'timed' },
    { pool: 'precheck', first: 'timed' },
    { pool: 'agent', first: 'event' },
    { pool: 'precheck', first: 'event' },
  ])('shares $pool admission between timed and external runs before persistence ($first first)', async ({ pool, first }) => {
    const h = makeHarness({ maxConcurrentRuns: 1, maxConcurrentPrechecks: 1 });
    const input = { ...baseInput, ...(pool === 'precheck' ? { preRunHook: { command: 'gate' } } : {}) };
    const a = await h.scheduler.create(input);
    const b = await h.scheduler.create(input);
    h.clock.setTo(a.nextFireAt! + 1);
    const insertStarted = Promise.withResolvers<void>();
    const insertGate = Promise.withResolvers<void>();
    const insertRun = h.storage.insertRun.bind(h.storage);
    vi.spyOn(h.storage, 'insertRun').mockImplementationOnce(async (run) => {
      insertStarted.resolve();
      await insertGate.promise;
      return insertRun(run);
    });
    const webhook = { events: [{ deliveryId: 'mixed', event: 'push', receivedAt: h.clock.now() }], omitted: 0 };
    const dispatch = (id: string) => h.scheduler.dispatchEvent(id, { kind: 'webhook', webhook });
    const pending = first === 'timed' ? h.scheduler.tick() : dispatch(a.id);
    try {
      await insertStarted.promise;
      const snapshot = h.scheduler.getRuntimeSnapshot();
      expect(snapshot.slotsInUse).toBe(pool === 'agent' ? 1 : 0);
      expect(snapshot.prechecksInUse).toBe(pool === 'precheck' ? 1 : 0);
      expect(await dispatch(a.id)).toMatchObject({ deferred: true });
      expect(await dispatch(b.id)).toMatchObject({ deferred: true });
      await h.scheduler.tick();
      expect(h.runner.fire).not.toHaveBeenCalled();
      expect(h.storage.runs.size).toBe(0);
      insertGate.resolve();
      await pending;
      expect(h.runner.fire).toHaveBeenCalledTimes(1);
      expect(await h.storage.listRuns(a.id)).toHaveLength(1);
      expect(await h.storage.listRuns(b.id)).toHaveLength(0);
      await h.scheduler.tick();
      if (first === 'event') {
        expect(await h.storage.listRuns(a.id)).toHaveLength(2);
        await h.scheduler.tick();
      }
      expect(await h.storage.listRuns(b.id)).toHaveLength(1);
    } finally {
      insertGate.resolve();
      await pending;
      await h.scheduler.stop();
    }
  });

  it.each(['timed', 'event'] as const)('rejects cross-source duplicate admission with spare slots (%s first)', async (first) => {
    const h = makeHarness({ maxConcurrentRuns: 2 });
    const schedule = await h.scheduler.create(baseInput);
    h.clock.setTo(schedule.nextFireAt! + 1);
    const gate = Promise.withResolvers<void>();
    const insert = h.storage.insertRun.bind(h.storage);
    const spy = vi.spyOn(h.storage, 'insertRun').mockImplementationOnce(async (run) => {
      await gate.promise;
      return insert(run);
    });
    const webhook = { events: [{ deliveryId: 'duplicate', event: 'push', receivedAt: h.clock.now() }], omitted: 0 };
    const dispatch = () => h.scheduler.dispatchEvent(schedule.id, { kind: 'webhook', webhook });
    const pending = first === 'timed' ? h.scheduler.tick() : dispatch();
    try {
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
      expect(h.scheduler.hasFreeSlot()).toBe(true);
      if (first === 'timed') expect(await dispatch()).toMatchObject({ deferred: true });
      else await h.scheduler.tick();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(h.runner.fire).not.toHaveBeenCalled();
      gate.resolve();
      await pending;
      expect(await h.storage.listRuns(schedule.id)).toHaveLength(1);
    } finally {
      gate.resolve();
      await pending;
      await h.scheduler.stop();
    }
  });

  it.each([false, true] as const)('preserves manual runNow bypass on precheck promotion when Agent pool is full (passive=%s)', async (passive) => {
    const blockerStarted = Promise.withResolvers<void>();
    const blockerGate = Promise.withResolvers<void>();
    const promotionResults: Array<boolean | undefined> = [];
    const h = makeHarness({
      maxConcurrentRuns: 1,
      maxConcurrentPrechecks: 4,
      passive,
      runnerImpl: async (schedule, ctx) => {
        if (!schedule.preRunHook) {
          blockerStarted.resolve();
          await blockerGate.promise;
          return { sessionId: 'blocker-session' };
        }
        const acquired = ctx.acquireExecutionSlot?.();
        promotionResults.push(acquired);
        return acquired
          ? { sessionId: 'manual-promoted-session' }
          : { sessionId: '', deferred: true, deferReason: 'concurrency-gate' };
      },
    });
    const blocker = await h.scheduler.create(baseInput);
    const hooked = await h.scheduler.create({ ...baseInput, preRunHook: { command: 'gate' } });
    const blockerRun = h.scheduler.runNow(blocker.id);
    try {
      await blockerStarted.promise;
      expect(h.scheduler.hasFreeSlot()).toBe(false);

      const autoWatch = await h.scheduler.runNow(hooked.id, {
        trigger: { kind: 'watch', source: 'pr-status', detail: 'https://github.com/example/project/pull/1' },
        deferToCaller: true,
      });
      expect(autoWatch.deferred).toBe(true);
      expect(promotionResults).toEqual([false]);

      const manual = await h.scheduler.runNow(hooked.id);
      expect(manual.deferred).toBeUndefined();
      expect(promotionResults).toEqual([false, true]);
    } finally {
      blockerGate.resolve();
      await blockerRun;
      await h.scheduler.stop();
    }
  });

  it('accounts a manual precheck in the precheck pool while its run is being persisted', async () => {
    const persisting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const h = makeHarness({
      maxConcurrentRuns: 1,
      maxConcurrentPrechecks: 1,
      runnerImpl: async () => ({ sessionId: '', skipped: true }),
    });
    const hooked = await h.scheduler.create({ ...baseInput, preRunHook: { command: 'gate' } });
    const another = await h.scheduler.create({ ...baseInput, preRunHook: { command: 'gate' } });
    const insert = h.storage.insertRun.bind(h.storage);
    vi.spyOn(h.storage, 'insertRun').mockImplementation(async (run) => {
      if (run.scheduleId === hooked.id) {
        persisting.resolve();
        await release.promise;
      }
      return insert(run);
    });
    const running = h.scheduler.runNow(hooked.id);
    try {
      await persisting.promise;
      expect(h.scheduler.getRuntimeSnapshot()).toMatchObject({ slotsInUse: 0, prechecksInUse: 1 });
      expect(await h.scheduler.runNow(another.id, {
        deferToCaller: true,
        trigger: { kind: 'watch', source: 'pr-status', detail: 'https://github.com/example/project/pull/1' },
      })).toMatchObject({ deferred: true });
      expect(await h.storage.listRuns(another.id)).toEqual([]);
    } finally {
      release.resolve();
      await running;
      await h.scheduler.stop();
    }
  });

  it('reserves webhook prechecks from storage and holds no Agent slot after refused promotion', async () => {
    const agent = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const agentStarted = Promise.withResolvers<void>();
    const gateStarting = Promise.withResolvers<void>();
    const h = makeHarness({
      maxConcurrentRuns: 1,
      maxConcurrentPrechecks: 1,
      runnerImpl: async (schedule, ctx) => {
        if (!schedule.preRunHook) {
          agentStarted.resolve();
          await agent.promise;
          return { sessionId: 'agent' };
        }
        gateStarting.resolve();
        await gate.promise;
        return ctx.acquireExecutionSlot?.()
          ? { sessionId: 'promoted' }
          : { sessionId: '', deferred: true, deferReason: 'concurrency-gate' };
      },
    });
    const agentSchedule = await h.scheduler.create(baseInput);
    const first = await h.scheduler.create(baseInput);
    await h.storage.update(first.id, { preRunHook: { command: 'gate' } });
    const second = await h.scheduler.create({ ...baseInput, preRunHook: { command: 'gate' } });
    const webhook = { events: [{ deliveryId: 'delivery', event: 'push', receivedAt: h.clock.now() }], omitted: 0 };
    const agentRun = h.scheduler.runNow(agentSchedule.id);
    await agentStarted.promise;
    const firstRun = h.scheduler.runNow(first.id, { webhook, deferToCaller: true });
    try {
      await vi.waitFor(() => expect(h.scheduler.getRuntimeSnapshot().prechecksInUse).toBe(1));
      await gateStarting.promise;
      const secondRun = await h.scheduler.runNow(second.id, { webhook, deferToCaller: true });
      expect(secondRun.deferred).toBe(true);
      expect(await h.scheduler.listRuns(second.id)).toEqual([]);
      const slotCounts: number[] = [];
      const deleteRun = h.storage.deleteRun.bind(h.storage);
      vi.spyOn(h.storage, 'deleteRun').mockImplementation((...args) => {
        slotCounts.push(h.scheduler.getRuntimeSnapshot().slotsInUse);
        return deleteRun(...args);
      });
      gate.resolve();
      expect(await firstRun).toMatchObject({ deferred: true });
      expect(slotCounts).toEqual([1]);
    } finally {
      gate.resolve();
      agent.resolve();
      await Promise.all([firstRun, agentRun]);
      await h.scheduler.stop();
    }
  });

  it.each([
    { label: 'long interval', intervalMs: 300_000, hintMs: 4 * 3_600_000 },
    { label: 'short cron', intervalMs: undefined, hintMs: 30_000 },
  ])('keeps a $label hook hint across restart', async ({ intervalMs, hintMs }) => {
    const h = makeHarness({
      runnerImpl: async () => ({ sessionId: '', skipped: true, nextCheckAt: h.clock.now() + hintMs }),
    });
    try {
      await h.scheduler.start();
      const schedule = await h.scheduler.create({
        ...baseInput, intervalMs, cronExpr: '*/5 * * * *', preRunHook: { command: 'gate' },
      });
      h.clock.setTo(schedule.nextFireAt!);
      const nextCheckAt = h.clock.now() + hintMs;
      await h.scheduler.tick();
      expect((await h.storage.get(schedule.id))?.nextFireAt).toBe(nextCheckAt);
      await h.scheduler.stop();
      h.clock.setTo(h.clock.now() + 1_000);
      await h.scheduler.start();
      expect((await h.storage.get(schedule.id))?.nextFireAt).toBe(nextCheckAt);
    } finally {
      await h.scheduler.stop();
    }
  });

  it.each([
    { cadence: 'interval', hintOffset: 360_000, deadlineOffset: 360_000, expectedOffset: 300_000 },
    { cadence: 'interval', hintOffset: 4 * 3_600_000, deadlineOffset: 360_000, expectedOffset: 300_000 },
    { cadence: 'interval', hintOffset: 360_000, deadlineOffset: 240_000, expectedOffset: undefined },
    { cadence: 'cron', hintOffset: 360_000, deadlineOffset: 360_000, expectedOffset: 300_000 },
    { cadence: 'cron', hintOffset: 4 * 3_600_000, deadlineOffset: 360_000, expectedOffset: 300_000 },
    { cadence: 'cron', hintOffset: 360_000, deadlineOffset: 300_000, expectedOffset: undefined },
  ])('restores $cadence cadence for a persisted hint at +$hintOffset with deadline +$deadlineOffset', async ({
    cadence, hintOffset, deadlineOffset, expectedOffset,
  }) => {
    const h = makeHarness();
    const now = Date.UTC(2026, 6, 1, 10);
    h.clock.setTo(now);
    try {
      const schedule = await h.scheduler.create({
        ...baseInput,
        cronExpr: '*/5 * * * *',
        intervalMs: cadence === 'interval' ? 300_000 : undefined,
        preRunHook: { command: 'gate' },
      });
      await h.storage.update(schedule.id, {
        lastFinishedAt: now,
        nextFireAt: now + hintOffset,
        expireAt: now + deadlineOffset,
      });

      await h.scheduler.start();
      expect((await h.storage.get(schedule.id))?.nextFireAt).toBe(expectedOffset === undefined ? undefined : now + expectedOffset);
    } finally {
      await h.scheduler.stop();
    }
  });

  it.each(['timer', 'pr-watch'] as const)('publishes the pulled-back %s skip nextFireAt when webhook delivery degrades during a precheck', async (source) => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const h = makeHarness({
      runnerImpl: async () => {
        started.resolve();
        await gate.promise;
        return { sessionId: '', skipped: true, nextCheckAt: h.clock.now() + 4 * 3_600_000 };
      },
    });
    await h.scheduler.start();
    const url = 'https://github.com/example/project/pull/1';
    const schedule = await h.scheduler.create({
      ...baseInput,
      intervalMs: 300_000,
      prTrigger: { url, change: 'any' },
      preRunHook: { command: 'gate' },
    });
    h.clock.setTo(schedule.nextFireAt!);
    const normalNextAt = h.clock.now() + 300_000;
    const skipped = vi.fn();
    h.scheduler.on('skipped', skipped);
    const running = source === 'timer'
      ? h.scheduler.tick()
      : h.scheduler.runNow(schedule.id, {
          trigger: { kind: 'watch', source: 'pr-status', detail: url },
          deferToCaller: true,
        });
    try {
      await started.promise;
      expect(await h.scheduler.rearmDeferredPrSchedules([url])).toBe(0);
      gate.resolve();
      await running;
      expect((await h.storage.get(schedule.id))?.nextFireAt).toBe(normalNextAt);
      expect(skipped).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        scheduleId: schedule.id,
        nextFireAt: normalNextAt,
      }));
    } finally {
      gate.resolve();
      await running;
      await h.scheduler.stop();
    }
  });

  it.each([
    { source: 'timer', cadence: 'interval', hint: 'beyond', hasNext: true },
    { source: 'timer', cadence: 'cron', hint: 'at', hasNext: true },
    { source: 'pr-watch', cadence: 'interval', hint: 'at', hasNext: true },
    { source: 'pr-watch', cadence: 'cron', hint: 'beyond', hasNext: true },
    { source: 'timer', cadence: 'interval', hint: 'beyond', hasNext: false },
    { source: 'pr-watch', cadence: 'cron', hint: 'at', hasNext: false },
  ])('uses the remaining $cadence cadence after a $source hint $hint the deadline (remaining slot=$hasNext)', async ({ source, cadence, hint, hasNext }) => {
    const fireAt = Date.UTC(2026, 6, 1, 10, 5);
    const intervalMs = 300_000;
    const nextAt = fireAt + intervalMs;
    const expireAt = hasNext ? nextAt + intervalMs : nextAt;
    const url = 'https://github.com/example/project/pull/1';
    const h = makeHarness({
      runnerImpl: async () => ({
        sessionId: '', skipped: true, nextCheckAt: expireAt + (hint === 'beyond' ? intervalMs : 0),
      }),
    });
    h.clock.setTo(fireAt - intervalMs);
    await h.scheduler.start();
    try {
      const schedule = await h.scheduler.create({
        ...baseInput,
        cronExpr: '*/5 * * * *',
        intervalMs: cadence === 'interval' ? intervalMs : undefined,
        expireAt,
        prTrigger: { url, change: 'any' },
        preRunHook: { command: 'gate' },
      });
      expect(schedule.nextFireAt).toBe(fireAt);
      h.clock.setTo(fireAt);
      const skipped = vi.fn();
      h.scheduler.on('skipped', skipped);
      if (source === 'timer') await h.scheduler.tick();
      else await h.scheduler.runNow(schedule.id, {
        trigger: { kind: 'watch', source: 'pr-status', detail: url }, deferToCaller: true,
      });
      const expectedNext = hasNext ? nextAt : undefined;
      expect((await h.storage.get(schedule.id))?.nextFireAt).toBe(expectedNext);
      expect(skipped).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        scheduleId: schedule.id, nextFireAt: expectedNext,
      }));
      expect(await h.scheduler.rearmDeferredPrSchedules([url])).toBe(0);
      h.clock.setTo(nextAt);
      await h.scheduler.tick();
      expect(h.runner.fire).toHaveBeenCalledTimes(hasNext ? 2 : 1);
    } finally {
      await h.scheduler.stop();
    }
  });

  it.each(['timer', 'pr-watch'] as const)('publishes the corrected %s skip time when webhook delivery degrades during persistence', async (source) => {
    const writeStarted = Promise.withResolvers<void>();
    const writeGate = Promise.withResolvers<void>();
    const url = 'https://github.com/example/project/pull/1';
    const h = makeHarness({
      runnerImpl: async () => ({ sessionId: '', skipped: true, nextCheckAt: h.clock.now() + 4 * 3_600_000 }),
    });
    await h.scheduler.start();
    const schedule = await h.scheduler.create({
      ...baseInput, intervalMs: 300_000, prTrigger: { url, change: 'any' }, preRunHook: { command: 'gate' },
    });
    h.clock.setTo(schedule.nextFireAt!);
    const stretchedAt = h.clock.now() + 4 * 3_600_000;
    const normalNextAt = h.clock.now() + 300_000;
    const update = h.storage.update.bind(h.storage);
    vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
      if (patch.nextFireAt === stretchedAt) {
        writeStarted.resolve();
        await writeGate.promise;
      }
      return update(id, patch, expected);
    });
    const skipped = vi.fn();
    h.scheduler.on('skipped', skipped);
    const running = source === 'timer' ? h.scheduler.tick() : h.scheduler.runNow(schedule.id, {
      trigger: { kind: 'watch', source: 'pr-status', detail: url }, deferToCaller: true,
    });
    try {
      await writeStarted.promise;
      expect(await h.scheduler.rearmDeferredPrSchedules([url])).toBe(0);
      writeGate.resolve();
      await running;
      expect((await h.scheduler.get(schedule.id))?.nextFireAt).toBe(normalNextAt);
      expect(skipped).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        scheduleId: schedule.id, nextFireAt: normalNextAt,
      }));
    } finally {
      writeGate.resolve();
      await running;
      await h.scheduler.stop();
    }
  });

  it('honors dynamic getMaxConcurrentRuns, nextCheckAt skip replanning, and rearmDeferredPrSchedules', async () => {
    const t0 = Date.UTC(2026, 6, 1, 10, 0, 0);
    let dynamicCap = 12;
    let skipNextCheckAt: number | undefined;
    const h = makeHarness({
      getMaxConcurrentRuns: () => dynamicCap,
      runnerImpl: async () => ({
        sessionId: '',
        skipped: true,
        resultText: 'not-due',
        ...(skipNextCheckAt !== undefined ? { nextCheckAt: skipNextCheckAt } : {}),
      }),
    });
    h.clock.setTo(t0);
    await h.scheduler.start();

    expect(h.scheduler.getRuntimeSnapshot().maxConcurrentRuns).toBe(12);
    dynamicCap = 20;
    expect(h.scheduler.getRuntimeSnapshot().maxConcurrentRuns).toBe(20);

    const prUrl = 'https://github.com/makecindy/cindy/pull/15600';
    const sch = await h.scheduler.create({
      ...baseInput,
      name: 'Follow PR #15600',
      cronExpr: '*/5 * * * *',
      prTrigger: { url: prUrl, change: 'any' },
      preRunHook: { command: 'node gate.mjs' },
    });

    const fireTime = sch.nextFireAt!;
    h.clock.setTo(fireTime);
    skipNextCheckAt = fireTime + 4 * 3_600_000;
    await h.scheduler.tick();
    await vi.waitFor(async () => {
      const updated = await h.scheduler.get(sch.id);
      expect(updated?.nextFireAt).toBe(skipNextCheckAt);
    });

    skipNextCheckAt = fireTime + 72 * 3_600_000;
    await h.scheduler.runNow(sch.id, {
      trigger: { kind: 'watch', source: 'pr-status', detail: prUrl },
      deferToCaller: true,
    });
    await vi.waitFor(async () => {
      const updated = await h.scheduler.get(sch.id);
      expect(updated?.nextFireAt).toBe(fireTime + 24 * 3_600_000);
    });

    const rearmed = await h.scheduler.rearmDeferredPrSchedules([prUrl]);
    expect(rearmed).toBe(1);
    const afterRearm = await h.scheduler.get(sch.id);
    expect(afterRearm!.nextFireAt!).toBeLessThanOrEqual(fireTime + 5 * 60_000);

    await h.scheduler.stop();
  });

  it('does not rearm a normal PR interval aligned to its original phase after backlog', async () => {
    const h = makeHarness({ runnerImpl: async () => ({ sessionId: '', skipped: true }) });
    const intervalMs = 300_000;
    const url = 'https://github.com/example/project/pull/1';
    try {
      await h.scheduler.start();
      const schedule = await h.scheduler.create({
        ...baseInput, intervalMs, prTrigger: { url, change: 'any' }, preRunHook: { command: 'gate' },
      });
      h.clock.setTo(schedule.nextFireAt! + intervalMs / 2);
      await h.scheduler.tick();
      const normalNext = h.clock.now() + intervalMs * 1.5;
      expect((await h.storage.get(schedule.id))?.nextFireAt).toBe(normalNext);
      expect(await h.scheduler.rearmDeferredPrSchedules([url])).toBe(0);
      expect((await h.storage.get(schedule.id))?.nextFireAt).toBe(normalNext);
    } finally {
      await h.scheduler.stop();
    }
  });

  it('protects a manual run and an edit while both are still loading expired schedules', async () => {
    const h = makeHarness();
    const running = await h.scheduler.create(baseInput);
    const editing = await h.scheduler.create(baseInput);
    for (const { id } of [running, editing]) {
      await h.storage.update(id, { status: 'expired', nextFireAt: undefined });
    }
    const prune = vi.fn<NonNullable<ScheduleStorage['pruneExpiredSchedules']>>().mockResolvedValue([]);
    h.storage.pruneExpiredSchedules = prune;
    await h.scheduler.start();
    const hold = Promise.withResolvers<void>();
    const get = h.storage.get.bind(h.storage);
    const waitForRead = async (id: string) => { await hold.promise; return get(id); };
    vi.spyOn(h.storage, 'get').mockImplementationOnce(waitForRead).mockImplementationOnce(waitForRead);
    const run = h.scheduler.runNow(running.id);
    const edit = h.scheduler.update(editing.id, { name: 'Edited' });
    try {
      await h.scheduler.tick();
      expect(h.storage.runs.size).toBe(0);
      expect(prune.mock.calls[0][2]).toEqual(expect.arrayContaining([running.id, editing.id]));
    } finally {
      hold.resolve();
      await Promise.all([run, edit]).finally(() => h.scheduler.stop());
    }
  });

  it('holds edits and manual runs admitted after the snapshot until the expired cleanup settles', async () => {
    const h = makeHarness();
    const late = await h.scheduler.create(baseInput);
    await h.storage.update(late.id, { status: 'expired', nextFireAt: undefined });
    const pending = Promise.withResolvers<string[]>();
    const prune = vi.fn<NonNullable<ScheduleStorage['pruneExpiredSchedules']>>().mockReturnValue(pending.promise);
    h.storage.pruneExpiredSchedules = prune;
    await h.scheduler.start();
    try {
      await h.scheduler.tick();
      expect(prune).toHaveBeenCalledTimes(1);
      const get = vi.spyOn(h.storage, 'get');
      const edit = h.scheduler.update(late.id, { name: 'Edited' });
      const run = h.scheduler.runNow(late.id);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(get).not.toHaveBeenCalled();
      expect(h.storage.runs.size).toBe(0);
      pending.resolve([]);
      await Promise.all([edit, run]);
      expect(get).toHaveBeenCalled();
    } finally {
      pending.resolve([]);
      await h.scheduler.stop();
    }
  });

  it('drains expired history in bounded batches without overlapping or publishing after shutdown', async () => {
    const h = makeHarness();
    const now = Date.UTC(2026, 11, 21);
    h.clock.setTo(now);
    const first = Promise.withResolvers<string[]>();
    const prune = vi.fn<NonNullable<ScheduleStorage['pruneExpiredSchedules']>>()
      .mockReturnValueOnce(first.promise)
      .mockImplementationOnce(async (_, limit) => Array.from({ length: limit }, (__, i) => String(i)))
      .mockResolvedValue([]);
    h.storage.pruneExpiredSchedules = prune;
    const changes: string[] = [];
    h.scheduler.on('changed', e => changes.push(e.scheduleId));
    await h.scheduler.start();
    try {
      await h.scheduler.tick();
      expect(prune).toHaveBeenCalledWith(now - 7 * 86_400_000, 16, []);
      h.clock.setTo(now + 86_400_000);
      await h.scheduler.tick();
      expect(prune).toHaveBeenCalledTimes(1);
      await h.scheduler.stop();
      first.resolve(['stale']);
      await first.promise;
      expect(changes).toEqual([]);
      await h.scheduler.start();
      await h.scheduler.tick();
      expect(changes).toEqual(Array.from({ length: 16 }, (_, i) => String(i)));
      await h.scheduler.tick();
      expect(prune).toHaveBeenCalledTimes(2);
      h.clock.setTo(now + 86_400_000 + 60_000);
      await h.scheduler.tick();
      expect(prune).toHaveBeenCalledTimes(3);
      h.clock.setTo(now + 86_400_000 + 3600_000);
      await h.scheduler.tick();
      expect(prune).toHaveBeenCalledTimes(3);
      h.clock.setTo(now + 86_400_000 + 7 * 3600_000);
      await h.scheduler.tick();
      expect(prune).toHaveBeenCalledTimes(4);
      expect(h.fireCalls).toEqual([]);
    } finally {
      await h.scheduler.stop();
    }
  });

  it('invokes storage.pruneOldSkippedRuns opportunistically on a 6h cadence', async () => {
    const t0 = Date.UTC(2026, 6, 1, 10, 0, 0);
    const pruneCalls: Array<{ olderThanMs: number; keepPerSchedule?: number }> = [];
    const h = makeHarness();
    h.clock.setTo(t0);
    h.storage.pruneOldSkippedRuns = async (olderThanMs, keepPerSchedule) => {
      pruneCalls.push({ olderThanMs, keepPerSchedule });
      return 5;
    };
    await h.scheduler.start();

    await h.scheduler.tick();
    await vi.waitFor(() => expect(pruneCalls.length).toBe(1));
    expect(pruneCalls[0]).toEqual({
      olderThanMs: t0 - 8 * 24 * 60 * 60_000,
      keepPerSchedule: 50,
    });

    h.clock.setTo(t0 + 2 * 3_600_000);
    await h.scheduler.tick();
    expect(pruneCalls.length).toBe(1);

    h.clock.setTo(t0 + 6 * 3_600_000 + 1);
    await h.scheduler.tick();
    await vi.waitFor(() => expect(pruneCalls.length).toBe(2));

    await h.scheduler.stop();
  });

  it('releases the skipped-prune in-flight lock after a failed prune and retries 6h later', async () => {
    const t0 = Date.UTC(2026, 6, 1, 10, 0, 0);
    const pruneCalls: number[] = [];
    const warn = vi.fn();
    const h = makeHarness({ logger: { warn } });
    h.clock.setTo(t0);
    h.storage.pruneOldSkippedRuns = async (olderThanMs) => {
      pruneCalls.push(olderThanMs);
      throw new Error('db request timed out');
    };
    await h.scheduler.start();

    await h.scheduler.tick();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(
      'scheduler: pruneOldSkippedRuns failed (non-fatal)',
      expect.anything(),
    ));
    expect(pruneCalls).toEqual([t0 - 8 * 24 * 60 * 60_000]);

    h.clock.setTo(t0 + 3 * 3_600_000);
    await h.scheduler.tick();
    expect(pruneCalls.length).toBe(1);

    h.clock.setTo(t0 + 6 * 3_600_000 + 1);
    await h.scheduler.tick();
    await vi.waitFor(() => expect(pruneCalls.length).toBe(2));
    expect(pruneCalls[1]).toBe(t0 + 6 * 3_600_000 + 1 - 8 * 24 * 60 * 60_000);

    await h.scheduler.stop();
  });
});

describe('persistent pre-run hook failure bounded exponential backoff', () => {
  const baseBlockHook = {
    status: 'failed' as const,
    decision: 'block' as const,
    exitCode: null as number | null,
    durationMs: 5,
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    aborted: false,
  };

  it('backs off 15m -> 30m -> 60m after 3 consecutive same-class failures, ignores hostOnly synthetic passes, and resets on recovery/manual/update', async () => {
    const startMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    let nextOutcome:
      | { kind: 'persistent'; spawnError?: string; error?: string; includeHostOnly?: boolean }
      | { kind: 'transient' }
      | { kind: 'skip'; nextCheckAt?: number } = {
        kind: 'persistent',
        spawnError: 'working directory does not exist: /removed/wt',
        includeHostOnly: true,
      };

    const h = makeHarness({
      runnerImpl: async (_schedule, ctx) => {
        if (nextOutcome.kind === 'persistent') {
          if (nextOutcome.includeHostOnly) {
            await ctx.onPreRunHookCompleted?.({
              ...baseBlockHook,
              status: 'passed',
              decision: 'run',
              exitCode: 0,
              automationHost: { reason: 'HOST_VERIFIED', hostOnly: true },
            });
          }
          await ctx.onPreRunHookCompleted?.({
            ...baseBlockHook,
            spawnError: nextOutcome.spawnError,
            error: nextOutcome.error ?? nextOutcome.spawnError,
          });
          throw new Error(`pre-run hook failed: ${nextOutcome.error ?? nextOutcome.spawnError}`);
        }
        if (nextOutcome.kind === 'transient') {
          await ctx.onPreRunHookCompleted?.({
            ...baseBlockHook,
            exitCode: 1,
            stderr: 'HTTP 503 Service Unavailable',
          });
          throw new Error('pre-run hook failed: HTTP 503 Service Unavailable');
        }
        await ctx.onPreRunHookCompleted?.({
          ...baseBlockHook,
          status: 'skipped',
          decision: 'skip',
          exitCode: 2,
          checkSucceeded: true,
          ...(nextOutcome.nextCheckAt !== undefined ? { nextCheckAt: nextOutcome.nextCheckAt } : {}),
        });
        return {
          sessionId: '',
          skipped: true,
          ...(nextOutcome.nextCheckAt !== undefined ? { nextCheckAt: nextOutcome.nextCheckAt } : {}),
        };
      },
    });
    h.clock.setTo(startMs);
    await h.scheduler.start();

    try {
      const sch = await h.scheduler.create({
        ...baseInput,
        intervalMs: 5 * 60_000,
        preRunHook: { command: 'node /skills/check.mjs' },
      });

      const fireDue = async () => {
        const current = (await h.storage.get(sch.id))!;
        h.clock.setTo(current.nextFireAt!);
        await h.scheduler.tick();
        return (await h.storage.get(sch.id))!;
      };

      const after1 = await fireDue();
      expect(after1.nextFireAt! - after1.lastFinishedAt!).toBe(5 * 60_000);
      const after2 = await fireDue();
      expect(after2.nextFireAt! - after2.lastFinishedAt!).toBe(5 * 60_000);
      const after3 = await fireDue();
      expect(after3.nextFireAt! - after3.lastFinishedAt!).toBe(15 * 60_000);
      const after4 = await fireDue();
      expect(after4.nextFireAt! - after4.lastFinishedAt!).toBe(30 * 60_000);
      const after5 = await fireDue();
      expect(after5.nextFireAt! - after5.lastFinishedAt!).toBe(60 * 60_000);
      const after6 = await fireDue();
      expect(after6.nextFireAt! - after6.lastFinishedAt!).toBe(60 * 60_000);

      const updated = await h.scheduler.update(sch.id, {
        preRunHook: { command: 'node /skills/fixed-check.mjs' },
      });
      expect(updated.nextFireAt! - h.clock.now()).toBe(5 * 60_000);

      const afterReset1 = await fireDue();
      expect(afterReset1.nextFireAt! - afterReset1.lastFinishedAt!).toBe(5 * 60_000);

      nextOutcome = { kind: 'transient' };
      const afterTransient = await fireDue();
      expect(afterTransient.nextFireAt! - afterTransient.lastFinishedAt!).toBe(5 * 60_000);

      nextOutcome = {
        kind: 'persistent',
        spawnError: 'working directory does not exist: /removed/wt',
      };
      const afterPostTransient1 = await fireDue();
      expect(afterPostTransient1.nextFireAt! - afterPostTransient1.lastFinishedAt!).toBe(5 * 60_000);
      const afterPostTransient2 = await fireDue();
      expect(afterPostTransient2.nextFireAt! - afterPostTransient2.lastFinishedAt!).toBe(5 * 60_000);
      const afterPostTransient3 = await fireDue();
      expect(afterPostTransient3.nextFireAt! - afterPostTransient3.lastFinishedAt!).toBe(15 * 60_000);

      nextOutcome = { kind: 'skip' };
      await h.scheduler.runNow(sch.id);
      const afterManualRecovery = (await h.storage.get(sch.id))!;
      expect(afterManualRecovery.nextFireAt! - h.clock.now()).toBe(5 * 60_000);
    } finally {
      await h.scheduler.stop();
    }
  });

  it('classifies persistent env/config failures and excludes transient, aborted, timed_out, hostOnly, and generic failures', () => {
    const base = {
      status: 'failed' as const,
      decision: 'block' as const,
      exitCode: 1 as number | null,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: false,
    };
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      missingPlugin: { ghostId: 'cindy-github' },
    })).toBe('missing-plugin');
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      exitCode: null,
      spawnError: 'working directory does not exist: /removed/wt',
    })).toBe('workdir-unavailable');
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      exitCode: null,
      error: 'shell syntax error in command: unexpected EOF',
    })).toBe('shell-syntax');
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      exitCode: null,
      spawnError: 'spawn /missing/bin ENOENT',
    })).toBe('spawn-error');
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      exitCode: 127,
      stderr: '/bin/sh: node: command not found',
    })).toBe('command-not-found');
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      exitCode: 1,
      stderr: 'Error [ERR_MODULE_NOT_FOUND]: Cannot find module /x.mjs',
    })).toBe('command-not-found');
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      exitCode: 1,
      error: 'Node.js 18+ is required on PATH to run this pre-run check. Install Node.js 18+, add its executable directory to the PATH used to launch Cindy, and restart Cindy.',
      stderr: "'node' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。\r\n",
    })).toBe('command-not-found');
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      exitCode: 1,
      stderr: "'foo' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。\r\n",
    })).toBe('command-not-found');
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      prCheckDiagnosis: { kind: 'auth' },
    })).toBe('auth-config');
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      stderr: 'You are not logged into any GitHub hosts. Run gh auth login',
    })).toBe('auth-config');

    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      automationHost: { reason: 'HOST_UNAVAILABLE', hostOnly: true },
      spawnError: 'working directory does not exist: /x',
    })).toBeNull();
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      status: 'aborted',
      aborted: true,
      spawnError: 'working directory does not exist: /x',
    })).toBeNull();
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      status: 'timed_out',
      timedOut: true,
      stderr: 'command not found',
    })).toBeNull();
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      stderr: 'HTTP 503 Service Unavailable',
    })).toBeNull();
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      prCheckDiagnosis: { kind: 'rate-limit' },
    })).toBeNull();
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      stderr: 'custom business check failed',
    })).toBeNull();
    expect(classifyPersistentPrecheckHookFailure({
      ...base,
      status: 'skipped',
      decision: 'skip',
      exitCode: 2,
    })).toBeNull();

    for (const code of ['ETIMEDOUT', 'EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'ENOMEM', 'ECONNRESET', 'EPIPE']) {
      const transientSpawn = { ...base, exitCode: null, spawnError: `spawn /bin/sh ${code}` };
      expect(isTransientPrecheckHookFailure(transientSpawn)).toBe(true);
      expect(classifyPersistentPrecheckHookFailure(transientSpawn)).toBeNull();
      const uvTransientSpawn = {
        ...base,
        exitCode: null,
        spawnError: `${code}: resource temporarily unavailable, spawn '/bin/sh'`,
      };
      expect(isTransientPrecheckHookFailure(uvTransientSpawn)).toBe(true);
      expect(classifyPersistentPrecheckHookFailure(uvTransientSpawn)).toBeNull();
    }
    const workdirNamedLikeErrno = {
      ...base,
      exitCode: null,
      spawnError: 'working directory does not exist: /tmp/EAGAIN',
    };
    expect(isTransientPrecheckHookFailure(workdirNamedLikeErrno)).toBe(false);
    expect(classifyPersistentPrecheckHookFailure(workdirNamedLikeErrno)).toBe('workdir-unavailable');
    const multilineWorkdirNamedLikeErrno = {
      ...base,
      exitCode: null,
      spawnError: 'cannot access /foo\nworking directory EAGAIN',
    };
    expect(isTransientPrecheckHookFailure(multilineWorkdirNamedLikeErrno)).toBe(false);
    expect(classifyPersistentPrecheckHookFailure(multilineWorkdirNamedLikeErrno)).toBe('workdir-unavailable');
    const hyphenPathSpawn = {
      ...base,
      exitCode: null,
      spawnError: 'spawn /tmp/cannot access-working directory EAGAIN',
    };
    expect(isTransientPrecheckHookFailure(hyphenPathSpawn)).toBe(true);
    expect(classifyPersistentPrecheckHookFailure(hyphenPathSpawn)).toBeNull();
    for (const nonTransientSpawnError of [
      'spawn /tmp/EAGAIN/nonexistent-review-shell ENOENT',
      'spawn /tmp/my EAGAIN ENOENT',
      'spawn /tmp/EAGAIN',
    ]) {
      const exeNamedLikeErrno = {
        ...base,
        exitCode: null,
        spawnError: nonTransientSpawnError,
      };
      expect(isTransientPrecheckHookFailure(exeNamedLikeErrno)).toBe(false);
      expect(classifyPersistentPrecheckHookFailure(exeNamedLikeErrno)).toBe('spawn-error');
    }

    expect(isTransientPrecheckSpawnError(' \t\r\nError: EAGAIN: temporary failure\r\n\t ')).toBe(true);
    expect(isTransientPrecheckSpawnError('  spawn /bin/sh (ETIMEDOUT)]. \n')).toBe(true);
    expect(isTransientPrecheckSpawnError(' \t\r\n ')).toBe(false);
    expect(isTransientPrecheckSpawnError(`${'\t'.repeat(50_000)}ENOENT`)).toBe(false);
    expect(isTransientPrecheckSpawnError(`spawn /bin/sh ${' '.repeat(50_000)}ENOENT`)).toBe(false);
    expect(isTransientPrecheckSpawnError(`${'cannot access '.repeat(10_000)}EAGAIN`)).toBe(true);
    expect(isTransientPrecheckSpawnError(`${'cannot access '.repeat(10_000)}working directory EAGAIN`)).toBe(false);

    expect(computePersistentPrecheckBackoffMs(1)).toBeUndefined();
    expect(computePersistentPrecheckBackoffMs(2)).toBeUndefined();
    expect(computePersistentPrecheckBackoffMs(3)).toBe(15 * 60_000);
    expect(computePersistentPrecheckBackoffMs(4)).toBe(30 * 60_000);
    expect(computePersistentPrecheckBackoffMs(5)).toBe(60 * 60_000);
    expect(computePersistentPrecheckBackoffMs(9)).toBe(60 * 60_000);
    expect(computePersistentPrecheckBackoffMs(5, 20 * 60_000)).toBe(20 * 60_000);
  });

  it('backs off 15m -> 30m -> 60m on Windows missing-Node exit 1 failures and recovers immediately once Node becomes available', async () => {
    const startMs = Date.UTC(2026, 0, 1, 9, 0, 0);
    let nodeInstalled = false;
    const h = makeHarness({
      runnerImpl: async (_sch, ctx) => {
        if (nodeInstalled) {
          await ctx.onPreRunHookCompleted?.({
            status: 'skipped',
            decision: 'skip',
            exitCode: 2,
            checkSucceeded: true,
            durationMs: 25,
            stdout: 'CINDY_PRECHECK_OK\n',
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
            timedOut: false,
            aborted: false,
          });
          return { sessionId: '', skipped: true, resultText: 'pre-run hook exit 2' };
        }
        await ctx.onPreRunHookCompleted?.({
          status: 'failed',
          decision: 'block',
          exitCode: 1,
          durationMs: 39,
          stdout: '',
          stderr: "'node' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。\r\n",
          error: 'Node.js 18+ is required on PATH to run this pre-run check. Install Node.js 18+, add its executable directory to the PATH used to launch Cindy, and restart Cindy.',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
        });
        throw new Error('pre-run hook failed: Node.js 18+ is required on PATH');
      },
    });
    h.clock.setTo(startMs);
    await h.scheduler.start();
    try {
      const sch = await h.scheduler.create({
        ...baseInput,
        intervalMs: 5 * 60_000,
        preRunHook: { command: 'node "C:\\skills\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/org/repo/pull/28396' },
      });
      const fireDue = async () => {
        const current = (await h.storage.get(sch.id))!;
        h.clock.setTo(current.nextFireAt!);
        await h.scheduler.tick();
        return (await h.storage.get(sch.id))!;
      };

      const r1 = await fireDue();
      expect(r1.nextFireAt! - r1.lastFinishedAt!).toBe(5 * 60_000);
      const r2 = await fireDue();
      expect(r2.nextFireAt! - r2.lastFinishedAt!).toBe(5 * 60_000);
      const r3 = await fireDue();
      expect(r3.nextFireAt! - r3.lastFinishedAt!).toBe(15 * 60_000);
      const r4 = await fireDue();
      expect(r4.nextFireAt! - r4.lastFinishedAt!).toBe(30 * 60_000);
      const r5 = await fireDue();
      expect(r5.nextFireAt! - r5.lastFinishedAt!).toBe(60 * 60_000);

      nodeInstalled = true;
      const recovered = await fireDue();
      expect(recovered.nextFireAt! - recovered.lastFinishedAt!).toBe(5 * 60_000);
    } finally {
      await h.scheduler.stop();
    }
  });

  it('never pulls a slow daily cron earlier and resets streak when failure category changes', async () => {
    const startMs = Date.UTC(2026, 0, 1, 8, 59, 0);
    const categories: Array<'workdir' | 'syntax'> = ['workdir', 'workdir', 'syntax', 'syntax', 'syntax'];
    let callIdx = 0;
    const baseBlockHook = {
      status: 'failed' as const,
      decision: 'block' as const,
      exitCode: null as number | null,
      durationMs: 10,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      aborted: false,
    };
    const h = makeHarness({
      runnerImpl: async (_sch, ctx) => {
        const mode = categories[callIdx] ?? 'workdir';
        callIdx += 1;
        if (mode === 'workdir') {
          await ctx.onPreRunHookCompleted?.({
            ...baseBlockHook,
            spawnError: 'working directory does not exist: /removed',
            error: 'working directory does not exist: /removed',
          });
          throw new Error('pre-run hook failed: working directory does not exist');
        }
        await ctx.onPreRunHookCompleted?.({
          ...baseBlockHook,
          error: 'shell syntax error in command: bad token',
        });
        throw new Error('pre-run hook failed: shell syntax error');
      },
    });
    h.clock.setTo(startMs);
    await h.scheduler.start();
    try {
      const fast = await h.scheduler.create({
        ...baseInput,
        intervalMs: 5 * 60_000,
        preRunHook: { command: 'node /skills/check.mjs' },
      });
      const fireDue = async (id: string) => {
        const current = (await h.storage.get(id))!;
        h.clock.setTo(current.nextFireAt!);
        await h.scheduler.tick();
        return (await h.storage.get(id))!;
      };

      const f1 = await fireDue(fast.id);
      expect(f1.nextFireAt! - f1.lastFinishedAt!).toBe(5 * 60_000);
      const f2 = await fireDue(fast.id);
      expect(f2.nextFireAt! - f2.lastFinishedAt!).toBe(5 * 60_000);
      const f3 = await fireDue(fast.id);
      expect(f3.nextFireAt! - f3.lastFinishedAt!).toBe(5 * 60_000);
      const f4 = await fireDue(fast.id);
      expect(f4.nextFireAt! - f4.lastFinishedAt!).toBe(5 * 60_000);
      const f5 = await fireDue(fast.id);
      expect(f5.nextFireAt! - f5.lastFinishedAt!).toBe(15 * 60_000);

      await h.scheduler.pause(fast.id);
      callIdx = 10;
      const daily = await h.scheduler.create({
        ...baseInput,
        cronExpr: '0 9 * * *',
        timezone: 'UTC',
        preRunHook: { command: 'node /skills/daily.mjs' },
      });
      for (let i = 0; i < 4; i += 1) {
        const after = await fireDue(daily.id);
        expect(after.nextFireAt! - after.lastFinishedAt!).toBe(24 * 60 * 60_000);
      }
    } finally {
      await h.scheduler.stop();
    }
  });

  it('rearms persisted persistentBackoffUntil across restart even after hostOnly or manual failures, while preserving healthy 6h nextCheckAt hints', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    clock.setTo(startMs);
    let mode: 'fail' | 'hostOnlyFail' | 'skip6h' | 'skipPlain' = 'fail';
    const baseHook = {
      durationMs: 10,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      aborted: false,
    };
    const runner: ScheduleRunner = {
      fire: async (_sch, ctx) => {
        if (mode === 'fail') {
          await ctx.onPreRunHookCompleted?.({
            ...baseHook,
            status: 'failed',
            decision: 'block',
            exitCode: null,
            spawnError: 'working directory does not exist: /gone',
            error: 'working directory does not exist: /gone',
          });
          throw new Error('pre-run hook failed: working directory does not exist');
        }
        if (mode === 'hostOnlyFail') {
          await ctx.onPreRunHookCompleted?.({
            ...baseHook,
            status: 'failed',
            decision: 'block',
            exitCode: null,
            automationHost: { reason: 'HOST_UNAVAILABLE', hostOnly: true },
            error: 'host offline',
          });
          throw new Error('host offline');
        }
        const nextCheckAt = mode === 'skip6h' ? clock.now() + 6 * 60 * 60_000 : undefined;
        await ctx.onPreRunHookCompleted?.({
          ...baseHook,
          status: 'skipped',
          decision: 'skip',
          exitCode: 2,
          checkSucceeded: true,
          ...(nextCheckAt !== undefined ? { nextCheckAt } : {}),
        });
        return { sessionId: '', skipped: true, ...(nextCheckAt !== undefined ? { nextCheckAt } : {}) };
      },
    };
    const s1 = new Scheduler({ storage, runner, clock });
    await s1.start();
    const backedOffSch = await s1.create({
      ...baseInput,
      intervalMs: 5 * 60_000,
      preRunHook: { command: 'node /skills/check.mjs' },
    });

    for (let i = 0; i < 3; i += 1) {
      const cur = (await storage.get(backedOffSch.id))!;
      clock.setTo(cur.nextFireAt!);
      await s1.tick();
    }
    const after3 = (await storage.get(backedOffSch.id))!;
    expect(after3.nextFireAt! - after3.lastFinishedAt!).toBe(15 * 60_000);
    const runsAfter3 = await storage.listRuns(backedOffSch.id, 5);
    expect(runsAfter3[0]?.preRunHookResult?.persistentBackoffUntil).toBe(after3.nextFireAt);

    mode = 'hostOnlyFail';
    await s1.runNow(backedOffSch.id);
    mode = 'fail';
    await s1.runNow(backedOffSch.id);

    const healthySch = await s1.create({
      ...baseInput,
      name: 'healthy-6h',
      intervalMs: 5 * 60_000,
      preRunHook: { command: 'node /skills/pr-check.mjs' },
    });
    mode = 'skip6h';
    const healthyCur = (await storage.get(healthySch.id))!;
    clock.setTo(healthyCur.nextFireAt!);
    await s1.tick();
    const healthyAfter6h = (await storage.get(healthySch.id))!;
    const expectedHealthyNext = healthyAfter6h.nextFireAt!;
    expect(expectedHealthyNext - healthyAfter6h.lastFinishedAt!).toBe(6 * 60 * 60_000);

    mode = 'fail';
    await s1.runNow(healthySch.id);
    expect((await storage.get(healthySch.id))!.nextFireAt).toBe(expectedHealthyNext);

    await s1.stop();

    const s2 = new Scheduler({ storage, runner, clock });
    await s2.start();
    try {
      expect((await storage.get(backedOffSch.id))!.nextFireAt).toBe(after3.nextFireAt);
      expect((await storage.get(healthySch.id))!.nextFireAt).toBe(expectedHealthyNext);

      const updatedHealthy = await s2.update(healthySch.id, { workingDir: '/new/dir' });
      expect(updatedHealthy.nextFireAt).toBe(expectedHealthyNext);

      mode = 'skipPlain';
      await s2.runNow(healthySch.id);
      expect((await storage.get(healthySch.id))!.nextFireAt).toBe(expectedHealthyNext);

      await s2.runNow(backedOffSch.id);
      expect((await storage.get(backedOffSch.id))!.nextFireAt! - clock.now()).toBe(5 * 60_000);

      mode = 'fail';
      for (let i = 0; i < 3; i += 1) {
        const cur = (await storage.get(backedOffSch.id))!;
        clock.setTo(cur.nextFireAt!);
        await s2.tick();
      }
      const backedOffAgain = (await storage.get(backedOffSch.id))!;
      expect(backedOffAgain.nextFireAt! - backedOffAgain.lastFinishedAt!).toBe(15 * 60_000);
      await s2.stop();

      const s3 = new Scheduler({ storage, runner, clock });
      await s3.start();
      try {
        const fixedByUpdate = await s3.update(backedOffSch.id, { workingDir: '/restored/dir' });
        expect(fixedByUpdate.nextFireAt! - clock.now()).toBe(5 * 60_000);
      } finally {
        await s3.stop();
      }
    } finally {
      await s2.stop();
    }
  });

  it('prevents a late in-flight persistent failure from applying backoff or recreating a streak after update()', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    let callCount = 0;
    let releaseThirdBeforeHook!: () => void;
    let releaseThirdAfterHook!: () => void;
    let thirdHookCompleted!: () => void;
    const thirdHookDone = new Promise<void>((resolve) => { thirdHookCompleted = resolve; });
    const baseBlockHook = {
      status: 'failed' as const,
      decision: 'block' as const,
      exitCode: null as number | null,
      durationMs: 10,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      aborted: false,
      spawnError: 'working directory does not exist: /removed',
      error: 'working directory does not exist: /removed',
    };
    const h = makeHarness({
      runnerImpl: async (_sch, ctx) => {
        callCount += 1;
        if (callCount === 3) {
          await new Promise<void>((resolve) => { releaseThirdBeforeHook = resolve; });
          await ctx.onPreRunHookCompleted?.(baseBlockHook);
          thirdHookCompleted();
          await new Promise<void>((resolve) => { releaseThirdAfterHook = resolve; });
          throw new Error('pre-run hook failed: working directory does not exist');
        }
        await ctx.onPreRunHookCompleted?.(baseBlockHook);
        throw new Error('pre-run hook failed: working directory does not exist');
      },
    });
    h.clock.setTo(startMs);
    await h.scheduler.start();
    try {
      const sch = await h.scheduler.create({
        ...baseInput,
        intervalMs: 5 * 60_000,
        preRunHook: { command: 'node /skills/broken.mjs' },
      });
      for (let i = 0; i < 2; i += 1) {
        const cur = (await h.storage.get(sch.id))!;
        h.clock.setTo(cur.nextFireAt!);
        await h.scheduler.tick();
      }
      const cur3 = (await h.storage.get(sch.id))!;
      h.clock.setTo(cur3.nextFireAt!);
      const thirdTick = h.scheduler.tick();
      await vi.waitFor(() => expect(releaseThirdBeforeHook).toBeTypeOf('function'));
      releaseThirdBeforeHook();
      await thirdHookDone;
      h.clock.advance(1_000);
      await h.scheduler.update(sch.id, { preRunHook: { command: 'node /skills/fixed.mjs' } });
      releaseThirdAfterHook();
      await thirdTick;

      const afterThird = (await h.storage.get(sch.id))!;
      expect(afterThird.nextFireAt! - afterThird.lastFinishedAt!).toBe(5 * 60_000);
      const runs = await h.storage.listRuns(sch.id, 5);
      expect(runs[0]?.preRunHookResult?.persistentBackoffUntil).toBeUndefined();

      h.clock.setTo(afterThird.nextFireAt!);
      await h.scheduler.tick();
      const afterFourth = (await h.storage.get(sch.id))!;
      expect(afterFourth.nextFireAt! - afterFourth.lastFinishedAt!).toBe(5 * 60_000);
    } finally {
      await h.scheduler.stop();
    }
  });

  it('retries CAS and drops persistent backoff when update() commits after patch construction but before scheduling write', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const baseBlockHook = {
      status: 'failed' as const,
      decision: 'block' as const,
      exitCode: null as number | null,
      durationMs: 10,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      aborted: false,
      spawnError: 'working directory does not exist: /removed',
      error: 'working directory does not exist: /removed',
    };
    const h = makeHarness({
      runnerImpl: async (_sch, ctx) => {
        await ctx.onPreRunHookCompleted?.(baseBlockHook);
        throw new Error('pre-run hook failed: working directory does not exist');
      },
    });
    h.clock.setTo(startMs);
    await h.scheduler.start();
    try {
      const sch = await h.scheduler.create({
        ...baseInput,
        intervalMs: 5 * 60_000,
        preRunHook: { command: 'node /skills/broken.mjs' },
      });
      for (let i = 0; i < 2; i += 1) {
        const cur = (await h.storage.get(sch.id))!;
        h.clock.setTo(cur.nextFireAt!);
        await h.scheduler.tick();
      }

      let intercepted = false;
      const rawUpdate = h.storage.update.bind(h.storage);
      h.storage.update = async (id, patch, expected) => {
        if (!intercepted && expected && patch.nextFireAt !== undefined && patch.lastFinishedAt !== undefined) {
          intercepted = true;
          await h.scheduler.update(sch.id, { preRunHook: { command: 'node /skills/fixed.mjs' } });
        }
        return rawUpdate(id, patch, expected);
      };

      const cur3 = (await h.storage.get(sch.id))!;
      h.clock.setTo(cur3.nextFireAt!);
      await h.scheduler.tick();

      expect(intercepted).toBe(true);
      const afterThird = (await h.storage.get(sch.id))!;
      expect(afterThird.preRunHook?.command).toBe('node /skills/fixed.mjs');
      expect(afterThird.nextFireAt! - afterThird.lastFinishedAt!).toBe(5 * 60_000);
      const runs = await h.storage.listRuns(sch.id, 5);
      expect(runs[0]?.preRunHookResult?.persistentBackoffUntil).toBeUndefined();
    } finally {
      await h.scheduler.stop();
    }
  });

  it('does not trigger persistent backoff for transient spawnError errnos like ETIMEDOUT or EAGAIN', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const errors = ['spawn /bin/sh ETIMEDOUT', 'spawn /bin/sh ETIMEDOUT', 'spawn /bin/sh ETIMEDOUT', 'spawn /bin/sh EAGAIN'];
    let idx = 0;
    const h = makeHarness({
      runnerImpl: async (_sch, ctx) => {
        const spawnError = errors[idx % errors.length]!;
        idx += 1;
        await ctx.onPreRunHookCompleted?.({
          status: 'failed',
          decision: 'block',
          exitCode: null,
          durationMs: 10,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: false,
          spawnError,
          error: spawnError,
        });
        throw new Error(`pre-run hook failed: ${spawnError}`);
      },
    });
    h.clock.setTo(startMs);
    await h.scheduler.start();
    try {
      const sch = await h.scheduler.create({
        ...baseInput,
        intervalMs: 5 * 60_000,
        preRunHook: { command: 'node /skills/check.mjs' },
      });
      for (let i = 0; i < 4; i += 1) {
        const cur = (await h.storage.get(sch.id))!;
        h.clock.setTo(cur.nextFireAt!);
        await h.scheduler.tick();
        const after = (await h.storage.get(sch.id))!;
        expect(after.nextFireAt! - after.lastFinishedAt!).toBe(5 * 60_000);
      }
    } finally {
      await h.scheduler.stop();
    }
  });

  it('rearms persisted persistent backoff across restart even after 12 intervening hostOnly runs', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    clock.setTo(startMs);
    let mode: 'fail' | 'hostOnly' | 'skip' = 'fail';
    const baseHook = {
      durationMs: 10,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      aborted: false,
    };
    const runner: ScheduleRunner = {
      fire: async (_sch, ctx) => {
        if (mode === 'fail') {
          await ctx.onPreRunHookCompleted?.({
            ...baseHook,
            status: 'failed',
            decision: 'block',
            exitCode: null,
            spawnError: 'working directory does not exist: /removed',
            error: 'working directory does not exist: /removed',
          });
          throw new Error('pre-run hook failed: working directory does not exist');
        }
        if (mode === 'hostOnly') {
          await ctx.onPreRunHookCompleted?.({
            ...baseHook,
            status: 'failed',
            decision: 'block',
            exitCode: null,
            automationHost: { reason: 'HOST_UNAVAILABLE', hostOnly: true },
          });
          throw new Error('host unavailable');
        }
        await ctx.onPreRunHookCompleted?.({
          ...baseHook,
          status: 'skipped',
          decision: 'skip',
          exitCode: 2,
          checkSucceeded: true,
        });
        return { sessionId: '', skipped: true };
      },
    };

    const s1 = new Scheduler({ storage, runner, clock });
    await s1.start();
    const sch = await s1.create({
      ...baseInput,
      intervalMs: 5 * 60_000,
      preRunHook: { command: 'node /skills/check.mjs' },
    });
    for (let i = 0; i < 3; i += 1) {
      const cur = (await storage.get(sch.id))!;
      clock.setTo(cur.nextFireAt!);
      await s1.tick();
    }
    const backedOff = (await storage.get(sch.id))!;
    expect(backedOff.nextFireAt! - backedOff.lastFinishedAt!).toBe(15 * 60_000);

    mode = 'hostOnly';
    for (let i = 0; i < 12; i += 1) {
      clock.advance(1_000);
      await s1.runNow(sch.id);
    }
    await s1.stop();

    const s2 = new Scheduler({ storage, runner, clock });
    await s2.start();
    try {
      expect((await storage.get(sch.id))!.nextFireAt).toBe(backedOff.nextFireAt);
      mode = 'skip';
      await s2.runNow(sch.id);
      const recovered = (await storage.get(sch.id))!;
      expect(recovered.nextFireAt! - clock.now()).toBe(5 * 60_000);
    } finally {
      await s2.stop();
    }
  });

  it('auto-pauses an active schedule after two consecutive permission-blocked runs and resets on clean run or resume', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    clock.setTo(startMs);
    const forcedNotifications: Array<{ scheduleId: string; runId: string; errorMsg: string; autoPaused?: boolean }> = [];
    let blockedTools: string[] | null = ['Shell'];

    const scheduler = new Scheduler({
      storage,
      runner: {
        fire: async () =>
          blockedTools
            ? { sessionId: 'sess-1', permissionBlocked: { count: blockedTools.length, tools: blockedTools } }
            : { sessionId: 'sess-1' },
      },
      clock,
      generateId: makeIdGen(),
      tickIntervalMs: 60_000_000,
      notifyForcedFailure: (input) => {
        forcedNotifications.push(input);
      },
    });
    await scheduler.start();
    try {
      const sch = await scheduler.create({ ...baseInput, intervalMs: 5 * 60_000 });

      clock.setTo((await storage.get(sch.id))!.nextFireAt!);
      await scheduler.tick();
      expect((await storage.get(sch.id))!.status).toBe('active');
      expect(forcedNotifications).toHaveLength(0);

      blockedTools = null;
      clock.setTo((await storage.get(sch.id))!.nextFireAt!);
      await scheduler.tick();
      expect((await storage.get(sch.id))!.status).toBe('active');

      blockedTools = ['mcp__cindy__ghost_call'];
      clock.setTo((await storage.get(sch.id))!.nextFireAt!);
      await scheduler.tick();
      expect((await storage.get(sch.id))!.status).toBe('active');
      expect(forcedNotifications).toHaveLength(0);

      blockedTools = ['Shell'];
      clock.setTo((await storage.get(sch.id))!.nextFireAt!);
      await scheduler.tick();
      expect((await storage.get(sch.id))!.status).toBe('paused');
      expect(forcedNotifications).toHaveLength(1);
      expect(forcedNotifications[0]!.scheduleId).toBe(sch.id);
      expect(forcedNotifications[0]!.errorMsg).toContain('Auto-paused');
      expect(forcedNotifications[0]!.autoPaused).toBe(true);
      expect(forcedNotifications[0]).toMatchObject({
        permissionBlocks: { count: 2, tools: ['mcp__cindy__ghost_call', 'Shell'] },
      });
      expect(forcedNotifications[0]!.errorMsg).toContain('mcp__cindy__ghost_call');
      expect(forcedNotifications[0]!.errorMsg).toContain('Shell');

      const runsBeforePausedTick = (await storage.listRuns(sch.id)).length;
      clock.advance(10 * 60_000);
      await scheduler.tick();
      expect((await storage.listRuns(sch.id)).length).toBe(runsBeforePausedTick);

      await scheduler.resume(sch.id);
      clock.setTo((await storage.get(sch.id))!.nextFireAt!);
      await scheduler.tick();
      expect((await storage.get(sch.id))!.status).toBe('active');
      expect(forcedNotifications).toHaveLength(1);
    } finally {
      await scheduler.stop();
    }
  });

  it('resets the permission-block streak when a failed run intervenes', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    clock.setTo(startMs);
    let mode: 'blocked' | 'failed' = 'blocked';
    const scheduler = new Scheduler({
      storage,
      runner: {
        fire: async () => {
          if (mode === 'failed') throw new Error('boom');
          return { sessionId: 'sess-1', permissionBlocked: { count: 1, tools: ['Shell'] } };
        },
      },
      clock,
      generateId: makeIdGen(),
      tickIntervalMs: 60_000_000,
    });
    await scheduler.start();
    try {
      const sch = await scheduler.create({ ...baseInput, intervalMs: 5 * 60_000 });
      for (const next of ['blocked', 'failed', 'blocked'] as const) {
        mode = next;
        clock.setTo((await storage.get(sch.id))!.nextFireAt!);
        await scheduler.tick();
      }
      expect((await storage.get(sch.id))!.status).toBe('active');
      mode = 'blocked';
      clock.setTo((await storage.get(sch.id))!.nextFireAt!);
      await scheduler.tick();
      expect((await storage.get(sch.id))!.status).toBe('paused');
    } finally {
      await scheduler.stop();
    }
  });

  it('does not keep a silentWhenIdle run silent when it was blocked on unattended permission', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    clock.setTo(startMs);
    const scheduler = new Scheduler({
      storage,
      runner: {
        fire: async () => ({ sessionId: 'sess-1', permissionBlocked: { count: 1, tools: ['Shell'] } }),
      },
      clock,
      generateId: makeIdGen(),
      tickIntervalMs: 60_000_000,
    });
    await scheduler.start();
    try {
      const sch = await scheduler.create({ ...baseInput, intervalMs: 5 * 60_000, silentWhenIdle: true });
      clock.setTo((await storage.get(sch.id))!.nextFireAt!);
      await scheduler.tick();
      const [run] = await storage.listRuns(sch.id);
      expect(run!.status).toBe('success');
      expect(run!.readAt).toBeUndefined();
    } finally {
      await scheduler.stop();
    }
  });

  it('runNow with returnOnAccept returns runId after durable acceptance and finishes detached in runInBackground', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    clock.setTo(startMs);
    const fireEntered = Promise.withResolvers<void>();
    const releaseFire = Promise.withResolvers<void>();
    const backgroundRuns: number[] = [];
    let inBackground = false;
    let runnerObservedBackground = false;
    const events: string[] = [];
    const scheduler = new Scheduler({
      storage,
      runner: {
        fire: async () => {
          runnerObservedBackground = inBackground;
          fireEntered.resolve();
          await releaseFire.promise;
          return { sessionId: 'sess-detached', resultText: 'completed' };
        },
      },
      clock,
      generateId: makeIdGen(),
      tickIntervalMs: 60_000_000,
      runInBackground: <T,>(work: () => T): T => {
        backgroundRuns.push(1);
        const previous = inBackground;
        inBackground = true;
        try {
          return work();
        } finally {
          inBackground = previous;
        }
      },
    });
    scheduler.on('fired', () => events.push('fired'));
    scheduler.on('completed', () => events.push('completed'));
    await scheduler.start();
    try {
      const sch = await scheduler.create({ ...baseInput, manual: true });
      const accepted = await scheduler.runNow(sch.id, { returnOnAccept: true });
      expect(accepted.runId).toBeTruthy();
      expect(events).toEqual(['fired']);
      expect(scheduler.getInflightCount(sch.id)).toBe(1);
      expect((await storage.listRuns(sch.id))[0]?.status).toBe('running');
      expect((await storage.get(sch.id))?.lastFiredAt).toBe(startMs);

      await fireEntered.promise;
      expect(runnerObservedBackground).toBe(true);
      expect(backgroundRuns.length).toBeGreaterThan(0);

      releaseFire.resolve();
      await vi.waitFor(async () => {
        expect(scheduler.getInflightCount(sch.id)).toBe(0);
        const [run] = await storage.listRuns(sch.id);
        expect(run?.status).toBe('success');
        expect(run?.resultText).toBe('completed');
      });
      expect(events).toEqual(['fired', 'completed']);
    } finally {
      await scheduler.stop();
    }
  });

  it('runNow with returnOnAccept still rejects pre-acceptance errors and cleans up detached failures', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    clock.setTo(startMs);
    const releaseFailure = Promise.withResolvers<void>();
    const scheduler = new Scheduler({
      storage,
      runner: {
        fire: async () => {
          await releaseFailure.promise;
          throw new Error('detached runner exploded');
        },
      },
      clock,
      generateId: makeIdGen(),
      tickIntervalMs: 60_000_000,
    });
    await scheduler.start();
    try {
      await expect(scheduler.runNow('missing-id', { returnOnAccept: true })).rejects.toThrow('Schedule not found');

      const sch = await scheduler.create({ ...baseInput, manual: true });
      const accepted = await scheduler.runNow(sch.id, { returnOnAccept: true });
      expect(scheduler.getInflightCount(sch.id)).toBe(1);

      releaseFailure.resolve();
      await vi.waitFor(async () => {
        expect(scheduler.getInflightCount(sch.id)).toBe(0);
        const [run] = await storage.listRuns(sch.id);
        expect(run?.id).toBe(accepted.runId);
        expect(run?.status).toBe('failed');
        expect(run?.errorMsg).toBe('detached runner exploded');
      });
    } finally {
      await scheduler.stop();
    }
  });

  it('pause immediately after returnOnAccept aborts the detached run and releases inflight tracking', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const storage = new InMemoryStorage();
    const clock = new FakeClock();
    clock.setTo(startMs);
    const fireEntered = Promise.withResolvers<void>();
    let aborted = false;
    const scheduler = new Scheduler({
      storage,
      runner: {
        fire: async (_schedule, ctx) => {
          fireEntered.resolve();
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) {
              aborted = true;
              resolve();
              return;
            }
            ctx.signal.addEventListener('abort', () => {
              aborted = true;
              resolve();
            }, { once: true });
          });
          return { sessionId: '' };
        },
      },
      clock,
      generateId: makeIdGen(),
      tickIntervalMs: 60_000_000,
    });
    await scheduler.start();
    try {
      const sch = await scheduler.create({ ...baseInput, manual: true });
      const accepted = await scheduler.runNow(sch.id, { returnOnAccept: true });
      await fireEntered.promise;
      expect(scheduler.getInflightCount(sch.id)).toBe(1);

      const paused = await scheduler.pause(sch.id);
      expect(paused.status).toBe('paused');
      expect(aborted).toBe(true);
      await vi.waitFor(async () => {
        expect(scheduler.getInflightCount(sch.id)).toBe(0);
        expect(scheduler.getRuntimeSnapshot().inFlightRuns).toEqual([]);
        const [run] = await storage.listRuns(sch.id);
        expect(run?.id).toBe(accepted.runId);
        expect(run?.status).toBe('aborted');
      });
    } finally {
      await scheduler.stop();
    }
  });

  it('logs and cleans up inflight and silence state if detached terminal persistence throws', async () => {
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const storage = new InMemoryStorage();
    const originalUpdateRun = storage.updateRun.bind(storage);
    storage.updateRun = async () => {
      throw new Error('terminal write failed');
    };
    const clock = new FakeClock();
    clock.setTo(startMs);
    const releaseFire = Promise.withResolvers<void>();
    const warnings: Array<{ message: string; meta: unknown }> = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    const scheduler = new Scheduler({
      storage,
      runner: {
        fire: async () => {
          await releaseFire.promise;
          return { sessionId: 'sess-silent', resultText: 'done' };
        },
      },
      clock,
      generateId: makeIdGen(),
      tickIntervalMs: 60_000_000,
      logger: {
        info: () => undefined,
        warn: (message, meta) => { warnings.push({ message, meta }); },
        error: () => undefined,
      },
    });
    await scheduler.start();
    try {
      const sch = await scheduler.create({ ...baseInput, manual: true, silentWhenIdle: true });
      const accepted = await scheduler.runNow(sch.id, { returnOnAccept: true });
      expect(scheduler.isRunSilenced(accepted.runId)).toBe(true);
      expect(scheduler.getInflightCount(sch.id)).toBe(1);

      releaseFire.resolve();
      await vi.waitFor(() => {
        expect(scheduler.getInflightCount(sch.id)).toBe(0);
        expect(scheduler.getRuntimeSnapshot().inFlightRuns).toEqual([]);
        expect(scheduler.isRunSilenced(accepted.runId)).toBe(false);
        expect(warnings.some((entry) => entry.message === 'schedule detached runNow failed')).toBe(true);
      });
      expect(unhandled).toEqual([]);
    } finally {
      storage.updateRun = originalUpdateRun;
      process.off('unhandledRejection', onUnhandled);
      await scheduler.stop();
    }
  });
});


describe('resident lifecycle (持续运行)', () => {
  const residentInput = {
    ...baseInput,
    name: 'resident watch',
    executionMode: 'script' as const,
    workspaceKind: 'project' as const,
    workingDir: '/repo',
    scriptConfig: { command: 'node watch.js', capabilities: [] },
    lifecycle: 'resident' as const,
    residentConfig: { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 60_000 },
  };

  const yieldUntil = async (cond: () => boolean, tries = 500): Promise<void> => {
    for (let i = 0; i < tries && !cond(); i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  const tickOnce = async (h: Harness, clock: FakeClock, ms = 60_000) => {
    clock.advance(ms);
    await h.scheduler.tick();
  };

  it('创建持续运行自动化时立即拉起执行体；拉起失败不阻断创建', async () => {
    const clock = new FakeClock();
    let calls = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => { calls += 1; throw new Error('boom'); },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    expect(calls).toBe(1);
    await expect(h.scheduler.update(s.id, { name: 'renamed' })).resolves.toBeTruthy();
    expect(calls).toBe(1);
  });

  it('warms once and lets the runner own timed delivery, preserving blocked outcomes', async () => {
    const clock = new FakeClock();
    const ensure = vi.fn(async () => { throw new Error('owner missing'); });
    const h = makeHarness({ clock, residentDeliveryOwner: 'runner', ensureResidentExecutor: ensure,
      runnerImpl: async () => ({ sessionId: '', skipped: true, resultText: 'owner missing' }) });
    await h.scheduler.start();
    await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(h.fireCalls).toHaveLength(1);
    expect([...h.storage.runs.values()]).toEqual([expect.objectContaining({ status: 'skipped', resultText: 'owner missing' })]);
  });

  it('warms on restore and lets the runner own manual delivery, preserving deferral', async () => {
    const clock = new FakeClock();
    const ensure = vi.fn(async () => {});
    const h = makeHarness({ clock, residentDeliveryOwner: 'runner', ensureResidentExecutor: ensure,
      runnerImpl: async () => ({ sessionId: '', deferred: true, deferReason: 'task-moving' }) });
    await h.scheduler.start();
    const schedule = await h.scheduler.create(residentInput);
    await yieldUntil(() => ensure.mock.calls.length === 1);
    await h.scheduler.stop();
    ensure.mockClear();
    ensure.mockRejectedValue(new Error('task-moving'));
    await h.scheduler.start();
    await h.scheduler.runNow(schedule.id);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(h.fireCalls).toHaveLength(1);
    expect([...h.storage.runs.values()]).toHaveLength(0);
  });

  it('resident ensure failure does not release the executor and cancel its recovery', async () => {
    const clock = new FakeClock();
    let releaseCalls = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => { throw new Error('executor not ready'); },
      releaseResidentExecutor: async () => { releaseCalls += 1; },
    });
    await h.scheduler.start();
    await h.scheduler.create(residentInput);
    await yieldUntil(() => releaseCalls > 0, 20);
    expect(releaseCalls).toBe(0);
  });

  it('resident 钩子以 runner 为接收者调用（保留 this）', async () => {
    const clock = new FakeClock();
    class ReceiverRunner {
      seen: string[] = [];
      async fire(s: Schedule): Promise<FireResult> {
        return { sessionId: `sess-${s.id}` };
      }
      ensureResidentExecutor(): Promise<void> {
        this.seen.push('ensure');
        return Promise.resolve();
      }
      releaseResidentExecutor(): Promise<void> {
        this.seen.push('release');
        return Promise.resolve();
      }
    }
    const probe = new ReceiverRunner();
    const h = makeHarness({
      clock,
      runnerOverride: probe as unknown as NonNullable<Parameters<typeof makeHarness>[0]>['runnerOverride'],
    });
    const s = await h.scheduler.create(residentInput);
    expect(probe.seen).toContain('ensure');
    await h.scheduler.pause(s.id);
    expect(probe.seen).toContain('release');
  });

  it('启动装载为全部活跃持续运行拉起执行体，单个失败不阻断其余', async () => {
    const clock = new FakeClock();
    const attempted: string[] = [];
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async ({ schedule }) => {
        attempted.push(schedule.id);
        if (attempted.length === 1) throw new Error('first fails');
      },
    });
    await h.scheduler.start();
    const first = await h.scheduler.create(residentInput);
    const second = await h.scheduler.create({ ...residentInput, name: 'resident watch 2' });
    attempted.length = 0;
    await h.scheduler.stop();
    await h.scheduler.start();
    expect(attempted).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(attempted).toHaveLength(2);
  });

  it('投递前先确保执行体就绪，随后才运行脚本', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        order.push('ensure');
      },
      releaseResidentExecutor: async () => { order.push('release'); },
      runnerImpl: async () => { order.push('run'); return { sessionId: 'sess-r' }; },
    });
    await h.scheduler.start();
    await h.scheduler.create(residentInput);
    order.length = 0;
    await tickOnce(h, clock);
    const runs = [...h.storage.runs.values()];
    expect(order).toEqual(['ensure', 'run']);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('success');
  });

  it('执行体未就绪时投递按失败落地，运行体不被调用', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => { ensureCalls += 1; throw new Error('executor not ready'); },
      runnerImpl: async () => { throw new Error('runner must not be reached'); },
    });
    await h.scheduler.start();
    await h.scheduler.create(residentInput);
    expect(ensureCalls).toBe(1);
    await tickOnce(h, clock);
    const runs = [...h.storage.runs.values()];
    expect(ensureCalls).toBe(2);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('failed');
  });

  it('执行体保证超时按事件硬上限判失败', async () => {
    vi.useFakeTimers();
    const clock = new FakeClock();
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => { await new Promise<void>(() => {}); },
      runnerImpl: async () => { throw new Error('runner must not be reached'); },
    });
    try {
      await h.scheduler.start();
      await h.scheduler.create({ ...residentInput, residentConfig: { eventHardCapMs: 5_000, startTimeoutMs: 4_000 } });
      const pending = tickOnce(h, clock);
      await vi.advanceTimersByTimeAsync(5_000);
      await pending;
      const runs = [...h.storage.runs.values()];
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe('failed');
    } finally {
      await h.scheduler.stop();
      vi.useRealTimers();
    }
  });

  it('执行体标记 quiet 的成功只静默当次，不再静默后续', async () => {
    const clock = new FakeClock();
    let first = true;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      runnerImpl: async () => {
        if (first) { first = false; return { quiet: true, sessionId: 'sess-r' }; }
        return { sessionId: 'sess-r' };
      },
    });
    await h.scheduler.start();
    await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    await tickOnce(h, clock);
    const runs = [...h.storage.runs.values()]
      .sort((a, b) => a.firedAt - b.firedAt);
    expect(runs).toHaveLength(2);
    const silenced = runs.filter((r) => r.readAt !== undefined);
    expect(silenced).toHaveLength(1);
    expect(silenced[0].status).toBe('success');
  });

  it('暂停放掉执行体；暂停期间不再投递', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    let fired = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => { order.push('ensure'); },
      releaseResidentExecutor: async () => { order.push('release'); },
      runnerImpl: async () => { fired += 1; return { sessionId: 'sess-r' }; },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    order.length = 0;
    await h.scheduler.pause(s.id);
    expect(order).toEqual(['release']);
    await tickOnce(h, clock);
    expect(fired).toBe(0);
    expect(order).toEqual(['release']);
  });

  it('恢复启用重新拉起执行体并恢复投递', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    let fired = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => { order.push('ensure'); },
      releaseResidentExecutor: async () => { order.push('release'); },
      runnerImpl: async () => { fired += 1; return { sessionId: 'sess-r' }; },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await h.scheduler.pause(s.id);
    order.length = 0;
    await h.scheduler.resume(s.id);
    expect(order).toEqual(['ensure']);
    await tickOnce(h, clock);
    expect(fired).toBe(1);
  });

  it('修改阈值先放掉旧执行体再按新配置拉起', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    let sawHeartbeatMs = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async ({ config }) => {
        order.push('ensure');
        sawHeartbeatMs = config.heartbeatIntervalMs;
      },
      releaseResidentExecutor: async () => { order.push('release'); },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    order.length = 0;
    await h.scheduler.update(s.id, { residentConfig: { heartbeatIntervalMs: 20_000 } });
    expect(order).toEqual(['release', 'ensure']);
    expect(sawHeartbeatMs).toBe(20_000);
  });

  it('改绑目标会话时放掉旧执行体，让新绑定在下次事件前生效', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => { order.push('ensure'); },
      releaseResidentExecutor: async () => { order.push('release'); },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create({ ...residentInput, targetSessionId: 'sess-a' });
    order.length = 0;
    const updated = await h.scheduler.update(s.id, { targetSessionId: 'sess-b' });
    expect(updated.targetSessionId).toBe('sess-b');
    expect(order).toEqual(['release', 'ensure']);
  });

  it.each([
    { field: 'name', patch: { name: 'renamed watch' }, value: 'renamed watch' },
    { field: 'cronExpr', patch: { cronExpr: '0 10 * * *' }, value: '0 10 * * *' },
  ] as const)('只改 $field 时只刷新监督器元数据，不重启执行体', async ({ field, patch, value }) => {
    const clock = new FakeClock();
    const order: string[] = [];
    const refreshed: string[] = [];
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => { order.push('ensure'); },
      releaseResidentExecutor: async () => { order.push('release'); },
      refreshResidentSchedule: schedule => { refreshed.push(schedule[field]); },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    order.length = 0;
    refreshed.length = 0;
    await h.scheduler.update(s.id, patch);
    expect(order).toEqual([]);
    expect(refreshed).toEqual([value]);
  });

  it('改回一次性后放掉执行体且不再触碰', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    let fired = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => { order.push('ensure'); },
      releaseResidentExecutor: async () => { order.push('release'); },
      runnerImpl: async () => { fired += 1; return { sessionId: 'sess-r' }; },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    order.length = 0;
    const updated = await h.scheduler.update(s.id, { lifecycle: 'oneshot' });
    expect(updated.lifecycle).toBe('oneshot');
    expect(order).toEqual(['release']);
    await tickOnce(h, clock);
    expect(fired).toBe(1);
    expect(order).toEqual(['release']);
  });

  it('删除前放掉执行体', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => { order.push('ensure'); },
      releaseResidentExecutor: async () => { order.push('release'); },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    order.length = 0;
    const innerDelete = h.storage.delete.bind(h.storage);
    (h.storage as unknown as { delete: (id: string) => Promise<void> }).delete = async (id: string) => {
      order.push('delete');
      return innerDelete(id);
    };
    await h.scheduler.delete(s.id);
    expect(order).toEqual(['release', 'delete']);
  });

  it('持续运行 1.1 缺省 oneshot；部分阈值补默认；非法范围拒绝并指出字段', async () => {
    const clock = new FakeClock();
    const h = makeHarness({ clock, runnerImpl: async () => ({ sessionId: 'sess-r' }) });
    await h.scheduler.start();

    const plain = await h.scheduler.create({ ...baseInput, name: 'plain-agent' });
    expect(plain.lifecycle ?? 'oneshot').toBe('oneshot');
    clock.advance(90_000);
    await h.scheduler.tick();

    const partial = await h.scheduler.create({
      ...residentInput,
      name: 'resident-partial',
      residentConfig: { heartbeatIntervalMs: 20_000 },
    });
    expect(partial.lifecycle).toBe('resident');
    const cfg = resolveResidentConfig(partial.residentConfig);
    expect(cfg.heartbeatIntervalMs).toBe(20_000);
    expect(cfg.heartbeatTimeoutMs).toBe(60_000);
    expect(cfg.eventHardCapMs).toBe(300_000);
    expect(cfg.maxRestartsPerHour).toBe(5);

    await expect(
      h.scheduler.update(partial.id, { residentConfig: { heartbeatIntervalMs: 0 } }),
    ).rejects.toThrow(/heartbeatIntervalMs/);

    await expect(
      h.scheduler.create({
        ...residentInput,
        name: 'resident-cap-window',
        residentConfig: { startTimeoutMs: 600_000, eventHardCapMs: 300_000 },
      }),
    ).rejects.toThrow(/eventHardCapMs/);
  });

  it('持续运行 1.2 准入三拒：AI 任务、非项目工作区、前置检查，原因可读', async () => {
    const clock = new FakeClock();
    const h = makeHarness({ clock, runnerImpl: async () => ({ sessionId: 'sess-r' }) });
    await h.scheduler.start();

    await expect(
      h.scheduler.create({ ...residentInput, executionMode: 'agent' }),
    ).rejects.toThrow(/script execution mode/);
    await expect(
      h.scheduler.create({ ...residentInput, workspaceKind: 'dialogue' }),
    ).rejects.toThrow(/project workspace/);
    await expect(
      h.scheduler.create({ ...residentInput, preRunHook: { command: 'echo hi' } }),
    ).rejects.toThrow(/pre-run check/);
  });

  it('持续运行 3.2 等待保证已启动期间被中止：本轮以 aborted 收尾且不再投递', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    let ensureReady!: () => void;
    const ensureStarted = new Promise<void>((resolve) => {
      ensureReady = resolve;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: ({ signal }) =>
        new Promise<void>((resolve) => {
          order.push('ensure-start');
          ensureReady();
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      runnerImpl: () => {
        order.push('fire-start');
        return new Promise<FireResult>(() => {});
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    const pending = h.scheduler.runNow(s.id);
    await ensureStarted;
    const runId = [...h.storage.runs.values()].find(
      (r) => r.scheduleId === s.id && r.status === 'running',
    )?.id;
    expect(runId).toBeTruthy();

    await h.scheduler.pause(s.id);
    await pending;
    const runs = await h.scheduler.listRuns(s.id);
    const run = runs.find((r) => r.id === runId);
    expect(run?.status).toBe('aborted');
    expect(order).toContain('ensure-start');
    expect(order).not.toContain('fire-start');
  });

  it('持续运行 3.3 安静成功广播 silenced 完成事件并标已读；失败照常不静默', async () => {
    const clock = new FakeClock();
    const completed: Array<{ silenced?: boolean }> = [];
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      runnerImpl: async () => ({ quiet: true, sessionId: 'sess-r' }),
    });
    h.scheduler.on('completed', (event) => {
      completed.push(event as { silenced?: boolean });
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await h.scheduler.runNow(s.id);

    const runs = await h.scheduler.listRuns(s.id);
    expect(runs[0]?.status).toBe('success');
    expect(typeof runs[0]?.readAt).toBe('number');
    expect(completed.some((e) => e.silenced === true)).toBe(true);

    const failed: Array<{ silenced?: boolean }> = [];
    const h2 = makeHarness({
      clock: new FakeClock(),
      ensureResidentExecutor: async () => {},
      runnerImpl: async () => {
        throw new Error('script exploded');
      },
    });
    h2.scheduler.on('failed', (event) => {
      failed.push(event as { silenced?: boolean });
    });
    await h2.scheduler.start();
    const s2 = await h2.scheduler.create(residentInput);
    await h2.scheduler.runNow(s2.id);
    const runs2 = await h2.scheduler.listRuns(s2.id);
    expect(runs2[0]?.status).toBe('failed');
    expect(runs2[0]?.readAt).toBeUndefined();
    expect(failed.some((e) => e.silenced === true)).toBe(false);
  });

  it.each(['pause', 'stop'] as const)('持续运行 %s：先中止在飞，再放掉执行体', async (action) => {
    const clock = new FakeClock();
    const order: string[] = [];
    let fireStarted: (() => void) | undefined;
    const fireStartedPromise = new Promise<void>((resolve) => {
      fireStarted = resolve;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      releaseResidentExecutor: async () => {
        order.push('release');
      },
      runnerImpl: (_schedule, ctx) => {
        order.push('fire-start');
        fireStarted?.();
        return new Promise<FireResult>((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              order.push('run-aborted');
              resolve({ sessionId: 'sess-r' });
            },
            { once: true },
          );
        });
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    const pending = h.scheduler.runNow(s.id);
    await fireStartedPromise;
    if (action === 'pause') {
      await h.scheduler.pause(s.id);
    } else {
      await h.scheduler.stop();
    }
    await pending;

    expect(order.indexOf('run-aborted')).toBeGreaterThan(order.indexOf('fire-start'));
    expect(order.indexOf('release')).toBeGreaterThan(order.indexOf('run-aborted'));
    if (action === 'pause') {
      expect(await h.scheduler.get(s.id)).toMatchObject({ status: 'paused' });
    }
  });

  it('持续运行 4.5 无保活资格的实例：创建/恢复/编辑/启动都不拉起', async () => {
    const clock = new FakeClock();
    let ensures = 0;
    const h = makeHarness({
      clock,
      canManageAutomaticSchedule: () => false,
      ensureResidentExecutor: async () => {
        ensures += 1;
      },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    expect(ensures).toBe(0);

    await h.scheduler.pause(s.id);
    ensures = 0;
    await h.scheduler.resume(s.id);
    expect(ensures).toBe(0);

    ensures = 0;
    await h.scheduler.update(s.id, { name: 'renamed-no-rights' });
    expect(ensures).toBe(0);

    ensures = 0;
    await h.scheduler.update(s.id, {
      residentConfig: { ...s.residentConfig, heartbeatIntervalMs: 15_000 },
    });
    expect(ensures).toBe(0);

    ensures = 0;
    await h.scheduler.stop();
    await h.scheduler.start();
    expect(ensures).toBe(0);
  });

  it('持续运行 4.2 增删能力清单放掉并按新清单拉起；同一清单不重拉', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    const h = makeHarness({
      clock,
      releaseResidentExecutor: async () => {
        order.push('release');
      },
      ensureResidentExecutor: async () => {
        order.push('ensure');
      },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    order.length = 0;

    await h.scheduler.update(s.id, {
      scriptConfig: { ...residentInput.scriptConfig, command: 'node watch.js', capabilities: ['github.read'] },
    });
    expect(order).toEqual(['release', 'ensure']);

    order.length = 0;
    await h.scheduler.update(s.id, {
      scriptConfig: { ...residentInput.scriptConfig, command: 'node watch.js', capabilities: ['github.read'] },
    });
    expect(order).toEqual([]);

    order.length = 0;
    await h.scheduler.update(s.id, {
      scriptConfig: { ...residentInput.scriptConfig, command: 'node watch.js', capabilities: [] },
    });
    expect(order).toEqual(['release', 'ensure']);
  });

  it('持续运行 review r2 P1-1：慢钩子期间暂停 → 拉起被中止、放掉空放、之后不再触发', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    const ensureSignals: AbortSignal[] = [];
    let fires = 0;
    let first = true;
    let releaseEnsure1!: () => void;
    const pendingEnsure1 = new Promise<void>((resolve) => { releaseEnsure1 = resolve; });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async (input) => {
        order.push('ensure');
        ensureSignals.push(input.signal);
        if (first) {
          first = false;
          await pendingEnsure1;
        }
      },
      releaseResidentExecutor: async () => { order.push('release'); },
      runnerImpl: async () => {
        fires += 1;
        return { sessionId: 'sess-r' };
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    expect(ensureSignals).toHaveLength(1);
    expect(ensureSignals[0]!.aborted).toBe(false);
    order.length = 0;
    await h.scheduler.pause(s.id);
    expect(ensureSignals[0]!.aborted).toBe(true);
    expect(order).toEqual(['release']);
    releaseEnsure1();
    await clock.advance(60_000);
    await h.scheduler.tick();
    expect(fires).toBe(0);
    expect(order).toEqual(['release', 'release']);
  });

  it('持续运行 review r2 P1-2：ensure 超时后条目仍在，编辑仍能中止迟到的钩子', async () => {
    vi.useFakeTimers();
    const clock = new FakeClock();
    const order: string[] = [];
    const ensureSignals: AbortSignal[] = [];
    let calls = 0;
    let releaseEnsure1!: () => void;
    const pendingEnsure1 = new Promise<void>((resolve) => { releaseEnsure1 = resolve; });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async (input) => {
        calls += 1;
        order.push('ensure');
        ensureSignals.push(input.signal);
        if (calls === 1) await pendingEnsure1;
      },
      releaseResidentExecutor: async () => {
        order.push('release');
      },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    try {
      await h.scheduler.start();
    const s = await h.scheduler.create({
      ...residentInput,
      residentConfig: { ...residentInput.residentConfig, eventHardCapMs: 5000, startTimeoutMs: 5000 },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ensureSignals[0]!.aborted).toBe(true);
    expect(calls).toBe(1);
    order.length = 0;
    await h.scheduler.update(s.id, {
      scriptConfig: { ...residentInput.scriptConfig, command: 'node watch-2.js' },
    });
    expect(order).toEqual(['release', 'ensure']);
    expect(calls).toBe(2);
    } finally {
      releaseEnsure1();
      await h.scheduler.stop();
      vi.useRealTimers();
    }
  });

  it('持续运行 review r3 P1-A：重叠拉起各自登记，新者先落也不丢旧者的中止入口', async () => {
    const clock = new FakeClock();
    const signals: AbortSignal[] = [];
    let calls = 0;
    let releaseOld!: () => void;
    const oldSettled = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async ({ signal }) => {
        calls += 1;
        signals.push(signal);
        if (calls === 1) await oldSettled;
      },
      releaseResidentExecutor: async () => {},
      runnerImpl: async () => ({ sessionId: 'sess-r3a' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    expect(calls).toBe(1);
    await h.scheduler.runNow(s.id);
    expect(calls).toBe(2);
    await Promise.resolve();
    await Promise.resolve();
    await h.scheduler.pause(s.id);
    expect(signals[0]!.aborted).toBe(true);
    releaseOld();
    await oldSettled;
    await h.scheduler.stop();
  });

  it('持续运行 review r3 P1-A 同类：创建的后台拉起等待期按 startTimeoutMs 预算', async () => {
    vi.useFakeTimers();
    const clock = new FakeClock();
    let ensureSignal: AbortSignal | undefined;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async ({ signal }) => {
        ensureSignal = signal;
        await new Promise<void>(() => {});
      },
      releaseResidentExecutor: async () => {},
      runnerImpl: async () => ({ sessionId: 'sess-r3b' }),
    });
    try {
      await h.scheduler.start();
      await h.scheduler.create({
        ...residentInput,
        residentConfig: { ...residentInput.residentConfig, eventHardCapMs: 300_000, startTimeoutMs: 5_000 },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ensureSignal!.aborted).toBe(true);
    } finally {
      await h.scheduler.stop();
      vi.useRealTimers();
    }
  });

  it('持续运行 review r3 N-2：暂停先落库后中止，入口短路或迟到拉起二选一，绝不留活执行体', async () => {
    let calls = 0;
    let released = 0;
    const ensureSignals: AbortSignal[] = [];
    let holdValidate = false;
    let validateEntered!: () => void;
    const validateEnteredPromise = new Promise<void>((resolve) => { validateEntered = resolve; });
    let releaseValidate!: () => void;
    const validateGate = new Promise<void>((resolve) => { releaseValidate = resolve; });
    const h = makeHarness({
      validateTargetSession: async () => {
        if (holdValidate) {
          validateEntered();
          await validateGate;
        }
      },
      ensureResidentExecutor: async ({ signal }) => {
        calls += 1;
        if (signal) ensureSignals.push(signal);
      },
      releaseResidentExecutor: async () => {
        released += 1;
      },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create({ ...residentInput, targetSessionId: 'session-normal' });
    await yieldUntil(() => calls >= 1);
    const callsAfterCreate = calls;
    holdValidate = true;
    const runPromise = h.scheduler.runNow(s.id);
    await validateEnteredPromise;
    const pausePromise = h.scheduler.pause(s.id);
    releaseValidate();
    await expect(pausePromise).resolves.toBeTruthy();
    await expect(runPromise).resolves.toBeTruthy();
    if (calls > callsAfterCreate) {
      expect(ensureSignals[ensureSignals.length - 1]?.aborted).toBe(true);
    }
    await yieldUntil(() => released >= 1);
    expect(released).toBeGreaterThanOrEqual(1);
    const holders = (h.scheduler as unknown as {
      residentExecutorHolders: Map<string, unknown>;
    }).residentExecutorHolders;
    expect(holders.has(s.id)).toBe(false);
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
  });

  it('持续运行 review r3 P1-C：过期收口先中止并等待在飞事件，再放掉执行体', async () => {
    vi.useFakeTimers();
    const clock = new FakeClock();
    const order: string[] = [];
    let fireStarted: (() => void) | undefined;
    const fireStartedPromise = new Promise<void>((resolve) => {
      fireStarted = resolve;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        order.push('ensure');
      },
      releaseResidentExecutor: async () => {
        order.push('release');
      },
      runnerImpl: (_schedule, ctx) => {
        order.push('fire-start');
        fireStarted?.();
        return new Promise<FireResult>((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              queueMicrotask(() => {
                order.push('run-settled');
                resolve({ sessionId: 'sess-r' });
              });
            },
            { once: true },
          );
        });
      },
    });
    try {
      await h.scheduler.start();
      const s = await h.scheduler.create({
        ...residentInput,
        recurring: true,
        expireAt: clock.now() + 10_000,
      });
      const pending = h.scheduler.runNow(s.id);
      await fireStartedPromise;
      await tickOnce(h, clock, 60_000);
      await vi.advanceTimersByTimeAsync(200);
      await pending;
      expect(order.indexOf('run-settled')).toBeGreaterThan(order.indexOf('fire-start'));
      expect(order.indexOf('release')).toBeGreaterThan(order.indexOf('run-settled'));
      expect((await h.scheduler.get(s.id))?.status).toBe('expired');
    } finally {
      await h.scheduler.stop();
      vi.useRealTimers();
    }
  });

  it('持续运行 review r3 P2-D：释放钩子卡死时暂停报告停止未确认', async () => {
    vi.useFakeTimers();
    const clock = new FakeClock();
    let releaseSignal: AbortSignal | undefined;
    let finishRelease!: () => void;
    const releaseDone = new Promise<void>((resolve) => {
      finishRelease = resolve;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      releaseResidentExecutor: async ({ signal }) => {
        releaseSignal = signal;
        await releaseDone;
      },
      runnerImpl: async () => ({ sessionId: 'sess-r3d' }),
    });
    try {
      await h.scheduler.start();
      const s = await h.scheduler.create({
        ...residentInput,
        residentConfig: { ...residentInput.residentConfig, stopGraceMs: 4_000 },
      });
      const pausing = expect(h.scheduler.pause(s.id)).rejects.toThrow('stop unconfirmed');
      await vi.advanceTimersByTimeAsync(4_000);
      expect(releaseSignal!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(4_000);
      await pausing;
      expect(releaseSignal!.aborted).toBe(true);
      expect((await h.scheduler.get(s.id))?.status).toBe('paused');
    } finally {
      finishRelease();
      await h.scheduler.stop();
      vi.useRealTimers();
    }
  });

  it('持续运行 review r3 Codex P1：stop 合并派发中的任务，在飞事件执行体也被放掉', async () => {
    vi.useFakeTimers();
    const clock = new FakeClock();
    const order: string[] = [];
    let fireStarted: (() => void) | undefined;
    const fireStartedPromise = new Promise<void>((resolve) => {
      fireStarted = resolve;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      releaseResidentExecutor: async () => {
        order.push('release');
      },
      runnerImpl: (_schedule, ctx) => {
        order.push('fire-start');
        fireStarted?.();
        return new Promise<FireResult>((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              order.push('run-aborted');
              resolve({ sessionId: 'sess-r' });
            },
            { once: true },
          );
        });
      },
    });
    try {
      await h.scheduler.start();
      await h.scheduler.create(residentInput);
      clock.advance(60_000);
      const ticking = h.scheduler.tick();
      await fireStartedPromise;
      const stopping = h.scheduler.stop();
      await vi.advanceTimersByTimeAsync(200);
      await Promise.all([ticking, stopping]);
      expect(order).toContain('run-aborted');
      expect(order.indexOf('release')).toBeGreaterThan(order.indexOf('run-aborted'));
      expect(order.filter((x) => x === 'release').length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['pause', 'delete'] as const)('持续运行 %s 放掉期间 reload 回表不复活派发（拆除栅栏）', async (action) => {
    vi.useFakeTimers();
    const clock = new FakeClock();
    let fires = 0;
    let releaseEntered: (() => void) | undefined;
    const releaseEnteredPromise = new Promise<void>((resolve) => {
      releaseEntered = resolve;
    });
    let releaseGate: (() => void) | undefined;
    const releaseGatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      releaseResidentExecutor: async () => {
        releaseEntered?.();
        await releaseGatePromise;
      },
      runnerImpl: async () => {
        fires += 1;
        return { sessionId: 'sess-r' };
      },
    });
    try {
      await h.scheduler.start();
      const s = await h.scheduler.create(residentInput);
      await tickOnce(h, clock, 60_000);
      await vi.advanceTimersByTimeAsync(50);
      expect(fires).toBe(1);
      const tearingDown = h.scheduler[action](s.id);
      await releaseEnteredPromise;
      await tickOnce(h, clock, 60_000);
      expect(fires).toBe(1);
      releaseGate?.();
      await tearingDown;
      const row = await h.scheduler.get(s.id);
      if (action === 'pause') {
        expect(row?.status).toBe('paused');
      } else {
        expect(row).toBeNull();
      }
      await tickOnce(h, clock, 60_000);
      expect(fires).toBe(1);
    } finally {
      releaseGate?.();
      await h.scheduler.stop();
      vi.useRealTimers();
    }
  });

  it('持续运行 4.2 在飞时改命令：中止→放掉→落库→拉起', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    let fireStarted: (() => void) | undefined;
    const fireStartedPromise = new Promise<void>((resolve) => {
      fireStarted = resolve;
    });
    const h = makeHarness({
      clock,
      releaseResidentExecutor: async () => {
        order.push('release');
      },
      ensureResidentExecutor: async () => {
        order.push('ensure');
      },
      runnerImpl: (_schedule, ctx) => {
        order.push('fire-start');
        fireStarted?.();
        return new Promise<FireResult>((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              order.push('run-aborted');
              resolve({ sessionId: 'sess-r' });
            },
            { once: true },
          );
        });
      },
    });
    const originalUpdate = h.storage.update.bind(h.storage);
    h.storage.update = async (...args: Parameters<InMemoryStorage['update']>) => {
      order.push('save');
      return originalUpdate(...args);
    };
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    const pending = h.scheduler.runNow(s.id);
    await fireStartedPromise;
    await h.scheduler.update(s.id, {
      scriptConfig: { ...residentInput.scriptConfig, command: 'node two.js', capabilities: [] },
    });
    await pending;

    expect(order.indexOf('run-aborted')).toBeGreaterThan(order.indexOf('fire-start'));
    expect(order.indexOf('release')).toBeGreaterThan(order.indexOf('run-aborted'));
    expect(order.lastIndexOf('save')).toBeGreaterThan(order.indexOf('release'));
    expect(order.lastIndexOf('ensure')).toBeGreaterThan(order.lastIndexOf('save'));
    expect(h.storage.deletedScheduleIds).toEqual([]);
  });

  it('持续运行 4.4 应用停止等待在飞结算后才放掉执行体', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    let fireStarted: (() => void) | undefined;
    const fireStartedPromise = new Promise<void>((resolve) => {
      fireStarted = resolve;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        order.push('ensure');
      },
      releaseResidentExecutor: async () => {
        order.push('release');
      },
      runnerImpl: (_schedule, ctx) => {
        order.push('fire-start');
        fireStarted?.();
        return new Promise<FireResult>((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              queueMicrotask(() => {
                order.push('run-settled');
                resolve({ sessionId: 'sess-r' });
              });
            },
            { once: true },
          );
        });
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    const pending = h.scheduler.runNow(s.id);
    await fireStartedPromise;
    await h.scheduler.stop();
    await pending;
    expect(order.indexOf('run-settled')).toBeGreaterThan(order.indexOf('fire-start'));
    expect(order.indexOf('release')).toBeGreaterThan(order.indexOf('run-settled'));
  });

  it('持续运行 4.4 只改名称不中止在飞运行', async () => {
    const clock = new FakeClock();
    const order: string[] = [];
    let fireStarted: (() => void) | undefined;
    const fireStartedPromise = new Promise<void>((resolve) => {
      fireStarted = resolve;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      runnerImpl: (_schedule, ctx) => {
        order.push('fire-start');
        fireStarted?.();
        return new Promise<FireResult>((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              order.push('run-aborted');
              resolve({ sessionId: 'sess-r' });
            },
            { once: true },
          );
        });
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    const pending = h.scheduler.runNow(s.id);
    await fireStartedPromise;
    await h.scheduler.update(s.id, { name: 'rename-only' });
    expect(order).not.toContain('run-aborted');

    await h.scheduler.pause(s.id);
    await pending;
    expect(order).toContain('run-aborted');
  });

  it.each(['expireAt', 'non-recurring'] as const)('持续运行 %s 终结后放掉执行体', async (reason) => {
    const clock = new FakeClock();
    const order: string[] = [];
    const h = makeHarness({
      clock,
      releaseResidentExecutor: async () => {
        order.push('release');
      },
      ensureResidentExecutor: async () => {
        order.push('ensure');
      },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create({
      ...residentInput,
      ...(reason === 'expireAt'
        ? { recurring: true, expireAt: clock.now() + 10_000 }
        : { recurring: false }),
    });
    order.length = 0;
    await tickOnce(h, clock);
    expect((await h.scheduler.get(s.id))?.status).toBe('expired');
    expect(order).toContain('release');
  });

  it('持续运行 runNow 返回值携带 silenced：安静成功为真，普通成功为假', async () => {
    const clock = new FakeClock();
    let quiet = false;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      runnerImpl: async () => ({ sessionId: 'sess-r', quiet }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    const normal = (await h.scheduler.runNow(s.id)) as { silenced?: boolean } | null;
    expect(normal?.silenced ?? false).toBe(false);
    quiet = true;
    const silencedRun = (await h.scheduler.runNow(s.id)) as { silenced?: boolean } | null;
    expect(silencedRun?.silenced ?? false).toBe(true);
  });

  it('r4 守卫：update 重试轮守卫不匹配抛出后拆除栅栏不泄漏（try/finally 收口）', async () => {
    const clock = new FakeClock();
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    const realUpdate = h.storage.update.bind(h.storage);
    let outerSeen = false;
    vi.spyOn(h.storage, 'update').mockImplementation(async (id, updates, expected) => {
      const patch = updates as { scriptConfig?: { command?: string }; updatedAt?: number };
      if (
        !outerSeen &&
        patch.scriptConfig?.command === 'node watch2.js' &&
        typeof patch.updatedAt === 'number'
      ) {
        outerSeen = true;
        await realUpdate(id, {
          name: 'concurrent-rewrite',
          updatedAt: patch.updatedAt + 1,
        });
        return null;
      }
      return realUpdate(id, updates, expected);
    });
    const staleExpected = { ...(await h.scheduler.get(s.id))! };
    await expect(
      h.scheduler.update(
        s.id,
        { scriptConfig: { command: 'node watch2.js', capabilities: [] } },
        staleExpected,
      ),
    ).rejects.toThrow('Schedule changed');
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(2);
    await h.scheduler.stop();
  });

  it('resident update retry releases only its own teardown fence', async () => {
    const clock = new FakeClock();
    const ensureFenceDepths: number[] = [];
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async ({ schedule }) => {
        const fences = (h.scheduler as unknown as {
          residentTeardownFences: Map<string, number>;
        }).residentTeardownFences;
        ensureFenceDepths.push(fences.get(schedule.id) ?? 0);
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    const storageUpdate = h.storage.update.bind(h.storage);
    const updateSpy = vi.spyOn(h.storage, 'update').mockImplementationOnce(async () => null);
    await h.scheduler.update(s.id, {
      scriptConfig: { ...residentInput.scriptConfig, command: 'node watch-retry.js' },
    });
    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(ensureFenceDepths).toEqual([0, 1]);
    updateSpy.mockImplementation(storageUpdate);
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    await h.scheduler.stop();
  });

  it('r4 守卫：pause 写库失败后拆除栅栏不泄漏，恢复后继续投递', async () => {
    const clock = new FakeClock();
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    const realUpdate = h.storage.update.bind(h.storage);
    vi.spyOn(h.storage, 'update').mockImplementation(async (id, updates, expected) => {
      if ((updates as { status?: string }).status === 'paused') return null;
      return realUpdate(id, updates, expected);
    });
    await expect(h.scheduler.pause(s.id)).rejects.toThrow('Schedule not found');
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    expect((await h.scheduler.get(s.id))?.status).toBe('active');
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(2);
    await h.scheduler.stop();
  });

  it('r4 守卫：过期探针在途期间完成暂停，本轮不派发、已拆行不发起认领', async () => {
    const clock = new FakeClock();
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      releaseResidentExecutor: async () => {},
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const expireAt = clock.now() + 130_000;
    const s = await h.scheduler.create({ ...residentInput, expireAt });
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((r) => {
      releaseProbe = r;
    });
    const realUpdate = h.storage.update.bind(h.storage);
    let probeSeen = false;
    vi.spyOn(h.storage, 'update').mockImplementation(async (id, updates, expected) => {
      const patch = updates as { status?: string };
      if (!probeSeen && patch.status === 'expired') {
        probeSeen = true;
        await probeGate;
        return realUpdate(id, updates, expected);
      }
      return realUpdate(id, updates, expected);
    });
    const realClaim = h.storage.claimDueFire.bind(h.storage);
    let claimCalls = 0;
    vi.spyOn(h.storage, 'claimDueFire').mockImplementation(async (...args) => {
      claimCalls += 1;
      return realClaim(...args);
    });
    clock.setTo(expireAt + 1);
    const ticking = h.scheduler.tick();
    await h.scheduler.pause(s.id);
    releaseProbe();
    await ticking;
    expect(h.fireCalls.length).toBe(1);
    expect(claimCalls).toBe(0);
    expect((await h.scheduler.get(s.id))?.status).toBe('paused');
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await h.scheduler.stop();
  });

  it('r4 守卫：claim 阶段 attempt 打标并纳入拆除等待，超时放行后迟到管线按合并守卫收尾', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {},
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    ensureCalls = 0;
    let releaseInsert!: () => void;
    const insertGate = new Promise<void>((r) => {
      releaseInsert = r;
    });
    const realInsert = h.storage.insertRun.bind(h.storage);
    let insertSeen = false;
    vi.spyOn(h.storage, 'insertRun').mockImplementation(async (...args) => {
      if (!insertSeen) {
        insertSeen = true;
        await insertGate;
      }
      return realInsert(...args);
    });
    clock.advance(60_000);
    const ticking = h.scheduler.tick();
    await new Promise((r) => setTimeout(r, 0));
    const pausing = h.scheduler.pause(s.id);
    await new Promise((r) => setTimeout(r, 0));
    clock.advance(6_000);
    await pausing;
    expect((await h.scheduler.get(s.id))?.status).toBe('paused');
    releaseInsert();
    await ticking;
    expect(h.fireCalls.length).toBe(1);
    expect(ensureCalls).toBe(0);
    const runs = await h.storage.listRuns(s.id);
    expect(runs[0]).toEqual(
      expect.objectContaining({ status: 'aborted', errorMsg: 'schedule teardown in progress' }),
    );
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await h.scheduler.stop();
  });

  it('r4 守卫：拆除进行中（栅栏在场）手工 runNow 落 aborted run，不投递', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releasePause!: () => void;
    const pauseGate = new Promise<void>((r) => {
      releasePause = r;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {
        await pauseGate;
      },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    ensureCalls = 0;
    const pausing = h.scheduler.pause(s.id);
    await new Promise((r) => setTimeout(r, 0));
    const run = await h.scheduler.runNow(s.id);
    expect(run.runId).toBeTruthy();
    expect(h.fireCalls.length).toBe(0);
    expect(ensureCalls).toBe(0);
    const runs = await h.storage.listRuns(s.id);
    expect(runs[0]).toEqual(
      expect.objectContaining({ status: 'aborted', errorMsg: 'schedule torn down before dispatch' }),
    );
    releasePause();
    await pausing;
    expect((await h.scheduler.get(s.id))?.status).toBe('paused');
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await h.scheduler.stop();
  });
  it('r4 守卫：栅栏在场时迟到管线以栅栏子句收尾，收尾释放拆除等待', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseInsert!: () => void;
    const insertGate = new Promise<void>((r) => {
      releaseInsert = r;
    });
        const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {},
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    ensureCalls = 0;
    const origInsert = h.storage.insertRun.bind(h.storage);
    let insertEntered = false;
    vi.spyOn(h.storage, 'insertRun').mockImplementation(async (...args) => {
      insertEntered = true;
      await insertGate;
      return origInsert(...args);
    });
    const claimMarkers = () =>
      (h.scheduler as unknown as { claimTeardownAbortedRunIds: Set<string> }).claimTeardownAbortedRunIds;
    clock.advance(60_000);
    const ticking = h.scheduler.tick();
    await yieldUntil(() => insertEntered);
    const pausing = h.scheduler.pause(s.id);
    await yieldUntil(() => claimMarkers().size > 0);
    releaseInsert();
    await pausing;
    await ticking;
    expect(h.fireCalls.length).toBe(0);
    expect(ensureCalls).toBe(0);
    const runs = await h.storage.listRuns(s.id);
    expect(runs[0]).toEqual(
      expect.objectContaining({ status: 'aborted', errorMsg: 'schedule torn down before dispatch' }),
    );
    expect((await h.scheduler.get(s.id))?.status).toBe('paused');
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await h.scheduler.stop();
  });
  it('r4 守卫：终结等待窗口内时钟回拨后 resume 落地，结算复检行身份保住执行体', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseCalls = 0;
    let runsSettled = false;
    let runGate: (() => void) | undefined;
    const runGatePromise = new Promise<void>((r) => {
      runGate = r;
    });
    let releaseGate: (() => void) | undefined;
    const releaseGatePromise = new Promise<void>((r) => {
      releaseGate = r;
    });
    let runsStarted = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {
        releaseCalls += 1;
        await releaseGatePromise;
      },
      runnerImpl: async () => {
        runsStarted += 1;
        if (runsStarted >= 2) await runGatePromise;
        runsSettled = true;
        return { sessionId: 'sess-r' };
      },
    });
    await h.scheduler.start();
    const expireAt = clock.now() + 90_000;
    const s = await h.scheduler.create({ ...residentInput, expireAt });
    await tickOnce(h, clock);
    const runNowPromise = h.scheduler.runNow(s.id);
    await new Promise((r) => setTimeout(r, 0));
    clock.setTo(expireAt + 1);
    const ticking = h.scheduler.tick();
    await new Promise((r) => setTimeout(r, 0));
    clock.setTo(expireAt - 30_000);
    await h.scheduler.resume(s.id);
    runGate?.();
    await ticking;
    await runNowPromise;
    await yieldUntil(() => runsSettled);
    expect(releaseCalls).toBe(0);
    expect(ensureCalls).toBe(4);
    expect((await h.scheduler.get(s.id))?.status).toBe('active');
    releaseGate?.();
    await h.scheduler.stop();
  });

  it('r4 守卫：编辑写库失败回滚后按旧配置补拉执行体', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseCalls = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {
        releaseCalls += 1;
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    ensureCalls = 0;
    releaseCalls = 0;
    const realUpdate = h.storage.update.bind(h.storage);
    vi.spyOn(h.storage, 'update').mockImplementation(async (id, updates, expected) => {
      if ((updates as { scriptConfig?: { command?: string } }).scriptConfig?.command === 'node watch2.js') {
        throw new Error('db down');
      }
      return realUpdate(id, updates, expected);
    });
    await expect(
      h.scheduler.update(s.id, { scriptConfig: { command: 'node watch2.js', capabilities: [] } }),
    ).rejects.toThrow('db down');
    await new Promise((r) => setTimeout(r, 0));
    expect(releaseCalls).toBe(1);
    expect(ensureCalls).toBe(1);
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(2);
    await h.scheduler.stop();
  });

  it('r5 守卫：lastFiredAt 落库窗口内完成暂停，迟到管线按离册复查丢弃', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let runsStarted = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      runnerImpl: async () => {
        runsStarted += 1;
        if (runsStarted >= 2) throw new Error('runner must not be reached');
        return { sessionId: 'sess-r' };
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    ensureCalls = 0;
    let releaseUpdate!: () => void;
    let updateEntered = false;
    const updateGate = new Promise<void>((r) => {
      releaseUpdate = r;
    });
    const origUpdate = h.storage.update.bind(h.storage);
    vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, ...rest) => {
      if (id === s.id && patch && typeof patch === 'object' && 'lastFiredAt' in (patch as object)) {
        updateEntered = true;
        await updateGate;
      }
      return origUpdate(id, patch, ...rest);
    });
    const running = h.scheduler.runNow(s.id);
    await yieldUntil(() => updateEntered);
    const pausing = h.scheduler.pause(s.id);
    await vi.waitFor(() => expect((h.scheduler as unknown as { claimTeardownAbortedRunIds: Set<string> }).claimTeardownAbortedRunIds.size).toBe(1));
    releaseUpdate();
    await Promise.all([running, pausing]);
    expect((await h.scheduler.get(s.id))?.status).toBe('paused');
    expect(ensureCalls).toBe(0);
    const runs = await h.storage.listRuns(s.id);
    expect(runs).toHaveLength(2);
    expect(runs[runs.length - 1]).toEqual(
      expect.objectContaining({ status: 'aborted', errorMsg: 'schedule teardown in progress' }),
    );
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await h.scheduler.stop();
  });

  it('r5 守卫：暂停行强投的执行体持有在停机时被释放', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseCalls = 0;
    let runsStarted = 0;
    let runGate: (() => void) | undefined;
    const runGatePromise = new Promise<void>((r) => {
      runGate = r;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {
        releaseCalls += 1;
      },
      runnerImpl: async () => {
        runsStarted += 1;
        if (runsStarted >= 2) await runGatePromise;
        return { sessionId: 'sess-r' };
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    ensureCalls = 0;
    releaseCalls = 0;
    await h.scheduler.pause(s.id);
    expect(releaseCalls).toBe(1);
    releaseCalls = 0;
    const running = h.scheduler.runNow(s.id);
    await yieldUntil(() => ensureCalls === 1);
    const stopping = h.scheduler.stop();
    runGate?.();
    await stopping;
    await running;
    expect(releaseCalls).toBe(1);
  });

  it('r5 守卫：暂停行强投正常结算后放掉执行体，不留悬空持有', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseCalls = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {
        releaseCalls += 1;
      },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    ensureCalls = 0;
    releaseCalls = 0;
    await h.scheduler.pause(s.id);
    releaseCalls = 0;
    await h.scheduler.runNow(s.id);
    expect(releaseCalls).toBe(1);
    expect(ensureCalls).toBe(1);
    const holders = (h.scheduler as unknown as {
      residentExecutorHolders: Map<string, unknown>;
    }).residentExecutorHolders;
    expect(holders.size).toBe(0);
    await h.scheduler.stop();
  });

  it('r6 守卫：输掉中止竞态的 ensure 迟到成功，孤儿执行体被就地放掉', async () => {
    const clock = new FakeClock();
    let releaseCalls = 0;
    let ensureCall = 0;
    let resolveEnsure!: () => void;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: () => {
        ensureCall += 1;
        if (ensureCall === 1) return Promise.resolve();
        return new Promise<void>((resolve) => {
          resolveEnsure = resolve;
        });
      },
      releaseResidentExecutor: async () => {
        releaseCalls += 1;
      },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    const pending = h.scheduler.runNow(s.id);
    await yieldUntil(() => typeof resolveEnsure === 'function');
    await h.scheduler.pause(s.id);
    expect(releaseCalls).toBe(1);
    resolveEnsure();
    await pending;
    await yieldUntil(() => releaseCalls >= 2);
    expect(releaseCalls).toBe(2);
    const holders = (h.scheduler as unknown as {
      residentExecutorHolders: Map<string, unknown>;
    }).residentExecutorHolders;
    expect(holders.size).toBe(0);
    await h.scheduler.stop();
  });

  it('r6 守卫：pause 写库失败时不拆执行体，缓存行与派发都不受影响', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseCalls = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {
        releaseCalls += 1;
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    ensureCalls = 0;
    releaseCalls = 0;
    vi.spyOn(h.storage, 'update').mockRejectedValueOnce(new Error('db down'));
    await expect(h.scheduler.pause(s.id)).rejects.toThrow('db down');
    expect(releaseCalls).toBe(0);
    expect(ensureCalls).toBe(0);
    const cached = (h.scheduler as unknown as {
      activeSchedules: Map<string, { status: string }>;
    }).activeSchedules;
    expect(cached.get(s.id)?.status).toBe('active');
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    expect((await h.scheduler.get(s.id))?.status).toBe('active');
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(2);
    await h.scheduler.stop();
  });

  it('r6 守卫：delete 末步写库失败后停在 paused，执行体不再被补拉', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseCalls = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {
        releaseCalls += 1;
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    ensureCalls = 0;
    releaseCalls = 0;
    vi.spyOn(h.storage, 'delete').mockRejectedValueOnce(new Error('db down'));
    await expect(h.scheduler.delete(s.id)).rejects.toThrow('db down');
    expect(releaseCalls).toBe(1);
    expect(ensureCalls).toBe(0);
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    expect((await h.scheduler.get(s.id))?.status).toBe('paused');
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    await h.scheduler.stop();
  });

  it('r7 守卫：重试递归在写库前抛出时恢复缓存行与执行体', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseCalls = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {
        releaseCalls += 1;
        await h.storage.update(s.id, { nextFireAt: (s.nextFireAt ?? 0) + 1 });
      },
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    ensureCalls = 0;
    releaseCalls = 0;
    const before = await h.scheduler.get(s.id);
    await expect(
      h.scheduler.update(s.id, { residentConfig: { heartbeatIntervalMs: 20_000, heartbeatTimeoutMs: 60_000 } }, { ...before! }),
    ).rejects.toThrow('Schedule changed; refresh before executing the approved action');
    await yieldUntil(() => ensureCalls >= 1);
    expect(releaseCalls).toBe(1);
    const cached = (h.scheduler as unknown as {
      activeSchedules: Map<string, { status: string; nextFireAt?: number }>;
    }).activeSchedules;
    expect(cached.get(s.id)?.status).toBe('active');
    expect(cached.get(s.id)?.nextFireAt).toBe((s.nextFireAt ?? 0) + 1);
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(2);
    await h.scheduler.stop();
  });

  it('r9 守卫：runNow 预登记窗口内删除挂起在释放钩子，恢复后按栅栏收尾不投递', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseCalls = 0;
    let releaseGateResolve: (() => void) | null = null;
    const releaseGate = new Promise<void>((resolve) => { releaseGateResolve = resolve; });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {
        releaseCalls += 1;
        await releaseGate;
      },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    ensureCalls = 0;
    releaseCalls = 0;
    const updateRunSpy = vi.spyOn(h.storage, 'updateRun');
    let releaseGet: (() => void) | null = null;
    let getGated = false;
    const origGet = h.storage.get.bind(h.storage);
    vi.spyOn(h.storage, 'get').mockImplementation(((id: string) => {
      if (!getGated) {
        getGated = true;
        return new Promise((resolve) => { releaseGet = () => resolve(origGet(id)); });
      }
      return origGet(id);
    }) as typeof h.storage.get);
    const pending = h.scheduler.runNow(s.id);
    await yieldUntil(() => typeof releaseGet === 'function');
    const deleting = h.scheduler.delete(s.id);
    await vi.waitFor(() => expect((h.scheduler as unknown as { claimTeardownAbortedRunIds: Set<string> }).claimTeardownAbortedRunIds.size).toBe(1));
    releaseGet!();
    const result = await pending;
    await yieldUntil(() => releaseCalls >= 1);
    expect(result.runId).toBe('id-3');
    releaseGateResolve!();
    await deleting;
    expect(await h.scheduler.get(s.id)).toBeNull();
    const drop = updateRunSpy.mock.calls.find((c) => c[1].errorMsg?.includes('torn down'));
    expect(drop?.[1].status).toBe('aborted');
    expect(h.fireCalls.length).toBe(1);
    expect(ensureCalls).toBe(0);
    expect(releaseCalls).toBe(1);
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await h.scheduler.stop();
  });

  it('r9 守卫：删除整体完成（豁免排水）后落库窗口恢复，update 判空收尾不投递', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseCalls = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {
        releaseCalls += 1;
      },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    expect(h.fireCalls.length).toBe(1);
    ensureCalls = 0;
    releaseCalls = 0;
    const updateRunSpy = vi.spyOn(h.storage, 'updateRun');
    let releaseUpdate: (() => void) | null = null;
    let updateGated = false;
    const origUpdate = h.storage.update.bind(h.storage);
    vi.spyOn(h.storage, 'update').mockImplementation(
      ((
        id: string,
        patch: Parameters<typeof h.storage.update>[1],
        expected?: Parameters<typeof h.storage.update>[2],
      ) => {
        if (!updateGated) {
          updateGated = true;
          return new Promise((resolve) => {
            releaseUpdate = () => resolve(origUpdate(id, patch, expected));
          });
        }
        return origUpdate(id, patch, expected);
      }) as typeof h.storage.update,
    );
    const pending = h.scheduler.runNow(s.id);
    await yieldUntil(() => typeof releaseUpdate === 'function');
    await h.scheduler.delete(s.id, { exemptRunIds: ['id-3'] });
    releaseUpdate!();
    const result = await pending;
    expect(result.runId).toBe('id-3');
    const drop = updateRunSpy.mock.calls.find((c) => c[1].errorMsg?.includes('deleted before dispatch'));
    expect(drop?.[1].status).toBe('aborted');
    expect(h.fireCalls.length).toBe(1);
    expect(ensureCalls).toBe(0);
    expect(releaseCalls).toBe(1);
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await h.scheduler.stop();
  });

  it('r9 守卫：ensure 钩子同步 throw 后登记收尾，迟到成功不再被残册放行判定挡住', async () => {
    vi.useFakeTimers();
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseCalls = 0;
    let resolveSecond!: () => void;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: () => {
        ensureCalls += 1;
        if (ensureCalls === 1) throw new Error('ensure exploded synchronously');
        return new Promise<void>((resolve) => { resolveSecond = resolve; });
      },
      releaseResidentExecutor: async () => { releaseCalls += 1; },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    try {
      await h.scheduler.start();
      const s = await h.scheduler.create({ ...residentInput, residentConfig: { eventHardCapMs: 5_000, startTimeoutMs: 4_000 } });
      const pending = h.scheduler.runNow(s.id);
      await vi.advanceTimersByTimeAsync(5_000);
      await pending;
      const failedRun = [...h.storage.runs.values()][0];
      expect(failedRun?.status).toBe('failed');
      resolveSecond();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(releaseCalls).toBe(1);
    } finally {
      await h.scheduler.stop();
      vi.useRealTimers();
    }
  });

  it('r9 守卫：release 钩子同步 throw 不卡栅栏，pause 报告失败且持久化暂停', async () => {
    const clock = new FakeClock();
    let releaseCalls = 0;
    let releaseFails = true;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      releaseResidentExecutor: () => {
        releaseCalls += 1;
        if (releaseFails) throw new Error('release exploded synchronously');
        return Promise.resolve();
      },
      runnerImpl: async () => ({ sessionId: 'sess-r' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    await expect(h.scheduler.pause(s.id)).rejects.toThrow('release exploded synchronously');
    expect(releaseCalls).toBe(1);
    const row = await h.storage.get(s.id);
    expect(row?.status).toBe('paused');
    await expect(h.scheduler.resume(s.id)).rejects.toThrow('release exploded synchronously');
    expect((await h.storage.get(s.id))?.status).toBe('paused');
    releaseFails = false;
    await h.scheduler.resume(s.id);
    const resumed = await h.storage.get(s.id);
    expect(resumed?.status).toBe('active');
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    await h.scheduler.stop();
  });

  it.each(['pause', 'delete'] as const)('%s blocks resident recovery until the previous executor is released', async action => {
    const ensure = vi.fn(async () => {});
    const release = vi.fn().mockRejectedValueOnce(new Error('stop unconfirmed'))
      .mockRejectedValueOnce(new Error('still running')).mockResolvedValue(undefined);
    const processRelease = vi.fn().mockResolvedValue(undefined);
    const h = makeHarness({ ensureResidentExecutor: ensure, releaseResidentExecutor: release, releaseScheduleProcesses: processRelease });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    ensure.mockClear();
    await expect(h.scheduler[action](s.id)).rejects.toThrow('stop unconfirmed');
    expect(processRelease).toHaveBeenCalledWith(s.id, new Set());
    expect((await h.storage.get(s.id))?.status).toBe('paused');
    await expect(h.scheduler.runNow(s.id)).rejects.toThrow('release is pending');
    await expect(h.scheduler.resume(s.id)).rejects.toThrow('still running');
    expect((await h.storage.get(s.id))?.status).toBe('paused');
    expect(ensure).not.toHaveBeenCalled();
    expect((await h.scheduler.resume(s.id)).status).toBe('active');
    expect(ensure).toHaveBeenCalledTimes(1);
    await h.scheduler.stop();
  });

  it('bounds recovery and shutdown when an earlier resident release never settles', async () => {
    vi.useFakeTimers();
    const release = vi.fn(() => new Promise<void>(() => {}));
    const ensure = vi.fn(async () => {});
    const h = makeHarness({ ensureResidentExecutor: ensure, releaseResidentExecutor: release });
    try {
      await h.scheduler.start();
      const s = await h.scheduler.create(residentInput);
      ensure.mockClear();
      const pause = h.scheduler.pause(s.id);
      const pauseRejected = expect(pause).rejects.toThrow('stop unconfirmed');
      await vi.advanceTimersByTimeAsync(14_000);
      await pauseRejected;
      expect(release).toHaveBeenCalledTimes(1);
      const resume = h.scheduler.resume(s.id);
      const resumeRejected = expect(resume).rejects.toThrow('stop unconfirmed');
      await vi.advanceTimersByTimeAsync(14_000);
      await resumeRejected;
      expect((await h.storage.get(s.id))?.status).toBe('paused');
      await expect(h.scheduler.runNow(s.id)).rejects.toThrow('release is pending');
      const updating = h.scheduler.update(s.id, { name: 'updated' });
      const updateRejected = expect(updating).rejects.toThrow('stop unconfirmed');
      await vi.advanceTimersByTimeAsync(14_000);
      await updateRejected;
      const deleting = h.scheduler.delete(s.id);
      const deleteRejected = expect(deleting).rejects.toThrow('stop unconfirmed');
      await vi.advanceTimersByTimeAsync(14_000);
      await deleteRejected;
      expect((await h.storage.get(s.id))?.status).toBe('paused');
      expect(ensure).not.toHaveBeenCalled();
      const stopping = h.scheduler.stop();
      const stopRejected = expect(stopping).rejects.toThrow('release was not confirmed');
      await vi.advanceTimersByTimeAsync(10_000);
      await stopRejected;
      expect(release).toHaveBeenCalledTimes(1);
      expect(ensure).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for a timed-out expiry release before resuming the resident executor', async () => {
    vi.useFakeTimers();
    let finishRelease!: () => void;
    let releaseStarted!: () => void;
    let releaseFailed!: () => void;
    const started = new Promise<void>(resolve => { releaseStarted = resolve; });
    const failed = new Promise<void>(resolve => { releaseFailed = resolve; });
    const gate = new Promise<void>(resolve => { finishRelease = resolve; });
    const release = vi.fn(async () => { releaseStarted(); await gate; });
    const ensure = vi.fn(async () => {});
    const h = makeHarness({
      ensureResidentExecutor: ensure, releaseResidentExecutor: release,
      logger: { warn: message => { if (String(message).includes('resident executor release failed')) releaseFailed(); } },
    });
    try {
      await h.scheduler.start();
      const expireAt = h.clock.now() + 10_000;
      const s = await h.scheduler.create({ ...residentInput, expireAt });
      ensure.mockClear();
      h.clock.setTo(expireAt + 1);
      await h.scheduler.tick();
      await started;
      await vi.advanceTimersByTimeAsync(10_000);
      await failed;
      h.clock.setTo(expireAt - 1);
      const resumed = h.scheduler.resume(s.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(release).toHaveBeenCalledTimes(1);
      expect(ensure).not.toHaveBeenCalled();
      finishRelease();
      expect((await resumed).status).toBe('active');
      expect(release).toHaveBeenCalledTimes(1);
      expect(ensure).toHaveBeenCalledTimes(1);
      await h.scheduler.stop();
    } finally {
      finishRelease();
      vi.useRealTimers();
    }
  });

  it('retries an unconfirmed expiry release on ticks with a bounded interval', async () => {
    let failureLogged!: () => void;
    let retried!: () => void;
    const failed = new Promise<void>(resolve => { failureLogged = resolve; });
    const retriedRelease = new Promise<void>(resolve => { retried = resolve; });
    const release = vi.fn().mockRejectedValueOnce(new Error('unconfirmed'))
      .mockImplementation(async () => { retried(); });
    const h = makeHarness({
      ensureResidentExecutor: async () => {}, releaseResidentExecutor: release,
      logger: { warn: message => { if (String(message).includes('resident executor release failed')) failureLogged(); } },
    });
    await h.scheduler.start();
    const expireAt = h.clock.now() + 10_000;
    await h.scheduler.create({ ...residentInput, expireAt });
    h.clock.setTo(expireAt + 1);
    await h.scheduler.tick();
    await failed;
    h.clock.advance(29_999);
    await h.scheduler.tick();
    expect(release).toHaveBeenCalledTimes(1);
    h.clock.advance(1);
    await h.scheduler.tick();
    await retriedRelease;
    expect(release).toHaveBeenCalledTimes(2);
    await h.scheduler.stop();
  });

  it('resident stop rejection preserves configuration and recovery row, and allows retry', async () => {
    const clock = new FakeClock();
    const ensure = vi.fn(async () => {});
    const release = vi.fn(async (): Promise<void> => { throw new Error('stop unconfirmed'); });
    const h = makeHarness({ clock, ensureResidentExecutor: ensure, releaseResidentExecutor: release });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    ensure.mockClear();
    await expect(h.scheduler.update(s.id, { targetSessionId: 'new-session' })).rejects.toThrow('stop unconfirmed');
    expect(await h.storage.get(s.id)).toEqual(s);
    expect(ensure).not.toHaveBeenCalled();
    release.mockResolvedValueOnce(undefined);
    expect(await h.scheduler.update(s.id, { targetSessionId: 'new-session' })).toMatchObject({ targetSessionId: 'new-session' });
    expect(ensure).toHaveBeenCalledTimes(1);
    ensure.mockClear();
    await expect(h.scheduler.delete(s.id)).rejects.toThrow('stop unconfirmed');
    expect(await h.storage.get(s.id)).toMatchObject({ id: s.id, status: 'paused', lifecycle: 'resident' });
    expect(ensure).not.toHaveBeenCalled();
    const fences = (h.scheduler as unknown as { residentTeardownFences: Map<string, number> }).residentTeardownFences;
    expect(fences.size).toBe(0);
    release.mockResolvedValue(undefined);
    await h.scheduler.delete(s.id);
    expect(await h.storage.get(s.id)).toBeNull();
    await h.scheduler.stop();
  });

  it('r9 守卫：强投暂停行终局写失败，无归属持有仍被放掉', async () => {
    const clock = new FakeClock();
    let releaseCalls = 0;
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {},
      releaseResidentExecutor: async () => { releaseCalls += 1; },
      runnerImpl: async () => ({ sessionId: 'sess-f' }),
    });
    await h.scheduler.start();
    const s = await h.scheduler.create(residentInput);
    await tickOnce(h, clock);
    await h.scheduler.pause(s.id);
    releaseCalls = 0;
    const realUpdate = h.storage.update.bind(h.storage);
    const updateSpy = vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch) => {
      if (patch && 'lastFinishedAt' in patch) throw new Error('db down');
      return realUpdate(id, patch);
    });
    let g3Err: unknown;
    try {
      await h.scheduler.runNow(s.id);
    } catch (e) {
      g3Err = e;
    }
    await yieldUntil(() => releaseCalls >= 1);
    expect(releaseCalls).toBe(1);
    expect(g3Err).toBeInstanceOf(Error);
    updateSpy.mockRestore();
    await h.scheduler.stop();
  });

  it('r11 守卫：stop 排水窗口里挂起的 pause 写库失败后不留执行体、不漏栅栏', async () => {
    const clock = new FakeClock();
    let ensureCalls = 0;
    let releaseCalls = 0;
    let runnerStarted = false;
    let stoppingSettled = false;
    let resolveS2Run!: () => void;
    let rejectPausedWrite!: (err: Error) => void;
    const pausedWriteGate = new Promise<never>((_, reject) => {
      rejectPausedWrite = reject;
    });
    const h = makeHarness({
      clock,
      ensureResidentExecutor: async () => {
        ensureCalls += 1;
      },
      releaseResidentExecutor: async () => {
        releaseCalls += 1;
      },
      runnerImpl: (schedule) =>
        new Promise<{ sessionId: string }>((resolve) => {
          if (schedule.id === s2.id) {
            runnerStarted = true;
            resolveS2Run = () => resolve({ sessionId: 'sess-s2' });
          }
        }),
    });
    await h.scheduler.start();
    const s1 = await h.scheduler.create(residentInput);
    const s2 = await h.scheduler.create({ ...residentInput, name: 'r11-s2' });
    void h.scheduler.runNow(s2.id);
    await yieldUntil(() => runnerStarted);
    const realUpdate = h.storage.update.bind(h.storage);
    const updateSpy = vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch) => {
      if ((patch as { status?: string } | undefined)?.status === 'paused') {
        await pausedWriteGate;
      }
      return realUpdate(id, patch);
    });
    const pausingRejected = expect(h.scheduler.pause(s1.id)).rejects.toThrow('db down');
    await yieldUntil(() => ensureCalls >= 2);
    const stopping = h.scheduler.stop(); stopping.then(()=>{stoppingSettled=true;},()=>{stoppingSettled=true;});
    rejectPausedWrite(new Error('db down'));
    resolveS2Run();
    await yieldUntil(() => stoppingSettled);
    await pausingRejected;
    await yieldUntil(() => releaseCalls >= 2);
    expect(releaseCalls).toBe(2);
    const fences = (h.scheduler as unknown as {
      residentTeardownFences: Map<string, number>;
    }).residentTeardownFences;
    expect(fences.size).toBe(0);
    updateSpy.mockRestore();
  });
});



describe('Scheduler pause/delete during the pre-registration window', () => {
  class PreRegistrationWindowStorage extends InMemoryStorage {
    readonly claimReadEntered = Promise.withResolvers<void>();
    readonly releaseClaimRead = Promise.withResolvers<void>();
    readonly insertEntered = Promise.withResolvers<void>();
    readonly releaseInsert = Promise.withResolvers<void>();
    gateInserts = false;
    claimReadResult: Schedule | null = null;
    insertAttempts: ScheduleRun[] = [];

    override async claimDueFire(id: string, expectedNextFireAt: number, expectedUpdatedAt?: number): Promise<Schedule | null> {
      const ex = this.schedules.get(id);
      if (!ex || ex.status !== 'active' || ex.nextFireAt !== expectedNextFireAt
        || (expectedUpdatedAt !== undefined && ex.updatedAt !== expectedUpdatedAt)) return null;
      ex.nextFireAt = undefined;
      this.claimReadResult = { ...ex };
      this.claimReadEntered.resolve();
      await this.releaseClaimRead.promise;
      return this.claimReadResult;
    }

    override async insertRun(run: ScheduleRun): Promise<ScheduleRun> {
      this.insertAttempts.push({ ...run });
      if (this.gateInserts) {
        this.insertEntered.resolve();
        await this.releaseInsert.promise;
      }
      if (!this.schedules.has(run.scheduleId)) {
        throw new Error('FOREIGN KEY constraint failed');
      }
      return super.insertRun(run);
    }

    override async delete(id: string): Promise<void> {
      this.schedules.delete(id);
      for (const [runId, run] of this.runs) {
        if (run.scheduleId === id) this.runs.delete(runId);
      }
    }
  }

  it.each(['pause', 'delete'] as const)(
    '%s during the claim-read window drops the prewarm fire without extra runs or foreign key errors',
    async (action) => {
      const storage = new PreRegistrationWindowStorage();
      const clock = new FakeClock();
      const errors: unknown[] = [];
      const h = makeHarness({
        storage,
        clock,
        generateId: () => 'prewarm-run',
        logger: { error: (...args: unknown[]) => { errors.push(args); } },
      });
      const sch = await h.scheduler.create(baseInput);
      clock.setTo(sch.nextFireAt!);
      const tick = h.scheduler.tick();
      await storage.claimReadEntered.promise;
      expect(h.scheduler.getRuntimeSnapshot().inFlightRuns).toEqual([
        expect.objectContaining({ runId: 'prewarm-run', source: 'automatic', phase: 'claiming' }),
      ]);

      let operationSettled = false;
      const operation = (action === 'pause' ? h.scheduler.pause(sch.id) : h.scheduler.delete(sch.id))
        .then((value) => {
          operationSettled = true;
          return value;
        });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const settledBeforeRead = operationSettled;
      storage.releaseClaimRead.resolve();
      await operation;
      await tick;

      expect(settledBeforeRead).toBe(false);
      expect(storage.insertAttempts).toEqual([]);
      expect([...storage.runs.values()]).toEqual([]);
      expect(errors).toEqual([]);
      expect(h.scheduler.getInflightCount(sch.id)).toBe(0);
      expect(h.scheduler.getRuntimeSnapshot().inFlightRuns).toEqual([]);
      if (action === 'pause') {
        expect(await storage.get(sch.id)).toMatchObject({ status: 'paused' });
      } else {
        expect(await storage.get(sch.id)).toBeNull();
      }
      await h.scheduler.stop();
    },
  );

  it('delete during the insertRun wait cancels the prewarm attempt before removing the schedule', async () => {
    const storage = new PreRegistrationWindowStorage();
    storage.gateInserts = true;
    storage.releaseClaimRead.resolve();
    const clock = new FakeClock();
    const errors: unknown[] = [];
    const h = makeHarness({
      storage,
      clock,
      generateId: () => 'persisting-run',
      logger: { error: (...args: unknown[]) => { errors.push(args); } },
    });
    const sch = await h.scheduler.create(baseInput);
    clock.setTo(sch.nextFireAt!);
    const tick = h.scheduler.tick();
    await storage.insertEntered.promise;
    expect(h.scheduler.getRuntimeSnapshot().inFlightRuns).toEqual([
      expect.objectContaining({ runId: 'persisting-run', source: 'automatic', phase: 'persisting' }),
    ]);

    let deleteSettled = false;
    const deletion = h.scheduler.delete(sch.id).then(() => { deleteSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const settledBeforeInsert = deleteSettled;
    storage.releaseInsert.resolve();
    await deletion;
    await tick;

    expect(settledBeforeInsert).toBe(false);
    expect(errors).toEqual([]);
    expect([...storage.runs.values()]).toEqual([]);
    expect(await storage.get(sch.id)).toBeNull();
    expect(h.scheduler.getInflightCount(sch.id)).toBe(0);
    expect(h.scheduler.getRuntimeSnapshot().inFlightRuns).toEqual([]);
    await h.scheduler.stop();
  });

  it('pause with exemptRunId keeps a prewarm attempt running to completion', async () => {
    const storage = new PreRegistrationWindowStorage();
    const clock = new FakeClock();
    const h = makeHarness({
      storage,
      clock,
      generateId: () => 'exempt-run',
    });
    const sch = await h.scheduler.create(baseInput);
    clock.setTo(sch.nextFireAt!);
    const tick = h.scheduler.tick();
    await storage.claimReadEntered.promise;
    const paused = await h.scheduler.pause(sch.id, { exemptRunId: 'exempt-run' });
    expect(paused.status).toBe('paused');
    expect(storage.insertAttempts).toEqual([]);
    expect(h.scheduler.getRuntimeSnapshot().inFlightRuns).toEqual([
      expect.objectContaining({ runId: 'exempt-run', phase: 'claiming' }),
    ]);

    storage.releaseClaimRead.resolve();
    await tick;
    expect(storage.insertAttempts.map((run) => run.id)).toEqual(['exempt-run']);
    expect([...storage.runs.values()]).toEqual([
      expect.objectContaining({ id: 'exempt-run', status: 'success' }),
    ]);
    expect(await storage.get(sch.id)).toMatchObject({ status: 'paused' });
    await h.scheduler.stop();
  });
});

describe('webhook dispatch when run records cannot be written', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  const busy = () => Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  const modes = {
    agent: {},
    script: {
      executionMode: 'script' as const, workspaceKind: 'project' as const, workingDir: '/repo',
      scriptConfig: { command: 'echo ok', capabilities: [] },
    },
  };

  async function connect(h: ReturnType<typeof makeHarness>, mode: keyof typeof modes = 'agent', maxRuns = 5) {
    const schedule = await h.scheduler.create({ ...baseInput, ...modes[mode], webhookTrigger: { maxRuns } });
    let saved: ScheduleWebhookQueueState = { endpoints: {} };
    const onMaxRunsReached = vi.fn();
    const queue = new ScheduleWebhookQueue({
      load: async () => structuredClone(saved),
      save: async (state) => { saved = state; },
      getSchedule: (id) => h.scheduler.get(id),
      isBusy: (id) => h.scheduler.getInflightCount(id) > 0,
      onMaxRunsReached,
      runStarted: async (id, runId) => {
        const run = await h.scheduler.findRun(id, runId);
        if (!run) return false;
        return !!run.sessionId || (run.status !== 'running' && run.status !== 'interrupted')
          || (await h.scheduler.get(id))?.executionMode === 'script';
      },
      fire: (id, webhook, onRunCreated) => h.scheduler.dispatchEvent(id, { kind: 'webhook', webhook, onRunCreated }),
      now: () => Date.now(),
    });
    await queue.start();
    const deliver = async () => {
      await queue.accept(schedule.id, { deliveryId: 'a', event: 'push', receivedAt: Date.now() });
      await vi.advanceTimersByTimeAsync(SCHEDULE_WEBHOOK_LIMITS.debounceMs);
    };
    return { queue, schedule, deliver, onMaxRunsReached, endpoint: () => saved.endpoints[schedule.id]! };
  }

  function breakFireRecord(h: ReturnType<typeof makeHarness>) {
    const state = { broken: true };
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (state.broken && !expected && 'lastFiredAt' in patch) throw busy();
      return update(id, patch, expected);
    };
    return state;
  }

  it('runs a finished automation only once while both of its record writes keep failing', async () => {
    const h = makeHarness({
      runnerImpl: async (_schedule, ctx) => {
        await ctx.onSessionBound?.('session-1');
        return { sessionId: 'session-1' };
      },
    });
    const updateRun = h.storage.updateRun.bind(h.storage);
    h.storage.updateRun = async (runId, patch) => {
      if ('sessionId' in patch || 'status' in patch) throw busy();
      return updateRun(runId, patch);
    };
    const webhook = await connect(h);
    await webhook.deliver();
    await vi.advanceTimersByTimeAsync(SCHEDULE_WEBHOOK_LIMITS.minGapMs * 6);

    expect(h.runner.fire).toHaveBeenCalledTimes(1);
    expect([...h.storage.runs.values()].map((run) => [run.status, run.sessionId])).toEqual([['running', undefined]]);
    expect(webhook.endpoint()).toMatchObject({ pending: [], dispatched: 1 });
    webhook.queue.stop();
  });

  it.each(['agent', 'script'] as const)('in %s mode keeps a request whose executor never started and runs it once', async (mode) => {
    const h = makeHarness();
    const fault = breakFireRecord(h);
    const webhook = await connect(h, mode);
    await webhook.deliver();

    expect(h.runner.fire).not.toHaveBeenCalled();
    expect(h.storage.runs.size).toBe(0);
    expect(webhook.endpoint().dispatched ?? 0).toBe(0);
    expect(webhook.endpoint().pending.map((item) => item.deliveryId)).toEqual(['a']);
    fault.broken = false;
    await vi.advanceTimersByTimeAsync(SCHEDULE_WEBHOOK_LIMITS.retryMs);
    await vi.advanceTimersByTimeAsync(SCHEDULE_WEBHOOK_LIMITS.minGapMs * 3);
    expect(h.runner.fire).toHaveBeenCalledTimes(1);
    expect(webhook.endpoint()).toMatchObject({ pending: [], dispatched: 1 });
    webhook.queue.stop();
  });

  it('runs once after a long outage and settles the run limit once', async () => {
    const h = makeHarness();
    const fault = breakFireRecord(h);
    const webhook = await connect(h, 'agent', 1);
    await webhook.deliver();
    await vi.advanceTimersByTimeAsync(SCHEDULE_WEBHOOK_LIMITS.minGapMs * 2);

    expect(h.runner.fire).not.toHaveBeenCalled();
    expect(webhook.onMaxRunsReached).not.toHaveBeenCalled();
    fault.broken = false;
    await vi.advanceTimersByTimeAsync(SCHEDULE_WEBHOOK_LIMITS.minGapMs * 3);
    expect(h.runner.fire).toHaveBeenCalledTimes(1);
    expect(h.storage.runs.size).toBe(1);
    expect(webhook.onMaxRunsReached.mock.calls).toEqual([[webhook.schedule.id, { maxRuns: 1, dispatched: 1 }]]);
    webhook.queue.stop();
  });

  it('keeps a request the executor deferred when the reschedule cannot be written', async () => {
    let failNextUpdate = false;
    let deferred = false;
    const h = makeHarness({
      runnerImpl: async () => {
        if (deferred) return { sessionId: 'session-1' };
        deferred = true;
        failNextUpdate = true;
        return { sessionId: '', deferred: true };
      },
    });
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (failNextUpdate) {
        failNextUpdate = false;
        throw busy();
      }
      return update(id, patch, expected);
    };
    const webhook = await connect(h);
    await webhook.deliver();

    expect(webhook.endpoint().pending.map((item) => item.deliveryId)).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(SCHEDULE_WEBHOOK_LIMITS.minGapMs * 3);
    expect(h.runner.fire).toHaveBeenCalledTimes(2);
    expect(webhook.endpoint()).toMatchObject({ pending: [], dispatched: 1 });
    webhook.queue.stop();
  });

  it('keeps dispatching past a running record that could not be removed until the sweep closes it', async () => {
    const h = makeHarness({ maxConcurrentRuns: 1 });
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    await h.scheduler.start();
    try {
      const dispatch = () => h.scheduler.dispatchEvent(schedule.id, {
        kind: 'webhook', webhook: { events: [], omitted: 0 }, onRunCreated: async () => undefined,
      });
      vi.spyOn(h.storage, 'update').mockRejectedValueOnce(busy());
      vi.spyOn(h.storage, 'deleteRun').mockRejectedValueOnce(busy());
      expect((await dispatch()).deferred).toBe(true);
      const [leftover] = [...h.storage.runs.values()];
      expect(leftover!.status).toBe('running');
      expect(h.scheduler.getInflightCount(schedule.id)).toBe(0);

      expect((await dispatch()).deferred).toBeUndefined();
      expect(h.runner.fire).toHaveBeenCalledTimes(1);
      for (let tick = 0; tick < 8; tick += 1) {
        h.clock.advance(RUN_HEARTBEAT_STALE_MS / 4);
        await h.scheduler.tick();
      }
      expect(h.storage.runs.get(leftover!.id)!.status).toBe('interrupted');
    } finally {
      await h.scheduler.stop();
    }
  });

  function deferOnceThenFailReschedule() {
    let calls = 0;
    let failNextUpdate = false;
    const h = makeHarness({
      runnerImpl: async () => {
        if (++calls > 1) return { sessionId: 'session-1' };
        failNextUpdate = true;
        return { sessionId: '', deferred: true };
      },
    });
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (failNextUpdate) {
        failNextUpdate = false;
        throw busy();
      }
      return update(id, patch, expected);
    };
    return h;
  }

  it('still reports the deferral and keeps the timer when the reschedule cannot be written', async () => {
    const h = deferOnceThenFailReschedule();
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const events: string[] = [];
    h.scheduler.on('deferred', (event) => events.push(event.type));
    h.clock.advance(5_000);
    await h.scheduler.start();
    try {
      const result = await h.scheduler.dispatchEvent(schedule.id, {
        kind: 'webhook', webhook: { events: [], omitted: 0 }, onRunCreated: async () => undefined,
      });
      expect(result.deferred).toBe(true);
      expect(events).toContain('deferred');
      expect(h.storage.runs.size).toBe(0);
      h.clock.advance(25_000);
      await h.scheduler.tick();
      expect(h.runner.fire).toHaveBeenCalledTimes(2);
    } finally {
      await h.scheduler.stop();
    }
  });

  it('leaves a deferred manual run failing as before when the reschedule cannot be written', async () => {
    const h = deferOnceThenFailReschedule();
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });

    await expect(h.scheduler.runNow(schedule.id)).rejects.toThrow('database is locked');
  });

  async function dispatchFailure(failure: unknown, stage: 'write' | 'reschedule' | 'delete-run') {
    const warn = vi.fn();
    let reschedule = false;
    const h = makeHarness({
      logger: { warn },
      runnerImpl: async () => {
        reschedule = true;
        return { sessionId: '', deferred: true };
      },
    });
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (stage === 'reschedule' && reschedule) {
        reschedule = false;
        throw failure;
      }
      if (stage !== 'reschedule' && !expected && patch && 'lastFiredAt' in patch) {
        throw stage === 'write' ? failure : busy();
      }
      return update(id, patch, expected);
    };
    if (stage === 'delete-run') vi.spyOn(h.storage, 'deleteRun').mockRejectedValueOnce(failure);
    const result = await h.scheduler.dispatchEvent(schedule.id, {
      kind: 'webhook', webhook: { events: [], omitted: 0 }, onRunCreated: async () => undefined,
    });
    expect(result.deferred).toBe(true);
    const message = stage === 'write'
      ? 'webhook run not started, deferred'
      : stage === 'reschedule'
        ? 'webhook run deferred, reschedule not saved'
        : 'webhook run not started, deferred cleanup failed';
    const calls = warn.mock.calls.filter(([text]) => text === message);
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toMatchObject({ scheduleId: schedule.id, runId: result.runId, stage });
    return (calls[0]![1] as { error: string }).error;
  }

  it('logs a controlled error chain when a deferred webhook reschedule cannot be written', async () => {
    const cause = Object.assign(new Error('Authorization: Bearer CHAIN_SECRET_28798'), { code: 'ENOSPC', errno: 28 });
    const failure = Object.assign(new Error('prompt marker'), { code: 'SQLITE_BUSY', errno: 5, cause });
    const summary = await dispatchFailure(failure, 'reschedule');
    expect(summary).toContain('Error(code=SQLITE_BUSY, errno=5)');
    expect(summary).toContain(' <- Error(code=ENOSPC, errno=28)');
    expect(summary).not.toContain('CHAIN_SECRET_28798');
    expect(summary).not.toContain('prompt marker');
    expect(summary.length).toBeLessThanOrEqual(1024);
  });

  it('logs controlled chains for a fire record failure and its cleanup failure', async () => {
    const updateFailure = Object.assign(new Error('database is locked'), {
      code: 'SQLITE_BUSY',
      errno: 5,
      cause: Object.assign(new Error('disk full'), { code: 'ENOSPC', errno: 28 }),
    });
    const writeSummary = await dispatchFailure(updateFailure, 'write');
    expect(writeSummary).toContain('Error(code=SQLITE_BUSY, errno=5)');
    expect(writeSummary).toContain(' <- Error(code=ENOSPC, errno=28)');
    const cleanupFailure = Object.assign(new Error('cannot delete'), { code: 'SQLITE_IOERR_DELETE', errno: 10 });
    const cleanupSummary = await dispatchFailure(cleanupFailure, 'delete-run');
    expect(cleanupSummary).toContain('Error(code=SQLITE_IOERR_DELETE, errno=10)');
  });

  it('logs both independent failures once and still returns deferred when cleanup also fails', async () => {
    const warn = vi.fn();
    const h = makeHarness({ logger: { warn } });
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const updateFailure = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY', errno: 5 });
    const cleanupFailure = Object.assign(new Error('cannot delete'), { code: 'SQLITE_IOERR_DELETE', errno: 10 });
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (!expected && patch && 'lastFiredAt' in patch) throw updateFailure;
      return update(id, patch, expected);
    };
    vi.spyOn(h.storage, 'deleteRun').mockRejectedValueOnce(cleanupFailure);
    const result = await h.scheduler.dispatchEvent(schedule.id, {
      kind: 'webhook', webhook: { events: [], omitted: 0 }, onRunCreated: async () => undefined,
    });

    expect(result.deferred).toBe(true);
    expect(h.storage.runs.size).toBe(1);
    const writeCalls = warn.mock.calls.filter(([message]) => message === 'webhook run not started, deferred');
    const cleanupCalls = warn.mock.calls.filter(([message]) => message === 'webhook run not started, deferred cleanup failed');
    expect(writeCalls).toHaveLength(1);
    expect(cleanupCalls).toHaveLength(1);
    expect(writeCalls[0]![1]).toMatchObject({ scheduleId: schedule.id, runId: result.runId, stage: 'write' });
    expect(cleanupCalls[0]![1]).toMatchObject({ scheduleId: schedule.id, runId: result.runId, stage: 'delete-run' });
    expect((writeCalls[0]![1] as { error: string }).error).toContain('SQLITE_BUSY');
    expect((cleanupCalls[0]![1] as { error: string }).error).toContain('SQLITE_IOERR_DELETE');
  });

  it('keeps the deferred result when reading error fields throws', async () => {
    const warn = vi.fn();
    const failure = new Error('marker');
    Object.defineProperty(failure, 'code', { get() { throw new Error('code getter marker'); } });
    Object.defineProperty(failure, 'cause', { get() { throw new Error('cause getter marker'); } });
    let reschedule = false;
    const h = makeHarness({
      logger: { warn },
      runnerImpl: async () => {
        reschedule = true;
        return { sessionId: '', deferred: true };
      },
    });
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (reschedule) {
        reschedule = false;
        throw failure;
      }
      return update(id, patch, expected);
    };
    const result = await h.scheduler.dispatchEvent(schedule.id, {
      kind: 'webhook', webhook: { events: [], omitted: 0 }, onRunCreated: async () => undefined,
    });

    expect(result.deferred).toBe(true);
    const calls = warn.mock.calls.filter(([message]) => message === 'webhook run deferred, reschedule not saved');
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toMatchObject({ scheduleId: schedule.id, runId: result.runId, stage: 'reschedule' });
    const summary = (calls[0]![1] as { error: string }).error;
    expect(summary).toContain('UNKNOWN');
    expect(summary).not.toContain('marker');
  });

  it('never logs raw error text while preserving whitelisted codes', async () => {
    const cases: Array<{ error: unknown; markers: string[]; visible?: string[] }> = [
      { error: new Error('提示词：整理测试清单甲'), markers: ['整理测试清单甲'] },
      { error: new Error('日程标题：周三样例会议'), markers: ['周三样例会议'] },
      { error: new Error('{"token":"FIELD_EXAMPLE_28798"}'), markers: ['FIELD_EXAMPLE_28798'] },
      {
        error: Object.assign(new Error('database is locked', { cause: new Error('Authorization: Bearer TEST_MARKER_28798') }), { code: 'SQLITE_BUSY', errno: 5 }),
        markers: ['TEST_MARKER_28798'],
        visible: ['SQLITE_BUSY', 'errno=5'],
      },
      { error: new Error('sample text ' + 'SYNTHETICEXAMPLE'.repeat(18)), markers: ['SYNTHETICEXAMPLE'.repeat(3)] },
      { error: Object.assign(new Error('busy'), { name: 'NameExample28798' }), markers: ['NameExample28798'] },
      { error: Object.assign(new Error('busy'), { code: 'LABEL_EXAMPLE_28798' }), markers: ['LABEL_EXAMPLE_28798'] },
      { error: Object.assign(new Error('busy'), { errno: 'ExampleErrno28798' }), markers: ['ExampleErrno28798'] },
      { error: new Error('open C:\\示例目录\\测试 报告甲.pdf'), markers: ['报告甲.pdf'] },
      { error: new Error("open '/示例目录/测试 报告丁.pdf'"), markers: ['报告丁.pdf'] },
      { error: new Error('open C:\\Sample Folder\\工作 资料 己.txt'), markers: ['工作 资料 己.txt'] },
      { error: new Error('open /Users/Sample User/示例 目录/报告 戊.pdf'), markers: ['报告 戊.pdf'] },
      { error: '文本样例丙', markers: ['文本样例丙'] },
    ];
    for (const sample of cases) {
      const summary = await dispatchFailure(sample.error, 'write');
      for (const marker of sample.markers) expect(summary).not.toContain(marker);
      for (const visible of sample.visible ?? []) expect(summary).toContain(visible);
      expect(summary.length).toBeLessThanOrEqual(1024);
    }
  });

  it('keeps cause chains, records, aggregates, and cycles bounded', async () => {
    const chain = Object.assign(new Error('outer'), {
      code: 'SQLITE_BUSY',
      errno: 5,
      cause: Object.assign(new Error('middle'), {
        code: 'EIO',
        errno: 5,
        cause: Object.assign(new Error('inner'), { code: 'ENOSPC', errno: 28 }),
      }),
    });
    const chainSummary = await dispatchFailure(chain, 'write');
    expect(chainSummary).toContain('code=SQLITE_BUSY');
    expect(chainSummary).toContain('code=EIO');
    expect(chainSummary).toContain('code=ENOSPC');

    const recordSummary = await dispatchFailure({ code: 'SQLITE_BUSY', errno: 5 }, 'write');
    expect(recordSummary).toContain('code=SQLITE_BUSY');
    expect(recordSummary).toContain('errno=5');

    const aggregateSummary = await dispatchFailure(
      new AggregateError([new Error('{"token":"NESTED_SECRET_28798"}'), Object.assign(new Error('io'), { code: 'EIO' })], 'write failed'),
      'delete-run',
    );
    expect(aggregateSummary).toContain('code=EIO');
    expect(aggregateSummary).not.toContain('NESTED_SECRET_28798');
    expect(aggregateSummary.length).toBeLessThanOrEqual(1024);

    const cyclic = Object.assign(new Error('busy'), { code: 'SQLITE_BUSY', cause: null as unknown });
    cyclic.cause = cyclic;
    const cyclicSummary = await dispatchFailure(cyclic, 'write');
    expect(cyclicSummary).toContain('code=SQLITE_BUSY');
    expect(cyclicSummary.length).toBeLessThanOrEqual(1024);

    let deep: unknown = Object.assign(new Error('level-5'), { code: 'EMFILE' });
    for (const code of ['EEXIST', 'EBUSY', 'ENOSPC', 'EIO', 'SQLITE_BUSY']) {
      deep = Object.assign(new Error('outer'), { code, cause: deep });
    }
    const deepSummary = await dispatchFailure(deep, 'write');
    expect(deepSummary).toContain('code=SQLITE_BUSY');
    expect(deepSummary).not.toContain('EMFILE');
    expect(deepSummary.length).toBeLessThanOrEqual(1024);

    const many = new AggregateError(
      Array.from({ length: 12 }, (_, index) => Object.assign(new Error('branch'), { code: index === 0 ? 'EIO' : 'ENOSPC' })),
      'many branches',
    );
    const manySummary = await dispatchFailure(many, 'delete-run');
    expect(manySummary).toContain('code=EIO');
    expect((manySummary.match(/code=ENOSPC/g) ?? []).length).toBeLessThanOrEqual(4);
    expect(manySummary.length).toBeLessThanOrEqual(1024);
  });

  it('logs database transport and worker error codes on deferred write failures', async () => {
    const rescheduleFailure = Object.assign(
      new Error('Authorization: Bearer TRANSPORT_MARKER_NOT_SENT'),
      { code: 'DB_TRANSPORT_NOT_SENT' },
    );
    const rescheduleSummary = await dispatchFailure(rescheduleFailure, 'reschedule');
    expect(rescheduleSummary).toContain('Error(code=DB_TRANSPORT_NOT_SENT, errno=UNKNOWN)');
    expect(rescheduleSummary).not.toContain('TRANSPORT_MARKER_NOT_SENT');

    const cleanupFailure = Object.assign(
      new Error('cleanup marker DB_TRANSPORT_OUTCOME_UNKNOWN'),
      { code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' },
    );
    const cleanupSummary = await dispatchFailure(cleanupFailure, 'delete-run');
    expect(cleanupSummary).toContain('Error(code=DB_TRANSPORT_OUTCOME_UNKNOWN, errno=UNKNOWN)');
    expect(cleanupSummary).not.toContain('cleanup marker');

    for (const code of ['DB_RPC_CANCELLED', 'WORKER_RPC_ERROR']) {
      const summary = await dispatchFailure(
        Object.assign(new Error('worker marker ' + code), { code }),
        'write',
      );
      expect(summary).toContain('Error(code=' + code + ', errno=UNKNOWN)');
      expect(summary).not.toContain('worker marker');
    }

    const unknownSummary = await dispatchFailure(
      Object.assign(new Error('unknown marker'), { code: 'CUSTOM_CODE_28798' }),
      'write',
    );
    expect(unknownSummary).toContain('Error(code=UNKNOWN, errno=UNKNOWN)');
    expect(unknownSummary).not.toContain('CUSTOM_CODE_28798');
  });

  it('leaves the failure of a manual run as it was', async () => {
    const h = makeHarness();
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const failure = busy();
    vi.spyOn(h.storage, 'update').mockRejectedValueOnce(failure);

    await expect(h.scheduler.runNow(schedule.id)).rejects.toBe(failure);
    expect(h.storage.runs.size).toBe(1);
  });

  const dispatchDeferredWebhook = (
    h: ReturnType<typeof makeHarness>,
    scheduleId: string,
  ) => h.scheduler.dispatchEvent(scheduleId, {
    kind: 'webhook', webhook: { events: [], omitted: 0 }, onRunCreated: async () => undefined,
  });

  const warningsFor = (warn: ReturnType<typeof vi.fn>, message: string) =>
    warn.mock.calls.filter(([text]) => text === message);

  it('throttles repeated deferred webhook write and cleanup warnings on a five minute heartbeat', async () => {
    const warn = vi.fn();
    const h = makeHarness({ logger: { warn } });
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const updateFailure = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY', errno: 5 });
    const cleanupFailure = Object.assign(new Error('cannot delete'), { code: 'SQLITE_IOERR_DELETE', errno: 10 });
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (!expected && patch && 'lastFiredAt' in patch) throw updateFailure;
      return update(id, patch, expected);
    };
    vi.spyOn(h.storage, 'deleteRun').mockRejectedValue(cleanupFailure);

    const results = [];
    for (let attempt = 0; attempt < 12; attempt += 1) {
      if (attempt > 0) h.clock.advance(30_000);
      const result = await dispatchDeferredWebhook(h, schedule.id);
      expect(result.deferred).toBe(true);
      results.push(result);
    }

    const writeCalls = warningsFor(warn, 'webhook run not started, deferred');
    const cleanupCalls = warningsFor(warn, 'webhook run not started, deferred cleanup failed');
    expect(writeCalls).toHaveLength(2);
    expect(cleanupCalls).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(4);
    expect(writeCalls[0]![1]).toMatchObject({
      scheduleId: schedule.id, runId: results[0]!.runId, stage: 'write',
    });
    expect(writeCalls[0]![1]).not.toHaveProperty('suppressedCount');
    expect(writeCalls[1]![1]).toMatchObject({
      scheduleId: schedule.id, runId: results[10]!.runId, stage: 'write', suppressedCount: 9,
    });
    expect(cleanupCalls[0]![1]).toMatchObject({
      scheduleId: schedule.id, runId: results[0]!.runId, stage: 'delete-run',
    });
    expect(cleanupCalls[0]![1]).not.toHaveProperty('suppressedCount');
    expect(cleanupCalls[1]![1]).toMatchObject({
      scheduleId: schedule.id, runId: results[10]!.runId, stage: 'delete-run', suppressedCount: 9,
    });
  });

  it('keeps warning windows per safe error summary and reports again on heartbeat or clock rollback', async () => {
    const warn = vi.fn();
    const h = makeHarness({ logger: { warn } });
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const failureA = Object.assign(new Error('database is locked'), {
      code: 'SQLITE_BUSY', errno: 5,
    });
    const failureB = Object.assign(new Error('cannot delete'), {
      code: 'SQLITE_IOERR_DELETE', errno: 10,
    });
    let failure: unknown = failureA;
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (!expected && patch && 'lastFiredAt' in patch) throw failure;
      return update(id, patch, expected);
    };

    await dispatchDeferredWebhook(h, schedule.id);
    h.clock.advance(30_001);
    await dispatchDeferredWebhook(h, schedule.id);
    let writeCalls = warningsFor(warn, 'webhook run not started, deferred');
    expect(writeCalls).toHaveLength(1);

    failure = failureB;
    h.clock.advance(30_000);
    await dispatchDeferredWebhook(h, schedule.id);
    writeCalls = warningsFor(warn, 'webhook run not started, deferred');
    expect(writeCalls).toHaveLength(2);
    expect(writeCalls[1]![1]).not.toHaveProperty('suppressedCount');

    failure = failureA;
    h.clock.advance(30_000);
    await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run not started, deferred')).toHaveLength(2);

    h.clock.advance(210_000);
    await dispatchDeferredWebhook(h, schedule.id);
    writeCalls = warningsFor(warn, 'webhook run not started, deferred');
    expect(writeCalls).toHaveLength(3);
    expect(writeCalls[2]![1]).toMatchObject({ suppressedCount: 2 });
    const lastLogAt = h.clock.now();

    h.clock.advance(30_000);
    await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run not started, deferred')).toHaveLength(3);
    h.clock.setTo(lastLogAt - 1);
    await dispatchDeferredWebhook(h, schedule.id);
    writeCalls = warningsFor(warn, 'webhook run not started, deferred');
    expect(writeCalls).toHaveLength(4);
    expect(writeCalls[3]![1]).toMatchObject({ suppressedCount: 1 });
  });

  it('does not clear the write throttle for a null fire-record update and clears it after a successful write', async () => {
    const warn = vi.fn();
    const h = makeHarness({ logger: { warn } });
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const failure = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY', errno: 5 });
    let mode: 'fail' | 'null' | 'ok' = 'fail';
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (!expected && patch && 'lastFiredAt' in patch) {
        if (mode === 'fail') throw failure;
        if (mode === 'null') return null;
      }
      return update(id, patch, expected);
    };

    await dispatchDeferredWebhook(h, schedule.id);
    h.clock.advance(30_000);
    await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run not started, deferred')).toHaveLength(1);

    h.clock.advance(30_000);
    mode = 'null';
    const nullResult = await dispatchDeferredWebhook(h, schedule.id);
    expect(nullResult.deferred).toBeUndefined();
    h.clock.advance(30_000);
    mode = 'fail';
    await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run not started, deferred')).toHaveLength(1);

    h.clock.advance(210_000);
    await dispatchDeferredWebhook(h, schedule.id);
    let writeCalls = warningsFor(warn, 'webhook run not started, deferred');
    expect(writeCalls).toHaveLength(2);
    expect(writeCalls[1]![1]).toMatchObject({ suppressedCount: 2 });

    h.clock.advance(30_000);
    mode = 'ok';
    const recovered = await dispatchDeferredWebhook(h, schedule.id);
    expect(recovered.deferred).toBeUndefined();
    h.clock.advance(30_000);
    mode = 'fail';
    await dispatchDeferredWebhook(h, schedule.id);
    writeCalls = warningsFor(warn, 'webhook run not started, deferred');
    expect(writeCalls).toHaveLength(3);
    expect(writeCalls[2]![1]).not.toHaveProperty('suppressedCount');
  });

  it('keeps the reschedule throttle across null snapshots and clears it after a committed update', async () => {
    const warn = vi.fn();
    let mode: 'throw' | 'null' | 'ok' = 'throw';
    let returnNullGet = false;
    let reschedule = false;
    const failure = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY', errno: 5 });
    const h = makeHarness({
      logger: { warn },
      runnerImpl: async () => {
        reschedule = true;
        return { sessionId: '', deferred: true };
      },
    });
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (reschedule) {
        reschedule = false;
        if (mode === 'throw') throw failure;
        if (mode === 'null') {
          returnNullGet = true;
          return null;
        }
      }
      return update(id, patch, expected);
    };
    const get = h.storage.get.bind(h.storage);
    h.storage.get = async (id) => {
      if (returnNullGet) {
        returnNullGet = false;
        return null;
      }
      return get(id);
    };

    await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run deferred, reschedule not saved')).toHaveLength(1);

    h.clock.advance(30_000);
    mode = 'null';
    expect((await dispatchDeferredWebhook(h, schedule.id)).deferred).toBe(true);
    expect(warningsFor(warn, 'webhook run deferred, reschedule not saved')).toHaveLength(1);

    h.clock.advance(30_000);
    mode = 'throw';
    await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run deferred, reschedule not saved')).toHaveLength(1);

    h.clock.advance(240_000);
    await dispatchDeferredWebhook(h, schedule.id);
    let rescheduleCalls = warningsFor(warn, 'webhook run deferred, reschedule not saved');
    expect(rescheduleCalls).toHaveLength(2);
    expect(rescheduleCalls[1]![1]).toMatchObject({ suppressedCount: 1 });

    h.clock.advance(30_000);
    mode = 'ok';
    await dispatchDeferredWebhook(h, schedule.id);
    h.clock.advance(30_000);
    mode = 'throw';
    await dispatchDeferredWebhook(h, schedule.id);
    rescheduleCalls = warningsFor(warn, 'webhook run deferred, reschedule not saved');
    expect(rescheduleCalls).toHaveLength(3);
    expect(rescheduleCalls[2]![1]).not.toHaveProperty('suppressedCount');
  });

  it('resets the cleanup throttle only after the run-record cleanup succeeds', async () => {
    const warn = vi.fn();
    const h = makeHarness({ logger: { warn } });
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const writeFailure = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY', errno: 5 });
    const cleanupFailure = Object.assign(new Error('cannot delete'), {
      code: 'SQLITE_IOERR_DELETE', errno: 10,
    });
    let failCleanup = true;
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (!expected && patch && 'lastFiredAt' in patch) throw writeFailure;
      return update(id, patch, expected);
    };
    const deleteRun = h.storage.deleteRun.bind(h.storage);
    h.storage.deleteRun = async (id, options) => {
      if (failCleanup) throw cleanupFailure;
      return deleteRun(id, options);
    };

    await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run not started, deferred')).toHaveLength(1);
    expect(warningsFor(warn, 'webhook run not started, deferred cleanup failed')).toHaveLength(1);

    h.clock.advance(30_000);
    failCleanup = false;
    await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run not started, deferred')).toHaveLength(1);
    expect(warningsFor(warn, 'webhook run not started, deferred cleanup failed')).toHaveLength(1);

    h.clock.advance(30_000);
    failCleanup = true;
    await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run not started, deferred')).toHaveLength(1);
    const cleanupCalls = warningsFor(warn, 'webhook run not started, deferred cleanup failed');
    expect(cleanupCalls).toHaveLength(2);
    expect(cleanupCalls[1]![1]).not.toHaveProperty('suppressedCount');
  });

  it('drops old throttle state when a schedule is recreated or deleted', async () => {
    const warn = vi.fn();
    const h = makeHarness({ logger: { warn } });
    const failure = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY', errno: 5 });
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (!expected && patch && 'lastFiredAt' in patch) throw failure;
      return update(id, patch, expected);
    };

    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run not started, deferred')).toHaveLength(1);

    h.clock.advance(30_000);
    await h.storage.delete(schedule.id);
    await h.scheduler.restoreMovedSchedule(
      { ...baseInput, targetSessionId: 'moved-session', webhookTrigger: {} },
      { id: schedule.id, paused: false },
    );
    await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run not started, deferred')).toHaveLength(2);

    h.clock.advance(30_000);
    await h.scheduler.delete(schedule.id);
    await h.storage.insert({ ...schedule, targetSessionId: 'moved-session' });
    await dispatchDeferredWebhook(h, schedule.id);
    const writeCalls = warningsFor(warn, 'webhook run not started, deferred');
    expect(writeCalls).toHaveLength(3);
    expect(writeCalls[2]![1]).not.toHaveProperty('suppressedCount');
  });

  it('bounds throttle state to 64 keys and always logs a new key immediately', async () => {
    const warn = vi.fn();
    const h = makeHarness({ logger: { warn } });
    const failure = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY', errno: 5 });
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (!expected && patch && 'lastFiredAt' in patch) throw failure;
      return update(id, patch, expected);
    };
    const schedules = [];
    for (let index = 0; index < 65; index += 1) {
      schedules.push(await h.scheduler.create({
        ...baseInput, name: `test-${index}`, webhookTrigger: {},
      }));
    }
    for (const schedule of schedules) await dispatchDeferredWebhook(h, schedule.id);
    expect(warningsFor(warn, 'webhook run not started, deferred')).toHaveLength(65);

    await dispatchDeferredWebhook(h, schedules[0]!.id);
    let writeCalls = warningsFor(warn, 'webhook run not started, deferred');
    expect(writeCalls).toHaveLength(66);
    expect(writeCalls[65]![1]).not.toHaveProperty('suppressedCount');

    await dispatchDeferredWebhook(h, schedules[64]!.id);
    writeCalls = warningsFor(warn, 'webhook run not started, deferred');
    expect(writeCalls).toHaveLength(66);
  });

  it('keeps deferred dispatch results and cleanup working when logging or throttle state throws', async () => {
    let throwLogging = true;
    const warn = vi.fn(() => {
      if (throwLogging) throw new Error('logger broken');
    });
    const h = makeHarness({ logger: { warn } });
    const schedule = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
    const failure = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY', errno: 5 });
    let failWrite = true;
    const update = h.storage.update.bind(h.storage);
    h.storage.update = async (id, patch, expected) => {
      if (failWrite && !expected && patch && 'lastFiredAt' in patch) throw failure;
      return update(id, patch, expected);
    };

    const logged = await dispatchDeferredWebhook(h, schedule.id);
    expect(logged.deferred).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(h.storage.runs.size).toBe(0);

    const internal = h.scheduler as unknown as {
      webhookDeferredFailureLogs: Map<string, unknown>;
    };
    const originalGet = internal.webhookDeferredFailureLogs.get;
    internal.webhookDeferredFailureLogs.get = () => {
      throw new Error('throttle map broken');
    };
    const mapBroken = await dispatchDeferredWebhook(h, schedule.id);
    expect(mapBroken.deferred).toBe(true);
    internal.webhookDeferredFailureLogs.get = originalGet;

    throwLogging = false;
    await dispatchDeferredWebhook(h, schedule.id);
    failWrite = false;
    const originalDelete = internal.webhookDeferredFailureLogs.delete;
    internal.webhookDeferredFailureLogs.delete = () => {
      throw new Error('throttle cleanup broken');
    };
    const recovered = await dispatchDeferredWebhook(h, schedule.id);
    expect(recovered.deferred).toBeUndefined();
    internal.webhookDeferredFailureLogs.delete = originalDelete;
  });
});

class RevisionedStorage extends InMemoryStorage {
  override async update(id: string, patch: Partial<Schedule>, expected?: Schedule): Promise<Schedule | null> {
    const current = await this.get(id);
    if (!current) return null;
    const changesScheduling = ['status', 'recurring', 'manual', 'cronExpr', 'timezone', 'intervalMs', 'expireAt',
      'lastFiredAt', 'nextFireAt', 'preRunHook', 'preRunPlugin', 'workingDir', 'targetSessionId', 'prTrigger',
      'webhookTrigger', 'executionMode', 'scriptConfig'].some((key) => Object.hasOwn(patch, key));
    const nextPatch = changesScheduling && patch.scheduleRevision === undefined
      ? { ...patch, scheduleRevision: (current.scheduleRevision ?? 0) + 1 }
      : patch;
    return super.update(id, nextPatch, expected);
  }
  override async claimDueFire(id: string, expectedNextFireAt: number, expectedUpdatedAt?: number): Promise<Schedule | null> {
    const ex = this.schedules.get(id);
    if (!ex || ex.status !== 'active' || ex.nextFireAt !== expectedNextFireAt
      || (expectedUpdatedAt !== undefined && ex.updatedAt !== expectedUpdatedAt)) return null;
    ex.nextFireAt = undefined;
    ex.scheduleRevision = (ex.scheduleRevision ?? 0) + 1;
    return { ...ex };
  }
}

describe('deferred retry keeps edited fire times', () => {
  function makeDeferredRun(options?: { storage?: InMemoryStorage; retryMs?: number }) {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const h = makeHarness({
      storage: options?.storage,
      runnerImpl: async (s) => {
        calls += 1;
        if (calls === 1) {
          started.resolve();
          await gate.promise;
          return {
            sessionId: '', deferred: true, deferRetryMs: options?.retryMs ?? 90_000, deferReason: 'concurrency-gate',
          };
        }
        return { sessionId: `done-${s.id}` };
      },
    });
    return { h, started: started.promise, release: () => gate.resolve() };
  }

  it('keeps a one-shot time edited during a deferred run and fires it once', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    const deferredEvents: Array<Extract<SchedulerEvent, { type: 'deferred' }>> = [];
    h.scheduler.on('deferred', (event) => deferredEvents.push(event));
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({
        ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC',
      });
      const editedNextAt = Date.UTC(2026, 0, 1, 1, 45);
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      await h.scheduler.update(sch.id, { cronExpr: '45 1 * * *' });
      release();
      await firing;
      expect(await h.scheduler.get(sch.id)).toMatchObject({
        status: 'active', cronExpr: '45 1 * * *', nextFireAt: editedNextAt,
      });
      expect(deferredEvents).toHaveLength(1);
      h.clock.setTo(Date.UTC(2026, 0, 1, 1, 16, 30));
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(1);
      h.clock.setTo(editedNextAt);
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(2);
      expect((await h.storage.listRuns(sch.id)).map((run) => ({ status: run.status, firedAt: run.firedAt }))).toEqual([
        { status: 'success', firedAt: editedNextAt },
      ]);
      expect(await h.scheduler.get(sch.id)).toMatchObject({ status: 'expired', nextFireAt: undefined });
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });


  it('keeps a pause made during a deferred one-shot', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({
        ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC',
      });
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      await h.storage.update(sch.id, { status: 'paused' });
      release();
      await firing;
      expect(await h.storage.get(sch.id)).toMatchObject({
        status: 'paused',
      });
      h.clock.setTo(Date.UTC(2026, 0, 1, 1, 16, 30));
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(1);
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });


  it('keeps a switch to manual made during a deferred one-shot', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({
        ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC',
      });
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      await h.scheduler.update(sch.id, { manual: true });
      release();
      await firing;
      expect(await h.storage.get(sch.id)).toMatchObject({
        status: 'active', manual: true,
      });
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });


  it('deletes during a deferred one-shot without throwing', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({
        ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC',
      });
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      const runId = h.fireCalls[0]!.ctx.runId;
      await h.scheduler.delete(sch.id, { exemptRunId: runId });
      release();
      await firing;
      expect(await h.storage.get(sch.id)).toBeNull();
      expect(await h.storage.listRuns(sch.id)).toEqual([]);
      h.clock.setTo(Date.UTC(2026, 0, 1, 1, 16, 30));
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(1);
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });


  it('keeps the retry after a same-time title edit and updatedAt change', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({
        ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC',
      });
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      h.clock.advance(1_000);
      await h.scheduler.update(sch.id, { name: 'renamed' });
      release();
      await firing;
      const retryAt = h.clock.now() + 90_000;
      expect(await h.scheduler.get(sch.id)).toMatchObject({
        name: 'renamed', status: 'active', nextFireAt: retryAt,
      });
      h.clock.setTo(retryAt);
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(2);
      expect((await h.storage.listRuns(sch.id)).map((run) => ({ status: run.status, firedAt: run.firedAt }))).toEqual([
        { status: 'success', firedAt: retryAt },
      ]);
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });


  it('keeps the retry after a deadline extension that bumps scheduleRevision', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({
        ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC',
      });
      const extended = Date.UTC(2026, 0, 1, 1, 25);
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      await h.scheduler.update(sch.id, { expireAt: extended });
      release();
      await firing;
      const retryAt = h.clock.now() + 90_000;
      expect(retryAt).toBeLessThan(extended);
      expect(await h.scheduler.get(sch.id)).toMatchObject({
        status: 'active', expireAt: extended, nextFireAt: retryAt,
      });
      h.clock.setTo(retryAt);
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(2);
      expect((await h.storage.listRuns(sch.id)).map((run) => ({ status: run.status, firedAt: run.firedAt }))).toEqual([
        { status: 'success', firedAt: retryAt },
      ]);
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });


  it('honors a shortened deadline edit that bumps scheduleRevision instead of keeping a stale retry', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({
        ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC',
      });
      const shortened = Date.UTC(2026, 0, 1, 1, 15, 30);
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      await h.scheduler.update(sch.id, { expireAt: shortened });
      release();
      await firing;
      expect(await h.scheduler.get(sch.id)).toMatchObject({
        status: 'active', expireAt: shortened, nextFireAt: undefined,
      });
      h.clock.setTo(shortened);
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(1);
      expect(await h.scheduler.get(sch.id)).toMatchObject({ status: 'expired', nextFireAt: undefined });
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });


  it('keeps the retry after a same-value cron edit that bumps scheduleRevision', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({
        ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC',
      });
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      await h.scheduler.update(sch.id, { cronExpr: sch.cronExpr });
      release();
      await firing;
      const retryAt = h.clock.now() + 90_000;
      expect(await h.scheduler.get(sch.id)).toMatchObject({
        status: 'active', nextFireAt: retryAt,
      });
      h.clock.setTo(retryAt);
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(2);
      expect((await h.storage.listRuns(sch.id)).map((run) => ({ status: run.status, firedAt: run.firedAt }))).toEqual([
        { status: 'success', firedAt: retryAt },
      ]);
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });


  it('still logs a webhook keepTiming reschedule failure when the user edited the time', async () => {
    const warn = vi.fn();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const h = makeHarness({
      logger: { warn },
      runnerImpl: async () => {
        started.resolve();
        await gate.promise;
        return { sessionId: '', deferred: true };
      },
    });
    try {
      const sch = await h.scheduler.create({ ...baseInput, webhookTrigger: {} });
      const editedNextAt = Date.UTC(2026, 0, 1, 1, 45);
      let failReschedule = false;
      const update = h.storage.update.bind(h.storage);
      h.storage.update = async (id, patch, expected) => {
        if (failReschedule && expected && Object.hasOwn(patch, 'lastFiredAt')) {
          throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY', errno: 5 });
        }
        return update(id, patch, expected);
      };
      const dispatch = h.scheduler.dispatchEvent(sch.id, {
        kind: 'webhook', webhook: { events: [], omitted: 0 }, onRunCreated: async () => undefined,
      });
      await started;
      failReschedule = true;
      await h.scheduler.update(sch.id, { cronExpr: '45 1 * * *' });
      gate.resolve();
      const result = await dispatch;
      expect(result.deferred).toBe(true);
      expect(await h.scheduler.get(sch.id)).toMatchObject({
        status: 'active', cronExpr: '45 1 * * *', nextFireAt: editedNextAt,
      });
      const calls = warn.mock.calls.filter(([message]) => message === 'webhook run deferred, reschedule not saved');
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toMatchObject({ scheduleId: sch.id, runId: result.runId, stage: 'reschedule' });
      expect(h.storage.runs.size).toBe(0);
    } finally {
      gate.resolve();
      await h.scheduler.stop();
    }
  });

  for (const recurring of [true, false]) {
    it('keeps a retry after a recurrence-only edit from ' + recurring, async () => {
      const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
      let firing: Promise<void> | undefined;
      try {
        await h.scheduler.start();
        const sch = await h.scheduler.create({ ...baseInput, recurring, cronExpr: '15 1 * * *', timezone: 'UTC' });
        h.clock.setTo(sch.nextFireAt!);
        firing = h.scheduler.tick();
        await started;
        const edit = await h.scheduler.update(sch.id, { recurring: !recurring });
        release();
        await firing;
        const result = (await h.storage.get(sch.id))!;
        const samples = [90_000, 24 * 3600_000, 2 * 24 * 3600_000];
        for (const elapsed of samples) {
          h.clock.setTo(sch.nextFireAt! + elapsed);
          await h.scheduler.tick();
        }
        expect(edit.recurring).toBe(!recurring);
        expect(result.status).toBe('active');
        expect(h.fireCalls.length).toBeGreaterThan(1);
      } finally {
        release();
        if (firing) await firing;
        await h.scheduler.stop();
      }
    });
  }


  for (const mode of ['unchanged-recurring', 'deadline-only', 'claimed-then-expired'] as const) {
    it('handles a deferred schedule edit: ' + mode, async () => {
      const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
      let firing: Promise<unknown> | undefined;
      try {
        await h.scheduler.start();
        const sch = await h.scheduler.create({
          ...baseInput,
          recurring: mode === 'unchanged-recurring',
          cronExpr: mode === 'deadline-only' ? '45 1 * * *' : '15 1 * * *',
          timezone: 'UTC',
        });
        h.clock.setTo(Date.UTC(2026, 0, 1, 1, 15));
        firing = mode === 'deadline-only' ? h.scheduler.runNow(sch.id) : h.scheduler.tick();
        await started;
        const edit = await h.scheduler.update(
          sch.id,
          mode === 'unchanged-recurring'
            ? { cronExpr: sch.cronExpr }
            : mode === 'deadline-only'
              ? { expireAt: Date.UTC(2026, 0, 1, 1, 25) }
              : { cronExpr: '17 1 * * *', expireAt: Date.UTC(2026, 0, 1, 1, 18) },
        );
        if (mode === 'unchanged-recurring') expect(edit.nextFireAt).toBe(Date.UTC(2026, 0, 2, 1, 15));
        if (mode === 'deadline-only') expect(edit.nextFireAt).toBeUndefined();
        if (mode === 'claimed-then-expired') expect(edit.nextFireAt).toBe(Date.UTC(2026, 0, 1, 1, 17));
        if (mode === 'claimed-then-expired') h.clock.setTo(Date.UTC(2026, 0, 1, 1, 19));
        release();
        await firing;
        const after = await h.storage.get(sch.id);
        if (mode === 'claimed-then-expired') {
          expect(after).toMatchObject({ status: 'expired', nextFireAt: undefined });
          h.clock.advance(90_000);
          await h.scheduler.tick();
          expect(h.fireCalls).toHaveLength(1);
        } else {
          expect(after).toMatchObject({ status: 'active', nextFireAt: Date.UTC(2026, 0, 1, 1, 16, 30) });
          h.clock.advance(90_000);
          await h.scheduler.tick();
          expect(h.fireCalls).toHaveLength(2);
        }
      } finally {
        release();
        if (firing) await firing;
        await h.scheduler.stop();
      }
    });
  }

  it('keeps a time edited by changing the timezone during a deferred run', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({
        ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC',
      });
      const editedNextAt = Date.UTC(2026, 0, 1, 17, 15);
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      const edited = await h.scheduler.update(sch.id, { timezone: 'Asia/Shanghai' });
      expect(edited.nextFireAt).toBe(editedNextAt);
      release();
      await firing;
      expect(await h.scheduler.get(sch.id)).toMatchObject({
        status: 'active', timezone: 'Asia/Shanghai', nextFireAt: editedNextAt,
      });
      h.clock.setTo(Date.UTC(2026, 0, 1, 1, 16, 30));
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(1);
      h.clock.setTo(editedNextAt);
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(2);
      expect((await h.storage.listRuns(sch.id)).map((run) => ({ status: run.status, firedAt: run.firedAt }))).toEqual([
        { status: 'success', firedAt: editedNextAt },
      ]);
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });

  it('keeps a time edited by changing the interval during a deferred run', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({ ...baseInput, recurring: false, intervalMs: 3_600_000 });
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      const editedNextAt = h.clock.now() + 1_800_000;
      const edited = await h.scheduler.update(sch.id, { intervalMs: 1_800_000 });
      expect(edited.nextFireAt).toBe(editedNextAt);
      release();
      await firing;
      expect(await h.scheduler.get(sch.id)).toMatchObject({
        status: 'active', intervalMs: 1_800_000, nextFireAt: editedNextAt,
      });
      h.clock.setTo(sch.nextFireAt! + 90_000);
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(1);
      h.clock.setTo(editedNextAt);
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(2);
      expect((await h.storage.listRuns(sch.id)).map((run) => ({ status: run.status, firedAt: run.firedAt }))).toEqual([
        { status: 'success', firedAt: editedNextAt },
      ]);
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });

  it('keeps a time edited between the deferred check and the write', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({
        ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC',
      });
      const editedNextAt = Date.UTC(2026, 0, 1, 1, 45);
      const update = h.storage.update.bind(h.storage);
      let raced = false;
      vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
        if (!raced && expected && Object.hasOwn(patch, 'nextFireAt') && !('cronExpr' in patch)) {
          raced = true;
          await h.scheduler.update(id, { cronExpr: '45 1 * * *' });
        }
        return update(id, patch, expected);
      });
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      release();
      await firing;
      expect(raced).toBe(true);
      expect(await h.scheduler.get(sch.id)).toMatchObject({
        status: 'active', cronExpr: '45 1 * * *', nextFireAt: editedNextAt,
      });
      h.clock.setTo(Date.UTC(2026, 0, 1, 1, 16, 30));
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(1);
      h.clock.setTo(editedNextAt);
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(2);
      expect((await h.storage.listRuns(sch.id)).map((run) => ({ status: run.status, firedAt: run.firedAt }))).toEqual([
        { status: 'success', firedAt: editedNextAt },
      ]);
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });

  it('keeps a time edited by the user when the deferred write conflicts and rereads', async () => {
    const { h, started, release } = makeDeferredRun({ storage: new RevisionedStorage() });
    let firing: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({
        ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC',
      });
      const editedNextAt = Date.UTC(2026, 0, 1, 1, 45);
      const update = h.storage.update.bind(h.storage);
      let conflicted = false;
      vi.spyOn(h.storage, 'update').mockImplementation(async (id, patch, expected) => {
        if (!conflicted && expected && Object.hasOwn(patch, 'nextFireAt') && !('cronExpr' in patch)) {
          conflicted = true;
          await h.scheduler.update(id, { cronExpr: '45 1 * * *' });
          return null;
        }
        return update(id, patch, expected);
      });
      h.clock.setTo(sch.nextFireAt!);
      firing = h.scheduler.tick();
      await started;
      release();
      await firing;
      expect(conflicted).toBe(true);
      expect(await h.scheduler.get(sch.id)).toMatchObject({
        status: 'active', cronExpr: '45 1 * * *', nextFireAt: editedNextAt,
      });
      h.clock.setTo(Date.UTC(2026, 0, 1, 1, 16, 30));
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(1);
      h.clock.setTo(editedNextAt);
      await h.scheduler.tick();
      expect(h.fireCalls).toHaveLength(2);
      expect((await h.storage.listRuns(sch.id)).map((run) => ({ status: run.status, firedAt: run.firedAt }))).toEqual([
        { status: 'success', firedAt: editedNextAt },
      ]);
    } finally {
      release();
      if (firing) await firing;
      await h.scheduler.stop();
    }
  });

  it('keeps a time edited during a deferred run when a newer run-now overlaps', async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const h = makeHarness({
      storage: new RevisionedStorage(),
      runnerImpl: async () => {
        const first = ++calls === 1;
        if (first) {
          started.resolve();
          await gate.promise;
        }
        return { sessionId: '', deferred: true, deferRetryMs: first ? 90_000 : 150_000, deferReason: first ? 'older' : 'newer' };
      },
    });
    let pending: Promise<void> | undefined;
    try {
      await h.scheduler.start();
      const sch = await h.scheduler.create({ ...baseInput, recurring: false, cronExpr: '15 1 * * *', timezone: 'UTC' });
      h.clock.setTo(sch.nextFireAt!);
      pending = h.scheduler.tick();
      await started.promise;
      await h.scheduler.update(sch.id, { cronExpr: '45 1 * * *' });
      h.clock.advance(1_000);
      const newer = await h.scheduler.runNow(sch.id);
      expect(newer.deferred).toBe(true);
      const planBefore = (await h.storage.get(sch.id))?.nextFireAt;
      expect(planBefore).toBeDefined();
      gate.resolve();
      await pending;
      const planAfter = (await h.storage.get(sch.id))?.nextFireAt;
      expect(planAfter).toEqual(planBefore);
    } finally {
      gate.resolve();
      if (pending) await pending;
      await h.scheduler.stop();
    }
  });

});

const MIN = 60_000;
const HOUR = 60 * MIN;
const every10 = { ...baseInput, cronExpr: '*/10 * * * *', intervalMs: 10 * MIN };
const fullForm = (s: Schedule, change: Partial<ReturnType<typeof createMobileScheduleDraft>> = {}) => {
  const input = buildMobileScheduleInput({ ...createMobileScheduleDraft({ ...s, source: s.source === 'bot' ? undefined : s.source }), ...change });
  return { ...input, intervalMs: input.intervalMs ?? undefined } as Parameters<Scheduler['update']>[1];
};

describe('full-form scheduling updates', () => {
  let h: Harness;
  afterEach(() => h.scheduler.stop());

  it('treats absent manual and null interval as unchanged', async () => {
    h = makeHarness();
    const sch = await h.scheduler.create(baseInput);
    h.clock.advance(40_000);
    const updated = await h.scheduler.update(sch.id, { cronExpr: sch.cronExpr, timezone: sch.timezone,
      manual: undefined, intervalMs: null as unknown as number });
    expect(updated.nextFireAt).toBe(sch.nextFireAt);
    expect(updated.intervalMs).toBeUndefined();
  });

  it('clears a previously present interval when null is submitted', async () => {
    h = makeHarness();
    const sch = await h.scheduler.create(every10);
    h.clock.advance(MIN);
    const updated = await h.scheduler.update(sch.id, { intervalMs: null as unknown as number });
    expect(updated.intervalMs).toBeUndefined();
    expect(updated.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 10));
  });

  it('Full-form rename arms an idle active task that has no next run', async () => {
    h = makeHarness();
    await h.scheduler.start();
    const sch = await h.scheduler.create(every10);
    await h.storage.update(sch.id, { nextFireAt: undefined });
    h.clock.advance(MIN);
    await h.scheduler.update(sch.id, fullForm((await h.storage.get(sch.id))!, { name: 'renamed' }));
    expect((await h.storage.get(sch.id))?.nextFireAt).toBe(h.clock.now() + 10 * MIN);
  });

  it.each([
    ['replaced', { command: 'new-gate' }],
    ['removed', null],
  ])('Full-form save with the check %s drops the old check delay', async (_name, preRunHook) => {
    h = makeHarness({ runnerImpl: async () => ({ sessionId: '', skipped: true, nextCheckAt: h.clock.now() + 4 * HOUR }) });
    await h.scheduler.start();
    const sch = await h.scheduler.create({ ...every10, preRunHook: { command: 'old-gate' } });
    h.clock.setTo(sch.nextFireAt!);
    await h.scheduler.tick();
    const waiting = (await h.storage.get(sch.id))!;
    expect(waiting.nextFireAt).toBe(h.clock.now() + 4 * HOUR);
    h.clock.advance(MIN);
    await h.scheduler.update(sch.id, { ...fullForm(waiting), preRunHook } as Parameters<Scheduler['update']>[1]);
    expect((await h.storage.get(sch.id))?.nextFireAt).toBeLessThanOrEqual(h.clock.now() + 10 * MIN);
  });

  it('Full-form rename keeps the check delay', async () => {
    h = makeHarness({ runnerImpl: async () => ({ sessionId: '', skipped: true, nextCheckAt: h.clock.now() + 4 * HOUR }) });
    await h.scheduler.start();
    const sch = await h.scheduler.create({ ...every10, preRunHook: { command: 'old-gate' } });
    h.clock.setTo(sch.nextFireAt!);
    await h.scheduler.tick();
    const waiting = (await h.storage.get(sch.id))!;
    h.clock.advance(MIN);
    await h.scheduler.update(sch.id, fullForm(waiting, { name: 'renamed' }));
    expect((await h.storage.get(sch.id))?.nextFireAt).toBe(waiting.nextFireAt);
  });

  it.each([['without an edit', false], ['after a full-form rename', true]])(
    'A due task waiting for a slot still runs once %s', async (_name, edit) => {
      const gate = Promise.withResolvers<void>();
      h = makeHarness({ maxConcurrentRuns: 1, runnerImpl: async (s) => {
        if (s.name === 'blocker') await gate.promise;
        return { sessionId: 's' };
      } });
      await h.scheduler.start();
      const blocker = await h.scheduler.create({ ...every10, name: 'blocker', intervalMs: 5 * MIN });
      const sch = await h.scheduler.create(every10);
      h.clock.setTo(blocker.nextFireAt!);
      const blocking = h.scheduler.tick();
      await vi.waitFor(() => expect(h.fireCalls).toHaveLength(1));
      h.clock.setTo(sch.nextFireAt! + MIN);
      await h.scheduler.tick();
      if (edit) await h.scheduler.update(sch.id, fullForm((await h.storage.get(sch.id))!, { name: 'renamed' }));
      const runs = () => h.fireCalls.filter((call) => call.schedule.id === sch.id).length;
      expect(runs()).toBe(0);
      gate.resolve();
      await blocking;
      h.clock.advance(1_000);
      await h.scheduler.tick();
      expect(runs()).toBe(1);
      expect((await h.storage.get(sch.id))?.nextFireAt).toBeGreaterThan(h.clock.now());
      await h.scheduler.tick();
      expect(runs()).toBe(1);
    });
});
