export type WindowsShutdownPhase = 'running' | 'querying' | 'refused' | 'draining' | 'drained' | 'failed';

export type WindowsShutdownFailureReason =
  | 'drain-error'
  | 'drain-timeout'
  | 'barrier-aborted'
  | 'source-lost'
  | 'invalid-event';

export type WindowsShutdownSignalEvent =
  | { readonly type: 'query'; readonly queryId: string; readonly endsSession: false; readonly force?: boolean }
  | { readonly type: 'cancel'; readonly queryId: string }
  | { readonly type: 'confirm'; readonly queryId?: string; readonly force?: boolean }
  | { readonly type: 'source-error'; readonly code: string; readonly detail?: string }
  | { readonly type: 'source-closed' };

export interface WindowsShutdownCommitGuard {
  readonly roundId: number;
  readonly sourceGeneration: number;
  readonly queryId: string | null;
  readonly deadlineMs: number;
  remainingBudgetMs(nowMs?: number): number;
  isCurrent(nowMs?: number): boolean;
  assertCanPublish(nowMs?: number): void;
  markBarrierReleased?(): void;
}

export interface WindowsShutdownDispatchResult {
  readonly accepted: boolean;
  readonly allowShutdown: boolean;
  readonly blockReasonRequired: boolean;
  readonly cleanExitRecorded: boolean;
  readonly phase: WindowsShutdownPhase;
  readonly failureReason: WindowsShutdownFailureReason | null;
}

export interface WindowsShutdownLifecyclePorts {
  readonly drainTimeoutMs: number;
  readonly now?: () => number;
  readonly scheduleTimeout?: (onTimeout: () => void, ms: number) => () => void;
  isBarrierCurrent(): boolean;
  drainAndShutdown(): Promise<void>;
  shouldAllowEndSession?: (queryId: string) => boolean;
  recordCleanExit?: (guard: WindowsShutdownCommitGuard) => Promise<void> | void;
}

export interface WindowsShutdownLifecycle {
  phase(): WindowsShutdownPhase;
  activeQueryId(): string | null;
  sourceGeneration(): number;
  failureReason(): WindowsShutdownFailureReason | null;
  sourceLostReason(): string | null;
  isSourceLossLatched(): boolean;
  isPostQuerySourceLossLatched(): boolean;
  canRecordCleanExit(): boolean;
  cleanExitRecorded(): boolean;
  onQueryEndSession(queryId: string, generation?: number): boolean;
  onCancelEndSession(queryId: string, generation?: number): boolean;
  onConfirmEndSession(queryId?: string, generation?: number): Promise<boolean>;
  onSourceLost(reason?: string, generation?: number): void;
  rearmSourceGeneration(): number | null;
}

export interface WindowsShutdownCoordinator {
  readonly lifecycle: WindowsShutdownLifecycle;
  dispatch(raw: unknown, generation?: number): Promise<WindowsShutdownDispatchResult>;
  shouldAllowCleanExitForHostStop(): boolean;
  createHostStopCommitGuard(): WindowsShutdownCommitGuard;
}

const MAX_QUERY_ID_LENGTH = 128;
const MAX_CODE_LENGTH = 128;
const MAX_DETAIL_LENGTH = 512;

function validNonBlankId(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength && value.trim() === value;
}

export function parseWindowsShutdownSignal(raw: unknown): WindowsShutdownSignalEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const type = record.type;
  if (type === 'query') {
    if (!validNonBlankId(record.queryId, MAX_QUERY_ID_LENGTH)) return null;
    if (record.endsSession !== undefined && record.endsSession !== false) return null;
    if (record.force !== undefined && typeof record.force !== 'boolean') return null;
    return { type: 'query', queryId: record.queryId, endsSession: false, ...(record.force !== undefined ? { force: record.force } : {}) };
  }
  if (type === 'cancel') {
    return validNonBlankId(record.queryId, MAX_QUERY_ID_LENGTH) ? { type: 'cancel', queryId: record.queryId } : null;
  }
  if (type === 'confirm') {
    if (record.queryId !== undefined && !validNonBlankId(record.queryId, MAX_QUERY_ID_LENGTH)) return null;
    if (record.force !== undefined && typeof record.force !== 'boolean') return null;
    return {
      type: 'confirm',
      ...(record.queryId !== undefined ? { queryId: record.queryId } : {}),
      ...(record.force !== undefined ? { force: record.force } : {}),
    };
  }
  if (type === 'source-error') {
    if (!validNonBlankId(record.code, MAX_CODE_LENGTH)) return null;
    if (record.detail !== undefined && (typeof record.detail !== 'string' || record.detail.length > MAX_DETAIL_LENGTH)) return null;
    return { type: 'source-error', code: record.code, ...(record.detail !== undefined ? { detail: record.detail } : {}) };
  }
  return type === 'source-closed' ? { type: 'source-closed' } : null;
}

