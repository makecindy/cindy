/**
 * PiTransport — pi `--mode rpc` JSONL 字节流的双向 transport 抽象。
 *
 * 设计动机(与 codex app-server transport 同构):
 *   `PiRpcProcess` 协议层只跟「一行行 JSON」打交道, 跟字节流从哪来无关。把字节流
 *   抽象到这个 interface 后, 同一份 client 能同时驱动:
 *     - StdioTransport: 本地 spawn `pi --mode rpc`, 接 stdin/stdout (历史行为)
 *     - SshPiTransport (host 侧): 远端 pi 经 `RemoteHost.execStream` 桥接的 ssh
 *       channel 字节流 (desktop 层实现, maker-core 只依赖本接口)
 *   两种 transport 对 client 表现完全一致 (writeLine + onLine + onClose)。
 *
 * 协议无关性:
 *   transport 只搬字节流, 不解析 JSON, 不做 framing 之外的握手。JSONL 分帧 (LF、
 *   strip 尾部 \r) 由 PiRpcProcess 侧的 attachJsonlReader 负责。
 *
 * 错误模型:
 *   - writeLine() reject = "这一行没写出去" (caller 自行决定怎么处理)
 *   - 本地 onClose = 已确认进程退出;远端仍沿用其 channel 关闭语义
 *   - 本地 onDisconnect = RPC 管道失联但进程退出未确认,不能提前清理 runtime
 *   - RPC 失联后仍须 close() 确认终止;不靠静默时长推断管道失联
 *
 * 生命周期语义 (SSH remote 关键差异):
 *   - 本地 stdio: close() = SIGTERM → 宽限期 → SIGKILL 子进程
 *   - 远端 ssh channel: close() = 关闭 channel (kill 远端进程); 远端 pi 没有
 *     daemon 形态, 断链即进程终止, 重连 = 重新 exec + switch_session resume
 *     (见 docs/research/pi-ssh-remote-feasibility.md §4 实测)。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { MAX_JSONL_BUFFER_CHARS } from './rpc-limits.js';
export { MAX_JSONL_BUFFER_CHARS } from './rpc-limits.js';

import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import type { Logger } from '../../interfaces/logger.js';

/** transport 关闭信息:远端进程退出码 / 信号 + 人类可读原因。 */
export interface PiTransportCloseInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  reason: string;
}

export type PiLineHandler = (line: string) => void;
export type PiCloseHandler = (info: PiTransportCloseInfo) => void;
export type PiOversizedFrameHandler = () => void;
export type PiDisconnectReason = 'stdout-ended' | 'stdout-closed' | 'stdout-error' | 'stdin-error';

/**
 * 双向 transport。一个实例只服务一个 PiRpcProcess (1:1)。
 */
export interface PiTransport {
  /** 把一行 JSONL (不含尾部 \n) 写到对端。reject = "这一行没写出去"。 */
  writeLine(line: string): Promise<void>;

  /** 注册逐行 JSONL 回调 (fan-out), 返回 unsubscribe。 */
  onLine(handler: PiLineHandler): () => void;

  /** (可选) 注册 stderr / 诊断行 handler。 */
  onStderr?(handler: (line: string) => void): () => void;

  /** 注册关闭回调。触发后此 transport 不再可用, writeLine 一律 reject。 */
  onClose(handler: PiCloseHandler): () => void;

  /** RPC pipes are unusable; this is NOT proof that the executor exited. */
  onDisconnect?(handler: (reason: PiDisconnectReason) => void): () => void;

  /**
   * (可选) 丢掉超限 JSONL 帧时通知协议层。合法 get_entries 带图历史可以超过
   * 16 MiB；transport 必须保持存活，但对应 pending RPC 不能再空等超时。
   */
  onOversizedFrame?(handler: PiOversizedFrameHandler): () => void;

  /** 主动关闭。幂等; resolve 后内部资源已释放。 */
  close(reason?: string): Promise<void>;

  /** 本地进程 pid (ssh 场景无意义, undefined)。 */
  readonly pid: number | undefined;

  /** RPC 已不可用 (进程退出 / 管道失联 / channel 断开 / close() 之后)。 */
  isClosed(): boolean;

