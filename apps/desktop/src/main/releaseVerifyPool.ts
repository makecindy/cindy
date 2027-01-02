import os from 'node:os';
// eslint-disable-next-line no-restricted-imports -- Hashing tens of thousands of release files must not run on the Electron main thread.
import { Worker } from 'node:worker_threads';

export type VerifyFsKind = 'fs' | 'original-fs';
export type VerifyJob = { index: number; file: string; name: string; expected: string; isObserver: boolean };
export type VerifyResult = { index: number; id: string; header: Uint8Array | null; size: bigint };
export type VerifyWorkerInit = { fsKind: VerifyFsKind; platform: string; nodeName: string; rootDev: bigint };
export type VerifyWorkerRequest = { type: 'batch'; batch: number; jobs: VerifyJob[] };
export type VerifyWorkerReply =
  | { type: 'ready'; fsKind: VerifyFsKind }
  | { type: 'done'; batch: number; results: VerifyResult[] }
  | { type: 'rejected'; batch: number };
export type VerifyWorkerLauncher = { file: string; execArgv?: string[] };

export class VerifyThreadFailure extends Error {
  constructor(reason: string) {
    super(`Release verification thread failure: ${reason}`);
  }
}

const THREAD_CAP: Record<string, number> = { darwin: 6, win32: 8 };
const BATCH_JOBS = 48;
const BATCHES_IN_FLIGHT = 2;
const DEFAULT_STALL_MS = 30_000;
const DEFAULT_MIN_ENTRIES = 2000;

export function verifyThreadCount(platform: string, availableCores: number): number {
  const cap = THREAD_CAP[platform] ?? 0;
  const workers = Math.min(cap, Math.floor(availableCores) - 1);
  return workers >= 2 ? workers : 0;
}

export function availableCores(): number {
  return typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
}

export type VerifyThreadsOption = {
  workers: number;
  launcher: VerifyWorkerLauncher;
  minEntries?: number;
  stallMs?: number;
  onMode?: (mode: 'threaded' | 'single' | 'fallback') => void;
};

export function defaultVerifyThreads(platform: string, worker: string | undefined): VerifyThreadsOption | undefined {
  if (!worker) return undefined;
  const workers = verifyThreadCount(platform, availableCores());
  return workers >= 2 ? { workers, launcher: { file: worker } } : undefined;
}

export function minThreadedEntries(option: VerifyThreadsOption): number {
  return option.minEntries ?? DEFAULT_MIN_ENTRIES;
}

export type VerifyPoolOptions = {
  workers: number;
  launcher: VerifyWorkerLauncher;
  init: VerifyWorkerInit;
  stallMs?: number;
};

export type VerifyPool = {
  add(job: VerifyJob): Promise<void> | void;
  finish(): Promise<VerifyResult[]>;
  abort(): Promise<void>;
};

type Slot = { worker: Worker; ready: boolean; inflight: Map<number, VerifyJob[]> };

function validResult(value: unknown, job: VerifyJob): value is VerifyResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  return result.index === job.index && typeof result.id === 'string' && result.id.length > 0 &&
    typeof result.size === 'bigint' && (result.header === null || result.header instanceof Uint8Array);
}

