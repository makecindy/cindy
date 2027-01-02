import { AcpLineDecoder, type AcpLineTransport, type AcpTransportClosed, type Logger } from '@cindy/maker-core';
import { GHOST_NODE_STDIO_B64_MAX_CHARS } from '../../shared/ghost.js';
import type { NodeWorkerProcess } from '../cindy-brain/nodeRuntimeBroker.js';

const STDERR_TAIL_CHARS = 4_096;
const CLOSE_STEP_MS = 3_000;
const STDOUT_EXIT_GRACE_MS = 250;

function waitForExit(exited: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    void exited.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function failureKind(error: unknown): { errorType: string; errorCode?: string } {
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  return {
    errorType: typeof name === 'string' && /^[A-Za-z]{1,64}$/.test(name) ? name : 'unknown',
    ...(typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? { errorCode: code } : {}),
  };
}

export function createAcpProcessTransport(
  proc: NodeWorkerProcess, logger: Logger, harnessKey?: string,
): AcpLineTransport & { exited: Promise<void> } {
  const lineListeners = new Set<(line: string) => void>();
  const closeListeners = new Set<(info: AcpTransportClosed) => void>();
  let closingByClient = false;
  let processExited = false;
  let opening = false;
  let stdoutEndTimer: ReturnType<typeof setTimeout> | undefined;
  let stopping: Promise<void> | undefined;
  let closedInfo: AcpTransportClosed | null = null;
  let stderrTail = '';
  const stderrDecoder = new TextDecoder();
  let markExited!: () => void;
  const exited = new Promise<void>((resolve) => { markExited = resolve; });

  const decoder = new AcpLineDecoder((line) => {
    if (proc.hostStopReason === 'byok-model-relay-revoked') return;
    for (const listener of [...lineListeners]) listener(line);
  });
  const fireClose = (info: AcpTransportClosed): void => {
    if (closedInfo) return;
    closedInfo = info;
    const listeners = [...closeListeners];
    closeListeners.clear();
    for (const listener of listeners) listener(info);
  };

  function reportEof(): void {
    fireClose({
      reason: 'protocol-error', detail: 'stdout ended before process exit',
      ...(proc.hostStopReason ? { hostStopReason: proc.hostStopReason } : {}),
      ...(proc.byokBindingRemoved ? { byokBindingRemoved: true } : {}),
    });
  }

  proc.stdout.on('data', (chunk) => {
    try {
      decoder.push(typeof chunk === 'string' ? chunk : new Uint8Array(chunk));
    } catch (error) {
      logger.warn('acp endpoint wrote an oversized line; stopping it', { message: String(error) });
      try { proc.kill(); } catch { }
    }
  });
  proc.stdout.once?.('end', () => {
    if (closedInfo || closingByClient) return;
    stdoutEndTimer = setTimeout(() => {
      try { decoder.flush(); } catch { }
      try {
        if (!opening) reportEof();
      } finally {
        void stopOnce().catch(() => logger.warn('acp endpoint did not exit after stdout ended'));
      }
    }, STDOUT_EXIT_GRACE_MS);
    stdoutEndTimer.unref?.();
  });
  proc.stderr.on('data', (chunk) => {
    if (proc.redactStderr) {
      stderrTail = '[REDACTED]';
      return;
    }
    stderrTail = (stderrTail + (typeof chunk === 'string' ? chunk : stderrDecoder.decode(chunk, { stream: true }))).slice(-STDERR_TAIL_CHARS);
  });
  proc.on('exit', (code, signal) => {
    processExited = true;
    clearTimeout(stdoutEndTimer);
    try { decoder.flush(); } catch { }
    const detail = `exit ${code ?? 'null'}${signal ? ` ${signal}` : ''}`;
    stderrTail += stderrDecoder.decode();
    const sharedServiceTimeout = harnessKey === '_root__doubao-cindy-acp:doubao'
      && !closingByClient && !proc.hostStopReason && !proc.redactStderr && code === 3 && !signal
      && /(?:^|\n)service_unavailable: 连接共享服务超时，请稍后重试$/.test(stderrTail.trimEnd());
    if (!closingByClient && stderrTail.trim()) {
      logger.warn('acp endpoint exited', { detail, stderrTail: stderrTail.slice(-1_024) });
    }
    fireClose({
      reason: closingByClient ? 'closed-by-client' : 'peer-exited', detail,
      ...(proc.byokBindingRemoved ? { byokBindingRemoved: true } as const : {}),
      ...(sharedServiceTimeout ? { startupFailure: 'shared-service-timeout' as const } : {}),
      ...(proc.hostStopReason && (!closingByClient || proc.hostStopReason === 'byok-model-relay-revoked')
        ? { hostStopReason: proc.hostStopReason } : {}),
    });
    markExited();
  });
  proc.on('error', (error) => {
    logger.warn('acp endpoint process error', { message: error.message });
  });

  async function stopProcess(): Promise<void> {
    try { proc.sendControl?.({ type: 'stdin-end' }); } catch (error) { logger.warn('acp endpoint stdin could not be closed', failureKind(error)); }
    if (await waitForExit(exited, CLOSE_STEP_MS)) return;
    if (!closingByClient && !closedInfo) reportEof();
    try { proc.kill(); } catch { }
    if (await waitForExit(exited, CLOSE_STEP_MS)) return;
    try { proc.kill('SIGKILL'); } catch { }
    if (await waitForExit(exited, CLOSE_STEP_MS)) return;
    throw new Error('ACP endpoint did not exit');
  }

  function stopOnce(): Promise<void> {
    if (processExited) return Promise.resolve();
    return stopping ??= stopProcess().finally(() => { stopping = undefined; });
  }

  function writeLine(line: string): void {
    const encoded = Buffer.from(`${line}\n`, 'utf8').toString('base64');
    if (encoded.length <= GHOST_NODE_STDIO_B64_MAX_CHARS) {
      proc.stdin.write(encoded);
      return;
    }
    for (let offset = 0; offset < encoded.length; offset += GHOST_NODE_STDIO_B64_MAX_CHARS) {
      proc.stdin.write(encoded.slice(offset, offset + GHOST_NODE_STDIO_B64_MAX_CHARS));
    }
  }

  return {
    exited,
    setSessionOpening(value) { opening = value; },
    write(line) {
      if (closedInfo || closingByClient) throw new Error('ACP endpoint is not running');
      if (stdoutEndTimer) {
        let method: unknown;
        try { method = JSON.parse(line)?.method; } catch { }
        if (!stopping && (method === 'session/cancel' || method === 'session/close')) {
          try { if (!proc.stdin.destroyed) writeLine(line); }
          catch (error) { logger.warn('acp endpoint control write failed after stdout ended', failureKind(error)); }
          return;
        }
        if (opening) return;
        throw new Error('ACP endpoint is not running');
      }
      if (proc.stdin.destroyed) throw new Error('ACP endpoint is not running');
      writeLine(line);
    },
    onLine(listener) {
      lineListeners.add(listener);
      return () => lineListeners.delete(listener);
    },
    onClose(listener) {
      if (closedInfo) {
        const info = closedInfo;
        queueMicrotask(() => listener(info));
        return () => {};
      }
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      closingByClient = true;
      clearTimeout(stdoutEndTimer);
      return stopOnce();
    },
  };
}
