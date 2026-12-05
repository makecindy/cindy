import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Schedule, ScheduleResidentConfig } from '@cindy/maker-scheduler';

import type { ResidentLease, ResidentLeaseStore } from '../resident-lease-store';
import { ResidentSupervisor } from '../resident-supervisor';
import { QUIT_RESWEEP_BUDGET_MS } from '../../quit-budget';
import type { ResidentExecutorOptions, ResidentScriptExecutor } from '../resident-script-runner';

class MemoryLeaseStore implements ResidentLeaseStore {
  readonly rows = new Map<string, ResidentLease>();

  async read(scheduleId: string): Promise<ResidentLease | null> {
    return this.rows.get(scheduleId) ?? null;
  }

  async takeover(scheduleId: string, now: number): Promise<ResidentLease | null> {
    const current = this.rows.get(scheduleId);
    const next: ResidentLease = {
      scheduleId,
      generation: (current?.generation ?? 0) + 1,
      state: 'starting',
      pid: null,
      startedAt: null,
      lastActiveAt: now,
      restartCount: current?.restartCount ?? 0,
      restartTimestamps: current?.restartTimestamps ?? [],
      lastError: null,
      updatedAt: now,
    };
    this.rows.set(scheduleId, next);
    return next;
  }

  async update(scheduleId: string, generation: number, patch: Partial<ResidentLease>): Promise<boolean> {
    const current = this.rows.get(scheduleId);
    if (!current || current.generation !== generation) return false;
    this.rows.set(scheduleId, { ...current, ...patch, updatedAt: Date.now() });
    return true;
  }

  async deleteForSchedule(scheduleId: string): Promise<void> {
    this.rows.delete(scheduleId);
  }

  async list(): Promise<ResidentLease[]> {
    return [...this.rows.values()];
  }
}

function config(overrides: Partial<Required<ScheduleResidentConfig>> = {}): Required<ScheduleResidentConfig> {
  return {
    heartbeatIntervalMs: 1_000,
    heartbeatTimeoutMs: 2_000,
    startTimeoutMs: 1_000,
    eventHardCapMs: 5_000,
    stopGraceMs: 1_000,
    maxRestartsPerHour: 5,
    breakerCooldownMs: 10_000,
    memoryLimitMb: 256,
    ...overrides,
  };
}

function schedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sched-lifecycle',
    name: 'demo',
    status: 'active',
    lifecycle: 'resident',
    executionMode: 'script',
    scriptConfig: { command: 'node demo.js', capabilities: [], timeoutMs: 30_000 },
    workingDir: process.cwd(),
    residentConfig: config(),
    ...overrides,
  } as unknown as Schedule;
}

type FakeOptions = {
  exitOnStop?: boolean;
  ready?: boolean;
  sendEvent?: (seq: number) => Promise<unknown>;
};

