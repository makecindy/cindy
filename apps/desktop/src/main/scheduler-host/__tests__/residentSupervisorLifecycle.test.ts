import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Schedule, ScheduleResidentConfig } from '@cindy/maker-scheduler';

import type { WorktreeRuntimeLease } from '../../worktree/runtimeLeases';
import { canTakeoverLease, type ResidentLease, type ResidentLeaseStore } from '../resident-lease-store';
import { ResidentSupervisor, sumProcessTreeKb, type ResidentWorktreeLeasePort } from '../resident-supervisor';
import { SchedulerScriptCapabilityBroker } from '../script-capability-broker';
import { SCRIPT_RESULT_CAP } from '../script-protocol';
import { QUIT_RESWEEP_BUDGET_MS } from '../resident-supervisor';
import type { ResidentExecutorOptions, ResidentScriptExecutor } from '../resident-script-runner';

class MemoryLeaseStore implements ResidentLeaseStore {
  readonly rows = new Map<string, ResidentLease>();

  async read(scheduleId: string): Promise<ResidentLease | null> {
    return this.rows.get(scheduleId) ?? null;
  }

  async takeover(scheduleId: string, _now: number): Promise<ResidentLease | null> {
    const current = this.rows.get(scheduleId);
    if (current && !canTakeoverLease(current)) return null;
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
  exitOnKill?: boolean;
  ready?: boolean;
  exitOnStart?: boolean;
  readyAfterMs?: number;
  exitAfterReadyMs?: number;
  sendEvent?: (seq: number) => Promise<unknown>;
  dropped?: number;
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
    hasTerminated: false,
    lastActiveAtValue: Date.now(),
    stderrTail: '',
    stderrDroppedCount: events.dropped ?? 0,
    appendRestartMarker: () => {},
    updateScheduleName: () => {},
    start: () => {
      if (events.exitOnStart) {
        queueMicrotask(() => {
          exited = true;
          executor.hasExited = true;
          options.onExit({ code: 1, signal: null });
        });
        return;
      }
      if (events.ready === false) return;
      const ready = () => options.onReady({ type: 'ready', protocol: 'cindy-script/1', lifecycle: 'resident', heartbeatIntervalMs: 1_000 });
      if (events.readyAfterMs !== undefined) setTimeout(ready, events.readyAfterMs);
      else queueMicrotask(ready);
      if (events.exitAfterReadyMs !== undefined) {
        setTimeout(() => {
          if (exited) return;
          exited = true;
          executor.hasExited = true;
          options.onExit({ code: 1, signal: null });
        }, (events.readyAfterMs ?? 0) + events.exitAfterReadyMs);
      }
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
      if (events.exitOnKill === false) return;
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
    terminate: () => {
      if (exited || executor.hasTerminated) return;
      executor.hasTerminated = true;
      options.onTerminated?.(new Error('process terminated'));
    },
    confirmExit: () => {
      if (exited) return;
      exited = true;
      executor.hasExited = true;
      options.onExit({ code: null, signal: 'SIGKILL' });
    },
    setOptions: (value: ResidentExecutorOptions) => {
      options = value;
      (executor as unknown as { options: ResidentExecutorOptions }).options = value;
    },
    state,
  };
}

function worktreeLeasePort() {
  const acquired: Array<{ scheduleId: string; workingDir: string; lease: WorktreeRuntimeLease }> = [];
  const children: Array<{ lease: WorktreeRuntimeLease; pid: number }> = [];
  const released: WorktreeRuntimeLease[] = [];
  return {
    acquired,
    children,
    released,
    port: {
      acquire: async (scheduleId: string, workingDir: string) => {
        const lease: WorktreeRuntimeLease = { file: `${scheduleId}.lease`, physicalPath: workingDir };
        acquired.push({ scheduleId, workingDir, lease });
        return lease;
      },
      recordChild: (lease: WorktreeRuntimeLease, pid: number) => { children.push({ lease, pid }); },
      release: async (lease: WorktreeRuntimeLease) => { released.push(lease); },
    } satisfies ResidentWorktreeLeasePort,
  };
}

function harness(options: {
  fake?: FakeOptions | ((generation: number) => FakeOptions);
  supervisor?: Partial<ConstructorParameters<typeof ResidentSupervisor>[0]>;
} = {}) {
  const leaseStore = new MemoryLeaseStore();
  const fakes: ReturnType<typeof makeFake>[] = [];
  const worktreeLeases = worktreeLeasePort();
  const supervisor = new ResidentSupervisor({
    leaseStore,
    callCapability: async () => null,
    worktreeLease: worktreeLeases.port,
    createExecutor: executorOptions => {
      const fake = makeFake(
        typeof options.fake === 'function' ? options.fake(fakes.length) : options.fake,
      );
      fake.setOptions(executorOptions);
      fakes.push(fake);
      return fake.executor;
    },
    ...options.supervisor,
  });
  return { supervisor, leaseStore, fakes, worktreeLeases };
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

  it('expires while admission is pending without starting a late executor', async () => {
    let resume!: () => void;
    let admissionSignal!: AbortSignal;
    const { supervisor, leaseStore, fakes } = harness({ supervisor: {
      admitGeneration: async (_schedule, signal) => {
        admissionSignal = signal;
        await new Promise<void>(resolve => { resume = resolve; });
        return null;
      },
    } });
    const input = schedule({ expireAt: Date.now() + 100 });
    const pending = supervisor.ensure({ schedule: input, config: config(), signal: signal() });
    const result = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(admissionSignal.aborted).toBe(true);
    resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes).toHaveLength(0);
    expect(await leaseStore.read(input.id)).toBeNull();
    supervisor.dispose();
  });

