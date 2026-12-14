import { execFileSync } from 'node:child_process';
import path from 'node:path';
// eslint-disable-next-line no-restricted-imports -- Windows child-process pipes must be isolated from Electron Main.
import { Worker } from 'node:worker_threads';

import { isWindowsProcessScanWorkerMessage } from './windowsProcessScanProtocol.js';

export const WINDOWS_PROCESS_SCAN_WORKER_TIMEOUT_MS = 12_000;

export interface WindowsProcessScanWorkerHandle {
  on(event: 'message', listener: (value: unknown) => void): this;
  once(event: 'error', listener: (error: Error) => void): this;
  once(event: 'exit', listener: (code: number) => void): this;
  postMessage(value: unknown): void;
  unref(): void;
  terminate(): Promise<number>;
}

export interface WindowsProcessScanWorkerOptions {
  createWorker?: () => WindowsProcessScanWorkerHandle;
  timeoutMs?: number;
  terminateProcessTree?: (pid: number) => void;
}

interface PendingWindowsProcessScanRequest {
  resolve: (stdout: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  childPid: number | null;
  childClosed: boolean;
}

interface PersistentWindowsProcessScanSlot {
  createWorker: () => WindowsProcessScanWorkerHandle;
  terminateProcessTree: (pid: number) => void;
  worker: WindowsProcessScanWorkerHandle;
  current: PendingWindowsProcessScanRequest | null;
  disposing: boolean;
  disposePromise: Promise<void> | null;
}

const activeWorkerSlots = new Set<PersistentWindowsProcessScanSlot>();
let cachedWorkerSlot: PersistentWindowsProcessScanSlot | null = null;
let activeScanChain: Promise<void> | null = null;

function createDefaultWindowsProcessScanWorker(): WindowsProcessScanWorkerHandle {
  return new Worker(path.join(__dirname, 'windowsProcessScanWorker.js'));
}

export function runWindowsProcessScanWorker(
  options: WindowsProcessScanWorkerOptions = {},
): Promise<string> {
  const createWorker = options.createWorker ?? createDefaultWindowsProcessScanWorker;
  const terminateProcessTree = options.terminateProcessTree ?? terminateWindowsProcessTree;
  const timeoutMs = options.timeoutMs ?? WINDOWS_PROCESS_SCAN_WORKER_TIMEOUT_MS;

  const start = (): Promise<string> => {
    const slot = acquireWorkerSlot(createWorker, terminateProcessTree);
    return executeScanOnSlot(slot, timeoutMs);
  };

  const current = activeScanChain ? activeScanChain.then(start) : start();
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  activeScanChain = tail;
  void tail.finally(() => {
    if (activeScanChain === tail) activeScanChain = null;
  });
  return current;
}

/**
 * 用同一个一次性 worker 跑另一段只读 PowerShell（本机常驻清单扫计划任务）。
 * 脚本由 main 侧常量提供，renderer 永远不参与；workerData 在 worker 启动前注入，
 * 不需要消息握手，现有进程扫描路径的行为与耗时不变。
 */
export async function runWindowsScriptWorker(
  script: string,
  options: { timeoutMs?: number } = {},
): Promise<string> {
  return runWindowsProcessScanWorker({
    createWorker: () =>
      new Worker(path.join(__dirname, 'windowsProcessScanWorker.js'), {
        workerData: { script },
      }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}

export function disposeWindowsProcessScanWorkers(): void {
  cachedWorkerSlot = null;
  for (const slot of [...activeWorkerSlots]) {
    void disposeWorkerSlot(slot);
  }
}

function acquireWorkerSlot(
  createWorker: () => WindowsProcessScanWorkerHandle,
  terminateProcessTree: (pid: number) => void,
): PersistentWindowsProcessScanSlot {
  if (
    cachedWorkerSlot &&
    !cachedWorkerSlot.disposing &&
    cachedWorkerSlot.createWorker === createWorker &&
    cachedWorkerSlot.terminateProcessTree === terminateProcessTree
  ) {
    return cachedWorkerSlot;
  }
  if (cachedWorkerSlot) {
    const stale = cachedWorkerSlot;
    cachedWorkerSlot = null;
    void disposeWorkerSlot(stale);
  }

  const worker = createWorker();
  const slot: PersistentWindowsProcessScanSlot = {
    createWorker,
    terminateProcessTree,
    worker,
    current: null,
    disposing: false,
    disposePromise: null,
  };
  worker.unref();
  attachSlotListeners(slot);
  activeWorkerSlots.add(slot);
  cachedWorkerSlot = slot;
  return slot;
}

function attachSlotListeners(slot: PersistentWindowsProcessScanSlot): void {
  const { worker } = slot;

  worker.on('message', (value) => {
    const request = slot.current;
    if (!isWindowsProcessScanWorkerMessage(value)) {
      if (request) {
        failActiveRequest(slot, request, new Error('invalid Windows process scan worker response'));
      } else {
        void disposeWorkerSlot(slot);
      }
      return;
    }

    if (value.type === 'started') {
      if (!request) {
        if (slot.disposing) terminatePowerShell(slot, value.pid);
        return;
      }
      if (request.childPid !== null && request.childPid !== value.pid) {
        terminatePowerShell(slot, value.pid);
        failActiveRequest(
          slot,
          request,
          new Error('Windows process scan worker reported multiple PIDs'),
        );
        return;
      }
      if (slot.disposing) {
        terminatePowerShell(slot, value.pid);
        return;
      }
      request.childPid = value.pid;
      return;
    }

    if (!request) return;
    request.childClosed = true;
    request.childPid = null;
    const { response } = value;
    if (response.ok) {
      slot.current = null;
      clearTimeout(request.timer);
      request.resolve(response.stdout);
      return;
    }
    const { error } = response;
    failActiveRequest(slot, request, workerError(error.message, error.code, error.syscall));
  });

  worker.once('error', (error) => {
    const request = slot.current;
    if (request) {
      failActiveRequest(slot, request, error);
      return;
    }
    void disposeWorkerSlot(slot);
  });

  worker.once('exit', (code) => {
    const request = slot.current;
    if (request) {
      failActiveRequest(
        slot,
        request,
        new Error(`Windows process scan worker exited before response (${code})`),
      );
      return;
    }
    void disposeWorkerSlot(slot);
  });
}

function executeScanOnSlot(
  slot: PersistentWindowsProcessScanSlot,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const request: PendingWindowsProcessScanRequest = {
      resolve,
      reject,
      timer: setTimeout(
        () =>
          failActiveRequest(
            slot,
            request,
            workerError('Windows process scan worker timed out', 'ETIMEDOUT'),
          ),
        timeoutMs,
      ),
      childPid: null,
      childClosed: false,
    };
    request.timer.unref?.();
    slot.current = request;

    try {
      slot.worker.postMessage({ type: 'scan' });
    } catch (error) {
      failActiveRequest(
        slot,
        request,
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  });
}

function failActiveRequest(
  slot: PersistentWindowsProcessScanSlot,
  request: PendingWindowsProcessScanRequest,
  error: Error,
): void {
  if (slot.current !== request) return;
  slot.current = null;
  clearTimeout(request.timer);
  void disposeWorkerSlot(slot, request).finally(() => {
    request.reject(error);
  });
}

function disposeWorkerSlot(
  slot: PersistentWindowsProcessScanSlot,
  request?: PendingWindowsProcessScanRequest | null,
): Promise<void> {
  const trackedRequest = request ?? slot.current;
  if (cachedWorkerSlot === slot) cachedWorkerSlot = null;
  if (slot.disposePromise) {
    terminateTrackedPowerShell(slot, trackedRequest);
    return slot.disposePromise;
  }

  slot.disposing = true;
  if (trackedRequest && !trackedRequest.childClosed) {
    try {
      slot.worker.postMessage({ type: 'cancel' });
    } catch {
    }
  }
  terminateTrackedPowerShell(slot, trackedRequest);

  const termination = slot.worker.terminate().catch(() => void 0);
  slot.disposePromise = termination.then(() => {
    terminateTrackedPowerShell(slot, trackedRequest);
    activeWorkerSlots.delete(slot);
  });
  return slot.disposePromise;
}

function terminateTrackedPowerShell(
  slot: PersistentWindowsProcessScanSlot,
  request: PendingWindowsProcessScanRequest | null,
): void {
  if (!request) return;
  const pid = request.childPid;
  request.childPid = null;
  if (pid === null) return;
  terminatePowerShell(slot, pid);
}

function terminatePowerShell(slot: PersistentWindowsProcessScanSlot, pid: number): void {
  try {
    slot.terminateProcessTree(pid);
  } catch {
  }
}

function terminateWindowsProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
        timeout: 2_000,
        windowsHide: true,
        stdio: 'ignore',
      });
      return;
    } catch {
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
  }
}

function workerError(message: string, code?: string, syscall?: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), {
    ...(code ? { code } : {}),
    ...(syscall ? { syscall } : {}),
  });
}