  /**
   * (可选)远端 transport 实际使用的 pi 二进制路径。本地 stdio 不设(用 deps.binaryPath);
   * SshPiTransport 设远端 `$INSTALL_DIR/pi/pi`。PiAgent 的 plan-mode 扩展路径 /
   * subagent 二进制 env 需要它 —— 远端场景必须指向远端文件。
   */
  readonly remoteBinaryPath?: string;

  /**
   * (可选)daemon 模式会话结束钩子:用户主动 close 会话时杀掉远端 daemon 持有的 pi
   * 进程(对齐 CC/Codex daemon 生命周期)。普通(非 daemon)transport 不设。
   */
  killRemoteSession?: () => Promise<void>;

  /**
   * (可选)远端会话按需建立 Desktop host loopback provider 的 SSH reverse-forward。
   * 启动时只为当前 provider 建隧道；会话内 setModel 切到其它 host-backed provider
   * 时先调用本钩子，成功后才允许更新路由快照或发送 set_model RPC。
   */
  ensureHostProxyForward?: (spec: {
    localUrl: string;
    remotePort: number;
  }) => Promise<void>;
}

export interface PiStdioTransportOptions {
  binaryPath: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  logger: Logger;
  /** 本地进程生命周期观察器; 返回值在该 spawn 的 error/close 时幂等调用。 */
  onProcessSpawned?: (pid: number) => void | (() => void);
}

/**
 * 本地 stdio transport:spawn `pi --mode rpc`, 双向接 stdin/stdout/stderr。
 * 从原 PiRpcProcess 内联逻辑迁出, 行为不变 (JSONL framing 仍由上层负责)。
 */
