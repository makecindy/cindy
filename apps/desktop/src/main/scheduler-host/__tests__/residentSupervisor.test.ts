import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../localDb/schema';

import type { Schedule, ScheduleResidentConfig } from '@cindy/maker-scheduler';

import { DrizzleResidentLeaseStore, type ResidentLease, type ResidentLeaseStore } from '../resident-lease-store';
import { ResidentSupervisor, backoffDelayMs } from '../resident-supervisor';
import type { ResidentExecutorOptions, ResidentScriptExecutor } from '../resident-script-runner';

class MemoryLeaseStore implements ResidentLeaseStore {
  readonly rows = new Map<string, ResidentLease>();

  async read(scheduleId: string): Promise<ResidentLease | null> {
    return this.rows.get(scheduleId) ?? null;
  }

  async takeover(scheduleId: string, _now: number): Promise<ResidentLease | null> {
    const current = this.rows.get(scheduleId);
    const next: ResidentLease = {
      scheduleId,
      generation: (current?.generation ?? 0) + 1,
      state: 'starting',
      pid: null,
      startedAt: null,
      restartCount: current?.restartCount ?? 0,
      restartTimestamps: current?.restartTimestamps ?? [],
    };
    this.rows.set(scheduleId, next);
    return next;
  }

  async update(scheduleId: string, generation: number, patch: Partial<ResidentLease>): Promise<boolean> {
    const current = this.rows.get(scheduleId);
    if (!current || current.generation !== generation) return false;
    this.rows.set(scheduleId, { ...current, ...patch });
    return true;
  }

  async deleteForSchedule(scheduleId: string): Promise<void> {
    this.rows.delete(scheduleId);
  }

  async list(): Promise<ResidentLease[]> {
    return [...this.rows.values()];
  }
}

function schedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sched-1',
    name: 'demo',
    status: 'active',
    lifecycle: 'resident',
    executionMode: 'script',
    scriptConfig: { command: 'node demo.js', capabilities: [], timeoutMs: 30_000 },
    workingDir: process.cwd(),
    residentConfig: {
      heartbeatIntervalMs: 1_000,
      heartbeatTimeoutMs: 5_000,
      startTimeoutMs: 1_000,
      eventHardCapMs: 5_000,
      stopGraceMs: 1_000,
      maxRestartsPerHour: 5,
      breakerCooldownMs: 10_000,
      memoryLimitMb: 256,
    },
    ...overrides,
  } as unknown as Schedule;
}

function fakeExecutor(events: {
  onOptions(options: ResidentExecutorOptions): void;
  sendEvent?: (seq: number) => Promise<unknown>;
  exitOnStop?: boolean;
}) {
  let options!: ResidentExecutorOptions;
  let exited = false;
  const executor = {
    pid: 4242,
    startedAt: Date.now(),
    hasExited: false,
    lastActiveAtValue: Date.now(),
    stderrTail: '',
    appendRestartMarker: () => {},
    updateScheduleName: () => {},
    start: () => {
      options = (executor as unknown as { options: ResidentExecutorOptions }).options;
      queueMicrotask(() => options.onReady({ type: 'ready', protocol: 'cindy-script/1', lifecycle: 'resident', heartbeatIntervalMs: 1_000 }));
    },
    sendEvent: async (seq: number) => {
      if (events.sendEvent) return events.sendEvent(seq);
      return { type: 'event_result', protocol: 'cindy-script/1', seq, ok: true, summary: 'done' };
    },
    sendCancel: () => {},
    abandonEvent: () => {},
    sendStop: () => {
      if (events.exitOnStop === false) return;
      setTimeout(() => {
        exited = true;
        executor.hasExited = true;
        options.onExit({ code: 0, signal: null });
      }, 5);
    },
    finishLifecycle: () => {},
    kill: () => {
      exited = true;
      executor.hasExited = true;
      options.onExit({ code: null, signal: 'SIGKILL' });
    },
    waitForExit: async (timeoutMs: number) => {
      if (exited) return { code: 0, signal: null };
      await new Promise(resolve => setTimeout(resolve, Math.min(10, timeoutMs)));
      return exited ? { code: 0, signal: null } : null;
    },
    options,
  };
  return {
    executor: executor as unknown as ResidentScriptExecutor,
    setOptions: (value: ResidentExecutorOptions) => {
      options = value;
      (executor as unknown as { options: ResidentExecutorOptions }).options = value;
    },
  };
}

