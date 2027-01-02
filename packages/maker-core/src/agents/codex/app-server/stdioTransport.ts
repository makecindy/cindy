import { promisify } from 'node:util';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  BoundedLineReader,
  CloseHandler,
  LineHandler,
  RequestDelivery,
  StderrHandler,
  Transport,
} from './transport.js';

export interface StdioTransportOptions {
  binaryPath: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  extraArgs?: string[];
  exclusiveReader?: boolean;
  onProcessSpawned?: (pid: number, child: ChildProcessWithoutNullStreams) => void | (() => void);
  gracefulCloseMs?: number;
  forceKillGraceMs?: number;
  killConfirmationMs?: number;
  outputDrainMs?: number;
}

const GRACEFUL_CLOSE_MS = 1_500;
const FORCE_KILL_GRACE_MS = 1_000;
const KILL_CONFIRMATION_MS = 500;
const OUTPUT_DRAIN_MS = 1_000;
const STDOUT_EOF_GRACE_MS = 250;

function detachedText(value: string): string {
  return Buffer.from(value, 'utf16le').toString('utf16le');
}

export function createStdioTransport(opts: StdioTransportOptions): Transport & Partial<BoundedLineReader> {
  if (!opts.binaryPath) {
    throw new Error('createStdioTransport: binaryPath is required');
  }

  const lineHandlers = new Set<Parameters<BoundedLineReader['readBoundedLines']>[0]>();
  const stderrHandlers = new Set<StderrHandler>();
  const closeHandlers = new Set<CloseHandler>();
  const exitConfirmedHandlers = new Set<() => void>();
  const lineBuffer: string[] = [];
  let lineHandlerArmed = false;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let exited = false;
  let sawStdout = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let outputFinalized = false;
  let stdoutEndTimer: ReturnType<typeof setTimeout> | undefined;
  let disconnectedByEof = false;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let sqliteInitializationError = false;
  let nativeSqliteInitializationFailed = false;
  let finishExitWait: (() => void) | undefined;

  const args = ['app-server', ...(opts.extraArgs ?? [])];
  const child: ChildProcessWithoutNullStreams = spawn(opts.binaryPath, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    detached: false,
  });
  let disposeProcessRegistration: (() => void) | undefined;
  if (child.pid != null && child.pid > 0) {
    try {
      const dispose = opts.onProcessSpawned?.(child.pid, child);
      if (typeof dispose === 'function') disposeProcessRegistration = dispose;
    } catch {
    }
  }

  child.stdout.setEncoding('utf8');
  if (opts.exclusiveReader) child.stdout.pause();
  let stdoutBuffer = '';
  let stdoutBytes = 0;
  let lineLimit: Parameters<BoundedLineReader['readBoundedLines']>[1] | undefined;
  const resetStdoutLine = (): void => {
    stdoutBuffer = '';
    stdoutBytes = 0;
  };
  const appendStdout = (part: string): void => {
    stdoutBuffer += part;
    if (!lineLimit) return;
    stdoutBytes += Buffer.byteLength(part);
    const { maxBytes, peekChars } = lineLimit;
    if (stdoutBytes <= maxBytes + 1 || stdoutBuffer.length <= 2 * peekChars + 1) return;
    const kept = detachedText(stdoutBuffer.slice(0, peekChars) + stdoutBuffer.slice(-peekChars - 1));
    stdoutBuffer = kept;
  };
  const emitStdoutLine = (stripCr: boolean): void => {
    const hasCr = stripCr && stdoutBuffer.endsWith('\r');
    const line = hasCr ? stdoutBuffer.slice(0, -1) : stdoutBuffer;
    const bytes = stdoutBytes - (hasCr ? 1 : 0);
    resetStdoutLine();
    if (closed) return;
    if (lineLimit && bytes > lineLimit.maxBytes) {
      for (const cb of lineHandlers) cb(line, bytes);
      return;
    }
    if (!lineHandlerArmed) {
      lineBuffer.push(line);
      return;
    }
    for (const cb of lineHandlers) cb(line);
  };
  const onStdoutData = (chunk: string): void => {
    sawStdout = true;
    if (closed) return;
    let start = 0;
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      appendStdout(chunk.slice(start, end));
      emitStdoutLine(true);
      if (closed) return;
      start = end + 1;
    }
    appendStdout(chunk.slice(start));
  };
  const onStdoutEnd = (): void => {
    if (stdoutBuffer) emitStdoutLine(false);
    resetStdoutLine();
    if (closed || exited) return;
    stdoutEndTimer = setTimeout(() => {
      if (closed || exited) return;
      disconnectedByEof = true;
      fireClose('child stdout ended before process exit');
    }, STDOUT_EOF_GRACE_MS);
    stdoutEndTimer.unref?.();
  };
  child.stdout.on('data', onStdoutData);
  child.stdout.once('end', onStdoutEnd);

  child.stderr.setEncoding('utf8');
  let stderrBuffer = '';
  const emitStderrLine = (line: string): void => {
    const trimmed = line.replace(/\r$/, '');
    if (!trimmed) return;
    const match = /^Error: failed to initialize sqlite state runtime under (.+): failed to initialize state runtime at (.+)$/.exec(trimmed);
    if (match && match[1] === match[2]) sqliteInitializationError = true;
    for (const cb of stderrHandlers) cb(trimmed);
  };
  child.stderr.on('data', (chunk: string) => {
    if (outputFinalized) return;
    stderrBuffer += chunk;
    const idx = stderrBuffer.lastIndexOf('\n');
    if (idx === -1) return;
    const lines = stderrBuffer.slice(0, idx).split('\n');
    stderrBuffer = stderrBuffer.slice(idx + 1);
    for (const line of lines) emitStderrLine(line);
  });

  const fireClose = (reason: string): void => {
    if (closed) return;
    closed = true;
    if (stdoutEndTimer) clearTimeout(stdoutEndTimer);
    lineBuffer.length = 0;
    resetStdoutLine();
    if (!outputFinalized && child.stdout.isPaused()) child.stdout.resume();
    for (const cb of closeHandlers) {
      try { cb({ reason }); } catch { }
    }
  };

  const finishOutput = (reason: string, drained: boolean): void => {
    if (outputFinalized) return;
    outputFinalized = true;
    if (drainTimer) clearTimeout(drainTimer);
    if (drained) emitStderrLine(stderrBuffer);
    stderrBuffer = '';
    nativeSqliteInitializationFailed = drained && exited && exitCode === 1 && exitSignal === null
      && !closed && !sawStdout && sqliteInitializationError;
    child.stdout.off('data', onStdoutData);
    child.stdout.off('end', onStdoutEnd);
    fireClose(reason);
  };

  const confirmExit = (): void => {
    if (exited) return;
    exited = true;
    if (stdoutEndTimer) clearTimeout(stdoutEndTimer);
    try { disposeProcessRegistration?.(); } catch { }
    disposeProcessRegistration = undefined;
    finishExitWait?.();
    if (exitConfirmedHandlers.size > 0) {
      const handlers = [...exitConfirmedHandlers];
      exitConfirmedHandlers.clear();
      for (const cb of handlers) {
        try { cb(); } catch { }
      }
    }
  };
  const exitReason = () => `child exited (${exitSignal ? `signal=${exitSignal}` : `exit code=${exitCode ?? 'null'}`})`;

  child.on('error', (err) => {
    const reason = `child error: ${err.message}`;
    if (child.pid == null) {
      confirmExit();
      finishOutput(reason, false);
    } else fireClose(reason);
  });
  child.stdin.on('error', (err) => {
    if (!exited) fireClose(`child stdin error: ${err.message}`);
  });
  child.on('exit', (code, signal) => {
    if (exited) return;
    exitCode = code;
    exitSignal = signal;
    confirmExit();
    if (closed && !disconnectedByEof) finishOutput(exitReason(), false);
    else {
      drainTimer = setTimeout(() => finishOutput(`${exitReason()}; output drain timed out`, false), opts.outputDrainMs ?? OUTPUT_DRAIN_MS);
      drainTimer.unref?.();
    }
  });
  child.on('close', () => finishOutput(exitReason(), true));

  const waitForExit = async (timeoutMs: number): Promise<boolean> => {
    if (exited) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve) => {
        finishExitWait = resolve;
        timer = setTimeout(resolve, timeoutMs);
      });
      return exited;
    } finally {
      finishExitWait = undefined;
      if (timer) clearTimeout(timer);
    }
  };

  const subscribeLines = (handler: Parameters<BoundedLineReader['readBoundedLines']>[0]): (() => void) => {
    lineHandlers.add(handler);
    if (!lineHandlerArmed) {
      lineHandlerArmed = true;
      if (lineBuffer.length > 0) {
        const drained = lineBuffer.splice(0);
        for (const line of drained) {
          for (const cb of lineHandlers) cb(line);
        }
      }
    }
    return () => { lineHandlers.delete(handler); };
  };

  return {
    ...(opts.exclusiveReader ? {
      readBoundedLines(handler, limit) {
        if (lineLimit) throw new Error('StdioTransport: exclusive reader already attached');
        lineLimit = limit;
        subscribeLines(handler);
        child.stdout.resume();
        if (child.stdout.readableLength) child.stdout.read(child.stdout.readableLength);
      },
    } satisfies BoundedLineReader : {}),
    async sampleResumeStack() {
      if (process.platform !== 'darwin' || !child.pid || exited || closed) return [];
      const { stdout } = await promisify(execFile)('/usr/bin/sample',
        [String(child.pid), '1', '20', '-file', '/dev/stdout'],
        { timeout: 3_000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024 });
      const graph = stdout.split('Call graph:')[1]?.split('Total number in stack')[0] ?? '';
      const frames = new Set<string>();
      for (const line of graph.split('\n')) {
        const symbol = line.match(/^\s*[+!:|\s]*\d+\s+(.+?)\s+\(in [^)]+\)/)?.[1];
        if (symbol && symbol !== '???') frames.add(symbol.slice(0, 160));
      }
      return [...frames].slice(0, 96);
    },
    nativeSqliteInitializationFailed: () => nativeSqliteInitializationFailed,
    writeLine(line: string, delivery?: RequestDelivery): Promise<void> {
      if (closed || exited || !child.stdin.writable) {
        return Promise.reject(new Error('StdioTransport.writeLine after close'));
      }
      if (delivery) delivery.awaitingReply = true;
      return new Promise<void>((resolve, reject) => {
        const ok = child.stdin.write(line + '\n', 'utf8', (err) => {
          if (err) reject(err);
          else resolve();
        });
        if (!ok) {
        }
      });
    },

    onLine(handler: LineHandler): () => void {
      if (opts.exclusiveReader) throw new Error('StdioTransport: onLine is unavailable with an exclusive reader');
      return subscribeLines(handler);
    },

    onStderr(handler: StderrHandler): () => void {
      stderrHandlers.add(handler);
      return () => { stderrHandlers.delete(handler); };
    },

    onClose(handler: CloseHandler): () => void {
      closeHandlers.add(handler);
      return () => { closeHandlers.delete(handler); };
    },

    onExitConfirmed(handler: () => void): () => void {
      if (exited) {
        let active = true;
        queueMicrotask(() => {
          if (!active) return;
          try { handler(); } catch { }
        });
        return () => { active = false; };
      }
      exitConfirmedHandlers.add(handler);
      return () => { exitConfirmedHandlers.delete(handler); };
    },

    close(reason = 'StdioTransport.close()'): Promise<void> {
      if (exited) {
        if (!closed) {
          nativeSqliteInitializationFailed = false;
          if (!outputFinalized) finishOutput(reason, false);
          else fireClose(reason);
        }
        return Promise.resolve();
      }
      if (!closePromise) {
        closePromise = Promise.resolve().then(async () => {
          if (exited) return;
          if (!child.stdin.writableEnded) {
            try { child.stdin.end(); } catch { }
          }
          if (await waitForExit(opts.gracefulCloseMs ?? GRACEFUL_CLOSE_MS)) return;
          try { child.kill('SIGTERM'); } catch { }
          if (await waitForExit(opts.forceKillGraceMs ?? FORCE_KILL_GRACE_MS)) return;
          try { child.kill('SIGKILL'); } catch { }
          if (await waitForExit(opts.killConfirmationMs ?? KILL_CONFIRMATION_MS)) return;
          throw new Error('Codex runtime cleanup failed: app-server exit was not confirmed after SIGKILL');
        }).finally(() => {
          closePromise = null;
        });
        fireClose(reason);
      }
      return closePromise;
    },
  };
}
