import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';

export const PROVIDER_GROUP_BOUNDED_SOURCE_NOTES = {
  role: '执行核心在发送点之前会等的外部源（账号分配、目标预留、快速策略发送与能力探测）统一套上界：超时、属主失权后下一次复核，或调用方撤下时都立即返回。属主换代要等这些执行结束才释放写者槽，所以外部源卡住不能把换代一起卡住。',
  late: '放弃等待之后才回来的结果交给 release 释放（目标预留、账号租约），不漏，也不再交给调用方。',
  timers: '只在调用进行中起一个超时和一个复核定时器，结束就清；休眠装配不调这些口，也就不起定时器。',
} as const;

export const PROVIDER_GROUP_SOURCE_BOUNDS = {
  acquireAccountMs: 30_000,
  reserveTargetMs: 15_000,
  fastPolicyMs: 20_000,
  recheckMs: 1_000,
} as const;

export interface ProviderGroupBoundTimers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const PROVIDER_GROUP_REAL_TIMERS: ProviderGroupBoundTimers = {
  set(run, ms) {
    const handle = setTimeout(run, ms);
    handle.unref?.();
    return handle;
  },
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface ProviderGroupBound<T> {
  readonly name: string;
  readonly ms: number;
  readonly timers: ProviderGroupBoundTimers;
  readonly recheckMs?: number;
  readonly lifetime?: AbortSignal | null;
  check(): void;
  release?(late: T): void;
}

export function boundedProviderGroupSource<T>(bound: ProviderGroupBound<T>, work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    try {
      bound.check();
      bound.lifetime?.throwIfAborted();
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    let recheck: unknown = null;
    const lifetime = bound.lifetime ?? null;
    const cleanup = () => {
      bound.timers.clear(timeout);
      if (recheck !== null) bound.timers.clear(recheck);
      lifetime?.removeEventListener('abort', aborted);
    };
    const give = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const aborted = () => give(lifetime?.reason ?? new Error(`[PRECONDITION_FAILED] ${bound.name} was withdrawn`));
    const timeout = bound.timers.set(() => {
      try { throwIpcError('PROVIDER_ROUTE_UNAVAILABLE', `${bound.name} did not answer in time`); } catch (error) { give(error); }
    }, bound.ms);
    const schedule = () => {
      recheck = bound.timers.set(() => {
        recheck = null;
        if (settled) return;
        try { bound.check(); } catch (error) { give(error); return; }
        schedule();
      }, bound.recheckMs ?? PROVIDER_GROUP_SOURCE_BOUNDS.recheckMs);
    };
    lifetime?.addEventListener('abort', aborted, { once: true });
    schedule();
    let pending: Promise<T>;
    try { pending = work(); } catch (error) { give(error); return; }
    pending.then(value => {
      if (settled) {
        if (value !== null && value !== undefined) {
          try { bound.release?.(value); } catch {}
        }
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    }, give);
  });
}
