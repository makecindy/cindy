/**
 * 持续运行执行体监督器：每个自动化一个执行体对象与一条状态机。
 *
 * 引擎只经两个钩子接触这里（ensure / release），事件仍由 fire() 投递：
 * - ensure：把执行体带到就绪，或让调用方在事件硬上限内失败；
 * - deliver：投递一次事件并等应答（ScriptScheduleRunner 对 resident 分流到此）；
 * - release：停止、宽限、必要时杀树。
 *
 * 保活、退避、熔断、代次相让、孤儿清扫都在本文件；协议细节在
 * resident-script-runner.ts，能力中介在 script-capability-broker.ts。
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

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

import type {
  ResidentLease,
  ResidentLeasePatch,
  ResidentLeaseState,
  ResidentLeaseStore,
} from './resident-lease-store.js';
import { scanOsProcesses } from '../process-monitor/agent-scan.js';
import {
  ResidentScriptExecutor,
  type ResidentExecutorOptions,
  type ResidentStartEvent,
} from './resident-script-runner.js';

/** 事件超时后的取消宽限与停止宽限同源（设计 D3）。 */
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const BACKOFF_JITTER_RATIO = 0.2;
const ONE_HOUR_MS = 60 * 60_000;
/**
 * 「真正跑起来了」的门槛：就绪后活过这段时间才把退避计数清零。
 * 取得比最短退避长一个量级，足以把「握手成功、随即崩」的循环留在指数退避上。
 */
const STABLE_READY_MS = 30_000;
const LEASE_ACTIVITY_FLUSH_MS = 30_000;
const MEMORY_SAMPLE_INTERVAL_MS = 5_000;
const MEMORY_LIMIT_STREAK = 3;
const WATCHDOG_INTERVAL_MS = 1_000;

export type ResidentInstanceState = ResidentLeaseState;

export interface ResidentSupervisorNotify {
  schedule: Schedule;
  kind: 'circuit_open';
  reason: string;
}

export interface ResidentSupervisorDeps {
  leaseStore: ResidentLeaseStore;
  /** 脚本能力调用入口（已绑定授权集合与审计）。 */
  callCapability(input: {
    schedule: Schedule;
    generation: number;
    runId: string;
    method: string;
    params: Record<string, unknown>;
  }): Promise<unknown>;
  /**
   * 回收本 run 仍在途的能力写授权（broker.finalizeActiveCalls）。
   * 事件被取消/超时或执行体退出时调用：这些调用可能永远不交卷，
   * 不回收会让 callId 的写权跨 run 永久有效。
   */
  finalizeCapabilityCalls?: (runId: string) => void;
  logger?: Logger;
  /** 桌面/站内通知；熔断与脚本 notify 共用。 */
  notify?: (input: ResidentSupervisorNotify) => void | Promise<void>;
  /** 脚本做完了：把自动化推进既有「到期」状态（宿主经引擎公开接口实现）。 */
  expireSchedule?: (schedule: Schedule, reason: string) => void | Promise<void>;
  createExecutor?: (options: ResidentExecutorOptions) => ResidentScriptExecutor;
  /** 宿主侧 RSS 采样（MB）；失败返回 null 视为未知。 */
  sampleMemoryMb?: (pid: number) => Promise<number | null>;
  now?: () => number;
  random?: () => number;
  suspendGapMs?: number;
  /** 进程存活探测（测试注入）。 */
  isPidAlive?: (pid: number) => boolean;
  /** 进程启动时间（ms，测试注入）；核对不了返回 null。 */
  readProcessStartTime?: (pid: number) => Promise<number | null>;
  killProcessTree?: (pid: number) => void;
  /**
   * 本实例是否被动（双开时 dev 让位）。被动实例不抢触发器，也不能在启动时
   * 按租约杀掉另一个实例正在监督的执行体。
   */
  isPassive?: () => boolean;
}

interface PendingEvent {
  seq: number;
  /**
   * 回收在途能力调用用的桶键。执行体登记能力调用时用的是实例级
   * `resident:<id>:g<gen>`（见 createExecutor 的 runId），不是调度派发的
   * ctx.runId；两者不同桶，按 ctx.runId 回收清不掉执行体的在途写授权
   * （review P1）。这里直接记实例键，与登记端严格同源。
   */
  capabilityRunId: string;
  reject(error: Error): void;
}

