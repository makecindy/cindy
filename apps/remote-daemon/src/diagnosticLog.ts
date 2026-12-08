import fs from 'node:fs';
import path from 'node:path';

import {
  classifyUnknownError,
  formatDiagnosticErrorLine,
  sanitizeDiagnosticError,
  type DiagnosticSeverity,
} from '@cindy/maker-shared/diagnostic-errors';

export const REMOTE_DAEMON_ERROR_LOG_FILENAME = 'remote-daemon-errors.log';
const MAX_ERROR_LOG_BYTES = 256 * 1024;
const KEEP_ERROR_LOG_BYTES = 128 * 1024;

function trimFileIfOversized(filePath: string): void {
  try {
    const size = fs.statSync(filePath).size;
    if (size <= MAX_ERROR_LOG_BYTES) return;
    const fd = fs.openSync(filePath, 'r');
    let tail: Buffer;
    try {
      tail = Buffer.alloc(KEEP_ERROR_LOG_BYTES);
      fs.readSync(fd, tail, 0, KEEP_ERROR_LOG_BYTES, size - KEEP_ERROR_LOG_BYTES);
    } finally {
      fs.closeSync(fd);
    }
    const nl = tail.indexOf(0x0a);
    fs.writeFileSync(filePath, nl >= 0 && nl < tail.length - 1 ? tail.subarray(nl + 1) : tail);
  } catch {
  }
}

export function recordRemoteDaemonError(
  logsDir: string,
  params: {
    code: string;
    severity?: DiagnosticSeverity;
    component?: string;
    error?: unknown;
    context?: Record<string, unknown>;
  },
): boolean {
  const classified =
    params.error !== undefined ? classifyUnknownError(params.error, params.code) : null;
  const sanitized = sanitizeDiagnosticError({
    domain: 'remote-daemon',
    code: classified && classified.code !== 'UNHANDLED_ERROR' ? classified.code : params.code,
    severity: params.severity ?? 'error',
    component: params.component ?? 'daemon',
    status: classified?.status,
    errorName: classified?.errorName,
    stackFrames: classified?.stackFrames,
    context: params.context,
  });
  if (!sanitized) return false;
  try {
    fs.mkdirSync(logsDir, { recursive: true });
    const filePath = path.join(logsDir, REMOTE_DAEMON_ERROR_LOG_FILENAME);
    trimFileIfOversized(filePath);
    fs.appendFileSync(filePath, `${new Date().toISOString()} ${formatDiagnosticErrorLine(sanitized)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function installRemoteDaemonErrorHandlers(logsDir: string): () => void {
  const onUncaughtMonitor = (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => {
    const isRejection = origin === 'unhandledRejection';
    recordRemoteDaemonError(logsDir, {
      code: isRejection ? 'DAEMON_UNHANDLED_REJECTION' : 'DAEMON_UNCAUGHT_EXCEPTION',
      severity: isRejection ? 'error' : 'fatal',
      component: 'process',
      error,
    });
  };
  process.on('uncaughtExceptionMonitor', onUncaughtMonitor);
  return () => {
    process.off('uncaughtExceptionMonitor', onUncaughtMonitor);
  };
}
