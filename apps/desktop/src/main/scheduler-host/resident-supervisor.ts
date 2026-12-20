export const QUIT_RESWEEP_BUDGET_MS = 2_500;

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  resolveResidentConfig,
  SCHEDULER_SUSPEND_GAP_MS,
  type FireContext,
  type FireResult,
  type Logger,
  type ResidentExecutorEnsureInput,
  type ResidentExecutorReleaseInput,
  type Schedule,
  type ScheduleResidentConfig,
} from '@cindy/maker-scheduler';

import {
  canTakeoverLease,
  readLocalBoot,
  type ResidentLease,
  type ResidentLeasePatch,
  type ResidentLeaseState,
  type ResidentLeaseStore,
} from './resident-lease-store.js';
import { scanOsProcesses } from '../process-monitor/agent-scan.js';
import { SCRIPT_RESULT_CAP } from './script-protocol.js';
import { NativeResidentOwner, nativeResidentProcessFactory } from './resident-native-process.js';
import { spawnResidentProcess } from './resident-process.js';
import {
  ResidentScriptExecutor,
  type ResidentExecutorOptions,
  type ResidentStartEvent,
} from './resident-script-runner.js';
import {
  acquireWorktreeRuntimeLease,
  recordWorktreeRuntimeLeaseChild,
  releaseWorktreeRuntimeLease,
  type WorktreeRuntimeLease,
} from '../worktree/runtimeLeases.js';

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const BACKOFF_JITTER_RATIO = 0.2;
const ONE_HOUR_MS = 60 * 60_000;
const STABLE_READY_MS = 30_000;
const MEMORY_SAMPLE_INTERVAL_MS = 5_000;
const MEMORY_LIMIT_STREAK = 3;
const WATCHDOG_INTERVAL_MS = 1_000;

export type ResidentInstanceState = ResidentLeaseState;

export interface ResidentSupervisorNotify {
  schedule: Schedule;
  kind: 'circuit_open';
  reason: string;
}

export interface ResidentWorktreeLeasePort {
  acquire(scheduleId: string, workingDir: string): Promise<WorktreeRuntimeLease | null>;
  recordChild(lease: WorktreeRuntimeLease, pid: number): void;
  release(lease: WorktreeRuntimeLease): Promise<void>;
}

export interface ResidentSupervisorDeps {
  leaseStore: ResidentLeaseStore;
  callCapability(input: {
    schedule: Schedule;
    generation: number;
    runId: string;
    signal: AbortSignal;
    method: string;
    params: Record<string, unknown>;
  }): Promise<unknown>;
  finalizeCapabilityCalls?: (runId: string) => void;
  logger?: Logger;
  notify?: (input: ResidentSupervisorNotify) => void | Promise<void>;
  expireSchedule?: (schedule: Schedule, reason: string) => void | Promise<void>;
  createExecutor?: (options: ResidentExecutorOptions) => ResidentScriptExecutor;
  sampleMemoryMb?: (pid: number) => Promise<number | null>;
  now?: () => number;
  random?: () => number;
  suspendGapMs?: number;
  isPidAlive?: (pid: number) => boolean;
  readProcessStartTime?: (pid: number) => Promise<number | null>;
  killProcessTree?: (pid: number) => void;
  isPassive?: () => boolean;
  admitGeneration?: (schedule: Schedule, signal: AbortSignal) => Promise<FireResult | null>;
  nativeScope?: { executable: string; receiptDirectory: string };
  worktreeLease?: ResidentWorktreeLeasePort;
}

interface PendingEvent {
  capabilityRunId: string;
  reject(error: Error): void;
}

interface Instance {
  schedule: Schedule;
  config: Required<ScheduleResidentConfig>;
  generation: number;
  confirmedStoppedGeneration: number | null;
  state: ResidentInstanceState;
  everReady: boolean;
  startTimedOut: boolean;
  desired: boolean;
  stopping: boolean;
  panelStopped: boolean;
  eventCancelled: boolean;
  executor: ResidentScriptExecutor | null;
  pid: number | null;
  startedAt: number | null;
  restartCount: number;
  restartTimestamps: number[];
  lastError: string | null;
  lastActivityAt: number;
  consecutiveMemoryOver: number;
  lastMemoryMb: number | null;
  lastMemorySampleAt: number;
  nextSeq: number;
  attempt: number;
  readyAt: number | null;
  circuitUntil: number | null;
  hardCircuit: boolean;
  backoffTimer: ReturnType<typeof setTimeout> | null;
  startDeadlineTimer: ReturnType<typeof setTimeout> | null;
  scheduleDeadline: { controller: AbortController; timer: ReturnType<typeof setTimeout> | null; revision: number; detachable: boolean } | null;
  restartScheduledGeneration: number | null;
  starting: Promise<void> | null;
  readyWaiters: Array<{ resolve(): void; reject(error: Error): void }>;
  pendingEvent: PendingEvent | null;
  releaseWaiters: Array<() => void>;
  stopJob: Promise<void> | null;
  leaseWrite: Promise<void> | null;
  pendingRelease: ResidentLeasePatch | null;
  releaseVersion: number;
  capabilityController: AbortController;
}

type EnsureInput = ResidentExecutorEnsureInput;

function abortError(): Error {
  const error = new Error('resident executor wait aborted');
  error.name = 'AbortError';
  return error;
}

function codeError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function stopUnconfirmed(message = 'Previous resident executor has not exited'): Error {
  return codeError('RESIDENT_STOP_UNCONFIRMED', message);
}

class ResidentAdmissionDenied extends Error {
  constructor(readonly outcome: FireResult) {
    super(outcome.resultText ?? outcome.deferReason ?? 'Resident target is unavailable');
  }
}

export class ResidentSupervisor {
  private readonly instances = new Map<string, Instance>();
  private readonly scheduleUpdateBarriers = new Set<string>();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly suspendGapMs: number;
  private readonly createExecutor: (options: ResidentExecutorOptions) => ResidentScriptExecutor;
  private readonly worktreeLease: ResidentWorktreeLeasePort;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastTickAt = 0;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private sweeping: Promise<number> | null = null;

  constructor(private readonly deps: ResidentSupervisorDeps) {
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.suspendGapMs = deps.suspendGapMs ?? SCHEDULER_SUSPEND_GAP_MS;
    this.createExecutor = deps.createExecutor ?? (options => new ResidentScriptExecutor(options));
    this.worktreeLease = deps.worktreeLease ?? {
      acquire: (scheduleId, workingDir) => acquireWorktreeRuntimeLease(scheduleId, workingDir),
      recordChild: (lease, pid) => recordWorktreeRuntimeLeaseChild(lease, pid),
      release: lease => releaseWorktreeRuntimeLease(lease),
    };
  }

