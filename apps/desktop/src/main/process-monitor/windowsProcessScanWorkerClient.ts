import { execFile, execFileSync } from 'node:child_process';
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
  terminateProcessTree?: (pid: number) => void | Promise<void>;
  terminateProcessTreeSync?: (pid: number) => void;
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
  terminateProcessTree: (pid: number) => void | Promise<void>;
  terminateProcessTreeSync: (pid: number) => void;
  worker: WindowsProcessScanWorkerHandle;
  current: PendingWindowsProcessScanRequest | null;
  disposing: boolean;
  disposalKillSync: boolean;
  disposePromise: Promise<void> | null;
}

const activeWorkerSlots = new Set<PersistentWindowsProcessScanSlot>();
let cachedWorkerSlot: PersistentWindowsProcessScanSlot | null = null;
let activeScanChain: Promise<void> | null = null;
let scanGeneration = 0;

function createDefaultWindowsProcessScanWorker(): WindowsProcessScanWorkerHandle {
  return new Worker(path.join(__dirname, 'windowsProcessScanWorker.js'));
}

export function runWindowsProcessScanWorker(
  options: WindowsProcessScanWorkerOptions = {},
): Promise<string> {
  const createWorker = options.createWorker ?? createDefaultWindowsProcessScanWorker;
  const terminateProcessTree = options.terminateProcessTree ?? terminateWindowsProcessTree;
  const terminateProcessTreeSync = options.terminateProcessTreeSync
    ?? options.terminateProcessTree
    ?? terminateWindowsProcessTreeSync;
  const timeoutMs = options.timeoutMs ?? WINDOWS_PROCESS_SCAN_WORKER_TIMEOUT_MS;
  const generation = scanGeneration;

  const start = (): Promise<string> => {
    if (generation !== scanGeneration) {
      throw workerError('Windows process scan canceled on disposal', 'ECANCELED');
    }
    const slot = acquireWorkerSlot(createWorker, terminateProcessTree, terminateProcessTreeSync);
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

export function disposeWindowsProcessScanWorkers(): void {
  scanGeneration++;
  cachedWorkerSlot = null;
  for (const slot of [...activeWorkerSlots]) {
    void disposeWorkerSlot(slot, undefined, true);
  }
}

function acquireWorkerSlot(
  createWorker: () => WindowsProcessScanWorkerHandle,
  terminateProcessTree: (pid: number) => void | Promise<void>,
  terminateProcessTreeSync: (pid: number) => void,
): PersistentWindowsProcessScanSlot {
  if (
    cachedWorkerSlot &&
    !cachedWorkerSlot.disposing &&
    cachedWorkerSlot.createWorker === createWorker &&
    cachedWorkerSlot.terminateProcessTree === terminateProcessTree &&
    cachedWorkerSlot.terminateProcessTreeSync === terminateProcessTreeSync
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
    terminateProcessTreeSync,
    worker,
    current: null,
    disposing: false,
    disposalKillSync: false,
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
        if (slot.disposing) {
          if (slot.disposalKillSync) terminatePowerShellSync(slot, value.pid);
          else void terminatePowerShell(slot, value.pid);
        }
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
        if (slot.disposalKillSync) terminatePowerShellSync(slot, value.pid);
        else void terminatePowerShell(slot, value.pid);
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
  syncKill = false,
): Promise<void> {
  const trackedRequest = request ?? slot.current;
  if (cachedWorkerSlot === slot) cachedWorkerSlot = null;
  if (slot.disposePromise) {
    if (syncKill) {
      slot.disposalKillSync = true;
      terminateTrackedPowerShellSync(slot, trackedRequest);
    } else {
      void terminateTrackedPowerShell(slot, trackedRequest);
    }
    return slot.disposePromise;
  }

  slot.disposing = true;
  slot.disposalKillSync = syncKill;
  if (trackedRequest && !trackedRequest.childClosed) {
    try {
      slot.worker.postMessage({ type: 'cancel' });
    } catch {
    }
  }
  const processTermination = syncKill
    ? terminateTrackedPowerShellSync(slot, trackedRequest)
    : terminateTrackedPowerShell(slot, trackedRequest);

  const termination = slot.worker.terminate().catch(() => void 0);
  slot.disposePromise = Promise.all([termination, processTermination]).then(() => {
    terminateTrackedPowerShell(slot, trackedRequest);
    activeWorkerSlots.delete(slot);
  });
  return slot.disposePromise;
}

function terminateTrackedPowerShell(
  slot: PersistentWindowsProcessScanSlot,
  request: PendingWindowsProcessScanRequest | null,
): Promise<void> {
  if (!request) return Promise.resolve();
  const pid = request.childPid;
  request.childPid = null;
  if (pid === null) return Promise.resolve();
  return terminatePowerShell(slot, pid);
}

function terminateTrackedPowerShellSync(
  slot: PersistentWindowsProcessScanSlot,
  request: PendingWindowsProcessScanRequest | null,
): void {
  if (!request) return;
  const pid = request.childPid;
  request.childPid = null;
  if (pid === null) return;
  terminatePowerShellSync(slot, pid);
}

async function terminatePowerShell(slot: PersistentWindowsProcessScanSlot, pid: number): Promise<void> {
  try {
    await slot.terminateProcessTree(pid);
  } catch {
  }
}

function terminatePowerShellSync(slot: PersistentWindowsProcessScanSlot, pid: number): void {
  try {
    slot.terminateProcessTreeSync(pid);
  } catch {
  }
}

function terminateWindowsProcessTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const child = execFile(
        'taskkill',
        ['/T', '/F', '/PID', String(pid)],
        {
          timeout: 2_000,
          windowsHide: true,
        },
        (error) => {
          if (error) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
            }
          }
          resolve();
        },
      );
      child.unref?.();
    });
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
  }
  return Promise.resolve();
}

function terminateWindowsProcessTreeSync(pid: number): void {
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
