/** Request scheduling only. No cached result can authorize execution. */
export interface DelegationCheckInput {
  shareId: string; memberId: string; guestDeviceId: string; executorDeviceId: string;
}
export interface DelegationCheckResult {
  active: boolean; ownerDeviceId?: string; expiresAt?: number; generation?: string; proofId?: string;
}
interface Scope { key: string; isCurrent(): boolean }

/** A late directory entry or a different executor cannot undo an authority's
 * refusal. Share the bounded classification at local recovery and wire exit. */
export function providerShareDelegationErrorKind(error: unknown): 'denied' | 'invalid' | 'rate' | 'transient' | 'unknown' {
  const row = error && typeof error === 'object'
    ? error as { code?: unknown; statusCode?: unknown; status?: unknown; message?: unknown } : {};
  const message = typeof error === 'string' ? error : row.message;
  const code = typeof row.code === 'string' && row.code !== 'IPC_ERROR' ? row.code
    : typeof message === 'string' ? /^\[([A-Z][A-Z_]+)\]/.exec(message)?.[1] : undefined;
  const status = typeof row.statusCode === 'number' ? row.statusCode : row.status;
  if (['PERMISSION_DENIED', 'ACCESS_REVOKED', 'UNAUTHORIZED', 'UNAUTHENTICATED', 'FORBIDDEN',
    'NOT_FOUND', 'REMOTE_DISABLED', 'REMOTE_AGENT_ACCOUNT_CHANGED', 'REMOTE_AGENT_ACCESS_DENIED'].includes(code ?? '')
    || status === 401 || status === 403 || status === 404) return 'denied';
  if (['INVALID_PARAMS', 'BAD_REQUEST', 'REMOTE_AGENT_INVALID'].includes(code ?? '')
    || status === 400 || status === 422) return 'invalid';
  if (status === 429 || ['RATE_LIMITED', 'BACKPRESSURE', 'REMOTE_AGENT_RATE_LIMITED'].includes(code ?? '')) return 'rate';
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408) return 'denied';
  if (status === 0 || status === 408 || typeof status === 'number' && status >= 500 && status < 600
    || ['NETWORK_ERROR', 'TIMEOUT', 'INVOKE_TIMEOUT', 'DEVICE_OFFLINE', 'DEVICE_UNRESPONSIVE',
      'NOT_CONNECTED', 'LINK_NOT_OPEN', 'LINK_CLOSED', 'PEER_RESET'].includes(code ?? '')) return 'transient';
  return 'unknown';
}

export class DelegationCheckDeferredError extends Error {
  readonly code = 'RATE_LIMITED';
  readonly statusCode = 429;
  constructor(readonly retryAt: number) {
    super('Provider share verification is temporarily deferred');
  }
}

