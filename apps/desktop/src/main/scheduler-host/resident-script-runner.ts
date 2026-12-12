import { spawnResidentProcess, type ResidentProcessFactory } from './resident-process.js';
import { ScriptLineBuffer, trackCall, callFailure } from './script-io.js';

import { completionSignal, ownChildProcess, type ProcessOwner, type ObservedProcess } from '../utils/process-observation.js';
import { buildScriptEnv } from './script-runner.js';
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
  windowsProcessJobAddon?: string;
  posixResidentOwner?: string;
  processFactory?: ResidentProcessFactory;
  runId: string;
  firedAt: number;
  heartbeatIntervalMs: number;
  stderrLinesPerSecond?: number;
  initialStderrLines?: readonly string[];
  initialEvent?: ResidentStartEvent;
  handleCall: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  onReady: (frame: ReadyFrame) => void;
  onHeartbeat: (frame: HeartbeatFrame) => void;
  onComplete: (frame: CompleteFrame) => void;
  onViolation: (message: string) => void;
  onTerminated?: (error: Error) => void;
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
  private child: ObservedProcess | null = null;
  private owner: ProcessOwner | null = null;
  private terminationError: Error | null = null;
  private readonly exit = completionSignal<Parameters<ResidentExecutorOptions['onExit']>[0]>();
  private readonly stdout = new ScriptLineBuffer();
  private readonly stderr = new ScriptLineBuffer();
  private stderrLines: string[] = [];
  private stderrWindowStart = Date.now();
  private stderrWindowCount = 0;
  private stderrDropped = 0;
  private readonly stderrLinesPerSecond: number;
  private readonly session = createScriptFrameSession({ mode: 'resident' });
  private eventWaiter: { seq: number; resolve: (frame: EventResultFrame) => void; reject: (error: Error) => void } | null = null;
  private abandonedSeq: number | null = null;
  private readonly inflightCalls = new Set<Promise<void>>();
  private lastActivityAt = Date.now();
  private readonly ready = completionSignal<ReadyFrame | Error>();

  constructor(private readonly options: ResidentExecutorOptions) {
    this.stderrLinesPerSecond = options.stderrLinesPerSecond ?? STDERR_MAX_LINES_PER_SEC;
    for (const line of options.initialStderrLines ?? []) this.pushStderrLine(line, true);
  }

  get scheduleId(): string {
    return this.options.schedule.id;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get hasTerminated(): boolean {
    return this.terminationError !== null;
  }

  get hasExited(): boolean {
    return this.exit.value !== undefined;
  }

  get lastActiveAtValue(): number {
    return this.lastActivityAt;
  }

  get stderrTail(): string {
    return this.stderrLines.join('\n');
  }

  get stderrDroppedCount(): number {
    return this.stderrDropped;
  }

  appendRestartMarker(label: string): void {
    this.pushStderrLine(`--- ${label} ---`, true);
  }

  updateScheduleName(name: string): void {
    const pid = this.child?.pid;
    if (pid == null) return;
    this.writeFrame({ type: 'context', context: { scheduleName: name } });
  }

  async waitForReady(timeoutMs: number): Promise<ReadyFrame> {
    if (this.terminationError) throw this.terminationError;
    const result = await this.ready.wait(timeoutMs);
    if (!result) throw new Error('等待 ready 帧超时');
    if (result instanceof Error) throw result;
    return result;
  }

  async waitForExit(timeoutMs: number): Promise<Parameters<ResidentExecutorOptions['onExit']>[0] | null> {
    return await this.exit.wait(timeoutMs) ?? null;
  }

  start(): void {
    const command = this.options.schedule.scriptConfig?.command?.trim();
    if (!command) throw new Error('常驻脚本缺少可执行命令');
    let owned: ReturnType<typeof spawnResidentProcess>;
    try {
      owned = (this.options.processFactory ?? spawnResidentProcess)(command, this.options.schedule.workingDir?.trim() || undefined, buildScriptEnv(), this.options.windowsProcessJobAddon, this.options.posixResidentOwner);
    } catch (error) {
      queueMicrotask(() => this.handleExit(null, null, error instanceof Error ? error : new Error(String(error))));
      return;
    }
    const { child, terminate } = owned;
    this.child = child;
    child.stdin?.on('error', () => {
    });
    child.stdout?.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.onStderr(chunk));
    const owner = ownChildProcess(child, {
      requireTreeConfirmation: true,
      spawnFailureConfirmsRelease: owned.spawnFailureConfirmsRelease,
      terminate,
    });
    this.owner = owner;
    owned.onUnconfirmedTermination?.(error => this.handleExit(null, null, error));
    void owner.physicalCompletion.then(async physical => {
      if (physical.kind === 'exit') void owner.terminate(2_000);
      await owner.drain(2_000);
      if (physical.kind === 'exit') this.handleExit(physical.code, physical.signal);
      else this.handleExit(null, null, physical.error);
    });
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

  sendEvent(seq: number, event: ResidentStartEvent, firedAt: number, runId: string): Promise<EventResultFrame> {
    if (this.terminationError) return Promise.reject(this.terminationError);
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

  abandonEvent(seq: number): void {
    if (this.eventWaiter?.seq === seq) {
      const waiter = this.eventWaiter;
      this.eventWaiter = null;
      this.abandonedSeq = seq;
      waiter.reject(new Error('事件已取消'));
    }
  }

  hasAbandonedEvent(): boolean {
    return this.abandonedSeq !== null;
  }

  sendStop(reason: string): void {
    this.writeFrame({ type: 'stop', reason });
  }

  finishLifecycle(): void {
    if (this.inflightCalls.size === 0) {
      this.child?.stdin?.end();
      return;
    }
    void Promise.allSettled([...this.inflightCalls]).then(() => this.child?.stdin?.end());
  }

  kill(): void {
    void this.owner?.terminate(2_000);
  }

  private onStdout(chunk: Buffer): void {
    this.stdout.write(chunk, raw => {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.trim()) this.handleLine(line);
    });
    if (this.stdout.pending.length > SCRIPT_FRAME_CAP) {
      this.stdout.pending = '';
      this.options.onViolation(`协议帧超过 ${SCRIPT_FRAME_CAP} 字节上限`);
    }
  }

  private onStderr(chunk: Buffer): void {
    this.stderr.write(chunk, raw => this.pushStderrLine(raw.replace(/\r$/, '')));
    if (this.stderr.pending.length > STDERR_LINE_CAP * 4) {
      this.pushStderrLine(this.stderr.pending.slice(0, STDERR_LINE_CAP));
      this.stderr.pending = '';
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
    const parsed = this.session.parse(line);
    if (!parsed.ok) {
      if (parsed.fatal) this.options.onViolation(parsed.error.message);
      return;
    }
    this.lastActivityAt = Date.now();
    const frame = parsed.frame;
    switch (frame.type) {
      case 'ready':
        this.ready.settle(frame);
        this.options.onReady(frame);
        return;
      case 'heartbeat':
        this.options.onHeartbeat(frame);
        return;
      case 'event_result':
        if (this.abandonedSeq !== null && frame.seq === this.abandonedSeq) {
          this.abandonedSeq = null;
          return;
        }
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
    if (this.abandonedSeq !== null) {
      this.writeFrame(callFailure(id, 'EVENT_FINISHED', '事件已取消或结束，能力调用已拒绝'));
      return;
    }
    if (this.inflightCalls.size >= SCRIPT_MAX_INFLIGHT_CALLS) {
      this.writeFrame(callFailure(id, 'TOO_MANY_INFLIGHT_CALLS', `同时在途的能力调用最多 ${SCRIPT_MAX_INFLIGHT_CALLS} 个`));
      return;
    }
    const task = (async () => {
      try {
        const result = await this.options.handleCall(method, params);
        const reply = { type: 'call_result' as const, id, ok: true as const, result: result ?? null };
        if (serializeScriptFrame(reply as unknown as Record<string, unknown>, SCRIPT_PROTOCOL).length > SCRIPT_FRAME_CAP) {
          this.writeFrame(callFailure(id, 'RESULT_TOO_LARGE', `能力返回值超过单帧 ${SCRIPT_FRAME_CAP} 字符上限`));
          return;
        }
        this.writeFrame(reply);
      } catch (error) {
        this.writeFrame(callFailure(id,
          error instanceof Error && 'code' in error ? String(error.code) : 'CAPABILITY_ERROR',
          error instanceof Error ? error.message : String(error),
        ));
      }
    })();
    trackCall(this.inflightCalls, task);
  }

  private writeFrame(frame: Parameters<typeof serializeScriptFrame>[0] | EventFrame): void {
    if (!this.child || this.child.stdin?.destroyed) return;
    try {
      this.child.stdin?.write(serializeScriptFrame(frame as unknown as Record<string, unknown>, SCRIPT_PROTOCOL));
    } catch {
    }
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    if (this.terminationError) return;
    const detail = error?.message ?? (signal ? `signal=${signal}` : `code=${code ?? 'null'}`);
    this.terminationError = new Error(`常驻执行体已退出（${detail}）`);
    this.ready.settle(this.terminationError);
    if (this.eventWaiter) {
      const waiter = this.eventWaiter;
      this.eventWaiter = null;
      waiter.reject(new Error(`常驻执行体在事件完成前退出（${detail}）`));
    }
    this.options.onTerminated?.(this.terminationError);
    void this.finalizeExit(code, signal, error);
  }

  private async finalizeExit(code: number | null, signal: NodeJS.Signals | null, error?: Error): Promise<void> {
    const owner = this.owner;
    owner?.cleanupStreams();
    if (owner) await owner.ownershipReleased;
    const info = { code, signal, ...(error ? { error } : {}) };
    this.exit.settle(info);
    this.options.onExit(info);
  }
}
