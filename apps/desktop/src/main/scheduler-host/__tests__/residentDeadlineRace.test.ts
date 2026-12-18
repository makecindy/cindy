import { describe, expect, it } from 'vitest';
import { Scheduler, resolveResidentConfig } from '@cindy/maker-scheduler';
import type { Schedule, ScheduleRun, ScheduleStorage } from '@cindy/maker-scheduler';
import { canTakeoverLease, type ResidentLease, type ResidentLeaseStore } from '../resident-lease-store';
import { ResidentSupervisor } from '../resident-supervisor';
import type { ResidentExecutorOptions, ResidentScriptExecutor } from '../resident-script-runner';

class LeaseStore implements ResidentLeaseStore {
  rows = new Map<string, ResidentLease>();
  async read(id: string) { return this.rows.get(id) ?? null; }
  async list() { return [...this.rows.values()]; }
  async deleteForSchedule(id: string) { this.rows.delete(id); }
  async takeover(id: string) {
    const current = this.rows.get(id);
    if (current && !canTakeoverLease(current)) return null;
    const row: ResidentLease = { scheduleId: id, generation: (current?.generation ?? 0) + 1, state: 'starting', pid: null, startedAt: null, restartCount: 0, restartTimestamps: [] };
    this.rows.set(id, row);
    return row;
  }
  async update(id: string, generation: number, patch: Partial<ResidentLease>) {
    const row = this.rows.get(id);
    if (!row || row.generation !== generation) return false;
    this.rows.set(id, { ...row, ...patch });
    return true;
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

describe('resident deadline release race', () => {
  it.each(['scheduler', 'runner'] as const)('does not stop a replacement after an old deadline release (%s-owned)', async owner => {
    let now = Date.now();
    const rows = new Map<string, Schedule>();
    const runs = new Map<string, ScheduleRun>();
    const storage = {
      list: async () => [...rows.values()],
      listActive: async () => [...rows.values()].filter(row => row.status === 'active'),
      get: async (id: string) => rows.get(id) ? { ...rows.get(id)! } : null,
      insert: async (row: Schedule) => { rows.set(row.id, { ...row }); return row; },
      update: async (id: string, patch: Partial<Schedule>, expected?: Schedule) => {
        const row = rows.get(id);
        if (!row || (expected && (row.status !== expected.status || row.expireAt !== expected.expireAt || row.nextFireAt !== expected.nextFireAt))) return null;
        const next = { ...row, ...patch }; rows.set(id, next); return { ...next };
      },
      insertRun: async (run: ScheduleRun) => { runs.set(run.id, run); return run; },
      updateRun: async (id: string, patch: Partial<ScheduleRun>) => { const run = runs.get(id); if (!run) return null; const next = { ...run, ...patch }; runs.set(id, next); return next; },
      listRuns: async () => [...runs.values()],
      hasRunningRuns: async () => false,
      hasFreshRunningRuns: async () => false,
      hasUnfinishedRuns: async () => false,
      markRunningAsInterrupted: async () => [],
      touchRunHeartbeats: async () => {},
      claimDueFire: async (id: string, expected: number) => { const row = rows.get(id); if (!row || row.nextFireAt !== expected) return null; row.nextFireAt = undefined; return { ...row }; },
    } as unknown as ScheduleStorage;
    const processes: { stops: number; exited: boolean }[] = [];
    const supervisor = new ResidentSupervisor({
      leaseStore: new LeaseStore(), callCapability: async () => null,
      createExecutor: (options: ResidentExecutorOptions) => {
        const state = { stops: 0, exited: false }; processes.push(state);
        const executor = {
          pid: 1000 + processes.length, startedAt: now, hasExited: false, hasTerminated: false,
          lastActiveAtValue: now, stderrTail: '', stderrDroppedCount: 0,
          start: () => queueMicrotask(() => options.onReady({ type: 'ready', protocol: 'cindy-script/1', lifecycle: 'resident', heartbeatIntervalMs: 1000 })),
          sendStop: () => { state.stops++; state.exited = true; executor.hasExited = true; options.onExit({ code: 0, signal: null }); },
          waitForExit: async () => state.exited ? { code: 0, signal: null } : null,
          kill: () => {}, finishLifecycle: () => {}, appendRestartMarker: () => {}, updateScheduleName: () => {},
          sendEvent: async (seq: number) => ({ type: 'event_result', protocol: 'cindy-script/1', seq, ok: true }),
          sendCancel: () => {}, abandonEvent: () => {},
        };
        return executor as unknown as ResidentScriptExecutor;
      },
    });
    const entered = deferred();
    const proceed = deferred();
    const released = deferred();
    let delayRelease = true;
    const runner = {
      ensureResidentExecutor: (input: Parameters<ResidentSupervisor['ensure']>[0]) => supervisor.ensure(input),
      releaseResidentExecutor: async (input: Parameters<ResidentSupervisor['release']>[0]) => {
        const delayed = delayRelease;
        if (delayed) { delayRelease = false; entered.resolve(); await proceed.promise; }
        try { await supervisor.release(input); } finally { if (delayed) released.resolve(); }
      },
      fire: (schedule: Schedule, ctx: Parameters<ResidentSupervisor['deliver']>[1]) => supervisor.deliver(schedule, ctx),
    };
    let id = 0;
    const scheduler = new Scheduler({ storage, runner, residentDeliveryOwner: owner, clock: { now: () => now }, generateId: () => `id-${++id}`, tickIntervalMs: 60_000_000, suspendGapMs: 0 });
    try {
      await scheduler.start();
      const schedule = await scheduler.create({ name: 'resident', prompt: 'test', kind: 'cron', cronExpr: '* * * * *', timezone: 'UTC', recurring: true, agentKind: 'claude-code', useWorktree: false, notify: { desktop: false, feishu: false }, executionMode: 'script', workspaceKind: 'project', workingDir: '/repo', scriptConfig: { command: 'node watch.js', capabilities: [] }, lifecycle: 'resident', residentConfig: { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 60_000 }, expireAt: now + 1000 });
      await supervisor.ensure({ schedule, config: resolveResidentConfig(schedule.residentConfig), signal: new AbortController().signal });
      now += 1000;
      await scheduler.tick();
      await entered.promise;
      await supervisor.release({ schedule, signal: new AbortController().signal });
      const updated = await scheduler.update(schedule.id, { expireAt: now + 600_000 });
      expect(updated.status).toBe('active');
      await supervisor.ensure({ schedule: updated, config: resolveResidentConfig(updated.residentConfig), signal: new AbortController().signal });
      expect(processes).toHaveLength(2);
      proceed.resolve();
      await released.promise;
      expect(processes[1]!.stops).toBe(0);
    } finally {
      proceed.resolve();
      await scheduler.stop();
      supervisor.dispose();
    }
  });
});