  async ensure(input: EnsureInput): Promise<void> {
    if (this.shuttingDown) throw new Error('resident supervisor is shutting down');
    if (this.scheduleUpdateBarriers.has(input.schedule.id)) throw stopUnconfirmed('Resident schedule update in progress');
    const inst = this.instanceFor(input.schedule, input.config);
    if (input.signal.aborted) throw abortError();
    const releaseVersion = inst.releaseVersion;
    while (inst.stopJob) {
      const job = inst.stopJob;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          input.signal.removeEventListener('abort', onAbort);
          reject(abortError());
        };
        input.signal.addEventListener('abort', onAbort, { once: true });
        if (input.signal.aborted) onAbort();
        job.then(resolve, reject).finally(() => input.signal.removeEventListener('abort', onAbort)).catch(() => {});
      });
      if (input.signal.aborted || this.shuttingDown || inst.releaseVersion !== releaseVersion || this.scheduleUpdateBarriers.has(input.schedule.id)) throw abortError();
    }
    if (inst.stopping && (inst.starting || (inst.executor && !inst.executor.hasExited))) {
      throw stopUnconfirmed();
    }
    if (!inst.executor || inst.executor.hasExited) inst.stopping = false;
    inst.panelStopped = false;
    inst.desired = true;
    await this.ensureReady(inst, input.signal, inst.config.eventHardCapMs);
  }

  async release(input: ResidentExecutorReleaseInput): Promise<void> {
    input.assertCurrent?.();
    const inst = this.instances.get(input.schedule.id);
    if (inst) {
      inst.releaseVersion += 1;
      inst.schedule = input.schedule;
      inst.desired = false;
      inst.stopping = true;
      inst.panelStopped = false;
      if (inst.generation > 0) this.finalizeCapabilityCalls(residentRunId(inst));
      await this.stopInstance(inst, input.signal, inst.config.stopGraceMs);
    }
    const lease = await this.deps.leaseStore.read(input.schedule.id);
    if (lease && !canTakeoverLease(lease)) {
      throw stopUnconfirmed();
    }
  }

  noteExternalTermination(pid: number): boolean {
    for (const inst of this.instances.values()) {
      const currentPid = inst.pid ?? inst.executor?.pid ?? null;
      if (currentPid !== pid) continue;
      inst.panelStopped = true;
      inst.desired = false;
      inst.stopping = true;
      if (inst.generation > 0) this.finalizeCapabilityCalls(residentRunId(inst));
      this.clearBackoff(inst);
      if (!inst.executor || inst.executor.hasExited) {
        void this.recordStopped(inst).catch(() => {});
      }
      return true;
    }
    return false;
  }

  async deliver(schedule: Schedule, ctx: FireContext): Promise<FireResult> {
    if (this.shuttingDown) throw new Error('resident supervisor is shutting down');
    const config = resolveResidentConfig(schedule.residentConfig);
    const inst = this.instanceFor(schedule, config);
    const releaseVersion = inst.releaseVersion;
    if (ctx.signal.aborted) throw abortError();
    try {
      await this.ensure({ schedule, config, signal: ctx.signal });
    } catch (error) {
      if (error instanceof ResidentAdmissionDenied) return error.outcome;
      throw error;
    }
    if (ctx.signal.aborted) throw abortError();
    const executor = inst.executor;
    if (inst.schedule.expireAt !== undefined && !(this.now() < inst.schedule.expireAt)) throw abortError();
    if (this.shuttingDown || inst.stopping || inst.stopJob || inst.releaseVersion !== releaseVersion ||
        !executor || executor.hasExited || executor.hasTerminated || (inst.state !== 'ready' && inst.state !== 'busy')) {
      throw stopUnconfirmed('执行体未就绪或正在停止');
    }
    const generation = inst.generation;
    const stillDelivering = () => !this.shuttingDown && !inst.stopping && !inst.stopJob &&
      inst.releaseVersion === releaseVersion && inst.generation === generation && inst.executor === executor &&
      !executor.hasExited && !executor.hasTerminated && inst.state === 'busy';

    inst.eventCancelled = false;
    if (inst.capabilityController.signal.aborted) inst.capabilityController = new AbortController();
    const seq = ++inst.nextSeq;
    const event = this.eventFor(ctx);
    inst.state = 'busy';
    inst.lastActivityAt = this.now();
    const eventPromise = executor.sendEvent(seq, event, ctx.firedAt, ctx.runId);
    const pending = new Promise<never>((_resolve, reject) => {
      inst.pendingEvent = { capabilityRunId: residentRunId(inst), reject };
    });
    pending.catch(() => {});

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;
    const timeoutPromise = new Promise<'timeout'>(resolve => {
      timeoutHandle = setTimeout(() => resolve('timeout'), config.eventHardCapMs);
    });
    const abortPromise = new Promise<'aborted'>(resolve => {
      abortHandler = () => resolve('aborted');
      ctx.signal.addEventListener('abort', abortHandler, { once: true });
    });

    try {
      const outcome = await Promise.race([
        eventPromise.then(frame => ({ frame })),
        timeoutPromise.then(kind => ({ kind })),
        abortPromise.then(kind => ({ kind })),
        pending.then(() => ({ kind: 'completed' as const })),
      ]);
      if ('frame' in outcome) {
        inst.pendingEvent = null;
        if (stillDelivering()) inst.state = 'ready';
        inst.lastActivityAt = this.now();
        if (!outcome.frame.ok) {
          const message = outcome.frame.error?.message ?? '执行体报告事件失败';
          throw new Error(message);
        }
        return {
          sessionId: '',
          resultText: (outcome.frame.summary ?? '').slice(0, SCRIPT_RESULT_CAP),
          ...(outcome.frame.quiet ? { quiet: true } : {}),
        };
      }
      if (outcome.kind === 'aborted') {
        inst.eventCancelled = true;
        inst.pendingEvent = null;
        this.finalizeCapabilityCalls(residentRunId(inst));
        executor.sendCancel(seq, 'aborted');
        executor.abandonEvent(seq);
        if (stillDelivering()) inst.state = 'ready';
        inst.lastActivityAt = this.now();
        throw abortError();
      }
      if (outcome.kind === 'timeout') {
        inst.eventCancelled = true;
        this.finalizeCapabilityCalls(residentRunId(inst));
        executor.sendCancel(seq, 'event hard cap exceeded');
        const grace = await Promise.race([
          eventPromise.then(() => 'answered' as const).catch(() => 'answered' as const),
          new Promise<'expired'>(resolve => setTimeout(() => resolve('expired'), config.stopGraceMs)),
        ]);
        inst.pendingEvent = null;
        if (grace === 'expired' && !executor.hasExited) {
          inst.lastError = '执行体事件处理超过硬上限且取消宽限内无应答';
          this.killExecutor(inst, 'event-timeout');
        } else if (stillDelivering()) {
          inst.state = 'ready';
        }
        throw new Error(`事件处理超过 ${config.eventHardCapMs}ms 上限`);
      }
      inst.pendingEvent = null;
      inst.lastError = '执行体在事件完成前结束';
      throw new Error('执行体在事件完成前结束');
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (abortHandler) ctx.signal.removeEventListener('abort', abortHandler);
    }
  }

  async fenceScheduleUpdate(schedule: Schedule): Promise<() => void> {
    if (this.shuttingDown || this.scheduleUpdateBarriers.has(schedule.id)) throw stopUnconfirmed('Resident schedule update in progress');
    this.scheduleUpdateBarriers.add(schedule.id);
    const releaseBarrier = () => { this.scheduleUpdateBarriers.delete(schedule.id); };
    try {
      const inst = this.instances.get(schedule.id);
      if (inst?.starting) await this.release({ schedule, signal: new AbortController().signal });
      return releaseBarrier;
    } catch (error) {
      releaseBarrier();
      throw error;
    }
  }

  refreshSchedule(schedule: Schedule): void {
    const inst = this.instances.get(schedule.id);
    if (!inst) return;
    inst.schedule = schedule;
    this.armScheduleDeadline(inst);
    inst.executor?.updateScheduleName(schedule.name);
  }

  async restart(schedule: Schedule): Promise<void> {
    if (this.shuttingDown) throw new Error('resident supervisor is shutting down');
    if (this.deps.isPassive?.()) throw new Error('Resident executor restart is unavailable on a passive instance');
    if (this.scheduleUpdateBarriers.has(schedule.id)) throw stopUnconfirmed('Resident schedule update in progress');
    const inst = this.instanceFor(schedule, resolveResidentConfig(schedule.residentConfig));
    const releaseVersion = inst.releaseVersion;
    const checkRelease = () => {
      if (this.shuttingDown || inst.releaseVersion !== releaseVersion || this.scheduleUpdateBarriers.has(schedule.id)) throw abortError();
    };
    const blocked = await this.deps.admitGeneration?.(schedule, new AbortController().signal);
    checkRelease();
    if (blocked) throw new ResidentAdmissionDenied(blocked);
    if (inst.stopJob) await inst.stopJob;
    checkRelease();
    if (inst.starting && (!inst.executor || inst.executor.hasExited)) {
      throw stopUnconfirmed('Previous resident executor start is still pending');
    }
    inst.hardCircuit = false;
    inst.circuitUntil = null;
    inst.attempt = 0;
    this.clearBackoff(inst);
    if (inst.executor && !inst.executor.hasExited) {
      inst.desired = false;
      inst.stopping = true;
      inst.state = 'stopping';
      if (inst.generation > 0) this.finalizeCapabilityCalls(residentRunId(inst));
      const executor = inst.executor;
      if (!await this.killAndWait(executor, inst.config.stopGraceMs)) {
        throw stopUnconfirmed();
      }
      this.clearBackoff(inst);
    }
    checkRelease();
    inst.desired = true;
    inst.stopping = false;
    await this.startInstance(inst);
  }

  shutdown(budgetMs: number): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.clearWatchdog();
    const instances = [...this.instances.values()];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(stopUnconfirmed('Resident shutdown budget exceeded')), Math.max(1, budgetMs));
    });
    const stopping = Promise.allSettled(instances.map(async inst => {
      inst.desired = false;
      inst.stopping = true;
      if (inst.generation > 0) this.finalizeCapabilityCalls(residentRunId(inst));
      this.clearBackoff(inst);
      const budget = Math.max(1, Math.min(budgetMs, inst.config.stopGraceMs));
      const grace = Math.max(1, budget - 1_000);
      await this.stopInstance(inst, new AbortController().signal, grace);
    })).then(results => {
      const failure = results.find(result => result.status === 'rejected');
      if (failure) {
        throw failure.reason;
      }
    });
    this.shutdownPromise = Promise.race([stopping, deadline]).catch(error => {
      this.shutdownPromise = null;
      throw error;
    }).finally(() => clearTimeout(timer));
    return this.shutdownPromise;
  }

  async sweepOrphans(): Promise<number> {
    if (this.deps.isPassive?.()) {
      this.deps.logger?.info?.('[resident-supervisor] orphan sweep skipped: passive instance');
      return 0;
    }
    if (this.sweeping) return this.sweeping;
    const job = (async (): Promise<number> => {
      const store = this.deps.leaseStore as ResidentLeaseStore & { list?: () => Promise<ResidentLease[]> };
      const leases = typeof store.list === 'function' ? await store.list() : [];
      const localPids = new Set<number>();
      for (const instance of this.instances.values()) {
        if (instance.executor && !instance.executor.hasExited) {
          const pid = instance.executor.pid;
          if (pid !== null) localPids.add(pid);
        }
      }
      for (const lease of leases) {
        if (!lease.pid || !ACTIVE_LEASE_STATES.has(lease.state)) continue;
        if (localPids.has(lease.pid)) continue;
        try {
          const alive = this.deps.isPidAlive ? this.deps.isPidAlive(lease.pid) : isPidAlive(lease.pid);
          if (!alive) {
            this.deps.logger?.warn?.('[resident-supervisor] orphan exit unconfirmed: root PID absent', {
              scheduleId: lease.scheduleId,
              pid: lease.pid,
            });
            continue;
          }
          const recorded = lease.startedAt;
          const actual = this.deps.readProcessStartTime
            ? await this.deps.readProcessStartTime(lease.pid)
            : await readProcessStartTime(lease.pid);
          if (recorded === null || actual === null || Math.abs(recorded - actual) > 5_000) {
            this.deps.logger?.warn?.('[resident-supervisor] orphan sweep skipped: process identity unverified', {
              scheduleId: lease.scheduleId,
              pid: lease.pid,
              recorded,
              actual,
            });
            continue;
          }
          this.deps.logger?.warn?.('[resident-supervisor] orphan sweep skipped: ownership unverified', {
            scheduleId: lease.scheduleId,
            pid: lease.pid,
          });
        } catch (error) {
          this.deps.logger?.warn?.('[resident-supervisor] orphan sweep failed (non-fatal)', {
            scheduleId: lease.scheduleId,
            pid: lease.pid,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return 0;
    })();
    this.sweeping = job;
    try {
      return await job;
    } finally {
      if (this.sweeping === job) this.sweeping = null;
    }
  }

  statusFor(scheduleId: string): {
    state: ResidentInstanceState | 'unknown';
    startedAt: number | null;
    restartCount: number;
    memoryMb: number | null;
    lastError: string | null;
    pid: number | null;
  } {
    const inst = this.instances.get(scheduleId);
    if (!inst) {
      return { state: 'unknown', startedAt: null, restartCount: 0, memoryMb: null, lastError: null, pid: null };
    }
    return {
      state: inst.state,
      startedAt: inst.pid === null ? null : inst.startedAt,
      restartCount: inst.restartCount,
      memoryMb: inst.pid === null ? null : inst.lastMemoryMb,
      lastError: inst.lastError,
      pid: inst.pid,
    };
  }

  logTailFor(scheduleId: string): { lines: string[]; restartMarkers: Array<{ afterLine: number; count: number }> } | null {
    const tail = this.stderrTailFor(scheduleId);
    if (tail == null) return null;
    const lines: string[] = [];
    const restartMarkers: Array<{ afterLine: number; count: number }> = [];
    for (const line of tail ? tail.split('\n') : []) {
      const marker = /^--- 重启 #(\d+) ---$/.exec(line);
      if (marker) restartMarkers.push({ afterLine: lines.length, count: Number(marker[1]) });
      else lines.push(line);
    }
    return { lines, restartMarkers };
  }

  stderrTailFor(scheduleId: string): string | null {
    return this.instances.get(scheduleId)?.executor?.stderrTail ?? null;
  }

  dispose(): void {
    this.shuttingDown = true;
    this.clearWatchdog();
    for (const inst of this.instances.values()) {
      inst.desired = false;
      inst.stopping = true;
      if (inst.generation > 0) this.finalizeCapabilityCalls(residentRunId(inst));
      this.settleReady(inst, abortError());
      this.clearBackoff(inst);
      this.clearStartDeadline(inst);
      this.clearScheduleDeadline(inst);
      inst.executor?.kill();
    }
    this.instances.clear();
  }

  private instanceFor(schedule: Schedule, config: Required<ScheduleResidentConfig>): Instance {
    const existing = this.instances.get(schedule.id);
    if (existing) {
      existing.schedule = schedule;
      this.armScheduleDeadline(existing);
      existing.config = config;
      return existing;
    }
    const inst: Instance = {
      schedule,
      config,
      generation: 0,
      confirmedStoppedGeneration: null,
      state: 'stopped',
      everReady: false,
      startTimedOut: false,
      desired: false,
      stopping: false,
      panelStopped: false,
      eventCancelled: false,
      executor: null,
      pid: null,
      startedAt: null,
      restartCount: 0,
      restartTimestamps: [],
      lastError: null,
      lastActivityAt: this.now(),
      consecutiveMemoryOver: 0,
      lastMemoryMb: null,
      lastMemorySampleAt: 0,
      nextSeq: 0,
      attempt: 0,
      readyAt: null,
      circuitUntil: null,
      hardCircuit: false,
      backoffTimer: null,
      startDeadlineTimer: null,
      scheduleDeadline: null,
      restartScheduledGeneration: null,
      starting: null,
      readyWaiters: [],
      pendingEvent: null,
      releaseWaiters: [],
      stopJob: null,
      leaseWrite: null,
      pendingRelease: null,
      releaseVersion: 0,
      capabilityController: new AbortController(),
    };
    this.instances.set(schedule.id, inst);
    this.ensureWatchdog();
    return inst;
  }

  private async ensureReady(
    inst: Instance,
    signal: AbortSignal,
    waitMs: number,
  ): Promise<void> {
    if (inst.stopping || inst.stopJob) throw stopUnconfirmed('Previous resident executor is stopping');
    if (inst.executor?.hasTerminated && !inst.executor.hasExited) throw stopUnconfirmed(inst.lastError ?? undefined);
    if (inst.executor && !inst.executor.hasExited && (inst.state === 'ready' || inst.state === 'busy')) {
      return;
    }
    if (inst.state === 'circuit_open') {
      if (inst.hardCircuit) {
        throw codeError('RESIDENT_CIRCUIT_OPEN', '执行体已熔断，需要手动重启');
      }
      if (inst.circuitUntil !== null && this.now() < inst.circuitUntil) {
        throw codeError('RESIDENT_CIRCUIT_OPEN', '执行体已熔断，冷却后自动重试');
      }
    }
    if (inst.starting) {
      await this.waitForReady(inst, signal, waitMs);
      return;
    }
    if (inst.executor && !inst.executor.hasExited) {
      if (inst.state === 'ready' || inst.state === 'busy') return;
      this.killExecutor(inst, 'stale-state');
    }
    if (inst.backoffTimer) {
      await this.waitForReady(inst, signal, waitMs);
      return;
    }
    await this.startInstance(inst, signal);
  }

  private waitForReady(inst: Instance, signal: AbortSignal, waitMs: number): Promise<void> {
    if (inst.executor?.hasTerminated && !inst.executor.hasExited) return Promise.reject(stopUnconfirmed(inst.lastError ?? undefined));
    if (inst.state === 'ready' || inst.state === 'busy') return Promise.resolve();
    if (inst.state === 'circuit_open' && inst.hardCircuit) {
      return Promise.reject(codeError('RESIDENT_CIRCUIT_OPEN', '执行体已熔断，需要手动重启'));
    }
    if (signal.aborted) return Promise.reject(abortError());
    return this.subscribeReady(inst, signal, waitMs);
  }

  private subscribeReady(inst: Instance, signal?: AbortSignal, waitMs?: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const index = inst.readyWaiters.indexOf(waiter);
        if (index >= 0) inst.readyWaiters.splice(index, 1);
        if (error) reject(error);
        else resolve();
      };
      const waiter = {
        resolve: () => finish(),
        reject: (error: Error) => finish(error),
      };
      const onAbort = () => finish(abortError());
      const timer = waitMs === undefined ? undefined : setTimeout(() => {
        finish(new Error(`执行体未在 ${waitMs}ms 内就绪`));
      }, waitMs);
      inst.readyWaiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private settleReady(inst: Instance, error?: Error): void {
    const waiters = inst.readyWaiters.splice(0);
    for (const waiter of waiters) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  }

  private async startInstance(inst: Instance, signal?: AbortSignal): Promise<void> {
    if (this.shuttingDown) throw new Error('resident supervisor is shutting down');
    if (this.deps.isPassive?.()) {
      throw codeError('RESIDENT_PASSIVE_INSTANCE', '后台实例不能接管常驻执行体');
    }
    if (signal?.aborted) throw abortError();
    if (this.scheduleUpdateBarriers.has(inst.schedule.id)) throw stopUnconfirmed('Resident schedule update in progress');
    if (inst.starting) return inst.starting;
    if (inst.stopJob || (inst.executor && !inst.executor.hasExited)) {
      throw stopUnconfirmed();
    }
    const command = inst.schedule.scriptConfig?.command?.trim();
    if (!command) throw new Error('持续运行脚本缺少可执行命令');
    if (!inst.schedule.workingDir?.trim()) throw new Error('持续运行脚本需要本机项目工作目录');

    if (inst.stopping || !inst.desired) throw abortError();
    const deadlineController = new AbortController();
    const releaseVersion = inst.releaseVersion;
    const scheduleDeadline = { controller: deadlineController, timer: null, revision: 0, detachable: true };
    inst.scheduleDeadline = scheduleDeadline;
    this.armScheduleDeadline(inst);
    const job = (async () => {
      const admissionSignal = signal ? AbortSignal.any([signal, deadlineController.signal]) : deadlineController.signal;
      const invalidStart = () => admissionSignal.aborted || this.shuttingDown || inst.stopping || !inst.desired ||
        inst.releaseVersion !== releaseVersion || inst.scheduleDeadline !== scheduleDeadline;
      if (invalidStart()) throw abortError();
      try {
        if (!inst.executor) await this.sweepOrphans();
      } catch (error) {
        if (admissionSignal.aborted) throw abortError();
        throw error;
      }
      if (invalidStart()) throw abortError();
      if (this.deps.admitGeneration) {
        let blocked: FireResult | null;
        try {
          blocked = await this.deps.admitGeneration(inst.schedule, admissionSignal);
        } catch (error) {
          if (admissionSignal.aborted) throw abortError();
          throw error;
        }
        if (invalidStart()) throw abortError();
        if (blocked) {
          const error = new ResidentAdmissionDenied(blocked);
          this.settleReady(inst, error);
          throw error;
        }
      }
      if (invalidStart()) throw abortError();
      scheduleDeadline.detachable = false;
      if (inst.pendingRelease) await this.flushLease(inst, inst.pendingRelease);
      if (invalidStart()) throw abortError();
      let nativeOwner: NativeResidentOwner | undefined;
      let lease: ResidentLease | null;
      if (this.deps.nativeScope) {
        const bootIdentity = await readLocalBoot();
        if (invalidStart()) throw abortError();
        if (!bootIdentity?.includes(':win32:')) throw stopUnconfirmed('Resident boot identity unavailable');
        const previous = await this.deps.leaseStore.read(inst.schedule.id);
        if (invalidStart()) throw abortError();
        const identity = { scheduleId: inst.schedule.id, generation: (previous?.generation ?? 0) + 1, bootIdentity, scopeNonce: randomUUID() };
        await mkdir(this.deps.nativeScope.receiptDirectory, { recursive: true, mode: 0o700 });
        if (invalidStart()) throw abortError();
        nativeOwner = new NativeResidentOwner(this.deps.nativeScope.executable, identity,
          join(this.deps.nativeScope.receiptDirectory, `${identity.scopeNonce}.json`));
        try {
          await nativeOwner.prepare();
          if (invalidStart()) {
            await nativeOwner.release();
            throw abortError();
          }
          lease = await this.deps.leaseStore.takeover(inst.schedule.id, this.now(), identity);
        } catch (error) {
          nativeOwner.child.kill();
          throw error;
        }
        if (!lease) {
          await nativeOwner.release();
        } else {
          if (lease.scheduleId !== identity.scheduleId || lease.generation !== identity.generation ||
              lease.bootIdentity !== identity.bootIdentity || lease.scopeNonce !== identity.scopeNonce) {
            await nativeOwner.release();
            throw stopUnconfirmed('Resident reservation identity mismatch');
          }
          inst.generation = lease.generation;
          inst.confirmedStoppedGeneration = null;
          try {
            if (invalidStart()) throw abortError();
            await nativeOwner.commit();
          } catch (error) {
            await nativeOwner.release();
            await this.recordStopped(inst);
            throw error;
          }
        }
      } else {
        lease = await this.deps.leaseStore.takeover(inst.schedule.id, this.now());
      }
      if (!lease) {
        const current = await this.deps.leaseStore.read(inst.schedule.id);
        if (current && !canTakeoverLease(current)) {
          throw stopUnconfirmed('无法接管执行体：旧租约退出未确认');
        }
        throw codeError('RESIDENT_GENERATION_CONFLICT', '另一个实例抢先接管了执行体');
      }
      inst.generation = lease.generation;
      inst.confirmedStoppedGeneration = null;
      inst.capabilityController = new AbortController();
      if (invalidStart()) {
        if (nativeOwner) await nativeOwner.release();
        await this.recordStopped(inst);
        throw abortError();
      }
      inst.restartCount = lease.restartCount;
      inst.restartTimestamps = lease.restartTimestamps;
      inst.lastError = null;
      inst.state = 'starting';
      inst.everReady = false;
      inst.startTimedOut = false;
      inst.consecutiveMemoryOver = 0;
      inst.lastActivityAt = this.now();
      inst.startedAt = null;
      inst.pid = null;
      let executor: ResidentScriptExecutor | null = null;
      const stillCurrent = () => executor !== null && inst.executor === executor;
      let worktreeLease: WorktreeRuntimeLease | null = null;
      let worktreeLeaseReleasing = false;
      const recordedRuntimePids = new Set<number>();
      const releaseWorktreeLease = (): void => {
        const lease = worktreeLease;
        worktreeLease = null;
        if (!lease || worktreeLeaseReleasing) return;
        worktreeLeaseReleasing = true;
        void this.worktreeLease.release(lease).catch(error => {
          this.deps.logger?.warn?.('[resident-supervisor] worktree runtime lease release failed', {
            scheduleId: inst.schedule.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      };
      const recordRuntimeChild = (pid: number | null | undefined): void => {
        if (!worktreeLease || pid === null || pid === undefined || !Number.isSafeInteger(pid) || pid <= 0
          || recordedRuntimePids.has(pid)) return;
        recordedRuntimePids.add(pid);
        this.worktreeLease.recordChild(worktreeLease, pid);
      };
      let terminalDelivered = false;
      let leaseConfirmed = false;
      let readyBeforeLease = false;
      let readyWriteStarted = false;
      const publishReady = () => {
        if (readyWriteStarted) return;
        readyWriteStarted = true;
        void this.handleReady(inst).catch(error => {
          if (!stillCurrent()) return;
          inst.desired = false;
          inst.stopping = true;
          this.settleReady(inst, error instanceof Error ? error : new Error(String(error)));
          this.killExecutor(inst, 'ready-lease-write-failed');
        });
      };
      const reportTermination = (error: Error) => {
        if (!stillCurrent() || terminalDelivered) return;
        terminalDelivered = true;
        this.handleExecutorTerminated(inst, error);
      };
      const previousStderr = inst.executor?.stderrTail ?? '';
      const workingDir = inst.schedule.workingDir?.trim() ?? '';
      try {
        worktreeLease = await this.worktreeLease.acquire(`resident:${inst.schedule.id}:${lease.generation}`, workingDir);
        if (invalidStart()) throw abortError();
        if (nativeOwner) recordRuntimeChild(nativeOwner.child.pid);
        executor = this.createExecutor({
        initialStderrLines: previousStderr ? previousStderr.split('\n') : undefined,
        ...((nativeOwner || process.platform !== 'win32') ? { processFactory: nativeOwner ? nativeResidentProcessFactory(nativeOwner, () => ({
          allowed: !invalidStart() && inst.generation === lease.generation &&
            (inst.schedule.expireAt === undefined || (Number.isSafeInteger(inst.schedule.expireAt) && inst.schedule.expireAt >= 0)),
          deadline: inst.schedule.expireAt ?? null,
        })) : (command, cwd, env, addon, posixOwner) => spawnResidentProcess(command, cwd, env, addon, posixOwner, () => ({
          allowed: !invalidStart() && inst.generation === lease.generation &&
            (inst.schedule.expireAt === undefined || (Number.isSafeInteger(inst.schedule.expireAt) && inst.schedule.expireAt >= 0)),
          deadline: inst.schedule.expireAt ?? null,
        })) } : {}),
        schedule: {
          id: inst.schedule.id,
          name: inst.schedule.name,
          scriptConfig: inst.schedule.scriptConfig
            ? { command: inst.schedule.scriptConfig.command, timeoutSec: inst.schedule.scriptConfig.timeoutMs }
            : null,
          workingDir,
          targetSessionId: inst.schedule.targetSessionId,
        },
        runId: residentRunId(inst),
        firedAt: this.now(),
        heartbeatIntervalMs: inst.config.heartbeatIntervalMs,
        handleCall: (method, params) => {
          if (!stillCurrent()) return Promise.reject(codeError('STALE_GENERATION', '执行体代次已失效'));
          if (inst.stopping || (inst.schedule.expireAt !== undefined && !(this.now() < inst.schedule.expireAt))) {
            return Promise.reject(codeError('EVENT_FINISHED', '执行体正在停止，不能继续调用能力'));
          }
          if (!leaseConfirmed || (inst.state !== 'ready' && inst.state !== 'busy')) return Promise.reject(codeError('RESIDENT_LEASE_UNCONFIRMED', '执行体就绪租约尚未确认'));
          if (inst.eventCancelled) {
            return Promise.reject(codeError('EVENT_FINISHED', '事件已取消或结束，不能继续调用能力'));
          }
          inst.lastActivityAt = this.now();
          return this.deps.callCapability({
            schedule: inst.schedule,
            generation: inst.generation,
            runId: residentRunId(inst),
            signal: inst.capabilityController.signal,
            method,
            params,
          });
        },
        onReady: () => {
          if (!stillCurrent()) return;
          recordRuntimeChild(executor?.pid);
          if (!leaseConfirmed) readyBeforeLease = true;
          else publishReady();
        },
        onHeartbeat: frame => {
          if (stillCurrent()) this.handleHeartbeat(inst, frame);
        },
        onComplete: frame => {
          if (stillCurrent()) this.handleComplete(inst, frame);
        },
        onViolation: message => {
          if (stillCurrent()) this.handleViolation(inst, message);
        },
        onTerminated: reportTermination,
        onExit: info => {
          releaseWorktreeLease();
          if (!stillCurrent()) return;
          reportTermination(new Error(`执行体已退出（${info.error?.message ?? (info.signal ? `signal=${info.signal}` : `code=${info.code ?? 'null'}`)}）`));
          this.handleExecutorExit(inst, info);
        },
        });
      } catch (error) {
        releaseWorktreeLease();
        if (nativeOwner) await nativeOwner.release();
        await this.recordStopped(inst);
        throw error;
      }
      inst.executor = executor;
      try {
        if (inst.stopping) {
          executor.sendStop('release');
        }
        if (inst.restartCount > 0) executor.appendRestartMarker(`重启 #${inst.restartCount}`);
        executor.start();
      } catch (error) {
        inst.desired = false;
        inst.stopping = true;
        this.killExecutor(inst, 'synchronous-start-failed');
        if (!executor.pid) releaseWorktreeLease();
        throw error;
      }
      inst.pid = executor.pid;
      inst.startedAt = executor.startedAt;
      recordRuntimeChild(inst.pid);
      this.armStartDeadline(inst);
      try {
        await this.flushLease(inst, {
          state: 'starting',
          pid: inst.pid,
          startedAt: inst.startedAt,
          restartCount: inst.restartCount,
          restartTimestamps: inst.restartTimestamps,
        }, true);
      } catch (error) {
        inst.desired = false;
        inst.stopping = true;
        this.settleReady(inst, error instanceof Error ? error : new Error(String(error)));
        this.killExecutor(inst, 'startup-lease-write-failed');
        throw error;
      }
      leaseConfirmed = true;
      if (readyBeforeLease) publishReady();
      await this.waitForStartOutcome(inst, signal);
    })();
    if (!deadlineController.signal.aborted || !scheduleDeadline.detachable) inst.starting = job;
    void job.finally(() => {
      if (inst.scheduleDeadline === scheduleDeadline) this.clearScheduleDeadline(inst);
      if (inst.starting === job) inst.starting = null;
    }).catch(() => {});
    const waitSignal = signal ? AbortSignal.any([signal, deadlineController.signal]) : deadlineController.signal;
    if (waitSignal.aborted) throw abortError();
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(abortError());
      waitSignal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([job, aborted]);
    } finally {
      if (onAbort) waitSignal.removeEventListener('abort', onAbort);
    }
  }

  private clearScheduleDeadline(inst: Instance): void {
    const deadline = inst.scheduleDeadline;
    if (!deadline) return;
    if (deadline.timer !== null) clearTimeout(deadline.timer);
    deadline.revision++;
    inst.scheduleDeadline = null;
  }

  private armScheduleDeadline(inst: Instance): void {
    const deadline = inst.scheduleDeadline;
    if (!deadline) return;
    if (deadline.timer !== null) clearTimeout(deadline.timer);
    deadline.timer = null;
    const revision = ++deadline.revision;
    const check = () => {
      if (inst.scheduleDeadline !== deadline || deadline.revision !== revision) return;
      deadline.timer = null;
      const expireAt = inst.schedule.expireAt;
      if (expireAt === undefined) return;
      const delay = expireAt - this.now();
      if (delay > 0) {
        deadline.timer = setTimeout(check, Math.min(delay, 2_147_483_647));
        return;
      }
      deadline.controller.abort();
      if (deadline.detachable) inst.starting = null;
      inst.desired = false;
      inst.stopping = true;
      this.clearBackoff(inst);
      this.settleReady(inst, abortError());
      if (inst.executor && !inst.executor.hasExited) this.killExecutor(inst, 'schedule-expired-during-start');
    };
    check();
  }

  private waitForStartOutcome(inst: Instance, signal?: AbortSignal): Promise<void> {
    if (inst.stopping || this.shuttingDown) return Promise.reject(abortError());
    if (inst.startTimedOut) return Promise.reject(new Error(inst.lastError ?? '启动超时'));
    if (inst.executor?.hasTerminated && !inst.executor.hasExited) return Promise.reject(stopUnconfirmed(inst.lastError ?? undefined));
    if (inst.state === 'ready' || inst.state === 'busy') return Promise.resolve();
    if (inst.state === 'circuit_open' || inst.state === 'failed' || inst.state === 'stopped') {
      return Promise.reject(new Error(inst.lastError ?? '执行体启动失败'));
    }
    if (signal?.aborted) return Promise.reject(abortError());
    return this.subscribeReady(inst, signal);
  }

  private armStartDeadline(inst: Instance): void {
    this.clearStartDeadline(inst);
    inst.startDeadlineTimer = setTimeout(() => {
      inst.startDeadlineTimer = null;
      if (!inst.executor || inst.executor.hasExited) return;
      if (inst.state === 'ready' || inst.state === 'busy') return;
      inst.lastError = '执行体启动超时';
      inst.startTimedOut = true;
      this.settleReady(inst, new Error(inst.lastError));
      this.killExecutor(inst, 'start-timeout');
    }, inst.config.startTimeoutMs);
    inst.startDeadlineTimer.unref?.();
  }

  private clearStartDeadline(inst: Instance): void {
    if (!inst.startDeadlineTimer) return;
    clearTimeout(inst.startDeadlineTimer);
    inst.startDeadlineTimer = null;
  }

  private async handleReady(inst: Instance): Promise<void> {
    const executor = inst.executor;
    const generation = inst.generation;
    if (!executor || executor.hasExited) return;
    this.armScheduleDeadline(inst);
    if (inst.startTimedOut || inst.stopping || inst.state !== 'starting') return;
    inst.pid = executor.pid;
    inst.startedAt = executor.startedAt;
    if (inst.circuitUntil !== null) {
      inst.circuitUntil = null;
      inst.hardCircuit = false;
      inst.restartTimestamps = [];
      inst.restartCount = 0;
    }
    await this.flushLease(inst, {
      state: 'ready',
      pid: inst.pid,
      startedAt: inst.startedAt,
      restartCount: inst.restartCount,
      restartTimestamps: inst.restartTimestamps,
    }, true);
    if (inst.executor !== executor || inst.generation !== generation || executor.hasExited || executor.hasTerminated ||
        inst.stopping || inst.startTimedOut || inst.state !== 'starting' || this.shuttingDown) return;
    this.armScheduleDeadline(inst);
    if (inst.stopping) return;
    this.clearStartDeadline(inst);
    inst.state = 'ready';
    inst.everReady = true;
    inst.startTimedOut = false;
    inst.readyAt = this.now();
    inst.lastActivityAt = this.now();
    this.settleReady(inst);
  }

  private handleHeartbeat(inst: Instance, frame: { memoryBytes?: number }): void {
    inst.lastActivityAt = this.now();
    if (typeof frame.memoryBytes === 'number' && Number.isFinite(frame.memoryBytes)) {
      inst.lastMemoryMb = Math.round(frame.memoryBytes / (1024 * 1024));
    }
  }

  private handleComplete(inst: Instance, frame: { resultText?: string; quiet?: boolean }): void {
    const unexpected = !inst.stopping;
    if (inst.pendingEvent) {
      const pending = inst.pendingEvent;
      inst.pendingEvent = null;
      pending.reject(new Error('执行体在事件完成前结束'));
      this.finalizeCapabilityCalls(pending.capabilityRunId);
    }
    if (unexpected) {
      inst.state = 'completed';
      inst.desired = false;
      inst.lastError = null;
      this.clearBackoff(inst);
      void this.flushLease(inst, { state: 'completed', pid: inst.pid });
      void Promise.resolve(this.deps.expireSchedule?.(inst.schedule, frame.resultText ?? '执行体已结束')).catch(error => {
        this.deps.logger?.warn?.('[resident-supervisor] expire after complete failed', {
          scheduleId: inst.schedule.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    inst.executor?.finishLifecycle();
  }

  private finalizeCapabilityCalls(runId: string): void {
    if (!runId) return;
    for (const inst of this.instances.values()) {
      if (inst.generation > 0 && residentRunId(inst) === runId) inst.capabilityController.abort();
    }
    try {
      this.deps.finalizeCapabilityCalls?.(runId);
    } catch (error) {
      this.deps.logger?.warn?.('[resident-supervisor] finalize capability calls failed', {
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleViolation(inst: Instance, message: string): void {
    this.deps.logger?.warn?.('[resident-supervisor] protocol violation', {
      scheduleId: inst.schedule.id,
      generation: inst.generation,
      message,
    });
    inst.lastError = message;
    this.killExecutor(inst, 'protocol-violation');
  }

  private handleExecutorTerminated(inst: Instance, error: Error): void {
    this.clearStartDeadline(inst);
    if (inst.state !== 'completed' && !inst.stopping) {
      inst.state = 'failed';
      if (!inst.startTimedOut) inst.lastError = error.message;
    }
    if (inst.pendingEvent) {
      const pending = inst.pendingEvent;
      inst.pendingEvent = null;
      pending.reject(error);
    }
    this.finalizeCapabilityCalls(residentRunId(inst));
    this.settleReady(inst, error);
  }

  private handleExecutorExit(
    inst: Instance,
    info: { code: number | null; signal: NodeJS.Signals | null; error?: Error },
  ): void {
    inst.pid = null;
    if (inst.stopping) {
      if (inst.stopJob) {
        for (const waiter of inst.releaseWaiters.splice(0)) waiter();
      } else {
        void this.recordStopped(inst, new Error('执行体已停止')).catch(() => {});
      }
      return;
    }
    if (inst.state === 'completed') {
      this.settleReady(inst);
      void this.flushLease(inst, { state: 'completed', pid: null, startedAt: null }).catch(() => {});
      return;
    }
    if (inst.restartScheduledGeneration === inst.generation) return;
    const dropped = inst.executor?.stderrDroppedCount ?? 0;
    const detail = (info.error?.message ?? (info.signal ? `signal=${info.signal}` : `code=${info.code ?? 'null'}`)) +
      (dropped > 0 ? `；stderr 超过每秒上限，丢弃 ${dropped} 行` : '');
    if (!inst.everReady) {
      if (!inst.startTimedOut) {
        inst.lastError = `未发出 ready 就结束（${detail}）`;
        this.settleReady(inst, new Error(inst.lastError));
        this.openCircuit(inst, inst.lastError, true);
        return;
      }
      inst.lastError = `启动超时（${inst.config.startTimeoutMs}ms）`;
      inst.startTimedOut = false;
    } else {
      inst.state = 'failed';
      inst.lastError = `执行体退出（${detail}）`;
      if (inst.readyAt !== null && this.now() - inst.readyAt >= STABLE_READY_MS) {
        inst.attempt = 0;
      }
      inst.readyAt = null;
    }
    this.settleReady(inst, new Error(inst.lastError));
    if (!inst.desired || this.shuttingDown) {
      void this.flushLease(inst, { state: 'failed', pid: null, startedAt: null }).catch(() => {});
      return;
    }
    this.scheduleRestart(inst, inst.lastError);
  }

  private scheduleRestart(inst: Instance, reason: string, countFailure = true): void {
    if (!inst.desired || this.shuttingDown) return;
    if (inst.executor && !inst.executor.hasExited) {
      inst.state = 'failed';
      inst.lastError = reason;
      return;
    }
    if (countFailure) {
      const now = this.now();
      const recent = inst.restartTimestamps.filter(at => now - at < ONE_HOUR_MS);
      if (recent.length + 1 > inst.config.maxRestartsPerHour) {
        this.openCircuit(inst, reason, false);
        return;
      }
      recent.push(now);
      inst.restartTimestamps = recent;
      inst.restartCount += 1;
      inst.attempt += 1;
    }
    inst.state = 'backoff';
    inst.lastError = reason;
    void this.flushLease(inst, {
      state: 'backoff',
      pid: null,
      startedAt: null,
      restartCount: inst.restartCount,
      restartTimestamps: inst.restartTimestamps,
    }).catch(() => {});
    const delay = backoffDelayMs(inst.attempt, this.random);
    this.clearBackoff(inst);
    inst.restartScheduledGeneration = inst.generation;
    inst.backoffTimer = setTimeout(() => {
      inst.backoffTimer = null;
      inst.restartScheduledGeneration = null;
      if (!inst.desired || this.shuttingDown) return;
      void this.startInstance(inst).catch(error => {
        if (error instanceof Error && error.name === 'AbortError') return;
        inst.lastError = error instanceof Error ? error.message : String(error);
        this.deps.logger?.warn?.('[resident-supervisor] restart failed', {
          scheduleId: inst.schedule.id,
          error: inst.lastError,
        });
        if (!inst.desired || this.shuttingDown || inst.restartScheduledGeneration === inst.generation || inst.state === 'circuit_open') return;
        if (error instanceof ResidentAdmissionDenied) {
          this.scheduleRestart(inst, inst.lastError, false);
          return;
        }
        if (!inst.everReady && inst.restartCount === 0) {
          this.openCircuit(inst, inst.lastError, true);
          return;
        }
        this.scheduleRestart(inst, inst.lastError);
      });
    }, delay);
    inst.backoffTimer.unref?.();
  }

  private openCircuit(inst: Instance, reason: string, hard: boolean): void {
    inst.state = 'circuit_open';
    inst.hardCircuit = hard;
    inst.circuitUntil = hard ? null : this.now() + inst.config.breakerCooldownMs;
    inst.lastError = reason;
    this.clearBackoff(inst);
    this.settleReady(inst, new Error(reason));
    void this.flushLease(inst, { state: 'circuit_open', pid: null, startedAt: null }).catch(() => {});
    if (!inst.desired || this.shuttingDown) return;
    Promise.resolve(this.deps.notify?.({ schedule: inst.schedule, kind: 'circuit_open', reason })).catch(error => {
      this.deps.logger?.warn?.('[resident-supervisor] circuit notification failed', {
        scheduleId: inst.schedule.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    this.deps.logger?.warn?.('[resident-supervisor] circuit open', {
      scheduleId: inst.schedule.id,
      reason,
      hard,
    });
  }

  private stopInstance(inst: Instance, signal: AbortSignal, graceMs: number): Promise<void> {
    if (inst.stopJob) return inst.stopJob;
    const job = this.performStop(inst, signal, graceMs).finally(() => {
      if (inst.stopJob === job) inst.stopJob = null;
    });
    inst.stopJob = job;
    return job;
  }

  private async performStop(inst: Instance, signal: AbortSignal, graceMs: number): Promise<void> {
    this.clearBackoff(inst);
    this.clearStartDeadline(inst);
    this.settleReady(inst, abortError());
    let executor = inst.executor;
    const starting = inst.starting;
    if ((!executor || executor.hasExited) && starting) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        starting.then(() => true, () => true),
        new Promise<false>(resolve => {
          timer = setTimeout(() => resolve(false), Math.min(graceMs, 2_000));
        }),
      ]).finally(() => clearTimeout(timer));
      executor = inst.executor;
      if ((!executor || executor.hasExited) && !settled) {
        throw stopUnconfirmed('Previous resident executor start is still pending');
      }
    }
    if (!executor || executor.hasExited) {
      if (inst.state === 'stopped' && inst.confirmedStoppedGeneration === inst.generation &&
          !inst.starting && !inst.pendingRelease && !inst.leaseWrite) return;
      await this.recordStopped(inst, new Error('执行体已停止'));
      return;
    }
    inst.state = 'stopping';
    const stoppingWrite = this.flushLease(inst, { state: 'stopping' });
    executor.sendStop('release');
    const exited = await this.raceRelease(inst, signal, graceMs);
    if (!exited) {
      const killed = await this.killAndWait(executor, 1_000);
      if (!killed) {
        this.deps.logger?.warn?.('[resident-supervisor] executor tree did not exit after kill', {
          scheduleId: inst.schedule.id,
          pid: executor.pid,
        });
        throw stopUnconfirmed();
      }
    }
    await stoppingWrite;
    await this.recordStopped(inst, new Error('执行体已停止'));
  }

  private async recordStopped(inst: Instance, readyError?: Error): Promise<void> {
    const generation = inst.generation;
    const executor = inst.executor;
    inst.state = 'stopping';
    inst.pid = null;
    inst.startedAt = null;
    this.settleReady(inst, readyError);
    for (const waiter of inst.releaseWaiters.splice(0)) waiter();
    if (generation > 0) {
      await this.flushLease(inst, { state: 'stopped', pid: null, startedAt: null }, true);
    }
    if (inst.generation === generation && inst.executor === executor) {
      if (!inst.pendingRelease && !inst.leaseWrite) inst.confirmedStoppedGeneration = generation;
      inst.state = 'stopped';
    }
  }

  private async killAndWait(executor: ResidentScriptExecutor, budgetMs: number): Promise<boolean> {
    executor.kill();
    return (await executor.waitForExit(budgetMs)) !== null;
  }

  private raceRelease(inst: Instance, signal: AbortSignal, graceMs: number): Promise<boolean> {
    if (!inst.executor || inst.executor.hasExited) return Promise.resolve(true);
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      let settled = false;
      const finish = (exited: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        const index = inst.releaseWaiters.indexOf(waiter);
        if (index >= 0) inst.releaseWaiters.splice(index, 1);
        resolve(exited);
      };
      const waiter = () => finish(true);
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), graceMs);
      inst.releaseWaiters.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private killExecutor(inst: Instance, reason: string): void {
    const executor = inst.executor;
    if (!executor || executor.hasExited) return;
    this.deps.logger?.warn?.('[resident-supervisor] killing executor', {
      scheduleId: inst.schedule.id,
      reason,
      pid: executor.pid,
    });
    executor.kill();
  }

  private clearBackoff(inst: Instance): void {
    if (inst.backoffTimer) {
      clearTimeout(inst.backoffTimer);
      inst.backoffTimer = null;
    }
    inst.restartScheduledGeneration = null;
  }

  private flushLease(inst: Instance, patch: ResidentLeasePatch, required = false): Promise<void> {
    const generation = inst.generation;
    if (generation <= 0) return Promise.resolve();
    if (patch.state !== 'stopped') inst.confirmedStoppedGeneration = null;
    const releasing = patch.pid === null && patch.startedAt === null &&
      (patch.state === 'stopped' || patch.state === 'completed' || patch.state === 'failed' ||
        patch.state === 'backoff' || patch.state === 'circuit_open');
    if (releasing && inst.pendingRelease === patch && inst.leaseWrite) return inst.leaseWrite;
    if (releasing) inst.pendingRelease = patch;
    const write = async () => {
      try {
        if (releasing && inst.generation === generation && inst.executor && !inst.executor.hasExited) {
          throw stopUnconfirmed('Resident executor exit is not confirmed');
        }
        const ok = await this.deps.leaseStore.update(inst.schedule.id, generation, patch);
        if (!ok) {
          this.deps.logger?.warn?.('[resident-supervisor] lease generation superseded', {
            scheduleId: inst.schedule.id,
            generation,
          });
          if (inst.generation === generation) this.retireSuperseded(inst);
          if (required) throw stopUnconfirmed('Resident lease generation superseded');
        }
        if (inst.pendingRelease === patch) inst.pendingRelease = null;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.logger?.warn?.('[resident-supervisor] lease write failed', {
          scheduleId: inst.schedule.id,
          error: message,
        });
        if (releasing || required) throw stopUnconfirmed(`Resident lease ${releasing ? 'release' : 'write'} failed: ${message}`);
      }
    };
    const previous = inst.leaseWrite;
    const job = (previous ? previous.then(write, write) : write()).finally(() => {
      if (inst.leaseWrite === job) inst.leaseWrite = null;
    });
    inst.leaseWrite = job;
    return job;
  }

  private retireSuperseded(inst: Instance): void {
    inst.desired = false;
    inst.stopping = true;
    if (inst.generation > 0) this.finalizeCapabilityCalls(residentRunId(inst));
    this.clearBackoff(inst);
    if (inst.executor && !inst.executor.hasExited) {
      this.killExecutor(inst, 'generation-superseded');
      return;
    }
    inst.state = 'stopping';
    inst.pid = null;
    this.settleReady(inst, new Error('generation superseded'));
  }

  private ensureWatchdog(): void {
    if (this.watchdog) return;
    this.lastTickAt = this.now();
    this.watchdog = setInterval(() => {
      this.tickWatchdog().catch(error => {
        this.deps.logger?.warn?.('[resident-supervisor] watchdog error', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, WATCHDOG_INTERVAL_MS);
    this.watchdog.unref?.();
  }

  private clearWatchdog(): void {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  private async tickWatchdog(): Promise<void> {
    const now = this.now();
    const suspended = this.lastTickAt > 0 && now - this.lastTickAt > this.suspendGapMs;
    this.lastTickAt = now;
    const ids = [...this.instances.keys()];
    for (const id of ids) {
      const inst = this.instances.get(id);
      if (!inst) continue;
      if (inst.pendingRelease && !inst.leaseWrite && !inst.stopJob && (!inst.executor || inst.executor.hasExited)) {
        const patch = inst.pendingRelease;
        const generation = inst.generation;
        void this.flushLease(inst, patch, true).then(() => {
          if (patch.state === 'stopped' && inst.generation === generation && inst.state === 'stopping' &&
              !inst.pendingRelease && !inst.leaseWrite && (!inst.executor || inst.executor.hasExited)) {
            inst.confirmedStoppedGeneration = generation;
            inst.state = 'stopped';
          }
        }).catch(() => {});
      }
      if (inst.executor && !inst.executor.hasExited &&
          (inst.executor.hasTerminated || inst.state === 'failed' || inst.state === 'circuit_open')) {
        inst.executor.kill();
        continue;
      }
      if (inst.state === 'completed' || inst.state === 'failed') continue;
      if (inst.state === 'circuit_open' && !inst.hardCircuit && inst.circuitUntil !== null &&
        now >= inst.circuitUntil && inst.desired && !inst.stopping && !this.shuttingDown) {
        void this.startInstance(inst).catch(error => {
          if (!inst.desired || inst.stopping || this.shuttingDown) {
            inst.state = 'stopped';
            inst.lastError = null;
            this.settleReady(inst, new Error('执行体已停止'));
            return;
          }
          inst.lastError = error instanceof Error ? error.message : String(error);
          if (error instanceof ResidentAdmissionDenied) {
            inst.circuitUntil = this.now() + inst.config.breakerCooldownMs;
            return;
          }
          this.openCircuit(inst, inst.lastError, false);
        });
        continue;
      }
      if (inst.generation > 0 && inst.state !== 'stopped' && inst.state !== 'circuit_open') {
        try {
          const lease = await this.deps.leaseStore.read(id);
          if (lease && lease.generation > inst.generation) {
            this.deps.logger?.warn?.('[resident-supervisor] superseded generation detected', {
              scheduleId: id,
              mine: inst.generation,
              lease: lease.generation,
            });
            this.retireSuperseded(inst);
            continue;
          }
        } catch {
        }
      }
      const executor = inst.executor;
      if (!executor || executor.hasExited) continue;
      if (suspended) {
        inst.lastActivityAt = now;
        continue;
      }
      if (inst.state === 'starting') continue;
      if (now - inst.lastActivityAt > inst.config.heartbeatTimeoutMs) {
        inst.lastError = `心跳超时（${inst.config.heartbeatTimeoutMs}ms 无帧）`;
        this.killExecutor(inst, 'heartbeat-timeout');
        continue;
      }
      if ((inst.state === 'ready' || inst.state === 'busy') && now - inst.lastMemorySampleAt >= MEMORY_SAMPLE_INTERVAL_MS) {
        inst.lastMemorySampleAt = now;
        const pid = executor.pid;
        if (pid) {
          void this.checkMemoryPressure(inst, pid, inst.generation);
        }
      }
    }
  }

  private async checkMemoryPressure(inst: Instance, pid: number, generation: number): Promise<void> {
    const mb = await this.sampleMemory(pid);
    if (mb === null) return;
    if (inst.generation !== generation || !inst.executor || inst.executor.hasExited) return;
    if (inst.state !== 'ready' && inst.state !== 'busy') return;
    inst.lastMemoryMb = mb;
    if (mb > inst.config.memoryLimitMb) {
      inst.consecutiveMemoryOver += 1;
      if (inst.consecutiveMemoryOver >= MEMORY_LIMIT_STREAK) {
        inst.lastError = `内存连续 ${MEMORY_LIMIT_STREAK} 次超过 ${inst.config.memoryLimitMb}MB`;
        this.killExecutor(inst, 'memory-limit');
      }
    } else {
      inst.consecutiveMemoryOver = 0;
    }
  }

  private async sampleMemory(pid: number): Promise<number | null> {
    try {
      const sample = this.deps.sampleMemoryMb ?? sampleRssMb;
      return await sample(pid);
    } catch {
      return null;
    }
  }

  private eventFor(ctx: FireContext): ResidentStartEvent {
    const trigger: ResidentStartEvent['trigger'] = ctx.webhook ? 'webhook' : ctx.timed ? 'schedule' : 'manual';
    if (ctx.webhook) {
      const first = ctx.webhook.events[0];
      return {
        trigger,
        webhook: first
          ? {
              sender: first.sender ?? '',
              event: first.event ?? '',
              receivedAt: new Date(first.receivedAt ?? Date.now()).toISOString(),
              mergeCount: ctx.webhook.events.length,
            }
          : undefined,
      };
    }
    return { trigger, ...(trigger === 'manual' && ctx.note ? { note: ctx.note } : {}) };
  }
}

const ACTIVE_LEASE_STATES = new Set<ResidentLeaseState>([
  'starting',
  'ready',
  'busy',
  'backoff',
  'stopping',
]);

function residentRunId(inst: Instance): string {
  return `resident:${inst.schedule.id}:g${inst.generation}`;
}

export function backoffDelayMs(attempt: number, random: () => number = Math.random): number {
  const safeAttempt = Math.max(1, Math.min(20, Math.trunc(attempt)));
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (safeAttempt - 1));
  const jitter = base * BACKOFF_JITTER_RATIO * Math.min(1, Math.max(0, random()));
  return Math.round(base + jitter);
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readProcessStartTime(pid: number): Promise<number | null> {
  try {
    if (process.platform === 'win32') {
      const output = await new Promise<string>((resolve, reject) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
          { windowsHide: true },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
      });
      const parsed = Date.parse(output.trim());
      return Number.isFinite(parsed) ? parsed : null;
    }
    if (process.platform === 'linux') {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      const startTicks = Number(fields[19]);
      if (!Number.isFinite(startTicks)) return null;
      const uptime = await readFile('/proc/uptime', 'utf8');
      const uptimeSec = Number(uptime.split(/\s+/)[0]);
      const bootTime = Date.now() - uptimeSec * 1000;
      return bootTime + startTicks * 10;
    }
    const output = await new Promise<string>((resolve, reject) => {
      execFile('ps', ['-o', 'lstart=', '-p', String(pid)], (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });
    const parsed = Date.parse(output.trim());
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function sampleRssMb(pid: number): Promise<number | null> {
  try {
    const treeMb = await sampleProcessTreeMb(pid);
    if (treeMb !== null) return treeMb;
    if (process.platform === 'linux') {
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const match = /VmRSS:\s+(\d+) kB/.exec(status);
      return match ? Number(match[1]) / 1024 : null;
    }
    const output = await new Promise<string>((resolve, reject) => {
      execFile('ps', ['-o', 'rss=', '-p', String(pid)], (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });
    const kb = Number(output.trim());
    return Number.isFinite(kb) ? kb / 1024 : null;
  } catch {
    return null;
  }
}

let processTreeSnapshot: { at: number; rows: Promise<readonly { pid: number; ppid: number; memoryKb: number }[]> } | null = null;

async function sampleProcessTreeMb(pid: number): Promise<number | null> {
  const now = Date.now();
  if (!processTreeSnapshot || now - processTreeSnapshot.at > 5_000) {
    processTreeSnapshot = {
      at: now,
      rows: scanOsProcesses().then(result => result.rows),
    };
  }
  const rows = await processTreeSnapshot.rows;
  const totalKb = sumProcessTreeKb(rows, pid);
  return totalKb === null ? null : totalKb / 1024;
}

export function sumProcessTreeKb(
  rows: readonly { pid: number; ppid: number; memoryKb: number }[],
  rootPid: number,
): number | null {
  const memoryByPid = new Map<number, number>();
  const byParent = new Map<number, number[]>();
  for (const row of rows) {
    memoryByPid.set(row.pid, row.memoryKb);
    const children = byParent.get(row.ppid);
    if (children) children.push(row.pid);
    else byParent.set(row.ppid, [row.pid]);
  }
  if (!memoryByPid.has(rootPid)) return null;
  let totalKb = 0;
  const stack = [rootPid];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    totalKb += memoryByPid.get(current) ?? 0;
    stack.push(...(byParent.get(current) ?? []));
  }
  return totalKb;
}
