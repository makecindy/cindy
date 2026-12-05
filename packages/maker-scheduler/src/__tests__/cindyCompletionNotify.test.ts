import { describe, expect, it } from 'vitest';
import {
  Scheduler,
  effectiveScheduleCindyNotifyMode,
  isScheduleCindyNotifyOverridden,
  shouldNotifyCindyOnSuccess,
  type CreateScheduleInput,
  type Schedule,
  type ScheduleRun,
  type ScheduleStorage,
  type SchedulerEvent,
} from '../index.js';

class InMemoryStorage implements ScheduleStorage {
  readonly schedules = new Map<string, Schedule>();
  readonly runs = new Map<string, ScheduleRun>();

  async list(): Promise<Schedule[]> {
    return [...this.schedules.values()];
  }
  async listActive(): Promise<Schedule[]> {
    return [...this.schedules.values()].filter((s) => s.status === 'active');
  }
  async get(id: string): Promise<Schedule | null> {
    return this.schedules.get(id) ?? null;
  }
  async insert(schedule: Schedule): Promise<Schedule> {
    const copy = structuredClone(schedule);
    this.schedules.set(schedule.id, copy);
    return structuredClone(copy);
  }
  async update(id: string, patch: Partial<Schedule>): Promise<Schedule | null> {
    const existing = this.schedules.get(id);
    if (!existing) return null;
    const next = { ...existing, ...patch };
    this.schedules.set(id, structuredClone(next));
    return structuredClone(next);
  }
  async claimDueFire(
    id: string,
    expectedNextFireAt: number,
    firedAt: number,
  ): Promise<Schedule | null> {
    const existing = this.schedules.get(id);
    if (!existing || existing.status !== 'active' || existing.nextFireAt !== expectedNextFireAt) {
      return null;
    }
    const next = { ...existing, lastFiredAt: firedAt, nextFireAt: undefined };
    this.schedules.set(id, structuredClone(next));
    return structuredClone(next);
  }
  async delete(id: string): Promise<void> {
    this.schedules.delete(id);
  }
  async insertRun(run: ScheduleRun): Promise<ScheduleRun> {
    const copy = structuredClone(run);
    this.runs.set(copy.id, copy);
    return structuredClone(copy);
  }
  async updateRun(runId: string, patch: Partial<ScheduleRun>): Promise<ScheduleRun | null> {
    const existing = this.runs.get(runId);
    if (!existing) return null;
    const next = { ...existing, ...patch };
    this.runs.set(runId, structuredClone(next));
    return structuredClone(next);
  }
  async deleteRun(runId: string): Promise<ScheduleRun | null> {
    const existing = this.runs.get(runId) ?? null;
    this.runs.delete(runId);
    return existing ? structuredClone(existing) : null;
  }
  async listRuns(scheduleId: string, limit = 50): Promise<ScheduleRun[]> {
    return [...this.runs.values()].filter((r) => r.scheduleId === scheduleId).slice(0, limit);
  }
  async listRunningRuns(): Promise<ScheduleRun[]> {
    return [...this.runs.values()].filter((r) => r.status === 'running');
  }
  async markRunningAsInterrupted(): Promise<string[]> {
    return [];
  }
  async touchRunHeartbeats(): Promise<void> {}
  async hasRunningRuns(scheduleId?: string): Promise<boolean> {
    return [...this.runs.values()].some(
      (r) => r.status === 'running' && (!scheduleId || r.scheduleId === scheduleId),
    );
  }
  async hasFreshRunningRuns(scheduleId: string, staleBefore: number): Promise<boolean> {
    return [...this.runs.values()].some(
      (r) =>
        r.scheduleId === scheduleId &&
        r.status === 'running' &&
        (r.heartbeatAt ?? r.firedAt) >= staleBefore,
    );
  }
  async hasUnfinishedRuns(scheduleId: string): Promise<boolean> {
    return [...this.runs.values()].some(
      (r) => r.scheduleId === scheduleId && r.status === 'running',
    );
  }
  async markRunRead(runId: string, readAt: number): Promise<boolean> {
    const existing = this.runs.get(runId);
    if (!existing || existing.readAt !== undefined) return false;
    existing.readAt = readAt;
    return true;
  }
  async markAllRunsRead(scheduleId: string, readAt: number): Promise<number> {
    let count = 0;
    for (const run of this.runs.values()) {
      if (run.scheduleId === scheduleId && run.readAt === undefined) {
        run.readAt = readAt;
        count++;
      }
    }
    return count;
  }
}

