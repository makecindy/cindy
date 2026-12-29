import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { MAX_JSONL_BUFFER_CHARS } from './rpc-limits.js';
export { MAX_JSONL_BUFFER_CHARS } from './rpc-limits.js';

import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import type { Logger } from '../../interfaces/logger.js';

export interface PiTransportCloseInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  reason: string;
}

export type PiLineHandler = (line: string) => void;
export type PiCloseHandler = (info: PiTransportCloseInfo) => void;
export type PiOversizedFrameHandler = () => void;
export type PiDisconnectReason = 'stdout-ended' | 'stdout-closed' | 'stdout-error' | 'stdin-error';

export interface PiTransport {
  writeLine(line: string): Promise<void>;

  onLine(handler: PiLineHandler): () => void;

  onStderr?(handler: (line: string) => void): () => void;

  onClose(handler: PiCloseHandler): () => void;

  onDisconnect?(handler: (reason: PiDisconnectReason) => void): () => void;

  onOversizedFrame?(handler: PiOversizedFrameHandler): () => void;

  close(reason?: string): Promise<void>;

  readonly pid: number | undefined;

  isClosed(): boolean;

  readonly remoteBinaryPath?: string;

  killRemoteSession?: () => Promise<void>;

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
  onProcessSpawned?: (pid: number) => void | (() => void);
}

export function createPiStdioTransport(opts: PiStdioTransportOptions): PiTransport {
  const child: ChildProcessWithoutNullStreams = spawn(opts.binaryPath, opts.args, {
    cwd: opts.cwd,
    env: opts.env as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logger = opts.logger;

  let closed = false;
  let disconnected: PiDisconnectReason | undefined;
  let disconnectNotified = false;
  let disconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let closing = false;
  let closeAttempt: Promise<void> | null = null;
  let exitInfo: PiTransportCloseInfo | null = null;
  let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
  let disposeProcessRegistration: (() => void) | undefined;
  const pid = child.pid;
  const spawned = pid !== undefined && Number.isInteger(pid) && pid > 0;
  if (spawned) {
    try {
      const dispose = opts.onProcessSpawned?.(pid);
      if (typeof dispose === 'function') disposeProcessRegistration = dispose;
    } catch {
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
    try { dispose?.(); } catch { }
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
      try { handler(info); } catch { }
    }
  };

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

  const disconnect = (reason: PiDisconnectReason): void => {
    if (closed || closing || exitInfo || disconnected) return;
    disconnected = reason;
    disconnectTimer = setTimeout(() => {
      disconnectTimer = undefined;
      if (closed || closing || exitInfo) return;
      disconnectNotified = true;
      for (const handler of disconnectHandlers) {
        try { handler(reason); } catch { }
      }
    }, 250);
    disconnectTimer.unref?.();
  };
  const destroyStdio = (): void => {
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.stdin?.destroy();
  };

  if (spawned) {
    child.stdout.on('end', () => disconnect('stdout-ended'));
    child.stdout.on('close', () => disconnect('stdout-closed'));
    child.stdout.on('error', () => disconnect('stdout-error'));
    child.stdin.on('error', () => disconnect('stdin-error'));

    attachJsonlReader(child.stdout, (line) => {
      if (closed || disconnectNotified) return;
      for (const handler of lineHandlers) handler(line);
    }, () => {
      if (closed || disconnectNotified) return;
      for (const handler of oversizedHandlers) handler();
    });
    attachJsonlReader(child.stderr, (line) => {
      if (line.trim().length === 0) return;
      const redacted = redactSensitiveText(line);
      logger.warn('pi stderr', { line: redacted.slice(0, 2000) });
      fireStderr(redacted);
    });

    child.on('error', (err) => {
      logger.error('pi process error', { message: err.message });
      if (closing) return;
      fireClose({ code: null, signal: null, reason: `pi process error: ${err.message}` });
    });
    child.on('close', (code, signal) => {
      fireClose({ code, signal, reason: `pi process exited (code=${code}, signal=${signal})` });
    });
    child.on('exit', (code, signal) => {
      closing = true;
      const info = { code, signal, reason: `pi process exited (code=${code}, signal=${signal})` };
      exitInfo = info;
      if (closed) return;
      exitDrainTimer = setTimeout(() => {
        fireClose(info);
        destroyStdio();
      }, 250);
      exitDrainTimer.unref?.();
    });
  } else {
    child.once('error', (err) => {
      logger.error('pi process error', { message: err.message });
      if (closed) return;
      fireClose({ code: null, signal: null, reason: `pi process error: ${err.message}` });
      destroyStdio();
    });
  }

  const KILL_GRACE_MS = 3_000;
  const KILL_CONFIRM_MS = 5_000;

  const runCloseAttempt = async (reason: string): Promise<void> => {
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
        if (exitInfo) return;
        try { child.kill('SIGKILL'); } catch { }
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
      closeHandlers.add(onConfirmedExit);
      child.once('close', onClose);
      if (exitInfo) return;
      try {
        child.kill('SIGTERM');
      } catch {
      }
    });

    if (survived) {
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
      if (!spawned || closed || closing || disconnected) return Promise.reject(new Error('pi transport already closed'));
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
      if (!spawned) {
        fireClose({ code: null, signal: null, reason });
        destroyStdio();
        return Promise.resolve();
      }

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
      return closed || closing || disconnected !== undefined;
    },

    get remoteBinaryPath(): undefined {
      return undefined;
    },
  };
}

export function attachJsonlReader(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onOversizedFrame?: () => void,
): void {
  let decoder = new StringDecoder('utf8');
  let buffer = '';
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

  stream.on('error', () => {
  });
}