export function createPiStdioTransport(opts: PiStdioTransportOptions): PiTransport {
  const child: ChildProcessWithoutNullStreams = spawn(opts.binaryPath, opts.args, {
    cwd: opts.cwd,
    env: opts.env as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    // #5173:pi.exe 是 Bun 编译的控制台子系统可执行文件,Windows 上不隐藏窗口会为每个
    // 本机会话派生一个 conhost.exe;与仓库内其它 agent 子进程 spawn 保持一致。
    windowsHide: true,
  });
  const logger = opts.logger;

  let closed = false;
  let disconnected: PiDisconnectReason | undefined;
  let disconnectNotified = false;
  let disconnectTimer: ReturnType<typeof setTimeout> | undefined;
  // First close permanently fences writes. Individual termination attempts are
  // shared while in flight, then cleared after failure so a later owner can
  // run a fresh SIGTERM -> SIGKILL sequence.
  let closing = false;
  let closeAttempt: Promise<void> | null = null;
  let exitInfo: PiTransportCloseInfo | null = null;
  let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
  let disposeProcessRegistration: (() => void) | undefined;
  if (child.pid != null && child.pid > 0) {
    try {
      const dispose = opts.onProcessSpawned?.(child.pid);
      if (typeof dispose === 'function') disposeProcessRegistration = dispose;
    } catch {
      // Observation failures must not block Pi startup. The process simply remains
      // non-terminable in the resource usage panel.
    }
  }

  const lineHandlers = new Set<PiLineHandler>();
  const oversizedHandlers = new Set<PiOversizedFrameHandler>();
  const closeHandlers = new Set<PiCloseHandler>();
  const disconnectHandlers = new Set<(reason: PiDisconnectReason) => void>();
  const stderrHandlers = new Set<(line: string) => void>();
  const stderrBuffer: string[] = [];

  const disposeRegistration = (): void => {
    const dispose = disposeProcessRegistration;
    disposeProcessRegistration = undefined;
    try { dispose?.(); } catch { /* best-effort diagnostic cleanup */ }
  };

  const fireClose = (info: PiTransportCloseInfo): void => {
    if (closed) return;
    closed = true;
    if (exitDrainTimer) clearTimeout(exitDrainTimer);
    exitDrainTimer = undefined;
    if (disconnectTimer) clearTimeout(disconnectTimer);
    disconnectTimer = undefined;
    disposeRegistration();
    for (const handler of closeHandlers) {
      try { handler(info); } catch { /* handler should not throw */ }
    }
  };

  // stderr 行缓冲:handler 在进程已开始吐 stderr 之后才注册(常见于 PiRpcProcess
  // 构造后由 caller 补挂), 缓冲到首个 handler 挂上再 drain, 保证不丢诊断。
  const fireStderr = (line: string): void => {
    if (stderrHandlers.size === 0) {
      stderrBuffer.push(line);
      return;
    }
    for (const handler of stderrHandlers) handler(line);
  };
  const armStderr = (handler: (line: string) => void): (() => void) => {
    stderrHandlers.add(handler);
    if (stderrBuffer.length > 0 && stderrHandlers.size === 1) {
      const drained = stderrBuffer.splice(0);
      for (const line of drained) handler(line);
    }
    return () => { stderrHandlers.delete(handler); };
  };

  // Fence writes before the JSONL reader's EOF flush invokes tail callbacks.
  // Keep reads open through the confirmation window so settled/results survive;
  // only confirmed executor exit/close may release the process lease.
  const disconnect = (reason: PiDisconnectReason): void => {
    if (closed || closing || exitInfo || disconnected) return;
    disconnected = reason;
    // A normal process exit often closes stdout before Node emits `exit`.
    // Fence writes now, but allow a bounded confirmation window so startup
    // failures retain their exit code and drained stderr instead of becoming
    // an unconfirmed RPC-loss error. This is not a long-tool timeout.
    disconnectTimer = setTimeout(() => {
      disconnectTimer = undefined;
      if (closed || closing || exitInfo) return;
      disconnectNotified = true;
      for (const handler of disconnectHandlers) {
        try { handler(reason); } catch { /* owner handles its own cleanup */ }
      }
    }, 250);
    disconnectTimer.unref?.();
  };
  child.stdout.on('end', () => disconnect('stdout-ended'));
  child.stdout.on('close', () => disconnect('stdout-closed'));
  child.stdout.on('error', () => disconnect('stdout-error'));
  child.stdin.on('error', () => disconnect('stdin-error'));

  attachJsonlReader(child.stdout, (line) => {
    // A broken stdin fences new commands immediately, but stdout can still
    // carry already-written results/settled during the confirmation window.
    // Freeze reads only once loss is reported (or executor close is final).
    if (closed || disconnectNotified) return;
    for (const handler of lineHandlers) handler(line);
  }, () => {
    if (closed || disconnectNotified) return;
    for (const handler of oversizedHandlers) handler();
  });
  attachJsonlReader(child.stderr, (line) => {
    if (line.trim().length === 0) return;
    // 轮 40-w3 HIGH:本地 stderr 进日志前做凭证脱敏 —— spawnEnv 合入了 gateway/
    // BYOM/MCP header 真值, 子进程崩溃 dump 可能把它们打到 stderr(远端 daemon
    // 路径已 scrub, 本地与远端必须一致)。
    const redacted = redactSensitiveText(line);
    logger.warn('pi stderr', { line: redacted.slice(0, 2000) });
    fireStderr(redacted);
  });

  child.on('error', (err) => {
    logger.error('pi process error', { message: err.message });
    // kill() may synchronously emit error (e.g. EPERM). An error while
    // terminating is not exit evidence: retain registration and the attempt's
    // escalation/confirmation timers until exit or close actually arrives.
    if (closing) return;
    fireClose({ code: null, signal: null, reason: `pi process error: ${err.message}` });
  });
  child.on('close', (code, signal) => {
    fireClose({ code, signal, reason: `pi process exited (code=${code}, signal=${signal})` });
  });
  child.on('exit', (code, signal) => {
    // A shell/build descendant can inherit the pipes after Pi itself exits.
    // Node's `close` then waits for that descendant, potentially indefinitely.
    // Exit is authoritative executor loss, but allow already-written RPC tail
    // frames to drain before notifying owners. This is NOT a tool timeout:
    // a quiet, live Pi process never enters this path.
    closing = true;
    const info = { code, signal, reason: `pi process exited (code=${code}, signal=${signal})` };
    exitInfo = info;
    if (closed) return;
    exitDrainTimer = setTimeout(() => {
      fireClose(info);
      // Release only our pipe endpoints after the confirmed executor exit.
      // No process-tree kill or automatic command replay is performed.
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
    }, 250);
    exitDrainTimer.unref?.();
  });

  const KILL_GRACE_MS = 3_000;
  // SIGKILL 后确认退出的窗口(轮 40-w4-t3 HIGH —— 对齐 session-registry)。
  const KILL_CONFIRM_MS = 5_000;

  const runCloseAttempt = async (reason: string): Promise<void> => {
    // Every fresh attempt gets its own timers and close listener. A previous
    // unconfirmed SIGKILL does not prove the process exited, so retries must
    // send both signals again instead of replaying a cached error.
    let survived = false;
    await new Promise<void>((resolve) => {
      let done = false;
      let confirmTimer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (killTimer) clearTimeout(killTimer);
        if (confirmTimer) clearTimeout(confirmTimer);
        child.removeListener('close', onClose);
        closeHandlers.delete(onConfirmedExit);
        resolve();
      };
      const onClose = (): void => finish();
      const onConfirmedExit = (): void => { if (exitInfo) finish(); };
      const killTimer = exitInfo ? undefined : setTimeout(() => {
        if (exitInfo) return; // Confirmed exit is still draining its tail frames.
        try { child.kill('SIGKILL'); } catch { /* still require exit confirmation */ }
        if (done) return;
        confirmTimer = setTimeout(() => {
          if (exitInfo) return;
          survived = true;
          logger.error('pi process did not confirm exit after SIGKILL', {
            pid: child.pid,
          });
          finish();
        }, KILL_CONFIRM_MS);
        confirmTimer.unref?.();
      }, KILL_GRACE_MS);
      killTimer?.unref?.();
      // The same close notification also completes an explicit Stop/close
      // racing an exit whose inherited pipes have not reached EOF yet.
      closeHandlers.add(onConfirmedExit);
      child.once('close', onClose);
      if (exitInfo) return;
      try {
        child.kill('SIGTERM');
      } catch {
        // A thrown kill failure is not proof of exit either. Keep escalation.
      }
    });

    if (survived) {
      // Do not fire onClose: its contract is confirmed process termination.
      // A late real close remains authoritative through the global listener.
      throw new Error('pi process did not confirm exit after SIGKILL');
    }
    fireClose({
      code: null,
      signal: null,
      reason,
    });
  };

  return {
    writeLine(line: string): Promise<void> {
      if (closed || closing || disconnected) return Promise.reject(new Error('pi transport already closed'));
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(line + '\n', (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },

    onLine(handler: PiLineHandler): () => void {
      lineHandlers.add(handler);
      return () => { lineHandlers.delete(handler); };
    },

    onStderr(handler): () => void {
      return armStderr(handler);
    },

    onClose(handler: PiCloseHandler): () => void {
      closeHandlers.add(handler);
      return () => { closeHandlers.delete(handler); };
    },

    onDisconnect(handler): () => void {
      disconnectHandlers.add(handler);
      if (disconnectNotified && disconnected) handler(disconnected);
      return () => { disconnectHandlers.delete(handler); };
    },

    onOversizedFrame(handler: PiOversizedFrameHandler): () => void {
      oversizedHandlers.add(handler);
      return () => { oversizedHandlers.delete(handler); };
    },

    close(reason = 'pi transport close()'): Promise<void> {
      if (closed) return Promise.resolve();
      if (closeAttempt) return closeAttempt;

      // Keep the write fence after a failed attempt: the process may still be
      // alive, but it must never resume protocol traffic while owners retry
      // termination through Session/PiAgent/Maker cleanup paths.
      closing = true;
      const attempt = runCloseAttempt(reason);
      closeAttempt = attempt;
      void attempt.then(
        () => {
          if (closeAttempt === attempt) closeAttempt = null;
        },
        () => {
          if (closeAttempt === attempt) closeAttempt = null;
        },
      );
      return attempt;
    },

    get pid(): number | undefined {
      return child.pid ?? undefined;
    },

    isClosed(): boolean {
      // Unavailable RPC does not imply confirmed executor termination. close()
      // still retries termination until the process exit is observed.
      return closed || closing || disconnected !== undefined;
    },

    get remoteBinaryPath(): undefined {
      return undefined;
    },
  };
}

/**
 * 协议合规的 JSONL 读取:只按 \n 切,strip 尾部 \r,跨 chunk 维护缓冲。
 * (pi docs/rpc.md 明确警告 Node readline 不合规。)
 *
 * 轮 21 H-3:缓冲无界增长防护 —— 损坏/恶意 pi 进程持续输出无 \n 的字节流时
 * buffer 无限累积会 OOM 整个进程。超过上限必须丢掉**当前这一行**并告警。
 *
 * 合法 `get_entries` 在带图长任务里可以超过 16 Mi 字符。超限不能把行边界重置成
 * “从此开始是新帧”:那会把同一行的残余 base64 当下一行 JSON。正确做法是继续丢到
 * 下一个 `\n`,再恢复分帧。
 */
export function attachJsonlReader(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onOversizedFrame?: () => void,
): void {
  let decoder = new StringDecoder('utf8');
  let buffer = '';
  // 还没拼进 buffer 的无换行 chunk。大帧按 64 KiB 管道块到达时,每块都
  // `buffer += chunk; buffer.indexOf('\n')` 会把整行反复拍平、从头扫描,
  // 一帧 O(长度²/块大小)(12 MiB 帧约 240ms 主线程)。无换行、未超限、未在丢帧
  // 的块只记下来,等到出现换行、超限或 end 时一次拼接,再走原分帧逻辑。
  let pendingParts: string[] = [];
  let pendingChars = 0;
  const takePending = (text: string): string => {
    if (pendingParts.length === 0) return buffer + text;
    const joined = `${buffer}${pendingParts.join('')}${text}`;
    pendingParts = [];
    pendingChars = 0;
    return joined;
  };
  let skippingOversizedLine = false;

  const resetDecoder = (): void => {
    // 轮 40-w4-t9 HIGH:丢弃时**必须重建 StringDecoder** —— 否则被丢帧末尾
    // 残留的半个多字节字符会留在 decoder 内, 污染后续合法帧。
    decoder = new StringDecoder('utf8');
  };

  const dropThroughNewline = (): boolean => {
    const newlineIndex = buffer.indexOf('\n');
    if (newlineIndex === -1) {
      buffer = '';
      resetDecoder();
      return false;
    }
    buffer = buffer.slice(newlineIndex + 1);
    skippingOversizedLine = false;
    return true;
  };

  const emitCompleteLines = (): void => {
    while (true) {
      if (skippingOversizedLine) {
        if (!dropThroughNewline()) return;
        continue;
      }
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex === -1) {
        if (buffer.length > MAX_JSONL_BUFFER_CHARS) {
          console.warn(
            `[pi] JSONL line buffer exceeded ${MAX_JSONL_BUFFER_CHARS} chars without newline — discarding until next newline`,
          );
          skippingOversizedLine = true;
          onOversizedFrame?.();
          dropThroughNewline();
        }
        return;
      }
      if (newlineIndex > MAX_JSONL_BUFFER_CHARS) {
        console.warn(
          `[pi] JSONL line exceeded ${MAX_JSONL_BUFFER_CHARS} chars — discarding oversized frame`,
        );
        onOversizedFrame?.();
        buffer = buffer.slice(newlineIndex + 1);
        continue;
      }
      let line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      onLine(line);
    }
  };

  stream.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (
      !skippingOversizedLine &&
      !text.includes('\n') &&
      buffer.length + pendingChars + text.length <= MAX_JSONL_BUFFER_CHARS
    ) {
      // 与原逻辑等价:无换行且未超限时 emitCompleteLines 什么也不做。
      if (text.length > 0) {
        pendingParts.push(text);
        pendingChars += text.length;
      }
      return;
    }
    buffer = takePending(text);
    emitCompleteLines();
  });

  stream.on('end', () => {
    buffer = takePending(decoder.end());
    emitCompleteLines();
    if (!skippingOversizedLine && buffer.length > 0 && buffer.length <= MAX_JSONL_BUFFER_CHARS) {
      onLine(buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer);
    }
  });

  // 轮 21 M-1:未处理 'error' 事件会让 Readable 抛未捕获异常崩进程 —— 传输层
  // 错误由 child.on('error') 统一处理, 这里仅阻止任意 stream 上的裸崩溃。
  stream.on('error', () => {
    /* 传输层错误由上层(child 'error' / close)处理 */
  });
}