describe('ResidentSupervisor', () => {
  it('checks admission before every generation, including cold delivery and explicit restart', async () => {
    const leaseStore = new MemoryLeaseStore();
    let eligible = false;
    let created = 0;
    const admitGeneration = vi.fn(async () => eligible ? null : { sessionId: '', skipped: true, resultText: 'owner unavailable' });
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      admitGeneration,
      createExecutor: options => {
        created++;
        const fake = fakeExecutor({ onOptions: () => {} });
        fake.setOptions(options);
        return fake.executor;
      },
    });
    const input = schedule();
    const signal = new AbortController().signal;
    const ctx = { runId: 'run', firedAt: Date.now(), signal };
    try {
      await expect(supervisor.deliver(input, ctx)).resolves.toMatchObject({ skipped: true, resultText: 'owner unavailable' });
      expect(leaseStore.rows.size).toBe(0);
      expect(created).toBe(0);
      eligible = true;
      await expect(supervisor.deliver(input, ctx)).resolves.toMatchObject({ resultText: 'done' });
      expect(created).toBe(1);
      await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal });
      await expect(supervisor.deliver(input, ctx)).resolves.toMatchObject({ resultText: 'done' });
      expect(admitGeneration).toHaveBeenCalledTimes(2);
      eligible = false;
      await expect(supervisor.restart(input)).rejects.toThrow('owner unavailable');
      expect(admitGeneration).toHaveBeenCalledTimes(3);
      expect(created).toBe(1);
      expect(leaseStore.rows.get(input.id)?.generation).toBe(1);
    } finally {
      await supervisor.shutdown(2_000);
    }
  });

  it('starts an executor, reports ready, and records the lease generation', async () => {
    const leaseStore = new MemoryLeaseStore();
    const pending: ReturnType<typeof fakeExecutor>[] = [];
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      createExecutor: options => {
        const fake = fakeExecutor({ onOptions: () => {}, exitOnStop: true });
        fake.setOptions(options);
        pending.push(fake);
        return fake.executor;
      },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: new AbortController().signal });
    expect(supervisor.statusFor(input.id).state).toBe('ready');
    expect(leaseStore.rows.get(input.id)?.generation).toBe(1);
    const status = supervisor.statusFor(input.id);
    expect(status).toMatchObject({ state: 'ready', pid: 4242, restartCount: 0, lastError: null });
    expect(status.startedAt).toEqual(expect.any(Number));

    const options = (pending[0]!.executor as unknown as { options: ResidentExecutorOptions }).options;
    options.onHeartbeat({ type: 'heartbeat', protocol: 'cindy-script/1', memoryBytes: 48 * 1024 * 1024 });
    expect(supervisor.statusFor(input.id).memoryMb).toBeCloseTo(48, 1);

    await supervisor.release({ schedule: input, signal: new AbortController().signal });
    expect(supervisor.statusFor(input.id).state).toBe('stopped');
  });

  it('delivers an event and maps the reply to a fire result', async () => {
    const leaseStore = new MemoryLeaseStore();
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      createExecutor: options => {
        const fake = fakeExecutor({ onOptions: () => {}, exitOnStop: true });
        fake.setOptions(options);
        return fake.executor;
      },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: new AbortController().signal });
    const result = await supervisor.deliver(input, {
      runId: 'run-1',
      firedAt: Date.now(),
      timed: true,
      signal: new AbortController().signal,
    });
    expect(result.sessionId).toBe('');
    expect(result.resultText).toBe('done');
    expect(supervisor.statusFor(input.id).state).toBe('ready');
  });

  it('backs off exponentially with a 5 minute ceiling', () => {
    expect(backoffDelayMs(1, () => 0)).toBe(1_000);
    expect(backoffDelayMs(2, () => 0)).toBe(2_000);
    expect(backoffDelayMs(3, () => 0)).toBe(4_000);
    expect(backoffDelayMs(30, () => 0)).toBe(300_000);
    const jittered = backoffDelayMs(1, () => 1);
    expect(jittered).toBeGreaterThanOrEqual(1_000);
    expect(jittered).toBeLessThanOrEqual(1_200);
  });

  it('fails an event at the hard cap and kills an executor that never answers cancel', async () => {
    const leaseStore = new MemoryLeaseStore();
    let killed = 0;
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      createExecutor: options => {
        const fake = fakeExecutor({ onOptions: () => {}, exitOnStop: true, sendEvent: () => new Promise(() => {}) });
        fake.setOptions(options);
        const originalKill = fake.executor.kill;
        fake.executor.kill = () => {
          killed += 1;
          originalKill();
        };
        return fake.executor;
      },
    });
    const input = schedule({ residentConfig: { ...schedule().residentConfig!, eventHardCapMs: 30, stopGraceMs: 30 } });
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: new AbortController().signal });
    await expect(
      supervisor.deliver(input, { runId: 'run-cap', firedAt: Date.now(), timed: true, signal: new AbortController().signal }),
    ).rejects.toThrow('30ms 上限');
    expect(killed).toBe(1);
  });

  it('responds to an aborted wait by cancelling the event and returning to ready', async () => {
    const leaseStore = new MemoryLeaseStore();
    let cancels = 0;
    const generations: ResidentExecutorOptions[] = [];
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async ({ generation }) => generation,
      createExecutor: options => {
        generations.push(options);
        const fake = fakeExecutor({ onOptions: () => {}, exitOnStop: true, sendEvent: () => new Promise(() => {}) });
        fake.setOptions(options);
        fake.executor.sendCancel = () => {
          cancels += 1;
        };
        return fake.executor;
      },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: new AbortController().signal });
    const controller = new AbortController();
    const pending = supervisor.deliver(input, { runId: 'run-abort', firedAt: Date.now(), timed: true, signal: controller.signal });
    await new Promise(resolve => setTimeout(resolve, 0));
    controller.abort();
    await expect(pending).rejects.toThrow('aborted');
    expect(cancels).toBe(1);
    expect(supervisor.statusFor(input.id).state).toBe('ready');
    await supervisor.restart(input);
    await expect(generations[1].handleCall('state.get', {})).resolves.toBe(2);
    await expect(generations[0].handleCall('state.get', {})).rejects.toMatchObject({ code: 'STALE_GENERATION' });
  });

  it('starts a fresh executor after release so a resumed schedule is not stuck stopping', async () => {
    const leaseStore = new MemoryLeaseStore();
    let created = 0;
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      createExecutor: options => {
        created += 1;
        const fake = fakeExecutor({ onOptions: () => {}, exitOnStop: true });
        fake.setOptions(options);
        return fake.executor;
      },
    });
    const input = schedule();
    const ensure = () => supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: new AbortController().signal });
    await ensure();
    await supervisor.release({ schedule: input, signal: new AbortController().signal });
    expect(supervisor.statusFor(input.id).state).toBe('stopped');
    await ensure();
    expect(created).toBe(2);
    expect(supervisor.statusFor(input.id).state).toBe('ready');
  });

  it('reports unknown for schedules it has never supervised', () => {
    const supervisor = new ResidentSupervisor({ leaseStore: new MemoryLeaseStore(), callCapability: async () => null });
    expect(supervisor.statusFor('missing')).toMatchObject({ state: 'unknown', startedAt: null, restartCount: 0, lastError: null });
    expect(supervisor.stderrTailFor('missing')).toBeNull();
  });

  it('opens a hard circuit when the script exits before ready', async () => {
    const leaseStore = new MemoryLeaseStore();
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      createExecutor: options => {
        const fake = fakeExecutor({ onOptions: () => {}, exitOnStop: true });
        fake.setOptions(options);
        queueMicrotask(() => options.onExit({ code: 1, signal: null }));
        return fake.executor;
      },
    });
    const input = schedule();
    await expect(
      supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: new AbortController().signal }),
    ).rejects.toBeTruthy();
    expect(supervisor.statusFor(input.id).state).toBe('circuit_open');
    await expect(
      supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: 'RESIDENT_CIRCUIT_OPEN' });
  });
});