export function createWindowsShutdownLifecycle(ports: WindowsShutdownLifecyclePorts): WindowsShutdownLifecycle {
  if (!Number.isSafeInteger(ports.drainTimeoutMs) || ports.drainTimeoutMs <= 0) {
    throw new RangeError('drainTimeoutMs must be a positive safe integer');
  }
  const clock = ports.now ?? (() => performance.now());
  let current: WindowsShutdownPhase = 'running';
  let query: string | null = null;
  let failure: WindowsShutdownFailureReason | null = null;
  let lastSourceLoss: string | null = null;
  let sourceLossLatched = false;
  let postQuerySourceLossLatched = false;
  let generationCounter = 1;
  let roundCounter = 0;
  let activeRoundId = 0;
  let recordedClean = false;
  let drainFlight: Promise<boolean> | undefined;
  let drainFlightQueryId: string | null = null;
  let abortInFlightDrain: ((reason: WindowsShutdownFailureReason) => void) | undefined;

  const generationMatches = (generation?: number): boolean =>
    generation === undefined || generation === generationCounter;

  return {
    phase: () => current,
    activeQueryId: () => query,
    sourceGeneration: () => generationCounter,
    failureReason: () => failure,
    sourceLostReason: () => lastSourceLoss,
    isSourceLossLatched: () => sourceLossLatched,
    isPostQuerySourceLossLatched: () => postQuerySourceLossLatched,
    canRecordCleanExit: () =>
      current === 'drained' && !sourceLossLatched && !postQuerySourceLossLatched && ports.isBarrierCurrent(),
    cleanExitRecorded: () => recordedClean,

    onQueryEndSession(queryId: string, generation?: number): boolean {
      if (!generationMatches(generation)) return false;
      if (!validNonBlankId(queryId, MAX_QUERY_ID_LENGTH)) return false;
      if (sourceLossLatched || postQuerySourceLossLatched) return false;
      if (current === 'draining' || current === 'drained' || current === 'failed') return false;
      if (!ports.isBarrierCurrent()) return false;
      if (current === 'querying') return query === queryId;
      if (current === 'refused') return false;
      let allow = true;
      if (ports.shouldAllowEndSession) {
        try {
          allow = ports.shouldAllowEndSession(queryId) === true;
        } catch {
          allow = false;
        }
      }
      query = queryId;
      if (!allow) {
        current = 'refused';
        return false;
      }
      current = 'querying';
      return true;
    },

    onCancelEndSession(queryId: string, generation?: number): boolean {
      if (!generationMatches(generation)) return false;
      if (!validNonBlankId(queryId, MAX_QUERY_ID_LENGTH)) return false;
      if ((current !== 'querying' && current !== 'refused') || query !== queryId) return false;
      current = 'running';
      query = null;
      return true;
    },

    onConfirmEndSession(queryId?: string, generation?: number): Promise<boolean> {
      if (!generationMatches(generation)) return Promise.resolve(false);
      if (drainFlight) {
        if (queryId !== undefined && drainFlightQueryId !== null && queryId !== drainFlightQueryId) {
          return Promise.resolve(false);
        }
        return drainFlight;
      }
      if (sourceLossLatched || postQuerySourceLossLatched) {
        current = 'failed';
        query = null;
        failure = 'source-lost';
        return Promise.resolve(false);
      }
      if (current === 'drained' || current === 'failed') return Promise.resolve(false);
      if (queryId !== undefined) {
        if (!validNonBlankId(queryId, MAX_QUERY_ID_LENGTH)) return Promise.resolve(false);
        if ((current === 'querying' || current === 'refused') && query !== queryId) return Promise.resolve(false);
      }
      if (!ports.isBarrierCurrent()) {
        current = 'failed';
        query = null;
        failure = 'barrier-aborted';
        return Promise.resolve(false);
      }
      const confirmedQueryId = queryId ?? query;
      drainFlightQueryId = confirmedQueryId;
      const roundId = ++roundCounter;
      const boundGeneration = generationCounter;
      const deadlineMs = clock() + ports.drainTimeoutMs;
      activeRoundId = roundId;
      current = 'draining';
      query = null;

      drainFlight = new Promise<boolean>(resolve => {
        let settled = false;
        let barrierReleasedIntentionally = false;
        let cancelTimer: (() => void) | undefined;
        const finish = (ok: boolean, reason?: WindowsShutdownFailureReason) => {
          if (settled) return;
          settled = true;
          abortInFlightDrain = undefined;
          activeRoundId = 0;
          const cancel = cancelTimer;
          cancelTimer = undefined;
          cancel?.();
          if (ok && !sourceLossLatched && !postQuerySourceLossLatched &&
              boundGeneration === generationCounter && (barrierReleasedIntentionally || ports.isBarrierCurrent())) {
            current = 'drained';
            failure = null;
            resolve(true);
            return;
          }
          current = 'failed';
          failure = reason ?? (sourceLossLatched || postQuerySourceLossLatched ? 'source-lost' : 'barrier-aborted');
          resolve(false);
        };
        abortInFlightDrain = (reason: WindowsShutdownFailureReason) => finish(false, reason);

        const remainingBudgetMs = (nowMs = clock()): number => {
          const left = deadlineMs - nowMs;
          return left > 0 ? left : 0;
        };

        const failureForGuard = (nowMs = clock()): WindowsShutdownFailureReason | null => {
          if (settled || current !== 'draining' || activeRoundId !== roundId || boundGeneration !== generationCounter) {
            return failure ?? 'source-lost';
          }
          if (sourceLossLatched || postQuerySourceLossLatched) return 'source-lost';
          if (remainingBudgetMs(nowMs) <= 0) return 'drain-timeout';
          if (!barrierReleasedIntentionally && !ports.isBarrierCurrent()) return 'barrier-aborted';
          return null;
        };

        const commitGuard: WindowsShutdownCommitGuard = {
          roundId,
          sourceGeneration: boundGeneration,
          queryId: confirmedQueryId,
          deadlineMs,
          remainingBudgetMs,
          isCurrent: (nowMs = clock()) => failureForGuard(nowMs) === null,
          assertCanPublish(nowMs = clock()) {
            const reason = failureForGuard(nowMs);
            if (reason !== null) {
              finish(false, reason);
              throw new Error(`WINDOWS_SHUTDOWN_COMMIT_ABORTED:${reason}`);
            }
          },
          markBarrierReleased() {
            const reason = failureForGuard();
            if (reason !== null) {
              finish(false, reason);
              throw new Error(`WINDOWS_SHUTDOWN_COMMIT_ABORTED:${reason}`);
            }
            barrierReleasedIntentionally = true;
          },
        };

        cancelTimer = ports.scheduleTimeout
          ? ports.scheduleTimeout(() => finish(false, 'drain-timeout'), ports.drainTimeoutMs)
          : (() => {
            const timer = setTimeout(() => finish(false, 'drain-timeout'), ports.drainTimeoutMs);
            return () => clearTimeout(timer);
          })();
        const runDrain = async (): Promise<void> => {
          await ports.drainAndShutdown();
          if (settled) return;
          const prePublishFailure = failureForGuard();
          if (prePublishFailure !== null) {
            finish(false, prePublishFailure);
            return;
          }
          if (ports.recordCleanExit) {
            await ports.recordCleanExit(commitGuard);
            if (settled) return;
            const postPublishFailure = failureForGuard();
            if (postPublishFailure !== null) {
              finish(false, postPublishFailure);
              return;
            }
            recordedClean = true;
          }
          finish(true);
        };
        void runDrain().catch(() => finish(false, failure ?? 'drain-error'));
      });
      return drainFlight;
    },

    onSourceLost(reason = 'source-closed', generation?: number): void {
      if (!generationMatches(generation)) return;
      lastSourceLoss = validNonBlankId(reason, MAX_CODE_LENGTH) ? reason : 'source-closed';
      sourceLossLatched = true;
      if (current === 'querying' || current === 'refused') {
        postQuerySourceLossLatched = true;
        failure = 'source-lost';
        current = 'running';
        query = null;
        return;
      }
      if (current === 'draining' && abortInFlightDrain) {
        postQuerySourceLossLatched = true;
        abortInFlightDrain('source-lost');
        return;
      }
      if (current === 'running') {
        failure = 'source-lost';
      }
    },

    rearmSourceGeneration(): number | null {
      if (postQuerySourceLossLatched) return null;
      if (current !== 'running' || drainFlight !== undefined) return null;
      if (!ports.isBarrierCurrent()) return null;
      generationCounter++;
      sourceLossLatched = false;
      if (failure === 'source-lost') failure = null;
      query = null;
      return generationCounter;
    },
  };
}

