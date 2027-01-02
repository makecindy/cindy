import type {
  PreRunHookRunResult,
  RunStatus,
  Schedule,
  ScheduleResidentConfig,
  ScheduleWebhookEvent,
  ScheduleRunTrigger,
} from '../types.js';

export class ScheduleQueueInterruptedError extends Error {}

const REMOTE_SOURCE_LABEL = '\nSource: ';

export class ScheduleRemoteSourceError extends Error {
  constructor(readonly reason: string, sourceName: string, options?: ErrorOptions) {
    super(`${reason}${REMOTE_SOURCE_LABEL}${sourceName.replace(/\s+/g, ' ').trim()}`, options);
    this.name = 'ScheduleRemoteSourceError';
  }
}

export function omitScheduleRemoteSource(errorMsg: string): string {
  const at = errorMsg.lastIndexOf(REMOTE_SOURCE_LABEL);
  if (at < 0 || errorMsg.indexOf('\n', at + 1) >= 0) return errorMsg;
  const head = errorMsg.slice(0, at);
  return head.includes('[REMOTE_AGENT_') ? head : errorMsg;
}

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
  tryQuietRecheckDispatchFailure?: (sessionId: string, error: string) => Promise<boolean>;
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
}

export interface ScheduleRunner {
  fire(schedule: Schedule, ctx: FireContext): Promise<FireResult>;
  ensureResidentExecutor?(input: ResidentExecutorEnsureInput): Promise<void>;
  releaseResidentExecutor?(input: ResidentExecutorReleaseInput): Promise<void>;
  refreshResidentSchedule?(schedule: Schedule): void;
}