  it('releases a lease acquired after expiry without spawning', async () => {
    const { supervisor, leaseStore, fakes } = harness();
    const takeover = leaseStore.takeover.bind(leaseStore);
    let resume!: () => void;
    vi.spyOn(leaseStore, 'takeover').mockImplementation(async (id, now) => {
      await new Promise<void>(resolve => { resume = resolve; });
      return takeover(id, now);
    });
    const input = schedule({ expireAt: Date.now() + 100 });
    const pending = supervisor.ensure({ schedule: input, config: config(), signal: signal() });
    const result = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(100);
    await result;
    resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes).toHaveLength(0);
    expect(await leaseStore.read(input.id)).toMatchObject({ state: 'stopped', pid: null });
    supervisor.dispose();
  });

  it('kills a starting executor at expiry and releases its lease on confirmed exit', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { ready: false } });
    const input = schedule({ expireAt: Date.now() + 100 });
    const pending = supervisor.ensure({ schedule: input, config: config(), signal: signal() });
    const result = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(100);
    await result;
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(await leaseStore.read(input.id)).toMatchObject({ state: 'stopped', pid: null });
    supervisor.dispose();
  });

  it('retains the lease and blocks reuse when expiry cannot confirm executor exit', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { ready: false, exitOnKill: false } });
    const input = schedule({ expireAt: Date.now() + 100 });
    const request = { schedule: input, config: config(), signal: signal() };
    const result = expect(supervisor.ensure(request)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(canTakeoverLease((await leaseStore.read(input.id))!)).toBe(false);
    await expect(supervisor.ensure(request)).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    supervisor.dispose();
  });

  it('does not admit ready or capability calls when the startup lease write fails', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { exitOnKill: false } });
    const input = schedule();
    let rejectWrite!: (error: Error) => void;
    vi.spyOn(leaseStore, 'update').mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectWrite = reject; }));
    const request = { schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() };
    const first = supervisor.ensure(request);
    const failure = expect(first).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    await vi.advanceTimersByTimeAsync(0);
    const second = supervisor.ensure(request);
    const secondFailure = expect(second).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    await expect((fakes[0]!.executor as unknown as { options: ResidentExecutorOptions }).options.handleCall('test', {}))
      .rejects.toMatchObject({ code: 'RESIDENT_LEASE_UNCONFIRMED' });
    rejectWrite(new Error('database unavailable'));
    await Promise.all([failure, secondFailure]);
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(canTakeoverLease((await leaseStore.read(input.id))!)).toBe(false);
    const restarted = new ResidentSupervisor({ leaseStore, callCapability: async () => null, worktreeLease: worktreeLeasePort().port });
    await expect(restarted.ensure(request)).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    restarted.dispose();
    supervisor.dispose();
  });

  it('rejects ready when the clock crosses expiry during the lease write before timers run', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { exitOnKill: false } });
    const input = { ...schedule(), expireAt: Date.now() + 1000 };
    const update = leaseStore.update.bind(leaseStore);
    vi.spyOn(leaseStore, 'update').mockImplementation(async (id, generation, patch) => {
      if (patch.state === 'ready') vi.setSystemTime(input.expireAt);
      return update(id, generation, patch);
    });
    const request = supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const result = expect(request).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    await result;
    expect(supervisor.statusFor(input.id).state).not.toBe('ready');
    expect(fakes[0]!.state.killCalls).toBeGreaterThan(0);
    supervisor.dispose();
  });

  it.each(['success', 'failure', 'superseded'] as const)('publishes ready only after its lease write: %s', async outcome => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { exitOnKill: false } });
    const input = schedule();
    const update = leaseStore.update.bind(leaseStore);
    let finish!: () => void;
    vi.spyOn(leaseStore, 'update').mockImplementation(async (id, generation, patch) => {
      if (patch.state === 'ready') {
        await new Promise<void>(resolve => { finish = resolve; });
        if (outcome === 'failure') throw new Error('database unavailable');
        if (outcome === 'superseded') leaseStore.rows.set(id, { ...leaseStore.rows.get(id)!, generation: generation + 1 });
      }
      return update(id, generation, patch);
    });
    const request = supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const result = outcome === 'success' ? expect(request).resolves.toBeUndefined() : expect(request).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.statusFor(input.id).state).toBe('starting');
    await expect((fakes[0]!.executor as unknown as { options: ResidentExecutorOptions }).options.handleCall('test', {}))
      .rejects.toMatchObject({ code: 'RESIDENT_LEASE_UNCONFIRMED' });
    finish();
    await result;
    if (outcome === 'success') {
      expect(supervisor.statusFor(input.id).state).toBe('ready');
      expect((await leaseStore.read(input.id))?.state).toBe('ready');
    } else {
      expect(fakes[0]!.state.killCalls).toBeGreaterThan(0);
      expect(supervisor.statusFor(input.id).state).not.toBe('ready');
    }
    supervisor.dispose();
  });

  it.each(['success', 'failure', 'superseded'] as const)('publishes stopped only after its release write: %s', async outcome => {
    const { supervisor, leaseStore } = harness();
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const update = leaseStore.update.bind(leaseStore);
    let finish!: () => void;
    vi.spyOn(leaseStore, 'update').mockImplementation(async (id, generation, patch) => {
      if (patch.state === 'stopped') {
        await new Promise<void>(resolve => { finish = resolve; });
        if (outcome === 'failure') throw new Error('database unavailable');
        if (outcome === 'superseded') leaseStore.rows.set(id, { ...leaseStore.rows.get(id)!, generation: generation + 1 });
      }
      return update(id, generation, patch);
    });
    const release = supervisor.release({ schedule: input, signal: signal() });
    const result = outcome === 'success' ? expect(release).resolves.toBeUndefined() : expect(release).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    await vi.advanceTimersByTimeAsync(10);
    expect(supervisor.statusFor(input.id).state).toBe('stopping');
    finish();
    await result;
    expect(supervisor.statusFor(input.id).state).toBe(outcome === 'success' ? 'stopped' : 'stopping');
    supervisor.dispose();
  });

  it('waits for an in-flight release before starting the re-enabled generation', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { exitOnStop: false } });
    const input = schedule();
    const request = { schedule: input, config: config(), signal: signal() };
    await supervisor.ensure(request);
    const release = supervisor.release({ schedule: input, signal: signal() });
    const reenabled = supervisor.ensure(request);
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes).toHaveLength(1);
    expect(fakes[0]!.state.stopCalls).toBe(1);
    fakes[0]!.executor.kill();
    await Promise.all([release, reenabled]);
    expect(fakes).toHaveLength(2);
    expect(fakes[1]!.state.stopCalls).toBe(0);
    expect(fakes[1]!.state.killCalls).toBe(0);
    expect(await leaseStore.read(input.id)).toMatchObject({ generation: 2, state: 'ready' });
    supervisor.dispose();
  });

  it('aborts only the re-enable wait, not the in-flight release', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { exitOnStop: false, exitOnKill: false } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: config(), signal: signal() });
    const release = supervisor.release({ schedule: input, signal: signal() });
    const controller = new AbortController();
    const waiting = supervisor.ensure({ schedule: input, config: config(), signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(fakes).toHaveLength(1);
    expect(canTakeoverLease((await leaseStore.read(input.id))!)).toBe(false);
    const failure = expect(release).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    await vi.advanceTimersByTimeAsync(1_100);
    await failure;
    expect(canTakeoverLease((await leaseStore.read(input.id))!)).toBe(false);
    expect(fakes).toHaveLength(1);
    supervisor.dispose();
  });

  it('fails closed when the in-flight stop cannot confirm exit', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { exitOnStop: false, exitOnKill: false } });
    const input = schedule();
    const request = { schedule: input, config: config(), signal: signal() };
    await supervisor.ensure(request);
    const release = expect(supervisor.release({ schedule: input, signal: signal() })).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    const waiting = expect(supervisor.ensure(request)).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    await vi.advanceTimersByTimeAsync(1_100);
    await Promise.all([release, waiting]);
    expect(fakes).toHaveLength(1);
    expect(canTakeoverLease((await leaseStore.read(input.id))!)).toBe(false);
    supervisor.dispose();
  });

  it('does not restart when exit is confirmed but the stopped lease write fails', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { exitOnStop: false } });
    const input = schedule();
    const request = { schedule: input, config: config(), signal: signal() };
    await supervisor.ensure(request);
    const update = leaseStore.update.bind(leaseStore);
    vi.spyOn(leaseStore, 'update').mockImplementation(async (id, generation, patch) => {
      if (patch.state === 'stopped') throw new Error('database unavailable');
      return update(id, generation, patch);
    });
    const release = expect(supervisor.release({ schedule: input, signal: signal() })).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    const waiting = expect(supervisor.ensure(request)).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    fakes[0]!.executor.kill();
    await Promise.all([release, waiting]);
    expect(fakes).toHaveLength(1);
    expect(canTakeoverLease((await leaseStore.read(input.id))!)).toBe(false);
    supervisor.dispose();
  });

  it('publishes stopped after a failed release is retried by the watchdog', async () => {
    const { supervisor, leaseStore } = harness();
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const update = leaseStore.update.bind(leaseStore);
    let fail = true;
    vi.spyOn(leaseStore, 'update').mockImplementation(async (id, generation, patch) => {
      if (patch.state === 'stopped' && fail) throw new Error('database unavailable');
      return update(id, generation, patch);
    });
    const release = supervisor.release({ schedule: input, signal: signal() });
    const rejected = expect(release).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    await vi.advanceTimersByTimeAsync(10);
    await rejected;
    expect(supervisor.statusFor(input.id).state).toBe('stopping');
    fail = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(supervisor.statusFor(input.id).state).toBe('stopped');
    expect((await leaseStore.read(input.id))?.state).toBe('stopped');
    supervisor.dispose();
  });

  it('releases the lease when executor construction fails before startup', async () => {
    const leaseStore = new MemoryLeaseStore();
    const worktreeLeases = worktreeLeasePort();
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      worktreeLease: worktreeLeases.port,
      createExecutor: () => { throw new Error('construction failed'); },
    });
    const input = schedule();
    await expect(supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() }))
      .rejects.toThrow('construction failed');
    expect(canTakeoverLease((await leaseStore.read(input.id))!)).toBe(true);
    expect(worktreeLeases.released).toEqual([worktreeLeases.acquired[0]!.lease]);
    supervisor.dispose();
  });

  it('holds a worktree runtime lease for the resident process until it exits', async () => {
    const { supervisor, fakes, worktreeLeases } = harness();
    const input = schedule();
    const request = { schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() };
    await supervisor.ensure(request);
    expect(worktreeLeases.acquired).toEqual([{
      scheduleId: `resident:${input.id}:1`,
      workingDir: input.workingDir,
      lease: expect.objectContaining({ physicalPath: input.workingDir }),
    }]);
    expect(worktreeLeases.children).toEqual([{ lease: worktreeLeases.acquired[0]!.lease, pid: fakes[0]!.executor.pid }]);
    expect(worktreeLeases.released).toEqual([]);
    const released = supervisor.release({ schedule: input, signal: signal() });
    await vi.advanceTimersByTimeAsync(10);
    await released;
    expect(worktreeLeases.released).toEqual([worktreeLeases.acquired[0]!.lease]);
    supervisor.dispose();
  });

  it('keeps the worktree runtime lease while the resident process exit is unconfirmed', async () => {
    const { supervisor, fakes, worktreeLeases } = harness({ fake: { ready: false, exitOnKill: false } });
    const input = schedule();
    const request = { schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() };
    const starting = supervisor.ensure(request);
    const failed = expect(starting).rejects.toThrow('启动超时');
    await vi.advanceTimersByTimeAsync(1_100);
    await failed;
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(worktreeLeases.released).toEqual([]);
    fakes[0]!.confirmExit();
    await vi.advanceTimersByTimeAsync(0);
    expect(worktreeLeases.released).toEqual([worktreeLeases.acquired[0]!.lease]);
    supervisor.dispose();
  });

  it('does not spawn a resident process when its worktree runtime lease is unavailable', async () => {
    const leaseStore = new MemoryLeaseStore();
    const leased = worktreeLeasePort();
    let created = 0;
    const supervisor = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      worktreeLease: {
        ...leased.port,
        acquire: async () => { throw new Error('worktree resource is busy'); },
      },
      createExecutor: () => { created += 1; throw new Error('must not construct'); },
    });
    const input = schedule();
    await expect(supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() }))
      .rejects.toThrow('worktree resource is busy');
    expect(created).toBe(0);
    expect(await leaseStore.read(input.id)).toMatchObject({ state: 'stopped', pid: null });
    supervisor.dispose();
  });

  it('rejects startup waiters when the timeout kill cannot confirm exit', async () => {
    const { supervisor, fakes } = harness({ fake: { ready: false, exitOnKill: false } });
    const input = schedule();
    const request = { schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() };
    const starting = supervisor.ensure(request);
    const failed = expect(starting).rejects.toThrow('启动超时');
    await vi.advanceTimersByTimeAsync(1_100);
    await failed;
    expect(fakes[0]!.state.killCalls).toBe(1);
    await expect(supervisor.ensure(request)).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    expect(fakes).toHaveLength(1);
    supervisor.dispose();
  });

  it('bounds shutdown even if a lease write never settles', async () => {
    const { supervisor, leaseStore, fakes } = harness();
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    vi.spyOn(leaseStore, 'update').mockImplementation(() => new Promise(() => {}));
    const quitting = supervisor.shutdown(200);
    const failed = expect(quitting).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    await vi.advanceTimersByTimeAsync(200);
    await failed;
    expect(fakes[0]!.state.stopCalls).toBe(1);
    expect(fakes[0]!.executor.hasExited).toBe(true);
    supervisor.dispose();
  });

  it('rejects shutdown on a failed terminal lease write and permits retry without another process exit', async () => {
    const { supervisor, leaseStore, fakes } = harness();
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const update = leaseStore.update.bind(leaseStore);
    let writeBlocked = true;
    vi.spyOn(leaseStore, 'update').mockImplementation(async (id, generation, patch) => {
      if (writeBlocked && patch.pid === null && patch.startedAt === null) throw new Error('database busy');
      return update(id, generation, patch);
    });
    const failure = expect(supervisor.shutdown(2_000)).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    await vi.advanceTimersByTimeAsync(30);
    await failure;
    expect(fakes[0]!.executor.hasExited).toBe(true);
    expect(await leaseStore.takeover(input.id, Date.now())).toBeNull();

    writeBlocked = false;
    await supervisor.shutdown(2_000);
    expect(await leaseStore.read(input.id)).toMatchObject({ state: 'stopped', pid: null, startedAt: null });
    expect(await leaseStore.takeover(input.id, Date.now())).toMatchObject({ generation: 2 });
    expect(fakes[0]!.state.stopCalls).toBe(1);
  });

  it('retries a failed background lease release before starting the next generation', async () => {
    const { supervisor, leaseStore, fakes } = harness({ supervisor: { random: () => 0 } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const update = leaseStore.update.bind(leaseStore);
    let writeBlocked = true;
    vi.spyOn(leaseStore, 'update').mockImplementation(async (id, generation, patch) => {
      if (writeBlocked && patch.state === 'backoff') throw new Error('database busy');
      return update(id, generation, patch);
    });
    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(100);
    expect(await leaseStore.takeover(input.id, Date.now())).toBeNull();
    expect(fakes).toHaveLength(1);
    writeBlocked = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fakes).toHaveLength(2);
    expect(await leaseStore.read(input.id)).toMatchObject({ generation: 2, state: 'ready' });
    supervisor.dispose();
  });

  it('does not spawn after disposal during a pending takeover', async () => {
    const { supervisor, leaseStore, fakes } = harness();
    const input = schedule();
    let completeTakeover!: () => void;
    const takeover = leaseStore.takeover.bind(leaseStore);
    vi.spyOn(leaseStore, 'takeover').mockImplementation(async (id, now) => {
      await new Promise<void>(resolve => { completeTakeover = resolve; });
      return takeover(id, now);
    });
    const starting = supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const failed = expect(starting).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    expect(completeTakeover).toBeTypeOf('function');
    supervisor.dispose();
    completeTakeover();
    await failed;
    expect(fakes).toHaveLength(0);
    await expect(supervisor.restart(input)).rejects.toThrow('shutting down');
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

  it('rechecks admission before a backoff restart can take over a lease', async () => {
    let allowed = true;
    const admit = vi.fn(async () => allowed ? null : { sessionId: '', skipped: true, resultText: 'target moved' });
    const { supervisor, leaseStore, fakes } = harness({ supervisor: { admitGeneration: admit } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    expect(admit).toHaveBeenCalledTimes(1);
    allowed = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(supervisor.statusFor(input.id).state).toBe('backoff');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(admit).toHaveBeenCalledTimes(2);
    expect(fakes).toHaveLength(1);
    expect(leaseStore.rows.get(input.id)?.generation).toBe(1);
    expect(supervisor.statusFor(input.id).lastError).toBe('target moved');
    const restartCount = leaseStore.rows.get(input.id)?.restartCount;
    const restartTimestamps = leaseStore.rows.get(input.id)?.restartTimestamps;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(admit.mock.calls.length).toBeGreaterThan(2);
    expect(fakes).toHaveLength(1);
    expect(leaseStore.rows.get(input.id)).toMatchObject({ generation: 1, restartCount, restartTimestamps });
    expect(supervisor.statusFor(input.id).state).toBe('backoff');
    allowed = true;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fakes).toHaveLength(2);
    expect(leaseStore.rows.get(input.id)).toMatchObject({ generation: 2, restartCount, restartTimestamps });
    supervisor.dispose();
  });

  it('ignores a script self-reported memory reading when the host samples a leak', async () => {
    const sampled: number[] = [];
    const { supervisor, fakes } = harness({
      fake: { ready: true },
      supervisor: {
        sampleMemoryMb: async () => {
          sampled.push(Date.now());
          return 300;
        },
      },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    for (let i = 0; i < 30; i += 1) {
      const current = fakes[fakes.length - 1]!.executor as unknown as { options: ResidentExecutorOptions };
      current.options.onHeartbeat({ type: 'heartbeat', protocol: 'cindy-script/1', memoryBytes: 1024 * 1024 });
      await vi.advanceTimersByTimeAsync(1_000);
      if (fakes[0]!.state.killCalls > 0) break;
    }
    expect(sampled.length).toBeGreaterThanOrEqual(3);
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(supervisor.statusFor(input.id).state).toBe('backoff');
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
    await vi.advanceTimersByTimeAsync(1_000);
    expect(supervisor.statusFor(input.id).state).not.toBe('circuit_open');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fakes.length).toBe(2);
  });

  it('keeps backing off when a script readies and then crashes immediately', async () => {
    const { supervisor, fakes } = harness({ fake: { ready: true, exitAfterReadyMs: 50 } });
    const input = schedule({ residentConfig: config({ maxRestartsPerHour: 50, breakerCooldownMs: 600_000 }) });
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });

    await vi.advanceTimersByTimeAsync(20_000);
    const crashes = fakes.length;
    expect(crashes).toBeGreaterThanOrEqual(2);
    expect(crashes).toBeLessThanOrEqual(6);
  });

  it('does not count a slow start as a dead heartbeat after restart', async () => {
    const { supervisor, fakes } = harness({ fake: { readyAfterMs: 1_500 } });
    const input = schedule({
      residentConfig: config({ heartbeatTimeoutMs: 1_000, startTimeoutMs: 5_000 }),
    });
    const started = supervisor.ensure({
      schedule: input,
      config: input.residentConfig as Required<ScheduleResidentConfig>,
      signal: signal(),
    });
    await vi.advanceTimersByTimeAsync(1_600);
    await started;
    expect(fakes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fakes).toHaveLength(2);
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(fakes[1]!.state.killCalls).toBe(0);
    expect(supervisor.statusFor(input.id).state).toBe('ready');
  });

  it('keeps starting after an aborted ensure so the next caller can reuse it', async () => {
    const { supervisor, fakes } = harness({ fake: { readyAfterMs: 500 } });
    const input = schedule();
    const controller = new AbortController();
    const started = supervisor.ensure({
      schedule: input,
      config: input.residentConfig as Required<ScheduleResidentConfig>,
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await expect(started).rejects.toThrow(/aborted/);
    expect(fakes[0]!.state.stopCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(supervisor.statusFor(input.id).state).toBe('ready');
    await expect(supervisor.ensure({
      schedule: input,
      config: input.residentConfig as Required<ScheduleResidentConfig>,
      signal: signal(),
    })).resolves.toBeUndefined();
    expect(fakes).toHaveLength(1);
  });

  it('expires a concurrent ready waiter without cancelling the original startup', async () => {
    const { supervisor, fakes } = harness({ fake: { readyAfterMs: 500 } });
    const residentConfig = config({ eventHardCapMs: 100 });
    const input = schedule({ residentConfig });
    const request = { schedule: input, config: residentConfig, signal: signal() };
    const starting = supervisor.ensure(request);
    await vi.advanceTimersByTimeAsync(0);
    const waiting = supervisor.ensure(request);
    const expired = expect(waiting).rejects.toThrow('执行体未在 100ms 内就绪');
    await vi.advanceTimersByTimeAsync(100);
    await expired;
    expect(fakes[0]!.state.killCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(400);
    await expect(starting).resolves.toBeUndefined();
    expect(supervisor.statusFor(input.id).state).toBe('ready');
    expect(fakes).toHaveLength(1);
    supervisor.dispose();
  });

  it('still enforces the start deadline after the only caller cancels its wait', async () => {
    const { supervisor, fakes } = harness({ fake: { ready: false } });
    const input = schedule();
    const controller = new AbortController();
    const started = supervisor.ensure({
      schedule: input,
      config: input.residentConfig as Required<ScheduleResidentConfig>,
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await expect(started).rejects.toThrow(/aborted/);
    expect(fakes[0]!.state.killCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(1_100);
    expect(fakes[0]!.state.killCalls).toBe(1);
    expect(supervisor.statusFor(input.id).state).not.toBe('circuit_open');
  });

  it('does not send an event when release begins after ensure but before delivery resumes', async () => {
    const sendEvent = vi.fn();
    const { supervisor } = harness({ fake: { sendEvent } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const delivery = supervisor.deliver(input, { runId: 'race', firedAt: Date.now(), timed: true, signal: signal() });
    const rejected = expect(delivery).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    const release = supervisor.release({ schedule: input, signal: signal() });
    await rejected;
    expect(sendEvent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    await release;
    supervisor.dispose();
  });

  it.each(['result', 'abort', 'timeout'] as const)('does not restore ready after release during event %s', async outcome => {
    let respond!: (frame: unknown) => void;
    const { supervisor, fakes } = harness({ fake: { exitOnStop: false, sendEvent: () => new Promise(resolve => { respond = resolve; }) } });
    const input = schedule({ residentConfig: config({ eventHardCapMs: 100, stopGraceMs: 500 }) });
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const controller = new AbortController();
    const delivery = supervisor.deliver(input, { runId: 'race', firedAt: Date.now(), timed: true, signal: controller.signal });
    const result = outcome === 'result' ? expect(delivery).resolves.toMatchObject({ resultText: 'ok' }) : expect(delivery).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    const release = supervisor.release({ schedule: input, signal: signal() });
    expect(supervisor.statusFor(input.id).state).toBe('stopping');
    if (outcome === 'abort') controller.abort();
    if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(100);
    if (outcome !== 'abort') respond({ type: 'event_result', protocol: 'cindy-script/1', seq: 1, ok: true, summary: 'ok' });
    await result;
    expect(supervisor.statusFor(input.id).state).toBe('stopping');
    fakes[0]!.executor.kill();
    await release;
    supervisor.dispose();
  });

  it('cancels a broker call waiting for generation verification when release begins', async () => {
    let finishRead!: (lease: { generation: number }) => void;
    const registerCall = vi.fn();
    const broker = new SchedulerScriptCapabilityBroker({}, {
      residentLeaseStore: { read: () => new Promise<{ generation: number }>(resolve => { finishRead = resolve; }) },
      getGhostCardService: () => ({ registerCall, finalizeCall: vi.fn() }),
    } as never);
    const { supervisor, fakes } = harness({
      fake: { exitOnStop: false },
      supervisor: {
        callCapability: ({ schedule, generation, runId, signal, method, params }) =>
          broker.call({ method, params }, new Set(['jira.read']), { schedule, generation, runId, signal }),
        finalizeCapabilityCalls: runId => broker.finalizeActiveCalls(runId),
      },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const options = (fakes[0]!.executor as unknown as { options: ResidentExecutorOptions }).options;
    const call = options.handleCall('jira.get', { issue_key: 'DING-1' });
    const rejected = expect(call).rejects.toMatchObject({ code: 'EVENT_FINISHED' });
    const release = supervisor.release({ schedule: input, signal: signal() });
    finishRead({ generation: 1 });
    await rejected;
    expect(registerCall).not.toHaveBeenCalled();
    fakes[0]!.executor.kill();
    await release;
    supervisor.dispose();
  });

  it('finalizes in-flight capability grants as soon as release begins', async () => {
    const finalize = vi.fn();
    let finishCall!: () => void;
    let capabilitySignal!: AbortSignal;
    const { supervisor, fakes } = harness({
      fake: { exitOnStop: false },
      supervisor: { finalizeCapabilityCalls: finalize, callCapability: ({ signal }) => new Promise(resolve => { capabilitySignal = signal; finishCall = () => resolve(null); }) },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const options = (fakes[0]!.executor as unknown as { options: ResidentExecutorOptions }).options;
    const call = options.handleCall('test', {});
    const release = supervisor.release({ schedule: input, signal: signal() });
    expect(finalize).toHaveBeenCalledWith('resident:sched-lifecycle:g1');
    expect(capabilitySignal.aborted).toBe(true);
    expect(fakes[0]!.executor.hasExited).toBe(false);
    await expect(options.handleCall('test', {})).rejects.toMatchObject({ code: 'EVENT_FINISHED' });
    finishCall();
    await call;
    fakes[0]!.executor.kill();
    await release;
    supervisor.dispose();
  });

  it('releases in-flight capability grants when a caller aborts an event', async () => {
    const finalize = vi.fn();
    const { supervisor } = harness({
      fake: { ready: true, sendEvent: () => new Promise(() => {}) },
      supervisor: { finalizeCapabilityCalls: finalize },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const controller = new AbortController();
    const pending = supervisor.deliver(input, {
      runId: 'run-abort',
      firedAt: Date.now(),
      timed: true,
      signal: controller.signal,
    });
    const assertion = expect(pending).rejects.toThrow(/aborted/);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await assertion;
    expect(finalize).toHaveBeenCalledWith('resident:sched-lifecycle:g1');
  });

  it('releases in-flight capability grants when an event exceeds the hard cap', async () => {
    const finalize = vi.fn();
    const { supervisor } = harness({
      fake: { ready: true, sendEvent: () => new Promise(() => {}) },
      supervisor: { finalizeCapabilityCalls: finalize },
    });
    const input = schedule({ residentConfig: config({ eventHardCapMs: 100, stopGraceMs: 50 }) });
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const pending = supervisor.deliver(input, {
      runId: 'run-timeout',
      firedAt: Date.now(),
      timed: true,
      signal: signal(),
    });
    const assertion = expect(pending).rejects.toThrow(/上限/);
    await vi.advanceTimersByTimeAsync(150);
    await assertion;
    expect(finalize).toHaveBeenCalledWith('resident:sched-lifecycle:g1');
  });

  it('releases in-flight capability grants when the executor dies mid-event', async () => {
    const finalize = vi.fn();
    const { supervisor, fakes } = harness({
      fake: { ready: true, sendEvent: () => new Promise(() => {}) },
      supervisor: { finalizeCapabilityCalls: finalize },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const pending = supervisor.deliver(input, {
      runId: 'run-exit',
      firedAt: Date.now(),
      timed: true,
      signal: signal(),
    });
    const assertion = expect(pending).rejects.toThrow(/执行体/);
    await vi.advanceTimersByTimeAsync(0);
    const executor = fakes[0]!.executor as unknown as { hasExited: boolean };
    executor.hasExited = true;
    const options = (fakes[0]!.executor as unknown as { options: ResidentExecutorOptions }).options;
    options.onExit({ code: 1, signal: null });
    await assertion;
    expect(finalize).toHaveBeenCalledWith('resident:sched-lifecycle:g1');
  });

  it('rejects a delivered event before process scope release and blocks replacement', async () => {
    const finalize = vi.fn();
    const { supervisor, fakes } = harness({
      fake: { sendEvent: () => new Promise(() => {}), exitOnKill: false },
      supervisor: { finalizeCapabilityCalls: finalize },
    });
    const input = schedule();
    const request = { schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() };
    await supervisor.ensure(request);
    const pending = supervisor.deliver(input, { runId: 'run-killed', firedAt: Date.now(), timed: true, signal: signal() });
    const rejection = expect(pending).rejects.toThrow('SIGKILL');
    await vi.advanceTimersByTimeAsync(0);
    const executor = fakes[0]!.executor as unknown as { hasTerminated: boolean; hasExited: boolean; options: ResidentExecutorOptions };
    executor.hasTerminated = true;
    executor.options.onTerminated?.(new Error('执行体已退出（signal=SIGKILL）'));
    await rejection;
    expect(supervisor.statusFor(input.id)).toMatchObject({ state: 'failed', pid: fakes[0]!.executor.pid });
    expect(finalize).toHaveBeenCalledTimes(1);
    await expect(supervisor.ensure(request)).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    expect(fakes).toHaveLength(1);
    executor.hasExited = true;
    executor.options.onExit({ code: null, signal: 'SIGKILL' });
    expect(finalize).toHaveBeenCalledTimes(1);
  });

  it('releases in-flight capability grants when the executor completes mid-event', async () => {
    const finalize = vi.fn();
    const { supervisor, fakes } = harness({
      fake: { ready: true, sendEvent: () => new Promise(() => {}) },
      supervisor: { finalizeCapabilityCalls: finalize },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const pending = supervisor.deliver(input, {
      runId: 'run-complete',
      firedAt: Date.now(),
      timed: true,
      signal: signal(),
    });
    const assertion = expect(pending).rejects.toThrow(/事件完成前结束/);
    await vi.advanceTimersByTimeAsync(0);
    const options = (fakes[0]!.executor as unknown as { options: ResidentExecutorOptions }).options;
    options.onComplete({ type: 'complete', protocol: 'cindy-script/1', resultText: '任务完成' });
    await assertion;
    expect(finalize).toHaveBeenCalledWith('resident:sched-lifecycle:g1');
  });

  it('keeps capability grants when an event completes normally', async () => {
    const finalize = vi.fn();
    const { supervisor } = harness({ supervisor: { finalizeCapabilityCalls: finalize } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    await expect(supervisor.deliver(input, {
      runId: 'run-ok',
      firedAt: Date.now(),
      timed: true,
      signal: signal(),
    })).resolves.toMatchObject({ resultText: 'ok' });
    expect(finalize).not.toHaveBeenCalled();
  });

  it('releases in-flight capability grants when a released executor retires', async () => {
    const finalize = vi.fn();
    const { supervisor } = harness({ supervisor: { finalizeCapabilityCalls: finalize } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const released = supervisor.release({ schedule: input, signal: signal() });
    await vi.advanceTimersByTimeAsync(50);
    await released;
    expect(finalize).toHaveBeenCalledWith('resident:sched-lifecycle:g1');
  });

  it('caps an oversized event summary before persisting it', async () => {
    const { supervisor } = harness({
      fake: {
        ready: true,
        sendEvent: seq => Promise.resolve({
          type: 'event_result',
          protocol: 'cindy-script/1',
          seq,
          ok: true,
          summary: 'x'.repeat(SCRIPT_RESULT_CAP * 4),
        }),
      },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const result = await supervisor.deliver(input, {
      runId: 'run-oversized',
      firedAt: Date.now(),
      timed: true,
      signal: signal(),
    });
    expect(result.resultText).toHaveLength(SCRIPT_RESULT_CAP);
  });

  it('rejects capability calls from a cancelled event until the next event starts', async () => {
    const { supervisor, fakes } = harness({
      fake: { ready: true, sendEvent: () => new Promise(() => {}) },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const options = (fakes[0]!.executor as unknown as { options: ResidentExecutorOptions }).options;
    await expect(options.handleCall('notify', { title: 'idle' })).resolves.toBeNull();

    const controller = new AbortController();
    const pending = supervisor.deliver(input, {
      runId: 'run-cancelled',
      firedAt: Date.now(),
      timed: true,
      signal: controller.signal,
    });
    const assertion = expect(pending).rejects.toThrow(/aborted/);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await assertion;
    await expect(options.handleCall('notify', { title: 'late' })).rejects.toThrow(/事件已取消或结束/);
  });

  it('rejects capability calls once the executor is stopping', async () => {
    const { supervisor, fakes } = harness({ fake: { ready: true } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const options = (fakes[0]!.executor as unknown as { options: ResidentExecutorOptions }).options;
    await expect(options.handleCall('notify', { title: 'serving' })).resolves.toBeNull();

    supervisor.noteExternalTermination(fakes[0]!.executor.pid!);

    await expect(options.handleCall('notify', { title: 'during stop' })).rejects.toThrow(/执行体正在停止/);
  });

  it('refreshes schedule metadata for capability calls without restarting', async () => {
    const names: string[] = [];
    const { supervisor, fakes } = harness({
      fake: { ready: true },
      supervisor: {
        callCapability: async current => {
          names.push(current.schedule.name);
          return null;
        },
      },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const options = (fakes[0]!.executor as unknown as { options: ResidentExecutorOptions }).options;
    await options.handleCall('notify', {});
    supervisor.refreshSchedule({ ...input, name: '改名后' });
    await options.handleCall('notify', {});
    expect(names).toEqual(['demo', '改名后']);
    expect(fakes).toHaveLength(1);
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

  it('treats a resource panel termination as an intentional stop instead of a crash restart', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { ready: true } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    expect(supervisor.statusFor(input.id).state).toBe('ready');
    const pid = fakes[0]!.executor.pid!;

    expect(supervisor.noteExternalTermination(pid)).toBe(true);
    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(0);

    expect(supervisor.statusFor(input.id).state).toBe('stopped');
    expect(leaseStore.rows.get(input.id)?.state).toBe('stopped');
    expect(leaseStore.rows.get(input.id)?.restartCount).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fakes).toHaveLength(1);
  });

  it('starts a fresh executor after a panel termination when the next event arrives', async () => {
    const { supervisor, fakes } = harness({ fake: { ready: true } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    supervisor.noteExternalTermination(fakes[0]!.executor.pid!);
    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.statusFor(input.id).state).toBe('stopped');

    await expect(
      supervisor.deliver(input, {
        runId: 'run-after-panel-kill',
        firedAt: Date.now(),
        timed: true,
        signal: signal(),
      }),
    ).resolves.toMatchObject({ resultText: 'ok' });
    expect(fakes).toHaveLength(2);
    expect(supervisor.statusFor(input.id).state).toBe('ready');
  });

  it('ignores a panel termination for a pid no instance owns', () => {
    const { supervisor } = harness({ fake: { ready: true } });
    expect(supervisor.noteExternalTermination(999_999)).toBe(false);
  });

  it('cancels a pending restart when the panel termination lands after the exit', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { ready: true } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const pid = fakes[0]!.executor.pid!;

    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.statusFor(input.id).state).toBe('backoff');

    expect(supervisor.noteExternalTermination(pid)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.statusFor(input.id).state).toBe('stopped');
    expect(leaseStore.rows.get(input.id)?.state).toBe('stopped');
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
    expect(supervisor.statusFor(input.id).state).toBe('stopping');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fakes).toHaveLength(1);
  });

  it('cancels a pending backoff restart when a newer generation took over', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { ready: true } });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(100);
    expect(supervisor.statusFor(input.id).state).toBe('backoff');

    const row = leaseStore.rows.get(input.id)!;
    leaseStore.rows.set(input.id, { ...row, generation: row.generation + 1 });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(supervisor.statusFor(input.id).state).toBe('stopping');
    expect(fakes).toHaveLength(1);
  });

  it('does not schedule twice when a backoff restart fails before ready', async () => {
    const notified: string[] = [];
    const { supervisor, fakes } = harness({
      fake: index => (index === 0 ? { ready: true } : { exitOnStart: true }),
      supervisor: {
        notify: ({ kind, reason }) => {
          notified.push(`${kind}:${reason}`);
        },
      },
    });
    const input = schedule();
    await supervisor.ensure({
      schedule: input,
      config: input.residentConfig as Required<ScheduleResidentConfig>,
      signal: signal(),
    });
    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fakes).toHaveLength(2);
    expect(supervisor.statusFor(input.id).state).toBe('circuit_open');
    expect(supervisor.statusFor(input.id).restartCount).toBe(1);
    expect(notified).toHaveLength(1);
  });

  it('does not treat the start timeout as a dead heartbeat', async () => {
    const { supervisor, fakes } = harness({ fake: { readyAfterMs: 1_500 } });
    const input = schedule({
      residentConfig: config({ heartbeatTimeoutMs: 500, startTimeoutMs: 3_000 }),
    });
    const started = supervisor.ensure({
      schedule: input,
      config: input.residentConfig as Required<ScheduleResidentConfig>,
      signal: signal(),
    });
    await vi.advanceTimersByTimeAsync(1_600);
    await started;
    expect(fakes).toHaveLength(1);
    expect(fakes[0]!.state.killCalls).toBe(0);
    expect(supervisor.statusFor(input.id).state).toBe('ready');
  });

  it('counts a start timeout once when the exit follows the wait rejection', async () => {
    const { supervisor, fakes } = harness({
      fake: index => (index === 0 ? { ready: true } : { ready: false }),
    });
    const input = schedule();
    await supervisor.ensure({
      schedule: input,
      config: input.residentConfig as Required<ScheduleResidentConfig>,
      signal: signal(),
    });
    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(fakes).toHaveLength(2);
    expect(supervisor.statusFor(input.id).state).toBe('backoff');
    expect(supervisor.statusFor(input.id).restartCount).toBe(2);
  });

  it('keeps a restarted generation reserved when its startup timeout cannot confirm exit', async () => {
    const { supervisor, leaseStore, fakes } = harness({
      fake: index => index === 1 ? { ready: false, exitOnKill: false } : { ready: true },
      supervisor: { random: () => 0 },
    });
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(2_200);
    expect(fakes).toHaveLength(2);
    expect(fakes[1]!.state.killCalls).toBeGreaterThan(0);
    expect(fakes[1]!.executor.hasExited).toBe(false);
    fakes[1]!.terminate();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fakes).toHaveLength(2);
    expect(canTakeoverLease((await leaseStore.read(input.id))!)).toBe(false);
    expect(await leaseStore.takeover(input.id, Date.now())).toBeNull();
    fakes[1]!.confirmExit();
    await vi.advanceTimersByTimeAsync(2_200);
    expect(fakes).toHaveLength(3);
    expect(await leaseStore.read(input.id)).toMatchObject({ generation: 3, state: 'ready' });
    supervisor.dispose();
  });

  it('keeps the lease when a breaker retry times out before its executor exits', async () => {
    const { supervisor, leaseStore, fakes } = harness({
      fake: index => index === 2 ? { ready: false, exitOnKill: false } : { ready: true },
      supervisor: { random: () => 0 },
    });
    const input = schedule({ residentConfig: config({ maxRestartsPerHour: 1, breakerCooldownMs: 2_000, heartbeatTimeoutMs: 60_000 }) });
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(1_100);
    fakes[1]!.executor.kill();
    await vi.advanceTimersByTimeAsync(4_200);
    expect(fakes).toHaveLength(3);
    expect(fakes[2]!.state.killCalls).toBeGreaterThan(0);
    expect(fakes[2]!.executor.hasExited).toBe(false);
    expect(canTakeoverLease((await leaseStore.read(input.id))!)).toBe(false);
    expect(await leaseStore.takeover(input.id, Date.now())).toBeNull();
    fakes[2]!.confirmExit();
    await vi.advanceTimersByTimeAsync(0);
    expect(canTakeoverLease((await leaseStore.read(input.id))!)).toBe(true);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fakes).toHaveLength(4);
    expect(await leaseStore.read(input.id)).toMatchObject({ generation: 4, state: 'ready' });
    supervisor.dispose();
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
    const { supervisor, fakes } = harness({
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

  it('does not restart after release while admission is pending', async () => {
    let resolveAdmission!: (value: null) => void;
    const { supervisor, fakes } = harness();
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const deps = supervisor as unknown as { deps: { admitGeneration: () => Promise<null> } };
    deps.deps.admitGeneration = () => new Promise(resolve => { resolveAdmission = resolve; });
    const restarting = supervisor.restart(input);
    const rejected = expect(restarting).rejects.toMatchObject({ name: 'AbortError' });
    const releasing = supervisor.release({ schedule: input, signal: signal() });
    await vi.advanceTimersByTimeAsync(10);
    await releasing;
    resolveAdmission(null);
    await rejected;
    expect(fakes).toHaveLength(1);
    expect(supervisor.statusFor(input.id).state).toBe('stopped');
    supervisor.dispose();
  });

  it('does not restart after release while waiting for a killed executor', async () => {
    const { supervisor, fakes } = harness();
    const input = schedule();
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    let finishWait!: (value: { code: number; signal: null }) => void;
    vi.spyOn(fakes[0]!.executor, 'waitForExit').mockImplementation(() => new Promise(resolve => { finishWait = resolve; }));
    const restarting = supervisor.restart(input);
    const rejected = expect(restarting).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    await supervisor.release({ schedule: input, signal: signal() });
    finishWait({ code: 0, signal: null });
    await rejected;
    expect(fakes).toHaveLength(1);
    supervisor.dispose();
  });

  it('does not kill an executor owned by another active supervisor during a sweep', async () => {
    const { supervisor: first, leaseStore, fakes } = harness();
    const input = schedule();
    await first.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    const killProcessTree = vi.fn();
    const second = new ResidentSupervisor({
      leaseStore,
      callCapability: async () => null,
      worktreeLease: worktreeLeasePort().port,
      isPidAlive: () => true,
      readProcessStartTime: async () => fakes[0]!.executor.startedAt,
      killProcessTree,
    });
    await second.sweepOrphans();
    expect(killProcessTree).not.toHaveBeenCalled();
    expect(first.statusFor(input.id).state).toBe('ready');
    expect(canTakeoverLease((await leaseStore.read(input.id))!)).toBe(false);
    first.dispose();
    second.dispose();
  });

  it('blocks concurrent takeover until the previous executor exits', async () => {
    const leaseStore = new MemoryLeaseStore();
    const fakes: ReturnType<typeof makeFake>[] = [];
    const createSupervisor = () =>
      new ResidentSupervisor({
        leaseStore,
        callCapability: async () => null,
        worktreeLease: worktreeLeasePort().port,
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
    await expect(second.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() })).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    expect(leaseStore.rows.get(input.id)?.generation).toBe(1);
    expect(fakes).toHaveLength(1);
    await expect(second.release({ schedule: input, signal: signal() })).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    const released = first.release({ schedule: input, signal: signal() });
    await vi.advanceTimersByTimeAsync(2_000);
    await released;
    await second.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    expect(leaseStore.rows.get(input.id)?.generation).toBe(2);
    expect(second.statusFor(input.id).state).toBe('ready');
    expect(fakes).toHaveLength(2);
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

  it('keeps a passive instance off resident leases and orphan sweeps', async () => {
    const { supervisor, leaseStore, fakes } = harness({ supervisor: { isPassive: () => true } });
    const list = vi.spyOn(leaseStore, 'list');
    const takeover = vi.spyOn(leaseStore, 'takeover');
    const input = schedule();
    await expect(
      supervisor.ensure({
        schedule: input,
        config: input.residentConfig as Required<ScheduleResidentConfig>,
        signal: signal(),
      }),
    ).rejects.toThrow('后台实例不能接管常驻执行体');
    expect(takeover).not.toHaveBeenCalled();
    expect(fakes).toHaveLength(0);
    expect(leaseStore.rows.size).toBe(0);
    expect(await supervisor.sweepOrphans()).toBe(0);
    expect(list).not.toHaveBeenCalled();
  });

  it('does not terminate a process without supervisor ownership proof', async () => {
    const warn = vi.fn();
    const { supervisor, leaseStore } = harness({ supervisor: { logger: { warn } } });
    leaseStore.rows.set('sched-lifecycle', {
      scheduleId: 'sched-lifecycle',
      generation: 3,
      state: 'ready',
      pid: 9_999,
      startedAt: 5_000_000,
      restartCount: 0,
      restartTimestamps: [],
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
    expect(await supervisor.sweepOrphans()).toBe(0);
    expect(killed).toEqual([]);
    expect(warn).toHaveBeenCalledWith('[resident-supervisor] orphan sweep skipped: ownership unverified', expect.objectContaining({ pid: 9_999 }));
    deps.deps.isPidAlive = () => false;
    expect(await supervisor.sweepOrphans()).toBe(0);
    expect(leaseStore.rows.get('sched-lifecycle')).toMatchObject({ state: 'ready', pid: 9_999, generation: 3 });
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

  it('coalesces concurrent ensures for the same schedule into one executor', async () => {
    const { supervisor, fakes } = harness({ fake: { readyAfterMs: 200 } });
    const input = schedule();
    const config = input.residentConfig as Required<ScheduleResidentConfig>;
    const first = supervisor.ensure({ schedule: input, config, signal: signal() });
    const second = supervisor.ensure({ schedule: input, config, signal: signal() });
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all([first, second]);
    expect(fakes).toHaveLength(1);
    expect(supervisor.statusFor(input.id).state).toBe('ready');
  });

  it('makes repeated shutdown calls idempotent', async () => {
    const { supervisor, fakes } = harness({ fake: { ready: true } });
    const input = schedule();
    await supervisor.ensure({
      schedule: input,
      config: input.residentConfig as Required<ScheduleResidentConfig>,
      signal: signal(),
    });
    const first = supervisor.shutdown(2_500);
    const second = supervisor.shutdown(2_500);
    expect(second).toBe(first);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([first, second]);
    expect(fakes[0]!.state.stopCalls).toBe(1);
  });

  it('reports dropped stderr lines in the exit error', async () => {
    const { supervisor, fakes, leaseStore } = harness({ fake: { ready: true, dropped: 7 } });
    const input = schedule();
    await supervisor.ensure({
      schedule: input,
      config: input.residentConfig as Required<ScheduleResidentConfig>,
      signal: signal(),
    });
    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(100);
    expect(supervisor.statusFor(input.id).lastError).toMatch(/丢弃 7 行/);
  });

  it('does not start a fresh executor for a release during the cooldown window', async () => {
    const { supervisor, fakes } = harness({
      fake: { ready: true },
      supervisor: { sampleMemoryMb: async () => null, notify: () => {} },
    });
    const input = schedule({ residentConfig: config({ maxRestartsPerHour: 0, heartbeatTimeoutMs: 60_000 }) });
    await supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    fakes[0]!.executor.kill();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(supervisor.statusFor(input.id).state).toBe('circuit_open');

    await supervisor.release({ schedule: input, signal: signal() });
    expect(supervisor.statusFor(input.id).state).toBe('stopped');
    await vi.advanceTimersByTimeAsync(12_000);
    expect(supervisor.statusFor(input.id).state).toBe('stopped');
    expect(fakes).toHaveLength(1);
  });

  it('does not reopen the breaker when released while waiting for cooldown', async () => {
    const notified: string[] = [];
    const { supervisor, fakes } = harness({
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

    await supervisor.release({ schedule: input, signal: signal() });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(supervisor.statusFor(input.id).state).toBe('stopped');
    expect(fakes).toHaveLength(1);
    expect(notified).toHaveLength(1);
  });

  it('blocks replacement without terminating unowned or local executors', async () => {
    const { supervisor, leaseStore, fakes } = harness({ fake: { ready: true } });
    const input = schedule();
    leaseStore.rows.set(input.id, {
      scheduleId: input.id,
      generation: 7,
      state: 'ready',
      pid: 8_888,
      startedAt: 900_000,
      restartCount: 0,
      restartTimestamps: [],
    });
    const killed: number[] = [];
    const deps = supervisor as unknown as { deps: Record<string, unknown> };
    deps.deps.isPidAlive = (pid: number) => pid === 8_888 || pid === fakes[0]?.executor.pid;
    deps.deps.readProcessStartTime = async (pid: number) => {
      if (pid === 8_888) return 900_000;
      return fakes[0]?.executor.startedAt ?? null;
    };
    deps.deps.killProcessTree = (pid: number) => killed.push(pid);

    await expect(supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() })).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    expect(killed).toEqual([]);
    expect(fakes).toHaveLength(0);
    expect(leaseStore.rows.get(input.id)).toMatchObject({ generation: 7, pid: 8_888 });
    deps.deps.isPidAlive = () => false;
    await expect(supervisor.restart(input)).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    expect(fakes).toHaveLength(0);
    const other = schedule({ id: 'other' });
    await supervisor.ensure({ schedule: other, config: other.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    deps.deps.isPidAlive = (pid: number) => pid === fakes[0]?.executor.pid;
    expect(fakes).toHaveLength(1);
    expect(fakes[0]!.state.killCalls).toBe(0);
    expect(supervisor.statusFor(other.id).state).toBe('ready');

    expect(await supervisor.sweepOrphans()).toBe(0);
    expect(killed).toEqual([]);
    expect(fakes[0]!.state.killCalls).toBe(0);
  });

  it('sums a Windows process tree instead of only the root working set', () => {
    const rows = [
      { pid: 10, ppid: 1, memoryKb: 100 },
      { pid: 11, ppid: 10, memoryKb: 50 },
      { pid: 12, ppid: 11, memoryKb: 25 },
      { pid: 13, ppid: 10, memoryKb: 5 },
      { pid: 14, ppid: 1, memoryKb: 999 },
    ];
    expect(sumProcessTreeKb(rows, 10)).toBe(180);
    expect(sumProcessTreeKb(rows, 99)).toBeNull();
  });

  it('rejects release and blocks a new generation until exit is confirmed', async () => {
    const fake = { ready: true, exitOnStop: false, exitOnKill: false };
    const { supervisor, fakes, leaseStore } = harness({ fake });
    const input = schedule({ residentConfig: config({ stopGraceMs: 100 }) });
    const ensure = () => supervisor.ensure({ schedule: input, config: input.residentConfig as Required<ScheduleResidentConfig>, signal: signal() });
    await ensure();
    const released = expect(supervisor.release({ schedule: input, signal: signal() })).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    await vi.advanceTimersByTimeAsync(2_000);
    await released;
    await expect(ensure()).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
    expect(fakes).toHaveLength(1);
    expect(leaseStore.rows.get(input.id)).toMatchObject({ generation: 1, state: 'stopping', pid: fakes[0]!.executor.pid });
    fake.exitOnKill = true;
    fakes[0]!.executor.kill();
    await ensure();
    expect(fakes).toHaveLength(2);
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