export function createWindowsShutdownCoordinator(ports: WindowsShutdownLifecyclePorts): WindowsShutdownCoordinator {
  const lifecycle = createWindowsShutdownLifecycle(ports);
  const clock = ports.now ?? (() => performance.now());
  let sessionEndConfirmed = false;

  const snapshot = (
    accepted: boolean,
    allowShutdown: boolean,
    blockReasonRequired: boolean,
    overrideFailure?: WindowsShutdownFailureReason | null,
  ): WindowsShutdownDispatchResult => ({
    accepted,
    allowShutdown,
    blockReasonRequired,
    cleanExitRecorded: lifecycle.cleanExitRecorded(),
    phase: lifecycle.phase(),
    failureReason: overrideFailure !== undefined ? overrideFailure : lifecycle.failureReason(),
  });

  const shouldAllowCleanExitForHostStop = (): boolean => {
    if (lifecycle.isSourceLossLatched() || lifecycle.isPostQuerySourceLossLatched()) {
      return false;
    }
    if (!sessionEndConfirmed && lifecycle.phase() === 'running' && lifecycle.failureReason() === null) {
      return ports.isBarrierCurrent();
    }
    return lifecycle.canRecordCleanExit();
  };

  return {
    lifecycle,

    async dispatch(raw: unknown, generation?: number): Promise<WindowsShutdownDispatchResult> {
      const event = parseWindowsShutdownSignal(raw);
      if (!event) {
        return snapshot(false, false, false, 'invalid-event');
      }
      if (generation !== undefined && generation !== lifecycle.sourceGeneration()) {
        return snapshot(false, false, false, 'invalid-event');
      }
      if (event.type === 'query') {
        const allowed = lifecycle.onQueryEndSession(event.queryId, generation);
        const refused = !allowed && lifecycle.phase() === 'refused' && lifecycle.activeQueryId() === event.queryId;
        return snapshot(allowed || refused, allowed, allowed);
      }
      if (event.type === 'cancel') {
        const cancelled = lifecycle.onCancelEndSession(event.queryId, generation);
        return snapshot(cancelled, false, false);
      }
      if (event.type === 'confirm') {
        const beforePhase = lifecycle.phase();
        const beforeQuery = lifecycle.activeQueryId();
        const queryMismatch = event.queryId !== undefined
          && (beforePhase === 'querying' || beforePhase === 'refused')
          && beforeQuery !== event.queryId;
        if (queryMismatch) {
          return snapshot(false, false, false, 'invalid-event');
        }
        sessionEndConfirmed = true;
        const ok = await lifecycle.onConfirmEndSession(event.queryId, generation);
        return snapshot(ok, ok, false);
      }
      const lossReason = event.type === 'source-error' ? event.code : 'source-closed';
      lifecycle.onSourceLost(lossReason, generation);
      return snapshot(false, false, false);
    },

    shouldAllowCleanExitForHostStop,

    createHostStopCommitGuard(): WindowsShutdownCommitGuard {
      const boundGeneration = lifecycle.sourceGeneration();
      const deadlineMs = clock() + ports.drainTimeoutMs;
      let barrierReleasedIntentionally = false;
      const isCurrent = (): boolean => {
        if (boundGeneration !== lifecycle.sourceGeneration()) return false;
        if (lifecycle.isSourceLossLatched() || lifecycle.isPostQuerySourceLossLatched()) return false;
        if (!sessionEndConfirmed && lifecycle.phase() === 'running' && lifecycle.failureReason() === null) {
          return barrierReleasedIntentionally || ports.isBarrierCurrent();
        }
        return lifecycle.phase() === 'drained' && (barrierReleasedIntentionally || ports.isBarrierCurrent());
      };
      const assertCanPublish = (): void => {
        if (!isCurrent()) {
          const reason = lifecycle.failureReason()
            ?? (lifecycle.isSourceLossLatched() || lifecycle.isPostQuerySourceLossLatched()
              ? 'source-lost'
              : 'barrier-aborted');
          throw new Error(`WINDOWS_SHUTDOWN_COMMIT_ABORTED:${reason}`);
        }
      };
      return {
        roundId: 0,
        sourceGeneration: boundGeneration,
        queryId: null,
        deadlineMs,
        remainingBudgetMs: (nowMs = clock()) => {
          if (!isCurrent()) return 0;
          const left = deadlineMs - nowMs;
          return left > 0 ? left : 0;
        },
        isCurrent,
        assertCanPublish,
        markBarrierReleased() {
          assertCanPublish();
          barrierReleasedIntentionally = true;
        },
      };
    },
  };
}