describe('ResidentSupervisor after a Desktop restart', () => {
  const boot = async () => 'same-boot';

  async function restartedDesktop(options: { pidAlive: (pid: number) => boolean }) {
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT)');
    const orphan = {
      scheduleId: 'sched-1', generation: 3, state: 'ready', pid: 4242, startedAt: 1_000, lastActiveAt: 1_000,
      restartCount: 0, restartTimestamps: [], lastError: null, updatedAt: 1_000, bootIdentity: 'same-boot',
    };
    sqlite.prepare('INSERT INTO schedules VALUES (?, ?)').run('sched-1', JSON.stringify(orphan));
    const leaseStore = new DrizzleResidentLeaseStore(() => drizzle(sqlite, { schema }), boot, options.pidAlive);
    const created: number[] = [];
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      admitGeneration: async () => null,
      createExecutor: deps => {
        created.push(1);
        const fake = fakeExecutor({ onOptions: () => {} });
        fake.setOptions(deps);
        return fake.executor;
      },
    });
    return { sqlite, leaseStore, created, supervisor };
  }

  async function persisted(sqlite: Database.Database) {
    return JSON.parse((sqlite.prepare('SELECT resident_lease FROM schedules').get() as { resident_lease: string }).resident_lease);
  }

  it('rebuilds an executor whose previous process died with the old Desktop', async () => {
    const { sqlite, created, supervisor } = await restartedDesktop({ pidAlive: () => false });
    const input = schedule();
    try {
      await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: new AbortController().signal });
      expect(created).toHaveLength(1);
      expect(await persisted(sqlite)).toMatchObject({ generation: 4 });
      expect((await persisted(sqlite)).state).not.toBe('stopped');
    } finally {
      await supervisor.shutdown(2_000);
      sqlite.close();
    }
  });

  it('lets pause release a lease left behind by a dead process instead of locking the schedule', async () => {
    const { sqlite, supervisor } = await restartedDesktop({ pidAlive: () => false });
    const input = schedule();
    try {
      await expect(supervisor.release({ schedule: input, signal: new AbortController().signal })).resolves.toBeUndefined();
      expect(await persisted(sqlite)).toMatchObject({ state: 'stopped', pid: null });
    } finally {
      await supervisor.shutdown(2_000);
      sqlite.close();
    }
  });

  it('still refuses to take over a lease whose process is alive in the same boot', async () => {
    const { sqlite, created, supervisor } = await restartedDesktop({ pidAlive: () => true });
    const input = schedule();
    try {
      await expect(
        supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: new AbortController().signal }),
      ).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
      expect(created).toHaveLength(0);
      expect(await persisted(sqlite)).toMatchObject({ state: 'ready', pid: 4242, generation: 3 });
    } finally {
      await supervisor.shutdown(2_000);
      sqlite.close();
    }
  });
});