export function createVerifyPool(options: VerifyPoolOptions): VerifyPool {
  const slots: Slot[] = [];
  const queue: VerifyJob[][] = [];
  const results = new Map<number, VerifyResult>();
  const spaceWaiters: Array<{ resolve(): void; reject(error: Error): void }> = [];
  const stallMs = options.stallMs ?? DEFAULT_STALL_MS;
  let current: VerifyJob[] = [];
  let submitted = 0;
  let batchSeq = 0;
  let failure: Error | null = null;
  let closing = false;
  let finishing = false;
  let lastProgress = performance.now();
  let completion: { resolve(): void; reject(error: Error): void } | null = null;
  let watchdog: ReturnType<typeof setInterval> | undefined;

  const outstanding = () => queue.length > 0 || current.length > 0 || slots.some(slot => slot.inflight.size > 0);

  function terminateAll() {
    closing = true;
    if (watchdog) clearInterval(watchdog);
    watchdog = undefined;
    return Promise.allSettled(slots.map(slot => slot.worker.terminate()));
  }

  function fail(error: Error) {
    if (failure) return;
    failure = error;
    for (const waiter of spaceWaiters.splice(0)) waiter.reject(error);
    completion?.reject(error);
    completion = null;
    void terminateAll();
  }

  function settleIfDone() {
    if (failure || !finishing || !completion || outstanding()) return;
    const done = completion;
    completion = null;
    done.resolve();
  }

  function pump() {
    if (failure) return;
    for (const slot of slots) {
      while (slot.ready && slot.inflight.size < BATCHES_IN_FLIGHT && queue.length > 0) {
        const jobs = queue.shift()!;
        const batch = ++batchSeq;
        slot.inflight.set(batch, jobs);
        const request: VerifyWorkerRequest = { type: 'batch', batch, jobs };
        slot.worker.postMessage(request);
      }
    }
    if (queue.length < options.workers * BATCHES_IN_FLIGHT) for (const waiter of spaceWaiters.splice(0)) waiter.resolve();
    settleIfDone();
  }

  function onMessage(slot: Slot, reply: VerifyWorkerReply) {
    lastProgress = performance.now();
    try {
      if (!reply || typeof reply !== 'object') throw new VerifyThreadFailure('malformed reply');
      if (reply.type === 'ready') {
        if (slot.ready || reply.fsKind !== options.init.fsKind) throw new VerifyThreadFailure('worker fs mismatch');
        slot.ready = true;
        pump();
        return;
      }
      const jobs = slot.inflight.get(reply.batch);
      if (!jobs) throw new VerifyThreadFailure('unknown batch');
      if (reply.type === 'rejected') throw new VerifyThreadFailure('worker rejected a file');
      if (reply.type !== 'done' || !Array.isArray(reply.results) || reply.results.length !== jobs.length) {
        throw new VerifyThreadFailure('missing results');
      }
      for (const [position, job] of jobs.entries()) {
        const result = reply.results[position];
        if (!validResult(result, job) || results.has(job.index)) throw new VerifyThreadFailure('invalid result');
        results.set(job.index, result);
      }
      slot.inflight.delete(reply.batch);
      pump();
    } catch (error) {
      fail(error instanceof Error ? error : new VerifyThreadFailure('invalid reply'));
    }
  }

  try {
    for (let i = 0; i < options.workers; i += 1) {
      const worker = new Worker(options.launcher.file, {
        workerData: options.init,
        ...(options.launcher.execArgv ? { execArgv: options.launcher.execArgv } : {}),
      });
      const slot: Slot = { worker, ready: false, inflight: new Map() };
      slots.push(slot);
      worker.on('message', (reply: VerifyWorkerReply) => onMessage(slot, reply));
      worker.on('error', () => fail(new VerifyThreadFailure('worker error')));
      worker.on('messageerror', () => fail(new VerifyThreadFailure('worker message error')));
      worker.on('exit', () => { if (!closing) fail(new VerifyThreadFailure('worker exited')); });
    }
  } catch {
    void terminateAll();
    throw new VerifyThreadFailure('worker start failed');
  }

  watchdog = setInterval(() => {
    if (!failure && outstanding() && performance.now() - lastProgress > stallMs) fail(new VerifyThreadFailure('stalled'));
  }, Math.max(10, Math.min(1000, Math.floor(stallMs / 4))));
  watchdog.unref();

  return {
    add(job) {
      if (failure) throw failure;
      if (finishing) throw new VerifyThreadFailure('pool already finishing');
      current.push(job);
      submitted += 1;
      lastProgress = performance.now();
      if (current.length < BATCH_JOBS) return;
      queue.push(current);
      current = [];
      pump();
      if (failure) throw failure;
      if (queue.length < options.workers * BATCHES_IN_FLIGHT) return;
      return new Promise<void>((resolve, reject) => { spaceWaiters.push({ resolve, reject }); });
    },
    async finish() {
      if (failure) throw failure;
      finishing = true;
      if (current.length > 0) {
        queue.push(current);
        current = [];
      }
      await new Promise<void>((resolve, reject) => {
        completion = { resolve, reject };
        pump();
      });
      if (failure) throw failure;
      if (results.size !== submitted) throw new VerifyThreadFailure('result count mismatch');
      const ordered: VerifyResult[] = [];
      for (let index = 0; index < submitted; index += 1) {
        const result = results.get(index);
        if (!result) throw new VerifyThreadFailure('result missing');
        ordered.push(result);
      }
      return ordered;
    },
    async abort() {
      await terminateAll();
    },
  };
}