interface Instance {
  schedule: Schedule;
  config: Required<ScheduleResidentConfig>;
  generation: number;
  state: ResidentInstanceState;
  everReady: boolean;
  /** 启动超时已被 watchdog 记账；随后退出走重启而不是「未 ready 硬熔断」。 */
  startTimedOut: boolean;
  desired: boolean;
  stopping: boolean;
  /**
   * 停用/收尾的次数。手动重启会在等待旧进程退出时丢掉 desired，
   * 用这个计数分辨「重启自己放下」和「用户在等待期间停用」。
   */
  stopEpoch: number;
  executor: ResidentScriptExecutor | null;
  pid: number | null;
  startedAt: number | null;
  restartCount: number;
  restartTimestamps: number[];
  lastError: string | null;
  lastActivityAt: number;
  lastLeaseFlushAt: number;
  consecutiveMemoryOver: number;
  memorySamples: number;
  lastMemoryMb: number | null;
  lastMemorySampleAt: number;
  nextSeq: number;
  attempt: number;
  /**
   * 本次就绪的时刻。退避计数只在「上一代就绪后稳定活过 STABLE_READY_MS」时清零：
   * 每次握手就清零会让「能 ready、随即崩」的脚本永远停在最小退避（review P2）。
   */
  readyAt: number | null;
  circuitUntil: number | null;
  hardCircuit: boolean;
  backoffTimer: ReturnType<typeof setTimeout> | null;
  /** 启动期限计时器：与「等待方取消」解耦，只有真正就绪/退出才停。 */
  startDeadlineTimer: ReturnType<typeof setTimeout> | null;
  /** 已为哪一代安排过退避重启；同一代退出与启动等待会同时报错，只能记一次。 */
  restartScheduledGeneration: number | null;
  starting: Promise<void> | null;
  attaching: Promise<void> | null;
  readyWaiters: Array<{ resolve(): void; reject(error: Error): void }>;
  pendingEvent: PendingEvent | null;
  releaseWaiters: Array<() => void>;
  /** 日志分界：boundary 是重启时保留下来的行数，count 是第几次重启。 */
  stderrMarkers: Array<{ boundary: number; count: number }>;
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

export class ResidentSupervisor {
  private readonly instances = new Map<string, Instance>();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly suspendGapMs: number;
  private readonly createExecutor: (options: ResidentExecutorOptions) => ResidentScriptExecutor;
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
  }

  // ===== 引擎钩子 =====

  async ensure(input: EnsureInput): Promise<void> {
    if (this.shuttingDown) throw new Error('resident supervisor is shutting down');
    const inst = this.instanceFor(input.schedule, input.config);
    if (input.signal.aborted) throw abortError();
    // release 会把 stopping 置位直到执行体退出；恢复运行（暂停后重新启用）时，
    // 若旧执行体已经不在，必须清掉这个标记，否则新执行体永远起不来。
    if (!inst.executor || inst.executor.hasExited) inst.stopping = false;
    inst.desired = true;
    await this.ensureReady(inst, input.signal, inst.config.eventHardCapMs, true);
  }

  async release(input: ResidentExecutorReleaseInput): Promise<void> {
    const inst = this.instances.get(input.schedule.id);
    if (!inst) return;
    inst.schedule = input.schedule;
    inst.desired = false;
    inst.stopping = true;
    inst.stopEpoch += 1;
    await this.stopInstance(inst, input.signal, inst.config.stopGraceMs);
  }

