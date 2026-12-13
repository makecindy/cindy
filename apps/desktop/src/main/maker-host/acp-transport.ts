import { AcpLineDecoder, type AcpLineTransport, type AcpTransportClosed, type Logger } from '@cindy/maker-core';
import { GHOST_NODE_STDIO_B64_MAX_CHARS } from '../../shared/ghost.js';
import type { NodeWorkerProcess } from '../cindy-brain/nodeRuntimeBroker.js';

const STDERR_TAIL_CHARS = 4_096;
const CLOSE_STEP_MS = 3_000;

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

export function createAcpProcessTransport(proc: NodeWorkerProcess, logger: Logger, harnessKey?: string): AcpLineTransport {
  const lineListeners = new Set<(line: string) => void>();
  const closeListeners = new Set<(info: AcpTransportClosed) => void>();
  let closingByClient = false;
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

  proc.stdout.on('data', (chunk) => {
    try {
      decoder.push(typeof chunk === 'string' ? chunk : new Uint8Array(chunk));
    } catch (error) {
      logger.warn('acp endpoint wrote an oversized line; stopping it', { message: String(error) });
      try { proc.kill(); } catch { }
    }
  });
  proc.stderr.on('data', (chunk) => {
    if (proc.redactStderr) {
      stderrTail = '[REDACTED]';
      return;
    }
    stderrTail = (stderrTail + (typeof chunk === 'string' ? chunk : stderrDecoder.decode(chunk, { stream: true }))).slice(-STDERR_TAIL_CHARS);
  });
  proc.on('exit', (code, signal) => {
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

  return {
    write(line) {
      if (closedInfo || closingByClient || proc.stdin.destroyed) throw new Error('ACP endpoint is not running');
      const encoded = Buffer.from(`${line}\n`, 'utf8').toString('base64');
      if (encoded.length <= GHOST_NODE_STDIO_B64_MAX_CHARS) {
        proc.stdin.write(encoded);
        return;
      }
      for (let offset = 0; offset < encoded.length; offset += GHOST_NODE_STDIO_B64_MAX_CHARS) {
        proc.stdin.write(encoded.slice(offset, offset + GHOST_NODE_STDIO_B64_MAX_CHARS));
      }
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
    async close() {
      if (closedInfo) return;
      closingByClient = true;
      proc.sendControl?.({ type: 'stdin-end' });
      if (await waitForExit(exited, CLOSE_STEP_MS)) return;
      try { proc.kill(); } catch { }
      if (await waitForExit(exited, CLOSE_STEP_MS)) return;
      try { proc.kill('SIGKILL'); } catch { }
      if (await waitForExit(exited, CLOSE_STEP_MS)) return;
      throw new Error('ACP endpoint did not exit');
    },
  };
}
