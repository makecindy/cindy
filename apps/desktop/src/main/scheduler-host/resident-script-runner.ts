/**
 * 单个常驻脚本执行体的进程封装。
 *
 * 只负责「一个子进程 + JSONL 帧通道」:拉起、发 start、收 ready/心跳/complete、
 * 投递事件、回复能力调用、发 stop/cancel、杀进程树。保活/退避/熔断/租约等
 * 生命周期决策在 ResidentSupervisor,这里不做重试。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import { registerAgentProcess } from '../process-monitor/codex-process-registry.js';
import { collectDescendantPids, scanOsProcesses } from '../process-monitor/agent-scan.js';
import { buildScriptEnv } from './script-runner.js';
import { killProcessTree } from './proc-util.js';
import {
  SCRIPT_FRAME_CAP,
  SCRIPT_MAX_INFLIGHT_CALLS,
  SCRIPT_PROTOCOL,
  createScriptFrameSession,
  serializeScriptFrame,
  type EventFrame,
  type EventResultFrame,
  type CompleteFrame,
  type HeartbeatFrame,
  type ReadyFrame,
} from './script-protocol.js';

export interface ResidentExecutorSchedule {
  id: string;
  name: string;
  scriptConfig: { command: string; timeoutSec?: number } | null;
  workingDir?: string | null;
  targetSessionId?: string | null;
}

export interface ResidentStartEvent {
  trigger: EventFrame['trigger'];
  webhook?: { sender: string; event: string; receivedAt: string; mergeCount: number };
  note?: string;
}

export interface ResidentExecutorOptions {
  schedule: ResidentExecutorSchedule;
  runId: string;
  firedAt: number;
  heartbeatIntervalMs: number;
  /** stderr lines admitted per second before dropping (default 100). */
  stderrLinesPerSecond?: number;
  /** Lines carried over from the previous generation so a restart keeps context. */
  initialStderrLines?: readonly string[];
  /** Optional first trigger recorded on the start frame (webhook context). */
  initialEvent?: ResidentStartEvent;
  handleCall: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  onReady: (frame: ReadyFrame) => void;
  onHeartbeat: (frame: HeartbeatFrame) => void;
  onComplete: (frame: CompleteFrame) => void;
  /** Fatal framing/protocol violation; supervisor must recycle the executor. */
  onViolation: (message: string) => void;
  onExit: (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void;
}

const STDERR_RING_LINES = 200;
const STDERR_LINE_CAP = 400;
const STDERR_RING_CAP = 32 * 1024;
const STDERR_MAX_LINES_PER_SEC = 100;

function newEventFrame(seq: number, runId: string, event: ResidentStartEvent, firedAt: number): EventFrame {
  const metadata = event.webhook
    ? { webhook: event.webhook }
    : event.note
      ? { note: event.note }
      : undefined;
  return {
    type: 'event',
    seq,
    runId,
    trigger: event.trigger,
    firedAt: new Date(firedAt).toISOString(),
    ...(metadata ? { metadata } : {}),
  };
}

