import type {
  PreRunHookRunResult,
  RunStatus,
  Schedule,
  ScheduleResidentConfig,
  ScheduleWebhookEvent,
  ScheduleRunTrigger,
} from '../types.js';

export class ScheduleQueueInterruptedError extends Error {}

export interface PreRunHookCompletionOutcome {
  precheckFailures?: number;
  quietFailure?: boolean;
  persistentBackoffMs?: number;
  consecutivePersistentFailures?: number;
  persistentFailureCategory?: string;
}

export interface ChildRunInput {
  sessionId?: string;
  status: RunStatus;
  resultText?: string;
  errorMsg?: string;
}

export interface FireContext {
  runId: string;
  firedAt: number;
  sleepCatchUpPlannedAt?: number;
  timed?: boolean;
  assertFireContext?: () => void;
  resumeSessionId?: string;
  deferToCaller?: boolean;
  canDispatch?: () => boolean;
  confirmDispatch?: () => Promise<boolean>;
  webhook?: { events: ScheduleWebhookEvent[]; omitted: number };
  note?: string;
  expectedPreRunWorkingDir?: string;
  trigger?: ScheduleRunTrigger;
  signal: AbortSignal;
  onSessionBound?: (sessionId: string) => Promise<void> | void;
  onTurnActive?: (sessionId: string) => void;
  onTargetRestoredFromArchive?: (sessionId: string, archivedAt: number | null) => void;
  createChildRun?: (input: ChildRunInput) => Promise<string>;
  onPreRunHookCompleted?: (
    result: PreRunHookRunResult,
  ) => Promise<PreRunHookCompletionOutcome | void> | PreRunHookCompletionOutcome | void;
  acquireExecutionSlot?: () => boolean;
  onQueueWaitStart?: () => void;
  endQueueWait?: (reclaimSlot: boolean) => boolean;
  onRunnerNotified?: (kind: 'success' | 'failure') => void;
  onProgress?: () => void;
}

export const TASK_MOVING_DEFER_REASON = 'task-moving';

export interface FireResult {
  sessionId: string;
  resultText?: string;
  deferred?: boolean;
  deferRetryMs?: number;
  deferReason?: string;
  skipped?: boolean;
  quiet?: boolean;
  nextCheckAt?: number;
  preRunCheckSucceeded?: boolean;
  permissionBlocked?: { count: number; tools: string[] };
}

export interface ResidentExecutorEnsureInput {
  schedule: Schedule;
  config: Required<ScheduleResidentConfig>;
  signal: AbortSignal;
}

export interface ResidentExecutorReleaseInput {
  schedule: Schedule;
  signal: AbortSignal;
  assertCurrent?: () => void;
}

export interface ScheduleRunner {
  fire(schedule: Schedule, ctx: FireContext): Promise<FireResult>;
  ensureResidentExecutor?(input: ResidentExecutorEnsureInput): Promise<void>;
  releaseResidentExecutor?(input: ResidentExecutorReleaseInput): Promise<void>;
  refreshResidentSchedule?(schedule: Schedule): void;
  fenceResidentScheduleUpdate?(schedule: Schedule): Promise<() => void>;
}