function baseInput(overrides: Partial<CreateScheduleInput> = {}): CreateScheduleInput {
  return {
    name: 'Daily Digest',
    prompt: 'Summarize updates',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'UTC',
    recurring: true,
    agentKind: 'claude-code',
    useWorktree: false,
    notify: { desktop: true, feishu: false },
    ...overrides,
  };
}

describe('Cindy completion notification helpers', () => {
  it('resolves omitted cindy as inherit and explicit overrides accurately', () => {
    expect(effectiveScheduleCindyNotifyMode({ desktop: true, feishu: false })).toBe('inherit');
    expect(effectiveScheduleCindyNotifyMode({ desktop: false, feishu: false })).toBe('inherit');
    expect(effectiveScheduleCindyNotifyMode({ desktop: false, feishu: false, cindy: 'on' })).toBe('on');
    expect(effectiveScheduleCindyNotifyMode({ desktop: true, feishu: false, cindy: 'off' })).toBe('off');
    expect(effectiveScheduleCindyNotifyMode({ desktop: false, feishu: false, cindy: 'inherit' })).toBe('inherit');

    expect(isScheduleCindyNotifyOverridden({ desktop: true, feishu: false })).toBe(false);
    expect(isScheduleCindyNotifyOverridden({ desktop: false, feishu: false })).toBe(false);
    expect(isScheduleCindyNotifyOverridden({ desktop: true, feishu: false, cindy: 'inherit' })).toBe(false);
    expect(isScheduleCindyNotifyOverridden({ desktop: true, feishu: false, cindy: 'on' })).toBe(true);
    expect(isScheduleCindyNotifyOverridden({ desktop: true, feishu: false, cindy: 'off' })).toBe(true);
  });

  it('implements Rule 1B: AI explicit report alerts under global OFF unless task explicitly sets off', () => {
    expect(shouldNotifyCindyOnSuccess({ desktop: true, feishu: false, cindy: 'inherit' }, false)).toBe(false);
    expect(
      shouldNotifyCindyOnSuccess({ desktop: true, feishu: false, cindy: 'inherit' }, false, {
        explicitlyReported: true,
      }),
    ).toBe(true);
    expect(
      shouldNotifyCindyOnSuccess({ desktop: true, feishu: false, cindy: 'off' }, false, {
        explicitlyReported: true,
      }),
    ).toBe(false);
    expect(
      shouldNotifyCindyOnSuccess({ desktop: true, feishu: false, cindy: 'off' }, true, {
        explicitlyReported: true,
      }),
    ).toBe(false);
    expect(shouldNotifyCindyOnSuccess({ desktop: true, feishu: false, cindy: 'on' }, false)).toBe(true);
  });
});

