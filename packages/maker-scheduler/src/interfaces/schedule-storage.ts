import type { Schedule, ScheduleRun, ScheduleClosureFailure, ListFilter } from '../types.js';
import type { TransientPrecheckOutageState } from '../precheck-transient.js';

export type InterruptedRunClaim = ScheduleRun & { standaloneSessionId?: string };

export interface ScheduleStorage {
  withReplanRequestLimit?<T>(scheduleId: string, limit: number, work: () => Promise<T>): Promise<T>;
  list(filter?: ListFilter): Promise<Schedule[]>;
  listActive(): Promise<Schedule[]>;
  get(id: string): Promise<Schedule | null>;
  insert(schedule: Schedule): Promise<Schedule>;
  update(id: string, patch: Partial<Schedule>, expected?: Schedule, mode?: 'replan' | 'recover-claim'): Promise<Schedule | null>;
  delete(id: string): Promise<void>;
  latestClosureFailure?(scheduleId: string, sessionId: string): Promise<ScheduleClosureFailure | undefined>;

  claimDueFire(id: string, expectedNextFireAt: number, expectedUpdatedAt?: number): Promise<Schedule | null>;

  insertRun(run: ScheduleRun): Promise<ScheduleRun>;
  updateRun(id: string, patch: Partial<ScheduleRun>): Promise<ScheduleRun | null>;
  listRuns(scheduleId: string, limit?: number): Promise<ScheduleRun[]>;
  getRun?(id: string): Promise<ScheduleRun | null>;
  claimInterruptedRun?(sessionId: string, heartbeatAt: number, expectedRunId?: string): Promise<InterruptedRunClaim | null>;
  deleteRun(id: string, options?: { excludeBotSchedules?: boolean }): Promise<ScheduleRun | null>;

  markRunningAsInterrupted(
    staleBefore: number,
    excludeRunIds?: readonly string[],
    opts?: { legacyStaleBefore?: number },
  ): Promise<string[]>;

  touchRunHeartbeats(runIds: readonly string[], heartbeatAt: number): Promise<void>;

  hasRunningRuns(scheduleId?: string): Promise<boolean>;
  listRunningRunSessionIds?(): Promise<Array<string | null>>;
  hasFreshRunningRuns(scheduleId: string, staleBefore: number): Promise<boolean>;
  hasUnfinishedRuns(scheduleId: string): Promise<boolean>;
  hasFailureSinceSuccess?(scheduleId: string, firedAt: number): Promise<boolean>;
  previousPrecheckFailures?(scheduleId: string, firedAt: number): Promise<number | undefined>;
  getTransientPrecheckOutageState?(
    scheduleId: string,
    excludeRunId: string,
  ): Promise<TransientPrecheckOutageState>;
  ownsPersistedPersistentBackoff?(
    scheduleId: string,
    expectedNextFireAt: number,
    excludeRunId?: string,
  ): Promise<boolean>;
  pruneExpiredSchedules?(cutoff: number, limit: number, excludeIds: readonly string[]): Promise<string[]>;
  pruneOldSkippedRuns?(olderThanMs: number, keepPerSchedule?: number): Promise<number>;
}
