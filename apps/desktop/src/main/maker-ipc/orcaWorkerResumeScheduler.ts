import type { MemberFence } from '../device-link/memberWriteFence.js';

export interface OrcaWorkerResumeTarget {
  sessionId: string;
}

export interface OrcaWorkerResumeSchedulerDeps<Target extends OrcaWorkerResumeTarget> {
  resume(
    target: Target,
    isCancelled: () => boolean,
    assertCurrent?: () => Promise<void>,
    assertStartup?: () => void,
    memberFence?: MemberFence,
  ): Promise<boolean>;
  withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
  hasActiveSend?(sessionId: string): boolean;
}

export interface OrcaWorkerResumeRequestOptions {
  assertStartup?: () => void;
  assertCurrent?: () => Promise<void>;
  memberFence?: MemberFence;
}

export interface OrcaWorkerResumeScheduler<Target extends OrcaWorkerResumeTarget> {
  request(target: Target, opts?: OrcaWorkerResumeRequestOptions): Promise<boolean>;
  requestInBackground(
    target: Target,
    onError: (error: unknown) => void,
    opts?: OrcaWorkerResumeRequestOptions,
  ): void;
  cancel(sessionId: string): void;
  pendingCount(): number;
}

interface InFlightResume {
  cancelled: boolean;
  promise: Promise<boolean>;
}

export function createOrcaWorkerResumeScheduler<Target extends OrcaWorkerResumeTarget>(
  deps: OrcaWorkerResumeSchedulerDeps<Target>,
): OrcaWorkerResumeScheduler<Target> {
  const inFlight = new Map<string, InFlightResume>();

  function request(target: Target, opts?: OrcaWorkerResumeRequestOptions): Promise<boolean> {
    const existing = inFlight.get(target.sessionId);
    if (existing) return existing.promise;
    if (deps.hasActiveSend?.(target.sessionId)) return Promise.resolve(false);
    const entry: InFlightResume = {
      cancelled: false,
      promise: Promise.resolve(false),
    };
    entry.promise = deps
      .withSessionLock(target.sessionId, () =>
        deps.resume(
          target,
          () => entry.cancelled,
          opts?.assertCurrent,
          opts?.assertStartup,
          opts?.memberFence,
        ),
      )
      .finally(() => {
        if (inFlight.get(target.sessionId) === entry) inFlight.delete(target.sessionId);
      });
    inFlight.set(target.sessionId, entry);
    return entry.promise;
  }

  function requestInBackground(
    target: Target,
    onError: (error: unknown) => void,
    opts?: OrcaWorkerResumeRequestOptions,
  ): void {
    void request(target, opts).catch(onError);
  }

  function cancel(sessionId: string): void {
    const entry = inFlight.get(sessionId);
    if (entry) entry.cancelled = true;
  }

  return { request, requestInBackground, cancel, pendingCount: () => inFlight.size };
}
