import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import { registerAgentProcess, updateAgentProcessLabel } from '../process-monitor/codex-process-registry.js';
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
  stderrLinesPerSecond?: number;
  initialStderrLines?: readonly string[];
  initialEvent?: ResidentStartEvent;
  handleCall: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  onReady: (frame: ReadyFrame) => void;
  onHeartbeat: (frame: HeartbeatFrame) => void;
  onComplete: (frame: CompleteFrame) => void;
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
  private readonly knownDescendants = new Map<number, string>();
  private descendantScanTimer: NodeJS.Timeout | null = null;
  private hostTerminating = false;
  private exitRequested = false;
  private readonly stderrLinesPerSecond: number;
  private peerProtocol: 'cindy-script/1' | 'xdt-maker-script/1' | null = null;
  private readonly session = createScriptFrameSession({ mode: 'resident' });
  private eventWaiter: { seq: number; resolve: (frame: EventResultFrame) => void; reject: (error: Error) => void } | null = null;
  private abandonedSeq: number | null = null;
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
    updateAgentProcessLabel(pid, name);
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
      this.descendantScanTimer = setTimeout(() => {
        this.descendantScanTimer = null;
        this.snapshotDescendants();
      }, 250);
      this.descendantScanTimer.unref?.();
    }
    child.stdin?.on('error', () => {
    });
    child.stdout?.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.onStderr(chunk));
    child.on('error', error => this.handleExit(null, null, error));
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

  abandonEvent(seq: number): void {
    if (this.eventWaiter?.seq === seq) {
      this.eventWaiter = null;
      this.abandonedSeq = seq;
    }
  }

  hasAbandonedEvent(): boolean {
    return this.abandonedSeq !== null;
  }

  sendStop(reason: string): void {
    this.exitRequested = true;
    this.writeFrame({ type: 'stop', reason });
  }

  finishLifecycle(): void {
    this.exitRequested = true;
    const finish = () => {
      try {
        this.child?.stdin?.end();
      } catch {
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
    try {
      this.child?.stdin?.destroy();
    } catch {
    }
    if (this.child?.pid) {
      try {
        killProcessTree(this.child.pid, this.child);
      } catch {
      }
    } else {
      try {
        this.child?.kill('SIGKILL');
      } catch {
      }
    }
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
        this.snapshotDescendants();
        for (const waiter of [...this.readyWaiters]) waiter(frame);
        this.readyWaiters.clear();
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
      this.writeFrame({
        type: 'call_result',
        id,
        ok: false,
        error: { code: 'EVENT_FINISHED', message: '事件已取消或结束，能力调用已拒绝' },
      });
      return;
    }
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
    }
  }

  private async killLeftoverDescendants(): Promise<void> {
    const pid = this.child?.pid;
    if (pid == null) return;
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
      }
      return;
    }
    const known = [...this.knownDescendants];
    const collect = async () => {
      const snapshot = await scanOsProcesses();
      const rows = new Map(snapshot.rows.map(row => [row.pid, row]));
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
        }
      }
    } catch {
    }
  }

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
    void this.finalizeExit(code, signal, error);
  }

  private async finalizeExit(code: number | null, signal: NodeJS.Signals | null, error?: Error): Promise<void> {
    try {
      if (!this.hostTerminating) await this.killLeftoverDescendants();
    } finally {
      this.exitInfo = { code, signal, ...(error ? { error } : {}) };
      this.unregisterProcess?.();
      this.unregisterProcess = null;
      try {
        this.child?.stdin?.destroy();
      } catch {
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
