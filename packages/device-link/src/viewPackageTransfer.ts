import { DeviceLinkError } from './protocol.js';

const BLOCK_INTERVAL_MS = 16;
const BLOCK_DEADLINE_MS = 2_000;
const TRANSFER_DEADLINE_MS = 15_000;
const ATTEMPT_TIMEOUT_MS = 2_600;
const MAX_WAITING_DEVICES = 16;
const MAX_TRANSFER_BLOCKS = 64;

export function viewPackageAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DeviceLinkError('NOT_CONNECTED', 'view package transfer cancelled');
}

export function assertViewPackageActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw viewPackageAbortReason(signal);
}

export function waitForViewPackageTransfer(delayMs: number, signal: AbortSignal): Promise<void> {
  assertViewPackageActive(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, delayMs);
    const abort = () => {
      clearTimeout(timer);
      reject(viewPackageAbortReason(signal));
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

function runUntilAborted<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  assertViewPackageActive(signal);
  return new Promise((resolve, reject) => {
    const aborted = () => reject(viewPackageAbortReason(signal));
    signal.addEventListener('abort', aborted, { once: true });
    void Promise.resolve().then(() => {
      assertViewPackageActive(signal);
      return run();
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

function backoffMs(attempt: number): number {
  return Math.min(128, 16 * 2 ** Math.min(attempt, 3)) + Math.floor(Math.random() * 16);
}

function busy(): DeviceLinkError {
  return new DeviceLinkError('BACKPRESSURE', 'view package block deferred');
}

export async function waitForViewPackagePressure(
  isPressured: () => boolean,
  remainingMs: () => number,
  signal: AbortSignal,
): Promise<void> {
  for (let attempt = 0; isPressured(); attempt++) {
    const remaining = remainingMs();
    if (remaining <= 0) throw busy();
    await waitForViewPackageTransfer(Math.min(remaining, backoffMs(attempt)), signal);
  }
  assertViewPackageActive(signal);
  if (remainingMs() <= 0) throw busy();
}

interface BlockJob {
  peer: string;
  requestId: string;
  expiresAt: number;
  nextCheckAt: number;
  pressureChecks: number;
  isCurrent(): boolean;
  isPressured(): boolean;
  run(signal: AbortSignal): Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

export class ViewPackageBlockQueue {
  private readonly waiting = new Map<string, BlockJob>();
  private active?: { job: BlockJob; signal: AbortSignal };
  private timer?: ReturnType<typeof setTimeout>;
  private nextBlockAt = 0;
  private lastPeer?: string;

  enqueue(job: Pick<BlockJob, 'peer' | 'requestId' | 'isCurrent' | 'isPressured' | 'run'>): Promise<void> {
    if (this.waiting.has(job.peer) || this.waiting.size >= MAX_WAITING_DEVICES) return Promise.reject(busy());
    return new Promise((resolve, reject) => {
      const now = performance.now();
      this.waiting.set(job.peer, { ...job, resolve, reject, expiresAt: now + BLOCK_DEADLINE_MS,
        nextCheckAt: now, pressureChecks: 0 });
      this.drain();
    });
  }

  signalFor(peer: string, requestId: string): AbortSignal | undefined {
    const active = this.active;
    return active?.job.peer === peer && active.job.requestId === requestId ? active.signal : undefined;
  }

  private drain(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.active || !this.waiting.size) return;
    const now = performance.now();
    let wakeAt = Infinity;
    const candidates = [...this.waiting.values()];
    const previous = this.lastPeer && this.waiting.get(this.lastPeer);
    if (previous) candidates.push(...candidates.splice(candidates.indexOf(previous), 1));
    for (const job of candidates) {
      const current = job.isCurrent();
      if (!current || job.expiresAt <= now) {
        this.waiting.delete(job.peer);
        job.reject(current ? busy() : new DeviceLinkError('LINK_NOT_OPEN', 'view package link changed'));
        continue;
      }
      const eligibleAt = Math.max(job.nextCheckAt, this.nextBlockAt);
      if (eligibleAt <= now && !job.isPressured()) {
        this.waiting.delete(job.peer);
        this.lastPeer = job.peer;
        this.nextBlockAt = now + BLOCK_INTERVAL_MS;
        const abort = new AbortController();
        const signal = abort.signal;
        const expires = setTimeout(() => abort.abort(busy()), Math.ceil(job.expiresAt - now));
        this.active = { job, signal };
        void runUntilAborted(signal, () => job.run(signal)).then(job.resolve, job.reject).finally(() => {
          clearTimeout(expires);
          this.active = undefined;
          this.drain();
        });
        return;
      }
      if (eligibleAt <= now) job.nextCheckAt = now + backoffMs(job.pressureChecks++);
      wakeAt = Math.min(wakeAt, Math.max(job.nextCheckAt, this.nextBlockAt), job.expiresAt);
    }
    if (Number.isFinite(wakeAt)) this.timer = setTimeout(() => this.drain(), Math.max(1, wakeAt - performance.now()));
  }
}

export async function readViewPackageBlocks<T>(options: {
  size: number;
  blockSize: number;
  signal?: AbortSignal;
  read(offset: number, timeoutMs: number, signal: AbortSignal): Promise<T>;
}): Promise<T[]> {
  if (!Number.isSafeInteger(options.size) || options.size <= 0 ||
      !Number.isSafeInteger(options.blockSize) || options.blockSize <= 0 ||
      options.size > MAX_TRANSFER_BLOCKS * options.blockSize)
    throw new DeviceLinkError('BAD_REQUEST', 'invalid view package size');
  assertViewPackageActive(options.signal);
  const timeout = new AbortController();
  const abort = () => timeout.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', abort, { once: true });
  const expired = new DeviceLinkError('INVOKE_TIMEOUT', 'view package transfer deadline expired');
  const timer = setTimeout(() => timeout.abort(expired), TRANSFER_DEADLINE_MS);
  const signal = timeout.signal;
  const deadline = performance.now() + TRANSFER_DEADLINE_MS;
  const read = (offset: number) => runUntilAborted(signal, () => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw expired;
    return options.read(offset, Math.min(ATTEMPT_TIMEOUT_MS, remaining), signal);
  });
  try {
    const blocks: T[] = [];
    for (let offset = 0; offset < options.size; offset += options.blockSize) {
      try {
        blocks.push(await read(offset));
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        assertViewPackageActive(signal);
        if (error === expired || (code !== 'BACKPRESSURE' && code !== 'INVOKE_TIMEOUT')) throw error;
        await waitForViewPackageTransfer(backoffMs(1), signal);
        blocks.push(await read(offset));
      }
    }
    assertViewPackageActive(signal);
    return blocks;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}
