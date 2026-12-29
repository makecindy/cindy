import { AsyncLocalStorage } from 'node:async_hooks';

const scopeKey = Symbol.for('@cindy/im/connection-retry/guard');
const scopes = globalThis as typeof globalThis & { [scopeKey]?: AsyncLocalStorage<() => void> };
const retryScope = scopes[scopeKey] ??= new AsyncLocalStorage<() => void>();

export function withConnectionRetryGuard<T>(check: () => void, create: () => T): T {
  return retryScope.run(check, create);
}

function allowed(check?: () => void) {
  try { check?.(); return true; } catch { return false; }
}

export interface ConnectionBackoffOptions {
  baseMs?: number;
  maxMs?: number;
  jitterMinRatio?: number;
  random?: () => number;
}

export function connectionBackoffDelayMs(
  attempt: number,
  {
    baseMs = 1_000,
    maxMs = 30_000,
    jitterMinRatio = 0.8,
    random = Math.random,
  }: ConnectionBackoffOptions = {},
): number {
  const capped = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.round(capped * (jitterMinRatio + random() * (1 - jitterMinRatio)));
}

export class ConnectionBackoff {
  private attempt = 0;

  constructor(private readonly options: ConnectionBackoffOptions = {}) {}

  nextDelay(minimumDelayMs = 0): number {
    return Math.max(minimumDelayMs, connectionBackoffDelayMs(this.attempt++, this.options));
  }

  reset(): void {
    this.attempt = 0;
  }
}

export class ConnectionRetry {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly backoff: ConnectionBackoff;
  private readonly check = retryScope.getStore();

  constructor(options: ConnectionBackoffOptions = {}) {
    this.backoff = new ConnectionBackoff(options);
  }

  schedule(
    retry: () => void,
    options: { minimumDelayMs?: number; fixedDelayMs?: number } = {},
  ): void {
    const check = this.check ?? retryScope.getStore();
    if (this.timer || !allowed(check)) return;
    const backoffDelay = this.backoff.nextDelay(options.minimumDelayMs);
    const delay = options.fixedDelayMs ?? backoffDelay;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (allowed(check)) retry();
    }, delay);
    this.timer.unref?.();
  }

  reset(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.backoff.reset();
  }
}