export class ResidentScriptExecutor {
  readonly startedAt = Date.now();
  private child: ChildProcess | null = null;
  private unregisterProcess: (() => void) | null = null;
  private exited = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | null = null;
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');
  private stdoutBuffer = '';
  private stderrLines: string[] = [];
  /** 环形缓冲挤掉的旧行数：外部按下标定位日志分界时用来重算相对位置。 */
  private stderrEvicted = 0;
  private stderrBuffer = '';
  private stderrWindowStart = Date.now();
  private stderrWindowCount = 0;
  private stderrDropped = 0;
  private killFallbackTimer: NodeJS.Timeout | null = null;
  /** 观察到的后代身份（pid → 出生标识）：根退出后中间父进程消失，仍需按血缘回收。 */
  private readonly knownDescendants = new Map<number, string>();
  private descendantScanTimer: NodeJS.Timeout | null = null;
  /** 宿主主动杀过进程树；此时退出清理已由 taskkill/组杀负责，避免重复扫描。 */
  private hostTerminating = false;
  /** 已请求 stop/收尾，根进程退出属于预期路径；只对意外退出做后代清扫。 */
  private exitRequested = false;
  private readonly stderrLinesPerSecond: number;
  private peerProtocol: 'cindy-script/1' | 'xdt-maker-script/1' | null = null;
  private readonly session = createScriptFrameSession({ mode: 'resident' });
  private eventWaiter: { seq: number; resolve: (frame: EventResultFrame) => void; reject: (error: Error) => void } | null = null;
  private readonly inflightCalls = new Set<Promise<void>>();
  private lastActivityAt = Date.now();
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>;
  private resolveExit!: (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void;
  private readyFrame: ReadyFrame | null = null;
  private readonly readyWaiters = new Set<(frame: ReadyFrame) => void>();

  constructor(private readonly options: ResidentExecutorOptions) {
    this.stderrLinesPerSecond = options.stderrLinesPerSecond ?? STDERR_MAX_LINES_PER_SEC;
    for (const line of options.initialStderrLines ?? []) this.pushStderrLine(line, true);
    this.exitPromise = new Promise(resolve => {
      this.resolveExit = resolve;
    });
  }

  get scheduleId(): string {
    return this.options.schedule.id;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get hasExited(): boolean {
    return this.exited;
  }

  get lastActiveAtValue(): number {
    return this.lastActivityAt;
  }

  /** Recent stderr lines for failed-run diagnostics (drop-oldest ring). */
  get stderrTail(): string {
    return this.stderrLines.join('\n');
  }

  /** 环形缓冲已经挤掉的旧行数（日志分界定位用）。 */
  get stderrEvictedCount(): number {
    return this.stderrEvicted;
  }

  /** Lines dropped by the per-second rate limit since the executor started. */
  get stderrDroppedCount(): number {
    return this.stderrDropped;
  }

  /** Mark a restart boundary without counting it as script output or against the rate limit. */
  appendRestartMarker(label: string): void {
    this.pushStderrLine(`--- ${label} ---`, true);
  }

  waitForReady(timeoutMs: number): Promise<ReadyFrame> {
    if (this.readyFrame) return Promise.resolve(this.readyFrame);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiters.delete(onReady);
        reject(new Error('等待 ready 帧超时'));
      }, timeoutMs);
      const onReady = (frame: ReadyFrame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      this.readyWaiters.add(onReady);
    });
  }

  waitForExit(timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error } | null> {
    if (this.exited) return Promise.resolve(this.exitInfo);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      void this.exitPromise.then(info => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  start(): void {
    const command = this.options.schedule.scriptConfig?.command?.trim();
    if (!command) throw new Error('常驻脚本缺少可执行命令');
    const child = spawn(command, {
      cwd: this.options.schedule.workingDir?.trim() || undefined,
      env: buildScriptEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      shell: true,
    });
    this.child = child;
    if (child.pid != null) {
      this.unregisterProcess = registerAgentProcess(
        child.pid,
        'script',
        'control-plane-service',
        null,
        undefined,
        this.options.schedule.name,
      );
      // 尽早记下 shell → 解释器的血缘；脚本随后再起的后台进程靠这层父 pid 找回。
      this.descendantScanTimer = setTimeout(() => {
        this.descendantScanTimer = null;
        this.snapshotDescendants();
      }, 250);
      this.descendantScanTimer.unref?.();
    }
    child.stdin?.on('error', () => {
      // 脚本可能已退出；退出由 close 统一收口。
    });
    child.stdout?.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.onStderr(chunk));
    child.on('error', error => this.handleExit(null, null, error));
    // 子进程可能让后代继承 stdio，导致 close 迟迟不来；exit 已经能判定主进程结束。
    child.on('exit', (code, signal) => this.handleExit(code, signal));
    child.on('close', (code, signal) => this.handleExit(code, signal));
    this.writeFrame({
      type: 'start' as const,
      context: {
        scheduleId: this.options.schedule.id,
        scheduleName: this.options.schedule.name,
        runId: this.options.runId,
        firedAt: new Date(this.options.firedAt).toISOString(),
        workingDir: this.options.schedule.workingDir?.trim() || '',
        ...(this.options.schedule.targetSessionId
          ? { targetSessionId: this.options.schedule.targetSessionId }
          : {}),
        ...(this.options.initialEvent?.webhook ? { webhook: this.options.initialEvent.webhook } : {}),
      },
      lifecycle: 'resident',
      heartbeatIntervalMs: this.options.heartbeatIntervalMs,
    });
  }

  /** Deliver one event; resolves with the matching event_result. */
  sendEvent(seq: number, event: ResidentStartEvent, firedAt: number, runId: string): Promise<EventResultFrame> {
    if (this.exited) return Promise.reject(new Error('常驻执行体已退出'));
    if (this.eventWaiter) return Promise.reject(new Error('上一个事件尚未返回，不能并发投递'));
    this.session.expectEvent(seq);
    const promise = new Promise<EventResultFrame>((resolve, reject) => {
      this.eventWaiter = { seq, resolve, reject };
    });
    this.writeFrame(newEventFrame(seq, runId, event, firedAt));
    return promise;
  }

  sendCancel(seq: number, reason: string): void {
    this.writeFrame({ type: 'cancel', seq, reason });
  }

  /** 放弃某个事件的应答等待；之后迟到的 event_result 直接丢弃。 */
  abandonEvent(seq: number): void {
    if (this.eventWaiter?.seq === seq) this.eventWaiter = null;
  }

  /** Ask the script to exit; it must answer with a final complete. */
  sendStop(reason: string): void {
    this.exitRequested = true;
    this.writeFrame({ type: 'stop', reason });
  }

  /** Close stdin after the final complete and all inflight calls settled. */
  finishLifecycle(): void {
    this.exitRequested = true;
    const finish = () => {
      try {
        this.child?.stdin?.end();
      } catch {
        // ignore
      }
    };
    const pending = [...this.inflightCalls];
    if (pending.length === 0) {
      finish();
      return;
    }
    let remaining = pending.length;
    for (const task of pending) {
      void task.finally(() => {
        remaining -= 1;
        if (remaining === 0) finish();
      });
    }
  }

  kill(): void {
    this.hostTerminating = true;
    this.unregisterProcess?.();
    this.unregisterProcess = null;
    // 先关 stdin：即使树杀失败，脚本也会看到 EOF 而不是继续挂在管道上。
    try {
      this.child?.stdin?.destroy();
    } catch {
      // ignore
    }
    if (this.child?.pid) {
      try {
        killProcessTree(this.child.pid, this.child);
      } catch {
        // ignore
      }
    } else {
      try {
        this.child?.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    // 子进程句柄极端情况下不回调 close（僵尸/重建句柄），不能让监督器永久等退出。
    if (!this.killFallbackTimer) {
      this.killFallbackTimer = setTimeout(() => {
        if (!this.exited) {
          this.handleExit(null, 'SIGKILL', new Error('执行体在强制终止后未退出'));
        }
      }, 2_000);
      this.killFallbackTimer.unref?.();
    }
  }

  private onStdout(chunk: Buffer): void {
    this.stdoutBuffer += this.stdoutDecoder.write(chunk);
    let newline = this.stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const raw = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.trim()) this.handleLine(line);
      newline = this.stdoutBuffer.indexOf('\n');
    }
    if (this.stdoutBuffer.length > SCRIPT_FRAME_CAP) {
      this.stdoutBuffer = '';
      this.options.onViolation(`协议帧超过 ${SCRIPT_FRAME_CAP} 字节上限`);
    }
  }

  private onStderr(chunk: Buffer): void {
    this.stderrBuffer += this.stderrDecoder.write(chunk);
    let newline = this.stderrBuffer.indexOf('\n');
    while (newline >= 0) {
      const raw = this.stderrBuffer.slice(0, newline).replace(/\r$/, '');
      this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
      this.pushStderrLine(raw);
      newline = this.stderrBuffer.indexOf('\n');
    }
    if (this.stderrBuffer.length > STDERR_LINE_CAP * 4) {
      this.pushStderrLine(this.stderrBuffer.slice(0, STDERR_LINE_CAP));
      this.stderrBuffer = '';
    }
  }

  private pushStderrLine(raw: string, bypassRateLimit = false): void {
    if (!bypassRateLimit) {
      const now = Date.now();
      if (now - this.stderrWindowStart >= 1_000) {
        this.stderrWindowStart = now;
        this.stderrWindowCount = 0;
      }
      if (this.stderrWindowCount >= this.stderrLinesPerSecond) {
        this.stderrDropped += 1;
        return;
      }
      this.stderrWindowCount += 1;
    }
    const line = raw.length > STDERR_LINE_CAP ? `${raw.slice(0, STDERR_LINE_CAP)}…` : raw;
    this.stderrLines.push(line);
    if (this.stderrLines.length > STDERR_RING_LINES) {
      const dropped = this.stderrLines.length - STDERR_RING_LINES;
      this.stderrLines.splice(0, dropped);
      this.stderrEvicted += dropped;
    }
    let total = 0;
    for (const entry of this.stderrLines) total += entry.length + 1;
    while (total > STDERR_RING_CAP && this.stderrLines.length > 1) {
      total -= (this.stderrLines.shift()?.length ?? 0) + 1;
      this.stderrEvicted += 1;
    }
  }

  private handleLine(line: string): void {
    const parsed = this.session.parse(line, this.peerProtocol);
    if (!parsed.ok) {
      if (parsed.fatal) this.options.onViolation(parsed.error.message);
      return;
    }
    this.peerProtocol = parsed.protocol;
    this.lastActivityAt = Date.now();
    const frame = parsed.frame;
    switch (frame.type) {
      case 'ready':
        this.readyFrame = frame;
        this.snapshotDescendants();
        for (const waiter of [...this.readyWaiters]) waiter(frame);
        this.readyWaiters.clear();
        this.options.onReady(frame);
        return;
      case 'heartbeat':
        this.options.onHeartbeat(frame);
        return;
      case 'event_result':
        if (this.eventWaiter && this.eventWaiter.seq === frame.seq) {
          const waiter = this.eventWaiter;
          this.eventWaiter = null;
          waiter.resolve(frame);
        }
        return;
      case 'complete':
        this.options.onComplete(frame);
        return;
      case 'call':
        this.handleCall(frame.id, frame.method, frame.params ?? {});
        return;
      default:
        return;
    }
  }

  private handleCall(id: string, method: string, params: Record<string, unknown>): void {
    if (this.inflightCalls.size >= SCRIPT_MAX_INFLIGHT_CALLS) {
      this.writeFrame({
        type: 'call_result',
        id,
        ok: false,
        error: { code: 'TOO_MANY_INFLIGHT_CALLS', message: `同时在途的能力调用最多 ${SCRIPT_MAX_INFLIGHT_CALLS} 个` },
      });
      return;
    }
    const task = (async () => {
      try {
        const result = await this.options.handleCall(method, params);
        const reply = { type: 'call_result' as const, id, ok: true as const, result: result ?? null };
        // 上限按「整帧」算，而不是借用一次性的结果摘要上限（SCRIPT_RESULT_CAP，8 KB）：
        // state.set 能写进去的内容必须还能被 state.get 读回来，否则合法状态写得进读不出。
        if (serializeScriptFrame(reply as unknown as Record<string, unknown>, SCRIPT_PROTOCOL).length > SCRIPT_FRAME_CAP) {
          this.writeFrame({
            type: 'call_result',
            id,
            ok: false,
            error: {
              code: 'RESULT_TOO_LARGE',
              message: `能力返回值超过单帧 ${SCRIPT_FRAME_CAP} 字符上限`,
            },
          });
          return;
        }
        this.writeFrame(reply);
      } catch (error) {
        this.writeFrame({
          type: 'call_result',
          id,
          ok: false,
          error: {
            code: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'CAPABILITY_ERROR',
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    })();
    this.inflightCalls.add(task);
    void task.finally(() => {
      this.inflightCalls.delete(task);
    });
  }

  private writeFrame(frame: Parameters<typeof serializeScriptFrame>[0] | EventFrame): void {
    if (!this.child || this.child.stdin?.destroyed) return;
    try {
      this.child.stdin?.write(serializeScriptFrame(frame as unknown as Record<string, unknown>, SCRIPT_PROTOCOL));
    } catch {
      // pipe 关闭后写入失败由退出路径收口。
    }
  }

  /**
   * 清理根进程自行退出后遗留的后代。POSIX 直接杀整个进程组（spawn 时 detached），
   * Windows 的 PPID 在父进程退出后仍保留原值，按快照里的父子链找出孙子再逐个终止。
   */
  private async killLeftoverDescendants(): Promise<void> {
    const pid = this.child?.pid;
    if (pid == null) return;
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // 进程组已不存在（正常收尾）。
      }
      return;
    }
    const known = [...this.knownDescendants];
    const collect = async () => {
      const snapshot = await scanOsProcesses();
      const rows = new Map(snapshot.rows.map(row => [row.pid, row]));
      // 用已记录的后代作额外树根：shell 与脚本解释器都可能先退出，只剩孙进程。
      // 已被复用（出生标识变了）的 pid 不能当树根，否则会误伤别人的子进程。
      const roots = [
        pid,
        ...known.filter(([knownPid, identity]) => {
          const row = rows.get(knownPid);
          return !row || row.startIdentity === identity;
        }).map(([knownPid]) => knownPid),
      ];
      const candidates = new Set<number>();
      for (const root of roots) {
        for (const candidate of collectDescendantPids(root, snapshot.childrenByParent)) {
          if (candidate !== pid) candidates.add(candidate);
        }
      }
      return { rows, pids: [...candidates] };
    };
    try {
      const first = await collect();
      if (first.pids.length === 0) return;
      // 根进程退出后 PID 可能被复用：终止前再扫一次，只杀出生身份仍一致的后代。
      const second = await collect();
      const candidates = new Set([...first.pids, ...second.pids]);
      for (const candidate of candidates) {
        const before = first.rows.get(candidate) ?? second.rows.get(candidate);
        const current = second.rows.get(candidate);
        if (!before || !current || before.startIdentity === null || current.startIdentity !== before.startIdentity) {
          continue;
        }
        const knownIdentity = this.knownDescendants.get(candidate);
        if (knownIdentity && current.startIdentity !== knownIdentity) continue;
        try {
          process.kill(candidate, 'SIGKILL');
        } catch {
          // 已退出或无权终止：尽力而为。
        }
      }
    } catch {
      // 进程扫描失败（worker 崩溃/超时）时降级为不清理。
    }
  }

  /** 记下当前后代及其出生标识；只在执行体仍存活时调用。 */
  private snapshotDescendants(): void {
    const pid = this.child?.pid;
    if (pid == null || this.exited) return;
    void scanOsProcesses()
      .then(snapshot => {
        const rows = new Map(snapshot.rows.map(row => [row.pid, row]));
        for (const candidate of collectDescendantPids(pid, snapshot.childrenByParent)) {
          if (candidate === pid) continue;
          const identity = rows.get(candidate)?.startIdentity;
          if (identity) this.knownDescendants.set(candidate, identity);
        }
      })
      .catch(() => {
        // 快照失败不影响监督；退出时会再试一次完整清扫。
      });
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    if (this.exited) return;
    this.exited = true;
    if (this.descendantScanTimer) {
      clearTimeout(this.descendantScanTimer);
      this.descendantScanTimer = null;
    }
    if (this.killFallbackTimer) {
      clearTimeout(this.killFallbackTimer);
      this.killFallbackTimer = null;
    }
    // 根进程退出就标成「已退出」，但脚本起过的后台子孙可能还活着：等清理完成
    // 再通知监督器，否则旧后台进程会在下一次启动时与新进程撞车。
    void this.finalizeExit(code, signal, error);
  }

  private async finalizeExit(code: number | null, signal: NodeJS.Signals | null, error?: Error): Promise<void> {
    try {
      // 根进程自行退出时先清完后代再通知监督器；宿主主动 kill / stop / 收尾
      // 的路径已由 taskkill、进程组杀或脚本自身负责，不再重复扫描。
      if (!this.hostTerminating && !this.exitRequested) await this.killLeftoverDescendants();
    } finally {
      this.exitInfo = { code, signal, ...(error ? { error } : {}) };
      // 正常退出同样要撤销进程面板登记，否则面板会留下一个已经不存在的脚本条目。
      this.unregisterProcess?.();
      this.unregisterProcess = null;
      try {
        this.child?.stdin?.destroy();
      } catch {
        // ignore
      }
      if (this.eventWaiter) {
        const waiter = this.eventWaiter;
        this.eventWaiter = null;
        waiter.reject(new Error(`常驻执行体在事件完成前退出(code=${code ?? 'null'})`));
      }
      this.resolveExit(this.exitInfo);
      this.options.onExit(this.exitInfo);
    }
  }
}