function makeFake(events: FakeOptions = {}) {
  let options!: ResidentExecutorOptions;
  let exited = false;
  const state = {
    stopCalls: 0,
    killCalls: 0,
    abandonCalls: [] as number[],
  };
  const executor = {
    pid: 7_000 + Math.floor(Math.random() * 1_000),
    startedAt: Date.now(),
    hasExited: false,
    lastActiveAtValue: Date.now(),
    stderrTail: '',
    appendRestartMarker: () => {},
    start: () => {
      if (events.ready === false) return;
      queueMicrotask(() => options.onReady({ type: 'ready', protocol: 'cindy-script/1', lifecycle: 'resident', heartbeatIntervalMs: 1_000 }));
    },
    sendEvent: (seq: number) =>
      events.sendEvent?.(seq) ??
      Promise.resolve({ type: 'event_result', protocol: 'cindy-script/1', seq, ok: true, summary: 'ok' }),
    sendCancel: () => {},
    abandonEvent: (seq: number) => state.abandonCalls.push(seq),
    sendStop: () => {
      state.stopCalls += 1;
      if (events.exitOnStop === false) return;
      setTimeout(() => {
        exited = true;
        executor.hasExited = true;
        options.onExit({ code: 0, signal: null });
      }, 5);
    },
    finishLifecycle: () => {},
    kill: () => {
      state.killCalls += 1;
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
    state,
  };
}

function harness(options: {
  fake?: FakeOptions;
  supervisor?: Partial<ConstructorParameters<typeof ResidentSupervisor>[0]>;
} = {}) {
  const leaseStore = new MemoryLeaseStore();
  const fakes: ReturnType<typeof makeFake>[] = [];
  const supervisor = new ResidentSupervisor({
    leaseStore,
    callCapability: async () => null,
    createExecutor: executorOptions => {
      const fake = makeFake(options.fake);
      fake.setOptions(executorOptions);
      fakes.push(fake);
      return fake.executor;
    },
    ...options.supervisor,
  });
  return { supervisor, leaseStore, fakes };
}

const signal = () => new AbortController().signal;

describe('ResidentSupervisor lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] });
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('kills a silent executor after the heartbeat timeout and restarts it with a lease bump', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { ready: true } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    expect(fakes).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(supervisor.statusFor(input.id).state).toBe('backoff');
    expect(leaseStore.rows.get(input.id)?.state).toBe('backoff');
    expect(leaseStore.rows.get(input.id)?.restartCount).toBe(1);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(fakes).toHaveLength(2);
    expect(supervisor.statusFor(input.id).state).toBe('ready');
    expect(leaseStore.rows.get(input.id)?.generation).toBe(2);
  });

  it('fails an executor that never becomes ready within the start timeout', async () => {
    const { supervisor, fakes } = harness({ fake: { ready: false } });
    const input = schedule();
    const started = supervisor.ensure({
      schedule: input,
      config: input.residentConfig as Required<ScheduleResidentConfig>,
      signal: signal(),
    });
    const outcome = started.then(
      () => null,
      error => error as Error,
    );
    await vi.advanceTimersByTimeAsync(1_100);
    expect((await outcome)?.message).toMatch(/启动超时|未发出 ready/);
    expect(fakes[0]!.state.killCalls).toBe(1);
  });

  it('keeps a long event alive while heartbeats keep arriving', async () => {
    let releaseEvent!: (frame: unknown) => void;
    const { supervisor, fakes } = harness({
      fake: {
        ready: true,
        sendEvent: () => new Promise(resolve => {
          releaseEvent = resolve;
        }),
      },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const pending = supervisor.deliver(input, { runId: 'run-long', firedAt: Date.now(), timed: true, signal: signal() });
    await vi.advanceTimersByTimeAsync(0);

    const options = (fakes[0]!.executor as unknown as { options: ResidentExecutorOptions }).options;
    await vi.advanceTimersByTimeAsync(1_000);
    options.onHeartbeat({ type: 'heartbeat', protocol: 'cindy-script/1', memoryBytes: 16 * 1024 * 1024 });
    await vi.advanceTimersByTimeAsync(1_500);
    options.onHeartbeat({ type: 'heartbeat', protocol: 'cindy-script/1', memoryBytes: 16 * 1024 * 1024 });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fakes[0]!.state.killCalls).toBe(0);

    releaseEvent({ type: 'event_result', protocol: 'cindy-script/1', seq: 1, ok: true, summary: 'late done' });
    await expect(pending).resolves.toMatchObject({ resultText: 'late done' });
    expect(supervisor.statusFor(input.id).state).toBe('ready');
  });

  it('aligns liveness after a suspend gap instead of treating it as a missed heartbeat', async () => {
    const { supervisor, fakes } = harness({ fake: { ready: true } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });

    vi.setSystemTime(Date.now() + 35_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fakes[0]!.state.killCalls).toBe(0);
    expect(supervisor.statusFor(input.id).state).toBe('ready');
  });

  it('kills the executor after three consecutive memory samples above the limit', async () => {
    const { supervisor, fakes, leaseStore } = harness({
      fake: { ready: true },
      supervisor: { sampleMemoryMb: async () => 300 },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });

    await vi.advanceTimersByTimeAsync(16_000);
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(leaseStore.rows.get(input.id)?.restartCount).toBeGreaterThanOrEqual(1);
  });

  it('treats complete as task done: expires the schedule and never restarts', async () => {
    const expired: string[] = [];
    const { supervisor, fakes } = harness({
      fake: { ready: true },
      supervisor: {
        expireSchedule: (_schedule, reason) => {
          expired.push(reason);
        },
      },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });

    const options = (fakes[0]!.executor as unknown as { options: ResidentExecutorOptions }).options;
    options.onComplete({ type: 'complete', protocol: 'cindy-script/1', resultText: '任务完成' });

    expect(expired).toEqual(['任务完成']);
    expect(supervisor.statusFor(input.id).state).toBe('completed');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fakes).toHaveLength(1);
  });

  it('stops itself when a newer generation took over the lease', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { ready: true } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const row = leaseStore.rows.get(input.id)!;
    leaseStore.rows.set(input.id, { ...row, generation: row.generation + 1 });

    await vi.advanceTimersByTimeAsync(1_500);
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(supervisor.statusFor(input.id).state).toBe('stopped');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fakes).toHaveLength(1);
  });

  it('opens the breaker at the restart budget, then tries once after the cooldown', async () => {
    const { supervisor, leaseStore, fakes } = harness({
      fake: { ready: true },
      supervisor: { sampleMemoryMb: async () => null },
    });
    const input = schedule({ residentConfig: config({ maxRestartsPerHour: 1, heartbeatTimeoutMs: 60_000 }) });
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });

    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fakes).toHaveLength(2);
    fakes[1]!.executor.kill();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(supervisor.statusFor(input.id).state).toBe('circuit_open');
    expect(supervisor.statusFor(input.id).lastError).toContain('退出');

    await vi.advanceTimersByTimeAsync(12_000);
    expect(fakes).toHaveLength(3);
    expect(supervisor.statusFor(input.id).state).toBe('ready');
    expect(leaseStore.rows.get(input.id)?.restartCount).toBe(0);
  });

  it('notifies on circuit open and restarts manually without waiting for cooldown', async () => {
    const notified: string[] = [];
    const { supervisor, fakes, leaseStore } = harness({
      fake: { ready: true },
      supervisor: {
        sampleMemoryMb: async () => null,
        notify: ({ kind, reason }) => {
          notified.push(`${kind}:${reason}`);
        },
      },
    });
    const input = schedule({ residentConfig: config({ maxRestartsPerHour: 0, heartbeatTimeoutMs: 60_000 }) });
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(supervisor.statusFor(input.id).state).toBe('circuit_open');
    expect(notified.some(entry => entry.startsWith('circuit_open:'))).toBe(true);

    await supervisor.restart(input);
    expect(fakes).toHaveLength(2);
    expect(supervisor.statusFor(input.id).state).toBe('ready');
  });

  it('lets only the newer generation survive a concurrent takeover', async () => {
    const leaseStore = new MemoryLeaseStore();
    const fakes: ReturnType<typeof makeFake>[] = [];
    const createSupervisor = () =>
      new ResidentSupervisor({
        leaseStore,
        callCapability: async () => null,
        createExecutor: options => {
          const fake = makeFake({ ready: true });
          fake.setOptions(options);
          fakes.push(fake);
          return fake.executor;
        },
      });
    const first = createSupervisor();
    const second = createSupervisor();
    const input = schedule();
    await first.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    await second.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    expect(leaseStore.rows.get(input.id)?.generation).toBe(2);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(first.statusFor(input.id).state).toBe('stopped');
    expect(second.statusFor(input.id).state).toBe('ready');
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(fakes[1]!.state.killCalls).toBe(0);
  });

  it('ignores frames and capability calls from a superseded executor channel', async () => {
    const { supervisor, fakes } = harness();
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const stale = fakes[0]!.executor as unknown as { options: ResidentExecutorOptions };
    const inst = (supervisor as unknown as { instances: Map<string, { executor: unknown; lastActivityAt: number }> }).instances.get(input.id)!;
    const replacement = makeFake({ ready: true });
    replacement.setOptions(stale.options);
    inst.executor = replacement.executor;
    const before = inst.lastActivityAt;

    stale.options.onHeartbeat({
      type: 'heartbeat',
      protocol: 'cindy-script/1',
      memoryBytes: 64 * 1024 * 1024,
    });
    await expect(stale.options.handleCall('state.get', { key: 'x' })).rejects.toThrow('代次已失效');
    expect(inst.lastActivityAt).toBe(before);
  });

  it('cleans up an orphan only after verifying pid start time', async () => {
    const warn = vi.fn();
    const { supervisor, leaseStore } = harness({ supervisor: { logger: { warn } } });
    leaseStore.rows.set('sched-lifecycle', {
      scheduleId: 'sched-lifecycle',
      generation: 3,
      state: 'ready',
      pid: 9_999,
      startedAt: 5_000_000,
      lastActiveAt: 5_000_000,
      restartCount: 0,
      restartTimestamps: [],
      lastError: null,
      updatedAt: 5_000_000,
    });
    const killed: number[] = [];
    const deps = supervisor as unknown as { deps: Record<string, unknown> };
    deps.deps.isPidAlive = () => true;
    deps.deps.readProcessStartTime = async () => 1_000;
    deps.deps.killProcessTree = (pid: number) => killed.push(pid);

    expect(await supervisor.sweepOrphans()).toBe(0);
    expect(killed).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      '[resident-supervisor] orphan sweep skipped: process identity unverified',
      expect.objectContaining({ pid: 9_999 }),
    );

    deps.deps.readProcessStartTime = async () => 5_000_100;
    expect(await supervisor.sweepOrphans()).toBe(1);
    expect(killed).toEqual([9_999]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(leaseStore.rows.get('sched-lifecycle')?.state).toBe('stopped');
  });

  it('force-kills executors during quit within the shared resweep budget', async () => {
    const { supervisor, fakes } = harness({ fake: { ready: true, exitOnStop: false } });
    const input = schedule({ residentConfig: config({ stopGraceMs: 60_000 }) });
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const started = Date.now();
    const quitting = supervisor.shutdown(QUIT_RESWEEP_BUDGET_MS);
    await vi.advanceTimersByTimeAsync(QUIT_RESWEEP_BUDGET_MS + 50);
    await quitting;
    expect(Date.now() - started).toBeLessThanOrEqual(QUIT_RESWEEP_BUDGET_MS + 50);
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(supervisor.statusFor(input.id).state).toBe('stopped');
  });

  it('uses the stop grace and force-kills when the script ignores stop', async () => {
    const { supervisor, fakes } = harness({ fake: { ready: true, exitOnStop: false } });
    const input = schedule({ residentConfig: config({ stopGraceMs: 100 }) });
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const started = Date.now();
    const released = supervisor.release({ schedule: input, signal: signal() });
    await vi.advanceTimersByTimeAsync(2_000);
    await released;
    expect(Date.now() - started).toBeLessThanOrEqual(2_500);
    expect(fakes[0]!.state.stopCalls).toBe(1);
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(supervisor.statusFor(input.id).state).toBe('stopped');
  });
});