describe('Scheduler Cindy completion notification lifecycle', () => {
  it('suppresses Cindy completion unread/events when global is OFF while keeping isRunSilenced false and failures fail-safe', async () => {
    const storage = new InMemoryStorage();
    let globalEnabled = false;
    let shouldFail = false;
    let observedInflight = {
      isRunSilenced: true,
      isRunCindyCompletionSilenced: false,
      policySilenced: false,
    };
    const events: SchedulerEvent[] = [];
    let now = Date.UTC(2026, 0, 1, 8, 59, 0);

    const scheduler = new Scheduler({
      storage,
      clock: { now: () => now },
      isCindyCompletionNotifyEnabled: () => globalEnabled,
      runner: {
        fire: async (_schedule, ctx) => {
          await ctx.onSessionBound?.('sess-1');
          observedInflight = {
            isRunSilenced: scheduler.isRunSilenced(ctx.runId),
            isRunCindyCompletionSilenced: scheduler.isRunCindyCompletionSilenced(ctx.runId),
            policySilenced: scheduler.listInflightRunPolicies().some((p) => p.runId === ctx.runId && p.silenced),
          };
          if (shouldFail) throw new Error('boom');
          return { sessionId: 'sess-1', resultText: 'all good' };
        },
      },
    });
    scheduler.on('silenced', (ev) => events.push(ev));
    scheduler.on('notified', (ev) => events.push(ev));
    scheduler.on('completed', (ev) => events.push(ev));
    scheduler.on('failed', (ev) => events.push(ev));
    await scheduler.start();

    const schedule = await scheduler.create(baseInput({ notify: { desktop: true, feishu: false, cindy: 'inherit' } }));

    // 1. Automatic cron fire under global OFF -> born-read + silenced completed event,
    //    but isRunSilenced remains false (IM relays & quietRunArchive stay untouched).
    now = Date.UTC(2026, 0, 1, 9, 0, 0);
    await scheduler.tick();
    expect(observedInflight).toEqual({
      isRunSilenced: false,
      isRunCindyCompletionSilenced: true,
      policySilenced: true,
    });
    expect(events.some((e) => e.type === 'silenced' && e.sessionId === 'sess-1')).toBe(true);
    const autoRun = [...storage.runs.values()][0]!;
    expect(autoRun.status).toBe('success');
    expect(autoRun.readAt).toBe(now);
    expect(events.some((e) => e.type === 'completed' && e.runId === autoRun.id && e.silenced === true)).toBe(true);

    // 2. Manual runNow follows the exact same policy under global OFF.
    events.length = 0;
    const manual = await scheduler.runNow(schedule.id);
    const manualRun = storage.runs.get(manual.runId)!;
    expect(manualRun.readAt).toBe(now);
    expect(events.some((e) => e.type === 'completed' && e.runId === manual.runId && e.silenced === true)).toBe(true);

    // 3. Failure under global OFF remains unread and unsilenced (fail-safe).
    events.length = 0;
    shouldFail = true;
    const failed = await scheduler.runNow(schedule.id);
    const failedRun = storage.runs.get(failed.runId)!;
    expect(failedRun.status).toBe('failed');
    expect(failedRun.readAt).toBeUndefined();
    expect(events.some((e) => e.type === 'failed' && e.runId === failed.runId && !e.silenced)).toBe(true);

    // 4. Single-schedule 'on' override still alerts under global OFF.
    shouldFail = false;
    events.length = 0;
    await scheduler.update(schedule.id, { notify: { desktop: true, feishu: false, cindy: 'on' } });
    const forcedOn = await scheduler.runNow(schedule.id);
    const forcedOnRun = storage.runs.get(forcedOn.runId)!;
    expect(forcedOnRun.readAt).toBeUndefined();
    expect(events.some((e) => e.type === 'completed' && e.runId === forcedOn.runId && !e.silenced)).toBe(true);

    // 5. Partial legacy update omitting notify.cindy preserves existing 'on' override.
    const updated = await scheduler.update(schedule.id, { notify: { desktop: true, feishu: true } });
    expect(updated.notify.cindy).toBe('on');

    // 6. Flipping global ON while schedule is 'off' still suppresses Cindy alerts.
    globalEnabled = true;
    events.length = 0;
    await scheduler.update(schedule.id, { notify: { desktop: true, feishu: false, cindy: 'off' } });
    const forcedOff = await scheduler.runNow(schedule.id);
    expect(storage.runs.get(forcedOff.runId)?.readAt).toBe(now);
    expect(events.some((e) => e.type === 'completed' && e.runId === forcedOff.runId && e.silenced === true)).toBe(true);

    await scheduler.stop();
  });

  it('distinguishes AI explicit notifyRun (Rule 1B) from async-question and explicit cindy=off', async () => {
    const storage = new InMemoryStorage();
    let action: 'agent-report' | 'async-question' = 'agent-report';
    const events: SchedulerEvent[] = [];
    const now = Date.UTC(2026, 0, 1, 9, 0, 0);

    const scheduler = new Scheduler({
      storage,
      clock: { now: () => now },
      isCindyCompletionNotifyEnabled: () => false,
      runner: {
        fire: async (_schedule, ctx) => {
          await ctx.onSessionBound?.('sess-2');
          if (action === 'agent-report') {
            scheduler.notifyRun(ctx.runId);
          } else {
            scheduler.notifyRun(ctx.runId, { reason: 'async-question' });
          }
          return { sessionId: 'sess-2', resultText: 'urgent' };
        },
      },
    });
    scheduler.on('silenced', (ev) => events.push(ev));
    scheduler.on('notified', (ev) => events.push(ev));
    scheduler.on('completed', (ev) => events.push(ev));
    scheduler.on('failed', (ev) => events.push(ev));
    await scheduler.start();

    // Inherit + silentWhenIdle + global OFF + AI explicit report -> alerts in Cindy!
    const inheritSch = await scheduler.create(
      baseInput({ silentWhenIdle: true, notify: { desktop: true, feishu: false, cindy: 'inherit' } }),
    );
    action = 'agent-report';
    const reportRun = await scheduler.runNow(inheritSch.id);
    expect(storage.runs.get(reportRun.runId)?.readAt).toBeUndefined();
    expect(events.some((e) => e.type === 'notified' && e.runId === reportRun.runId)).toBe(true);
    expect(events.some((e) => e.type === 'completed' && e.runId === reportRun.runId && !e.silenced)).toBe(true);

    // Inherit + silentWhenIdle + global OFF + async-question -> unsilences idle archive,
    // but final completion still stays quiet in Cindy!
    events.length = 0;
    action = 'async-question';
    const questionRun = await scheduler.runNow(inheritSch.id);
    expect(storage.runs.get(questionRun.runId)?.readAt).toBe(now);
    expect(events.some((e) => e.type === 'notified' && e.runId === questionRun.runId)).toBe(false);
    expect(events.some((e) => e.type === 'completed' && e.runId === questionRun.runId && e.silenced === true)).toBe(true);

    // Explicit cindy='off' + AI explicit report -> still stays quiet in Cindy!
    events.length = 0;
    const offSch = await scheduler.create(
      baseInput({ silentWhenIdle: true, notify: { desktop: true, feishu: false, cindy: 'off' } }),
    );
    action = 'agent-report';
    const offReportRun = await scheduler.runNow(offSch.id);
    expect(storage.runs.get(offReportRun.runId)?.readAt).toBe(now);
    expect(events.some((e) => e.type === 'notified' && e.runId === offReportRun.runId)).toBe(false);
    expect(events.some((e) => e.type === 'completed' && e.runId === offReportRun.runId && e.silenced === true)).toBe(true);

    await scheduler.stop();
  });

  it('keeps headless Host default desktop=false schedules inheriting global policy', async () => {
    const storage = new InMemoryStorage();
    const now = Date.UTC(2026, 0, 1, 9, 0, 0);
    const scheduler = new Scheduler({
      storage,
      clock: { now: () => now },
      isCindyCompletionNotifyEnabled: () => true,
      runner: {
        fire: async () => ({ sessionId: 'sess-host', resultText: 'ok' }),
      },
    });
    await scheduler.start();

    const hostSchedule = await scheduler.create(baseInput({ notify: { desktop: false, feishu: false } }));
    const res = await scheduler.runNow(hostSchedule.id);
    expect(storage.runs.get(res.runId)?.readAt).toBeUndefined();

    await scheduler.stop();
  });

  it('syncs inflight inherit runs when global automation completion toggle flips mid-run', async () => {
    const storage = new InMemoryStorage();
    let globalEnabled = false;
    const now = Date.UTC(2026, 0, 1, 9, 0, 0);
    const events: SchedulerEvent[] = [];
    let releaseRun!: () => void;
    let boundRun!: () => void;
    const waitBound = new Promise<void>((resolve) => { boundRun = resolve; });
    const waitRelease = new Promise<void>((resolve) => { releaseRun = resolve; });

    const scheduler = new Scheduler({
      storage,
      clock: { now: () => now },
      isCindyCompletionNotifyEnabled: () => globalEnabled,
      runner: {
        fire: async (_schedule, ctx) => {
          await ctx.onSessionBound?.('sess-midrun');
          boundRun();
          await waitRelease;
          return { sessionId: 'sess-midrun', resultText: 'done' };
        },
      },
    });
    scheduler.on('silenced', (ev) => events.push(ev));
    scheduler.on('notified', (ev) => events.push(ev));
    scheduler.on('completed', (ev) => events.push(ev));
    await scheduler.start();

    const inheritSch = await scheduler.create(
      baseInput({ notify: { desktop: true, feishu: false, cindy: 'inherit' } }),
    );
    const offSch = await scheduler.create(
      baseInput({ name: 'Explicit Off', notify: { desktop: true, feishu: false, cindy: 'off' } }),
    );

    const runPromise = scheduler.runNow(inheritSch.id);
    await waitBound;
    expect(events.map((e) => e.type)).toEqual(['silenced']);

    // Flip global ON mid-run -> emits 'notified' so Agent Island / sidebar clear stale silencedSessionRunIds.
    globalEnabled = true;
    scheduler.syncInflightCindyCompletionPolicy();
    expect(events.map((e) => e.type)).toEqual(['silenced', 'notified']);

    // Flip global OFF again mid-run -> re-emits 'silenced'.
    globalEnabled = false;
    scheduler.syncInflightCindyCompletionPolicy();
    expect(events.map((e) => e.type)).toEqual(['silenced', 'notified', 'silenced']);

    // Flip global ON before completion -> settles unread & unsilenced.
    globalEnabled = true;
    scheduler.syncInflightCindyCompletionPolicy();
    releaseRun();
    const res = await runPromise;
    expect(storage.runs.get(res.runId)?.readAt).toBeUndefined();
    expect(events.some((e) => e.type === 'completed' && e.runId === res.runId && !e.silenced)).toBe(true);

    // Explicit cindy='off' is NOT unsilenced when global flips ON mid-run.
    events.length = 0;
    globalEnabled = false;
    const waitBoundOff = new Promise<void>((resolve) => { boundRun = resolve; });
    const waitReleaseOff = new Promise<void>((resolve) => { releaseRun = resolve; });
    const offScheduler = new Scheduler({
      storage,
      clock: { now: () => now },
      isCindyCompletionNotifyEnabled: () => globalEnabled,
      runner: {
        fire: async (_schedule, ctx) => {
          await ctx.onSessionBound?.('sess-off');
          boundRun();
          await waitReleaseOff;
          return { sessionId: 'sess-off', resultText: 'quiet' };
        },
      },
    });
    offScheduler.on('silenced', (ev) => events.push(ev));
    offScheduler.on('notified', (ev) => events.push(ev));
    await offScheduler.start();
    const offRunPromise = offScheduler.runNow(offSch.id);
    await waitBoundOff;
    globalEnabled = true;
    offScheduler.syncInflightCindyCompletionPolicy();
    expect(events.map((e) => e.type)).toEqual(['silenced']);
    releaseRun();
    const offRes = await offRunPromise;
    expect(storage.runs.get(offRes.runId)?.readAt).toBe(now);

    await offScheduler.stop();
    await scheduler.stop();
  });

  it('treats legacy desktop=false without notify.cindy as off on Desktop hosts and clears notify.cindy when passed null', async () => {
    const storage = new InMemoryStorage();
    const updatePatches: Partial<Schedule>[] = [];
    const origUpdate = storage.update.bind(storage);
    storage.update = async (id, patch) => {
      updatePatches.push(patch);
      return origUpdate(id, patch);
    };
    const now = Date.UTC(2026, 0, 1, 9, 0, 0);
    const events: SchedulerEvent[] = [];
    let globalEnabled = false;
    let releaseRun!: () => void;
    let boundRun!: () => void;
    const waitBound = new Promise<void>((resolve) => { boundRun = resolve; });
    const waitRelease = new Promise<void>((resolve) => { releaseRun = resolve; });

    const desktopScheduler = new Scheduler({
      storage,
      clock: { now: () => now },
      isCindyCompletionNotifyEnabled: () => globalEnabled,
      treatLegacyDesktopFalseAsOff: true,
      runner: {
        fire: async (_schedule, ctx) => {
          await ctx.onSessionBound?.('sess-legacy');
          boundRun();
          await waitRelease;
          return { sessionId: 'sess-legacy', resultText: 'quiet legacy' };
        },
      },
    });
    desktopScheduler.on('silenced', (ev) => events.push(ev));
    desktopScheduler.on('notified', (ev) => events.push(ev));
    desktopScheduler.on('completed', (ev) => events.push(ev));
    await desktopScheduler.start();

    const legacy = await desktopScheduler.create(baseInput({ notify: { desktop: false, feishu: false } }));
    const runPromise = desktopScheduler.runNow(legacy.id);
    await waitBound;
    // Flipping global ON mid-run must NOT emit 'notified' for a Desktop legacy desktop=false schedule.
    globalEnabled = true;
    desktopScheduler.syncInflightCindyCompletionPolicy();
    releaseRun();
    const res = await runPromise;
    expect(storage.runs.get(res.runId)?.readAt).toBe(now);
    expect(events.some((e) => e.type === 'silenced' && e.runId === res.runId)).toBe(true);
    expect(events.some((e) => e.type === 'notified' && e.runId === res.runId)).toBe(false);
    expect(events.some((e) => e.type === 'completed' && e.runId === res.runId && e.silenced === true)).toBe(true);

    // Explicit cindy='on' overrides legacy desktop=false, and passing null clears it with an own undefined key
    // so DB patch mappers (`hasKey(n, 'cindy')`) write SQL NULL instead of skipping the column.
    await desktopScheduler.update(legacy.id, { notify: { desktop: false, feishu: false, cindy: 'on' } });
    updatePatches.length = 0;
    const cleared = await desktopScheduler.update(legacy.id, {
      notify: { desktop: true, feishu: false, cindy: null as unknown as undefined },
    });
    expect(cleared.notify.cindy).toBeUndefined();
    const lastPatch = updatePatches.at(-1);
    expect(lastPatch?.notify).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(lastPatch?.notify, 'cindy')).toBe(true);
    expect(lastPatch?.notify?.cindy).toBeUndefined();

    // After clearing notify.cindy and enabling desktop, helper reflects inherit on Desktop again.
    expect(effectiveScheduleCindyNotifyMode(cleared.notify, { legacyDesktopFalseAsOff: true })).toBe('inherit');
    expect(isScheduleCindyNotifyOverridden({ desktop: false, feishu: false }, { legacyDesktopFalseAsOff: true })).toBe(true);
    expect(isScheduleCindyNotifyOverridden({ desktop: false, feishu: false }, { legacyDesktopFalseAsOff: false })).toBe(false);

    await desktopScheduler.stop();
  });
});
