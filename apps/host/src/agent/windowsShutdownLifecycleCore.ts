export type WindowsShutdownPhase = 'running' | 'querying' | 'draining' | 'drained' | 'failed';

export type WindowsShutdownFailureReason = 'drain-error' | 'drain-timeout' | 'barrier-aborted';

export interface WindowsShutdownLifecyclePorts {
  readonly drainTimeoutMs: number;
  isBarrierCurrent(): boolean;
  drainAndShutdown(): Promise<void>;
}

export interface WindowsShutdownLifecycle {
  phase(): WindowsShutdownPhase;
  activeQueryId(): string | null;
  failureReason(): WindowsShutdownFailureReason | null;
  canRecordCleanExit(): boolean;
  onQueryEndSession(queryId: string): boolean;
  onCancelEndSession(queryId: string): boolean;
  onConfirmEndSession(queryId?: string): Promise<boolean>;
}

export function createWindowsShutdownLifecycle(ports: WindowsShutdownLifecyclePorts): WindowsShutdownLifecycle {
  if (!Number.isSafeInteger(ports.drainTimeoutMs) || ports.drainTimeoutMs <= 0) {
    throw new RangeError('drainTimeoutMs must be a positive safe integer');
  }
  let current: WindowsShutdownPhase = 'running';
  let query: string | null = null;
  let failure: WindowsShutdownFailureReason | null = null;
  let drainFlight: Promise<boolean> | undefined;

  return {
    phase: () => current,
    activeQueryId: () => query,
    failureReason: () => failure,
    canRecordCleanExit: () => current === 'drained' && ports.isBarrierCurrent(),

    onQueryEndSession(queryId: string): boolean {
      if (!queryId.trim()) return false;
      if (current === 'running') {
        current = 'querying';
        query = queryId;
        return true;
      }
      if (current === 'querying' && query === queryId) return true;
      return false;
    },

    onCancelEndSession(queryId: string): boolean {
      if (current !== 'querying' || query !== queryId) return false;
      current = 'running';
      query = null;
      return true;
    },

    onConfirmEndSession(queryId?: string): Promise<boolean> {
      if (drainFlight) return drainFlight;
      if (current === 'drained' || current === 'failed') return Promise.resolve(false);
      if (queryId !== undefined && current === 'querying' && query !== queryId) return Promise.resolve(false);
      if (!ports.isBarrierCurrent()) {
        current = 'failed';
        query = null;
        failure = 'barrier-aborted';
        return Promise.resolve(false);
      }
      current = 'draining';
      query = null;
      drainFlight = new Promise<boolean>(resolve => {
        let settled = false;
        const finish = (ok: boolean, reason?: WindowsShutdownFailureReason) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (ok && ports.isBarrierCurrent()) {
            current = 'drained';
            failure = null;
            resolve(true);
            return;
          }
          current = 'failed';
          failure = reason ?? 'barrier-aborted';
          resolve(false);
        };
        const timer = setTimeout(() => finish(false, 'drain-timeout'), ports.drainTimeoutMs);
        let pending: Promise<void>;
        try {
          pending = Promise.resolve(ports.drainAndShutdown());
        } catch {
          finish(false, 'drain-error');
          return;
        }
        pending.then(() => finish(true), () => finish(false, 'drain-error'));
      });
      return drainFlight;
    },
  };
}
