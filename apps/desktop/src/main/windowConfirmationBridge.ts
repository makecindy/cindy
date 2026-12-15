import { randomUUID } from 'node:crypto';
import { HOST_CONFIRM_TIMEOUT_MS } from './maker-ipc/hostConfirmTiming.js';

export interface WindowConfirmationTarget<T> {
  id: number;
  send(request: T & { requestId: string }): boolean;
  dismiss(requestId: string): void;
}

interface PendingDecision<T, TResult> {
  target: WindowConfirmationTarget<T>;
  key?: string;
  resolve(result: TResult): void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onDecision?(result: TResult): void;
  abort(): void;
}

export class WindowDecisionBridge<T, TResult> {
  private readonly pending = new Map<string, PendingDecision<T, TResult>>();

  constructor(
    private readonly cancelResult: TResult,
    private readonly deps: { timeoutMs?: number; unavailableMessage?: string } = {},
  ) {}

  request(
    target: WindowConfirmationTarget<T>,
    request: T,
    options: {
      signal?: AbortSignal;
      key?: string;
      timeoutMs?: number;
      onDecision?(result: TResult): void;
    } = {},
  ): Promise<TResult> {
    if (options.signal?.aborted) return Promise.resolve(this.cancelResult);
    if (options.key && [...this.pending.values()].some(entry => entry.key === options.key))
      return Promise.resolve(this.cancelResult);
    const requestId = randomUUID();
    return new Promise<TResult>((resolve, reject) => {
      const abort = () => this.settle(requestId, this.cancelResult);
      const timer = setTimeout(abort, options.timeoutMs ?? this.deps.timeoutMs ?? HOST_CONFIRM_TIMEOUT_MS);
      this.pending.set(requestId, {
        target,
        key: options.key,
        resolve,
        timer,
        signal: options.signal,
        abort,
        onDecision: options.onDecision,
      });
      options.signal?.addEventListener('abort', abort, { once: true });
      let delivered = false;
      try {
        delivered = target.send({ ...request, requestId });
      } catch {
        delivered = false;
      }
      if (!delivered && this.pending.has(requestId)) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        reject(new Error(this.deps.unavailableMessage ?? 'Confirmation window unavailable'));
      } else if (options.signal?.aborted) abort();
    });
  }

  resolveDecision(requesterId: number, requestId: string, result: TResult, notifyDecision = true): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.target.id !== requesterId) return false;
    if (notifyDecision) entry.onDecision?.(result);
    this.settle(requestId, result);
    return true;
  }

  cancelRequest(requesterId: number, requestId: string): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.target.id !== requesterId) return false;
    this.settle(requestId, this.cancelResult);
    return true;
  }

  cancelRequester(requesterId: number): void {
    for (const [id, entry] of [...this.pending])
      if (entry.target.id === requesterId) this.settle(id, this.cancelResult);
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, this.cancelResult);
  }

  get pendingCount(): number { return this.pending.size; }

  private settle(id: string, result: TResult): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.abort);
    try {
      entry.target.dismiss(id);
    } catch {
      void 0;
    }
    entry.resolve(result);
  }
}

export class WindowConfirmationBridge<T> extends WindowDecisionBridge<T, boolean> {
  constructor(deps: { timeoutMs?: number; unavailableMessage?: string } = {}) {
    super(false, deps);
  }

  resolve(requesterId: number, requestId: string, confirmed: unknown): boolean {
    return this.resolveDecision(requesterId, requestId, confirmed === true, typeof confirmed === 'boolean');
  }
}
