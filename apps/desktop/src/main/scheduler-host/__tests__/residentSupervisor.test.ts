import { describe, expect, it, vi } from 'vitest';

import type { Schedule, ScheduleResidentConfig } from '@cindy/maker-scheduler';

import type { ResidentLease, ResidentLeaseStore } from '../resident-lease-store';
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

  it('shuts down after a confirmed stop and subsequent schedule deletion', async () => {
    const leaseStore = new MemoryLeaseStore();
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      createExecutor: options => {
        const fake = fakeExecutor({ onOptions: () => {} });
        fake.setOptions(options);
        return fake.executor;
      },
    });
    const input = schedule();
    const signal = new AbortController().signal;
    try {
      await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal });
      await supervisor.release({ schedule: input, signal });
      expect(leaseStore.rows.get(input.id)).toMatchObject({ state: 'stopped', pid: null, startedAt: null });
      await leaseStore.deleteForSchedule(input.id);
      const update = vi.spyOn(leaseStore, 'update');
      await expect(supervisor.shutdown(2_000)).resolves.toBeUndefined();
      expect(update).not.toHaveBeenCalled();
    } finally {
      supervisor.dispose();
    }
  });

  it('requires a new stop confirmation after the same schedule id and generation are reused', async () => {
    const leaseStore = new MemoryLeaseStore();
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      createExecutor: options => {
        const fake = fakeExecutor({ onOptions: () => {} });
        fake.setOptions(options);
        return fake.executor;
      },
    });
    const input = schedule();
    const signal = new AbortController().signal;
    const ensure = () => supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal });
    try {
      await ensure();
      await supervisor.release({ schedule: input, signal });
      await leaseStore.deleteForSchedule(input.id);
      await ensure();
      expect(leaseStore.rows.get(input.id)?.generation).toBe(1);
      const update = leaseStore.update.bind(leaseStore);
      vi.spyOn(leaseStore, 'update').mockImplementation(async (id, generation, patch) => {
        if (patch.state === 'stopped') throw new Error('release unavailable');
        return update(id, generation, patch);
      });
      await expect(supervisor.release({ schedule: input, signal })).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
      await leaseStore.deleteForSchedule(input.id);
      await expect(supervisor.shutdown(2_000)).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    } finally {
      supervisor.dispose();
    }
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
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      createExecutor: options => {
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
