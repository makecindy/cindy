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
import { buildScriptEnv } from './script-runner.js';
import { killProcessTree } from './proc-util.js';
import {
  SCRIPT_FRAME_CAP,
  SCRIPT_MAX_INFLIGHT_CALLS,
  SCRIPT_PROTOCOL,
  SCRIPT_RESULT_CAP,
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
  private stderrBuffer = '';
  private stderrWindowStart = Date.now();
  private stderrWindowCount = 0;
  private stderrDropped = 0;
  private killFallbackTimer: NodeJS.Timeout | null = null;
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
    this.writeFrame({ type: 'stop', reason });
  }

  /** Close stdin after the final complete and all inflight calls settled. */
  finishLifecycle(): void {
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
      this.stderrLines.splice(0, this.stderrLines.length - STDERR_RING_LINES);
    }
    let total = 0;
    for (const entry of this.stderrLines) total += entry.length + 1;
    while (total > STDERR_RING_CAP && this.stderrLines.length > 1) {
      total -= (this.stderrLines.shift()?.length ?? 0) + 1;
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
        const serialized = JSON.stringify(result ?? null);
        if (serialized.length > SCRIPT_RESULT_CAP) {
          this.writeFrame({
            type: 'call_result',
            id,
            ok: false,
            error: { code: 'RESULT_TOO_LARGE', message: `能力返回值超过 ${SCRIPT_RESULT_CAP} 字节上限` },
          });
          return;
        }
        this.writeFrame({ type: 'call_result', id, ok: true, result: result ?? null });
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

  private handleExit(code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    if (this.exited) return;
    this.exited = true;
    if (this.killFallbackTimer) {
      clearTimeout(this.killFallbackTimer);
      this.killFallbackTimer = null;
    }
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
