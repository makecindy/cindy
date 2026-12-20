import { spawn, type ChildProcess } from 'node:child_process';
// eslint-disable-next-line no-restricted-imports -- child-process pipe failures are isolated from Electron Main.
import { parentPort, workerData } from 'node:worker_threads';

import {
  formatWin32ProcessTableForAgentScan,
  listWin32ProcessesNative,
} from '../utils/win32NativeProbe.js';
import {
  WINDOWS_PROCESS_SCAN_SCRIPT,
  type WindowsProcessScanWorkerMessage,
  type WindowsProcessScanWorkerResponse,
} from './windowsProcessScanProtocol.js';

const CHILD_TIMEOUT_MS = 10_000;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

if (!parentPort) throw new Error('Windows process scan must run in a worker thread');
const workerPort = parentPort;

let activeCancel: (() => void) | null = null;

/**
 * 调用方可用 `workerData.script` 注入别的只读 PowerShell（本机常驻清单用它扫
 * 计划任务）。复用同一个 worker 文件是为了守住「PowerShell 管道不与 Electron
 * main 同线程」这条既有边界，同时不必为每个扫描再登记一个构建入口；注入后
 * scan 请求跳过进程表的原生探测，直接执行注入脚本。
 */
const injectedScript = (workerData as { script?: unknown } | null)?.script;
const scanScript = typeof injectedScript === 'string' ? injectedScript : null;

workerPort.on('message', (value: unknown) => {
  const messageType = (value as { type?: unknown } | null)?.type;
  if (messageType === 'cancel') {
    activeCancel?.();
    return;
  }
  if (messageType === 'shutdown') {
    activeCancel?.();
    workerPort.close();
    return;
  }
  if (messageType === 'scan') {
    handleScanRequest();
  }
});

function handleScanRequest(): void {
  activeCancel?.();
  if (scanScript !== null) {
    runPowerShellProcessTable();
    return;
  }
  const nativeRows = listWin32ProcessesNative({
    includeMemory: true,
    includeCommandLine: true,
    includeExecutablePath: false,
  });
  if (nativeRows !== null) {
    workerPort.postMessage({
      type: 'result',
      response: { ok: true, stdout: formatWin32ProcessTableForAgentScan(nativeRows) },
    } satisfies WindowsProcessScanWorkerMessage);
    return;
  }
  runPowerShellProcessTable();
}

function runPowerShellProcessTable(): void {
  let child: ChildProcess;
  try {
    child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', scanScript ?? WINDOWS_PROCESS_SCAN_SCRIPT],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (error) {
    workerPort.postMessage({
      type: 'result',
      response: workerFailure(error),
    } satisfies WindowsProcessScanWorkerMessage);
    return;
  }

  let stdout = '';
  let stdoutBytes = 0;
  let stderr = '';
  let stderrBytes = 0;
  let pendingFailure: NodeJS.ErrnoException | null = null;
  let finished = false;
  const timeout = setTimeout(() => {
    failChild(workerError('Windows process scan PowerShell timed out', 'ETIMEDOUT'));
  }, CHILD_TIMEOUT_MS);
  timeout.unref?.();

  child.unref();
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');

  const cancel = (): void => {
    failChild(workerError('Windows process scan cancelled', 'ECANCELED'));
  };
  activeCancel = cancel;

  const pid = child.pid;
  if (typeof pid === 'number' && pid > 0) {
    workerPort.postMessage({ type: 'started', pid } satisfies WindowsProcessScanWorkerMessage);
  }

  child.once('error', failChild);
  child.stdout?.on('error', failChild);
  child.stderr?.on('error', failChild);
  child.stdout?.on('data', (chunk: string) => {
    if (pendingFailure) return;
    stdoutBytes += Buffer.byteLength(chunk);
    if (stdoutBytes > MAX_STDOUT_BYTES) {
      failChild(workerError('Windows process scan stdout exceeded maxBuffer', 'ENOBUFS'));
      return;
    }
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    if (stderrBytes >= MAX_STDERR_BYTES) return;
    const remaining = MAX_STDERR_BYTES - stderrBytes;
    const slice = Buffer.from(chunk).subarray(0, remaining).toString('utf8');
    stderr += slice;
    stderrBytes += Buffer.byteLength(slice);
  });
  child.once('close', (code, signal) => {
    if (finished) return;
    clearTimeout(timeout);
    if (pendingFailure) {
      postResult(workerFailure(pendingFailure));
      return;
    }
    if (code === 0) {
      postResult({ ok: true, stdout });
      return;
    }
    postResult(
      workerFailure(
        workerError(
          stderr.trim() ||
            `Windows process scan PowerShell exited (${code ?? signal ?? 'unknown'})`,
          'ECHILD',
        ),
      ),
    );
  });

  function failChild(error: unknown): void {
    if (finished || pendingFailure) return;
    pendingFailure = normalizeError(error);
    try {
      child.kill('SIGKILL');
    } catch {
    }
  }

  function postResult(response: WindowsProcessScanWorkerResponse): void {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    if (activeCancel === cancel) activeCancel = null;
    workerPort.postMessage({ type: 'result', response } satisfies WindowsProcessScanWorkerMessage);
  }
}

function workerFailure(error: unknown): WindowsProcessScanWorkerResponse {
  const errno = normalizeError(error);
  return {
    ok: false,
    error: {
      message: errno.message,
      ...(typeof errno.code === 'string' ? { code: errno.code } : {}),
      ...(typeof errno.syscall === 'string' ? { syscall: errno.syscall } : {}),
    },
  };
}

function normalizeError(error: unknown): NodeJS.ErrnoException {
  return error instanceof Error ? error : new Error(String(error));
}

function workerError(message: string, code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}