const QUEUE_DEADLINE_MS = 15_000;
const MAX_PENDING = 128;
interface Job {
  key: string; scope: Scope; deadline: number; background: boolean;
  request(timeoutMs: number, signal: AbortSignal): Promise<unknown>;
  promise: Promise<unknown>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  started: boolean; waiters: number;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
}
interface Queue {
  key: string; pending: Map<string, Job>; waiting: Job[]; running: boolean;
  nextAt: number; retryAt: number; failures: number; gatewayFailures: number;
  lastBackground: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

function isTransientGatewayStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

function gatewaySpacingMs(failures: number, random: () => number): number {
  const base = Math.min(10_000, 1_500 * 2 ** (failures - 1));
  const jitter = Math.min(2_000, Math.floor(base / 3));
  return base + Math.floor(random() * jitter);
}

/** One account/endpoint gate shared by grants, generation-specific revokes and checks.
 * Only identical in-flight operations join; each caller still checks its own task/generation.
 */
export function createProviderShareDelegationChecks(deps: {
  captureScope(): Scope;
  scopeChanged(): Error;
  request(input: DelegationCheckInput, scope: Scope, timeoutMs: number, signal: AbortSignal,
    generation?: string, background?: boolean): Promise<DelegationCheckResult>;
  random?: () => number;
}) {
  const random = deps.random ?? Math.random;
  let current: Queue | undefined;
  // Retain only live budgets, including when an account is switched away and back.
  // A host rebuild cancels work, never resets the server's cooldown.
  const scopes = new Map<string, Queue>();

  function clear(): void {
    const old = current;
    if (!old) return;
    // Disposing a host cancels its callers, not this account's server budget.
    // Keep a running physical tail serialized and retain Retry-After/spacing
    // when the next host captures the same account/endpoint scope.
    clearTimeout(old.timer);
    for (const job of old.pending.values()) {
      clearTimeout(job.timer);
      const error = deps.scopeChanged();
      job.controller.abort(error);
      job.reject(error);
    }
    old.pending.clear();
    old.waiting.length = 0;
  }
  function schedule(state: Queue): void {
    if (current !== state || state.running || !state.waiting.length) return;
    clearTimeout(state.timer);
    const deadline = Math.min(...state.waiting.map(job => job.deadline));
    state.timer = setTimeout(() => pump(state), Math.max(0, Math.min(state.nextAt, deadline) - Date.now()));
    state.timer.unref?.();
  }
  function pump(state: Queue): void {
    if (current !== state || state.running) return;
    const now = Date.now();
    state.waiting = state.waiting.filter(job => {
      const valid = job.scope.isCurrent();
      if (valid && job.deadline > now) return true;
      state.pending.delete(job.key);
      clearTimeout(job.timer);
      job.reject(valid ? new DelegationCheckDeferredError(now + 5_000) : deps.scopeChanged());
      return false;
    });
    if (!state.waiting.length) return;
    if (state.nextAt > now) { schedule(state); return; }
    // Foreground gets the first turn; alternate when both classes have work so
    // repairs cannot starve normal authorization (or vice versa).
    let index = state.waiting.findIndex(job => job.background !== state.lastBackground);
    if (index < 0) index = 0;
    const [job] = state.waiting.splice(index, 1);
    state.lastBackground = job.background;
    job.started = true;
    state.running = true;
    void (async () => {
      let gatewayFailure = false;
      try {
        const result = await job.request(job.deadline - now, job.controller.signal);
        job.controller.signal.throwIfAborted();
        if (current !== state || !job.scope.isCurrent()) throw deps.scopeChanged();
        state.failures = 0;
        state.gatewayFailures = 0;
        job.resolve(result);
      } catch (error) {
        // A late 429 is still evidence about the old account's budget, even
        // though its result cannot be delivered after cancellation/switching.
        // ServerApiError uses `statusCode` while AgentNetSharingError uses `status`.
        if (!(error instanceof DelegationCheckDeferredError) && error && typeof error === 'object') {
          const status = 'statusCode' in error && typeof error.statusCode === 'number'
            ? error.statusCode
            : 'status' in error && typeof error.status === 'number'
              ? error.status
              : undefined;
          if (status === 429) {
            state.gatewayFailures = 0;
            state.failures = Math.min(state.failures + 1, 4);
            const supplied = 'retryAt' in error ? error.retryAt : undefined;
            const fallback = Math.min(300_000, 60_000 * 2 ** (state.failures - 1));
            state.retryAt = Math.max(state.retryAt,
              typeof supplied === 'number' && Number.isSafeInteger(supplied) && supplied > Date.now()
                ? supplied : Date.now() + fallback + Math.floor(random() * fallback * 0.2));
            // The exact server bucket is not known here. Conservatively cool all
            // delegation operations for this account/endpoint, not other services.
            for (const queued of state.waiting) {
              state.pending.delete(queued.key);
              clearTimeout(queued.timer);
              queued.reject(new DelegationCheckDeferredError(state.retryAt));
            }
            state.waiting.length = 0;
          } else if (status !== undefined && isTransientGatewayStatus(status)) {
            state.gatewayFailures = Math.min(state.gatewayFailures + 1, 4);
            gatewayFailure = true;
          } else if (status !== undefined) {
            state.gatewayFailures = 0;
          }
        }
        if (job.controller.signal.aborted) {
          job.reject(job.controller.signal.reason);
        } else if (current !== state || !job.scope.isCurrent()) {
          job.reject(deps.scopeChanged());
        } else {
          job.reject(error);
        }
      } finally {
        clearTimeout(job.timer);
        if (state.pending.get(job.key) === job) state.pending.delete(job.key);
        state.running = false;
        const spacingMs = gatewayFailure
          ? gatewaySpacingMs(state.gatewayFailures, random)
          : 750 + Math.floor(random() * 500);
        state.nextAt = Math.max(state.retryAt, Date.now() + spacingMs);
        schedule(state);
      }
    })();
  }
  function run<T>(key: string,
    request: (scope: Scope, timeoutMs: number, signal: AbortSignal) => Promise<T>,
    options: { background?: boolean; signal?: AbortSignal } = {}): Promise<T> {
    const scope = deps.captureScope();
    if (options.signal?.aborted) return Promise.reject(options.signal.reason);
    if (!scope.isCurrent()) return Promise.reject(deps.scopeChanged());
    if (current?.key !== scope.key) {
      clear();
      for (const [key, state] of scopes) if (!state.running && !state.pending.size
        && state.nextAt <= Date.now()) scopes.delete(key);
      if (!scopes.has(scope.key)) {
        if (scopes.size >= MAX_PENDING) return Promise.reject(new DelegationCheckDeferredError(Date.now() + 5_000));
        scopes.set(scope.key, { key: scope.key, pending: new Map(), waiting: [], running: false,
          nextAt: 0, retryAt: 0, failures: 0, gatewayFailures: 0, lastBackground: true });
      }
      current = scopes.get(scope.key)!;
    }
    const state = current!;
    if ([...state.pending.values()].some(job => !job.scope.isCurrent())) clear();
    const joined = state.pending.get(key);
    // Individual cancellation must not cancel another caller's shared write.
    if (joined) {
      if (!options.background) joined.background = false;
      return wait(joined, options.signal) as Promise<T>;
    }
    if (state.retryAt > Date.now()) return Promise.reject(new DelegationCheckDeferredError(state.retryAt));
    if (state.pending.size >= MAX_PENDING && !options.background) {
      const displaced = state.waiting.findLast(job => job.background);
      if (displaced) {
        state.pending.delete(displaced.key);
        state.waiting = state.waiting.filter(job => job !== displaced);
        clearTimeout(displaced.timer);
        displaced.reject(new DelegationCheckDeferredError(Date.now() + 5_000));
      }
    }
    if (state.pending.size >= MAX_PENDING) return Promise.reject(new DelegationCheckDeferredError(Date.now() + 5_000));
    let resolve!: Job['resolve'], reject!: Job['reject'];
    const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
    const job: Job = { key, scope, background: options.background === true,
      request: (timeoutMs, signal) => request(scope, timeoutMs, signal), deadline: Date.now() + QUEUE_DEADLINE_MS,
      promise, resolve, reject, started: false, waiters: 0, controller: new AbortController() };
    job.timer = setTimeout(() => {
      if (!job.started) {
        state.pending.delete(key);
        state.waiting = state.waiting.filter(queued => queued !== job);
      }
      const error = new DelegationCheckDeferredError(Date.now() + 5_000);
      job.controller.abort(error);
      job.reject(error);
    }, QUEUE_DEADLINE_MS);
    job.timer.unref?.();
    state.pending.set(key, job);
    state.waiting.push(job);
    schedule(state);
    return wait(job, options.signal) as Promise<T>;
  }
  function wait(job: Job, signal?: AbortSignal): Promise<unknown> {
    job.waiters++;
    if (!signal) return job.promise;
    return new Promise((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        if (--job.waiters === 0) {
          job.controller.abort(signal.reason);
          const state = scopes.get(job.scope.key);
          if (state?.pending.get(job.key) === job) state.pending.delete(job.key);
          if (!job.started) {
            if (state) {
              state.waiting = state.waiting.filter(queued => queued !== job);
              schedule(state);
            }
            clearTimeout(job.timer);
            job.reject(signal.reason);
          }
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      job.promise.then(value => { signal.removeEventListener('abort', abort);
        if (signal.aborted) reject(signal.reason); else resolve(value);
      }, error => { signal.removeEventListener('abort', abort); reject(error); });
      if (signal.aborted) abort();
    });
  }
  return {
    run,
    retryAt: () => scopes.get(deps.captureScope().key)?.retryAt ?? 0,
    check(input: DelegationCheckInput, generation?: string,
      options: { background?: boolean; signal?: AbortSignal } = {}): Promise<DelegationCheckResult> {
      const captured = { ...input };
      return run(JSON.stringify(['check', input.shareId, input.memberId, input.guestDeviceId, input.executorDeviceId, generation]),
        (scope, timeoutMs, signal) => deps.request(captured, scope, timeoutMs, signal,
          generation, options.background === true), options);
    },
    clear,
  };
}

interface LeaseEntry {
  peer: string; sessionId: string;
  lease: { ownerDeviceId: string; nonce: string; generation: string; availability?: boolean; linkedShareAgentNet?: boolean };
}

const activeRecheckWakers = new Set<() => void>();

/** 网络恢复、系统唤醒或 Agent-Net 就绪时唤醒被本地 404 退避推迟的后台检查，同时保留服务端 429 限流期限。 */
export function wakeProviderShareDelegationRechecks(): void {
  for (const wake of [...activeRecheckWakers]) wake();
}

/** Spread peers over the minute, and inspect only one at a time. There is no
 * renewal here: a failed read leaves the original deadline untouched.
 */
export function startProviderShareDelegationRechecks(deps: {
  leases(): LeaseEntry[];
  check(item: LeaseEntry): Promise<DelegationCheckResult>;
  invalidate(item: LeaseEntry): void;
  minRetryAt?: () => number;
  random?: () => number;
}): () => void {
  const due = new Map<string, number>();
  const rateLimitedUntil = new Map<string, number>();
  const localDeferred = new Set<string>();
  const random = deps.random ?? Math.random;
  let stopped = false, running = false;
  const tick = () => {
    if (stopped) return;
    const groups = new Map<string, LeaseEntry[]>();
    for (const item of deps.leases()) {
      const key = JSON.stringify([item.peer, item.lease.availability === true]);
      const items = groups.get(key) ?? [];
      items.push(item);
      groups.set(key, items);
      if (!due.has(key)) due.set(key, Date.now() + 30_000 + Math.floor(random() * 30_000));
    }
    for (const peer of due.keys()) if (!groups.has(peer)) {
      due.delete(peer);
      rateLimitedUntil.delete(peer);
      localDeferred.delete(peer);
    }
    if (running) return;
    const next = [...due].filter(([, at]) => at <= Date.now()).sort((a, b) => a[1] - b[1])[0];
    if (!next) return;
    const [peer] = next;
    const items = groups.get(peer)!;
    due.set(peer, Date.now() + 60_000);
    localDeferred.delete(peer);
    running = true;
    void deps.check(items[0]).then(confirmed => {
      if (stopped) return;
      rateLimitedUntil.delete(peer);
      localDeferred.delete(peer);
      for (const item of items) if (!confirmed.active || confirmed.ownerDeviceId !== item.lease.ownerDeviceId) {
        deps.invalidate(item);
      }
    }).catch(error => {
      if (!stopped && error && typeof error === 'object' && 'retryAt' in error
        && typeof error.retryAt === 'number' && Number.isSafeInteger(error.retryAt) && due.has(peer)) {
        due.set(peer, Math.max(due.get(peer)!, error.retryAt));
        if (providerShareDelegationErrorKind(error) === 'rate') {
          rateLimitedUntil.set(peer, Math.max(rateLimitedUntil.get(peer) ?? 0, error.retryAt));
          localDeferred.delete(peer);
        } else {
          localDeferred.add(peer);
        }
      }
    }).finally(() => { running = false; });
  };
  const wake = () => {
    if (stopped || !localDeferred.size) return;
    const now = Date.now();
    const sharedFloor = deps.minRetryAt?.() ?? 0;
    let woken = false;
    for (const peer of [...localDeferred]) {
      localDeferred.delete(peer);
      const at = due.get(peer);
      if (at === undefined) continue;
      const floor = Math.max(now, sharedFloor, rateLimitedUntil.get(peer) ?? 0);
      if (at > floor) {
        due.set(peer, floor);
        woken = true;
      }
    }
    if (woken) tick();
  };
  activeRecheckWakers.add(wake);
  const timer = setInterval(tick, 1_000);
  timer.unref?.();
  tick();
  return () => {
    stopped = true;
    activeRecheckWakers.delete(wake);
    clearInterval(timer);
    due.clear();
    rateLimitedUntil.clear();
    localDeferred.clear();
  };
}