  /**
   * 投递一次事件。由 ScriptScheduleRunner 在 resident 模式下调用；引擎已先经
   * ensure 钩子保证就绪，这里仍按硬上限等待以覆盖退避窗口。
   */
  async deliver(schedule: Schedule, ctx: FireContext): Promise<FireResult> {
    if (this.shuttingDown) throw new Error('resident supervisor is shutting down');
    const config = resolveResidentConfig(schedule.residentConfig);
    const inst = this.instanceFor(schedule, config);
    if (ctx.signal.aborted) throw abortError();
    await this.ensureReady(inst, ctx.signal, config.eventHardCapMs, false);
    // ensureReady 期间可能被中止；监听器还没挂上，必须在这里补一次检查。
    if (ctx.signal.aborted) throw abortError();
    const executor = inst.executor;
    if (!executor || executor.hasExited) throw new Error('执行体未就绪');

    const seq = ++inst.nextSeq;
    const event = this.eventFor(ctx);
    inst.state = 'busy';
    inst.lastActivityAt = this.now();
    void this.flushLease(inst, { state: 'busy' });
    const eventPromise = executor.sendEvent(seq, event, ctx.firedAt, ctx.runId);
    const pending = new Promise<never>((_resolve, reject) => {
      inst.pendingEvent = { seq, capabilityRunId: residentRunId(inst), reject };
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
        inst.state = 'ready';
        inst.lastActivityAt = this.now();
        // 内存连续超限只由宿主采样复位：脚本自己报的 memoryBytes 不能清零计数。
        void this.flushLease(inst, { state: 'ready', lastActiveAt: inst.lastActivityAt });
        if (!outcome.frame.ok) {
          const message = outcome.frame.error?.message ?? '执行体报告事件失败';
          throw new Error(message);
        }
        return {
          sessionId: '',
          resultText: outcome.frame.summary ?? '',
          ...(outcome.frame.quiet ? { quiet: true } : {}),
        };
      }
      if (outcome.kind === 'aborted') {
        inst.pendingEvent = null;
        this.finalizeCapabilityCalls(residentRunId(inst));
        executor.sendCancel(seq, 'aborted');
        executor.abandonEvent(seq);
        inst.state = 'ready';
        inst.lastActivityAt = this.now();
        void this.flushLease(inst, { state: 'ready', lastActiveAt: inst.lastActivityAt });
        throw abortError();
      }
      if (outcome.kind === 'timeout') {
        // 先发取消，宽限内应答则按该应答收尾；否则按无响应处置（杀树）。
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
        } else {
          inst.state = 'ready';
        }
        throw new Error(`事件处理超过 ${config.eventHardCapMs}ms 上限`);
      }
      // 执行体在事件完成前主动结束。
      inst.pendingEvent = null;
      inst.lastError = '执行体在事件完成前结束';
      throw new Error('执行体在事件完成前结束');
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (abortHandler) ctx.signal.removeEventListener('abort', abortHandler);
    }
  }

  /** 手动重启：清熔断、立即尝试，不等冷却。 */
  async restart(schedule: Schedule): Promise<void> {
    if (this.shuttingDown || schedule.status !== 'active') return;
    const inst = this.instanceFor(schedule, resolveResidentConfig(schedule.residentConfig));
    const stopEpoch = inst.stopEpoch;
    inst.hardCircuit = false;
    inst.circuitUntil = null;
    inst.attempt = 0;
    this.clearBackoff(inst);
    if (inst.executor && !inst.executor.hasExited) {
      // 主动回收不算意外重启：先关掉 desired，退出回调就不会计数/排退避。
      inst.desired = false;
      const executor = inst.executor;
      executor.kill();
      await executor.waitForExit(inst.config.stopGraceMs);
      this.clearBackoff(inst);
    }
    // 等待旧进程退出期间，用户可能从其他控制端停用了这条自动化：
    // 那是一个更新的决定，重启不能再把 desired/stopping 改回去。
    if (this.shuttingDown || inst.stopEpoch !== stopEpoch) return;
    inst.desired = true;
    inst.stopping = false;
    await this.startInstance(inst);
  }

  /** 应用退出：停止接收事件，全部发停止，预算内等待后杀树；不阻塞调用方超过预算。 */
  shutdown(budgetMs: number): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.clearWatchdog();
    const instances = [...this.instances.values()];
    this.shutdownPromise = Promise.all(instances.map(async inst => {
      inst.desired = false;
      inst.stopping = true;
      this.clearBackoff(inst);
      const budget = Math.max(1, Math.min(budgetMs, inst.config.stopGraceMs));
      // stopInstance 在宽限耗尽后还会等 1s 确认进程树退出；退出预算要把它算进去，
      // 否则应用退出总耗时会超过调用方给的预算。
      const grace = Math.max(1, budget - 1_000);
      await this.stopInstance(inst, new AbortController().signal, grace);
    })).then(() => {});
    return this.shutdownPromise;
  }

  /** 启动时按租约核对并清理上一代执行体。返回清理数量（测试/日志用）。 */
  async sweepOrphans(): Promise<number> {
    if (this.deps.isPassive?.()) {
      // 被动实例与另一个实例共用同一个库：它扫到的 active 租约属于对方，不是孤儿。
      this.deps.logger?.info?.('[resident-supervisor] orphan sweep skipped: passive instance');
      return 0;
    }
    if (this.sweeping) return this.sweeping;
    const job = (async (): Promise<number> => {
      const store = this.deps.leaseStore as ResidentLeaseStore & { list?: () => Promise<ResidentLease[]> };
      const leases = typeof store.list === 'function' ? await store.list() : [];
      let cleaned = 0;
      // 本进程正在监督的执行体不是孤儿：takeover 刚写入同一代租约时，扫到的
      // 就是自己刚起的 pid，误杀会立刻触发重启甚至硬熔断。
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
            await this.deps.leaseStore.update(lease.scheduleId, lease.generation, {
              state: 'stopped',
              pid: null,
              startedAt: null,
              updatedAt: this.now(),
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
          if (this.deps.killProcessTree) this.deps.killProcessTree(lease.pid);
          else killTree(lease.pid);
          await this.deps.leaseStore.update(lease.scheduleId, lease.generation, {
            state: 'stopped',
            pid: null,
            startedAt: null,
            updatedAt: this.now(),
          });
          cleaned += 1;
        } catch (error) {
          this.deps.logger?.warn?.('[resident-supervisor] orphan sweep failed (non-fatal)', {
            scheduleId: lease.scheduleId,
            pid: lease.pid,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return cleaned;
    })();
    this.sweeping = job;
    try {
      return await job;
    } finally {
      if (this.sweeping === job) this.sweeping = null;
    }
  }

  /** 状态查询：读不到就返回 unknown，不抛错。 */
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
      startedAt: inst.startedAt,
      restartCount: inst.restartCount,
      memoryMb: inst.lastMemoryMb,
      lastError: inst.lastError,
      pid: inst.pid,
    };
  }

  /** Recent stderr (drop-oldest ring kept by the executor). */
  stderrTailFor(scheduleId: string): string | null {
    return this.instances.get(scheduleId)?.executor?.stderrTail ?? null;
  }

  /**
   * 日志尾部：至多 200 行（执行体环形缓冲上限）+ 重启分界。读不到执行体返回
   * null，由调用方给明确空态。分界用行号表达，文案与渲染留给界面。
   */
  logTailFor(scheduleId: string): {
    lines: string[];
    restartMarkers: Array<{ afterLine: number; count: number }>;
  } | null {
    const inst = this.instances.get(scheduleId);
    const executor = inst?.executor;
    if (!inst || !executor) return null;
    const lines = executor.stderrTail ? executor.stderrTail.split('\n') : [];
    const evicted = executor.stderrEvictedCount;
    const restartMarkers = inst.stderrMarkers
      .map(({ boundary, count }) => ({ afterLine: boundary - evicted, count }))
      .filter(({ afterLine }) => afterLine >= 0 && afterLine <= lines.length);
    return { lines, restartMarkers };
  }

  /** Test seam / host teardown. */
  dispose(): void {
    this.clearWatchdog();
    for (const inst of this.instances.values()) {
      this.clearBackoff(inst);
      this.clearStartDeadline(inst);
      inst.executor?.kill();
    }
    this.instances.clear();
  }

  // ===== 就绪 =====

  private instanceFor(schedule: Schedule, config: Required<ScheduleResidentConfig>): Instance {
    const existing = this.instances.get(schedule.id);
    if (existing) {
      existing.schedule = schedule;
      existing.config = config;
      return existing;
    }
    const inst: Instance = {
      schedule,
      config,
      generation: 0,
      state: 'stopped',
      everReady: false,
      startTimedOut: false,
      desired: false,
      stopping: false,
      stopEpoch: 0,
      executor: null,
      pid: null,
      startedAt: null,
      restartCount: 0,
      restartTimestamps: [],
      lastError: null,
      lastActivityAt: this.now(),
      lastLeaseFlushAt: 0,
      consecutiveMemoryOver: 0,
      memorySamples: 0,
      lastMemoryMb: null,
      lastMemorySampleAt: 0,
      nextSeq: 0,
      attempt: 0,
      readyAt: null,
      circuitUntil: null,
      hardCircuit: false,
      backoffTimer: null,
      startDeadlineTimer: null,
      restartScheduledGeneration: null,
      starting: null,
      attaching: null,
      readyWaiters: [],
      pendingEvent: null,
      releaseWaiters: [],
      stderrMarkers: [],
    };
    this.instances.set(schedule.id, inst);
    this.ensureWatchdog();
    return inst;
  }

  private async ensureReady(
    inst: Instance,
    signal: AbortSignal,
    waitMs: number,
    viaHook: boolean,
  ): Promise<void> {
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
    if (inst.attaching) {
      // 另一个 ensure 正在接管并拉起同一个执行体：不能并发再起一个，也不能在
      // 它落 pid 之前做孤儿清扫（清扫只看库里的租约，会扫到上一代 pid）。
      try {
        await inst.attaching;
      } catch {
        // 启动失败走下面的常规分支重新判断/重试。
      }
      if (inst.executor && !inst.executor.hasExited) {
        if (inst.state === 'ready' || inst.state === 'busy') return;
        this.killExecutor(inst, 'stale-state');
      }
    }
    if (!inst.executor) {
      // 启动前先回收上一代残留：否则旧执行体与本代并存，事件/能力可能发错代次。
      await this.sweepOrphans();
    }
    if (inst.executor && !inst.executor.hasExited) {
      // 活着的旧执行体：只有 ready/busy 才可复用，其余状态先回收。
      if (inst.state === 'ready' || inst.state === 'busy') return;
      this.killExecutor(inst, 'stale-state');
    }
    if (inst.backoffTimer) {
      await this.waitForReady(inst, signal, waitMs);
      return;
    }
    await this.startInstance(inst, signal);
    if (!viaHook) await this.waitForReady(inst, signal, waitMs);
  }

  private waitForReady(inst: Instance, signal: AbortSignal, waitMs: number): Promise<void> {
    if (inst.state === 'ready' || inst.state === 'busy') return Promise.resolve();
    if (inst.state === 'circuit_open' && inst.hardCircuit) {
      return Promise.reject(codeError('RESIDENT_CIRCUIT_OPEN', '执行体已熔断，需要手动重启'));
    }
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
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
      const timer = setTimeout(() => {
        finish(new Error(`执行体未在 ${waitMs}ms 内就绪`));
      }, waitMs);
      inst.readyWaiters.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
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
    if (signal?.aborted) throw abortError();
    if (inst.starting) return inst.starting;
    const command = inst.schedule.scriptConfig?.command?.trim();
    if (!command) throw new Error('持续运行脚本缺少可执行命令');
    if (!inst.schedule.workingDir?.trim()) throw new Error('持续运行脚本需要本机项目工作目录');

    if (inst.stopping || !inst.desired) throw abortError();
    const job = (async () => {
      const lease = await this.deps.leaseStore.takeover(inst.schedule.id, this.now());
      if (inst.stopping || !inst.desired) throw abortError();
      if (!lease) {
        throw codeError('RESIDENT_GENERATION_CONFLICT', '另一个实例抢先接管了执行体');
      }
      inst.generation = lease.generation;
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
      // 代次通道隔离：只有当前执行体的回调可以改状态或走能力中介。
      // 旧执行体在换代谢幕期间仍可能来帧，必须一律丢弃。
      const stillCurrent = () => executor !== null && inst.executor === executor;
      const previousStderr = inst.executor?.stderrTail ?? '';
      if (inst.executor) {
        // 重启分隔：保留旧执行体日志时记下分界位置，界面据此画出「重启 #N」。
        inst.stderrMarkers.push({
          boundary: previousStderr ? previousStderr.split('\n').length : 0,
          count: (inst.stderrMarkers.at(-1)?.count ?? 0) + 1,
        });
        if (inst.stderrMarkers.length > 20) inst.stderrMarkers.splice(0, inst.stderrMarkers.length - 20);
      }
      executor = this.createExecutor({
        initialStderrLines: previousStderr ? previousStderr.split('\n') : undefined,
        schedule: {
          id: inst.schedule.id,
          name: inst.schedule.name,
          scriptConfig: inst.schedule.scriptConfig
            ? { command: inst.schedule.scriptConfig.command, timeoutSec: inst.schedule.scriptConfig.timeoutMs }
            : null,
          workingDir: inst.schedule.workingDir,
          targetSessionId: inst.schedule.targetSessionId,
        },
        runId: residentRunId(inst),
        firedAt: this.now(),
        heartbeatIntervalMs: inst.config.heartbeatIntervalMs,
        handleCall: (method, params) => {
          if (!stillCurrent()) return Promise.reject(codeError('STALE_GENERATION', '执行体代次已失效'));
          // 任何入站帧都算活性：工具调用往返可能比心跳间隔更长，不能只看心跳。
          inst.lastActivityAt = this.now();
          return this.deps.callCapability({
            schedule: inst.schedule,
            generation: inst.generation,
            runId: residentRunId(inst),
            method,
            params,
          });
        },
        onReady: () => {
          if (stillCurrent()) this.handleReady(inst);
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
        onExit: info => {
          if (stillCurrent()) this.handleExecutorExit(inst, info);
        },
      });
      inst.executor = executor;
      if (inst.stopping) {
        executor.sendStop('release');
      }
      executor.start();
      inst.pid = executor.pid;
      inst.startedAt = executor.startedAt;
      this.armStartDeadline(inst);
      await this.flushLease(inst, {
        state: 'starting',
        pid: inst.pid,
        startedAt: inst.startedAt,
        restartCount: inst.restartCount,
        restartTimestamps: inst.restartTimestamps,
        lastError: null,
      });
      // ready 由回调结算；这里只等启动超时/提前退出。
      await this.waitForStartOutcome(inst, signal);
    })();
    inst.starting = job;
    let tracked: Promise<void>;
    tracked = job.finally(() => {
      if (inst.attaching === tracked) inst.attaching = null;
    });
    // job 由本方法 await；派生出的 tracked 失败不能被当成未处理拒绝。
    void tracked.catch(() => {});
    inst.attaching = tracked;
    try {
      await job;
    } finally {
      if (inst.starting === job) inst.starting = null;
    }
  }

  private waitForStartOutcome(inst: Instance, signal?: AbortSignal): Promise<void> {
    // ready 可能早于本等待注册（极快启动/测试替身），先按当前状态结算，避免空等到超时。
    if (inst.state === 'ready' || inst.state === 'busy') return Promise.resolve();
    // 启动等待注册前就进入终态（未 ready 即退出、被释放或熔断）时立即失败，不能空等到启动超时。
    if (inst.state === 'circuit_open' || inst.state === 'failed' || inst.state === 'stopped') {
      return Promise.reject(new Error(inst.lastError ?? '执行体启动失败'));
    }
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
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
      const onAbort = () => {
        // 等待方取消（单次触发预算用尽等）不等于执行体要停：启动继续跑完，
        // 起不来的兜底由实例级启动期限计时器负责，下一次 ensure 直接复用。
        finish(abortError());
      };
      inst.readyWaiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** 实例级启动期限：与等待方取消解耦，超时未就绪才杀执行体。 */
  private armStartDeadline(inst: Instance): void {
    this.clearStartDeadline(inst);
    inst.startDeadlineTimer = setTimeout(() => {
      inst.startDeadlineTimer = null;
      if (!inst.executor || inst.executor.hasExited) return;
      if (inst.state === 'ready' || inst.state === 'busy') return;
      inst.lastError = '执行体未在启动超时内就绪';
      inst.startTimedOut = true;
      this.killExecutor(inst, 'start-timeout');
    }, inst.config.startTimeoutMs);
    inst.startDeadlineTimer.unref?.();
  }

  private clearStartDeadline(inst: Instance): void {
    if (!inst.startDeadlineTimer) return;
    clearTimeout(inst.startDeadlineTimer);
    inst.startDeadlineTimer = null;
  }

  private handleReady(inst: Instance): void {
    if (!inst.executor || inst.executor.hasExited) return;
    this.clearStartDeadline(inst);
    // 退出/收尾之后迟到的 ready 不再复活执行体。
    if (inst.state === 'circuit_open' || inst.state === 'stopping' || inst.state === 'completed') return;
    inst.state = 'ready';
    inst.everReady = true;
    inst.startTimedOut = false;
    inst.readyAt = this.now();
    inst.lastActivityAt = this.now();
    inst.pid = inst.executor.pid;
    inst.startedAt = inst.executor.startedAt;
    this.settleReady(inst);
    // 冷却后的自动尝试成功：清零重启计数（设计 D5）。
    // 但「成功」是稳定跑起来，不是一次握手：否则握手后立刻崩的脚本每次都从最小退避开始。
    if (inst.circuitUntil !== null) {
      inst.circuitUntil = null;
      inst.hardCircuit = false;
      inst.restartTimestamps = [];
      inst.restartCount = 0;
    }
    void this.flushLease(inst, {
      state: 'ready',
      pid: inst.pid,
      startedAt: inst.startedAt,
      lastActiveAt: inst.lastActivityAt,
      restartCount: inst.restartCount,
      restartTimestamps: inst.restartTimestamps,
      lastError: null,
    });
  }

  private handleHeartbeat(inst: Instance, frame: { memoryBytes?: number }): void {
    inst.lastActivityAt = this.now();
    // 自报值只用于展示；内存压力计数只看宿主采样（D8）。
    if (typeof frame.memoryBytes === 'number' && Number.isFinite(frame.memoryBytes)) {
      inst.lastMemoryMb = Math.round(frame.memoryBytes / (1024 * 1024));
    }
    if (this.now() - inst.lastLeaseFlushAt >= LEASE_ACTIVITY_FLUSH_MS) {
      void this.flushLease(inst, { lastActiveAt: inst.lastActivityAt });
    }
  }

  private handleComplete(inst: Instance, frame: { resultText?: string; quiet?: boolean }): void {
    const unexpected = !inst.stopping;
    if (inst.pendingEvent) {
      const pending = inst.pendingEvent;
      inst.pendingEvent = null;
      pending.reject(new Error('执行体在事件完成前结束'));
      // 事件随执行体一起收尾：在途能力写授权不能留到下一次启动。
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

  private handleExecutorExit(
    inst: Instance,
    info: { code: number | null; signal: NodeJS.Signals | null; error?: Error },
  ): void {
    if (inst.executor && inst.executor.hasExited && inst.state === 'stopped') {
      // release 已收口，重复通知无害。
    }
    inst.pid = null;
    this.clearStartDeadline(inst);
    if (inst.pendingEvent) {
      const pending = inst.pendingEvent;
      inst.pendingEvent = null;
      pending.reject(new Error('执行体已退出'));
      // 事件带着在途能力调用一起死了：回收写授权，避免下一个执行体沿用。
      this.finalizeCapabilityCalls(pending.capabilityRunId);
    }
    if (inst.stopping) {
      inst.state = 'stopped';
      this.settleReady(inst);
      const waiters = inst.releaseWaiters.splice(0);
      for (const waiter of waiters) waiter();
      void this.flushLease(inst, { state: 'stopped', pid: null, startedAt: null });
      return;
    }
    if (inst.state === 'completed') {
      this.settleReady(inst);
      void this.flushLease(inst, { state: 'completed', pid: null, startedAt: null });
      return;
    }
    // 启动等待已经为这一代安排过重试（退出事件晚于启动 reject），不能再记一次重启。
    if (inst.restartScheduledGeneration === inst.generation) return;
    const dropped = inst.executor?.stderrDroppedCount ?? 0;
    const detail = (info.error?.message ?? `code=${info.code ?? 'null'}`) +
      (dropped > 0 ? `；stderr 超过每秒上限，丢弃 ${dropped} 行` : '');
    if (!inst.everReady) {
      if (!inst.startTimedOut) {
        inst.lastError = `未发出 ready 就结束（${detail}）`;
        this.settleReady(inst, new Error(inst.lastError));
        this.openCircuit(inst, inst.lastError, true);
        return;
      }
      // 启动超时属于可重试故障；只有「未超时却直接退出」才是硬熔断。
      inst.lastError = `启动超时（${inst.config.startTimeoutMs}ms）`;
      this.settleReady(inst, new Error(inst.lastError));
      inst.startTimedOut = false;
      if (!inst.desired || this.shuttingDown) {
        void this.flushLease(inst, { state: 'failed', pid: null, startedAt: null, lastError: inst.lastError });
        return;
      }
      this.scheduleRestart(inst, inst.lastError);
      return;
    }
    inst.state = 'failed';
    inst.lastError = `执行体退出（${detail}）`;
    // 上一代真的稳定跑过一段时间才算「重启成功」：退避计数回零。
    // 只握手不干活的脚本会一直在指数退避上，不会被「ready 即重计」放大成崩溃风暴。
    if (inst.readyAt !== null && this.now() - inst.readyAt >= STABLE_READY_MS) {
      inst.attempt = 0;
    }
    inst.readyAt = null;
    this.settleReady(inst, new Error(inst.lastError));
    if (!inst.desired || this.shuttingDown) {
      void this.flushLease(inst, { state: 'failed', pid: null, startedAt: null, lastError: inst.lastError });
      return;
    }
    this.scheduleRestart(inst, inst.lastError);
  }

  // ===== 重启、退避与熔断 =====

  private scheduleRestart(inst: Instance, reason: string): void {
    if (!inst.desired || this.shuttingDown) return;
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
    inst.state = 'backoff';
    inst.lastError = reason;
    void this.flushLease(inst, {
      state: 'backoff',
      pid: null,
      startedAt: null,
      restartCount: inst.restartCount,
      restartTimestamps: inst.restartTimestamps,
      lastError: reason,
    });
    const delay = backoffDelayMs(inst.attempt, this.random);
    this.clearBackoff(inst);
    inst.restartScheduledGeneration = inst.generation;
    inst.backoffTimer = setTimeout(() => {
      inst.backoffTimer = null;
      inst.restartScheduledGeneration = null;
      if (!inst.desired || this.shuttingDown) return;
      void this.startInstance(inst).catch(error => {
        inst.lastError = error instanceof Error ? error.message : String(error);
        this.deps.logger?.warn?.('[resident-supervisor] restart failed', {
          scheduleId: inst.schedule.id,
          error: inst.lastError,
        });
        // 退出回调已经为这一代安排过重启或直接熔断：启动等待随后也会 reject，不能再记一次。
        if (inst.restartScheduledGeneration === inst.generation || inst.state === 'circuit_open') return;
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
    void this.flushLease(inst, { state: 'circuit_open', pid: null, startedAt: null, lastError: reason });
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

  private async stopInstance(inst: Instance, signal: AbortSignal, graceMs: number): Promise<void> {
    this.clearBackoff(inst);
    this.clearStartDeadline(inst);
    let executor = inst.executor;
    if (!executor && inst.starting) {
      await Promise.race([
        inst.starting.catch(() => undefined),
        new Promise<void>(resolve => setTimeout(resolve, Math.min(graceMs, 2_000))),
      ]);
      executor = inst.executor;
      if (executor && !executor.hasExited) executor.sendStop('release');
    }
    if (!executor || executor.hasExited) {
      inst.state = 'stopped';
      inst.pid = null;
      if (inst.generation > 0) {
        await this.flushLease(inst, { state: 'stopped', pid: null, startedAt: null });
      }
      this.settleReady(inst, new Error('执行体已停止'));
      return;
    }
    inst.state = 'stopping';
    await this.flushLease(inst, { state: 'stopping' });
    executor.sendStop('release');
    const exited = await this.raceRelease(inst, signal, graceMs);
    if (!exited) {
      executor.kill();
      const killed = await executor.waitForExit(1_000);
      if (!killed) {
        this.deps.logger?.warn?.('[resident-supervisor] executor tree did not exit after kill', {
          scheduleId: inst.schedule.id,
          pid: executor.pid,
        });
      }
    }
    inst.state = 'stopped';
    inst.pid = null;
    inst.startedAt = null;
    this.settleReady(inst, new Error('执行体已停止'));
    if (inst.generation > 0) {
      await this.flushLease(inst, { state: 'stopped', pid: null, startedAt: null });
    }
  }

  private raceRelease(inst: Instance, signal: AbortSignal, graceMs: number): Promise<boolean> {
    if (!inst.executor || inst.executor.hasExited) return Promise.resolve(true);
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

  private async flushLease(inst: Instance, patch: ResidentLeasePatch): Promise<void> {
    if (inst.generation <= 0) return;
    inst.lastLeaseFlushAt = this.now();
    try {
      const ok = await this.deps.leaseStore.update(inst.schedule.id, inst.generation, {
        ...patch,
        updatedAt: this.now(),
      });
      if (!ok) {
        this.deps.logger?.warn?.('[resident-supervisor] lease generation superseded', {
          scheduleId: inst.schedule.id,
          generation: inst.generation,
        });
        this.retireSuperseded(inst);
      }
    } catch (error) {
      this.deps.logger?.warn?.('[resident-supervisor] lease write failed (non-fatal)', {
        scheduleId: inst.schedule.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private retireSuperseded(inst: Instance): void {
    inst.desired = false;
    inst.stopping = true;
    this.clearBackoff(inst);
    if (inst.executor && !inst.executor.hasExited) {
      this.killExecutor(inst, 'generation-superseded');
      return;
    }
    // 没有执行体时也必须离开退避态：否则 watchdog 会按旧代次继续重启，
    // 与库里更新的代次争抢同一份租约。
    inst.state = 'stopped';
    inst.pid = null;
    this.settleReady(inst, new Error('generation superseded'));
  }

  // ===== 定时巡检 =====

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
    // 系统挂起缺口：先对齐活性再判超时（spec「合盖唤醒」）。阈值与引擎同源。
    const suspended = this.lastTickAt > 0 && now - this.lastTickAt > this.suspendGapMs;
    this.lastTickAt = now;
    const ids = [...this.instances.keys()];
    for (const id of ids) {
      const inst = this.instances.get(id);
      if (!inst) continue;
      // 终态实例不再读库或推进状态机；对象留到 delete/重启，不影响下次管理。
      if (inst.state === 'completed' || inst.state === 'failed') continue;
      if (inst.state === 'circuit_open' && !inst.hardCircuit && inst.circuitUntil !== null &&
        now >= inst.circuitUntil && inst.desired && !inst.stopping && !this.shuttingDown) {
        // 不清 circuitUntil：ready 时据此判定「冷却后的首次成功」并清零计数。
        void this.startInstance(inst).catch(error => {
          if (!inst.desired || inst.stopping || this.shuttingDown) {
            // 等待冷却期间被暂停/释放：不要再开熔断，也不要把暂停误判成故障。
            inst.state = 'stopped';
            inst.lastError = null;
            this.settleReady(inst, new Error('执行体已停止'));
            return;
          }
          inst.lastError = error instanceof Error ? error.message : String(error);
          this.openCircuit(inst, inst.lastError, false);
        });
        continue;
      }
      // 多实例相让：库里的代次领先即结束自己，不再自动重启。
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
          // 读租约失败不处置，下一轮再试。
        }
      }
      const executor = inst.executor;
      if (!executor || executor.hasExited) continue;
      if (suspended) {
        inst.lastActivityAt = now;
        continue;
      }
      // starting 由启动超时兜底；若用户把心跳超时配得比启动超时更短，
      // 这里先杀会让慢启动永远无法就绪。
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
          // 采样可能跨进程（Windows 进程树）耗时，不能阻塞其它执行体的心跳判定。
          void this.checkMemoryPressure(inst, pid, inst.generation);
        }
      }
    }
  }

  private async checkMemoryPressure(inst: Instance, pid: number, generation: number): Promise<void> {
    const mb = await this.sampleMemory(pid);
    if (mb === null) return;
    // 采样期间可能已重启或停止：过期样本不能作用到新代次。
    if (inst.generation !== generation || !inst.executor || inst.executor.hasExited) return;
    if (inst.state !== 'ready' && inst.state !== 'busy') return;
    inst.memorySamples += 1;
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
    return { trigger };
  }
}

const ACTIVE_LEASE_STATES = new Set<ResidentLeaseState>([
  'starting',
  'ready',
  'busy',
  'backoff',
  'stopping',
]);

/**
 * 执行体登记能力调用时用的桶键。必须与 createExecutor 传入的 runId 严格同源：
 * 登记与回收走同一个桶，否则拆执行体时清不掉它的在途写授权（review P1）。
 */
function residentRunId(inst: Instance): string {
  return `resident:${inst.schedule.id}:g${inst.generation}`;
}

/** 指数退避：1s 起倍增，5min 封顶，带 0–20% 抖动（设计「退避重启」）。 */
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
      return bootTime + startTicks * 10; // USER_HZ=100 on supported platforms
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
    // 只看根进程会漏掉脚本自己拉起的子进程：命令经 shell 启动时根往往只是 sh/cmd。
    // 复用进程面板同一份全量快照（5s 缓存），按 PPID 子树求和。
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

/** 进程树 RSS：根不在快照里返回 null，由平台专用采样兜底。 */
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

/** 按 PPID 子树求和；根不在快照里返回 null。导出让内存树口径有独立用例。 */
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

function killTree(pid: number): void {
  try {
    if (process.platform === 'win32') {
      // 尽力而为：外层 cmd.exe 的进程树由 taskkill 收；失败由前两道防线兜底。
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
      return;
    }
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
}
